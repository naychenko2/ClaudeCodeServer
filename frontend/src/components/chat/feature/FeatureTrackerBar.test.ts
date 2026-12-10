// Полоса трекера (общий рендер В2/С1/П2/раскрытия) — подсветка «в master» как ДОЛЯ
// принятой части (дизайн-ревью F2, п. 1): раньше единственный flex-ребёнок сегмента
// растягивался на весь сегмент («3 из 7» рисовалось как «7 из 7»). Окружение node:
// renderToStaticMarkup, модель — общий featureTruthBar.

import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  FeatureTrackerBar, TRACKER_GAP, TRACKER_SEGMENT_MIN, TRACKER_UNIT_MAX, trackerSegmentWidths,
} from './FeatureTrackerBar';
import { featureTruthBar } from './featureTruthModel';
import type { StepProgress } from '../../../lib/featureProgress';

function sp(over: Partial<StepProgress> = {}): StepProgress {
  return { planState: 'partial', total: 17, accepted: 7, review: 1, work: 9, notCreated: 0, withdrawn: 0, unlinkedReworks: 0, ...over };
}

function renderBar(inMaster: number): string {
  const bar = featureTruthBar(sp(), inMaster)!;
  return renderToStaticMarkup(createElement(FeatureTrackerBar, { bar, testId: 'tb' }));
}

const styleOf = (html: string, testId: string): string | undefined =>
  new RegExp(`data-testid="${testId}"[^>]*style="([^"]*)"`).exec(html)?.[1];

describe('FeatureTrackerBar: подсветка «в master» — доля принятой части', () => {
  it('«3 из 7»: подсветка flex 3, остаток сегмента flex 4 — доля, не весь сегмент', () => {
    const html = renderBar(3);
    const master = styleOf(html, 'feature-bar-master');
    expect(master, 'узел подсветки не найден').toBeDefined();
    expect(master).toContain('flex:3');
    const rest = styleOf(html, 'feature-bar-master-rest');
    expect(rest, 'остаток принятой части не найден').toBeDefined();
    expect(rest).toContain('flex:4');
  });

  it('тон подсветки — штриховка (successText/successBg), а не сплошной цвет близкий к «принято»', () => {
    const master = styleOf(renderBar(3), 'feature-bar-master');
    expect(master).toBeDefined();
    expect(master).toContain('repeating-linear-gradient');
    expect(master).toContain('var(--c-success-text)');
    expect(master).not.toContain('background:var(--c-success-text)');
  });

  it('inMaster ≥ accepted (10 при 7): подсветка на всю принятую часть, остатка нет', () => {
    const html = renderBar(10);
    expect(styleOf(html, 'feature-bar-master')).toContain('flex:7');
    expect(html).not.toContain('feature-bar-master-rest');
  });

  it('нет мержей (inMaster 0): подсветки нет вовсе', () => {
    expect(renderBar(0)).not.toContain('feature-bar-master');
  });
});

describe('FeatureTrackerBar: ширина сегментов — единица с потолком, не на всю ширину', () => {
  const segs = (...counts: number[]) => counts.map(count => ({ count }));
  const totalWidth = (w: number[]) => w.reduce((a, b) => a + b, 0) + Math.max(0, w.length - 1) * TRACKER_GAP;

  it('3 задачи в широком контейнере (700) — сегменты по потолку, суммарно меньше половины', () => {
    const w = trackerSegmentWidths(segs(1, 1, 1), 700);
    expect(w).toEqual([TRACKER_UNIT_MAX, TRACKER_UNIT_MAX, TRACKER_UNIT_MAX]);
    expect(totalWidth(w)).toBeLessThan(350);
  });

  it('10 задач в узком контейнере (300) — полоса заполняет ширину без остатка', () => {
    expect(totalWidth(trackerSegmentWidths(segs(5, 3, 2), 300))).toBeCloseTo(300, 6);
  });

  it('10 задач в широком контейнере (700) — потолок единицы держит, полоса компактна', () => {
    const w = trackerSegmentWidths(segs(5, 3, 2), 700);
    [5, 3, 2].forEach((count, i) => expect(w[i] / count).toBeLessThanOrEqual(TRACKER_UNIT_MAX));
    expect(totalWidth(w)).toBeLessThanOrEqual(TRACKER_UNIT_MAX * 10 + 2 * TRACKER_GAP);
  });

  it('один сегмент из одной задачи — потолок единицы, не вся ширина', () => {
    expect(trackerSegmentWidths(segs(1), 300)).toEqual([TRACKER_UNIT_MAX]);
  });

  // Дефект 4fa79f8f: пол единицы 4 px × 30+ задач раздувал сумму больше контейнера
  // (319 шагов в 320 px — 1276 px), overflow:hidden оставлял видимой одну «принято».
  // Сумма сегментов обязана укладываться в контейнер при любом числе задач, а
  // пропорции корзин — сохраняться (единица ≈ 1 px, а не «принято на всю полосу»).
  it('319 шагов в 320 px: полоса целиком внутри контейнера, пропорции корзин целы', () => {
    const counts = [312, 1, 6]; // 1276 px при поле 4 → 316 px при единице 316/319
    const w = trackerSegmentWidths(segs(...counts), 320);
    const sum = totalWidth(w);
    expect(sum, 'полоса шире контейнера').toBeLessThanOrEqual(320);
    expect(sum, 'полоса не заполняет контейнер').toBeGreaterThanOrEqual(300);
    // Единица ≈ 1 px, «принято» — свою долю, а не всю полосу.
    const unit = w[0] / counts[0];
    expect(unit).toBeGreaterThan(0.9);
    expect(unit).toBeLessThan(1.1);
    counts.forEach((count, i) => expect(w[i]).toBeCloseTo(count * unit, 6));
  });

  it('30 и 100 шагов в узком контейнере: сумма не выходит за ширину', () => {
    for (const counts of [[15, 10, 5], [50, 30, 20]]) {
      const w = trackerSegmentWidths(segs(...counts), 300);
      expect(totalWidth(w), `шагов ${counts.reduce((a, b) => a + b, 0)}`).toBeLessThanOrEqual(300);
      expect(totalWidth(w), `шагов ${counts.reduce((a, b) => a + b, 0)}`).toBeGreaterThanOrEqual(290);
    }
  });

  it('1–3 задачи в 320 px — по 40 px, полоса компактная, не на всю ширину', () => {
    for (const n of [1, 2, 3]) {
      const w = trackerSegmentWidths(segs(...Array(n).fill(1)), 320);
      expect(w).toEqual(Array(n).fill(TRACKER_UNIT_MAX));
      expect(totalWidth(w)).toBeLessThan(320);
    }
  });

  it('рендер без fill: сегмент получает width и minWidth видимости, а не flex (компактная полоса задач)', () => {
    const html = renderBar(3);
    const review = styleOf(html, 'feature-bar-review');
    expect(review, 'сегмент не найден').toBeDefined();
    expect(review).toContain('width:40px');
    // Минимальная видимость тонкого сегмента — отдельным minWidth, а не полом единицы.
    expect(review).toContain(`min-width:${TRACKER_SEGMENT_MIN}px`);
    expect(review).not.toContain('flex:1');
  });

  it('рендер с fill (кромка-доля): сегменты по-прежнему делят ширину через flex', () => {
    const bar = featureTruthBar(sp())!;
    const html = renderToStaticMarkup(createElement(FeatureTrackerBar, { bar, fill: true, testId: 'tb' }));
    expect(styleOf(html, 'feature-bar-review')).toContain('flex:1');
    expect(styleOf(html, 'feature-bar-accepted')).toContain('flex:7');
  });
});
