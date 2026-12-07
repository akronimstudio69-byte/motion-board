// v1.2.0 «Режиссёрский просмотр»: крупный театр-плеер поверх холста.
// Один живой <video> на всё окно: пока плеер открыт, карточки на холсте декодеры не держат (App: videoSuspended).
// Пины считаются через web/framePin.ts по реальному размеру сцены плеера (ResizeObserver) и хранятся в процентах
// КАДРА (pinSpace: 'frame'), поэтому пин из плеера стоит на том же месте кадра, что и на карточке холста.
// Сохранение комментариев идёт через общие обработчики App (handleSaveDraftComment / handleSaveEditComment):
// при ошибке сервера черновик не теряется и здесь.
import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  formatShotRange,
  formatTimecode,
  type AspectRatio,
  type ShotComment,
  type ShotEntry,
  type ShotStatus,
  type ToolMode,
} from '../server/types';
import {
  IconChanges,
  IconCheck,
  IconChevronLeft,
  IconChevronRight,
  IconClose,
  IconComment,
  IconFrameBack,
  IconFrameForward,
  IconLoop,
  IconMute,
  IconPause,
  IconPlay,
  IconSafeArea,
  IconVolume,
} from './icons';
import {
  frameToStagePct,
  getFrameRect,
  isAspectMismatch,
  legacyStagePctToFramePct,
  stagePointToFramePct,
  type Pct,
  type Size,
} from './framePin';
import { HORIZONTAL_STAGE_H, HORIZONTAL_STAGE_W, VERTICAL_STAGE_H, VERTICAL_STAGE_W } from './layout';
import {
  PLAYBACK_RATES,
  clipProgress,
  clipStopLead,
  effectiveFps,
  formatRate,
  frameInClip,
  lastFrameTime,
  ratioToClipTime,
  stepTarget,
  type ClipBounds,
  type PlayerApi,
} from './player';
import { useScrubDrag } from './useScrubDrag';
import { SafeAreaOverlay } from './SafeArea';
import type { DraftCommentState } from './ShotCard';
import { InlineTextEdit } from './InlineEdit';
import { ResolutionBlock, ResolutionNote } from './Resolution';

const STAGE_PAD = 14; // поля вокруг кадра внутри области сцены (клик по ним — закрыть плеер)

interface Props {
  shot: ShotEntry;
  position: { index: number; total: number };
  defaultAspect: AspectRatio;
  serverOrigin: string;
  fps: number;
  comments: ShotComment[];
  nextCommentNumber: number;
  activeTool: ToolMode;
  autoPlay: boolean;
  playbackRate: number;
  muted: boolean;
  loop: boolean;
  safeArea: boolean;
  onSetRate: (rate: number) => void;
  onToggleLoop: () => void;
  onToggleMute: () => void;
  onToggleSafeArea: () => void;
  onTogglePinMode: () => void;
  draftComment: DraftCommentState | null;
  draftText: string;
  editingCommentId: string | null;
  editingText: string;
  onOpenDraftComment: (draft: DraftCommentState) => void;
  onDraftTextChange: (val: string) => void;
  onSaveDraftComment: (markChangesRequested: boolean) => void;
  onCancelDraftComment: () => void;
  onOpenEditComment: (c: ShotComment) => void;
  onEditTextChange: (val: string) => void;
  onSaveEditComment: (commentId: string) => void;
  onToggleResolveComment: (c: ShotComment) => void;
  onDeleteComment: (commentId: string) => void;
  onCloseEditComment: () => void;
  onSetStatus: (shotId: string, status: ShotStatus) => void;
  onPrev: ((wasPlaying: boolean) => void) | null;
  onNext: ((wasPlaying: boolean) => void) | null;
  onClose: () => void;
  onNotify: (msg: string) => void;
  onRegisterApi: (api: PlayerApi | null) => void;
  // v1.3.0: правка реплики диктора двойным кликом (как на карточке)
  editingVoice?: boolean;
  editingVoiceInitial?: string;
  onStartEditVoice?: () => void;
  onSaveVoice?: (text: string) => void;
  onCancelEditVoice?: () => void;
}

const abs = (origin: string, url?: string) => (url ? (url.startsWith('http') ? url : `${origin}${url}`) : '');
const round2 = (n: number) => Number(n.toFixed(2));

export const Lightbox: React.FC<Props> = (p) => {
  const { shot, fps, playbackRate, muted, loop } = p;
  const aspect = shot.aspect || p.defaultAspect;
  const isVertical = aspect === '9:16';
  const cardStage: Size = isVertical
    ? { w: VERTICAL_STAGE_W, h: VERTICAL_STAGE_H }
    : { w: HORIZONTAL_STAGE_W, h: HORIZONTAL_STAGE_H };

  const hasVideo = Boolean(shot.videoUrl && shot.videoExists !== false);
  const videoUrl = hasVideo ? abs(p.serverOrigin, shot.videoUrl) : '';
  const [posterFailed, setPosterFailed] = useState(false);
  const hasPoster = Boolean(shot.posterUrl && shot.posterExists !== false && !posterFailed);
  const posterUrl = hasPoster ? abs(p.serverOrigin, shot.posterUrl) : '';

  const clipStart = shot.clipStartSec ?? 0;
  const clipEnd = shot.clipEndSec;
  const nominalDur = Math.max(0.2, shot.endSec - shot.startSec);
  const f = effectiveFps(fps);

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const pendingSeekRef = useRef<number | null>(null);
  const desiredTimeRef = useRef<number | null>(null);
  const autoPlayRef = useRef<boolean>(p.autoPlay);
  const rateRef = useRef(playbackRate);
  const mutedRef = useRef(muted);
  const loopRef = useRef(loop);
  rateRef.current = playbackRate;
  mutedRef.current = muted;
  loopRef.current = loop; // в плеере очереди нет: Loop действует всегда

  const [wrap, setWrap] = useState<Size>({ w: 0, h: 0 });
  const [srcAspect, setSrcAspect] = useState<number | null>(null);
  const [duration, setDuration] = useState<number | undefined>(undefined);
  const [curTime, setCurTime] = useState<number>(clipStart);
  const [playing, setPlaying] = useState(false);
  const [ready, setReady] = useState(false);
  const [decodeError, setDecodeError] = useState<string | null>(null);
  const [hover, setHover] = useState<{ ratio: number; t: number } | null>(null);
  const [markChangesOnSave, setMarkChangesOnSave] = useState(true);

  const bounds: ClipBounds = { clipStart, clipEnd, duration, nominalDur };

  // Реальный размер области сцены → прямоугольник сцены (формат кадра, вписан целиком)
  useLayoutEffect(() => {
    const el = wrapRef.current;
    if (!el) return undefined;
    const measure = () => setWrap({ w: el.clientWidth, h: el.clientHeight });
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const stageAspect = srcAspect ?? (isVertical ? 9 / 16 : 16 / 9);
  const avail: Size = { w: Math.max(40, wrap.w - STAGE_PAD * 2), h: Math.max(40, wrap.h - STAGE_PAD * 2) };
  const stageRect = getFrameRect(avail, stageAspect, 'contain');
  const stageSize: Size = { w: Math.max(1, stageRect.w), h: Math.max(1, stageRect.h) };
  const mismatch = isAspectMismatch(srcAspect, stageSize);
  const frameRect = getFrameRect(stageSize, srcAspect, mismatch ? 'contain' : 'cover');

  // Пин → точка кадра → позиция на сцене плеера. Старый пин (без pinSpace) — процент рамки КАРТОЧКИ: сначала в кадр.
  const pinFramePct = (c: { xPct?: number; yPct?: number; pinSpace?: 'frame' }): Pct => {
    const pt = { xPct: c.xPct ?? 50, yPct: c.yPct ?? 50 };
    return c.pinSpace === 'frame' ? pt : legacyStagePctToFramePct(pt, cardStage, srcAspect);
  };
  const pinStagePos = (c: { xPct?: number; yPct?: number; pinSpace?: 'frame' }): Pct =>
    frameToStagePct(pinFramePct(c), frameRect, stageSize);

  // ---------- управление видео ----------
  useEffect(() => {
    const vid = videoRef.current;
    if (!vid) return;
    vid.defaultPlaybackRate = playbackRate;
    vid.playbackRate = playbackRate;
    vid.muted = muted;
  }, [playbackRate, muted, videoUrl]);

  const play = useCallback(() => {
    const vid = videoRef.current;
    if (!vid) return;
    if (vid.currentTime < clipStart - 0.04 || vid.currentTime >= lastFrameTime(bounds, f) - 0.002) {
      try {
        vid.currentTime = clipStart;
      } catch {
        // ignore
      }
    }
    vid.playbackRate = rateRef.current;
    vid.muted = mutedRef.current;
    void vid.play().catch((err: unknown) => {
      const name = (err as { name?: string })?.name || '';
      if (name === 'NotAllowedError') p.onNotify('Браузер заблокировал звук — нажмите Play ещё раз');
      else if (name === 'NotSupportedError') setDecodeError('Формат кодека не поддерживается (нужен MP4 H.264 yuv420p)');
    });
  }, [clipStart, clipEnd, duration, nominalDur, f]);

  const togglePlay = useCallback(() => {
    const vid = videoRef.current;
    if (!vid || !hasVideo) return;
    if (vid.paused || vid.ended) play();
    else vid.pause();
  }, [hasVideo, play]);

  const seekTo = (t: number) => {
    const vid = videoRef.current;
    setCurTime(t);
    if (vid && vid.readyState >= 1) {
      try {
        vid.currentTime = t;
      } catch {
        pendingSeekRef.current = t;
      }
    } else {
      pendingSeekRef.current = t;
    }
  };

  const step = useCallback(
    (deltaFrames: number, deltaSec: number) => {
      const vid = videoRef.current;
      if (!vid || !hasVideo) return;
      if (!vid.paused) vid.pause();
      const base =
        vid.readyState < 1
          ? pendingSeekRef.current ?? clipStart
          : vid.seeking && desiredTimeRef.current !== null
            ? desiredTimeRef.current
            : vid.currentTime;
      const target = stepTarget(base, deltaFrames, deltaSec, f, bounds);
      desiredTimeRef.current = target;
      seekTo(target);
    },
    [hasVideo, clipStart, clipEnd, duration, nominalDur, f]
  );

  const apiRef = useRef<PlayerApi>({ step: () => undefined });
  apiRef.current = { step, togglePlay };
  useEffect(() => {
    p.onRegisterApi({ step: (a, b) => apiRef.current.step(a, b), togglePlay: () => apiRef.current.togglePlay?.() });
    return () => p.onRegisterApi(null);
  }, []);

  // Плавный таймкод и точная остановка на clipEndSec (порог растёт со скоростью); Loop — сразу на clipStart
  useEffect(() => {
    if (!playing) return undefined;
    let raf = 0;
    const tick = () => {
      const vid = videoRef.current;
      if (vid && !vid.paused) {
        const t = vid.currentTime;
        setCurTime(t);
        if (clipEnd !== undefined && t >= clipEnd - clipStopLead(rateRef.current)) {
          if (loopRef.current) {
            vid.currentTime = clipStart;
          } else {
            vid.pause();
            const last = lastFrameTime(bounds, f);
            vid.currentTime = last;
            setCurTime(last);
            return;
          }
        }
      }
      raf = window.requestAnimationFrame(tick);
    };
    raf = window.requestAnimationFrame(tick);
    return () => window.cancelAnimationFrame(raf);
  }, [playing, clipStart, clipEnd, f]);

  const handleMetadata = () => {
    const vid = videoRef.current;
    if (!vid) return;
    setReady(true);
    vid.playbackRate = rateRef.current;
    vid.muted = mutedRef.current;
    if (vid.videoWidth > 0 && vid.videoHeight > 0) setSrcAspect(vid.videoWidth / vid.videoHeight);
    if (Number.isFinite(vid.duration) && vid.duration > 0) setDuration(vid.duration);
    const start = pendingSeekRef.current ?? clipStart;
    pendingSeekRef.current = null;
    try {
      vid.currentTime = start;
    } catch {
      // ignore
    }
    setCurTime(start);
    if (autoPlayRef.current) {
      autoPlayRef.current = false;
      play();
    }
  };

  const handleEnded = () => {
    const vid = videoRef.current;
    if (vid && loopRef.current) {
      vid.currentTime = clipStart;
      void vid.play().catch(() => undefined);
    }
  };

  // Стоп-кадр для пина/комментария: точная секунда паузы (в плеере кадр всегда виден, даже на 0.00 с)
  const capture = (): { timecodeSec?: number; clipOffsetSec?: number } => {
    const vid = videoRef.current;
    if (!vid || !hasVideo || vid.readyState < 1) return {};
    const cur = vid.currentTime;
    return {
      timecodeSec: round2(shot.startSec + Math.max(0, cur - clipStart)),
      clipOffsetSec: round2(cur),
    };
  };

  const pauseForComment = () => {
    const vid = videoRef.current;
    if (vid && !vid.paused) vid.pause();
  };

  const seekToComment = (c: ShotComment) => {
    if (!hasVideo || c.clipOffsetSec === undefined) return;
    pauseForComment();
    seekTo(c.clipOffsetSec);
  };

  const handleStageClick = (e: React.MouseEvent<HTMLDivElement>) => {
    e.stopPropagation();
    if (p.activeTool === 'hand') return;
    if (p.activeTool === 'comment') {
      pauseForComment();
      const rect = e.currentTarget.getBoundingClientRect();
      const point = {
        x: ((e.clientX - rect.left) / Math.max(1, rect.width)) * stageSize.w,
        y: ((e.clientY - rect.top) / Math.max(1, rect.height)) * stageSize.h,
      };
      const framePct = stagePointToFramePct(point, frameRect, stageSize);
      if (!framePct) {
        p.onNotify('Пин можно поставить только на кадр, а не на поля');
        return;
      }
      setMarkChangesOnSave(true);
      p.onOpenDraftComment({
        shotId: shot.id,
        kind: 'pin',
        xPct: framePct.xPct,
        yPct: framePct.yPct,
        pinSpace: 'frame',
        ...capture(),
      });
      return;
    }
    togglePlay();
  };

  const scrub = useScrubDrag({
    getVideo: () => videoRef.current,
    enabled: () => hasVideo,
    ratioToTime: (ratio) => ratioToClipTime(ratio, bounds),
    onPreview: (t) => setCurTime(t),
    onPending: (t) => {
      pendingSeekRef.current = t;
    },
    onCommit: (_t, wasPlaying) => {
      if (wasPlaying) {
        const vid = videoRef.current;
        if (vid) void vid.play().catch(() => undefined);
      }
    },
  });

  const updateHover = (e: React.PointerEvent<HTMLElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const ratio = Math.min(1, Math.max(0, (e.clientX - rect.left) / Math.max(1, rect.width)));
    setHover({ ratio, t: ratioToClipTime(ratio, bounds) });
  };

  // ---------- вид ----------
  const progress = clipProgress(curTime, bounds);
  const globalSec = shot.startSec + Math.max(0, curTime - clipStart);
  const { frame, total } = frameInClip(curTime, bounds, f);
  const hoverFrame = hover ? frameInClip(hover.t, bounds, f) : null;
  const showFrameNo = !playing;

  const pinComments = p.comments.filter((c) => c.kind === 'pin' && c.xPct !== undefined && c.yPct !== undefined);
  const myDraft = p.draftComment?.shotId === shot.id ? p.draftComment : null;
  const editingComment = p.comments.find((c) => c.id === p.editingCommentId) || null;
  const narrow = stageSize.w < 560;

  const popoverStyle = (pos: Pct | null): React.CSSProperties => {
    if (!pos || narrow) {
      return { left: '50%', top: '50%', transform: 'translate(-50%, -50%)', transformOrigin: '50% 50%' };
    }
    const flipLeft = pos.xPct > 62;
    return {
      left: `${pos.xPct}%`,
      top: `${Math.min(82, Math.max(18, pos.yPct))}%`,
      transform: flipLeft ? 'translate(calc(-100% - 16px), -50%)' : 'translate(16px, -50%)',
      transformOrigin: flipLeft ? '100% 50%' : '0 50%',
    };
  };

  const draftPos = myDraft && myDraft.kind === 'pin' && myDraft.xPct !== undefined ? pinStagePos(myDraft) : null;

  return (
    <div
      className="mb-lightbox"
      role="dialog"
      aria-label={`Театр-плеер: ${shot.id}`}
      onPointerDown={(e) => e.stopPropagation()}
      onClick={(e) => {
        if (e.target === e.currentTarget) p.onClose();
      }}
    >
      {/* ШАПКА: ID, таймкод, сцена, статус, предыдущий/следующий, закрыть */}
      <header className="mb-lb-header">
        <div className="mb-lb-title">
          <span className="mb-shot-id">{shot.id}</span>
          <span className="mb-shot-timecode">{formatShotRange(shot.startSec, shot.endSec)}</span>
          {shot.sceneTitle && <span className="mb-lb-scene">{shot.sceneTitle}</span>}
        </div>
        <div className="mb-lb-header-actions">
          <div className="mb-status-actions">
            <button
              type="button"
              className={`mb-status-btn ${shot.status === 'approved' ? 'active-approved' : ''}`}
              onClick={() => p.onSetStatus(shot.id, shot.status === 'approved' ? 'draft' : 'approved')}
              title="Одобрить шот (approved)"
            >
              <IconCheck size={12} />
              <span className="mb-hide-narrow">Одобрено</span>
              <span className="mb-show-narrow">OK</span>
            </button>
            <button
              type="button"
              className={`mb-status-btn ${shot.status === 'changes_requested' ? 'active-changes' : ''}`}
              onClick={() =>
                p.onSetStatus(shot.id, shot.status === 'changes_requested' ? 'draft' : 'changes_requested')
              }
              title="Отправить на доработку (changes_requested)"
            >
              <IconChanges size={12} />
              <span className="mb-hide-narrow">На доработку</span>
              <span className="mb-show-narrow">Правки</span>
            </button>
          </div>
          <span className="mb-divider-v" />
          <button
            type="button"
            className="mb-lb-icon-btn"
            disabled={!p.onPrev}
            onClick={() => p.onPrev?.(playing)}
            title="Предыдущий шот"
          >
            <IconChevronLeft size={15} />
          </button>
          <span className="mb-lb-counter">
            {p.position.index + 1} / {p.position.total}
          </span>
          <button
            type="button"
            className="mb-lb-icon-btn"
            disabled={!p.onNext}
            onClick={() => p.onNext?.(playing)}
            title="Следующий шот"
          >
            <IconChevronRight size={15} />
          </button>
          <span className="mb-divider-v" />
          <button type="button" className="mb-lb-icon-btn mb-lb-close" onClick={p.onClose} title="Закрыть (Esc)">
            <IconClose size={15} />
          </button>
        </div>
      </header>

      <div className="mb-lb-main">
        {/* СЦЕНА: крупный кадр во всю доступную высоту */}
        <div
          ref={wrapRef}
          className="mb-lb-stage-wrap"
          onClick={(e) => {
            if (e.target === e.currentTarget) p.onClose();
          }}
        >
          <div
            className="mb-lb-stage"
            style={{
              left: STAGE_PAD + stageRect.x,
              top: STAGE_PAD + stageRect.y,
              width: stageSize.w,
              height: stageSize.h,
              cursor: p.activeTool === 'comment' ? 'crosshair' : p.activeTool === 'hand' ? 'default' : 'pointer',
            }}
            onClick={handleStageClick}
          >
            <div className="mb-lb-clip">
              {hasVideo ? (
                <video
                  ref={videoRef}
                  className="mb-lb-video"
                  style={{ objectFit: mismatch ? 'contain' : 'cover' }}
                  src={videoUrl}
                  poster={posterUrl || undefined}
                  preload="auto"
                  playsInline
                  onLoadedMetadata={handleMetadata}
                  onPlay={() => setPlaying(true)}
                  onPause={() => setPlaying(false)}
                  onTimeUpdate={() => {
                    const vid = videoRef.current;
                    if (vid && vid.paused) setCurTime(vid.currentTime);
                  }}
                  onSeeked={() => {
                    desiredTimeRef.current = null;
                    const vid = videoRef.current;
                    if (vid && vid.paused) setCurTime(vid.currentTime);
                  }}
                  onEnded={handleEnded}
                  onError={() => setDecodeError('Видео не декодируется в Chromium (проверьте H.264 yuv420p)')}
                />
              ) : hasPoster ? (
                <img
                  className="mb-lb-video"
                  src={posterUrl}
                  alt={shot.id}
                  draggable={false}
                  onLoad={(e) => {
                    const img = e.currentTarget;
                    if (img.naturalWidth > 0 && img.naturalHeight > 0) setSrcAspect(img.naturalWidth / img.naturalHeight);
                  }}
                  onError={() => setPosterFailed(true)}
                />
              ) : (
                <div className="mb-empty-frame">
                  <strong className="mb-empty-title">{shot.id} · Черновик шота</strong>
                  <span className="mb-empty-sub">
                    {shot.videoPath && shot.videoExists === false
                      ? `Ожидает рендера: ${shot.videoPath}`
                      : `Видеофайл ещё не привязан (${aspect})`}
                  </span>
                </div>
              )}

              {p.safeArea && isVertical && <SafeAreaOverlay frame={frameRect} stage={stageSize} />}

              {decodeError && (
                <div className="mb-video-error-banner">
                  <strong>⚠ {shot.id}</strong>
                  <span>{decodeError}</span>
                </div>
              )}

              {hasVideo && !playing && ready && !decodeError && p.activeTool !== 'comment' && (
                <div className="mb-lb-play-hint">
                  <div className="mb-play-circle">
                    <IconPlay size={20} />
                  </div>
                </div>
              )}
            </div>

            {/* ПИНЫ: тот же слой и те же классы, что на карточке (z-index 30, над Safe Area) */}
            <div className="mb-pins-layer">
              {pinComments.map((pin) => {
                const pos = pinStagePos(pin);
                return (
                  <React.Fragment key={pin.id}>
                    <button
                      type="button"
                      className={`mb-pin-badge ${pin.resolved ? 'resolved' : ''}`}
                      style={{ left: `${pos.xPct}%`, top: `${pos.yPct}%` }}
                      onClick={(e) => {
                        e.stopPropagation();
                        seekToComment(pin);
                        p.onOpenEditComment(pin);
                      }}
                      title={`#${pin.number}${pin.timecodeSec !== undefined ? ` @ ${formatTimecode(pin.timecodeSec)}` : ''}: ${pin.comment}`}
                    >
                      {pin.number}
                    </button>
                    {editingComment?.id === pin.id && (
                      <div className="mb-pin-popover" style={popoverStyle(pos)} onClick={(e) => e.stopPropagation()}>
                        {renderEdit(pin)}
                      </div>
                    )}
                  </React.Fragment>
                );
              })}

              {myDraft && (
                <>
                  {draftPos && (
                    <div className="mb-pin-badge draft" style={{ left: `${draftPos.xPct}%`, top: `${draftPos.yPct}%` }}>
                      {p.nextCommentNumber}
                    </div>
                  )}
                  <div className="mb-pin-popover" style={popoverStyle(draftPos)} onClick={(e) => e.stopPropagation()}>
                    {renderDraft()}
                  </div>
                </>
              )}

              {editingComment && editingComment.kind === 'note' && (
                <div className="mb-pin-popover" style={popoverStyle(null)} onClick={(e) => e.stopPropagation()}>
                  {renderEdit(editingComment)}
                </div>
              )}
            </div>
          </div>
        </div>

        {/* БОКОВАЯ ПАНЕЛЬ: реплика, теги, комментарии шота */}
        <aside className="mb-lb-side">
          {p.editingVoice && p.onSaveVoice ? (
            <InlineTextEdit
              value={p.editingVoiceInitial ?? shot.voiceLine}
              multiline
              className="mb-voice-edit"
              placeholder="Добавить реплику…"
              ariaLabel={`Реплика диктора ${shot.id}`}
              maxLength={2000}
              onSave={p.onSaveVoice}
              onCancel={() => p.onCancelEditVoice?.()}
            />
          ) : (
            <p
              className={`mb-voice-line ${!shot.voiceLine ? 'empty' : ''}`}
              onDoubleClick={(e) => {
                if (!p.onStartEditVoice) return;
                e.stopPropagation();
                p.onStartEditVoice();
              }}
              title={p.onStartEditVoice ? 'Двойной клик — править реплику' : undefined}
            >
              {shot.voiceLine ? `«${shot.voiceLine}»` : 'Без реплики диктора (SFX / пауза)'}
            </p>
          )}
          {shot.notes && <div className="mb-shot-notes">{shot.notes}</div>}
          {shot.tags.length > 0 && (
            <div className="mb-tags-list">
              {shot.tags.map((tag) => (
                <span key={tag} className="mb-tech-tag">
                  {tag}
                </span>
              ))}
            </div>
          )}
          <div className="mb-lb-side-head">
            <span>Комментарии · {p.comments.length}</span>
            <button
              type="button"
              className="mb-add-note-btn"
              style={{ marginLeft: 0 }}
              onClick={() => {
                pauseForComment();
                setMarkChangesOnSave(true);
                p.onOpenDraftComment({ shotId: shot.id, kind: 'note', ...capture() });
              }}
              title="Текстовый комментарий к шоту (с секундой паузы)"
            >
              <IconComment size={12} />
              <span>Коммент</span>
            </button>
          </div>
          {p.comments.length === 0 ? (
            <div className="mb-lb-empty-note">Пин: режим C или кнопка «Пин», затем клик по кадру.</div>
          ) : (
            <div className="mb-card-comments-list" style={{ borderTop: 'none', paddingTop: 0 }}>
              {p.comments.map((c) => (
                <button
                  key={c.id}
                  type="button"
                  className={`mb-comment-row-chip ${c.resolved ? 'resolved' : ''}`}
                  onClick={() => {
                    seekToComment(c);
                    p.onOpenEditComment(c);
                  }}
                  title={c.clipOffsetSec !== undefined ? 'Перемотать на кадр комментария' : undefined}
                >
                  <span className="mb-cmt-num">#{c.number}</span>
                  {c.timecodeSec !== undefined && <span className="mb-cmt-tc">@ {formatTimecode(c.timecodeSec)}</span>}
                  <span style={{ flex: 1 }}>
                    {c.comment}
                    <ResolutionNote comment={c} />
                  </span>
                </button>
              ))}
            </div>
          )}
        </aside>
      </div>

      {/* НИЖНЯЯ ПАНЕЛЬ: скраббер, кадр ←/→, Play, таймкод, скорость, Loop, Mute, Safe Area, Пин */}
      <footer className="mb-lb-controls">
        <div
          className={`mb-lb-scrub ${hasVideo ? '' : 'disabled'}`}
          {...scrub}
          onPointerMove={(e) => {
            scrub.onPointerMove(e);
            if (hasVideo) updateHover(e);
          }}
          onPointerLeave={() => setHover(null)}
          title={hasVideo ? 'Перемотка: клик или потянуть' : undefined}
        >
          <div className="mb-lb-scrub-track">
            <div className="mb-lb-scrub-fill" style={{ width: `${Math.round(progress * 1000) / 10}%` }} />
            <div className="mb-lb-scrub-head" style={{ left: `${Math.round(progress * 1000) / 10}%` }} />
          </div>
          {hover && (
            <div className="mb-lb-scrub-tip" style={{ left: `${Math.round(hover.ratio * 1000) / 10}%` }}>
              {formatTimecode(shot.startSec + Math.max(0, hover.t - clipStart))}
              {hoverFrame ? ` · кадр ${hoverFrame.frame}` : ''}
            </div>
          )}
        </div>

        <div className="mb-lb-bar">
          <div className="mb-lb-group">
            <button
              type="button"
              className="mb-lb-icon-btn"
              disabled={!hasVideo}
              onClick={() => step(-1, 0)}
              title="−1 кадр (←), Shift+← — −1 с"
            >
              <IconFrameBack size={14} />
            </button>
            <button
              type="button"
              className="mb-lb-play-btn"
              disabled={!hasVideo}
              onClick={togglePlay}
              title="Play / Pause (пробел)"
            >
              {playing ? <IconPause size={16} /> : <IconPlay size={16} />}
            </button>
            <button
              type="button"
              className="mb-lb-icon-btn"
              disabled={!hasVideo}
              onClick={() => step(1, 0)}
              title="+1 кадр (→), Shift+→ — +1 с"
            >
              <IconFrameForward size={14} />
            </button>
            <span className="mb-lb-tc" title="Таймкод ролика / длительность шота · кадр внутри шота">
              {formatTimecode(globalSec)}
              <span className="mb-lb-tc-dim"> / {nominalDur.toFixed(1)}s</span>
              {showFrameNo && hasVideo && (
                <span className="mb-lb-tc-dim">
                  {' '}
                  · кадр {frame}/{total}
                </span>
              )}
            </span>
          </div>

          <div className="mb-lb-group">
            <div className="mb-lb-seg" role="group" aria-label="Скорость">
              {PLAYBACK_RATES.map((r) => (
                <button
                  key={r}
                  type="button"
                  className={`mb-lb-seg-btn ${playbackRate === r ? 'active' : ''}`}
                  onClick={() => p.onSetRate(r)}
                  title="Скорость ([ и ])"
                >
                  {formatRate(r)}
                </button>
              ))}
            </div>
            <button
              type="button"
              className={`mb-lb-toggle ${loop ? 'active' : ''}`}
              onClick={p.onToggleLoop}
              aria-pressed={loop}
              title="Повтор шота по кругу (L)"
            >
              <IconLoop size={14} />
              <span>Loop</span>
            </button>
            <button
              type="button"
              className={`mb-lb-toggle ${muted ? 'active' : ''}`}
              onClick={p.onToggleMute}
              aria-pressed={muted}
              title="Звук (M)"
            >
              {muted ? <IconMute size={14} /> : <IconVolume size={14} />}
              <span>{muted ? 'Без звука' : 'Звук'}</span>
            </button>
            {isVertical && (
              <button
                type="button"
                className={`mb-lb-toggle ${p.safeArea ? 'active' : ''}`}
                onClick={p.onToggleSafeArea}
                aria-pressed={p.safeArea}
                title="Safe Area Reels / Shorts / TikTok"
              >
                <IconSafeArea size={14} />
                <span>Safe Area</span>
              </button>
            )}
            <button
              type="button"
              className={`mb-lb-toggle ${p.activeTool === 'comment' ? 'active' : ''}`}
              onClick={p.onTogglePinMode}
              aria-pressed={p.activeTool === 'comment'}
              title="Поставить пин на кадре (C)"
            >
              <IconComment size={14} />
              <span>Пин</span>
            </button>
          </div>
        </div>
      </footer>
    </div>
  );

  function renderDraft() {
    if (!myDraft) return null;
    return (
      <>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <span style={{ fontWeight: 700 }}>
            Комментарий #{p.nextCommentNumber} · {shot.id}
          </span>
          <button type="button" className="mb-btn ghost" style={{ padding: '2px 5px' }} onClick={p.onCancelDraftComment}>
            <IconClose size={12} />
          </button>
        </div>
        {myDraft.timecodeSec !== undefined && (
          <div style={{ fontSize: 11, color: '#fcd34d' }}>
            Привязан к стоп-кадру: <strong>@ {formatTimecode(myDraft.timecodeSec)}</strong>
          </div>
        )}
        <textarea
          className="mb-input"
          style={{ minHeight: 62, resize: 'vertical' }}
          value={p.draftText}
          onChange={(e) => p.onDraftTextChange(e.target.value)}
          placeholder="Что поправить в этом кадре…"
          autoFocus
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault();
              p.onSaveDraftComment(markChangesOnSave);
            }
          }}
        />
        <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 11, color: '#9b9ba4', cursor: 'pointer' }}>
          <input type="checkbox" checked={markChangesOnSave} onChange={(e) => setMarkChangesOnSave(e.target.checked)} />
          <span>Отметить шот «Правки» (changes_requested)</span>
        </label>
        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 6 }}>
          <button type="button" className="mb-btn ghost" onClick={p.onCancelDraftComment}>
            Отмена
          </button>
          <button type="button" className="mb-btn primary" onClick={() => p.onSaveDraftComment(markChangesOnSave)}>
            Сохранить ↵
          </button>
        </div>
      </>
    );
  }

  function renderEdit(target: ShotComment) {
    return (
      <>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <span style={{ fontWeight: 700 }}>
            Комментарий #{target.number} · {shot.id}
          </span>
          <button type="button" className="mb-btn ghost" style={{ padding: '2px 5px' }} onClick={p.onCloseEditComment}>
            <IconClose size={12} />
          </button>
        </div>
        {target.timecodeSec !== undefined && (
          <div style={{ fontSize: 11, color: '#fcd34d' }}>
            Стоп-кадр: <strong>@ {formatTimecode(target.timecodeSec)}</strong>
          </div>
        )}
        <ResolutionBlock comment={target} />
        <textarea
          className="mb-input"
          style={{ minHeight: 60, resize: 'vertical' }}
          value={p.editingText}
          onChange={(e) => p.onEditTextChange(e.target.value)}
          autoFocus
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault();
              p.onSaveEditComment(target.id);
            }
          }}
        />
        <div style={{ display: 'flex', justifyContent: 'space-between', gap: 6 }}>
          <div style={{ display: 'flex', gap: 4 }}>
            <button
              type="button"
              className="mb-btn"
              style={{ padding: '4px 8px', fontSize: 11 }}
              onClick={() => p.onToggleResolveComment(target)}
            >
              {target.resolved ? 'Вернуть' : '✓ Решено'}
            </button>
            <button
              type="button"
              className="mb-btn ghost"
              style={{ padding: '4px 8px', fontSize: 11, color: '#fca5a5' }}
              onClick={() => p.onDeleteComment(target.id)}
            >
              Удалить
            </button>
          </div>
          <button
            type="button"
            className="mb-btn primary"
            style={{ padding: '4px 10px', fontSize: 11 }}
            onClick={() => p.onSaveEditComment(target.id)}
          >
            Сохранить
          </button>
        </div>
      </>
    );
  }
};
