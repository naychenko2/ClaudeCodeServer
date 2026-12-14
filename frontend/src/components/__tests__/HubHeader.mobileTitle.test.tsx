// И3 (п.4): на мобиле заголовок раздела рисует ровно один владелец.
// Две части:
//   1) юнит HubHeader — пропсы mobileTitle / mobileActions / mobileOnBack /
//      mobileBackLabel прокидываются в MobileToolbarHeader; без пропсов
//      мобильная ветка ведёт себя как раньше;
//   2) page-level (критерии c2/c3) — ProjectListPage, SpendPage (embedded) и
//      SpecialtiesPage (визитка роли, create) рендерятся ЦЕЛИКОМ: в разметке
//      ровно 1 [data-mobile-toolbar], заголовок свой у единственного владельца,
//      «назад» визитки зовёт goList, у формы create свой тулбарный «Назад» на
//      месте и второй кнопки в шапке нет.
// Окружение — node + fakeDom (как в HubHeaderLocks.test.tsx / ProjectListPage.search.test.tsx).

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, createElement } from 'react';
import type { AuthState } from '../../types';

// ──_globals до импортов: localStorage/sessionStorage + document-заглушка
// (либы пишут documentElement/getElementById на уровне модуля — образец из
// ProjectListPage.search.test.tsx; installFakeDom позже подменяет document
// на фейковый DOM для рендера) ──
const env = vi.hoisted(() => {
  (globalThis as any).self = globalThis;
  const mkStore = () => {
    const m = new Map<string, string>();
    return {
      getItem: (k: string) => m.get(k) ?? null,
      setItem: (k: string, v: string) => { m.set(k, String(v)); },
      removeItem: (k: string) => { m.delete(k); },
      clear: () => m.clear(),
      key: () => null,
      get length() { return m.size; },
    };
  };
  const store = mkStore();
  const sstore = mkStore();
  (globalThis as any).localStorage = store as unknown as Storage;
  (globalThis as any).sessionStorage = sstore as unknown as Storage;
  const mkNode = () => ({
    nodeType: 1, nodeName: 'DIV', style: { setProperty: () => {}, removeProperty: () => {} },
    dataset: {}, attributes: {}, childNodes: [], appendChild: (c: any) => c,
    setAttribute: () => {}, getAttribute: () => null, addEventListener: () => {}, removeEventListener: () => {},
  });
  (globalThis as any).document = (globalThis as any).document ?? {
    documentElement: { style: { setProperty: () => {}, removeProperty: () => {} }, dataset: {} },
    body: mkNode(), head: mkNode(),
    createElement: mkNode, createElementNS: (_ns: string, t: string) => ({ ...mkNode(), nodeName: t.toUpperCase() }),
    createTextNode: (t: string) => ({ nodeType: 3, nodeValue: t }),
    getElementById: () => null, querySelector: () => null, querySelectorAll: () => [],
    addEventListener: () => {}, removeEventListener: () => {},
  };
  return {
    store, sstore,
    // Захваченные вызовы history.pushState/replaceState (проверка «назад» → goList)
    navCalls: [] as Array<[string, unknown, string?]>,
    online: { on: true },
    me: { current: { role: 'admin', loaded: true } as { role: string; loaded: boolean } },
    catalog: { current: null as Array<Record<string, unknown>> | null },
    // PersonasSpecialties: 'stub' — перехват пропсов (визитка роли), 'real' — настоящий роутер (формы)
    personas: { mode: 'real' as 'real' | 'stub', props: null as Record<string, unknown> | null },
  };
});

const apiPowerStatus = vi.hoisted(() => vi.fn());
const apiRemoteStatus = vi.hoisted(() => vi.fn());
const apiDeployStatus = vi.hoisted(() => vi.fn());
const apiHistoryNewCount = vi.hoisted(() => vi.fn());

vi.mock('../../lib/api', () => {
  const overview = () => ({
    from: '2026-11-01', to: '2026-11-30', detailDays: 30, windowStart: '2026-11-01', allUsers: false,
    totals: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0, total: 0 }, turns: 0, falGenerations: 0,
    byDay: [], cards: { projects: [], models: [], chats: [], personas: [], sources: [], providers: [] },
    topTurns: [],
  });
  return {
    setGitSessionContext: () => {},
    api: {
      // backgroundTileUrl — фоновый тайл CanvasBackdrop (экраны студий, хвост К7)
      projects: { list: () => Promise.resolve([]), backgroundTileUrl: () => null },
      projectGroups: { list: () => Promise.resolve([]) },
      sessions: { list: () => Promise.resolve([]) },
      // каталог для SpecialtiesStudioPage (хвост К7)
      specialties: { list: () => Promise.resolve([]) },
      deploy: { status: apiDeployStatus },
      power: { status: apiPowerStatus },
      remoteCommands: { status: apiRemoteStatus },
      history: { newCount: apiHistoryNewCount },
      spend: { overview: () => Promise.resolve(overview()), pivot: () => Promise.resolve({ nodes: [] }) },
    },
  };
});

// Мобильная ветка шапки и страниц: useIsMobile → true, ширина 360
vi.mock('../../lib/breakpoints', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../lib/breakpoints')>();
  return { ...orig, useIsMobile: () => true, useWindowWidth: () => 360 };
});

// Транспорт: no-op (набор — как в sheetNav/ProjectListPage.search тестах)
vi.mock('../../lib/signalr', () => {
  const sub = () => () => {};
  const act0 = () => Promise.resolve();
  return {
    __esModule: true,
    onMessage: sub, onReconnected: sub, onFilesChanged: sub, onPreviewMessage: sub,
    onLocalModelMessage: sub, onGitStatusChanged: sub, onAgentHubMessage: sub,
    onProjectAccessRevoked: sub,
    joinProject: act0, leaveProject: act0, joinSession: act0, leaveSession: act0,
    joinUser: act0, leaveUser: act0, sendMessage: act0, respondPermission: act0,
    interruptSession: act0, compactSession: act0, answerQuestion: act0, respondPlan: act0,
    respondTeamPlan: act0, respondTeamEscalation: act0, setMode: act0, resetConnection: act0,
    joinPreviewLog: act0, leavePreviewLog: act0,
  };
});
vi.mock('../../hooks/useOnline', () => ({ __esModule: true, useOnline: () => env.online.on }));
// Реестр слотов тянет @module-federation/runtime — его глобальный код падает в node
vi.mock('../../lib/subsystems/registry', () => ({
  __esModule: true,
  useRegisteredSubsystems: () => [],
  getRegisteredSubsystems: () => [],
  useSlot: () => [], useSlotItem: () => null,
  loadSubsystemRemotes: () => Promise.resolve(),
  getSubsystem: () => undefined,
  getSubsystemTab: () => undefined,
  REVEAL_PANEL_EVENT: 'cc-reveal-panel', SLOT_WORKSPACE_PANEL_DEF: { id: 'workspace' },
}));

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

// Соседи шапки вне мобильной ветки. Колокольчик и аватар — маркеры: порядок
// «mobileActions → колокольчик → аватар» проверяется по документному порядку.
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
vi.mock('../../components/ui/Tooltip', () => ({ Tooltip: () => null }));
vi.mock('../../features/projects/AvatarMenu', () => ({
  AvatarMenu: () => createElement('span', { 'data-testid': 'avatar' }),
}));
// IconButton НЕ мокаем: реальный рендерит aria-label — по нему проверяются
// «Добавить проект» и тулбарный «Назад» формы.

// Данные SPECIALTIES-слоя: каталог и профиль — из env; остальное как есть
vi.mock('../../lib/specialties', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../lib/specialties')>();
  return {
    ...orig,
    useSpecialtyCatalog: () => env.catalog.current,
    getPromptSectionsCatalog: () => null,
    loadPromptSectionsCatalog: () => Promise.resolve(null),
    reloadSpecialties: () => {},
    sectionsOf: () => [],
  };
});
vi.mock('../../lib/presets', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../lib/presets')>();
  return {
    ...orig,
    useSpecialtySettings: () => null,
    useSaveState: () => ({ settingsError: null }),
    saveLayer: async () => {},
  };
});
vi.mock('../../lib/personas', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/personas')>()),
  usePersonas: () => [],
  // Студии шага H монтируются целиком (хвост К7): загрузка стора — заглушка
  ensurePersonasLoaded: () => Promise.resolve(),
}));
// Студии (хвост К7): тяжёлые ветки студий — заглушки, набор как у
// PersonasStudio.interaction.test
vi.mock('../../features/personas/personasActivity', () => ({
  usePersonasActivity: () => ({ items: [], loading: false }),
}));
vi.mock('../../features/personas/PersonaActivityFeed', () => ({
  PersonaActivityFeed: () => null,
}));
vi.mock('../../pages/personas/team/TeamMemoryView', () => ({
  TeamMemoryView: () => null,
}));
vi.mock('../../pages/personas/wizard', () => ({ PersonaWizard: () => null }));
vi.mock('../../features/personas/TeamCommandCenter', () => ({ makeLead: () => Promise.resolve() }));
vi.mock('../../features/workflowTemplates/WorkflowTemplatesEditor', () => ({ WorkflowTemplatesEditor: () => null }));
vi.mock('../../features/tasks/NewTaskDialog', () => ({ NewTaskDialog: () => null }));
vi.mock('../../lib/defaultPersona', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/defaultPersona')>()),
  useMe: () => env.me.current,
}));
vi.mock('../../lib/modelProvidersShared', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/modelProvidersShared')>()),
  useProviderData: () => ({ effectiveTierModel: () => '' }),
}));
vi.mock('../../features/workflowTemplates/WorkflowTemplatesAdminPanel', () => ({
  WorkflowTemplatesAdminPanel: () => null,
}));

// PersonasSpecialties: 'stub' — ловим пропсы SpecialtiesPage (визитка роли);
// 'real' — настоящий роутер, у форм (create) свой тулбарный «Назад»
vi.mock('../../features/personas/PersonasSpecialties', async (importOriginal) => {
  const { createElement } = await import('react');
  const orig = await importOriginal<typeof import('../../features/personas/PersonasSpecialties')>();
  const Real = orig.PersonasSpecialties;
  return {
    PersonasSpecialties: (props: Record<string, unknown>) => {
      if (env.personas.mode === 'stub') {
        env.personas.props = props;
        return null;
      }
      return createElement(Real, props);
    },
  };
});

import { HubHeader } from '../HubHeader';
import { ProjectListPage } from '../../pages/ProjectListPage';
import { SpendPage } from '../../features/spend/SpendPage';
import { SpecialtiesPage } from '../../features/personas/SpecialtiesPage';
import { installFakeDom, uninstallFakeDom, mount, reactProps, findNodeByAttr, textNodes } from '../chat/__tests__/fakeDom';

const auth = {
  id: 'u1', username: 'andrey', displayName: 'Андрей',
  role: 'user', serverUrl: 'http://x', token: 't',
} as AuthState;

// ── Хелперы обхода fakeDom ──
type FNodeLike = NonNullable<ReturnType<typeof findNodeByAttr>>;

function toolbarRoot(container: Parameters<typeof findNodeByAttr>[0]): FNodeLike | null {
  return findNodeByAttr(container, 'data-mobile-toolbar', 'true');
}

// Сколько узлов в дереве несут атрибут со значением (счётчик шапок и кнопок)
function countByAttr(n: FNodeLike, attr: string, value: string): number {
  let c = 0;
  const walk = (x: FNodeLike) => {
    if (x.nodeType === 1 && x.getAttribute(attr) === value) c++;
    for (const ch of x.childNodes) walk(ch);
  };
  walk(n);
  return c;
}

// Есть ли в поддереве узел с атрибутом (заголовок шапки не должен нести «назад»)
function containsAttr(node: FNodeLike, attr: string, value: string): boolean {
  const walk = (x: FNodeLike): boolean => {
    if (x.nodeType === 1 && x.getAttribute(attr) === value) return true;
    return x.childNodes.some(walk);
  };
  return walk(node);
}

// data-testid всех узлов в документном порядке — порядок целей в шапке
function collectTestIds(n: FNodeLike, out: string[] = []): string[] {
  const id = n.attributes?.['data-testid'];
  if (id) out.push(id);
  for (const c of n.childNodes) collectTestIds(c, out);
  return out;
}

// ── Окружение страницы: окно 360 + history-шпион (навигация → navCalls) ──
function setupWindow(hash: string): void {
  const win = globalThis as any;
  win.window.innerWidth = 360;
  win.window.innerHeight = 800;
  win.window.location = { hash, href: 'http://x/', origin: 'http://x', protocol: 'http:', host: 'x', pathname: '/', search: '' };
  win.window.history = {
    state: null, back: () => {}, go: () => {}, forward: () => {}, length: 1,
    pushState: (s: unknown, u?: string) => { env.navCalls.push(['push', s, u]); },
    replaceState: (s: unknown, u?: string) => { env.navCalls.push(['replace', s, u]); },
  };
  win.window.getComputedStyle = () => ({ overflowY: 'visible', paddingLeft: '0px', paddingRight: '0px', getPropertyValue: () => '' });
  win.getComputedStyle = win.window.getComputedStyle;
  win.window.getSelection = () => null;
  win.window.requestAnimationFrame = (cb: (t: number) => void) => { cb(0); return 1; };
  win.window.cancelAnimationFrame = () => {};
  win.requestAnimationFrame = win.window.requestAnimationFrame;
  win.cancelAnimationFrame = win.window.cancelAnimationFrame;
  win.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  win.MutationObserver = class { observe() {} disconnect() {} takeRecords() { return []; } };
  win.IntersectionObserver = class { observe() {} unobserve() {} disconnect() {} };
  win.Image = class { set src(_v: string) {} onload: unknown; onerror: unknown; width = 0; height = 0; };
}

const roots: { unmount: () => void }[] = [];

beforeEach(() => {
  installFakeDom();
});

afterEach(() => {
  for (const r of roots.splice(0)) {
    try { r.unmount(); } catch { /* размонтирование не должно ронять кейс */ }
  }
  uninstallFakeDom();
  env.navCalls.length = 0;
  env.online.on = true;
  env.me.current = { role: 'admin', loaded: true };
  env.catalog.current = null;
  env.personas.mode = 'real';
  env.personas.props = null;
});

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

describe('HubHeader · И3: один владелец заголовка мобильной шапки', () => {
  it('без пропсов — подпись таба «Чаты», кнопки «назад» нет', async () => {
    const container = await renderHeader();
    expect(toolbarRoot(container as never), 'мобильная шапка нарисована').not.toBeNull();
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
    const toolbar = toolbarRoot(container as never);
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
    await act(async () => { (onClick as (e: unknown) => void)({}); });
    expect(onBack).toHaveBeenCalledTimes(1);
  });

  it('без mobileOnBack — кнопки «назад» нет даже при заданном mobileTitle', async () => {
    const container = await renderHeader({ mobileTitle: 'Проекты' });
    expect(findNodeByAttr(container, 'aria-label', 'Назад в «Ещё»')).toBeNull();
    // дефолтного aria-label у BackButton в раздел-виде тоже нет
    expect(findNodeByAttr(container, 'aria-label', 'Назад')).toBeNull();
  });
});

describe('Страницы · И3: ровно один [data-mobile-toolbar] на 360', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('ProjectListPage (online): шапка одна, в ней «Проекты», «+» на месте', async () => {
    env.online.on = true;
    setupWindow('#/projects');
    const { root, container } = mount(createElement(ProjectListPage, {
      onOpen: () => {}, onLogout: () => {}, auth, onHubTab: () => {},
    } as never));
    roots.push(root);
    try {
      await act(async () => { vi.advanceTimersByTime(100); });
      const c = container as never as FNodeLike;
      expect(countByAttr(c, 'data-mobile-toolbar', 'true'), 'шапок две — И3 нарушен').toBe(1);
      const toolbar = toolbarRoot(container)!;
      expect(textNodes(toolbar as never).join(''), 'в шапке заголовок раздела').toBe('Проекты');
      expect(findNodeByAttr(container, 'aria-label', 'Добавить проект'), '«+» в mobileActions').not.toBeNull();
    } finally { root.unmount(); }
  });

  it('ProjectListPage (офлайн): шапка та же одна, «+» нет', async () => {
    env.online.on = false;
    setupWindow('#/projects');
    const { root, container } = mount(createElement(ProjectListPage, {
      onOpen: () => {}, onLogout: () => {}, auth, onHubTab: () => {},
    } as never));
    roots.push(root);
    try {
      await act(async () => { vi.advanceTimersByTime(100); });
      const c = container as never as FNodeLike;
      expect(countByAttr(c, 'data-mobile-toolbar', 'true')).toBe(1);
      expect(findNodeByAttr(container, 'aria-label', 'Добавить проект'), 'офлайн «+» не рисуем').toBeNull();
    } finally { root.unmount(); }
  });

  it('SpendPage (embedded, мобила): шапка одна — у SpendScreen, HubHeader не рисуется', async () => {
    setupWindow('#/spend');
    const { root, container } = mount(createElement(SpendPage, {
      auth, onLogout: () => {}, onHubTab: () => {}, ctx: {},
    } as never));
    roots.push(root);
    try {
      await act(async () => { for (let i = 0; i < 6; i++) await Promise.resolve(); });
      const c = container as never as FNodeLike;
      expect(countByAttr(c, 'data-mobile-toolbar', 'true'), 'шапок две — И3 нарушен').toBe(1);
      const toolbar = toolbarRoot(container)!;
      expect(textNodes(toolbar as never).join(''), 'заголовок рисует SpendScreen').toBe('Расход');
      // «назад» единственного владельца ведёт в «Ещё»
      expect(findNodeByAttr(container, 'aria-label', 'Назад в «Ещё»')).not.toBeNull();
    } finally { root.unmount(); }
  });

  it('SpecialtiesPage, визитка роли: «назад» шапки один и зовёт goList', async () => {
    env.personas.mode = 'stub';
    env.catalog.current = [{ key: 'lawyer', label: 'Юрист', custom: true }];
    setupWindow('#/specialties/lawyer');
    const { root, container } = mount(createElement(SpecialtiesPage, {
      auth, onLogout: () => {}, onHubTab: () => {},
    } as never));
    roots.push(root);
    try {
      await act(async () => { for (let i = 0; i < 4; i++) await Promise.resolve(); });
      const c = container as never as FNodeLike;
      expect(countByAttr(c, 'data-mobile-toolbar', 'true')).toBe(1);
      expect(textNodes(toolbarRoot(container) as never).join(''), 'подпись — имя роли').toBe('Юрист');
      // Роутер получил визитку роли; «назад» в шапке ровно один
      expect(env.personas.props?.viewMode).toBe('role');
      const backs = countByAttr(c, 'aria-label', 'Назад');
      expect(backs, 'кнопок «назад» больше одной').toBe(1);
      const back = findNodeByAttr(container, 'aria-label', 'Назад')!;
      const onClick = reactProps(back as never)?.onClick;
      expect(typeof onClick).toBe('function');
      await act(async () => { (onClick as (e: unknown) => void)({}); });
      // goList → navPush(snapshot(null,'list')) → replaceState (history.state === null)
      const nav = env.navCalls.find(x => (x[1] as { screen?: string })?.screen === 'specialties');
      expect(nav, 'клик «назад» не позвал goList').toBeDefined();
      expect((nav![1] as Record<string, unknown>).specialty).toBeNull();
      expect((nav![1] as Record<string, unknown>).specialtyEdit).toBe(false);
      // после перехода роутер получил витрину
      expect(env.personas.props?.viewMode).toBe('list');
    } finally { root.unmount(); }
  });

  it('SpecialtiesPage, create: заголовок «Новая специальность», в шапке «назад» нет — у формы свой', async () => {
    env.personas.mode = 'real';
    env.catalog.current = [{ key: 'code', label: 'Программист', custom: false, icon: 'shield', color: 'red' }];
    setupWindow('#/specialties/new');
    const { root, container } = mount(createElement(SpecialtiesPage, {
      auth, onLogout: () => {}, onHubTab: () => {},
    } as never));
    roots.push(root);
    try {
      await act(async () => { for (let i = 0; i < 6; i++) await Promise.resolve(); });
      const c = container as never as FNodeLike;
      expect(countByAttr(c, 'data-mobile-toolbar', 'true')).toBe(1);
      expect(textNodes(toolbarRoot(container) as never).join('')).toBe('Новая специальность');
      const toolbar = toolbarRoot(container)!;
      expect(containsAttr(toolbar as never, 'aria-label', 'Назад'), 'в шапке второй «назад»').toBe(false);
      // Форма отрисована, и ЕЁ тулбарный «назад» на месте (единственный в дереве)
      expect(findNodeByAttr(container, 'data-testid', 'specialty-custom-form')).not.toBeNull();
      expect(countByAttr(c, 'aria-label', 'Назад'), 'тулбарный «назад» формы').toBe(1);
    } finally { root.unmount(); }
  });

  it('SpecialtiesPage, edit: в шапке «назад» нет (свой тулбар формы не тронут)', async () => {
    env.personas.mode = 'stub';
    env.catalog.current = [{ key: 'lawyer', label: 'Юрист', custom: true }];
    setupWindow('#/specialties/lawyer/edit');
    const { root, container } = mount(createElement(SpecialtiesPage, {
      auth, onLogout: () => {}, onHubTab: () => {},
    } as never));
    roots.push(root);
    try {
      await act(async () => { for (let i = 0; i < 4; i++) await Promise.resolve(); });
      const c = container as never as FNodeLike;
      expect(countByAttr(c, 'data-mobile-toolbar', 'true')).toBe(1);
      expect(env.personas.props?.viewMode).toBe('edit');
      // У формы edit свой «назад» в тулбаре (SpecialtyEditView/SpecialtyCustomForm);
      // в шапке его дублировать нельзя — вторая кнопка обходила бы подтверждение черновика
      expect(countByAttr(c, 'aria-label', 'Назад'), '«назад» в шапке у формы не рисуем').toBe(0);
    } finally { root.unmount(); }
  });

  // Хвост H (К7): page-level обеих студий шага H — экран «шапка хаба + студия»
  // держит РОВНО один [data-mobile-toolbar]: студия собственного заголовка не
  // рисует (её дерево сторожит CatalogDrawer.test), но и второй шапки под
  // шапкой хаба у студий не появилось
  it('PersonasStudioScreen (#/personas, 360): шапка ровно одна, студия под ней', async () => {
    const { PersonasStudioScreen } = await import('../../pages/personas/PersonasStudioScreen');
    setupWindow('#/personas');
    const { root, container } = mount(createElement(PersonasStudioScreen, {
      auth, onLogout: () => {}, onHubTab: () => {},
    } as never));
    roots.push(root);
    try {
      await act(async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); });
      const c = container as never as FNodeLike;
      expect(countByAttr(c, 'data-mobile-toolbar', 'true'), 'шапок две — И3 нарушен').toBe(1);
      expect(findNodeByAttr(container, 'aria-label', 'Открыть каталог персон'),
        'студия не отрисовалась').not.toBeNull();
    } finally { root.unmount(); }
  });

  it('SpecialtiesStudioScreen (#/specialties, 360): шапка ровно одна, студия под ней', async () => {
    const { SpecialtiesStudioScreen } = await import('../../pages/specialties/SpecialtiesStudioScreen');
    setupWindow('#/specialties');
    const { root, container } = mount(createElement(SpecialtiesStudioScreen, {
      auth, onLogout: () => {}, onHubTab: () => {},
    } as never));
    roots.push(root);
    try {
      await act(async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); });
      const c = container as never as FNodeLike;
      expect(countByAttr(c, 'data-mobile-toolbar', 'true'), 'шапок две — И3 нарушен').toBe(1);
      expect(findNodeByAttr(container, 'aria-label', 'Открыть каталог специальностей'),
        'студия не отрисовалась').not.toBeNull();
    } finally { root.unmount(); }
  });
});