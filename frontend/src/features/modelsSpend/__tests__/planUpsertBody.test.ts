// R-К2, п.1: тело save плана — remainingAsOf дата «ГГГГ-ММ-ДД», а не полный ISO.
// Бэковый DateOnly? (UsagePlansController.cs, без конвертера) на ISO-строке падает
// в JsonException → 400 и «Не удалось сохранить план» при ручном остатке.
// F1-фронт, п.2: как ручное уходит только сохранённый ручной (remainingSource='manual')
// или введённое человеком; untouched computed/balance — null: правка только суммы
// не должна замораживать расчётный остаток как ручной.
//
// Мутация этого прогона (вывод — в отчёт задачи):
// (1) вернуть в planUpsertBody `new Date().toISOString()` вместо fmtDay(today) →
//     «дата, не полный ISO» и «остаток изменён» краснеют (формат с T…Z).
// (2) вернуть `const rem = untouched ? editing!.remaining : …` (без проверки источника) →
//     «правка только суммы при untouched computed» и «untouched balance» краснеют:
//     computed/balance замёрзли бы как ручной.
// (3) вернуть `remainingAsOf: untouched ? editing!.remainingAsOf ?? null : …`
//     (без условия rem===null) → те же два теста краснеют по remainingAsOf='2026-11-20':
//     дата без своего остатка.

import { describe, it, expect } from 'vitest';
import { allowedUnitsOf, planUpsertBody, type PlanDraft } from '../plans';
import type { PlanCandidateDto, PlanForecastDto } from '../../spend/types';

// Локальная 2026-12-03 — та же точка отсчёта, которую диалог получает как `today`
const TODAY = new Date(2026, 11, 3);

const draft = (over: Partial<PlanDraft> = {}): PlanDraft => ({
  account: 'provider|glm',
  unit: 'money',
  currency: 'USD',
  date: '2026-12-10',
  period: 'month',
  amount: '10',
  limit: '100',
  remaining: '40',
  autoRenew: true,
  // Волна 2: источник остатка режима расхода и его даты (в mode «подписка» не участвуют)
  usageSource: '',
  remainingDate: '',
  limitStartDate: '',
  ...over,
});

// Сохранённый ручной остаток: remainingSource='manual' — тот единственный источник,
// который untouched уходит в тело как ручной
const editing: PlanForecastDto = {
  kind: 'provider', key: 'glm', displayName: 'GLM', hasPlan: true,
  unit: 'money', currency: 'USD', amount: 10, period: 'month',
  nextPaymentDate: '2026-12-10', limit: 100, autoRenew: true,
  remainingSource: 'manual', remaining: 40, remainingAsOf: '2026-11-20', rateDays: 7,
};

describe('planUpsertBody — дата ручного остатка (R-К2)', () => {
  it('новый план с ручным остатком — remainingAsOf «ГГГГ-ММ-ДД», не полный ISO', () => {
    const b = planUpsertBody(draft(), undefined, draft(), [], TODAY);
    expect(b.remaining).toBe(40);
    expect(b.remainingAsOf).toBe('2026-12-03');
    expect(b.remainingAsOf).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it('имя несёт кандидат; дата — того же формата', () => {
    const cands = [{ kind: 'provider' as const, key: 'glm', displayName: 'GLM' }];
    const b = planUpsertBody(draft(), undefined, draft(), cands, TODAY);
    expect(b.displayName).toBe('GLM');
    expect(b.remainingAsOf).toBe('2026-12-03');
  });

  it('остаток не тронут — сохранённая дата остаётся, не заменяется сегодняшней', () => {
    const b = planUpsertBody(draft(), editing, draft(), [], TODAY);
    expect(b.remaining).toBe(40);
    expect(b.remainingAsOf).toBe('2026-11-20');
  });

  it('остаток изменён — дата свежая (сегодня), не сохранённая', () => {
    const b = planUpsertBody(draft({ remaining: '35' }), editing, draft(), [], TODAY);
    expect(b.remaining).toBe(35);
    expect(b.remainingAsOf).toBe('2026-12-03');
  });

  it('пустой остаток — даты нет', () => {
    expect(planUpsertBody(draft({ remaining: '' }), undefined, draft(), [], TODAY).remainingAsOf).toBeNull();
  });

  // SUB-2KEY §C: у квотной записи (подписка) остаток кредитов — ручной снимок, и он
  // едет в тело вместе с датой фиксации: бэкенд пробрасывает его в карточку
  // (ProviderPlanService.WithQuota). Лимита за период у квоты по-прежнему нет.
  it('квотная единица — ручной остаток кредитов едет с датой, лимита нет', () => {
    const b = planUpsertBody(draft({ unit: 'quota', remaining: '40' }), undefined, draft(), [], TODAY);
    expect(b.remaining).toBe(40);
    expect(b.remainingAsOf).toBe('2026-12-03');
    expect(b.limit).toBeNull();
  });
});

describe('planUpsertBody — computed не замерзает как ручной (F1-фронт п.2)', () => {
  // План с расчётным остатком: поле предзаполнено им же (fmtNum(editing.remaining)).
  // remainingAsOf не пустой — след прежнего ручного ввода: при computed он не должен
  // уезжать в тело вместе с «оставком» (дата без своего остатка)
  const computedPlan: PlanForecastDto = {
    ...editing, remainingSource: 'computed', remaining: 40, remainingAsOf: '2026-11-20',
  };
  const balancePlan: PlanForecastDto = {
    ...editing, remainingSource: 'balance', remaining: 40, remainingAsOf: '2026-11-20',
  };

  it('правка только суммы при untouched computed — remaining null, дата не ставится', () => {
    const b = planUpsertBody(draft({ amount: '12' }), computedPlan, draft(), [], TODAY);
    expect(b.amount).toBe(12); // сумма правится
    expect(b.remaining).toBeNull(); // расчётный остаток как ручной не уходит
    expect(b.remainingAsOf).toBeNull();
  });

  it('untouched balance — тоже null: как ручное сохраняется только ручной, не баланс', () => {
    const b = planUpsertBody(draft(), balancePlan, draft(), [], TODAY);
    expect(b.remaining).toBeNull();
    expect(b.remainingAsOf).toBeNull();
  });

  it('человек ввёл остаток сам при computed — это ручное: значение и сегодняшняя дата', () => {
    const b = planUpsertBody(draft({ remaining: '35' }), computedPlan, draft(), [], TODAY);
    expect(b.remaining).toBe(35);
    expect(b.remainingAsOf).toBe('2026-12-03');
  });

  it('сохранённый ручной untouched — остаётся значением со своей датой (ничего не потеряно)', () => {
    const b = planUpsertBody(draft(), { ...editing, remainingSource: 'manual' }, draft(), [], TODAY);
    expect(b.remaining).toBe(40);
    expect(b.remainingAsOf).toBe('2026-11-20');
  });
});

// Волна 2 (К1, с1): режим «по расходу» определяется model в ответе (не именем и не
// наличием даты): дата/период/сумма/автопродления в теле нет — их отсутствие это
// режим, а не ошибка формы; сохранённые условия цикла держит merge стора.
// modelUpdatedAt — версия настройки, которую видел редактор (тот же оптимистический
// контракт, что updatedAt плана)
describe('W2-К1: тело плана режима «по расходу»', () => {
  // Контракт 6292a9155: у строки два условия — limit (подписка, 100) и usageLimit (расход, 80).
  // Тело расхода несёт своё: untouched-сохранение читает usageLimit, не limit (вердикт F2 §2)
  const usageEditing: PlanForecastDto = {
    ...editing, model: 'usage', modelVersion: '2026-12-02T09:00:00Z',
    limit: 100, usageLimit: 80,
  };
  const usageDraft = (over: Partial<PlanDraft> = {}): PlanDraft => draft({ usageSource: 'manual', remainingDate: '2026-11-20', ...over });

  it('расход сохраняется без даты оплаты, периода, суммы и автопродления', () => {
    const b = planUpsertBody(usageDraft(), usageEditing, usageDraft(), [], TODAY);
    expect(b.nextPaymentDate).toBeNull();
    expect(b.period).toBeNull();
    expect(b.amount).toBeNull();
    expect(b.autoRenew).toBeNull();
    // единица этой волны — только деньги USD
    expect(b.unit).toBe('money');
    expect(b.currency).toBe('USD');
    expect(b.modelUpdatedAt).toBe('2026-12-02T09:00:00Z');
  });

  it('ручная пара расхода: остаток и явная дата фиксации (не «сегодня»)', () => {
    const d = usageDraft({ remaining: '40', remainingDate: '2026-11-20' });
    const b = planUpsertBody(d, usageEditing, d, [], TODAY);
    expect(b.remaining).toBe(40);
    expect(b.remainingAsOf).toBe('2026-11-20');
  });

  it('пара «лимит с даты»: лимит и дата начала; несказанный ручной untouched сохраняется', () => {
    const d = usageDraft({ usageSource: 'limit', limit: '120', limitStartDate: '2026-11-01' });
    const b = planUpsertBody(d, usageEditing, d, [], TODAY);
    expect(b.limit).toBe(120);
    expect(b.limitStartDate).toBe('2026-11-01');
    // ручной не в выбранной паре, но не трогался — как ручное уходит только сохранённый ручной
    expect(b.remaining).toBe(40);
    expect(b.remainingAsOf).toBe('2026-11-20');
  });

  it('источник «баланс провайдера»: ни своей пары — несказанные поля не трогает', () => {
    const balanceEditing: PlanForecastDto = { ...usageEditing, remainingSource: 'balance', remaining: 7 };
    const d = usageDraft({ usageSource: 'balance', remaining: '40', remainingDate: '2026-11-20' });
    const b = planUpsertBody(d, balanceEditing, d, [], TODAY);
    // untouched + не выбранный источник → null: balance merge не замораживает как ручной
    expect(b.remaining).toBeNull();
    expect(b.remainingAsOf).toBeNull();
    // сохранённый лимит untouched — своего режима (80), а не лимит за периода (100):
    // на бэке пришедший limit становится условием расхода
    expect(b.limit).toBe(80);
  });

  it('modelUpdatedAt нового плана — из кандидата (версию видел редактор)', () => {
    const cands: PlanCandidateDto[] = [{
      kind: 'provider', key: 'glm', displayName: 'GLM',
      model: 'usage', modelVersion: '2026-12-02T09:00:00Z', allowedUnits: ['money'], requiresModel: false,
    }];
    const d = usageDraft();
    const b = planUpsertBody(d, undefined, d, cands, TODAY);
    expect(b.modelUpdatedAt).toBe('2026-12-02T09:00:00Z');
  });

  it('подписка и совместимость — прежняя пара даты/периода плюс версия настройки', () => {
    const subModel: PlanForecastDto = { ...editing, model: 'subscription', modelVersion: '2026-12-01T09:00:00Z' };
    const b = planUpsertBody(draft(), subModel, draft(), [], TODAY);
    expect(b.nextPaymentDate).toBe('2026-12-10');
    expect(b.period).toBe('month');
    expect(b.modelUpdatedAt).toBe('2026-12-01T09:00:00Z');
    // без записи настройки версии нечего сверять — null, не выдуманная
    expect(planUpsertBody(draft(), editing, draft(), [], TODAY).modelUpdatedAt).toBeNull();
  });
});

// Ф4 (#9): круг единиц — ровно из ответа сервера (строка плана, затем кандидат);
// клиент матрицу не повторяет, имя провайдера и модель на круг не влияют
describe('Ф4: круг единиц — из ответа (allowedUnitsOf)', () => {
  const planOf = (over: Partial<PlanForecastDto> = {}): PlanForecastDto => ({
    kind: 'provider', key: 'glm', displayName: 'GLM', hasPlan: true,
    unit: 'money', currency: 'USD', amount: 10, period: 'month',
    nextPaymentDate: '2026-12-15', limit: 100, autoRenew: true,
    rateDays: 7, ...over,
  });

  it('сервер вернул круг — берётся как есть (один элемент «запросы»)', () => {
    expect(allowedUnitsOf(planOf({ allowedUnits: ['requests'] }), undefined)).toEqual(['requests']);
    expect(allowedUnitsOf(undefined, { kind: 'provider', key: 'glm', displayName: 'GLM', allowedUnits: ['tokens'] })).toEqual(['tokens']);
  });

  it('у плана круга нет — берётся у кандидата', () => {
    expect(allowedUnitsOf(planOf(), { kind: 'provider', key: 'glm', displayName: 'GLM', allowedUnits: ['money', 'tokens'] })).toEqual(['money', 'tokens']);
  });

  it('ни у плана, ни у кандидата — единица волны (деньги), матрицы нет', () => {
    expect(allowedUnitsOf(planOf(), undefined)).toEqual(['money']);
    expect(allowedUnitsOf(undefined, undefined)).toEqual(['money']);
  });

  it('пустой массив в ответе — не круг: откат к кандидату/волне', () => {
    expect(allowedUnitsOf(planOf({ allowedUnits: [] }), { kind: 'provider', key: 'glm', displayName: 'GLM', allowedUnits: ['money'] })).toEqual(['money']);
  });
});

// Ф4: override — модель и версия из ответа только что сделанной записи настройки
// (смена режима: сначала provider-billing, затем план с modelUpdatedAt из ответа)
describe('Ф4: override модели и версии в теле (смена режима)', () => {
  it('смена на «по расходу»: тело расхода при override model=usage, версия — из ответа настройки', () => {
    const subEditing: PlanForecastDto = {
      kind: 'provider', key: 'glm', displayName: 'GLM', hasPlan: true,
      unit: 'money', currency: 'USD', amount: 10, period: 'month',
      nextPaymentDate: '2026-12-10', limit: 100, autoRenew: true,
      remainingSource: 'manual', remaining: 40, remainingAsOf: '2026-11-20', rateDays: 7,
      model: 'subscription', modelVersion: '2026-12-01T09:00:00Z', updatedAt: '2026-12-01T10:00:00Z',
    };
    const d = draft({ usageSource: 'manual', remaining: '40', remainingDate: '2026-11-20' });
    const b = planUpsertBody(d, subEditing, d, [], TODAY, { model: 'usage', modelVersion: '2026-12-05T08:00:00Z' });
    // Тело расхода: ни даты оплаты, ни периода, ни суммы, ни автопродления
    expect(b.nextPaymentDate).toBeNull();
    expect(b.period).toBeNull();
    expect(b.amount).toBeNull();
    expect(b.autoRenew).toBeNull();
    // Версия настройки — из ответа PUT provider-billing, не из старого среза
    expect(b.modelUpdatedAt).toBe('2026-12-05T08:00:00Z');
  });

  it('без override — модель и версия из среза (правка без смены режима)', () => {
    const subEditing: PlanForecastDto = {
      kind: 'provider', key: 'glm', displayName: 'GLM', hasPlan: true,
      unit: 'money', currency: 'USD', amount: 10, period: 'month',
      nextPaymentDate: '2026-12-10', limit: 100, autoRenew: true, rateDays: 7,
      model: 'subscription', modelVersion: '2026-12-01T09:00:00Z',
    };
    const b = planUpsertBody(draft(), subEditing, draft(), [], TODAY);
    expect(b.modelUpdatedAt).toBe('2026-12-01T09:00:00Z');
    expect(b.nextPaymentDate).toBe('2026-12-10');
  });
});
