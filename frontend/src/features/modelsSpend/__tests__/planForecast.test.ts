import { describe, it, expect } from 'vitest';
import {
  forecastSummary, formatDate, formatAmount, formatPaymentDate, formatPct, formatResetDate,
  planVerdict, windowForecastView,
} from '../plans';
import type { PlanForecastDto, WindowForecastDto } from '../../spend/types';

// Форматирование плана и прогноза (вариант Г, «Состояния и тексты» + «Г · Как показать
// прогноз»). Проверяем чистые функции: дословность 16 строк таблицы, шаблоны с
// переменными, отсутствие повторного умножения процентов и отсутствие выдуманных
// дат/нулей. «Сегодня» фиксировано: 3 дек. 2026 — даты-переменные из примеров макета.
const NBSP = String.fromCharCode(0xA0);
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

describe('planVerdict — 16 строк таблицы «Состояния и тексты»', () => {
  it('ok — «Хватит до оплаты» с датой оплаты и остатком к ней', () => {
    expect(planVerdict(baseRow({ verdict: 'ok', remainingAtPayment: 32, unusedShare: 0.16 }), TODAY))
      .toEqual({ text: `Хватит до оплаты — к 15 дек. останется ≈ 32${NBSP}$.`, tone: 'success' });
  });

  it('exhaust_before_payment — дата исчерпания и разница до платежа из данных сервера', () => {
    expect(planVerdict(baseRow({ verdict: 'exhaust_before_payment', etaDate: '2026-12-12', remaining: 40 }), TODAY))
      .toEqual({ text: 'Кончится раньше оплаты: около 12 дек., за 3 дня до платежа.', tone: 'danger' });
  });

  it('exhaust_before_payment без даты — полный вердикт без отметок, дата не выдумывается', () => {
    expect(planVerdict(baseRow({ verdict: 'exhaust_before_payment', etaDate: null }), TODAY))
      .toEqual({ text: 'Кончится раньше оплаты.', tone: 'danger' });
  });

  it('tight — фиксированная строка без даты исчерпания', () => {
    expect(planVerdict(baseRow({ verdict: 'tight', remainingAtPayment: 5 }), TODAY))
      .toEqual({ text: 'Впритык: хватит примерно до дня оплаты.', tone: 'warning' });
  });

  it('unused_limit — сумма и доля; без доли вторая строка не дописывается', () => {
    expect(planVerdict(baseRow({ verdict: 'unused_limit', remainingAtPayment: 48, unusedShare: 0.24 }), TODAY))
      .toEqual({ text: `К оплате останется неиспользованным ≈ 48${NBSP}$ (около 24${NBSP}% лимита).`, tone: 'warning' });
    expect(planVerdict(baseRow({ verdict: 'unused_limit', remainingAtPayment: 48, unusedShare: null }), TODAY))
      .toEqual({ text: `К оплате останется неиспользованным ≈ 48${NBSP}$.`, tone: 'warning' });
  });

  it('no_forecast (money) — «не задан лимит или остаток»', () => {
    expect(planVerdict(baseRow({ verdict: 'no_forecast', limit: null, remaining: null }), TODAY))
      .toEqual({ text: 'Прогноз недоступен: не задан лимит или остаток.', tone: 'neutral' });
  });

  it('no_forecast (quota) — строка «Подписка на окнах квоты», не денежная', () => {
    expect(planVerdict(quotaRow({ verdict: 'no_forecast' }), TODAY))
      .toEqual({ text: 'Ограничение — окна квоты провайдера, а не сумма.', tone: 'neutral' });
  });

  it('insufficient_data — без подстановки нуля', () => {
    expect(planVerdict(baseRow({ verdict: 'insufficient_data', remaining: 10 }), TODAY))
      .toEqual({ text: 'Мало данных для прогноза — накопим ещё несколько дней.', tone: 'neutral' });
  });

  it('overdue — «дата оплаты прошла»', () => {
    expect(planVerdict(baseRow({ verdict: 'overdue', nextPaymentDate: '2026-11-20' }), TODAY))
      .toEqual({ text: 'Дата оплаты прошла. Обновите план, когда оплатите, — прогноз считается от неё.', tone: 'danger' });
  });

  it('not_renewed — «план действует до» с датой из плана', () => {
    expect(planVerdict(quotaRow({ verdict: 'not_renewed', autoRenew: false }), TODAY))
      .toEqual({ text: 'Подписка не продлевается: план действует до 15 дек.', tone: 'warning' });
  });

  it('remaining_unknown — без нулевой подстановки', () => {
    expect(planVerdict(baseRow({ verdict: 'remaining_unknown', remaining: null }), TODAY))
      .toEqual({ text: 'Остаток неизвестен: провайдер его не отдаёт, вручную он не задан.', tone: 'neutral' });
  });

  it('analytics_off — выключенная аналитика, не пустой ответ', () => {
    expect(planVerdict(baseRow({ verdict: 'analytics_off' }), TODAY))
      .toEqual({ text: 'Прогноз недоступен: аналитика расхода выключена на сервере.', tone: 'neutral' });
  });

  it('currency_mismatch — валюты не складываются', () => {
    expect(planVerdict(baseRow({ verdict: 'currency_mismatch' }), TODAY))
      .toEqual({ text: 'Валюта баланса не совпадает с планом — прогноз не считаем.', tone: 'warning' });
  });

  it('quota_expected — фиксированный текст; «По снимкам за N дней» — отдельная подпись, не в вердикте', () => {
    expect(planVerdict(quotaRow({ verdict: 'quota_expected', avgPct: 62, avgDays: 8 }), TODAY))
      .toEqual({
        text: 'Недельная квота используется примерно наполовину — в пределах ожидаемого.',
        tone: 'neutral',
        basis: 'По снимкам за 8 дней',
      });
  });

  it('quota_high — процент из DTO без повторного умножения (91.4 → «91 %»)', () => {
    expect(planVerdict(quotaRow({ verdict: 'quota_high', avgPct: 91.4, avgDays: 7 }), TODAY))
      .toEqual({ text: `Квота почти выбрана: в среднем 91${NBSP}% за последние 7 дней.`, tone: 'warning' });
  });

  it('quota_low — средняя утилизация и окно наблюдения', () => {
    expect(planVerdict(quotaRow({ verdict: 'quota_low', avgPct: 34, avgDays: 8 }), TODAY))
      .toEqual({ text: `Похоже, оплаченный период используется не полностью: в среднем 34${NBSP}% недельной квоты за последние 8 дней.`, tone: 'warning' });
  });

  it('quota_insufficient — «квоту видим только за N дней»', () => {
    expect(planVerdict(quotaRow({ verdict: 'quota_insufficient', avgPct: null, avgDays: 4 }), TODAY))
      .toEqual({ text: 'Мало данных: квоту видим только за 4 дня — для вывода об оплаченном периоде этого мало.', tone: 'neutral' });
  });

  it('неизвестный статус — нейтральная строка без падения', () => {
    expect(planVerdict(baseRow({ verdict: 'some_future_state' }), TODAY))
      .toEqual({ text: 'Статус плана не распознан интерфейсом.', tone: 'neutral' });
  });
});

describe('forecastSummary — сводка строки варианта Г', () => {
  it('exhaust с парой дат — dates: «Лимит закончится ≈ 12 дек.» / «Оплата 15 дек.» / «Не хватит примерно на 3 дня»', () => {
    expect(forecastSummary(baseRow({ verdict: 'exhaust_before_payment', etaDate: '2026-12-12' }), TODAY)).toEqual({
      kind: 'dates',
      exhaustionDate: '12 дек.',
      paymentDate: '15 дек.',
      gapText: 'Не хватит примерно на 3 дня',
    });
  });

  it('exhaust без пары — без отметок, полный вердикт', () => {
    expect(forecastSummary(baseRow({ verdict: 'exhaust_before_payment', etaDate: null }), TODAY)).toEqual({
      kind: 'none',
      verdictText: 'Кончится раньше оплаты.',
    });
  });

  it('unused_limit — remaining: «≈ 48 $» и «Около 24 % лимита»', () => {
    expect(forecastSummary(baseRow({ verdict: 'unused_limit', remainingAtPayment: 48, unusedShare: 0.24 }), TODAY)).toEqual({
      kind: 'remaining',
      amountText: `≈ 48${NBSP}$`,
      shareText: `Около 24${NBSP}% лимита`,
    });
  });

  it('ok с остатком к оплате — та же сводка remaining', () => {
    expect(forecastSummary(baseRow({ verdict: 'ok', remainingAtPayment: 32, unusedShare: 0.32 }), TODAY)).toEqual({
      kind: 'remaining',
      amountText: `≈ 32${NBSP}$`,
      shareText: `Около 32${NBSP}% лимита`,
    });
  });

  it('quota — «91 %» и «в среднем за 7 дней»; это не прогноз окна', () => {
    expect(forecastSummary(quotaRow({ verdict: 'quota_high', avgPct: 91, avgDays: 7 }), TODAY)).toEqual({
      kind: 'quota',
      pctText: `91${NBSP}%`,
      avgText: 'в среднем за 7 дней',
    });
  });

  it('текстовые состояния — none с вердиктом, без пустой шкалы и без нуля', () => {
    const s = forecastSummary(baseRow({ verdict: 'analytics_off' }), TODAY);
    expect(s).toEqual({ kind: 'none', verdictText: 'Прогноз недоступен: аналитика расхода выключена на сервере.' });
    expect(s).not.toHaveProperty('amountText');
  });
});

describe('windowForecastView — режимы графика окна', () => {
  it('нет оценки — нет пунктира и даты', () => {
    expect(windowForecastView(null, TODAY)).toEqual({ mode: 'none', crossingDate: null, enoughText: null, resetDate: null });
    expect(windowForecastView(undefined, TODAY)).toEqual({ mode: 'none', crossingDate: null, enoughText: null, resetDate: null });
  });

  it('crossingAt есть — crossing, «Предел ≈ 5 дек.» и дата сброса', () => {
    expect(windowForecastView(window({ crossingAt: '2026-12-05T09:00:00Z' }), TODAY)).toEqual({
      mode: 'crossing',
      crossingDate: 'Предел ≈ 5 дек.',
      enoughText: null,
      resetDate: '5 дек.',
    });
  });

  it('crossingAt null, pctAtReset есть — enough без даты исчерпания', () => {
    expect(windowForecastView(window({ pctAtReset: 83, willLastToReset: true }), TODAY)).toEqual({
      mode: 'enough',
      crossingDate: null,
      enoughText: 'Лимита должно хватить до сброса',
      resetDate: '5 дек.',
    });
  });

  it('оба null — pointsOnly: только фактические снимки', () => {
    expect(windowForecastView(window(), TODAY)).toEqual({
      mode: 'pointsOnly',
      crossingDate: null,
      enoughText: null,
      resetDate: '5 дек.',
    });
  });
});

describe('форматирование дат', () => {
  it('дата текущего года — без года; чужой год — с годом', () => {
    expect(formatDate('2026-12-15', TODAY)).toBe('15 дек.');
    expect(formatDate('2027-01-15', TODAY)).toBe('15 янв. 2027 г.');
  });

  it('formatPaymentDate — «оплата 15 дек. · через 12 дн.»', () => {
    expect(formatPaymentDate('2026-12-15', TODAY)).toBe('оплата 15 дек. · через 12 дн.');
  });

  it('разница в днях согласуется с русским счётом', () => {
    expect(formatPaymentDate('2026-12-04', TODAY)).toBe('оплата 4 дек. · через 1 день');
    expect(formatPaymentDate('2026-12-05', TODAY)).toBe('оплата 5 дек. · через 2 дн.');
    expect(formatPaymentDate('2026-12-11', TODAY)).toBe('оплата 11 дек. · через 8 дн.');
    expect(formatPaymentDate('2026-12-14', TODAY)).toBe('оплата 14 дек. · через 11 дн.');
  });

  it('завершённый срок — «просрочено N дн.»; сам день оплаты — «сегодня»', () => {
    expect(formatPaymentDate('2026-11-30', TODAY)).toBe('оплата 30 нояб. · просрочено 3 дн.');
    expect(formatPaymentDate('2026-12-02', TODAY)).toBe('оплата 2 дек. · просрочено 1 день');
    expect(formatPaymentDate('2026-12-03', TODAY)).toBe('оплата 3 дек. · сегодня');
  });

  it('formatResetDate — «Сброс 5 дек.»', () => {
    expect(formatResetDate('2026-12-05T18:00:00Z', TODAY)).toBe('Сброс 5 дек.');
  });
});

describe('форматирование сумм и процентов', () => {
  it('сумма плана — «100 $ / мес.» с неразрывным пробелом', () => {
    expect(formatAmount(100, { unit: 'money', currency: 'USD', period: 'month' })).toBe(`100${NBSP}$ / мес.`);
    expect(formatAmount(100, { unit: 'money', currency: 'USD', period: 'year' })).toBe(`100${NBSP}$ / год`);
    expect(formatAmount(100, { unit: 'money', currency: 'USD', period: 'week' })).toBe(`100${NBSP}$ / нед.`);
  });

  it('ноль отличается от отсутствующей суммы; приблизительная — с «≈»', () => {
    expect(formatAmount(0, { unit: 'money' })).toBe(`0${NBSP}$`);
    expect(formatAmount(null)).toBe('Сумма не задана');
    expect(formatAmount(undefined)).toBe('Сумма не задана');
    expect(formatAmount(48, { unit: 'money', approx: true })).toBe(`≈ 48${NBSP}$`);
  });

  it('токены и запросы — свои единицы, знак валюты не применяется', () => {
    expect(formatAmount(12500000, { unit: 'tokens' })).toBe(`12500000${NBSP}токенов`);
    expect(formatAmount(300, { unit: 'requests' })).toBe(`300${NBSP}запросов`);
  });

  it('formatPct — вход уже проценты 0..100: умножения нет', () => {
    expect(formatPct(91)).toBe(`91${NBSP}%`);
    expect(formatPct(91.4)).toBe(`91${NBSP}%`);
    expect(formatPct(null)).toBe('');
  });
});
