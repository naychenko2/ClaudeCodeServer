// Sanitize — общая нормализация текста, пришедшего с сервера, для REPL и TUI
// (доработка CLI-TUI-9: «TUI выводит серверные последовательности без санитизации»).
// Инвариант один на оба клиента: содержимое ответа не должно менять заголовок
// терминала, буфер обмена или раскладку вывода. Единственная реализация: REPL
// вызывает её в TerminalRenderer, экран B — на входе ленты (jsvision/feed-view.ts).

// Порядок снятия: сначала составные последовательности (OSC/DCS/CSI), затем оставшиеся
// одиночные ESC, затем прочие управляющие байты. \n и \t остаются: это разметка, не инъекция.
const OSC = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const DCS_PM_APC = /\x1b[P^_][^\x1b]*(?:\x1b\\)?/g;
const ANSI_CSI = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const CONTROL_OTHER = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;

export function sanitizeForTerminal(text: string): string {
  return text
    .replace(OSC, '')
    .replace(DCS_PM_APC, '')
    .replace(ANSI_CSI, '')
    .replace(/\x1b/g, '')
    .replace(CONTROL_OTHER, '');
}
