// Жизненный цикл TUI (CLI-TUI-10): выход по /quit/EOF/Ctrl+C/сигналу — один exit-набор;
// suspend/resume (SIGTSTP/SIGCONT); resize с полным redraw и сохранением состояния;
// отложенный кадр отменяется при resize. Реального TTY нет: режимы опознаются по
// флагу подставного потока, сигналы — отдельный emitter, кадры — немедленные или
// отложенные по воле теста.

import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Readable, Writable } from 'node:stream';

import { ApiClient } from '../src/api/client.ts';
import { PERSONAL_SCOPE_KEY } from '../src/catalog/store.ts';
import { ContextStore, type CommandContext, type CommandRegistry } from '../src/terminal/commands.ts';
import { TerminalRenderer } from '../src/terminal/renderer.ts';
import { TuiApp } from '../src/tui/app.ts';
import { TuiInput } from '../src/tui/input.ts';
import { TuiScreen } from '../src/tui/screen.ts';
import { FakeCatalog, FakeLive, FakeRecent, parseBuffer, type CallLog, type ScreenBuffer } from './helpers/tui-harness.ts';

const KEY_DOWN = '\x1b[B';
const KEY_SHIFT_TAB = '\x1b[Z';
const KEY_ENTER = '\r';

const ENTER_SEQ = '\x1b[?1049h';
const EXIT_SEQ = '\x1b[?1049l';
const KEY_END = '\x1b[4~';

/** Пропустить микротask'ы: exit-путь после async-действия (тот же, что в tui-app). */
function tick(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

type Options = {
  width?: number;
  height?: number;
  /** Кадры отложены: тест сам решает, когда они исполнятся (проверка отмены diff). */
  deferredFrames?: boolean;
  /** onExit, который падает: отказ наблюдателя выхода не должен ломать сам выход. */
  throwingExit?: boolean;
  /** Стартовое замечание экрана (путь защищённого старта каталога): первая строка ленты. */
  startupNotice?: string;
};

type Lifecycle = {
  app: TuiApp;
  screen: TuiScreen;
  input: TuiInput;
  signals: EventEmitter;
  catalog: FakeCatalog;
  rawModes: boolean[];
  exits: number;
  /** Счётчик «остановить процесс» (подставный raiseTstp): сколько раз позвали остановку. */
  tstpRaises: number;
  /** На каждый raise — сколько слушателей SIGTSTP было в сам момент self-raise. */
  tstpRaiseListeners: number[];
  log: CallLog;
  setSize: (columns: number, rows: number) => void;
  buffer: () => ScreenBuffer;
  /** Счётчик подстроки по сырым записям потока: полный кадр виден как повтор. */
  count: (needle: string) => number;
  runFrames: () => void;
  clearedFrames: number;
};

function makeLifecycle(options: Options = {}): Lifecycle {
  const size = { columns: options.width ?? 80, rows: options.height ?? 24 };

  const chunks: string[] = [];
  const out = new Writable({
    write(chunk: unknown, _encoding: unknown, callback: () => void): void {
      chunks.push(String(chunk));
      callback();
    },
  }) as Writable & { isTTY?: boolean };
  // Режимы терминала в тесте опознаются по флагу потока, а не по fd: это ровно то,
  // что читает TuiScreen.isTty в живом запуске.
  out.isTTY = true;

  const signals = new EventEmitter();
  const rawModes: boolean[] = [];
  const stdin = new Readable({ read(): void {} }) as Readable & { setRawMode?: (mode: boolean) => void };
  stdin.setRawMode = (mode: boolean): void => { rawModes.push(mode); };

  const log: CallLog = {
    commands: [], sends: [], interrupts: 0, permissionAnswers: [], opened: [], sent: [],
    deniedOnEof: 0, closed: 0, setProject: [],
  };
  const renderer = new TerminalRenderer(out, out);
  const live = new FakeLive(log, renderer);
  const catalog = new FakeCatalog();
  catalog.setProjects([
    { id: 'p1', name: 'AI Home', count: 2 },
    { id: 'p2', name: 'Мастерская', count: 1 },
  ]);
  catalog.setChats(PERSONAL_SCOPE_KEY, [
    { id: 'c1', name: 'Личный чат', updatedAt: '2026-11-29T10:00:00.000Z' },
    { id: 'c2', name: 'Другой личный', updatedAt: '2026-11-28T10:00:00.000Z' },
  ]);
  const recent = new FakeRecent();
  const context: CommandContext = { api: new ApiClient('http://srv.test'), token: 'Т', ctx: new ContextStore(), renderer, session: live };

  // Минимальный реестр: жизненный цикл не зовёт команд, кроме тех, что тестируют
  // сохранение фокуса (Enter по списку).
  const registry: CommandRegistry = [
    {
      name: '/open', usage: '/open <id>', description: 'открыть чат', acceptsArgument: true,
      run: async (_c: CommandContext, args: string[]): Promise<void> => { log.opened.push(args[0]!); },
    },
  ];

  const pending: Array<() => void> = [];
  const state = { clearedFrames: 0, exits: 0, tstpRaises: 0, tstpRaiseListeners: [] as number[] };
  const screen = new TuiScreen({
    out,
    getSize: () => ({ ...size }),
    signalSource: signals,
    // Подставный signalSource — не настоящий процесс: остановку фиксирует счётчик,
    // живой тест-процесс она не касалась бы (тот же контракт, что у живого пути).
    // Фиксируется и момент self-raise: свой слушатель SIGTSTP к нему уже снят —
    // иначе поднятый сигнал поймался бы слушателем и default-действия (stop) не было.
    raiseTstp: () => { state.tstpRaises += 1; state.tstpRaiseListeners.push(signals.listenerCount('SIGTSTP')); },
    rawInput: stdin as unknown as NodeJS.ReadStream,
    scheduleFn: options.deferredFrames
      ? (callback: () => void) => { pending.push(callback); return pending.length - 1; }
      : (callback: () => void) => { callback(); return null; },
    clearTimeoutFn: (handle: unknown): void => {
      if (typeof handle === 'number') state.clearedFrames += 1;
    },
    synchronizedOutput: false,
  });

  const input = new TuiInput({
    onEvent: (event) => { app.onEvent(event); },
    setTimeoutFn: (callback: () => void) => { pending.push(callback); return pending.length - 1; },
    clearTimeoutFn: () => {},
  });
  const app = new TuiApp({
    screen,
    input: { push: (chunk) => { input.push(chunk); }, attach: (stream) => { input.attach(stream); }, close: () => { input.close(); } },
    catalog,
    recent,
    live,
    registry,
    commandContext: context,
    loader: { setProject: async (): Promise<void> => {} },
    profile: { serverUrl: 'http://srv.test', userId: 'u1' },
    startupNotice: options.startupNotice,
    onExit: () => {
      state.exits += 1;
      if (options.throwingExit === true) throw new Error('наблюдатель отказал');
    },
  });

  return {
    app,
    screen,
    input,
    signals,
    catalog,
    rawModes,
    get tstpRaises() { return state.tstpRaises; },
    get tstpRaiseListeners() { return state.tstpRaiseListeners; },
    get exits() { return state.exits; },
    get clearedFrames() { return state.clearedFrames; },
    log,
    setSize: (columns: number, rows: number): void => { size.columns = columns; size.rows = rows; },
    buffer(): ScreenBuffer { return parseBuffer(chunks, size.columns, size.rows); },
    count(needle: string): number {
      let count = 0;
      let at = chunks.join('').indexOf(needle);
      while (at >= 0) { count += 1; at = chunks.join('').indexOf(needle, at + 1); }
      return count;
    },
    runFrames(): void { for (const cb of pending.splice(0)) cb(); },
  };
}

// ── выход: один exit-набор, что бы ни вызвало его ─────────────────────────────

test('lifecycle: /quit — ровно один exit-набор и один onExit', () => {
  const L = makeLifecycle();
  L.app.start();
  assert.equal(L.count(ENTER_SEQ), 1, 'alternate screen включён не один раз');
  assert.equal(L.count(EXIT_SEQ), 0);
  assert.deepEqual(L.rawModes, [true], 'raw-mode не включён вместе с экраном');

  L.input.push('/quit');
  L.input.push(KEY_ENTER);
  assert.equal(L.exits, 1, 'onExit вызван не один раз');
  assert.equal(L.count(EXIT_SEQ), 1, 'exit-последовательностей не один набор');
  assert.deepEqual(L.rawModes, [true, false], 'raw-mode не возвращён вместе с выходом');

  // Повторные вызовы (явный stop, повторный сигнал, повторный /quit) — ничего второго.
  L.app.stop();
  L.signals.emit('SIGTERM');
  L.input.push('/quit');
  L.input.push(KEY_ENTER);
  assert.equal(L.exits, 1, 'повторный выход дал второй набор');
  assert.equal(L.count(EXIT_SEQ), 1);
});

test('lifecycle: EOF (Ctrl+D) отклоняет разрешения и выходит один раз', async () => {
  const L = makeLifecycle();
  L.app.start();
  L.input.push('\x04'); // ctrlD
  await tick(); // deny + stop идут async-путём (тот же, что у команды)
  assert.equal(L.log.deniedOnEof, 1, 'ожидающие разрешения не отклонены');
  assert.equal(L.exits, 1);
  assert.equal(L.count(EXIT_SEQ), 1);
});

test('lifecycle: Ctrl+C в покое — первый снимает черновик, второй выходит', () => {
  const L = makeLifecycle();
  L.app.start();
  L.input.push('черновик');
  assert.ok(L.buffer().find('черновик'), 'черновик не набрался');
  L.input.push('\x03'); // первый — снять черновик
  assert.equal(L.exits, 0, 'первый Ctrl+C вышел');
  assert.equal(L.buffer().find('черновик'), null, 'первый Ctrl+C не снял черновик');
  L.input.push('\x03'); // второй подряд — выход
  assert.equal(L.exits, 1);
  assert.equal(L.count(EXIT_SEQ), 1);
});

test('lifecycle: SIGTERM/SIGINT возвращают терминал; закрытие пути добавляет ничего второго', () => {
  const L = makeLifecycle();
  L.app.start();
  L.signals.emit('SIGTERM');
  // Сигнал сделал своё сразу: терминал возвращён, raw снят — без ожидания сети.
  assert.equal(L.count(EXIT_SEQ), 1, 'сигнал не вернул терминал');
  assert.deepEqual(L.rawModes, [true, false]);
  // Путь закрывается штатно (в index это cleanup): stop идемпотентен, второго набора нет.
  L.app.stop();
  L.app.stop();
  assert.equal(L.count(EXIT_SEQ), 1, 'после сигнала вышел второй набор');
  assert.equal(L.exits, 1, 'onExit после сигнала не один');
});

test('lifecycle: два одновременных сигнала и два stop — один exit-набор', () => {
  const L = makeLifecycle();
  L.app.start();
  L.signals.emit('SIGINT');
  L.signals.emit('SIGTERM');
  L.app.stop();
  L.app.stop();
  assert.equal(L.count(EXIT_SEQ), 1);
  assert.equal(L.exits, 1);
});

test('lifecycle: отказ наблюдателя выхода не ломает сам выход', () => {
  const L = makeLifecycle({ throwingExit: true });
  L.app.start();
  L.app.stop(); // onExit бросает — stop обязан завершиться и вернуть терминал
  assert.equal(L.count(EXIT_SEQ), 1);
  assert.deepEqual(L.rawModes, [true, false]);
});

// ── suspend/resume: SIGTSTP и Ctrl+Z останавливают процесс, SIGCONT — полный кадр ──

test('lifecycle: SIGTSTP возвращает обычный терминал, SIGCONT reacquire + full redraw', () => {
  const L = makeLifecycle();
  L.app.start();
  assert.equal(L.count(ENTER_SEQ), 1);

  L.signals.emit('SIGTSTP');
  assert.equal(L.count(EXIT_SEQ), 1, 'сворачивание не вернуло терминал');
  assert.deepEqual(L.rawModes, [true, false], 'сворачивание не сняло raw-mode');
  assert.equal(L.exits, 0, 'сворачивание не стало выходом');
  // Остановка — default-действием сигнала: процесс остановлен, shell вернулся
  // (дефект 7eec53a4: раньше терминал возвращался, а процесс оставался живым).
  assert.equal(L.tstpRaises, 1, 'SIGTSTP не остановил процесс');

  L.signals.emit('SIGCONT');
  assert.equal(L.count(ENTER_SEQ), 2, 'SIGCONT не вернул режимы экрана');
  assert.deepEqual(L.rawModes, [true, false, true], 'SIGCONT не вернул raw-mode');
  // Full redraw: содержимое переписано заново (header composer пишется в каждом полном кадре).
  assert.ok(L.count('aih ›') >= 2, 'SIGCONT не сделал полный кадр');
  assert.equal(L.exits, 0);

  // Дальше экран живёт обычным выходом.
  L.app.stop();
  assert.equal(L.count(EXIT_SEQ), 2, 'выход после resume не вернулся');
});

test('lifecycle: Ctrl+Z в raw-mode сворачивает и останавливает; SIGCONT возвращает и Ctrl+Z работает снова', () => {
  const L = makeLifecycle();
  L.app.start();
  assert.equal(L.count(ENTER_SEQ), 1);
  assert.equal(L.signals.listenerCount('SIGTSTP'), 1, 'слушатель SIGTSTP не подключён входом');

  // В raw-режиме терминал не даёт SIGTSTP: жест приходит байтом 0x1A и обязан
  // вести тот же путь, что внешний сигнал (дефект 7eec53a4: байт игнорировался).
  L.input.push('\x1a'); // ctrlZ
  assert.equal(L.count(EXIT_SEQ), 1, 'Ctrl+Z не вернул терминал');
  assert.deepEqual(L.rawModes, [true, false], 'Ctrl+Z не снял raw-mode');
  assert.equal(L.tstpRaises, 1, 'Ctrl+Z не остановил процесс');
  assert.equal(L.exits, 0, 'сворачивание не стало выходом');
  // Порядок «снять свой слушатель → self-raise» — часть контракта (дефект 7eec53a4):
  // с подключенным слушателем поднятый сигнал поймался бы им и default-действия
  // (stop) не было — терминал вернулся бы, а процесс остался жив.
  assert.deepEqual(L.tstpRaiseListeners, [0], 'в момент self-raise свой слушатель SIGTSTP не снят');
  assert.equal(L.signals.listenerCount('SIGTSTP'), 0, 'после self-raise слушатель SIGTSTP не снят');

  // Путь продолжения — штатный fg: SIGCONT возвращает экран полным кадром.
  L.signals.emit('SIGCONT');
  assert.equal(L.count(ENTER_SEQ), 2, 'SIGCONT не вернул режимы экрана');
  assert.deepEqual(L.rawModes, [true, false, true], 'SIGCONT не вернул raw-mode');
  assert.ok(L.count('aih ›') >= 2, 'SIGCONT не сделал полный кадр');

  // Слушатель SIGTSTP возвращён: следующий жест — тот же путь остановки.
  assert.equal(L.signals.listenerCount('SIGTSTP'), 1, 'SIGCONT не вернул слушателя SIGTSTP');
  L.input.push('\x1a');
  assert.equal(L.tstpRaises, 2, 'после resume Ctrl+Z не остановил процесс');
  assert.equal(L.count(EXIT_SEQ), 2, 'второе сворачивание не вернуло терминал');
  // Второй raise — тот же порядок: слушатель снова снят до self-raise.
  assert.deepEqual(L.tstpRaiseListeners, [0, 0], 'повторный self-raise был при не снятом слушателе');
});

test('lifecycle: внешний SIGTSTP после сворачивания по Ctrl+Z тоже останавливает (слушатель возвращён)', () => {
  const L = makeLifecycle();
  L.app.start();
  L.input.push('\x1a');
  L.signals.emit('SIGCONT');
  L.signals.emit('SIGTSTP');
  assert.equal(L.tstpRaises, 2, 'повторный SIGTSTP не остановил процесс');
  assert.equal(L.count(EXIT_SEQ), 2, 'повторное сворачивание не вернуло терминал');
});

// ── стартовое замечание: отказ каталога — строка ленты, экран живёт ───────────

test('lifecycle: стартовое замечание — первая строка ленты с маркером «!», экран входит и живёт', () => {
  const L = makeLifecycle({ startupNotice: 'Каталог не поднят: нет связи' });
  L.app.start();
  assert.equal(L.count(ENTER_SEQ), 1, 'отказ каталога не дал экрану войти');
  const frame = L.buffer();
  assert.ok(frame.find('! Каталог не поднят: нет связи'), 'замечание не в ленте кадра');
  // Экран после отказа — обычный: списки и composer на своих местах, выход штатный.
  assert.ok(frame.find('▸ Проекты'), 'отказ каталога убрал списки');
  L.input.push('/quit');
  L.input.push(KEY_ENTER);
  assert.equal(L.exits, 1, 'экран с замечанием не вышел по /quit');
  assert.equal(L.count(EXIT_SEQ), 1);
});

test('lifecycle: setStartupNotice до start() даёт ту же строку; после stop() замечания нет', () => {
  const L = makeLifecycle();
  L.app.setStartupNotice('Каталог: хаб недоступен');
  L.app.start();
  assert.ok(L.buffer().find('! Каталог: хаб недоступен'), 'сообщённое замечание не в кадре');
  L.app.stop();
  assert.equal(L.count(EXIT_SEQ), 1);
});

// ── resize: полный кадр, отмена старого diff, сохранение состояния ────────────

test('lifecycle: resize даёт полный кадр и отменяет отложенный старый', () => {
  const L = makeLifecycle({ deferredFrames: true });
  L.app.start();
  L.runFrames(); // первый полный кадр
  assert.ok(L.buffer().find('aih ›'));

  L.input.push('х'); // план кадра с черновиком — отложен
  const beforeResize = L.clearedFrames;
  L.setSize(80, 20);
  L.app.resize();
  assert.ok(L.clearedFrames > beforeResize, 'resize не отменил отложенный кадр');

  L.runFrames(); // единственный кадр после resize — полный
  assert.ok(L.count('aih ›') >= 2, 'кадр после resize не полный');
  assert.ok(L.buffer().find('х'), 'черновик потерян при resize');
});

test('lifecycle: narrow↔wide сохраняет selectedId, focus и черновик; окно clamp’ится', () => {
  const L = makeLifecycle();
  L.app.start();

  // Черновик в composer (начальный focus), затем focus на список чатов и выбор второй строки.
  L.input.push('мой черновик');
  L.input.push(KEY_SHIFT_TAB); // composer → feed
  L.input.push(KEY_SHIFT_TAB); // feed → chats
  L.input.push(KEY_DOWN); // первый (c1) → второй (c2)
  assert.ok(L.buffer().find('▸  Другой личный'), 'выбор не отметился');

  // wide → narrow: списки скрыты, ☰ есть; черновик живёт (composer не исчезает).
  L.setSize(40, 24);
  L.app.resize();
  const narrow = L.buffer();
  assert.ok(narrow.find('☰'), 'на узком экране нет ☰');
  assert.equal(narrow.find('▸ Проекты'), null, 'списки открыты на узком экране');
  assert.ok(narrow.find('мой черновик'), 'черновик потерян при narrow');

  // narrow → wide: тот же выбранный id, тот же логический focus, тот же черновик.
  L.setSize(80, 24);
  L.app.resize();
  const wide = L.buffer();
  assert.ok(wide.find('▸  Другой личный'), 'selectedId не сохранён после round-trip');
  assert.ok(wide.find('мой черновик'), 'черновик потерян при wide');
  // Focus остался на списке: Enter по нему — тот же /open того же id, не текст в composer.
  L.input.push(KEY_ENTER);
  assert.deepEqual(L.log.opened, ['c2'], 'Enter по списку после round-trip не открыл выбранный чат');

  // Полный кадр после resize: header-area переписана заново.
  assert.ok(L.count('▸ Чаты') >= 2, 'кадр после resize не полный');
});

test('lifecycle: после сужения окна выбранный id остаётся видимым (clamp страницы)', () => {
  const L = makeLifecycle();
  L.app.start();
  // Длинный список: за пределами окна — выбираем последний пункт.
  L.catalog.setChats(PERSONAL_SCOPE_KEY, Array.from({ length: 12 }, (_unused, i) => ({
    id: `c${i + 1}`, name: `Чат ${i + 1}`, updatedAt: '2026-11-29T10:00:00.000Z',
  })));
  L.input.push(KEY_SHIFT_TAB); // composer → feed
  L.input.push(KEY_SHIFT_TAB); // feed → chats
  L.input.push(KEY_END); // последний пункт
  assert.ok(L.buffer().find('▸  Чат 12'), 'End не выбрал последний пункт');

  // Низкий экран: окно чатов сжимается до своей последней страницы — выбранный id
  // остаётся видимым (offset clamp'ится к концу списка).
  L.setSize(80, 24);
  L.app.resize();
  assert.ok(L.buffer().find('▸  Чат 12'), 'после clamp выбранный id пропал');
});

test('lifecycle: resync (путь SIGCONT) пересобирает геометрию и полный кадр без потери состояния', () => {
  const L = makeLifecycle();
  L.app.start();
  L.input.push('draft');
  L.setSize(40, 24);
  L.app.resync(); // тот же путь, что SIGCONT: screen.resume зовёт full redraw, app пересобирает Rect
  assert.ok(L.count('aih ›') >= 2, 'resync не сделал полный кадр');
  assert.ok(L.buffer().find('draft'), 'resync потерял черновик');
});
