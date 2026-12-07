// v1.3.0: фильтры шотов и сводка сцен для быстрого перехода. Чистые функции (tests/v130.test.ts).
// Фильтр — только вид: не пишется в board.json, не шлёт RPC и не попадает в историю ⌘Z.
import type { SceneEntry, ShotComment, ShotEntry } from '../server/types';

export type ShotFilter = 'all' | 'changes' | 'pins' | 'unapproved';

export const SHOT_FILTERS: ShotFilter[] = ['all', 'changes', 'pins', 'unapproved'];

export const FILTER_LABELS: Record<ShotFilter, string> = {
  all: 'Все',
  changes: 'Правки',
  pins: 'С пинами',
  unapproved: 'Не одобрено',
};

export const FILTER_HINTS: Record<ShotFilter, string> = {
  all: 'Все шоты доски',
  changes: 'Статус «На доработку» (changes_requested)',
  pins: 'Есть хотя бы один открытый пин или комментарий',
  unapproved: 'Черновики и «На доработку» (не approved)',
};

// Шоты, у которых есть открытый (нерешённый) комментарий или пин
export function shotIdsWithOpenComments(comments: ShotComment[]): Set<string> {
  return new Set(comments.filter((c) => !c.resolved).map((c) => c.shotId));
}

export function shotMatchesFilter(shot: ShotEntry, filter: ShotFilter, openIds: Set<string>): boolean {
  switch (filter) {
    case 'changes':
      return shot.status === 'changes_requested';
    case 'pins':
      return openIds.has(shot.id);
    case 'unapproved':
      return shot.status !== 'approved';
    default:
      return true;
  }
}

export function filterCounts(shots: ShotEntry[], comments: ShotComment[]): Record<ShotFilter, number> {
  const openIds = shotIdsWithOpenComments(comments);
  const out: Record<ShotFilter, number> = { all: 0, changes: 0, pins: 0, unapproved: 0 };
  for (const s of shots) {
    for (const f of SHOT_FILTERS) if (shotMatchesFilter(s, f, openIds)) out[f]++;
  }
  return out;
}

export interface SceneGroup {
  scene: SceneEntry;
  shots: ShotEntry[]; // видимые по фильтру (в порядке доски)
  total: number; // всего шотов сцены
}

// Ряды сцен с учётом фильтра. keepIds — шоты, которые остаются видимыми, даже если перестали подходить под фильтр
// (открыт в театр-плеере, сейчас играет): иначе смена статуса в плеере закрыла бы его или оборвала Play Scene.
// Сцены без видимых шотов скрываются; без фильтра — как раньше (сцены без шотов не показываются).
export function groupScenes(
  scenes: SceneEntry[],
  shots: ShotEntry[],
  comments: ShotComment[],
  filter: ShotFilter,
  keepIds: ReadonlySet<string> = new Set()
): SceneGroup[] {
  const openIds = shotIdsWithOpenComments(comments);
  const all = new Map<string, ShotEntry[]>();
  for (const sh of shots) {
    const list = all.get(sh.sceneId) || [];
    list.push(sh);
    all.set(sh.sceneId, list);
  }
  return scenes
    .map((scene) => {
      const list = all.get(scene.id) || [];
      const visible = filter === 'all' ? list : list.filter((s) => shotMatchesFilter(s, filter, openIds) || keepIds.has(s.id));
      return { scene, shots: visible, total: list.length };
    })
    .filter((g) => g.shots.length > 0);
}

export interface SceneSummary {
  id: string;
  title: string;
  total: number;
  visible: number;
  changes: number; // шотов «На доработку»
  openComments: number; // открытых комментариев/пинов в сцене (у шотов на доске)
}

// Строки меню «Сцены»: все сцены с шотами (в том числе скрытые фильтром — у них visible = 0)
export function sceneSummaries(
  scenes: SceneEntry[],
  shots: ShotEntry[],
  comments: ShotComment[],
  filter: ShotFilter
): SceneSummary[] {
  const openIds = shotIdsWithOpenComments(comments);
  const live = new Set(shots.map((s) => s.id));
  return scenes
    .map((sc) => {
      const list = shots.filter((s) => s.sceneId === sc.id);
      const ids = new Set(list.map((s) => s.id));
      return {
        id: sc.id,
        title: sc.title,
        total: list.length,
        visible: list.filter((s) => shotMatchesFilter(s, filter, openIds)).length,
        changes: list.filter((s) => s.status === 'changes_requested').length,
        openComments: comments.filter((c) => !c.resolved && ids.has(c.shotId) && live.has(c.shotId)).length,
      };
    })
    .filter((s) => s.total > 0);
}

export function pluralShots(n: number): string {
  const m10 = n % 10;
  const m100 = n % 100;
  if (m10 === 1 && m100 !== 11) return 'шот';
  if (m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14)) return 'шота';
  return 'шотов';
}
