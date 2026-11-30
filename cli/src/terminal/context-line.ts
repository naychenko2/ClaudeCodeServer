// ContextLine — чистый форматтер адаптивной строки контекста (CLI-UI-3a, §3).
// Он не знает транспорта, терминала и источника фактов: принимает только известные поля
// и ширину терминала, возвращает ОДНУ строку. Широкая форма показывает все известные
// поля; при нехватке ширины поля выпадают по порядку: сначала модель, затем длинное имя
// чата (сначала до короткого имени, затем совсем), а маркер связи и словесное состояние
// остаются всегда — это то, без чего строка теряет смысл.
//
// Ширина меряется терминальными ячейками (не code unit UTF-16) — общими функциями
// tui/cells: тот же источник правды ширины, что у кадрового рендерера и списков.

import { cellWidth, truncateToCells } from '../tui/cells.ts';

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
