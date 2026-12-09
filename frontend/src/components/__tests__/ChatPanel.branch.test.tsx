// Ч1д (Major 1): ветвление — только по явному тапу «Ветка чата». Прежний код передавал
// в шапку IIFE `onBranchChat ?? (() => {...})()`: правая часть `??` вычислялась на рендере,
// когда владелец экрана не передал onBranchChat (так передают ChatsPage и WorkspacePage),
// и при фиче ChatBranch + user-реплика в ленте открытие чата само уходило в api.chats.branch.
// Фикс: передаётся функция без вызова. Проба ниже.
// Harness — объединение ChatPanel.feedDays.test.tsx и ChatHeaderMobile.test.tsx.
//
// Проба: (1) рендер с репликой и без onBranchChat — api.chats.branch не вызван;
// (2) тап по пункту «Ветка чата» шторки «⋯» — branch ровно один; (3) нейтральная проба
// R-шага — карман по тапу на название открывается (правка карман не трогает, зелёная
// и до, и после). Мутация «вернуть ()» (исходный IIFE) — (1) и (2) краснеют.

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
vi.stubGlobal('localStorage', { getItem: (k: string) => lsStore[k] ?? null, setItem: (k: string, v: string) => { lsStore[k] = v; }, removeItem: (k: string) => { delete lsStore[k]; } });
vi.stubGlobal('sessionStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} });
vi.stubGlobal('getComputedStyle', () => ({ overflowY: 'visible', lineHeight: '', font: '', paddingLeft: '0px', paddingRight: '0px', getPropertyValue: () => '' }));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const itemsRef = vi.hoisted(() => ({ v: [] as any[] }));
const h = vi.hoisted(() => ({
  branch: vi.fn(() => Promise.resolve({ chatId: 'br-1', projectId: null, draft: null })),
  navPush: vi.fn(),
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
    chats: { get: () => Promise.resolve(null), branch: h.branch },
    // Пустой КОРРЕКТНЫЙ индекс: null-ответ стор кладёт как запись проекта,
    // и featureOf падает на index.chats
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
  return { ...orig, useSession: (...a: Parameters<typeof real>) => ({ ...real(...a), items: itemsRef.v }) };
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
// Шапка настоящая (тап по пункту «Ветка чата» — часть пробы): её данные — подменные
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
  return { ...orig, navPush: h.navPush };
});

// Импорт после глобалов и моков: граф ChatPanel не должен читать DOM/сторы до подстановки
const { ChatPanel } = await import('../ChatPanel');
import type { ChatItem, Project, Session } from '../../types';

const chatSession = {
  id: 's1', name: 'Лента', mode: 'default', status: 'active', messageCount: 0,
  createdByUserId: 'u1', createdAt: '2026-11-01T00:00:00Z', updatedAt: '2026-11-01T00:00:00Z',
} as Session;
const proj = { id: 'p1', name: 'Проект-Тест' } as Project;

const pocketData = () => ({
  projectName: 'Проект-Тест',
  projectId: 'p1',
  sessions: [chatSession],
  features: [],
  onSelectChat: () => {},
  onNewChat: () => {},
  onAllChats: () => {},
});

const userMsg = (text: string): ChatItem => ({ kind: 'user_message', text, ts: Date.now() } as ChatItem);

// Все узлы с data-testid — обходом от контейнера (шторки и карман — порталы в body)
function findAll(root: any, testid: string): any[] {
  const out: any[] = [];
  const walk = (x: any): void => {
    if (x.nodeType === 1 && x.getAttribute('data-testid') === testid) out.push(x);
    for (const c of x.childNodes) walk(c);
  };
  walk(root);
  return out;
}
// Узел по подстроке атрибута — чтение через getAttribute (в linkedom attributes[attr] пуст)
function findAttr(root: any, attr: string, value: string): any {
  let hit: any = null;
  const walk = (x: any): void => {
    if (hit) return;
    const a = typeof x.getAttribute === 'function' ? x.getAttribute(attr) : null;
    if (typeof a === 'string' && a.includes(value)) { hit = x; return; }
    for (const c of x.childNodes) walk(c);
  };
  walk(root);
  return hit;
}
// Кликабельный узел по точному тексту (строки шторки: текстовые спаны-дети)
function findByText(root: any, part: string): any {
  let hit: any = null;
  const walk = (x: any): void => {
    if (hit) return;
    if (x.nodeType === 1) {
      const p = Object.keys(x).find(k => k.startsWith('__reactProps'));
      const rp = p ? (x as any)[p] : null;
      const t = (x.textContent ?? '');
      if (rp?.onClick && t === part) { hit = x; return; }
    }
    for (const c of x.childNodes) walk(c);
  };
  walk(root);
  return hit;
}
// Клик по узлу: обработчик из __reactProps$
function clickOn(n: any): void {
  const p = Object.keys(n).find(k => k.startsWith('__reactProps'));
  const rp = p ? (n as any)[p] : null;
  expect(rp?.onClick, `обработчик на месте: ${String(n?.getAttribute?.('data-testid'))}`).toBeTypeOf('function');
  act(() => { (rp as any).onClick({}); });
}
// Дать обещаниям сесть (микротаски мока без реальных таймеров)
async function flush(): Promise<void> {
  for (let i = 0; i < 8; i++) await Promise.resolve();
}
let liveRoot: { unmount: () => void } | null = null;

async function renderChatPanel(over: Record<string, unknown> = {}) {
  const host = doc.createElement('div');
  host.id = 'root';
  doc.body.appendChild(host);
  const root = createRoot(host as never);
  liveRoot = root;
  await act(async () => {
    root.render(createElement(ChatPanel, {
      session: chatSession,
      project: proj,
      isMobile: true,
      onBack: () => {},
      onChatDeleted: () => {},
      attachedFiles: [],
      onAttachedFilesChange: () => {},
      ...over,
    } as never));
  });
  await act(async () => { await flush(); });
  return root;
}

describe('Ч1д: ветвление — только по явному тапу «Ветка чата»', () => {
  beforeEach(() => {
    liveRoot?.unmount();
    liveRoot = null;
    for (const el of Array.from(doc.querySelectorAll('#root'))) el.remove();
    itemsRef.v = [];
    h.branch.mockClear();
    h.navPush.mockClear();
  });

  it('(1) рендер ChatPanel с репликой и без onBranchChat — api.chats.branch не вызван', async () => {
    itemsRef.v = [userMsg('вопрос')];
    await renderChatPanel();
    // Оседание промисов после рендера: ветка с плохой реализацией ушла бы отсюда
    await flush();
    expect(h.branch, 'открытие чата само не ветвит').not.toHaveBeenCalled();
    expect(h.navPush, 'и навигации нет').not.toHaveBeenCalled();
  });

  it('(2) тап по пункту «Ветка чата» шторки «⋯» — branch ровно один', async () => {
    itemsRef.v = [userMsg('вопрос')];
    await renderChatPanel({ pocket: pocketData() });
    // Шторка «⋯» — постоянная кнопка ряда мобильной шапки
    const menu = findAttr(doc.body, 'aria-label', 'Ещё действия');
    expect(menu, 'кнопка «⋯» на месте').toBeTruthy();
    clickOn(menu);
    // Пункт «Ветка чата» — строка шторки-портала в body
    const item = findByText(doc.body, 'Ветка чата');
    expect(item, 'пункт «Ветка чата» в шторке').toBeTruthy();
    clickOn(item);
    await flush();
    expect(h.branch, 'тап — одна ветка').toHaveBeenCalledTimes(1);
    expect(h.branch.mock.calls[0]?.[0], 'ветка от своего чата').toBe('s1');
    expect(h.navPush, 'ветка навигирует').toHaveBeenCalledTimes(1);
  });

  it('(3) карман по тапу на название открывается — правка IIFE карман не трогает', async () => {
    itemsRef.v = [userMsg('вопрос')];
    await renderChatPanel({ pocket: pocketData() });
    // Название-карман: тач-зона «Соседние чаты» в ряду шапки
    const zone = findAttr(doc.body, 'aria-label', 'Соседние чаты');
    expect(zone, 'тач-зона названия на месте').toBeTruthy();
    clickOn(zone);
    expect(findAll(doc.body, 'pocket').length, 'карман ChatPocket открыт').toBe(1);
    // Нейтральная проба на исходном IIFE тоже зелёная: карман не зависит от ветки
  });
});

