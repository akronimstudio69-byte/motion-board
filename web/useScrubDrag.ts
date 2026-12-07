// v1.2.0: drag-скраббер для карточки шота и театр-плеера.
// Зажал мышь на полосе и потянул — кадр и таймкод идут за курсором. Видео, игравшее до drag, на время drag
// ставится на паузу и после отпускания продолжает играть; тянули на паузе — остаётся на кадре.
// currentTime присваивается не чаще раза за кадр (requestAnimationFrame), чтобы не душить декодер.
// pointerdown и click гасятся (stopPropagation), иначе всплывший после отпускания click переключил бы
// Play/Pause или поставил бы пин в режиме C.
import React, { useRef } from 'react';

export interface ScrubDragOptions {
  getVideo: () => HTMLVideoElement | null;
  enabled: () => boolean; // false (например, инструмент «рука») — событие не перехватываем, холст панорамируется
  ratioToTime: (ratio: number, vid: HTMLVideoElement | null) => number;
  onBegin?: () => void;
  onPreview: (t: number) => void; // показать позицию сразу, не дожидаясь декодера
  onPending: (t: number) => void; // видео ещё не готово: применить, когда загрузятся метаданные
  onCommit?: (t: number, wasPlaying: boolean) => void;
}

export interface ScrubDragHandlers {
  onPointerDown: (e: React.PointerEvent<HTMLElement>) => void;
  onPointerMove: (e: React.PointerEvent<HTMLElement>) => void;
  onPointerUp: (e: React.PointerEvent<HTMLElement>) => void;
  onPointerCancel: (e: React.PointerEvent<HTMLElement>) => void;
  onClick: (e: React.MouseEvent<HTMLElement>) => void;
}

export function useScrubDrag(opts: ScrubDragOptions): ScrubDragHandlers {
  const optsRef = useRef(opts);
  optsRef.current = opts;
  const st = useRef<{ active: boolean; pointerId: number; wasPlaying: boolean; rect: DOMRect | null; raf: number; t: number }>({
    active: false,
    pointerId: -1,
    wasPlaying: false,
    rect: null,
    raf: 0,
    t: 0,
  });

  const apply = (t: number) => {
    const vid = optsRef.current.getVideo();
    if (vid && vid.readyState >= 1) {
      try {
        vid.currentTime = t;
      } catch {
        optsRef.current.onPending(t);
      }
    } else {
      optsRef.current.onPending(t);
    }
  };

  const seekTo = (clientX: number) => {
    const s = st.current;
    const rect = s.rect;
    if (!rect) return;
    const ratio = Math.min(1, Math.max(0, (clientX - rect.left) / Math.max(1, rect.width)));
    const t = optsRef.current.ratioToTime(ratio, optsRef.current.getVideo());
    s.t = t;
    optsRef.current.onPreview(t);
    if (!s.raf) {
      s.raf = window.requestAnimationFrame(() => {
        s.raf = 0;
        apply(s.t);
      });
    }
  };

  const finish = (e: React.PointerEvent<HTMLElement>, commit: boolean) => {
    const s = st.current;
    if (!s.active || e.pointerId !== s.pointerId) return;
    e.stopPropagation();
    s.active = false;
    if (s.raf) {
      window.cancelAnimationFrame(s.raf);
      s.raf = 0;
    }
    if (commit) seekTo(e.clientX);
    if (s.raf) {
      window.cancelAnimationFrame(s.raf);
      s.raf = 0;
    }
    apply(s.t);
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      // ignore
    }
    optsRef.current.onCommit?.(s.t, s.wasPlaying);
  };

  return {
    onPointerDown: (e) => {
      if (e.button !== 0) return;
      if (!optsRef.current.enabled()) return; // «рука»: пусть холст панорамируется
      e.stopPropagation();
      e.preventDefault();
      const s = st.current;
      s.active = true;
      s.pointerId = e.pointerId;
      s.rect = e.currentTarget.getBoundingClientRect();
      try {
        e.currentTarget.setPointerCapture(e.pointerId);
      } catch {
        // ignore
      }
      optsRef.current.onBegin?.();
      const vid = optsRef.current.getVideo();
      s.wasPlaying = Boolean(vid && !vid.paused && !vid.ended);
      if (vid && s.wasPlaying) vid.pause();
      seekTo(e.clientX);
    },
    onPointerMove: (e) => {
      const s = st.current;
      if (!s.active || e.pointerId !== s.pointerId) return;
      e.stopPropagation();
      seekTo(e.clientX);
    },
    onPointerUp: (e) => finish(e, true),
    onPointerCancel: (e) => finish(e, false),
    onClick: (e) => e.stopPropagation(),
  };
}
