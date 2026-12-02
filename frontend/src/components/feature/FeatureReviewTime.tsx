// Секция «Время и срок» вкладки «Разбор» (FS-FR1; записка docs/mockups/feature-page-simplify-v4-clickable.md
// §5 «1. Время и срок», в макете — секция rz-time): сверху плитки «Работали» / «Ждали вас»
// (FeatureStatsTiles с only), ниже — «Прошло», «Ошибки», «Сдвиг срока с начала», «Точность
// срока» и медианы шага («по проекту», «этой фичи») (ReviewKv), затем полоса состава времени
// с легендой. Все числа — из
// stats.timeline.totals, run.summary и stats.estimateDrift как есть; своё фронт считает только
// в одном месте — доли в % в легенде (сумма долей видимых видов = 100 ± 1).
// Величины 4 и 7 (сдвиг срока, точность) — здесь по решению Андрея 11.11, не в «Вне шага».
// Медианы шага (B2a и величина 5) перенесены из «Объёма» (FP-R2, таблица
// feature-review-returns-v1.md: «это время, а не объём»); источники и формат — те же, что
// были в «Объёме» (FeatureReviewVolume, до FP-R3).
// Дорожки этапов (F18b, макет materials-review-placement.html M33 «Время и срок · дорожки
// этапов») — здесь, после полосы состава: с F18b они убраны из «Хронологии». Блок делает
// FeatureReviewStageLanes (тот же, что был в FeatureReviewHistory): здесь только подключение.
// Шкалу срока (etaScale) делает FS-FR1b: приходит пропом и рисуется последней.

import { type CSSProperties, type ReactNode } from 'react';
import { C, R, FS, SP, FONT } from '../../lib/design';
import { plural } from '../../lib/plural';
import { FeatureStatsTiles } from './FeatureStatsTiles';
import { FeatureReviewStageLanes } from './FeatureReviewHistory';
import { ReviewKv, type ReviewKvRow } from './FeatureReviewParts';
import { formatDuration, kindBackground } from './FeatureStatsBits';
import { COMP_LABEL, type CompositionKind } from './FeatureStatsPulseModel';
import type { FeatureRun } from '../../types/featureRun';
import type { FeatureStats, FeatureTimeline } from '../../types/featureStats';

export interface FeatureReviewTimeProps {
  run: FeatureRun;
  stats: FeatureStats;
  isMobile?: boolean;
  // Шкала срока (FS-FR1b): рисуется последней; здесь только слот под неё.
  etaScale?: ReactNode;
}

// Порядок видов на полосе — по записке §5: работа → ожидание → очередь → ошибки → простой.
const KINDS: CompositionKind[] = ['work', 'waiting', 'queued', 'error', 'idle'];

// Минуты вида из totals; null — бэк не считал (approx) или поля нет (старый ответ) —
// вида нет ни на полосе, ни в легенде. Своих полей не заводим.
function kindMinutes(totals: FeatureTimeline['totals'], kind: CompositionKind): number | null {
  switch (kind) {
    case 'work': return totals.workWallMinutes ?? null;
    case 'waiting': return totals.waitingMinutes ?? null;
    case 'queued': return totals.queuedMinutes ?? null;
    case 'error': return totals.errorMinutes ?? null;
    case 'idle': return totals.idleMinutes ?? null;
  }
}

// «Сдвиг срока с начала» (величина 4, estimateDrift.shiftMinutes): знак + formatDuration от
// модуля; 0 — «без сдвига» (сдвиг есть, он нулевой — это факт, а не «нет данных»).
function shiftText(shift: number): string {
  return shift === 0 ? 'без сдвига' : `${shift > 0 ? '+' : '−'}${formatDuration(Math.abs(shift))}`;
}

// «Точность срока» (величина 7, estimateDrift.accuracy = факт / базовая оценка): одна цифра
// после запятой, десятичная запятая — как остальные числа страницы.
function accuracyText(acc: number): string {
  return `×${acc.toFixed(1).replace('.', ',')} от обещанного`;
}

// Полоса — геометрия полосы корзин FeatureVolumeCard (высота 8, зазор 2, flex по минутам),
// скругление pill (R.max): тонкая полоса читается цельной, ноль и null в полосу не входят.
const BAR: CSSProperties = { display: 'flex', gap: SP.xxs, height: SP.sm, borderRadius: R.max, overflow: 'hidden' };

// Легенда (макет .legend; тот же приём, что у легенды «Готовности» FeatureBriefBlock.tsx:247):
// flexWrap — на 360 переносится, горизонтального переполнения нет; длительность — bold.
const LEGEND: CSSProperties = { display: 'flex', flexWrap: 'wrap', gap: `${SP.xs}px ${SP.md}px`, fontSize: FS.xs, color: C.textSecondary, fontFamily: FONT.sans };
const LEGEND_ITEM: CSSProperties = { display: 'inline-flex', alignItems: 'center', gap: SP.xs };
const LEGEND_VALUE: CSSProperties = { color: C.textHeading, fontWeight: 600 };

export function FeatureReviewTime({ run, stats, isMobile = false, etaScale }: FeatureReviewTimeProps) {
  const totals = stats.timeline.totals;

  // «Прошло»: у закрытой фичи — длительность итога (мерж/закрытие), иначе — стена от старта
  // до конца таймлайна. Признак закрытости — общий по странице (FeatureTimelineTab.tsx:513).
  const closed = run.closed === true || run.state === 'merged' || run.state === 'closed';
  const elapsed = closed ? run.summary?.durationMinutes ?? totals.elapsedMinutes : totals.elapsedMinutes;

  // «Ошибки» — «N мин · K эпизодов»: часть без значения в строку не входит; строкy нет —
  // value null, ReviewKv её не рендерит (как в «Подробнее»: нули не показываются).
  const errorParts: string[] = [];
  if (totals.errorMinutes != null && totals.errorMinutes > 0) errorParts.push(formatDuration(totals.errorMinutes));
  if (totals.errorCount != null && totals.errorCount > 0) {
    errorParts.push(`${totals.errorCount} ${plural(totals.errorCount, 'эпизод', 'эпизода', 'эпизодов')}`);
  }

  // Величины 4 и 7 — из stats.estimateDrift (аддитивное поле: старый ответ его не несёт,
  // null — бэк не считал; строки тогда нет). «Точность срока» есть у закрытой и у смерженной
  // (бэк: FeatureEstimateDrift.cs:14-17), null — пока фича идёт; своей проверки на закрытость
  // здесь нет.
  const shift = stats.estimateDrift?.shiftMinutes ?? null;
  const accuracy = stats.estimateDrift?.accuracy ?? null;

  // Медианы шага (FP-R2, перенесены из «Объёма»): источники и формат — те же, что были
  // в «Объёме» (FeatureReviewVolume, до FP-R3). «Медиана шага по проекту» (B2a): null — фич с шагами
  // меньше трёх. «Медиана шага этой фичи» (величина 5, аддитивное поле): null — принятых
  // цепочек нет, старый ответа его не несёт. Нет данных — строки нет.
  const median = stats.typical?.stepMinutes?.median;
  const featureMedian = stats.stepMedianMinutes;

  const kvRows: ReviewKvRow[] = [
    { label: 'Прошло', value: elapsed > 0 ? formatDuration(elapsed) : null },
    { label: 'Ошибки', value: errorParts.length > 0 ? errorParts.join(' · ') : null },
    { label: 'Сдвиг срока с начала', value: shift != null ? shiftText(shift) : null },
    { label: 'Точность срока', value: accuracy != null ? accuracyText(accuracy) : null },
    { label: 'Медиана шага по проекту', value: median != null ? formatDuration(median) : null },
    { label: 'Медиана шага этой фичи', value: featureMedian != null ? formatDuration(featureMedian) : null },
  ];

  // Состав: вид со значением null (approx) или 0 в полосу и легенду не попадает.
  const parts = KINDS
    .map((kind) => ({ kind, minutes: kindMinutes(totals, kind) }))
    .filter((p): p is { kind: CompositionKind; minutes: number } => p.minutes != null && p.minutes > 0);
  const sum = parts.reduce((a, p) => a + p.minutes, 0);

  return (
    <div data-testid="review-time" style={{ display: 'flex', flexDirection: 'column', gap: SP.md }}>
      <FeatureStatsTiles run={run} stats={stats} isMobile={isMobile} only={['work', 'waiting']} />
      <ReviewKv rows={kvRows} />
      {sum > 0 && (
        <>
          <div data-testid="review-time-bar" style={BAR}>
            {parts.map((p) => (
              <div
                key={p.kind}
                data-testid="review-time-seg"
                data-seg={p.kind}
                style={{ flex: `${p.minutes} 1 0`, minWidth: 0, background: kindBackground(p.kind) }}
              />
            ))}
          </div>
          <div data-testid="review-time-legend" style={LEGEND}>
            {parts.map((p) => (
              <span key={p.kind} data-testid="review-time-legend-item" data-seg={p.kind} style={LEGEND_ITEM}>
                <span aria-hidden style={{ width: SP.sm, height: SP.sm, borderRadius: R.max, background: kindBackground(p.kind), flexShrink: 0 }} />
                {COMP_LABEL[p.kind]} <b style={LEGEND_VALUE}>{formatDuration(p.minutes)}</b> · {Math.round((p.minutes / sum) * 100)} %
              </span>
            ))}
          </div>
        </>
      )}
      {/* Дорожки этапов (F18b, M33): по одной строке на этап, в порядке run.stages, ось над
          ними. Нет журнала времени — пустое состояние блока («шкалы нет»), не нули. */}
      <FeatureReviewStageLanes run={run} stats={stats} isMobile={isMobile} />
      {etaScale}
    </div>
  );
}
