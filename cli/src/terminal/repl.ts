// Repl и ввод — единственный владелец stdin (§3 разреза). Одна очередь строк и один
// редактор подсказки: второй readline для popup не создаётся, и ни фильтр, ни Tab, ни Esc
// команду не запускают — выполняет только Enter, ровно один раз.
//
// Две дороги ввода, один владелец:
//  • Prompter — readline на реальном TTY (скрытый пароль входа и построчный REPL).
//    readline отдаёт целые строки: Tab и Esc как отдельные ключи на этой дороге появятся
//    вместе с raw-mode вводом (permission-диалог и Ctrl+C — S3), на том же редакторе.
//  • LineInput — чтение байтов из переданного потока (тесты, pipe): те же строки плюс
//    Tab/Esc как ключи; на них держится проверка поведения реестра и клавиш.

import { Writable } from 'node:stream';
import type { Readable } from 'node:stream';
import readline from 'node:readline';
import { type CommandRegistry, type CommandSpec, completionInput, filterByPrefix, formatCommandLines, helpLines, reportCommandError } from './commands.ts';
import type { LiveSession } from '../session/controller.ts';
import { TerminalRenderer } from './renderer.ts';

/**
 * Итог ожидания строки. `cleared` — строку снял Ctrl+C в покое (REPL продолжается),
 * `eof` — ввод закрыт (Ctrl+D, конец потока, закрытие stdin): это выход.
 */
export type PromptResult = { value: string; cancelled: boolean; reason?: 'eof' | 'cleared' };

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
  private paused = false;
  private ended = false;
  /** Наблюдатель каждой строки ввода: первый, до ожидающего вопроса. */
  onLine: ((text: string) => void) | null = null;
  /** Наблюдатель Ctrl+C: пока он есть, readline не закрывается — очередь строки остаётся. */
  onSigint: (() => void) | null = null;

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

  /**
   * Закрыть строку ввода как пользовательский конец строки (Ctrl+C в покое):
   * ждущий вопрос получает cancelled. Сам readline остаётся — следующая строка возможна.
   */
  closeInput(): void {
    const waiter = this.waiters.shift();
    if (waiter !== undefined) waiter({ value: '', cancelled: true, reason: 'cleared' });
  }

  /**
   * Отдать строки наблюдателю, а не ожидающему вопросу: так REPL читает свою очередь
   * раньше, чем авторизация прочитает строку как ответ на свой prompt.
   */
  pause(): void { this.paused = true; }

  /** Вернуть очередь ожидающим вопросам (REPL закончил разбор своей строки). */
  resume(): void {
    if (!this.paused) return;
    this.paused = false;
    for (const text of this.queue.splice(0)) {
      const waiter = this.waiters.shift();
      if (waiter !== undefined) waiter({ value: text, cancelled: false });
      else this.queue.push(text);
    }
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
      rl.on('line', (text: string) => this.deliver(text));
      rl.on('SIGINT', () => {
        // Без слушателя readline закрылся бы сам и второй Ctrl+C уже не было бы.
        if (this.onSigint !== null) this.onSigint();
        else this.close();
      });
      rl.on('close', () => {
        this.ended = true;
        for (const waiter of this.waiters.splice(0)) waiter({ value: '', cancelled: true, reason: 'eof' });
      });
      this.rl = rl;
    }
    return this.rl;
  }

  private deliver(text: string): void {
    if (this.onLine !== null) this.onLine(text);
    if (this.paused) return;
    const waiter = this.waiters.shift();
    if (waiter !== undefined) waiter({ value: text, cancelled: false });
    else this.queue.push(text);
  }

  private async ask(prompt: string, hidden: boolean): Promise<PromptResult> {
    this.ensure();
    this.renderer.print(prompt, 'muted');
    if (this.ended) return { value: '', cancelled: true, reason: 'eof' };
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

/** Построчный читатель байтового потока: \n кончает строку, прочие байты — её содержимое. */
export class LineInput {
  private pending = '';
  private lines: string[] = [];
  private waiters: Array<(line: string | null) => void> = [];
  private ended = false;

  constructor(stream: Readable) {
    stream.on('data', (chunk: Buffer | string) => this.push(String(chunk)));
    stream.on('end', () => this.finish());
    stream.on('close', () => this.finish());
  }

  /** Следующая строка; null — ввод закончен (EOF). */
  async next(): Promise<string | null> {
    const buffered = this.lines.shift();
    if (buffered !== undefined) return buffered;
    if (this.ended) return null;
    return await new Promise<string | null>((resolve) => { this.waiters.push(resolve); });
  }

  private push(text: string): void {
    this.pending += text;
    for (;;) {
      const at = this.pending.indexOf('\n');
      if (at < 0) break;
      const line = this.pending.slice(0, at);
      this.pending = this.pending.slice(at + 1);
      this.deliver(line);
    }
  }

  private finish(): void {
    if (this.ended) return;
    this.ended = true;
    if (this.pending.length > 0) {
      const line = this.pending;
      this.pending = '';
      this.deliver(line);
    }
    for (const waiter of this.waiters.splice(0)) waiter(null);
  }

  private deliver(line: string): void {
    const waiter = this.waiters.shift();
    if (waiter !== undefined) waiter(line);
    else this.lines.push(line);
  }
}

/**
 * Редактор одной строки ввода с подсказкой: состояние одно на REPL.
 * Подсказка открыта, пока в начале «/» и в набранном нет пробела (тот же признак, что в
 * макете); после пробела начинаются аргументы — список закрывается, текст остаётся.
 */
class CompletionEditor {
  private buffer = '';
  private candidates: CommandSpec[] = [];
  private index = 0;
  private lastPrefix: string | null = null;

  private readonly registry: CommandRegistry;
  private readonly renderer: TerminalRenderer;

  // Параметр-свойство класса здесь нельзя: тесты исполняются strip-only mode Node,
  // который его не поддерживает.
  constructor(registry: CommandRegistry, renderer: TerminalRenderer) {
    this.registry = registry;
    this.renderer = renderer;
  }

  static showsCompletion(text: string): boolean {
    return text.startsWith('/') && !/\s/.test(text);
  }

  get open(): boolean { return this.candidates.length > 0; }

  /** Начать новую строку: префикс и выбор не переносятся из предыдущей. */
  reset(): void {
    this.buffer = '';
    this.candidates = [];
    this.index = 0;
    this.lastPrefix = null;
  }

  /** Набрать текст (строка пайпа или обычная строка TTY): список обновляется по префиксу. */
  type(text: string): void {
    this.buffer = text;
    this.lastPrefix = null;
    this.refresh();
  }

  private refresh(): void {
    if (!CompletionEditor.showsCompletion(this.buffer)) {
      this.candidates = [];
      this.index = 0;
      this.lastPrefix = null;
      return;
    }
    this.candidates = filterByPrefix(this.registry, this.buffer);
    if (this.candidates.length === 0) { this.index = 0; return; }
    if (this.lastPrefix !== this.buffer) {
      this.lastPrefix = this.buffer;
      this.index = 0; // первый результат выбран сразу
    }
    if (this.index >= this.candidates.length) this.index = this.candidates.length - 1;
  }

  draw(): void {
    if (this.candidates.length === 0) return;
    this.renderer.suggestions(formatCommandLines(this.registry, this.candidates), this.index);
  }

  /** Tab дописывает выбранную команду и НЕ выполняет её. */
  tab(): void {
    const spec = this.candidates[this.index];
    if (spec === undefined) return;
    this.buffer = completionInput(this.buffer, spec);
    this.refresh(); // после пробела подсказка закрывается
  }

  /** Esc скрывает список, ничего не стирая и не выполняя. */
  dismiss(): void {
    this.candidates = [];
    this.index = 0;
  }

  move(delta: number): void {
    if (this.candidates.length === 0) return;
    const next = this.index + delta;
    if (next < 0 || next >= this.candidates.length) return;
    this.index = next;
  }

  /**
   * Готовая строка для выполнения: если список открыт — выбранная запись реестра
   * (Enter выполняет её, а не набранный префикс), иначе — как набрано.
   */
  submitLine(): string {
    const spec = this.candidates[this.index];
    if (this.candidates.length > 0 && spec !== undefined) {
      return spec.acceptsArgument ? `${spec.name} ` : spec.name;
    }
    return this.buffer;
  }
}

export type ReplOptions = {
  /** Единый реестр slash-команд: из него же строятся подсказка и /help. */
  registry: CommandRegistry;
  /** Выполнить slash-команду. Возвращает null (REPL продолжается) или код выхода процесса. */
  onCommand: (name: string, args: string[]) => Promise<number | null> | number | null;
  /** Текст без slash-префикса — сообщение хода, если живого канала нет. */
  onText?: (text: string) => void | Promise<void>;
  /** Живой ход: сообщения, разрешения, Interrupt и выход. */
  session?: LiveSession;
  /** Источник строк для неинтерактивного ввода и тестов; на TTY не используется. */
  input?: Readable;
};

function splitCommand(text: string): { name: string; args: string[] } {
  const parts = text.trim().slice(1).split(/\s+/);
  return { name: parts[0] ?? '', args: parts.slice(1) };
}

/**
 * Построчный REPL: единственный читатель stdin после входа. Возвращает код выхода процесса.
 * Ошибка команды не роняет REPL: rejection ловит этот цикл и печатает renderer.
 */
export async function startRepl(renderer: TerminalRenderer, options: ReplOptions): Promise<number> {
  const { registry, session } = options;
  const editor = new CompletionEditor(registry, renderer);
  // Явно переданный источник — всегда путь строк и ключей: он и есть форма теста и pipe.
  const isTty = options.input === undefined && Boolean((process.stdin as NodeJS.ReadStream).isTTY);

  /** Одна строка в разборе: повторный Enter после выполнения не запускает её второй раз. */
  let inFlight = false;
  /** Interrupt, отправленный первым Ctrl+C: на выходе дожидаемся его завершения. */
  let interruptInFlight: Promise<unknown> | null = null;

  /** Выход: дождаться Interrupt и закрыть живой канал; LeaveSession не прерывает ход. */
  const finish = async (code: number): Promise<number> => {
    if (interruptInFlight !== null) {
      try {
        await interruptInFlight;
      } catch {
        // Отказ Interrupt уже напечатан контроллером.
      }
    }
    if (session !== undefined && code === 0) {
      try {
        await session.close();
      } catch {
        // Закрытие канала не должно менять код выхода.
      }
    }
    return code;
  };

  const runLine = async (raw: string): Promise<number | null> => {
    if (inFlight) return null; // строка уже разбирается: второго выполнения нет
    const text = raw.trim();
    if (text === '') return null;
    if (text === '/quit') return 0; // ход остаётся на сервере: это прямо говорит /help
    inFlight = true;
    try {
      if (text.startsWith('/')) {
        const { name, args } = splitCommand(text);
        const known = registry.some((spec) => spec.name === `/${name}`);
        if (!known) {
          // Неизвестная команда — подсказка и 0 сетевых вызовов (§7.3).
          renderer.error(`Неизвестная команда: /${name} — /help перечисляет доступное.`);
          return null;
        }
        if (name === 'help') {
          for (const line of helpLines(registry)) renderer.print(line, 'muted');
          return null;
        }
        return await options.onCommand(name, args);
      }
      // Ожидающее разрешение перехватывает обычную строку: y/n/Enter — ответ, а не ход.
      if (session !== undefined && session.hasPendingPermission()) {
        await session.answerPermission(text);
        return null;
      }
      if (session !== undefined) await session.send(text);
      else if (options.onText !== undefined) await options.onText(text);
      else renderer.print('Живой ход не подключён в этом режиме.', 'muted');
      return null;
    } finally {
      inFlight = false;
      editor.reset();
    }
  };

  /**
   * Ctrl+C. Во время хода: первый — один Interrupt, второй подряд — выход (без второго
   * Interrupt). В покое: первый очищает ввод, второй подряд — выход (§5 разреза).
   */
  let ctrlC = 0;
  let exiting = false;
  const handleSigint = (): { exit: boolean; clear: boolean } => {
    ctrlC += 1;
    if (session !== undefined && session.isBusy()) {
      if (ctrlC === 1) {
        renderer.print('^C — прерываю ход…', 'muted');
        interruptInFlight = session.interrupt().catch((err) => { reportCommandError(renderer, err); });
        return { exit: false, clear: false };
      }
      exiting = true;
      return { exit: true, clear: true };
    }
    if (ctrlC === 1) {
      renderer.print('Ввод очищен. Второй Ctrl+C подряд — выход.', 'muted');
      return { exit: false, clear: true };
    }
    exiting = true;
    return { exit: true, clear: true };
  };

  if (isTty) {
    // TTY: readline остаётся единственным читателем stdin — и для REPL, и для разрешений.
    const prompter = new Prompter(renderer);
    prompter.onLine = (text: string) => {
      if (CompletionEditor.showsCompletion(text)) {
        // Живая подсказка: список по префиксу до нажатия Enter.
        prompter.pause();
        editor.type(text);
        editor.draw();
        prompter.resume();
      }
    };
    prompter.onSigint = () => {
      const action = handleSigint();
      if (action.clear) prompter.closeInput();
    };
    renderer.status('aih · вход выполнен · /help — справка, /quit — выход');
    for (;;) {
      const { value, cancelled, reason } = await prompter.line('› ');
      if (exiting) return await finish(0);
      if (cancelled) {
        if (reason === 'cleared') continue; // Ctrl+C в покое: строка снята, REPL живёт
        // EOF (Ctrl+D) при живом соединении: ожидающие разрешения отклоняются.
        if (session !== undefined) {
          try {
            await session.denyPendingOnEof();
          } catch {
            // Отклонение — best effort: связи могло уже не быть.
          }
        }
        return await finish(0);
      }
      ctrlC = 0;
      const code = await runLine(value);
      if (code !== null) return await finish(code);
    }
  }

  // Не-TTY (тесты, pipe): строки и ключи приходят из переданного потока.
  const lineInput = new LineInput(options.input ?? process.stdin);
  renderer.status('aih · вход выполнен · /help — справка, /quit — выход');
  for (;;) {
    const raw = await lineInput.next();
    if (raw === null) {
      if (session !== undefined) {
        try {
          await session.denyPendingOnEof();
        } catch {
          // Связи нет — сервер закроет запрос по таймауту.
        }
      }
      return await finish(0);
    }
    // Одна строка потока = один клавишный жест. \r — Enter по текущему буферу, \x1e —
    // набор текста без выполнения (им держится тест: «набранное видно, команда не ушла»),
    // \x1b — Esc, \t — Tab, \x1b[A / \x1b[B — выбор в списке, \x03 — Ctrl+C.
    if (raw === '\x03') {
      const action = handleSigint();
      if (action.exit) return await finish(0);
      continue;
    }
    if (raw === '\r') {
      ctrlC = 0;
      const code = await runLine(editor.submitLine()); // Enter: выбранная запись или как набрано
      if (code !== null) return await finish(code);
      continue;
    }
    if (raw === '\t') { editor.tab(); editor.draw(); continue; }
    if (raw === '\x1b') { editor.dismiss(); continue; }
    if (raw === '\x1b[A') { editor.move(-1); editor.draw(); continue; }
    if (raw === '\x1b[B') { editor.move(1); editor.draw(); continue; }
    const typed = raw.startsWith('\x1e') ? raw.slice(1) : raw;
    editor.type(typed);
    editor.draw(); // список показывается сразу при наборе «/» и фильтруется по префиксу
    if (raw.startsWith('\x1e')) continue; // набрано без выполнения
    ctrlC = 0;
    const code = await runLine(editor.submitLine()); // Enter по набранной строке
    if (code !== null) return await finish(code);
  }
}
