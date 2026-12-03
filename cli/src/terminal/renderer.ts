// TerminalRenderer — единственный писатель в stdout/stderr (§3 разреза).
// Каждая строка (в том числе пришедшая с сервера) проходит санитизацию управляющих
// последовательностей: содержимое ответа не должно менять заголовок терминала,
// буфер обмена или раскладку вывода. Свои служебные escape (смена строки статуса)
// renderer emits сам — их он из вывода не убирает.

import { Writable } from 'node:stream';
import { type ContextFacts, formatContextLine } from './context-line.ts';
import { sanitizeForTerminal } from './sanitize.ts';

// Общий санитизатор REPL и TUI живёт в ./sanitize.ts; здесь — его реэкспорт для
// существующих потребителей (permissions.ts, тесты).
export { sanitizeForTerminal };

/**
 * Словарь смыслов строки (общий для REPL и ленты). 'userMessage' (CLI-W3-3) — реплика
 * человека: различает её источник (controller.userMessageStyle), а не рендер по строке.
 * В REPL стиль ничего не добавляет: метку «Вы: » несёт сам текст, как печаталось всегда;
 * в ленте TUI по нему строка получает фон/цвет роли userMessage (tui/jsvision/theme.ts).
 */
export type RendererStyle = 'plain' | 'muted' | 'error' | 'success' | 'command' | 'selected' | 'userMessage';

/**
 * Зона ввода raw-REPL: подсказка и строка живут на экране между нажатиями. Внешняя
 * запись (ответ сервера, статус) убирает зону на время своей строки и возвращает после —
 * иначе строка ввода перемешалась бы с выводом.
 *
 * prefill — предзаполнение строки текстом, который вернул сервер (composer_restore):
 * ставит его в ПУСТОЙ буфер и возвращает true; набранный черновик пользователя не
 * затирается — false. Операция над зоной, а не над выводом: её выполняет только владелец
 * буфера (ReplTerminal), поэтому она опциональна — на не-TTY зоны нет.
 *
 * openPermission — подключить диалог разрешения к строке ввода (CLI-UI-3d): тот же
 * характер, что prefill: операция над зоной (её выполняет только владелец буфера),
 * черновик не трогается. Контроллер зовёт её при приходе permission_request.
 *
 * returnPendingDraft — вернуть на строку черновик, съеденный разрешением (CLI-UI-3d
 * rework): операция над зоной после снятия запроса; занятый новой правкой буфер не
 * затирается. Очередь зовёт её, когда очередь пуста.
 */
export type InputZone = {
  hide(): void;
  show(): void;
  prefill?(text: string): boolean;
  openPermission?(): void;
  returnPendingDraft?(): void;
};

/**
 * Фирменный оранжевый: C.accent из lib/design.ts (#D97757 — --c-accent светлой темы theme.css).
 * Единственный цвет, который renderer сам добавляет к выводу: акцентная кромка стартовой
 * шапки. Точного слота в 256-палитре xterm нет; ближайший в цветовом кубе — 173 (215,135,95).
 */
const ACCENT_RGB = { r: 217, g: 119, b: 87, x256: 173 };
const COLOR_RESET = '\x1b[0m';

const PREFIX: Record<RendererStyle, string> = {
  plain: '',
  muted: '',
  error: '! ',
  success: '✓ ',
  command: '',
  // Выбранная строка всплывающей подсказки: знак, а не цвет — вывод остаётся текстом.
  selected: '> ',
  // Реплика человека: метку «Вы: » несёт текст (userMessageLabel), префикса нет —
  // REPL-вывод строки не меняется; различие видно ленте TUI через роль темы.
  userMessage: '',
};

export class TerminalRenderer {
  private out: Writable;
  private err: Writable;
  // Строка статуса живёт одной строкой над вводом; на не-TTY (CI, pipe) она печатается
  // один раз как обычная строка — cursor-escape там не нужен и только шумел бы в логе.
  private redrawStatus: boolean;
  /** Последняя повествовательная строка статуса (тот же смысл, что до CLI-UI-3a). */
  private statusLine: string | null = null;
  /**
   * Известные факты контекста (проект/чат, модель, связь, состояние). Их наполняет
   * контроллер живого хода и точка входа; renderer держит их, чтобы пересобирать
   * строку при смене фактов и ширины и возвращать её после своей строки.
   * Пусто до первого факта — строки контекста нет, слот занимает повествование.
   */
  private contextFacts: ContextFacts | null = null;
  /** Ширина, на которую строка собрана последний раз: на ней же её перерисовываем. */
  private contextWidth = 0;
  /** true — строка слота (контекст либо повествование) сейчас последняя на экране. */
  private slotShown = false;
  // Поток ответа: text_delta пишется без перевода строки до result/ошибки/выхода.
  private streamOpen = false;
  // Строка открытого потока уже переведена (эхо команды, набранной во время ответа):
  // следующий вывод и закрытие потока не добавляют второй перевод — иначе пустая строка.
  private streamLineBroken = false;
  /** Зона ввода raw-REPL: на время внешней строки она уступает место и возвращается после. */
  inputZone: InputZone | null = null;
  private zoneHidden = false;

  constructor(out: Writable = process.stdout, err: Writable = process.stderr) {
    this.out = out;
    this.err = err;
    this.redrawStatus = Boolean((out as NodeJS.WriteStream).isTTY);
  }

  print(text: string, style: RendererStyle = 'plain'): void {
    this.external(() => {
      this.closeStreamLine();
      const line = this.decorate(sanitizeForTerminal(text), style);
      this.clearStatus();
      this.out.write(line + '\n');
      this.restoreStatus();
    });
  }

  error(text: string): void {
    this.external(() => {
      this.closeStreamLine();
      const line = this.decorate(sanitizeForTerminal(text), 'error');
      this.clearStatus();
      this.err.write(line + '\n');
      this.restoreStatus();
    });
  }

  /**
   * Потоковая печать text_delta: без перевода строки и без перерисовки статуса внутри
   * ответа. На TTY первый кусок уходит с новой строки — иначе он прилипнет к приглашению
   * ввода; на не-TTY лишних пустых строк нет.
   */
  stream(text: string): void {
    const clean = sanitizeForTerminal(text);
    if (clean === '') return;
    if (!this.streamOpen) {
      this.hideZone();
      this.clearStatus();
      this.statusLine = null;
      if (this.redrawStatus) this.out.write('\n');
      this.streamOpen = true;
    }
    this.out.write(clean);
    // Текст снова занимает строку: закрытие потока обязано её перевести.
    this.streamLineBroken = false;
  }

  /** Закрыть строку потока, если она открыта: ответ закончился. */
  endStream(): void {
    if (!this.streamOpen) return;
    if (!this.streamLineBroken) this.out.write('\n');
    this.streamOpen = false;
    this.streamLineBroken = false;
    // Строка контекста снималась на время потока — после его конца она возвращается
    // до строки ввода: слот пустой, а факты живы.
    if (this.redrawStatus && this.contextFacts !== null && !this.slotShown) this.writeContextLine();
    this.showZone();
  }

  /**
   * Перевести строку открытого потока, оставив поток открытым: эхо команды, набранной
   * во время ответа (её печатает владелец зоны ввода). Ручной '\n' в обход renderer
   * оставлял строку потока незакрытой, и ближайший `print`/`endStream` добавлял второй
   * перевод — пустую строку между эхом и следующим выводом.
   */
  breakStreamLine(): void {
    if (!this.streamOpen || this.streamLineBroken) return;
    this.out.write('\n');
    this.streamLineBroken = true;
  }

  /**
   * Владелец зоны снова её нарисовал (raw-REPL `draw`): зона на экране, курсор в её
   * строке. Renderer опять управляет скрытием и возвратом зоны вокруг внешних строк.
   */
  inputZoneDrawn(): void {
    this.zoneHidden = false;
    this.streamLineBroken = false;
  }

  get streaming(): boolean {
    return this.streamOpen;
  }

  /**
   * Ширина, на которой последний раз собрана строка контекста (0 — неизвестна).
   * Её читают служебные списки (подсказка команд), чтобы не мерить ширину дважды:
   * тот же источник, что у строки контекста.
   */
  get width(): number {
    return this.contextWidth;
  }

  private closeStreamLine(): void {
    if (!this.streamOpen) return;
    if (!this.streamLineBroken) this.out.write('\n');
    this.streamLineBroken = true;
    this.streamOpen = false;
  }

  /**
   * Всплывающая подсказка: строки над вводом, выбранная помечена «>».
   * Содержимое — те же строки, что печатает /help (один реестр), и оно так же
   * проходит санитизацию: описание команды не может поменять раскладку вывода.
   */
  suggestions(lines: readonly string[], selectedIndex: number): void {
    lines.forEach((line, index) => {
      this.print(line, index === selectedIndex ? 'selected' : 'muted');
    });
  }

  /**
   * Рамка стартовой шапки: бокс из box-drawing символов заданной ширины с акцентной кромкой,
   * если терминар принимает цвет. Рамка — собственная разметка renderer'а, не содержимое
   * ответа: санитизации она не проходит; внутренний текст санитизируется как обычно и
   * обрезается по ширине рамки — бокс не должен разъезжаться.
   */
  frame(text: string, width: number): void {
    this.external(() => {
      this.closeStreamLine();
      this.clearStatus();
      const inner = Math.max(1, width - 4);
      const shown = sanitizeForTerminal(text).slice(0, inner);
      const pad = ' '.repeat(inner - shown.length);
      const horizontal = '─'.repeat(Math.max(0, width - 2));
      const paint = this.colorPaint();
      const lines = paint === null
        ? [`╭${horizontal}╮`, `│ ${shown}${pad} │`, `╰${horizontal}╯`]
        : [
          `${paint}╭${horizontal}╮${COLOR_RESET}`,
          `${paint}│${COLOR_RESET} ${shown}${pad} ${paint}│${COLOR_RESET}`,
          `${paint}╰${horizontal}╯${COLOR_RESET}`,
        ];
      for (const line of lines) this.out.write(line + '\n');
      this.restoreStatus();
    });
  }

  status(text: string, kind: RendererStyle = 'muted'): void {
    this.external(() => {
      // Статус — отдельная строка: открытую строку потока закрываем, иначе статус
      // прилипнет к последнему куску ответа («…текст.Готов к вводу.»).
      this.closeStreamLine();
      const line = this.decorate(sanitizeForTerminal(text), kind);
      this.clearStatus();
      this.out.write(line + '\n');
      if (this.contextFacts === null) {
        this.statusLine = line;
        this.slotShown = this.redrawStatus;
      } else if (this.redrawStatus) {
        // Живой контекст: повествование заняло место строки слота и сразу возвращает
        // её — строка контекста остаётся последней над вводом, повествование уходит выше.
        this.writeContextLine();
      }
    });
  }

  /**
   * Наполнить факты контекста и пересобрать строку. Пустое поле patch — «ещё не знаю»:
   * прежнего значения оно не трогает (до `session_started` модель честно опущена).
   * `width` — ширина терминала; без неё строка остаётся на прежней ширине.
   */
  setContext(patch: Partial<ContextFacts>, width?: number): void {
    if (typeof width === 'number' && width > 0) this.contextWidth = width;
    this.contextFacts = this.contextFacts === null ? { ...patch } : { ...this.contextFacts, ...patch };
    this.refreshContext();
  }

  /**
   * Пересобрать и перерисовать строку контекста: по новой ширине (resize) или после
   * смены фактов. На TTY строка живёт там же, где строка статуса, — одна строка над
   * вводом; при открытом потоке она не вклеивается в текст ответа: строка потока
   * переводится, строка пишется после неё, поток остаётся открытым.
   * Сбой записи (закрытый терминал) не роняет вызывающего: строка — служебная.
   */
  refreshContext(width?: number): void {
    if (typeof width === 'number' && width > 0) this.contextWidth = width;
    if (this.contextFacts === null) return;
    try {
      this.external(() => {
        // Открытая строка потока — не место для служебной строки: сначала переводим её
        // (сам поток остаётся открытым — следующие дельты лягут с новой строки).
        this.breakStreamLine();
        this.clearStatus();
        this.writeContextLine();
      });
    } catch {
      // Терминал мог закрыться раньше строки — это не повод ронять REPL.
    }
  }

  /**
   * Печать строки контекста в слот: на TTY она становится последней строкой над вводом
   * (и снимается следующим clearStatus), на не-TTY — обычная строка журнала, одна на
   * каждую смену фактов.
   */
  private writeContextLine(): void {
    const facts = this.contextFacts;
    if (facts === null) return;
    this.out.write(formatContextLine(facts, this.contextWidth) + '\n');
    if (this.redrawStatus) this.slotShown = true;
  }

  clearStatusLine(): void {
    this.external(() => {
      this.clearStatus();
      this.statusLine = null;
    });
  }

  /**
   * Внешняя строка поверх зоны ввода: зона сначала убирается, после записи возвращается.
   * Вложенные вызовы (зона сама пишет через renderer) второго скрытия не делают.
   *
   * Зону может держать скрытой открытый поток ответа. Если эта запись поток закрывает
   * (`closeStreamLine`), зону надо вернуть здесь же: `endStream` после неё уже no-op,
   * и без этого строка ввода осталась бы скрытой навсегда.
   */
  private external(write: () => void): void {
    const zone = this.inputZone;
    if (zone === null || (this.zoneHidden && !this.streamOpen)) {
      write();
      return;
    }
    this.hideZone();
    try {
      write();
    } finally {
      this.showZone();
    }
  }

  private hideZone(): void {
    const zone = this.inputZone;
    if (zone === null || this.zoneHidden) return;
    this.zoneHidden = true;
    zone.hide();
  }

  private showZone(): void {
    const zone = this.inputZone;
    if (zone === null || !this.zoneHidden) return;
    this.zoneHidden = false;
    zone.show();
  }

  /**
   * Краска рамки стартовой шапки: не-TTY и NO_COLOR — без цвета (пайповый вывод обязан
   * оставаться машинно читаемым); truecolor и 256-цветный терминар — ближайший к фирменному
   * оранжевому; 16-цветному терминару фирменный оранжевый не доступен — та же шапка без окраски.
   */
  private colorPaint(): string | null {
    if (!this.redrawStatus) return null;
    const noColor = process.env.NO_COLOR;
    if (noColor !== undefined && noColor !== '') return null;
    const colorterm = process.env.COLORTERM;
    if (colorterm === 'truecolor' || colorterm === '24bit') {
      return `\x1b[38;2;${ACCENT_RGB.r};${ACCENT_RGB.g};${ACCENT_RGB.b}m`;
    }
    if ((process.env.TERM ?? '').includes('256color')) return `\x1b[38;5;${ACCENT_RGB.x256}m`;
    return null;
  }

  private decorate(text: string, style: RendererStyle): string {
    return PREFIX[style] + text;
  }

  private clearStatus(): void {
    if (this.slotShown && this.redrawStatus) {
      this.out.write('\x1b[1A\x1b[2K');
      this.slotShown = false;
    }
  }

  /**
   * Вернуть строку слота после своей записи: при живом контексте — строку контекста
   * (она пересобирается из фактов), иначе — повествовательный статус, как раньше.
   */
  private restoreStatus(): void {
    if (!this.redrawStatus) return;
    if (this.contextFacts !== null) {
      this.writeContextLine();
      return;
    }
    if (this.statusLine !== null) {
      this.out.write(this.statusLine + '\n');
      this.slotShown = true;
    }
  }
}
