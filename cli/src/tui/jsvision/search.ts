// Поиск по чатам экрана B (CS-6, перенос на JSVision): состояние выдачи, удалённый запрос
// с epoch/abort и собственный список строк с подсветкой совпадения.
//
// Почему состояние и запрос живут здесь, а не в адаптере каталога: адаптер — read-only срез
// CatalogSource, а поиск ходит в REST с JWT и держит отмену в полёте. Транспорт передан швом
// (SearchSessionOptions.transport), поэтому сессия не знает ни ApiClient, ни токена — экран
// передаёт их сам, а тест подставляет очередь ответов.
//
// Мгновенный title-fallback из загруженного каталога — первый кадр выдачи: сеть ещё ничего
// не ответила, и футер честно говорит «по названиям». Удалённый ответ заменяет fallback,
// только если его epoch ещё свежий; снятие любой из двух защит (epoch и abort) делает выдачу
// гонкой поздних ответов.
//
// Список строк — свой View, а не ListView: ListView рисует getText одной строкой без стилей,
// а подчёркивание обязано лежать РОВНО на сегменте совпадения. Навигация (↑/↓/PgUp/PgDn)
// и активация Enter приходят из Dialog'а, колесо и клик — из мыши: у колеса край страницы
// догружает так же, как PgDn. Выбор — один сигнал (focused): вторая метка держала бы
// подсвеченной прежнюю строку. Фокус остаётся в поле ввода, чтобы набор не рвался.

import { Attr, Text, View, signal, stringWidth } from '@jsvision/ui';
import type { DispatchEvent, DrawContext, Signal, Style } from '@jsvision/ui';

import { ApiError, InvalidResponseError } from '../../api/client.ts';
import type { ChatSearchItemDto, ChatSearchParams, ChatSearchResponseDto } from '../../api/types.ts';
import type { CatalogSource } from '../contracts.ts';
import { relTimeText } from './catalog-adapter.ts';

const PERSONAL_NAME = 'Личное';
/** Столько строк просит одна страница выдачи (та же величина, что на вебе). */
const SEARCH_LIMIT = 20;
/** Пауза между последней правкой запроса и удалённым запросом. */
export const SEARCH_DEBOUNCE_MS = 250;

/** Отрезок фрагмента: текст уже без разметки, match — совпавшая часть запроса. */
export type SearchSegment = { text: string; match: boolean };

/** Строка выдачи: чат, проект, дата и (при content-совпадении) фрагмент. */
export type SearchRow = {
  chatId: string;
  name: string;
  scopeName: string;
  dateText: string;
  /** Диапазон совпадения в названии (UTF-16); null — совпадения в имени нет. */
  nameMatch: { start: number; end: number } | null;
  /** Фрагмент найденного сообщения; null — чат найден только по названию. */
  snippet: readonly SearchSegment[] | null;
};

/** Охват: текущий контекст (проект или «Личное») либо все проекты. */
export type SearchScope = 'current' | 'global';

/** Контекст, по которому считается «текущий» охват: чат-владелец проекта и его имя. */
export type SearchContext = { projectId: string | null; projectName: string };

/** Транспорт удалённого поиска: экран передаёт ApiClient+JWT, тест — очередь ответов. */
export type SearchTransport = (
  query: string,
  params: ChatSearchParams,
  signal?: AbortSignal,
) => Promise<ChatSearchResponseDto>;

export type SearchSessionOptions = {
  catalog: CatalogSource;
  /** Текущий контекст читается в момент запроса: смена проекта не должна заморозить охват. */
  context: () => SearchContext;
  transport: SearchTransport;
  /** Начальный охват: последнее нажатие Ctrl+G переживает закрытие диалога. */
  scope?: SearchScope;
  debounceMs?: number;
  now?: () => Date;
};

/** Диапазон совпадения запроса в названии (регистронезависимо); null — не совпало. */
export function matchRange(name: string, query: string): { start: number; end: number } | null {
  const needle = query.trim().toLowerCase();
  if (needle.length === 0) return null;
  const at = name.toLowerCase().indexOf(needle);
  return at < 0 ? null : { start: at, end: at + needle.length };
}

/**
 * Части серверного фрагмента в сегменты кадра: разметки нет по построению — только текст и
 * флаг совпадения. Пробельные символы нормализуются в пробел (кадр строковый), соседние
 * части одного флага склеиваются, края обрезаются.
 */
export function snippetSegments(parts: readonly { text: string; match: boolean }[]): SearchSegment[] {
  const merged: SearchSegment[] = [];
  for (const part of parts) {
    const text = String(part.text ?? '').replace(/\s+/g, ' ');
    if (text.length === 0) continue;
    const previous = merged[merged.length - 1];
    if (previous !== undefined && previous.match === (part.match === true)) previous.text += text;
    else merged.push({ text, match: part.match === true });
  }
  if (merged.length === 0) return merged;
  merged[0]!.text = merged[0]!.text.replace(/^ +/, '');
  merged[merged.length - 1]!.text = merged[merged.length - 1]!.text.replace(/ +$/, '');
  return merged.filter((segment) => segment.text.length > 0);
}

/** Текст отказа: выдача остаётся title-fallback, поэтому отказ не называется потерей. */
export function searchFailureText(err: unknown): string {
  if (err instanceof ApiError) {
    if (err instanceof InvalidResponseError) return 'Некорректный ответ поиска — показаны совпадения по названиям.';
    if (err.status === 429) return 'Слишком часто — показаны совпадения по названиям.';
    if (err.status === 503) return 'Поиск временно недоступен — показаны совпадения по названиям.';
    if (err.status === 0) return 'Нет связи — показаны совпадения по названиям.';
    return err.message;
  }
  return err instanceof Error ? err.message : 'Поиск недоступен — показаны совпадения по названиям.';
}

/** Отмена запроса: fetch отклоняет AbortError — это не отказ поиска, а снятие его защит. */
function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === 'AbortError';
}

/** Русское склонение счётчика строк выдачи (1 чат, 2 чата, 5 чатов). */
function pluralChats(count: number): string {
  const mod10 = count % 10;
  const mod100 = count % 100;
  const word = mod10 === 1 && mod100 !== 11
    ? 'чат'
    : mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)
      ? 'чата'
      : 'чатов';
  return `${count} ${word}`;
}

function clampIndex(value: number, range: number): number {
  if (range <= 0) return 0;
  return Math.max(0, Math.min(range - 1, value));
}

/**
 * Состояние поиска одного открытого диалога. Сигналы — то, что читает UI; сеть и epoch —
 * внутри. Идемпотентный dispose: после него поздние ответы не трогают сигналы.
 */
export class SearchSession {
  readonly rows: Signal<SearchRow[]>;
  readonly focused: Signal<number>;
  readonly footer: Signal<string>;
  readonly title: Signal<string>;

  private readonly catalog: CatalogSource;
  private readonly context: () => SearchContext;
  private readonly transport: SearchTransport;
  private readonly debounceMs: number;
  private readonly now: () => Date;

  private query = '';
  private scopeMode: SearchScope;
  private epoch = 0;
  private abort: AbortController | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private cursor: string | null = null;
  private complete = true;
  private contentSearched = false;
  private loading = false;
  private notice: string | null = null;
  private usedFallback = false;
  private scopesLoaded = 0;
  private scopesTotal = 0;
  private rowsState: SearchRow[] = [];
  private disposed = false;

  constructor(options: SearchSessionOptions) {
    this.catalog = options.catalog;
    this.context = options.context;
    this.transport = options.transport;
    this.debounceMs = options.debounceMs ?? SEARCH_DEBOUNCE_MS;
    this.now = options.now ?? (() => new Date());
    this.scopeMode = options.scope ?? 'current';
    this.rows = signal<SearchRow[]>([]);
    this.focused = signal(0);
    this.footer = signal(this.footerText());
    this.title = signal(this.titleText());
  }

  /** Текущий охват: его сохраняет экран после закрытия диалога. */
  get scope(): SearchScope {
    return this.scopeMode;
  }

  /** Новый запрос: новый epoch, отмена прежнего и пауза до удалённого вызова. */
  setQuery(query: string): void {
    if (query === this.query) return;
    this.query = query;
    this.beginSearch();
  }

  /** Ctrl+G: охват текущий ↔ все проекты; открытая выдача перезапрашивается. */
  toggleScope(): void {
    this.scopeMode = this.scopeMode === 'current' ? 'global' : 'current';
    this.beginSearch();
  }

  /** PgDn на последней загруженной строке и наличии cursor — догрузка следующей страницы. */
  requestMore(): void {
    if (this.disposed || this.usedFallback || this.loading || this.cursor === null) return;
    if (this.focused.peek() >= this.rowsState.length - 1) void this.runRemote(this.epoch, this.cursor, true);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.cancelRequest();
  }

  private beginSearch(): void {
    this.epoch += 1;
    this.cancelRequest();
    this.cursor = null;
    this.complete = true;
    this.contentSearched = false;
    this.loading = false;
    this.notice = null;
    this.applyFallback();
    this.publish();
    const query = this.query.trim();
    if (query.length === 0) return;
    const epoch = this.epoch;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.runRemote(epoch, null, false);
    }, this.debounceMs);
    // CLI живёт без таймеров: отложенный запрос не должен держать процесс.
    (this.timer as { unref?: () => void }).unref?.();
  }

  /** Мгновенный ответ без сети: совпадения по названию и проекту из загруженного каталога. */
  private applyFallback(): void {
    const query = this.query.trim();
    this.usedFallback = true;
    if (query.length === 0) {
      this.rowsState = [];
      this.scopesLoaded = 0;
      this.scopesTotal = 0;
      return;
    }
    const outcome = this.catalog.searchChats(query);
    const currentProject = this.context().projectId;
    const ids = this.scopeMode === 'current'
      ? outcome.chatIds.filter((id) => (this.catalog.chat(id)?.projectId ?? null) === currentProject)
      : outcome.chatIds;
    this.rowsState = ids.map((id) => this.rowFromCatalog(id, query));
    this.complete = outcome.complete;
    this.scopesLoaded = outcome.scopesLoaded;
    this.scopesTotal = outcome.scopesTotal;
  }

  private rowFromCatalog(chatId: string, query: string): SearchRow {
    const chat = this.catalog.chat(chatId);
    return {
      chatId,
      name: chat?.name ?? 'Без названия',
      scopeName: chat?.projectId
        ? this.catalog.project(chat.projectId)?.name ?? chat.projectId
        : PERSONAL_NAME,
      dateText: relTimeText(chat?.updatedAt ?? null, this.now()),
      nameMatch: matchRange(chat?.name ?? '', query),
      snippet: null,
    };
  }

  private rowFromItem(item: ChatSearchItemDto, query: string): SearchRow | null {
    const chat = item.chat;
    if (chat === null || typeof chat.id !== 'string' || chat.id.length === 0) return null;
    // Подсветка считается по сырому имени: «Без названия» — подстановка кадра, в имени его нет.
    const rawName = typeof chat.name === 'string' ? chat.name : '';
    const name = rawName.length > 0 ? rawName : 'Без названия';
    const match = item.match ?? null;
    return {
      chatId: chat.id,
      name,
      scopeName: typeof item.projectName === 'string' && item.projectName.length > 0
        ? item.projectName
        : chat.projectId
          ? this.catalog.project(chat.projectId)?.name ?? chat.projectId
          : PERSONAL_NAME,
      dateText: relTimeText(typeof chat.updatedAt === 'string' ? chat.updatedAt : null, this.now()),
      nameMatch: matchRange(rawName, query),
      snippet: match === null || match.parts === undefined ? null : snippetSegments(match.parts),
    };
  }

  /** Параметры запроса по охвату: проект, «Личное» (без projectId) или все проекты. */
  private params(query: string, cursor: string | null): ChatSearchParams {
    if (this.scopeMode === 'global') return { q: query, global: true, limit: SEARCH_LIMIT, cursor };
    const projectId = this.context().projectId;
    if (projectId === null) return { q: query, limit: SEARCH_LIMIT, cursor };
    return { q: query, projectId, limit: SEARCH_LIMIT, cursor };
  }

  /**
   * Удалённый запрос. Ключ — epoch: ответ (и ошибка) применяется, только если epoch всё ещё
   * текущий. Abort уходит в сеть, но поздний ответ, успевший прийти, тоже отбрасывается:
   * снятие любой из двух защит делает выдачу гонкой.
   */
  private async runRemote(epoch: number, cursor: string | null, append: boolean): Promise<void> {
    if (this.disposed || epoch !== this.epoch) return;
    const query = this.query.trim();
    if (query.length === 0) return;
    this.abortRequest();
    const controller = new AbortController();
    this.abort = controller;
    this.loading = true;
    this.notice = null;
    this.publish();
    try {
      const response = await this.transport(query, this.params(query, cursor), controller.signal);
      if (epoch !== this.epoch || this.disposed) return; // поздний ответ свежую выдачу не трогает
      this.applyResponse(response, append);
    } catch (err) {
      if (isAbortError(err)) {
        // Явная отмена — не отказ: ни замечания, ни «Ищу…» после неё не остаётся. Если этот
        // запрос уже заменён новым (this.abort — не он), состояние трогает новый.
        if (this.abort === controller) {
          this.loading = false;
          this.publish();
        }
        return;
      }
      if (epoch !== this.epoch || controller.signal.aborted || this.disposed) return; // поздняя ошибка — тихо
      this.loading = false;
      this.notice = searchFailureText(err);
      this.publish();
    } finally {
      if (this.abort === controller) this.abort = null;
    }
  }

  private applyResponse(response: ChatSearchResponseDto, append: boolean): void {
    const query = this.query.trim();
    const incoming = response.items
      .map((item) => this.rowFromItem(item, query))
      .filter((row): row is SearchRow => row !== null);
    if (append) {
      const before = this.rowsState.length;
      const known = new Set(this.rowsState.map((row) => row.chatId));
      this.rowsState = [...this.rowsState, ...incoming.filter((row) => !known.has(row.chatId))];
      // Догрузка пришла с PgDn на последней строке: выбор переходит на первую новую, иначе
      // она осталась бы за нижним краем окна, а Enter открывал бы прежнюю строку.
      if (before > 0 && this.focused.peek() >= before - 1 && this.rowsState.length > before) {
        this.focused.set(before);
      }
    } else {
      this.rowsState = incoming;
    }
    this.cursor = typeof response.nextCursor === 'string' && response.nextCursor.length > 0 ? response.nextCursor : null;
    this.complete = response.complete === true;
    this.contentSearched = response.contentSearched === true;
    this.loading = false;
    this.notice = null;
    this.usedFallback = false;
    this.publish();
  }

  private abortRequest(): void {
    if (this.abort !== null) {
      this.abort.abort();
      this.abort = null;
    }
  }

  private cancelRequest(): void {
    this.abortRequest();
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private publish(): void {
    if (this.disposed) return;
    this.rows.set([...this.rowsState]);
    this.focused.set(clampIndex(this.focused.peek(), this.rowsState.length));
    this.footer.set(this.footerText());
    this.title.set(this.titleText());
  }

  private titleText(): string {
    const scopeTitle = this.scopeMode === 'global'
      ? 'все проекты'
      : this.context().projectId === null
        ? PERSONAL_NAME
        : this.context().projectName !== ''
          ? this.context().projectName
          : PERSONAL_NAME;
    return `Поиск чатов · ${scopeTitle}`;
  }

  /** Футер: счётчик, честная неполнота и отказ — без «больше нет» и без обещаний content-поиска. */
  private footerText(): string {
    if (this.notice !== null) return `! ${this.notice}`;
    if (this.loading) return 'Ищу по названиям и сообщениям…';
    if (this.rowsState.length === 0) {
      if (this.query.trim().length === 0) return 'Введите название или фразу — поиск по названиям и сообщениям.';
      return `По «${this.query.trim()}» ничего не найдено. Ctrl+G расширяет охват.`;
    }
    if (!this.complete) {
      if (this.usedFallback && this.scopeMode === 'global') {
        return `проверено ${this.scopesLoaded} из ${this.scopesTotal} проектов · результаты неполные`;
      }
      return `${pluralChats(this.rowsState.length)} · результаты неполные`;
    }
    if (!this.contentSearched) return `${pluralChats(this.rowsState.length)} · по названиям`;
    return `${pluralChats(this.rowsState.length)} · названия и сообщения`;
  }
}

/** Один сегмент строки выдачи: совпадение подчёркивается, мета-текст приглушается. */
type RowRun = { text: string; match: boolean; muted?: boolean };

/** Строка кадра выдачи: первая линия чата (имя и мета) либо его фрагмент второй линией. */
type RowLine = { row: SearchRow; index: number; snippet: boolean };

/** Обрезка сегментов по ширине кадра без разрыва широких символов. */
function fitRuns(runs: readonly RowRun[], maxWidth: number): RowRun[] {
  const out: RowRun[] = [];
  let used = 0;
  for (const run of runs) {
    if (used >= maxWidth) break;
    let text = '';
    for (const ch of run.text) {
      const width = stringWidth(ch);
      if (used + width > maxWidth) break;
      text += ch;
      used += width;
    }
    if (text.length > 0) out.push({ ...run, text });
    if (used >= maxWidth) break;
  }
  return out;
}

/**
 * Список выдачи: строка чата занимает первую линию (имя слева, проект и дата справа),
 * фрагмент найденного сообщения — вторую линию под ней. Мета не прячется за фрагментом:
 * в глобальной выдаче по ней различаются одноимённые проекты. Подчёркивание — только на
 * совпавшем сегменте. Фокус остаётся в поле ввода (focusable=false, grabsFocus=false):
 * клавиши навигации приходят из Dialog'а, и набор запроса не прерывается. ↑/↓, PgUp/PgDn,
 * Enter, мышь.
 */
export class SearchRows extends View {
  private readonly items: Signal<SearchRow[]>;
  private readonly focusedSignal: Signal<number>;
  private readonly onActivate: (row: SearchRow) => void;
  private readonly onPageEnd: () => void;
  private top = 0;

  constructor(opts: {
    items: Signal<SearchRow[]>;
    focused: Signal<number>;
    onActivate: (row: SearchRow) => void;
    /** PgDn на последней строке: догрузка следующей страницы по cursor. */
    onPageEnd: () => void;
  }) {
    super();
    this.items = opts.items;
    this.focusedSignal = opts.focused;
    this.onActivate = opts.onActivate;
    this.onPageEnd = opts.onPageEnd;
    this.focusable = false;
    this.grabsFocus = false;
    // onMount — регистрация хука, не переопределяемый метод: bind живёт в scope вида.
    this.onMount(() => {
      this.bind(() => {
        this.items();
        this.focusedSignal();
      });
    });
  }

  /** Переместить выбор на delta строк. */
  move(delta: number): void {
    const range = this.items().length;
    if (range === 0) return;
    this.focusedSignal.set(clampIndex(this.focusedSignal() + delta, range));
    this.invalidate();
  }

  pageUp(): void {
    this.move(-this.pageSize());
  }

  /** PgDn: страница вперёд; на последней загруженной строке — догрузка по cursor. */
  pageDown(): void {
    const range = this.items().length;
    if (range === 0) return;
    const current = clampIndex(this.focusedSignal(), range);
    if (current >= range - 1) {
      this.onPageEnd();
      return;
    }
    this.focusedSignal.set(clampIndex(current + this.pageSize(), range));
    this.invalidate();
  }

  /** Enter: открыть выбранную строку. */
  activate(): void {
    const rows = this.items();
    const row = rows[clampIndex(this.focusedSignal(), rows.length)];
    if (row !== undefined) this.onActivate(row);
  }

  override onEvent(ev: DispatchEvent): void {
    const inner = ev.event;
    if (inner.type === 'wheel') {
      const range = this.items().length;
      // Край выдачи колесом — тот же путь, что у PgDn: без этого прокрутка мышью до
      // последней строки не догружала бы страницу при живом nextCursor.
      if (inner.dir === 'down' && range > 0 && clampIndex(this.focusedSignal(), range) >= range - 1) {
        this.onPageEnd();
      } else {
        this.move(inner.dir === 'up' ? -1 : 1);
      }
      ev.handled = true;
      return;
    }
    if (inner.type === 'mouse' && inner.kind === 'down' && ev.local !== undefined) {
      const index = this.itemAtLine(this.top + ev.local.y);
      // Клик ставит только выбор (focused): вторая метка подсвечивалась бы вместе с ним,
      // а Enter открыл бы не её.
      if (index !== null) {
        this.focusedSignal.set(index);
        if (ev.clickCount === 2) this.activate();
        ev.handled = true;
      }
    }
  }

  override draw(ctx: DrawContext): void {
    const rows = this.items();
    const range = rows.length;
    const height = ctx.size.height;
    const width = ctx.size.width;
    const normal = ctx.color('listNormal');
    if (range === 0 || height <= 0 || width <= 0) {
      ctx.fill(' ', normal);
      return;
    }
    const lines = this.buildLines(rows);
    const focused = clampIndex(this.focusedSignal(), range);
    // Линии выбранного чата: имя видно всегда, фрагмент — если хватает высоты окна.
    let focusStart = -1;
    let focusEnd = -1;
    for (let at = 0; at < lines.length; at += 1) {
      if (lines[at]!.index !== focused) continue;
      if (focusStart < 0) focusStart = at;
      focusEnd = at;
    }
    if (focusStart < this.top) this.top = focusStart;
    else if (focusEnd >= this.top + height) this.top = Math.min(focusStart, focusEnd - height + 1);
    this.top = Math.max(0, Math.min(this.top, Math.max(0, lines.length - height)));
    for (let offset = 0; offset < height; offset += 1) {
      const at = this.top + offset;
      const line = at < lines.length ? lines[at]! : null;
      const role = line !== null && line.index === focused ? 'listSelected' : 'listNormal';
      const base = ctx.color(role);
      ctx.fillRect(0, offset, width, 1, ' ', base);
      if (line === null) continue;
      const isFocused = line.index === focused;
      const textX = isFocused ? 2 : 1;
      if (isFocused && !line.snippet) ctx.text(0, offset, '>', base);
      if (line.snippet) this.drawSnippet(ctx, line.row, textX, offset, width, base);
      else this.drawName(ctx, line.row, textX, offset, width, base);
    }
  }

  /** Строки кадра: у чата с фрагментом их две — имя с метой и сам фрагмент. */
  private buildLines(rows: readonly SearchRow[]): RowLine[] {
    const lines: RowLine[] = [];
    rows.forEach((row, index) => {
      lines.push({ row, index, snippet: false });
      if (hasSnippet(row)) lines.push({ row, index, snippet: true });
    });
    return lines;
  }

  /** Номер чата по линии кадра: фрагмент кликается как та же строка. */
  private itemAtLine(line: number): number | null {
    if (line < 0) return null;
    const rows = this.items();
    let at = 0;
    for (let index = 0; index < rows.length; index += 1) {
      at += hasSnippet(rows[index]!) ? 2 : 1;
      if (line < at) return index;
    }
    return null;
  }

  /** Сколько строк целиком помещается в окно: фрагмент занимает отдельную линию. */
  private pageSize(): number {
    const height = this.bounds.height || 1;
    let used = 0;
    let count = 0;
    for (const row of this.items()) {
      const span = hasSnippet(row) ? 2 : 1;
      if (used + span > height) break;
      used += span;
      count += 1;
    }
    return Math.max(1, count);
  }

  /** Первая линия чата: имя слева, проект и дата — приглушённо у правого края. */
  private drawName(ctx: DrawContext, row: SearchRow, textX: number, line: number, width: number, base: Style): void {
    const avail = width - textX;
    if (avail <= 0) return;
    // Место под мету ограничено половиной строки: без потолка длинное имя проекта резало
    // бы имя чата до нуля — имя слева важнее меты.
    const meta = this.metaRuns(row, Math.floor(avail / 2));
    const metaWidth = meta.reduce((sum, run) => sum + stringWidth(run.text), 0);
    // Место под мету резервируется до обрезки имени: проект и дату не прячет длинное имя.
    const bodyMax = Math.max(0, avail - (metaWidth > 0 ? metaWidth + 1 : 0));
    let x = textX;
    for (const run of fitRuns(this.nameRuns(row), bodyMax)) {
      ctx.text(x, line, run.text, this.runStyle(ctx, base, run));
      x += stringWidth(run.text);
    }
    let metaX = textX + Math.max(0, avail - metaWidth);
    for (const run of meta) {
      ctx.text(metaX, line, run.text, this.runStyle(ctx, base, run));
      metaX += stringWidth(run.text);
    }
  }

  /** Вторая линия чата: фрагмент найденного сообщения, совпадение — подчёркнуто. */
  private drawSnippet(ctx: DrawContext, row: SearchRow, textX: number, line: number, width: number, base: Style): void {
    let x = textX;
    for (const run of fitRuns(this.snippetRuns(row), width - textX)) {
      ctx.text(x, line, run.text, this.runStyle(ctx, base, run));
      x += stringWidth(run.text);
    }
  }

  private runStyle(ctx: DrawContext, base: Style, run: RowRun): Style {
    if (run.match) return { ...base, attrs: (base.attrs ?? 0) | Attr.underline };
    return run.muted === true ? ctx.color('listDivider') : base;
  }

  /** Имя с подсветкой совпадения запроса. */
  private nameRuns(row: SearchRow): RowRun[] {
    const runs: RowRun[] = [];
    const range = row.nameMatch;
    if (range === null) {
      runs.push({ text: row.name, match: false });
    } else {
      if (range.start > 0) runs.push({ text: row.name.slice(0, range.start), match: false });
      runs.push({ text: row.name.slice(range.start, range.end), match: true });
      if (range.end < row.name.length) runs.push({ text: row.name.slice(range.end), match: false });
    }
    return runs;
  }

  /** Фрагмент сообщения (null не встречается: вызывается только при наличии). */
  private snippetRuns(row: SearchRow): RowRun[] {
    return (row.snippet ?? []).map((segment) => ({ text: segment.text, match: segment.match }));
  }

  /**
   * Мета справа: проект и дата, целиком — если влезает в потолок. При обрезке многоточие
   * несёт проект, а дата остаётся: по ней различаются одноимённые проекты. Дата вместе с
   * разделителем не влезает даже без проекта — мета не рисуется вовсе (имя важнее).
   */
  private metaRuns(row: SearchRow, maxWidth: number): RowRun[] {
    const separator = row.dateText.length > 0 ? ' · ' : '';
    const reserved = stringWidth(separator) + stringWidth(row.dateText);
    if (reserved > maxWidth) return [];
    const runs: RowRun[] = [];
    const budget = maxWidth - reserved;
    if (stringWidth(row.scopeName) <= budget) {
      if (row.scopeName.length > 0) runs.push({ text: row.scopeName, match: false, muted: true });
    } else {
      const fitted = fitRuns([{ text: row.scopeName, match: false, muted: true }], Math.max(0, budget - 1));
      const shown = fitted.reduce((sum, run) => sum + stringWidth(run.text), 0);
      runs.push(...fitted);
      if (shown + 1 <= budget) runs.push({ text: '…', match: false, muted: true });
    }
    if (row.dateText.length > 0) runs.push({ text: `${separator}${row.dateText}`, match: false, muted: true });
    return runs;
  }
}

/** Есть ли у строки фрагмент: у такого чата в кадре две линии. */
function hasSnippet(row: SearchRow): boolean {
  return row.snippet !== null && row.snippet.length > 0;
}

/** Живая строка футера: Text с getter'ом, чтобы перерисовываться на сигналах сессии. */
export function searchFooterText(session: SearchSession): Text {
  return new Text(() => session.footer());
}
