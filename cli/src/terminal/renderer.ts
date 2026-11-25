// TerminalRenderer — единственный писатель в stdout/stderr (§3 разреза).
// Каждая строка (в том числе пришедшая с сервера) проходит санитизацию управляющих
// последовательностей: содержимое ответа не должно менять заголовок терминала,
// буфер обмена или раскладку вывода. Свои служебные escape (смена строки статуса)
// renderer emits сам — их он из вывода не убирает.

import { Writable } from 'node:stream';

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

export type RendererStyle = 'plain' | 'muted' | 'error' | 'success' | 'command' | 'selected';

const PREFIX: Record<RendererStyle, string> = {
  plain: '',
  muted: '',
  error: '! ',
  success: '✓ ',
  command: '',
  // Выбранная строка всплывающей подсказки: знак, а не цвет — вывод остаётся текстом.
  selected: '> ',
};

export class TerminalRenderer {
  private out: Writable;
  private err: Writable;
  // Строка статуса живёт одной строкой над вводом; на не-TTY (CI, pipe) она печатается
  // один раз как обычная строка — cursor-escape там не нужен и только шумел бы в логе.
  private redrawStatus: boolean;
  private statusLine: string | null = null;
  // Поток ответа: text_delta пишется без перевода строки до result/ошибки/выхода.
  private streamOpen = false;

  constructor(out: Writable = process.stdout, err: Writable = process.stderr) {
    this.out = out;
    this.err = err;
    this.redrawStatus = Boolean((out as NodeJS.WriteStream).isTTY);
  }

  print(text: string, style: RendererStyle = 'plain'): void {
    this.closeStreamLine();
    const line = this.decorate(sanitizeForTerminal(text), style);
    this.clearStatus();
    this.out.write(line + '\n');
    this.restoreStatus();
  }

  error(text: string): void {
    this.closeStreamLine();
    const line = this.decorate(sanitizeForTerminal(text), 'error');
    this.clearStatus();
    this.err.write(line + '\n');
    this.restoreStatus();
  }

  /**
   * Потоковая печать text_delta: без перевода строки и без перерисовки статуса внутри
   * ответа. На TTY первый кусок уходит с новой строки — иначе он прилипнет к приглашению
   * ввода; на не-TTY лишних пустых строк нет.
   */
  stream(text: string): void {
    const clean = sanitizeForTerminal(text);
    if (clean === '') return;
    if (!this.streamOpen) {
      this.clearStatus();
      this.statusLine = null;
      if (this.redrawStatus) this.out.write('\n');
      this.streamOpen = true;
    }
    this.out.write(clean);
  }

  /** Закрыть строку потока, если она открыта: ответ закончился. */
  endStream(): void {
    if (!this.streamOpen) return;
    this.out.write('\n');
    this.streamOpen = false;
  }

  get streaming(): boolean {
    return this.streamOpen;
  }

  private closeStreamLine(): void {
    if (!this.streamOpen) return;
    this.out.write('\n');
    this.streamOpen = false;
  }

  /**
   * Всплывающая подсказка: строки над вводом, выбранная помечена «>».
   * Содержимое — те же строки, что печатает /help (один реестр), и оно так же
   * проходит санитизацию: описание команды не может поменять раскладку вывода.
   */
  suggestions(lines: readonly string[], selectedIndex: number): void {
    lines.forEach((line, index) => {
      this.print(line, index === selectedIndex ? 'selected' : 'muted');
    });
  }

  status(text: string, kind: RendererStyle = 'muted'): void {
    const line = this.decorate(sanitizeForTerminal(text), kind);
    this.clearStatus();
    this.statusLine = line;
    this.out.write(line + '\n');
  }

  clearStatusLine(): void {
    this.clearStatus();
    this.statusLine = null;
  }

  private decorate(text: string, style: RendererStyle): string {
    return PREFIX[style] + text;
  }

  private clearStatus(): void {
    if (this.statusLine !== null && this.redrawStatus) {
      this.out.write('\x1b[1A\x1b[2K');
    }
  }

  private restoreStatus(): void {
    if (this.statusLine !== null && this.redrawStatus) {
      this.out.write(this.statusLine + '\n');
    }
  }
}
