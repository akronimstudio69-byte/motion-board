#!/usr/bin/env node
// Миграция старых пинов Motion Board (2026-12-01).
// Дописывает pinSpace: 'frame' ТОЛЬКО пинам, у которых карточка 16:9 и исходник 16:9
// (рамка = кадр, координаты те же и не меняются). Остальные пины не трогаются.
//
//   node scripts/migrate-legacy-pins.mjs            # просмотр (ничего не пишет)
//   node scripts/migrate-legacy-pins.mjs --apply    # применить
//   --data-dir=<папка> (можно несколько раз)
//   --backup-dir=<папка>  куда класть копии board.json перед записью (по умолчанию ~/.gemini/backups/motion-board-data-2026-12-01)
//   --allow-old-dirs      работать со СТАРЫМИ папками данных, хотя общая папка есть (см. ниже)
//   --force   применять, даже если запущен сервер на старом коде (НЕ рекомендуется: он сотрёт поле)
//
// Какие папки берутся. Есть общая папка (~/.gemini/motion-board-data или MOTION_BOARD_SHARED_DIR) — доски лежат в
// ней, и скрипт работает с ней (обе старые папки серверы больше не читают, правки в них ничего не изменят).
// Общей папки нет — по умолчанию обе старые папки Antigravity и agy. Если общая папка есть, а через --data-dir
// указана старая, скрипт ОТКАЗЫВАЕТСЯ с объяснением (--allow-old-dirs отключает отказ).
// Запись идёт под той же межпроцессной блокировкой `.write.lock`, что и у серверов: правка сервера, идущая
// одновременно, не потеряется.
//
// Применять только после перезапуска серверов на новом dist/server.mjs: старый сервер при любой записи
// (комментарий, статус…) перечитывает board.json и записывает его заново БЕЗ pinSpace.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const APPLY = process.argv.includes('--apply');
const FORCE = process.argv.includes('--force');
const ALLOW_OLD_DIRS = process.argv.includes('--allow-old-dirs');
const HOME = os.homedir();
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST = path.join(ROOT, 'dist', 'server.mjs');
const argValue = (name) => process.argv.find((a) => a.startsWith(`${name}=`))?.slice(name.length + 1);
const BACKUP_ROOT = argValue('--backup-dir') ?? path.join(HOME, '.gemini', 'backups', 'motion-board-data-2026-12-01');
const R16x9 = 16 / 9;
const TOL = 0.01; // исходник считается 16:9, если отличается от 16/9 не больше чем на 1%

// Выбор общей папки и блокировка — те же, что у сервера (server/shared.ts). Собираем модуль esbuild'ом во
// временную папку кэша (node_modules/.cache/scripts), чтобы не дублировать протокол блокировки в скрипте.
async function loadShared() {
  const { build } = await import('esbuild');
  const outDir = path.join(ROOT, 'node_modules', '.cache', 'scripts');
  fs.mkdirSync(outDir, { recursive: true });
  const out = path.join(outDir, `shared-${process.pid}.mjs`);
  await build({
    entryPoints: [path.join(ROOT, 'server', 'shared.ts')],
    outfile: out,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node20',
    logLevel: 'silent',
  });
  try {
    return await import(out);
  } finally {
    fs.rmSync(out, { force: true });
  }
}
const shared = await loadShared();
const sharedInfo = shared.inspectSharedDir(shared.resolveSharedDirPath(process.env));
const sharedDir = sharedInfo.state === 'ready' ? sharedInfo.dir : null;

if (sharedInfo.state === 'unusable') {
  console.error(`ОТКАЗ: общая папка ${sharedInfo.dir} есть, но ею нельзя пользоваться (${sharedInfo.detail}).`);
  console.error('Серверы при этом работают со своими старыми папками, а скрипт не знает, какие доски правильные. Исправьте доступ к общей папке и запустите снова.');
  process.exit(2);
}

let dataDirs = process.argv.filter((a) => a.startsWith('--data-dir=')).map((a) => path.resolve(a.slice(11)));
if (dataDirs.length === 0) {
  dataDirs = sharedDir
    ? [sharedDir]
    : [
        path.join(HOME, '.gemini/antigravity/plugin_data/motion-board'),
        path.join(HOME, '.gemini/antigravity-cli/plugin_data/motion-board'),
      ];
} else if (sharedDir && !ALLOW_OLD_DIRS) {
  const notShared = dataDirs.filter((d) => d !== path.resolve(sharedDir));
  if (notShared.length > 0) {
    console.error(`ОТКАЗ: есть общая папка ${sharedDir}: серверы читают доски из неё, а не из старых папок.`);
    console.error('Правки в этих папках серверы не увидят (и они разойдутся с общей):');
    for (const d of notShared) console.error(`  ${d}`);
    console.error('Запустите без --data-dir (возьмётся общая папка) или с --data-dir=' + sharedDir + '.');
    console.error('Если старые папки нужно поправить именно как архив — добавьте --allow-old-dirs.');
    process.exit(2);
  }
}
console.log(`Папки данных: ${dataDirs.join(', ')}${sharedDir && dataDirs.includes(path.resolve(sharedDir)) ? ' (общая папка)' : ''}`);

const expand = (p, projectDir) =>
  p.startsWith('~/') ? path.join(HOME, p.slice(2)) : path.isAbsolute(p) ? p : path.join(projectDir, p);

// Размеры картинки/видео через ffprobe (с учётом поворота). null, если файла нет или не прочитался.
function probeAspect(file) {
  if (!fs.existsSync(file)) return null;
  try {
    const out = execFileSync(
      'ffprobe',
      ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height:stream_side_data=rotation:stream_tags=rotate', '-of', 'json', file],
      { encoding: 'utf8' }
    );
    const st = JSON.parse(out).streams?.[0];
    if (!st?.width || !st?.height) return null;
    const rot = Math.abs(Number(st.side_data_list?.find((d) => 'rotation' in d)?.rotation ?? st.tags?.rotate ?? 0)) % 180;
    return rot === 90 ? st.height / st.width : st.width / st.height;
  } catch {
    return null;
  }
}

const is16x9 = (r) => r !== null && Math.abs(r / R16x9 - 1) <= TOL;

// Все board.json: из реестра (projectDir) и из storyboards/*
function findBoards(dataDir) {
  const dirs = new Set();
  try {
    const reg = JSON.parse(fs.readFileSync(path.join(dataDir, 'registry.json'), 'utf8'));
    for (const s of reg.storyboards ?? []) dirs.add(path.resolve(s.projectDir));
  } catch {}
  const sbRoot = path.join(dataDir, 'storyboards');
  if (fs.existsSync(sbRoot)) for (const n of fs.readdirSync(sbRoot)) dirs.add(path.join(sbRoot, n));
  return [...dirs].map((d) => path.join(d, '.motion-board', 'board.json')).concat([...dirs].map((d) => path.join(d, 'board.json'))).filter((f) => fs.existsSync(f));
}

// Серверы Motion Board на старом коде (запущены раньше, чем собран dist/server.mjs)
function oldCodeServers() {
  const distMtime = fs.statSync(DIST).mtimeMs;
  const ps = execFileSync('ps', ['-axo', 'pid=,lstart=,command='], { encoding: 'utf8' }).split('\n');
  const res = [];
  for (const line of ps) {
    if (!line.includes('motion-board/dist/server.mjs') || !line.includes('--data_dir=')) continue;
    const m = line.match(/^\s*(\d+)\s+(\w{3} \w{3}\s+\d+ [\d:]{8} \d{4})\s+(.*)$/);
    if (!m) continue;
    const started = Date.parse(m[2]);
    const dd = m[3].match(/--data_dir=(\S+)/)?.[1];
    if (started < distMtime) res.push({ pid: m[1], started: m[2], dataDir: dd });
  }
  return res;
}

const report = [];
for (const dataDir of dataDirs) {
  for (const file of findBoards(dataDir)) {
    const raw = fs.readFileSync(file, 'utf8');
    const board = JSON.parse(raw);
    const projectDir = path.dirname(path.basename(path.dirname(file)) === '.motion-board' ? path.dirname(file) : file);
    const shots = new Map((board.shots ?? []).map((s) => [s.id, s]));
    for (const c of board.comments ?? []) {
      if (c.kind !== 'pin' || !Number.isFinite(c.xPct) || !Number.isFinite(c.yPct)) continue;
      if (c.pinSpace === 'frame') {
        report.push({ file, dataDir, c, action: 'already', why: 'уже pinSpace=frame' });
        continue;
      }
      const shot = shots.get(c.shotId);
      const card = shot?.aspect || board.aspect;
      let action = 'skip';
      let why;
      if (!shot) why = 'шот не найден';
      else if (card !== '16:9') why = `карточка ${card}, не 16:9`;
      else {
        const files = [shot.videoPath, shot.posterPath].filter(Boolean).map((p) => expand(p, projectDir));
        const ratios = files.map((f) => ({ f, r: probeAspect(f) }));
        if (files.length === 0) why = 'нет видео и постера: формат исходника неизвестен';
        else if (ratios.some((x) => x.r === null)) why = 'файл исходника не найден или не читается';
        else if (!ratios.every((x) => is16x9(x.r))) why = `исходник не 16:9 (${ratios.map((x) => x.r.toFixed(3)).join(', ')})`;
        else (action = 'migrate'), (why = `карточка 16:9, исходник 16:9 (${ratios.map((x) => x.r.toFixed(3)).join(', ')})`);
      }
      report.push({ file, dataDir, c, action, why });
    }
  }
}

console.log(APPLY ? '== ПРИМЕНЕНИЕ ==' : '== ПРОСМОТР (ничего не записывается) ==');
for (const r of report)
  console.log(
    `${r.action.toUpperCase().padEnd(8)} #${r.c.number} ${r.c.shotId} (${r.c.xPct.toFixed(2)}%, ${r.c.yPct.toFixed(2)}%) — ${r.why}\n         ${r.file}`
  );
const toMigrate = report.filter((r) => r.action === 'migrate');
console.log(`\nВсего пинов: ${report.length}; будут изменены: ${toMigrate.length}; не тронуты: ${report.length - toMigrate.length}`);
console.log('Меняется только добавление поля pinSpace: "frame", xPct/yPct остаются прежними.');

if (!APPLY) process.exit(0);

const old = oldCodeServers();
if (old.length > 0 && !FORCE) {
  console.error('\nОТКАЗ: запущены серверы на старом коде (стёрли бы pinSpace при следующей записи):');
  for (const s of old) console.error(`  pid ${s.pid}, запущен ${s.started}, ${s.dataDir}`);
  console.error('Перезапустите Antigravity и agy, затем запустите снова.');
  process.exit(2);
}

const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const byFile = new Map(); // файл -> { dataDir, ids }
for (const r of toMigrate) {
  const e = byFile.get(r.file) ?? { dataDir: r.dataDir, ids: [] };
  e.ids.push(r.c.id);
  byFile.set(r.file, e);
}
for (const [file, { dataDir, ids }] of byFile) {
  const backup = path.join(BACKUP_ROOT, `pre-apply-${stamp}`, file.replace(HOME, '').replace(/\//g, '__'));
  // Под блокировкой данных этой папки: так же берут её серверы. Файл перечитываем уже внутри неё.
  const lock = new shared.DataLock(path.join(dataDir, '.write.lock'));
  lock.run(() => {
    fs.mkdirSync(path.dirname(backup), { recursive: true });
    fs.copyFileSync(file, backup);
    const board = JSON.parse(fs.readFileSync(file, 'utf8'));
    let n = 0;
    for (const c of board.comments) {
      if (ids.includes(c.id) && c.kind === 'pin' && c.pinSpace === undefined) {
        c.pinSpace = 'frame';
        n++;
      }
    }
    const tmp = `${file}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(board, null, 2), 'utf8');
    fs.renameSync(tmp, file);
    console.log(`записано: ${file} (пинов изменено: ${n}); копия: ${backup}`);
  });
}
