// W2-Ф3 (вердикт финала a606b2ae, п.1) + Ф4: close-period и DELETE несут ОБЕ версии —
// updatedAt плана и версию настройки оплаты, которую видел экран (modelUpdatedAt).
// С Ф4 «Оплачено — новый период» живёт на КАРТОЧКЕ (QuotasTab.runConfirmedPlan),
// «Удалить план» — в ЕДИНОМ ДИАЛОГЕ настройки (ProviderPaymentDialog). Проверяем оба
// тела и 409 без оптимистики (ничего не применено, тоста нет, подтверждение закрыто).
//
// Мутации этого прогона (вывод — в отчёт задачи):
// (1) убрать modelUpdatedAt из versions в ProviderPaymentDialog.runDelete → тест
//     «удаление» краснеет: версия настройки не уходит (#19);
// (2) убрать modelUpdatedAt из versions в QuotasTab.runConfirmedPlan → тест
//     «закрытие периода с карточки» краснеет: версия настройки не уходит (#19);
// (3) в ветке 409 не закрывать подтверждение (setConfirmDelete/setConfirmChange) →
//     тест «409» краснеет: подтверждение висит открытым (хвост 0f993786).

import { act, createElement } from 'react';
import type { Root } from 'react-dom/client';
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import {
  installFakeDom, uninstallFakeDom, mount, textNodes, reactProps,
} from '../../../components/chat/__tests__/fakeDom';

const { showToast, request } = vi.hoisted(() => ({ showToast: vi.fn(), request: vi.fn() }));

// Тост — по вызову, а не по DOM (тот же приём, что planClosePeriodToast.test.ts)
vi.mock('../../../lib/toast', () => ({ __esModule: true, showToast }));
// Все сетевые запросы (и диалога, и сцены карточки) — через request: клиент планов
// строит адреса из него, мок spendApi стёр бы api.usage у QuotasTab
vi.mock('../../../lib/offline', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../../lib/offline')>();
  return { ...orig, request };
});

import { ProviderPaymentDialog } from '../ProviderPaymentDialog';
import { QuotasTab } from '../QuotasTab';
import { loadModels } from '../../../lib/models';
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

// Каталог (Ф2): glm — CLI-провайдер с балансом; карточки сетки строятся из него,
// и кнопка «Оплачено — новый период» живёт в секции оплаты его карточки
const CATALOG = {
  models: [{ value: 'glm-4.7', displayName: 'GLM 4.7', provider: 'glm' }],
  providers: {
    glm: {
      provider: 'glm', displayName: 'GLM',
      supportsPlanMode: true, supportsCompact: true, supportsMcp: true,
      supportsEffort: true, supportsPermissionModes: true, supportsImages: true,
      supportsAgents: true, hasBalance: true, configured: true,
    },
  },
};
const BALANCE = {
  balance: { available: true, currency: 'USD', totalBalance: '10.00', asOf: new Date().toISOString() },
  snapshots: [],
};

const body = () => (globalThis as { document: { body: Node } }).document.body;

// Кнопка по точному тексту подписи: диалог и его подтверждения — порталы в document.body.
// «Удалить» не возьмёт «Удалить план» (точное совпадение)
function clickByLabel(label: string, root: Node = body()): void {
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
  walk(root);
  if (!btn) throw new Error(`кнопка «${label}» не найдена`);
  const props = reactProps(btn) as { onClick?: (e: unknown) => void };
  act(() => { props.onClick!(undefined); });
}

const visibleText = (): string => textNodes(body()).map(t => t.trim()).filter(Boolean).join(' ');

async function settle(times = 20): Promise<void> {
  for (let i = 0; i < times; i++) await act(async () => { await Promise.resolve(); });
}

// Тело запроса по методу (DELETE/close-period несут версии в JSON.body)
const putBody = (method: string): Record<string, unknown> => {
  const call = request.mock.calls.find(([, o]) => (o as { method?: string })?.method === method);
  return JSON.parse((call?.[1] as { body: string }).body);
};

type Gate = { p: Promise<unknown>; resolve: (v: unknown) => void; reject: (e: unknown) => void };
function gate(): Gate {
  let resolve!: (v: unknown) => void;
  let reject!: (e: unknown) => void;
  const p = new Promise<unknown>((res, rej) => { resolve = res; reject = rej; });
  return { p, resolve, reject };
}

let plansGates: Gate[] = [];
let billingGates: Gate[] = [];
let closeGates: Gate[] = [];
let deleteGates: Gate[] = [];

const ME = { userId: 'u1', username: 'an', role: 'admin' };
const billingRow = { key: 'glm', displayName: 'GLM', connected: true, model: 'subscription', updatedAt: MODEL_VERSION, suggestion: null };

function routeScene() {
  request.mockImplementation((url: string, opts?: { method?: string }) => {
    if (url === '/auth/me') return Promise.resolve(ME);
    if (url === '/models') return Promise.resolve(CATALOG);
    if (url === '/usage') return Promise.resolve({ subscriptions: {} });
    if (url === '/providers/glm/usage') return Promise.resolve(BALANCE);
    if (url === '/usage/plans' && !opts?.method) { const g = gate(); plansGates.push(g); return g.p; }
    if (url === '/usage/plans?scope=reminder') return Promise.reject(new Error('offline'));
    if (url === '/usage/provider-billing' && !opts?.method) { const g = gate(); billingGates.push(g); return g.p; }
    if (url === '/usage/plans/provider/glm/close-period') { const g = gate(); closeGates.push(g); return g.p; }
    if (url === '/usage/plans/provider/glm' && opts?.method === 'DELETE') { const g = gate(); deleteGates.push(g); return g.p; }
    return Promise.reject(new Error('offline'));
  });
}

const { lsStore } = vi.hoisted(() => {
  const lsStore = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => lsStore.get(k) ?? null,
    setItem: (k: string, v: string) => { lsStore.set(k, String(v)); },
    removeItem: (k: string) => { lsStore.delete(k); },
  } as Storage);
  return { lsStore };
});

const roots: { unmount: () => void }[] = [];
const sceneRoots: Root[] = [];

// Диалог монтируется напрямую: удаление плана — его действие
function openDialog(onApplied: (resp: PlansResponse) => void, onClose: () => void): void {
  installFakeDom();
  const { root } = mount(createElement(ProviderPaymentDialog, {
    open: { kind: 'provider', key: 'glm' },
    slice: { providers: [billingRow] },
    candidates: [],
    plans: [plan],
    today: new Date(2026, 11, 3),
    onClose,
    onAppliedPlans: onApplied,
    onAppliedBilling: () => {},
    onForbidden: () => {},
    onReload: () => {},
  }));
  roots.push(root);
}

async function renderCard(): Promise<Node> {
  installFakeDom();
  (globalThis as { window: { innerWidth?: number } }).window.innerWidth = 1280;
  await act(async () => { await loadModels(); });
  const { root, container } = mount(createElement(QuotasTab, { onClose: () => {} }));
  sceneRoots.push(root);
  return container;
}

beforeAll(() => installFakeDom());
beforeEach(() => {
  showToast.mockReset(); request.mockReset();
  plansGates = []; billingGates = []; closeGates = []; deleteGates = [];
  lsStore.clear();
  lsStore.set('spend-cards-mode', 'full');
});
afterEach(() => {
  for (const r of roots.splice(0)) r.unmount();
  for (const r of sceneRoots.splice(0)) void r.unmount();
});
afterAll(() => uninstallFakeDom());

describe('диалог настройки: удаление плана с обеими версиями (W2-Ф3, Ф4)', () => {
  it('удаление: тело несёт обе версии; успех — срез без плана применён', async () => {
    routeScene();
    const applied: PlansResponse[] = [];
    let closed = 0;
    openDialog((resp) => { applied.push(resp); }, () => { closed++; });
    await settle();
    clickByLabel('Удалить план');
    await settle();
    expect(visibleText()).toContain('История закрытых периодов');

    clickByLabel('Удалить');
    await settle();
    expect(deleteGates.length, 'DELETE не ушёл').toBe(1);
    deleteGates[0].resolve(sliceAfter([]));
    await settle();
    expect(putBody('DELETE')).toEqual({ updatedAt: PLAN_UPDATED_AT, modelUpdatedAt: MODEL_VERSION });
    expect(applied.length).toBe(1);
    expect(closed).toBe(1);
  });

  it('409 при удалении: ничего не применено, подтверждение закрыто, тоста нет', async () => {
    routeScene();
    const applied: PlansResponse[] = [];
    let closed = 0;
    openDialog((resp) => { applied.push(resp); }, () => { closed++; });
    await settle();
    clickByLabel('Удалить план');
    await settle();

    clickByLabel('Удалить');
    await settle();
    deleteGates[0].reject(Object.assign(new Error('conflict'), { status: 409, body: { error: 'billing_conflict' } }));
    await settle();

    expect(applied.length).toBe(0);
    expect(showToast).not.toHaveBeenCalled();
    expect(closed).toBe(0);
    // Подтверждение не висит открытым (хвост 0f993786): на экране Notice конфликта
    expect(visibleText()).not.toContain('История закрытых периодов');
    expect(visibleText()).toContain('Мы ничего не записали');
  });
});

describe('карточка: close-period с обеими версиями (Ф4: «Оплачено» осталось на карточке)', () => {
  it('закрытие периода: тело несёт обе версии; успех — срез применён, тост есть', async () => {
    routeScene();
    const c = await renderCard();
    await settle();
    plansGates[0].resolve(sliceAfter([plan]));
    billingGates[0].resolve({ providers: [billingRow] });
    await settle();

    // Кнопка карточки — в контейнере (не портал)
    clickByLabel('Оплачено — новый период', c);
    await settle();
    expect(visibleText()).toContain('Оплачено — начать новый период?');

    clickByLabel('Начать новый период');
    await settle();
    expect(closeGates.length, 'close-period не ушёл').toBe(1);
    closeGates[0].resolve(sliceAfter([{ ...plan, nextPaymentDate: '2027-01-15' }]));
    await settle();
    expect(putBody('POST')).toEqual({ updatedAt: PLAN_UPDATED_AT, modelUpdatedAt: MODEL_VERSION });
    // Тост — как в полосе: дата авторитетная из ответа
    expect(showToast).toHaveBeenCalledTimes(1);
    expect((showToast.mock.calls[0] as [string, string])[0]).toBe('Оплата отмечена');
  });

  it('409 с карточки: срез не применён, автоповтора нет, подтверждение закрыто', async () => {
    routeScene();
    const c = await renderCard();
    await settle();
    plansGates[0].resolve(sliceAfter([plan]));
    billingGates[0].resolve({ providers: [billingRow] });
    await settle();

    clickByLabel('Оплачено — новый период', c);
    await settle();
    clickByLabel('Начать новый период');
    await settle();
    closeGates[0].reject(Object.assign(new Error('conflict'), { status: 409, body: { error: 'billing_conflict' } }));
    await settle();

    // Ровно одна попытка, повторного запроса нет; подтверждение закрыто
    expect(closeGates.length).toBe(1);
    expect(visibleText()).not.toContain('Начать новый период?');
    // Тост 409 — человеческий текст, машинный код наружу не выпускается
    expect(showToast).toHaveBeenCalledTimes(1);
    const [title] = showToast.mock.calls[0] as [string, string];
    expect(title).toBe('Модель или план изменились');
  });
});