// Горячие клавиши доски. Чистые функции без DOM и React (проверяются в tests/keyboard.test.ts).
//
// Правила:
//  - V / H / C работают в любой раскладке: если нажата латинская буква, берём её (Dvorak, Colemak, QWERTY),
//    иначе (русская «м», «р», «с» и т.п.) берём физическую клавишу по `code` (KeyV, KeyH, KeyC);
//  - с ⌘ / Ctrl / Alt инструменты не переключаются (⌘C, ⌘V, ⌘A, ⌘H остаются системными); исключение: ⌘1 / Ctrl+1;
//  - в полях ввода, во время набора через IME и при открытой модалке инструменты и пробел не перехватываются;
//  - Esc обрабатывается всегда, а что именно закрыть, решает escapeTarget (слоями: модалка, меню, чат,
//    черновик/правка комментария, проигрывание).

export type ToolKeyName = 'select' | 'hand' | 'comment';

// v1.2.0 (только при открытом театр-плеере или активной карточке шота, вне полей ввода и модалок):
//  ←/→ — ±1 кадр, Shift+←/→ — ±1 с; [ / ] (и < / >) — скорость; L — повтор шота; M — звук; F — театр-плеер;
//  в плеере пробел — Play/Pause (а не «рука»).
// v1.3.0: Shift+1 — «вписать всё» (⌘1 / Ctrl+1 остаются запасными), ⌘0 / Ctrl+0 — масштаб 100%;
//  ⌘Z / Ctrl+Z — отмена, ⌘⇧Z / Ctrl+⇧Z / Ctrl+Y — повтор (в любой раскладке, не в полях ввода и не при модалке).
export type KeyCommand =
  | { type: 'tool'; tool: ToolKeyName }
  | { type: 'fit' }
  | { type: 'space' }
  | { type: 'escape' }
  | { type: 'play_pause' }
  | { type: 'step_frame'; deltaFrames: -1 | 1; shift: boolean }
  | { type: 'speed'; dir: -1 | 1 }
  | { type: 'loop' }
  | { type: 'mute' }
  | { type: 'lightbox' }
  | { type: 'zoom_100' }
  | { type: 'undo' }
  | { type: 'redo' }
  | null;

export interface KeyInfo {
  key: string;
  code: string;
  metaKey?: boolean;
  ctrlKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
  isComposing?: boolean;
}

export interface KeyContext {
  typing: boolean; // фокус в поле ввода
  modalOpen: boolean;
  lightboxOpen?: boolean; // открыт театр-плеер
  hasActiveShot?: boolean; // есть активная («разбуженная») карточка шота на холсте
}

const TOOL_BY_LETTER: Record<string, ToolKeyName> = { v: 'select', h: 'hand', c: 'comment' };

// Буква клавиши: латинская по `key`, буква другого алфавита — по физической клавише `code`, остальное — null
export function letterOfKey(e: Pick<KeyInfo, 'key' | 'code'>): string | null {
  if (/^[a-zA-Z]$/.test(e.key)) return e.key.toLowerCase();
  // Физическая клавиша — только когда на ней буква другого алфавита (русская «м», «р», «с»).
  // Знаки препинания (Dvorak: «.» на месте KeyV) и мёртвые клавиши инструментом не считаем.
  if (!/^\p{L}$/u.test(e.key)) return null;
  const m = /^Key([A-Z])$/.exec(e.code);
  return m ? m[1].toLowerCase() : null;
}

export function commandForKey(e: KeyInfo, ctx: KeyContext): KeyCommand {
  if (e.isComposing) return null;
  if (e.key === 'Escape' || e.code === 'Escape') return { type: 'escape' };
  if (ctx.typing) return null;

  if (e.metaKey || e.ctrlKey) {
    if (!e.altKey && (e.code === 'Digit1' || e.key === '1')) return { type: 'fit' };
    // ⌘0 / Ctrl+0 по физической клавише (браузер иначе сбросит масштаб страницы — preventDefault делает App)
    if (!e.altKey && !e.shiftKey && (e.code === 'Digit0' || e.key === '0')) return { type: 'zoom_100' };
    if (!e.altKey && !ctx.modalOpen) {
      const letter = letterOfKey(e); // «я» в русской раскладке — физическая KeyZ
      if (letter === 'z') return e.shiftKey ? { type: 'redo' } : { type: 'undo' };
      if (letter === 'y' && e.ctrlKey && !e.metaKey && !e.shiftKey) return { type: 'redo' };
    }
    return null; // ⌘C, ⌘V, ⌘A, ⌘H, Ctrl+C ... не наши
  }
  if (e.altKey) return null;
  if (ctx.modalOpen) return null;

  // Shift+1 (в EN и RU раскладках key === '!', поэтому по физической клавише Digit1)
  if (e.shiftKey && e.code === 'Digit1') return { type: 'fit' };

  const player = Boolean(ctx.lightboxOpen || ctx.hasActiveShot);

  if (e.code === 'Space' || e.key === ' ') return ctx.lightboxOpen ? { type: 'play_pause' } : { type: 'space' };

  if (player) {
    if (e.key === 'ArrowLeft' || e.code === 'ArrowLeft') return { type: 'step_frame', deltaFrames: -1, shift: Boolean(e.shiftKey) };
    if (e.key === 'ArrowRight' || e.code === 'ArrowRight') return { type: 'step_frame', deltaFrames: 1, shift: Boolean(e.shiftKey) };
    // [ и ] по физической клавише (в русской раскладке там «х» и «ъ»), < и > — Shift+, и Shift+.
    if (e.code === 'BracketLeft' || e.key === '[' || e.key === '<' || (e.shiftKey && e.code === 'Comma')) return { type: 'speed', dir: -1 };
    if (e.code === 'BracketRight' || e.key === ']' || e.key === '>' || (e.shiftKey && e.code === 'Period')) return { type: 'speed', dir: 1 };
  }

  const letter = letterOfKey(e);
  if (player && letter === 'l') return { type: 'loop' };
  if (player && letter === 'm') return { type: 'mute' };
  if (player && letter === 'f') return { type: 'lightbox' };
  const tool = letter ? TOOL_BY_LETTER[letter] : undefined;
  return tool ? { type: 'tool', tool } : null;
}

export interface EscapeState {
  modalOpen: boolean;
  inlineEditOpen?: boolean; // v1.3.0: правка реплики или названия сцены на месте — закрывается первой после модалки
  menuOpen: boolean;
  chatOpen: boolean;
  commentOpen: boolean; // открыт черновик или правка комментария
  playing: boolean;
  lightboxOpen?: boolean; // театр-плеер: закрывается после поповера комментария, но раньше остановки проигрывания
}

export type EscapeTarget = 'modal' | 'inline' | 'menu' | 'chat' | 'comment' | 'lightbox' | 'playback' | null;

// Одно нажатие Esc закрывает один слой: сначала самый верхний.
export function escapeTarget(s: EscapeState): EscapeTarget {
  if (s.modalOpen) return 'modal';
  if (s.inlineEditOpen) return 'inline';
  if (s.menuOpen) return 'menu';
  if (s.chatOpen) return 'chat';
  if (s.commentOpen) return 'comment';
  if (s.lightboxOpen) return 'lightbox';
  if (s.playing) return 'playback';
  return null;
}
