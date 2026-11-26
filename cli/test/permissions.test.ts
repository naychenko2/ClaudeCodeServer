// S3b: очередь разрешений — ответы y/n/Enter, дедупликация по requestId, FIFO,
// санитизация и потолок toolInput, снятие ответом другого клиента и отказ owner_settings.

import test from 'node:test';
import assert from 'node:assert/strict';
import type { Writable } from 'node:stream';

import {
  formatToolInput,
  MAX_TOOL_INPUT_BYTES,
  PermissionQueue,
  type PermissionRequest,
} from '../src/terminal/permissions.ts';
import { TerminalRenderer } from '../src/terminal/renderer.ts';

function makeQueue(): {
  queue: PermissionQueue;
  sent: Array<{ requestId: string; behavior: string }>;
  out: () => string;
  errs: () => string;
  failNext: (error: Error | null) => void;
} {
  const outLines: string[] = [];
  const errLines: string[] = [];
  const renderer = new TerminalRenderer(
    { write: (chunk: string) => { outLines.push(String(chunk)); } } as unknown as Writable,
    { write: (chunk: string) => { errLines.push(String(chunk)); } } as unknown as Writable,
  );
  const sent: Array<{ requestId: string; behavior: string }> = [];
  let nextError: Error | null = null;
  const queue = new PermissionQueue(renderer, async (_sessionId, requestId, behavior) => {
    if (nextError !== null) throw nextError;
    sent.push({ requestId, behavior });
  });
  return {
    queue,
    sent,
    out: () => outLines.join(''),
    errs: () => errLines.join(''),
    failNext: (error: Error | null) => { nextError = error; },
  };
}

const request = (requestId: string, toolInput: unknown = { command: 'git status --short' }): PermissionRequest => ({
  sessionId: 's1', requestId, toolName: 'Bash', toolInput,
});

test('S3b: toolInput санитизируется, JSON печатается, потолок 4 КиБ', () => {
  assert.equal(formatToolInput({ command: 'ls' }), '{\n  "command": "ls"\n}');
  assert.equal(formatToolInput('просто текст'), 'просто текст');
  assert.ok(!formatToolInput({ command: '\x1b]0;хедер\x07ls' }).includes('\x1b'));
  const long = formatToolInput('x'.repeat(MAX_TOOL_INPUT_BYTES + 50));
  assert.ok(long.length < MAX_TOOL_INPUT_BYTES + 60, 'вывод не обрезан по потолку');
  assert.ok(long.includes('обрезано'));
  assert.equal(MAX_TOOL_INPUT_BYTES, 4096);
});

test('S3b: y — allow, n и Enter — deny; неизвестная буква остаётся в очереди', async () => {
  const { queue, sent, out } = makeQueue();

  queue.offer(request('r1'));
  assert.equal(queue.size, 1);
  assert.ok(out().includes('y — разрешить один раз'));

  assert.equal(await queue.handleLine('y'), true);
  assert.deepEqual(sent, [{ requestId: 'r1', behavior: 'allow' }]);

  queue.offer(request('r2'));
  assert.equal(await queue.handleLine('N'), true);
  assert.deepEqual(sent.at(-1), { requestId: 'r2', behavior: 'deny' });

  queue.offer(request('r3'));
  assert.equal(await queue.handleLine(''), true);
  assert.deepEqual(sent.at(-1), { requestId: 'r3', behavior: 'deny' });

  queue.offer(request('r4'));
  assert.equal(await queue.handleLine('может быть'), true, 'строка не израсходована');
  assert.equal(queue.size, 1, 'неизвестный ответ снял запрос');
  assert.equal(sent.length, 3);
});

test('S3b: replay одного requestId даёт ровно один RespondPermission', async () => {
  const { queue, sent } = makeQueue();
  assert.equal(queue.offer(request('dup')), true);
  assert.equal(queue.offer(request('dup')), false);
  assert.equal(queue.size, 1);

  await queue.handleLine('y');
  assert.equal(sent.length, 1);
  // Повтор после ответа (replay JoinSession) — не диалог и не второй ответ.
  assert.equal(queue.offer(request('dup')), false);
  assert.equal(await queue.handleLine('y'), false);
  assert.equal(sent.length, 1);
});

test('S3b: FIFO — второй запрос ждёт ответа на первый', async () => {
  const { queue, sent } = makeQueue();
  queue.offer(request('first'));
  queue.offer(request('second'));
  assert.equal(queue.current?.requestId, 'first');
  await queue.handleLine('y');
  assert.equal(queue.current?.requestId, 'second');
  await queue.handleLine('n');
  assert.deepEqual(sent, [
    { requestId: 'first', behavior: 'allow' },
    { requestId: 'second', behavior: 'deny' },
  ]);
});

test('S3b: interaction_resolved снимает запрос, не отвечая', async () => {
  const { queue, sent, out } = makeQueue();
  queue.offer(request('r1'));
  assert.equal(queue.resolve('question', 'r1'), false, 'question не должен снимать permission');
  assert.equal(queue.resolve('permission', 'r1'), true);
  assert.equal(queue.size, 0);
  assert.equal(sent.length, 0);
  assert.ok(out().includes('ответ дан в другом клиенте'));
  // Повтор после снятия — уже не диалог.
  assert.equal(queue.offer(request('r1')), false);
});

test('S3b: owner_settings оставляет запрос нерешённым для владельца/веб-морды', async () => {
  const { queue, sent, errs, out, failNext } = makeQueue();
  queue.offer(request('r1'));
  failNext(new Error("HubException: owner_settings: Настройки чата выбирает владелец"));
  await queue.handleLine('y');
  assert.equal(sent.length, 0);
  assert.ok(errs().includes('owner_settings'), 'отказ сервера не напечатан');
  assert.ok(out().includes('остаётся нерешённым'));
  assert.equal(queue.size, 1, 'отказ owner_settings пометил запрос решённым');

  // Повторная попытка (например, после смены роли) — уже успешная.
  failNext(null);
  await queue.handleLine('n');
  assert.deepEqual(sent, [{ requestId: 'r1', behavior: 'deny' }]);
  assert.equal(queue.size, 0);
});

test('S3b: EOF/не-TTY отклоняет каждый ожидающий запрос', async () => {
  const { queue, sent, out } = makeQueue();
  queue.offer(request('a'));
  queue.offer(request('b'));
  assert.equal(await queue.denyAll(), 2);
  assert.deepEqual(sent, [
    { requestId: 'a', behavior: 'deny' },
    { requestId: 'b', behavior: 'deny' },
  ]);
  assert.equal(queue.size, 0);
  assert.ok(out().includes('отклонено запросов разрешения — 2 из 2'));

  // Связи уже нет: deny не дошёл — локально «решённым» не считается, но очередь пуста.
  const broken = makeQueue();
  broken.queue.offer(request('c'));
  broken.failNext(new Error('Нет связи с сервером'));
  assert.equal(await broken.queue.denyAll(), 0);
  assert.equal(broken.queue.size, 0);
});
