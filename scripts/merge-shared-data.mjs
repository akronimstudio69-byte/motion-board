#!/usr/bin/env node
// Объединение данных Motion Board двух экземпляров (приложение Antigravity и agy) в ОДНУ общую папку.
//
//   node scripts/merge-shared-data.mjs            просмотр: ничего не пишет, показывает план
//   node scripts/merge-shared-data.mjs --apply    выполнить объединение
//
// Параметры:
//   --to <папка>              общая папка (по умолчанию $MOTION_BOARD_SHARED_DIR или ~/.gemini/motion-board-data)
//   --from <метка>=<папка>    источник; можно несколько раз (порядок важен: первый главный). Без --from берутся
//                             app=~/.gemini/antigravity/plugin_data/motion-board и
//                             agy=~/.gemini/antigravity-cli/plugin_data/motion-board
//   --allow-running           не отказываться, если сервер источника запущен (только для копий в тестах)
//   --keep-empty-duplicates   обе пустые доски с одним именем не склеивать, а сохранить обе
//   --json                    вывести план в JSON (для тестов)
//
// Что делает --apply:
//   * собирает общую папку во временной соседней папке и только в конце переименовывает её в --to;
//     при любой ошибке общая папка не появляется, серверы продолжают работать со своими данными;
//   * доски: если имени нет в общей папке, доска копируется; если есть и содержимое одинаковое, берётся одна;
//     если есть и содержимое РАЗНОЕ, вторая сохраняется с суффиксом (`<имя>-agy`, в названии «(agy)»);
//   * registry.json пересобирается: пути досок указывают на общую папку; скрытые доски остаются скрытыми;
//   * legacy-map.json: старый путь доски -> новый (вкладка или агент со старым путём попадут на новую доску);
//   * posters-cache/: кадры из обоих кэшей;
//   * старые папки данных НЕ меняются и НЕ удаляются (проверяется контрольными суммами до и после).
// Не переносятся: active-storyboard.json и http-port.json (у каждого экземпляра свои).
//
// Коды выхода: 0 — готово (или просмотр), 1 — ошибка, 2 — отказ (запущен сервер, общая папка уже есть),
// 3 — после переноса проверка не прошла.

import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const SHARED_MARKER_FILE = 'shared-meta.json';
const LEGACY_MAP_FILE = 'legacy-map.json';
const HOME = os.homedir();

// ---------- параметры ----------

function parseArgs(argv) {
  const opts = {
    apply: false,
    to: null,
    from: [],
    allowRunning: false,
    keepEmptyDuplicates: false,
    json: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      const v = argv[++i];
      if (v === undefined) throw new Error(`после ${a} нужно значение`);
      return v;
    };
    if (a === '--apply') opts.apply = true;
    else if (a === '--allow-running') opts.allowRunning = true;
    else if (a === '--keep-empty-duplicates') opts.keepEmptyDuplicates = true;
    else if (a === '--json') opts.json = true;
    else if (a === '--to') opts.to = next();
    else if (a.startsWith('--to=')) opts.to = a.slice(5);
    else if (a === '--from' || a.startsWith('--from=')) {
      const v = a === '--from' ? next() : a.slice(7);
      const eq = v.indexOf('=');
      if (eq <= 0) throw new Error(`--from ждёт <метка>=<папка>, получено: ${v}`);
      opts.from.push({ label: v.slice(0, eq), dir: v.slice(eq + 1) });
    } else if (a === '--help' || a === '-h') {
      opts.help = true;
    } else throw new Error(`неизвестный параметр: ${a}`);
  }
  return opts;
}

function expandHome(p) {
  if (p === '~') return HOME;
  if (p.startsWith('~/')) return path.join(HOME, p.slice(2));
  return p;
}

function defaultTarget() {
  const raw = (process.env.MOTION_BOARD_SHARED_DIR || '').trim();
  if (raw && !['off', 'none', 'no', 'false', '0', 'disabled'].includes(raw.toLowerCase())) {
    return path.resolve(expandHome(raw));
  }
  return path.join(HOME, '.gemini', 'motion-board-data');
}

const DEFAULT_SOURCES = [
  { label: 'app', dir: path.join(HOME, '.gemini', 'antigravity', 'plugin_data', 'motion-board') },
  { label: 'agy', dir: path.join(HOME, '.gemini', 'antigravity-cli', 'plugin_data', 'motion-board') },
];

// ---------- файлы ----------

const sha1 = (buf) => crypto.createHash('sha1').update(buf).digest('hex');

function listFiles(dir, rel = '') {
  const out = [];
  let entries;
  try {
    entries = fs.readdirSync(path.join(dir, rel), { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) out.push(...listFiles(dir, r));
    else if (e.isFile() && !e.name.endsWith('.tmp') && !e.name.endsWith('.tmp.jpg')) out.push(r);
  }
  return out;
}

// Контрольная сумма всего дерева: так проверяем, что старые папки не изменились
function treeHash(dir) {
  const h = crypto.createHash('sha1');
  for (const rel of listAllFiles(dir)) {
    h.update(rel);
    h.update('\0');
    try {
      h.update(fs.readFileSync(path.join(dir, rel)));
    } catch {
      h.update('<нет доступа>');
    }
    h.update('\0');
  }
  return h.digest('hex');
}

// как listFiles, но со ВСЕМИ файлами (включая .tmp): для проверки неизменности
function listAllFiles(dir, rel = '') {
  const out = [];
  let entries;
  try {
    entries = fs.readdirSync(path.join(dir, rel), { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) out.push(...listAllFiles(dir, r));
    else out.push(r);
  }
  return out;
}

function readJsonFile(file) {
  const raw = fs.readFileSync(file, 'utf8');
  return { raw, json: JSON.parse(raw) };
}

// Сравниваем содержимое доски без поля projectDir (оно у каждой папки своё)
function normalizedBoard(json) {
  const { projectDir: _p, ...rest } = json;
  return JSON.stringify(rest);
}

function writeFileAtomic(file, data) {
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  const fd = fs.openSync(tmp, 'w');
  try {
    fs.writeSync(fd, data);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, file);
}

// ---------- запущенные серверы ----------

function runningServers(sourceDirs) {
  let text = '';
  try {
    text = execFileSync('ps', ['-axo', 'pid=,command='], { encoding: 'utf8' });
  } catch {
    return { found: [], checked: false };
  }
  const wanted = new Set(sourceDirs.map((d) => path.resolve(d)));
  const found = [];
  for (const line of text.split('\n')) {
    const m = /^\s*(\d+)\s+(.*)$/.exec(line);
    if (!m) continue;
    const dd = /--data_dir=(.*?)(?=\s--|$)/.exec(m[2]);
    if (!dd) continue;
    if (wanted.has(path.resolve(dd[1].trim()))) found.push({ pid: Number(m[1]), dataDir: dd[1].trim() });
  }
  return { found, checked: true };
}

// ---------- чтение источников ----------

function scanSource(src) {
  const out = {
    label: src.label,
    dir: path.resolve(src.dir),
    exists: false,
    boards: [],
    registry: { byName: new Map(), hiddenNames: new Set(), hidden: new Set(), externals: [], error: null },
    postersDir: path.join(path.resolve(src.dir), 'posters-cache'),
    notes: [],
  };
  try {
    out.exists = fs.statSync(out.dir).isDirectory();
  } catch {
    return out;
  }
  const sbDir = path.join(out.dir, 'storyboards');
  let names = [];
  try {
    names = fs
      .readdirSync(sbDir, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .sort();
  } catch {
    // нет storyboards/
  }

  // Путь из реестра -> имя доски этого источника. Узнаём и по месту (`<источник>/storyboards/<имя>`), и по имени
  // папки внутри `.../storyboards/`: так объединение работает и на простой копии папки данных, где пути в
  // реестре ещё старые.
  const internalName = (p) => {
    const r = path.resolve(p);
    if (r.startsWith(sbDir + path.sep)) return r.slice(sbDir.length + 1).split(path.sep)[0];
    if (path.basename(path.dirname(r)) === 'storyboards' && names.includes(path.basename(r))) return path.basename(r);
    return null;
  };

  // registry.json источника: заголовки, скрытые доски, внешние проекты
  const regFile = path.join(out.dir, 'registry.json');
  if (fs.existsSync(regFile)) {
    try {
      const { json } = readJsonFile(regFile);
      for (const e of Array.isArray(json.storyboards) ? json.storyboards : []) {
        if (!e || !e.projectDir) continue;
        const n = internalName(e.projectDir);
        if (n) out.registry.byName.set(n, e);
        else out.registry.externals.push({ ...e, projectDir: path.resolve(e.projectDir) });
      }
      for (const h of Array.isArray(json.hiddenDirs) ? json.hiddenDirs : []) {
        const n = internalName(h);
        if (n) out.registry.hiddenNames.add(n);
        else out.registry.hidden.add(path.resolve(h));
      }
    } catch (err) {
      out.registry.error = err.message;
    }
  }

  for (const name of names) {
    const dir = path.join(sbDir, name);
    const boardFile = path.join(dir, 'board.json');
    const b = { source: out.label, name, dir, files: listFiles(dir), json: null, error: null, hidden: false };
    if (!fs.existsSync(boardFile)) {
      b.error = 'нет board.json';
    } else {
      try {
        b.json = readJsonFile(boardFile).json;
        if (!b.json || typeof b.json !== 'object' || Array.isArray(b.json)) {
          b.json = null;
          b.error = 'board.json: ожидался объект';
        }
      } catch (err) {
        b.error = `board.json не читается как JSON (${err.message})`;
      }
    }
    b.hidden = out.registry.hiddenNames.has(name);
    b.registryEntry = out.registry.byName.get(name) || null;
    try {
      b.mtimeIso = fs.statSync(boardFile).mtime.toISOString();
    } catch {
      b.mtimeIso = new Date(0).toISOString();
    }
    out.boards.push(b);
  }
  return out;
}

function isEmptyBoard(json) {
  const n = (v) => (Array.isArray(v) ? v.length : 0);
  return n(json.shots) === 0 && n(json.comments) === 0 && n(json.scenes) === 0;
}

// Одинаковы ли папки досок целиком (все файлы, board.json без projectDir)
function sameBoardDir(a, b) {
  if (a.files.length !== b.files.length || a.files.some((f, i) => f !== b.files[i])) return false;
  for (const f of a.files) {
    if (f === 'board.json' && a.json && b.json) {
      if (normalizedBoard(a.json) !== normalizedBoard(b.json)) return false;
      continue;
    }
    if (sha1(fs.readFileSync(path.join(a.dir, f))) !== sha1(fs.readFileSync(path.join(b.dir, f)))) return false;
  }
  return true;
}

// ---------- план ----------

function buildPlan(opts) {
  const target = path.resolve(expandHome(opts.to || defaultTarget()));
  const sources = (opts.from.length ? opts.from : DEFAULT_SOURCES).map((s) => scanSource({ label: s.label, dir: expandHome(s.dir) }));
  const warnings = [];

  for (const s of sources) {
    if (!s.exists) warnings.push(`источник «${s.label}» (${s.dir}) не найден: пропускаю`);
    if (s.registry.error) warnings.push(`registry.json источника «${s.label}» не читается (${s.registry.error}): список досок собран с диска`);
  }
  if (!sources.some((s) => s.exists)) throw new Error('ни одного источника данных не найдено');

  const used = new Map(); // имя папки в общей -> запись плана
  const usedSlugs = new Set();
  const boards = [];

  const uniqueName = (base, label) => {
    let cand = `${base}-${label}`;
    for (let i = 2; used.has(cand); i++) cand = `${base}-${label}-${i}`;
    return cand;
  };
  const uniqueSlug = (base, label) => {
    let cand = `${base}-${label}`;
    for (let i = 2; usedSlugs.has(cand); i++) cand = `${base}-${label}-${i}`;
    return cand;
  };

  for (const s of sources) {
    for (const b of s.boards) {
      const item = {
        source: s.label,
        sourceDir: b.dir,
        name: b.name,
        action: 'copy',
        targetName: b.name,
        note: '',
        hidden: b.hidden,
        shots: b.json && Array.isArray(b.json.shots) ? b.json.shots.length : 0,
        comments: b.json && Array.isArray(b.json.comments) ? b.json.comments.length : 0,
        title: b.json ? String(b.json.title || b.name) : b.name,
        slug: b.json ? String(b.json.slug || b.name) : b.name,
        aspect: b.json && b.json.aspect === '9:16' ? '9:16' : '16:9',
        updatedAt: (b.registryEntry && b.registryEntry.updatedAt) || b.mtimeIso,
        _board: b,
      };
      if (b.error && !b.json) {
        item.action = b.files.includes('board.json') ? 'copy_raw' : 'skip_no_board';
        item.note = b.error;
        if (item.action === 'skip_no_board') {
          item.targetName = null;
          boards.push(item);
          continue;
        }
      }

      const prior = used.get(b.name);
      if (prior && item.action === 'copy_raw') {
        // битый board.json: копируем как есть, но под свободным именем (ничего не перезаписываем)
        item.targetName = uniqueName(b.name, s.label);
        item.note = `${item.note}; имя «${b.name}» занято, копия как есть под именем «${item.targetName}»`;
      } else if (prior) {
        const pb = prior._board;
        if (b.json && pb.json && sameBoardDir(b, pb)) {
          item.action = 'same';
          item.targetName = prior.targetName;
          item.note = `полностью совпадает с доской «${prior.source}/${prior.name}», берётся одна`;
          boards.push(item);
          continue;
        }
        if (
          b.json &&
          pb.json &&
          !opts.keepEmptyDuplicates &&
          isEmptyBoard(b.json) &&
          isEmptyBoard(pb.json) &&
          b.files.length === 1 &&
          pb.files.length === 1 &&
          String(b.json.title) === String(pb.json.title) &&
          String(b.json.slug) === String(pb.json.slug) &&
          b.json.aspect === pb.json.aspect
        ) {
          item.action = 'same_empty';
          item.targetName = prior.targetName;
          item.note = `обе доски пустые (отличается только камера), берётся «${prior.source}/${prior.name}»; эта остаётся только в старой папке`;
          boards.push(item);
          continue;
        }
        item.action = 'conflict_copy';
        item.targetName = uniqueName(b.name, s.label);
        item.slug = uniqueSlug(item.slug, s.label);
        item.title = `${item.title} (${s.label})`;
        item.note = `имя «${b.name}» занято доской «${prior.source}/${prior.name}» с другим содержимым: сохраняю обе, эта под именем «${item.targetName}»`;
      } else if (usedSlugs.has(item.slug) && item.action === 'copy') {
        const oldSlug = item.slug;
        item.slug = uniqueSlug(item.slug, s.label);
        item.note = `slug «${oldSlug}» уже занят другой доской: стал «${item.slug}»`;
        item.slugChanged = true;
      }
      used.set(item.targetName, item);
      usedSlugs.add(item.slug);
      boards.push(item);
    }
  }

  // Внешние проекты (доски в <проект>/.motion-board): остаются на месте, в реестр попадают как есть
  const externals = new Map();
  for (const s of sources) {
    for (const e of s.registry.externals) {
      if (!fs.existsSync(e.projectDir)) {
        warnings.push(`запись реестра «${s.label}»: ${e.projectDir} не существует, пропускаю`);
        continue;
      }
      const prev = externals.get(e.projectDir);
      if (!prev || Date.parse(e.updatedAt) > Date.parse(prev.updatedAt)) externals.set(e.projectDir, { ...e, isStandalone: false });
    }
  }
  const hiddenExternal = new Set();
  for (const s of sources) {
    for (const h of s.registry.hidden) hiddenExternal.add(h);
  }

  const targetBoards = path.join(target, 'storyboards');
  const registryEntries = [];
  const hiddenDirs = new Set(hiddenExternal);
  const legacyMap = {};
  for (const it of boards) {
    if (!it.targetName) continue;
    const newDir = path.join(targetBoards, it.targetName);
    legacyMap[path.resolve(it.sourceDir)] = newDir;
    if (it.action === 'same' || it.action === 'same_empty' || it.action === 'copy_raw') continue;
    if (it.hidden) hiddenDirs.add(newDir);
    else {
      registryEntries.push({
        slug: it.slug,
        title: it.title,
        aspect: it.aspect,
        projectDir: newDir,
        isStandalone: true,
        shotCount: it.shots,
        updatedAt: it.updatedAt,
      });
    }
  }
  for (const e of externals.values()) {
    if (hiddenExternal.has(e.projectDir)) continue;
    registryEntries.push({
      slug: e.slug,
      title: e.title,
      aspect: e.aspect === '9:16' ? '9:16' : '16:9',
      projectDir: e.projectDir,
      isStandalone: false,
      shotCount: Number(e.shotCount) || 0,
      updatedAt: e.updatedAt,
    });
  }
  registryEntries.sort((a, b) => (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0));

  // кэш постеров
  const posters = { files: 0, bytes: 0, skippedDifferent: 0, items: [] };
  const seen = new Map();
  for (const s of sources) {
    for (const rel of listFiles(s.postersDir)) {
      const full = path.join(s.postersDir, rel);
      const buf = fs.readFileSync(full);
      const h = sha1(buf);
      if (seen.has(rel)) {
        if (seen.get(rel).hash !== h) posters.skippedDifferent++;
        continue;
      }
      seen.set(rel, { hash: h, from: full });
      posters.files++;
      posters.bytes += buf.length;
      posters.items.push({ rel, from: full });
    }
  }

  let targetState = 'missing';
  try {
    const st = fs.statSync(target);
    if (!st.isDirectory()) targetState = 'not_dir';
    else targetState = fs.readdirSync(target).length === 0 ? 'empty' : 'exists';
  } catch {
    // нет
  }

  return { target, sources, boards, registryEntries, hiddenDirs: [...hiddenDirs].sort(), legacyMap, posters, warnings, targetState };
}

// ---------- вывод плана ----------

const LABELS = {
  copy: 'КОПИРУЮ',
  copy_raw: 'КОПИРУЮ КАК ЕСТЬ (битый)',
  same: 'ОДИНАКОВА',
  same_empty: 'ОБЕ ПУСТЫЕ',
  conflict_copy: 'КОНФЛИКТ ИМЁН',
  skip_no_board: 'ПРОПУСК',
};

function fmtBytes(n) {
  if (n < 1024) return `${n} Б`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} КБ`;
  return `${(n / 1024 / 1024).toFixed(1)} МБ`;
}

function printPlan(plan, opts, running) {
  const L = (s = '') => console.log(s);
  L(opts.apply ? '=== ОБЪЕДИНЕНИЕ (применение) ===' : '=== ОБЪЕДИНЕНИЕ: ПРОСМОТР (ничего не пишется) ===');
  L(`Общая папка: ${plan.target}  [${{ missing: 'ещё нет', empty: 'пустая', exists: 'УЖЕ ЕСТЬ и не пустая', not_dir: 'это файл' }[plan.targetState]}]`);
  L('Источники (читаются, не меняются):');
  for (const s of plan.sources) L(`  ${s.label}: ${s.dir}${s.exists ? `  (досок: ${s.boards.length})` : '  (не найден)'}`);
  L();
  L('Доски:');
  if (plan.boards.length === 0) L('  (нет)');
  for (const it of plan.boards) {
    const where = it.targetName ? `-> storyboards/${it.targetName}` : '';
    L(`  [${LABELS[it.action]}] ${it.source}/${it.name} ${where}`);
    L(`      «${it.title}», шотов: ${it.shots}, комментариев: ${it.comments}${it.hidden ? ', скрыта в реестре' : ''}`);
    if (it.note) L(`      ${it.note}`);
  }
  L();
  L(`registry.json: записей ${plan.registryEntries.length}, скрытых ${plan.hiddenDirs.length}`);
  for (const e of plan.registryEntries) L(`  - ${e.slug}  «${e.title}»  ${e.isStandalone ? '' : '(внешний проект) '}${e.projectDir}`);
  L(`legacy-map.json: старых путей ${Object.keys(plan.legacyMap).length} -> новых (чтобы старые ссылки попали на общие доски)`);
  L(`posters-cache: файлов ${plan.posters.files} (${fmtBytes(plan.posters.bytes)})${plan.posters.skippedDifferent ? `, с разным содержимым под одним именем (оставлен первый): ${plan.posters.skippedDifferent}` : ''}`);
  L('Не переносятся (у каждого экземпляра свои): active-storyboard.json, http-port.json');
  L();
  if (running.checked) {
    if (running.found.length) {
      L('ВНИМАНИЕ: сейчас запущены серверы, работающие с этими папками:');
      for (const r of running.found) L(`  pid ${r.pid}: ${r.dataDir}`);
      L('  Применять объединение можно только после их остановки (закрыть Antigravity и agy).');
    } else L('Серверов, работающих с этими источниками, сейчас нет.');
  } else L('Не удалось проверить запущенные серверы (ps недоступен).');
  for (const w of plan.warnings) L(`ВНИМАНИЕ: ${w}`);
  if (!opts.apply) {
    L();
    L('Это только просмотр. Чтобы выполнить: добавьте --apply (после закрытия Antigravity и agy).');
  }
}

// ---------- применение ----------

function apply(plan, opts) {
  const { target } = plan;
  const parent = path.dirname(target);
  fs.mkdirSync(parent, { recursive: true });
  const tmp = path.join(parent, `.${path.basename(target)}.merge-tmp-${process.pid}-${Date.now()}`);
  const before = plan.sources.filter((s) => s.exists).map((s) => ({ s, hash: treeHash(s.dir) }));
  const createdAt = new Date().toISOString();

  try {
    fs.mkdirSync(path.join(tmp, 'storyboards'), { recursive: true });
    fs.mkdirSync(path.join(tmp, 'posters-cache'), { recursive: true });

    for (const it of plan.boards) {
      if (!it.targetName || it.action === 'same' || it.action === 'same_empty') continue;
      const dest = path.join(tmp, 'storyboards', it.targetName);
      if (fs.existsSync(dest)) throw new Error(`внутренняя ошибка: ${dest} уже существует`);
      fs.cpSync(it.sourceDir, dest, { recursive: true, errorOnExist: true, force: false, preserveTimestamps: true });
      if (it.action === 'copy_raw') continue; // битый board.json не трогаем
      // В копии (не в оригинале!): путь доски, а при конфликте ещё slug и название
      const bf = path.join(dest, 'board.json');
      const json = JSON.parse(fs.readFileSync(bf, 'utf8'));
      json.projectDir = path.join(target, 'storyboards', it.targetName);
      if (it.action === 'conflict_copy' || it.slugChanged) json.slug = it.slug;
      if (it.action === 'conflict_copy') json.title = it.title;
      writeFileAtomic(bf, JSON.stringify(json, null, 2));
    }

    for (const p of plan.posters.items) {
      const dest = path.join(tmp, 'posters-cache', p.rel);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.copyFileSync(p.from, dest);
    }

    writeFileAtomic(
      path.join(tmp, 'registry.json'),
      JSON.stringify({ storyboards: plan.registryEntries, hiddenDirs: plan.hiddenDirs }, null, 2)
    );
    writeFileAtomic(path.join(tmp, LEGACY_MAP_FILE), JSON.stringify({ version: 1, map: plan.legacyMap }, null, 2));
    writeFileAtomic(
      path.join(tmp, SHARED_MARKER_FILE),
      JSON.stringify(
        {
          version: 1,
          createdAt,
          note: 'Общая папка данных Motion Board. Создана scripts/merge-shared-data.mjs; старые папки не удалялись.',
          sources: plan.sources.map((s) => ({ label: s.label, dir: s.dir })),
          boards: plan.boards.map((b) => ({ from: `${b.source}/${b.name}`, action: b.action, as: b.targetName })),
        },
        null,
        2
      )
    );

    if (plan.targetState === 'empty') fs.rmdirSync(target);
    fs.renameSync(tmp, target);
  } catch (err) {
    try {
      fs.rmSync(tmp, { recursive: true, force: true });
    } catch {
      // ignore
    }
    throw err;
  }

  // Проверка результата: уже на месте, по настоящим путям
  const problems = [];
  const reg = JSON.parse(fs.readFileSync(path.join(target, 'registry.json'), 'utf8'));
  for (const e of reg.storyboards) {
    if (!fs.existsSync(e.projectDir)) problems.push(`реестр: ${e.projectDir} не существует`);
    else if (e.isStandalone) {
      try {
        const j = JSON.parse(fs.readFileSync(path.join(e.projectDir, 'board.json'), 'utf8'));
        if (path.resolve(j.projectDir) !== path.resolve(e.projectDir)) problems.push(`${e.projectDir}: projectDir внутри board.json указывает на ${j.projectDir}`);
        if ((j.shots || []).length !== e.shotCount) problems.push(`${e.projectDir}: шотов ${(j.shots || []).length}, в реестре ${e.shotCount}`);
      } catch (err) {
        problems.push(`${e.projectDir}: board.json не читается (${err.message})`);
      }
    }
  }
  const slugs = reg.storyboards.map((e) => e.slug);
  if (new Set(slugs).size !== slugs.length) problems.push('в реестре повторяются slug');
  for (const it of plan.boards) {
    if (!it.targetName || it.action === 'same' || it.action === 'same_empty' || it.action === 'copy_raw') continue;
    const j = JSON.parse(fs.readFileSync(path.join(target, 'storyboards', it.targetName, 'board.json'), 'utf8'));
    if ((j.shots || []).length !== it.shots || (j.comments || []).length !== it.comments) {
      problems.push(`${it.targetName}: шоты/комментарии не совпали с источником`);
    }
  }
  for (const { s, hash } of before) {
    if (treeHash(s.dir) !== hash) problems.push(`ИСТОЧНИК «${s.label}» ИЗМЕНИЛСЯ во время объединения (${s.dir})`);
  }
  return { problems, sourcesUnchanged: !problems.some((p) => p.startsWith('ИСТОЧНИК')) };
}

// ---------- main ----------

function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`Ошибка параметров: ${err.message}`);
    process.exit(1);
  }
  if (opts.help) {
    console.log(fs.readFileSync(new URL(import.meta.url), 'utf8').split('\n').filter((l) => l.startsWith('//')).map((l) => l.slice(3)).join('\n'));
    return;
  }

  let plan;
  try {
    plan = buildPlan(opts);
  } catch (err) {
    console.error(`Ошибка: ${err.message}`);
    process.exit(1);
  }
  const running = runningServers(plan.sources.map((s) => s.dir));

  if (opts.json) {
    const clean = { ...plan, sources: plan.sources.map((s) => ({ label: s.label, dir: s.dir, exists: s.exists })), boards: plan.boards.map(({ _board, ...r }) => r) };
    console.log(JSON.stringify({ plan: clean, running: running.found }, null, 2));
  } else {
    printPlan(plan, opts, running);
  }

  if (!opts.apply) return;

  if (plan.targetState === 'exists' || plan.targetState === 'not_dir') {
    console.error(`\nОТКАЗ: общая папка ${plan.target} уже есть. Повторное объединение могло бы дублировать доски, которые вы уже правили. Ничего не изменено.`);
    process.exit(2);
  }
  if (running.found.length && !opts.allowRunning) {
    console.error('\nОТКАЗ: сначала закройте Antigravity и agy (серверы выше всё ещё работают со старыми папками). Ничего не изменено.');
    process.exit(2);
  }
  if (plan.boards.length === 0 && plan.registryEntries.length === 0) {
    console.error('\nОТКАЗ: нечего объединять (досок нет). Ничего не изменено.');
    process.exit(2);
  }

  let result;
  try {
    result = apply(plan, opts);
  } catch (err) {
    console.error(`\nОШИБКА при объединении: ${err.message}\nОбщая папка не создана, старые папки не тронуты.`);
    process.exit(1);
  }
  console.log();
  if (result.problems.length) {
    console.error('ПРОВЕРКА ПОСЛЕ ПЕРЕНОСА НЕ ПРОШЛА:');
    for (const p of result.problems) console.error(`  - ${p}`);
    console.error(`Общая папка создана в ${plan.target}, но ей лучше не пользоваться (её можно переименовать или удалить вручную). Старые папки не удалялись.`);
    process.exit(3);
  }
  console.log(`ГОТОВО: ${plan.target}`);
  console.log(`  досок в общей папке: ${plan.registryEntries.filter((e) => e.isStandalone).length + plan.hiddenDirs.filter((h) => h.startsWith(path.join(plan.target, 'storyboards'))).length}, записей реестра: ${plan.registryEntries.length}`);
  console.log('  проверка пройдена: пути в реестре и board.json рабочие, число шотов и комментариев совпало, старые папки не изменились (контрольные суммы до и после).');
  console.log('  Старые папки данных НЕ удалены. Теперь можно запускать Antigravity и agy.');
}

main();
