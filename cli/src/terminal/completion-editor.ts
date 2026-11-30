// CompletionEditor — редактор одной строки ввода с подсказкой (CLI-TUI-5: вынесен из
// repl.ts по §2 разреза полноэкранного клиента). Без печати и ANSI: он держит буфер,
// picker'ы (completion/queue/list/permission/help) и правила Enter/Esc, а строки отдаёт
// renderLines() — выводит их владелец строки (raw-зона ReplTerminal, строчная форма
// startRepl, в будущем — TUI). Никакого вывода у редактора нет: ни print, ни escape.
//
// Состояние одно на REPL: один буфер, одна input zone и один picker для «/-списка».
// Второго readline и отдельной state machine под список нет; следующие интерактивные
// вопросы подключаются к тому же TextPicker.
// Подсказка открыта, пока в начале «/» и в набранном нет пробела (тот же признак, что в
// макете); после пробела начинаются аргументы — список закрывается, текст остаётся.

import {
  type CommandContext, type CommandRegistry, type CommandSpec, type HelpState, type ListChoice, completionInput,
  filterByPrefix, formatHelpLines, helpLines, openCommandPicker, openListPicker, openQueuePicker,
} from './commands.ts';
import type { PendingMessage } from '../protocol/serverMessages.ts';
import type { LiveSession } from '../session/controller.ts';
import { PERMISSION_ANSWER_WORDS, type PermissionChoice } from './permissions.ts';
import { TextPicker } from './text-picker.ts';

/**
 * Результат «Enter по выбору»: строку израсходовал сам выбор (ответ уже ушёл через
 * submitSelectedPermission). Это не строка и не ход: runLine обязан не видеть в
 * ней ни текста, ни команды.
 */
export const NO_LINE = '\x1e';

/**
 * Среду редактора даёт его владелец: ширину вывода для формата списков и признак
 * «идёт поток ответа» (по нему helpState не выдаёт «busy» раньше времени). Редактор
 * не знает ни TerminalRenderer'а, ни TUI-экрана — среда для них одна.
 */
export type EditorEnv = {
  /** Ширина вывода (0 — неизвестна: без неё список не обрезается). */
  width(): number;
  /** Идёт ли сейчас поток ответа. */
  isStreaming(): boolean;
};

/**
 * Строка пустого результата фильтра («фильтр открыт, совпадений 0») — не то же, что
 * «подсказка закрыта»: при «/zzz» список открыт и честно говорит, что ничего не нашёл.
 * Подсказка та же, что в макете: Esc — скрыть, Backspace — изменить фильтр.
 */
export function emptyFilterLine(prefix: string): string {
  return `Нет команд для «${prefix}». Esc — скрыть, Backspace — изменить фильтр.`;
}

export class CompletionEditor {
  private buffer = '';
  private picker: TextPicker<CommandSpec> | null = null;
  /**
   * Picker снимка очереди (CLI-UI-3c /queue): активен только между /queue и её
   * Enter/Esc — постоянной панели очереди нет. Любой новый набор текста её снимает.
   */
  private queue: TextPicker<PendingMessage> | null = null;
  /**
   * Picker выбора разрешения (CLI-UI-3d): НЕ копия состояния — это тот же TextPicker,
   * который держит очередь разрешений. Здесь он только подключён к клавишам строки:
   * второй машины выбора и второго readline нет. Снимается Enter'ом (ответ ушёл),
   * Esc'ом (видимый отказ от выбора — быстрые пути остаются) или самой очередью
   * (ответ/снятие запроса) — закрытый picker не рисуется и не принимает клавиш.
   */
  private permission: TextPicker<PermissionChoice> | null = null;
  /**
   * Пользователь двигал выбор запроса ↑/↓/←/→: Enter подтверждает выбранный пункт
   * даже при набранном черновике — черновик не ответ и не строка, он остаётся на
   * строке ввода. Снимается на новом запросе (openPermission): новый выбор не касан.
   */
  private permissionTouched = false;
  /**
   * Открытый стрелочный выбор списка (CLI-UI-3e /use, /open, /talk без аргумента):
   * пункты и их строки дала команда, здесь — тот же TextPicker и его клавиши. Тип
   * пункта остаётся у команды: здесь список держится как «то, что выбирается», а
   * choose зовётся ровно для пункта, который вернул submit().
   */
  private list: TextPicker<unknown> | null = null;
  private onChoose: ((item: never) => void | Promise<void>) | null = null;
  /** true с Esc и до следующей правки буфера: «подсказка закрыта» — отдельное состояние. */
  private dismissed = false;
  private lastPrefix: string | null = null;
  /**
   * Черновик, съеденный быстрым путём разрешения: текст ушёл в answerPermission и не
   * стал ответом (запрос остался) — копия держится здесь и возвращается на строку
   * при снятии запроса (ответ, решение другого клиента, конец хода). Новый набор
   * текста или явное снятие (Ctrl+C, выход) перечёркивают копию: человек сказал, что
   * черновика нет. Явный ответ (1/3/y/n) черновиком не был — копию не берёт: при
   * строчном наборе черновик и есть та строка, что стала ответом.
   */
  private pendingDraft: string | null = null;
  /**
   * Открыта «?»-справка (CLI-UI-3f): временная текстовая справка о текущем состоянии
   * перед строкой ввода. Это режим той же зоны ввода, не второй readline и не overlay
   * поверх истории: её возвращает тот же renderLines(), когда ни один picker не открыт.
   * Закрывается повторным «?» (на выполнении строки), Esc'ом или новым набором текста.
   */
  private helpOpen = false;

  private readonly registry: CommandRegistry;
  private readonly env: EditorEnv;
  /** Контекст для правила доступности; без него фильтр не знает, что недоступно. */
  private readonly context: CommandContext | undefined;
  /** Живой ход: по нему редактор знает о запросе разрешения и подтверждает выбор. */
  private readonly session: LiveSession | undefined;

  // Параметр-свойство класса здесь нельзя: тесты исполняются strip-only mode Node,
  // который его не поддерживает.
  constructor(
    registry: CommandRegistry,
    env: EditorEnv,
    context?: CommandContext,
    session?: LiveSession,
  ) {
    this.registry = registry;
    this.env = env;
    this.context = context;
    this.session = session;
  }

  static showsCompletion(text: string): boolean {
    return text.startsWith('/') && !/\s/.test(text);
  }

  /** Фильтр открыт и не скрыт Esc'ом — при 0 совпадений он показывает пустой результат. */
  private filterActive(): boolean {
    return !this.dismissed && CompletionEditor.showsCompletion(this.buffer);
  }

  /** Открыт любой picker: список команд, очередь, разрешение или список выбора — ←/→ листают тот, что открыт. */
  get open(): boolean {
    return (this.picker !== null && this.picker.count > 0)
      || (this.queue !== null && this.queue.isOpen)
      || this.isPermissionOpen
      || this.isListOpen;
  }

  /** Открыт picker очереди: Enter по нему — просмотр реплики, не выполнение строки. */
  get isQueueOpen(): boolean {
    return this.queue !== null && this.queue.isOpen;
  }

  /** Открыт стрелочный выбор списка: Enter по нему — выбор пункта командой, не выполнение строки. */
  get isListOpen(): boolean {
    return this.list !== null && this.list.isOpen;
  }

  /** Открыт picker разрешения: Enter по нему — ответ, а не строка и не черновик. */
  get isPermissionOpen(): boolean {
    return this.permission !== null && this.permission.isOpen;
  }

  /** Открыта «?»-справка: «?» на пустом буфере — жест этой зоны, а не строка. */
  get isHelpOpen(): boolean {
    return this.helpOpen;
  }

  /**
   * «?» на буфере — жест справки (открыть/закрыть), а не строка и не «Enter по пункту»:
   * он не трогает открытый выбор. В состоянии разрешения справка не открывается —
   * там клавиши говорит сам диалог; закрытую справку жест снимает и там.
   */
  isHelpGesture(): boolean {
    return this.buffer === '?' && (this.helpOpen || !this.hasPending);
  }

  /**
   * Есть живой запрос разрешения: даже когда выбор закрыт Esc'ом, ↑/↓ возвращают
   * его и быстрые пути (1/3, y/n, пустой Enter) остаются ответом, а не ходом.
   */
  get hasPending(): boolean {
    return this.session !== undefined && this.session.hasPendingPermission();
  }

  /** Открыть/закрыть «?»-справку (на выполнении строки «?»): она предлагается только
   * на пустом буфере — символ в набранном тексте остаётся символом, как любой другой. */
  toggleHelp(): void {
    this.helpOpen = !this.helpOpen;
  }

  /**
   * Состояние, о котором говорит справка: по фактам живого хода и picker'ов этого
   * редактора, в порядке реальных возможностей — живой запрос разрешения ближе выбора,
   * выбор ближе возврата текста «Стопа», возврат ближе занятого хода; иначе покой.
   * Состояние не хранится: каждый кадр пересчитывается по теперешним фактам — поздний
   * permission или result не возвращает устаревшую справку.
   */
  helpState(): HelpState {
    if (this.isPermissionOpen || this.hasPending) return 'permission';
    if (this.open) return 'picker';
    if (this.session?.canRestore === true) return 'afterStop';
    if ((this.session?.isBusy() ?? false) || this.env.isStreaming()) return 'busy';
    return 'idle';
  }

  /** Строки справки текущего состояния, обрезанные по живой ширине — как строки списков. */
  private helpRows(): string[] {
    return formatHelpLines(helpLines(this.registry, this.helpState(), this.context), this.width());
  }

  /**
   * Открыть выбор разрешения в этом редакторе (пришёл запрос): набранный черновик
   * не затирается — picker встаёт над строкой. Выбор держит очередь; редактор только
   * направляет к ней клавиши (тот же порядок подключения, что openQueue/prefill).
   */
  openPermission(): void {
    this.permission = this.session?.permissionSelection?.() ?? null;
    this.permissionTouched = false; // новый выбор не касан: Enter по нему — как раньше
  }

  /**
   * Открыть picker снимка очереди (CLI-UI-3c /queue): строки — тот же форматтер,
   * что печатает автомат изменений, источник — живой снимок. Пустого списка нет:
   * нечего выбирать.
   */
  openQueue(source: () => readonly PendingMessage[], isBusy: () => boolean): void {
    this.queue = source().length === 0 ? null : openQueuePicker(source, isBusy, this.width());
  }

  /**
   * Enter по открытому picker'у очереди: выбранный пункт возвращается вызывающему —
   * полный текст печатает он сам (printQueuedText: read-only просмотр, не изъятие).
   * Picker закрывается своим submit(): повторный Enter после него ничего не печатает.
   */
  submitQueued(): PendingMessage | null {
    const item = this.queue?.submit() ?? null;
    if (item === null) return null;
    this.queue = null;
    return item;
  }

  /**
   * Открыть стрелочный выбор списка (CLI-UI-3e /use, /open, /talk без аргумента):
   * тот же TextPicker, что у реестра команд и очереди, — отдельной state machine под
   * «выбрать проект/чат/персону» нет. Пустой список не открывается: нечего выбирать.
   * Открытым остаётся до Enter/Esc или нового набора текста — тот же срок, что у
   * выбора очереди: стрелки должны иметь адресата после печати списка.
   */
  openList<T>(request: ListChoice<T>): void {
    if (request.items.length === 0) {
      this.list = null;
      this.onChoose = null;
      return;
    }
    this.list = openListPicker<unknown>(
      request.items as readonly unknown[],
      (item: unknown) => request.render(item as never),
      this.width(),
    );
    this.onChoose = request.choose as (item: never) => void | Promise<void>;
  }

  /**
   * Enter по открытому списку: выбор делает `choose` команды — ровно для пункта,
   * который вернул submit(). Picker снимается до действия: поздний Enter после
   * закрытого списка второго выбора не даёт (тот же порядок, что submitQueued).
   */
  async submitList(): Promise<void> {
    const picker = this.list;
    const choose = this.onChoose;
    this.list = null;
    this.onChoose = null;
    if (picker === null || choose === null) return;
    const item = picker.submit();
    if (item === null) return;
    await choose(item as never);
  }

  /**
   * Начать новую строку: префикс, выбор и скрытие не переносятся из предыдущей.
   * Picker очереди здесь не снимается: он живёт между строками — от /queue до её
   * Enter/Esc или нового набора текста (type). Это активный выбор, не панель: без
   * такой стойкости стрелки не имели бы адресата после печати списка.
   */
  reset(): void {
    this.buffer = '';
    this.picker = null;
    this.dismissed = false;
    this.lastPrefix = null;
  }

  /** Набрать текст (строка пайпа или обычная строка TTY): список обновляется по префиксу. */
  type(text: string): void {
    this.buffer = text;
    // Одиночный «?» — жест зоны ввода (справка), а не новый набор: он не снимает открытый
    // выбор и саму справку и не трогает сохранённую копию черновика. Пустая строка — тоже
    // не набор: она ничего не меняет. Любой другой текст — новое намерение: выбор и
    // справка снимаются, фильтр продолжается, копия перечёркивается — человек сказал строку.
    if (text !== '' && text !== '?') {
      this.queue = null; // новый набор текста — новая строка: выбор очереди снят
      this.list = null; // как и стрелочный выбор списка: новый набор — новое намерение
      this.onChoose = null;
      this.helpOpen = false;
      this.pendingDraft = null; // новый набор перечёркивает сохранённую копию: человек сказал строку
    }
    this.dismissed = false; // любая правка буфера продолжает фильтр
    this.lastPrefix = null;
    this.refresh();
  }

  /** Предзаполнить ПУСТУЮ строку (composer_restore); набранный черновик не затирается. */
  prefill(text: string): boolean {
    if (this.buffer !== '') return false;
    this.type(text);
    return true;
  }

  /**
   * Текст был набран как черновик (не как ответ быстрого пути): его копия держится,
   * пока разрешение не снято. Явный ответ (1/3/y/n/пустой Enter) черновиком не был —
   * копии нет: при строчном наборе черновик и есть та строка, что стала ответом.
   * Одиночный «?» — тоже не черновик: это жест зоны, он не становится копией и не
   * подменяет уже сохранённую.
   */
  noteDraftCandidate(text: string): void {
    if (text !== '' && text !== '?' && !PERMISSION_ANSWER_WORDS.has(text.trim().toLowerCase())) {
      this.pendingDraft = text;
    }
  }

  /**
   * Разрешение снято (ответ, решение другого клиента, конец хода): сохранённый черновик
   * возвращается на строку. Занятый новой правкой буфер копия не затирает (тот же
   * приоритет, что у prefill). false — возвращать нечего или буфер занят.
   */
  returnPendingDraft(): boolean {
    const draft = this.pendingDraft;
    if (draft === null) return false;
    this.pendingDraft = null;
    if (this.buffer !== '') return false;
    this.type(draft);
    return true;
  }

  /** Человек сказал, что черновика нет: копия снимается вместе со строкой. */
  clearPendingDraft(): void {
    this.pendingDraft = null;
  }

  private refresh(): void {
    if (!this.filterActive()) {
      this.picker = null;
      this.lastPrefix = null;
      return;
    }
    const candidates = filterByPrefix(this.registry, this.buffer, this.context);
    if (candidates.length === 0) {
      this.picker = null; // фильтр открыт, совпадений нет — пустой результат, не закрытая подсказка
      this.lastPrefix = this.buffer;
      return;
    }
    if (this.lastPrefix === this.buffer && this.picker !== null && this.picker.count === candidates.length) {
      return; // тот же префикс и тот же набор совпадений: выбор остаётся
    }
    this.lastPrefix = this.buffer;
    this.picker = openCommandPicker(candidates, this.width()); // первый результат выбран сразу
  }

  /** Ширина вывода для формата списка: её даёт среда владельца строки. */
  private width(): number | undefined {
    const width = this.env.width();
    return width > 0 ? width : undefined;
  }

  /**
   * Строки подсказки для зоны ввода: выбор помечен «>» самим picker'ом. Открытая
   * «?»-справка занимает тот же slot вместо окна: тот же assist-слот, что в макете
   * (helpRows вместо списка), не overlay поверх истории. Открытый выбор при этом
   * остаётся живым — ↑/↓, ←/→ и Enter действуют по нему, а не по строке.
   * Пустой результат фильтра — одна строка без маркера. Ничего не открыто — [].
   * Печатает эти строки владелец: renderLines() ничего не выводит (CLI-TUI-5).
   */
  renderLines(): string[] {
    if (this.helpOpen) return this.helpRows();
    if (this.isPermissionOpen) return this.permission!.visibleLines();
    if (this.isQueueOpen) return this.queue!.visibleLines();
    if (this.isListOpen) return this.list!.visibleLines();
    if (!this.filterActive()) return [];
    if (this.picker === null) return [emptyFilterLine(this.buffer)];
    return this.picker.visibleLines();
  }

  /** Tab дописывает выбранную команду и НЕ выполняет её. */
  tab(): void {
    const spec = this.picker?.selected ?? null;
    if (spec === null) return;
    this.buffer = completionInput(this.buffer, spec);
    this.refresh(); // после пробела подсказка закрывается
  }

  /** Текущий текст редактора: raw-ввод забирает его после Tab. */
  get text(): string { return this.buffer; }

  /**
   * Esc скрывает любой открытый список (подсказку, очередь, выбор разрешения),
   * ничего не стирая и не выполняя. Для разрешения это видимый отказ от выбора:
   * запрос остаётся, ↑/↓ возвращают закрытый выбор, быстрые пути не отменены.
   */
  dismiss(): void {
    if (this.picker !== null) this.picker.close();
    this.picker = null;
    if (this.queue !== null) this.queue.close();
    this.queue = null;
    // Стрелочный выбор списка: Esc закрывает его без действия — старый пункт после
    // этого недоступен, и поздний Enter его не вернёт.
    if (this.list !== null) this.list.close();
    this.list = null;
    this.onChoose = null;
    if (this.permission !== null) {
      this.permission.close();
      this.permission = null;
    }
    this.helpOpen = false; // Esc закрывает и справку: это тот же жест «скрыть служебное»
    this.dismissed = true;
  }

  /**
   * ↑/↓ — выбор в открытом picker'е (окно следует за выбором). Если разрешение
   * живо, но его выбор был закрыт (Esc), явная стрелка возвращает открытый выбор:
   * быстрые пути — не единственный способ ответить.
   */
  move(delta: number): void {
    if (this.isPermissionOpen) { this.permission!.move(delta); this.permissionTouched = true; return; }
    if (this.hasPending && this.session?.restorePermissionSelection?.() === true) {
      this.permission = this.session.permissionSelection?.() ?? null;
      if (this.permission !== null) { this.permission.move(delta); this.permissionTouched = true; }
      return;
    }
    if (this.isQueueOpen) { this.queue!.move(delta); return; }
    if (this.isListOpen) { this.list!.move(delta); return; }
    this.picker?.move(delta);
  }

  /** ←/→ — страницы списка (тот же жест, что дадут следующие списки). */
  page(delta: number): void {
    if (this.isPermissionOpen) { this.permission!.page(delta); this.permissionTouched = true; return; }
    if (this.isQueueOpen) { this.queue!.page(delta); return; }
    if (this.isListOpen) { this.list!.page(delta); return; }
    this.picker?.page(delta);
  }

  /**
   * Enter по текущему буферу подтверждает выбор запроса, а не строку: пустой Enter
   * (тот же контракт, что до 3d) или Enter после ↑/↓ по выбору — при набранном
   * черновике. Черновик после касания выбора не ответ и не ход: он не уходит в
   * answerPermission и не очищается — тот же текст возвращается на строку ввода.
   */
  get confirmsSelectedLine(): boolean {
    return this.isPermissionOpen && (this.buffer === '' || this.permissionTouched);
  }

  /**
   * Одно правило для обеих форм: повторный «?» при открытой справке — жест закрытия
   * справки, и он проверяется раньше confirmsSelectedLine. Человек спрашивает о
   * состоянии, а не отвечает на запрос: запрос остаётся живым, выбор не трогается,
   * черновик не съеден — закрывается только справка.
   */
  get closesHelp(): boolean {
    return this.buffer === '?' && this.helpOpen;
  }

  /**
   * Готовая строка для выполнения: сначала жест закрытия справки (closesHelp), затем
   * открытый выбор разрешения — Enter подтверждает ровно выбранный пункт (ответ уходит
   * здесь же), строка не выполняется, а набранный черновик остаётся в буфере — для
   * него возвращают NO_LINE. Иначе: если список открыт — выбранная запись реестра
   * (Enter выполняет её, а не набранный префикс; закрытый picker не даёт пункта),
   * иначе — как набрано.
   */
  submitLine(): string {
    if (this.closesHelp) {
      // Повторный «?» при открытой справке: закрывает её и не становится строкой —
      // ни сообщения, ни команды, ни пустого Enter при висящем запросе (тот же NO_LINE,
      // что у Enter по выбору разрешения): строку израсходовал сам жест. В отличие от
      // подтверждения выбора, буфер снимается здесь: «?» — не черновик, его жест и потребляет.
      this.helpOpen = false;
      this.buffer = '';
      return NO_LINE;
    }
    if (this.confirmsSelectedLine) {
      // Подтверждается выбранный пункт. Выбор читается, но не закрывается отсюда —
      // закрывает и отвечает очередь (submitSelectedPermission): один владелец
      // действия, второй Enter после закрытого выбора второго ответа не даст.
      const choice = this.permission!.selected;
      if (choice !== null) {
        void this.session?.submitSelectedPermission();
        return NO_LINE;
      }
    }
    // Первый «?» — жест, а не набор текста: он не снимает открытый выбор (в отличие от
    // любого другого символа) и не становится строкой. В состоянии разрешения справка не
    // открывается: её роль выполняет сам диалог со своей подсказкой клавиш.
    if (this.buffer === '?' && !this.hasPending) {
      this.helpOpen = true;
      return '';
    }
    const spec = this.picker?.submit() ?? null;
    if (spec !== null) {
      return spec.acceptsArgument ? `${spec.name} ` : spec.name;
    }
    return this.buffer;
  }
}
