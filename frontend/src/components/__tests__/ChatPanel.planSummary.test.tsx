// R-Ш2 3: сводная плашка на 360 («план N/M») вычисляется в ChatPanel из taskTodos
// (ChatPanel.tsx: planSummary), а прежний тест подавал готовую строку фикстурой в
// ChatItemView — мутация «всегда выполнено N/N» не краснела ни у чего. Здесь лента
// строится реальными TodoWrite-пачками через ChatPanel: 1 выполнено из 2 → на мобиле
// ровно одна сводная плашка с «план 1/2».
//
// Окружение — node + linkedom, harness тот же, что у ChatPanel.feedDays.test.tsx;
// мобильность — mock useIsMobile (образец ChatItemView.test.ts).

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
  matchMedia: () => ({ matches: true, addEventListener: () => {}, removeEventListener: () => {}, addListener: () => {}, removeListener: () => {} }),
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
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// Лента, которую показывает ChatPanel: подменяем items на выходе useSession —
// тест строит конкретную ленту (образец К9g в ChatPanel.childEmpty.test.tsx)
const itemsRef = vi.hoisted(() => ({ v: [] as any[] }));

vi.mock('../../lib/defaultPersona', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../lib/defaultPersona')>();
  return { ...orig, useMe: () => ({ userId: 'u1', isChild: false }) as never };
});

// Мобильная раскладка — управляемый флаг (образец TodoPlanCard.test.ts / ChatItemView.test.ts):
// сводная плашка строится только при isMobile (находка 1.8 п.1)
const { mobileFlag } = vi.hoisted(() => ({ mobileFlag: { value: true } }));
vi.mock('../../lib/breakpoints', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../lib/breakpoints')>();
  return { ...orig, useIsMobile: () => mobileFlag.value };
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
    tasks: { featuresIndex: () => Promise.resolve({ features: [], chats: {} }), getFeature: () => Promise.resolve(null), listAll: () => Promise.resolve([]) },
    chats: { get: () => Promise.resolve(null) },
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
vi.mock('../../lib/projectCapabilities', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../lib/projectCapabilities')>();
  return { ...orig, useProjectFeature: () => false, isLocalProject: () => false, featureReason: () => null };
});
vi.mock('../../lib/offline', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../lib/offline')>();
  return { ...orig, isOnline: () => true, subscribeOnline: () => () => {} };
});
// Взрослая шапка — стенд: её хуки (git, стоимость, шапка-оверлеи) здесь не проверяются
vi.mock('../chat/ChatHeaderBar', async () => {
  const React = await import('react');
  return { ChatHeaderBar: () => React.createElement('div', { 'data-testid': 'chat-header-bar-stub' }) };
});

// Импорт после глобалов и моков: граф ChatPanel не должен читать DOM/сторы до подстановки
const { ChatPanel } = await import('../ChatPanel');

const chatSession = { id: 's1', name: 'План', projectId: null, mode: 'default', createdAt: '', updatedAt: '' } as never;

function atDay(offsetDays: number, h: number): number {
  const d = new Date();
  d.setDate(d.getDate() - offsetDays);
  d.setHours(h, 0, 0, 0);
  return d.getTime();
}

let liveRoot: { unmount: () => void } | null = null;

async function renderChatPanel() {
  const host = doc.createElement('div');
  host.id = 'root';
  doc.body.appendChild(host);
  const root = createRoot(host);
  liveRoot = root;
  await act(async () => {
    root.render(createElement(ChatPanel, {
      session: chatSession,
      isMobile: true,
      attachedFiles: [],
      onAttachedFilesChange: () => {},
    }));
  });
  await act(async () => { await new Promise(r => setTimeout(r, 60)); });
  return root;
}

const feedEl = () => doc.querySelector('[data-testid="chat-feed"]');

describe('R-Ш2: сводная плашка «план N/M» считается из реальной ленты (не фикстура)', () => {
  beforeEach(() => {
    liveRoot?.unmount();
    liveRoot = null;
    for (const el of Array.from(doc.querySelectorAll('#root'))) el.remove();
    itemsRef.v = [];
  });

  it('1 выполнено из 2: на мобиле ровно одна сводная плашка с «план 1/2»', async () => {
    // Пачка TodoWrite — тот же источник, что taskTodos в ChatPanel (computeTodoBatches);
    // result закрывает ход — сводная плашка ставится на нём (lastResultIndex)
    itemsRef.v = [
      { kind: 'user_message', text: 'Сделай два шага', ts: atDay(0, 9) },
      {
        kind: 'tool_use', id: 'tw1', name: 'TodoWrite',
        input: { todos: [{ content: 'Шаг А', status: 'completed' }, { content: 'Шаг Б', status: 'pending' }] },
        result: null,
      },
      { kind: 'result', subtype: 'success', durationMs: 5100, numTurns: 1, usage: { inputTokens: 100, outputTokens: 50 } },
    ];
    await renderChatPanel();
    const feed = feedEl();
    expect(feed, 'ленты нет — проверка несерьёзна').toBeTruthy();
    // только свой контейнер ленты: соседний root чужого кейса не должен попадать в счёт
    const plates = Array.from(feed!.querySelectorAll('[data-testid="turn-meta"]'));
    expect(plates.length, `сводных плашек не ровно одна: ${plates.length}`).toBe(1);
    const text = plates[0].textContent ?? '';
    // Мутация «всегда выполнено N/N» (план ${taskTodos.length}/${taskTodos.length}) краснит
    // именно эту строку: при 1 из 2 она обязана быть «план 1/2», а не «план 2/2»
    expect(text, 'сводная плашка не считает выполненные пункты').toContain('план 1/2');
    expect(text, 'сводная плашка показывает все пункты выполненными').not.toContain('план 2/2');
  });
});
