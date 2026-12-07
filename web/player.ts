// v1.2.0 «Режиссёрский просмотр»: чистые функции плеера (без DOM и React, проверяются в tests/v120.test.ts).
// Покадровый шаг и ±1 с в границах клипа, скорость, порог остановки на clipEndSec, Loop против очереди
// Play Scene / Play All, номер кадра и зоны Safe Area для 9:16.

export const DEFAULT_FPS = 30;

// Команды, которые App передаёт активной карточке или театр-плееру (по горячим клавишам)
export interface PlayerApi {
  step: (deltaFrames: number, deltaSec: number) => void;
  togglePlay?: () => void;
}

// Микро-смещение после кадра: без него H.264 в Chromium из-за погрешности float иногда «прилипает» к предыдущему кадру
export const FRAME_EPS = 0.001;

export const PLAYBACK_RATES = [0.5, 1, 1.5, 2] as const;
export type PlaybackRate = (typeof PLAYBACK_RATES)[number];

export function effectiveFps(fps: number | undefined | null): number {
  const n = Number(fps);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_FPS;
}

// Границы клипа в секундах МЕДИА-файла. Для шота-нарезки из общего MP4 — [clipStartSec, clipEndSec],
// иначе [0, длительность файла]; пока длительность неизвестна — номинальная длительность шота.
export interface ClipBounds {
  clipStart: number;
  clipEnd?: number; // clipEndSec шота, если задан
  duration?: number; // длительность медиа-файла, если уже известна
  nominalDur: number; // endSec − startSec шота
}

export function clipEffEnd(b: ClipBounds): number {
  const nat = b.duration !== undefined && Number.isFinite(b.duration) && b.duration > 0 ? b.duration : undefined;
  if (b.clipEnd !== undefined) return nat !== undefined ? Math.min(b.clipEnd, nat) : b.clipEnd;
  return nat !== undefined ? nat : b.clipStart + b.nominalDur;
}

export function clipSpan(b: ClipBounds): number {
  return Math.max(0.05, clipEffEnd(b) - b.clipStart);
}

// Последняя допустимая позиция для покадрового шага: у нарезки из общего MP4 — последний кадр ДО clipEndSec
// (ровно clipEndSec — это уже первый кадр следующего шота).
export function lastFrameTime(b: ClipBounds, fps: number): number {
  const end = clipEffEnd(b);
  if (b.clipEnd === undefined) return end;
  return Math.max(b.clipStart, end - 1 / effectiveFps(fps) + FRAME_EPS);
}

export function clampToClip(t: number, b: ClipBounds, fps: number): number {
  const lo = b.clipStart;
  const hi = Math.max(lo, lastFrameTime(b, fps));
  if (!Number.isFinite(t)) return lo;
  return Math.min(hi, Math.max(lo, t));
}

// Шаг: deltaFrames кадров (←/→) или deltaSec секунд (Shift+←/→). Возвращает целевое время медиа.
export function stepTarget(cur: number, deltaFrames: number, deltaSec: number, fps: number, b: ClipBounds): number {
  const f = effectiveFps(fps);
  let t: number;
  if (deltaSec) {
    t = cur + deltaSec;
  } else {
    const frame = Math.round(cur * f) + deltaFrames;
    t = frame / f + FRAME_EPS;
  }
  return clampToClip(t, b, f);
}

// Доля полосы скраббера (0..1) → время медиа внутри клипа
export function ratioToClipTime(ratio: number, b: ClipBounds): number {
  const r = Math.min(1, Math.max(0, Number.isFinite(ratio) ? ratio : 0));
  return b.clipStart + r * clipSpan(b);
}

export function clipProgress(t: number, b: ClipBounds): number {
  return Math.min(1, Math.max(0, (t - b.clipStart) / clipSpan(b)));
}

// Номер кадра внутри шота (с 0) и число кадров шота
export function frameInClip(t: number, b: ClipBounds, fps: number): { frame: number; total: number } {
  const f = effectiveFps(fps);
  const frame = Math.max(0, Math.round((t - b.clipStart) * f - FRAME_EPS * f));
  const total = Math.max(1, Math.round(clipSpan(b) * f));
  return { frame: Math.min(frame, total), total };
}

// Скорость: следующая/предыдущая из списка; неизвестная скорость — ближайшая
export function nextRate(rate: number, dir: 1 | -1): PlaybackRate {
  const rates: readonly number[] = PLAYBACK_RATES;
  let idx = rates.indexOf(rate);
  if (idx === -1) {
    idx = 1;
    rates.forEach((r, i) => {
      if (Math.abs(r - rate) < Math.abs(rates[idx] - rate)) idx = i;
    });
  }
  const next = Math.min(PLAYBACK_RATES.length - 1, Math.max(0, idx + dir));
  return PLAYBACK_RATES[next];
}

export function formatRate(rate: number): string {
  return `${String(rate).replace('.', ',')}×`;
}

// Запас до clipEndSec, с которого rAF останавливает шот: один кадр rAF (~16 мс) на 2× двигает медиа на ~33 мс
export function clipStopLead(rate: number): number {
  const r = Number.isFinite(rate) && rate > 0 ? rate : 1;
  return Math.max(0.012, 0.016 * r);
}

// Loop действует только на одиночный шот. В очереди Play Scene / «Весь ролик» он временно не действует
// (иначе очередь застряла бы на первом шоте); тумблер при этом не выключается.
export function shouldLoopShot(loop: boolean, queueActive: boolean): boolean {
  return loop && !queueActive;
}

// Safe Area для Reels / Shorts / TikTok по кадру 1080 × 1920: доли кадра, закрытые интерфейсом площадки
export const SAFE_AREA_9x16 = {
  top: 250 / 1920,
  bottom: 420 / 1920,
  left: 60 / 1080,
  right: 160 / 1080,
} as const;
