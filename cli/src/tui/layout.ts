// TuiLayout — чистая геометрия полноэкранного кадра (CLI-TUI-6, образец ide-minimal).
// Она не знает содержимого, выбора и состояния: selectedId в layout не хранится —
// это свойство компонентов, а не геометрии. Принимает только размер терминала и
// возвращает ОДИН массив Rect: компоненты рисуют по нему, hit-test клика проверяет
// тот же массив — координаты частей и координаты клика не могут разойтись.
//
// Геометрия (постановка CLI-TUI-6):
//   width >= 100  — sidebar 32, центр справа;
//   60…99         — sidebar 26, центр справа;
//   < 60          — центр на всю ширину + drawer (оверлей списков) ширины <= min(32, width-4).
// Обвязка — header (1 строка сверху), status и composer (по строке снизу): три строки
// на самых крайних размерах остаются, список и лента сжимаются до нуля, но никогда
// не становятся отрицательными.

export type Size = { width: number; height: number };

export type RegionId = 'header' | 'sidebar' | 'main' | 'status' | 'composer' | 'drawer';

/** Прямоугольник области в терминальных ячейках: x/y — левый верхний угол. */
export type Rect = { id: RegionId; x: number; y: number; width: number; height: number };

/** Ширина sidebar по порогам постановки. */
export const SIDEBAR_FULL_MIN = 100;
export const SIDEBAR_NARROW_MIN = 60;
export const SIDEBAR_FULL = 32;
export const SIDEBAR_NARROW = 26;
/** Потолок ширины drawer в узком режиме: min(SIDEBAR_DRAWER_MAX, width - 4). */
export const SIDEBAR_DRAWER_MAX = 32;

/** Строки обвязки: header + status + composer. */
const CHROME_TOTAL = 3;

function nonNegative(value: number): number {
  return Math.max(0, Math.floor(value));
}

/**
 * Разложить экран по размеру. Порядок массива — постоянный: header, sidebar (когда
 * есть), main, drawer (когда есть), status, composer. При height < 3 нижние области
 * получают нулевую высоту: геометрия остаётся честной (без отрицательных чисел),
 * а не выдумывает несуществующий экран.
 */
export function layoutRegions(size: Size): Rect[] {
  const width = nonNegative(size.width);
  const height = nonNegative(size.height);
  const statusHeight = height >= 2 ? 1 : 0;
  const composerHeight = height >= CHROME_TOTAL ? 1 : 0;
  const innerHeight = Math.max(0, height - 1 - statusHeight - composerHeight);

  const regions: Rect[] = [{ id: 'header', x: 0, y: 0, width, height: height >= 1 ? 1 : 0 }];

  if (width >= SIDEBAR_FULL_MIN) {
    regions.push({ id: 'sidebar', x: 0, y: 1, width: SIDEBAR_FULL, height: innerHeight });
    regions.push({ id: 'main', x: SIDEBAR_FULL, y: 1, width: width - SIDEBAR_FULL, height: innerHeight });
  } else if (width >= SIDEBAR_NARROW_MIN) {
    regions.push({ id: 'sidebar', x: 0, y: 1, width: SIDEBAR_NARROW, height: innerHeight });
    regions.push({ id: 'main', x: SIDEBAR_NARROW, y: 1, width: width - SIDEBAR_NARROW, height: innerHeight });
  } else {
    regions.push({ id: 'main', x: 0, y: 1, width, height: innerHeight });
    // Узкий экран: списки — оверлей поверх центра (тот же приём, что [☰] в макете).
    // width - 4 — минимальная кромка центра, остающаяся за drawer; при width <= 4
    // оверлея нет: он съел бы весь экран.
    const drawerWidth = Math.min(SIDEBAR_DRAWER_MAX, width - 4);
    if (drawerWidth > 0) {
      regions.push({ id: 'drawer', x: 0, y: 1, width: drawerWidth, height: innerHeight });
    }
  }

  regions.push({ id: 'status', x: 0, y: 1 + innerHeight, width, height: statusHeight });
  regions.push({ id: 'composer', x: 0, y: 2 + innerHeight, width, height: composerHeight });
  return regions;
}

/**
 * Область по координате экрана. Тот же массив, что получили компоненты: клик и
 * рисунок смотрят на одни и те же Rect. При наложении (drawer поверх main)
 * возвращается верхний — последний перекрывающий, как он лежит на экране.
 */
export function hitTestRegion(regions: readonly Rect[], x: number, y: number): Rect | null {
  let found: Rect | null = null;
  for (const region of regions) {
    if (region.width <= 0 || region.height <= 0) continue;
    if (x >= region.x && x < region.x + region.width && y >= region.y && y < region.y + region.height) {
      found = region;
    }
  }
  return found;
}
