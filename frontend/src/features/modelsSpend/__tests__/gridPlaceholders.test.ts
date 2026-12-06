// Ф2 · сетка карточек без полос: заглушки и пустое состояние.
//
// Два слоя проверки:
// 1. ЧИСТАЯ функция gridPlaceholders (plans.ts) — список заглушек производен от
//    трёх срезов (/usage, /usage/plans, /usage/provider-billing) и собственного
//    состояния не вводит. Критерии задачи: планы не ответили → заглушек нет;
//    планы ответили пустым списком → осиротевших заглушек нет.
// 2. Монтирование QuotasTab (fakeDom): денежный CLI-провайдер рендерится карточкой
//    со строкой кошелька и ссылкой пополнения в раскрытии (плитка «Деньги» снята,
//    факты не потеряны); до ответа планов карточка не помечается «без плана».
//
// Мутации этого прогона (вывод — в отчёт задачи):
// (1) в gridPlaceholders убрать гард `if (!opts.plansKnown) return []` →
//     «планы не ответили» краснеет: заглушка появилась бы до ответа;
// (2) в QuotasTab в денежной ветке не класть money.topupUrl →
//     «ссылка пополнения» краснеет: ссылка бы пропала вместе с плиткой.

import { act, createElement } from 'react';
import type { Root } from 'react-dom/client';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  mount, installFakeDom, uninstallFakeDom, textNodes, reactProps,
} from '../../../components/chat/__tests__/fakeDom';

const { request } = vi.hoisted(() => ({ request: vi.fn() }));

// Окружение node не несёт localStorage: хук режима ленты (Ф3) читает ключи напрямую.
// Сцена проверяет ПОЛНУЮ карточку (кошелёк, хинт-строки) — режим ленты по умолчанию
// compact, сеем full до монтирования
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
import { gridPlaceholders, placeholderHint } from '../plans';
import { loadModels } from '../../../lib/models';
import type { PlanCandidateDto, PlanForecastDto, PlansResponse } from '../../spend/types';

// === Часть 1. Чистая функция списка заглушек ===

const provPlan = (over: Partial<PlanForecastDto> = {}): PlanForecastDto => ({
  kind: 'provider', key: 'glm', displayName: 'GLM', hasPlan: true,
  unit: 'money', currency: 'USD', amount: 10, autoRenew: true,
  ...over,
});
const subPlan = (over: Partial<PlanForecastDto> = {}): PlanForecastDto => ({
  kind: 'subscription', key: 'max5x', displayName: 'Max 5×', hasPlan: true,
  unit: 'quota', currency: null, amount: null, autoRenew: true,
  ...over,
});
const subCand = (over: Partial<PlanCandidateDto> = {}): PlanCandidateDto => ({
  kind: 'subscription', key: 'work', displayName: 'Рабочая', ...over,
});

// Карточка есть у deepseek; у glm и work — нет. Провайдеры deepseek и glm каталогу
// известны, kimi — выбыл
const opts = (over: Partial<Parameters<typeof gridPlaceholders>[0]> = {}) => ({
  plansKnown: true,
  providerPlans: [] as PlanForecastDto[],
  subscriptionPlans: [] as PlanForecastDto[],
  candidates: [] as PlanCandidateDto[],
  hasProviderCard: (p: PlanForecastDto) => p.key === 'deepseek',
  hasProvider: (providerKey: string) => providerKey === 'deepseek' || providerKey === 'glm' || providerKey === 'claude',
  hasSubCard: (k: string) => k === 'max5x',
  ...over,
});

describe('gridPlaceholders — список заглушек сетки (Ф2)', () => {
  it('планы не ответили — заглушек нет: ни осиротевших планов, ни кандидатов', () => {
    const list = gridPlaceholders(opts({
      plansKnown: false,
      providerPlans: [provPlan()],
      subscriptionPlans: [subPlan({ key: 'ghost' })],
      candidates: [subCand()],
    }));
    expect(list).toEqual([]);
  });

  it('планы ответили пустым списком — осиротевших заглушек нет', () => {
    const list = gridPlaceholders(opts({ providerPlans: [], subscriptionPlans: [], candidates: [] }));
    expect(list).toEqual([]);
  });

  it('план провайдера без карточки → orphanPlan с именем плана', () => {
    const list = gridPlaceholders(opts({ providerPlans: [provPlan()] }));
    expect(list).toHaveLength(1);
    expect(list[0].kind).toBe('orphanPlan');
    expect(list[0].name).toBe('GLM');
    expect(list[0].plan?.key).toBe('glm');
  });

  it('план провайдера с карточкой → заглушки нет (план живёт в карточке)', () => {
    const list = gridPlaceholders(opts({ providerPlans: [provPlan({ key: 'deepseek' })] }));
    expect(list).toEqual([]);
  });

  it('план аккаунта без карточки при известном провайдере — «Нет карточки аккаунта…»', () => {
    const list = gridPlaceholders(opts({ providerPlans: [provPlan({ key: 'glm#2', providerKey: 'glm' })] }));
    expect(list).toHaveLength(1);
    expect(list[0].providerGone).toBe(false);
    expect(placeholderHint(list[0])).toBe(
      'Нет карточки аккаунта — по нему не пришли окна и баланс. План сохранён: дату и сумму оплаты показываем.',
    );
  });

  it('план выбывшего провайдера — «Провайдер недоступен.»', () => {
    const list = gridPlaceholders(opts({ providerPlans: [provPlan({ key: 'kimi#2', providerKey: 'kimi' })] }));
    expect(list).toHaveLength(1);
    expect(list[0].providerGone).toBe(true);
    expect(placeholderHint(list[0])).toBe('Провайдер недоступен.');
  });

  it('карточка одного аккаунта не закрывает заглушку другого: соединение по точному ключу', () => {
    const list = gridPlaceholders(opts({ providerPlans: [provPlan({ key: 'deepseek#2', providerKey: 'deepseek' })] }));
    expect(list).toHaveLength(1);
    expect(list[0].kind).toBe('orphanPlan');
    expect(list[0].key).toBe('deepseek#2');
  });

  it('план подписки без снимков → noSnapshots; план с карточкой — без заглушки', () => {
    const list = gridPlaceholders(opts({ subscriptionPlans: [subPlan({ key: 'ghost' }), subPlan()] }));
    expect(list).toHaveLength(1);
    expect(list[0].kind).toBe('noSnapshots');
    expect(list[0].key).toBe('ghost');
  });

  it('кандидат подписки без карточки → candidate; кандидат-провайдер игнорируется', () => {
    const list = gridPlaceholders(opts({
      candidates: [subCand(), subCand({ kind: 'provider', key: 'kimi' }), subCand({ key: 'max5x' })],
    }));
    expect(list).toHaveLength(1);
    expect(list[0].kind).toBe('candidate');
    expect(list[0].key).toBe('work');
    expect(list[0].candidate?.displayName).toBe('Рабочая');
  });
});

// === Часть 2. Монтирование QuotasTab ===

const ME = { userId: 'u1', username: 'an', role: 'admin' };
const NBSP = String.fromCharCode(0xA0);

// Денежный провайдер: не квота (currency ≠ '%', окон нет), есть баланс.
// deepseek — с известным фронтом URL пополнения (TOPUP_URL)
const MONEY_BALANCE = {
  balance: {
    available: true, currency: 'USD', totalBalance: '12.34',
    asOf: new Date().toISOString(),
    grantedBalance: 2,
    keyLimit: { remaining: 5, total: 25 },
    spend: { daily: 1, weekly: 7, monthly: 30 },
  },
  snapshots: [],
};

type Gate = { p: Promise<unknown>; resolve: (v: unknown) => void; reject: (e: unknown) => void };
function gate(): Gate {
  let resolve!: (v: unknown) => void; let reject!: (e: unknown) => void;
  const p = new Promise<unknown>((res, rej) => { resolve = res; reject = rej; });
  return { p, resolve, reject };
}

let plansGates: Gate[] = [];

beforeEach(() => {
  plansGates = [];
  request.mockReset();
  request.mockImplementation((url: string) => {
    if (url === '/auth/me') return Promise.resolve(ME);
    // Каталог: deepseek — CLI-провайдер с балансом (без загрузившегося каталога
    // карточек не будет вовсе: cliProviderKeys() берёт их из _providers)
    if (url === '/models') return Promise.resolve({
      models: [{ value: 'deepseek-chat', displayName: 'DeepSeek Chat', provider: 'deepseek' }],
      providers: {
        deepseek: {
          provider: 'deepseek', displayName: 'DeepSeek',
          supportsPlanMode: true, supportsCompact: true, supportsMcp: true,
          supportsEffort: true, supportsPermissionModes: true, supportsImages: true,
          supportsAgents: true, hasBalance: true, configured: true,
        },
      },
    });
    if (url === '/usage') return Promise.resolve({ subscriptions: {} });
    if (url === '/usage/plans') {
      const g = gate();
      plansGates.push(g);
      return g.p;
    }
    // Настройка оплаты: строка deepseek есть — секция оплаты и кошелёк включаются
    if (url === '/usage/provider-billing') return Promise.resolve({
      providers: [{ key: 'deepseek', displayName: 'DeepSeek', connected: true, model: 'usage', updatedAt: null, suggestion: null }],
    });
    if (url === '/providers/deepseek/usage') return Promise.resolve(MONEY_BALANCE);
    // Остальное (settings, claude-cli, spend) — отказ: consumers' catch'и штатные
    return Promise.reject(new Error('offline'));
  });
});

const roots: Root[] = [];
async function renderTab(): Promise<ReturnType<typeof mount>['container']> {
  installFakeDom();
  lsStore.set('spend-cards-mode', 'full');
  (globalThis as { window: { innerWidth?: number } }).window.innerWidth = 1280;
  // Каталог — до монтирования: QuotasTab считает cliProviderKeys() один раз (useMemo [])
  await act(async () => { await loadModels(); });
  const { root, container } = mount(createElement(QuotasTab, { onClose: () => {} }));
  roots.push(root);
  return container;
}

async function settle(times = 20): Promise<void> {
  for (let i = 0; i < times; i++) await act(async () => { await Promise.resolve(); });
}

type Node = ReturnType<typeof mount>['container'];
const joined = (c: Node): string =>
  textNodes(c).map(t => t.trim()).filter(Boolean).join(' ').split(NBSP).join(' ');

// Клик по карточке: от текстового узла вверх до предка с role="button" (раскрываемая
// карточка ProviderCard) и его onClick
function clickCard(c: Node, text: string): void {
  let target: Node | null = null;
  const walk = (x: Node) => {
    if (target) return;
    if (x.nodeType === 3 && x.nodeValue?.includes(text)) { target = x; return; }
    for (const ch of x.childNodes) walk(ch);
  };
  walk(c);
  expect(target, `текст «${text}» на экране`).toBeTruthy();
  let card: Node | null = null;
  for (let n = target!.parentElement; n; n = n.parentElement) {
    if (reactProps(n)?.role === 'button') { card = n; break; }
  }
  expect(card, 'карточка раскрывается').toBeTruthy();
  act(() => { (reactProps(card!) as { onClick?: () => void }).onClick!(); });
}

afterEach(() => {
  for (const root of roots.splice(0)) void root.unmount();
  uninstallFakeDom();
});

describe('QuotasTab · денежный провайдер — карточка вместо плитки «Деньги» (Ф2)', () => {
  it('карточка со строкой кошелька; ссылка пополнения и факты — в раскрытии рядом с кабинетом', async () => {
    const c = await renderTab();
    await settle();
    plansGates[0].resolve({ analyticsAvailable: true, plans: [], candidates: [] } satisfies PlansResponse);
    await settle();

    // Сумма кошелька — на поверхности карточки (строка кошелька, не плитка)
    expect(joined(c)).toContain('Кошелёк провайдера');
    expect(joined(c)).toContain(`12.34${NBSP}$`.split(NBSP).join(' '));
    // Лейн «Деньги» снят: заголовок был отдельным текстовым узлом (KPI-лента
    // «Деньги на счетах» остаётся по постановке — её не трогаем)
    expect(textNodes(c).some(t => t.trim() === 'Деньги')).toBe(false);

    // Раскрытие: факты плитки не потеряны + ссылка пополнения рядом с кабинетом
    clickCard(c, 'DeepSeek');
    await settle();
    const text = joined(c);
    expect(text).toContain('Лимит ключа: осталось 5 $ из 25 $');
    expect(text).toContain('Из них 2 $ подарочных');
    expect(text).toContain('Расход за неделю: 7 $');
    expect(text).toContain('Пополнить');
    expect(text).toContain('кабинет DeepSeek');
  });

  it('планы не ответили — карточка без статуса плана: ни «План не задан», ни заглушек', async () => {
    const c = await renderTab();
    await settle();
    // Гейт планов не разрешён: карточка готова (баланс пришёл), статус плана — неизвестен
    expect(request.mock.calls.some(([u]) => u === '/usage/plans')).toBe(true);
    const text = joined(c);
    expect(text).toContain('DeepSeek');
    expect(text).not.toContain('План не задан');
    expect(text).not.toContain('Провайдер недоступен');
  });

  it('планы ответили пустым списком — осиротевших заглушек нет', async () => {
    const c = await renderTab();
    await settle();
    plansGates[0].resolve({ analyticsAvailable: true, plans: [], candidates: [] } satisfies PlansResponse);
    await settle();
    // Осиротевших заглушек нет. «Задать план» на карточке deepseek остаётся —
    // это вход секции оплаты (Ф1), не заглушка кандидата
    expect(joined(c)).not.toContain('Провайдер недоступен');
  });

  it('план провайдера без карточки — пунктирная заглушка «Провайдер недоступен» с «Удалить план»', async () => {
    const c = await renderTab();
    await settle();
    plansGates[0].resolve({
      analyticsAvailable: true,
      plans: [provPlan({ key: 'kimi', displayName: 'Kimi', reason: 'billing_key_gone', requiresConfirmation: true })],
      candidates: [],
    } satisfies PlansResponse);
    await settle();
    const text = joined(c);
    expect(text).toContain('Kimi');
    expect(text).toContain('Провайдер недоступен');
    expect(text).toContain('Удалить план');
  });
});