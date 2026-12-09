// Ч1д (Major 2): статус хода другого чата не попадает в шапку. Затравочный эффект
// useMobileTurn (isWaiting ленты) имел deps [enabled, isWaiting] без sessionId: при
// переключении A→B, когда оба «думают» (isWaiting не меняется), эффект не перезапускался,
// и затравка хода A (стартовала раньше) переезжала в B со старым временем «думает · 0:42».
// Кейс вердикта «A идёт → B не думает» на прежнем коде самочинился else-веткой затравки
// (isWaiting true→false перезапускает эффект и снимает статус) — включён как соседний
// регрессионный; краснитель — сценарий «оба идут».
// Мутация «убрать sessionId из deps» — краснитель краснеет.
//
// Окружение — node + fakeDom (тот же harness, что ChatHeaderMobile.test.tsx),
// часы — vi.useFakeTimers.
import { act, createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// ToolbarOverflowMenu читает getComputedStyle предков — стаб как в ChatHeaderMobile
vi.stubGlobal('getComputedStyle', () => ({ overflowY: 'visible', lineHeight: '', font: '', paddingLeft: '0px', paddingRight: '0px', getPropertyValue: () => '' }));

const h = vi.hoisted(() => ({ deleteChat: vi.fn(() => Promise.resolve(null)) }));
vi.mock('../../../lib/api', () => {
  const deep = (): any => {
    const fn: any = () => Promise.resolve(null);
    return new Proxy(fn, {
      get: (_t, prop) => {
        if (prop === 'then' || prop === Symbol.toPrimitive || prop === Symbol.iterator) return undefined;
        if (prop === 'catch' || prop === 'finally') return () => Promise.resolve(null);
        return deep();
      },
      apply: () => Promise.resolve(null),
    });
  };
  const ns = (): any => new Proxy({}, {
    get: (_t, prop) => {
      if (prop === 'then' || prop === Symbol.toPrimitive) return undefined;
      const impl = deep();
      return (..._a: unknown[]) => impl(..._a);
    },
  });
  const api: any = new Proxy({}, {
    get: (_t, group) => {
      if (group === 'then' || group === Symbol.toPrimitive) return undefined;
      return ns();
    },
  });
  return { api, setGitSessionContext: () => {} };
});
// Стор аккаунта провайдера — не предмет теста (useSyncExternalStore без server snapshot)
vi.mock('../../../lib/accountUsage', () => ({
  useAccountUsage: () => null,
  accountSnapshotsFor: () => [],
}));
// Живые подписки: onMessage — КОЛЛЕКТОР слушателей, чтобы тест разыграл события хода
const sig = vi.hoisted(() => ({ listeners: [] as ((m: unknown) => void)[] }));
vi.mock('../../../lib/signalr', () => {
  const sub = () => () => {};
  const act2 = () => Promise.resolve();
  return {
    __esModule: true,
    onMessage: (cb: (m: unknown) => void) => {
      sig.listeners.push(cb);
      return () => { sig.listeners = sig.listeners.filter(l => l !== cb); };
    },
    onReconnected: sub, onFilesChanged: sub, onPreviewMessage: sub,
    onLocalModelMessage: sub, onGitStatusChanged: sub, onAgentHubMessage: sub,
    joinProject: act2, leaveProject: act2, joinSession: act2, leaveSession: act2,
    joinUser: act2, leaveUser: act2, sendMessage: act2, respondPermission: act2,
    interruptSession: act2, compactSession: act2, answerQuestion: act2, respondPlan: act2,
    respondTeamPlan: act2, respondTeamEscalation: act2, setMode: act2, resetConnection: act2,
    joinPreviewLog: act2, leavePreviewLog: act2,
  };
});
// Офлайн-слой — без хранилища (readStoredUserId для гейтов прав)
vi.mock('../../../lib/offline', () => ({
  __esModule: true,
  request: () => Promise.resolve(null),
  readStoredToken: () => 'tok',
  cachedToken: () => 'tok',
  invalidateTokenCache: () => {},
  onPassiveEvict: () => () => {},
  parseFileContentCacheKey: () => null,
  readStoredUserId: () => 'u1',
}));
vi.mock('../../../lib/projectActivity', () => ({
  STATUS_COLOR: {}, STATUS_PULSE: {}, foldChatActivity: () => undefined, useChatActivity: () => new Map(), useRootChatActivity: () => new Map(),
}));
vi.mock('../../../features/home/useHomeSummary', () => ({ useHomeSummary: () => ({ data: null, failed: false }) }));
vi.mock('../../../features/projects/useAllProjects', () => ({ useAllProjects: () => [], onProjectIconBackfilled: () => () => {} }));
import { installFakeDom, findNodeByAttr, mount, reactProps, textNodes, uninstallFakeDom } from './fakeDom';
import { ChatHeaderBar, type CostStats, type FalCostStats } from '../ChatHeaderBar';
import type { ChatItem, Project, Session } from '../../../types';

const sessionA = {
  id: 's-a', mode: 'default', status: 'active', messageCount: 0,
  createdByUserId: 'u1', createdAt: '2026-11-01T00:00:00Z', updatedAt: '2026-11-01T00:00:00Z',
} as Session;
const sessionB = { ...sessionA, id: 's-b' } as Session;
const project = { id: 'p-turn', name: 'Проект-Тест' } as Project;

const cost: CostStats = { cost: 0, input: 0, output: 0, cacheRead: 0, cacheCreate: 0, turns: 0, results: 0 };
const falCost: FalCostStats = { total: 0, count: 0, byModel: new Map() };
const glifCost = { count: 0, credits: 0, hasCredits: false, byType: new Map() };

const userMsg = { kind: 'user_message', text: 'вопрос' } as ChatItem;

const base = {
  session: sessionA,
  hasMessages: false,
  online: true,
  cost, falCost, glifCost,
  rateWindows: [],
  ctxEstimate: { window: 200000, fresh: false, level: 'normal' as const },
  isWaiting: false,
  isCompacting: false,
  canCompact: false,
  onCompact: () => {},
};

// Все узлы с data-testid (шторки — порталы в body)
function findAllNodes(container: any, testid: string): any[] {
  const out: any[] = [];
  const walk = (x: any): void => {
    if (x.nodeType === 1 && x.getAttribute('data-testid') === testid) out.push(x);
    for (const c of x.childNodes) walk(c);
  };
  walk(container);
  return out;
}
function mountHeader(over: Record<string, unknown>) {
  const { root, container } = mount(createElement(ChatHeaderBar, { ...base, isMobile: true, project, persona: null, ...over } as never));
  return { root, container };
}

let consoleErrors: string[] = [];
let realError: (...a: unknown[]) => void;

beforeEach(() => {
  vi.useFakeTimers();
  installFakeDom();
  (globalThis as { window?: { innerWidth?: number } }).window!.innerWidth = 360;
  realError = console.error;
  consoleErrors = [];
  console.error = (...a: unknown[]) => {
    const msg = String(a[0] ?? '');
    if (!msg.startsWith('Warning: An update to')) consoleErrors.push(msg);
  };
});

afterEach(() => {
  expect(consoleErrors.join('\n')).toBe('');
  console.error = realError;
  vi.useRealTimers();
  vi.restoreAllMocks();
  sig.listeners = [];
  uninstallFakeDom();
});

describe('Ч1д: статус хода другого чата не попадает в шапку', () => {
  it('к1д · смена sessionId A→B: у B хода нет — «думает» не показывается', () => {
    // A идёт: затравка поднимает статус «думает · 0:00»
    const h = mountHeader({ session: sessionA, isWaiting: true });
    expect(findAllNodes(h.container, 'chat-mobile-turn').length, 'статус A поднят').toBe(1);
    // Переключение на B (не думает) — тем же инстансом шапки (карман/свитчер не перемонтируют её)
    act(() => { h.root.render(createElement(ChatHeaderBar, { ...base, isMobile: true, project, persona: null, session: sessionB, isWaiting: false } as never)); });
    expect(findAllNodes(h.container, 'chat-mobile-turn').length, 'чужой ход не переезжает в B').toBe(0);
    act(() => { h.root.unmount(); });
  });

  it('к2д · смена sessionId A→B, оба «думают»: статус B — с нуля, время A не переезжает', () => {
    const h = mountHeader({ session: sessionA, isWaiting: true });
    // Ход A идёт 42 секунды
    act(() => { vi.advanceTimersByTime(42000); });
    expect(textNodes(findAllNodes(h.container, 'chat-mobile-turn')[0]).join(''), 'у A 42 с').toBe('думает · 0:42');
    // Переключение на B, который тоже идёт: isWaiting не меняется — прежний эффект
    // не перезапускался, затравка A переезжала в B. Фикс обязан перезасеять с нуля
    act(() => { h.root.render(createElement(ChatHeaderBar, { ...base, isMobile: true, project, persona: null, session: sessionB, isWaiting: true } as never)); });
    expect(findAllNodes(h.container, 'chat-mobile-turn').length, 'статус в B показан').toBe(1);
    expect(textNodes(findAllNodes(h.container, 'chat-mobile-turn')[0]).join(''), 'отсчёт B — свой ноль, не 42 с A').toBe('думает · 0:00');
    // Тик секундомера B — от своего нуля: «думает · 0:01», не «0:43»
    act(() => { vi.advanceTimersByTime(1000); });
    expect(textNodes(findAllNodes(h.container, 'chat-mobile-turn')[0]).join('')).toBe('думает · 0:01');
    act(() => { h.root.unmount(); });
  });
});

