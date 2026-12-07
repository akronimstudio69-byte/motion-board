import test from 'node:test';
import assert from 'node:assert/strict';
import { commandForKey, escapeTarget, letterOfKey, type KeyInfo } from '../web/keyboard';

const free = { typing: false, modalOpen: false };
const k = (key: string, code: string, extra: Partial<KeyInfo> = {}): KeyInfo => ({ key, code, ...extra });

// ---------- A7: инструменты в любой раскладке ----------

test('латиница: V / H / C (в том числе с Caps Lock) выбирают инструменты', () => {
  assert.deepEqual(commandForKey(k('v', 'KeyV'), free), { type: 'tool', tool: 'select' });
  assert.deepEqual(commandForKey(k('h', 'KeyH'), free), { type: 'tool', tool: 'hand' });
  assert.deepEqual(commandForKey(k('c', 'KeyC'), free), { type: 'tool', tool: 'comment' });
  assert.deepEqual(commandForKey(k('V', 'KeyV', { shiftKey: true }), free), { type: 'tool', tool: 'select' });
});

test('русская раскладка: «м», «р», «с» работают по физической клавише (KeyV, KeyH, KeyC)', () => {
  assert.deepEqual(commandForKey(k('м', 'KeyV'), free), { type: 'tool', tool: 'select' });
  assert.deepEqual(commandForKey(k('р', 'KeyH'), free), { type: 'tool', tool: 'hand' });
  assert.deepEqual(commandForKey(k('с', 'KeyC'), free), { type: 'tool', tool: 'comment' });
  assert.deepEqual(commandForKey(k('М', 'KeyV', { shiftKey: true }), free), { type: 'tool', tool: 'select' });
});

test('Dvorak/Colemak: латинская буква на клавише важнее физического кода', () => {
  // в Dvorak физическая клавиша KeyJ даёт букву «c»
  assert.deepEqual(commandForKey(k('c', 'KeyJ'), free), { type: 'tool', tool: 'comment' });
  // а физическая KeyV в Dvorak даёт «.», это не инструмент
  assert.equal(commandForKey(k('.', 'KeyV'), free), null);
});

test('letterOfKey: латиница по key, иначе по code, иначе null', () => {
  assert.equal(letterOfKey(k('Q', 'KeyQ')), 'q');
  assert.equal(letterOfKey(k('й', 'KeyQ')), 'q');
  assert.equal(letterOfKey(k('Dead', 'KeyE')), null);
  assert.equal(letterOfKey(k('ё', 'Backquote')), null);
  assert.equal(letterOfKey(k('1', 'Digit1')), null);
  assert.equal(letterOfKey(k('ArrowLeft', 'ArrowLeft')), null);
});

test('другие клавиши не выбирают инструмент', () => {
  for (const [key, code] of [['x', 'KeyX'], ['a', 'KeyA'], ['t', 'KeyT'], ['Enter', 'Enter'], ['Tab', 'Tab']] as const) {
    assert.equal(commandForKey(k(key, code), free), null, key);
  }
});

// ---------- A7: модификаторы и поля ввода ----------

test('⌘C, ⌘V, ⌘A, ⌘H, Ctrl+C, Alt+V (и в русской раскладке) не переключают инструмент', () => {
  for (const [key, code] of [['c', 'KeyC'], ['v', 'KeyV'], ['a', 'KeyA'], ['h', 'KeyH'], ['с', 'KeyC'], ['м', 'KeyV']] as const) {
    assert.equal(commandForKey(k(key, code, { metaKey: true }), free), null, `meta+${key}`);
    assert.equal(commandForKey(k(key, code, { ctrlKey: true }), free), null, `ctrl+${key}`);
    assert.equal(commandForKey(k(key, code, { altKey: true }), free), null, `alt+${key}`);
  }
  assert.equal(commandForKey(k(' ', 'Space', { metaKey: true }), free), null, '⌘Space — Spotlight, не рука');
});

test('⌘1 и Ctrl+1 вписывают всё в любой раскладке; ⌘⌥1 нет', () => {
  assert.deepEqual(commandForKey(k('1', 'Digit1', { metaKey: true }), free), { type: 'fit' });
  assert.deepEqual(commandForKey(k('1', 'Digit1', { ctrlKey: true }), free), { type: 'fit' });
  assert.equal(commandForKey(k('1', 'Digit1', { metaKey: true, altKey: true }), free), null);
});

test('ввод текста в полях и через IME не переключает инструмент и не включает «руку»', () => {
  const typing = { typing: true, modalOpen: false };
  assert.equal(commandForKey(k('v', 'KeyV'), typing), null);
  assert.equal(commandForKey(k('м', 'KeyV'), typing), null);
  assert.equal(commandForKey(k(' ', 'Space'), typing), null);
  assert.equal(commandForKey(k('1', 'Digit1', { metaKey: true }), typing), null);
  assert.equal(commandForKey(k('v', 'KeyV', { isComposing: true }), free), null);
});

test('при открытой модалке инструменты и пробел не перехватываются', () => {
  const modal = { typing: false, modalOpen: true };
  assert.equal(commandForKey(k('v', 'KeyV'), modal), null);
  assert.equal(commandForKey(k(' ', 'Space'), modal), null);
  assert.deepEqual(commandForKey(k('Escape', 'Escape'), modal), { type: 'escape' });
});

// ---------- A8: пробел и Esc ----------

test('пробел включает «руку» (в том числе повтор нажатия)', () => {
  assert.deepEqual(commandForKey(k(' ', 'Space'), free), { type: 'space' });
  assert.deepEqual(commandForKey(k(' ', 'Space'), free), { type: 'space' });
});

test('Esc обрабатывается всегда, даже в поле ввода', () => {
  assert.deepEqual(commandForKey(k('Escape', 'Escape'), { typing: true, modalOpen: false }), { type: 'escape' });
  assert.deepEqual(commandForKey(k('Escape', 'Escape'), free), { type: 'escape' });
});

test('escapeTarget: один Esc закрывает один слой, сверху вниз', () => {
  const all = { modalOpen: true, menuOpen: true, chatOpen: true, commentOpen: true, playing: true };
  assert.equal(escapeTarget(all), 'modal');
  assert.equal(escapeTarget({ ...all, modalOpen: false }), 'menu');
  assert.equal(escapeTarget({ ...all, modalOpen: false, menuOpen: false }), 'chat');
  assert.equal(escapeTarget({ ...all, modalOpen: false, menuOpen: false, chatOpen: false }), 'comment');
  assert.equal(
    escapeTarget({ modalOpen: false, menuOpen: false, chatOpen: false, commentOpen: false, playing: true }),
    'playback'
  );
  assert.equal(
    escapeTarget({ modalOpen: false, menuOpen: false, chatOpen: false, commentOpen: false, playing: false }),
    null
  );
});
