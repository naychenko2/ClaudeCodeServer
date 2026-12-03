import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, it, expect } from 'vitest';
import {
  FORECAST_NOTE, QUOTA_NOTE, planTone, planVerdict, quotaCardGrid, rateBasisLabel,
  remainingSourceLabel, shouldStackProviderRow, windowForecastView,
} from '../plans';
import { ProviderPlanRow } from '../ProviderPlanRow';
import { QuotaPlanBlock } from '../QuotaPlanBlock';
import { MOBILE_MAX } from '../../../lib/breakpoints';
import type { PlanForecastDto, WindowForecastDto } from '../../spend/types';

// Состояния блоков и раскладка полосы (К3, «Состояния и тексты» + «Г · Как показать
// прогноз» + «Раскладка и визуальный язык»). Чистые функции: тон вердикта, источник
// остатка с возрастом ручного, основание темпа, режимы окна и пороги раскладки по
// фактической ширине содержимого. «Сегодня» фиксировано: 3 дек. 2026.

const TODAY = new Date(2026, 11, 3);

const baseRow = (over: Partial<PlanForecastDto> = {}): PlanForecastDto => ({
  kind: 'provider', key: 'deepseek', displayName: 'DeepSeek', hasPlan: true,
  unit: 'money', currency: 'USD', amount: 100, period: 'month',
  nextPaymentDate: '2026-12-15', limit: 200, autoRenew: true,
  updatedAt: '2026-12-01T10:00:00Z', closedPeriods: [],
  verdict: 'ok', rateDays: 7, rateBasis: 'spend', avgDays: 0,
  ...over,
});

const quotaRow = (over: Partial<PlanForecastDto> = {}): PlanForecastDto => baseRow({
  kind: 'subscription', key: 'max5x', displayName: 'Max 5×', unit: 'quota',
  currency: null, limit: null, ...over,
});

const window = (over: Partial<WindowForecastDto> = {}): WindowForecastDto => ({
  points: [
    { timestamp: '2026-12-01T08:00:00Z', pct: 40 },
    { timestamp: '2026-12-02T08:00:00Z', pct: 55 },
  ],
  resetsAt: '2026-12-05T18:00:00Z', crossingAt: null, pctAtReset: null, willLastToReset: false,
  ...over,
});

describe('planTone — тон по таблице «Тон вердикта», все 16 состояний', () => {
  it('success — только «Хватит»', () => {
    expect(planTone('ok')).toBe('success');
  });

  it('danger — «Кончится раньше» и просрочка', () => {
    expect(planTone('exhaust_before_payment')).toBe('danger');
    expect(planTone('overdue')).toBe('danger');
  });

  it('warning — «Впритык», неиспользованный лимит, непродление, валюта, высокая и низкая утилизация квоты', () => {
    expect(planTone('tight')).toBe('warning');
    expect(planTone('unused_limit')).toBe('warning');
    expect(planTone('not_renewed')).toBe('warning');
    expect(planTone('currency_mismatch')).toBe('warning');
    expect(planTone('quota_high')).toBe('warning');
    expect(planTone('quota_low')).toBe('warning');
  });

  it('neutral — нехватка данных и нейтральные случаи', () => {
    for (const v of ['no_forecast', 'insufficient_data', 'remaining_unknown', 'analytics_off', 'quota_expected', 'quota_insufficient']) {
      expect(planTone(v)).toBe('neutral');
    }
  });

  it('пустой и неизвестный код — neutral, без падения; tone вердикта и planTone не расходятся', () => {
    expect(planTone(null)).toBe('neutral');
    expect(planTone(undefined)).toBe('neutral');
    expect(planTone('some_future_state')).toBe('neutral');
    // единый источник тона: любой вердикт несёт ровно planTone от своего кода
    for (const v of ['ok', 'exhaust_before_payment', 'tight', 'unused_limit', 'no_forecast', 'insufficient_data', 'overdue', 'not_renewed', 'remaining_unknown', 'analytics_off', 'currency_mismatch', 'quota_expected', 'quota_high', 'quota_low', 'quota_insufficient']) {
      expect(planVerdict(baseRow({ verdict: v }), TODAY).tone).toBe(planTone(v));
      expect(planVerdict(quotaRow({ verdict: v }), TODAY).tone).toBe(planTone(v));
    }
  });
});

describe('windowForecastView — состояния окна', () => {
  it('нет оценки — нет пунктира и даты', () => {
    expect(windowForecastView(null, TODAY)).toEqual({ mode: 'none', crossingDate: null, enoughText: null, resetDate: null });
    expect(windowForecastView(undefined, TODAY)).toEqual({ mode: 'none', crossingDate: null, enoughText: null, resetDate: null });
  });

  it('отсутствие данных без нуля: ни доли, ни шкалы, ни даты сброса', () => {
    const v = windowForecastView(null, TODAY);
    // «0 %» или пустая шкала — это mode pointsOnly/enough с числом или датой; при
    // windowForecast == null ни режима шкалы, ни числа, ни даты нет вовсе
    expect(v.mode).toBe('none');
    expect(v.crossingDate).toBeNull();
    expect(v.enoughText).toBeNull();
    expect(v.resetDate).toBeNull();
  });

  it('crossing — дата «Предел ≈ 5 дек.» и дата сброса', () => {
    expect(windowForecastView(window({ crossingAt: '2026-12-05T09:00:00Z' }), TODAY)).toEqual({
      mode: 'crossing', crossingDate: 'Предел ≈ 5 дек.', enoughText: null, resetDate: '5 дек.',
    });
  });

  it('enough — текст без даты исчерпания', () => {
    expect(windowForecastView(window({ pctAtReset: 83 }), TODAY)).toEqual({
      mode: 'enough', crossingDate: null, enoughText: 'Лимита должно хватить до сброса', resetDate: '5 дек.',
    });
  });

  it('pointsOnly — только фактические снимки: ни даты, ни вывода', () => {
    expect(windowForecastView(window(), TODAY)).toEqual({
      mode: 'pointsOnly', crossingDate: null, enoughText: null, resetDate: '5 дек.',
    });
  });

  it('дата 100 % только строго до сброса: равная или поздняя метка — не дата исчерпания', () => {
    // равная метка (тот же момент) — не «предел до сброса»
    expect(windowForecastView(window({ crossingAt: '2026-12-05T18:00:00Z', pctAtReset: 100 }), TODAY)).toEqual({
      mode: 'enough', crossingDate: null, enoughText: 'Лимита должно хватить до сброса', resetDate: '5 дек.',
    });
    // та же дата, но поздний час — по полным меткам это ПОСЛЕ сброса; сравнение по DateOnly
    // пропустило бы её как «strict»
    expect(windowForecastView(window({ crossingAt: '2026-12-05T20:00:00Z' }), TODAY)).toEqual({
      mode: 'pointsOnly', crossingDate: null, enoughText: null, resetDate: '5 дек.',
    });
    // позже сброса на день — тоже не дата
    expect(windowForecastView(window({ crossingAt: '2026-12-06T08:00:00Z', pctAtReset: 97 }), TODAY)).toEqual({
      mode: 'enough', crossingDate: null, enoughText: 'Лимита должно хватить до сброса', resetDate: '5 дек.',
    });
  });
});

describe('shouldStackProviderRow — строка полосы по фактической ширине содержимого', () => {
  it('ниже границы (360: содержимое 324) — одна колонка', () => {
    expect(shouldStackProviderRow(324)).toBe(true);
    expect(shouldStackProviderRow(599)).toBe(true);
  });

  it('при границе и шире — вердикт под верхним рядом: 600, 664 (содержимое модалки на 1120 и 1280), 1280', () => {
    expect(shouldStackProviderRow(MOBILE_MAX)).toBe(false);
    // 664 = MODAL_W.wide 720 минус тело 28×2: фактическое содержимое и на 1120, и на 1280
    expect(shouldStackProviderRow(664)).toBe(false);
    expect(shouldStackProviderRow(1280)).toBe(false);
  });
});

describe('quotaCardGrid — сетка карточек квот', () => {
  it('≥601 — две плитки (дата и сумма могут перенестись)', () => {
    expect(quotaCardGrid(601).tiles).toBe(2);
    expect(quotaCardGrid(664)).toEqual({ columns: 'minmax(0, 1fr) minmax(0, 1fr)', tiles: 2 });
    expect(quotaCardGrid(1120).tiles).toBe(2);
  });

  it('при границе и ниже — одна колонка (тот же порог, что у шторки и useIsMobile)', () => {
    expect(quotaCardGrid(MOBILE_MAX)).toEqual({ columns: 'minmax(0, 1fr)', tiles: 1 });
    expect(quotaCardGrid(324)).toEqual({ columns: 'minmax(0, 1fr)', tiles: 1 });
  });
});

describe('remainingSourceLabel — источник остатка рядом с вердиктом', () => {
  it('balance / computed — тексты спецификации', () => {
    expect(remainingSourceLabel(baseRow({ remainingSource: 'balance', remaining: 40 }), TODAY))
      .toEqual({ text: 'Остаток по данным провайдера' });
    expect(remainingSourceLabel(baseRow({ remainingSource: 'computed', remaining: 40 }), TODAY))
      .toEqual({ text: 'Остаток расчётный: лимит − расход' });
  });

  it('manual старше 30 дней — возраст рядом с источником, не вместо вердикта', () => {
    const v = remainingSourceLabel(baseRow({ remainingSource: 'manual', remaining: 40, remainingAsOf: '2026-10-21T00:00:00Z' }), TODAY);
    expect(v).toEqual({ text: 'Указано вручную', ageText: 'остаток не обновлялся 43 дня' });
    // вердикт при своём тексте: возраст его не заменяет и не входит в его строку
    expect(planVerdict(baseRow({ verdict: 'ok', remainingAtPayment: 32, remainingSource: 'manual', remainingAsOf: '2026-10-21T00:00:00Z' }), TODAY).text)
      .toBe('Хватит до оплаты — к 15 дек. останется ≈ 32 $.');
  });

  it('ровно 30 дней — ещё не отмечается; будущего возраста нет; без источника — null', () => {
    expect(remainingSourceLabel(baseRow({ remainingSource: 'manual', remainingAsOf: '2026-11-03T00:00:00Z' }), TODAY))
      .toEqual({ text: 'Указано вручную' });
    expect(remainingSourceLabel(baseRow({ remainingSource: 'manual', remainingAsOf: '2026-12-10T00:00:00Z' }), TODAY))
      .toEqual({ text: 'Указано вручную' });
    expect(remainingSourceLabel(baseRow({ remainingSource: null }), TODAY)).toBeNull();
    expect(remainingSourceLabel(quotaRow(), TODAY)).toBeNull();
  });
});

describe('rateBasisLabel — основание темпа по данным сервера', () => {
  it('spend — «по темпу последних N дней»; balance — «по темпу с начала цикла»', () => {
    expect(rateBasisLabel(baseRow({ rateBasis: 'spend', rateDays: 7 }))).toBe('по темпу последних 7 дней');
    expect(rateBasisLabel(baseRow({ rateBasis: 'spend', rateDays: 1 }))).toBe('по темпу последних 1 день');
    expect(rateBasisLabel(baseRow({ rateBasis: 'balance' }))).toBe('по темпу с начала цикла');
  });

  it('основания нет (null, spend без дней) — строки нет: темп не выдумывается', () => {
    expect(rateBasisLabel(baseRow({ rateBasis: null }))).toBeNull();
    expect(rateBasisLabel(baseRow({ rateBasis: 'spend', rateDays: 0 }))).toBeNull();
  });
});

describe('сноски: оценка — не гарантия; оценка квоты — по снимкам', () => {
  it('оценочные состояния несут FORECAST_NOTE, состояния без прогноза — без сноски', () => {
    for (const v of ['ok', 'exhaust_before_payment', 'tight', 'unused_limit']) {
      expect(planVerdict(baseRow({ verdict: v }), TODAY).note).toBe(FORECAST_NOTE);
    }
    for (const v of ['no_forecast', 'insufficient_data', 'overdue', 'not_renewed', 'remaining_unknown', 'analytics_off', 'currency_mismatch', 'quota_insufficient']) {
      expect(planVerdict(baseRow({ verdict: v }), TODAY).note).toBeUndefined();
    }
  });

  it('квотные оценки несут QUOTA_NOTE', () => {
    for (const v of ['quota_high', 'quota_low', 'quota_expected']) {
      expect(planVerdict(quotaRow({ verdict: v, avgPct: 50, avgDays: 8 }), TODAY).note).toBe(QUOTA_NOTE);
    }
  });
});

describe('ProviderPlanRow — DOM-порядок блоков по фактической ширине', () => {
  // Маркеры порядка в статическом размете строки: 'DeepSeek' — метаданные,
  // 'Мало данных для прогноза' — вердикт блока прогноза (текстовое состояние без
  // шкалы), 'Изменить' — кнопка действия. Спецификация «360»: имя/дата/сумма →
  // вердикт с основанием → кнопка на всю ширину; при 664 порядок верхнего ряда
  // (метаданные слева, действие справа) и прогноз под ним — не меняются.
  const rowHtml = (contentWidth: number) => renderToStaticMarkup(
    createElement(ProviderPlanRow, {
      row: baseRow({ verdict: 'insufficient_data' }), today: TODAY, contentWidth, onEdit: () => {},
    }),
  );

  it('324 (одна колонка): метаданные → вердикт → кнопка на всю ширину', () => {
    const html = rowHtml(324);
    const meta = html.indexOf('DeepSeek');
    const verdict = html.indexOf('Мало данных для прогноза');
    const button = html.indexOf('Изменить');
    expect(meta).toBeGreaterThanOrEqual(0);
    expect(verdict).toBeGreaterThan(meta);
    expect(button).toBeGreaterThan(verdict);
  });

  it('664: верхний ряд не изменился — метаданные и действие, вердикт под ним на всю ширину', () => {
    const html = rowHtml(664);
    const meta = html.indexOf('DeepSeek');
    const button = html.indexOf('Изменить');
    const verdict = html.indexOf('Мало данных для прогноза');
    expect(meta).toBeGreaterThanOrEqual(0);
    expect(button).toBeGreaterThan(meta);
    expect(verdict).toBeGreaterThan(button);
    expect(html).toContain('grid-template-columns:minmax(0,1fr) auto');
  });
});

describe('Сумма оплаты — всегда деньги (дефект d0a7f6b5)', () => {
  // Amount = «сколько платим за период» (ProviderPlan.cs:115-116) — всегда деньги; unit
  // плана остаётся только у остатка и лимита (вердикты plans.ts). Макет spend-plans.md:105:
  // «100 $ / мес.», отсутствующая сумма — «Сумма не задана»; сумма не подменяет лимит/остаток.
  const NBSP = String.fromCharCode(0xA0);

  const rowHtml = (row: PlanForecastDto) => renderToStaticMarkup(
    createElement(ProviderPlanRow, { row, today: TODAY, contentWidth: 664, onEdit: () => {} }),
  );
  const blockHtml = (plan: PlanForecastDto) => renderToStaticMarkup(
    createElement(QuotaPlanBlock, { plan, onEditPlan: () => {}, onNewPlan: () => {} }),
  );

  it('план в токенах: сумма строки «100 $ / мес.», а не «токенов»', () => {
    const html = rowHtml(baseRow({ unit: 'tokens', currency: null, amount: 100, verdict: 'insufficient_data' }));
    expect(html).toContain(`100${NBSP}$ / мес.`);
    expect(html).not.toContain('токенов');
  });

  it('граница на этой стороне: остаток остаётся в единицах плана, сумма — в деньгах', () => {
    const html = rowHtml(baseRow({ unit: 'tokens', currency: null, amount: 100, verdict: 'ok', remainingAtPayment: 5000 }));
    expect(html).toContain(`100${NBSP}$ / мес.`);
    expect(html).toContain(`≈ 5000${NBSP}токенов`);
  });

  it('квотная подписка: сумма «20 $ / мес.», даже когда у плана нет валюты', () => {
    expect(blockHtml(quotaRow({ amount: 20, verdict: 'no_forecast' }))).toContain(`20${NBSP}$ / мес.`);
  });

  it('отсутствующая сумма денежного плана называется: «Сумма не задана»', () => {
    expect(blockHtml(baseRow({ kind: 'subscription', amount: null, verdict: 'no_forecast' }))).toContain('Сумма не задана');
  });
});
