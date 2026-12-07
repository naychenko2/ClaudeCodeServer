// П1д (доработка R-П1 major 1, задача d5e344a8): уходы из мобильной шторки панелей
// закрывают шторку и ставят возврат. Ревью зафиксировало дефект: чат задачи, «Открыть
// задачу», терминал и сервис из шторки открывали чат-вью ПОД шторкой (MobileSheet —
// портал position:fixed с zIndex: Z.modal) — тап выглядел неотвеченным. Сторож —
// живой рендер WorkspacePage (тот же приём, что child-тест):
// 1) dossiers.onOpenChat — чат задачи: шторка закрыта, чат открыт (адрес с chatId),
//    «назад» чата возвращает шторку на ту же панель;
// 2) dossiers.onOpenTask — задача: шторка закрыта, карточка открыта, «Закрыть»
//    карточки возвращает шторку;
// 3) terminal.onSelect / preview.onSelect — выбор терминала/сервиса: шторка закрыта,
//    центр в чат-вью, «назад» чата возвращает шторку на ту же панель;
// 4) minor вердикта: «Обзор» не показывает строки панелей выключенных подсистем
//    (тот же предикат состава, что у каталога шторки — workspaceKeysFor).
// Мутации, красящие кейсы: убрать setPanelSheetOpen(false) из любого из трёх путей —
// шторка остаётся поверх, кейс краснеет; снять блок возврата из backFromChat или
// backFromTask — после «назад» шторка не возвращается. Хвост вердикта про строку
// коммита П1 (79e1db964) кодом не исправляется: коммит не HEAD, история не переписывается.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act, createElement } from 'react';
import type { Project, Session, Task } from '../../types';
import { setAllSubsystems, SUBSYSTEMS } from '../../lib/subsystems';
import { mount, installFakeDom, uninstallFakeDom, findNodeByAttr, reactProps, textNodes } from '../../components/chat/__tests__/fakeDom';
import { __test as sessionsListTest } from '../../lib/sessionsList';
import { setPanelSheet } from '../../lib/panelSheetState';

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
  reg: { dossier: null as any, terminal: null as any, preview: null as any },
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
    // проводка обработчиков, а не тело экрана)
    DossierMobileScreen: (p: any) => {
      sheetStubs.reg.dossier = p;
      return React.createElement('div', { 'data-testid': 'dossier-stub' }, [
        React.createElement('button', { key: 'c', onClick: () => p.onOpenChat('chatDossier') }, 'Открыть чат'),
        React.createElement('button', { key: 't', onClick: () => p.onOpenTask('taskD') }, 'Открыть задачу'),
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
// П7: тело панели «Сервисы» — мобильный список ServicesMobileList (экспорт модуля
// PreviewView); записывающий стаб с той же кнопкой, что и стаб панели: тестируется
// проводка onOpen, а не тело списка (оно — в ServicesMobile.test.tsx)
vi.mock('../../components/preview/PreviewView', async () => {
  const React = await import('react');
  return {
    __esModule: true,
    PreviewView: () => null,
    ServicesMobileList: (p: any) => React.createElement('div', { 'data-testid': 'services-stub' }, [
      React.createElement('button', { key: 's', onClick: () => p.onOpen('svc1') }, 'Выбрать сервис'),
    ]),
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
// в node относительный URL /hubs/terminal не резолвится и маунт страницы падает
vi.mock('../../lib/terminalSignalr', () => {
  const p = () => Promise.resolve(null);
  return {
    resetTerminalConnection: p,
    createTerminal: p,
    connectTerminal: p,
    listTerminals: () => Promise.resolve([]),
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
      if (prop === 'knowledge') return ns({ getStatus: () => Promise.resolve({ datasetId: null, documents: [], total: 0 }) });
      if (prop === 'skills') return ns({ list: () => Promise.resolve(null) });
      if (prop === 'watchdogs') return ns({ snapshot: () => Promise.resolve({ sessions: [], projects: [] }) });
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
vi.mock('../../hooks/useProjectServices', () => ({
  __esModule: true,
  useProjectServices: () => ({
    services: [], activePreviewId: null, setActivePreviewId: () => {},
    activate: () => {}, refresh: () => Promise.resolve(), start: () => Promise.resolve(null), stop: () => Promise.resolve(),
  }),
}));
// Реестр слотов: без реального модуля «Архитектура» (не предмет теста)
vi.mock('../../lib/subsystems/registry', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../lib/subsystems/registry')>();
  return {
    ...orig,
    useSlot: () => [],
    useSlotItem: () => null,
  };
});
// DesktopWorkspace — заглушка (тест живёт на 360, десктопная ветка не монтируется;
// мок ускоряет граф импортов страницы)
vi.mock('../workspace/DesktopWorkspace', () => ({
  __esModule: true,
  DesktopWorkspace: () => null,
  pageYieldsCenterToFile: () => false,
}));

import { WorkspacePage } from '../WorkspacePage';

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
// и строка «Изменения» Обзора (git) показываются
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

async function mountAdult(width = 360, leftTab: 'sessions' | 'tasks' = 'sessions') {
  const win = (globalThis as any);
  win.window.innerWidth = width;
  win.window.innerHeight = 800;
  // Активный чат с самого начала: backFromChat достижим («Назад к списку» шапки чата).
  // leftTab='tasks' — карточка задачи в центре (tasksMode) для пути dossiers.onOpenTask
  store.set('ws:p1d', JSON.stringify({ activeSession: chatK, openFile: null, leftTab }));
  // Шторка стартует на «Истории решений» (модульный panelSheetState, дефолт — files)
  setPanelSheet('p1d', { panel: 'dossiers', height: 'full', folder: null });
  const props = {
    project, onGoToProjects: () => {}, onSwitchHub: () => {}, auth, onLogout: () => {},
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

// Путь «Панели → Все панели → <строка>»: кнопка шторки → рельса → каталог → панель
function openPanelViaCatalog(container: any, panelTitle: string): void {
  const panelsBtn = findNodeByAttr(container as any, 'aria-label', 'Панели');
  expect(panelsBtn, 'кнопки «Панели» в шапке телефона нет').not.toBeNull();
  act(() => { (reactProps(panelsBtn!) as { onClick?: () => void }).onClick!(); });
  expect(sheetInBody(), 'шторки после «Панелей» нет').not.toBeNull();
  const all = findNodeByAttr((globalThis as any).document.body as any, 'aria-label', 'Все панели');
  expect(all, 'кнопки рельсы «Все панели» нет').not.toBeNull();
  act(() => { (reactProps(all!) as { onClick?: () => void }).onClick!(); });
  const row = clickByLabel((globalThis as any).document.body, panelTitle);
  expect(row, `строки каталога «${panelTitle}» нет`).not.toBeNull();
  act(() => { row!(); });
}

// «Назад» чата на мобиле — IconButton «Назад к списку» шапки чата (ChatHeaderBar)
function chatBackButton(scope: any): any {
  return findNodeByAttr(scope, 'title', 'Назад к списку');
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
    mockSessions.length = 0; mockSessions.push(chatK, chatDossier);
    mockTasks.length = 0; mockTasks.push(taskD);
    sessionsListTest.reset();
    sheetStubs.reg.dossier = null;
    setAllSubsystems(SUBSET);
  });
  afterEach(() => { vi.useRealTimers(); uninstallFakeDom(); vi.restoreAllMocks(); });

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

  // Критерий c2, путь 3а: terminal.onSelect
  it('терминал из шторки: шторка закрыта, центр в чат-вью, «назад» возвращает шторку', async () => {
    const { root, container } = await mountAdult();
    try {
      openPanelViaCatalog(container, 'Терминал');
      const sel = clickByLabel((globalThis as any).document.body, 'Выбрать терминал');
      expect(sel, 'кнопки «Выбрать терминал» нет').not.toBeNull();
      act(() => { sel!(); });
      await act(async () => { vi.advanceTimersByTime(100); });
      expect(sheetInBody(), 'шторка осталась поверх чата после выбора терминала').toBeNull();
      // Центр — чат-вью (activeSession восстановлен): back-кнопка чата на месте
      expect(chatBackButton(container), 'центра чата после выбора терминала нет').not.toBeNull();
      const back = chatBackButton(container);
      act(() => { (reactProps(back!) as { onClick?: () => void }).onClick!(); });
      expect(sheetInBody(), 'шторка не вернулась по «назад»').not.toBeNull();
      const bodyText = textNodes((globalThis as any).document.body as never).join(' ');
      expect(bodyText.includes('Выбрать терминал'), 'после возврата шторка не на панели «Терминал»').toBe(true);
    } finally { root.unmount(); }
  });

  // Критерий c2, путь 3б: preview.onSelect — та же проводка, панель «Сервисы»
  it('сервис из шторки: шторка закрыта, центр в чат-вью, «назад» возвращает шторку', async () => {
    const { root, container } = await mountAdult();
    try {
      openPanelViaCatalog(container, 'Сервисы');
      const sel = clickByLabel((globalThis as any).document.body, 'Выбрать сервис');
      expect(sel, 'кнопки «Выбрать сервис» нет').not.toBeNull();
      act(() => { sel!(); });
      await act(async () => { vi.advanceTimersByTime(100); });
      expect(sheetInBody(), 'шторка осталась поверх чата после выбора сервиса').toBeNull();
      expect(chatBackButton(container), 'центра чата после выбора сервиса нет').not.toBeNull();
      const back = chatBackButton(container);
      act(() => { (reactProps(back!) as { onClick?: () => void }).onClick!(); });
      expect(sheetInBody(), 'шторка не вернулась по «назад»').not.toBeNull();
      const bodyText = textNodes((globalThis as any).document.body as never).join(' ');
      expect(bodyText.includes('Выбрать сервис'), 'после возврата шторка не на панели «Сервисы»').toBe(true);
    } finally { root.unmount(); }
  });

  // Minor вердикта: «Обзор» не показывает панели выключенных подсистем — тот же
  // предикат состава, что у каталога шторки. Мутация «снять фильтр» красит кейс
  it('Обзор скрывает строки панелей выключенных подсистем (minor: тот же предикат, что каталог)', async () => {
    // git и dossiers выключены: строки «Изменения» и «История решений» пропадают,
    // «Файлы» и «Документы» остаются (без пары в PANEL_SUBSYSTEM — вне гейта)
    setAllSubsystems([SUBSYSTEMS.tasks, SUBSYSTEMS.projectServices, SUBSYSTEMS.knowledge, SUBSYSTEMS.notes]);
    const { root, container } = await mountAdult();
    try {
      const text = textNodes(container as never).join(' ');
      expect(text.includes('Панели проекта'), 'карточки «Панели проекта» нет').toBe(true);
      expect(text.includes('История решений'), '«История решений» показана при выключенной подсистеме').toBe(false);
      expect(text.includes('Изменения'), '«Изменения» показана при выключенном git').toBe(false);
      expect(text.includes('Файлы'), '«Файлы» пропали — они вне гейта подсистем').toBe(true);
      expect(text.includes('Документы'), '«Документы» пропали — они вне гейта подсистем').toBe(true);
    } finally { root.unmount(); }
  });
});
