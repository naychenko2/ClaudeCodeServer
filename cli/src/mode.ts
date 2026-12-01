// mode.ts — решение о режиме запуска (CLI-TUI-10, разрез §4).
// Чистая функция: argv + настройка профиля + возможности терминала → tui | repl | headless.
// Приоритет: явный флаг > профиль > auto-default. Ручная матрица терминалов пройдена
// (Вера: tmux, ssh, 220×50, 120×40, 80×24, 50×24), поэтому без флага и без профиля —
// TUI на поддержанном терминале, строковый — где полноэкранный невозможен.
//
// Границы решения:
//  • не-TTY — headless: тот же понятный отказ, что был; никаких ANSI и alternate screen;
//  • явный --tui при неподдержанном терминале — управляемая ошибка с советом: молчаливая
//    подмена на REPL скрыла бы то, что человек просил;
//  • NO_COLOR гасит цвет вывода, но не TUI: цвета здесь нет — он дело renderer'а;
//  • отсутствие TERM на Windows при Windows Terminal — не отказ; legacy conhost без
//    нужных capability — ошибка по правилу выше.

/** Явный флаг из argv: --tui | --no-tui | нет флага. */
export type ModeFlag = 'tui' | 'no-tui' | null;

/** Значение ui.mode в UI-prefs профиля; null — настройки нет (default: TUI на поддержанном терминале). */
export type ProfileMode = 'tui' | 'repl' | 'auto' | null;

export type TerminalCapabilities = {
  stdinTty: boolean;
  stdoutTty: boolean;
  /** Значение TERM (на Windows обычно отсутствует — само по себе не отказ). */
  term: string | null;
  /** TERM_PROGRAM: 'WT' — Windows Terminal. */
  termProgram: string | null;
  /** WT_SESSION: сессия Windows Terminal. */
  windowsTerminal: boolean;
  platform: NodeJS.Platform;
}

export type ModeDecision =
  | { kind: 'tui' }
  | { kind: 'repl' }
  | { kind: 'headless' }
  /** Противоречие или запрос TUI там, где терминал его не даст: текст — наружу, код 2. */
  | { kind: 'error'; message: string };

const TUI_UNSUPPORTED_MESSAGE =
  'Терминал не опознан как поддерживающий полноэкранный режим (нужны alternate screen, ' +
  'курсорные последовательности и SGR-мышь). Запустите без --tui: строковый клиент ' +
  'работает в любом терминале.';

/**
 * Формы TERM, которые обещают нужные возможности. Список положительный: unknown
 * (пустой TERM, 'dumb', 'linux', 'console') не поддерживающий — молчаливая ставка
 * на «сработает» здесь дороже ошибки при --tui.
 */
const SUPPORTED_TERM = /xterm|screen|tmux|vt100|vt102|kitty|alacritty|wezterm|konsole|foot|contour|terminology|rxvt/i;

/** Прочитать mode-флаги из argv. Оба сразу — противоречие, не «последний выиграл». */
export function readModeFlag(argv: readonly string[]): { flag: ModeFlag; conflict: boolean } {
  let tui = false;
  let noTui = false;
  for (const token of argv) {
    if (token === '--tui') tui = true;
    else if (token === '--no-tui') noTui = true;
  }
  if (tui && noTui) return { flag: null, conflict: true };
  return { flag: tui ? 'tui' : noTui ? 'no-tui' : null, conflict: false };
}

/** Возможности запуска из окружения и потоков. Секретов здесь нет и быть не может. */
export function capabilitiesOf(
  env: NodeJS.ProcessEnv = process.env,
  streams: { stdin: NodeJS.ReadStream; stdout: NodeJS.WriteStream } = { stdin: process.stdin, stdout: process.stdout },
): TerminalCapabilities {
  return {
    stdinTty: Boolean((streams.stdin as NodeJS.ReadStream).isTTY),
    stdoutTty: Boolean((streams.stdout as NodeJS.WriteStream).isTTY),
    term: typeof env.TERM === 'string' && env.TERM.length > 0 ? env.TERM : null,
    termProgram: typeof env.TERM_PROGRAM === 'string' && env.TERM_PROGRAM.length > 0 ? env.TERM_PROGRAM : null,
    windowsTerminal: typeof env.WT_SESSION === 'string' && env.WT_SESSION.length > 0,
    platform: process.platform,
  };
}

/**
 * Поддерживает ли терминал полноэкранный режим. NO_COLOR здесь не участвует:
 * он гасит цвет, а не TUI. Windows Terminal опознаётся по WT_SESSION/TERM_PROGRAM —
 * отсутствие Unix TERM на нём не отказ.
 */
export function supportsTuiTerminal(caps: TerminalCapabilities): boolean {
  if (caps.termProgram === 'WT' || caps.windowsTerminal) return true;
  const term = caps.term ?? '';
  if (term === '') return false;
  return SUPPORTED_TERM.test(term);
}

/**
 * Решение о режиме. Порядок: противоречие флагов → не-TTY (headless, что бы ни просили
 * флаги) → явный флаг → профиль → auto-default: TUI при двух TTY и поддержанном
 * терминале, иначе REPL. Явный --tui при неподдержанном терминале — ошибка, а не
 * подмена: молчаливый REPL скрыл бы то, что человек просил; безявный default такой
 * просьбы не делает — там строковый путь без объяснений корректен.
 */
export function resolveMode(
  argv: readonly string[],
  profile: ProfileMode,
  caps: TerminalCapabilities,
): ModeDecision {
  const { flag, conflict } = readModeFlag(argv);
  if (conflict) {
    return { kind: 'error', message: 'Флаги --tui и --no-tui противоречат друг другу: выберите один.' };
  }
  if (!caps.stdinTty || !caps.stdoutTty) return { kind: 'headless' };
  if (flag === 'no-tui') return { kind: 'repl' };
  if (flag === 'tui') {
    return supportsTuiTerminal(caps) ? { kind: 'tui' } : { kind: 'error', message: TUI_UNSUPPORTED_MESSAGE };
  }
  if (profile === 'tui') {
    return supportsTuiTerminal(caps) ? { kind: 'tui' } : { kind: 'error', message: TUI_UNSUPPORTED_MESSAGE };
  }
  if (profile === 'repl') return { kind: 'repl' };
  if (profile === 'auto') {
    return supportsTuiTerminal(caps) ? { kind: 'tui' } : { kind: 'repl' };
  }
  // Флага нет и настройки нет: auto-default. Ручная матрица пройдена (решение §4
  // снято этой доработкой): на поддержанном терминале — TUI, иначе — строковый.
  return supportsTuiTerminal(caps) ? { kind: 'tui' } : { kind: 'repl' };
}
