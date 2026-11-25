#!/usr/bin/env node
// Точка входа aih. Инвариант S1: пароль и JWT не проходят через argv и args.ts —
// их носит только auth.ts (скрытый prompt и тело POST).

import { ArgumentError, DEFAULT_SERVER_URL, parseArgs } from './args.ts';
import { AuthService } from './auth.ts';
import { ConfigError, ConfigStore } from './config.ts';
import { ConfigPathError } from './paths.ts';
import { Prompter, startRepl } from './terminal/repl.ts';
import { TerminalRenderer } from './terminal/renderer.ts';

const VERSION = '0.1.0';

const HELP_LINES = [
  'aih — текстовый клиент AI Home (S1: вход, профиль, каркас REPL)',
  '',
  'Использование:',
  '  aih                        вход по сохранённому профилю, иначе приглашение входа',
  '  aih login [--server URL]   явный вход; пароль спрашивается скрыто и не сохраняется',
  '  aih logout                 удалить локальные учётные данные этого профиля',
  '  aih --help | --version',
  '',
  `Адрес сервера по умолчанию: ${DEFAULT_SERVER_URL}`,
  'Профиль: $XDG_CONFIG_HOME/aih или ~/.config/aih (Windows: %LOCALAPPDATA%\\aih);',
  'каталог 0700, credentials.json 0600.',
  'Выход из терминала не останавливает серверный ход.',
  'Каталоги проектов/чатов (/projects, /chats…) и живой ход — следующие шаги (S2, S3).',
];

const S2_COMMANDS = ['projects', 'use', 'chats', 'open', 'new', 'personas', 'talk', 'history', 'stop'];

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
    renderer.print(`Вход: ${resume.session.username} · ${resume.session.serverUrl}`, 'success');
    return await startRepl(renderer, {
      onText: () => renderer.print('Живой ход в чате подключается следующим шагом (S3).', 'muted'),
      onCommand: (name) => {
        if (S2_COMMANDS.includes(name)) {
          renderer.print(`/${name} появится следующим шагом (S2).`, 'muted');
          return;
        }
        renderer.print(`Неизвестная команда: /${name} — /help перечисляет доступное в S1.`, 'muted');
      },
    });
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
  try {
    const session = await auth.loginInteractive(prompter, renderer, null);
    if (session === null) return 1;
  } finally {
    prompter.close();
  }
  renderer.print('Вход выполнен. Выберите проект: /projects (S2).', 'success');
  return 0;
}

main().then(
  (code) => { process.exitCode = code; },
  (err) => {
    // Управляемый конец вместо unhandled rejection: одна строка и код выхода.
    const text = err instanceof ConfigError || err instanceof Error ? err.message : String(err);
    process.stderr.write(`! ${text}\n`);
    process.exitCode = 1;
  },
);
