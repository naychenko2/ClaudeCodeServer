// Хук удалённого поиска (CS-5): debounce 250 мс, один живой запрос, поздний ответ не
// затирает новый, отказ → title-only без unhandled rejection, оси фильтра не зовут
// сервер заново. Окружение — fake-DOM mount (как в тестах списков): хук проверяется
// в реальном ритме React (act + таймеры), а не вызовом функции.
import { act, createElement, type ReactElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installFakeDom, mount, textNodes, uninstallFakeDom } from '../../../components/chat/__tests__/fakeDom';
import { api } from '../../../lib/api';
import { defaultChatFilters, type ChatFilters } from '../../../lib/chatFilters';
import { useChatSearch } from '../useChatSearch';
import { PERSONAL_SCOPE, type ChatSearchItem, type ChatSearchResponse, type SearchScope } from '../search';
import type { Session } from '../../../types';

function session(id: string): Session {
  return {
    id, name: `Чат ${id}`, projectId: null, personaId: null,
    createdAt: '2026-11-01T00:00:00Z', updatedAt: '2026-11-02T00:00:00Z',
    status: 'active', origin: 'manual', isPinned: false,
  } as Session;
}
function item(id: string): ChatSearchItem {
  return { chat: session(id), projectName: null, match: null };
}
function response(items: ChatSearchItem[], over: Partial<ChatSearchResponse> = {}): ChatSearchResponse {
  return { items, nextCursor: null, complete: true, indexState: 'ready', contentSearched: true, ...over };
}
function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

const PROJECT: SearchScope = { projectId: 'p1' };

interface Props { q: string; scope: SearchScope; filters: ChatFilters; active: boolean }

// Хост печатает состояние как JSON в одном текстовом узле: тест читает ровно то, что
// увидел бы потребитель хука.
function Host(props: Props): ReactElement {
  const { state } = useChatSearch(props);
  return createElement('div', { 'data-testid': 'state' },
    JSON.stringify({ status: state.status, ids: state.items.map(i => i.chat.id), rawCount: state.rawCount }));
}

type Handle = ReturnType<typeof mount>;

function stateOf(handle: Handle) {
  return JSON.parse(textNodes(handle.container).join('')) as { status: string; ids: string[]; rawCount: number };
}
function renderState(handle: Handle, props: Props) {
  act(() => { handle.root.render(createElement(Host, props)); });
  return stateOf(handle);
}

let unhandled: unknown[] = [];
let handle: Handle;

beforeEach(() => {
  vi.useFakeTimers();
  installFakeDom();
  unhandled = [];
  process.on('unhandledRejection', (e) => { unhandled.push(e); });
});

afterEach(() => {
  act(() => { handle.root.unmount(); });
  vi.useRealTimers();
  vi.restoreAllMocks();
  uninstallFakeDom();
});

const base: Props = { q: 'поиск', scope: PROJECT, filters: defaultChatFilters(), active: true };

describe('состояния', () => {
  it('пустой ввод — запроса нет, состояния поиска нет', async () => {
    const search = vi.spyOn(api.chats, 'search').mockResolvedValue(response([]));
    handle = mount(createElement(Host, { ...base, q: '' }));
    expect(renderState(handle, { ...base, q: '' }).status).toBe('idle');
    await act(async () => { vi.advanceTimersByTime(1000); });
    expect(search).not.toHaveBeenCalled();
  });

  it('один символ — объяснение, сервер не зовётся', async () => {
    const search = vi.spyOn(api.chats, 'search').mockResolvedValue(response([]));
    handle = mount(createElement(Host, { ...base, q: 'п' }));
    expect(renderState(handle, { ...base, q: 'п' }).status).toBe('short');
    await act(async () => { vi.advanceTimersByTime(1000); });
    expect(search).not.toHaveBeenCalled();
  });

  it('два символа: сначала ожидание, запрос — после debounce', async () => {
    const search = vi.spyOn(api.chats, 'search').mockResolvedValue(response([item('a')]));
    handle = mount(createElement(Host, base));
    // поле принято — состояние ожидания есть сразу, до всякого запроса
    expect(renderState(handle, base).status).toBe('loading');
    expect(search).not.toHaveBeenCalled();
    await act(async () => { vi.advanceTimersByTime(249); });
    expect(search).not.toHaveBeenCalled();
    await act(async () => { vi.advanceTimersByTime(1); });
    expect(search).toHaveBeenCalledTimes(1);
    expect(renderState(handle, base).status).toBe('results');
  });

  it('результат — серверный порядок, дедуп по chatId, оси применены', async () => {
    vi.spyOn(api.chats, 'search').mockResolvedValue(response([item('a'), item('b'), item('a')]));
    handle = mount(createElement(Host, base));
    await act(async () => { vi.advanceTimersByTime(300); });
    // rawCount — число ЧАТОВ в ответе (дубль той же строки не второй чат),
    // items — то же минус оси фильтра
    expect(renderState(handle, base)).toMatchObject({ status: 'results', ids: ['a', 'b'], rawCount: 2 });
  });

  it('оси фильтра отсеивают ответ, не зовя сервер заново', async () => {
    const search = vi.spyOn(api.chats, 'search').mockResolvedValue(response([
      item('a'), { ...item('b'), chat: { ...session('b'), origin: 'task' } },
    ]));
    handle = mount(createElement(Host, base));
    await act(async () => { vi.advanceTimersByTime(300); });
    expect(renderState(handle, base).ids).toEqual(['a', 'b']);
    const filtered = { ...base, filters: { ...defaultChatFilters(), origins: ['manual' as const] } };
    expect(renderState(handle, filtered).ids).toEqual(['a']);
    expect(search).toHaveBeenCalledTimes(1);
  });

  it('чип «Завершён» + обычный режим: запрос — archived=exclude, архив не занимает страницу', async () => {
    // Две оси различаются именно здесь: серверная ось (параметр archived) задаётся
    // только режимом списка — чип статуса не просит у сервера архив. Клиентская ось
    // (matchSearchItem) при этом живая: живой чат выполненной задачи показан,
    // архивная строка — даже если сервер бы её вернула — отсечена и не даёт ложных
    // «ничего не найдено» / «скрыто фильтрами».
    const search = vi.spyOn(api.chats, 'search').mockResolvedValue(response([
      { ...item('done-live'), chat: { ...session('done-live'), taskDone: true } },
      { ...item('archived'), chat: { ...session('archived'), taskDone: true, isArchived: true } },
    ]));
    const done: ChatFilters = { ...defaultChatFilters(), statuses: ['active', 'waiting', 'error', 'done'] };
    const props = { ...base, filters: done };
    handle = mount(createElement(Host, props));
    await act(async () => { vi.advanceTimersByTime(300); });
    // запрос ушёл с exclude — архивные строки не занимают серверную страницу
    expect(search.mock.calls[0][0]).toMatchObject({ archived: 'exclude' });
    expect(renderState(handle, props)).toMatchObject({ status: 'results', ids: ['done-live'], rawCount: 2 });

    // режим архива — ось 'only' независимо от чипа
    renderState(handle, { ...props, filters: { ...done, archivedOnly: true } });
    await act(async () => { vi.advanceTimersByTime(300); });
    expect(search.mock.calls[1][0]).toMatchObject({ archived: 'only' });
  });

  it('отказ — title-only состояние, без unhandled rejection', async () => {
    vi.spyOn(api.chats, 'search').mockRejectedValue({ status: 503, body: { code: 'search_unavailable' } });
    handle = mount(createElement(Host, base));
    await act(async () => { vi.advanceTimersByTime(300); });
    expect(renderState(handle, base).status).toBe('error');
    await act(async () => { await Promise.resolve(); });
    expect(unhandled).toEqual([]);
  });

  it('«Повторить» делает новый запрос по тому же ключу', async () => {
    const search = vi.spyOn(api.chats, 'search')
      .mockRejectedValueOnce({ status: 429 })
      .mockResolvedValueOnce(response([item('a')]));
    let retry: (() => void) | null = null;
    handle = mount(createElement(HostWithRetry, { ...base, onRetry: (r: () => void) => { retry = r; } }));
    await act(async () => { vi.advanceTimersByTime(300); });
    expect(stateOf(handle).status).toBe('error');
    // «Повторить» — не смена q: тот же ключ, новый запрос
    act(() => { retry!(); });
    await act(async () => { vi.advanceTimersByTime(300); });
    expect(search).toHaveBeenCalledTimes(2);
    expect(search.mock.calls[1][0]).toMatchObject({ q: 'поиск', scope: PROJECT });
    expect(stateOf(handle).status).toBe('results');
  });
});

describe('ключ запроса', () => {
  it('ось архива и охват уезжают в запрос, чужие оси — нет', async () => {
    const search = vi.spyOn(api.chats, 'search').mockResolvedValue(response([]));
    handle = mount(createElement(Host, base));
    await act(async () => { vi.advanceTimersByTime(300); });
    expect(search.mock.calls[0][0]).toMatchObject({ q: 'поиск', scope: PROJECT, archived: 'exclude', limit: 50 });

    const archived = { ...base, filters: { ...defaultChatFilters(), archivedOnly: true } };
    renderState(handle, archived);
    await act(async () => { vi.advanceTimersByTime(300); });
    expect(search.mock.calls[1][0]).toMatchObject({ archived: 'only' });

    renderState(handle, { ...archived, scope: { global: true } });
    await act(async () => { vi.advanceTimersByTime(300); });
    expect(search.mock.calls[2][0]).toMatchObject({ scope: { global: true } });
    expect(search).toHaveBeenCalledTimes(3);
  });

  it('личный охват — отдельный ключ (не «global»)', async () => {
    const search = vi.spyOn(api.chats, 'search').mockResolvedValue(response([]));
    handle = mount(createElement(Host, { ...base, scope: PERSONAL_SCOPE }));
    await act(async () => { vi.advanceTimersByTime(300); });
    expect(search.mock.calls[0][0]).toMatchObject({ scope: {} });
  });
});

describe('конкурентность', () => {
  it('LateResponse_НеЗатираетНовыйQuery', async () => {
    const first = deferred<ChatSearchResponse>();
    const calls: Array<() => void> = [];
    vi.spyOn(api.chats, 'search')
      .mockImplementationOnce(() => { calls.push(() => first.resolve(response([item('old')]))); return first.promise; })
      .mockImplementationOnce(() => Promise.resolve(response([item('new')])));

    handle = mount(createElement(Host, base));
    await act(async () => { vi.advanceTimersByTime(300); });
    expect(renderState(handle, base).status).toBe('loading');

    // новый запрос при живом старом: он побеждает, и его ответ приходит первым
    renderState(handle, { ...base, q: 'поиск2' });
    await act(async () => { vi.advanceTimersByTime(300); });
    expect(renderState(handle, { ...base, q: 'поиск2' }).ids).toEqual(['new']);

    // старый ответ догоняет позже — под новым q он не имеет права появиться
    calls[0]();
    await act(async () => { await Promise.resolve(); });
    expect(renderState(handle, { ...base, q: 'поиск2' })).toMatchObject({ status: 'results', ids: ['new'] });
  });

  it('смена q отменяет прежний запрос: сигнал доходит до вызова', async () => {
    // Мок держит сигналы как настоящий fetch: отмена observable именно здесь
    const signals: AbortSignal[] = [];
    vi.spyOn(api.chats, 'search').mockImplementation((_req, signal) => {
      signals.push(signal as AbortSignal);
      return new Promise<ChatSearchResponse>(() => {});
    });
    handle = mount(createElement(Host, base));
    await act(async () => { vi.advanceTimersByTime(300); });
    expect(signals).toHaveLength(1);
    expect(signals[0].aborted).toBe(false);
    renderState(handle, { ...base, q: 'поиск2' });
    await act(async () => { vi.advanceTimersByTime(300); });
    expect(signals).toHaveLength(2);
    expect(signals[0].aborted).toBe(true);
    expect(signals[1].aborted).toBe(false);
  });

  it('отмена прежнего запроса не становится отказом', async () => {
    const abort = new Error('aborted');
    abort.name = 'AbortError';
    const first = deferred<ChatSearchResponse>();
    vi.spyOn(api.chats, 'search')
      .mockImplementationOnce(() => first.promise)
      .mockImplementationOnce(() => Promise.resolve(response([item('new')])));
    handle = mount(createElement(Host, base));
    await act(async () => { vi.advanceTimersByTime(300); });
    // смена q — cleanup эффекта отменяет висящий запрос; тест завершает его как abort
    renderState(handle, { ...base, q: 'поиск2' });
    first.reject(abort);
    await act(async () => { vi.advanceTimersByTime(300); });
    expect(renderState(handle, { ...base, q: 'поиск2' })).toMatchObject({ status: 'results', ids: ['new'] });
    expect(unhandled).toEqual([]);
  });
});

// Отдельный хост для «Повторить»: retry — часть возврата хука, и тест зовёт его
// настоящим вызовом, а не имитирует смену ключа.
function HostWithRetry(props: Props & { onRetry: (retry: () => void) => void }): ReactElement {
  const { state, retry } = useChatSearch(props);
  props.onRetry(retry);
  return createElement('div', { 'data-testid': 'state' }, JSON.stringify({ status: state.status }));
}
