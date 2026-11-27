// ContextLine — чистый форматтер адаптивной строки контекста (CLI-UI-3a, §3).
// Он не знает транспорта, терминала и источника фактов: принимает только известные поля
// и ширину терминала, возвращает ОДНУ строку. Широкая форма показывает все известные
// поля; при нехватке ширины поля выпадают по порядку: сначала модель, затем длинное имя
// чата (сначала до короткого имени, затем совсем), а маркер связи и словесное состояние
// остаются всегда — это то, без чего строка теряет смысл.
//
// Ширина меряется в терминальных ячейках, а не в code unit UTF-16: кириллица — 1,
// комбинирующие диакритики — 0, широкий (CJK) и emoji — 2. Сокращение идёт по code
// point'ам: surrogate pair (emoji) не разрывается никогда — половина пары не символ,
// и терминал показал бы её мусором.

/** Состояние, которое знает клиент: то же, что держит контроллер живого хода. */
export type ContextKind = 'idle' | 'working' | 'permission' | 'ready' | 'error';
/** Состояние транспорта: жив, восстанавливается, закрыт. */
export type ContextConnection = 'online' | 'reconnecting' | 'offline';

/**
 * Известные на данный момент факты. Поле отсутствует — его ещё не знаю: форматтер
 * опускает его честно (до `session_started` модели в строке нет), а не выдумывает.
 */
export type ContextFacts = {
  /** null — личное пространство (чаты без проекта). */
  projectId?: string | null;
  projectName?: string;
  /** null — чат не открыт: имя чата в строке нет, это не ошибка. */
  chatName?: string | null;
  /** null — модель ещё не приходила (session_started): поле честно опускается. */
  model?: string | null;
  connection?: ContextConnection;
  kind?: ContextKind;
  /** Словесное состояние («готов к вводу», «ход идёт») — остаётся в строке всегда. */
  stateText?: string;
};

/**
 * Маркер состояния — тот же набор, что в макете hybrid.html: › покой, ● ход идёт,
 * ! ждёт решения, ✓ готов, ✗ ошибка. Знак, а не цвет: при NO_COLOR строка читается
 * так же, как с цветом.
 */
export const KIND_MARK: Record<ContextKind, string> = {
  idle: '›',
  working: '●',
  permission: '!',
  ready: '✓',
  error: '✗',
};

/** Маркер связи: ✓ жив, ~ восстанавливается, ✗ закрыта. */
export const CONNECTION_MARK: Record<ContextConnection, string> = {
  online: '✓',
  reconnecting: '~',
  offline: '✗',
};

/** Ниже этой ширины широкая форма («проект / чат · модель · связь … · состояние») не умещается никогда. */
const WIDE_MIN_WIDTH = 56;

const HORIZONTAL: number[][] = [
  // Wide / Fullwidth по EastAsianWidth.txt (W): CJK, корейские слоги, полноширинные формы.
  [0x1100, 0x115F], [0x2E80, 0x303E], [0x3041, 0x33FF], [0x3400, 0x4DBF], [0x4E00, 0x9FFF],
  [0xA000, 0xA4CF], [0xA960, 0xA97F], [0xAC00, 0xD7A3], [0xF900,0xFAFF], [0xFE10, 0xFE19],
  [0xFE30, 0xFE6F], [0xFF00, 0xFF60], [0xFFE0, 0xFFE6],
  // Emoji и расширенные блоки (W): символы, пиктограммы, вспомогательные плоскости.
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
  if (inRanges(cp, HORIZONTAL)) return 2;
  return 1;
}

/** Ширина текста в терминальных ячейках (code point'ы, не code unit'ы). */
export function cellWidth(text: string): number {
  let cells = 0;
  for (const ch of text) cells += charCells(ch.codePointAt(0)!);
  return cells;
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

/** Имя чата для узкой формы: первое слово (тот же приём, что «Макет CLI» → «CLI» в макете). */
function shortChatName(name: string): string {
  const first = name.split(/\s+/)[0] ?? '';
  return first !== '' ? first : name;
}

/**
 * Собрать строку по ширине: перебрать формы от полной к минимальной и вернуть первую,
 * которая умещается. Порядок выпадения — часть контракта: модель раньше имени чата,
 * связь и словесное состояние не выпадают никогда (при пустом состоянии остаётся
 * хотя бы маркер связи — строка без состояния всё равно говорит, что связи живы).
 */
export function formatContextLine(facts: ContextFacts, width: number): string {
  // Чего нет — того в строке нет; чем строка обязана говорить всегда — маркер
  // состояния в начале и связь. Значения по умолчанию — только эти два.
  const mark = KIND_MARK[facts.kind ?? 'idle'];
  const connMark = CONNECTION_MARK[facts.connection ?? 'online'];
  const chat = facts.chatName ?? '';
  const project = facts.projectName ?? '';
  const state = facts.stateText ?? '';
  // Маркер состояния — первое, что видно в строке (тот же знак, что context-mark
  // макета); разделитель после него не нужен: маркер и так отделён от текста.
  const head = `❯ ${mark} `;

  const wideContext = chat === '' ? project : `${project} / ${chat}`;
  const forms: string[] = [];
  if (width >= WIDE_MIN_WIDTH) {
    forms.push(
      facts.model === null
        ? `${head}${wideContext} · связь ${connMark} · ${state}`
        : `${head}${wideContext} · ${facts.model} · связь ${connMark} · ${state}`,
    );
  }
  if (chat !== '') {
    forms.push(`${head}${project} / ${shortChatName(chat)} · связь ${connMark} · ${state}`);
    forms.push(`${head}${project} / ${truncateToCells(chat, 12)} · связь ${connMark} · ${state}`);
  }
  if (project !== '') forms.push(`${head}${project} · связь ${connMark} · ${state}`);
  const minimal = state === '' ? `${head}· связь ${connMark}` : `${head}· связь ${connMark} · ${state}`;
  forms.push(minimal);

  for (const form of forms) {
    if (cellWidth(form) <= width) return form;
  }
  // Ни одна форма не умещается: последние ячейки уходят из середины строки — маркер
  // состояния с началом и «связь» с концом остаются, их всегда видно.
  const prefix = `${head}· `;
  const suffix = ` · связь ${connMark}`;
  const budget = Math.max(0, width - cellWidth(prefix) - cellWidth(suffix));
  const mid = '…'.repeat(budget);
  const line = `${prefix}${mid}${suffix}`;
  if (cellWidth(line) <= width) return line;
  // Даже «· · связь» не умещается (терменал уже 12 ячеек — вне живого диапазона):
  // остаётся самое короткое, что ещё говорит состояние и связь.
  return truncateToCells(`${head}связь ${connMark}`, width);
}
