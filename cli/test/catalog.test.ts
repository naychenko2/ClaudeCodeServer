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
import { HubRejected, SessionHubClient } from '../src/hub/client.ts';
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

/** Только проектные вызовы членства: connect/JoinUser/stop в журнале не мешают. */
function projectCalls(hub: FakeCatalogHub): string[] {
  return hub.calls.filter((call) => /^(join|leave)Project:/.test(call));
}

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
  /** Одноразовая ошибка: снимается первым обращением (проверка восстановления). */
  readonly onceErrors = new Map<string, Error>();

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
    const once = this.onceErrors.get(key);
    if (once !== undefined) {
      this.onceErrors.delete(key);
      return Promise.reject(once);
    }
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
  await live.start();

  await live.setProject('p-1');
  assert.deepEqual(projectCalls(hub), ['joinProject:p-1']);
  assert.deepEqual(store.chatsOf(projectScopeKey('p-1')), ['c-1']);

  await live.setProject('p-2');
  assert.deepEqual(projectCalls(hub), ['joinProject:p-1', 'leaveProject:p-1', 'joinProject:p-2']);
  assert.deepEqual(store.chatsOf(projectScopeKey('p-2')), ['c-2']);

  // Тот же проект повторно: ни второго join, ни перечитывания.
  const repeat = await live.setProject('p-2');
  assert.equal(repeat.outcome, 'unchanged');
  assert.equal(hub.count('joinProject:p-2'), 1);
  assert.equal(api.count('project:p-2'), 1);
});

test('Каталог: гонка смены области — позднее подтверждение вытесненной цели доводит подписку до последней', async () => {
  // Первый выбор держит JoinProject на транспорте; второй выбор идёт, не дожидаясь
  // первого (но вторая отправка ждёт ответа первой: одна операция в полёте). Позднее
  // подтверждение вытесненной цели МЕНЯЕТ факт — и очередь честно отпускает её группу,
  // а затем входит в последнюю цель. Желаемому проекту поздний кадр не приписывается.
  const { live, hub, api, store } = makeLive();
  api.projects = [projectDto('p-1', 'проект один'), projectDto('p-2', 'проект два')];
  api.chatsByProject.set('p-1', [chatDto('c-1', { projectId: 'p-1' })]);
  api.chatsByProject.set('p-2', [chatDto('c-2', { projectId: 'p-2' })]);
  await live.start();

  const gate = new Deferred();
  hub.gates.set('joinProject:p-2', gate.promise);
  const first = live.setProject('p-2');
  await tick();
  hub.gates.delete('joinProject:p-2');

  // Второй выбор — другим путём, без ожидания первого: ждать его ошибочно (первый
  // вызов не отменяется сменой цели, и гейт отпустит только тест).
  const second = live.setProject('p-1');
  gate.resolve();
  const [firstResult, secondResult] = await Promise.all([first, second]);

  assert.equal(firstResult.outcome, 'superseded', 'вытесненная цель получила не свой исход');
  assert.equal(secondResult.outcome, 'applied');
  assert.deepEqual(
    projectCalls(hub),
    ['joinProject:p-2', 'leaveProject:p-2', 'joinProject:p-1'],
    'подтверждённая группа вытесненной цели не отпущена или ушёл лишний переход',
  );
  // Вытесненный выбор свой scope не перечитывал; последняя цель — загружена.
  assert.equal(api.count('project:p-2'), 0, 'отменённый выбор перечитал свой scope');
  assert.deepEqual(store.chatsOf(projectScopeKey('p-1')), ['c-1']);

  await live.setProject(null);
  assert.equal(projectCalls(hub).at(-1), 'leaveProject:p-1', 'выход в «Личное» не опустил последнюю группу');
});

test('Каталог: задержанный Leave прежнего выбора не съедает повторный выбор того же проекта', async () => {
  // Подписан p-1 → выбор p-2 (его Leave p-1 висит на транспорте) → возврат /use p-1
  // до подтверждения Leave. Факт до подтверждения — ещё joined(p-1), но публиковать
  // его нельзя: отправленный Leave уже в полёте. После подтверждения — повторный Join
  // той же группы (матрица: J1, L1, J1; ни J2, ни второго L1).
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

  // Возврат к p-1: вытесняет p-2, но свою отправку ждёт ответа Leave.
  const rejoining = live.setProject('p-1');
  gate.resolve();
  const [leftResult, returnResult] = await Promise.all([leaving, rejoining]);
  assert.equal(leftResult.outcome, 'superseded');
  assert.equal(returnResult.outcome, 'applied');

  assert.deepEqual(
    projectCalls(hub),
    ['joinProject:p-1', 'leaveProject:p-1', 'joinProject:p-1'],
    'поздний Leave отменил повторный выбор или ушёл вход в отменённый p-2',
  );
  assert.deepEqual(store.chatsOf(projectScopeKey('p-1')), ['c-1']);

  await live.setProject(null);
  assert.equal(projectCalls(hub).at(-1), 'leaveProject:p-1');
});

test('Каталог: повторный выбор после отказа Join входит заново, подтверждённый — не дублируется', async () => {
  // «Применён» только подтверждённый вход: достоверный отказ (HubRejected) оставляет
  // факт прежним, и повторное явное действие входит заново. Подтверждённый вход
  // повторный выбор не дублирует.
  const { live, hub, api } = makeLive();
  api.projects = [projectDto('p-1', 'проект один')];
  api.chatsByProject.set('p-1', [chatDto('c-1', { projectId: 'p-1' })]);
  await live.start();

  hub.errors.set('joinProject:p-1', new HubRejected('доступ к проекту отклонён'));
  const refused = await live.setProject('p-1');
  assert.ok(refused.outcome === 'refused', 'достоверный отказ не отличён от прочих исходов');
  assert.equal(refused.area, null, 'после отказа без снятой группы факт остался пустым');
  assert.equal(hub.count('joinProject:p-1'), 1, 'первый вход не дошёл до транспорта');

  hub.errors.delete('joinProject:p-1');
  const retried = await live.setProject('p-1'); // повтор того же выбора после отказа
  assert.equal(retried.outcome, 'applied');
  assert.equal(hub.count('joinProject:p-1'), 2, 'отказанный вход не повторился: выбор пропущен как «уже применённый»');

  assert.equal((await live.setProject('p-1')).outcome, 'unchanged'); // уже подтверждённый
  assert.equal(hub.count('joinProject:p-1'), 2, 'подтверждённый вход продублирован повторным выбором');

  // Подписка подтверждена: уход опускает ровно p-1.
  await live.setProject(null);
  assert.equal(
    projectCalls(hub).at(-1),
    'leaveProject:p-1',
    'подтверждённой подписки p-1 не было — учёт подписки разошёлся с выбором',
  );
});

test('Каталог: достоверный отказ Leave — прежняя область, вход в новую не уходит', async () => {
  const { live, hub, api } = makeLive();
  api.projects = [projectDto('p-1', 'проект один'), projectDto('p-2', 'проект два')];
  api.chatsByProject.set('p-1', [chatDto('c-1', { projectId: 'p-1' })]);
  await live.start();
  await live.setProject('p-1');

  hub.errors.set('leaveProject:p-1', new HubRejected('выход отклонён'));
  const refused = await live.setProject('p-2');
  assert.ok(refused.outcome === 'refused', 'отказ Leave не отличён от прочих исходов');
  assert.equal(refused.area, 'p-1', 'факт прежней группы потерян');
  assert.equal(hub.count('joinProject:p-2'), 0, 'после отказа Leave ушёл вход в новый проект');
  assert.deepEqual(projectCalls(hub), ['joinProject:p-1', 'leaveProject:p-1']);
});

test('Каталог: неопределённый исход — канал опускается, новая эпоха с JoinUser перед проектом', async () => {
  // Отказ, не доказывающий отсутствие эффекта, — не отказ: соединение недостоверно.
  // Опускаем только каталоговый канал (stop), до подтверждённого закрытия новый Join
  // не уходит; на новой эпохе — JoinUser, затем проект по актуальному намерению.
  const { live, hub, api } = makeLive();
  api.projects = [projectDto('p-1', 'проект один')];
  api.chatsByProject.set('p-1', [chatDto('c-1', { projectId: 'p-1' })]);
  await live.start();

  hub.onceErrors.set('joinProject:p-1', new Error('ответ потерян'));
  const result = await live.setProject('p-1');

  assert.equal(result.outcome, 'applied', 'намерение не восстановлено на новой эпохе');
  assert.deepEqual(
    hub.calls,
    [
      'connect', 'joinUser:' + USER_ID,
      'joinProject:p-1',            // исход неизвестен
      'stop',                        // канал опущен
      'connect', 'joinUser:' + USER_ID, // новая эпоха: пользователь перед проектом
      'joinProject:p-1',
    ],
    'восстановление не отделило закрытие старой эпохи от входа на новой',
  );
  assert.equal(api.calls.filter((call) => call === 'project:p-1').length, 1, 'подтверждённый scope перечитан');
});

test('Каталог: стойкий недоказанный отказ — одна переподписка, затем unavailable без висящего намерения', async () => {
  // Сбой, не доказывающий отсутствие эффекта, не должен крутить автоматический повтор:
  // после одной переподписки на новой эпохе намерение завершается недоступностью (разрез:
  // автоматических повторов нет, промис намерения всегда завершается). Предохранитель
  // пробы отдаёт отказом шестую попытку — чтобы автоповтор старого кода завершился и
  // покраснел, а не повис.
  class BoundedHub extends FakeCatalogHub {
    override async joinProject(projectId: string): Promise<void> {
      if (this.count('joinProject:' + projectId) >= 5) {
        throw new HubRejected('предохранитель пробы: попыток больше границы');
      }
      return await super.joinProject(projectId);
    }
  }
  const hub = new BoundedHub();
  const { live, api } = makeLive({ hub });
  api.projects = [projectDto('p-1', 'проект один')];
  await live.start();
  hub.errors.set('joinProject:p-1', new Error('ответ потерян'));

  const result = await live.setProject('p-1');

  assert.equal(result.outcome, 'unavailable', 'стойкий недоказанный отказ не завершил намерение');
  assert.ok(result.outcome === 'unavailable' && result.error instanceof Error, 'ошибка исхода потеряна');
  assert.deepEqual(
    projectCalls(hub),
    ['joinProject:p-1', 'joinProject:p-1'],
    'автоповтор не ограничен одной переподпиской на новой эпохе',
  );
  assert.ok(hub.count('stop') >= 1, 'недостоверное соединение не опущено');

  // Новое явное действие — новая попытка: после недоступности автомат не застрял.
  hub.errors.delete('joinProject:p-1');
  const retried = await live.setProject('p-1');
  assert.equal(retried.outcome, 'applied', 'новое явное действие после недоступности не сработало');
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

test('Хаб: отказ метода — по маркеру HubException, незнакомый сбой и транспорт — не отказ', async () => {
  // Серверный отказ доходит текстом «… on the server. HubException: <код>: <текст>»
  // (SessionHub.DenialMarker). Именно маркер отделяет отказ метода (исход известен) от
  // сбоя (исход недоказан): отрицательная эвристика «живое соединение + не транспортный
  // текст» принимала за отказ любой незнакомый текст, а отказ без маркера — не отказ.
  class ErroringConn {
    state = 'Disconnected';
    error: Error;

    constructor(error: Error) {
      this.error = error;
    }

    async start(): Promise<void> {
      this.state = 'Connected';
    }

    async stop(): Promise<void> {
      this.state = 'Disconnected';
    }

    invoke<T = void>(_method: string, ..._args: unknown[]): Promise<T> {
      return Promise.reject(this.error);
    }

    on(_methodName: string, _handler: (...args: unknown[]) => void): void {}
    off(_methodName: string, _handler?: (...args: unknown[]) => void): void {}
    onreconnecting(_handler: (error?: Error) => void): void {}
    onreconnected(_handler: (connectionId?: string) => void): void {}
    onclose(_handler: (error?: Error) => void): void {}
  }

  const makeClient = (message: string): SessionHubClient =>
    new SessionHubClient({
      serverUrl: SERVER_URL,
      getAccessToken: () => 'token-1',
      createConnection: () => new ErroringConn(new Error(message)),
    });

  // Реальный отказ хаба: маркер есть — исход известен.
  const denial = makeClient(
    "An unexpected error occurred invoking 'JoinProject' on the server. HubException: Доступ запрещён",
  );
  await assert.rejects(denial.joinProject('p-1'), HubRejected, 'отказ хаба не опознан по маркеру');

  // Обёртка сбоя метода без HubException: не отказ, исход недоказан.
  const serverError = makeClient("An unexpected error occurred invoking 'JoinProject' on the server.");
  await assert.rejects(serverError.joinProject('p-1'), (err: unknown) => {
    assert.equal(err instanceof HubRejected, false, 'недоказанный сбой принят за достоверный отказ');
    assert.equal((err as Error).name, 'HubTransportError');
    return true;
  });

  // Транспортный текст — тоже не отказ метода.
  const transport = makeClient('WebSocket closed with status code: 1006');
  await assert.rejects(transport.joinProject('p-1'), (err: unknown) => {
    assert.equal(err instanceof HubRejected, false, 'транспортный сбой принят за отказ метода');
    return true;
  });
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

// ── CLI-W3 · матрица разреза e39de7b6 на настоящем экране ─────────────────────
// Экран B с живым CatalogLive за швом загрузчика, хаб с фактическим членством.
// Сравниваются журнал проектных вызовов, множество групп и активный контекст в
// промежуточных точках. Синхронизация — управляемыми обещаниями, не паузами.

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
  /** Выбор строки диалога /projects — тот же applyProjectChoice, что у /use. */
  chooseProject: (label: string) => Promise<void>;
};

/** Один макротаск гарантированно после накопившихся микротасков (транспорт → команда). */
async function settle(): Promise<void> {
  await tick();
  await tick();
}

function errorLines(h: ReviewFixture['h'], text: string): number {
  return h.frameText().split(text).length - 1;
}

async function reviewScreen(
  run: (fixture: ReviewFixture) => Promise<void>,
  gateFetch: (url: string) => Promise<void> | null = () => null,
): Promise<void> {
  const hub = new MembershipHub();
  const { live, api } = makeLive({ hub });
  await live.start();
  const h = makeJvHarness({ width: 120, height: 40, realLoader: live, gateFetch });
  const submit = (line: string): void => {
    h.app.focusComposer();
    h.typeText(line);
    h.key('enter');
  };
  const chooseProject = async (label: string): Promise<void> => {
    submit('/projects');
    await settle();
    const row = h.locate(label);
    assert.ok(row, `диалог /projects не показал пункт «${label}»`);
    h.doubleClick(row.x, row.y);
    await settle();
  };
  try {
    await run({ h, hub, api, submit, chooseProject });
  } finally {
    h.app.stop();
    await live.dispose();
  }
}

test('CLI-W3 матрица: явные /use последовательно; повтор текущего и «Личного» — без транспорта', async () => {
  await reviewScreen(async ({ h, hub, submit }) => {
    submit('/use p1');
    await settle();
    assert.deepEqual([...hub.members], ['p1']);
    assert.equal(h.context.current.projectId, 'p1');

    submit('/use p2');
    await settle();
    assert.deepEqual(hub.projectCalls(), ['joinProject:p1', 'leaveProject:p1', 'joinProject:p2']);
    assert.deepEqual([...hub.members], ['p2']);
    assert.equal(h.context.current.projectId, 'p2');

    const afterSwitch = hub.projectCalls().length;
    submit('/use p2'); // повтор текущего проекта
    await settle();
    assert.equal(hub.projectCalls().length, afterSwitch, 'повтор текущего проекта дал транспорт');

    submit('/use 0');
    await settle();
    assert.deepEqual([...hub.members], []);
    assert.equal(h.context.current.projectId, null);
    const afterPersonal = hub.projectCalls().length;
    submit('/use 0'); // повтор «Личного»
    await settle();
    assert.equal(hub.projectCalls().length, afterPersonal, 'повтор «Личного» дал транспорт');
  });
});

test('CLI-W3 матрица: блокер p1 → p2 → p1 при задержанном Join(p1) — второго Join нет', async () => {
  // Первый Join(p1) ещё в полёте (его вытеснили p2 и вернули p1), затем подтверждается.
  // p2 членство не успел изменить, поэтому второй Join(p1) не нужен — его отправка была
  // бы отказом транспорта и потеряла бы подтверждённую подписку (пятый финал).
  await reviewScreen(async ({ h, hub, submit, chooseProject }) => {
    const gate = new Deferred();
    hub.gates.set('joinProject:p1', gate.promise);
    await chooseProject('AI Home · 2 чат(ов)');
    assert.equal(hub.count('joinProject:p1'), 1, 'первый Join(p1) не дошёл до транспорта');
    hub.gates.delete('joinProject:p1');

    await chooseProject('Мастерская · 1 чат(ов)'); // намерение p2
    await chooseProject('AI Home · 2 чат(ов)');    // намерение p1 (вытесняет p2)
    // Транспорт отклонил бы повторный Join(p1) — проверяем, что его не отправили.
    hub.errors.set('joinProject:p1', new HubRejected('повторное подписание отклонено'));
    gate.resolve();
    await settle();

    assert.equal(
      hub.count('joinProject:p1'),
      1,
      `второй Join(p1) отправлен при подтверждённом первом: ${JSON.stringify(hub.projectCalls())}`,
    );
    assert.deepEqual([...hub.members], ['p1']);
    assert.equal(h.context.current.projectId, 'p1');

    // Новый уход на p2: отпускание p1 и вход в p2 ровно по разу.
    hub.errors.delete('joinProject:p1');
    submit('/use p2');
    await settle();
    assert.deepEqual(hub.projectCalls(), ['joinProject:p1', 'leaveProject:p1', 'joinProject:p2']);
    assert.deepEqual([...hub.members], ['p2']);
    assert.equal(h.context.current.projectId, 'p2');
  });
});

test('CLI-W3 матрица: p2 применён между входами — уход снимает p2, отказ J1 оставляет «Личное»', async () => {
  await reviewScreen(async ({ h, hub, submit }) => {
    submit('/use p1');
    await settle();
    submit('/use p2');
    await settle();
    assert.deepEqual([...hub.members], ['p2'], 'p2 не применён до проверки');

    hub.errors.set('joinProject:p1', new HubRejected('Подписка отклонена сервером'));
    submit('/use p1'); // L2 ✓, J1 ×
    await settle();
    assert.deepEqual(
      hub.projectCalls(),
      ['joinProject:p1', 'leaveProject:p1', 'joinProject:p2', 'leaveProject:p2', 'joinProject:p1'],
    );
    assert.deepEqual([...hub.members], [], 'после снятого Leave отказ не должен оставить группу');
    assert.equal(h.context.current.projectId, null, 'отказанный проект показан активным');
    assert.equal(errorLines(h, 'Подписка отклонена сервером'), 1, 'не одна строка ошибки');

    // Явный повтор — новое действие: входит заново и без Leave (групп нет).
    hub.errors.delete('joinProject:p1');
    submit('/use p2');
    await settle();
    assert.deepEqual(hub.projectCalls().at(-1), 'joinProject:p2');
    assert.deepEqual([...hub.members], ['p2']);
    assert.equal(h.context.current.projectId, 'p2');
  });
});

test('CLI-W3 матрица: задержанный Join(p2) из /projects, затем /use p1 — уход отпускает p2', async () => {
  await reviewScreen(async ({ h, hub, submit, chooseProject }) => {
    const gate = new Deferred();
    hub.gates.set('joinProject:p2', gate.promise);
    await chooseProject('Мастерская · 1 чат(ов)');
    assert.equal(hub.count('joinProject:p2'), 1, 'Join(p2) не ушёл');
    hub.gates.delete('joinProject:p2');

    submit('/use p1'); // не блокирован выбором диалога: это другой вход
    await settle();
    gate.resolve();
    await settle();

    assert.deepEqual(hub.projectCalls(), ['joinProject:p2', 'leaveProject:p2', 'joinProject:p1']);
    assert.deepEqual([...hub.members], ['p1'], 'p2 не отпущен или p1 не подписан');
    assert.equal(h.context.current.projectId, 'p1');

    submit('/use 0');
    await settle();
    assert.deepEqual([...hub.members], []);
    assert.equal(h.context.current.projectId, null);
    assert.equal(hub.projectCalls().at(-1), 'leaveProject:p1', 'выход в «Личное» не опустил p1');
  });
});

for (const result of ['успех', 'отказ'] as const) {
  test(`CLI-W3 матрица: /open c20 со сменой проекта — один переход (${result})`, async () => {
    await reviewScreen(async ({ h, hub, submit }) => {
      submit('/use p1');
      await settle();
      if (result === 'отказ') hub.errors.set('joinProject:p2', new HubRejected('Подписка отклонена сервером'));

      submit('/open c20');
      await settle();

      assert.deepEqual(
        hub.projectCalls(),
        ['joinProject:p1', 'leaveProject:p1', 'joinProject:p2'],
        'одно действие /open дало не один переход',
      );
      if (result === 'успех') {
        assert.equal(h.context.current.projectId, 'p2');
        assert.equal(h.context.current.chat?.id, 'c20');
        assert.deepEqual(h.log.opened, ['c20']);
        // Одна команда — один запрос области: запасной вызов загрузчика из runCommand
        // дал бы второй (пусть и совпавший) `setProject` на то же действие.
        assert.equal(
          h.log.setProject.filter((id) => id === 'p2').length,
          1,
          `одно действие /open дало ${h.log.setProject.length} запросов области`,
        );
      } else {
        assert.deepEqual([...hub.members], [], 'отказанный вход оставил группу');
        assert.equal(h.context.current.projectId, null, 'чат другой области применён после отказа');
        assert.equal(h.context.current.chat?.id ?? null, null, 'чат применён без подписки');
        assert.deepEqual(h.log.opened, [], 'серверный open вызван без подтверждённой области');
        assert.equal(errorLines(h, 'Подписка отклонена сервером'), 1, 'не одна строка ошибки');
      }
    });
  });
}

test('CLI-W3 матрица: /open личного чата из p1 — один Leave, без JoinProject', async () => {
  await reviewScreen(async ({ h, hub, submit }) => {
    submit('/use p1');
    await settle();

    submit('/open c1');
    await settle();

    assert.deepEqual(hub.projectCalls(), ['joinProject:p1', 'leaveProject:p1']);
    assert.deepEqual([...hub.members], []);
    assert.equal(h.context.current.projectId, null);
    assert.equal(h.context.current.chat?.id, 'c1');
    assert.deepEqual(h.log.opened, ['c1']);
  });
});


// ── финал области: пробы ревьюера на настоящем экране (realLoader + управляемый хаб) ──

test('Финал области: при задержанном Leave возвращаемся в p1 без раннего Join', async () => {
  await reviewScreen(async ({ h, hub, submit, chooseProject }) => {
    submit('/use p1');
    await settle();
    const leave = new Deferred();
    hub.gates.set('leaveProject:p1', leave.promise);
    try {
      await chooseProject('Мастерская · 1 чат(ов)');
      submit('/use p1');
      await settle();
      assert.deepEqual(hub.projectCalls(), ['joinProject:p1', 'leaveProject:p1']);
      assert.deepEqual([...hub.members], ['p1']);
      assert.equal(h.context.current.projectId, 'p1');
      leave.resolve();
      await settle();
      assert.deepEqual(hub.projectCalls(), ['joinProject:p1', 'leaveProject:p1', 'joinProject:p1']);
      assert.deepEqual([...hub.members], ['p1']);
      assert.equal(h.context.current.projectId, 'p1');
    } finally {
      leave.resolve();
    }
  });
});

test('Финал области: /open после достоверного отказа повторяет вход ровно один раз', async () => {
  await reviewScreen(async ({ h, hub, submit }) => {
    hub.errors.set('joinProject:p2', new HubRejected('Вход отклонён'));
    submit('/use p2');
    await settle();
    assert.equal(h.context.current.projectId, null);
    assert.deepEqual([...hub.members], []);
    hub.errors.delete('joinProject:p2');
    submit('/open c20');
    await settle();
    assert.equal(h.context.current.chat?.id, 'c20');
    assert.deepEqual(h.log.setProject, ['p2', 'p2']);
    assert.deepEqual(hub.projectCalls(), ['joinProject:p2', 'joinProject:p2']);
    assert.deepEqual([...hub.members], ['p2']);
  });
});

test('Финал области: открытие и отмена списка чатов не отменяют принятый выбор проекта', async () => {
  await reviewScreen(async ({ h, hub, submit, chooseProject }) => {
    const gate = new Deferred();
    hub.gates.set('joinProject:p2', gate.promise);
    try {
      await chooseProject('Мастерская · 1 чат(ов)');
      assert.deepEqual(hub.projectCalls(), ['joinProject:p2']);
      assert.equal(h.context.current.projectId, null);
      submit('/chats');
      await settle();
      assert.ok(h.locate('Личный чат · active'), 'диалог личных чатов не открыт');
      h.key('escape');
      await settle();
      assert.ok(!h.locate('Личный чат · active'), 'диалог не закрылся по Esc');
      gate.resolve();
      await settle();
      assert.deepEqual([...hub.members], ['p2']);
      assert.deepEqual(h.log.setProject, ['p2'], 'список не запрашивал смену области');
      assert.equal(h.context.current.projectId, 'p2', 'экран обязан опубликовать подтверждённый выбор');
      assert.equal(h.app['catalogBinding'].selectedScope(), projectScopeKey('p2'), 'навигатор не следует за подтверждённым выбором');
      assert.ok(h.frameText().includes('Мастерская · 0 в очереди'), 'строка статуса не сменила область');
    } finally {
      gate.resolve();
    }
  });
});

test('Финал области: повтор в полёте разделяет отказ, но даёт одну строку ошибки', async () => {
  await reviewScreen(async ({ h, hub, chooseProject, submit }) => {
    const gate = new Deferred();
    hub.gates.set('joinProject:p2', gate.promise);
    try {
      await chooseProject('Мастерская · 1 чат(ов)');
      submit('/use p2');
      await settle();
      assert.deepEqual(h.log.setProject, ['p2', 'p2']);
      assert.deepEqual(hub.projectCalls(), ['joinProject:p2']);
      gate.reject(new HubRejected('Ошибка совместного входа'));
      await settle();
      assert.equal(h.context.current.projectId, null);
      assert.deepEqual([...hub.members], []);
      assert.equal(errorLines(h, 'Ошибка совместного входа'), 1);
    } finally {
      gate.resolve();
    }
  });
});

// ── финал публикации: единая публикация подтверждённой области ────────────────

test('Финал публикации: поздний снимок p2 не откатывает экран после подтверждения p1', async () => {
  // Снимок p2 держит REST, очередь его не ждёт: после подтверждения p1 поздний ответ
  // p2 не возвращает ни контекст, ни навигатор к прежнему выбору.
  await reviewScreen(async ({ h, hub, api, submit, chooseProject }) => {
    const snapshot = new Deferred();
    api.gates.set('project:p2', snapshot.promise);
    try {
      await chooseProject('Мастерская · 1 чат(ов)');
      assert.deepEqual([...hub.members], ['p2']);
      assert.equal(api.count('project:p2'), 1);
      submit('/use p1');
      await settle();
      assert.deepEqual(hub.projectCalls(), ['joinProject:p2', 'leaveProject:p2', 'joinProject:p1']);
      assert.deepEqual([...hub.members], ['p1']);
      assert.equal(h.context.current.projectId, 'p1');
      snapshot.resolve();
      await settle();
      assert.deepEqual(
        { context: h.context.current.projectId, navigator: h.app['catalogBinding'].selectedScope(), groups: [...hub.members] },
        { context: 'p1', navigator: projectScopeKey('p1'), groups: ['p1'] },
      );
    } finally {
      snapshot.resolve();
    }
  });
});

test('Финал публикации: отмена /chats при /open отменяет чат, но не подтверждённую область', async () => {
  // Открытие чата вытеснено списком (поколение), но область чата уже подтверждена
  // очередью: публикуется область, а сам чат не применяется.
  await reviewScreen(async ({ h, hub, submit }) => {
    const join = new Deferred();
    hub.gates.set('joinProject:p2', join.promise);
    try {
      submit('/open c20');
      await settle();
      assert.deepEqual(hub.projectCalls(), ['joinProject:p2']);
      submit('/chats');
      await settle();
      assert.ok(h.locate('Личный чат · active'), 'диалог личных чатов не открыт');
      h.key('escape');
      await settle();
      assert.ok(!h.locate('Личный чат · active'), 'диалог не закрылся по Esc');
      join.resolve();
      await settle();
      assert.deepEqual(h.log.setProject, ['p2']);
      assert.equal(h.context.current.chat, null);
      assert.deepEqual(
        { context: h.context.current.projectId, navigator: h.app['catalogBinding'].selectedScope(), groups: [...hub.members] },
        { context: 'p2', navigator: projectScopeKey('p2'), groups: ['p2'] },
      );
    } finally {
      join.resolve();
    }
  });
});

test('Финал публикации: позднее имя проекта из /open не откатывает более новый выбор', async () => {
  const nameResponse = new Deferred();
  let projectReads = 0;
  await reviewScreen(async ({ h, hub, submit, chooseProject }) => {
    try {
      submit('/open c20');
      await settle();
      assert.equal(projectReads, 1, 'запрос имени проекта из /open не начался');
      assert.deepEqual([...hub.members], ['p2']);
      await chooseProject('AI Home · 2 чат(ов)');
      assert.deepEqual(h.log.setProject, ['p2', 'p1']);
      assert.deepEqual(hub.projectCalls(), ['joinProject:p2', 'leaveProject:p2', 'joinProject:p1']);
      assert.equal(h.context.current.projectId, 'p1');
      assert.equal(h.app['catalogBinding'].selectedScope(), projectScopeKey('p1'));
      nameResponse.resolve();
      await settle();
      assert.equal(h.context.current.chat, null, 'устаревший чат не должен открыться');
      assert.deepEqual(
        { context: h.context.current.projectId, navigator: h.app['catalogBinding'].selectedScope(), groups: [...hub.members] },
        { context: 'p1', navigator: projectScopeKey('p1'), groups: ['p1'] },
      );
    } finally {
      nameResponse.resolve();
    }
  }, (url) => new URL(url).pathname === '/api/projects' && ++projectReads === 1 ? nameResponse.promise : null);
});
