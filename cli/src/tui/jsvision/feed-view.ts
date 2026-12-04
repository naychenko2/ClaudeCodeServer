// FeedView — перенос FeedLine/SessionSnapshot в display-строки ленты экрана @jsvision
// (CLI-TUI-16): единственная реализация ленты TUI.
//
// Два контракта санитизации (разбор jsvision-prototype README, «Два контракта
// санитизации»): каждая внешняя строка сначала проходит существующий sanitizeForTerminal
// — он снимает OSC/CSI целиком, чтобы `[31m` и `]0;owned` не дошли до пользователя;
// оставшиеся C1 снимает библиотечный буфер (он их не пропускает). Ни одна из двух
// сама по себе инвариант не закрывает — порядок именно такой.
//
// Ширины и перенос — средствами библиотеки: wrapText/stringWidth мерят по code point
// с шириной wide=2 (та же семантика, что у наших cells.ts; CJK и эмодзи включаются).
// Markdown-разметка ответа (CLI-W2-1): текст блока проходит markdownSpans (marked как
// токенизатор, без HTML-рендера), перенос остаётся библиотечным wrapText по полному
// тексту строки, а attrs возвращаются по позиции кода — plain-путь (без markdown) даёт
// ровно тот же перенос, что раньше. Прокрутка — родительский Scroller: wheel
// доставляется только hit-view без bubbling (event/hit-test.js), поэтому единственная
// строка адапровки — передать событие родителю. Отдельного глобального wheel-обработчика нет.

import { Attr, Scroller, View, stringWidth, wrapText, type DispatchEvent, type DrawContext, type Signal, type Size2D } from '@jsvision/ui';
import type { AttrMask, Color } from '@jsvision/core';
import { sanitizeForTerminal } from '../../terminal/sanitize.ts';
import type { SessionSnapshot } from '../../session/snapshot.ts';
import type { RendererStyle } from '../../terminal/renderer.ts';
import { statusRole, userMessageRole } from './theme.ts';
import { markdownSpans, type MarkdownSpan } from './markdown.ts';

/**
 * Тон строки ленты — семантический, не цвет: цвет и фон резолвятся в draw из ролей темы
 * (CLI-W2-4, CLI-W3-3), смысл несёт маркер ('! ', '✓ ', '· ') и текст. 'user' — реплика
 * человека (CLI-W3-3): тон приходит со стилем 'userMessage' от источника строки
 * (controller.userMessageStyle), а не распознаётся рендером по тексту.
 */
type FeedTone = 'primary' | 'muted' | 'error' | 'success' | 'user';

/**
 * Стиль строки снимка → тон ленты (CLI-W2-4): существующий словарь статусов
 * (RendererStyle тех же префиксов, что у REPL-презентера: '! ', '✓ '), а не новая
 * схема. Маркер print-строки следует тону: 'error' → '! ', 'success' → '✓ ' — тот же
 * знак, что печатает inline-путь; status-событие сохраняет '· ' — его знак состояния,
 * цвет добавляет серьёзность, текст — исход. 'userMessage' → 'user': рядовые строки
 * декоративного префикса не получают (CLI-W3-3: запасной '› ' убран) — реплика
 * различима меткой «Вы: » и фоном роли, а не знаком.
 */
const TONE_BY_STYLE: Partial<Record<RendererStyle, FeedTone>> = {
  error: 'error',
  success: 'success',
  muted: 'muted',
  userMessage: 'user',
};
/** Префикс print-строки по тону — только служебные знаки, что у renderer.PREFIX. */
const PRINT_PREFIX: Partial<Record<FeedTone, string>> = {
  error: '! ',
  success: '✓ ',
};

/** Фрагмент строки с атрибутом вывода; attrs — bitmask Attr (bold/italic/reverse для code). */
export type FeedSpan = { text: string; attrs: AttrMask };

/** Строка ленты после переноса; тон разрешает цвет в draw, из ролей темы — literal-цветов нет. */
export type FeedRow = { spans: FeedSpan[]; tone: FeedTone };

/** Плоский текст строки — для тестов и сверки ширины; порядок span'ов = порядок вывода. */
export function feedRowText(row: FeedRow): string {
  return row.spans.map((span) => span.text).join('');
}

/**
 * Строки ленты в порядке появления: print/status/error — готовые строки, последовательные
 * stream-куски склеиваются в один блок ответа. Открытый поток — ОДНА
 * строка с каретой на конце открытой части; print/error/status-событие закрывают его перед
 * собой, поэтому гостевая строка встаёт между частями ответа, а не перед ним целиком.
 * streamTail снимка — тот же текст,
 * что куски в feed: отдельной строкой его нет — ответ в ленте ровно один раз.
 * Каждая внешняя строка проходит sanitizeForTerminal ДО переноса: мусор снимается до
 * замера ширины, иначе съел бы место под текст. Перенос — на width минус фактическая
 * ширина префикса строки (CLI-W3-3): служебный маркер занимает 2 колонки, строка без
 * маркера — все width.
 */
export function feedRows(snapshot: SessionSnapshot, width: number): FeedRow[] {
  const out: FeedRow[] = [];
  const emit = (prefix: string, rawText: string, tone: FeedTone): void => {
    // Порядок тот же, что и был: сначала sanitizeForTerminal, потом разметка и замер.
    for (const row of layoutSpans(markdownSpans(sanitizeForTerminal(rawText)), prefix, width)) {
      out.push({ spans: row, tone });
    }
  };
  let stream = '';
  // Закрыть поток одной строкой: каретка на конце — «ответ продолжается после этой
  // строки»; закрытый endStream или закрытый перед status-событием — без каретки
  // («Итог:» идёт после конца потока, каретка на нём была бы неправдой).
  const flushStream = (open: boolean): void => {
    if (stream.length > 0) {
      emit('│ ', open ? `${stream}▌` : stream, 'primary');
      stream = '';
    }
  };
  for (const line of snapshot.feed) {
    switch (line.kind) {
      case 'print': {
        // Гостевая строка приходит между кусками ответа: перед ней открытый поток
        // закрывается с кареткой — после строки он продолжится новой частью.
        flushStream(true);
        const tone = TONE_BY_STYLE[line.style] ?? 'primary';
        emit(PRINT_PREFIX[tone] ?? '', line.text, tone);
        break;
      }
      case 'error':
        flushStream(true);
        emit('! ', line.text, 'error');
        break;
      case 'status': {
        // Транзиентный прогресс («Размышление…») в ленте не оставляют — только событие
        // (event-отметку знает контроллер, не рендер).
        // Поток перед событием закрывается без каретки: «Итог:» идёт после конца потока.
        if (!line.event) break;
        flushStream(false);
        // Маркер статуса остаётся '· ' — знак состояния; серьёзность события (его
        // style из словаря контроллера) добавляет цвет, не меняя знак.
        emit('· ', line.text, TONE_BY_STYLE[line.style] ?? 'muted');
        break;
      }
      case 'stream':
        stream += line.text;
        break;
      case 'endStream':
        flushStream(false);
        break;
    }
  }
  // Открытый на конец снимка поток — та же open-семантика, что у print-разрыва:
  // строка с каретой. «▌ » + streamTail отдельной строкой — дубль тех же кусков.
  flushStream(true);
  return out;
}

/**
 * Разкладка span'ов блока по строкам кадра. Перенос — библиотечный wrapText по полному
 * тексту (каждая выходная строка — непрерывный срез источника), attrs возвращаются по
 * позиции code point'а. Для plain-текста (attrs везде none) результат совпадает с прежним
 * «split('\n') + wrapText на часть»: срез строки даёт ровно те же строки.
 */
function layoutSpans(spans: MarkdownSpan[], prefix: string, width: number): FeedSpan[][] {
  const fullText = spans.map((span) => span.text).join('');
  // attrs по code unit'ам UTF-16: indexOf/slice работают в тех же индексах.
  const attrsAt: AttrMask[] = [];
  for (const span of spans) {
    for (const ch of span.text) {
      for (let k = 0; k < ch.length; k += 1) attrsAt.push(span.attrs);
    }
  }
  const rows: FeedSpan[][] = [];
  let searchFrom = 0;
  // Замер — по фактической ширине префикса (CLI-W3-3): строка без маркера получает
  // всю область, с маркером — область минус маркер; глифы CJK меряются stringWidth.
  const textWidth = Math.max(1, width - stringWidth(prefix));
  for (const line of wrapText(fullText, textWidth)) {
    // Срез непрерывен и идёт после предыдущего: первый вход не раньше уже пройденного места.
    const at = line.length === 0 ? searchFrom : Math.max(searchFrom, fullText.indexOf(line, searchFrom));
    const row: FeedSpan[] = [{ text: prefix, attrs: Attr.none }];
    let i = 0;
    while (i < line.length) {
      const attrs = attrsAt[at + i] ?? Attr.none;
      let j = i;
      while (j < line.length && (attrsAt[at + j] ?? Attr.none) === attrs) j += 1;
      row.push({ text: line.slice(i, j), attrs });
      i = j;
    }
    rows.push(row);
    searchFrom = at + line.length;
  }
  return rows;
}

/** Лента как view: рисует строки текущего снимка; цвета — из ролей темы кадра. */
export class FeedView extends View {
  private readonly snapshot: Signal<SessionSnapshot>;

  constructor(snapshot: Signal<SessionSnapshot>) {
    super();
    this.snapshot = snapshot;
    // Лента — внешний источник: подписываемся на снимок и перекрашиваемся на новый.
    // relayout обязателен: высота ленты — её measure по снимку, и при пустом первом
    // снимке content кладётся 0×N; без relayout первая непустая запись перекрасила бы
    // view нулевого размера (ничего не появилось бы).
    this.onMount(() => {
      this.bind(() => this.snapshot(), undefined, { relayout: true });
      this.invalidate();
    });
  }

  /**
   * Натуральный размер контента для auto-sizing и extent-thunk Scroller: строки ленты,
   * перенесённые на доступную ширину. Без него layout кладёт view в 0×N (предупреждение
   * «auto-sized but has no measure()») и лента не появляется в кадре.
   */
  override measure(available: Size2D): Size2D {
    const width = Math.max(1, available.width);
    return { width, height: feedRows(this.snapshot.peek(), width).length };
  }

  draw(ctx: DrawContext): void {
    const win = ctx.role('window');
    const mutedFg = ctx.role('windowInactive').fg;
    // Тона — из ролей темы (CLI-W2-4): тот же текст, что рисует маркер и строка, цвет —
    // только носитель серьёзности, никогда не единственный. Реплика человека (CLI-W3-3) —
    // роль userMessage: её фон и текст, а не знак; без цвета строка различима меткой «Вы: ».
    const user = userMessageRole(ctx);
    // Статусные тона — парой целиком (R-CLI-W4-THEME, major 2): строка ошибки получает
    // свой красный фон (белая ошибка на красном — row «statusErrorText, dangerText» и
    // строка «error» образца), а не fg на фоне окна; 'success' в синей схеме держит
    // пару основного текста (её bg и есть фон окна). primary/muted — по-прежнему окно.
    const toneFace: Record<FeedTone, { fg: Color; bg: Color }> = {
      primary: { fg: win.fg, bg: win.bg },
      muted: { fg: mutedFg, bg: win.bg },
      error: statusRole(ctx, 'error'),
      success: statusRole(ctx, 'success'),
      user: { fg: user.fg, bg: user.bg },
    };
    ctx.fill(' ', { fg: win.fg, bg: win.bg });
    const rows = feedRows(this.snapshot(), ctx.size.width);
    for (let i = 0; i < rows.length; i += 1) {
      const row = rows[i]!;
      const face = toneFace[row.tone];
      // ctx.text применяет библиотечный sanitize буфера: оставшиеся C1 до терминала не дойдут.
      // Span'ы кладутся по позиции: x двигается на display-width предыдущего фрагмента.
      let x = 0;
      for (const span of row.spans) {
        ctx.text(x, i, span.text, { fg: face.fg, bg: face.bg, attrs: span.attrs });
        x += stringWidth(span.text);
      }
    }
  }

  /**
   * Единственная строка адаптации колеса (конфликт 1 разбора): hit-test доставляет wheel
   * только этой view, Scroller его не увидит — перешлём родителю сами.
   */
  override onEvent(ev: DispatchEvent): void {
    if (ev.event.type === 'wheel' && this.parent) this.parent.onEvent(ev);
  }
}

/** Маркер «над концом есть новое» (CLI-W3-2): строка состояния ленты, не её содержимое. */
export const NEW_MESSAGES_MARKER = '↓ новые сообщения';

/**
 * Маркер как отдельный child Scroller'а, добавленный после содержимого: draw родителя
 * исполняется ДО детей (Group.draw рисует лишь фон), поэтому строка, написанная в
 * draw FeedScroller, оказалась бы ПОД контентом — та же причина, по которой полосы
 * прокрутки в базовом Scroller — дети, идущие после content.
 */
class MarkerCell extends View {
  private readonly owner: FeedScroller;

  constructor(owner: FeedScroller) {
    super();
    this.owner = owner;
  }

  override measure(): Size2D {
    return { width: 1, height: 1 };
  }

  override draw(ctx: DrawContext): void {
    if (!this.owner.markerVisible()) return;
    // Цвет — статусная роль 'working' (тот же путь, что у статусных строк ленты):
    // смысл несёт текст, цвет — дополнительный сигнал.
    const role = statusRole(ctx, 'working');
    ctx.text(0, 0, NEW_MESSAGES_MARKER, { fg: role.fg, bg: role.bg });
  }
}

/**
 * Лента в прокручиваемом окне: Scroller с extent-thunk (тот путь, что закрыт в
 * прототипе: высота перечитывается на каждый draw, длинная лента не обрезается
 * кадром) плюс владелец прокрутки ленты (CLI-W3-2), которого у библиотечного
 * Scroller нет:
 *
 * - Клавиши. Библиотечный Scroller не в цепи фокуса композера и не в pre/post-sweep
 *   — PgUp/PgDn до него не доходят (репро CLI-W3-1, dy=0). Здесь: PgUp/PgDn —
 *   клавиши ленты из любого фокуса (preProcess — единственная фаза, идущая
 *   независимо от фокуса; модалка её изолирует: PgUp диалога поиска остаёт своим,
 *   SearchDialog.onEvent берёт их у себя); ↑/↓/Home/End — только когда фокус на
 *   ленте: в композере они остаются клавишами редактора. Колесо — как было:
 *   hit-test + перешлёт FeedView (работает независимо от фокуса).
 * - Положение. У нижнего края лента следует за новыми строками (followEnd); выше —
 *   не прыгает и показывает маркер «↓ новые сообщения»; End и возврат к границе
 *   снимают маркер. Смена чата (новый sessionId в снимке) начинает ленту у её конца.
 */
export class FeedScroller extends Scroller {
  private readonly snapshot: Signal<SessionSnapshot>;
  /** Следовать концу: начальное состояние и всякий возврат к нижней границе. */
  private followEnd = true;
  /** Высота содержимого на прошлом draw: прирост меряется против неё. */
  private lastExtentHeight = 0;
  /** Чат прошлого draw: смена — новая лента, она начинается у своего конца. */
  private lastSessionId: string | null | undefined;
  /** Маркер «↓ новые сообщения»: над концом и содержимое выросло. */
  private markerOn = false;
  private readonly markerCell: MarkerCell;

  constructor(snapshot: Signal<SessionSnapshot>) {
    const feed = new FeedView(snapshot);
    super({
      content: feed,
      extent: () => ({
        width: feed.bounds.width,
        height: feedRows(snapshot.peek(), Math.max(1, feed.bounds.width)).length,
      }),
    });
    this.snapshot = snapshot;
    this.preProcess = true;
    // После content (и полос): later in the array draws in front — маркер поверх ленты.
    this.markerCell = new MarkerCell(this);
    this.add(this.markerCell);
    // Любая смена смещения — позиция человека (клавиша, колесо, перетаскивание
    // полосы прокрутки): у нижней границы — продолжать следовать, выше — перестать.
    this.onMount(() => {
      this.bind(() => this.dy(), () => { this.syncFollow(); });
    });
  }

  /** Состояние маркера — читается MarkerCell'ом (он child, его рисует его draw). */
  markerVisible(): boolean {
    return this.markerOn;
  }

  override onEvent(ev: DispatchEvent): void {
    const inner = ev.event;
    if (inner.type === 'key') {
      // Модифицированные — не наши: Ctrl+PgUp и т.п. остаются тем, чем были.
      if (inner.ctrl || inner.alt || inner.shift) return;
      const pageKey = inner.key === 'pageup' || inner.key === 'pagedown';
      if (pageKey || this.state.focused) {
        if (this.handleKey(inner.key)) {
          ev.handled = true;
          this.syncFollow();
        }
        return;
      }
      // Не фокуса на ленте и не PgUp/PgDn — не трогать: в композере ↑/↓/Home/End
      // остаются клавишами редактора (их берёт цепь фокуса ниже по dispatch).
      return;
    }
    if (inner.type === 'wheel') {
      super.onEvent(ev);
      this.syncFollow();
      return;
    }
    super.onEvent(ev);
  }

  /**
   * Позиционирование с автоследованием конца. Смена чата в снимке — новый ряд:
   * followEnd возвращается к концу, маркер снимается. Дальше: при followEnd смещение
   * ставится на нижнюю границу ДО super.draw — тот пересчитает maxY по свежему
   * extent и клампит позиционирование, поэтому запись может быть выше прежнего
   * cached-maxY, это не ошибка; прирост содержимого при followEnd=false — маркер,
   * смещение не двигается.
   */
  override draw(ctx: DrawContext): void {
    const sessionId = this.snapshot.peek().sessionId;
    if (sessionId !== this.lastSessionId) {
      this.lastSessionId = sessionId;
      this.followEnd = true;
      this.markerOn = false;
    }
    const extHeight = this.extentOf().height;
    // Граница считается по размеру этого draw (та же формула, что у base.draw), а не
    // по кэшированному vpH: на первом draw кэш нулевой, и запись по нему ушла бы
    // за фактическую границу (сигнал delta показал бы больше, чем есть).
    const vpH = Math.max(0, ctx.size.height - (this.hbar !== undefined ? 1 : 0));
    const vpW = Math.max(0, ctx.size.width - (this.vbar !== undefined ? 1 : 0));
    if (this.followEnd) {
      const target = Math.max(0, extHeight - vpH);
      if (this.dy() !== target) this.dy.set(target);
      this.markerOn = false;
    } else if (extHeight > this.lastExtentHeight) {
      this.markerOn = true;
    }
    this.lastExtentHeight = extHeight;
    super.draw(ctx);
    // Позиция маркера — на последней видимой строке ленты, шириной по тексту
    // (не шире вьюпорта). Нулевая ширина — ничего не рисуется и hit-test его не берёт.
    this.markerCell.bounds = this.markerOn && vpH > 0 && vpW > 0
      ? { x: 0, y: vpH - 1, width: Math.min(vpW, stringWidth(NEW_MESSAGES_MARKER)), height: 1 }
      : { x: 0, y: 0, width: 0, height: 0 };
  }

  /** Пересчитать следование по текущему смещению и его границе. */
  private syncFollow(): void {
    this.followEnd = this.dy() >= this.maxY;
    if (this.followEnd) this.markerOn = false;
  }
}

/** Лента в прокручиваемом окне — FeedScroller: extent-thunk + прокрутка и позиция ленты. */
export function createFeedScroller(snapshot: Signal<SessionSnapshot>): FeedScroller {
  return new FeedScroller(snapshot);
}
