// S3b: автомат живого хода, сверка с историей, разрешения и Interrupt.
//
// Транспорт и REST подменены: проверяется поведение ChatSessionController, а не сети.
// Гонки воспроизводимы по шагам — порядок JoinSession → GET history, буфер во время
// history, позднее событие прежнего чата, replay разрешения и один Interrupt за ход.

import test from 'node:test';
import assert from 'node:assert/strict';
import type { Writable } from 'node:stream';

import { ApiClient, type FetchImpl } from '../src/api/client.ts';
import type { SessionDto } from '../src/api/types.ts';
import type { LiveMessage } from '../src/protocol/serverMessages.ts';
import type { SendOutcome } from '../src/hub/client.ts';
import {
  ChatSessionController,
  type SessionHub,
  TurnRegistry,
} from '../src/session/controller.ts';
import { TerminalRenderer } from '../src/terminal/renderer.ts';

type Listener = (message: LiveMessage) => void;

class FakeHub implements SessionHub {
  calls: string[] = [];
  sendOutcome: SendOutcome = 'started';
  interruptError: Error | null = null;
  /** Задержки транспорта по id чата: тест держит вход/выход открытым, пока идёт второй open. */
  readonly joinGates = new Map<string, Promise<void>>();
  readonly leaveGates = new Map<string, Promise<void>>();
  private readonly listeners = new Set<Listener>();

  async joinSession(sessionId: string): Promise<void> {
    this.calls.push(`join:${sessionId}`);
    await this.joinGates.get(sessionId);
  }

  async leaveSession(sessionId: string): Promise<void> {
    this.calls.push(`leave:${sessionId}`);
    await this.leaveGates.get(sessionId);
  }

  async sendMessage(sessionId: string, text: string): Promise<SendOutcome> {
    this.calls.push(`send:${sessionId}:${text}`);
    return this.sendOutcome;
  }

  async interrupt(sessionId: string): Promise<void> {
    this.calls.push(`interrupt:${sessionId}`);
    if (this.interruptError !== null) throw this.interruptError;
  }

  async respondPermission(sessionId: string, requestId: string, behavior: string): Promise<void> {
    this.calls.push(`perm:${requestId}:${behavior}`);
  }

  onMessage(handler: Listener): () => void {
    this.listeners.add(handler);
    return () => {
      this.listeners.delete(handler);
    };
  }

  async stop(): Promise<void> {
    this.calls.push('stop');
  }

  emit(message: LiveMessage): void {
    for (const listener of [...this.listeners]) listener(message);
  }

  count(prefix: string): number {
    return this.calls.filter((call) => call.startsWith(prefix)).length;
  }
}

type Harness = {
  controller: ChatSessionController;
  hub: FakeHub;
  out: () => string;
  errs: () => string;
  fetchCalls: string[];
  turns: TurnRegistry;
};

function makeRenderer(): { renderer: TerminalRenderer; out: () => string; errs: () => string } {
  const outLines: string[] = [];
  const errLines: string[] = [];
  const to = { write: (chunk: string) => { outLines.push(String(chunk)); } } as unknown as Writable;
  const te = { write: (chunk: string) => { errLines.push(String(chunk)); } } as unknown as Writable;
  const renderer = new TerminalRenderer(to, te);
  return { renderer, out: () => outLines.join(''), errs: () => errLines.join('') };
}

function json(payload: unknown): Response {
  return new Response(JSON.stringify(payload), { status: 200, headers: { 'content-type': 'application/json' } });
}

/** id чата из history-ручки: /api/chats/{id}/history либо /api/projects/{p}/sessions/{id}/history. */
function chatIdOf(url: string): string {
  const match = /\/(?:chats|sessions)\/([^/]+)\/history$/.exec(url);
  return match?.[1] ?? '';
}

function makeHarness(options: {
  history?: unknown;
  historyGate?: Promise<Response>;
  /** История по id чата: у каждого открытия свой снимок. */
  histories?: Map<string, unknown>;
  /** Задержка GET history по id чата. */
  historyGates?: Map<string, Promise<Response>>;
  turns?: TurnRegistry;
  verbose?: boolean;
} = {}): Harness {
  const hub = new FakeHub();
  const { renderer, out, errs } = makeRenderer();
  const fetchCalls: string[] = [];
  const history = options.history ?? [];
  const fetchImpl: FetchImpl = async (input) => {
    const url = String(input);
    fetchCalls.push(url);
    const gate = options.historyGates?.get(chatIdOf(url));
    if (gate !== undefined) return await gate;
    if (options.historyGate !== undefined) return await options.historyGate;
    return json(options.histories?.get(chatIdOf(url)) ?? history);
  };
  const api = new ApiClient('http://srv.test', fetchImpl);
  const turns = options.turns ?? new TurnRegistry();
  const controller = new ChatSessionController({
    api, token: 'Т', hub, renderer, turns, verbose: options.verbose ?? false,
  });
  return { controller, hub, out, errs, fetchCalls, turns };
}

const SESSION: SessionDto = { id: 's1', name: 'Чат', projectId: null, status: 'active' };

function status(sessionId: string, value: string, lastMessage: string | null = null): LiveMessage {
  return { type: 'status_changed', sessionId, status: value, lastMessage, messageCount: 0 };
}

function tick(): Promise<void> {
  return new Promise((resolve) => { setImmediate(resolve); });
}

test('S3b: open — JoinSession ДО history, затем буфер применяется один раз', async () => {
  let release: (response: Response) => void = () => {};
  const gate = new Promise<Response>((resolve) => { release = resolve; });
  const h = makeHarness({
    historyGate: gate,
    history: [{ kind: 'user_message', text: 'вопрос' }, { kind: 'text', text: 'ответ' }],
  });

  const opening = h.controller.open(SESSION);
  await tick();
  // JoinSession уже ушёл, GET history ещё ждёт — live-события в этом окне буферизуются.
  assert.equal(h.hub.calls[0], 'join:s1', 'JoinSession должен идти до history');
  h.hub.emit({ type: 'user_message', sessionId: 's1', text: 'вопрос', attachedPaths: null, senderPersonaId: null, auto: false, senderOrigin: null, senderChatName: null, staffNote: null, timestamp: null, delegationTaskId: null, senderUserId: null });
  h.hub.emit({ type: 'text_delta', sessionId: 's1', text: 'ответ' });
  h.hub.emit({ type: 'permission_request', sessionId: 's1', requestId: 'req-1', toolName: 'Bash', toolInput: { command: 'ls' } });
  assert.equal(h.out(), '', 'live-события до history не печатаются');

  release(json([{ kind: 'user_message', text: 'вопрос' }, { kind: 'text', text: 'ответ' }]));
  const opened = await opening;
  assert.ok(opened !== null);
  assert.equal(opened.history.length, 2);
  assert.ok(h.fetchCalls.at(-1)?.endsWith('/api/chats/s1/history'), 'GET history не вызван после join');

  h.controller.flushBuffered();
  assert.ok(!h.out().includes('Вы: вопрос'), 'запись из истории напечатана второй раз');
  assert.ok(!h.out().includes('ответ'), 'text_delta, уже вошедший в историю, напечатан повторно');
  assert.ok(h.out().includes('? Разрешение: Bash'), 'ожидающий permission потерян при дедупликации');
  assert.equal(h.controller.hasPendingPermission(), true);
});

test('S3b: статусы занимают ход и возвращают в idle; orphaned без перезапуска', async () => {
  const h = makeHarness();
  await h.controller.open(SESSION);
  h.controller.flushBuffered();

  h.hub.emit(status('s1', 'working'));
  assert.equal(h.controller.isBusy(), true);
  h.hub.emit(status('s1', 'waiting'));
  assert.equal(h.controller.isBusy(), true);
  h.hub.emit(status('s1', 'starting'));
  assert.equal(h.controller.isBusy(), true);

  h.hub.emit(status('s1', 'active'));
  assert.equal(h.controller.isBusy(), false);
  h.hub.emit(status('s1', 'finished'));
  assert.equal(h.controller.isBusy(), false);
  h.hub.emit(status('s1', 'error', 'провайдер недоступен'));
  assert.equal(h.controller.isBusy(), false);
  assert.ok(h.out().includes('провайдер недоступен'), 'текст ошибки статуса потерян');

  const before = h.hub.count('send:');
  h.hub.emit(status('s1', 'orphaned'));
  assert.equal(h.controller.isBusy(), false);
  assert.ok(h.out().includes('orphaned'));
  assert.equal(h.hub.count('send:'), before, 'orphaned вызвал авто-перезапуск хода');
});

test('S3b: text_delta печатается до result, tool-события — строкой статуса без ввода', async () => {
  const h = makeHarness();
  await h.controller.open(SESSION);
  h.controller.flushBuffered();

  h.hub.emit({ type: 'tool_use', sessionId: 's1', id: 't1', name: 'Bash', input: { command: 'секрет-ввода' }, parentToolUseId: null, startedAt: null });
  h.hub.emit({ type: 'text_delta', sessionId: 's1', text: 'Начинаю ответ. ' });
  h.hub.emit({ type: 'text_delta', sessionId: 's1', text: 'Готово.' });
  h.hub.emit({ type: 'result', sessionId: 's1', subtype: 'success', durationMs: 1500, numTurns: 1, usage: null, totalCostUsd: null, apiErrorStatus: null, permissionDenials: null, contextTokens: null, usageModel: null, durationApiMs: null, promptCache: null, upstreamProvider: null, upstreamModel: null });

  const text = h.out();
  assert.ok(text.includes('Инструмент: Bash'), 'tool-событие не стало строкой статуса');
  assert.ok(!text.includes('секрет-ввода'), 'toolInput напечатан в ленту ответа');
  assert.ok(text.includes('Начинаю ответ. Готово.'), 'поток не склеен');
  assert.ok(text.indexOf('Начинаю ответ.') < text.indexOf('Итог: success'), 'result напечатан до потока');
});

test('S3b: sent-сообщение печатается только при started; queued — без дубля', async () => {
  const h = makeHarness();
  await h.controller.open(SESSION);
  h.controller.flushBuffered();

  await h.controller.send('привет');
  assert.ok(h.out().includes('Вы: привет'));

  h.hub.sendOutcome = 'queued';
  const before = h.out().length;
  await h.controller.send('в очередь');
  const after = h.out().slice(before);
  assert.ok(!after.includes('Вы: в очередь'), 'queued нарисовал оптимистичную реплику');
  assert.ok(after.includes('в очереди'));
});

test('S3b: позднее событие прежнего чата не меняет текущий', async () => {
  const h = makeHarness({ history: [] });
  await h.controller.open({ id: 's1', projectId: null });
  h.controller.flushBuffered();
  h.hub.emit({ type: 'text_delta', sessionId: 's1', text: 'старый ' });

  await h.controller.open({ id: 's2', projectId: null });
  h.controller.flushBuffered();
  const atSwitch = h.out().length;

  h.hub.emit({ type: 'text_delta', sessionId: 's1', text: 'ХВОСТ-СТАРОГО' });
  h.hub.emit({ type: 'text_delta', sessionId: 's2', text: 'новый' });

  const after = h.out().slice(atSwitch);
  assert.ok(!after.includes('ХВОСТ-СТАРОГО'), 'событие прежнего чата попало в текущий');
  assert.ok(after.includes('новый'));
  assert.ok(h.hub.calls.includes('leave:s1'), 'прежний чат не покинут');
});

// epoch: каждый open нумерует намерение, и ответ прежнего номера к текущему чату не
// применяется. Проверяется по шагам каждой из трёх точек, где open уступает более позднему.

test('S3b epoch: поздний снимок перебитого open не применяется к текущему чату', async () => {
  let releaseA: (response: Response) => void = () => {};
  const gateA = new Promise<Response>((resolve) => { releaseA = resolve; });
  const h = makeHarness({
    historyGates: new Map([['a1', gateA]]),
    histories: new Map([['b2', []]]),
  });

  // A открывается первым и застревает на GET history.
  const openA = h.controller.open({ id: 'a1', projectId: null });
  await tick();
  // B открывается вторым и становится текущим; его буфер ещё не применён к ленте.
  const openedB = await h.controller.open({ id: 'b2', projectId: null });
  assert.ok(openedB !== null);
  h.hub.emit({ type: 'text_delta', sessionId: 'b2', text: 'совпало' });

  releaseA(json([{ kind: 'user_message', text: 'вопрос A' }, { kind: 'text', text: 'совпало' }]));
  assert.equal(await openA, null, 'поздний open вернул снимок перебитого чата');

  h.controller.flushBuffered();
  assert.ok(h.out().includes('совпало'), 'dedup-ключи перебитого чата заглушили ответ текущего');
});

test('S3b epoch: перебитый на JoinSession open не выходит из прежнего чата', async () => {
  let releaseJoin: () => void = () => {};
  const joinGate = new Promise<void>((resolve) => { releaseJoin = resolve; });
  const h = makeHarness({ history: [] });
  await h.controller.open({ id: 'a1', projectId: null });
  h.controller.flushBuffered();

  // B входит в чат, вход висит; C тем временем становится текущим выбором.
  h.hub.joinGates.set('b2', joinGate);
  const openB = h.controller.open({ id: 'b2', projectId: null });
  await tick();
  assert.ok(await h.controller.open({ id: 'c3', projectId: null }) !== null);

  releaseJoin();
  assert.equal(await openB, null, 'open, перебитый во время JoinSession, вернул снимок');
  assert.ok(!h.hub.calls.includes('leave:a1'), 'устаревший open вышел из прежнего чата');
});

test('S3b epoch: перебитый на LeaveSession open не забывает реестр ходов прежнего чата', async () => {
  let releaseLeave: () => void = () => {};
  const leaveGate = new Promise<void>((resolve) => { releaseLeave = resolve; });
  const h = makeHarness({ history: [] });
  await h.controller.open({ id: 'a1', projectId: null });
  h.controller.flushBuffered();
  h.hub.emit(status('a1', 'working'));
  assert.equal(h.turns.isBusy('a1'), true);

  // B уже вошёл и висит на выходе из A; C становится текущим выбором.
  h.hub.leaveGates.set('a1', leaveGate);
  const openB = h.controller.open({ id: 'b2', projectId: null });
  await tick();
  assert.ok(await h.controller.open({ id: 'c3', projectId: null }) !== null);

  releaseLeave();
  assert.equal(await openB, null, 'open, перебитый на LeaveSession, вернул снимок');
  assert.equal(h.turns.isBusy('a1'), true, 'устаревший open забыл реестр ходов прежнего чата');
});

test('S3b: разрешение — FIFO, replay одного requestId не даёт второго ответа', async () => {
  const h = makeHarness();
  await h.controller.open(SESSION);
  h.controller.flushBuffered();

  const request = (requestId: string, toolName = 'Bash'): LiveMessage => ({
    type: 'permission_request', sessionId: 's1', requestId, toolName, toolInput: { command: 'echo' },
  });
  h.hub.emit(request('req-1'));
  h.hub.emit(request('req-1')); // replay после JoinSession
  h.hub.emit(request('req-2', 'Write'));
  assert.equal(h.hub.count('perm:'), 0, 'разрешение отвечено автоматически');
  assert.ok(h.out().includes('? Разрешение: Bash'));

  assert.equal(await h.controller.answerPermission('y'), true);
  assert.deepEqual(h.hub.calls.filter((call) => call.startsWith('perm:')), ['perm:req-1:allow']);
  // Второй replay того же requestId после ответа — не новый вопрос и не второй ответ.
  const dialogsBefore = h.out().split('? Разрешение').length;
  h.hub.emit(request('req-1'));
  assert.equal(h.hub.count('perm:'), 1, 'replay уже отвеченного requestId дал второй ответ');
  assert.equal(h.out().split('? Разрешение').length, dialogsBefore, 'replay показал второй диалог');

  // FIFO: следующий — req-2, Enter означает отказ.
  assert.equal(await h.controller.answerPermission(''), true);
  assert.deepEqual(h.hub.calls.filter((call) => call.startsWith('perm:')), ['perm:req-1:allow', 'perm:req-2:deny']);
  assert.equal(h.controller.hasPendingPermission(), false);
});

test('S3b: interaction_resolved снимает запрос без ответа', async () => {
  const h = makeHarness();
  await h.controller.open(SESSION);
  h.controller.flushBuffered();
  h.hub.emit({ type: 'permission_request', sessionId: 's1', requestId: 'req-9', toolName: 'Bash', toolInput: {} });
  assert.equal(h.controller.hasPendingPermission(), true);

  h.hub.emit({ type: 'interaction_resolved', sessionId: 's1', kind: 'permission', id: 'req-9', answers: null, decision: 'allow', approved: null, feedback: null });
  assert.equal(h.controller.hasPendingPermission(), false);
  assert.equal(h.hub.count('perm:'), 0, 'снятый запрос всё равно отвечен');
  assert.equal(await h.controller.answerPermission('y'), false);
  assert.ok(h.out().includes('ответ дан в другом клиенте'));
});

test('S3b: interrupt — один за серверный ход, даже у другого экземпляра контроллера', async () => {
  const turns = new TurnRegistry();
  const h = makeHarness({ turns });
  await h.controller.open(SESSION);
  h.controller.flushBuffered();
  h.hub.emit(status('s1', 'working'));

  assert.equal(await h.controller.interrupt(), true);
  assert.equal(h.hub.count('interrupt:'), 1);
  assert.equal(await h.controller.interrupt(), false);
  assert.equal(h.hub.count('interrupt:'), 1, 'второй Interrupt за тот же ход');

  // Другой экземпляр на том же серверном ходе не отправляет третий Interrupt.
  const second = new ChatSessionController({
    api: new ApiClient('http://srv.test', async () => json([])),
    token: 'Т', hub: h.hub, renderer: new TerminalRenderer(
      { write: () => {} } as unknown as Writable,
      { write: () => {} } as unknown as Writable,
    ), turns,
  });
  await second.open(SESSION);
  second.handleLive(status('s1', 'working'));
  assert.equal(await second.interrupt(), false);
  assert.equal(h.hub.count('interrupt:'), 1, 'маркер Interrupt живёт в экземпляре контроллера');
});

test('S3b: отказ права при Interrupt не выдаётся за остановку', async () => {
  const h = makeHarness();
  await h.controller.open(SESSION);
  h.controller.flushBuffered();
  h.hub.emit(status('s1', 'working'));
  h.hub.interruptError = new Error(
    "An unexpected error occurred invoking 'Interrupt' on the server. HubException: not_chat_author: Только автор хода или владелец проекта",
  );

  assert.equal(await h.controller.interrupt(), false);
  assert.ok(h.errs().includes('автор хода'), 'отказ права не напечатан');
  assert.ok(!h.out().includes('Ход прерван'), 'отказ права напечатан как остановка');

  h.hub.emit({ type: 'exited', sessionId: 's1' });
  assert.ok(!h.out().includes('Ход прерван'), 'ложное «Ход прерван» после отказа права');
});

test('S3b: exited после принятого Interrupt — «Ход прерван», без успеха', async () => {
  const h = makeHarness();
  await h.controller.open(SESSION);
  h.controller.flushBuffered();
  h.hub.emit(status('s1', 'working'));
  await h.controller.interrupt();
  h.hub.emit({ type: 'exited', sessionId: 's1' });
  assert.ok(h.out().includes('Ход прерван.'));
  assert.ok(!h.out().includes('✓'), 'exited напечатан как успех');
  assert.equal(h.controller.isBusy(), false);
});

test('S3b: exited без Interrupt — итога нет, это не успех', async () => {
  const h = makeHarness();
  await h.controller.open(SESSION);
  h.controller.flushBuffered();
  h.hub.emit(status('s1', 'working'));
  h.hub.emit({ type: 'exited', sessionId: 's1' });
  assert.ok(h.out().includes('итога нет'));
  assert.ok(!h.out().includes('Ход прерван'));
});

test('S3b: веб-интерактивные типы и error.action печатают путь в веб-морду', async () => {
  const h = makeHarness();
  await h.controller.open(SESSION);
  h.controller.flushBuffered();

  const webOnly: LiveMessage[] = [
    { type: 'ask_question', sessionId: 's1', toolUseId: 'q1', input: {} },
    { type: 'plan_review', sessionId: 's1', requestId: 'p1', plan: 'план' },
    { type: 'team_plan', sessionId: 's1', planId: 'tp1', plan: {}, resolved: false, approved: null, supersededBy: null },
    { type: 'team_escalation', sessionId: 's1', escalationId: 'e1', kind: 'stop', title: 'Стоп', details: '', actions: [], taskId: null, wave: 1, resolved: false, chosenActionId: null, personaId: null, resolutionNote: null, taskTitle: null },
    { type: 'provider_limit', sessionId: 's1', resetsAt: null, providers: [] },
  ];
  for (const message of webOnly) h.hub.emit(message);
  const notices = h.out().split('Сервер ждёт решения').length - 1;
  assert.equal(notices, 5, 'не каждый веб-интерактивный тип получил сообщение');

  h.hub.emit({ type: 'error', sessionId: 's1', text: 'Окно 1M недоступно', expectResultFollows: false, details: null, action: 'window-1m-drop' });
  assert.ok(h.out().includes('доступно в веб-морде'));
  assert.ok(h.errs().includes('Окно 1M недоступно'));
});

test('S3b: unknown игнорируется, в --verbose печатается только тип', async () => {
  const quiet = makeHarness();
  await quiet.controller.open(SESSION);
  quiet.controller.flushBuffered();
  quiet.hub.emit({ type: 'unknown', originalType: 'terminal_output' });
  assert.equal(quiet.out(), '');

  const verbose = makeHarness({ verbose: true });
  await verbose.controller.open(SESSION);
  verbose.controller.flushBuffered();
  verbose.hub.emit({ type: 'unknown', originalType: 'terminal_output' });
  assert.ok(verbose.out().includes('terminal_output'));
});

test('S3b: pending_messages заменяет снимок, chat_deleted закрывает чат', async () => {
  const h = makeHarness();
  await h.controller.open(SESSION);
  h.controller.flushBuffered();

  h.hub.emit({ type: 'pending_messages', sessionId: 's1', items: [] });
  assert.ok(h.out().includes('Очередь сообщений пуста'));
  h.hub.emit({
    type: 'pending_messages', sessionId: 's1', items: [{
      id: 'm1', text: 'следующее', senderPersonaId: null, senderOrigin: null, enqueuedAt: '2026-01-01T00:00:00Z',
      senderChatName: null, kind: 'user', attachedPaths: null, mode: null, waitingForDevice: false, senderUserId: null,
    }],
  });
  assert.ok(h.out().includes('Очередь сообщений: 1'));

  h.hub.emit({ type: 'chat_deleted', sessionId: 's1' });
  assert.ok(h.out().includes('Чат удалён'));
  assert.equal(h.controller.session, null);
});
