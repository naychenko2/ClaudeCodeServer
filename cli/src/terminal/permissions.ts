// Очередь запросов разрешения (§5 разреза MVP): интерактивный allow once / deny.
//
// Permission-диалог НЕ создаёт свой readline: строку для ответа отдаёт тот же REPL,
// который владеет stdin. Здесь только очередь, разбор ответа и отправка RespondPermission
// через переданный шов. Запросы дедуплицируются по requestId и обрабатываются FIFO:
// replay после JoinSession или повторный кадр не дают второго диалога и второго ответа.
//
// Ответ другого клиента (`interaction_resolved` c kind=permission) снимает запрос без
// ответа; отказ `owner_settings` оставляет его нерешённым — локально «выполненным» он не
// помечается, отвечать должен владелец или веб-морда.

import { sanitizeForTerminal, TerminalRenderer } from './renderer.ts';

/** Потолок показа toolInput после санитизации (в байтах): длинный ввод не заливает терминал. */
export const MAX_TOOL_INPUT_BYTES = 4096;

export type PermissionRequest = {
  sessionId: string;
  requestId: string;
  toolName: string;
  toolInput: unknown;
};

export type PermissionBehavior = 'allow' | 'deny';

/** Шов отправки ответа: по умолчанию это Hub.RespondPermission. */
export type PermissionSender = (
  sessionId: string,
  requestId: string,
  behavior: PermissionBehavior,
) => Promise<void>;

/**
 * Показ toolInput: JSON (или строка как есть) после снятия ANSI/OSC, с обрезкой до
 * MAX_TOOL_INPUT_CHARS. Содержимое инструмента не должно менять терминал.
 */
export function formatToolInput(input: unknown, limit: number = MAX_TOOL_INPUT_BYTES): string {
  let raw: string;
  if (typeof input === 'string') raw = input;
  else if (input === null || input === undefined) raw = '';
  else {
    try {
      raw = JSON.stringify(input, null, 2) ?? String(input);
    } catch {
      raw = String(input);
    }
  }
  const clean = sanitizeForTerminal(raw);
  if (Buffer.byteLength(clean, 'utf8') <= limit) return clean;
  // Режем по границе символа, чтобы не разорвать многобайтовую последовательность.
  let cut = Math.min(clean.length, limit);
  while (cut > 0 && Buffer.byteLength(clean.slice(0, cut), 'utf8') > limit) cut -= 1;
  return `${clean.slice(0, cut)}\n… (обрезано)`;
}

/** Код отказа хаба приходит внутри текста HubException: `HubException: owner_settings: …`. */
export function hubDenialCode(error: unknown): string | null {
  const text = error instanceof Error ? error.message : String(error);
  const match = /(not_chat_author|owner_settings)/.exec(text);
  return match === null ? null : match[1]!;
}

export class PermissionQueue {
  private readonly renderer: TerminalRenderer;
  private readonly send: PermissionSender;
  private pending: PermissionRequest[] = [];
  // Уже отвеченные (успешно) и снятые другим клиентом: их replay не отвечает повторно.
  private readonly settled = new Set<string>();

  constructor(renderer: TerminalRenderer, send: PermissionSender) {
    this.renderer = renderer;
    this.send = send;
  }

  get size(): number {
    return this.pending.length;
  }

  /** Первый в очереди — тот, на который ждём ответ; остальные ждут своей очереди (FIFO). */
  get current(): PermissionRequest | null {
    return this.pending[0] ?? null;
  }

  has(requestId: string): boolean {
    return this.pending.some((item) => item.requestId === requestId);
  }

  /** Поставить запрос в очередь. Повтор того же requestId и уже решённый — не диалог. */
  offer(request: PermissionRequest): boolean {
    if (this.settled.has(request.requestId)) return false;
    if (this.has(request.requestId)) return false;
    this.pending.push(request);
    this.show(request, this.pending.length > 1);
    return true;
  }

  /**
   * Строка REPL как ответ на разрешение. true — строка израсходована (даже если это была
   * неизвестная буква: она не должна уйти в чат как текст хода). false — ожидающих нет.
   */
  async handleLine(line: string): Promise<boolean> {
    const request = this.current;
    if (request === null) return false;
    const value = line.trim().toLowerCase();
    if (value === 'y' || value === 'yes' || value === 'да') {
      await this.answer(request, 'allow');
      return true;
    }
    if (value === '' || value === 'n' || value === 'no' || value === 'нет') {
      await this.answer(request, 'deny');
      return true;
    }
    this.renderer.print('Ответ на разрешение: y — разрешить один раз, n или Enter — отклонить.', 'muted');
    return true;
  }

  /**
   * Снять запрос, решённый в другом клиенте (`interaction_resolved`). Ответ не отправляется.
   * true — запрос действительно ждал ответа.
   */
  resolve(kind: string, id: string): boolean {
    if (kind !== 'permission') return false;
    const before = this.pending.length;
    this.pending = this.pending.filter((item) => item.requestId !== id);
    if (this.pending.length === before) return false;
    this.settled.add(id);
    this.renderer.print('Запрос разрешения снят: ответ дан в другом клиенте.', 'muted');
    this.showNext();
    return true;
  }

  /**
   * EOF/не-TTY при живом соединении: сервер не должен ждать вечно — на каждый ожидающий
   * запрос уходит deny. Исход не считается решённым, если связи уже нет.
   */
  async denyAll(): Promise<number> {
    const waiting = this.pending.splice(0);
    let denied = 0;
    for (const request of waiting) {
      try {
        await this.send(request.sessionId, request.requestId, 'deny');
        this.settled.add(request.requestId);
        denied += 1;
      } catch {
        // Связи нет — сервер сам закроет запрос по таймауту; локально ничего не выдумываем.
      }
    }
    if (waiting.length > 0) {
      this.renderer.print(`Ввод закрыт: отклонено запросов разрешения — ${denied} из ${waiting.length}.`, 'muted');
    }
    return denied;
  }

  /** Ход закончился: ожидающих карточек больше нет (выход из чата, exited). */
  clear(): void {
    this.pending = [];
  }

  private async answer(request: PermissionRequest, behavior: PermissionBehavior): Promise<void> {
    try {
      await this.send(request.sessionId, request.requestId, behavior);
    } catch (err) {
      const text = err instanceof Error ? err.message : String(err);
      this.renderer.error(text);
      const code = hubDenialCode(err);
      if (code === 'owner_settings') {
        this.renderer.print('Запрос остаётся нерешённым: ответить может владелец чата или веб-морда.', 'muted');
      } else {
        this.renderer.print('Запрос остаётся нерешённым: повторите после восстановления связи.', 'muted');
      }
      return;
    }
    this.pending = this.pending.filter((item) => item.requestId !== request.requestId);
    this.settled.add(request.requestId);
    this.renderer.print(
      behavior === 'allow' ? 'Разрешено один раз.' : 'Разрешение отклонено.',
      behavior === 'allow' ? 'success' : 'muted',
    );
    this.showNext();
  }

  private showNext(): void {
    const next = this.current;
    if (next !== null) this.show(next, this.pending.length > 1);
  }

  private show(request: PermissionRequest, queued: boolean): void {
    const header = `? Разрешение: ${request.toolName}${queued ? ' (следующий в очереди)' : ''}`;
    this.renderer.print(header, 'muted');
    const input = formatToolInput(request.toolInput);
    if (input !== '') {
      for (const line of input.split('\n')) this.renderer.print(`  ${line}`, 'muted');
    }
    this.renderer.print('  y — разрешить один раз · n или Enter — отклонить', 'muted');
  }
}
