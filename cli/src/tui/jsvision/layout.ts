// Чистая политика экрана B (CLI-TUI-17): какая форма при каком размере терминала.
// Здесь нет RegionId и Rect'ов: геометрию
// B строит библиотека (SplitView/TabView/Window по своим правилам), а политика возвращает
// только выбор формы и её параметры: ширина навигатора для SplitView, отступ окна под
// крапинку и размеры Dialog'ов.
//
// Образец — «Синяя классика» (CLI-W4): docs/mockups/cli-tui-proto/w4-borland.html и
// раздел «Turbo Vision — Синяя классика» w4-turbovision.md. Решение владельца заменяет
// прежнюю геометрию: на 120 — навигатор 29 колонки, на 80 — 26 (тот же порог узкого
// сайдбара), окно отставлено на ячейку с каждой стороны — в этом зазоре живёт крапинка
// desktop; на узком (40) — отступа нет (крапинки нет), Alt+1 открывает списки Dialog'ом
// поверх ленты, диалоги 38 ячеек. Порог split — 60: навигатор 26 + разделитель 1 +
// рабочая область не меньше 33 (TabView с заголовками «Разговор/Очередь/Контекст» на
// меньшей ширине не помещается). Порог 29/26 — тот же, что полного/узкого сайдбара
// старого клиента (100).

import type { Size2D } from '@jsvision/ui';

/** Минимальная ширина, при которой навигатор и рабочая область живут рядом. */
export const SPLIT_MIN_WIDTH = 60;
/** Ширина навигатора при ширине >= 100 — 29 колонок, как в образце (wide). */
export const NAV_WIDTH_WIDE = 29;
/** Ширина навигатора при SPLIT_MIN_WIDTH..99 — 26, как в образце (80×24). */
export const NAV_WIDTH_MEDIUM = 26;
/** Ширина навигатора по порогу. */
export function navWidthFor(width: number): number {
  return width >= 100 ? NAV_WIDTH_WIDE : NAV_WIDTH_MEDIUM;
}

/**
 * Ширина Dialog'а по форме: образец задает 38 на узком (40), 48 на среднем (80),
 * 54 на широком (120) — одна ширина для всех диалогов сцены, внутренняя — на 2 меньше
 * (рамка). Та же граница tiers, что у формы: compact / split / wide. Диалог не может
 * быть шире экрана минус его собственные рамки: при экране уже 40 — clamp до width−2
 * (строки кадра остаются ≤ ширины терминала).
 */
function dialogWidthFor(mode: 'split' | 'compact', width: number): number {
  if (mode === 'compact') return Math.min(38, Math.max(20, width - 2));
  return width >= 100 ? 54 : 48;
}

/**
 * Форма экрана и параметры его Dialog'ов. 'split' — SplitView [навигатор | рабочая
 * область]; 'compact' — рабочая вкладка во всю ширину, навигатор — через Dialog (Alt+1).
 * Размеров Fenner'а здесь нет: размеры частей решает reflow библиотеки по этим параметрам.
 */
export type JvScreenShape = {
  mode: 'split' | 'compact';
  /** Начальные fr-веса паней SplitView (навигатор : рабочая) для 'split'. */
  splitWeights: [number, number];
  /** Ширина навигатора в колонках (для 'split'; в весах — ровно столько клеток). */
  navWidth: number;
  /**
   * Отступ рабочего окна от края экрана, в ячейках (для 'split'): в этом зазоре рисующий
   * (app.ts) оставляет крапинку desktop. Для 'compact' — 0: окно во всю ширину,
   * крапинки нет (образец на 40: «крапинка и тень исчезают»).
   */
  windowInset: number;
  /** Ширина Dialog'а навигатора/поиска/справки. */
  dialog: Size2D;
  /** Ширина Dialog'а разрешения (вопрос и две кнопки). */
  permissionDialog: Size2D;
  /** Ширина Dialog'а настроек (CLI-W2-5): строки текущего состояния + список действий. */
  settingsDialog: Size2D;
  /** Ширина Dialog'а выбора значения (пикер): список вариантов. */
  pickerDialog: Size2D;
};

function clampSize(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

/** Разложить размер терминала в форму B. Порядок полей — всегда один. */
export function jvScreenShape(size: Size2D): JvScreenShape {
  const width = Math.max(0, Math.floor(size.width));
  const height = Math.max(0, Math.floor(size.height));
  if (width >= SPLIT_MIN_WIDTH) {
    const navWidth = navWidthFor(width);
    const dw = dialogWidthFor('split', width);
    // Вес навигатора — ровно его ширина в клетках, рабочей — остаток минус разделитель:
    // при исходном размере терминала SplitView даёт навигатору navWidth колонков.
    return {
      mode: 'split',
      splitWeights: [navWidth, Math.max(1, width - navWidth - 1)],
      navWidth,
      windowInset: 1,
      // Высота общей модалки (навигатор/поиск/справка/команды) — на 10 ниже экрана:
      // под ней и над ней остаются строки ленты, «диалог поверх ленты» образца.
      dialog: { width: dw, height: clampSize(height - 10, 8, 20) },
      permissionDialog: { width: dw, height: clampSize(height - 10, 7, 10) },
      // Строки состояния + список действий; окно выбора не уже подписи действия.
      settingsDialog: { width: dw, height: clampSize(height - 10, 9, 11) },
      // Список вариантов пикера — длиннее списка действий: свои 14, как в образце.
      pickerDialog: { width: dw, height: clampSize(height - 10, 9, 14) },
    };
  }
  // Узкий режим: SplitView нет; окно — во всю ширину (крапинки нет); Dialog'ы — 38,
  // на всю оставшуюся высоту минус 10 строк ленты.
  const dw = dialogWidthFor('compact', width);
  return {
    mode: 'compact',
    splitWeights: [0, 1],
    navWidth: 0,
    windowInset: 0,
    dialog: { width: dw, height: clampSize(height - 10, 8, 20) },
    permissionDialog: { width: dw, height: clampSize(height - 10, 7, 10) },
    settingsDialog: { width: dw, height: clampSize(height - 10, 9, 11) },
    pickerDialog: { width: dw, height: clampSize(height - 10, 9, 14) },
  };
}
