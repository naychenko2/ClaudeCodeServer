// П1д (доработка R-П1 major 1, задача d5e344a8): уходы из мобильной шторки панелей
// закрывают шторку и ставят возврат. Ревью зафиксировало дефект: чат задачи, «Открыть
// задачу», терминал и сервис из шторки открывали чат-вью ПОД шторкой (MobileSheet —
// портал position:fixed с zIndex: Z.modal) — тап выглядел неотвеченным. Сторож —
// живой рендер WorkspacePage (тот же приём, что child-тест):
// 1) dossiers.onOpenChat — чат задачи: шторка закрыта, чат открыт (адрес с chatId),
//    «назад» чата возвращает шторку на ту же панель;
// 2) dossiers.onOpenTask — задача: шторка закрыта, карточка открыта, «Закрыть»
//    карточки возвращает шторку;
// 3) terminal.onSelect / preview.onSelect — выбор терминала/сервиса: инструмент
//    АКТИВИРУЕТСЯ (activeTerminalId/activePreviewId, leftTab 'tools', ToolsPaneView
//    в центре — П1д2, R-П1д major) и шторка закрыта.
//    Кейс 4 (minor вердикта: «Обзор» скрывает панели выключенных подсистем) удалён
//    осознанно (E, таблица 7.3 разреза, путь 7): секции «Обзор» больше нет, его
//    карточка «Панели проекта» удалена вместе с ней; тот же предикат состава
//    (workspaceKeysFor) охраняет каталог шторки — кейс «путь 4» ниже.
// П6д (R-П6 major 2): 5) чат из досье, открытого ПОВЕРХ документа, — центр в чате,
//    doc-оверлей снят (уход из досье чистит и mobileDoc).
// M2-W2D (хвост 61ccb7fd): 6) задача и коммит из досье ПОВЕРХ документа — те же
//    оверлеи сняты (фикс чинил все три ухода, кейс был только для чата).
// M2-W2Dд (блокер 1, ревью 7dec647d): 7) «В чат (вложением)» проведён к хосту —
//    DocMobileScreen получает onAttachToChat, вложение доезжает чипом в композер.
// Мутации, красящие кейсы: убрать setPanelSheetOpen(false) из любого из трёх путей —
// шторка остаётся поверх, кейс краснеет; снять блок возврата из backFromChat или
// backFromTask — после «назад» шторка не возвращается. П1д2: убрать активацию из
// шторочного onSelect (handleSelectTerminal) — кейс 3а краснеет на «Терминал t1»,
// убрать activatePreview из шторочного onOpen — кейс 3б краснеет на service.id.
// Хвост вердикта про строку коммита П1 (79e1db964) кодом не исправляется:
// коммит не HEAD, история не переписывается.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act, createElement } from 'react';
import type { Project, Session, Task } from '../../types';
import { setAllSubsystems, SUBSYSTEMS } from '../../lib/subsystems';
import { REVEAL_PANEL_EVENT } from '../../lib/subsystems/registry';
import { mount, installFakeDom, uninstallFakeDom, findNodeByAttr, reactProps, textNodes } from '../../components/chat/__tests__/fakeDom';
import { __test as sessionsListTest } from '../../lib/sessionsList';
import { getPanelSheet, setPanelSheet } from '../../lib/panelSheetState';
// Z-1: сидинг состава контекста чата (чип-ссылка — вход в handleOpenReader на мобиле)
import { applyContextUpdated } from '../../lib/chatContext';
import { __test as chatReturnTest, findReturnTicket } from '../../lib/chatReturn';
import { setOnline } from '../../lib/offline';

// ── localStorage / sessionStorage: их читают модули при импорте (workspaceState,
//     panelStackState, taskFilters), до module-level кода теста ──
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
  return { store, sstore };
});

// ── Записывающие заглушки тел панелей шторки: рисуют кнопку, зовущую переданный
//     обработчик (сами тела панелей — не предмет теста, важна проводка) ──
const sheetStubs = vi.hoisted(() => ({
  reg: { dossier: null as any, terminal: null as any, preview: null as any, terminalView: null as any, previewView: null as any, hygieneCtx: null as any, docScreen: null as any, settings: null as any },
}));
vi.mock('../workspace/DossierHistoryPanel', async () => {
  const React = await import('react');
  return {
    __esModule: true,
    DossierHistoryPanel: (p: any) => {
      sheetStubs.reg.dossier = p;
      return React.createElement('div', { 'data-testid': 'dossier-stub' }, [
        React.createElement('button', { key: 'c', onClick: () => p.onOpenChat('chatDossier') }, 'Открыть чат'),
        React.createElement('button', { key: 't', onClick: () => p.onOpenTask('taskD') }, 'Открыть задачу'),
      ]);
    },
    // П6: мобильный экран паспортов — тот же записывающий стаб (тестируется
    // проводка обработчиков, а не тело экрана). M2-W2D: «Показать изменения» —
    // третий уход из досье (коммит), кейсы «поверх документа» проверяют его
    // проводку наравне с чатом и задачей
    DossierMobileScreen: (p: any) => {
      sheetStubs.reg.dossier = p;
      return React.createElement('div', { 'data-testid': 'dossier-stub' }, [
        React.createElement('button', { key: 'c', onClick: () => p.onOpenChat('chatDossier') }, 'Открыть чат'),
        React.createElement('button', { key: 't', onClick: () => p.onOpenTask('taskD') }, 'Открыть задачу'),
        React.createElement('button', { key: 'm', onClick: () => p.onOpenCommit('abc1237de', 'docs/a.md') }, 'Показать изменения'),
      ]);
    },
  };
});
// П6д (R-П6 major 2): экраны документа — записывающие стабы проводки.
// DocsMobileList — кнопка открытия документа (openDocScreen), DocMobileScreen —
// оверлей с кнопкой «История решений по файлу» (openDossierScreen). Сами экраны
// тестируются в DocMobile.hash.test и DocsKnowledgeMobile.test; здесь важны факты:
// уход из досье, открытого ПОВЕРХ документа, снимает и документ (mobileDoc), и
// хост передаёт DocMobileScreen onAttachToChat (M2-W2Dд, блокер 1) — пропсы
// записываются в sheetStubs.reg.docScreen
vi.mock('../workspace/DocsPanel', async () => {
  const React = await import('react');
  return {
    __esModule: true,
    DocsPanel: () => null,
    DocsMobileList: (p: any) => React.createElement('div', { 'data-testid': 'docs-list-stub' }, [
      React.createElement('button', { key: 'd', onClick: () => p.onOpenDoc('docs/a.md') }, 'Открыть док'),
    ]),
    DocMobileScreen: (p: any) => {
      sheetStubs.reg.docScreen = p;
      return React.createElement('div', { 'data-testid': 'doc-overlay-stub' }, [
        React.createElement('button', { key: 'l', onClick: () => p.onOpenDossiers(p.path) }, 'История решений по файлу'),
        // «В чат (вложением)»: пункт меню экрана рисуется только при пропсе
        // onAttachToChat; кнопка зовёт записанный обработчик хоста — проверяется
        // ПРОВОДКА, а не тело экрана (тело — DocsKnowledgeMobile.test)
        React.createElement('button', { key: 'a', onClick: () => p.onAttachToChat?.(p.path) }, 'Вложить в чат'),
      ]);
    },
  };
});
vi.mock('../workspace/panels', async () => {
  const React = await import('react');
  const term = (p: any) => {
    sheetStubs.reg.terminal = p;
    return React.createElement('div', { 'data-testid': 'terminal-stub' }, [
      React.createElement('button', { key: 's', onClick: () => p.onSelect('t1') }, 'Выбрать терминал'),
    ]);
  };
  const prev = (p: any) => {
    sheetStubs.reg.preview = p;
    return React.createElement('div', { 'data-testid': 'preview-stub' }, [
      React.createElement('button', { key: 's', onClick: () => p.onSelect('svc1') }, 'Выбрать сервис'),
    ]);
  };
  return { __esModule: true, TerminalPanelContent: term, PreviewPanelContent: prev };
});
// Хвост 02b55948: экран «Настройки проекта» — записывающий стаб проводки. Само
// тело экрана (секции, строка «Процессы» → модалка редактора) тестируется в
// ProjectSettingsMobile.test; здесь важны факты хвоста: тап по строке каталога
// «Все панели» закрывает шторку и монтирует оверлей с проектом хоста, а закрытие
// экрана НЕ возвращает шторку (билет возврата не ставится — настройки цель
// назначения). Пропсы записываются в sheetStubs.reg.settings
vi.mock('../../features/projects/ProjectSettingsScreen', async () => {
  const React = await import('react');
  return {
    __esModule: true,
    ProjectSettingsScreen: (p: any) => {
      sheetStubs.reg.settings = p;
      return React.createElement('div', { 'data-testid': 'settings-screen-stub' }, [
        React.createElement('button', { key: 'c', onClick: () => p.onClose() }, 'Закрыть настройки'),
      ]);
    },
  };
});
// П7: мобильное тело панели «Сервисы» — ServicesMobileList из модуля PreviewView.
// Тот же записывающий стаб проводки (onOpen), а не тело: панель больше не рендерит
// PreviewPanelContent, поэтому старый стаб выше в мобильном кейсе не рисуется
vi.mock('../../components/preview/PreviewView', async () => {
  const React = await import('react');
  return {
    __esModule: true,
    PreviewView: (p: any) => {
      sheetStubs.reg.previewView = p;
      return React.createElement('div', { 'data-testid': 'preview-view-stub', 'data-service': p.service?.id ?? '' }, [`Сервис ${p.service?.id ?? '?'}`]);
    },
    ServicesMobileList: (p: any) => {
      sheetStubs.reg.preview = p;
      return React.createElement('div', { 'data-testid': 'preview-stub' }, [
        React.createElement('button', { key: 's', onClick: () => p.onOpen('svc1') }, 'Выбрать сервис'),
      ]);
    },
  };
});
// М-1: панель «Файлы» шторки — стаб проводки (тело FileExplorer не предмет теста;
// важна проводка onOpenFile: шторка закрыта, флаг возврата поставлен, файл открыт).
// В шторке и в сайдбаре рисуются два экземпляра — кнопки ищем ВНУТРИ портала шторки
vi.mock('../../components/FileExplorer', async () => {
  const React = await import('react');
  return {
    __esModule: true,
    FileExplorer: (p: any) => React.createElement('div', { 'data-testid': 'files-stub' }, [
      React.createElement('button', { key: 'o', onClick: () => p.onOpenFile('big.txt') }, 'Открыть файл'),
    ]),
    // Соседний экспорт модуля (MediaBlock): без него мок уронил бы рендер при импорте
    getExplorerCreateInDir: () => '',
  };
});
// П1д2: ToolsPaneView монтирует TerminalView при leftTab='tools' — записывающий стаб.
// В fake DOM display:none текст не прячет, поэтому факт активации (activeTerminalId)
// проверяем не по тексту, а по props стаба: terminalId и visible
vi.mock('../../components/terminal/TerminalView', async () => {
  const React = await import('react');
  return {
    __esModule: true,
    TerminalView: (p: any) => {
      sheetStubs.reg.terminalView = p;
      return React.createElement('div', { 'data-testid': 'terminal-view-stub', 'data-terminal': p.terminalId, 'data-visible': p.visible ? '1' : '0' }, [`Терминал ${p.terminalId}`]);
    },
  };
});

// ── транспорт: no-op (тот же набор, что child-тест) ──
vi.mock('../../lib/signalr', () => {
  const sub = () => () => {};
  const act = () => Promise.resolve();
  return {
    __esModule: true,
    onMessage: sub, onReconnected: sub, onFilesChanged: sub, onPreviewMessage: sub,
    onLocalModelMessage: sub, onGitStatusChanged: sub, onAgentHubMessage: sub,
    joinProject: act, leaveProject: act, joinSession: act, leaveSession: act,
    joinUser: act, leaveUser: act, sendMessage: act, respondPermission: act,
    interruptSession: act, compactSession: act, answerQuestion: act, respondPlan: act,
    respondTeamPlan: act, respondTeamEscalation: act, setMode: act, resetConnection: act,
    joinPreviewLog: act, leavePreviewLog: act,
  };
});
// Хук терминалов реальный, мокнут только его транспорт (child-тест Х-W4-34): иначе
// в node относительный URL /hubs/terminal не резолвится и маунт страницы падает.
// П1д2: listTerminals возвращает t1 — после ухода в инструменты ToolsPaneView
// монтирует TerminalView активного терминала (проверка активации в кейсе 3а)
vi.mock('../../lib/terminalSignalr', () => {
  const p = () => Promise.resolve(null);
  const t1 = { id: 't1', projectId: 'p1d', name: 'Терминал 1', status: 'active', shell: null, pty: true };
  return {
    resetTerminalConnection: p,
    createTerminal: p,
    connectTerminal: p,
    listTerminals: () => Promise.resolve([t1]),
    stopTerminal: p,
    renameTerminal: p,
    sendTerminalInput: p,
    resizeTerminal: p,
    onTerminalMessage: () => () => {},
  };
});

// Спичка page-level ручек: список чатов нужен onOpenChat (резолвит чат списком),
// задачи — onOpenTask (ищет в загруженном наборе)
const mockSessions = vi.hoisted(() => [] as unknown[]);
const mockTasks = vi.hoisted(() => [] as unknown[]);
vi.mock('../../lib/api', () => {
  const deep = (val: any): any => {
    const fn: any = () => Promise.resolve(val ?? null);
    return new Proxy(fn, {
      get: (_t, prop) => {
        if (prop === 'then' || prop === Symbol.toPrimitive || prop === Symbol.iterator) return undefined;
        if (prop === 'catch' || prop === 'finally') return () => Promise.resolve(val ?? null);
        return deep(val);
      },
      apply: () => Promise.resolve(val ?? null),
    });
  };
  const ns = (overrides: Record<string, () => any>): any => new Proxy({}, {
    get: (_t, prop) => {
      if (prop === 'then' || prop === Symbol.toPrimitive || prop === Symbol.iterator) return undefined;
      const o = overrides[prop as string];
      return o ?? (() => Promise.resolve(null));
    },
  });
  const api: any = new Proxy({}, {
    get: (_t, prop) => {
      if (prop === 'sessions') return ns({ list: () => Promise.resolve(mockSessions) });
      if (prop === 'tasks') return ns({
        listAll: () => Promise.resolve(mockTasks),
        boardColumns: () => Promise.resolve(null),
        featuresIndex: () => Promise.resolve({ features: [], chats: {} }),
        getFeature: () => Promise.resolve(null),
      });
      if (prop === 'projects') return ns({ list: () => Promise.resolve([]), backgroundTileUrl: () => '' });
      if (prop === 'personas') return ns({ list: () => Promise.resolve([]) });
      // Q0д: FileViewer читает список заметок (useNotesByFile → reloadNotes) —
      // пустой массив, не null: deep(null) вернул бы null в стор, и
      // groupNotesByFile упал бы при ре-рендере живого FileViewer (emit
      // после reloadNotes дёргает подписчиков)
      if (prop === 'notes') return ns({
        list: () => Promise.resolve([]),
        folders: () => Promise.resolve([]),
      });
      if (prop === 'knowledge') return ns({ getStatus: () => Promise.resolve({ datasetId: null, documents: [], total: 0 }) });
      if (prop === 'skills') return ns({ list: () => Promise.resolve(null) });
      if (prop === 'watchdogs') return ns({ snapshot: () => Promise.resolve({ sessions: [], projects: [] }) });
      // Z-1: стор заметок (lib/notes.ts) читает api.notes.list при открытии FileViewer
      // (useNotesByFile): без этой ветки deep-прокси вернул бы null и _notes стор
      // отравился бы для следующих кейсов файла («notes is not iterable»)
      if (prop === 'notes') return ns({
        list: () => Promise.resolve([]),
        folders: () => Promise.resolve([]),
      });
      // Z-1: ридер — проба «выход в ридер» гонит живой useReaderPanel (embedCheck → /read);
      // без этой ветки deep-прокси вернул бы null и .then упал на res.embeddable/res.ok
      // Ответ /read — ВЕТКА ОШИБКИ: статья (ReaderArticle) требует scrollTo у узла,
      // которого в fakeDom нет; для пробы важен сам факт открытия ридера, не контент
      if (prop === 'reader') return ns({
        embedCheck: () => Promise.resolve({ embeddable: false }),
        read: () => Promise.resolve({ ok: false, error: { code: 'unreachable' } }),
      });
      return deep(null);
    },
  });
  return { api, setGitSessionContext: () => {} };
});

vi.mock('../../lib/git', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../lib/git')>();
  return {
    ...orig,
    useGitState: () => ({ status: null, unpushed: [], changedBy: new Map() }),
    ensureGit: () => Promise.resolve(),
    loadUnpushedLog: () => Promise.resolve([]),
    setActiveSessionForChangedBy: () => {},
  };
});
vi.mock('../../hooks/useExternalPreviewLinks', () => ({
  __esModule: true,
  useExternalPreviewLinksState: () => ({ enabled: false, links: [] }),
  ensureExternalPreviewLinks: () => {},
}));
// П1д2: хук сервисов с состоянием — activate реально ставит activePreviewId, а список
// содержит svc1, чтобы ccActivePreview нашёл сервис и ToolsPaneView смонтировал PreviewView
const svcState = vi.hoisted(() => ({ services: [] as unknown[] }));
vi.mock('../../hooks/useProjectServices', async () => {
  const { useState } = await import('react');
  return {
    __esModule: true,
    useProjectServices: () => {
      const [active, setActive] = useState<string | null>(null);
      return {
        services: svcState.services as any[],
        activePreviewId: active, setActivePreviewId: setActive,
        activate: (id: string | null) => Promise.resolve().then(() => setActive(id)),
        refresh: () => Promise.resolve(),
        start: () => Promise.resolve(null), stop: () => Promise.resolve(),
        loading: false, error: null,
      };
    },
  };
});
// Реестр слотов: без реального модуля «Архитектура» (не предмет теста).
// M2-S0: вклад слота (workspace-panel-def) — из мутабельного массива: кейсы
// пути 11 подкладывают вклад «Гигиены», по умолчанию вкладов нет (как прежде)
const slotDefs = vi.hoisted(() => ({ value: [] as any[] }));
vi.mock('../../lib/subsystems/registry', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../lib/subsystems/registry')>();
  return {
    ...orig,
    useSlot: () => slotDefs.value,
    useSlotItem: () => null,
  };
});
// M2-S0 (путь 13, K1): списком плагинов владеет сам тест — стор-заглушка,
// строки plugin:* в каталоге строятся из него через deps резолвера
const pluginsStub = vi.hoisted(() => ({ plugins: [] as any[] }));
vi.mock('../../features/plugins', async () => {
  const React = await import('react');
  const { Plug } = await import('lucide-react');
  return {
    __esModule: true,
    PluginFrame: () => React.createElement('div', { 'data-testid': 'plugin-frame-stub' }),
    PluginPanelsSwitcher: () => React.createElement('div', { 'data-testid': 'plug-switcher-stub' }),
    useHasInstalledPlugins: () => pluginsStub.plugins.length > 0,
    useInstalledPlugins: () => ({ plugins: pluginsStub.plugins }),
    panelDisplayName: (_pl: any, panel: any) => panel?.title ?? 'plugin',
    pluginDisplayName: (_pl: any) => 'plugin',
    pluginIconFor: () => Plug,
    humanizeId: (s: string) => s,
    PluginsProjectSection: () => null,
    ConsentDialog: () => null,
    isNetPermission: () => false, netHostOf: () => '', secretNameOf: () => '',
    permissionLabel: () => '', NET_PERMISSION_WARNING: '',
  };
});
// M2-W3д (пункт 1): артефакты сессии — стаб с управляемым содержанием. Источник
// данных не предмет теста, важна проводка «Агенты»: строка → тап → шторка/возврат.
// Дефолт null («хозяин ещё не загрузил») — кейсы, не открывающие сессионные
// панели, идут как прежде. importOriginal сохраняет чистые computeXxx
// (ChatPanel импортирует computeTodoBatches из этого же модуля)
const sheetArtifacts = vi.hoisted((): { value: import('../../hooks/useSessionArtifacts').SessionArtifacts | null } => ({ value: null }));
vi.mock('../../hooks/useSessionArtifacts', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../hooks/useSessionArtifacts')>();
  return { ...orig, useSessionArtifacts: () => sheetArtifacts.value };
});
// Один агент в панели «Агенты» (тап по строке — предмет кейсов M2-W3д)
const agentArts = (): import('../../hooks/useSessionArtifacts').SessionArtifacts => ({
  files: [], plans: [], todos: [], links: [], notes: [], comments: [], executingTask: null,
  agents: [{ id: 'ag-1', kind: 'subagent', label: 'Разведка', status: 'running', background: false, toolCount: 0 }],
  workflows: [],
});

// DesktopWorkspace — заглушка (тест живёт на 360, десктопная ветка не монтируется;
// мок ускоряет граф импортов страницы)
vi.mock('../workspace/DesktopWorkspace', () => ({
  __esModule: true,
  DesktopWorkspace: () => null,
  pageYieldsCenterToFile: () => false,
}));

// Н2 (хвост вердикта 1cf94d0d): запись выходов хоста «Обзора проекта» —
// прозрачная обёртка (тело рисуется оригиналом, кейсы шторки её не видят),
// чтобы кейс гейта openPanel мог позвать обработчик напрямую
const overviewNavReg = vi.hoisted(() => ({ nav: null as any }));
vi.mock('../workspace/mobileBodies/overview', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../workspace/mobileBodies/overview')>();
  return {
    ...orig,
    ProjectOverviewBody: (p: any) => { overviewNavReg.nav = p.nav; return orig.ProjectOverviewBody(p); },
  };
});

import { WorkspacePage } from '../WorkspacePage';
import { childSubjectCapabilities } from '../../lib/projectCapabilities';

// ── Данные ──
const project: Project = {
  id: 'p1d', name: 'Проект П1д', rootPath: '/projects/an/П1д',
  createdAt: '', updatedAt: '',
} as Project;
const chatK: Session = {
  id: 'chatK', name: 'Обычный чат', projectId: 'p1d', mode: 'default', status: 'active',
  messageCount: 0, model: 'sonnet', createdAt: '', updatedAt: '',
} as Session;
const chatDossier: Session = {
  id: 'chatDossier', name: 'Чат задачи', projectId: 'p1d', mode: 'default', status: 'active',
  messageCount: 0, model: 'sonnet', createdAt: '', updatedAt: '',
} as Session;
const taskD: Task = {
  id: 'taskD', title: 'Задача из досье', projectId: 'p1d', status: 'todo', priority: 'medium',
  assignee: 'me', labels: [], subtasks: [], linkedFiles: [], acceptance: [], createdAt: '', updatedAt: '',
} as Task;
const auth = { serverUrl: 'http://x', token: 't', username: 'an', displayName: 'Ан' } as any;

// Полный состав активных подсистем: панели каталога (dossiers, project-services)
// и строка «Изменения» (git) показываются
const SUBSET = [SUBSYSTEMS.tasks, SUBSYSTEMS.git, SUBSYSTEMS.dossiers, SUBSYSTEMS.projectServices, SUBSYSTEMS.knowledge, SUBSYSTEMS.notes];

// Кнопка по подписи: текстовый узел → ближайший предок с onClick (ui/Button, заглушки панелей)
function clickByLabel(container: any, label: string): (() => void) | null {
  let hit: (() => void) | null = null;
  const walk = (n: any): void => {
    if (hit) return;
    if (n.nodeType === 3 && n.nodeValue === label) {
      let p = n.parentNode;
      while (p) {
        const props = reactProps(p) as { onClick?: unknown } | null;
        if (props && typeof props.onClick === 'function') { hit = props.onClick as () => void; return; }
        p = p.parentNode;
      }
      return;
    }
    for (const c of n.childNodes ?? []) walk(c);
  };
  walk(container);
  return hit;
}

// Узел строки каталога по подписи (ближайший предок с onClick) — тот же обход,
// что у clickByLabel, но возвращает узел, а не обработчик: нужен для ассертов
// ВНУТРИ строки (иконка строки, К2 хвоста e4d15d5b)
function rowNodeByLabel(container: any, label: string): any {
  let hit: any = null;
  const walk = (n: any): void => {
    if (hit) return;
    if (n.nodeType === 3 && n.nodeValue === label) {
      let p = n.parentNode;
      while (p) {
        const props = reactProps(p) as { onClick?: unknown } | null;
        if (props && typeof props.onClick === 'function') { hit = p; return; }
        p = p.parentNode;
      }
      return;
    }
    for (const c of n.childNodes ?? []) walk(c);
  };
  walk(container);
  return hit;
}

// В поддереве есть узел с этим классом (подстрока): у lucide класс «lucide
// lucide-<имя>», fakeDom атрибуты сохраняет (setAttribute/getAttribute)
function hasClassDeep(node: any, cls: string): boolean {
  let hit = false;
  const walk = (n: any): void => {
    if (hit) return;
    const c = n.getAttribute?.('class');
    if (typeof c === 'string' && c.includes(cls)) { hit = true; return; }
    for (const ch of n.childNodes ?? []) walk(ch);
  };
  walk(node);
  return hit;
}

// Корень карточки по её заголовку: заголовок — текстовый узел в span шапки
// карточки (узел → span → шапка → корень — три уровня вверх). Нужен, чтобы
// искать кнопки ВНУТРИ нужной карточки: «Все» есть и у карточки «Фичи» —
// глобальный поиск взял бы её (раньше в DOM), а не «Панели проекта»
function findCardByTitle(scope: any, title: string): any {
  let card: any = null;
  const walk = (n: any): void => {
    if (card) return;
    if (n.nodeType === 3 && n.nodeValue === title) {
      card = n.parentNode?.parentNode?.parentNode ?? null;
    }
    for (const c of n.childNodes ?? []) walk(c);
  };
  walk(scope);
  return card;
}

// proj — вариант проекта для кейсов с матрицей возможностей (Н2); id тот же
async function mountAdult(width = 360, leftTab: 'sessions' | 'tasks' | 'plugins' = 'sessions', proj: Project = project) {
  const win = (globalThis as any);
  win.window.innerWidth = width;
  win.window.innerHeight = 800;
  // Активный чат с самого начала: backFromChat достижим («Назад к списку» шапки чата).
  // leftTab='tasks' — карточка задачи в центре (tasksMode) для пути dossiers.onOpenTask
  store.set('ws:p1d', JSON.stringify({ activeSession: chatK, openFile: null, leftTab }));
  // Шторка стартует на «Истории решений» (модульный panelSheetState, дефолт — files)
  setPanelSheet('p1d', { panel: 'dossiers', height: 'full', folder: null });
  const props = {
    project: proj, onGoToProjects: () => {}, onSwitchHub: () => {}, auth, onLogout: () => {},
    onOpenSubjectProject: () => {}, childSurface: undefined,
  } as any;
  const { root, container } = mount(createElement(WorkspacePage, props));
  await act(async () => { vi.advanceTimersByTime(300); });
  return { root, container };
}

// Шторка открыта? — aria-метка MobileSheet («Панели проекта») в портале body
function sheetInBody(): any {
  return findNodeByAttr((globalThis as any).document.body as any, 'aria-label', 'Панели проекта');
}

// Центр виден (mobileView ≠ 'sidebar')? — инлайн-style контейнера центра.
// Q0д (дефект 1): «назад» с файла из чата оставляет центр В ЧАТЕ, а не прячет
// его обзором проекта (display:none при mobileView='sidebar')
function centerVisible(container: any): boolean {
  const center = findNodeByAttr(container, 'data-testid', 'workspace-center-container');
  expect(center, 'контейнер центра не отрисован').not.toBeNull();
  const style = (reactProps(center!) as { style?: { display?: string } }).style;
  return style?.display === 'flex';
}

// Клик по кнопке-обработчику через react-пропсы (PressableArea/<button> вешают
// onClick). async-активный: handleClose у FileViewer — async (проверка правок)
async function clickProps(node: any): Promise<void> {
  await act(async () => { (reactProps(node) as { onClick?: () => void }).onClick!(); });
}

// Путь «Панели → Все панели → <строка>»: кнопка шторки → рельса → каталог → панель
function openPanelViaCatalog(container: any, panelTitle: string): void {
  const panelsBtn = findNodeByAttr(container as any, 'aria-label', 'Панели');
  expect(panelsBtn, 'кнопки «Панели» в шапке телефона нет').not.toBeNull();
  act(() => { (reactProps(panelsBtn!) as { onClick?: () => void }).onClick!(); });
  expect(sheetInBody(), 'шторки после «Панелей» нет').not.toBeNull();
  const all = findNodeByAttr((globalThis as any).document.body as any, 'aria-label', 'Все панели');
  expect(all, 'кнопки рельсы «Все панели» нет').not.toBeNull();
  act(() => { (reactProps(all!) as { onClick?: () => void }).onClick!(); });
  // Строку каталога ищем ВНУТРИ шторки: раньше те же названия («Файлы», «История
  // решений») были и в карточке «Панели проекта» позади — тап по заднему плану
  // не открывал панель. С E карточка удалена вместе с секцией «Обзор», но поиск
  // внутри шторки остаётся точным: за шторкой в DOM чужих строк больше нет
  const row = clickByLabel(sheetInBody(), panelTitle);
  expect(row, `строки каталога «${panelTitle}» нет`).not.toBeNull();
  act(() => { row!(); });
}

// «Назад» чата на мобиле — IconButton «Назад к списку» шапки чата (ChatHeaderBar)
function chatBackButton(scope: any): any {
  return findNodeByAttr(scope, 'title', 'Назад к списку');
}

// Все узлы по атрибуту (счётчик слоёв шторки: «два REVEAL подряд — один слой»)
function collectByAttr(scope: any, attr: string, value: string): any[] {
  const out: any[] = [];
  const walk = (x: any): void => {
    if (x.nodeType === 1 && x.getAttribute(attr) === value) out.push(x);
    for (const c of x.childNodes ?? []) walk(c);
  };
  walk(scope);
  return out;
}

// Запрос показа панели от подсистемы (путь 9): событие несёт ключ и чат
function revealPanel(key: string, sessionId?: string): void {
  act(() => { (globalThis as any).window.dispatchEvent(new CustomEvent(REVEAL_PANEL_EVENT, { detail: { key, sessionId } })); });
}

describe('WorkspacePage: шторка панелей закрывается при уходе (П1д, R-П1 major 1)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    installFakeDom();
    const win = globalThis as any;
    win.window.location = { hash: '', href: 'http://x/', origin: 'http://x', protocol: 'http:', host: 'x', pathname: '/', search: '' };
    // История пишет адрес, как живая: проверки chatId идут по hash (образец Х-W4-80)
    win.window.history = {
      state: null, back: () => {}, go: () => {}, forward: () => {}, length: 1,
      pushState: (st: any, _t: string, h: string) => { win.window.history.state = st; if (h != null) win.window.location.hash = h; },
      replaceState: (st: any, _t: string, h: string) => { win.window.history.state = st; if (h != null) win.window.location.hash = h; },
    };
    win.window.setInterval = (cb: any, ms?: number) => setInterval(cb, ms);
    win.window.clearInterval = (id: any) => clearInterval(id);
    win.window.setTimeout = (cb: any, ms?: number) => setTimeout(cb, ms);
    win.window.clearTimeout = (id: any) => clearTimeout(id);
    win.window.requestAnimationFrame = (cb: any) => { cb(0); return 1; };
    win.window.cancelAnimationFrame = () => {};
    win.requestAnimationFrame = win.window.requestAnimationFrame;
    win.cancelAnimationFrame = win.window.cancelAnimationFrame;
    win.window.getSelection = () => null;
    win.window.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
    win.ResizeObserver = win.window.ResizeObserver;
    win.IntersectionObserver = class { observe() {} unobserve() {} disconnect() {} };
    win.MutationObserver = class { observe() {} disconnect() {} takeRecords() { return []; } };
    win.window.getComputedStyle = () => ({ overflowY: 'visible', paddingLeft: '0px', paddingRight: '0px', getPropertyValue: () => '' });
    win.getComputedStyle = win.window.getComputedStyle;
    win.Image = class { set src(_v: string) {} onload: any; onerror: any; width = 0; height = 0; };
    if (!win.document.documentElement) win.document.documentElement = { style: { setProperty: () => {}, removeProperty: () => {} } };
    store.clear(); sstore.clear();
    // Билеты возврата (Q0д): стор модульный — чистим между кейсами, иначе билет
    // предыдущего кейса меняет ветку backFromFile следующего
    chatReturnTest.clearAll();
    mockSessions.length = 0; mockSessions.push(chatK, chatDossier);
    mockTasks.length = 0; mockTasks.push(taskD);
    sessionsListTest.reset();
    sheetStubs.reg.dossier = null;
    sheetStubs.reg.terminal = null;
    sheetStubs.reg.preview = null;
    sheetStubs.reg.terminalView = null;
    sheetStubs.reg.previewView = null;
    sheetStubs.reg.hygieneCtx = null;
    sheetStubs.reg.docScreen = null;
    sheetStubs.reg.settings = null;
    // Н2: запись обзорных выходов — между кейсами
    overviewNavReg.nav = null;
    svcState.services = [{ id: 'svc1', name: 'Dev-сервер', status: 'running', projectId: 'p1d' } as any];
    setAllSubsystems(SUBSET);
    slotDefs.value = [];
    pluginsStub.plugins = [];
    sheetArtifacts.value = null;
  });
  afterEach(() => { vi.useRealTimers(); uninstallFakeDom(); vi.restoreAllMocks(); });

  // Карточка 63a7f85b: панель рельса — одна поверхность, одна шапка. Имя панели даёт
  // общая шапка MobileSheet (ProjectPanelSheet → title), тело свой заголовок не рисует.
  // Мутация «ProjectPanelSheet не передаёт title» — кейс краснеет на нуле sheet-header.
  it('панель «Файлы»: ровно одна шапка шторки с заголовком «Файлы»', async () => {
    const { root, container } = await mountAdult();
    try {
      openPanelViaCatalog(container, 'Файлы');
      const bodyEl = (globalThis as any).document.body as any;
      // Fake-DOM ищет по атрибутам через findNodeByAttr, по тегам — querySelectorAll;
      // текст элемента собираем из текстовых нод (textContent в fake-DOM не агрегирует)
      const header = findNodeByAttr(bodyEl, 'data-testid', 'sheet-header');
      expect(header, 'общей шапки шторки нет').not.toBeNull();
      const h2s = bodyEl.querySelectorAll('h2') as any[];
      expect(h2s.length, 'заголовков в шторке не ровно один').toBe(1);
      expect(textNodes(h2s[0]).join('')).toBe('Файлы');
      expect(header!.contains(h2s[0]), 'заголовок вне шапки').toBe(true);
      // Крестик — в той же шапке, отдельного ряда закрытия над ней нет
      expect(findNodeByAttr(header!, 'aria-label', 'Закрыть'), 'крестик не в шапке').not.toBeNull();
    } finally { root.unmount(); }
  });

  // Критерий c2, путь 1: dossiers.onOpenChat. Мутации «не закрыть шторку» и «не поставить
  // panelSheetReturn» красят кейс: шторка остаётся в body / «назад» не возвращает её.
  // П6: «История решений» — экран-оверлей внутри WorkspacePage (не панель шторки):
  // кнопки экрана ищем в container, шторка-портал после тапа уже размонтирована
  it('чат из «Истории решений»: шторка закрыта, чат открыт, «назад» возвращает шторку', async () => {
    const { root, container } = await mountAdult();
    try {
      openPanelViaCatalog(container, 'История решений');
      // П6: тап по строке каталога закрывает шторку и открывает экран паспортов
      expect(sheetInBody(), 'шторка не закрылась после тапа по «История решений»').toBeNull();
      const open = clickByLabel(container, 'Открыть чат');
      expect(open, 'кнопки «Открыть чат» на экране досье нет').not.toBeNull();
      act(() => { open!(); });
      await act(async () => { vi.advanceTimersByTime(100); }); // resolve sessions.list
      // Шторка закрыта (то, чего не было до правки: чат открывался ПОД ней)
      expect(sheetInBody(), 'шторка осталась поверх открытого чата').toBeNull();
      // Чат открыт: адрес несёт chatId (navPush view=chat, chatId)
      const win = globalThis as any;
      expect(win.window.location.hash, `адрес потерял chatId (${win.window.location.hash})`).toContain('/chat/chatDossier');
      // «назад» чата возвращает шторку (panelSheetReturn). П6: досье — больше не панель
      // шторки, шторка возвращается на прежнюю панель; проверяем сам факт возврата
      const back = chatBackButton(container);
      expect(back, 'кнопки «Назад к списку» чата нет').not.toBeNull();
      act(() => { (reactProps(back!) as { onClick?: () => void }).onClick!(); });
      expect(sheetInBody(), 'шторка не вернулась по «назад»').not.toBeNull();
    } finally { root.unmount(); }
  });

  // Критерий c2, путь 2: dossiers.onOpenTask — «Открыть задачу» из записи досье.
  // П6: экран паспортов — оверлей внутри WorkspacePage, кнопки ищем в container
  it('задача из «Истории решений»: шторка закрыта, карточка открыта, «Закрыть» возвращает шторку', async () => {
    // leftTab='tasks' — карточка задачи занимает центр (tasksMode); с 'sessions' центр
    // отдан чату и карточка задачи не показывается вовсе
    const { root, container } = await mountAdult(360, 'tasks');
    try {
      openPanelViaCatalog(container, 'История решений');
      // П6: тап по строке каталога закрывает шторку и открывает экран паспортов
      expect(sheetInBody(), 'шторка не закрылась после тапа по «История решений»').toBeNull();
      const open = clickByLabel(container, 'Открыть задачу');
      expect(open, 'кнопки «Открыть задачу» нет').not.toBeNull();
      act(() => { open!(); });
      await act(async () => { vi.advanceTimersByTime(100); }); // задачи уже в сторе (ensureTasksLoaded при маунте)
      expect(sheetInBody(), 'шторка осталась поверх карточки задачи').toBeNull();
      // Карточка задачи открыта: back «Назад к списку» (MobileToolbarHeader → BackButton)
      const close = findNodeByAttr(container as any, 'aria-label', 'Назад к списку');
      expect(close, 'карточки задачи с кнопкой «назад» нет').not.toBeNull();
      // «назад» карточки = backFromTask: шторка возвращается (П6: досье — экран,
      // шторка на прежнюю панель; проверяем сам факт возврата)
      act(() => { (reactProps(close!) as { onClick?: () => void }).onClick!(); });
      expect(sheetInBody(), 'шторка не вернулась после «Закрыть»').not.toBeNull();
    } finally { root.unmount(); }
  });

  // П6д (R-П6 major 2): уход из досье, открытого ПОВЕРХ документа. Досье могло
  // открыться кнопкой шапки документа («История решений по файлу»), и «Открыть чат»
  // из него обязан снять и mobileDoc — иначе непрозрачный doc-оверлей (zIndex 800)
  // остаётся поверх чата. Мутация: убрать setMobileDoc(null) из onOpenChat —
  // кейс краснеет на «doc-оверлей остался поверх чата»
  it('чат из досье при открытом документе: центр в чате, оверлеев нет', async () => {
    const { root, container } = await mountAdult();
    try {
      // Документ из панели «Документация» (заголовок строки каталога, panelCatalog):
      // openDocScreen → doc-оверлей в контейнере
      openPanelViaCatalog(container, 'Документация');
      const openDoc = clickByLabel((globalThis as any).document.body, 'Открыть док');
      expect(openDoc, 'кнопки «Открыть док» в списке документов нет').not.toBeNull();
      act(() => { openDoc!(); });
      expect(findNodeByAttr(container as any, 'data-testid', 'doc-overlay-stub'), 'doc-оверлей не открылся').not.toBeNull();
      // Досье из документа: оверлей поверх документа
      const toDossier = clickByLabel(container, 'История решений по файлу');
      expect(toDossier, 'кнопки «История решений по файлу» нет').not.toBeNull();
      act(() => { toDossier!(); });
      // Чат из досье
      const open = clickByLabel(container, 'Открыть чат');
      expect(open, 'кнопки «Открыть чат» на экране досье нет').not.toBeNull();
      act(() => { open!(); });
      await act(async () => { vi.advanceTimersByTime(100); }); // resolve sessions.list
      // Центр в чате: адрес несёт chatId
      const win = globalThis as any;
      expect(win.window.location.hash, `адрес потерял chatId (${win.window.location.hash})`).toContain('/chat/chatDossier');
      // Оверлеев нет: документ и досье сняты — центр не под непрозрачным оверлеем
      expect(findNodeByAttr(container as any, 'data-testid', 'doc-overlay-stub'), 'doc-оверлей остался поверх чата').toBeNull();
      expect(findNodeByAttr(container as any, 'data-testid', 'dossier-stub'), 'оверлей досье остался поверх чата').toBeNull();
    } finally { root.unmount(); }
  });

  // M2-W2D (хвост 61ccb7fd на базе 5cfd2898b): фикс П6д чинил все три ухода
  // (WorkspacePage.tsx:3796-3798), но кейс был только для чата — за задачами и
  // коммитом проверки не было. Мутация: убрать setMobileDoc(null) из onOpenTask — кейс
  // краснеет на «doc-оверлей остался поверх карточки задачи»; из onOpenCommit —
  // на «doc-оверлей остался поверх просмотра коммита»
  it('задача из досье при открытом документе: карточка в центре, оверлеев нет', async () => {
    const { root, container } = await mountAdult(360, 'tasks');
    try {
      openPanelViaCatalog(container, 'Документация');
      const openDoc = clickByLabel((globalThis as any).document.body, 'Открыть док');
      expect(openDoc, 'кнопки «Открыть док» в списке документов нет').not.toBeNull();
      act(() => { openDoc!(); });
      expect(findNodeByAttr(container as any, 'data-testid', 'doc-overlay-stub'), 'doc-оверлей не открылся').not.toBeNull();
      const toDossier = clickByLabel(container, 'История решений по файлу');
      expect(toDossier, 'кнопки «История решений по файлу» нет').not.toBeNull();
      act(() => { toDossier!(); });
      const open = clickByLabel(container, 'Открыть задачу');
      expect(open, 'кнопки «Открыть задачу» на экране досье нет').not.toBeNull();
      act(() => { open!(); });
      await act(async () => { vi.advanceTimersByTime(100); });
      // Оверлеев нет: документ и досье сняты — центр под ними не остаётся
      expect(findNodeByAttr(container as any, 'data-testid', 'doc-overlay-stub'), 'doc-оверлей остался поверх карточки задачи').toBeNull();
      expect(findNodeByAttr(container as any, 'data-testid', 'dossier-stub'), 'оверлей досье остался поверх карточки задачи').toBeNull();
      // Карточка задачи в центре: back «Назад к списку» (тот же признак, что в кейсе пути 2)
      const close = findNodeByAttr(container as any, 'aria-label', 'Назад к списку');
      expect(close, 'карточки задачи с кнопкой «назад» нет').not.toBeNull();
    } finally { root.unmount(); }
  });

  it('коммит из досье при открытом документе: просмотр коммита в центре, оверлеев нет', async () => {
    const { root, container } = await mountAdult();
    try {
      openPanelViaCatalog(container, 'Документация');
      const openDoc = clickByLabel((globalThis as any).document.body, 'Открыть док');
      expect(openDoc, 'кнопки «Открыть док» в списке документов нет').not.toBeNull();
      act(() => { openDoc!(); });
      expect(findNodeByAttr(container as any, 'data-testid', 'doc-overlay-stub'), 'doc-оверлей не открылся').not.toBeNull();
      const toDossier = clickByLabel(container, 'История решений по файлу');
      expect(toDossier, 'кнопки «История решений по файлу» нет').not.toBeNull();
      act(() => { toDossier!(); });
      const open = clickByLabel(container, 'Показать изменения');
      expect(open, 'кнопки «Показать изменения» на экране досье нет').not.toBeNull();
      act(() => { open!(); });
      await act(async () => { vi.advanceTimersByTime(100); });
      // Оверлеев нет: документ и досье сняты
      expect(findNodeByAttr(container as any, 'data-testid', 'doc-overlay-stub'), 'doc-оверлей остался поверх просмотра коммита').toBeNull();
      expect(findNodeByAttr(container as any, 'data-testid', 'dossier-stub'), 'оверлей досье остался поверх просмотра коммита').toBeNull();
      // Просмотр коммита в центре: GitCommitView смонтирован (шапка с «Закрыть»)
      const close = findNodeByAttr(container as any, 'title', 'Закрыть');
      expect(close, 'просмотра коммита с кнопкой «Закрыть» нет').not.toBeNull();
    } finally { root.unmount(); }
  });

  // M2-W2Dд (блокер 1, ревью 7dec647d): «В чат (вложением)» в мобильном документе
  // достижим, только если хост передаёт onAttachToChat в DocMobileScreen — пункт
  // меню рисуется лишь при этом пропсе. Старая проба передавала проп экрану
  // НАПРЯМУЮ и маскировала отсутствие проводки в единственном продакшн-вызове
  // WorkspacePage; здесь проводка проверяется живьём: каталог → документ →
  // записанный обработчик хоста → чип вложения в композере чата. Мутация: снять
  // onAttachToChat={handleAttachToChat} с вызова в хосте — кейс краснеет на
  // «хост не передал onAttachToChat»
  it('документ: «В чат (вложением)» проведён к хосту — вложение появляется в композере', async () => {
    // Среда по умолчанию офлайн: navigator.onLine в node — undefined
    // (lib/offline.ts:143), реальные request() при маунте (chatContext, talkDiag)
    // падают и confirmOffline роняют флаг, Composer рисует заглушку
    // «Отправка недоступна офлайн» (Composer.tsx:3004) — чипов вложения там не
    // будет. Связь поднимаем ПОСЛЕ маунта (до него те запросы роняют флаг),
    // в finally опускаем обратно (false эквивалентен исходному falsy для
    // потребителей isOnline)
    const { root, container } = await mountAdult();
    act(() => { setOnline(true); });
    try {
      openPanelViaCatalog(container, 'Документация');
      const openDoc = clickByLabel((globalThis as any).document.body, 'Открыть док');
      expect(openDoc, 'кнопки «Открыть док» в списке документов нет').not.toBeNull();
      act(() => { openDoc!(); });
      const overlay = findNodeByAttr(container as any, 'data-testid', 'doc-overlay-stub');
      expect(overlay, 'doc-оверлей не открылся').not.toBeNull();
      expect(sheetStubs.reg.docScreen, 'DocMobileScreen не смонтирован').not.toBeNull();
      expect(
        typeof sheetStubs.reg.docScreen.onAttachToChat,
        'хост не передал onAttachToChat документу — пункт меню недостижим',
      ).toBe('function');
      const attach = clickByLabel(overlay, 'Вложить в чат');
      expect(attach, 'кнопки вложения в doc-оверлее нет').not.toBeNull();
      act(() => { attach!(); });
      await act(async () => { vi.advanceTimersByTime(100); });
      // обработчик хоста записал в attachedFiles: ChatPanel/Composer дорисовали
      // чип вложения (ChipX — aria-label «Убрать вложение <имя файла>»)
      const chip = findNodeByAttr(container as any, 'aria-label', 'Убрать вложение a.md');
      expect(chip, 'чипа вложения a.md в композере нет').not.toBeNull();
    } finally {
      root.unmount();
      setOnline(false);
    }
  });

  // Критерий c1, путь 3а: terminal.onSelect (П1д2, R-П1д major): уход из шторки в
  // инструмент обязан показать этот инструмент — активация (activeTerminalId='t1')
  // и ToolsPaneView в центре (leftTab 'tools'), а не пустой чат-вью
  it('терминал из шторки: инструмент активирован и показан, шторка закрыта', async () => {
    const { root, container } = await mountAdult();
    try {
      openPanelViaCatalog(container, 'Терминал');
      // До тапа терминал-вью не монтировался: центр — чат (leftTab sessions)
      expect(sheetStubs.reg.terminalView, 'TerminalView смонтирован до выбора').toBeNull();
      const sel = clickByLabel((globalThis as any).document.body, 'Выбрать терминал');
      expect(sel, 'кнопки «Выбрать терминал» нет').not.toBeNull();
      act(() => { sel!(); });
      await act(async () => { vi.advanceTimersByTime(100); });
      // Шторка закрыта (не осталась поверх инструмента)
      expect(sheetInBody(), 'шторка осталась поверх инструмента').toBeNull();
      // Инструмент показан: ToolsPaneView смонтировал TerminalView активного терминала
      const tv = sheetStubs.reg.terminalView;
      expect(tv, 'ToolsPaneView в центре не смонтировал TerminalView').not.toBeNull();
      expect(tv.terminalId, 'TerminalView не выбранный терминал').toBe('t1');
      expect(tv.visible, 'активный терминал не visible').toBe(true);
      // «назад» из инструментов → сайдбар; повторное открытие панели «Терминал»
      // показывает сохранённую активацию: стаб панели получает activeTerminalId='t1'
      const back = findNodeByAttr(container as any, 'title', 'К инструментам');
      expect(back, 'кнопки «К инструментам» нет').not.toBeNull();
      act(() => { (reactProps(back!) as { onClick?: () => void }).onClick!(); });
      openPanelViaCatalog(container, 'Терминал');
      expect(sheetStubs.reg.terminal.activeTerminalId, 'активация потерялась после ухода в сайдбар').toBe('t1');
    } finally { root.unmount(); }
  });

  // Критерий c1, путь 3б: preview.onOpen (П1д2): активация через handleSelectPreview —
  // PreviewView выбранного сервиса в центре (toolsTab 'preview'), а не пустой чат-вью
  it('сервис из шторки: инструмент активирован и показан, шторка закрыта', async () => {
    const { root, container } = await mountAdult();
    try {
      openPanelViaCatalog(container, 'Сервисы');
      const sel = clickByLabel((globalThis as any).document.body, 'Выбрать сервис');
      expect(sel, 'кнопки «Выбрать сервис» нет').not.toBeNull();
      act(() => { sel!(); });
      await act(async () => { vi.advanceTimersByTime(100); });
      // Шторка закрыта (не осталась поверх инструмента)
      expect(sheetInBody(), 'шторка осталась поверх инструмента').toBeNull();
      // Инструмент показан: PreviewView активного сервиса (service.id совпал)
      const pv = sheetStubs.reg.previewView;
      expect(pv, 'PreviewView в центре не смонтирован').not.toBeNull();
      expect(pv.service?.id, 'PreviewView не выбранный сервис').toBe('svc1');
      // «назад» из инструментов → сайдбар; активация сохраняется: PreviewView
      // смонтирован и при повторном открытии шторки (ре-рендер ToolsPaneView)
      const back = findNodeByAttr(container as any, 'title', 'К инструментам');
      expect(back, 'кнопки «К инструментам» нет').not.toBeNull();
      act(() => { (reactProps(back!) as { onClick?: () => void }).onClick!(); });
      openPanelViaCatalog(container, 'Сервисы');
      expect(sheetStubs.reg.previewView?.service?.id, 'активация потерялась после ухода в сайдбар').toBe('svc1');
    } finally { root.unmount(); }
  });

  // М-1 (дефект 13e12295, screens-project.md «Правила переходов» п.1): системный
  // «назад» с экрана файла, открытого из шторки «Файлы», возвращает шторку туда же —
  // та же панель, та же папка. Шторка — не запись истории: popstate-обработчик
  // (deps []) видит флаг возврата только через зеркало panelSheetReturnRef.
  // Мутации, красящие кейс: убрать блок panelSheetReturn из onPop — шторка не
  // вернулась; убрать зеркало (ref всегда false) — тот же красный.
  it('системный «назад» с файла из шторки: шторка «Файлы» возвращается (М-1)', async () => {
    const { root, container } = await mountAdult();
    try {
      // Шторка стартует на панели «Файлы» (сценарий М-1)
      setPanelSheet('p1d', { panel: 'files', height: 'full', folder: null });
      // Предыдущая запись истории (уровень проекта до файла): системный «назад»
      // возвращает именно на неё. Ставим ДО тапа по файлу: navPush файла кладёт
      // запись поверх (state уже не null — pushState, а не replaceState)
      const win = globalThis as any;
      const seedSnapshot = { screen: 'project', project, view: 'sidebar', file: null, task: null };
      win.window.history.state = seedSnapshot;
      // «Панели» → шторка на панели «Файлы»
      const panelsBtn = findNodeByAttr(container as any, 'aria-label', 'Панели');
      expect(panelsBtn, 'кнопки «Панели» в шапке телефона нет').not.toBeNull();
      act(() => { (reactProps(panelsBtn!) as { onClick?: () => void }).onClick!(); });
      expect(sheetInBody(), 'шторки после «Панелей» нет').not.toBeNull();
      // Тап по файлу в панели шторки: шторка закрыта, возврат поставлен, файл открыт.
      // Кнопку ищем ВНУТРИ портала шторки: в сайдбаре рисуется второй экземпляр стаба
      const openFile = clickByLabel(sheetInBody(), 'Открыть файл');
      expect(openFile, 'кнопки «Открыть файл» в панели «Файлы» шторки нет').not.toBeNull();
      act(() => { openFile!(); });
      expect(sheetInBody(), 'шторка не закрылась после тапа по файлу').toBeNull();
      expect(win.window.location.hash, 'адрес потерял /file/ (файл не открылся)').toContain('/file/big.txt');
      // Системный «назад»: popstate с прежним снимком (file: null)
      act(() => { win.window.dispatchEvent({ type: 'popstate', state: seedSnapshot }); });
      // Шторка «Файлы» вернулась туда же (та же панель — стаб файлов внутри портала)
      expect(sheetInBody(), 'системный «назад» не вернул шторку «Файлы» (М-1)').not.toBeNull();
      expect(clickByLabel(sheetInBody(), 'Открыть файл'),
        'шторка вернулась не на панель «Файлы»').not.toBeNull();
    } finally { root.unmount(); }
  });

  // ═════ Q0д (доработка 2118bebd): билет, «назад» в чат и плашка экрана файла ═════

  // Дефект 3 (критерий c2): путь «шторка → файл» выдаёт билет возврата тому же
  // чату, что и уход из ленты, — через ChatPanel.issueReturnRef (ctx.requestReturn,
  // проп issueReturnSink), без нового механизма. Дефект 1: «К списку файлов»
  // возвращает В ЧАТ (центр виден), а не на обзор проекта. Дефект 2: плашка
  // смонтирована на экране файла при живом билете.
  // Мутации, красящие кейсы: убрать выдачу из ctx.requestReturn — «билета нет»;
  // убрать cameFromChat из backFromFile — центр «none» вместо «flex».
  it('Q0д: шторка → файл выдаёт билет, «назад» возвращает в чат, не в обзор', async () => {
    const { root, container } = await mountAdult();
    try {
      setPanelSheet('p1d', { panel: 'files', height: 'full', folder: null });
      // «Панели» из шапки ЧАТА (последняя кнопка: шапка чата ниже в DOM)
      const btns = collectByAttr(container as any, 'aria-label', 'Панели');
      expect(btns.length, 'кнопки «Панели» нет').toBeGreaterThanOrEqual(1);
      act(() => { (reactProps(btns[btns.length - 1]) as { onClick?: () => void }).onClick!(); });
      expect(sheetInBody(), 'шторка не открылась после «Панели»').not.toBeNull();
      const openFile = clickByLabel(sheetInBody(), 'Открыть файл');
      expect(openFile, 'кнопки «Открыть файл» в панели «Файлы» шторки нет').not.toBeNull();
      act(() => { openFile!(); });
      // Билет выдан путём шторки: тот же чат, проектная область
      const t = findReturnTicket('chatK');
      expect(t, 'путь «шторка → файл» не выдал билет возврата').not.toBeNull();
      expect(t!.scope).toBe('project:p1d');
      expect(t!.source).toBe('project');
      // Плашка на экране файла: билет живой — ReturnToChatChip рисуется
      expect(findNodeByAttr(container as any, 'data-testid', 'return-to-chat-chip'),
        'плашки «Вернуться в чат» на экране файла нет').not.toBeNull();
      // «К списку файлов»: шторка вернулась, центр — ЧАТ (не обзор)
      const back = findNodeByAttr(container as any, 'aria-label', 'К списку файлов');
      expect(back, 'кнопки «К списку файлов» на экране файла нет').not.toBeNull();
      await clickProps(back);
      expect(sheetInBody(), '«К списку файлов» не вернул шторку').not.toBeNull();
      expect(centerVisible(container), '«назад» увёл в обзор, а не в чат').toBe(true);
    } finally { root.unmount(); }
  });

  // Дефект 1, обратная сторона: уход ИЗ ОБЗОРА (чата за шторкой нет) — билета
  // нет, плашки нет; «назад» с файла ведёт в обзор (центр скрыт) — прежнее
  // поведение сохранено. Мутация: снять гейт из ctx.requestReturn (билет
  // выдаётся и из обзора) — «билет не выдан» краснеет.
  it('Q0д: файл из обзора — без билета и плашки, «назад» — в обзор', async () => {
    const { root, container } = await mountAdult();
    try {
      setPanelSheet('p1d', { panel: 'files', height: 'full', folder: null });
      // «Панели» из шапки ПРОЕКТА (первая кнопка — обзор впереди)
      const panelsBtn = findNodeByAttr(container as any, 'aria-label', 'Панели');
      expect(panelsBtn, 'кнопки «Панели» в шапке телефона нет').not.toBeNull();
      act(() => { (reactProps(panelsBtn!) as { onClick?: () => void }).onClick!(); });
      expect(sheetInBody(), 'шторка не открылась').not.toBeNull();
      const openFile = clickByLabel(sheetInBody(), 'Открыть файл');
      expect(openFile, 'кнопки «Открыть файл» в панели «Файлы» шторки нет').not.toBeNull();
      act(() => { openFile!(); });
      expect(findReturnTicket('chatK'), 'уход из обзора не должен выдавать билет').toBeNull();
      expect(findNodeByAttr(container as any, 'data-testid', 'return-to-chat-chip'),
        'без билета плашки нет').toBeNull();
      const back = findNodeByAttr(container as any, 'aria-label', 'К списку файлов');
      expect(back, 'кнопки «К списку файлов» на экране файла нет').not.toBeNull();
      await clickProps(back);
      expect(sheetInBody(), 'шторка должна вернуться').not.toBeNull();
      expect(centerVisible(container), 'возврат с файла обзора должен вести в обзор').toBe(false);
    } finally { root.unmount(); }
  });

  // Дефект 2 (критерий c3): тап по плашке — В ЧАТ напрямую, мимо шторки
  // (panelSheetReturn гасится: шторка не перекрывает возврат). Мутация: поставить
  // колбэком backFromFile — «плашка не перекрывает шторкой» краснеет.
  it('Q0д: тап по плашке — в чат напрямую, шторка не мешает', async () => {
    const { root, container } = await mountAdult();
    try {
      setPanelSheet('p1d', { panel: 'files', height: 'full', folder: null });
      const btns = collectByAttr(container as any, 'aria-label', 'Панели');
      act(() => { (reactProps(btns[btns.length - 1]) as { onClick?: () => void }).onClick!(); });
      const openFile = clickByLabel(sheetInBody(), 'Открыть файл');
      expect(openFile, 'кнопки «Открыть файл» в панели «Файлы» шторки нет').not.toBeNull();
      act(() => { openFile!(); });
      expect(findReturnTicket('chatK'), 'билета нет — плашка не показалась бы').not.toBeNull();
      const chip = findNodeByAttr(container as any, 'data-testid', 'return-to-chat-chip');
      expect(chip, 'плашки на экране файла нет').not.toBeNull();
      await clickProps(chip);
      // Экран файла снят, шторка НЕ вернулась (путь плашки её обходит), центр — чат
      expect(findNodeByAttr(container as any, 'aria-label', 'К списку файлов'),
        'экран файла не закрылся').toBeNull();
      expect(sheetInBody(), 'плашка не должна перекрывать возврат шторкой').toBeNull();
      expect(centerVisible(container), 'плашка не вернула в чат').toBe(true);
    } finally { root.unmount(); }
  });

  // fd450de2 (Р-2а): панель «Файлы» шторки не прокручивалась — обёртка FileExplorer
  // в renderSheetPanelBody была block-контейнером (без display:flex): flex:1 у корня
  // FileExplorer игнорировался, высота росла по контенту (2484px), внутренний скролл-
  // див (overflowY:auto) не сжимался, список обрезался обёрткой (overflow:hidden).
  // Мутация: убрать display:flex из обёртки — кейс краснеет.
  it('обёртка панели «Файлы» — flex-колонна: внутренний скролл FileExplorer сжимается (fd450de2)', async () => {
    const { root, container } = await mountAdult();
    try {
      // Шторка стартует на панели «Файлы» (как в кейсе М-1)
      setPanelSheet('p1d', { panel: 'files', height: 'full', folder: null });
      const panelsBtn = findNodeByAttr(container as any, 'aria-label', 'Панели');
      expect(panelsBtn, 'кнопки «Панели» в шапке телефона нет').not.toBeNull();
      act(() => { (reactProps(panelsBtn!) as { onClick?: () => void }).onClick!(); });
      // Стаб FileExplorer ищем ВНУТРИ портала шторки (в сайдбаре второй экземпляр)
      const stub = findNodeByAttr((globalThis as any).document.body as any, 'data-testid', 'files-stub');
      expect(stub, 'стаба «Файлы» в шторке нет').not.toBeNull();
      // Обёртка — родитель стаба (WorkspacePage, case 'files')
      const wrapper = stub!.parentNode as any;
      const style = (reactProps(wrapper) as { style?: { display?: string; flexDirection?: string; minHeight?: number; overflow?: string } } | null)?.style;
      expect(style, 'у обёртки панели «Файлы» нет style').toBeTruthy();
      expect(style!.display, 'обёртка не flex-контейнер: flex:1 корня FileExplorer игнорируется, список обрезается').toBe('flex');
      expect(style!.flexDirection, 'обёртка не колонна').toBe('column');
      expect(style!.minHeight, 'у обёртки нет minHeight:0 — flex-элемент не сожмётся').toBe(0);
      expect(style!.overflow, 'у обёртки нет overflow:hidden').toBe('hidden');
    } finally { root.unmount(); }
  });

  // Z-1 (R-М134 minor 1): системный «ВПЕРЁД» на снимок с файлом закрывает шторку —
  // видимость шторки зеркалит направление навигации: «назад» открывает её (М-1),
  // «вперёд» на файл не оставляет одновременно «файл открыт + шторка открыта».
  // Мутация: убрать else-ветку (f !== null → setPanelSheetOpen(false)) из onPop —
  // после «вперёд» шторка остаётся, кейс краснеет
  it('системный «вперёд» на снимок с файлом: шторка закрывается (Z-1)', async () => {
    const { root, container } = await mountAdult();
    try {
      setPanelSheet('p1d', { panel: 'files', height: 'full', folder: null });
      const win = globalThis as any;
      const seedSnapshot = { screen: 'project', project, view: 'sidebar', file: null, task: null };
      const fileSnapshot = { screen: 'project', project, view: 'sidebar', file: 'big.txt', task: null };
      win.window.history.state = seedSnapshot;
      const panelsBtn = findNodeByAttr(container as any, 'aria-label', 'Панели');
      expect(panelsBtn, 'кнопки «Панели» в шапке телефона нет').not.toBeNull();
      act(() => { (reactProps(panelsBtn!) as { onClick?: () => void }).onClick!(); });
      expect(sheetInBody(), 'шторки после «Панелей» нет').not.toBeNull();
      const openFile = clickByLabel(sheetInBody(), 'Открыть файл');
      expect(openFile, 'кнопки «Открыть файл» в панели «Файлы» шторки нет').not.toBeNull();
      act(() => { openFile!(); });
      expect(sheetInBody(), 'шторка не закрылась после тапа по файлу').toBeNull();
      // Системный «назад» на снимок без файла: шторка возвращается (М-1)
      act(() => { win.window.dispatchEvent({ type: 'popstate', state: seedSnapshot }); });
      expect(sheetInBody(), '«назад» не вернул шторку (М-1)').not.toBeNull();
      // Системный «вперёд» на снимок с файлом: файл открыт — шторки быть не должно (Z-1)
      act(() => { win.window.dispatchEvent({ type: 'popstate', state: fileSnapshot }); });
      expect(sheetInBody(), '«вперёд» оставил шторку открытой поверх файла (Z-1)').toBeNull();
    } finally { root.unmount(); }
  });

  // Z-1д (блокер-кандидат 1, вердикт e6307829): «ВПЕРЁД» на снимок без файла НЕ поднимает
  // шторку панелей. Трасса блокера: за «верхом» (после «назад») → шторка «Панели» →
  // сервис/терминал (флаг=true, истории не пишет, стек вперёд цел) → «вперёд» на снимок
  // без файла. Направление берётся по ИНДЕКСУ записей, а не по наличию файла: позиция —
  // запись A (индекс выставлен до маунта; WorkspacePage привязывает позицию к истории
  // при маунте), у B индекс БОЛЬШЕ, чем у позиции, — это «вперёд»: на том снимке шторка
  // была закрыта. Индексы заведомо дальше счётчика модуля — не зависят от утечки между
  // кейсами файла. На красноте 5a4c6fb7f: там ветка поднимает шторку на любой снимок
  // без файла, направление не проверяет.
  // Мутация: убрать проверку направления (dir !== 'forward') из первой ветки onPop —
  // «вперёд» поднимет шторку, кейс краснеет.
  it('«вперёд» на снимок без файла: шторка не поднимается (Z-1д)', async () => {
    const win = globalThis as any;
    const aSnapshot = { screen: 'project', project, view: 'sidebar', file: null, task: null, navIdx: 10_000_001 };
    win.window.history.state = aSnapshot;
    const { root, container } = await mountAdult();
    try {
      // Шторка «Панели» → терминал: флаг жив, шторка закрыта, историю не тронули (трасса блокера)
      openPanelViaCatalog(container, 'Терминал');
      const sel = clickByLabel((globalThis as any).document.body, 'Выбрать терминал');
      expect(sel, 'кнопки «Выбрать терминал» в шторке нет').not.toBeNull();
      act(() => { sel!(); });
      await act(async () => { vi.advanceTimersByTime(100); });
      expect(sheetInBody(), 'шторка не закрылась после выбора терминала').toBeNull();
      // Системный «вперёд» на запись B (без файла, индекс ПОСЛЕ позиции A): шторки нет
      const bSnapshot = { screen: 'project', project, view: 'sidebar', file: null, task: null, navIdx: 10_000_002 };
      act(() => { win.window.dispatchEvent({ type: 'popstate', state: bSnapshot }); });
      expect(sheetInBody(), '«вперёд» поднял шторку на снимке без файла (Z-1д, блокер)').toBeNull();
    } finally { root.unmount(); }
  });

  // Z-1д (обратный страж): промаркированный «НАЗАД» (индекс ЗАПЕРШИ позиции) по-прежнему
  // поднимает шторку (М-1) — проверка направления не должна гасить подъём на «назад».
  // Мутация: инвертировать проверку (dir !== 'back') — «назад» не поднимет, кейс краснеет.
  it('«назад» на промаркированный снимок без файла: шторка поднимается (М-1, Z-1д)', async () => {
    const win = globalThis as any;
    const aSnapshot = { screen: 'project', project, view: 'sidebar', file: null, task: null, navIdx: 10_000_003 };
    win.window.history.state = aSnapshot;
    const { root, container } = await mountAdult();
    try {
      openPanelViaCatalog(container, 'Терминал');
      const sel = clickByLabel((globalThis as any).document.body, 'Выбрать терминал');
      expect(sel, 'кнопки «Выбрать терминал» в шторке нет').not.toBeNull();
      act(() => { sel!(); });
      await act(async () => { vi.advanceTimersByTime(100); });
      expect(sheetInBody(), 'шторка не закрылась после выбора терминала').toBeNull();
      // Системный «назад» на запись A0 (без файла, индекс ПЕРЕД позицией A): шторка поднята
      const a0Snapshot = { screen: 'project', project, view: 'sidebar', file: null, task: null, navIdx: 10_000_002 };
      act(() => { win.window.dispatchEvent({ type: 'popstate', state: a0Snapshot }); });
      expect(sheetInBody(), '«назад» не поднял шторку (М-1, Z-1д)').not.toBeNull();
    } finally { root.unmount(); }
  });

  // Z-1 (R-М134 minor 2): не-навигационный выход из «файла, открытого из шторки»
  // («Открыть в ридере» — чип-ссылка контекста чата) снимает флаг возврата: иначе
  // следующий системный «назад» где-то ещё поднимает шторку из ниоткуда (класс В3).
  // Мутация: убрать setPanelSheetReturn(false) из handleOpenReader — флаг переживает
  // экран, «назад» открывает шторку, кейс краснеет
  it('выход в ридер из файла, открытого из шторки: системный «назад» шторку не поднимает (Z-1)', async () => {
    // Сидинг контекста: чип-ссылка в шапке чата — мобильный вход в handleOpenReader
    applyContextUpdated({
      type: 'context_updated', sessionId: 'chatK',
      entries: [{ type: 'url', id: 'https://ex.io/page', title: 'Ex.io' }],
    } as any);
    const { root, container } = await mountAdult();
    try {
      setPanelSheet('p1d', { panel: 'files', height: 'full', folder: null });
      const win = globalThis as any;
      const seedSnapshot = { screen: 'project', project, view: 'sidebar', file: null, task: null };
      win.window.history.state = seedSnapshot;
      const panelsBtn = findNodeByAttr(container as any, 'aria-label', 'Панели');
      expect(panelsBtn, 'кнопки «Панели» в шапке телефона нет').not.toBeNull();
      act(() => { (reactProps(panelsBtn!) as { onClick?: () => void }).onClick!(); });
      expect(sheetInBody(), 'шторки после «Панелей» нет').not.toBeNull();
      const openFile = clickByLabel(sheetInBody(), 'Открыть файл');
      expect(openFile, 'кнопки «Открыть файл» в панели «Файлы» шторки нет').not.toBeNull();
      act(() => { openFile!(); });
      expect(sheetInBody(), 'шторка не закрылась после тапа по файлу').toBeNull();
      // Чип-ссылка в шапке чата (пока файл открыт — чат в DOM под display:none):
      // тап ведёт в handleOpenReader — файл закрыт, ридер открыт
      const chip = findNodeByAttr(container as any, 'title', 'https://ex.io/page');
      expect(chip, 'чип-ссылки контекста чата нет').not.toBeNull();
      act(() => {
        (reactProps(chip!) as { onClick?: (ev: any) => void }).onClick!(
          { currentTarget: { getBoundingClientRect: () => ({ top: 0, left: 0, bottom: 0, right: 0, width: 0, height: 0 }) } } as any);
      });
      await act(async () => { vi.advanceTimersByTime(100); }); // embedCheck → /read
      // Ридер открыт: экран пушит запись '#/reader/{url}' (ReaderMobileScreen)
      expect(win.window.location.hash, 'ридер не открылся (в адресе нет /reader/)').toContain('/reader/');
      // Системный «назад» на снимок без файла: шторка НЕ появляется — флаг снят (Z-1)
      act(() => { win.window.dispatchEvent({ type: 'popstate', state: seedSnapshot }); });
      expect(sheetInBody(), '«назад» поднял шторку после выхода в ридер (Z-1)').toBeNull();
    } finally {
      // Стор модульный (на всё время жизни файла) — не щекотать контекст chatK соседним кейсам
      applyContextUpdated({ type: 'context_updated', sessionId: 'chatK', entries: [] } as any);
      root.unmount();
    }
  });

  // ═════ M2-S0 · единый допуск, шторка и события (пути 1–5, 9–14, c1/c3) ═════

  // Путь 4 + c1: каталог строится резолвером (K1) — строка без тела не
  // заканчивается заглушкой, а ключа без тела в каталоге нет вовсе.
  // M2-W3: notes (W1P) и video (W1V) подключены швами W1 — «Заметки» и «Эфир»
  // теперь в каталоге с телами.
  // Мутация «вернуть default-ветку switch со заглушкой» красит кейс.
  it('путь 4: в каталоге нет заглушки «Панель на компьютере» и ключей без тела', async () => {
    const { root, container } = await mountAdult();
    try {
      const panelsBtn = findNodeByAttr(container as any, 'aria-label', 'Панели');
      act(() => { (reactProps(panelsBtn!) as { onClick?: () => void }).onClick!(); });
      const all = findNodeByAttr((globalThis as any).document.body as any, 'aria-label', 'Все панели');
      act(() => { (reactProps(all!) as { onClick?: () => void }).onClick!(); });
      const sheet = sheetInBody();
      expect(sheet, 'шторки нет').not.toBeNull();
      const bodyText = textNodes((globalThis as any).document.body as never).join(' ');
      expect(bodyText.includes('Панель на компьютере'), 'заглушка вернулась в каталог').toBe(false);
      const sheetText = textNodes(sheet as never).join(' ');
      // Подключённые швы W1: notes в SUBSET-подсистемах — строка появилась
      // (пара K1↔K2 в живом рендере); video в SUBSET выключена — «Эфир» нет
      expect(sheetText.includes('Заметки'), 'шов W1P (notes) не в каталоге').toBe(true);
      expect(sheetText.includes('Эфир'), 'видео выключена — «Эфир» в каталоге').toBe(false);
      // Строки с телами на месте (K1↔K2 в живом рендере)
      expect(sheetText.includes('Файлы')).toBe(true);
      expect(sheetText.includes('Изменения')).toBe(true);
      expect(sheetText.includes('Задачи')).toBe(true);
    } finally { root.unmount(); }
  });

  // Путь 5 (K4): сохранённый ключ, которого нет в разрешённом наборе,
  // откатывается на первый разрешённый — шторка открывается на «Файлах»,
  // а не на пустом теле. Мутация «снять проверку набора в resolveSheetPanel»
  // красит кейс: шторка встаёт на несуществующую панель.
  // M2-W3: 'notes' теперь в наборе (шов W1P подключён) — чужой ключ 'chats'
  // (сегмент проекта, в набор панелей не входит).
  it('путь 5: недействительный сохранённый ключ откатывается на первый разрешённый', async () => {
    const { root, container } = await mountAdult();
    try {
      // 'chats' — сегмент проекта, в мобильном наборе панелей его нет
      setPanelSheet('p1d', { panel: 'chats', height: 'full', folder: null });
      const panelsBtn = findNodeByAttr(container as any, 'aria-label', 'Панели');
      act(() => { (reactProps(panelsBtn!) as { onClick?: () => void }).onClick!(); });
      expect(sheetInBody(), 'шторка не открылась').not.toBeNull();
      expect(findNodeByAttr((globalThis as any).document.body as any, 'data-testid', 'files-stub'),
        'откат на первый разрешённый («Файлы») не сработал').not.toBeNull();
      expect(textNodes((globalThis as any).document.body as never).join(' ').includes('Панель на компьютере')).toBe(false);
    } finally { root.unmount(); }
  });

  // Пути 9/10 (K6): внешний REVEAL на мобиле ведёт шторка; ОДИН слушатель —
  // два запроса подряд дают один слой; ContextSheet своих слёв не поднимает.
  // Мутация «оставить слушателю ContextSheet» красит кейс на data-context-sheet.
  it('пути 9/10: REVEAL открывает шторку; два подряд — один слой; ContextSheet уступил', async () => {
    const { root, container } = await mountAdult();
    try {
      revealPanel('files');
      expect(sheetInBody(), 'REVEAL "files" не открыл шторку на мобиле').not.toBeNull();
      expect(findNodeByAttr((globalThis as any).document.body as any, 'data-testid', 'files-stub'),
        'шторка встала не на «Файлы»').not.toBeNull();
      // Второй показ подряд — тот же слой, не второй
      revealPanel('tasks');
      expect(collectByAttr((globalThis as any).document.body as any, 'aria-label', 'Панели проекта').length,
        'два REVEAL подряд дали два слоя').toBe(1);
      // Ключ сессионной панели: свой чат — шторка на «Контексте»
      revealPanel('chatContext', 'chatK');
      expect(collectByAttr((globalThis as any).document.body as any, 'aria-label', 'Панели проекта').length).toBe(1);
      // K6: узкий хост ContextSheet не поднял свой слой поверх
      expect(findNodeByAttr((globalThis as any).document.body as any, 'data-context-sheet', ''),
        'ContextSheet поднял свой слой — два слушателя').toBeNull();
    } finally { root.unmount(); }
  });

  // c3 (scopeRace) на живом рендере: поздний запрос сессионной панели ЧУЖОГО
  // чата шторку не открывает — 0 чужих тел. Свой чат — открывает.
  // Мутация «снять сверку sessionId в ensureMobilePanel» красит первый кейс.
  it('scopeRace: REVEAL чужой сессии шторку не открывает, свой — открывает', async () => {
    const { root, container } = await mountAdult();
    try {
      revealPanel('chatContext', 'otherChat');
      expect(sheetInBody(), 'чужая сессионная панель открыла шторку').toBeNull();
      revealPanel('chatContext', 'chatK');
      expect(sheetInBody(), 'своя сессионная панель не открыла шторку').not.toBeNull();
    } finally { root.unmount(); }
  });

  // Путь 1 (Ч4 + K3): «Панели» шапки ЧАТА — рельса чата: «Контекст» на месте
  // «Команды». Кнопок «Панели» две (шапка проекта и шапка чата) — чат ниже в DOM.
  it('путь 1: «Панели» из чата — рельса чата: Контекст есть, Команды нет', async () => {
    const { root, container } = await mountAdult();
    try {
      const btns = collectByAttr(container as any, 'aria-label', 'Панели');
      expect(btns.length, 'кнопки «Панели» чата нет').toBeGreaterThanOrEqual(1);
      act(() => { (reactProps(btns[btns.length - 1]) as { onClick?: () => void }).onClick!(); });
      const sheet = sheetInBody();
      expect(sheet, 'шторка из чата не открылась').not.toBeNull();
      expect(findNodeByAttr(sheet, 'aria-label', 'Контекст'), 'рельса чата без «Контекста»').not.toBeNull();
      expect(findNodeByAttr(sheet, 'aria-label', 'Команда'), 'рельса чата с «Командой» — не чатная').toBeNull();
    } finally { root.unmount(); }
  });

  // J·доработка (вердикт eadb04f2, К2(а), major): «Все» карточки «Панели
  // проекта» в теле «Обзор проекта» зовёт openAllPanels — без fromChat она
  // сбрасывала чат-охват УЖЕ открытой из чата шторки (каталог терял группу
  // «Чат», рельса — «Контекст»; Ч4/K1: из чата — чатная рельса). Правка —
  // openPanelSheet({ all: true, fromChat: sheetFromChat }) (WorkspacePage:1685).
  // Мутация-проверка из вердикта: убрать «fromChat: sheetFromChat» — assert
  // на «Контекст» краснеет; вернуть — зелёный.
  it('J·доработка: «Все» из тела «Обзор проекта» не сбрасывает чат-охват шторки', async () => {
    const { root, container } = await mountAdult();
    try {
      // Путь 1: шторка открыта ИЗ ЧАТА — чатная рельса («Контекст» на месте)
      const btns = collectByAttr(container as any, 'aria-label', 'Панели');
      expect(btns.length, 'кнопки «Панели» чата нет').toBeGreaterThanOrEqual(1);
      act(() => { (reactProps(btns[btns.length - 1]) as { onClick?: () => void }).onClick!(); });
      const sheet = sheetInBody();
      expect(sheet, 'шторка из чата не открылась').not.toBeNull();
      expect(findNodeByAttr(sheet, 'aria-label', 'Контекст'), 'рельса чата без «Контекста»').not.toBeNull();
      // Рельса «Все панели» → каталог (чат-охват не меняется — на рельсе лишь onMode('all'))
      const all = findNodeByAttr((globalThis as any).document.body as any, 'aria-label', 'Все панели');
      expect(all, 'кнопки рельсы «Все панели» нет').not.toBeNull();
      act(() => { (reactProps(all!) as { onClick?: () => void }).onClick!(); });
      // Строка каталога «Обзор проекта» → тело панели в той же шторке
      const row = clickByLabel(sheetInBody(), 'Обзор проекта');
      expect(row, 'строки каталога «Обзор проекта» нет').not.toBeNull();
      act(() => { row!(); });
      // Кнопка «Все» карточки «Панели проекта» — в рамках карточки: у карточки
      // «Фичи» тоже есть «Все» (раньше в DOM — глобальный поиск взял бы не ту)
      const card = findCardByTitle(sheetInBody(), 'Панели проекта');
      expect(card, 'карточки «Панели проекта» в теле «Обзор проекта» нет').not.toBeNull();
      const more = clickByLabel(card, 'Все');
      expect(more, 'кнопки «Все» карточки «Панели проекта» нет').not.toBeNull();
      act(() => { more!(); });
      // Чат-охват остался: шторка снова в каталоге, но рельса — чатная
      expect(findNodeByAttr(sheetInBody(), 'aria-label', 'Контекст'),
        'кнопка «Все» сбросила чат-охват шторки: рельса потеряла «Контекст»').not.toBeNull();
    } finally { root.unmount(); }
  });

  // Н2 (хвост вердикта 1cf94d0d, фича b2655510): openPanel из тела «Обзор
  // проекта» сверяется с матрицей возможностей проекта — форма та же, что
  // сужает каталог (mobilePanels.projectEntries → allowedByMatrix). Матрица
  // проекта-предмета: serverContent=[Knowledge] — Dossiers/Docs вне группы.
  // Мутация: убрать сверку в openPanel-обработчике → assert на dossier-stub
  // краснеет (экран паспортов поднялся бы поверх шторки); проверено.
  it('Н2: openPanel из «Обзора проекта» не открывает панель, выключенную матрицей', async () => {
    const { root, container } = await mountAdult(360, 'sessions', { ...project, capabilities: childSubjectCapabilities() });
    try {
      // Шторка → каталог «Все панели» → тело «Обзор проекта» (пишет overviewNav)
      openPanelViaCatalog(container, 'Обзор проекта');
      const nav = overviewNavReg.nav;
      expect(nav, 'overviewNav не записан — тело «Обзора» не открылось').not.toBeNull();
      // Dossiers вне serverContent-группы предмета: гейт не пускает — шторка
      // остаётся на обзоре, экран паспортов не поднимается
      act(() => { nav.openPanel('dossiers'); });
      expect(getPanelSheet('p1d').panel, 'панель шторки сменилась на запрещённую').toBe('overview');
      expect(findNodeByAttr(container as any, 'data-testid', 'dossier-stub'),
        'openPanel открыл экран с выключенной матрицей возможностью').toBeNull();
      // Разрешённая (Files есть в предмете) — открывается как прежде
      act(() => { nav.openPanel('files'); });
      expect(getPanelSheet('p1d').panel).toBe('files');
      expect(findNodeByAttr((globalThis as any).document.body as any, 'data-testid', 'files-stub'),
        'разрешённая панель не открылась').not.toBeNull();
    } finally { root.unmount(); }
  });

  // Путь 3 («Все» в карточке «Панели проекта» обзора) удалён осознанно (E, таблица
  // 7.3 разреза, путь 4): карточка ушла вместе с секцией «Обзор». Вход в каталог
  // остался один — кнопка «Все панели» на рельсе шторки; его открывает и проверяет
  // кейс «путь 4» выше.

  // Путь 11: строка каталога «Гигиена» ведёт В ту же модалку, что и меню
  // «⋯ Ещё» (прежние модалки не меняются; K2 presentation: 'modal').
  // Мутация «страница модалки → тело шторки» красит кейс.
  it('путь 11: «Гигиена» из каталога открывает прежнюю модалку', async () => {
    slotDefs.value = [{
      name: 'hygiene',
      action: { isAvailable: () => true },
      render: (ctx: any) => {
        sheetStubs.reg.hygieneCtx = ctx;
        return createElement('div', { 'data-testid': 'hygiene-modal-stub' });
      },
    }];
    const { root, container } = await mountAdult();
    try {
      openPanelViaCatalog(container, 'Гигиена');
      const modal = findNodeByAttr(container as any, 'data-testid', 'hygiene-modal-stub');
      expect(modal, 'модалка «Гигиены» не открылась из каталога').not.toBeNull();
      // Тот же контекст слота, что у модалки меню «⋯»: проект, мобайл, onClose
      expect(sheetStubs.reg.hygieneCtx.projectId).toBe('p1d');
      expect(sheetStubs.reg.hygieneCtx.isMobile).toBe(true);
      expect(typeof sheetStubs.reg.hygieneCtx.onClose).toBe('function');
    } finally { root.unmount(); }
  });

  // Хвост 02b55948 (фича b2655510): строка «Настройки проекта» в каталоге
  // «Все панели» ВЗРОСЛОГО проекта — экран-вход (presentation 'screen'), а не
  // панелью шторки: тап закрывает шторку и открывает оверлей ProjectSettingsScreen
  // (тот же editProjectOpen-путь, что у пункта меню «⋯ Ещё»). Мутация «убрать
  // ветку projectSettings из onPanel хоста» красит кейс: строка уходит в обычный
  // путь панели — шторка не закрывается (setPanelSheet по ключу без тела),
  // экран не монтируется. Билет возврата НЕ ставится: закрытие экрана не
  // переоткрывает шторку (настройки — цель назначения, не середина панельного
  // потока) — последний assert кейса
  it('хвост 02b55948: строка «Настройки проекта» открывает экран настроек, закрытие шторку не возвращает', async () => {
    const { root, container } = await mountAdult();
    try {
      // Каталог открыт ВРУЧНУЮ: openPanelViaCatalog кликает строку сразу, а здесь
      // нужен узел строки ДО клика — для ассерта иконки (К2 хвоста e4d15d5b)
      const panelsBtn = findNodeByAttr(container as any, 'aria-label', 'Панели');
      expect(panelsBtn, 'кнопки «Панели» в шапке телефона нет').not.toBeNull();
      act(() => { (reactProps(panelsBtn!) as { onClick?: () => void }).onClick!(); });
      expect(sheetInBody(), 'шторки после «Панелей» нет').not.toBeNull();
      const all = findNodeByAttr((globalThis as any).document.body as any, 'aria-label', 'Все панели');
      expect(all, 'кнопки рельсы «Все панели» нет').not.toBeNull();
      act(() => { (reactProps(all!) as { onClick?: () => void }).onClick!(); });
      const row = rowNodeByLabel(sheetInBody(), 'Настройки проекта');
      expect(row, 'строки каталога «Настройки проекта» нет').not.toBeNull();
      // К2 (хвост e4d15d5b): иконка строки — шестерёнка Settings (iconFor,
      // MobilePanelSheet.tsx:55), а не фолбэк AppWindow: ветка пинится классом
      expect(hasClassDeep(row, 'lucide-settings'),
        'иконка строки — не шестерёнка Settings: ветка iconFor «projectSettings» сломана?').toBe(true);
      act(() => { (reactProps(row) as { onClick?: () => void }).onClick!(); });
      // Тап по строке каталога закрыл шторку и открыл оверлей настроек
      expect(sheetInBody(), 'шторка не закрылась после тапа по «Настройки проекта»').toBeNull();
      const stub = findNodeByAttr(container as any, 'data-testid', 'settings-screen-stub');
      expect(stub, 'экран «Настройки проекта» не открылся из каталога').not.toBeNull();
      // Экран получил проект и колбэки хоста (те же, что у оверлея editProjectOpen)
      expect(sheetStubs.reg.settings, 'стаб экрана не записал пропсы').not.toBeNull();
      expect(sheetStubs.reg.settings.project.id).toBe('p1d');
      expect(typeof sheetStubs.reg.settings.onProjectUpdated).toBe('function');
      expect(typeof sheetStubs.reg.settings.onDeleted).toBe('function');
      // К3 (хвост e4d15d5b): ветка хоста НЕ пишет ключ в стор — панель шторки
      // остаётся прежней (mountAdult сеет «dossiers»); мутация «ветка ещё и пишет
      // ключ» краснит этот assert
      expect(getPanelSheet('p1d').panel,
        'ветка «Настройки проекта» записала ключ в стор шторки').toBe('dossiers');
      // Закрытие экрана: на страницу проекта, БЕЗ возврата в шторку
      const close = clickByLabel(container, 'Закрыть настройки');
      expect(close, 'кнопки закрытия на экране настроек нет').not.toBeNull();
      act(() => { close!(); });
      expect(findNodeByAttr(container as any, 'data-testid', 'settings-screen-stub'),
        'экран настроек не закрылся по onClose').toBeNull();
      expect(sheetInBody(), 'закрытие настроек переоткрыло шторку — билет возврата не нужен').toBeNull();
    } finally { root.unmount(); }
  });

  // К1 (хвост e4d15d5b): REVEAL-путь знает псевдоключ «projectSettings» — внешний
  // показ закрывает шторку и открывает экран настроек (тот же выход, что у строки
  // каталога, ветка хоста onPanel). До правки ключ падал в setPanelSheet: шторка
  // открывалась на пустом теле (у псевдоключа нет тела реестра), а ключ залипал
  // в сторе. Мутация «убрать ветку projectSettings из ensureMobilePanel» красит
  // кейс: шторка не закрывается, экран не монтируется, ключ пишется в стор
  it('хвост e4d15d5b К1: REVEAL «projectSettings» закрывает шторку и открывает экран настроек', async () => {
    const { root, container } = await mountAdult();
    try {
      // Шторка открыта (панель «dossiers» — посев mountAdult): REVEAL обязан её
      // закрыть, а не заменить панелью с сырым ключом
      const panelsBtn = findNodeByAttr(container as any, 'aria-label', 'Панели');
      act(() => { (reactProps(panelsBtn!) as { onClick?: () => void }).onClick!(); });
      expect(sheetInBody(), 'шторка не открылась').not.toBeNull();
      revealPanel('projectSettings');
      expect(sheetInBody(), 'REVEAL «projectSettings» не закрыл шторку').toBeNull();
      const stub = findNodeByAttr(container as any, 'data-testid', 'settings-screen-stub');
      expect(stub, 'REVEAL «projectSettings» не открыл экран настроек').not.toBeNull();
      // Ключ не записан в стор: панель шторки остаётся прежней
      expect(getPanelSheet('p1d').panel, 'REVEAL записал ключ в стор шторки').toBe('dossiers');
    } finally { root.unmount(); }
  });

  // Путь 13: каталог получает по строке на разрешённую панель плагина (K1),
  // тап ведёт в тело шторки (PluginFrame — изолированная карточка). Вкладка
  // «Плагины» прежних входов не тронута (её ветка — child-сайдбар/десктоп;
  // дифф S0 её не меняет).
  it('путь 13: строка plugin:* в каталоге открывает карточку плагина', async () => {
    pluginsStub.plugins = [{
      id: 'acme/x', name: 'X', enabled: true,
      contributes: { panels: [{ id: 'main', title: 'Main' }] },
    }];
    const { root, container } = await mountAdult();
    try {
      // Строка панели плагина в каталоге: тап ведёт в тело шторки (PluginFrame)
      openPanelViaCatalog(container, 'Main');
      expect(findNodeByAttr((globalThis as any).document.body as any, 'data-testid', 'plugin-frame-stub'),
        'строка плагина не открыла карточку').not.toBeNull();
    } finally { root.unmount(); }
  });

  // Путь 14: git-события строки контекста (cc-open-changes-tab) на мобиле
  // открывают ШТОРКУ на «Изменениях» — тот же билет возврата (панель хранится
  // по области). Десктопный путь (вкладка сайдбара) не тронут.
  it('путь 14: cc-open-changes-tab открывает шторку на «Изменения»', async () => {
    const { root, container } = await mountAdult();
    try {
      act(() => {
        (globalThis as any).window.dispatchEvent(
          new CustomEvent('cc-open-changes-tab', { detail: { projectId: 'p1d' } }),
        );
      });
      const sheet = sheetInBody();
      expect(sheet, 'шторка на «Изменения» не открылась').not.toBeNull();
      // Заголовок общей шапки — имя панели «Изменения»
      const h2s = (sheet as any).querySelectorAll('h2') as any[];
      expect(textNodes(h2s[0]).join('')).toBe('Изменения');
      // Чужой проект событие не касается
      act(() => {
        (globalThis as any).window.dispatchEvent(
          new CustomEvent('cc-open-changes-tab', { detail: { projectId: 'other' } }),
        );
      });
      expect(sheetInBody(), 'шторка обязана остаться на месте').not.toBeNull();
    } finally { root.unmount(); }
  });

  // ═════ M2-W3д (блокер 1, вердикт 91157dee): тап по агенту без перехода ═════

  // Хост не передаёт onGoToTurn (у ChatPanel нет публичного API прокрутки к ходу).
  // До правки тап по агенту всё равно звал ctx.requestReturn(): шторка закрывалась,
  // флаг panelSheetReturn ставился. Следующий «назад» из чата (backFromChat) не
  // уходил назад, а переоткрывал «Агенты». Проба: тап → шторка закрыта → «назад»
  // из чата шторку НЕ переоткрывает.
  // Мутации: снять проверку перехода в open() mobileBodies/session.tsx
  // (requestReturn без onGoToTurn) — кейс краснеет на «назад переоткрыл Агентов»;
  // снять closeSheet из ветки без перехода — краснеет на «шторка не закрылась».
  it('M2-W3д: тап по агенту без перехода — висящий возврат не остаётся', async () => {
    sheetArtifacts.value = agentArts();
    const { root, container } = await mountAdult();
    try {
      // Шторка стартует на «Агентах» активного чата (сохранённая раскладка с sessionId)
      setPanelSheet('p1d', { panel: 'agents', sessionId: 'chatK', height: 'full', folder: null });
      // «Панели» из шапки ЧАТА (последняя кнопка): сессионные панели — в чатном наборе
      const btns = collectByAttr(container as any, 'aria-label', 'Панели');
      expect(btns.length, 'кнопки «Панели» чата нет').toBeGreaterThanOrEqual(1);
      act(() => { (reactProps(btns[btns.length - 1]) as { onClick?: () => void }).onClick!(); });
      expect(sheetInBody(), 'шторка не открылась').not.toBeNull();
      const agentRow = findNodeByAttr(sheetInBody(), 'data-agent-row', 'ag-1');
      expect(agentRow, 'строки агента в панели «Агенты» нет').not.toBeNull();
      // Тап: шторка закрыта, пользователь остаётся в чате
      await clickProps(agentRow);
      expect(sheetInBody(), 'шторка не закрылась после тапа по агенту').toBeNull();
      // «Назад» из чата — в список чатов: протухший флаг не переоткрывает «Агенты»
      const back = chatBackButton(container);
      expect(back, 'кнопки «Назад к списку» чата нет').not.toBeNull();
      act(() => { (reactProps(back!) as { onClick?: () => void }).onClick!(); });
      expect(sheetInBody(), '«назад» переоткрыл «Агенты» — висящий panelSheetReturn (M2-W3д, пункт 1)').toBeNull();
    } finally { root.unmount(); }
  });

  // Протухший флаг не должен перехватывать и возвраты ИЗ ФАЙЛА И ИЗ ЗАДАЧИ
  // (backFromFile / backFromTask вердикта). Файл открывается снимком истории,
  // задача — строкой TasksPanel: пути, где requestReturn не зовётся (перехода из
  // шторки не было — возвращать шторку нек чему). Проба: тап по агенту → файл →
  // «К списку файлов» — без переоткрытия; секция «Задачи» → строка задачи →
  // «назад» — без переоткрытия.
  // Мутация: та же, что в предыдущем кейсе (open() без проверки перехода) —
  // кейс краснеет на «возврат из файла перехвачен».
  it('M2-W3д: тап по агенту — возврат из файла и задачи не перехвачен', async () => {
    sheetArtifacts.value = agentArts();
    const { root, container } = await mountAdult();
    try {
      setPanelSheet('p1d', { panel: 'agents', sessionId: 'chatK', height: 'full', folder: null });
      const btns = collectByAttr(container as any, 'aria-label', 'Панели');
      act(() => { (reactProps(btns[btns.length - 1]) as { onClick?: () => void }).onClick!(); });
      const agentRow = findNodeByAttr(sheetInBody(), 'data-agent-row', 'ag-1');
      expect(agentRow, 'строки агента в панели «Агенты» нет').not.toBeNull();
      await clickProps(agentRow);
      expect(sheetInBody(), 'шторка не закрылась после тапа по агенту').toBeNull();
      // Файл через системную историю: снимок с файлом — путь без requestReturn
      const win = globalThis as any;
      act(() => {
        win.window.dispatchEvent({
          type: 'popstate',
          state: { screen: 'project', project, view: 'chat', file: 'big.txt', task: null },
        });
      });
      const toList = findNodeByAttr(container as any, 'aria-label', 'К списку файлов');
      expect(toList, 'экран файла не открылся (popstate с файлом)').not.toBeNull();
      await clickProps(toList);
      expect(sheetInBody(), 'возврат из файла перехвачен — протухший panelSheetReturn (backFromFile)').toBeNull();
      // Задача: секция «Задачи» (leftTab='tasks') → строка TasksPanel → карточка → «назад»
      const tasksSeg = clickByLabel(container, 'Задачи');
      expect(tasksSeg, 'сегмента «Задачи» в шапке нет').not.toBeNull();
      act(() => { tasksSeg!(); });
      await act(async () => { vi.advanceTimersByTime(100); }); // TasksPanel: загрузка списка
      const taskRow = clickByLabel(container, 'Задача из досье');
      expect(taskRow, 'строки задачи в списке нет').not.toBeNull();
      act(() => { taskRow!(); });
      await act(async () => { vi.advanceTimersByTime(100); });
      const taskBack = findNodeByAttr(container as any, 'aria-label', 'Назад к списку');
      expect(taskBack, 'карточки задачи с кнопкой «назад» нет').not.toBeNull();
      act(() => { (reactProps(taskBack!) as { onClick?: () => void }).onClick!(); });
      expect(sheetInBody(), 'возврат из задачи перехвачен — протухший panelSheetReturn (backFromTask)').toBeNull();
    } finally { root.unmount(); }
  });
});
