// Интеграционные тесты сервера (пачка 1: «не терять данные»).
// Поднимают ВРЕМЕННЫЙ сервер из собранного бандла (MB_SERVER_BUNDLE, его собирает scripts/run-tests.mjs)
// с пустой временной папкой данных. Настоящие серверы и доски не затрагиваются.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { MotionBoardBridge } from '../web/api';
import { RpcError } from '../web/safety';

const BUNDLE = process.env.MB_SERVER_BUNDLE;
if (!BUNDLE) throw new Error('MB_SERVER_BUNDLE не задан: запускайте тесты через npm test');

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let tmp = '';
let client: Client;
let transport: StdioClientTransport;
let origin = '';
let boardDir = '';
let boardPath = '';
let dataDir = '';

interface RpcResult {
  status: number;
  body: any;
}

async function rpc(action: string, args: Record<string, unknown> = {}, withProject = true): Promise<RpcResult> {
  const res = await fetch(`${origin}/__mb/api/rpc`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action, args: withProject ? { projectDir: boardDir, ...args } : args }),
  });
  return { status: res.status, body: await res.json() };
}

async function mcp(name: string, args: Record<string, unknown> = {}) {
  try {
    const r: any = await client.callTool({ name, arguments: args });
    const text = (r.content || []).map((c: any) => c.text || '').join('\n');
    if (r.isError) return { ok: false as const, error: text, text };
    return { ok: true as const, text, structured: r.structuredContent as any };
  } catch (err) {
    return { ok: false as const, error: err instanceof Error ? err.message : String(err), text: '' };
  }
}

const state = async () => (await rpc('get_state')).body.manifest;
const commentsDump = (m: any) => m.comments.map((c: any) => `${c.number}:${c.shotId}:${c.resolved ? 'r' : 'o'}`).join(',');
const corruptCopies = () =>
  fs.readdirSync(boardDir).filter((f) => /^board\.corrupt-[0-9a-f]{8}\.json$/.test(f));
const tmpFiles = () => fs.readdirSync(boardDir).filter((f) => f.endsWith('.tmp'));

before(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mb-batch1-'));
  dataDir = path.join(tmp, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  transport = new StdioClientTransport({
    command: process.execPath,
    args: [BUNDLE, `--data_dir=${dataDir}`],
    // off: тестовый сервер не должен подхватить настоящую общую папку (~/.gemini/motion-board-data) и писать в неё
    env: { ...(process.env as Record<string, string>), MOTION_BOARD_SHARED_DIR: 'off' },
    stderr: 'ignore',
  });
  client = new Client({ name: 'mb-test', version: '1.0.0' });
  await client.connect(transport);
  const created = await mcp('create_or_open_storyboard', { title: 'Тестовая доска', slug: 't-board' });
  assert.ok(created.ok, created.ok ? '' : created.error);
  const m = /http:\/\/127\.0\.0\.1:(\d+)\//.exec(created.text);
  assert.ok(m, `порт не найден в: ${created.text}`);
  const port = Number(m[1]);
  // Настоящие серверы занимают свои порты, поэтому временный сервер всегда получает другой свободный порт
  origin = `http://127.0.0.1:${port}`;
  boardDir = created.structured.manifest.projectDir;
  boardPath = path.join(boardDir, 'board.json');
});

after(async () => {
  try {
    await client.close();
  } catch {
    // ignore
  }
  if (transport?.pid) {
    try {
      process.kill(transport.pid, 'SIGKILL'); // только свой временный сервер
    } catch {
      // уже завершён
    }
  }
  if (tmp && tmp.startsWith(os.tmpdir())) fs.rmSync(tmp, { recursive: true, force: true });
});

let boardCounter = 0;
let boardSlug = '';

// Каждый тест работает на новой чистой доске (комментарии больше не удаляются вместе с шотами)
async function seed() {
  boardSlug = `t-board-${++boardCounter}`;
  const created = await rpc('create_or_open_storyboard', { title: `Доска ${boardCounter}`, slug: boardSlug }, false);
  assert.equal(created.status, 200);
  boardDir = created.body.manifest.projectDir;
  boardPath = path.join(boardDir, 'board.json');
  const shots = [
    { id: 'S01-01', sceneId: 'S01', startSec: 0, endSec: 3, voiceLine: 'Раз' },
    { id: 'S01-02', sceneId: 'S01', startSec: 3, endSec: 6, voiceLine: 'Два' },
    { id: 'S01-03', sceneId: 'S01', startSec: 6, endSec: 9, voiceLine: 'Три' },
    { id: 'S02-01', sceneId: 'S02', startSec: 9, endSec: 12, voiceLine: 'Четыре' },
  ];
  const r = await rpc('upsert_shots', { shots, replaceAll: true });
  assert.equal(r.status, 200);
  for (const [shotId, comment] of [
    ['S01-01', 'правка к первому'],
    ['S01-02', 'правка ко второму А'],
    ['S01-02', 'правка ко второму Б 😀'],
    ['S01-03', 'правка к третьему'],
    ['S02-01', 'правка к четвёртому'],
  ] as const) {
    const c = await rpc('add_comment', { shotId, kind: 'note', comment });
    assert.equal(c.status, 200);
  }
}

// ============================ C11: атомарная запись ============================

test('C11: запись board.json атомарна — параллельный читатель никогда не видит битый файл', async () => {
  await seed();
  // раздуваем файл, чтобы запись была заметной по времени
  const many = Array.from({ length: 80 }, (_, i) => ({
    id: `BULK-${i}`,
    sceneId: 'S09',
    startSec: i,
    endSec: i + 1,
    voiceLine: 'длинная реплика '.repeat(40),
  }));
  assert.equal((await rpc('upsert_shots', { shots: many })).status, 200);

  let stop = false;
  let reads = 0;
  let bad = 0;
  const reader = (async () => {
    while (!stop) {
      try {
        JSON.parse(fs.readFileSync(boardPath, 'utf8'));
        reads++;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') bad++;
      }
      await new Promise((r) => setImmediate(r));
    }
  })();
  for (let i = 0; i < 150; i++) {
    const r = await rpc('set_aspect', { aspect: i % 2 ? '9:16' : '16:9' });
    assert.equal(r.status, 200);
  }
  stop = true;
  await reader;
  assert.ok(reads > 100, `читатель успел только ${reads} раз`);
  assert.equal(bad, 0, 'читатель увидел недописанный/битый board.json');
  assert.deepEqual(tmpFiles(), [], 'временные файлы не должны оставаться');
});

// ============================ C11: битый board.json ============================

test('C11: битый board.json не перезаписывается, копия сохраняется, опрос диска не повторяет перезапись', async () => {
  await seed();
  const good = fs.readFileSync(boardPath);
  const goodManifest = JSON.parse(good.toString('utf8'));
  const shotsBefore = goodManifest.shots.length;
  assert.ok(shotsBefore >= 4);

  // подписчик SSE: заставляет опрос диска следить за доской
  const ac = new AbortController();
  let sse = '';
  const sseRes = await fetch(`${origin}/__mb/api/events?project=${encodeURIComponent(boardDir)}`, { signal: ac.signal });
  void (async () => {
    const reader = sseRes.body!.getReader();
    const dec = new TextDecoder();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        sse += dec.decode(value);
      }
    } catch {
      // abort
    }
  })();
  await sleep(300);

  // 1) обрезанный JSON (как после обрыва записи)
  const truncated = good.subarray(0, Math.floor(good.length / 2));
  fs.writeFileSync(boardPath, truncated);

  const r1 = await rpc('get_state');
  assert.equal(r1.status, 409);
  assert.equal(r1.body.code, 'board_corrupt');
  assert.match(r1.body.error, /повреждён/);
  assert.ok(r1.body.error.length < 100, 'сообщение для тоста должно быть коротким');
  assert.match(r1.body.detail, /board\.corrupt-/);

  assert.deepEqual(fs.readFileSync(boardPath), truncated, 'board.json не должен быть изменён');
  assert.equal(corruptCopies().length, 1);
  assert.deepEqual(fs.readFileSync(path.join(boardDir, corruptCopies()[0])), truncated, 'копия = битому содержимому');

  // агент тоже получает ошибку, а не пустую доску
  const list = await mcp('list_shots_and_comments', { projectDir: boardDir });
  assert.equal(list.ok, false);
  assert.match(list.error, /повреждён/);
  const up = await mcp('upsert_shots', {
    projectDir: boardDir,
    shots: [{ id: 'X-1', sceneId: 'S01', startSec: 0, endSec: 1 }],
  });
  assert.equal(up.ok, false);
  const http = await fetch(`${origin}/__mb/api/state?project=${encodeURIComponent(boardDir)}`);
  assert.equal(http.status, 409);
  assert.equal((await http.json()).code, 'board_corrupt');

  // 2) ждём два тика опроса (2 с): файл тот же, копия одна, ошибка по SSE ровно один раз
  await sleep(4600);
  assert.deepEqual(fs.readFileSync(boardPath), truncated, 'опрос диска переписал битый файл');
  assert.equal(corruptCopies().length, 1, 'опрос диска наплодил копии');
  assert.deepEqual(tmpFiles(), []);
  assert.equal((sse.match(/event: board_error/g) || []).length, 1, `board_error по SSE: ${sse}`);

  // 3) валидный JSON, но структура ломает разбор, и «не объект»
  fs.writeFileSync(boardPath, JSON.stringify({ title: 'x', shots: [null] }));
  assert.equal((await rpc('get_state')).status, 409);
  assert.equal(JSON.parse(fs.readFileSync(boardPath, 'utf8')).shots[0], null, 'файл не изменён');
  fs.writeFileSync(boardPath, '[]');
  assert.equal((await rpc('get_state')).status, 409);
  assert.equal(fs.readFileSync(boardPath, 'utf8'), '[]');
  assert.equal(corruptCopies().length, 3, 'по копии на каждое разное содержимое');

  // 4) восстановили файл — доска снова работает, данные на месте, сервер не падал
  fs.writeFileSync(boardPath, good);
  const m = await state();
  assert.equal(m.shots.length, shotsBefore);
  assert.equal(m.comments.length, goodManifest.comments.length);

  // 5) пустой файл: терять нечего, создаётся новая пустая доска
  fs.writeFileSync(boardPath, '   \n');
  const empty = await rpc('get_state');
  assert.equal(empty.status, 200);
  assert.equal(empty.body.manifest.shots.length, 0);

  ac.abort();
  fs.writeFileSync(boardPath, good); // вернуть данные для следующих тестов
  assert.equal((await state()).shots.length, shotsBefore);
});

// ============================ C14: неверный projectDir ============================

test('C14: неверный projectDir — ошибка, а не тихая запись в активную доску', async () => {
  await seed();
  const before = await state();
  const activeFile = path.join(dataDir, 'active-storyboard.json');
  const activeBefore = fs.readFileSync(activeFile, 'utf8');
  const ghost = path.join(tmp, 'нет-такой-папки');

  const shot = [{ id: 'GHOST-1', sceneId: 'S01', startSec: 0, endSec: 1, voiceLine: 'не должен появиться' }];

  const bySlug = await mcp('upsert_shots', { projectDir: 'no-such-board', shots: shot });
  assert.equal(bySlug.ok, false);
  assert.match(bySlug.error, /Раскадровка не найдена/);

  const byPath = await mcp('upsert_shots', { projectDir: ghost, shots: shot });
  assert.equal(byPath.ok, false);
  assert.match(byPath.error, /не найдена/);
  assert.equal(fs.existsSync(ghost), false, 'папка по неверному пути не должна создаваться');

  const asFile = await mcp('list_shots_and_comments', { projectDir: boardPath });
  assert.equal(asFile.ok, false, 'файл вместо папки проекта — ошибка');

  for (const tool of ['open_motion_board', 'list_shots_and_comments', 'resolve_comments']) {
    const r = await mcp(tool, { projectDir: 'no-such-board' });
    assert.equal(r.ok, false, tool);
  }

  const viaRpc = await rpc('upsert_shots', { projectDir: 'no-such-board', shots: shot }, false);
  assert.equal(viaRpc.status, 404);
  assert.equal(viaRpc.body.code, 'board_not_found');

  const st = await fetch(`${origin}/__mb/api/state?project=no-such-board`);
  assert.equal(st.status, 404);
  const media = await fetch(`${origin}/__mb/media?path=x.mp4&project=no-such-board`);
  assert.equal(media.status, 404, 'медиа по неверной доске — 404, а не 500');

  const after = await state();
  assert.equal(after.shots.length, before.shots.length);
  assert.ok(!after.shots.some((s: any) => s.id === 'GHOST-1'));
  assert.equal(fs.readFileSync(activeFile, 'utf8'), activeBefore, 'активная доска не менялась');

  // правильные обращения работают: slug, путь, и вызов без projectDir (активная доска)
  assert.equal((await mcp('list_shots_and_comments', { projectDir: boardSlug })).ok, true);
  assert.equal((await mcp('list_shots_and_comments', { projectDir: boardDir })).ok, true);
  assert.equal((await mcp('list_shots_and_comments', {})).ok, true);
});

// ============================ C3: осиротевшие комментарии ============================

test('C3: replaceScenes не удаляет комментарии исчезнувших шотов — они «осиротевшие»', async () => {
  await seed();
  const before = await state();
  const total = before.comments.length;
  assert.equal(total, 5);

  const up = await mcp('upsert_shots', {
    projectDir: boardDir,
    replaceScenes: true,
    shots: [{ id: 'S01-01', sceneId: 'S01', startSec: 0, endSec: 3, voiceLine: 'Раз' }],
  });
  assert.ok(up.ok, up.ok ? '' : up.error);
  assert.match(up.text, /осиротевш/);
  assert.match(up.text, /#2/);

  const m = await state();
  assert.deepEqual(m.shots.filter((s: any) => s.sceneId === 'S01').map((s: any) => s.id), ['S01-01']);
  assert.equal(m.comments.length, total, `комментарии пропали: ${commentsDump(m)}`);

  const list = JSON.parse((await mcp('list_shots_and_comments', { projectDir: boardDir })).text!);
  const orphans = list.comments.filter((c: any) => c.orphaned).map((c: any) => c.shotId).sort();
  assert.deepEqual(orphans, ['S01-02', 'S01-02', 'S01-03']);
  assert.equal(list.summary.orphanedOpenComments, 3);
  assert.ok(list.comments.filter((c: any) => !c.orphaned).every((c: any) => ['S01-01', 'S02-01'].includes(c.shotId)));

  // сирота закрывается штатно по номеру
  const orphanNumber = list.comments.find((c: any) => c.orphaned).number;
  assert.ok((await mcp('resolve_comments', { projectDir: boardDir, commentNumbers: [orphanNumber] })).ok);
  assert.equal((await state()).comments.find((c: any) => c.number === orphanNumber).resolved, true);

  // шот с тем же ID вернулся — комментарии снова его
  assert.ok(
    (
      await mcp('upsert_shots', {
        projectDir: boardDir,
        shots: [{ id: 'S01-02', sceneId: 'S01', startSec: 3, endSec: 6 }],
      })
    ).ok
  );
  const list2 = JSON.parse((await mcp('list_shots_and_comments', { projectDir: boardDir })).text!);
  assert.deepEqual(
    list2.comments.filter((c: any) => c.orphaned).map((c: any) => c.shotId),
    ['S01-03']
  );
});

test('C3: replaceAll тоже ничего не удаляет из комментариев', async () => {
  await seed();
  const total = (await state()).comments.length;
  const r = await rpc('upsert_shots', {
    replaceAll: true,
    shots: [{ id: 'NEW-1', sceneId: 'S05', startSec: 0, endSec: 2 }],
  });
  assert.equal(r.status, 200);
  const m = r.body.manifest;
  assert.deepEqual(m.shots.map((s: any) => s.id), ['NEW-1']);
  assert.equal(m.comments.length, total);
  const list = JSON.parse((await mcp('list_shots_and_comments', { projectDir: boardDir })).text!);
  assert.equal(list.comments.filter((c: any) => c.orphaned).length, total);
});

// ============================ A1: удаление шота ============================

test('A1: кнопка в интерфейсе (deleteComments: true) удаляет шот вместе с комментариями (в подтверждении указано их число)', async () => {
  await seed();
  const before = await state();
  const n = before.comments.filter((c: any) => c.shotId === 'S01-02').length;
  assert.equal(n, 2);
  const r = await rpc('delete_shot', { shotId: 'S01-02', deleteComments: true });
  assert.equal(r.status, 200);
  assert.equal(r.body.manifest.comments.length, before.comments.length - n);
  assert.ok(!r.body.manifest.comments.some((c: any) => c.shotId === 'S01-02'));
});

test('пачка 4 / п.3: delete_shot без deleteComments (агент) не удаляет комментарии: они «осиротевшие», как после replaceScenes', async () => {
  await seed();
  const before = await state();
  const n = before.comments.filter((c: any) => c.shotId === 'S01-02').length;
  assert.equal(n, 2);
  const r = await rpc('delete_shot', { shotId: 'S01-02' });
  assert.equal(r.status, 200);
  assert.ok(!r.body.manifest.shots.some((s: any) => s.id === 'S01-02'), 'шот убран');
  assert.equal(r.body.manifest.comments.length, before.comments.length, 'ни один комментарий не потерян');
  assert.equal(commentsDump(r.body.manifest), commentsDump(before), 'номера, шоты и статусы комментариев те же');

  // агент видит их как orphaned и может закрыть
  const list = JSON.parse((await mcp('list_shots_and_comments', { projectDir: boardDir })).text!);
  const orphans = list.comments.filter((c: any) => c.orphaned);
  assert.equal(orphans.length, n);
  assert.ok(orphans.every((c: any) => c.shotId === 'S01-02'));
  assert.equal(list.summary.orphanedOpenComments, orphans.filter((c: any) => !c.resolved).length);

  // тот же результат, что у replaceScenes: ID занят сиротами для «Добавить шот»
  const taken = await rpc('upsert_shots', { createOnly: true, shots: [{ id: 'S01-02', sceneId: 'S01', startSec: 9, endSec: 10 }] });
  assert.equal(taken.status, 400);
  assert.equal(taken.body.code, 'shot_id_taken');

  // шот вернулся с тем же ID: комментарии снова при нём
  const back = await rpc('upsert_shots', { shots: [{ id: 'S01-02', sceneId: 'S01', startSec: 3, endSec: 6 }] });
  assert.equal(back.status, 200);
  const list2 = JSON.parse((await mcp('list_shots_and_comments', { projectDir: boardDir })).text!);
  assert.equal(list2.comments.filter((c: any) => c.orphaned).length, 0);
});

// ============================ A6: добавление шота ============================

test('A6: createOnly не перезаписывает существующий шот; обычный upsert (агент) работает как раньше', async () => {
  await seed();
  const dup = await rpc('upsert_shots', {
    createOnly: true,
    shots: [{ id: 'S01-02', sceneId: 'S01', startSec: 100, endSec: 101, voiceLine: 'ПЕРЕЗАПИСЬ' }],
  });
  assert.equal(dup.status, 400);
  assert.equal(dup.body.code, 'shot_exists');
  const same = (await state()).shots.find((s: any) => s.id === 'S01-02');
  assert.equal(same.voiceLine, 'Два');
  assert.equal(same.startSec, 3);

  // ID, занятый комментариями удалённого шота (сироты), тоже не отдаём
  await rpc('upsert_shots', { replaceScenes: true, shots: [{ id: 'S01-01', sceneId: 'S01', startSec: 0, endSec: 3 }] });
  const taken = await rpc('upsert_shots', {
    createOnly: true,
    shots: [{ id: 'S01-03', sceneId: 'S01', startSec: 6, endSec: 9 }],
  });
  assert.equal(taken.status, 400);
  assert.equal(taken.body.code, 'shot_id_taken');
  assert.ok(!(await state()).shots.some((s: any) => s.id === 'S01-03'));

  const fresh = await rpc('upsert_shots', {
    createOnly: true,
    shots: [{ id: 'S01-77', sceneId: 'S01', startSec: 20, endSec: 23, voiceLine: 'новый' }],
  });
  assert.equal(fresh.status, 200);

  // агент без createOnly обновляет по ID, как задумано
  const upd = await rpc('upsert_shots', { shots: [{ id: 'S01-77', sceneId: 'S01', startSec: 20, endSec: 24, voiceLine: 'правка' }] });
  assert.equal(upd.status, 200);
  assert.equal(upd.body.manifest.shots.find((s: any) => s.id === 'S01-77').voiceLine, 'правка');
});

// ============================ C2/C5: клиентский мост ============================

function makeBridge(originUrl: string, projectDir: string): MotionBoardBridge {
  const b = new MotionBoardBridge() as any;
  b.serverOrigin = originUrl;
  b.projectDir = projectDir;
  return b as MotionBoardBridge;
}

test('C2: bridge.rpc отдаёт текст ошибки сервера (а не «server unreachable») и не повторяет действие', async () => {
  await seed();
  const bridge = makeBridge(origin, boardDir);
  const countBefore = (await state()).comments.length;

  await assert.rejects(
    bridge.rpc('add_comment', { shotId: 'НЕТ-ТАКОГО', kind: 'note', comment: 'потеряется?' }),
    (err: unknown) => {
      assert.ok(err instanceof RpcError);
      assert.match(err.message, /Shot not found/);
      assert.equal(err.status, 400);
      return true;
    }
  );
  assert.equal((await state()).comments.length, countBefore);

  await assert.rejects(bridge.rpc('get_state', { projectDir: 'no-such-board' }), (err: unknown) => {
    assert.ok(err instanceof RpcError);
    assert.equal(err.code, 'board_not_found');
    return true;
  });

  const ok = await bridge.rpc<any>('get_state');
  assert.ok(ok.manifest.shots.length > 0);
});

test('C5: если сервер недоступен, rpc сообщает «Нет связи» (кнопки не молчат)', async () => {
  const dead = makeBridge('http://127.0.0.1:1', boardDir);
  await assert.rejects(dead.rpc('set_shot_status', { shotId: 'S01-01', status: 'approved' }), (err: unknown) => {
    assert.ok(err instanceof RpcError);
    assert.match(err.message, /Нет связи/);
    return true;
  });
});

test('C2: сервер пережил все ошибки выше и отвечает', async () => {
  const res = await fetch(`${origin}/`);
  assert.equal(res.status, 200);
  assert.equal((await res.json()).service, 'motion-board');
});
