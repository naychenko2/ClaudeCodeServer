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
import { statusRole } from './theme.ts';
import { markdownSpans, type MarkdownSpan } from './markdown.ts';

/**
 * Тон строки ленты — семантический, не цвет: цвет резолвится в draw из статусной роли
 * темы (CLI-W2-4), смысл несёт маркер ('! ', '✓ ', '· ', '› ') и текст.
 */
type FeedTone = 'primary' | 'muted' | 'error' | 'success';

/**
 * Стиль строки снимка → тон ленты (CLI-W2-4): существующий словарь статусов
 * (RendererStyle тех же префиксов, что у REPL-презентера: '! ', '✓ '), а не новая
 * схема. Маркер print-строки следует тону: 'error' → '! ', 'success' → '✓ ' — тот же
 * знак, что печатает inline-путь; status-событие сохраняет '· ' — его знак состояния,
 * цвет добавляет серьёзность, текст — исход.
 */
const TONE_BY_STYLE: Partial<Record<RendererStyle, FeedTone>> = {
  error: 'error',
  success: 'success',
  muted: 'muted',
};
/** Префикс print-строки по тону — те же маркеры, что у renderer.PREFIX. */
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
 * замера ширины, иначе съел бы место под текст. Префикс 2 колонки; перенос — на width-2.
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
        emit(PRINT_PREFIX[tone] ?? '› ', line.text, tone);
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
  for (const line of wrapText(fullText, Math.max(1, width - 2))) {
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
    // Статусные тона — из статусных ролей темы (CLI-W2-4): тот же текст, что рисует
    // маркер и строка, цвет — только носитель серьёзности, никогда не единственный.
    const statusFg: Record<FeedTone, Color> = {
      primary: win.fg,
      muted: mutedFg,
      error: statusRole(ctx, 'error').fg,
      success: statusRole(ctx, 'success').fg,
    };
    ctx.fill(' ', { fg: win.fg, bg: win.bg });
    const rows = feedRows(this.snapshot(), ctx.size.width);
    for (let i = 0; i < rows.length; i += 1) {
      const row = rows[i]!;
      const fg = statusFg[row.tone];
      // ctx.text применяет библиотечный sanitize буфера: оставшиеся C1 до терминала не дойдут.
      // Span'ы кладутся по позиции: x двигается на display-width предыдущего фрагмента.
      let x = 0;
      for (const span of row.spans) {
        ctx.text(x, i, span.text, { fg, bg: win.bg, attrs: span.attrs });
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

/**
 * Лента в прокручиваемом окне: Scroller с extent-thunk — высота перечитывается на каждый
 * draw (тот путь, что закрыт в прототипе), поэтому длинная лента не обрезается кадром.
 */
export function createFeedScroller(snapshot: Signal<SessionSnapshot>): Scroller {
  const feed = new FeedView(snapshot);
  return new Scroller({
    content: feed,
    extent: () => ({
      width: feed.bounds.width,
      height: feedRows(snapshot.peek(), Math.max(1, feed.bounds.width)).length,
    }),
  });
}
