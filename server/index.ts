import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import {
  buildAutoPosterUrl,
  buildMediaRouteInfo,
  cleanupPostersCache,
  expandTilde,
  getMediaMtimeSignature,
  getMediaMtimeSignatureAsync,
  resolveLocalMediaPath,
  serveAutoPoster,
  serveMediaFileWithRange,
} from './media.js';
import {
  DataLock,
  LEGACY_MAP_FILE,
  readLegacyMap,
  remapLegacyPath,
  resolveDataLayout,
  type LegacyMap,
} from './shared.js';
import {
  formatShotRange,
  formatTimecode,
  type AspectRatio,
  type MotionBoardPayload,
  type SceneEntry,
  type ShotComment,
  type ShotEntry,
  type ShotStatus,
  type StoryboardInfo,
  type StoryboardManifest,
} from './types.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const APP_URI = 'ui://motion-board/app.html';
const APP_HTML_PATH = process.env.MOTION_BOARD_HTML || path.join(__dirname, 'index.html');

const dataDirArg = process.argv.find((a) => a.startsWith('--data_dir='));
// Версия сервера: из --version= (mcp_config.json), иначе версия сборки. Один источник для GET / и MCP.
const versionArg = process.argv.find((a) => a.startsWith('--version='));
const versionValue = versionArg ? versionArg.slice('--version='.length) : '';
const SERVER_VERSION = /^\d+\.\d+\.\d+/.test(versionValue) ? versionValue : '1.3.0';
const PLUGIN_DATA_DIR = dataDirArg
  ? dataDirArg.slice('--data_dir='.length)
  : path.join(__dirname, '.data');

// Общая папка данных (приложение и agy работают с одними досками). Если её нет, сервер работает как раньше
// со своей папкой данных и ничего не создаёт в общей. Свои у каждого экземпляра остаются: порт (http-port.json)
// и указатель «последняя доска».
const DATA_LAYOUT = resolveDataLayout(PLUGIN_DATA_DIR, process.env);
const BOARD_DATA_DIR = DATA_LAYOUT.boardDataDir;
const SHARED_MODE = DATA_LAYOUT.shared;
process.stderr.write(
  `[motion-board] данные: ${SHARED_MODE ? `ОБЩАЯ папка ${BOARD_DATA_DIR}` : `своя папка ${PLUGIN_DATA_DIR}`}` +
    `${SHARED_MODE ? '' : ` (общая: ${DATA_LAYOUT.inspection.detail})`}\n`
);

const STANDALONE_STORYBOARDS_DIR = path.join(BOARD_DATA_DIR, 'storyboards');
const POSTERS_CACHE_DIR = path.join(BOARD_DATA_DIR, 'posters-cache');
const REGISTRY_FILE = path.join(BOARD_DATA_DIR, 'registry.json');
// В общем режиме указатель живёт в своей папке экземпляра и в отдельном файле: старый указатель
// (путь в старой папке) не должен подхватываться.
const ACTIVE_SB_FILE = path.join(PLUGIN_DATA_DIR, SHARED_MODE ? 'active-storyboard.shared.json' : 'active-storyboard.json');
// Блокировка записи: общая для всех экземпляров, которые делят BOARD_DATA_DIR
const dataLock = new DataLock(path.join(BOARD_DATA_DIR, '.write.lock'));

fs.mkdirSync(PLUGIN_DATA_DIR, { recursive: true });
fs.mkdirSync(STANDALONE_STORYBOARDS_DIR, { recursive: true });
fs.mkdirSync(POSTERS_CACHE_DIR, { recursive: true });

let boundPort = 4610;
const sseClients = new Map<string, Set<http.ServerResponse>>();
const lastDiskSignatureByDir = new Map<string, string>();

interface RegistryState {
  storyboards: StoryboardInfo[];
  hiddenDirs: string[];
}

// Ошибки, которые надо показать человеку и агенту «как есть» (а не глотать и не лечить тихой записью).
// message — короткий текст для тоста, detail — подробности (пути, что делать).
class BoardError extends Error {
  code: string;
  detail?: string;
  fingerprint?: string;
  constructor(code: string, message: string, detail?: string, fingerprint?: string) {
    super(message);
    this.name = 'BoardError';
    this.code = code;
    this.detail = detail;
    this.fingerprint = fingerprint;
  }
}

function errorBody(err: unknown): { error: string; code?: string; detail?: string } {
  if (err instanceof BoardError) return { error: err.message, code: err.code, detail: err.detail };
  const msg = err instanceof Error ? err.message : String(err);
  return { error: msg };
}

function errorStatus(err: unknown): number {
  if (err instanceof BoardError) {
    if (err.code === 'board_not_found') return 404;
    if (err.code === 'board_corrupt' || err.code === 'board_foreign') return 409;
  }
  return 400;
}

// Запись через временный файл и rename: читатель всегда видит либо старый, либо новый файл целиком.
function writeFileAtomic(file: string, data: string): void {
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  let fd: number | undefined;
  try {
    fd = fs.openSync(tmp, 'w');
    fs.writeSync(fd, data);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(tmp, file);
  } catch (err) {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
    try {
      fs.unlinkSync(tmp);
    } catch {
      // ignore
    }
    throw err;
  }
}

function slugify(raw: string): string {
  const translitMap: Record<string, string> = {
    а: 'a', б: 'b', в: 'v', г: 'g', д: 'd', е: 'e', ё: 'yo', ж: 'zh', з: 'z',
    и: 'i', й: 'y', к: 'k', л: 'l', м: 'm', н: 'n', о: 'o', п: 'p', р: 'r',
    с: 's', т: 't', у: 'u', ф: 'f', х: 'kh', ц: 'ts', ч: 'ch', ш: 'sh', щ: 'shch',
    ы: 'y', э: 'e', ю: 'yu', я: 'ya', ъ: '', ь: '',
  };
  let out = '';
  for (const ch of raw.trim().toLowerCase()) {
    if (translitMap[ch] !== undefined) out += translitMap[ch];
    else if (/[a-z0-9]/.test(ch)) out += ch;
    else out += '-';
  }
  return out.replace(/-+/g, '-').replace(/^-|-$/g, '') || `storyboard-${Date.now()}`;
}

function asAspect(val: unknown, fallback: AspectRatio = '16:9'): AspectRatio {
  return val === '9:16' || val === '16:9' ? val : fallback;
}

function asShotStatus(val: unknown, fallback: ShotStatus = 'draft'): ShotStatus {
  return val === 'approved' || val === 'changes_requested' || val === 'draft' ? val : fallback;
}

// Автономная доска — папка внутри хранилища ЭТОГО экземпляра (`<данные>/storyboards/<имя>`): board.json лежит
// прямо в ней. Всё остальное (папка видеопроекта пользователя) хранит доску в `<папка>/.motion-board/board.json`.
function isStandaloneDir(dirPath: string): boolean {
  const resolved = path.resolve(dirPath);
  return resolved.startsWith(path.resolve(STANDALONE_STORYBOARDS_DIR) + path.sep);
}

// Похоже ли содержимое файла на board.json Motion Board (а не на чужой файл с таким же именем)
function looksLikeMotionBoardFile(file: string): boolean {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
    return (
      Boolean(parsed) &&
      typeof parsed === 'object' &&
      !Array.isArray(parsed) &&
      typeof parsed.slug === 'string' &&
      Array.isArray(parsed.shots) &&
      Array.isArray(parsed.comments)
    );
  } catch {
    return false;
  }
}

// Папка автономной доски ДРУГОГО экземпляра (`.../storyboards/<имя>` с доской Motion Board прямо в ней, но не в
// нашем хранилище): например, старая папка данных приложения или agy, когда общего режима нет (или доска в старой
// папке не вошла в общую). Писать в неё нельзя: у того экземпляра свой реестр, свой указатель и своя блокировка,
// а доску затёрла бы наша версия. Любой другой board.json (файл проекта пользователя в другом формате) мы
// тоже не трогаем: для папок вне хранилища доска всегда `.motion-board/board.json`.
function isForeignBoardDir(dirPath: string): boolean {
  const resolved = path.resolve(dirPath);
  if (isStandaloneDir(resolved)) return false;
  if (path.basename(path.dirname(resolved)) !== 'storyboards') return false;
  if (fs.existsSync(path.join(resolved, '.motion-board'))) return false; // здесь уже есть своя вложенная доска
  return looksLikeMotionBoardFile(path.join(resolved, 'board.json'));
}

function foreignBoardError(dirPath: string): BoardError {
  const resolved = path.resolve(dirPath);
  return new BoardError(
    'board_foreign',
    'Это доска другого экземпляра Motion Board, здесь она не открывается',
    `${resolved} лежит вне хранилища этого экземпляра (${path.resolve(STANDALONE_STORYBOARDS_DIR)}), ` +
      `${SHARED_MODE ? 'в общую папку эта доска не вошла' : 'общий режим не включён'}. ` +
      'Чтобы не затереть чужую доску, запись и чтение отключены. Откройте её в том экземпляре, которому она принадлежит, ' +
      'или перенесите доски в общую папку скриптом scripts/merge-shared-data.mjs.'
  );
}

// Старые папки досок (до объединения) -> их место в общей папке. Нужна только в общем режиме.
let legacyMapCache: { mtimeMs: number; map: LegacyMap } | null = null;
function currentLegacyMap(): LegacyMap {
  if (!SHARED_MODE) return [];
  try {
    const st = fs.statSync(path.join(BOARD_DATA_DIR, LEGACY_MAP_FILE));
    if (legacyMapCache && legacyMapCache.mtimeMs === st.mtimeMs) return legacyMapCache.map;
    legacyMapCache = { mtimeMs: st.mtimeMs, map: readLegacyMap(BOARD_DATA_DIR) };
    return legacyMapCache.map;
  } catch {
    return [];
  }
}

function remapLegacyDir(dirPath: string): string {
  const resolved = path.resolve(dirPath);
  return SHARED_MODE ? remapLegacyPath(resolved, currentLegacyMap()) : resolved;
}

function getManifestPath(projectDir: string): { boardDir: string; manifestPath: string } {
  const resolved = path.resolve(projectDir);
  if (isForeignBoardDir(resolved)) throw foreignBoardError(resolved);
  const boardDir = isStandaloneDir(resolved) ? resolved : path.join(resolved, '.motion-board');
  return {
    boardDir,
    manifestPath: path.join(boardDir, 'board.json'),
  };
}

function readRegistry(): RegistryState {
  try {
    if (fs.existsSync(REGISTRY_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(REGISTRY_FILE, 'utf8')) as Partial<RegistryState>;
      const hiddenDirs = Array.isArray(parsed.hiddenDirs)
        ? parsed.hiddenDirs.map((d) => path.resolve(d))
        : [];
      const hiddenSet = new Set(hiddenDirs);
      const storyboards = (Array.isArray(parsed.storyboards) ? parsed.storyboards : []).filter(
        (s) => s.projectDir && fs.existsSync(s.projectDir) && !hiddenSet.has(path.resolve(s.projectDir))
      );
      return { storyboards, hiddenDirs };
    }
  } catch {
    // ignore corrupt registry
  }
  return { storyboards: [], hiddenDirs: [] };
}

function writeRegistry(state: RegistryState): void {
  writeFileAtomic(REGISTRY_FILE, JSON.stringify(state, null, 2));
}

interface RegisterOpts {
  projectDir: string;
  slug: string;
  title: string;
  aspect: AspectRatio;
  shotCount: number;
  forceUnhide?: boolean;
}

// Реестр общий для экземпляров: «прочитать–изменить–записать» идёт под межпроцессной блокировкой,
// иначе два сервера затирают записи друг друга.
function registerStoryboard(opts: RegisterOpts): StoryboardInfo[] {
  return dataLock.run(() => registerStoryboardLocked(opts));
}

function registerStoryboardLocked(opts: RegisterOpts): StoryboardInfo[] {
  const reg = readRegistry();
  const resolvedDir = path.resolve(opts.projectDir);
  const hiddenSet = new Set(reg.hiddenDirs);

  if (hiddenSet.has(resolvedDir)) {
    if (!opts.forceUnhide) return reg.storyboards;
    hiddenSet.delete(resolvedDir);
    reg.hiddenDirs = Array.from(hiddenSet);
  }

  const standalone = isStandaloneDir(resolvedDir);
  const existing = reg.storyboards.find(
    (s) => path.resolve(s.projectDir) === resolvedDir || (standalone && s.slug === opts.slug)
  );

  if (existing) {
    existing.projectDir = resolvedDir;
    existing.slug = opts.slug;
    existing.title = opts.title;
    existing.aspect = opts.aspect;
    existing.shotCount = opts.shotCount;
    existing.isStandalone = standalone;
    existing.updatedAt = new Date().toISOString();
  } else {
    reg.storyboards.unshift({
      slug: opts.slug,
      title: opts.title,
      aspect: opts.aspect,
      projectDir: resolvedDir,
      isStandalone: standalone,
      shotCount: opts.shotCount,
      updatedAt: new Date().toISOString(),
    });
  }

  writeRegistry(reg);
  return reg.storyboards;
}

function hideStoryboard(targetProjectDir: string): StoryboardInfo[] {
  return dataLock.run(() => hideStoryboardLocked(targetProjectDir));
}

function hideStoryboardLocked(targetProjectDir: string): StoryboardInfo[] {
  const reg = readRegistry();
  const resolved = path.resolve(targetProjectDir);
  if (!reg.hiddenDirs.includes(resolved)) {
    reg.hiddenDirs.push(resolved);
  }
  reg.storyboards = reg.storyboards.filter((s) => path.resolve(s.projectDir) !== resolved);
  writeRegistry(reg);
  return reg.storyboards;
}

// «Последняя раскадровка, с которой работали»: на неё открывается доска после перезапуска сервера.
// Пишем только при реальной работе (открыли, переключили, создали, правка шота/комментария); чтение
// (state, SSE, медиа, камера) указатель не двигает: иначе старая вкладка перекидывает его на чужую доску.
let rememberedActiveDir = '';
function rememberActiveDir(projectDir: string): void {
  const resolved = path.resolve(projectDir);
  if (resolved === rememberedActiveDir) return;
  try {
    writeFileAtomic(ACTIVE_SB_FILE, JSON.stringify({ projectDir: resolved }, null, 2));
    rememberedActiveDir = resolved;
  } catch {
    // ignore
  }
}

// Самая недавно использованная раскадровка из списка (updatedAt обновляется при каждом открытии доски)
function mostRecentStoryboard(list: StoryboardInfo[]): StoryboardInfo | undefined {
  let best: StoryboardInfo | undefined;
  let bestTs = -Infinity;
  for (const sb of list) {
    const ts = Date.parse(sb.updatedAt);
    const t = Number.isFinite(ts) ? ts : -Infinity;
    if (!best || t > bestTs) {
      best = sb;
      bestTs = t;
    }
  }
  return best;
}

function shortForError(raw: string): string {
  const s = raw.trim();
  return s.length > 60 ? `${s.slice(0, 59)}…` : s;
}

function resolveProjectDir(explicitDirOrSlug?: string, opts: { remember?: boolean } = {}): string {
  const remember = opts.remember !== false;
  const noteActive = (dir: string) => {
    if (isForeignBoardDir(dir)) throw foreignBoardError(dir); // чужую доску не открываем и «последней» не запоминаем
    if (remember) rememberActiveDir(dir);
  };
  if (explicitDirOrSlug && explicitDirOrSlug.trim()) {
    const raw = expandTilde(explicitDirOrSlug.trim());
    const looksLikeSlug = !raw.includes('/') && !raw.includes('\\');
    if (looksLikeSlug) {
      const reg = readRegistry();
      const bySlug = reg.storyboards.find((s) => s.slug === raw);
      if (bySlug && fs.existsSync(bySlug.projectDir)) {
        noteActive(bySlug.projectDir);
        return path.resolve(bySlug.projectDir);
      }
      const standaloneCand = path.join(STANDALONE_STORYBOARDS_DIR, slugify(raw));
      if (fs.existsSync(standaloneCand)) {
        noteActive(standaloneCand);
        return path.resolve(standaloneCand);
      }
    }
    // Имя без слэшей — это slug: от текущей папки процесса его не резолвим (она случайна).
    const resolved = remapLegacyDir(raw);
    if (!looksLikeSlug && fs.existsSync(resolved)) {
      if (!fs.statSync(resolved).isDirectory()) {
        throw new BoardError(
          'board_not_found',
          `«${shortForError(explicitDirOrSlug)}» — не папка проекта`,
          `Путь ${resolved} указывает на файл. Нужна папка проекта или slug раскадровки.`
        );
      }
      noteActive(resolved);
      return resolved;
    }
    // Явно указанная, но не найденная раскадровка — ошибка, а не тихая запись в «активную» доску.
    throw new BoardError(
      'board_not_found',
      `Раскадровка не найдена: «${shortForError(explicitDirOrSlug)}»`,
      'Укажите существующую папку проекта или slug из списка раскадровок. Новую доску создаёт create_or_open_storyboard.'
    );
  }

  try {
    if (fs.existsSync(ACTIVE_SB_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(ACTIVE_SB_FILE, 'utf8')) as { projectDir?: string };
      if (parsed.projectDir && fs.existsSync(parsed.projectDir) && !isForeignBoardDir(parsed.projectDir)) {
        return path.resolve(parsed.projectDir);
      }
    }
  } catch {
    // ignore
  }

  // Указателя нет или он устарел: берём последнюю использованную раскадровку из списка, а не просто первую
  const reg = readRegistry();
  const recent = mostRecentStoryboard(reg.storyboards.filter((sb) => !isForeignBoardDir(sb.projectDir)));
  if (recent) {
    noteActive(recent.projectDir);
    return path.resolve(recent.projectDir);
  }

  const defaultDir = path.join(STANDALONE_STORYBOARDS_DIR, 'quick-storyboard');
  fs.mkdirSync(defaultDir, { recursive: true });
  rememberActiveDir(defaultDir);
  return defaultDir;
}

// skipMedia: не обращаться к диску за видео и постерами (url/exists остаются пустыми). Нужно опросу диска: он проверяет
// только то, что файл доски разбирается, и сам асинхронно смотрит медиа.
function hydrateManifest(
  raw: Partial<StoryboardManifest>,
  projectDir: string,
  opts?: { skipMedia?: boolean }
): StoryboardManifest {
  const resolvedDir = path.resolve(projectDir);
  const fallbackSlug = slugify(raw.slug || path.basename(resolvedDir));
  const aspect = asAspect(raw.aspect, '16:9');
  const fps = Number.isFinite(Number(raw.fps)) && Number(raw.fps) > 0 ? Number(raw.fps) : 30;

  const rawShots = Array.isArray(raw.shots) ? raw.shots : [];
  const sceneMap = new Map<string, SceneEntry>();

  if (Array.isArray(raw.scenes)) {
    raw.scenes.forEach((sc, idx) => {
      if (!sc || !sc.id) return;
      sceneMap.set(sc.id, {
        id: String(sc.id),
        title: String(sc.title || sc.id),
        order: Number.isFinite(Number(sc.order)) ? Number(sc.order) : idx,
      });
    });
  }

  const shots: ShotEntry[] = rawShots.map((sh, idx) => {
    const sceneId = String(sh.sceneId || 'S01');
    if (!sceneMap.has(sceneId)) {
      sceneMap.set(sceneId, {
        id: sceneId,
        title: String(sh.sceneTitle || sceneId),
        order: sceneMap.size,
      });
    } else if (sh.sceneTitle && sceneMap.get(sceneId)?.title === sceneId) {
      sceneMap.get(sceneId)!.title = String(sh.sceneTitle);
    }

    const startSec = Number.isFinite(Number(sh.startSec)) ? Math.max(0, Number(sh.startSec)) : 0;
    const endSec = Number.isFinite(Number(sh.endSec))
      ? Math.max(startSec, Number(sh.endSec))
      : startSec + 3;

    const clipStartSec = Number.isFinite(Number(sh.clipStartSec)) ? Number(sh.clipStartSec) : undefined;
    const clipEndSec = Number.isFinite(Number(sh.clipEndSec)) ? Number(sh.clipEndSec) : undefined;

    const noMedia = { exists: false } as { url?: string; exists: boolean };
    const videoInfo = opts?.skipMedia ? noMedia : buildMediaRouteInfo(sh.videoPath, resolvedDir);
    const explicitPoster = opts?.skipMedia ? noMedia : buildMediaRouteInfo(sh.posterPath, resolvedDir);

    // If no explicit poster image was given, point to lazy server-cached single-frame JPEG so sleeping cards use 0 <video> decoders
    const autoPosterUrl =
      !explicitPoster.exists && videoInfo.exists
        ? buildAutoPosterUrl(sh.videoPath, clipStartSec ?? 0.08, resolvedDir)
        : undefined;

    const posterUrl = explicitPoster.exists ? explicitPoster.url : autoPosterUrl;
    const posterExists = explicitPoster.exists || Boolean(autoPosterUrl);

    return {
      id: String(sh.id || `shot-${idx + 1}`),
      sceneId,
      sceneTitle: sh.sceneTitle ? String(sh.sceneTitle) : sceneMap.get(sceneId)?.title,
      order: Number.isFinite(Number(sh.order)) ? Number(sh.order) : idx,
      aspect: sh.aspect ? asAspect(sh.aspect, aspect) : undefined,
      startSec,
      endSec,
      videoPath: sh.videoPath ? String(sh.videoPath) : undefined,
      videoUrl: videoInfo.url,
      videoExists: videoInfo.exists,
      clipStartSec,
      clipEndSec,
      posterPath: sh.posterPath ? String(sh.posterPath) : undefined,
      posterUrl,
      posterExists,
      voiceLine: typeof sh.voiceLine === 'string' ? sh.voiceLine : '',
      tags: Array.isArray(sh.tags) ? sh.tags.map((t) => String(t)).filter(Boolean) : [],
      notes: typeof sh.notes === 'string' && sh.notes.trim() ? sh.notes.trim() : undefined,
      status: asShotStatus(sh.status, 'draft'),
      updatedAt: sh.updatedAt || new Date().toISOString(),
    };
  });

  const scenes = Array.from(sceneMap.values()).sort((a, b) => a.order - b.order);
  const sceneOrderIndex = new Map(scenes.map((sc, i) => [sc.id, i]));

  shots.sort((a, b) => {
    const scDiff = (sceneOrderIndex.get(a.sceneId) ?? 0) - (sceneOrderIndex.get(b.sceneId) ?? 0);
    if (scDiff !== 0) return scDiff;
    if (a.order !== b.order) return a.order - b.order;
    return a.startSec - b.startSec;
  });

  const comments: ShotComment[] = (Array.isArray(raw.comments) ? raw.comments : []).map((c, idx) => ({
    id: String(c.id || `cmt-${idx + 1}`),
    number: Number.isFinite(Number(c.number)) ? Number(c.number) : idx + 1,
    shotId: String(c.shotId || ''),
    sceneId: String(c.sceneId || ''),
    kind: c.kind === 'note' ? 'note' : 'pin',
    xPct: Number.isFinite(Number(c.xPct)) ? Number(c.xPct) : undefined,
    yPct: Number.isFinite(Number(c.yPct)) ? Number(c.yPct) : undefined,
    pinSpace: c.pinSpace === 'frame' ? 'frame' : undefined,
    timecodeSec: Number.isFinite(Number(c.timecodeSec)) ? Number(c.timecodeSec) : undefined,
    clipOffsetSec: Number.isFinite(Number(c.clipOffsetSec)) ? Number(c.clipOffsetSec) : undefined,
    comment: String(c.comment || ''),
    resolved: Boolean(c.resolved),
    createdAt: c.createdAt || new Date().toISOString(),
    // v1.3.0: пометка «что исправлено» и время закрытия (поля перечислены явно: иначе гидратация их теряла бы)
    resolution: typeof c.resolution === 'string' && c.resolution.trim() ? c.resolution.trim() : undefined,
    resolvedAt: typeof c.resolvedAt === 'string' && c.resolvedAt ? c.resolvedAt : undefined,
  }));

  const maxNum = comments.reduce((m, c) => Math.max(m, c.number || 0), 0);

  return {
    version: 1,
    slug: fallbackSlug,
    title: String(
      raw.title || (fallbackSlug === 'quick-storyboard' ? 'Быстрая раскадровка' : path.basename(resolvedDir))
    ),
    projectDir: resolvedDir,
    aspect,
    fps,
    viewport: raw.viewport || { panX: 48, panY: 68, scale: 0.72 },
    wheelMode: raw.wheelMode === 'zoom' ? 'zoom' : 'pan',
    scenes,
    shots,
    comments,
    nextCommentNumber: Math.max(Number(raw.nextCommentNumber) || 1, maxNum + 1),
  };
}

// Подпись медиа: по каждому шоту путь + mtime + размер видео и постера. Строки сортируются, поэтому не зависят от порядка
// шотов; синхронная (после действий) и асинхронная (опрос) версии дают одну и ту же строку.
type MediaSigShot = Pick<ShotEntry, 'id' | 'videoPath' | 'posterPath'>;

function computeDiskMediaSignature(shots: MediaSigShot[], projectDir: string): string {
  return shots
    .map((s) => `${s.id}|${getMediaMtimeSignature(s.videoPath, projectDir)}|${getMediaMtimeSignature(s.posterPath, projectDir)}`)
    .sort()
    .join(';;');
}

const POLL_FS_PARALLEL = 16; // сколько шотов проверяем одновременно: не заваливаем пул потоков ФС

async function computeDiskMediaSignatureAsync(shots: MediaSigShot[], projectDir: string): Promise<string> {
  const parts: string[] = [];
  for (let i = 0; i < shots.length; i += POLL_FS_PARALLEL) {
    const batch = shots.slice(i, i + POLL_FS_PARALLEL);
    const sigs = await Promise.all(
      batch.map(
        async (s) =>
          `${s.id}|${await getMediaMtimeSignatureAsync(s.videoPath, projectDir)}|${await getMediaMtimeSignatureAsync(s.posterPath, projectDir)}`
      )
    );
    parts.push(...sigs);
  }
  return parts.sort().join(';;');
}

// Подпись содержимого board.json без «камеры» (viewport, wheelMode) и пути: правка доски другим экземпляром
// меняет её, а перемещение холста в чужом окне нет (иначе окно дёргалось бы от каждого жеста соседа).
function boardSignatureFromRaw(raw: string): string {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const { viewport: _v, wheelMode: _w, projectDir: _p, ...rest } = parsed as Record<string, unknown>;
      return crypto.createHash('sha1').update(JSON.stringify(rest)).digest('hex');
    }
  } catch {
    // ниже: подпись по сырому тексту
  }
  return `raw:${crypto.createHash('sha1').update(raw).digest('hex')}`;
}

function readBoardSignature(projectDir: string): string {
  try {
    return boardSignatureFromRaw(fs.readFileSync(getManifestPath(projectDir).manifestPath, 'utf8'));
  } catch {
    return 'none';
  }
}

// Подпись списка раскадровок без updatedAt: updatedAt двигается при каждом чтении, и два сервера
// будили бы друг друга по кругу.
function registrySignatureOf(reg: RegistryState): string {
  return JSON.stringify({
    s: reg.storyboards.map((x) => [x.slug, x.title, x.aspect, path.resolve(x.projectDir), x.shotCount, x.isStandalone]),
    h: [...reg.hiddenDirs].sort(),
  });
}

function registrySignature(): string {
  return registrySignatureOf(readRegistry());
}

// Что считаем «диск изменился»: медиа-файлы, сама доска (в том числе правка другим экземпляром) и список раскадровок
function computeDiskSignature(manifest: StoryboardManifest, projectDir: string): string {
  return `${computeDiskMediaSignature(manifest.shots, projectDir)}##${readBoardSignature(projectDir)}##${registrySignature()}`;
}

// Копия битого board.json рядом с ним: одно имя на одно содержимое (хэш), поэтому повторные чтения
// (опрос диска, повторные запросы) не плодят копий. Сам board.json здесь НЕ трогаем.
function corruptCopyPath(manifestPath: string, fingerprint: string): string {
  return path.join(path.dirname(manifestPath), `board.corrupt-${fingerprint}.json`);
}

function preserveCorruptCopy(manifestPath: string, raw: string, fingerprint: string): string | undefined {
  const copyPath = corruptCopyPath(manifestPath, fingerprint);
  try {
    if (!fs.existsSync(copyPath)) writeFileAtomic(copyPath, raw);
    return copyPath;
  } catch {
    return undefined;
  }
}

// То же без блокировки цикла событий (опрос диска)
async function preserveCorruptCopyAsync(manifestPath: string, raw: string, fingerprint: string): Promise<string | undefined> {
  const copyPath = corruptCopyPath(manifestPath, fingerprint);
  try {
    if (!(await fsp.access(copyPath).then(() => true, () => false))) {
      const tmp = `${copyPath}.${process.pid}.${Date.now()}.tmp`;
      try {
        const fh = await fsp.open(tmp, 'w');
        try {
          await fh.writeFile(raw);
          await fh.sync();
        } finally {
          await fh.close();
        }
        await fsp.rename(tmp, copyPath);
      } catch (err) {
        await fsp.unlink(tmp).catch(() => undefined);
        throw err;
      }
    }
    return copyPath;
  } catch {
    return undefined;
  }
}

function corruptBoardError(manifestPath: string, raw: string, cause: unknown, copyPath: string | undefined, fingerprint: string): BoardError {
  return new BoardError(
    'board_corrupt',
    copyPath
      ? 'Файл доски повреждён. Он не изменён, копия сохранена рядом'
      : 'Файл доски повреждён. Он не изменён',
    `${manifestPath}${copyPath ? `; копия: ${copyPath}` : ''}; причина: ${
      cause instanceof Error ? cause.message : String(cause)
    }. Исправьте JSON или переименуйте файл (тогда создастся новая пустая доска).`,
    fingerprint
  );
}

function rawFingerprint(raw: string): string {
  return crypto.createHash('sha1').update(raw).digest('hex').slice(0, 8);
}

// Разбор файла доски. skipMedia: без обращений к диску (см. hydrateManifest). Не объект / сломанная структура -> исключение.
function parseBoardRaw(raw: string, projectDir: string, opts?: { skipMedia?: boolean }): StoryboardManifest {
  const parsed = JSON.parse(raw) as unknown;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('board.json: ожидался объект');
  }
  return hydrateManifest(parsed as Partial<StoryboardManifest>, projectDir, opts);
}

// Читает board.json. null — файла нет или он пустой (терять нечего). Битый файл -> BoardError, без перезаписи.
function readManifestFile(projectDir: string): StoryboardManifest | null {
  const { manifestPath } = getManifestPath(projectDir);
  let raw: string;
  try {
    raw = fs.readFileSync(manifestPath, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
  if (!raw.trim()) return null;
  try {
    return parseBoardRaw(raw, projectDir);
  } catch (cause) {
    const fingerprint = rawFingerprint(raw);
    throw corruptBoardError(manifestPath, raw, cause, preserveCorruptCopy(manifestPath, raw, fingerprint), fingerprint);
  }
}

function ensureManifest(projectDir: string): StoryboardManifest {
  const { boardDir } = getManifestPath(projectDir);
  fs.mkdirSync(boardDir, { recursive: true });

  const existing = readManifestFile(projectDir);
  if (existing) return existing;
  // Доски нет: создаём под блокировкой и перечитываем. Другой экземпляр мог создать и уже править её,
  // и пустая заготовка не должна лечь поверх.
  return dataLock.run(() => {
    const again = readManifestFile(projectDir);
    return again ?? createFreshManifest(projectDir);
  });
}

function createFreshManifest(projectDir: string): StoryboardManifest {
  let inferredTitle =
    path.basename(projectDir) === 'quick-storyboard' ? 'Быстрая раскадровка' : path.basename(projectDir);
  let inferredAspect: AspectRatio = '16:9';
  const rootSbJson = path.join(projectDir, 'storyboard.json');
  if (!isStandaloneDir(projectDir) && fs.existsSync(rootSbJson)) {
    try {
      const sb = JSON.parse(fs.readFileSync(rootSbJson, 'utf8')) as { title?: string; formats?: string[] };
      if (sb.title) inferredTitle = sb.title;
      if (Array.isArray(sb.formats) && sb.formats[0] === '9x16') inferredAspect = '9:16';
    } catch {
      // ignore
    }
  }

  const fresh = hydrateManifest(
    {
      slug: slugify(inferredTitle),
      title: inferredTitle,
      aspect: inferredAspect,
    },
    projectDir
  );
  saveManifest(projectDir, fresh, false);
  return fresh;
}

function stripTransientUrls(manifest: StoryboardManifest): StoryboardManifest {
  return {
    ...manifest,
    shots: manifest.shots.map(
      ({ videoUrl: _vu, videoExists: _ve, posterUrl: _pu, posterExists: _pe, ...rest }) => rest
    ),
  };
}

function saveManifest(projectDir: string, manifest: StoryboardManifest, broadcast = true): void {
  const resolved = path.resolve(projectDir);
  const { boardDir, manifestPath } = getManifestPath(resolved);
  fs.mkdirSync(boardDir, { recursive: true });
  writeFileAtomic(manifestPath, JSON.stringify(stripTransientUrls(manifest), null, 2));
  // v1.3.0: шаг истории ⌘Z пишется до рассылки, чтобы canUndo в SSE был уже новым
  if (historyCtx && historyCtx.dir === resolved) recordHistoryStep(resolved, manifest);
  lastDiskSignatureByDir.set(resolved, computeDiskSignature(manifest, resolved));
  if (broadcast) broadcastSseState(resolved);
}

// ============================================================================
// v1.3.0: ЕДИНАЯ ИСТОРИЯ ⌘Z / ⌘⇧Z ДОСКИ
// ============================================================================
// История лежит рядом с board.json (`<папка доски>/history.json`), а НЕ внутри него: подпись доски, восстановление битого
// файла и сравнение board.json остаются прежними. Пишется только внутри уже взятой блокировки (действия идут под
// dataLock.run) и только через writeFileAtomic: временных файлов не остаётся. В шаг входит содержимое доски (формат,
// сцены, шоты без вычисляемых url/exists, комментарии, счётчик номеров), но не камера, колесо, Safe Area и фильтры.
const HISTORY_FILE = 'history.json';
const HISTORY_LIMIT = 30;
const HISTORY_ACTIONS = new Set([
  'upsert_shots',
  'set_shot_status',
  'delete_shot',
  'add_comment',
  'update_comment',
  'delete_comment',
  'resolve_comments',
  'set_aspect',
  'update_shot',
  'rename_scene',
]);

interface BoardSnapshot {
  label: string;
  createdAt: string;
  aspect: AspectRatio;
  scenes: SceneEntry[];
  shots: ShotEntry[];
  comments: ShotComment[];
  nextCommentNumber: number;
}

interface HistoryState {
  version: 1;
  undo: BoardSnapshot[];
  redo: BoardSnapshot[];
}

interface HistoryMeta {
  canUndo: boolean;
  canRedo: boolean;
  undoLabel?: string;
  redoLabel?: string;
}

// Текущее отслеживаемое действие: saveManifest по нему записывает шаг (только если содержимое реально изменилось)
let historyCtx: { dir: string; label: string; before: BoardSnapshot } | null = null;

function historyFileOf(projectDir: string): string {
  return path.join(getManifestPath(projectDir).boardDir, HISTORY_FILE);
}

function snapshotOf(m: StoryboardManifest, label: string): BoardSnapshot {
  const clean = stripTransientUrls(m);
  return JSON.parse(
    JSON.stringify({
      label,
      createdAt: new Date().toISOString(),
      aspect: clean.aspect,
      scenes: clean.scenes,
      shots: clean.shots,
      comments: clean.comments,
      nextCommentNumber: clean.nextCommentNumber,
    })
  ) as BoardSnapshot;
}

// Ключ сравнения «изменилось ли содержимое»: без updatedAt (повторный upsert того же шота не должен давать шаг)
function snapshotKey(s: BoardSnapshot): string {
  return JSON.stringify({
    a: s.aspect,
    sc: s.scenes,
    sh: s.shots.map(({ updatedAt: _u, ...rest }) => rest),
    c: s.comments,
  });
}

function isSnapshot(v: unknown): v is BoardSnapshot {
  const s = v as BoardSnapshot;
  return Boolean(s) && typeof s === 'object' && Array.isArray(s.shots) && Array.isArray(s.comments) && Array.isArray(s.scenes);
}

function readHistory(file: string): HistoryState {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<HistoryState>;
    return {
      version: 1,
      undo: Array.isArray(parsed.undo) ? parsed.undo.filter(isSnapshot) : [],
      redo: Array.isArray(parsed.redo) ? parsed.redo.filter(isSnapshot) : [],
    };
  } catch {
    return { version: 1, undo: [], redo: [] }; // нет файла или он битый: история пуста, доска не страдает
  }
}

const historyMetaCache = new Map<string, { mtimeMs: number; size: number; meta: HistoryMeta }>();

function writeHistory(file: string, state: HistoryState): void {
  writeFileAtomic(file, JSON.stringify(state));
  historyMetaCache.delete(file);
}

function historyMetaOf(projectDir: string): HistoryMeta {
  const empty: HistoryMeta = { canUndo: false, canRedo: false };
  try {
    const file = historyFileOf(projectDir);
    let st: fs.Stats;
    try {
      st = fs.statSync(file);
    } catch {
      return empty;
    }
    const cached = historyMetaCache.get(file);
    if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) return cached.meta;
    const h = readHistory(file);
    const meta: HistoryMeta = {
      canUndo: h.undo.length > 0,
      canRedo: h.redo.length > 0,
      undoLabel: h.undo[h.undo.length - 1]?.label,
      redoLabel: h.redo[h.redo.length - 1]?.label,
    };
    historyMetaCache.set(file, { mtimeMs: st.mtimeMs, size: st.size, meta });
    return meta;
  } catch {
    return empty;
  }
}

function recordHistoryStep(projectDir: string, manifest: StoryboardManifest): void {
  const ctx = historyCtx;
  if (!ctx) return;
  try {
    const after = snapshotOf(manifest, ctx.label);
    if (snapshotKey(after) === snapshotKey(ctx.before)) return; // ничего не изменилось — пустой шаг не пишем
    const file = historyFileOf(projectDir);
    const h = readHistory(file);
    h.undo.push({ ...ctx.before, label: ctx.label });
    while (h.undo.length > HISTORY_LIMIT) h.undo.shift();
    h.redo = []; // новая правка обнуляет «повтор»
    writeHistory(file, h);
    ctx.before = after;
  } catch (err) {
    // Сбой записи истории не должен ломать саму правку доски
    process.stderr.write(`[motion-board] история ⌘Z не записана: ${err instanceof Error ? err.message : String(err)}\n`);
  }
}

// Подпись шага для тоста «Отменено: …»
function historyLabel(action: string, args: Record<string, unknown>, m: StoryboardManifest): string {
  const shotId = String(args.shotId || '');
  const commentNo = () => {
    const c = m.comments.find((x) => x.id === String(args.commentId || ''));
    return c ? `#${c.number}` : '';
  };
  switch (action) {
    case 'upsert_shots': {
      const list = Array.isArray(args.shots) ? (args.shots as Array<Record<string, unknown>>) : [];
      const first = list[0] ? String(list[0].id || '') : '';
      if (args.createOnly === true && list.length === 1) return `добавление шота ${first}`;
      return list.length === 1 ? `обновление шота ${first}` : `обновление шотов (${list.length})`;
    }
    case 'set_shot_status':
      return `статус ${shotId}`;
    case 'delete_shot':
      return `удаление шота ${shotId}`;
    case 'add_comment':
      return `комментарий #${m.nextCommentNumber}`;
    case 'update_comment':
      if (typeof args.resolved === 'boolean') return `${args.resolved ? 'закрытие' : 'возврат'} комментария ${commentNo()}`.trim();
      return `правка комментария ${commentNo()}`.trim();
    case 'delete_comment':
      return `удаление комментария ${commentNo()}`.trim();
    case 'resolve_comments':
      return 'закрытие комментариев';
    case 'set_aspect':
      return `формат ${asAspect(args.aspect, m.aspect)}`;
    case 'update_shot':
      return `реплика ${shotId}`;
    case 'rename_scene':
      return `название сцены ${String(args.sceneId || '')}`;
    default:
      return action;
  }
}

function buildPayload(
  projectDir: string,
  opts?: { focusSceneId?: string; focusShotId?: string; forceUnhide?: boolean }
): MotionBoardPayload {
  const resolved = path.resolve(projectDir);
  const manifest = ensureManifest(resolved);
  const storyboards = registerStoryboard({
    projectDir: resolved,
    slug: manifest.slug,
    title: manifest.title,
    aspect: manifest.aspect,
    shotCount: manifest.shots.length,
    forceUnhide: opts?.forceUnhide,
  });
  // Подпись после записи реестра: свою запись реестра за чужое изменение не принимаем
  lastDiskSignatureByDir.set(resolved, computeDiskSignature(manifest, resolved));
  return {
    serverOrigin: `http://127.0.0.1:${boundPort}`,
    focusSceneId: opts?.focusSceneId,
    focusShotId: opts?.focusShotId,
    manifest,
    storyboards,
    ...historyMetaOf(resolved),
  };
}

function broadcastSseState(projectDir: string): void {
  const resolved = path.resolve(projectDir);
  const subs = sseClients.get(resolved);
  if (!subs || subs.size === 0) return;
  const payload = JSON.stringify(buildPayload(resolved));
  for (const res of subs) {
    try {
      res.write(`event: state\ndata: ${payload}\n\n`);
    } catch {
      subs.delete(res);
    }
  }
}

// Каким содержимым битого board.json мы уже «пожаловались» подписчикам (чтобы не слать ошибку каждые 2 с)
const corruptNotifiedByDir = new Map<string, string>();

function broadcastSseBoardError(projectDir: string, err: BoardError): void {
  const subs = sseClients.get(path.resolve(projectDir));
  if (!subs || subs.size === 0) return;
  const data = JSON.stringify(errorBody(err));
  for (const res of subs) {
    try {
      res.write(`event: board_error\ndata: ${data}\n\n`);
    } catch {
      subs.delete(res);
    }
  }
}

// ---- Асинхронные чтения для опроса диска ----
// Опрос идёт раз в 2 с для каждой открытой доски и работает в том же процессе, что отдача видео (Range) и MCP по stdio.
// Поэтому в нём нет синхронных вызовов ФС: на 100+ шотов это тысячи вызовов за тик, а на медленном или сетевом диске
// (/Volumes) процесс стоял бы секундами. Все чтения здесь через fs/promises, результат тот же, что у синхронных версий.
const fileExists = (p: string): Promise<boolean> => fsp.access(p).then(() => true, () => false);

async function looksLikeMotionBoardFileAsync(file: string): Promise<boolean> {
  try {
    const parsed = JSON.parse(await fsp.readFile(file, 'utf8')) as Record<string, unknown>;
    return (
      Boolean(parsed) &&
      typeof parsed === 'object' &&
      !Array.isArray(parsed) &&
      typeof parsed.slug === 'string' &&
      Array.isArray(parsed.shots) &&
      Array.isArray(parsed.comments)
    );
  } catch {
    return false;
  }
}

async function isForeignBoardDirAsync(dirPath: string): Promise<boolean> {
  const resolved = path.resolve(dirPath);
  if (isStandaloneDir(resolved)) return false;
  if (path.basename(path.dirname(resolved)) !== 'storyboards') return false;
  if (await fileExists(path.join(resolved, '.motion-board'))) return false;
  return looksLikeMotionBoardFileAsync(path.join(resolved, 'board.json'));
}

async function getManifestPathAsync(projectDir: string): Promise<{ boardDir: string; manifestPath: string }> {
  const resolved = path.resolve(projectDir);
  if (await isForeignBoardDirAsync(resolved)) throw foreignBoardError(resolved);
  const boardDir = isStandaloneDir(resolved) ? resolved : path.join(resolved, '.motion-board');
  return { boardDir, manifestPath: path.join(boardDir, 'board.json') };
}

async function readRegistryAsync(): Promise<RegistryState> {
  try {
    const parsed = JSON.parse(await fsp.readFile(REGISTRY_FILE, 'utf8')) as Partial<RegistryState>;
    const hiddenDirs = Array.isArray(parsed.hiddenDirs) ? parsed.hiddenDirs.map((d) => path.resolve(d)) : [];
    const hiddenSet = new Set(hiddenDirs);
    const candidates = (Array.isArray(parsed.storyboards) ? parsed.storyboards : []).filter(
      (s) => s.projectDir && !hiddenSet.has(path.resolve(s.projectDir))
    );
    const present = await Promise.all(candidates.map((s) => fileExists(s.projectDir)));
    return { storyboards: candidates.filter((_, i) => present[i]), hiddenDirs };
  } catch {
    return { storyboards: [], hiddenDirs: [] }; // нет файла или битый реестр (как в readRegistry)
  }
}

// Один проход опроса по одной доске. Только читает. Бросает BoardError('board_corrupt') для битого файла доски.
async function pollBoardOnce(projectDir: string): Promise<void> {
  const { manifestPath } = await getManifestPathAsync(projectDir);
  const sigAtStart = lastDiskSignatureByDir.get(projectDir);
  let raw: string;
  try {
    raw = await fsp.readFile(manifestPath, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw err;
  }
  if (!raw.trim()) return;
  let manifest: StoryboardManifest;
  try {
    manifest = parseBoardRaw(raw, projectDir, { skipMedia: true });
  } catch (cause) {
    const fingerprint = rawFingerprint(raw);
    const copy = await preserveCorruptCopyAsync(manifestPath, raw, fingerprint);
    throw corruptBoardError(manifestPath, raw, cause, copy, fingerprint);
  }
  corruptNotifiedByDir.delete(projectDir);
  const [media, reg] = await Promise.all([
    computeDiskMediaSignatureAsync(manifest.shots, projectDir),
    readRegistryAsync(),
  ]);
  const curSig = `${media}##${boardSignatureFromRaw(raw)}##${registrySignatureOf(reg)}`;
  // Пока мы читали, действие сервера уже обновило подпись и разослало состояние: наш снимок устарел, ждём следующий тик
  if (lastDiskSignatureByDir.get(projectDir) !== sigAtStart) return;
  if (sigAtStart !== undefined && curSig !== sigAtStart) {
    lastDiskSignatureByDir.set(projectDir, curSig);
    broadcastSseState(projectDir);
  } else if (sigAtStart === undefined) {
    lastDiskSignatureByDir.set(projectDir, curSig);
  }
}

// v1.3.0: фоновая очистка posters-cache/. Отдельный таймер (НЕ в опросе диска и НЕ синхронно при старте): первый проход
// через ~60 с после запуска, дальше раз в 45 минут; всё на fs/promises (cleanupPostersCache в media.ts).
// Переменные окружения (для тестов и тонкой настройки): MOTION_BOARD_POSTER_CLEANUP_DELAY_MS, …_INTERVAL_MS,
// MOTION_BOARD_POSTER_CACHE_MAX_MB, …_MAX_FILES, …_MAX_AGE_DAYS.
function envNumber(name: string, fallback: number, min = 0): number {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n >= min ? n : fallback;
}

let posterCleanupRunning = false;
function startPosterCacheJanitor(): void {
  const delay = envNumber('MOTION_BOARD_POSTER_CLEANUP_DELAY_MS', 60_000, 50);
  const interval = envNumber('MOTION_BOARD_POSTER_CLEANUP_INTERVAL_MS', 45 * 60_000, 1000);
  const opts = {
    maxBytes: envNumber('MOTION_BOARD_POSTER_CACHE_MAX_MB', 300, 0.001) * 1024 * 1024,
    maxFiles: envNumber('MOTION_BOARD_POSTER_CACHE_MAX_FILES', 1500, 1),
    maxAgeMs: envNumber('MOTION_BOARD_POSTER_CACHE_MAX_AGE_DAYS', 14, 0.0001) * 24 * 60 * 60 * 1000,
  };
  const run = () => {
    if (posterCleanupRunning) return;
    posterCleanupRunning = true;
    void cleanupPostersCache(POSTERS_CACHE_DIR, opts)
      .then((r) => {
        if (r.removed || r.removedTmp) {
          process.stderr.write(
            `[motion-board] posters-cache: удалено ${r.removed} кадров (${Math.round(r.removedBytes / 1024)} КБ) и ${r.removedTmp} временных; осталось ${r.keptFiles}\n`
          );
        }
      })
      .catch(() => undefined)
      .finally(() => {
        posterCleanupRunning = false;
      });
  };
  setTimeout(() => {
    run();
    setInterval(run, interval).unref();
  }, delay).unref();
}

let diskPollRunning = false;

// Auto-detect ffmpeg / Remotion re-renders on disk while Motion Board is open.
// Опрос только ЧИТАЕТ: не создаёт папки и board.json, не переписывает битый файл. Тики не накладываются друг на друга.
function startDiskMediaPoller(): void {
  setInterval(() => {
    if (diskPollRunning) return;
    diskPollRunning = true;
    void (async () => {
      for (const [projectDir, subs] of [...sseClients.entries()]) {
        if (!subs || subs.size === 0) continue;
        try {
          await pollBoardOnce(projectDir);
        } catch (err) {
          if (err instanceof BoardError && err.code === 'board_corrupt') {
            if (corruptNotifiedByDir.get(projectDir) !== err.fingerprint) {
              corruptNotifiedByDir.set(projectDir, err.fingerprint || '');
              broadcastSseBoardError(projectDir, err);
            }
          }
          // остальные временные ошибки ФС игнорируем
        }
      }
    })().finally(() => {
      diskPollRunning = false;
    });
  }, 2000).unref();
}

function readJsonBody(req: http.IncomingMessage, maxBytes = 8 * 1024 * 1024): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error('Payload too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve(raw ? (JSON.parse(raw) as Record<string, unknown>) : {});
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

// ============================================================================
// UNIFIED STORYBOARD ACTIONS (SHARED BY MCP TOOLS & UI APP RPC)
// ============================================================================
const READ_ONLY_ACTIONS = new Set(['get_state', 'refresh_media', 'save_viewport']);

// Действие целиком идёт под межпроцессной блокировкой: доска читается с диска заново уже ВНУТРИ неё,
// поэтому правка другого экземпляра, сделанная секундой раньше, не затирается нашей записью.
function executeStoryboardAction(action: string, args: Record<string, unknown>): MotionBoardPayload {
  return dataLock.run(() => executeStoryboardActionLocked(action, args));
}

function executeStoryboardActionLocked(action: string, args: Record<string, unknown>): MotionBoardPayload {
  if (action === 'create_or_open_storyboard') {
    const title = String(args.title || 'Новая раскадровка').trim() || 'Новая раскадровка';
    const slug = slugify(typeof args.slug === 'string' && args.slug.trim() ? args.slug : title);
    let targetDir: string;

    if (typeof args.projectDir === 'string' && args.projectDir.trim()) {
      const expanded = remapLegacyDir(expandTilde(args.projectDir.trim()));
      if (isForeignBoardDir(expanded)) throw foreignBoardError(expanded);
      fs.mkdirSync(expanded, { recursive: true });
      targetDir = expanded;
    } else {
      targetDir = path.join(STANDALONE_STORYBOARDS_DIR, slug);
      fs.mkdirSync(targetDir, { recursive: true });
    }

    rememberActiveDir(targetDir);
    const manifest = ensureManifest(targetDir);
    manifest.title = title;
    manifest.slug = slug;
    if (args.aspect) manifest.aspect = asAspect(args.aspect, manifest.aspect);
    if (Number.isFinite(Number(args.fps)) && Number(args.fps) > 0) {
      manifest.fps = Number(args.fps);
    }
    saveManifest(targetDir, manifest, true);
    return buildPayload(targetDir, { forceUnhide: true });
  }

  if (action === 'switch_storyboard') {
    const targetDir = resolveProjectDir(typeof args.targetProjectDir === 'string' ? args.targetProjectDir : undefined);
    rememberActiveDir(targetDir);
    return buildPayload(targetDir, { forceUnhide: true });
  }

  if (action === 'hide_storyboard') {
    const targetRaw = String(args.targetProjectDir || '').trim();
    const targetDir = targetRaw ? remapLegacyDir(expandTilde(targetRaw)) : '';
    const remaining = targetDir ? hideStoryboard(targetDir) : readRegistry().storyboards;
    const curDir = resolveProjectDir(typeof args.projectDir === 'string' ? args.projectDir : undefined, {
      remember: false,
    });
    if (targetDir && path.resolve(curDir) === targetDir && remaining.length > 0) {
      const next = mostRecentStoryboard(remaining) ?? remaining[0];
      rememberActiveDir(next.projectDir);
      return buildPayload(next.projectDir);
    }
    return buildPayload(curDir);
  }

  // Чтение и камера не считаются «работой с доской»: указатель последней раскадровки они не двигают
  const projectDir = resolveProjectDir(typeof args.projectDir === 'string' ? args.projectDir : undefined, {
    remember: !READ_ONLY_ACTIONS.has(action),
  });
  const manifest = ensureManifest(projectDir);

  // v1.3.0: правки содержимого доски попадают в историю ⌘Z (шаг пишет saveManifest, если содержимое изменилось)
  if (!HISTORY_ACTIONS.has(action)) return runBoardAction(action, args, projectDir, manifest);
  historyCtx = {
    dir: path.resolve(projectDir),
    label: historyLabel(action, args, manifest),
    before: snapshotOf(manifest, ''),
  };
  try {
    return runBoardAction(action, args, projectDir, manifest);
  } finally {
    historyCtx = null;
  }
}

function runBoardAction(
  action: string,
  args: Record<string, unknown>,
  projectDir: string,
  manifest: StoryboardManifest
): MotionBoardPayload {
  if (action === 'get_state' || action === 'refresh_media') {
    if (action === 'refresh_media') {
      broadcastSseState(projectDir);
    }
    return buildPayload(projectDir);
  }

  if (action === 'save_viewport') {
    const panX = Number(args.panX);
    const panY = Number(args.panY);
    const scale = Number(args.scale);
    if (Number.isFinite(panX) && Number.isFinite(panY) && Number.isFinite(scale)) {
      manifest.viewport = {
        panX: Math.round(panX * 10) / 10,
        panY: Math.round(panY * 10) / 10,
        scale: Math.min(2.5, Math.max(0.05, Number(scale.toFixed(4)))),
      };
    }
    if (args.wheelMode === 'pan' || args.wheelMode === 'zoom') {
      manifest.wheelMode = args.wheelMode;
    }
    saveManifest(projectDir, manifest, false);
    return buildPayload(projectDir);
  }

  if (action === 'set_aspect') {
    manifest.aspect = asAspect(args.aspect, manifest.aspect);
    saveManifest(projectDir, manifest, true);
    return buildPayload(projectDir);
  }

  if (action === 'upsert_shots') {
    if (args.aspect) {
      manifest.aspect = asAspect(args.aspect, manifest.aspect);
    }

    const replaceAll = Boolean(args.replaceAll);
    const replaceScenes = Boolean(args.replaceScenes);

    if (replaceAll && Array.isArray(args.scenes)) {
      manifest.scenes = [];
    }

    if (Array.isArray(args.scenes)) {
      for (const rawSc of args.scenes as Array<Record<string, unknown>>) {
        const scId = String(rawSc.id || '').trim();
        if (!scId) continue;
        const existingSc = manifest.scenes.find((s) => s.id === scId);
        if (existingSc) {
          if (typeof rawSc.title === 'string' && rawSc.title.trim()) existingSc.title = rawSc.title.trim();
          if (Number.isFinite(Number(rawSc.order))) existingSc.order = Number(rawSc.order);
        } else {
          manifest.scenes.push({
            id: scId,
            title: typeof rawSc.title === 'string' && rawSc.title.trim() ? rawSc.title.trim() : scId,
            order: Number.isFinite(Number(rawSc.order)) ? Number(rawSc.order) : manifest.scenes.length,
          });
        }
      }
    }

    const incomingShots = Array.isArray(args.shots) ? (args.shots as Array<Record<string, unknown>>) : [];

    // createOnly (кнопка «Добавить шот» в UI): новый шот не должен молча перезаписать существующий.
    // Проверяем до любых изменений. Агент createOnly не передаёт: для него upsert по ID — штатная правка.
    if (args.createOnly === true) {
      for (const raw of incomingShots) {
        const id = String(raw.id || '').trim();
        if (!id) continue;
        if (manifest.shots.some((s) => s.id === id)) {
          throw new BoardError('shot_exists', `Шот ${id} уже есть на доске`, 'Выберите другой ID шота.');
        }
        if (manifest.comments.some((c) => c.shotId === id)) {
          throw new BoardError(
            'shot_id_taken',
            `ID ${id} занят комментариями удалённого шота`,
            'Выберите другой ID шота, чтобы старые комментарии не прикрепились к новому.'
          );
        }
      }
    }

    const incomingIds = new Set<string>();
    const touchedScenes = new Set<string>();
    let firstShotId: string | undefined;
    let firstSceneId: string | undefined;

    if (Array.isArray(args.scenes)) {
      for (const rawSc of args.scenes as Array<Record<string, unknown>>) {
        const scId = String(rawSc.id || '').trim();
        if (scId) touchedScenes.add(scId);
      }
    }

    for (let i = 0; i < incomingShots.length; i++) {
      const raw = incomingShots[i];
      const shotId = String(raw.id || '').trim();
      if (!shotId) continue;
      incomingIds.add(shotId);

      const existing = manifest.shots.find((s) => s.id === shotId);
      const sceneId = String(raw.sceneId || existing?.sceneId || 'S01').trim();
      touchedScenes.add(sceneId);
      const sceneTitle =
        typeof raw.sceneTitle === 'string' && raw.sceneTitle.trim() ? raw.sceneTitle.trim() : undefined;

      if (!firstShotId) firstShotId = shotId;
      if (!firstSceneId) firstSceneId = sceneId;

      const existingScene = manifest.scenes.find((sc) => sc.id === sceneId);
      if (!existingScene) {
        manifest.scenes.push({
          id: sceneId,
          title: sceneTitle || sceneId,
          order: manifest.scenes.length,
        });
      } else if (sceneTitle) {
        existingScene.title = sceneTitle;
      }

      const startSec = Number.isFinite(Number(raw.startSec))
        ? Math.max(0, Number(raw.startSec))
        : (existing?.startSec ?? 0);
      const endSec = Number.isFinite(Number(raw.endSec))
        ? Math.max(startSec, Number(raw.endSec))
        : (existing?.endSec ?? startSec + 3);

      const sceneShotsCount = manifest.shots.filter((s) => s.sceneId === sceneId && s.id !== shotId).length;
      const order = Number.isFinite(Number(raw.order))
        ? Number(raw.order)
        : (existing?.order ?? sceneShotsCount);

      const nextStatus: ShotStatus =
        raw.status !== undefined ? asShotStatus(raw.status, 'draft') : (existing?.status ?? 'draft');

      const nextTags = Array.isArray(raw.tags)
        ? raw.tags.map((t) => String(t).trim()).filter(Boolean)
        : (existing?.tags ?? []);

      const updated: ShotEntry = {
        id: shotId,
        sceneId,
        sceneTitle: sceneTitle ?? existing?.sceneTitle,
        order,
        aspect: raw.aspect ? asAspect(raw.aspect, manifest.aspect) : existing?.aspect,
        startSec,
        endSec,
        videoPath:
          raw.videoPath !== undefined
            ? String(raw.videoPath || '').trim() || undefined
            : existing?.videoPath,
        clipStartSec:
          raw.clipStartSec !== undefined
            ? Number.isFinite(Number(raw.clipStartSec))
              ? Number(raw.clipStartSec)
              : undefined
            : existing?.clipStartSec,
        clipEndSec:
          raw.clipEndSec !== undefined
            ? Number.isFinite(Number(raw.clipEndSec))
              ? Number(raw.clipEndSec)
              : undefined
            : existing?.clipEndSec,
        posterPath:
          raw.posterPath !== undefined
            ? String(raw.posterPath || '').trim() || undefined
            : existing?.posterPath,
        voiceLine:
          typeof raw.voiceLine === 'string' ? raw.voiceLine : (existing?.voiceLine ?? ''),
        tags: nextTags,
        notes:
          raw.notes !== undefined
            ? String(raw.notes || '').trim() || undefined
            : existing?.notes,
        status: nextStatus,
        updatedAt: new Date().toISOString(),
      };

      if (existing) {
        Object.assign(existing, updated);
      } else {
        manifest.shots.push(updated);
      }
    }

    if (replaceAll) {
      manifest.shots = manifest.shots.filter((s) => incomingIds.has(s.id));
    } else if (replaceScenes && touchedScenes.size > 0) {
      manifest.shots = manifest.shots.filter(
        (s) => !touchedScenes.has(s.sceneId) || incomingIds.has(s.id)
      );
    }

    if (replaceAll || replaceScenes) {
      // Комментарии исчезнувших шотов НЕ удаляем: они остаются в доске как «осиротевшие»
      // (list_shots_and_comments помечает их orphaned, resolve_comments их закрывает).
      // Если шот с тем же ID вернётся, комментарии снова привяжутся к нему.
      const activeSceneIds = new Set(manifest.shots.map((s) => s.sceneId));
      manifest.scenes = manifest.scenes.filter((sc) => activeSceneIds.has(sc.id));
    }

    const hydrated = hydrateManifest(manifest, projectDir);
    saveManifest(projectDir, hydrated, true);
    return buildPayload(projectDir, { focusSceneId: firstSceneId, focusShotId: firstShotId });
  }

  if (action === 'set_shot_status') {
    const shotId = String(args.shotId || '');
    const target = manifest.shots.find((s) => s.id === shotId);
    if (target) {
      target.status = asShotStatus(args.status, target.status);
      target.updatedAt = new Date().toISOString();
      saveManifest(projectDir, manifest, true);
    }
    return buildPayload(projectDir);
  }

  if (action === 'delete_shot') {
    const shotId = String(args.shotId || '');
    manifest.shots = manifest.shots.filter((s) => s.id !== shotId);
    // Комментарии удаляются вместе с шотом только по явной просьбе (`deleteComments: true`): так делает кнопка в
    // интерфейсе после подтверждения «Убрать шот и N комментариев». Во всех остальных случаях (агент, любой
    // вызов без флага) комментарии остаются как «осиротевшие» (orphaned), как после replaceScenes/replaceAll:
    // их видно в list_shots_and_comments, закрывает resolve_comments, а при возврате шота с тем же ID они
    // снова к нему привяжутся.
    if (args.deleteComments === true) {
      manifest.comments = manifest.comments.filter((c) => c.shotId !== shotId);
    }
    const activeSceneIds = new Set(manifest.shots.map((s) => s.sceneId));
    manifest.scenes = manifest.scenes.filter((sc) => activeSceneIds.has(sc.id));
    saveManifest(projectDir, manifest, true);
    return buildPayload(projectDir);
  }

  if (action === 'add_comment') {
    const shotId = String(args.shotId || '');
    const shot = manifest.shots.find((s) => s.id === shotId);
    if (!shot) throw new Error(`Shot not found: ${shotId}`);
    const text = String(args.comment || '').trim();
    if (!text) throw new Error('Comment text is empty');

    const num = manifest.nextCommentNumber++;
    const kind: 'pin' | 'note' = args.kind === 'note' ? 'note' : 'pin';
    const newComment: ShotComment = {
      id: `cmt-${Date.now()}-${num}`,
      number: num,
      shotId: shot.id,
      sceneId: shot.sceneId,
      kind,
      xPct: kind === 'pin' && Number.isFinite(Number(args.xPct)) ? Number(args.xPct) : undefined,
      yPct: kind === 'pin' && Number.isFinite(Number(args.yPct)) ? Number(args.yPct) : undefined,
      pinSpace: kind === 'pin' && args.pinSpace === 'frame' ? 'frame' : undefined,
      timecodeSec: Number.isFinite(Number(args.timecodeSec))
        ? Number(Number(args.timecodeSec).toFixed(2))
        : undefined,
      clipOffsetSec: Number.isFinite(Number(args.clipOffsetSec))
        ? Number(Number(args.clipOffsetSec).toFixed(2))
        : undefined,
      comment: text,
      resolved: false,
      createdAt: new Date().toISOString(),
    };
    manifest.comments.push(newComment);

    if (args.markChangesRequested !== false) {
      shot.status = 'changes_requested';
      shot.updatedAt = new Date().toISOString();
    }

    saveManifest(projectDir, manifest, true);
    return buildPayload(projectDir);
  }

  if (action === 'update_comment') {
    const commentId = String(args.commentId || '');
    const target = manifest.comments.find((c) => c.id === commentId);
    if (target) {
      if (typeof args.comment === 'string' && args.comment.trim()) {
        target.comment = args.comment.trim();
      }
      if (typeof args.resolved === 'boolean' && args.resolved !== target.resolved) {
        target.resolved = args.resolved;
        if (args.resolved) {
          target.resolvedAt = new Date().toISOString();
        } else {
          // Комментарий снова открыт: прежняя пометка «что исправлено» больше не верна
          delete target.resolution;
          delete target.resolvedAt;
        }
      }
      // v1.3.0: пометка «что исправлено» (пустая строка — убрать)
      if (typeof args.resolution === 'string') {
        const note = args.resolution.trim();
        if (note) target.resolution = note.slice(0, 500);
        else delete target.resolution;
      }
      saveManifest(projectDir, manifest, true);
    }
    return buildPayload(projectDir);
  }

  // v1.3.0: правка реплики диктора прямо на доске (двойной клик по реплике на карточке или в театр-плеере)
  if (action === 'update_shot') {
    const shotId = String(args.shotId || '');
    const target = manifest.shots.find((s) => s.id === shotId);
    if (!target) throw new BoardError('shot_not_found', `Шот ${shotId || '?'} не найден на доске`);
    if (typeof args.voiceLine === 'string') {
      const next = args.voiceLine.trim();
      if (next !== (target.voiceLine || '').trim()) {
        target.voiceLine = next;
        target.updatedAt = new Date().toISOString();
        saveManifest(projectDir, manifest, true);
      }
    }
    return buildPayload(projectDir);
  }

  // v1.3.0: переименование сцены (двойной клик по названию в шапке ряда). Название хранится и в сцене, и в
  // sceneTitle каждого её шота: обновляем оба, иначе после гидратации или в list_shots_and_comments вернётся старое.
  if (action === 'rename_scene') {
    const sceneId = String(args.sceneId || '');
    const title = typeof args.title === 'string' ? args.title.trim() : '';
    const scene = manifest.scenes.find((sc) => sc.id === sceneId);
    if (!scene) throw new BoardError('scene_not_found', `Сцена ${sceneId || '?'} не найдена на доске`);
    if (!title) throw new BoardError('scene_title_empty', 'Название сцены не может быть пустым');
    const shotsOfScene = manifest.shots.filter((s) => s.sceneId === sceneId);
    if (title !== scene.title || shotsOfScene.some((s) => s.sceneTitle !== title)) {
      scene.title = title.slice(0, 200);
      for (const sh of shotsOfScene) sh.sceneTitle = scene.title;
      saveManifest(projectDir, manifest, true);
    }
    return buildPayload(projectDir);
  }

  // v1.3.0: ⌘Z / ⌘⇧Z. Снимок из истории возвращается целиком (шот вместе с удалёнными комментариями), текущее
  // состояние уходит в противоположный стек. Номера комментариев не переиспользуются: счётчик не уменьшается.
  if (action === 'undo_board' || action === 'redo_board') {
    const isUndo = action === 'undo_board';
    const file = historyFileOf(projectDir);
    const hist = readHistory(file);
    const from = isUndo ? hist.undo : hist.redo;
    const to = isUndo ? hist.redo : hist.undo;
    const target = from.pop();
    if (!target) return buildPayload(projectDir); // нечего отменять/повторять: доска не меняется
    to.push(snapshotOf(manifest, target.label));
    while (to.length > HISTORY_LIMIT) to.shift();
    manifest.aspect = asAspect(target.aspect, manifest.aspect);
    manifest.scenes = target.scenes;
    manifest.shots = target.shots;
    manifest.comments = target.comments;
    manifest.nextCommentNumber = Math.max(Number(manifest.nextCommentNumber) || 1, Number(target.nextCommentNumber) || 1);
    const hydrated = hydrateManifest(manifest, projectDir);
    saveManifest(projectDir, hydrated, false);
    writeHistory(file, hist);
    broadcastSseState(projectDir);
    return buildPayload(projectDir);
  }

  if (action === 'delete_comment') {
    const commentId = String(args.commentId || '');
    manifest.comments = manifest.comments.filter((c) => c.id !== commentId);
    saveManifest(projectDir, manifest, true);
    return buildPayload(projectDir);
  }

  if (action === 'resolve_comments') {
    const numSet = new Set<number>(
      Array.isArray(args.commentNumbers)
        ? (args.commentNumbers as unknown[]).map((n) => Number(n)).filter((n) => Number.isFinite(n))
        : []
    );
    const shotSet = new Set<string>(
      Array.isArray(args.shotIds)
        ? (args.shotIds as unknown[]).map((s) => String(s)).filter(Boolean)
        : []
    );
    const hasFilter = numSet.size > 0 || shotSet.size > 0;
    const affectedShots = new Set<string>(shotSet);

    // v1.3.0: пометки «что исправлено»: общая resolution и индивидуальные resolutions { "номер": "текст" } (приоритетнее)
    const commonNote = typeof args.resolution === 'string' ? args.resolution.trim().slice(0, 500) : '';
    const perNote = new Map<number, string>();
    if (args.resolutions && typeof args.resolutions === 'object' && !Array.isArray(args.resolutions)) {
      for (const [k, v] of Object.entries(args.resolutions as Record<string, unknown>)) {
        const n = Number(String(k).replace(/^#/, ''));
        if (Number.isFinite(n) && typeof v === 'string' && v.trim()) perNote.set(n, v.trim().slice(0, 500));
      }
    }
    const noteFor = (c: ShotComment) => perNote.get(c.number) || commonNote;
    const nowIso = new Date().toISOString();

    for (const c of manifest.comments) {
      if (c.resolved) {
        // Уже закрытый комментарий, явно названный по номеру: можно дописать пометку, не трогая остальное
        const late = numSet.has(c.number) ? noteFor(c) : '';
        if (late) {
          c.resolution = late;
          if (!c.resolvedAt) c.resolvedAt = nowIso;
        }
        continue;
      }
      if (!hasFilter || numSet.has(c.number) || shotSet.has(c.shotId)) {
        c.resolved = true;
        c.resolvedAt = nowIso;
        const note = noteFor(c);
        if (note) c.resolution = note;
        affectedShots.add(c.shotId);
      }
    }

    if (args.resetShotStatusTo === 'draft' || args.resetShotStatusTo === 'approved') {
      const nextSt = args.resetShotStatusTo;
      for (const sh of manifest.shots) {
        if (affectedShots.has(sh.id)) {
          sh.status = nextSt;
          sh.updatedAt = new Date().toISOString();
        }
      }
    }

    saveManifest(projectDir, manifest, true);
    return buildPayload(projectDir);
  }

  throw new Error(`Unknown action: ${action}`);
}

// ============================================================================
// LOCAL HTTP SERVER (RANGE MEDIA STREAMING, AUTO-POSTERS, BOARD, RPC, SSE)
// ============================================================================
// Список разрешённых Origin — ЕДИНСТВЕННОЕ место, где его надо менять.
// Всегда разрешены: запрос без заголовка Origin (MCP, curl, <img>/<video> без CORS) и
// http://127.0.0.1:<порт сервера> / http://localhost:<порт сервера> (сама доска в браузере).
// Origin боковой панели Antigravity (MCP App в iframe) в коде НЕ найден и не проверен,
// поэтому здесь пусто. Если панель окажется «Origin: null» или своей схемой, впишите её
// сюда точной строкой (например 'null' или 'app://antigravity'). Не добавляйте 'null' без нужды:
// такой Origin может подделать любая страница через sandbox-iframe.
const EXTRA_ALLOWED_ORIGINS: readonly string[] = [];

function checkRequestAccess(
  req: http.IncomingMessage,
  port: number
): { ok: true } | { ok: false; reason: string } {
  const selfHosts = [`127.0.0.1:${port}`, `localhost:${port}`];
  // Host: защита от DNS rebinding (чужой домен, который резолвится в 127.0.0.1).
  const host = String(req.headers.host || '').toLowerCase();
  if (!selfHosts.includes(host)) return { ok: false, reason: 'bad host' };
  const origin = req.headers.origin;
  if (origin === undefined) return { ok: true };
  const o = String(origin);
  if (selfHosts.some((h) => o === `http://${h}`) || EXTRA_ALLOWED_ORIGINS.includes(o)) {
    return { ok: true };
  }
  return { ok: false, reason: 'origin not allowed' };
}

const PORT_RANGE_START = 4610;
const PORT_RANGE_END = 4628;
const PORT_FILE = path.join(PLUGIN_DATA_DIR, 'http-port.json');

function readRememberedPort(): number | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(PORT_FILE, 'utf8')) as { port?: unknown };
    const port = Number(parsed.port);
    return Number.isInteger(port) && port >= PORT_RANGE_START && port <= PORT_RANGE_END ? port : null;
  } catch {
    return null;
  }
}

function rememberPort(port: number): void {
  if (port < PORT_RANGE_START || port > PORT_RANGE_END) return;
  try {
    writeFileAtomic(PORT_FILE, JSON.stringify({ port }, null, 2));
  } catch {
    // ignore
  }
}

async function startHttpServer(): Promise<number> {
  const tryListen = (port: number): Promise<number> =>
    new Promise((resolve, reject) => {
      const handleRequest = async (req: http.IncomingMessage, res: http.ServerResponse) => {
        // Защита локального сервера: чужие Origin/Host -> 403 (в том числе на CORS-предзапрос).
        const access = checkRequestAccess(req, port);
        if (!access.ok) {
          res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
          res.end(`Forbidden: ${access.reason}`);
          return;
        }
        // CORS нужен только разрешённому Origin из списка; для того же origin заголовок не требуется.
        const reqOrigin = req.headers.origin;
        if (typeof reqOrigin === 'string' && reqOrigin) {
          res.setHeader('Access-Control-Allow-Origin', reqOrigin);
          res.setHeader('Vary', 'Origin');
        }
        if (req.method === 'OPTIONS') {
          res.setHeader('Access-Control-Allow-Methods', 'GET, POST, HEAD, OPTIONS');
          res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Range');
          res.writeHead(204);
          res.end();
          return;
        }

        const reqUrl = new URL(req.url || '/', `http://127.0.0.1:${port}`);
        const pathname = reqUrl.pathname;

        if (pathname === '/__mb/board' || pathname === '/board') {
          if (!fs.existsSync(APP_HTML_PATH)) {
            res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
            res.end('Motion Board UI bundle not built yet');
            return;
          }
          res.writeHead(200, {
            'Content-Type': 'text/html; charset=utf-8',
            'Cache-Control': 'no-store',
          });
          res.end(fs.readFileSync(APP_HTML_PATH, 'utf8'));
          return;
        }

        if (pathname === '/__mb/media') {
          const rawMediaPath = reqUrl.searchParams.get('path') || '';
          let projectDir: string | null = null;
          try {
            projectDir = resolveProjectDir(reqUrl.searchParams.get('project') || undefined, { remember: false });
          } catch {
            projectDir = null;
          }
          const resolvedMedia = projectDir ? resolveLocalMediaPath(rawMediaPath, projectDir) : null;
          if (!resolvedMedia) {
            res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
            res.end(`Media not found: ${rawMediaPath}`);
            return;
          }
          serveMediaFileWithRange(req, res, resolvedMedia);
          return;
        }

        if (pathname === '/__mb/auto-poster') {
          const rawMediaPath = reqUrl.searchParams.get('path') || '';
          const seekSec = Number(reqUrl.searchParams.get('t') || '0.08');
          let projectDir: string | null = null;
          try {
            projectDir = resolveProjectDir(reqUrl.searchParams.get('project') || undefined, { remember: false });
          } catch {
            projectDir = null;
          }
          const resolvedMedia = projectDir ? resolveLocalMediaPath(rawMediaPath, projectDir) : null;
          if (!resolvedMedia) {
            res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
            res.end('Video not found');
            return;
          }
          await serveAutoPoster(
            res,
            resolvedMedia,
            Number.isFinite(seekSec) ? Math.max(0, seekSec) : 0.08,
            POSTERS_CACHE_DIR
          );
          return;
        }

        if (pathname === '/__mb/api/state') {
          const projectDir = resolveProjectDir(reqUrl.searchParams.get('project') || undefined, { remember: false });
          const stateJson = JSON.stringify(buildPayload(projectDir));
          res.writeHead(200, {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'no-store',
          });
          res.end(stateJson);
          return;
        }

        if (pathname === '/__mb/api/events') {
          const projectDir = resolveProjectDir(reqUrl.searchParams.get('project') || undefined, { remember: false });
          res.writeHead(200, {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache, no-transform',
            Connection: 'keep-alive',
          });
          res.write('event: connected\ndata: {"ok":true}\n\n');
          const key = path.resolve(projectDir);
          let subs = sseClients.get(key);
          if (!subs) {
            subs = new Set();
            sseClients.set(key, subs);
          }
          subs.add(res);
          req.on('close', () => subs?.delete(res));
          return;
        }

        if (pathname === '/__mb/api/rpc' && req.method === 'POST') {
          try {
            const body = await readJsonBody(req);
            const action = String(body.action || '');
            const rpcArgs = (body.args || {}) as Record<string, unknown>;
            const result = executeStoryboardAction(action, rpcArgs);
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify(result));
          } catch (err) {
            res.writeHead(errorStatus(err), { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify(errorBody(err)));
          }
          return;
        }

        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: true, service: 'motion-board', version: SERVER_VERSION, port, shared: SHARED_MODE }));
      };

      // Любая ошибка в обработчике — ответ клиенту, а не необработанный reject (он бы уронил процесс).
      const srv = http.createServer((req, res) => {
        handleRequest(req, res).catch((err) => {
          if (res.headersSent) {
            res.destroy();
            return;
          }
          const status = err instanceof BoardError ? errorStatus(err) : 500;
          res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
          res.end(JSON.stringify(errorBody(err)));
        });
      });

      srv.once('error', reject);
      srv.listen(port, '127.0.0.1', () => resolve(port));
    });

  // Порт этого экземпляра запоминаем в его папке данных и при перезапуске пробуем занять сначала его:
  // иначе при перезапуске двух экземпляров (приложение и CLI) они меняются портами, и ссылка или вкладка
  // со старым адресом показывает доски чужого экземпляра (например, пустую «Быструю раскадровку»).
  const candidates: number[] = [];
  const remembered = readRememberedPort();
  if (remembered !== null) candidates.push(remembered);
  for (let p = PORT_RANGE_START; p <= PORT_RANGE_END; p++) {
    if (p !== remembered) candidates.push(p);
  }
  for (const p of candidates) {
    try {
      const bound = await tryListen(p);
      rememberPort(bound);
      return bound;
    } catch {
      // try next port
    }
  }
  return tryListen(0);
}

// ============================================================================
// MCP SERVER (SEP-1865 MCP Apps + Antigravity Side Pane)
// ============================================================================
async function main() {
  boundPort = await startHttpServer();
  startDiskMediaPoller();
  startPosterCacheJanitor();
  const boundOrigin = `http://127.0.0.1:${boundPort}`;

  const server = new Server(
    { name: 'motion-board', version: SERVER_VERSION },
    { capabilities: { tools: {}, resources: {} } }
  );

  const PANE_META = {
    ui: {
      resourceUri: APP_URI,
      visibility: ['model', 'app'],
    },
    'com.google.antigravity/ui': {
      entrypoints: [
        { type: 'aux_pane', title: 'Motion Board' },
        { type: 'global', title: 'Motion Board' },
      ],
    },
  };

  const INLINE_UPDATE_META = {
    ui: {
      resourceUri: APP_URI,
      visibility: ['model', 'app'],
    },
  };

  const APP_ONLY_META = {
    ui: {
      visibility: ['app'],
    },
  };

  const UI_CSP_META = {
    ui: {
      prefersBorder: false,
      csp: {
        connectDomains: [boundOrigin],
        resourceDomains: [boundOrigin],
      },
    },
  };

  server.setRequestHandler(ListResourcesRequestSchema, async () => ({
    resources: [
      {
        uri: APP_URI,
        name: 'Motion Board',
        description:
          'Режиссёрская раскадровка видеороликов (16:9 и 9:16): бесконечный холст по сценам, Play Scene со звуком, статусы и пин-комментарии с таймкодом паузы',
        mimeType: 'text/html;profile=mcp-app',
        _meta: UI_CSP_META,
      },
    ],
  }));

  server.setRequestHandler(ReadResourceRequestSchema, async (req) => {
    if (req.params.uri !== APP_URI) {
      throw new Error(`Unknown resource URI: ${req.params.uri}`);
    }
    const html = fs.readFileSync(APP_HTML_PATH, 'utf8');
    return {
      contents: [
        {
          uri: APP_URI,
          mimeType: 'text/html;profile=mcp-app',
          text: html,
          _meta: UI_CSP_META,
        },
      ],
    };
  });

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [
      {
        name: 'create_or_open_storyboard',
        title: 'Создать или открыть раскадровку на Motion Board',
        description:
          'Создаёт или открывает режиссёрскую раскадровку ролика (в <projectDir>/.motion-board/board.json или в автономном хранилище плагина) с форматом 16:9 или 9:16.',
        inputSchema: {
          type: 'object',
          properties: {
            title: { type: 'string', description: 'Название видеоролика.' },
            slug: { type: 'string', description: 'Короткий латинский slug (опционально).' },
            projectDir: {
              type: 'string',
              description:
                'Путь к папке видеопроекта (например ~/Movies/akronim/... или папка Remotion). Относительные пути к видео и кадрам будут резолвиться от неё.',
            },
            aspect: {
              type: 'string',
              enum: ['16:9', '9:16'],
              description: 'Формат карточек по умолчанию: 16:9 (YouTube/Remotion) или 9:16 (Reels/Shorts).',
            },
            fps: { type: 'number', description: 'Частота кадров проекта (по умолчанию 30).' },
          },
          required: ['title'],
        },
        _meta: INLINE_UPDATE_META,
      },
      {
        name: 'open_motion_board',
        title: 'Motion Board',
        description:
          'Открывает Motion Board в боковой панели Antigravity (и возвращает ссылку на полный экран) для просмотра шотов по сценам со звуком, Play Scene, статусов и комментариев.',
        inputSchema: {
          type: 'object',
          properties: {
            projectDir: {
              type: 'string',
              description: 'Путь к папке проекта или slug раскадровки (опционально).',
            },
            focusSceneId: { type: 'string', description: 'ID сцены для фокуса камеры.' },
            focusShotId: { type: 'string', description: 'ID шота для фокуса камеры.' },
          },
        },
        _meta: PANE_META,
      },
      {
        name: 'upsert_shots',
        title: 'Добавить или обновить шоты на Motion Board',
        description:
          'Пакетно создаёт или обновляет карточки шотов и ряды сцен. Передавайте локальные пути к MP4 и постерам на диске (без base64) — сервер раздаёт их через HTTP Range и автоматически кэширует постеры.',
        inputSchema: {
          type: 'object',
          properties: {
            projectDir: { type: 'string', description: 'Путь к папке видеопроекта или slug.' },
            aspect: { type: 'string', enum: ['16:9', '9:16'] },
            replaceAll: {
              type: 'boolean',
              description:
                'Если true — полностью заменяет список шотов доски переданным массивом (удаляя вырезанные из сценария старые шоты). Комментарии удалённых шотов не удаляются: они остаются как «осиротевшие» (orphaned).',
            },
            replaceScenes: {
              type: 'boolean',
              description:
                'Если true — полностью заменяет шоты внутри затронутых сцен (удаляя вырезанные шоты этих сцен, но не трогая остальные сцены). Комментарии удалённых шотов не удаляются: они остаются как «осиротевшие» (orphaned).',
            },
            scenes: {
              type: 'array',
              description: 'Опциональный список сцен (рядов) для задания заголовков и порядка.',
              items: {
                type: 'object',
                properties: {
                  id: { type: 'string' },
                  title: { type: 'string' },
                  order: { type: 'number' },
                },
                required: ['id', 'title'],
              },
            },
            shots: {
              type: 'array',
              description: 'Массив карточек шотов.',
              items: {
                type: 'object',
                properties: {
                  id: { type: 'string', description: 'ID шота (например S01-01 или s07_c2).' },
                  sceneId: { type: 'string', description: 'ID сцены/ряда (например S01).' },
                  sceneTitle: { type: 'string', description: 'Название сцены для шапки ряда.' },
                  order: { type: 'number', description: 'Порядковый номер шота внутри ряда.' },
                  startSec: { type: 'number', description: 'Начало шота в хронометраже ролика (сек, напр. 18.4).' },
                  endSec: { type: 'number', description: 'Конец шота в хронометраже ролика (сек, напр. 22.0).' },
                  videoPath: {
                    type: 'string',
                    description: 'Локальный путь к MP4/MOV/WebM на диске (например ~/Movies/akronim/.../s01.mp4).',
                  },
                  clipStartSec: {
                    type: 'number',
                    description: 'Опционально: секунда старта внутри общего видеофайла.',
                  },
                  clipEndSec: {
                    type: 'number',
                    description: 'Опционально: секунда конца внутри общего видеофайла.',
                  },
                  posterPath: {
                    type: 'string',
                    description:
                      'Локальный путь к постеру-кадру (JPG/PNG/WebP). Если опущен, сервер сам снимет и закэширует кадр из видео.',
                  },
                  voiceLine: { type: 'string', description: 'Реплика диктора под кадром.' },
                  tags: {
                    type: 'array',
                    items: { type: 'string' },
                    description: 'Теги приёмов (Anime Cut, 2.5D, Map, SFX и др.).',
                  },
                  status: {
                    type: 'string',
                    enum: ['draft', 'approved', 'changes_requested'],
                  },
                  aspect: { type: 'string', enum: ['16:9', '9:16'] },
                  notes: { type: 'string', description: 'Короткая режиссёрская заметка.' },
                },
                required: ['id', 'sceneId', 'startSec', 'endSec'],
              },
            },
          },
          required: ['shots'],
        },
        _meta: INLINE_UPDATE_META,
      },
      {
        name: 'list_shots_and_comments',
        title: 'Прочитать шоты, статусы и комментарии с Motion Board',
        description:
          'Возвращает все сцены, шоты со статусами (approved / changes_requested / draft) и комментарии с номерами #1, #2... и точным таймкодом паузы. Комментарии шотов, которых больше нет на доске, помечены orphaned: true.',
        inputSchema: {
          type: 'object',
          properties: {
            projectDir: { type: 'string' },
            sceneId: { type: 'string', description: 'Фильтр по ID сцены.' },
            status: {
              type: 'string',
              enum: ['draft', 'approved', 'changes_requested'],
              description: 'Фильтр шотов по статусу.',
            },
            onlyOpenComments: {
              type: 'boolean',
              description: 'Вернуть только открытые (нерешённые) комментарии.',
            },
          },
        },
      },
      {
        name: 'resolve_comments',
        title: 'Закрыть выполненные комментарии на Motion Board',
        description:
          'Отмечает отработанные пины и текстовые комментарии решёнными (по номерам #1, #2... или ID шотов), сохраняет короткую пометку «что исправлено» (resolution / resolutions) и опционально обновляет статус исправленных шотов. Действие попадает в историю ⌘Z доски: режиссёр может отменить его.',
        inputSchema: {
          type: 'object',
          properties: {
            projectDir: { type: 'string' },
            commentNumbers: {
              type: 'array',
              items: { type: 'number' },
              description: 'Номера комментариев для закрытия (например [1, 2]).',
            },
            shotIds: {
              type: 'array',
              items: { type: 'string' },
              description: 'Закрыть все открытые комментарии на указанных шотах.',
            },
            resetShotStatusTo: {
              type: 'string',
              enum: ['draft', 'approved'],
              description: 'Опционально перевести затронутые шоты в draft (на повторный просмотр) или approved.',
            },
            resolution: {
              type: 'string',
              description:
                'Короткая пометка «что исправлено» для всех закрываемых в этом вызове комментариев (видна на доске зелёной строкой «✓ …»).',
            },
            resolutions: {
              type: 'object',
              additionalProperties: { type: 'string' },
              description:
                'Индивидуальные пометки по номеру комментария, например {"1": "Поднял титр на 40px", "2": "Заменил склейку"}. Приоритетнее общей resolution. Можно дописать пометку и к уже закрытому комментарию, указав его в commentNumbers.',
            },
          },
        },
        _meta: INLINE_UPDATE_META,
      },
      {
        name: 'app_get_state',
        inputSchema: {
          type: 'object',
          properties: {
            projectDir: { type: 'string' },
            focusSceneId: { type: 'string' },
            focusShotId: { type: 'string' },
          },
        },
        _meta: APP_ONLY_META,
      },
      {
        name: 'app_rpc',
        inputSchema: {
          type: 'object',
          properties: { action: { type: 'string' }, args: { type: 'object' } },
          required: ['action'],
        },
        _meta: APP_ONLY_META,
      },
    ],
  }));

  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const { name, arguments: rawArgs } = req.params;
    const args = (rawArgs || {}) as Record<string, unknown>;

    if (name === 'create_or_open_storyboard') {
      const payload = executeStoryboardAction('create_or_open_storyboard', args);
      const fullUrl = `${boundOrigin}/__mb/board?project=${encodeURIComponent(payload.manifest.projectDir)}`;
      return {
        content: [
          {
            type: 'text',
            text: `Раскадровка «${payload.manifest.title}» (${payload.manifest.aspect}) готова: ${payload.manifest.projectDir}\nПолный экран: ${fullUrl}`,
          },
        ],
        structuredContent: payload as unknown as Record<string, unknown>,
      };
    }

    const projectDir = resolveProjectDir(typeof args.projectDir === 'string' ? args.projectDir : undefined);

    if (name === 'open_motion_board' || name === 'app_get_state') {
      const focusSceneId = typeof args.focusSceneId === 'string' ? args.focusSceneId : undefined;
      const focusShotId = typeof args.focusShotId === 'string' ? args.focusShotId : undefined;
      const explicitOpen =
        name === 'open_motion_board' && typeof args.projectDir === 'string' && Boolean(args.projectDir.trim());
      const payload = buildPayload(projectDir, {
        focusSceneId,
        focusShotId,
        forceUnhide: explicitOpen,
      });
      const openComments = payload.manifest.comments.filter((c) => !c.resolved).length;
      const changesReq = payload.manifest.shots.filter((s) => s.status === 'changes_requested').length;
      const fullUrl = `${boundOrigin}/__mb/board?project=${encodeURIComponent(projectDir)}`;
      return {
        content: [
          {
            type: 'text',
            text: `Motion Board открыт для «${payload.manifest.title}» (${payload.manifest.aspect}, сцен: ${payload.manifest.scenes.length}, шотов: ${payload.manifest.shots.length}, на доработку: ${changesReq}, открытых комментов: ${openComments}).\nПолный экран: ${fullUrl}`,
          },
        ],
        structuredContent: payload as unknown as Record<string, unknown>,
      };
    }

    if (name === 'upsert_shots') {
      const payload = executeStoryboardAction('upsert_shots', { ...args, projectDir });
      const count = Array.isArray(args.shots) ? args.shots.length : 0;
      const missingMedia = payload.manifest.shots.filter((s) => s.videoPath && !s.videoExists).map((s) => s.id);
      const liveShotIds = new Set(payload.manifest.shots.map((s) => s.id));
      const orphanOpen = payload.manifest.comments.filter((c) => !c.resolved && !liveShotIds.has(c.shotId));
      const orphanNote =
        orphanOpen.length > 0
          ? ` Внимание: у шотов, которых больше нет на доске, остались открытые комментарии (${orphanOpen
              .map((c) => `#${c.number}`)
              .join(', ')}). Они сохранены как «осиротевшие» (orphaned в list_shots_and_comments), ничего не удалено. Закройте их через resolve_comments или верните шот с тем же ID.`
          : '';
      const warnSuffix =
        (missingMedia.length > 0
          ? ` (Внимание: файл видео на диске пока не найден у шотов: ${missingMedia.join(', ')})`
          : '') + orphanNote;
      return {
        content: [
          {
            type: 'text',
            text: `Обновлено шотов: ${count} (всего на доске: ${payload.manifest.shots.length} в ${payload.manifest.scenes.length} сценах).${warnSuffix}`,
          },
        ],
        structuredContent: payload as unknown as Record<string, unknown>,
      };
    }

    if (name === 'list_shots_and_comments') {
      const manifest = ensureManifest(projectDir);
      const filterScene = typeof args.sceneId === 'string' && args.sceneId.trim() ? args.sceneId.trim() : null;
      const filterStatus =
        args.status === 'approved' || args.status === 'changes_requested' || args.status === 'draft'
          ? args.status
          : null;
      const onlyOpen = Boolean(args.onlyOpenComments);

      const filteredShots = manifest.shots
        .filter((s) => (!filterScene || s.sceneId === filterScene) && (!filterStatus || s.status === filterStatus))
        .map((s) => ({
          id: s.id,
          sceneId: s.sceneId,
          sceneTitle: s.sceneTitle,
          order: s.order,
          timecodeRange: formatShotRange(s.startSec, s.endSec),
          startSec: s.startSec,
          endSec: s.endSec,
          status: s.status,
          voiceLine: s.voiceLine,
          tags: s.tags,
          notes: s.notes,
          videoPath: s.videoPath,
          videoExists: s.videoExists,
          clipStartSec: s.clipStartSec,
          clipEndSec: s.clipEndSec,
          posterPath: s.posterPath,
          posterExists: s.posterExists,
        }));

      const liveShotIds = new Set(manifest.shots.map((s) => s.id));
      const comments = manifest.comments
        .filter((c) => (!filterScene || c.sceneId === filterScene) && (!onlyOpen || !c.resolved))
        .map((c) => ({
          ...c,
          timecodeFormatted: c.timecodeSec !== undefined ? formatTimecode(c.timecodeSec) : undefined,
          ...(liveShotIds.has(c.shotId) ? {} : { orphaned: true }),
        }));

      const summary = {
        totalScenes: manifest.scenes.length,
        totalShots: manifest.shots.length,
        approvedShots: manifest.shots.filter((s) => s.status === 'approved').length,
        changesRequestedShots: manifest.shots.filter((s) => s.status === 'changes_requested').length,
        draftShots: manifest.shots.filter((s) => s.status === 'draft').length,
        openComments: manifest.comments.filter((c) => !c.resolved).length,
        orphanedOpenComments: manifest.comments.filter((c) => !c.resolved && !liveShotIds.has(c.shotId)).length,
      };

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                title: manifest.title,
                projectDir,
                aspect: manifest.aspect,
                fps: manifest.fps,
                fullscreenUrl: `${boundOrigin}/__mb/board?project=${encodeURIComponent(projectDir)}`,
                summary,
                scenes: manifest.scenes,
                shots: filteredShots,
                comments,
              },
              null,
              2
            ),
          },
        ],
      };
    }

    if (name === 'resolve_comments') {
      const payload = executeStoryboardAction('resolve_comments', { ...args, projectDir });
      const remaining = payload.manifest.comments.filter((c) => !c.resolved).length;
      return {
        content: [
          {
            type: 'text',
            text: `Комментарии отмечены решёнными (осталось открытых на доске: ${remaining}).`,
          },
        ],
        structuredContent: payload as unknown as Record<string, unknown>,
      };
    }

    if (name === 'app_rpc') {
      const action = String(args.action || '');
      const rpcArgs = (args.args || {}) as Record<string, unknown>;
      const result = executeStoryboardAction(action, rpcArgs);
      return {
        content: [{ type: 'text', text: 'ok' }],
        structuredContent: result as unknown as Record<string, unknown>,
      };
    }

    throw new Error(`Unknown tool: ${name}`);
  });

  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  console.error('[motion-board] fatal:', err);
  process.exit(1);
});
