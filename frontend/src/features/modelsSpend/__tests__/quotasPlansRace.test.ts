// R-К2, п.2: устаревший load не должен перезаписывать успешную мутацию.
// applyPlans/plansForbidden в QuotasTab обязаны поднимать счётчик запросов, как любой
// новый запрос: ответ load, начатого до сохранения, старше свежего среза и отбрасывается
// applyPlanResult (plans.ts).
//
// Сценарий — реальный путь диалога: первый load → ответ (карточка-заглушка плана
// подписки без снимков видна в сетке) → «Изменить план» → 409 → onReload
// перечитывает (load в полёте) → сохранение (срез B применён) → поздний ответ
// перечитки (срез A) → UI остаётся на B.
//
// Мутации этого прогона (вывод — в отчёт задачи):
// (1) снять `++plansSeqRef.current` в applyPlans → «поздний ответ load не откатывает»
//     краснеет: UI вернулся бы к «GLM-старый»;
// (2) то же в plansForbidden → «403 после сохранения» краснеет: forbidden вернулся бы
//     устаревшим 403-ответом, хотя его запрос старше сохранения.

import { act, createElement } from 'react';
import type { Root } from 'react-dom/client';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  mount, installFakeDom, uninstallFakeDom, textNodes, reactProps,
} from '../../../components/chat/__tests__/fakeDom';

const { request, dialogHolder } = vi.hoisted(() => ({
  request: vi.fn(),
  dialogHolder: { props: null as null | Record<string, unknown> },
}));

// Окружение node не несёт localStorage: хук режима ленты (Ф3) читает ключи напрямую.
// Сцена проверяет ПОЛНУЮ карточку (кнопки плана в секции оплаты) — режим ленты по
// умолчанию compact, сеем full до монтирования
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
// Диалог — заглушка, держащая props: проверяется гонка QuotasTab, не диалог настройки
vi.mock('../ProviderPaymentDialog', () => ({
  __esModule: true,
  ProviderPaymentDialog: (props: Record<string, unknown>) => { dialogHolder.props = props; return null; },
}));

import { QuotasTab } from '../QuotasTab';
import type { PlanForecastDto, PlansResponse } from '../../spend/types';

type Node = ReturnType<typeof mount>['container'];

const ME = { userId: 'u1', username: 'an', role: 'admin' };

// План подписки без снимков: карточка-заглушка «Нет снимков квоты.» в единой сетке
// (Ф2) — её секция оплаты и есть вход в диалог плана
const plan = (displayName: string): PlanForecastDto => ({
  kind: 'subscription', key: 'glm', displayName, hasPlan: true,
  unit: 'money', currency: 'USD', amount: 10, period: 'month',
  nextPaymentDate: '2026-12-10', limit: 100, autoRenew: true,
  remaining: 40, remainingAsOf: '2026-11-20', rateDays: 7, avgDays: 7,
});
const slice = (displayName: string): PlansResponse => ({
  analyticsAvailable: true, plans: [plan(displayName)], candidates: [],
});

type Gate = { p: Promise<unknown>; resolve: (v: unknown) => void; reject: (e: unknown) => void };
function gate(): Gate {
  let resolve!: (v: unknown) => void; let reject!: (e: unknown) => void;
  const p = new Promise<unknown>((res, rej) => { resolve = res; reject = rej; });
  return { p, resolve, reject };
}

let plansGates: Gate[] = [];
let plansCallCount = 0;

beforeEach(() => {
  dialogHolder.props = null;
  plansGates = [];
  plansCallCount = 0;
  request.mockReset();
  request.mockImplementation((url: string) => {
    if (url === '/auth/me') return Promise.resolve(ME);
    if (url === '/usage/plans') {
      const g = gate();
      plansGates.push(g);
      return g.p;
    }
    // Всё остальное (usage, spend, settings, claude-cli) — отказ: consumers' catch'и
    // штатные, полоса планов от них не зависит
    return Promise.reject(new Error('offline'));
  });
});

const roots: Root[] = [];
function renderTab(): Node {
  installFakeDom();
  lsStore.set('spend-cards-mode', 'full');
  const { root, container } = mount(createElement(QuotasTab, { onClose: () => {} }));
  roots.push(root);
  return container;
}

async function settle(times = 20): Promise<void> {
  for (let i = 0; i < times; i++) await act(async () => { await Promise.resolve(); });
}

const joined = (c: Node): string => textNodes(c).map(t => t.trim()).filter(Boolean).join(' ');

// Кнопка по её тексту: текст → ближайший BUTTON-предок → его onClick из reactProps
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

const dialog = () => dialogHolder.props as {
  onAppliedPlans: (resp: PlansResponse) => void;
  onForbidden: () => void;
  onReload: () => void;
};

// Сценарий до момента сохранения: первый load отвечен, диалог открыт, перечитка в полёте
async function openDialogWithPendingReload(c: Node): Promise<Gate> {
  await settle();
  expect(request.mock.calls.some(([u]) => u === '/usage/plans')).toBe(true);
  plansGates[0].resolve(slice('GLM-старый'));
  await settle();
  expect(joined(c)).toContain('GLM-старый');
  clickByText(c, 'Изменить план');
  await settle();
  expect(dialogHolder.props).toBeTruthy();
  dialog().onReload(); // 409-путь диалога: перечитать с серверных updatedAt
  await settle();
  expect(plansGates.length).toBe(2);
  return plansGates[1];
}

afterEach(() => {
  for (const root of roots.splice(0)) void root.unmount();
  uninstallFakeDom();
});

describe('QuotasTab · гонка load и мутации (R-К2)', () => {
  it('поздний ответ load, начатого до сохранения, не откатывает свежий срез', async () => {
    const c = renderTab();
    const stale = await openDialogWithPendingReload(c);
    dialog().onAppliedPlans(slice('GLM-новый'));
    await settle();
    expect(joined(c)).toContain('GLM-новый');

    stale.resolve(slice('GLM-старый')); // ответ перечитки приходит ПОСЛЕ сохранения
    await settle();
    expect(joined(c)).toContain('GLM-новый');
    expect(joined(c)).not.toContain('GLM-старый');
  });

  it('403 после сохранения тоже поднимает счётчик: устаревший load не возвращает карточку', async () => {
    const c = renderTab();
    const stale = await openDialogWithPendingReload(c);
    dialog().onForbidden(); // 403: блоки скрыты — карточка-заглушка плана уходит из сетки
    await settle();
    expect(joined(c)).not.toContain('GLM-старый');

    stale.resolve(slice('GLM-старый')); // поздний 200-ответ старше сохранения
    await settle();
    expect(joined(c)).not.toContain('GLM-старый');
  });
});
