// Ф4: единый диалог настройки оплаты (ProviderPaymentDialog) — критерии c1–c5 карточки
// + вход у НАСТРОЕННОГО провайдера (решение Андрея: настройка идёт из карточки,
// «Изменить условия»/«Изменить план» — точка открытия диалога; смена сохранённой
// модели через UI достижима). С Ф2 полос и шага «Предложенные модели» нет.
//
// Что проверяется живым сценарием QuotasTab + настоящего диалога:
// 1. без роли админские запросы (/usage/plans, /usage/provider-billing) не уходят вовсе;
// 2. открытие диалога из карточки и «Отмена» дают ровно ноль PUT;
// 3. c1: без выбранного режима «Далее» disabled; выбор режима не делает ни одного
//    запроса; смена сохранённого режима даёт Notice «Что изменится» и подтверждение
//    «Сменить модель оплаты?»;
// 4. c2: при смене режима providerBilling.set раньше plans.save, modelUpdatedAt =
//    updatedAt из ответа настройки (порядок вызовов и тело);
// 5. c3: 409 billing_conflict — ни одной успешной записи, Notice + «Перечитать»,
//    ровно один запрос, подтверждение закрыто (0f993786), автоповтора нет;
// 6. c4: кнопок/пометок «Предложенные модели» нет; единицы шага 2 — из allowedUnits
//    ответа (сервер вернул ['requests'] → список из одного «запросы») (#9);
// 7. LateBillingResponse_AfterLogout_Ignored — два ответа в обратном порядке и выход
//    во время запроса: ни админских данных на экран, ни возврата данных в кэш.
//
// Мутации этого прогона (вывод — в отчёт задачи):
// (1) снять гейт shouldLoadPlans в подписке loadBilling (QuotasTab.tsx) →
//     «без роли нет админских запросов» красный: /usage/provider-billing уходит не-админу;
// (2) в ProviderPaymentDialog.runSave поменять порядок PUT (план раньше настройки) →
//     «порядок записи» красный: modelUpdatedAt плана ушёл бы из старого среза;
// (3) взять modelUpdatedAt из старого среза (editing.modelVersion вместо ответа) →
//     «порядок и версии» красный: версия настройки не из ответа;
// (4) не закрывать подтверждение в ветке 409 (setConfirmChange) → «409» красный:
//     подтверждение висит открытым (хвост 0f993786);
// (5) не поднимать adminSessionEpoch в onLogoutReset (QuotasTab.tsx) →
//     LateBillingResponse…AfterLogout красный: поздний ответ завершённой сессии
//     применился бы к живой вкладке.

import { act, createElement } from 'react';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  findNodeByAttr, installFakeDom, mount, reactProps, textNodes, uninstallFakeDom,
} from '../../../components/chat/__tests__/fakeDom';

const { request } = vi.hoisted(() => ({ request: vi.fn() }));

// Окружение node не несёт localStorage (кэш полосы-напоминания — часть проверки с4)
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

import { QuotasTab } from '../QuotasTab';
import { PaymentReminderBar } from '../PaymentReminderBar';
import { loadModels } from '../../../lib/models';
import { runLogoutResets } from '../../../lib/logoutReset';
import type {
  PlanForecastDto, PlansResponse, ProviderBillingRowDto, ProviderBillingSliceDto, ReminderDue, ReminderResponse,
} from '../../spend/types';

type Node = ReturnType<typeof mount>['container'];

const ADMIN = { userId: 'u1', username: 'an', role: 'admin' };
const PLANS_URL = '/usage/plans';
const REMINDER_URL = '/usage/plans?scope=reminder';
const BILLING_URL = '/usage/provider-billing';
const BILLING_PUT = '/usage/provider-billing/glm';
const PLANS_PUT = '/usage/plans/provider/glm';
// Ключи аккаунта: %23 — это «#» в пути (encodeURIComponent)
const BILLING_PUT_2 = '/usage/provider-billing/glm%232';
const PLANS_PUT_2 = '/usage/plans/provider/glm%232';

// Каталог (Ф2): glm и deepseek — CLI-провайдеры с балансом, карточки сетки строятся
// из него; без каталога карточки нет и входа в настройку тоже
const CATALOG = {
  models: [
    { value: 'glm-4.7', displayName: 'GLM 4.7', provider: 'glm' },
    { value: 'deepseek-chat', displayName: 'DeepSeek Chat', provider: 'deepseek' },
  ],
  providers: {
    glm: {
      provider: 'glm', displayName: 'GLM',
      supportsPlanMode: true, supportsCompact: true, supportsMcp: true,
      supportsEffort: true, supportsPermissionModes: true, supportsImages: true,
      supportsAgents: true, hasBalance: true, configured: true,
    },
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
  balance: { available: true, currency: 'USD', totalBalance: '10.00', asOf: new Date().toISOString() },
  snapshots: [],
};
// Второй аккаунт — свой кошелёк: диалог glm#2 обязан взять именно его, не баланс glm
const BALANCE_2 = {
  balance: { available: true, currency: 'USD', totalBalance: '77.00', asOf: new Date().toISOString() },
  snapshots: [],
};

// Каталог эпика 0aa4777c: два аккаунта одного провайдера — сетка строится по аккаунтам
// (balanceAccountKeys), карточки ключуются ключами glm и glm#2
const CATALOG_TWO = {
  models: CATALOG.models,
  providers: {
    ...CATALOG.providers,
    glm: {
      ...CATALOG.providers.glm,
      accounts: [{ key: 'glm', label: 'GLM' }, { key: 'glm#2', label: 'GLM · 2' }],
    },
  },
};

const row = (over: Partial<ProviderBillingRowDto> = {}): ProviderBillingRowDto => ({
  key: 'glm', displayName: 'GLM', connected: true, model: null, updatedAt: null, suggestion: null,
  ...over,
});
const sliceOf = (providers: ProviderBillingRowDto[]): ProviderBillingSliceDto => ({ providers });

const planOf = (over: Partial<PlanForecastDto> = {}): PlanForecastDto => ({
  kind: 'provider', key: 'glm', displayName: 'GLM', hasPlan: true,
  unit: 'money', currency: 'USD', amount: 10, period: 'month',
  nextPaymentDate: '2026-12-15', limit: 100, autoRenew: true, updatedAt: '2026-12-01T10:00:00Z',
  verdict: 'ok', rateDays: 7, avgDays: 0, model: 'subscription', modelVersion: '2026-12-01T09:00:00Z',
  ...over,
});
const plansOf = (): PlansResponse => ({ analyticsAvailable: true, plans: [planOf()], candidates: [] });

const dueTomorrow: ReminderDue = {
  kind: 'provider', key: 'glm', displayName: 'GLM',
  nextPaymentDate: '2026-12-04', period: 'month', autoRenew: true,
  amount: 10, currency: 'USD', daysUntil: 1,
};
const reminderResp = (due: ReminderDue[]): ReminderResponse => ({
  asOf: '2026-12-03T12:00:00Z', today: '2026-12-03', due, totalDue: due.length, hasMore: false,
});

type Gate = { p: Promise<unknown>; resolve: (v: unknown) => void; reject: (e: unknown) => void };
function gate(): Gate {
  let resolve!: (v: unknown) => void;
  let reject!: (e: unknown) => void;
  const p = new Promise<unknown>((res, rej) => { resolve = res; reject = rej; });
  return { p, resolve, reject };
}

let billingGates: Gate[] = [];
let billingPutGates: Gate[] = [];
let plansGates: Gate[] = [];
let plansPutGates: Gate[] = [];
let reminderGates: Gate[] = [];

const calls = (url: string) => request.mock.calls.filter(([u]) => u === url).length;
const putCalls = (url: string) => request.mock.calls.filter(([u, o]) => u === url && (o as { method?: string })?.method === 'PUT').length;
const httpErr = (status: number, error = 'boom') => Object.assign(new Error(error), { status, body: { error } });

function route(me: unknown, catalog: unknown = CATALOG) {
  request.mockImplementation((url: string, opts?: { method?: string }) => {
    if (url === '/auth/me') return Promise.resolve(me);
    if (url === '/models') return Promise.resolve(catalog);
    if (url === '/usage') return Promise.resolve({ subscriptions: {} });
    if (url === '/providers/glm/usage') return Promise.resolve(BALANCE);
    if (url === '/providers/glm%232/usage') return Promise.resolve(BALANCE_2);
    if (url === '/providers/deepseek/usage') return Promise.resolve(BALANCE);
    if (url === PLANS_URL && !opts?.method) { const g = gate(); plansGates.push(g); return g.p; }
    if (url === REMINDER_URL) { const g = gate(); reminderGates.push(g); return g.p; }
    if (url === BILLING_URL && !opts?.method) { const g = gate(); billingGates.push(g); return g.p; }
    if (url === BILLING_PUT || url === BILLING_PUT_2) { const g = gate(); billingPutGates.push(g); return g.p; }
    if ((url === PLANS_PUT || url === PLANS_PUT_2) && opts?.method === 'PUT') { const g = gate(); plansPutGates.push(g); return g.p; }
    // Всё остальное (spend, settings, claude-cli) — отказ: consumers' catch'и штатные
    return Promise.reject(new Error('offline'));
  });
}

const roots: Root[] = [];
async function renderScene(): Promise<Node> {
  installFakeDom();
  // Сцена проверяет ПОЛНУЮ карточку (кнопки периода, причина несовместимости): режим
  // ленты по умолчанию compact (Ф3) — сеем full до монтирования
  lsStore.set('spend-cards-mode', 'full');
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

// Modal рендерится порталом в document.body (ui/Modal.tsx createPortal) — поиск
// ведётся и в контейнере рендера, и в body: иначе диалог «невидим» тесту
const bodyNode = (): Node => (globalThis as unknown as { document: { body: Node } }).document.body;

const joined = (c: Node): string => [...textNodes(c), ...textNodes(bodyNode())].map(t => t.trim()).filter(Boolean).join(' ');

// Поиск начинается с body (диалог-портал), потом идёт в контейнер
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
  walk(bodyNode());
  if (!btn) walk(c);
  const p = reactProps(btn!) as { onClick?: (e: unknown) => void };
  act(() => { p.onClick!(undefined); });
}

function hasButton(c: Node, text: string): boolean {
  let found = false;
  const walk = (x: Node) => {
    if (found) return;
    if (x.nodeType === 3 && x.nodeValue?.trim() === text) {
      for (let n: Node | null = x.parentElement; n; n = n.parentElement) {
        if (n.nodeName === 'BUTTON') { found = true; return; }
      }
      return;
    }
    for (const ch of x.childNodes) walk(ch);
  };
  walk(c);
  if (!found) walk(bodyNode());
  return found;
}

// Кнопка по точному тексту с проверкой disabled (шаг 1: «Далее» до выбора режима)
function buttonState(c: Node, text: string): { found: boolean; disabled: boolean } {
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
  walk(bodyNode());
  if (!btn) walk(c);
  if (!btn) return { found: false, disabled: true };
  return { found: true, disabled: Boolean((reactProps(btn) as { disabled?: boolean }).disabled) };
}

// Радио-карточка выбора режима (role="radio"): клик по тексту метки
function clickRadio(c: Node, label: string): void {
  let found = false;
  const walk = (x: Node) => {
    if (found) return;
    if (x.nodeName === 'BUTTON' && (reactProps(x) as { role?: string }).role === 'radio') {
      const txt = textNodes(x).map(t => t.trim()).join(' ');
      if (txt.startsWith(label)) {
        const p = reactProps(x) as { onClick?: (e: unknown) => void };
        act(() => { p.onClick!(undefined); });
        found = true;
        return;
      }
    }
    for (const ch of x.childNodes) walk(ch);
  };
  walk(bodyNode());
  if (!found) walk(c);
  if (!found) throw new Error(`радио «${label}» не найдено`);
}

// Значение поля по aria-label ('' когда поля в текущем режиме нет)
function inputValue(ariaLabel: string): string | null {
  const el = findNodeByAttr(bodyNode(), 'aria-label', ariaLabel);
  if (!el) return null;
  return String((reactProps(el) as { value?: unknown }).value ?? '');
}

function setField(ariaLabel: string, value: string): void {
  const el = findNodeByAttr(bodyNode(), 'aria-label', ariaLabel)!;
  act(() => { (reactProps(el) as { onChange: (e: unknown) => void }).onChange({ target: { value } }); });
}

// Вход в диалог настройки из карточки провайдера БЕЗ модели оплаты (кнопка «Настроить оплату»)
async function openFromUnconfigured(c: Node): Promise<void> {
  clickByText(c, 'Настроить оплату');
  await settle();
  expect(joined(c), 'диалог настройки не открылся').toContain('Оплата · GLM');
}

// Вход у НАСТРОЕННОГО провайдера (решение Андрея, Ф4): «Изменить план» (подписка) /
// «Изменить условия» (расход) — точка открытия единого диалога
async function openFromConfigured(c: Node, editLabel = 'Изменить план'): Promise<void> {
  clickByText(c, editLabel);
  await settle();
  expect(joined(c), 'диалог настройки не открылся').toContain('Оплата · GLM');
}

// Сцена: админ, план GLM (подписка), срез настроек с сохранённой моделью
async function sceneConfigured(over: { model?: string | null; plan?: Partial<PlanForecastDto> } = {}): Promise<Node> {
  const c = await renderScene();
  await settle();
  plansGates[0].resolve({ analyticsAvailable: true, plans: [planOf(over.plan)], candidates: [] });
  billingGates[0].resolve(sliceOf([row(over.model === undefined ? { model: 'subscription' } : { model: over.model })]));
  await settle();
  return c;
}

// Сцена эпика 0aa4777c: два аккаунта glm — у glm план (18-го) и подписка, у glm#2
// настройки нет. Каталог с accounts обязателен: сетка строится по аккаунтам
const sliceTwoAccounts = (secondModel: string | null = null, secondUpdatedAt: string | null = null) => sliceOf([
  row({ model: 'subscription', accountLabel: 'GLM', providerKey: 'glm' }),
  row({
    key: 'glm#2', displayName: 'GLM · 2', model: secondModel,
    updatedAt: secondUpdatedAt, accountLabel: 'GLM · 2', providerKey: 'glm',
  }),
]);

const usagePlanTwo = (): PlanForecastDto => planOf({
  key: 'glm#2', displayName: 'GLM · 2', accountLabel: 'GLM · 2', providerKey: 'glm',
  model: 'usage', unit: 'money', amount: null, period: null, nextPaymentDate: null,
  limit: 100, verdict: 'no_forecast',
});

const plansTwoAccounts = (): PlansResponse => ({
  analyticsAvailable: true,
  plans: [planOf({ nextPaymentDate: '2026-12-18' }), usagePlanTwo()],
  candidates: [],
});

async function sceneTwoAccounts(): Promise<Node> {
  route(ADMIN, CATALOG_TWO);
  const c = await renderScene();
  await settle();
  plansGates[0].resolve({
    analyticsAvailable: true,
    plans: [planOf({ nextPaymentDate: '2026-12-18' })],
    candidates: [{
      kind: 'provider', key: 'glm#2', displayName: 'GLM · 2',
      allowedUnits: ['money', 'requests'], providerKey: 'glm', accountLabel: 'GLM · 2',
    }],
  } satisfies PlansResponse);
  billingGates[0].resolve(sliceTwoAccounts());
  await settle();
  return c;
}

beforeEach(() => {
  billingGates = [];
  billingPutGates = [];
  plansGates = [];
  plansPutGates = [];
  reminderGates = [];
  lsStore.clear();
  request.mockReset();
  route(ADMIN);
});

afterEach(() => {
  for (const root of roots.splice(0)) void root.unmount();
  uninstallFakeDom();
});

describe('Ф4: гейт роли и вход из карточки', () => {
  it('без роли админских запросов нет вовсе — ни планов, ни настроек', async () => {
    route({ userId: 'u2', username: 'guest', role: 'user' });
    const c = await renderScene();
    await settle();
    expect(calls(PLANS_URL), 'плановый запрос ушёл не-админу').toBe(0);
    expect(calls(BILLING_URL), 'запрос настроек ушёл не-админу').toBe(0);
    expect(hasButton(c, 'Настроить оплату')).toBe(false);
  });

  it('открытие диалога из карточки настроенного провайдера и закрытие — ноль PUT', async () => {
    const c = await sceneConfigured();
    await openFromConfigured(c);
    expect(putCalls(BILLING_PUT), 'открытие диалога что-то записало').toBe(0);
    expect(putCalls(PLANS_PUT), 'открытие диалога что-то записало').toBe(0);
    // Настроенный провайдер — сразу шаг 2 «Условия» (режим сохранён)
    expect(joined(c), 'настроенному провайдеру диалог открылся не на условиях').toContain('Режим: подписка');
    // Шаг 2: «Назад» → шаг 1 → «Отмена» — диалог закрыт, запросов не было
    clickByText(c, 'Назад');
    await settle();
    clickByText(c, 'Отмена');
    await settle();
    expect(joined(c), 'диалог не закрылся').not.toContain('Оплата · GLM');
    expect(putCalls(BILLING_PUT) + putCalls(PLANS_PUT), 'открытие/закрытие что-то записали').toBe(0);
  });
});

describe('Ф4 c1: поток «Как платите»', () => {
  it('без выбранного режима «Далее» disabled; выбор режима не делает ни одного запроса', async () => {
    const c = await renderScene();
    await settle();
    plansGates[0].resolve(plansOf());
    billingGates[0].resolve(sliceOf([row()]));
    await settle();

    await openFromUnconfigured(c);
    // Шаг 1: радио-карточки, ничего не выбрано — «Далее» выключена
    expect(joined(c), 'шаг 1 «Как платите» не открылся').toContain('Как платите');
    expect(buttonState(c, 'Далее').found, 'кнопки «Далее» нет').toBe(true);
    expect(buttonState(c, 'Далее').disabled, '«Далее» не выключена до выбора режима').toBe(true);
    // Выбор режима — ничего не пишет (spy пуст)
    clickRadio(c, 'По расходу');
    await settle();
    expect(putCalls(BILLING_PUT), 'выбор режима записал настройку').toBe(0);
    expect(putCalls(PLANS_PUT), 'выбор режима записал план').toBe(0);
    expect(buttonState(c, 'Далее').disabled, '«Далее» не включилась после выбора').toBe(false);
    // Первый выбор при отсутствующей модели — без предупреждения и подтверждений:
    // предупреждать нечего (менять нечего)
    expect(joined(c), 'первому выбору приписано предупреждение').not.toContain('Что изменится');
    clickByText(c, 'Далее');
    await settle();
    expect(joined(c), 'шаг 2 не открылся').toContain('Откуда брать остаток');
    // Кнопка шага 2 — «Сохранить» (действие «записать», не «сменить»)
    expect(hasButton(c, 'Сохранить'), 'нет кнопки «Сохранить»').toBe(true);
    expect(hasButton(c, 'Сменить и сохранить'), 'первому выбору приписана метка «Сменить»').toBe(false);
  });

  it('смена сохранённого режима: Notice «Что изменится» и подтверждение «Сменить модель оплаты?»', async () => {
    // План с ручным остатком — у расхода есть что назвать в предупреждении
    const c = await sceneConfigured({ plan: { remainingSource: 'manual', remaining: 40, remainingAsOf: '2026-11-20' } });
    await openFromConfigured(c);
    // На шаг 1 — через «Сменить» в строке режима
    clickByText(c, 'Сменить');
    await settle();
    expect(joined(c), 'шаг 1 не открылся').toContain('Как платите');
    // До выбора — предупреждения нет (выбор не сделан)
    clickRadio(c, 'По расходу');
    await settle();
    expect(joined(c), 'смена сохранённого режима без предупреждения «Что изменится»').toContain('Что изменится');
    clickByText(c, 'Далее');
    await settle();
    // Метка кнопки — по действию (хвост #16): режим меняется → «Сменить и сохранить»
    expect(hasButton(c, 'Сменить и сохранить'), 'нет метки «Сменить и сохранить»').toBe(true);
    clickByText(c, 'Сменить и сохранить');
    await settle();
    // Подтверждение «Сменить модель оплаты?» — до записи
    expect(joined(c), 'подтверждение смены модели не открылось').toContain('Сменить модель оплаты?');
    expect(putCalls(BILLING_PUT), 'до подтверждения что-то записалось').toBe(0);
    clickByText(c, 'Отмена');
    await settle();
    expect(joined(c), 'подтверждение не закрылось «Отменой»').not.toContain('Сменить модель оплаты?');
    expect(putCalls(BILLING_PUT) + putCalls(PLANS_PUT), 'отмена подтверждения что-то записала').toBe(0);
  });
});

describe('Ф4 c2: порядок записи и версии', () => {
  it('при смене режима providerBilling.set раньше plans.save; modelUpdatedAt = updatedAt из ответа настройки', async () => {
    const c = await sceneConfigured({ plan: { remainingSource: 'manual', remaining: 40, remainingAsOf: '2026-11-20' } });
    await openFromConfigured(c);
    clickByText(c, 'Сменить');
    await settle();
    clickRadio(c, 'По расходу');
    await settle();
    clickByText(c, 'Далее');
    await settle();
    clickByText(c, 'Сменить и сохранить');
    await settle();
    clickByText(c, 'Подтвердить');
    await settle();

    // Порядок: сначала PUT настройки
    expect(billingPutGates.length, 'PUT настройки не ушёл').toBe(1);
    expect(plansPutGates.length, 'PUT плана ушёл раньше настройки').toBe(0);
    billingPutGates[0].resolve(sliceOf([row({ model: 'usage', updatedAt: '2026-12-05T08:00:00Z' })]));
    await settle();

    // Теперь PUT плана — с modelUpdatedAt из ответа настройки, не из старого среза
    expect(plansPutGates.length, 'PUT плана не ушёл после настройки').toBe(1);
    const planBody = JSON.parse((request.mock.calls.find(([u, o]) => u === PLANS_PUT && (o as { method?: string })?.method === 'PUT')![1] as { body: string }).body) as Record<string, unknown>;
    expect(planBody.modelUpdatedAt, 'modelUpdatedAt не из ответа настройки').toBe('2026-12-05T08:00:00Z');
    expect(planBody.modelUpdatedAt).not.toBe('2026-12-01T09:00:00Z');
    // Тело расхода: ни даты оплаты, ни периода, ни суммы, ни автопродления
    expect(planBody.nextPaymentDate).toBeNull();
    expect(planBody.period).toBeNull();
    expect(planBody.amount).toBeNull();
    expect(planBody.autoRenew).toBeNull();
    expect(planBody.unit).toBe('money');

    plansPutGates[0].resolve(plansOf());
    await settle();
    expect(joined(c), 'диалог не закрылся после успеха').not.toContain('Оплата · GLM');
  });
});

describe('Ф4 c3: 409 — ни одной записи, «Перечитать», автоповтора нет', () => {
  it('409 на PUT настройки: подтверждение закрыто, Notice + «Перечитать», ровно один запрос', async () => {
    const c = await sceneConfigured({ plan: { remainingSource: 'manual', remaining: 40, remainingAsOf: '2026-11-20' } });
    await openFromConfigured(c);
    clickByText(c, 'Сменить');
    await settle();
    clickRadio(c, 'По расходу');
    await settle();
    clickByText(c, 'Далее');
    await settle();
    clickByText(c, 'Сменить и сохранить');
    await settle();
    clickByText(c, 'Подтвердить');
    await settle();
    expect(billingPutGates.length, 'PUT настройки не ушёл').toBe(1);

    billingPutGates[0].reject(httpErr(409, 'billing_conflict'));
    await settle();
    // Подтверждение не висит открытым (хвост 0f993786)
    expect(joined(c), 'подтверждение висит после 409').not.toContain('Сменить модель оплаты?');
    // Notice конфликта + «Перечитать»; плана не записано вовсе
    expect(joined(c), '409 не назван').toContain('Мы ничего не записали');
    expect(putCalls(PLANS_PUT), 'после 409 настройки план записался').toBe(0);
    expect(billingPutGates.length, '409 вызвал автоповтор').toBe(1);
    const getsBefore = calls(BILLING_URL);
    clickByText(c, 'Перечитать');
    await settle();
    expect(calls(BILLING_URL), '«Перечитать» не перечитало срез').toBe(getsBefore + 1);
  });

  it('409 на PUT плана после успеха настройки: текст говорит «модель сохранена, план не записан», ровно одна попытка, повторного запроса нет', async () => {
    const c = await sceneConfigured({ plan: { remainingSource: 'manual', remaining: 40, remainingAsOf: '2026-11-20' } });
    await openFromConfigured(c);
    clickByText(c, 'Сменить');
    await settle();
    clickRadio(c, 'По расходу');
    await settle();
    clickByText(c, 'Далее');
    await settle();
    clickByText(c, 'Сменить и сохранить');
    await settle();
    clickByText(c, 'Подтвердить');
    await settle();
    billingPutGates[0].resolve(sliceOf([row({ model: 'usage', updatedAt: '2026-12-05T08:00:00Z' })]));
    await settle();
    expect(plansPutGates.length, 'PUT плана не ушёл').toBe(1);

    plansPutGates[0].reject(httpErr(409, 'billing_conflict'));
    await settle();
    // Настройка уже записана — текст конфликта не может утверждать «ничего не записали»
    expect(joined(c), '409 на плане не назван').toContain('Модель оплаты сохранена, план не записан');
    expect(joined(c), '409 на плане врёт о записанной настройке').not.toContain('Мы ничего не записали');
    expect(joined(c), 'тело Notice не говорит правду о записи').toContain('модель оплаты уже сохранена, план не записан');
    expect(plansPutGates.length, '409 на плане вызвал автоповтор').toBe(1);
    expect(joined(c), 'подтверждение висит после 409').not.toContain('Сменить модель оплаты?');
  });
});

describe('Ф4 c4: единицы из ответа; «Предложенных моделей» нет', () => {
  it('сервер вернул allowedUnits ["requests"] — список единиц из одного «запросы»', async () => {
    const c = await sceneConfigured({ plan: { allowedUnits: ['requests'], unit: 'requests' } });
    await openFromConfigured(c);
    // Шаг 2, подписочная форма: Select «Вид плана» — ровно один пункт ответа
    const selectNode = findSelectByTitle('Вид плана');
    expect(selectNode, 'Select «Вид плана» не найден').toBeTruthy();
    const options = (selectNode as unknown as { options: Node[] }).options;
    expect(options.length, 'круг единиц не из ответа').toBe(1);
    expect(textNodes(options[0]).join(' ')).toContain('запросов');
  });

  it('кнопок и пометок «Предложенные модели» нет — ни в диалоге, ни на карточке', async () => {
    const c = await renderScene();
    await settle();
    plansGates[0].resolve({
      analyticsAvailable: true,
      plans: [planOf()],
      candidates: [],
    });
    billingGates[0].resolve(sliceOf([row({ suggestion: 'usage' })]));
    await settle();
    expect(joined(c), 'пометка «Предложенные модели» на карточке').not.toContain('Предложенные модели');
    await openFromUnconfigured(c);
    expect(joined(c), 'кнопка «Предложенные модели» в диалоге').not.toContain('Предложенные модели');
  });
});

// нативный Select (components/ui/Select): поиск по title поля
function findSelectByTitle(title: string): Node | null {
  return bodyNode().querySelector(`[title="${title}"]`) ?? null;
}

describe('W2-К1 с1: подтверждение периода — только действующему датированному плану (карточка)', () => {
  it('контроль: действующий датированный план — «Оплачено — новый период» есть на карточке', async () => {
    const c = await sceneConfigured();
    expect(hasButton(c, 'Оплачено — новый период'), 'действующему плану нет подтверждения периода').toBe(true);
  });

  it('несовместимый (requiresConfirmation): причина названа в карточке, подтверждения периода нет', async () => {
    const c = await renderScene();
    await settle();
    plansGates[0].resolve({
      analyticsAvailable: true,
      plans: [planOf({ requiresConfirmation: true, reason: 'billing_unit_not_allowed' })],
      candidates: [],
    });
    billingGates[0].resolve(sliceOf([row({ model: 'subscription' })]));
    await settle();
    // Причина — серверная, в секции оплаты карточки (вердикт не подменяется клиентом)
    expect(joined(c), 'несовместимость не названа').toContain('единица не совпадает с моделью оплаты');
    expect(hasButton(c, 'Оплачено — новый период'), 'несовместимому плану есть подтверждение периода').toBe(false);
  });

  it('план режима расхода: подтверждения периода нет даже с сохранённой моделью', async () => {
    const c = await renderScene();
    await settle();
    plansGates[0].resolve({
      analyticsAvailable: true,
      plans: [planOf({ model: 'usage', modelVersion: '2026-12-03T12:00:00Z', nextPaymentDate: null, period: null, limit: 100, remaining: 40 })],
      candidates: [],
    });
    billingGates[0].resolve(sliceOf([row({ model: 'usage' })]));
    await settle();
    // Режим расхода — вход «Изменить условия» (не «Изменить план»)
    expect(hasButton(c, 'Изменить условия'), 'входа «Изменить условия» у расхода нет').toBe(true);
    expect(hasButton(c, 'Оплачено — новый период'), 'режиму расхода есть подтверждение периода').toBe(false);
  });
});

describe('Ф4 с4: LateBillingResponse_AfterLogout_Ignored', () => {
  // Порядок ответов меряется тем же механизмом, что и гонка планов (quotasPlansRace):
  // ответ на устаревший запрос (seq разошёлся) отбрасывается applyBillingResult целиком.
  // Гонка строится реальным путём настроенного провайдера: 409 → «Перечитать» (GET в
  // полёте) → успешное подтверждение (срез B применён, его seq поднят) → поздний ответ
  // перечитки (срез A) → экран остаётся на B.
  it('два ответа в обратном порядке: устаревший срез не возвращает прежнюю модель на экран', async () => {
    // План с ручным остатком — форма расхода валидна без правки (источник предзаполнен)
    const c = await sceneConfigured({ plan: { remainingSource: 'manual', remaining: 40, remainingAsOf: '2026-11-20' } });
    // GET#1 (с mount): срез A — модель «подписка» (вход — из карточки настроенного)

    // Первая попытка смены режима — 409; «Перечитать» поднимает GET#2, он в полёте
    await openFromConfigured(c);
    clickByText(c, 'Сменить');
    await settle();
    clickRadio(c, 'По расходу');
    await settle();
    clickByText(c, 'Далее');
    await settle();
    clickByText(c, 'Сменить и сохранить');
    await settle();
    clickByText(c, 'Подтвердить');
    await settle();
    expect(billingPutGates.length, 'первый PUT не ушёл').toBe(1);
    billingPutGates[0].reject(httpErr(409, 'billing_conflict'));
    await settle();
    clickByText(c, 'Перечитать');
    await settle();
    expect(calls(BILLING_URL), 'перечитка не ушла').toBe(2);

    // Пока перечитка в полёте — вторая попытка подтверждается: срез B («По расходу»,
    // 05.12) применён и поднял счётчик — ответ GET#2 стал устаревшим
    clickByText(c, 'Сменить и сохранить');
    await settle();
    clickByText(c, 'Подтвердить');
    await settle();
    expect(billingPutGates.length, 'вторая попытка не ушла').toBe(2);
    billingPutGates[1].resolve(sliceOf([row({ model: 'usage', updatedAt: '2026-12-05T08:00:00Z' })]));
    await settle();
    // PUT плана после успеха настройки — отвечен, диалог закрыт
    expect(plansPutGates.length, 'PUT плана не ушёл').toBe(1);
    plansPutGates[0].resolve(plansOf());
    await settle();

    // Фаза «до»: срез B применён — секция оплаты карточки показывает «по расходу»
    expect(joined(c), 'срез B не применился').toContain('по расходу');

    // Поздний ответ устаревшей перечитки (срез A — «подписка») — молча:
    // секция оплаты карточки не возвращается к прежней модели
    billingGates[1].resolve(sliceOf([row({ model: 'subscription' })]));
    await settle();
    expect(joined(c), 'устаревший срез вернулся на экран').toContain('по расходу');
  });

  it('выход во время запроса: поздний ответ не возвращает админские данные на экран и в кэш', async () => {
    const c = await renderScene();
    await settle();
    // фаза «до»: напоминание показано и записано в кэш владельца
    plansGates[0].resolve(plansOf());
    reminderGates[0].resolve(reminderResp([dueTomorrow]));
    await settle();
    expect(findNodeByAttr(c, 'data-testid', 'payment-reminder'), 'полосы нет до мутации').not.toBeNull();
    expect(joined(c)).toContain('Оплата завтра');
    // первый срез ответов не дал — секция оплаты карточки на ошибке; «Повторить» поднимает GET#2
    billingGates[0].reject(httpErr(500, 'boom'));
    await settle();
    expect(joined(c), 'сбой настройки не назван в карточке').toContain('Не узнали модель оплаты');
    clickByText(c, 'Повторить');
    await settle();
    expect(calls(BILLING_URL), 'второй запрос не ушёл').toBe(2);

    // Выход из аккаунта — пока второй запрос в полёте (App чистит storage и зовёт
    // runLogoutResets; здесь — тот же порядок)
    runLogoutResets();

    // Поздний ответ завершённой сессии: ни на экран, ни сигнал полосе, ни в кэш
    billingGates[1].resolve(sliceOf([row({ key: 'glm', displayName: 'ГЛЭМ-ОЧЕНЬ-ДЛИННОЕ-ИМЯ', model: 'usage', updatedAt: '2026-12-03T12:00:00Z' })]));
    await settle();
    expect(joined(c), 'поздний ответ вернул админские данные на экран').not.toContain('ГЛЭМ-ОЧЕНЬ-ДЛИННОЕ-ИМЯ');
    expect(calls(REMINDER_URL), 'поздний ответ поднял перечитывание полосы').toBe(1);
    // Ключ режима ленты (Ф3) — настройка устройства, не данные владельца: при выходе
    // он остаётся, в счёте участвуют только остальные ключи
    expect(
      [...lsStore.keys()].filter(k => k !== 'spend-cards-mode').length,
      'данные владельца вернулись в хранилище',
    ).toBe(0);
    // Устаревший ответ (#1) — тоже молча: ни перечитывания, ни новой формы
    billingGates[0].resolve(sliceOf([row({ model: 'subscription', updatedAt: '2026-12-01T10:00:00Z' })]));
    await settle();
    expect(calls(REMINDER_URL), 'устаревший ответ поднял перечитывание').toBe(1);
  });
});

describe('Ш3 c2: два аккаунта одного провайдера — план и настройка у каждого свои', () => {
  it('в glm — план 18-го, в glm#2 — «Настроить оплату»; сохранение из glm#2 пишет только его ключ', async () => {
    const c = await sceneTwoAccounts();
    const text = joined(c);
    expect(text, 'план glm не показан в своей карточке').toContain('18 дек.');
    expect(hasButton(c, 'Настроить оплату'), 'у ненастроенного glm#2 нет входа в настройку').toBe(true);
    expect(text, 'карточка glm#2 унаследовала план glm').toContain('Модель оплаты не выбрана');

    clickByText(c, 'Настроить оплату');
    await settle();
    // Заголовок — по подписи аккаунта
    expect(joined(c), 'диалог glm#2 не открылся').toContain('Оплата · GLM · 2');

    clickRadio(c, 'По расходу');
    await settle();
    clickByText(c, 'Далее');
    await settle();
    // Кошелёк диалога — из баланса glm#2, а не glm: источник «Баланс провайдера» доступен
    expect(joined(c), 'кошелёк glm#2 не подхвачен диалогом').not.toContain('не отдаёт баланс');
    clickRadio(c, 'Баланс провайдера');
    await settle();
    clickByText(c, 'Сохранить');
    await settle();

    // Сначала настройка — только по ключу glm#2; ключ glm не тронут
    expect(billingPutGates.length, 'PUT настройки glm#2 не ушёл').toBe(1);
    expect(putCalls(BILLING_PUT), 'запись настройки ушла по ключу glm').toBe(0);
    billingPutGates[0].resolve(sliceTwoAccounts('usage', '2026-12-05T08:00:00Z'));
    await settle();

    expect(putCalls(PLANS_PUT), 'запись плана ушла по ключу glm').toBe(0);
    expect(plansPutGates.length, 'PUT плана glm#2 не ушёл').toBe(1);
    expect(
      request.mock.calls.some(([u, o]) => u === PLANS_PUT_2 && (o as { method?: string })?.method === 'PUT'),
      'PUT плана ушёл не по ключу glm#2',
    ).toBe(true);
    plansPutGates[0].resolve(plansTwoAccounts());
    await settle();

    expect(joined(c), 'диалог не закрылся после успеха').not.toContain('Оплата · GLM · 2');
    expect(joined(c), 'новая настройка glm#2 не появилась в карточке').toContain('по расходу');
    expect(joined(c), 'карточка glm потеряла свой план').toContain('18 дек.');
  });

  it('409 по glm#2 — Notice в его диалоге, карточка glm цела; поздний срез настроек не применяется', async () => {
    const c = await sceneTwoAccounts();
    clickByText(c, 'Настроить оплату');
    await settle();
    clickRadio(c, 'По расходу');
    await settle();
    clickByText(c, 'Далее');
    await settle();
    clickRadio(c, 'Баланс провайдера');
    await settle();
    clickByText(c, 'Сохранить');
    await settle();
    expect(billingPutGates.length, 'PUT glm#2 не ушёл').toBe(1);

    billingPutGates[0].reject(httpErr(409, 'billing_conflict'));
    await settle();
    expect(joined(c), '409 не назван в диалоге glm#2').toContain('Мы ничего не записали');
    expect(putCalls(PLANS_PUT_2), 'после 409 план glm#2 записался').toBe(0);
    expect(putCalls(PLANS_PUT), 'запись ушла по ключу glm').toBe(0);
    expect(joined(c), 'карточка glm изменилась от 409 соседнего аккаунта').toContain('18 дек.');

    // «Перечитать» — GET#2 в полёте; вторая попытка подтверждается и применяет срез B
    clickByText(c, 'Перечитать');
    await settle();
    expect(calls(BILLING_URL), 'перечитка не ушла').toBe(2);
    clickByText(c, 'Сохранить');
    await settle();
    expect(billingPutGates.length, 'второй PUT glm#2 не ушёл').toBe(2);
    billingPutGates[1].resolve(sliceTwoAccounts('usage', '2026-12-05T08:00:00Z'));
    await settle();
    expect(plansPutGates.length, 'PUT плана glm#2 не ушёл').toBe(1);
    plansPutGates[0].resolve(plansTwoAccounts());
    await settle();
    expect(joined(c), 'срез B не применился').toContain('по расходу');

    // Поздний ответ устаревшей перечитки (срез A — glm#2 без настройки) — молча:
    // карточка glm#2 остаётся настроенной
    billingGates[1].resolve(sliceTwoAccounts());
    await settle();
    expect(joined(c), 'устаревший срез вернул glm#2 в ненастроенное').not.toContain('Настроить оплату');
  });
});