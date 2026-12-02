// TuiInput — единственный читатель stdin в TUI (CLI-TUI-7, §2 разреза).
// Он читает поток байтов инкрементально: обычный текст (UTF-8, включая многобайтовую
// последовательность, разорванную границей chunk'а), keypress, одиночный Esc, CSI
// (стрелки/Home/End/PgUp/PgDn/Shift+Tab), SGR mouse (клик и колесо; отпускание
// прочитывается и события не даёт), bracketed
// paste. Дробление произвольное: два chunk'а одной escape-последовательности дают ОДИН
// событие — pending держит только неопознанный префикс, целая последовательность разбирается
// один раз. Второй readline/raw-readline в TUI не создаётся: этот класс и есть ввод.
//
// Границы: здесь нет ни фокуса, ни модалок, ни команд — только то, что сказал терминал
// (TuiEvent), и их общий перевод в действие интерфейса (TuiAction). Никто из них не
// вызывает API, CommandRegistry или LiveSession: исполнение — за соседом (CLI-TUI-9).
// Одиночный Esc опознаётся по таймауту (та же задержка, что escapeCodeTimeout в REPL):
// без него скрытие списка ждало бы полсекунды. Нераспознанная последовательность —
// управляемый сброс: байты выбрасываются, поток продолжается, исключения наружу нет.
// raw-mode и терминальные режимы включает владелец (TuiScreen/mode.ts), не этот класс.

import type { Readable } from 'node:stream';

/** Клавиши, которые различает TUI. Всё остальное — текст или молчаливый пропуск. */
export type TuiKey =
  | 'enter' | 'tab' | 'shiftTab' | 'escape' | 'backspace' | 'delete'
  | 'up' | 'down' | 'left' | 'right' | 'home' | 'end' | 'pageUp' | 'pageDown'
  | 'ctrlC' | 'ctrlD' | 'ctrlG' | 'ctrlK' | 'ctrlF' | 'ctrlZ';

/** Что сказал терминал: сырое событие ввода, ещё не решение интерфейса. */
export type TuiEvent =
  | { kind: 'key'; key: TuiKey }
  | { kind: 'text'; text: string }
  | { kind: 'paste'; text: string }
  | { kind: 'mouse'; button: number; x: number; y: number }
  | { kind: 'wheel'; direction: 'up' | 'down'; x: number; y: number };

/**
 * Действие интерфейса: к этому приводят клавиши и координаты — до любого решения о
 * фокусе и модалках. Дальше их маршрутизирует модальный стек (focus.ts), и только он
 * решает, есть ли у действия получатель.
 */
export type TuiAction =
  | { type: 'text'; text: string }
  | { type: 'paste'; text: string }
  | { type: 'move'; delta: number }
  | { type: 'page'; delta: number }
  | { type: 'edge'; edge: 'start' | 'end' }
  | { type: 'cursor'; delta: number }
  | { type: 'clearLine' }
  | { type: 'deleteChar' }
  | { type: 'confirm' }
  | { type: 'closeModal' }
  | { type: 'cycleFocus'; delta: number }
  | { type: 'searchOpen' }
  | { type: 'filterOpen' }
  /** Охват поиска: текущий проект ↔ все проекты (Ctrl+G). */
  | { type: 'scopeToggle' }
  | { type: 'interrupt' }
  | { type: 'eof' }
  /** Сворачивание экрана (Ctrl+Z): в raw-режиме SIGTSTP терминалом не даётся, жест приходит байтом 0x1A. */
  | { type: 'suspend' }
  | { type: 'click'; x: number; y: number }
  | { type: 'wheel'; delta: number; x: number; y: number };

/**
 * Общий перевод клавиш в действие — один на REPL и TUI. Здесь нет ни «списка», ни
 * «композера»: ←/→ всегда cursor, ↑/↓ всегда move — кому это адресовано, решает
 * модальный стек, а не клавиша.
 */
export const TUI_KEYMAP: ReadonlyMap<TuiKey, TuiAction> = new Map<TuiKey, TuiAction>([
  ['up', { type: 'move', delta: -1 }],
  ['down', { type: 'move', delta: 1 }],
  ['pageUp', { type: 'page', delta: -1 }],
  ['pageDown', { type: 'page', delta: 1 }],
  ['home', { type: 'edge', edge: 'start' }],
  ['end', { type: 'edge', edge: 'end' }],
  ['left', { type: 'cursor', delta: -1 }],
  ['right', { type: 'cursor', delta: 1 }],
  ['backspace', { type: 'clearLine' }],
  ['delete', { type: 'deleteChar' }],
  ['enter', { type: 'confirm' }],
  ['tab', { type: 'cycleFocus', delta: 1 }],
  ['shiftTab', { type: 'cycleFocus', delta: -1 }],
  ['escape', { type: 'closeModal' }],
  ['ctrlC', { type: 'interrupt' }],
  ['ctrlD', { type: 'eof' }],
  ['ctrlK', { type: 'searchOpen' }],
  ['ctrlG', { type: 'scopeToggle' }],
  ['ctrlF', { type: 'filterOpen' }],
  ['ctrlZ', { type: 'suspend' }],
]);

/**
 * Текст и paste — не клавиши: их тип — сам жест. Клавиши — из общего keymap;
 * каждая TuiKey в нём есть (клавиши вне списка декодер до keymap не доносит).
 */
export function mapTuiEvent(event: TuiEvent): TuiAction {
  if (event.kind === 'text') return { type: 'text', text: event.text };
  if (event.kind === 'paste') return { type: 'paste', text: event.text };
  if (event.kind === 'mouse') return { type: 'click', x: event.x, y: event.y };
  if (event.kind === 'wheel') return { type: 'wheel', delta: event.direction === 'up' ? -1 : 1, x: event.x, y: event.y };
  return TUI_KEYMAP.get(event.key) ?? { type: 'text', text: '' };
}

/**
 * Колесо мыши: направление в бите 64 кода SGR (64 вверх, 65 вниз). Клик — 'M'
 * (нажатие); его 'm' (отпускание) — та же последовательность той же клавиши: ?1000h
 * трекет оба, и один физический клик приходит двумя записями. Отпускание читается и
 * не становится событием: при выключенном ?1003 drag не трекется и отпускание не
 * несёт намерения. Прочие коды — обычные кнопки: drag-события (32…35) не исключаются
 * specially — any-motion 1003 в TUI не включается, и до них дело не доходит.
 */
const WHEEL_BIT = 64;

/** Потолок длины одной escape-последовательности: дольше — это мусор, не клавиша. */
const MAX_SEQUENCE_BYTES = 64;

/** Одиночный Esc опознаётся по этой задержке (тот же порядок, что escapeCodeTimeout в repl.ts). */
export const ESCAPE_TIMEOUT_MS = 30;

/** Управляющий байт → клавиша без escape. Всё, что не перечислено, — молчаливый пропуск. */
const CONTROL_KEYS = new Map<number, TuiKey>([
  [0x03, 'ctrlC'], [0x04, 'ctrlD'], [0x06, 'ctrlF'], [0x07, 'ctrlG'], [0x0b, 'ctrlK'], [0x1a, 'ctrlZ'],
]);

/** CSI-последовательности xterm/vt100: финальный байт или параметр+`~` → клавиша. */
const CSI_KEYS = new Map<string, TuiKey>([
  ['A', 'up'], ['B', 'down'], ['C', 'right'], ['D', 'left'],
  ['Z', 'shiftTab'], // backtab: Shift+Tab в xterm-режиме
  ['H', 'home'], ['F', 'end'],
  ['1~', 'home'], ['3~', 'delete'], ['4~', 'end'], ['5~', 'pageUp'], ['6~', 'pageDown'],
  ['7~', 'home'], ['8~', 'end'],
]);

const PASTE_START = '\x1b[200~';
const PASTE_END = '\x1b[201~';

export type TuiInputOptions = {
  /** Каждое полное событие — ровно один вызов. Порядок — порядок терминала. */
  onEvent: (event: TuiEvent) => void;
  /** Задержка одиночного Esc; по умолчанию ESCAPE_TIMEOUT_MS. */
  escapeTimeoutMs?: number;
  /** Подставка таймера: в тестах — ручной, чтобы не ждать реальных 30 мс. */
  setTimeoutFn?: (callback: () => void, ms: number) => unknown;
  clearTimeoutFn?: (handle: unknown) => void;
};

type TimerHandle = { id: unknown };

export class TuiInput {
  private readonly onEvent: (event: TuiEvent) => void;
  private readonly escapeTimeoutMs: number;
  private readonly setTimeoutFn: (callback: () => void, ms: number) => unknown;
  private readonly clearTimeoutFn: (handle: unknown) => void;

  /** Неопознанный префикс: только начало escape-последовательности или конец многобайтовой строки. */
  private pending: Buffer = Buffer.alloc(0);
  /**
   * Потоковый декодер текста: state:true держит хвост разорванной последовательности
   * между chunk'ами — «при半个» и «дополненный» дают один и тот же символ.
   */
  private readonly decoder = new TextDecoder('utf-8');
  private inPaste = false;
  /** Таймер одиночного Esc: ставится при ESC, снимается любой пришедшей байтовой продолжающей. */
  private escapeTimer: TimerHandle | null = null;
  private stream: Readable | null = null;
  private closed = false;

  constructor(options: TuiInputOptions) {
    this.onEvent = options.onEvent;
    this.escapeTimeoutMs = options.escapeTimeoutMs ?? ESCAPE_TIMEOUT_MS;
    this.setTimeoutFn = options.setTimeoutFn ?? ((callback, ms) => setTimeout(callback, ms));
    this.clearTimeoutFn = options.clearTimeoutFn ?? ((handle) => { clearTimeout(handle as ReturnType<typeof setTimeout>); });
  }

  /** Подключиться к потоку ввода (process.stdin или подставный в тестах). */
  attach(input: Readable): void {
    if (this.closed || this.stream !== null) return;
    this.stream = input;
    input.on('data', this.onData);
    input.on('end', this.onEnd);
    input.on('close', this.onEnd);
    input.resume();
  }

  /** Отключиться и забыть накопленное: поздние байты этого вводивателя уже не касаются. */
  close(): void {
    this.closed = true;
    if (this.stream !== null) {
      this.stream.off('data', this.onData);
      this.stream.off('end', this.onEnd);
      this.stream.off('close', this.onEnd);
      // Снять поток с чтения: живой stdin — активная ручка event loop; без pause
      // процесс не завершится после выхода из экрана (тот же смысл, что input.pause()
      // в ReplTerminal.close).
      try {
        this.stream.pause();
      } catch {
        // Поток мог закрыться раньше нас.
      }
      this.stream = null;
    }
    this.cancelEscapeTimer();
    this.pending = Buffer.alloc(0);
    this.inPaste = false;
  }

  /** Единица ввода — chunk потока; вызывается и напрямую (тесты дробят без потока). */
  push(chunk: Buffer | string): void {
    if (this.closed) return;
    // Строка допускается как удобство вызова (тесты, явные записи): она читается UTF-8.
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
    if (bytes.length === 0) return;
    this.pending = this.pending.length === 0 ? bytes : Buffer.concat([this.pending, bytes]);
    this.drain();
  }

  private readonly onData = (chunk: Buffer | string): void => { this.push(chunk); };

  private readonly onEnd = (): void => {
    // Конец stdin — тот же конец строки, что Ctrl+D в REPL: «eof» один раз.
    if (this.closed) return;
    this.closed = true;
    this.cancelEscapeTimer();
    this.pending = Buffer.alloc(0);
    this.onEvent({ kind: 'key', key: 'ctrlD' });
  };

  /** Разбирать, пока шаг что-то потребляет; 0 — pending ждёт продолжения. */
  private drain(): void {
    for (;;) {
      if (this.closed) return;
      const consumed = this.step();
      if (consumed === 0) return;
      this.pending = this.pending.subarray(consumed);
    }
  }

  private step(): number {
    const buf = this.pending;
    if (buf.length === 0) return 0;
    if (this.inPaste) return this.stepPaste();

    const first = buf[0]!;
    if (first === 0x1b) return this.stepEscape(buf);
    if (first === 0x0d || first === 0x0a) { this.emitKey('enter'); return 1; }
    if (first === 0x09) { this.emitKey('tab'); return 1; }
    if (first === 0x7f || first === 0x08) { this.emitKey('backspace'); return 1; }
    const ctrl = CONTROL_KEYS.get(first);
    if (ctrl !== undefined) { this.emitKey(ctrl); return 1; }
    if (first < 0x20) return 1; // прочий управляющий байт — молчаливый пропуск
    return this.stepText(buf);
  }

  /** Текст до ближайшего управляющего байта; хвост разорванной последовательности остаётся в pending. */
  private stepText(buf: Buffer): number {
    let i = 0;
    while (i < buf.length && ((buf[i]! >= 0x20 && buf[i]! < 0x7f) || buf[i]! >= 0x80)) i += 1;
    if (i === 0) return 0;
    this.emitText('text', buf.subarray(0, i));
    return i;
  }

  /**
   * Escape-последовательность: SGR mouse, bracketed paste, CSI, «ESC O» (приложение
   * Home/End) или одиночный Esc. Неполная — ждёт следующий chunk (0); нераспознанная —
   * управляемый сброс: байты выбрасываются, исключение наружу не идёт.
   */
  private stepEscape(buf: Buffer): number {
    if (buf.length === 1) {
      this.armEscapeTimer();
      return 0; // ждём продолжения или таймаута
    }
    // Продолжение пришло: это уже не одиночный Esc, его таймер больше не нужен —
    // даже когда сама последовательность ещё не дочитана.
    this.cancelEscapeTimer();
    const second = buf[1]!;
    if (second === 0x5b) return this.stepCsiOrSgr(buf); // '['
    if (second === 0x4f) return this.stepApplicationHome(buf); // 'O'
    // ESC + что-то другое — не последовательность TUI: это одиночный Esc, а за ним текст.
    this.emitKey('escape');
    return 1;
  }

  private stepCsiOrSgr(buf: Buffer): number {
    const third = buf.length > 2 ? buf[2] : undefined;
    if (third === 0x3c) return this.stepSgrMouse(buf); // '<'
    // Начало paste? Полное «\x1b[200~» — вход; начало меньшее («\x1b[200» без «~») — ждём.
    if (third === 0x32) {
      if (buf.length < PASTE_START.length) return this.pasteStartAwait(buf);
      if (buf.subarray(0, PASTE_START.length).toString('binary') === PASTE_START) {
        this.inPaste = true;
        return PASTE_START.length;
      }
    }
    // CSI: параметр (цифры, `;`, `?`) и финальный байт @…~.
    let i = 2;
    while (i < buf.length && (buf[i]! === 0x3b || (buf[i]! >= 0x30 && buf[i]! <= 0x39) || buf[i]! === 0x3f)) i += 1;
    if (i >= buf.length) {
      if (buf.length >= MAX_SEQUENCE_BYTES) return this.resetSequence();
      return 0; // параметр ещё пишется
    }
    const finalByte = buf[i]!;
    if (finalByte < 0x40 || finalByte > 0x7e) return this.resetSequence(); // не финальный байт CSI
    const params = buf.subarray(2, i).toString('binary').replace(/\?/g, '');
    const key = CSI_KEYS.get(`${params}${String.fromCharCode(finalByte)}`) ?? CSI_KEYS.get(String.fromCharCode(finalByte));
    // Известная форма, неизвестная клавиша: сброс только самой последовательности —
    // текст, пришедший за её финальным байтом, не выбрасывается вместе с ней.
    if (key === undefined) return i + 1;
    this.emitKey(key);
    return i + 1;
  }

  /** «\x1b[200» без «~»: префикс может делиться по chunk'ам — ждём, не сбрасываем. */
  private pasteStartAwait(buf: Buffer): number {
    if (buf.length >= PASTE_START.length) return this.resetSequence(); // префикс не совпал
    return 0;
  }

  /**
   * SGR mouse: «\x1b[<btn;x;yM/m». Координаты 1-базные xterm → 0-базные hit-test Rect.
   * Нажатие 'M' — событие; отпускание 'm' прочитывается (последовательность потребляется)
   * и события не даёт: один клик — один intent, а не два.
   */
  private stepSgrMouse(buf: Buffer): number {
    let i = 3;
    while (i < buf.length && buf[i]! !== 0x4d && buf[i]! !== 0x6d) i += 1; // 'M' / 'm'
    if (i >= buf.length) {
      if (buf.length >= MAX_SEQUENCE_BYTES) return this.resetSequence();
      return 0; // последовательность ещё пишется
    }
    const body = buf.subarray(3, i).toString('binary');
    const parts = body.split(';');
    const button = Number(parts[0]);
    const x = Number(parts[1]);
    const y = Number(parts[2]);
    if (!Number.isInteger(button) || !Number.isInteger(x) || !Number.isInteger(y)) return this.resetSequence();
    if (button & WHEEL_BIT) {
      this.onEvent({ kind: 'wheel', direction: button === WHEEL_BIT ? 'up' : 'down', x: x - 1, y: y - 1 });
    } else if (buf[i] === 0x4d) {
      // Только нажатие: «m»-отпускание уже потреблено выше и события не порождает.
      this.onEvent({ kind: 'mouse', button, x: x - 1, y: y - 1 });
    }
    return i + 1;
  }

  /** «ESC O H/F» — Home/End в application-режиме (xterm). Прочее «ESC O…» — сброс. */
  private stepApplicationHome(buf: Buffer): number {
    if (buf.length < 3) return 0; // ждём байта клавиши
    const key = buf[2]! === 0x48 ? 'home' : buf[2]! === 0x46 ? 'end' : null;
    if (key === null) return this.resetSequence();
    this.emitKey(key);
    return 3;
  }

  /** Текст внутри paste до «\x1b[201~»; сама граница тоже может делиться по chunk'ам. */
  private stepPaste(): number {
    const buf = this.pending;
    const end = buf.indexOf(PASTE_END, 0, 'binary');
    if (end >= 0) {
      if (end > 0) this.emitText('paste', buf.subarray(0, end));
      this.inPaste = false;
      return end + PASTE_END.length;
    }
    // Не резать на конце «\x1b[20»+«1~»: префикс закрытия ждёт продолжения.
    const safe = Math.max(0, buf.length - (PASTE_END.length - 1));
    if (safe > 0) {
      this.emitText('paste', buf.subarray(0, safe));
      return safe;
    }
    return 0;
  }

  /**
   * Управляемый сброс: последовательность длиннее разумного или не читается — её байты
   * уходят, состояние чистится, поток продолжается. Это не исключение и не зависание.
   */
  private resetSequence(): number {
    const dropped = this.pending.length;
    this.pending = Buffer.alloc(0);
    this.cancelEscapeTimer();
    this.inPaste = false;
    return dropped; // drain() продолжит с чистого состояния
  }

  private armEscapeTimer(): void {
    if (this.escapeTimer !== null) return; // ESC уже ждёт свой таймаут
    const handle: TimerHandle = { id: null };
    handle.id = this.setTimeoutFn(() => {
      this.escapeTimer = null;
      if (this.closed) return;
      // Таймаут: продолжения нет — это одиночный Esc. Оставшийся префикс — следующий ввод.
      this.pending = this.pending.subarray(1);
      this.emitKey('escape');
      this.drain();
    }, this.escapeTimeoutMs);
    this.escapeTimer = handle;
  }

  private cancelEscapeTimer(): void {
    if (this.escapeTimer !== null) {
      this.clearTimeoutFn(this.escapeTimer.id);
      this.escapeTimer = null;
    }
  }

  /** Текст ordinary и содержимое paste — один потоковый decode; различается только событие. */
  private emitText(kind: 'text' | 'paste', bytes: Buffer): void {
    // Потоковый decode: разорванная на границе последовательности дописывается следующим
    // вызовом; битые байты становятся U+FFFD — текстом, не падением ввода.
    const text = this.decoder.decode(bytes, { stream: true });
    if (text.length > 0) this.onEvent({ kind, text });
  }

  private emitKey(key: TuiKey): void {
    // Пришла продолжающая байтовая часть (или таймаут уже отработал) — одиночный Esc больше не ждём.
    this.cancelEscapeTimer();
    this.onEvent({ kind: 'key', key });
  }
}
