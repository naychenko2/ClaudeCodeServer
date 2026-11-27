// S4: восстановление связи и честная работа рядом со вторым клиентом.
//
// Транспорт и REST подменены: проверяется последовательность контроллера — JoinSession →
// полный history → замена снимка → разбор live-буфера, поколения сверки (connectionEpoch),
// single-flight, переживание reconnect очередью разрешений и выход без остановки хода.

import test from 'node:test';
import assert from 'node:assert/strict';
import type { Writable } from 'node:stream';

import { ApiClient, type FetchImpl } from '../src/api/client.ts';
import type { SessionDto } from '../src/api/types.ts';
import type { LiveMessage, PendingMessage } from '../src/protocol/serverMessages.ts';
import type { StoredMessage } from '../src/protocol/storedMessages.ts';
import { ChatSessionController, type LiveSessionEvents } from '../src/session/controller.ts';
import { ContextStore } from '../src/terminal/commands.ts';
import { TerminalRenderer } from '../src/terminal/renderer.ts';
import { FakeHub } from './helpers/fake-hub.ts';

type Harness = {
  controller: ChatSessionController;
  hub: FakeHub;
  out: () => string;
  errs: () => string;
};

function makeHarness(fetchImpl: FetchImpl, events: LiveSessionEvents = {}): Harness {
  const outLines: string[] = [];
  const errLines: string[] = [];
  const renderer = new TerminalRenderer(
    { write: (chunk: string) => { outLines.push(String(chunk)); } } as unknown as Writable,
    { write: (chunk: string) => { errLines.push(String(chunk)); } } as unknown as Writable,
  );
  const hub = new FakeHub();
  const controller = new ChatSessionController({
    api: new ApiClient('http://srv.test', fetchImpl),
    token: 'Т',
    hub,
    renderer,
    events,
  });
  return { controller, hub, out: () => outLines.join(''), errs: () => errLines.join('') };
}

const SESSION: SessionDto = { id: 's1', name: 'Чат', projectId: null, status: 'active' };

function json(payload: unknown): Response {
  return new Response(JSON.stringify(payload), { status: 200, headers: { 'content-type': 'application/json' } });
}

function isHistoryRequest(input: unknown): boolean {
  return String(input).endsWith('/history');
}

/** Дать цепочкам промисов (join → history → flush) завершиться до проверки. */
async function settle(rounds = 6): Promise<void> {
  for (let index = 0; index < rounds; index++) await new Promise<void>((resolve) => { setImmediate(resolve); });
}

function status(sessionId: string, value: string): LiveMessage {
  return { type: 'status_changed', sessionId, status: value, lastMessage: null, messageCount: 0 };
}

function permission(requestId: string): LiveMessage {
  return { type: 'permission_request', sessionId: 's1', requestId, toolName: 'Bash', toolInput: { command: 'ls' } };
}

function textMessage(text: string): StoredMessage {
  return {
    kind: 'text', text, personaId: null, parentToolUseId: null,
    timestamp: null, delegationTaskId: null, model: null,
  };
}

function queuedItem(id: string, text: string): PendingMessage {
  return {
    id, text, senderPersonaId: null, senderOrigin: null, enqueuedAt: '2026-01-01T00:00:00Z',
    senderChatName: null, kind: 'user', attachedPaths: null, mode: null, waitingForDevice: false, senderUserId: null,
  };
}

function errorMessage(): LiveMessage {
  return { type: 'error', sessionId: 's1', text: 'Ход завершился ошибкой', expectResultFollows: false, details: null, action: null };
}

function resultMessage(): LiveMessage {
  return {
    type: 'result', sessionId: 's1', subtype: 'success', durationMs: 1000, numTurns: 1, usage: null,
    totalCostUsd: null, apiErrorStatus: null, permissionDenials: null, contextTokens: null, usageModel: null,
    durationApiMs: null, promptCache: null, upstreamProvider: null, upstreamModel: null,
  };
}

test('S4 c1: reconnect — JoinSession, полный history, замена снимка в контексте', async () => {
  const ctx = new ContextStore();
  let historyCalls = 0;
  const h = makeHarness(async (input) => {
    if (!isHistoryRequest(input)) return json([]);
    historyCalls += 1;
    return json(historyCalls === 1
      ? [{ kind: 'text', text: 'старая лента' }]
      : [{ kind: 'text', text: 'новая лента' }]);
  }, {
    historyReplaced: (sessionId, history) => { ctx.replaceHistory(sessionId, history); },
  });

  const opened = await h.controller.open(SESSION);
  assert.ok(opened !== null);
  ctx.apply(ctx.nextGeneration(), { chat: SESSION, history: opened.history });
  h.controller.flushBuffered();
  assert.equal(h.hub.count('join:'), 1);

  h.hub.emitReconnected();
  await settle();

  assert.equal(h.hub.count('join:'), 2, 'reconnect не повторил JoinSession');
  assert.equal(historyCalls, 2, 'reconnect не прочитал полный history');
  // Снимок заменился целиком, а не дополнился.
  assert.deepEqual(ctx.current.history, [{ kind: 'text', text: 'новая лента' }]);
  assert.ok(h.out().includes('Лента сверена с историей: 1'));
});

test('S4 c1: live-буфер во время сверки дедуплицируется снимком истории', async () => {
  let release = (): void => {};
  let reachedHistory = false;
  let historyCalls = 0;
  const h = makeHarness(async (input) => {
    if (!isHistoryRequest(input)) return json([]);
    historyCalls += 1;
    if (historyCalls === 2) {
      reachedHistory = true;
      await new Promise<void>((resolve) => { release = resolve; });
      return json([{ kind: 'user_message', text: 'вопрос' }, { kind: 'text', text: 'полный ответ' }]);
    }
    return json([]);
  });

  await h.controller.open(SESSION);
  h.controller.flushBuffered();

  h.hub.emitReconnected();
  await settle(3);
  // Во время сверки приходят живые кадры: уже вошедший в историю и новый хвост.
  h.hub.emit(status('s1', 'working'));
  h.hub.emit({ type: 'text_delta', sessionId: 's1', text: 'полный ответ' });
  h.hub.emit({ type: 'text_delta', sessionId: 's1', text: ' и хвост' });
  assert.equal(reachedHistory, true, 'сверка не дошла до чтения истории');
  release();
  await settle();

  const text = h.out();
  assert.equal(text.split('полный ответ').length - 1, 0, 'кадр, уже вошедший в снимок, напечатан повторно');
  assert.ok(text.includes(' и хвост'), 'новый кадр потерян');
  assert.equal(h.controller.isBusy(), true, 'повторённый статус не применён');
});

test('S4 c1: разрыв во время text_delta — предупреждение и сверка на result', async () => {
  let historyCalls = 0;
  const h = makeHarness(async (input) => {
    if (isHistoryRequest(input)) historyCalls += 1;
    return json([]);
  });

  await h.controller.open(SESSION);
  h.controller.flushBuffered();

  h.hub.emit({ type: 'text_delta', sessionId: 's1', text: 'начало ответа' });
  h.hub.emitReconnecting();
  assert.ok(h.out().includes('Часть потока могла быть пропущена'), 'пропуск потока скрыт');

  h.hub.emitReconnected();
  await settle();
  assert.equal(historyCalls, 2);

  h.hub.emit(resultMessage());
  await settle();
  assert.equal(historyCalls, 3, 'ближайший result не сверил историю ещё раз');
});

test('S4 c2: поздняя history старого connectionEpoch отбрасывается', async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown): void => { unhandled.push(reason); };
  process.on('unhandledRejection', onUnhandled);
  try {
    const applied: StoredMessage[][] = [];
    const gates: Array<() => void> = [];
    let historyCalls = 0;
    const h = makeHarness(async (input) => {
      if (!isHistoryRequest(input)) return json([]);
      historyCalls += 1;
      const mine = historyCalls;
      if (mine === 1) return json([]);
      if (mine === 2 || mine === 3) {
        await new Promise<void>((resolve) => { gates[mine] = resolve; });
      }
      return json([{ kind: 'text', text: mine === 2 ? 'старая история' : 'новая история' }]);
    }, {
      historyReplaced: (_sessionId, history) => { applied.push(history); },
    });

    await h.controller.open(SESSION);
    h.controller.flushBuffered();

    h.hub.emitReconnected(); // поколение 1 — чтение висит
    await settle(3);
    h.hub.emitReconnected(); // поколение 2 — прежняя сверка отброшена
    await settle(3);
    assert.equal(historyCalls, 3);

    gates[3]?.();
    await settle();
    gates[2]?.();
    await settle();

    assert.deepEqual(applied, [[{ kind: 'text', text: 'новая история' }]], 'поздняя история старого epoch применена');
    assert.deepEqual(unhandled, []);
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});

test('S4 c2: сверка single-flight — result в том же поколении не даёт второго чтения', async () => {
  let historyCalls = 0;
  let release: () => void = () => {};
  const h = makeHarness(async (input) => {
    if (!isHistoryRequest(input)) return json([]);
    historyCalls += 1;
    if (historyCalls === 2) await new Promise<void>((resolve) => { release = resolve; });
    return json([]);
  });

  await h.controller.open(SESSION);
  h.controller.flushBuffered();

  h.hub.emit({ type: 'text_delta', sessionId: 's1', text: 'поток' });
  h.hub.emitReconnecting();
  h.hub.emitReconnected();
  await settle(3);
  assert.equal(historyCalls, 2, 'reconnect не начал сверку');

  h.hub.emit(resultMessage());
  await settle(2);
  assert.equal(historyCalls, 2, 'result запустил второе чтение в том же поколении');

  release();
  await settle();
  assert.equal(historyCalls, 2);
});

test('S4 c3: ответ разрешения переживает reconnect, replay не отвечает повторно', async () => {
  const h = makeHarness(async () => json([]));

  await h.controller.open(SESSION);
  h.controller.flushBuffered();

  // Ответ дан до обрыва.
  h.hub.emit(permission('rq-1'));
  assert.equal(await h.controller.answerPermission('y'), true);
  assert.equal(h.hub.count('perm:'), 1);

  h.hub.emitReconnecting();
  h.hub.emitReconnected();
  await settle();

  // Replay уже отвеченного requestId — ни диалога, ни второго ответа.
  const dialogsBefore = h.out().split('? Разрешение').length;
  h.hub.emit(permission('rq-1'));
  assert.equal(h.hub.count('perm:'), 1, 'replay уже отвеченного requestId дал второй ответ');
  assert.equal(h.out().split('? Разрешение').length, dialogsBefore, 'replay показал второй диалог');
});

test('S4 c3: replay после reconnect восстанавливает диалог; ответ другого клиента снимает его', async () => {
  const h = makeHarness(async () => json([]));

  await h.controller.open(SESSION);
  h.controller.flushBuffered();

  h.hub.emitReconnecting();
  h.hub.emitReconnected();
  await settle();

  // Ожидающий интерактив сервер повторяет после JoinSession — диалог возвращается.
  h.hub.emit(permission('rq-2'));
  assert.equal(h.controller.hasPendingPermission(), true);
  assert.ok(h.out().includes('? Разрешение 1 из 1'));

  // Решение принято в другом клиенте: запрос снимается без ответа из CLI.
  h.hub.emit({
    type: 'interaction_resolved', sessionId: 's1', kind: 'permission', id: 'rq-2',
    answers: null, decision: 'allow', approved: null, feedback: null,
  });
  assert.equal(h.controller.hasPendingPermission(), false);
  assert.equal(h.hub.count('perm:'), 0, 'снятый другим клиентом запрос всё равно отвечен');
  assert.ok(h.out().includes('ответ дан в другом клиенте'));
});

test('R-S4 (434b495c): после реконнекта снимок очереди — по серверу, потерянные реплики исчезают', async () => {
  // Живой сценарий: две реплики в очереди → обрыв (перезапуск стенда) → сервер очередь потерял.
  // JoinSession при сверке шлёт пустой снимок (SessionHub.cs:200); он обязан заменить старый.
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let historyCalls = 0;
  const h = makeHarness(async (input) => {
    if (!isHistoryRequest(input)) return json([]);
    historyCalls += 1;
    if (historyCalls === 2) {
      // Сервер во время JoinSession сверки: статус после рестарта + пустой снимок очереди.
      h.hub.emit(status('s1', 'orphaned'));
      h.hub.emit({ type: 'pending_messages', sessionId: 's1', items: [] });
      await gate;
    }
    return json([]);
  });

  await h.controller.open(SESSION);
  h.controller.flushBuffered();

  const item = (id: string, text: string) => ({
    id, text, senderPersonaId: null, senderOrigin: null, enqueuedAt: '2026-01-01T00:00:00Z',
    senderChatName: null, kind: 'user', attachedPaths: null, mode: null, waitingForDevice: false, senderUserId: null,
  });
  h.hub.emit({ type: 'pending_messages', sessionId: 's1', items: [item('m1', 'первое'), item('m2', 'второе')] });
  assert.ok(h.out().includes('Очередь сообщений: 2.'));

  h.hub.emitReconnecting();
  h.hub.emitReconnected();
  await settle(3);
  release();
  await settle();

  const text = h.out();
  assert.ok(text.includes('Лента сверена с историей'), 'сверка не завершилась');
  const afterResync = text.slice(text.indexOf('Связь восстановлена'));
  assert.ok(afterResync.includes('Очередь сообщений пуста.'), 'пустой снимок очереди не показан');
  assert.ok(!afterResync.includes('Очередь сообщений: 2.'), 'устаревший снимок очереди остался в виде');
});

test('R-S4 (434b495c): сверка без снимка очереди — старый снимок не остаётся призраком', async () => {
  // Тот же живой сценарий, но снимок очереди до клиента не дошёл (обрыв/старый сервер):
  // после заведённой сверки подтверждённого снимка нет — показываем реальное известное
  // состояние: пусто. Потерянные реплики честно исчезают из вида.
  let historyCalls = 0;
  const h = makeHarness(async (input) => {
    if (isHistoryRequest(input)) historyCalls += 1;
    return json([]);
  });

  await h.controller.open(SESSION);
  h.controller.flushBuffered();

  const item = (id: string, text: string) => ({
    id, text, senderPersonaId: null, senderOrigin: null, enqueuedAt: '2026-01-01T00:00:00Z',
    senderChatName: null, kind: 'user', attachedPaths: null, mode: null, waitingForDevice: false, senderUserId: null,
  });
  h.hub.emit({ type: 'pending_messages', sessionId: 's1', items: [item('m1', 'первое'), item('m2', 'второе')] });
  assert.ok(h.out().includes('Очередь сообщений: 2.'));

  h.hub.emitReconnecting();
  h.hub.emitReconnected();
  await settle();

  assert.equal(historyCalls, 2);
  const text = h.out();
  const afterResync = text.slice(text.indexOf('Связь восстановлена'));
  assert.ok(afterResync.includes('Лента сверена с историей'));
  assert.ok(afterResync.includes('Очередь сообщений пуста.'), 'несогласованный снимок не снят честно');
  assert.ok(!afterResync.includes('Очередь сообщений: 2.'), 'устаревший снимок остался в виде');
});

test('R-CLI-UI-3c: reconnect не снимает сохранённый текст /restore; смена чата — снимает', async () => {
  // Сохранённый после отказа prefill текст — локальное состояние клиента: обрыв связи
  // его не стирает (он не серверный снимок), но чужой чат его не уносит.
  const h = makeHarness(async () => json([]));
  await h.controller.open(SESSION);
  h.controller.flushBuffered();

  h.hub.emit({ type: 'composer_restore', sessionId: 's1', text: 'сохранённое', attachedPaths: null, mode: null });
  assert.equal(h.controller.canRestore, true, 'сохранение не появилось при занятой строке');

  h.hub.emitReconnecting();
  h.hub.emitReconnected();
  await settle();
  assert.equal(h.controller.canRestore, true, 'reconnect снял сохранённый текст');

  // Повторянный сервером снимок очереди его не отменяет: он не был вставлен.
  h.hub.emit({ type: 'pending_messages', sessionId: 's1', items: [] });
  assert.equal(h.controller.canRestore, true, 'снимок очереди снял сохранённый текст');

  // Повторное открытие того же чата — текст на месте; открытие другого — чужой текст снимается.
  await h.controller.open(SESSION);
  h.controller.flushBuffered();
  assert.equal(h.controller.canRestore, true, 'повторный open того же чата снял текст');
  await h.controller.open({ id: 's2', name: 'Другой', projectId: null, status: 'active' });
  h.controller.flushBuffered();
  assert.equal(h.controller.canRestore, false, 'текст прежнего чата переехал в новый');
});

test('S4 c5: выход — LeaveSession и stop при живом соединении, 0 Interrupt', async () => {
  const h = makeHarness(async () => json([]));

  await h.controller.open(SESSION);
  h.controller.flushBuffered();
  h.hub.emit(status('s1', 'working'));
  assert.equal(h.controller.isBusy(), true);

  await h.controller.close();

  assert.equal(h.hub.count('leave:'), 1, 'выход не покинул чат');
  assert.equal(h.hub.count('stop'), 1, 'выход не остановил соединение');
  assert.equal(h.hub.count('interrupt:'), 0, 'выход прервал серверный ход');

  // Повторный close ничего не повторяет и не порождает rejection.
  await h.controller.close();
  assert.equal(h.hub.count('leave:'), 1);
  assert.equal(h.hub.count('stop'), 1);
});

test('S4 c5: chat_renamed меняет заголовок, chat_deleted возвращает к списку', async () => {
  const ctx = new ContextStore();
  const h = makeHarness(async () => json([]), {
    historyReplaced: (sessionId, history) => { ctx.replaceHistory(sessionId, history); },
    chatRenamed: (sessionId, name) => { ctx.renameChat(sessionId, name); },
    chatClosed: (sessionId) => { ctx.closeChat(sessionId); },
  });

  const opened = await h.controller.open(SESSION);
  assert.ok(opened !== null);
  ctx.apply(ctx.nextGeneration(), { chat: SESSION, history: [textMessage('старое')] });
  h.controller.flushBuffered();

  h.hub.emit({ type: 'chat_renamed', sessionId: 's1', name: 'Новое имя', topic: null });
  assert.equal(ctx.current.chat?.name, 'Новое имя', 'заголовок не изменился');

  h.hub.emit({ type: 'chat_deleted', sessionId: 's1' });
  assert.equal(ctx.current.chat, null, 'удалённый чат остался выбранным');
  assert.deepEqual(ctx.current.history, []);
  assert.equal(h.controller.session, null);
});

test('R-S4: неудачная сверка не теряет живые кадры, пришедшие во время неё', async () => {
  let failHistory: (reason: Error) => void = () => {};
  const failGate = new Promise<Response>((_resolve, reject) => { failHistory = reject; });
  let historyCalls = 0;
  const h = makeHarness(async (input) => {
    if (!isHistoryRequest(input)) return json([]);
    historyCalls += 1;
    if (historyCalls === 2) return await failGate;
    return json([{ kind: 'text', text: 'прежний снимок' }]);
  });

  await h.controller.open(SESSION);
  h.controller.flushBuffered();

  h.hub.emitReconnected();
  await settle(3);
  // Кадр приходит, пока чтение истории висит: он дошёл до клиента и не должен быть выброшен.
  h.hub.emit({ type: 'text_delta', sessionId: 's1', text: 'живой кадр' });
  failHistory(new Error('Сервер не ответил'));
  await settle();

  assert.ok(h.errs().includes('Сверка ленты не удалась'), 'ошибка сверки скрыта');
  assert.ok(h.out().includes('живой кадр'), 'кадр, пришедший во время неудачной сверки, потерян');
});

test('R-S4: свежий снимок очереди, пришедший во время неудачной сверки, не выбрасывается', async () => {
  let failHistory: (reason: Error) => void = () => {};
  const failGate = new Promise<Response>((_resolve, reject) => { failHistory = reject; });
  let historyCalls = 0;
  const h = makeHarness(async (input) => {
    if (!isHistoryRequest(input)) return json([]);
    historyCalls += 1;
    if (historyCalls === 2) return await failGate;
    return json([]);
  });

  await h.controller.open(SESSION);
  h.controller.flushBuffered();

  h.hub.emitReconnected();
  await settle(3);
  // JoinSession прошёл: актуальный снимок очереди пришёл, и только после него история не удалась.
  h.hub.emit({ type: 'pending_messages', sessionId: 's1', items: [queuedItem('m1', 'актуальное')] });
  failHistory(new Error('Сервер не ответил'));
  await settle();

  const text = h.out();
  assert.ok(text.includes('Очередь сообщений: 1') && text.includes('в очереди: актуальное'), 'свежий снимок очереди выброшен');
  assert.ok(!text.includes('состояние неизвестно'), 'о очереди сказано «неизвестно», хотя сервер её прислал');
});

test('R-S4: предупреждение о пропуске — один раз на поколение reconnect', async () => {
  const h = makeHarness(async () => json([]));
  await h.controller.open(SESSION);
  h.controller.flushBuffered();

  h.hub.emit({ type: 'text_delta', sessionId: 's1', text: 'поток' });
  // Одна и та же потеря связи: несколько попыток reconnect подряд.
  h.hub.emitReconnecting();
  h.hub.emitReconnecting();
  h.hub.emitReconnecting();
  const count = h.out().split('Часть потока могла быть пропущена').length - 1;
  assert.equal(count, 1, `строка о пропуске повторена ${count} раза по числу попыток reconnect`);

  // Новое поколение с новым незавершённым потоком — новое предупреждение.
  h.hub.emitReconnected();
  await settle();
  h.hub.emit({ type: 'text_delta', sessionId: 's1', text: 'ещё поток' });
  h.hub.emitReconnecting();
  const after = h.out().split('Часть потока могла быть пропущена').length - 1;
  assert.equal(after, 2, 'пропуск во втором поколении не предупреждён');
});

test('R-S4: обрыв после error не выдаёт ложного пропуска потока', async () => {
  const h = makeHarness(async () => json([]));
  await h.controller.open(SESSION);
  h.controller.flushBuffered();

  h.hub.emit({ type: 'text_delta', sessionId: 's1', text: 'поток' });
  h.hub.emit(errorMessage());
  h.hub.emitReconnecting();
  assert.ok(!h.out().includes('Часть потока могла быть пропущена'), 'после error следующий обрыв выдал ложный пропуск');

  // Тот же порядок после result остаётся без предупреждения.
  h.hub.emit({ type: 'text_delta', sessionId: 's1', text: 'ещё поток' });
  h.hub.emit(resultMessage());
  h.hub.emitReconnecting();
  assert.ok(!h.out().includes('Часть потока могла быть пропущена'), 'после result следующий обрыв выдал ложный пропуск');
});

test('R-S4: неудачная сверка не оставляет старый снимок очереди последним словом о ней', async () => {
  let historyCalls = 0;
  const h = makeHarness(async (input) => {
    if (!isHistoryRequest(input)) return json([]);
    historyCalls += 1;
    if (historyCalls === 2) throw new Error('Сервер не ответил');
    return json([]);
  });

  await h.controller.open(SESSION);
  h.controller.flushBuffered();
  h.hub.emit({ type: 'pending_messages', sessionId: 's1', items: [queuedItem('m1', 'в очереди')] });
  assert.ok(h.out().includes('Очередь сообщений: 1'), 'снимок очереди не показан');

  h.hub.emitReconnected();
  await settle();
  assert.ok(h.errs().includes('Сверка ленты не удалась'), 'ошибка сверки скрыта');
  assert.ok(h.out().includes('Очередь сообщений: состояние неизвестно'), 'несогласованный снимок очереди остался последним словом о ней');
});

test('R-S4: chat_deleted показывает список чатов, а не подсказку о нём', async () => {
  const h = makeHarness(async (input) => {
    if (isHistoryRequest(input)) return json([]);
    return json([{ id: 's2', name: 'Другой чат', projectId: null, status: 'active' }]);
  });

  const opened = await h.controller.open(SESSION);
  assert.ok(opened !== null);
  h.controller.flushBuffered();

  h.hub.emit({ type: 'chat_deleted', sessionId: 's1' });
  await settle();
  const text = h.out();
  assert.ok(text.includes('Чат удалён.'), 'удаление не сказано');
  assert.ok(text.includes('Другой чат'), 'список чатов не показан');
  assert.ok(text.includes('/open'), 'список не говорит, как открыть чат');
  assert.equal(h.controller.session, null, 'удалённый чат остался выбранным');
});

test('S4: обрыв не роняет REPL — окончательное закрытие сообщается, локальные команды живы', async () => {
  const h = makeHarness(async () => json([]));
  await h.controller.open(SESSION);
  h.controller.flushBuffered();

  h.hub.emitClose();
  assert.ok(h.errs().includes('Соединение с сервером закрыто'));
  assert.ok(h.out().includes('/history'), 'не сказано, что локальные команды работают');
  // Ход на сервере не останавливался: Interrupt не отправлялся.
  assert.equal(h.hub.count('interrupt:'), 0);
});
