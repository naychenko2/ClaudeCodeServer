// CLI-HL-3: headless-раннер — ход, вывод, коды, таймаут.
//
// Транспорт и REST подменены: проверяется поведение раннера, а не сети. Порядок живой
// ленты задаёт тест (status/text/result/exited-кадры через FakeHub), вызовы REST —
// фейковый fetch с записью «МЕТОД путь тело». Каждый исход — своим тестом.

import test from 'node:test';
import assert from 'node:assert/strict';
import { type Writable } from 'node:stream';

import { ApiClient, type FetchImpl } from '../src/api/client.ts';
import type { ParsedArgs } from '../src/args.ts';
import type { SessionDto } from '../src/api/types.ts';
import { type Session } from '../src/auth.ts';
import { type LiveMessage } from '../src/protocol/serverMessages.ts';
import { runHeadless, type HeadlessRun } from '../src/headless/run.ts';
import { EXIT_AUTH, EXIT_INTERRUPTED, EXIT_NEEDS_HUMAN, EXIT_OK, EXIT_REFUSED } from '../src/headless/exit-codes.ts';
import { FakeHub } from './helpers/fake-hub.ts';

type RunArgs = Extract<ParsedArgs, { kind: 'run' }>;

const SESSION: Session = { serverUrl: 'http://srv.test', username: 'u', token: 'Т', expiresAt: '2099-01-01T00:00:00Z', userId: null };
const CHAT: SessionDto = { id: 'c1', name: 'чат', projectId: null, status: 'active' };

function makeArgs(over: Partial<RunArgs> = {}): RunArgs {
  return {
    kind: 'run',
    serverUrl: null,
    projectId: null,
    chatId: null,
    personaId: null,
    text: 'привет',
    json: false,
    quiet: false,
    timeoutSec: null,
    mode: null,
    model: null,
    ...over,
  };
}

function json(payload: unknown): Response {
  return new Response(JSON.stringify(payload), { status: 200, headers: { 'content-type': 'application/json' } });
}

type HarnessOptions = {
  /** Ответ GET /api/chats/{id}; null — 404. */
  chat?: SessionDto | null;
  /** Ответ GET /api/projects. */
  projects?: unknown[];
  /** Ответ любой create-ручки (POST). */
  created?: SessionDto;
  /** Ответ любой PUT/POST ручки смены настроек. */
  updated?: SessionDto;
  /** Сбой любого REST-запроса: статус и текст. */
  apiFail?: { status: number; error: string };
  /** Задержка GET history: тест держит чтение открытым и ставит кадры в буфер открытого open. */
  historyGate?: Promise<Response>;
  /** Потолок ожидания кадра после прерывания: по умолчанию короткий; длинный — чтобы дождаться позднего кадра в пределах grace. */
  graceMs?: number;
};

type Harness = {
  run: (args: RunArgs) => Promise<HeadlessRun>;
  out: () => string;
  errs: () => string;
  hub: FakeHub;
  /** Записи «МЕТОД путь [тело]» по порядку. */
  fetchCalls: string[];
  /** Тело последнего create-запроса. */
  lastCreateBody: () => Record<string, unknown> | null;
  /** То же, что SIGINT для процесса. */
  sigint: () => void;
};

function makeHarness(options: HarnessOptions = {}): Harness {
  const hub = new FakeHub();
  const outBuf: string[] = [];
  const errBuf: string[] = [];
  const stdout = { write: (chunk: string) => { outBuf.push(String(chunk)); } } as unknown as Writable;
  const stderr = { write: (chunk: string) => { errBuf.push(String(chunk)); } } as unknown as Writable;
  const fetchCalls: string[] = [];
  const createBodies: Record<string, unknown>[] = [];
  let sigintHandler: (() => void) | null = null;

  const fetchImpl: FetchImpl = async (input, init) => {
    const url = new URL(String(input));
    const method = String((init as RequestInit | undefined)?.method ?? 'GET').toUpperCase();
    const body = (init as RequestInit | undefined)?.body !== undefined && (init as RequestInit | undefined)?.body !== null
      ? JSON.parse(String((init as RequestInit).body)) as Record<string, unknown>
      : null;
    const path = url.pathname;
    fetchCalls.push(`${method} ${path}${body !== null ? ` ${JSON.stringify(body)}` : ''}`);
    if (options.apiFail !== undefined) {
      return new Response(JSON.stringify({ error: options.apiFail.error }), {
        status: options.apiFail.status, headers: { 'content-type': 'application/json' },
      });
    }
    if (method === 'GET' && path === '/api/projects') return json(options.projects ?? [{ id: 'p1', name: 'Проект' }]);
    if (method === 'GET' && /^\/api\/chats\/[^/]+$/.test(path)) {
      const chat = options.chat === undefined ? CHAT : options.chat;
      return chat === null ? new Response(JSON.stringify({ error: 'нет такого чата' }), { status: 404, headers: { 'content-type': 'application/json' } }) : json(chat);
    }
    if (method === 'GET' && /\/history$/.test(path)) {
      if (options.historyGate !== undefined) return await options.historyGate;
      return json([]);
    }
    if (method === 'POST' && (/^\/api\/chats$/.test(path) || /^\/api\/projects\/[^/]+\/sessions$/.test(path) || /^\/api\/personas\/[^/]+\/chats$/.test(path))) {
      if (body !== null) createBodies.push(body);
      return json(options.created ?? CHAT);
    }
    if (method === 'PUT' || method === 'POST') return json(options.updated ?? CHAT);
    return json(null);
  };

  const deps = {
    api: new ApiClient('http://srv.test', fetchImpl),
    hub,
    stdout,
    stderr,
    onSigint: (handler: () => void) => { sigintHandler = handler; return () => { sigintHandler = null; }; },
    // Потолок ожидания после прерывания — короткий: тест не ждёт реальных 10 с.
    // Тестам, которым нужен поздний кадр в пределах grace, тест задаёт его сам.
    graceMs: options.graceMs ?? 50,
  };
  // Тот же вывод, что делает runHeadlessMain: строка --json пишется после прогона.
  const run = async (args: RunArgs): Promise<HeadlessRun> => {
    const r = await runHeadless(args, SESSION, deps);
    if (args.json === true && r.jsonLine !== null) stdout.write(`${r.jsonLine}\n`);
    return r;
  };

  return {
    run,
    out: () => outBuf.join(''),
    errs: () => errBuf.join(''),
    hub,
    fetchCalls,
    lastCreateBody: () => createBodies.length > 0 ? createBodies[createBodies.length - 1]! : null,
    sigint: () => { sigintHandler?.(); },
  };
}

/** Ждать, пока раннер дойдёт до отправки: прогон асинхронный, порядок задаёт этот ожидатель. */
async function waitSend(hub: FakeHub): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (hub.calls.some((call) => call.startsWith('send:'))) return;
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  throw new Error('send не дошёл до хаба');
}

/** Дождаться, пока раннер снимет SIGINT (после этого его промис завершится сам). */
async function waitSettled(h: Harness): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (h.hub.calls.some((call) => call === 'stop')) return;
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  throw new Error('раннер не завершил прогон');
}

/** Дождаться записи в хабе или в REST-журнале: порядок постановки задаёт этот ожидатель. */
async function waitCall(h: Harness, needle: string): Promise<void> {
  for (let i = 0; i < 500; i++) {
    if (h.hub.calls.some((call) => call.startsWith(needle)) || h.fetchCalls.some((call) => call.startsWith(needle))) return;
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  throw new Error(`${needle}: прогон не дошёл до этого вызова`);
}

const statusMsg = (sessionId: string, value: string): LiveMessage =>
  ({ type: 'status_changed', sessionId, status: value, lastMessage: null, messageCount: 0 });
const textDelta = (sessionId: string, text: string): LiveMessage => ({ type: 'text_delta', sessionId, text });
const resultMsg = (sessionId: string, subtype: string, durationMs: number): LiveMessage => ({
  type: 'result', sessionId, subtype, durationMs, numTurns: 1, usage: null,
  totalCostUsd: null, apiErrorStatus: null, permissionDenials: null, contextTokens: null,
  usageModel: null, durationApiMs: null, promptCache: null, upstreamProvider: null, upstreamModel: null,
});
const exitedMsg = (sessionId: string): LiveMessage => ({ type: 'exited', sessionId });
const chatDeletedMsg = (sessionId: string): LiveMessage => ({ type: 'chat_deleted', sessionId });
const permissionMsg = (sessionId: string, requestId: string): LiveMessage =>
  ({ type: 'permission_request', sessionId, requestId, toolName: 'Bash', toolInput: { command: 'ls' } });

/** Держать ответ истории открытым: кадры, поставленные в это окно, разбирает flushBuffered. */
function makeGate(): { promise: Promise<Response>; release: () => void } {
  let release: () => void = () => {};
  const promise = new Promise<Response>((resolve) => { release = () => resolve(json([])); });
  return { promise, release };
}

/** Дождаться, пока раннер дойдёт до снятия прогона (leave+stop). */
async function waitLeave(h: Harness): Promise<void> {
  for (let i = 0; i < 500; i++) {
    if (h.hub.calls.some((call) => call.startsWith('leave:'))) return;
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  throw new Error('раннер не дошёл до закрытия канала');
}

// ── c1: успешный ход и --json ───────────────────────────────────────────────────

test('успешный ход: код 0, stdout — только текст ответа, служебное — в stderr', async () => {
  const h = makeHarness();
  const p = h.run(makeArgs());
  await waitSend(h.hub);
  h.hub.emit(statusMsg('c1', 'working'));
  h.hub.emit(textDelta('c1', 'первая часть'));
  h.hub.emit(textDelta('c1', ' и вторая'));
  h.hub.emit(resultMsg('c1', 'success', 1234));
  const r = await p;

  assert.equal(r.code, EXIT_OK);
  assert.equal(h.out(), 'первая часть и вторая\n');
  // Эхо реплики, статусы и итог — служебное, оно в stderr.
  assert.ok(h.errs().includes('Вы: привет'));
  assert.ok(h.errs().includes('Итог: success'));
  assert.ok(!h.out().includes('Итог'));
  assert.ok(!h.out().includes('Вы:'));
});

test('--json: ровно одна строка итога; text/result/outcome/durationMs в ней', async () => {
  const h = makeHarness();
  const p = h.run(makeArgs({ json: true }));
  await waitSend(h.hub);
  h.hub.emit(textDelta('c1', 'ответ'));
  h.hub.emit(resultMsg('c1', 'success', 1234));
  const r = await p;

  assert.equal(r.code, EXIT_OK);
  const lines = h.out().split('\n');
  assert.equal(lines.length, 2); // строка JSON + перевод строки
  const payload = JSON.parse(lines[0]!) as Record<string, unknown>;
  assert.equal(payload.chatId, 'c1');
  assert.equal(payload.text, 'ответ');
  assert.equal(payload.result, 'success');
  assert.equal(payload.outcome, 'success');
  assert.equal(payload.durationMs, 1234);
  // Отдельного id процесса терминальный кадр не несёт — поля в строке нет.
  assert.ok(!('sessionId' in payload));
});

// ── c2: каждый исход — своим тестом ────────────────────────────────────────────

test('result subtype error: код 2', async () => {
  const h = makeHarness();
  const p = h.run(makeArgs());
  await waitSend(h.hub);
  h.hub.emit(textDelta('c1', 'не вышло'));
  h.hub.emit(resultMsg('c1', 'error', 100));
  const r = await p;
  assert.equal(r.code, EXIT_REFUSED);
  assert.equal(h.out(), 'не вышло\n');
});

test('висящий ход при --timeout: код 3, Interrupt отправлен', async () => {
  const h = makeHarness();
  const p = h.run(makeArgs({ timeoutSec: 1 }));
  await waitSend(h.hub);
  // Ни терминального кадра, ни ответа на Interrupt: grace-таймер (50 мс) закрывает прогон.
  const r = await p;
  assert.equal(r.code, EXIT_INTERRUPTED);
  assert.ok(h.hub.calls.some((call) => call.startsWith('interrupt:')), 'раннер прервал висящий ход');
});

test('exited без Interrupt: код 2', async () => {
  const h = makeHarness();
  const p = h.run(makeArgs());
  await waitSend(h.hub);
  h.hub.emit(exitedMsg('c1'));
  const r = await p;
  assert.equal(r.code, EXIT_REFUSED);
});

// Чат удалён на сервере: ход снят, и onTurnEnd для него не придёт никогда (контракт HL-2).
// Без правки раннер ждёт терминальный кадр, которого не будет: прогон не завершается, и
// тест краснеет именно над этим — раннер гасит прогон как незавершённый (проверено на
// копии дерева: без chatClosed здесь 'Promise resolution is still pending').
test('чат удалён в середине хода: код 2, прогон завершился, строка об этом одна', async () => {
  const h = makeHarness();
  const p = h.run(makeArgs({ chatId: 'c1' }));
  await waitSend(h.hub);
  h.hub.emit(chatDeletedMsg('c1'));
  const r = await p;
  assert.equal(r.code, EXIT_REFUSED);
  // Строка раннера об удалении — ровно одна, она же единственная точка выхода прогона.
  const lines = h.errs().split('\n').filter((line) => line.includes('Чат удалён'));
  assert.equal(lines.length, 1);
  assert.ok(lines[0]!.startsWith('! '));
  // Исход прогона один; серверного терминального кадра не было — поле 'outcome' пустое.
  assert.equal(r.envelope?.result, 'error');
  assert.equal(r.envelope?.outcome, null);
});

// Соединение закрыто окончательно: терминального кадра этого хода больше не будет —
// прогон не ждёт его до таймера, а честно отказывает работу (2) сразу.
test('закрытый канал во время хода: код 2 без ожидания таймера', async () => {
  const h = makeHarness();
  const p = h.run(makeArgs());
  await waitSend(h.hub);
  h.hub.emitClose();
  const r = await p;
  assert.equal(r.code, EXIT_REFUSED);
  assert.equal(r.envelope?.result, 'error');
  assert.equal(r.envelope?.outcome, 'connection-closed');
});

test('сбой REST (не 401): код 2', async () => {
  // Сбой подготовки — не авторизация: любой статус, кроме 401, это отказ работы.
  const h = makeHarness({ apiFail: { status: 500, error: 'сервер не читается' } });
  const r = await h.run(makeArgs());
  assert.equal(r.code, EXIT_REFUSED);
  assert.ok(h.errs().includes('сервер не читается'));
});

test('401 в REST: код 4 (нужен вход)', async () => {
  const h = makeHarness({ apiFail: { status: 401, error: 'токен отозван' } });
  const r = await h.run(makeArgs());
  assert.equal(r.code, EXIT_AUTH);
});

test('onInteractionRequired: Interrupt и код 5', async () => {
  const h = makeHarness();
  const p = h.run(makeArgs());
  await waitSend(h.hub);
  h.hub.emit(statusMsg('c1', 'waiting'));
  h.hub.emit(permissionMsg('c1', 'r1'));
  const r = await p;
  assert.equal(r.code, EXIT_NEEDS_HUMAN);
  assert.ok(h.hub.calls.some((call) => call.startsWith('interrupt:')), 'ход прерван: ответа headless дать не может');
  // Карточки разрешения нет: RespondPermission не уходил (R-CLI-HL-2).
  assert.ok(!h.hub.calls.some((call) => call.startsWith('perm:')));
});

// ── c3: выбор чата ─────────────────────────────────────────────────────────────

test('--chat: GET существующего чата, без create', async () => {
  const h = makeHarness();
  const p = h.run(makeArgs({ chatId: 'c1' }));
  await waitSend(h.hub);
  h.hub.emit(resultMsg('c1', 'success', 10));
  const r = await p;
  assert.equal(r.code, EXIT_OK);
  assert.ok(h.fetchCalls.some((call) => call === 'GET /api/chats/c1'));
  assert.ok(!h.fetchCalls.some((call) => call.startsWith('POST /api/chats')));
});

test('без --chat: POST нового чата с model/mode/personaId из флагов', async () => {
  const h = makeHarness();
  const p = h.run(makeArgs({ model: 'm1', mode: 'plan', personaId: 'p9' }));
  await waitSend(h.hub);
  h.hub.emit(resultMsg('c1', 'success', 10));
  const r = await p;
  assert.equal(r.code, EXIT_OK);
  // Собеседник — в пути create-ручки (POST /api/personas/{id}/chats), модель и режим — в теле.
  assert.ok(h.fetchCalls.some((call) => call.startsWith('POST /api/personas/p9/chats')));
  const body = h.lastCreateBody();
  assert.equal(body?.model, 'm1');
  assert.equal(body?.mode, 'plan');
});

test('--project по имени: POST проектной сессии резолвленному id', async () => {
  const h = makeHarness({ projects: [{ id: 'p1', name: 'Проект' }] });
  const p = h.run(makeArgs({ projectId: 'проект' }));
  await waitSend(h.hub);
  h.hub.emit(resultMsg('c1', 'success', 10));
  const r = await p;
  assert.equal(r.code, EXIT_OK);
  assert.ok(h.fetchCalls.includes('GET /api/projects'));
  assert.ok(h.fetchCalls.some((call) => call.startsWith('POST /api/projects/p1/sessions')));
});

// --project принимает и id: сверка по id идёт раньше имени. Здесь то же значение, что
// id одного проекта, совпадает с именем другого — и выбран должен быть тот, чей id.
// Мутация «убрать сверку по id» краснит этот тест: ушёл бы p2, названный 'p1'.
test('--project по id: выбран проект с этим id, а не проект с таким именем', async () => {
  const h = makeHarness({ projects: [{ id: 'p1', name: 'Альфа' }, { id: 'p2', name: 'p1' }] });
  const p = h.run(makeArgs({ projectId: 'p1' }));
  await waitSend(h.hub);
  h.hub.emit(resultMsg('c1', 'success', 10));
  const r = await p;
  assert.equal(r.code, EXIT_OK);
  assert.ok(h.fetchCalls.some((call) => call.startsWith('POST /api/projects/p1/sessions')));
  assert.ok(!h.fetchCalls.some((call) => call.startsWith('POST /api/projects/p2/')));
});

test('занятый чат: код 2, send не уходил', async () => {
  // Занятость открытого чата говорит status_changed — как после JoinSession на проде.
  // Чтение истории держится гейтом: кадр ставится в буфер открытого open и разбирается
  // flushBuffered — раньше, чем раннер доходит до отправки.
  let releaseHistory: () => void = () => {};
  const gate = new Promise<Response>((resolve) => { releaseHistory = () => resolve(json([])); });
  const h = makeHarness({ historyGate: gate });
  const p = h.run(makeArgs({ chatId: 'c1' }));
  for (let i = 0; i < 200 && !h.fetchCalls.some((call) => /history$/.test(call)); i++) {
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  h.hub.emit(statusMsg('c1', 'working'));
  releaseHistory();
  const r = await p;
  assert.equal(r.code, EXIT_REFUSED);
  assert.ok(!h.hub.calls.some((call) => call.startsWith('send:')));
});

// ── c4: чистота потоков ─────────────────────────────────────────────────────────

test('--quiet: stdout пуст, служебное остаётся в stderr', async () => {
  const h = makeHarness();
  const p = h.run(makeArgs({ quiet: true }));
  await waitSend(h.hub);
  h.hub.emit(textDelta('c1', 'ответ'));
  h.hub.emit(resultMsg('c1', 'success', 10));
  const r = await p;
  assert.equal(r.code, EXIT_OK);
  assert.equal(h.out(), '');
  assert.ok(h.errs().includes('Итог: success'));
});

test('ни ANSI в stdout, ни в stderr — ни в одном сценарии', async () => {
  const h = makeHarness();
  const p = h.run(makeArgs());
  await waitSend(h.hub);
  // Содержимое ответа с управляющими последовательностями: они не должны пройти в потоки.
  h.hub.emit(textDelta('c1', 'текст[1m [31m'));
  h.hub.emit(resultMsg('c1', 'success', 10));
  const r = await p;
  assert.equal(r.code, EXIT_OK);
  assert.ok(!h.out().includes('\x1b'));
  assert.ok(!h.errs().includes('\x1b'));
});

test('--json: ровно одна строка в stdout, служебное — в stderr', async () => {
  const h = makeHarness();
  const p = h.run(makeArgs({ json: true }));
  await waitSend(h.hub);
  h.hub.emit(textDelta('c1', 'ответ'));
  h.hub.emit(resultMsg('c1', 'success', 10));
  const r = await p;
  assert.equal(r.code, EXIT_OK);
  const outLines = h.out().split('\n').filter((line) => line !== '');
  assert.equal(outLines.length, 1);
  JSON.parse(outLines[0]!);
  assert.ok(h.errs().includes('Итог: success'));
});

// ── конкурентность: ровно один исход ───────────────────────────────────────────

// Гонка «result+таймер» принимала оба исхода (0||3, success||timeout) и ничего не ловила:
// снятие settled в finish() оставляло набор зелёным. Здесь — детерминированная постановка:
// таймер сработал раньше кадра, поздний result пришёл в пределах grace. Прогон остановил
// таймер: его код и его исход раннера ('timeout'), а серверный кадр остаётся в 'outcome'
// как есть. Мутация «убрать stoppedByTimer из таймера» краснит этот тест: поздний кадр
// дал бы 0/'success' вместо честных 3/'timeout'.
test('таймер раньше кадра: поздний result в пределах grace не меняет исход', async () => {
  // grace — длинный (10 с), как в бою: раннер обязан дождаться позднего кадра и не закрыть
  // прогон раньше времени по короткому тестовому grace.
  const h = makeHarness({ graceMs: 10_000 });
  const p = h.run(makeArgs({ timeoutSec: 1 }));
  await waitSend(h.hub);
  // Кадр приходит после таймера (1 с) и раньше конца grace (11 с): он дошёл, но исход уже решён таймером.
  await new Promise((resolve) => setTimeout(resolve, 1100));
  h.hub.emit(resultMsg('c1', 'success', 900));
  const r = await p;
  assert.equal(r.code, EXIT_INTERRUPTED);
  assert.equal(r.envelope?.result, 'timeout');
  assert.equal(r.envelope?.outcome, 'success');
  assert.ok(h.hub.calls.some((call) => call.startsWith('interrupt:')), 'таймер прервал висящий ход');
});

test('SIGINT: Interrupt и код 3; второй SIGINT не меняет исход', async () => {
  const h = makeHarness();
  const p = h.run(makeArgs());
  await waitSend(h.hub);
  h.sigint();
  h.sigint();
  await waitSettled(h);
  const r = await p;
  assert.equal(r.code, EXIT_INTERRUPTED);
  assert.ok(h.hub.calls.some((call) => call.startsWith('interrupt:')));
});

// Раннер принимает только терминальные кадры своего хода: сверка с seq0, взятым до
// отправки. Постановка — окно моего невернувшегося send: чат был занят чужим ходом
// (виден в буфере открытого open), тот освободился, и мой seq0 — тот же номер 1.
// Задержанный ответ хаба держит send до того, как реестр поднимется моим enter'ом:
// поздний exited чужого хода приходит, когда реестр ещё на 1, — его номер равен моему.
// Именно exited: result с subtype 'error' без наблюдаемого хода отсекает сам контроллер
// (тот же guard observedTurn, что у печати «Итог»), а exited он отдаёт шву всегда.
// Мутация «< вместо <=» краснит этот тест: раннер принял бы чужой конец хода и
// закрыл прогон 2/'error' до своей отправки.
test('чужой seq: терминальный кадр с номером не позже моего прогон не закрывает', async () => {
  let releaseHistory: () => void = () => {};
  const historyGate = new Promise<Response>((resolve) => { releaseHistory = () => resolve(json([])); });
  let releaseSend: () => void = () => {};
  const h = makeHarness({ historyGate });
  h.hub.sendGates.push(new Promise<void>((resolve) => { releaseSend = resolve; }));
  const p = h.run(makeArgs({ chatId: 'c1' }));
  await waitCall(h, 'GET /api/chats/c1/history');
  // Чужой ход — в буфере открытого open: начался и закончился до моей отправки.
  h.hub.emit(statusMsg('c1', 'working'));
  h.hub.emit(statusMsg('c1', 'active'));
  releaseHistory();
  await waitCall(h, 'send:c1:'); // моя отправка ушла, ответа нет: реестр ещё на 1, и seq0 был 1
  h.hub.emit(exitedMsg('c1')); // поздний терминальный кадр чужого хода: его номер — тоже 1
  releaseSend();
  // Мой ход идёт и заканчивается своим кадром: он и решает прогон.
  // Ждём эха своей реплики в stderr: это момент, когда send вернулся и ход зарегистрирован.
  let echoed = false;
  for (let i = 0; i < 500 && !echoed; i++) {
    echoed = h.errs().includes('Вы: привет');
    if (!echoed) await new Promise((resolve) => setTimeout(resolve, 1));
  }
  if (!echoed) throw new Error('эхо отправки не появился');
  h.hub.emit(textDelta('c1', 'мой ответ'));
  h.hub.emit(resultMsg('c1', 'success', 10));
  const r = await p;
  assert.equal(r.code, EXIT_OK);
  assert.equal(r.envelope?.result, 'success');
  assert.equal(h.out(), 'мой ответ\n'); // текст прогона — только мой; чужой ход ничего не добавил
});

// Мутация «снять флаг settled» краснеет здесь (проверяется на копии дерева): без
// guard'а поздний SIGINT поднял бы stoppedBySignal и перетёр уже решённый прогон 0 → 3.
// «Таймер раньше кадра» проверяет то же свойство со стороны таймера: один исход при
// двух источниках завершения.
test('settled: сигнал, пришедший вместе с итогом, не даёт второго исхода', async () => {
  const h = makeHarness();
  const p = h.run(makeArgs());
  await waitSend(h.hub);
  // Оба события — в одном тике: кто бы ни дошёл первым, прогон один и код один.
  h.hub.emit(resultMsg('c1', 'success', 10));
  h.sigint();
  const r = await p;
  assert.equal(r.code, EXIT_OK);
});

// Регрессия: decide() снимает таймеры — догнавший конец хода не перетерает исход.
// Эта же постановка — вторая из пары «кто победил»: здесь кадр победил заранее, и
// исход — кадра (0/'success'), таймер до него не доходит.
test('таймер, догнавший уже решённый прогон, не даёт второго исхода', async () => {
  const h = makeHarness();
  const p = h.run(makeArgs({ timeoutSec: 1 }));
  await waitSend(h.hub);
  h.hub.emit(resultMsg('c1', 'success', 10)); // ход закрыт задолго до таймера
  const r = await p;
  assert.equal(r.code, EXIT_OK);
  assert.equal(r.envelope?.result, 'success');
});

// ── единственный исход: повторы, порядок, неизменность принятого ────────────────

// Повтор терминального кадра того же хода (двойная доставка, replay после reconnect):
// guard finalizedSeq в контроллере снимает и строку «Итог:», и второй onTurnEnd.
// Кадры — в буфере открытого open (после терминального live-кадра контроллер сам
// буферит дошедшее до перечитки истории, поэтому повтор ставится здесь же).
// Мутация «убрать guard в ветке result» краснит здесь: появилась бы вторая строка «Итог:».
test('повтор result того же хода: строка «Итог» — одна', async () => {
  const gate = makeGate();
  const h = makeHarness({ historyGate: gate.promise });
  const p = h.run(makeArgs({ chatId: 'c1' }));
  await waitCall(h, 'GET /api/chats/c1/history');
  h.hub.emit(statusMsg('c1', 'working')); // чат был занят: ход зарегистрирован
  h.hub.emit(resultMsg('c1', 'success', 10));
  h.hub.emit(resultMsg('c1', 'success', 10)); // повтор того же кадра: исхода не меняет
  gate.release();
  const r = await p;
  assert.equal(r.code, EXIT_OK);
  assert.equal(r.envelope?.result, 'success');
  assert.equal(r.envelope?.outcome, 'success');
  assert.equal(h.errs().split('\n').filter((line) => line.includes('Итог:')).length, 1);
});

// result после exited того же seq: exited закрыл ход (без прерывания — это отказ 2),
// поздний терминальный кадр того же номера исхода не меняет и своей строки не печатает.
// Мутация «убрать guard в ветке result» краснит здесь: появились бы «Итог: success»
// и 'outcome': 'success' вместо честного 'no-interrupt'.
test('result после exited того же хода: принятого исхода не меняет', async () => {
  const gate = makeGate();
  const h = makeHarness({ historyGate: gate.promise });
  const p = h.run(makeArgs({ chatId: 'c1' }));
  await waitCall(h, 'GET /api/chats/c1/history');
  h.hub.emit(statusMsg('c1', 'working'));
  h.hub.emit(exitedMsg('c1'));
  h.hub.emit(resultMsg('c1', 'success', 10));
  gate.release();
  const r = await p;
  assert.equal(r.code, EXIT_REFUSED);
  assert.equal(r.envelope?.result, 'error');
  assert.equal(r.envelope?.outcome, 'no-interrupt');
  assert.ok(!h.errs().includes('Итог:'), `исход закрытого хода заявлен второй раз: ${h.errs()}`);
});

// Итог и интерактив в одном разбираемом пакете: чат был занят чужим ходом, его
// терминальный кадр и запрос разрешения пришли в окно открытого open и разбираются
// одним flushBuffered. Первый решённый исход остаётся: поздний запрос не превращает
// успех в 5 и не зовёт Interrupt уже закрытого хода.
// Мутация «разрешить decide() перетирать решение» или прежний послецловый branch
// («if (interaction !== null) → 5») краснит здесь: стало бы 5/'needs-human'.
test('result и разрешение в одном пакете буфера: принятый исход не меняется на 5', async () => {
  const gate = makeGate();
  const h = makeHarness({ historyGate: gate.promise });
  const p = h.run(makeArgs({ chatId: 'c1' }));
  await waitCall(h, 'GET /api/chats/c1/history');
  // Порядок живой ленты чата, который был занят при входе: ход, его итог, запрос разрешения.
  h.hub.emit(statusMsg('c1', 'working'));
  h.hub.emit(resultMsg('c1', 'success', 10));
  h.hub.emit(permissionMsg('c1', 'r1'));
  gate.release();
  const r = await p;
  assert.equal(r.code, EXIT_OK);
  assert.equal(r.envelope?.result, 'success');
  assert.ok(!h.hub.calls.some((call) => call.startsWith('interrupt:')), 'хода нет — прерывать нечего');
});

// Два chat_deleted в буфере и кадр после удаления: разбор буфера сверяет чат ПОСЛЕ
// каждого кадра — второй кадр мёртвой сессии не печатается, «Чат удалён.» остаётся
// одной строкой, а текст, пришедший после удаления, в прогон не входит.
// Мутация «убрать сверку sessionId в flushBuffered» краснит здесь: появилась бы вторая
// строка «Чат удалён.», а 'после удаления' дописался бы к ответу.
// Пустой positional (или один «--» без текста): headless-запроса нет — отказа хватает
// до всякого хода: send не уходил, терминального кадра здесь уже не ждут.
test('пустой текст: код 2, send не уходил', async () => {
  const h = makeHarness();
  const r = await h.run(makeArgs({ text: '' }));
  assert.equal(r.code, EXIT_REFUSED);
  assert.equal(r.envelope?.result, 'refused');
  assert.ok(!h.hub.calls.some((call) => call.startsWith('send:')));
});

// Сырой текст исключения, который раннер пишет в stderr напрямую (сбой подготовки или
// сбой хода — один textOfError), проходит ту же санитизацию, что и строки рендерера.
// Мутация «вернуть textOfError без sanitizeForTerminal» краснит здесь: в stderr остался бы \x1b.
test('ANSI в тексте отказа API не попадает ни в один поток', async () => {
  const h = makeHarness({ apiFail: { status: 500, error: 'сбой\x1b[31m\x00сервера' } });
  const r = await h.run(makeArgs({ json: true }));
  assert.equal(r.code, EXIT_REFUSED);
  assert.ok(h.errs().includes('сбой'), `stderr не сказал об отказе: ${h.errs()}`);
  assert.ok(!h.errs().includes('\x1b'), 'в stderr headless-отказа появилась ANSI-последовательность');
  assert.ok(!h.errs().includes('\x00'), 'в stderr headless-отказа остался управляющий символ');
  // Отказа нет ни в --json-строке, ни в тексте ответа: stdout пуст.
  assert.equal(h.out(), '');
});

// ── границы остановки: молчащая отправка, молчание снятия, Ctrl+C до хода ─────────

// --timeout ограничивает и молчание отправки: ответа на SendMessage нет — своего хода
// ещё нет, поэтому Interrupt не зовётся, а прогон заканчивается по таймеру (3/'timeout').
// Мутация «ставить таймер после ответа send» (прежнее место) краснит здесь: раннер ждал
// бы ответа без конца, и тест упал бы по таймауту прогона.
test('--timeout в молчании отправки: 3 без Interrupt', async () => {
  const h = makeHarness();
  const never = new Promise<void>(() => { /* ответа на send нет никогда */ });
  h.hub.sendGates.push(never);
  const p = h.run(makeArgs({ timeoutSec: 1 }));
  await waitSend(h.hub);
  const r = await p;
  assert.equal(r.code, EXIT_INTERRUPTED);
  assert.equal(r.envelope?.result, 'timeout');
  // До регистрации хода Interrupt не зовётся: его вызов дал бы и строку контроллера
  // «Ход не идёт: прерывать нечего.» — шум вместо отказа. Мутация «звать Interrupt
  // в таймере всегда» краснит именно на этой строке.
  assert.ok(!h.hub.calls.some((call) => call.startsWith('interrupt:')), 'хода нет — прерывать нечего');
  assert.ok(!h.errs().includes('Ход не идёт'), ` Interrupt ушёл в несуществующий ход: ${h.errs()}`);
});

// Ctrl+C в ожидании ответа send: ожидание снимается сразу (3), а Interrupt не уходит —
// до регистрации хода за этот ход ещё ничего не уходило, и «Ход не идёт: прерывать
// нечего» в не-терминальный вывод было бы шумом вместо отказа.
// Мутация «звать Interrupt на первом Ctrl+C всегда» краснит здесь: появился бы interrupt:.
test('Ctrl+C в ожидании send: 3 без Interrupt, прогон завершился', async () => {
  const h = makeHarness();
  const never = new Promise<void>(() => { /* ответа на send нет никогда */ });
  h.hub.sendGates.push(never);
  const p = h.run(makeArgs());
  await waitSend(h.hub);
  h.sigint();
  const r = await p;
  assert.equal(r.code, EXIT_INTERRUPTED);
  assert.equal(r.envelope?.result, 'interrupted');
  assert.ok(!h.hub.calls.some((call) => call.startsWith('interrupt:')), 'хода нет — прерывать нечего');
  assert.ok(!h.errs().includes('Ход не идёт'), `Interrupt ушёл в несуществующий ход: ${h.errs()}`);
});

// Закрытый канал до отправки (соединение умерло между open и send): это отказ работы (2),
// а не остановка прогона (3) и не «отправки не было» — ожидания терминального кадра здесь нет.
test('закрытый канал до отправки: код 2', async () => {
  const h = makeHarness();
  const p = h.run(makeArgs());
  // Ждём входа в чат: он идёт после того, как раннер подписался на onClose, — иначе
  // закрытие канала пришло бы раньше подписки и прогон его бы не увидел.
  await waitCall(h, 'join:c1');
  h.hub.emitClose();
  const r = await p;
  assert.equal(r.code, EXIT_REFUSED);
  assert.equal(r.envelope?.result, 'error');
  assert.equal(r.envelope?.outcome, 'connection-closed');
});

// Молчащий LeaveSession не держит прогон: снятие (cleanup) имеет свой порог, и прогон
// возвращается с уже решённым исходом. Мутация «ждать controller.close() без порога»
// краснит здесь: run никогда не завершился бы (leave открыт навсегда).
test('молчащий LeaveSession: прогон завершился с решённым исходом', async () => {
  const h = makeHarness();
  h.hub.leaveGates.set('c1', new Promise<void>(() => { /* LeaveSession не отвечает */ }));
  const p = h.run(makeArgs({ chatId: 'c1' }));
  await waitSend(h.hub);
  h.hub.emit(resultMsg('c1', 'success', 10));
  await waitLeave(h);
  const r = await p;
  assert.equal(r.code, EXIT_OK);
  assert.equal(r.envelope?.result, 'success');
});

test('буфер после chat_deleted: чужих кадров и повтора удаления нет', async () => {
  const gate = makeGate();
  const h = makeHarness({ historyGate: gate.promise });
  const p = h.run(makeArgs({ chatId: 'c1' }));
  await waitCall(h, 'GET /api/chats/c1/history');
  h.hub.emit(textDelta('c1', 'до удаления'));
  h.hub.emit(chatDeletedMsg('c1'));
  h.hub.emit(chatDeletedMsg('c1'));
  h.hub.emit(textDelta('c1', 'после удаления'));
  gate.release();
  const r = await p;
  assert.equal(r.code, EXIT_REFUSED);
  assert.equal(r.envelope?.result, 'error');
  // Строка об удалении — по одной от контроллера и от раннера: второй chat_deleted не разбирается.
  assert.equal(h.errs().split('\n').filter((line) => line.includes('Чат удалён.')).length, 1);
  assert.equal(h.errs().split('\n').filter((line) => line.includes('Чат удалён:')).length, 1);
  // Кадр, пришедший после удаления, в прогон не входит (ленту мёртвой сессии контроллер
  // снимает сам — «до удаления» здесь не assertion: это снятое, а не проверяемое).
  assert.ok(!h.out().includes('после удаления'), `в выводе текст мёртвой сессии: ${h.out()}`);
});
