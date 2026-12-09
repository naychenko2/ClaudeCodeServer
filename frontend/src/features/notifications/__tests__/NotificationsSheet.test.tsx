// Х5 (фича b1bbcf43, stepRef Х5): шторка «Уведомления» из колокола шапки.
// Р-Х5д: «Прочитать все» считает по серверной правде (result.marked), а не по
// локальному id-снимку — серверный PUT /read-all помечает ВСЕ непрочитанные
// (NotificationStore.MarkAllReadAsync, без фильтра по id). Кейсы:
// (1) пришедшее во время запроса сервер помечает тоже; двойной тап — один запрос;
// (2) marked=120 при 40 локальных — счётчик 0, не 80, бейдж исчезает из DOM
//     (мутация «считать по локальному снимку» обязана покраснить этот кейс);
// (3) marked=2 при счётчике 3 — счётчик 1, не 0 (мутация «unreadCount = 0»
//     обязана покраснить этот кейс);
// (4) тап по уведомлению закрывает шторку и зовёт переход в чат;
// (5) при нуле непрочитанных бейджа колокола в DOM нет.
// Окружение — node + linkedom, как в LoginPageMobile.test.tsx: стор уведомлений
// настоящий (гонка живёт в нём), под моками только request (lib/offline) и
// onMessage (lib/signalr) — тест сам держит запрос read-all в полёте и сам
// шлёт realtime-уведомление.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { parseHTML } from 'linkedom';

const { window: win, document: doc } = parseHTML('<!doctype html><html><body></body></html>');
Object.assign(win, {
  matchMedia: (query: string) => {
    const m = /max-width:\s*(\d+)px/.exec(query);
    return {
      matches: m ? 360 <= Number(m[1]) : true,
      addEventListener: () => {}, removeEventListener: () => {},
      addListener: () => {}, removeListener: () => {},
    };
  },
  location: { origin: 'http://localhost:5000', href: 'http://localhost:5000/' },
});
vi.stubGlobal('window', win);
vi.stubGlobal('document', doc);
vi.stubGlobal('navigator', { language: 'ru-RU', onLine: true, userAgent: 'node' });
vi.stubGlobal('HTMLElement', win.HTMLElement);
vi.stubGlobal('Node', win.Node);
vi.stubGlobal('Event', win.Event);
vi.stubGlobal('CustomEvent', win.CustomEvent);
vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} });
vi.stubGlobal('sessionStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// Стор-моки нижнего слоя: request держит read-all в полёте до явного resolve
// теста; onMessage отдаёт обработчик, которым тест шлёт realtime-уведомления.
const h = vi.hoisted(() => ({
  calls: [] as { url: string; method?: string }[],
  pending: new Map<number, { resolve: (v: unknown) => void; reject: (e: unknown) => void }>(),
  idx: { n: 0 },
  msg: null as null | ((m: Record<string, unknown>) => void),
  seed: [] as Record<string, unknown>[],
  unreadSeed: 0,
}));
// partial-мок: остальной модуль настоящий (в графе его импортируют под разными
// экспортами), подменяется только request
vi.mock('../../../lib/offline', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../../lib/offline')>();
  return {
    ...orig,
    request: (url: string, init?: RequestInit) => {
      h.calls.push({ url, method: init?.method });
      if (url.includes('/read-all')) {
        const i = h.idx.n++;
        return new Promise((res, rej) => { h.pending.set(i, { resolve: res, reject: rej }); });
      }
      if (url.includes('/unread-count')) return Promise.resolve({ count: h.unreadSeed });
      if (init?.method === 'PUT') return Promise.resolve({});
      return Promise.resolve({ items: h.seed, unreadCount: h.unreadSeed });
    },
  };
});
vi.mock('../../../lib/signalr', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../../lib/signalr')>();
  return {
    ...orig,
    onMessage: (fn: (m: Record<string, unknown>) => void) => { h.msg = fn; return () => {}; },
  };
});
// Аватар тянет стор персон и PersonaAvatar — в шторке он декоративен
vi.mock('../NotificationAvatar', async () => {
  const { createElement } = await import('react');
  const { C } = await import('../../../lib/design');
  return {
    NotificationAvatar: ({ kind }: { kind: string }) => createElement('i', { 'data-avatar': kind }),
    hasPersona: () => false,
    notifAccentColor: () => C.accent,
  };
});

const { act, createElement, useState } = await import('react');
const { createRoot } = await import('react-dom/client');
const { NotificationsSheet, NotificationsBell } = await import('../../../components/NotificationsSheet');
const store = await import('../../../lib/notifications');

let root: ReturnType<typeof createRoot> | null = null;

async function mount(el: ReturnType<typeof createElement>) {
  const host = doc.createElement('div');
  doc.body.appendChild(host);
  root = createRoot(host as unknown as HTMLElement);
  await act(async () => {
    root!.render(el);
    for (let i = 0; i < 8; i++) await Promise.resolve();
  });
}

// Шторка-оболочка с собственным состоянием open: тап по строке гасит её сам
function Harness() {
  const [open, setOpen] = useState(true);
  return createElement('div', null,
    createElement(NotificationsSheet, { open, onClose: () => setOpen(false) }));
}

// Шторка + колокол в одном дереве: бейдж в DOM — живой подписчик стора
function BellAndSheet() {
  return createElement('div', null,
    createElement(Harness),
    createElement(NotificationsBell));
}

const button = (text: string) =>
  Array.from(doc.querySelectorAll('button')).find(
    b => (b.textContent ?? '').includes(text)) as HTMLButtonElement | undefined;

async function clickSettle(el: HTMLElement) {
  await act(async () => {
    el.click();
    for (let i = 0; i < 10; i++) await Promise.resolve();
  });
}

function notif(id: string, isRead: boolean, url?: string) {
  return {
    id, kind: 'info', type: '', title: `Заголовок ${id}`, body: 'Тело',
    url: url ?? null, projectId: null, sessionId: null, taskId: null,
    source: null, tag: null, personaId: null, personaName: null,
    personaRole: null, personaColor: null, personaHasAvatar: false,
    projectName: null, isRead, createdAt: new Date().toISOString(),
  };
}

beforeEach(() => {
  h.calls = [];
  h.pending.clear();
  h.idx.n = 0;
});

afterEach(() => {
  act(() => { root?.unmount(); });
  root = null;
  doc.body.innerHTML = '';
});

describe('NotificationsSheet', () => {
  it('пришедшее во время «Прочитать все» сервер помечает тоже — серверная правда, не снимок id', async () => {
    h.seed = [notif('n1', false, '#/chats/a'), notif('n2', false)];
    h.unreadSeed = 2;
    await store.loadNotifications();
    await mount(createElement(Harness));

    // Двойной тап до ответа сервера: второй клик гасит single-flight'ом
    const markAll = button('Прочитать все')!;
    await act(async () => {
      markAll.click();
      markAll.click();
      for (let i = 0; i < 10; i++) await Promise.resolve();
    });
    expect(
      h.calls.filter(c => c.url.includes('/read-all')),
      'двойной тап — ровно один запрос read-all',
    ).toHaveLength(1);

    // Уведомление пришло, пока запрос в полёте: сервер создал его до обработки
    // read-all и помечает вместе со всеми (Р-Х5, находка 1б)
    await act(async () => {
      h.msg!({ type: 'notification', notificationId: 'n3', kind: 'info', title: 'Новое во время запроса', body: 'Тело' });
      for (let i = 0; i < 10; i++) await Promise.resolve();
    });

    await act(async () => {
      h.pending.get(0)!.resolve({ marked: 3 });
      for (let i = 0; i < 10; i++) await Promise.resolve();
    });

    const items = store.getNotifications();
    expect(items.find(i => i.id === 'n1')!.isRead, 'снимок прочитан').toBe(true);
    expect(items.find(i => i.id === 'n2')!.isRead, 'снимок прочитан').toBe(true);
    expect(items.find(i => i.id === 'n3')!.isRead, 'пришедшее во время запроса — сервер помечает').toBe(true);
    expect(store.getUnreadCount(), 'счётчик по серверной правде').toBe(0);

    // И в DOM: непрочитанных нет — группы «Ждут вас» нет, всё ушло в «Раньше»
    const text = doc.body.textContent ?? '';
    expect(text).toContain('Новое во время запроса');
    expect(text.indexOf('Ждут вас'), 'группы «Ждут вас» нет').toBe(-1);
    expect(text.indexOf('Раньше')).toBeGreaterThanOrEqual(0);
  });

  it('marked=120 при 40 локальных: счётчик 0, не 80 — бейдж исчезает (Р-Х5, находка 1а)', async () => {
    // 40 непрочитанных в загруженной странице, но на сервере непрочитанных 120:
    // read-all помечает все 120, клиент обязан вычесть marked, а не длину снимка
    h.seed = Array.from({ length: 40 }, (_, i) => notif(`big${i}`, false));
    h.unreadSeed = 120;
    await store.loadNotifications();
    await mount(createElement(BellAndSheet));
    expect(store.getUnreadCount(), 'исходно счётчик серверный').toBe(120);

    const markAll = button('Прочитать все')!;
    await act(async () => {
      markAll.click();
      for (let i = 0; i < 10; i++) await Promise.resolve();
    });
    await act(async () => {
      h.pending.get(0)!.resolve({ marked: 120 });
      for (let i = 0; i < 10; i++) await Promise.resolve();
    });

    expect(store.getUnreadCount(), 'счётчик 0, не 80 (120−40 по локальному снимку)').toBe(0);
    expect(doc.querySelector('[data-testid="notif-bell-badge"]'), 'бейдж исчез из DOM').toBeNull();
    expect(store.getNotifications().every(i => i.isRead), 'все 40 страницы прочитаны').toBe(true);
  });

  it('счётчик уменьшается на marked, а не обнуляется: созданное после обработки read-all остаётся в счёте', async () => {
    h.seed = [notif('n1', false), notif('n2', false)];
    h.unreadSeed = 2;
    await store.loadNotifications();
    await mount(createElement(BellAndSheet));

    const markAll = button('Прочитать все')!;
    await act(async () => {
      markAll.click();
      for (let i = 0; i < 10; i++) await Promise.resolve();
    });

    // Сервер уже обработал read-all (помечены n1, n2), а n3 создан ПОСЛЕ —
    // клиент узнаёт о нём по SignalR раньше, чем получит ответ
    await act(async () => {
      h.msg!({ type: 'notification', notificationId: 'n3', kind: 'info', title: 'Позднее', body: '' });
      for (let i = 0; i < 10; i++) await Promise.resolve();
    });

    await act(async () => {
      h.pending.get(0)!.resolve({ marked: 2 });
      for (let i = 0; i < 10; i++) await Promise.resolve();
    });

    // На момент ответа непрочитанных 3, сервер пометил 2 — остаётся 1, не 0
    expect(store.getUnreadCount(), 'счётчик по marked, а не обнуление').toBe(1);
    expect(doc.querySelector('[data-testid="notif-bell-badge"]')?.textContent, 'бейдж показывает остаток').toBe('1');
  });

  it('тап по уведомлению закрывает шторку и зовёт переход в чат', async () => {
    h.seed = [notif('n1', false, '#/chats/abc')];
    h.unreadSeed = 1;
    await store.loadNotifications();
    const urls: string[] = [];
    const listener = (e: Event) => urls.push((e as CustomEvent).detail.url);
    win.addEventListener('cc-open-url', listener);
    await mount(createElement(Harness));

    await clickSettle(button('Заголовок n1')!);

    expect(urls, 'переход в чат по диплинку уведомления').toEqual(['#/chats/abc']);
    expect(doc.querySelector('[role="dialog"]'), 'шторка закрылась').toBeNull();
    expect(store.getNotifications().find(i => i.id === 'n1')!.isRead).toBe(true);
    win.removeEventListener('cc-open-url', listener);
  });

  it('при нуле непрочитанных бейджа колокола в DOM нет', async () => {
    h.seed = [];
    h.unreadSeed = 0;
    await store.loadNotifications();
    await mount(createElement(NotificationsBell));
    expect(doc.querySelector('[data-testid="notif-bell-badge"]'), 'ноль непрочитанных — бейджа нет').toBeNull();

    // Три realtime-уведомления — бейдж появляется и считает
    await act(async () => {
      for (let i = 1; i <= 3; i++) {
        h.msg!({ type: 'notification', notificationId: `m${i}`, kind: 'info', title: `М${i}`, body: '' });
      }
      for (let i = 0; i < 10; i++) await Promise.resolve();
    });
    expect(doc.querySelector('[data-testid="notif-bell-badge"]')!.textContent).toBe('3');
  });
});