// Pin geometry. A pin is stored as a point of the SOURCE FRAME (video / poster), in percent of the frame
// (0..100, origin top-left of the frame), NOT of the card's stage. This keeps it on the same spot of the
// picture in 16:9 and 9:16 cards, at any zoom and for any source format.
// Pure functions only: no DOM, no React.

export interface Size {
  w: number;
  h: number;
}

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export type FrameFit = 'cover' | 'contain';

export interface Pct {
  xPct: number;
  yPct: number;
}

// Same threshold the card uses to switch from «cover» to «contain + blurred backdrop» (|ln(src / card)| > 0.2)
export const ASPECT_MISMATCH_LOG_THRESHOLD = 0.2;

export function isAspectMismatch(srcAspect: number | null, stage: Size): boolean {
  if (srcAspect === null || !(srcAspect > 0) || !(stage.w > 0) || !(stage.h > 0)) return false;
  return Math.abs(Math.log(srcAspect / (stage.w / stage.h))) > ASPECT_MISMATCH_LOG_THRESHOLD;
}

// Where the source frame sits inside the stage, in stage pixels (what object-fit actually draws).
// 'contain' → the whole frame, letterboxed (rect lies inside the stage).
// 'cover'   → the frame fills the stage and is cropped (rect may be larger than the stage).
// Unknown source aspect → the frame is assumed to be the whole stage.
export function getFrameRect(stage: Size, srcAspect: number | null, fit: FrameFit): Rect {
  const full: Rect = { x: 0, y: 0, w: stage.w, h: stage.h };
  if (srcAspect === null || !(srcAspect > 0) || !(stage.w > 0) || !(stage.h > 0)) return full;
  const stageAspect = stage.w / stage.h;
  const fitByWidth = fit === 'contain' ? srcAspect >= stageAspect : srcAspect < stageAspect;
  const w = fitByWidth ? stage.w : stage.h * srcAspect;
  const h = fitByWidth ? stage.w / srcAspect : stage.h;
  return { x: (stage.w - w) / 2, y: (stage.h - h) / 2, w, h };
}

const round2 = (n: number): number => Math.round(n * 100) / 100;

// Click point (stage pixels) → point of the frame in percent. null if the click is outside the visible frame
// (letterbox / blurred margins): pins can only be placed on the frame itself.
export function stagePointToFramePct(pt: { x: number; y: number }, frame: Rect, stage: Size): Pct | null {
  const EPS = 0.5; // px
  const insideFrame =
    pt.x >= frame.x - EPS && pt.x <= frame.x + frame.w + EPS && pt.y >= frame.y - EPS && pt.y <= frame.y + frame.h + EPS;
  const insideStage = pt.x >= -EPS && pt.x <= stage.w + EPS && pt.y >= -EPS && pt.y <= stage.h + EPS;
  if (!insideFrame || !insideStage || frame.w <= 0 || frame.h <= 0) return null;
  const clamp = (n: number) => Math.min(100, Math.max(0, n));
  return {
    xPct: round2(clamp(((pt.x - frame.x) / frame.w) * 100)),
    yPct: round2(clamp(((pt.y - frame.y) / frame.h) * 100)),
  };
}

// Legacy pin (no pinSpace: percent of the CARD stage) → point of the frame, as the card draws it.
// Used by the theatre player (v1.2.0), whose stage differs from the card's, so the old pin lands on the same
// spot of the picture as on the card. A legacy pin on the blurred margin is clamped to the frame edge.
export function legacyStagePctToFramePct(p: Pct, cardStage: Size, srcAspect: number | null): Pct {
  const fit: FrameFit = isAspectMismatch(srcAspect, cardStage) ? 'contain' : 'cover';
  const frame = getFrameRect(cardStage, srcAspect, fit);
  const clamp = (n: number) => Math.min(100, Math.max(0, n));
  const x = (p.xPct / 100) * cardStage.w;
  const y = (p.yPct / 100) * cardStage.h;
  return {
    xPct: frame.w > 0 ? round2(clamp(((x - frame.x) / frame.w) * 100)) : 50,
    yPct: frame.h > 0 ? round2(clamp(((y - frame.y) / frame.h) * 100)) : 50,
  };
}

// Stored frame point → position inside the stage in percent (for CSS left/top of the pin layer).
// In 'cover' cards the frame is cropped; a pin that falls into the cropped part is clamped to the stage edge
// (`clamped: true`) so it never disappears.
export function frameToStagePct(framePct: Pct, frame: Rect, stage: Size): Pct & { clamped: boolean } {
  const px = frame.x + (framePct.xPct / 100) * frame.w;
  const py = frame.y + (framePct.yPct / 100) * frame.h;
  const cx = Math.min(stage.w, Math.max(0, px));
  const cy = Math.min(stage.h, Math.max(0, py));
  return {
    xPct: stage.w > 0 ? (cx / stage.w) * 100 : 50,
    yPct: stage.h > 0 ? (cy / stage.h) * 100 : 50,
    clamped: cx !== px || cy !== py,
  };
}
