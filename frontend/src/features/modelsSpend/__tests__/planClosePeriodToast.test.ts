// К2-rework3 (дефект 05bf1231, вердикт QA 41a8e24e) + Ф4: «Оплачено — новый период»
// не должен отрабатывать молча — тост тот же, что у полосы подтверждения:
// «Оплата отмечена. Следующая — <дата из ответа close-period>» (макет spend-payment-reminder.md §5).
// С Ф4 кнопка живёт на КАРТОЧКЕ (QuotasTab.runConfirmedPlan), путь реальный:
// карточка → подтверждение → close-period отвечен → showToast с серверной датой.
//
// Мутации этого прогона (вывод — в отчёт задачи):
// (1) убрать showToast в QuotasTab.runConfirmedPlan → «тост после успешного close» красный;
// (2) взять дату из поля формы вместо ответа сервера → «дата — авторитетная из ответа»
//     красный: в фикстуре серверная дата (2027-02-04) отличается и от поля формы
//     (2026-12-15), и от клиентского сдвига на период (2027-01-15).

import { act, createElement } from 'react';
import type { Root } from 'react-dom/client';
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import {
  installFakeDom, uninstallFakeDom, mount, textNodes, reactProps,
} from '../../../components/chat/__tests__/fakeDom';

const { showToast, request } = vi.hoisted(() => ({ showToast: vi.fn(), request: vi.fn() }));

// Тост — по вызову, а не по DOM: NotificationToasts слушает событие window, его здесь нет
vi.mock('../../../lib/toast', () => ({ __esModule: true, showToast }));
// Все сетевые запросы сцены — через request (мок spendApi стёр бы api.usage у QuotasTab)
vi.mock('../../../lib/offline', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../../lib/offline')>();
  return { ...orig, request };
});

import { QuotasTab } from '../QuotasTab';
import { loadModels } from '../../../lib/models';
import type { PlanForecastDto, PlansResponse } from '../../spend/types';

type Node = ReturnType<typeof mount>['container'];

// Каталог (Ф2): glm — CLI-провайдер с балансом; карточка сетки строится из него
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

// План с датой 15 декабря: сервер после close-period отдаёт 4 февраля — она НЕ совпадает
// ни с полем формы, ни с клиентским сдвигом на месяц (15 января): тост обязан взять серверную
const plan: PlanForecastDto = {
  kind: 'provider', key: 'glm', displayName: 'GLM', hasPlan: true,
  unit: 'money', currency: 'USD', amount: 100, period: 'month',
  nextPaymentDate: '2026-12-15', limit: 500, autoRenew: true,
  remaining: 40, remainingAsOf: '2026-12-01', rateDays: 7, avgDays: 7,
  updatedAt: '2026-12-01T00:00:00Z',
  model: 'subscription', modelVersion: '2026-11-20T00:00:00Z',
};
const billingRow = { key: 'glm', displayName: 'GLM', connected: true, model: 'subscription', updatedAt: '2026-11-20T00:00:00Z', suggestion: null };
const sliceAfterClose = (nextPaymentDate: string | null): PlansResponse => ({
  analyticsAvailable: true, plans: [{ ...plan, nextPaymentDate }], candidates: [],
});

const body = () => (globalThis as { document: { body: Node } }).document.body;

// Кнопка по точному тексту подписи: диалог подтверждения — портал в document.body,
// кнопка карточки — в контейнере. Точное совпадение нужно, чтобы «Начать новый период»
// не взяло ничего лишнего.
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

const ME = { userId: 'u1', username: 'an', role: 'admin' };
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

const roots: Root[] = [];
async function renderCard(): Promise<Node> {
  installFakeDom();
  (globalThis as { window: { innerWidth?: number } }).window.innerWidth = 1280;
  await act(async () => { await loadModels(); });
  const { root, container } = mount(createElement(QuotasTab, { onClose: () => {} }));
  roots.push(root);
  return container;
}

// До тоста: карточка с планом → «Оплачено — новый период» → подтверждение → ответ отдан
async function confirmClose(answer: PlansResponse): Promise<Node> {
  routeScene();
  const c = await renderCard();
  await settle();
  plansGates[0].resolve({ analyticsAvailable: true, plans: [plan], candidates: [] });
  billingGates[0].resolve({ providers: [billingRow] });
  await settle();
  clickByLabel('Оплачено — новый период', c);
  await settle();
  expect(visibleText()).toContain('Оплачено — начать новый период?');
  clickByLabel('Начать новый период');
  await settle();
  closeGates[0].resolve(answer);
  await settle();
  return c;
}

beforeAll(() => installFakeDom());
beforeEach(() => {
  showToast.mockReset(); request.mockReset();
  plansGates = []; billingGates = []; closeGates = [];
  lsStore.clear();
  lsStore.set('spend-cards-mode', 'full');
});
afterEach(() => { for (const r of roots.splice(0)) void r.unmount(); });
afterAll(() => uninstallFakeDom());

describe('карточка: тост после «Оплачено — новый период» (дефект 05bf1231, Ф4)', () => {
  it('успешный close-period пишет тост «Оплата отмечена» — тот же текст, что у полосы', async () => {
    await confirmClose(sliceAfterClose('2027-02-04'));

    expect(closeGates.length).toBe(1);
    expect(showToast).toHaveBeenCalledTimes(1);
    const [title, text, kind] = showToast.mock.calls[0] as [string, string, string];
    expect(title).toBe('Оплата отмечена');
    expect(text).toBe('Следующая — 4 февраля 2027.');
    expect(kind).toBe('success');
  });

  it('дата — из ответа close-period, не из поля формы и не из клиентского сдвига', async () => {
    await confirmClose(sliceAfterClose('2027-02-04'));
    const [, text] = showToast.mock.calls[0] as [string, string];
    expect(text).not.toContain('15 декабря'); // поле формы как было
    expect(text).not.toContain('15 января'); // клиентский nextPeriodDate
  });

  it('плана в ответе нет — тост без выдуманной даты (тот же исход, что в полосе)', async () => {
    await confirmClose({ analyticsAvailable: true, plans: [], candidates: [] });
    expect(showToast).toHaveBeenCalledTimes(1);
    const [title, text] = showToast.mock.calls[0] as [string, string];
    expect(title).toBe('Оплата отмечена');
    expect(text).toBe('Следующая дата — в планах провайдеров.');
  });

  it('ошибка close-period — успеха нет: экран не выдаёт «Оплата отмечена», а называет причину', async () => {
    routeScene();
    const c = await renderCard();
    await settle();
    plansGates[0].resolve({ analyticsAvailable: true, plans: [plan], candidates: [] });
    billingGates[0].resolve({ providers: [billingRow] });
    await settle();
    clickByLabel('Оплачено — новый период', c);
    await settle();
    clickByLabel('Начать новый период');
    await settle();
    closeGates[0].reject(Object.assign(new Error('plan_not_found'), { status: 404, body: { error: 'plan_not_found' } }));
    await settle();
    // Успеха нет; тост — ошибка с человеческим текстом маппера (§4), не машинный код
    const calls = showToast.mock.calls as [string, string, string][];
    expect(calls.some(c => c[0] === 'Оплата отмечена')).toBe(false);
    expect(calls.length).toBe(1);
    expect(calls[0][2]).toBe('error');
    expect(calls[0][1]).toContain('план уже удалён или недоступен');
    expect(calls[0][1]).not.toContain('plan_not_found');
  });
});