// Пачка 2: после перезапуска сервера доска открывается на последней раскадровке, с которой работали.
// Временные серверы и папки данных; настоящие данные не затрагиваются.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeTmp, removeTmp, sleep, startServer, type TestServer } from './helpers';

const stopAll: Array<() => Promise<void> | void> = [];
test.after(async () => {
  for (const fn of stopAll.reverse()) await fn();
});

async function makeBoard(s: TestServer, title: string, slug: string): Promise<string> {
  const r = await s.rpc('create_or_open_storyboard', { title, slug });
  assert.equal(r.status, 200);
  const dir = r.body.manifest.projectDir as string;
  const up = await s.rpc('upsert_shots', {
    projectDir: dir,
    shots: [{ id: `${slug}-1`, sceneId: 'S01', startSec: 0, endSec: 2, voiceLine: title }],
  });
  assert.equal(up.status, 200);
  return dir;
}

const activeOf = (data: string) => JSON.parse(fs.readFileSync(path.join(data, 'active-storyboard.json'), 'utf8')).projectDir as string;

test('без истории доска открывается на пустой «Быстрой раскадровке» (название не меняется)', async () => {
  const tmp = makeTmp('mb-restart-empty-');
  stopAll.push(() => removeTmp(tmp));
  const s = await startServer(path.join(tmp, 'data'));
  stopAll.push(() => s.stop());
  assert.equal(s.opened.title, 'Быстрая раскадровка');
  assert.equal(s.opened.shots.length, 0);
});

test('после перезапуска открывается последняя раскадровка (MCP app_get_state, open_motion_board, GET state)', async () => {
  const tmp = makeTmp('mb-restart-last-');
  stopAll.push(() => removeTmp(tmp));
  const data = path.join(tmp, 'data');
  let s = await startServer(data);
  const dirA = await makeBoard(s, 'Ролик А', 'rolik-a');
  const dirB = await makeBoard(s, 'Ролик Б', 'rolik-b');
  assert.equal(activeOf(data), dirB);
  await s.stop();

  s = await startServer(data);
  stopAll.push(() => s.stop());
  assert.equal(s.opened.title, 'Ролик Б', 'open_motion_board без аргументов после перезапуска');
  assert.equal(s.opened.projectDir, dirB);
  const viaApp = await s.mcp('app_get_state', {});
  assert.equal(viaApp.structured.manifest.projectDir, dirB);
  const viaHttp = await (await fetch(`${s.origin}/__mb/api/state`)).json();
  assert.equal(viaHttp.manifest.projectDir, dirB);
  assert.notEqual(dirA, dirB);
});

test('чтение доски (state, SSE, медиа, камера, обновление медиа) не двигает «последнюю»; работа с доской двигает', async () => {
  const tmp = makeTmp('mb-restart-reads-');
  stopAll.push(() => removeTmp(tmp));
  const data = path.join(tmp, 'data');
  const s = await startServer(data);
  stopAll.push(() => s.stop());
  const dirA = await makeBoard(s, 'Ролик А', 'rolik-a');
  const dirB = await makeBoard(s, 'Ролик Б', 'rolik-b');
  assert.equal(activeOf(data), dirB);

  // «старая вкладка» доски A читает и двигает камеру
  assert.equal((await fetch(`${s.origin}/__mb/api/state?project=${encodeURIComponent(dirA)}`)).status, 200);
  const ac = new AbortController();
  const sse = await fetch(`${s.origin}/__mb/api/events?project=${encodeURIComponent(dirA)}`, { signal: ac.signal });
  assert.equal(sse.status, 200);
  ac.abort();
  assert.equal((await fetch(`${s.origin}/__mb/media?path=x.mp4&project=${encodeURIComponent(dirA)}`)).status, 404);
  assert.equal((await fetch(`${s.origin}/__mb/auto-poster?path=x.mp4&project=${encodeURIComponent(dirA)}`)).status, 404);
  assert.equal((await s.rpc('get_state', { projectDir: dirA })).status, 200);
  assert.equal((await s.rpc('save_viewport', { projectDir: dirA, panX: 5, panY: 6, scale: 0.5 })).status, 200);
  assert.equal((await s.rpc('refresh_media', { projectDir: dirA })).status, 200);
  assert.equal(activeOf(data), dirB, 'чтение не должно переключать последнюю доску');
  assert.equal((await s.mcp('open_motion_board', {})).structured.manifest.projectDir, dirB);

  // работа с доской A (правка статуса) — она становится последней
  assert.equal((await s.rpc('set_shot_status', { projectDir: dirA, shotId: 'rolik-a-1', status: 'approved' })).status, 200);
  assert.equal(activeOf(data), dirA);
  // явное переключение в UI
  assert.equal((await s.rpc('switch_storyboard', { targetProjectDir: dirB })).status, 200);
  assert.equal(activeOf(data), dirB);
});

test('нет указателя / он битый / доска удалена: открывается самая недавно использованная, а не первая в списке', async () => {
  const tmp = makeTmp('mb-restart-fallback-');
  stopAll.push(() => removeTmp(tmp));
  const data = path.join(tmp, 'data');
  let s = await startServer(data);
  const dirA = await makeBoard(s, 'Ролик А', 'rolik-a');
  await sleep(30);
  const dirB = await makeBoard(s, 'Ролик Б', 'rolik-b'); // в реестре Б первая
  await sleep(30);
  // последней работали с А
  assert.equal((await s.rpc('switch_storyboard', { targetProjectDir: dirA })).status, 200);
  const reg = JSON.parse(fs.readFileSync(path.join(data, 'registry.json'), 'utf8'));
  assert.equal(reg.storyboards[0].projectDir, dirB, 'условие теста: первая в реестре — Б');
  await s.stop();

  const activeFile = path.join(data, 'active-storyboard.json');
  const cases: Array<[string, () => void]> = [
    ['указателя нет', () => fs.rmSync(activeFile)],
    ['указатель битый', () => fs.writeFileSync(activeFile, '{ не json')],
    ['указатель на несуществующую папку', () => fs.writeFileSync(activeFile, JSON.stringify({ projectDir: path.join(tmp, 'нет-такой') }))],
  ];
  for (const [label, breakIt] of cases) {
    breakIt();
    s = await startServer(data);
    assert.equal(s.opened.projectDir, dirA, `${label}: ожидалась последняя использованная (А)`);
    assert.equal(s.opened.title, 'Ролик А');
    await s.stop();
  }
  stopAll.push(() => s.stop());
});

test('порт экземпляра запоминается и при перезапуске занимается тот же (экземпляры не меняются портами)', async () => {
  const tmp = makeTmp('mb-restart-port-');
  stopAll.push(() => removeTmp(tmp));
  const dataX = path.join(tmp, 'x');
  const dataY = path.join(tmp, 'y');

  let x = await startServer(dataX);
  let y = await startServer(dataY);
  assert.notEqual(x.port, y.port);
  const [px, py] = [x.port, y.port];
  assert.ok(px < py, 'условие теста: X занял порт раньше и он ниже');
  assert.equal(JSON.parse(fs.readFileSync(path.join(dataX, 'http-port.json'), 'utf8')).port, px);
  await x.stop();
  await y.stop();

  // Y стартует первым: без запоминания он занял бы меньший свободный порт px
  y = await startServer(dataY);
  assert.equal(y.port, py, 'Y должен вернуться на свой порт');
  x = await startServer(dataX);
  assert.equal(x.port, px, 'X должен вернуться на свой порт');
  await x.stop();
  await y.stop();

  // запомненный порт занят чужим: берём следующий свободный и запоминаем его
  const blocker = await startServer(path.join(tmp, 'blocker'));
  fs.writeFileSync(path.join(dataX, 'http-port.json'), JSON.stringify({ port: blocker.port }));
  x = await startServer(dataX);
  assert.notEqual(x.port, blocker.port);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dataX, 'http-port.json'), 'utf8')).port, x.port);
  await x.stop();
  await blocker.stop();
});
