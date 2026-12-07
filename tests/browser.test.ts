// Пачка 2, проверка в настоящем Chrome (headless, CDP): клавиатура, меню раскадровок и тосты на 390 px.
// Нужны установленный Chrome и собранный dist/index.html (npm run build); иначе тесты пропускаются.
// Сервер и Chrome временные, на пустой папке данных.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { findChrome, makeTmp, removeTmp, sleep, startChrome, startServer, type Browser, type Page, type TestServer } from './helpers';

const root = process.env.MB_ROOT || process.cwd(); // корень плагина (задаёт scripts/run-tests.mjs)
const distHtml = path.join(root, 'dist', 'index.html');
const chrome = findChrome();
const skipReason = !chrome ? 'Chrome не найден' : !fs.existsSync(distHtml) ? 'нет dist/index.html (запустите npm run build)' : false;

let tmp = '';
let server: TestServer;
let browser: Browser;
let boardDir = '';

async function waitFor(page: Page, expr: string, ms = 8000): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await page.evalJs<boolean>(`Boolean(${expr})`)) return;
    await sleep(100);
  }
  assert.fail(`не дождались: ${expr}`);
}

const activeToolIndex = (page: Page) =>
  page.evalJs<number>(`[...document.querySelectorAll('.mb-dock-tool')].findIndex((b) => b.classList.contains('active'))`);

async function openBoard(width: number, height: number): Promise<Page> {
  const page = await browser.open(`${server.origin}/__mb/board?project=${encodeURIComponent(boardDir)}`, width, height);
  await waitFor(page, `document.querySelectorAll('.mb-shot-card').length > 0`);
  return page;
}

test.before(async () => {
  if (skipReason) return;
  tmp = makeTmp('mb-browser-');
  server = await startServer(path.join(tmp, 'data'), { MOTION_BOARD_HTML: distHtml });
  browser = await startChrome(path.join(tmp, 'chrome-profile'));
  // длинное название, чтобы меню было шире экрана
  await server.rpc('create_or_open_storyboard', {
    title: 'Очень длинное название раскадровки ролика про бутылочное горлышко версия номер три',
    slug: 'long-title-board',
  });
  const created = await server.rpc('create_or_open_storyboard', { title: 'Проверка вёрстки', slug: 'layout-check' });
  boardDir = created.body.manifest.projectDir;
  const up = await server.rpc('upsert_shots', {
    projectDir: boardDir,
    shots: [
      { id: 'S01-01', sceneId: 'S01', startSec: 0, endSec: 3, voiceLine: 'Раз' },
      { id: 'S01-02', sceneId: 'S01', startSec: 3, endSec: 6, voiceLine: 'Два' },
    ],
  });
  assert.equal(up.status, 200);
});

test.after(async () => {
  if (skipReason) return;
  browser?.stop();
  await server?.stop();
  removeTmp(tmp);
});

// ============================ S2: 390 px ============================

test('S2: меню раскадровок на 390 px целиком в экране, не обрезается и закрывается по Esc', { skip: skipReason }, async () => {
  const page = await openBoard(390, 844);
  await page.evalJs(`document.querySelector('.mb-float-topleft .mb-pill-btn').click()`);
  await waitFor(page, `document.querySelector('.mb-dropdown-menu')`);
  const m = await page.evalJs<any>(`(() => {
    const menu = document.querySelector('.mb-dropdown-menu');
    const r = menu.getBoundingClientRect();
    const rows = [...menu.querySelectorAll('.mb-dropdown-row')].map((row) => {
      const rr = row.getBoundingClientRect();
      const el = document.elementFromPoint(rr.left + 10, rr.top + rr.height / 2);
      return { text: row.textContent.slice(0, 24), visible: !!el && row.contains(el) };
    });
    let clipper = null;
    for (let p = menu.parentElement; p && p !== document.body; p = p.parentElement) {
      const cs = getComputedStyle(p);
      if (cs.overflowX !== 'visible' || cs.overflowY !== 'visible') { clipper = p.className; break; }
    }
    return {
      left: r.left, right: r.right, vw: innerWidth,
      rows,
      hideRight: [...menu.querySelectorAll('.mb-pill-btn')].map((b) => b.getBoundingClientRect().right),
      clipper,
    };
  })()`);
  assert.ok(m.left >= 0 && m.right <= m.vw, `меню вышло за экран: ${m.left}..${m.right} из ${m.vw}`);
  assert.ok(m.rows.length >= 3 && m.rows.every((r: any) => r.visible), `строки меню не видны: ${JSON.stringify(m.rows)}`);
  assert.ok(m.hideRight.every((x: number) => x <= m.right), 'кнопка «скрыть» вылезла за меню');
  assert.equal(m.clipper, 'mb-shell', `меню обрезает контейнер: ${m.clipper}`);
  await page.screenshot(path.join(tmp, 'menu-390.png'));

  // A8: Esc закрывает меню
  await page.key('keyDown', 'Escape', 'Escape', { keyCode: 27 });
  await page.key('keyUp', 'Escape', 'Escape', { keyCode: 27 });
  await waitFor(page, `!document.querySelector('.mb-dropdown-menu')`);
  page.close();
});

test('S2: на десктопе (1440 px) меню стоит там же, где стояло: под левой панелью', { skip: skipReason }, async () => {
  const page = await openBoard(1440, 900);
  await page.evalJs(`document.querySelector('.mb-float-topleft .mb-pill-btn').click()`);
  await waitFor(page, `document.querySelector('.mb-dropdown-menu')`);
  const pos = await page.evalJs<any>(`(() => {
    const bar = document.querySelector('.mb-float-topleft .mb-pill-bar').getBoundingClientRect();
    const menu = document.querySelector('.mb-dropdown-menu').getBoundingClientRect();
    return { dx: menu.left - bar.left, dy: menu.top - bar.bottom };
  })()`);
  // раньше меню было потомком панели: сдвиг +1 px по X (рамка) и +5 px по Y
  assert.equal(Math.round(pos.dx), 1);
  assert.equal(Math.round(pos.dy), 5);
  page.close();
});

// ============================ A7/A8: клавиатура ============================

test('A7: инструменты работают в русской раскладке, ⌘C/⌘V/⌘A их не переключают', { skip: skipReason }, async () => {
  const page = await openBoard(1440, 900);
  assert.equal(await activeToolIndex(page), 0, 'по умолчанию «Выбор»');

  const press = async (key: string, code: string, keyCode: number, opts: { meta?: boolean } = {}) => {
    await page.key('keyDown', key, code, { ...opts, keyCode });
    await page.key('keyUp', key, code, { ...opts, keyCode });
    await sleep(60);
  };

  await press('р', 'KeyH', 72); // русская «р» = H
  assert.equal(await activeToolIndex(page), 1, 'рука');
  await press('с', 'KeyC', 67); // «с» = C
  assert.equal(await activeToolIndex(page), 2, 'комментарий');
  await press('м', 'KeyV', 86); // «м» = V
  assert.equal(await activeToolIndex(page), 0, 'выбор');
  await press('h', 'KeyH', 72); // латиница тоже
  assert.equal(await activeToolIndex(page), 1);

  // системные сочетания не трогают инструмент (⌘C на латинице и в русской раскладке, ⌘V, ⌘A, ⌘H)
  for (const [key, code, kc] of [['c', 'KeyC', 67], ['с', 'KeyC', 67], ['v', 'KeyV', 86], ['м', 'KeyV', 86], ['a', 'KeyA', 65], ['h', 'KeyH', 72]] as const) {
    await press(key, code, kc, { meta: true });
    assert.equal(await activeToolIndex(page), 1, `⌘${key} переключил инструмент`);
  }
  page.close();
});

test('A7: набор текста в поле не переключает инструмент и не включает «руку»', { skip: skipReason }, async () => {
  const page = await openBoard(1440, 900);
  await page.evalJs(`document.querySelectorAll('.mb-float-topleft .mb-pill-btn')[3].click()`); // «+» Добавить шот
  await waitFor(page, `document.querySelector('.mb-modal')`);
  await page.evalJs(`document.querySelector('.mb-modal textarea').focus()`);
  for (const [key, code, kc] of [['v', 'KeyV', 86], ['h', 'KeyH', 72], ['с', 'KeyC', 67], [' ', 'Space', 32]] as const) {
    await page.key('keyDown', key, code, { keyCode: kc });
    await page.key('keyUp', key, code, { keyCode: kc });
  }
  await sleep(100);
  assert.equal(await activeToolIndex(page), 0, 'инструмент сменился во время набора');
  assert.equal(await page.evalJs<boolean>(`document.querySelector('.mb-viewport').classList.contains('hand-mode')`), false);
  const typed = await page.evalJs<string>(`document.querySelector('.mb-modal textarea').value`);
  assert.equal(typed, 'vhс ', `текст должен попасть в поле: «${typed}»`);

  // A8: Esc закрывает модалку, даже когда фокус в поле ввода
  await page.key('keyDown', 'Escape', 'Escape', { keyCode: 27 });
  await page.key('keyUp', 'Escape', 'Escape', { keyCode: 27 });
  await waitFor(page, `!document.querySelector('.mb-modal')`);
  page.close();
});

test('A8: Esc закрывает модалку «Новая раскадровка» (фокус в поле) и по одному слою за нажатие', { skip: skipReason }, async () => {
  const page = await openBoard(1440, 900);
  await page.evalJs(`document.querySelector('.mb-float-topleft .mb-pill-btn').click()`);
  await waitFor(page, `document.querySelector('.mb-dropdown-menu')`);
  await page.evalJs(`[...document.querySelectorAll('.mb-dropdown-row')].find((r) => r.textContent.includes('Новая раскадровка')).click()`);
  await waitFor(page, `document.querySelector('.mb-modal')`);
  await waitFor(page, `document.activeElement && document.activeElement.tagName === 'INPUT'`);
  await page.key('keyDown', 'Escape', 'Escape', { keyCode: 27 });
  await page.key('keyUp', 'Escape', 'Escape', { keyCode: 27 });
  await waitFor(page, `!document.querySelector('.mb-modal')`);
  assert.ok(await page.evalJs<boolean>(`!document.querySelector('.mb-dropdown-menu')`));
  page.close();
});

test('A8: пробел не «залипает» после потери фокуса окна', { skip: skipReason }, async () => {
  const page = await openBoard(1440, 900);
  const isHand = () => page.evalJs<boolean>(`document.querySelector('.mb-viewport').classList.contains('hand-mode')`);
  await page.key('keyDown', ' ', 'Space', { keyCode: 32 });
  await sleep(80);
  assert.equal(await isHand(), true, 'пробел включает руку');
  // окно потеряло фокус при зажатом пробеле: keyup не придёт
  await page.evalJs(`window.dispatchEvent(new Event('blur'))`);
  await sleep(80);
  assert.equal(await isHand(), false, 'после потери фокуса рука должна отпуститься');
  // обычный цикл по-прежнему работает
  await page.key('keyDown', ' ', 'Space', { keyCode: 32 });
  await sleep(60);
  assert.equal(await isHand(), true);
  await page.key('keyUp', ' ', 'Space', { keyCode: 32 });
  await sleep(60);
  assert.equal(await isHand(), false);
  page.close();
});

// ============================ S2: тосты (последним: останавливает сервер) ============================

test('S2: длинный тост на 390 px не сжимается в столбик, помещается и не перекрывает верхние кнопки', { skip: skipReason }, async () => {
  const page = await openBoard(390, 844);
  await server.stop(); // сервер недоступен: «OK» даст длинный тост об ошибке
  await sleep(300);
  await page.evalJs(`document.querySelector('.mb-status-btn').click()`);
  await waitFor(page, `document.querySelector('.mb-toast')`);
  const t = await page.evalJs<any>(`(() => {
    const el = document.querySelector('.mb-toast');
    const r = el.getBoundingClientRect();
    const bars = [...document.querySelectorAll('.mb-float-topleft .mb-pill-bar, .mb-float-topright .mb-pill-bar')].map((b) => b.getBoundingClientRect());
    const overlap = bars.some((b) => !(r.bottom <= b.top || r.top >= b.bottom || r.right <= b.left || r.left >= b.right));
    return { left: r.left, right: r.right, width: r.width, height: r.height, vw: innerWidth, overlap, text: el.textContent };
  })()`);
  assert.match(t.text, /Статус не сохранён/);
  assert.ok(t.left >= 0 && t.right <= t.vw, `тост вышел за экран: ${t.left}..${t.right}`);
  assert.ok(t.width > 250, `тост сжат в столбик: ширина ${t.width}px`);
  assert.equal(t.overlap, false, 'тост перекрывает верхние кнопки');
  await page.screenshot(path.join(tmp, 'toast-390.png'));
  page.close();
});
