// Чистая политика экрана B (CLI-TUI-17): какая форма при каком размере терминала.
// Здесь нет RegionId и Rect'ов: геометрию
// B строит библиотека (SplitView/TabView/Window по своим правилам), а политика возвращает
// только выбор формы и её параметры: ширина навигатора для SplitView и размеры Dialog'ов
// для узкого режима.
//
// Образец — ide-jv-b.html/ide-jv.css: на 120 — навигатор 32 колонки, на 80 — 26,
// на 50 — «одна активная поверхность; навигация не исчезает, а получает Dialog/Alt+1».
// Порог split — 60: навигатор 26 + разделитель 1 + рабочая область не меньше 33
// (TabView с заголовками «Разговор/Очередь/Контекст» на меньшей ширине не помещается).
// Порог 32/26 — прежний порог полного/узкого сайдбара старого клиента (100), тот же смысл.

import type { Size2D } from '@jsvision/ui';

/** Минимальная ширина, при которой навигатор и рабочая область живут рядом. */
export const SPLIT_MIN_WIDTH = 60;
/** Ширина навигатора при ширине >= 100 — та же, что полного сайдбара старого клиента. */
export const NAV_WIDTH_WIDE = 32;
/** Ширина навигатора при SPLIT_MIN_WIDTH..99 — та же, что узкого сайдбара. */
export const NAV_WIDTH_MEDIUM = 26;
/** Ширина навигатора по порогу. */
export function navWidthFor(width: number): number {
  return width >= 100 ? NAV_WIDTH_WIDE : NAV_WIDTH_MEDIUM;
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
  /** Размер Dialog'а навигатора/поиска в узком режиме. */
  dialog: Size2D;
  /** Размер Dialog'а разрешения (компактный: вопрос и две кнопки). */
  permissionDialog: Size2D;
  /** Размер Dialog'а настроек (CLI-W2-5): строки текущего состояния + список действий. */
  settingsDialog: Size2D;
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
    // Вес навигатора — ровно его ширина в клетках, рабочей — остаток минус разделитель:
    // при исходном размере терминала SplitView даёт навигатору navWidth колонков.
    return {
      mode: 'split',
      splitWeights: [navWidth, Math.max(1, width - navWidth - 1)],
      navWidth,
      dialog: { width: clampSize(width - 4, 30, 46), height: clampSize(height - 4, 8, 20) },
      permissionDialog: { width: clampSize(width - 4, 30, 44), height: clampSize(height - 4, 7, 9) },
      // На 120 колонок — 44: строки режимов длинные, их обрезает ListView по ширине,
      // но окно выбора не должно становиться уже самой подписи действия.
      settingsDialog: { width: clampSize(width - 4, 30, 44), height: clampSize(height - 4, 9, 14) },
    };
  }
  // Узкий режим: SplitView нет; Dialog'ы — на всю оставшуюся ширину, но не во весь экран.
  return {
    mode: 'compact',
    splitWeights: [0, 1],
    navWidth: 0,
    dialog: { width: clampSize(width - 4, 20, 46), height: clampSize(height - 4, 8, 20) },
    permissionDialog: { width: clampSize(width - 4, 20, 44), height: clampSize(height - 4, 7, 9) },
    settingsDialog: { width: clampSize(width - 4, 20, 44), height: clampSize(height - 4, 9, 14) },
  };
}
