export type AspectRatio = '16:9' | '9:16';
export type ShotStatus = 'draft' | 'approved' | 'changes_requested';
export type ToolMode = 'select' | 'hand' | 'comment';

export interface SceneEntry {
  id: string;
  title: string;
  order: number;
}

export interface ShotEntry {
  id: string;
  sceneId: string;
  sceneTitle?: string;
  order: number;
  aspect?: AspectRatio;
  startSec: number;
  endSec: number;
  videoPath?: string;
  videoUrl?: string;
  videoExists?: boolean;
  clipStartSec?: number;
  clipEndSec?: number;
  posterPath?: string;
  posterUrl?: string;
  posterExists?: boolean;
  voiceLine: string;
  tags: string[];
  notes?: string;
  status: ShotStatus;
  updatedAt: string;
}

export interface ShotComment {
  id: string;
  number: number;
  shotId: string;
  sceneId: string;
  kind: 'pin' | 'note';
  xPct?: number;
  yPct?: number;
  // 'frame': xPct/yPct are percent of the source frame (video/poster). Absent = legacy pin, percent of the card stage.
  pinSpace?: 'frame';
  timecodeSec?: number;
  clipOffsetSec?: number;
  comment: string;
  resolved: boolean;
  createdAt: string;
  // v1.3.0: короткая пометка «что исправлено» (resolve_comments / update_comment) и когда комментарий закрыт.
  // В старых board.json полей нет — показываем как раньше.
  resolution?: string;
  resolvedAt?: string;
}

export interface StoryboardInfo {
  slug: string;
  title: string;
  aspect: AspectRatio;
  projectDir: string;
  isStandalone: boolean;
  shotCount: number;
  updatedAt: string;
}

export interface StoryboardManifest {
  version: 1;
  slug: string;
  title: string;
  projectDir: string;
  aspect: AspectRatio;
  fps: number;
  viewport: { panX: number; panY: number; scale: number };
  wheelMode: 'pan' | 'zoom';
  scenes: SceneEntry[];
  shots: ShotEntry[];
  comments: ShotComment[];
  nextCommentNumber: number;
}

export interface MotionBoardPayload {
  serverOrigin: string;
  focusSceneId?: string;
  focusShotId?: string;
  manifest: StoryboardManifest;
  storyboards: StoryboardInfo[];
  // v1.3.0: история ⌘Z / ⌘⇧Z доски (хранится рядом с board.json, в history.json). Старый сервер полей не шлёт.
  canUndo?: boolean;
  canRedo?: boolean;
  undoLabel?: string;
  redoLabel?: string;
}

export function formatTimecode(sec: number): string {
  const safe = Number.isFinite(sec) ? Math.max(0, sec) : 0;
  const totalTenths = Math.round(safe * 10);
  const tenths = totalTenths % 10;
  const totalWholeSec = Math.floor(totalTenths / 10);
  const s = totalWholeSec % 60;
  const totalMin = Math.floor(totalWholeSec / 60);
  if (totalMin >= 60) {
    const h = Math.floor(totalMin / 60);
    const m = totalMin % 60;
    return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${tenths}`;
  }
  return `${String(totalMin).padStart(2, '0')}:${String(s).padStart(2, '0')}.${tenths}`;
}

export function formatShotRange(startSec: number, endSec: number): string {
  const s = Number.isFinite(startSec) ? Math.max(0, startSec) : 0;
  const e = Number.isFinite(endSec) ? Math.max(s, endSec) : s;
  const dur = Math.max(0, e - s);
  return `${formatTimecode(s)}–${formatTimecode(e)} · ${dur.toFixed(1)}s`;
}

export function getCardVideoDimensions(aspect: AspectRatio): { width: number; height: number } {
  if (aspect === '9:16') {
    return { width: 288, height: 512 };
  }
  return { width: 480, height: 270 };
}
