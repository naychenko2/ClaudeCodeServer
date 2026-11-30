// InlineSessionPresenter — строковый презентер живого сессии (CLI-TUI-5; §3 разреза
// полноэкранного клиента). Превращает semantic effects контроллера — строки его ленты
// (session/snapshot.ts) — в нынешние print/stream/status вызовы TerminalRenderer: ленту
// REPL'а и scrollback он даёт ровно те же, что печатал контроллер до выноса.
//
// Копии ленты и своего счётчика презентер не держит: источник правды — контроллер,
// здесь только адаптация к терминалу. Отсечку выдачи (`from`) даёт контроллер: он знает,
// сколько строк его ленты уже выведено. Порядок строк — порядок ленты; ничего не
// добавляется и не опускается. Печать идёт через renderer: он держит порядок относительно
// зоны ввода и строки контекста (external/hide/show), как держал до выноса.
// TUI читает тот же снимок напрямую (snapshot()/subscribe), минуя этот класс.

import { TerminalRenderer } from '../terminal/renderer.ts';
import type { FeedLine } from './snapshot.ts';

export class InlineSessionPresenter {
  private readonly renderer: TerminalRenderer;

  constructor(renderer: TerminalRenderer) {
    this.renderer = renderer;
  }

  /**
   * Вывести строки ленты от `from` до её текущего конца. Печать — ровно та же, что
   * делал контроллер напрямую: print для содержимого, error — для отказа (stderr),
   * status для состояния, stream для дельт, endStream для конца потока.
   */
  emitFeed(feed: readonly FeedLine[], from: number): void {
    for (let index = Math.max(0, from); index < feed.length; index += 1) {
      const line = feed[index]!;
      switch (line.kind) {
        // print(x,'error') и renderer.error(x) — разные слоты: первое остаётся в stdout
        // с маркером «! », второе идёт в stderr. Лента различает их видами.
        case 'print': this.renderer.print(line.text, line.style); break;
        case 'error': this.renderer.error(line.text); break;
        case 'status': this.renderer.status(line.text, line.style); break;
        case 'stream': this.renderer.stream(line.text); break;
        case 'endStream': this.renderer.endStream(); break;
        default: break;
      }
    }
  }
}
