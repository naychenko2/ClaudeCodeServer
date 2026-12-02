// Живой каталог: handshake без JoinSession, буфер между join и снимком, epoch-гард
// поздних REST, reconnect-сверка, непрыгающий порядок и «Недавние» по открытиям.
// Сеть и сервер заменены фейками той же поверхности, что использует CatalogLive;
// настоящий TTY здесь не нужен нигде.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import type { MeResponse, ProjectDto, SessionDto } from '../src/api/types.ts';
import { CatalogLive, GLOBAL_LOAD_CONCURRENCY } from '../src/catalog/live.ts';
import {
  CatalogStore,
  PERSONAL_SCOPE_KEY,
  RecentStore,
  RECENT_LIMIT,
  projectScopeKey,
} from '../src/catalog/store.ts';
import { ConfigStore, UI_PREFS_VERSION, type RecentOpenRecord } from '../src/config.ts';
import { SessionHubClient } from '../src/hub/client.ts';
import { profilePaths } from '../src/paths.ts';
import type { LiveMessage } from '../src/protocol/serverMessages.ts';
import { startCatalogSafely } from '../src/tui/startup.ts';

const SERVER_URL = 'http://srv.test';
const USER_ID = 'u-1';

// ── фейки ────────────────────────────────────────────────────────────────────

class Deferred {
  promise: Promise<void>;
  resolve!: () => void;
  reject!: (reason: unknown) => void;

  constructor() {
    this.promise = new Promise<void>((res, rej) => {
      this.resolve = res;
      this.reject = rej;
    });
  }
}

const tick = (): Promise<void> => new Promise<void>((resolve) => setImmediate(resolve));

async function waitMs(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Фейк каталожного хаба: вызовы и доставка событий без сети. joinSession здесь нет
 * по построению фейка: каталог физически не может позвать то, чего он не знает.
 */
class FakeCatalogHub {
  readonly calls: string[] = [];
  connectCalls = 0;
  /** Открытые gates по имени вызова: тест держит join/stop сколько нужно. */
  readonly gates = new Map<string, Promise<void>>();
  /** Ошибки по имени вызова: отказ транспорта проверяется без сети. */
  readonly errors = new Map<string, Error>();

  #messageHandlers: Array<(message: LiveMessage) => void> = [];
  #reconnectingHandlers: Array<() => void> = [];
  #reconnectedHandlers: Array<() => void> = [];
  #closeHandlers: Array<() => void> = [];

  async connect(): Promise<void> {
    this.connectCalls += 1;
    this.calls.push('connect');
    await this.#gateOrError('connect');
  }

  async stop(): Promise<void> {
    this.calls.push('stop');
    await this.#gateOrError('stop');
  }

  async joinUser(userId: string): Promise<void> {
    this.calls.push('joinUser:' + userId);
    await this.#gateOrError('joinUser:' + userId);
  }

  async leaveUser(userId: string): Promise<void> {
    this.calls.push('leaveUser:' + userId);
    await this.#gateOrError('leaveUser:' + userId);
  }

  async joinProject(projectId: string): Promise<void> {
    this.calls.push('joinProject:' + projectId);
    await this.#gateOrError('joinProject:' + projectId);
  }

  async leaveProject(projectId: string): Promise<void> {
    this.calls.push('leaveProject:' + projectId);
    await this.#gateOrError('leaveProject:' + projectId);
  }

  onMessage(handler: (message: LiveMessage) => void): () => void {
    this.#messageHandlers.push(handler);
    return () => {
      const index = this.#messageHandlers.indexOf(handler);
      if (index >= 0) this.#messageHandlers.splice(index, 1);
    };
  }

  onReconnecting(handler: () => void): () => void {
    this.#reconnectingHandlers.push(handler);
    return () => {
      const index = this.#reconnectingHandlers.indexOf(handler);
      if (index >= 0) this.#reconnectingHandlers.splice(index, 1);
    };
  }

  onReconnected(handler: () => void): () => void {
    this.#reconnectedHandlers.push(handler);
    return () => {
      const index = this.#reconnectedHandlers.indexOf(handler);
      if (index >= 0) this.#reconnectedHandlers.splice(index, 1);
    };
  }

  onClose(handler: () => void): () => void {
    this.#closeHandlers.push(handler);
    return () => {
      const index = this.#closeHandlers.indexOf(handler);
      if (index >= 0) this.#closeHandlers.splice(index, 1);
    };
  }

  emit(message: LiveMessage): void {
    for (const handler of [...this.#messageHandlers]) handler(message);
  }

  emitReconnecting(): void {
    for (const handler of [...this.#reconnectingHandlers]) handler();
  }

  emitReconnected(): void {
    for (const handler of [...this.#reconnectedHandlers]) handler();
  }

  count(prefix: string): number {
    return this.calls.filter((call) => call.startsWith(prefix)).length;
  }

  #gateOrError(key: string): Promise<void> {
    const error = this.errors.get(key);
    if (error !== undefined) return Promise.reject(error);
    const gate = this.gates.get(key);
    return gate ?? Promise.resolve();
  }
}

/** Фейк REST-каталога: списки, gates и счётчик одновременных запросов. */
class FakeCatalogApi {
  readonly calls: string[] = [];
  projects: ProjectDto[] = [];
  chatsByProject = new Map<string, SessionDto[]>();
  personalChats: SessionDto[] = [];
  /** Gates по имени ручки: 'personal', 'project:<id>', 'projects'. */
  readonly gates = new Map<string, Promise<void>>();
  readonly errors = new Map<string, Error>();
  active = 0;
  maxActive = 0;

  async me(): Promise<MeResponse> {
    return { userId: USER_ID, username: 'andrey' };
  }

  async projectsList(): Promise<ProjectDto[]> {
    return await this.#request('projects', () => this.projects);
  }

  async chats(): Promise<SessionDto[]> {
    return await this.#request('personal', () => this.personalChats);
  }

  async projectSessions(_token: string, projectId: string): Promise<SessionDto[]> {
    const key = 'project:' + projectId;
    return await this.#request(key, () => this.chatsByProject.get(projectId) ?? []);
  }

  count(prefix: string): number {
    return this.calls.filter((call) => call.startsWith(prefix)).length;
  }

  async #request<T>(key: string, data: () => T): Promise<T> {
    this.calls.push(key);
    this.active += 1;
    this.maxActive = Math.max(this.maxActive, this.active);
    try {
      const error = this.errors.get(key);
      if (error !== undefined) throw error;
      const gate = this.gates.get(key);
      if (gate !== undefined) await gate;
      return data();
    } finally {
      this.active -= 1;
    }
  }
}

function chatDto(
  id: string,
  opts: { name?: string; projectId?: string | null; updatedAt?: string; status?: string } = {},
): SessionDto {
  return {
    id,
    name: opts.name ?? 'чат ' + id,
    projectId: opts.projectId ?? null,
    status: (opts.status ?? 'active') as SessionDto['status'],
    updatedAt: opts.updatedAt ?? '2026-11-01T00:00:00.000Z',
  };
}

function projectDto(id: string, name: string, sessionCount?: number): ProjectDto {
  return { id, name, sessionCount };
}

function makeLive(options: {
  hub?: FakeCatalogHub;
  api?: FakeCatalogApi;
} = {}): { live: CatalogLive; hub: FakeCatalogHub; api: FakeCatalogApi; store: CatalogStore } {
  const hub = options.hub ?? new FakeCatalogHub();
  const api = options.api ?? new FakeCatalogApi();
  const store = new CatalogStore();
  // Структурная проверка: CatalogApi/CatalogHub описаны ровно теми методами, которые
  // есть у фейков, — лишнего (JoinSession, SendMessage) здесь нет по построению.
  const live = new CatalogLive({
    api: {
      me: api.me.bind(api),
      projects: api.projectsList.bind(api),
      chats: api.chats.bind(api),
      projectSessions: api.projectSessions.bind(api),
    },
    hub,
    store,
    token: 'token-1',
    userId: USER_ID,
  });
  return { live, hub, api, store };
}

// ── handshake и членство ─────────────────────────────────────────────────────

test('Каталог: start даёт connect + ровно один JoinUser; JoinSession у каталога нет вовсе', async () => {
  const { live, hub, api } = makeLive();
  api.projects = [projectDto('p-1', 'проект один')];

  await live.start();

  assert.deepEqual(hub.calls, ['connect', 'joinUser:' + USER_ID]);
  assert.equal(hub.count('joinProject'), 0, 'без выбранного проекта проект-группы нет');
  assert.equal(hub.count('joinSession'), 0, 'JoinSession — не операция каталога');
  assert.ok(api.calls.includes('projects'));
  assert.ok(api.calls.includes('personal'), 'личное пространство загружается сразу');
});

test('Каталог: выбранный проект — Join после смены, Leave прежнего, снимок нового scope', async () => {
  const { live, hub, api, store } = makeLive();
  api.projects = [projectDto('p-1', 'проект один'), projectDto('p-2', 'проект два')];
  api.chatsByProject.set('p-1', [chatDto('c-1', { projectId: 'p-1' })]);
  api.chatsByProject.set('p-2', [chatDto('c-2', { projectId: 'p-2' })]);

  await live.setProject('p-1');
  assert.deepEqual(hub.calls, ['joinProject:p-1']);
  assert.deepEqual(store.chatsOf(projectScopeKey('p-1')), ['c-1']);

  await live.setProject('p-2');
  assert.deepEqual(hub.calls, ['joinProject:p-1', 'leaveProject:p-1', 'joinProject:p-2']);
  assert.deepEqual(store.chatsOf(projectScopeKey('p-2')), ['c-2']);

  // Тот же проект повторно: ни второго join, ни перечитывания.
  await live.setProject('p-2');
  assert.equal(hub.count('joinProject:p-2'), 1);
  assert.equal(api.count('project:p-2'), 1);
});

// ── снимок + буфер ───────────────────────────────────────────────────────────

test('Каталог: события окна «join … снимок» буферизуются и применяются поверх снимка', async () => {
  const { live, hub, api, store } = makeLive();
  const gate = new Deferred();
  api.gates.set('personal', gate.promise);
  api.personalChats = [chatDto('c-1'), chatDto('c-2')];

  const starting = live.start();
  await tick();
  // Момент между join и ответом REST: кадры не должны уйти в store до снимка.
  hub.emit({ type: 'chat_renamed', sessionId: 'c-9', name: 'ещё не в снимке', topic: null });
  hub.emit({ type: 'chat_deleted', sessionId: 'c-2' });
  gate.resolve();
  await starting;

  // Снимок принёс c-1/c-2; буфер поверх него: c-9 дорисован в конец, c-2 убран despite снимка.
  assert.deepEqual(store.chatsOf(PERSONAL_SCOPE_KEY), ['c-1', 'c-9']);
  assert.equal(store.chat('c-2'), undefined, 'удалённый чат не вернулся из снимка');
  assert.equal(store.chat('c-9')?.name, 'ещё не в снимке');
});

test('Каталог: буфер поверх свежего снимка не портит его — повторный in-place тот же', async () => {
  const { live, hub, api, store } = makeLive();
  const gate = new Deferred();
  api.gates.set('personal', gate.promise);
  // Сервер успел: в снимке уже новое имя. Буфер несёт то же событие — dedup порядком.
  api.personalChats = [chatDto('c-1', { name: 'новое имя' })];

  const starting = live.start();
  await tick();
  hub.emit({ type: 'chat_renamed', sessionId: 'c-1', name: 'новое имя', topic: null });
  gate.resolve();
  await starting;

  assert.equal(store.chat('c-1')?.name, 'новое имя');
  assert.deepEqual(store.chatsOf(PERSONAL_SCOPE_KEY), ['c-1']);
});

// ── epoch: поздний ответ не перетирает свежий ────────────────────────────────

test('Каталог: поздний REST старого epoch отбрасывается, принятый — свежий', async () => {
  const { live, api, store } = makeLive();
  const slow = new Deferred();
  api.gates.set('personal', slow.promise);
  api.personalChats = [chatDto('c-old')];

  const first = live.refresh(PERSONAL_SCOPE_KEY);
  await tick();
  // Пока первый ответ в пути — второй запуск уже начал свою эпоху.
  api.gates.delete('personal');
  api.personalChats = [chatDto('c-new')];
  const second = await live.refresh(PERSONAL_SCOPE_KEY);

  assert.equal(second, true, 'вторая загрузка своей эпохи обязана пройти');
  slow.resolve();
  const firstApplied = await first;
  assert.equal(firstApplied, false, 'поздний ответ прежней эпохи не принимается');
  assert.deepEqual(store.chatsOf(PERSONAL_SCOPE_KEY), ['c-new'], 'поздний REST не перетёр свежий');

  // Мутация «снять epoch» (epoch-guard в applyScope) краснит ровно этот тест.
});

test('Каталог: два refresh одного scope — старший ответ не применяется позже свежего', async () => {
  const { live, api, store } = makeLive();
  const slow = new Deferred();
  api.gates.set('personal', slow.promise);
  api.personalChats = [chatDto('c-slow')];

  const slowRun = live.refresh(PERSONAL_SCOPE_KEY);
  await tick();
  api.gates.delete('personal');
  api.personalChats = [chatDto('c-fast')];
  const fastOk = await live.refresh(PERSONAL_SCOPE_KEY);

  assert.equal(fastOk, true);
  assert.deepEqual(store.chatsOf(PERSONAL_SCOPE_KEY), ['c-fast']);
  slow.resolve();
  assert.equal(await slowRun, false);
  assert.deepEqual(store.chatsOf(PERSONAL_SCOPE_KEY), ['c-fast'], 'старший ответ не вернулся');
});

// ── события: in-place, без движения порядка ─────────────────────────────────

test('Каталог: status/rename меняют строку на месте; delete убирает её; порядок стоит', async () => {
  const { live, hub, api, store } = makeLive();
  api.personalChats = [
    chatDto('c-1', { updatedAt: '2026-11-03T00:00:00.000Z' }),
    chatDto('c-2', { updatedAt: '2026-11-02T00:00:00.000Z' }),
    chatDto('c-3', { updatedAt: '2026-11-01T00:00:00.000Z' }),
  ];
  await live.start();
  const before = store.chatsOf(PERSONAL_SCOPE_KEY);
  assert.deepEqual(before, ['c-1', 'c-2', 'c-3']);

  hub.emit({ type: 'status_changed', sessionId: 'c-3', status: 'working', lastMessage: null, messageCount: 1 });
  hub.emit({ type: 'chat_renamed', sessionId: 'c-3', name: 'переименован', topic: null });

  assert.equal(store.chat('c-3')?.status, 'working');
  assert.equal(store.chat('c-3')?.name, 'переименован');
  assert.deepEqual(store.chatsOf(PERSONAL_SCOPE_KEY), before, 'live-событие не двигает строки и viewport');

  // Неизвестный id — дорисован в конец (до границы пересчёта), не наверх.
  hub.emit({ type: 'status_changed', sessionId: 'c-new', status: 'active', lastMessage: null, messageCount: 0 });
  assert.deepEqual(store.chatsOf(PERSONAL_SCOPE_KEY), [...before, 'c-new']);
  assert.equal(store.chat('c-new')?.name, null, 'имя незнакомой строки не выдумывается');

  hub.emit({ type: 'chat_deleted', sessionId: 'c-2' });
  assert.deepEqual(store.chatsOf(PERSONAL_SCOPE_KEY), ['c-1', 'c-3', 'c-new']);
  assert.equal(store.chat('c-2'), undefined);
});

test('Каталог: порядок пересчитывается на снимке, refresh и смене фильтра; live-событие — нет', async () => {
  const { live, hub, api, store } = makeLive();
  api.personalChats = [
    chatDto('c-1', { updatedAt: '2026-11-01T00:00:00.000Z' }),
    chatDto('c-2', { updatedAt: '2026-11-02T00:00:00.000Z' }),
  ];
  await live.start();
  assert.deepEqual(store.chatsOf(PERSONAL_SCOPE_KEY), ['c-2', 'c-1'], 'снимок сортирует по свежести');

  // Живой статус у худшей строки: строка изменилась, порядок — нет (selection/viewport стоят).
  hub.emit({ type: 'status_changed', sessionId: 'c-1', status: 'working', lastMessage: null, messageCount: 9 });
  assert.deepEqual(store.chatsOf(PERSONAL_SCOPE_KEY), ['c-2', 'c-1']);

  // Смена фильтра — граница пересчёта (§5): список строится по свежесчитанному порядку.
  assert.deepEqual(store.filterScope(PERSONAL_SCOPE_KEY, 'чат'), ['c-2', 'c-1'], 'фильтр даёт список по актуальному порядку');

  // Явный refresh: REST принёс c-1 свежее всех — порядок пересчитан.
  api.personalChats = [
    chatDto('c-1', { updatedAt: '2026-11-09T00:00:00.000Z' }),
    chatDto('c-2', { updatedAt: '2026-11-02T00:00:00.000Z' }),
  ];
  await live.refresh(PERSONAL_SCOPE_KEY);
  assert.deepEqual(store.chatsOf(PERSONAL_SCOPE_KEY), ['c-1', 'c-2'], 'refresh пересчитывает порядок');
});

test('чтение порядка — не событие: filterScope и searchChats не зовут подписчиков; изменение данных по-прежнему объявляет', () => {
  // Дефект Н1 живой приёмки CLI-TUI-18: TUI-подписчик стора строит строки навигатора
  // через filterScope. Если пересчёт порядка сам зовёт #touch, подписчик зовёт
  // filterScope снова — рекурсия до дна стека; RangeError гасится catch-ом в #touch,
  // outer-signal остаётся со прежними строками, и поле фильтра отвечало только на
  // первый символ (10–15 с «зависания» ввода, Alt+X не выходит).
  const store = new CatalogStore();
  store.beginProjectsLoad();
  store.applyProjects(1, [projectDto('p-1', 'проект один')]);
  store.beginScopeLoad(PERSONAL_SCOPE_KEY);
  store.applyScope(PERSONAL_SCOPE_KEY, 1, [
    chatDto('c-1', { name: 'личный чат', updatedAt: '2026-11-01T00:00:00.000Z' }),
    chatDto('c-2', { name: 'другой чат', updatedAt: '2026-11-02T00:00:00.000Z' }),
  ]);

  let notified = 0;
  store.subscribe(() => { notified += 1; });

  assert.deepEqual(store.filterScope(PERSONAL_SCOPE_KEY, 'чат'), ['c-2', 'c-1'], 'фильтр читает актуальный порядок');
  assert.deepEqual(store.searchChats('чат').chatIds, ['c-2', 'c-1'], 'поиск читает актуальный порядок');
  assert.equal(notified, 0, `чтение порядка объявило изменение (${notified}) — подписчик зовёт чтение снова`);

  // Настоящее изменение данных остаётся объявленным: без этого строки не обновятся.
  store.applyRenamed(PERSONAL_SCOPE_KEY, 'c-1', 'переименованный чат');
  assert.equal(notified, 1, 'изменение данных не объявлено подписчику');
  assert.deepEqual(store.filterScope(PERSONAL_SCOPE_KEY, 'переименованный'), ['c-1'], 'после изменения порядок не актуален');

  // Та же форма, что была в живом экране: подписчик, который на объявлении ЧИТАЕТ
  // порядок (TUI строит строки через filterScope). Одно объявление от чтения даёт
  // рекурсия читателя: она упиралась в дно стека, и outer-signal оставался с
  // прежними строками — поле фильтра отвечало только на первый символ.
  let reads = 0;
  store.subscribe(() => { reads += 1; store.filterScope(PERSONAL_SCOPE_KEY, 'чат'); });
  store.applyRenamed(PERSONAL_SCOPE_KEY, 'c-2', 'ещё один чат');
  assert.ok(reads <= 1, `подписчик-читатель вызван ${reads} раз(а) — одно чтение породило рекурсию`);
});

// ── archive/visibility/unknown: инвалидация и debounced-сверка ───────────────

test('Каталог: chat_archived и chat_visibility_changed делают scope stale и зовут одну сверку', async () => {
  const { live, hub, api, store } = makeLive();
  api.personalChats = [chatDto('c-1')];
  await live.start();
  const before = api.count('personal');

  hub.emit({ type: 'chat_archived', sessionId: 'c-1', archived: true });
  hub.emit({ type: 'chat_visibility_changed', sessionId: 'c-1', private: true });
  assert.equal(store.scopeState(PERSONAL_SCOPE_KEY)?.stale, true, 'архив/приватность не угадываются локально');
  assert.equal(api.count('personal'), before, 'сверка идёт после debounce, не на каждый кадр');

  // Пачка событий — одна сверка: ждём окно debounce и ещё тик.
  await waitMs(450);
  await tick();
  assert.equal(api.count('personal'), before + 1, 'debounced-сверка была ровно одна');
  assert.equal(store.scopeState(PERSONAL_SCOPE_KEY)?.stale, false, 'свежий снимок снимает stale');
});

test('Каталог: неизвестный кадр помечает загруженные scope stale; неположенные остаются неположенными', async () => {
  const { live, hub, api, store } = makeLive();
  api.projects = [projectDto('p-1', 'проект один')];
  api.personalChats = [chatDto('c-1')];
  await live.start();

  hub.emit({ type: 'unknown', originalType: 'future_catalog_event' });
  assert.equal(store.scopeState(PERSONAL_SCOPE_KEY)?.stale, true);
  assert.equal(store.scopeState(projectScopeKey('p-1'))?.stale, false, 'незагруженный scope не становится «устаревшим»');
  assert.equal(store.scopeState(projectScopeKey('p-1'))?.loaded, false);
});

// ── reconnect ────────────────────────────────────────────────────────────────

test('Каталог: reconnect — rejoin текущего, полная сверка personal+текущего, прочие stale', async () => {
  const { live, hub, api, store } = makeLive();
  api.projects = [projectDto('p-1', 'проект один'), projectDto('p-2', 'проект два')];
  api.chatsByProject.set('p-1', [chatDto('c-1', { projectId: 'p-1' })]);
  api.chatsByProject.set('p-2', [chatDto('c-2', { projectId: 'p-2' })]);
  api.personalChats = [chatDto('c-0')];

  await live.start();
  await live.setProject('p-1');
  await live.loadMissingScopes(); // p-2 тоже загружен
  assert.equal(store.scopeState(projectScopeKey('p-2'))?.loaded, true);

  const personalBefore = api.count('personal');
  hub.emitReconnecting();
  assert.equal(store.scopeState(PERSONAL_SCOPE_KEY)?.stale, true, 'обрыв связи уже делает данные под вопросом');
  hub.emitReconnected();
  await waitMs(20);
  await tick();

  assert.equal(hub.count('joinUser'), 2, 'rejoin личного — ровно один на новое соединение');
  assert.equal(hub.count('joinProject:p-1'), 2, 'rejoin выбранного проекта');
  assert.equal(hub.count('joinProject:p-2'), 0, 'невыбранный проект не подписан и не rejoin-ится: 69 watcher’ов нет');
  assert.ok(api.count('personal') > personalBefore, 'personal перечитан');
  assert.equal(store.scopeState(projectScopeKey('p-1'))?.stale, false);
  assert.equal(store.scopeState(PERSONAL_SCOPE_KEY)?.stale, false);
  assert.equal(store.scopeState(projectScopeKey('p-2'))?.stale, true, 'прочие scope — честно stale');
});

test('Каталог: отказ rejoin — управляемый, без unhandled rejection; всё загруженное stale', async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown): void => {
    unhandled.push(reason);
  };
  process.on('unhandledRejection', onUnhandled);
  try {
    const { live, hub, api, store } = makeLive();
    api.personalChats = [chatDto('c-1')];
    await live.start();

    hub.errors.set('joinUser:' + USER_ID, new Error('сервер не принял'));
    hub.emitReconnected();
    await waitMs(20);
    await tick();

    assert.deepEqual(unhandled, []);
    assert.equal(store.scopeState(PERSONAL_SCOPE_KEY)?.stale, true);
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});

// Дефект fb325809: после штатного закрытия соединения сервером (graceful shutdown,
// SIGTERM) `withAutomaticReconnect` не действует, и живой TUI оставался на старых
// данных. Здесь — вся цепочка целиком: настоящий SessionHubClient и настоящий
// CatalogLive; фейковые только соединение SignalR и REST.
test('Каталог: штатное закрытие сервером — каталог восстанавливается сам, без команды пользователя', async () => {
  class FakeConn {
    state = 'Disconnected';
    readonly invocations: string[][] = [];
    #closeHandlers: Array<(error?: Error) => void> = [];

    async start(): Promise<void> { this.state = 'Connected'; }
    async stop(): Promise<void> { this.state = 'Disconnected'; }
    invoke<T = void>(methodName: string, ...args: unknown[]): Promise<T> {
      this.invocations.push([methodName, ...args.map(String)]);
      return undefined as unknown as Promise<T>;
    }
    on(_methodName: string, _handler: (...args: unknown[]) => void): void {}
    off(_methodName: string, _handler?: (...args: unknown[]) => void): void {}
    onreconnecting(_handler: (error?: Error) => void): void {}
    onreconnected(_handler: (connectionId?: string) => void): void {}
    onclose(handler: (error?: Error) => void): void { this.#closeHandlers.push(handler); }
    emitClose(): void { for (const handler of [...this.#closeHandlers]) handler(); }
  }

  const conns: FakeConn[] = [];
  const hub = new SessionHubClient({
    serverUrl: SERVER_URL,
    getAccessToken: () => 'token-1',
    createConnection: () => { const conn = new FakeConn(); conns.push(conn); return conn; },
  });
  const api = new FakeCatalogApi();
  api.projects = [projectDto('p-1', 'проект один')];
  api.chatsByProject.set('p-1', [chatDto('c-1', { projectId: 'p-1' })]);
  api.personalChats = [chatDto('c-0')];
  const store = new CatalogStore();
  const live = new CatalogLive({
    api: {
      me: api.me.bind(api),
      projects: api.projectsList.bind(api),
      chats: api.chats.bind(api),
      projectSessions: api.projectSessions.bind(api),
    },
    hub,
    store,
    token: 'token-1',
    userId: USER_ID,
  });

  await live.start();
  await live.setProject('p-1');
  assert.equal(conns.length, 1);
  assert.equal(store.scopeState(projectScopeKey('p-1'))?.loaded, true);

  // SIGTERM бэкенду: сервер закрывает соединение штатно — повтор библиотеки на это не действует.
  conns[0]!.state = 'Disconnected';
  conns[0]!.emitClose();

  // Транспорт сам поднимает новое соединение (первая попытка мгновенная), каталог
  // получает «связь вернулась» и делает rejoin + полную сверку.
  await waitMs(30);
  assert.equal(conns.length, 2, 'новое соединение без команды пользователя');
  assert.deepEqual(conns[1]!.invocations.map((call) => call[0]), ['JoinUser', 'JoinProject'],
    'на новом соединении — rejoin членства (личное + выбранный проект)');
  assert.equal(api.count('projects'), 2, 'список проектов перечитан');
  assert.equal(api.count('personal'), 2, 'personal перечитан');
  assert.equal(api.count('project:p-1'), 2, 'выбранный scope перечитан');
  assert.equal(store.scopeState(PERSONAL_SCOPE_KEY)?.stale, false);
  assert.equal(store.scopeState(projectScopeKey('p-1'))?.stale, false);

  await live.dispose();
});

test('Каталог: отказ REST не даёт unhandled rejection и оставляет честное состояние', async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown): void => {
    unhandled.push(reason);
  };
  process.on('unhandledRejection', onUnhandled);
  try {
    const { live, api, store } = makeLive();
    api.errors.set('personal', new Error('нет связи'));
    await live.start();
    await tick();

    assert.deepEqual(unhandled, []);
    const state = store.scopeState(PERSONAL_SCOPE_KEY);
    assert.equal(state?.loaded, false, 'несостоявшаяся загрузка — «ещё нет», не «устарело»');
    assert.equal(state?.stale, false);
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});

// ── глобальный поиск: частичная честность и concurrency=4 ────────────────────

test('Каталог: глобальный поиск до догрузки — partial с честными счётчиками; после — complete', async () => {
  const { live, api, store } = makeLive();
  api.projects = Array.from({ length: 10 }, (_unused, index) => projectDto('p-' + index, 'проект ' + index));
  for (let index = 0; index < 10; index += 1) {
    api.chatsByProject.set('p-' + index, [chatDto('c-' + index, { projectId: 'p-' + index, name: 'общее имя ' + index })]);
  }
  await live.start();

  const partial = store.searchChats('общее');
  assert.equal(partial.complete, false, 'пока не все scope загружены, результат не выдаётся полным');
  assert.equal(partial.scopesLoaded, 1, 'загружен только личный');
  assert.equal(partial.scopesTotal, 11, 'личный закреплён + 10 проектов');
  assert.equal(partial.chatIds.length, 0);

  await live.loadMissingScopes();
  const full = store.searchChats('общее');
  assert.equal(full.complete, true);
  assert.equal(full.scopesLoaded, 11);
  assert.equal(full.chatIds.length, 10);

  // Поиск по имени проекта — тоже глобальный результат.
  assert.deepEqual(store.searchChats('проект 3').chatIds, ['c-3']);
});

test('Каталог: догрузка scope идёт не больше четырёх одновременных запросов', async () => {
  const { live, api } = makeLive();
  api.projects = Array.from({ length: 9 }, (_unused, index) => projectDto('p-' + index, 'проект ' + index));
  const gates: Deferred[] = [];
  for (let index = 0; index < 9; index += 1) {
    const gate = new Deferred();
    gates.push(gate);
    api.gates.set('project:p-' + index, gate.promise);
  }
  // Проекты и personal должны быть известны store: догрузка идёт по его scopeKeys.
  await live.start();

  const loading = live.loadMissingScopes();
  await tick();
  assert.equal(api.active, GLOBAL_LOAD_CONCURRENCY, 'стартует ровно четыре параллельных запроса');
  for (let step = 0; step < 3; step += 1) {
    for (const gate of gates.slice(step * 3, step * 3 + 3)) {
      gate.resolve();
    }
    await tick();
    assert.ok(api.maxActive <= GLOBAL_LOAD_CONCURRENCY, 'превышена параллельность: ' + api.maxActive);
  }
  await loading;
  assert.ok(api.maxActive <= GLOBAL_LOAD_CONCURRENCY);
  assert.equal(api.count('project:'), 9, 'все пропущенные scope догружены');
});

// ── счётчики и «Личное» закреплено ───────────────────────────────────────────

test('Каталог: счётчик проекта — до загрузки из sessionCount, после — из списка', async () => {
  const { live, api, store } = makeLive();
  api.projects = [projectDto('p-1', 'проект один', 7)];
  api.chatsByProject.set('p-1', [chatDto('c-1', { projectId: 'p-1' }), chatDto('c-2', { projectId: 'p-1' })]);
  await live.start();
  assert.equal(store.projectChatCount('p-1'), 7, 'до загрузки чатов — sessionCount из снимка проектов');

  await live.setProject('p-1');
  assert.equal(store.projectChatCount('p-1'), 2, 'после загрузки — производный длина списка');
});

// Дефект adb58346: «Личное 0» при непустом личном. Пустой projectId — «Личное»:
// его чаты лежат под personal-scope, а не под `project:` — счётчик обязан вести себя
// по своему scope, как и любой проект: до загрузки 0 (личного sessionCount нет),
// после — длина загруженного списка.
test('Каталог: счётчик «Личного» — по personal-scope, а не по project: (дефект adb58346)', async () => {
  const { live, api, store } = makeLive();
  api.personalChats = [chatDto('c-1'), chatDto('c-2'), chatDto('c-3')];
  api.projects = [projectDto('p-1', 'проект один', 4)];
  await live.start();
  assert.equal(store.projectChatCount(''), 3, 'после загрузки личного — длина personal-списка, не 0');
  assert.equal(store.projectChatCount('p-1'), 4, 'счётчик проекта не изменился');
});

test('Каталог: «Личное» закреплено — personal существует в пустом каталоге и идёт первым', () => {
  const store = new CatalogStore();
  assert.deepEqual(store.scopeKeys(), [PERSONAL_SCOPE_KEY]);
  store.applyProjects(store.beginProjectsLoad(), [projectDto('p-1', 'проект')]);
  assert.deepEqual(store.scopeKeys(), [PERSONAL_SCOPE_KEY, 'project:p-1']);
});

// ── «Недавние» ───────────────────────────────────────────────────────────────

function tempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function storeIn(dir: string): ConfigStore {
  return new ConfigStore(profilePaths({ XDG_CONFIG_HOME: dir }, 'linux', dir));
}

function recentRecord(chatId: string, openedAt: string, projectId: string | null = null): RecentOpenRecord {
  return { serverUrl: SERVER_URL, userId: USER_ID, chatId, projectId, openedAt };
}

const HERE = path.dirname(fileURLToPath(import.meta.url));
const RECENT_WORKER = path.join(HERE, 'helpers', 'recent-record-worker.ts');

// Асинхронный запуск рабочего процесса: spawn, не spawnSync — spawnSync блокирует
// родителя до выхода ребёнка, и межпроцессной гонки не выходит вовсе (тот же приём,
// что в config.test.ts:39-58).
function runWorker(worker: string, env: Record<string, string>): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [worker], { env: {
      ...process.env,
      ...(env.XDG_CONFIG_HOME ? { LOCALAPPDATA: env.XDG_CONFIG_HOME } : {}),
      ...env,
    } });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => { stdout += chunk; });
    child.stderr.on('data', (chunk: string) => { stderr += chunk; });
    const timer = setTimeout(() => { child.kill('SIGKILL'); }, 20_000);
    child.on('close', (code) => { clearTimeout(timer); resolve({ status: code, stdout, stderr }); });
  });
}

// Ждать, пока чужой процесс оставил маркер (или занял lock-каталог): сам факт файла.
async function waitFile(target: string, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(target)) return true;
    await new Promise((r) => setTimeout(r, 10));
  }
  return false;
}

test('Недавние: ровно 6 последних открытий, повторный вход поднимает строку, порядок по openedAt', () => {
  const dir = tempDir('aih-recent-');
  const config = storeIn(dir);
  const recent = new RecentStore(config, { serverUrl: SERVER_URL, userId: USER_ID });

  for (let index = 1; index <= 7; index += 1) {
    recent.record('c-' + index, null, '2026-11-0' + index + 'T10:00:00.000Z');
  }
  // Повторное открытие c-2 — не вторая строка, а переезд наверх.
  recent.record('c-2', null, '2026-11-30T10:00:00.000Z');

  const list = recent.forProfile();
  assert.equal(list.length, RECENT_LIMIT);
  assert.equal(list[0]?.chatId, 'c-2');
  assert.deepEqual(list.map((r) => r.chatId), ['c-2', 'c-7', 'c-6', 'c-5', 'c-4', 'c-3']);

  const onDisk = JSON.parse(fs.readFileSync(config.uiPrefsFile, 'utf8')) as { version: number; recent: RecentOpenRecord[] };
  assert.equal(onDisk.version, UI_PREFS_VERSION, 'версия формата в файле — та, что читает reader');
  assert.deepEqual(onDisk.recent[0], recentRecord('c-2', '2026-11-30T10:00:00.000Z'));
});

test('Недавние: порядок по открытию, а не по активности чата; чужой профиль не подмешивается', () => {
  const dir = tempDir('aih-recent-scope-');
  const config = storeIn(dir);
  const mine = new RecentStore(config, { serverUrl: SERVER_URL, userId: USER_ID });
  const other = new RecentStore(config, { serverUrl: 'http://other.test', userId: 'u-2' });

  mine.record('c-old', null, '2026-11-01T10:00:00.000Z');
  mine.record('c-new', null, '2026-11-02T10:00:00.000Z');
  other.record('c-other', null, '2026-11-20T10:00:00.000Z');

  const list = mine.forProfile();
  assert.deepEqual(list.map((r) => r.chatId), ['c-new', 'c-old'], 'чужие записи не подмешиваются, свой порядок — по открытию');

  // «Недавние» не сортируются по активности: в каталоге c-old свежее всех — порядок не изменился.
  const store = new CatalogStore();
  store.applyScope(PERSONAL_SCOPE_KEY, store.beginScopeLoad(PERSONAL_SCOPE_KEY), [
    chatDto('c-old', { updatedAt: '2026-11-29T00:00:00.000Z' }),
    chatDto('c-new', { updatedAt: '2026-11-02T00:00:00.000Z' }),
  ]);
  assert.deepEqual(
    store.recentView(mine.forProfile(), SERVER_URL, USER_ID).map((r) => r.chatId),
    ['c-new', 'c-old'],
    'updated_at чата не переставляет «Недавние»',
  );
});

test('Недавние: межпроцессная гонка — второй писатель не затирает первого (read-merge-write под одним lock)', async () => {
  // Маска вердикта ревью (CLI-TUI-8): B.read → A.read → A.write → B.write, где merge B
  // построен на устаревшем чтении. Ребёнок B читает UI-prefs, по снятию lock чтения
  // сигналит «read» и ждёт записи родителя ровно AIH_WAIT мс — своё окно read→write
  // (recent-record-worker.ts). Родитель A пишет ровно в это окно.
  //
  // При раздельных lock (мутация: loadUiPrefs+saveUiPrefs в record) окно открыто наружу:
  // A проходит мгновенно, а merge B построен на пустом чтении — и затирает c-a:
  // тест красный (проверено мутацией). С whole-владением (updateUiPrefs) B пишет
  // раньше, чем освобождает lock: A читает уже c-b и merge даёт обе записи.
  const dir = tempDir('aih-recent-interproc-');
  const config = storeIn(dir);
  const mine = new RecentStore(config, { serverUrl: SERVER_URL, userId: USER_ID });

  const profileDir = path.join(dir, 'aih');
  const readMarker = path.join(profileDir, 'recent-read.marker');
  const parentMarker = path.join(profileDir, 'parent-wrote.marker');

  const child = runWorker(RECENT_WORKER, {
    XDG_CONFIG_HOME: dir,
    AIH_CHAT: 'c-b',
    AIH_OPENED_AT: '2026-11-11T10:00:00.000Z',
    AIH_WAIT: '2000',
  });
  assert.ok(await waitFile(readMarker, 20_000), 'ребёнок не прошёл своё чтение UI-prefs');

  // Запись родителя — в окно, открытое сигналом ребёнка. На правильном коде она
  // сериализуется за whole-записью ребёнка; при раздельных lock проходит в окно.
  mine.record('c-a', 'p-1', '2026-11-10T10:00:00.000Z');
  fs.writeFileSync(parentMarker, 'written');

  const result = await child;
  assert.equal(result.status, 0, result.stderr);

  // Инвариант: ни один из двух писателей одного профиля не потерял свою запись.
  const list = mine.forProfile();
  assert.deepEqual(list.map((r) => r.chatId), ['c-b', 'c-a'], 'поздняя запись не потеряла раннюю');
  assert.deepEqual(list[1], recentRecord('c-a', '2026-11-10T10:00:00.000Z', 'p-1'));

  // После гонки чужого следа не остаётся: lock и маркеры не должны доживать до следующего теста.
  const leftovers = fs.readdirSync(profileDir).filter((name) => name.endsWith('.tmp') || name.endsWith('.lock') || name.endsWith('.marker'));
  assert.deepEqual(leftovers, []);
});

test('Недавние: unavailable id отфильтрованы — в списке только живой', () => {
  const dir = tempDir('aih-recent-unavailable-');
  const config = storeIn(dir);
  const mine = new RecentStore(config, { serverUrl: SERVER_URL, userId: USER_ID });

  mine.record('c-a', 'p-1', '2026-11-10T10:00:00.000Z');
  mine.record('c-b', null, '2026-11-11T10:00:00.000Z');
  const list = mine.forProfile();
  assert.deepEqual(list.map((r) => r.chatId), ['c-b', 'c-a'], 'последовательные записи одного профиля не затирают друг друга');

  // unavailable id: c-a нет в каталоге (удалён), c-b есть — в списке только живой.
  const store = new CatalogStore();
  store.applyScope(PERSONAL_SCOPE_KEY, store.beginScopeLoad(PERSONAL_SCOPE_KEY), [chatDto('c-b')]);
  assert.deepEqual(store.recentView(list, SERVER_URL, USER_ID).map((r) => r.chatId), ['c-b']);
});

test('Недавние: файл с незнакомой версией формата — управляемая ошибка, не пустой профиль', () => {
  const dir = tempDir('aih-recent-version-');
  const config = storeIn(dir);
  fs.mkdirSync(path.dirname(config.uiPrefsFile), { recursive: true, mode: 0o700 });
  fs.writeFileSync(config.uiPrefsFile, JSON.stringify({ version: UI_PREFS_VERSION + 1, recent: [] }));
  assert.throws(() => config.loadUiPrefs(), /незнакомая версия/);
});

test('Недавние: запись открытия не затирает ui.mode профиля', () => {
  // Настройка режима — не «недавняя»: merge в RecentStore.record обязан перенести её
  // в новый файл. Без строки переноса (store.ts) record пишет prefs без mode и
  // настройка пропадает — тест красный (проверено мутацией).
  const dir = tempDir('aih-recent-mode-');
  const config = storeIn(dir);
  const mine = new RecentStore(config, { serverUrl: SERVER_URL, userId: USER_ID });

  config.saveUiPrefs({ version: UI_PREFS_VERSION, mode: 'tui', recent: [] });
  mine.record('c-a', 'p-1', '2026-11-10T10:00:00.000Z');
  // Второй вход — тот же merge, режим всё ещё на месте.
  mine.record('c-b', null, '2026-11-11T10:00:00.000Z');

  const loaded = config.loadUiPrefs();
  assert.ok(loaded !== null);
  assert.equal(loaded.mode, 'tui', 'запись «Недавних» не затёрла настройку режима');
  assert.deepEqual(loaded.recent.map((r) => r.chatId), ['c-b', 'c-a']);

  const onDisk = JSON.parse(fs.readFileSync(config.uiPrefsFile, 'utf8')) as { mode?: string };
  assert.equal(onDisk.mode, 'tui', 'режима нет в файле на диске');
});

// ── TUI-старт: защищённый подъём каталога (доработка CLI-TUI-10) ────────────────
// Инвариант: в TUI каталог поднят всегда; отказ хаба — строка ленты (startupNotice),
// не падение экрана. Проверяется на настоящем CatalogLive с фейками сети: снятый или
// пропущенный start() в tui/startup.ts краснит оба теста (проверено мутацией
// «await catalog.start() → void 0»: без вызова список не загружен и замечания нет).

test('TUI-старт: каталог поднят — список загружен, замечания нет', async () => {
  const { live, store, api } = makeLive();
  api.projects = [projectDto('p-1', 'проект один')];
  api.personalChats = [chatDto('c-1', { name: 'личный чат' })];

  const notice = await startCatalogSafely(live);

  assert.equal(notice, undefined, 'успешный подъём дал замечание');
  assert.ok(store.project('p-1'), 'список проектов не загружен');
  assert.equal(store.scopeState(PERSONAL_SCOPE_KEY)?.loaded, true, 'личное пространство не загружено');
});

test('TUI-старт: отказ хаба — непустое замечание с причиной; вызов не падает', async () => {
  const { live, hub } = makeLive();
  hub.errors.set('connect', new Error('хаб недоступен'));

  // Экран живёт именно потому, что старт не reject'ит: здесь это и проверяется —
  // вызов завершается и несёт причину (строку в ленту даёт runTui, screen.test —
  // что лента с замечанием живёт).
  const notice = await startCatalogSafely(live);

  assert.ok(typeof notice === 'string' && notice.length > 0, 'отказ не дал замечания');
  assert.ok(notice.includes('Каталог не поднят'), 'замечание не говорит, что сломалось');
  assert.ok(notice.includes('хаб недоступен'), 'в замечании нет причины отказа');
});
