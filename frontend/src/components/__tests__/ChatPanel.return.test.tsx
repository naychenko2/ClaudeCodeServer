// Возврат в тот же чат (K5, M2-S1) со стороны ChatPanel: билет выдаётся в момент
// ухода в экран файла (до вызова хозяина, с якорем и смещением ленты), два ухода —
// последний по ключу, черновик и вложения уход не очищает, на 1280 поведение прежнее.
// Плашка ReturnToChatChip: без билета — ноль плашек, с билетом — тап-цель ≥40,
// подпись без текста черновика, тап — один колбэк, отзыв — плачки нет.
// Гарнизон — как у ChatPanel.branch.test.tsx (linkedom + createRoot + моки сторов)

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { parseHTML } from 'linkedom';

vi.hoisted(() => {
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true, writable: true,
    value: { language: 'ru-RU', onLine: true, userAgent: 'node' },
  });
});

const { window: win, document: doc } = parseHTML('<!doctype html><html><body></body></html>');
const nodeSetTimeout = globalThis.setTimeout.bind(globalThis);
const nodeClearTimeout = globalThis.clearTimeout.bind(globalThis);
Object.assign(win, {
  innerWidth: 360,
  matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {}, addListener: () => {}, removeListener: () => {} }),
  setTimeout: (fn: () => void, ms?: number) => nodeSetTimeout(fn, ms),
  clearTimeout: (id: number) => { nodeClearTimeout(id); },
  requestAnimationFrame: (cb: (t: number) => void) => { cb(0); return 1; },
  cancelAnimationFrame: () => {},
  getSelection: () => null,
});
vi.stubGlobal('window', win);
vi.stubGlobal('document', doc);
vi.stubGlobal('navigator', { language: 'ru-RU', onLine: true, userAgent: 'node' });
vi.stubGlobal('HTMLElement', win.HTMLElement);
vi.stubGlobal('Node', win.Node);
vi.stubGlobal('Event', win.Event);
vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
vi.stubGlobal('IntersectionObserver', class { observe() {} unobserve() {} disconnect() {} });
vi.stubGlobal('requestAnimationFrame', (cb: (t: number) => void) => { cb(0); return 1; });
vi.stubGlobal('cancelAnimationFrame', () => {});
const lsStore: Record<string, string> = {};
vi.stubGlobal('localStorage', {
  length: 0, key: () => null,
  getItem: (k: string) => lsStore[k] ?? null,
  setItem: (k: string, v: string) => { lsStore[k] = v; },
  removeItem: (k: string) => { delete lsStore[k]; },
});
vi.stubGlobal('sessionStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} });
vi.stubGlobal('getComputedStyle', () => ({ overflowY: 'visible', lineHeight: '', font: '', paddingLeft: '0px', paddingRight: '0px', getPropertyValue: () => '' }));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// Геометрия ленты: без неё scrollHeight/scrollTop — undefined, и метрика билета
// не отличалась бы от отсутствия. Accessors прототипа с own-данными по умолчанию 0
for (const [prop, key] of [['scrollHeight', '__scrollHeight'], ['clientHeight', '__clientHeight'], ['scrollTop', '__scrollTop']]) {
  Object.defineProperty(win.HTMLElement.prototype, prop, {
    configurable: true,
    get(this: Record<string, unknown>) { return (this[key] as number) ?? 0; },
    set(this: Record<string, unknown>, v: number) { this[key] = v; },
  });
}

const itemsRef = vi.hoisted(() => ({ v: [] as any[] }));
const tasksRef = vi.hoisted(() => ({ v: [] as any[] }));
const h = vi.hoisted(() => ({
  openFile: vi.fn(),
  openReader: vi.fn(),
  openTask: vi.fn(),
  attachedChange: vi.fn(),
  returnChip: vi.fn(),
}));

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
  const overrides: Record<string, Record<string, (...a: unknown[]) => any>> = {
    chats: { get: () => Promise.resolve(null) },
    tasks: { featuresIndex: () => Promise.resolve({ features: [], chats: {} }), getFeature: () => Promise.resolve(null), listAll: () => Promise.resolve([]) },
    sessions: { list: () => Promise.resolve([]) },
    projects: { list: () => Promise.resolve([]) },
    personas: { list: () => Promise.resolve([]) },
    files: { list: () => Promise.resolve([]) },
  };
  const ns = (group: string, ov: Record<string, (...a: unknown[]) => any>): any => new Proxy({}, {
    get: (_t, prop) => {
      if (prop === 'then' || prop === Symbol.toPrimitive) return undefined;
      const impl = ov[String(prop)] ?? (() => Promise.resolve(null));
      return (...a: unknown[]) => impl(...a);
    },
  });
  const api: any = new Proxy({}, {
    get: (_t, group) => {
      if (group === 'then' || group === Symbol.toPrimitive) return undefined;
      return ns(String(group), overrides[String(group)] ?? {});
    },
  });
  return { api, setGitSessionContext: () => {} };
});

// Stor задач: карточка доклада берёт задачу из него (сетевого запроса в тесте нет).
// Остальные экспорты — настоящие: граф ChatPanel зовёт их, если они ему нужны
vi.mock('../../lib/tasks', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../lib/tasks')>();
  return {
    ...orig,
    useTasks: () => tasksRef.v,
    tasksLoaded: () => true,
    ensureTasksLoaded: () => Promise.resolve(),
  };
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

vi.mock('../../hooks/useSession', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../hooks/useSession')>();
  const real = orig.useSession;
  return { ...orig, useSession: (...a: Parameters<typeof real>) => ({ ...real(...a), items: itemsRef.v, isHistoryLoading: false }) };
});

vi.mock('../../lib/personas', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../lib/personas')>();
  return {
    ...orig,
    usePersonasVersion: () => 0, getPersonaById: () => null,
    getPersonasSnapshot: () => [], ensurePersonasLoaded: () => Promise.resolve(), personaLabel: () => '',
  };
});
vi.mock('../../lib/git', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../lib/git')>();
  return {
    ...orig,
    useGitState: () => ({ status: null, unpushed: [], changedBy: new Map() }),
    ensureGit: () => Promise.resolve(),
    loadUnpushedLog: () => Promise.resolve([]), setActiveSessionForChangedBy: () => {},
  };
});
vi.mock('../../lib/subsystems', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../lib/subsystems')>();
  return { ...orig, SUBSYSTEMS: {}, useSubsystem: () => ({ id: 'x', enabled: false }) };
});
vi.mock('../../lib/subsystems/registry', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../lib/subsystems/registry')>();
  return { ...orig, useSlot: () => [], useSlotItem: () => null };
});
vi.mock('../../lib/offline', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../lib/offline')>();
  return { ...orig, isOnline: () => true, subscribeOnline: () => () => {}, readStoredUserId: () => 'u1' };
});
vi.mock('../../lib/projectCapabilities', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../lib/projectCapabilities')>();
  return {
    ...orig,
    useProjectFeature: (_p: unknown, f: string) => f === 'chatBranch',
    isLocalProject: () => false, featureReason: () => null,
  };
});
vi.mock('../../lib/accountUsage', () => ({
  useAccountUsage: () => null,
  accountSnapshotsFor: () => [],
}));
vi.mock('../../features/home/useHomeSummary', () => ({ useHomeSummary: () => ({ data: null, failed: false }) }));
vi.mock('../../features/projects/useAllProjects', () => ({ useAllProjects: () => [], onProjectIconBackfilled: () => () => {} }));
vi.mock('../../lib/projectActivity', () => ({
  STATUS_COLOR: {}, STATUS_PULSE: {}, foldChatActivity: () => undefined, useChatActivity: () => new Map(), useRootChatActivity: () => new Map(),
}));
vi.mock('../../lib/nav', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../lib/nav')>();
  return { ...orig, navPush: vi.fn() };
});

// Импорт после глобалов и моков: граф ChatPanel не должен читать DOM/сторы до подстановки
const { ChatPanel } = await import('../ChatPanel');
const { ReturnToChatChip } = await import('../chat/ReturnToChatChip');
const cr = await import('../../lib/chatReturn');
const drafts = await import('../../lib/drafts');
import type { ChatItem, Project, Session } from '../../types';

const chatSession = {
  id: 's1', name: 'Лента', mode: 'default', status: 'active', messageCount: 0,
  createdByUserId: 'u1', createdAt: '2026-11-01T00:00:00Z', updatedAt: '2026-11-01T00:00:00Z',
} as Session;
const proj = { id: 'p1', name: 'Проект-Тест' } as Project;

const userMsg = (text: string): ChatItem => ({ kind: 'user_message', text, ts: Date.now() } as ChatItem);
const fileChanged = (path: string): ChatItem => ({ kind: 'file_changed', path, added: 2, removed: 1 } as ChatItem);

// Кликабельный узел по подстроке textContent (обработчик — из __reactProps$)
function clickByText(root: any, part: string): boolean {
  let done = false;
  const walk = (x: any): void => {
    if (done) return;
    if (x.nodeType === 1) {
      const p = Object.keys(x).find(k => k.startsWith('__reactProps'));
      const rp = p ? (x as any)[p] : null;
      const t = x.textContent ?? '';
      if (rp?.onClick && typeof t === 'string' && t.includes(part)) {
        act(() => { rp.onClick({ currentTarget: x }); });
        done = true;
        return;
      }
    }
    for (const c of x.childNodes) walk(c);
  };
  walk(root);
  return done;
}

// Кликабельный <a> с подстрокой в href (обработчик — из __reactProps$)
function findAnchor(root: any, hrefPart: string): any | null {
  let found: any = null;
  const walk = (x: any): void => {
    if (found) return;
    if (x.nodeType === 1) {
      const href = x.getAttribute?.('href') ?? '';
      if (href.includes(hrefPart) && Object.keys(x).some(k => k.startsWith('__reactProps'))) { found = x; return; }
    }
    for (const c of x.childNodes) walk(c);
  };
  walk(root);
  return found;
}

// Клик левой кнопкой без модификаторов: ридер-ссылка перехватывает только чистый
// левый клик (e.button === 0, модификаторы — в браузер), поэтому clickByText
// (только currentTarget) здесь не годится
function clickLikeBrowser(x: any): void {
  const p = Object.keys(x).find(k => k.startsWith('__reactProps'));
  act(() => {
    x[p].onClick({
      currentTarget: x, button: 0, ctrlKey: false, metaKey: false, shiftKey: false, altKey: false,
      preventDefault() {}, stopPropagation() {},
    });
  });
}

function chipsIn(root: any): any[] {
  const out: any[] = [];
  const walk = (x: any): void => {
    if (x.nodeType === 1 && x.getAttribute?.('data-testid') === 'return-to-chat-chip') out.push(x);
    for (const c of x.childNodes) walk(c);
  };
  walk(root);
  return out;
}

async function flush(): Promise<void> {
  for (let i = 0; i < 8; i++) await Promise.resolve();
}

let liveRoot: { unmount: () => void } | null = null;
let liveHost: any = null;

async function renderChatPanel(over: Record<string, unknown> = {}) {
  const host = doc.createElement('div');
  doc.body.appendChild(host);
  liveHost = host;
  const root = createRoot(host as never);
  liveRoot = root;
  await act(async () => {
    root.render(createElement(ChatPanel, {
      session: chatSession,
      project: proj,
      isMobile: true,
      onBack: () => {},
      onChatDeleted: () => {},
      attachedFiles: ['doc.png'],
      onAttachedFilesChange: h.attachedChange,
      onOpenFile: h.openFile,
      ...over,
    } as never));
  });
  await act(async () => { await flush(); });
  return root;
}

async function renderChip(over: Record<string, unknown> = {}) {
  const host = doc.createElement('div');
  doc.body.appendChild(host);
  liveHost = host;
  const root = createRoot(host as never);
  liveRoot = root;
  await act(async () => {
    root.render(createElement(ReturnToChatChip, {
      sessionId: 's1',
      onReturn: h.returnChip,
      ...over,
    } as never));
  });
  return root;
}

beforeEach(() => {
  liveRoot?.unmount();
  liveRoot = null;
  for (const el of Array.from(doc.body.children)) el.remove();
  itemsRef.v = [];
  cr.__test.clearAll();
  drafts.setDraft('s1', '');
  tasksRef.v = [];
  h.openFile.mockClear();
  h.openReader.mockClear();
  h.openTask.mockClear();
  h.attachedChange.mockClear();
  h.returnChip.mockClear();
});

describe('K5 · issue — билет выдаётся при уходе из чата', () => {
  it('тап по изменённому файлу: проп вызван, билет с якорем и областью проекта на месте', async () => {
    itemsRef.v = [userMsg('вопрос'), fileChanged('docs/route.md')];
    drafts.setDraft('s1', 'А если пойдём от причала?');
    const root = await renderChatPanel();
    const clicked = clickByText(liveHost, 'route.md');
    expect(clicked, 'кликабельная строка файла найдена').toBe(true);
    // Хозяин экрана получил свой вызов — уход состоялся
    expect(h.openFile).toHaveBeenCalledWith('docs/route.md', 's1');
    // Билет выдан ДО ухода: тот же чат, проектная область, источник project
    const t = cr.findReturnTicket('s1');
    expect(t).not.toBeNull();
    expect(t!.scope).toBe('project:p1');
    expect(t!.source).toBe('project');
    // Якорь — верхний видимый элемент ленты (в linkedom вся геометрия нулевая —
    // это элемент с индексом 0, реплика «вопрос»); смещение — scrollTop ленты
    expect(t!.anchorMessageId).toMatch(/^\d+$/);
    expect(t!.scrollOffset).toBeTypeOf('number');
    // Черновик и вложения уход не очищает: «экран, открытый из чата, черновик
    // не очищает» — контракт K5
    expect(drafts.getDraft('s1')).toBe('А если пойдём от причала?');
    expect(h.attachedChange, 'вложения не сняты').not.toHaveBeenCalled();
  });

  // Доработка ревью 6069d52e: пути «ридер» и «задача» раньше не кликались — снятие
  // выдачи в обёртках onOpenReader/onOpenTaskAside (ChatPanel.tsx:395-408) не
  // краснило ни один тест. Теперь клик настоящий: по ридер-ссылке и по строке
  // задачи (карточка доклада «Открыть задачу»), и билет проверяется на месте
  it('клик по ридер-ссылке в ленте: хозяин получил url, билет с областью проекта выдан', async () => {
    itemsRef.v = [userMsg('[статья](https://example.com/article)')];
    await renderChatPanel({ onOpenReader: h.openReader });
    expect(cr.findReturnTicket('s1'), 'сам рендер билет не выдаёт').toBeNull();
    const link = findAnchor(liveHost, 'example.com');
    expect(link, 'ридер-ссылка в ленте найдена').not.toBeNull();
    clickLikeBrowser(link!);
    expect(h.openReader).toHaveBeenCalledWith('https://example.com/article');
    const t = cr.findReturnTicket('s1');
    expect(t, 'уход в ридер — тоже уход из чата: билет выдан').not.toBeNull();
    expect(t!.scope).toBe('project:p1');
    expect(t!.source).toBe('project');
  });

  it('клик по строке задачи (доклад): хозяин получил задачу, билет с областью проекта выдан', async () => {
    tasksRef.v = [{ id: 'task-1', projectId: 'p1', title: 'Починить билд', linkedFiles: [] }];
    itemsRef.v = [{
      kind: 'user_message', viaAgent: true, delegationTaskId: 'task-1',
      senderChatName: 'Исполнитель', ts: Date.now(),
      text: '↩ Отчёт по делегированной задаче: Починить билд\n\nСборка зелёная',
    } as ChatItem];
    await renderChatPanel({ onOpenTaskAside: h.openTask });
    expect(cr.findReturnTicket('s1'), 'сам рендер билет не выдаёт').toBeNull();
    expect(clickByText(liveHost, 'Открыть задачу'), 'строка задачи с действием найдена').toBe(true);
    expect(h.openTask).toHaveBeenCalledTimes(1);
    expect((h.openTask.mock.calls[0] as unknown[])[0]).toMatchObject({ id: 'task-1' });
    const t = cr.findReturnTicket('s1');
    expect(t, 'уход к задаче рядом — тоже уход из чата: билет выдан').not.toBeNull();
    expect(t!.scope).toBe('project:p1');
    expect(t!.source).toBe('project');
  });

  // Q0д (дефект 3): хозяин (WorkspacePage) получает функцию выдачи через проп
  // issueReturnSink — путь «шторка → файл» зовёт ЕЁ, замер ленты тот же. Мутация
  // «sink не присваивается при рендере» — кейс краснеет на «функции нет»
  it('issueReturnSink: хозяин получает функцию выдачи — билет с той же областью', async () => {
    const sink: { current: (() => void) | null } = { current: null };
    itemsRef.v = [userMsg('вопрос')];
    await renderChatPanel({ issueReturnSink: sink });
    expect(typeof sink.current, 'функция выдачи не доставлена хозяину').toBe('function');
    sink.current!();
    const t = cr.findReturnTicket('s1');
    expect(t, 'вызов sink не выдал билет').not.toBeNull();
    expect(t!.scope).toBe('project:p1');
    expect(t!.source).toBe('project');
    // Якорь и смещение — тем же замером, что у уходов из ленты
    expect(t!.anchorMessageId).toMatch(/^\d+$/);
    expect(t!.scrollOffset).toBeTypeOf('number');
  });

  it('два ухода — последний билет по ключу хозяина', async () => {
    itemsRef.v = [userMsg('вопрос'), fileChanged('docs/route.md')];
    const root = await renderChatPanel();
    clickByText(liveHost, 'route.md');
    const first = cr.findReturnTicket('s1');
    clickByText(liveHost, 'route.md');
    const second = cr.findReturnTicket('s1');
    expect(second).not.toBeNull();
    expect(second!.generation).toBeGreaterThan(first!.generation);
    // Прежний билет уже не текущий — позднее применение отбросится
    expect(cr.isTicketCurrent(first!)).toBe(false);
    expect(cr.isTicketCurrent(second!)).toBe(true);
  });

  it('без проекта — область personal и источник hub', async () => {
    itemsRef.v = [userMsg('вопрос'), fileChanged('docs/route.md')];
    const root = await renderChatPanel({ project: undefined });
    clickByText(liveHost, 'route.md');
    const t = cr.findReturnTicket('s1');
    expect(t!.scope).toBe('personal');
    expect(t!.source).toBe('hub');
  });

  it('1280: поведение прежнее — проп вызван, билет выдан, плашек в чате нет', async () => {
    (win as any).innerWidth = 1280;
    try {
      itemsRef.v = [userMsg('вопрос'), fileChanged('docs/route.md')];
      await renderChatPanel({ isMobile: false });
      expect(clickByText(liveHost, 'route.md')).toBe(true);
      expect(h.openFile).toHaveBeenCalledWith('docs/route.md', 's1');
      expect(cr.findReturnTicket('s1')).not.toBeNull();
      // В самой ленте чата плашки возврата нет: она живёт на экранах-владельцах
      expect(chipsIn(liveHost)).toHaveLength(0);
    } finally {
      (win as any).innerWidth = 360;
    }
  });
});

describe('K5 · ReturnToChatChip — плашка возврата', () => {
  it('без билета — 0 плашек: «без чата нет ложного возврата»', async () => {
    await renderChip();
    expect(chipsIn(liveHost)).toHaveLength(0);
  });

  it('с билетом и черновиком: тап-цель ≥40, подпись общая, текста черновика нет', async () => {
    cr.issueReturnTicket({ sessionId: 's1', scope: 'personal', source: 'hub', anchorMessageId: '3', scrollOffset: 120 });
    drafts.setDraft('s1', 'А если пойдём от причала?');
    await renderChip();
    const chips = chipsIn(liveHost);
    expect(chips).toHaveLength(1);
    const chip = chips[0];
    // Тап-цель: минимум 40px (гайдлайн «тач-цели не меньше 40px», порог ui_probe 40)
    expect(parseFloat(chip.style.minHeight)).toBeGreaterThanOrEqual(40);
    // Подпись ведёт к недописанной реплике, но сам текст — только факт наличия
    expect(chip.textContent).toContain('К недописанной реплике');
    expect(chip.textContent).not.toContain('причал');
    expect(chip.getAttribute('aria-label')).toBe('К недописанной реплике');
  });

  it('с билетом без черновика: подпись «Вернуться в чат»', async () => {
    cr.issueReturnTicket({ sessionId: 's1', scope: 'personal', source: 'hub' });
    await renderChip();
    const chips = chipsIn(liveHost);
    expect(chips).toHaveLength(1);
    expect(chips[0].textContent).toContain('Вернуться в чат');
  });

  it('тап: ровно один вызов onReturn, билет не гасится плашкой', async () => {
    cr.issueReturnTicket({ sessionId: 's1', scope: 'personal', source: 'hub' });
    await renderChip();
    const chip = chipsIn(liveHost)[0];
    const p = Object.keys(chip).find(k => k.startsWith('__reactProps'));
    act(() => { (chip as any)[p].onClick({}); });
    expect(h.returnChip).toHaveBeenCalledTimes(1);
    // Погашение — работа потребителя (useChatScroll), не плашки: билет ещё жив
    expect(cr.findReturnTicket('s1')).not.toBeNull();
  });

  it('отзыв при потере прав: плачка нет, чужой текст не показан', async () => {
    cr.issueReturnTicket({ sessionId: 's1', scope: 'personal', source: 'hub' });
    drafts.setDraft('s1', 'А если пойдём от причала?');
    await renderChip();
    expect(chipsIn(liveHost)).toHaveLength(1);
    cr.revokeReturnTickets();
    // Перерендер после отзыва: билет сброшен — плачки нет
    liveRoot!.unmount();
    await renderChip();
    expect(chipsIn(liveHost)).toHaveLength(0);
    expect(drafts.getDraft('s1'), 'черновик своего чат не теряет из-за отзыва билета').toBe('А если пойдём от причала?');
  });
});