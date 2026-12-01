// TuiLayout — чистая геометрия полноэкранного кадра (CLI-TUI-6, образец ide-minimal).
// Она не знает содержимого, выбора и состояния: selectedId в layout не хранится —
// это свойство компонентов, а не геометрии. Принимает только размер терминала и
// возвращает ОДИН массив Rect: компоненты рисуют по нему, hit-test клика проверяет
// тот же массив — координаты частей и координаты клика не могут разойтись.
//
// Геометрия (постановка CLI-TUI-6, порог узкого режима поправлен CLI-TUI-11 по эталону):
//   width >= 100  — sidebar 32, центр справа;
//   40…99         — sidebar 26, центр справа;
//   < 40          — центр на всю ширину + drawer (оверлей списков) ширины <= min(32, width-4).
// Порог был 60: на 50 колонках макет ещё имеет сайдбар (26), а TUI уже уходил в оверлей
// (сверка с ide-minimal, п.2). 40 — ровно тот размер, на котором макет показывает шторку ☰.
// Обвязка — header (1 строка сверху), разделительная линия под ним, разделительная
// линия перед нижним блоком, status и композер (по строке снизу): пять строк на самых
// крайних размерах остаются, список и лента сжимаются до нуля, но никогда не становятся
// отрицательными. Линии — часть эталона (см. RegionId): в терминале граница стоит
// ровно один ряд, и он заложен в обвязку, а не вычитается из содержимого.

export type Size = { width: number; height: number };

/**
 * 'ruleTop' — линия под шапкой, 'ruleBottom' — линия перед нижним блоком (status +
 * composer). Обе — строки макета-эталона (mountTextRules: afterend шапки, beforebegin
 * нижнего блока): в терминале граница — это целый ряд «─», другого способа её провести нет.
 */
export type RegionId = 'header' | 'ruleTop' | 'ruleBottom' | 'sidebar' | 'main' | 'status' | 'composer' | 'drawer';

/** Прямоугольник области в терминальных ячейках: x/y — левый верхний угол. */
export type Rect = { id: RegionId; x: number; y: number; width: number; height: number };

/** Ширина sidebar по порогам постановки. */
export const SIDEBAR_FULL_MIN = 100;
/**
 * Узкий режим — при ширине до 40 колонок включительно (образец mock-40: на 40 колонках
 * макет показывает шторку ☰, а не сайдбар). Поэтому полный экран с боковым списком
 * начинается с 41: прежний порог 60 уходил в оверлей там, где эталон ещё держал сайдбар.
 */
export const SIDEBAR_NARROW_MIN = 41;
export const SIDEBAR_FULL = 32;
export const SIDEBAR_NARROW = 26;
/** Потолок ширины drawer в узком режиме: min(SIDEBAR_DRAWER_MAX, width - 4). */
export const SIDEBAR_DRAWER_MAX = 32;

/** Строки обвязки: header, линия под ним, линия перед нижним блоком, status, композер. */
const CHROME_TOTAL = 5;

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
  // Каждый ряд обвязки существует только там, где он не съеёт содержимое: при малой
  // высоте нижние ряды получают нулевую высоту (геометрия остаётся честной — без
  // отрицательных чисел), а не выдумывает несуществующий экран.
  const headerHeight = height >= 1 ? 1 : 0;
  const topRuleHeight = height >= 2 ? 1 : 0;
  const statusHeight = height >= 4 ? 1 : 0;
  const bottomRuleHeight = height >= 5 ? 1 : 0;
  const composerHeight = height >= CHROME_TOTAL ? 1 : 0;
  const innerHeight = Math.max(
    0,
    height - headerHeight - topRuleHeight - statusHeight - bottomRuleHeight - composerHeight,
  );

  const regions: Rect[] = [{ id: 'header', x: 0, y: 0, width, height: headerHeight }];
  const bodyY = headerHeight + topRuleHeight;
  if (topRuleHeight > 0) {
    regions.push({ id: 'ruleTop', x: 0, y: headerHeight, width, height: 1 });
  }

  if (width >= SIDEBAR_FULL_MIN) {
    regions.push({ id: 'sidebar', x: 0, y: bodyY, width: SIDEBAR_FULL, height: innerHeight });
    regions.push({ id: 'main', x: SIDEBAR_FULL, y: bodyY, width: width - SIDEBAR_FULL, height: innerHeight });
  } else if (width >= SIDEBAR_NARROW_MIN) {
    regions.push({ id: 'sidebar', x: 0, y: bodyY, width: SIDEBAR_NARROW, height: innerHeight });
    regions.push({ id: 'main', x: SIDEBAR_NARROW, y: bodyY, width: width - SIDEBAR_NARROW, height: innerHeight });
  } else {
    regions.push({ id: 'main', x: 0, y: bodyY, width, height: innerHeight });
    // Узкий экран: списки — оверлей поверх центра (тот же приём, что [☰] в макете).
    // width - 4 — минимальная кромка центра, остающаяся за drawer; при width <= 4
    // оверлея нет: он съел бы весь экран.
    const drawerWidth = Math.min(SIDEBAR_DRAWER_MAX, width - 4);
    if (drawerWidth > 0) {
      regions.push({ id: 'drawer', x: 0, y: bodyY, width: drawerWidth, height: innerHeight });
    }
  }

  const statusY = bodyY + innerHeight;
  if (bottomRuleHeight > 0) {
    // Линия — ПОСЛЕДНИЙ ряд перед нижним блоком: она отделяет содержимое от статуса и
    // композера целиком, а не вклинивается между ними (иначе нижний блок рвался бы
    // пополам ровно там, где он и так тесный).
    regions.push({ id: 'status', x: 0, y: statusY, width, height: statusHeight });
    regions.push({ id: 'ruleBottom', x: 0, y: statusY + statusHeight, width, height: bottomRuleHeight });
    regions.push({ id: 'composer', x: 0, y: statusY + statusHeight + bottomRuleHeight, width, height: composerHeight });
  } else {
    regions.push({ id: 'status', x: 0, y: statusY, width, height: statusHeight });
    regions.push({ id: 'composer', x: 0, y: statusY + statusHeight, width, height: composerHeight });
  }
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
