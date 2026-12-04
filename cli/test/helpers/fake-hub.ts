// Фейк живого канала для тестов контроллера: вызовы, исходы и доставка событий без сети.
// Общий для session.test.ts и reconnect.test.ts, чтобы оба набора проверяли одну и ту же
// поверхность SessionHub (join/leave/send/interrupt/respond + подписки на события).

import type { SendOutcome } from '../../src/hub/client.ts';
import type { LiveMessage } from '../../src/protocol/serverMessages.ts';
import type { SessionHub } from '../../src/session/controller.ts';

type Listener = (message: LiveMessage) => void;

export class FakeHub implements SessionHub {
  calls: string[] = [];
  sendOutcome: SendOutcome = 'started';
  sendError: Error | null = null;
  interruptError: Error | null = null;
  /** Задержки ответа на Interrupt по порядку вызовов: тест держит вызов открытым. */
  readonly interruptGates: Array<Promise<void>> = [];
  /** Задержки ответа на SendMessage по порядку вызовов: та же постановка для отправки. */
  readonly sendGates: Array<Promise<void>> = [];
  /** Задержки транспорта по id чата: тест держит вход/выход открытым, пока идёт второй open. */
  readonly joinGates = new Map<string, Promise<void>>();
  readonly leaveGates = new Map<string, Promise<void>>();

  private readonly listeners = new Set<Listener>();
  private readonly reconnectingHandlers: Array<() => void> = [];
  private readonly reconnectedHandlers: Array<() => void> = [];
  private readonly closeHandlers: Array<() => void> = [];

  async joinSession(sessionId: string): Promise<void> {
    this.calls.push(`join:${sessionId}`);
    await this.joinGates.get(sessionId);
  }

  async leaveSession(sessionId: string): Promise<void> {
    this.calls.push(`leave:${sessionId}`);
    await this.leaveGates.get(sessionId);
  }

  async sendMessage(sessionId: string, text: string): Promise<SendOutcome> {
    this.calls.push(`send:${sessionId}:${text}`);
    // Управляемая задержка ответа: тест держит отправку открытой, пока реестр ещё не поднят.
    const gate = this.sendGates.shift();
    if (gate !== undefined) await gate;
    if (this.sendError !== null) throw this.sendError;
    return this.sendOutcome;
  }

  async interrupt(sessionId: string): Promise<void> {
    this.calls.push(`interrupt:${sessionId}`);
    // Управляемая задержка: тест проверяет, что exited ждёт ответа на Interrupt.
    const gate = this.interruptGates.shift();
    if (gate !== undefined) await gate;
    if (this.interruptError !== null) throw this.interruptError;
  }

  async respondPermission(sessionId: string, requestId: string, behavior: string): Promise<void> {
    this.calls.push(`perm:${requestId}:${behavior}`);
  }

  onMessage(handler: Listener): () => void {
    this.listeners.add(handler);
    return () => {
      this.listeners.delete(handler);
    };
  }

  onReconnecting(handler: () => void): () => void {
    this.reconnectingHandlers.push(handler);
    return () => {
      const index = this.reconnectingHandlers.indexOf(handler);
      if (index >= 0) this.reconnectingHandlers.splice(index, 1);
    };
  }

  onReconnected(handler: () => void): () => void {
    this.reconnectedHandlers.push(handler);
    return () => {
      const index = this.reconnectedHandlers.indexOf(handler);
      if (index >= 0) this.reconnectedHandlers.splice(index, 1);
    };
  }

  onClose(handler: () => void): () => void {
    this.closeHandlers.push(handler);
    return () => {
      const index = this.closeHandlers.indexOf(handler);
      if (index >= 0) this.closeHandlers.splice(index, 1);
    };
  }

  async stop(): Promise<void> {
    this.calls.push('stop');
  }

  emit(message: LiveMessage): void {
    for (const listener of [...this.listeners]) listener(message);
  }

  emitReconnecting(): void {
    for (const handler of [...this.reconnectingHandlers]) handler();
  }

  emitReconnected(): void {
    for (const handler of [...this.reconnectedHandlers]) handler();
  }

  emitClose(): void {
    for (const handler of [...this.closeHandlers]) handler();
  }

  count(prefix: string): number {
    return this.calls.filter((call) => call.startsWith(prefix)).length;
  }
}
