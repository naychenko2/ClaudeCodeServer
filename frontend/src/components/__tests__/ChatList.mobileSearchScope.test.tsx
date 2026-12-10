// Мобильный хаб: охват серверного поиска совпадает со списком.
//
// Дефект: список мобильных «Чатов» грузится с scope=all (ChatsPage) и показывает чаты
// проектов, а поиск уходил с личным охватом (PERSONAL_SCOPE = {} — только чаты вне
// проектов). Чат проекта, лежащий прямо в списке, давал «Ничего не найдено».
// Тест ловит регрессию: мобильный поиск обязан уходить с { global: true }.
//
// Окружение — node + linkedom: нужен настоящий ввод в поле поиска.
//
// Мутация, которая обязана краснить: вернуть PERSONAL_SCOPE в мобильном вызове
// (scope: {} вместо { global: true }).

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseHTML } from 'linkedom';

const m = vi.hoisted(() => {
  // Сервер отдаёт полную проекцию Session: оси фильтра применяются к ней на клиенте.
  // В выдаче — чат проекта, как его вернул бы сервер при охвате «все проекты».
  const item = {
    chat: {
      id: 'proj-1', name: 'Чат проекта AI Home', mode: 'auto', status: 'finished',
      messageCount: 3, origin: 'manual', projectId: 'p-ai-home',
      createdAt: '2026-12-01T10:00:00Z', updatedAt: '2026-12-01T10:00:00Z', isArchived: false,
    },
    projectName: 'AI Home',
    match: null,
  };
  const search = vi.fn(async () => ({
    items: [item],
    nextCursor: null,
    complete: true,
    indexState: 'ready',
    contentSearched: true,
  }));
  return { search };
});

vi.mock('../../lib/signalr', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../lib/signalr')>();
  const noop = () => () => {};
  return { ...orig, onMessage: noop, onReconnected: noop, onGitStatusChanged: noop, onFilesChanged: noop, joinUser: noop };
});

// api: сторожится только поиск; остальные адреса — безопасная заглушка
vi.mock('../../lib/api', () => {
  const stub = (): unknown => new Proxy(function () { /* noop */ }, {
    get: (_t, p) => (p === 'then' ? undefined : stub()),
    apply: () => Promise.resolve([]),
  });
  return {
    api: new Proxy({ chats: { search: m.search } } as Record<string, unknown>, {
      get: (t, p) => (p in t ? t[p as string] : stub()),
    }),
  };
});

// Карточка чата — простая строка: тест про выдачу поиска, не про ChatCard
vi.mock('../ChatCard', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../ChatCard')>();
  const React = await import('react');
  return {
    ...orig,
    ChatCard: ({ session }: { session: { id: string; name?: string } }) =>
      React.createElement('button', { 'data-testid': `card-${session.id}` }, session.name ?? ''),
  };
});
vi.mock('../../features/personas/PersonaAvatar', () => ({ PersonaAvatar: () => null }));

const { window: win, document: doc } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
Object.assign(win, {
  matchMedia: (q: string) => ({
    matches: false,
    addEventListener: () => {}, removeEventListener: () => {},
    addListener: () => {}, removeListener: () => {},
  }),
  innerWidth: 360,
  innerHeight: 740,
});
// React решает, навешивать ли слушателя «input», по isEventSupported: 'oninput' in document.
(doc as unknown as { oninput?: unknown }).oninput = null;
vi.stubGlobal('window', win);
vi.stubGlobal('document', doc);
vi.stubGlobal('navigator', { language: 'ru-RU', onLine: true, userAgent: 'node' });
vi.stubGlobal('HTMLElement', win.HTMLElement);
vi.stubGlobal('Node', win.Node);
vi.stubGlobal('Event', win.Event);
vi.stubGlobal('CustomEvent', win.CustomEvent);
const lsStore: Record<string, string> = {};
vi.stubGlobal('localStorage', {
  getItem: (k: string) => lsStore[k] ?? null,
  setItem: (k: string, v: string) => { lsStore[k] = String(v); },
  removeItem: (k: string) => { delete lsStore[k]; },
  clear: () => { for (const k of Object.keys(lsStore)) delete lsStore[k]; },
});
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { act, createElement } = await import('react');
const { createRoot } = await import('react-dom/client');
const { ChatList } = await import('../ChatList');
type Session = import('../../types').Session;

const sess = (id: string, name: string, over: Partial<Session> = {}): Session => ({
  id, name, mode: 'auto', status: 'finished', messageCount: 1,
  createdAt: '2026-12-01T10:00:00Z', updatedAt: '2026-12-01T10:00:00Z', origin: 'manual',
  ...over,
} as Session);

const mounted: { root: ReturnType<typeof createRoot>; host: HTMLElement }[] = [];

async function mountMobile() {
  for (const k of Object.keys(lsStore)) delete lsStore[k];
  lsStore['cc_chat_filters:global'] = JSON.stringify({ groupBy: 'none', sortOrder: 'newest', archivedOnly: false });
  const host = doc.createElement('div');
  doc.getElementById('root')!.appendChild(host);
  const root = createRoot(host as unknown as HTMLElement);
  mounted.push({ root, host });
  // Список уже содержит чат проекта — так его грузит ChatsPage (scope=all).
  const chats = [sess('proj-1', 'Чат проекта AI Home', { projectId: 'p-ai-home' })];
  await act(async () => {
    root.render(createElement(ChatList, {
      chats, activeId: null, onSelect: () => {}, onNew: () => {},
      onEdited: () => {}, onDeleted: () => {}, onArchive: () => {},
      isMobile: true, status: 'ready',
    }));
  });
  return host as HTMLElement;
}

const text = () => doc.body.textContent ?? '';

async function typeQuery(q: string) {
  const el = doc.querySelector('input[type="search"]') as HTMLInputElement | null;
  expect(el, 'поля поиска нет').toBeTruthy();
  const desc = Object.getOwnPropertyDescriptor(
    (win as unknown as { HTMLInputElement: { prototype: object } }).HTMLInputElement.prototype, 'value');
  if (desc?.set) desc.set.call(el, q); else el!.value = q;
  await act(async () => { el!.dispatchEvent(new win.Event('input', { bubbles: true })); });
}

// Дебаунс поиска — 250 мс: ждём его и ответ промиса
async function settleSearch() {
  await act(async () => { await new Promise(r => setTimeout(r, 320)); });
}

beforeEach(() => {
  m.search.mockClear();
});

afterEach(() => {
  for (const { root, host } of mounted.splice(0, mounted.length)) {
    act(() => { root.unmount(); });
    host.remove();
  }
});

describe('мобильный поиск: охват', () => {
  it('уходит с охватом «все проекты плюс личные» и показывает чат проекта', async () => {
    await mountMobile();
    await typeQuery('проект');
    await settleSearch();

    expect(m.search, 'запрос поиска не ушёл').toHaveBeenCalled();
    expect(m.search.mock.calls.at(-1)![0].scope, 'мобильный поиск ушёл в личном охвате — чаты проектов не найдутся')
      .toEqual({ global: true });
    expect(text(), 'чат проекта не попал в выдачу').toContain('Чат проекта AI Home');
  });
});
