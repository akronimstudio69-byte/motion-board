// v1.3.0 «Агент и навигация», проверки в настоящем Chrome (headless, CDP): «Скопировать правки» и resolution на карточке
// и в театр-плеере, фильтры и меню сцен, Shift+1 / ⌘0, правка реплики и названия сцены двойным кликом, ⌘Z / ⌘⇧Z
// с кнопками, мягкое закрытие плеера, 390 px. Нужны Chrome, ffmpeg и собранный dist/index.html (npm run build);
// иначе тесты пропускаются. Сервер и Chrome временные, на пустой папке данных.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  FFMPEG_REAL,
  findChrome,
  makeSampleVideos,
  makeTmp,
  removeTmp,
  sleep,
  startChrome,
  startServer,
  type Browser,
  type Page,
  type TestServer,
} from './helpers';

const root = process.env.MB_ROOT || process.cwd();
const distHtml = path.join(root, 'dist', 'index.html');
const chrome = findChrome();
const skipReason = !chrome
  ? 'Chrome не найден'
  : !FFMPEG_REAL
    ? 'ffmpeg не найден'
    : !fs.existsSync(distHtml)
      ? 'нет dist/index.html (запустите npm run build)'
      : false;

let tmp = '';
let server: TestServer;
let browser: Browser;
let videos: string[] = [];
const boards: Record<string, string> = {};

async function waitFor(page: Page, expr: string, ms = 8000): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await page.evalJs<boolean>(`Boolean(${expr})`)) return;
    await sleep(80);
  }
  assert.fail(`не дождались: ${expr}`);
}

const pageErrors = new WeakMap<Page, string[]>();
async function openBoard(key: string, width: number, height: number, expectCards: number): Promise<Page> {
  const page = await browser.open(`${server.origin}/__mb/board?project=${encodeURIComponent(boards[key])}`, width, height);
  const errors: string[] = [];
  pageErrors.set(page, errors);
  await page.send('Runtime.enable');
  page.on('Runtime.exceptionThrown', (p) => errors.push(`exception: ${p.exceptionDetails?.exception?.description || p.exceptionDetails?.text}`));
  page.on('Runtime.consoleAPICalled', (p) => {
    if (p.type === 'error') errors.push(`console.error: ${(p.args || []).map((a: any) => a.value ?? a.description).join(' ')}`);
  });
  await waitFor(page, `document.querySelectorAll('.mb-shot-card').length >= ${expectCards}`);
  return page;
}
function finish(page: Page): void {
  const errors = pageErrors.get(page) || [];
  page.close();
  assert.deepEqual(errors, [], 'консоль должна быть чистой');
}

const press = async (page: Page, key: string, code: string, keyCode: number, opts: { shift?: boolean; meta?: boolean; ctrl?: boolean } = {}) => {
  await page.key('keyDown', key, code, { ...opts, keyCode });
  await page.key('keyUp', key, code, { ...opts, keyCode });
  await sleep(80);
};
const esc = (page: Page) => press(page, 'Escape', 'Escape', 27);

interface Box { x: number; y: number; left: number; top: number; right: number; bottom: number; w: number; h: number }
const box = (page: Page, sel: string) =>
  page.evalJs<Box | null>(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) return null; const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2, left: r.left, top: r.top, right: r.right, bottom: r.bottom, w: r.width, h: r.height }; })()`);

async function mouse(page: Page, type: 'mousePressed' | 'mouseReleased' | 'mouseMoved', x: number, y: number, clickCount = 1) {
  await page.send('Input.dispatchMouseEvent', {
    type,
    x,
    y,
    button: type === 'mouseMoved' ? 'none' : 'left',
    buttons: type === 'mousePressed' ? 1 : 0,
    clickCount: type === 'mouseMoved' ? 0 : clickCount,
  });
}
async function clickAt(page: Page, x: number, y: number) {
  await mouse(page, 'mouseMoved', x, y);
  await mouse(page, 'mousePressed', x, y);
  await mouse(page, 'mouseReleased', x, y);
  await sleep(90);
}
async function clickSel(page: Page, sel: string) {
  const b = await box(page, sel);
  assert.ok(b, `нет элемента ${sel}`);
  await clickAt(page, b.x, b.y);
}
// Настоящий двойной клик мышью: два click (detail 1 и 2) и dblclick
async function dblclickSel(page: Page, sel: string) {
  const b = await box(page, sel);
  assert.ok(b, `нет элемента ${sel}`);
  await mouse(page, 'mouseMoved', b.x, b.y);
  await mouse(page, 'mousePressed', b.x, b.y, 1);
  await mouse(page, 'mouseReleased', b.x, b.y, 1);
  await mouse(page, 'mousePressed', b.x, b.y, 2);
  await mouse(page, 'mouseReleased', b.x, b.y, 2);
  await sleep(120);
}
const typeText = (page: Page, text: string) => page.send('Input.insertText', { text });
// Камера на ряд сцены через меню «Сцены» (ряд может быть за краем экрана)
async function focusRow(page: Page, sceneId: string) {
  await page.evalJs(`document.querySelector('.mb-float-topright .mb-scenes-btn').click()`);
  await waitFor(page, `document.querySelector('.mb-scenes-menu [data-scene-id="${sceneId}"]')`);
  await page.evalJs(`document.querySelector('.mb-scenes-menu [data-scene-id="${sceneId}"]').click()`);
  await sleep(250);
}

const cardSel = (id: string) => `.mb-shot-card[data-shot-id="${id}"]`;
const visibleCards = (page: Page) => page.evalJs<string[]>(`[...document.querySelectorAll('.mb-shot-card')].map((c) => c.dataset.shotId)`);
const worldScale = (page: Page) =>
  page.evalJs<number>(`Number((/scale\\(([\\d.]+)\\)/.exec(document.querySelector('.mb-world').style.transform) || [])[1])`);
const toastText = (page: Page) => page.evalJs<string>(`document.querySelector('.mb-toast')?.textContent || ''`);

async function boardState(key: string): Promise<any> {
  const r = await fetch(`${server.origin}/__mb/api/state?project=${encodeURIComponent(boards[key])}`);
  return r.json();
}
const rpcOn = (key: string, action: string, args: Record<string, unknown> = {}) => server.rpc(action, { projectDir: boards[key], ...args });

async function openMenu(page: Page, btnClass: string, menuClass: string) {
  await page.evalJs(`document.querySelector('.mb-float-topright .${btnClass}').click()`);
  await waitFor(page, `document.querySelector('.${menuClass}')`);
}

async function make(key: string, shots: any[]) {
  const dir = path.join(tmp, `board-${key}`);
  fs.mkdirSync(dir, { recursive: true });
  const r = await server.rpc('create_or_open_storyboard', { title: `Доска ${key}`, slug: key, projectDir: dir, aspect: '16:9', fps: 24 });
  assert.equal(r.status, 200);
  const up = await server.rpc('upsert_shots', { projectDir: dir, shots });
  assert.equal(up.status, 200, JSON.stringify(up.body).slice(0, 200));
  boards[key] = dir;
}

// 3 сцены: S01 (3 шота), S02 (2), S03 (1)
const baseShots = () => [
  { id: 'S01-01', sceneId: 'S01', sceneTitle: 'Крючок', startSec: 0, endSec: 2, videoPath: videos[0], voiceLine: 'Раз', status: 'changes_requested' },
  { id: 'S01-02', sceneId: 'S01', startSec: 2, endSec: 4, videoPath: videos[1], voiceLine: 'Два', status: 'approved' },
  { id: 'S01-03', sceneId: 'S01', startSec: 4, endSec: 6, videoPath: videos[2], voiceLine: 'Три', status: 'changes_requested' },
  { id: 'S02-01', sceneId: 'S02', sceneTitle: 'Середина', startSec: 6, endSec: 8, videoPath: videos[3], voiceLine: 'Четыре' },
  { id: 'S02-02', sceneId: 'S02', startSec: 8, endSec: 10, voiceLine: '', status: 'approved' },
  { id: 'S03-01', sceneId: 'S03', sceneTitle: 'Финал', startSec: 10, endSec: 12, voiceLine: 'Конец', status: 'approved' },
];

test.before(async () => {
  if (skipReason) return;
  tmp = makeTmp('mb-v130-browser-');
  server = await startServer(path.join(tmp, 'data'), { MOTION_BOARD_HTML: distHtml });
  browser = await startChrome(path.join(tmp, 'chrome-profile'));
  videos = makeSampleVideos(path.join(tmp, 'videos'), 4);
  for (const key of ['copy', 'filter', 'nav', 'edit', 'undo', 'narrow']) await make(key, baseShots());
});

test.after(async () => {
  browser?.stop();
  await server?.stop();
  if (tmp) removeTmp(tmp);
});

// ============================== 5. копирование правок + resolution ==============================

test('«Скопировать правки»: кнопка в доке не сдвигает инструменты 0/1/2, в буфере Markdown с #N и projectDir, тост «Скопировано правок: N»', { skip: skipReason }, async () => {
  await rpcOn('copy', 'add_comment', { shotId: 'S01-01', kind: 'pin', xPct: 30, yPct: 40, pinSpace: 'frame', timecodeSec: 0.5, comment: 'Титр ниже' });
  await rpcOn('copy', 'add_comment', { shotId: 'S02-01', kind: 'note', comment: 'Звук тише' });
  const page = await openBoard('copy', 1440, 900, 6);
  const dock = await page.evalJs<any>(`(() => ({
    tools: [...document.querySelectorAll('.mb-dock-tool')].map((b) => b.title.slice(0, 5)),
    copyIsTool: document.querySelector('.mb-dock-copy-btn').classList.contains('mb-dock-tool'),
    undoIsTool: [...document.querySelectorAll('.mb-dock-undo-btn')].some((b) => b.classList.contains('mb-dock-tool')),
  }))()`);
  assert.deepEqual(dock.tools, ['Выбор', 'Перем', 'Поста']);
  assert.equal(dock.copyIsTool, false);
  assert.equal(dock.undoIsTool, false);

  await page.evalJs(`(() => { window.__copied = null; navigator.clipboard.writeText = async (t) => { window.__copied = t; }; })()`);
  await clickSel(page, '.mb-dock-copy-btn');
  await waitFor(page, `window.__copied`);
  const text = await page.evalJs<string>(`window.__copied`);
  assert.match(text, /«Доска copy»/);
  assert.ok(text.includes(`projectDir: ${boards.copy}`), 'в тексте projectDir доски');
  assert.match(text, /#1 · S01-01 \(S01\)[^\n]*стоп-кадр @ 00:00\.5[^\n]*пин \(30%, 40% кадра\)/);
  assert.match(text, /#2 · S02-01/);
  assert.match(text, /`changes_requested` \(без комментариев\):\n- `S01-03`/);
  await waitFor(page, `document.querySelector('.mb-toast')`);
  assert.equal(await toastText(page), 'Скопировано правок: 3');
  finish(page);
});

test('resolution: зелёная пометка «✓ …» на решённом чипе карточки и в театр-плеере (без зачёркивания), блок «Что исправлено» в поповере', { skip: skipReason }, async () => {
  const page = await openBoard('copy', 1440, 900, 6);
  const r = await server.mcp('resolve_comments', { projectDir: boards.copy, commentNumbers: [1], resolutions: { '1': 'Поднял титр на 40px' } });
  assert.ok(r.ok, r.error);
  const note = `${cardSel('S01-01')} .mb-comment-row-chip.resolved .mb-resolution-note`;
  await waitFor(page, `document.querySelector('${note}')`); // пришло по SSE
  assert.equal(await page.evalJs<string>(`document.querySelector('${note}').textContent`), '✓ Поднял титр на 40px');
  const deco = await page.evalJs<any>(`(() => { const n = document.querySelector('${note}'); return { display: getComputedStyle(n).display, color: getComputedStyle(n).color }; })()`);
  assert.equal(deco.display, 'inline-block', 'inline-block: зачёркивание чипа на пометку не переходит');
  assert.equal(await page.evalJs<number>(`document.querySelectorAll('${cardSel('S02-01')} .mb-resolution-note').length`), 0, 'открытый комментарий без пометки');

  await clickSel(page, `${cardSel('S01-01')} .mb-expand-btn`);
  await waitFor(page, `document.querySelector('.mb-lightbox .mb-comment-row-chip.resolved .mb-resolution-note')`);
  assert.equal(await page.evalJs<string>(`document.querySelector('.mb-lightbox .mb-resolution-note').textContent`), '✓ Поднял титр на 40px');
  await clickSel(page, '.mb-lightbox .mb-comment-row-chip.resolved');
  await waitFor(page, `document.querySelector('.mb-lightbox .mb-pin-popover .mb-resolution-block')`);
  const block = await page.evalJs<string>(`document.querySelector('.mb-lightbox .mb-resolution-block').textContent`);
  assert.match(block, /Что исправлено/);
  assert.match(block, /Поднял титр на 40px/);
  await esc(page); // поповер
  await waitFor(page, `!document.querySelector('.mb-lightbox .mb-pin-popover')`);
  await esc(page); // плеер
  await waitFor(page, `!document.querySelector('.mb-lightbox')`);
  finish(page);
});

// ============================== 6. фильтры и сцены ==============================

test('фильтры: живые счётчики, «Правки» прячет остальные шоты и пустые сцены, «N / M» в шапке, Play Scene по видимым; пустой результат — «Сбросить фильтр»; Esc закрывает меню', { skip: skipReason }, async () => {
  const page = await openBoard('filter', 1440, 900, 6);
  assert.equal(await page.evalJs<number>(`document.querySelectorAll('.mb-float-topleft .mb-pill-btn').length`), 4, 'индексы верхней левой панели не тронуты');
  await openMenu(page, 'mb-filter-btn', 'mb-filter-menu');
  const rows = await page.evalJs<string[]>(`[...document.querySelectorAll('.mb-filter-menu .mb-dropdown-row')].map((r) => r.textContent.replace(/\\s+/g, ' ').trim())`);
  assert.deepEqual(rows, ['Все6', 'Правки2', 'С пинами0', 'Не одобрено3']);
  await esc(page);
  await waitFor(page, `!document.querySelector('.mb-filter-menu')`);

  await openMenu(page, 'mb-filter-btn', 'mb-filter-menu');
  await page.evalJs(`document.querySelector('.mb-filter-menu [data-filter="changes"]').click()`);
  await waitFor(page, `document.querySelectorAll('.mb-shot-card').length === 2`);
  assert.deepEqual(await visibleCards(page), ['S01-01', 'S01-03']);
  assert.deepEqual(await page.evalJs<string[]>(`[...document.querySelectorAll('.mb-scene-row')].map((r) => r.dataset.sceneId)`), ['S01'], 'пустые сцены скрыты');
  assert.match(await page.evalJs<string>(`document.querySelector('.mb-scene-filtered').textContent`), /^2 \/ 3 шота$/);
  const btn = await page.evalJs<any>(`(() => { const b = document.querySelector('.mb-filter-btn'); return { on: b.classList.contains('filter-on'), text: b.textContent }; })()`);
  assert.equal(btn.on, true, 'кнопка фильтра подсвечена');
  assert.match(btn.text, /Правки\s*2/);

  // Play Scene проигрывает только видимые шоты
  await clickSel(page, '.mb-scene-row[data-scene-id="S01"] .mb-play-scene-btn');
  await waitFor(page, `document.querySelector('.mb-play-scene-btn.is-playing')`);
  assert.match(await page.evalJs<string>(`document.querySelector('.mb-play-scene-btn.is-playing').textContent`), /1\/2/);
  await clickSel(page, '.mb-play-scene-btn.is-playing');
  await waitFor(page, `!document.querySelector('.mb-play-scene-btn.is-playing')`);

  // «С пинами»: совпадений нет — карточка пустого фильтра, а не «Раскадровка пока пуста»
  await openMenu(page, 'mb-filter-btn', 'mb-filter-menu');
  await page.evalJs(`document.querySelector('.mb-filter-menu [data-filter="pins"]').click()`);
  await waitFor(page, `document.querySelector('.mb-empty-filter-card')`);
  const empty = await page.evalJs<string>(`document.querySelector('.mb-empty-filter-card').textContent`);
  assert.match(empty, /По фильтру «С пинами» шотов нет/);
  assert.ok(!/Раскадровка пока пуста/.test(await page.evalJs<string>(`document.body.textContent`)));
  await clickSel(page, '.mb-empty-filter-card .mb-btn.primary');
  await waitFor(page, `document.querySelectorAll('.mb-shot-card').length === 6`);
  assert.equal(await page.evalJs<boolean>(`document.querySelector('.mb-filter-btn').classList.contains('filter-on')`), false);
  // фильтр — только вид: доска на диске не менялась, истории ⌘Z не прибавилось
  const st = await boardState('filter');
  assert.equal(st.undoLabel, 'обновление шотов (6)');
  finish(page);
});

test('фильтр + театр-плеер: смена статуса в плеере не закрывает его и не ломает листание; ⌘Z, убравший открытый шот, мягко закрывает плеер', { skip: skipReason }, async () => {
  const page = await openBoard('filter', 1440, 900, 6);
  await openMenu(page, 'mb-filter-btn', 'mb-filter-menu');
  await page.evalJs(`document.querySelector('.mb-filter-menu [data-filter="changes"]').click()`);
  await waitFor(page, `document.querySelectorAll('.mb-shot-card').length === 2`);
  await clickSel(page, `${cardSel('S01-01')} .mb-expand-btn`);
  await waitFor(page, `document.querySelector('.mb-lightbox')`);
  assert.equal((await page.evalJs<string>(`document.querySelector('.mb-lb-counter').textContent`)).replace(/\s+/g, ' '), '1 / 2');
  // «Одобрено» в плеере: шот больше не подходит под «Правки», но плеер остаётся на нём
  await clickSel(page, '.mb-lightbox .mb-status-btn');
  await waitFor(page, `document.querySelector('.mb-lightbox .mb-status-btn.active-approved')`);
  await sleep(400);
  assert.equal(await page.evalJs<string>(`document.querySelector('.mb-lightbox .mb-shot-id').textContent`), 'S01-01');
  assert.equal((await boardState('filter')).manifest.shots.find((s: any) => s.id === 'S01-01').status, 'approved');
  await clickSel(page, '.mb-lightbox button[title="Следующий шот"]');
  await waitFor(page, `document.querySelector('.mb-lightbox .mb-shot-id').textContent === 'S01-03'`);
  // ушли с одобренного шота — он скрылся фильтром, счётчик пересчитан
  assert.equal((await page.evalJs<string>(`document.querySelector('.mb-lb-counter').textContent`)).replace(/\s+/g, ' '), '1 / 1');
  await esc(page);
  await waitFor(page, `!document.querySelector('.mb-lightbox')`);
  assert.deepEqual(await visibleCards(page), ['S01-03']);
  await rpcOn('filter', 'set_shot_status', { shotId: 'S01-01', status: 'changes_requested' });

  // ⌘Z убирает шот, открытый в плеере (отмена его добавления)
  await rpcOn('filter', 'upsert_shots', { createOnly: true, shots: [{ id: 'S01-09', sceneId: 'S01', startSec: 12, endSec: 13, voiceLine: 'Новый', status: 'changes_requested' }] });
  await waitFor(page, `document.querySelector('${cardSel('S01-09')}')`);
  await waitFor(page, `!document.querySelector('.mb-dock-undo-btn[data-action="undo"]').disabled`);
  await page.evalJs(`document.querySelector('${cardSel('S01-09')} .mb-expand-btn').click()`); // карточка может быть за краем экрана
  await waitFor(page, `document.querySelector('.mb-lightbox .mb-shot-id')?.textContent === 'S01-09'`);
  await press(page, 'z', 'KeyZ', 90, { meta: true });
  await waitFor(page, `!document.querySelector('.mb-lightbox')`);
  await waitFor(page, `!document.querySelector('${cardSel('S01-09')}')`);
  assert.ok((await boardState('filter')).manifest.shots.every((s: any) => s.id !== 'S01-09'));
  assert.ok((await page.evalJs<number>(`document.querySelectorAll('video').length`)) <= 1);
  finish(page);
});

test('меню «Сцены»: все сцены с ID, названием, числом шотов и индикаторами; клик наводит камеру на ряд; скрытая фильтром сцена сбрасывает фильтр', { skip: skipReason }, async () => {
  await rpcOn('nav', 'add_comment', { shotId: 'S02-01', kind: 'note', comment: 'правка', markChangesRequested: false });
  const page = await openBoard('nav', 1440, 900, 6);
  await openMenu(page, 'mb-scenes-btn', 'mb-scenes-menu');
  const rows = await page.evalJs<string[]>(`[...document.querySelectorAll('.mb-scenes-menu .mb-scene-jump')].map((r) => r.textContent.replace(/\\s+/g, ' ').trim())`);
  assert.deepEqual(rows, ['S01Крючок↺ 23 шота', 'S02Середина● 12 шота', 'S03Финал1 шот']);

  const rowCenter = async (id: string) => {
    const r = await box(page, `.mb-scene-row[data-scene-id="${id}"]`);
    const vp = await box(page, '.mb-viewport');
    return { r: r!, vp: vp! };
  };
  await page.evalJs(`document.querySelector('.mb-scenes-menu [data-scene-id="S03"]').click()`);
  await waitFor(page, `!document.querySelector('.mb-scenes-menu')`);
  await sleep(200);
  const { r, vp } = await rowCenter('S03');
  assert.ok(r.left >= vp.left - 1 && r.right <= vp.right + 1 && r.top >= vp.top && r.bottom <= vp.bottom, `ряд S03 в кадре: ${JSON.stringify(r)}`);
  assert.ok(Math.abs(r.x - vp.x) < 80, 'ряд по центру экрана');

  // фильтр «Правки»: S03 полностью скрыта — в меню приглушена, клик сбрасывает фильтр и показывает ряд
  await openMenu(page, 'mb-filter-btn', 'mb-filter-menu');
  await page.evalJs(`document.querySelector('.mb-filter-menu [data-filter="changes"]').click()`);
  await waitFor(page, `!document.querySelector('.mb-scene-row[data-scene-id="S03"]')`);
  await openMenu(page, 'mb-scenes-btn', 'mb-scenes-menu');
  assert.equal(await page.evalJs<boolean>(`document.querySelector('.mb-scenes-menu [data-scene-id="S03"]').classList.contains('dim')`), true);
  assert.match(await page.evalJs<string>(`document.querySelector('.mb-scenes-menu [data-scene-id="S01"]').textContent`), /2\/3/);
  await page.evalJs(`document.querySelector('.mb-scenes-menu [data-scene-id="S03"]').click()`);
  await waitFor(page, `document.querySelector('.mb-scene-row[data-scene-id="S03"]')`);
  assert.match(await toastText(page), /Фильтр сброшен/);
  await sleep(250);
  const after = await rowCenter('S03');
  assert.ok(after.r.top >= after.vp.top && after.r.bottom <= after.vp.bottom, 'ряд S03 в кадре после сброса фильтра');
  finish(page);
});

// ============================== 7. Shift+1 / ⌘0 и правка на месте ==============================

test('Shift+1 — вписать всё (как кнопка), ⌘0 — масштаб 100%; подсказки в меню масштаба', { skip: skipReason }, async () => {
  const page = await openBoard('nav', 1440, 900, 6);
  await press(page, '0', 'Digit0', 48, { meta: true });
  await sleep(200);
  assert.ok(Math.abs((await worldScale(page)) - 1) < 0.002, `⌘0 → 100%: ${await worldScale(page)}`);
  await page.evalJs(`document.querySelector('.mb-pill-btn[title^="Вписать все сцены"]').click()`);
  await sleep(200);
  const fit = await worldScale(page);
  await press(page, '0', 'Digit0', 48, { ctrl: true });
  await sleep(200);
  assert.ok(Math.abs((await worldScale(page)) - 1) < 0.002, 'Ctrl+0 → 100%');
  await press(page, '!', 'Digit1', 49, { shift: true });
  await sleep(200);
  assert.ok(Math.abs((await worldScale(page)) - fit) < 0.002, `Shift+1 = «вписать всё»: ${await worldScale(page)} vs ${fit}`);
  await press(page, '0', 'Digit0', 48, { meta: true });
  await press(page, '1', 'Digit1', 49, { meta: true });
  await sleep(200);
  assert.ok(Math.abs((await worldScale(page)) - fit) < 0.002, '⌘1 остаётся запасным');
  finish(page);
});

test('двойной клик по реплике (карточка и плеер): правка на месте, ⌘Enter / уход фокуса сохраняют, Esc отменяет; название сцены — двойным кликом, камера не дёргается', { skip: skipReason }, async () => {
  const page = await openBoard('edit', 1440, 900, 6);
  // карточка: ⌘Enter сохраняет
  await focusRow(page, 'S01');
  await dblclickSel(page, `${cardSel('S01-02')} .mb-voice-line`);
  await waitFor(page, `document.activeElement && document.activeElement.classList.contains('mb-voice-edit')`);
  await press(page, 'a', 'KeyA', 65, { meta: true });
  await typeText(page, 'Два, исправлено');
  await press(page, 'Enter', 'Enter', 13, { meta: true });
  await waitFor(page, `!document.querySelector('.mb-voice-edit')`);
  assert.equal(await page.evalJs<string>(`document.querySelector('${cardSel('S01-02')} .mb-voice-line').textContent`), '«Два, исправлено»');
  await sleep(200);
  assert.equal((await boardState('edit')).manifest.shots.find((s: any) => s.id === 'S01-02').voiceLine, 'Два, исправлено');

  // пустая реплика: поле с подсказкой «Добавить реплику…»; Esc отменяет без сохранения; V/H/C/пробел в поле не перехватываются
  await focusRow(page, 'S02');
  await dblclickSel(page, `${cardSel('S02-02')} .mb-voice-line`);
  await waitFor(page, `document.activeElement && document.activeElement.classList.contains('mb-voice-edit')`);
  assert.equal(await page.evalJs<string>(`document.activeElement.placeholder`), 'Добавить реплику…');
  await typeText(page, 'черновик');
  await press(page, 'h', 'KeyH', 72);
  await esc(page);
  await waitFor(page, `!document.querySelector('.mb-voice-edit')`);
  assert.equal(await page.evalJs<boolean>(`document.querySelector('.mb-viewport').classList.contains('hand-mode')`), false);
  await sleep(150);
  assert.equal((await boardState('edit')).manifest.shots.find((s: any) => s.id === 'S02-02').voiceLine, '');

  // название сцены: двойной клик не двигает камеру, Enter сохраняет (rename_scene, sceneTitle у шотов)
  const tf = () => page.evalJs<string>(`document.querySelector('.mb-world').style.transform`);
  const before = await tf();
  await dblclickSel(page, '.mb-scene-row[data-scene-id="S02"] .mb-scene-name');
  await waitFor(page, `document.activeElement && document.activeElement.classList.contains('mb-scene-name-edit')`);
  await sleep(400); // дольше задержки одиночного клика
  assert.equal(await tf(), before, 'камера не сфокусировалась между кликами');
  await press(page, 'a', 'KeyA', 65, { meta: true });
  await typeText(page, 'Середина ролика');
  await press(page, 'Enter', 'Enter', 13);
  await waitFor(page, `!document.querySelector('.mb-scene-name-edit')`);
  assert.equal(await page.evalJs<string>(`document.querySelector('.mb-scene-row[data-scene-id="S02"] .mb-scene-name').textContent`), 'Середина ролика');
  await sleep(200);
  const st = (await boardState('edit')).manifest;
  assert.equal(st.scenes.find((s: any) => s.id === 'S02').title, 'Середина ролика');
  assert.ok(st.shots.filter((s: any) => s.sceneId === 'S02').every((s: any) => s.sceneTitle === 'Середина ролика'));
  // одиночный клик по названию по-прежнему наводит камеру (с небольшой задержкой)
  await press(page, '0', 'Digit0', 48, { meta: true });
  await sleep(150);
  const zoomed = await tf();
  await clickSel(page, '.mb-scene-row[data-scene-id="S03"] .mb-scene-name');
  await waitFor(page, `document.querySelector('.mb-world').style.transform !== ${JSON.stringify(zoomed)}`, 2000);

  // театр-плеер: двойной клик по реплике, уход фокуса сохраняет; Esc сначала закрывает поле, потом плеер
  await focusRow(page, 'S01');
  await clickSel(page, `${cardSel('S01-01')} .mb-expand-btn`);
  await waitFor(page, `document.querySelector('.mb-lightbox')`);
  await dblclickSel(page, '.mb-lightbox .mb-voice-line');
  await waitFor(page, `document.activeElement && document.activeElement.classList.contains('mb-voice-edit')`);
  await typeText(page, ' (плеер)');
  await press(page, ' ', 'Space', 32); // пробел в поле — текст, а не Play
  await esc(page);
  await waitFor(page, `!document.querySelector('.mb-lightbox .mb-voice-edit')`);
  assert.ok(await page.evalJs<boolean>(`Boolean(document.querySelector('.mb-lightbox'))`), 'первый Esc закрыл только поле');
  await dblclickSel(page, '.mb-lightbox .mb-voice-line');
  await waitFor(page, `document.activeElement && document.activeElement.classList.contains('mb-voice-edit')`);
  await press(page, 'End', 'End', 35);
  await typeText(page, ' — плеер');
  await clickSel(page, '.mb-lightbox .mb-lb-side-head span'); // уход фокуса
  await waitFor(page, `!document.querySelector('.mb-lightbox .mb-voice-edit')`);
  await waitFor(page, `document.querySelector('.mb-lightbox .mb-voice-line').textContent === '«Раз — плеер»'`);
  await sleep(200);
  assert.equal((await boardState('edit')).manifest.shots.find((s: any) => s.id === 'S01-01').voiceLine, 'Раз — плеер');
  await esc(page);
  await waitFor(page, `!document.querySelector('.mb-lightbox')`);
  finish(page);
});

// ============================== 8. ⌘Z / ⌘⇧Z ==============================

test('⌘Z / ⌘⇧Z и кнопки Undo/Redo: статус и реплика возвращаются, тосты «Отменено: …» / «Нечего повторять», disabled по стеку; в поле ввода ⌘Z — родной', { skip: skipReason }, async () => {
  const page = await openBoard('undo', 1440, 900, 6);
  const undoBtn = `.mb-dock-undo-btn[data-action="undo"]`;
  const redoBtn = `.mb-dock-undo-btn[data-action="redo"]`;
  const disabled = (sel: string) => page.evalJs<boolean>(`document.querySelector('${sel}').disabled`);
  assert.equal(await disabled(undoBtn), false, 'после upsert_shots есть что отменить');
  assert.equal(await disabled(redoBtn), true);

  // статус OK → ⌘Z
  await focusRow(page, 'S02');
  await clickSel(page, `${cardSel('S02-01')} .mb-status-btn`);
  await waitFor(page, `document.querySelector('${cardSel('S02-01')}').classList.contains('status-approved')`);
  await waitFor(page, `document.querySelector('${undoBtn}').title.includes('статус S02-01')`);
  await press(page, 'я', 'KeyZ', 90, { meta: true }); // русская раскладка
  await waitFor(page, `document.querySelector('${cardSel('S02-01')}').classList.contains('status-draft')`);
  assert.equal(await toastText(page), 'Отменено: статус S02-01');
  assert.equal(await disabled(redoBtn), false);
  // ⌘⇧Z повторяет
  await press(page, 'Z', 'KeyZ', 90, { meta: true, shift: true });
  await waitFor(page, `document.querySelector('${cardSel('S02-01')}').classList.contains('status-approved')`);
  assert.equal(await toastText(page), 'Повторено: статус S02-01');
  assert.equal(await disabled(redoBtn), true);
  await press(page, 'Z', 'KeyZ', 90, { meta: true, shift: true });
  await waitFor(page, `document.querySelector('.mb-toast')?.textContent === 'Нечего повторять'`);

  // кнопки дока: правка реплики → Undo → Redo
  await focusRow(page, 'S03');
  await dblclickSel(page, `${cardSel('S03-01')} .mb-voice-line`);
  await waitFor(page, `document.activeElement && document.activeElement.classList.contains('mb-voice-edit')`);
  await typeText(page, '!');
  // ⌘Z в поле ввода — родной undo текста, доска не отменяется
  await press(page, 'z', 'KeyZ', 90, { meta: true });
  await sleep(250);
  assert.ok(!/Отменено/.test(await toastText(page)), 'в поле ввода ⌘Z не трогает доску');
  assert.equal(await page.evalJs<boolean>(`document.querySelector('${cardSel('S02-01')}').classList.contains('status-approved')`), true);
  await page.evalJs(`document.activeElement.select()`);
  await typeText(page, 'Конец!');
  await press(page, 'Enter', 'Enter', 13, { meta: true });
  await waitFor(page, `document.querySelector('${cardSel('S03-01')} .mb-voice-line').textContent === '«Конец!»'`);
  await waitFor(page, `document.querySelector('${undoBtn}').title.includes('реплика S03-01')`);
  await clickSel(page, undoBtn);
  await waitFor(page, `document.querySelector('${cardSel('S03-01')} .mb-voice-line').textContent === '«Конец»'`);
  await clickSel(page, redoBtn);
  await waitFor(page, `document.querySelector('${cardSel('S03-01')} .mb-voice-line').textContent === '«Конец!»'`);

  // удаление шота с комментарием из карточки → ⌘Z возвращает и шот, и комментарий
  await rpcOn('undo', 'add_comment', { shotId: 'S02-02', kind: 'note', comment: 'вернётся' });
  await waitFor(page, `document.querySelector('${cardSel('S02-02')} .mb-comment-row-chip')`);
  await focusRow(page, 'S02');
  await page.evalJs(`document.querySelector('${cardSel('S02-02')} .mb-add-note-btn[title^="Убрать карточку"]').click()`);
  await waitFor(page, `[...document.querySelectorAll('${cardSel('S02-02')} .mb-add-note-btn')].some((b) => /Убрать/.test(b.textContent))`);
  await page.evalJs(`[...document.querySelectorAll('${cardSel('S02-02')} .mb-add-note-btn')].find((b) => /Убрать/.test(b.textContent)).click()`);
  await waitFor(page, `!document.querySelector('${cardSel('S02-02')}')`);
  await press(page, 'z', 'KeyZ', 90, { ctrl: true });
  await waitFor(page, `document.querySelector('${cardSel('S02-02')} .mb-comment-row-chip')`);
  assert.equal(await toastText(page), 'Отменено: удаление шота S02-02');
  finish(page);
});

// ============================== 390 px ==============================

test('390×844: верхние панели в две строки (≤ 94 px, тост не перекрыт), «Сцены»/«Фильтр» скрыты, 4 кнопки слева, док в экране', { skip: skipReason }, async () => {
  const wide = await openBoard('narrow', 1440, 900, 6);
  const wideBtns = await wide.evalJs<any>(`(() => ({
    left: document.querySelectorAll('.mb-float-topleft .mb-pill-btn').length,
    scenes: document.querySelector('.mb-scenes-btn').getBoundingClientRect().width,
    filter: document.querySelector('.mb-filter-btn').getBoundingClientRect().width,
    rb: document.querySelector('.mb-float-topright .mb-pill-bar').getBoundingClientRect().right,
  }))()`);
  assert.equal(wideBtns.left, 4);
  assert.ok(wideBtns.scenes > 40 && wideBtns.filter > 40, 'на 1440 кнопки видны');
  assert.ok(wideBtns.rb <= 1440);
  finish(wide);

  const page = await openBoard('narrow', 390, 844, 6);
  const m = await page.evalJs<any>(`(() => {
    const l = document.querySelector('.mb-float-topleft .mb-pill-bar').getBoundingClientRect();
    const r = document.querySelector('.mb-float-topright .mb-pill-bar').getBoundingClientRect();
    const dockBtns = [...document.querySelectorAll('.mb-dock button')].map((b) => b.getBoundingClientRect());
    return {
      left: document.querySelectorAll('.mb-float-topleft .mb-pill-btn').length,
      lb: l.bottom, rt: r.top, rb: r.bottom, rr: r.right,
      scenesW: document.querySelector('.mb-scenes-btn').getBoundingClientRect().width,
      filterW: document.querySelector('.mb-filter-btn').getBoundingClientRect().width,
      dockOut: dockBtns.filter((b) => b.left < 0 || b.right > innerWidth || b.bottom > innerHeight).length,
      dockCount: dockBtns.length,
      sw: document.documentElement.scrollWidth,
    };
  })()`);
  assert.equal(m.left, 4);
  assert.ok(m.lb <= m.rt, 'вторая строка под первой');
  assert.ok(m.rb <= 94, `верхние панели выше тоста (top 94px): ${m.rb}`);
  assert.ok(m.rr <= 390 && m.sw <= 390, JSON.stringify(m));
  assert.equal(m.scenesW, 0);
  assert.equal(m.filterW, 0);
  assert.equal(m.dockOut, 0, 'все кнопки дока в экране');
  assert.equal(m.dockCount, 7, 'V, H, C, Чат, Копировать, Undo, Redo');
  finish(page);
});
