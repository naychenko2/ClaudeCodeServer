import { describe, it, expect, vi, beforeEach } from 'vitest';

// api.ts берёт request/readStoredToken из offline.ts — мокаем, чтобы проверить,
// какие options уходят в request из getHistoryTail (вес ответа, live, chatScope).
const { request, readStoredToken } = vi.hoisted(() => ({
  request: vi.fn(),
  readStoredToken: vi.fn(() => 'tok'),
}));
vi.mock('../offline', () => ({ request, readStoredToken }));

import { api } from '../api';

type Opts = { live?: boolean; chatScope?: string; onBytes?: (n: number) => void };
const lastOpts = () => (request.mock.calls[0] as [string, Opts])[1];

describe('getHistoryTail — прокладка onBytes, live и chatScope', () => {
  beforeEach(() => {
    request.mockReset();
    request.mockResolvedValue({});
  });

  it('api.sessions.getHistoryTail передаёт тот же onBytes в request', async () => {
    const onBytes = vi.fn();
    await api.sessions.getHistoryTail('p1', 's1', { after: -1 }, onBytes);
    expect(lastOpts().onBytes).toBe(onBytes);
  });

  it('api.chats.getHistoryTail передаёт тот же onBytes в request', async () => {
    const onBytes = vi.fn();
    await api.chats.getHistoryTail('c1', { after: -1 }, onBytes);
    expect(lastOpts().onBytes).toBe(onBytes);
  });

  it('без onBytes в request уходит undefined', async () => {
    await api.chats.getHistoryTail('c1', { after: -1 });
    expect(lastOpts().onBytes).toBeUndefined();
  });

  it.each([
    ['sessions', () => api.sessions.getHistoryTail('p1', 's1', { after: -1, limit: 100 }), 's1'],
    ['chats', () => api.chats.getHistoryTail('c1', { after: -1, limit: 100 }), 'c1'],
  ])('%s: начальный кадр after=-1&limit → live:false и chatScope по id', async (_n, call, sid) => {
    await call();
    expect(lastOpts().live).toBe(false);
    expect(lastOpts().chatScope).toBe(sid);
  });

  it.each([
    ['sessions', () => api.sessions.getHistoryTail('p1', 's1', { after: 5 })],
    ['chats', () => api.chats.getHistoryTail('c1', { after: 0 })],
  ])('%s: after>=0 (хвост) → live:true и chatScope undefined', async (_n, call) => {
    await call();
    expect(lastOpts().live).toBe(true);
    expect(lastOpts().chatScope).toBeUndefined();
  });

  // Ранняя страница (W3 A2): live — ранние страницы в IndexedDB не копим (их ключ
  // меняется с fp, а окно строится из начального кадра и хвостов)
  it.each([
    ['sessions', () => api.sessions.getHistoryTail('p1', 's1', { after: -1, before: 8, fp: 'f' }), 's1'],
    ['chats', () => api.chats.getHistoryTail('c1', { after: -1, before: 8, fp: 'f' }), 'c1'],
  ])('%s: before (ранняя страница) → live:true и chatScope undefined', async (_n, call) => {
    await call();
    expect(lastOpts().live).toBe(true);
    expect(lastOpts().chatScope).toBeUndefined();
  });

  // Полный/начальный/хвостовой ответы не подменяют друг друга по одному ключу:
  // ключ по-чатового класса включает URL (offline.ts chatClassKey) — разные запросы
  // дают разные URL; хвост вообще не пишется в кэш (live)
  it('полная выдача и начальный кадр — разные ключи по-чатового класса', async () => {
    await api.chats.getHistory('c1');
    const urlFull = lastUrl();
    await api.chats.getHistoryTail('c1', { after: -1, limit: 100 });
    const urlInit = (request.mock.calls[1] as [string])[0];
    expect(urlInit).toContain('after=-1&limit=100');
    expect(urlInit).not.toBe(urlFull); // разные URL → разные ключи одного чата
    expect((request.mock.calls[1] as [string, Opts])[1].chatScope).toBe('c1');
    expect(lastOpts().chatScope).toBe('c1');
  });
});

// URL-контракт курсора (historyCursorParams, features/sessions/api.ts): после after
// идёт fp только у настоящего курсора, и он URL-encoded. Одна строка формата на
// обе вертикали (sessions и chats) — её держит этот тест, а не только onBytes/live.
const lastUrl = () => (request.mock.calls[0] as [string])[0];

describe('URL курсора докачки истории — after и fp', () => {
  beforeEach(() => {
    request.mockReset();
    request.mockResolvedValue({});
  });

  it('sessions: настоящий курсор → after и encoded fp в URL', async () => {
    await api.sessions.getHistoryTail('p1', 's1', { after: 5, fp: 'a b/c' });
    expect(lastUrl()).toBe('/projects/p1/sessions/s1/history?after=5&fp=a%20b%2Fc');
  });

  it('chats: та же строка формата для чата вне проекта', async () => {
    await api.chats.getHistoryTail('c1', { after: 0, fp: 'x' });
    expect(lastUrl()).toBe('/chats/c1/history?after=0&fp=x');
  });

  it('без fp (первая загрузка after=-1) → в URL только after', async () => {
    await api.sessions.getHistoryTail('p1', 's1', { after: -1 });
    expect(lastUrl()).toBe('/projects/p1/sessions/s1/history?after=-1');
  });

  // Начальный кадр (W3 A2): limit — после after; ранняя страница: before — после fp
  it('начальный кадр с limit → after и limit в URL', async () => {
    await api.chats.getHistoryTail('c1', { after: -1, limit: 100 });
    expect(lastUrl()).toBe('/chats/c1/history?after=-1&limit=100');
  });

  it('ранняя страница → after, encoded fp и before в URL', async () => {
    await api.chats.getHistoryTail('c1', { after: -1, before: 8, fp: 'a b' });
    expect(lastUrl()).toBe('/chats/c1/history?after=-1&fp=a%20b&before=8');
  });
});
