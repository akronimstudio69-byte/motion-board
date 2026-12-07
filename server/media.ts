import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import type http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const ALLOWED_MEDIA_EXTS = new Set([
  '.mp4',
  '.m4v',
  '.mov',
  '.webm',
  '.mkv',
  '.jpg',
  '.jpeg',
  '.png',
  '.webp',
  '.avif',
  '.gif',
  '.svg',
  '.wav',
  '.mp3',
  '.m4a',
  '.aac',
  '.ogg',
]);

const FFMPEG_CANDIDATES = ['/opt/homebrew/bin/ffmpeg', '/usr/local/bin/ffmpeg', 'ffmpeg'];

function resolveFfmpegBin(): string {
  // Свой путь к ffmpeg (нестандартная установка; в тестах — обёртка, которая считает запуски)
  const custom = process.env.MOTION_BOARD_FFMPEG?.trim();
  if (custom) return custom;
  for (const cand of FFMPEG_CANDIDATES) {
    if (cand === 'ffmpeg') return cand;
    if (fs.existsSync(cand)) return cand;
  }
  return 'ffmpeg';
}

const FFMPEG_BIN = resolveFfmpegBin();

export function expandTilde(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (trimmed === '~') return os.homedir();
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return path.join(os.homedir(), trimmed.slice(2));
  }
  return trimmed;
}

export function mimeFromMediaExt(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  switch (ext) {
    case '.mp4':
    case '.m4v':
      return 'video/mp4';
    case '.mov':
      return 'video/quicktime';
    case '.webm':
      return 'video/webm';
    case '.mkv':
      return 'video/x-matroska';
    case '.png':
      return 'image/png';
    case '.webp':
      return 'image/webp';
    case '.avif':
      return 'image/avif';
    case '.gif':
      return 'image/gif';
    case '.svg':
      return 'image/svg+xml';
    case '.wav':
      return 'audio/wav';
    case '.mp3':
      return 'audio/mpeg';
    case '.m4a':
    case '.aac':
      return 'audio/mp4';
    case '.ogg':
      return 'audio/ogg';
    case '.jpg':
    case '.jpeg':
    default:
      return 'image/jpeg';
  }
}

// Корни, откуда можно отдавать медиа. realpath корней (/tmp, TMPDIR) считаем один раз: раньше он вызывался на каждый файл каждого шота.
let allowedRootsCache: string[] | null = null;
function allowedRoots(): string[] {
  if (allowedRootsCache) return allowedRootsCache;
  const real = (p: string) => {
    try {
      return fs.realpathSync(p);
    } catch {
      return p;
    }
  };
  const roots = [path.resolve(os.homedir()), real('/tmp'), real(os.tmpdir())].map((r) => r + path.sep);
  roots.push('/Volumes/');
  allowedRootsCache = roots;
  return roots;
}

function isAllowedFsRoot(realFilePath: string): boolean {
  return allowedRoots().some((root) => realFilePath.startsWith(root));
}

function mediaCandidates(rawPath: string | undefined, projectDir: string): string[] {
  if (!rawPath || !rawPath.trim()) return [];
  const cleanRaw = rawPath.trim().split('#')[0].split('?')[0];
  if (!cleanRaw) return [];
  const expanded = expandTilde(cleanRaw);
  return path.isAbsolute(expanded)
    ? [expanded]
    : [
        path.resolve(projectDir, expanded),
        path.resolve(projectDir, 'media', expanded),
        path.resolve(projectDir, 'public', expanded),
      ];
}

export function resolveLocalMediaPath(rawPath: string | undefined, projectDir: string): string | null {
  for (const cand of mediaCandidates(rawPath, projectDir)) {
    try {
      const real = fs.realpathSync(cand); // нет файла -> исключение -> следующий кандидат
      const ext = path.extname(real).toLowerCase();
      if (!ALLOWED_MEDIA_EXTS.has(ext)) continue;
      if (!isAllowedFsRoot(real)) continue;
      if (fs.statSync(real).isFile()) return real;
    } catch {
      // ignore invalid path candidate
    }
  }
  return null;
}

// То же без блокировки цикла событий: для опроса диска (раз в 2 с на каждый шот), где синхронные вызовы стояли бы в одном
// процессе с отдачей видео и MCP.
export async function resolveLocalMediaPathAsync(rawPath: string | undefined, projectDir: string): Promise<string | null> {
  for (const cand of mediaCandidates(rawPath, projectDir)) {
    try {
      const real = await fsp.realpath(cand);
      const ext = path.extname(real).toLowerCase();
      if (!ALLOWED_MEDIA_EXTS.has(ext)) continue;
      if (!isAllowedFsRoot(real)) continue;
      if ((await fsp.stat(real)).isFile()) return real;
    } catch {
      // ignore invalid path candidate
    }
  }
  return null;
}

export async function getMediaMtimeSignatureAsync(rawPath: string | undefined, projectDir: string): Promise<string> {
  const resolved = await resolveLocalMediaPathAsync(rawPath, projectDir);
  if (!resolved) return 'missing';
  try {
    const st = await fsp.stat(resolved);
    return `${resolved}:${Math.floor(st.mtimeMs)}:${st.size}`;
  } catch {
    return 'missing';
  }
}

export function getMediaMtimeSignature(rawPath: string | undefined, projectDir: string): string {
  const resolved = resolveLocalMediaPath(rawPath, projectDir);
  if (!resolved) return 'missing';
  try {
    const st = fs.statSync(resolved);
    return `${resolved}:${Math.floor(st.mtimeMs)}:${st.size}`;
  } catch {
    return 'missing';
  }
}

export function buildMediaRouteInfo(
  rawPath: string | undefined,
  projectDir: string
): { url?: string; exists: boolean } {
  if (!rawPath || !rawPath.trim()) return { exists: false };
  const resolved = resolveLocalMediaPath(rawPath, projectDir);
  if (!resolved) return { exists: false };
  try {
    const st = fs.statSync(resolved);
    const rev = `${Math.floor(st.mtimeMs)}-${st.size}`;
    const url = `/__mb/media?path=${encodeURIComponent(rawPath.trim())}&project=${encodeURIComponent(
      projectDir
    )}&v=${rev}`;
    return { url, exists: true };
  } catch {
    return { exists: false };
  }
}

export function buildAutoPosterUrl(
  rawVideoPath: string | undefined,
  seekSec: number,
  projectDir: string
): string | undefined {
  if (!rawVideoPath || !rawVideoPath.trim()) return undefined;
  const resolved = resolveLocalMediaPath(rawVideoPath, projectDir);
  if (!resolved) return undefined;
  try {
    const st = fs.statSync(resolved);
    const rev = `${Math.floor(st.mtimeMs)}-${st.size}`;
    const safeSeek = Number.isFinite(seekSec) ? Math.max(0, seekSec) : 0.08;
    return `/__mb/auto-poster?path=${encodeURIComponent(
      rawVideoPath.trim()
    )}&t=${safeSeek.toFixed(2)}&project=${encodeURIComponent(projectDir)}&v=${rev}`;
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------------------------------------
// Очередь ffmpeg для постеров (кадров спящих карточек).
//  - одновременно работает не больше FFMPEG_CONCURRENCY процессов (по умолчанию 2, MOTION_BOARD_FFMPEG_CONCURRENCY=1..8);
//  - один и тот же кадр снимается один раз, сколько бы запросов его ни ждало;
//  - задача, которую ещё не начали и которую больше никто не ждёт (вкладка закрыта, браузер отменил <img>, карточка
//    уехала с экрана), из очереди убирается: ffmpeg не гоняется за кадрами, которые никто не увидит. Уже запущенная
//    задача доделывается: кадр попадает в кэш;
//  - пока кадр ждёт очереди, соединение не занято работой на диске: очередь только ждёт, ничего не блокирует.
// ---------------------------------------------------------------------------------------------
function readConcurrency(): number {
  const n = Number.parseInt(process.env.MOTION_BOARD_FFMPEG_CONCURRENCY || '', 10);
  return Number.isFinite(n) && n >= 1 ? Math.min(8, n) : 2;
}
const FFMPEG_CONCURRENCY = readConcurrency();

interface PosterJob {
  key: string;
  waiters: number;
  started: boolean;
  start: () => void; // запускает задачу, когда освободится слот
  done: Promise<boolean>;
  resolveDone: (ok: boolean) => void;
}

let activeFfmpegCount = 0;
const ffmpegQueue: PosterJob[] = [];
const inFlightPosters = new Map<string, PosterJob>();

function pumpFfmpegQueue(): void {
  while (activeFfmpegCount < FFMPEG_CONCURRENCY && ffmpegQueue.length > 0) {
    const job = ffmpegQueue.shift()!;
    activeFfmpegCount++;
    job.started = true;
    job.start();
  }
}

// Состояние очереди (для тестов и диагностики)
export function posterQueueStats(): { active: number; queued: number; concurrency: number } {
  return { active: activeFfmpegCount, queued: ffmpegQueue.length, concurrency: FFMPEG_CONCURRENCY };
}

function runFfmpegSingleFrame(videoFile: string, seekSec: number, outFile: string): Promise<boolean> {
  return new Promise((resolve) => {
    execFile(
      FFMPEG_BIN,
      [
        '-nostdin',
        '-hide_banner',
        '-loglevel',
        'error',
        '-ss',
        seekSec.toFixed(2),
        '-i',
        videoFile,
        '-frames:v',
        '1',
        '-vf',
        "scale='min(960,iw)':-2",
        '-q:v',
        '4',
        '-y',
        outFile,
      ],
      { timeout: 12_000 },
      async (err) => {
        if (err) return resolve(false);
        try {
          resolve((await fsp.stat(outFile)).size > 0);
        } catch {
          resolve(false);
        }
      }
    );
  });
}

async function pathExists(file: string): Promise<boolean> {
  try {
    await fsp.access(file);
    return true;
  } catch {
    return false;
  }
}

async function generatePoster(videoFilePath: string, seekSec: number, cachedJpg: string): Promise<boolean> {
  if (await pathExists(cachedJpg)) return true;
  const tmpOut = `${cachedJpg}.${process.pid}.${Date.now()}.tmp.jpg`;
  let ok = await runFfmpegSingleFrame(videoFilePath, seekSec, tmpOut);
  if (!ok && seekSec > 0) ok = await runFfmpegSingleFrame(videoFilePath, 0, tmpOut);
  if (ok) {
    await fsp.rename(tmpOut, cachedJpg);
    return true;
  }
  await fsp.unlink(tmpOut).catch(() => undefined);
  return false;
}

// Берёт задачу на кадр (общую для всех, кто ждёт тот же файл) и сообщает, как отказаться от ожидания
function acquirePosterJob(
  key: string,
  work: () => Promise<boolean>
): { job: PosterJob; release: () => void } {
  let job = inFlightPosters.get(key);
  if (!job) {
    let resolveDone!: (ok: boolean) => void;
    const done = new Promise<boolean>((r) => (resolveDone = r));
    const created: PosterJob = {
      key,
      waiters: 0,
      started: false,
      done,
      resolveDone,
      start: () => {
        void work()
          .catch(() => false)
          .then((ok) => {
            activeFfmpegCount = Math.max(0, activeFfmpegCount - 1);
            inFlightPosters.delete(key);
            resolveDone(ok);
            pumpFfmpegQueue();
          });
      },
    };
    job = created;
    inFlightPosters.set(key, job);
    ffmpegQueue.push(job);
    pumpFfmpegQueue();
  }
  const mine = job;
  mine.waiters++;
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    mine.waiters--;
    if (mine.waiters <= 0 && !mine.started) {
      const idx = ffmpegQueue.indexOf(mine);
      if (idx !== -1) ffmpegQueue.splice(idx, 1);
      inFlightPosters.delete(mine.key);
      mine.resolveDone(false);
    }
  };
  return { job: mine, release };
}

export async function serveAutoPoster(
  res: http.ServerResponse,
  videoFilePath: string,
  seekSec: number,
  cacheDir: string
): Promise<void> {
  let stat: fs.Stats;
  try {
    stat = await fsp.stat(videoFilePath);
  } catch {
    res.writeHead(404);
    res.end('Video not found');
    return;
  }

  await fsp.mkdir(cacheDir, { recursive: true });
  const hash = crypto
    .createHash('sha1')
    .update(`${videoFilePath}::${Math.floor(stat.mtimeMs)}::${stat.size}::${seekSec.toFixed(2)}`)
    .digest('hex');
  const cachedJpg = path.join(cacheDir, `${hash}.jpg`);

  if (!(await pathExists(cachedJpg))) {
    const { job, release } = acquirePosterJob(cachedJpg, () => generatePoster(videoFilePath, seekSec, cachedJpg));
    // Клиент ушёл, пока кадр ждал очереди (или снимался): отказываемся от ожидания
    const onClose = () => {
      if (!res.writableEnded) release();
    };
    res.once('close', onClose);
    let generated = false;
    try {
      generated = await job.done;
    } finally {
      res.removeListener('close', onClose);
      release();
    }
    if (res.destroyed || res.writableEnded) return; // отвечать уже некому
    if (!generated || !(await pathExists(cachedJpg))) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Poster extraction unavailable');
      return;
    }
  }

  let size = 0;
  try {
    const st = await fsp.stat(cachedJpg);
    size = st.size;
    // v1.3.0: постер, который смотрят, не должен вытесняться очисткой кэша. mtime обновляем лениво и асинхронно,
    // не чаще раза в сутки на файл.
    const now = Date.now();
    if (now - st.mtimeMs > POSTER_TOUCH_AFTER_MS) {
      const t = new Date(now);
      void fsp.utimes(cachedJpg, t, t).catch(() => undefined);
    }
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Poster extraction unavailable');
    return;
  }
  res.writeHead(200, {
    'Content-Type': 'image/jpeg',
    'Content-Length': String(size),
    'Cache-Control': 'public, max-age=86400',
  });
  const stream = fs.createReadStream(cachedJpg);
  stream.on('error', () => {
    if (!res.destroyed) res.destroy();
  });
  res.once('close', () => {
    if (!stream.destroyed) stream.destroy();
  });
  stream.pipe(res);
}

// ---------------------------------------------------------------------------------------------
// v1.3.0: асинхронная очистка posters-cache/.
//  - только fs/promises (readdir, stat, unlink, utimes): ни одного синхронного вызова, цикл событий не стоит;
//  - трогаем только свои файлы: `<sha1>.jpg` и брошенные `<sha1>.jpg.<pid>.<время>.tmp.jpg`;
//  - кадры, которые прямо сейчас снимаются или ждут очереди (inFlightPosters), пропускаем;
//  - ENOENT молча пропускаем: в общей папке второй экземпляр мог удалить тот же файл мгновением раньше;
//  - политика «возраст + потолок»: старше maxAgeMs — удалить; если файлов/байт больше потолка — вытеснять самые
//    старые по mtime до targetRatio (80%) потолка. Часто показываемые кадры не стареют: serveAutoPoster обновляет mtime.
// Вызывается фоновым таймером сервера (не из опроса диска и не синхронно при старте).
// ---------------------------------------------------------------------------------------------
export const POSTER_TOUCH_AFTER_MS = 24 * 60 * 60 * 1000;

export interface PosterCleanupOptions {
  maxAgeMs?: number; // по умолчанию 14 дней
  maxBytes?: number; // по умолчанию 300 МБ
  maxFiles?: number; // по умолчанию 1500
  tmpAgeMs?: number; // брошенные временные файлы старше — удалить (по умолчанию 5 минут)
  targetRatio?: number; // до какой доли потолка вытеснять (по умолчанию 0.8)
  now?: number;
  isInFlight?: (file: string) => boolean; // для тестов; по умолчанию — очередь ffmpeg этого процесса
}

export interface PosterCleanupResult {
  scanned: number;
  removed: number;
  removedBytes: number;
  removedTmp: number;
  skippedInFlight: number;
  keptFiles: number;
  keptBytes: number;
}

const POSTER_JPG_RE = /^[0-9a-f]{40}\.jpg$/;
const POSTER_TMP_RE = /^([0-9a-f]{40}\.jpg)\.[^/]*\.tmp(\.jpg)?$/;
const CLEANUP_STAT_PARALLEL = 32;

// false — файла уже нет (ENOENT: удалил другой экземпляр) или удалить нельзя; ошибка наружу не идёт
async function unlinkQuiet(file: string): Promise<boolean> {
  try {
    await fsp.unlink(file);
    return true;
  } catch {
    return false;
  }
}

export async function cleanupPostersCache(dir: string, opts: PosterCleanupOptions = {}): Promise<PosterCleanupResult> {
  const maxAgeMs = opts.maxAgeMs ?? 14 * 24 * 60 * 60 * 1000;
  const maxBytes = opts.maxBytes ?? 300 * 1024 * 1024;
  const maxFiles = opts.maxFiles ?? 1500;
  const tmpAgeMs = opts.tmpAgeMs ?? 5 * 60 * 1000;
  const ratio = Math.min(1, Math.max(0.1, opts.targetRatio ?? 0.8));
  const now = opts.now ?? Date.now();
  const inFlight = opts.isInFlight ?? ((file: string) => inFlightPosters.has(file));
  const res: PosterCleanupResult = { scanned: 0, removed: 0, removedBytes: 0, removedTmp: 0, skippedInFlight: 0, keptFiles: 0, keptBytes: 0 };

  let names: string[];
  try {
    names = await fsp.readdir(dir);
  } catch {
    return res; // папки нет — чистить нечего
  }

  interface Entry { file: string; size: number; mtimeMs: number }
  const jpgs: Entry[] = [];
  const candidates = names.filter((n) => POSTER_JPG_RE.test(n) || POSTER_TMP_RE.test(n));
  for (let i = 0; i < candidates.length; i += CLEANUP_STAT_PARALLEL) {
    const batch = candidates.slice(i, i + CLEANUP_STAT_PARALLEL);
    await Promise.all(
      batch.map(async (name) => {
        const file = path.join(dir, name);
        const tmpMatch = POSTER_TMP_RE.exec(name);
        const ownerJpg = tmpMatch ? path.join(dir, tmpMatch[1]) : file;
        if (inFlight(ownerJpg)) {
          res.skippedInFlight++;
          return;
        }
        let st: fs.Stats;
        try {
          st = await fsp.stat(file);
        } catch {
          return; // ENOENT и прочее: файла уже нет
        }
        if (!st.isFile()) return;
        res.scanned++;
        if (tmpMatch) {
          if (now - st.mtimeMs > tmpAgeMs && (await unlinkQuiet(file))) res.removedTmp++;
          return;
        }
        jpgs.push({ file, size: st.size, mtimeMs: st.mtimeMs });
      })
    );
  }

  // 1) возраст
  const keep: Entry[] = [];
  for (const e of jpgs) {
    if (now - e.mtimeMs > maxAgeMs) {
      if (!inFlight(e.file) && (await unlinkQuiet(e.file))) {
        res.removed++;
        res.removedBytes += e.size;
      }
    } else keep.push(e);
  }

  // 2) потолок: вытесняем самые старые до targetRatio от лимита
  let bytes = keep.reduce((s, e) => s + e.size, 0);
  let count = keep.length;
  if (bytes > maxBytes || count > maxFiles) {
    const byteGoal = maxBytes * ratio;
    const countGoal = Math.floor(maxFiles * ratio);
    keep.sort((a, b) => a.mtimeMs - b.mtimeMs);
    for (const e of keep) {
      if (bytes <= byteGoal && count <= countGoal) break;
      if (inFlight(e.file)) continue;
      if (await unlinkQuiet(e.file)) {
        res.removed++;
        res.removedBytes += e.size;
      }
      // даже если файл уже удалён другим экземпляром — он больше не занимает место
      bytes -= e.size;
      count--;
    }
  }
  res.keptFiles = count;
  res.keptBytes = bytes;
  return res;
}

export function serveMediaFileWithRange(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  filePath: string
): void {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(filePath);
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Media file not found');
    return;
  }

  const total = stat.size;
  const mime = mimeFromMediaExt(filePath);
  const baseHeaders: Record<string, string> = {
    'Access-Control-Expose-Headers': 'Content-Range, Accept-Ranges, Content-Length',
    'Accept-Ranges': 'bytes',
    'Content-Type': mime,
    'Cache-Control': 'no-cache',
  };

  const rangeHeader = req.headers.range;
  if (rangeHeader && rangeHeader.startsWith('bytes=')) {
    const spec = rangeHeader.slice('bytes='.length).split(',')[0].trim();
    const dashIdx = spec.indexOf('-');
    if (dashIdx !== -1) {
      const startPart = spec.slice(0, dashIdx).trim();
      const endPart = spec.slice(dashIdx + 1).trim();

      let start = 0;
      let end = total - 1;

      if (startPart === '' && endPart !== '') {
        const suffixLen = Number.parseInt(endPart, 10);
        if (Number.isFinite(suffixLen) && suffixLen > 0) {
          start = Math.max(0, total - suffixLen);
          end = total - 1;
        }
      } else {
        start = Number.parseInt(startPart, 10);
        end = endPart !== '' ? Number.parseInt(endPart, 10) : total - 1;
      }

      if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= total || start > end) {
        res.writeHead(416, {
          ...baseHeaders,
          'Content-Range': `bytes */${total}`,
        });
        res.end();
        return;
      }

      const clampedEnd = Math.min(end, total - 1);
      const chunkSize = clampedEnd - start + 1;

      res.writeHead(206, {
        ...baseHeaders,
        'Content-Range': `bytes ${start}-${clampedEnd}/${total}`,
        'Content-Length': String(chunkSize),
      });

      if (req.method === 'HEAD') {
        res.end();
        return;
      }

      const stream = fs.createReadStream(filePath, { start, end: clampedEnd });
      stream.on('error', () => {
        if (!res.destroyed) res.destroy();
      });
      req.on('close', () => {
        if (!stream.destroyed) stream.destroy();
      });
      stream.pipe(res);
      return;
    }
  }

  res.writeHead(200, {
    ...baseHeaders,
    'Content-Length': String(total),
  });

  if (req.method === 'HEAD') {
    res.end();
    return;
  }

  const stream = fs.createReadStream(filePath);
  stream.on('error', () => {
    if (!res.destroyed) res.destroy();
  });
  req.on('close', () => {
    if (!stream.destroyed) stream.destroy();
  });
  stream.pipe(res);
}
