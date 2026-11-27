// TextPicker — общий текстовый picker интерактивных вопросов (CLI-UI-3b).
// Он не знает ни терминала, ни транспорта, ни того, что выбирается: принимает готовый
// список пунктов, держит выбранный индекс и видимое окно до 8 строк; ↑/↓ двигают выбор
// (окно следует за выбором), ←/→ листают страницы, Enter возвращает выбранный пункт
// ровно один раз, Esc закрывает без действия. Выбор обозначается символом «>», а не
// цветом: при NO_COLOR тот же вывод читается так же.
//
// Граница ответственности: список ОТБИРАЕТ вызывающий (фильтр реестра команд, список
// с сервера), picker только выбирает из отданного. Последующие шаги (permission,
// списки проектов/чатов/персон) подключаются к этому же примитиву — отдельной state
// machine на каждый список не разводится.

/** Строк списка, видимых сразу: окно не шире этого. */
export const PICKER_WINDOW = 8;

/** Маркер выбора — символ, не цвет (тот же «>», что в макете hybrid.html). */
export const PICKER_MARK = '>';

export type PickerOptions<T> = {
  /** Размер окна; по умолчанию PICKER_WINDOW. */
  windowSize?: number;
  /** Как строить текст пункта; по умолчанию — сам пункт как текст. */
  render?: (item: T) => string;
};

export class TextPicker<T> {
  // Список читается через источник, а не хранится копией: живые списки (снимок
  // очереди) заменяются целиком во время открытого picker'а — выбор переоценивается
  // по новому списку, и невалидного индекса не остаётся. Статический список —
  // тот же источник: () => items.
  private readonly source: () => readonly T[];
  private readonly windowSize: number;
  private readonly render: (item: T) => string;
  private index = 0;
  /** Начало видимого окна: подтягивается к выбору только когда выбор выходит за край. */
  private start = 0;
  private closed = false;

  constructor(items: readonly T[] | (() => readonly T[]), options: PickerOptions<T> = {}) {
    this.source = typeof items === 'function' ? items : () => items;
    this.windowSize = Math.max(1, options.windowSize ?? PICKER_WINDOW);
    this.render = options.render ?? ((item: T): string => String(item));
  }

  /** Текущий список: источник может вернуть новый снимок в любой момент. */
  private list(): readonly T[] {
    return this.source();
  }

  /** Открыт ли picker: пустой список открывать нечего, закрытый больше не действует. */
  get isOpen(): boolean { return !this.closed && this.list().length > 0; }
  get count(): number { return this.list().length; }
  get selectedIndex(): number { return this.index; }

  /**
   * Пересчёт выбора к текущему списку: новый снимок (меньше прежнего) не должен
   * оставить индекс за его концом — выбор подтягивается к последнему пункту,
   * окно следует за ним.
   */
  private clamp(): void {
    const items = this.list();
    if (items.length === 0) return;
    if (this.index >= items.length) this.index = items.length - 1;
    this.follow();
  }

  /** Выбранный пункт; null — picker пуст или закрыт. Индекс сперва пересчитан к списку. */
  get selected(): T | null {
    if (!this.isOpen) return null;
    this.clamp();
    return this.list()[this.index] ?? null;
  }

  /**
   * Окно подтягивается к выбору минимально: сдвигается ровно настолько, чтобы выбор
   * вернулся внутрь. Пошаговое ↓ не переставляет список на каждый шаг — только когда
   * выбранная строка ушла бы за нижний край окна.
   */
  private follow(): void {
    const items = this.list();
    if (this.index < this.start) this.start = this.index;
    else if (this.index >= this.start + this.windowSize) this.start = this.index - this.windowSize + 1;
    this.start = Math.max(0, Math.min(this.start, items.length - this.windowSize));
  }

  /** ↑/↓: сдвиг выбора внутри списка; на концах списка не оборачивается. */
  move(delta: number): void {
    if (!this.isOpen || delta === 0) return;
    this.clamp();
    const next = this.index + delta;
    if (next < 0 || next >= this.list().length) return;
    this.index = next;
    this.follow();
  }

  /** ←/→: сдвиг на страницу (windowSize); за границей — последний пункт списка. */
  page(delta: number): void {
    if (!this.isOpen || delta === 0) return;
    this.clamp();
    const length = this.list().length;
    const next = this.index + delta * this.windowSize;
    this.index = next < 0 ? 0 : next >= length ? length - 1 : next;
    this.follow();
  }

  /** Esc: закрыть без действия. Поздние клавиши закрытый picker не принимает. */
  close(): void {
    this.closed = true;
  }

  /**
   * Enter: вернуть выбранный пункт ровно один раз. После этого picker закрыт:
   * повторный Enter даёт null — тот же пункт второй раз не возвращается, и поздний
   * Enter после close() не принимается.
   */
  submit(): T | null {
    const item = this.selected;
    if (item === null) return null;
    this.closed = true;
    return item;
  }

  /** Первая строка видимого окна: выбранный пункт всегда внутри окна. */
  windowStart(): number {
    return this.start;
  }

  /**
   * Строки видимого окна (не больше windowSize): выбранная строка помечена «>»,
   * остальные — отступом. Маркер — часть текста строки, не стиль и не ANSI-цвет.
   * Индекс за границами нового списка не остаётся: выбор подтягивается к нему,
   * как к краю окна.
   */
  visibleLines(render?: (item: T) => string): string[] {
    this.clamp();
    const items = this.list();
    if (items.length === 0) return [];
    const draw = render ?? this.render;
    const start = this.windowStart();
    const lines: string[] = [];
    for (let position = start; position < items.length && lines.length < this.windowSize; position += 1) {
      const marker = position === this.index ? `${PICKER_MARK} ` : '  ';
      lines.push(`${marker}${draw(items[position]!)}`);
    }
    return lines;
  }
}
