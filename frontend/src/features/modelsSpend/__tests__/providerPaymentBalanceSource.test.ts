// D1 (вердикт 7b66ca96): доступность источника «Баланс провайдера» в режиме «по
// расходу» определяется данными среза провайдера (кошелёк, который показывает
// карточка), а не сохранённым планом. У провайдера с кошельком радио доступно и на
// НОВОМ плане (у плана нет remainingSource — прежняя проверка всегда давала
// «недоступен»); у провайдера без кошелька — недоступно с честной причиной, даже
// если сохранённый план когда-то ссылался на balance.
//
// Мутация (вывод — в отчёт задачи): вернуть в ProviderPaymentDialog прежнюю строку
// `const balanceGiven = !!editing && editing.remainingSource === 'balance';` →
// «новый план с кошельком» краснеет (радио disabled, подсказка на месте).

import { act, createElement } from 'react';
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import {
  findNodeByAttr, installFakeDom, mount, reactProps, textNodes, uninstallFakeDom,
} from '../../../components/chat/__tests__/fakeDom';

const { save } = vi.hoisted(() => ({ save: vi.fn() }));

vi.mock('../../spend/api', () => ({
  __esModule: true,
  spendApi: {
    plans: { save, closePeriod: vi.fn(), remove: vi.fn() },
    providerBilling: { get: vi.fn(), set: vi.fn() },
  },
}));
vi.mock('../../../lib/toast', () => ({ __esModule: true, showToast: vi.fn() }));

import { ProviderPaymentDialog } from '../ProviderPaymentDialog';
import type { PaymentWalletView } from '../ProviderPaymentSection';
import type { PlanForecastDto } from '../../spend/types';

type Node = ReturnType<typeof mount>['container'];

const wallet: PaymentWalletView = { amount: 15, currency: 'USD', freshnessText: 'только что' };

// Существующий план «по расходу» без ссылки на баланс: сохранённый режим есть,
// remainingSource нет — прежняя проверка давала «источник недоступен»
const usagePlanNoSource: PlanForecastDto = {
  kind: 'provider', key: 'glm', displayName: 'GLM', hasPlan: true,
  unit: 'money', currency: 'USD', amount: 100, period: 'month',
  nextPaymentDate: '2026-12-15', limit: 500, autoRenew: true, rateDays: 7, avgDays: 7,
  updatedAt: '2026-12-01T00:00:00Z', model: 'usage', modelVersion: '2026-12-02T09:00:00Z',
  remaining: null, remainingSource: null, remainingAsOf: null,
};

const body = () => (globalThis as { document: { body: Node } }).document.body;
const visibleText = (): string => textNodes(body()).map(t => t.trim()).filter(Boolean).join(' ');

// Радио-карточка (кнопка role="radio") по точному тексту подписи
function findRadio(label: string): Node | null {
  let btn: Node | null = null;
  const walk = (x: Node) => {
    if (btn) return;
    if (x.nodeType === 3 && x.nodeValue?.trim() === label) {
      for (let n: Node | null = x.parentElement; n; n = n.parentElement) {
        if (n.nodeName === 'BUTTON') { btn = n; break; }
      }
      return;
    }
    for (const c of x.childNodes) walk(c);
  };
  walk(body());
  return btn;
}

const isDisabled = (el: Node | null): boolean =>
  !!el && Boolean((reactProps(el) as { disabled?: unknown }).disabled);

const roots: { unmount: () => void }[] = [];
function openDialog(opts: { plans?: PlanForecastDto[]; wallet?: PaymentWalletView | null }): void {
  installFakeDom();
  const { root } = mount(createElement(ProviderPaymentDialog, {
    open: { kind: 'provider', key: 'glm' },
    slice: null,
    wallet: opts.wallet ?? null,
    plans: opts.plans ?? [],
    candidates: [],
    today: new Date(2026, 11, 3),
    onClose: () => {},
    onAppliedPlans: () => {},
    onAppliedBilling: () => {},
    onForbidden: () => {},
    onReload: () => {},
  }));
  roots.push(root);
}

function clickLabel(label: string): void {
  const btn = findRadio(label);
  if (!btn) throw new Error(`кнопка «${label}» не найдена`);
  act(() => { (reactProps(btn) as { onClick?: (e: unknown) => void }).onClick!(undefined); });
}

async function settle(times = 20): Promise<void> {
  for (let i = 0; i < times; i++) await act(async () => { await Promise.resolve(); });
}

// Из шага 1 «Как платите» — выбрать «По расходу» и перейти к условиям
async function toUsageConditions(): Promise<void> {
  clickLabel('По расходу');
  await settle();
  clickLabel('Далее');
  await settle();
}

beforeAll(() => installFakeDom());
beforeEach(() => { save.mockReset(); });
afterEach(() => { for (const r of roots.splice(0)) r.unmount(); });
afterAll(() => uninstallFakeDom());

describe('источник «Баланс провайдера» по данным среза провайдера (D1)', () => {
  it('новый план с кошельком: радио доступно, подсказки «не отдаёт баланс» нет', async () => {
    openDialog({ wallet });
    await settle();
    await toUsageConditions();
    const radio = findRadio('Баланс провайдера');
    expect(radio, 'радио источника на месте').not.toBeNull();
    expect(isDisabled(radio), 'радио доступно у провайдера с кошельком').toBe(false);
    expect(visibleText()).not.toContain('не отдаёт баланс');
  });

  it('новый план с кошельком: выбор баланса скрывает ручные поля и открывает сохранение', async () => {
    openDialog({ wallet });
    await settle();
    await toUsageConditions();
    clickLabel('Баланс провайдера');
    await settle();
    expect(findNodeByAttr(body(), 'aria-label', 'Ручной остаток'), 'ручные поля скрыты').toBeNull();
    expect(findNodeByAttr(body(), 'aria-label', 'Дата фиксации остатка')).toBeNull();
    const saveBtn = findRadio('Сохранить');
    expect(isDisabled(saveBtn), '«Сохранить» активно с выбранным балансом').toBe(false);
  });

  it('провайдер без кошелька: радио недоступно с честной причиной', async () => {
    openDialog({ wallet: null });
    await settle();
    await toUsageConditions();
    expect(isDisabled(findRadio('Баланс провайдера')), 'радио недоступно без кошелька').toBe(true);
    expect(visibleText()).toContain('Провайдер не отдаёт баланс');
  });

  it('существующий план «по расходу» с кошельком: радио доступно', async () => {
    openDialog({ plans: [usagePlanNoSource], wallet });
    await settle();
    // Сохранённый режим «usage» — диалог открывается сразу на условиях
    expect(visibleText()).toContain('Откуда брать остаток');
    expect(isDisabled(findRadio('Баланс провайдера')), 'радио доступно на существующем плане').toBe(false);
    expect(visibleText()).not.toContain('не отдаёт баланс');
  });

  it('существующий план со ссылкой на balance, но без кошелька в срезе: радио недоступно', async () => {
    openDialog({
      plans: [{ ...usagePlanNoSource, remainingSource: 'balance', remaining: 15 }],
      wallet: null,
    });
    await settle();
    expect(isDisabled(findRadio('Баланс провайдера')), 'решает срез, а не план').toBe(true);
    expect(visibleText()).toContain('Провайдер не отдаёт баланс');
  });
});