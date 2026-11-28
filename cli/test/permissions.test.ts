// S3b + CLI-UI-3d: очередь разрешений — стрелочный выбор через общий picker (начальный
// «>» всегда на «отклонить»), быстрые пути 1/3/y/n, пустой Enter подтверждает выбранный,
// дедупликация по requestId, FIFO, санитизация и потолок toolInput, перенос при 40 колонках,
// снятие ответом другого клиента, отказ owner_settings и гонка повторного Enter.

import test from 'node:test';
import assert from 'node:assert/strict';
import type { Writable } from 'node:stream';

import { createCommandRegistry, helpLines } from '../src/terminal/commands.ts';
import { cellWidth } from '../src/terminal/context-line.ts';
import {
  DEFAULT_CHOICE_INDEX,
  formatPermissionLines,
  formatToolInput,
  MAX_TOOL_INPUT_BYTES,
  PERMISSION_CHOICES,
  PermissionQueue,
  type PermissionRequest,
  wrapToCells,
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

/** Строка вывода с маркером выбора и её текст без маркера. */
function markedLine(text: string): { line: string; index: number } {
  const lines = text.split('\n');
  const index = lines.findIndex((line) => line.startsWith('> '));
  return { line: lines[index] ?? '', index };
}

test('S3b: toolInput санитизируется, JSON печатается, потолок 4 КиБ', () => {
  assert.equal(formatToolInput({ command: 'ls' }), '{\n  "command": "ls"\n}');
  assert.equal(formatToolInput('просто текст'), 'просто текст');
  assert.ok(!formatToolInput({ command: '\x1b]0;хедер\x07ls' }).includes('\x1b'));
  const long = formatToolInput('x'.repeat(MAX_TOOL_INPUT_BYTES + 50));
  assert.ok(long.length < MAX_TOOL_INPUT_BYTES + 60, 'вывод не обрезан по потолку');
  assert.ok(long.includes('обрезано'));
  assert.equal(MAX_TOOL_INPUT_BYTES, 4096);
});

test('CLI-UI-3d c1: диалог печатает инструмент и аргументы, два пункта, начальный «>» на «отклонить»', () => {
  const { queue, out } = makeQueue();
  queue.offer(request('r1'));
  const text = out();
  assert.ok(text.includes('? Разрешение 1 из 1'), 'нет заголовка с нумерацией «N из M»');
  assert.ok(text.includes('Bash'), 'имя инструмента не напечатано');
  assert.ok(text.includes('"command": "git status --short"'), 'аргументы не напечатаны');
  assert.ok(text.includes('> отклонить'), 'начальный выбор не на «отклонить»');
  assert.ok(text.includes('  разрешить один раз'), 'нет пункта «разрешить один раз»');
  assert.ok(!text.toLowerCase().includes('always'), 'в списке появился always');
  const lines = text.split('\n');
  const allowAt = lines.findIndex((line) => line.includes('разрешить один раз'));
  const rejectAt = lines.findIndex((line) => line.startsWith('> отклонить'));
  assert.ok(allowAt >= 0 && rejectAt > allowAt, 'пункты не в порядке ↑→allow: allow=' + allowAt + ' reject=' + rejectAt);
});

test('CLI-UI-3d c1: ↑ открывает allow, Enter даёт ровно один выбранный allow; следующий запрос снова с reject', async () => {
  const { queue, sent, out } = makeQueue();
  queue.offer(request('r1'));
  const picker = queue.selectionPicker;
  assert.ok(picker !== null, 'нет живого выбора для зоны ввода');
  assert.equal(picker.selectedIndex, DEFAULT_CHOICE_INDEX, 'начальный выбор не на «отклонить»');
  assert.equal(PERMISSION_CHOICES[DEFAULT_CHOICE_INDEX]!.behavior, 'deny', 'default не reject');

  picker.move(-1);
  assert.equal(PERMISSION_CHOICES[picker.selectedIndex]!.behavior, 'allow', '↑ не дошла до «разрешить один раз»');
  assert.equal(await queue.answerSelected(PERMISSION_CHOICES[picker.selectedIndex]!), true);
  assert.deepEqual(sent, [{ requestId: 'r1', behavior: 'allow' }], 'ушёл не один выбранный allow');

  // Второй Enter после закрытого выбора — второго ответа нет.
  assert.equal(queue.selectionPicker === null, true, 'после ответа выбор остался открытым');
  assert.equal(await queue.handleLine(''), false, 'повторный Enter ответил ещё раз');
  assert.equal(sent.length, 1, 'повторный Enter отправил второй ответ');

  // Следующий запрос — новый диалог, выбор снова на reject.
  queue.offer(request('r2'));
  assert.ok(markedLine(out()).line.startsWith('> отклонить'), 'второй диалог начался не с reject');
  const next = queue.selectionPicker;
  assert.ok(next !== null, 'для второго запроса нет живого выбора');
  assert.equal(next.selectedIndex, DEFAULT_CHOICE_INDEX, 'выбор второго запроса не сброшен на reject');
});

test('S3b c2: быстрые пути 1/3/y/n работают; пустой Enter подтверждает выбранный (start — deny)', async () => {
  const { queue, sent } = makeQueue();

  queue.offer(request('r1'));
  assert.equal(await queue.handleLine('1'), true);
  assert.deepEqual(sent.at(-1), { requestId: 'r1', behavior: 'allow' }, '1 не дал allow');

  queue.offer(request('r2'));
  assert.equal(await queue.handleLine('3'), true);
  assert.deepEqual(sent.at(-1), { requestId: 'r2', behavior: 'deny' }, '3 не дал deny');

  queue.offer(request('r3'));
  assert.equal(await queue.handleLine('Y'), true);
  assert.deepEqual(sent.at(-1), { requestId: 'r3', behavior: 'allow' }, 'y не дал allow');

  queue.offer(request('r4'));
  assert.equal(await queue.handleLine('N'), true);
  assert.deepEqual(sent.at(-1), { requestId: 'r4', behavior: 'deny' }, 'n не дал deny');

  // Пустой Enter при начальном выборе — deny (безопасный default).
  queue.offer(request('r5'));
  assert.equal(await queue.handleLine(''), true);
  assert.deepEqual(sent.at(-1), { requestId: 'r5', behavior: 'deny' }, 'пустой Enter при reject не дал deny');

  // Пустой Enter после ↑ подтверждает выбранный allow — ровно один ответ.
  queue.offer(request('r6'));
  const picker = queue.selectionPicker;
  assert.ok(picker !== null);
  picker.move(-1);
  assert.equal(await queue.handleLine(''), true);
  assert.deepEqual(sent.at(-1), { requestId: 'r6', behavior: 'allow' }, 'пустой Enter не подтвердил выбранный allow');
});

test('S3b c2: «2» и неизвестный ввод запрос не снимают и не отвечают', async () => {
  const { queue, sent, out } = makeQueue();
  queue.offer(request('r4'));
  assert.equal(await queue.handleLine('может быть'), true, 'строка не израсходована');
  assert.equal(queue.size, 1, 'неизвестный ответ снял запрос');
  assert.equal(await queue.handleLine('2'), true, '«2» не израсходована');
  assert.equal(queue.size, 1, '«2» сняла запрос (always на Hub нет)');
  assert.equal(sent.length, 0, 'неизвестный ввод или «2» что-то отправили');
  assert.ok(out().includes('↑/↓'), 'после неизвестного ввода нет подсказки выбора');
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
  const { queue, sent, out } = makeQueue();
  queue.offer(request('first'));
  queue.offer(request('second'));
  assert.equal(queue.current?.requestId, 'first');
  assert.ok(out().includes('? Разрешение 1 из 2'), 'заголовок первого из очереди без нумерации');
  assert.ok(out().includes('В очереди ещё запросов: 1'), 'остаток очереди не назван');
  await queue.handleLine('y');
  assert.equal(queue.current?.requestId, 'second');
  assert.ok(out().includes('? Разрешение 1 из 1'), 'второй диалог без своего заголовка');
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
  assert.equal(queue.selectionPicker, null, 'снятый запрос оставил открытый выбор');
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

test('CLI-UI-3d c3: гонки — ответ в пути не даёт второго ответа; снятие другим клиентом закрывает выбор', async () => {
  const { queue, sent } = makeQueue();
  queue.offer(request('race'));

  // Первый ответ ещё в пути (отправка не завершена): второй Enter молча съедается.
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const held = new PermissionQueue(
    new TerminalRenderer(
      { write: () => {} } as unknown as Writable,
      { write: () => {} } as unknown as Writable,
    ),
    async () => { await gate; },
  );
  held.offer(request('slow'));
  const first = held.handleLine('1');
  assert.equal(held.selectionPicker, null, 'пока ответ в пути, выбор снова открылся');
  assert.equal(await held.handleLine('1'), true, 'второй Enter не был съеден');
  assert.equal(await held.handleLine(''), true, 'пустой Enter во время ответа не был съеден');
  release();
  await first;
  assert.equal(held.size, 0, 'ответ с gate не завершился');

  // Снятие чужим ответом: выбор закрыт, повторный Enter — false, 0 отправок.
  queue.resolve('permission', 'race');
  assert.equal(await queue.handleLine(''), false);
  assert.equal(sent.length, 0, 'снятый запрос отвечен локально');
});

test('CLI-UI-3d c4: при 40 колонках ни одна строка диалога не шире 40 ячеек; ANSI нет, always нет', () => {
  const long = { command: 'echo ' + 'очень_длинный_аргумент_который_не_должен_ разъезжать_по_терминалу '.repeat(4) };
  const lines = formatPermissionLines(request('wide', long), 1, 1, DEFAULT_CHOICE_INDEX, 40);
  assert.ok(lines.length > 1);
  assert.ok(lines[0]!.startsWith('? Разрешение 1 из 1'), 'заголовок не первая строка');
  for (const line of lines) {
    assert.ok(cellWidth(line) <= 40, `строка диалога шире 40 ячеек (${cellWidth(line)}): ${line}`);
    assert.ok(!line.includes('\x1b'), 'в строке диалога остался ANSI');
  }
  const joined = lines.join('\n');
  assert.ok(joined.includes('> отклонить'), 'начальный выбор не на «отклонить»');
  assert.ok(joined.includes('разрешить один раз'), 'нет пункта разрешения');
  assert.ok(!joined.toLowerCase().includes('always'), 'в вариантах появился always');
  // Длинный аргумент сохранён (перенесён кусками), а не обрезан: 4096-лимит не сломан.
  assert.ok(joined.includes('очень_длинный'), 'аргумент пропал при переносе');
  assert.ok(joined.includes('разъезжать'), 'хвост длинного аргумента потерян');
  // Тот же перенос при меньшей ширине.
  for (const width of [30, 24]) {
    for (const line of formatPermissionLines(request('wide', long), 1, 1, DEFAULT_CHOICE_INDEX, width)) {
      assert.ok(cellWidth(line) <= width, `при ${width} строка занимает ${cellWidth(line)} ячеек`);
    }
  }
});

test('CLI-UI-3f c1: «?»-справка состояния разрешения и подсказка диалога говорят одни клавиши', () => {
  const { queue, out } = makeQueue();
  queue.offer(request('r-hint'));
  const dialog = out();
  const all = helpLines(createCommandRegistry(), 'permission');
  const help = all.slice(all.findIndex((line) => line.startsWith('Клавиши ·'))).join('\n');
  // Одни и те же клавиши в двух местах: выбор и быстрые пути.
  for (const key of ['↑/↓ + Enter', '1 или y', '3, n или Enter']) {
    assert.ok(dialog.includes(key), `диалог не подсказывает «${key}»`);
    assert.ok(help.includes(key), `справка состояния не называет «${key}»`);
  }
  // Ни там, ни другой не обещается того, чего в CLI нет.
  assert.ok(!help.includes('Ctrl+Enter') && !dialog.includes('Ctrl+Enter'), 'Ctrl+Enter рекламируется в состоянии разрешения');
  assert.ok(!help.toLowerCase().includes('always'), 'в справке разрешения появился always');
});

test('CLI-UI-3d c4: wrapToCells режет по ячейкам, не ломая многобайтовые и широкие символы', () => {
  const parts = wrapToCells('абвгд😀абвгд', 3);
  assert.ok(parts.length >= 3, 'длинная строка не разбита');
  for (const part of parts) assert.ok(cellWidth(part) <= 3, `кусок шире 3 ячеек: ${part}`);
  assert.equal(parts.join(''), 'абвгд😀абвгд', 'перенос потерял или разрезал символ');
  assert.deepEqual(wrapToCells('короткая', 40), ['короткая'], 'короткая строка не должен резаться');
  assert.deepEqual(wrapToCells('', 10), [''], 'пустая строка пропала из вывода');
});
