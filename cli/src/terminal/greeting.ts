// Стартовая шапка: вывод при интерактивном запуске — заголовок, вход, подсказка
// (эталон: docs/mockups/cli-terminal-v1.html, resetScenario). В pipe шапка не печатается
// вовсе: до этой функции index.ts на не-TTY не доходит, и машинный вывод под пайп не ломается.

import { type TerminalRenderer } from './renderer.ts';

/** Верхняя граница шапки: 80 колонок — ширина макета; более широкий терминар её не растягивает. */
const BANNER_MAX_WIDTH = 80;
/** Уже этой ширины терминала рамка не умещается (заголовок с полями): шапка опускается до простой строки. */
const BANNER_FRAME_MIN_WIDTH = 41;

/** Подсказка одной строкой, в тоне существующих подсказок CLI: /help перечисляет команды, /quit выходит. */
export const STARTUP_HINT = '/help — команды, /quit — выход';

export type StartupInfo = { version: string; username: string; serverUrl: string };

/**
 * Шапка перед первым приглашением: заголовок в акцентной рамке (box-drawing) по ширине
 * терминала, пустая строка, строка входа (success), подсказка. Ширина — не шире терминала
 * и не шире 80; на узком терминале (ниже BANNER_FRAME_MIN_WIDTH) — простая строка без рамки.
 * Цветом рамку красит renderer (TerminalRenderer.frame); без цвета — та же шапка без окраски.
 */
export function printStartupBanner(
  renderer: TerminalRenderer,
  info: StartupInfo,
  columns: number | undefined,
): void {
  const title = `AI Home CLI · ${info.version}`;
  const width = Math.min(columns ?? BANNER_MAX_WIDTH, BANNER_MAX_WIDTH);
  if (width >= BANNER_FRAME_MIN_WIDTH) {
    renderer.frame(title, width);
  } else {
    renderer.print(title, 'muted');
  }
  renderer.print('');
  renderer.print(`Вход: ${info.username} · ${info.serverUrl}`, 'success');
  renderer.print(STARTUP_HINT, 'muted');
}
