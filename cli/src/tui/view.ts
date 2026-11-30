// TuiView — чистый рендер «Минимального» экрана (CLI-TUI-9, образец ide-minimal.html).
// Он ничего не решает и ничего не хранит: принимает снимок (TuiUiState + read-only
// данные каталога/сессии) и возвращает кадр + hitmap. Кадр рисуется по Rect из
// layout.ts; hitmap строится из тех же Rect и их дочерних под-area — второй системы
// координат нет: где строка нарисована, там же она и кликается.
//
// Ленты здесь нет как состояния: feed читается из SessionSnapshot на каждый кадр
// (тот же массив, что отдаёт контроллер), и streamTail — продолжение той же ленты,
// а не её вторая копия. TuiUiState держит только интерфейс: focus/modal/query/drawer/
// scroll/page/selectedId/draft.

import type { SessionSnapshot } from '../session/snapshot.ts';
import type { FocusRegion, ModalKind } from './focus.ts';
import { FrameBuffer, layoutDisplayLines, type Frame } from './frame.ts';
import { cellWidth } from './cells.ts';
import type { Rect, RegionId, Size } from './layout.ts';
import { RECENT_LIMIT } from '../catalog/store.ts';

/** Интерфейсное состояние экрана. Ни серверного статуса, ни ленты — здесь нет. */
export type TuiUiState = {
  focus: FocusRegion;
  /** Тип верхнего модального слоя (TuiModalStack.top); null — слоёв нет. */
  modal: ModalKind | null;
  /** Шторка списков на узком экране (кнопка ☰). */
  drawer: boolean;
  /** Текст локального фильтра (Ctrl+F). */
  filter: string;
  /** Текст глобального поиска (Ctrl+K). */
  search: string;
  /** Прокрутка ленты в строках от нижнего края; 0 — у конца. */
  scroll: number;
  /** Выбранный id каждого списка (идентичность, не индекс). */
  selectedId: { projects: string | null; recent: string | null; chats: string | null };
  /** Черновик composer и позиция его курсора. */
  draft: string;
  draftCursor: number;
};

export type ProjectRow = { id: string; name: string; glyph: string; count: number };
export type RecentRow = { chatId: string; projectId: string | null; chatName: string; projectName: string };
export type ChatRow = { id: string; name: string; timeText: string };
export type SearchRow = { chatId: string; name: string; scopeName: string };
export type SearchSnapshot = {
  query: string;
  rows: readonly SearchRow[];
  complete: boolean;
  scopesLoaded: number;
  scopesTotal: number;
};

export type ViewInput = {
  size: Size;
  /** Тот же массив Rect, что даёт layoutRegions: из него же строится hitmap. */
  regions: readonly Rect[];
  ui: TuiUiState;
  /** Выбранный контекст (ContextStore.current — read-only срез). */
  context: { projectName: string; chatName: string | null };
  /** Все известные проекты, «Личное» — первой строкой (порядок каталога). */
  projects: readonly ProjectRow[];
  recent: readonly RecentRow[];
  /** Чаты текущего scope в порядке каталога. */
  chats: readonly ChatRow[];
  /** Открытый глобальный поиск; null — поиска нет. */
  search: SearchSnapshot | null;
  /** Строки открытой справки; null — справки нет. */
  help: readonly string[] | null;
  /** Снимник живого сессии — единственный источник ленты. */
  session: SessionSnapshot;
  /** Занят ли ход (LiveSession.isBusy): badge и подсказка composer. */
  busy: boolean;
  /** Стартовое замечание экрана (отказ каталога): первая строка ленты с маркером «!». */
  notice: string | null;
};

/** Секции сайдбара: тот же делёж списка, что у его разметки и окон ListNavigator. */
export type SectionId = 'projects' | 'recent' | 'chats';

/** Действие, к которому приводит клик/колесо по под-area. Имена — продолжение TuiIntent. */
export type UiAction =
  | { type: 'openProject'; id: string }
  | { type: 'openChat'; id: string }
  | { type: 'openRecent'; chatId: string; projectId: string | null }
  /** Диапазон секции: её заголовок, строки и индикатор страницы. Колесо листает её список. */
  | { type: 'section'; id: SectionId }
  | { type: 'focusRegion'; region: FocusRegion }
  | { type: 'toggleDrawer' }
  | { type: 'searchOpen' }
  | { type: 'filterOpen' }
  | { type: 'queueOpen' }
  | { type: 'helpOpen' }
  | { type: 'newChat' }
  | { type: 'allowPermission' }
  | { type: 'denyPermission' }
  | { type: 'searchPick'; chatId: string }
  | { type: 'closeModal' }
  /** Кнопка [Enter]/[y/n]/[в очередь] в composer: тот же submit, что клавиша Enter. */
  | { type: 'submitDraft' };

export type HitEntry = { rect: Rect; action: UiAction };

export type RenderedView = { frame: Frame; hitmap: HitEntry[] };

function regionOf(regions: readonly Rect[], id: RegionId): Rect | undefined {
  return regions.find((region) => region.id === id);
}

/**
 * Высота окна каждого списка сайдбара (тот же расчёт, что ставит windowSize у
 * ListNavigator: один алгоритм на рендер и на выбор, две версии разъехались бы
 * на первом же resize).
 */
export function sidebarBudgets(innerHeight: number): { projects: number; recent: number; chats: number } {
  const free = innerHeight - 4; // строка фильтра + три заголовка секций
  if (free <= 0) return { projects: 0, recent: 0, chats: 0 };
  const projects = Math.min(8, free);
  const afterProjects = free - projects;
  const recent = Math.min(RECENT_LIMIT, Math.min(3, afterProjects));
  const chats = Math.max(0, afterProjects - recent);
  return { projects, recent, chats };
}

/** Глиф проекта по образцу макета: первые буквы двух слов или первые два символа. */
export function projectGlyph(name: string): string {
  const parts = String(name).split(/\s+/).filter(Boolean);
  const raw = parts.length > 1 ? parts[0]!.slice(0, 1) + parts[1]!.slice(0, 1) : String(name).slice(0, 2);
  return raw.toUpperCase();
}

/** Относительное время строки чата (тот же формат, что relTime в макете). */
export function relTimeText(iso: string | null, now: Date): string {
  if (!iso) return '';
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return '';
  const date = new Date(ms);
  const sameDay = (a: Date, b: Date) =>
    a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
  const pad = (value: number) => String(value).padStart(2, '0');
  if (sameDay(date, now)) return `${pad(date.getHours())}:${pad(date.getMinutes())}`;
  if (sameDay(date, new Date(now.getTime() - 86400000))) return 'вчера';
  if (now.getTime() - ms < 300 * 86400000) return `${pad(date.getDate())}.${pad(date.getMonth() + 1)}`;
  return String(date.getFullYear());
}

/** Индикатор страницы списка — ровно формат макета. */
function indicatorText(total: number, windowStart: number, windowSize: number): string {
  if (total === 0 || windowSize <= 0) return '';
  const pages = Math.max(1, Math.ceil(total / windowSize));
  const page = Math.min(pages - 1, Math.floor(windowStart / windowSize));
  const from = page * windowSize + 1;
  const to = Math.min(total, page * windowSize + windowSize);
  return `${from}–${to} из ${total} · стр ${page + 1}/${pages}${pages > 1 ? ' · PgDn' : ''}`;
}

/**
 * Строки ленты из снимника: print — строки (подписи реплик уже в их тексте — их
 * ставит контроллер), status с отметкой `event` — строка состояния хода (итог, обрыв
 * и восстановление связи, orphaned): она звено той же ленты, в своём порядке, без
 * маркера — текст этих строк называет себя сам; status без отметки — транзиентный
 * прогресс («Размышление…», «Инструмент…»), его в ленте нет: он описывал момент,
 * а не событие, и оставленный заполнил бы ленту шумом. error — строка отказа с
 * маркером «! ». Куски потока ('stream') — не отдельные строки: consecutive-куски
 * склеиваются в одну строку той же ленты; пока поток открыт, на её конце каретка «▌».
 * streamTail отдельно не рисуется никогда: это тот же текст — его второй копии нет.
 * Отрендеренный массив возвращается наружу: по нему app считает прокрутку.
 */
export function feedLinesOfSnapshot(session: SessionSnapshot): string[] {
  const lines: string[] = [];
  let streamText = '';
  let streamOpen = false;
  const flushStream = (): void => {
    if (streamText.length === 0) return;
    lines.push(streamOpen ? `${streamText}▌` : streamText);
    streamText = '';
  };
  for (const line of session.feed) {
    switch (line.kind) {
      case 'stream':
        streamText += line.text;
        streamOpen = true;
        break;
      case 'endStream':
        flushStream();
        streamOpen = false;
        break;
      case 'print':
        flushStream();
        if (line.text.length > 0) lines.push(line.text);
        break;
      case 'error':
        flushStream();
        if (line.text.length > 0) lines.push(`! ${line.text}`);
        break;
      case 'status':
        // Событие состояния — строка ленты в своём порядке. Поток перед ней закрывается
        // без каретки: «Итог:» идёт после конца потока, а обрыв связи оборванный поток
        // закрыл — каретка «▌» на нём была бы неправдой. Продолжение после восстановления
        // — новая строка той же ленты со своей каретой.
        // Транзиентный прогресс поток не разрывает: «Размышление…» между кусками
        // ответа не должно расщеплять одну строку ленты на две.
        if (line.event !== true) break;
        if (streamText.length > 0) {
          lines.push(streamText);
          streamText = '';
        }
        if (line.text.length > 0) lines.push(line.text);
        break;
    }
  }
  flushStream();
  if (lines.length === 0 && session.sessionId !== null && !session.streaming) {
    lines.push('История пуста. Напишите первое сообщение — ответ появится в этой ленте.');
  }
  return lines;
}

/**
 * Display-строки ленты: логические строки снимника → layoutDisplayLines с шириной ленты.
 * Единая раскладка ленты: по ней рисует paintFeed и считает границы прокрутки app — окно
 * и колесо работают по одним строкам, второй копии раскладки нет.
 */
export function feedDisplayLines(notice: string | null, session: SessionSnapshot, width: number): string[] {
  const feed = feedLinesOfSnapshot(session);
  const logical = notice !== null && notice.length > 0 ? [`! ${notice}`, ...feed] : feed;
  return layoutDisplayLines(logical, width);
}

function badgeOf(input: ViewInput): string {
  if (input.session.permissionCount > 0) return '[нужно решение]';
  if (input.busy) return '[работает]';
  if (input.context.chatName !== null) return '[готов]';
  return '[выбор]';
}

/**
 * Строка status-строки: от того, что сейчас реально известно. Исход хода и состояние
 * связи здесь не живут: их строки — события, они в ленте (feedLinesOfSnapshot,
 * status с отметкой event). Здесь — только текущий момент: повторный рассказ об уже
 * случившемся дне был бы вторым рассказом о том же.
 */
function statusTextOf(input: ViewInput): string {
  const s = input.session;
  if (s.permissionCount > 0) return 'Жду разрешения · y разрешить · n или Enter отклонить';
  if (input.busy) return 'Идёт ответ · Enter — в очередь · Ctrl+C прерывает';
  if (input.context.chatName !== null) {
    return `${input.context.projectName} / ${input.context.chatName}`;
  }
  const realProjects = input.projects.filter((row) => row.id !== 'personal').length;
  if (realProjects > 0) return `${realProjects} проектов и Личное · ↑↓ и Enter или клик · PgDn листает`;
  return 'Выберите проект';
}

/** Композер: метка, черновик с маркером курсора, кнопки состояния. */
function composerTextsOf(input: ViewInput): { label: string; body: string; right: string } {
  const label = 'aih ›';
  const cursor = Math.max(0, Math.min(input.ui.draftCursor, input.ui.draft.length));
  let body: string;
  if (input.ui.draft.length > 0) {
    // Набранный черновик читается при любом слое: permission/help/queue его не затирают.
    body = `${input.ui.draft.slice(0, cursor)}▏${input.ui.draft.slice(cursor)}`;
  } else if (input.ui.modal === 'permission') {
    body = 'y — разрешить; n или Enter — отклонить';
  } else if (input.busy) {
    body = 'Enter — поставить в очередь; /stop — прервать';
  } else {
    body = 'сообщение или /команда';
  }
  let right = '[Enter]';
  if (input.ui.modal === 'permission') right = '[y/n]';
  else if (input.ui.modal === 'search' || input.ui.modal === 'filter') right = '[Esc]';
  else if (input.busy) right = '[в очередь]';
  return { label, body, right };
}

/** Построить кадр и hitmap. Чистая функция: вход не меняется, состояние не держится. */
export function renderApp(input: ViewInput): RenderedView {
  const buffer = new FrameBuffer(input.size.width, input.size.height);
  const hitmap: HitEntry[] = [];
  const addHit = (rect: Rect, action: UiAction): void => {
    if (rect.width > 0 && rect.height > 0) hitmap.push({ rect, action });
  };

  paintHeader(buffer, input, addHit);
  const main = regionOf(input.regions, 'main');
  const sidebar = regionOf(input.regions, 'sidebar');
  const drawer = regionOf(input.regions, 'drawer');

  if (main) paintMain(buffer, main, input, addHit);
  // Шторка — поверх центра (тот же порядок, что оверлей в макете): рисуется после main.
  // Её coarse-hit — ДО строк: hitmap читается последним совпадением, строка всегда
  // конкретнее своей области.
  if (drawer && input.ui.drawer) {
    addHit(drawer, { type: 'focusRegion', region: 'projects' });
    paintSidebar(buffer, drawer, input, addHit);
  } else if (sidebar) {
    addHit(sidebar, { type: 'focusRegion', region: 'projects' });
    paintSidebar(buffer, sidebar, input, addHit);
  }
  paintStatus(buffer, input);
  paintComposer(buffer, input, addHit);

  // Модальные оверлеи — поверх всего: поиск и справка занимают центр; клик по их
  // строкам — действие, клик по их фону — закрыть.
  if (input.ui.modal === 'search' && input.search) paintSearchOverlay(buffer, input, addHit);
  if (input.ui.modal === 'help' && input.help) paintHelpOverlay(buffer, input.size, input.help);

  return { frame: buffer.snapshot(), hitmap };
}

type AddHit = (rect: Rect, action: UiAction) => void;

/**
 * Диапазон секции в hitmap: заголовок + строки + индикатор. Добавляется ДО строк:
 * lastHit на строке — сама строка (её hit добавлен позже), на заголовке и индикаторе —
 * секция. Высота — ровно та, что разметит рисование этой секции: то же число строк
 * и то же условие индикатора (indicatorText пуст только при пустом списке или
 * нулевом окне).
 */
function addSectionSpan(
  area: Rect,
  y: number,
  total: number,
  budget: number,
  withIndicator: boolean,
  id: SectionId,
  addHit: AddHit,
): void {
  const shown = budget > 0 ? Math.min(total, budget) : 0;
  const height = 1 + shown + (withIndicator && total > 0 && budget > 0 ? 1 : 0);
  addHit({ id: area.id, x: area.x, y, width: area.width, height }, { type: 'section', id });
}

function paintHeader(buffer: FrameBuffer, input: ViewInput, addHit: AddHit): void {
  const header = regionOf(input.regions, 'header');
  if (!header || header.height <= 0) return;
  const y = header.y;
  const narrow = regionOf(input.regions, 'drawer') !== undefined;
  let x = header.x;

  if (narrow) {
    const glyph = '☰';
    buffer.paintText({ id: 'header', x, y, width: 1, height: 1 }, glyph);
    addHit({ id: 'header', x, y, width: 1, height: 1 }, { type: 'toggleDrawer' });
    x += 1;
  }

  const brand = 'aih';
  buffer.paintText({ id: 'header', x, y, width: brand.length, height: 1 }, brand);
  x += brand.length + 1;

  // Правые кнопки считаются от правого края: их координаты — те, что вернёт hitmap.
  const queueLabel = `Очередь · ${input.session.pending.length}`;
  const searchLabel = 'Поиск · Ctrl+K';
  const helpLabel = '?';
  const rightParts: Array<{ text: string; action: UiAction }> = [
    { text: searchLabel, action: { type: 'searchOpen' } },
    { text: queueLabel, action: { type: 'queueOpen' } },
    { text: helpLabel, action: { type: 'helpOpen' } },
  ];
  let rightX = header.x + header.width;
  const laidOut: Array<{ text: string; x: number; action: UiAction }> = [];
  for (const part of rightParts.slice().reverse()) {
    rightX -= part.text.length;
    laidOut.unshift({ ...part, x: rightX });
    rightX -= 1; // разделитель
  }
  for (const part of laidOut) {
    buffer.paintText({ id: 'header', x: part.x, y, width: part.text.length, height: 1 }, part.text);
    addHit({ id: 'header', x: part.x, y, width: part.text.length, height: 1 }, part.action);
  }

  // Breadcrumb занимает то, что осталось между брендом и правыми кнопками.
  const breadcrumbEnd = laidOut.length > 0 ? laidOut[0]!.x - 1 : header.x + header.width;
  const breadcrumb = input.context.chatName
    ? `${input.context.projectName} / ${input.context.chatName}`
    : input.context.projectName !== ''
      ? input.context.projectName
      : 'AI Home · выбор контекста';
  if (breadcrumbEnd > x) {
    buffer.paintText({ id: 'header', x, y, width: breadcrumbEnd - x, height: 1 }, breadcrumb);
  }
}

function paintSidebar(buffer: FrameBuffer, area: Rect, input: ViewInput, addHit: AddHit): void {
  const budgets = sidebarBudgets(area.height);
  let y = area.y;

  // Строка фильтра: метка + набранное (пустая — placeholder макета).
  const filterText = input.ui.filter.length > 0 ? `Фильтр · Ctrl+F: ${input.ui.filter}` : 'Фильтр · Ctrl+F: проект или чат';
  buffer.paintText({ id: area.id, x: area.x, y, width: area.width, height: 1 }, filterText);
  addHit({ id: area.id, x: area.x, y, width: area.width, height: 1 }, { type: 'filterOpen' });
  y += 1;

  y = paintProjectsSection(buffer, area, y, input, budgets.projects, addHit);
  y = paintRecentSection(buffer, area, y, input, budgets.recent, addHit);
  paintChatsSection(buffer, area, y, input, budgets.chats, addHit);
}

function sectionHeader(buffer: FrameBuffer, area: Rect, y: number, title: string, extra: string, addHit: AddHit, action?: UiAction): void {
  const head = `▸ ${title}${extra.length > 0 ? ` ${extra}` : ''}`;
  buffer.paintText({ id: area.id, x: area.x, y, width: area.width, height: 1 }, head);
  if (action) addHit({ id: area.id, x: area.x, y, width: Math.min(area.width, cellWidth(head)), height: 1 }, action);
}

function paintProjectsSection(
  buffer: FrameBuffer,
  area: Rect,
  y: number,
  input: ViewInput,
  budget: number,
  addHit: AddHit,
): number {
  const rows = input.projects;
  addSectionSpan(area, y, rows.length, budget, true, 'projects', addHit);
  sectionHeader(buffer, area, y, 'Проекты', String(Math.max(0, rows.length - 1)), addHit);
  y += 1;
  if (budget <= 0) return y;
  const selected = input.ui.selectedId.projects;
  const at = selected === null ? -1 : rows.findIndex((row) => row.id === selected);
  const start = windowStartFor(rows.length, at, budget);
  for (let position = start; position < rows.length && position < start + budget; position += 1) {
    const row = rows[position]!;
    const isSel = row.id === selected;
    const glyph = isSel ? '▸' : row.glyph;
    const line = `${glyph} ${row.name} ${row.count}`;
    buffer.paintText({ id: area.id, x: area.x, y, width: area.width, height: 1 }, line);
    addHit({ id: area.id, x: area.x, y, width: area.width, height: 1 }, { type: 'openProject', id: row.id });
    y += 1;
  }
  const indicator = indicatorText(rows.length, start, budget);
  if (indicator.length > 0) {
    buffer.paintText({ id: area.id, x: area.x, y, width: area.width, height: 1 }, indicator);
    y += 1;
  }
  return y;
}

function paintRecentSection(
  buffer: FrameBuffer,
  area: Rect,
  y: number,
  input: ViewInput,
  budget: number,
  addHit: AddHit,
): number {
  const rows = input.recent;
  addSectionSpan(area, y, rows.length, budget, false, 'recent', addHit);
  sectionHeader(buffer, area, y, 'Недавние', String(rows.length), addHit);
  y += 1;
  if (budget <= 0) return y;
  const selected = input.ui.selectedId.recent;
  const at = selected === null ? -1 : rows.findIndex((row) => row.chatId === selected);
  const start = windowStartFor(rows.length, at, budget);
  for (let position = start; position < rows.length && position < start + budget; position += 1) {
    const row = rows[position]!;
    const glyph = row.chatId === selected ? '▸' : '›';
    const line = `${glyph} ${row.chatName} ${row.projectName}`;
    buffer.paintText({ id: area.id, x: area.x, y, width: area.width, height: 1 }, line);
    addHit({ id: area.id, x: area.x, y, width: area.width, height: 1 }, { type: 'openRecent', chatId: row.chatId, projectId: row.projectId });
    y += 1;
  }
  return y;
}

function paintChatsSection(
  buffer: FrameBuffer,
  area: Rect,
  y: number,
  input: ViewInput,
  budget: number,
  addHit: AddHit,
): void {
  const rows = input.chats;
  addSectionSpan(area, y, rows.length, budget, true, 'chats', addHit);
  const head = '▸ Чаты ＋';
  buffer.paintText({ id: area.id, x: area.x, y, width: area.width, height: 1 }, head);
  // Кнопка ＋ — на своём месте в конце заголовка: её координата — тот же расчёт, что и текста.
  const plusX = area.x + Math.min(area.width - 2, cellWidth('▸ Чаты'));
  addHit({ id: area.id, x: plusX, y, width: 2, height: 1 }, { type: 'newChat' });
  y += 1;
  if (budget <= 0) return;
  if (rows.length === 0) {
    // Пустой список не молчит: строки пустых состояний — из макета.
    const empty = input.context.projectName === ''
      ? EMPTY_NO_PROJECT
      : input.ui.filter.length > 0 ? `${EMPTY_FILTERED} [Очистить фильтр]` : EMPTY_NO_CHATS;
    buffer.paintText({ id: area.id, x: area.x, y, width: area.width, height: 1 }, empty);
    return;
  }
  const selected = input.ui.selectedId.chats;
  const at = selected === null ? -1 : rows.findIndex((row) => row.id === selected);
  const start = windowStartFor(rows.length, at, budget);
  for (let position = start; position < rows.length && position < start + budget; position += 1) {
    const row = rows[position]!;
    const glyph = row.id === selected ? '▸' : '›';
    const line = `${glyph} ${row.name} ${row.timeText}`;
    buffer.paintText({ id: area.id, x: area.x, y, width: area.width, height: 1 }, line);
    addHit({ id: area.id, x: area.x, y, width: area.width, height: 1 }, { type: 'openChat', id: row.id });
    y += 1;
  }
  const indicator = indicatorText(rows.length, start, budget);
  if (indicator.length > 0) {
    buffer.paintText({ id: area.id, x: area.x, y, width: area.width, height: 1 }, indicator);
  }
}

/** Начало окна при выбранной позиции (та же математика, что follow() в ListNavigator). */
function windowStartFor(total: number, selectedIndex: number, windowSize: number): number {
  if (total === 0 || windowSize <= 0) return 0;
  const at = selectedIndex < 0 ? 0 : selectedIndex;
  let start = 0;
  if (at >= windowSize) start = at - windowSize + 1;
  return Math.max(0, Math.min(start, total - windowSize));
}

function paintMain(buffer: FrameBuffer, main: Rect, input: ViewInput, addHit: AddHit): void {
  if (main.height <= 0) return;
  let y = main.y;

  // Titlebar: имя открытого чата или заголовок режима + badge состояния.
  const title = input.context.chatName ?? (input.projects.length > 1 ? 'Проекты' : 'AI Home');
  const badge = badgeOf(input);
  const titleWidth = Math.max(0, main.width - badge.length - 1);
  buffer.paintText({ id: 'main', x: main.x, y, width: titleWidth, height: 1 }, title);
  buffer.paintText({ id: 'main', x: main.x + main.width - badge.length, y, width: badge.length, height: 1 }, badge);
  y += 1;

  // Permission-панель — над лентой, ровно когда есть ожидающий запрос.
  if (input.session.permissionCount > 0) {
    y = paintPermissionPanel(buffer, main, y, input, addHit);
  }

  // Лента занимает main до его нижнего края: composer и status — свои области ниже.
  const feedRect: Rect = { id: 'main', x: main.x, y, width: main.width, height: Math.max(0, main.y + main.height - y) };
  paintFeed(buffer, feedRect, input, addHit);
}

function paintPermissionPanel(
  buffer: FrameBuffer,
  main: Rect,
  y: number,
  input: ViewInput,
  addHit: AddHit,
): number {
  if (main.height - y < 4) return y; // нет места — панель не рисуется, запрос остаётся в status
  buffer.paintText({ id: 'main', x: main.x, y, width: main.width, height: 1 }, 'Разрешить инструмент один раз?');
  y += 1;
  buffer.paintText({ id: 'main', x: main.x, y, width: main.width, height: 1 }, '1 или y — разрешить · 3, n или Enter — отклонить');
  y += 1;
  const allowLabel = '[y · Разрешить]';
  const denyLabel = '[n · Отклонить]';
  buffer.paintText({ id: 'main', x: main.x, y, width: allowLabel.length, height: 1 }, allowLabel);
  addHit({ id: 'main', x: main.x, y, width: allowLabel.length, height: 1 }, { type: 'allowPermission' });
  buffer.paintText({ id: 'main', x: main.x + allowLabel.length + 1, y, width: denyLabel.length, height: 1 }, denyLabel);
  addHit({ id: 'main', x: main.x + allowLabel.length + 1, y, width: denyLabel.length, height: 1 }, { type: 'denyPermission' });
  y += 1;
  return y;
}

function paintFeed(buffer: FrameBuffer, feedRect: Rect, input: ViewInput, addHit: AddHit): void {
  if (feedRect.height <= 0) return;
  // Стартовое замечание — первой строкой перед лентой, в той же форме, что error-строка
  // ленты («! …»): экран после отказа каталога не молчит и не падает — он говорит причину.
  const display = feedDisplayLines(input.notice, input.session, feedRect.width);
  const shown = feedWindow(display, input.ui.scroll, feedRect.height);
  const startY = feedRect.y + (feedRect.height - shown.length);
  for (let index = 0; index < shown.length; index += 1) {
    buffer.paintText({ id: 'main', x: feedRect.x, y: startY + index, width: feedRect.width, height: 1 }, shown[index]!);
  }
  // Вся лента — интерактивная область прокрутки; клик по ней фокус не переводит в список.
  addHit(feedRect, { type: 'focusRegion', region: 'feed' });
}

/**
 * Окно ленты: строки конца с отступом scroll от нижнего края. Возвращается наружу —
 * по нему app ограничивает прокрутку; второй копии ленты в состоянии экрана нет.
 */
export function feedWindow(lines: readonly string[], scroll: number, height: number): string[] {
  if (height <= 0 || lines.length === 0) return [];
  const offset = Math.max(0, Math.min(scroll, Math.max(0, lines.length - 1)));
  const end = Math.max(1, lines.length - offset);
  const start = Math.max(0, end - height);
  return lines.slice(start, end);
}

function paintStatus(buffer: FrameBuffer, input: ViewInput): void {
  const status = regionOf(input.regions, 'status');
  if (!status || status.height <= 0) return;
  const sizeLabel = `${input.size.width}×${input.size.height}`;
  const helpLabel = '? справка';
  const text = statusTextOf(input);
  buffer.paintText({ id: 'status', x: status.x, y: status.y, width: status.width, height: 1 }, text);
  // Правые метки — от правого края; текст статуса обрезается до них.
  const metaStart = status.x + status.width - helpLabel.length - 1 - sizeLabel.length - 1;
  if (metaStart > status.x) {
    buffer.paintText({ id: 'status', x: metaStart, y: status.y, width: sizeLabel.length, height: 1 }, sizeLabel);
    buffer.paintText({ id: 'status', x: status.x + status.width - helpLabel.length, y: status.y, width: helpLabel.length, height: 1 }, helpLabel);
  }
}

function paintComposer(buffer: FrameBuffer, input: ViewInput, addHit: AddHit): void {
  const composer = regionOf(input.regions, 'composer');
  if (!composer || composer.height <= 0) return;
  const { label, body, right } = composerTextsOf(input);
  buffer.paintText({ id: 'composer', x: composer.x, y: composer.y, width: label.length, height: 1 }, label);
  const bodyX = composer.x + label.length + 1;
  const bodyWidth = Math.max(0, composer.width - label.length - 1 - right.length - 1);
  buffer.paintText({ id: 'composer', x: bodyX, y: composer.y, width: bodyWidth, height: 1 }, body);
  buffer.paintText({ id: 'composer', x: composer.x + composer.width - right.length, y: composer.y, width: right.length, height: 1 }, right);
  // Кнопка справа — действие той же клавиши (Enter/y-n/Esc); её Rect — ровно её текст.
  const buttonAction: UiAction = right === '[y/n]'
    ? { type: 'allowPermission' }
    : right === '[Esc]'
      ? { type: 'closeModal' }
      : { type: 'submitDraft' };
  addHit({ id: 'composer', x: composer.x + composer.width - right.length, y: composer.y, width: right.length, height: 1 }, buttonAction);
  addHit({ id: 'composer', x: composer.x, y: composer.y, width: composer.width - right.length - 1, height: 1 }, { type: 'focusRegion', region: 'composer' });
}

function paintSearchOverlay(buffer: FrameBuffer, input: ViewInput, addHit: AddHit): void {
  const main = regionOf(input.regions, 'main') ?? { id: 'main', x: 0, y: 1, width: input.size.width, height: Math.max(0, input.size.height - 3) };
  if (main.height <= 2) return;
  const search = input.search!;
  let y = main.y;
  buffer.paintText({ id: 'main', x: main.x, y, width: main.width, height: 1 }, 'Поиск чата по всем проектам');
  y += 1;
  buffer.paintText({ id: 'main', x: main.x, y, width: main.width, height: 1 }, `Имя чата или его часть: ${search.query}`);
  y += 1;
  const rowsHeight = main.height - 3;
  const rows = search.rows.slice(0, Math.max(0, rowsHeight));
  for (const row of rows) {
    const line = `› ${row.name} · ${row.scopeName}`;
    buffer.paintText({ id: 'main', x: main.x, y, width: main.width, height: 1 }, line);
    addHit({ id: 'main', x: main.x, y, width: main.width, height: 1 }, { type: 'searchPick', chatId: row.chatId });
    y += 1;
  }
  if (rows.length === 0) {
    const empty = search.query.length > 0 ? `По «${search.query}» чатов нет.` : 'Чатов нет.';
    buffer.paintText({ id: 'main', x: main.x, y, width: main.width, height: 1 }, empty);
    y += 1;
  }
  const progress = search.complete
    ? '↑↓ — выбор · Enter — открыть · Esc — закрыть'
    : `загружено ${search.scopesLoaded} из ${search.scopesTotal} · ↑↓ — выбор · Enter — открыть · Esc — закрыть`;
  buffer.paintText({ id: 'main', x: main.x, y, width: main.width, height: 1 }, progress);
}

function paintHelpOverlay(buffer: FrameBuffer, size: Size, help: readonly string[]): void {
  // Справка занимает центр: строки formatHelpLines уже отформатированы реестром.
  const top = 1;
  const height = Math.max(0, size.height - 3);
  for (let index = 0; index < Math.min(help.length, height); index += 1) {
    buffer.paintText({ id: 'main', x: 0, y: top + index, width: size.width, height: 1 }, help[index]!);
  }
}

/** Пустые состояния списков — строки макета (пустой список не молчит). */
export const EMPTY_FILTERED = 'Ничего не найдено.';
export const EMPTY_NO_PROJECT = 'Сначала выберите проект.';
export const EMPTY_NO_CHATS = 'В проекте пока нет чатов.';
