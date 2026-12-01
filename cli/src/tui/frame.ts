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
// Ячейка несёт стиль (CLI-TUI-11): роль элемента из палитры tui/palette.ts, не цвет и не
// строку SGR. Кадр хранит его как часть состояния, diff сравнивает вместе с текстом, а
// исполняет — только TuiScreen: он один переводит стиль в SGR и знает, есть ли в этом
// терминале цвет.
//
// Сам diff ничего не пишет: единственный писатель stdout — TuiScreen (tui/screen.ts).

import { cellWidth, graphemes, splitAtCells, truncateToCells } from './cells.ts';
import { sanitizeForTerminal } from '../terminal/sanitize.ts';
import type { Rect } from './layout.ts';
import type { StyleId } from './palette.ts';

/**
 * Ячейка кадра: графемный кластер, его ширина (1 или 2; 0 — продолжение wide-символа)
 * и стиль (CLI-TUI-11). Стиль — часть состояния ячейки, а не украшение: заливка
 * выбранной строки и приглушённая meta — то же различие, что сам текст, и diff
 * обязан его заметить. Значения — только из палитры (tui/palette.ts).
 */
export type Cell = { ch: string; width: number; style: StyleId };

/** Незменяемый снимник кадра: rows.length === height, width каждой строки === frame.width. */
export type Frame = { width: number; height: number; rows: Cell[][] };

/** Ряд одного стиля внутри записи diff. */
export type FrameSegment = { text: string; style: StyleId };

/**
 * Одна запись diff: ряды, начинающиеся в (row, col); col — ячейка, не code unit.
 * Рядов несколько, когда строка после col разноцветная: каждый — свой SGR.
 */
export type FrameWrite = { row: number; col: number; segments: FrameSegment[] };

export type FrameDiff = {
  /** true — кадр несравним с previous (первый кадр, смена размера, resize): писать всё. */
  full: boolean;
  writes: FrameWrite[];
};

function emptyRow(width: number): Cell[] {
  const row: Cell[] = [];
  for (let col = 0; col < width; col += 1) row.push({ ch: ' ', width: 1, style: 'default' });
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
   *
   * Стиль (CLI-TUI-11) — роль элемента из палитры; по умолчанию 'default' — терминальные
   * цвета пользователя. Заликается ровно то, что нарисовано: Rect не закрашивается сам,
   * фон выбранной строки даёт её же текст, дополненный до ширины (fitLine в view.ts).
   */
  paintText(rect: Rect, text: string, style: StyleId = 'default'): void {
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
        this.setCell(row, col, cluster.text, cluster.width, style);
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

  private setCell(row: Cell[], col: number, ch: string, width: number, style: StyleId): void {
    row[col] = { ch, width, style };
    // wide-символ занимает две ячейки: продолжение не может остаться старым текстом —
    // иначе diff посчитал бы его неизменным и оставил бы на экране мусор.
    // Продолжение несёт тот же стиль: его фон — часть заливки той же ячейки.
    if (width === 2 && col + 1 < this.width) row[col + 1] = { ch: '', width: 0, style };
  }
}

/** Строка неизменна только при том же тексте И тех же стилях: заливка — тоже изменение. */
function rowEquals(previous: Cell[], next: Cell[]): boolean {
  for (let col = 0; col < next.length; col += 1) {
    const prev = previous[col]!;
    const cell = next[col]!;
    if (prev.ch !== cell.ch || prev.width !== cell.width || prev.style !== cell.style) return false;
  }
  return true;
}

/**
 * Ряды строки от col до её конца, склеенные по стилю: соседние ячейки одного стиля —
 * один ряд (одна SGR), смена стиля — новый ряд. Пустых рядов нет: ряд без текста
 * ничего бы не сказал терминалу.
 */
function rowSegments(row: Cell[], from: number): FrameSegment[] {
  const segments: FrameSegment[] = [];
  let text = '';
  let style: StyleId | null = null;
  for (let col = from; col < row.length; col += 1) {
    const cell = row[col]!;
    if (style === null || cell.style !== style) {
      if (text !== '') segments.push({ text, style: style! });
      text = '';
      style = cell.style;
    }
    text += cell.ch;
  }
  if (text !== '') segments.push({ text, style: style! });
  return segments;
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
      writes.push({ row, col: 0, segments: rowSegments(next.rows[row]!, 0) });
    }
    return { full: true, writes };
  }
  for (let row = 0; row < next.height; row += 1) {
    const prevRow = previous!.rows[row]!;
    const nextRow = next.rows[row]!;
    if (rowEquals(prevRow, nextRow)) continue; // строка целиком одинаковая — и по тексту, и по стилям
    let col = 0;
    while (col < next.width) {
      const prev = prevRow[col]!;
      const cell = nextRow[col]!;
      if (prev.ch !== cell.ch || prev.width !== cell.width || prev.style !== cell.style) break;
      col += Math.max(1, cell.width);
    }
    // Отличающаяся строка пишется безусловно: текст из пробелов — затирание старого
    // хвоста; без этой записи он оставался бы на экране до ближайшего resize.
    writes.push({ row, col, segments: rowSegments(nextRow, col) });
  }
  return { full: false, writes };
}
