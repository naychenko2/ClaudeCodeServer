// Ф1 (сторона ChatPanel): история для листания в композере строится из items реального
// useSession — с тем же фильтром, что у пузыря пользователя в ленте: ответы, карточки,
// auto, systemDirective, staffNote, viaAgent и пустые тексты в историю запросов не
// попадают. Догрузка — существующая loadEarlier стора: композер зовёт её только когда
// родитель разрешил (earlierRequestable).
// Окружение — node + linkedom, harness тот же, что у ChatPanel.planSummary.test.tsx;
// лента подменяется на выходе useSession (образец К9g). Selection-шим — как в
// Composer.history.test.tsx (в linkedom selection API нет).

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { parseHTML } from 'linkedom';

const { window: win, document: doc } = parseHTML('<!doctype html><html><body></body></html>');
const nodeSetTimeout = globalThis.setTimeout.bind(globalThis);
const nodeClearTimeout = globalThis.clearTimeout.bind(globalThis);
Object.assign(win, {
  innerWidth: 1200,
  matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {}, addListener: () => {}, removeListener: () => {} }),
  setTimeout: (fn: () => void, ms?: number) => nodeSetTimeout(fn, ms),
  clearTimeout: (id: number) => { nodeClearTimeout(id); },
  requestAnimationFrame: (cb: (t: number) => void) => { cb(0); return 1; },
  cancelAnimationFrame: () => {},
  getSelection: () => null,
});
// oninput на document: React решает isInputEventSupported по «'oninput' in document».
// Без него React уходит на IE-полифил, где keydown читает activeElementInst$1 (пустой
// без focusin) и падает в getNodeFromInstance(null) — тот же shim, что в Composer.*.test
(doc as unknown as { oninput?: unknown }).oninput = null;
// Selection-шим на прототипе: каретка по умолчанию в конце значения (как после набора)
const proto = (win as unknown as { HTMLTextAreaElement: { prototype: object } }).HTMLTextAreaElement.prototype;
Object.defineProperty(proto, 'selectionStart', { configurable: true, get(this: { _sel?: [number, number]; value: string }) { return this._sel?.[0] ?? this.value.length; } });
Object.defineProperty(proto, 'selectionEnd', { configurable: true, get(this: { _sel?: [number, number]; value: string }) { return this._sel?.[1] ?? this.value.length; } });
Object.defineProperty(proto, 'setSelectionRange', { configurable: true, value: function (this: { _sel?: [number, number] }, s: number, e: number) { this._sel = [s, e]; } });
vi.stubGlobal('window', win);
vi.stubGlobal('document', doc);
vi.stubGlobal('navigator', { language: 'ru-RU', onLine: true, userAgent: 'node' });
vi.stubGlobal('HTMLElement', win.HTMLElement);
vi.stubGlobal('Node', win.Node);
vi.stubGlobal('Event', win.Event);
// lineHeight не резолвится → композер уходит на фолбэк по явным \n (в этой ленте он точен)
vi.stubGlobal('getComputedStyle', () => ({ overflowY: 'visible', lineHeight: '', font: '', paddingLeft: '0px', paddingRight: '0px', getPropertyValue: () => '' }));
vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
vi.stubGlobal('IntersectionObserver', class { observe() {} unobserve() {} disconnect() {} });
vi.stubGlobal('requestAnimationFrame', (cb: (t: number) => void) => { cb(0); return 1; });
vi.stubGlobal('cancelAnimationFrame', () => {});
const lsStore: Record<string, string> = {};
vi.stubGlobal('localStorage', { getItem: (k: string) => lsStore[k] ?? null, setItem: (k: string, v: string) => { lsStore[k] = v; }, removeItem: (k: string) => {} });
vi.stubGlobal('sessionStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { act, createElement } = await import('react');
const { createRoot } = await import('react-dom/client');

// Лента, которую показывает ChatPanel: подменяем items на выходе useSession (К9g);
// признаки ранней страницы — свои (полёст и разрешение запроса), loadEarlier — журнал
const itemsRef = vi.hoisted(() => ({ v: [] as any[] }));
const earlierRef = vi.hoisted(() => ({ requestable: false, loading: false, calls: 0 }));

vi.hoisted(() => {
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true, writable: true,
    value: { language: 'ru-RU', onLine: true, userAgent: 'node' },
  });
});

vi.mock('../../lib/defaultPersona', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../lib/defaultPersona')>();
  return { ...orig, useMe: () => ({ userId: 'u1', isChild: false }) as never };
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
  return {
    ...orig,
    useSession: (...a: Parameters<typeof real>) => ({
      ...real(...a),
      items: itemsRef.v,
      earlierRequestable: earlierRef.requestable,
      isEarlierLoading: earlierRef.loading,
      loadEarlier: () => { earlierRef.calls += 1; return Promise.resolve(); },
    }),
  };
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
// Навигации приложения в тесте нет (стор не инициализирован) — резолвер персоны
// контекста читает её через getNav: даём пустную навигацию
vi.mock('../../lib/nav', () => ({ getNav: () => null, NAV_CHANGE_EVENT: 'cc-nav-change', navPush: () => {}, navReplace: () => {} }));
// Взрослая шапка — стенд: её хуки здесь не проверяются
vi.mock('../chat/ChatHeaderBar', async () => {
  const React = await import('react');
  return { ChatHeaderBar: () => React.createElement('div', { 'data-testid': 'chat-header-bar-stub' }) };
});

// Композер — настоящий: история проходит через его реальный обработчик стрелок
const { ChatPanel } = await import('../ChatPanel');

const chatSession = { id: 's1', name: 'Лента', projectId: null, mode: 'default', createdAt: '', updatedAt: '' } as never;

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
      attachedFiles: [],
      onAttachedFilesChange: () => {},
    }));
  });
  await act(async () => { await new Promise((r) => win.setTimeout(r, 60)); });
  return root;
}

const ta = () => doc.querySelector('#root textarea') as unknown as {
  value: string; dispatchEvent: (e: unknown) => void; _sel?: [number, number];
} | null;

async function press(key: string) {
  const el = ta();
  expect(el, 'поля ввода композера нет — проверка несерьёзна').toBeTruthy();
  const ev = new win.Event('keydown', { bubbles: true, cancelable: true });
  Object.assign(ev, { key, shiftKey: false, ctrlKey: false, altKey: false, metaKey: false, isComposing: false });
  await act(async () => { el!.dispatchEvent(ev); });
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
  return ev;
}

const field = () => ta()!.value;

beforeEach(() => {
  liveRoot?.unmount();
  liveRoot = null;
  for (const el of Array.from(doc.querySelectorAll('#root'))) el.remove();
  itemsRef.v = [];
  earlierRef.requestable = false; earlierRef.loading = false; earlierRef.calls = 0;
  for (const k of Object.keys(lsStore)) delete lsStore[k];
});

describe('Ф1: история запросов строится из реальной ленты ChatPanel', () => {
  it('↑ возвращает только настоящие пузыри пользователя в порядке ленты; карточки, auto, systemDirective, staffNote, viaAgent и пустые — нет', async () => {
    itemsRef.v = [
      { kind: 'user_message', text: 'первый запрос' },
      { kind: 'text', text: 'ответ ассистента' },
      { kind: 'user_message', text: 'служебка штаба', staffNote: 'ответ на карточку' },
      { kind: 'user_message', text: 'директива цикла', systemDirective: true },
      { kind: 'user_message', text: 'от агента', viaAgent: true },
      { kind: 'user_message', text: 'авто-механика', auto: true },
      { kind: 'user_message', text: '   ' },
      { kind: 'tool_use', id: 't1', name: 'Bash', input: {}, result: 'ok' },
      { kind: 'user_message', text: 'второй запрос' },
      { kind: 'result', subtype: 'success', durationMs: 10, numTurns: 1 },
    ];
    await renderChatPanel();
    await press('ArrowUp');
    expect(field()).toBe('второй запрос'); // только валидные, newest-first при ↑
    await press('ArrowUp');
    expect(field()).toBe('первый запрос');
    const ev = await press('ArrowUp'); // дальше oldest нечего; earlierRequestable=false — не просим
    expect(field()).toBe('первый запрос');
    expect(earlierRef.calls).toBe(0);
    expect(ev.defaultPrevented).toBe(true); // поле не отдаём нативной стрелке: оно остаётся с текстом
  });

  it('earlierRequestable из стора: ↑ на старейшем зовёт ровно одну loadEarlier', async () => {
    itemsRef.v = [{ kind: 'user_message', text: 'старейший' }];
    earlierRef.requestable = true;
    await renderChatPanel();
    await press('ArrowUp');
    expect(field()).toBe('старейший');
    await press('ArrowUp');
    expect(earlierRef.calls).toBe(1);
    expect(field()).toBe('старейший'); // поле не очищается
    // В полёте — не дублируем (isEarlierLoading — тот же флаг, что у кнопки докачки)
    earlierRef.loading = true;
    await act(async () => { liveRoot!.render(createElement(ChatPanel, { session: chatSession, attachedFiles: [], onAttachedFilesChange: () => {} })); });
    await press('ArrowUp');
    expect(earlierRef.calls).toBe(1);
  });
});
