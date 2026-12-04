// Вывод headless-прогона (CLI-HL-3): текст ответа — в stdout, служебные строки — в stderr;
// при --json в stdout — ровно одна итоговая строка. Терминальной разметки здесь нет:
// раннер — сам презентер, и свои escape-последовательности renderer'а в реальные потоки
// не выходят; содержимое перед записью проходит sanitizeForTerminal (тот же санитизатор,
// что у живого пути).

import { type Writable } from 'node:stream';

import { type SessionSnapshot } from '../session/snapshot.ts';
import { sanitizeForTerminal } from '../terminal/sanitize.ts';

/**
 * Итоговая строка --json. Поля постоянны: 'result' — исход раннера, 'outcome' — поле
 * серверного терминального кадра (или null). 'sessionId' и 'error' опускаются, когда их нет:
 * отдельного id процесса терминальный кадр не несёт, а «ошибки нет» — не строка.
 */
export type JsonEnvelope = {
  chatId: string;
  sessionId: string | null;
  text: string;
  result: string;
  outcome: string | null;
  durationMs: number;
  error: string | null;
};

/** Одна строка JSON: порядок полей — контракт, опущенные поля не появляются вовсе. */
export function buildJsonLine(env: JsonEnvelope): string {
  const obj: Record<string, unknown> = { chatId: env.chatId };
  if (env.sessionId !== null) obj.sessionId = env.sessionId;
  obj.text = env.text;
  obj.result = env.result;
  obj.outcome = env.outcome;
  obj.durationMs = env.durationMs;
  if (env.error !== null) obj.error = env.error;
  return JSON.stringify(obj);
}

export class HeadlessOutput {
  private readonly stdout: Writable;
  private readonly stderr: Writable;
  private readonly json: boolean;
  private readonly quiet: boolean;
  /** Полный текст ответа: накопленные stream-строки — 'text' для JSON. */
  private answer = '';
  /** Индекс последней обработанной строки ленты: feed только растёт, строка печатается один раз. */
  private emitted = 0;
  /** Открытая строка потока в stdout: её закрытию должен перевод. */
  private streamOpen = false;
  /** Последняя error-строка — 'error' для JSON (свой текст у отказа есть только в ней). */
  private lastError: string | null = null;

  constructor(options: { stdout: Writable; stderr: Writable; json: boolean; quiet: boolean }) {
    this.stdout = options.stdout;
    this.stderr = options.stderr;
    this.json = options.json;
    this.quiet = options.quiet;
  }

  /**
   * Новый кадр вида: строки ленты разбираются по слотам — 'stream' в stdout (если не
   * --quiet/--json), 'print'/'status'/'error' в stderr. --quiet глушит текст ответа,
   * служебные строки остаются: их человек читает и при --json.
   */
  handleSnapshot(snapshot: SessionSnapshot): void {
    const feed = snapshot.feed;
    while (this.emitted < feed.length) {
      const line = feed[this.emitted]!;
      this.emitted += 1;
      switch (line.kind) {
        case 'stream': {
          this.answer += line.text;
          if (this.json || this.quiet) break;
          const clean = sanitizeForTerminal(line.text);
          if (clean === '') break;
          this.stdout.write(clean);
          this.streamOpen = true;
          break;
        }
        case 'endStream': {
          if (!this.json && !this.quiet && this.streamOpen) {
            this.stdout.write('\n');
            this.streamOpen = false;
          }
          break;
        }
        case 'print':
        case 'status': {
          this.stderr.write(sanitizeForTerminal(line.text) + '\n');
          break;
        }
        case 'error': {
          const clean = sanitizeForTerminal(line.text);
          this.lastError = clean;
          this.stderr.write(clean + '\n');
          break;
        }
      }
    }
  }

  /** Закрыть открытую строку потока: конец прогона (любой исход), если кадр её не закрыл. */
  closeStream(): void {
    if (!this.json && !this.quiet && this.streamOpen) {
      this.stdout.write('\n');
      this.streamOpen = false;
    }
  }

  /** Полный текст ответа — 'text' JSON. */
  get answerText(): string {
    return this.answer;
  }

  /** Последняя error-строка — 'error' JSON; null — отказа не было. */
  get errorText(): string | null {
    return this.lastError;
  }
}
