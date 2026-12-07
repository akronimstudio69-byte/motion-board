// Пачка 4: мелкие правки надёжности.
//   1) блокировка данных: живой владелец продлевает её; забор брошенной без гонки; чужую не снимаем;
//   2) правило «автономной доски»: чужой board.json и файл проекта пользователя не перезаписываются;
//   3) delete_shot без deleteComments (агент) оставляет комментарии «осиротевшими» (тесты — в server.test.ts);
//   4) scripts/migrate-legacy-pins.mjs: общая папка, отказ для старых папок, блокировка.
// Всё живёт во временных папках: настоящие данные (~/.gemini/...) и серверы 4610/4611 не затрагиваются.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { makeTmp, removeTmp, sleep, startServer } from './helpers';

const ROOT = process.env.MB_ROOT as string;
const MIGRATE = path.join(ROOT, 'scripts', 'migrate-legacy-pins.mjs');
const buildSharedModule = (): string => process.env.MB_SHARED_MODULE as string;

const cleanups: Array<() => Promise<void> | void> = [];
test.after(async () => {
  for (const fn of cleanups.reverse()) await fn();
});
const tmpDir = (prefix: string) => {
  const d = makeTmp(prefix);
  cleanups.push(() => removeTmp(d));
  return d;
};

// ============================ 1. блокировка ============================

// Дочерний процесс: берёт блокировку, пишет в общий журнал «вошёл/вышел» и держит её holdMs СИНХРОННО
// (как настоящее действие сервера: основной поток занят, таймер в нём не сработал бы).
const HOLDER_SCRIPT = (mod: string) => `
import fs from 'node:fs';
import { DataLock } from ${JSON.stringify(mod)};
const cfg = JSON.parse(process.env.CFG);
const lock = new DataLock(cfg.lockDir, { staleMs: cfg.staleMs, waitMs: cfg.waitMs, heartbeat: cfg.heartbeat });
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
lock.run(() => {
  fs.appendFileSync(cfg.log, 'enter ' + cfg.role + ' ' + Date.now() + '\\n');
  sleep(cfg.holdMs);
  fs.appendFileSync(cfg.log, 'leave ' + cfg.role + ' ' + Date.now() + '\\n');
});
`;

function runHolder(file: string, cfg: Record<string, unknown>): Promise<number | null> {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [file], { stdio: 'inherit', env: { ...process.env, CFG: JSON.stringify(cfg) } });
    p.on('exit', resolve);
  });
}

function parseLog(log: string): Array<{ kind: string; role: string; t: number }> {
  return fs
    .readFileSync(log, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => {
      const [kind, role, t] = l.split(' ');
      return { kind, role, t: Number(t) };
    });
}

async function holderVsWaiter(heartbeat: boolean) {
  const tmp = tmpDir('mb-lock-hb-');
  const file = path.join(tmp, 'holder.mjs');
  fs.writeFileSync(file, HOLDER_SCRIPT(buildSharedModule()));
  const base = { lockDir: path.join(tmp, '.lock'), log: path.join(tmp, 'log.txt'), staleMs: 800, waitMs: 15_000 };
  const holder = runHolder(file, { ...base, role: 'holder', holdMs: 3000, heartbeat });
  await sleep(500); // холдер уже внутри, прошло меньше staleMs
  const waiter = runHolder(file, { ...base, role: 'waiter', holdMs: 50, heartbeat: true });
  const codes = await Promise.all([holder, waiter]);
  assert.deepEqual(codes, [0, 0]);
  return parseLog(base.log);
}

test('блокировка: живой процесс продлевает её, пока работает, и её не отнимают через staleMs (поток-«сердцебиение»)', async () => {
  const ev = await holderVsWaiter(true);
  assert.deepEqual(ev.map((e) => `${e.kind} ${e.role}`), ['enter holder', 'leave holder', 'enter waiter', 'leave waiter'], JSON.stringify(ev));
  const leaveHolder = ev.find((e) => e.kind === 'leave' && e.role === 'holder')!;
  const enterWaiter = ev.find((e) => e.kind === 'enter' && e.role === 'waiter')!;
  assert.ok(enterWaiter.t >= leaveHolder.t, 'ожидающий вошёл только после ухода владельца');
});

test('блокировка: без продления (контроль) работу владельца дольше staleMs отнимают: тест выше не «пустой»', async () => {
  const ev = await holderVsWaiter(false);
  const enterWaiter = ev.find((e) => e.kind === 'enter' && e.role === 'waiter')!;
  const leaveHolder = ev.find((e) => e.kind === 'leave' && e.role === 'holder')!;
  assert.ok(enterWaiter.t < leaveHolder.t, 'без продления блокировку у живого владельца отняли (то, от чего защищает продление)');
});

test('блокировка: время папки блокировки обновляется во время долгой синхронной работы в том же процессе', async () => {
  const mod = await import(buildSharedModule());
  const tmp = tmpDir('mb-lock-hb2-');
  const lockDir = path.join(tmp, '.lock');
  const lock = new mod.DataLock(lockDir, { staleMs: 600, waitMs: 2000 });
  const sleepSync = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  let ageAtEnd = Infinity;
  lock.run(() => {
    sleepSync(1600); // втрое дольше staleMs, основной поток всё это время занят
    ageAtEnd = Date.now() - fs.statSync(lockDir).mtimeMs;
  });
  assert.ok(ageAtEnd < 500, `время блокировки свежее (прошло ${Math.round(ageAtEnd)} мс при 1600 мс работы)`);
  assert.equal(fs.existsSync(lockDir), false, 'после работы блокировка снята');
});

test('блокировка: если нашу блокировку уже забрали и взяли заново, при выходе чужую не снимаем', async () => {
  const mod = await import(buildSharedModule());
  const tmp = tmpDir('mb-lock-foreign-');
  const lockDir = path.join(tmp, '.lock');
  const lock = new mod.DataLock(lockDir, { waitMs: 2000 });
  lock.run(() => {
    // «нас заморозили, блокировку забрали, и её взял другой процесс»
    fs.rmSync(lockDir, { recursive: true });
    fs.mkdirSync(lockDir);
    fs.writeFileSync(path.join(lockDir, 'owner'), String(process.pid));
    fs.writeFileSync(path.join(lockDir, 'token'), 'чужой-токен');
  });
  assert.equal(fs.existsSync(lockDir), true, 'чужая блокировка осталась');
  assert.equal(fs.readFileSync(path.join(lockDir, 'token'), 'utf8'), 'чужой-токен');
  assert.equal(fs.existsSync(`${lockDir}.break`), false, 'вспомогательная блокировка снята');
  assert.deepEqual(
    fs.readdirSync(tmp).filter((n) => n !== '.lock'),
    [],
    'временных остатков рядом нет'
  );
});

// Забор брошенной блокировки: «диверсант» постоянно оставляет брошенную блокировку (как упавший процесс),
// несколько процессов забирают её и работают под блокировкой. Два процесса внутри одновременно — нарушение.
const RACE_WORKER_SCRIPT = (mod: string) => `
import fs from 'node:fs';
import { DataLock } from ${JSON.stringify(mod)};
const cfg = JSON.parse(process.env.CFG);
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const lock = new DataLock(cfg.lockDir, { staleMs: 5000, waitMs: 20000 });
let n = 0, violations = 0;
if (cfg.role === 'saboteur') {
  while (Date.now() < cfg.endAt) {
    try {
      fs.mkdirSync(cfg.lockDir);
      fs.writeFileSync(cfg.lockDir + '/owner', String(cfg.deadPid));
      fs.writeFileSync(cfg.lockDir + '/token', 'брошена');
      const past = new Date(Date.now() - 60000);
      fs.utimesSync(cfg.lockDir, past, past);
      n++;
    } catch {}
  }
} else {
  while (Date.now() < cfg.endAt) {
    lock.run(() => {
      let fd;
      try { fd = fs.openSync(cfg.marker, 'wx'); } catch { violations++; }
      const c = Number(fs.readFileSync(cfg.counter, 'utf8'));
      fs.writeFileSync(cfg.counter, String(c + 1));
      n++;
      if (fd !== undefined) { fs.closeSync(fd); fs.unlinkSync(cfg.marker); }
    });
  }
}
fs.writeFileSync(cfg.result, JSON.stringify({ role: cfg.role, n, violations }));
`;

async function raceOnAbandonedLocks(modulePath: string) {
  const tmp = tmpDir('mb-lock-race-stale-');
  const file = path.join(tmp, 'worker.mjs');
  fs.writeFileSync(file, RACE_WORKER_SCRIPT(modulePath));
  const dead = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' });
  const counter = path.join(tmp, 'counter.txt');
  fs.writeFileSync(counter, '0');
  const endAt = Date.now() + 4000;
  // Процессов больше, чем ядер: заборщики часто прерываются между «проверил» и «убрал» (на прежнем коде это даёт
  // двух владельцев сразу: 2-3 нарушения за 4 с при ~250 входах)
  const roles = ['saboteur', ...Array(24).fill('worker')];
  const codes = await Promise.all(
    roles.map((role, i) =>
      runHolder(file, {
        role,
        endAt,
        deadPid: Number(dead.stdout),
        lockDir: path.join(tmp, '.lock'),
        marker: path.join(tmp, 'inside.marker'),
        counter,
        result: path.join(tmp, `result-${i}.json`),
      })
    )
  );
  const results = roles.map((_, i) => JSON.parse(fs.readFileSync(path.join(tmp, `result-${i}.json`), 'utf8')));
  const workers = results.filter((r) => r.role === 'worker');
  return {
    codes,
    violations: workers.reduce((a, r) => a + r.violations, 0),
    entered: workers.reduce((a, r) => a + r.n, 0),
    counter: Number(fs.readFileSync(counter, 'utf8')),
    abandoned: results.find((r) => r.role === 'saboteur').n,
  };
}

test('блокировка: брошенную забирают без гонки: из 24 процессов никогда двое внутри сразу, ни одно увеличение не потеряно', async () => {
  const r = await raceOnAbandonedLocks(buildSharedModule());
  assert.ok(r.codes.every((c) => c === 0), `коды выхода: ${r.codes}`);
  assert.ok(r.abandoned >= 20, `брошенных блокировок подброшено: ${r.abandoned}`);
  assert.ok(r.entered >= 30, `входов в блокировку: ${r.entered}`);
  assert.equal(r.violations, 0, 'двое внутри одновременно');
  assert.equal(r.counter, r.entered, 'счётчик равен числу входов');
});

// ============================ 2. правило «автономной доски» ============================

const FOREIGN_BOARD = {
  version: 1,
  slug: 'foreign',
  title: 'Доска другого экземпляра',
  projectDir: '/somewhere/else',
  aspect: '16:9',
  fps: 30,
  viewport: { panX: 1, panY: 2, scale: 0.5 },
  wheelMode: 'pan',
  scenes: [{ id: 'S01', title: 'S01', order: 0 }],
  shots: [{ id: 'F-1', sceneId: 'S01', order: 0, startSec: 0, endSec: 2, voiceLine: 'чужой шот', tags: [], status: 'draft', updatedAt: '2026-01-01T00:00:00.000Z' }],
  comments: [{ id: 'cmt-1', number: 1, shotId: 'F-1', sceneId: 'S01', kind: 'note', comment: 'чужой комментарий', resolved: false, createdAt: '2026-01-01T00:00:00.000Z' }],
  nextCommentNumber: 2,
};

function listTree(dir: string): string[] {
  const out: string[] = [];
  const walk = (rel: string) => {
    for (const e of fs.readdirSync(path.join(dir, rel), { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      out.push(r + (e.isDirectory() ? '/' : ''));
      if (e.isDirectory()) walk(r);
    }
  };
  walk('');
  return out;
}

test('автономная доска: чужой экземпляр (общего режима нет) не читается и не перезаписывается ни одним способом', async () => {
  const tmp = tmpDir('mb-foreign-');
  const foreign = path.join(tmp, 'other-instance', 'storyboards', 'foo');
  fs.mkdirSync(foreign, { recursive: true });
  const boardFile = path.join(foreign, 'board.json');
  const rawBefore = JSON.stringify(FOREIGN_BOARD, null, 2);
  fs.writeFileSync(boardFile, rawBefore);
  const treeBefore = listTree(path.join(tmp, 'other-instance'));

  const s = await startServer(path.join(tmp, 'own'));
  cleanups.push(() => s.stop());
  const pointerFile = path.join(tmp, 'own', 'active-storyboard.json');
  const pointerBefore = fs.existsSync(pointerFile) ? fs.readFileSync(pointerFile, 'utf8') : null;

  // MCP-тулы
  for (const [name, args] of [
    ['open_motion_board', { projectDir: foreign }],
    ['upsert_shots', { projectDir: foreign, shots: [{ id: 'X-1', sceneId: 'S01', startSec: 0, endSec: 1 }] }],
    ['list_shots_and_comments', { projectDir: foreign }],
    ['resolve_comments', { projectDir: foreign }],
    ['create_or_open_storyboard', { title: 'Хитрость', projectDir: foreign }],
  ] as const) {
    const r = await s.mcp(name, args as Record<string, unknown>);
    assert.equal(r.ok, false, `${name}: ожидалась ошибка`);
    assert.match(r.error!, /другого экземпляра/, `${name}: ${r.error}`);
  }
  // HTTP: rpc и state
  for (const [action, args] of [
    ['get_state', { projectDir: foreign }],
    ['upsert_shots', { projectDir: foreign, shots: [{ id: 'X-1', sceneId: 'S01', startSec: 0, endSec: 1 }] }],
    ['delete_shot', { projectDir: foreign, shotId: 'F-1', deleteComments: true }],
    ['add_comment', { projectDir: foreign, shotId: 'F-1', comment: 'ещё один' }],
    ['create_or_open_storyboard', { title: 'Хитрость', projectDir: foreign }],
  ] as const) {
    const r = await s.rpc(action, args as Record<string, unknown>);
    assert.equal(r.status, 409, `${action}: ${JSON.stringify(r.body)}`);
    assert.equal(r.body.code, 'board_foreign');
    assert.match(r.body.detail, /merge-shared-data/);
  }
  const st = await fetch(`${s.origin}/__mb/api/state?project=${encodeURIComponent(foreign)}`);
  assert.equal(st.status, 409);
  const media = await fetch(`${s.origin}/__mb/media?project=${encodeURIComponent(foreign)}&path=x.mp4`);
  assert.equal(media.status, 404);

  assert.equal(fs.readFileSync(boardFile, 'utf8'), rawBefore, 'чужой board.json не изменён');
  assert.deepEqual(listTree(path.join(tmp, 'other-instance')), treeBefore, 'в чужой папке ничего не появилось (ни .motion-board, ни копий, ни .tmp)');
  assert.equal(fs.existsSync(pointerFile) ? fs.readFileSync(pointerFile, 'utf8') : null, pointerBefore, 'указатель «последняя доска» не сдвинут');
  const reg = JSON.parse(fs.readFileSync(path.join(tmp, 'own', 'registry.json'), 'utf8'));
  assert.ok(!reg.storyboards.some((b: any) => b.projectDir.includes('other-instance')), 'в реестр чужая доска не попала');

  // а своя доска работает как раньше
  const own = await s.rpc('create_or_open_storyboard', { title: 'Своя', slug: 'own-board' });
  assert.equal(own.status, 200);
  assert.ok(own.body.manifest.projectDir.startsWith(path.join(tmp, 'own', 'storyboards')));
});

test('автономная доска: старый указатель на чужую доску не ломает открытие, берётся своя', async () => {
  const tmp = tmpDir('mb-foreign-ptr-');
  const foreign = path.join(tmp, 'other-instance', 'storyboards', 'foo');
  fs.mkdirSync(foreign, { recursive: true });
  fs.writeFileSync(path.join(foreign, 'board.json'), JSON.stringify(FOREIGN_BOARD, null, 2));
  const dataDir = path.join(tmp, 'own');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'active-storyboard.json'), JSON.stringify({ projectDir: foreign }));
  const s = await startServer(dataDir);
  cleanups.push(() => s.stop());
  assert.ok(s.opened, 'сервер открылся на своей доске');
  assert.ok(String(s.opened.projectDir).startsWith(path.join(dataDir, 'storyboards')), s.opened.projectDir);
  assert.equal(JSON.parse(fs.readFileSync(path.join(foreign, 'board.json'), 'utf8')).shots[0].voiceLine, 'чужой шот');
});

test('автономная доска: файл board.json пользователя (другой формат) в папке `storyboards/<имя>` проекта не перезаписывается', async () => {
  const tmp = tmpDir('mb-userfile-');
  const proj = path.join(tmp, 'my-project', 'storyboards', 'intro');
  fs.mkdirSync(proj, { recursive: true });
  const userFile = path.join(proj, 'board.json');
  const userRaw = JSON.stringify({ kind: 'моя-схема', lanes: [1, 2, 3], note: 'это не доска Motion Board' }, null, 2);
  fs.writeFileSync(userFile, userRaw);
  // у проекта с корневым board.json тоже ничего не трогаем
  const proj2 = path.join(tmp, 'plain-project');
  fs.mkdirSync(proj2, { recursive: true });
  fs.writeFileSync(path.join(proj2, 'board.json'), '{"x":1}');

  const s = await startServer(path.join(tmp, 'own'));
  cleanups.push(() => s.stop());
  for (const dir of [proj, proj2]) {
    const created = await s.rpc('create_or_open_storyboard', { title: 'Раскадровка проекта', slug: 'proj-board', projectDir: dir });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    const up = await s.rpc('upsert_shots', { projectDir: dir, shots: [{ id: 'P-1', sceneId: 'S01', startSec: 0, endSec: 2, voiceLine: 'мой шот' }] });
    assert.equal(up.status, 200, JSON.stringify(up.body));
    const nested = path.join(dir, '.motion-board', 'board.json');
    assert.ok(fs.existsSync(nested), `доска легла во вложенную папку: ${nested}`);
    assert.equal(JSON.parse(fs.readFileSync(nested, 'utf8')).shots[0].voiceLine, 'мой шот');
  }
  assert.equal(fs.readFileSync(userFile, 'utf8'), userRaw, 'файл пользователя не изменён');
  assert.equal(fs.readFileSync(path.join(proj2, 'board.json'), 'utf8'), '{"x":1}');
  // повторное открытие той же папки тоже идёт во вложенную доску
  const again = await s.rpc('get_state', { projectDir: proj });
  assert.equal(again.status, 200);
  assert.equal(again.body.manifest.shots[0].id, 'P-1');
});

test('автономная доска: в общем режиме доска старой папки, не вошедшая в общую, тоже не пишется; доска из карты старых путей работает', async () => {
  const tmp = tmpDir('mb-foreign-shared-');
  const shared = path.join(tmp, 'shared');
  fs.mkdirSync(path.join(shared, 'storyboards', 'mapped'), { recursive: true });
  fs.writeFileSync(path.join(shared, 'registry.json'), JSON.stringify({ storyboards: [], hiddenDirs: [] }));
  const mappedBoard = { ...FOREIGN_BOARD, slug: 'mapped', title: 'В общей', projectDir: path.join(shared, 'storyboards', 'mapped') };
  fs.writeFileSync(path.join(shared, 'storyboards', 'mapped', 'board.json'), JSON.stringify(mappedBoard, null, 2));
  const oldMapped = path.join(tmp, 'old', 'storyboards', 'mapped');
  const oldLeft = path.join(tmp, 'old', 'storyboards', 'left');
  fs.mkdirSync(oldMapped, { recursive: true });
  fs.mkdirSync(oldLeft, { recursive: true });
  fs.writeFileSync(path.join(oldMapped, 'board.json'), JSON.stringify(mappedBoard, null, 2));
  const leftRaw = JSON.stringify({ ...FOREIGN_BOARD, slug: 'left' }, null, 2);
  fs.writeFileSync(path.join(oldLeft, 'board.json'), leftRaw);
  fs.writeFileSync(path.join(shared, 'legacy-map.json'), JSON.stringify({ map: { [oldMapped]: path.join(shared, 'storyboards', 'mapped') } }));

  const s = await startServer(path.join(tmp, 'own'), { MOTION_BOARD_SHARED_DIR: shared });
  cleanups.push(() => s.stop());
  assert.equal((await (await fetch(`${s.origin}/`)).json()).shared, true);

  const left = await s.rpc('upsert_shots', { projectDir: oldLeft, shots: [{ id: 'X-1', sceneId: 'S01', startSec: 0, endSec: 1 }] });
  assert.equal(left.status, 409, JSON.stringify(left.body));
  assert.equal(left.body.code, 'board_foreign');
  assert.equal(fs.readFileSync(path.join(oldLeft, 'board.json'), 'utf8'), leftRaw);
  assert.deepEqual(listTree(oldLeft), ['board.json']);

  const mapped = await s.rpc('upsert_shots', { projectDir: oldMapped, shots: [{ id: 'M-1', sceneId: 'S01', startSec: 0, endSec: 1, voiceLine: 'через карту' }] });
  assert.equal(mapped.status, 200, JSON.stringify(mapped.body));
  assert.equal(mapped.body.manifest.projectDir, path.join(shared, 'storyboards', 'mapped'));
  assert.ok(JSON.parse(fs.readFileSync(path.join(shared, 'storyboards', 'mapped', 'board.json'), 'utf8')).shots.some((x: any) => x.id === 'M-1'));
  assert.deepEqual(listTree(oldMapped), ['board.json'], 'в старой папке тоже ничего не появилось');
});

// ============================ 3. интерфейс шлёт deleteComments ============================

test('delete_shot: кнопка в интерфейсе явно просит удалить комментарии (иначе они остались бы «осиротевшими»)', () => {
  const src = fs.readFileSync(path.join(ROOT, 'web', 'App.tsx'), 'utf8');
  assert.match(src, /rpc<MotionBoardPayload>\('delete_shot', \{ shotId, deleteComments: true \}\)/);
});

// ============================ 4. migrate-legacy-pins.mjs ============================

const hasFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0 && spawnSync('ffprobe', ['-version']).status === 0;

interface PinFixture {
  tmp: string;
  home: string;
  shared: string;
  boardFile: string;
  poster: string;
}

// Общая папка в формате сервера: storyboards/b1/board.json с одним пином 16:9 без pinSpace и настоящим постером 16:9
function makePinFixture(prefix: string, opts: { withPoster: boolean }): PinFixture {
  const tmp = tmpDir(prefix);
  const home = path.join(tmp, 'home');
  const shared = path.join(tmp, 'shared');
  const boardDir = path.join(shared, 'storyboards', 'b1');
  fs.mkdirSync(boardDir, { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  const poster = path.join(tmp, 'poster.png');
  if (opts.withPoster) {
    const r = spawnSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=c=red:s=320x180', '-frames:v', '1', '-y', poster]);
    assert.equal(r.status, 0, String(r.stderr));
  }
  const board = {
    version: 1,
    slug: 'b1',
    title: 'Доска с пином',
    projectDir: boardDir,
    aspect: '16:9',
    fps: 30,
    scenes: [{ id: 'S01', title: 'S01', order: 0 }],
    shots: [{ id: 'S01-01', sceneId: 'S01', order: 0, startSec: 0, endSec: 2, posterPath: poster, tags: [], status: 'draft', voiceLine: '' }],
    comments: [
      { id: 'cmt-1', number: 1, shotId: 'S01-01', sceneId: 'S01', kind: 'pin', xPct: 40, yPct: 50, comment: 'пин', resolved: false, createdAt: '2026-01-01T00:00:00.000Z' },
    ],
    nextCommentNumber: 2,
  };
  const boardFile = path.join(boardDir, 'board.json');
  fs.writeFileSync(boardFile, JSON.stringify(board, null, 2));
  fs.writeFileSync(path.join(shared, 'registry.json'), JSON.stringify({ storyboards: [{ slug: 'b1', title: 'Доска с пином', aspect: '16:9', projectDir: boardDir, isStandalone: true, shotCount: 1, updatedAt: '2026-01-01T00:00:00.000Z' }], hiddenDirs: [] }));
  return { tmp, home, shared, boardFile, poster };
}

function runMigrate(fx: PinFixture, args: string[], sharedEnv: string | null = fx.shared) {
  const env: Record<string, string> = { ...(process.env as Record<string, string>), HOME: fx.home };
  if (sharedEnv === null) delete env.MOTION_BOARD_SHARED_DIR;
  else env.MOTION_BOARD_SHARED_DIR = sharedEnv;
  const r = spawnSync(process.execPath, [MIGRATE, ...args], { encoding: 'utf8', env });
  return { status: r.status, out: r.stdout, err: r.stderr };
}

test('миграция пинов: есть общая папка — по умолчанию работает с ней; просмотр ничего не пишет; применение под блокировкой и с копией', { skip: !hasFfmpeg && 'нет ffmpeg/ffprobe' }, () => {
  const fx = makePinFixture('mb-migrate-', { withPoster: true });
  const before = fs.readFileSync(fx.boardFile, 'utf8');

  const preview = runMigrate(fx, []);
  assert.equal(preview.status, 0, preview.err + preview.out);
  assert.match(preview.out, /\(общая папка\)/);
  assert.match(preview.out, /MIGRATE\s+#1 S01-01/);
  assert.equal(fs.readFileSync(fx.boardFile, 'utf8'), before, 'просмотр ничего не пишет');

  const backup = path.join(fx.tmp, 'backup');
  // --force: на этой машине могут работать настоящие серверы старше сборки; проверка «старый код» тут не предмет теста
  const applied = runMigrate(fx, ['--apply', '--force', `--backup-dir=${backup}`]);
  assert.equal(applied.status, 0, applied.err + applied.out);
  const after = JSON.parse(fs.readFileSync(fx.boardFile, 'utf8'));
  assert.equal(after.comments[0].pinSpace, 'frame');
  const expected = JSON.parse(before);
  expected.comments[0].pinSpace = 'frame';
  assert.deepEqual(after, expected, 'изменилось только поле pinSpace');
  assert.ok(fs.existsSync(backup) && fs.readdirSync(backup).length === 1, 'копия сохранена в --backup-dir');
  assert.equal(fs.existsSync(path.join(fx.shared, '.write.lock')), false, 'блокировка снята');
  assert.deepEqual(fs.readdirSync(path.dirname(fx.boardFile)), ['board.json'], 'временных файлов нет');
});

test('миграция пинов: ждёт блокировку сервера и не затирает его правку, сделанную под этой блокировкой', { skip: !hasFfmpeg && 'нет ffmpeg/ffprobe' }, async () => {
  const fx = makePinFixture('mb-migrate-lock-', { withPoster: true });
  const mod = buildSharedModule();
  // «сервер»: берёт блокировку, читает board.json, 1.5 с «работает» и записывает его с новым комментарием
  // (цикл «прочитать–изменить–записать»: без блокировки правка скрипта посреди него была бы затёрта)
  const holder = path.join(fx.tmp, 'server-like.mjs');
  fs.writeFileSync(
    holder,
    `import fs from 'node:fs';
import { DataLock } from ${JSON.stringify(mod)};
const lock = new DataLock(${JSON.stringify(path.join(fx.shared, '.write.lock'))});
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
lock.run(() => {
  fs.writeFileSync(${JSON.stringify(path.join(fx.tmp, 'holding'))}, '1');
  const b = JSON.parse(fs.readFileSync(${JSON.stringify(fx.boardFile)}, 'utf8')); // «прочитал»…
  sleep(1500); // …долго работает…
  b.comments.push({ id: 'cmt-server', number: 2, shotId: 'S01-01', sceneId: 'S01', kind: 'note', comment: 'правка сервера', resolved: false, createdAt: '2026-01-02T00:00:00.000Z' });
  b.nextCommentNumber = 3;
  fs.writeFileSync(${JSON.stringify(fx.boardFile)}, JSON.stringify(b, null, 2));
});
`
  );
  const child = spawn(process.execPath, [holder], { stdio: 'inherit' });
  const childDone = new Promise<number | null>((r) => child.on('exit', r));
  for (let i = 0; i < 100 && !fs.existsSync(path.join(fx.tmp, 'holding')); i++) await sleep(50);
  assert.ok(fs.existsSync(path.join(fx.tmp, 'holding')), 'владелец взял блокировку');

  const started = Date.now();
  const applied = await new Promise<{ status: number | null; out: string; err: string }>((resolve) => {
    const p = spawn(process.execPath, [MIGRATE, '--apply', '--force', `--backup-dir=${path.join(fx.tmp, 'backup')}`], {
      env: { ...process.env, HOME: fx.home, MOTION_BOARD_SHARED_DIR: fx.shared },
    });
    let out = '';
    let err = '';
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (err += d));
    p.on('exit', (status) => resolve({ status, out, err }));
  });
  assert.equal(await childDone, 0);
  assert.equal(applied.status, 0, applied.err + applied.out);
  assert.ok(Date.now() - started > 800, 'скрипт дождался снятия блокировки');
  const after = JSON.parse(fs.readFileSync(fx.boardFile, 'utf8'));
  assert.equal(after.comments.length, 2, 'правка сервера не потеряна');
  assert.equal(after.comments.find((c: any) => c.id === 'cmt-1').pinSpace, 'frame');
  assert.equal(after.nextCommentNumber, 3);
});

test('миграция пинов: общая папка есть, а указана старая папка — понятный отказ без записи; --allow-old-dirs отключает отказ', () => {
  const fx = makePinFixture('mb-migrate-refuse-', { withPoster: false });
  const oldDir = path.join(fx.tmp, 'old-plugin-data');
  fs.mkdirSync(path.join(oldDir, 'storyboards', 'o1'), { recursive: true });
  const oldBoard = path.join(oldDir, 'storyboards', 'o1', 'board.json');
  const oldRaw = JSON.stringify({ version: 1, slug: 'o1', shots: [], comments: [] });
  fs.writeFileSync(oldBoard, oldRaw);

  const refused = runMigrate(fx, ['--data-dir=' + oldDir, '--apply', '--force']);
  assert.equal(refused.status, 2);
  assert.match(refused.err, /ОТКАЗ: есть общая папка/);
  assert.ok(refused.err.includes(fx.shared) && refused.err.includes(oldDir), 'в сообщении видны обе папки');
  assert.match(refused.err, /--allow-old-dirs/);
  assert.equal(fs.readFileSync(oldBoard, 'utf8'), oldRaw);

  // та же общая папка, указанная явно, отказа не вызывает
  const okExplicit = runMigrate(fx, ['--data-dir=' + fx.shared]);
  assert.equal(okExplicit.status, 0, okExplicit.err);
  // с --allow-old-dirs старую папку можно просмотреть
  const allowed = runMigrate(fx, ['--data-dir=' + oldDir, '--allow-old-dirs']);
  assert.equal(allowed.status, 0, allowed.err);
  assert.match(allowed.out, /Всего пинов: 0/);
});

test('миграция пинов: общей папки нет (отключена) — по-прежнему работает со старыми папками, в том числе указанными явно', () => {
  const fx = makePinFixture('mb-migrate-noshared-', { withPoster: false });
  // обе «старые» папки по умолчанию лежат в HOME теста и пусты: скрипт не падает
  const def = runMigrate(fx, [], 'off');
  assert.equal(def.status, 0, def.err);
  assert.ok(def.out.includes(path.join(fx.home, '.gemini/antigravity/plugin_data/motion-board')), def.out);
  assert.ok(def.out.includes(path.join(fx.home, '.gemini/antigravity-cli/plugin_data/motion-board')), def.out);
  assert.doesNotMatch(def.out, /\(общая папка\)/);
  // явная папка с доской (формат старой папки данных) читается
  const explicit = runMigrate(fx, ['--data-dir=' + fx.shared], 'off');
  assert.equal(explicit.status, 0, explicit.err);
  assert.match(explicit.out, /Всего пинов: 1/);
});

test('миграция пинов: общая папка недоступна (это файл) — скрипт не гадает, а отказывается', () => {
  const fx = makePinFixture('mb-migrate-unusable-', { withPoster: false });
  const asFile = path.join(fx.tmp, 'shared-is-a-file');
  fs.writeFileSync(asFile, 'x');
  const r = runMigrate(fx, [], asFile);
  assert.equal(r.status, 2);
  assert.match(r.err, /ОТКАЗ: общая папка .* есть, но ею нельзя пользоваться/);
});
