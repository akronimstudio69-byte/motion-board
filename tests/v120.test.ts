// v1.2.0 «Режиссёрский просмотр»: чистые функции плеера, горячие клавиши, геометрия старых пинов в театр-плеере,
// Safe Area и единая версия 1.2.0. Без Chrome (браузерные проверки — tests/v120-browser.test.ts).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { commandForKey, escapeTarget, letterOfKey, type KeyInfo } from '../web/keyboard';
import {
  FRAME_EPS,
  PLAYBACK_RATES,
  SAFE_AREA_9x16,
  clampToClip,
  clipProgress,
  clipStopLead,
  effectiveFps,
  formatRate,
  frameInClip,
  lastFrameTime,
  nextRate,
  ratioToClipTime,
  shouldLoopShot,
  stepTarget,
  type ClipBounds,
} from '../web/player';
import { frameToStagePct, getFrameRect, legacyStagePctToFramePct, stagePointToFramePct } from '../web/framePin';
import { makeTmp, removeTmp, startServer } from './helpers';

const close = (a: number, b: number, eps = 1e-6) => Math.abs(a - b) <= eps;
const k = (key: string, code: string, extra: Partial<KeyInfo> = {}): KeyInfo => ({ key, code, ...extra });

// ---------- покадровый шаг и ±1 с ----------

const whole: ClipBounds = { clipStart: 0, duration: 2, nominalDur: 2 };
const cut: ClipBounds = { clipStart: 0.5, clipEnd: 1.0, duration: 2, nominalDur: 0.5 };

test('шаг ±1 кадр: (кадр ± 1) / fps + 0.001, без «прилипания» при повторных шагах', () => {
  let t = 0;
  for (let i = 1; i <= 5; i++) {
    t = stepTarget(t, 1, 0, 24, whole);
    assert.ok(close(t, i / 24 + FRAME_EPS), `шаг ${i}: ${t}`);
  }
  t = stepTarget(t, -1, 0, 24, whole);
  assert.ok(close(t, 4 / 24 + FRAME_EPS));
  // из произвольного времени (между кадрами) — к соседнему кадру
  assert.ok(close(stepTarget(0.1, 1, 0, 30, whole), 4 / 30 + FRAME_EPS)); // 0.1 с = кадр 3 → 4
  assert.ok(close(stepTarget(0.1, -1, 0, 30, whole), 2 / 30 + FRAME_EPS));
});

test('fps доски: manifest.fps > 0, иначе 30', () => {
  assert.equal(effectiveFps(25), 25);
  assert.equal(effectiveFps(0), 30);
  assert.equal(effectiveFps(undefined), 30);
  assert.equal(effectiveFps(Number.NaN), 30);
  assert.ok(close(stepTarget(0, 1, 0, 0, whole), 1 / 30 + FRAME_EPS));
});

test('Shift ±1 с и зажим в границах клипа: шот-нарезка из общего MP4 не выходит в соседний шот', () => {
  assert.ok(close(stepTarget(0.2, 0, 1, 24, whole), 1.2));
  assert.equal(stepTarget(1.5, 0, 1, 24, whole), 2); // целый файл: до конца
  assert.equal(stepTarget(0.2, 0, -1, 24, whole), 0);
  // нарезка 0.5…1.0: назад не дальше clipStart, вперёд — последний кадр ДО clipEndSec
  assert.equal(stepTarget(0.6, 0, -1, 24, cut), 0.5);
  const last = lastFrameTime(cut, 24);
  assert.ok(close(last, 1.0 - 1 / 24 + FRAME_EPS));
  assert.equal(stepTarget(0.9, 0, 1, 24, cut), last);
  let t = 0.5;
  for (let i = 0; i < 40; i++) t = stepTarget(t, 1, 0, 24, cut);
  assert.equal(t, last, 'покадровый шаг упирается в последний кадр шота');
  assert.ok(t < 1.0);
  assert.equal(clampToClip(Number.NaN, cut, 24), 0.5);
});

test('скраббер: доля полосы ↔ время внутри клипа', () => {
  assert.equal(ratioToClipTime(0, cut), 0.5);
  assert.equal(ratioToClipTime(1, cut), 1.0);
  assert.ok(close(ratioToClipTime(0.5, cut), 0.75));
  assert.equal(ratioToClipTime(-3, cut), 0.5);
  assert.equal(ratioToClipTime(7, cut), 1.0);
  assert.ok(close(clipProgress(0.75, cut), 0.5));
  // пока длительность файла неизвестна — по номинальной длительности шота
  assert.ok(close(ratioToClipTime(0.5, { clipStart: 0, nominalDur: 4 }), 2));
});

test('номер кадра внутри шота', () => {
  assert.deepEqual(frameInClip(0, whole, 24), { frame: 0, total: 48 });
  assert.deepEqual(frameInClip(5 / 24 + FRAME_EPS, whole, 24), { frame: 5, total: 48 });
  assert.deepEqual(frameInClip(0.5 + 3 / 24 + FRAME_EPS, cut, 24), { frame: 3, total: 12 });
});

// ---------- скорость, Loop, порог clipEndSec ----------

test('скорость 0,5× / 1× / 1,5× / 2×: шаг по списку с упором в края', () => {
  assert.deepEqual([...PLAYBACK_RATES], [0.5, 1, 1.5, 2]);
  assert.equal(nextRate(1, 1), 1.5);
  assert.equal(nextRate(1.5, 1), 2);
  assert.equal(nextRate(2, 1), 2);
  assert.equal(nextRate(1, -1), 0.5);
  assert.equal(nextRate(0.5, -1), 0.5);
  assert.equal(nextRate(1.4, 1), 2, 'неизвестная скорость — от ближайшей');
  assert.equal(formatRate(1.5), '1,5×');
  assert.equal(formatRate(1), '1×');
});

test('порог остановки на clipEndSec растёт со скоростью: на 2× не проскакивает в следующий шот', () => {
  assert.equal(clipStopLead(0.5), 0.012);
  assert.ok(close(clipStopLead(1), 0.016));
  assert.ok(close(clipStopLead(2), 0.032));
  // один кадр rAF (~16 мс реального времени) на 2× сдвигает медиа на ~32 мс: запас не меньше
  assert.ok(clipStopLead(2) >= 0.016 * 2);
});

test('Loop против Play Scene / «Весь ролик»: в очереди одиночный Loop временно не действует', () => {
  assert.equal(shouldLoopShot(true, false), true, 'одиночный шот — по кругу');
  assert.equal(shouldLoopShot(true, true), false, 'очередь сцены не застревает на первом шоте');
  assert.equal(shouldLoopShot(false, false), false);
  assert.equal(shouldLoopShot(false, true), false);
});

test('Safe Area 9:16 по кадру 1080 × 1920', () => {
  assert.ok(close(SAFE_AREA_9x16.top, 250 / 1920));
  assert.ok(close(SAFE_AREA_9x16.bottom, 420 / 1920));
  assert.ok(close(SAFE_AREA_9x16.right, 160 / 1080));
  assert.ok(close(SAFE_AREA_9x16.left, 60 / 1080));
  assert.ok(SAFE_AREA_9x16.top + SAFE_AREA_9x16.bottom < 0.5);
});

// ---------- пины: театр-плеер и карточка совпадают ----------

test('старый пин (процент рамки карточки) в плеере попадает на ту же точку кадра', () => {
  // 16:9 в 16:9: рамка = кадр
  assert.deepEqual(legacyStagePctToFramePct({ xPct: 25, yPct: 60 }, { w: 480, h: 270 }, 16 / 9), { xPct: 25, yPct: 60 });
  // 16:9 в карточке 9:16 (contain): кадр по центру рамки с полями сверху и снизу
  const card = { w: 270, h: 480 };
  const frame = getFrameRect(card, 16 / 9, 'contain');
  const onStage = frameToStagePct({ xPct: 30, yPct: 70 }, frame, card);
  const back = legacyStagePctToFramePct(onStage, card, 16 / 9);
  assert.ok(Math.abs(back.xPct - 30) < 0.02 && Math.abs(back.yPct - 70) < 0.02, JSON.stringify(back));
  // старый пин на размытом поле — к краю кадра
  assert.equal(legacyStagePctToFramePct({ xPct: 50, yPct: 2 }, card, 16 / 9).yPct, 0);
});

test('пин из плеера (кадр целиком) и на карточке (contain/cover) — одна и та же точка кадра', () => {
  // плеер: сцена в формате исходника, кадр = сцена
  const lbStage = { w: 1100, h: 618.75 };
  const lbFrame = getFrameRect(lbStage, 16 / 9, 'cover');
  const pct = stagePointToFramePct({ x: 0.3 * lbStage.w, y: 0.4 * lbStage.h }, lbFrame, lbStage);
  assert.deepEqual(pct, { xPct: 30, yPct: 40 });
  // та же точка на карточке 9:16 (contain) и на 16:9 (cover) переводится обратно в те же 30/40 % кадра
  for (const [card, fit] of [[{ w: 270, h: 480 }, 'contain'], [{ w: 480, h: 270 }, 'cover']] as const) {
    const fr = getFrameRect(card, 16 / 9, fit);
    const pos = frameToStagePct(pct!, fr, card);
    const px = { x: (pos.xPct / 100) * card.w, y: (pos.yPct / 100) * card.h };
    assert.deepEqual(stagePointToFramePct(px, fr, card), { xPct: 30, yPct: 40 });
  }
});

// ---------- горячие клавиши ----------

const free = { typing: false, modalOpen: false };
const lb = { ...free, lightboxOpen: true };
const card = { ...free, hasActiveShot: true };

test('←/→ и Shift+←/→ — только в плеере или на активной карточке; letterOfKey для стрелок по-прежнему null', () => {
  assert.equal(letterOfKey(k('ArrowLeft', 'ArrowLeft')), null);
  assert.equal(letterOfKey(k('ArrowRight', 'ArrowRight')), null);
  assert.equal(commandForKey(k('ArrowRight', 'ArrowRight'), free), null, 'без плеера стрелки не наши');
  for (const ctx of [lb, card]) {
    assert.deepEqual(commandForKey(k('ArrowRight', 'ArrowRight'), ctx), { type: 'step_frame', deltaFrames: 1, shift: false });
    assert.deepEqual(commandForKey(k('ArrowLeft', 'ArrowLeft'), ctx), { type: 'step_frame', deltaFrames: -1, shift: false });
    assert.deepEqual(commandForKey(k('ArrowRight', 'ArrowRight', { shiftKey: true }), ctx), {
      type: 'step_frame',
      deltaFrames: 1,
      shift: true,
    });
  }
  // ввод текста, модалка, ⌘/Alt — не наши
  assert.equal(commandForKey(k('ArrowRight', 'ArrowRight'), { ...lb, typing: true }), null);
  assert.equal(commandForKey(k('ArrowRight', 'ArrowRight'), { ...card, modalOpen: true }), null);
  assert.equal(commandForKey(k('ArrowRight', 'ArrowRight', { metaKey: true }), lb), null);
  assert.equal(commandForKey(k('ArrowRight', 'ArrowRight', { altKey: true }), lb), null);
});

test('пробел: в плеере Play/Pause, на холсте — по-прежнему «рука»', () => {
  assert.deepEqual(commandForKey(k(' ', 'Space'), lb), { type: 'play_pause' });
  assert.deepEqual(commandForKey(k(' ', 'Space'), card), { type: 'space' });
  assert.deepEqual(commandForKey(k(' ', 'Space'), free), { type: 'space' });
  assert.equal(commandForKey(k(' ', 'Space'), { ...lb, typing: true }), null);
});

test('L / M / F и скорость [ ] < > — в любой раскладке, без ⌘/Ctrl/Alt, только в плеере или на активной карточке', () => {
  for (const ctx of [lb, card]) {
    assert.deepEqual(commandForKey(k('l', 'KeyL'), ctx), { type: 'loop' });
    assert.deepEqual(commandForKey(k('д', 'KeyL'), ctx), { type: 'loop' });
    assert.deepEqual(commandForKey(k('m', 'KeyM'), ctx), { type: 'mute' });
    assert.deepEqual(commandForKey(k('ь', 'KeyM'), ctx), { type: 'mute' });
    assert.deepEqual(commandForKey(k('f', 'KeyF'), ctx), { type: 'lightbox' });
    assert.deepEqual(commandForKey(k('а', 'KeyF'), ctx), { type: 'lightbox' });
    assert.deepEqual(commandForKey(k(']', 'BracketRight'), ctx), { type: 'speed', dir: 1 });
    assert.deepEqual(commandForKey(k('ъ', 'BracketRight'), ctx), { type: 'speed', dir: 1 });
    assert.deepEqual(commandForKey(k('[', 'BracketLeft'), ctx), { type: 'speed', dir: -1 });
    assert.deepEqual(commandForKey(k('х', 'BracketLeft'), ctx), { type: 'speed', dir: -1 });
    assert.deepEqual(commandForKey(k('>', 'Period', { shiftKey: true }), ctx), { type: 'speed', dir: 1 });
    assert.deepEqual(commandForKey(k('<', 'Comma', { shiftKey: true }), ctx), { type: 'speed', dir: -1 });
    for (const mod of [{ metaKey: true }, { ctrlKey: true }, { altKey: true }]) {
      for (const [key, code] of [['l', 'KeyL'], ['m', 'KeyM'], ['f', 'KeyF'], [']', 'BracketRight']] as const) {
        assert.equal(commandForKey(k(key, code, mod), ctx), null, `${JSON.stringify(mod)}+${key}`);
      }
    }
    // инструменты V / H / C работают и в плеере
    assert.deepEqual(commandForKey(k('c', 'KeyC'), ctx), { type: 'tool', tool: 'comment' });
  }
  // без плеера и активной карточки — ничего (как и прочие посторонние буквы)
  for (const [key, code] of [['l', 'KeyL'], ['m', 'KeyM'], ['f', 'KeyF'], [']', 'BracketRight'], ['[', 'BracketLeft']] as const) {
    assert.equal(commandForKey(k(key, code), free), null, key);
  }
  assert.deepEqual(commandForKey(k('1', 'Digit1', { metaKey: true }), lb), { type: 'fit' }, '⌘1 по-прежнему вписывает всё');
});

test('Esc слоями: поповер комментария в плеере → плеер → проигрывание; старые вызовы без lightboxOpen не меняются', () => {
  const base = { modalOpen: false, menuOpen: false, chatOpen: false, commentOpen: false, playing: false };
  assert.equal(escapeTarget({ ...base, commentOpen: true, lightboxOpen: true, playing: true }), 'comment');
  assert.equal(escapeTarget({ ...base, lightboxOpen: true, playing: true }), 'lightbox');
  assert.equal(escapeTarget({ ...base, playing: true }), 'playback');
  assert.equal(escapeTarget({ ...base, modalOpen: true, lightboxOpen: true }), 'modal');
  assert.equal(escapeTarget(base), null);
});

// ---------- версия в 4 местах (v1.3.0: осознанно обновлено с 1.2.0 на 1.3.0) ----------

test('версия 1.3.0 одна и та же: package.json, plugin.json, mcp_config.json, сервер (GET / и MCP)', async () => {
  const root = process.env.MB_ROOT || process.cwd();
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const plugin = JSON.parse(fs.readFileSync(path.join(root, 'plugin.json'), 'utf8'));
  const mcpArgs: string[] = JSON.parse(fs.readFileSync(path.join(root, 'mcp_config.json'), 'utf8')).mcpServers['motion-board'].args;
  assert.equal(pkg.version, '1.3.0');
  assert.equal(plugin.version, '1.3.0');
  assert.ok(mcpArgs.includes('--version=1.3.0'), mcpArgs.join(' '));
  const src = fs.readFileSync(path.join(root, 'server', 'index.ts'), 'utf8');
  assert.ok(!/version: '1\.1\.0'/.test(src), 'в сервере не осталось захардкоженной 1.1.0');

  const tmp = makeTmp('mb-v120-');
  const server = await startServer(path.join(tmp, 'data'));
  try {
    const health = await (await fetch(`${server.origin}/`)).json();
    assert.equal(health.version, '1.3.0');
    assert.equal(server.client.getServerVersion()?.version, '1.3.0');
  } finally {
    await server.stop();
    removeTmp(tmp);
  }
});
