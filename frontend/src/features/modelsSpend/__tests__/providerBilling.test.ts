// W2-К1: настройка «модель оплаты провайдера» — админский гейт, диалог и
// конкурентность (макет spend-plans.md «Г · Волна 2»; критерии К1 с1–с2, с4).
// С Ф2 вход в настройку — из карточки провайдера: «Настроить оплату» есть у провайдера
// без выбранной модели оплаты (ключ диалога предзаполнен из карточки). У настроенного
// карточка даёт «Изменить план»/«Изменить условия» (редактор плана); вход в смену
// уже сохранённой модели — предмет Ф4. Полосы «Планы провайдеров» и её заголовочных
// кнопок больше нет; шаг «Предложенные модели» снят фичей (Ф4).
//
// Что проверяется живым сценарием QuotasTab + настоящего ProviderBillingDialog:
// 1. без роли админские запросы (/usage/plans, /usage/provider-billing) не уходят вовсе;
// 2. открытие диалога из карточки и «Отмена» дают ровно ноль PUT;
// 3. первый явный выбор показывает предупреждение об откате; сам выбор ничего не пишет;
// 4. неподключённому провайдеру модель выбирается, плана и баланса в диалоге нет;
// 5. 409 — «Модель оплаты уже изменена» + «Перечитать настройки», без автоповтора;
// 6. LateBillingResponse_AfterLogout_Ignored — два ответа в обратном порядке и выход
//    во время запроса: ни админских данных на экран (диалог держит актуальную модель),
//    ни возврата данных в кэш (полоса не перечитывается поздним сигналом).
//
// Мутации этого прогона (вывод — в отчёт задачи):
// (1) снять гейт shouldLoadPlans в подписке loadBilling (QuotasTab.tsx) →
//     «без роли нет админских запросов» красный: /usage/provider-billing уходит не-админу;
// (2) убрать Notice с ROLLBACK_WARNING в ProviderBillingDialog.tsx →
//     «первый явный выбор показывает предупреждение» красный;
// (3) не поднимать adminSessionEpoch в onLogoutReset (QuotasTab.tsx) →
//     LateBillingResponse…AfterLogout красный: поздний ответ завершённой сессии
//     применился бы к живой вкладке (диалог показал бы «По расходу») и поднял бы
//     перечитывание полосы и кэш.
// (4) снять проверку поколения (respSeq !== currentSeq) в applyBillingResult (plans.ts) →
//     «два ответа в обратном порядке» красный: поздний ответ устаревшей перечитки
//     вернул бы секцию оплаты карточки к срезу A («модель не выбрана»), откатив
//     уже применённый успешный срез B («по расходу»).
// (5) не класть onConfigure в секцию оплаты карточки (QuotasTab.tsx attachPayment) →
//     «открытие из карточки» красный: входа в диалог у провайдера без модели нет.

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
import { ROLLBACK_WARNING } from '../plans';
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
  let reject!: (v: unknown) => void;
  const p = new Promise<unknown>((res, rej) => { resolve = res; reject = rej; });
  return { p, resolve, reject };
}

let billingGates: Gate[] = [];
let putGates: Record<string, Gate[]> = {};
let plansGates: Gate[] = [];
let reminderGates: Gate[] = [];

const calls = (url: string) => request.mock.calls.filter(([u]) => u === url).length;
const putCalls = () => request.mock.calls.filter(([, o]) => (o as { method?: string })?.method === 'PUT').length;
const httpErr = (status: number, error = 'boom') => Object.assign(new Error(error), { status, body: { error } });

function route(me: unknown) {
  request.mockImplementation((url: string) => {
    if (url === '/auth/me') return Promise.resolve(me);
    if (url === '/models') return Promise.resolve(CATALOG);
    if (url === '/usage') return Promise.resolve({ subscriptions: {} });
    if (url === '/providers/glm/usage') return Promise.resolve(BALANCE);
    if (url === '/providers/deepseek/usage') return Promise.resolve(BALANCE);
    if (url === PLANS_URL) { const g = gate(); plansGates.push(g); return g.p; }
    if (url === REMINDER_URL) { const g = gate(); reminderGates.push(g); return g.p; }
    if (url === BILLING_URL) { const g = gate(); billingGates.push(g); return g.p; }
    if (typeof url === 'string' && url.startsWith(`${BILLING_URL}/`)) {
      const key = decodeURIComponent(url.slice(BILLING_URL.length + 1));
      const g = gate(); (putGates[key] ??= []).push(g); return g.p;
    }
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

// Поиск начинается с body (диалог-портал), потом идёт в контейнер: «Повторить»
// диалога не должен схлопываться с одноимённой кнопкой баннера ошибки под ним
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
    }
    for (const ch of x.childNodes) walk(ch);
  };
  walk(c);
  if (!found) walk(bodyNode());
  return found;
}

// нативный Select (components/ui/Select): поиск по title поля, значение — value,
// которое React пишет на элемент
function findSelect(c: Node, title: string): Node | null {
  return c.querySelector(`[title="${title}"]`) ?? bodyNode().querySelector(`[title="${title}"]`);
}
function selectTo(c: Node, title: string, value: string): void {
  const s = findSelect(c, title)!;
  const p = reactProps(s) as { onChange?: (e: unknown) => void };
  act(() => { p.onChange!({ target: { value } }); });
}
// Значение controlled <select> читаем из props элемента: React в controlled select
// не пишет node.value (он управляет selected у option-ов), а в fakeDom у option нет
// value-свойства — React не может сопоставить пункты и помечает первый. Props — то,
// что компонент реально запросил на рендере; именно это и проверяется
function selectValue(c: Node, title: string): string {
  const s = findSelect(c, title);
  if (!s) return '';
  const p = reactProps(s) as { value?: unknown };
  return typeof p.value === 'string' ? p.value : '';
}

// Вход в диалог настройки из карточки провайдера без модели оплаты (Ф2)
async function openBillingFromCard(c: Node): Promise<void> {
  clickByText(c, 'Настроить оплату');
  await settle();
  expect(joined(c), 'диалог настройки не открылся').toContain('Модель оплаты провайдера');
}


beforeEach(() => {
  billingGates = [];
  putGates = {};
  plansGates = [];
  reminderGates = [];
  lsStore.clear();
  request.mockReset();
  route(ADMIN);
});

afterEach(() => {
  for (const root of roots.splice(0)) void root.unmount();
  uninstallFakeDom();
});

describe('W2-К1: гейт роли и вход из карточки', () => {
  it('без роли админских запросов нет вовсе — ни планов, ни настроек', async () => {
    route({ userId: 'u2', username: 'guest', role: 'user' });
    const c = await renderScene();
    await settle();
    expect(calls(PLANS_URL), 'плановый запрос ушёл не-админу').toBe(0);
    expect(calls(BILLING_URL), 'запрос настроек ушёл не-админу').toBe(0);
    expect(hasButton(c, 'Настроить оплату')).toBe(false);
  });

  it('открытие диалога из карточки и «Отмена» — ноль PUT', async () => {
    const c = await renderScene();
    await settle();
    plansGates[0].resolve(plansOf());
    billingGates[0].resolve(sliceOf([row()]));
    await settle();

    await openBillingFromCard(c);
    expect(putCalls(), 'открытие диалога что-то записало').toBe(0);
    clickByText(c, 'Отмена');
    await settle();
    expect(joined(c), 'диалог не закрылся «Отменой»').not.toContain('Модель оплаты провайдера');
    expect(putCalls(), 'открытие/отмена что-то записали').toBe(0);
  });

  it('первый явный выбор показывает предупреждение об откате; сам выбор ничего не пишет', async () => {
    const c = await renderScene();
    await settle();
    plansGates[0].resolve(plansOf());
    billingGates[0].resolve(sliceOf([row()]));
    await settle();

    await openBillingFromCard(c);
    // Провайдер предзаполнен из карточки: шага выбора в Select нет
    expect(selectValue(c, 'Провайдер'), 'провайдер не предзаполнен из карточки').toBe('glm');
    expect(joined(c), 'предупреждение до выбора модели').not.toContain('резервную копию');
    selectTo(c, 'Модель оплаты', 'subscription');
    await settle();
    expect(joined(c), 'первый явный выбор без предупреждения об откате').toContain(ROLLBACK_WARNING);
    expect(putCalls(), 'выбор модели сам записал').toBe(0);
    // явное подтверждение — единственное, что пишет
    clickByText(c, 'Сохранить модель');
    await settle();
    expect(putCalls()).toBe(1);
    putGates['glm'][0].resolve(sliceOf([row({ model: 'subscription', updatedAt: '2026-12-03T12:00:00Z' })]));
    await settle();
    expect(joined(c), 'диалог не закрылся после успеха').not.toContain('Модель оплаты провайдера');
  });

  it('неподключённому провайдеру модель выбирается; плана и баланса в диалоге нет', async () => {
    const c = await renderScene();
    await settle();
    plansGates[0].resolve(plansOf());
    billingGates[0].resolve(sliceOf([row({ key: 'deepseek', displayName: 'DeepSeek', connected: false })]));
    await settle();

    // Вход — из карточки DeepSeek (у карточки GLM строки среза нет — секции оплаты нет)
    const providerCallsBefore = request.mock.calls.filter(([u]) => typeof u === 'string' && u.startsWith('/providers/')).length;
    await openBillingFromCard(c);
    expect(selectValue(c, 'Провайдер'), 'провайдер не предзаполнен из карточки').toBe('deepseek');
    expect(joined(c), '«Не подключён» не назван').toContain('Не подключён');
    expect(joined(c), 'подсказка про план после подключения не дана').toContain('План и баланс доступны после подключения');
    // ни плановых форм (дата оплаты — поле редактора плана, не настройки), ни новых запросов баланса
    expect(joined(c)).not.toContain('Дата следующей оплаты');
    const providerCallsAfter = request.mock.calls.filter(([u]) => typeof u === 'string' && u.startsWith('/providers/')).length;
    expect(providerCallsAfter, 'диалог запросил баланс').toBe(providerCallsBefore);
    // модель выбрать и сохранить можно
    selectTo(c, 'Модель оплаты', 'usage');
    await settle();
    expect(hasButton(c, 'Сохранить модель')).toBe(true);
  });

  it('409 в одиночной записи: «Модель оплаты уже изменена» + «Перечитать настройки», без автоповтора', async () => {
    const c = await renderScene();
    await settle();
    plansGates[0].resolve(plansOf());
    // Модель не выбрана — вход в диалог из карточки («Настроить оплату», ключ предзаполнен);
    // общего заголовочного входа у Ф2 больше нет
    billingGates[0].resolve(sliceOf([row()]));
    await settle();

    await openBillingFromCard(c);
    selectTo(c, 'Модель оплаты', 'usage');
    await settle();
    // первый явный выбор при отсутствующей модели — «Подтвердить модель»
    clickByText(c, 'Подтвердить модель');
    await settle();
    expect(putGates['glm']?.length).toBe(1);
    putGates['glm'][0].reject(httpErr(409, 'billing_conflict'));
    await settle();
    expect(joined(c), '409 не назван человеческим текстом').toContain('Модель оплаты уже изменена');
    expect(calls(BILLING_URL), '409 вызвал автоперечитывание').toBe(1);
    clickByText(c, 'Перечитать настройки');
    await settle();
    expect(calls(BILLING_URL), 'явное перечитывание не ушло').toBe(2);
  });
});

// W2-К1 с1: «Оплачено — новый период» — ровно разрешение сервера (canClosePeriod):
// действующему датированному плану — да; несовместимому (requiresConfirmation) и
// режиму расхода — нет. Контрольный случай (кнопка есть) делает первые два нетривиальными.
describe('W2-К1 с1: подтверждение периода — только действующему датированному плану', () => {
  const openPlanEditor = async (c: Node, editLabel = 'Изменить план'): Promise<void> => {
    clickByText(c, editLabel);
    await settle();
    expect(joined(c), 'редактор плана не открылся').toContain('План «GLM»');
  };

  it('контроль: действующий датированный план — «Оплачено — новый период» есть', async () => {
    const c = await renderScene();
    await settle();
    plansGates[0].resolve(plansOf());
    billingGates[0].resolve(sliceOf([row({ model: 'subscription' })]));
    await settle();
    await openPlanEditor(c);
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
    await openPlanEditor(c);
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
    await openPlanEditor(c, 'Изменить условия');
    expect(hasButton(c, 'Оплачено — новый период'), 'режиму расхода есть подтверждение периода').toBe(false);
  });
});

describe('W2-К1 с4: LateBillingResponse_AfterLogout_Ignored', () => {
  // Порядок ответов меряется тем же механизмом, что и гонка планов (quotasPlansRace):
  // ответ на устаревший запрос (seq разошёлся) отбрасывается applyBillingResult целиком.
  // Гонка строится реальным путём карточки: 409 → «Перечитать настройки» (GET в полёте)
  // → успешное подтверждение (срез B применён, его seq поднят) → поздний ответ
  // перечитки (срез A) → экран остаётся на B.
  it('два ответа в обратном порядке: устаревший срез не возвращает прежнюю модель на экран', async () => {
    const c = await renderScene();
    await settle();
    plansGates[0].resolve(plansOf());
    // GET#1 (с mount): срез A — модель не выбрана (вход в диалог — из карточки)
    billingGates[0].resolve(sliceOf([row()]));
    await settle();

    // Первая попытка — 409; «Перечитать настройки» поднимает GET#2, он остаётся в полёте
    await openBillingFromCard(c);
    selectTo(c, 'Модель оплаты', 'usage');
    await settle();
    clickByText(c, 'Подтвердить модель');
    await settle();
    expect(putGates['glm']?.length, 'первый PUT не ушёл').toBe(1);
    putGates['glm'][0].reject(httpErr(409, 'billing_conflict'));
    await settle();
    clickByText(c, 'Перечитать настройки');
    await settle();
    expect(calls(BILLING_URL), 'перечитка не ушла').toBe(2);

    // Пока перечитка в полёте — вторая попытка подтверждается: срез B («По расходу»,
    // 03.12) применён и поднял счётчик — ответ GET#2 стал устаревшим
    clickByText(c, 'Подтвердить модель');
    await settle();
    expect(putGates['glm']?.length, 'вторая попытка не ушла').toBe(2);
    putGates['glm'][1].resolve(sliceOf([row({ model: 'usage', updatedAt: '2026-12-03T12:00:00Z' })]));
    await settle();

    // Фаза «до»: срез B применён — секция оплаты карточки показывает «по расходу»
    // (после успеха диалог закрыт; повторный вход для настроенной модели — это Ф4)
    expect(joined(c), 'срез B не применился').toContain('по расходу');

    // Поздний ответ устаревшей перечитки (срез A — «модель не выбрана») — молча:
    // секция оплаты карточки не возвращается к «Модель оплаты не выбрана»
    billingGates[1].resolve(sliceOf([row()]));
    await settle();
    expect(joined(c), 'устаревший срез вернулся на экран').toContain('по расходу');
    expect(joined(c), 'устаревший срез вернул экран к «не выбрана»').not.toContain('Модель оплаты не выбрана');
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

    // Поздний ответ завершённой сессии: ни на экран (карточка остаётся на ошибке —
    // её список настроек не построился), ни сигнал полосе, ни в кэш
    billingGates[1].resolve(sliceOf([row({ key: 'glm', displayName: 'ГЛЭМ-ОЧЕНЬ-ДЛИННОЕ-ИМЯ', model: 'usage', updatedAt: '2026-12-03T12:00:00Z' })]));
    await settle();
    expect(joined(c), 'поздний ответ вернул админские данные на экран').not.toContain('ГЛЭМ-ОЧЕНЬ-ДЛИННОЕ-ИМЯ');
    expect(findSelect(c, 'Провайдер'), 'поздний ответ поднял форму настроек').toBeNull();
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
    expect(findSelect(c, 'Провайдер'), 'устаревший ответ поднял форму настроек').toBeNull();
  });
});
