// TuiFrame — кадр как сетка дисплейных ячеек и его diff (CLI-TUI-6).
// Кадр адресуется ячейкой/Rect: компонент рисует текст в Rect из layout, diff сравнивает
// previous и next по ячейкам и выдаёт минимальные записи. Пустые (пробельные) ячейки —
// тоже состояние кадра: правка рядом с ними обязана их затереть, а full-кадр (первый,
// resize) пишет строки безусловно — на resize экран не чист, на нём старое содержимое.
//
// Сам diff ничего не пишет: единственный писатель stdout — TuiScreen (tui/screen.ts).

import { cellWidth, graphemes, truncateToCells } from './cells.ts';
import type { Rect } from './layout.ts';

/** Ячейка кадра: графемный кластер и его ширина (1 или 2; 0 — продолжение wide-символа). */
export type Cell = { ch: string; width: number };

/** Незменяемый снимник кадра: rows.length === height, width каждой строки === frame.width. */
export type Frame = { width: number; height: number; rows: Cell[][] };

/** Одна запись diff: текст, начинающийся в (row, col); col — ячейка, не code unit. */
export type FrameWrite = { row: number; col: number; text: string };

export type FrameDiff = {
  /** true — кадр несравним с previous (первый кадр, смена размера, resize): писать всё. */
  full: boolean;
  writes: FrameWrite[];
};

function emptyRow(width: number): Cell[] {
  const row: Cell[] = [];
  for (let col = 0; col < width; col += 1) row.push({ ch: ' ', width: 1 });
  return row;
}

/**
 * Изменяемая сетка кадра. paintText рисует строку в Rect: правый край Rect обрезает
 * по ячейкам (truncateToCells), за пределы Rect выход не попадает никогда.
 */
export class FrameBuffer {
  readonly width: number;
  readonly height: number;
  private rows: Cell[][];

  constructor(width: number, height: number) {
    this.width = Math.max(0, Math.floor(width));
    this.height = Math.max(0, Math.floor(height));
    this.rows = [];
    for (let row = 0; row < this.height; row += 1) this.rows.push(emptyRow(this.width));
  }

  /** Покрасить текст внутри Rect (с его левым верхним углом). Пустой Rect — no-op. */
  paintText(rect: Rect, text: string): void {
    if (rect.width <= 0 || rect.height <= 0 || text === '') return;
    const row = this.rows[rect.y];
    if (row === undefined) return;
    const line = cellWidth(text) > rect.width ? truncateToCells(text, rect.width) : text;
    let col = rect.x;
    for (const cluster of graphemes(line)) {
      if (col >= rect.x + rect.width) break;
      this.setCell(row, col, cluster.text, cluster.width);
      col += cluster.width;
    }
  }

  /** Незменяемый снимник текущего состояния сетки. */
  snapshot(): Frame {
    return {
      width: this.width,
      height: this.height,
      rows: this.rows.map((row) => row.map((cell) => ({ ...cell }))),
    };
  }

  private setCell(row: Cell[], col: number, ch: string, width: number): void {
    row[col] = { ch, width };
    // wide-символ занимает две ячейки: продолжение не может остаться старым текстом —
    // иначе diff посчитал бы его неизменным и оставил бы на экране мусор.
    if (width === 2 && col + 1 < this.width) row[col + 1] = { ch: '', width: 0 };
  }
}

function rowText(row: Cell[]): string {
  return row.map((cell) => cell.ch).join('');
}

/**
 * Сравниить previous и next. Несравнимые кадры (null, другой размер) — full: писать
 * все строки безусловно, включая пробельные. «Экран чист» для full кадра — неверно на
 * resize: после смены размера терминал сохраняет старое содержимое (и старую запись
 * кадра за пределами новой ширины), и пробельная строка — ровно то, что её затирает
 * (тот же смысл, что безусловная запись отличающейся строки ниже).
 * Сравнимые — строковые runs: одинаковые строки не порождают записей вообще;
 * отличающаяся строка — одна запись от первой differing ячейки до конца строки
 * (хвост переписывается разом — это проще и короче, чем разбросанные правки),
 * писать её нужно безусловно: текст из пробелов — затирание старого хвоста,
 * пустые ячейки — состояние кадра и правка обязана их затереть (шапка файла).
 */
export function diffFrames(previous: Frame | null, next: Frame): FrameDiff {
  const comparable =
    previous !== null && previous.width === next.width && previous.height === next.height;
  const writes: FrameWrite[] = [];
  if (!comparable) {
    for (let row = 0; row < next.height; row += 1) {
      writes.push({ row, col: 0, text: rowText(next.rows[row]!) });
    }
    return { full: true, writes };
  }
  for (let row = 0; row < next.height; row += 1) {
    const prevRow = previous!.rows[row]!;
    const nextRow = next.rows[row]!;
    if (rowText(prevRow) === rowText(nextRow)) continue; // строка целиком одинаковая
    let col = 0;
    while (col < next.width) {
      const prev = prevRow[col]!;
      const cell = nextRow[col]!;
      if (prev.ch !== cell.ch || prev.width !== cell.width) break;
      col += Math.max(1, cell.width);
    }
    let text = '';
    for (let c = col; c < next.width; c += 1) text += nextRow[c]!.ch;
    // Отличающаяся строка пишется безусловно: текст из пробелов — затирание старого
    // хвоста; без этой записи он оставался бы на экране до ближайшего resize.
    writes.push({ row, col, text });
  }
  return { full: false, writes };
}
