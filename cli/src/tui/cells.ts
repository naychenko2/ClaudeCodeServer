// DisplayCells — единая мера терминальной ширины (CLI-TUI-6).
// Ширина мерится в терминальных ячейках, а не в code unit'ах UTF-16: кириллица — 1,
// комбинирующие диакритики — 0, широкий (CJK) и emoji — 2. Обход — по code point'ам:
// surrogate pair (emoji) либо входит целиком, либо снимается целиком — половина пары
// не символ, и терминал показал бы её мусором.
//
// Это единственный источник ширины для REPL-пути клиента: строки контекста
// (context-line), списки команд и диалоги разрешений (terminal/commands.ts,
// terminal/permissions.ts) мерят на этих же функциях. Соседние реализации ширины —
// два источника правды, которые разъезжаются на первом же CJK.

/**
 * Wide / Fullwidth по EastAsianWidth.txt (W): CJK, корейские слоги, полноширинные
 * формы, emoji и расширенные плоскости.
 */
const WIDE: number[][] = [
  [0x1100, 0x115F], [0x2E80, 0x303E], [0x3041, 0x33FF], [0x3400, 0x4DBF], [0x4E00, 0x9FFF],
  [0xA000, 0xA4CF], [0xA960, 0xA97F], [0xAC00, 0xD7A3], [0xF900, 0xFAFF], [0xFE10, 0xFE19],
  [0xFE30, 0xFE6F], [0xFF00, 0xFF60], [0xFFE0, 0xFFE6],
  [0x1F000, 0x1FAFF], [0x1FC00, 0x1FFFD], [0x20000, 0x2FFFD], [0x30000, 0x3FFFD],
];
const ZWJ = 0x200D;
/** Диакритики, прилипающие к предыдущему символу: своей ячейки не занимают. */
const COMBINING: number[][] = [
  [0x0300, 0x036F], [0x0483, 0x0489], [0x0591, 0x05BD], [0x0610, 0x061A], [0x064B, 0x065F],
  [0x0670, 0x0670], [0x06D6, 0x06DC], [0x0E31, 0x0E31], [0x0E48, 0x0E4B], [0x20D0, 0x20F0],
  [0xFE00, 0xFE0F], [0xFE20, 0xFE2F],
];

function inRanges(cp: number, ranges: number[][]): boolean {
  for (let index = 0; index < ranges.length; index += 1) {
    const range = ranges[index]!;
    if (cp >= range[0]! && cp <= range[1]!) return true;
  }
  return false;
}

function charCells(cp: number): number {
  if (cp === ZWJ) return 0;
  if (inRanges(cp, COMBINING)) return 0;
  if (inRanges(cp, WIDE)) return 2;
  return 1;
}

/** Ширина текста в терминальных ячейках (code point'ы, не code unit'ы). */
export function cellWidth(text: string): number {
  let cells = 0;
  for (const ch of text) cells += charCells(ch.codePointAt(0)!);
  return cells;
}

/**
 * Разбить текст на графемные кластеры: base + прилипшие combining/ZWJ-продолжения.
 * Cluster — минимальная единица кадра: wide-символ занимает две ячейки, и половина
 * surrogate pair в кадр не попадает никогда.
 */
export type GraphemeCluster = { text: string; width: number };

export function graphemes(text: string): GraphemeCluster[] {
  const out: GraphemeCluster[] = [];
  let text_ = '';
  let width = 0;
  for (const ch of text) {
    const w = charCells(ch.codePointAt(0)!);
    if (text_ === '') {
      text_ = ch;
      width = w;
      continue;
    }
    if (w === 0) {
      // combining/ZWJ прилипают к открытому кластеру своей шириной.
      text_ += ch;
      continue;
    }
    out.push({ text: text_, width });
    text_ = ch;
    width = w;
  }
  if (text_ !== '') out.push({ text: text_, width });
  return out;
}

/**
 * Сократить до max ячеек, добавив «…» вместо снятого. Обход по code point'ам:
 * surrogate pair (emoji) либо входит целиком, либо снимается целиком — половины пары
 * в результате нет никогда. max < 2 — одна «…» (пустая строка ничего не сказала бы).
 */
export function truncateToCells(text: string, max: number): string {
  if (max < 0) return '';
  if (cellWidth(text) <= max) return text;
  if (max < 2) return '…';
  const limit = max - 1; // ячейки под содержимое, одна — под «…»
  let cells = 0;
  let taken = '';
  for (const ch of text) {
    const width = charCells(ch.codePointAt(0)!);
    if (cells + width > limit) break;
    taken += ch;
    cells += width;
  }
  return `${taken}…`;
}

/**
 * Разрезать ровно на cells ячеек. Граница внутри кластера (combining, ZWJ) сдвигается
 * к его концу: половины кластера в результате нет никогда.
 */
export function splitAtCells(text: string, cells: number): { head: string; tail: string } {
  if (cells <= 0) return { head: '', tail: text };
  const clusters = graphemes(text);
  let taken = 0;
  let head = '';
  let index = 0;
  for (; index < clusters.length; index += 1) {
    const cluster = clusters[index]!;
    if (taken + cluster.width > cells) break;
    head += cluster.text;
    taken += cluster.width;
  }
  const tail = clusters.slice(index).map((cluster) => cluster.text).join('');
  return { head, tail };
}

/** Строка ровно на width ячеек: лишнее обрезается с «…», недостающее дополняется пробелами. */
export function fitLine(text: string, width: number): string {
  if (width <= 0) return '';
  const fitted = truncateToCells(text, width);
  const pad = width - cellWidth(fitted);
  return pad > 0 ? fitted + ' '.repeat(pad) : fitted;
}
