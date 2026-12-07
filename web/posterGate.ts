// Очередь загрузки постеров на стороне страницы.
// У браузера лимит ~6 соединений на адрес, одно занято SSE; если запросить сразу сотню постеров, кнопки (OK, комментарий,
// статус) встают в ту же очередь и «залипают». Поэтому карточка получает «слот» на загрузку кадра только когда она в области
// видимости, а одновременно грузится не больше MAX_PARALLEL_POSTERS кадров (остальные ждут в очереди). Ушла из области
// видимости до загрузки — слот отдаётся, запрос отменяется (у <img> убирается src).

export const MAX_PARALLEL_POSTERS = 4;
const SLOT_TIMEOUT_MS = 25_000; // страховка: кадр завис и не прислал ни load, ни error

export class PosterGate {
  private active = 0;
  private waiting: Array<{ grant: () => void; cancelled: boolean }> = [];

  constructor(private readonly max: number = MAX_PARALLEL_POSTERS) {}

  get stats(): { active: number; waiting: number } {
    return { active: this.active, waiting: this.waiting.filter((w) => !w.cancelled).length };
  }

  // grant() вызывается, когда слот выдан. Возвращает release(): вызвать, когда кадр загрузился, не загрузился
  // или больше не нужен (безопасно вызывать повторно и до выдачи слота: тогда заявка просто снимается).
  request(grant: () => void): () => void {
    const entry = { grant, cancelled: false };
    let holding = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const release = () => {
      if (entry.cancelled) return;
      entry.cancelled = true;
      if (timer) clearTimeout(timer);
      if (holding) {
        holding = false;
        this.active = Math.max(0, this.active - 1);
        this.pump();
      }
    };

    entry.grant = () => {
      holding = true;
      this.active++;
      timer = setTimeout(release, SLOT_TIMEOUT_MS);
      grant();
    };
    this.waiting.push(entry);
    this.pump();
    return release;
  }

  private pump(): void {
    while (this.active < this.max && this.waiting.length > 0) {
      const next = this.waiting.shift()!;
      if (next.cancelled) continue;
      next.grant();
    }
  }
}

export const posterGate = new PosterGate();

// ---- Видимость карточки (IntersectionObserver с корнем .mb-viewport) ----
// Один наблюдатель на все карточки. Корень задаём явно (а не окно): в боковой панели доска живёт в iframe, и для
// окна rootMargin там не работает. Запас 400 px: кадры подгружаются чуть раньше, чем попадут в экран.
type VisibilityCb = (visible: boolean) => void;
let observer: IntersectionObserver | null = null;
let observerRoot: Element | null = null;
const callbacks = new WeakMap<Element, VisibilityCb>();

function ensureObserver(target: Element): IntersectionObserver | null {
  if (typeof IntersectionObserver === 'undefined') return null;
  const root = target.closest('.mb-viewport');
  if (observer && observerRoot === root) return observer;
  observer?.disconnect();
  observerRoot = root;
  observer = new IntersectionObserver(
    (entries) => {
      for (const e of entries) callbacks.get(e.target)?.(e.isIntersecting);
    },
    { root, rootMargin: '400px' }
  );
  return observer;
}

// Следит за видимостью элемента. Без IntersectionObserver считает элемент видимым сразу.
export function observeVisibility(el: Element, cb: VisibilityCb): () => void {
  const obs = ensureObserver(el);
  if (!obs) {
    cb(true);
    return () => undefined;
  }
  callbacks.set(el, cb);
  obs.observe(el);
  return () => {
    obs.unobserve(el);
    callbacks.delete(el);
  };
}
