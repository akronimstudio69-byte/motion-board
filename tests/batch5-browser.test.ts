// Пачка 5, проверки в настоящем Chrome (headless, CDP): перенос рядов сцены (V1), постеры по мере появления на экране
// и не все сразу (V3), меню масштаба (как в Design Board). Нужны Chrome, ffmpeg и собранный dist/index.html
// (npm run build); иначе тесты пропускаются. Сервер и Chrome временные, на пустой папке данных.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  FFMPEG_REAL,
  findChrome,
  makeFfmpegWrapper,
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
import { CARD_GAP_X, cardWidthFor, sceneColumns, sceneStripWidth } from '../web/layout';
import { MAX_PARALLEL_POSTERS } from '../web/posterGate';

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

async function waitFor(page: Page, expr: string, ms = 10000): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await page.evalJs<boolean>(`Boolean(${expr})`)) return;
    await sleep(100);
  }
  assert.fail(`не дождались: ${expr}`);
}

async function makeBoard(key: string, aspect: '16:9' | '9:16', scenes: number[], videos?: string[]): Promise<void> {
  const dir = path.join(tmp, `board-${key}`);
  fs.mkdirSync(dir, { recursive: true });
  const r = await server.rpc('create_or_open_storyboard', { title: key, slug: key, projectDir: dir, aspect });
  assert.equal(r.status, 200);
  const shots: any[] = [];
  let n = 0;
  scenes.forEach((count, si) => {
    for (let i = 0; i < count; i++) {
      shots.push({
        id: `S${si + 1}-${String(i + 1).padStart(2, '0')}`,
        sceneId: `S${si + 1}`,
        sceneTitle: `Сцена ${si + 1}`,
        startSec: n * 2,
        endSec: n * 2 + 2,
        voiceLine: `Реплика ${si + 1}-${i + 1}`,
        ...(videos ? { videoPath: videos[n % videos.length] } : {}),
      });
      n++;
    }
  });
  const up = await server.rpc('upsert_shots', { projectDir: dir, shots, aspect });
  assert.equal(up.status, 200, JSON.stringify(up.body).slice(0, 200));
  boards[key] = dir;
}

async function openBoard(key: string, width: number, height: number, expectCards: number): Promise<Page> {
  const page = await browser.open(`${server.origin}/__mb/board?project=${encodeURIComponent(boards[key])}`, width, height);
  await waitFor(page, `document.querySelectorAll('.mb-shot-card').length >= ${expectCards}`);
  return page;
}

const clickFit = (page: Page) => page.evalJs(`document.querySelector('.mb-pill-btn[title^="Вписать"]').click()`);
const readout = (page: Page) => page.evalJs<string>(`document.querySelector('.mb-pill-btn[title="Масштаб холста"] span').textContent`);
const worldScale = (page: Page) =>
  page.evalJs<number>(`Number(/scale\\(([0-9.]+)\\)/.exec(document.querySelector('.mb-world').style.transform)?.[1])`);

test.before(async () => {
  if (skipReason) return;
  tmp = makeTmp('mb-b5-browser-');
  const wrapper = makeFfmpegWrapper(tmp, 250);
  server = await startServer(path.join(tmp, 'data'), {
    MOTION_BOARD_HTML: distHtml,
    MOTION_BOARD_FFMPEG: wrapper,
    FFLOG: path.join(tmp, 'ffmpeg.log'),
  });
  browser = await startChrome(path.join(tmp, 'chrome-profile'));
  await makeBoard('wide', '16:9', [25, 8, 3]);
  await makeBoard('tall', '9:16', [25, 8]);
  await makeBoard('huge', '16:9', [120]);
  const videos = makeSampleVideos(path.join(tmp, 'videos'), 60);
  await makeBoard('posters', '16:9', [10, 10, 10, 10, 10, 10], videos);
});

test.after(async () => {
  browser?.stop();
  await server?.stop();
  if (tmp) removeTmp(tmp);
});

// ============================== V1 ==============================

interface RowInfo {
  ids: string[];
  stripW: number;
  contentW: number; // от левого края первой до правого края последней карточки: ряд без ограничения растягивается на всю ширину холста
  rows: Array<{ top: number; ids: string[] }>;
  cardW: number;
  overlaps: number;
}

const stripsInfo = (page: Page) =>
  page.evalJs<RowInfo[]>(`[...document.querySelectorAll('.mb-shots-strip')].map((st) => {
    const cards = [...st.querySelectorAll('.mb-shot-card')];
    const rects = cards.map((c) => ({ id: c.querySelector('.mb-shot-id')?.textContent, l: c.offsetLeft, t: c.offsetTop, w: c.offsetWidth, h: c.offsetHeight }));
    const tops = [...new Set(rects.map((r) => r.t))].sort((a, b) => a - b);
    let overlaps = 0;
    for (let i = 0; i < rects.length; i++) for (let j = i + 1; j < rects.length; j++) {
      const a = rects[i], b = rects[j];
      if (a.l < b.l + b.w && b.l < a.l + a.w && a.t < b.t + b.h && b.t < a.t + a.h) overlaps++;
    }
    return { ids: rects.map((r) => r.id), stripW: st.offsetWidth, contentW: Math.max(...rects.map((r) => r.l + r.w)) - Math.min(...rects.map((r) => r.l)), rows: tops.map((t) => ({ top: t, ids: rects.filter((r) => r.t === t).map((r) => r.id) })), cardW: rects[0].w, overlaps };
  })`);

for (const [key, aspect] of [['wide', '16:9'], ['tall', '9:16']] as const) {
  test(`V1: ${aspect} — сцена из 25 шотов переносится на строки, карточки не меняются и не накладываются, порядок слева направо и сверху вниз`, { skip: skipReason }, async () => {
    const page = await openBoard(key, 1440, 900, 33);
    const strips = await stripsInfo(page);
    const big = strips[0];
    const cols = sceneColumns(25, aspect);
    assert.equal(big.ids.length, 25);
    assert.equal(big.stripW, sceneStripWidth(25, aspect));
    assert.equal(big.rows.length, Math.ceil(25 / cols), `строк: ${big.rows.map((r) => r.ids.length).join('+')}`);
    assert.ok(big.rows.every((r) => r.ids.length <= cols));
    assert.equal(big.cardW, cardWidthFor(aspect), 'ширина карточки прежняя');
    assert.equal(big.overlaps, 0, 'карточки не накладываются');
    // порядок: строка за строкой, как в списке шотов
    assert.deepEqual(big.rows.flatMap((r) => r.ids), big.ids);
    assert.ok(big.ids[0].endsWith('S1-01') || big.ids[0].includes('S1-01'));
    // малая сцена (8 шотов) остаётся одним рядом, ширина по содержимому
    const small = strips[1];
    assert.equal(small.rows.length, 1);
    assert.equal(small.contentW, 8 * cardWidthFor(aspect) + 7 * CARD_GAP_X);
    page.close();
  });
}

test('V1: «вписать всё» на сцене из 120 шотов: весь ряд виден, масштаб не упирается в старый предел 8%', { skip: skipReason }, async () => {
  const page = await openBoard('huge', 1440, 900, 120);
  const strips = await stripsInfo(page);
  assert.equal(strips.length, 1);
  assert.equal(strips[0].overlaps, 0);
  assert.ok(strips[0].rows.length > 1 && strips[0].rows.length <= 10, `строк: ${strips[0].rows.length}`);
  assert.ok(strips[0].stripW < 12000, `ширина ряда ${strips[0].stripW} (раньше ≈ 61 000 px)`);
  await clickFit(page);
  await sleep(300);
  const scale = await worldScale(page);
  assert.ok(scale > 0.1, `масштаб «вписать всё»: ${scale}`);
  const out = await page.evalJs<number>(`(() => {
    const vp = document.querySelector('.mb-viewport').getBoundingClientRect();
    return [...document.querySelectorAll('.mb-shot-card')].filter((c) => { const r = c.getBoundingClientRect(); return r.left < vp.left - 1 || r.right > vp.right + 1 || r.top < vp.top - 1 || r.bottom > vp.bottom + 1; }).length;
  })()`);
  assert.equal(out, 0, 'после «вписать всё» все 120 карточек внутри экрана');
  page.close();
});

test('V1: на 390 px (боковая панель) «вписать всё» тоже помещает сцену из 25 шотов', { skip: skipReason }, async () => {
  const page = await openBoard('wide', 390, 844, 33);
  await clickFit(page);
  await sleep(300);
  const out = await page.evalJs<number>(`(() => {
    const vp = document.querySelector('.mb-viewport').getBoundingClientRect();
    return [...document.querySelectorAll('.mb-shot-card')].filter((c) => { const r = c.getBoundingClientRect(); return r.left < vp.left - 1 || r.right > vp.right + 1 || r.top < vp.top - 1 || r.bottom > vp.bottom + 1; }).length;
  })()`);
  assert.equal(out, 0);
  page.close();
});

// ============================== V3 ==============================

test('V3: постеры грузятся по мере появления на экране и не больше ' + MAX_PARALLEL_POSTERS + ' одновременно; кнопки отвечают', { skip: skipReason, timeout: 120000 }, async () => {
  const page = await browser.open('about:blank', 1440, 900);
  await page.send('Network.enable');
  const inflight = new Set<string>();
  let maxInflight = 0;
  const started: string[] = [];
  page.on('Network.requestWillBeSent', (p) => {
    if (String(p.request?.url).includes('/__mb/auto-poster')) {
      inflight.add(p.requestId);
      started.push(p.requestId);
      maxInflight = Math.max(maxInflight, inflight.size);
    }
  });
  const done = (p: any) => inflight.delete(p.requestId);
  page.on('Network.loadingFinished', done);
  page.on('Network.loadingFailed', done);
  await page.send('Page.navigate', { url: `${server.origin}/__mb/board?project=${encodeURIComponent(boards.posters)}` });
  await waitFor(page, `document.querySelectorAll('.mb-shot-card').length >= 60`);

  // 1. при открытии (масштаб 72%) запрашиваются только кадры рядом с экраном, а не все 60
  await sleep(1500);
  const visible1 = await page.evalJs<number>(`(() => {
    const vp = document.querySelector('.mb-viewport').getBoundingClientRect();
    return [...document.querySelectorAll('.mb-shot-card')].filter((c) => { const r = c.getBoundingClientRect(); return r.bottom > vp.top && r.top < vp.bottom && r.right > vp.left && r.left < vp.right; }).length;
  })()`);
  assert.ok(started.length < 60, `запрошено ${started.length} из 60`);
  assert.ok(started.length <= visible1 + 15, `запрошено ${started.length}, на экране ${visible1}`);

  // 2. «вписать всё»: все 60 в области видимости, но грузятся по очереди, и страница отвечает
  await clickFit(page);
  const lat: number[] = [];
  const stateUrl = `${server.origin}/__mb/api/state?project=${encodeURIComponent(boards.posters)}`;
  const t1 = Date.now();
  let loaded = 0;
  while (Date.now() - t1 < 60000) {
    const t = Date.now();
    await page.evalJs(`fetch(${JSON.stringify(stateUrl)}, { cache: 'no-store' }).then((r) => r.text()).then(() => 1)`);
    lat.push(Date.now() - t);
    loaded = await page.evalJs<number>(`[...document.querySelectorAll('img.mb-poster-only-img')].filter((i) => i.complete && i.naturalWidth > 0).length`);
    if (loaded >= 60) break;
    await sleep(150);
  }
  assert.equal(loaded, 60, 'все 60 постеров в итоге загружены');
  assert.ok(maxInflight <= MAX_PARALLEL_POSTERS, `одновременно запросов постеров: ${maxInflight}`);
  assert.ok(maxInflight >= 2, 'и очередь реально работает параллельно');
  const worst = Math.max(...lat);
  assert.ok(worst < 700, `самый долгий ответ сервера за время загрузки: ${worst} мс`);
  page.close();
});

test('V3: карточка, уехавшая с экрана до загрузки кадра, отдаёт слот: <img> убирается, лишние кадры не запрашиваются', { skip: skipReason, timeout: 120000 }, async () => {
  // свежие видео: у предыдущего теста кадры уже в кэше сервера и грузятся мгновенно
  const videos = makeSampleVideos(path.join(tmp, 'videos2'), 60, '352x198');
  await makeBoard('posters2', '16:9', [10, 10, 10, 10, 10, 10], videos);
  const page = await openBoard('posters2', 1440, 900, 60);
  await clickFit(page);
  await sleep(500);
  const imgsAtFit = await page.evalJs<number>(`document.querySelectorAll('img.mb-poster-only-img').length`);
  assert.ok(imgsAtFit <= 60);
  // уходим на 100%: почти все карточки вне экрана
  await page.evalJs(`document.querySelector('.mb-pill-btn[title="Масштаб холста"]').click()`);
  await sleep(100);
  await page.evalJs(`[...document.querySelectorAll('.mb-dropdown-row')].find((r) => /100%/.test(r.textContent)).click()`);
  await sleep(600);
  const imgsAfter = await page.evalJs<number>(`document.querySelectorAll('img.mb-poster-only-img').length`);
  const loadedAfter = await page.evalJs<number>(`[...document.querySelectorAll('img.mb-poster-only-img')].filter((i) => i.complete && i.naturalWidth > 0).length`);
  assert.ok(imgsAfter - loadedAfter <= MAX_PARALLEL_POSTERS + 12, `ждут или грузятся: ${imgsAfter - loadedAfter}`);
  // у карточек вне экрана и без загруженного кадра <img> нет вовсе
  const hiddenWithoutImg = await page.evalJs<number>(`(() => {
    const vp = document.querySelector('.mb-viewport').getBoundingClientRect();
    return [...document.querySelectorAll('.mb-shot-card')].filter((c) => {
      const r = c.getBoundingClientRect();
      const far = r.bottom < vp.top - 600 || r.top > vp.bottom + 600 || r.right < vp.left - 600 || r.left > vp.right + 600;
      const img = c.querySelector('img.mb-poster-only-img');
      return far && !img;
    }).length;
  })()`);
  assert.ok(hiddenWithoutImg > 20, `далёких карточек без запроса кадра: ${hiddenWithoutImg}`);
  page.close();
});

// ============================== меню масштаба ==============================

test('меню масштаба: «Вписать всё», 25 / 50 / 75 / 100 %, строка колеса; пункты применяют масштаб и закрывают меню', { skip: skipReason }, async () => {
  const page = await openBoard('wide', 1440, 900, 33);
  const open = async () => {
    await page.evalJs(`document.querySelector('.mb-pill-btn[title="Масштаб холста"]').click()`);
    await waitFor(page, `document.querySelector('.mb-dropdown-menu')`);
  };
  await open();
  const rows = await page.evalJs<string[]>(`[...document.querySelectorAll('.mb-dropdown-menu .mb-dropdown-row')].map((r) => r.textContent.replace(/\\s+/g, ' ').trim())`);
  // v1.3.0 (осознанное обновление): «Вписать всё» подписано Shift+1 (⌘1 остаётся рабочим запасным, tests/keyboard.test.ts),
  // у «Масштаб 100%» появилась подсказка ⌘0 — как в меню масштаба Design Board.
  assert.deepEqual(rows.slice(0, 5), ['Вписать всёShift+1', 'Масштаб 25%', 'Масштаб 50%', 'Масштаб 75%', 'Масштаб 100%⌘0']);
  assert.ok(rows[5].startsWith('Колесо:'));
  assert.equal(await page.evalJs<string>(`document.querySelector('.mb-dropdown-menu .mb-count-tag').textContent`), 'Shift+1');

  for (const pct of [25, 50, 75, 100]) {
    await page.evalJs(`[...document.querySelectorAll('.mb-dropdown-row')].find((r) => r.textContent.includes('Масштаб ${pct}%')).click()`);
    await waitFor(page, `!document.querySelector('.mb-dropdown-menu')`);
    await sleep(120);
    assert.ok(Math.abs((await worldScale(page)) - pct / 100) < 0.011, `масштаб ${pct}%: ${await worldScale(page)}`);
    assert.equal(await readout(page), `${pct}%`);
    await open();
  }
  await page.evalJs(`[...document.querySelectorAll('.mb-dropdown-row')].find((r) => r.textContent.includes('Вписать всё')).click()`);
  await waitFor(page, `!document.querySelector('.mb-dropdown-menu')`);
  await sleep(150);
  const fitScale = await worldScale(page);
  assert.ok(fitScale > 0.04 && fitScale < 0.95);
  assert.equal(await readout(page), `${Math.round(fitScale * 100)}%`);
  page.close();
});

test('меню масштаба: центр экрана остаётся на месте при выборе процента; на 390 px меню целиком в окне', { skip: skipReason }, async () => {
  const page = await openBoard('wide', 390, 844, 33);
  await page.evalJs(`document.querySelector('.mb-pill-btn[title="Масштаб холста"]').click()`);
  await waitFor(page, `document.querySelector('.mb-dropdown-menu')`);
  const rect = await page.evalJs<{ l: number; r: number }>(`(() => { const r = document.querySelector('.mb-dropdown-menu').getBoundingClientRect(); return { l: r.left, r: r.right }; })()`);
  assert.ok(rect.l >= 0 && rect.r <= 390, `меню ${rect.l}…${rect.r}`);
  // центр экрана в координатах холста до и после
  const centerWorld = () =>
    page.evalJs<{ x: number; y: number }>(`(() => {
      const m = /translate3d\\(([-0-9.]+)px, ([-0-9.]+)px, 0(?:px)?\\) scale\\(([0-9.]+)\\)/.exec(document.querySelector('.mb-world').style.transform);
      const vp = document.querySelector('.mb-viewport').getBoundingClientRect();
      return { x: (vp.width / 2 - Number(m[1])) / Number(m[3]), y: (vp.height / 2 - Number(m[2])) / Number(m[3]) };
    })()`);
  await page.evalJs(`[...document.querySelectorAll('.mb-dropdown-row')].find((r) => r.textContent.includes('Масштаб 50%')).click()`);
  await sleep(150);
  const a = await centerWorld();
  await page.evalJs(`document.querySelector('.mb-pill-btn[title="Масштаб холста"]').click()`);
  await waitFor(page, `document.querySelector('.mb-dropdown-menu')`);
  await page.evalJs(`[...document.querySelectorAll('.mb-dropdown-row')].find((r) => r.textContent.includes('Масштаб 100%')).click()`);
  await sleep(150);
  const b = await centerWorld();
  assert.ok(Math.abs(a.x - b.x) < 1.5 && Math.abs(a.y - b.y) < 1.5, `центр сместился: ${JSON.stringify(a)} → ${JSON.stringify(b)}`);
  page.close();
});

test('масштаб можно уменьшить до 4% (Design Board: 0,04–2,0), раньше упирался в 8%', { skip: skipReason }, async () => {
  const page = await openBoard('wide', 1440, 900, 33);
  for (let i = 0; i < 60; i++) {
    await page.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: 720, y: 450, deltaX: 0, deltaY: 120, modifiers: 2 });
  }
  await sleep(300);
  const scale = await worldScale(page);
  assert.ok(Math.abs(scale - 0.04) < 0.002, `предел масштаба: ${scale}`);
  assert.equal(await readout(page), '4%');
  page.close();
});
