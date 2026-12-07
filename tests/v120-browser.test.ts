// v1.2.0 «Режиссёрский просмотр», проверки в настоящем Chrome (headless, CDP): театр-плеер, один живой <video>,
// пины в плеере = пины на карточке, покадровая ←/→, drag-скраббер, скорость / Loop / Mute, Safe Area 9:16,
// изоляция колеса и пробела, 390 px. Нужны Chrome, ffmpeg и собранный dist/index.html (npm run build);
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
import { frameToStagePct, getFrameRect } from '../web/framePin';
import { FRAME_EPS } from '../web/player';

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
const boards: Record<string, string> = {};
const FPS = 24; // тестовое видео 24 к/с, у досок fps 24

async function waitFor(page: Page, expr: string, ms = 8000): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await page.evalJs<boolean>(`Boolean(${expr})`)) return;
    await sleep(80);
  }
  assert.fail(`не дождались: ${expr}`);
}

// Ошибки консоли и исключения страницы: в конце каждого теста их должно быть 0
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

const press = async (page: Page, key: string, code: string, keyCode: number, opts: { shift?: boolean; meta?: boolean } = {}) => {
  await page.key('keyDown', key, code, { ...opts, keyCode });
  await page.key('keyUp', key, code, { ...opts, keyCode });
  await sleep(70);
};
const KEYS = {
  right: ['ArrowRight', 'ArrowRight', 39],
  left: ['ArrowLeft', 'ArrowLeft', 37],
  esc: ['Escape', 'Escape', 27],
  space: [' ', 'Space', 32],
} as const;
const pressK = (page: Page, k: keyof typeof KEYS, opts: { shift?: boolean } = {}) => press(page, KEYS[k][0], KEYS[k][1], KEYS[k][2], opts);

interface Box { x: number; y: number; left: number; top: number; w: number; h: number }
const box = (page: Page, sel: string) =>
  page.evalJs<Box | null>(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) return null; const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2, left: r.left, top: r.top, w: r.width, h: r.height }; })()`);

async function mouse(page: Page, type: 'mousePressed' | 'mouseReleased' | 'mouseMoved', x: number, y: number, held = false) {
  await page.send('Input.dispatchMouseEvent', {
    type,
    x,
    y,
    button: type === 'mouseMoved' && !held ? 'none' : 'left',
    buttons: type === 'mousePressed' || held ? 1 : 0,
    clickCount: type === 'mouseMoved' ? 0 : 1,
  });
}
// Настоящий клик (CDP): даёт странице «жест пользователя», без него Chrome не включит звук у <video>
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

const lbVideo = `document.querySelector('.mb-lightbox video')`;
const vidProp = <T,>(page: Page, prop: string) => page.evalJs<T>(`${lbVideo}.${prop}`);
const cardSel = (id: string) => `.mb-shot-card[data-shot-id="${id}"]`;

async function openLightboxByButton(page: Page, shotId: string) {
  await clickSel(page, `${cardSel(shotId)} .mb-expand-btn`);
  await waitFor(page, `document.querySelector('.mb-lightbox')`);
  await waitFor(page, `${lbVideo} && ${lbVideo}.readyState >= 2`);
}

async function boardState(key: string): Promise<any> {
  const r = await fetch(`${server.origin}/__mb/api/state?project=${encodeURIComponent(boards[key])}`);
  return (await r.json()).manifest;
}

test.before(async () => {
  if (skipReason) return;
  tmp = makeTmp('mb-v120-browser-');
  server = await startServer(path.join(tmp, 'data'), { MOTION_BOARD_HTML: distHtml });
  browser = await startChrome(path.join(tmp, 'chrome-profile'));
  const videos = makeSampleVideos(path.join(tmp, 'videos'), 4); // 320×180 (16:9), 24 к/с, 2 с

  const make = async (key: string, aspect: '16:9' | '9:16', shots: any[]) => {
    const dir = path.join(tmp, `board-${key}`);
    fs.mkdirSync(dir, { recursive: true });
    const r = await server.rpc('create_or_open_storyboard', { title: key, slug: key, projectDir: dir, aspect, fps: FPS });
    assert.equal(r.status, 200);
    const up = await server.rpc('upsert_shots', { projectDir: dir, shots, aspect });
    assert.equal(up.status, 200, JSON.stringify(up.body).slice(0, 200));
    boards[key] = dir;
  };
  await make('wide', '16:9', [
    { id: 'S01-01', sceneId: 'S01', sceneTitle: 'Крючок', startSec: 0, endSec: 2, videoPath: videos[0], voiceLine: 'Раз' },
    // нарезки из общего MP4: 0.5…1.0 с
    { id: 'S01-02', sceneId: 'S01', startSec: 2, endSec: 2.5, videoPath: videos[1], clipStartSec: 0.5, clipEndSec: 1.0, voiceLine: 'Два' },
    { id: 'S01-03', sceneId: 'S01', startSec: 2.5, endSec: 3, videoPath: videos[2], clipStartSec: 0.5, clipEndSec: 1.0, voiceLine: 'Три' },
  ]);
  // 9:16 с горизонтальным исходником: карточка показывает кадр целиком с полями (contain)
  await make('tall', '9:16', [
    { id: 'T01-01', sceneId: 'T01', startSec: 10, endSec: 12, videoPath: videos[3], voiceLine: 'Вертикаль' },
    { id: 'T01-02', sceneId: 'T01', startSec: 12, endSec: 14, voiceLine: 'Черновик' },
  ]);
});

test.after(async () => {
  browser?.stop();
  await server?.stop();
  if (tmp) removeTmp(tmp);
});

// ============================== 1. Театр-плеер и один декодер ==============================

test('плеер: открывается кнопкой, F и двойным кликом по ID; живой <video> только один (в плеере); Esc, × и фон закрывают', { skip: skipReason }, async () => {
  const page = await openBoard('wide', 1440, 900, 3);
  const videosInDom = () => page.evalJs<number>(`document.querySelectorAll('video').length`);
  await waitFor(page, `document.querySelectorAll('img.mb-poster-only-img').length >= 3`);
  assert.equal(await videosInDom(), 0, 'в покое 0 <video>');

  await openLightboxByButton(page, 'S01-01');
  assert.equal(await videosInDom(), 1, 'один <video> на всё окно');
  assert.equal(await page.evalJs<number>(`document.querySelectorAll('.mb-lightbox video').length`), 1);
  assert.equal(await page.evalJs<number>(`document.querySelectorAll('.mb-shot-card video').length`), 0, 'карточки не держат декодер');
  assert.ok(await page.evalJs<boolean>(`Boolean(document.querySelector('${cardSel('S01-01')} img.mb-poster-only-img'))`), 'на карточке остаётся постер');
  assert.equal(await page.evalJs<string>(`getComputedStyle(document.querySelector('.mb-lightbox')).position`), 'fixed');
  assert.equal(await page.evalJs<string>(`getComputedStyle(document.querySelector('.mb-lightbox')).zIndex`), '95');

  await pressK(page, 'esc');
  await waitFor(page, `!document.querySelector('.mb-lightbox')`);
  assert.ok((await videosInDom()) <= 1, 'после закрытия не больше одного <video> (активная карточка)');

  // F открывает активную карточку (после закрытия ею стал S01-01); «Следующий шот» листает
  await press(page, 'а', 'KeyF', 70); // русская раскладка
  await waitFor(page, `document.querySelector('.mb-lightbox')`);
  assert.equal(await page.evalJs<string>(`document.querySelector('.mb-lightbox .mb-shot-id').textContent`), 'S01-01');
  await clickSel(page, '.mb-lightbox button[title="Следующий шот"]');
  await waitFor(page, `document.querySelector('.mb-lightbox .mb-shot-id').textContent === 'S01-02'`);
  assert.equal((await page.evalJs<string>(`document.querySelector('.mb-lb-counter').textContent`)).replace(/\s+/g, ' '), '2 / 3');
  assert.equal(await videosInDom(), 1);
  await clickSel(page, '.mb-lightbox .mb-lb-close');
  await waitFor(page, `!document.querySelector('.mb-lightbox')`);

  // двойной клик по ID шота; закрытие кликом по фону вокруг кадра
  await page.evalJs(`document.querySelector('${cardSel('S01-03')} .mb-shot-id').dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))`);
  await waitFor(page, `document.querySelector('.mb-lightbox .mb-shot-id')?.textContent === 'S01-03'`);
  const wrap = await box(page, '.mb-lb-stage-wrap');
  await clickAt(page, wrap!.left + 4, wrap!.top + 4);
  await waitFor(page, `!document.querySelector('.mb-lightbox')`);
  finish(page);
});

// ============================== 2. Покадровая перемотка ==============================

test('←/→ — ±1 кадр (1/fps), Shift — ±1 с, в границах клипа; в плеере и на активной карточке', { skip: skipReason }, async () => {
  const page = await openBoard('wide', 1440, 900, 3);
  await openLightboxByButton(page, 'S01-01');
  const t = () => vidProp<number>(page, 'currentTime');
  for (let i = 0; i < 3; i++) await pressK(page, 'right');
  await sleep(150);
  assert.ok(Math.abs((await t()) - (3 / FPS + FRAME_EPS)) < 0.002, `3 кадра: ${await t()}`);
  assert.equal(await vidProp<boolean>(page, 'paused'), true);
  await waitFor(page, `document.querySelector('.mb-lb-tc').textContent.includes('кадр 3/48')`);
  await pressK(page, 'left');
  await sleep(120);
  assert.ok(Math.abs((await t()) - (2 / FPS + FRAME_EPS)) < 0.002, `назад на кадр: ${await t()}`);
  await pressK(page, 'right', { shift: true });
  await sleep(120);
  assert.ok(Math.abs((await t()) - (2 / FPS + FRAME_EPS + 1)) < 0.002, `+1 с: ${await t()}`);
  await pressK(page, 'right', { shift: true });
  await pressK(page, 'right', { shift: true });
  await sleep(120);
  const dur = await vidProp<number>(page, 'duration');
  assert.ok((await t()) <= dur + 0.001, 'не дальше конца файла');
  // кнопки −1 / +1 кадр в панели
  await clickSel(page, '.mb-lightbox button[title^="−1 кадр"]');
  await sleep(120);
  assert.ok((await t()) < dur - 1 / FPS + 0.01);
  await pressK(page, 'esc');
  await waitFor(page, `!document.querySelector('.mb-lightbox')`);

  // карточка-нарезка 0.5…1.0: доиграла до clipEndSec, затем → упирается в последний кадр ДО 1.0, ← — на кадр назад
  await clickSel(page, `${cardSel('S01-02')} .mb-video-stage`);
  await waitFor(page, `document.querySelector('${cardSel('S01-02')} video')`);
  await waitFor(page, `!document.querySelector('${cardSel('S01-02')}').classList.contains('is-playing')`, 6000);
  const cardT = () => page.evalJs<number>(`document.querySelector('${cardSel('S01-02')} video').currentTime`);
  await pressK(page, 'right');
  await sleep(150);
  const last = 1.0 - 1 / FPS + FRAME_EPS;
  assert.ok(Math.abs((await cardT()) - last) < 0.002, `последний кадр нарезки: ${await cardT()}`);
  await pressK(page, 'left');
  await sleep(150);
  assert.ok(Math.abs((await cardT()) - (22 / FPS + FRAME_EPS)) < 0.002, `кадр назад: ${await cardT()}`);
  for (let i = 0; i < 20; i++) await page.key('keyDown', 'ArrowLeft', 'ArrowLeft', { keyCode: 37 });
  await sleep(250);
  assert.ok(Math.abs((await cardT()) - 0.5) < 0.002, `не раньше clipStartSec: ${await cardT()}`);
  assert.equal(await page.evalJs<boolean>(`document.querySelector('${cardSel('S01-02')} video').paused`), true);
  assert.ok(await page.evalJs<boolean>(`Boolean(document.querySelector('${cardSel('S01-02')} .mb-live-tc-pill.is-paused-frame'))`));
  finish(page);
});

// ============================== 3. Пины в плеере ==============================

test('пин в плеере: pinSpace frame + стоп-кадр, та же точка кадра на карточке 9:16 (кадр с полями); Esc слоями', { skip: skipReason }, async () => {
  const page = await openBoard('tall', 1440, 900, 2);
  // формат исходника на карточке известен (плашка «Исходник 16:9»)
  await waitFor(page, `document.querySelector('${cardSel('T01-01')} .mb-source-badge')`);
  await openLightboxByButton(page, 'T01-01');
  const stage = await box(page, '.mb-lb-stage');
  assert.ok(Math.abs(stage!.w / stage!.h - 16 / 9) < 0.02, 'сцена плеера в формате исходника');
  for (let i = 0; i < 5; i++) await pressK(page, 'right');
  await press(page, 'с', 'KeyC', 67); // режим пина (C), русская раскладка
  assert.ok(await page.evalJs<boolean>(`document.querySelector('.mb-lightbox button[title^="Поставить пин"]').classList.contains('active')`));
  await clickAt(page, stage!.left + 0.3 * stage!.w, stage!.top + 0.4 * stage!.h);
  await waitFor(page, `document.querySelector('.mb-lightbox .mb-pin-popover textarea')`);
  assert.match(await page.evalJs<string>(`document.querySelector('.mb-lightbox .mb-pin-popover').textContent`), /Привязан к стоп-кадру/);
  await page.send('Input.insertText', { text: 'Титр выше на 40px' });
  await press(page, 'Enter', 'Enter', 13);
  await waitFor(page, `!document.querySelector('.mb-lightbox .mb-pin-popover')`);

  const m = await boardState('tall');
  const c = m.comments.find((x: any) => x.comment === 'Титр выше на 40px');
  assert.ok(c, 'комментарий сохранён');
  assert.equal(c.kind, 'pin');
  assert.equal(c.pinSpace, 'frame');
  assert.ok(Math.abs(c.xPct - 30) < 0.6 && Math.abs(c.yPct - 40) < 0.6, `точка кадра ${c.xPct}/${c.yPct}`);
  assert.equal(c.clipOffsetSec, Number((5 / FPS + FRAME_EPS).toFixed(2)));
  assert.equal(c.timecodeSec, Number((10 + 5 / FPS + FRAME_EPS).toFixed(2)));

  // пин в плеере стоит под курсором
  const pinL = await page.evalJs<string>(`document.querySelector('.mb-lightbox .mb-pin-badge').style.left`);
  assert.ok(Math.abs(parseFloat(pinL) - 30) < 0.6, pinL);

  // Esc: сначала поповер пина, потом плеер
  await clickSel(page, '.mb-lightbox .mb-pin-badge');
  await waitFor(page, `document.querySelector('.mb-lightbox .mb-pin-popover')`);
  await pressK(page, 'esc');
  await waitFor(page, `!document.querySelector('.mb-lightbox .mb-pin-popover')`);
  assert.ok(await page.evalJs<boolean>(`Boolean(document.querySelector('.mb-lightbox'))`), 'плеер ещё открыт');
  await pressK(page, 'esc');
  await waitFor(page, `!document.querySelector('.mb-lightbox')`);
  await press(page, 'v', 'KeyV', 86);

  // на карточке 9:16 (кадр 16:9 по центру с полями) пин на той же точке кадра
  const card = { w: 270, h: 480 };
  const expected = frameToStagePct({ xPct: c.xPct, yPct: c.yPct }, getFrameRect(card, 16 / 9, 'contain'), card);
  const pos = await page.evalJs<{ l: number; t: number }>(`(() => { const s = document.querySelector('${cardSel('T01-01')} .mb-pin-badge').style; return { l: parseFloat(s.left), t: parseFloat(s.top) }; })()`);
  assert.ok(Math.abs(pos.l - expected.xPct) < 0.05 && Math.abs(pos.t - expected.yPct) < 0.05, `карточка ${JSON.stringify(pos)} ≠ ${JSON.stringify(expected)}`);
  finish(page);
});

// ============================== 4. Drag-скраббер ==============================

test('drag-скраббер в плеере и на карточке: кадр идёт за курсором, игравшее видео продолжает, отпускание не жмёт Play и не ставит пин', { skip: skipReason }, async () => {
  const page = await openBoard('wide', 1440, 900, 3);
  await openLightboxByButton(page, 'S01-01');
  const dur = await vidProp<number>(page, 'duration');
  const drag = async (sel: string, from: number, path: number[]) => {
    const b = await box(page, sel);
    assert.ok(b);
    await mouse(page, 'mouseMoved', b.left + from * b.w, b.y);
    await mouse(page, 'mousePressed', b.left + from * b.w, b.y);
    for (const r of path) {
      await mouse(page, 'mouseMoved', b.left + r * b.w, b.y, true);
      await sleep(40);
    }
    await mouse(page, 'mouseReleased', b.left + path[path.length - 1] * b.w, b.y);
    await sleep(250);
  };
  // на паузе: остаётся на кадре
  await drag('.mb-lb-scrub', 0.1, [0.3, 0.5, 0.8]);
  assert.equal(await vidProp<boolean>(page, 'paused'), true, 'после drag на паузе видео не запустилось');
  assert.ok(Math.abs((await vidProp<number>(page, 'currentTime')) - 0.8 * dur) < 0.06, `позиция ${await vidProp<number>(page, 'currentTime')}`);
  // играло: на время drag пауза, после — играет дальше с новой позиции
  await vidProp(page, 'currentTime = 0');
  await pressK(page, 'space');
  await waitFor(page, `!${lbVideo}.paused`);
  await drag('.mb-lb-scrub', 0.2, [0.4, 0.6]);
  assert.equal(await vidProp<boolean>(page, 'paused'), false, 'видео, игравшее до drag, играет после');
  assert.ok((await vidProp<number>(page, 'currentTime')) >= 0.6 * dur - 0.05);
  await pressK(page, 'space');
  await waitFor(page, `${lbVideo}.paused`);
  await pressK(page, 'esc');
  await waitFor(page, `!document.querySelector('.mb-lightbox')`);

  // карточка в режиме C: drag по полосе не ставит пин и не запускает Play
  await press(page, 'c', 'KeyC', 67);
  await drag(`${cardSel('S01-03')} .mb-scrubber-hit`, 0.2, [0.5, 0.7]);
  await waitFor(page, `document.querySelector('${cardSel('S01-03')} video') && document.querySelector('${cardSel('S01-03')} video').readyState >= 1`);
  await sleep(200);
  assert.equal(await page.evalJs<number>(`document.querySelectorAll('.mb-pin-popover').length`), 0, 'пин не поставлен');
  assert.equal(await page.evalJs<boolean>(`document.querySelector('${cardSel('S01-03')}').classList.contains('is-playing')`), false);
  const ct = await page.evalJs<number>(`document.querySelector('${cardSel('S01-03')} video').currentTime`);
  assert.ok(Math.abs(ct - (0.5 + 0.7 * 0.5)) < 0.05, `карточка-нарезка: ${ct}`);
  await press(page, 'v', 'KeyV', 86);
  finish(page);
});

// ============================== 5. Скорость, Mute, Loop ==============================

test('скорость [ ] / Mute M / Loop L в плеере; на 2× остановка точно до clipEndSec; Loop крутит нарезку; Play Scene с Loop идёт дальше', { skip: skipReason, timeout: 60000 }, async () => {
  const page = await openBoard('wide', 1440, 900, 3);
  await openLightboxByButton(page, 'S01-02');
  const rate = () => vidProp<number>(page, 'playbackRate');
  const activeSeg = () => page.evalJs<string>(`document.querySelector('.mb-lb-seg-btn.active').textContent`);
  await press(page, ']', 'BracketRight', 221);
  assert.equal(await rate(), 1.5);
  assert.equal(await activeSeg(), '1,5×');
  await press(page, 'ъ', 'BracketRight', 221); // русская раскладка
  assert.equal(await rate(), 2);
  for (let i = 0; i < 3; i++) await press(page, '[', 'BracketLeft', 219);
  assert.equal(await rate(), 0.5);
  await press(page, ']', 'BracketRight', 221);
  assert.equal(await rate(), 1);

  await press(page, 'ь', 'KeyM', 77);
  assert.equal(await vidProp<boolean>(page, 'muted'), true);
  assert.ok(await page.evalJs<boolean>(`document.querySelector('.mb-lightbox button[title="Звук (M)"]').classList.contains('active')`));
  await press(page, 'm', 'KeyM', 77);
  assert.equal(await vidProp<boolean>(page, 'muted'), false);

  // 2×: остановка на последнем кадре нарезки, не дальше clipEndSec
  await press(page, ']', 'BracketRight', 221);
  await press(page, ']', 'BracketRight', 221);
  assert.equal(await rate(), 2);
  await pressK(page, 'space');
  await waitFor(page, `!${lbVideo}.paused`);
  await waitFor(page, `${lbVideo}.paused`, 4000);
  const stopAt = await vidProp<number>(page, 'currentTime');
  assert.ok(stopAt < 1.0 && stopAt > 0.9, `остановка на 2×: ${stopAt}`);

  // Loop: нарезка 0.5…1.0 крутится по кругу и не выходит за границы
  await press(page, 'д', 'KeyL', 76);
  assert.ok(await page.evalJs<boolean>(`document.querySelector('.mb-lightbox button[title^="Повтор шота"]').classList.contains('active')`));
  await pressK(page, 'space');
  await waitFor(page, `!${lbVideo}.paused`);
  const samples: number[] = [];
  for (let i = 0; i < 14; i++) {
    samples.push(await vidProp<number>(page, 'currentTime'));
    await sleep(90);
  }
  assert.equal(await vidProp<boolean>(page, 'paused'), false, 'Loop: после clipEndSec играет дальше');
  assert.ok(samples.every((s) => s >= 0.49 && s < 1.0 + 0.04), `Loop вышел за нарезку: ${samples.join(', ')}`);
  await pressK(page, 'space');
  await press(page, '[', 'BracketLeft', 219);
  await press(page, '[', 'BracketLeft', 219);
  assert.equal(await rate(), 1);
  await pressK(page, 'esc');
  await waitFor(page, `!document.querySelector('.mb-lightbox')`);

  // карточка: одиночный шот с Loop крутится; бейдж скорости на карточке только при ≠ 1×
  await press(page, ']', 'BracketRight', 221); // активная карточка S01-02 → 1,5×
  await clickSel(page, `${cardSel('S01-02')} .mb-video-stage`);
  await waitFor(page, `document.querySelector('${cardSel('S01-02')}').classList.contains('is-playing')`);
  await waitFor(page, `document.querySelector('${cardSel('S01-02')} .mb-rate-badge')`);
  assert.equal(await page.evalJs<string>(`document.querySelector('${cardSel('S01-02')} .mb-rate-badge').textContent`), '1,5×');
  assert.equal(await page.evalJs<number>(`document.querySelector('${cardSel('S01-02')} video').playbackRate`), 1.5);
  await sleep(1200); // нарезка 0,5 с на 1,5× давно бы кончилась
  assert.ok(await page.evalJs<boolean>(`document.querySelector('${cardSel('S01-02')}').classList.contains('is-playing')`), 'Loop: шот всё ещё играет');
  await pressK(page, 'esc');
  await waitFor(page, `!document.querySelector('${cardSel('S01-02')}').classList.contains('is-playing')`);
  await press(page, '[', 'BracketLeft', 219);

  // Play Scene при включённом Loop: очередь не застревает на первом шоте
  await clickSel(page, '.mb-play-scene-btn');
  await waitFor(page, `document.querySelector('.mb-toast')?.textContent.includes('Loop не действует')`);
  await waitFor(page, `document.querySelector('${cardSel('S01-02')}').classList.contains('is-scene-active')`, 8000);
  await pressK(page, 'esc');
  await press(page, 'l', 'KeyL', 76); // Loop выключен
  finish(page);
});

// ============================== 6. Safe Area ==============================

test('Safe Area 9:16: кнопка после «+», оверлей под пинами, без RPC и записи в board.json; в плеере тоже', { skip: skipReason }, async () => {
  const page = await openBoard('tall', 1440, 900, 2);
  await page.send('Network.enable');
  const rpcCalls: string[] = [];
  page.on('Network.requestWillBeSent', (p) => {
    if (String(p.request?.url).includes('/__mb/api/rpc')) rpcCalls.push(String(p.request?.postData || ''));
  });
  const btns = await page.evalJs<string[]>(`[...document.querySelectorAll('.mb-float-topleft .mb-pill-btn')].map((b) => b.title)`);
  assert.match(btns[3], /^Добавить карточку/, 'индекс [3] — по-прежнему «+»');
  assert.match(btns[4], /^Safe Area/, 'Safe Area — после «+»');
  const boardFile = path.join(boards.tall, '.motion-board', 'board.json');
  const before = fs.readFileSync(boardFile, 'utf8');
  await sleep(700); // отложенное сохранение камеры после открытия
  rpcCalls.length = 0;

  await page.evalJs(`document.querySelectorAll('.mb-float-topleft .mb-pill-btn')[4].click()`);
  await waitFor(page, `document.querySelectorAll('.mb-shot-card .mb-safe-area').length === 2`);
  const z = await page.evalJs<any>(`(() => {
    const o = document.querySelector('${cardSel('T01-01')} .mb-safe-area');
    const pins = document.querySelector('${cardSel('T01-01')} .mb-pins-layer');
    return { o: Number(getComputedStyle(o).zIndex), pins: Number(getComputedStyle(pins).zIndex), pe: getComputedStyle(o).pointerEvents, inClip: Boolean(o.closest('.mb-video-clip')) };
  })()`);
  assert.ok(z.o < z.pins, `Safe Area (${z.o}) должна быть под пинами (${z.pins})`);
  assert.equal(z.pe, 'none');
  assert.equal(z.inClip, true);
  // клик сквозь оверлей попадает в сцену, пин над оверлеем кликабелен
  const hit = await page.evalJs<string>(`(() => { const r = document.querySelector('${cardSel('T01-01')} .mb-safe-zone').getBoundingClientRect(); const el = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2); return el.closest('.mb-safe-area') ? 'overlay' : el.closest('.mb-video-stage') ? 'stage' : el.className; })()`);
  assert.equal(hit, 'stage');
  if (await page.evalJs<boolean>(`Boolean(document.querySelector('${cardSel('T01-01')} .mb-pin-badge'))`)) {
    const onPin = await page.evalJs<boolean>(`(() => { const p = document.querySelector('${cardSel('T01-01')} .mb-pin-badge'); const r = p.getBoundingClientRect(); return document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2) === p; })()`);
    assert.equal(onPin, true, 'пин над Safe Area');
  }
  // в плеере: переключатель для 9:16-шота, оверлей виден и выключается там же
  await openLightboxByButton(page, 'T01-01');
  await waitFor(page, `document.querySelector('.mb-lightbox .mb-safe-area')`);
  await clickSel(page, '.mb-lightbox button[title^="Safe Area"]');
  await waitFor(page, `!document.querySelector('.mb-lightbox .mb-safe-area')`);
  await pressK(page, 'esc');
  await waitFor(page, `!document.querySelector('.mb-lightbox')`);
  await sleep(700);
  assert.deepEqual(rpcCalls, [], 'Safe Area не шлёт RPC');
  assert.equal(fs.readFileSync(boardFile, 'utf8'), before, 'board.json не изменился');
  finish(page);

  // 16:9-доска: кнопки нет, порядок верхней панели прежний
  const wide = await openBoard('wide', 1440, 900, 3);
  assert.equal(await wide.evalJs<number>(`document.querySelectorAll('.mb-float-topleft .mb-pill-btn').length`), 4);
  finish(wide);
});

// ============================== 7. Изоляция колеса и пробела ==============================

test('колесо, щипок и пробел поверх плеера не двигают холст: пробел — Play/Pause, а не «рука»', { skip: skipReason }, async () => {
  const page = await openBoard('wide', 1440, 900, 3);
  await openLightboxByButton(page, 'S01-01');
  const tf = () => page.evalJs<string>(`document.querySelector('.mb-world').style.transform`);
  const before = await tf();
  for (const modifiers of [0, 2, 4]) {
    await page.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: 700, y: 400, deltaX: 40, deltaY: 300, modifiers });
  }
  await sleep(250);
  assert.equal(await tf(), before, 'холст под плеером не сдвинулся');
  await pressK(page, 'space');
  await waitFor(page, `!${lbVideo}.paused`);
  assert.equal(await page.evalJs<boolean>(`document.querySelector('.mb-viewport').classList.contains('hand-mode')`), false);
  await pressK(page, 'space');
  await waitFor(page, `${lbVideo}.paused`);
  await pressK(page, 'esc');
  await waitFor(page, `!document.querySelector('.mb-lightbox')`);
  finish(page);
});

// ============================== 8. 390 px ==============================

test('390×844: верхние панели 9:16 в две строки (тост не перекрыт), плеер целиком в экране без горизонтальной прокрутки', { skip: skipReason }, async () => {
  const page = await openBoard('tall', 390, 844, 2);
  const bars = await page.evalJs<any>(`(() => {
    const l = document.querySelector('.mb-float-topleft .mb-pill-bar').getBoundingClientRect();
    const r = document.querySelector('.mb-float-topright .mb-pill-bar').getBoundingClientRect();
    return { lb: l.bottom, lr: l.right, rt: r.top, rb: r.bottom, sw: document.documentElement.scrollWidth };
  })()`);
  assert.ok(bars.lb <= bars.rt, 'вторая строка под первой');
  assert.ok(bars.rb <= 94, `верхние панели выше тоста (top 94px): ${bars.rb}`);
  assert.ok(bars.lr <= 390 && bars.sw <= 390);

  await openLightboxByButton(page, 'T01-01');
  const lb = await page.evalJs<any>(`(() => {
    // кнопки плеера (список комментариев в боковой панели прокручивается и в счёт не идёт)
    const out = [...document.querySelectorAll('.mb-lightbox button')].filter((b) => !b.closest('.mb-card-comments-list')).filter((b) => { const r = b.getBoundingClientRect(); return r.width > 0 && (r.left < 0 || r.right > innerWidth + 0.5 || r.top < 0 || r.bottom > innerHeight + 0.5); }).map((b) => b.title || b.textContent);
    const st = document.querySelector('.mb-lb-stage').getBoundingClientRect();
    const lbx = document.querySelector('.mb-lightbox');
    return { out, stageW: st.width, stageH: st.height, stageRight: st.right, sw: lbx.scrollWidth, cw: lbx.clientWidth };
  })()`);
  assert.deepEqual(lb.out, [], 'все кнопки плеера в экране');
  assert.ok(lb.stageW > 300 && lb.stageH > 150 && lb.stageRight <= 390, JSON.stringify(lb));
  assert.ok(lb.sw <= lb.cw, 'без горизонтальной прокрутки');
  await pressK(page, 'esc');
  await waitFor(page, `!document.querySelector('.mb-lightbox')`);
  finish(page);
});
