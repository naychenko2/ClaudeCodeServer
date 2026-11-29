// CP-P0 (фронт): список чатов вне проекта после восстановления связи.
// При разрыве сервер забывает группу user_{id} — realtime списка (status_changed/task_changed)
// молчит до ручного F5 или поллинга. На ту же волну resync (onReconnected) ChatsPage обязан:
//  1) заново попросить joinUser(auth.id) — вернуть соединение в свою user-группу;
//  2) один раз перечитать список — статусы, прошедшие за время дыры, до нас не дошли;
//  3) отписаться при unmount — подписка живёт ровно столько, сколько экран.
//
// Тест на РЕАЛЬНОМ слушателе ChatsPage (не на копии логики): монтируем экран с auth.id,
// ловим его onReconnected-подписку через мок signalr, «возобновляем связь» — зовём её,
// и проверяем повторный joinUser + перечитку. Без активного чата: лента не монтируется,
// в тесте только контракт списка.
//
// Мутации:
//  • убрать joinUser в onReconnected → «повторный joinUser» красный;
//  • убрать refresh в onReconnected → «перечитка списка» красный;
//  • не отписывать onReconnected в cleanup → «после unmount» красный (лишний joinUser).

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';

const m = vi.hoisted(() => {
  const joinUser = vi.fn(async () => { });
  const listChats = vi.fn(async () => [] as unknown[]);
  const reconnectHandlers: Array<() => void> = [];
  return {
    joinUser,
    listChats,
    reconnectHandlers,
    // onMessage — ChatsPage подписывает обработчик списка; в этом тесте события не играем
    onMessage: () => () => { },
    // onReconnected — мок отдаёт реальную отписку: тест проверяет, что экран отписывается
    onReconnected: (h: () => void) => {
      reconnectHandlers.push(h);
      return () => {
        const i = reconnectHandlers.indexOf(h);
        if (i >= 0) reconnectHandlers.splice(i, 1);
      };
    },
  };
});

vi.mock('../lib/signalr', () => ({
  joinUser: m.joinUser,
  onMessage: m.onMessage,
  onReconnected: m.onReconnected,
}));

// api — ChatsPage/HubHeader/PanelZone зовут много api.* (fire-and-forget). Proxy-мок, как в
// ChatsPage.draftReply.test.ts; один адресный лист — api.chats.list (его зовёт только refresh).
function makeApiProxy(): unknown {
  const target = function () { return Promise.resolve([]); };
  return new Proxy(target, {
    get: (t, prop) => {
      if (prop === Symbol.toPrimitive) return () => '';
      if (prop === 'then') return undefined; // не thenable (иначе await api вешает)
      if (prop === 'chats') {
        return new Proxy({}, {
          get: (_c, p) => (p === 'list' ? m.listChats : makeApiProxy()),
        });
      }
      return makeApiProxy();
    },
    apply: () => Promise.resolve([]),
  });
}
vi.mock('../lib/api', () => ({ api: makeApiProxy() }));

// nav: getNav — без активного чата (список без открытой ленты)
vi.mock('../lib/nav', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../lib/nav')>();
  return { ...orig, getNav: () => ({ screen: 'chats', chatId: null }) };
});

const { installFakeDom, mount, uninstallFakeDom } = await import(
  '../components/chat/__tests__/fakeDom'
);
const { ChatsPage } = await import('./ChatsPage');

const OPEN_CHAT_KEY = 'cc_open_chat';

// Окружение node: in-memory Web Storage (паттерн ChatsPage.draftReply.test.ts)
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
  // startVisiblePoll/сторожи — no-op: поллинг в этом тесте не играем
  (window as unknown as { setInterval: unknown }).setInterval = () => 0;
  (window as unknown as { clearInterval: unknown }).clearInterval = () => { };
  vi.stubGlobal('ResizeObserver', class { observe() { } unobserve() { } disconnect() { } });
  (window as unknown as { history: unknown }).history = {
    state: null, replaceState: () => { }, pushState: () => { }, go: () => { }, back: () => { },
  };
  localStorage.removeItem(OPEN_CHAT_KEY);
  m.joinUser.mockClear();
  m.listChats.mockClear();
  m.reconnectHandlers.length = 0;
});

afterEach(() => {
  localStorage.removeItem(OPEN_CHAT_KEY);
  vi.unstubAllGlobals();
});

afterAll(() => { uninstallFakeDom(); });

describe('ChatsPage: realtime списка после восстановления связи (CP-P0)', () => {
  const AUTH = { id: 'u1', role: 'admin', name: 'admin' } as never;

  async function mountChatsPage() {
    const { root } = mount(
      createElement(ChatsPage, { auth: AUTH, onLogout: () => { }, onHubTab: () => { } })
    );
    await act(async () => { await new Promise(r => setImmediate(r)); });
    return { root };
  }

  it('вход: joinUser своего id и первичная загрузка списка', async () => {
    const { root } = await mountChatsPage();
    try {
      expect(m.joinUser, 'первичная подписка user-группы').toHaveBeenCalledTimes(1);
      expect(m.joinUser).toHaveBeenCalledWith('u1');
      expect(m.listChats, 'первичная загрузка списка').toHaveBeenCalledTimes(1);
      // подписка на волну восстановления зарегистрирована
      expect(m.reconnectHandlers.length, 'onReconnected-подписка экрана').toBeGreaterThan(0);
    } finally {
      act(() => { root.unmount(); });
    }
  });

  it('восстановление связи: повторный joinUser и перечитка списка', async () => {
    const { root } = await mountChatsPage();
    try {
      const joinsBefore = m.joinUser.mock.calls.length;
      const listsBefore = m.listChats.mock.calls.length;

      // «Возврат связи»: волна resync дошла до подписчиков — зовем их, как signalr.ts
      await act(async () => {
        m.reconnectHandlers.forEach(h => { h(); });
        await new Promise(r => setImmediate(r));
      });

      expect(m.joinUser, 'после разрыва группу держит только свежий JoinUser').toHaveBeenCalledTimes(joinsBefore + 1);
      expect(m.joinUser).toHaveBeenLastCalledWith('u1');
      expect(m.listChats, 'статусы, прошедшие в дыре, чинятся перечиткой, не поллингом').toHaveBeenCalledTimes(listsBefore + 1);
    } finally {
      act(() => { root.unmount(); });
    }
  });

  it('unmount: подписка снимается — чужая волна не зовёт joinUser за закрытый экран', async () => {
    const { root } = await mountChatsPage();
    const handlersBeforeUnmount = m.reconnectHandlers.length;
    const joins = m.joinUser.mock.calls.length;
    const lists = m.listChats.mock.calls.length;
    act(() => { root.unmount(); });

    // Экран отписал свой обработчик: он больше не в списке (остались только чужие, если есть)
    expect(m.reconnectHandlers.length, 'обработчик экрана обязан быть снят').toBeLessThan(handlersBeforeUnmount);

    await act(async () => {
      m.reconnectHandlers.forEach(h => { h(); });
      await new Promise(r => setImmediate(r));
    });

    // Ни одного нового joinUser/перечитки от подписки закрытого экрана
    expect(m.joinUser, 'подписка живёт ровно столько, сколько экран').toHaveBeenCalledTimes(joins);
    expect(m.listChats).toHaveBeenCalledTimes(lists);
  });
});
