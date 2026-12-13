// M1 (Ф2-rework4): диплинк #/project/{pid}/feature/{fid} в СВЕЖЕМ браузере (проект не
// запомнен) и с отложенным /me. Эффект диплинка App.tsx открывает проект через navPush —
// туда обязан попасть featureId из хэша, иначе инициализатор openFeatureId WorkspacePage
// берёт getNav()?.feature = null и адрес схлопывается в #/project/{pid} ещё до прихода /me.
//
// Воспроизводим реальный порядок: адрес (initialHash) → проект не запомнен (OPEN_PROJECT_KEY
// пуст, project=null) → /me позже (auth задан) → эффект диплинка api.projects.list() →
// setProject + navPush. Проверяем, что в снимке истории (getNav()) feature = fid.
//
// Окружение node (без jsdom): fakeDom + тяжёлые либы/страницы — no-op-моки; nav и
// featureFlags — реальные (toHash гейтит сегмент feature по флагу).

import { act } from 'react';
import { createElement } from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { getNav, parseHash } from './lib/nav';
import { shouldHideTabbar } from './lib/tabStack';
import { __test as flagsTest } from './lib/featureFlags';
import {
  installFakeDom, uninstallFakeDom, mount, textNodes,
} from './components/chat/__tests__/fakeDom';
import type { Project } from './types';

// ── localStorage / sessionStorage + window.location (initialHash считается при импорте) ──
const { store, sstore } = vi.hoisted(() => {
  (globalThis as any).self = globalThis;
  const store = new Map<string, string>();
  const sstore = new Map<string, string>();
  (globalThis as any).localStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => { store.set(k, String(v)); },
    removeItem: (k: string) => { store.delete(k); },
    clear: () => store.clear(),
    key: () => null,
    get length() { return store.size; },
  } as Storage;
  (globalThis as any).sessionStorage = {
    getItem: (k: string) => sstore.get(k) ?? null,
    setItem: (k: string, v: string) => { sstore.set(k, String(v)); },
    removeItem: (k: string) => { sstore.delete(k); },
    clear: () => sstore.clear(),
    key: () => null,
    get length() { return sstore.size; },
  } as Storage;
  // Диплинк: адрес задаём ДО импорта App (initialHash = parseHash() считается при загрузке)
  (globalThis as any).window = (globalThis as any).window ?? {};
  (globalThis as any).window.location = {
    hash: '#/project/p1/feature/f1', href: 'http://x/', origin: 'http://x',
    protocol: 'http:', host: 'x', pathname: '/', search: '',
  };
  // matchMedia — на уровне модуля (SidebarSplitter/shell-kit) читается при импорте
  (globalThis as any).window.matchMedia = () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} });
  // document — минимально полный: многие либы пишут documentElement.dataset/getElementById/
  // createElement на уровне модуля (themeMode, IconButton, …) ещё до installFakeDom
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
  return { store, sstore };
});

// ── api: projects.list отдаёт проект p1 (или падает, если fail); остальное — no-op ──
const mockData = vi.hoisted(() => ({ projects: [] as Project[], fail: false }));
vi.mock('./lib/api', () => {
  const ns = (overrides: Record<string, () => any>): any => new Proxy({}, {
    get: (_t, prop) => {
      if (prop === 'then' || prop === Symbol.toPrimitive) return undefined;
      const o = overrides[prop as string];
      return o ?? (() => Promise.resolve(null));
    },
  });
  const api: any = new Proxy({}, {
    get: (_t, prop) => {
      if (prop === 'projects') return ns({ list: () => mockData.fail ? Promise.reject(new Error('list')) : Promise.resolve(mockData.projects) });
      if (prop === 'auth') return ns({ me: () => Promise.resolve(null) });
      return () => Promise.resolve(null);
    },
  });
  return { api, setGitSessionContext: () => {} };
});

// ── toast: журнал тостов (тосты запасного перехода и его отказы) ──
const toastMock = vi.hoisted(() => ({ calls: [] as string[] }));
vi.mock('./lib/toast', () => ({
  __esModule: true,
  showToast: (title: string, body: string) => { toastMock.calls.push(`${title}: ${body}`); },
}));

// ── signalr / terminalSignalr / agentHub: подписки и действия no-op ──
vi.mock('./lib/signalr', () => {
  const sub = () => () => {};
  const act = () => Promise.resolve();
  return {
    __esModule: true,
    onMessage: sub, onReconnected: sub, onFilesChanged: sub, onPreviewMessage: sub,
    onLocalModelMessage: sub, onGitStatusChanged: sub, onAgentHubMessage: sub,
    onProjectAccessRevoked: sub,
    joinProject: act, leaveProject: act, joinSession: act, leaveSession: act,
    joinUser: act, leaveUser: act, sendMessage: act, respondPermission: act,
    interruptSession: act, compactSession: act, answerQuestion: act, respondPlan: act,
    respondTeamPlan: act, respondTeamEscalation: act, setMode: act, resetConnection: act,
    joinPreviewLog: act, leavePreviewLog: act,
  };
});
vi.mock('./lib/terminalSignalr', () => {
  const sub = () => () => {};
  const act = () => Promise.resolve(null);
  return {
    __esModule: true,
    resetTerminalConnection: act, createTerminal: act, connectTerminal: act,
    listTerminals: act, stopTerminal: act, renameTerminal: act,
    sendTerminalInput: act, resizeTerminal: act, onTerminalMessage: sub,
  };
});
vi.mock('./lib/agentHub', () => ({ __esModule: true, resetAgentHubs: () => {} }));

// ── HubTabs: App берёт отсюда только три функции; мокируем, чтобы не тянуть цепочку
//     Toolbar→IconButton (document.getElementById на уровне модуля) и shell-kit (matchMedia).
//     Реальные реализации — из hubTabsModel (чистая модель, type-only импорты): S2b-3c
//     требует subsystemKeyOf/subsystemTabValue настоящих (иначе активный ключ подсистемы null) ──
vi.mock('./components/HubTabs', async () => {
  const model = await import('./components/hubTabsModel');
  return { __esModule: true, moduleIdOf: model.moduleIdOf, subsystemKeyOf: model.subsystemKeyOf, subsystemTabValue: model.subsystemTabValue };
});
// HubHeader: App берёт только константы; мок — чтобы не тянуть IconButton (document.getElementById)
vi.mock('./components/HubHeader', () => ({
  __esModule: true,
  PRODUCT_HISTORY_EVENT: 'open-product-history',
  productHistorySeenKey: (userId?: string | null) => `cc_ph_seen${userId ? '_' + userId : ''}`,
}));

// ── подсистемы / реестр: no-op по умолчанию; состояние — в subsysMock (S2b-3c:
//    кейсы «выключенная подсистема» / «включённая + зарегистрированная» переключают его) ──
const subsysMock = vi.hoisted(() => ({
  enabled: false,
  manifest: null as null | { key: string; title: string; order: number },
  tab: null as null | (() => any),
}));
vi.mock('./lib/subsystems', async (importOriginal) => {
  const orig = await importOriginal<typeof import('./lib/subsystems')>();
  return { ...orig, useSubsystem: () => subsysMock.enabled, isSubsystemEnabled: () => subsysMock.enabled, setAllSubsystems: () => {} };
});
vi.mock('./lib/subsystems/registry', () => ({
  __esModule: true,
  useSlot: () => [], useSlotItem: () => null,
  loadSubsystemRemotes: () => Promise.resolve(),
  getSubsystem: (k: string) => (subsysMock.manifest && subsysMock.manifest.key === k ? subsysMock.manifest : undefined),
  getSubsystemTab: () => subsysMock.tab ?? undefined,
  REVEAL_PANEL_EVENT: 'cc-reveal-panel', SLOT_WORKSPACE_PANEL_DEF: { id: 'workspace' },
}));

// ── defaultPersona / wall / video / breakpoints / online / theme / inspector: no-op ──
vi.mock('./lib/defaultPersona', async (importOriginal) => {
  const orig = await importOriginal<typeof import('./lib/defaultPersona')>();
  return { ...orig, useMe: () => ({ loaded: false, defaultPersonaId: null }), setMeFromServer: () => {}, clearMe: () => {} };
});
vi.mock('./features/wall/wallStore', async (importOriginal) => {
  const orig = await importOriginal<typeof import('./features/wall/wallStore')>();
  return { ...orig, useWallFocusProject: () => null, resetWallOwner: () => {} };
});
vi.mock('./lib/videoStage', () => ({ __esModule: true, useVideoStage: () => null }));
vi.mock('./lib/breakpoints', async (importOriginal) => {
  const orig = await importOriginal<typeof import('./lib/breakpoints')>();
  return { ...orig, useIsMobile: () => false };
});
vi.mock('./hooks/useOnline', async (importOriginal) => {
  const orig = await importOriginal<typeof import('./hooks/useOnline')>();
  return { ...orig, useOnline: () => true };
});
vi.mock('./hooks/useThemeColor', () => ({ __esModule: true, useThemeColor: () => {} }));
vi.mock('./lib/uiInspector', () => ({
  __esModule: true, useUiInspector: () => false, setUiInspectorAdmin: () => {}, wireUiInspectorHotkey: () => {},
}));

// ── lib-модули со side-эффектами: no-op ──
vi.mock('./lib/offline', () => ({
  __esModule: true, initConnectivity: () => {}, invalidateTokenCache: () => {},
  readStoredToken: () => (globalThis as any).localStorage.getItem('cc_token'),
  readStoredUserId: () => (globalThis as any).localStorage.getItem('cc_user_id'),
}));
vi.mock('./lib/selectionScope', () => ({ __esModule: true, installSelectionScopes: () => {} }));
vi.mock('./lib/sync', () => ({
  __esModule: true, runOfflineSnapshot: () => Promise.resolve(), syncProjectFiles: () => Promise.resolve(), drainOfflineQueues: () => Promise.resolve(),
}));
vi.mock('./lib/pinnedProjects', () => ({ __esModule: true, recordRecentProject: () => {} }));
vi.mock('./lib/idb', () => ({ __esModule: true, idbClear: () => {} }));
vi.mock('./lib/chatContext/forget', () => ({ __esModule: true, resetChatContextMemory: () => {} }));
vi.mock('./lib/ai/awaiting', () => ({ __esModule: true, resetAiAwaiting: () => {} }));
vi.mock('./lib/modelProvidersNav', () => ({ __esModule: true, requestOpenModelsSpend: () => {} }));
vi.mock('./lib/notifications', () => ({ __esModule: true, ensureNotificationsSubscribed: () => {} }));
vi.mock('./lib/contextPrefs', () => ({ __esModule: true, setCtxThresholdsFromServer: () => {} }));
vi.mock('./lib/models', () => ({ __esModule: true, loadModels: () => Promise.resolve([]) }));
vi.mock('./lib/modules', () => ({ __esModule: true, loadModules: () => Promise.resolve([]) }));
vi.mock('./lib/pendingProjectChat', async (importOriginal) => ({ ...(await importOriginal<typeof import('./lib/pendingProjectChat')>()), pendingChatOnPop: () => null }));
vi.mock('./features/projects/useAllProjects', () => ({ __esModule: true, onProjectIconBackfilled: () => () => {} }));
// eslint-disable-next-line design/no-raw-color -- тестовый мок цвета проекта, не дизайн-токен
vi.mock('./features/projects/projectUtil', () => ({ __esModule: true, projectMainColor: () => '#000' }));
vi.mock('./features/telemetry/incidentLink', () => ({ __esModule: true, setPendingIncident: () => {}, INCIDENT_OPEN_EVENT: 'cc-open-incident' }));
vi.mock('./features/onboarding/OnboardingPage', () => ({
  __esModule: true, IntroChatPage: () => null, ProjectIntroChatPage: () => null, OPEN_INTRO_EVENT: 'cc-open-intro',
}));
vi.mock('./lib/wallMode', () => ({
  __esModule: true, getWallReturn: () => null, isWallActive: () => false, setWallActive: () => {}, setWallReturn: () => {},
}));
vi.mock('./lib/workspaceState', () => ({
  __esModule: true, loadWorkspaceState: () => null, saveWorkspaceState: () => {},
  loadFileFullscreenPref: () => false, saveFileFullscreenPref: () => {}, isLeftTab: () => false,
}));

// ── страницы и оверлеи: лёгкие заглушки (не тянут свои тяжёлые зависимости) ──
// vi.mock хойстится выше top-level констант, поэтому фабрику заглушки — в vi.hoisted
const { makeStub } = vi.hoisted(() => {
  const { createElement } = require('react');
  return { makeStub: (name: string) => ({ __esModule: true, [name]: () => createElement('div', { 'data-stub': name }) }) };
});
// WorkspacePage — записывающая заглушка (QA-D2b): пробуждение уже смонтированной страницы —
// событие cc-pending-project-chat из openNotificationUrl; сам центр (какой чат показан)
// доказан WorkspacePage.deeplinkChat.test.ts: он открывает ровно чат из этого канала.
const { wsWakeups } = vi.hoisted(() => ({ wsWakeups: [] as string[] }));
vi.mock('./pages/WorkspacePage', async () => {
  const { createElement, useEffect } = await import('react');
  return {
    __esModule: true,
    WorkspacePage: () => {
      useEffect(() => {
        const onWake = () => { wsWakeups.push('cc-pending-project-chat'); };
        window.addEventListener('cc-pending-project-chat', onWake);
        return () => window.removeEventListener('cc-pending-project-chat', onWake);
      }, []);
      return createElement('div', { 'data-stub': 'WorkspacePage' });
    },
  };
});
vi.mock('./pages/LoginPage', () => makeStub('LoginPage'));
vi.mock('./pages/ProjectListPage', () => makeStub('ProjectListPage'));
vi.mock('./pages/ChatsPage', () => makeStub('ChatsPage'));
vi.mock('./pages/HomePage', () => makeStub('HomePage'));
vi.mock('./pages/WallPage', () => makeStub('WallPage'));
vi.mock('./pages/ModulesPage', () => makeStub('ModulesPage'));
vi.mock('./features/tasks/CalendarPage', () => makeStub('CalendarPage'));
vi.mock('./pages/personas/PersonasStudioScreen', () => makeStub('PersonasStudioScreen'));
// Заглушка студии специальностей — «видимый» прокси: реальный экран при монтировании и на
// hashchange читает адрес (parseHash) и по нему выбирает витрину/профиль/старые формы
// (SpecialtiesStudioScreen.tsx:28-62). Здесь то же решение по тому же hash: если ветка
// навигации App схлопнула адрес до #/specialties, рисуется витрина, а не профиль/форма,
// и тест краснеет на ВИДИМОМ состоянии, а не только на снимке истории.
vi.mock('./pages/specialties/SpecialtiesStudioScreen', async () => {
  const { createElement } = await import('react');
  const { parseHash } = await import('./lib/nav');
  const SpecialtiesStudioScreen = () => {
    const t = parseHash();
    if (!t || t.screen !== 'specialties') return createElement('div', { 'data-stub': 'SpecialtiesStudioScreen' });
    if (t.specialtyCreate) return createElement('div', null, 'SpecialtiesCreateForm');
    if (t.specialtyEdit) return createElement('div', null, `SpecialtiesEditForm:${t.specialtyKey}`);
    if (t.specialtyKey) return createElement('div', null, `SpecialtiesProfile:${t.specialtyKey}`);
    return createElement('div', { 'data-stub': 'SpecialtiesStudioScreen' }, 'SpecialtiesCatalog');
  };
  return { __esModule: true, SpecialtiesStudioScreen };
});
vi.mock('./features/knowledge/KnowledgePage', () => makeStub('KnowledgePage'));
vi.mock('./features/telemetry/TelemetryPage', () => makeStub('TelemetryPage'));
vi.mock('./features/notifications/NotificationsPage', () => makeStub('NotificationsPage'));
vi.mock('./components/modules/ModuleScreen', () => makeStub('ModuleScreen'));
vi.mock('./features/video/VideoFloat', () => makeStub('VideoFloat'));
vi.mock('./features/video/VideoStageFrame', () => makeStub('VideoStageFrame'));
vi.mock('./components/UpdatePrompt', () => makeStub('UpdatePrompt'));
vi.mock('./components/NotificationToasts', () => makeStub('NotificationToasts'));
vi.mock('./components/DeployHost', () => makeStub('DeployHost'));
vi.mock('./components/ProductHistory', () => makeStub('ProductHistory'));
vi.mock('./components/GlobalSearch', () => makeStub('GlobalSearch'));
vi.mock('./components/ai/AiLauncher', () => makeStub('AiLauncher'));
vi.mock('./features/inspector/UiInspectorOverlay', () => makeStub('UiInspectorOverlay'));

// ── App (default export) ──
import App from './App';

const project: Project = {
  id: 'p1', name: 'Проект', rootPath: '/p', createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
  tagRegistry: [], subjectRegistry: [], subjectsSweepSince: null,
} as Project;

// Окно для обоих describe: installFakeDom + настоящий location/history/listeners
// (installFakeDom сбрасывает window/location — возвращаем диплинк и историю).
function setupTestWindow() {
  vi.useFakeTimers();
  installFakeDom();
  const win = globalThis as any;
  win.window.location = { hash: '#/project/p1/feature/f1', href: 'http://x/', origin: 'http://x', protocol: 'http:', host: 'x', pathname: '/', search: '' };
  win.window.history = { state: null, pushState: (s: any, _t: string, h: string) => { win.window.history.state = s; win.window.location.hash = h; }, replaceState: (s: any, _t: string, h: string) => { win.window.history.state = s; win.window.location.hash = h; }, back: () => {}, go: () => {}, forward: () => {}, length: 1 };
  const winListeners: Record<string, Set<Function>> = {};
  win.window.addEventListener = (t: string, f: Function) => { (winListeners[t] ??= new Set()).add(f); };
  win.window.removeEventListener = (t: string, f: Function) => { winListeners[t]?.delete(f); };
  win.window.dispatchEvent = (e: any) => { (winListeners[e?.type] ?? new Set()).forEach(f => f(e)); return true; };
  win.window.setTimeout = win.setTimeout; win.window.clearTimeout = win.clearTimeout;
  win.window.setInterval = win.setInterval; win.window.clearInterval = win.clearInterval;
  win.window.fetch = () => Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
  win.window.getSelection = () => null;
  win.window.requestAnimationFrame = (cb: any) => { cb(0); return 1; };
  win.window.cancelAnimationFrame = () => {};
  win.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  win.getComputedStyle = () => ({ paddingLeft: '0px', paddingRight: '0px' });
  win.MutationObserver = class { observe() {} disconnect() {} takeRecords() { return []; } };
  win.IntersectionObserver = class { observe() {} unobserve() {} disconnect() {} };
  win.Image = class { set src(_v: string) {} onload: any; onerror: any; width = 0; height = 0; };
}

describe('App: диплинк #/project/{pid}/feature/{fid} — проект не запомнен, /me позже', () => {
  beforeEach(() => {
    setupTestWindow();
    store.clear(); sstore.clear();
    flagsTest.reset(); // «не загружено»: toHash не схлопывает сегмент feature до ответа /me
    // auth задан (токен в localStorage) → эффект диплинка запустится; проект НЕ запомнен
    store.set('cc_token', 't');
    store.set('cc_server_url', 'http://x');
    store.set('cc_username', 'u');
    // OPEN_PROJECT_KEY (cc_open_project) ПУСТ — свежий браузер
    mockData.projects = [project];
  });
  afterEach(() => {
    vi.useRealTimers();
    uninstallFakeDom();
    vi.restoreAllMocks();
  });

  it('navPush эффекта диплинка несёт featureId: getNav().feature = fid (адрес не схлопывается)', async () => {
    // До эффекта: адрес — диплинк, снимок истории ещё не сидирован (null)
    expect(parseHash('#/project/p1/feature/f1')?.featureId).toBe('f1');
    mount(createElement(App));
    // Эффект диплинка: api.projects.list() → setProject + navPush (асинхронно)
    await act(async () => { vi.advanceTimersByTime(100); });
    // КЛЮЧЕВОЕ (M1): в снимке истории feature = fid. Мутация «убрать feature из navPush»
    // красит этот тест (getNav().feature = null → адрес схлопнут в #/project/p1).
    expect(getNav()?.feature, 'featureId потерян в снимке истории (M1: адрес схлопнется)').toBe('f1');
    // Проект запомнен (OPEN_PROJECT_KEY) и адрес — #/project/p1/feature/f1
    expect(JSON.parse(store.get('cc_open_project') ?? 'null')?.id).toBe('p1');
    expect((globalThis as any).window.location.hash).toContain('/feature/f1');
  });
});

// ═══ М-3 (дефект 13e12295): диплинк #/project/{pid}/file/{path} теряет /file/ в адресе ═══
// Сид-эффект и эффект диплинка App пушили снимок с file: null — адрес схлопывался в
// #/project/{pid}: на экране файла ВИДЕН мобильный таббар (shouldHideTabbar гасит его
// по hash, FILE_HASH_SEGMENT в tabStack.ts), а системный «назад» вёл иначе, чем при
// входе из шторки. Файл диплинка обязан ехать в снимке (toHash пишет сегмент /file/).
// initialHash фиксируется при ИМПОРТЕ App, поэтому хэш файла задаётся до повторного
// импорта модуля (тот же приём, что у mountAtSpend ниже).
describe('App: диплинк #/project/{pid}/file/{path} — снимок и адрес сохраняют /file/ (М-3)', () => {
  beforeEach(() => {
    setupTestWindow();
    store.clear(); sstore.clear();
    flagsTest.reset();
    store.set('cc_token', 't');
    store.set('cc_server_url', 'http://x');
    store.set('cc_username', 'u');
    mockData.fail = false;
    mockData.projects = [project];
  });
  afterEach(() => {
    vi.useRealTimers();
    uninstallFakeDom();
    vi.restoreAllMocks();
  });

  // Повторный импорт App с адресом файлового диплинка (initialHash считается при импорте)
  async function mountAtFileDeeplink() {
    (globalThis as any).window.location.hash = '#/project/p1/file/big.txt';
    const doc = (globalThis as any).document;
    if (doc && !doc.documentElement) {
      doc.documentElement = {
        nodeType: 1, nodeName: 'HTML', dataset: {}, attributes: {}, childNodes: [],
        style: { setProperty: () => {}, removeProperty: () => {} },
        addEventListener: () => {}, removeEventListener: () => {}, appendChild: (c: any) => c,
        setAttribute: () => {}, getAttribute: () => null,
      };
    }
    vi.resetModules();
    const { default: AppFile } = await import('./App');
    const { container } = mount(createElement(AppFile));
    await act(async () => { vi.advanceTimersByTime(100); });
    return container;
  }

  it('свежий браузер (проект не запомнен): эффект диплинка несёт файл (мутация: file: null → red)', async () => {
    // OPEN_PROJECT_KEY пуст — проект открывает эффект диплинка (ветка «другой проект»)
    await mountAtFileDeeplink();
    expect(getNav()?.file, 'файл потерян в снимке (М-3: адрес схлопнется в #/project/p1)').toBe('big.txt');
    const hash = (globalThis as any).window.location.hash as string;
    expect(hash, 'адрес потерял /file/ (М-3)').toContain('/file/big.txt');
    // Механика таббара: hash с /file/ гасит таббар (инвариант Ф3)
    expect(shouldHideTabbar(hash), 'таббар не погасится по hash (М-3)').toBe(true);
    // Канал WorkspacePage записан: файл там откроется (App пишет его при импорте)
    expect(sstore.get('cc_pending_file'), 'канал открытия файла не записан').toBe('p1|big.txt');
  });

  it('проект запомнен: сид-эффект несёт файл (мутация: fileFromHash → null → red)', async () => {
    // Проект восстановлен из OPEN_PROJECT_KEY — адрес пишет сид-эффект (ветка «тот же проект»)
    store.set('cc_open_project', JSON.stringify(project));
    await mountAtFileDeeplink();
    expect(getNav()?.file, 'файл потерян в снимке (М-3: адрес схлопнется в #/project/p1)').toBe('big.txt');
    const hash = (globalThis as any).window.location.hash as string;
    expect(hash, 'адрес потерял /file/ (М-3)').toContain('/file/big.txt');
    expect(shouldHideTabbar(hash), 'таббар не погасится по hash (М-3)').toBe(true);
  });
});

// ═══ Ф-2.20 (дефект bc99a48f): внешний hashchange на страницу фичи ══════════════════
// Приложение живое (не первая загрузка), проект не открыт: человек вставляет адрес
// #/project/{pid}/feature/{fid} или идёт по внешней ссылке. До правки ветка onHash
// «проект без глубокой цели» открывала сайдбар проекта и теряла featureId из адреса —
// сама страница фичи не открывалась (карточку «шаблон изменился» не видели именно потому,
// что экран фичи не был открыт). Ключевое: featureId доезжает до снимка истории —
// его читает инициализатор openFeatureId WorkspacePage при монтировании (тот же M1-канал).
describe('App: внешний hashchange на #/project/{pid}/feature/{fid} — открывает страницу фичи', () => {
  beforeEach(() => {
    setupTestWindow();
    store.clear(); sstore.clear();
    flagsTest.reset();
    store.set('cc_token', 't');
    store.set('cc_server_url', 'http://x');
    store.set('cc_username', 'u');
    // Приложение на дашборде, проект не открыт: адрес фичи приходит ИЗВНЕ, на живой странице.
    // initialHash этого файла — feature-диплинк (он берётся при импорте App, сменить его
    // нельзя), поэтому начальный эффект диплинка нейтрализован пустым списком проектов и
    // гасится до смены адреса; проект появляется только к внешнему hashchange. Иначе тест
    // green'ил бы и без правки: navPush начального эффекта сам нёс бы feature (M1).
    (globalThis as any).window.location.hash = '#/home';
    mockData.projects = [];
  });
  afterEach(() => {
    vi.useRealTimers();
    uninstallFakeDom();
    vi.restoreAllMocks();
  });

  it('hashchange: снимок и адрес несут featureId (мутация: убрать ветку onHash → краснеет)', async () => {
    mount(createElement(App));
    await act(async () => { vi.advanceTimersByTime(100); });
    // Начальный эффект диплинка отработал на пустом списке: проект не открыт, снимка с фичей нет
    expect(getNav()?.feature ?? null).toBe(null);
    // Проект доступен — и человек вставляет адрес фичи (как page.goto в e2e: меняется только
    // hash, без перезагрузки)
    mockData.projects = [project];
    (globalThis as any).window.location.hash = '#/project/p1/feature/f1';
    (globalThis as any).window.dispatchEvent(new CustomEvent('hashchange'));
    await act(async () => { vi.advanceTimersByTime(100); });
    // КЛЮЧЕВОЕ: featureId в снимке истории (WorkspacePage откроет по нему страницу при
    // монтировании), адрес не схлопнулся в #/project/p1. Мутация «убрать ветку feature в
    // onHash» красит тест: следующая ветка зовёт openProjectFromHome без featureId.
    expect(getNav()?.feature, 'featureId потерян: страница фичи не открылась').toBe('f1');
    expect((globalThis as any).window.location.hash).toContain('/feature/f1');
  });
});

// ═══ Ф-хв (ревью Ф9b-д4, зам. 1 и 4): запасный переход из раздела «Чаты» ═══════════
// Чип «← к фиче» вне воркспейса шлёт cc-open-project-feature с chatId: обработчик
// открывает проект со страницей фичи И пишет чат в канал выбора cc_pending_project_chat
// (тот же, что диплинк) — иначе WorkspacePage при монтировании нужный чат не выберет.
// Плюс два отказных тоста (проект не найден / список не загрузился) — раньше без тестов.
describe('App: cc-open-project-feature — канал выбора чата и отказные тосты', () => {
  beforeEach(() => {
    setupTestWindow();
    store.clear(); sstore.clear();
    flagsTest.reset();
    store.set('cc_token', 't');
    store.set('cc_server_url', 'http://x');
    store.set('cc_username', 'u');
    mockData.fail = false;
    mockData.projects = [project];
    toastMock.calls.length = 0;
  });
  afterEach(() => {
    vi.useRealTimers();
    uninstallFakeDom();
    vi.restoreAllMocks();
  });

  const openFeature = () => {
    (globalThis as any).window.dispatchEvent(
      new CustomEvent('cc-open-project-feature', { detail: { projectId: 'p1', featureId: 'f1', chatId: 'chat-1' } }),
    );
  };

  it('событие с chatId → канал cc_pending_project_chat записан (мутация: убрать запись → red)', async () => {
    mount(createElement(App));
    openFeature();
    await act(async () => { vi.advanceTimersByTime(100); });
    // КЛЮЧЕВОЕ: чат передан в канал выбора — тот же формат, что у диплинка («pid|chatId»).
    expect(sstore.get('cc_pending_project_chat'), 'чат не попал в канал выбора').toBe('p1|chat-1\n{"keepFeature":true}');
    // Снимок истории несёт фичу и чат.
    expect(getNav()?.feature, 'featureId потерян в снимке').toBe('f1');
    expect(getNav()?.chatId).toBe('chat-1');
  });

  it('проект не найден → тост «Проект фичи недоступен», канал не записан', async () => {
    mockData.projects = [];
    mount(createElement(App));
    openFeature();
    await act(async () => { vi.advanceTimersByTime(100); });
    expect(toastMock.calls.some(t => t.includes('Проект фичи недоступен')), 'тоста о недоступном проекте нет').toBe(true);
    expect((globalThis as any).sessionStorage.getItem('cc_pending_project_chat'), 'канал не должен быть написан').toBe(null);
  });

  it('список проектов не загрузился → тост «Не удалось открыть проект фичи»', async () => {
    mockData.fail = true;
    mount(createElement(App));
    openFeature();
    await act(async () => { vi.advanceTimersByTime(100); });
    expect(toastMock.calls.some(t => t.includes('Не удалось открыть проект фичи')), 'тоста о сбое списка нет').toBe(true);
    expect((globalThis as any).sessionStorage.getItem('cc_pending_project_chat'), 'канал не должен быть написан').toBe(null);
  });
});

// ═══ S2b-3c: прямой хэш #/spend на раздел выключенной/незарегистрированной подсистемы ═══
// Начальный таб #/spend ставится без гейта (App.tsx: screen 'spend' → SPEND_TAB, в отличие
// от notes, где гейт в useState и в реактивном fallbackIfNotesOff), и ветка рендера до
// S2b-3c рисовала пустоту, когда компонента нет в реестре. Ожидание: SubsystemDisabledState.
// initialHash фиксируется при ИМПОРТЕ App (App.tsx: const initialHash = parseHash()), поэтому
// здесь повторный импорт модуля (vi.resetModules) с хэшем '#/spend'; моки vi.mock сохраняются.
describe('App: #/spend при выключенной подсистеме — SubsystemDisabledState, не пустота', () => {
  beforeEach(() => {
    setupTestWindow();
    store.clear(); sstore.clear();
    flagsTest.reset();
    store.set('cc_token', 't');
    store.set('cc_server_url', 'http://x');
    store.set('cc_username', 'u');
    mockData.fail = false;
    mockData.projects = [];
    // Дефолт: выключено и не зарегистрировано (тот же, что у прежних кейсов файла)
    subsysMock.enabled = false;
    subsysMock.manifest = null;
    subsysMock.tab = null;
  });
  afterEach(() => {
    vi.useRealTimers();
    uninstallFakeDom();
    vi.restoreAllMocks();
  });

  // Повторный импорт App с хэшем '#/spend' и ожидание конца /me-цикла (me → null →
  // .finally → authChecking off; потолок таймера 3 с). Возвращает контейнер монтирования.
  async function mountAtSpend() {
    (globalThis as any).window.location.hash = '#/spend';
    // Повторно исполняемые модули пишут в documentElement на уровне модуля
    // (themeMode.applyTheme) — у FDoc из installFakeDom его нет; даём минимальный.
    const doc = (globalThis as any).document;
    if (doc && !doc.documentElement) {
      doc.documentElement = {
        nodeType: 1, nodeName: 'HTML', dataset: {}, attributes: {}, childNodes: [],
        style: { setProperty: () => {}, removeProperty: () => {} },
        addEventListener: () => {}, removeEventListener: () => {}, appendChild: (c: any) => c,
        setAttribute: () => {}, getAttribute: () => null,
      };
    }
    vi.resetModules();
    const { default: AppAtSpend } = await import('./App');
    const { container } = mount(createElement(AppAtSpend));
    await act(async () => { vi.advanceTimersByTime(3100); });
    return container;
  }

  it('выключена/не зарегистрирована → «Раздел выключен администратором» (мутация: убрать ветку → red)', async () => {
    const container = await mountAtSpend();
    const text = textNodes(container).join(' ');
    expect(text, 'заглушка выключенного раздела не отрисована').toContain('Раздел выключен администратором');
  });

  it('зарегистрированный таб + выключена → заглушка с именем раздела, таб не монтируется (мутация: убрать && isSubsystemEnabled → red)', async () => {
    // Основной продуктовый вариант шага: админ выключил зарегистрированный «Расходы»,
    // у пользователя прямая ссылка #/spend. Таб ЕСТЬ в реестре (ActiveSubsystemTab
    // ненулевой) — и всё равно не должен монтироваться: только заглушка с именем
    // раздела из манифеста. Прежний кейс моделировал «выключенную» как «нет таба»,
    // поэтому выбивание isSubsystemEnabled из условия он не замечает (R-S2b-3c).
    subsysMock.manifest = { key: 'spend', title: 'Расходы', order: 40 };
    subsysMock.tab = () => createElement('div', null, 'SpendPageStubDisabled');
    const container = await mountAtSpend();
    const text = textNodes(container).join(' ');
    expect(text, 'заглушка с именем раздела не отрисована').toContain('Раздел «Расходы» выключен администратором');
    expect(text, 'таб выключенной подсистемы не должен монтироваться').not.toContain('SpendPageStubDisabled');
  });

  it('включена + зарегистрирована → компонент раздела, заглушки нет', async () => {
    subsysMock.enabled = true;
    subsysMock.manifest = { key: 'spend', title: 'Расходы', order: 40 };
    subsysMock.tab = () => createElement('div', null, 'SpendPageStub');
    const container = await mountAtSpend();
    const text = textNodes(container).join(' ');
    expect(text, 'компонент раздела не отрисован').toContain('SpendPageStub');
    expect(text, 'заглушка не должна появляться при включённой подсистеме').not.toContain('выключен администратором');
  });
});

// ═══ QA-D2b (вторая половина дефекта e18f03f2): смена hash на чат ВНУТРИ приложения ══════
// Ссылка #/project/{P}/chat/{chatId} вставлена или нажата в уже открытом приложении, без
// перезагрузки: адрес меняется, экран оставался прежним — прежний гейт `if (getNav()) return`
// глушил любую смену hash, пока в истории есть снимок (внутри приложения он и есть).
// Ожидание: тот же канал, что диплинк при загрузке (App.tsx:126 / openNotificationUrl) —
// pending + пробуждение открытой страницы; сам центр доказан WorkspacePage.deeplinkChat.test.ts.

describe('App: смена hash на чат внутри приложения — тот же канал, что диплинк (QA-D2b)', { timeout: 15_000 }, () => {
  beforeEach(() => {
    setupTestWindow();
    store.clear(); sstore.clear();
    flagsTest.reset();
    store.set('cc_token', 't');
    store.set('cc_server_url', 'http://x');
    store.set('cc_username', 'u');
    mockData.fail = false;
    mockData.projects = [project];
    toastMock.calls.length = 0;
    wsWakeups.length = 0;
  });
  afterEach(() => {
    vi.useRealTimers();
    uninstallFakeDom();
    vi.restoreAllMocks();
  });

  // Проект открыт диплинком из initialHash (#/project/p1/feature/f1): эффект диплинка зовёт
  // api.projects.list и пишет снимок в историю (navPush) — состояние «внутри приложения».
  async function openProjectInsideApp() {
    mount(createElement(App));
    await act(async () => { vi.advanceTimersByTime(100); });
    expect(getNav()?.project?.id, 'проект не открылся — состояние «внутри приложения» не сформировано').toBe('p1');
    wsWakeups.length = 0;
  }

  it('смена hash на другой чат: канал выбора записан, открытая страница разбужена (мутация: вернуть гейт по снимку → red)', async () => {
    const win = globalThis as any;
    await openProjectInsideApp();
    // Что делает клик по ссылке/вставка адреса: сменился hash и пришёл hashchange.
    // Снимок в истории — наш (состояние «внутри приложения» после navPush), а смена пришла
    // не от нашего navPush/navReplace — они hashchange не диспатчат.
    win.window.location.hash = '#/project/p1/chat/chatGen';
    win.window.dispatchEvent(new Event('hashchange'));
    await act(async () => { vi.advanceTimersByTime(100); });
    // КЛЮЧЕВОЕ (QA-D2b): чат из адреса ушёл в тот же канал, что диплинк при загрузке,
    // и открытая WorkspacePage разбужена — откроется ровно он (см. deeplinkChat-тесты).
    // Мутация «вернуть if (getNav()) return» — красный: при прежнем коде ни канала, ни пробуждения.
    expect(sstore.get('cc_pending_project_chat'), 'чат из адреса не попал в канал выбора').toBe('p1|chatGen');
    expect(wsWakeups, 'открытая страница не разбужена').toContain('cc-pending-project-chat');
  });

  it('наш «назад» (popstate + hashchange одного обхода) — канала и пробуждения нет (защита прежнего гейта)', async () => {
    const win = globalThis as any;
    await openProjectInsideApp();
    // Порядок обхода истории: сначала popstate (снимок восстанавливает он), затем hashchange.
    const snapshot = { screen: 'project', project, view: 'chat', chatId: 'chatOld' };
    win.window.history.state = snapshot;
    win.window.location.hash = '#/project/p1/chat/chatOld';
    win.window.dispatchEvent({ type: 'popstate', state: snapshot });
    win.window.dispatchEvent(new Event('hashchange'));
    await act(async () => { vi.advanceTimersByTime(100); });
    // Наш переход уже восстановлен popstate — повторного выбора через канал быть не должно:
    // он перечитал бы список и переченил снимок сразу после восстановления.
    expect(win.sessionStorage.getItem('cc_pending_project_chat'), 'наш «назад» задублирован каналом выбора').toBe(null);
    expect(wsWakeups, 'наш «назад» задублирован пробуждением').toHaveLength(0);
  });

  // Доработка по возврату дельта-ревью 11c98624: обход истории к записи {feature, chatId} —
  // страница фичи, открытая из чата («Фича →», navPush WorkspacePage.tsx:2985; тот же класс
  // — канал чипа вне проекта, App.tsx:1318). Снимок записи несёт ОБА поля, а адрес (toHash,
  // nav.ts:62-73) — лишь сегмент /feature/: chatId в адрес не кладётся. Тест выше («наш
  // „назад“») закрывает только однополевую запись {chatId} — класс {feature, chatId} был
  // слепой зоной: snapshotMatchesHash сверял chatId, которого в адресе нет, со своей же
  // записью не совпадал, маркер обхода не ставился, гейт (App.tsx:1024) пропускал
  // cc-open-url — страница повторо-открывалась: дубль записи (navPush, WorkspacePage.tsx:2985)
  // и стёртый указатель «← К чату» (clearBackNav, WorkspacePage.tsx:2964).
  it('обход истории к записи {feature, chatId} — страница фичи не переоткрывается (R-дельта 11c98624)', async () => {
    const win = globalThis as any;
    await openProjectInsideApp();
    // Запись E: снимок с feature И chatId, адрес той же записи — только /feature/
    const snapshot = { screen: 'project', project, view: 'chat', feature: 'f1', chatId: 'chat-1' };
    win.window.history.state = snapshot;
    win.window.location.hash = '#/project/p1/feature/f1';
    // Порядок настоящего обхода: popstate (несёт снимок записи), затем hashchange того же
    // цикла — тот же порядок, что у теста выше.
    const reopened: unknown[] = [];
    const onOpenFeature = (e: Event) => { reopened.push((e as CustomEvent).detail); };
    win.window.addEventListener('cc-open-feature', onOpenFeature);
    win.window.dispatchEvent({ type: 'popstate', state: snapshot });
    win.window.dispatchEvent(new Event('hashchange'));
    await act(async () => { vi.advanceTimersByTime(100); });
    win.window.removeEventListener('cc-open-feature', onOpenFeature);
    // КЛЮЧЕВОЕ: обход уже восстановлен popstate — повторного открытия страницы быть не
    // должно. Страница переоткрывается только по cc-open-feature (обработчик
    // onOpenFeature): именно он зовёт clearBackNav (WorkspacePage.tsx:2964) и navPush
    // (2985) — ноль диспатчей значит запись не продублирована и указатель «← К чату»
    // не стёрт. До правки здесь прилетал {featureId, fromChatId: null, fromChat: false}
    // из-за несхожести chatId.
    expect(reopened, 'обход истории к записи {feature, chatId} повторо-открыл страницу фичи: chatId в адрес не кладётся, маркер обхода не поставился').toHaveLength(0);
    // Снимок записи цел: обход его не перезаписал (чат и фича на месте).
    expect(getNav()?.feature, 'feature пропал из снимка записи при обходе').toBe('f1');
    expect(getNav()?.chatId, 'chatId пропал из снимка записи при обходе').toBe('chat-1');
  });
});

// ═══ ee2959e0: внешний hashchange на под-адрес раздела «Специальности» ═══════════════════
// Приложение живое на другом разделе: человек вставляет #/specialties/{key}, .../{key}/edit
// или #/specialties/new. До правки onHash маппил раздел в голый switchHubTab('specialties'),
// тот писал navReplace({screen:'specialties'}) — адрес схлопывался до #/specialties ЕЩЁ до
// монтирования студии: открывалась витрина, /edit и /new не открывались. Холодная загрузка
// работала (сид-эффект переносит под-адрес), ломался только живой путь. Ожидание: под-адрес
// доезжает до снимка истории, адрес сохраняется, экран рисуется по нему (видимое состояние —
// заглушка студии читает тот же parseHash, что реальный экран).
describe('App: внешний hashchange на #/specialties/... — под-адрес не теряется (ee2959e0)', () => {
  beforeEach(() => {
    setupTestWindow();
    store.clear(); sstore.clear();
    flagsTest.reset();
    store.set('cc_token', 't');
    store.set('cc_server_url', 'http://x');
    store.set('cc_username', 'u');
    // Приложение живое на дашборде, проект не открыт (начальный диплинк-эффект — no-op
    // на пустом списке проектов): под-адрес специальности приходит ИЗВНЕ, на живой странице.
    (globalThis as any).window.location.hash = '#/home';
    mockData.projects = [];
  });
  afterEach(() => {
    vi.useRealTimers();
    uninstallFakeDom();
    vi.restoreAllMocks();
  });

  // Живое приложение на другом разделе: монтирование + отработка начальных эффектов
  async function mountLiveApp() {
    const { container } = mount(createElement(App));
    await act(async () => { vi.advanceTimersByTime(100); });
    return container;
  }

  // Смена hash на живой странице: так это делает браузер (вставка адреса, location.hash=…)
  async function externalHashChange(container: HTMLElement, hash: string) {
    const win = globalThis as any;
    win.window.location.hash = hash;
    win.window.dispatchEvent(new Event('hashchange'));
    await act(async () => { vi.advanceTimersByTime(100); });
    return textNodes(container).join(' ');
  }

  it('#/specialties/designer → профиль роли, адрес сохранён (мутация: убрать ветку onHash → red)', async () => {
    const container = await mountLiveApp();
    const text = await externalHashChange(container, '#/specialties/designer');
    // ВИДИМОЕ: студия смонтирована с открытым профилем роли, а не витриной списка
    expect(text, 'профиль роли не открылся (витрина вместо под-адреса)').toContain('SpecialtiesProfile:designer');
    // Адрес и снимок истории сохраняют под-адрес
    expect((globalThis as any).window.location.hash).toBe('#/specialties/designer');
    expect(getNav()?.specialty).toBe('designer');
    expect(getNav()?.specialtyEdit ?? false).toBe(false);
  });

  it('#/specialties/designer/edit → форма настройки роли, адрес сохранён (мутация: specialtyEdit → false → red)', async () => {
    const container = await mountLiveApp();
    const text = await externalHashChange(container, '#/specialties/designer/edit');
    expect(text, 'форма настройки не открылась (адрес схлопнут до #/specialties)').toContain('SpecialtiesEditForm:designer');
    expect((globalThis as any).window.location.hash).toBe('#/specialties/designer/edit');
    expect(getNav()?.specialty).toBe('designer');
    expect(getNav()?.specialtyEdit).toBe(true);
  });

  it('#/specialties/new → форма создания, адрес сохранён (мутация: specialtyCreate → false → red)', async () => {
    const container = await mountLiveApp();
    const text = await externalHashChange(container, '#/specialties/new');
    expect(text, 'форма создания не открылась (адрес схлопнут до #/specialties)').toContain('SpecialtiesCreateForm');
    expect((globalThis as any).window.location.hash).toBe('#/specialties/new');
    expect(getNav()?.specialtyCreate).toBe(true);
    expect(getNav()?.specialty ?? null).toBe(null);
  });

  // Ревью ee2959e0 (возврат QA-2, п.1): три кейса выше диспатчили ТОЛЬКО hashchange —
  // слепая зона. В реальном браузере внешняя смена hash порождает popstate РАНЬШЕ
  // hashchange (probe: ["popstate","hashchange"]): запись истории переиспользуется,
  // и снимок в popstate — от СТАРОГО адреса. Прежний onPop ставил маркер обхода
  // безусловно, и hashchange того же цикла выходил по гейту — раздел не открывался
  // ВООБЩЕ (фикс fb65565d8 ухудшил поведение против b6b695b1f).
  it('внешний hashchange с предшествующим popstate (снимок переиспользованной записи) — раздел открывается (ee2959e0)', async () => {
    const container = await mountLiveApp();
    const win = globalThis as any;
    // Порядок браузера: адрес меняется ПЕРВЫМ, затем popstate — со снимком
    // переиспользованной записи, то есть от СТАРОГО адреса (он не соответствует
    // новому hash), затем hashchange того же цикла
    win.window.location.hash = '#/specialties/designer';
    win.window.dispatchEvent({ type: 'popstate', state: getNav() });
    win.window.dispatchEvent(new Event('hashchange'));
    await act(async () => { vi.advanceTimersByTime(100); });
    const text = textNodes(container).join(' ');
    expect(text, 'профиль роли не открылся: гейт обхода глушит внешний hashchange после popstate').toContain('SpecialtiesProfile:designer');
    expect((globalThis as any).window.location.hash).toBe('#/specialties/designer');
    expect(getNav()?.specialty).toBe('designer');
  });
});
