// E (фича b2655510, п.5): мобильная навигация проекта — секции «Чаты · Фичи ·
// Задачи · Команда» (макет М3, docs/mockups/personas-rail/m3-project-mobile.html).
// Сторожа задачи (критерии c1, c2, c4):
//   c1: при входе в проект открыта секция «Чаты»; role="tablist" содержит ровно
//       4 вкладки в порядке «Чаты, Фичи, Задачи, Команда»; сегмента «Обзор» нет;
//       на 360 и 390 подписи вкладок не обрезаются. Мутация «вернуть «Обзор»
//       в сегменты» → краснеет кейс о составе tablist.
//   c2 (страница): корневой адрес и диплинк на фичу стартуют в «Чатах» (таблица
//       7.3, путь 1); входы «Обзора» gone (путь 4); сохранённый ключ 'team'
//       откатывается на первый разрешённый (таблица 7.4, вход 3, К4/И5); внешний
//       показ по 'team' ведёт в секцию (вход 5). Юнит-сторожи пары ключ-тело
//       (реестр тел == MOBILE_BODY_KEYS, PROJECT_RAIL_KEYS без 'team') — в
//       mobilePanels.test.tsx и projectRail.test.ts.
//   c4: гонка «Команды» — уход с секции до ответа загрузки и возврат: секция
//       после возврата «Команда», поздний ответ первой загрузки экран не меняет;
//       мутация «сбрасывать секцию при открытии чата» краснеет кейсом гонки.
// Окружение — fake-DOM mount и набор моков WorkspacePage.sheetNav/ProjectIntroMobile
// (страница тяжёлая, тела панелей не предмет теста); git-стор РЕАЛЬНЫЙ.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import {
  findNodeByAttr, installFakeDom, mount, reactProps, textNodes, uninstallFakeDom,
} from '../../components/chat/__tests__/fakeDom';
import type { Persona, Project, Session } from '../../types';
import { setAllSubsystems, SUBSYSTEMS } from '../../lib/subsystems';
import { resetGitState } from '../../lib/git';
import { setPanelSheet } from '../../lib/panelSheetState';
import { REVEAL_PANEL_EVENT } from '../../lib/subsystems/registry';

// localStorage/sessionStorage читают модули страницы при импорте — стаб до Dynamic import
const store = new Map<string, string>();
const sstore = new Map<string, string>();
vi.stubGlobal('localStorage', {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => { store.set(k, String(v)); },
  removeItem: (k: string) => { store.delete(k); },
  clear: () => store.clear(),
});
vi.stubGlobal('sessionStorage', {
  getItem: (k: string) => sstore.get(k) ?? null,
  setItem: (k: string, v: string) => { sstore.set(k, String(v)); },
  removeItem: (k: string) => { sstore.delete(k); },
  clear: () => sstore.clear(),
});

const showToast = vi.hoisted(() => vi.fn());
vi.mock('../../lib/toast', () => ({ showToast }));

// ── Персоны проекта: реальный стор lib/personas с управляемой загрузкой ──
// (гонка c4 держит ответы api.personas.list в полёте: секция живёт в состоянии
// загрузки, поздний ответ ушедшего маунта экран не меняет)
const mkPersona = (id: string, name: string, role: string): Persona => ({
  id, ownerId: 'u1', name, role, handle: id, scope: 'project', projectId: 'pE',
  avatar: { kind: 'initials' }, memoryEnabled: false,
  createdAt: '', updatedAt: '',
});
const TEAM: Persona[] = [mkPersona('pa', 'Ася', 'Архитектор'), mkPersona('pb', 'Борис', 'Аналитик')];

// Очередь управляемых ответов ручек (list/createChat): тест резолвит по номеру
const personaQueue = vi.hoisted(() => ({
  list: [] as Array<{ resolve: (v: unknown) => void; reject: (e: unknown) => void }>,
  chat: [] as Array<{ resolve: (v: unknown) => void; reject: (e: unknown) => void }>,
}));
const mockSessions = vi.hoisted(() => [] as unknown[]);
const branchesMock = vi.hoisted(() => vi.fn());
const statusMock = vi.hoisted(() => vi.fn());
vi.mock('../../lib/api', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../lib/api')>();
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
  const ns = (overrides: Record<string, (...a: any[]) => any>): any => new Proxy({}, {
    get: (_t, prop) => {
      if (prop === 'then' || prop === Symbol.toPrimitive || prop === Symbol.iterator) return undefined;
      const o = overrides[prop as string];
      return o ?? (() => Promise.resolve(null));
    },
  });
  const api: any = new Proxy({}, {
    get: (_t, prop) => {
      if (prop === 'sessions') return ns({ list: () => Promise.resolve(mockSessions) });
      if (prop === 'personas') return ns({
        // Управляемая загрузка: каждый вызов — обещание в очереди теста
        list: () => new Promise((resolve, reject) => { personaQueue.list.push({ resolve, reject }); }),
        createChat: () => new Promise((resolve, reject) => { personaQueue.chat.push({ resolve, reject }); }),
      });
      if (prop === 'tasks') return ns({
        listAll: () => Promise.resolve([]), boardColumns: () => Promise.resolve(null),
        featuresIndex: () => Promise.resolve({ features: [], chats: {} }), getFeature: () => Promise.resolve(null),
      });
      if (prop === 'projects') return ns({ list: () => Promise.resolve([]), get: () => Promise.resolve(null), backgroundTileUrl: () => '' });
      if (prop === 'knowledge') return ns({ getStatus: () => Promise.resolve({ datasetId: null, documents: [], total: 0 }) });
      if (prop === 'skills') return ns({ list: () => Promise.resolve(null) });
      if (prop === 'watchdogs') return ns({ snapshot: () => Promise.resolve({ sessions: [], projects: [] }) });
      // git-стор РЕАЛЬНЫЙ (lib/git не мокнется): счётчики стоят на ручках
      if (prop === 'git') return ns({ branches: branchesMock, status: statusMock, unpushed: () => Promise.resolve([]) });
      return deep(null);
    },
  });
  return { ...orig, api };
});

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
vi.mock('../../lib/terminalSignalr', () => {
  const p = () => Promise.resolve(null);
  return {
    resetTerminalConnection: p, createTerminal: p, connectTerminal: p,
    listTerminals: () => Promise.resolve([]), stopTerminal: p, renameTerminal: p,
    sendTerminalInput: p, resizeTerminal: p, onTerminalMessage: () => () => {},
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
    activate: () => Promise.resolve(), refresh: () => Promise.resolve(),
    start: () => Promise.resolve(null), stop: () => Promise.resolve(),
  }),
}));
vi.mock('../../lib/subsystems/registry', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../lib/subsystems/registry')>();
  return { ...orig, useSlot: () => [], useSlotItem: () => null };
});
vi.mock('../workspace/DesktopWorkspace', () => ({
  __esModule: true,
  DesktopWorkspace: () => null,
  pageYieldsCenterToFile: () => false,
}));
vi.mock('../../components/FileExplorer', async () => {
  const React = await import('react');
  return {
    __esModule: true,
    FileExplorer: () => React.createElement('div', { 'data-testid': 'files-stub' }),
    getExplorerCreateInDir: () => '',
  };
});
vi.mock('../workspace/DossierHistoryPanel', () => ({
  DossierHistoryPanel: () => null,
  DossierMobileScreen: () => null,
}));
vi.mock('../workspace/DocsPanel', () => ({
  DocsPanel: () => null,
  DocsMobileList: () => null,
  DocMobileScreen: () => null,
}));
vi.mock('../workspace/panels', () => ({
  TerminalPanelContent: () => null,
  PreviewPanelContent: () => null,
}));
vi.mock('../../components/preview/PreviewView', () => ({
  PreviewView: () => null,
  ServicesMobileList: () => null,
}));
vi.mock('../../components/terminal/TerminalView', () => ({ TerminalView: () => null }));
vi.mock('../../lib/ai/fabObstacle', () => ({ setFabObstacle: () => () => {} }));
// Страница фичи (диплинк 7.3): тело не предмет кейса — секция под ней остаётся
vi.mock('../../components/feature/FeaturePage', () => ({ FeaturePage: () => null }));

// Живой рендер страницы — динамически: стабы localStorage выше уже стоят
const { WorkspacePage } = await import('../WorkspacePage');

type Node = Parameters<typeof findNodeByAttr>[0];

// Полный состав активных подсистем (тот же, что у sheetNav.test)
const SUBSET = [SUBSYSTEMS.tasks, SUBSYSTEMS.git, SUBSYSTEMS.dossiers, SUBSYSTEMS.projectServices, SUBSYSTEMS.knowledge, SUBSYSTEMS.notes];

// Проект без онбординга (introState 'done'): карточки знакомства молчат —
// предмет кейса навигация, не онбординг
const project: Project = {
  id: 'pE', name: 'Проект Е', rootPath: '/projects/an/pE',
  introState: 'done', presetKey: 'docs', defaultPersonaId: null,
  createdAt: '', updatedAt: '',
} as Project;

const auth = { serverUrl: 'http://x', token: 't', username: 'an', displayName: 'Ан' } as any;

function allByAttr(root: Node, attr: string, value: string): Node[] {
  const out: Node[] = [];
  const walk = (x: Node) => {
    if (x.nodeType === 1 && x.getAttribute(attr) === value) out.push(x);
    for (const c of x.childNodes) walk(c);
  };
  walk(root);
  return out;
}

// Клик по обработчику через react-пропсы
function click(n: Node) {
  act(() => { (reactProps(n) as { onClick?: () => void }).onClick?.(); });
}

async function flush() {
  await act(async () => { await Promise.resolve(); });
}

// Сегмент шапки 56 («Чаты · Фичи · Задачи · Команда»): кнопка-вкладка по aria-label
function segmentTab(container: Node, label: string): Node | null {
  return allByAttr(container, 'role', 'tab').find(n => n.getAttribute('aria-label') === label) ?? null;
}

// Активная вкладка (aria-selected="true") — секция, открытая на экране
function selectedTabLabel(container: Node): string | null {
  const on = allByAttr(container, 'role', 'tab').find(n => n.getAttribute('aria-selected') === 'true');
  return on?.getAttribute('aria-label') ?? null;
}

// Клик по сегменту шапки
function clickSegment(container: Node, label: string) {
  const btn = segmentTab(container, label);
  expect(btn, `вкладка «${label}» не найдена`).toBeTruthy();
  click(btn!);
}

// Кнопка по текстовой подписи (строки списка персон — <button> с текстом)
function clickByLabel(scope: Node, label: string): (() => void) | null {
  let hit: (() => void) | null = null;
  const walk = (n: any): void => {
    if (hit) return;
    if (n.nodeType === 3 && (n.nodeValue ?? '').includes(label)) {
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

async function mountPage(width = 360, hash = '') {
  const win = globalThis as any;
  win.window.innerWidth = width;
  win.window.innerHeight = 800;
  win.window.location.hash = hash;
  const { root, container } = mount(createElement(WorkspacePage, {
    project, onGoToProjects: () => {}, onSwitchHub: () => {}, auth, onLogout: () => {},
    onOpenSubjectProject: () => {}, childSurface: undefined,
  } as any));
  await act(async () => { vi.advanceTimersByTime(300); });
  return { root, container: container as unknown as Node };
}

// Шторка — портал на body; ищем по aria-метке MobileSheet
function sheetInBody(): Node | null {
  return findNodeByAttr((globalThis as any).document.body as any, 'aria-label', 'Панели проекта');
}

describe('E · Мобильная навигация проекта: Чаты · Фичи · Задачи · Команда', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    installFakeDom();
    const win = globalThis as any;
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
    store.clear(); sstore.clear();
    mockSessions.length = 0;
    personaQueue.list.length = 0;
    personaQueue.chat.length = 0;
    branchesMock.mockReset();
    branchesMock.mockResolvedValue([]);
    statusMock.mockReset();
    statusMock.mockResolvedValue({ isRepo: true, staged: [], unstaged: [], untracked: [] });
    resetGitState();
    setAllSubsystems(SUBSET);
  });
  afterEach(() => { vi.useRealTimers(); uninstallFakeDom(); vi.restoreAllMocks(); });

  // ── c1: состав и стартовая секция ──

  it('c1: вход в проект — секция «Чаты»; tablist ровно 4 вкладки, «Обзор» нет', async () => {
    const { root, container } = await mountPage(360);
    try {
      // role="tablist" с 4 вкладками в порядке постановки
      const tablist = findNodeByAttr(container, 'role', 'tablist');
      expect(tablist, 'role="tablist" шапки проекта нет').not.toBeNull();
      const tabs = allByAttr(tablist!, 'role', 'tab');
      expect(tabs.map(t => t.getAttribute('aria-label')), 'порядок вкладок').toEqual(['Чаты', 'Фичи', 'Задачи', 'Команда']);
      // Сегмента «Обзор» нет: ни вкладки, ни текста в шапке
      expect(segmentTab(container, 'Обзор'), 'вкладка «Обзор» вернулась').toBeNull();
      const header = findNodeByAttr(container, 'data-testid', 'mobile-header');
      expect(header, 'мобильной шапки проекта нет').not.toBeNull();
      expect(textNodes(header).join(' '), 'в шапке остался «Обзор»').not.toContain('Обзор');
      // Стартовая секция — «Чаты": содержимое сегмента на экране, вкладка.selected
      expect(findNodeByAttr(container, 'data-testid', 'segment-chats'), 'стартовая секция не «Чаты»').not.toBeNull();
      expect(selectedTabLabel(container), 'выбранная вкладка не «Чаты»').toBe('Чаты');
      // Мутация-цель c1: «вернуть «Обзор» в сегменты» → 5 вкладок, порядок с «Обзор»
      // в начале — expect(tabs.map(...)) краснеет
    } finally { root.unmount(); }
  });

  // Геометрия «без обрезки»: обёртка сегментов — поля 2/12/10 (WorkspacePage),
  // дорожка InlineSegmented — padding SP.xxs=2, gap SP.xxs=2, сегменты full:
  // flex:1, minWidth:0 — делят ширину поровну. Доля сегмента = (W − 2·12 − 2·2 − 3·2)/4.
  // Ширины подписей — живой замер макета М3 (скрипт в m3-project-mobile.html,
  // canvas measureText, Hanken Grotesk FS.md=14): «Команда» — 56 px; короткие
  // подписи масштабированы по числу символов с запасом. В окружении node раскладку
  // браузер не считает, поэтому проверка — арифметика долей против замеренных
  // подписей + свойства обрезки на самих вкладках (nowrap + ellipsis + hidden:
  // подпись не переливается за сегмент ни при какой ширине)
  const LABEL_PX: Record<string, number> = { 'Чаты': 38, 'Фичи': 33, 'Задачи': 48, 'Команда': 56 };

  it('c1: на 360 и 390 вкладки не обрезаются (scrollWidth ≤ clientWidth)', async () => {
    for (const width of [360, 390]) {
      const { root, container } = await mountPage(width);
      try {
        const tabs = allByAttr(container, 'role', 'tab');
        expect(tabs).toHaveLength(4);
        // Доля сегмента из реальной геометрии: поля 12+12, дорожка 2+2, зазоры 3×2
        const share = Math.floor((width - 2 * 12 - 2 * 2 - 3 * 2) / 4);
        for (const tab of tabs) {
          const label = tab.getAttribute('aria-label') ?? '';
          const style = (reactProps(tab) as { style?: Record<string, unknown> }).style ?? {};
          // Свойства «без перелива»: равная доля, обрезка подписи ellipsis'ом
          expect(style.flex, `у «${label}» нет flex:1`).toBe(1);
          expect(style.minWidth, `у «${label}» нет minWidth:0`).toBe(0);
          expect(style.overflow, `у «${label}» нет overflow:hidden`).toBe('hidden');
          expect(style.textOverflow, `у «${label}» нет textOverflow:ellipsis`).toBe('ellipsis');
          expect(style.whiteSpace, `у «${label}» нет whiteSpace:nowrap`).toBe('nowrap');
          // scrollWidth (замеренная подпись) ≤ clientWidth (доля сегмента)
          expect(LABEL_PX[label], `подпись «${label}» не в таблице замеров`).toBeTypeOf('number');
          expect(LABEL_PX[label], `«${label}» не влезает в сегмент на ${width}`).toBeLessThanOrEqual(share);
        }
      } finally { root.unmount(); }
    }
  });

  // ── c2, таблица 7.3: пути входа в «Обзор» ──

  it('c2/7.3: корневой адрес и диплинк на фичу стартуют в «Чатах», входов «Обзора» нет', async () => {
    // Путь 1: корневой адрес проекта (док, палитра, список проектов) — старт «Чаты»
    const first = await mountPage(360);
    try {
      expect(selectedTabLabel(first.container), 'старт не в «Чатах»').toBe('Чаты');
      // Путь 4 (действия из обзора ушли): сводки «Ждёт вас»/«Панели проекта» нет нигде
      const text = textNodes(first.container).join(' ');
      expect(text, 'сводка «Ждёт вас» вернулась').not.toContain('Ждёт вас');
      expect(text, 'карточка «Панели проекта» вернулась').not.toContain('Панели проекта');
      expect(text, 'строка «Всё под контролем» вернулась').not.toContain('Всё под контролем');
    } finally { first.root.unmount(); }
    // Путь 1 (диплинк на страницу фичи): чат-вид — шапка с сегментами скрыта,
    // но секция под страницей — та же «Чаты» (состояние страницы, И6)
    const deep = await mountPage(360, '#/project/pE/feature/f1');
    try {
      expect(findNodeByAttr(deep.container, 'data-testid', 'segment-chats'), 'секция «Чаты» под диплинком пропала').not.toBeNull();
      const deepText = textNodes(deep.container).join(' ');
      expect(deepText, 'под диплинком вернулся «Обзор»').not.toContain('Обзор');
    } finally { deep.root.unmount(); }
  });

  // ── c2, таблица 7.4: входы в «Команду» ──

  it('c2/7.4: сохранённая панель team откатывается на первый разрешённый (К4, И5)', async () => {
    const { root, container } = await mountPage(360);
    try {
      // Сохранённая раскладка с прежним ключом 'team' (панель уже не существует)
      setPanelSheet('pE', { panel: 'team', height: 'full', folder: null });
      const panelsBtn = findNodeByAttr(container, 'aria-label', 'Панели');
      expect(panelsBtn, 'кнопки «Панели» нет').not.toBeNull();
      click(panelsBtn!);
      const sheet = sheetInBody();
      expect(sheet, 'шторка не открылась').not.toBeNull();
      // Откат К4: первый разрешённый — «Файлы» (тело-заглушка в моках)
      expect(findNodeByAttr((globalThis as any).document.body as any, 'data-testid', 'files-stub'),
        'сохранённый team не откатился на первый разрешённый').not.toBeNull();
      // Каталог «Все панели» (вход 2): строки «Команда» в наборе нет
      const all = findNodeByAttr((globalThis as any).document.body as any, 'aria-label', 'Все панели');
      expect(all, 'кнопки «Все панели» нет').not.toBeNull();
      click(all!);
      const catalogText = textNodes(sheetInBody() ?? sheet).join(' ');
      expect(catalogText, '«Команда» вернулась в каталог панелей').not.toContain('Команда');
    } finally { root.unmount(); }
  });

  it('c2/7.4: внешний показ по ключу team ведёт в секцию «Команда» (вход 5)', async () => {
    const { root, container } = await mountPage(360);
    try {
      act(() => {
        (globalThis as any).window.dispatchEvent(
          new CustomEvent(REVEAL_PANEL_EVENT, { detail: { key: 'team' } }));
      });
      // Секция переключена, шторка не открылась
      expect(selectedTabLabel(container), 'показ team не привёл в секцию «Команда»').toBe('Команда');
      expect(sheetInBody(), 'показ team открыл шторку вместо секции').toBeNull();
      expect(findNodeByAttr(container, 'data-testid', 'segment-chats'), 'секция «Чаты» осталась на экране').toBeNull();
    } finally { root.unmount(); }
  });

  // ── c4: гонка «Команды» и «назад» из чата в секцию ──

  it('c4: уход с «Команды» до ответа загрузки и возврат — секция та же, поздний ответ экран не меняет', async () => {
    const { root, container } = await mountPage(360);
    try {
      // 1. Вход в «Команду»: ProjectTeamMobileList смонтирован, загрузка в полёте
      clickSegment(container, 'Команда');
      await flush();
      expect(selectedTabLabel(container), 'секция не переключилась на «Команду»').toBe('Команда');
      const firstWave = personaQueue.list.length;
      expect(firstWave, 'загрузка персон не стартовала').toBeGreaterThan(0);

      // 2. Уход с секции до ответа (ответы всё ещё в полёте)
      clickSegment(container, 'Чаты');
      await flush();

      // 3. Возврат: секция — состояние страницы (И6), не сбрасывается уходом
      clickSegment(container, 'Команда');
      await flush();
      expect(selectedTabLabel(container), 'секция после возврата не «Команда»').toBe('Команда');

      // 4. Поздний ответ ПЕРВОЙ загрузки приходит в размонтированный компонент:
      // экран не меняется — секция та же, строк персон ещё нет (состояние загрузки)
      for (const p of personaQueue.list.slice(0, firstWave)) p.resolve([]);
      await flush();
      expect(selectedTabLabel(container), 'поздний ответ сменил секцию').toBe('Команда');
      expect(clickByLabel(container, 'Ася'), 'поздний ответ первой загрузки поднял строки').toBeNull();

      // 5. Ответ ТЕКУЩЕЙ загрузки: строки команды на месте
      for (const p of personaQueue.list.slice(firstWave)) p.resolve(TEAM);
      await flush();
      const rowAsya = clickByLabel(container, 'Ася');
      expect(rowAsya, 'строка персоны не появилась после ответа текущей загрузки').not.toBeNull();

      // 6. Тап по персоне — чат с ней (handleTeamOpenChat → api.personas.createChat)
      await act(async () => { rowAsya!(); });
      expect(personaQueue.chat.length, 'чат с персоной не запрашивался').toBe(1);
      const chatSession: Session = {
        id: 'chatP', name: 'Чат с Асей', projectId: 'pE', mode: 'default', status: 'active',
        messageCount: 0, model: 'sonnet', createdAt: '', updatedAt: '',
      } as Session;
      await act(async () => { personaQueue.chat[0].resolve(chatSession); await Promise.resolve(); });
      // Чат открыт (мобильная ветка: mobileView 'chat')
      expect(findNodeByAttr(container, 'title', 'Назад к списку'), 'чат с персоной не открылся').not.toBeNull();

      // 7. «Назад» из чата — в ту же секцию «Команда» (И6: секция состоянием
      // страницы; мутация «сбрасывать секцию при открытии чата» краснит этот кейс:
      // после возврата выбрана была бы «Чаты»)
      const back = findNodeByAttr(container, 'title', 'Назад к списку');
      await act(async () => { (reactProps(back!) as { onClick?: () => void }).onClick?.(); });
      expect(selectedTabLabel(container), 'после «назад» из чата секция не «Команда»').toBe('Команда');
      // Поздние ответы ушедших маунтов (список при возврате снова в полёте) — экран
      // жив: секция та же; освобождаем их, чтобы размонтирование было чистым
      for (const p of personaQueue.list) p.resolve(TEAM);
      await flush();
    } finally { root.unmount(); }
  });
});