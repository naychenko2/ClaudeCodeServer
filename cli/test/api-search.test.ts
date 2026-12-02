// REST-поиск по чатам (CS-4 → CS-6): контракт URL, JWT и разбор ответа.
// Сеть заменена подставным fetch: тест читает ровно те строки, которые ушли бы на
// сервер, и отдаёт ответ той формы, которую собирает ChatSearchController.

import test from 'node:test';
import assert from 'node:assert/strict';

import { ApiClient, ApiError, InvalidResponseError, type FetchImpl } from '../src/api/client.ts';
import type { ChatSearchResponseDto } from '../src/api/types.ts';

const SERVER = 'http://srv.test';
const TOKEN = 'jwt-токен';

type Call = { url: string; init: RequestInit };

function respond(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: () => Promise.resolve(JSON.stringify(body)),
    headers: new Headers(),
  } as Response;
}

/** Клиент с записанным вызовом: one-shot ответ либо отказ. */
function clientWith(body: unknown, status = 200): { api: ApiClient; calls: Call[] } {
  const calls: Call[] = [];
  const fetchImpl: FetchImpl = (url: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    return Promise.resolve(respond(body, status));
  };
  return { api: new ApiClient(SERVER, fetchImpl), calls };
}

const sampleResponse: ChatSearchResponseDto = {
  items: [
    {
      chat: { id: 'c1', name: 'Индекс истории', projectId: 'p1', status: 'active', updatedAt: '2026-11-29T10:00:00Z' },
      projectName: 'AI Home',
      match: {
        kind: 'human',
        messageIndex: 7,
        timestamp: 1_764_000_000_000,
        parts: [
          { text: 'до совпадения ', match: false },
          { text: 'поиск', match: true },
          { text: ' после', match: false },
        ],
      },
    },
  ],
  nextCursor: 'cursor-2',
  complete: false,
  indexState: 'indexing',
  contentSearched: true,
};

test('searchChats: q/projectId/archived/limit/cursor уходят параметрами, JWT — Bearer', async () => {
  const { api, calls } = clientWith(sampleResponse);
  await api.searchChats(TOKEN, {
    q: 'поиск',
    projectId: 'p1',
    archived: 'include',
    limit: 5,
    cursor: 'cursor-1',
  });

  assert.equal(calls.length, 1);
  const url = new URL(calls[0]!.url);
  assert.equal(url.origin + url.pathname, `${SERVER}/api/chats/search`);
  assert.equal(url.searchParams.get('q'), 'поиск');
  assert.equal(url.searchParams.get('projectId'), 'p1');
  assert.equal(url.searchParams.get('archived'), 'include');
  assert.equal(url.searchParams.get('limit'), '5');
  assert.equal(url.searchParams.get('cursor'), 'cursor-1');
  assert.equal(url.searchParams.get('global'), null, 'projectId и global взаимоисключающи');
  const headers = calls[0]!.init.headers as Record<string, string>;
  assert.equal(headers.authorization, `Bearer ${TOKEN}`);
});

test('searchChats: global=true без projectId; «Личное» — без обоих параметров', async () => {
  const global = clientWith(sampleResponse);
  await global.api.searchChats(TOKEN, { q: 'кот', global: true });
  const globalUrl = new URL(global.calls[0]!.url);
  assert.equal(globalUrl.searchParams.get('global'), 'true');
  assert.equal(globalUrl.searchParams.get('projectId'), null);

  // Личное пространство: ни projectId, ни global — сервер читает personal-scope.
  const personal = clientWith(sampleResponse);
  await personal.api.searchChats(TOKEN, { q: 'кот', projectId: null, cursor: null });
  const personalUrl = new URL(personal.calls[0]!.url);
  assert.equal(personalUrl.searchParams.get('projectId'), null);
  assert.equal(personalUrl.searchParams.get('global'), null);
  assert.equal(personalUrl.searchParams.get('cursor'), null, 'пустой cursor в запрос не попадает');
});

test('searchChats: разбирает parts/projectName/complete/indexState/nextCursor', async () => {
  const { api } = clientWith(sampleResponse);
  const response = await api.searchChats(TOKEN, { q: 'поиск', projectId: 'p1' });

  assert.equal(response.items.length, 1);
  const item = response.items[0]!;
  assert.equal(item.chat.id, 'c1');
  assert.equal(item.chat.name, 'Индекс истории');
  assert.equal(item.projectName, 'AI Home');
  assert.equal(item.match?.messageIndex, 7);
  assert.deepEqual(item.match?.parts, [
    { text: 'до совпадения ', match: false },
    { text: 'поиск', match: true },
    { text: ' после', match: false },
  ]);
  // Ни одна часть не несёт сырого markup: сервер отдаёт текст и флаг, не строку с тегами.
  for (const part of item.match?.parts ?? []) {
    assert.equal(typeof part.text, 'string');
    assert.equal(part.text.includes('<mark>'), false);
  }
  assert.equal(response.nextCursor, 'cursor-2');
  assert.equal(response.complete, false);
  assert.equal(response.indexState, 'indexing');
  assert.equal(response.contentSearched, true);
});

test('searchChats: title-only ответ без match и пустой cursor разбираются штатно', async () => {
  const { api } = clientWith({
    items: [{ chat: { id: 'c2', name: 'Быстрый поиск' }, projectName: null, match: null }],
    nextCursor: null,
    complete: true,
    indexState: 'ready',
    contentSearched: false,
  });
  const response = await api.searchChats(TOKEN, { q: 'поиск' });
  assert.equal(response.items[0]!.match ?? null, null);
  assert.equal(response.items[0]!.projectName ?? null, null);
  assert.equal(response.nextCursor ?? null, null);
  assert.equal(response.contentSearched, false);
});

test('searchChats: ответ без items/complete — InvalidResponseError, а не «нет связи»', async () => {
  const { api } = clientWith({ items: [], indexState: 'ready' });
  await assert.rejects(() => api.searchChats(TOKEN, { q: 'кот' }), (err: unknown) => {
    assert.ok(err instanceof ApiError);
    assert.ok(err instanceof InvalidResponseError, 'неполный ответ назван сетевым отказом');
    assert.equal(err.status, 0);
    return true;
  });
});

test('searchChats: 503 отдаётся ApiError со статусом — вызывающий оставляет fallback', async () => {
  const { api } = clientWith({ error: 'Поиск временно недоступен', code: 'search_unavailable' }, 503);
  await assert.rejects(() => api.searchChats(TOKEN, { q: 'кот' }), (err: unknown) => {
    assert.ok(err instanceof ApiError);
    assert.equal(err.status, 503);
    assert.equal(err.message, 'Поиск временно недоступен');
    return true;
  });
});

test('searchChats: abort доходит до сети сигналом и не превращается в ConnectionError', async () => {
  const signals: AbortSignal[] = [];
  const fetchImpl: FetchImpl = (_url: RequestInfo | URL, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
    const signal = init?.signal;
    assert.ok(signal !== undefined && signal !== null, 'сигнал не дошёл до fetch');
    signals.push(signal);
    signal.addEventListener('abort', () => reject(new DOMException('Отменено', 'AbortError')));
  });
  const api = new ApiClient(SERVER, fetchImpl);
  const controller = new AbortController();
  const pending = api.searchChats(TOKEN, { q: 'кот' }, controller.signal);
  controller.abort();
  await assert.rejects(pending, (err: unknown) => {
    assert.equal(err instanceof ApiError, false, 'отмена — не ApiError «нет связи»');
    assert.equal((err as DOMException).name, 'AbortError');
    return true;
  });
  assert.equal(signals.length, 1);
  assert.equal(signals[0]!.aborted, true);
});
