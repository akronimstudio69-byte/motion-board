// v1.2.0: оверлей Safe Area для 9:16 (Reels / Shorts / TikTok). Рисуется внутри прямоугольника кадра,
// под пинами (z-index ниже .mb-pins-layer) и без pointer-events, поэтому пины и клики по сцене работают.
// Только вид: в board.json не пишется, RPC и SSE не шлёт.
import React from 'react';
import type { Rect, Size } from './framePin';
import { SAFE_AREA_9x16 } from './player';

const pct = (n: number) => `${Math.round(n * 10000) / 100}%`;

export const SafeAreaOverlay: React.FC<{ frame: Rect; stage: Size }> = ({ frame, stage }) => {
  const { top, bottom, left, right } = SAFE_AREA_9x16;
  return (
    <div
      className="mb-safe-area"
      aria-hidden="true"
      style={{
        left: pct(frame.x / Math.max(1, stage.w)),
        top: pct(frame.y / Math.max(1, stage.h)),
        width: pct(frame.w / Math.max(1, stage.w)),
        height: pct(frame.h / Math.max(1, stage.h)),
      }}
    >
      <div className="mb-safe-zone" style={{ left: 0, right: 0, top: 0, height: pct(top) }} />
      <div className="mb-safe-zone" style={{ left: 0, right: 0, bottom: 0, height: pct(bottom) }} />
      <div className="mb-safe-zone" style={{ left: 0, width: pct(left), top: pct(top), bottom: pct(bottom) }} />
      <div className="mb-safe-zone" style={{ right: 0, width: pct(right), top: pct(top), bottom: pct(bottom) }} />
      <div
        className="mb-safe-frame"
        style={{ left: pct(left), right: pct(right), top: pct(top), bottom: pct(bottom) }}
      />
    </div>
  );
};
