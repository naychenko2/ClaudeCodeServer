// Хвосты R-Хвм-2 (п.2–3): smoke-тест call-site замков в шапке.
// serverLocks.test.ts и serverLockDeniedText.test.tsx защищают РАЗБОР статуса
// и ТЕКСТЫ отказа, но не вызов из HubHeader. Проба Глеба: swap
// powerLockFromStatus→remoteLockFromStatus в :245 не компилируется (юнионы
// замков несовместимы — tsc краснеет), а вот swap powerEnabled↔remoteEnabled
// в гейтах меню (:435/:682, обе ветки boolean) компилируется и тестами
// не ловился. Этот тест рендерит РЕАЛЬНУЮ шапку (мобильная ветка) с моками
// api.power / api.remoteCommands.status и перехватывает пропсы, которые
// gateAdminMenu отдал AvatarMenu: замок 'on' → колбэк пункта жив, любой
// другой → undefined. Асимметричные статусы (питание 'on', пульт 'empty')
// делают перестановку boolean красной. Ветка catch ('unknown') наблюдаема
// так же, как 'disabled' — меню видит только boolean; саму причину 'unknown'
// сторожит serverLockDeniedText.test.tsx (текст экрана по serverLock).
// Окружение — node + fakeDom (как в WallPageMobile.test.tsx).

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, createElement } from 'react';
import type { AuthState } from '../../types';

// localStorage читают эффекты шапки при монтировании (cc_server_url, метка истории)
vi.hoisted(() => {
  const mk = () => {
    const m = new Map<string, string>();
    return {
      getItem: (k: string) => m.get(k) ?? null,
      setItem: (k: string, v: string) => { m.set(k, String(v)); },
      removeItem: (k: string) => { m.delete(k); },
      clear: () => m.clear(),
    };
  };
  (globalThis as unknown as { localStorage: Storage }).localStorage = mk() as unknown as Storage;
});

// Перехватчик: пропсы, которые gateAdminMenu/gateAvatarMenu отдали AvatarMenu
const avatarProps = vi.hoisted(() => ({ current: null as Record<string, unknown> | null }));

const apiPowerStatus = vi.hoisted(() => vi.fn());
const apiRemoteStatus = vi.hoisted(() => vi.fn());
const apiDeployStatus = vi.hoisted(() => vi.fn());
const apiHistoryNewCount = vi.hoisted(() => vi.fn());

vi.mock('../../lib/api', () => ({
  api: {
    power: { status: apiPowerStatus },
    remoteCommands: { status: apiRemoteStatus },
    deploy: { status: apiDeployStatus },
    history: { newCount: apiHistoryNewCount },
  },
}));

// Мобильная ветка шапки: useIsMobile → true, ширина 360 (планшетная ветка не нужна)
vi.mock('../../lib/breakpoints', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../lib/breakpoints')>();
  return { ...orig, useIsMobile: () => true, useWindowWidth: () => 360 };
});

vi.mock('../../lib/notifications', () => ({
  ensureNotificationsSubscribed: () => {},
  ensureUnreadCountLoaded: async () => {},
  getUnreadCount: () => 0,
  subscribeToNotifications: () => () => {},
}));
vi.mock('../../features/telemetry/incidentBadge', () => ({
  BADGE_EVENT: 'cc-incident-badge',
  loadIncidentBadge: async () => 0,
}));
vi.mock('../../lib/modelProvidersNav', () => ({
  hasPendingOpen: () => false,
  subscribeModelProvidersNav: () => () => {},
}));
vi.mock('../../lib/deployState', () => ({ openDeployModal: () => {} }));
vi.mock('../../features/desktop/deviceOptions', () => ({ useDevicesMenuVisible: () => false }));
vi.mock('../../lib/modules', () => ({ useModules: () => [] }));
vi.mock('../../lib/subsystems/registry', () => ({
  useRegisteredSubsystems: () => [],
  getRegisteredSubsystems: () => [],
}));

// Тяжёлые соседи шапки: в мобильной ветке не рендерятся, но импорт обязан грузиться
vi.mock('../../components/NotificationsSheet', () => ({ NotificationsBell: () => null }));
vi.mock('../../components/UserManagementModal', () => ({ UserManagementModal: () => null }));
vi.mock('../../components/ChangePasswordDialog', () => ({ ChangePasswordDialog: () => null }));
vi.mock('../../pages/ComponentsPage', () => ({ ComponentsPage: () => null }));
vi.mock('../../components/FeatureFlagsModal', () => ({ FeatureFlagsModal: () => null }));
vi.mock('../../features/modelsSpend/ModelsSpendModal', () => ({ ModelsSpendModal: () => null }));
vi.mock('../../features/modelsSpend/PaymentReminderBar', () => ({ PaymentReminderBar: () => null }));
vi.mock('../../features/mcp/McpServersModal', () => ({ McpServersModal: () => null }));
vi.mock('../../features/desktop/DevicesModal', () => ({ DevicesModal: () => null }));
vi.mock('../../components/PowerModal', () => ({ PowerModal: () => null }));
vi.mock('../../components/RemoteCommandsModal', () => ({ RemoteCommandsModal: () => null }));
vi.mock('../../features/projects/members/MembersStack', () => ({ MembersStack: () => null }));
vi.mock('../../features/projects/ProjectIcon', () => ({ ProjectIcon: () => null }));
vi.mock('../../components/ToolbarOverflowMenu', () => ({ ToolbarOverflowMenu: () => null }));
vi.mock('../../components/ui/IconButton', () => ({ IconButton: () => null }));
vi.mock('../../components/ui/Tooltip', () => ({ Tooltip: () => null }));

// AvatarMenu перехватывает пропсы: гейты (gateAdminMenu/gateAvatarMenu) — код
// HubHeader, их поведение и есть предмет теста. Сам AvatarMenu (прятание пункта
// по undefined-колбэку) сторожит AvatarMenuMobile.test.tsx.
vi.mock('../../features/projects/AvatarMenu', () => ({
  AvatarMenu: (props: Record<string, unknown>) => { avatarProps.current = props; return null; },
}));

// Спай на разборе: фиксируем, что then-ветка зовёт ПРАВИЛЬНЫЙ хелпер и с тем
// самым статусом — вызов из шапки, которого не покрыты serverLocks.test.ts
vi.mock('../serverLocks', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../serverLocks')>();
  return {
    powerLockFromStatus: vi.fn(orig.powerLockFromStatus),
    remoteLockFromStatus: vi.fn(orig.remoteLockFromStatus),
  };
});

import { HubHeader } from '../HubHeader';
import { powerLockFromStatus, remoteLockFromStatus } from '../serverLocks';
import { installFakeDom, uninstallFakeDom, mount } from '../chat/__tests__/fakeDom';

const adminAuth = {
  id: 'u1', username: 'andrey', displayName: 'Андрей',
  role: 'admin', serverUrl: 'http://x', token: 't',
} as AuthState;

const POWER_ON = { enabled: true, available: true, delaySeconds: 60, pending: null };
const REMOTE_EMPTY = { enabled: true, actions: [] };
const REMOTE_ON = { enabled: true, actions: [{
  key: 'vscode', title: 'Туннель VS Code', mode: 'oneshot' as const, state: 'stopped' as const,
  busy: false, checkedAt: null, lastExitCode: null, url: null,
}] };

const roots: { unmount: () => void }[] = [];

async function renderHeader(auth: AuthState): Promise<void> {
  const { root } = mount(createElement(HubHeader, {
    value: 'chats', onTab: () => {}, auth, onLogout: () => {},
  }));
  roots.push(root);
  // Промисы эффектов шапки (power.status / remoteCommands.status → setState)
  await act(async () => { await Promise.resolve(); });
  await act(async () => { await Promise.resolve(); });
  await act(async () => { await Promise.resolve(); });
}

const powerSpy = powerLockFromStatus as unknown as ReturnType<typeof vi.fn>;
const remoteSpy = remoteLockFromStatus as unknown as ReturnType<typeof vi.fn>;

beforeEach(() => {
  installFakeDom();
  avatarProps.current = null;
  apiPowerStatus.mockReset();
  apiRemoteStatus.mockReset();
  apiDeployStatus.mockReset();
  apiHistoryNewCount.mockReset();
  // Дефолты статусов, которые шапка дёргает при каждом монтировании админа
  apiDeployStatus.mockResolvedValue({ enabled: false });
  powerSpy.mockClear();
  remoteSpy.mockClear();
});

afterEach(() => {
  for (const r of roots.splice(0)) {
    try { r.unmount(); } catch { /* размонтирование не должно ронять кейс */ }
  }
  uninstallFakeDom();
});

describe('HubHeader · call-site замков в шапке (хвосты R-Хвм-2)', () => {
  it('админ: питание «on» → пункт жив, пульт «empty» → пункта нет', async () => {
    // Асимметрия намеренная: swap powerEnabled↔remoteEnabled в гейте (:435)
    // перевернёт оба колбэка — кейс покраснеет
    apiPowerStatus.mockResolvedValue(POWER_ON);
    apiRemoteStatus.mockResolvedValue(REMOTE_EMPTY);
    await renderHeader(adminAuth);

    expect(apiPowerStatus, 'статус питания не запрошен').toHaveBeenCalledTimes(1);
    expect(apiRemoteStatus, 'статус пульта не запрошен').toHaveBeenCalledTimes(1);
    // then-ветки зовут ПРАВИЛЬНЫЙ хелпер с тем самым статусом
    expect(powerSpy).toHaveBeenCalledWith(POWER_ON);
    expect(remoteSpy).toHaveBeenCalledWith(REMOTE_EMPTY);
    // замок 'on' → колбэк жив; 'empty' → колбэк undefined (пункт спрятается)
    expect(typeof avatarProps.current?.onShowPower).toBe('function');
    expect(avatarProps.current?.onShowRemoteCommands).toBeUndefined();
  });

  it('админ: обрыв статуса питания → пункт питания гаснет, пульт «on» → жив', async () => {
    // catch-ветка ставит 'unknown' (меню видит его как «не on» — пункт гаснет);
    // асимметрия ловит swap boolean и в этой ветке
    apiPowerStatus.mockRejectedValue(new Error('обрыв'));
    apiRemoteStatus.mockResolvedValue(REMOTE_ON);
    await renderHeader(adminAuth);

    expect(powerSpy, 'then-ветка отработала при обрыве').not.toHaveBeenCalled();
    expect(remoteSpy).toHaveBeenCalledWith(REMOTE_ON);
    expect(avatarProps.current?.onShowPower).toBeUndefined();
    expect(typeof avatarProps.current?.onShowRemoteCommands).toBe('function');
  });

  it('не-админ: статусы замков не запрашиваются, колбэков нет', async () => {
    await renderHeader({ ...adminAuth, role: 'user' });

    expect(apiPowerStatus, 'статус питания ушёл не-админу').not.toHaveBeenCalled();
    expect(apiRemoteStatus, 'статус пульта ушёл не-админу').not.toHaveBeenCalled();
    expect(avatarProps.current?.onShowPower).toBeUndefined();
    expect(avatarProps.current?.onShowRemoteCommands).toBeUndefined();
  });
});