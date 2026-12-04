// S3b: автомат живого хода, сверка с историей, разрешения и Interrupt.
//
// Транспорт и REST подменены: проверяется поведение ChatSessionController, а не сети.
// Гонки воспроизводимы по шагам — порядок JoinSession → GET history, буфер во время
// history, позднее событие прежнего чата, replay разрешения и один Interrupt за ход.

import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import type { Writable } from 'node:stream';

import { ApiClient, type FetchImpl } from '../src/api/client.ts';
import type { SessionDto } from '../src/api/types.ts';
import { parseLiveMessage, type LiveMessage, type PendingMessage } from '../src/protocol/serverMessages.ts';
import type { StoredMessage } from '../src/protocol/storedMessages.ts';
import { ChatSessionController, type InteractionKind, type LiveSessionEvents, type TurnEndInfo, TurnRegistry } from '../src/session/controller.ts';
import type { SessionSnapshot } from '../src/session/snapshot.ts';
import { type CommandContext, ContextStore, createCommandRegistry, reportCommandError } from '../src/terminal/commands.ts';
import { DEFAULT_CHOICE_INDEX } from '../src/terminal/permissions.ts';
import { TerminalRenderer } from '../src/terminal/renderer.ts';
import { startRepl } from '../src/terminal/repl.ts';
import { FakeHub } from './helpers/fake-hub.ts';

type Harness = {
  controller: ChatSessionController;
  hub: FakeHub;
  renderer: TerminalRenderer;
  out: () => string;
  errs: () => string;
  fetchCalls: string[];
  /** Сколько раз читался history-эндпоинт. */
  historyReads: () => number;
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

/** id чата из пути GET history; пустая строка — запрос не про историю. */
function chatIdOf(url: string): string {
  const match = /\/(?:chats|sessions)\/([^/]+)\/history$/.exec(url);
  return match?.[1] ?? '';
}

/**
 * Ключ запроса history — id чата из DTO (тот же, что ключи histories и historyGates),
 * найденный сегментом пути. Форма ручки (/chats/… или /projects/…/sessions/…) и кодирование
 * id в ключ не входят: при смене пути или кодировании id гейт продолжает действовать.
 * null — ни к одному из известных чатов запрос не относится.
 */
function chatKeyOf(url: string, known: readonly string[]): string | null {
  const segments = new Set(new URL(url).pathname.split('/'));
  for (const key of known) {
    if (segments.has(key) || segments.has(encodeURIComponent(key))) return key;
  }
  return null;
}

function makeHarness(options: {
  history?: unknown;
  historyGate?: Promise<Response>;
  /** История по id чата: у каждого открытия свой снимок. */
  histories?: Map<string, unknown>;
  /** Задержка GET history по id чата. */
  historyGates?: Map<string, Promise<Response>>;
  /** Ответы на каждое чтение истории по порядку; дальше повторяется последний. */
  historyResponses?: unknown[];
  events?: LiveSessionEvents;
  turns?: TurnRegistry;
  verbose?: boolean;
  /** Потолок ожидания ответа на Interrupt: короткий в сценариях таймаута. */
  interruptAckTimeoutMs?: number;
  /** Текущий выбранный контекст для строки контекста (CLI-UI-3a). */
  contextSource?: () => { projectId: string | null; projectName: string; chatName: string | null } | null;
  /**
   * Feed-backed вид (TUI-путь контроллера, CLI-W3-2): лента — единственный вывод,
   * на нём проверяется seeding полной истории при открытии и его конкурентность.
   */
  feedBackedOutput?: boolean;
  /** Шов исхода хода (CLI-HL-2): тест собирает вызовы. */
  onTurnEnd?: (info: TurnEndInfo) => void;
  /** Шов «нужен человек» (CLI-HL-2): тест собирает вызовы. */
  onInteractionRequired?: (kind: InteractionKind, detail: unknown) => void;
} = {}): Harness {
  const hub = new FakeHub();
  const { renderer, out, errs } = makeRenderer();
  const fetchCalls: string[] = [];
  let reads = 0;
  const history = options.history ?? [];
  // Чаты, о которых тест сказал явно (снимком или гейтом): по ним и опознаётся запрос.
  const knownChats = [...new Set([...(options.historyGates?.keys() ?? []), ...(options.histories?.keys() ?? [])])];
  const fetchImpl: FetchImpl = async (input) => {
    const url = String(input);
    fetchCalls.push(url);
    const id = chatIdOf(url);
    if (id !== '') reads += 1;
    // Ответ по порядку чтений: сценарии, где важно, что вернул каждый заход за историей.
    const nextResponse = (known: string): Response | undefined => {
      if (options.historyResponses === undefined || known === '') return undefined;
      const responses = options.historyResponses;
      return json(responses[Math.min(reads - 1, responses.length - 1)]);
    };
    if (knownChats.length > 0) {
      const key = chatKeyOf(url, knownChats);
      if (key === null) {
        // Неопознанный запрос — отказ с текстом причины: молчаливый обход без гейта оставил
        // бы тест зелёным без сценария. Текст берёт сервер в ошибку ApiClient, не обёртка.
        const reason = JSON.stringify({ error: `history-запрос не относится ни к одному из известных чатов: ${url}` });
        return new Response(reason, { status: 500, headers: { 'content-type': 'application/json' } });
      }
      const gate = options.historyGates?.get(key);
      if (gate !== undefined) return await gate;
      return nextResponse(key) ?? json(options.histories?.get(key) ?? history);
    }
    if (options.historyGate !== undefined) return await options.historyGate;
    return nextResponse(id) ?? json(options.histories?.get(id) ?? history);
  };
  const api = new ApiClient('http://srv.test', fetchImpl);
  const turns = options.turns ?? new TurnRegistry();
  const controller = new ChatSessionController({
    api, token: 'Т', hub, renderer, turns, events: options.events, verbose: options.verbose ?? false,
    interruptAckTimeoutMs: options.interruptAckTimeoutMs, contextSource: options.contextSource,
    feedBackedOutput: options.feedBackedOutput,
    onTurnEnd: options.onTurnEnd, onInteractionRequired: options.onInteractionRequired,
  });
  return { controller, hub, renderer, out, errs, fetchCalls, historyReads: () => reads, turns };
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
  h.hub.emit({ type: 'user_message', sessionId: 's1', text: 'вопрос', attachedPaths: null, senderPersonaId: null, auto: false, senderOrigin: null, senderChatName: null, staffNote: null, timestamp: 111, delegationTaskId: null, senderUserId: null });
  h.hub.emit({ type: 'text_delta', sessionId: 's1', text: 'ответ' });
  h.hub.emit({ type: 'permission_request', sessionId: 's1', requestId: 'req-1', toolName: 'Bash', toolInput: { command: 'ls' } });
  assert.equal(h.out(), '', 'live-события до history не печатаются');

  release(json([{ kind: 'user_message', text: 'вопрос', timestamp: 111 }, { kind: 'text', text: 'ответ' }]));
  const opened = await opening;
  assert.ok(opened !== null);
  assert.equal(opened.history.length, 2);
  assert.ok(h.fetchCalls.at(-1)?.endsWith('/api/chats/s1/history'), 'GET history не вызван после join');

  h.controller.flushBuffered();
  assert.ok(!h.out().includes('Вы: вопрос'), 'запись из истории напечатана второй раз');
  assert.ok(!h.out().includes('ответ'), 'text_delta, уже вошедший в историю, напечатан повторно');
  assert.ok(h.out().includes('? Разрешение 1 из 1'), 'ожидающий permission потерян при дедупликации');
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
  // starting — дефолт новорождённого чата, не фаза хода: живого хода на проводе он
  // не описывает (переходы сервера — только Working/Active/…), поэтому не занимает.
  h.hub.emit(status('s1', 'starting'));
  assert.equal(h.controller.isBusy(), false, 'starting считается занятым ходом');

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
  // Про чат без единого хода так не сказать: Orphaned ставится только при загрузке сервера,
  // и клиент не видел ни оборванного хода, ни его отсутствия.
  assert.ok(!h.out().includes('Процесса хода нет'), 'о состоянии чата сказано как об оборванном ходе');
  assert.equal(h.hub.count('send:'), before, 'orphaned вызвал авто-перезапуск хода');
});

test('R-S4 (49453b08): снимок starting при открытии — покой, а не «Запускаю ход…»', async () => {
  // Живой сценарий: /new или открытие чата без хода. JoinSession присылает снимок текущего
  // статуса (SessionHub.cs:174), а статус новорождённого чата — Starting (Session.cs:419).
  let release: (response: Response) => void = () => {};
  const gate = new Promise<Response>((resolve) => { release = resolve; });
  const h = makeHarness({ historyGate: gate });

  const opening = h.controller.open(SESSION);
  await tick();
  // Снимок JoinSession приходит во время открытия (до history) — как на живом стенде.
  h.hub.emit(status('s1', 'starting'));
  release(json([]));
  const opened = await opening;
  assert.ok(opened !== null);
  h.controller.flushBuffered();

  const text = h.out();
  assert.ok(!text.includes('Запускаю ход'), 'покой описан как идущий ход');
  assert.ok(text.includes('Готов к вводу.'), 'нет нейтральной строки состояния');
  assert.equal(h.controller.isBusy(), false, 'starting сделал сессию занятой');
  // Ctrl+C в покое (путь REPL читает isBusy/interrupt): не Interrupt.
  assert.equal(await h.controller.interrupt(), false, 'Interrupt ушёл в покое');
  assert.ok(h.out().includes('Ход не идёт'), 'Ctrl+C в покое не сказал, что прерывать нечего');
  assert.equal(h.hub.count('interrupt:'), 0, 'покой отправил Interrupt на сервер');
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

test('CLI-UI-3a: поздние status/reconnect прежнего чата не перезаписывают контекст нового', async () => {
  let current: { projectId: string | null; projectName: string; chatName: string | null } | null = null;
  const h = makeHarness({
    histories: new Map([['s1', []], ['s2', []]]),
    contextSource: () => current,
  });
  // Ширина задана явно: на ней строка собирается полной формой (в тесте нет терминала).
  h.renderer.refreshContext(80);

  current = { projectId: null, projectName: 'Личное', chatName: 'Прежний' };
  await h.controller.open({ id: 's1', name: 'Прежний', projectId: null, status: 'active' });
  h.controller.flushBuffered();
  h.hub.emit(status('s1', 'working'));
  assert.ok(h.out().includes('Прежний'), 'контекст прежнего чата не нарисован');
  assert.ok(h.out().includes('ход идёт'), 'состояние не отражено в строке контекста');

  current = { projectId: null, projectName: 'Личное', chatName: 'Новый' };
  await h.controller.open({ id: 's2', name: 'Новый', projectId: null, status: 'active' });
  h.controller.flushBuffered();
  h.controller.contextChanged();
  const atSwitch = h.out().length;

  // Поздние кадры прежнего чата: статус и текст.
  h.hub.emit(status('s1', 'working'));
  h.hub.emit({ type: 'text_delta', sessionId: 's1', text: 'ХВОСТ-СТАРОГО' });
  const after = h.out().slice(atSwitch);
  assert.ok(!after.includes('ход идёт'), 'состояние прежнего чата перезаписало новый');
  assert.ok(!after.includes('ХВОСТ-СТАРОГО'), 'текст прежнего чата попал в новую строку');
  assert.ok(!after.includes('Прежний'), 'прежний чат вернулся в строку контекста');
  const lastLine = h.out().split('\n').filter((line) => line.startsWith('❯')).at(-1) ?? '';
  assert.ok(lastLine.includes('Новый'), 'текущий чат пропал из строки контекста');

  // Связь — свойство транспорта: она отмечается независимо от чата, чат при этом остаётся.
  h.hub.emitReconnecting();
  const afterConn = h.out().slice(atSwitch);
  assert.ok(afterConn.includes('связь ~'), 'разрыв связи не отражён в строке контекста');
  assert.ok(afterConn.split('\n').some((line) => line.startsWith('❯') && line.includes('Новый')),
    'разрыв связи сбросил текущий чат из строки');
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

// Занятость хода по факту отправки (R-S3b, п.5): серверный status_changed приходит
// позже SendMessage; в этом окне Ctrl+C не должен говорить «Ход не идёт».

test('R-S3b (5): принятая отправка занимает ход сразу — Ctrl+C прерывает, а не «Ход не идёт»', async () => {
  const h = makeHarness();
  await h.controller.open(SESSION);
  h.controller.flushBuffered();

  assert.equal(h.controller.currentState, 'idle', 'открытый чат сразу занят');
  await h.controller.send('начни');
  assert.equal(h.controller.isBusy(), true, 'принятая отправка не сделала ход занятым');
  assert.equal(await h.controller.interrupt(), true, 'Ctrl+C сразу после отправки не прервал ход');
  assert.equal(h.hub.count('interrupt:'), 1, 'Interrupt после отправки не ушёл на сервер');
  assert.ok(!h.out().includes('Ход не идёт'), 'после отправки сказано «Ход не идёт»');

  // Конец хода снимает занятость: следующий Ctrl+C — снова честный покой.
  h.hub.emit({ type: 'result', sessionId: 's1', subtype: 'success', durationMs: 1000, numTurns: 1, usage: null, totalCostUsd: null, apiErrorStatus: null, permissionDenials: null, contextTokens: null, usageModel: null, durationApiMs: null, promptCache: null, upstreamProvider: null, upstreamModel: null });
  assert.equal(h.controller.isBusy(), false, 'после result отправка держит ход занятым');
  assert.equal(await h.controller.interrupt(), false, 'после конца хода Ctrl+C дал Interrupt');
  assert.equal(h.hub.count('interrupt:'), 1, 'после конца хода ушёл второй Interrupt');
});

test('R-S3b (5): queued — чат занят на сервере, и это отражено локально; отказ отправки — нет', async () => {
  const q = makeHarness();
  await q.controller.open(SESSION);
  q.controller.flushBuffered();
  q.hub.sendOutcome = 'queued';
  await q.controller.send('в очередь');
  assert.equal(q.controller.isBusy(), true, 'очередь возможна только при занятом чате, но локально он пуст');

  // Отказ отправки: хода нет, занятость не выдумывается.
  const f = makeHarness();
  await f.controller.open(SESSION);
  f.controller.flushBuffered();
  f.hub.sendError = new Error('HubException: not_chat_author: Только автор хода');
  await f.controller.send('нет права');
  assert.equal(f.controller.isBusy(), false, 'непринятая отправка сделала ход занятым');
});

test('R-S3b (11): поздний отказ history у перебитого open не откатывает чат и состояние', async () => {
  let answerA: (response: Response) => void = () => {};
  const gateA = new Promise<Response>((resolve) => { answerA = resolve; });
  const h = makeHarness({
    historyGates: new Map([['a1', gateA]]),
    histories: new Map([['b2', [{ kind: 'text', text: 'лента B' }]]]),
  });

  // A открывается первым и его GET history висит; B становится текущим выбором.
  const openA = h.controller.open({ id: 'a1', projectId: null });
  await tick();
  const openedB = await h.controller.open({ id: 'b2', projectId: null });
  assert.ok(openedB !== null);
  assert.equal(openedB.history.length, 1, 'снимок текущего чата потерян');
  h.controller.flushBuffered();

  // Поздний отказ относится к прежнему намерению, а не к текущему выбору.
  answerA(new Response(JSON.stringify({ error: 'нет такой истории' }), { status: 404 }));
  await assert.rejects(openA, /нет такой истории/);

  assert.equal(h.controller.session, 'b2', 'отказ перебитого open откатил текущий чат');
  assert.equal(h.controller.currentState, 'idle', 'отказ перебитого open изменил состояние');
  assert.equal(h.controller.isBusy(), false);
  assert.ok(!h.errs().includes('нет такой истории'), 'отказ перебитого open напечатан как ошибка текущего');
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
  assert.ok(h.out().includes('? Разрешение 1 из 1'));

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

test('CLI-UI-3d: смена запроса сбрасывает выбор на «отклонить»', async () => {
  const h = makeHarness();
  await h.controller.open(SESSION);
  h.controller.flushBuffered();

  const request = (requestId: string, toolName = 'Bash'): LiveMessage => ({
    type: 'permission_request', sessionId: 's1', requestId, toolName, toolInput: { command: 'echo' },
  });
  h.hub.emit(request('q-1'));
  const picker = h.controller.permissionSelection();
  assert.ok(picker !== null, 'для первого запроса нет живого выбора');
  assert.equal(picker.selectedIndex, DEFAULT_CHOICE_INDEX, 'начальный выбор не на «отклонить»');

  // Человек выбрал allow — и ответил быстрым путём.
  picker.move(-1);
  assert.equal(await h.controller.answerPermission('y'), true);
  assert.deepEqual(h.hub.calls.filter((call) => call.startsWith('perm:')), ['perm:q-1:allow']);

  // Новый запрос — новый выбор: он не наследует выбор прежнего, он снова на reject.
  h.hub.emit(request('q-2', 'Write'));
  const next = h.controller.permissionSelection();
  assert.ok(next !== null, 'для второго запроса нет выбора');
  assert.notEqual(next, picker, 'выбор не пересоздан для нового запроса');
  assert.equal(next.selectedIndex, DEFAULT_CHOICE_INDEX, 'смена запроса не сбросила выбор на «отклонить»');
  assert.ok(h.out().includes('? Разрешение 1 из 1'), 'второй диалог без своего заголовка');

  // И пустой Enter по новому выбору — deny: безопасный default не зависит от прежнего выбора.
  assert.equal(await h.controller.answerPermission(''), true);
  assert.deepEqual(h.hub.calls.filter((call) => call.startsWith('perm:')), ['perm:q-1:allow', 'perm:q-2:deny']);
});

// Ожидающие разрешения не остаются висеть, когда клиент уходит (R-S3b, п.3): и при смене
// чата, и при выходе они отклоняются — как при EOF (repl.ts), а не снимаются молча.

test('R-S3b (3): смена чата отклоняет ожидающие разрешения прежнего, а не снимает их молча', async () => {
  const h = makeHarness();
  await h.controller.open({ id: 's1', projectId: null });
  h.controller.flushBuffered();
  h.hub.emit({ type: 'permission_request', sessionId: 's1', requestId: 'req-1', toolName: 'Bash', toolInput: {} });
  h.hub.emit({ type: 'permission_request', sessionId: 's1', requestId: 'req-2', toolName: 'Write', toolInput: {} });
  assert.equal(h.controller.hasPendingPermission(), true);

  await h.controller.open({ id: 's2', projectId: null });
  h.controller.flushBuffered();

  assert.equal(h.controller.hasPendingPermission(), false, 'ожидающие разрешения остались в очереди');
  assert.deepEqual(
    h.hub.calls.filter((call) => call.startsWith('perm:')),
    ['perm:req-1:deny', 'perm:req-2:deny'],
    'ушедший клиент оставил запросы прежнего чата открытыми',
  );
});

test('R-S3b (3): повторное открытие того же чата живые запросы не отклоняет', async () => {
  const h = makeHarness();
  await h.controller.open(SESSION);
  h.controller.flushBuffered();
  h.hub.emit({ type: 'permission_request', sessionId: 's1', requestId: 'req-5', toolName: 'Bash', toolInput: {} });

  // Это не смена чата: ход остаётся открытым, и его ожидающий интерактив остаётся.
  await h.controller.open(SESSION);
  h.controller.flushBuffered();

  assert.equal(h.hub.count('perm:'), 0, 'повторное открытие того же чата отклонила живой запрос');
  assert.equal(h.controller.hasPendingPermission(), true, 'запрос снят локально без ответа');
  const dialogsBefore = h.out().split('? Разрешение').length;
  h.hub.emit({ type: 'permission_request', sessionId: 's1', requestId: 'req-5', toolName: 'Bash', toolInput: {} });
  assert.equal(h.out().split('? Разрешение').length, dialogsBefore, 'replay того же requestId дал второй диалог');
});

test('CLI-TUI-9: sameChat — повтор того же чата, а не смена', async () => {
  const h = makeHarness();

  // Первое открытие: прежнего чата нет — это не повтор, историю печатает вызывающий.
  const first = await h.controller.open(SESSION);
  assert.ok(first !== null);
  assert.equal(first.sameChat, false, 'первое открытие помечено повтором');
  h.controller.flushBuffered();

  // Повторное открытие того же id: лента осталась его — по sameChat вызывающий не печатает историю заново.
  const again = await h.controller.open(SESSION);
  assert.ok(again !== null);
  assert.equal(again.sameChat, true, 'повторное открытие того же чата не помечено повтором');
  h.controller.flushBuffered();

  // Смена на другой id: это не повтор прежнего — лента нового чата начинается заново.
  const other = await h.controller.open({ id: 's2', projectId: null });
  assert.ok(other !== null);
  assert.equal(other.sameChat, false, 'смена чата помечена повтором');
  h.controller.flushBuffered();
});

// ── CLI-W3-2: снимок истории в ленту feed-backed вида и его конкурентность. ──

/** Запись истории той же минимальной формы, что приносит GET …/history. */
function storedUser(text: string, timestamp: number | null = null): StoredMessage {
  return { kind: 'user_message', text, timestamp } as unknown as StoredMessage;
}

function feedTexts(h: Harness): string[] {
  return h.controller.snapshot().feed
    .filter((line) => line.kind === 'print')
    .map((line) => String((line as { text: string }).text));
}

test('CLI-W3-2: feed-backed open кладёт полную историю в ленту и возвращает seeded; повтор того же чата её не добавляет', async () => {
  const h = makeHarness({
    feedBackedOutput: true,
    history: [storedUser('запись 1', 101), storedUser('запись 2', 102), { kind: 'text', text: 'ответ' } as unknown as StoredMessage],
  });

  const first = await h.controller.open(SESSION);
  assert.ok(first !== null);
  assert.equal(first.sameChat, false);
  assert.equal(first.seeded, true, 'полная история не была названа seeded для вызывающего');
  h.controller.flushBuffered();
  const texts = feedTexts(h);
  // Вся история — по одному разу, в порядке истории; хвоста печати (OPEN_HISTORY_COUNT) здесь нет.
  assert.ok(texts.includes('Вы: запись 1') && texts.includes('Вы: запись 2') && texts.includes('Ответ: ответ'), `история в ленту не пришла целиком: ${JSON.stringify(texts)}`);
  assert.equal(texts.filter((t) => t === 'Вы: запись 1').length, 1, 'реплика задублирована');
  assert.ok(texts.indexOf('Вы: запись 1') < texts.indexOf('Вы: запись 2'), 'порядок истории сбился');
  assert.ok(!texts.some((t) => t.startsWith('История: последние')), 'REPL-шапка хвоста попала в feed-backed ленту');

  // Повторное открытие того же чата: sameChat — лента осталась его, история не добавляется заново.
  const again = await h.controller.open(SESSION);
  assert.ok(again !== null);
  assert.equal(again.sameChat, true);
  assert.equal(again.seeded, false, 'повтор того же чата предложил ленте историю заново');
  h.controller.flushBuffered();
  assert.deepEqual(feedTexts(h), texts, 'повторное открытие изменил ленту того же чата');
});

test('CLI-W3-2: поздняя история прежнего чата не входит в ленту нового (гейт поколения)', async () => {
  let releaseC1: (response: Response) => void = () => {};
  const gateC1 = new Promise<Response>((resolve) => { releaseC1 = resolve; });
  const h = makeHarness({
    feedBackedOutput: true,
    histories: new Map([
      ['c1', [storedUser('запись старого чата', 201)]],
      ['c2', [storedUser('запись нового чата', 202)]],
    ]),
    historyGates: new Map([['c1', gateC1]]),
  });

  const openOld = h.controller.open({ id: 'c1', projectId: null });
  await tick();
  const openNew = await h.controller.open({ id: 'c2', projectId: null });
  assert.ok(openNew !== null);
  assert.ok(feedTexts(h).includes('Вы: запись нового чата'), 'лента нового чата не заполнена его историей');

  releaseC1(json([{ kind: 'user_message', text: 'запись старого чата', timestamp: 201 }]));
  const late = await openOld;
  assert.equal(late, null, 'перебитое открытие вернуло снимок вместо null');
  h.controller.flushBuffered();
  const texts = feedTexts(h);
  assert.ok(!texts.some((t) => t.includes('запись старого чата')), 'поздняя история прежнего чата вошла в ленту нового');
  assert.ok(texts.includes('Вы: запись нового чата'), 'снимок нового чата заменён поздним');
});

test('CLI-W3-2: живой кадр окна загрузки не дублируется с seeded-историей', async () => {
  let release: (response: Response) => void = () => {};
  const gate = new Promise<Response>((resolve) => { release = resolve; });
  const h = makeHarness({ feedBackedOutput: true, historyGate: gate });

  const opened = h.controller.open(SESSION);
  await tick();
  // Кадр живёт в буфере окна: та же реплика, что вернёт история (метка доставки одна).
  h.hub.emit({
    type: 'user_message', sessionId: 's1', text: 'та же реплика', attachedPaths: null, senderPersonaId: null,
    auto: false, senderOrigin: null, senderChatName: null, staffNote: null, timestamp: 301, delegationTaskId: null, senderUserId: null,
  });
  release(json([{ kind: 'user_message', text: 'та же реплика', timestamp: 301 }]));
  const result = await opened;
  assert.ok(result !== null);
  assert.equal(result.seeded, true);
  h.controller.flushBuffered();
  const texts = feedTexts(h);
  assert.equal(texts.filter((t) => t === 'Вы: та же реплика').length, 1, `живой кадр или снимок дал дубль: ${JSON.stringify(texts)}`);
});

test('R-S3b (3): выход отклоняет ожидающие разрешения, пока соединение ещё живо', async () => {
  const h = makeHarness();
  await h.controller.open(SESSION);
  h.controller.flushBuffered();
  h.hub.emit({ type: 'permission_request', sessionId: 's1', requestId: 'req-7', toolName: 'Bash', toolInput: {} });

  await h.controller.close();

  assert.deepEqual(
    h.hub.calls.filter((call) => call.startsWith('perm:')),
    ['perm:req-7:deny'],
    'выход оставил запрос на сервере до его таймаута',
  );
  assert.ok(
    h.hub.calls.indexOf('perm:req-7:deny') < h.hub.calls.indexOf('stop'),
    'deny ушёл после stop: до закрытого соединения он уже не дойдёт',
  );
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
  // Успех — строка с префиксом «✓ » (success-стиль renderer'а). Строка контекста
  // начинается с маркера состояния «❯» и содержит знак связи — она не исход хода,
  // поэтому проверяется именно префикс успеха, а не символ в любом месте вывода.
  assert.ok(!h.out().split('\n').some((line) => line.startsWith('✓ ')), 'exited напечатан как успех');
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

// --- Исход прерванного хода привязан к seq: exited ждёт ответа на Interrupt ---
//
// Контракт: успешный ответ хаба подтверждает Interrupt только для того seq, с которым
// отправлен; result и exited — терминальные кадры, один ход даёт одну итоговую строку;
// status_changed=finished — жизненный цикл, а не доказательство успеха.

/** Задержка ответа: `resolve` отпускает висящий вызов FakeHub.interrupt. */
function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve: () => void = () => {};
  const promise = new Promise<void>((r) => { resolve = r; });
  return { promise, resolve };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => { setTimeout(resolve, ms); });
}

test('CLI: exited до ответа Interrupt — до settle нет итога, после — «Ход прерван.»', async () => {
  const h = makeHarness({ interruptAckTimeoutMs: 1_000 });
  await h.controller.open(SESSION);
  h.controller.flushBuffered();
  h.hub.emit(status('s1', 'working'));

  const ack = deferred();
  h.hub.interruptGates.push(ack.promise);
  const interrupting = h.controller.interrupt(); // Ctrl+C: REPL не ждёт ответа
  await tick();

  // Терминальные кадры хода приходят раньше ответа хаба.
  h.hub.emit({ type: 'exited', sessionId: 's1' });
  h.hub.emit(status('s1', 'finished'));
  await tick();

  const beforeSettle = h.out();
  assert.ok(!beforeSettle.includes('Ход прерван'), 'итог напечатан до ответа на Interrupt');
  assert.ok(!beforeSettle.includes('итога нет'), 'хватились падения до ответа на Interrupt');
  assert.ok(!beforeSettle.includes('Итог:'), 'успешный итог напечатан до ответа на Interrupt');
  // Та же граница, что выше: успех — строка с префиксом «✓ », строка контекста — нет.
  assert.ok(!beforeSettle.split('\n').some((line) => line.startsWith('✓ ')), 'status_changed=finished подан как успех');

  ack.resolve();
  assert.equal(await interrupting, true, 'подтверждённый Interrupt вернул false');
  await tick();

  const text = h.out();
  assert.ok(text.includes('Сервер принял Interrupt; жду завершения хода.'), 'нет строки ожидания');
  assert.ok(text.includes('Ход прерван.'), 'подтверждённый Interrupt не дал итог «Ход прерван.»');
  assert.ok(
    text.indexOf('Сервер принял Interrupt') < text.indexOf('Ход прерван.'),
    '«жду завершения» напечатано после итоговой строки',
  );
  assert.ok(!text.includes('! Процесс'), 'прерванный ход закрыт стилем ошибки');
  assert.ok(!text.includes('Итог:'), 'прерванный ход закрыт как успех');
});

test('CLI: /stop — тот же порядок, что и Ctrl+C, при exited до ответа', async () => {
  const h = makeHarness({ interruptAckTimeoutMs: 1_000 });
  await h.controller.open(SESSION);
  h.controller.flushBuffered();
  h.hub.emit(status('s1', 'working'));

  const ack = deferred();
  h.hub.interruptGates.push(ack.promise);
  // /stop зовёт тот же session.interrupt(); отличается лишь тем, что REPL дожидается ответа.
  const stopping = h.controller.interrupt();
  await tick();
  h.hub.emit({ type: 'exited', sessionId: 's1' });
  await tick();
  assert.ok(!h.out().includes('Ход прерван'), '/stop напечатал итог до ответа на Interrupt');

  ack.resolve();
  assert.equal(await stopping, true, '/stop: подтверждённый Interrupt вернул false');
  await tick();

  const text = h.out();
  assert.ok(text.includes('Сервер принял Interrupt; жду завершения хода.'));
  assert.ok(text.includes('Ход прерван.'));
  assert.ok(
    text.indexOf('Сервер принял Interrupt') < text.indexOf('Ход прерван.'),
    '/stop: «жду завершения» после итоговой строки',
  );
  assert.ok(!text.includes('итога нет'), '/stop: подтверждённый Interrupt закрыт как падение');
});

test('CLI: ранний exited и отказ Interrupt — отказ остаётся, итога нет', async () => {
  const h = makeHarness({ interruptAckTimeoutMs: 1_000 });
  await h.controller.open(SESSION);
  h.controller.flushBuffered();
  h.hub.emit(status('s1', 'working'));
  h.hub.interruptError = new Error(
    "An unexpected error occurred invoking 'Interrupt' on the server. HubException: not_chat_author: Только автор хода или владелец проекта",
  );

  const ack = deferred();
  h.hub.interruptGates.push(ack.promise);
  const interrupting = h.controller.interrupt();
  await tick();
  h.hub.emit({ type: 'exited', sessionId: 's1' });
  await tick();

  ack.resolve();
  assert.equal(await interrupting, false, 'отказ Interrupt выдан за подтверждение');
  await tick();

  const text = h.out();
  assert.ok(h.errs().includes('автор хода'), 'сообщение об отказе потеряно');
  assert.ok(text.includes('Процесс хода завершился; итога нет.'), 'отказ закрыт не как «итога нет»');
  assert.ok(!text.includes('Ход прерван.'), 'отказ выдан за пользовательское прерывание');
});

test('CLI: result → exited — один успешный итог, без ошибки процесса', async () => {
  const h = makeHarness();
  await h.controller.open(SESSION);
  h.controller.flushBuffered();
  h.hub.emit(status('s1', 'working'));
  h.hub.emit(resultFrame());
  h.hub.emit({ type: 'exited', sessionId: 's1' });
  // result запускает перечитку истории: exited ложится в буфер и разбирается после неё.
  // Без ожидания утверждения проверили бы ленту до обработки догнавшего кадра.
  await tick();

  const text = h.out();
  assert.equal(text.split('Итог: success').length - 1, 1, 'успешный итог напечатан не один раз');
  assert.ok(!text.includes('Процесс хода завершился'), 'догнавший exited напечатал ошибку процесса');
  assert.ok(!text.includes('Ход прерван'), 'догнавший exited напечатал прерывание');
});

test('CLI: result во время ожидания Interrupt — успех побеждает, позднего «принял» нет', async () => {
  const h = makeHarness({ interruptAckTimeoutMs: 1_000 });
  await h.controller.open(SESSION);
  h.controller.flushBuffered();
  h.hub.emit(status('s1', 'working'));

  const ack = deferred();
  h.hub.interruptGates.push(ack.promise);
  const interrupting = h.controller.interrupt();
  await tick();

  h.hub.emit(resultFrame());
  ack.resolve();
  assert.equal(await interrupting, true);
  await tick();

  const text = h.out();
  assert.equal(text.split('Итог: success').length - 1, 1, 'успешный итог потерян или удвоен');
  assert.ok(!text.includes('Сервер принял Interrupt'), 'запоздалое «принял» после итога');
  assert.ok(!text.includes('Ход прерван.'), 'успешный итог заменён прерыванием');
});

test('CLI: поздний ответ прежнего seq после нового хода новый ход не помечает', async () => {
  const h = makeHarness({ interruptAckTimeoutMs: 1_000 });
  await h.controller.open(SESSION);
  h.controller.flushBuffered();
  await h.controller.send('ход 1');
  assert.equal(h.controller.turnSeq(), 1);

  const ack = deferred();
  h.hub.interruptGates.push(ack.promise);
  const interrupting = h.controller.interrupt();
  await tick();

  // Ход 1 закончился, другой клиент начал ход 2 — ответ на прежний Interrupt приходит позже.
  h.hub.emit(status('s1', 'active'));
  await h.controller.send('ход 2');
  assert.equal(h.controller.turnSeq(), 2, 'новый ход не получил свой номер');
  ack.resolve();
  assert.equal(await interrupting, true);
  await tick();

  assert.equal(h.turns.wasInterrupted('s1'), false, 'ответ прежнего seq пометил новый ход прерванным');
  assert.ok(!h.out().includes('Сервер принял Interrupt'), 'запоздалое «принял» после начала нового хода');

  h.hub.emit({ type: 'exited', sessionId: 's1' });
  assert.ok(h.out().includes('итога нет'), 'новый ход закрыт не своим исходом');
  assert.ok(!h.out().includes('Ход прерван.'), 'новый ход помечен прерыванием прежнего');
});

test('CLI: таймаут ответа на Interrupt — неопределённый исход, а не прерывание', async () => {
  const h = makeHarness({ interruptAckTimeoutMs: 25 });
  await h.controller.open(SESSION);
  h.controller.flushBuffered();
  h.hub.emit(status('s1', 'working'));

  // Ответ не придёт вовсе: вызов висит до потолка ожидания.
  h.hub.interruptGates.push(new Promise<void>(() => {}));
  const interrupting = h.controller.interrupt();
  await tick();
  h.hub.emit({ type: 'exited', sessionId: 's1' });
  await tick();
  assert.ok(!h.out().includes('ответ на Interrupt не получен'), 'исход выдан до истечения потолка');

  await delay(60);
  assert.equal(await interrupting, false, 'неизвестный ответ выдан за подтверждение');
  await tick();

  const text = h.out();
  assert.ok(
    text.includes('Процесс хода завершился; ответ на Interrupt не получен.'),
    'таймаут не дал неопределённого исхода',
  );
  assert.ok(!text.includes('Ход прерван.'), 'неизвестный ответ выдан за пользовательское прерывание');
  assert.ok(!text.includes('итога нет'), 'неизвестный ответ выдан за самостоятельное падение');
});

test('CLI: обрыв ответа на Interrupt — тоже неопределённый исход', async () => {
  const h = makeHarness({ interruptAckTimeoutMs: 1_000 });
  await h.controller.open(SESSION);
  h.controller.flushBuffered();
  h.hub.emit(status('s1', 'working'));
  h.hub.interruptError = new Error('fetch failed');

  const interrupting = h.controller.interrupt();
  assert.equal(await interrupting, false, 'обрыв ответа выдан за подтверждение');
  h.hub.emit({ type: 'exited', sessionId: 's1' });

  const text = h.out();
  assert.ok(
    text.includes('Процесс хода завершился; ответ на Interrupt не получен.'),
    'обрыв ответа не дал неопределённого исхода',
  );
  assert.ok(!text.includes('Ход прерван.'), 'обрыв ответа выдан за прерывание');
  assert.ok(!text.includes('итога нет'), 'обрыв ответа выдан за самостоятельное падение');
});

test('S3b: веб-интерактивные типы и error.action печатают путь в веб-морду', async () => {
  const h = makeHarness();
  await h.controller.open(SESSION);
  h.controller.flushBuffered();

  const webOnly: LiveMessage[] = [
    { type: 'ask_question', sessionId: 's1', toolUseId: 'q1', input: {} },
    { type: 'plan_review', sessionId: 's1', requestId: 'p1', plan: 'план' },
    { type: 'team_plan', sessionId: 's1', planId: 'tp1', plan: { id: 'tp1', request: '', summary: '', version: 1, assumptions: [], changes: [], intent: '', planFilePath: null, subtasks: [] }, resolved: false, approved: null, supersededBy: null },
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

// --- CLI-HL-2: швы headless-раннера — исход хода и «нужен человек» ---
//
// Оба шва аддитивны: без опций поведение контроллера прежнее (это же проверяют все
// существующие тесты этого файла). Ровно один onTurnEnd на терминальный кадр:
// 'result' побеждает отложенный 'exited' (тот же guard finalizedSeq, что у печати
// итога); снятый ход (смена чата, chat_deleted, close) исхода не получает.

test('CLI-HL-2 c1: result — ровно один onTurnEnd с subtype, durationMs и seq', async () => {
  const ends: TurnEndInfo[] = [];
  const h = makeHarness({ onTurnEnd: (info) => { ends.push(info); } });
  await h.controller.open(SESSION);
  h.controller.flushBuffered();
  h.hub.emit(status('s1', 'working'));
  const seq = h.controller.turnSeq();
  h.hub.emit({ ...resultFrame(), durationMs: 1234 });
  await tick();

  assert.equal(ends.length, 1, 'onTurnEnd вызван не ровно один раз');
  const info = ends[0]!;
  assert.equal(info.kind, 'result', 'исход описан не как result');
  if (info.kind === 'result') {
    assert.equal(info.subtype, 'success', 'subtype потерян');
    assert.equal(info.durationMs, 1234, 'durationMs не из result-кадра');
    assert.equal(info.seq, seq, 'seq не соответствует номеру хода');
  }
});

test('CLI-HL-2 c1: result затем exited — один onTurnEnd, result побеждает', async () => {
  const ends: TurnEndInfo[] = [];
  const h = makeHarness({ onTurnEnd: (info) => { ends.push(info); } });
  await h.controller.open(SESSION);
  h.controller.flushBuffered();
  h.hub.emit(status('s1', 'working'));
  h.hub.emit(resultFrame());
  // Тот же ход догоняет exited: он не даёт второго исхода (тот же guard, что у печати).
  h.hub.emit({ type: 'exited', sessionId: 's1' });
  await tick();

  assert.equal(ends.length, 1, 'два терминальных кадра одного хода дали не один исход');
  assert.equal(ends[0]!.kind, 'result', 'exited заменил успешный исход');
});

test('CLI-HL-2 c1: exited без result — kind exited с исходом Interrupt', async () => {
  const ends: TurnEndInfo[] = [];
  const h = makeHarness({ onTurnEnd: (info) => { ends.push(info); } });
  await h.controller.open(SESSION);
  h.controller.flushBuffered();
  h.hub.emit(status('s1', 'working'));
  const seq = h.controller.turnSeq();
  // Хаб отвечает сразу: к моменту exited исход Interrupt уже известен ('accepted').
  assert.equal(await h.controller.interrupt(), true);
  h.hub.emit({ type: 'exited', sessionId: 's1' });

  assert.equal(ends.length, 1, 'exited не дал исхода или дал его дважды');
  const info = ends[0]!;
  assert.equal(info.kind, 'exited', 'исход описан не как exited');
  if (info.kind === 'exited') {
    assert.equal(info.outcome, 'accepted', 'исход Interrupt не пронесён');
    assert.equal(info.seq, seq, 'seq не соответствует номеру хода');
  }
});

test('CLI-HL-2: exited без Interrupt — outcome null', async () => {
  const ends: TurnEndInfo[] = [];
  const h = makeHarness({ onTurnEnd: (info) => { ends.push(info); } });
  await h.controller.open(SESSION);
  h.controller.flushBuffered();
  h.hub.emit(status('s1', 'working'));
  h.hub.emit({ type: 'exited', sessionId: 's1' });

  assert.equal(ends.length, 1, 'самостоятельное падение не дало исхода');
  const info = ends[0]!;
  assert.equal(info.kind, 'exited');
  if (info.kind === 'exited') assert.equal(info.outcome, null, 'несуществовавший Interrupt выдуман исходом');
});

test('CLI-HL-2: отказанная реплика (result без наблюдаемого хода) исхода не даёт', async () => {
  // Закрытие отказа — кадры сервера раньше ответа хаба 'refused' (тот же сценарий, что
  // S-CLI-REFUSED-1): итоговая строка не печатается, и исхода несуществовавшего хода
  // нет — раннер знает его по исходу send 'refused'.
  const ends: TurnEndInfo[] = [];
  const h = makeHarness({ onTurnEnd: (info) => { ends.push(info); } });
  await h.controller.open(SESSION);
  h.controller.flushBuffered();
  h.hub.sendOutcome = 'refused';

  const sending = h.controller.send('привет');
  h.hub.emit({ type: 'error', sessionId: 's1', text: 'отказ', expectResultFollows: true, details: null, action: 'change-companion' });
  h.hub.emit({ ...resultFrame(), subtype: 'error', durationMs: 0 });
  h.hub.emit({ type: 'exited', sessionId: 's1' });
  assert.equal(await sending, 'refused', 'refused не вернулся исходом send');
  await tick();

  assert.equal(ends.length, 0, 'исход заявлен для хода, которого не было');
});

test('CLI-HL-2 c2: send возвращает исход по исходу хаба', async () => {
  const h = makeHarness();
  await h.controller.open(SESSION);
  h.controller.flushBuffered();

  assert.equal(await h.controller.send('раз'), 'started', 'started не вернулся исходом');
  h.hub.sendOutcome = 'queued';
  assert.equal(await h.controller.send('два'), 'queued', 'queued не вернулся исходом');
  h.hub.sendOutcome = 'queued-preempted';
  assert.equal(await h.controller.send('три'), 'queued-preempted', 'queued-preempted не вернулся исходом');
  h.hub.sendOutcome = 'refused';
  assert.equal(await h.controller.send('четыре'), 'refused', 'refused не вернулся исходом');
});

test('CLI-HL-2 c2: сбой транспорта — unknown без исключения и без unhandled rejection', async () => {
  const h = makeHarness();
  await h.controller.open(SESSION);
  h.controller.flushBuffered();
  h.hub.sendError = new Error('Нет связи с сервером: исход неизвестен.');

  // Проброса наружу нет: await проходит, значение — 'unknown'.
  assert.equal(await h.controller.send('проверка'), 'unknown', 'сбой транспорта не стал unknown');
  assert.ok(h.out().includes('Исход отправки неизвестен'), 'строка предупреждения потеряна');
  assert.equal(h.hub.count('send:'), 1);

  // Пустой текст — отправки не было: тот же 'unknown' без обращения к хабу.
  assert.equal(await h.controller.send('   '), 'unknown', 'пустой текст выдан не как отсутствие отправки');
  assert.equal(h.hub.count('send:'), 1, 'пустой текст всё же ушёл на сервер');

  // Без открытого чата — без проброса и без отправки.
  const bare = makeHarness();
  assert.equal(await bare.controller.send('без чата'), 'unknown', 'отправка без чата выбросила исключение');
  assert.equal(bare.hub.count('send:'), 0, 'отправка без чата всё же ушла на сервер');
});

test('CLI-HL-2 c3: permission_request идёт колбэку, очередь молчит', async () => {
  const calls: Array<{ kind: InteractionKind; detail: unknown }> = [];
  const h = makeHarness({ onInteractionRequired: (kind, detail) => { calls.push({ kind, detail }); } });
  await h.controller.open(SESSION);
  h.controller.flushBuffered();

  h.hub.emit({ type: 'permission_request', sessionId: 's1', requestId: 'req-hl', toolName: 'Bash', toolInput: { command: 'ls' } });

  assert.equal(calls.length, 1, 'permission не дошёл до колбэка');
  assert.equal(calls[0]!.kind, 'permission');
  assert.deepEqual(calls[0]!.detail, { sessionId: 's1', requestId: 'req-hl', toolName: 'Bash', toolInput: { command: 'ls' } }, 'детали запроса потеряны');
  // Карточки нет: очередь пуста, RespondPermission не уходил, диалога в ленте нет.
  assert.equal(h.controller.snapshot().permissionCount, 0, 'разрешение всё же село в очередь');
  assert.equal(h.controller.hasPendingPermission(), false);
  assert.equal(h.hub.count('perm:'), 0, 'RespondPermission ушёл без человека');
  assert.ok(!h.out().includes('Разрешение'), 'интерактивная карточка напечатана в headless-пути');
});

test('CLI-HL-2 c3: веб-интерактивные кадры дают свой kind вместо строки «Сервер ждёт решения»', async () => {
  const calls: Array<{ kind: InteractionKind; detail: unknown }> = [];
  const h = makeHarness({ onInteractionRequired: (kind, detail) => { calls.push({ kind, detail }); } });
  await h.controller.open(SESSION);
  h.controller.flushBuffered();

  const webOnly: LiveMessage[] = [
    { type: 'ask_question', sessionId: 's1', toolUseId: 'q1', input: {} },
    { type: 'plan_review', sessionId: 's1', requestId: 'p1', plan: 'план' },
    { type: 'team_plan', sessionId: 's1', planId: 'tp1', plan: { id: 'tp1', request: '', summary: '', version: 1, assumptions: [], changes: [], intent: '', planFilePath: null, subtasks: [] }, resolved: false, approved: null, supersededBy: null },
    { type: 'team_escalation', sessionId: 's1', escalationId: 'e1', kind: 'stop', title: 'Стоп', details: '', actions: [], taskId: null, wave: 1, resolved: false, chosenActionId: null, personaId: null, resolutionNote: null, taskTitle: null },
    { type: 'provider_limit', sessionId: 's1', resetsAt: null, providers: [] },
  ];
  for (const message of webOnly) h.hub.emit(message);

  assert.deepEqual(calls.map((c) => c.kind), ['question', 'plan', 'team', 'team', 'provider-limit'], 'вид интерактива не пронесён');
  assert.equal(calls[0]!.detail, webOnly[0], 'detail не является исходным кадром');
  assert.ok(!h.out().includes('Сервер ждёт решения'), 'веб-строка напечатана вместо колбэка');
});

test('CLI-HL-2: exited ждёт ответа Interrupt — settled даёт ровно один исход', async () => {
  const ends: TurnEndInfo[] = [];
  const h = makeHarness({ interruptAckTimeoutMs: 1_000, onTurnEnd: (info) => { ends.push(info); } });
  await h.controller.open(SESSION);
  h.controller.flushBuffered();
  h.hub.emit(status('s1', 'working'));

  const ack = deferred();
  h.hub.interruptGates.push(ack.promise);
  const interrupting = h.controller.interrupt();
  await tick();
  h.hub.emit({ type: 'exited', sessionId: 's1' });
  await tick();
  assert.equal(ends.length, 0, 'исход дан до ответа на Interrupt');

  ack.resolve();
  await interrupting;
  await tick();

  assert.equal(ends.length, 1, 'settled Interrupt не дал исхода или дал его дважды');
  assert.equal(ends[0]!.kind, 'exited');
  if (ends[0]!.kind === 'exited') assert.equal(ends[0]!.outcome, 'accepted', 'исход Interrupt не дошёл до шва');
});

test('CLI-HL-2: chat_deleted снятого хода не даёт onTurnEnd', async () => {
  // exited ждёт ответа на Interrupt; пока он в пути, чат удалён: снятый ход исхода
  // не получает — поздний settle видит снятый pendingExit и молчит.
  const ends: TurnEndInfo[] = [];
  const h = makeHarness({ interruptAckTimeoutMs: 1_000, onTurnEnd: (info) => { ends.push(info); } });
  await h.controller.open(SESSION);
  h.controller.flushBuffered();
  h.hub.emit(status('s1', 'working'));

  const ack = deferred();
  h.hub.interruptGates.push(ack.promise);
  const interrupting = h.controller.interrupt();
  await tick();
  h.hub.emit({ type: 'exited', sessionId: 's1' });
  await tick();
  assert.equal(ends.length, 0, 'исход дан до ответа на Interrupt');

  h.hub.emit({ type: 'chat_deleted', sessionId: 's1' });
  await tick();
  ack.resolve();
  await interrupting;
  await tick();

  assert.equal(ends.length, 0, 'удалённый чат дал исход снятого хода');
});

test('CLI-HL-2: close снятого хода не даёт onTurnEnd', async () => {
  const ends: TurnEndInfo[] = [];
  const h = makeHarness({ interruptAckTimeoutMs: 1_000, onTurnEnd: (info) => { ends.push(info); } });
  await h.controller.open(SESSION);
  h.controller.flushBuffered();
  h.hub.emit(status('s1', 'working'));

  const ack = deferred();
  h.hub.interruptGates.push(ack.promise);
  const interrupting = h.controller.interrupt();
  await tick();
  h.hub.emit({ type: 'exited', sessionId: 's1' });
  await tick();
  assert.equal(ends.length, 0);

  await h.controller.close();
  ack.resolve();
  await interrupting;
  await tick();

  assert.equal(ends.length, 0, 'после close поздний settle дал исход снятого хода');
});

test('CLI-HL-2: отказ колбэка не роняет контроллер', async () => {
  const h = makeHarness({
    onTurnEnd: () => { throw new Error('колбэк отказа'); },
    onInteractionRequired: () => { throw new Error('колбэк отказа'); },
  });
  await h.controller.open(SESSION);
  h.controller.flushBuffered();
  h.hub.emit(status('s1', 'working'));
  h.hub.emit({ type: 'permission_request', sessionId: 's1', requestId: 'req-x', toolName: 'Bash', toolInput: {} });
  h.hub.emit(resultFrame());
  await tick();

  // Контроллер дожил до конца хода: печать итога и состояние — как без колбэка.
  assert.ok(h.out().includes('Итог: success'), 'отказ колбэка оборвал ход');
  assert.equal(h.controller.isBusy(), false);
});

function resultFrame() {
  return {
    type: 'result' as const, sessionId: 's1', subtype: 'success', durationMs: 1000, numTurns: 1, usage: null,
    totalCostUsd: null, apiErrorStatus: null, permissionDenials: null, contextTokens: null, usageModel: null,
    durationApiMs: null, promptCache: null, upstreamProvider: null, upstreamModel: null,
  };
}

function userMessage(
  text: string,
  timestamp: number | null = null,
  extra: { auto?: boolean; senderChatName?: string | null } = {},
): LiveMessage {
  return {
    type: 'user_message', sessionId: 's1', text, attachedPaths: null, senderPersonaId: null,
    auto: extra.auto ?? false, senderOrigin: null, senderChatName: extra.senderChatName ?? null, staffNote: null, timestamp,
    delegationTaskId: null, senderUserId: null,
  };
}

test('S4 c4: started рисует реплику сразу; queued-варианты ждут user_message', async () => {
  const h = makeHarness();
  await h.controller.open(SESSION);
  h.controller.flushBuffered();

  await h.controller.send('раз');
  assert.ok(h.out().includes('Вы: раз'), 'started не показал локальную реплику');

  h.hub.sendOutcome = 'queued';
  let before = h.out().length;
  await h.controller.send('два');
  let after = h.out().slice(before);
  assert.ok(!after.includes('Вы: два'), 'queued нарисовал оптимистичную реплику');
  assert.ok(after.includes('Сообщение в очереди'));

  h.hub.sendOutcome = 'queued-preempted';
  before = h.out().length;
  await h.controller.send('три');
  after = h.out().slice(before);
  assert.ok(!after.includes('Вы: три'), 'queued-preempted нарисовал оптимистичную реплику');
  assert.ok(after.includes('идущий ход прерван'));

  // Реплика появляется только доставкой из очереди. Без идентификатора доставки
  // одинаковый текст — это две реплики, а не повтор одной.
  h.hub.emit(userMessage('два'));
  h.hub.emit(userMessage('два'));
  assert.equal(h.out().split('Вы: два').length - 1, 2, 'доставка реплики потеряна или склеена по тексту');
});

test('S4 c4: снимок pending_messages заменяется целиком, доставка снимает свой элемент', async () => {
  const h = makeHarness();
  await h.controller.open(SESSION);
  h.controller.flushBuffered();

  const item = (id: string, text: string): PendingMessage => ({
    id, text, senderPersonaId: null, senderOrigin: null, enqueuedAt: '2026-01-01T00:00:00Z',
    senderChatName: null, kind: 'user', attachedPaths: null, mode: null, waitingForDevice: false, senderUserId: null,
  });
  h.hub.emit({ type: 'pending_messages', sessionId: 's1', items: [item('m1', 'первое'), item('m2', 'второе')] });
  assert.ok(h.out().includes('Очередь сообщений: 2'));
  // Полный снимок заменяет очередь, а не дополняет её.
  h.hub.emit({ type: 'pending_messages', sessionId: 's1', items: [] });
  assert.ok(h.out().includes('Очередь сообщений пуста'));

  // Доставленное из очереди печатается; повтор той же доставки отсекается по
  // идентичности (timestamp), а не по тексту.
  h.hub.emit(userMessage('первое'));
  assert.equal(h.out().split('Вы: первое').length - 1, 1);
});

test('R-S4: снимок очереди виден содержимым; доставка оставляет то, что ещё ждёт', async () => {
  const h = makeHarness();
  await h.controller.open(SESSION);
  h.controller.flushBuffered();

  const item = (id: string, text: string): PendingMessage => ({
    id, text, senderPersonaId: null, senderOrigin: null, enqueuedAt: '2026-01-01T00:00:00Z',
    senderChatName: null, kind: 'user', attachedPaths: null, mode: null, waitingForDevice: false, senderUserId: null,
  });
  h.hub.emit({ type: 'pending_messages', sessionId: 's1', items: [item('m1', 'первое'), item('m2', 'второе')] });
  const snapshot = h.out();
  assert.ok(snapshot.includes('Очередь сообщений: 2'), 'размер очереди не сказан');
  assert.ok(snapshot.includes('в очереди: первое') && snapshot.includes('в очереди: второе'), 'снимок очереди — только счётчик');

  // Доставка из очереди снимает свой элемент: остаток — то, что ещё ждёт.
  h.hub.emit(userMessage('первое'));
  const after = h.out().slice(snapshot.length);
  assert.ok(after.includes('Вы: первое'), 'доставка не напечатана');
  assert.ok(after.includes('Очередь сообщений: 1') && after.includes('в очереди: второе'), 'остаток очереди не показан');
  assert.ok(!after.includes('в очереди: первое'), 'снятое сообщение осталось в очереди');
});

test('R-S4: две одинаковые реплики подряд без timestamp печатаются обе', async () => {
  const h = makeHarness();
  await h.controller.open(SESSION);
  h.controller.flushBuffered();

  h.hub.emit(userMessage('да'));
  h.hub.emit(userMessage('да'));
  assert.equal(h.out().split('Вы: да').length - 1, 2, 'вторая настоящая реплика съедена дедупом по тексту');
});

test('R-S4: повтор доставки с той же отметкой времени печатается один раз', async () => {
  const h = makeHarness();
  await h.controller.open(SESSION);
  h.controller.flushBuffered();

  h.hub.emit(userMessage('доклад', 500));
  h.hub.emit(userMessage('доклад', 500));
  assert.equal(h.out().split('Вы: доклад').length - 1, 1, 'повтор той же доставки напечатан дважды');
});

test('R-S4: повтор доставки в одном буфере сверки печатается один раз', async () => {
  let release: (response: Response) => void = () => {};
  const gate = new Promise<Response>((resolve) => { release = resolve; });
  const h = makeHarness({ historyGate: gate });

  const opening = h.controller.open(SESSION);
  await tick();
  h.hub.emit(userMessage('доклад', 600));
  h.hub.emit(userMessage('доклад', 600));
  release(json([]));
  await opening;
  h.controller.flushBuffered();

  assert.equal(h.out().split('Вы: доклад').length - 1, 1, 'повтор доставки в одном resync напечатан дважды');
});

test('R-S4: доставка, уже вошедшая в снимок истории, не печатается повторно', async () => {
  const h = makeHarness({ history: [{ kind: 'user_message', text: 'доклад', timestamp: 700 }] });
  await h.controller.open(SESSION);
  h.controller.flushBuffered();

  // Тот же доклад приходит live после сверки — идентичность доставки уже в снимке.
  h.hub.emit(userMessage('доклад', 700));
  assert.ok(!h.out().includes('Вы: доклад'), 'replay доклада из снимка напечатан повторно');
});

test('R-UserTs: обычная реплика с меткой опознаётся снимком той же сверки', async () => {
  // Факт серверной правки 4ffef4a1f (дефект 2b9a5252): метка обычной реплики ставится
  // в точке приёма и одним числом уходит в live-баллон и в запись истории. Клиент
  // строит ключ `user:${ts}:${text}` одинаково с обеих сторон — живой кадр, дошедший
  // во время чтения истории, опознаётся этим же снимком и не печатается вторым разом:
  // единственный источник реплики — история, её печатает вызывающий.
  let release: (response: Response) => void = () => {};
  const gate = new Promise<Response>((resolve) => { release = resolve; });
  const h = makeHarness({ historyGate: gate });

  const opening = h.controller.open(SESSION);
  await tick();
  // Живой кадр доходит, пока история читается, — попадает в буфер.
  h.hub.emit(userMessage('привет с другого устройства', 800));
  // Снимок той же сверки содержит ту же реплику: тот же текст, то же число.
  release(json([{ kind: 'user_message', text: 'привет с другого устройства', timestamp: 800 }]));
  await opening;
  h.controller.flushBuffered();

  assert.ok(!h.out().includes('Вы: привет'), 'живая реплика с идентичностью из снимка напечатана вторым разом');
});

test('R-SRV-1: обычная реплика с меткой видна как реплика, а не как доклад', async () => {
  // Серверная правка 4ffef4a1f ставит метку доставки и обычной реплике человека.
  // Признак служебного — auto/senderChatName, а не наличие метки: иначе реплика
  // человека уезжала бы в ветку докладов и не показывалась как реплика.
  const h = makeHarness();
  await h.controller.open(SESSION);
  h.controller.flushBuffered();

  h.hub.emit(userMessage('привет', 900));
  const out = h.out();
  assert.ok(out.includes('Вы: привет'), 'реплика человека с меткой не показана репликой');
  assert.ok(!out.includes('Авто: привет'), 'реплика человека с меткой подписана как доклад');
});

test('R-SRV-1: служебный доклад с меткой отсекается по паре (метка, текст)', async () => {
  const h = makeHarness();
  await h.controller.open(SESSION);
  h.controller.flushBuffered();

  h.hub.emit(userMessage('доклад', 901, { auto: true, senderChatName: 'Задача: собрать' }));
  h.hub.emit(userMessage('доклад', 901, { auto: true, senderChatName: 'Задача: собрать' }));
  assert.equal(h.out().split('Из «Задача: собрать»: доклад').length - 1, 1, 'повтор доклада с той же меткой напечатан дважды');
});

test('R-SRV-1: доклад по имени чата-отправителя не выдан за реплику человека', async () => {
  const h = makeHarness();
  await h.controller.open(SESSION);
  h.controller.flushBuffered();

  h.hub.emit(userMessage('готово', null, { senderChatName: 'Задача: собрать' }));
  const out = h.out();
  assert.ok(out.includes('Из «Задача: собрать»: готово'), 'доклад не показан докладом');
  assert.ok(!out.includes('Вы: готово'), 'доклад выдан за реплику человека');
});

test('CLI-W3-3: стиль строки задаёт источник: реплика человека — «userMessage», доклад — обычная строка', async () => {
  // Тон ленты определяется там, где известен смысл (userMessageStyle), а не рендером по
  // строке: проверка — стиль FeedLine в снимке на всех путях реплики и доклада.
  const h = makeHarness({
    feedBackedOutput: true,
    history: [
      storedUser('запись истории', 101),
      { ...storedUser('доклад истории', 102), auto: true, senderChatName: 'Задача: собрать' } as unknown as StoredMessage,
      { kind: 'text', text: 'ответ' } as unknown as StoredMessage,
    ],
  });
  await h.controller.open(SESSION);
  h.controller.flushBuffered();

  const styleOf = (text: string): string => {
    const line = h.controller.snapshot().feed.find((l) => l.kind === 'print' && l.text === text);
    return line && line.kind === 'print' ? line.style : '—нет строки—';
  };

  // Сохранённая реплика из истории и сохранённый же доклад — по признаку служебного, не по тексту.
  assert.equal(styleOf('Вы: запись истории'), 'userMessage', 'сохранённая реплика не получила стиль реплики');
  assert.equal(styleOf('Из «Задача: собрать»: доклад истории'), 'plain', 'сохранённый доклад помечен репликой человека');

  // Живая локальная реплика (send → started) и живая доставка из другого клиента.
  await h.controller.send('локальная');
  assert.equal(styleOf('Вы: локальная'), 'userMessage', 'локальная реплика не получила стиль реплики');
  h.hub.emit(userMessage('привет', 201));
  assert.equal(styleOf('Вы: привет'), 'userMessage', 'живая реплика не получила стиль реплики');
  h.hub.emit(userMessage('доклад', 202, { auto: true, senderChatName: 'Задача: собрать' }));
  assert.equal(styleOf('Из «Задача: собрать»: доклад'), 'plain', 'живой доклад помечен репликой человека');

  // Ответ и служебные строки — не реплики: их стиль остаётся прежним.
  assert.equal(styleOf('Ответ: ответ'), 'plain', 'ответ истории помечен репликой человека');
});

test('R-Tail: live-доставка с маркером печатается без маркера и без «Авто:»', async () => {
  const h = makeHarness();
  await h.controller.open(SESSION);
  h.controller.flushBuffered();

  // Кадр с живого стенда: после упавшего хода очередь отдала реплику человека размеченным
  // текстом с флагом auto. Путь — тот же, что у клиента: raw JSON через разбор.
  h.hub.emit(parseLiveMessage({
    type: 'user_message', sessionId: 's1',
    text: '<!-- ccs:human-text chars=16 sha=12b1b370 -->\nдоставка после упавшего хода',
    attachedPaths: null, senderPersonaId: null, auto: true, senderOrigin: null,
    senderChatName: null, staffNote: null, timestamp: null, delegationTaskId: null, senderUserId: null,
  }));
  const out = h.out();
  assert.ok(!out.includes('ccs:human-text'), 'служебный маркер напечатан в ленте');
  assert.ok(!out.includes('Авто:'), 'реплика человека подписана «Авто:»');
  assert.ok(out.includes('Вы: доставка после упавшего хода'), 'текст после маркера потерян');
});

test('R-Tail: размеченная доставка того же доклада не печатается второй раз', async () => {
  // Ключ идентичности строится по чистому тексту: он обязан совпасть с сырой записью снимка,
  // иначе replay после resync напечатается повторно.
  const h = makeHarness({ history: [{ kind: 'user_message', text: 'доклад', timestamp: 700 }] });
  await h.controller.open(SESSION);
  h.controller.flushBuffered();

  h.hub.emit(parseLiveMessage({
    type: 'user_message', sessionId: 's1',
    text: '<!-- ccs:human-text chars=6 sha=12b1b370 -->\nдоклад',
    attachedPaths: null, senderPersonaId: null, auto: true, senderOrigin: null,
    senderChatName: null, staffNote: null, timestamp: 700, delegationTaskId: null, senderUserId: null,
  }));
  // Снимок истории сам не печатается: любое «доклад» в ленте — это повторный replay.
  assert.ok(!h.out().includes('доклад'), 'размеченный replay из снимка напечатан повторно');
});

test('S4 c4: неизвестный исход SendMessage — одна попытка и без автоповтора', async () => {
  const h = makeHarness();
  await h.controller.open(SESSION);
  h.controller.flushBuffered();
  h.hub.sendError = new Error('Нет связи с сервером: исход неизвестен.');

  await h.controller.send('проверка');
  assert.equal(h.hub.count('send:'), 1, 'после неизвестного исхода был автоповтор SendMessage');
  assert.ok(h.errs().includes('Нет связи'));
  assert.ok(h.out().includes('Исход отправки неизвестен'), 'человек не предупреждён об неизвестном исходе');
});

test('S-CLI-REFUSED-1: refused — известный исход: только карточка отказа, без ложной диагностики отправки', async () => {
  // Живой стенд (дефект приёмки 8f81255e, пункт 15): реплика в чат персоны вне её сферы.
  // Сервер закрывает отказ своими кадрами (error+result+exited), они приходят раньше ответа
  // хаба 'refused' — клиент знает исход и не добавляет к карточке отказа ничего своего.
  const h = makeHarness();
  await h.controller.open(SESSION);
  h.controller.flushBuffered();
  h.hub.sendOutcome = 'refused';

  const sending = h.controller.send('привет');
  h.hub.emit({ type: 'error', sessionId: 's1', text: 'qa-sphere-persona работает только в проектах сферы «qa-sphere». Смените собеседника.', expectResultFollows: true, details: null, action: 'change-companion' });
  h.hub.emit({ type: 'result', sessionId: 's1', subtype: 'error', durationMs: 0, numTurns: 0, usage: null, totalCostUsd: null, apiErrorStatus: null, permissionDenials: null, contextTokens: null, usageModel: null, durationApiMs: null, promptCache: null, upstreamProvider: null, upstreamModel: null });
  h.hub.emit({ type: 'exited', sessionId: 's1' });
  await sending;
  await tick();

  // Карточка отказа — на потоке ошибок (renderer.error), остальная лента — на выводе.
  const text = h.out() + h.errs();
  assert.ok(text.includes('работает только в проектах сферы'), 'карточка отказа не напечатана');
  assert.ok(h.out().includes('доступно в веб-морде'), 'отказ не показал веб-действие');
  assert.ok(!text.includes('Вы: привет'), 'refused нарисовал оптимистичный баллон');
  assert.ok(!text.includes('неизвестный исход'), 'refused прочитан как неизвестный исход');
  assert.ok(!text.includes('могло не дойти'), 'refused обещает «могло не дойти»');
  assert.ok(!text.includes('Итог:'), 'закрытие отказанной реплики напечатано итогом хода');
  assert.ok(!text.includes('Процесс хода завершился'), 'exited отказанной реплики стал ошибкой процесса');
  assert.equal(h.hub.count('send:'), 1, 'refused повторил отправку автоповтором');
  assert.equal(h.controller.isBusy(), false, 'refused оставил чат занятым');
});

test('R-QA (b76df024): свой ответ на разрешение не называется ответом другого клиента', async () => {
  // Живой стенд, единственный клиент на чате. Сервер рассылает interaction_resolved и
  // отправителю ответа, и этот кадр приходит раньше, чем RespondPermission вернётся:
  // пока ответ в пути, запрос ещё в очереди.
  const h = makeHarness();
  await h.controller.open(SESSION);
  h.controller.flushBuffered();

  h.hub.emit({ type: 'permission_request', sessionId: 's1', requestId: 'req-own', toolName: 'Bash', toolInput: { command: 'ls' } });
  const answering = h.controller.answerPermission('n');
  // Ответ ещё в пути: разрешение снято тем же ответом, который уже ушёл на сервер.
  h.hub.emit({ type: 'interaction_resolved', sessionId: 's1', kind: 'permission', id: 'req-own', answers: null, decision: 'deny', approved: false, feedback: null });
  assert.equal(await answering, true);

  const text = h.out();
  assert.ok(text.includes('Разрешение отклонено.'), 'свой ответ не напечатан');
  assert.ok(!text.includes('ответ дан в другом клиенте'), 'свой ответ назван ответом другого клиента');
  assert.equal(h.controller.hasPendingPermission(), false, 'отвеченный запрос остался в очереди');
  assert.equal(h.hub.count('perm:'), 1, 'свой ответ ушёл на сервер дважды');
});

test('R-QA (a2fafa19): конец хода перечитывает снимок — /history видит текущую сессию', async () => {
  // Живой стенд: чат открыт (снимок пуст), человек отправил реплику, сервер ответил.
  // /history читает локальный снимок, поэтому он обязан быть перечитан после конца хода.
  const applied: StoredMessage[][] = [];
  const h = makeHarness({
    historyResponses: [
      [],
      [{ kind: 'user_message', text: 'раз' }, { kind: 'text', text: 'ответ' }],
    ],
    events: { historyReplaced: (_sessionId, history) => { applied.push(history); } },
  });

  const opened = await h.controller.open(SESSION);
  assert.ok(opened !== null);
  h.controller.flushBuffered();
  assert.equal(applied.length, 0, 'открытие заменило снимок, которого ещё нет');

  await h.controller.send('раз');
  h.hub.emit({ type: 'text_delta', sessionId: 's1', text: 'ответ' });
  h.hub.emit(resultFrame());
  await tick();
  await tick();

  assert.equal(h.historyReads(), 2, 'после конца хода история не перечитана');
  assert.deepEqual(
    applied,
    [[{ kind: 'user_message', text: 'раз' }, { kind: 'text', text: 'ответ' }]],
    'снимок остался моментом открытия — /history не показал бы текущую сессию',
  );
  // Живая лента не меняется: перечитка заменяет снимок, а не печатает его содержимое.
  assert.equal(h.out().split('ответ').length - 1, 1, 'содержимое снимка напечатано вторым разом в живой ленте');
});

test('R-QA (a2fafa19): result и догнавший его exited одного хода дают одну перечитку', async () => {
  const h = makeHarness({ historyResponses: [[]] });
  await h.controller.open(SESSION);
  h.controller.flushBuffered();
  const atOpen = h.historyReads();

  h.hub.emit(status('s1', 'working'));
  h.hub.emit(resultFrame());
  await tick();
  assert.equal(h.historyReads(), atOpen + 1, 'result не перечитал историю');

  // Тот же ход догоняет exited: его содержимое уже перечитано, второй цели нет.
  h.hub.emit({ type: 'exited', sessionId: 's1' });
  await tick();
  assert.equal(h.historyReads(), atOpen + 1, 'exited того же хода дал вторую перечитку');

  // Новый ход — новая перечитка: без неё /history отстаёт от текущего содержания чата.
  h.hub.emit(status('s1', 'working'));
  h.hub.emit(resultFrame());
  await tick();
  assert.equal(h.historyReads(), atOpen + 2, 'второй ход не перечитал историю');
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
  // Лента принадлежит сессии: с удалённым чатом её строки уходят — в снимке только
  // строки нового состояния.
  const afterDelete = h.controller.snapshot();
  assert.ok(
    !afterDelete.feed.some((line) => line.kind === 'print' && line.text.includes('Очередь сообщений')),
    'лента удалённого чата осталась в снимке',
  );
  assert.ok(
    afterDelete.feed.some((line) => line.kind === 'print' && line.text.includes('Чат удалён')),
    'строк нового состояния в ленте нет',
  );
});

test('R-Tail: блок истории и live-дельты того же хода — текст не печатается вторым', async () => {
  // Окно «ход завершился между JoinSession и GET history»: в буфере дельты и result
  // этого хода, в истории — тот же текст блоком. Снимок печатает вызывающий; буфер
  // не должен добавить тот же текст дельтами — точковое сравнение с блоком не сработало бы.
  let release: (response: Response) => void = () => {};
  const gate = new Promise<Response>((resolve) => { release = resolve; });
  const h = makeHarness({
    historyGate: gate,
    history: [{ kind: 'user_message', text: 'вопрос', timestamp: 111 }, { kind: 'text', text: 'привет мир' }],
  });

  const opening = h.controller.open(SESSION);
  await tick();
  // turn_start_phase здесь нет: этот ход начался до JoinSession, сервер его начало
  // не повторяет — в буфере только статус-реплей, реплика с идентичностью и дельты.
  h.hub.emit(status('s1', 'working'));
  h.hub.emit({ type: 'user_message', sessionId: 's1', text: 'вопрос', attachedPaths: null, senderPersonaId: null, auto: false, senderOrigin: null, senderChatName: null, staffNote: null, timestamp: 111, delegationTaskId: null, senderUserId: null });
  h.hub.emit({ type: 'text_delta', sessionId: 's1', text: 'при' });
  h.hub.emit({ type: 'text_delta', sessionId: 's1', text: 'вет ' });
  h.hub.emit({ type: 'text_delta', sessionId: 's1', text: 'мир' });
  h.hub.emit({ type: 'result', sessionId: 's1', subtype: 'success', durationMs: 1000, numTurns: 1, usage: null, totalCostUsd: null, apiErrorStatus: null, permissionDenials: null, contextTokens: null, usageModel: null, durationApiMs: null, promptCache: null, upstreamProvider: null, upstreamModel: null });
  release(json([{ kind: 'user_message', text: 'вопрос', timestamp: 111 }, { kind: 'text', text: 'привет мир' }]));
  const opened = await opening;
  assert.ok(opened !== null);
  h.controller.flushBuffered();

  const text = h.out();
  assert.ok(!text.includes('при'), 'фрагмент текста, уже лежащий в снимке блоком, напечатан');
  assert.ok(!text.includes('вет '), 'второй фрагмент того же блока напечатан');
  assert.ok(!text.includes('мир'), 'последний фрагмент напечатан');
  assert.ok(!text.includes('Вы: вопрос'), 'реплика с той же идентичностью доставки напечатана второй раз');
});

test('R-Tail: дельта нового хода, совпавшая с текстом прошлого, не проглочена', async () => {
  // Ответ прошлого хода — «да». Новый ход начался после JoinSession (его начало —
  // turn_start_phase), и его первый фрагмент совпадает дословно. Дословное совпадение
  // с прошлым ходом не должно проглотить настоящий новый текст.
  let release: (response: Response) => void = () => {};
  const gate = new Promise<Response>((resolve) => { release = resolve; });
  const h = makeHarness({
    historyGate: gate,
    history: [{ kind: 'user_message', text: 'прошлый вопрос' }, { kind: 'text', text: 'да' }],
  });

  const opening = h.controller.open(SESSION);
  await tick();
  h.hub.emit({ type: 'turn_start_phase', sessionId: 's1', phase: 'started' });
  h.hub.emit({ type: 'text_delta', sessionId: 's1', text: 'да' });
  release(json([{ kind: 'user_message', text: 'прошлый вопрос' }, { kind: 'text', text: 'да' }]));
  const opened = await opening;
  assert.ok(opened !== null);
  h.controller.flushBuffered();

  assert.ok(h.out().includes('да'), 'новый текст проглочен дословным совпадением с прошлым ходом');
});

test('R-Tail: turnSeq меняется только на начале нового хода', async () => {
  // Число — сигнал смены хода для потребителя шва (цепочка Ctrl+C в терминале):
  // 0 — хода не было; номер двигается только когда начинается следующий ход.
  const h = makeHarness();
  await h.controller.open(SESSION);
  h.controller.flushBuffered();
  assert.equal(h.controller.turnSeq(), 0, 'несостоявшийся ход получил номер');

  h.hub.emit(status('s1', 'working'));
  const first = h.controller.turnSeq();
  assert.equal(first, 1, 'первый ход не получил номер');

  h.hub.emit(status('s1', 'active'));
  assert.equal(h.controller.turnSeq(), first, 'номер сдвинулся, пока ход не идёт');

  h.hub.emit(status('s1', 'working'));
  assert.equal(h.controller.turnSeq(), first + 1, 'новый ход не изменил номер');
});

// --- composer_restore: «Стоп» возвращает очередьную реплику в строку ввода (дефект 0c656e7a) ---

test('R-CR: «Стоп» при стоящей в очереди реплике — текст в строке ввода, ровно одна строка', async () => {
  const h = makeHarness();
  const prefilled: string[] = [];
  h.renderer.inputZone = { hide: () => {}, show: () => {}, prefill: (text) => { prefilled.push(text); return true; } };

  await h.controller.open(SESSION);
  h.controller.flushBuffered();
  h.hub.emit(status('s1', 'working'));
  h.hub.sendOutcome = 'queued';
  await h.controller.send('реплика в очередь при своём ходе'); // реплика встала в очередь занятого чата
  await h.controller.interrupt(); // «Стоп»
  h.hub.emit({ type: 'exited', sessionId: 's1' });

  const before = h.out().length;
  h.hub.emit({ type: 'composer_restore', sessionId: 's1', text: 'реплика в очередь при своём ходе', attachedPaths: null, mode: null });
  // exited запустил послеходовую перечитку истории: она держит окно буфера и закрывает его
  // flushBuffered. Кадр дождётся до этого конца — текстовый кадр без id не дедуплицируется.
  await tick();

  assert.deepEqual(prefilled, ['реплика в очередь при своём ходе'], 'текст не лёг в строку ввода');
  const after = h.out().slice(before);
  assert.equal(after.split('вернулось в строку ввода').length - 1, 1, 'строка о возврате текста не одна');
  // Не сломать закрытый исход прерванного хода: ложной ошибки или «итога нет» здесь быть не должно.
  assert.ok(!h.out().includes('итога нет'), 'появилась «итога нет»');
  assert.ok(!h.out().includes('Ошибка хода'), 'появилась «Ошибка хода»');
});

test('R-CR: пустой кадр и занятый черновик — ни подстановки, ни лишней строки', async () => {
  const h = makeHarness();
  const calls: string[] = [];
  // Черновик пользователя занят: терминал отказывает предзаполнение (return false).
  h.renderer.inputZone = { hide: () => {}, show: () => {}, prefill: (text) => { calls.push(text); return false; } };

  await h.controller.open(SESSION);
  h.controller.flushBuffered();

  // Пустой кадр (прерван чужой ход, своих в очереди нет): ни подстановки, ни строки.
  let before = h.out().length;
  h.hub.emit({ type: 'composer_restore', sessionId: 's1', text: null, attachedPaths: null, mode: null });
  assert.equal(calls.length, 0, 'пустой кадр позвал предзаполнение');
  assert.equal(h.out().slice(before), '', 'пустой кадр напечатал лишнее');

  // Непустой кадр, но черновик занят: предзаполнение позвано, текста в буфере нет.
  // CLI-UI-3c: текст не теряется — он сохраняется, это сообщается одной строкой,
  // и /restore становится доступным. Черновик при этом остаётся нетронутым.
  before = h.out().length;
  h.hub.emit({ type: 'composer_restore', sessionId: 's1', text: 'реплика', attachedPaths: null, mode: null });
  assert.deepEqual(calls, ['реплика'], 'предзаполнение не позвано');
  const after = h.out().slice(before);
  assert.equal(after.split('сохранено: /restore').length - 1, 1, 'строка о сохранении не одна');
  assert.equal(h.controller.canRestore, true, 'сохранённый текст не сделал /restore доступным');
  assert.equal(h.controller.restoreComposer(), false, 'в занятый черновик текст вставлен');
  assert.equal(h.controller.canRestore, true, 'отказ prefill снял сохранение');
});

// ─── CLI-UI-3b: доступность при выполнении — та же запись, что читал фильтр ───

test('CLI-UI-3b: смена busy между показом «/stop» и Enter — недоступная команда не выполняется, 0 Interrupt', async () => {
  const h = makeHarness();
  const ctx = new ContextStore();
  const c: CommandContext = {
    api: new ApiClient('http://srv.test', async () => json([])),
    token: 'Т',
    ctx,
    renderer: h.renderer,
    session: h.controller,
  };
  const registry = createCommandRegistry();

  // Живой занятый ход.
  await h.controller.open(SESSION);
  h.controller.flushBuffered();
  h.hub.emit(status('s1', 'working'));
  await tick();
  assert.equal(h.controller.isBusy(), true, 'ход не стал занятым');

  // REPL на пайповых строках: тот же путь, что у живого клиента.
  const input = new PassThrough();
  const repl = startRepl(h.renderer, {
    registry,
    context: c,
    session: h.controller,
    onCommand: async (name, args) => {
      const spec = registry.find((item) => item.name === `/${name}`);
      if (spec === undefined) return null;
      try {
        await spec.run(c, args);
      } catch (err) {
        reportCommandError(h.renderer, err);
      }
      return null;
    },
    input,
  });

  // Показ списка при busy: «/st» — /stop видим (тот же пример, что в макете).
  input.write('\x1e/st\n');
  await tick();
  assert.ok(h.out().includes('/stop'), 'при busy /stop не показан в фильтре');

  // Ход закончился, пока список открыт: сервер сказал idle.
  h.hub.emit(status('s1', 'idle'));
  await tick();

  // Enter по выбору, который перестал быть доступным: handler не позван, ответ —
  // строка REPL о недоступности, 0 Interrupt за уже чужой ход.
  const before = h.out().length;
  input.write('\r\n');
  await tick();
  assert.ok(h.out().slice(before).includes('Команда сейчас недоступна'), 'нет строки о недоступности команды');
  assert.equal(h.hub.count('interrupt:'), 0, 'недоступная /stop отправила Interrupt');

  input.write('/quit\n');
  assert.equal(await repl, 0);
});

// --- CLI-UI-3c: picker очереди следует за живым снимком ---

test('CLI-UI-3c c3: новый снимок при открытом picker не оставляет невалидного индекса; Enter после Esc — ничего', async () => {
  const h = makeHarness();
  const ctx = new ContextStore();
  const c: CommandContext = {
    api: new ApiClient('http://srv.test', async () => json([])),
    token: 'Т', ctx, renderer: h.renderer, session: h.controller,
  };
  const registry = createCommandRegistry();
  const item = (id: string, text: string): PendingMessage => ({
    id, text, senderPersonaId: null, senderOrigin: null, enqueuedAt: '2026-01-01T00:00:00Z',
    senderChatName: null, kind: 'user', attachedPaths: null, mode: null, waitingForDevice: false, senderUserId: null,
  });
  await h.controller.open(SESSION);
  h.controller.flushBuffered();
  h.hub.emit({ type: 'pending_messages', sessionId: 's1', items: [item('m1', 'первое'), item('m2', 'второе')] });

  const input = new PassThrough();
  const repl = startRepl(h.renderer, {
    registry, context: c, session: h.controller,
    onCommand: async (name, args) => {
      const spec = registry.find((entry) => entry.name === `/${name}`);
      if (spec === undefined) return null;
      try {
        await spec.run(c, args);
      } catch (err) {
        reportCommandError(h.renderer, err);
      }
      return null;
    },
    input,
  });
  input.write('/queue\n');
  await tick();

  // ↓ — выбор у второго; затем сервер присылает снимок, где второго больше нет.
  input.write('\x1b[B\n');
  await tick();
  h.hub.emit({ type: 'pending_messages', sessionId: 's1', items: [item('m1', 'первое')] });
  await tick();

  // Enter по живому источнику: выбор пересчитан к новому списку — печатается его
  // первый пункт, а прежний (снятый) текст не печатается вовсе.
  const before = h.out().length;
  input.write('\r\n');
  await tick();
  const block = h.out().slice(before);
  assert.ok(block.includes('Полная реплика из очереди'), 'полный текст нового выбора не напечатан');
  assert.ok(block.includes('первое'), 'в блоке нет текста нового первого пункта');
  assert.ok(!block.includes('второе'), 'прежний выбор напечатан после смены снимка');

  // Тот же picker снова открыт, Esc — закрыт; поздний Enter ничего не печатает.
  input.write('/queue\n');
  await tick();
  input.write('\x1b\n');
  await tick();
  const afterEsc = h.out().length;
  input.write('\r\n');
  await tick();
  assert.ok(!h.out().slice(afterEsc).includes('Полная реплика'), 'Enter после Esc напечатал реплику');

  input.write('/quit\n');
  assert.equal(await repl, 0);
});

// --- CLI-TUI-5: read-only снимок живого сессии (вид контроллера) ---
//
// Контракт: снимок — вид контроллера, а не вторая копия ленты: все подписчики читают
// один и тот же кадр с одной revision, следующая смена — больший номер, и прежний кадр
// не меняется. Поздняя работа старого поколения (epoch) в новый вид не входит: её
// отбрасывает resync-гейт контроллера. Отказ подписчика не обрывает ход и не даёт
// unhandled rejection.

function queuedItem(id: string, text: string): PendingMessage {
  return {
    id, text, senderPersonaId: null, senderOrigin: null, enqueuedAt: '2026-01-01T00:00:00Z',
    senderChatName: null, kind: 'user', attachedPaths: null, mode: null, waitingForDevice: false, senderUserId: null,
  };
}

test('CLI-TUI-5: snapshot — два подписчика читают один кадр и одну revision; отказ подписчика не рвёт ход', async () => {
  const h = makeHarness();
  const first: SessionSnapshot[] = [];
  const second: SessionSnapshot[] = [];
  const offFirst = h.controller.subscribe((snapshot) => { first.push(snapshot); });
  const offSecond = h.controller.subscribe((snapshot) => { second.push(snapshot); });
  // Подписчик, который бросает: вид и остальные подписчики не затронуты, хода нет
  // unhandled rejection (отказ ловится на вызове).
  const offThrower = h.controller.subscribe(() => { throw new Error('отказ подписчика'); });

  await h.controller.open(SESSION);
  h.controller.flushBuffered();
  h.hub.emit({ type: 'pending_messages', sessionId: 's1', items: [queuedItem('m1', 'первое')] });

  assert.ok(first.length > 0 && second.length > 0, 'подписчики не получили кадр');
  const frameA = first[first.length - 1]!;
  const frameB = second[second.length - 1]!;
  assert.equal(frameA.revision, frameB.revision, 'подписчики получили разные revision');
  assert.deepEqual(frameA, frameB, 'подписчики получили разные снимки');
  assert.equal(frameA.sessionId, 's1');
  assert.deepEqual(frameA.pending.map((item) => item.text), ['первое'], 'очередь не вошла в вид');
  assert.ok(
    frameA.feed.some((line) => line.kind === 'print' && line.text.includes('Очередь сообщений: 1')),
    'строка очереди не вошла в ленту вида',
  );

  // Следующая смена — больший номер; отданный раньше кадр неизменен (снимок read-only).
  h.hub.emit({ type: 'pending_messages', sessionId: 's1', items: [] });
  const frame2 = first[first.length - 1]!;
  assert.ok(frame2.revision > frameA.revision, 'revision не выросла на изменение');
  assert.equal(frameA.pending.length, 1, 'ранний кадр был переписан новым видом');
  assert.deepEqual(frame2.pending, [], 'снятая очередь осталась в новом виде');

  // Текущий кадр доступен и без подписки — тот же вид и та же revision.
  const view = h.controller.snapshot();
  assert.equal(view.revision, frame2.revision);
  assert.equal(view.sessionId, 's1');
  // Ход не прерван отказом подписчика: очередь дошла до ленты как обычно.
  assert.ok(h.out().includes('Очередь сообщений пуста'), 'отказ подписчика оборвал ход');

  offFirst();
  offSecond();
  offThrower();
  const before = first.length;
  h.hub.emit({ type: 'pending_messages', sessionId: 's1', items: [queuedItem('m2', 'после отписки')] });
  assert.equal(first.length, before, 'отписанный подписчик получил кадр');
});

/* ─── CLI-W2-2: настройки чата и текущий шаг в снимке ─── */

/** Чат с настройками — та же форма, что отдаёт список чатов или ответ смены. */
const SETTINGS_SESSION: SessionDto = {
  id: 's1', name: 'Чат', projectId: null, status: 'active',
  model: 'sonnet', mode: 'acceptEdits', personaId: 'per1',
};

function startedMessage(sessionId: string, model: string, mode: string): LiveMessage {
  return {
    type: 'session_started', sessionId, claudeSessionId: 'cs-1', isResume: false, model, mode,
    cwd: null, toolCount: 0, mcpServers: null, provider: 'claude', capabilities: null, turnWorktree: null,
  };
}

function toolUseMessage(sessionId: string, id: string, name: string, over: { input?: unknown } = {}): LiveMessage {
  return { type: 'tool_use', sessionId, id, name, input: over.input ?? { command: 'ls' }, parentToolUseId: null, startedAt: null };
}

function toolStartedMessage(sessionId: string, toolUseId: string): LiveMessage {
  return { type: 'tool_started', sessionId, toolUseId, startedAt: null };
}

function toolProgressMessage(sessionId: string, toolUseId: string, over: { lastTool?: string | null; label?: string | null } = {}): LiveMessage {
  return {
    type: 'tool_progress', sessionId, toolUseId, stage: null, label: over.label ?? null, percent: null,
    queuePosition: null, etaSeconds: null, lastTool: over.lastTool ?? null, toolUses: null, durationMs: null,
    exact: null, stages: null, totals: null,
  };
}

function toolResultMessage(sessionId: string, toolUseId: string, content: string, isError: boolean): LiveMessage {
  return { type: 'tool_result', sessionId, toolUseId, content, isError, finishedAt: null };
}

function resultMessage(sessionId: string): LiveMessage {
  return {
    type: 'result', sessionId, subtype: 'success', durationMs: 1000, numTurns: 1, usage: null, totalCostUsd: null,
    apiErrorStatus: null, permissionDenials: null, contextTokens: null, usageModel: null, durationApiMs: null,
    promptCache: null, upstreamProvider: null, upstreamModel: null,
  };
}

function errorMessage(sessionId: string, text: string): LiveMessage {
  return { type: 'error', sessionId, text, expectResultFollows: false, details: null, action: null };
}

test('CLI-W2-2 c2: open берёт режим и собеседника из DTO; session_started обновляет режим', async () => {
  const h = makeHarness();
  await h.controller.open(SETTINGS_SESSION);
  h.controller.flushBuffered();
  const view = h.controller.snapshot();
  assert.equal(view.mode, 'acceptEdits', 'режим чата не пришёл из его DTO');
  assert.equal(view.personaId, 'per1', 'собеседник чата не пришёл из его DTO');
  // Модель — не то, что было в DTO: её говорит только session_started идущего хода.
  assert.equal(view.model, null, 'модель выдумана до первого хода');
  assert.equal(view.activity, null, 'до хода есть выдуманный шаг');

  h.hub.emit(startedMessage('s1', 'opus', 'plan'));
  const after = h.controller.snapshot();
  assert.equal(after.model, 'opus');
  assert.equal(after.mode, 'plan', 'session_started не обновил режим');
  // Строка хода при этом осталась прежней: вид — данные рядом с лентой, не вместо неё.
  assert.ok(h.out().includes('Ход · opus · plan'), 'строка хода изменилась');

  // Неизвестный wire-режим — «неизвестен», а не подставленный умолчание.
  const other = makeHarness();
  await other.controller.open({ ...SETTINGS_SESSION, id: 's2', mode: 'turbo' });
  other.controller.flushBuffered();
  assert.equal(other.controller.snapshot().mode, null, 'неизвестный режим подменён известным');
});

test('CLI-W2-2 c2: tool_* меняют текущий шаг; result, error и exited его очищают', async () => {
  const h = makeHarness();
  await h.controller.open(SETTINGS_SESSION);
  h.controller.flushBuffered();
  assert.equal(h.controller.snapshot().activity, null, 'до хода есть выдуманный шаг');

  h.hub.emit({ type: 'thinking_delta', sessionId: 's1', text: 'думаю' });
  assert.deepEqual(h.controller.snapshot().activity, { phase: 'thinking' }, 'размышление не стало шагом');

  h.hub.emit(toolUseMessage('s1', 't1', 'Bash'));
  assert.deepEqual(h.controller.snapshot().activity, { phase: 'tool', toolName: 'Bash' }, 'вызов инструмента не стал шагом');

  // tool_started несёт только toolUseId: имя текущего шага остаётся — фаза без имени
  // не ответила бы, какой именно инструмент выполняется.
  h.hub.emit(toolStartedMessage('s1', 't1'));
  assert.deepEqual(h.controller.snapshot().activity, { phase: 'running', toolName: 'Bash' }, 'имя инструмента потерялось');

  h.hub.emit(toolProgressMessage('s1', 't1', { lastTool: 'Bash', label: 'сбор' }));
  assert.deepEqual(h.controller.snapshot().activity, { phase: 'progress', toolName: 'Bash', label: 'сбор' }, 'метка этапа не вошла в шаг');

  // Результат с тем же id — новый кадр, но повтор самого результата — дубль.
  const success = toolResultMessage('s1', 't1', 'готово', false);
  h.hub.emit(success);
  assert.deepEqual(h.controller.snapshot().activity, { phase: 'completed', completedWith: 'ok' }, 'результат отброшен как дубль вызова');
  h.hub.emit(success);
  assert.equal(h.out().split('Инструмент завершён.').length - 1, 1, 'строка об успешном завершении должна появиться ровно один раз');

  h.hub.emit(toolUseMessage('s1', 't9', 'Read'));
  h.hub.emit(toolResultMessage('s1', 't9', 'сбой', true));
  assert.deepEqual(h.controller.snapshot().activity, { phase: 'completed', completedWith: 'error' }, 'окончание шага не отмечено');

  // Терминальный кадр хода: его шаг — не текущий.
  h.hub.emit(status('s1', 'working'));
  h.hub.emit(resultMessage('s1'));
  assert.equal(h.controller.snapshot().activity, null, 'result оставил шаг мёртвого хода');

  h.hub.emit({ type: 'thinking_delta', sessionId: 's1', text: 'снова' });
  h.hub.emit(errorMessage('s1', 'ход оборвался'));
  assert.equal(h.controller.snapshot().activity, null, 'error оставил шаг оборванной попытки');

  h.hub.emit(toolUseMessage('s1', 't2', 'Read'));
  h.hub.emit({ type: 'exited', sessionId: 's1' });
  assert.equal(h.controller.snapshot().activity, null, 'exited оставил шаг мёртвого хода');

  // Прежние status-строки остались: вид не меняет тексты REPL.
  const text = h.out();
  assert.ok(text.includes('Инструмент: Bash'), 'status-строка инструмента пропала');
  assert.ok(text.includes('Инструмент выполняется…'), 'status-строка выполнения пропала');
  assert.ok(text.includes('Инструмент · сбор') || text.includes('Инструмент: Bash · сбор'), 'status-строка прогресса пропала');
  assert.ok(text.includes('Инструмент завершился ошибкой: сбой'), 'status-строка результата пропала');
});

test('CLI-W4-ACTIVITY: путь Read живёт рядом с шагом только у своего вызова', async () => {
  const h = makeHarness();
  await h.controller.open(SETTINGS_SESSION);
  h.controller.flushBuffered();

  // Явный input.file_path у Read — в том же кадре, что имя.
  h.hub.emit(toolUseMessage('s1', 't1', 'Read', { input: { file_path: 'cli/README.md' } }));
  assert.deepEqual(h.controller.snapshot().activity, { phase: 'tool', toolName: 'Read', toolPath: 'cli/README.md' }, 'явный путь вызова не стал частью шага');

  // tool_started и tool_progress того же вызова наследуют путь.
  h.hub.emit(toolStartedMessage('s1', 't1'));
  assert.deepEqual(h.controller.snapshot().activity, { phase: 'running', toolName: 'Read', toolPath: 'cli/README.md' }, 'путь того же вызова потерялся на started');
  h.hub.emit(toolProgressMessage('s1', 't1', { label: 'чтение' }));
  assert.deepEqual(h.controller.snapshot().activity, { phase: 'progress', toolName: 'Read', toolPath: 'cli/README.md', label: 'чтение' }, 'путь потерялся на progress того же вызова');

  // Чужой toolUseId при живом пути текущего: параллельный вызов не получает чужой путь.
  h.hub.emit(toolProgressMessage('s1', 't9', { label: 'чужой этап' }));
  assert.deepEqual(h.controller.snapshot().activity, { phase: 'progress', toolName: 'Read', label: 'чужой этап' }, 'кадр чужого id дал пути текущего вызова');

  // Результат закрывает шаг: завершённый кадр не называет ни имени, ни пути.
  h.hub.emit(toolResultMessage('s1', 't1', 'готово', false));
  assert.deepEqual(h.controller.snapshot().activity, { phase: 'completed', completedWith: 'ok' }, 'путь остался в завершённом шаге');

  // Новый вызов без пути — только имя; поздний кадр прежнего id не возвращает старый путь.
  h.hub.emit(toolUseMessage('s1', 't2', 'Read', { input: {} }));
  assert.deepEqual(h.controller.snapshot().activity, { phase: 'tool', toolName: 'Read' }, 'новый вызов получил чужой путь');
  h.hub.emit(toolProgressMessage('s1', 't1', { label: 'этап' }));
  assert.deepEqual(h.controller.snapshot().activity, { phase: 'progress', toolName: 'Read', label: 'этап' }, 'чужой toolUseId вернул старый путь');

  // Неподдержанный инструмент и нестроковое поле — пути нет, имя остаётся.
  h.hub.emit(toolUseMessage('s1', 't3', 'Bash', { input: { file_path: 'cli/README.md' } }));
  assert.deepEqual(h.controller.snapshot().activity, { phase: 'tool', toolName: 'Bash' }, 'путь неподдержанного инструмента вошёл в шаг');
  h.hub.emit(toolUseMessage('s1', 't4', 'Read', { input: { file_path: 7 } }));
  assert.deepEqual(h.controller.snapshot().activity, { phase: 'tool', toolName: 'Read' }, 'нестроковое поле стало путём');
  h.hub.emit(toolUseMessage('s1', 't5', 'Read', { input: { file_path: '' } }));
  assert.deepEqual(h.controller.snapshot().activity, { phase: 'tool', toolName: 'Read' }, 'пустая строка поля стала путём');

  // Терминальный кадр хода снимает шаг целиком — с путём.
  h.hub.emit(resultMessage('s1'));
  assert.equal(h.controller.snapshot().activity, null, 'путь остался после конца хода');
});

test('CLI-W4-ACTIVITY доработка 00201d74: второй tool_use того же id даёт путь, не вторую строку', async () => {
  const h = makeHarness();
  await h.controller.open(SETTINGS_SESSION);
  h.controller.flushBuffered();

  // Живой стык, замеренный на стенде qa/cli-w4-accept: сервер шлёт tool_use с пустым
  // input (ранняя карточка), затем повторяет тот же id с заполненным input — именно
  // этот кадр несёт file_path.
  h.hub.emit(toolUseMessage('s1', 't1', 'Read', { input: {} }));
  assert.deepEqual(h.controller.snapshot().activity, { phase: 'tool', toolName: 'Read' }, 'первый кадр стал чем-то иным, чем шаг');
  h.hub.emit(toolUseMessage('s1', 't1', 'Read', { input: { file_path: 'cli/README.md' } }));
  assert.deepEqual(h.controller.snapshot().activity, { phase: 'tool', toolName: 'Read', toolPath: 'cli/README.md' }, 'второй кадр не дал путь');

  // Повтор не печатает status-строку и не входит в ленту: строка инструмента — ровно одна на вызов.
  assert.equal(h.out().split('Инструмент: Read').length - 1, 1, 'повтор продублировал строку инструмента');

  // Фаза сохраняется: повтор после tool_started не откатывает шаг на 'tool' и обновляет путь.
  h.hub.emit(toolStartedMessage('s1', 't1'));
  h.hub.emit(toolUseMessage('s1', 't1', 'Read', { input: { file_path: 'docs/notes.md' } }));
  assert.deepEqual(h.controller.snapshot().activity, { phase: 'running', toolName: 'Read', toolPath: 'docs/notes.md' }, 'повтор откатил фазу или не обновил путь');
  assert.equal(h.out().split('Инструмент: Read').length - 1, 1, 'повтор напечатал status-строку');

  // Чужой id: повтор не трогает текущий вызов (наследование по живому id не снимается).
  h.hub.emit(toolUseMessage('s1', 't2', 'Bash'));
  h.hub.emit(toolUseMessage('s1', 't1', 'Read', { input: { file_path: 'cli/README.md' } }));
  assert.deepEqual(h.controller.snapshot().activity, { phase: 'tool', toolName: 'Bash' }, 'повтор чужого id изменил текущий вызов');

  // Завершённый шаг: повтор не возвращает ни шаг, ни путь.
  h.hub.emit(toolResultMessage('s1', 't2', 'готово', false));
  h.hub.emit(toolUseMessage('s1', 't2', 'Bash'));
  assert.deepEqual(h.controller.snapshot().activity, { phase: 'completed', completedWith: 'ok' }, 'повтор оживил завершённый шаг');
});

test('CLI-W4-ACTIVITY доработка 00201d74: resync даёт путь буферному кадру и не регрессит его', async () => {
  const h = makeHarness({ historyResponses: [[], [
    { kind: 'tool_use', id: 't1', name: 'Read', isError: false, stages: [] },
  ]] });
  await h.controller.open(SETTINGS_SESSION);
  h.controller.flushBuffered();

  // Первый кадр живьём: шага с пути ещё нет.
  h.hub.emit(toolUseMessage('s1', 't1', 'Read', { input: {} }));
  assert.deepEqual(h.controller.snapshot().activity, { phase: 'tool', toolName: 'Read' }, 'первый кадр стал чем-то иным, чем шаг');

  // Второй кадр (с путём) буферизуется во время сверки: он опознан дублем по снимку,
  // но путь доходит до активности — ключ дедупа при этом не снимается.
  h.hub.emitReconnecting();
  h.hub.emitReconnected();
  h.hub.emit(toolUseMessage('s1', 't1', 'Read', { input: { file_path: 'cli/README.md' } }));
  await tick();
  assert.deepEqual(h.controller.snapshot().activity, { phase: 'tool', toolName: 'Read', toolPath: 'cli/README.md' }, 'буферный второй кадр не дал путь');

  // Буферный первый кадр (input {}) после названного пути его не стирает.
  h.hub.emitReconnecting();
  h.hub.emitReconnected();
  h.hub.emit(toolUseMessage('s1', 't1', 'Read', { input: {} }));
  await tick();
  assert.deepEqual(h.controller.snapshot().activity, { phase: 'tool', toolName: 'Read', toolPath: 'cli/README.md' }, 'сверка регрессила путь');

  // Ни один буферный повтор не печатал второй строки инструмента.
  assert.equal(h.out().split('Инструмент: Read').length - 1, 1, 'буферные повторы повторили строку инструмента');
});

test('CLI-W4-ACTIVITY доработка: пуш повторного tool_use публикует кадр с путём', async () => {
  const h = makeHarness();
  await h.controller.open(SETTINGS_SESSION);
  h.controller.flushBuffered();

  const frames: SessionSnapshot[] = [];
  const unsubscribe = h.controller.subscribe((frame) => { frames.push(frame); });
  try {
    h.hub.emit(toolUseMessage('s1', 't1', 'Read', { input: {} }));
    const feedBefore = h.controller.snapshot().feed.length;

    // Повтор того же id с заполненным input доходит до вида отдельным кадром: без
    // публикации на повтор TUI показывал бы шаг без пути до следующего события.
    h.hub.emit(toolUseMessage('s1', 't1', 'Read', { input: { file_path: 'cli/README.md' } }));
    assert.deepEqual(
      frames.at(-1)?.activity,
      { phase: 'tool', toolName: 'Read', toolPath: 'cli/README.md' },
      'повтор не дал кадра вида с путём',
    );
    // Ключ дедупа не снят: ни строки в ленте, ни второй status-строки.
    assert.equal(h.controller.snapshot().feed.length, feedBefore, 'повтор записал строку в ленту');
    assert.equal(h.out().split('Инструмент: Read').length - 1, 1, 'повтор продублировал строку инструмента');

    // Повтор без новых данных не плодит пустых кадров.
    const count = frames.length;
    h.hub.emit(toolUseMessage('s1', 't1', 'Read', { input: { file_path: 'cli/README.md' } }));
    assert.equal(frames.length, count, 'повтор без новых данных дал кадр');
  } finally {
    unsubscribe();
  }
});

test('CLI-W4-ACTIVITY доработка: буферный повтор tool_use публикует кадр до строки сверки', async () => {
  // В снимке сверки вызов уже есть: буферный повтор опознаётся дублем (а не новым
  // вызовом), поэтому сливается в шаг, а не печатает вторую строку инструмента.
  const h = makeHarness({ historyResponses: [[], [
    { kind: 'tool_use', id: 't1', name: 'Read', isError: false, stages: [] },
  ]] });
  await h.controller.open(SETTINGS_SESSION);
  h.controller.flushBuffered();

  // Живой первый кадр: шаг назван, пути ещё нет.
  h.hub.emit(toolUseMessage('s1', 't1', 'Read', { input: {} }));

  const frames: SessionSnapshot[] = [];
  const unsubscribe = h.controller.subscribe((frame) => { frames.push(frame); });
  try {
    // Сверка после reconnect: повтор с путём приходит в буфер и ждёт flushBuffered.
    h.hub.emitReconnecting();
    h.hub.emitReconnected();
    frames.length = 0;
    h.hub.emit(toolUseMessage('s1', 't1', 'Read', { input: { file_path: 'cli/README.md' } }));
    assert.equal(frames.length, 0, 'буферный повтор дал кадр до сверки');

    // Честный subscribe, а не jsvision-harness (тот сам двигает revision): кадр вида
    // обязан опубликовать контроллер.
    for (let i = 0; i < 50 && !frames.some((f) => f.activity?.toolPath === 'cli/README.md'); i += 1) await tick();

    const withPath = frames.filter((frame) => frame.activity?.toolPath === 'cli/README.md');
    assert.ok(withPath.length > 0, 'буферный повтор не дал кадра вида с путём');
    // Кадр слива приходит ДО итоговой строки сверки: иначе публикации на повтор нет,
    // и путь виден лишь потому, что следом напечатали другую строку.
    const standalone = withPath.some(
      (frame) => !frame.feed.some((line) => 'text' in line && line.text.includes('Лента сверена')),
    );
    assert.ok(standalone, 'кадр с путём пришёл только вместе со строкой сверки — повтор не опубликовал состояние');
    assert.equal(h.out().split('Инструмент: Read').length - 1, 1, 'буферный повтор продублировал строку инструмента');
  } finally {
    unsubscribe();
  }
});

test('CLI-W2-2 c2: reconnect гасит сохранённый результат, но пропускает ещё не сохранённый', async () => {
  const h = makeHarness({ historyResponses: [[], [
    { kind: 'tool_use', id: 't1', name: 'Bash', result: '', isError: false },
    { kind: 'tool_use', id: 't2', name: 'Bash', isError: false, stages: [] },
  ]] });
  await h.controller.open(SETTINGS_SESSION);
  h.controller.flushBuffered();
  const saved = toolResultMessage('s1', 't1', '', false);
  const pending = toolResultMessage('s1', 't2', 'сбой после снимка', true);
  h.hub.emit(toolUseMessage('s1', 't1', 'Bash'));
  h.hub.emit(saved);
  assert.equal(h.out().split('Инструмент завершён.').length - 1, 1);

  h.hub.emitReconnecting();
  h.hub.emitReconnected();
  h.hub.emit(saved);
  h.hub.emit(toolUseMessage('s1', 't2', 'Bash'));
  h.hub.emit(pending);
  await tick();

  assert.equal(h.historyReads(), 2, 'сверка не перечитала историю');
  assert.equal(h.out().split('Инструмент завершён.').length - 1, 1, 'буфер повторил сохранённый результат');
  assert.deepEqual(h.controller.snapshot().activity, { phase: 'completed', completedWith: 'error' });
  assert.ok(h.out().includes('Инструмент завершился ошибкой: сбой после снимка'));

  h.hub.emit(saved);
  assert.equal(h.out().split('Инструмент завершён.').length - 1, 1, 'поздний replay повторил сохранённый результат');
  assert.deepEqual(h.controller.snapshot().activity, { phase: 'completed', completedWith: 'error' });
});

test('CLI-W2-2 c2: смена чата, выход и удаление чата снимают его настройки и шаг', async () => {
  const h = makeHarness({ histories: new Map([['s1', []], ['s2', []]]) });
  await h.controller.open(SETTINGS_SESSION);
  h.controller.flushBuffered();
  h.hub.emit(startedMessage('s1', 'opus', 'plan'));
  h.hub.emit(toolUseMessage('s1', 't1', 'Bash'));
  assert.equal(h.controller.snapshot().activity?.phase, 'tool');

  // Открытие другого чата: его DTO ничего не говорит — значит, неизвестно.
  await h.controller.open({ id: 's2', name: 'Другой', projectId: null, status: 'active' });
  h.controller.flushBuffered();
  const after = h.controller.snapshot();
  assert.equal(after.sessionId, 's2');
  assert.equal(after.mode, null, 'режим прежнего чата остался в новом');
  assert.equal(after.personaId, null, 'собеседник прежнего чата остался в новом');
  assert.equal(after.model, null, 'модель прежнего чата осталась в новом');
  assert.equal(after.activity, null, 'шаг прежнего хода остался в новом');

  await h.controller.close();
  const closed = h.controller.snapshot();
  assert.equal(closed.sessionId, null);
  assert.equal(closed.mode, null, 'выход оставил режим');
  assert.equal(closed.personaId, null, 'выход оставил собеседника');
  assert.equal(closed.activity, null, 'выход оставил шаг');
});

test('CLI-W2-2 c2: settingsChanged применяет ответ без повторного open; чужой чат — false', async () => {
  const h = makeHarness();
  await h.controller.open(SETTINGS_SESSION);
  h.controller.flushBuffered();
  const joinsBefore = h.hub.count('join:');
  const readsBefore = h.historyReads();
  const revisionBefore = h.controller.snapshot().revision;
  const outBefore = h.out();

  const applied = h.controller.settingsChanged({ ...SETTINGS_SESSION, model: 'opus', mode: 'plan', personaId: 'per2' });
  assert.equal(applied, true, 'смена настроек своего чата не применилась');

  const view = h.controller.snapshot();
  assert.equal(view.model, 'opus');
  assert.equal(view.mode, 'plan', 'ответ смены не вошёл в вид');
  assert.equal(view.personaId, 'per2', 'ответ смены собеседника не вошёл в вид');
  // Смена настроек — не перечитка: тот же JoinSession, та же история, тот же текст ленты.
  assert.equal(h.hub.count('join:'), joinsBefore, 'смена настроек сделала второй JoinSession');
  assert.equal(h.historyReads(), readsBefore, 'смена настроек перечитала историю');
  assert.equal(h.out(), outBefore, 'смена настроек напечатала лишние строки');
  assert.ok(view.revision > revisionBefore, 'смена не подняла новый кадр вида');

  // Чужой или уже закрытый чат — не применяется: ответ older не подставляется в новый вид.
  assert.equal(h.controller.settingsChanged({ ...SETTINGS_SESSION, id: 'other', mode: 'bypass' }), false);
  assert.equal(h.controller.snapshot().mode, 'plan', 'чужой ответ изменил текущий вид');
});

test('CLI-TUI-5: поздняя сверка старого epoch не меняет снимок нового чата', async () => {
  // Живой сценарий: обрыв → reconnect (сверка s1 дошла до чтения истории и висит на
  // нём) → человек открывает другой чат → старая сверка доходит поздно. Её результат —
  // не новый вид: ни «Лента сверена», ни очередь прежнего чата в снимок не входят.
  let releaseHistory: (response: Response) => void = () => {};
  const lateHistory = new Promise<Response>((resolve) => { releaseHistory = resolve; });
  const historyGates = new Map<string, Promise<Response>>([['s1', lateHistory]]);
  const h = makeHarness({ historyGates, histories: new Map([['s1', []], ['s2', []]]) });
  const frames: SessionSnapshot[] = [];
  const off = h.controller.subscribe((snapshot) => { frames.push(snapshot); });

  // Открытие s1: та же ручка читается первым — его ответ отдаём сразу.
  const opening = h.controller.open(SESSION);
  await tick();
  releaseHistory(json([]));
  await opening;
  h.controller.flushBuffered();
  h.hub.emit({ type: 'pending_messages', sessionId: 's1', items: [queuedItem('m1', 'первое')] });
  const s1Frame = h.controller.snapshot();
  assert.equal(s1Frame.sessionId, 's1');
  assert.equal(s1Frame.pending.length, 1);

  // Следующая сверка s1 висит на чтении истории: её результат придёт после смены чата.
  let releaseLate: (response: Response) => void = () => {};
  const lateGate = new Promise<Response>((resolve) => { releaseLate = resolve; });
  historyGates.set('s1', lateGate);
  h.hub.emitReconnecting();
  h.hub.emitReconnected();
  await tick();

  // Смена чата: новое поколение, новый вид.
  // Лента принадлежит текущей сессии: её полный снимок s1 берётся здесь — ни одна из
  // этих строк (очередь s1, строки обрыва) не должна войти в снимок нового чата.
  const s1Feed = h.controller.snapshot().feed;
  assert.ok(s1Feed.length > 0, 'лента s1 пуста — пробе не на чем проверять');
  const OTHER: SessionDto = { id: 's2', name: 'Другой', projectId: null, status: 'active' };
  await h.controller.open(OTHER);
  h.controller.flushBuffered();
  const s2Frame = h.controller.snapshot();
  assert.equal(s2Frame.sessionId, 's2');
  assert.ok(s2Frame.epoch > s1Frame.epoch, 'поколение нового открытия не стало текущим');
  assert.deepEqual(
    s2Frame.feed.filter((line) => s1Feed.includes(line)),
    [],
    'лента прежнего чата осталась в снимке нового',
  );

  // Поздняя сверка старого поколения доходит и отбрасывается контроллером.
  releaseLate(json([{ kind: 'text', text: 'старая лента' }]));
  await tick();
  await tick();

  assert.ok(!h.out().includes('Лента сверена с историей'), 'старая сверка напечатала свой итог');
  const after = h.controller.snapshot();
  assert.equal(after.sessionId, 's2', 'старая сверка сменила чат в виде');
  assert.deepEqual(after.pending, [], 'очередь прежнего чата вошла в новый вид');
  assert.ok(
    !after.feed.some((line) => line.kind === 'print' && line.text.includes('Лента сверена')),
    'старая сверка вошла в ленту вида',
  );
  assert.ok(
    !frames.some((frame) => frame.feed.some((line) => line.kind === 'print' && line.text.includes('Лента сверена'))),
    'поздний кадр старого epoch дошёл до подписчиков',
  );
  off();
});
