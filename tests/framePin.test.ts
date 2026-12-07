import test from 'node:test';
import assert from 'node:assert/strict';
import {
  frameToStagePct,
  getFrameRect,
  isAspectMismatch,
  stagePointToFramePct,
  type Size,
} from '../web/framePin';

const STAGE_16x9: Size = { w: 480, h: 270 };
const STAGE_9x16: Size = { w: 270, h: 480 };
const SRC_16x9 = 16 / 9;
const SRC_9x16 = 9 / 16;

const close = (a: number, b: number, eps = 0.02) => assert.ok(Math.abs(a - b) <= eps, `${a} ≉ ${b}`);

// Same frame point (25%, 20%) of the source, drawn in different cards
const PIN = { xPct: 25, yPct: 20 };

test('16:9 source in 16:9 card: frame fills the stage, pin = same percent', () => {
  const fit = isAspectMismatch(SRC_16x9, STAGE_16x9) ? 'contain' : 'cover';
  const rect = getFrameRect(STAGE_16x9, SRC_16x9, fit);
  assert.deepEqual(rect, { x: 0, y: 0, w: 480, h: 270 });
  const s = frameToStagePct(PIN, rect, STAGE_16x9);
  close(s.xPct, 25);
  close(s.yPct, 20);
  assert.equal(s.clamped, false);
  // click → frame
  assert.deepEqual(stagePointToFramePct({ x: 120, y: 54 }, rect, STAGE_16x9), PIN);
});

test('16:9 source in 9:16 card: whole frame, centered, letterboxed top/bottom', () => {
  assert.equal(isAspectMismatch(SRC_16x9, STAGE_9x16), true);
  const rect = getFrameRect(STAGE_9x16, SRC_16x9, 'contain');
  close(rect.w, 270);
  close(rect.h, 151.875);
  close(rect.y, (480 - 151.875) / 2);
  const s = frameToStagePct(PIN, rect, STAGE_9x16);
  close(s.xPct, 25);
  close(s.yPct, ((480 - 151.875) / 2 + 0.2 * 151.875) / 4.8); // ≈ 40.5, not 20
  // round trip: stage px → frame % gives the stored pin back
  const back = stagePointToFramePct({ x: (s.xPct / 100) * 270, y: (s.yPct / 100) * 480 }, rect, STAGE_9x16);
  assert.ok(back);
  close(back.xPct, 25);
  close(back.yPct, 20);
  // click on the blurred margin (above the frame) is rejected
  assert.equal(stagePointToFramePct({ x: 100, y: 10 }, rect, STAGE_9x16), null);
});

test('9:16 source in 16:9 card: whole frame, centered, pillarboxed left/right', () => {
  assert.equal(isAspectMismatch(SRC_9x16, STAGE_16x9), true);
  const rect = getFrameRect(STAGE_16x9, SRC_9x16, 'contain');
  close(rect.h, 270);
  close(rect.w, 151.875);
  close(rect.x, (480 - 151.875) / 2);
  const s = frameToStagePct(PIN, rect, STAGE_16x9);
  close(s.xPct, ((480 - 151.875) / 2 + 0.25 * 151.875) / 4.8);
  close(s.yPct, 20);
  assert.equal(stagePointToFramePct({ x: 10, y: 100 }, rect, STAGE_16x9), null);
  const back = stagePointToFramePct({ x: (s.xPct / 100) * 480, y: (s.yPct / 100) * 270 }, rect, STAGE_16x9);
  assert.ok(back);
  close(back.xPct, 25);
  close(back.yPct, 20);
});

test('cover crop: a pin in the cropped part is clamped to the stage edge, a visible one is exact', () => {
  // 4:3 source in a 16:9 card (ratio diff within the threshold → cover, top/bottom cropped)
  const src = 1.5;
  assert.equal(isAspectMismatch(src, STAGE_16x9), false);
  const rect = getFrameRect(STAGE_16x9, src, 'cover');
  close(rect.w, 480);
  close(rect.h, 320);
  assert.equal(frameToStagePct({ xPct: 50, yPct: 50 }, rect, STAGE_16x9).clamped, false);
  const cropped = frameToStagePct({ xPct: 50, yPct: 2 }, rect, STAGE_16x9);
  assert.equal(cropped.clamped, true);
  assert.equal(cropped.yPct, 0);
});

test('unknown source aspect: frame = whole stage', () => {
  assert.deepEqual(getFrameRect(STAGE_9x16, null, 'cover'), { x: 0, y: 0, w: 270, h: 480 });
});
