// TuiModalStack — фокус и модальный стек TUI (CLI-TUI-7, §2 разреза).
// Он маршрутизирует действие интерфейса (TuiAction из input.ts) к его получателю и
// возвращает намерение (TuiIntent) — что именно человек хочет сделать. Сам он не
// вызывает ни API, ни CommandRegistry, ни LiveSession: исполнение — за соседом
// (CLI-TUI-9), который соберёт из intents вызовы существующих путей.
//
// Порядок старшинства — по разрезу:
//   1. permission / поиск / фильтр / help / шторка — верхний модальный слой;
//   2. composer с открытым completion — редактор строки;
//   3. projects / recent / chats / feed — навигация;
//   4. глобальные Ctrl+K / Ctrl+F работают до локальных клавиш, кроме уже занятого
//      текстового модального ввода (поиска/фильтра: там набранный символ — его текст).
// Enter имеет ровно одного получателя: верхний слой стека, а без слоёв — фокус.
// Esc закрывает верхний слой и НЕ является Interrupt: Interrupt — только Ctrl+C
// (цепочка turnSeq живёт в interrupt-chain.ts, не здесь).
//
// Слой — то, что сказал вызывающий (openLayer/closeLayer/closeExternal): приход
// permission, открытие поиска, «?»-справка. Стек знает ТИП слоя и его старшинство, но
// не его содержимое: список пунктов и их строки — у владельца слоя. Слой держит своё
// поколение: внешнее закрытие (ответ другого клиента, конец хода) снимает слой и меткой
// поколения гасит поздний «закрыть старое» — новый слой того же типа он не тронет.

import { PERMISSION_ANSWER_WORDS } from '../terminal/permissions.ts';
import type { TuiAction } from './input.ts';

/** Логический регион ввода; не Rect и не координаты — куда идут не-модальные клавиши. */
export type FocusRegion = 'projects' | 'recent' | 'chats' | 'feed' | 'composer';

/** Порядок цикла Tab/Shift+Tab по разрезу. */
export const FOCUS_CYCLE: readonly FocusRegion[] = ['projects', 'recent', 'chats', 'feed', 'composer'];

/** Тип модального слоя. */
export type ModalKind = 'permission' | 'search' | 'filter' | 'help' | 'drawer';

/** Текстовые слои: набранный символ — их запрос/фильтр, а не строка composer. */
const TEXT_MODAL_KINDS: ReadonlySet<ModalKind> = new Set<ModalKind>(['search', 'filter']);

/**
 * Регионы-списки выбора строки: их последний активный фокус — цель ↑/↓ из composer.
 * Лента (feed) — не список: выбора строки не хранит, ↑/↓ из composer в неё не уходит.
 */
const LIST_REGIONS: ReadonlySet<FocusRegion> = new Set<FocusRegion>(['projects', 'recent', 'chats']);

/** Секции ←/→ (макет): те же списки плюс лента — из ленты ←/→ ведут к ближайшему списку. */
const SECTION_REGIONS: ReadonlySet<FocusRegion> = new Set<FocusRegion>(['projects', 'recent', 'chats', 'feed']);

/**
 * Быстрый ответ разрешения: набранное целиком совпадает со словом PermissionQueue
 * (PERMISSION_ANSWER_WORDS — единственный источник этих слов; здесь не свой список).
 */
function isPermissionAnswerKey(text: string): boolean {
  return PERMISSION_ANSWER_WORDS.has(text.toLowerCase());
}

/**
 * Намерение пользователя — результат маршрутизации. Исполнение (какой именно вызов
 * реестра/LiveSession за ним стоит) — дело CLI-TUI-9; здесь только что человек хотел.
 */
export type TuiIntent =
  | { type: 'searchOpen' }
  | { type: 'filterOpen' }
  /** Охват поиска (Ctrl+G): current ↔ global — глобальная клавиша, как Ctrl+C. */
  | { type: 'scopeToggle' }
  | { type: 'open'; region: FocusRegion }
  | { type: 'move'; delta: number }
  /** ↑/↓ из composer: двигать выбор последнего активного списка, фокус composer не меняется. */
  | { type: 'moveList'; region: FocusRegion; delta: number }
  | { type: 'page'; delta: number }
  | { type: 'edge'; edge: 'start' | 'end' }
  /** ←/→ при фокусе в списке: переход секций проекты ↔ чаты (макет). */
  | { type: 'sectionSwitch'; region: FocusRegion }
  /** Esc в композере: очистить черновик (макет: «Esc — … очистить ввод»). */
  | { type: 'clearDraft' }
  | { type: 'edit'; op: 'insert'; text: string }
  | { type: 'edit'; op: 'backspace' | 'delete' | 'home' | 'end' }
  | { type: 'edit'; op: 'cursor'; delta: number }
  | { type: 'complete'; delta: number }
  | { type: 'cycleFocus'; delta: number }
  | { type: 'submit' }
  /**
   * Быстрый ответ на разрешение (CLI-TUI-9): клавиша y/n/1/3 в permission-слое.
   * Строка уходит в существующий путь PermissionQueue.handleLine — её семантика
   * («1 или y — один раз, 3, n — отклонить») живёт там, а не переопределяется здесь.
   */
  | { type: 'permissionAnswer'; line: string }
  | { type: 'closeTop' }
  | { type: 'interrupt' }
  | { type: 'eof' }
  /** Сворачивание экрана (Ctrl+Z): терминальное действие, не клавиша слоя — получатель один (TuiScreen). */
  | { type: 'suspend' }
  | { type: 'click'; x: number; y: number }
  | { type: 'wheel'; delta: number; x: number; y: number };

type Layer = { kind: ModalKind; generation: number };

/** Ключ слоя: тип+поколение+позиция — устойчив к сдвигу стека после закрытий других слоёв. */
export type LayerKey = { kind: ModalKind; generation: number; index: number };

export class TuiModalStack {
  private focusRegion: FocusRegion = 'composer';
  /** Низ → верх: route смотрит с конца; верхний слой — единственный получатель. */
  private layers: Layer[] = [];
  /** Поколение на тип: внешнее закрытие помечает его — поздний вызов старого его не снимает. */
  private generations = new Map<ModalKind, number>();
  /** Последний активный список: ↑/↓ из composer уходят в него (по умолчанию — проекты). */
  private lastListRegion: FocusRegion = 'projects';

  get focus(): FocusRegion { return this.focusRegion; }

  /** Тип верхнего слоя или null. По нему решается «текстовый модальный ввод занят». */
  get top(): ModalKind | null {
    return this.layers.length === 0 ? null : this.layers[this.layers.length - 1]!.kind;
  }

  /** Открыть слой (пришёл permission, открылся поиск…). Ключ возврата — для точного закрытия. */
  openLayer(kind: ModalKind): LayerKey {
    const generation = (this.generations.get(kind) ?? 0) + 1;
    this.generations.set(kind, generation);
    this.layers.push({ kind, generation });
    return { kind, generation, index: this.layers.length - 1 };
  }

  /**
   * Закрыть свой слой по ключу openLayer. Чужой или уже закрытый ключ — ничего не
   * снимает: закрытие относится к своему слою, не к следующему того же типа.
   */
  closeLayer(key: LayerKey): void {
    const at = this.layers.findIndex((layer) => layer.kind === key.kind && layer.generation === key.generation);
    if (at < 0) return;
    this.layers.splice(at, 1);
  }

  /**
   * Внешнее закрытие слоя (ответ другого клиента, конец хода, снятие запроса): снимает
   * самый верхний слой этого типа и помечает его поколение закрытым — поздний «закрыть
   * старое» не тронет новый слой того же типа, открытый после этого события.
   */
  closeExternal(kind: ModalKind): void {
    for (let index = this.layers.length - 1; index >= 0; index -= 1) {
      const layer = this.layers[index]!;
      if (layer.kind !== kind) continue;
      this.generations.set(kind, layer.generation);
      this.layers.splice(index, 1);
      return;
    }
  }

  /** Сместить фокус (Tab/Shift+Tab вне редактора): цикл по FOCUS_CYCLE, край не оборачивается. */
  cycleFocus(delta: number): FocusRegion {
    const at = FOCUS_CYCLE.indexOf(this.focusRegion);
    const next = at + delta;
    if (next < 0 || next >= FOCUS_CYCLE.length) return this.focusRegion;
    this.focusRegion = FOCUS_CYCLE[next]!;
    if (LIST_REGIONS.has(this.focusRegion)) this.lastListRegion = this.focusRegion;
    return this.focusRegion;
  }

  /** Явный фокус (клик по списку, возврат фокуса после закрытия шторки). */
  setFocus(region: FocusRegion): void {
    this.focusRegion = region;
    if (LIST_REGIONS.has(region)) this.lastListRegion = region;
  }

  /** Сместить фокус и вернуть intent; на краю цикла движения нет — и intent'а нет. */
  private cycleIntent(delta: number): TuiIntent | null {
    const before = this.focusRegion;
    const after = this.cycleFocus(delta);
    if (after === before) return null;
    return { type: 'cycleFocus', delta };
  }

  /**
   * Маршрутизировать действие. null — получателя нет: действие закрытого или чужого
   * слоя не доходит до composer и не превращается в другое («событие закрытия
   * модального слоя не доходит в composer»).
   */
  route(action: TuiAction): TuiIntent | null {
    // Ctrl+C — везде: он не становится Esc и не теряется в слое (цепочку решает
    // InterruptChain). EOF — тоже всегда. Сворачивание — терминальное действие:
    // оно не принадлежит слою и не становится ни Esc, ни выходом.
    if (action.type === 'interrupt') return { type: 'interrupt' };
    if (action.type === 'eof') return { type: 'eof' };
    if (action.type === 'suspend') return { type: 'suspend' };
    // Охват — состояние поиска, а не текст слоя: клавиша работает везде (как Ctrl+C).
    if (action.type === 'scopeToggle') return { type: 'scopeToggle' };
    // Глобальные поиск/фильтр — до локальных клавиш, кроме занятого текстового ввода.
    // Исключение — Ctrl+K в открытом поиске: он ставит охват на текущий контекст и
    // перезапускает выдачу (постановка CS-6: последнее нажатие определяет scope).
    if (action.type === 'searchOpen' || action.type === 'filterOpen') {
      const top = this.top;
      if (top === 'search') return action.type === 'searchOpen' ? { type: 'searchOpen' } : null;
      if (top !== null && TEXT_MODAL_KINDS.has(top)) return null;
      return action.type === 'searchOpen' ? { type: 'searchOpen' } : { type: 'filterOpen' };
    }

    const top = this.layers[this.layers.length - 1];
    if (top !== undefined) {
      // Esc снимает верхний слой здесь: стек владеет своим стеком слоёв так же, как
      // фокусом; intent «closeTop» сообщает это наблюдателю для перерисовки.
      if (action.type === 'closeModal') {
        this.layers.pop();
        return { type: 'closeTop' };
      }
      return this.routeModal(top.kind, action);
    }

    if (this.focusRegion === 'composer') return this.routeComposer(action);
    return this.routeNavigation(action);
  }

  /** Клавиши верхнего слоя: Esc закрывает его (не Interrupt); Enter — ему одному. */
  private routeModal(kind: ModalKind, action: TuiAction): TuiIntent | null {
    const textual = TEXT_MODAL_KINDS.has(kind);
    switch (action.type) {
      case 'confirm':
        return { type: 'submit' };
      case 'move':
        return { type: 'move', delta: action.delta };
      case 'page':
        return { type: 'page', delta: action.delta };
      case 'edge':
        return { type: 'edge', edge: action.edge };
      case 'cursor':
        // ←/→ в списке — тот же жест страницы (контракт клавиш разреза); в текстовом
        // слое — движение курсора по набранному запросу.
        return textual ? { type: 'edit', op: 'cursor', delta: action.delta } : { type: 'page', delta: action.delta };
      case 'text':
      case 'paste':
        // В текстовых слоях набранное — часть запроса/фильтра; в help и шторке
        // свободных клавиш нет: текст их не меняет (и не уходит в composer).
        if (textual) return { type: 'edit', op: 'insert', text: action.text };
        // В permission-слое одиночная клавиша быстрого ответа (y/n/1/3) — ответ
        // верхнему слою, а не текст: та же строка, что читает PermissionQueue.
        if (kind === 'permission' && isPermissionAnswerKey(action.text)) {
          return { type: 'permissionAnswer', line: action.text };
        }
        return null;
      case 'clearLine':
        return textual ? { type: 'edit', op: 'backspace' } : null;
      case 'deleteChar':
        return textual ? { type: 'edit', op: 'delete' } : null;
      case 'wheel':
        return { type: 'wheel', delta: action.delta, x: action.x, y: action.y };
      case 'click':
        return { type: 'click', x: action.x, y: action.y };
      default:
        // Tab в модальном вводе — его локальная клавиша (дописать/выбрать), а не смена
        // фокуса; здесь её нет → без получателя.
        return null;
    }
  }

  /** Composer без открытых слоёв: текст, курсор, completion по Tab, Enter — отправка. */
  private routeComposer(action: TuiAction): TuiIntent | null {
    switch (action.type) {
      case 'text':
      case 'paste':
        return { type: 'edit', op: 'insert', text: action.text };
      case 'clearLine':
        return { type: 'edit', op: 'backspace' };
      case 'deleteChar':
        return { type: 'edit', op: 'delete' };
      case 'cursor':
        return { type: 'edit', op: 'cursor', delta: action.delta };
      case 'edge':
        // Home/End — края строки: та же форма op, что у клавиш редактирования.
        return { type: 'edit', op: action.edge === 'start' ? 'home' : 'end' };
      case 'cycleFocus':
        // Tab в редакторе — completion (дописать выбранное или закрыть подсказку —
        // решает владелец строки по своему completion-состоянию); Shift+Tab — назад
        // к спискам. Фокус — состояние этого стека, поэтому он его и меняет.
        if (action.delta > 0) return { type: 'complete', delta: 1 };
        return this.cycleIntent(action.delta);
      case 'confirm':
        return { type: 'submit' };
      case 'closeModal':
        // Esc в композере — очистить черновик (макет: «Esc — … очистить ввод»); при
        // пустой строке очистка безвредна. Interrupt это не становится ни при каком фокусе.
        return { type: 'clearDraft' };
      case 'move':
        // ↑/↓ из composer — сразу выбор в активном списке (макет), но фокус остаётся
        // в composer (доработка CLI-TUI-12): строка ввода продолжает принимать текст,
        // а Enter остаётся отправкой, а не «открыть» списка.
        return { type: 'moveList', region: this.lastListRegion, delta: action.delta };
      case 'page':
        // PgUp/PgDn в composer без completion — смена фокуса (тот же переход, что Shift+Tab).
        return this.cycleIntent(-1);
      case 'wheel':
        return { type: 'wheel', delta: action.delta, x: action.x, y: action.y };
      case 'click':
        return { type: 'click', x: action.x, y: action.y };
      default:
        return null;
    }
  }

  /** Фокус в списке: клавиши навигации; Enter — «открыть/выбрать» этого региона. */
  private routeNavigation(action: TuiAction): TuiIntent | null {
    switch (action.type) {
      case 'move':
        return { type: 'move', delta: action.delta };
      case 'page':
        return { type: 'page', delta: action.delta }; // PgUp/PgDn — страницы списка
      case 'cursor': {
        // ←/→ при фокусе в списке — переход секций проекты ↔ чаты (макет); страницы
        // остаются PgUp/PgDn и колесом. В composer ←/→ — курсор строки (routeComposer).
        const to = this.switchSection(action.delta);
        if (to === null) return null; // край: из проектов ← и из чатов → — без оборота
        this.setFocus(to);
        return { type: 'sectionSwitch', region: to };
      }
      case 'edge':
        return { type: 'edge', edge: action.edge };
      case 'confirm':
        return { type: 'open', region: this.focusRegion };
      case 'cycleFocus':
        return this.cycleIntent(action.delta);
      case 'closeModal':
        return null; // Esc при пустом стеке и фокусе в списке — без действия
      case 'wheel':
        return { type: 'wheel', delta: action.delta, x: action.x, y: action.y };
      case 'click':
        return { type: 'click', x: action.x, y: action.y };
      default:
        return null; // текст в списке не печатается: там нет текстового поля
    }
  }

  /**
   * Секция-цель для ←/→ по SECTION_REGIONS: из недавних и ленты — к ближайшему
   * списку. Из проектов ← и из чатов → — край, без оборота (та же логика, что у цикла Tab).
   */
  private switchSection(delta: number): FocusRegion | null {
    const from = this.focusRegion;
    if (delta > 0) return SECTION_REGIONS.has(from) && from !== 'chats' ? 'chats' : null;
    return SECTION_REGIONS.has(from) && from !== 'projects' ? 'projects' : null;
  }
}
