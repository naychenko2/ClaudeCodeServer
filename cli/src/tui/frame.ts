// TuiFrame — кадр как сетка дисплейных ячеек и его diff (CLI-TUI-6).
// Кадр адресуется ячейкой/Rect: компонент рисует текст в Rect из layout, diff сравнивает
// previous и next по ячейкам, выдаёт минимальные записи. Пустые (пробельные) ячейки —
// тоже состояние кадра: правка рядом с ними обязана их затереть, а full-кадр (первый,
// resize) пишет строки безусловно — на resize экран не чист, на нём старое содержимое.
//
// Нормализация входа кадра — здесь и только здесь (доработка CLI-TUI-9): серверный
// текст не исполняется терминалом. paintText — обязательная точка: любой источник
// (лента, имена проектов, справка, композер) рисует через неё, и никто не может
// провести OSC/CSI/control-байты в stdout мимо неё. Раскладка в display-строки —
// до покраски (layoutDisplayLines): \n делит текст на строки, длинная строка
// переносится по ширине — в кадр не попадает сырого \n никогда.
//
// Сам diff ничего не пишет: единственный писатель stdout — TuiScreen (tui/screen.ts).

import { cellWidth, graphemes, splitAtCells, truncateToCells } from './cells.ts';
import { sanitizeForTerminal } from '../terminal/sanitize.ts';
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
 * Нормализация входа кадра — единственная обязательная точка (доработка CLI-TUI-9, B1):
 * sanitizeForTerminal — общий санитизатор REPL и TUI (terminal/sanitize.ts), он снимает
 * OSC/DCS/CSI/ESC и прочие control-байты; \n и \t он оставляет (в REPL это разметка).
 * Кадр — сетка ячеек: \n остаётся разделителем строк (paintText рисует его как границу
 * строк внутри Rect), \r снимается (CR в diff-записи сдвинул бы курсор к col 0 мимо
 * Rect), \t раскрывается в четыре пробела (tab-стопов у сетки кадра нет).
 */
const TAB_SPACES = '    ';

export function normalizeFrameText(text: string): string {
  return sanitizeForTerminal(text).replace(/\r/g, '').replace(/\t/g, TAB_SPACES);
}

/**
 * Раскладка текста в display-строки ДО покраски (доработка CLI-TUI-9, B2): строка с \n
 * делится на display-строки, длинная — переносится по ширине в терминальных ячейках
 * (не code unit'ах): CJK/emoji и их кластеры не рвутся. Нормализация та же, что у
 * входа кадра: раскладка меряет и покраска пишет один и тот же текст. Ширина 0 —
 * места нет, строк нет.
 */
export function layoutDisplayLines(lines: readonly string[], width: number): string[] {
  if (width <= 0) return [];
  const display: string[] = [];
  for (const line of lines) {
    for (const piece of normalizeFrameText(line).split('\n')) {
      wrapDisplayLine(piece, width, display);
    }
  }
  return display;
}

/** Перенос одного \n-куска по ширине в display-строки; граница — целая графема. */
function wrapDisplayLine(piece: string, width: number, out: string[]): void {
  if (piece === '') {
    out.push('');
    return;
  }
  if (cellWidth(piece) <= width) {
    out.push(piece);
  } else {
    let rest = piece;
    while (cellWidth(rest) > width) {
      const { head, tail } = splitAtCells(rest, width);
      // Ширина меньше одной графемы — переносить некуда: отдаём как есть, обрежет покраска.
      if (head === '') {
        out.push(rest);
        return;
      }
      out.push(head);
      rest = tail;
    }
    out.push(rest);
  }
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

  /**
   * Покрасить текст внутри Rect (с его левым верхним углом). Вход кадра нормализуется
   * здесь — обязательная точка кадра (normalizeFrameText): никакой источник не проводит
   * серверные OSC/CSI/control-байты в stdout мимо неё. Текст с \n рисуется построчно
   * внутри Rect (строка i — в row rect.y+i, за rect.height не выходит); за правый
   * край — обрезка по ячейкам. Пустой Rect — no-op.
   */
  paintText(rect: Rect, text: string): void {
    if (rect.width <= 0 || rect.height <= 0 || text === '') return;
    const clean = normalizeFrameText(text);
    if (clean === '') return;
    const lines = clean.split('\n');
    const height = Math.min(lines.length, rect.height);
    for (let index = 0; index < height; index += 1) {
      const row = this.rows[rect.y + index];
      if (row === undefined) return;
      const line = lines[index]!;
      const fitted = cellWidth(line) > rect.width ? truncateToCells(line, rect.width) : line;
      let col = rect.x;
      for (const cluster of graphemes(fitted)) {
        if (col >= rect.x + rect.width) break;
        this.setCell(row, col, cluster.text, cluster.width);
        col += cluster.width;
      }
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
