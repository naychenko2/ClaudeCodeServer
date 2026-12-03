// W2-К1: настройка «модель оплаты провайдера» — админский гейт, диалог предложения и
// конкурентность (макет spend-plans.md «Г · Волна 2»; критерии К1 с1–с2, с4).
//
// Что проверяется живым сценарием QuotasTab + настоящего ProviderBillingDialog:
// 1. без роли админские запросы (/usage/plans, /usage/provider-billing) не уходят вовсе;
// 2. открытие, просмотр предложения и «Назад»/«Отмена» дают ровно ноль PUT;
// 3. первый явный выбор показывает предупреждение об откате; сам выбор ничего не пишет;
// 4. неподключённому провайдеру модель выбирается, плана и баланса в диалоге нет;
// 5. предложение «По расходу» к датированному плану показывает под строкой то же
//    предупреждение о полях старого плана (макет spend-plans.md:257); «Подписка» к нему —
//    нет;
// 6. частичный отказ группового применения: «Повторить» сначала перечитывает срез,
//    затем шлёт только несохранённые строки;
// 7. 409 — «Модель оплаты уже изменена» + «Перечитать настройки», без автоповтора;
// 8. LateBillingResponse_AfterLogout_Ignored — два ответа в обратном порядке и выход
//    во время запроса: ни админских данных на экран (диалог держит актуальную модель),
//    ни возврата данных в кэш (полоса не перечитывается поздним сигналом).
//
// Мутации этого прогона (вывод — в отчёт задачи):
// (1) снять гейт shouldLoadPlans в подписке loadBilling (QuotasTab.tsx) →
//     «без роли нет админских запросов» красный: /usage/provider-billing уходит не-админу;
// (2) убрать Notice с ROLLBACK_WARNING в ProviderBillingDialog.tsx →
//     «первый явный выбор показывает предупреждение» красный;
// (3) в ProviderBillingDialog «Повторить» отправлять сразу по текущему slice, без
//     onReload и ожидания свежего среза (retryFailed: сразу applySuggestions) →
//     «повтор перечитывает и шлёт только несохранённые» красный: PUT идёт до второго GET;
// (4) не поднимать adminSessionEpoch в onLogoutReset (QuotasTab.tsx) →
//     LateBillingResponse…AfterLogout красный: поздний ответ завершённой сессии
//     применился бы к живой вкладке (диалог показал бы «По расходу») и поднял бы
//     перечитывание полосы и кэш.
// (5) снять проверку поколения (respSeq !== currentSeq) в applyBillingResult (plans.ts) →
//     «два ответа в обратном порядке» красный: поздний ответ устаревшей перечитки
//     вернул бы на экран срез A («Подписка»), откатив уже применённый успешный срез B.
// (6) в шаге предложения передавать в changeNoticeText выдуманный from вместо r.model
//     (ProviderBillingDialog.tsx) → «предложение usage показывает предупреждение»
//     красный: from всегда 'usage', то же to — предупреждения нет вовсе.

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
// Каталог не догружается: cliProviderKeys() пуст — провайдер-запросы не уходят вовсе
vi.mock('../../../lib/models', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../../lib/models')>();
  return { ...orig, loadModels: vi.fn(async () => {}), useModels: () => [] };
});

import { QuotasTab } from '../QuotasTab';
import { PaymentReminderBar } from '../PaymentReminderBar';
import { ROLLBACK_WARNING } from '../plans';
import { runLogoutResets } from '../../../lib/logoutReset';
import type {
  PlanForecastDto, PlansResponse, ProviderBillingRowDto, ProviderBillingSliceDto, ReminderDue, ReminderResponse,
} from '../../spend/types';

type Node = ReturnType<typeof mount>['container'];

const ADMIN = { userId: 'u1', username: 'an', role: 'admin' };
const PLANS_URL = '/usage/plans';
const REMINDER_URL = '/usage/plans?scope=reminder';
const BILLING_URL = '/usage/provider-billing';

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
let putGates: Record<string, Gate[]> = {};
let plansGates: Gate[] = [];
let reminderGates: Gate[] = [];

const calls = (url: string) => request.mock.calls.filter(([u]) => u === url).length;
const putCalls = () => request.mock.calls.filter(([, o]) => (o as { method?: string })?.method === 'PUT').length;
const httpErr = (status: number, error = 'boom') => Object.assign(new Error(error), { status, body: { error } });

function route(me: unknown) {
  request.mockImplementation((url: string) => {
    if (url === '/auth/me') return Promise.resolve(me);
    if (url === PLANS_URL) { const g = gate(); plansGates.push(g); return g.p; }
    if (url === REMINDER_URL) { const g = gate(); reminderGates.push(g); return g.p; }
    if (url === BILLING_URL) { const g = gate(); billingGates.push(g); return g.p; }
    if (typeof url === 'string' && url.startsWith(`${BILLING_URL}/`)) {
      const key = decodeURIComponent(url.slice(BILLING_URL.length + 1));
      const g = gate(); (putGates[key] ??= []).push(g); return g.p;
    }
    // Всё остальное (usage, spend, settings, claude-cli, providers) — отказ: consumers'
    // catch'и штатные; админские полосы и диалог от них не зависят
    return Promise.reject(new Error('offline'));
  });
}

const roots: Root[] = [];
function renderScene(): Node {
  installFakeDom();
  (globalThis as { window: { innerWidth?: number } }).window.innerWidth = 1280;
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

async function openBillingDialog(c: Node): Promise<void> {
  clickByText(c, 'Настроить модель оплаты');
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

describe('W2-К1: гейт роли и диалог предложения', () => {
  it('без роли админских запросов нет вовсе — ни планов, ни настроек', async () => {
    route({ userId: 'u2', username: 'guest', role: 'user' });
    const c = renderScene();
    await settle();
    expect(calls(PLANS_URL), 'плановый запрос ушёл не-админу').toBe(0);
    expect(calls(BILLING_URL), 'запрос настроек ушёл не-админу').toBe(0);
    expect(hasButton(c, 'Настроить модель оплаты')).toBe(false);
  });

  it('открытие, просмотр предложения, «Назад» и «Отмена» — ноль PUT', async () => {
    const c = renderScene();
    await settle();
    plansGates[0].resolve(plansOf());
    billingGates[0].resolve(sliceOf([row({ suggestion: 'subscription' })]));
    await settle();

    await openBillingDialog(c);
    clickByText(c, 'Предложенные модели');
    await settle();
    expect(joined(c)).toContain('Подтвердите модели оплаты');
    expect(joined(c)).toContain('GLM');
    expect(putCalls(), 'просмотр предложения что-то записал').toBe(0);

    clickByText(c, 'Назад');
    await settle();
    expect(joined(c)).toContain('Модель оплаты провайдера');
    clickByText(c, 'Отмена');
    await settle();
    expect(joined(c), 'диалог не закрылся «Отменой»').not.toContain('Модель оплаты провайдера');
    expect(putCalls(), 'открытие/просмотр/отмена что-то записали').toBe(0);
  });

  it('первый явный выбор показывает предупреждение об откате; сам выбор ничего не пишет', async () => {
    const c = renderScene();
    await settle();
    plansGates[0].resolve(plansOf());
    billingGates[0].resolve(sliceOf([row()]));
    await settle();

    await openBillingDialog(c);
    selectTo(c, 'Провайдер', 'glm');
    await settle();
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
    const c = renderScene();
    await settle();
    plansGates[0].resolve(plansOf());
    billingGates[0].resolve(sliceOf([row({ key: 'deepseek', displayName: 'DeepSeek', connected: false })]));
    await settle();

    await openBillingDialog(c);
    selectTo(c, 'Провайдер', 'deepseek');
    await settle();
    expect(joined(c), '«Не подключён» не назван').toContain('Не подключён');
    expect(joined(c), 'подсказка про план после подключения не дана').toContain('План и баланс доступны после подключения');
    // ни плановых форм (дата оплаты — поле редактора плана, не настройки), ни запросов баланса
    expect(joined(c)).not.toContain('Дата следующей оплаты');
    const providerCalls = request.mock.calls.filter(([u]) => typeof u === 'string' && u.startsWith('/providers/')).length;
    expect(providerCalls, 'диалог запросил баланс').toBe(0);
    // модель выбрать и сохранить можно
    selectTo(c, 'Модель оплаты', 'usage');
    await settle();
    expect(hasButton(c, 'Сохранить модель')).toBe(true);
  });

  // П.2 доработки: у строк предложения model всегда null — предупреждение должно
  // считаться от неё (первая настройка к старому плану), а не от выдуманного 'usage'
  it('предложение «По расходу» к датированному плану показывает предупреждение о полях старого плана', async () => {
    const c = renderScene();
    await settle();
    plansGates[0].resolve({
      analyticsAvailable: true,
      plans: [
        planOf({ key: 'deepseek', displayName: 'DeepSeek' }),
        planOf({ key: 'kimi', displayName: 'Kimi' }),
      ],
      candidates: [],
    });
    billingGates[0].resolve(sliceOf([
      row({ key: 'deepseek', displayName: 'DeepSeek', suggestion: 'usage' }),
      row({ key: 'kimi', displayName: 'Kimi', suggestion: 'subscription' }),
    ]));
    await settle();

    await openBillingDialog(c);
    clickByText(c, 'Предложенные модели');
    await settle();
    // Ровно под строкой «usage» — те же поля датированного плана, что станут неактивными
    expect(joined(c), 'предложение usage без предупреждения о полях старого плана').toContain(
      'Дата оплаты, период, сумма, автопродление, лимит за период сохранятся, но не будут учитываться. Лимит подписки не станет балансом.',
    );
    // Контроль нетривиальности: «Подписка» к тому же датированному плану ничего не
    // выключает — предупреждение ровно одно, под строкой «usage»
    const warnCount = joined(c).split('сохранятся, но не будут учитываться').length - 1;
    expect(warnCount, 'предложение subscription тоже получило предупреждение').toBe(1);
    expect(putCalls(), 'просмотр предложения что-то записал').toBe(0);
  });

  it('частичный отказ: «Повторить» перечитывает срез и шлёт только несохранённые', async () => {
    const c = renderScene();
    await settle();
    plansGates[0].resolve(plansOf());
    billingGates[0].resolve(sliceOf([
      row({ suggestion: 'subscription' }),
      row({ key: 'kimi', displayName: 'Kimi', suggestion: 'subscription' }),
    ]));
    await settle();

    await openBillingDialog(c);
    clickByText(c, 'Предложенные модели');
    await settle();
    clickByText(c, 'Применить модели');
    await settle();
    expect(putGates['glm']?.length, 'первый PUT не ушёл').toBe(1);
    // glm сохраняется (свежий срез), kimi — отказ
    putGates['glm'][0].resolve(sliceOf([
      row({ model: 'subscription', updatedAt: '2026-12-03T12:00:00Z', suggestion: null }),
      row({ key: 'kimi', displayName: 'Kimi', suggestion: 'subscription' }),
    ]));
    await settle();
    expect(putGates['kimi']?.length, 'второй PUT не ушёл').toBe(1);
    putGates['kimi'][0].reject(httpErr(500, 'save_failed'));
    await settle();
    expect(joined(c), 'частичный отказ не назван по строкам').toContain('Сохранено');
    expect(joined(c)).toContain('Не удалось сохранить');

    // «Повторить»: сначала перечитывание (новый GET), и только по его приходе — PUT
    clickByText(c, 'Повторить');
    await settle();
    expect(calls(BILLING_URL), 'повтор не перечитал срез').toBe(2);
    expect(putGates['kimi']?.length, 'PUT ушёл до перечитывания').toBe(1);
    billingGates[1].resolve(sliceOf([
      row({ model: 'subscription', updatedAt: '2026-12-03T12:00:00Z' }),
      row({ key: 'kimi', displayName: 'Kimi', suggestion: 'subscription' }),
    ]));
    await settle();
    expect(putGates['kimi']?.length, 'несохранённая строка не отправлена').toBe(2);
    expect(putGates['glm']?.length, 'сохранённая строка ушла повторно').toBe(1);
    putGates['kimi'][1].resolve(sliceOf([
      row({ model: 'subscription', updatedAt: '2026-12-03T12:00:00Z' }),
      row({ key: 'kimi', displayName: 'Kimi', model: 'subscription', updatedAt: '2026-12-03T12:05:00Z', suggestion: null }),
    ]));
    await settle();
  });

  it('409 в одиночной записи: «Модель оплаты уже изменена» + «Перечитать настройки», без автоповтора', async () => {
    const c = renderScene();
    await settle();
    plansGates[0].resolve(plansOf());
    billingGates[0].resolve(sliceOf([row({ model: 'subscription', updatedAt: '2026-12-01T10:00:00Z' })]));
    await settle();

    await openBillingDialog(c);
    selectTo(c, 'Провайдер', 'glm');
    await settle();
    selectTo(c, 'Модель оплаты', 'usage');
    await settle();
    // смена сохранённой модели — «Подтвердить смену»
    clickByText(c, 'Подтвердить смену');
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
  const openPlanEditor = async (c: Node): Promise<void> => {
    clickByText(c, 'Изменить');
    await settle();
    expect(joined(c), 'редактор плана не открылся').toContain('План «GLM»');
  };

  it('контроль: действующий датированный план — «Оплачено — новый период» есть', async () => {
    const c = renderScene();
    await settle();
    plansGates[0].resolve(plansOf());
    billingGates[0].resolve(sliceOf([row({ model: 'subscription' })]));
    await settle();
    await openPlanEditor(c);
    expect(hasButton(c, 'Оплачено — новый период'), 'действующему плану нет подтверждения периода').toBe(true);
  });

  it('несовместимый (requiresConfirmation): причина названа в строке, подтверждения периода нет', async () => {
    const c = renderScene();
    await settle();
    plansGates[0].resolve({
      analyticsAvailable: true,
      plans: [planOf({ requiresConfirmation: true, reason: 'billing_unit_not_allowed' })],
      candidates: [],
    });
    billingGates[0].resolve(sliceOf([row({ model: 'subscription' })]));
    await settle();
    // Причина — серверная, в строке полосы (вердикт не подменяется клиентом)
    expect(joined(c), 'несовместимость не названа').toContain('единица не совпадает с моделью оплаты');
    await openPlanEditor(c);
    expect(hasButton(c, 'Оплачено — новый период'), 'несовместимому плану есть подтверждение периода').toBe(false);
  });

  it('план режима расхода: подтверждения периода нет даже с сохранённой моделью', async () => {
    const c = renderScene();
    await settle();
    plansGates[0].resolve({
      analyticsAvailable: true,
      plans: [planOf({ model: 'usage', modelVersion: '2026-12-03T12:00:00Z', nextPaymentDate: null, period: null, limit: 100, remaining: 40 })],
      candidates: [],
    });
    billingGates[0].resolve(sliceOf([row({ model: 'usage' })]));
    await settle();
    await openPlanEditor(c);
    expect(hasButton(c, 'Оплачено — новый период'), 'режиму расхода есть подтверждение периода').toBe(false);
  });
});

describe('W2-К1 с4: LateBillingResponse_AfterLogout_Ignored', () => {
  // Порядок ответов меряется тем же механизмом, что и гонка планов (quotasPlansRace):
  // ответ на устаревший запрос (seq разошёлся) отбрасывается applyBillingResult целиком.
  // Гонка строится реальным путём диалога: 409 → «Перечитать настройки» (GET в полёте)
  // → успешное подтверждение (срез B применён, его seq поднят) → поздний ответ
  // перечитки (срез A) → экран остаётся на B.
  it('два ответа в обратном порядке: устаревший срез не возвращает прежнюю модель на экран', async () => {
    const c = renderScene();
    await settle();
    plansGates[0].resolve(plansOf());
    // GET#1 (с mount): срез A — «Подписка» с версией 01.12
    billingGates[0].resolve(sliceOf([row({ model: 'subscription', updatedAt: '2026-12-01T10:00:00Z' })]));
    await settle();

    // Первая попытка — 409; «Перечитать настройки» поднимает GET#2, он остаётся в полёте
    await openBillingDialog(c);
    selectTo(c, 'Провайдер', 'glm');
    await settle();
    selectTo(c, 'Модель оплаты', 'usage');
    await settle();
    clickByText(c, 'Подтвердить смену');
    await settle();
    expect(putGates['glm']?.length, 'первый PUT не ушёл').toBe(1);
    putGates['glm'][0].reject(httpErr(409, 'billing_conflict'));
    await settle();
    clickByText(c, 'Перечитать настройки');
    await settle();
    expect(calls(BILLING_URL), 'перечитка не ушла').toBe(2);

    // Пока перечитка в полёте — вторая попытка подтверждается: срез B («По расходу»,
    // 03.12) применён и поднял счётчик — ответ GET#2 стал устаревшим
    clickByText(c, 'Подтвердить смену');
    await settle();
    expect(putGates['glm']?.length, 'вторая попытка не ушла').toBe(2);
    putGates['glm'][1].resolve(sliceOf([row({ model: 'usage', updatedAt: '2026-12-03T12:00:00Z' })]));
    await settle();

    // Фаза «до»: диалог снова открыт — сохранённая модель из B
    await openBillingDialog(c);
    selectTo(c, 'Провайдер', 'glm');
    await settle();
    expect(selectValue(c, 'Модель оплаты'), 'срез B не применился').toBe('usage');

    // Поздний ответ устаревшей перечитки (срез A) — молча: ни модель, ни её версия
    billingGates[1].resolve(sliceOf([row({ model: 'subscription', updatedAt: '2026-12-01T10:00:00Z' })]));
    await settle();
    expect(selectValue(c, 'Модель оплаты'), 'устаревший срез вернулся на экран').toBe('usage');
    expect(joined(c), 'устаревшая версия вернулась на экран').not.toContain('2026-12-01');
  });

  it('выход во время запроса: поздний ответ не возвращает админские данные на экран и в кэш', async () => {
    const c = renderScene();
    await settle();
    // фаза «до»: напоминание показано и записано в кэш владельца
    plansGates[0].resolve(plansOf());
    reminderGates[0].resolve(reminderResp([dueTomorrow]));
    await settle();
    expect(findNodeByAttr(c, 'data-testid', 'payment-reminder'), 'полосы нет до мутации').not.toBeNull();
    expect(joined(c)).toContain('Оплата завтра');
    // первый срез ответов не дал — диалог с скелетоном; «Повторить» поднимает GET#2
    billingGates[0].reject(httpErr(500, 'boom'));
    await settle();
    await openBillingDialog(c);
    clickByText(c, 'Повторить');
    await settle();
    expect(calls(BILLING_URL), 'второй запрос не ушёл').toBe(2);

    // Выход из аккаунта — пока второй запрос в полёте (App чистит storage и зовёт
    // runLogoutResets; здесь — тот же порядок)
    runLogoutResets();

    // Поздний ответ завершённой сессии: ни на экран (диалог остаётся на состоянии
    // ошибки — его список настроек не построился), ни сигнал полосе, ни в кэш
    billingGates[1].resolve(sliceOf([row({ key: 'glm', displayName: 'ГЛЭМ-ОЧЕНЬ-ДЛИННОЕ-ИМЯ', model: 'usage', updatedAt: '2026-12-03T12:00:00Z' })]));
    await settle();
    expect(joined(c), 'поздний ответ вернул админские данные на экран').not.toContain('ГЛЭМ-ОЧЕНЬ-ДЛИННОЕ-ИМЯ');
    expect(findSelect(c, 'Провайдер'), 'поздний ответ поднял форму настроек').toBeNull();
    expect(calls(REMINDER_URL), 'поздний ответ поднял перечитывание полосы').toBe(1);
    expect(lsStore.size, 'данные владельца вернулись в хранилище').toBe(0);
    // Устаревший ответ (#1) — тоже молча: ни перечитывания, ни новой формы
    billingGates[0].resolve(sliceOf([row({ model: 'subscription', updatedAt: '2026-12-01T10:00:00Z' })]));
    await settle();
    expect(calls(REMINDER_URL), 'устаревший ответ поднял перечитывание').toBe(1);
    expect(findSelect(c, 'Провайдер'), 'устаревший ответ поднял форму настроек').toBeNull();
  });
});
