// FeedView — перенос FeedLine/SessionSnapshot в display-строки ленты (CLI-TUI-16),
// аналог feedLinesOfSnapshot из tui/view.ts для экрана @jsvision.
//
// Два контракта санитизации (разбор jsvision-prototype README, «Два контракта
// санитизации»): каждая внешняя строка сначала проходит существующий sanitizeForTerminal
// — он снимает OSC/CSI целиком, чтобы `[31m` и `]0;owned` не дошли до пользователя;
// оставшиеся C1 снимает библиотечный буфер (он их не пропускает). Ни одна из двух
// сама по себе инвариант не закрывает — порядок именно такой.
//
// Ширины и перенос — средствами библиотеки: wrapText/stringWidth мерят по code point
// с шириной wide=2 (та же семантика, что у наших cells.ts; CJK и эмодзи включаются).
// Прокрутка — родительский Scroller: wheel доставляется только hit-view без bubbling
// (event/hit-test.js), поэтому единственная строка адаптации — передать событие
// родителю. Отдельного глобального wheel-обработчика нет.

import { Scroller, View, wrapText, type DispatchEvent, type DrawContext, type Signal, type Size2D } from '@jsvision/ui';
import { sanitizeForTerminal } from '../../terminal/sanitize.ts';
import type { SessionSnapshot } from '../../session/snapshot.ts';

type FeedTone = 'primary' | 'muted' | 'error';

/** Строка ленты после переноса; тон разрешает цвет в draw, из ролей темы — literal-цветов нет. */
export type FeedRow = { text: string; tone: FeedTone };

/**
 * Строки ленты в порядке появления: print/status/error — готовые строки, последовательные
 * stream-куски склеиваются в один блок ответа (как в tui/view.ts). Открытый поток — ОДНА
 * строка с каретой на конце открытой части; print/error/status-событие закрывают его перед
 * собой, поэтому гостевая строка встаёт между частями ответа, а не перед ним целиком
 * (семантика feedLinesOfSnapshot, tui/view.ts:231-267). streamTail снимка — тот же текст,
 * что куски в feed: отдельной строкой его нет — ответ в ленте ровно один раз.
 * Каждая внешняя строка проходит sanitizeForTerminal ДО переноса: мусор снимается до
 * замера ширины, иначе съел бы место под текст. Префикс 2 колонки; перенос — на width-2.
 */
export function feedRows(snapshot: SessionSnapshot, width: number): FeedRow[] {
  const out: FeedRow[] = [];
  const emit = (prefix: string, rawText: string, tone: FeedTone): void => {
    for (const raw of sanitizeForTerminal(rawText).split('\n')) {
      for (const wrapped of wrapText(raw, Math.max(1, width - 2))) out.push({ text: prefix + wrapped, tone });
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
      case 'print':
        // Гостевая строка приходит между кусками ответа: перед ней открытый поток
        // закрывается с кареткой — после строки он продолжится новой частью.
        flushStream(true);
        emit('› ', line.text, line.style === 'muted' ? 'muted' : 'primary');
        break;
      case 'error':
        flushStream(true);
        emit('! ', line.text, 'error');
        break;
      case 'status':
        // Транзиентный прогресс («Размышление…») в ленте не оставляют — только событие (тот же
        // смысл, что у feedLinesOfSnapshot: event-отметку знает контроллер, не рендер).
        // Поток перед событием закрывается без каретки: «Итог:» идёт после конца потока.
        if (!line.event) break;
        flushStream(false);
        emit('· ', line.text, 'muted');
        break;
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
    const errorFg = ctx.role('dangerText').fg;
    ctx.fill(' ', { fg: win.fg, bg: win.bg });
    const rows = feedRows(this.snapshot(), ctx.size.width);
    for (let i = 0; i < rows.length; i += 1) {
      const row = rows[i]!;
      const fg = row.tone === 'muted' ? mutedFg : row.tone === 'error' ? errorFg : win.fg;
      // ctx.text применяет библиотечный sanitize буфера: оставшиеся C1 до терминала не дойдут.
      ctx.text(0, i, row.text, { fg, bg: win.bg });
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
