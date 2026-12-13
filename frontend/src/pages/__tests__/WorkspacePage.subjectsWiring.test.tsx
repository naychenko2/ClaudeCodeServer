// M2-B3д-5 · блокер 2: ответ replace реестра тем не откатывает другие поля проекта.
//
// Дефект на 255ced268: обе проводки ответа — WorkspacePage (сегмент «Чаты») и
// ChatPanel (шапка) — звали handleProjectUpdated({ ...project, subjectRegistry: fresh })
// с `project` рендера момента клика. Между кликом и ответом PUT DTO мог быть
// заменён без действия пользователя (догоняющая иконка, push personas_changed/
// default): ответ звал старое замыкание → откат имени/иконки/персоны в UI и в
// снапшот localStorage. Контракт после правки: владелец получает ТОЛЬКО реестр
// (onSubjectsChanged(pid, fresh)) и сливает его с текущим состоянием; полный DTO
// (onProjectUpdated) в путь тем не приходит вовсе.
//
// Пробы: создание темы из сегмента (кейс B) и из шапки открытого чата (кейс A)
// с отложенным ответом; между кликом и ответом владелец заменяет DTO (новое имя
// — «догоняющая» правка); после развязки:
//   • onProjectUpdated НЕ зван (устаревший DTO не размазан),
//   • onSubjectsChanged(pid, fresh) — ровно один раз,
//   • состояние владельца после слияния: имя свежее, реестр — серверный.
// На 255ced268 обе пробы красны (onSubjectsChanged не зван; DTO с откатом имени
// пришёл бы во владельца). Мутация «вернуть spread устаревшего project» в любой
// из двух проводок красит соответствующий кейс.
//
// Окружение — node + fakeDom и харнесс монтирования взрослого WorkspacePage —
// тот же, что WorkspacePage.sheetNav.test.tsx; действия — через reactProps
// (как ChatHeaderBar.mobileActions.test.tsx).

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act, createElement, useState, useCallback, useRef } from 'react';
import type { AuthState, Project, ProjectSubject, Session } from '../../types';
import { setAllSubsystems, SUBSYSTEMS } from '../../lib/subsystems';
import { setOnline } from '../../lib/offline';
import { __test as sessionsListTest } from '../../lib/sessionsList';
import { __test as chatReturnTest } from '../../lib/chatReturn';
// Шов сброса очереди живёт в lib/chatSubjects только после фикса: красная проба
// базы 255ced268 обязана умирать на поведении, а не на отсутствующем экспорте
import * as chatSubjectsMod from '../../lib/chatSubjects';
const chatSubjectsTest = (chatSubjectsMod as unknown as { __test?: { resetSubjectQueue(): void } }).__test;
import { mount, installFakeDom, uninstallFakeDom, findNodeByAttr, reactProps, textNodes } from '../../components/chat/__tests__/fakeDom';

// ── localStorage / sessionStorage: их читают модули при импорте ──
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

// Журнал владельца: кого позвал ответ replace. subjects — новый контракт
// (pid, fresh-реестр), dtos — прежний путь полного DTO (на 255ced268 звался)
const log = vi.hoisted(() => ({
  subjects: [] as [string, ProjectSubject[]][],
  dtos: [] as Project[],
}));
// Управляемые исходы реестра и записываемый rig (snapshot/refresh)
const subjFx = vi.hoisted(() => ({
  replace: null as null | ((...a: unknown[]) => unknown),
  moveSession: null as null | ((...a: unknown[]) => unknown),
  list: null as null | (() => unknown),
}));
const rigRef = vi.hoisted(() => ({
  current: null as null | { refresh: (p: Project) => void; snapshot: () => Project | null },
}));
const mockSessions = vi.hoisted(() => [] as unknown[]);

// ── Сеть: page-level спичка (как sheetNav) + controllable subjects ──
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
  const subjectsNs = (): any => new Proxy({}, {
    get: (_t, prop) => {
      if (prop === 'then' || prop === Symbol.toPrimitive || prop === Symbol.iterator) return undefined;
      const fx = (subjFx as Record<string, null | ((...a: unknown[]) => unknown)>)[prop as string];
      return (...args: unknown[]) => Promise.resolve(fx ? fx(...args) : null);
    },
  });
  const api: any = new Proxy({}, {
    get: (_t, prop) => {
      if (prop === 'sessions') return ns({ list: () => Promise.resolve(mockSessions) });
      if (prop === 'tasks') return ns({
        listAll: () => Promise.resolve([]),
        boardColumns: () => Promise.resolve(null),
        featuresIndex: () => Promise.resolve({ features: [], chats: {} }),
        getFeature: () => Promise.resolve(null),
      });
      if (prop === 'projects') return ns({
        list: () => Promise.resolve([]),
        backgroundTileUrl: () => '',
        subjects: subjectsNs(),
      });
      if (prop === 'personas') return ns({ list: () => Promise.resolve([]) });
      if (prop === 'notes') return ns({ list: () => Promise.resolve([]), folders: () => Promise.resolve([]) });
      if (prop === 'knowledge') return ns({ getStatus: () => Promise.resolve({ datasetId: null, documents: [], total: 0 }) });
      if (prop === 'skills') return ns({ list: () => Promise.resolve(null) });
      if (prop === 'watchdogs') return ns({ snapshot: () => Promise.resolve({ sessions: [], projects: [] }) });
      return deep(null);
    },
  });
  return { api, setGitSessionContext: () => {} };
});
vi.mock('../../lib/signalr', () => {
  const sub = () => () => {};
  const act2 = () => Promise.resolve();
  return {
    __esModule: true,
    onMessage: sub, onReconnected: sub, onFilesChanged: sub, onPreviewMessage: sub,
    onLocalModelMessage: sub, onGitStatusChanged: sub, onAgentHubMessage: sub,
    joinProject: act2, leaveProject: act2, joinSession: act2, leaveSession: act2,
    joinUser: act2, leaveUser: act2, sendMessage: act2, respondPermission: act2,
    interruptSession: act2, compactSession: act2, answerQuestion: act2, respondPlan: act2,
    respondTeamPlan: act2, respondTeamEscalation: act2, setMode: act2, resetConnection: act2,
    joinPreviewLog: act2, leavePreviewLog: act2,
  };
});
vi.mock('../../lib/terminalSignalr', () => {
  const p = () => Promise.resolve(null);
  return {
    resetTerminalConnection: p, createTerminal: p, connectTerminal: p,
    listTerminals: () => Promise.resolve([]), stopTerminal: p, renameTerminal: p,
    sendTerminalInput: p, resizeTerminal: p, onTerminalMessage: () => () => {},
  };
});
vi.mock('../../lib/git', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../lib/git')>(),
  useGitState: () => ({ status: null, unpushed: [], changedBy: new Map() }),
  ensureGit: () => Promise.resolve(),
  loadUnpushedLog: () => Promise.resolve([]),
  setActiveSessionForChangedBy: () => {},
}));
vi.mock('../../hooks/useExternalPreviewLinks', () => ({
  __esModule: true, useExternalPreviewLinksState: () => ({ enabled: false, links: [] }),
  ensureExternalPreviewLinks: () => {},
}));
vi.mock('../../hooks/useProjectServices', () => ({
  __esModule: true,
  useProjectServices: () => ({
    services: [], activePreviewId: null, setActivePreviewId: () => {},
    activate: () => Promise.resolve(), refresh: () => Promise.resolve(),
    start: () => Promise.resolve(null), stop: () => Promise.resolve(),
    loading: false, error: null,
  }),
}));
vi.mock('../../lib/subsystems/registry', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../lib/subsystems/registry')>(),
  useSlot: () => [], useSlotItem: () => null,
}));
vi.mock('../../features/plugins', async () => {
  const React = await import('react');
  const { Plug } = await import('lucide-react');
  return {
    __esModule: true,
    PluginFrame: () => React.createElement('div', { 'data-testid': 'plugin-frame-stub' }),
    PluginPanelsSwitcher: () => React.createElement('div', { 'data-testid': 'plug-switcher-stub' }),
    useHasInstalledPlugins: () => false,
    useInstalledPlugins: () => ({ plugins: [] }),
    panelDisplayName: (_pl: any, panel: any) => panel?.title ?? 'plugin',
    pluginDisplayName: () => 'plugin',
    pluginIconFor: () => Plug,
    humanizeId: (s: string) => s,
    PluginsProjectSection: () => null,
    ConsentDialog: () => null,
    isNetPermission: () => false, netHostOf: () => '', secretNameOf: () => '',
    permissionLabel: () => '', NET_PERMISSION_WARNING: '',
  };
});
// Тела панелей шторки и тяжёлые тела — заглушки (как sheetNav: важен путь тем,
// а не панели). DesktopWorkspace на 360 не монтируется, но мок ускоряет граф
vi.mock('../workspace/DossierHistoryPanel', () => ({
  __esModule: true, DossierHistoryPanel: () => null, DossierMobileScreen: () => null,
}));
vi.mock('../workspace/DocsPanel', () => ({
  __esModule: true, DocsPanel: () => null, DocsMobileList: () => null, DocMobileScreen: () => null,
}));
vi.mock('../workspace/panels', () => ({
  __esModule: true, TerminalPanelContent: () => null, PreviewPanelContent: () => null,
}));
vi.mock('../../components/preview/PreviewView', () => ({
  __esModule: true, PreviewView: () => null, ServicesMobileList: () => null,
}));
vi.mock('../../components/FileExplorer', () => ({
  __esModule: true, FileExplorer: () => null, getExplorerCreateInDir: () => '',
}));
vi.mock('../../components/terminal/TerminalView', () => ({
  __esModule: true, TerminalView: () => null,
}));
vi.mock('../workspace/DesktopWorkspace', () => ({
  __esModule: true, DesktopWorkspace: () => null, pageYieldsCenterToFile: () => false,
}));
// Зависимости шапки/чата (как ChatHeaderBar.mobileActions)
vi.mock('../../features/localModel/useLocalModelLive', () => ({ useLocalModelLive: () => null }));
vi.mock('../../lib/accountUsage', () => ({ useAccountUsage: () => null, accountSnapshotsFor: () => [] }));
vi.mock('../../features/home/useHomeSummary', () => ({ useHomeSummary: () => ({ data: null, failed: false }) }));
vi.mock('../../features/projects/useAllProjects', () => ({ useAllProjects: () => [], onProjectIconBackfilled: () => () => {} }));
vi.mock('../../lib/projectActivity', () => ({
  STATUS_COLOR: {}, STATUS_PULSE: {}, foldChatActivity: () => undefined,
  useChatActivity: () => new Map(), useRootChatActivity: () => new Map(),
}));
vi.mock('../../lib/toast', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../lib/toast')>(),
  showToast: vi.fn(),
}));
// Связь: в node-среде при монтировании страницу роняет в offline реальный стор
// (фон-запросы, которых в моках нет), а действия тем — online-only гейты.
// Hook-паттерн сегментных тестов: online всегда
vi.mock('../../hooks/useOnline', () => ({ useOnline: () => true }));

import { WorkspacePage } from '../WorkspacePage';

// ── Данные ──
const PID = 'p-wp-subj';
const projectA = {
  id: PID, name: 'Старое имя', rootPath: '/projects/an/wp-subj',
  createdAt: '', updatedAt: '',
} as Project;
// Тот же id, ДРУГОЙ DTO — «догоняющая» замена между кликом и ответом
// (догоняющая иконка / push personas_changed/default в App)
const projectB = { ...projectA, name: 'Новое имя' } as Project;
const chatK: Session = {
  id: 'chatK', name: 'Обычный чат', projectId: PID, mode: 'default', status: 'active',
  messageCount: 0, model: 'sonnet', origin: 'manual', createdAt: '', updatedAt: '',
} as Session;
const auth = { serverUrl: 'http://x', token: 't', username: 'an', displayName: 'Ан' } as AuthState;
const SUBSET = [SUBSYSTEMS.tasks, SUBSYSTEMS.git, SUBSYSTEMS.dossiers, SUBSYSTEMS.projectServices, SUBSYSTEMS.knowledge, SUBSYSTEMS.notes];

// Владелец-риг: состояние проекта (как App), журнал вызовов. Слияние реестра —
// функциональное (тот же приём, что в App.handleSubjectsChanged): старый путь
// onProjectUpdated ЗАМЕНЯЕТ DTO — ровно как App.handleOpenProjectUpdated на
// 255ced268, и откат имени в снапшот виден в snapshot()
function Rig(props: { initial: Project }) {
  const [project, setProject] = useState(props.initial);
  const latest = useRef(props.initial);
  latest.current = project;
  rigRef.current = {
    refresh: (p: Project) => setProject(p),
    snapshot: () => latest.current,
  };
  const onSubjectsChanged = useCallback((pid: string, fresh: ProjectSubject[]) => {
    log.subjects.push([pid, fresh]);
    setProject(prev => (prev && prev.id === pid ? { ...prev, subjectRegistry: fresh } : prev));
  }, []);
  const onProjectUpdated = useCallback((dto: Project) => {
    log.dtos.push(dto);
    setProject(dto);
  }, []);
  return createElement(WorkspacePage, {
    project, onProjectUpdated, onSubjectsChanged,
    onGoToProjects: () => {}, onSwitchHub: () => {}, auth, onLogout: () => {},
    onOpenSubjectProject: () => {}, childSurface: undefined,
  });
}

async function mountRig(wsState: Record<string, unknown>, project: Project) {
  store.set(`ws:${project.id}`, JSON.stringify(wsState));
  const { root, container } = mount(createElement(Rig, { initial: project }));
  await act(async () => { vi.advanceTimersByTime(300); });
  return { root, container };
}

async function flush(ticks = 24) {
  await act(async () => { for (let i = 0; i < ticks; i++) await Promise.resolve(); });
}

// ── Обход и клики (fakeDom): как mobileActions ──
function walkAll(root: unknown, pred: (n: any) => boolean, out: any[] = []): any[] {
  const n = root as any;
  if (n && n.nodeType === 1 && pred(n)) out.push(n);
  for (const c of n?.childNodes ?? []) walkAll(c, pred, out);
  return out;
}
const buttonsUnder = (root: unknown) => walkAll(root, n => n.nodeName === 'BUTTON');
const buttonWithText = (root: unknown, label: string) =>
  buttonsUnder(root).find(b => textNodes(b).join('').includes(label));
function clickNode(n: any, e: unknown = {}): void {
  expect(n, 'узла нет — проверка несерьёзна').toBeTruthy();
  const p = reactProps(n) as Record<string, unknown> | null;
  expect(p?.onClick, 'обработчик нажатия на месте').toBeTypeOf('function');
  act(() => { (p!.onClick as (ev: unknown) => void)(e); });
}
const bodyEl = () => (globalThis as any).document.body as any;

// Кнопка по подписи: текстовый узел → ближайший предок с onClick (приём sheetNav)
function clickByLabel(scope: any, label: string): (() => void) | null {
  let hit: (() => void) | null = null;
  const walk = (n: any): void => {
    if (hit) return;
    if (n.nodeType === 3 && (n.nodeValue ?? '').trim() === label) {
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
  walk(scope);
  return hit;
}

// Выбор темы в шитe: ввод имени (reactProps.onChange — приём mobileActions) → «Создать»
async function createSubjectInPicker(name: string) {
  const input = walkAll(bodyEl(), n => n.nodeName === 'INPUT')[0];
  expect(input, 'поле новой темы в выборе').toBeTruthy();
  act(() => {
    (reactProps(input) as Record<string, (e: { target: { value: string } }) => void>)
      .onChange({ target: { value: name } });
  });
  const btn = buttonWithText(bodyEl(), 'Создать');
  expect(btn, 'кнопка «Создать» в выборе').toBeTruthy();
  clickNode(btn, { stopPropagation: () => {} });
  await flush();
}

// Отложенный replace: исход приходит по команде теста (медленная сеть)
function deferredReplaces() {
  const gates: { edits: { id?: string; name?: string }[]; resolve: (v: ProjectSubject[]) => void }[] = [];
  subjFx.replace = ((_pid: string, edits: { id?: string; name?: string }[]) =>
    new Promise<ProjectSubject[]>(resolve => { gates.push({ edits, resolve }); })) as never;
  return gates;
}

beforeEach(() => {
  vi.useFakeTimers();
  installFakeDom();
  const win = globalThis as any;
  win.window.innerWidth = 360;
  win.window.innerHeight = 740;
  win.window.location = { hash: '', href: 'http://x/', origin: 'http://x', protocol: 'http:', host: 'x', pathname: '/', search: '' };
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
  // Действия тем — online-only гейты: связь включена
  setOnline(true);
  store.clear(); sstore.clear();
  log.subjects.length = 0;
  log.dtos.length = 0;
  subjFx.replace = null;
  subjFx.moveSession = null;
  subjFx.list = null;
  rigRef.current = null;
  mockSessions.length = 0;
  mockSessions.push(chatK);
  sessionsListTest.reset();
  chatReturnTest.clearAll();
  // Очередь реестра — модульное состояние: ответ кейса не становится базой кейсу
  chatSubjectsTest?.resetSubjectQueue();
  setAllSubsystems(SUBSET);
});

afterEach(() => { vi.useRealTimers(); uninstallFakeDom(); vi.restoreAllMocks(); });

const freshReg: ProjectSubject[] = [{ id: 'srv-1', name: 'Работа', order: 0, createdBy: 'human' } as ProjectSubject];

describe('M2-B3д-5 · блокер 2: ответ replace не размазывает устаревший DTO проекта', () => {
  it('кейс A (шапка открытого чата): имя, заменённое между кликом и ответом, не откатывается', async () => {
    const gates = deferredReplaces();
    subjFx.moveSession = ((_pid: string, _sid: string, body: { subjectId: string | null }) =>
      ({ ...chatK, subjectId: body.subjectId, subjectSource: 'human' })) as never;
    subjFx.list = () => [];
    const { root, container } = await mountRig(
      { activeSession: chatK, openFile: null, leftTab: 'sessions' }, projectA,
    );
    try {
      // «⋯» шапки → «Тема» → ввод → «Создать» (ответ отложен)
      const overflow = findNodeByAttr(container, 'aria-label', 'Ещё действия')
        ?? walkAll(bodyEl(), n => n.getAttribute?.('aria-label') === 'Ещё действия')[0];
      expect(overflow, 'триггер «⋯» шапки нет').toBeTruthy();
      clickNode(overflow, { stopPropagation: () => {} });
      const item = buttonWithText(bodyEl(), 'Тема');
      expect(item, 'пункт «Тема» в меню шапки').toBeTruthy();
      clickNode(item, { stopPropagation: () => {} });
      await createSubjectInPicker('Работа');
      expect(gates.length, 'PUT реестра не отправлен').toBe(1);

      // Между кликом и ответом владелец ЗАМЕНИЛ DTO (догоняющая правка)
      act(() => { rigRef.current!.refresh(projectB); });
      await flush();
      expect(rigRef.current!.snapshot()?.name, 'DTO не заменилось до ответа').toBe('Новое имя');

      // Развязка ответа
      act(() => { gates[0].resolve(freshReg); });
      await flush();

      expect(log.dtos, 'ответ размазал DTO в владельца (устаревший spread)').toHaveLength(0);
      expect(log.subjects, 'реестр не дошёл до владельца').toHaveLength(1);
      expect(log.subjects[0][0], 'владельцу ушёл чужой project id').toBe(PID);
      expect(log.subjects[0][1], 'владельцу ушёл не серверный реестр').toEqual(freshReg);
      const snap = rigRef.current!.snapshot();
      expect(snap?.name, 'ответ откатил имя, заменённое между кликом и ответом').toBe('Новое имя');
      expect(snap?.subjectRegistry, 'реестр не слился в состояние владельца').toEqual(freshReg);
    } finally { root.unmount(); }
  });

  it('кейс B (сегмент «Чаты» на телефоне): имя не откатывается, реестр сливается', async () => {
    const gates = deferredReplaces();
    subjFx.moveSession = ((_pid: string, _sid: string, body: { subjectId: string | null }) =>
      ({ ...chatK, subjectId: body.subjectId, subjectSource: 'human' })) as never;
    subjFx.list = () => [];
    // Сайдбар, секции «Обзор» → «Чаты» (сегмент), без активного чата
    const { root, container } = await mountRig(
      { activeSession: null, openFile: null, leftTab: 'sessions' }, projectA,
    );
    try {
      const chats = clickByLabel(container, 'Чаты');
      expect(chats, 'сегмент «Чаты» в шапке проекта').not.toBeNull();
      act(() => { chats!(); });
      await flush();
      // Строка чата → «⋮» → «Тема» → ввод → «Создать»
      const dots = findNodeByAttr(container, 'data-testid', 'segment-chat-actions-chatK');
      expect(dots, 'кнопка «⋮» строки сегмента').toBeTruthy();
      clickNode(dots, { stopPropagation: () => {}, currentTarget: dots });
      const item = buttonWithText(bodyEl(), 'Тема');
      expect(item, 'пункт «Тема» в меню строки').toBeTruthy();
      clickNode(item, { stopPropagation: () => {} });
      await createSubjectInPicker('Работа');
      expect(gates.length, 'PUT реестра не отправлен').toBe(1);

      act(() => { rigRef.current!.refresh(projectB); });
      await flush();
      act(() => { gates[0].resolve(freshReg); });
      await flush();

      expect(log.dtos, 'ответ размазал DTO в владельца (устаревший spread)').toHaveLength(0);
      expect(log.subjects, 'реестр не дошёл до владельца').toHaveLength(1);
      expect(log.subjects[0][0]).toBe(PID);
      const snap = rigRef.current!.snapshot();
      expect(snap?.name, 'ответ откатил имя, заменённое между кликом и ответом').toBe('Новое имя');
      expect(snap?.subjectRegistry, 'реестр не слился в состояние владельца').toEqual(freshReg);
    } finally { root.unmount(); }
  });
});