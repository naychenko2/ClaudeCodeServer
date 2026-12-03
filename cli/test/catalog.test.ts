// Живой каталог: handshake без JoinSession, буфер между join и снимком, epoch-гард
// поздних REST, reconnect-сверка, непрыгающий порядок чатов по активности.
// Сеть и сервер заменены фейками той же поверхности, что использует CatalogLive;
// настоящий TTY здесь не нужен нигде.

import test from 'node:test';
import assert from 'node:assert/strict';

import type { MeResponse, ProjectDto, SessionDto } from '../src/api/types.ts';
import { CatalogLive, GLOBAL_LOAD_CONCURRENCY } from '../src/catalog/live.ts';
import {
  CatalogStore,
  PERSONAL_SCOPE_KEY,
  projectScopeKey,
} from '../src/catalog/store.ts';
import { SessionHubClient } from '../src/hub/client.ts';
import type { LiveMessage } from '../src/protocol/serverMessages.ts';
import { startCatalogSafely } from '../src/tui/startup.ts';
import { makeJvHarness } from './helpers/jsvision-harness.ts';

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

test('Каталог: гонка смены области — поздний Join отменённого выбора не перетирает подписку', async () => {
  // Проба ревьюера финала ffce1917, та же, что воспроизводилась на экране с живым
  // транспортом: первый выбор («пункт /projects») держит JoinProject на транспорте,
  // второй выбор («явная /use») идёт, не дожидаясь первого; подтверждение первого
  // приходит позднее. Измеряется учёт подписки: после последнего выбора контекст и
  // фактическая подписка совпадают, лишние leave одного проекта схлопнуты.
  const { live, hub, api, store } = makeLive();
  api.projects = [projectDto('p-1', 'проект один'), projectDto('p-2', 'проект два')];
  api.chatsByProject.set('p-1', [chatDto('c-1', { projectId: 'p-1' })]);
  api.chatsByProject.set('p-2', [chatDto('c-2', { projectId: 'p-2' })]);
  await live.start();

  // Первый выбор: join p-2 держится гейтом транспорта. Гейт по имени вызова снимается
  // сразу после старта вызова — следующий join той же группы (если бы он случился)
  // уже не держится: в полёте остаётся ровно этот.
  const gate = new Deferred();
  hub.gates.set('joinProject:p-2', gate.promise);
  const first = live.setProject('p-2');
  await tick();
  hub.gates.delete('joinProject:p-2');

  // Второй выбор — другим путём, без ожидания первого.
  await live.setProject('p-1');
  // Отпускание первого: его подтверждение — позднее.
  gate.resolve();
  await first;
  // Выход в «Личное».
  await live.setProject(null);

  // Порядок и состав журнала членства — точные: отмена отменённого выбора — одна
  // (её собственное подтверждение), без второго leave и без возобновления подписки;
  // подписанного p-1 никто не бросил незакрытым.
  assert.deepEqual(
    hub.calls.filter((call) => call.startsWith('joinProject') || call.startsWith('leaveProject')),
    ['joinProject:p-2', 'joinProject:p-1', 'leaveProject:p-2', 'leaveProject:p-1'],
    'учёт подписки не совпал с последним выбором',
  );
  // Подписка p-1 жила ровно между своим join и своим leave: подтверждение p-2 его не трогало.
  assert.ok(hub.calls.indexOf('joinProject:p-1') < hub.calls.indexOf('leaveProject:p-1'));
  // Область следует за выбором, а не за поздним подтверждением: снимок p-2 после
  // второго выбора не перечитывался, личные чаты — загружены (выход в «Личное»).
  assert.equal(api.count('project:p-2'), 0, 'отменённый выбор перечитал свой scope');
  assert.ok(api.calls.includes('personal'), 'выход в «Личное» не загрузил personal');
  assert.deepEqual(store.chatsOf(projectScopeKey('p-1')), ['c-1']);
});

test('Каталог: задержанный Leave прежнего выбора не съедает повторный выбор того же проекта', async () => {
  // Проба вердикта «вернуть»: подписан p-1 → выбор p-2 (его Leave p-1 висит на
  // транспорте) → явная /use p-1 до подтверждения Leave → отпускание Leave. Прежде
  // новый выбор записывался ПОСЛЕ ожидания Leave, и /use p-1 пропускался как «уже
  // применённый»: контекст оставался p-1, а подписка уезжала на отменённый p-2.
  const { live, hub, api, store } = makeLive();
  api.projects = [projectDto('p-1', 'проект один'), projectDto('p-2', 'проект два')];
  api.chatsByProject.set('p-1', [chatDto('c-1', { projectId: 'p-1' })]);
  api.chatsByProject.set('p-2', [chatDto('c-2', { projectId: 'p-2' })]);
  await live.start();
  await live.setProject('p-1'); // подписан p-1

  const gate = new Deferred();
  hub.gates.set('leaveProject:p-1', gate.promise);
  const leaving = live.setProject('p-2'); // выбор p-2: Leave p-1 в полёте
  await tick();
  hub.gates.delete('leaveProject:p-1');

  // Ожидающий Leave p-1: повторный Join той же группы ждёт его завершения, поэтому
  // вызов не дожидается здесь — иначе тест держал бы собственный транспорт.
  const rejoining = live.setProject('p-1');
  await tick();
  gate.resolve();
  await leaving;
  await rejoining;
  await tick();

  // Уход в «Личное» — проверка фактической подписки: отпускается именно p-1 (leave
  // p-2 не было вовсе), то есть учёт совпал с последним выбором, а не с отменённым.
  await live.setProject(null);

  assert.deepEqual(
    hub.calls.filter((call) => call.startsWith('joinProject') || call.startsWith('leaveProject')),
    ['joinProject:p-1', 'leaveProject:p-1', 'joinProject:p-1', 'leaveProject:p-1'],
    'поздний Leave отменил повторный выбор или подписка уехала на отменённый p-2',
  );
  assert.deepEqual(store.chatsOf(projectScopeKey('p-1')), ['c-1']);
});

test('Каталог: повторный выбор после отказа Join входит заново, подтверждённый — не дублируется', async () => {
  // Прежний ранний выход сравнивал только запрошенный проект: после отказа Join тот
  // же проект считался «уже применённым», и второго Join не было никогда. «Применён»
  // только подтверждённый вход (или тот, чей join ещё в полёте).
  const { live, hub, api } = makeLive();
  api.projects = [projectDto('p-1', 'проект один')];
  api.chatsByProject.set('p-1', [chatDto('c-1', { projectId: 'p-1' })]);
  await live.start();

  hub.errors.set('joinProject:p-1', new Error('транспорт отказал'));
  await assert.rejects(live.setProject('p-1'), /транспорт отказал/);
  assert.equal(hub.count('joinProject:p-1'), 1, 'первый вход не дошёл до транспорта');

  hub.errors.delete('joinProject:p-1');
  await live.setProject('p-1'); // повтор того же выбора после отказа
  assert.equal(hub.count('joinProject:p-1'), 2, 'отказанный вход не повторился: выбор пропущен как «уже применённый»');

  await live.setProject('p-1'); // уже подтверждённый проект
  assert.equal(hub.count('joinProject:p-1'), 2, 'подтверждённый вход продублирован повторным выбором');

  // Подписка подтверждена: уход опускает ровно p-1.
  await live.setProject(null);
  assert.equal(
    hub.calls.filter((call) => call.startsWith('leaveProject')).at(-1),
    'leaveProject:p-1',
    'подтверждённой подписки p-1 не было — учёт подписки разошёлся с выбором',
  );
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

test('Каталог: порядок чатов — updatedAt по убыванию, null в конце; при равных — по имени, затем id', () => {
  // Порядок по активности — единственный порядок чатов навигатора (CLI-W2-3:
  // «Недавних» больше нет). compareRows держит его на снимке; tie-break'ы
  // детерминированы: равные даты — имя, равные имена — id; null — за всеми датами.
  const store = new CatalogStore();
  store.beginScopeLoad(PERSONAL_SCOPE_KEY);
  store.applyScope(PERSONAL_SCOPE_KEY, 1, [
    { id: 'c-mid', name: 'середина', projectId: null, status: 'active', updatedAt: '2026-11-02T00:00:00.000Z' },
    { id: 'c-null-b', name: 'без даты', projectId: null, status: 'active', updatedAt: null as unknown as string },
    { id: 'c-null-a', name: 'без даты', projectId: null, status: 'active', updatedAt: null as unknown as string },
    { id: 'b-top', name: 'Бета', projectId: null, status: 'active', updatedAt: '2026-11-05T00:00:00.000Z' },
    { id: 'a-top', name: 'Альфа', projectId: null, status: 'active', updatedAt: '2026-11-05T00:00:00.000Z' },
  ]);
  assert.deepEqual(
    store.chatsOf(PERSONAL_SCOPE_KEY),
    ['a-top', 'b-top', 'c-mid', 'c-null-a', 'c-null-b'],
    'свежие сверху, null — в конце; равные даты — по имени, равные имена — по id',
  );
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

// ── CLI-W3, доработка двойника: согласование выбора и подписки на экране ──────
// Пробы ревьюера четвёртого финала (fee7b0df, HEAD a74ef9037) на настоящем экране:
// живой CatalogLive за швом загрузчика, фактическое членство хаба и журнал вызовов.

/** Хаб с фактическим членством: join/leave меняют набор групп, как настоящий сервер. */
class MembershipHub extends FakeCatalogHub {
  readonly members = new Set<string>();

  override async joinProject(id: string): Promise<void> {
    await super.joinProject(id);
    this.members.add(id);
  }

  override async leaveProject(id: string): Promise<void> {
    await super.leaveProject(id);
    this.members.delete(id);
  }

  projectCalls(): string[] {
    return this.calls.filter((call) => /^(join|leave)Project:/.test(call));
  }
}

type ReviewFixture = {
  h: ReturnType<typeof makeJvHarness>;
  hub: MembershipHub;
  api: FakeCatalogApi;
  submit: (line: string) => void;
  chooseP2: () => Promise<void>;
};

/** Экран поверх живого каталога: ввод через композер, как это делает человек. */
async function reviewScreen(run: (fixture: ReviewFixture) => Promise<void>): Promise<void> {
  const hub = new MembershipHub();
  const { live, api } = makeLive({ hub });
  await live.start();
  const h = makeJvHarness({ width: 120, height: 40, realLoader: live });
  const submit = (line: string): void => {
    h.app.focusComposer();
    h.typeText(line);
    h.key('enter');
  };
  const chooseP2 = async (): Promise<void> => {
    submit('/projects');
    await tick();
    const p2 = h.locate('Мастерская · 1 чат(ов)');
    assert.ok(p2, 'диалог не показал второй проект');
    h.doubleClick(p2.x, p2.y);
    await tick();
    assert.equal(h.context.current.projectId, 'p2');
  };
  try {
    await run({ h, hub, api, submit, chooseP2 });
  } finally {
    h.app.stop();
    await live.dispose();
  }
}

test('CLI-W3 (двойник) c1: задержанный Leave не допускает повторный Join той же группы', async () => {
  // Подписан p1 → выбор p2 (Leave p1 висит на транспорте) → явная /use p1 до снятия
  // Leave. Прежде Join p1 уходил раньше ожидающего Leave и терялся при отпускании
  // транспорта: журнал join,leave,join, а групп после отпускания нет.
  await reviewScreen(async ({ h, hub, submit, chooseP2 }) => {
    submit('/use p1');
    await tick();
    assert.deepEqual([...hub.members], ['p1']);
    const gate = new Deferred();
    hub.gates.set('leaveProject:p1', gate.promise);
    try {
      await chooseP2();
      submit('/use p1');
      await tick();
      assert.equal(h.context.current.projectId, 'p1');
      const before = hub.projectCalls();
      gate.resolve();
      await tick();
      assert.deepEqual({ before, after: hub.projectCalls(), members: [...hub.members] }, {
        before: ['joinProject:p1', 'leaveProject:p1'],
        after: ['joinProject:p1', 'leaveProject:p1', 'joinProject:p1'],
        members: ['p1'],
      });
    } finally {
      gate.resolve();
      await tick();
    }
  });
});

test('CLI-W3 (двойник) c2: отказ старшего поколения не снимает защиту ожидающего Join', async () => {
  // p1 → p2 → p1: первая попытка p1 висит, отменённый выбор p2 проходит, повторный p1
  // ждёт свой ответ. Отказ старшей попытки не должен снимать #pendingProjectId младшей:
  // иначе следующий /use p1 слал третий Join. Ровно два Join.
  await reviewScreen(async ({ h, hub, submit }) => {
    const old = new Deferred();
    const current = new Deferred();
    hub.gates.set('joinProject:p1', old.promise);
    try {
      submit('/use p1');
      await tick();
      submit('/use p2');
      await tick();
      hub.gates.set('joinProject:p1', current.promise);
      submit('/use p1');
      await tick();
      assert.equal(h.context.current.projectId, 'p1');
      assert.equal(hub.count('joinProject:p1'), 2);
      old.reject(new Error('Первая попытка отклонена'));
      await tick();
      submit('/use p1');
      await tick();
      assert.equal(
        hub.count('joinProject:p1'),
        2,
        `текущий Join ещё ждёт ответ; журнал: ${JSON.stringify(hub.projectCalls())}`,
      );
    } finally {
      old.resolve();
      current.resolve();
      await tick();
    }
  });
});

for (const result of ['успех', 'отказ'] as const) {
  test(`CLI-W3 (двойник) c3: /open со сменой проекта — один Join (${result})`, async () => {
    // applyProjectChoice уже уведомил экран (onProjectChosen → loadScope), а runCommand
    // звал загрузчик ещё раз: при раннем отказе первого Join на одно действие уходил
    // второй Join без действия пользователя.
    await reviewScreen(async ({ h, hub, submit }) => {
      submit('/use p1');
      await tick();
      const chat = new Deferred();
      const open = h.live.open.bind(h.live);
      h.live.open = async (session) => {
        await chat.promise;
        return open(session);
      };
      if (result === 'отказ') hub.errors.set('joinProject:p2', new Error('Подписка временно недоступна'));
      try {
        submit('/open c20');
        await tick();
        assert.equal(h.context.current.projectId, 'p2');
        assert.deepEqual(hub.projectCalls(), ['joinProject:p1', 'leaveProject:p1', 'joinProject:p2']);
        if (result === 'отказ') assert.ok(h.locate('Подписка временно недоступна'));
        chat.resolve();
        await tick();
        assert.equal(h.context.current.chat?.id, 'c20');
        assert.deepEqual(hub.projectCalls(), ['joinProject:p1', 'leaveProject:p1', 'joinProject:p2']);
      } finally {
        chat.resolve();
        await tick();
      }
    });
  });
}
