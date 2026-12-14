// Секция оплаты карточки (Ф1, макет spend-provider-card-2026-12: «Анатомия карточки»
// п.4, «Факты секции оплаты по режимам», «Состояния — сводка»). Проверяем состояния
// рендера, факты по режимам и чистые функции соединения плана и роли кошелька.
//
// Мутация этого прогона (вывод — в отчёт задачи): в блоке «по расходу» брать `limit`
// вместо `usageLimit` → «лимит режима расхода — usageLimit» краснеет: на экране
// появится «999 $» (лимит подписки) вместо «50 $» (лимит расхода).
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ProviderPaymentSection, type PaymentSectionSpec } from '../ProviderPaymentSection';
import { forecastSummary, planForCard, planVerdict, walletRoleText } from '../plans';
import type { PlanForecastDto } from '../../spend/types';

const TODAY = new Date(2026, 11, 3);
const NBSP = String.fromCharCode(0xA0);
// Неразрывный пробел между числом и единицей — нормализуем: проверяем текст, не вёрстку
const clean = (s: string) => s.split(NBSP).join(' ');

const basePlan = (over: Partial<PlanForecastDto> = {}): PlanForecastDto => ({
  kind: 'provider', key: 'glm', displayName: 'GLM', hasPlan: true,
  unit: 'money', currency: 'USD', amount: 30, period: 'month',
  nextPaymentDate: '2026-12-18', limit: 200, autoRenew: true,
  updatedAt: '2026-12-01T10:00:00Z', verdict: 'ok', rateDays: 7, rateBasis: 'spend',
  ...over,
});

const spec = (over: Partial<PaymentSectionSpec> = {}): PaymentSectionSpec => ({
  modeKnown: true, mode: 'subscription', plansKnown: true, plan: basePlan(), today: TODAY,
  onConfigure: () => {}, onNewPlan: () => {}, onEditPlan: () => {},
  onClosePeriod: () => {}, onDeletePlan: () => {},
  ...over,
});

const html = (s: PaymentSectionSpec): string =>
  clean(renderToStaticMarkup(createElement(ProviderPaymentSection, { spec: s })));

describe('состояния режима: не выбрана модель оплаты, нет ответа настроек', () => {
  it('modeKnown=true, mode=null — фраза и primary «Настроить оплату»', () => {
    const h = html(spec({ mode: null }));
    expect(h).toContain('Модель оплаты не выбрана — не знаем, когда платить и сколько осталось');
    expect(h).toContain('Настроить оплату');
  });

  it('modeKnown=false — секции и кнопки нет (до ответа настроек)', () => {
    const h = html(spec({ modeKnown: false, mode: null }));
    expect(h).not.toContain('Настроить оплату');
    expect(h).not.toContain('Модель оплаты не выбрана');
    expect(h.trim()).toBe('');
  });

  it('сбой настроек — Notice «Не узнали модель оплаты» и повтор, план не показываем', () => {
    const h = html(spec({ modeKnown: false, billingFailed: true, onRetryBilling: () => {} }));
    expect(h).toContain('Не узнали модель оплаты');
    expect(h).toContain('Повторить');
    expect(h).not.toContain('Следующая оплата');
  });

  it('сбой планов — Notice «План не загрузился», окна выше живые', () => {
    const h = html(spec({ plansFailed: true, onRetryPlans: () => {} }));
    expect(h).toContain('План не загрузился');
    expect(h).toContain('Повторить');
  });
});

describe('подписка: без плана и с планом', () => {
  it('подписка без плана — пилюля «План не задан» и ghost «Задать план»', () => {
    const h = html(spec({ plan: null }));
    expect(h).toContain('План не задан');
    expect(h).toContain('Задать план');
    expect(h).not.toContain('Следующая оплата');
  });

  it('факты: дата, сумма, «X из лимита», ручной остаток с датой, продление', () => {
    const h = html(spec({
      plan: basePlan({ limit: 60, remaining: 22, remainingSource: 'manual', remainingAsOf: '2026-12-01' }),
    }));
    expect(h).toContain('Следующая оплата');
    expect(h).toContain('18 дек.');
    expect(h).toContain('Сумма');
    expect(h).toContain('30 $ / мес.');
    expect(h).toContain('Лимит за период');
    expect(h).toContain('38 $ из 60 $');
    expect(h).toContain('Израсходовано 63% лимита за период');
    expect(h).toContain('Остаток · ручной');
    expect(h).toContain('зафиксирован 1 дек.');
    expect(h).toContain('Продление');
    expect(h).toContain('автоматически');
  });

  it('действия подписки: «Оплачено — новый период» и «Изменить план»', () => {
    const h = html(spec({ plan: basePlan({ verdict: 'ok' }) }));
    expect(h).toContain('Оплачено — новый период');
    expect(h).toContain('Изменить план');
  });

  it('подписка Claude: пилюля «квота» и пояснение про окна; «Средней загрузки» больше нет', () => {
    const h = html(spec({
      plan: basePlan({
        unit: 'quota', currency: null, amount: 100, limit: null,
        verdict: 'no_forecast',
      }),
    }));
    expect(h).toContain('квота');
    expect(h).not.toContain('Средняя загрузка');
    expect(h).toContain('Лимит у подписки Claude — окна квоты, их присылает сервер');
    expect(h).toContain('Изменить план');
  });

  // Остаток кредитов подписки (SUB-2KEY §C): у квотной записи системного остатка нет —
  // показываем только ручной снимок админа с источником и датой; нет записи — честное
  // «неизвестно» (не ноль и не выдуманное число).
  it('подписка: ручной остаток кредитов с датой фиксации', () => {
    const h = html(spec({
      plan: basePlan({
        unit: 'quota', currency: 'USD', amount: 100, limit: null, verdict: 'no_forecast',
        remaining: 42.5, remainingSource: 'manual', remainingAsOf: '2026-12-01',
      }),
    }));
    expect(h).toContain('Остаток кредитов');
    expect(h).toContain('42.5');
    expect(h).toContain('зафиксирован 1 дек.');
  });

  it('подписка без записи остатка — «неизвестно», числа нет', () => {
    const h = html(spec({
      plan: basePlan({ unit: 'quota', currency: null, amount: 100, limit: null, verdict: 'no_forecast' }),
    }));
    expect(h).toContain('Остаток кредитов');
    expect(h).toContain('неизвестно');
  });

  // Хвост ревью b5ef6e28 (требование C ТЗ «не выдумывать»): остаток известен, но валюта
  // в записи не задана — `plan.currency ?? 'USD'` подставлял выдуманную валюту. Теперь — «—».
  it('подписка: остаток известен, валюта не задана — «—», а не выдуманный «$»', () => {
    const h = html(spec({
      plan: basePlan({
        unit: 'quota', currency: null, amount: null, limit: null, verdict: 'no_forecast',
        remaining: 42.5, remainingSource: 'manual', remainingAsOf: '2026-12-01',
      }),
    }));
    expect(h).toContain('Остаток кредитов');
    expect(h).toContain('—');
    expect(h).not.toContain('42.5');
    expect(h).not.toContain('$');
  });

  it('выбывший ключ — только чтение, только «Удалить план»', () => {
    const h = html(spec({ plan: basePlan({ requiresConfirmation: true, reason: 'billing_key_gone' }) }));
    expect(h).toContain('Удалить план');
    expect(h).not.toContain('Изменить план');
    expect(h).not.toContain('Оплачено — новый период');
  });
});

describe('режим «по расходу»: факты, лимит расхода и действия', () => {
  const usagePlan = (over: Partial<PlanForecastDto> = {}) => basePlan({
    unit: 'money', amount: null, period: null, nextPaymentDate: null,
    limit: 999, usageLimit: 50, limitStartDate: '2026-12-01',
    remaining: 14.2, remainingSource: 'computed',
    verdict: 'exhaust_before_payment', etaDate: '2026-12-09', rateDays: 4,
    ...over,
  });

  it('лимит режима расхода — usageLimit, а не лимит периода подписки', () => {
    const h = html(spec({ mode: 'usage', plan: usagePlan() }));
    expect(h).toContain('50 $');
    expect(h).not.toContain('999 $');
    expect(h).toContain('с 1 дек.');
  });

  it('остаток, источник и потраченное — по условиям расхода', () => {
    const h = html(spec({ mode: 'usage', plan: usagePlan() }));
    expect(h).toContain('Остаток');
    expect(h).toContain('14.2 $');
    expect(h).toContain('Откуда остаток');
    expect(h).toContain('Остаток расчётный: лимит − расход');
    expect(h).toContain('Потрачено');
    expect(h).toContain('35.8 $');
    expect(h).toContain('Израсходовано 72% лимита');
  });

  it('нет даты оплаты, суммы и продления; действие — «Изменить условия»', () => {
    const h = html(spec({ mode: 'usage', plan: usagePlan() }));
    expect(h).not.toContain('Следующая оплата');
    expect(h).not.toContain('Сумма');
    expect(h).not.toContain('Продление');
    expect(h).not.toContain('Оплачено — новый период');
    expect(h).toContain('Изменить условия');
  });

  it('ручной остаток — с датой фиксации', () => {
    const h = html(spec({
      mode: 'usage',
      plan: usagePlan({ remainingSource: 'manual', remainingAsOf: '2026-11-28', remaining: 8, verdict: 'no_forecast', etaDate: null }),
    }));
    expect(h).toContain('Остаток');
    expect(h).toContain('8 $');
    expect(h).toContain('зафиксирован 28 нояб.');
  });

  // Хвост ревью 59eb0e06 (находка 5): в ветке «по расходу» оставался `plan.currency ?? 'USD'` —
  // выдуманная валюта. Мутация «вернуть ?? 'USD'» краснит этот тест.
  it('по расходу: остаток известен, валюта не задана — «—», а не выдуманный «$»', () => {
    const h = html(spec({ mode: 'usage', plan: usagePlan({ currency: null }) }));
    expect(h).toContain('Остаток');
    expect(h).toContain('—');
    expect(h).not.toContain('$');
    expect(h).not.toContain('14.2');
    expect(h).not.toContain('35.8');
  });
});

describe('Сумма оплаты — всегда деньги (дефект d0a7f6b5)', () => {
  it('план в токенах: сумма — деньги «100 $ / мес.», лимит — в единицах плана', () => {
    const h = html(spec({ plan: basePlan({ unit: 'tokens', currency: null, amount: 100 }) }));
    expect(h).toContain('100 $ / мес.');
    expect(h).toContain('200 токенов');
  });

  it('отсутствующая сумма денежного плана называется: «Сумма не задана»', () => {
    const h = html(spec({ plan: basePlan({ amount: null }) }));
    expect(h).toContain('Сумма не задана');
  });

  it('квотная подписка без суммы строки суммы не рисует', () => {
    const h = html(spec({ plan: basePlan({ unit: 'quota', currency: null, amount: null, limit: null, verdict: 'no_forecast' }) }));
    expect(h).not.toContain('Сумма не задана');
  });
});

describe('planForCard — план аккаунта виден только в своей карточке (c3)', () => {
  const plans = [
    basePlan({ key: 'opencode-go', displayName: 'opencode-go' }),
    basePlan({ key: 'opencode-go#2', displayName: 'opencode-go · 2' }),
    basePlan({ key: 'other', displayName: 'other' }),
  ];

  it('план opencode-go виден ТОЛЬКО в карточке opencode-go, в opencode-go#2 — нет', () => {
    expect(planForCard(plans, 'opencode-go')?.key).toBe('opencode-go');
    expect(planForCard(plans, 'opencode-go#1')).toBeUndefined();
    expect(planForCard(plans, 'opencode-go#2')?.key).toBe('opencode-go#2');
    expect(planForCard(plans, 'opencode-go#2')?.key).not.toBe('opencode-go');
  });

  it('план другого провайдера в карточку opencode-go#2 не попадает', () => {
    expect(planForCard([basePlan({ key: 'other' })], 'opencode-go#2')).toBeUndefined();
  });
});

describe('прогноз по расходу при нескольких аккаунтах (c4)', () => {
  const usageNoForecast = (over: Partial<PlanForecastDto> = {}) => basePlan({
    model: 'usage', unit: 'money', amount: null, period: null, nextPaymentDate: null,
    limit: 100, verdict: 'remaining_unknown', ...over,
  });

  it('spendPerAccountUnavailable — свой текст и нейтральный тон, а не общий «прогноз недоступен»', () => {
    const plan = usageNoForecast({ spendPerAccountUnavailable: true });
    const expected = 'Прогноз по расходу недоступен: расход ведётся по провайдеру, а не по аккаунту.';
    expect(planVerdict(plan, TODAY)).toEqual({ text: expected, tone: 'neutral' });
    expect(forecastSummary(plan, TODAY).verdictText).toBe(expected);
    const h = html(spec({ mode: 'usage', plan }));
    expect(h).toContain(expected);
    expect(h).not.toContain('Укажите баланс или лимит с датой начала.');
  });

  it('без spendPerAccountUnavailable остаётся прежний текст вердикта', () => {
    const plan = usageNoForecast();
    expect(planVerdict(plan, TODAY).text).toBe('Укажите баланс или лимит с датой начала.');
  });

  // Дефект 7c6212be: текст про недоступность прогноза по расходу не должен
  // вытеснять вердикт про остаток в карточке с режимом «подписка»
  it('подписка с spendPerAccountUnavailable — прежний вердикт про остаток, не текст про прогноз', () => {
    const plan = basePlan({ verdict: 'remaining_unknown', spendPerAccountUnavailable: true });
    const view = planVerdict(plan, TODAY);
    expect(view.text).toBe('Остаток неизвестен: провайдер его не отдаёт, вручную он не задан.');
    expect(view.text).not.toContain('Прогноз по расходу недоступен');
  });
});

describe('walletRoleText — роль кошелька в карточке', () => {
  it('«по расходу» — кошелёк идёт в остаток', () => {
    expect(walletRoleText('usage')).toBe('Идёт в остаток: режим «по расходу», источник — баланс провайдера');
  });

  it('подписка — кошелёк не остаток подписки', () => {
    expect(walletRoleText('subscription')).toBe('Кошелёк провайдера — не остаток подписки: при подписке в план не идёт');
  });
});
