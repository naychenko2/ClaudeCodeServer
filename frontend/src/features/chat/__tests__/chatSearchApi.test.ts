// Вызов поиска (CS-5) на уровне API-слоя: live (фрагменты не пишутся в офлайн-кэш
// IndexedDB — сервер отвечает no-store, и подставить под новый запрос прошлую выдачу
// значит соврать), бюджет 2 с и AbortSignal, доходящий до request.
// lib/offline мокируется целиком: проверяется именно то, как поисковый метод его зовёт.
// vi.hoisted: мок-фабрика живёт на этапе импортов, раньше тела модуля — обычный
// const здесь ещё не инициализирован (TDZ).
const { calls } = vi.hoisted(() => ({
  calls: [] as Array<{ url: string; options?: Record<string, unknown> }>,
}));

vi.mock('../../../lib/offline', () => ({
  readStoredToken: () => 'token',
  request: (url: string, options?: Record<string, unknown>) => {
    calls.push({ url, options });
    return Promise.resolve({ items: [], nextCursor: null, complete: true, indexState: 'ready', contentSearched: true });
  },
}));

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { chatsApi } from '../api';
import { PERSONAL_SCOPE } from '../search';

beforeEach(() => { calls.length = 0; });

describe('GET /api/chats/search', () => {
  it('проектный охват: ключи контракта, live и бюджет 2 с', async () => {
    await chatsApi.chats.search({ q: 'поиск', scope: { projectId: 'p1' }, archived: 'exclude', limit: 50 });
    expect(calls).toHaveLength(1);
    // request() получает путь без BASE ('/api' он дописывает сам) — берём запрос как есть
    const p = new URLSearchParams(calls[0].url.split('?')[1] ?? '');
    expect(p.get('q')).toBe('поиск');
    expect(p.get('projectId')).toBe('p1');
    expect(p.get('limit')).toBe('50');
    expect(calls[0].options).toMatchObject({ live: true, timeoutMs: 2000 });
  });

  it('личный охват — без projectId и global', async () => {
    await chatsApi.chats.search({ q: 'а', scope: PERSONAL_SCOPE, archived: 'only', limit: 20 });
    // request() получает путь без BASE ('/api' он дописывает сам) — берём запрос как есть
    const p = new URLSearchParams(calls[0].url.split('?')[1] ?? '');
    expect(p.get('projectId')).toBeNull();
    expect(p.get('global')).toBeNull();
    expect(p.get('archived')).toBe('only');
  });

  it('AbortSignal вызывающего доходит до request', async () => {
    const controller = new AbortController();
    await chatsApi.chats.search({ q: 'а', scope: PERSONAL_SCOPE, archived: 'exclude', limit: 20 }, controller.signal);
    expect(calls[0].options?.signal).toBe(controller.signal);
  });
});
