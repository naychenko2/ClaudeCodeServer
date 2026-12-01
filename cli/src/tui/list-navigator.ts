// ListNavigator — выбор в живом списке по stable id (CLI-TUI-7, §2 разреза).
// Живые списки каталога (69 проектов, 671 чата) меняются под открытым выбором:
// rename/delete/новый ответ переставляют или укорачивают массив. Индекс такого списка
// не может быть идентичностью выбора: TextPicker держит индекс своего снимка, здесь
// держится id — позиция каждый раз перечитывается против актуального списка.
//
// Что сохраняется между снимками списка:
// - selectedId: id живёт, пока жив в списке; удалённый id даёт ближайшего соседа по
//   старой позиции (при укорочении — последний), а не сброс на первый пункт;
// - offset (начало видимого окна): окно — страница, его начало кратно размеру окна;
//   шаг внутри страницы окна не двигает, за её край — следующая целая страница (CLI-TUI-11);
// - после снимка меньшей длины окно clamp'ится к его концу, выбранный id остаётся видимым.
//
// ↑/↓ — пункт, PgUp/PgDn и ←/→ — страница (окно), Home/End — края списка; на концах
// не оборачивается. Пустой список — null: нечего выбирать и хранить.

/** Размер видимого окна по умолчанию — тот же, что у picker'ов строки. */
export const LIST_WINDOW = 8;

export type ListNavigatorOptions = {
  /** Размер окна; по умолчанию LIST_WINDOW. */
  windowSize?: number;
  /** Изначальный выбранный id; по умолчанию — первый пункт. */
  selectedId?: string;
};

export class ListNavigator {
  private readonly source: () => readonly string[];
  private windowSize: number;
  /** Идентичность выбора: id, не индекс живого массива. */
  private id: string | null;
  /** Начало видимого окна: подтягивается к выбору только когда выбор выходит за край. */
  private offset = 0;
  /** Позиция последнего прочитанного выбора: по ней находится сосед удалённого id. */
  private lastIndex = -1;

  constructor(source: () => readonly string[], options: ListNavigatorOptions = {}) {
    this.source = source;
    this.windowSize = Math.max(1, options.windowSize ?? LIST_WINDOW);
    this.id = options.selectedId ?? null;
  }

  /**
   * Размер окна под живую высоту списка (CLI-TUI-9): его задаёт геометрия экрана,
   * та же, по которой рендер делит сайдбар на секции. Окно не может расходиться с
   * тем, что реально рисуется.
   */
  setWindowSize(size: number): void {
    this.windowSize = Math.max(1, Math.floor(size));
  }

  /** Актуальный список читается на каждое действие: копия списка не держится. */
  private ids(): readonly string[] {
    return this.source();
  }

  /**
   * Прочитать выбор против актуального списка: id жив → его позиция; id удалён →
   * ближайший сосед по старой позиции (при укорочении списка — последний пункт),
   * позиция запоминается. Пустой список — null.
   */
  selectedId(): string | null {
    const items = this.ids();
    if (items.length === 0) {
      // Пустого списка нет — нет и выбора, и памяти о позиции: возврат непустого
      // списка начинается с первого пункта, а не с несуществующего прошлого индекса.
      this.id = null;
      this.lastIndex = -1;
      this.offset = 0;
      return null;
    }
    if (this.id !== null) {
      const at = items.indexOf(this.id);
      if (at >= 0) {
        this.lastIndex = at;
        this.follow();
        return this.id;
      }
    }
    // Выбранного id нет: сосед по последней прочитанной позиции — не сброс на край.
    const fallback = Math.max(0, Math.min(this.lastIndex < 0 ? 0 : this.lastIndex, items.length - 1));
    this.id = items[fallback]!;
    this.lastIndex = fallback;
    this.follow();
    return this.id;
  }

  /** Позиция выбранного id в актуальном списке; -1 — списка нет. */
  selectedIndex(): number {
    const items = this.ids();
    if (items.length === 0) return -1;
    this.selectedId(); // перечитать выбор: позиция актуальна только против живого списка
    return this.lastIndex;
  }

  /** ↑/↓: сдвиг выбора на пункт; за краями списка — без оборота. */
  move(delta: number): string | null {
    const items = this.ids();
    if (items.length === 0 || delta === 0) return this.selectedId();
    const current = this.selectedIndex();
    const next = current + delta;
    if (next < 0 || next >= items.length) return this.selectedId(); // край не оборачивается
    return this.selectAt(items, next);
  }

  /** PgUp/PgDn и ←/→: сдвиг на страницу (windowSize); за границей — крайний пункт. */
  page(delta: number): string | null {
    const items = this.ids();
    if (items.length === 0 || delta === 0) return this.selectedId();
    const current = this.selectedIndex();
    const raw = current + delta * this.windowSize;
    return this.selectAt(items, raw < 0 ? 0 : raw >= items.length ? items.length - 1 : raw);
  }

  /** Home/End: первый/последний пункт списка. */
  edge(edge: 'start' | 'end'): string | null {
    const items = this.ids();
    if (items.length === 0) return null;
    return this.selectAt(items, edge === 'start' ? 0 : items.length - 1);
  }

  /** Явный выбор по id (клик по строке, возврат к id после resync). */
  select(id: string): string | null {
    const items = this.ids();
    const at = items.indexOf(id);
    if (at < 0) return this.selectedId(); // чужого id в списке нет: выбор не меняется
    return this.selectAt(items, at);
  }

  /** Начало видимого окна после перечитывания против актуального списка. */
  windowStart(): number {
    const items = this.ids();
    if (items.length === 0) return 0;
    this.selectedId();
    return this.offset;
  }

  /** Пункты видимого окна (не больше windowSize): выбранный id всегда внутри него. */
  visibleIds(): string[] {
    const items = this.ids();
    if (items.length === 0) return [];
    this.selectedId();
    const start = this.offset;
    const visible: string[] = [];
    for (let position = start; position < items.length && visible.length < this.windowSize; position += 1) {
      visible.push(items[position]!);
    }
    return visible;
  }

  private selectAt(items: readonly string[], position: number): string | null {
    const id = items[position];
    if (id === undefined) return null;
    this.id = id;
    this.lastIndex = position;
    this.follow();
    return id;
  }

  /**
   * Окно — страница (CLI-TUI-11): начало кратно размеру окна, выбор относится к своей
   * странице (тот же образец, что state.pages в ide-minimal: page = index / PAGE).
   * Шаг внутри страницы окна не двигает; за её край — следующая целая страница.
   *
   * Прежнее «минимально подтянутое» окно расходилось с индикатором страницы: тот считал
   * страницы от windowStart, а окно стояло за выбранной позицией, и после первого PgDn
   * «1–8 из 40 · стр 1/5» описывал уже не то, что показано (M1). Окно-страница делает их
   * одним и тем же; последняя страница может быть неполной — индикатор говорит ровно
   * то число, что нарисовано.
   */
  private follow(): void {
    const items = this.ids();
    if (items.length === 0) {
      this.offset = 0;
      return;
    }
    const pageStart = Math.floor(this.lastIndex / this.windowSize) * this.windowSize;
    this.offset = Math.max(0, Math.min(pageStart, items.length - 1));
  }
}
