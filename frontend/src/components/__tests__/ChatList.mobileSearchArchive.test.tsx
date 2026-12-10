// Мобильный хаб: чип «Архив» и серверная выдача поиска — одна ось.
//
// Дефект архива: ось архива уходит в серверный запрос (archivedAxisOf), но эффект
// поиска не зависел от filters.archivedOnly — после тапа по чипу подсвеченный чип
// оставался, а выдача и запрос были прежними. Тест ловит регрессию: чип обязан
// пересчитать выдачу (новый запрос с archived='only' и новые строки).
//
// Окружение — node + linkedom: нужны настоящий ввод в поле и клик по чипу.
//
// Мутации, которые обязаны краснить:
//  • убрать filters.archivedOnly из зависимостей эффекта поиска → «чип пересчитал
//    выдачу» (остаётся живой чат, архивного нет);
//  • не передавать ось в запрос → «архив ушёл в запрос».

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseHTML } from 'linkedom';

const m = vi.hoisted(() => {
  // Сервер отдаёт полную проекцию Session: оси фильтра (тип, состояние, архив)
  // применяются к ней на клиенте — минимальной пары id+name недостаточно.
  const full = (id: string, name: string, isArchived: boolean) => ({
    chat: {
      id, name, mode: 'auto', status: 'finished', messageCount: 1, origin: 'manual',
      createdAt: '2026-12-01T10:00:00Z', updatedAt: '2026-12-01T10:00:00Z', isArchived,
    },
    projectName: null,
    match: null,
  });
  const search = vi.fn(async (req: { archived: string }) => ({
    items: req.archived === 'only' ? [full('arch', 'Архивный разговор', true)] : [full('live', 'Живой разговор', false)],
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

async function mountMobile(archivedOnly: boolean) {
  for (const k of Object.keys(lsStore)) delete lsStore[k];
  lsStore['cc_chat_filters:global'] = JSON.stringify({ groupBy: 'none', sortOrder: 'newest', archivedOnly });
  const host = doc.createElement('div');
  doc.getElementById('root')!.appendChild(host);
  const root = createRoot(host as unknown as HTMLElement);
  mounted.push({ root, host });
  const chats = [sess('live', 'Живой разговор'), sess('arch', 'Архивный разговор', { isArchived: true })];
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

// Мобильный soft-чип — span с onClick (не button): берём самую внутреннюю подпись,
// клик всплывает до кликабельной обёртки.
const archiveChip = () =>
  Array.from(doc.querySelectorAll('span'))
    .filter(e => (e.textContent ?? '').trim() === 'Архив')
    .at(-1) as HTMLElement | undefined;

beforeEach(() => {
  m.search.mockClear();
});

afterEach(() => {
  for (const { root, host } of mounted.splice(0, mounted.length)) {
    act(() => { root.unmount(); });
    host.remove();
  }
});

describe('мобильный поиск: ось архива', () => {
  it('архив включён + ввод запроса → в выдаче только архивные, ось ушла в запрос', async () => {
    await mountMobile(true);
    await typeQuery('разговор');
    await settleSearch();

    expect(m.search, 'запрос поиска не ушёл').toHaveBeenCalled();
    expect(m.search.mock.calls.at(-1)![0].archived).toBe('only');
    expect(text(), 'архивного чата нет в выдаче').toContain('Архивный разговор');
    expect(text(), 'живой чат попал под архивный фильтр').not.toContain('Живой разговор');
  });

  it('тап по чипу «Архив» пересчитывает уже показанную выдачу', async () => {
    await mountMobile(false);
    await typeQuery('разговор');
    await settleSearch();
    // До чипа — живая выдача
    expect(text()).toContain('Живой разговор');
    expect(text()).not.toContain('Архивный разговор');

    const callsBefore = m.search.mock.calls.length;
    await act(async () => { archiveChip()!.click(); });
    await settleSearch();

    expect(m.search.mock.calls.length, 'чип не перезапустил поиск').toBeGreaterThan(callsBefore);
    expect(m.search.mock.calls.at(-1)![0].archived).toBe('only');
    expect(text(), 'прежняя живая выдача осталась на экране').not.toContain('Живой разговор');
    expect(text(), 'архивная выдача не появилась').toContain('Архивный разговор');
  });
});
