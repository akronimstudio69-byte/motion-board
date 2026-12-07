// Раскладка доски: размеры карточек, перенос ряда сцены на новые строки и границы масштаба.
// Чистые функции (без React и DOM), чтобы их можно было проверять тестами.
import type { AspectRatio } from '../server/types';

// Размеры карточки шота (px в координатах холста). Внешний вид карточек этим файлом не меняется: константы перенесены из ShotCard.
export const HORIZONTAL_STAGE_W = 480;
export const HORIZONTAL_STAGE_H = 270;
export const VERTICAL_STAGE_W = 270;
export const VERTICAL_STAGE_H = 480;
export const VERTICAL_SIDE_COL_W = 260;

export const CARD_GAP_X = 28; // между карточками в строке (как было в .mb-shots-strip)
export const CARD_GAP_Y = 36; // между строками внутри одной сцены

// Границы масштаба холста (Design Board: 0,04–2,0). Нижняя граница раньше была 0,08 и не давала «вписать всё»
// на досках с сотней шотов.
export const MIN_SCALE = 0.04;
export const MAX_SCALE = 2.2;

// Сцена до этого числа шотов остаётся одним рядом, как раньше; больше — переносится на новые строки
export const SCENE_SINGLE_ROW_MAX = 10;

// Во сколько раз сцена из многих шотов должна быть шире, чем выше: примерно как экран (1440×900 ≈ 1,6, с запасом на панели)
const TARGET_WIDTH_TO_HEIGHT = 1.9;
// Примерная высота карточки (замер в Chrome: 404 px в 16:9 и 531 px в 9:16 без комментариев, с длинной репликой выше);
// нужна только для выбора числа колонок
const APPROX_CARD_H: Record<AspectRatio, number> = { '16:9': 420, '9:16': 540 };

export function cardWidthFor(aspect: AspectRatio): number {
  return aspect === '9:16' ? VERTICAL_STAGE_W + VERTICAL_SIDE_COL_W : HORIZONTAL_STAGE_W;
}

// Сколько карточек в строке сцены из `count` шотов. До SCENE_SINGLE_ROW_MAX — все в одну строку.
// Дальше число колонок растёт с корнем из числа шотов, чтобы сцена оставалась «экранной» пропорции (а не башней
// из 20 строк и не лентой на 20 000 px), и выравнивается, чтобы в последней строке не оставалась одна карточка.
export function sceneColumns(count: number, aspect: AspectRatio): number {
  const n = Math.max(0, Math.floor(count));
  if (n <= SCENE_SINGLE_ROW_MAX) return Math.max(1, n);
  const cellW = cardWidthFor(aspect) + CARD_GAP_X;
  const cellH = APPROX_CARD_H[aspect] + CARD_GAP_Y;
  const ideal = Math.ceil(Math.sqrt((TARGET_WIDTH_TO_HEIGHT * n * cellH) / cellW));
  const cols = Math.min(n, Math.max(SCENE_SINGLE_ROW_MAX, ideal));
  const rows = Math.ceil(n / cols);
  return Math.ceil(n / rows);
}

// Ширина ряда сцены в px: `cols` карточек плюс промежутки. undefined — сцена в один ряд, ширина по содержимому, как раньше.
// Задаётся именно width, а не max-width: у «мирового» блока холста ширина по содержимому, и max-width он бы сжал до ширины окна.
export function sceneStripWidth(count: number, aspect: AspectRatio): number | undefined {
  if (count <= SCENE_SINGLE_ROW_MAX) return undefined;
  const cols = sceneColumns(count, aspect);
  return cols * cardWidthFor(aspect) + (cols - 1) * CARD_GAP_X;
}

// Формат, который преобладает в сцене (на нём считается ширина ряда); при равенстве — формат доски
export function dominantAspect(aspects: AspectRatio[], boardAspect: AspectRatio): AspectRatio {
  const v = aspects.filter((a) => a === '9:16').length;
  const h = aspects.length - v;
  if (v === h) return boardAspect;
  return v > h ? '9:16' : '16:9';
}
