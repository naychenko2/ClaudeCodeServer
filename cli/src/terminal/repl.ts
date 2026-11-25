// Repl и Prompter — единственный владелец stdin (§3 разреза). Скрытый ввод (пароль) —
// здесь же: auth.ts просит строки через Prompter и сам к stdin не прикасается.
// Минимальный построчный REPL S1: служебные команды и передача текста обработчику;
// каталоги проектов/чатов и живой ход подключает S2.

import { Writable } from 'node:stream';
import readline from 'node:readline';
import { TerminalRenderer } from './renderer.ts';

export type PromptResult = { value: string; cancelled: boolean };

// «Глухой» поток для скрытого ввода: readline эхо-ит набранное в свой output (на TTY
// он держит raw mode и печатает сам), поэтому молчание вместо эха — и есть сокрытие.
const SILENT = new Writable({ write(_chunk: unknown, _encoding: unknown, callback: () => void) { callback(); } });

type Output = NodeJS.WritableStream;

export class Prompter {
  private renderer: TerminalRenderer;
  // Один интерфейс на весь прогон: буферизованный пайпом ввод не теряется между
  // вопросами — строки идут в очередь и разбираются по порядку.
  private rl: readline.Interface | null = null;
  private queue: string[] = [];
  private waiters: Array<(result: PromptResult) => void> = [];
  private ended = false;

  constructor(renderer: TerminalRenderer) {
    this.renderer = renderer;
  }

  /** Открытая видимая строка ввода. Отменой считаются EOF и закрытие stdin. */
  async line(prompt: string): Promise<PromptResult> {
    return await this.ask(prompt, false);
  }

  /** Скрытый ввод: эхо readline уходит в «глухой» поток, набранное не попадает в лог. */
  async hidden(prompt: string): Promise<PromptResult> {
    const result = await this.ask(prompt, true);
    if (!result.cancelled) this.renderer.print('', 'plain'); // перевод строки после скрытого ввода
    return result;
  }

  close(): void {
    if (this.rl !== null) {
      this.rl.close();
      this.rl = null;
    }
  }

  private ensure(): readline.Interface {
    if (this.rl === null) {
      const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
      rl.on('line', (text: string) => {
        const waiter = this.waiters.shift();
        if (waiter !== undefined) waiter({ value: text, cancelled: false });
        else this.queue.push(text); // строка раньше вопроса: ждёт своего вопроса
      });
      rl.on('close', () => {
        this.ended = true;
        for (const waiter of this.waiters.splice(0)) waiter({ value: '', cancelled: true });
      });
      this.rl = rl;
    }
    return this.rl;
  }

  private async ask(prompt: string, hidden: boolean): Promise<PromptResult> {
    this.ensure();
    this.renderer.print(prompt, 'muted');
    if (this.ended) return { value: '', cancelled: true };
    const buffered = this.queue.shift();
    if (buffered !== undefined) return { value: buffered, cancelled: false };

    const iface = this.rl as readline.Interface & { output: Output };
    const realOutput = hidden ? iface.output : null;
    if (hidden) iface.output = SILENT;
    try {
      return await new Promise<PromptResult>((resolve) => { this.waiters.push(resolve); });
    } finally {
      if (hidden && realOutput !== null) iface.output = realOutput;
    }
  }
}

export type ReplHandler = {
  /** Текст без slash-префикса — сообщение хода (живой ход подключает S3). */
  onText: (text: string) => void;
  /** Slash-команда с аргументами. */
  onCommand: (name: string, args: string[]) => void;
};

export const HELP_LINES = [
  'Команды S1: /help — эта справка, /quit — выйти.',
  'Каталоги проектов и чатов (/projects, /chats, /open, /new) — следующий шаг (S2).',
  'Выход из терминала не останавливает серверный ход.',
];

/** Построчный REPL: единственный читатель stdin после входа. Возвращает код выхода процесса. */
export async function startRepl(renderer: TerminalRenderer, handler: ReplHandler): Promise<number> {
  const prompter = new Prompter(renderer);
  renderer.status('aih · вход выполнен · /help — справка, /quit — выход');
  try {
    for (;;) {
      const { value, cancelled } = await prompter.line('› ');
      if (cancelled) return 0; // EOF/Ctrl+C в покое: локальный клиент закрывается
      const text = value.trim();
      if (text === '') continue;
      if (text === '/quit') return 0;
      if (text === '/help') {
        for (const line of HELP_LINES) renderer.print(line, 'muted');
        continue;
      }
      if (text.startsWith('/')) {
        const [name, ...args] = text.slice(1).split(/\s+/);
        handler.onCommand(name ?? '', args);
        continue;
      }
      handler.onText(text);
    }
  } finally {
    prompter.close();
  }
}
