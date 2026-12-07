// v1.3.0: текст правок для агента. Чистые функции без DOM (проверяются в tests/v130.test.ts).
// Один и тот же текст уходит в чат Antigravity (sendFeedbackToChat) и в буфер обмена кнопкой «Скопировать правки»
// (для Claude Code, Paseo, другого окна): в нём есть название доски и projectDir, чтобы агент сразу знал, что обновлять.
import { formatShotRange, formatTimecode, type ShotComment, type StoryboardManifest } from '../server/types';

export type FeedbackSource = Pick<StoryboardManifest, 'title' | 'projectDir' | 'slug' | 'shots' | 'comments'>;

export interface FeedbackCounts {
  openComments: number; // открытые комментарии у шотов на доске
  orphanComments: number; // открытые комментарии шотов, которых на доске больше нет
  changesOnly: number; // шоты «На доработку» без открытых комментариев
  total: number; // сколько правок попадёт в текст
}

export function feedbackCounts(m: FeedbackSource): FeedbackCounts {
  const live = new Set(m.shots.map((s) => s.id));
  const open = m.comments.filter((c) => !c.resolved);
  const openComments = open.filter((c) => live.has(c.shotId)).length;
  const orphanComments = open.length - openComments;
  const withComments = new Set(open.map((c) => c.shotId));
  const changesOnly = m.shots.filter((s) => s.status === 'changes_requested' && !withComments.has(s.id)).length;
  return { openComments, orphanComments, changesOnly, total: openComments + orphanComments + changesOnly };
}

function commentLine(c: ShotComment, range: string): string {
  const atSec = c.timecodeSec !== undefined ? ` · стоп-кадр @ ${formatTimecode(c.timecodeSec)}` : '';
  const pinPos =
    c.kind === 'pin' && c.xPct !== undefined && c.yPct !== undefined
      ? ` · пин (${Math.round(c.xPct)}%, ${Math.round(c.yPct)}%${c.pinSpace === 'frame' ? ' кадра' : ''})`
      : '';
  return `**[#${c.number} · ${c.shotId} (${c.sceneId}) · ${range}${atSec}${pinPos}]**`;
}

// Компактный Markdown со всеми открытыми правками. extraNote — пояснение режиссёра (поле «Чат»), идёт вторым абзацем.
export function buildAgentFeedbackPrompt(m: FeedbackSource, extraNote?: string): string {
  const lines: string[] = [];
  const shotMap = new Map(m.shots.map((s) => [s.id, s]));
  const open = m.comments.filter((c) => !c.resolved).sort((a, b) => a.number - b.number);
  const live = open.filter((c) => shotMap.has(c.shotId));
  const orphans = open.filter((c) => !shotMap.has(c.shotId));
  const withComments = new Set(open.map((c) => c.shotId));
  const changesOnly = m.shots.filter((s) => s.status === 'changes_requested' && !withComments.has(s.id));
  const approved = m.shots.filter((s) => s.status === 'approved');

  lines.push(`Внеси правки по раскадровке «${m.title}» на Motion Board.`);
  lines.push(`Доска: \`projectDir: ${m.projectDir}\`${m.slug ? ` (slug \`${m.slug}\`)` : ''} — передавай этот projectDir во все тулы motion-board.`);
  lines.push('');
  if (extraNote && extraNote.trim()) lines.push(extraNote.trim(), '');

  if (live.length > 0) {
    lines.push(`### Комментарии по шотам (${live.length}):`);
    live.forEach((c, idx) => {
      const sh = shotMap.get(c.shotId)!;
      lines.push(`${idx + 1}. ${commentLine(c, formatShotRange(sh.startSec, sh.endSec))}`, `   - Правка: ${c.comment}`);
    });
    lines.push('');
  }

  if (orphans.length > 0) {
    lines.push(`### Комментарии к шотам, которых больше нет на доске (${orphans.length}):`);
    orphans.forEach((c, idx) => {
      lines.push(`${idx + 1}. ${commentLine(c, 'шот удалён с доски')}`, `   - Правка: ${c.comment}`);
    });
    lines.push('Верни шот с тем же id через `upsert_shots` или закрой эти комментарии через `resolve_comments`.', '');
  }

  if (changesOnly.length > 0) {
    lines.push('### Шоты со статусом `changes_requested` (без комментариев):');
    changesOnly.forEach((s) => {
      lines.push(`- \`${s.id}\` (${s.sceneId}, ${formatShotRange(s.startSec, s.endSec)}) — требует доработки`);
    });
    lines.push('');
  }

  if (live.length === 0 && orphans.length === 0 && changesOnly.length === 0) {
    lines.push('Открытых правок нет.', '');
  }

  if (approved.length > 0) {
    lines.push(`Одобрено (\`approved\`, не трогать): ${approved.map((s) => `\`${s.id}\``).join(', ')}.`, '');
  }

  lines.push(
    'После перерендера обнови шоты через `upsert_shots` и закрой выполненные замечания через `resolve_comments` ' +
      'с короткой пометкой, что сделано: `resolutions: {"<номер>": "что исправлено"}` (или общей `resolution`).'
  );
  return lines.join('\n');
}
