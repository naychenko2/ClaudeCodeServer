// W2-К1 (блокер 2cef1909): серверный остаток (баланс/расчётный), предполненный в форме
// подписки, не ручной снимок — без даты фиксации правка плана сохраняется, тело несёт null.
// Введённый человеком остаток по-прежнему требует дату.
//
// Мутация (вывод — в отчёт задачи): убрать `if (shownServerRemaining) return e;` в validate
// PlanEditorDialog → «правка только даты оплаты» краснеет: save не вызван, ошибка даты.

import { act, createElement } from 'react';
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import {
  findNodeByAttr, installFakeDom, mount, reactProps, textNodes, uninstallFakeDom,
} from '../../../components/chat/__tests__/fakeDom';

const { save, showToast } = vi.hoisted(() => ({ save: vi.fn(), showToast: vi.fn() }));

vi.mock('../../spend/api', () => ({
  __esModule: true,
  spendApi: {
    plans: { save, closePeriod: vi.fn(), remove: vi.fn() },
    providerBilling: { get: vi.fn(), set: vi.fn() },
  },
}));
vi.mock('../../../lib/toast', () => ({ __esModule: true, showToast }));

import { ProviderPaymentDialog } from '../ProviderPaymentDialog';
import type { PlanForecastDto, PlansResponse } from '../../spend/types';

type Node = ReturnType<typeof mount>['container'];

// Строка с двумя условиями сразу: прежняя правка расхода писала 80 в общее поле,
// после разделения лимиты живут порознь — 500 за периода и 80 с датой начала
const usagePlan: PlanForecastDto = {
  kind: 'provider', key: 'glm', displayName: 'GLM', hasPlan: true,
  unit: 'money', currency: 'USD', amount: 100, period: 'month',
  nextPaymentDate: '2026-12-15', limit: 500, usageLimit: 80, limitStartDate: '2026-11-01',
  autoRenew: true, rateDays: 7, avgDays: 7,
  updatedAt: '2026-12-01T00:00:00Z',
  model: 'usage', modelVersion: '2026-12-02T09:00:00Z',
};
const sliceAfter = (plans: PlanForecastDto[]): PlansResponse => ({ analyticsAvailable: true, plans, candidates: [] });

const body = () => (globalThis as { document: { body: Node } }).document.body;

const visibleText = (): string => textNodes(body()).map(t => t.trim()).filter(Boolean).join(' ');

// Значение поля по его aria-label ('' когда поля в текущем режиме нет)
function inputValue(ariaLabel: string): string | null {
  const el = findNodeByAttr(body(), 'aria-label', ariaLabel);
  if (!el) return null;
  return String((reactProps(el) as { value?: unknown }).value ?? '');
}

function clickByLabel(label: string): void {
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
  }
  walk(body());
  if (!btn) throw new Error(`кнопка «${label}» не найдена`);
  const props = reactProps(btn) as { onClick?: (e: unknown) => void };
  act(() => { props.onClick!(undefined); });
}

async function settle(times = 20): Promise<void> {
  for (let i = 0; i < times; i++) await act(async () => { await Promise.resolve(); });
}

const roots: { unmount: () => void }[] = [];
function openEditor(plan: PlanForecastDto): void {
  installFakeDom();
  const { root } = mount(createElement(ProviderPaymentDialog, {
    open: { kind: 'provider', key: 'glm' },
    slice: null,
    candidates: [],
    plans: [plan],
    today: new Date(2026, 11, 3),
    onClose: () => {},
    onAppliedPlans: () => {},
    onAppliedBilling: () => {},
    onForbidden: () => {},
    onReload: () => {},
  }));
  roots.push(root);
}

beforeAll(() => installFakeDom());
beforeEach(() => { save.mockReset(); showToast.mockReset(); });
afterEach(() => { for (const r of roots.splice(0)) r.unmount(); });
afterAll(() => uninstallFakeDom());


const plan = (over: Partial<PlanForecastDto>): PlanForecastDto => ({
  kind: 'provider', key: 'glm', displayName: 'GLM', hasPlan: true,
  unit: 'money', currency: 'USD', amount: 100, period: 'month',
  nextPaymentDate: '2026-12-15', limit: 500, autoRenew: true, rateDays: 7, avgDays: 7,
  updatedAt: '2026-12-01T00:00:00Z', model: 'subscription', modelVersion: '2026-12-02T09:00:00Z',
  remaining: 42, remainingSource: 'computed', remainingAsOf: null,
  ...over,
});

const setField = (label: string, value: string) => {
  const el = findNodeByAttr(body(), 'aria-label', label)!;
  act(() => { (reactProps(el) as { onChange: (e: unknown) => void }).onChange({ target: { value } }); });
};

describe('редактор плана: серверный остаток без даты сохраняется (W2-К1)', () => {
  for (const source of ['computed', 'balance'] as const) {
    it(`источник «${source}»: правка только даты оплаты — PUT с новой датой, остаток и его дата null`, async () => {
      openEditor(plan({ remainingSource: source }));
      await settle();
      expect(inputValue('Остаток вручную'), 'остаток предполнен').toBe('42');
      setField('Дата следующей оплаты', '2026-12-20');
      save.mockResolvedValue(sliceAfter([]));
      clickByLabel('Сохранить');
      await settle();
      expect(save).toHaveBeenCalledTimes(1);
      const b = save.mock.calls[0][2] as Record<string, unknown>;
      expect(b.nextPaymentDate).toBe('2026-12-20');
      expect(b.remaining).toBeNull();
      expect(b.remainingAsOf).toBeNull();
      expect(visibleText()).not.toContain('Укажите дату фиксации остатка');
    });
  }

  it('сохранённый ручной снимок с датой не теряется при правке другого поля', async () => {
    openEditor(plan({ remainingSource: 'manual', remainingAsOf: '2026-11-20' }));
    await settle();
    setField('Дата следующей оплаты', '2026-12-20');
    save.mockResolvedValue(sliceAfter([]));
    clickByLabel('Сохранить');
    await settle();
    expect(save).toHaveBeenCalledTimes(1);
    const b = save.mock.calls[0][2] as Record<string, unknown>;
    expect(b.remaining).toBe(42);
    expect(b.remainingAsOf).toBe('2026-11-20');
  });

  it('введённый вручную остаток без даты по-прежнему блокирует сохранение', async () => {
    openEditor(plan({ remaining: null, remainingSource: null }));
    await settle();
    setField('Остаток вручную', '10');
    clickByLabel('Сохранить');
    await settle();
    expect(save).not.toHaveBeenCalled();
    expect(visibleText()).toContain('Укажите дату фиксации остатка');
  });
});
