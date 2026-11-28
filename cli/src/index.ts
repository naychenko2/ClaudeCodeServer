#!/usr/bin/env node
// Точка входа aih. Инвариант S1: пароль и JWT не проходят через argv и args.ts —
// их носит только auth.ts (скрытый prompt и тело POST).

import { ApiClient } from './api/client.ts';
import { ArgumentError, DEFAULT_SERVER_URL, parseArgs, type ParsedArgs } from './args.ts';
import { AuthService, type Session } from './auth.ts';
import { ConfigError, ConfigStore } from './config.ts';
import { SessionHubClient } from './hub/client.ts';
import { ConfigPathError } from './paths.ts';
import { ChatSessionController } from './session/controller.ts';
import { createCommandRegistry, ContextStore, type CommandContext, reportCommandError } from './terminal/commands.ts';
import { printStartupBanner } from './terminal/greeting.ts';
import { Prompter, releaseRawMode, startRepl } from './terminal/repl.ts';
import { TerminalRenderer } from './terminal/renderer.ts';

const VERSION = '0.1.0';

const HELP_LINES = [
  'aih — текстовый клиент AI Home (S3: живой ход, разрешения, прерывание)',
  '',
  'Использование:',
  '  aih                        вход по сохранённому профилю, иначе приглашение входа',
  '  aih login [--server URL]   явный вход; пароль спрашивается скрыто и не сохраняется',
  '  aih logout                 удалить локальные учётные данные этого профиля',
  '  aih [--server URL] [--project id] [--chat id] [--persona id] [--verbose]',
  '  aih --help | --version',
  '',
  'Команды: /projects, /use <n|id> (0 — чаты без проекта), /chats, /open <n|id>,',
  '/new [название], /personas, /talk <n|id>, /history [N], /stop, /queue [N], /restore,',
  '/help, /quit. /restore — только при сохранённом тексте «Стопа».',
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
  `Адрес сервера по умолчанию: ${DEFAULT_SERVER_URL}`,
  'Профиль: $XDG_CONFIG_HOME/aih или ~/.config/aih (Windows: %LOCALAPPDATA%\\aih);',
  'каталог 0700, credentials.json 0600.',
  'Выход из терминала не останавливает серверный ход.',
];

/**
 * Контекст команд: один ApiClient на профиль, один ContextStore и один реестр.
 * Флаги выбора и команды идут через один и тот же реестр — разных путей к одним
 * и тем же ручкам нет.
 */
function createContext(
  session: Session,
  renderer: TerminalRenderer,
  hub: SessionHubClient,
  verbose: boolean,
): CommandContext {
  const api = new ApiClient(session.serverUrl);
  const ctx = new ContextStore();
  const controller = new ChatSessionController({
    api, token: session.token, hub, renderer, verbose,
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
  return { api, token: session.token, ctx, renderer, session: controller };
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

async function runRepl(
  renderer: TerminalRenderer,
  session: Session,
  args: Extract<ParsedArgs, { kind: 'run' }>,
): Promise<number> {
  // Живой ход построчный: неинтерактивные stdin/stdout отклоняются заранее, а не зависают.
  const interactive = Boolean((process.stdin as NodeJS.ReadStream).isTTY)
    && Boolean((process.stdout as NodeJS.WriteStream).isTTY);
  if (!interactive) {
    // Без шапки pipe сохраняет строку входа: профиль проверен, вывод говорит, кто и куда идёт.
    renderer.print(`Вход: ${session.username} · ${session.serverUrl}`, 'success');
    renderer.error('Живой режим требует интерактивного терминала: stdin и stdout должны быть TTY.');
    renderer.print('Вход и выход из профиля без REPL: aih login / aih logout.', 'muted');
    return 1;
  }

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
  try {
    await applyStartupFlags(context, registry, args, renderer);

    return await startRepl(renderer, {
      registry,
      // Тот же контекст команд, что читают команды: его читает и правило доступности
      // (фильтр, /help и выполнение — одна запись реестра).
      context,
      session: context.session ?? undefined,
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
  } finally {
    // startRepl уже закрыл канал по /quit или EOF; повторный stop идемпотентен.
    try {
      await hub.stop();
    } catch {
      // Остановка не должна менять код выхода.
    }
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

  if (args.kind === 'login') {
    const prompter = new Prompter(renderer);
    try {
      const session = await auth.loginInteractive(prompter, renderer, args.serverUrl);
      return session === null ? 1 : 0;
    } finally {
      prompter.close();
    }
  }

  // run: тихий старт по сохранённому профилю; login при каждом запуске нет.
  const resume = await auth.resume();
  if (resume.kind === 'session') {
    // Строку входа печатает runRepl: в шапке (интерактив) или отдельной строкой (pipe).
    return await runRepl(renderer, resume.session, args);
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
  return await runRepl(renderer, session, args);
}

main().then(
  (code) => { process.exitCode = code; },
  (err) => {
    // Сбой за пределами обёрнутых путей: снять raw-режим, иначе процесс останется на
    // живом raw-stdin и не ответит на Ctrl+C. Затем — одна строка и код выхода.
    releaseRawMode();
    const text = err instanceof ConfigError || err instanceof Error ? err.message : String(err);
    process.stderr.write(`! ${text}\n`);
    process.exitCode = 1;
  },
);
