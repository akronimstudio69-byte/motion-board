// Пачка 5 «большие ролики и масштаб», проверки без браузера:
//   V1 — число колонок и ширина ряда сцены (чистые функции раскладки);
//   V3 — очередь загрузки постеров на странице (PosterGate) и очередь ffmpeg на сервере;
//   V4 — опрос диска не блокирует сервер (нет синхронных вызовов ФС в цикле опроса) и по-прежнему замечает изменения.
// Временные серверы и папки; настоящие данные и серверы 4610/4611 не затрагиваются.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  FFMPEG_REAL,
  makeFfmpegWrapper,
  makeSampleVideos,
  makeTmp,
  readFfmpegLog,
  removeTmp,
  sleep,
  startServer,
  type TestServer,
} from './helpers';
import {
  CARD_GAP_X,
  SCENE_SINGLE_ROW_MAX,
  cardWidthFor,
  dominantAspect,
  sceneColumns,
  sceneStripWidth,
} from '../web/layout';
import { PosterGate } from '../web/posterGate';

const root = process.env.MB_ROOT || process.cwd();
const FS_PROBE = path.join(root, 'tests', 'bench', 'fs-probe.mjs');

const cleanups: Array<() => Promise<void> | void> = [];
test.after(async () => {
  for (const fn of cleanups.reverse()) await fn();
});

// ============================== V1: раскладка ==============================

test('V1: сцена до 10 шотов остаётся одним рядом без ограничения ширины (как раньше)', () => {
  for (const aspect of ['16:9', '9:16'] as const) {
    for (let n = 0; n <= SCENE_SINGLE_ROW_MAX; n++) {
      assert.equal(sceneStripWidth(n, aspect), undefined, `${aspect}, ${n} шотов`);
      assert.equal(sceneColumns(n, aspect), Math.max(1, n));
    }
  }
});

test('V1: большая сцена переносится: строк больше одной, колонок не больше шотов, в последней строке не одна карточка', () => {
  for (const aspect of ['16:9', '9:16'] as const) {
    for (const n of [11, 12, 13, 17, 20, 23, 31, 40, 41, 77, 100, 120, 250, 1000]) {
      const cols = sceneColumns(n, aspect);
      const rows = Math.ceil(n / cols);
      assert.ok(rows >= 2, `${aspect} n=${n}: должна быть минимум 2 строки (cols=${cols})`);
      assert.ok(cols >= 2 && cols <= n, `${aspect} n=${n}: cols=${cols}`);
      const last = n - cols * (rows - 1);
      assert.ok(last >= Math.ceil(cols / 2) - 1 && last >= 2, `${aspect} n=${n}: в последней строке ${last} из ${cols}`);
      const w = sceneStripWidth(n, aspect)!;
      assert.equal(w, cols * cardWidthFor(aspect) + (cols - 1) * CARD_GAP_X);
    }
  }
});

test('V1: ширина ряда растёт медленнее числа шотов (сцена не вытягивается в ленту)', () => {
  for (const aspect of ['16:9', '9:16'] as const) {
    const w40 = sceneStripWidth(40, aspect)!;
    const w120 = sceneStripWidth(120, aspect)!;
    assert.ok(w120 < w40 * 2, `${aspect}: 120 шотов не шире чем вдвое против 40`);
    // старая раскладка: один ряд, 120 шотов ≈ 61 000 px для 16:9
    assert.ok(w120 < 12000, `${aspect}: ${w120}`);
  }
});

test('V1: формат ряда по преобладающему формату шотов; при равенстве — формат доски', () => {
  assert.equal(dominantAspect(['16:9', '16:9', '9:16'], '9:16'), '16:9');
  assert.equal(dominantAspect(['9:16', '9:16', '16:9'], '16:9'), '9:16');
  assert.equal(dominantAspect(['9:16', '16:9'], '9:16'), '9:16');
  assert.equal(dominantAspect([], '16:9'), '16:9');
});

// ============================== V3: очередь постеров на странице ==============================

test('V3: PosterGate выдаёт не больше N слотов одновременно, остальные ждут и получают слот по мере освобождения', () => {
  const gate = new PosterGate(4);
  const granted: number[] = [];
  const releases = Array.from({ length: 10 }, (_, i) => gate.request(() => granted.push(i)));
  assert.deepEqual(granted, [0, 1, 2, 3]);
  assert.deepEqual(gate.stats, { active: 4, waiting: 6 });
  releases[1]();
  assert.deepEqual(granted, [0, 1, 2, 3, 4]);
  releases[0]();
  releases[2]();
  assert.deepEqual(granted, [0, 1, 2, 3, 4, 5, 6]);
  assert.equal(gate.stats.active, 4);
  assert.ok(gate.stats.active <= 4);
});

test('V3: заявка, снятая до выдачи слота (карточка уехала с экрана), слот не получает и очередь не держит', () => {
  const gate = new PosterGate(1);
  const granted: string[] = [];
  const a = gate.request(() => granted.push('a'));
  const b = gate.request(() => granted.push('b'));
  const c = gate.request(() => granted.push('c'));
  assert.deepEqual(granted, ['a']);
  b(); // снята из очереди
  assert.deepEqual(gate.stats, { active: 1, waiting: 1 });
  a();
  assert.deepEqual(granted, ['a', 'c']);
  c();
  assert.deepEqual(gate.stats, { active: 0, waiting: 0 });
});

test('V3: повторный release безопасен и не освобождает чужой слот', () => {
  const gate = new PosterGate(1);
  const granted: string[] = [];
  const a = gate.request(() => granted.push('a'));
  const b = gate.request(() => granted.push('b'));
  a();
  a();
  a();
  assert.deepEqual(granted, ['a', 'b']);
  assert.equal(gate.stats.active, 1, 'слот b не должен освободиться от повторных release a');
  b();
  assert.equal(gate.stats.active, 0);
});

// ============================== V3: очередь ffmpeg на сервере ==============================

const skipFfmpeg = FFMPEG_REAL ? false : 'ffmpeg не найден';

interface PosterEnv {
  server: TestServer;
  posterUrls: string[];
  log: string;
}

async function posterEnv(tmp: string, name: string, shots: number, envExtra: Record<string, string> = {}, delayMs = 300): Promise<PosterEnv> {
  const dir = path.join(tmp, name);
  const files = makeSampleVideos(path.join(dir, 'media'), shots);
  const wrapper = makeFfmpegWrapper(dir, delayMs);
  const log = path.join(dir, 'ffmpeg.log');
  const server = await startServer(path.join(dir, 'data'), { MOTION_BOARD_FFMPEG: wrapper, FFLOG: log, ...envExtra });
  cleanups.push(() => server.stop());
  const projectDir = path.join(dir, 'project');
  await server.rpc('create_or_open_storyboard', { title: name, slug: name, projectDir });
  const up = await server.rpc('upsert_shots', {
    projectDir,
    shots: files.map((f, i) => ({ id: `S01-${String(i + 1).padStart(2, '0')}`, sceneId: 'S01', startSec: i * 2, endSec: i * 2 + 2, videoPath: f })),
  });
  assert.equal(up.status, 200);
  const urls = (up.body.manifest.shots as Array<{ posterUrl?: string }>).map((s) => `${server.origin}${s.posterUrl}`);
  assert.ok(urls.every((u) => u.includes('/__mb/auto-poster')), 'у каждого шота есть адрес авто-постера');
  return { server, posterUrls: urls, log };
}

test('V3: ffmpeg работает не более 2 процессов одновременно (по умолчанию), все кадры получены', { skip: skipFfmpeg }, async () => {
  const tmp = makeTmp('mb-b5-ffq-');
  cleanups.push(() => removeTmp(tmp));
  const env = await posterEnv(tmp, 'q-default', 10);
  const res = await Promise.all(env.posterUrls.map((u) => fetch(u)));
  assert.ok(res.every((r) => r.status === 200 && r.headers.get('content-type') === 'image/jpeg'));
  const bodies = await Promise.all(res.map((r) => r.arrayBuffer()));
  assert.ok(bodies.every((b) => b.byteLength > 500), 'кадры не пустые');
  const stat = readFfmpegLog(env.log);
  assert.equal(stat.starts, 10);
  assert.equal(stat.maxParallel, 2, `одновременно: ${stat.maxParallel}`);
});

test('V3: предел одновременных задач настраивается (MOTION_BOARD_FFMPEG_CONCURRENCY) и соблюдается', { skip: skipFfmpeg }, async () => {
  const tmp = makeTmp('mb-b5-ffq3-');
  cleanups.push(() => removeTmp(tmp));
  const env = await posterEnv(tmp, 'q-three', 9, { MOTION_BOARD_FFMPEG_CONCURRENCY: '3' });
  const res = await Promise.all(env.posterUrls.map((u) => fetch(u)));
  assert.ok(res.every((r) => r.status === 200));
  const stat = readFfmpegLog(env.log);
  assert.equal(stat.starts, 9);
  assert.equal(stat.maxParallel, 3);
});

test('V3: один и тот же кадр снимается один раз, сколько бы запросов его ни ждало', { skip: skipFfmpeg }, async () => {
  const tmp = makeTmp('mb-b5-ffdup-');
  cleanups.push(() => removeTmp(tmp));
  const env = await posterEnv(tmp, 'q-dup', 3);
  const same = Array.from({ length: 8 }, () => fetch(env.posterUrls[0]));
  const res = await Promise.all(same);
  assert.ok(res.every((r) => r.status === 200));
  assert.equal(readFfmpegLog(env.log).starts, 1);
});

test('V3: отменённые запросы (карточка уехала с экрана) не запускают ffmpeg; запущенный доделывается и кладёт кадр в кэш', { skip: skipFfmpeg }, async () => {
  const tmp = makeTmp('mb-b5-ffabort-');
  cleanups.push(() => removeTmp(tmp));
  const env = await posterEnv(tmp, 'q-abort', 12);
  const controllers = env.posterUrls.map(() => new AbortController());
  const pending = env.posterUrls.map((u, i) => fetch(u, { signal: controllers[i].signal }).then((r) => r.status, () => 'aborted'));
  await sleep(120); // первые два запущены, остальные ждут очереди
  for (let i = 4; i < 12; i++) controllers[i].abort(); // 8 из 12 больше никому не нужны
  const results = await Promise.all(pending);
  assert.deepEqual(results.slice(0, 4), [200, 200, 200, 200]);
  assert.ok(results.slice(4).every((r) => r === 'aborted'));
  await sleep(500);
  const stat = readFfmpegLog(env.log);
  assert.ok(stat.starts <= 5, `ffmpeg запускался ${stat.starts} раз(а), ждали 4 кадра`);
  assert.ok(stat.starts >= 4);
  // отменённый кадр по-прежнему можно запросить позже
  const again = await fetch(env.posterUrls[11]);
  assert.equal(again.status, 200);
});

test('V3: запрос, брошенный посреди работы ffmpeg, не ломает сервер, а кадр остаётся в кэше (второй запрос без ffmpeg)', { skip: skipFfmpeg }, async () => {
  const tmp = makeTmp('mb-b5-ffcache-');
  cleanups.push(() => removeTmp(tmp));
  const env = await posterEnv(tmp, 'q-cache', 2);
  const ac = new AbortController();
  const p = fetch(env.posterUrls[0], { signal: ac.signal }).catch(() => 'aborted');
  await sleep(150); // ffmpeg уже запущен
  ac.abort();
  assert.equal(await p, 'aborted');
  await sleep(700);
  const startsAfterFirst = readFfmpegLog(env.log).starts;
  const r = await fetch(env.posterUrls[0]);
  assert.equal(r.status, 200);
  assert.equal(readFfmpegLog(env.log).starts, startsAfterFirst, 'кадр уже в кэше, ffmpeg не запускался заново');
  assert.equal((await fetch(env.posterUrls[1])).status, 200, 'сервер жив');
});

// ============================== V4: опрос диска ==============================

interface SseEvent {
  event: string;
  data: string;
}

function openSse(origin: string, projectDir: string) {
  const ac = new AbortController();
  const events: SseEvent[] = [];
  void (async () => {
    try {
      const res = await fetch(`${origin}/__mb/api/events?project=${encodeURIComponent(projectDir)}`, { signal: ac.signal });
      const reader = res.body!.getReader();
      const dec = new TextDecoder();
      let buf = '';
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let idx: number;
        while ((idx = buf.indexOf('\n\n')) !== -1) {
          const chunk = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          const ev = /^event: (.*)$/m.exec(chunk)?.[1];
          const data = /^data: (.*)$/m.exec(chunk)?.[1] ?? '';
          if (ev) events.push({ event: ev, data });
        }
      }
    } catch {
      // abort
    }
  })();
  return { events, close: () => ac.abort() };
}

const countOf = (events: SseEvent[], name: string) => events.filter((e) => e.event === name).length;

async function pollEnv(tmp: string, name: string, shots: number, delayUs: number) {
  const dir = path.join(tmp, name);
  const files = makeSampleVideos(path.join(dir, 'media'), shots);
  const countFile = path.join(dir, 'fscount.json');
  const server = await startServer(
    path.join(dir, 'data'),
    { MB_FS_COUNT_FILE: countFile, MB_FS_DELAY_US: String(delayUs) },
    ['--import', FS_PROBE]
  );
  cleanups.push(() => server.stop());
  const projectDir = path.join(dir, 'project');
  await server.rpc('create_or_open_storyboard', { title: name, slug: name, projectDir });
  const up = await server.rpc('upsert_shots', {
    projectDir,
    shots: files.map((f, i) => ({
      id: `S${String(Math.floor(i / 10) + 1).padStart(2, '0')}-${String((i % 10) + 1).padStart(2, '0')}`,
      sceneId: `S${String(Math.floor(i / 10) + 1).padStart(2, '0')}`,
      startSec: i * 2,
      endSec: i * 2 + 2,
      videoPath: f,
      voiceLine: `Реплика ${i + 1}`,
    })),
  });
  assert.equal(up.status, 200);
  const readCount = () => {
    try {
      return (JSON.parse(fs.readFileSync(countFile, 'utf8')) as { total: number }).total;
    } catch {
      return 0;
    }
  };
  return { server, projectDir, files, readCount, boardJson: path.join(projectDir, '.motion-board', 'board.json') };
}

test('V4: в покое опрос диска (120 шотов, открытая доска) не делает синхронных вызовов ФС', { timeout: 60000 }, async () => {
  const tmp = makeTmp('mb-b5-poll-');
  cleanups.push(() => removeTmp(tmp));
  const env = await pollEnv(tmp, 'poll-idle', 120, 0);
  const sse = openSse(env.server.origin, env.projectDir);
  cleanups.push(() => sse.close());
  await sleep(2600); // первый тик: запоминает подпись
  const c1 = env.readCount();
  const e1 = countOf(sse.events, 'state');
  const t1 = Date.now();
  await sleep(6500); // ≥ 3 тиков опроса
  const secs = (Date.now() - t1) / 1000;
  await sleep(400);
  const perSecond = (env.readCount() - c1) / secs;
  // До правки: ≈1370 синхронных вызовов в секунду на такой доске. Допускаем немного на служебные нужды процесса.
  assert.ok(perSecond < 5, `синхронных вызовов ФС в секунду: ${perSecond.toFixed(1)}`);
  assert.equal(countOf(sse.events, 'state') - e1, 0, 'в покое опрос не рассылает состояние (подписи синхронной и асинхронной версий совпадают)');
});

test('V4: на «медленном диске» (каждый синхронный вызов +100 мкс) сервер отвечает без заметных пауз во время опроса', { timeout: 60000 }, async () => {
  const tmp = makeTmp('mb-b5-poll-slow-');
  cleanups.push(() => removeTmp(tmp));
  const env = await pollEnv(tmp, 'poll-slow', 120, 100);
  const sse = openSse(env.server.origin, env.projectDir);
  cleanups.push(() => sse.close());
  await sleep(2600);
  const lat: number[] = [];
  const t1 = Date.now();
  while (Date.now() - t1 < 6500) {
    const t = performance.now();
    await (await fetch(`${env.server.origin}/`)).text();
    lat.push(performance.now() - t);
    await sleep(8);
  }
  const max = Math.max(...lat);
  // До правки один тик держал процесс ≈0,3 с (1370 вызовов/с × 2 с × 100 мкс = 0,27 с подряд)
  assert.ok(max < 120, `самый долгий ответ ${max.toFixed(0)} мс из ${lat.length}`);
});

test('V4: опрос по-прежнему замечает смену видео, правку board.json другим процессом и комментарий; ничего лишнего не рассылает', { timeout: 60000 }, async () => {
  const tmp = makeTmp('mb-b5-poll-changes-');
  cleanups.push(() => removeTmp(tmp));
  const env = await pollEnv(tmp, 'poll-changes', 30, 0);
  const sse = openSse(env.server.origin, env.projectDir);
  cleanups.push(() => sse.close());
  await sleep(2600);
  const waitState = async (before: number, ms: number) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (countOf(sse.events, 'state') > before) return true;
      await sleep(100);
    }
    return false;
  };

  // 1. видеофайл заменён (другой размер и mtime) — как после повторного рендера
  let n = countOf(sse.events, 'state');
  fs.appendFileSync(env.files[4], Buffer.alloc(2048, 1));
  assert.ok(await waitState(n, 6000), 'смена видео замечена');
  await sleep(2600);
  assert.equal(countOf(sse.events, 'state'), n + 1, 'одна замена — одно событие');

  // 2. board.json правит другой процесс (текст реплики)
  n = countOf(sse.events, 'state');
  const raw = JSON.parse(fs.readFileSync(env.boardJson, 'utf8'));
  raw.shots[0].voiceLine = 'Правка из другого процесса';
  fs.writeFileSync(env.boardJson, JSON.stringify(raw, null, 2));
  assert.ok(await waitState(n, 6000), 'правка board.json замечена');
  await sleep(2600);
  assert.equal(countOf(sse.events, 'state'), n + 1);
  const state = await (await fetch(`${env.server.origin}/__mb/api/state?project=${encodeURIComponent(env.projectDir)}`)).json();
  assert.equal(state.manifest.shots[0].voiceLine, 'Правка из другого процесса');

  // 3. действие самого сервера: ровно одно событие от действия, опрос следом ничего не добавляет
  n = countOf(sse.events, 'state');
  const cm = await env.server.rpc('add_comment', { projectDir: env.projectDir, shotId: 'S01-01', comment: 'проверка', kind: 'note' });
  assert.equal(cm.status, 200, JSON.stringify(cm.body).slice(0, 200));
  await sleep(5200); // два с лишним тика
  assert.equal(countOf(sse.events, 'state') - n, 1, 'собственное изменение не дублируется опросом');

  // 4. видео исчезло
  n = countOf(sse.events, 'state');
  const gone = path.join(path.dirname(env.files[7]), 'moved-away.mp4');
  fs.renameSync(env.files[7], gone);
  assert.ok(await waitState(n, 6000), 'исчезновение видео замечено');
  fs.renameSync(gone, env.files[7]);
});

test('V4: битый board.json по-прежнему даёт одно событие board_error и копию рядом, файл не тронут', { timeout: 60000 }, async () => {
  const tmp = makeTmp('mb-b5-poll-corrupt-');
  cleanups.push(() => removeTmp(tmp));
  const env = await pollEnv(tmp, 'poll-corrupt', 5, 0);
  const sse = openSse(env.server.origin, env.projectDir);
  cleanups.push(() => sse.close());
  await sleep(2600);
  const good = fs.readFileSync(env.boardJson, 'utf8');
  const broken = good.slice(0, Math.floor(good.length / 2));
  fs.writeFileSync(env.boardJson, broken);
  await sleep(6200); // три тика: событие одно
  assert.equal(countOf(sse.events, 'board_error'), 1);
  assert.equal(fs.readFileSync(env.boardJson, 'utf8'), broken, 'файл не переписан');
  const copies = fs.readdirSync(path.dirname(env.boardJson)).filter((f) => f.startsWith('board.corrupt-'));
  assert.equal(copies.length, 1);
  assert.equal(fs.readFileSync(path.join(path.dirname(env.boardJson), copies[0]), 'utf8'), broken);
  assert.deepEqual(
    fs.readdirSync(path.dirname(env.boardJson)).filter((f) => f.endsWith('.tmp')),
    [],
    'временных файлов не осталось'
  );
  fs.writeFileSync(env.boardJson, good);
  await sleep(2600);
  const state = await (await fetch(`${env.server.origin}/__mb/api/state?project=${encodeURIComponent(env.projectDir)}`)).json();
  assert.equal(state.manifest.shots.length, 5);
});
