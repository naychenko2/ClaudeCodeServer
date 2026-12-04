// W2-Ф3 (вердикт финала a606b2ae, п.1): close-period и DELETE из редактора плана несут ОБЕ
// версии — updatedAt плана и версию настройки оплаты, которую видел редактор (modelUpdatedAt).
// До этого редактор не передавал версию модели: при выбранной модели запрос давал
// 409 billing_conflict — подтверждение оплаты и удаление из интерфейса не работали вовсе.
//
// Сценарии: успешное закрытие из редактора (тело запроса + результат: срез применён,
// диалог закрыт), успешное удаление из редактора (тело + срез применён), 409 без
// оптимистики (ничего не применено, тоста нет, «Откройте план заново»).
//
// Мутации этого прогона (вывод — в отчёт задачи):
// (1) убрать modelUpdatedAt из versions в PlanEditorDialog.run → оба «успешных» теста
//     краснеют: версия настройки не уходит;
// (2) в ветке 409 не звать onConflict (оставить только setConflict) → тест «409» красный:
//     срез не перечитывается.

import { act, createElement } from 'react';
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import {
  installFakeDom, uninstallFakeDom, mount, textNodes, reactProps,
} from '../../../components/chat/__tests__/fakeDom';

const { save, closePeriod, remove, showToast } = vi.hoisted(() => ({
  save: vi.fn(), closePeriod: vi.fn(), remove: vi.fn(), showToast: vi.fn(),
}));

// Клиент планов — под контролем: диалог зовёт его и больше ничего сетевого
vi.mock('../../spend/api', () => ({
  __esModule: true,
  spendApi: { plans: { save, closePeriod, remove } },
}));
// Тост — по вызову, а не по DOM (тот же приём, что planClosePeriodToast.test.ts)
vi.mock('../../../lib/toast', () => ({ __esModule: true, showToast }));

import { PlanEditorDialog } from '../PlanEditorDialog';
import type { PlanForecastDto, PlansResponse } from '../../spend/types';

type Node = ReturnType<typeof mount>['container'];

// План с выбранной моделью оплаты: версия настройки — в строке полного среза (с волны 2).
// Версии плана и настройки РАЗНЫЕ: тело обязано нести обе, а не одну вместо другой
const PLAN_UPDATED_AT = '2026-12-01T00:00:00Z';
const MODEL_VERSION = '2026-11-20T00:00:00Z';
const plan: PlanForecastDto = {
  kind: 'provider', key: 'glm', displayName: 'GLM', hasPlan: true,
  unit: 'money', currency: 'USD', amount: 100, period: 'month',
  nextPaymentDate: '2026-12-15', limit: 500, autoRenew: true,
  remaining: 40, remainingAsOf: '2026-12-01', rateDays: 7, avgDays: 7,
  updatedAt: PLAN_UPDATED_AT,
  model: 'subscription', modelVersion: MODEL_VERSION,
};
const sliceAfter = (plans: PlanForecastDto[]): PlansResponse => ({ analyticsAvailable: true, plans, candidates: [] });

const body = () => (globalThis as { document: { body: Node } }).document.body;

// Кнопка по точному тексту подписи: диалог и его подтверждения — порталы в document.body.
// «Оплачено» не возьмёт «Оплачено — новый период» из футера, «Удалить» — «Удалить план»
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

const visibleText = (): string => textNodes(body()).map(t => t.trim()).filter(Boolean).join(' ');

async function settle(times = 20): Promise<void> {
  for (let i = 0; i < times; i++) await act(async () => { await Promise.resolve(); });
}

// Вызовы колбэков — это «результат» для экрана: что применено, что перечитывается
const applied: PlansResponse[] = [];
let conflictCalls = 0;
let closeCalls = 0;

const roots: { unmount: () => void }[] = [];
function openEditor(): void {
  installFakeDom();
  const { root } = mount(createElement(PlanEditorDialog, {
    open: { scope: 'provider', kind: 'provider', key: 'glm' },
    candidates: [],
    existing: [plan],
    today: new Date(2026, 11, 3),
    onClose: () => { closeCalls++; },
    onApplied: (resp: PlansResponse) => { applied.push(resp); },
    onForbidden: () => {},
    onConflict: () => { conflictCalls++; },
    onReopen: () => {},
  }));
  roots.push(root);
}

beforeAll(() => installFakeDom());
beforeEach(() => {
  save.mockReset(); closePeriod.mockReset(); remove.mockReset(); showToast.mockReset();
  applied.length = 0; conflictCalls = 0; closeCalls = 0;
});
afterEach(() => { for (const r of roots.splice(0)) r.unmount(); });
afterAll(() => uninstallFakeDom());

describe('редактор плана: обе версии в close-period и DELETE (W2-Ф3, вердикт F2 §1)', () => {
  it('закрытие периода: тело несёт обе версии; успех — срез применён, подтверждение закрыто', async () => {
    openEditor();
    await settle();
    expect(visibleText()).toContain('Оплачено — новый период');
    clickByLabel('Оплачено — новый период');
    await settle();
    expect(visibleText()).toContain('Текущий период будет закрыт');

    closePeriod.mockResolvedValue(sliceAfter([{ ...plan, nextPaymentDate: '2027-01-15' }]));
    clickByLabel('Оплачено');
    await settle();

    // Тело — обе версии, обе из строки, которую читал редактор
    expect(closePeriod).toHaveBeenCalledTimes(1);
    expect(closePeriod.mock.calls[0]).toEqual(['provider', 'glm',
      { updatedAt: PLAN_UPDATED_AT, modelUpdatedAt: MODEL_VERSION }]);

    // Результат: обновлённый срез идёт наверх (QuotasTab применит его по счётчику),
    // подтверждение закрыто, диалог закрыт
    expect(applied.length).toBe(1);
    expect(visibleText()).not.toContain('Текущий период будет закрыт');
    expect(closeCalls).toBe(1);
  });

  it('удаление плана: тело несёт обе версии; успех — срез без плана применён', async () => {
    openEditor();
    await settle();
    clickByLabel('Удалить план');
    await settle();
    expect(visibleText()).toContain('История закрытых периодов');

    remove.mockResolvedValue(sliceAfter([]));
    clickByLabel('Удалить');
    await settle();

    expect(remove).toHaveBeenCalledTimes(1);
    expect(remove.mock.calls[0]).toEqual(['provider', 'glm',
      { updatedAt: PLAN_UPDATED_AT, modelUpdatedAt: MODEL_VERSION }]);

    expect(applied.length).toBe(1);
    expect(closeCalls).toBe(1);
  });

  it('409 billing_conflict: без оптимистики — ничего не применено, тоста нет, «Откройте план заново»', async () => {
    openEditor();
    await settle();
    clickByLabel('Оплачено — новый период');
    await settle();

    closePeriod.mockRejectedValue(Object.assign(new Error('conflict'), { status: 409, body: { error: 'billing_conflict' } }));
    clickByLabel('Оплачено');
    await settle();

    // Устаревший контекст не записывается вслепую: срез не применён, успеха нет
    expect(applied.length).toBe(0);
    expect(showToast).not.toHaveBeenCalled();
    expect(closeCalls).toBe(0);
    // Снаружи перечитывают срез (onConflict), внутри — явный путь «Открыть заново»
    expect(conflictCalls).toBe(1);
    expect(visibleText()).toContain('Модель или план изменились. Откройте план заново.');
  });
});
