// v1.3.0: правка текста прямо на месте (реплика диктора на карточке и в театр-плеере, название сцены).
// Черновик берётся из актуального значения в момент открытия; пока поле открыто, горячие клавиши доски молчат
// (фокус в поле ввода), работает родной undo текста. Сохранение: ⌘Enter / Ctrl+Enter (в однострочном — Enter) или
// уход фокуса; Esc отменяет без сохранения.
import React, { useEffect, useRef, useState } from 'react';

interface Props {
  value: string;
  multiline?: boolean;
  placeholder?: string;
  className?: string;
  ariaLabel?: string;
  maxLength?: number;
  onSave: (text: string) => void;
  onCancel: () => void;
}

export const InlineTextEdit: React.FC<Props> = ({
  value,
  multiline = false,
  placeholder,
  className,
  ariaLabel,
  maxLength,
  onSave,
  onCancel,
}) => {
  const [text, setText] = useState<string>(value);
  const doneRef = useRef<boolean>(false);
  const ref = useRef<HTMLTextAreaElement & HTMLInputElement>(null);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.focus();
    el.select();
  }, []);

  const finish = (save: boolean) => {
    if (doneRef.current) return;
    doneRef.current = true;
    if (save) onSave(text);
    else onCancel();
  };

  const common = {
    ref,
    className: `mb-inline-edit ${className || ''}`.trim(),
    value: text,
    placeholder,
    maxLength,
    'aria-label': ariaLabel,
    onChange: (e: React.ChangeEvent<HTMLTextAreaElement | HTMLInputElement>) => setText(e.target.value),
    onBlur: () => finish(true),
    onKeyDown: (e: React.KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation(); // Esc закрывает только поле, а не плеер/меню под ним
        finish(false);
        return;
      }
      if (e.key === 'Enter' && (!multiline || e.metaKey || e.ctrlKey) && !e.nativeEvent.isComposing) {
        e.preventDefault();
        finish(true);
      }
    },
    // Клики и drag внутри поля не двигают холст, не жмут Play и не открывают плеер
    onPointerDown: (e: React.PointerEvent) => e.stopPropagation(),
    onClick: (e: React.MouseEvent) => e.stopPropagation(),
    onDoubleClick: (e: React.MouseEvent) => e.stopPropagation(),
  };

  return multiline ? <textarea {...common} rows={3} /> : <input type="text" {...common} />;
};
