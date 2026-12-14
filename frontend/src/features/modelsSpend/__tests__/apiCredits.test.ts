// «API-кредиты» на поверхности карточки (хотфикс SUB-2KEY §3) и карточки планов
// без живого источника в полосе квот (§2 — детально в gridPlaceholders.test.ts).
//
// Два слоя проверки:
// 1. ЧИСТАЯ функция apiCreditsView (plans.ts): текст и валюта только из записи
//    ручного остатка (remainingSource="manual"), без выдуманных чисел и валюты;
// 2. Монтирование QuotasTab (fakeDom): строка живёт на ПОВЕРХНОСТИ карточки
//    (видна и в компактном режиме — дефолт ленты), только записям с
//    hasFallbackApiKey и только админу.
//
// Мутации этого прогона (вывод — в отчёт задачи):
// (1) в apiCreditsView убрать гард `remainingSource !== 'manual'` →
//     «нет записи — не внесены» краснеет: баланс/расчётный стали бы записью;
// (2) в QuotasTab убрать гард `sub.hasFallbackApiKey` →
//     «легаси без резервного ключа — строки нет» краснеет: строка про резерв
//     появилась бы у записей, у которых резерва нет.

import { act, createElement } from 'react';
import type { Root } from 'react-dom/client';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  mount, installFakeDom, uninstallFakeDom, textNodes,
} from '../../../components/chat/__tests__/fakeDom';

const { request } = vi.hoisted(() => ({ request: vi.fn() }));

// Окружение node не несёт localStorage: хук режима ленты читает ключи напрямую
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
import { apiCreditsView } from '../plans';
import { loadModels } from '../../../lib/models';
import type { PlanForecastDto, PlansResponse, SubscriptionUsage } from '../../spend/types';

const NBSP = String.fromCharCode(0xA0);
const ME_ADMIN = { userId: 'u1', username: 'an', role: 'admin' };
const ME_USER = { userId: 'u2', username: 'view', role: 'user' };

const subCard = (over: Partial<SubscriptionUsage> = {}): SubscriptionUsage => ({
  snapshots: [], name: 'Claude 1', tier: 'Max 20×', inRotation: true, utilization: 0.4,
  ...over,
});

const planRow = (over: Partial<PlanForecastDto> = {}): PlanForecastDto => ({
  kind: 'subscription', key: 'claude-1', displayName: 'Claude 1', hasPlan: true,
  unit: 'quota', currency: 'USD', amount: null, autoRenew: true,
  ...over,
});

// === Часть 1. Чистая функция apiCreditsView ===

describe('apiCreditsView — строка «API-кредиты» (хотфикс SUB-2KEY §3)', () => {
  const TODAY = new Date(2026, 11, 14); // 14 дек. 2026, локальные часы

  it('ручная запись с валютой и датой — сумма и «на ДАТУ»', () => {
    const v = apiCreditsView(
      planRow({ remaining: 50, remainingSource: 'manual', remainingAsOf: '2026-12-10' }), TODAY);
    expect(v).toEqual({ entered: true, valueText: `50${NBSP}$`, asOfText: 'на 10 дек.' });
  });

  it('без валюты в записи сумма — «—»: валюта не выдумывается', () => {
    const v = apiCreditsView(
      planRow({ remaining: 50, remainingSource: 'manual', currency: null }), TODAY);
    expect(v.entered).toBe(true);
    expect(v.valueText).toBe('—');
    expect(v.asOfText).toBeUndefined();
  });

  it('нет записи — «не внесены»: плана нет, остатка нет, источник не manual', () => {
    expect(apiCreditsView(undefined, TODAY)).toEqual({ entered: false, valueText: 'не внесены' });
    expect(apiCreditsView(planRow(), TODAY).entered).toBe(false);
    expect(apiCreditsView(planRow({ remaining: 50, remainingSource: 'balance' }), TODAY).entered).toBe(false);
    expect(apiCreditsView(planRow({ remaining: null, remainingSource: 'manual' }), TODAY).entered).toBe(false);
  });
});

// === Часть 2. Монтирование QuotasTab ===

type Scene = { me?: typeof ME_ADMIN; sub?: SubscriptionUsage; plans?: PlanForecastDto[] };
let currentScene: Scene = {};

beforeEach(() => {
  request.mockReset();
  request.mockImplementation((url: string) => {
    if (url === '/auth/me') return Promise.resolve(currentScene.me ?? ME_ADMIN);
    // Каталог: kimi — в каталоге, но НЕ настроен (на проде пустой ApiKey, хотфикс §2).
    // claude-api в каталоге не существует — запись пула удалена
    if (url === '/models') return Promise.resolve({
      models: [],
      providers: {
        kimi: {
          provider: 'kimi', displayName: 'Kimi',
          supportsPlanMode: true, supportsCompact: true, supportsMcp: true,
          supportsEffort: true, supportsPermissionModes: true, supportsImages: true,
          supportsAgents: true, hasBalance: false, configured: false,
        },
      },
    });
    if (url === '/usage') return Promise.resolve({
      subscriptions: { 'claude-1': currentScene.sub ?? subCard({ hasFallbackApiKey: true }) },
    });
    if (url === '/usage/plans') {
      return Promise.resolve({
        analyticsAvailable: true,
        plans: currentScene.plans ?? [],
        candidates: [],
      } satisfies PlansResponse);
    }
    if (url === '/usage/provider-billing') return Promise.resolve({ providers: [] });
    // Остальное (claude-cli, spend) — отказ: consumers' catch'и штатные
    return Promise.reject(new Error('offline'));
  });
});

const roots: Root[] = [];
async function renderTab(mode: 'compact' | 'full' = 'full'): Promise<ReturnType<typeof mount>['container']> {
  installFakeDom();
  lsStore.set('spend-cards-mode', mode);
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

afterEach(() => {
  for (const root of roots.splice(0)) void root.unmount();
  uninstallFakeDom();
});

describe('QuotasTab · строка «API-кредиты» на поверхности карточки (хотфикс SUB-2KEY §3)', () => {
  it('запись с резервным ключом и ручная запись — строка видна в КОМПАКТНОМ виде (дефолт ленты)', async () => {
    currentScene = {
      sub: subCard({ hasFallbackApiKey: true }),
      plans: [planRow({ remaining: 50, remainingSource: 'manual', remainingAsOf: '2026-12-10' })],
    };
    const c = await renderTab('compact');
    await settle();
    const text = joined(c);
    expect(text).toContain('API-кредиты:');
    expect(text).toContain('50 $');
    expect(text).toContain('на 10 дек.');
    expect(text).not.toContain('не внесены');
  });

  it('запись с резервным ключом без записи — «не внесены» и кнопка «Внести» (полная карточка)', async () => {
    currentScene = { sub: subCard({ hasFallbackApiKey: true }), plans: [planRow()] };
    const c = await renderTab('full');
    await settle();
    const text = joined(c);
    expect(text).toContain('API-кредиты:');
    expect(text).toContain('не внесены');
    expect(text).toContain('Внести');
  });

  it('легаси-запись без резервного ключа — строки нет: про резерв она врала бы', async () => {
    currentScene = {
      sub: subCard({ hasFallbackApiKey: false }),
      plans: [planRow({ remaining: 50, remainingSource: 'manual', remainingAsOf: '2026-12-10' })],
    };
    const c = await renderTab('full');
    await settle();
    expect(joined(c)).not.toContain('API-кредиты');
  });

  it('не-админ — деньги не показываются: строки нет, plans не запрашиваются', async () => {
    currentScene = {
      me: ME_USER,
      sub: subCard({ hasFallbackApiKey: true }),
      plans: [planRow({ remaining: 50, remainingSource: 'manual', remainingAsOf: '2026-12-10' })],
    };
    const c = await renderTab('full');
    await settle();
    expect(joined(c)).not.toContain('API-кредиты');
    expect(request.mock.calls.some(([u]) => u === '/usage/plans')).toBe(false);
  });
});

describe('QuotasTab · план выключенного провайдера не рисует карточку (хотфикс SUB-2KEY §2)', () => {
  it('план kimi (configured=false) и план выбывшей подписки claude-api — карточек в полосе нет', async () => {
    currentScene = {
      sub: subCard({ hasFallbackApiKey: false }),
      plans: [
        { kind: 'provider', key: 'kimi', displayName: 'Kimi', hasPlan: true, unit: 'money', currency: 'USD', amount: 10, autoRenew: true },
        planRow({ key: 'claude-api', displayName: 'Claude API' }),
      ],
    };
    const c = await renderTab('full');
    await settle();
    const text = joined(c);
    // Осиротевшая карточка плана — с хинтом «Нет карточки аккаунта…» или «Провайдер
    // недоступен.»; чип «Все провайдеры» показывает Kimi всегда, поэтому судим по
    // тексту карточки, а не по имени
    expect(text).not.toContain('Нет карточки аккаунта');
    expect(text).not.toContain('Провайдер недоступен');
    // План claude-api (подписки в пуле нет) — карточки «Нет снимков квоты» больше нет
    expect(text).not.toContain('Claude API');
    expect(text).not.toContain('Нет снимков квоты');
  });
});