import test from 'node:test';
import assert from 'node:assert/strict';
import {
  RpcError,
  deleteConfirmLabel,
  deleteConfirmTitle,
  nextFreeShotId,
  planDraftOutcome,
  pluralComments,
  readHttpError,
  revertOptimisticStatus,
  shortError,
} from '../web/safety';
import type { StoryboardManifest } from '../server/types';

// ---------- C2/C5: тексты ошибок ----------

test('shortError: убирает префиксы, схлопывает пробелы, режет по длине', () => {
  assert.equal(shortError(new Error('Error: Шот не найден')), 'Шот не найден');
  assert.equal(shortError(new Error('MCP error -32603: Раскадровка не найдена')), 'Раскадровка не найдена');
  assert.equal(shortError(new Error('a\n  b')), 'a b');
  assert.equal(shortError(''), 'неизвестная ошибка');
  assert.equal(shortError(undefined), 'неизвестная ошибка');
  const long = shortError(new Error('x'.repeat(500)), 50);
  assert.equal(long.length, 50);
  assert.ok(long.endsWith('…'));
});

test('readHttpError: берёт error и code из тела; без тела пишет код ответа', async () => {
  const e1 = await readHttpError({
    status: 404,
    json: async () => ({ error: 'Раскадровка не найдена: «typo»', code: 'board_not_found' }),
  });
  assert.ok(e1 instanceof RpcError);
  assert.equal(e1.message, 'Раскадровка не найдена: «typo»');
  assert.equal(e1.code, 'board_not_found');
  assert.equal(e1.status, 404);
  const e2 = await readHttpError({
    status: 502,
    json: async () => {
      throw new Error('not json');
    },
  });
  assert.equal(e2.message, 'Сервер ответил 502');
});

// ---------- A1: подтверждение удаления шота ----------

test('pluralComments: 1 / 2-4 / 5+ / 11-14 / 21', () => {
  assert.equal(pluralComments(1), 'комментарий');
  assert.equal(pluralComments(2), 'комментария');
  assert.equal(pluralComments(4), 'комментария');
  assert.equal(pluralComments(5), 'комментариев');
  assert.equal(pluralComments(11), 'комментариев');
  assert.equal(pluralComments(14), 'комментариев');
  assert.equal(pluralComments(21), 'комментарий');
  assert.equal(pluralComments(22), 'комментария');
});

test('deleteConfirmLabel: без комментариев текст прежний, с комментариями пишет их число', () => {
  assert.equal(deleteConfirmLabel(0), 'Убрать с доски');
  assert.equal(deleteConfirmLabel(1), 'Убрать шот и 1 комментарий');
  assert.equal(deleteConfirmLabel(3), 'Убрать шот и 3 комментария');
  assert.equal(deleteConfirmLabel(7), 'Убрать шот и 7 комментариев');
  assert.match(deleteConfirmTitle(3, 2), /3 комментария \(открытых: 2\)/);
  assert.match(deleteConfirmTitle(0, 0), /Убрать карточку/);
});

// ---------- A6: свободный ID шота ----------

test('nextFreeShotId: пустая доска, следующий после максимального, пропуск дыр не нужен', () => {
  assert.equal(nextFreeShotId('S01', [], []), 'S01-01');
  assert.equal(nextFreeShotId('S01', ['S01-01', 'S01-02'], []), 'S01-03');
  // после удаления S01-03 при существующих 01, 02, 04 берём следующий после максимума
  assert.equal(nextFreeShotId('S01', ['S01-01', 'S01-02', 'S01-04'], []), 'S01-05');
});

test('nextFreeShotId: старый баг — «число шотов + 1» совпадало с существующим ID', () => {
  // 3 шота в доске, но ID S01-03 уже занят: прежняя формула дала бы S01-04 только если он свободен,
  // а здесь S01-04 занят шотом из другой сцены-префикса — новая функция его не повторяет
  const ids = ['S01-01', 'S01-03', 'S01-04'];
  const old = `S01-${String(ids.length + 1).padStart(2, '0')}`;
  assert.ok(ids.includes(old), 'пример должен воспроизводить коллизию старой формулы');
  const next = nextFreeShotId('S01', ids, []);
  assert.ok(!ids.includes(next));
  assert.equal(next, 'S01-05');
});

test('nextFreeShotId: учитывает сцену, ID комментариев (в т.ч. осиротевших) и нечисловые хвосты', () => {
  assert.equal(nextFreeShotId('S02', ['S01-09', 'S02-01'], []), 'S02-02');
  assert.equal(nextFreeShotId('S01', ['S01-01'], ['S01-02', 'S01-05']), 'S01-06');
  assert.equal(nextFreeShotId('S01', ['S01-hook', 'S01-01'], []), 'S01-02');
  assert.equal(nextFreeShotId('  ', [], []), 'S01-01');
  assert.equal(nextFreeShotId('S01', ['S01-99'], []), 'S01-100');
});

// ---------- C2/C5: откат оптимистичного статуса ----------

function manifestWith(status: 'draft' | 'approved' | 'changes_requested'): StoryboardManifest {
  return {
    version: 1,
    slug: 't',
    title: 't',
    projectDir: '/tmp/t',
    aspect: '16:9',
    fps: 30,
    viewport: { panX: 0, panY: 0, scale: 1 },
    wheelMode: 'pan',
    scenes: [{ id: 'S01', title: 'S01', order: 0 }],
    shots: [
      {
        id: 'S01-01',
        sceneId: 'S01',
        order: 0,
        startSec: 0,
        endSec: 3,
        voiceLine: '',
        tags: [],
        status,
        updatedAt: '',
      },
    ],
    comments: [],
    nextCommentNumber: 1,
  };
}

test('revertOptimisticStatus: возвращает прежний статус, если на шоте всё ещё оптимистичный', () => {
  const optimistic = manifestWith('approved');
  const reverted = revertOptimisticStatus(optimistic, 'S01-01', 'approved', 'draft');
  assert.equal(reverted.shots[0].status, 'draft');
  assert.equal(optimistic.shots[0].status, 'approved', 'исходный объект не мутируется');
});

test('revertOptimisticStatus: не затирает более новое состояние (пришло от сервера или агента)', () => {
  const newer = manifestWith('changes_requested');
  assert.equal(revertOptimisticStatus(newer, 'S01-01', 'approved', 'draft'), newer);
  const same = manifestWith('approved');
  assert.equal(revertOptimisticStatus(same, 'S01-01', 'approved', undefined), same);
  assert.equal(revertOptimisticStatus(same, 'нет-такого', 'approved', 'draft'), same);
});

// ---------- C2: судьба черновика комментария ----------

test('planDraftOutcome: успех очищает только свой черновик', () => {
  const sent = { shotId: 'a' };
  const other = { shotId: 'b' };
  assert.equal(planDraftOutcome(true, sent, sent), 'clear');
  assert.equal(planDraftOutcome(true, other, sent), 'keep', 'человек уже открыл другой черновик');
  assert.equal(planDraftOutcome(true, null, sent), 'keep');
});

test('planDraftOutcome: ошибка не теряет текст — черновик возвращается, чужой не затирается', () => {
  const sent = { shotId: 'a' };
  const other = { shotId: 'b' };
  assert.equal(planDraftOutcome(false, sent, sent), 'restore');
  assert.equal(planDraftOutcome(false, null, sent), 'restore', 'черновик закрыли кликом по холсту во время отправки');
  assert.equal(planDraftOutcome(false, other, sent), 'keep');
});
