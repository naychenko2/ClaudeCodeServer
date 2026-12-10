import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
import { C, R } from '../../../lib/design';
import type { TruthBar } from './featureTruthModel';

// Полоса трекера — ОДИН рендер на все поверхности (В2 шапки, С1 плашки, П2 попапа,
// «По трекеру» раскрытия): высота 4, зазор 2, R.max (макет v3 .bar / v4 .bar).
// Нулевых корзин нет в модели — пустые части скрываются. Пустой бар (нет данных) —
// не рисуется.
// «в master» — НЕ отдельная корзина: подсветка начала принятой части (часть внутри
// «принято», как полоска «Готовности» страницы фичи). Реальное число
// ортогонального счётчика — в aria (ниже), не в ширине.
// Тон подсветки — штриховка successText/successBg (135°, 2px/4px): на полосе 4 px
// сплошной successText неотличим от success «принято» в обеих темах (дизайн-ревью F2,
// п. 1, bar-master-vs-plain.png), различие — узором, не оттенком; приём тот же, что
// штриховка «в работе» на странице фичи (FeatureBriefBlock).
const MASTER_HATCH = `repeating-linear-gradient(135deg, ${C.successText} 0 2px, ${C.successBg} 2px 4px)`;

// Ширина полосы задач: одна задача — единица ширины, unit = clamp(контейнер / задач,
// 4, 40) px, сегмент = count × unit. Так сегменты не раздуваются при малом числе задач
// (3 задачи — по 40 px, а не по трети ширины: «глистообразные блинчики», замечание
// Андрея 10.12), при большом числе в узком контейнере — сжимаются и заполняют ширину,
// а в широком — потолок держит полосу компактной, а не растягивает её на всю шапку.
// Потолок — у ЕДИНИЦЫ (одна задача), не у сегмента: 5 задач в одной корзине — 200 px
// при потолке 40 px, пропорции корзин при этом сохраняются.
export const TRACKER_GAP = 2;
export const TRACKER_UNIT_MIN = 4;
export const TRACKER_UNIT_MAX = 40;

export function trackerSegmentWidths(
  segments: ReadonlyArray<{ count: number }>,
  containerWidth: number,
): number[] {
  const total = segments.reduce((sum, s) => sum + s.count, 0);
  if (total <= 0) return segments.map(() => 0);
  const gaps = Math.max(0, segments.length - 1) * TRACKER_GAP;
  // Контейнер ещё не измерен (SSR, node-тесты) — считаем по потолку: первый кадр сразу
  // компактный, без прыжка «на всю ширину → узкая полоса».
  const unit = containerWidth > 0
    ? Math.min(TRACKER_UNIT_MAX, Math.max(TRACKER_UNIT_MIN, (containerWidth - gaps) / total))
    : TRACKER_UNIT_MAX;
  return segments.map(s => s.count * unit);
}

// В node (renderToStaticMarkup) layout-эффектов нет; без window он превращается в
// useEffect, чтобы серверный рендер не ругался.
const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect;

export function FeatureTrackerBar({ bar, ariaLabel, style, testId, fill = false }: {
  bar: TruthBar;
  ariaLabel?: string;
  style?: CSSProperties;
  testId?: string;
  // fill — полоса-доля (кромка карточки, где count — проценты бэка): сегменты делят
  // ширину по count, как раньше, и всегда заполняют контейнер. У полосы задач (по
  // умолчанию) ширина — по единице с потолком: см. trackerSegmentWidths.
  fill?: boolean;
}) {
  const hostRef = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);

  // Меряем контейнер до отрисовки (useLayoutEffect): первый кадр уже с настоящими
  // ширинами. Ширина контейнера от сегментов не зависит (блок заполняет родителя,
  // overflow hidden), поэтому цикл «измерение → рендер» не зацикливается.
  useIsomorphicLayoutEffect(() => {
    if (fill) return;
    const el = hostRef.current;
    if (!el) return;
    const measure = () => setWidth(el.getBoundingClientRect().width);
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [fill]);

  if (bar.segments.length === 0) return null;
  const widths = trackerSegmentWidths(bar.segments, width);

  return (
    <div
      ref={hostRef}
      data-testid={testId}
      role="img"
      aria-label={ariaLabel}
      style={{ display: 'flex', gap: TRACKER_GAP, height: 4, borderRadius: R.max, overflow: 'hidden', flexShrink: 0, ...style }}
    >
      {bar.segments.map((s, i) => (
        <span
          key={s.key}
          data-testid={`feature-bar-${s.key}`}
          style={{
            display: 'flex',
            height: '100%',
            background: s.color,
            ...(fill ? { flex: s.count } : { width: widths[i], flex: '0 0 auto' }),
          }}
        >
          {s.key === 'accepted' && bar.masterDraw > 0 && (
            <>
              {/* Доля, а не весь сегмент: один flex-ребёнок с flex:N при базисе 0 растягивается
                  на всю ширину (3 из 7 рисовалось как 7 из 7 — дизайн-ревью F2, п. 1). Второй
                  ребёнок (остаток принятой части, без своей заливки — сквозит фон сегмента)
                  задаёт пропорцию masterDraw : accepted−masterDraw. */}
              <i data-testid="feature-bar-master" style={{ display: 'block', height: '100%', flex: bar.masterDraw, background: MASTER_HATCH }} />
              {s.count > bar.masterDraw && <i data-testid="feature-bar-master-rest" style={{ display: 'block', height: '100%', flex: s.count - bar.masterDraw }} />}
            </>
          )}
        </span>
      ))}
    </div>
  );
}

// aria-подпись полосы: «Готовность 56 %: 4 в master, 5 принято, 2 в ревью…».
// «в master» — реальное число ортогонального счётчика бэка (может быть больше
// «принято» — это не ошибка, а правило бэка), поэтому вне списка корзин.
export function trackerBarAria(bar: TruthBar): string {
  const parts = bar.segments.map(s => `${s.count} ${s.label}`);
  if (bar.inMaster > 0) parts.unshift(`${bar.inMaster} в master`);
  return `Готовность ${bar.percent} %: ${parts.join(', ')}`;
}
