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
//
// Стиль ячейки в SGR переводит тоже только screen (CLI-TUI-11): он один знает, есть ли
// в этом терминале цвет (NO_COLOR / TERM=dumb — нет), и он же держит, какой стиль активен
// сейчас, чтобы не повторять одну и ту же SGR на каждом ряду. Кадр хранит роль, экран —
// её исполнение.

import { EventEmitter } from 'node:events';
import type { Writable } from 'node:stream';

import { diffFrames, type Cell, type Frame } from './frame.ts';
import { styleSgr, type StyleId } from './palette.ts';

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
  /**
   * Поток ввода, чей raw-mode принадлежит экрану (разрез §1: «raw mode» — здесь).
   * Без него режимы stdin не трогаются: тесты с подставным вводом их не видят.
   */
  rawInput?: NodeJS.ReadStream;
  /** Подставка времени: в тестах — ручной clock, чтобы не ждать реальных 16 мс. */
  scheduleFn?: (callback: () => void, ms: number) => unknown;
  clearTimeoutFn?: (handle: unknown) => void;
  /** Порог окна коалесинга; вне 16…33 мс берётся ближайшая граница. */
  coalesceMs?: number;
  /** Capability DEC 2026; по умолчанию — вывод по TERM/TERM_CAPABILITY. */
  synchronizedOutput?: boolean;
  /**
   * Capability цвета (CLI-TUI-11): по умолчанию — вывод по NO_COLOR/TERM (см.
   * defaultColorCapability). false — ни одного SGR из кадра не выходит: кадр остаётся
   * читаемым разметкой текста, и это корректный монохром, а не сломанный цвет.
   */
  color?: boolean;
  /**
   * Внешний resize терминала (сигнал от потока вывода) — к владельцу содержания:
   * он пересчитывает свои Rect и зовёт screen.resize() целиком. Без callback screen
   * делает полный кадр на СТАРЫХ областях — этого достаточно для него, но не для
   * экрана: на 40→100 колонок sidebar появляется только после пересчёта геометрии.
   */
  onTerminalResize?: () => void;
  /**
   * «Остановить процесс» для пути сворачивания (CLI-TUI-10, доработка): по умолчанию
   * — self-SIGTSTP после снятия своего слушателя: сигнал доходит до default-действия
   * (ОС останавливает процесс, shell возвращается; fg пошлёт SIGCONT). Подставный
   * signalSource — не настоящий процесс: тесты подставляют свой счётчик и живой
   * тест-процесс не останавливается.
   */
  raiseTstp?: () => void;
};

function defaultSynchronizedCapability(): boolean {
  const term = process.env.TERM ?? '';
  if (term.includes('xterm')) return true;
  const capability = process.env.TERM_CAPABILITY ?? '';
  return /(^|,)sync(,|$)/.test(capability);
}

/**
 * Capability цвета (CLI-TUI-11): NO_COLOR (https://no-color.org) — цвета нет ни при
 * каком терминале; TERM=dumb — нет (там и позиционирование читают с трудом). Остальное
 * — есть: 256 цветов есть в xterm-256color, VTE, Windows Terminal, foot и tmux по
 * умолчанию, а TERM там может и не быть (Windows), поэтому отсутствующий TERM — не
 * отказ от цвета. Пустой/не-TTY вывод capability не решает: там нечего красить, и сам
 * вывод — не терминал.
 */
function defaultColorCapability(): boolean {
  if (process.env.NO_COLOR !== undefined) return false;
  return (process.env.TERM ?? '') !== 'dumb';
}

/**
 * Последовательности входа/выхода полноэкранного режима — один список на оба пути.
 * Сброс — часть обоих: на вход кадр начинает с терминальных цветов пользователя, на
 * выход shell не остаётся окрашенным последним рядом кадра.
 */
const ENTER_MODES = '\x1b[?1049h\x1b[?25l\x1b[?2026h\x1b[?1000h\x1b[?1006h\x1b[0m';
const EXIT_MODES = '\x1b[0m\x1b[?1000l\x1b[?1006l\x1b[?2026l\x1b[?25h\x1b[?1049l';

export class TuiScreen {
  private out: Writable;
  private getSize: () => { columns: number; rows: number };
  private signalSource: EventEmitter;
  private rawInput: NodeJS.ReadStream | null;
  private scheduleFn: (callback: () => void, ms: number) => unknown;
  private clearTimeoutFn: (handle: unknown) => void;
  private coalesceMs: number;
  private synchronized: boolean;
  private color: boolean;
  private raiseTstp: () => void;
  /**
   * Стиль, который сейчас активен в терминале (его знает только писатель). Смена стиля
   * внутри кадра — SGR на смене, а не на каждом ряду; сам терминал после последнего
   * ряда остаётся окрашенным, и следующий кадр обязан это знать.
   */
  private activeStyle: StyleId = 'default';

  /** Писатель владеет экраном: режимы включаются один раз, выход — один раз. */
  private entered = false;
  private exited = false;
  /**
   * Терминальные режимы сейчас включены. Отличается от entered: suspend оставляет
   * экран «живым» (сигналы и снимники держатся), но режимы уже сняты — повторный
   * exit после suspend не пишет exit-последовательности второй раз.
   */
  private modesOn = false;
  /** Сигналы подключаются вместе с экраном и снимаются вместе с ним. */
  private signalsAttached = false;
  /**
   * Слушатель SIGTSTP сейчас подключен. Отличается от signalsAttached: путь
   * сворачивания снимает его, чтобы self-raise дошёл до default-действия (stop),
   * а SIGCONT возвращает слушателя — следующий жест того же пути.
   */
  private tstpAttached = false;
  private onSignal = (): void => { this.exit(); };
  private onTstp = (): void => { this.suspendAndStop(); };
  private onCont = (): void => { this.resume(); };
  /** Сигнал размера терминала — вход в пересчёт: к владельцу содержания, иначе к себе. */
  private onResize = (): void => {
    if (this.onTerminalResize !== undefined) {
      this.onTerminalResize();
    } else {
      this.resize();
    }
  };
  private onTerminalResize: (() => void) | undefined;
  private resizeAttached = false;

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
    this.rawInput = options.rawInput ?? null;
    this.scheduleFn = options.scheduleFn ?? ((callback, ms) => setTimeout(callback, ms));
    this.clearTimeoutFn = options.clearTimeoutFn ?? ((handle) => { clearTimeout(handle as ReturnType<typeof setTimeout>); });
    const coalesce = options.coalesceMs ?? COALESCE_MIN_MS;
    this.coalesceMs = Math.min(COALESCE_MAX_MS, Math.max(COALESCE_MIN_MS, coalesce));
    this.synchronized = options.synchronizedOutput ?? defaultSynchronizedCapability();
    this.color = options.color ?? defaultColorCapability();
    this.onTerminalResize = options.onTerminalResize;
    // По умолчанию останавливается только настоящий процесс: подставный signalSource
    // (тесты) не даёт права трогать реальный процесс теста.
    this.raiseTstp = options.raiseTstp ?? (() => {
      if (this.signalSource !== process) return;
      process.kill(process.pid, 'SIGTSTP');
    });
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
    this.setRawMode(true);
    if (this.isTty()) {
      this.write(ENTER_MODES);
      this.modesOn = true;
      // Сброс в конце входа — не украшение: с него начинается первый кадр, и с него
      // же начинается то, что знает трекер активного стиля.
      this.activeStyle = 'default';
    }
    // Размер терминала приходит событием потока вывода (SIGWINCH до Node не доходит):
    // screen владеет и этим входом — иначе «resize отменяет старый diff» никто не зовёт.
    const outStream = this.out as NodeJS.WriteStream;
    if (this.isTty() && typeof outStream.on === 'function' && !this.resizeAttached) {
      this.resizeAttached = true;
      outStream.on('resize', this.onResize);
    }
    if (!this.signalsAttached) {
      this.signalsAttached = true;
      this.signalSource.on('SIGINT', this.onSignal);
      this.signalSource.on('SIGTERM', this.onSignal);
      // POSIX suspend (Ctrl+Z): на Windows этот жест не обещаем (разрез §4) —
      // слушатели там не ставятся.
      if (process.platform !== 'win32') {
        this.signalSource.on('SIGTSTP', this.onTstp);
        this.signalSource.on('SIGCONT', this.onCont);
        this.tstpAttached = true;
      }
    }
  }

  /**
   * Выход: снять окно, вернуть режимы и raw-mode. Идемпотентен: повторный вызов
   * (явный выход после сигнала) не выводит exit-последовательностей второй раз —
   * за них отвечает modesOn, а не «вызывали ли exit».
   */
  exit(): void {
    if (this.exited) return;
    this.exited = true;
    this.cancelPending();
    if (this.resizeAttached) {
      this.resizeAttached = false;
      const outStream = this.out as NodeJS.WriteStream;
      if (typeof outStream.off === 'function') outStream.off('resize', this.onResize);
    }
    if (this.signalsAttached) {
      this.signalsAttached = false;
      this.signalSource.off('SIGINT', this.onSignal);
      this.signalSource.off('SIGTERM', this.onSignal);
      if (process.platform !== 'win32') {
        this.signalSource.off('SIGTSTP', this.onTstp);
        this.signalSource.off('SIGCONT', this.onCont);
        this.tstpAttached = false;
      }
    }
    // Мышь снимается здесь же, где режимы кадра: exit идемпотентен, и ?1000l/?1006l
    // выводятся ровно один раз, что бы ни вызвало выход.
    this.leaveTerminalModes();
  }

  /**
   * Сворачивание и остановка (Ctrl+Z в raw-mode, внешний SIGTSTP): вернуть обычный
   * терминал, затем остановить процесс его default-действием — shell возвращается,
   * `fg` — штатный путь продолжения. Свой слушатель SIGTSTP снимается до raise:
   * иначе Node поймал бы поднятый сигнал сам и default-действия бы не было (это и
   * был прежний дефект: терминал возвращался, процесс оставался живым). Сам экран
   * остаётся «живым»: снимники и состояние не сняты — после SIGCONT он
   * восстанавливается полностью. На Windows жест не обещаем (разрез §4) — там метод
   * ничего не делает, как и слушателей SIGTSTP там нет.
   */
  suspendAndStop(): void {
    if (!this.isEntered) return;
    if (process.platform === 'win32') return;
    this.suspend();
    if (this.tstpAttached) {
      this.signalSource.off('SIGTSTP', this.onTstp);
      this.tstpAttached = false;
    }
    this.raiseTstp();
  }

  /**
   * Сворачивание без остановки: вернуть обычный терминал. Сам экран остаётся
   * «живым»: снимники, сигналы и состояние не сняты — после SIGCONT он обязан
   * восстановиться полностью.
   */
  suspend(): void {
    if (!this.isEntered) return;
    this.cancelPending();
    this.leaveTerminalModes();
  }

  /**
   * Возврат из сворачивания (SIGCONT): reacquire + full redraw. previous недействителен
   * (на main screen его уже нет), следующий кадр — полный; resync содержимого —
   * дело вызывающего (TuiApp.resync). Слушатель SIGTSTP, снятый путём остановки,
   * возвращается: следующий жест — тот же путь.
   */
  resume(): void {
    if (!this.isEntered) return;
    if (this.signalsAttached && !this.tstpAttached && process.platform !== 'win32') {
      this.signalSource.on('SIGTSTP', this.onTstp);
      this.tstpAttached = true;
    }
    this.setRawMode(true);
    if (this.isTty()) {
      this.write(ENTER_MODES);
      this.modesOn = true;
      this.activeStyle = 'default';
    }
    this.previous = null;
    this.cancelPending();
    this.schedule();
  }

  private leaveTerminalModes(): void {
    if (!this.modesOn) return;
    this.modesOn = false;
    this.write(EXIT_MODES);
    this.setRawMode(false);
    // Сброс в начале выхода: за нами остаётся обычный терминал с его собственными
    // цветами — и трекер больше не знает чужой активной стиль.
    this.activeStyle = 'default';
  }

  private setRawMode(mode: boolean): void {
    const stream = this.rawInput as NodeJS.ReadStream & { setRawMode?: (mode: boolean) => void };
    if (stream === null || typeof stream.setRawMode !== 'function') return;
    try {
      stream.setRawMode(mode);
    } catch {
      // Терминал мог закрыться раньше нас — возвращать режим уже некому.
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
      for (const segment of write.segments) {
        // SGR — на смене стиля, не на каждом ряду: ряд того же стиля, что уже активен,
        // не требует ничего. Цвет выключен — ни одного SGR, и это тот же кадр без цвета.
        if (this.color && segment.style !== this.activeStyle) {
          chunks.push(styleSgr(segment.style));
          this.activeStyle = segment.style;
        }
        chunks.push(segment.text);
      }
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
      for (let col = 0; col < this.width; col += 1) line.push({ ch: ' ', width: 1, style: 'default' });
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
