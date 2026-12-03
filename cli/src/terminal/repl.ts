// Repl и ввод — единственный владелец stdin (§3 разреза). Одна очередь строк, один
// буфер и один редактор подсказки: второй readline для popup не создаётся, и ни фильтр,
// ни Tab, ни Esc команду не запускают — выполняет только Enter, ровно один раз.
//
// Общие примитивы вынесены в отдельные модули (CLI-TUI-5, §2 разреза полноэкранного
// клиента) — здесь остаётся то, что владеет терминалом:
//  • редактор строки без печати и ANSI — terminal/completion-editor.ts (CompletionEditor,
//    NO_LINE, emptyFilterLine): он отдаёт строки подсказки через renderLines(), печатает
//    их владелец зоны (draw ниже, printEditorLines для строчной формы);
//  • разбор строки намерения и цепочка Ctrl+C по turnSeq — terminal/interrupt-chain.ts
//    (lineIntent, InterruptChain): они решают «выйти / снять строку / прервать», печатает
//    решение этот REPL.
// «/-список» — не отдельный механизм ввода: его держит общий TextPicker (text-picker.ts),
// тот же, к которому подключаются следующие интерактивные вопросы. «?»-справка (CLI-UI-3f)
// — тоже не отдельный механизм: тот же input mode с режимом help, та же зона ввода, тот же
// буфер. Второй readline для неё нет; текст «?» в непустом буфере остаётся текстом.
//
// Три дороги ввода, один владелец:
//  • ReplTerminal — raw-режим на реальном TTY: подсказка по префиксу обновляется на каждом
//    нажатии, Tab дописывает, Esc скрывает, стрелки водят выбор и курсор.
//  • Prompter — readline для входа: скрытый пароль и ввод адреса/логина (подсказок там нет).
//  • LineInput — чтение байтов из переданного потока (тесты, pipe): те же строки и ключи;
//    на них держится проверка поведения реестра и клавиш без терминала.

import { Writable } from 'node:stream';
import type { Readable } from 'node:stream';
import readline from 'node:readline';
import {
  type CommandContext, type CommandRegistry, type HelpState, type ListChoice,
  isCommandAvailable, formatHelpLines, helpLines, printQueuedText, reportCommandError,
} from './commands.ts';
import { CompletionEditor, NO_LINE } from './completion-editor.ts';
import { type SigintAction, InterruptChain, lineIntent } from './interrupt-chain.ts';
import type { PendingMessage } from '../protocol/serverMessages.ts';
import type { LiveSession } from '../session/controller.ts';
import { TerminalRenderer, type InputZone } from './renderer.ts';

// Разбор строки и тип намерения живут в interrupt-chain.ts; REPL — их потребитель,
// и они остаются частью его контракта (тесты и вызывающие импортируют их отсюда).
export { type LineIntent, lineIntent } from './interrupt-chain.ts';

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
  private ended = false;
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
 * Печать строк редактора в строчной форме (не-TTY): строки через renderer.suggestions
 * (пустой результат фильтра — одной строкой без маркера: он уже в renderLines()),
 * открытый выбор печатается вместо фильтра. Это тот же вывод, что делал editor.draw():
 * редактор его не печатает (CLI-TUI-5), печатает владелец строки.
 */
function printEditorLines(renderer: TerminalRenderer, editor: CompletionEditor): void {
  const lines = editor.renderLines();
  if (lines.length === 0) return;
  renderer.suggestions(lines, -1);
}

/**
 * Одиночный Esc ждёт не дольше этого: иначе скрытие списка приходит с задержкой в полсекунды.
 * `escapeCodeTimeout` во втором аргументе `emitKeypressEvents` читается внутренним API Node
 * (проверено фактически: 30 мс — Esc распознаётся через 30 мс, без ключа — через ~500 мс),
 * поэтому значение ниже действительно сокращает задержку, а не создаёт видимость настройки.
 */
const ESCAPE_TIMEOUT_MS = 30;

type KeypressKey = { name?: string; ctrl?: boolean; meta?: boolean; shift?: boolean };
type RawCapable = NodeJS.ReadStream & { setRawMode?: (mode: boolean) => void };

/**
 * Строка ввода на настоящем терминале: raw-режим и посимвольные ключи.
 * Tab дописывает выбранную команду, Esc скрывает список, стрелки водят выбор и курсор,
 * Enter отдаёт строку ровно один раз. Зона ввода (подсказка и строка) уступает место
 * внешней печати через `renderer.inputZone`, поэтому ответ сервера её не перемешивает.
 */
export class ReplTerminal {
  private readonly renderer: TerminalRenderer;
  /** Владелец строки и сохранённой копии черновика в TTY-форме (его спрашивает returnPendingDraft). */
  readonly editor: CompletionEditor;
  private readonly input: NodeJS.ReadStream;
  private readonly out: NodeJS.WritableStream;
  private readonly zone: InputZone;
  private readonly queue: string[] = [];
  private waiters: Array<(result: PromptResult) => void> = [];
  private buffer = '';
  private cursor = 0;
  private rendered = 0;
  private prompt = '› ';
  private closed = false;
  private rawMode = false;
  /** Наблюдатель Ctrl+C: пока он есть, терминал закрывает REPL, а не сам ввод. */
  onSigint: (() => void) | null = null;

  constructor(
    renderer: TerminalRenderer,
    registry: CommandRegistry,
    input: NodeJS.ReadStream = process.stdin,
    out: NodeJS.WritableStream = process.stdout,
    context?: CommandContext,
    session?: LiveSession,
  ) {
    this.renderer = renderer;
    // Среду редактора (ширину и признак потока) даёт эта зона: редактор не знает
    // TerminalRenderer'а — тот же шов даст TUI (CLI-TUI-5).
    this.editor = new CompletionEditor(
      registry,
      { width: () => this.renderer.width, isStreaming: () => this.renderer.streaming },
      context,
      session,
    );
    this.input = input;
    this.out = out;
    const stream = input as RawCapable;
    if (typeof stream.setRawMode === 'function') {
      stream.setRawMode(true);
      this.rawMode = true;
    }
    stream.resume();
    // Таймаут разбора одиночного Esc: без него список скрывался бы через полсекунды.
    readline.emitKeypressEvents(input, { escapeCodeTimeout: ESCAPE_TIMEOUT_MS } as unknown as readline.Interface);
    input.on('keypress', this.onKey);
    this.zone = {
      hide: () => { this.erase(); },
      show: () => { this.restore(); },
      prefill: (text: string) => this.prefill(text),
      // Выбор разрешения (CLI-UI-3d): тот же шов inputZone, что prefill — контроллер
      // подключает диалог к строке, не печатая его в ленту вторично.
      openPermission: () => { this.openPermission(); },
      // Снятие запроса вернуло черновик, который он съел: тот же шов, что prefill.
      returnPendingDraft: () => { this.returnPendingDraft(); },
    };
    renderer.inputZone = this.zone;
  }

  /** Следующая строка. Отмена — EOF (Ctrl+D, закрытие ввода) или снятие Ctrl+C в покое. */
  async line(prompt: string): Promise<PromptResult> {
    if (this.closed) return { value: '', cancelled: true, reason: 'eof' };
    this.prompt = prompt;
    const buffered = this.queue.shift();
    if (buffered !== undefined) return { value: buffered, cancelled: false };
    if (this.buffer === '') this.editor.reset();
    this.draw();
    return await new Promise<PromptResult>((resolve) => { this.waiters.push(resolve); });
  }

  /** Ctrl+C в покое: строка снята, REPL живёт. Ждущий вопрос получает cancelled. */
  closeInput(): void {
    if (this.closed) return;
    this.resetEditing();
    const waiter = this.waiters.shift();
    if (waiter !== undefined) waiter({ value: '', cancelled: true, reason: 'cleared' });
    else this.draw();
  }

  /** Открыть picker очереди в редакторе этой зоны (CLI-UI-3c /queue). */
  openQueue(source: () => readonly PendingMessage[], isBusy: () => boolean): void {
    this.editor.openQueue(source, isBusy);
    this.draw();
  }

  /**
   * Открыть стрелочный выбор списка в редакторе этой зоны (CLI-UI-3e /use, /open,
   * /talk без аргумента): тот же шов, что openQueue/prefill — команда даёт пункты и
   * их строки, редактор держит клавиши и рисует окно над строкой ввода.
   */
  openList<T>(request: ListChoice<T>): void {
    this.editor.openList(request);
    this.draw();
  }

  /**
   * Открыть выбор разрешения в редакторе этой зоны (CLI-UI-3d): тот же шов, что
   * openQueue/prefill — владелец строки подключает свой шов, контроллер пользуется
   * им при приходе permission_request. Черновик при этом не трогается.
   */
  openPermission(): void {
    this.editor.openPermission();
    this.draw();
  }

  /**
   * Вернуть на строку черновик, съеденный разрешением (его снятие): тот же приоритет,
   * что у prefill — занятый новой правкой буфер не затирается. Кадр после возврата —
   * обычный: строка с текстом, никакого эха (это не выполненная строка).
   */
  returnPendingDraft(): void {
    if (this.closed || this.buffer !== '') return;
    if (!this.editor.returnPendingDraft()) return;
    this.buffer = this.editor.text;
    this.cursor = this.buffer.length;
    this.draw();
  }

  /** Состояние для /help-справки: те же факты, что у «?»-справки этого редактора. */
  helpState(): HelpState {
    return this.editor.helpState();
  }

  /**
   * Предзаполнить строку ввода текстом, который вернул сервер (composer_restore): он
   * ставится в ПУСТОЙ буфер, человек правит и жмёт Enter. Набранный черновик важнее
   * (тот же приоритет, что на вебе) — тогда буфер не трогается. true — текст лёг в буфер
   * и виден; false — буфер занят или терминал закрыт, ничего не изменилось.
   */
  prefill(text: string): boolean {
    if (this.closed || this.buffer !== '') return false;
    this.buffer = text;
    this.cursor = text.length;
    this.refresh();
    this.draw();
    return true;
  }

  /** Выход: снять зону ввода, вернуть терминал в построчный режим и разбудить ждущих. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.erase();
    this.input.removeListener('keypress', this.onKey);
    if (this.renderer.inputZone === this.zone) this.renderer.inputZone = null;
    if (this.rawMode) {
      try {
        (this.input as RawCapable).setRawMode?.(false);
      } catch {
        // Терминал мог закрыться раньше — возвращать режим уже некому.
      }
      this.rawMode = false;
    }
    this.input.pause();
    for (const waiter of this.waiters.splice(0)) waiter({ value: '', cancelled: true, reason: 'eof' });
    this.queue.splice(0);
  }

  private readonly onKey = (str: string | undefined, key: KeypressKey): void => {
    if (this.closed) return;
    const name = key?.name ?? '';
    if (key?.ctrl === true) {
      if (name === 'c') { this.sigint(); return; }
      if (name === 'd') { this.close(); return; }
      return;
    }
    if (name === 'return' || name === 'enter') { this.submit(); return; }
    if (name === 'tab') {
      this.editor.tab();
      this.buffer = this.editor.text;
      this.cursor = this.buffer.length;
      this.draw();
      return;
    }
    if (name === 'escape') { this.editor.dismiss(); this.draw(); return; }
    if (name === 'up') { this.editor.move(-1); this.draw(); return; }
    if (name === 'down') { this.editor.move(1); this.draw(); return; }
    // ←/→ — общий жест списков: при открытом picker'е они листают страницы, при
    // закрытом (или в обычном тексте) — водят курсор строки.
    if (name === 'left') {
      if (this.editor.open) { this.editor.page(-1); this.draw(); return; }
      if (this.cursor > 0) { this.cursor -= 1; this.draw(); }
      return;
    }
    if (name === 'right') {
      if (this.editor.open) { this.editor.page(1); this.draw(); return; }
      if (this.cursor < this.buffer.length) { this.cursor += 1; this.draw(); }
      return;
    }
    if (name === 'home') { this.cursor = 0; this.draw(); return; }
    if (name === 'end') { this.cursor = this.buffer.length; this.draw(); return; }
    if (name === 'backspace') {
      if (this.cursor > 0) {
        this.buffer = this.buffer.slice(0, this.cursor - 1) + this.buffer.slice(this.cursor);
        this.cursor -= 1;
        this.refresh();
        this.draw();
      }
      return;
    }
    if (name === 'delete') {
      if (this.cursor < this.buffer.length) {
        this.buffer = this.buffer.slice(0, this.cursor) + this.buffer.slice(this.cursor + 1);
        this.refresh();
        this.draw();
      }
      return;
    }
    if (key?.meta === true) return;
    if (str === undefined || str === '') return;
    this.buffer = this.buffer.slice(0, this.cursor) + str + this.buffer.slice(this.cursor);
    this.cursor += str.length;
    this.refresh();
    this.draw();
  };

  private sigint(): void {
    if (this.onSigint !== null) this.onSigint();
    else this.close();
  }

  /**
   * Enter: строка уходит ровно один раз; открытый список отдаёт выбранную запись.
   * Эхо — именно та строка, которая будет выполнена: при открытом списке это
   * дописанная выбранная команда, а не набранный префикс.
   */
  private submit(): void {
    if (this.editor.isHelpGesture()) {
      // «?» на буфере — жест зоны ввода: он открывает или закрывает справку, но не
      // становится строкой и не трогает открытый выбор (не «Enter по пункту»). Тот же
      // порядок, что в submitLine: жест закрытия справки проверяется раньше confirmsSelectedLine
      // — при живой справке человек спрашивает о состоянии, а не отвечает на запрос.
      // Эха нет: справка — не сообщение и не команда; ждущий вопрос получает NO_LINE —
      // строку израсходовал сам жест, её нет ни хода, ни команды, ни пустого Enter при
      // висящем запросе. «?» потребляется самим жестом: буфер очищается здесь же —
      // иначе он остался бы в строке и следующий Enter читался бы как «?».
      this.erase();
      this.editor.toggleHelp();
      this.resetEditing();
      this.draw();
      const waiter = this.waiters.shift();
      if (waiter !== undefined) waiter({ value: NO_LINE, cancelled: false });
      else this.queue.push(NO_LINE);
      return;
    }
    if (this.editor.confirmsSelectedLine) {
      // Enter по выбору разрешения: ответ отправляет сам выбор (submitLine), команда
      // не выполняется — эха нет: ответ не строка пользователя. Набранный черновик
      // (после ↑/↓ по выбору) не трогается: тот же кадр возвращает его на строку —
      // черновик не теряется и не уходит ходом.
      this.erase();
      this.editor.submitLine();
      this.draw();
      return;
    }
    if (this.editor.isQueueOpen) {
      // Enter по picker'у очереди: команда не выполняется и не эхоится — полный текст
      // выбранной реплики печатается отдельным блоком (read-only просмотр). Picker
      // закрывается своим submit(): поздний Enter после него ничего не печатает.
      this.erase();
      const item = this.editor.submitQueued();
      if (item !== null) printQueuedText(this.renderer, item);
      this.draw();
      return;
    }
    if (this.editor.isListOpen) {
      // Enter по стрелочному выбору списка: команда не выполняется и не эхоится —
      // выбор делает сама команда (тот же путь, что с аргументом). Отказ выбора —
      // та же строка renderer'а, что отказ любой другой команды: REPL не роняется.
      this.erase();
      void this.editor.submitList().catch((err: unknown) => { reportCommandError(this.renderer, err); });
      this.draw();
      return;
    }
    const line = this.editor.submitLine();
    const typed = line;
    this.erase();
    // Пока идёт поток ответа, его строка ещё открыта: эхо, написанное сразу, приклеилось бы
    // к ответу («…текст› /stop»). Сначала закрываем строку потока — эхо встаёт отдельной.
    // Закрывает renderer: ручной '\n' оставлял строку потока открытой, и следующий вывод
    // добавлял ещё один перевод — лишняя пустая строка после эха. Поток при этом остаётся
    // открытым: если ответ продолжится, его куски лягут без нового перевода.
    if (this.streaming) this.renderer.breakStreamLine();
    this.out.write(`${this.prompt}${typed}\n`);
    this.resetEditing();
    const waiter = this.waiters.shift();
    if (waiter !== undefined) waiter({ value: line, cancelled: false });
    else this.queue.push(line);
  }

  private resetEditing(): void {
    this.buffer = '';
    this.cursor = 0;
    this.editor.reset();
    // Строка снята явно (Ctrl+C) или выполнена: сохранённая копия черновика ей больше
    // не принадлежит — её возвращать некуда.
    this.editor.clearPendingDraft();
  }

  private refresh(): void {
    this.editor.type(this.buffer);
  }

  /** Зона ввода: строки подсказки, под ними строка «prompt + набранное». */
  private draw(): void {
    if (this.closed) return;
    // Пока идёт поток ответа, зона не рисуется: иначе набранный символ лёг бы в строку
    // ответа, и после endStream в ленте осталось бы «…текст› x». Буфер копится, зону
    // возвращает restore() по концу потока.
    if (this.streaming) return;
    const suggestions = this.editor.renderLines();
    const lines = [...suggestions, `${this.prompt}${this.buffer}`];
    this.erase();
    this.out.write(lines.join('\n'));
    const back = this.buffer.length - this.cursor;
    if (back > 0) this.out.write(`\x1b[${back}D`);
    this.rendered = lines.length;
    // Зона снова на экране: renderer опять управляет ею вокруг внешних строк (до этого
    // момента он считал её скрытой — например, после эха команды, набранной во время потока).
    this.renderer.inputZoneDrawn();
  }

  private erase(): void {
    if (this.rendered === 0) return;
    this.out.write('\r\x1b[2K');
    for (let line = 1; line < this.rendered; line += 1) this.out.write('\x1b[1A\x1b[2K');
    this.rendered = 0;
  }

  /** Вернуть зону после внешней строки. Пока идёт поток ответа, зона не рисуется. */
  private restore(): void {
    if (this.closed || this.streaming) return;
    this.draw();
  }

  /**
   * Единый гейт «идёт поток ответа»: по нему зона ввода не рисуется поверх ответа
   * и эхо Enter не приклеивается к его строке.
   */
  private get streaming(): boolean {
    return this.renderer.streaming;
  }
}

/**
 * Снять raw-режим, если он остался включённым после сбоя. Точка входа зовёт это из
 * обработчика reject: исключение за границами обёрнутых путей иначе оставило бы raw-stdin
 * живым, и процесс повис бы, не отвечая на Ctrl+C. Ошибка возврата режима не подменяет
 * исходную — терминал мог закрыться раньше нас.
 */
export function releaseRawMode(input: NodeJS.ReadStream = process.stdin): void {
  const stream = input as RawCapable;
  if (typeof stream.setRawMode !== 'function') return;
  try {
    stream.setRawMode(false);
  } catch {
    // Возвращать режим уже некому: терминал закрыт раньше нас.
  }
}

export type ReplOptions = {
  /** Единый реестр slash-команд: из него же строятся подсказка и /help. */
  registry: CommandRegistry;
  /**
   * Контекст команд: его читает правило доступности (фильтр и выполнение — одна
   * запись). Без него REPL не знает, что недоступно, и показывает весь реестр.
   */
  context?: CommandContext;
  /** Выполнить slash-команду. Возвращает null (REPL продолжается) или код выхода процесса. */
  onCommand: (name: string, args: string[]) => Promise<number | null> | number | null;
  /** Текст без slash-префикса — сообщение хода, если живого канала нет. */
  onText?: (text: string) => void | Promise<void>;
  /** Живой ход: сообщения, разрешения, Interrupt и выход. */
  session?: LiveSession;
  /** Источник строк для неинтерактивного ввода и тестов; на TTY не используется. */
  input?: Readable;
  /** Приёмник вывода TTY-формы; по умолчанию process.stdout. Нужен тестам raw-цикла. */
  output?: Writable;
  /** Форма ввода: true — TTY-цикл на переданных потоках (проверка выхода из raw-формы). */
  tty?: boolean;
  /** Потолок ожидания ответа на Interrupt при выходе (мс); молчащий сервер не держит Ctrl+C. */
  interruptExitTimeoutMs?: number;
  /**
   * Вызов созданного TTY-терминала наружу (CLI-TUI-10): точка входа получает им
   * только как «верни терминал по сигналу» — close идемпотентен, ждущая строка
   * просыпается eof, цикл выходит обычным путём. Владелец строки при этом остаётся
   * startRepl: наружу отдаётся наблюдатель, а не владение.
   */
  onTtyOpen?: (closeTerminal: () => void) => void;
};

/** Потолок ожидания Interrupt на выходе: дольше сервер держать Ctrl+C не должен. */
const DEFAULT_INTERRUPT_EXIT_TIMEOUT_MS = 5_000;

function splitCommand(text: string): { name: string; args: string[] } {
  const parts = text.trim().slice(1).split(/\s+/);
  return { name: parts[0] ?? '', args: parts.slice(1) };
}

/**
 * Построчный REPL: единственный читатель stdin после входа. Возвращает код выхода процесса.
 * Ошибка команды не роняет REPL: rejection ловит этот цикл и печатает renderer.
 */
export async function startRepl(renderer: TerminalRenderer, options: ReplOptions): Promise<number> {
  const { registry, session, context } = options;
  const interruptExitTimeoutMs = options.interruptExitTimeoutMs ?? DEFAULT_INTERRUPT_EXIT_TIMEOUT_MS;
  // Среду строчного редактора даёт эта форма: та же, что получает TTY-зона.
  const editor = new CompletionEditor(
    registry,
    { width: () => renderer.width, isStreaming: () => renderer.streaming },
    context,
    session,
  );
  // Явно переданный источник — всегда путь строк и ключей: он и есть форма теста и pipe.
  // Явный `tty` — та же форма TTY на переданных потоках: на ней проверяется raw-цикл.
  const isTty = options.tty ?? (options.input === undefined && Boolean((process.stdin as NodeJS.ReadStream).isTTY));

  /** Одна строка в разборе: повторный Enter после выполнения не запускает её второй раз. */
  let inFlight = false;
  /** Выход, запрошенный поверх выполняющейся команды: выполнится сразу после неё. */
  let quitRequested = false;
  /**
   * Interrupt, отправленный первым Ctrl+C: на выходе дожидаемся его завершения.
   * Это тот же Promise, что ждёт контроллер: исход хода и его печать — там, в общем
   * реестре по seq; REPL лишь не выпускает процесс раньше ответа (с потолком в
   * settleInterrupt) и не владеет этим Promise.
   */
  let interruptInFlight: Promise<unknown> | null = null;

  /**
   * Дождаться ответа на отправленный Interrupt, но не дольше потолка: молчащий сервер
   * (обрыв между Interrupt и ответом) не должен держать Ctrl+C-выход, пока транспорт
   * не сдастся сам. Сработавший потолок виден пользователю: иначе выход по Ctrl+C
   * выглядел бы обычным, а серверный ход остался бы идти.
   */
  const settleInterrupt = async (): Promise<void> => {
    const pending = interruptInFlight;
    if (pending === null) return;
    let timer: NodeJS.Timeout | null = null;
    let timedOut = false;
    try {
      await Promise.race([
        pending,
        new Promise<void>((resolve) => {
          timer = setTimeout(() => { timedOut = true; resolve(); }, interruptExitTimeoutMs);
          timer.unref(); // ожидание не держит процесс живым само по себе
        }),
      ]);
    } catch {
      // Отказ Interrupt уже напечатан контроллером.
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
    if (timedOut) {
      renderer.print('Сервер не подтвердил прерывание — выхожу, не дожидаясь ответа.', 'muted');
    }
  };

  /** Выход: дождаться Interrupt и закрыть живой канал; LeaveSession не прерывает ход. */
  const finish = async (code: number): Promise<number> => {
    // Предзаполнение строки больше не нужно: REPL заканчивается.
    if (renderer.inputZone !== null) renderer.inputZone = null;
    await settleInterrupt();
    if (session !== undefined && code === 0) {
      try {
        await session.close();
      } catch {
        // Закрытие канала не должно менять код выхода.
      }
    }
    return code;
  };

  /**
   * Состояние для /help-справки: те же факты, что у «?»-справки (одна справка о одном
   * состоянии). В строчной форме это этот редактор — он держит буфер и picker'ы; в
   * TTY-форме — редактор терминала, он подключается ниже, вместе с швами openQueue/openList.
   */
  let helpStateOf: () => HelpState = () => editor.helpState();
  /** Владелец строки в этой форме: в TTY — редактор терминала, в строчной — этот. */
  let draftOwner: () => CompletionEditor = () => editor;

  const runLine = async (raw: string): Promise<number | null> => {
    // Enter по выбору разрешения: ответ уже отправлен самим выбором (submitLine).
    // Это не строка: ни команда, ни ход, ни пустой Enter — второй ответы не будет.
    if (raw === NO_LINE) return null;
    // Выход проверяется до занятости: пришедший во время команды «/quit» не теряется —
    // он выполнится сразу после текущей строки (флаг проверяют оба цикла ввода).
    const intent = lineIntent(raw, inFlight);
    if (intent === 'quit-after-current') {
      quitRequested = true;
      return null;
    }
    if (intent === 'quit') return 0; // ход остаётся на сервере: это прямо говорит /help
    if (intent === 'skip-busy') return null; // строка уже разбирается: второго выполнения нет
    // Строка уже подана: буфер снимается до выполнения — тот же момент, что в raw-форме
    // (submit → resetEditing). Команда, читающая строку ввода (/restore), не должна
    // видеть её собственный текст: для него строка не «занята».
    editor.reset();
    const text = raw.trim();
    if (text === '') {
      // Пустой Enter при висящем разрешении подтверждает выбранный пункт — при
      // начальном состоянии это «отклонить» (тот же смысл, что Enter по стрелочному
      // выбору). Без ожидающего запроса пустая строка остаётся no-op.
      if (session !== undefined && session.hasPendingPermission()) await session.answerPermission('');
      return null;
    }
    inFlight = true;
    try {
      if (text.startsWith('/')) {
        const { name, args } = splitCommand(text);
        const spec = registry.find((item) => item.name === `/${name}`);
        if (spec === undefined) {
          // Неизвестная команда — подсказка и 0 сетевых вызовов (§7.3).
          renderer.error(`Неизвестная команда: /${name} — /help перечисляет доступное.`);
          return null;
        }
        // Доступность проверяется здесь же, где её читал фильтр (одна запись реестра):
        // смена busy между показом списка и Enter не пропустит недоступную команду —
        // её handler не зовётся вовсе, ответ — строка без обращения к hub.
        if (context !== undefined && !isCommandAvailable(spec, context)) {
          renderer.print('Команда сейчас недоступна. / — список доступного.', 'muted');
          return null;
        }
        if (name === 'help') {
          // /help и «?» — один набор строк: команды из реестра по правилу доступности
          // и клавиши текущего состояния; при известной ширине — та же обрезка, что у списков.
          const width = renderer.width;
          const lines = formatHelpLines(helpLines(registry, helpStateOf(), context), width > 0 ? width : undefined);
          for (const line of lines) renderer.print(line, 'muted');
          return null;
        }
        return await options.onCommand(name, args);
      }
      // Ожидающее разрешение перехватывает обычную строку: y/n/Enter — ответ, а не ход.
      // Текст, который не стал ответом (запрос остался), — набранный черновик: его
      // копия остаётся у редактора и вернётся на строку при снятии запроса.
      if (session !== undefined && session.hasPendingPermission()) {
        // Копию держит владелец строки этой формы: в TTY — редактор терминала, у него же
        // её спрашивает returnPendingDraft. На строчной форме владелец — этот редактор.
        draftOwner().noteDraftCandidate(text);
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

  // Цепочка Ctrl+C — общий примитив (interrupt-chain.ts): «подряд» считается отдельно
  // в покое и в ходе, цепочка хода привязана к его номеру. Печать решения — здесь:
  // первый Ctrl+C в покое очищает ввод, первый в ходе — один Interrupt, второй подряд —
  // выход (§5 разреза).
  const chain = new InterruptChain();
  const handleSigint = (): SigintAction => {
    const busy = session !== undefined && session.isBusy();
    const action = chain.press(busy, session?.turnSeq() ?? 0);
    if (busy) {
      if (!action.exit) {
        // Первый подряд в ходе: ровно один Interrupt; второй решает цепочка, без
        // второго Interrupt.
        renderer.print('^C — прерываю ход…', 'muted');
        interruptInFlight = session!.interrupt().catch((err: unknown) => { reportCommandError(renderer, err); });
      }
      return action;
    }
    if (!action.exit) renderer.print('Ввод очищен. Второй Ctrl+C подряд — выход.', 'muted');
    return action;
  };

  if (isTty) {
    // TTY: raw-режим — Tab/Esc/стрелки живут здесь, а не только в тестовой ветке ниже.
    const outStream = (options.output ?? process.stdout) as NodeJS.WritableStream & Partial<NodeJS.WriteStream>;
    const terminal = new ReplTerminal(
      renderer,
      registry,
      (options.input ?? process.stdin) as NodeJS.ReadStream,
      options.output ?? process.stdout,
      context,
      session,
    );
    // Строка контекста живёт по ширине output: на resize она пересобирается по новой
    // ширине. Отказ пересборки (поток мог закрыться раньше) не роняет REPL: строка —
    // служебная, её отсутствие не меняет ни одной команды.
    const onResize = (): void => {
      try {
        renderer.refreshContext(outStream.columns);
      } catch {
        // Терминал закрылся раньше строки.
      }
    };
    // Связь команд с редактором: /queue открывает выбор строк в том же редакторе,
    // что держит буфер (тот же порядок, что с prefill через renderer.inputZone).
    if (context !== undefined) {
      context.openQueue = (source, isBusy) => { terminal.openQueue(source, isBusy); };
      // Тот же шов для стрелочного выбора списков (CLI-UI-3e): /use, /open, /talk без
      // аргумента открывают окно в том же редакторе, что держит буфер. Это ровно его
      // набор: таблица «команда → диалог» — контракт TUI, её отметку (dialogTable) REPL
      // не ставит никогда (17cc4b83) — /projects, /chats, /persona, /model, /mode здесь
      // остаются текстовыми списками с прежними подсказками.
      context.openList = <T,>(request: ListChoice<T>) => { terminal.openList(request); };
    }
    // В TTY-форме буфер и picker'ы держит редактор терминала: /help читает состояние него.
    // Тот же редактор — владелец и сохранённой копии черновика: runLine отмечает её там,
    // где её потом спрашивает returnPendingDraft (шов терминала), а не у строчного.
    helpStateOf = () => terminal.helpState();
    draftOwner = () => terminal.editor;
    if (typeof outStream.on === 'function') outStream.on('resize', onResize);
    try {
      renderer.refreshContext(outStream.columns);
    } catch {
      // Та же граница: сбой первой строки не отменяет вход.
    }
    // Выход закрывает терминал на всех путях: /quit, EOF, второй Ctrl+C. Иначе raw-stdin
    // держит цикл событий и процесс клиента висит до таймаута.
    const exit = async (code: number): Promise<number> => {
      if (typeof outStream.off === 'function') outStream.off('resize', onResize);
      terminal.close();
      return await finish(code);
    };
    terminal.onSigint = () => {
      const action = handleSigint();
      if (action.clear) terminal.closeInput();
    };
    // Точка входа может попросить выход сигналом: закрыть терминал — ждущая строка
    // проснётся eof, и цикл выйдет обычным путём (тот же finish, тот же порядок).
    if (options.onTtyOpen !== undefined) options.onTtyOpen((): void => { terminal.close(); });
    // Статичная строка «вход выполнен» опущена: её говорит стартовая строка контекста
    // (её ставит точка входа через тот же форматтер; /help и /quit перечисляет /help).
    for (;;) {
      const { value, cancelled, reason } = await terminal.line('› ');
      if (chain.exiting) return await exit(0);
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
        return await exit(0);
      }
      chain.reset();
      const code = await runLine(value);
      if (code !== null) return await exit(code);
      // Второй Ctrl+C мог прийти, пока команда ещё выполнялась: выход не ждёт следующей строки.
      if (chain.exiting) return await exit(0);
      if (quitRequested) return await exit(0); // /quit пришёл во время выполнения: выходим после неё
    }
  }

  // Не-TTY (тесты, pipe): строки и ключи приходят из переданного потока.
  const lineInput = new LineInput(options.input ?? process.stdin);
  // Предзаполнение строки (composer_restore) идёт через тот же редактор: он владеет буфером
  // и здесь. hide/show — no-op: живой зоны на экране в этой форме нет.
  // Выбор разрешения (CLI-UI-3d) — тот же шов inputZone, что prefill: контроллер зовёт
  // его при приходе permission_request, клавиши строки доходят до общего picker'а.
  renderer.inputZone = {
    hide: () => {},
    show: () => {},
    prefill: (text: string) => editor.prefill(text),
    openPermission: () => { editor.openPermission(); },
    returnPendingDraft: () => { editor.returnPendingDraft(); },
  };
  // Тот же шов выбора, что в raw-форме: /queue открывает picker очереди в этом редакторе.
  if (context !== undefined) {
    context.openQueue = (source, isBusy) => { editor.openQueue(source, isBusy); };
    // Тот же шов выбора, что в raw-форме: /use, /open, /talk без аргумента открывают
    // стрелочный выбор в этом же редакторе (тот же TextPicker, та же клавиатура).
    // И тот же его набор (17cc4b83): отметки таблицы REPL не ставит — её команды здесь текст.
    context.openList = <T,>(request: ListChoice<T>) => { editor.openList(request); };
  }
  // Та же замена, что в TTY-ветке: статичной строки входа нет; при живом контексте
  // его строка говорит сама себя.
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
      chain.reset();
      if (editor.isHelpGesture()) {
        // «?» на буфере — жест справки (открыть/закрыть), а не «Enter по пункту»:
        // открытый выбор им не трогается. Строка не выполняется — она пустая, и «?»
        // потребляется жестом: буфер очищается здесь же.
        editor.submitLine();
        editor.reset();
        printEditorLines(renderer, editor);
        continue;
      }
      if (editor.isQueueOpen) {
        // Enter по picker'у очереди: полный текст реплики — новым блоком, команда
        // не выполняется и ничего не отправляется (read-only просмотр).
        const item = editor.submitQueued();
        if (item !== null) printQueuedText(renderer, item);
        continue;
      }
      if (editor.isListOpen) {
        // Enter по стрелочному выбору списка: команда не выполняется и не эхоится —
        // выбор делает сама команда, ровно для выбранного пункта и ровно один раз.
        // Ждём его действия: следующая строка не должна идти раньше выбора. Отказ
        // выбора — та же строка renderer'а, что отказ любой другой команды: REPL живой.
        try {
          await editor.submitList();
        } catch (err) {
          reportCommandError(renderer, err);
        }
        continue;
      }
      const code = await runLine(editor.submitLine()); // Enter: выбранная запись или как набрано
      if (code !== null) return await finish(code);
      // Команда могла открыть стрелочный выбор (openList): его окно видно сразу, до
      // первой клавиши — как в raw-форме. Без открытого списка и префикса печать не
      // печатает ничего.
      printEditorLines(renderer, editor);
      if (quitRequested) return await finish(0); // /quit пришёл во время выполнения: выходим после неё
      continue;
    }
    if (raw === '\t') { editor.tab(); printEditorLines(renderer, editor); continue; }
    // Esc снимает любой открытый список, в том числе стрелочный выбор: после него
    // старый пункт недоступен. Печать возвращает строку — в этой форме она и есть экран.
    if (raw === '\x1b') { editor.dismiss(); printEditorLines(renderer, editor); continue; }
    if (raw === '\x1b[A') { editor.move(-1); printEditorLines(renderer, editor); continue; }
    if (raw === '\x1b[B') { editor.move(1); printEditorLines(renderer, editor); continue; }
    // ←/→ — те же страницы списка, что в raw-форме: тот же picker, тот же жест.
    if (raw === '\x1b[D') { editor.page(-1); printEditorLines(renderer, editor); continue; }
    if (raw === '\x1b[C') { editor.page(1); printEditorLines(renderer, editor); continue; }
    const typed = raw.startsWith('\x1e') ? raw.slice(1) : raw;
    const pendingHelpGesture = typed === '?' && editor.isHelpOpen; // повторный «?»: закроется на выполнении
    editor.type(typed);
    if (!pendingHelpGesture) printEditorLines(renderer, editor); // список показывается сразу при наборе «/» и фильтруется по префиксу
    if (raw.startsWith('\x1e')) continue; // набрано без выполнения
    chain.reset();
    const code = await runLine(editor.submitLine()); // Enter по набранной строке
    if (code !== null) return await finish(code);
    printEditorLines(renderer, editor); // тот же порядок, что выше: окно выбора видно сразу после команды
    if (quitRequested) return await finish(0); // /quit пришёл во время выполнения: выходим после неё
  }
}
