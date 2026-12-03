#!/usr/bin/env node
// Точка входа aih. Инвариант S1: пароль и JWT не проходят через argv и args.ts —
// их носит только auth.ts (скрытый prompt и тело POST).
//
// Порядок запуска (разрез §4): разбор argv → вход (Prompter, всегда строчный, до
// любого терминального режима) → решение режима (mode.ts) → общие зависимости и
// startup-флаги тем же реестром → startRepl или startTui → общий idempotent cleanup
// → закрытие hub'ов и разрешения. Общие зависимости создаются один раз на выбранный
// режим; второй точки к тем же ручкам нет.

import { EssentialsNotMetError, resolveCapabilities } from '@jsvision/core';

import { ApiClient, ApiError } from './api/client.ts';
import { ArgumentError, DEFAULT_SERVER_URL, parseArgs, type ParsedArgs } from './args.ts';
import { AuthService, type ResumeResult, type Session } from './auth.ts';
import { CatalogLive } from './catalog/live.ts';
import { CatalogStore } from './catalog/store.ts';
import { ConfigError, ConfigStore } from './config.ts';
import { runHeadlessMain } from './headless/run.ts';
import { capabilitiesOf, resolveMode, type ProfileMode } from './mode.ts';
import { SessionHubClient } from './hub/client.ts';
import { ConfigPathError } from './paths.ts';
import { ChatSessionController } from './session/controller.ts';
import { createCommandRegistry, ContextStore, type CommandContext, reportCommandError } from './terminal/commands.ts';
import { FeedBackedRenderer } from './terminal/feed-renderer.ts';
import { printStartupBanner } from './terminal/greeting.ts';
import { Prompter, releaseRawMode, startRepl } from './terminal/repl.ts';
import { sanitizeForTerminal, TerminalRenderer } from './terminal/renderer.ts';
import { JvApp } from './tui/jsvision/app.ts';
import type { LiveScreen } from './tui/contracts.ts';
import { startCatalogSafely } from './tui/startup.ts';

const VERSION = '0.1.2';

const HELP_LINES = [
  'aih — текстовый клиент AI Home (S3: живой ход, разрешения, прерывание)',
  '',
  'Использование:',
  '  aih                        вход по сохранённому профилю, иначе приглашение входа',
  '  aih login [--server URL]   явный вход; пароль спрашивается скрыто и не сохраняется',
  '  aih logout                 удалить локальные учётные данные этого профиля',
  '  aih [--server URL] [--project id] [--chat id] [--persona id] [--verbose]',
  '  aih --tui | --no-tui       явный выбор режима: по умолчанию — полноэкранный,',
  '                           --no-tui — строковый (явный флаг сильнее настройки',
  '                           профиля ui.mode=tui|repl|auto)',
  '  aih run <текст> [флаги]    один ход без интерактива: --json | --quiet | --timeout <сек ≤ 2147483> |',
  '                           --project <id|имя> | --chat <id> | --persona <id> | --model <модель> |',
  '                           --mode <режим>; «--» завершает флаги (текст может начинаться с «-»);',
  '                           текст обязателен; --server — только адрес сохранённого профиля',
  '                           исход — кодом выхода: 0 успех · 2 отказ или ошибка · 3 ход остановлен',
  '                           (таймер или Ctrl+C) · 4 нужен вход · 5 нужен человек (решение,',
  '                           которого headless дать не может) · 1 сбой чтения профиля',
  '  aih --help | --version',
  '',
  'Команды: /projects, /use <n|id> (0 — чаты без проекта), /chats, /open <n|id>,',
  '/new [название] [--persona <n|id>] [--model <модель>] [--mode <режим>], /personas, /talk <n|id>,',
  '/persona [n|id], /model [n|значение], /mode <режим> — настройки открытого чата (показать или сменить),',
  '/history [N], /stop, /queue [N], /restore, /help, /quit. /restore — только при сохранённом тексте «Стопа».',
  'При вводе «/» список команд фильтруется по префиксу: Tab дописывает, ↑/↓ водят выбор,',
  '←/→ листают страницы, Enter выполняет, Esc скрывает. Тот же стрелочный выбор открывают',
  '/use, /open и /talk без аргумента — проекты, чаты текущего контекста и персоны;',
  '/queue без аргумента — реплики очереди (Enter — полный текст, сообщение остаётся в очереди).',
  '«?» на пустой строке открывает текстовую справку текущего состояния (доступные команды и',
  'реальные клавиши момента); повторный «?» или Esc закрывают её; «?» в набранном тексте остаётся символом.',
  'Выход: /quit, второй Ctrl+C подряд или Ctrl+D.',
  '',
  'Живой ход: обычная строка отправляет сообщение, ответ печатается потоком.',
  'Разрешение инструмента: ↑/↓ + Enter — выбор; 1 или y — один раз, 3, n или Enter — отклонить.',
  'Ctrl+C во время хода — Interrupt (один за ход), второй Ctrl+C — выход; /stop — то же.',
  'После «Стопа» возвращённый текст сохраняется: /restore вставит его в строку, когда та свободна.',
  'Живой режим требует интерактивного терминала (stdin и stdout — TTY).',
  '',
  'Полноэкранный режим (по умолчанию): одно окно AI Home — навигатор проектов, «Недавних»',
  'и чатов слева, вкладки «Разговор/Очередь/Контекст» и лента с композером в центре',
  '(перенос строки живым терминалом не передаётся: Shift+Enter от Enter не отличается).',
  'Клавиши: F10 — меню, Alt+Р/О/К — вкладки, Alt+1 — навигатор (на узком экране — Dialog),',
  'Tab — переход фокуса, ↑/↓ — выбор, Enter/двойной клик — открыть, Ctrl+K — поиск,',
  'Ctrl+U — очередь, Ctrl+N — новый чат, Ctrl+T — тема, Ctrl+F — фильтр; мышь — клик выделяет,',
  'двойной клик открывает, колесо листает. Выход: «/quit» в композере, Alt+X, Ctrl+D;',
  'во время хода Esc или первый Ctrl+C останавливает его, второй Ctrl+C подряд выходит;',
  'Ctrl+Z останавливает процесс и возвращает shell (fg возвращает экран полным',
  'кадром; на Windows сворачивание не поддержано). Строковый клиент — по --no-tui;',
  'на неопознанном терминале без явного --tui клиент строковый автоматически.',
  '',
  'Headless (aih run): ни карточек разрешения, ни вопросов — «нужен человек» это код 5;',
  'ANSI в потоках нет; --json — одна итоговая строка {chatId,text,result,outcome,durationMs,error}.',
  'Коды выхода headless: 0 — успех · 2 — отказ или ошибка · 3 — таймаут или Ctrl+C ·',
  '4 — нужен вход · 5 — нужен человек (ответить на разрешение headless не может).',
  '',
  `Адрес сервера по умолчанию: ${DEFAULT_SERVER_URL}`,
  'Профиль: $XDG_CONFIG_HOME/aih или ~/.config/aih (Windows: %LOCALAPPDATA%\\aih);',
  'каталог 0700, credentials.json 0600.',
  'Выход из терминала не останавливает серверный ход.',
];

// ── общий жизненный цикл (CLI-TUI-10) ────────────────────────────────────────

/**
 * Точка текущего интерактивного пути («выход запрошен»), её будит сигнал. null —
 * пути нет: сигнал тогда обычное уступление процесса, как раньше.
 */
let wakeSignalExit: (() => void) | null = null;
/** Терминал текущего пути: сигнал возвращает его первым делом, не дожидаясь сети. */
let restoreCurrentTerminal: (() => void) | null = null;
/** Закрытый текущий путь: его hub'ы и разрешения. Один раз, что бы ни вызвало выход. */
let closeCurrentPath: (() => Promise<void>) | null = null;
let cleanupStarted: Promise<void> | null = null;
let signalExitRequested = false;

function requestSignalExit(): void {
  signalExitRequested = true;
  if (restoreCurrentTerminal !== null) {
    try {
      restoreCurrentTerminal();
    } catch {
      // Терминал мог закрыться раньше сигнала — это не причина не будить путь.
    }
  }
  if (wakeSignalExit === null) {
    // Интерактивного пути нет (вход, startup): поведение как раньше — процесс уступает
    // сигнал; держать его «на всякий случай» смысла нет.
    process.exit(1);
  }
  wakeSignalExit();
}

/**
 * Общий idempotent cleanup: повторные exit/signal/uncaughtException дают один
 * exit-набор. Отказ закрытия hub не меняет кода выхода и не мешает восстановлению
 * терминала — он уже сделан до этой строки.
 */
function runCleanup(): Promise<void> {
  if (cleanupStarted !== null) return cleanupStarted;
  const work = closeCurrentPath;
  cleanupStarted = work === null ? Promise.resolve() : work();
  return cleanupStarted;
}

/**
 * Сигналы — часть интерактивного пути, не процесса: listener'ы SIGINT/SIGTERM/SIGHUP
 * — активные ручки event loop, и оставленные после выхода они не дали бы процессу
 * завершиться. Сигнал не ждёт сеть: сначала терминал, потом закрытие — мёртвая сеть
 * не должна оставить сломанный терминал. В REPL путь именно такой. В TUI во время
 * экрана сигналы доделывает хост JSVision: он же держит терминал (свой слушатель
 * ставит run()) и завершает процесс conventional-кодом; SIGTSTP/SIGCONT — тоже его
 * дело (сворачивание и остановка не выход процесса). Здесь эти слушатели — только
 * окно до запуска экрана (флаги, handshake хаба), где терминала ещё нет.
 */
const attachedSignals: Array<[string, () => void]> = [];
function attachSignalHandlers(): void {
  if (attachedSignals.length > 0) return;
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
    const handler = (): void => { requestSignalExit(); };
    attachedSignals.push([signal, handler]);
    process.on(signal, handler);
  }
}

function removeSignalHandlers(): void {
  for (const [signal, handler] of attachedSignals.splice(0)) process.off(signal, handler);
}

/**
 * Контекст команд: один ApiClient на профиль, один ContextStore и один реестр.
 * Флаги выбора и команды идут через один и тот же реестр — разных путей к одним
 * и тем же ручкам нет.
 *
 * `feedOutput` (доработка CLI-TUI-9): в полноэкранном пути отчётность команд носит не
 * stdout, а лента вида — FeedBackedRenderer пишет её строки через presentExternal
 * контроллера, и их рисует кадр. Прямая запись в alternate screen сдвигала строки
 * терминала мимо кадра: diff рассинхронизировался, панель/статус/композер разъезжались.
 * Путь REPL не меняется: там прямой вывод и есть правильный.
 */
function createContext(
  session: Session,
  renderer: TerminalRenderer,
  hub: SessionHubClient,
  verbose: boolean,
  feedOutput = false,
): CommandContext {
  const api = new ApiClient(session.serverUrl);
  const ctx = new ContextStore();
  // В TUI единственный писатель экрана — кадр (JvApp): и контроллер, и команды
  // пользуются feed-backed писателем — его строки входят в ленту (presentExternal) или
  // в снимник (emit/flushOut контроллера) и рисуются кадром; в stdout мимо кадра не
  // идёт ничего. Тот же объект держит inputZone (prefill/permission) — шов, общий для
  // обоих путей. В REPL — прежний путь: оба пользуются одним прямым писателем.
  let feedSink: ChatSessionController | null = null;
  const commandRenderer = feedOutput
    ? new FeedBackedRenderer((line) => { feedSink?.presentExternal(line); })
    : renderer;
  const controller = new ChatSessionController({
    api, token: session.token, hub, renderer: commandRenderer, verbose,
    feedBackedOutput: feedOutput,
    // Строка контекста читает выбранный контекст из ContextStore: тот же источник
    // правды, что у заголовка и /history, а не отдельная копия выбора.
    contextSource: () => {
      const current = ctx.current;
      return {
        projectId: current.projectId,
        projectName: current.projectName,
        chatName: current.chat === null ? null : (typeof current.chat.name === 'string' ? current.chat.name.trim() : ''),
      };
    },
    // Сверка после reconnect, переименование и удаление чата меняют выбранный контекст:
    // заголовок и /history не должны жить старым снимком.
    events: {
      historyReplaced: (sessionId, history) => { ctx.replaceHistory(sessionId, history); },
      chatRenamed: (sessionId, name) => { ctx.renameChat(sessionId, name); },
      chatClosed: (sessionId) => { ctx.closeChat(sessionId); },
    },
  });
  if (feedOutput) feedSink = controller;
  return { api, token: session.token, ctx, renderer: commandRenderer, session: controller };
}

/** Флаги запуска выбирают контекст как обычный выбор: тот же реестр, тот же generation. */
async function applyStartupFlags(
  context: CommandContext,
  registry: ReturnType<typeof createCommandRegistry>,
  args: Extract<ParsedArgs, { kind: 'run' }>,
  renderer: TerminalRenderer,
): Promise<void> {
  const choices: Array<[string, string | null]> = [
    ['/use', args.projectId],
    ['/open', args.chatId],
    ['/talk', args.personaId],
  ];
  for (const [name, value] of choices) {
    if (value === null) continue;
    const spec = registry.find((item) => item.name === name);
    if (spec === undefined) continue;
    try {
      await spec.run(context, [value]);
    } catch (err) {
      // Отказ флага — та же строка, что отказ команды: REPL не роняется и не обходит права локально.
      reportCommandError(renderer, err);
    }
  }
}

/** Текст причины для строки замечания: та же форма, что читает общий сбой процесса. */
function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Отказ живого режима без интерактивного терминала (headless): строка входа остаётся
 * (профиль проверен), живой UI не начинается, ANSI и alternate screen в выводе их нет.
 */
function printHeadlessRefusal(renderer: TerminalRenderer, session: Session): number {
  // Без шапки pipe сохраняет строку входа: профиль проверен, вывод говорит, кто и куда идёт.
  renderer.print(`Вход: ${session.username} · ${session.serverUrl}`, 'success');
  renderer.error('Живой режим требует интерактивного терминала: stdin и stdout должны быть TTY.');
  renderer.print('Вход и выход из профиля без REPL: aih login / aih logout.', 'muted');
  return 1;
}

async function runRepl(
  renderer: TerminalRenderer,
  session: Session,
  args: Extract<ParsedArgs, { kind: 'run' }>,
): Promise<number> {
  // Шапка — до первого приглашения и до эха флагов: первым идёт заголовок, а не результат флагов.
  printStartupBanner(renderer, {
    version: VERSION, username: session.username, serverUrl: session.serverUrl,
  }, process.stdout.columns);

  // Стартовая строка контекста — тот же форматтер, что живой (CLI-UI-3a), и она же
  // заменяет статичную строку «вход выполнен»: после входа известны имя, связь и
  // состояние «готов к вводу»; проект/чат ещё не выбраны, модели ещё нет — строка
  // опускает их честно и заполнится с первыми фактами.
  renderer.setContext(
    {
      projectName: `вход: ${session.username}`,
      connection: 'online',
      kind: 'ready',
      stateText: 'готов к вводу',
    },
    process.stdout.columns,
  );

  const hub = new SessionHubClient({ serverUrl: session.serverUrl, getAccessToken: () => session.token });
  const registry = createCommandRegistry();
  const context = createContext(session, renderer, hub, args.verbose === true);

  // Сигнал и выход пути — один набор: terminal.close идемпотентен (свой флаг),
  // stop идемпотентен (свой guard), cleanup идемпотентен (свой guard).
  let exitResolve: (code: number) => void = () => {};
  const exited = new Promise<number>((resolve) => { exitResolve = resolve; });
  let terminalCloser: (() => void) | null = null;
  attachSignalHandlers();
  wakeSignalExit = () => { exitResolve(0); };
  restoreCurrentTerminal = () => { if (terminalCloser !== null) terminalCloser(); };
  closeCurrentPath = async () => {
    removeSignalHandlers();
    if (terminalCloser !== null) terminalCloser();
    try {
      await context.session!.close();
    } catch {
      // Закрытие канала не меняет кода выхода.
    }
  };

  try {
    await applyStartupFlags(context, registry, args, renderer);

    const code = await startRepl(renderer, {
      registry,
      // Тот же контекст команд, что читают команды: его читает и правило доступности
      // (фильтр, /help и выполнение — одна запись реестра).
      context,
      session: context.session ?? undefined,
      // Сигнал пути: закрыть TTY-терминал — ждущая строка проснётся eof, цикл выйдет
      // обычным finish (тот же порядок: settleInterrupt, close канала).
      onTtyOpen: (closeTerminal) => { terminalCloser = closeTerminal; },
      onCommand: async (name, cmdArgs) => {
        const spec = registry.find((item) => item.name === `/${name}`);
        if (spec === undefined) {
          renderer.error(`Неизвестная команда: /${name} — /help перечисляет доступное.`);
          return null;
        }
        try {
          await spec.run(context, cmdArgs);
        } catch (err) {
          // Все rejection команд ловятся здесь и печатаются renderer'ом: REPL продолжается.
          reportCommandError(renderer, err);
        }
        return null;
      },
    });
    // Нормальный выход пути (Ctrl+D, /quit): терминал закрыт самим startRepl.
    return await Promise.race([Promise.resolve(code), exited]);
  } finally {
    await runCleanup();
  }
}

/**
 * Полноэкранный путь (CLI-TUI-10, экран B — CLI-TUI-18). Порядок: идентичность профиля →
 * оба соединения (session и catalog — разные, без JoinSession у каталога) → поднятие
 * каталога (защищённое: отказ — замечание экрана, не падение) → тот же реестр и тот же
 * ContextStore → startup-флаги и выбор scope до первого кадра → живой экран
 * (JvApp.runLive). Выход: одна команда 'quit' (Alt+X, Ctrl+D, «/quit» в композере),
 * один cleanup, закрытие обоих hub'ов.
 *
 * Терминал экрана берёт библиотека: run() включает raw-mode и alternate screen ровно
 * один раз и возвращает их на любом выходе; SIGINT/SIGTERM/SIGHUP во время экрана
 * доделывает хост (возврат терминала + conventional-код), SIGTSTP/SIGCONT и resize —
 * тоже он. Своих слушателей enter/exit и сворачивания здесь нет.
 */
async function runTui(
  session: Session,
  args: Extract<ParsedArgs, { kind: 'run' }>,
  store: ConfigStore,
  renderer: TerminalRenderer,
): Promise<number> {
  if (signalExitRequested) return 0;

  // Идентичность профиля для каталога и «Недавних» (ключ записей serverUrl+userId).
  // В resume она пришла с проверкой токена; сразу после входа — один me(): без id
  // «Недавние» не связать с их человеком, а выдумывать id нельзя.
  const api = new ApiClient(session.serverUrl);
  let userId = session.userId;
  if (userId === null) {
    try {
      userId = (await api.me(session.token)).userId;
    } catch (err) {
      reportCommandError(renderer, err);
      return 1;
    }
  }

  const sessionHub = new SessionHubClient({ serverUrl: session.serverUrl, getAccessToken: () => session.token });
  const catalogHub = new SessionHubClient({ serverUrl: session.serverUrl, getAccessToken: () => session.token });
  const registry = createCommandRegistry();
  // feedOutput=true: отчётность команд и лента живут в снимнике, их рисует кадр (CLI-TUI-9 rework).
  const context = createContext(session, renderer, sessionHub, args.verbose === true, true);
  const catalogStore = new CatalogStore();
  const catalogLive = new CatalogLive({
    api, hub: catalogHub, store: catalogStore, token: session.token, userId,
  });
  // Каталог поднимается до экрана и до флагов: start() — подписка и handshake (свои
  // epoch); выбор сообщает ему тот же реестр, что и REPL (live.ts: «выбора здесь нет»,
  // вызывающий только сообщает смену). Без start() список проектов пуст всегда:
  // GET /api/projects не уходит (дефект 5a3ae5dd). Сам защищённый подъём — в
  // startCatalogSafely (tui/startup.ts): экран входит в любом случае, отказ хаба —
  // первая строка ленты (startupNotice), не падение; инвариант держат тесты
  // (test/catalog.test.ts, «TUI-старт»).
  let startupNotice = await startCatalogSafely(catalogLive);

  let exitedResolve: (code: number) => void = () => {};
  const signalExited = new Promise<number>((resolve) => { exitedResolve = resolve; });
  attachSignalHandlers();
  wakeSignalExit = () => { exitedResolve(0); };
  // Терминала до экрана нет — возвращать нечего; во время экрана его держит хост
  // библиотеки и возвращает своим слушателем на любом выходе, включая сигнал.
  restoreCurrentTerminal = () => {};
  let app: JvApp | null = null;
  closeCurrentPath = async () => {
    removeSignalHandlers();
    app?.stop();
    try {
      await context.session!.close();
    } catch {
      // Закрытие session-канала не меняет кода выхода.
    }
    try {
      await catalogLive.dispose();
    } catch {
      // Отказ закрытия каталога — отсутствие соединения, не падение выхода.
    }
  };

  try {
    // Startup-флаги и выбор scope — до сборки экрана: первый кадр стартует с уже
    // выбранным контекстом (тот же смысл, что «флаги до первого кадра» в старом
    // пути). Отказ выбора — та же строка замечания; она известна до конструкции экрана и
    // входит в startupNotice одним набором.
    await applyStartupFlags(context, registry, args, renderer);
    if (signalExitRequested) return 0;
    try {
      await catalogLive.setProject(context.ctx.current.projectId);
    } catch (err) {
      // Отказ выбора scope на мёртвом хабе: экран продолжается с тем, что есть.
      if (startupNotice === undefined) {
        startupNotice = `Каталог: ${errorText(err)}.`;
      }
    }

    // Экран B (JSVision) — основной TUI клиента (CLI-TUI-18). Тот же контроллер, что
    // читает реестр: он приходит через публичный шов LiveScreen (send/interrupt/
    // permission + snapshot/subscribe), не копией состояния. Геометрию и возможности
    // терминала определяет библиотека: viewport — текущий размер, caps — её же
    // детекция; внешний resize и полный кадр делает она (своего onTerminalResize нет).
    app = new JvApp({
      live: context.session as unknown as LiveScreen,
      registry,
      commandContext: context,
      loader: catalogLive,
      catalog: catalogStore,
      viewport: { width: process.stdout.columns ?? 80, height: process.stdout.rows ?? 24 },
      caps: resolveCapabilities().profile,
      startupNotice,
    });

    return await Promise.race([app.runLive(), signalExited]);
  } catch (err) {
    // Терминал не принят библиотекой (EssentialsNotMetError): та же честная
    // отказная строка, что у headless-решения mode.ts, а не текст самой ошибки.
    if (err instanceof EssentialsNotMetError) return printHeadlessRefusal(renderer, session);
    throw err;
  } finally {
    await runCleanup();
  }
}

async function main(): Promise<number> {
  const renderer = new TerminalRenderer();

  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (err) {
    if (err instanceof ArgumentError) {
      renderer.error(err.message);
      return 2;
    }
    throw err;
  }

  if (args.kind === 'help') {
    for (const line of HELP_LINES) renderer.print(line);
    return 0;
  }
  if (args.kind === 'version') {
    renderer.print(`aih ${VERSION}`);
    return 0;
  }

  let store: ConfigStore;
  try {
    store = new ConfigStore();
  } catch (err) {
    if (err instanceof ConfigPathError) {
      renderer.error(err.message);
      return 1;
    }
    throw err;
  }
  const auth = new AuthService(store);

  if (args.kind === 'logout') {
    return await auth.logout(renderer);
  }

  // Вход — строчный на любом режиме: Prompter заканчивается до alternate screen.
  if (args.kind === 'login') {
    const prompter = new Prompter(renderer);
    try {
      const session = await auth.loginInteractive(prompter, renderer, args.serverUrl);
      return session === null ? 1 : 0;
    } finally {
      prompter.close();
    }
  }

  // Headless-ход (CLI-HL-3): текст задан argv, интерактивного входа здесь нет. Авторизация
  // отвечает кодами, а не приглашением: профиля нет или токен истёк — 4, offline — 2.
  if (args.kind === 'run' && args.text !== null) {
    // --server headless-пути не переносит токен чужого профиля на другой адрес и не молчит
    // о подменённом: явный адрес сверяется с профилем до всякого сетевого вызова.
    // Своего профиля нет — сравнивать не с чем, и о нём скажет resume (код 4).
    if (args.serverUrl !== null) {
      const cfg = store.loadConfig();
      if (cfg !== null && cfg.serverUrl !== args.serverUrl) {
        renderer.error(
          `Флаг --server (${args.serverUrl}) не совпадает с адресом сохранённого профиля (${cfg.serverUrl}). ` +
          `Войдите на этот сервер: aih login --server ${args.serverUrl}`,
        );
        return 2;
      }
    }
    // Сбой проверки профиля (не 401 и не обрыв связи — их resume описывает сама) —
    // тот же разделитель кодов, что у остального headless-пути: отказ работы (2),
    // а не общий код 1 за пределами пути: скрипт ветвит по коду, а не по месту сбоя.
    let headlessResume: ResumeResult;
    try {
      headlessResume = await auth.resume();
    } catch (err) {
      if (err instanceof ApiError) {
        renderer.error(err.message);
        return 2;
      }
      throw err;
    }
    if (headlessResume.kind === 'session') {
      return await runHeadlessPath(args, headlessResume.session);
    }
    if (headlessResume.kind === 'offline') {
      renderer.error(`Нет связи с сервером ${headlessResume.serverUrl}.`);
      return 2;
    }
    if (headlessResume.kind === 'expired') {
      renderer.error('Токен истёк или был отозван (401).');
    } else {
      renderer.error('Профиль ещё не задан: сначала aih login.');
    }
    return 4;
  }

  // run: тихий старт по сохранённому профилю; login при каждом запуске нет.
  const resume = await auth.resume();
  if (resume.kind === 'session') {
    return await runSessionPath(renderer, store, resume.session, args);
  }

  if (resume.kind === 'offline') {
    renderer.error(`Нет связи с сервером ${resume.serverUrl}.`);
    renderer.print('Локальный профиль сохранён; повтор — следующая попытка.', 'muted');
    return 1;
  }

  if (resume.kind === 'expired') {
    renderer.error('Токен истёк или был отозван (401).');
    renderer.print('Локальный credentials.json удалён. Автоматического входа по сохранённому паролю нет.', 'muted');
  } else {
    renderer.print('Первый запуск: адрес сервера и учётные данные ещё не заданы.', 'muted');
  }

  const prompter = new Prompter(renderer);
  let session: Session | null;
  try {
    session = await auth.loginInteractive(prompter, renderer, null);
  } finally {
    prompter.close();
  }
  if (session === null) return 1;
  // После входа тот же путь, что при запуске по профилю: флаги и команды одного реестра.
  return await runSessionPath(renderer, store, session, args);
}

/**
 * Выбранный режим (mode.ts): флаг > профиль > auto-default (TUI на поддержанном
 * терминале, иначе REPL). Настройка читается как есть; её отказ (незнакомое значение) —
 * не молчаливый REPL, а явная строка и код 1.
 */
async function runSessionPath(
  renderer: TerminalRenderer,
  store: ConfigStore,
  session: Session,
  args: Extract<ParsedArgs, { kind: 'run' }>,
): Promise<number> {
  let profileMode: ProfileMode = null;
  try {
    profileMode = store.loadUiPrefs()?.mode ?? null;
  } catch (err) {
    if (err instanceof ConfigError) {
      renderer.error(err.message);
      renderer.print('Настройка профиля не прочитана; режим выбирается по умолчанию.', 'muted');
    } else {
      throw err;
    }
  }

  const decision = resolveMode(process.argv.slice(2), profileMode, capabilitiesOf());
  switch (decision.kind) {
    case 'headless':
      return printHeadlessRefusal(renderer, session);
    case 'error':
      renderer.error(decision.message);
      return 2;
    case 'tui':
      return await runTui(session, args, store, renderer);
    default:
      return await runRepl(renderer, session, args);
  }
}

/**
 * Путь headless-прогона (CLI-HL-3): те же зависимости, что у интерактивных путей
 * (ApiClient, SessionHubClient), но режим не выбирается — интерактива нет вовсе.
 * SIGINT ставится на процесс и снимается раннером; cleanup и закрытие канала — его дело.
 */
async function runHeadlessPath(args: Extract<ParsedArgs, { kind: 'run' }>, session: Session): Promise<number> {
  const api = new ApiClient(session.serverUrl);
  const hub = new SessionHubClient({ serverUrl: session.serverUrl, getAccessToken: () => session.token });
  return await runHeadlessMain(args, session, {
    api,
    hub,
    stdout: process.stdout,
    stderr: process.stderr,
    onSigint: (handler) => {
      process.on('SIGINT', handler);
      return () => { process.off('SIGINT', handler); };
    },
  });
}

main().then(
  (code) => { process.exitCode = code; },
  (err) => {
    // Сбой за пределами обёрнутых путей: снять raw-режим и режимы экрана, иначе
    // процесс останется на живом raw-stdin и не ответит на Ctrl+C. Затем — одна
    // строка, общий cleanup (тот же guard) и код выхода.
    if (restoreCurrentTerminal !== null) {
      try { restoreCurrentTerminal(); } catch { /* терминал мог закрыться раньше */ }
    }
    releaseRawMode();
    // Строка без терминала: та же санитизация, что у строк рендерера — raw-текст
    // исключения может нести управляющие последовательности, а вывод обещан машинным.
    const raw = err instanceof ConfigError || err instanceof Error ? err.message : String(err);
    process.stderr.write(`! ${sanitizeForTerminal(raw)}\n`);
    process.exitCode = 1;
    void runCleanup();
  },
);
