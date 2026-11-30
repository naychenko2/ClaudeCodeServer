// TuiScreen — владелец stdout и терминальных режимов (CLI-TUI-6).
// Alternate screen, скрытый курсор и включение кадра живут здесь и включаются ровно
// один раз; выход идемпотентен: exit-последовательности выводятся один раз, что бы
// их ни вызвало — /quit, SIGINT, SIGTERM или падение процесса.
//
// Кадр в stdout пишет только TuiScreen: text_delta и компоненты stdout напрямую не
// касаются — они обновляют свой снимник и зовут schedule(). Первый кадр и каждый
// resize — full redraw: previous после смены размера или размера-несовпадения
// недействителен. schedule() коалесцирует: несколько обновлений в одном окне
// (16…33 мс) дают ОДИН кадр из актуальных снимников; устаревший кадр отменяется.
//
// Synchronized output (DEC 2026) — только capability с fallback: при отсутствии
// DEC 2026 (TERM без «xterm», TERM_CAPABILITY без sync) кадр пишется прямым потоком.

import { EventEmitter } from 'node:events';
import type { Writable } from 'node:stream';

import { diffFrames, type Cell, type Frame } from './frame.ts';

/** Нижняя граница окна коалесинга: чаще 16 мс кадр не нужен никогда. */
export const COALESCE_MIN_MS = 16;
/** Верхняя граница: дольше 33 мс — уже заметная задержка отклика. */
export const COALESCE_MAX_MS = 33;

export type TuiScreenOptions = {
  /** Писатель вывода: по умолчанию process.stdout; в тестах — подставный поток. */
  out?: Writable;
  /** Источник размера (node:process.stdout по умолчанию). */
  getSize?: () => { columns: number; rows: number };
  /** Источник SIGINT/SIGTERM (node:process по умолчанию). */
  signalSource?: EventEmitter;
  /** Подставка времени: в тестах — ручной clock, чтобы не ждать реальных 16 мс. */
  scheduleFn?: (callback: () => void, ms: number) => unknown;
  clearTimeoutFn?: (handle: unknown) => void;
  /** Порог окна коалесинга; вне 16…33 мс берётся ближайшая граница. */
  coalesceMs?: number;
  /** Capability DEC 2026; по умолчанию — вывод по TERM/TERM_CAPABILITY. */
  synchronizedOutput?: boolean;
};

function defaultSynchronizedCapability(): boolean {
  const term = process.env.TERM ?? '';
  if (term.includes('xterm')) return true;
  const capability = process.env.TERM_CAPABILITY ?? '';
  return /(^|,)sync(,|$)/.test(capability);
}

export class TuiScreen {
  private out: Writable;
  private getSize: () => { columns: number; rows: number };
  private signalSource: EventEmitter;
  private scheduleFn: (callback: () => void, ms: number) => unknown;
  private clearTimeoutFn: (handle: unknown) => void;
  private coalesceMs: number;
  private synchronized: boolean;

  /** Писатель владеет экраном: режимы включаются один раз, выход — один раз. */
  private entered = false;
  private exited = false;
  /** Сигналы подключаются вместе с экраном и снимаются вместе с ним. */
  private signalsAttached = false;
  private onSignal = (): void => { this.exit(); };

  private width = 0;
  private height = 0;
  /** Снимники областей: их обновляет владелец содержания (позже — TuiApp). */
  private painters = new Map<string, () => Frame>();
  /** Кадр, который сейчас на экране; null — экран чист, следующий кадр полный. */
  private previous: Frame | null = null;
  private timer: unknown = null;
  /** Поколение кадра: таймер устаревшего окна не пишет, когда поколение снято (resize). */
  private generation = 0;

  constructor(options: TuiScreenOptions = {}) {
    this.out = options.out ?? process.stdout;
    this.getSize = options.getSize ?? (() => ({
      columns: (process.stdout as NodeJS.WriteStream).columns ?? 80,
      rows: (process.stdout as NodeJS.WriteStream).rows ?? 24,
    }));
    this.signalSource = options.signalSource ?? process;
    this.scheduleFn = options.scheduleFn ?? ((callback, ms) => setTimeout(callback, ms));
    this.clearTimeoutFn = options.clearTimeoutFn ?? ((handle) => { clearTimeout(handle as ReturnType<typeof setTimeout>); });
    const coalesce = options.coalesceMs ?? COALESCE_MIN_MS;
    this.coalesceMs = Math.min(COALESCE_MAX_MS, Math.max(COALESCE_MIN_MS, coalesce));
    this.synchronized = options.synchronizedOutput ?? defaultSynchronizedCapability();
  }

  /**
   * Alternate screen + скрытый курсор + режим кадра + мышь. Только для TTY: pipe/CI не
   * получают последовательностей, которых там нечем прочитать.
   *
   * Мышь (CLI-TUI-9, требование Андрея): ?1000h (нажатия) + ?1006h (SGR-координаты) —
   * click и колесо приходят как SGR-последовательности, которые читает TuiInput.
   * Any-motion ?1003 не включается: drag-движения экрану не нужны, и их события
   * до декодера не доходят.
   */
  enter(): void {
    if (this.entered || this.exited) return;
    this.entered = true;
    if (this.isTty()) {
      this.write('\x1b[?1049h\x1b[?25l\x1b[?2026h\x1b[?1000h\x1b[?1006h');
    }
    if (!this.signalsAttached) {
      this.signalsAttached = true;
      this.signalSource.on('SIGINT', this.onSignal);
      this.signalSource.on('SIGTERM', this.onSignal);
    }
  }

  /**
   * Выход: снять окно, вернуть режимы. Идемпотентен: повторный вызов (явный выход
   * после сигнала) не выводит exit-последовательностей второй раз.
   */
  exit(): void {
    if (this.exited) return;
    this.exited = true;
    this.cancelPending();
    if (this.signalsAttached) {
      this.signalsAttached = false;
      this.signalSource.off('SIGINT', this.onSignal);
      this.signalSource.off('SIGTERM', this.onSignal);
    }
    // Мышь снимается здесь же, где режимы кадра: exit идемпотентен, и ?1000l/?1006l
    // выводятся ровно один раз, что бы ни вызвало выход.
    if (this.entered && this.isTty()) {
      this.write('\x1b[?1000l\x1b[?1006l\x1b[?2026l\x1b[?25h\x1b[?1049l');
    }
  }

  get isEntered(): boolean {
    return this.entered && !this.exited;
  }

  /**
   * Подключить снимник области: каждый schedule соберёт кадр из текущих снимников всех
   * областей. selectedId и прочее состояние — у вызывающего, screen его не хранит.
   */
  setPainter(regionId: string, painter: () => Frame): void {
    this.painters.set(regionId, painter);
  }

  /** Отключить снимник (закрытие панели): устаревший кадр отменяется, следующий — без неё. */
  clearPainter(regionId: string): void {
    this.painters.delete(regionId);
    this.cancelPending();
  }

  /**
   * Запланировать кадр. Несколько вызовов в одном окне дают один кадр из актуальных
   * снимников; уже открытое окно не переоткрывается.
   */
  schedule(): void {
    if (!this.isEntered) return;
    if (this.timer !== null) return;
    const generation = this.generation;
    this.timer = this.scheduleFn(() => {
      this.timer = null;
      // Смена размера или закрытия за окном: этот кадр устарел, пишет следующий.
      if (generation !== this.generation || !this.isEntered) return;
      this.paintFrame();
    }, this.coalesceMs);
  }

  /**
   * Смена размера терминала: previous недействителен (old-frame ≠ new-size), кадр
   * после resize — полный. Сигнал размера не обязателен: resize можно вызвать и из
   * кода (первые размеры после enter — тоже resize).
   */
  resize(): void {
    if (!this.isEntered) return;
    const size = this.getSize();
    this.width = Math.max(0, size.columns);
    this.height = Math.max(0, size.rows);
    this.previous = null;
    this.cancelPending();
    this.schedule();
  }

  /** Размер, на котором screen собирал кадр последний раз. */
  get size(): { width: number; height: number } {
    return { width: this.width, height: this.height };
  }

  /** Capability DEC 2026: при false synchronized-скобки в вывод не попадают. */
  get synchronizedOutput(): boolean {
    return this.synchronized;
  }

  /**
   * Собрать кадр из снимников областей и вывести его: full — когда previous
   * недействителен (первый кадр, resize), иначе — только differing runs.
   */
  private paintFrame(): void {
    const composed = this.composeFrame();
    if (composed === null) return;
    const diff = diffFrames(this.previous, composed);
    this.previous = composed;
    if (diff.writes.length === 0) return;

    const chunks: string[] = [];
    if (this.synchronized) chunks.push('\x1b[?2026h');
    for (const write of diff.writes) {
      chunks.push(`\x1b[${write.row + 1};${write.col + 1}H`);
      chunks.push(write.text);
    }
    if (this.synchronized) chunks.push('\x1b[?2026l');
    this.write(chunks.join(''));
  }

  /**
   * Кадр экрана: сетка текущего размера, в неё по очереди красятся снимники областей.
   * Снимник вернул кадр другого размера (область не уследила за resize) — он не
   * смешивается с чужой сеткой: этот проход пропускается, следующий придёт следом.
   */
  private composeFrame(): Frame | null {
    if (this.width <= 0 || this.height <= 0) return null;
    const rows: Cell[][] = [];
    for (let row = 0; row < this.height; row += 1) {
      const line: Cell[] = [];
      for (let col = 0; col < this.width; col += 1) line.push({ ch: ' ', width: 1 });
      rows.push(line);
    }
    for (const painter of this.painters.values()) {
      const frame = painter();
      if (frame.width !== this.width || frame.height !== this.height) continue;
      for (let row = 0; row < frame.height; row += 1) {
        const sourceRow = frame.rows[row];
        const targetRow = rows[row];
        if (sourceRow === undefined || targetRow === undefined) continue;
        for (let col = 0; col < frame.width; col += 1) {
          const cell = sourceRow[col];
          if (cell !== undefined) targetRow[col] = cell;
        }
      }
    }
    return { width: this.width, height: this.height, rows };
  }

  private cancelPending(): void {
    if (this.timer !== null) {
      this.clearTimeoutFn(this.timer);
      this.timer = null;
    }
    this.generation += 1;
  }

  private isTty(): boolean {
    return Boolean((this.out as NodeJS.WriteStream).isTTY);
  }

  private write(text: string): void {
    // Закрытый поток не роняет владеющего: терминал мог умереть раньше клиента.
    try {
      this.out.write(text);
    } catch {
      /* экран закончился раньше нас — это не исключение для вызывающего */
    }
  }
}
