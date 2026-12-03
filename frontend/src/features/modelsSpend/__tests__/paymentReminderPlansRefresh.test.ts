// К4-rework2 (дефект 58061fc1, вердикт QA 41a8e24e): после успешной мутации плана в разделе
// полоса-напоминание перечитывается внеочередно и скрывается, если повода больше нет.
// Раньше она обновлялась только своим подтверждением, интервалом 15 минут или
// visibilitychange — после save/close/delete в «Расходе» висело старое «Оплата завтра».
//
// Сценарий — реальный путь раздела: QuotasTab + настоящая полоса в одном дереве (тот же
// канал, что на экране): первая load → полоса «Оплата завтра» → «Изменить» → успешный
// onApplied диалога (путь save/close/delete, QuotasTab.applyPlans) → повторный запрос
// scope=reminder → пустой due → полосы нет.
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
// Каталог не догружается: cliProviderKeys() пуст — провайдер-запросы не уходят вовсе
vi.mock('../../../lib/models', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../../lib/models')>();
  return { ...orig, loadModels: vi.fn(async () => {}), useModels: () => [] };
});
// Диалог — заглушка, держащая props: проверяется сигнал после успешного onApplied,
// не редактор плана (тот же приём, что quotasPlansRace.test.ts)
vi.mock('../PlanEditorDialog', () => ({
  __esModule: true,
  PlanEditorDialog: (props: Record<string, unknown>) => { dialogHolder.props = props; return null; },
}));

import { QuotasTab } from '../QuotasTab';
import { PaymentReminderBar } from '../PaymentReminderBar';
import type { PlanForecastDto, PlansResponse, ReminderDue, ReminderResponse } from '../../spend/types';

type Node = ReturnType<typeof mount>['container'];

const ME = { userId: 'u1', username: 'an', role: 'admin' };
const REMINDER_URL = '/usage/plans?scope=reminder';
const AS_OF = '2026-12-03T12:00:00Z';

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
    if (url === '/usage/plans') return Promise.resolve(sliceOf());
    if (url === REMINDER_URL) {
      const g = gate();
      reminderGates.push(g);
      return g.p;
    }
    // Всё остальное (usage, spend, settings, claude-cli) — отказ: consumers' catch'и
    // штатные и на профиле проверки (полоса планов и полоса напоминания от них не зависят)
    return Promise.reject(new Error('offline'));
  });
});

const roots: Root[] = [];
function renderScene(): Node {
  installFakeDom();
  // Десктопная ветка полосы (не мобильная): полная ширина окна — как в paymentReminderRoleGate.test.ts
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

const joined = (c: Node): string => textNodes(c).map(t => t.trim()).filter(Boolean).join(' ');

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
  walk(c);
  const p = reactProps(btn!) as { onClick?: (e: unknown) => void };
  act(() => { p.onClick!(undefined); });
}

const barNode = (c: Node) => findNodeByAttr(c, 'data-testid', 'payment-reminder');
const dialog = () => dialogHolder.props as { onApplied: (resp: PlansResponse) => void };

afterEach(() => {
  for (const root of roots.splice(0)) void root.unmount();
  uninstallFakeDom();
});

describe('К4-rework2: полоса перечитывается после мутации плана в разделе', () => {
  it('успешный onApplied → повторный scope=reminder → пустой due → полосы нет', async () => {
    const c = renderScene();
    await settle();

    // Фаза «до»: полоса на первом ответе — «Оплата завтра» (пара non-vacuous:
    // без этой фазы «полосы нет» после мутации проходила бы и при пустом экране)
    expect(reminderCalls()).toBe(1);
    reminderGates[0].resolve(reminderResp([dueTomorrow]));
    await settle();
    expect(barNode(c), 'полоса не показана до мутации').not.toBeNull();
    expect(joined(c)).toContain('Оплата завтра');

    // Путь диалога: «Изменить» → успешный mutating-ответ (save/close/delete — все
    // идут через onApplied → QuotasTab.applyPlans)
    clickByText(c, 'Изменить');
    await settle();
    expect(dialogHolder.props, 'диалог не открылся').toBeTruthy();
    dialog().onApplied(sliceOf());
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
