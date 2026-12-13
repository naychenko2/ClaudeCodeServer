// M2-B3д-5 · блокеры 1 и 3: реестр тем через границу входов.
//
// Стек десктопа: SessionList (левая панель) и шапка ChatHeaderBar (центр) смонтированы
// ВМЕСТЕ (DesktopWorkspace). Сервер перестраивает реестр ИЗ ЗАПРОСА
// (ProjectManager.ReplaceSubjects), поэтому каждое создание обязано уходить от базы,
// несущей темы предыдущих созданий:
//
//  • блокер 1 (проводка): создание «А» из СПИСКА раньше писало только локальный
//    реестр — prop проекта у шапки не обновлялся, и создание «Б» из шапки от
//    устаревшего prop стирало «А» (её чат ReturnOrphaned возвращал в «без темы»).
//    Проба «создать А из списка → создать Б из шапки — обе в реестре, чаты в своих
//    темах» на 255ced268 красна (список владельца не звал), зелёная после правки
//    (onSubjectsChanged у SessionList → слияние владельца → prop шапки свежий);
//  • блокер 3 (гонка до ответа): последовательное создание из шапки до прихода
//    ответа первого PUT (медленная сеть) стирало первую тему тем же механизмом.
//    Проба: создание из списка с ОТЛОЖЕННЫМ ответом → создание из шапки до развязки
//    первого PUT → второй PUT не уходит раньше (очередь replaceSubjectsSerial) и
//    после развязки несёт в базе первую тему.
//
// Окружение — node + linkedom (как ProjectChatsSegment.test.tsx): меню и выбор темы —
// порталы в body, ввод в controlled-поле — сеттером прототипа. Мок replace несёт
// серверную семантику перестройки из запроса (как пробы К3 сегмента и шапки).
// Слоты очереди — модульное состояние по project.id: пробы берут РАЗНЫЕ id проекта,
// чтобы очередь первой пробы не просачивалась во вторую.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { parseHTML } from 'linkedom';

const { window: win, document: doc } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
Object.assign(win, {
  // Десктоп-1280: min/max-width по внутренней ширине; «hover: none» — чтобы
  // canHover=false (pointer.ts читает это на импорте): действия активной карточки
  // видны без наведения, а наведение в linkedom не смоделировать
  matchMedia: (q: string) => {
    const maxM = /\(max-width:\s*(\d+(?:\.\d+)?)px\)/.exec(q);
    const minM = /\(min-width:\s*(\d+(?:\.\d+)?)px\)/.exec(q);
    let matches = !!maxM || !!minM; // запросов без ширины в тесте не встретается
    if (maxM) matches = win.innerWidth <= parseFloat(maxM[1]);
    if (minM) matches = matches && win.innerWidth >= parseFloat(minM[1]);
    if (q.includes('hover: none')) matches = true;
    if (q.includes('hover: hover')) matches = false;
    if (q.includes('pointer: coarse')) matches = false;
    return {
      matches, media: q, onchange: null,
      addEventListener: () => {}, removeEventListener: () => {},
      addListener: () => {}, removeListener: () => {}, dispatchEvent: () => false,
    };
  },
  innerWidth: 1280,
  innerHeight: 800,
});
// React решает, навешивать ли слушателя «input», по isEventSupported: 'oninput' in document
(doc as unknown as { oninput?: unknown }).oninput = null;
vi.stubGlobal('window', win);
vi.stubGlobal('document', doc);
vi.stubGlobal('navigator', { language: 'ru-RU', onLine: true, userAgent: 'node' });
vi.stubGlobal('HTMLElement', win.HTMLElement);
vi.stubGlobal('Node', win.Node);
vi.stubGlobal('Event', win.Event);
// DOMRect конструируется в путях анкорa меню: в node глобального нет — заглушка
if (typeof (globalThis as { DOMRect?: unknown }).DOMRect === 'undefined') {
  (globalThis as { DOMRect?: unknown }).DOMRect = (win as { DOMRect?: unknown }).DOMRect ?? class DOMRect {
    x = 0; y = 0; width = 0; height = 0; top = 0; left = 0; right = 0; bottom = 0;
    constructor(x?: number, y?: number, w?: number, h?: number) { this.x = x ?? 0; this.y = y ?? 0; this.width = w ?? 0; this.height = h ?? 0; this.right = this.x + this.width; this.bottom = this.y + this.height; }
  };
}
const lsStore: Record<string, string> = {};
vi.stubGlobal('localStorage', {
  getItem: (k: string) => lsStore[k] ?? null,
  setItem: (k: string, v: string) => { lsStore[k] = String(v); },
  removeItem: (k: string) => { delete lsStore[k]; },
  clear: () => { for (const k of Object.keys(lsStore)) delete lsStore[k]; },
});
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
// Меню «⋯» при открытии читает overflowY предков через getComputedStyle (как в
// ChatHeaderBar.mobileActions: в node-среде глобальной функции нет — заглушка
// «переполнения нет», предок-скролл не нужен)
if (typeof (globalThis as { getComputedStyle?: unknown }).getComputedStyle === 'undefined') {
  (globalThis as { getComputedStyle?: unknown }).getComputedStyle = () => ({ overflowY: 'visible', getPropertyValue: () => '' });
}
// Тост шапки — window CustomEvent; в node-глобалах класса может не быть
if (typeof (globalThis as { CustomEvent?: unknown }).CustomEvent === 'undefined') {
  (globalThis as { CustomEvent?: unknown }).CustomEvent = (win as { CustomEvent?: unknown }).CustomEvent ?? class CustomEvent {
    type: string; detail: unknown;
    constructor(t: string, init?: { detail?: unknown }) { this.type = t; this.detail = init?.detail; }
  };
}

// Сеть — журнал вызовов + управляемые исходы (паттерн ChatHeaderBar.mobileActions)
const { apiCalls, apiImpl } = vi.hoisted(() => ({
  apiCalls: [] as { path: string; args: unknown[] }[],
  apiImpl: new Map<string, (...a: never[]) => unknown>(),
}));
vi.mock('../../lib/api', () => {
  const make = (path: string[]): unknown => {
    const fn = (...args: unknown[]) => {
      const p = path.join('.');
      apiCalls.push({ path: p, args });
      const impl = apiImpl.get(p) as ((...a: never[]) => unknown) | undefined;
      return Promise.resolve(impl ? impl(...args) : null);
    };
    return new Proxy(fn, {
      get: (_t, prop) => {
        if (prop === 'then' || prop === Symbol.toPrimitive || prop === Symbol.iterator) return undefined;
        return make([...path, String(prop)]);
      },
    });
  };
  return { api: make([]), setGitSessionContext: () => {} };
});
vi.mock('../../api/chats', () => ({
  archiveApi: { setArchived: vi.fn() },
  saveArchiveSessionAsNote: vi.fn(),
  archiveRuleApi: {},
}));
vi.mock('../../lib/toast', () => ({ showToast: vi.fn() }));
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
vi.mock('../../lib/sessionsList', () => ({ listProjectSessions: vi.fn() }));
vi.mock('../../lib/idb', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../lib/idb')>(),
  idbGet: vi.fn(async () => undefined),
}));
vi.mock('../../lib/offline', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../lib/offline')>(),
  readStoredUserId: () => 'u-me',
}));
vi.mock('../../hooks/useOnline', () => ({ useOnline: () => true }));
vi.mock('../../hooks/useSession', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../hooks/useSession')>(),
  useHoverWarm: () => () => {},
}));
vi.mock('../../lib/featuresIndex', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../lib/featuresIndex')>(),
  useFeaturesIndex: () => ({ features: [] }),
  useFeaturesIndexReady: () => true,
}));
vi.mock('../../lib/git', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../lib/git')>(),
  useGitState: () => ({ status: null, unpushed: [], changedBy: new Map() }),
  ensureGit: () => Promise.resolve(),
}));
// Зависимости шапки (как ChatHeaderBar.mobileActions)
vi.mock('../../features/localModel/useLocalModelLive', () => ({ useLocalModelLive: () => null }));
vi.mock('../../lib/accountUsage', () => ({ useAccountUsage: () => null, accountSnapshotsFor: () => [] }));
vi.mock('../../features/home/useHomeSummary', () => ({ useHomeSummary: () => ({ data: null, failed: false }) }));
vi.mock('../../features/projects/useAllProjects', () => ({ useAllProjects: () => [], onProjectIconBackfilled: () => () => {} }));
vi.mock('../../lib/projectActivity', () => ({
  STATUS_COLOR: {}, STATUS_PULSE: {}, foldChatActivity: () => undefined,
  useChatActivity: () => new Map(), useRootChatActivity: () => new Map(),
}));

const { act, createElement, useState, useCallback, Fragment } = await import('react');
const { createRoot } = await import('react-dom/client');
const { SessionList } = await import('../SessionList');
const { ChatHeaderBar } = await import('../chat/ChatHeaderBar');
const { listProjectSessions } = await import('../../lib/sessionsList') as unknown as {
  listProjectSessions: ReturnType<typeof vi.fn>;
};
const { showToast } = await import('../../lib/toast') as unknown as { showToast: ReturnType<typeof vi.fn> };
// Шов сброса очереди живёт в lib/chatSubjects только после фикса: красная проба
// базы 255ced268 обязана умирать на поведении, а не на отсутствующем экспорте
const chatSubjectsMod = await import('../../lib/chatSubjects') as unknown as {
  __test?: { resetSubjectQueue(): void };
};
const chatSubjectsTest = chatSubjectsMod.__test;
const { api } = await import('../../lib/api') as unknown as {
  api: { projects: { subjects: { replace: (...a: never[]) => unknown; moveSession: (...a: never[]) => unknown; list: (...a: never[]) => unknown } } };
};
type Session = import('../../types').Session;
type Project = import('../../types').Project;
type ProjectSubject = import('../../types').ProjectSubject;

// ── Фикстуры ──
// origin и status — обязательные оси дефолтных фильтров списка (matchChatAxes):
// чат без origin скрыт как «фильтрованный»
const sess = (id: string, name: string, projectId: string): Session => ({
  id, name, projectId, mode: 'default', status: 'active', taskDone: false,
  origin: 'manual',
  createdAt: '2026-12-01T10:00:00.000Z', updatedAt: '2026-12-02T10:00:00.000Z',
  lastReadAt: null,
} as unknown as Session);

const headerBase = {
  hasMessages: false, online: true,
  cost: { cost: 0, input: 0, output: 0, cacheRead: 0, cacheCreate: 0, turns: 0, results: 0 },
  falCost: { total: 0, count: 0, byModel: new Map() },
  glifCost: { count: 0, credits: 0, byType: new Map() },
  rateWindows: [],
  ctxEstimate: { window: 200000, fresh: false, level: 'normal' as const },
  isWaiting: false, isCompacting: false, canCompact: false,
  onCompact: () => {},
};

// Семантика сервера ReplaceSubjects: реестр перестраивается из запроса; записи
// с неизвестным/отсутствующим id получают новый Guid; ответ — по возрастанию Order.
// replace — МЕТОД того же объекта: spread при возврате не отследил бы
// переприсваиваний serverReg (копия указывала бы на старый массив)
function serverSemantics(start: ProjectSubject[] = []) {
  const reg = {
    serverReg: [...start] as (ProjectSubject & { id: string })[],
    guid: 0,
    replace: (_pid: string, edits: { id?: string; name?: string; order?: number; color?: null }[]) => {
      reg.serverReg = (edits as { id?: string; name?: string; order?: number }[]).map(e => {
        const old = e.id ? reg.serverReg.find(s => s.id === e.id) : undefined;
        return old
          ? { ...old, name: e.name ?? old.name, order: e.order ?? old.order }
          : { id: `srv-${++reg.guid}`, name: e.name ?? '', order: e.order ?? 0, createdBy: 'human' };
      }) as (ProjectSubject & { id: string })[];
      return [...reg.serverReg].sort((a, b) => a.order - b.order);
    },
  };
  return reg;
}

// Esc закрывает desktop-выбор темы (SubjectPickMenu слушает keydown на document):
// в пробе гонки первый выбор остаётся открытым, пока PUT в полёте (закрывается
// только успехом) — как при уходе экрана в чат, перед ним его закрываем
async function pressEscape() {
  const e = new win.Event('keydown', { bubbles: true }) as Event & { key?: string };
  e.key = 'Escape';
  await act(async () => { doc.dispatchEvent(e); });
}

const mounted: { root: ReturnType<typeof createRoot>; host: HTMLElement }[] = [];

// Владелец-харнесс: пара «список + шапка» на десктопе, как их смонтирует
// DesktopWorkspace. Слияние реестра — функциональное (тот же приём, что в App):
// на 255ced268 SessionList пропа не принимает, слияние не происходит — проба красна
// по поведению, а не по импорту
function Owner(props: {
  project: Project; listSession: Session; headerSession: Session;
  onSubjectsChanged?: (fresh: ProjectSubject[]) => void;
}) {
  const [project, setProject] = useState(props.project);
  const changed = useCallback((fresh: ProjectSubject[]) => {
    setProject(prev => (prev ? { ...prev, subjectRegistry: fresh } : prev));
    props.onSubjectsChanged?.(fresh);
  }, [props.onSubjectsChanged]);
  return createElement(Fragment, null,
    createElement(SessionList, {
      // Активный чат — карточку списка: действия карточки (и «⋮») на десктопе
      // рисуются при наведении ИЛИ активности; наведении в тесте simulate нет
      project, activeSession: props.listSession, onSelect: () => {}, isMobile: false,
      onSubjectsChanged: changed,
    }),
    createElement(ChatHeaderBar, {
      ...headerBase, project, session: props.headerSession, isMobile: false,
      onSubjectsChanged: changed,
    }),
  );
}

async function mountOwner(projectId: string, listSession: Session, headerSession: Session,
  ownerLog?: ProjectSubject[][]) {
  const host = doc.createElement('div');
  doc.getElementById('root')!.appendChild(host);
  const root = createRoot(host as unknown as HTMLElement);
  mounted.push({ root, host });
  const project = { id: projectId, name: 'Проект тем', subjectRegistry: [], tagRegistry: [] } as unknown as Project;
  await act(async () => {
    root.render(createElement(Owner, {
      project, listSession, headerSession,
      // Журнал проводок владельцу: отдельная от серверного реестра проверка,
      // что ответ replace дошёл до владельца (иначе шапка создаёт от устаревшего prop)
      onSubjectsChanged: ownerLog ? (fresh => { ownerLog.push(fresh); }) : undefined,
    }));
  });
  // Список чатов и реестр приехали: два такта микроочереди под act
  await act(async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); });
  return { root, project };
}

// ── Обход дерева и клики (linkedom) ──
function walk(root: unknown, pred: (n: any) => boolean, out: any[] = []): any[] {
  const n = root as any;
  if (n && n.nodeType === 1 && pred(n)) out.push(n);
  for (const c of n?.childNodes ?? []) walk(c, pred, out);
  return out;
}
const allButtons = (scope: unknown) => walk(scope, n => n.nodeName === 'BUTTON');
// Обход БЕЗ фильтра по nodeType: text-узлы (nodeType 3) walk выше не собирает
const allNodes = (n: any, out: any[] = []): any[] => {
  if (!n) return out;
  out.push(n);
  for (const c of n.childNodes ?? []) allNodes(c, out);
  return out;
};
const nodeText = (n: any): string => allNodes(n).filter(x => x.nodeType === 3).map(x => x.nodeValue).join('');
const allText = (scope: unknown) => nodeText(scope);
const buttonByText = (scope: unknown, text: string) =>
  allButtons(scope).find(b => nodeText(b).includes(text));
const byAttr = (scope: unknown, attr: string, value: string) =>
  walk(scope, n => n.getAttribute?.(attr) === value)[0] ?? null;

async function click(el: any) {
  expect(el, 'элемента нет — проверка несерьёзна').toBeTruthy();
  await act(async () => { el.click(); });
  await flush();
}
// Цепочки .then (replace → moveSession → setState) закрываются под act
async function flush(ticks = 16) {
  await act(async () => { for (let i = 0; i < ticks; i++) await Promise.resolve(); });
}

// Ввод в controlled-поле: сеттер прототипа (приём typeIn из ProjectChatsSegment.test)
async function typeIn(input: any, value: string) {
  expect(input, 'поля ввода выбора темы нет').toBeTruthy();
  const desc = Object.getOwnPropertyDescriptor(
    (win as unknown as { HTMLInputElement: { prototype: object } }).HTMLInputElement.prototype, 'value');
  if (desc?.set) desc.set.call(input, value); else input.value = value;
  await act(async () => { input.dispatchEvent(new win.Event('input', { bubbles: true })); });
}

// Создание темы через открытое меню: ввод имени → «Создать»
async function createSubject(name: string) {
  const input = walk(doc.body, n => n.nodeName === 'INPUT')[0];
  expect(input, `поле новой темы (ввод «${name}»)`).toBeTruthy();
  await typeIn(input, name);
  const btn = buttonByText(doc.body, 'Создать');
  expect(btn, `кнопка «Создать» (тема «${name}»)`).toBeTruthy();
  await click(btn);
}

// Путь к выбору темы из меню карточки списка («⋮» → «Тема»)
async function openListSubjectMenu(chatTitle: string) {
  const card = allButtons(doc.body).length; // карточки в контейнере
  expect(card, 'карточки списка не отрисованы').toBeGreaterThan(0);
  const dots = walk(doc.getElementById('root'), n => n.getAttribute?.('aria-label') === 'Действия с чатом');
  expect(dots.length, 'кнопка «⋮» карточки не найдена').toBeGreaterThan(0);
  await click(dots[0]);
  const item = buttonByText(doc.body, 'Тема');
  expect(item, 'пункт «Тема» в меню карточки').toBeTruthy();
  await click(item);
}

// Путь к выбору темы из шапки («⋯» → «Тема»)
async function openHeaderSubjectMenu() {
  const overflow = byAttr(doc.getElementById('root'), 'aria-label', 'Ещё действия')
    ?? walk(doc.body, n => n.getAttribute?.('aria-label') === 'Ещё действия')[0];
  expect(overflow, 'триггер «⋯» шапки не найден').toBeTruthy();
  await click(overflow);
  const item = buttonByText(doc.body, 'Тема');
  expect(item, 'пункт «Тема» в меню шапки').toBeTruthy();
  await click(item);
}

const callsOf = (path: string) => apiCalls.filter(c => c.path === path);

beforeEach(() => {
  apiCalls.length = 0;
  apiImpl.clear();
  (listProjectSessions as ReturnType<typeof vi.fn>).mockReset();
  (showToast as ReturnType<typeof vi.fn>).mockReset();
  // Очередь реестра — модульное состояние: ответ кейса не должен становиться базой
  // кейсу того же проекта
  chatSubjectsTest?.resetSubjectQueue();
});

afterEach(() => {
  for (const { root, host } of mounted.splice(0, mounted.length)) {
    act(() => { root.unmount(); });
    host.remove();
  }
  for (const k of Object.keys(lsStore)) delete lsStore[k];
});

describe('M2-B3д-5 · блокер 1: третий вход (список) проводит реестр владельцу', () => {
  it('создать «Работу» из списка → создать «Семью» из шапки — обе в реестре, чаты в своих темах', async () => {
    const pid = 'p-cross-1';
    const listChat = sess('ch-list', 'Чат списка', pid);
    const headerChat = sess('ch-head', 'Чат шапки', pid);
    (listProjectSessions as ReturnType<typeof vi.fn>).mockResolvedValue([listChat]);
    const server = serverSemantics();
    apiImpl.set('projects.subjects.list', () => []);
    apiImpl.set('projects.subjects.replace', server.replace as never);
    const moved: { sid: string; body: unknown }[] = [];
    apiImpl.set('projects.subjects.moveSession', ((p: string, sid: string, body: unknown) => {
      moved.push({ sid, body });
      const chat = sid === listChat.id ? listChat : headerChat;
      const patch = 'release' in (body as object)
        ? { subjectId: null, subjectSource: null }
        : { subjectId: (body as { subjectId: string | null }).subjectId, subjectSource: 'human' };
      return { ...chat, ...patch };
    }) as never);

    const ownerLog: ProjectSubject[][] = [];
    await mountOwner(pid, listChat, headerChat, ownerLog);
    // «А» — из списка: «⋮» карточки → «Тема» → ввод → «Создать»
    await openListSubjectMenu(listChat.name);
    await createSubject('Работа');
    // Проводка владельцу (блокер 1): ответ replace списка дошёл до владельца —
    // без неё шапка ниже создавала бы от устаревшего prop (пропа SessionList
    // удалена — проба краснеет здесь, не дожидаясь серверной проверки)
    expect(ownerLog.some(reg => reg.some(s => s.name === 'Работа')),
      'владелец не получил реестр после создания из списка').toBe(true);
    // «Б» — из шапки: prop проекта владельца к этому моменту обновлён проводкой списка
    await openHeaderSubjectMenu();
    await createSubject('Семья');

    // Обе темы в серверном реестре: второй PUT не перестроил реестр без первой
    expect(server.serverReg.map(s => s.name), 'серверный реестр потерял тему первого входа')
      .toEqual(expect.arrayContaining(['Работа', 'Семья']));
    const replaceCalls = callsOf('projects.subjects.replace');
    expect(replaceCalls.length, 'PUT реестра отправлен не дважды').toBe(2);
    const secondEdits = replaceCalls[1].args[1] as { id?: string; name?: string }[];
    expect(secondEdits.map(e => e.name), 'второй PUT ушёл от устаревшей базы и выбросил первую тему')
      .toContain('Работа');
    // Чаты в своих темах: чат списка — в srv-1 («Работа»), чат шапки — в srv-2 («Семья»)
    expect(moved, 'перенос чатов не состоялся').toContainEqual({ sid: 'ch-list', body: { subjectId: 'srv-1' } });
    expect(moved, 'чат шапки не принят второй темой').toContainEqual({ sid: 'ch-head', body: { subjectId: 'srv-2' } });
    // Проводка владельцу: ответ replace ушёл наверх оба раза
    const ownerCalls = callsOf('projects.subjects.replace').length;
    expect(ownerCalls, 'PUT не отправлен').toBe(2);
    expect(showToast, 'отказ creation-пути не ожидается').not.toHaveBeenCalled();
  });
});

describe('M2-B3д-5 · блокер 3: гонка до ответа — очередь записей реестра', () => {
  it('второй PUT до ответа первого не стирает первую тему (список → шапка в полёте)', async () => {
    const pid = 'p-cross-2';
    const listChat = sess('ch-list2', 'Чат списка', pid);
    const headerChat = sess('ch-head2', 'Чат шапки', pid);
    (listProjectSessions as ReturnType<typeof vi.fn>).mockResolvedValue([listChat]);
    apiImpl.set('projects.subjects.list', () => []);
    const server = serverSemantics();
    // replace — с отложенным ответом: развязка по команде теста (медленная сеть)
    const gates: { edits: { id?: string; name?: string; order?: number }[]; resolve: (v: ProjectSubject[]) => void }[] = [];
    apiImpl.set('projects.subjects.replace', ((_pid: string,
      edits: { id?: string; name?: string; order?: number }[]) => new Promise<ProjectSubject[]>(resolve => {
      gates.push({ edits, resolve });
    })) as never);
    apiImpl.set('projects.subjects.moveSession', ((p: string, sid: string, body: unknown) => {
      const chat = sid === listChat.id ? listChat : headerChat;
      const patch = 'release' in (body as object)
        ? { subjectId: null, subjectSource: null }
        : { subjectId: (body as { subjectId: string | null }).subjectId, subjectSource: 'human' };
      return { ...chat, ...patch };
    }) as never);

    await mountOwner(pid, listChat, headerChat);
    // «А» из списка: PUT#1 в полёте (ответ не развязан)
    await openListSubjectMenu(listChat.name);
    await createSubject('Работа');
    expect(gates.length, 'PUT первого создания не отправлен').toBe(1);
    // Выбор списка закрывается только успехом — PUT в полёте, экран ушёл бы в чат:
    // закрываем выбор (Esc), чтобы шапка работала со своим меню
    await pressEscape();
    // «Б» из шапки ДО развязки PUT#1
    await openHeaderSubjectMenu();
    await createSubject('Семья');
    // Сериализация: второй PUT не уходит раньше ответа первого
    expect(gates.length, 'второй PUT ушёл до ответа первого — гонка не закрыта').toBe(1);
    // Развязка PUT#1: ответ — реестр с первой темой
    const freshA = server.replace(pid, gates[0].edits);
    gates[0].resolve(freshA);
    await flush(24);
    // После ответа первый PUT очереди: база второго несёт первую тему
    expect(gates.length, 'PUT второго создания так и не отправлен').toBe(2);
    expect(gates[1].edits.map(e => e.name), 'второй PUT ушёл от устаревшей базы и выбросил первую тему')
      .toContain('Работа');
    const freshB = server.replace(pid, gates[1].edits);
    gates[1].resolve(freshB);
    await flush(24);
    expect(server.serverReg.map(s => s.name), 'серверный реестр потерял первую тему')
      .toEqual(expect.arrayContaining(['Работа', 'Семья']));
    expect(showToast, 'гонка закрыта не была — отказ creation-пути').not.toHaveBeenCalled();
  });
});

describe('M2-B3д-6 · блокер: старый ответ перечитывания не затирает свежий реестр', () => {
  // Трасса блокера: перечитывание монтажа (GET#1) уходит ДО записи из шапки;
  // ответ PUT приходит, и только потом GET#1 — с реестром, снятым до «Работы».
  // Защита на b760d696c одна — inflight на момент прихода: её к этому моменту
  // уже нет, старый ответ затирает slot.fresh, и следующий PUT (любой вход)
  // строится от базы без первой темы — сервер перестроит реестр из запроса,
  // «Работа» стёрта, её чаты возвращены в «без темы»
  it('GET#1 ушёл до PUT, пришёл после ответа PUT — база следующей записи несёт первую тему', async () => {
    const pid = 'p-cross-3';
    const listChat = sess('ch-list3', 'Чат списка', pid);
    const headerChat = sess('ch-head3', 'Чат шапки', pid);
    (listProjectSessions as ReturnType<typeof vi.fn>).mockResolvedValue([listChat]);
    const server = serverSemantics();
    // GET#1 — медленный: ответ удерживается до команды теста; в момент его
    // отправки реестр пуст — так он и был на сервере. Дальнейшие перечитывания
    // отвечают текущим состоянием сервера
    let listCalls = 0;
    const staleGets: ((v: ProjectSubject[]) => void)[] = [];
    apiImpl.set('projects.subjects.list', (() => {
      listCalls++;
      return listCalls === 1
        ? new Promise<ProjectSubject[]>(resolve => { staleGets.push(resolve); })
        : Promise.resolve([...server.serverReg]);
    }) as never);
    apiImpl.set('projects.subjects.replace', server.replace as never);
    apiImpl.set('projects.subjects.moveSession', ((p: string, sid: string, body: unknown) => {
      const chat = sid === listChat.id ? listChat : headerChat;
      const patch = 'release' in (body as object)
        ? { subjectId: null, subjectSource: null }
        : { subjectId: (body as { subjectId: string | null }).subjectId, subjectSource: 'human' };
      return { ...chat, ...patch };
    }) as never);

    await mountOwner(pid, listChat, headerChat);
    // GET#1 ушёл при монтаже — ДО любой записи
    expect(listCalls, 'перечитывание монтажа не отправлено').toBe(1);
    expect(staleGets.length, 'ответ GET#1 не удержан — гонка не смоделирована').toBe(1);

    // «A» из шапки через очередь: PUT#1 ответил — общий источник несёт «Работу»
    await openHeaderSubjectMenu();
    await createSubject('Работа');
    await pressEscape();
    await flush(24);
    expect(server.serverReg.map(s => s.name), 'PUT#1 из шапки не доехал').toContain('Работа');

    // Медленный GET#1 приходит ПОСЛЕ ответа PUT#1 и несёт старый реестр (без «Работы»)
    await act(async () => { staleGets[0]([]); });
    await flush(24);

    // «Б» из списка: следующий PUT строится от базы очереди и обязан нести «Работу»
    await openListSubjectMenu(listChat.name);
    await createSubject('Семья');
    await flush(24);

    const replaceCalls = callsOf('projects.subjects.replace');
    expect(replaceCalls.length, 'PUT не отправлен дважды').toBe(2);
    expect((replaceCalls[1].args[1] as { id?: string; name?: string }[]).map(e => e.name),
      'второй PUT ушёл от устаревшей базы — старый ответ перечитывания затёр slot.fresh')
      .toContain('Работа');
    expect(server.serverReg.map(s => s.name), 'серверный реестр потерял первую тему')
      .toEqual(expect.arrayContaining(['Работа', 'Семья']));
    expect(showToast, 'создание из двух входов не отказывает').not.toHaveBeenCalled();
  });
});