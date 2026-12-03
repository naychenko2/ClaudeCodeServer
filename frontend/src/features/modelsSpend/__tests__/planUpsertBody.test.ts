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
import { planUpsertBody, type PlanDraft } from '../PlanEditorDialog';
import type { PlanForecastDto } from '../../spend/types';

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
  ...over,
});

// Сохранённый ручной остаток: remainingSource='manual' — тот единственный источник,
// который untouched уходит в тело как ручной
const editing: PlanForecastDto = {
  kind: 'provider', key: 'glm', displayName: 'GLM', hasPlan: true,
  unit: 'money', currency: 'USD', amount: 10, period: 'month',
  nextPaymentDate: '2026-12-10', limit: 100, autoRenew: true,
  remainingSource: 'manual', remaining: 40, remainingAsOf: '2026-11-20', rateDays: 7, avgDays: 7,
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

  it('пустой остаток и квотная единица — даты нет', () => {
    expect(planUpsertBody(draft({ remaining: '' }), undefined, draft(), [], TODAY).remainingAsOf).toBeNull();
    expect(planUpsertBody(draft({ unit: 'quota', remaining: '40' }), undefined, draft(), [], TODAY).remainingAsOf).toBeNull();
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
