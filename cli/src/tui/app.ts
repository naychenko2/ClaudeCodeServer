// TuiApp — владелец «Минимального» экрана (CLI-TUI-9).
// Он единственный соединяет клавиши и мышь с существующими путями: TuiInput →
// TuiModalStack → TuiIntent → ОДИН dispatch в CommandRegistry / ОДИН вызов
// LiveSession. Ни клавиатура, ни мышь не вызывают REST или Hub напрямую: путь к
// серверу только через реестр команд и контроллер.
//
// Что он хранит: TuiUiState (focus/modal/query/drawer/scroll/page/selectedId/draft)
// и окна списков (ListNavigator по stable id). Чего он НЕ хранит: ленты и серверного
// статуса — лента и всё о ходе читаются из SessionSnapshot на каждый кадр; порядок и
// данные каталога — из CatalogStore (его epoch-гейр решает, какой ответ принят).
//
// Конкурентность: два intent'а одного действия не дают двух вызовов (pending-флаг на
// dispatch открытия); поздний снимник с older revision не перетирает свежий кадр
// экрана; каталог перечитывается на его revision. Черновик человека не затирается
// ничем, кроме явного редактирования: permission/help/queue его не трогают,
// composer_restore заполняет только пустой composer.

import type { Readable } from 'node:stream';

import { ApiError, InvalidResponseError } from '../api/client.ts';
import type { ChatSearchItemDto, ChatSearchParams, ChatSearchResponseDto } from '../api/types.ts';
import { PERSONAL_SCOPE_KEY, RECENT_LIMIT, type CatalogChat, type SearchOutcome, type Unsubscribe } from '../catalog/store.ts';
import type { RecentOpenRecord } from '../config.ts';
import {
  completionInput,
  filterByPrefix,
  formatHelpLines,
  helpLines,
  isCommandAvailable,
  reportCommandError,
  type CommandContext,
  type CommandRegistry,
  type HelpState,
} from '../terminal/commands.ts';
import { InterruptChain } from '../terminal/interrupt-chain.ts';
import type { LiveSession } from '../session/controller.ts';
import type { SessionSnapshot, SnapshotListener } from '../session/snapshot.ts';
import type { Frame } from './frame.ts';
import { TuiModalStack, type FocusRegion, type LayerKey, type ModalKind, type TuiIntent } from './focus.ts';
import { mapTuiEvent, type TuiEvent } from './input.ts';
import { hitTestRegion, layoutRegions, type Rect } from './layout.ts';
import { ListNavigator } from './list-navigator.ts';
import { TuiScreen } from './screen.ts';
import {
  feedDisplayLines,
  projectGlyph,
  relTimeText,
  renderApp,
  searchPageSize,
  sidebarBudgets,
  type ChatRow,
  type HitEntry,
  type ProjectRow,
  type RecentRow,
  type SearchRow,
  type SearchSegment,
  type SearchSnapshot,
  type SectionId,
  type TuiUiState,
  type UiAction,
} from './view.ts';

/** Сколько строк выдачи просит TUI за страницу (серверный дефолт limit). */
const SEARCH_LIMIT = 20;
/** Debounce удалённого запроса: локальный fallback виден сразу, сеть — после паузы. */
const SEARCH_DEBOUNCE_MS = 250;

/** Загрузка каталога выбранного scope (совпадает с CatalogLive.setProject). */
export type CatalogLoader = {
  setProject(projectId: string | null): Promise<void>;
};

/**
 * Экран читает живой вид: шов LiveSession (отправка, прерывание, разрешения) плюс
 * снимник и подписка на него — то, что публично отдаёт ChatSessionController.
 */
export type LiveScreen = LiveSession & {
  snapshot(): SessionSnapshot;
  subscribe(listener: SnapshotListener): () => void;
};

/** Read-only срез каталога, который читает экран (именно его getters, не мутации). */
export type CatalogSource = {
  scopeKeys(): string[];
  project(id: string): { id: string; name: string } | undefined;
  projectChatCount(projectId: string): number;
  chatsOf(scopeKey: string): string[];
  chat(id: string): Readonly<CatalogChat> | undefined;
  recentView(records: readonly RecentOpenRecord[], serverUrl: string, userId: string): RecentOpenRecord[];
  filterScope(scopeKey: string, filter: string): string[];
  searchChats(query: string): SearchOutcome;
  subscribe(listener: () => void): Unsubscribe;
};

/** Срез «Недавних» текущего профиля (тот же, что даёт RecentStore). */
export type RecentSource = {
  forProfile(): RecentOpenRecord[];
  record(chatId: string, projectId: string | null, openedAt: string): void;
};

export type TuiAppOptions = {
  screen: TuiScreen;
  /** Ввод создаётся вызывающим: его onEvent — этот app (единственный читатель stdin). */
  input: { push: (chunk: Buffer | string) => void; attach: (stream: Readable) => void; close: () => void };
  catalog: CatalogSource;
  recent: RecentSource;
  live: LiveScreen;
  registry: CommandRegistry;
  /** Тот же CommandContext, что читает REPL: одного реестра и одного контекста. */
  commandContext: CommandContext;
  loader: CatalogLoader;
  profile: { serverUrl: string; userId: string };
  /** Часы для относительных времён строк (в тестах — фиксированные). */
  clock?: () => Date;
  /** Пауза перед удалённым запросом поиска; по умолчанию 250 мс (в тестах — короче). */
  searchDebounceMs?: number;
  /**
   * Стартовое замечание, которое экран должен показать в ленте (доработка CLI-TUI-10):
   * вызывающий сообщает его до app.start() — до первого кадра. Отказ поднятия
   * каталога — не падение экрана, а его первая строка с маркером «!».
   */
  startupNotice?: string;
  /**
   * Одна точка «экрана больше нет» — для владельца процесса (index.ts): по ней
   * закрываются hub'ы и общий cleanup. Вызывается ровно один раз, что бы ни вызвало
   * stop (/quit, EOF, Ctrl+C-цепочка, сигнал).
   */
  onExit?: () => void;
};

const PERSONAL_ID = PERSONAL_SCOPE_KEY;

/** Разбор строки composer: «/имя аргументы» или обычный текст. */
function splitDraft(text: string): { name: string; args: string[] } | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith('/')) return null;
  const parts = trimmed.split(/\s+/);
  return { name: parts[0]!, args: parts.slice(1) };
}

/** Диапазон совпадения запроса в названии (регистронезависимо); null — не совпало. */
function matchRange(name: string, query: string): { start: number; end: number } | null {
  const needle = query.trim().toLowerCase();
  if (needle.length === 0) return null;
  const at = name.toLowerCase().indexOf(needle);
  return at < 0 ? null : { start: at, end: at + needle.length };
}

/**
 * Части серверного snippet в сегменты кадра: разметки нет по построению — только
 * текст и флаг совпадения. Переводы строк/табы нормализуются в пробел (кадр строковый).
 */
function snippetSegments(parts: readonly { text: string; match: boolean }[]): SearchSegment[] {
  // Пробелы частей сохраняются: части непрерывны, и граница совпадения может быть
  // ровно на пробеле. Нормализуется только вид пробельных символов.
  const merged: SearchSegment[] = [];
  for (const part of parts) {
    const text = String(part.text ?? '').replace(/\s+/g, ' ');
    if (text.length === 0) continue;
    const previous = merged[merged.length - 1];
    if (previous !== undefined && previous.match === (part.match === true)) {
      // Соседние части одного флага — один отрезок: лишних смен стиля в кадре нет.
      previous.text += text;
    } else {
      merged.push({ text, match: part.match === true });
    }
  }
  if (merged.length === 0) return merged;
  merged[0]!.text = merged[0]!.text.replace(/^ +/, '');
  merged[merged.length - 1]!.text = merged[merged.length - 1]!.text.replace(/ +$/, '');
  return merged.filter((segment) => segment.text.length > 0);
}

/** Текст футера при отказе сети/сервера: выдача остаётся title-fallback, БЕЗ потери. */
function searchFailureText(err: unknown): string {
  if (err instanceof ApiError) {
    // Сервер ответил, но не той формы — это не «нет связи»: status 0 у обоих отказов.
    if (err instanceof InvalidResponseError) return 'Некорректный ответ поиска — показаны совпадения по названиям.';
    if (err.status === 429) return 'Слишком часто — показаны совпадения по названиям.';
    if (err.status === 503) return 'Поиск временно недоступен — показаны совпадения по названиям.';
    if (err.status === 0) return 'Нет связи — показаны совпадения по названиям.';
    return err.message;
  }
  return err instanceof Error ? err.message : 'Поиск недоступен — показаны совпадения по названиям.';
}

/** Последняя по построению запись, накрывающая точку: строка конкретнее области. */
function lastHit(hitmap: readonly HitEntry[], x: number, y: number): HitEntry | undefined {
  let found: HitEntry | undefined;
  for (const entry of hitmap) {
    if (x >= entry.rect.x && x < entry.rect.x + entry.rect.width && y >= entry.rect.y && y < entry.rect.y + entry.rect.height) {
      found = entry;
    }
  }
  return found;
}

export class TuiApp {
  private readonly screen: TuiScreen;
  private readonly input: TuiAppOptions['input'];
  private readonly catalog: CatalogSource;
  private readonly recent: RecentSource;
  private readonly live: LiveScreen;
  private readonly registry: CommandRegistry;
  private readonly commandContext: CommandContext;
  private readonly loader: CatalogLoader;
  private readonly profile: { serverUrl: string; userId: string };
  private readonly clock: () => Date;
  /** Стартовое замечание ленты (см. TuiAppOptions.startupNotice); меняется только до первого кадра. */
  private startupNotice: string | null;
  private readonly onExit: (() => void) | undefined;

  private readonly stack = new TuiModalStack();
  private readonly interruptChain = new InterruptChain();

  // Окна списков — по stable id (ListNavigator), не по индексу живого массива.
  private readonly navProjects: ListNavigator;
  private readonly navRecent: ListNavigator;
  private readonly navChats: ListNavigator;
  /** Выбор в выдаче поиска — по stable id чата, а не по индексу живой страницы. */
  private readonly navSearch: ListNavigator;
  private readonly searchDebounceMs: number;

  // Интерфейсное состояние — ровно TuiUiState: ни ленты, ни серверного статуса.
  private drawer = false;
  private filterText = '';
  private searchQuery = '';
  private scroll = 0;
  private draft = '';
  private draftCursor = 0;

  // Поиск (CS-6): охват, текущая выдача и её удалённый запрос. Локальный title-fallback
  // показывается сразу; удалённый ответ заменяет его, только если его epoch ещё свежий.
  private searchScope: 'current' | 'global' = 'current';
  private searchRows: SearchRow[] = [];
  private searchEpoch = 0;
  private searchAbort: AbortController | null = null;
  private searchTimer: ReturnType<typeof setTimeout> | null = null;
  private searchCursor: string | null = null;
  private searchComplete = true;
  private searchIndexState: string | null = null;
  private searchContentSearched = false;
  private searchLoading = false;
  private searchNotice: string | null = null;
  private searchUsedFallback = false;
  private searchScopesLoaded = 0;
  private searchScopesTotal = 0;
  private helpShown: string[] | null = null;
  private layerKeys = new Map<string, LayerKey>();

  private regions: Rect[] = [];
  private hitmap: HitEntry[] = [];
  private snapshotNow: SessionSnapshot;
  private stopped = false;
  /** Открытие в полёте: второй intent открытия не начинает второй запрос. */
  private openInFlight = false;

  private unsubscribers: Array<() => void> = [];

  constructor(options: TuiAppOptions) {
    this.screen = options.screen;
    this.input = options.input;
    this.catalog = options.catalog;
    this.recent = options.recent;
    this.live = options.live;
    this.registry = options.registry;
    this.commandContext = options.commandContext;
    this.loader = options.loader;
    this.profile = options.profile;
    this.clock = options.clock ?? (() => new Date());
    this.startupNotice = options.startupNotice ?? null;
    this.onExit = options.onExit;

    this.navProjects = new ListNavigator(() => this.projectRows().map((row) => row.id));
    this.navRecent = new ListNavigator(() => this.recentRows().map((row) => row.chatId));
    this.navChats = new ListNavigator(() => this.chatRows().map((row) => row.id));
    this.navSearch = new ListNavigator(() => this.searchRows.map((row) => row.chatId));
    this.searchDebounceMs = options.searchDebounceMs ?? SEARCH_DEBOUNCE_MS;

    this.snapshotNow = this.live.snapshot();
  }

  /** Подключиться к данным и включить экран. Порядок один: режимы → подписки → кадр. */
  start(): void {
    if (this.stopped) return;
    this.screen.enter();
    // Композер — зона ввода для существующих швов: /restore и возврат текста после
    // «Стоп» идут через renderer.inputZone.prefill (тот же путь, что у REPL).
    // prefill принимает только пустой composer: черновик человека сильнее сохранения.
    this.commandContext.renderer.inputZone = {
      hide: () => {},
      show: () => {},
      prefill: (text: string): boolean => {
        if (this.draft.length > 0) return false;
        this.draft = text;
        this.draftCursor = text.length;
        this.scheduleFrame();
        return true;
      },
      openPermission: (): void => {
        if (this.stack.top !== 'permission') this.stack.openLayer('permission');
        this.scheduleFrame();
      },
      returnPendingDraft: () => {},
    };
    // Снимник области — один на весь экран: он читает текущее состояние на каждый
    // кадр; подключается ДО первого resize, чтобы первый кадр не был пустым.
    this.screen.setPainter('app', () => this.renderFrame());
    this.unsubscribers.push(this.catalog.subscribe(() => this.onCatalogChange()));
    this.unsubscribers.push(this.live.subscribe((snapshot) => this.onSnapshot(snapshot)));
    this.resize();
  }

  /**
   * Сообщить стартовое замечание (путь с защитой на месте вызова, index.ts):
   * вызывающий зовёт это до app.start() — до первого кадра. Дальше оно живёт в ленте
   * как её первая строка, той же природой, что error-строка ленты.
   */
  setStartupNotice(text: string): void {
    if (this.stopped) return;
    this.startupNotice = text;
  }

  /** Смена размера: новый массив Rect, новые окна списков, полный кадр. */
  resize(): void {
    this.screen.resize();
    const size = this.screen.size;
    this.regions = layoutRegions(size);
    this.applyWindowSizes();
    this.scheduleFrame();
  }

  /**
   * Возврат из сворачивания (SIGCONT): тот же полный путь, что resize — reacquire
   * делает screen, здесь пересчитывается геометрия и полный кадр из актуальных
   * снимников. Интерфейсное состояние (focus/selectedId/draft/filter) не трогается.
   */
  resync(): void {
    if (this.stopped) return;
    this.resize();
  }

  /** Остановить экран и подписки. Идемпотентно; живой ход не прерывает (как /quit). */
  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    // Запрос поиска в полёте и его debounce не переживают экран: ответ никуда не рисуется.
    this.cancelSearchRequest();
    for (const off of this.unsubscribers.splice(0)) {
      try {
        off();
      } catch {
        // отписка не должна менять код выхода
      }
    }
    if (this.commandContext.renderer.inputZone !== null) {
      this.commandContext.renderer.inputZone = null;
    }
    this.input.close();
    this.screen.exit();
    // Одна точка «экрана нет» для владельца процесса: stop идемпотентен, и она
    // случается ровно один раз, что бы ни вызвало выход.
    if (this.onExit !== undefined) {
      try {
        this.onExit();
      } catch {
        // наблюдатель выхода не должен менять исход экрана
      }
    }
  }

  /** Единица ввода: любой TuiEvent проходит через модальный стек. */
  onEvent(event: TuiEvent): void {
    if (this.stopped) return;
    // Верхний слой ДО маршрутизации: «closeTop» уже снял его в стеке, а снять то,
    // что слой держал (окно поиска, справку, шторку), можно только по его типу.
    const topBefore = this.stack.top;
    const action = mapTuiEvent(event);
    const intent = this.stack.route(action);
    if (intent === null) return;
    void this.handleIntent(intent, topBefore);
  }

  /**
   * Явный refresh текущего контекста (путь SIGCONT-resync для вызывающего): scope
   * выбранного контекста перечитывается, каталог сам поднимет свою revision — экран
   * обновится по подписке. Интерфейсное состояние не трогается.
   */
  resyncData(): void {
    if (this.stopped) return;
    void this.loader.setProject(this.commandContext.ctx.current.projectId).catch(() => {
      // Отказ загрузки — тот же stale-путь каталога, не падение экрана.
    });
  }

  // ── данные для рендера: читаются из сторов на каждый кадр ─────────────────

  private projectRows(): ProjectRow[] {
    const rows: ProjectRow[] = [];
    for (const scopeKey of this.catalog.scopeKeys()) {
      if (scopeKey === PERSONAL_ID) {
        rows.push({ id: PERSONAL_ID, name: 'Личное', glyph: 'Л', count: this.catalog.projectChatCount('') });
        continue;
      }
      const projectId = scopeKey.slice('project:'.length);
      const project = this.catalog.project(projectId);
      if (!project) continue;
      rows.push({
        id: project.id,
        name: project.name,
        glyph: projectGlyph(project.name),
        count: this.catalog.projectChatCount(projectId),
      });
    }
    // «Личное» — первой строкой (тот же порядок, что в макете и в каталоге).
    rows.sort((a, b) => (a.id === PERSONAL_ID ? -1 : b.id === PERSONAL_ID ? 1 : a.name < b.name ? -1 : 1));
    // Фильтр Ctrl+F сужает и проекты (макет): тот же текст, что сужает чаты текущего scope.
    const query = this.filterText.trim().toLowerCase();
    if (query.length > 0) return rows.filter((row) => row.name.toLowerCase().includes(query));
    return rows;
  }

  private recentRows(): RecentRow[] {
    const records = this.catalog.recentView(this.recent.forProfile(), this.profile.serverUrl, this.profile.userId);
    const rows: RecentRow[] = [];
    // Фильтр Ctrl+F сужает и «Недавние» (доработка CLI-TUI-12): тот же текст, что
    // сужает проекты и чаты, — по имени чата и имени проекта строки.
    const query = this.filterText.trim().toLowerCase();
    for (const record of records.slice(0, RECENT_LIMIT)) {
      const chat = this.catalog.chat(record.chatId);
      if (!chat) continue;
      const projectName = record.projectId
        ? this.catalog.project(record.projectId)?.name ?? record.projectId
        : 'Личное';
      const row: RecentRow = {
        chatId: record.chatId,
        projectId: record.projectId,
        chatName: chat.name ?? 'Без названия',
        projectName,
      };
      if (query.length > 0
        && !row.chatName.toLowerCase().includes(query)
        && !row.projectName.toLowerCase().includes(query)) continue;
      rows.push(row);
    }
    return rows;
  }

  private currentScopeKey(): string {
    const context = this.commandContext.ctx.current;
    return context.projectId === null ? PERSONAL_ID : `project:${context.projectId}`;
  }

  private chatRows(): ChatRow[] {
    const scopeKey = this.currentScopeKey();
    const ids = this.filterText.length > 0 ? this.catalog.filterScope(scopeKey, this.filterText) : this.catalog.chatsOf(scopeKey);
    const now = this.clock();
    const rows: ChatRow[] = [];
    for (const id of ids) {
      const chat = this.catalog.chat(id);
      if (!chat) continue;
      rows.push({ id, name: chat.name ?? 'Без названия', timeText: relTimeText(chat.updatedAt, now) });
    }
    return rows;
  }

  private uiState(): TuiUiState {
    return {
      focus: this.stack.focus,
      modal: this.stack.top,
      drawer: this.drawer,
      filter: this.filterText,
      search: this.searchQuery,
      searchScope: this.searchScope,
      scroll: this.scroll,
      selectedId: {
        projects: this.navProjects.selectedId(),
        recent: this.navRecent.selectedId(),
        chats: this.navChats.selectedId(),
      },
      draft: this.draft,
      draftCursor: this.draftCursor,
    };
  }

  private scheduleFrame(): void {
    if (this.stopped) return;
    this.screen.schedule();
  }

  /** Кадр экрана: чистый рендер по текущим снимникам; hitmap — побочный продукт кадра. */
  private renderFrame(): Frame {
    const rendered = renderApp({
      size: this.screen.size,
      regions: this.regions,
      ui: this.uiState(),
      context: {
        projectName: this.commandContext.ctx.current.projectName,
        chatName: this.commandContext.ctx.current.chat?.name ?? null,
      },
      projects: this.projectRows(),
      recent: this.recentRows(),
      chats: this.chatRows(),
      search: this.searchSnapshot(),
      help: this.helpShown,
      session: this.snapshotNow,
      busy: this.live.isBusy(),
      notice: this.startupNotice,
    });
    this.hitmap = rendered.hitmap;
    return rendered.frame;
  }

  private applyWindowSizes(): void {
    const drawer = this.regions.find((region) => region.id === 'drawer');
    const sidebar = this.regions.find((region) => region.id === 'sidebar');
    const area = drawer ?? sidebar;
    if (!area) return;
    const budgets = sidebarBudgets(area.height);
    this.navProjects.setWindowSize(budgets.projects);
    this.navRecent.setWindowSize(budgets.recent);
    this.navChats.setWindowSize(budgets.chats);
    this.applySearchWindowSize();
  }

  /**
   * Окно выдачи — в строках кадра, а не в чатах (R-CS-6): оверлей отдаёт три строки
   * шапки/подсказки и строку футера, а каждая строка выдачи занимает имя, фрагмент
   * сообщения и заголовок группы. Страница ListNavigator — n чатов; n подбирается так,
   * чтобы нарисовалась вся страница, иначе выбор уходил за нижний край, а Enter
   * открывал чат, которого на экране нет.
   */
  private applySearchWindowSize(): void {
    const main = this.regions.find((region) => region.id === 'main');
    if (main === undefined) return;
    this.navSearch.setWindowSize(searchPageSize(this.searchRows, Math.max(0, main.height - 4)));
  }

  // ── intent'ы: ровно один вызов существующего пути на действие ──────────────

  private async handleIntent(intent: TuiIntent, topBefore: ModalKind | null): Promise<void> {
    if (this.stopped) return;
    switch (intent.type) {
      case 'cycleFocus':
        this.scheduleFrame();
        return;
      case 'open':
        await this.openSelected(intent.region);
        return;
      case 'move':
        this.navigate('move', intent.delta);
        return;
      case 'moveList':
        // ↑/↓ из composer: двигается выбор списка из intent'а — фокус строки ввода не менялся.
        this.navigate('move', intent.delta, intent.region);
        return;
      case 'page':
        this.navigate('page', intent.delta);
        return;
      case 'edge':
        this.navigate('edge', intent.edge);
        return;
      case 'sectionSwitch':
        // Фокус секций стек уже сменил (setFocus в route): кадр — единственное, что осталось.
        this.scheduleFrame();
        return;
      case 'clearDraft':
        this.clearDraft();
        return;
      case 'submit':
        await this.submit();
        return;
      case 'permissionAnswer':
        await this.answerPermission(intent.line);
        return;
      case 'closeTop':
        this.afterLayerClosed(topBefore);
        return;
      case 'searchOpen':
        this.openSearch();
        return;
      case 'scopeToggle':
        this.toggleSearchScope();
        return;
      case 'filterOpen':
        this.openFilter();
        return;
      case 'interrupt':
        await this.handleInterrupt();
        return;
      case 'eof':
        await this.live.denyPendingOnEof();
        this.stop();
        return;
      case 'suspend':
        // Сворачивание и остановка (Ctrl+Z): путь один у TuiScreen — вернуть терминал
        // и поднять SIGTSTP с default-действием. Экран при этом не закрыт: SIGCONT
        // восстановит его полным кадром (screen.resume).
        this.screen.suspendAndStop();
        return;
      case 'edit':
        // «?» на пустой строке композера без слоёв — справка (макет); в непустом тексте — символ.
        if (this.isHelpQuery(intent)) {
          this.showHelp();
          return;
        }
        this.editText(intent);
        return;
      case 'complete':
        this.completeDraft();
        return;
      case 'click':
        await this.handleClick(intent.x, intent.y);
        return;
      case 'wheel':
        await this.handleWheel(intent.delta, intent.x, intent.y);
        return;
    }
  }

  /** Навигация фокусного региона или верхнего слоя; region — явная цель (moveList из composer). */
  private navigate(op: 'move' | 'page', delta: number, region?: FocusRegion): void;
  private navigate(op: 'edge', edge: 'start' | 'end', region?: FocusRegion): void;
  private navigate(op: 'move' | 'page' | 'edge', arg: number | 'start' | 'end', region?: FocusRegion): void {
    const top = this.stack.top;
    if (top === 'permission') {
      const picker = this.live.permissionSelection?.();
      if (picker !== null && picker !== undefined) {
        if (op === 'move') picker.move(arg as number);
        else if (op === 'page') picker.page(arg as number);
      }
      this.scheduleFrame();
      return;
    }
    if (top === 'search') {
      // Выдача листается тем же ListNavigator, что и живые списки: выбор — по id чата,
      // окно — страница, PgUp/PgDn и ↑/↓ сохраняют композер и его текст.
      if (op === 'edge') this.navSearch.edge(arg as 'start' | 'end');
      else if (op === 'move') this.navSearch.move(arg as number);
      else {
        this.navSearch.page(arg as number);
        if ((arg as number) > 0) this.maybeLoadMoreSearch();
      }
      this.scheduleFrame();
      return;
    }
    const navigator = this.navigatorFor(region ?? this.stack.focus);
    if (navigator === null) {
      this.scheduleFrame();
      return;
    }
    if (op === 'move') navigator.move(arg as number);
    else if (op === 'page') navigator.page(arg as number);
    else navigator.edge(arg as 'start' | 'end');
    this.scheduleFrame();
  }

  private navigatorFor(region: FocusRegion): ListNavigator | null {
    if (region === 'projects') return this.navProjects;
    if (region === 'recent') return this.navRecent;
    if (region === 'chats') return this.navChats;
    return null; // feed и composer — не списки
  }

  private async openSelected(region: FocusRegion): Promise<void> {
    if (this.openInFlight) return; // два intent'а — не два запроса
    if (region === 'projects') {
      const id = this.navProjects.selectedId();
      if (id === null) return;
      await this.dispatchCommand('/use', [id === PERSONAL_ID ? 'personal' : id]);
      return;
    }
    if (region === 'chats') {
      const id = this.navChats.selectedId();
      if (id === null) return;
      await this.dispatchCommand('/open', [id]);
      return;
    }
    if (region === 'recent') {
      const id = this.navRecent.selectedId();
      if (id === null) return;
      // Открытие «Недавнего» — существующий /open по id: history-ручка и join идут
      // по projectId самого чата (commands.ts: readHistoryOf/openThroughLive).
      await this.dispatchCommand('/open', [id]);
      return;
    }
    // feed: Enter в ленте не открывает и не отправляет ничего — действия нет.
  }

  /** Единственный путь к команде: тот же реестр, что читает REPL. */
  private async dispatchCommand(name: string, args: string[]): Promise<void> {
    const spec = this.registry.find((item) => item.name === name);
    if (spec === undefined) {
      this.commandContext.renderer.error(`Неизвестная команда: ${name} — /help перечисляет доступное.`);
      this.scheduleFrame();
      return;
    }
    if (!isCommandAvailable(spec, this.commandContext)) {
      this.commandContext.renderer.error(`Команда ${name} сейчас недоступна.`);
      this.scheduleFrame();
      return;
    }
    if (name === '/use' || name === '/open') this.openInFlight = true;
    try {
      await spec.run(this.commandContext, args);
      if (name === '/use') {
        const projectId = this.commandContext.ctx.current.projectId;
        await this.loader.setProject(projectId);
      }
      if (name === '/open') {
        const opened = this.commandContext.ctx.current.chat;
        if (opened !== null && opened !== undefined) {
          // Scope открытого чата грузится по его собственному projectId — тот же
          // порядок, по которому /open читает его history-ручку.
          await this.loader.setProject(opened.projectId ?? null);
          this.navChats.select(opened.id);
          void this.recordRecent(opened.id);
        }
      }
    } catch (err) {
      // Отказ команды — существующий путь reportCommandError, без unhandled rejection.
      reportCommandError(this.commandContext.renderer, err);
    } finally {
      this.openInFlight = false;
      this.scheduleFrame();
    }
  }

  private async recordRecent(chatId: string): Promise<void> {
    const chat = this.catalog.chat(chatId);
    try {
      this.recent.record(chatId, chat?.projectId ?? null, new Date().toISOString());
    } catch {
      // «Недавние» не должны ронять экран: отказ записи — отсутствие строки, не падение.
    }
  }

  private async submit(): Promise<void> {
    const top = this.stack.top;
    if (top === 'permission') {
      await this.answerPermission(''); // пустой Enter — существующий безопасный путь
      return;
    }
    if (top === 'search') {
      const chatId = this.navSearch.selectedId();
      if (chatId !== null) await this.dispatchCommand('/open', [chatId]);
      return;
    }
    if (top === 'help') {
      this.closeHelp();
      return;
    }
    if (top === 'filter') {
      this.stack.closeExternal('filter');
      this.scheduleFrame();
      return;
    }
    if (top === 'drawer') {
      this.drawer = false;
      this.stack.closeExternal('drawer');
      this.scheduleFrame();
      return;
    }
    // Композер. NO_LINE: пустая строка не становится сообщением.
    const text = this.draft.trim();
    if (text === '') return;
    const command = splitDraft(text);
    this.draft = '';
    this.draftCursor = 0;
    this.interruptChain.reset();
    if (command !== null) {
      // Эхо набранной команды — строка ленты (тот же смысл, что breakStreamLine-эхо в
      // REPL): человек видит, что он выполнил. В TUI его рисует кадр; прямая запись в
      // stdout сдвинула бы строки мимо него (доработка CLI-TUI-9). Реплику печатает
      // контроллер сам (send → «Вы: …») — второй эхо той же строки не нужен.
      this.live.presentExternal?.({ kind: 'print', text, style: 'command' });
      if (command.name === '/quit') {
        this.stop();
        return;
      }
      if (command.name === '/help') {
        this.showHelp();
        return;
      }
      await this.dispatchCommand(command.name, command.args);
      return;
    }
    await this.live.send(text);
    this.scheduleFrame();
  }

  private async answerPermission(line: string): Promise<void> {
    const answered = await this.live.answerPermission(line);
    if (answered) this.stack.closeExternal('permission');
    this.scheduleFrame();
  }

  private async handleInterrupt(): Promise<void> {
    const action = this.interruptChain.press(this.live.isBusy(), this.live.turnSeq());
    if (action.exit) {
      this.stop();
      return;
    }
    if (this.live.isBusy()) {
      await this.live.interrupt();
    } else if (action.clear) {
      // В покое первый Ctrl+C снимает набранное (тот же смысл, что в REPL).
      this.draft = '';
      this.draftCursor = 0;
    }
    this.scheduleFrame();
  }

  /** «?»-справка: пустой composer без слоёв, символ ? — открыть справку (макет). */
  private isHelpQuery(intent: Extract<TuiIntent, { type: 'edit' }>): boolean {
    return intent.op === 'insert'
      && intent.text === '?'
      && this.stack.top === null
      && this.stack.focus === 'composer'
      && this.draft === '';
  }

  /** Esc в композере: очистить черновик — тот же смысл, что Ctrl+C в покое, без Interrupt. */
  private clearDraft(): void {
    if (this.draft === '') return;
    this.draft = '';
    this.draftCursor = 0;
    this.interruptChain.reset();
    this.scheduleFrame();
  }

  /** Черновик и тексты слоёв — одно редактирование на каждый intent. */
  private editText(intent: Extract<TuiIntent, { type: 'edit' }>): void {
    const top = this.stack.top;
    if (top === 'search') {
      if (intent.op === 'insert') this.searchQuery += intent.text;
      else if (intent.op === 'backspace') this.searchQuery = this.searchQuery.slice(0, -1);
      // Каждое изменение — новый epoch и новая пауза: удалённый ответ придёт не раньше
      // debounce, а локальный title-fallback виден немедленно.
      this.beginSearch();
      return;
    }
    if (top === 'filter') {
      if (intent.op === 'insert') this.filterText += intent.text;
      else if (intent.op === 'backspace') this.filterText = this.filterText.slice(0, -1);
      this.scheduleFrame();
      return;
    }
    // Композер: черновик меняется только от этих intent'ов — ничем другим.
    switch (intent.op) {
      case 'insert':
        this.draft = this.draft.slice(0, this.draftCursor) + intent.text + this.draft.slice(this.draftCursor);
        this.draftCursor += intent.text.length;
        break;
      case 'backspace':
        if (this.draftCursor > 0) {
          this.draft = this.draft.slice(0, this.draftCursor - 1) + this.draft.slice(this.draftCursor);
          this.draftCursor -= 1;
        }
        break;
      case 'delete':
        this.draft = this.draft.slice(0, this.draftCursor) + this.draft.slice(this.draftCursor + 1);
        break;
      case 'cursor':
        this.draftCursor = Math.max(0, Math.min(this.draft.length, this.draftCursor + intent.delta));
        break;
      case 'home':
        this.draftCursor = 0;
        break;
      case 'end':
        this.draftCursor = this.draft.length;
        break;
    }
    this.interruptChain.reset();
    this.scheduleFrame();
  }

  /** Tab в composer — дописать выбранную команду существующего фильтра реестра. */
  private completeDraft(): void {
    if (this.draft.startsWith('/')) {
      const specs = filterByPrefix(this.registry, this.draft, this.commandContext);
      const spec = specs[0];
      if (spec !== undefined) {
        this.draft = completionInput(this.draft, spec);
        this.draftCursor = this.draft.length;
      }
    }
    this.scheduleFrame();
  }

  // ── модальные слои ────────────────────────────────────────────────────────

  /**
   * Открыть/перезапустить поиск. Охват не сбрасывается: его определяет последнее
   * Ctrl+G — в том числе нажатое вне открытого поиска, когда меняется надпись в
   * сайдбаре. Иначе подсказка «Ctrl+G → все» не срабатывала бы: следующий Ctrl+K
   * возвращал бы охват к текущему контексту. Выдача при этом начинается заново.
   * Второй слой поиска не открывается — слой переиспользуется.
   */
  private openSearch(): void {
    if (this.stack.top !== 'search') {
      const key = this.stack.openLayer('search');
      this.layerKeys.set('search', key);
    }
    this.beginSearch();
  }

  /** Ctrl+G: охват текущий ↔ все проекты; открытая выдача перезапрашивается. */
  private toggleSearchScope(): void {
    this.searchScope = this.searchScope === 'current' ? 'global' : 'current';
    if (this.stack.top === 'search') this.beginSearch();
    else this.scheduleFrame();
  }

  private openFilter(): void {
    const key = this.stack.openLayer('filter');
    this.layerKeys.set('filter', key);
    this.scheduleFrame();
  }

  /**
   * Начать поиск: новый epoch (поздние ответы прошлых запросов уже не применятся),
   * отмена запроса в полёте, мгновенный локальный title-fallback и отложенный
   * удалённый запрос. Пауза перезапускается на каждый ввод.
   */
  private beginSearch(): void {
    this.searchEpoch += 1;
    this.cancelSearchRequest();
    this.searchCursor = null;
    this.searchComplete = true;
    this.searchIndexState = null;
    this.searchContentSearched = false;
    this.searchLoading = false;
    this.searchNotice = null;
    this.applySearchFallback();
    this.scheduleFrame();
    if (this.searchQuery.trim().length === 0) return;
    const epoch = this.searchEpoch;
    this.searchTimer = setTimeout(() => {
      this.searchTimer = null;
      void this.runRemoteSearch(epoch, null, false);
    }, this.searchDebounceMs);
    // CLI живёт без таймеров: отложенный запрос не должен держать процесс.
    (this.searchTimer as { unref?: () => void }).unref?.();
  }

  /** Мгновенный ответ без сети: совпадения по названию/проекту из загруженного каталога. */
  private applySearchFallback(): void {
    const query = this.searchQuery.trim();
    this.searchUsedFallback = true;
    if (query.length === 0) {
      this.searchRows = [];
      this.searchScopesLoaded = 0;
      this.searchScopesTotal = 0;
      this.applySearchWindowSize();
      return;
    }
    const outcome = this.catalog.searchChats(query);
    const inScope = this.searchScope === 'current'
      ? outcome.chatIds.filter((id) => this.catalog.chat(id)?.projectId === this.commandContext.ctx.current.projectId)
      : outcome.chatIds;
    this.searchRows = inScope.map((id) => this.rowFromCatalog(id, query));
    this.searchComplete = outcome.complete;
    this.searchScopesLoaded = outcome.scopesLoaded;
    this.searchScopesTotal = outcome.scopesTotal;
    this.searchIndexState = null;
    this.searchContentSearched = false;
    // Строки сменились — окно пересчитывается по их строкам кадра (фрагменты у всех разные).
    this.applySearchWindowSize();
  }

  /** Строка выдачи из каталога: имя и проект есть, фрагмента сообщения нет. */
  private rowFromCatalog(chatId: string, query: string): SearchRow {
    const chat = this.catalog.chat(chatId);
    return {
      chatId,
      name: chat?.name ?? 'Без названия',
      scopeName: chat?.projectId
        ? this.catalog.project(chat.projectId)?.name ?? chat.projectId
        : 'Личное',
      dateText: relTimeText(chat?.updatedAt ?? null, this.clock()),
      nameMatch: matchRange(chat?.name ?? '', query),
      snippet: null,
    };
  }

  /** Параметры удалённого запроса по охвату: проект, «Личное» или все проекты. */
  private searchParams(query: string, cursor: string | null): ChatSearchParams {
    const projectId = this.commandContext.ctx.current.projectId;
    if (this.searchScope === 'global') return { q: query, global: true, limit: SEARCH_LIMIT, cursor };
    // «Личное» — без projectId и без global: сервер читает personal-scope.
    if (projectId === null) return { q: query, limit: SEARCH_LIMIT, cursor };
    return { q: query, projectId, limit: SEARCH_LIMIT, cursor };
  }

  /**
   * Удалённый запрос. Ключ — epoch: ответ (и ошибка) применяется, только если epoch
   * всё ещё текущий. Abort уходит в fetch, но поздний ответ, успевший прийти, тоже
   * отбрасывается — снятие любой из двух защит делает выдачу гонкой.
   */
  private async runRemoteSearch(epoch: number, cursor: string | null, append: boolean): Promise<void> {
    if (this.stopped || epoch !== this.searchEpoch) return;
    const query = this.searchQuery.trim();
    if (query.length === 0) return;
    this.abortSearchRequest();
    const controller = new AbortController();
    this.searchAbort = controller;
    this.searchLoading = true;
    this.searchNotice = null;
    this.scheduleFrame();
    try {
      const response = await this.commandContext.api.searchChats(
        this.commandContext.token,
        this.searchParams(query, cursor),
        controller.signal,
      );
      if (epoch !== this.searchEpoch) return; // поздний ответ свежую выдачу не трогает
      this.applySearchResponse(response, append);
    } catch (err) {
      if (epoch !== this.searchEpoch || controller.signal.aborted) return; // поздняя ошибка — тихо
      this.searchLoading = false;
      this.searchNotice = searchFailureText(err);
    } finally {
      if (this.searchAbort === controller) this.searchAbort = null;
      this.scheduleFrame();
    }
  }

  private applySearchResponse(response: ChatSearchResponseDto, append: boolean): void {
    const query = this.searchQuery.trim();
    const incoming = response.items
      .map((item) => this.rowFromItem(item, query))
      .filter((row): row is SearchRow => row !== null);
    if (append) {
      const known = new Set(this.searchRows.map((row) => row.chatId));
      this.searchRows = [...this.searchRows, ...incoming.filter((row) => !known.has(row.chatId))];
    } else {
      this.searchRows = incoming;
    }
    this.searchCursor = typeof response.nextCursor === 'string' && response.nextCursor.length > 0 ? response.nextCursor : null;
    this.searchComplete = response.complete;
    this.searchIndexState = response.indexState;
    this.searchContentSearched = response.contentSearched;
    this.searchLoading = false;
    this.searchNotice = null;
    this.searchUsedFallback = false;
    // Новая выдача — новое число строк: окно в чатах пересчитывается по фрагментам.
    this.applySearchWindowSize();
    this.scheduleFrame();
  }

  /** Строка удалённой выдачи: имя, проект и (при content-совпадении) фрагмент сообщения. */
  private rowFromItem(item: ChatSearchItemDto, query: string): SearchRow | null {
    const chat = item.chat;
    if (chat === null || typeof chat.id !== 'string' || chat.id.length === 0) return null;
    const name = typeof chat.name === 'string' && chat.name.length > 0 ? chat.name : 'Без названия';
    const match = item.match ?? null;
    return {
      chatId: chat.id,
      name,
      scopeName: typeof item.projectName === 'string' && item.projectName.length > 0
        ? item.projectName
        : chat.projectId
          ? this.catalog.project(chat.projectId)?.name ?? chat.projectId
          : 'Личное',
      dateText: relTimeText(typeof chat.updatedAt === 'string' ? chat.updatedAt : null, this.clock()),
      nameMatch: matchRange(name, query),
      snippet: match === null ? null : snippetSegments(match.parts),
    };
  }

  /** PgDn на последней загруженной строке и наличии cursor — догрузка следующей страницы. */
  private maybeLoadMoreSearch(): void {
    if (this.searchUsedFallback || this.searchLoading || this.searchCursor === null) return;
    if (this.navSearch.selectedIndex() >= this.searchRows.length - 1) {
      void this.runRemoteSearch(this.searchEpoch, this.searchCursor, true);
    }
  }

  /** Отмена запроса в полёте и таймера debounce. Epoch двигает вызывающий. */
  private abortSearchRequest(): void {
    if (this.searchAbort !== null) {
      this.searchAbort.abort();
      this.searchAbort = null;
    }
  }

  private cancelSearchRequest(): void {
    this.abortSearchRequest();
    if (this.searchTimer !== null) {
      clearTimeout(this.searchTimer);
      this.searchTimer = null;
    }
  }

  /** Снимок выдачи для рендера: null — слой поиска не открыт. */
  private searchSnapshot(): SearchSnapshot | null {
    if (this.stack.top !== 'search') return null;
    const projectId = this.commandContext.ctx.current.projectId;
    const scopeTitle = projectId === null
      ? 'Личное'
      : this.commandContext.ctx.current.projectName !== ''
        ? this.commandContext.ctx.current.projectName
        : projectId;
    return {
      query: this.searchQuery,
      scope: this.searchScope,
      scopeTitle,
      rows: this.searchRows,
      visibleIds: this.navSearch.visibleIds(),
      selectedId: this.navSearch.selectedId(),
      complete: this.searchComplete,
      indexState: this.searchIndexState,
      contentSearched: this.searchContentSearched,
      loading: this.searchLoading,
      notice: this.searchNotice,
      scopesLoaded: this.searchScopesLoaded,
      scopesTotal: this.searchScopesTotal,
      usedFallback: this.searchUsedFallback,
    };
  }

  /** Закрыть поиск: снять запрос/таймер и очистить выдачу (слой снимет стек). */
  private closeSearchState(): void {
    this.searchEpoch += 1;
    this.cancelSearchRequest();
    this.searchRows = [];
    this.searchQuery = '';
    this.searchLoading = false;
    this.searchNotice = null;
    this.searchUsedFallback = false;
  }

  private showHelp(): void {
    const state: HelpState = this.live.isBusy() ? 'busy' : 'idle';
    const lines = helpLines(this.registry, state, this.commandContext);
    this.helpShown = formatHelpLines(lines, this.screen.size.width);
    const key = this.stack.openLayer('help');
    this.layerKeys.set('help', key);
    this.scheduleFrame();
  }

  private closeHelp(): void {
    this.helpShown = null;
    this.stack.closeExternal('help');
    this.scheduleFrame();
  }

  /** Закрытие верхнего слоя (Esc прошёл через стек): снять то, что держал слой. */
  private afterLayerClosed(closedType: ModalKind | null): void {
    if (closedType === 'search') {
      this.closeSearchState();
    } else if (closedType === 'help') {
      this.helpShown = null;
    } else if (closedType === 'drawer') {
      this.drawer = false;
    }
    this.scheduleFrame();
  }

  // ── мышь: hit-test по тому же массиву Rect, что рисовал кадр ───────────────

  private async handleClick(x: number, y: number): Promise<void> {
    const region = hitTestRegion(this.regions, x, y);
    if (region === null) return;
    // Последнее совпадение — самое конкретное: строка/кнопка всегда выигрывают у
    // своей области (coarse-hit добавлен раньше).
    const hit = lastHit(this.hitmap, x, y);
    if (hit === undefined) {
      // Клик мимо интерактивной строки — переход фокуса в регион; он не трогает
      // набранный черновик и не отвечает на ожидающее разрешение.
      this.focusByRect(region);
      this.scheduleFrame();
      return;
    }
    await this.runAction(hit.action);
  }

  private async handleWheel(delta: number, x: number, y: number): Promise<void> {
    const region = hitTestRegion(this.regions, x, y);
    if (region === null) return;
    if (region.id === 'main') {
      // Колесо над лентой — её прокрутка; границы — по display-строкам той же раскладки,
      // что рисует кадр: прокрутка и покраска по одним строкам, второй копии раскладки нет.
      const mainRect = this.regions.find((entry) => entry.id === 'main');
      const lines = feedDisplayLines(this.startupNotice, this.snapshotNow, mainRect?.width ?? 0);
      const maxScroll = Math.max(0, lines.length - 1);
      this.scroll = Math.max(0, Math.min(maxScroll, this.scroll - delta * 3));
      this.stack.setFocus('feed');
      this.scheduleFrame();
      return;
    }
    if (region.id === 'sidebar' || region.id === 'drawer') {
      // «Что под курсором, то и листается»: секцию даёт hit под точкой — строка
      // относится к своему списку, заголовок и индикатор — к диапазону своей секции,
      // строка фильтра и пустое состояние — не список: игнор.
      const hit = lastHit(this.hitmap, x, y);
      if (hit === undefined) return;
      const section = this.sectionOf(hit.action);
      if (section === null) return;
      const navigator = this.navigatorFor(section);
      if (navigator === null) return;
      navigator.page(delta);
      this.stack.setFocus(section);
      this.scheduleFrame();
      return;
    }
    // Вне интерактивного Rect (header/status/composer) — игнор.
  }

  /** Список, к которому относится hit: строка и диапазон секции называют свою секцию. */
  private sectionOf(action: UiAction): SectionId | null {
    if (action.type === 'openProject') return 'projects';
    if (action.type === 'openRecent') return 'recent';
    if (action.type === 'openChat') return 'chats';
    if (action.type === 'section') return action.id;
    return null; // фильтр, кнопка ＋, область целиком — не список
  }

  private async runAction(action: UiAction): Promise<void> {
    // Открытие с пути мыши — тот же guard, что у openSelected: второй intent, пока
    // первый в полёте, не начинает второй запрос (один физический клик может прийти
    // и как две последовательности терминала).
    if ((action.type === 'openProject' || action.type === 'openChat' || action.type === 'openRecent') && this.openInFlight) {
      return;
    }
    switch (action.type) {
      case 'openProject':
        this.navProjects.select(action.id);
        await this.dispatchCommand('/use', [action.id === PERSONAL_ID ? 'personal' : action.id]);
        return;
      case 'openChat':
        this.navChats.select(action.id);
        await this.dispatchCommand('/open', [action.id]);
        return;
      case 'openRecent':
        this.navRecent.select(action.chatId);
        await this.dispatchCommand('/open', [action.chatId]);
        return;
      case 'focusRegion':
        this.stack.setFocus(action.region);
        this.scheduleFrame();
        return;
      case 'section':
        // Клик по заголовку/индикатору — фокус своей секции; листать её — колесо.
        this.stack.setFocus(action.id);
        this.scheduleFrame();
        return;
      case 'toggleDrawer':
        this.toggleDrawer();
        return;
      case 'searchOpen':
        this.openSearch();
        return;
      case 'scopeToggle':
        this.toggleSearchScope();
        return;
      case 'filterOpen':
        this.openFilter();
        return;
      case 'clearFilter':
        // Кнопка «Очистить фильтр» пустого списка: снять набранный фильтр. Слой фильтра
        // остаётся открытым — тот же путь, что Backspace до пустого значения: список
        // показан снова, ничего не закрывается.
        this.filterText = '';
        this.scheduleFrame();
        return;
      case 'queueOpen':
        await this.dispatchCommand('/queue', []);
        return;
      case 'helpOpen':
        this.showHelp();
        return;
      case 'newChat':
        await this.dispatchCommand('/new', []);
        return;
      case 'allowPermission':
        await this.answerPermission('y');
        return;
      case 'denyPermission':
        await this.answerPermission('n');
        return;
      case 'searchPick':
        await this.dispatchCommand('/open', [action.chatId]);
        return;
      case 'submitDraft':
        await this.submit();
        return;
      case 'closeModal': {
        const top = this.stack.top;
        if (top === null) return;
        this.stack.closeExternal(top);
        this.afterLayerClosed(top);
        return;
      }
    }
  }

  /** Клик мимо интерактивной строки — переход фокуса в регион по его Rect. */
  private focusByRect(rect: Rect): void {
    if (rect.id === 'main') this.stack.setFocus('feed');
    else if (rect.id === 'sidebar' || rect.id === 'drawer') this.stack.setFocus('projects');
    else if (rect.id === 'composer') this.stack.setFocus('composer');
  }

  private toggleDrawer(): void {
    this.drawer = !this.drawer;
    if (this.drawer) {
      const key = this.stack.openLayer('drawer');
      this.layerKeys.set('drawer', key);
    } else {
      this.stack.closeExternal('drawer');
    }
    this.applyWindowSizes();
    this.scheduleFrame();
  }

  // ── внешние изменения данных ──────────────────────────────────────────────

  private onCatalogChange(): void {
    // Каталог перечитывается по его revision: порядок и строки — его, не наши.
    this.scheduleFrame();
  }

  private onSnapshot(snapshot: SessionSnapshot): void {
    // Снимник применяется по revision: поздний кадр старого поколения не перетирает вид.
    if (snapshot.revision < this.snapshotNow.revision) return;
    this.snapshotNow = snapshot;
    if (snapshot.permissionCount > 0 && this.stack.top !== 'permission') {
      const key = this.stack.openLayer('permission');
      this.layerKeys.set('permission', key);
    } else if (snapshot.permissionCount === 0 && this.stack.top === 'permission') {
      this.stack.closeExternal('permission');
    }
    this.scheduleFrame();
  }

}
