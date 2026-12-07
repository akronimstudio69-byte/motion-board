// v1.3.0: пометка «что исправлено» у закрытых комментариев (resolution / resolvedAt).
// Нет пометки (старые board.json) — ничего не рисуем: всё выглядит как раньше.
import React from 'react';
import type { ShotComment } from '../server/types';

function formatResolvedAt(iso?: string): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getDate())}.${pad(d.getMonth() + 1)} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

// Компактная зелёная строка под текстом решённого чипа: «✓ Поднял титр на 40px»
export const ResolutionNote: React.FC<{ comment: ShotComment }> = ({ comment }) =>
  comment.resolved && comment.resolution ? (
    <span className="mb-resolution-note" title={`Что исправлено: ${comment.resolution}`}>
      ✓ {comment.resolution}
    </span>
  ) : null;

// Блок «Что исправлено» в поповере комментария
export const ResolutionBlock: React.FC<{ comment: ShotComment }> = ({ comment }) => {
  if (!comment.resolved || !comment.resolution) return null;
  const when = formatResolvedAt(comment.resolvedAt);
  return (
    <div className="mb-resolution-block">
      <div className="mb-resolution-head">
        <span>Что исправлено</span>
        {when && <span className="mb-resolution-date">{when}</span>}
      </div>
      <div className="mb-resolution-text">{comment.resolution}</div>
    </div>
  );
};
