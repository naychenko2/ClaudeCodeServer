import { useEffect, useRef, useState } from 'react';
import { C, R, FS, SP, FONT, TB, SHADOW } from '../../lib/design';
import { StatusTag, type FeatureRunTag } from './FeatureStatusTag';
import { clearFeatureTitleFocus, useFeatureTitleFocus } from '../../lib/featurePage';
import type { FeatureHeaderModel } from './FeaturePageHeroModel';

// «Шапка в теле» страницы фичи (Ш4а, макет chat-redesign-2026-11/01-feature-header «стало»):
// тег состояния, название H1 (единственное на странице), мета «N из M шагов · X из Y этапов»,
// одно крупное число срока и ОДНА полоса — по шагам.
// Что ушло из шапки: мета «эпик … · дд.мм» (в «⋯» → «О фиче»), вторая полоса по этапам,
// «≈ N до финала» из метастроки. Данные приходят готовыми из buildFeatureHeaderModel —
// форматтер срока на страницу один, здесь его нет.
// Нет данных — нет и строки: meta/stepProgress/eta отсутствуют или пусты (легаси, пустая
// фича, старый ответ) — шапка остаётся тегом и названием.
// Смерженной/закрытой (Ш4б, макет 01 «стало»): мета = строка состояния («26 ноября · шла
// 9 дн 8 ч» — без слова состояния, его говорит тег) + доработки; ниже — ОДНА строка
// счётчиков со ссылкой на «Разбор» вместо трёх карточек героя. Полосы и срока у них нет.
export function FeaturePageHero({ title, tag, model, onOpenReview, isMobile = false }: {
  title: string;
  tag: FeatureRunTag | null;
  model: FeatureHeaderModel;
  onOpenReview?: () => void;
  // Тач-цель строки счётчиков на мобиле (TB.iconHitMobile) — как у строки маршрута (QA 9282572f).
  isMobile?: boolean;
}) {
  // Hover/focus строки счётчиков — состоянием, как у RouteLinkRow и NavTargetButton на этой
  // же странице: на наведении появляется фон bgSelected, на фокусе — токенное кольцо
  // SHADOW.focus, а не только браузерный outline (QA 7a0e23e6).
  const [hover, setHover] = useState(false);
  const [focused, setFocused] = useState(false);
  // Ф2 (Д4): переход из чата сразу ставит фокус на заголовке страницы. One-shot
  // сигнал ставит исполнитель перехода (WorkspacePage / FeaturePage «К фиче»),
  // здесь он читается ровно один раз на открытие и гасится (тот же паттерн, что
  // якорь этапа): повторный монтаж страницы без сигнала фокус не забирает.
  const titleRef = useRef<HTMLHeadingElement | null>(null);
  const titleFocus = useFeatureTitleFocus();
  useEffect(() => {
    if (!titleFocus) return;
    titleRef.current?.focus();
    clearFeatureTitleFocus();
  }, [titleFocus]);
  const hasMeta = model.stepsLine != null || model.stagesLine != null || model.activeStageLine != null
    || model.closedStateLine != null || model.followUpLine != null;
  return (
    <div data-testid="feature-page-hero" style={{ display: 'flex', flexDirection: 'column', gap: SP.sm, marginBottom: SP.md }}>
      {tag && <div style={{ display: 'flex' }}><StatusTag tag={tag} testId="feature-page-status" /></div>}
      <h1 ref={titleRef} tabIndex={-1} data-testid="feature-page-hero-title" style={{ margin: 0, outline: 'none', fontFamily: FONT.serif, fontSize: FS.h2, fontWeight: 700, lineHeight: 1.25, color: C.textHeading, overflowWrap: 'anywhere' }}>
        {title}
      </h1>
      {hasMeta && (
        <div data-testid="feature-page-meta-line" style={{ display: 'flex', alignItems: 'baseline', flexWrap: 'wrap', columnGap: SP.sm, fontSize: FS.sm, color: C.textSecondary }}>
          {model.stepsLine && <span data-testid="feature-page-steps-count" style={{ color: C.textHeading, fontWeight: 700 }}>{model.stepsLine}</span>}
          {model.stagesLine && <span data-testid="feature-page-stages-meta">{model.stagesLine}</span>}
          {model.activeStageLine && <span data-testid="feature-page-stage-name">{model.activeStageLine}</span>}
          {model.closedStateLine && <span data-testid="feature-page-state-line">{model.closedStateLine}</span>}
          {model.followUpLine && <span data-testid="feature-page-followup">{model.followUpLine}</span>}
        </div>
      )}
      {model.countersLine && (
        <button
          type="button"
          data-testid="feature-counters-line"
          onClick={onOpenReview}
          onMouseEnter={() => setHover(true)}
          onMouseLeave={() => setHover(false)}
          onFocus={() => setFocused(true)}
          onBlur={() => setFocused(false)}
          style={{
            // Сброс UA-стилей нативной кнопки: без него Chrome рисует buttonface
            // и 2px outset — светлая серая плашка на тёмной теме.
            appearance: 'none', background: hover ? C.bgSelected : 'transparent', border: 'none',
            // Тач-цель на мобиле (TB.iconHitMobile), как у строки маршрута: текст центрирован
            // в поле нажатия, спокойный вид не меняется (QA 9282572f).
            display: 'inline-flex', alignItems: 'center', minHeight: isMobile ? TB.iconHitMobile : undefined,
            alignSelf: 'flex-start', textAlign: 'left', cursor: 'pointer',
            // Горизонтальный паддинг — под подсветку hover; отрицательный margin — чтобы текст
            // не сдвинулся (тот же приём, что у chat-row).
            padding: `${SP.xxs}px ${SP.sm}px`, margin: `0 -${SP.sm}px`,
            boxShadow: focused ? SHADOW.focus : 'none',
            fontFamily: FONT.sans, fontSize: FS.sm, color: C.textHeading,
          }}
        >
          {`${model.countersLine} ›`}
        </button>
      )}
      {model.etaText && (
        <div data-testid="feature-page-eta" style={{ display: 'flex', alignItems: 'baseline', gap: SP.sm, flexWrap: 'wrap' }}>
          <strong style={{ fontFamily: FONT.serif, fontSize: FS.display, fontWeight: 500, lineHeight: 1.1, color: C.textHeading }}>{model.etaText}</strong>
          <span style={{ fontSize: FS.sm, color: C.textSecondary }}>осталось</span>
        </div>
      )}
      {model.progressPct != null && model.stepsLine && (
        <div
          data-testid="feature-page-progress"
          role="progressbar"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={model.progressPct}
          aria-label={`Принято ${model.stepsLine}`}
          style={{ height: SP.xs, borderRadius: R.sm, background: C.progressTrack, overflow: 'hidden' }}
        >
          <div style={{ width: `${model.progressPct}%`, height: '100%', background: C.accent }} />
        </div>
      )}
    </div>
  );
}
