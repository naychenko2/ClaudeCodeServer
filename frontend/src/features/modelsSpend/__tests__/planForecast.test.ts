import { describe, it, expect } from 'vitest';
import {
  applyPlanResult, forecastSummary, formatDate, formatAmount, formatPaymentDate, formatPct,
  formatResetDate, FORECAST_NOTE, isEmptyProvidersState, planForCard, planTone, planVerdict, PLANS_INITIAL,
  quotaCardGrid, QUOTA_NOTE, rateBasisLabel, remainingSourceLabel, shouldLoadPlans, shouldStackProviderRow,
  splitPlansByKind, windowAxis, windowForecastView,
} from '../plans';
import { MOBILE_MAX } from '../../../lib/breakpoints';
import type { PlanCandidateDto, PlanForecastDto, PlansResponse, WindowForecastDto } from '../../spend/types';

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
      .toEqual({ text: `Хватит до оплаты — к 15 дек. останется ≈ 32${NBSP}$.`, tone: 'success', note: FORECAST_NOTE });
  });

  it('exhaust_before_payment — дата исчерпания и разница до платежа из данных сервера', () => {
    expect(planVerdict(baseRow({ verdict: 'exhaust_before_payment', etaDate: '2026-12-12', remaining: 40 }), TODAY))
      .toEqual({ text: 'Кончится раньше оплаты: около 12 дек., за 3 дня до платежа.', tone: 'danger', note: FORECAST_NOTE });
  });

  it('exhaust_before_payment без даты — полный вердикт без отметок, дата не выдумывается', () => {
    expect(planVerdict(baseRow({ verdict: 'exhaust_before_payment', etaDate: null }), TODAY))
      .toEqual({ text: 'Кончится раньше оплаты.', tone: 'danger', note: FORECAST_NOTE });
  });

  it('tight — фиксированная строка без даты исчерпания', () => {
    expect(planVerdict(baseRow({ verdict: 'tight', remainingAtPayment: 5 }), TODAY))
      .toEqual({ text: 'Впритык: хватит примерно до дня оплаты.', tone: 'warning', note: FORECAST_NOTE });
  });

  it('unused_limit — сумма и доля; без доли вторая строка не дописывается', () => {
    expect(planVerdict(baseRow({ verdict: 'unused_limit', remainingAtPayment: 48, unusedShare: 0.24 }), TODAY))
      .toEqual({ text: `К оплате останется неиспользованным ≈ 48${NBSP}$ (около 24${NBSP}% лимита).`, tone: 'warning', note: FORECAST_NOTE });
    expect(planVerdict(baseRow({ verdict: 'unused_limit', remainingAtPayment: 48, unusedShare: null }), TODAY))
      .toEqual({ text: `К оплате останется неиспользованным ≈ 48${NBSP}$.`, tone: 'warning', note: FORECAST_NOTE });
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
        note: QUOTA_NOTE,
      });
  });

  it('quota_high — процент из DTO без повторного умножения (91.4 → «91 %»)', () => {
    expect(planVerdict(quotaRow({ verdict: 'quota_high', avgPct: 91.4, avgDays: 7 }), TODAY))
      .toEqual({ text: `Квота почти выбрана: в среднем 91${NBSP}% за последние 7 дней.`, tone: 'warning', note: QUOTA_NOTE });
  });

  it('quota_low — средняя утилизация и окно наблюдения', () => {
    expect(planVerdict(quotaRow({ verdict: 'quota_low', avgPct: 34, avgDays: 8 }), TODAY))
      .toEqual({ text: `Похоже, оплаченный период используется не полностью: в среднем 34${NBSP}% недельной квоты за последние 8 дней.`, tone: 'warning', note: QUOTA_NOTE });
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

// === Разложение плана (К2): инвариант «один план ровно в одном месте» ===

const plansResp = (over: Partial<PlansResponse> = {}): PlansResponse => ({
  analyticsAvailable: true,
  plans: [baseRow(), quotaRow({ key: 'max5x' }), quotaRow({ key: 'work', displayName: 'Рабочая' })],
  candidates: [{ kind: 'provider', key: 'kimi', displayName: 'Kimi' } as PlanCandidateDto],
  ...over,
});

describe('splitPlansByKind — строка попадает ровно в одну группу', () => {
  it('провайдер — только в providerPlans, подписки — только в subscriptionPlans', () => {
    const s = splitPlansByKind(plansResp());
    expect(s.providerPlans.map(p => p.key)).toEqual(['deepseek']);
    expect(s.subscriptionPlans.map(p => p.key)).toEqual(['max5x', 'work']);
    expect(s.candidates).toHaveLength(1);
  });

  it('пустой ответ — пустые группы, без падения', () => {
    const s = splitPlansByKind({ analyticsAvailable: false, plans: [], candidates: [] });
    expect(s.providerPlans).toEqual([]);
    expect(s.subscriptionPlans).toEqual([]);
  });
});

describe('planForCard — соединение карточки квоты только по точному ключу', () => {
  it('находит план по точному ключу аккаунта', () => {
    const s = splitPlansByKind(plansResp());
    expect(planForCard(s.subscriptionPlans, 'max5x')?.key).toBe('max5x');
  });

  it('не соединяет по отображаемому имени: displayName «max5x» не даёт плана ключу «max5x»', () => {
    const lookalike = [quotaRow({ key: 'work', displayName: 'max5x' })];
    expect(planForCard(lookalike, 'max5x')).toBeUndefined();
  });

  it('ключа нет среди планов подписки — undefined (карточка «без плана»)', () => {
    const s = splitPlansByKind(plansResp());
    expect(planForCard(s.subscriptionPlans, 'kimi')).toBeUndefined();
  });
});

describe('windowAxis — ось окна не зависит от даты оплаты', () => {
  it('ось = [первый снимок, resetsAt]', () => {
    const axis = windowAxis(baseRow({ unit: 'quota', windowForecast: window() }));
    expect(axis).toEqual({ from: '2026-12-01T08:00:00Z', to: '2026-12-05T18:00:00Z' });
  });

  it('оплата и окно не смешаны: два плана с одним windowForecast и разными датами оплаты дают одну ось, конец оси — resetsAt', () => {
    const w = window();
    const a = windowAxis(baseRow({ unit: 'quota', nextPaymentDate: '2026-12-04', windowForecast: w }));
    const b = windowAxis(baseRow({ unit: 'quota', nextPaymentDate: '2027-06-30', windowForecast: w }));
    expect(a).toEqual(b);
    expect(a?.to).toBe('2026-12-05T18:00:00Z');
  });

  it('пустого окна нет: windowForecast null или без точек — null, без выдуманной оси', () => {
    expect(windowAxis(baseRow({ unit: 'quota', windowForecast: null }))).toBeNull();
    expect(windowAxis(baseRow({ unit: 'quota', windowForecast: window({ points: [] }) }))).toBeNull();
  });
});

describe('shouldLoadPlans — запрос только админу', () => {
  it('admin — да; роль неизвестна (null/undefined) или не admin — нет', () => {
    expect(shouldLoadPlans(true)).toBe(true);
    expect(shouldLoadPlans(false)).toBe(false);
    expect(shouldLoadPlans(null)).toBe(false);
    expect(shouldLoadPlans(undefined)).toBe(false);
  });
});

describe('applyPlanResult — устаревший ответ и 403', () => {
  const ok = { status: 200, data: plansResp() };

  it('ответ текущего запроса применяется и гасит failed', () => {
    const failed = { ...PLANS_INITIAL, failed: true };
    const next = applyPlanResult(failed, 2, 2, ok);
    expect(next.data).toBe(ok.data);
    expect(next.failed).toBe(false);
  });

  it('ответ устаревшего запроса отбрасывается: данные не меняются, свежий запрос ещё ждут', () => {
    const withData = applyPlanResult(PLANS_INITIAL, 2, 2, ok);
    const stale = { status: 200, data: plansResp({ plans: [] }) };
    const kept = applyPlanResult(withData, 2, 1, stale);
    expect(kept).toBe(withData);
    expect(kept.data?.plans).toHaveLength(3);
  });

  it('403 — блоки планов скрыты: data=null, forbidden=true, не failed', () => {
    const withData = applyPlanResult(PLANS_INITIAL, 1, 1, ok);
    const forbidden = applyPlanResult(withData, 1, 1, { status: 403 });
    expect(forbidden).toEqual({ data: null, failed: false, forbidden: true });
  });

  it('сбой (0/500) — failed при сохранённых данных: список не гасим', () => {
    const withData = applyPlanResult(PLANS_INITIAL, 1, 1, ok);
    const failed = applyPlanResult(withData, 1, 1, { status: 0 });
    expect(failed.failed).toBe(true);
    expect(failed.data).toBe(withData.data);
  });
});

describe('isEmptyProvidersState — ранний возврат не скрывает планы', () => {
  const emptyPool = { isAdmin: true, hasAny: false, quotaCards: 0, moneyTiles: 0 };

  it('при пустых провайдерах и непустых планах/кандидатах ранний возврат не срабатывает', () => {
    expect(isEmptyProvidersState({ ...emptyPool, plansLoaded: true, providerPlans: 1, candidates: 0 })).toBe(false);
    expect(isEmptyProvidersState({ ...emptyPool, plansLoaded: true, providerPlans: 0, candidates: 1 })).toBe(false);
  });

  it('админу до ответа о планах экран не показываем: состояние запроса видно в полосе', () => {
    expect(isEmptyProvidersState({ ...emptyPool, plansLoaded: false, providerPlans: 0, candidates: 0 })).toBe(false);
  });

  it('по ответу без планов и кандидатов — экран как прежде', () => {
    expect(isEmptyProvidersState({ ...emptyPool, plansLoaded: true, providerPlans: 0, candidates: 0 })).toBe(true);
  });

  it('не-админу экран прежний: планов у него нет по построению', () => {
    expect(isEmptyProvidersState({ ...emptyPool, isAdmin: false, plansLoaded: false, providerPlans: 0, candidates: 0 })).toBe(true);
  });

  it('есть хоть карточка/баланс/подписка — экран не показываем ни при каких планах', () => {
    expect(isEmptyProvidersState({ ...emptyPool, hasAny: true, plansLoaded: true, providerPlans: 0, candidates: 0 })).toBe(false);
    expect(isEmptyProvidersState({ ...emptyPool, quotaCards: 1, plansLoaded: true, providerPlans: 0, candidates: 0 })).toBe(false);
  });
});

// === Перенесено из planLaneStates (Ф1): чистые функции plans.ts остаются, файл с
// испытуемым удалённой строки полосы снят вместе с ней ===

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

describe('shouldStackProviderRow — строка полосы по фактической ширине содержимого', () => {
  it('ниже границы (360: содержимое 324) — одна колонка', () => {
    expect(shouldStackProviderRow(324)).toBe(true);
    expect(shouldStackProviderRow(599)).toBe(true);
  });

  it('при границе и шире — вердикт под верхним рядом: 600, 664, 1280', () => {
    expect(shouldStackProviderRow(MOBILE_MAX)).toBe(false);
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
    expect(planVerdict(baseRow({ verdict: 'ok', remainingAtPayment: 32, remainingSource: 'manual', remainingAsOf: '2026-10-21T00:00:00Z' }), TODAY).text)
      .toBe(`Хватит до оплаты — к 15 дек. останется ≈ 32${NBSP}$.`);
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
