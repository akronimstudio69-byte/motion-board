// Чистые функции «не терять данные»: тексты ошибок, подтверждение удаления, свободный ID шота,
// откат оптимистичного статуса и решение, что делать с черновиком после ответа сервера.
// Без DOM и React, чтобы проверять тестами (tests/safety.test.ts).

import type { ShotStatus, StoryboardManifest } from '../server/types';

// Ошибка вызова сервера. message — уже человеческий текст из ответа сервера.
export class RpcError extends Error {
  code?: string;
  status?: number;
  constructor(message: string, code?: string, status?: number) {
    super(message);
    this.name = 'RpcError';
    this.code = code;
    this.status = status;
  }
}

// Короткий текст ошибки для тоста: без префиксов «Error:» и «MCP error -32603:», в одну строку, не длиннее max.
export function shortError(err: unknown, max = 110): string {
  const raw = err instanceof Error ? err.message : String(err ?? '');
  const clean = raw
    .replace(/^(Error|RpcError|McpError):\s*/i, '')
    .replace(/^MCP error -?\d+:\s*/i, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!clean) return 'неизвестная ошибка';
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

// Разбор не-200 ответа сервера: берём поле error из JSON, иначе пишем код ответа.
export async function readHttpError(res: { status: number; json: () => Promise<unknown> }): Promise<RpcError> {
  let body: { error?: unknown; code?: unknown } | null = null;
  try {
    body = (await res.json()) as { error?: unknown; code?: unknown };
  } catch {
    body = null;
  }
  const msg = body && typeof body.error === 'string' && body.error ? body.error : `Сервер ответил ${res.status}`;
  const code = body && typeof body.code === 'string' ? body.code : undefined;
  return new RpcError(msg, code, res.status);
}

export function pluralComments(n: number): string {
  const m10 = n % 10;
  const m100 = n % 100;
  if (m10 === 1 && m100 !== 11) return 'комментарий';
  if (m10 >= 2 && m10 <= 4 && (m100 < 10 || m100 >= 20)) return 'комментария';
  return 'комментариев';
}

// Текст кнопки подтверждения удаления шота: если у шота есть комментарии, они исчезнут вместе с ним.
export function deleteConfirmLabel(commentCount: number): string {
  return commentCount > 0
    ? `Убрать шот и ${commentCount} ${pluralComments(commentCount)}`
    : 'Убрать с доски';
}

export function deleteConfirmTitle(commentCount: number, openCount: number): string {
  if (commentCount === 0) return 'Убрать карточку с доски (видеофайл на диске не затрагивается)';
  return `Вместе с шотом удалятся ${commentCount} ${pluralComments(commentCount)} (открытых: ${openCount}). Видеофайл на диске не затрагивается`;
}

// Свободный ID шота в сцене: следующий номер после максимального вида «S01-07»; ID, занятый шотом
// ИЛИ комментарием (в том числе «осиротевшим»), не выдаётся.
export function nextFreeShotId(
  sceneId: string,
  shotIds: Iterable<string>,
  commentShotIds: Iterable<string> = [],
  width = 2
): string {
  const scene = sceneId.trim() || 'S01';
  const taken = new Set<string>([...shotIds, ...commentShotIds]);
  const prefix = `${scene}-`;
  let n = 0;
  for (const id of taken) {
    if (!id.startsWith(prefix)) continue;
    const tail = id.slice(prefix.length);
    if (/^\d+$/.test(tail)) n = Math.max(n, Number(tail));
  }
  n += 1;
  for (let guard = 0; guard < 100000; guard++, n++) {
    const id = `${prefix}${String(n).padStart(width, '0')}`;
    if (!taken.has(id)) return id;
  }
  return `${prefix}${Date.now()}`;
}

// Откат оптимистичного статуса: возвращаем прежний статус, только если на шоте всё ещё наш оптимистичный
// (если за это время пришло более новое состояние от сервера или агента, его не трогаем).
export function revertOptimisticStatus(
  manifest: StoryboardManifest,
  shotId: string,
  optimistic: ShotStatus,
  previous: ShotStatus | undefined
): StoryboardManifest {
  if (!previous) return manifest;
  let changed = false;
  const shots = manifest.shots.map((s) => {
    if (s.id === shotId && s.status === optimistic && s.status !== previous) {
      changed = true;
      return { ...s, status: previous };
    }
    return s;
  });
  return changed ? { ...manifest, shots } : manifest;
}

// Что делать с черновиком комментария после ответа сервера.
//  ok      → 'clear' (если открыт тот же черновик) или 'keep' (человек уже открыл другой);
//  ошибка  → 'restore' (вернуть текст и черновик, если поле свободно или то же), иначе 'keep'.
export function planDraftOutcome<T>(ok: boolean, currentDraft: T | null, sentDraft: T): 'clear' | 'restore' | 'keep' {
  if (ok) return currentDraft === sentDraft ? 'clear' : 'keep';
  return currentDraft === null || currentDraft === sentDraft ? 'restore' : 'keep';
}
