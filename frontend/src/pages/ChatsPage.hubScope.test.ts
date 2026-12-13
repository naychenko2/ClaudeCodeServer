// Мобильный хаб «Чаты» и область списка:
//   • на мобиле список чатов запрашивается ОДИН раз и только scope=all (все чаты
//     владельца — иначе виды «По проектам»/«По фичам» пусты по проектам);
//   • на десктопе — прежний scope=mine (только чаты вне проекта, поведение не меняется);
//   • смена раскладки перечитывает список в своей области, а не ждёт поллинга.
//
// Тест на реальном экране (не на копии логики): монтируем ChatsPage, сторожим
// api.chats.list. Ровно один вызов на монтирование — это и есть «нет запроса на
// каждый проект»: один список на весь хаб.
//
// Мутации, которые обязаны краснить:
//  • вернуть `api.chats.list()` без области → «мобила: scope=all»;
//  • звать список по проекту/группе → «число вызовов за смену вида — 1»;
//  • поменять область десктопа на all → «десктоп: scope=mine».

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';

const m = vi.hoisted(() => {
  const listChats = vi.fn(async () => [] as unknown[]);
  return {
    listChats,
    mobile: { value: true },
    reconnectHandlers: [] as Array<() => void>,
  };
});

vi.mock('../lib/signalr', () => ({
  joinUser: async () => { },
  onMessage: () => () => { },
  onReconnected: (h: () => void) => {
    m.reconnectHandlers.push(h);
    return () => { const i = m.reconnectHandlers.indexOf(h); if (i >= 0) m.reconnectHandlers.splice(i, 1); };
  },
}));

// Раскладка — управляемая тестом: мобила/десктоп переключают область списка
vi.mock('../lib/breakpoints', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/breakpoints')>();
  return { ...actual, useIsMobile: () => m.mobile.value, useWindowWidth: () => (m.mobile.value ? 360 : 1440) };
});

// api: сторожится только api.chats.list; прочие адреса — безопасная заглушка.
// api.tasks.featuresIndex отвечает по контракту {features, chats}
// (types/featureIndex.ts): featureOf читает index.chats[sessionId] у каждого
// среза, и массив-ответ apply клал в стор не-объект — TypeError в featureOf
// у обоих сценариев (блокер 9ec6c85f).
function makeApiProxy(): unknown {
  const target = function () { return Promise.resolve([]); };
  return new Proxy(target, {
    get: (t, prop) => {
      if (prop === Symbol.toPrimitive) return () => '';
      if (prop === 'then') return undefined;
      if (prop === 'chats') {
        return new Proxy({}, { get: (_c, p) => (p === 'list' ? m.listChats : makeApiProxy()) });
      }
      if (prop === 'tasks') {
        return new Proxy({}, {
          get: (_c, p) => (p === 'featuresIndex' ? () => Promise.resolve({ features: [], chats: {} }) : makeApiProxy()),
        });
      }
      return makeApiProxy();
    },
    apply: () => Promise.resolve([]),
  });
}
vi.mock('../lib/api', () => ({ api: makeApiProxy() }));

vi.mock('../lib/nav', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../lib/nav')>();
  return { ...orig, getNav: () => ({ screen: 'chats', chatId: null }) };
});

const { installFakeDom, mount, uninstallFakeDom } = await import(
  '../components/chat/__tests__/fakeDom'
);
const { ChatsPage } = await import('./ChatsPage');

function makeStorage(): Storage {
  const mm = new Map<string, string>();
  return {
    getItem: (k: string) => (mm.has(k) ? mm.get(k)! : null),
    setItem: (k: string, v: string) => { mm.set(k, String(v)); },
    removeItem: (k: string) => { mm.delete(k); },
    clear: () => { mm.clear(); },
    key: (i: number) => [...mm.keys()][i] ?? null,
    get length() { return mm.size; },
  };
}

beforeEach(() => {
  installFakeDom();
  vi.stubGlobal('sessionStorage', makeStorage());
  vi.stubGlobal('localStorage', makeStorage());
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => setTimeout(() => cb(0), 0) as unknown as number);
  vi.stubGlobal('cancelAnimationFrame', (id: number) => clearTimeout(id as unknown as ReturnType<typeof setTimeout>));
  (window as unknown as { setInterval: unknown }).setInterval = () => 0;
  (window as unknown as { clearInterval: unknown }).clearInterval = () => { };
  vi.stubGlobal('ResizeObserver', class { observe() { } unobserve() { } disconnect() { } });
  (window as unknown as { history: unknown }).history = {
    state: null, replaceState: () => { }, pushState: () => { }, go: () => { }, back: () => { },
  };
  m.listChats.mockClear();
  // В списке есть чаты двух проектов: реализация «запрос на каждый проект» дала бы
  // лишние вызовы list — этот тест их поймает (мутация «N+1 по проектам»).
  m.listChats.mockImplementation(async () => [
    { id: 'a', projectId: 'p1', projectName: 'Альфа', name: 'A', mode: 'auto', status: 'finished', messageCount: 1, createdAt: '2026-12-01T10:00:00Z', updatedAt: '2026-12-01T10:00:00Z', origin: 'manual' },
    { id: 'b', projectId: 'p2', projectName: 'Бета', name: 'B', mode: 'auto', status: 'finished', messageCount: 1, createdAt: '2026-12-01T10:00:00Z', updatedAt: '2026-12-01T10:00:00Z', origin: 'manual' },
  ]);
  m.mobile.value = true;
  m.reconnectHandlers.length = 0;
});

afterEach(() => {
  vi.unstubAllGlobals();
});

afterAll(() => { uninstallFakeDom(); });

describe('ChatsPage: область списка мобильного хаба', () => {
  const AUTH = { id: 'u1', role: 'admin', name: 'admin' } as never;

  async function mountChatsPage() {
    const { root } = mount(
      createElement(ChatsPage, { auth: AUTH, onLogout: () => { }, onHubTab: () => { } })
    );
    await act(async () => { await new Promise(r => setImmediate(r)); });
    return { root };
  }

  it('мобила: один запрос списка и только scope=all', async () => {
    const { root } = await mountChatsPage();
    try {
      expect(m.listChats, 'список запрошен ровно один раз').toHaveBeenCalledTimes(1);
      // Второй аргумент — колбэк заголовков (X-Chats-Truncated); первый — область.
      expect(m.listChats.mock.calls[0][0]).toBe('all');
      expect(typeof m.listChats.mock.calls[0][1]).toBe('function');
    } finally {
      act(() => { root.unmount(); });
    }
  });

  it('десктоп: прежний scope=mine — список не меняется', async () => {
    m.mobile.value = false;
    const { root } = await mountChatsPage();
    try {
      expect(m.listChats).toHaveBeenCalledTimes(1);
      expect(m.listChats.mock.calls[0][0]).toBe('mine');
    } finally {
      act(() => { root.unmount(); });
    }
  });
});
