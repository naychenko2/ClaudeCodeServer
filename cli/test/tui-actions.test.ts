// Общий actions-шов (CLI-TUI-15): именованные вызовы без кадров —
// ровно то, чем подключён экран B. Проверяет инварианты экрана: один open на два входа,
// отказ — строкой результата и строкой ленты, а не необработанным rejection;
// цепочка Ctrl+C — одна на все входы.

import test from 'node:test';
import assert from 'node:assert/strict';
import { Writable } from 'node:stream';

import { ApiClient, type FetchImpl } from '../src/api/client.ts';
import { ContextStore, type CommandContext, type CommandRegistry } from '../src/terminal/commands.ts';
import { TerminalRenderer } from '../src/terminal/renderer.ts';
import { TuiActions, type SubmitOutcome } from '../src/tui/actions.ts';
import { FakeLive, type CallLog } from './helpers/jsvision-harness.ts';

/** Пропустить микротask'ы: команды идут async-путём (тот же, что у REPL). */
function tick(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

/** Необработанные rejection'ы процесса: их обязан ловить шов, а не Node. */
const unhandled: unknown[] = [];
process.on('unhandledRejection', (reason) => { unhandled.push(reason); });

type Fixture = {
  actions: TuiActions;
  log: CallLog;
  live: FakeLive;
  context: ContextStore;
  /** Открытие «в полёте», пока gate не поднят: тот же await, что у настоящей команды. */
  releaseOpen: () => void;
  /** Диалоговая /chats «в полёте», пока gate не поднят (17cc4b83): та же задержка. */
  releaseChats: () => void;
  /** Эффекты экрана, которые звал шов: по ним видно, что он просил у View и в каком порядке. */
  calls: { chatOpened: string[]; clearDraft: number; scheduleFrame: number; requestStop: number; order: string[] };
  /** Строки, ушедшие в renderer (путь ленты): по ним проверяется отказ. */
  errors: string[];
};

function makeFixture(options: { blockOpen?: boolean; blockChats?: boolean; rejectSend?: boolean } = {}): Fixture {
  const log: CallLog = {
    commands: [], sends: [], interrupts: 0, permissionAnswers: [], opened: [], sent: [],
    deniedOnEof: 0, closed: 0, setProject: [], requests: [],
  };
  let releaseOpen: () => void = () => {};
  const openGate = new Promise<void>((resolve) => { releaseOpen = resolve; });
  let releaseChats: () => void = () => {};
  const chatsGate = new Promise<void>((resolve) => { releaseChats = resolve; });
  const errors: string[] = [];

  const out = new Writable({
    write(_chunk: unknown, _encoding: string, callback: () => void): void { callback(); },
  });
  const renderer = new TerminalRenderer(out, out);
  const live = new FakeLive(log, renderer);
  if (options.rejectSend === true) {
    live.send = async (): Promise<'started'> => { throw new Error('сервер не принял сообщение'); };
  }

  const fetchImpl: FetchImpl = () => Promise.resolve({
    ok: true, status: 200, text: () => Promise.resolve('{}'), headers: new Headers(),
  } as Response);
  const api = new ApiClient('http://srv.test', fetchImpl);
  const context = new ContextStore();
  // Тот же шов, что ставит экран: команда запрашивает область ДО применения контекста
  // и получает исход очереди; весть об открытом чате — только после успешного apply.
  const commandContext: CommandContext = {
    api, token: 'Т', ctx: context, renderer, session: live,
    onProjectChosen: async (projectId: string | null) => {
      log.setProject.push(projectId);
      return { outcome: 'applied', projectId } as const;
    },
    onChatOpened: undefined,
  };

  const registry: CommandRegistry = [
    {
      name: '/use', usage: '/use <id>', description: '', acceptsArgument: true,
      run: async (c, args) => {
        log.commands.push({ name: '/use', args });
        if (options.blockOpen === true) await openGate;
        const projectId = args[0] === 'personal' ? null : args[0] ?? null;
        const result = await c.onProjectChosen?.(projectId);
        if (result?.outcome === 'refused' || result?.outcome === 'unavailable') return;
        const generation = c.ctx.nextGeneration();
        c.ctx.apply(generation, { projectId, projectName: `Проект ${args[0]}`, chat: null, history: [] });
      },
    },
    {
      name: '/open', usage: '/open <id>', description: '', acceptsArgument: true,
      run: async (c, args) => {
        log.commands.push({ name: '/open', args });
        const id = args[0]!;
        const opened = { id, name: `Чат ${id}`, projectId: null as string | null, status: 'active' as const };
        const generation = c.ctx.nextGeneration();
        await c.session!.open(opened);
        c.ctx.apply(generation, { chat: opened, history: [] });
        // Тот же путь, что openChosenChat: весть — только после применённого чата.
        c.onChatOpened?.(opened.id);
      },
    },
    {
      name: '/boom', usage: '/boom', description: '', acceptsArgument: false,
      run: async () => { throw new Error('команда отказала'); },
    },
    // Диалоговая команда из DIALOG_COMMAND_NAMES (actions.ts): держится её in-flight
    // защита; с задержкой — это та же «работа в полёте», что у blockOpen.
    {
      name: '/chats', usage: '/chats', description: '', acceptsArgument: false,
      run: async () => {
        log.commands.push({ name: '/chats', args: [] });
        if (options.blockChats === true) await chatsGate;
      },
    },
    // Не диалоговая: её завершение не должно снимать чужой in-flight (17cc4b83).
    {
      name: '/history', usage: '/history [n]', description: '', acceptsArgument: true,
      run: async (_c, args) => { log.commands.push({ name: '/history', args }); },
    },
  ];

  const calls = { chatOpened: [] as string[], clearDraft: 0, scheduleFrame: 0, requestStop: 0, order: [] as string[] };
  // Весть об открытом чате — тем же швом, что ставит экран (CommandContext.onChatOpened).
  commandContext.onChatOpened = (chatId: string): void => { calls.chatOpened.push(chatId); };
  const actions = new TuiActions({
    live,
    registry,
    commandContext,
    loader: {
      setProject: async (projectId: string | null) => {
        log.setProject.push(projectId);
        return { outcome: 'applied', projectId } as const;
      },
    },
    hooks: {
      clearDraft: () => { calls.clearDraft += 1; calls.order.push('clearDraft'); },
      scheduleFrame: () => { calls.scheduleFrame += 1; },
      requestStop: () => { calls.requestStop += 1; },
    },
  });

  // Отказ читают по пути renderer.error: подстава собирает его строки.
  const realError = renderer.error.bind(renderer);
  renderer.error = (text: string): void => { errors.push(text); realError(text); };

  return { actions, log, live, context, releaseOpen, releaseChats, calls, errors };
}

// ── один open на два входа ─────────────────────────────────────────────────────

test('два параллельных openProject дают ровно один вызов реестра и один live.open', async () => {
  const f = makeFixture({ blockOpen: true });
  const first = f.actions.openProject('p1');
  const second = f.actions.openProject('p2'); // первый ещё в полёте
  f.releaseOpen();
  await Promise.all([first, second]);
  assert.equal(f.log.commands.length, 1, `открытий должно быть одно, есть ${f.log.commands.length}`);
  assert.deepEqual(f.log.opened, [], 'открытие проекта не должно открывать чат');
  assert.equal(f.log.setProject.length, 1, 'scope перечитан дважды');
});

test('два параллельных openChat дают ровно один live.open; второй возвращён без вызова', async () => {
  const f = makeFixture();
  const first = f.actions.openChat('c1');
  const second = f.actions.openChat('c2'); // тот же момент: первый в полёте
  await Promise.all([first, second]);
  assert.deepEqual(f.log.opened, ['c1'], `live.open должен быть одним, есть ${f.log.opened.join(',')}`);
  assert.equal(f.log.commands.length, 1);
  // Открытый чат: экран выделен по вести команды (onChatOpened). Второго пути
  // загрузчика у /open больше нет: область чата запрашивает сама команда, а здесь
  // подстава её не просит — загрузчик не зовётся вовсе. Открытие без отказа: ни строки
  // ленты об ошибке, ни необработанного rejection.
  assert.deepEqual(f.calls.chatOpened, ['c1']);
  assert.deepEqual(f.log.setProject, [], 'runCommand снова дёрнул загрузчик области');
  assert.deepEqual(f.errors, [], 'успешное open дало строку отказа');
  await tick();
  assert.deepEqual(unhandled, [], `наружу ушёл необработанный rejection: ${String(unhandled[0])}`);
});

test('после завершения открытия следующее open работает: pending-флаг снимается', async () => {
  const f = makeFixture();
  await f.actions.openChat('c1');
  assert.equal(f.actions.isOpenInFlight(), false, 'флаг открытия не снят после завершения');
  await f.actions.openChat('c2');
  assert.deepEqual(f.log.opened, ['c1', 'c2'], 'после завершения второе open не прошло');
});

// ── владение in-flight (17cc4b83) ──────────────────────────────────────────────

test('завершившаяся не-диалоговая команда не снимает чужой in-flight: повторный /chats отбит', async () => {
  // Проба ревьюера: задержанный /chats, между ними /history 5, затем повторный /chats.
  // Прежде finally любой завершившейся команды сбрасывал оба флага — /history снимал
  // чужой dialogInFlight, и повторный /chats давал второй вызов (второй GET).
  const f = makeFixture({ blockChats: true });
  const first = f.actions.runCommand('/chats', []); // в полёте: держит dialogInFlight
  await tick();
  await f.actions.runCommand('/history', ['5']); // завершилась — чужой флаг не трогает
  const second = f.actions.runCommand('/chats', []); // должен быть отбит гейтом: null, без реестра
  // Gate поднимается до ожидания второго: если мутация пустила его к реестру, он дождётся
  // и будет виден в commands — тест краснеет утверждением, а не висит.
  f.releaseChats();
  const secondResult = await second;
  await first;
  assert.deepEqual(
    f.log.commands,
    [{ name: '/chats', args: [] }, { name: '/history', args: ['5'] }],
    `повторный /chats дошёл до реестра вторым слоем: ${JSON.stringify(f.log.commands)}`,
  );
  assert.equal(secondResult, null, 'отбитый вызов вернул не null');

  // Свой флаг снимает свой вызов: после конца первого /chats следующий работает.
  await f.actions.runCommand('/chats', []);
  assert.equal(f.log.commands.filter((call) => call.name === '/chats').length, 2, 'после завершения следующий /chats не прошёл');
});

// ── отказ возвращается результатом, не rejection'ом ────────────────────────────

test('rejected send: результат — строка отказа, в ленте — error, unhandled rejection нет', async () => {
  const f = makeFixture({ rejectSend: true });
  const result = await f.actions.sendText('привет');
  assert.equal(result, 'сервер не принял сообщение', 'отказ send не вернулся результатом');
  assert.ok(f.errors.some((text) => text.includes('сервер не принял')), 'отказа нет в renderer');
  await tick();
  assert.deepEqual(unhandled, [], `наружу ушёл необработанный rejection: ${String(unhandled[0])}`);
});

test('rejected sendText через submitText: исход sent с ошибкой, черновик снят, rejection нет', async () => {
  const f = makeFixture({ rejectSend: true });
  const outcome = await f.actions.submitText('привет');
  assert.equal(outcome.kind, 'sent');
  assert.equal((outcome as Extract<SubmitOutcome, { kind: 'sent' }>).error, 'сервер не принял сообщение');
  assert.equal(f.calls.clearDraft, 1, 'черновик не снят после отказа отправки');
  await tick();
  assert.deepEqual(unhandled, [], `наружу ушёл необработанный rejection: ${String(unhandled[0])}`);
});

test('отказ команды: результат — её текст, в ленте — error, rejection нет', async () => {
  const f = makeFixture();
  const result = await f.actions.runCommand('/boom', []);
  assert.equal(result, 'команда отказала');
  assert.ok(f.errors.some((text) => text.includes('команда отказала')));
  await tick();
  assert.deepEqual(unhandled, [], `наружу ушёл необработанный rejection: ${String(unhandled[0])}`);
});

test('неизвестная команда: результат — строка о ней, вызова реестра нет', async () => {
  const f = makeFixture();
  const result = await f.actions.runCommand('/нет-такой', []);
  assert.equal(result, 'Неизвестная команда: /нет-такой — /help перечисляет доступное.');
  assert.deepEqual(f.log.commands, []);
});

test('rejected answerPermission: false и строка ленты, не rejection', async () => {
  const f = makeFixture();
  f.live.answerPermission = async (): Promise<boolean> => { throw new Error('разрешение не принято'); };
  const answered = await f.actions.answerPermission('y');
  assert.equal(answered, false);
  assert.ok(f.errors.some((text) => text.includes('разрешение не принято')));
  await tick();
  assert.deepEqual(unhandled, [], `наружу ушёл необработанный rejection: ${String(unhandled[0])}`);
});

// ── строка ввода: NO_LINE, эхо, /quit и /help как намерения экрана ─────────────

test('submitText: пустая строка — «empty», черновик не снят, вызовов нет', async () => {
  const f = makeFixture();
  const outcome = await f.actions.submitText('   ');
  assert.equal(outcome.kind, 'empty');
  assert.equal(f.calls.clearDraft, 0, 'пустая строка сняла черновик');
  assert.deepEqual(f.log.sends, []);
  assert.deepEqual(f.log.commands, []);
});

test('submitText: текст — черновик снят ДО отправки (тот же порядок, что у REPL: prefill видит пустую строку)', async () => {
  const f = makeFixture();
  f.live.send = async (text: string): Promise<'started'> => { f.calls.order.push('send'); f.log.sends.push(text); return 'started'; };
  const outcome = await f.actions.submitText('привет');
  assert.equal(outcome.kind, 'sent');
  assert.equal((outcome as Extract<SubmitOutcome, { kind: 'sent' }>).error, null);
  assert.deepEqual(f.calls.order, ['clearDraft', 'send'], 'отправка пошла до очистки черновика');
  assert.equal(f.calls.clearDraft, 1);
  assert.deepEqual(f.log.sends, ['привет']);
});

test('submitText: «/open c1» — эхо в ленту ДО команды и вызов реестра', async () => {
  const f = makeFixture();
  const outcome = await f.actions.submitText('/open c1');
  assert.equal(outcome.kind, 'command');
  const feed = f.live.snapshot().feed;
  assert.ok(feed.some((line) => line.kind === 'print' && line.text === '/open c1' && line.style === 'command'), 'эха команды в ленте нет');
  assert.deepEqual(f.log.commands, [{ name: '/open', args: ['c1'] }]);
  assert.equal(f.calls.clearDraft, 1);
});

test('submitText: /quit просит выход через hook и возвращён исходом; /help — исходом без вызова реестра', async () => {
  const fq = makeFixture();
  const quit = await fq.actions.submitText('/quit');
  assert.equal(quit.kind, 'quit');
  assert.equal(fq.calls.requestStop, 1, 'выход не запрошен через hook');
  assert.deepEqual(fq.log.commands, [], '/quit не должен идти через реестр');

  const help = await makeFixture().actions.submitText('/help');
  assert.deepEqual(help, { kind: 'help' }, '/help вернулся не исходом-намерением');
});

// ── Ctrl+C: одна цепочка на все входы ──────────────────────────────────────────

test('interrupt в покое: первый снимает черновик (через hook), второй просит выход (через hook)', async () => {
  const f = makeFixture();
  assert.equal(await f.actions.interrupt(), 'cleared');
  assert.equal(f.calls.clearDraft, 1, 'первый Ctrl+C не снял черновик через hook');
  assert.equal(f.log.interrupts, 0);
  assert.equal(await f.actions.interrupt(), 'exit', 'второй Ctrl+C не решил выход');
  assert.equal(f.calls.requestStop, 1, 'выход не запрошен через hook');
});

test('interrupt в ходе: первый прерывает, второй — выход без второго Interrupt', async () => {
  const f = makeFixture();
  f.live.setBusy(true);
  assert.equal(await f.actions.interrupt(), 'interrupted');
  assert.equal(f.log.interrupts, 1);
  assert.equal(await f.actions.interrupt(), 'exit');
  assert.equal(f.log.interrupts, 1, 'второй Ctrl+C дал второй Interrupt');
  assert.equal(f.calls.requestStop, 1, 'выход не запрошен через hook');
});

test('ввод текста рвёт цепочку Ctrl+C: после редактирования первый снова чистит, а не выходит', async () => {
  const f = makeFixture();
  await f.actions.interrupt(); // первый в покое
  f.actions.resetInterruptChain(); // тот же путь, что editText/clearDraft экрана
  assert.equal(await f.actions.interrupt(), 'cleared', 'цепочка не сброшена вводом');
});
