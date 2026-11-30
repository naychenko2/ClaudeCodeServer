// Решения выхода и цепочка Ctrl+C (§5 разреза; CLI-TUI-5): что REPL делает со строкой
// и с нажатием — выходит, заканчивает текущее или продолжает. Здесь нет ни вывода, ни
// ANSI: решение — чистая функция по состоянию; печатает его владелец строки (repl.ts),
// а прерывание хода делает контроллер (session/controller.ts).
//
// Цепочка привязана к номеру хода (LiveSession.turnSeq): цепочка прерванного хода не
// переходит на ход, начатый другим клиентом без единого нажатия, и «подряд» считается
// отдельно в покое и в ходе.

/**
 * Что REPL делает со строкой. Выход не теряется даже тогда, когда строка пришла поверх
 * выполняющейся команды: он выполнится сразу после неё (`quit-after-current`), а не будет
 * отброшен, как прочие строки в этот момент (`skip-busy`).
 */
export type LineIntent = 'quit' | 'quit-after-current' | 'skip-busy' | 'run';

/** Любая форма записи «/quit» — и без аргументов, и с ними — это выход. */
const QUIT_LINE = /^\/quit(?:\s|$)/;

/** Разбор строки намерения: выход проверяется до занятости — он не теряется в занятом окне. */
export function lineIntent(raw: string, inFlight: boolean): LineIntent {
  if (QUIT_LINE.test(raw.trim())) return inFlight ? 'quit-after-current' : 'quit';
  return inFlight ? 'skip-busy' : 'run';
}

/** Результат Ctrl+C: `exit` — выйти из REPL, `clear` — снять текущую строку ввода. */
export type SigintAction = { exit: boolean; clear: boolean };

/**
 * Цепочка Ctrl+C. Во время хода: первый подряд — один Interrupt, второй подряд — выход
 * (без второго Interrupt). В покое: первый очищает ввод, второй подряд — выход
 * (§5 разреза). Ввод строки рвёт цепочку в обоих состояниях. Состояние занятости и
 * номер хода приходят аргументами (LiveSession.isBusy/turnSeq): цепочка не знает
 * контроллера и не печатает — она только решает «прервать / снять строку / выйти».
 */
export class InterruptChain {
  private idleCount = 0;
  private turnCount = 0;
  private lastTurnSeq: number | null = null;
  private exitRequested = false;

  /** Второй Ctrl+C подряд решил выход: цикл обязан не ждать следующей строки. */
  get exiting(): boolean {
    return this.exitRequested;
  }

  /** Ввод строки (Enter, выполненная строка) рвёт цепочку в обоих состояниях. */
  reset(): void {
    this.idleCount = 0;
    this.turnCount = 0;
    this.lastTurnSeq = null;
  }

  /**
   * Ctrl+C. `busy`/`turnSeq` — состояние живого хода; без живого хода — всегда ветка
   * покоя. Первый Ctrl+C в покое не засчитывается ходу, который начал не пользователь,
   * — иначе первый же Ctrl+C в этом ходе вышел бы вместо Interrupt.
   */
  press(busy: boolean, turnSeq: number): SigintAction {
    if (busy) {
      this.idleCount = 0; // Ctrl+C в покое не продолжает цепочку хода
      if (turnSeq !== this.lastTurnSeq) {
        this.turnCount = 0; // цепочка прошлого хода в новый не переходит
        this.lastTurnSeq = turnSeq;
      }
      this.turnCount += 1;
      if (this.turnCount === 1) return { exit: false, clear: false };
      this.exitRequested = true;
      return { exit: true, clear: true };
    }
    this.turnCount = 0; // цепочка хода не продолжается в покое
    this.idleCount += 1;
    if (this.idleCount === 1) return { exit: false, clear: true };
    this.exitRequested = true;
    return { exit: true, clear: true };
  }
}
