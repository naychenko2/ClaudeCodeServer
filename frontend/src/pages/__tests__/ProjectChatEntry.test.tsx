// M2-E2 · проектный чат из двух списков и по ссылке к ЕДИНСТВЕННОМУ владельцу
// (раздел постановки, пути №7/№8/№14/№15 и регресс флага K6 из ревью E1):
//
// 1) вход из списка (c1, №7): тап по проектному чату в хост-списке НЕ открывает
//    чат в хосте, а направляет владельцу штатным диплинком
//    #/project/{pid}/chat/{chatId}. Область берётся из СЕССИИ (chat.projectId),
//    не из вида списка: строки всех трёх видов (список/по проектам/по фичам)
//    идут через selectChat, быстрый чат вида фич — через openChatById на тот
//    же адрес. Личный чат прежним каналом (ветка E1 цела).
// 2) ссылки (№15): #/chats/{id} с проектным чатом и #/project/{pid}/chat/{id}
//    (переход внутри приложения) дают тот же канал разрешения
//    (cc_pending_project_chat) и ту же запись истории, что тап из списка —
//    вход не меняет ни проект, ни сессию, поэтому набор ключей K1 у владельца
//    по построению один и тот же. Подтверждённого проекта нет — безопасный
//    список: без личной подмены, без записей; фиктивных сессий 0.
// 3) K6-регресс E1: флаг хоста поднимается ТОЛЬКО для личного чата. В момент
//    передачи проектного чата владельцу флаг ОПУЩЕН — слушатель реального
//    ContextSheet не уступает, REVEAL chatContext не уходит в никуда; у
//    личного чата флаг поднят и REVEAL ведёт шторка хоста (ветка E1).
// 4) проектEntryRace (c3): два тапа и одновременный приход адреса для одной
//    пары «проект/чат» — 1 переход и не более 1 билета; запоздалый ответ A
//    после старта B не меняет B; повтор открытой пары — 0 новых записей;
//    отказ не очищает ввод, повтор возможен; «назад» в окне полёта отменяет
//    вход (R-M2-BASE): запоздалый .then отбрасывается, билет гасится.
//    E2д-3 (R-M2-E2д): отмена — только на обход ПОЛЬЗОВАТЕЛЯ: собственный обход
//    в полёте (маркер beginSelfNav) вход не отменяет, запоздалый .then доводит
//    клик до открытия чата; билет чужой пары (перезаписан другим писателем)
//    отменой не снимается.
//    Мутация: убрать сверку актуальности пары в routeProjectChat (App) → кейс
//    «поздний A» краснеет; убрать снятие указателя при popstate → «назад» краснеет.
//    E2д-3: отмена на любом popstate без сверки маркера → «собственный обход»
//    краснеет; removeItem без сверки пары → «билет чужой пары» краснеет.
// 5) возврат (c2, №14): запись-источник уходит под проектной записью —
//    «назад» возвращает в раздел-источник; поиск/фильтр списка не трогаются.
//
// Гарнизон — объединение двух существующих паттернов: живой рендер ChatsPage
// (ChatsPage.mobilePanels) и монтаж App с заглушками страниц (App.deeplink).
// Тела панелей — стабы; WorkspacePage — записывающая заглушка канала (какой
// центр открыт доказан WorkspacePage.deeplinkChat.test.ts).

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import type { Project, Session } from '../../types';

// ── localStorage / sessionStorage / окно: читаются модулями при импорте ──
vi.hoisted(() => {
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
  (globalThis as any).__test_store = store;
  (globalThis as any).__test_sstore = sstore;
  const win: any = {
    location: { hash: '#/chats', href: 'http://x/', origin: 'http://x', protocol: 'http:', host: 'x', pathname: '/', search: '' },
    matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
  };
  (globalThis as any).window = win;
  const mkNode = () => ({
    nodeType: 1, nodeName: 'DIV', style: { setProperty: () => {}, removeProperty: () => {} },
    dataset: {}, attributes: {}, childNodes: [], appendChild: (c: any) => c,
    setAttribute: () => {}, getAttribute: () => null, addEventListener: () => {}, removeEventListener: () => {},
  });
  (globalThis as any).document = {
    documentElement: { style: { setProperty: () => {}, removeProperty: () => {} }, dataset: {} },
    body: mkNode(), head: mkNode(),
    createElement: mkNode, createElementNS: (_ns: string, t: string) => ({ ...mkNode(), nodeName: t.toUpperCase() }),
    createTextNode: (t: string) => ({ nodeType: 3, nodeValue: t }),
    getElementById: () => null, querySelector: () => null, querySelectorAll: () => [],
    addEventListener: () => {}, removeEventListener: () => {},
  };
});

// ── управляемая раскладка, счётчики API ──
const m = vi.hoisted(() => ({
  mobile: { value: true },
  listChats: vi.fn(async () => [] as unknown[]),
  getChat: vi.fn(async (_id: string) => null as unknown),
  projects: [] as unknown[],
  projectsFail: false,
  // одно отложенное разрешение списка проектов для projectEntryRace
  projectsDeferred: null as null | { promise: Promise<unknown[]>; resolve: (v: unknown[]) => void },
  createChatCalls: 0,
  createSessionCalls: 0,
}));

function makeApiProxy(): unknown {
  const target = function () { return Promise.resolve([]); };
  return new Proxy(target, {
    get: (_t, prop) => {
      if (prop === Symbol.toPrimitive) return () => '';
      if (prop === 'then') return undefined;
      if (prop === 'chats') {
        return new Proxy({}, {
          get: (_c, p) => {
            if (p === 'list') return m.listChats;
            if (p === 'get') return m.getChat;
            if (p === 'create') return () => { m.createChatCalls++; return Promise.resolve(null); };
            return makeApiProxy();
          },
        });
      }
      if (prop === 'projects') {
        return new Proxy({}, {
          get: (_c, p) => {
            if (p === 'list') {
              return () => {
                if (m.projectsDeferred) return m.projectsDeferred.promise;
                return m.projectsFail ? Promise.reject(new Error('list')) : Promise.resolve(m.projects);
              };
            }
            return makeApiProxy();
          },
        });
      }
      if (prop === 'sessions') {
        return new Proxy({}, {
          get: (_c, p) => {
            if (p === 'create') return () => { m.createSessionCalls++; return Promise.resolve(null); };
            return makeApiProxy();
          },
        });
      }
      if (prop === 'personas') {
        return new Proxy({}, {
          get: (_c, p) => {
            if (p === 'createChat') return () => { m.createChatCalls++; return Promise.resolve(null); };
            return makeApiProxy();
          },
        });
      }
      if (prop === 'tasks') {
        return new Proxy({}, {
          get: (_c, p) => {
            if (p === 'featuresIndex') return () => Promise.resolve({ features: [], chats: {} });
            if (p === 'listAll') return () => Promise.resolve([]);
            if (p === 'boardColumns') return () => Promise.resolve(null);
            return makeApiProxy();
          },
        });
      }
      if (prop === 'auth') {
        return new Proxy({}, { get: (_c, p) => (p === 'me' ? () => Promise.resolve(null) : makeApiProxy()) });
      }
      return makeApiProxy();
    },
    apply: () => Promise.resolve([]),
  });
}
vi.mock('../../lib/api', () => ({ api: makeApiProxy() }));

vi.mock('../../lib/signalr', () => {
  const sub = () => () => { };
  const act2 = () => Promise.resolve();
  return {
    __esModule: true,
    onMessage: sub, onReconnected: sub, onFilesChanged: sub, onPreviewMessage: sub,
    onLocalModelMessage: sub, onGitStatusChanged: sub, onAgentHubMessage: sub,
    onProjectAccessRevoked: sub,
    joinProject: act2, leaveProject: act2, joinSession: act2, leaveSession: act2,
    joinUser: act2, leaveUser: act2, sendMessage: act2, respondPermission: act2,
    interruptSession: act2, compactSession: act2, answerQuestion: act2, respondPlan: act2,
    respondTeamPlan: act2, respondTeamEscalation: act2, setMode: act2, resetConnection: act2,
    joinPreviewLog: act2, leavePreviewLog: act2,
  };
});
vi.mock('../../lib/terminalSignalr', () => {
  const act2 = () => Promise.resolve(null);
  const sub = () => () => {};
  return {
    __esModule: true,
    resetTerminalConnection: act2, createTerminal: act2, connectTerminal: act2,
    listTerminals: act2, stopTerminal: act2, renameTerminal: act2,
    sendTerminalInput: act2, resizeTerminal: act2, onTerminalMessage: sub,
  };
});
vi.mock('../../lib/agentHub', () => ({ __esModule: true, resetAgentHubs: () => {} }));

vi.mock('../../lib/breakpoints', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/breakpoints')>();
  return {
    ...actual,
    useIsMobile: () => m.mobile.value,
    useWindowWidth: () => (m.mobile.value ? 360 : 1280),
  };
});

// Тело чата и тела личных панелей: записывающие стабы (как mobilePanels)
const stubs = vi.hoisted(() => ({
  chatPanel: null as Record<string, unknown> | null,
  files: 0,
  context: 0,
}));
vi.mock('../../components/ChatPanel', async () => {
  const React = await import('react');
  return {
    __esModule: true,
    ChatPanel: (p: Record<string, any>) => {
      stubs.chatPanel = p;
      return React.createElement('div', { 'data-testid': 'chat-panel-stub', 'data-session': p.session?.id ?? null }, [
        React.createElement('div', { key: 'feed', 'data-selection-scope': 'chat' }, [
          React.createElement('div', { key: '0', 'data-feed-index': '0' }, 'реплика 1'),
          React.createElement('div', { key: '1', 'data-feed-index': '1' }, 'реплика 2'),
        ]),
        React.createElement('button', { key: 'back', 'data-testid': 'chat-back', onClick: () => p.onBack?.() }, 'Назад'),
        p.onOpenPanels
          ? React.createElement('button', { key: 'panels', 'data-testid': 'chat-panels', 'aria-label': 'Панели', onClick: () => p.onOpenPanels() }, 'Панели')
          : null,
      ]);
    },
  };
});
vi.mock('../../features/files/PersonalFilesPanel', async () => {
  const React = await import('react');
  return {
    __esModule: true,
    PersonalFilesPanel: (p: { sessionId: string }) => {
      stubs.files++;
      return React.createElement('div', { 'data-testid': 'files-stub', 'data-session': p.sessionId });
    },
  };
});
vi.mock('../../components/generation/ContextPanelHost', async () => {
  const React = await import('react');
  return {
    __esModule: true,
    ContextPanelHost: () => {
      stubs.context++;
      return React.createElement('div', { 'data-testid': 'context-stub' });
    },
  };
});

vi.mock('../../features/localModel/useLocalModelWatcher', () => ({ useLocalModelWatcher: () => { } }));

// Реестр — полный мок (как App.deeplink): настоящий тянет @module-federation,
// который в node-окружении падает на импорте. Значения констант — из
// registryCore (там же, где объявлены): слушатель ContextSheet читает
// registryCore, диспетчер ChatsPage — registry; расхождение сверсило бы REVEAL
const slotDefs = vi.hoisted(() => ({ v: [] as unknown[] }));
vi.mock('../../lib/subsystems/registry', () => ({
  __esModule: true,
  useSlot: () => slotDefs.v,
  useSlotItem: () => null,
  loadSubsystemRemotes: () => Promise.resolve(),
  getSubsystem: () => null,
  getSubsystemTab: () => undefined,
  getRegisteredSubsystems: () => [],
  useRegisteredSubsystems: () => [],
  REVEAL_PANEL_EVENT: 'cc-reveal-panel',
  SLOT_WORKSPACE_PANEL_DEF: 'workspace-panel-def',
  SLOT_COMPOSER_CHIP: 'composer-chip',
  SLOT_CONTEXT_KIND: 'context-kind',
}));

// Либы со side-эффектами App: no-op (как App.deeplink)
vi.mock('../../lib/offline', () => ({
  __esModule: true, initConnectivity: () => {}, invalidateTokenCache: () => {},
  readStoredToken: () => (globalThis as any).localStorage.getItem('cc_token'),
  readStoredUserId: () => (globalThis as any).localStorage.getItem('cc_user_id'),
  isOnline: () => true, subscribeOnline: () => () => {},
  getConnectionDisplayState: () => 'online', subscribeConnectionDisplayState: () => () => {},
  confirmOffline: () => Promise.resolve(),
  request: () => Promise.resolve([]),
  // пассивный кэш файлов/заметок (задачи, плашки, вытеснения) — no-op-форма
  isLegacyPassiveKey: () => false, isLegacyFileContentKey: () => false,
  passiveCachePrefix: () => null, passiveCacheKey: () => null,
  writePassiveRangeEntry: () => Promise.resolve(), flushPassiveWrites: () => Promise.resolve(),
  flushFileEviction: () => Promise.resolve(), runPassiveMaintenance: () => Promise.resolve(),
  rangeRecordsEstimate: () => 0, onPassiveEvict: () => () => {},
  fileContentCachePrefix: () => null, setFileClassBudget: () => {},
  setKeptFilePaths: () => {}, keepFilePath: () => {}, unkeepFilePath: () => {}, isKeptFilePath: () => false,
  OfflineError: class extends Error {}, RequestTimeoutError: class extends Error {},
  setOnline: () => {}, setConnectionState: () => {},
  cachedToken: () => null, writeStoredToken: () => {},
}));
vi.mock('../../lib/selectionScope', () => ({ __esModule: true, installSelectionScopes: () => {} }));
vi.mock('../../lib/sync', () => ({
  __esModule: true, runOfflineSnapshot: () => Promise.resolve(), syncProjectFiles: () => Promise.resolve(), drainOfflineQueues: () => Promise.resolve(),
}));
vi.mock('../../lib/pinnedProjects', () => ({ __esModule: true, recordRecentProject: () => {} }));
vi.mock('../../lib/idb', () => ({
  __esModule: true, idbClear: () => Promise.resolve(),
  idbGet: () => Promise.resolve(undefined), idbSet: () => Promise.resolve(0), idbDelete: () => Promise.resolve(undefined),
  idbCountRange: () => Promise.resolve(0), idbRangeStamps: () => Promise.resolve([]), idbKeys: () => Promise.resolve([]),
  outboxPut: () => Promise.resolve(0), outboxGet: () => Promise.resolve(undefined), outboxDelete: () => Promise.resolve(undefined),
  outboxAll: () => Promise.resolve([]),
  noteContentPut: () => Promise.resolve(0), noteContentGet: () => Promise.resolve(undefined),
  noteContentDelete: () => Promise.resolve(undefined), noteContentAll: () => Promise.resolve([]),
  notesOutboxPut: () => Promise.resolve(0), notesOutboxDelete: () => Promise.resolve(undefined), notesOutboxAll: () => Promise.resolve([]),
}));
vi.mock('../../lib/chatContext/forget', () => ({ __esModule: true, resetChatContextMemory: () => {} }));
vi.mock('../../lib/ai/awaiting', () => ({
  __esModule: true, resetAiAwaiting: () => {}, ensureAiAwaitingLoaded: () => Promise.resolve(), useAiAwaiting: () => [],
}));
vi.mock('../../lib/modelProvidersNav', () => ({ __esModule: true, requestOpenModelsSpend: () => {} }));
vi.mock('../../lib/notifications', () => ({ __esModule: true, ensureNotificationsSubscribed: () => {} }));
vi.mock('../../lib/contextPrefs', () => ({ __esModule: true, setCtxThresholdsFromServer: () => {} }));
vi.mock('../../lib/models', () => ({ __esModule: true, loadModels: () => Promise.resolve([]) }));
vi.mock('../../lib/modules', () => ({ __esModule: true, loadModules: () => Promise.resolve([]) }));
vi.mock('../../features/wall/wallStore', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../features/wall/wallStore')>();
  return { ...orig, useWallFocusProject: () => null, resetWallOwner: () => {} };
});
vi.mock('../../lib/wallMode', () => ({
  __esModule: true, getWallReturn: () => null, isWallActive: () => false, setWallActive: () => {}, setWallReturn: () => {},
}));
vi.mock('../../lib/workspaceState', () => ({
  __esModule: true, loadWorkspaceState: () => null, saveWorkspaceState: () => {},
  loadFileFullscreenPref: () => false, saveFileFullscreenPref: () => false, isLeftTab: () => false,
}));
vi.mock('../../lib/pendingProjectChat', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/pendingProjectChat')>()), pendingChatOnPop: () => null,
}));
vi.mock('../../hooks/useOnline', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../hooks/useOnline')>();
  return { ...orig, useOnline: () => true };
});
vi.mock('../../hooks/useThemeColor', () => ({ __esModule: true, useThemeColor: () => {} }));
vi.mock('../../lib/uiInspector', () => ({
  __esModule: true, useUiInspector: () => false, setUiInspectorAdmin: () => {}, wireUiInspectorHotkey: () => {},
}));
vi.mock('../../lib/subsystems', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../lib/subsystems')>();
  return { ...orig, useSubsystem: () => false, isSubsystemEnabled: () => false, setAllSubsystems: () => {} };
});
vi.mock('../../features/projects/useAllProjects', () => ({ __esModule: true, onProjectIconBackfilled: () => () => {} }));
// eslint-disable-next-line design/no-raw-color -- тестовый мок цвета проекта, не дизайн-токен
vi.mock('../../features/projects/projectUtil', () => ({ __esModule: true, projectMainColor: () => '#000' }));
vi.mock('../../features/telemetry/incidentLink', () => ({ __esModule: true, setPendingIncident: () => {}, INCIDENT_OPEN_EVENT: 'cc-open-incident' }));
vi.mock('../../features/onboarding/OnboardingPage', () => ({
  __esModule: true, IntroChatPage: () => null, ProjectIntroChatPage: () => null, OPEN_INTRO_EVENT: 'cc-open-intro',
}));
vi.mock('../../components/HubTabs', async () => {
  const model = await import('../../components/hubTabsModel');
  return { __esModule: true, moduleIdOf: model.moduleIdOf, subsystemKeyOf: model.subsystemKeyOf, subsystemTabValue: model.subsystemTabValue };
});
vi.mock('../../components/HubHeader', async () => {
  const React = await import('react');
  return {
    __esModule: true,
    // Компонент — заглушка (шапка не предмет кейсов); константы — для App
    HubHeader: () => React.createElement('div', { 'data-stub': 'HubHeader' }),
    PRODUCT_HISTORY_EVENT: 'open-product-history',
    productHistorySeenKey: (userId?: string | null) => `cc_ph_seen${userId ? '_' + userId : ''}`,
  };
});

// Страницы: лёгкие заглушки. ChatsPage — НАСТОЯЩИЙ (вход из списка — предмет
// кейсов); WorkspacePage — записывающая заглушка канала.
const { makeStub, wsWakeups } = vi.hoisted(() => {
  const { createElement } = require('react');
  return {
    makeStub: (name: string) => ({ __esModule: true, [name]: () => createElement('div', { 'data-stub': name }) }),
    wsWakeups: [] as string[],
  };
});
vi.mock('../../pages/WorkspacePage', async () => {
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
vi.mock('../../pages/LoginPage', () => makeStub('LoginPage'));
vi.mock('../../pages/ProjectListPage', () => makeStub('ProjectListPage'));
vi.mock('../../pages/HomePage', () => makeStub('HomePage'));
vi.mock('../../pages/WallPage', () => makeStub('WallPage'));
vi.mock('../../pages/ModulesPage', () => makeStub('ModulesPage'));
vi.mock('../../features/tasks/CalendarPage', () => makeStub('CalendarPage'));
vi.mock('../../features/personas/PersonasPage', () => makeStub('PersonasPage'));
vi.mock('../../features/personas/SpecialtiesPage', () => makeStub('SpecialtiesPage'));
vi.mock('../../features/knowledge/KnowledgePage', () => makeStub('KnowledgePage'));
vi.mock('../../features/telemetry/TelemetryPage', () => makeStub('TelemetryPage'));
vi.mock('../../features/notifications/NotificationsPage', () => makeStub('NotificationsPage'));
vi.mock('../../components/modules/ModuleScreen', () => makeStub('ModuleScreen'));
vi.mock('../../features/video/VideoFloat', () => makeStub('VideoFloat'));
vi.mock('../../features/video/VideoStageFrame', () => makeStub('VideoStageFrame'));
vi.mock('../../components/UpdatePrompt', () => makeStub('UpdatePrompt'));
vi.mock('../../components/NotificationToasts', () => makeStub('NotificationToasts'));
vi.mock('../../components/DeployHost', () => makeStub('DeployHost'));
vi.mock('../../components/ProductHistory', () => makeStub('ProductHistory'));
vi.mock('../../components/GlobalSearch', () => makeStub('GlobalSearch'));
vi.mock('../../components/ai/AiLauncher', () => makeStub('AiLauncher'));
vi.mock('../../features/inspector/UiInspectorOverlay', () => makeStub('UiInspectorOverlay'));

// ── окружение: fakeDom ставится ОДИН раз до импортов модулей-слушателей ──
const { installFakeDom, uninstallFakeDom, mount, findNodeByAttr, reactProps } = await import(
  '../../components/chat/__tests__/fakeDom'
);
installFakeDom();
// Постоянный реестр слушателей окна: installFakeDom пересоздаёт window, а
// модульные слушатели (ContextSheet) регистрируются при импорте — реестр живёт
// между тестами, чистятся только слушатели смонтированных компонентов
const winListeners: Record<string, Set<Function>> = {};
{
  const win = (globalThis as any).window;
  // installFakeDom подменяет window: адрес возвращаем ДО импортов, читающих
  // window.location на уровне модуля (App.tsx devBoom/initialHash)
  win.location = { hash: '#/chats', href: 'http://x/', origin: 'http://x', protocol: 'http:', host: 'x', pathname: '/', search: '' };
  win.addEventListener = (t: string, f: Function) => { (winListeners[t] ??= new Set()).add(f); };
  win.removeEventListener = (t: string, f: Function) => { winListeners[t]?.delete(f); };
  win.dispatchEvent = (e: { type: string }) => { winListeners[e.type]?.forEach(fn => fn(e)); return true; };
}

const { ChatsPage } = await import('../ChatsPage');
const App = (await import('../../App')).default;
const { REVEAL_PANEL_EVENT } = await import('../../lib/subsystems/registry');
const { mobileSheetHostActive } = await import('../workspace/mobilePanels');
const sheetCtx = await import('../../components/chat/ContextSheet');
const returnStore = await import('../../lib/chatReturn');
const drafts = await import('../../lib/drafts');
const { getNav } = await import('../../lib/nav');
const { beginSelfNav, resetSelfNav } = await import('../../lib/selfNav');
const store = (globalThis as any).__test_store as Map<string, string>;
const sstore = (globalThis as any).__test_sstore as Map<string, string>;

// ── фикстуры ──
const personalA = {
  id: 'chatA', name: 'Личный А', mode: 'default', status: 'finished', messageCount: 0,
  createdByUserId: 'u1', createdAt: '2026-12-01T10:00:00Z', updatedAt: '2026-12-01T10:00:00Z', origin: 'manual',
} as unknown as Session;
// Проектный чат п1: новый — до первой отправки (0 сообщений), №8
const projectChatP1 = {
  id: 'chatP1', name: 'Проектный чат П1', projectId: 'p1', projectName: 'Проект П1', mode: 'auto',
  status: 'finished', messageCount: 0, createdByUserId: 'u1',
  createdAt: '2026-12-01T13:00:00Z', updatedAt: '2026-12-01T13:00:00Z', origin: 'manual',
} as unknown as Session;
const projectP2Chat = {
  id: 'chatP2', name: 'Проектный чат П2', projectId: 'p2', projectName: 'Проект П2', mode: 'auto',
  status: 'finished', messageCount: 3, createdByUserId: 'u1',
  createdAt: '2026-12-02T13:00:00Z', updatedAt: '2026-12-02T13:00:00Z', origin: 'manual',
} as unknown as Session;
const projectP1 = {
  id: 'p1', name: 'Проект П1', rootPath: '/p1', createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
  tagRegistry: [], subjectRegistry: [], subjectsSweepSince: null,
} as unknown as Project;
const projectP2 = {
  id: 'p2', name: 'Проект П2', rootPath: '/p2', createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
  tagRegistry: [], subjectRegistry: [], subjectsSweepSince: null,
} as unknown as Project;

const AUTH = { id: 'u1', role: 'user', name: 'user' } as never;

/* eslint-disable @typescript-eslint/no-explicit-any */
// ── окно с стеком истории: push/replace/back с попом popstate ──
interface HistEntry { state: unknown; hash: string }
let hist: HistEntry[] = [];
let histIdx = -1;
let pushCount = 0;

function resetTestWindow(hash = '#/chats') {
  const win = (globalThis as any).window;
  hist = [];
  histIdx = -1;
  pushCount = 0;
  win.location = { hash, href: 'http://x/', origin: 'http://x', protocol: 'http:', host: 'x', pathname: '/', search: '' };
  win.history = {
    get state() { return histIdx >= 0 ? hist[histIdx].state : null; },
    pushState(s: unknown, _t: string, h: string) {
      hist.splice(histIdx + 1);
      hist.push({ state: s, hash: h });
      histIdx = hist.length - 1;
      pushCount++;
      win.location.hash = h;
    },
    replaceState(s: unknown, _t: string, h: string) {
      if (histIdx >= 0) hist[histIdx] = { state: s, hash: h };
      else { hist.push({ state: s, hash: h }); histIdx = 0; }
      win.location.hash = h;
    },
    back() {
      if (histIdx <= 0) return;
      histIdx--;
      win.location.hash = hist[histIdx].hash;
      win.dispatchEvent({ type: 'popstate', state: hist[histIdx].state });
    },
    go: () => {},
    get length() { return hist.length; },
  };
  win.fetch = () => Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
  win.getSelection = () => null;
  win.requestAnimationFrame = (cb: any) => { cb(0); return 1; };
  win.cancelAnimationFrame = () => {};
  win.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  win.getComputedStyle = () => ({ paddingLeft: '0px', paddingRight: '0px' });
  win.MutationObserver = class { observe() {} disconnect() {} takeRecords() { return []; } };
  win.IntersectionObserver = class { observe() {} unobserve() {} disconnect() {} };
  win.Image = class { set src(_v: string) {} onload: any; onerror: any; width = 0; height = 0; };
}

async function flush(): Promise<void> {
  await act(async () => { await new Promise(r => setTimeout(r, 0)); });
}
function doc(): any { return (globalThis as any).document; }
function win(): any { return (globalThis as any).window; }
function textOf(x: any): string {
  if (x.nodeType === 3) return x.nodeValue ?? '';
  let out = '';
  for (const c of x.childNodes ?? []) out += textOf(c);
  return out;
}
function clickByContain(container: any, part: string): boolean {
  let done = false;
  const walk = (x: any): void => {
    if (done) return;
    if (x.nodeType === 1) {
      const rp = reactProps(x);
      const t = textOf(x);
      if (rp?.onClick && t.includes(part)) {
        act(() => { (rp.onClick as (e?: unknown) => void)({ currentTarget: x, preventDefault() { }, stopPropagation() { } }); });
        done = true;
        return;
      }
    }
    for (const c of x.childNodes) walk(c);
  };
  walk(container);
  return done;
}
function revealEvent(key: string, sessionId?: string): void {
  act(() => {
    win().dispatchEvent(new CustomEvent(REVEAL_PANEL_EVENT, { detail: { key, sessionId } }));
  });
}

let liveRoot: { unmount: () => void } | null = null;

// Живой ChatsPage (вход из списка — предмет кейсов)
async function mountChats(openId: string | null, list?: unknown[]) {
  act(() => { liveRoot?.unmount(); });
  liveRoot = null;
  resetTestWindow('#/chats');
  if (openId) store.set('cc_open_chat', openId);
  else store.delete('cc_open_chat');
  m.listChats.mockImplementation(async () => list ?? [personalA, projectChatP1]);
  const { root, container } = mount(createElement(ChatsPage, { auth: AUTH, onLogout: () => { }, onHubTab: () => { } }));
  liveRoot = root;
  await flush();
  return { root, container };
}

// Полный App (ссылки, гонка, история): auth из localStorage, раздел «Чаты»
async function mountApp() {
  act(() => { liveRoot?.unmount(); });
  liveRoot = null;
  resetTestWindow('#/chats');
  store.clear(); sstore.clear();
  store.set('cc_token', 't');
  store.set('cc_server_url', 'http://x');
  store.set('cc_username', 'u');
  store.set('cc_hub_tab', 'chats');
  const { root } = mount(createElement(App));
  liveRoot = root;
  await flush();
  return { root };
}

beforeEach(() => {
  m.mobile.value = true;
  m.listChats.mockImplementation(async () => [] as unknown[]);
  m.getChat.mockImplementation(async () => null);
  m.projects = [projectP1, projectP2];
  m.projectsFail = false;
  m.projectsDeferred = null;
  m.createChatCalls = 0;
  m.createSessionCalls = 0;
  // M2-E2д-5 (проверка 3c687256, канд. 11): стек маркеров живёт на модуль —
  // осиротевший маркер одного кейса не должен протекать в следующий
  resetSelfNav();
  stubs.chatPanel = null;
  stubs.files = 0;
  stubs.context = 0;
  slotDefs.v = [];
  wsWakeups.length = 0;
  returnStore.__test.clearAll();
  drafts.setDraft('chatA', '');
  const d = doc();
  if (!d.documentElement) d.documentElement = d.createElement('html');
  const b = d.body;
  while (b.firstChild) b.removeChild(b.firstChild);
  sheetCtx.__resetSheetRequest();
});

afterEach(() => {
  act(() => { liveRoot?.unmount(); });
  liveRoot = null;
});
afterAll(() => { uninstallFakeDom(); });

// ═══ 1. вход из списка: один владелец, область из сессии (c1, №7) ═══
describe('M2-E2 · проектный чат из списка хаба → единственный владелец', () => {
  it('тап по проектному чату: НЕ открывается в хосте, уходит диплинк владельцу; сессии не создаются', async () => {
    const urls: string[] = [];
    win().addEventListener('cc-open-url', (e: any) => { urls.push(e.detail?.url ?? ''); });
    const { container } = await mountChats(null, [personalA, projectChatP1]);
    expect(clickByContain(container, 'Проектный чат П1'), 'строка в списке').toBe(true);
    await flush();
    // Чат в хосте НЕ открыт проектной сессией
    expect((stubs.chatPanel as { session?: Session } | null)?.session?.id ?? null)
      .not.toBe('chatP1');
    // Диплинк владельца: pid из СЕССИИ, не из вида списка
    expect(urls, 'один диплинк владельца').toHaveLength(1);
    expect(urls[0]).toBe('#/project/p1/chat/chatP1');
    // Фиктивных сессий 0: создание не дёргалось
    expect(m.createChatCalls + m.createSessionCalls, 'фиктивных сессий 0').toBe(0);
  });

  it('вид списка не влияет: тот же чат — тот же диплинк (строки всех видов через selectChat)', async () => {
    // Вид (список/по проектам/по фичам) — состояние ChatList; строки всех трёх
    // рисуются одним onSelect → selectChat (быстрый «ключевой чат» вида фич
    // идёт через openChatById — тот же адрес владельца). Развилка одна, и для
    // одного чата уходит один и тот же адрес владельцу (K1 у владельца по
    // построению не зависит от входа)
    const urls: string[] = [];
    win().addEventListener('cc-open-url', (e: any) => { urls.push(e.detail?.url ?? ''); });
    const { container } = await mountChats(null, [projectChatP1]);
    expect(clickByContain(container, 'Проектный чат П1')).toBe(true);
    await flush();
    expect(urls).toEqual(['#/project/p1/chat/chatP1']);
  });

  it('уход из личного чата к проектного: билет личному (ветка E1 цела), направление — владельцу', async () => {
    const urls: string[] = [];
    win().addEventListener('cc-open-url', (e: any) => { urls.push(e.detail?.url ?? ''); });
    const { container } = await mountChats('chatA', [personalA, projectChatP1]);
    // Мобильный хаб: список виден только после ухода из чата к нему
    const backBtn = findNodeByAttr(container, 'data-testid', 'chat-back');
    expect(backBtn, 'чат открыт, кнопка «назад» есть').not.toBeNull();
    act(() => { (reactProps(backBtn!)?.onClick as (() => void))(); });
    await flush();
    expect(clickByContain(container, 'Проектный чат П1'), 'тап по проектной строке из списка').toBe(true);
    await flush();
    // Билет K5 уходу ЛИЧНОГО чата: источник hub, область personal из сессии
    const t = returnStore.findReturnTicket('chatA');
    expect(t, 'билет ухода из личного чата выдан').not.toBeNull();
    expect(t!.source).toBe('hub');
    expect(t!.scope).toBe('personal');
    // Проектируемому билет НЕ выдан: его область — у владельца
    expect(returnStore.findReturnTicket('chatP1'), 'проектному чату билет не выдан').toBeNull();
    expect(urls).toEqual(['#/project/p1/chat/chatP1']);
  });

  it('новый проектный чат (до отправки): K1-набор владельца разрешает «Файлы»', async () => {
    // Вход не меняет ни проект, ни сессию — K1-набор у владельца одинаков
    // с любого входа. Резолвер (K1, S0) ЧИСТЫЙ: для нового чата (0 сообщений,
    // fixture projectChatP1) разрешённые «Файлы» входят в набор; фиктивный
    // id ни один вход не выдумывает — канал несёт id самой сессии
    const { resolveMobilePanels } = await import('../workspace/mobilePanels');
    const deps = { isSubsystemEnabled: () => true, defAvailable: () => true };
    const keys = resolveMobilePanels(
      { kind: 'project', project: projectP1, session: projectChatP1, fromChat: true, childSurface: null },
      deps,
    ).map(e => e.key);
    expect(keys, 'разрешённые «Файлы» доступны до первой отправки').toContain('files');
    // Идентичность сессии в канале: ни одного выдуманного id
    expect(projectChatP1.id).toBe('chatP1');
  });
});

// ═══ 2. K6-регресс E1: флаг хоста только у личного чата ═══
describe('M2-E2 · K6: флаг хоста поднимается только для личного чата', () => {
  it('проектный чат в момент передачи владельцу: флаг ОПУЩЕН — REVEAL берёт реальный ContextSheet', async () => {
    // Момент передачи — синхронный диспатч охранника холодной загрузки: K6-
    // эффект объявлен РАНЬШЕ охранника, в том же коммите флаг уже снят. Здесь
    // же диспатчим REVEAL: слушатель реального ContextSheet не должен уступать
    const flagsAtHandoff: boolean[] = [];
    const sheetTook: boolean[] = [];
    win().addEventListener('cc-open-url', () => {
      flagsAtHandoff.push(mobileSheetHostActive());
      win().dispatchEvent(new CustomEvent(REVEAL_PANEL_EVENT, { detail: { key: 'chatContext', sessionId: 'chatP1' } }));
      sheetTook.push(sheetCtx.takeSheetRequest('chatP1'));
    });
    await mountChats('chatP1', [personalA, projectChatP1]);
    expect(flagsAtHandoff.length, 'передача владельцу состоялась').toBeGreaterThan(0);
    for (const f of flagsAtHandoff) {
      expect(f, 'в момент передачи флаг хоста опущен (проектный чат)').toBe(false);
    }
    for (const took of sheetTook) {
      expect(took, 'REVEAL chatContext принят реальным ContextSheet — не в никуда').toBe(true);
    }
  });

  it('личный чат: флаг поднят — REVEAL ведёт шторка хоста, ContextSheet уступает (ветка E1)', async () => {
    await mountChats('chatA', [personalA, projectChatP1]);
    expect(mobileSheetHostActive(), 'флаг поднят для личного чата').toBe(true);
    revealEvent('chatContext', 'chatA');
    await flush();
    // Хост-шторка приняла REVEAL (тело запрошено), модульный слушатель уступил
    expect(sheetCtx.takeSheetRequest('chatA'), 'для личного чата ContextSheet уступает (флаг поднят)').toBe(false);
    expect(stubs.context, 'REVEAL ведёт шторка хоста').toBe(1);
  });
});

// ═══ 3. ссылки и холодная загрузка (№15, c1) ═══
describe('M2-E2 · ссылки: #/chats/{id} и #/project/{pid}/chat/{id}', () => {
  it('#/project/{pid}/chat/{id} внутри приложения: один канал разрешения и одна запись истории', async () => {
    await mountApp();
    const pushBefore = pushCount;
    act(() => {
      win().dispatchEvent(new CustomEvent('cc-open-url', { detail: { url: '#/project/p1/chat/chatP1' } }));
    });
    await flush();
    expect(pushCount - pushBefore, 'одна запись истории').toBe(1);
    expect(sstore.get('cc_pending_project_chat'), 'канал разрешения записан').toBe('p1|chatP1');
    expect(getNav()?.screen).toBe('project');
    expect(getNav()?.project?.id).toBe('p1');
    expect(getNav()?.chatId).toBe('chatP1');
    expect(m.createChatCalls + m.createSessionCalls, 'фиктивных сессий 0').toBe(0);
  });

  it('#/chats/{id} с ПРОЕКТНЫМ чатом: направление владельцу, без cc_open_chat и личной подмены', async () => {
    m.getChat.mockImplementation(async (id: string) => (id === 'chatP1' ? projectChatP1 : null));
    await mountApp();
    const pushBefore = pushCount;
    act(() => {
      win().dispatchEvent(new CustomEvent('cc-open-url', { detail: { url: '#/chats/chatP1' } }));
    });
    await flush();
    expect(getNav()?.screen, 'прибыли к владельцу').toBe('project');
    expect(getNav()?.project?.id).toBe('p1');
    expect(getNav()?.chatId).toBe('chatP1');
    expect(store.get('cc_open_chat') ?? null, 'cc_open_chat не пишется (без личной подмены)').toBeNull();
    expect(pushCount - pushBefore, 'одна запись (проектная)').toBe(1);
  });

  it('#/chats/{id} с ЛИЧНЫМ чатом: прежний канал (cc_open_chat + раздел «Чаты»)', async () => {
    m.getChat.mockImplementation(async (id: string) => (id === 'chatA' ? personalA : null));
    await mountApp();
    act(() => {
      win().dispatchEvent(new CustomEvent('cc-open-url', { detail: { url: '#/chats/chatA' } }));
    });
    await flush();
    expect(store.get('cc_open_chat'), 'личный чат — прежний канал').toBe('chatA');
    expect(getNav()?.screen, 'раздел «Чаты»').toBe('chats');
    expect(getNav()?.project?.id ?? null).toBeNull();
  });

  it('нет подтверждённого проекта: безопасный список — 0 записей, повтор возможен, сессий 0', async () => {
    m.projects = []; // проекта p3 у владельца нет (удалён/отзыв прав)
    await mountApp();
    const pushBefore = pushCount;
    act(() => {
      win().dispatchEvent(new CustomEvent('cc-open-url', { detail: { url: '#/project/p3/chat/chatX' } }));
    });
    await flush();
    expect(getNav()?.screen, 'остались в безопасном разделе').toBe('chats');
    expect(pushCount - pushBefore, '0 записей истории').toBe(0);
    // Повтор возможен: указатель пары снят после отказа
    act(() => {
      win().dispatchEvent(new CustomEvent('cc-open-url', { detail: { url: '#/project/p3/chat/chatX' } }));
    });
    await flush();
    expect(pushCount - pushBefore, 'повтор тоже отказ, без записей').toBe(0);
    expect(m.createChatCalls + m.createSessionCalls, 'фиктивных сессий 0').toBe(0);
  });
});

// ═══ 4. projectEntryRace (c3) ═══
describe('M2-E2 · projectEntryRace: два тапа и запоздалый ответ', () => {
  it('двойной вход для одной пары: 1 переход, не более 1 билета; повтор открытой пары — 0 записей', async () => {
    await mountApp();
    const pushBefore = pushCount;
    // Два входа для одной пары подряд (два тапа / тап + приход адреса)
    act(() => {
      win().dispatchEvent(new CustomEvent('cc-open-url', { detail: { url: '#/project/p1/chat/chatP1' } }));
      win().dispatchEvent(new CustomEvent('cc-open-url', { detail: { url: '#/project/p1/chat/chatP1' } }));
    });
    await flush();
    expect(pushCount - pushBefore, 'один переход').toBe(1);
    expect(sstore.get('cc_pending_project_chat'), 'не более одного билета').toBe('p1|chatP1');
    // Третий вход по уже открытой паре (повтор адреса / «вперёд») — без записей
    const pushOpen = pushCount;
    act(() => {
      win().dispatchEvent(new CustomEvent('cc-open-url', { detail: { url: '#/project/p1/chat/chatP1' } }));
    });
    await flush();
    expect(pushCount, 'повтор открытого чата — 0 новых записей').toBe(pushOpen);
  });

  it('поздний A не меняет B: запоздалый ответ старой пары отбрасывается сверкой актуальности', async () => {
    // Один отложенный промис на обе пары: A и B ждут в одной очереди API.
    // B приходит второй — указатель пары = B; разрешение очереди разрешает
    // ОБА .then: A сверяет указатель и отбрасывается, B применяется
    let resolveAll: ((v: unknown[]) => void) | null = null;
    m.projectsDeferred = {
      promise: new Promise<unknown[]>(res => { resolveAll = res; }),
      resolve: () => {},
    };
    await mountApp();
    act(() => {
      win().dispatchEvent(new CustomEvent('cc-open-url', { detail: { url: '#/project/p1/chat/chatP1' } }));
    });
    act(() => {
      win().dispatchEvent(new CustomEvent('cc-open-url', { detail: { url: '#/project/p2/chat/chatP2' } }));
    });
    await flush();
    resolveAll?.([projectP1, projectP2]);
    await flush();
    expect(getNav()?.project?.id, 'побеждает последняя пара B').toBe('p2');
    expect(getNav()?.chatId).toBe('chatP2');
    expect(pushCount, 'записей ровно одна (B)').toBe(1);
  });

  // E2д (доработка 8da717ee): #/chats/{id} асинхронен без сверки — клик A, затем B,
  // A резолвится последним: без намерения (chatLinkIntentRef) последним применяется A
  // и на экране чат A при последнем намерении B. Мутация: убрать сверку намерения
  // в ветке #/chats/{id} (App.openNotificationUrl) → кейс «поздний A» краснеет.
  it('E2д: A и B запрошены подряд, A резолвится последним — на экране B (сверка намерения)', async () => {
    // Оба чата проектные (A → p1, B → p2), чтобы применение шло через routeProjectChat
    // и запись истории была видна. A и B ждут в ОТДЕЛЬНЫХ отложенных промисах:
    // B разрешается ПЕРВОЙ, A — ПОСЛЕДНЕЙ (порядок разрешения перевёрнут к порядку кликов)
    let resolveGetA: ((v: unknown) => void) | null = null;
    let resolveGetB: ((v: unknown) => void) | null = null;
    const getA = new Promise(res => { resolveGetA = res; });
    const getB = new Promise(res => { resolveGetB = res; });
    m.getChat.mockImplementation((id: string) =>
      (id === 'chatP1' ? getA : id === 'chatP2' ? getB : Promise.resolve(null)));
    await mountApp();
    const pushBefore = pushCount;
    // Клик по уведомлению A, затем B — в полёте два запроса
    act(() => {
      win().dispatchEvent(new CustomEvent('cc-open-url', { detail: { url: '#/chats/chatP1' } }));
    });
    act(() => {
      win().dispatchEvent(new CustomEvent('cc-open-url', { detail: { url: '#/chats/chatP2' } }));
    });
    await flush();
    // B резолвится первым — применяется (намерение = B)
    resolveGetB?.(projectP2Chat);
    await flush();
    expect(getNav()?.project?.id, 'B применён по приходу').toBe('p2');
    // A резолвится последним — на текущем коде именно он применяется вторым и
    // перерисовывает экран на A
    resolveGetA?.(projectChatP1);
    await flush();
    // КЛЮЧЕВОЕ (E2д): запоздалый A отброшен сверкой намерения — на экране B
    expect(getNav()?.project?.id, 'побеждает последнее намерение B').toBe('p2');
    expect(getNav()?.chatId).toBe('chatP2');
    // Запись истории ровно одна — на B; A не кладёт вторую
    expect(pushCount - pushBefore, 'записей ровно одна (B)').toBe(1);
    // Личной подмены нет: A отброшен, B проектный — cc_open_chat не пишется
    expect(store.get('cc_open_chat') ?? null).toBeNull();
  });

  it('E2д: повтор того же #/chats/{id} в полёте — второй запрос не порождается', async () => {
    m.getChat.mockClear();
    m.getChat.mockImplementation(async (id: string) => (id === 'chatP1' ? projectChatP1 : null));
    await mountApp();
    act(() => {
      win().dispatchEvent(new CustomEvent('cc-open-url', { detail: { url: '#/chats/chatP1' } }));
      win().dispatchEvent(new CustomEvent('cc-open-url', { detail: { url: '#/chats/chatP1' } }));
    });
    await flush();
    // Один полёт на один id: дедуп намерения не даёт второму клику свой fetch
    expect(m.getChat.mock.calls.filter(c => c[0] === 'chatP1')).toHaveLength(1);
    expect(getNav()?.project?.id, 'переход всё же состоялся').toBe('p1');
  });

  it('E2д: отказ не оставляет висящего намерения — повтор того же id возможен, 0 записей', async () => {
    // Первый запрос падает (офлайн/чат удалён): catch сверяет намерение, снимает
    // его и ведёт в безопасный список — без записей истории. Повтор того же id
    // проходит (намерение не зависло и не блокирует новый полёт)
    let fail = true;
    m.getChat.mockClear();
    m.getChat.mockImplementation(async (id: string) => {
      if (fail && id === 'chatP1') throw new Error('offline');
      return id === 'chatP1' ? projectChatP1 : null;
    });
    await mountApp();
    const pushBefore = pushCount;
    act(() => {
      win().dispatchEvent(new CustomEvent('cc-open-url', { detail: { url: '#/chats/chatP1' } }));
    });
    await flush();
    // Отказ: безопасный раздел, записей истории нет
    expect(pushCount - pushBefore, 'отказ без записей истории').toBe(0);
    // Повтор: список снова работает — тот же id проходит
    fail = false;
    act(() => {
      win().dispatchEvent(new CustomEvent('cc-open-url', { detail: { url: '#/chats/chatP1' } }));
    });
    await flush();
    expect(getNav()?.project?.id, 'повтор после отказа открыл проект').toBe('p1');
    expect(pushCount - pushBefore, 'ноль на отказе + одна на успехе').toBe(1);
  });

  it('отказ списка не очищает ввод и не сжигает повтор', async () => {
    drafts.setDraft('chatA', 'Черновик при отказе');
    m.projectsFail = true;
    await mountApp();
    act(() => {
      win().dispatchEvent(new CustomEvent('cc-open-url', { detail: { url: '#/project/p1/chat/chatP1' } }));
    });
    await flush();
    expect(drafts.getDraft('chatA'), 'ввод при отказе сохранён').toBe('Черновик при отказе');
    // Повтор возможен: список снова работает — та же пара проходит
    m.projectsFail = false;
    act(() => {
      win().dispatchEvent(new CustomEvent('cc-open-url', { detail: { url: '#/project/p1/chat/chatP1' } }));
    });
    await flush();
    expect(getNav()?.project?.id, 'повтор после отказа открыл проект').toBe('p1');
  });

  // E2д (R-M2-BASE, обязательная правка ревью 2775bf12): «назад» в окне полёта
  // списка проектов отменяет отложенный ответ. Без отмены .then применил бы
  // setHubTab+openProject+navPush поверх обхода истории: возврат отменяется,
  // пользователя уводит в чат, в истории лишняя запись. Мутация: убрать снятие
  // projectChatEntryRef и билета при popstate (App.onPop) → кейс краснеет.
  it('E2д: «назад» в полёте списка проектов — запоздалый ответ отброшен, «назад» побеждает, повтор возможен', async () => {
    await mountApp();
    // Обычный переход по ссылке работает как прежде: полный вход в p1/chatP1,
    // в истории появилась запись-источник для «назад»
    act(() => {
      win().dispatchEvent(new CustomEvent('cc-open-url', { detail: { url: '#/project/p1/chat/chatP1' } }));
    });
    await flush();
    expect(getNav()?.screen, 'обычный переход состоялся').toBe('project');
    // Список «полетел» с этого момента: вход в чат другого проекта ждёт ответа
    let resolveAll: ((v: unknown[]) => void) | null = null;
    m.projectsDeferred = {
      promise: new Promise<unknown[]>(res => { resolveAll = res; }),
      resolve: () => {},
    };
    // Тап по уведомлению: чат p2 — полёт начат (указатель и билет на месте)
    const pushBeforeBack = pushCount;
    act(() => {
      win().dispatchEvent(new CustomEvent('cc-open-url', { detail: { url: '#/project/p2/chat/chatP2' } }));
    });
    await flush();
    expect(sstore.get('cc_pending_project_chat'), 'билет pending выдан').toBe('p2|chatP2');
    // «Назад» до ответа списка: popstate на снимке раздела-источника
    win().history.back();
    await flush();
    expect(getNav()?.screen, '«назад» сработал').toBe('chats');
    // Запоздалый ответ приходит — отменённый переход не воскрешает
    resolveAll?.([projectP1, projectP2]);
    await flush();
    expect(getNav()?.screen, '«назад» побеждает запоздалый .then').toBe('chats');
    expect(pushCount, 'запоздалый ответ не кладёт запись истории').toBe(pushBeforeBack);
    expect(sstore.get('cc_pending_project_chat') ?? null, 'билет отменён вместе с входом').toBeNull();
    // Отмена не сжигает ссылку: повтор той же пары проходит
    act(() => {
      win().dispatchEvent(new CustomEvent('cc-open-url', { detail: { url: '#/project/p2/chat/chatP2' } }));
    });
    await flush();
    expect(getNav()?.project?.id, 'повтор после отмены открыл проект p2').toBe('p2');
    expect(getNav()?.chatId).toBe('chatP2');
    expect(pushCount - pushBeforeBack, 'на повторе ровно одна запись').toBe(1);
  });

  // M2-E2д-3 (R-M2-E2д, blocker): отмена popstate — только на обход ПОЛЬЗОВАТЕЛЯ.
  // Собственный обход в окне полёта списка (закрытие страницы фичи, DocsPanel/
  // overlay — маркер beginSelfNav()) вход не отменяет: запоздалый .then доводит
  // клик до открытия чата (контракт lib/openChat.ts:9-11 — молча проглоченный
  // клик жмут ещё и ещё). Мутация: отмена на любом popstate без сверки маркера
  // → кейс краснеет.
  it('E2д-3: собственный обход в полёте не отменяет вход — запоздалый ответ доводит клик', async () => {
    await mountApp();
    act(() => {
      win().dispatchEvent(new CustomEvent('cc-open-url', { detail: { url: '#/project/p1/chat/chatP1' } }));
    });
    await flush();
    expect(getNav()?.screen, 'обычный переход состоялся').toBe('project');
    // Список «полетел» с этого момента: вход в чат другого проекта ждёт ответа
    let resolveSelfNav: ((v: unknown[]) => void) | null = null;
    m.projectsDeferred = {
      promise: new Promise<unknown[]>(res => { resolveSelfNav = res; }),
      resolve: () => {},
    };
    act(() => {
      win().dispatchEvent(new CustomEvent('cc-open-url', { detail: { url: '#/project/p2/chat/chatP2' } }));
    });
    await flush();
    expect(sstore.get('cc_pending_project_chat'), 'билет pending выдан').toBe('p2|chatP2');
    // Собственный обход в полёте (например, закрытие страницы фичи «← назад»):
    // маркер — этот popstate принадлежит приложению, не пользователю
    act(() => {
      beginSelfNav();
      win().history.back();
    });
    await flush();
    expect(sstore.get('cc_pending_project_chat'), 'собственный обход билет не отменяет').toBe('p2|chatP2');
    // Запоздалый ответ приходит — клик не проглочен: чат открывается
    resolveSelfNav?.([projectP1, projectP2]);
    await flush();
    expect(getNav()?.project?.id, 'клик доведён до открытия').toBe('p2');
    expect(getNav()?.chatId, 'и до самого чата').toBe('chatP2');
  });

  // M2-E2д-3, второй пункт: ветка сверки пары при отмене. Билет, перезаписанный
  // другим писателем (чужая пара), — более свежее намерение: отмена снимает
  // указатель пары, но чужой билет не трогает. Мутация: removeItem без сверки
  // пары (безусловное удаление) → кейс краснеет.
  it('E2д-3: отмена снимает указатель, но билет чужой пары не трогает', async () => {
    await mountApp();
    act(() => {
      win().dispatchEvent(new CustomEvent('cc-open-url', { detail: { url: '#/project/p1/chat/chatP1' } }));
    });
    await flush();
    // Список «полетел»: вход в чат p2 ждёт ответа
    let resolveOther: ((v: unknown[]) => void) | null = null;
    m.projectsDeferred = {
      promise: new Promise<unknown[]>(res => { resolveOther = res; }),
      resolve: () => {},
    };
    act(() => {
      win().dispatchEvent(new CustomEvent('cc-open-url', { detail: { url: '#/project/p2/chat/chatP2' } }));
    });
    await flush();
    expect(sstore.get('cc_pending_project_chat'), 'билет полётной пары выдан').toBe('p2|chatP2');
    // Другой писатель в полёте перезаписал билет — более свежее намерение (чужая пара)
    sstore.set('cc_pending_project_chat', 'p1|chatP1');
    // Пользовательский «назад» (без маркера): вход отменяется
    win().history.back();
    await flush();
    // КЛЮЧЕВОЕ (ветка сверки пары): чужой билет не снят — это более свежее намерение
    expect(sstore.get('cc_pending_project_chat'), 'билет чужой пары не тронут').toBe('p1|chatP1');
    // Указатель снят: запоздалый ответ отброшен, «назад» побеждает
    resolveOther?.([projectP1, projectP2]);
    await flush();
    expect(getNav()?.screen, '«назад» побеждает запоздалый .then').toBe('chats');
  });

  // M2-E2д-2 (тот же класс дефекта в соседнем канале): ссылка #/chats/{id}
  // асинхронна (chats.get), и popstate не сверялся с намерением — «назад» в
  // окне полёта не отменял вход: запоздалый ответ проходил сверку актуальности
  // в openNotificationUrl и применял routeProjectChat/navPush поверх обхода —
  // человека уводило в отменённый чат, в истории оставалась лишняя запись.
  // Мутация: убрать снятие chatLinkIntentRef при popstate (App.onPop) → кейс
  // краснеет на «назад побеждает запоздалый .then». Каналы не мешают друг
  // другу: кейс E2д «назад» выше и этот работают в одном наборе — каждый
  // popstate снимает только свой указатель, чужому полёту не мешает.
  it('M2-E2д-2: «назад» в полёте #/chats/{id} — запоздалый ответ отброшен, «назад» побеждает, повтор возможен', async () => {
    m.getChat.mockImplementation(async (id: string) => (id === 'chatP1' ? projectChatP1 : null));
    await mountApp();
    // Обычный переход по ссылке работает как прежде: вход в p1/chatP1,
    // в истории появилась запись-источник для «назад»
    act(() => {
      win().dispatchEvent(new CustomEvent('cc-open-url', { detail: { url: '#/chats/chatP1' } }));
    });
    await flush();
    expect(getNav()?.screen, 'обычный переход состоялся').toBe('project');
    // С этого момента chats.get «полетел»: вход в чат p2 ждёт ответа
    let resolveGetP2: ((v: unknown) => void) | null = null;
    const getP2 = new Promise(res => { resolveGetP2 = res; });
    m.getChat.mockImplementation((id: string) => (id === 'chatP2' ? getP2 : Promise.resolve(null)));
    const pushBeforeBack = pushCount;
    act(() => {
      win().dispatchEvent(new CustomEvent('cc-open-url', { detail: { url: '#/chats/chatP2' } }));
    });
    await flush();
    expect(m.getChat.mock.calls.filter(c => c[0] === 'chatP2'), 'полёт начат').toHaveLength(1);
    // «Назад» до ответа: popstate на снимке раздела-источника
    win().history.back();
    await flush();
    expect(getNav()?.screen, '«назад» сработал').toBe('chats');
    // Запоздалый ответ приходит — отменённый переход не воскрешает
    resolveGetP2?.(projectP2Chat);
    await flush();
    expect(getNav()?.screen, '«назад» побеждает запоздалый .then').toBe('chats');
    expect(pushCount, 'запоздалый ответ не кладёт запись истории').toBe(pushBeforeBack);
    expect(store.get('cc_open_chat') ?? null, 'отброшенный ответ не пишет личную подмену').toBeNull();
    // Отмена не сжигает ссылку: повтор того же id проходит (ответ уже получена)
    act(() => {
      win().dispatchEvent(new CustomEvent('cc-open-url', { detail: { url: '#/chats/chatP2' } }));
    });
    await flush();
    expect(getNav()?.project?.id, 'повтор после отмены открыл проект p2').toBe('p2');
    expect(getNav()?.chatId).toBe('chatP2');
    expect(pushCount - pushBeforeBack, 'на повторе ровно одна запись').toBe(1);
  });

  // M2-E2д-4 (блокер поколений, доработка c8a3a396): сверка id не различает старый
  // и новый полёт ОДНОГО id. Трасса: тап #/chats/X → полёт A → «назад» (намерение
  // снято, M2-E2д-2) → повторный тап X (дедуп пропускает, намерение снова X) →
  // полёт B → запоздалый REJECT A проходит сверку id (X === X): гасит свежее
  // намерение и уводит в раздел «Чаты», успех B отбрасывается уже сверкой id
  // (намерение null) — человек остаётся в разделе, чат не открывается. Без
  // поколения полёта сценарий «первый запрос отвалился, повторил» ломается
  // именно там, где повтор осмыслен. Кандидат 7 (идемпотентность): повторный
  // тап во время полёта B — дедуп, третьего запроса нет.
  // Мутация: убрать сверку поколения в catch (App.openNotificationUrl) → кейс
  // краснеет на «чат открыт полётом B».
  it('M2-E2д-4: отмена → повтор того же id — запоздалый REJECT старого полёта не гасит свежий intent', async () => {
    // Обычный переход заранее: запись-источник в истории для «назад»
    m.getChat.mockImplementation(async (id: string) => (id === 'chatP1' ? projectChatP1 : null));
    await mountApp();
    act(() => {
      win().dispatchEvent(new CustomEvent('cc-open-url', { detail: { url: '#/chats/chatP1' } }));
    });
    await flush();
    expect(getNav()?.screen, 'обычный переход состоялся').toBe('project');
    // С этого момента chats.get «полетел»: два ПОСЛЕДОВАТЕЛЬНЫХ полёта одного
    // chatP2 — A ждёт управляемого reject, B управляемого resolve
    let rejectA: ((e: Error) => void) | null = null;
    let resolveB: ((v: unknown) => void) | null = null;
    const flightA = new Promise((_v, rej) => { rejectA = rej; });
    const flightB = new Promise(res => { resolveB = res; });
    let p2Calls = 0;
    m.getChat.mockImplementation((id: string) => {
      if (id !== 'chatP2') return Promise.resolve(null);
      p2Calls++;
      return p2Calls === 1 ? flightA : flightB;
    });
    const pushBeforeBack = pushCount;
    // Полёт A: запрос chatP2 в ожидании
    act(() => {
      win().dispatchEvent(new CustomEvent('cc-open-url', { detail: { url: '#/chats/chatP2' } }));
    });
    await flush();
    // «Назад» в полёте A: намерение снято (отмена M2-E2д-2)
    win().history.back();
    await flush();
    expect(getNav()?.screen, '«назад» сработал').toBe('chats');
    // Повторный тап того же id: намерение снято — дедуп пропускает, полёт B
    act(() => {
      win().dispatchEvent(new CustomEvent('cc-open-url', { detail: { url: '#/chats/chatP2' } }));
    });
    await flush();
    // Кандидат 7 (идемпотентность): второй тап во время полёта B — дедуп,
    // третьего запроса нет
    act(() => {
      win().dispatchEvent(new CustomEvent('cc-open-url', { detail: { url: '#/chats/chatP2' } }));
    });
    await flush();
    expect(p2Calls, 'ровно два полёта (A и B), дедуп работает').toBe(2);
    // Запоздалый REJECT полёта A приходит ПОСЛЕ взлёта полёта B
    rejectA?.(new Error('offline'));
    await flush();
    // Полёт B резолвится: свежий intent пережил reject полёта A
    resolveB?.(projectP2Chat);
    await flush();
    expect(getNav()?.project?.id, 'чат открыт полётом B, а не выбит в раздел').toBe('p2');
    expect(getNav()?.chatId, 'чат открыт полётом B').toBe('chatP2');
    expect(pushCount - pushBeforeBack, 'записей истории ровно одна (B)').toBe(1);
    expect(store.get('cc_open_chat') ?? null, 'проектный чат не пишет личную подмену').toBeNull();
  });

  // M2-E2д-5 (проверка 3c687256, канд. 10): кейс проходит через РЕАЛЬНУЮ точку
  // компонента — закрытие мобильного экрана ридера в окне полёта (размонтирование
  // экрана и есть его собственный back(): ReaderMobileScreen.tsx — cleanup с
  // beginSelfNav + history.back), а не beginSelfNav() напрямую. Мутация: убрать
  // beginSelfNav() из ReaderMobileScreen → popstate посчитается пользовательским
  // «назад»: указатель и билет отменятся, запоздалый .then отбросится — кейс
  // краснеет на «собственный обход билет не отменяет» (и на доведении клика).
  it('E2д-5: закрытие экрана ридера (собственный back) в полёте не отменяет вход', async () => {
    await mountApp();
    act(() => {
      win().dispatchEvent(new CustomEvent('cc-open-url', { detail: { url: '#/project/p1/chat/chatP1' } }));
    });
    await flush();
    expect(getNav()?.screen, 'обычный переход состоялся').toBe('project');
    // Список «полетел» с этого момента: вход в чат p2 ждёт ответа
    let resolveReaderClose: ((v: unknown[]) => void) | null = null;
    m.projectsDeferred = {
      promise: new Promise<unknown[]>(res => { resolveReaderClose = res; }),
      resolve: () => {},
    };
    act(() => {
      win().dispatchEvent(new CustomEvent('cc-open-url', { detail: { url: '#/project/p2/chat/chatP2' } }));
    });
    await flush();
    expect(sstore.get('cc_pending_project_chat'), 'билет pending выдан').toBe('p2|chatP2');
    // Реальная точка: экран ридера на mount пушит свой адрес #/reader/{url}
    const { ReaderMobileScreen } = await import('../../pages/workspace/reader/ReaderMobileScreen');
    const reader = mount(createElement(ReaderMobileScreen, {
      state: {
        open: true, loading: true, url: 'https://example.com/read', mode: null,
        iframeUnavailable: false, page: null, error: null, canGoBack: false,
        expanded: false, bannerDismissed: false,
      },
      actions: {
        openUrl: () => { }, follow: () => { }, back: () => { }, retry: () => { },
        openInBrowser: () => { }, toggleExpand: () => { }, dismissBanner: () => { },
        toggleMode: () => { }, onIframeLoad: () => { }, closeReader: () => { },
      },
      onClose: () => { },
    }));
    expect(win().location.hash, 'экран открыт — адрес его').toBe('#/reader/' + encodeURIComponent('https://example.com/read'));
    let readerUnmounted = false;
    try {
      // Закрытие = размонтирование: собственный back() экрана с маркером
      act(() => { reader.root.unmount(); });
      readerUnmounted = true;
      await flush();
      expect(sstore.get('cc_pending_project_chat'), 'собственный обход билет не отменяет').toBe('p2|chatP2');
      // Запоздалый ответ приходит — клик не проглочен: чат открывается
      resolveReaderClose?.([projectP1, projectP2]);
      await flush();
      expect(getNav()?.project?.id, 'клик доведён до открытия').toBe('p2');
      expect(getNav()?.chatId, 'и до самого чата').toBe('chatP2');
    } finally {
      if (!readerUnmounted) act(() => { reader.root.unmount(); });
    }
  });
});

// ═══ 5. возврат (c2, №14): источник под проектной записью ═══
describe('M2-E2 · возврат к источнику: запись-источник сохраняется', () => {
  it('вход из раздела «Чаты»: «назад» возвращает в раздел-источник, фильтры не тронуты', async () => {
    await mountApp();
    act(() => {
      win().dispatchEvent(new CustomEvent('cc-open-url', { detail: { url: '#/project/p1/chat/chatP1' } }));
    });
    await flush();
    expect(getNav()?.screen).toBe('project');
    // «Назад»: popstate на снимке источника
    win().history.back();
    await flush();
    expect(getNav()?.screen, 'вернулись в раздел-источник').toBe('chats');
    expect(store.get('cc_chat_filters:global') ?? null, 'фильтры списка не тронуты').toBeNull();
  });

  it('поиск списка-источника переживает вход в проектный чат', async () => {
    await mountApp();
    // Фильтр ставится ПОСЛЕ чистого монтажа (mountApp снимает хранилища)
    store.set('cc_chat_filters:global', JSON.stringify({ search: 'маршрут' }));
    act(() => {
      win().dispatchEvent(new CustomEvent('cc-open-url', { detail: { url: '#/project/p1/chat/chatP1' } }));
    });
    await flush();
    const raw = store.get('cc_chat_filters:global');
    expect(raw, 'поиск списка-источника сохранён').not.toBeNull();
    expect(JSON.parse(raw!).search).toBe('маршрут');
  });
});