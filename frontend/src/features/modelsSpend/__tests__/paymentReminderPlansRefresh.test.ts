// К4-rework2 (дефект 58061fc1, вердикт QA 41a8e24e): после успешной мутации плана в разделе
// полоса-напоминание перечитывается внеочередно и скрывается, если повода больше нет.
// Раньше она обновлялась только своим подтверждением, интервалом 15 минут или
// visibilitychange — после save/close/delete в «Расходе» висело старое «Оплата завтра».
//
// С Ф2 вход в план — из карточки провайдера («Изменить план»), общего входа в заголовке
// полосы больше нет. Сценарий — реальный путь раздела: QuotasTab + настоящая полоса в одном
// дереве (тот же канал, что на экране): первая load → полоса «Оплата завтра» → карточка
// «Изменить план» → успешный onAppliedPlans диалога (путь save/close/delete,
// QuotasTab.applyPlans) → повторный запрос scope=reminder → пустой due → полосы нет.
//
// Мутации этого прогона (вывод — в отчёт задачи):
// (1) снять notifyPlansMutated() в QuotasTab.applyPlans (QuotasTab.tsx)
//     → краснеет: запрос один, полоса остаётся на старом «Оплата завтра»;
// (2) снять подписку PLANS_MUTATED_EVENT в usePaymentReminder (usePaymentReminder.ts)
//     → краснеет: то же — сигнал есть, слушателя нет.

import { act, createElement } from 'react';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  findNodeByAttr, installFakeDom, mount, reactProps, textNodes, uninstallFakeDom,
} from '../../../components/chat/__tests__/fakeDom';

const { request, dialogHolder } = vi.hoisted(() => ({
  request: vi.fn(),
  dialogHolder: { props: null as null | Record<string, unknown> },
}));

// Окружение node не несёт localStorage (хук полосы читает/пишет кэш напрямую)
const { lsStore } = vi.hoisted(() => {
  const lsStore = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => lsStore.get(k) ?? null,
    setItem: (k: string, v: string) => { lsStore.set(k, String(v)); },
    removeItem: (k: string) => { lsStore.delete(k); },
  } as Storage);
  return { lsStore };
});

vi.mock('../../../lib/offline', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../../lib/offline')>();
  return { ...orig, request };
});
// Диалог — заглушка, держащая props: проверяется сигнал после успешного onAppliedPlans,
// не редактор плана (тот же приём, что quotasPlansRace.test.ts)
vi.mock('../ProviderPaymentDialog', () => ({
  __esModule: true,
  ProviderPaymentDialog: (props: Record<string, unknown>) => { dialogHolder.props = props; return null; },
}));

import { QuotasTab } from '../QuotasTab';
import { PaymentReminderBar } from '../PaymentReminderBar';
import { loadModels } from '../../../lib/models';
import type { PlanForecastDto, PlansResponse, ReminderDue, ReminderResponse } from '../../spend/types';

type Node = ReturnType<typeof mount>['container'];

const ME = { userId: 'u1', username: 'an', role: 'admin' };
const REMINDER_URL = '/usage/plans?scope=reminder';
const AS_OF = '2026-12-03T12:00:00Z';

// Каталог (Ф2): deepseek — CLI-провайдер с балансом; карточка сетки строится из него,
// и вход в план («Изменить план») живёт в её секции оплаты
const CATALOG = {
  models: [{ value: 'deepseek-chat', displayName: 'DeepSeek Chat', provider: 'deepseek' }],
  providers: {
    deepseek: {
      provider: 'deepseek', displayName: 'DeepSeek',
      supportsPlanMode: true, supportsCompact: true, supportsMcp: true,
      supportsEffort: true, supportsPermissionModes: true, supportsImages: true,
      supportsAgents: true, hasBalance: true, configured: true,
    },
  },
};
// Баланс денежного провайдера (не квота: currency ≠ '%', окон нет) — карточка с кошельком
const BALANCE = {
  balance: { available: true, currency: 'USD', totalBalance: '100.00', asOf: new Date().toISOString() },
  snapshots: [],
};

const planOf = (): PlanForecastDto => ({
  kind: 'provider', key: 'deepseek', displayName: 'DeepSeek', hasPlan: true,
  unit: 'money', currency: 'USD', amount: 100, period: 'month',
  nextPaymentDate: '2026-12-15', limit: 100, autoRenew: true,
  remaining: 40, remainingAsOf: '2026-11-20', rateDays: 7, avgDays: 7,
});
const sliceOf = (): PlansResponse => ({ analyticsAvailable: true, plans: [planOf()], candidates: [] });

const dueTomorrow: ReminderDue = {
  kind: 'provider', key: 'deepseek', displayName: 'DeepSeek',
  nextPaymentDate: '2026-12-04', period: 'month', autoRenew: true,
  amount: 100, currency: 'USD', daysUntil: 1,
};
const reminderResp = (due: ReminderDue[]): ReminderResponse => ({
  asOf: AS_OF, today: '2026-12-03', due, totalDue: due.length, hasMore: false,
});

type Gate = { p: Promise<unknown>; resolve: (v: unknown) => void };
function gate(): Gate {
  let resolve!: (v: unknown) => void;
  const p = new Promise<unknown>((res) => { resolve = res; });
  return { p, resolve };
}

let reminderGates: Gate[] = [];
const reminderCalls = () => request.mock.calls.filter(([u]) => u === REMINDER_URL).length;

beforeEach(() => {
  dialogHolder.props = null;
  reminderGates = [];
  lsStore.clear();
  request.mockReset();
  request.mockImplementation((url: string) => {
    if (url === '/auth/me') return Promise.resolve(ME);
    if (url === '/models') return Promise.resolve(CATALOG);
    if (url === '/usage') return Promise.resolve({ subscriptions: {} });
    if (url === '/providers/deepseek/usage') return Promise.resolve(BALANCE);
    if (url === '/usage/plans') return Promise.resolve(sliceOf());
    if (url === REMINDER_URL) {
      const g = gate();
      reminderGates.push(g);
      return g.p;
    }
    // Настройка оплаты: модель выбрана — карточка показывает вход «Изменить план» (Ф2)
    if (url === BILLING_URL) return Promise.resolve(billingSlice([billingRow()]));
    // Всё остальное (spend, settings, claude-cli) — отказ: consumers' catch'и
    // штатные и на профиле проверки (полоса планов и полоса напоминания от них не зависят)
    return Promise.reject(new Error('offline'));
  });
});

const roots: Root[] = [];
async function renderScene(): Promise<Node> {
  installFakeDom();
  // Сцена проверяет ПОЛНУЮ карточку (кнопки периода, секция оплаты): режим ленты по
  // умолчанию compact (Ф3) — сеем full до монтирования
  lsStore.set('spend-cards-mode', 'full');
  // Десктопная ветка полосы (не мобильная): полная ширина окна — как в paymentReminderRoleGate.test.ts
  (globalThis as { window: { innerWidth?: number } }).window.innerWidth = 1280;
  // Каталог — до монтирования: QuotasTab считает cliProviderKeys() один раз (useMemo [])
  await act(async () => { await loadModels(); });
  const { root, container } = mount(
    createElement('div', null,
      createElement(QuotasTab, { onClose: () => {} }),
      createElement(PaymentReminderBar),
    ),
  );
  roots.push(root);
  return container;
}

async function settle(times = 20): Promise<void> {
  for (let i = 0; i < times; i++) await act(async () => { await Promise.resolve(); });
}

// Modal (диалог настройки) рендерится порталом в document.body — поиск ведётся и в
// контейнере, и в body: содержимое полосы — в контейнере, содержимое диалога — в body
const bodyNode = (): Node => (globalThis as unknown as { document: { body: Node } }).document.body;

const joined = (c: Node): string => [...textNodes(c), ...textNodes(bodyNode())].map(t => t.trim()).filter(Boolean).join(' ');

// Кнопка по её тексту: текст → ближайший BUTTON-предок → его onClick из reactProps
// (тот же хелпер, что в quotasPlansRace.test.ts)
function clickByText(c: Node, text: string): void {
  let btn: Node | null = null;
  const walk = (x: Node) => {
    if (btn) return;
    if (x.nodeType === 3 && x.nodeValue?.trim() === text) {
      for (let n: Node | null = x.parentElement; n; n = n.parentElement) {
        if (n.nodeName === 'BUTTON') { btn = n; break; }
      }
      return;
    }
    for (const ch of x.childNodes) walk(ch);
  };
  // сначала диалог (портал в body), потом фон: «Повторить» диалога не должно
  // схлопываться с одноимённой кнопкой баннера ошибки
  walk(bodyNode());
  if (!btn) walk(c);
  const p = reactProps(btn!) as { onClick?: (e: unknown) => void };
  act(() => { p.onClick!(undefined); });
}

const barNode = (c: Node) => findNodeByAttr(c, 'data-testid', 'payment-reminder');
const dialog = () => dialogHolder.props as {
  onAppliedPlans: (resp: PlansResponse) => void;
  onAppliedBilling: (slice: { providers: unknown[] }) => void;
  onReload: () => void;
};

afterEach(() => {
  for (const root of roots.splice(0)) void root.unmount();
  uninstallFakeDom();
});

// W2-К1, с3: подтверждение модели оплаты («по подписке» → «по расходу») — та же
// обязательность перечитывания, что у мутации плана: после успеха обновляются и срез
// планов, и глобальная полоса, без перезагрузки страницы; датированная строка уходит
// (сервер при режиме расхода её не даёт). 409 — данные не меняются оптимистически:
// ни нового среза, ни новой полосы, пока админ явно не перечитал.
const BILLING_URL = '/usage/provider-billing';

const billingRow = (over: Record<string, unknown> = {}) => ({
  key: 'deepseek', displayName: 'DeepSeek', connected: true,
  model: 'subscription', updatedAt: '2026-12-01T09:00:00Z', suggestion: null,
  ...over,
});
const billingSlice = (providers: unknown[]) => ({ providers });

// gate() исходного файла держит только resolve; PUT-ответам нужен и reject
type Gate2 = { p: Promise<unknown>; resolve: (v: unknown) => void; reject: (e: unknown) => void };
function gate2(): Gate2 {
  let resolve!: (v: unknown) => void;
  let reject!: (v: unknown) => void;
  const p = new Promise<unknown>((res, rej) => { resolve = res; reject = rej; });
  return { p, resolve, reject };
}
let billingGates: Gate2[] = [];
let putBillingGates: Gate2[] = [];


// Вход в единый диалог настройки для настроенного провайдера (Ф4): карточка
// «Изменить план» → диалог настройки (заглушка держит props). Сам поток записи
// (PUT настройки → PUT плана, 409) проверяет providerBilling.test.ts; здесь —
// реакция QuotasTab на результаты диалога: перечитывание среза планов и полосы.
async function openPaymentDialog(c: Node): Promise<void> {
  clickByText(c, 'Изменить план');
  await settle();
  expect(dialogHolder.props, 'диалог настройки не открылся').toBeTruthy();
}

describe('W2-К1 с3: подтверждение модели оплаты перечитывает срез и полосу', () => {
  beforeEach(() => {
    billingGates = [];
    putBillingGates = [];
    request.mockImplementation((url: string, opts?: { method?: string }) => {
      if (url === '/auth/me') return Promise.resolve(ME);
      if (url === '/models') return Promise.resolve(CATALOG);
      if (url === '/usage') return Promise.resolve({ subscriptions: {} });
      if (url === '/providers/deepseek/usage') return Promise.resolve(BALANCE);
      if (url === '/usage/plans') return Promise.resolve(sliceOf());
      if (url === REMINDER_URL) { const g = gate(); reminderGates.push(g); return g.p; }
      if (url === BILLING_URL) { const g = gate2(); billingGates.push(g); return g.p; }
      if ((opts as { method?: string })?.method === 'PUT' && typeof url === 'string' && url.startsWith(BILLING_URL)) {
        const g = gate2(); putBillingGates.push(g); return g.p;
      }
      return Promise.reject(new Error('offline'));
    });
  });

  it('успешная смена модели → новый запрос среза планов и напоминаний; датированная строка уходит', async () => {
    const c = await renderScene();
    await settle();
    billingGates[0].resolve(billingSlice([billingRow()]));
    await settle();
    expect(reminderCalls()).toBe(1);
    reminderGates[0].resolve(reminderResp([dueTomorrow]));
    await settle();
    expect(barNode(c), 'полосы нет до смены модели').not.toBeNull();
    expect(joined(c)).toContain('Оплата завтра');
    const plansCallsBefore = request.mock.calls.filter(([u]) => u === '/usage/plans').length;

    // Диалог (заглушка) сообщает QuotasTab результат успешной смены модели —
    // onAppliedBilling: свежий срез настройки целиком
    await openPaymentDialog(c);
    dialog().onAppliedBilling(billingSlice([billingRow({ model: 'usage', updatedAt: '2026-12-03T12:00:00Z' })]));
    await settle();

    // Без перезагрузки страницы: срез планов и полоса перечитаны сами
    expect(request.mock.calls.filter(([u]) => u === '/usage/plans').length, 'срез планов не перечитан').toBe(plansCallsBefore + 1);
    expect(reminderCalls(), 'полоса не перечитана после смены модели').toBe(2);
    // Сервер при режиме расхода датированной строки не даёт
    reminderGates[1].resolve(reminderResp([]));
    await settle();
    expect(barNode(c), 'датированная строка осталась при режиме расхода').toBeNull();
    expect(joined(c)).not.toContain('Оплата завтра');
  });

  it('409: данные не меняются оптимистически — перечитывание только по явной «Перечитать» (onReload)', async () => {
    const c = await renderScene();
    await settle();
    billingGates[0].resolve(billingSlice([billingRow()]));
    await settle();
    reminderGates[0].resolve(reminderResp([dueTomorrow]));
    await settle();
    expect(joined(c)).toContain('Оплата завтра');
    const plansCallsBefore = request.mock.calls.filter(([u]) => u === '/usage/plans').length;
    const billingCallsBefore = request.mock.calls.filter(([u]) => u === BILLING_URL).length;

    // Конфликт диалог обрабатывает сам (Notice + «Перечитать», providerBilling.test.ts c3):
    // QuotasTab не перечитывает ничего, пока админ явно не нажал «Перечитать» (onReload)
    await openPaymentDialog(c);
    await settle();
    expect(request.mock.calls.filter(([u]) => u === '/usage/plans').length, 'открытие диалога перечитало срез').toBe(plansCallsBefore);
    expect(reminderCalls(), 'открытие диалога перечитало полосу').toBe(1);

    dialog().onReload();
    await settle();
    // Явное перечитывание поднимает оба среза; полоса-напоминание молчит (мутации не было)
    expect(request.mock.calls.filter(([u]) => u === '/usage/plans').length, 'onReload не перечитал срез планов').toBe(plansCallsBefore + 1);
    expect(request.mock.calls.filter(([u]) => u === BILLING_URL).length, 'onReload не перечитал срез настройки').toBe(billingCallsBefore + 1);
    expect(reminderCalls(), 'onReload поднял перечитывание полосы без мутации').toBe(1);
    expect(barNode(c), 'полоса пропала без мутации').not.toBeNull();
    expect(joined(c)).toContain('Оплата завтра');
  });
});

describe('К4-rework2: полоса перечитывается после мутации плана в разделе', () => {
  it('успешный onApplied → повторный scope=reminder → пустой due → полосы нет', async () => {
    const c = await renderScene();
    await settle();
    // Карточка провайдера с планом: секция оплаты даёт вход «Изменить план» (Ф2)

    // Фаза «до»: полоса на первом ответе — «Оплата завтра» (пара non-vacuous:
    // без этой фазы «полосы нет» после мутации проходила бы и при пустом экране)
    expect(reminderCalls()).toBe(1);
    reminderGates[0].resolve(reminderResp([dueTomorrow]));
    await settle();
    expect(barNode(c), 'полоса не показана до мутации').not.toBeNull();
    expect(joined(c)).toContain('Оплата завтра');

    // Путь карточки (Ф2): «Изменить план» → успешный mutating-ответ (save/close/delete —
    // все идут через onApplied → QuotasTab.applyPlans)
    clickByText(c, 'Изменить план');
    await settle();
    expect(dialogHolder.props, 'диалог не открылся').toBeTruthy();
    dialog().onAppliedPlans(sliceOf());
    await settle();

    // Внеочередной перечит — не ждём ни 15-минутного интервала, ни visibilitychange
    expect(reminderCalls(), 'полоса не перечиталась после мутации').toBe(2);
    // Сервер после оплаты/правки: видимых поводов нет
    reminderGates[1].resolve(reminderResp([]));
    await settle();
    expect(barNode(c), 'полоса осталась при пустом due').toBeNull();
    expect(joined(c)).not.toContain('Оплата завтра');
  });
});
