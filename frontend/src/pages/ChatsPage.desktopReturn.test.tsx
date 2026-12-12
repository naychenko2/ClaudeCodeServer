// Блокер 1 (доработка E1д, вердикт 5da70ed9): десктоп 1280 и билет возврата.
//
// Сценарий регресса: открыт чат A → уход в чат B (выбор в сайдбаре выдаёт билет
// ухода из A) → «назад» браузера (popstate — билет не выдаёт и старый не
// перетирает) → A перемонтируется. На десктопе mobileChatBoxRef не прикреплён,
// замер пуст, и прежний код выдавал билет БЕЗ якоря и смещения: потребитель
// (useChatScroll, fire=true при монтировании) ставил scrollTop = 0 и гасил
// билет — чат открывался в НАЧАЛЕ ленты вместо конца.
//
// Сторож: на 1280, БЕЗ заглушки ChatPanel (настоящий ChatPanel + настоящий
// useChatScroll), уход и возврат «назад» оставляют ленту в конце; билет на
// десктопе не выдаётся вовсе. Мутация: снять гейт isMobile в issuePersonalReturn
// (ChatsPage.tsx) → оба утверждения теста краснеют.
//
// Гарнизон: linkedom + createRoot (как у ChatPanel.return.test.tsx — там
// проверялся настоящий ChatPanel), моки сторов и api — как у
// ChatsPage.mobilePanels.test.tsx. Геометрия ленты — ненул defaults на прототипе
// (scrollHeight 1000, clientHeight 500): ChatPanel перемонтируется по key при
// смене чата, его скроллер — новый узел, и конец ленты обязан быть ненулевой
// позицией, иначе «в конце» неотличимо от бага «в нуле».

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { parseHTML } from 'linkedom';
import type { Session } from '../types';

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
  innerWidth: 1280,
  // getNav читает history.state; в linkedom-овском window истории нет — снимок
  // пуст (null), ChatsPage берёт открытый чат из localStorage
  history: { state: null, pushState: () => { }, replaceState: () => { }, back: () => { }, forward: () => { }, go: () => { } },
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
// Модули читают хранилища при импорте (chatFilters, chatReadState, panelStackState)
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

// Геометрия ленты: ненул-дефолты на прототипе HTMLElement
const GEOM_END = 1000;
for (const [prop, key, def] of [
  ['scrollHeight', '__scrollHeight', GEOM_END],
  ['clientHeight', '__clientHeight', 500],
  ['scrollTop', '__scrollTop', 0],
] as const) {
  Object.defineProperty(win.HTMLElement.prototype, prop, {
    configurable: true,
    get(this: Record<string, unknown>) { const v = this[key]; return typeof v === 'number' ? v : def; },
    set(this: Record<string, unknown>, v: number) { this[key] = v; },
  });
}

// ── управляемые моки ──
const m = vi.hoisted(() => {
  const listChats = vi.fn(async () => [] as unknown[]);
  const navPush = vi.fn();
  const navReplace = vi.fn();
  return { listChats, navPush, navReplace, mobile: { value: false } };
});
const itemsRef = vi.hoisted(() => ({ v: [] as unknown[] }));
const slotDefs = vi.hoisted(() => ({ v: [] as unknown[] }));

// api: список чатов сторожится; остальное — пустые ответы ( deep Proxy)
function makeApiProxy(): unknown {
  const target = function () { return Promise.resolve([]); };
  return new Proxy(target, {
    get: (_t, prop) => {
      if (prop === Symbol.toPrimitive) return () => '';
      if (prop === 'then') return undefined;
      if (prop === 'chats') {
        return new Proxy({}, { get: (_c, p) => (p === 'list' ? m.listChats : makeApiProxy()) });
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
      return makeApiProxy();
    },
    apply: () => Promise.resolve([]),
  });
}
vi.mock('../lib/api', () => ({ api: makeApiProxy() }));

vi.mock('../lib/signalr', () => {
  const sub = () => () => { };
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

vi.mock('../lib/breakpoints', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/breakpoints')>();
  return {
    ...actual,
    useIsMobile: () => m.mobile.value,
    useWindowWidth: () => (m.mobile.value ? 360 : 1280),
  };
});

// nav: getNav/NAV_CHANGE_EVENT настоящие (ChatsPage читает history.state),
// переходы — счётчики
vi.mock('../lib/nav', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../lib/nav')>();
  return { ...orig, navPush: m.navPush, navReplace: m.navReplace };
});

// Лента настоящего ChatPanel: items подаются стобом useSession (как у
// ChatPanel.return.test.tsx) — сам ChatPanel НЕ заглушён
vi.mock('../hooks/useSession', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../hooks/useSession')>();
  const real = orig.useSession;
  return { ...orig, useSession: (...a: Parameters<typeof real>) => ({ ...real(...a), items: itemsRef.v, isHistoryLoading: false }) };
});

vi.mock('../lib/personas', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../lib/personas')>();
  return { ...orig, usePersonasVersion: () => 0, getPersonasSnapshot: () => [], ensurePersonasLoaded: () => Promise.resolve() };
});
vi.mock('../lib/git', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../lib/git')>();
  return { ...orig, useGitState: () => ({ status: null, unpushed: [], changedBy: new Map() }), ensureGit: () => Promise.resolve(), loadUnpushedLog: () => Promise.resolve([]), setActiveSessionForChangedBy: () => { } };
});
vi.mock('../lib/offline', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../lib/offline')>();
  return { ...orig, isOnline: () => true, readStoredUserId: () => 'u1' };
});
vi.mock('../lib/projectCapabilities', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../lib/projectCapabilities')>();
  return { ...orig, useProjectFeature: (_p: unknown, f: string) => f === 'chatBranch', isLocalProject: () => false, featureReason: () => null };
});
vi.mock('../lib/accountUsage', () => ({ useAccountUsage: () => null, accountSnapshotsFor: () => [] }));
vi.mock('../features/home/useHomeSummary', () => ({ useHomeSummary: () => ({ data: null, failed: false }) }));
vi.mock('../features/projects/useAllProjects', () => ({ useAllProjects: () => [], onProjectIconBackfilled: () => () => { } }));
vi.mock('../lib/projectActivity', () => ({
  STATUS_COLOR: {}, STATUS_PULSE: {}, foldChatActivity: () => undefined, useChatActivity: () => new Map(), useRootChatActivity: () => new Map(),
}));
vi.mock('../lib/subsystems/registry', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../lib/subsystems/registry')>();
  return { ...orig, useSlot: () => slotDefs.v, useSlotItem: () => null };
});
vi.mock('../features/localModel/useLocalModelWatcher', () => ({ useLocalModelWatcher: () => { } }));

// Импорт после глобалов и моков
const { ChatsPage } = await import('./ChatsPage');
const cr = await import('../lib/chatReturn');

// ── фикстуры ──
const chatA = {
  id: 'chatA', name: 'Личный А', mode: 'default', status: 'finished', messageCount: 0,
  createdByUserId: 'u1', createdAt: '2026-12-01T10:00:00Z', updatedAt: '2026-12-01T10:00:00Z', origin: 'manual',
} as unknown as Session;
const chatB = {
  id: 'chatB', name: 'Личный Б', mode: 'default', status: 'finished', messageCount: 2,
  createdByUserId: 'u1', createdAt: '2026-12-01T11:00:00Z', updatedAt: '2026-12-01T11:00:00Z', origin: 'manual',
} as unknown as Session;
const AUTH_USER = { id: 'u1', role: 'user', name: 'user' } as never;

/* eslint-disable @typescript-eslint/no-explicit-any */
async function flush(): Promise<void> {
  await act(async () => { await new Promise(r => nodeSetTimeout(r, 0)); });
}

// Кликабельный узел по подстроке textContent (обработчик — из __reactProps$)
function clickByContain(container: any, part: string): boolean {
  let done = false;
  const walk = (x: any): void => {
    if (done) return;
    if (x.nodeType === 1) {
      const k = Object.keys(x).find(kk => kk.startsWith('__reactProps'));
      const rp = k ? x[k] : null;
      const t = x.textContent ?? '';
      if (rp?.onClick && typeof t === 'string' && t.includes(part)) {
        act(() => { rp.onClick({ currentTarget: x, preventDefault() { }, stopPropagation() { } }); });
        done = true;
        return;
      }
    }
    for (const c of x.childNodes ?? []) walk(c);
  };
  walk(container);
  return done;
}

// Скроллер ленты настоящего ChatPanel (data-selection-scope="chat")
function findScroller(): any | null {
  let hit: any = null;
  const walk = (x: any): void => {
    if (hit) return;
    if (x.nodeType === 1 && x.getAttribute?.('data-selection-scope') === 'chat') { hit = x; return; }
    for (const c of x.childNodes ?? []) walk(c);
  };
  walk(doc.body);
  return hit;
}
function top(): number {
  const s = findScroller();
  if (!s) return -1;
  return s.scrollTop;
}

// «Назад» браузера: popstate со снимком навигации (ChatsPage.onPop читает e.state;
// билет не выдаётся и старый не перетирается — ровно этот путь и ломал десктоп)
function popBack(chatId: string): void {
  const e = new win.Event('popstate');
  (e as unknown as { state: unknown }).state = { screen: 'chats', chatId };
  act(() => { win.dispatchEvent(e); });
}

let liveRoot: { unmount: () => void } | null = null;
async function mountChats(openId: string) {
  act(() => { liveRoot?.unmount(); });
  liveRoot = null;
  lsStore.cc_open_chat = openId;
  m.listChats.mockImplementation(async () => [chatA, chatB]);
  const host = doc.createElement('div');
  doc.body.appendChild(host);
  const root = createRoot(host as never);
  liveRoot = root;
  await act(async () => { root.render(createElement(ChatsPage, { auth: AUTH_USER, onLogout: () => { }, onHubTab: () => { } })); });
  await flush();
  return root;
}

beforeEach(() => {
  act(() => { liveRoot?.unmount(); });
  liveRoot = null;
  for (const el of Array.from(doc.body.children)) el.remove();
  for (const k of Object.keys(lsStore)) delete lsStore[k];
  cr.__test.clearAll();
  itemsRef.v = [];
  slotDefs.v = [];
  m.navPush.mockClear();
  m.navReplace.mockClear();
  m.mobile.value = false; // десктоп 1280
});

afterEach(() => {
  act(() => { liveRoot?.unmount(); });
  liveRoot = null;
  vi.unstubAllGlobals();
});

describe('Блокер 1 (E1д, вердикт 5da70ed9) · десктоп 1280: билет не двигает ленту', () => {
  it('уход в другой чат и возврат «назад» (popstate) оставляют ленту в конце, а не в начале', async () => {
    itemsRef.v = [
      { kind: 'user_message', text: 'вопрос', ts: Date.now() },
      { kind: 'user_message', text: 'ответ', ts: Date.now() },
    ];
    await mountChats('chatA');
    // ChatPanel настоящий (без заглушки): лента смонтирована, геометрия
    // ненул-defaults — чат открыт в конце ленты
    expect(findScroller(), 'лента настоящего ChatPanel в DOM').not.toBeNull();
    expect(top(), 'чат A открыт в конце ленты').toBe(GEOM_END);
    // Уход в чат B (выбор в сайдбаре): на десктопе замер пуст — билет NOT
    // выдаётся вовсе (гейт isMobile в issuePersonalReturn)
    expect(clickByContain(doc.body, 'Личный Б'), 'переход в chatB из сайдбара').toBe(true);
    await flush();
    expect(cr.listReturnTickets(), 'десктоп: билет не выдан').toHaveLength(0);
    // «Назад» браузера: popstate — билет не выдаётся и старый не перетирается;
    // чат A перемонтируется. Лента остаётся в конце (без билета она открывается
    // в конце; прежний код ставил 0 билетом без якоря)
    popBack('chatA');
    await flush();
    expect(top(), 'лента в конце, а не в начале').toBe(GEOM_END);
  });
});