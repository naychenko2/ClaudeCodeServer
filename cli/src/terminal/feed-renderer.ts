// FeedBackedRenderer — писатель отчётности для полноэкранного пути (доработка CLI-TUI-9:
// «печать команд ломает кадр»). Тот же контракт TerminalRenderer, но stdout ему не нужен:
// каждая строка — semantic effect живой ленты (FeedLine из session/snapshot.ts), а её
// рисует кадр. Прямая запись в stdout в alternate screen сдвигает строки терминала, и
// модель экрана рассинхронизируется: навигатор, статус и композер остаются разъехатыми.
// Поэтому здесь нет ни одной записи в out/err.
//
// Класс — не отдельный контракт: команды и швы вызывают те же методы, что в REPL, и
// получают те же FeedLine, что пишет контроллер. Слоты разведены видами, как в ленте:
// print → строка ленты, error → строка отказа, status → строка состояния, stream → кусок
// потока. Пустая строка в ленту не идёт: каждый метод возвращает на пустом тексте
// (в REPL пустая строка — разделитель вывода, в ленте она была бы пустой строкой).
//
// Строка контекста REPL (setContext/refreshContext/clearStatusLine) в TUI не рисуется:
// экран B держит свой контекст сам (header/status), и вторая строка о том же была бы
// дефектом. Факты setContext всё же накапливает (наследник): width — единственный
// живой размер, который он даёт, — читается форматтерами списков.

import { type FeedLine } from '../session/snapshot.ts';
import { type RendererStyle, TerminalRenderer } from './renderer.ts';

export class FeedBackedRenderer extends TerminalRenderer {
  private readonly sink: (line: FeedLine) => void;

  constructor(sink: (line: FeedLine) => void) {
    super();
    this.sink = sink;
  }

  override print(text: string, style: RendererStyle = 'plain'): void {
    if (text === '') return;
    this.sink({ kind: 'print', text, style });
  }

  override error(text: string): void {
    if (text === '') return;
    this.sink({ kind: 'error', text });
  }

  override status(text: string, kind: RendererStyle = 'muted'): void {
    if (text === '') return;
    this.sink({ kind: 'status', text, style: kind });
  }

  /** Кусок потока — тот же вид ленты, что у контроллера: карету рисует кадр. */
  override stream(text: string): void {
    if (text === '') return;
    this.sink({ kind: 'stream', text });
  }

  override endStream(): void {
    this.sink({ kind: 'endStream' });
  }

  /**
   * Рамка стартовой шапки — собственная разметка TerminalRenderer; в ленте её аналога
   * нет: строка шапки остаётся текстом без рамки (в TUI шапка и не печатается).
   */
  override frame(text: string, _width: number): void {
    this.print(text, 'plain');
  }

  /** Всплывающая подсказка: тот же список, что print; выбор — стиль «selected». */
  override suggestions(lines: readonly string[], selectedIndex: number): void {
    lines.forEach((line, index) => {
      this.print(line, index === selectedIndex ? 'selected' : 'muted');
    });
  }

  /**
   * Строка контекста REPL в TUI не рисуется: экран B держит свой контекст сам
   * (header/status), и вторая строка о том же была бы дефектом. setContext базового класса
   * остаётся: он накапливает факты (из них он и зовёт refreshContext — здесь no-op).
   */
  override refreshContext(_width?: number): void {}

  override clearStatusLine(): void {}
}
