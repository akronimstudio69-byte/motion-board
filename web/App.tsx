import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  formatTimecode,
  type AspectRatio,
  type MotionBoardPayload,
  type ShotComment,
  type ShotEntry,
  type ShotStatus,
  type StoryboardInfo,
  type StoryboardManifest,
  type ToolMode,
} from '../server/types';
import { MotionBoardBridge, type HistoryInfo } from './api';
import { feedbackCounts } from './feedback';
import {
  FILTER_HINTS,
  FILTER_LABELS,
  SHOT_FILTERS,
  filterCounts,
  groupScenes,
  pluralShots,
  sceneSummaries,
  type ShotFilter,
} from './navigation';
import { InlineTextEdit } from './InlineEdit';
import {
  IconChevronDown,
  IconClose,
  IconComment,
  IconCopy,
  IconCursor,
  IconExternal,
  IconFilm,
  IconFilter,
  IconFit,
  IconHand,
  IconPlay,
  IconPlus,
  IconRedo,
  IconRefresh,
  IconRows,
  IconSafeArea,
  IconSendUp,
  IconSparkChat,
  IconStop,
  IconUndo,
} from './icons';
import { ShotCard, type DraftCommentState } from './ShotCard';
import { Lightbox } from './Lightbox';
import { formatRate, nextRate, type PlayerApi } from './player';
import { commandForKey, escapeTarget } from './keyboard';
import { MAX_SCALE, MIN_SCALE, dominantAspect, sceneStripWidth } from './layout';
import {
  nextFreeShotId,
  planDraftOutcome,
  pluralComments,
  revertOptimisticStatus,
  shortError,
} from './safety';

const bridge = new MotionBoardBridge();

interface PlaybackState {
  shotId: string;
  queueShotIds: string[]; // Non-empty when running Play Scene / Play All
  sceneId?: string;
  sessionKey: number;
}

export const App: React.FC = () => {
  const [manifest, setManifest] = useState<StoryboardManifest | null>(null);
  const [storyboards, setStoryboards] = useState<StoryboardInfo[]>([]);
  const [serverOrigin, setServerOrigin] = useState<string>('');

  const [activeTool, setActiveTool] = useState<ToolMode>('select');
  const [spaceHeld, setSpaceHeld] = useState<boolean>(false);
  const [isPanning, setIsPanning] = useState<boolean>(false);
  const [zoomPercent, setZoomPercent] = useState<number>(72);
  const [wheelMode, setWheelMode] = useState<'pan' | 'zoom'>('pan');
  const wheelModeRef = useRef<'pan' | 'zoom'>('pan');

  const [openMenu, setOpenMenu] = useState<'none' | 'projects' | 'zoom' | 'scenes' | 'filter'>('none');

  // v1.3.0 «Агент и навигация»: фильтр шотов (только вид), история ⌘Z с сервера, правка текста на месте
  const [filter, setFilter] = useState<ShotFilter>('all');
  const [history, setHistory] = useState<HistoryInfo>({ canUndo: false, canRedo: false });
  const historyRef = useRef<HistoryInfo>(history);
  historyRef.current = history;
  const historyBusyRef = useRef<boolean>(false);
  const [editingVoice, setEditingVoice] = useState<{ shotId: string; initial?: string } | null>(null);
  const [editingScene, setEditingScene] = useState<{ sceneId: string; initial?: string } | null>(null);
  const sceneClickTimerRef = useRef<number | null>(null);
  const [toast, setToast] = useState<string | null>(null);

  // Playback controller (single shot OR sequential scene queue) + single awake <video> decoder slot
  const [playback, setPlayback] = useState<PlaybackState | null>(null);
  const [awakeShotId, setAwakeShotId] = useState<string | null>(null);

  // v1.2.0 «Режиссёрский просмотр»: театр-плеер и общее состояние плеера в сессии (не пишется в board.json)
  const [lightboxShotId, setLightboxShotId] = useState<string | null>(null);
  const [lightboxAutoPlay, setLightboxAutoPlay] = useState<boolean>(false);
  const [playbackRate, setPlaybackRate] = useState<number>(1);
  const [muted, setMuted] = useState<boolean>(false);
  const [loop, setLoop] = useState<boolean>(false);
  const [safeArea, setSafeArea] = useState<boolean>(false); // только вид: без RPC, SSE и записи на диск
  const lightboxApiRef = useRef<PlayerApi | null>(null);
  const cardApisRef = useRef<Map<string, PlayerApi>>(new Map());
  const registerCardApi = useCallback((shotId: string, api: PlayerApi | null) => {
    if (api) cardApisRef.current.set(shotId, api);
    else cardApisRef.current.delete(shotId);
  }, []);
  const registerLightboxApi = useCallback((api: PlayerApi | null) => {
    lightboxApiRef.current = api;
  }, []);

  // Comments & pins editing state
  const [draftComment, setDraftComment] = useState<DraftCommentState | null>(null);
  const [draftText, setDraftText] = useState<string>('');
  // Последнее состояние для асинхронных ответов сервера (откат статуса, судьба черновика)
  const manifestRef = useRef<StoryboardManifest | null>(null);
  const draftCommentRef = useRef<DraftCommentState | null>(null);
  const draftSavingRef = useRef<boolean>(false);
  const [editingCommentId, setEditingCommentId] = useState<string | null>(null);
  const [editingText, setEditingText] = useState<string>('');

  // Bottom chat composer
  const [chatOpen, setChatOpen] = useState<boolean>(false);
  const [chatPrompt, setChatPrompt] = useState<string>('');

  // Modals: New Storyboard & Add Shot
  const [showNewBoard, setShowNewBoard] = useState<boolean>(false);
  const [newBoardTitle, setNewBoardTitle] = useState<string>('');
  const [newBoardDir, setNewBoardDir] = useState<string>('');
  const [newBoardAspect, setNewBoardAspect] = useState<AspectRatio>('16:9');

  const [showAddShot, setShowAddShot] = useState<boolean>(false);
  const [addShotId, setAddShotId] = useState<string>('');
  const [addSceneId, setAddSceneId] = useState<string>('S01');
  const [addSceneTitle, setAddSceneTitle] = useState<string>('');
  const [addStartSec, setAddStartSec] = useState<string>('0');
  const [addEndSec, setAddEndSec] = useState<string>('4');
  const [addVideoPath, setAddVideoPath] = useState<string>('');
  const [addPosterPath, setAddPosterPath] = useState<string>('');
  const [addVoiceLine, setAddVoiceLine] = useState<string>('');
  const [addTags, setAddTags] = useState<string>('2.5D, SFX');

  // Refs for 120 FPS GPU infinite canvas camera
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const worldRef = useRef<HTMLDivElement | null>(null);
  const sceneRowRefs = useRef<Map<string, HTMLElement>>(new Map());
  const shotCardRefs = useRef<Map<string, HTMLElement>>(new Map());

  const camRef = useRef<{ panX: number; panY: number; scale: number }>({
    panX: 48,
    panY: 68,
    scale: 0.72,
  });
  const rafPendingRef = useRef<boolean>(false);
  const saveCamTimerRef = useRef<number | null>(null);
  const zoomReadoutTimerRef = useRef<number | null>(null);

  manifestRef.current = manifest;
  draftCommentRef.current = draftComment;
  const playbackRef = useRef<PlaybackState | null>(null);
  playbackRef.current = playback;
  const lightboxShotIdRef = useRef<string | null>(null);
  lightboxShotIdRef.current = lightboxShotId;
  const draftTextRef = useRef<string>('');
  draftTextRef.current = draftText;
  const loopRef = useRef<boolean>(false);
  loopRef.current = loop;

  const effectiveTool: ToolMode = spaceHeld ? 'hand' : activeTool;

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    window.setTimeout(() => {
      setToast((cur) => (cur === msg ? null : cur));
    }, 3200);
  }, []);

  const applyCameraTransform = useCallback((persist = true) => {
    if (!rafPendingRef.current) {
      rafPendingRef.current = true;
      window.requestAnimationFrame(() => {
        rafPendingRef.current = false;
        const el = worldRef.current;
        if (!el) return;
        const { panX, panY, scale } = camRef.current;
        el.style.transform = `translate3d(${panX.toFixed(1)}px, ${panY.toFixed(1)}px, 0) scale(${scale.toFixed(4)})`;
        const inv = 1 / Math.max(0.08, scale);
        el.style.setProperty('--inv-scale', Math.min(4.2, Math.max(0.9, inv)).toFixed(3));
        el.style.setProperty('--pin-scale', Math.min(2.1, Math.max(0.9, inv * 0.8)).toFixed(3));
      });
    }

    if (zoomReadoutTimerRef.current) window.clearTimeout(zoomReadoutTimerRef.current);
    zoomReadoutTimerRef.current = window.setTimeout(() => {
      setZoomPercent(Math.max(1, Math.round(camRef.current.scale * 100)));
    }, 45);

    if (persist) {
      if (saveCamTimerRef.current) window.clearTimeout(saveCamTimerRef.current);
      saveCamTimerRef.current = window.setTimeout(() => {
        const { panX, panY, scale } = camRef.current;
        void bridge.rpc('save_viewport', { panX, panY, scale }).catch(() => undefined);
      }, 450);
    }
  }, []);

  const fitElementInViewport = useCallback(
    (targetEl: HTMLElement, maxScale = 0.95) => {
      const vp = viewportRef.current;
      const world = worldRef.current;
      if (!vp || !world) return;

      const vpRect = vp.getBoundingClientRect();
      // Compute unscaled offset relative to worldRef
      let offX = 0;
      let offY = 0;
      let cur: HTMLElement | null = targetEl;
      while (cur && cur !== world) {
        offX += cur.offsetLeft;
        offY += cur.offsetTop;
        cur = cur.offsetParent as HTMLElement | null;
      }
      const w = Math.max(200, targetEl.offsetWidth);
      const h = Math.max(160, targetEl.offsetHeight);

      const padX = vpRect.width < 520 ? 16 : 56;
      const padTop = vpRect.width < 760 ? 94 : 64;
      const padBottom = 78;
      const availW = Math.max(140, vpRect.width - padX * 2);
      const availH = Math.max(140, vpRect.height - padTop - padBottom);

      const scale = Math.min(maxScale, Math.max(MIN_SCALE, Math.min(availW / w, availH / h)));
      camRef.current = {
        scale,
        panX: padX + (availW - w * scale) / 2 - offX * scale,
        panY: padTop + (availH - h * scale) / 2 - offY * scale,
      };
      applyCameraTransform(true);
    },
    [applyCameraTransform]
  );

  const fitAllOnBoard = useCallback(() => {
    const vp = viewportRef.current;
    const world = worldRef.current;
    if (!vp || !world) return;
    const vpRect = vp.getBoundingClientRect();
    const w = Math.max(480, world.scrollWidth);
    const h = Math.max(320, world.scrollHeight - 80);
    const padX = vpRect.width < 520 ? 14 : 44;
    const padTop = vpRect.width < 760 ? 92 : 60;
    const padBottom = 72;
    const availW = Math.max(140, vpRect.width - padX * 2);
    const availH = Math.max(140, vpRect.height - padTop - padBottom);
    const scale = Math.min(0.95, Math.max(MIN_SCALE, Math.min(availW / w, availH / h)));

    camRef.current = {
      scale,
      panX: padX + Math.max(0, (availW - w * scale) / 2),
      panY: padTop + Math.max(0, (availH - h * scale) / 2),
    };
    applyCameraTransform(true);
  }, [applyCameraTransform]);

  const ensureShotVisibleDuringScenePlay = useCallback(
    (shotId: string) => {
      const vp = viewportRef.current;
      const world = worldRef.current;
      const cardEl = shotCardRefs.current.get(shotId);
      if (!vp || !world || !cardEl) return;

      const vpRect = vp.getBoundingClientRect();
      const cardRect = cardEl.getBoundingClientRect();
      const marginX = 32;
      const topSafe = vpRect.width < 760 ? 94 : 60;
      const botSafe = 76;

      let nextPanX = camRef.current.panX;
      let nextPanY = camRef.current.panY;

      if (cardRect.right > vpRect.right - marginX) {
        nextPanX -= cardRect.right - (vpRect.right - marginX);
      } else if (cardRect.left < vpRect.left + marginX) {
        nextPanX += vpRect.left + marginX - cardRect.left;
      }

      if (cardRect.bottom > vpRect.bottom - botSafe) {
        nextPanY -= cardRect.bottom - (vpRect.bottom - botSafe);
      } else if (cardRect.top < vpRect.top + topSafe) {
        nextPanY += vpRect.top + topSafe - cardRect.top;
      }

      if (nextPanX !== camRef.current.panX || nextPanY !== camRef.current.panY) {
        camRef.current = { ...camRef.current, panX: nextPanX, panY: nextPanY };
        applyCameraTransform(false);
      }
    },
    [applyCameraTransform]
  );

  // Boot MCP / HTTP bridge
  useEffect(() => {
    const applyFocusFromPayload = (payload: MotionBoardPayload) => {
      window.requestAnimationFrame(() => {
        if (payload.focusShotId) {
          const el = shotCardRefs.current.get(payload.focusShotId);
          if (el) {
            fitElementInViewport(el, 0.9);
            return;
          }
        }
        if (payload.focusSceneId) {
          const scEl = sceneRowRefs.current.get(payload.focusSceneId);
          if (scEl) {
            fitElementInViewport(scEl, 0.85);
          }
        }
      });
    };

    bridge.onBoardError = (message: string) => showToast(message);
    bridge.onHistory = (h: HistoryInfo) =>
      setHistory((cur) =>
        cur.canUndo === h.canUndo && cur.canRedo === h.canRedo && cur.undoLabel === h.undoLabel && cur.redoLabel === h.redoLabel
          ? cur
          : h
      );

    bridge.onPayloadUpdate = (payload: MotionBoardPayload) => {
      setServerOrigin(payload.serverOrigin);
      setManifest(payload.manifest);
      if (payload.storyboards) setStoryboards(payload.storyboards);
      if (payload.focusShotId || payload.focusSceneId) {
        applyFocusFromPayload(payload);
      }
    };

    void bridge
      .init()
      .then((payload) => {
        setServerOrigin(payload.serverOrigin);
        setManifest(payload.manifest);
        if (payload.storyboards) setStoryboards(payload.storyboards);
        if (payload.manifest.wheelMode) {
          setWheelMode(payload.manifest.wheelMode);
          wheelModeRef.current = payload.manifest.wheelMode;
        }
        if (payload.manifest.viewport) {
          camRef.current = { ...payload.manifest.viewport };
          setZoomPercent(Math.max(1, Math.round(payload.manifest.viewport.scale * 100)));
        }
        window.requestAnimationFrame(() => {
          applyCameraTransform(false);
          if (payload.focusShotId || payload.focusSceneId) {
            applyFocusFromPayload(payload);
          }
        });
      })
      .catch((err) => showToast(`Ошибка подключения: ${shortError(err)}`));
  }, [applyCameraTransform, fitElementInViewport, showToast]);

  // ---------- Театр-плеер (v1.2.0) ----------
  // Открытие: проигрывание на холсте останавливается (один живой <video> — в плеере), меню и чат закрываются.
  // Несохранённый черновик комментария к ДРУГОМУ шоту не теряем: плеер не откроется, пока его не сохранят или не отменят.
  const openLightbox = useCallback(
    (shotId: string) => {
      const d = draftCommentRef.current;
      if (d && d.shotId !== shotId && draftTextRef.current.trim()) {
        showToast(`Сначала сохраните или отмените комментарий к шоту ${d.shotId}`);
        return;
      }
      const wasPlaying = playbackRef.current?.shotId === shotId;
      setPlayback(null);
      setOpenMenu('none');
      setChatOpen(false);
      if (d && d.shotId !== shotId) setDraftComment(null);
      setEditingCommentId((cur) => {
        const c = cur ? manifestRef.current?.comments.find((x) => x.id === cur) : null;
        return c && c.shotId === shotId ? cur : null;
      });
      setLightboxAutoPlay(wasPlaying);
      setLightboxShotId(shotId);
      setEditingVoice(null);
      setEditingScene(null);
    },
    [showToast]
  );

  // Закрытие: карточка этого шота становится активной (←/→ продолжают работать на холсте).
  // Черновик с текстом остаётся (он переезжает на карточку), пустой убирается.
  const closeLightbox = useCallback(() => {
    const cur = lightboxShotIdRef.current;
    if (cur) setAwakeShotId(cur);
    setLightboxShotId(null);
    setEditingVoice(null);
    if (!draftTextRef.current.trim()) setDraftComment(null);
  }, []);

  const navigateLightbox = useCallback(
    (shotId: string, wasPlaying: boolean) => {
      if (draftCommentRef.current && draftTextRef.current.trim()) {
        showToast('Сначала сохраните или отмените комментарий');
        return;
      }
      setDraftComment(null);
      setEditingCommentId(null);
      setEditingVoice(null);
      setLightboxAutoPlay(wasPlaying);
      setLightboxShotId(shotId);
    },
    [showToast]
  );

  const stopPlaybackOf = useCallback((shotId: string) => {
    setPlayback((prev) => (prev && prev.shotId === shotId ? null : prev));
  }, []);

  // v1.3.0: действия, объявленные ниже по коду (зум 100%, ⌘Z / ⌘⇧Z); эффект клавиатуры зовёт их через ref
  const keyActionsRef = useRef<{ zoom100: () => void; undo: () => void; redo: () => void }>({
    zoom100: () => undefined,
    undo: () => undefined,
    redo: () => undefined,
  });

  // Keyboard shortcuts (web/keyboard.ts): V / H / C в любой раскладке (по букве или физической клавише),
  // Space (рука), ⌘1 (вписать всё), Esc (закрывает один слой: модалку, меню, чат, комментарий, проигрывание).
  // С ⌘/Ctrl/Alt инструменты не переключаются, в полях ввода и при открытой модалке тоже.
  useEffect(() => {
    const isTyping = () => {
      const el = document.activeElement;
      return (
        el instanceof HTMLInputElement ||
        el instanceof HTMLTextAreaElement ||
        el instanceof HTMLSelectElement ||
        (el instanceof HTMLElement && el.isContentEditable)
      );
    };
    const modalOpen = showNewBoard || showAddShot;
    const lightboxOpen = lightboxShotId !== null;
    // Активная карточка: «разбуженная» кликом, с зарегистрированным плеером (←/→, [ ], L, M, F работают на ней)
    const activeCardApi = !lightboxOpen && awakeShotId ? cardApisRef.current.get(awakeShotId) ?? null : null;

    const onKeyDown = (e: KeyboardEvent) => {
      const cmd = commandForKey(e, {
        typing: isTyping(),
        modalOpen,
        lightboxOpen,
        hasActiveShot: activeCardApi !== null,
      });
      if (!cmd) return;
      if (cmd.type === 'play_pause') {
        e.preventDefault();
        lightboxApiRef.current?.togglePlay?.();
      } else if (cmd.type === 'step_frame') {
        e.preventDefault();
        const api = lightboxOpen ? lightboxApiRef.current : activeCardApi;
        api?.step(cmd.shift ? 0 : cmd.deltaFrames, cmd.shift ? cmd.deltaFrames : 0);
      } else if (cmd.type === 'speed') {
        e.preventDefault();
        const next = nextRate(playbackRate, cmd.dir);
        setPlaybackRate(next);
        if (!lightboxOpen) showToast(`Скорость ${formatRate(next)}`);
      } else if (cmd.type === 'loop') {
        setLoop(!loop);
        if (!lightboxOpen) showToast(loop ? 'Повтор шота выключен' : 'Повтор шота включён (L)');
      } else if (cmd.type === 'mute') {
        setMuted(!muted);
        if (!lightboxOpen) showToast(muted ? 'Звук включён' : 'Звук выключен (M)');
      } else if (cmd.type === 'lightbox') {
        if (lightboxOpen) closeLightbox();
        else if (awakeShotId) openLightbox(awakeShotId);
      } else if (cmd.type === 'fit') {
        e.preventDefault();
        fitAllOnBoard();
      } else if (cmd.type === 'zoom_100') {
        e.preventDefault(); // иначе браузер сбросит масштаб страницы
        keyActionsRef.current.zoom100();
      } else if (cmd.type === 'undo') {
        e.preventDefault();
        keyActionsRef.current.undo();
      } else if (cmd.type === 'redo') {
        e.preventDefault();
        keyActionsRef.current.redo();
      } else if (cmd.type === 'space') {
        e.preventDefault();
        setSpaceHeld(true);
      } else if (cmd.type === 'tool') {
        if (cmd.tool === 'comment') {
          setActiveTool('comment');
        } else {
          setActiveTool(cmd.tool);
          setDraftComment(null);
        }
      } else if (cmd.type === 'escape') {
        const target = escapeTarget({
          modalOpen,
          inlineEditOpen: editingVoice !== null || editingScene !== null,
          menuOpen: openMenu !== 'none',
          chatOpen,
          commentOpen: draftComment !== null || editingCommentId !== null,
          playing: playback !== null,
          lightboxOpen,
        });
        if (target === 'modal') {
          setShowNewBoard(false);
          setShowAddShot(false);
        } else if (target === 'inline') {
          setEditingVoice(null);
          setEditingScene(null);
        } else if (target === 'menu') {
          setOpenMenu('none');
        } else if (target === 'chat') {
          setChatOpen(false);
        } else if (target === 'comment') {
          setDraftComment(null);
          setEditingCommentId(null);
        } else if (target === 'lightbox') {
          closeLightbox();
        } else if (target === 'playback') {
          setPlayback(null);
        }
      }
    };

    const onKeyUp = (e: KeyboardEvent) => {
      if (e.code === 'Space') setSpaceHeld(false);
    };

    // Окно потеряло фокус (⌘Tab, клик в чат, уход из iframe панели) — keyup пробела не придёт: сбрасываем «руку»
    const releaseSpace = () => setSpaceHeld(false);
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') releaseSpace();
    };

    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    window.addEventListener('blur', releaseSpace);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
      window.removeEventListener('blur', releaseSpace);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [
    fitAllOnBoard,
    showNewBoard,
    showAddShot,
    openMenu,
    chatOpen,
    draftComment,
    editingCommentId,
    playback,
    lightboxShotId,
    awakeShotId,
    playbackRate,
    loop,
    muted,
    openLightbox,
    closeLightbox,
    showToast,
    editingVoice,
    editingScene,
  ]);

  const zoomAroundPoint = useCallback(
    (cursorX: number, cursorY: number, zoomFactor: number, persist = true) => {
      const prevScale = camRef.current.scale;
      const nextScale = Math.min(MAX_SCALE, Math.max(MIN_SCALE, prevScale * zoomFactor));
      const worldX = (cursorX - camRef.current.panX) / prevScale;
      const worldY = (cursorY - camRef.current.panY) / prevScale;
      camRef.current = {
        scale: nextScale,
        panX: cursorX - worldX * nextScale,
        panY: cursorY - worldY * nextScale,
      };
      applyCameraTransform(persist);
    },
    [applyCameraTransform]
  );

  // Точный масштаб (25/50/75/100%) вокруг центра экрана: как в меню масштаба Design Board
  const handleSetExactZoom = useCallback(
    (scale: number) => {
      const rect = viewportRef.current?.getBoundingClientRect();
      if (rect) zoomAroundPoint(rect.width / 2, rect.height / 2, scale / Math.max(MIN_SCALE, camRef.current.scale), true);
      setOpenMenu('none');
    },
    [zoomAroundPoint]
  );

  // Mac trackpad pinch & two-finger pan
  useEffect(() => {
    let inSafariGesture = false;
    let lastGestureScale = 1;

    const onWheel = (e: WheelEvent) => {
      // Театр-плеер поверх холста: колесо и щипок не двигают холст под ним (и не зумят страницу)
      if (e.target instanceof Element && e.target.closest('.mb-lightbox')) {
        if (e.ctrlKey || e.metaKey) e.preventDefault();
        return;
      }
      if (
        e.target instanceof HTMLElement &&
        (e.target.closest('.mb-pin-popover') ||
          e.target.closest('.mb-modal') ||
          e.target.closest('.mb-dropdown-menu'))
      ) {
        return;
      }
      const vp = viewportRef.current;
      if (!vp) return;

      if (e.ctrlKey || e.metaKey) {
        e.preventDefault();
        if (inSafariGesture) return;
        const rect = vp.getBoundingClientRect();
        const cursorX = e.clientX - rect.left;
        const cursorY = e.clientY - rect.top;
        const isTrackpadPinch =
          e.ctrlKey && !e.metaKey && e.deltaMode === 0 && Math.abs(e.deltaY) < 40;
        const zoomFactor = isTrackpadPinch
          ? Math.exp(-e.deltaY * 0.022)
          : Math.exp(-Math.max(-60, Math.min(60, e.deltaY)) * 0.0065);
        zoomAroundPoint(cursorX, cursorY, zoomFactor, true);
        return;
      }

      if (vp.contains(e.target as Node)) {
        e.preventDefault();
        if (inSafariGesture) return;
        const rect = vp.getBoundingClientRect();
        const cursorX = e.clientX - rect.left;
        const cursorY = e.clientY - rect.top;

        if (wheelModeRef.current === 'zoom') {
          const clamped = Math.max(-80, Math.min(80, e.deltaY));
          zoomAroundPoint(cursorX, cursorY, Math.exp(-clamped * 0.0045), true);
        } else {
          camRef.current = {
            ...camRef.current,
            panX: camRef.current.panX - e.deltaX,
            panY: camRef.current.panY - e.deltaY,
          };
          applyCameraTransform(true);
        }
      }
    };

    type WebKitGestureEvent = UIEvent & { scale: number; clientX: number; clientY: number };

    const onGestureStart = (ev: Event) => {
      ev.preventDefault();
      if (lightboxShotIdRef.current) return;
      inSafariGesture = true;
      lastGestureScale = (ev as WebKitGestureEvent).scale || 1;
    };
    const onGestureChange = (ev: Event) => {
      ev.preventDefault();
      const vp = viewportRef.current;
      if (!vp || !inSafariGesture) return;
      const ge = ev as WebKitGestureEvent;
      const cur = ge.scale || 1;
      const ratio = cur / Math.max(0.01, lastGestureScale);
      lastGestureScale = cur;
      const rect = vp.getBoundingClientRect();
      zoomAroundPoint(ge.clientX - rect.left, ge.clientY - rect.top, ratio, false);
    };
    const onGestureEnd = (ev: Event) => {
      ev.preventDefault();
      inSafariGesture = false;
      applyCameraTransform(true);
    };

    window.addEventListener('wheel', onWheel, { passive: false, capture: true });
    window.addEventListener('gesturestart', onGestureStart, { passive: false });
    window.addEventListener('gesturechange', onGestureChange, { passive: false });
    window.addEventListener('gestureend', onGestureEnd, { passive: false });
    return () => {
      window.removeEventListener('wheel', onWheel, { capture: true } as EventListenerOptions);
      window.removeEventListener('gesturestart', onGestureStart);
      window.removeEventListener('gesturechange', onGestureChange);
      window.removeEventListener('gestureend', onGestureEnd);
    };
  }, [applyCameraTransform, zoomAroundPoint]);

  const handleStagePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 && e.button !== 1) return;
    setOpenMenu('none');
    setDraftComment(null);
    setEditingCommentId(null);

    const startX = e.clientX;
    const startY = e.clientY;
    const origPanX = camRef.current.panX;
    const origPanY = camRef.current.panY;

    setIsPanning(true);

    const onMove = (ev: PointerEvent) => {
      camRef.current = {
        ...camRef.current,
        panX: origPanX + (ev.clientX - startX),
        panY: origPanY + (ev.clientY - startY),
      };
      applyCameraTransform(false);
    };

    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      setIsPanning(false);
      applyCameraTransform(true);
    };

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  };

  // Group shots into ordered scene rows. v1.3.0: с учётом фильтра; шот в театр-плеере и играющий шот остаются
  // видимыми, даже если перестали подходить под фильтр (иначе смена статуса в плеере закрыла бы его).
  const playingShotId = playback?.shotId ?? null;
  const sceneGroups = useMemo(() => {
    if (!manifest) return [];
    const keep = new Set<string>();
    if (lightboxShotId) keep.add(lightboxShotId);
    if (playingShotId) keep.add(playingShotId);
    return groupScenes(manifest.scenes, manifest.shots, manifest.comments, filter, keep);
  }, [manifest, filter, lightboxShotId, playingShotId]);
  const counts = useMemo(
    () => (manifest ? filterCounts(manifest.shots, manifest.comments) : { all: 0, changes: 0, pins: 0, unapproved: 0 }),
    [manifest]
  );
  const sceneList = useMemo(
    () => (manifest ? sceneSummaries(manifest.scenes, manifest.shots, manifest.comments, filter) : []),
    [manifest, filter]
  );

  // Порядок шотов как на холсте (по сценам): для «Предыдущий / Следующий» в театр-плеере
  const orderedShots = useMemo(() => sceneGroups.flatMap((g) => g.shots), [sceneGroups]);
  const visibleIdsRef = useRef<Set<string>>(new Set());
  visibleIdsRef.current = new Set(orderedShots.map((s) => s.id));
  const lightboxIndex = lightboxShotId ? orderedShots.findIndex((s) => s.id === lightboxShotId) : -1;
  const lightboxShot = lightboxIndex >= 0 ? orderedShots[lightboxIndex] : null;

  // Шот, открытый в плеере, исчез с доски (агент убрал его или ⌘Z отменил его добавление): плеер мягко закрывается,
  // карточки снова держат видео; черновик, правка и инлайн-поле этого шота убираются.
  useEffect(() => {
    if (!manifest) return;
    const has = (id: string) => manifest.shots.some((s) => s.id === id);
    if (lightboxShotId && !has(lightboxShotId)) {
      setLightboxShotId(null);
      setAwakeShotId((cur) => (cur === lightboxShotId ? null : cur));
      showToast(`Шот ${lightboxShotId} больше не на доске — плеер закрыт`);
    }
    if (playback && !has(playback.shotId)) setPlayback(null);
    if (awakeShotId && !has(awakeShotId)) setAwakeShotId(null);
    if (draftComment && !has(draftComment.shotId)) setDraftComment(null);
    if (editingCommentId && !manifest.comments.some((c) => c.id === editingCommentId)) setEditingCommentId(null);
    if (editingVoice && !has(editingVoice.shotId)) setEditingVoice(null);
    if (editingScene && !manifest.scenes.some((sc) => sc.id === editingScene.sceneId)) setEditingScene(null);
  }, [lightboxShotId, manifest, playback, awakeShotId, draftComment, editingCommentId, editingVoice, editingScene, showToast]);

  // Playback handlers: Single Shot & Play Scene sequential queue
  const handleTogglePlaySingle = useCallback((shotId: string) => {
    setAwakeShotId(shotId);
    setPlayback((prev) => {
      if (prev && prev.shotId === shotId && prev.queueShotIds.length === 0) {
        return null;
      }
      return {
        shotId,
        queueShotIds: [],
        sessionKey: Date.now(),
      };
    });
  }, []);

  const handlePlayScene = useCallback(
    (sceneId: string, sceneShots: ShotEntry[]) => {
      if (sceneShots.length === 0) return;
      if (playback?.sceneId === sceneId) {
        setPlayback(null);
        return;
      }
      const ids = sceneShots.map((s) => s.id);
      if (loopRef.current) showToast('Loop не действует в Play Scene: шоты идут подряд');
      setAwakeShotId(ids[0]);
      setPlayback({
        shotId: ids[0],
        queueShotIds: ids,
        sceneId,
        sessionKey: Date.now(),
      });
      window.requestAnimationFrame(() => ensureShotVisibleDuringScenePlay(ids[0]));
    },
    [ensureShotVisibleDuringScenePlay, playback?.sceneId, showToast]
  );

  const handlePlayAll = useCallback(() => {
    if (!manifest || manifest.shots.length === 0) return;
    if (playback && playback.queueShotIds.length > 0 && !playback.sceneId) {
      setPlayback(null);
      return;
    }
    const ids = sceneGroups.flatMap((g) => g.shots.map((s) => s.id));
    if (ids.length === 0) return;
    if (loopRef.current) showToast('Loop не действует в «Весь ролик»: шоты идут подряд');
    setAwakeShotId(ids[0]);
    setPlayback({
      shotId: ids[0],
      queueShotIds: ids,
      sessionKey: Date.now(),
    });
    window.requestAnimationFrame(() => ensureShotVisibleDuringScenePlay(ids[0]));
  }, [ensureShotVisibleDuringScenePlay, manifest, playback, sceneGroups, showToast]);

  const handlePlaybackEnded = useCallback(
    (finishedShotId: string) => {
      setPlayback((prev) => {
        if (!prev || prev.shotId !== finishedShotId) return prev;
        if (prev.queueShotIds.length === 0) return null;
        const idx = prev.queueShotIds.indexOf(finishedShotId);
        if (idx === -1 || idx + 1 >= prev.queueShotIds.length) {
          return null;
        }
        // v1.3.0: шоты, которые за время очереди исчезли с доски или скрылись фильтром, пропускаем
        const nextId = prev.queueShotIds.slice(idx + 1).find((id) => visibleIdsRef.current.has(id));
        if (!nextId) return null;
        setAwakeShotId(nextId);
        window.requestAnimationFrame(() => ensureShotVisibleDuringScenePlay(nextId));
        return {
          ...prev,
          shotId: nextId,
          sessionKey: Date.now(),
        };
      });
    },
    [ensureShotVisibleDuringScenePlay]
  );

  const openComments = useMemo(
    () => (manifest ? manifest.comments.filter((c) => !c.resolved) : []),
    [manifest]
  );
  const approvedCount = useMemo(
    () => (manifest ? manifest.shots.filter((s) => s.status === 'approved').length : 0),
    [manifest]
  );
  const changesCount = useMemo(
    () => (manifest ? manifest.shots.filter((s) => s.status === 'changes_requested').length : 0),
    [manifest]
  );
  const badgeCount = openComments.length + changesCount;

  // RPC Mutations. У каждого вызова есть обработка ошибки: короткое сообщение в тосте, без тихих провалов.
  const failToast = useCallback(
    (what: string) => (err: unknown) => {
      showToast(`${what}: ${shortError(err)}`);
    },
    [showToast]
  );

  const handleSetAspect = (aspect: AspectRatio) => {
    void bridge
      .rpc<MotionBoardPayload>('set_aspect', { aspect })
      .then((res) => {
        if (res?.manifest) setManifest(res.manifest);
        window.setTimeout(() => fitAllOnBoard(), 60);
      })
      .catch(failToast('Формат не изменён'));
  };

  const handleSetShotStatus = (shotId: string, status: ShotStatus) => {
    const previous = manifestRef.current?.shots.find((s) => s.id === shotId)?.status;
    // Optimistic update (с откатом, если сервер не подтвердил)
    setManifest((prev) =>
      prev
        ? {
            ...prev,
            shots: prev.shots.map((s) => (s.id === shotId ? { ...s, status } : s)),
          }
        : prev
    );
    void bridge
      .rpc<MotionBoardPayload>('set_shot_status', { shotId, status })
      .then((res) => {
        if (res?.manifest) setManifest(res.manifest);
      })
      .catch((err) => {
        setManifest((prev) => (prev ? revertOptimisticStatus(prev, shotId, status, previous) : prev));
        showToast(`Статус не сохранён: ${shortError(err)}`);
      });
  };

  const handleDeleteShot = (shotId: string) => {
    const lost = manifestRef.current?.comments.filter((c) => c.shotId === shotId).length ?? 0;
    if (playback?.shotId === shotId) setPlayback(null);
    if (awakeShotId === shotId) setAwakeShotId(null);
    void bridge
      .rpc<MotionBoardPayload>('delete_shot', { shotId, deleteComments: true })
      .then((res) => {
        if (res?.manifest) setManifest(res.manifest);
        showToast(
          lost > 0
            ? `Шот ${shotId} убран с доски вместе с ${lost} ${pluralComments(lost)}`
            : `Шот ${shotId} убран с доски`
        );
      })
      .catch(failToast('Шот не убран'));
  };

  const handleRefreshMedia = () => {
    void bridge
      .rpc<MotionBoardPayload>('refresh_media')
      .then((res) => {
        if (res?.manifest) setManifest(res.manifest);
        showToast('Медиафайлы перечитаны с диска');
      })
      .catch(failToast('Не удалось перечитать медиа'));
  };

  const handleSaveDraftComment = (markChangesRequested: boolean) => {
    const sent = draftCommentRef.current;
    if (!sent || !draftText.trim() || draftSavingRef.current) return;
    const sentText = draftText;
    const args = {
      shotId: sent.shotId,
      kind: sent.kind,
      xPct: sent.xPct,
      yPct: sent.yPct,
      pinSpace: sent.pinSpace,
      timecodeSec: sent.timecodeSec,
      clipOffsetSec: sent.clipOffsetSec,
      comment: sentText.trim(),
      markChangesRequested,
    };
    // Черновик и текст остаются на месте, пока сервер не подтвердил сохранение.
    draftSavingRef.current = true;
    void bridge
      .rpc<MotionBoardPayload>('add_comment', args)
      .then((res) => {
        draftSavingRef.current = false;
        if (planDraftOutcome(true, draftCommentRef.current, sent) === 'clear') {
          setDraftComment(null);
          setDraftText('');
        }
        if (res?.manifest) setManifest(res.manifest);
        // Server started before the pin fix drops `pinSpace`: the pin would be saved as a legacy (stage-relative) one.
        const saved = res?.manifest?.comments?.reduce<ShotComment | null>(
          (m, c) => (!m || c.number > m.number ? c : m),
          null
        );
        if (args.pinSpace === 'frame' && saved && saved.kind === 'pin' && saved.pinSpace !== 'frame') {
          showToast('Комментарий сохранён, но сервер старой версии: перезапустите MCP-сервер, иначе пин может сместиться');
          return;
        }
        showToast('Комментарий сохранён');
      })
      .catch((err) => {
        draftSavingRef.current = false;
        if (planDraftOutcome(false, draftCommentRef.current, sent) === 'restore') {
          setDraftComment(sent);
          setDraftText(sentText);
        }
        showToast(`Комментарий не сохранён: ${shortError(err, 90)}`);
      });
  };

  const handleSaveEditComment = (commentId: string) => {
    if (!editingText.trim()) return;
    // Окно правки закрываем только после подтверждения сервера, иначе текст пропадёт при ошибке.
    void bridge
      .rpc<MotionBoardPayload>('update_comment', { commentId, comment: editingText.trim() })
      .then((res) => {
        if (res?.manifest) setManifest(res.manifest);
        setEditingCommentId((cur) => (cur === commentId ? null : cur));
      })
      .catch(failToast('Правка не сохранена'));
  };

  const handleToggleResolveComment = (c: ShotComment) => {
    setEditingCommentId(null);
    void bridge
      .rpc<MotionBoardPayload>('update_comment', { commentId: c.id, resolved: !c.resolved })
      .then((res) => {
        if (res?.manifest) setManifest(res.manifest);
      })
      .catch(failToast('Комментарий не изменён'));
  };

  const handleDeleteComment = (commentId: string) => {
    setEditingCommentId(null);
    void bridge
      .rpc<MotionBoardPayload>('delete_comment', { commentId })
      .then((res) => {
        if (res?.manifest) setManifest(res.manifest);
      })
      .catch(failToast('Комментарий не удалён'));
  };

  const handleSendChat = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!manifest) return;
    const outcome = await bridge.sendFeedbackToChat({
      storyboardTitle: manifest.title,
      projectDir: manifest.projectDir,
      customMessage: chatPrompt,
      shots: manifest.shots,
      openComments,
      slug: manifest.slug,
    });
    setChatPrompt('');
    setChatOpen(false);
    showToast(
      outcome === 'sent'
        ? 'Правки по шотам отправлены в чат Antigravity'
        : 'Правки скопированы в буфер обмена — вставьте в чат (⌘V)'
    );
  };

  const handleCreateStoryboard = (e: React.FormEvent) => {
    e.preventDefault();
    if (!newBoardTitle.trim()) return;
    void bridge
      .rpc<MotionBoardPayload>('create_or_open_storyboard', {
        title: newBoardTitle.trim(),
        projectDir: newBoardDir.trim() || undefined,
        aspect: newBoardAspect,
      })
      .then((res) => {
        if (res?.manifest) setManifest(res.manifest);
        if (res?.storyboards) setStoryboards(res.storyboards);
        setShowNewBoard(false);
        setNewBoardTitle('');
        setNewBoardDir('');
        showToast('Раскадровка открыта');
      })
      .catch(failToast('Раскадровка не создана'));
  };

  const handleAddShotSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!addShotId.trim()) return;
    const newId = addShotId.trim();
    if (manifestRef.current?.shots.some((s) => s.id === newId)) {
      showToast(`Шот ${newId} уже есть на доске — выберите другой ID`);
      return;
    }
    const tags = addTags
      .split(',')
      .map((t) => t.trim())
      .filter(Boolean);
    void bridge
      .rpc<MotionBoardPayload>('upsert_shots', {
        createOnly: true, // новый шот не должен молча перезаписать существующий
        shots: [
          {
            id: newId,
            sceneId: addSceneId.trim() || 'S01',
            sceneTitle: addSceneTitle.trim() || undefined,
            startSec: Number(addStartSec) || 0,
            endSec: Number(addEndSec) || 4,
            videoPath: addVideoPath.trim() || undefined,
            posterPath: addPosterPath.trim() || undefined,
            voiceLine: addVoiceLine.trim(),
            tags,
          },
        ],
      })
      .then((res) => {
        if (res?.manifest) setManifest(res.manifest);
        setShowAddShot(false);
        setAddShotId('');
        setAddVoiceLine('');
        showToast('Шот добавлен на холст');
      })
      .catch(failToast('Шот не добавлен'));
  };

  const openAddShot = () => {
    const m = manifestRef.current;
    setAddShotId(
      nextFreeShotId(
        addSceneId,
        m ? m.shots.map((s) => s.id) : [],
        m ? m.comments.map((c) => c.shotId) : []
      )
    );
    setShowAddShot(true);
  };

  // ---------- v1.3.0: копирование правок, ⌘Z / ⌘⇧Z, правка реплики и названия сцены ----------
  const handleCopyFeedback = () => {
    const m = manifestRef.current;
    if (!m) return;
    if (feedbackCounts(m).total === 0) {
      showToast('Открытых правок нет — копировать нечего');
      return;
    }
    void bridge
      .copyFeedbackToClipboard(m)
      .then((c) => showToast(`Скопировано правок: ${c.total}`))
      .catch(failToast('Правки не скопированы'));
  };

  const handleHistoryStep = (dir: 'undo' | 'redo') => {
    const h = historyRef.current;
    const can = dir === 'undo' ? h.canUndo : h.canRedo;
    if (!can) {
      showToast(dir === 'undo' ? 'Нечего отменять' : 'Нечего повторять');
      return;
    }
    if (historyBusyRef.current) return; // шаг ещё выполняется: второе нажатие не должно отменить два шага вслепую
    historyBusyRef.current = true;
    const label = (dir === 'undo' ? h.undoLabel : h.redoLabel) || 'правка';
    void bridge
      .rpc<MotionBoardPayload>(dir === 'undo' ? 'undo_board' : 'redo_board')
      .then((res) => {
        if (res?.manifest) setManifest(res.manifest);
        showToast(`${dir === 'undo' ? 'Отменено' : 'Повторено'}: ${label}`);
      })
      .catch(failToast(dir === 'undo' ? 'Отмена не выполнена' : 'Повтор не выполнен'))
      .finally(() => {
        historyBusyRef.current = false;
      });
  };

  // Реплика диктора: сохраняем только реальную правку; при ошибке сервера поле открывается снова с набранным текстом
  const handleSaveVoice = (shotId: string, text: string) => {
    setEditingVoice(null);
    const prevText = manifestRef.current?.shots.find((s) => s.id === shotId)?.voiceLine ?? '';
    const next = text.trim();
    if (next === prevText.trim()) return;
    const patch = (value: string) =>
      setManifest((prev) =>
        prev ? { ...prev, shots: prev.shots.map((s) => (s.id === shotId ? { ...s, voiceLine: value } : s)) } : prev
      );
    patch(next);
    void bridge
      .rpc<MotionBoardPayload>('update_shot', { shotId, voiceLine: next })
      .then((res) => {
        if (res?.manifest) setManifest(res.manifest);
      })
      .catch((err) => {
        patch(prevText);
        setEditingVoice({ shotId, initial: next });
        showToast(`Реплика не сохранена: ${shortError(err, 90)}`);
      });
  };

  const handleRenameScene = (sceneId: string, text: string) => {
    setEditingScene(null);
    const prevTitle = manifestRef.current?.scenes.find((sc) => sc.id === sceneId)?.title ?? '';
    const next = text.trim();
    if (!next) {
      showToast('Название сцены не может быть пустым');
      return;
    }
    if (next === prevTitle) return;
    const patch = (value: string) =>
      setManifest((prev) =>
        prev
          ? {
              ...prev,
              scenes: prev.scenes.map((sc) => (sc.id === sceneId ? { ...sc, title: value } : sc)),
              shots: prev.shots.map((s) => (s.sceneId === sceneId ? { ...s, sceneTitle: value } : s)),
            }
          : prev
      );
    patch(next);
    void bridge
      .rpc<MotionBoardPayload>('rename_scene', { sceneId, title: next })
      .then((res) => {
        if (res?.manifest) setManifest(res.manifest);
      })
      .catch((err) => {
        patch(prevTitle);
        setEditingScene({ sceneId, initial: next });
        showToast(`Название не сохранено: ${shortError(err, 90)}`);
      });
  };

  const fitScene = (sceneId: string) => {
    const el = sceneRowRefs.current.get(sceneId);
    if (el) fitElementInViewport(el, 0.88);
  };

  // Клик по шапке сцены — камера на ряд. По названию — с задержкой: второй клик двойного щелчка открывает правку,
  // и камера не должна уехать между кликами (иначе второй клик попадёт мимо названия).
  const handleSceneTitleClick = (e: React.MouseEvent, sceneId: string) => {
    if (editingScene?.sceneId === sceneId) return;
    if (sceneClickTimerRef.current) {
      window.clearTimeout(sceneClickTimerRef.current);
      sceneClickTimerRef.current = null;
    }
    const onName = e.target instanceof Element && e.target.closest('.mb-scene-name');
    if (!onName) {
      fitScene(sceneId);
      return;
    }
    if (e.detail > 1) return;
    sceneClickTimerRef.current = window.setTimeout(() => {
      sceneClickTimerRef.current = null;
      fitScene(sceneId);
    }, 260);
  };

  const startEditScene = (sceneId: string) => {
    if (sceneClickTimerRef.current) {
      window.clearTimeout(sceneClickTimerRef.current);
      sceneClickTimerRef.current = null;
    }
    setOpenMenu('none');
    setEditingScene({ sceneId });
  };

  const applyFilter = (next: ShotFilter) => {
    setOpenMenu('none');
    if (next === filter) return;
    setFilter(next);
    window.setTimeout(() => fitAllOnBoard(), 60);
  };

  // Переход к сцене из меню «Сцены». Сцена целиком скрыта фильтром — фильтр сбрасывается, чтобы ряд появился.
  const goToScene = (sceneId: string) => {
    setOpenMenu('none');
    const sum = sceneList.find((x) => x.id === sceneId);
    if (filter !== 'all' && sum && sum.visible === 0) {
      setFilter('all');
      showToast(`Фильтр сброшен: в сцене ${sceneId} нет шотов «${FILTER_LABELS[filter]}»`);
      window.setTimeout(() => fitScene(sceneId), 60);
      return;
    }
    fitScene(sceneId);
  };

  keyActionsRef.current = {
    zoom100: () => handleSetExactZoom(1),
    undo: () => handleHistoryStep('undo'),
    redo: () => handleHistoryStep('redo'),
  };

  const fullscreenUrl =
    manifest && serverOrigin
      ? `${serverOrigin}/__mb/board?project=${encodeURIComponent(manifest.projectDir)}`
      : '';

  return (
    <div className="mb-shell">
      {/* TOP-LEFT BAR: STORYBOARD SWITCHER + 16:9 / 9:16 + ADD SHOT */}
      <div className="mb-float-topleft" onPointerDown={(e) => e.stopPropagation()}>
        <div className="mb-pill-bar" style={{ position: 'relative' }}>
          <button
            type="button"
            className={`mb-pill-btn ${openMenu === 'projects' ? 'active' : ''}`}
            onClick={() => setOpenMenu((m) => (m === 'projects' ? 'none' : 'projects'))}
            style={{ maxWidth: 210 }}
            title="Переключить раскадровку ролика"
          >
            <IconFilm size={14} />
            <span
              style={{
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
                fontWeight: 600,
                color: '#ededf0',
              }}
            >
              {manifest?.title || 'Motion Board'}
            </span>
            <IconChevronDown size={12} />
          </button>

          <span className="mb-divider-v" />

          <button
            type="button"
            className={`mb-pill-btn ${manifest?.aspect === '16:9' ? 'active' : ''}`}
            onClick={() => handleSetAspect('16:9')}
            title="Горизонтальный формат 16:9 (YouTube / Remotion)"
          >
            16:9
          </button>
          <button
            type="button"
            className={`mb-pill-btn ${manifest?.aspect === '9:16' ? 'active' : ''}`}
            onClick={() => handleSetAspect('9:16')}
            title="Вертикальный формат 9:16 (Reels / Shorts)"
          >
            9:16
          </button>

          <span className="mb-divider-v" />

          <button
            type="button"
            className="mb-pill-btn"
            onClick={openAddShot}
            title="Добавить карточку шота вручную"
          >
            <IconPlus size={14} />
          </button>

          {/* v1.2.0: Safe Area для 9:16 — строго после «+» (индекс ≥ 4), только вид */}
          {manifest?.aspect === '9:16' && (
            <>
              <span className="mb-divider-v" />
              <button
                type="button"
                className={`mb-pill-btn ${safeArea ? 'active' : ''}`}
                onClick={() => setSafeArea((v) => !v)}
                aria-pressed={safeArea}
                title="Safe Area Reels / Shorts / TikTok: зоны, закрытые интерфейсом (только вид)"
              >
                <IconSafeArea size={14} />
                <span className="mb-hide-narrow">Safe Area</span>
              </button>
            </>
          )}

        </div>

        {/* Меню раскадровок вынесено из .mb-pill-bar: в узкой панели у неё overflow-x:auto и меню обрезалось */}
        {openMenu === 'projects' && (
          <div className="mb-dropdown-menu" style={{ minWidth: 280, left: 1, top: 'calc(100% + 5px)' }}>
            <div
              style={{
                padding: '4px 9px 6px',
                fontSize: 10.5,
                fontWeight: 600,
                letterSpacing: '0.05em',
                textTransform: 'uppercase',
                color: '#71717a',
              }}
            >
              Раскадровки роликов
            </div>

            {storyboards.map((sb) => {
              const isCurrent = sb.projectDir === manifest?.projectDir;
              return (
                <div key={sb.projectDir} style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                  <button
                    type="button"
                    className={`mb-dropdown-row ${isCurrent ? 'selected' : ''}`}
                    onClick={() => {
                      setOpenMenu('none');
                      setPlayback(null);
                      if (!isCurrent) {
                        void bridge
                          .rpc<MotionBoardPayload>('switch_storyboard', {
                            targetProjectDir: sb.projectDir,
                          })
                          .then((res) => {
                            if (res?.manifest) setManifest(res.manifest);
                            if (res?.storyboards) setStoryboards(res.storyboards);
                            window.setTimeout(() => fitAllOnBoard(), 60);
                          })
                          .catch(failToast('Раскадровка не открыта'));
                      }
                    }}
                  >
                    <span
                      style={{
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                      }}
                    >
                      {sb.title}
                    </span>
                    <span style={{ fontSize: 11, color: '#71717a', flexShrink: 0 }}>
                      {sb.aspect} · {sb.shotCount}
                    </span>
                  </button>

                  {storyboards.length > 1 && (
                    <button
                      type="button"
                      className="mb-pill-btn"
                      style={{ padding: 5, flexShrink: 0 }}
                      title="Скрыть из списка (файлы на диске не удаляются)"
                      onClick={(e) => {
                        e.stopPropagation();
                        void bridge
                          .rpc<MotionBoardPayload>('hide_storyboard', {
                            targetProjectDir: sb.projectDir,
                          })
                          .then((res) => {
                            if (res?.manifest) setManifest(res.manifest);
                            if (res?.storyboards) setStoryboards(res.storyboards);
                          })
                          .catch(failToast('Раскадровка не скрыта'));
                      }}
                    >
                      <IconClose size={12} />
                    </button>
                  )}
                </div>
              );
            })}

            <div className="mb-dropdown-sep" />
            <button
              type="button"
              className="mb-dropdown-row"
              onClick={() => {
                setOpenMenu('none');
                setShowNewBoard(true);
              }}
            >
              <span style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <IconPlus size={13} />
                <span>Новая раскадровка…</span>
              </span>
            </button>
          </div>
        )}
      </div>

      {/* TOP-RIGHT BAR: STATUS COUNTS + PLAY ALL + ZOOM + FULLSCREEN */}
      <div className="mb-float-topright" onPointerDown={(e) => e.stopPropagation()}>
        <div className="mb-pill-bar" style={{ position: 'relative' }}>
          {approvedCount > 0 && (
            <span className="mb-stat-pill approved" title="Одобрено шотов">
              ✓ {approvedCount}
            </span>
          )}
          {changesCount > 0 && (
            <span className="mb-stat-pill changes" title="На доработке (changes_requested)">
              ↺ {changesCount}
            </span>
          )}

          {/* v1.3.0: переход по сценам и фильтр — компактные меню; на узком экране (≤ 760 px) скрыты, чтобы верхние
              панели оставались в двух строках и не перекрывали тост. В .mb-float-topleft не ставятся (индексы кнопок). */}
          {manifest && manifest.shots.length > 0 && (
            <>
              <button
                type="button"
                className={`mb-pill-btn mb-hide-narrow mb-scenes-btn ${openMenu === 'scenes' ? 'active' : ''}`}
                onClick={() => setOpenMenu((m) => (m === 'scenes' ? 'none' : 'scenes'))}
                aria-haspopup="menu"
                aria-expanded={openMenu === 'scenes'}
                title="Быстрый переход к сцене"
              >
                <IconRows size={13} />
                <span>Сцены</span>
                <span className="mb-count-tag">{sceneList.length}</span>
                <IconChevronDown size={11} />
              </button>
              <button
                type="button"
                className={`mb-pill-btn mb-hide-narrow mb-filter-btn ${filter !== 'all' ? 'filter-on' : ''} ${
                  openMenu === 'filter' ? 'active' : ''
                }`}
                onClick={() => setOpenMenu((m) => (m === 'filter' ? 'none' : 'filter'))}
                aria-haspopup="menu"
                aria-expanded={openMenu === 'filter'}
                title={filter === 'all' ? 'Фильтр шотов' : `Фильтр: ${FILTER_HINTS[filter]}`}
              >
                <IconFilter size={12} />
                <span>{filter === 'all' ? 'Фильтр' : FILTER_LABELS[filter]}</span>
                {filter !== 'all' && <span className="mb-count-tag">{counts[filter]}</span>}
                <IconChevronDown size={11} />
              </button>
              <span className="mb-divider-v mb-hide-narrow" />
            </>
          )}

          {manifest && manifest.shots.length > 0 && (
            <>
              <button
                type="button"
                className={`mb-pill-btn ${
                  playback && playback.queueShotIds.length > 0 && !playback.sceneId ? 'playing' : ''
                }`}
                onClick={handlePlayAll}
                title="Проиграть все сцены подряд со звуком"
              >
                {playback && playback.queueShotIds.length > 0 && !playback.sceneId ? (
                  <>
                    <IconStop size={12} />
                    <span>Стоп</span>
                  </>
                ) : (
                  <>
                    <IconPlay size={12} />
                    <span>Весь ролик</span>
                  </>
                )}
              </button>
              <span className="mb-divider-v" />
            </>
          )}

          <button
            type="button"
            className="mb-pill-btn"
            onClick={handleRefreshMedia}
            title="Перечитать MP4 и кадры с диска после рендера"
          >
            <IconRefresh size={13} />
          </button>

          <button
            type="button"
            className="mb-pill-btn"
            onClick={fitAllOnBoard}
            title="Вписать все сцены в экран (Shift+1)"
          >
            <IconFit size={13} />
          </button>

          <button
            type="button"
            className="mb-pill-btn"
            onClick={() => setOpenMenu((m) => (m === 'zoom' ? 'none' : 'zoom'))}
            title="Масштаб холста"
          >
            <span style={{ fontVariantNumeric: 'tabular-nums' }}>{zoomPercent}%</span>
            <IconChevronDown size={11} />
          </button>

          {fullscreenUrl && (
            <button
              type="button"
              className="mb-pill-btn"
              onClick={() => bridge.openExternalUrl(fullscreenUrl)}
              title="Открыть Motion Board во весь экран в браузере"
            >
              <IconExternal size={13} />
            </button>
          )}

          {openMenu === 'zoom' && (
            <div
              className="mb-dropdown-menu"
              style={{ right: 0, left: 'auto', minWidth: 200 }}
            >
              <button
                type="button"
                className="mb-dropdown-row"
                onClick={() => {
                  fitAllOnBoard();
                  setOpenMenu('none');
                }}
              >
                <span>Вписать всё</span>
                <span className="mb-count-tag" title="Запасной вариант: ⌘1">Shift+1</span>
              </button>
              {[25, 50, 75, 100].map((pct) => (
                <button
                  key={pct}
                  type="button"
                  className="mb-dropdown-row"
                  onClick={() => handleSetExactZoom(pct / 100)}
                >
                  <span>Масштаб {pct}%</span>
                  {pct === 100 && <span className="mb-count-tag">⌘0</span>}
                </button>
              ))}
              <div className="mb-dropdown-sep" />
              <button
                type="button"
                className="mb-dropdown-row"
                onClick={() => {
                  const next = wheelMode === 'pan' ? 'zoom' : 'pan';
                  setWheelMode(next);
                  wheelModeRef.current = next;
                  void bridge
                    .rpc('save_viewport', { ...camRef.current, wheelMode: next })
                    .catch(failToast('Режим колеса не сохранён'));
                  setOpenMenu('none');
                }}
              >
                <span>Колесо: {wheelMode === 'pan' ? 'Панорама' : 'Зум'}</span>
              </button>
            </div>
          )}

          {openMenu === 'scenes' && (
            <div className="mb-dropdown-menu mb-scenes-menu" role="menu" style={{ right: 0, left: 'auto', minWidth: 300 }}>
              <div className="mb-menu-caption">Сцены ролика</div>
              {sceneList.map((sc) => {
                const hidden = filter !== 'all' && sc.visible === 0;
                return (
                  <button
                    key={sc.id}
                    type="button"
                    role="menuitem"
                    className={`mb-dropdown-row mb-scene-jump ${hidden ? 'dim' : ''}`}
                    data-scene-id={sc.id}
                    onClick={() => goToScene(sc.id)}
                    title={hidden ? 'Сцена скрыта фильтром: клик сбросит фильтр' : 'Перейти к сцене'}
                  >
                    <span className="mb-scene-jump-main">
                      <span className="mb-scene-id-badge small">{sc.id}</span>
                      <span className="mb-scene-jump-title">{sc.title}</span>
                    </span>
                    <span className="mb-scene-jump-meta">
                      {sc.changes > 0 && (
                        <span className="mb-mini-ind changes" title="На доработку">
                          ↺ {sc.changes}
                        </span>
                      )}
                      {sc.openComments > 0 && (
                        <span className="mb-mini-ind pins" title="Открытых пинов и комментариев">
                          ● {sc.openComments}
                        </span>
                      )}
                      <span className="mb-count-tag">
                        {filter !== 'all' ? `${sc.visible}/${sc.total}` : sc.total} {pluralShots(sc.total)}
                      </span>
                    </span>
                  </button>
                );
              })}
            </div>
          )}

          {openMenu === 'filter' && (
            <div className="mb-dropdown-menu mb-filter-menu" role="menu" style={{ right: 0, left: 'auto', minWidth: 230 }}>
              <div className="mb-menu-caption">Показать шоты</div>
              {SHOT_FILTERS.map((f) => (
                <button
                  key={f}
                  type="button"
                  role="menuitemradio"
                  aria-checked={filter === f}
                  className={`mb-dropdown-row ${filter === f ? 'selected' : ''}`}
                  data-filter={f}
                  onClick={() => applyFilter(f)}
                  title={FILTER_HINTS[f]}
                >
                  <span>{FILTER_LABELS[f]}</span>
                  <span className="mb-count-tag">{counts[f]}</span>
                </button>
              ))}
            </div>
          )}
        </div>
      </div>

      {/* INFINITE CANVAS VIEWPORT */}
      <div
        ref={viewportRef}
        className={`mb-viewport ${effectiveTool === 'hand' ? 'hand-mode' : ''} ${
          isPanning ? 'panning' : ''
        }`}
        onPointerDown={handleStagePointerDown}
      >
        <div ref={worldRef} className="mb-world">
          {sceneGroups.length === 0 && filter !== 'all' && manifest && manifest.shots.length > 0 ? (
            // v1.3.0: пустой результат фильтра — это не пустая доска
            <div className="mb-empty-board-card mb-empty-filter-card" onPointerDown={(e) => e.stopPropagation()}>
              <div style={{ fontSize: 16, fontWeight: 700 }}>По фильтру «{FILTER_LABELS[filter]}» шотов нет</div>
              <p style={{ fontSize: 13, lineHeight: 1.5, color: '#9b9ba4' }}>
                На доске {manifest.shots.length} {pluralShots(manifest.shots.length)}, но ни один не подходит под фильтр
                ({FILTER_HINTS[filter].toLowerCase()}).
              </p>
              <div>
                <button type="button" className="mb-btn primary" onClick={() => applyFilter('all')}>
                  <span>Сбросить фильтр</span>
                </button>
              </div>
            </div>
          ) : sceneGroups.length === 0 ? (
            <div
              className="mb-empty-board-card"
              onPointerDown={(e) => e.stopPropagation()}
            >
              <div style={{ fontSize: 16, fontWeight: 700 }}>
                Раскадровка пока пуста
              </div>
              <p style={{ fontSize: 13, lineHeight: 1.5, color: '#9b9ba4' }}>
                Попросите агента разложить шоты ролика через MCP-тул{' '}
                <code>upsert_shots</code> (с локальными путями к MP4/кадрам в{' '}
                <code>~/Movies/akronim/...</code>) или добавьте первый шот вручную.
              </p>
              <div>
                <button
                  type="button"
                  className="mb-btn primary"
                  onClick={openAddShot}
                >
                  <IconPlus size={13} />
                  <span>Добавить первый шот</span>
                </button>
              </div>
            </div>
          ) : (
            sceneGroups.map(({ scene, shots, total }) => {
              const sceneStart = Math.min(...shots.map((s) => s.startSec));
              const sceneEnd = Math.max(...shots.map((s) => s.endSec));
              const sceneDur = Math.max(0, sceneEnd - sceneStart);
              const boardAspect = manifest?.aspect || '16:9';
              // Много шотов: ряд переносится на новые строки (карточки те же, меняется только ширина ряда)
              const stripWidth = sceneStripWidth(
                shots.length,
                dominantAspect(
                  shots.map((sh) => sh.aspect || boardAspect),
                  boardAspect
                )
              );
              const isThisScenePlaying = playback?.sceneId === scene.id;
              const activeIdxInScene = isThisScenePlaying
                ? shots.findIndex((s) => s.id === playback?.shotId) + 1
                : 0;

              return (
                <section
                  key={scene.id}
                  ref={(el) => {
                    if (el) sceneRowRefs.current.set(scene.id, el);
                    else sceneRowRefs.current.delete(scene.id);
                  }}
                  className="mb-scene-row"
                  data-scene-id={scene.id}
                >
                  <div
                    className="mb-scene-header"
                    onPointerDown={(e) => {
                      if (effectiveTool !== 'hand') e.stopPropagation();
                    }}
                  >
                    {/* v1.3.0: шапка — div, а не <button>: внутри открывается поле правки названия (двойной клик) */}
                    <div
                      role="button"
                      tabIndex={0}
                      className={`mb-scene-title-btn ${editingScene?.sceneId === scene.id ? 'editing' : ''}`}
                      onClick={(e) => handleSceneTitleClick(e, scene.id)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' && e.target === e.currentTarget) fitScene(scene.id);
                      }}
                      title="Сфокусировать камеру на ряде этой сцены (двойной клик по названию — переименовать)"
                    >
                      <span className="mb-scene-id-badge">{scene.id}</span>
                      {editingScene?.sceneId === scene.id ? (
                        <InlineTextEdit
                          value={editingScene.initial ?? scene.title}
                          className="mb-scene-name-edit"
                          ariaLabel={`Название сцены ${scene.id}`}
                          maxLength={200}
                          onSave={(text) => handleRenameScene(scene.id, text)}
                          onCancel={() => setEditingScene(null)}
                        />
                      ) : (
                        <span
                          className="mb-scene-name"
                          onDoubleClick={(e) => {
                            e.stopPropagation();
                            startEditScene(scene.id);
                          }}
                        >
                          {scene.title}
                        </span>
                      )}
                      <span className="mb-scene-meta">
                        {shots.length < total ? (
                          <span className="mb-scene-filtered" title={`Фильтр «${FILTER_LABELS[filter]}»: часть шотов скрыта`}>
                            {shots.length} / {total} {total === 1 ? 'шот' : total < 5 ? 'шота' : 'шотов'}
                          </span>
                        ) : (
                          <>
                            {shots.length} {shots.length === 1 ? 'шот' : shots.length < 5 ? 'шота' : 'шотов'}
                          </>
                        )}{' '}
                        · {formatTimecode(sceneStart)}–{formatTimecode(sceneEnd)} ({sceneDur.toFixed(1)}s)
                      </span>
                    </div>

                    <button
                      type="button"
                      className={`mb-play-scene-btn ${isThisScenePlaying ? 'is-playing' : ''}`}
                      onClick={() => handlePlayScene(scene.id, shots)}
                      title="Проиграть все шоты этой сцены подряд со звуком"
                    >
                      {isThisScenePlaying ? (
                        <>
                          <IconStop size={13} />
                          <span>
                            Stop Scene · {activeIdxInScene}/{shots.length}
                          </span>
                        </>
                      ) : (
                        <>
                          <IconPlay size={13} />
                          <span>Play Scene</span>
                        </>
                      )}
                    </button>
                  </div>

                  <div
                    className={`mb-shots-strip ${stripWidth !== undefined ? 'wrapped' : ''}`}
                    style={stripWidth !== undefined ? { width: stripWidth } : undefined}
                  >
                    {shots.map((shot) => {
                      const shotComments = manifest
                        ? manifest.comments.filter((c) => c.shotId === shot.id)
                        : [];
                      const isThisPlaying = playback?.shotId === shot.id;
                      const isQueueActive =
                        isThisPlaying && (playback?.queueShotIds.length ?? 0) > 0;

                      return (
                        <ShotCard
                          key={shot.id}
                          shot={shot}
                          defaultAspect={manifest?.aspect || '16:9'}
                          serverOrigin={serverOrigin}
                          comments={shotComments}
                          nextCommentNumber={manifest?.nextCommentNumber || 1}
                          activeTool={effectiveTool}
                          isAwake={!lightboxShotId && (awakeShotId === shot.id || playback?.shotId === shot.id)}
                          isPlaying={!lightboxShotId && isThisPlaying}
                          isScenePlaybackActive={isQueueActive}
                          playSessionKey={isThisPlaying ? playback?.sessionKey || 0 : 0}
                          draftComment={lightboxShotId ? null : draftComment}
                          draftText={draftText}
                          editingCommentId={lightboxShotId ? null : editingCommentId}
                          editingText={editingText}
                          cardRef={(el) => {
                            if (el) shotCardRefs.current.set(shot.id, el);
                            else shotCardRefs.current.delete(shot.id);
                          }}
                          onFocusShot={setAwakeShotId}
                          onTogglePlaySingle={handleTogglePlaySingle}
                          onPlaybackEnded={handlePlaybackEnded}
                          onNotify={showToast}
                          onSetStatus={handleSetShotStatus}
                          onDeleteShot={handleDeleteShot}
                          onOpenDraftComment={(d) => {
                            setEditingCommentId(null);
                            setDraftText('');
                            setDraftComment(d);
                          }}
                          onDraftTextChange={setDraftText}
                          onSaveDraftComment={handleSaveDraftComment}
                          onCancelDraftComment={() => setDraftComment(null)}
                          onOpenEditComment={(c) => {
                            setDraftComment(null);
                            setEditingText(c.comment);
                            setEditingCommentId(c.id);
                          }}
                          onEditTextChange={setEditingText}
                          onSaveEditComment={handleSaveEditComment}
                          onToggleResolveComment={handleToggleResolveComment}
                          onDeleteComment={handleDeleteComment}
                          onCloseEditComment={() => setEditingCommentId(null)}
                          fps={manifest?.fps || 30}
                          playbackRate={playbackRate}
                          muted={muted}
                          loop={loop}
                          safeArea={safeArea}
                          videoSuspended={lightboxShotId !== null}
                          isLightboxShot={lightboxShotId === shot.id}
                          onOpenLightbox={openLightbox}
                          onStopPlayback={stopPlaybackOf}
                          onRegisterApi={registerCardApi}
                          editingVoice={editingVoice?.shotId === shot.id && !lightboxShotId}
                          editingVoiceInitial={editingVoice?.shotId === shot.id ? editingVoice.initial : undefined}
                          onStartEditVoice={(id) => {
                            setOpenMenu('none');
                            setEditingVoice({ shotId: id });
                          }}
                          onSaveVoice={handleSaveVoice}
                          onCancelEditVoice={() => setEditingVoice(null)}
                        />
                      );
                    })}
                  </div>
                </section>
              );
            })
          )}
        </div>
      </div>

      {/* BOTTOM FLOATING DOCK + CHAT COMPOSER */}
      <div className="mb-bottom-zone" onPointerDown={(e) => e.stopPropagation()}>
        {chatOpen && (
          <form className="mb-chat-composer" onSubmit={handleSendChat}>
            {(openComments.length > 0 || changesCount > 0 || approvedCount > 0) && (
              <div className="mb-chat-context-row">
                {openComments.length > 0 && (
                  <span className="mb-context-chip">Комментов: {openComments.length}</span>
                )}
                {changesCount > 0 && (
                  <span className="mb-context-chip">На доработку: {changesCount}</span>
                )}
                {approvedCount > 0 && (
                  <span className="mb-context-chip">Одобрено: {approvedCount}</span>
                )}
              </div>
            )}

            <div className="mb-chat-input-row">
              <input
                className="mb-chat-input"
                value={chatPrompt}
                onChange={(e) => setChatPrompt(e.target.value)}
                placeholder={
                  badgeCount > 0
                    ? 'Пояснение к правкам для агента (необязательно)…'
                    : 'Напишите задачу по монтажу или шотам…'
                }
                autoFocus
                onKeyDown={(e) => {
                  if (e.key === 'Escape') setChatOpen(false);
                }}
              />
              <button
                type="submit"
                className="mb-chat-send-circle"
                disabled={!chatPrompt.trim() && badgeCount === 0}
                title="Отправить сводку правок в чат Antigravity"
              >
                <IconSendUp size={15} />
              </button>
            </div>
          </form>
        )}

        <div className="mb-dock">
          <button
            type="button"
            className={`mb-dock-tool ${activeTool === 'select' ? 'active' : ''}`}
            onClick={() => {
              setActiveTool('select');
              setDraftComment(null);
            }}
            title="Выбор и проигрывание шотов со звуком по клику (V)"
          >
            <IconCursor size={16} />
          </button>

          <button
            type="button"
            className={`mb-dock-tool ${activeTool === 'hand' ? 'active' : ''}`}
            onClick={() => {
              setActiveTool('hand');
              setDraftComment(null);
            }}
            title="Перемещение по холсту (H или зажатый Пробел)"
          >
            <IconHand size={16} />
          </button>

          <button
            type="button"
            className={`mb-dock-tool ${activeTool === 'comment' ? 'active' : ''}`}
            onClick={() => setActiveTool('comment')}
            title="Поставить пин-комментарий на кадре с таймкодом паузы (C)"
          >
            <IconComment size={16} />
          </button>

          <span className="mb-divider-v" />

          <button
            type="button"
            className={`mb-dock-chat-btn ${badgeCount > 0 ? 'has-badge' : ''}`}
            onClick={() => setChatOpen((v) => !v)}
            title="Отправить все комментарии и статусы шотов в чат"
          >
            <IconSparkChat size={14} />
            <span>Чат{badgeCount > 0 ? ` · ${badgeCount}` : ''}</span>
          </button>

          {/* v1.3.0: свои классы (не .mb-dock-tool), чтобы индексы инструментов 0/1/2 не сдвинулись */}
          <button
            type="button"
            className="mb-dock-copy-btn"
            onClick={handleCopyFeedback}
            title="Скопировать правки для агента в буфер (Claude Code, Paseo, другое окно)"
          >
            <IconCopy size={14} />
            <span className="mb-hide-narrow">Скопировать правки</span>
          </button>

          <span className="mb-divider-v" />

          <button
            type="button"
            className="mb-dock-undo-btn"
            data-action="undo"
            disabled={!history.canUndo}
            onClick={() => handleHistoryStep('undo')}
            title={history.canUndo ? `Отменить: ${history.undoLabel || 'правка'} (⌘Z)` : 'Нечего отменять (⌘Z)'}
          >
            <IconUndo size={15} />
          </button>
          <button
            type="button"
            className="mb-dock-undo-btn"
            data-action="redo"
            disabled={!history.canRedo}
            onClick={() => handleHistoryStep('redo')}
            title={history.canRedo ? `Повторить: ${history.redoLabel || 'правка'} (⌘⇧Z)` : 'Нечего повторять (⌘⇧Z)'}
          >
            <IconRedo size={15} />
          </button>
        </div>
      </div>

      {/* ТЕАТР-ПЛЕЕР (v1.2.0): поверх холста, z-index 95 (под модалками и тостами) */}
      {lightboxShot && manifest && (
        <Lightbox
          key={lightboxShot.id}
          shot={lightboxShot}
          position={{ index: lightboxIndex, total: orderedShots.length }}
          defaultAspect={manifest.aspect}
          serverOrigin={serverOrigin}
          fps={manifest.fps || 30}
          comments={manifest.comments.filter((c) => c.shotId === lightboxShot.id)}
          nextCommentNumber={manifest.nextCommentNumber || 1}
          activeTool={activeTool}
          autoPlay={lightboxAutoPlay}
          playbackRate={playbackRate}
          muted={muted}
          loop={loop}
          safeArea={safeArea}
          onSetRate={setPlaybackRate}
          onToggleLoop={() => setLoop((v) => !v)}
          onToggleMute={() => setMuted((v) => !v)}
          onToggleSafeArea={() => setSafeArea((v) => !v)}
          onTogglePinMode={() => {
            if (activeTool === 'comment') {
              setActiveTool('select');
              setDraftComment(null);
            } else {
              setActiveTool('comment');
            }
          }}
          draftComment={draftComment}
          draftText={draftText}
          editingCommentId={editingCommentId}
          editingText={editingText}
          onOpenDraftComment={(d) => {
            setEditingCommentId(null);
            setDraftText('');
            setDraftComment(d);
          }}
          onDraftTextChange={setDraftText}
          onSaveDraftComment={handleSaveDraftComment}
          onCancelDraftComment={() => setDraftComment(null)}
          onOpenEditComment={(c) => {
            setDraftComment(null);
            setEditingText(c.comment);
            setEditingCommentId(c.id);
          }}
          onEditTextChange={setEditingText}
          onSaveEditComment={handleSaveEditComment}
          onToggleResolveComment={handleToggleResolveComment}
          onDeleteComment={handleDeleteComment}
          onCloseEditComment={() => setEditingCommentId(null)}
          onSetStatus={handleSetShotStatus}
          onPrev={
            lightboxIndex > 0
              ? (wasPlaying) => navigateLightbox(orderedShots[lightboxIndex - 1].id, wasPlaying)
              : null
          }
          onNext={
            lightboxIndex < orderedShots.length - 1
              ? (wasPlaying) => navigateLightbox(orderedShots[lightboxIndex + 1].id, wasPlaying)
              : null
          }
          onClose={closeLightbox}
          onNotify={showToast}
          onRegisterApi={registerLightboxApi}
          editingVoice={editingVoice?.shotId === lightboxShot.id}
          editingVoiceInitial={editingVoice?.shotId === lightboxShot.id ? editingVoice.initial : undefined}
          onStartEditVoice={() => setEditingVoice({ shotId: lightboxShot.id })}
          onSaveVoice={(text) => handleSaveVoice(lightboxShot.id, text)}
          onCancelEditVoice={() => setEditingVoice(null)}
        />
      )}

      {/* MODAL: NEW STORYBOARD */}
      {showNewBoard && (
        <div className="mb-modal-backdrop" onClick={() => setShowNewBoard(false)}>
          <form className="mb-modal" onClick={(e) => e.stopPropagation()} onSubmit={handleCreateStoryboard}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <strong style={{ fontSize: 14 }}>Новая раскадровка</strong>
              <button type="button" className="mb-btn ghost" onClick={() => setShowNewBoard(false)}>
                <IconClose size={13} />
              </button>
            </div>

            <label style={{ display: 'grid', gap: 4 }}>
              <span style={{ color: '#9b9ba4' }}>Название ролика</span>
              <input
                className="mb-input"
                value={newBoardTitle}
                onChange={(e) => setNewBoardTitle(e.target.value)}
                placeholder="Например: Бутылочное горлышко v2"
                autoFocus
                required
              />
            </label>

            <label style={{ display: 'grid', gap: 4 }}>
              <span style={{ color: '#9b9ba4' }}>Папка проекта / медиа (опционально)</span>
              <input
                className="mb-input"
                value={newBoardDir}
                onChange={(e) => setNewBoardDir(e.target.value)}
                placeholder="~/Movies/akronim/butylochnoe-gorlyshko-v2"
              />
            </label>

            <label style={{ display: 'grid', gap: 4 }}>
              <span style={{ color: '#9b9ba4' }}>Формат по умолчанию</span>
              <select
                className="mb-input"
                value={newBoardAspect}
                onChange={(e) => setNewBoardAspect(e.target.value as AspectRatio)}
              >
                <option value="16:9">16:9 — Горизонтальный (YouTube / Remotion)</option>
                <option value="9:16">9:16 — Вертикальный (Reels / Shorts)</option>
              </select>
            </label>

            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 4 }}>
              <button type="button" className="mb-btn ghost" onClick={() => setShowNewBoard(false)}>
                Отмена
              </button>
              <button type="submit" className="mb-btn primary">
                Создать
              </button>
            </div>
          </form>
        </div>
      )}

      {/* MODAL: ADD SHOT MANUALLY */}
      {showAddShot && (
        <div className="mb-modal-backdrop" onClick={() => setShowAddShot(false)}>
          <form className="mb-modal" onClick={(e) => e.stopPropagation()} onSubmit={handleAddShotSubmit}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <strong style={{ fontSize: 14 }}>Добавить шот</strong>
              <button type="button" className="mb-btn ghost" onClick={() => setShowAddShot(false)}>
                <IconClose size={13} />
              </button>
            </div>

            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
              <label style={{ display: 'grid', gap: 4 }}>
                <span style={{ color: '#9b9ba4' }}>ID шота</span>
                <input
                  className="mb-input"
                  value={addShotId}
                  onChange={(e) => setAddShotId(e.target.value)}
                  placeholder="S01-01"
                  required
                />
              </label>
              <label style={{ display: 'grid', gap: 4 }}>
                <span style={{ color: '#9b9ba4' }}>ID сцены</span>
                <input
                  className="mb-input"
                  value={addSceneId}
                  onChange={(e) => setAddSceneId(e.target.value)}
                  placeholder="S01"
                  required
                />
              </label>
            </div>

            <label style={{ display: 'grid', gap: 4 }}>
              <span style={{ color: '#9b9ba4' }}>Название сцены (опционально)</span>
              <input
                className="mb-input"
                value={addSceneTitle}
                onChange={(e) => setAddSceneTitle(e.target.value)}
                placeholder="Сцена 01 · Крючок"
              />
            </label>

            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
              <label style={{ display: 'grid', gap: 4 }}>
                <span style={{ color: '#9b9ba4' }}>Старт (сек)</span>
                <input
                  className="mb-input"
                  type="number"
                  step="0.1"
                  value={addStartSec}
                  onChange={(e) => setAddStartSec(e.target.value)}
                />
              </label>
              <label style={{ display: 'grid', gap: 4 }}>
                <span style={{ color: '#9b9ba4' }}>Конец (сек)</span>
                <input
                  className="mb-input"
                  type="number"
                  step="0.1"
                  value={addEndSec}
                  onChange={(e) => setAddEndSec(e.target.value)}
                />
              </label>
            </div>

            <label style={{ display: 'grid', gap: 4 }}>
              <span style={{ color: '#9b9ba4' }}>Путь к видео MP4 (на диске)</span>
              <input
                className="mb-input"
                value={addVideoPath}
                onChange={(e) => setAddVideoPath(e.target.value)}
                placeholder="~/Movies/akronim/.../s01.mp4"
              />
            </label>

            <label style={{ display: 'grid', gap: 4 }}>
              <span style={{ color: '#9b9ba4' }}>Путь к постеру JPG/PNG (опционально)</span>
              <input
                className="mb-input"
                value={addPosterPath}
                onChange={(e) => setAddPosterPath(e.target.value)}
                placeholder="~/Movies/akronim/.../f00.jpg"
              />
            </label>

            <label style={{ display: 'grid', gap: 4 }}>
              <span style={{ color: '#9b9ba4' }}>Реплика диктора</span>
              <textarea
                className="mb-input"
                style={{ minHeight: 54, resize: 'vertical' }}
                value={addVoiceLine}
                onChange={(e) => setAddVoiceLine(e.target.value)}
                placeholder="Текст озвучки под кадром…"
              />
            </label>

            <label style={{ display: 'grid', gap: 4 }}>
              <span style={{ color: '#9b9ba4' }}>Теги приёмов (через запятую)</span>
              <input
                className="mb-input"
                value={addTags}
                onChange={(e) => setAddTags(e.target.value)}
                placeholder="Anime Cut, 2.5D, Map, SFX"
              />
            </label>

            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 4 }}>
              <button type="button" className="mb-btn ghost" onClick={() => setShowAddShot(false)}>
                Отмена
              </button>
              <button type="submit" className="mb-btn primary">
                Добавить
              </button>
            </div>
          </form>
        </div>
      )}

      {toast && <div className="mb-toast">{toast}</div>}
    </div>
  );
};
