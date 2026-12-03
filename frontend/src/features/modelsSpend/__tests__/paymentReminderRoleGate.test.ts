// К4-rework (вердикт R-К4, п.2): гейт роли — СНАРУЖИ полосы: не-админ её не монтирует и
// запрос не делает. Раньше это держалось только двумя местами вставки (HubHeader.tsx:616,
// WorkspacePage.tsx:3006) без проверки. Здесь — тест на реальной вставке в шапке хаба:
// она живёт на каждом экране, поэтому именно она решает, увидит ли не-админ полосу.
//
// Пара non-vacuous: вторым тестом — админ. Если бы полоса не рендерилась никогда,
// «полосы нет» проходил бы и при сломанном гейте; админ держит эту границу.
//
// Мутация этого прогона (вывод — в отчёт задачи): снять `isAdmin &&` в HubHeader.tsx:616
// → «не-админу полосы нет и запроса нет» краснеет: полоса и запрос появляются у гостей.
//
// Вторая вставка (WorkspacePage.tsx:3006) здесь не рендерится: экран слишком тяжёл для
// точечного теста, а выражение гейта в нём то же (auth.role === 'admin').

import { act, createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { findNodeByAttr, installFakeDom, mount, uninstallFakeDom } from '../../../components/chat/__tests__/fakeDom';
import type { AuthState } from '../../account/types';

// Журнал сети: чем именно запросился экран. Полоса зовёт request через spendApi
// Ответ напоминания с видимой строкой («завтра»): иначе полоса молчала бы и у админа,
// и отсутствие полосы у не-админа ничего бы не проверяло. Строка строится внутри
// vi.hoisted: фабрика мода выполняется на этапе импортов, раньше тела этого файла
const { request, REMINDER_OK } = vi.hoisted(() => ({
  request: vi.fn(),
  REMINDER_OK: () => ({
    asOf: '2026-12-03T12:00:00Z', today: '2026-12-03', totalDue: 1, hasMore: false,
    due: [{
      kind: 'provider', key: 'deepseek', displayName: 'DeepSeek',
      nextPaymentDate: '2026-12-04', period: 'month', autoRenew: true,
      amount: 100, currency: 'USD', daysUntil: 1,
    }],
  }),
}));
const net = vi.hoisted(() => ({ urls: [] as string[] }));

// Окружение node не несёт localStorage: HubHeader читает cc_server_url и метку истории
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
  return { ...orig, request: (url: string) => { net.urls.push(url); return Promise.resolve(REMINDER_OK()); } };
});

// Счётчики шапки (уведомления, инциденты) и админские статусы — вне проверяемого:
// их запросы замусорили бы журнал, по которому мы судим про полосу
vi.mock('../../../lib/notifications', () => ({
  __esModule: true,
  ensureNotificationsSubscribed: () => {},
  ensureUnreadCountLoaded: () => Promise.resolve(),
  getUnreadCount: () => 0,
  subscribeToNotifications: () => () => {},
}));
vi.mock('../../telemetry/incidentBadge', () => ({
  __esModule: true, loadIncidentBadge: () => Promise.resolve(0), BADGE_EVENT: 'cc-incident-badge',
}));
vi.mock('../../../lib/api', () => ({
  __esModule: true,
  api: {
    history: { newCount: () => Promise.resolve({ count: 0 }) },
    deploy: { status: () => Promise.resolve({ enabled: false }) },
    power: { status: () => Promise.resolve({ enabled: false, available: false }) },
    remoteCommands: { status: () => Promise.resolve({ enabled: false, actions: [] }) },
  },
}));

// Тяжёлые соседи шапки в этом тесте не нужны: проверяется вставка полосы, не меню и модалки
vi.mock('../projects/AvatarMenu', () => ({ __esModule: true, AvatarMenu: () => null }));
vi.mock('../../../components/UserManagementModal', () => ({ __esModule: true, UserManagementModal: () => null }));
vi.mock('../../../components/ChangePasswordDialog', () => ({ __esModule: true, ChangePasswordDialog: () => null }));
vi.mock('../../../pages/ComponentsPage', () => ({ __esModule: true, ComponentsPage: () => null }));
vi.mock('../../../components/FeatureFlagsModal', () => ({ __esModule: true, FeatureFlagsModal: () => null }));
vi.mock('../ModelsSpendModal', () => ({ __esModule: true, ModelsSpendModal: () => null }));
vi.mock('../mcp/McpServersModal', () => ({ __esModule: true, McpServersModal: () => null }));
vi.mock('../desktop/DevicesModal', () => ({ __esModule: true, DevicesModal: () => null }));
vi.mock('../../../components/PowerModal', () => ({ __esModule: true, PowerModal: () => null }));
vi.mock('../../../components/RemoteCommandsModal', () => ({ __esModule: true, RemoteCommandsModal: () => null }));

import { HubHeader } from '../../../components/HubHeader';

const REMINDER_URL = '/usage/plans?scope=reminder';

const authOf = (role: string): AuthState => ({
  serverUrl: 'http://x', token: 't', username: role === 'admin' ? 'an' : 'gost', role, id: 'u1',
});

// Десктопная ветка шапки (не мобильная и не планшетная): полная ширина окна
function mountHeader(auth: AuthState) {
  installFakeDom();
  (globalThis as { window: { innerWidth?: number } }).window.innerWidth = 1280;
  return mount(createElement(HubHeader, { value: 'home', onTab: () => {}, auth, onLogout: () => {} }));
}

async function settle(times = 20): Promise<void> {
  for (let i = 0; i < times; i++) await act(async () => { await Promise.resolve(); });
}

beforeEach(() => {
  net.urls.length = 0;
  lsStore.clear();
  request.mockReset();
});

afterEach(() => {
  uninstallFakeDom();
});

describe('Гейт роли у полосы-напоминания в шапке хаба (R-К4)', () => {
  it('не-админ: полосы нет и запрос за ней не уходит', async () => {
    const { root, container } = mountHeader(authOf('user'));
    await settle();

    expect(findNodeByAttr(container, 'data-testid', 'payment-reminder'), 'не-админу смонтирована полоса').toBeNull();
    expect(net.urls.filter(u => u.startsWith(REMINDER_URL)), 'не-админ запросил напоминание').toEqual([]);
    void root.unmount();
  });

  it('админ: полоса есть и запрос ушёл (без этого «полосы нет» была бы вакуумом)', async () => {
    const { root, container } = mountHeader(authOf('admin'));
    await settle();

    expect(net.urls.filter(u => u.startsWith(REMINDER_URL)), 'админ не запросил напоминание').toEqual([REMINDER_URL]);
    expect(findNodeByAttr(container, 'data-testid', 'payment-reminder'), 'админу не показана полоса').not.toBeNull();
    void root.unmount();
  });
});
