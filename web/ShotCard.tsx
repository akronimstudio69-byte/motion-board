import React, { useEffect, useRef, useState } from 'react';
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
  IconClose,
  IconComment,
  IconExpand,
  IconMute,
  IconPause,
  IconPlay,
  IconTrash,
} from './icons';
import { deleteConfirmLabel, deleteConfirmTitle } from './safety';
import { frameToStagePct, getFrameRect, isAspectMismatch, stagePointToFramePct, type Pct } from './framePin';
import {
  clipProgress,
  clipStopLead,
  formatRate,
  ratioToClipTime,
  shouldLoopShot,
  stepTarget,
  type ClipBounds,
  type PlayerApi,
} from './player';
import { useScrubDrag } from './useScrubDrag';
import { SafeAreaOverlay } from './SafeArea';
import {
  HORIZONTAL_STAGE_H,
  HORIZONTAL_STAGE_W,
  VERTICAL_SIDE_COL_W,
  VERTICAL_STAGE_H,
  VERTICAL_STAGE_W,
} from './layout';
import { observeVisibility, posterGate } from './posterGate';
import { InlineTextEdit } from './InlineEdit';
import { ResolutionBlock, ResolutionNote } from './Resolution';

export interface DraftCommentState {
  shotId: string;
  kind: 'pin' | 'note';
  xPct?: number;
  yPct?: number;
  pinSpace?: 'frame';
  timecodeSec?: number;
  clipOffsetSec?: number;
}

// Nearest common ratio label for the «Исходник …» badge
function describeSourceAspect(ratio: number): string {
  const options: Array<[number, string]> = [
    [16 / 9, '16:9'],
    [4 / 3, '4:3'],
    [1, '1:1'],
    [3 / 4, '3:4'],
    [9 / 16, '9:16'],
  ];
  let best = options[0];
  for (const opt of options) {
    if (Math.abs(Math.log(ratio / opt[0])) < Math.abs(Math.log(ratio / best[0]))) best = opt;
  }
  return best[1];
}

interface Props {
  shot: ShotEntry;
  defaultAspect: AspectRatio;
  serverOrigin: string;
  comments: ShotComment[];
  nextCommentNumber: number;
  activeTool: ToolMode;
  isAwake: boolean;
  isPlaying: boolean;
  isScenePlaybackActive: boolean;
  playSessionKey: number;
  draftComment: DraftCommentState | null;
  draftText: string;
  editingCommentId: string | null;
  editingText: string;
  cardRef?: (el: HTMLElement | null) => void;
  onFocusShot: (shotId: string) => void;
  onTogglePlaySingle: (shotId: string) => void;
  onPlaybackEnded: (shotId: string) => void;
  onNotify: (msg: string) => void;
  onSetStatus: (shotId: string, status: ShotStatus) => void;
  onDeleteShot: (shotId: string) => void;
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
  // v1.2.0 «Режиссёрский просмотр»
  fps: number;
  playbackRate: number;
  muted: boolean;
  loop: boolean;
  safeArea: boolean; // оверлей Safe Area (только для карточек 9:16)
  videoSuspended?: boolean; // открыт театр-плеер: карточка не держит <video> (один декодер на всё окно)
  isLightboxShot?: boolean; // этот шот сейчас открыт в театр-плеере
  onOpenLightbox: (shotId: string) => void;
  onStopPlayback: (shotId: string) => void;
  onRegisterApi?: (shotId: string, api: PlayerApi | null) => void;
  // v1.3.0: правка реплики диктора двойным кликом
  editingVoice?: boolean;
  editingVoiceInitial?: string; // текст после неудачного сохранения (не теряем набранное)
  onStartEditVoice?: (shotId: string) => void;
  onSaveVoice?: (shotId: string, text: string) => void;
  onCancelEditVoice?: () => void;
}

export const ShotCard: React.FC<Props> = ({
  shot,
  defaultAspect,
  serverOrigin,
  comments,
  nextCommentNumber,
  activeTool,
  isAwake,
  isPlaying,
  isScenePlaybackActive,
  playSessionKey,
  draftComment,
  draftText,
  editingCommentId,
  editingText,
  cardRef,
  onFocusShot,
  onTogglePlaySingle,
  onPlaybackEnded,
  onNotify,
  onSetStatus,
  onDeleteShot,
  onOpenDraftComment,
  onDraftTextChange,
  onSaveDraftComment,
  onCancelDraftComment,
  onOpenEditComment,
  onEditTextChange,
  onSaveEditComment,
  onToggleResolveComment,
  onDeleteComment,
  onCloseEditComment,
  fps,
  playbackRate,
  muted,
  loop,
  safeArea,
  videoSuspended = false,
  isLightboxShot = false,
  onOpenLightbox,
  onStopPlayback,
  onRegisterApi,
  editingVoice = false,
  editingVoiceInitial,
  onStartEditVoice,
  onSaveVoice,
  onCancelEditVoice,
}) => {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const endedLockRef = useRef<boolean>(false);
  const hasInteractedRef = useRef<boolean>(false);
  const pendingSeekSecRef = useRef<number | null>(null);
  // Последний запрошенный кадр при частых ←/→, пока браузер ещё ищет предыдущий (seeked)
  const desiredTimeRef = useRef<number | null>(null);
  // Скорость, звук и повтор читаются из ref: их смена не должна перезапускать логику Play (иначе перемотка на старт)
  const rateRef = useRef<number>(playbackRate);
  const mutedRef = useRef<boolean>(muted);
  const loopRef = useRef<boolean>(false);
  rateRef.current = playbackRate;
  mutedRef.current = muted;
  loopRef.current = shouldLoopShot(loop, isScenePlaybackActive);

  const aspect = shot.aspect || defaultAspect;
  const isVertical = aspect === '9:16';
  // 9:16: frame left + text column right, so the card stays low and text stays wide (readable on «Вписать всё»)
  const stageW = isVertical ? VERTICAL_STAGE_W : HORIZONTAL_STAGE_W;
  const stageH = isVertical ? VERTICAL_STAGE_H : HORIZONTAL_STAGE_H;
  const cardWidth = isVertical ? VERTICAL_STAGE_W + VERTICAL_SIDE_COL_W : HORIZONTAL_STAGE_W;

  const clipStart = shot.clipStartSec ?? 0;
  const nominalDur = Math.max(0.2, shot.endSec - shot.startSec);
  const clipEnd = shot.clipEndSec;

  const [progressRatio, setProgressRatio] = useState<number>(0);
  const [liveTimelineSec, setLiveTimelineSec] = useState<number | null>(null);
  const [isPausedFrame, setIsPausedFrame] = useState<boolean>(false);
  const [posterFailed, setPosterFailed] = useState<boolean>(false);
  const [videoDecodeError, setVideoDecodeError] = useState<string | null>(null);
  const [srcAspect, setSrcAspect] = useState<number | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<boolean>(false);
  const [markChangesOnSave, setMarkChangesOnSave] = useState<boolean>(true);

  const hasVideo = Boolean(shot.videoUrl && shot.videoExists !== false);
  const fullVideoUrl =
    hasVideo && shot.videoUrl
      ? shot.videoUrl.startsWith('http')
        ? shot.videoUrl
        : `${serverOrigin}${shot.videoUrl}`
      : '';

  const hasPoster = Boolean(shot.posterUrl && shot.posterExists !== false && !posterFailed);
  const fullPosterUrl =
    hasPoster && shot.posterUrl
      ? shot.posterUrl.startsWith('http')
        ? shot.posterUrl
        : `${serverOrigin}${shot.posterUrl}`
      : '';

  // Reset transient error/poster flags when underlying media URL changes (e.g. after ffmpeg re-render)
  useEffect(() => {
    setVideoDecodeError(null);
    setPosterFailed(false);
    setSrcAspect(null);
  }, [shot.videoUrl, shot.posterUrl]);

  // Reset interaction tracking when card returns to sleeping poster mode
  useEffect(() => {
    if (!isAwake && !isPlaying) {
      hasInteractedRef.current = false;
      setIsPausedFrame(false);
      setLiveTimelineSec(null);
      setProgressRatio(0);
    }
  }, [isAwake, isPlaying]);

  // Mount real <video> ONLY on the single awake/playing card (or if poster failed), keeping 0 idle decoders!
  // Пока открыт театр-плеер, карточки <video> не держат вовсе: живой декодер один — в плеере.
  const mountVideoElement = hasVideo && !videoSuspended && (isPlaying || isAwake || !hasPoster);

  // Скорость и звук: при монтировании, смене src и переключении тумблеров (смена src сбрасывает playbackRate)
  useEffect(() => {
    const vid = videoRef.current;
    if (!vid) return;
    vid.defaultPlaybackRate = playbackRate;
    vid.playbackRate = playbackRate;
    vid.muted = muted;
  }, [playbackRate, muted, mountVideoElement, fullVideoUrl]);

  // Постер запрашивается, только когда карточка в области видимости, и не больше нескольких штук одновременно
  // (posterGate): иначе «вписать всё» на большой доске ставит в очередь сотню запросов, и кнопки встают за ними.
  const stageRef = useRef<HTMLDivElement | null>(null);
  const [posterSlot, setPosterSlot] = useState<boolean>(false); // можно ставить src у <img>
  const posterLoadedRef = useRef<boolean>(false);
  const posterReleaseRef = useRef<(() => void) | null>(null);
  useEffect(() => {
    posterLoadedRef.current = false;
    setPosterSlot(false);
    const el = stageRef.current;
    // Играющей или «проснувшейся» карточке постер как картинка не нужен (там <video>): слот не занимаем
    if (!fullPosterUrl || !el || mountVideoElement) return undefined;
    const stop = observeVisibility(el, (visible) => {
      if (visible) {
        if (!posterReleaseRef.current && !posterLoadedRef.current) {
          posterReleaseRef.current = posterGate.request(() => setPosterSlot(true));
        }
      } else if (!posterLoadedRef.current) {
        // ушла из области видимости, не дождавшись кадра: слот и запрос отдаём другим
        posterReleaseRef.current?.();
        posterReleaseRef.current = null;
        setPosterSlot(false);
      }
    });
    return () => {
      stop();
      posterReleaseRef.current?.();
      posterReleaseRef.current = null;
    };
  }, [fullPosterUrl, mountVideoElement]);
  const finishPosterLoad = (loaded: boolean) => {
    if (loaded) posterLoadedRef.current = true;
    posterReleaseRef.current?.();
    posterReleaseRef.current = null;
  };

  // Source frame that does not match the card format (e.g. 16:9 render in a 9:16 card) is shown whole
  // (object-fit: contain) over a blurred copy of itself instead of being heavily cropped.
  const stageSize = { w: stageW, h: stageH };
  const aspectMismatch = isAspectMismatch(srcAspect, stageSize);
  // Where the source frame is drawn inside the stage (pins are stored relative to this rect, not to the stage)
  const frameRect = getFrameRect(stageSize, srcAspect, aspectMismatch ? 'contain' : 'cover');
  // Legacy pins (no pinSpace) were saved as percent of the whole stage: shown exactly as before, not converted.
  const pinStagePos = (c: { xPct?: number; yPct?: number; pinSpace?: 'frame' }): Pct => {
    const p = { xPct: c.xPct ?? 50, yPct: c.yPct ?? 50 };
    return c.pinSpace === 'frame' ? frameToStagePct(p, frameRect, stageSize) : p;
  };
  const isDraftFrame = !mountVideoElement && !hasPoster;
  const showCenterPlay = activeTool !== 'comment' && !videoDecodeError && !isDraftFrame;

  // Drive HTML5 <video> (or animatic timer fallback if shot has no rendered MP4 yet)
  useEffect(() => {
    endedLockRef.current = false;

    if (!hasVideo) {
      if (!isPlaying) {
        setProgressRatio(0);
        setLiveTimelineSec(null);
        return;
      }
      const holdMs = Math.min(5000, Math.max(1000, nominalDur * 1000));
      let started = performance.now();
      const iv = window.setInterval(() => {
        const elapsed = performance.now() - started;
        const r = Math.min(1, elapsed / holdMs);
        setProgressRatio(r);
        setLiveTimelineSec(shot.startSec + r * nominalDur);
        if (r >= 1 && loopRef.current) {
          started = performance.now(); // Loop: черновик без видео тоже идёт по кругу
          return;
        }
        if (r >= 1 && !endedLockRef.current) {
          endedLockRef.current = true;
          window.clearInterval(iv);
          onPlaybackEnded(shot.id);
        }
      }, 40);
      return () => window.clearInterval(iv);
    }

    const vid = videoRef.current;
    if (!vid) return;

    if (isPlaying) {
      hasInteractedRef.current = true;
      vid.muted = mutedRef.current;
      vid.volume = 1;
      vid.playbackRate = rateRef.current;
      const effEnd =
        clipEnd ?? (Number.isFinite(vid.duration) && vid.duration > 0 ? vid.duration : undefined);
      if (
        vid.currentTime < clipStart - 0.04 ||
        (effEnd !== undefined && vid.currentTime >= effEnd - 0.05)
      ) {
        try {
          vid.currentTime = clipStart;
        } catch {
          pendingSeekSecRef.current = clipStart;
        }
      }
      setIsPausedFrame(false);
      void vid.play().catch((err: unknown) => {
        const name = (err as { name?: string })?.name || '';
        if (name === 'AbortError') return;
        if (name === 'NotAllowedError') {
          onNotify('Браузер заблокировал автозвук — кликните по карточке для разрешения');
          onPlaybackEnded(shot.id);
        } else if (name === 'NotSupportedError') {
          setVideoDecodeError('Формат кодека не поддерживается (нужен MP4 H.264 yuv420p)');
        }
      });
    } else {
      if (!vid.paused) {
        vid.pause();
      }
      if (hasInteractedRef.current && !vid.ended) {
        setIsPausedFrame(true);
      }
    }
  }, [
    isPlaying,
    mountVideoElement,
    playSessionKey,
    hasVideo,
    clipStart,
    clipEnd,
    nominalDur,
    onNotify,
    onPlaybackEnded,
    shot.id,
    shot.startSec,
  ]);

  // 60-120 Hz requestAnimationFrame loop for frame-accurate clipEndSec cut & smooth scrubber
  useEffect(() => {
    if (!isPlaying || !hasVideo) return;
    let rafId = 0;

    const tick = () => {
      const vid = videoRef.current;
      if (vid && !vid.paused) {
        const natDur = Number.isFinite(vid.duration) && vid.duration > 0 ? vid.duration : nominalDur;
        const effEnd = clipEnd !== undefined ? Math.min(clipEnd, natDur) : natDur;
        const span = Math.max(0.08, effEnd - clipStart);
        const curRel = Math.max(0, vid.currentTime - clipStart);
        setProgressRatio(Math.min(1, curRel / span));
        setLiveTimelineSec(shot.startSec + curRel);

        // Запас до clipEndSec растёт со скоростью: на 2× один кадр rAF двигает медиа на ~33 мс
        const lead = clipStopLead(rateRef.current);
        if (clipEnd !== undefined && vid.currentTime >= clipEnd - lead && !endedLockRef.current && loopRef.current) {
          // Loop: шот сразу возвращается на clipStart и играет дальше (очередь и playingShotId не трогаются)
          try {
            vid.currentTime = clipStart;
          } catch {
            // ignore
          }
        } else if (clipEnd !== undefined && vid.currentTime >= clipEnd - lead && !endedLockRef.current) {
          endedLockRef.current = true;
          vid.pause();
          try {
            vid.currentTime = clipEnd;
          } catch {
            // ignore
          }
          setIsPausedFrame(false);
          onPlaybackEnded(shot.id);
          return;
        }
      }
      rafId = window.requestAnimationFrame(tick);
    };

    rafId = window.requestAnimationFrame(tick);
    return () => window.cancelAnimationFrame(rafId);
  }, [isPlaying, hasVideo, clipStart, clipEnd, nominalDur, onPlaybackEnded, shot.id, shot.startSec]);

  // If a codec error occurs mid-Play-Scene, don't freeze the scene queue forever
  useEffect(() => {
    if (!videoDecodeError || !isPlaying) return;
    const timer = window.setTimeout(() => {
      if (!endedLockRef.current) {
        endedLockRef.current = true;
        onPlaybackEnded(shot.id);
      }
    }, 1200);
    return () => window.clearTimeout(timer);
  }, [videoDecodeError, isPlaying, onPlaybackEnded, shot.id]);

  // Works even when scrubbed/paused at exact 0.00s (clipStart)!
  const computeCurrentPauseCapture = (): { timecodeSec?: number; clipOffsetSec?: number } => {
    const vid = videoRef.current;
    if (!vid || !hasVideo || !hasInteractedRef.current || vid.ended) return {};
    const offsetFromStart = Math.max(0, vid.currentTime - clipStart);
    return {
      timecodeSec: Number((shot.startSec + offsetFromStart).toFixed(2)),
      clipOffsetSec: Number(vid.currentTime.toFixed(2)),
    };
  };

  const applySeekOffset = (vid: HTMLVideoElement, targetMediaSec: number) => {
    try {
      vid.currentTime = targetMediaSec;
      hasInteractedRef.current = true;
      const natDur = Number.isFinite(vid.duration) && vid.duration > 0 ? vid.duration : nominalDur;
      const effEnd = clipEnd !== undefined ? Math.min(clipEnd, natDur) : natDur;
      const span = Math.max(0.08, effEnd - clipStart);
      const curRel = Math.max(0, targetMediaSec - clipStart);
      setProgressRatio(Math.min(1, curRel / span));
      setLiveTimelineSec(shot.startSec + curRel);
      if (!isPlaying) setIsPausedFrame(true);
    } catch {
      // ignore
    }
  };

  const handleVideoMetadata = () => {
    const vid = videoRef.current;
    if (!vid) return;
    vid.playbackRate = rateRef.current;
    vid.muted = mutedRef.current;
    if (vid.videoWidth > 0 && vid.videoHeight > 0) {
      setSrcAspect(vid.videoWidth / vid.videoHeight);
    }
    if (pendingSeekSecRef.current !== null) {
      const seekTo = pendingSeekSecRef.current;
      pendingSeekSecRef.current = null;
      applySeekOffset(vid, seekTo);
      return;
    }
    if (clipStart > 0 && vid.currentTime < clipStart) {
      try {
        vid.currentTime = clipStart;
      } catch {
        // ignore
      }
    }
  };

  const handleTimeUpdate = () => {
    const vid = videoRef.current;
    if (!vid || isPlaying) return; // rAF handles updates at 60-120fps while playing
    const natDur = Number.isFinite(vid.duration) && vid.duration > 0 ? vid.duration : nominalDur;
    const effEnd = clipEnd !== undefined ? Math.min(clipEnd, natDur) : natDur;
    const span = Math.max(0.08, effEnd - clipStart);
    const curRel = Math.max(0, vid.currentTime - clipStart);
    setProgressRatio(Math.min(1, curRel / span));
    if (hasInteractedRef.current) {
      setLiveTimelineSec(shot.startSec + curRel);
    }
  };

  const handleNativeEnded = () => {
    const vid = videoRef.current;
    if (vid && isPlaying && loopRef.current && !endedLockRef.current) {
      try {
        vid.currentTime = clipStart;
      } catch {
        // ignore
      }
      void vid.play().catch(() => undefined);
      return;
    }
    if (endedLockRef.current) return;
    endedLockRef.current = true;
    setIsPausedFrame(false);
    onPlaybackEnded(shot.id);
  };

  const handleStageClick = (e: React.MouseEvent<HTMLDivElement>) => {
    if (activeTool === 'hand') return;
    e.stopPropagation();

    if (activeTool === 'comment') {
      onFocusShot(shot.id);
      const vid = videoRef.current;
      if (vid && !vid.paused) {
        vid.pause();
        hasInteractedRef.current = true;
        setIsPausedFrame(true);
      }
      // Pin goes to a point of the source frame; clicks on the blurred margins / letterbox are ignored.
      // Pointer position is mapped through the real on-screen size, so it is correct at any canvas zoom.
      const rect = e.currentTarget.getBoundingClientRect();
      const point = {
        x: ((e.clientX - rect.left) / Math.max(1, rect.width)) * stageW,
        y: ((e.clientY - rect.top) / Math.max(1, rect.height)) * stageH,
      };
      const framePct = stagePointToFramePct(point, frameRect, stageSize);
      if (!framePct) {
        onNotify('Пин можно поставить только на кадр, а не на размытые поля');
        return;
      }
      const pauseInfo = computeCurrentPauseCapture();
      setMarkChangesOnSave(true);
      onOpenDraftComment({
        shotId: shot.id,
        kind: 'pin',
        xPct: framePct.xPct,
        yPct: framePct.yPct,
        pinSpace: 'frame',
        ...pauseInfo,
      });
      return;
    }

    onTogglePlaySingle(shot.id);
  };

  // Границы клипа для скраббера и покадрового шага; пока метаданных нет — по clipEndSec или номинальной длительности
  const clipBounds = (vid: HTMLVideoElement | null): ClipBounds => ({
    clipStart,
    clipEnd,
    duration:
      vid && vid.readyState >= 1 && Number.isFinite(vid.duration) && vid.duration > 0 ? vid.duration : undefined,
    nominalDur,
  });

  // Drag-скраббер (v1.2.0): тянуть полосу мышкой; одиночный клик перематывает, как раньше
  const scrub = useScrubDrag({
    getVideo: () => videoRef.current,
    enabled: () => hasVideo && activeTool !== 'hand',
    ratioToTime: (ratio, vid) => ratioToClipTime(ratio, clipBounds(vid)),
    onBegin: () => {
      hasInteractedRef.current = true;
      onFocusShot(shot.id);
    },
    onPreview: (t) => {
      setProgressRatio(clipProgress(t, clipBounds(videoRef.current)));
      setLiveTimelineSec(shot.startSec + Math.max(0, t - clipStart));
      if (!isPlaying) setIsPausedFrame(true);
    },
    onPending: (t) => {
      pendingSeekSecRef.current = t;
    },
    onCommit: (_t, wasPlaying) => {
      const vid = videoRef.current;
      if (wasPlaying && vid) void vid.play().catch(() => undefined);
      else setIsPausedFrame(true);
    },
  });

  // Покадровый шаг ←/→ (±1 кадр) и Shift+←/→ (±1 с) на активной карточке: пауза, точный кадр в границах клипа.
  // hasInteracted + isPausedFrame — чтобы сразу поставленный пин записал новый timecodeSec и clipOffsetSec.
  const stepBy = (deltaFrames: number, deltaSec: number) => {
    if (!hasVideo) return;
    hasInteractedRef.current = true;
    onFocusShot(shot.id);
    if (isPlaying) onStopPlayback(shot.id);
    const vid = videoRef.current;
    if (!vid || vid.readyState < 1) {
      const base = pendingSeekSecRef.current ?? clipStart;
      pendingSeekSecRef.current = stepTarget(base, deltaFrames, deltaSec, fps, clipBounds(null));
      return;
    }
    if (!vid.paused) vid.pause();
    const base = vid.seeking && desiredTimeRef.current !== null ? desiredTimeRef.current : vid.currentTime;
    const target = stepTarget(base, deltaFrames, deltaSec, fps, clipBounds(vid));
    desiredTimeRef.current = target;
    applySeekOffset(vid, target);
    setIsPausedFrame(true);
  };
  const apiImplRef = useRef<PlayerApi>({ step: () => undefined });
  apiImplRef.current = { step: stepBy };
  useEffect(() => {
    if (!onRegisterApi) return undefined;
    onRegisterApi(shot.id, { step: (f, s) => apiImplRef.current.step(f, s) });
    return () => onRegisterApi(shot.id, null);
  }, [onRegisterApi, shot.id]);

  const seekToCommentFrame = (c: ShotComment) => {
    if (!hasVideo || c.clipOffsetSec === undefined) return;
    onFocusShot(shot.id);
    const vid = videoRef.current;
    if (vid && vid.readyState >= 1) {
      vid.pause();
      applySeekOffset(vid, c.clipOffsetSec);
    } else {
      pendingSeekSecRef.current = c.clipOffsetSec;
    }
  };

  const pinComments = comments.filter((c) => c.kind === 'pin' && c.xPct !== undefined && c.yPct !== undefined);
  const myDraft = draftComment?.shotId === shot.id ? draftComment : null;
  const draftPos = myDraft ? pinStagePos(myDraft) : null;
  const editingComment = comments.find((c) => c.id === editingCommentId) || null;

  return (
    <article
      ref={cardRef}
      className={[
        'mb-shot-card',
        aspect === '9:16' ? 'aspect-9x16' : 'aspect-16x9',
        `status-${shot.status}`,
        isPlaying ? 'is-playing' : '',
        isScenePlaybackActive ? 'is-scene-active' : '',
      ]
        .filter(Boolean)
        .join(' ')}
      style={{ width: cardWidth }}
      data-shot-id={shot.id}
      onPointerDown={(e) => {
        if (activeTool !== 'hand') e.stopPropagation();
      }}
    >
      {/* HEADER: SHOT ID + TIMECODE + STATUS BUTTONS */}
      <header className="mb-shot-top">
        <div className="mb-shot-id-group">
          <span
            className="mb-shot-id"
            onDoubleClick={(e) => {
              e.stopPropagation();
              onOpenLightbox(shot.id);
            }}
            title="Двойной клик — открыть в театр-плеере (F)"
          >
            {shot.id}
          </span>
          <span className="mb-shot-timecode">{formatShotRange(shot.startSec, shot.endSec)}</span>
        </div>

        <div className="mb-status-actions">
          <button
            type="button"
            className={`mb-status-btn ${shot.status === 'approved' ? 'active-approved' : ''}`}
            onClick={(e) => {
              e.stopPropagation();
              onSetStatus(shot.id, shot.status === 'approved' ? 'draft' : 'approved');
            }}
            title="Одобрить шот (approved)"
          >
            <IconCheck size={12} />
            <span>OK</span>
          </button>

          <button
            type="button"
            className={`mb-status-btn ${shot.status === 'changes_requested' ? 'active-changes' : ''}`}
            onClick={(e) => {
              e.stopPropagation();
              onSetStatus(shot.id, shot.status === 'changes_requested' ? 'draft' : 'changes_requested');
            }}
            title="Отправить на доработку (changes_requested)"
          >
            <IconChanges size={12} />
            <span>Правки</span>
          </button>
        </div>
      </header>

      {/* MAIN: FRAME + TEXT (column in 16:9, side-by-side in 9:16) */}
      <div className="mb-shot-main">
      {/* VIDEO FRAME + SLEEPING POSTER + SCRUBBER + PINS */}
      <div
        ref={stageRef}
        className={`mb-video-stage ${!isPlaying ? 'paused-idle' : ''}`}
        style={{
          width: stageW,
          height: stageH,
          cursor: activeTool === 'hand' ? 'grab' : activeTool === 'comment' ? 'crosshair' : 'pointer',
        }}
        onClick={handleStageClick}
      >
        <div className={`mb-video-clip ${aspectMismatch ? 'fit-contain' : ''}`}>
          {aspectMismatch && fullPosterUrl && (
            <img className="mb-media-backdrop" src={fullPosterUrl} alt="" aria-hidden="true" draggable={false} />
          )}

          {mountVideoElement ? (
            <video
              ref={videoRef}
              className="mb-video-el"
              src={fullPosterUrl ? fullVideoUrl : `${fullVideoUrl}#t=${Math.max(0.05, clipStart)}`}
              poster={fullPosterUrl || undefined}
              preload="metadata"
              playsInline
              onLoadedMetadata={handleVideoMetadata}
              onTimeUpdate={handleTimeUpdate}
              onSeeked={() => {
                desiredTimeRef.current = null;
              }}
              onEnded={handleNativeEnded}
              onError={() =>
                setVideoDecodeError('Видео не декодируется в Chromium (проверьте H.264 yuv420p)')
              }
            />
          ) : hasPoster ? (
            posterSlot ? (
              <img
                className="mb-poster-only-img"
                src={fullPosterUrl}
                alt={shot.id}
                decoding="async"
                draggable={false}
                onLoad={(e) => {
                  const img = e.currentTarget;
                  if (img.naturalWidth > 0 && img.naturalHeight > 0) {
                    setSrcAspect(img.naturalWidth / img.naturalHeight);
                  }
                  finishPosterLoad(true);
                }}
                onError={() => {
                  finishPosterLoad(false);
                  setPosterFailed(true);
                }}
              />
            ) : null
          ) : hasVideo && videoSuspended ? (
            <div className="mb-empty-frame">
              <strong className="mb-empty-title">
                {shot.id}
                {isLightboxShot ? ' · открыт в театр-плеере' : ''}
              </strong>
            </div>
          ) : (
            <div className="mb-empty-frame">
              {activeTool !== 'comment' && (
                <div className="mb-play-circle mb-empty-play">
                  {isPlaying ? <IconPause size={16} /> : <IconPlay size={16} />}
                </div>
              )}
              <strong className="mb-empty-title">{shot.id} · Черновик шота</strong>
              <span className="mb-empty-sub">
                {shot.videoPath && shot.videoExists === false
                  ? `Ожидает рендера: ${shot.videoPath}`
                  : `Видеофайл ещё не привязан (${aspect})`}
              </span>
            </div>
          )}

          {aspectMismatch && srcAspect !== null && !videoDecodeError && (
            <div className="mb-source-badge" title="Формат исходника не совпадает с форматом доски">
              Исходник {describeSourceAspect(srcAspect)}
            </div>
          )}

          {videoDecodeError && (
            <div className="mb-video-error-banner">
              <strong>⚠ {shot.id}</strong>
              <span>{videoDecodeError}</span>
            </div>
          )}

          {showCenterPlay && (
            <div className="mb-play-overlay-badge">
              <div className="mb-play-circle">
                {isPlaying ? <IconPause size={18} /> : <IconPlay size={18} />}
              </div>
            </div>
          )}

          {(isPlaying || isPausedFrame) && liveTimelineSec !== null && !videoDecodeError && (
            <div className={`mb-live-tc-pill ${!isPlaying && isPausedFrame ? 'is-paused-frame' : ''}`}>
              {isPlaying ? '▶ ' : '⏸ '}
              {formatTimecode(liveTimelineSec)}
            </div>
          )}

          {safeArea && isVertical && <SafeAreaOverlay frame={frameRect} stage={stageSize} />}

          {(isPlaying || isPausedFrame) && !videoDecodeError && (playbackRate !== 1 || muted) && (
            <div className="mb-rate-badge" title="Скорость и звук театр-плеера ([ ] и M)">
              {playbackRate !== 1 && <span>{formatRate(playbackRate)}</span>}
              {muted && <IconMute size={12} />}
            </div>
          )}

          <button
            type="button"
            className="mb-expand-btn"
            title="Открыть в театр-плеере (F, двойной клик по ID шота)"
            onPointerDown={(e) => e.stopPropagation()}
            onClick={(e) => {
              e.stopPropagation();
              onOpenLightbox(shot.id);
            }}
          >
            <IconExpand size={14} />
          </button>

          {hasVideo && (
            <div className="mb-scrubber-hit" {...scrub} title="Перемотать кадр: клик или потянуть (←/→ — по кадру)">
              <div className="mb-scrubber-track">
                <div
                  className="mb-scrubber-fill"
                  style={{ width: `${Math.round(progressRatio * 1000) / 10}%` }}
                />
              </div>
            </div>
          )}
        </div>

        {/* SPATIAL PINS OVERLAY */}
        <div className="mb-pins-layer">
          {pinComments.map((pin) => {
            const isEditingThis = editingComment?.id === pin.id;
            const pos = pinStagePos(pin);
            const flipLeft = pos.xPct > 62;
            return (
              <React.Fragment key={pin.id}>
                <button
                  type="button"
                  className={`mb-pin-badge ${pin.resolved ? 'resolved' : ''}`}
                  style={{ left: `${pos.xPct}%`, top: `${pos.yPct}%` }}
                  onClick={(e) => {
                    e.stopPropagation();
                    seekToCommentFrame(pin);
                    onOpenEditComment(pin);
                  }}
                  title={`#${pin.number}${
                    pin.timecodeSec !== undefined ? ` @ ${formatTimecode(pin.timecodeSec)}` : ''
                  }: ${pin.comment}${pin.resolved && pin.resolution ? ` — ✓ ${pin.resolution}` : ''}`}
                >
                  {pin.number}
                </button>

                {isEditingThis && (
                  <div
                    className="mb-pin-popover"
                    style={{
                      left: `${pos.xPct}%`,
                      top: `${pos.yPct}%`,
                      transform: flipLeft
                        ? 'translate(calc(-100% - 14px), -50%) scale(var(--inv-scale, 1))'
                        : 'translate(14px, -50%) scale(var(--inv-scale, 1))',
                      transformOrigin: flipLeft ? '100% 50%' : '0 50%',
                    }}
                    onClick={(e) => e.stopPropagation()}
                  >
                    {renderEditCommentContent(pin)}
                  </div>
                )}
              </React.Fragment>
            );
          })}

          {myDraft && (
            <>
              {myDraft.kind === 'pin' && myDraft.xPct !== undefined && myDraft.yPct !== undefined && (
                <div
                  className="mb-pin-badge draft"
                  style={{ left: `${draftPos?.xPct}%`, top: `${draftPos?.yPct}%` }}
                >
                  {nextCommentNumber}
                </div>
              )}

              <div
                className="mb-pin-popover"
                style={
                  myDraft.kind === 'pin' && myDraft.xPct !== undefined && myDraft.yPct !== undefined
                    ? {
                        left: `${draftPos?.xPct}%`,
                        top: `${draftPos?.yPct}%`,
                        transform:
                          (draftPos?.xPct ?? 50) > 62
                            ? 'translate(calc(-100% - 14px), -50%) scale(var(--inv-scale, 1))'
                            : 'translate(14px, -50%) scale(var(--inv-scale, 1))',
                        transformOrigin: (draftPos?.xPct ?? 50) > 62 ? '100% 50%' : '0 50%',
                      }
                    : {
                        left: '50%',
                        top: '50%',
                        transform: 'translate(-50%, -50%) scale(var(--inv-scale, 1))',
                        transformOrigin: '50% 50%',
                      }
                }
                onClick={(e) => e.stopPropagation()}
              >
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <span style={{ fontWeight: 700 }}>
                    Комментарий #{nextCommentNumber} · {shot.id}
                  </span>
                  <button
                    type="button"
                    className="mb-btn ghost"
                    style={{ padding: '2px 5px' }}
                    onClick={onCancelDraftComment}
                  >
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
                  value={draftText}
                  onChange={(e) => onDraftTextChange(e.target.value)}
                  placeholder="Что поправить в этом шоте или кадре…"
                  autoFocus
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.shiftKey) {
                      e.preventDefault();
                      onSaveDraftComment(markChangesOnSave);
                    } else if (e.key === 'Escape') {
                      onCancelDraftComment();
                    }
                  }}
                />

                <label
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: 6,
                    fontSize: 11,
                    color: '#9b9ba4',
                    cursor: 'pointer',
                  }}
                >
                  <input
                    type="checkbox"
                    checked={markChangesOnSave}
                    onChange={(e) => setMarkChangesOnSave(e.target.checked)}
                  />
                  <span>Отметить шот «Правки» (changes_requested)</span>
                </label>

                <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 6 }}>
                  <button type="button" className="mb-btn ghost" onClick={onCancelDraftComment}>
                    Отмена
                  </button>
                  <button
                    type="button"
                    className="mb-btn primary"
                    onClick={() => onSaveDraftComment(markChangesOnSave)}
                  >
                    Сохранить ↵
                  </button>
                </div>
              </div>
            </>
          )}

          {editingComment && editingComment.kind === 'note' && (
            <div
              className="mb-pin-popover"
              style={{
                left: '50%',
                top: '50%',
                transform: 'translate(-50%, -50%) scale(var(--inv-scale, 1))',
                transformOrigin: '50% 50%',
              }}
              onClick={(e) => e.stopPropagation()}
            >
              {renderEditCommentContent(editingComment)}
            </div>
          )}
        </div>
      </div>

      {/* FOOTER: VOICE LINE + TECHNIQUE TAGS + COMMENTS LIST */}
      <div className="mb-shot-body">
        {editingVoice && onSaveVoice ? (
          <InlineTextEdit
            value={editingVoiceInitial ?? shot.voiceLine}
            multiline
            className="mb-voice-edit"
            placeholder="Добавить реплику…"
            ariaLabel={`Реплика диктора ${shot.id}`}
            maxLength={2000}
            onSave={(text) => onSaveVoice(shot.id, text)}
            onCancel={() => onCancelEditVoice?.()}
          />
        ) : (
          <p
            className={`mb-voice-line ${!shot.voiceLine ? 'empty' : ''}`}
            onDoubleClick={(e) => {
              if (!onStartEditVoice) return;
              e.stopPropagation();
              onStartEditVoice(shot.id);
            }}
            title={onStartEditVoice ? 'Двойной клик — править реплику' : undefined}
          >
            {shot.voiceLine ? `«${shot.voiceLine}»` : 'Без реплики диктора (SFX / пауза)'}
          </p>
        )}

        {shot.notes && <div className="mb-shot-notes">{shot.notes}</div>}

        <div className="mb-tags-footer">
          <div className="mb-tags-list">
            {shot.tags.map((tag) => (
              <span key={tag} className="mb-tech-tag">
                {tag}
              </span>
            ))}
          </div>

          <div className="mb-footer-actions">
            {confirmDelete ? (
              <>
                <button
                  type="button"
                  className="mb-add-note-btn"
                  style={{ borderColor: 'rgba(217, 56, 41, 0.7)', color: '#fca5a5' }}
                  title={deleteConfirmTitle(comments.length, comments.filter((c) => !c.resolved).length)}
                  onClick={(e) => {
                    e.stopPropagation();
                    setConfirmDelete(false);
                    onDeleteShot(shot.id);
                  }}
                >
                  {deleteConfirmLabel(comments.length)}
                </button>
                <button
                  type="button"
                  className="mb-add-note-btn"
                  onClick={(e) => {
                    e.stopPropagation();
                    setConfirmDelete(false);
                  }}
                >
                  Отмена
                </button>
              </>
            ) : (
              <>
                <button
                  type="button"
                  className="mb-add-note-btn"
                  onClick={(e) => {
                    e.stopPropagation();
                    onFocusShot(shot.id);
                    const vid = videoRef.current;
                    if (vid && !vid.paused) {
                      vid.pause();
                      hasInteractedRef.current = true;
                      setIsPausedFrame(true);
                    }
                    const pauseInfo = computeCurrentPauseCapture();
                    setMarkChangesOnSave(true);
                    onOpenDraftComment({
                      shotId: shot.id,
                      kind: 'note',
                      ...pauseInfo,
                    });
                  }}
                  title="Добавить текстовый комментарий к шоту (с сохранением текущей секунды паузы)"
                >
                  <IconComment size={12} />
                  <span>Коммент</span>
                </button>

                <button
                  type="button"
                  className="mb-add-note-btn"
                  style={{ padding: '3.5px 6px' }}
                  onClick={(e) => {
                    e.stopPropagation();
                    setConfirmDelete(true);
                  }}
                  title="Убрать карточку с доски (видеофайл на диске не затрагивается)"
                >
                  <IconTrash size={12} />
                </button>
              </>
            )}
          </div>
        </div>

        {comments.length > 0 && (
          <div className="mb-card-comments-list">
            {comments.map((c) => (
              <button
                key={c.id}
                type="button"
                className={`mb-comment-row-chip ${c.resolved ? 'resolved' : ''}`}
                onClick={(e) => {
                  e.stopPropagation();
                  seekToCommentFrame(c);
                  onOpenEditComment(c);
                }}
              >
                <span className="mb-cmt-num">#{c.number}</span>
                {c.timecodeSec !== undefined && (
                  <span className="mb-cmt-tc">@ {formatTimecode(c.timecodeSec)}</span>
                )}
                <span style={{ flex: 1 }}>
                  {c.comment}
                  <ResolutionNote comment={c} />
                </span>
              </button>
            ))}
          </div>
        )}
      </div>
      </div>
    </article>
  );

  function renderEditCommentContent(target: ShotComment) {
    return (
      <>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <span style={{ fontWeight: 700 }}>
            Комментарий #{target.number} · {shot.id}
          </span>
          <button
            type="button"
            className="mb-btn ghost"
            style={{ padding: '2px 5px' }}
            onClick={onCloseEditComment}
          >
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
          value={editingText}
          onChange={(e) => onEditTextChange(e.target.value)}
          autoFocus
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault();
              onSaveEditComment(target.id);
            } else if (e.key === 'Escape') {
              onCloseEditComment();
            }
          }}
        />
        <div style={{ display: 'flex', justifyContent: 'space-between', gap: 6 }}>
          <div style={{ display: 'flex', gap: 4 }}>
            <button
              type="button"
              className="mb-btn"
              style={{ padding: '4px 8px', fontSize: 11 }}
              onClick={() => onToggleResolveComment(target)}
            >
              {target.resolved ? 'Вернуть' : '✓ Решено'}
            </button>
            <button
              type="button"
              className="mb-btn ghost"
              style={{ padding: '4px 8px', fontSize: 11, color: '#fca5a5' }}
              onClick={() => onDeleteComment(target.id)}
            >
              Удалить
            </button>
          </div>
          <button
            type="button"
            className="mb-btn primary"
            style={{ padding: '4px 10px', fontSize: 11 }}
            onClick={() => onSaveEditComment(target.id)}
          >
            Сохранить
          </button>
        </div>
      </>
    );
  }
};
