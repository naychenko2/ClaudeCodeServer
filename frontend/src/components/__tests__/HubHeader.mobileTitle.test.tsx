// И3 (п.4): на мобиле заголовок раздела рисует ровно один владелец. HubHeader
// принимает пропсы mobileTitle / mobileActions / mobileOnBack / mobileBackLabel и
// передаёт их в MobileToolbarHeader; без пропсов мобильная ветка ведёт себя как
// раньше (подпись таба, колокольчик и аватар). Тест рендерит РЕАЛЬНУЮ шапку
// (мобильная ветка) с REAL MobileToolbarHeader/BackButton — прокидывание пропсов
// и есть предмет теста, поэтому соседей-оверхедов мокаем маркерами.
// Окружение — node + fakeDom (как в HubHeaderLocks.test.tsx).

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

// Тяжёлые соседи шапки: в мобильной ветке не рендерятся, но импорт обязан грузиться.
// Колокольчик и аватар — НЕ заглушка null, а маркеры: порядок «mobileActions →
// колокольчик → аватар» из спеки проверяется по документному порядку DOM.
vi.mock('../../components/NotificationsSheet', () => ({
  NotificationsBell: () => createElement('span', { 'data-testid': 'bell' }),
}));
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
vi.mock('../../features/projects/AvatarMenu', () => ({
  AvatarMenu: () => createElement('span', { 'data-testid': 'avatar' }),
}));

import { HubHeader } from '../HubHeader';
import { installFakeDom, uninstallFakeDom, mount, reactProps, findNodeByAttr, textNodes } from '../chat/__tests__/fakeDom';

const auth = {
  id: 'u1', username: 'andrey', displayName: 'Андрей',
  role: 'user', serverUrl: 'http://x', token: 't',
} as AuthState;

// Корень мобильной шапки (атрибут ставит сам MobileToolbarHeader — обе его вида)
type FNodeLike = NonNullable<ReturnType<typeof findNodeByAttr>>;

function toolbarRoot(container: Parameters<typeof findNodeByAttr>[0]): FNodeLike | null {
  return findNodeByAttr(container, 'data-mobile-toolbar', 'true');
}

// data-testid всех узлов в документном порядке — порядок целей в шапке
function collectTestIds(n: FNodeLike, out: string[] = []): string[] {
  const id = n.attributes?.['data-testid'];
  if (id) out.push(id);
  for (const c of n.childNodes) collectTestIds(c, out);
  return out;
}

const roots: { unmount: () => void }[] = [];

async function renderHeader(extra: Record<string, unknown> = {}) {
  const { root, container } = mount(createElement(HubHeader, {
    value: 'chats', onTab: () => {}, auth, onLogout: () => {}, ...extra,
  }));
  roots.push(root);
  // Промисы эффектов шапки при монтировании (подписки, бейджи); act ДОЛЖЕН быть
  // awaited — незакрытый act-скоуп ставит следующий mount в очередь и тот
  // рендерит пустое дерево
  await act(async () => { await Promise.resolve(); });
  return container;
}

beforeEach(() => {
  installFakeDom();
});

afterEach(() => {
  for (const r of roots.splice(0)) {
    try { r.unmount(); } catch { /* размонтирование не должно ронять кейс */ }
  }
  uninstallFakeDom();
});

describe('HubHeader · И3: один владелец заголовка мобильной шапки', () => {
  it('без пропсов — подпись таба «Чаты», кнопки «назад» нет', async () => {
    const container = await renderHeader();
    expect(toolbarRoot(container), 'мобильная шапка нарисована').not.toBeNull();
    const texts = textNodes(container as never).join('|');
    expect(texts).toContain('Чаты');
    // Дефолтного «назад» в раздел-виде нет (вид «раздел», не «вложенный»)
    expect(findNodeByAttr(container, 'aria-label', 'Назад')).toBeNull();
  });

  it('mobileTitle рисуется вместо подписи таба', async () => {
    const container = await renderHeader({ mobileTitle: 'Проекты' });
    const texts = textNodes(container as never).join('|');
    expect(texts).toContain('Проекты');
    expect(texts).not.toContain('Чаты');
  });

  it('mobileActions встаёт ПЕРЕД колокольчиком и аватаром', async () => {
    const container = await renderHeader({
      mobileActions: createElement('span', { 'data-testid': 'act' }),
    });
    const toolbar = toolbarRoot(container);
    expect(toolbar).not.toBeNull();
    const ids = collectTestIds(toolbar as never);
    expect(ids).toEqual(['act', 'bell', 'avatar']);
  });

  it('mobileOnBack + mobileBackLabel — кнопка «назад» с именем и вызовом', async () => {
    const onBack = vi.fn();
    const container = await renderHeader({ mobileOnBack: onBack, mobileBackLabel: 'Назад в «Ещё»' });
    const back = findNodeByAttr(container, 'aria-label', 'Назад в «Ещё»');
    expect(back, 'кнопка «назад» нарисована с полным именем').not.toBeNull();
    // Нажатие ведёт колбэк раздела (PressableArea вешает onPress в onClick)
    const onClick = reactProps(back as never)?.onClick;
    expect(typeof onClick).toBe('function');
    act(() => { (onClick as (e: unknown) => void)({}); });
    expect(onBack).toHaveBeenCalledTimes(1);
  });

  it('без mobileOnBack — кнопки «назад» нет даже при заданном mobileTitle', async () => {
    const container = await renderHeader({ mobileTitle: 'Проекты' });
    expect(findNodeByAttr(container, 'aria-label', 'Назад в «Ещё»')).toBeNull();
    // дефолтного aria-label у BackButton в раздел-виде тоже нет
    expect(findNodeByAttr(container, 'aria-label', 'Назад')).toBeNull();
  });
});