// Замер «доска на 120 шотов» (пачка 5): открытие, «вписать всё», прокрутка, опрос диска.
// Не входит в npm test. Всё во временных папках; настоящие серверы и данные не затрагиваются.
//
//   npx esbuild tests/bench/bench120.ts --bundle --platform=node --format=esm --target=node20 --outfile=$TMPDIR/bench120.mjs
//   MB_SERVER_BUNDLE=<server.mjs> MB_HTML=<index.html> BENCH_LABEL=after node $TMPDIR/bench120.mjs
//
// Переменные: BENCH_SHAPE (grid | single), BENCH_FFMPEG_DELAY_MS, BENCH_OUT (куда писать JSON), BENCH_ASPECT (16:9 | 9:16), BENCH_ONLY (open | scroll | poll).
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { makeTmp, sleep, startChrome, startServer, type Page, type TestServer } from '../helpers';

const SERVER_BUNDLE = process.env.MB_SERVER_BUNDLE!;
const HTML = process.env.MB_HTML!;
const LABEL = process.env.BENCH_LABEL || 'run';
const ASPECT = process.env.BENCH_ASPECT || '16:9';
const ONLY = process.env.BENCH_ONLY || '';
const FS_PROBE = path.resolve(process.env.MB_ROOT || process.cwd(), 'tests', 'bench', 'fs-probe.mjs');
const SHOTS = 120;
const SHAPE = process.env.BENCH_SHAPE === 'single' ? 'single' : 'grid'; // grid: 12 сцен по 10 шотов; single: одна сцена на 120 шотов
const SCENES = SHAPE === 'single' ? 1 : 12;

const tmp = makeTmp('mb-bench-');
const projectDir = path.join(tmp, 'project');
// BENCH_FFMPEG_DELAY_MS: каждый запуск ffmpeg ждёт столько мс (модель тяжёлых роликов / медленного диска)
const FF_DELAY = Number(process.env.BENCH_FFMPEG_DELAY_MS || 0);
// Обёртка на sh (sleep почти не грузит процессор, в отличие от node-обёртки из tests/helpers, которая сама стартует ~50 мс)
function shellWrapper(delayMs: number): string {
  const f = path.join(tmp, 'ffmpeg-slow.sh');
  fs.writeFileSync(f, `#!/bin/sh\nsleep ${(delayMs / 1000).toFixed(3)}\nexec /opt/homebrew/bin/ffmpeg "$@"\n`);
  fs.chmodSync(f, 0o755);
  return f;
}
const ffEnv: Record<string, string> = FF_DELAY > 0 ? { MOTION_BOARD_FFMPEG: shellWrapper(FF_DELAY) } : {};
const result: Record<string, any> = { label: LABEL, aspect: ASPECT, shape: SHAPE, shots: SHOTS, ffmpegDelayMs: FF_DELAY, tmp };

function ff(args: string[]) {
  execFileSync('/opt/homebrew/bin/ffmpeg', ['-nostdin', '-hide_banner', '-loglevel', 'error', '-y', ...args]);
}

function prepareVideos(): string[] {
  const dir = path.join(projectDir, 'media');
  fs.mkdirSync(dir, { recursive: true });
  // 1080p и 8 секунд: кадр для постера снимается заметно дольше, чем с крошечного файла
  const size = ASPECT === '9:16' ? '1080x1920' : '1920x1080';
  const bases: string[] = [];
  for (let i = 0; i < 12; i++) {
    const f = path.join(dir, `base-${i}.mp4`);
    ff(['-f', 'lavfi', '-i', `testsrc2=size=${size}:rate=24:duration=8`, '-vf', `hue=h=${i * 30}`, '-pix_fmt', 'yuv420p', '-c:v', 'libx264', '-preset', 'ultrafast', f]);
    bases.push(f);
  }
  const files: string[] = [];
  for (let n = 0; n < SHOTS; n++) {
    const f = path.join(dir, `shot-${String(n + 1).padStart(3, '0')}.mp4`);
    fs.linkSync(bases[n % bases.length], f); // жёсткая ссылка: свой путь у каждого шота, места почти не занимает
    files.push(f);
  }
  return files;
}

async function seedBoard(server: TestServer, files: string[]) {
  await server.rpc('create_or_open_storyboard', { title: 'Bench 120', slug: 'bench-120', projectDir, aspect: ASPECT });
  const shots = files.map((f, n) => {
    const sc = Math.floor(n / (SHOTS / SCENES)) + 1;
    const inScene = (n % (SHOTS / SCENES)) + 1;
    return {
      id: `S${String(sc).padStart(2, '0')}-${String(inScene).padStart(2, '0')}`,
      sceneId: `S${String(sc).padStart(2, '0')}`,
      sceneTitle: `Сцена ${sc}`,
      startSec: n * 3,
      endSec: n * 3 + 3,
      videoPath: f,
      voiceLine: `Реплика шота ${n + 1}`,
      clipStartSec: 0.3,
    };
  });
  const r = await server.rpc('upsert_shots', { projectDir, shots, aspect: ASPECT });
  if (r.status !== 200) throw new Error('upsert_shots: ' + JSON.stringify(r.body).slice(0, 300));
}

const pageScript = `
window.__m = { long: [], frames: [], lat: [] };
try { new PerformanceObserver((l) => { for (const e of l.getEntries()) window.__m.long.push(e.duration); }).observe({ entryTypes: ['longtask'] }); } catch (e) {}
window.__vis = () => {
  const vp = document.querySelector('.mb-viewport');
  if (!vp) return { visible: 0, loaded: 0 };
  const r = vp.getBoundingClientRect();
  let visible = 0, loaded = 0;
  for (const st of document.querySelectorAll('.mb-shot-card .mb-video-stage')) {
    const b = st.getBoundingClientRect();
    if (b.right < r.left || b.left > r.right || b.bottom < r.top || b.top > r.bottom) continue;
    visible++;
    const img = st.querySelector('img.mb-poster-only-img');
    if (img && img.complete && img.naturalWidth > 0) loaded++;
  }
  return { visible, loaded, total: document.querySelectorAll('.mb-shot-card').length, imgs: document.querySelectorAll('img.mb-poster-only-img').length, imgsLoaded: [...document.querySelectorAll('img.mb-poster-only-img')].filter((i) => i.complete && i.naturalWidth > 0).length };
};
window.__lat = async (ms, every, url) => {
  const out = [];
  const end = performance.now() + ms;
  while (performance.now() < end) {
    const t = performance.now();
    try { await fetch(url, { cache: 'no-store' }).then((r) => r.text()); out.push(performance.now() - t); } catch (e) { out.push(-1); }
    await new Promise((r) => setTimeout(r, every));
  }
  return out;
};
window.__rafStart = () => { window.__frames = []; let last = performance.now(); window.__rafOn = true; const tick = (t) => { if (!window.__rafOn) return; window.__frames.push(t - last); last = t; requestAnimationFrame(tick); }; requestAnimationFrame(tick); };
window.__rafStop = () => { window.__rafOn = false; return window.__frames; };
`;

const pct = (a: number[], p: number) => {
  if (!a.length) return 0;
  const s = [...a].sort((x, y) => x - y);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))];
};
const round = (n: number) => Math.round(n * 10) / 10;

interface Net {
  started: Array<{ id: string; t: number }>;
  finished: Array<{ id: string; t: number }>;
  failed: number;
}

async function openPage(browser: any, server: TestServer, w: number, h: number, net: Net): Promise<{ page: Page; t0: number }> {
  const page: Page = await browser.open('about:blank', w, h);
  await page.send('Network.enable');
  await page.send('Page.addScriptToEvaluateOnNewDocument', { source: pageScript });
  const t0 = Date.now();
  page.on('Network.requestWillBeSent', (p) => {
    if (String(p.request?.url).includes('/__mb/auto-poster')) net.started.push({ id: p.requestId, t: Date.now() - t0 });
  });
  page.on('Network.loadingFinished', (p) => net.finished.push({ id: p.requestId, t: Date.now() - t0 }));
  page.on('Network.loadingFailed', () => net.failed++);
  await page.send('Page.navigate', { url: `${server.origin}/__mb/board?project=${encodeURIComponent(projectDir)}` });
  return { page, t0 };
}

async function waitVisibleLoaded(page: Page, t0: number, timeoutMs: number): Promise<{ ms: number | null; vis: any }> {
  const end = Date.now() + timeoutMs;
  let vis: any = {};
  while (Date.now() < end) {
    vis = await page.evalJs<any>('window.__vis()');
    if (vis.loaded >= vis.visible) return { ms: Date.now() - t0, vis };
    await sleep(50);
  }
  return { ms: null, vis };
}

// Задержка ответа сервера, замеренная снаружи страницы (из node): без влияния лимита соединений браузера и нагрузки на его главный поток
async function nodeLatency(url: string, ms: number, every = 250): Promise<number[]> {
  const out: number[] = [];
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const t = performance.now();
    await fetch(url, { cache: 'no-store' }).then((r) => r.text());
    out.push(performance.now() - t);
    await sleep(every);
  }
  return out;
}
const summarize = (a: number[]) => ({ n: a.length, median: round(pct(a, 50)), max: round(Math.max(...a)) });

const settledCount = (net: Net, ids: Set<string>) => net.finished.filter((f) => ids.has(f.id)).length;

async function benchOpenAndFit(files: string[]) {
  const server = await startServer(path.join(tmp, 'dataA'), { MOTION_BOARD_HTML: HTML, ...ffEnv });
  await seedBoard(server, files);
  const browser = await startChrome(path.join(tmp, 'chromeA'));
  const net: Net = { started: [], finished: [], failed: 0 };
  const { page, t0 } = await openPage(browser, server, 1440, 900, net);
  const stateUrl = `${server.origin}/__mb/api/state?project=${encodeURIComponent(projectDir)}`;
  const out: Record<string, any> = {};

  // --- P1: открытие (камера как сохранена: 72%)
  const end = Date.now() + 30000;
  let cards = 0;
  while (Date.now() < end) {
    cards = await page.evalJs<number>(`document.querySelectorAll('.mb-shot-card').length`);
    if (cards >= SHOTS) break;
    await sleep(50);
  }
  out.open_tCards120_ms = cards >= SHOTS ? Date.now() - t0 : null;
  const latP = page.evalJs<number[]>(`window.__lat(6000, 250, ${JSON.stringify(stateUrl)})`);
  const nodeLat1 = nodeLatency(stateUrl, 6000);
  const vis1 = await waitVisibleLoaded(page, t0, 30000);
  out.open_tVisiblePostersLoaded_ms = vis1.ms;
  out.open_visibleCards = vis1.vis.visible;
  const lat1 = await latP;
  out.open_stateLatency_ms = { n: lat1.length, median: round(pct(lat1, 50)), max: round(Math.max(...lat1)) };
  out.open_serverLatencyFromNode_ms = summarize(await nodeLat1);
  out.open_posterRequests_total = net.started.length;

  // --- P2: «вписать всё»
  const before = net.started.length;
  const tFit = Date.now();
  const startedBeforeIds = new Set(net.started.map((s) => s.id));
  await page.evalJs(`document.querySelector('.mb-pill-btn[title^="Вписать"]').click()`);
  const latF = page.evalJs<number[]>(`window.__lat(6000, 250, ${JSON.stringify(stateUrl)})`);
  const vis2 = await waitVisibleLoaded(page, tFit, 90000);
  out.fit_tVisiblePostersLoaded_ms = vis2.ms;
  out.fit_visibleCards = vis2.vis.visible;
  out.fit_postersLoadedImgs = vis2.vis.imgsLoaded;
  out.fit_scalePercent = await page.evalJs<string>(`document.querySelector('.mb-float-topright .mb-pill-btn span[style]')?.textContent`);
  const latFit = await latF;
  out.fit_stateLatency_ms = { n: latFit.length, median: round(pct(latFit, 50)), max: round(Math.max(...latFit)) };
  out.fit_posterRequestsStarted = net.started.length - before;
  void startedBeforeIds;
  out.fit_longTasks = await page.evalJs<any>(`({ n: window.__m.long.length, totalMs: Math.round(window.__m.long.reduce((a, b) => a + b, 0)), maxMs: Math.round(Math.max(0, ...window.__m.long)) })`);
  out.net_failed = net.failed;
  await page.screenshot(path.join(tmp, `fit-${LABEL}.png`));
  out.screenshot = path.join(tmp, `fit-${LABEL}.png`);
  page.close();
  browser.stop();
  await server.stop();
  return out;
}

async function benchScroll() {
  // Холодный кэш: новый каталог данных, та же доска (лежит в projectDir). Камера: 100%, левый верхний угол.
  const server = await startServer(path.join(tmp, 'dataB'), { MOTION_BOARD_HTML: HTML, ...ffEnv });
  await server.rpc('get_state', { projectDir });
  await server.rpc('save_viewport', { projectDir, panX: 0, panY: 0, scale: 1 });
  const browser = await startChrome(path.join(tmp, 'chromeB'));
  const net: Net = { started: [], finished: [], failed: 0 };
  const { page, t0 } = await openPage(browser, server, 1440, 900, net);
  const out: Record<string, any> = {};
  const stateUrl = `${server.origin}/__mb/api/state?project=${encodeURIComponent(projectDir)}`;
  const end = Date.now() + 30000;
  while (Date.now() < end && (await page.evalJs<number>(`document.querySelectorAll('.mb-shot-card').length`)) < SHOTS) await sleep(50);
  const first = await waitVisibleLoaded(page, Date.now(), 30000);
  out.scroll_tFirstScreenPosters_ms = first.ms;
  // проходим доску по длинной стороне шагами по 100 px (как колесо мыши); у старой раскладки это один длинный ряд
  const dims = await page.evalJs<{ w: number; h: number }>(`({ w: document.querySelector('.mb-world').scrollWidth, h: document.querySelector('.mb-world').scrollHeight })`);
  const horizontal = dims.w > dims.h * 1.5;
  const steps = Math.min(700, Math.ceil((horizontal ? dims.w : dims.h) / 100));
  out.scroll_worldSize = `${dims.w}x${dims.h}`;
  out.scroll_direction = horizontal ? 'по горизонтали' : 'по вертикали';
  out.scroll_steps = steps;
  const startedBefore = net.started.length;
  await page.evalJs('window.__rafStart()');
  const latP = page.evalJs<number[]>(`window.__lat(${steps * 40 + 3000}, 250, ${JSON.stringify(stateUrl)})`);
  const nodeLatP = nodeLatency(stateUrl, steps * 40 + 3000);
  const t1 = Date.now();
  for (let i = 0; i < steps; i++) {
    await page.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: 720, y: 450, deltaX: horizontal ? 100 : 0, deltaY: horizontal ? 0 : 100 });
    await sleep(25);
  }
  const tWheelEnd = Date.now();
  const vis = await waitVisibleLoaded(page, tWheelEnd, 120000);
  out.scroll_tSettleAfterLastWheel_ms = vis.ms;
  out.scroll_wheelDuration_ms = tWheelEnd - t1;
  const frames: number[] = await page.evalJs<number[]>('window.__rafStop()');
  out.scroll_frames = { n: frames.length, p50: round(pct(frames, 50)), p95: round(pct(frames, 95)), max: round(Math.max(...frames)), over50ms: frames.filter((f) => f > 50).length };
  const lat = await latP;
  out.scroll_stateLatency_ms = { n: lat.length, median: round(pct(lat, 50)), max: round(Math.max(...lat)) };
  out.scroll_serverLatencyFromNode_ms = summarize(await nodeLatP);
  out.scroll_posterRequestsDuringScroll = net.started.length - startedBefore;
  out.scroll_posterRequestsTotal = net.started.length;
  out.scroll_longTasks = await page.evalJs<any>(`({ n: window.__m.long.length, totalMs: Math.round(window.__m.long.reduce((a, b) => a + b, 0)), maxMs: Math.round(Math.max(0, ...window.__m.long)) })`);
  void t0;
  page.close();
  browser.stop();
  await server.stop();
  return out;
}

async function benchPoll(delayUs: number) {
  const countFile = path.join(tmp, `fscount-${delayUs}.json`);
  const server = await startServer(path.join(tmp, 'dataC'), { MOTION_BOARD_HTML: HTML, MB_FS_COUNT_FILE: countFile, MB_FS_DELAY_US: String(delayUs) }, ['--import', FS_PROBE]);
  await server.rpc('get_state', { projectDir });
  // подписчик SSE: пока он есть, сервер опрашивает диск раз в 2 с
  const ac = new AbortController();
  const sse = await fetch(`${server.origin}/__mb/api/events?project=${encodeURIComponent(projectDir)}`, { signal: ac.signal });
  const reader = sse.body!.getReader();
  void (async () => {
    try {
      for (;;) if ((await reader.read()).done) break;
    } catch {
      // abort
    }
  })();
  await sleep(2500);
  const readCount = () => {
    try {
      return JSON.parse(fs.readFileSync(countFile, 'utf8')).total as number;
    } catch {
      return 0;
    }
  };
  const c1 = readCount();
  const lat: number[] = [];
  const t1 = Date.now();
  while (Date.now() - t1 < 8000) {
    const t = performance.now();
    await fetch(`${server.origin}/`).then((r) => r.text());
    lat.push(performance.now() - t);
    await sleep(8);
  }
  await sleep(400);
  const c2 = readCount();
  const secs = (Date.now() - t1) / 1000;
  ac.abort();
  await server.stop();
  return {
    delayUs,
    syncFsCallsPerSecond: Math.round((c2 - c1) / secs),
    pingLatency_ms: { n: lat.length, median: round(pct(lat, 50)), p99: round(pct(lat, 99)), max: round(Math.max(...lat)), over25ms: lat.filter((l) => l > 25).length },
  };
}

(async () => {
  console.log(`[${LABEL}] подготовка: 120 видео…`);
  const files = prepareVideos();
  if (!ONLY || ONLY.split(',').includes('open')) {
    console.log(`[${LABEL}] открытие + вписать всё…`);
    result.openFit = await benchOpenAndFit(files);
  }
  if (!ONLY || ONLY.split(',').includes('scroll')) {
    console.log(`[${LABEL}] прокрутка…`);
    result.scroll = await benchScroll();
  }
  if (!ONLY || ONLY.split(',').includes('poll')) {
    console.log(`[${LABEL}] опрос диска…`);
    result.poll = [await benchPoll(0), await benchPoll(100)];
  }
  const outFile = process.env.BENCH_OUT;
  if (outFile) fs.writeFileSync(outFile, JSON.stringify(result, null, 2));
  console.log(JSON.stringify(result, null, 2));
  process.exit(0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
