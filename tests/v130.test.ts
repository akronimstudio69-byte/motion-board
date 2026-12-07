// v1.3.0 «Агент и навигация» без Chrome: resolution у закрытых комментариев, текст правок для агента, фильтры и сводка
// сцен, горячие клавиши Shift+1 / ⌘0 / ⌘Z / ⌘⇧Z, update_shot и rename_scene, единая история ⌘Z рядом с board.json,
// асинхронная очистка posters-cache/. Браузерные проверки — tests/v130-browser.test.ts.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { commandForKey, escapeTarget, type KeyInfo } from '../web/keyboard';
import { buildAgentFeedbackPrompt, feedbackCounts } from '../web/feedback';
import { MotionBoardBridge } from '../web/api';
import { filterCounts, groupScenes, sceneSummaries, shotIdsWithOpenComments, shotMatchesFilter } from '../web/navigation';
import { cleanupPostersCache } from '../server/media';
import type { ShotComment, ShotEntry, StoryboardManifest } from '../server/types';
import { FFMPEG_REAL, makeSampleVideos, makeTmp, removeTmp, sleep, startServer, type TestServer } from './helpers';

const root = process.env.MB_ROOT || process.cwd();
const k = (key: string, code: string, extra: Partial<KeyInfo> = {}): KeyInfo => ({ key, code, ...extra });
const free = { typing: false, modalOpen: false };

const cleanups: Array<() => unknown> = [];
test.after(async () => {
  for (const c of cleanups.reverse()) await c();
});
const tmpDir = (prefix: string) => {
  const d = makeTmp(prefix);
  cleanups.push(() => removeTmp(d));
  return d;
};

async function boardServer(name: string, env: Record<string, string> = {}, nodeArgs: string[] = []) {
  const tmp = tmpDir(`mb-v130-${name}-`);
  const server = await startServer(path.join(tmp, 'data'), env, nodeArgs);
  cleanups.push(() => server.stop());
  const projectDir = path.join(tmp, 'project');
  const created = await server.rpc('create_or_open_storyboard', { title: `Доска ${name}`, slug: name, projectDir });
  assert.equal(created.status, 200);
  const boardDir = path.join(projectDir, '.motion-board');
  return { tmp, server, projectDir, boardDir, boardJson: path.join(boardDir, 'board.json'), historyJson: path.join(boardDir, 'history.json') };
}

const SHOTS = [
  { id: 'S01-01', sceneId: 'S01', sceneTitle: 'Крючок', startSec: 0, endSec: 3, voiceLine: 'Раз' },
  { id: 'S01-02', sceneId: 'S01', startSec: 3, endSec: 6, voiceLine: 'Два' },
  { id: 'S02-01', sceneId: 'S02', sceneTitle: 'Развязка', startSec: 6, endSec: 9, voiceLine: 'Три' },
];

async function seedShots(server: TestServer, projectDir: string) {
  const up = await server.rpc('upsert_shots', { projectDir, shots: SHOTS });
  assert.equal(up.status, 200);
  return up.body;
}

const readJson = (file: string) => JSON.parse(fs.readFileSync(file, 'utf8'));
const leftovers = (dir: string) => fs.readdirSync(dir).filter((n) => n.endsWith('.tmp') || n === '.write.lock');

// ============================== 5. resolution ==============================

test('resolve_comments: общая resolution и индивидуальные resolutions сохраняются, видны в list_shots_and_comments; повторное открытие их снимает', async () => {
  const b = await boardServer('resolution');
  await seedShots(b.server, b.projectDir);
  for (const [shotId, text] of [['S01-01', 'Титр низко'], ['S01-02', 'Склейка рваная'], ['S02-01', 'Звук громкий']]) {
    assert.equal((await b.server.rpc('add_comment', { projectDir: b.projectDir, shotId, kind: 'note', comment: text })).status, 200);
  }
  const r = await b.server.mcp('resolve_comments', {
    projectDir: b.projectDir,
    commentNumbers: [1, 2],
    resolution: 'Перерендерил сцену',
    resolutions: { '1': 'Поднял титр на 40px' },
  });
  assert.ok(r.ok, r.error);

  const saved = readJson(b.boardJson).comments as ShotComment[];
  const c1 = saved.find((c) => c.number === 1)!;
  const c2 = saved.find((c) => c.number === 2)!;
  const c3 = saved.find((c) => c.number === 3)!;
  assert.equal(c1.resolved, true);
  assert.equal(c1.resolution, 'Поднял титр на 40px', 'индивидуальная пометка приоритетнее общей');
  assert.equal(c2.resolution, 'Перерендерил сцену');
  assert.ok(c1.resolvedAt && !Number.isNaN(Date.parse(c1.resolvedAt)));
  assert.equal(c3.resolved, false);
  assert.equal(c3.resolution, undefined);

  const list = JSON.parse((await b.server.mcp('list_shots_and_comments', { projectDir: b.projectDir })).text);
  const l1 = list.comments.find((c: any) => c.number === 1);
  assert.equal(l1.resolution, 'Поднял титр на 40px');
  assert.equal(l1.resolvedAt, c1.resolvedAt);

  // пометку можно дописать к уже закрытому комментарию, названному по номеру
  assert.ok((await b.server.mcp('resolve_comments', { projectDir: b.projectDir, commentNumbers: [2], resolutions: { '#2': 'Заменил склейку' } })).ok);
  assert.equal((readJson(b.boardJson).comments as ShotComment[]).find((c) => c.number === 2)!.resolution, 'Заменил склейку');

  // update_comment правит пометку; повторное открытие снимает resolution и resolvedAt
  const st = await b.server.rpc('get_state', { projectDir: b.projectDir });
  const id1 = st.body.manifest.comments.find((c: any) => c.number === 1).id;
  await b.server.rpc('update_comment', { projectDir: b.projectDir, commentId: id1, resolution: '  Титр выше на 48px ' });
  assert.equal((readJson(b.boardJson).comments as ShotComment[]).find((c) => c.number === 1)!.resolution, 'Титр выше на 48px');
  await b.server.rpc('update_comment', { projectDir: b.projectDir, commentId: id1, resolved: false });
  const reopened = (readJson(b.boardJson).comments as ShotComment[]).find((c) => c.number === 1)!;
  assert.equal(reopened.resolved, false);
  assert.equal(reopened.resolution, undefined);
  assert.equal(reopened.resolvedAt, undefined);

  // схема MCP знает новые поля
  const tools = await b.server.client.listTools();
  const props = (tools.tools.find((t) => t.name === 'resolve_comments')!.inputSchema as any).properties;
  assert.ok(props.resolution && props.resolutions);
});

test('старый board.json без resolution читается как раньше (обратная совместимость), лишних полей не появляется', async () => {
  const b = await boardServer('compat');
  const old = {
    version: 1, slug: 'compat', title: 'Старая', projectDir: b.projectDir, aspect: '16:9', fps: 30,
    viewport: { panX: 1, panY: 2, scale: 0.5 }, wheelMode: 'pan',
    scenes: [{ id: 'S01', title: 'S01', order: 0 }],
    shots: [{ id: 'S01-01', sceneId: 'S01', order: 0, startSec: 0, endSec: 2, voiceLine: 'x', tags: [], status: 'draft', updatedAt: '2026-01-01T00:00:00.000Z' }],
    comments: [{ id: 'cmt-1', number: 1, shotId: 'S01-01', sceneId: 'S01', kind: 'note', comment: 'старый', resolved: true, createdAt: '2026-01-01T00:00:00.000Z' }],
    nextCommentNumber: 2,
  };
  fs.writeFileSync(b.boardJson, JSON.stringify(old, null, 2));
  const st = await b.server.rpc('get_state', { projectDir: b.projectDir });
  const c = st.body.manifest.comments[0];
  assert.equal(c.resolved, true);
  assert.ok(!('resolution' in c) || c.resolution === undefined);
  assert.equal(st.body.canUndo, false);
  assert.equal(st.body.canRedo, false);
});

// ============================== 5. текст правок для агента ==============================

const mk = (over: Partial<StoryboardManifest>): StoryboardManifest => ({
  version: 1, slug: 'butyl', title: 'Бутылочное горлышко', projectDir: '/Users/d/Movies/butyl', aspect: '16:9', fps: 30,
  viewport: { panX: 0, panY: 0, scale: 1 }, wheelMode: 'pan', scenes: [], shots: [], comments: [], nextCommentNumber: 1, ...over,
});
const shot = (id: string, sceneId: string, status: ShotEntry['status'] = 'draft'): ShotEntry => ({
  id, sceneId, order: 0, startSec: 18.4, endSec: 22, voiceLine: '', tags: [], status, updatedAt: '',
});
const cmt = (n: number, shotId: string, over: Partial<ShotComment> = {}): ShotComment => ({
  id: `c${n}`, number: n, shotId, sceneId: shotId.slice(0, 3), kind: 'note', comment: `правка ${n}`, resolved: false, createdAt: '', ...over,
});

test('buildAgentFeedbackPrompt: доска и projectDir, #N с таймкодом и пином, осиротевшие, changes_requested без комментариев, подсказка про resolutions', () => {
  const m = mk({
    shots: [shot('S01-01', 'S01', 'changes_requested'), shot('S01-02', 'S01', 'changes_requested'), shot('S02-01', 'S02', 'approved')],
    comments: [
      cmt(1, 'S01-01', { kind: 'pin', xPct: 40.4, yPct: 61.7, pinSpace: 'frame', timecodeSec: 19.25 }),
      cmt(2, 'S99-01', { comment: 'к удалённому шоту' }),
      cmt(3, 'S02-01', { resolved: true, resolution: 'сделано' }),
    ],
  });
  const text = buildAgentFeedbackPrompt(m, 'Срочно к пятнице');
  assert.match(text, /«Бутылочное горлышко»/);
  assert.match(text, /projectDir: \/Users\/d\/Movies\/butyl/);
  assert.match(text, /slug `butyl`/);
  assert.match(text, /Срочно к пятнице/);
  assert.match(text, /#1 · S01-01 \(S01\) · 00:18\.4–00:22\.0 · 3\.6s · стоп-кадр @ 00:19\.3 · пин \(40%, 62% кадра\)/);
  assert.match(text, /Правка: правка 1/);
  assert.match(text, /которых больше нет на доске \(1\)[\s\S]*#2 · S99-01[\s\S]*шот удалён с доски/);
  assert.match(text, /`changes_requested` \(без комментариев\):\n- `S01-02`/);
  assert.ok(!/S01-01` \(S01, /.test(text), 'шот с открытым комментарием не дублируется в списке changes_requested');
  assert.ok(!/правка 3/.test(text), 'закрытые комментарии в текст не попадают');
  assert.match(text, /Одобрено \(`approved`, не трогать\): `S02-01`/);
  assert.match(text, /resolve_comments.*resolutions/);
  assert.deepEqual(feedbackCounts(m), { openComments: 1, orphanComments: 1, changesOnly: 1, total: 3 });
  assert.equal(feedbackCounts(mk({ shots: [shot('A', 'S01')] })).total, 0);
});

// ============================== 6. фильтры и сцены ==============================

test('фильтры: Все / Правки / С пинами / Не одобрено, счётчики, скрытые сцены, «закреплённый» шот плеера', () => {
  const shots = [shot('S01-01', 'S01', 'changes_requested'), shot('S01-02', 'S01', 'approved'), shot('S02-01', 'S02'), shot('S03-01', 'S03', 'approved')];
  const comments = [cmt(1, 'S01-02'), cmt(2, 'S03-01', { resolved: true })];
  const scenes = ['S01', 'S02', 'S03'].map((id, i) => ({ id, title: `Сцена ${id}`, order: i }));
  const open = shotIdsWithOpenComments(comments);
  assert.deepEqual([...open], ['S01-02']);
  assert.equal(shotMatchesFilter(shots[0], 'changes', open), true);
  assert.equal(shotMatchesFilter(shots[1], 'pins', open), true, 'одобренный шот с открытым пином — в «С пинами»');
  assert.equal(shotMatchesFilter(shots[3], 'pins', open), false, 'закрытый пин не считается');
  assert.deepEqual(filterCounts(shots, comments), { all: 4, changes: 1, pins: 1, unapproved: 2 });

  const g = groupScenes(scenes, shots, comments, 'changes');
  assert.deepEqual(g.map((x) => [x.scene.id, x.shots.map((s) => s.id), x.total]), [['S01', ['S01-01'], 2]]);
  assert.equal(groupScenes(scenes, shots, comments, 'all').length, 3);
  // шот в плеере сменил статус и больше не подходит под фильтр — он остаётся (плеер не закрывается)
  const kept = groupScenes(scenes, shots, comments, 'changes', new Set(['S02-01']));
  assert.deepEqual(kept.map((x) => x.shots.map((s) => s.id)), [['S01-01'], ['S02-01']]);
  assert.deepEqual(groupScenes(scenes, shots, comments, 'unapproved').map((x) => x.scene.id), ['S01', 'S02']);

  const sums = sceneSummaries(scenes, shots, comments, 'changes');
  assert.deepEqual(
    sums.map((s) => [s.id, s.visible, s.total, s.changes, s.openComments]),
    [['S01', 1, 2, 1, 1], ['S02', 0, 1, 0, 0], ['S03', 0, 1, 0, 0]]
  );
});

// ============================== 7–8. горячие клавиши ==============================

test('Shift+1 — вписать всё (EN и RU: key «!»), ⌘1 остаётся; ⌘0 / Ctrl+0 — 100%; не в полях ввода', () => {
  assert.deepEqual(commandForKey(k('!', 'Digit1', { shiftKey: true }), free), { type: 'fit' });
  assert.deepEqual(commandForKey(k('1', 'Digit1', { metaKey: true }), free), { type: 'fit' });
  assert.deepEqual(commandForKey(k('0', 'Digit0', { metaKey: true }), free), { type: 'zoom_100' });
  assert.deepEqual(commandForKey(k('0', 'Digit0', { ctrlKey: true }), free), { type: 'zoom_100' });
  assert.equal(commandForKey(k('0', 'Digit0', { metaKey: true, altKey: true }), free), null);
  assert.equal(commandForKey(k(')', 'Digit0', { metaKey: true, shiftKey: true }), free), null);
  assert.equal(commandForKey(k('!', 'Digit1', { shiftKey: true }), { typing: true, modalOpen: false }), null);
  assert.equal(commandForKey(k('!', 'Digit1', { shiftKey: true }), { typing: false, modalOpen: true }), null);
  assert.equal(commandForKey(k('1', 'Digit1'), free), null, '1 без модификаторов — не наша клавиша');
  assert.equal(commandForKey(k('!', 'Digit1', { shiftKey: true, altKey: true }), free), null);
});

test('⌘Z / Ctrl+Z — отмена, ⌘⇧Z / Ctrl+⇧Z / Ctrl+Y — повтор, в любой раскладке; в полях ввода и при модалке — родные', () => {
  for (const [key, code] of [['z', 'KeyZ'], ['я', 'KeyZ']] as const) {
    assert.deepEqual(commandForKey(k(key, code, { metaKey: true }), free), { type: 'undo' }, `⌘${key}`);
    assert.deepEqual(commandForKey(k(key, code, { ctrlKey: true }), free), { type: 'undo' }, `Ctrl+${key}`);
    assert.deepEqual(commandForKey(k(key.toUpperCase(), code, { metaKey: true, shiftKey: true }), free), { type: 'redo' });
    assert.deepEqual(commandForKey(k(key.toUpperCase(), code, { ctrlKey: true, shiftKey: true }), free), { type: 'redo' });
  }
  assert.deepEqual(commandForKey(k('y', 'KeyY', { ctrlKey: true }), free), { type: 'redo' });
  assert.deepEqual(commandForKey(k('н', 'KeyY', { ctrlKey: true }), free), { type: 'redo' });
  assert.equal(commandForKey(k('y', 'KeyY', { metaKey: true }), free), null, '⌘Y — не повтор (история браузера)');
  assert.equal(commandForKey(k('z', 'KeyZ', { metaKey: true }), { typing: true, modalOpen: false }), null, 'в поле — undo текста');
  assert.equal(commandForKey(k('z', 'KeyZ', { metaKey: true }), { typing: false, modalOpen: true }), null);
  assert.equal(commandForKey(k('z', 'KeyZ', { metaKey: true, altKey: true }), free), null);
  assert.equal(commandForKey(k('z', 'KeyZ'), free), null, 'просто Z ничего не делает');
});

test('Esc: правка на месте закрывается первой после модалки (раньше меню, комментария и плеера)', () => {
  const base = { modalOpen: false, menuOpen: true, chatOpen: true, commentOpen: true, playing: true, lightboxOpen: true };
  assert.equal(escapeTarget({ ...base, inlineEditOpen: true }), 'inline');
  assert.equal(escapeTarget({ ...base, modalOpen: true, inlineEditOpen: true }), 'modal');
  assert.equal(escapeTarget(base), 'menu', 'без правки на месте — как в 1.2.0');
});

// ============================== 7. update_shot и rename_scene ==============================

test('update_shot и rename_scene: текст сохраняется, sceneTitle синхронизирован у всех шотов сцены; тот же текст — без записи и шага истории', async () => {
  const b = await boardServer('inline');
  await seedShots(b.server, b.projectDir);
  assert.equal(fs.existsSync(b.historyJson), true, 'upsert_shots дал первый шаг истории');
  const histBefore = fs.readFileSync(b.historyJson, 'utf8');

  // тот же текст (с пробелами) — ничего не пишется
  const mtime = fs.statSync(b.boardJson).mtimeMs;
  const same = await b.server.rpc('update_shot', { projectDir: b.projectDir, shotId: 'S01-01', voiceLine: '  Раз ' });
  assert.equal(same.status, 200);
  assert.equal(fs.statSync(b.boardJson).mtimeMs, mtime, 'board.json не перезаписан');
  assert.equal(fs.readFileSync(b.historyJson, 'utf8'), histBefore, 'пустой шаг не записан');
  const sameScene = await b.server.rpc('rename_scene', { projectDir: b.projectDir, sceneId: 'S01', title: 'Крючок' });
  assert.equal(sameScene.status, 200);
  assert.equal(fs.readFileSync(b.historyJson, 'utf8'), histBefore);

  const u = await b.server.rpc('update_shot', { projectDir: b.projectDir, shotId: 'S01-02', voiceLine: ' Два, исправлено ' });
  assert.equal(u.status, 200);
  assert.equal(u.body.manifest.shots.find((s: any) => s.id === 'S01-02').voiceLine, 'Два, исправлено');
  assert.equal(u.body.canUndo, true);
  assert.equal(u.body.undoLabel, 'реплика S01-02');

  const rn = await b.server.rpc('rename_scene', { projectDir: b.projectDir, sceneId: 'S01', title: ' Сцена 01 · Крючок ' });
  assert.equal(rn.status, 200);
  const disk = readJson(b.boardJson);
  assert.equal(disk.scenes.find((s: any) => s.id === 'S01').title, 'Сцена 01 · Крючок');
  assert.deepEqual(disk.shots.filter((s: any) => s.sceneId === 'S01').map((s: any) => s.sceneTitle), ['Сцена 01 · Крючок', 'Сцена 01 · Крючок']);
  const list = JSON.parse((await b.server.mcp('list_shots_and_comments', { projectDir: b.projectDir })).text);
  assert.equal(list.scenes.find((s: any) => s.id === 'S01').title, 'Сцена 01 · Крючок');
  assert.ok(list.shots.filter((s: any) => s.sceneId === 'S01').every((s: any) => s.sceneTitle === 'Сцена 01 · Крючок'));
  assert.equal(list.shots.find((s: any) => s.id === 'S02-01').sceneTitle, 'Развязка', 'другая сцена не тронута');

  // ошибки по существу
  assert.equal((await b.server.rpc('rename_scene', { projectDir: b.projectDir, sceneId: 'S01', title: '   ' })).status, 400);
  assert.equal((await b.server.rpc('update_shot', { projectDir: b.projectDir, shotId: 'НЕТ', voiceLine: 'x' })).status, 400);
  assert.equal((await b.server.rpc('rename_scene', { projectDir: b.projectDir, sceneId: 'S99', title: 'x' })).status, 400);
  assert.deepEqual(leftovers(b.boardDir), []);
});

// ============================== 8. история ⌘Z ==============================

test('⌘Z: удаление шота с комментариями отменяется целиком, ⌘⇧Z повторяет; новая правка обнуляет «повтор»; номера не переиспользуются', async () => {
  const b = await boardServer('undo');
  await seedShots(b.server, b.projectDir);
  const rpc = (action: string, args: Record<string, unknown> = {}) => b.server.rpc(action, { projectDir: b.projectDir, ...args });
  await rpc('add_comment', { shotId: 'S01-02', kind: 'pin', xPct: 30, yPct: 40, pinSpace: 'frame', comment: 'пин' });
  await rpc('add_comment', { shotId: 'S01-02', kind: 'note', comment: 'заметка' });
  await rpc('set_shot_status', { shotId: 'S01-01', status: 'approved' });
  const before = readJson(b.boardJson);

  const del = await rpc('delete_shot', { shotId: 'S01-02', deleteComments: true });
  assert.equal(del.body.undoLabel, 'удаление шота S01-02');
  assert.equal(del.body.manifest.shots.some((s: any) => s.id === 'S01-02'), false);
  assert.equal(del.body.manifest.comments.length, 0);

  const undo = await rpc('undo_board');
  assert.equal(undo.status, 200);
  const restored = readJson(b.boardJson);
  assert.deepEqual(restored.shots.map((s: any) => s.id), before.shots.map((s: any) => s.id));
  assert.deepEqual(restored.comments, before.comments, 'шот вернулся вместе с обоими комментариями (пин в той же точке кадра)');
  assert.equal(undo.body.canRedo, true);
  assert.equal(undo.body.redoLabel, 'удаление шота S01-02');

  const redo = await rpc('redo_board');
  assert.equal(redo.body.manifest.shots.some((s: any) => s.id === 'S01-02'), false);
  await rpc('undo_board');

  // статус → ⌘Z возвращает прежний
  await rpc('set_shot_status', { shotId: 'S02-01', status: 'changes_requested' });
  let st = await rpc('get_state');
  assert.equal(st.body.canRedo, false, 'новая правка обнулила «повтор»');
  await rpc('undo_board');
  st = await rpc('get_state');
  assert.equal(st.body.manifest.shots.find((s: any) => s.id === 'S02-01').status, 'draft');

  // номер комментария после отмены его добавления не переиспользуется
  const added = await rpc('add_comment', { shotId: 'S02-01', kind: 'note', comment: 'третий' });
  const n3 = added.body.manifest.comments.find((c: any) => c.comment === 'третий').number;
  await rpc('undo_board');
  const again = await rpc('add_comment', { shotId: 'S02-01', kind: 'note', comment: 'четвёртый' });
  assert.ok(again.body.manifest.comments.find((c: any) => c.comment === 'четвёртый').number > n3);

  // история лежит рядом с board.json, а не в нём; временных файлов и блокировки не осталось
  const disk = readJson(b.boardJson);
  assert.deepEqual(Object.keys(disk).sort(), ['aspect', 'comments', 'fps', 'nextCommentNumber', 'projectDir', 'scenes', 'shots', 'slug', 'title', 'version', 'viewport', 'wheelMode']);
  const hist = readJson(b.historyJson);
  assert.ok(Array.isArray(hist.undo) && Array.isArray(hist.redo));
  assert.ok(hist.undo.every((s: any) => s.shots.every((sh: any) => !('videoUrl' in sh) && !('posterExists' in sh))), 'без вычисляемых url/exists');
  assert.deepEqual(leftovers(b.boardDir), []);
  assert.deepEqual(leftovers(path.join(b.tmp, 'data')), []);
});

test('⌘Z: камера, колесо и повторное чтение в историю не попадают; пустой стек — без изменений; не больше 30 шагов', async () => {
  const b = await boardServer('limits');
  await seedShots(b.server, b.projectDir);
  const rpc = (action: string, args: Record<string, unknown> = {}) => b.server.rpc(action, { projectDir: b.projectDir, ...args });
  const hist = () => readJson(b.historyJson);
  const n0 = hist().undo.length;
  await rpc('save_viewport', { panX: 10, panY: 20, scale: 0.5, wheelMode: 'zoom' });
  await rpc('refresh_media');
  await rpc('get_state');
  await rpc('set_shot_status', { shotId: 'S01-01', status: 'draft' }); // статус тот же — шага нет
  await b.server.rpc('upsert_shots', { projectDir: b.projectDir, shots: [SHOTS[0]] }); // тот же шот — шага нет (updatedAt не в счёт)
  assert.equal(hist().undo.length, n0);

  for (let i = 0; i < 34; i++) await rpc('set_shot_status', { shotId: 'S01-01', status: i % 2 ? 'draft' : 'approved' });
  assert.equal(hist().undo.length, 30, 'история ограничена 30 шагами');

  // отменяем всё до конца: лишний ⌘Z ничего не ломает
  for (let i = 0; i < 31; i++) assert.equal((await rpc('undo_board')).status, 200);
  const st = await rpc('get_state');
  assert.equal(st.body.canUndo, false);
  assert.equal(st.body.canRedo, true);
  const vp = readJson(b.boardJson).viewport;
  assert.deepEqual(vp, { panX: 10, panY: 20, scale: 0.5 }, 'камеру отмена не трогает');
  assert.equal(readJson(b.boardJson).wheelMode, 'zoom');
  assert.deepEqual(leftovers(b.boardDir), []);
});

test('⌘Z: canUndo/canRedo приходят по SSE обоим окнам и через мост MCP (app_rpc) для undo_board / redo_board / update_shot / rename_scene', async () => {
  const b = await boardServer('sse');
  await seedShots(b.server, b.projectDir);
  // SSE: событие после правки уже содержит новое состояние стека
  const ac = new AbortController();
  const events: any[] = [];
  void (async () => {
    try {
      const res = await fetch(`${b.server.origin}/__mb/api/events?project=${encodeURIComponent(b.projectDir)}`, { signal: ac.signal });
      const reader = res.body!.getReader();
      const dec = new TextDecoder();
      let buf = '';
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let i: number;
        while ((i = buf.indexOf('\n\n')) !== -1) {
          const chunk = buf.slice(0, i);
          buf = buf.slice(i + 2);
          if (/^event: state$/m.test(chunk)) events.push(JSON.parse(/^data: (.*)$/m.exec(chunk)![1]));
        }
      }
    } catch {
      // abort
    }
  })();
  cleanups.push(() => ac.abort());
  await sleep(300);
  await b.server.rpc('set_shot_status', { projectDir: b.projectDir, shotId: 'S01-01', status: 'approved' });
  await sleep(300);
  const last = events[events.length - 1];
  assert.ok(last, 'пришло событие state');
  assert.equal(last.canUndo, true);
  assert.equal(last.undoLabel, 'статус S01-01');

  // мост UI без HTTP: только MCP app_rpc (как в боковой панели при 403)
  const bridge = new MotionBoardBridge() as any;
  bridge.serverOrigin = '';
  bridge.projectDir = b.projectDir;
  bridge.isMcpConnected = true;
  bridge.mcpApp = { callServerTool: (req: any) => b.server.client.callTool(req) };
  const seen: any[] = [];
  bridge.onHistory = (h: any) => seen.push(h);
  const u = await bridge.rpc('update_shot', { shotId: 'S02-01', voiceLine: 'Три!' });
  assert.equal(u.manifest.shots.find((s: any) => s.id === 'S02-01').voiceLine, 'Три!');
  await bridge.rpc('rename_scene', { sceneId: 'S02', title: 'Финал' });
  const un = await bridge.rpc('undo_board');
  assert.equal(un.manifest.scenes.find((s: any) => s.id === 'S02').title, 'Развязка');
  const re = await bridge.rpc('redo_board');
  assert.equal(re.manifest.scenes.find((s: any) => s.id === 'S02').title, 'Финал');
  assert.deepEqual(seen[seen.length - 1], { canUndo: true, canRedo: false, undoLabel: 'название сцены S02', redoLabel: undefined });
});

// ============================== 8. очистка posters-cache ==============================

const sha = (i: number) => i.toString(16).padStart(40, '0');

function fillCache(dir: string, spec: Array<{ name: string; ageMs: number; bytes?: number }>, now = Date.now()) {
  fs.mkdirSync(dir, { recursive: true });
  for (const f of spec) {
    const file = path.join(dir, f.name);
    fs.writeFileSync(file, Buffer.alloc(f.bytes ?? 1000, 1));
    const t = new Date(now - f.ageMs);
    fs.utimesSync(file, t, t);
  }
}

test('cleanupPostersCache: брошенные .tmp старше 5 мин, кадры старше 14 дней, вытеснение до 80% потолка; чужие файлы и кадры в работе не трогает', async () => {
  const dir = path.join(tmpDir('mb-v130-cache-'), 'posters-cache');
  const DAY = 24 * 60 * 60 * 1000;
  const spec = [
    { name: `${sha(1)}.jpg.123.456.tmp.jpg`, ageMs: 10 * 60 * 1000 }, // брошенный tmp — удалить
    { name: `${sha(2)}.jpg.123.789.tmp.jpg`, ageMs: 30 * 1000 }, // свежий tmp (ffmpeg ещё пишет) — оставить
    { name: `${sha(3)}.jpg`, ageMs: 20 * DAY }, // старше 14 дней — удалить
    { name: 'notes.txt', ageMs: 400 * DAY }, // чужой файл — не трогать
    { name: `${sha(4)}.jpg`, ageMs: 30 * DAY }, // старый, но «в работе» — не трогать
  ];
  for (let i = 0; i < 10; i++) spec.push({ name: `${sha(100 + i)}.jpg`, ageMs: (10 - i) * 60 * 60 * 1000 }); // 10 свежих, старшие первыми
  fillCache(dir, spec);
  const inFlightFile = path.join(dir, `${sha(4)}.jpg`);
  const r = await cleanupPostersCache(dir, { maxFiles: 10, isInFlight: (f) => f === inFlightFile });
  const left = fs.readdirSync(dir).sort();
  assert.equal(r.removedTmp, 1);
  assert.ok(!left.includes(`${sha(1)}.jpg.123.456.tmp.jpg`));
  assert.ok(left.includes(`${sha(2)}.jpg.123.789.tmp.jpg`));
  assert.ok(!left.includes(`${sha(3)}.jpg`));
  assert.ok(left.includes('notes.txt'), 'чужой файл на месте');
  assert.ok(left.includes(`${sha(4)}.jpg`), 'кадр в работе на месте');
  assert.equal(r.skippedInFlight, 1);
  // 10 свежих при потолке 10 файлов — не больше потолка, вытеснение не нужно
  assert.equal(left.filter((n) => /^[0-9a-f]{40}\.jpg$/.test(n)).length, 11);

  // потолок по числу: 30 файлов при maxFiles 20 → остаётся 16 (80%), уходят самые старые
  const dir2 = path.join(tmpDir('mb-v130-cache2-'), 'posters-cache');
  fillCache(dir2, Array.from({ length: 30 }, (_, i) => ({ name: `${sha(i + 1)}.jpg`, ageMs: (30 - i) * 60_000 })));
  const r2 = await cleanupPostersCache(dir2, { maxFiles: 20 });
  const left2 = fs.readdirSync(dir2).sort();
  assert.equal(left2.length, 16);
  assert.equal(r2.removed, 14);
  assert.deepEqual(left2, Array.from({ length: 16 }, (_, i) => `${sha(i + 15)}.jpg`), 'остались самые свежие');

  // потолок по байтам: 10 × 100 КБ при пределе 500 КБ → до 400 КБ
  const dir3 = path.join(tmpDir('mb-v130-cache3-'), 'posters-cache');
  fillCache(dir3, Array.from({ length: 10 }, (_, i) => ({ name: `${sha(i + 1)}.jpg`, ageMs: (10 - i) * 60_000, bytes: 100 * 1024 })));
  const r3 = await cleanupPostersCache(dir3, { maxBytes: 500 * 1024 });
  assert.equal(fs.readdirSync(dir3).length, 4);
  assert.ok(r3.keptBytes <= 400 * 1024);

  // нет папки — не ошибка
  const none = await cleanupPostersCache(path.join(dir3, 'нет-такой'));
  assert.equal(none.removed, 0);
});

test('cleanupPostersCache: гонка двух экземпляров в общей папке (ENOENT) не роняет очистку; код без синхронных вызовов ФС и не в опросе диска', async () => {
  const dir = path.join(tmpDir('mb-v130-race-'), 'posters-cache');
  fillCache(dir, Array.from({ length: 200 }, (_, i) => ({ name: `${sha(i + 1)}.jpg`, ageMs: 20 * 24 * 60 * 60 * 1000 })));
  const [a, b2] = await Promise.all([cleanupPostersCache(dir), cleanupPostersCache(dir)]);
  assert.equal(fs.readdirSync(dir).length, 0);
  // Обе очистки завершились без исключений и вместе убрали всё. Точный счёт «кто удалил» не проверяем: на APFS при
  // одновременном unlink одного файла оба вызова иногда возвращают успех.
  assert.ok(a.removed + b2.removed >= 200, `удалено: ${a.removed} + ${b2.removed}`);

  const media = fs.readFileSync(path.join(root, 'server', 'media.ts'), 'utf8');
  const start = media.indexOf('export async function cleanupPostersCache');
  const body = media.slice(start, media.indexOf('\nexport function serveMediaFileWithRange', start));
  assert.ok(start > 0 && body.length > 200);
  assert.ok(!/\bfs\.\w+Sync\b|Sync\(/.test(body), 'в очистке нет fs.*Sync');
  const idx = fs.readFileSync(path.join(root, 'server', 'index.ts'), 'utf8');
  const poll = idx.slice(idx.indexOf('async function pollBoardOnce'), idx.indexOf('// v1.3.0: фоновая очистка posters-cache/'));
  const poller = idx.slice(idx.indexOf('function startDiskMediaPoller'), idx.indexOf('function readJsonBody'));
  assert.ok(poll.length > 500 && poller.length > 200);
  assert.ok(!/cleanupPostersCache|startPosterCacheJanitor/.test(poll + poller), 'очистка не вызывается из опроса диска');
  const mainBody = idx.slice(idx.indexOf('async function main()'));
  assert.ok(/startPosterCacheJanitor\(\)/.test(mainBody), 'очистка стартует фоновым таймером');
  assert.ok(/setTimeout\([\s\S]*\.unref\(\)/.test(idx.slice(idx.indexOf('function startPosterCacheJanitor'))), 'отложенный и unref-таймер');
});

test('сервер: фоновая очистка запускается по таймеру (не при старте), удаляет старое и не делает синхронных вызовов ФС', { timeout: 60000 }, async () => {
  const tmp = tmpDir('mb-v130-janitor-');
  const data = path.join(tmp, 'data');
  const cache = path.join(data, 'posters-cache');
  const DAY = 24 * 60 * 60 * 1000;
  fillCache(cache, [
    ...Array.from({ length: 300 }, (_, i) => ({ name: `${sha(i + 1)}.jpg`, ageMs: 20 * DAY })),
    ...Array.from({ length: 20 }, (_, i) => ({ name: `${sha(1000 + i)}.jpg`, ageMs: DAY })),
  ]);
  const countFile = path.join(tmp, 'fscount.json');
  const server = await startServer(
    data,
    { MOTION_BOARD_POSTER_CLEANUP_DELAY_MS: '2500', MB_FS_COUNT_FILE: countFile },
    ['--import', path.join(root, 'tests', 'bench', 'fs-probe.mjs')]
  );
  cleanups.push(() => server.stop());
  const readCount = () => {
    try {
      return (JSON.parse(fs.readFileSync(countFile, 'utf8')) as { total: number }).total;
    } catch {
      return 0;
    }
  };
  await sleep(700);
  assert.equal(fs.readdirSync(cache).length, 320, 'при старте ничего не удаляется');
  const c1 = readCount();
  const end = Date.now() + 8000;
  while (Date.now() < end && fs.readdirSync(cache).length > 20) await sleep(150);
  await sleep(500);
  const syncCalls = readCount() - c1;
  assert.equal(fs.readdirSync(cache).length, 20, 'старые кадры удалены, свежие на месте');
  assert.ok(syncCalls < 10, `синхронных вызовов ФС за время очистки 300 файлов: ${syncCalls}`);
  assert.equal((await fetch(`${server.origin}/`)).status, 200);
});

test('serveAutoPoster: кадр старше суток при показе получает свежий mtime (часто смотримые кадры не вытесняются)', { skip: !FFMPEG_REAL ? 'ffmpeg не найден' : false, timeout: 60000 }, async () => {
  const b = await boardServer('touch');
  const [video] = makeSampleVideos(path.join(b.tmp, 'media'), 1);
  await b.server.rpc('upsert_shots', { projectDir: b.projectDir, shots: [{ id: 'S01-01', sceneId: 'S01', startSec: 0, endSec: 2, videoPath: video }] });
  const st = await b.server.rpc('get_state', { projectDir: b.projectDir });
  const url = `${b.server.origin}${st.body.manifest.shots[0].posterUrl}`;
  assert.equal((await fetch(url)).status, 200);
  const cache = path.join(b.tmp, 'data', 'posters-cache');
  const jpg = fs.readdirSync(cache).find((n) => /^[0-9a-f]{40}\.jpg$/.test(n))!;
  const file = path.join(cache, jpg);
  const old = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000);
  fs.utimesSync(file, old, old);
  assert.equal((await fetch(url)).status, 200);
  await sleep(200);
  assert.ok(Date.now() - fs.statSync(file).mtimeMs < 60_000, 'mtime обновлён');
  // свежий кадр повторно не трогается
  const fresh = fs.statSync(file).mtimeMs;
  await fetch(url);
  await sleep(150);
  assert.equal(fs.statSync(file).mtimeMs, fresh);
});
