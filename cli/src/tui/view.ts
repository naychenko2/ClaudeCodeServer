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
import { EMPTY_HISTORY_HINT, EMPTY_HISTORY_NOTICE, PERSONAL_LABEL, PERSONAL_NAME } from '../terminal/commands.ts';
import type { RendererStyle } from '../terminal/renderer.ts';
import type { FocusRegion, ModalKind } from './focus.ts';
import { FrameBuffer, layoutDisplayLines, type Frame } from './frame.ts';
import { cellWidth, fitLine, graphemes } from './cells.ts';
import type { Rect, RegionId, Size } from './layout.ts';
import type { StyleId } from './palette.ts';
import { RECENT_LIMIT } from '../catalog/store.ts';

/**
 * Строка ленты с её ролью. Вид FeedLine определяет стиль (тот же раздел, что классы
 * .message/.event-line в макете); styleOfRenderer — единственный перевод стиля
 * презентера в стиль кадра: второго перевода тех же слов нет нигде.
 */
export type FeedRow = { text: string; style: StyleId };

const RENDERER_STYLE: Record<RendererStyle, StyleId> = {
  plain: 'default',
  muted: 'meta',
  error: 'danger',
  success: 'success',
  // Набранная и отправленная человеком строка (эхо команды, его реплика) — его собственная:
  // в макете реплика пользователя — .message.user (heading), а не служебный текст.
  command: 'heading',
  selected: 'selected',
};

function styleOfRenderer(style: RendererStyle): StyleId {
  return RENDERER_STYLE[style];
}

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
  /** Охват открытого/следующего поиска (Ctrl+G): текущий контекст либо все проекты. */
  searchScope: 'current' | 'global';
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

/** Отрезок сниппета: текст уже без разметки, match — совпавшая часть запроса. */
export type SearchSegment = { text: string; match: boolean };

/** Строка выдачи поиска: чат, его проект/дата и (при content-совпадении) фрагмент. */
export type SearchRow = {
  chatId: string;
  name: string;
  scopeName: string;
  dateText: string;
  /** Подсветка совпадения в названии: диапазон в UTF-16; null — совпадения в имени нет. */
  nameMatch: { start: number; end: number } | null;
  /** Фрагмент найденного сообщения; null — чат найден только по названию. */
  snippet: readonly SearchSegment[] | null;
};

export type SearchSnapshot = {
  query: string;
  scope: 'current' | 'global';
  /** «AI Home» либо «все проекты» — заголовок оверлея. */
  scopeTitle: string;
  rows: readonly SearchRow[];
  /** Видимое окно выдачи (ListNavigator.visibleIds) — рендер не пересчитывает страницы. */
  visibleIds: readonly string[];
  selectedId: string | null;
  complete: boolean;
  indexState: string | null;
  contentSearched: boolean;
  loading: boolean;
  /** «Неполные результаты»/отказ сервера; null — выдача полная и без замечаний. */
  notice: string | null;
  scopesLoaded: number;
  scopesTotal: number;
  /** true — показан мгновенный title-fallback каталога, не ответ сервера. */
  usedFallback: boolean;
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
  | { type: 'scopeToggle' }
  /** Кнопка «Очистить фильтр» пустого списка: снять набранный фильтр. */
  | { type: 'clearFilter' }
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
 * Служебные строки сайдбара, которые не относятся ни к одному списку: строки поиска
 * и его охвата (CS-6, макет chat-search), строка фильтра, три заголовка секций и два
 * индикатора страниц (проектов и чатов). Резервировать их обязано целиком: при резерве
 * 4 (прежнем) последние две строки любой полной загрузки выезжали за нижний край
 * области — в строку status и в композер, и их текст оставался наложенным поверх
 * чужого (blocker B2: «1–22 из 336 · стр 1/16 · PgDn» в строке композера).
 *
 * Индикатор рисует только непустой список с ненулевым окном, поэтому при нулевом окне
 * чатов его строки нет: нижняя граница там — 7 (поиск, охват, фильтр, три заголовка,
 * индикатор проектов), а не 8. Порог выбран так, что при любом содержимом сайдбара
 * его строки не выходят за нижний край: 6 служебных строк + не больше двух индикаторов.
 */
const SIDEBAR_SERVICE_ROWS = 8;
const SIDEBAR_SERVICE_ROWS_NO_CHAT_INDICATOR = 7;

/**
 * Высота окна каждого списка сайдбара (тот же расчёт, что ставит windowSize у
 * ListNavigator: один алгоритм на рендер и на выбор, две версии разъехались бы
 * на первом же resize).
 */
export function sidebarBudgets(innerHeight: number): { projects: number; recent: number; chats: number } {
  const withChatIndicator = divideSidebar(innerHeight, SIDEBAR_SERVICE_ROWS);
  if (withChatIndicator.chats > 0) return withChatIndicator;
  // Фолбэк допустим только если и при нём окна чатов нет: иначе индикатор чатов всё
  // равно был бы нарисован — ровно той строкой, которой на резерв и не хватило бы.
  const withoutChatIndicator = divideSidebar(innerHeight, SIDEBAR_SERVICE_ROWS_NO_CHAT_INDICATOR);
  return withoutChatIndicator.chats > 0 ? withChatIndicator : withoutChatIndicator;
}

function divideSidebar(innerHeight: number, serviceRows: number): { projects: number; recent: number; chats: number } {
  const free = innerHeight - serviceRows;
  if (free <= 0) return { projects: 0, recent: 0, chats: 0 };
  const projects = Math.min(8, free);
  const afterProjects = free - projects;
  // Последняя строка свободного места — «Недавним»; остаток — чатам. Так на низком
  // экране (80×24) окно чатов не схлопывается в ноль из-за двух новых строк поиска:
  // список чатов остаётся, хоть и в одну строку, и его индикатор страницы — тоже.
  const recent = Math.min(RECENT_LIMIT, Math.min(3, Math.max(0, afterProjects - (afterProjects > 0 ? 1 : 0))));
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

/**
 * Индикатор страницы списка — ровно формат макета и ровно то окно, которое рисуется:
 * окно — страница (начало кратно размеру окна, как state.pages в ide-minimal), поэтому
 * from/to и «стр p/q» считаются от того же windowStart, что и строки списка над ним.
 * Прежняя пара «окно за выбором + страница от windowStart» врала после первого же PgDn (M1).
 */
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
 *
 * Строка несёт стиль (CLI-TUI-11): роль берётся из вида FeedLine, а не угадывается по
 * тексту — тот же раздел, что .message / .event-line(.success/.warning/.error) в макете.
 * Ответ модели и реплика человека — терминальные цвета пользователя ('default'): ленту
 * цвет не перекрашивает, окрашено только то, что различить обязано (отказ, событие хода).
 */
export function feedLinesOfSnapshot(session: SessionSnapshot): FeedRow[] {
  const lines: FeedRow[] = [];
  let streamText = '';
  let streamOpen = false;
  const flushStream = (): void => {
    if (streamText.length === 0) return;
    lines.push({ text: streamOpen ? `${streamText}▌` : streamText, style: 'default' });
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
        if (line.text.length > 0) lines.push({ text: line.text, style: styleOfRenderer(line.style) });
        break;
      case 'error':
        flushStream();
        if (line.text.length > 0) lines.push({ text: `! ${line.text}`, style: 'danger' });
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
          lines.push({ text: streamText, style: 'default' });
          streamText = '';
        }
        if (line.text.length > 0) lines.push({ text: line.text, style: styleOfRenderer(line.style) });
        break;
    }
  }
  flushStream();
  if (lines.length === 0 && session.sessionId !== null && !session.streaming) {
    lines.push({ text: EMPTY_HISTORY, style: 'meta' });
  }
  return lines;
}

/**
 * Display-строки ленты: логические строки снимника → layoutDisplayLines с шириной ленты.
 * Единая раскладка ленты: по ней рисует paintFeed и считает границы прокрутки app — окно
 * и колесо работают по одним строкам, второй копии раскладки нет.
 * Раскладка стиля не меняет: все display-строки одной логической строки — её роль.
 */
export function feedDisplayLines(notice: string | null, session: SessionSnapshot, width: number): FeedRow[] {
  const rows: FeedRow[] =
    notice !== null && notice.length > 0 ? [{ text: `! ${notice}`, style: 'danger' }, ...feedLinesOfSnapshot(session)] : feedLinesOfSnapshot(session);
  const out: FeedRow[] = [];
  for (const row of rows) {
    for (const text of layoutDisplayLines([row.text], width)) out.push({ text, style: row.style });
  }
  return out;
}

/**
 * Badge titlebar'а открытого чата. Пустого чата нет — нет и titlebar'а (центр говорит
 * стартовое состояние), и «[выбор]» висящего элемента не остаётся: на экране 116×30 он
 * читался как второй заголовок у правого края (скриншот).
 */
function badgeOf(input: ViewInput): string {
  if (input.session.permissionCount > 0) return '[нужно решение]';
  if (input.busy) return '[работает]';
  if (input.context.chatName !== null) return '[готов]';
  return '';
}

/**
 * Цвет badge — тот же смысл, что .statusbar[data-kind] в макете: ждущее решение и
 * живой ход — предупреждающий, готовый чат — успешный, выбор — служебный.
 */
function badgeStyleOf(input: ViewInput): StyleId {
  if (input.session.permissionCount > 0 || input.busy) return 'warning';
  if (input.context.chatName !== null) return 'success';
  return 'meta';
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

/** Цвет статуса — тот же смысл, что .statusbar[data-kind] в образце: живой ход и ожидание
 * решения — предупреждающий, остальное — служебный текст. */
function statusStyleOf(input: ViewInput): StyleId {
  if (input.session.permissionCount > 0 || input.busy) return 'warning';
  return 'meta';
}

/**
 * Композер: метка, черновик с маркером курсора, кнопки состояния.
 * Кнопки — те же два действия, что клавиши: справа — текущее (Enter/y-n/очередь),
 * слева — Esc (тот же closeModal, что клавиша Esc). В макете их две, и обе — кнопки,
 * а не только одна «[Enter]».
 */
function composerTextsOf(input: ViewInput): { label: string; body: string; left: string; right: string } {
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
  // Левая кнопка — Esc (закрыть верхний слой). Там, где правая кнопка уже есть Esc
  // (поиск, фильтр), второй такой же кнопки нет: две одинаковые кнопки на одной строке
  // были бы украшением, а не действием.
  return { label, body, left: right === '[Esc]' ? '' : '[Esc]', right };
}

/** Построить кадр и hitmap. Чистая функция: вход не меняется, состояние не держится. */
export function renderApp(input: ViewInput): RenderedView {
  const buffer = new FrameBuffer(input.size.width, input.size.height);
  const hitmap: HitEntry[] = [];
  const addHit = (rect: Rect, action: UiAction): void => {
    if (rect.width > 0 && rect.height > 0) hitmap.push({ rect, action });
  };

  paintHeader(buffer, input, addHit);
  // Разделительные линии — по позиции из layout (тот же массив Rect, что у клика):
  // под шапкой и перед нижним блоком. Их нет только там, где layout не дал им строки.
  for (const id of ['ruleTop', 'ruleBottom'] as const) {
    const rule = regionOf(input.regions, id);
    if (rule && rule.height > 0) buffer.paintText(rule, '─'.repeat(rule.width), 'divider');
  }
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
  // Оверлей справки — по той же геометрии, что оверлей поиска: ровно содержимое центра
  // (main) на всю ширину экрана. Шапка, верхняя линия, строка статуса и композер — вне
  // него: обвязка экрана не затирается модальным слоем.
  if (input.ui.modal === 'help' && input.help && main) paintHelpOverlay(buffer, main, input.size, input.help);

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
    buffer.paintText({ id: 'header', x, y, width: 1, height: 1 }, glyph, 'heading');
    addHit({ id: 'header', x, y, width: 1, height: 1 }, { type: 'toggleDrawer' });
    x += 1;
  }

  const brand = 'aih';
  buffer.paintText({ id: 'header', x, y, width: brand.length, height: 1 }, brand, 'heading');
  x += cellWidth(brand) + 1;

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
  const laidOut: Array<{ text: string; x: number; width: number; action: UiAction }> = [];
  for (const part of rightParts.slice().reverse()) {
    const width = cellWidth(part.text);
    rightX -= width;
    laidOut.unshift({ ...part, x: rightX, width });
    rightX -= 1; // разделитель
  }
  for (const part of laidOut) {
    buffer.paintText({ id: 'header', x: part.x, y, width: part.width, height: 1 }, part.text, 'heading');
    addHit({ id: 'header', x: part.x, y, width: part.width, height: 1 }, part.action);
  }

  // Breadcrumb занимает то, что осталось между брендом и правыми кнопками: он служебный
  // текст, а не заголовок — приглушённым он и в макете (text-secondary).
  const breadcrumbEnd = laidOut.length > 0 ? laidOut[0]!.x - 1 : header.x + header.width;
  const breadcrumb = input.context.chatName
    ? `${input.context.projectName} / ${input.context.chatName}`
    : input.context.projectName !== ''
      ? input.context.projectName
      : 'AI Home · выбор контекста';
  if (breadcrumbEnd > x) {
    buffer.paintText({ id: 'header', x, y, width: breadcrumbEnd - x, height: 1 }, breadcrumb, 'meta');
  }
}

function paintSidebar(buffer: FrameBuffer, area: Rect, input: ViewInput, addHit: AddHit): void {
  const budgets = sidebarBudgets(area.height);
  let y = area.y;

  // Строка поиска (CS-6, макет chat-search): та же форма, что у фильтра — метка,
  // набранное либо placeholder, каретка при открытом слое. Клик открывает поиск.
  const searchLabel = 'Поиск · Ctrl+K: ';
  const searchLabelWidth = cellWidth(searchLabel);
  buffer.paintText({ id: area.id, x: area.x, y, width: Math.min(area.width, searchLabelWidth), height: 1 }, searchLabel, 'meta');
  const searchValueWidth = Math.max(0, area.width - searchLabelWidth);
  if (searchValueWidth > 0) {
    if (input.ui.search.length > 0) {
      const caret = input.ui.modal === 'search' ? '▏' : '';
      buffer.paintText(
        { id: area.id, x: area.x + searchLabelWidth, y, width: searchValueWidth, height: 1 },
        `${input.ui.search}${caret}`,
        'primary',
      );
    } else if (searchValueWidth >= cellWidth(SEARCH_PLACEHOLDER)) {
      buffer.paintText(
        { id: area.id, x: area.x + searchLabelWidth, y, width: searchValueWidth, height: 1 },
        SEARCH_PLACEHOLDER,
        'muted',
      );
    }
  }
  addHit({ id: area.id, x: area.x, y, width: area.width, height: 1 }, { type: 'searchOpen' });
  y += 1;

  // Строка охвата: тихий индикатор, без акцентных заливок (макет: «AI Home · Ctrl+G → все»).
  const scopeText = scopeLine(input);
  buffer.paintText({ id: area.id, x: area.x, y, width: area.width, height: 1 }, scopeText, 'meta');
  addHit({ id: area.id, x: area.x, y, width: area.width, height: 1 }, { type: 'scopeToggle' });
  y += 1;

  // Строка фильтра: метка — служебный текст ('meta'), набранное — то, что написал
  // человек ('primary'); пустой placeholder — приглушённая подсказка ('muted'), а не
  // содержание. Одна строка, тот же порядок, что .search-box label + input в макете.
  const label = 'Фильтр · Ctrl+F: ';
  const labelWidth = cellWidth(label);
  buffer.paintText({ id: area.id, x: area.x, y, width: labelWidth, height: 1 }, label, 'meta');
  const valueWidth = Math.max(0, area.width - labelWidth);
  const placeholder = 'проект или чат';
  if (valueWidth > 0) {
    // Набранное человеком читается всегда (обрезанное — с «…»). Placeholder — только
    // целиком: обрезанная подсказка («проект и…») шумит вместо того, чтобы подсказывать,
    // и в образце её нет вовсе.
    if (input.ui.filter.length > 0) {
      buffer.paintText({ id: area.id, x: area.x + labelWidth, y, width: valueWidth, height: 1 }, input.ui.filter, 'primary');
    } else if (valueWidth >= cellWidth(placeholder)) {
      buffer.paintText({ id: area.id, x: area.x + labelWidth, y, width: valueWidth, height: 1 }, placeholder, 'muted');
    }
  }
  addHit({ id: area.id, x: area.x, y, width: area.width, height: 1 }, { type: 'filterOpen' });
  y += 1;

  y = paintProjectsSection(buffer, area, y, input, budgets.projects, addHit);
  y = paintRecentSection(buffer, area, y, input, budgets.recent, addHit);
  paintChatsSection(buffer, area, y, input, budgets.chats, addHit);
}

/**
 * Заголовок секции: маркер и имя — слева ('heading'), счётчик — отдельным элементом
 * у правого края, приглушённым (count-badge в макете). Приклеенный к имени тем же
 * текстом он читался как часть имени (п.8).
 */
function sectionHeader(buffer: FrameBuffer, area: Rect, y: number, title: string, count: string, addHit: AddHit, action?: UiAction): void {
  const head = `▸ ${title}`;
  const headWidth = cellWidth(head);
  buffer.paintText({ id: area.id, x: area.x, y, width: Math.min(area.width, headWidth), height: 1 }, head, 'heading');
  const countWidth = cellWidth(count);
  if (count.length > 0 && countWidth > 0 && area.width > headWidth + 1 + countWidth) {
    buffer.paintText({ id: area.id, x: area.x + area.width - countWidth, y, width: countWidth, height: 1 }, count, 'meta');
  }
  if (action) addHit({ id: area.id, x: area.x, y, width: Math.min(area.width, headWidth), height: 1 }, action);
}

/** Колонка глифа строки списка — 2 ячейки, как .item-glyph в образце. */
const GLYPH_COLUMN = 2;

/** Placeholder строки поиска (макет chat-search): подсказка, а не содержание. */
const SEARCH_PLACEHOLDER = 'название или фраза';

/** Тихий индикатор охвата поиска: текущий контекст либо все проекты плюс обратное действие. */
function scopeLine(input: ViewInput): string {
  if (input.ui.searchScope === 'global') return 'Все проекты · Ctrl+G → проект';
  const scopeName = input.context.projectName === PERSONAL_LABEL
    ? PERSONAL_NAME
    : input.context.projectName !== ''
      ? input.context.projectName
      : 'AI Home';
  return `${scopeName} · Ctrl+G → все`;
}

/**
 * Строка списка по образцу: глиф (2 ячейки) | имя | meta у правого края отдельной
 * колонкой ('meta', приглушённой). В образце meta — отдельный элемент справа
 * (.item-meta); слитно с именем тем же цветом она читалась как часть имени (п.12).
 * Выбранная строка — заливка на всю ширину ('selected'), её глиф — ▸ (тот же
 * `selected ? '▸' : glyph`, что в образце), её meta — цвета строки (тот же
 * .list-item[aria-selected] .item-meta).
 */
function paintListRow(
  buffer: FrameBuffer,
  area: Rect,
  y: number,
  glyph: string,
  name: string,
  meta: string,
  selected: boolean,
  action: UiAction,
  addHit: AddHit,
): void {
  const metaFull = cellWidth(meta);
  // Meta остаётся только там, где после неё остаётся читаемое имя: при узкой области
  // теряется служебное число, а не имя строки.
  const metaWidth = meta.length > 0 && area.width >= GLYPH_COLUMN + 4 + metaFull ? metaFull : 0;
  // Meta — у правого края области, как счётчик своей секции. Тело строки доходит до
  // неё вплотную: незаписанная пробельная ячейка-зазор несёт 'default' и рвёт заливку
  // выбранной строки пополам (скриншот 116×30: «Мышь в терминале» залит, «Личное» —
  // нет). Разделитель между именем и meta — padding тела (fitLine), а не дыра в фоне.
  const metaX = area.x + area.width - metaWidth;
  const bodyWidth = metaWidth > 0 ? metaX - area.x : area.width;
  const style: StyleId = selected ? 'selected' : 'default';
  // fitLine — строка ровно на ширину тела: пробелы несут тот же стиль, и заливка
  // выбранной строки закрывает её целиком, а не только её текст.
  buffer.paintText(
    { id: area.id, x: area.x, y, width: bodyWidth, height: 1 },
    fitLine(`${fitLine(glyph, GLYPH_COLUMN)} ${name}`, bodyWidth),
    style,
  );
  if (metaWidth > 0) {
    buffer.paintText(
      { id: area.id, x: metaX, y, width: metaWidth, height: 1 },
      meta,
      selected ? 'selected' : 'meta',
    );
  }
  addHit({ id: area.id, x: area.x, y, width: area.width, height: 1 }, action);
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
    paintListRow(buffer, area, y, isSel ? '▸' : row.glyph, row.name, String(row.count), isSel, { type: 'openProject', id: row.id }, addHit);
    y += 1;
  }
  // Строка индикатора занимает место ровно когда она нарисована — тот же счёт, что у
  // addSectionSpan (пустой список не оставляет пустой строки).
  return y + (paintIndicator(buffer, area, y, rows.length, start, budget) ? 1 : 0);
}

/** Индикатор страницы — служебная строка своей секции ('meta', приглушённая). */
function paintIndicator(buffer: FrameBuffer, area: Rect, y: number, total: number, start: number, budget: number): boolean {
  const indicator = indicatorText(total, start, budget);
  if (indicator.length === 0) return false;
  buffer.paintText({ id: area.id, x: area.x, y, width: area.width, height: 1 }, indicator, 'meta');
  return true;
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
    const isSel = row.chatId === selected;
    // Проект «недавнего» — его meta (в образце .recent-section .item-meta), а не часть имени.
    paintListRow(buffer, area, y, isSel ? '▸' : '›', row.chatName, row.projectName, isSel, { type: 'openRecent', chatId: row.chatId, projectId: row.projectId }, addHit);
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
  sectionHeader(buffer, area, y, 'Чаты', '', addHit);
  // Кнопка ＋ — сразу за заголовком, через разделитель: её координата — тот же расчёт,
  // что и текста (wide-глиф занимает две ячейки, поэтому и Rect, и hit — ширины 2).
  const plusX = area.x + Math.min(area.width - 2, cellWidth('▸ Чаты') + 1);
  buffer.paintText({ id: area.id, x: plusX, y, width: 2, height: 1 }, '＋', 'accent');
  addHit({ id: area.id, x: plusX, y, width: 2, height: 1 }, { type: 'newChat' });
  y += 1;
  if (budget <= 0) return;
  if (rows.length === 0) {
    // Пустой список не молчит: строки пустых состояний — из макета.
    const empty = input.context.projectName === ''
      ? EMPTY_NO_PROJECT
      : input.ui.filter.length > 0 ? EMPTY_FILTERED : EMPTY_NO_CHATS;
    buffer.paintText({ id: area.id, x: area.x, y, width: area.width, height: 1 }, empty, 'meta');
    if (input.ui.filter.length > 0) {
      // «Очистить фильтр» — отдельная кнопка со своим hit (в образце это button, а не
      // приклеенный к тексту текст): на той же строке с именем фильтра они не помещаются
      // ни в 32, ни в 26 колонок, поэтому — следующей строкой, если она есть.
      const button = '[Очистить фильтр]';
      const x = area.x;
      const yButton = y + 1;
      if (yButton < area.y + area.height) {
        buffer.paintText({ id: area.id, x, y: yButton, width: Math.min(area.width, cellWidth(button)), height: 1 }, button, 'accent');
        addHit({ id: area.id, x, y: yButton, width: Math.min(area.width, cellWidth(button)), height: 1 }, { type: 'clearFilter' });
      }
    }
    return;
  }
  const selected = input.ui.selectedId.chats;
  const at = selected === null ? -1 : rows.findIndex((row) => row.id === selected);
  const start = windowStartFor(rows.length, at, budget);
  for (let position = start; position < rows.length && position < start + budget; position += 1) {
    const row = rows[position]!;
    const isSel = row.id === selected;
    paintListRow(buffer, area, y, isSel ? '▸' : '›', row.name, row.timeText, isSel, { type: 'openChat', id: row.id }, addHit);
    y += 1;
  }
  paintIndicator(buffer, area, y, rows.length, start, budget);
}

/**
 * Начало окна при выбранной позиции (та же математика, что follow() в ListNavigator):
 * страница, а не «окно за выбором». Последняя страница может быть неполной — ровно как
 * в образце (chats.slice(page*size, page*size+size)): её хвоста нет, и индикатор
 * говорит то же число, что показано.
 */
function windowStartFor(total: number, selectedIndex: number, windowSize: number): number {
  if (total === 0 || windowSize <= 0) return 0;
  const at = selectedIndex < 0 ? 0 : selectedIndex;
  const pageStart = Math.floor(at / windowSize) * windowSize;
  return Math.max(0, Math.min(pageStart, total - 1));
}

function paintMain(buffer: FrameBuffer, main: Rect, input: ViewInput, addHit: AddHit): void {
  if (main.height <= 0) return;
  let y = main.y;

  // Центр принадлежит открытому чату: он открыт, когда о нём знает контекст
  // (context.chat) или когда есть живой снимник сессии. Ничего не открыто, и ленте
  // нечего сказать (отчётности и отказа команды нет) — центр не чёрная область, а
  // стартовое состояние (start-screen макета). Titlebar с именем чата и badge живёт
  // только при открытом чате: «Проекты [выбор]» у правого края экрана читался как
  // второй заголовок секции (скриншот 116×30), а заголовки секций со своими
  // счётчиками живут только в сайдбаре.
  if (input.context.chatName === null && input.session.sessionId === null && feedLinesOfSnapshot(input.session).length === 0) {
    // Permission-панель нужна и при неоткрытом чате: на неё отвечают y/n, не через чат.
    if (input.session.permissionCount > 0) {
      y = paintPermissionPanel(buffer, main, y, input, addHit);
    }
    paintStartScreen(buffer, main, y, input, addHit);
    return;
  }

  // Titlebar: имя открытого чата + badge состояния.
  const title = input.context.chatName ?? 'AI Home';
  const badge = badgeOf(input);
  const badgeWidth = badge.length > 0 ? cellWidth(badge) : 0;
  const titleWidth = Math.max(0, main.width - (badgeWidth > 0 ? badgeWidth + 1 : 0));
  buffer.paintText({ id: 'main', x: main.x, y, width: titleWidth, height: 1 }, title, 'heading');
  if (badgeWidth > 0) {
    buffer.paintText(
      { id: 'main', x: main.x + main.width - badgeWidth, y, width: badgeWidth, height: 1 },
      badge,
      badgeStyleOf(input),
    );
  }
  y += 1;

  // Permission-панель — над лентой, ровно когда есть ожидающий запрос.
  if (input.session.permissionCount > 0) {
    y = paintPermissionPanel(buffer, main, y, input, addHit);
  }

  // Лента занимает main до его нижнего края: composer и status — свои области ниже.
  const feedRect: Rect = { id: 'main', x: main.x, y, width: main.width, height: Math.max(0, main.y + main.height - y) };
  paintFeed(buffer, feedRect, input, addHit);
}

/** Потолок строк стартового состояния: тот же, что у view 'chats' минимального варианта макета (all.slice(0, 30)). */
const MAX_START_ROWS = 30;

/**
 * Стартовое состояние центра (start-screen макета): при неоткрытом чате центр называет
 * текущий контекст и предлагает следующий шаг. Геометрия — макета: блок шириной не больше
 * 58 колонок (.start-screen max-width), по центру main, с отступом от верхнего края
 * (margin 8% auto 0). Строки списка — кликабельные действия (data-projectDirect /
 * data-chatDirect макета — openProject / openChat здесь): то, что в списке слева, доступно
 * и с пути мыши. Пустой список не молчит: о нём говорит строка состояния.
 */
function paintStartScreen(buffer: FrameBuffer, main: Rect, y0: number, input: ViewInput, addHit: AddHit): void {
  let y = y0;
  // Стартовое замечание — первая строка центра, в той же форме, что error-строка ленты
  // («! …»): экран после отказа каталога не молчит и говорит причину раньше, чем
  // предлагать следующий шаг.
  if (input.notice !== null && input.notice.length > 0) {
    buffer.paintText({ id: 'main', x: main.x, y, width: main.width, height: 1 }, `! ${input.notice}`, 'danger');
    y += 1;
  }
  if (main.y + main.height - y < 2) return; // места на состояние нет: замечание остаётся одним.

  // Отступ от верхнего края — та же доля макета (margin 8%), с потолком в две строки:
  // на низкой высоте он съедал бы содержимое.
  y = Math.min(y + Math.min(2, Math.floor(main.height * 0.08)), main.y + main.height - 2);

  // Ширина и горизонталь блока — макета: max-width 58ch, по центру своей области.
  const blockWidth = Math.min(58, main.width);
  const blockX = main.x + Math.floor((main.width - blockWidth) / 2);

  // Центр принадлежит выбранному контексту: «Личное» — по своему имени (тот же текст,
  // что строка списка), проект — своим именем.
  const scopeName = input.context.projectName === PERSONAL_LABEL ? PERSONAL_NAME : input.context.projectName || 'AI Home';
  buffer.paintText({ id: 'main', x: blockX, y, width: blockWidth, height: 1 }, scopeName, 'heading');
  y += 1;
  if (main.y + main.height - y < 1) return;

  // Подсказка — служебный текст (.start-screen p = text-secondary): где полный список
  // и как найти всё; пустой список не молчит — о нём говорит эта строка. Чисел о
  // показанном здесь нет: строки ниже занимают ровно то, что останется после этой
  // раскладки, и любая цифра переврала бы их при каждом resize.
  const hint = input.chats.length > 0
    ? 'Полный список — в панели слева (PgDn листает), все проекты — поиск Ctrl+K.'
    : input.projects.length > 1
      ? 'В этом контексте чатов пока нет. ↑↓ и Enter в списке слева откроют другой проект или чат, Ctrl+K ищет по всем проектам.'
      : 'Чатов пока нет. Напишите первое сообщение или создайте чат: ＋ в списке слева.';
  for (const line of layoutDisplayLines([hint], blockWidth)) {
    if (main.y + main.height - y < 1) return;
    buffer.paintText({ id: 'main', x: blockX, y, width: blockWidth, height: 1 }, line, 'meta');
    y += 1;
  }

  // Строки начала — content выбранного контекста: чаты (тот же порядок, что секция
  // «Чаты»), имя — как строка start-screen макета. Клик по строке — то же действие,
  // что клик по строке списка (data-chatDirect макета → openChat): то, что видно в
  // центре, кликается по своему Rect.
  const capacity = Math.max(0, main.y + main.height - y);
  for (const row of input.chats.slice(0, Math.min(MAX_START_ROWS, capacity))) {
    if (main.y + main.height - y < 1) return;
    buffer.paintText({ id: 'main', x: blockX, y, width: blockWidth, height: 1 }, row.name, 'default');
    addHit({ id: 'main', x: blockX, y, width: blockWidth, height: 1 }, { type: 'openChat', id: row.id });
    y += 1;
  }
}

function paintPermissionPanel(
  buffer: FrameBuffer,
  main: Rect,
  y: number,
  input: ViewInput,
  addHit: AddHit,
): number {
  if (main.height - y < 4) return y; // нет места — панель не рисуется, запрос остаётся в status
  buffer.paintText({ id: 'main', x: main.x, y, width: main.width, height: 1 }, 'Разрешить инструмент один раз?', 'warning');
  y += 1;
  // Сам запрос: инструмент и его аргумент. Без этой строки панель спрашивала
  // «разрешить инструмент», не называя, что именно разрешают (M3). Подсказка клавиш
  // убрана: её говорят сами кнопки, и она же — в placeholder'е композера.
  buffer.paintText({ id: 'main', x: main.x, y, width: main.width, height: 1 }, permissionSummary(input), 'heading');
  y += 1;
  const allowLabel = '[y · Разрешить]';
  const denyLabel = '[n · Отклонить]';
  buffer.paintText({ id: 'main', x: main.x, y, width: cellWidth(allowLabel), height: 1 }, allowLabel, 'success');
  addHit({ id: 'main', x: main.x, y, width: cellWidth(allowLabel), height: 1 }, { type: 'allowPermission' });
  const denyX = main.x + cellWidth(allowLabel) + 1;
  buffer.paintText({ id: 'main', x: denyX, y, width: cellWidth(denyLabel), height: 1 }, denyLabel, 'danger');
  addHit({ id: 'main', x: denyX, y, width: cellWidth(denyLabel), height: 1 }, { type: 'denyPermission' });
  y += 1;
  return y;
}

/**
 * Ключи toolInput, которые называют действие: они и есть то, на что человек отвечает
 * «разрешить/отклонить». Известного ключа нет — краткий JSON аргумента (он и есть
 * содержание запроса), а не пустая строка.
 */
const ARGUMENT_KEYS = ['command', 'file_path', 'path', 'pattern', 'query', 'url', 'prompt', 'description'] as const;

function permissionSummary(input: ViewInput): string {
  const request = input.session.permission;
  if (request === null) return '—';
  const tool = request.toolName;
  const raw = request.toolInput;
  if (typeof raw === 'string') return raw.length > 0 ? `${tool} · ${raw}` : tool;
  if (raw === null || raw === undefined) return tool;
  if (typeof raw === 'object') {
    const record = raw as Record<string, unknown>;
    for (const key of ARGUMENT_KEYS) {
      const value = record[key];
      if (typeof value === 'string' && value.length > 0) return `${tool} · ${key}: ${value}`;
    }
  }
  let json: string;
  try {
    json = JSON.stringify(raw) ?? String(raw);
  } catch {
    json = String(raw);
  }
  return `${tool} · ${json.replace(/\s+/g, ' ')}`;
}

function paintFeed(buffer: FrameBuffer, feedRect: Rect, input: ViewInput, addHit: AddHit): void {
  if (feedRect.height <= 0) return;
  // Стартовое замечание — первой строкой перед лентой, в той же форме, что error-строка
  // ленты («! …»): экран после отказа каталога не молчит и не падает — он говорит причину.
  const display = feedDisplayLines(input.notice, input.session, feedRect.width);
  const shown = [...feedWindow(display, input.ui.scroll, feedRect.height)];
  // Пустая лента не остаётся одной фразой: следующим шагом — список команд (start-actions
  // в образце). Его в этом клиенте показывает справка: кнопка ведёт ровно туда.
  // Пустой чат — состояние, а не единственная строка ленты: о нём говорит и лента
  // (EMPTY_HISTORY), и отчётность открытия/`/history` (тот же текст, что печатает
  // printOpened — общий с terminal/commands.ts). Кнопка идёт за КОНЦОМ этого состояния:
  // в реальном открытом чате лента уже несёт строку открытия, и прежнего условия
  // «единственная строка — EMPTY_HISTORY» такой случай никогда не проходил (отчёт Веры:
  // кнопки в пустом чате не было). Как только после состояния в ленте появилось что-то
  // ещё — реплика, очередь, отказ — пустого чата уже нет, и кнопки нет.
  const lastRow = shown.length > 0 ? shown[shown.length - 1] : undefined;
  if (lastRow !== undefined && isEmptyHistoryEnd(lastRow.text) && feedRect.height >= shown.length + 1) {
    shown.push({ text: EMPTY_FEED_COMMANDS_BUTTON, style: 'accent' });
  }
  const startY = feedRect.y + (feedRect.height - shown.length);
  let buttonY = -1;
  for (let index = 0; index < shown.length; index += 1) {
    const row = shown[index]!;
    if (row.text === EMPTY_FEED_COMMANDS_BUTTON) buttonY = startY + index;
    buffer.paintText({ id: 'main', x: feedRect.x, y: startY + index, width: feedRect.width, height: 1 }, row.text, row.style);
  }
  // Вся лента — интерактивная область прокрутки; клик по ней фокус не переводит в список.
  addHit(feedRect, { type: 'focusRegion', region: 'feed' });
  // Кнопка — ПОСЛЕ своей области: hitmap читается последним совпадением, и строка
  // обязана быть конкретнее ленты, а не наоборот.
  if (buttonY >= 0) {
    const label = EMPTY_FEED_COMMANDS_BUTTON;
    addHit({ id: 'main', x: feedRect.x, y: buttonY, width: cellWidth(label), height: 1 }, { type: 'helpOpen' });
  }
}

/**
 * Окно ленты: строки конца с отступом scroll от нижнего края. Возвращается наружу —
 * по нему app ограничивает прокрутку; второй копии ленты в состоянии экрана нет.
 */
export function feedWindow(lines: readonly FeedRow[], scroll: number, height: number): FeedRow[] {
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
  const sizeWidth = cellWidth(sizeLabel);
  const helpWidth = cellWidth(helpLabel);
  // Правые метки считаются от правого края, а текст статуса занимает ровно то, что
  // осталось до них. Раньше он печатался на всю ширину области и на узком экране
  // дорисовывался поверх меток (M2: «…↑↓ и Enter 50×24ли? справка»).
  const metaStart = status.x + status.width - helpWidth - 1 - sizeWidth - 1;
  // Между текстом и меткой остаётся разделитель: обрезанный с «…» текст, встык с
  // меткой, читался бы как её начало.
  const textWidth = Math.max(0, metaStart - status.x - 1);
  if (textWidth > 0) {
    buffer.paintText({ id: 'status', x: status.x, y: status.y, width: textWidth, height: 1 }, statusTextOf(input), statusStyleOf(input));
  }
  if (metaStart > status.x) {
    buffer.paintText({ id: 'status', x: metaStart, y: status.y, width: sizeWidth, height: 1 }, sizeLabel, 'meta');
    buffer.paintText({ id: 'status', x: status.x + status.width - helpWidth, y: status.y, width: helpWidth, height: 1 }, helpLabel, 'meta');
  }
}

function paintComposer(buffer: FrameBuffer, input: ViewInput, addHit: AddHit): void {
  const composer = regionOf(input.regions, 'composer');
  if (!composer || composer.height <= 0) return;
  const { label, body, left, right } = composerTextsOf(input);
  const labelWidth = cellWidth(label);
  const leftWidth = cellWidth(left);
  const rightWidth = cellWidth(right);
  buffer.paintText({ id: 'composer', x: composer.x, y: composer.y, width: labelWidth, height: 1 }, label, 'heading');
  let x = composer.x + labelWidth + 1;
  if (left.length > 0) {
    buffer.paintText({ id: 'composer', x, y: composer.y, width: leftWidth, height: 1 }, left, 'heading');
    x += leftWidth + 1;
  }
  const bodyWidth = Math.max(0, composer.x + composer.width - rightWidth - 1 - x);
  // Набранный черновик — текст человека ('primary'), пустой placeholder — подсказка ('muted'):
  // тот же раздел, что .command-input и ::placeholder в образце.
  buffer.paintText(
    { id: 'composer', x, y: composer.y, width: bodyWidth, height: 1 },
    body,
    input.ui.draft.length > 0 ? 'primary' : 'muted',
  );
  const rightX = composer.x + composer.width - rightWidth;
  buffer.paintText({ id: 'composer', x: rightX, y: composer.y, width: rightWidth, height: 1 }, right, 'heading');
  // Область ввода — сначала как целая строка, кнопки — после неё: hitmap читается
  // последним совпадением, и кнопка обязана быть конкретнее своей строки.
  addHit({ id: 'composer', x: composer.x, y: composer.y, width: Math.max(0, composer.width - rightWidth - 1), height: 1 }, { type: 'focusRegion', region: 'composer' });
  // Кнопки — те же действия, что клавиши: слева Esc (closeModal), справа — текущее
  // (Enter/y-n/Esc/очередь). Их Rect — ровно их текст.
  if (left.length > 0) {
    addHit({ id: 'composer', x: composer.x + labelWidth + 1, y: composer.y, width: leftWidth, height: 1 }, { type: 'closeModal' });
  }
  const buttonAction: UiAction = right === '[y/n]'
    ? { type: 'allowPermission' }
    : right === '[Esc]'
      ? { type: 'closeModal' }
      : { type: 'submitDraft' };
  addHit({ id: 'composer', x: rightX, y: composer.y, width: rightWidth, height: 1 }, buttonAction);
}

/**
 * Сегменты строки заданной ширины: сегменты клеятся подряд, совпавшие — своим
 * стилем; не поместившееся режется с «…». Остаток строки заливается основным стилем
 * (заливка выбранной строки не рвётся пробелами).
 */
function paintSegments(
  buffer: FrameBuffer,
  rect: Rect,
  segments: readonly SearchSegment[],
  plainStyle: StyleId,
  matchStyle: StyleId,
): void {
  if (rect.width <= 0) return;
  type Piece = { ch: string; width: number; match: boolean };
  const pieces: Piece[] = [];
  for (const segment of segments) {
    for (const cluster of graphemes(segment.text)) pieces.push({ ch: cluster.text, width: cluster.width, match: segment.match });
  }
  const visible: Piece[] = [];
  let used = 0;
  let truncated = false;
  for (const piece of pieces) {
    if (used + piece.width > rect.width) {
      truncated = true;
      break;
    }
    visible.push(piece);
    used += piece.width;
  }
  if (truncated) {
    while (used > 0 && used + 1 > rect.width) {
      const last = visible.pop();
      if (last === undefined) break;
      used -= last.width;
    }
    visible.push({ ch: '…', width: 1, match: false });
  }
  let x = rect.x;
  let index = 0;
  while (index < visible.length) {
    const match = visible[index]!.match;
    let text = '';
    while (index < visible.length && visible[index]!.match === match) {
      text += visible[index]!.ch;
      index += 1;
    }
    const width = cellWidth(text);
    buffer.paintText({ id: rect.id, x, y: rect.y, width, height: 1 }, text, match ? matchStyle : plainStyle);
    x += width;
  }
  const rest = rect.x + rect.width - x;
  if (rest > 0) buffer.paintText({ id: rect.id, x, y: rect.y, width: rest, height: 1 }, ' '.repeat(rest), plainStyle);
}

/** Сегменты имени с подсветкой совпадения (title-совпадение или совпадение в названии). */
function nameSegments(row: SearchRow): SearchSegment[] {
  const range = row.nameMatch;
  if (range === null) return [{ text: row.name, match: false }];
  const segments: SearchSegment[] = [];
  if (range.start > 0) segments.push({ text: row.name.slice(0, range.start), match: false });
  segments.push({ text: row.name.slice(range.start, range.end), match: true });
  if (range.end < row.name.length) segments.push({ text: row.name.slice(range.end), match: false });
  return segments;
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

/** Футер выдачи: счётчик, честная неполнота и отказ сервера — без «больше нет» вранья. */
function searchFooterText(search: SearchSnapshot): { text: string; style: StyleId } {
  if (search.notice !== null) return { text: `! ${search.notice}`, style: 'warning' };
  if (search.loading) return { text: 'Ищу по названиям и сообщениям…', style: 'meta' };
  if (search.rows.length === 0) {
    if (search.query.trim().length === 0) {
      return { text: 'Введите название или фразу — поиск по названиям и сообщениям.', style: 'meta' };
    }
    return { text: `По «${search.query}» ничего не найдено. Ctrl+G расширяет охват.`, style: 'meta' };
  }
  if (!search.complete) {
    if (search.usedFallback && search.scope === 'global') {
      return {
        text: `проверено ${search.scopesLoaded} из ${search.scopesTotal} проектов · результаты неполные`,
        style: 'accent',
      };
    }
    return { text: `${pluralChats(search.rows.length)} · результаты неполные`, style: 'accent' };
  }
  // Футер обещает ровно то, что было: локальный title-fallback сети ещё не видел,
  // и content-поиска в его выдаче нет (contentSearched ставит только ответ сервера).
  if (!search.contentSearched) return { text: `${pluralChats(search.rows.length)} · по названиям`, style: 'meta' };
  return { text: `${pluralChats(search.rows.length)} · названия и сообщения`, style: 'meta' };
}

/**
 * Размер страницы выдачи в ЧАТАХ, посчитанный по строкам кадра (R-CS-6). Страница
 * рисует заголовок группы (+1 при смене проекта), строку имени (+1) и, при совпадении
 * в сообщении, фрагмент (+1). Окно навигатора задаётся в чатах, поэтому приравнивать
 * его к числу строк нельзя: выбор уезжал за нижний край, а Enter открывал невидимый чат.
 *
 * Возвращается наибольшее n, при котором ЛЮБЫЕ n подряд идущих чатов помещаются в
 * available строк: страница ListNavigator — ровно n подряд идущих пунктов, и такое n
 * гарантирует, что нарисованы все её строки, включая выбранную.
 */
export function searchPageSize(rows: readonly SearchRow[], available: number): number {
  if (available <= 0) return 1;
  const total = rows.length;
  if (total === 0) return available;
  // Сколько подряд идущих чатов помещается в кадр, начиная с каждой позиции.
  const fits: number[] = new Array<number>(total).fill(0);
  for (let start = 0; start < total; start += 1) {
    let lines = 0;
    let scope: string | null = null;
    let count = 0;
    for (let at = start; at < total; at += 1) {
      const row = rows[at]!;
      const cost = 1
        + (row.snippet !== null && row.snippet.length > 0 ? 1 : 0)
        + (row.scopeName === scope ? 0 : 1);
      if (lines + cost > available) break;
      lines += cost;
      scope = row.scopeName;
      count += 1;
    }
    fits[start] = count;
  }
  // Страница — n подряд идущих чатов (последняя может быть короче). Берём наибольшее n,
  // при котором помещается любая полная страница: хвост короче n — её часть и влезает.
  for (let size = Math.min(available, total); size >= 1; size -= 1) {
    let fitsAll = true;
    for (let start = 0; start + size <= total; start += 1) {
      if (fits[start]! < size) {
        fitsAll = false;
        break;
      }
    }
    if (fitsAll) return size;
  }
  return 1;
}

function paintSearchOverlay(buffer: FrameBuffer, input: ViewInput, addHit: AddHit): void {
  const main = regionOf(input.regions, 'main') ?? { id: 'main', x: 0, y: 1, width: input.size.width, height: Math.max(0, input.size.height - 3) };
  if (main.height <= 2) return;
  const search = input.search!;
  let y = main.y;
  // Та же заливка, что у справки: оверлей занимает свою Rect целиком, иначе строка
  // короче ширины ряда читается склейкой с тем, что было в центре до него.
  for (let row = 0; row < main.height; row += 1) {
    buffer.paintText({ id: 'main', x: main.x, y: main.y + row, width: main.width, height: 1 }, ' '.repeat(main.width));
  }
  const scopeTitle = search.scope === 'global' ? 'все проекты' : search.scopeTitle;
  buffer.paintText({ id: 'main', x: main.x, y, width: main.width, height: 1 }, `Поиск чатов · ${scopeTitle}`, 'heading');
  y += 1;
  const footerY = main.y + main.height - 1;
  if (y < footerY) {
    buffer.paintText(
      { id: 'main', x: main.x, y, width: main.width, height: 1 },
      `Название или текст сообщения: ${search.query}▏`,
      'meta',
    );
    y += 1;
  }
  if (y < footerY) {
    buffer.paintText(
      { id: 'main', x: main.x, y, width: main.width, height: 1 },
      '↑↓ выбор · Enter открыть · Ctrl+G охват · Esc закрыть',
      'meta',
    );
    y += 1;
  }

  const visible = search.visibleIds;
  const rows = visible.length > 0
    ? visible.map((id) => search.rows.find((row) => row.chatId === id)).filter((row): row is SearchRow => row !== undefined)
    : [];
  let lastScope: string | null = null;
  for (const row of rows) {
    if (y >= footerY) break;
    if (row.scopeName !== lastScope) {
      const count = search.rows.filter((entry) => entry.scopeName === row.scopeName).length;
      buffer.paintText(
        { id: 'main', x: main.x, y, width: main.width, height: 1 },
        `${row.scopeName.toLocaleUpperCase('ru-RU')} · ${count}`,
        'meta',
      );
      lastScope = row.scopeName;
      y += 1;
      if (y >= footerY) break;
    }
    const selected = row.chatId === search.selectedId;
    const dateWidth = cellWidth(row.dateText);
    const width = main.width;
    const dateX = main.x + width - dateWidth;
    const nameWidth = Math.max(0, width - GLYPH_COLUMN - (dateWidth > 0 ? dateWidth + 1 : 0));
    // Глиф строки — часть заливки выбранной строки.
    buffer.paintText({ id: 'main', x: main.x, y, width: Math.min(GLYPH_COLUMN, width), height: 1 }, selected ? '› ' : '› ', selected ? 'selected' : 'default');
    if (nameWidth > 0) {
      paintSegments(
        buffer,
        { id: 'main', x: main.x + GLYPH_COLUMN, y, width: nameWidth, height: 1 },
        nameSegments(row),
        selected ? 'selected' : 'default',
        selected ? 'matchSelected' : 'match',
      );
    }
    if (dateWidth > 0) {
      buffer.paintText({ id: 'main', x: dateX, y, width: dateWidth, height: 1 }, row.dateText, selected ? 'selected' : 'meta');
    }
    addHit({ id: 'main', x: main.x, y, width, height: 1 }, { type: 'searchPick', chatId: row.chatId });
    y += 1;
    if (row.snippet !== null && row.snippet.length > 0 && y < footerY) {
      paintSegments(
        buffer,
        { id: 'main', x: main.x + GLYPH_COLUMN, y, width: Math.max(0, main.width - GLYPH_COLUMN), height: 1 },
        row.snippet,
        selected ? 'selected' : 'meta',
        selected ? 'matchSelected' : 'match',
      );
      addHit({ id: 'main', x: main.x, y, width: main.width, height: 1 }, { type: 'searchPick', chatId: row.chatId });
      y += 1;
    }
  }

  const footer = searchFooterText(search);
  buffer.paintText({ id: 'main', x: main.x, y: footerY, width: main.width, height: 1 }, footer.text, footer.style);
}

function paintHelpOverlay(buffer: FrameBuffer, main: Rect, size: Size, help: readonly string[]): void {
  // Справка занимает центр ЦЕЛИКОМ: её прямоугольник обязан быть залит, а не наложен.
  // Без заливки там, где строка справки короче ширины, остаются прежние ячейки ряда, и
  // строка читается склейкой текста справки с хвостом строки сайдбара («список
  // проектовоекты» — кадр Веры). Заливка — пробелы 'default': своего фона у оверлея
  // нет ни в макете, ни здесь, фон оверлея есть терминальный фон кадра.
  const height = main.height;
  for (let row = 0; row < height; row += 1) {
    buffer.paintText({ id: 'main', x: 0, y: main.y + row, width: size.width, height: 1 }, ' '.repeat(size.width));
  }
  for (let index = 0; index < Math.min(help.length, height); index += 1) {
    buffer.paintText({ id: 'main', x: 0, y: main.y + index, width: size.width, height: 1 }, help[index]!);
  }
}

/** Пустые состояния списков и ленты — строки макета (пустой список не молчит). */
export const EMPTY_FILTERED = 'Ничего не найдено.';
export const EMPTY_NO_PROJECT = 'Сначала выберите проект.';
export const EMPTY_NO_CHATS = 'В проекте пока нет чатов.';
export const EMPTY_HISTORY = 'История пуста. Напишите первое сообщение — ответ появится в этой ленте.';
/** Кнопка пустой ленты (start-actions в образце): вести к списку команд — к справке. */
export const EMPTY_FEED_COMMANDS_BUTTON = 'Показать команды';

/**
 * Конец состояния «пустой чат»: строка, которой о пустом чате сказали последний раз.
 * Их ровно три, и все они — тексты этого состояния: синтез ленты (EMPTY_HISTORY) и
 * отчётность команд (отметка и её продолжение из terminal/commands.ts). Другой текст
 * после них — уже другое состояние, и пустого чата больше нет.
 */
function isEmptyHistoryEnd(text: string): boolean {
  return text === EMPTY_HISTORY || text === EMPTY_HISTORY_NOTICE || text === EMPTY_HISTORY_HINT;
}
