// ChatSessionController — конечный автомат живого хода (§3–§5 разреза MVP).
//
// Локальное состояние — `idle`; серверные состояния (`starting/working/waiting/active/
// finished/error/orphaned`) приходят `status_changed`. `starting/working/waiting` занимают
// ход, `active/finished/error` возвращают в idle (текст ошибки остаётся в статусе),
// `orphaned` показывается без перезапуска.
//
// Конкурентность версионируется парой sessionId + epoch: каждый open увеличивает epoch и
// начинает буферизацию live-событий. JoinSession идёт ДО GET history; снимок применяется
// один раз к своему epoch, затем буфер дедуплицируется по id/содержимому. Событие прежнего
// чата (или прежнего epoch) текущий чат не меняет.
//
// Разрешения — очередь PermissionQueue (FIFO, dedup по requestId). Interrupt — один на
// серверный ход: маркер живёт в общем TurnRegistry, а не в экземпляре контроллера.

import type { ApiClient } from '../api/client.ts';
import type { SessionDto } from '../api/types.ts';
import type { SendOutcome, SessionHubClient } from '../hub/client.ts';
import type { LiveMessage } from '../protocol/serverMessages.ts';
import type { StoredMessage } from '../protocol/storedMessages.ts';
import { PermissionQueue, hubDenialCode } from '../terminal/permissions.ts';
import { TerminalRenderer } from '../terminal/renderer.ts';

/** Локальное состояние хода: idle плюс серверные статусы. */
export type TurnState = 'idle' | 'starting' | 'working' | 'waiting' | 'active' | 'finished' | 'error' | 'orphaned';

const BUSY_STATES: ReadonlySet<string> = new Set(['starting', 'working', 'waiting']);

// error.action, при которых действие доступно только в веб-морде (§4.2 разреза).
const WEB_ACTIONS: ReadonlySet<string> = new Set(['window-1m-drop', 'change-companion', 'child-route-refusal']);

/**
 * Общий реестр ходов: один маркер Interrupt на СЕРВЕРНЫЙ ход. Живёт вне контроллера,
 * поэтому второй экземпляр (например, после переоткрытия чата) не отправит второй
 * Interrupt за тот же ход. `enter` не двигает номер, пока ход уже занят.
 */
export class TurnRegistry {
  private readonly sessions = new Map<string, {
    busy: boolean;
    seq: number;
    attemptedSeq: number;
    acceptedSeq: number;
  }>();

  /** Отметить начатый/идущий ход; возвращает номер хода. */
  enter(sessionId: string): number {
    let state = this.sessions.get(sessionId);
    if (state === undefined) {
      state = { busy: false, seq: 0, attemptedSeq: 0, acceptedSeq: 0 };
      this.sessions.set(sessionId, state);
    }
    if (!state.busy) {
      state.busy = true;
      state.seq += 1;
    }
    return state.seq;
  }

  leave(sessionId: string): void {
    const state = this.sessions.get(sessionId);
    if (state !== undefined) state.busy = false;
  }

  isBusy(sessionId: string): boolean {
    return this.sessions.get(sessionId)?.busy ?? false;
  }

  /** true — этот ход ещё не прерывали; false — Interrupt за него уже уходил. */
  tryInterrupt(sessionId: string): boolean {
    const state = this.sessions.get(sessionId);
    if (state === undefined || !state.busy) return false;
    if (state.attemptedSeq === state.seq) return false;
    state.attemptedSeq = state.seq;
    return true;
  }

  /**
   * Сервер принял Interrupt. Только это и делает ход «прерванным»: отказ права
   * (not_chat_author/owner_settings) и обрыв оставляют его обычным ходом.
   */
  acceptInterrupt(sessionId: string): void {
    const state = this.sessions.get(sessionId);
    if (state !== undefined && state.busy) state.acceptedSeq = state.seq;
  }

  // Отметка прерывания живёт до конца ТОГО хода: номер seq сменится только на следующем
  // входе в busy, поэтому поздний exited того же хода остаётся «прерванным».
  wasInterrupted(sessionId: string): boolean {
    const state = this.sessions.get(sessionId);
    return state !== undefined && state.acceptedSeq === state.seq;
  }

  forget(sessionId: string): void {
    this.sessions.delete(sessionId);
  }
}

/** Поверхность хаба, которой пользуется контроллер (в тестах подставляется фейк). */
export type SessionHub = Pick<
  SessionHubClient,
  'joinSession' | 'leaveSession' | 'sendMessage' | 'interrupt' | 'respondPermission' | 'onMessage' | 'stop'
>;

/** Шов контроллера для REPL: всё, что нужно построчному вводу. */
export type LiveSession = {
  open(session: SessionDto): Promise<{ history: StoredMessage[] } | null>;
  flushBuffered(): void;
  send(text: string): Promise<void>;
  interrupt(): Promise<boolean>;
  isBusy(): boolean;
  hasPendingPermission(): boolean;
  answerPermission(line: string): Promise<boolean>;
  denyPendingOnEof(): Promise<void>;
  close(): Promise<void>;
};

export type ChatSessionControllerOptions = {
  api: ApiClient;
  token: string;
  hub: SessionHub;
  renderer: TerminalRenderer;
  /** Печатать ли детали ошибок и типы неизвестных событий. */
  verbose?: boolean;
  /** Общий реестр ходов; по умолчанию свой (один контроллер — один реестр). */
  turns?: TurnRegistry;
  /** Очередь разрешений; по умолчанию создаётся поверх Hub.RespondPermission. */
  permissions?: PermissionQueue;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function textOf(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

/** Ключ дедупликации по id: один и тот же инструмент/запрос не печатается дважды. */
function idKey(message: LiveMessage): string | null {
  switch (message.type) {
    case 'tool_use': return `tool:${message.id}`;
    case 'tool_result': return `tool:${message.toolUseId}`;
    case 'permission_request': return `perm:${message.requestId}`;
    case 'plan_review': return `perm:${message.requestId}`;
    case 'ask_question': return `tool:${message.toolUseId}`;
    case 'team_plan': return `team:${message.planId}`;
    case 'interaction_resolved': return `resolved:${message.kind}:${message.id}`;
    default: return null;
  }
}

/**
 * Ключ дедупликации по содержимому — для потоковых кадров, у которых нет id. Снимок
 * истории уже содержит напечатанный текст, поэтому такой кадр не должен напечататься
 * второй раз.
 */
function contentKey(message: LiveMessage): string | null {
  switch (message.type) {
    case 'text_delta': return `text:${message.text}`;
    case 'thinking_delta': return `thinking:${message.text}`;
    case 'user_message': return `user:${message.text}`;
    case 'guest_text': return `guest:${message.text}`;
    default: return idKey(message);
  }
}

/**
 * Ключи уже сохранённого снимка истории — с теми же префиксами, что у live-кадров.
 *
 * Содержимое (текст, реплики) берётся только из ПОСЛЕДНЕГО хода — от последней
 * user_message до конца: снимок прошлых ходов не должен глушить новый ответ, случайно
 * совпавший по тексту. Идентификаторы (инструменты, запросы) уникальны и берутся целиком.
 * `result` в дедупликацию не входит: это граница хода, а не повторяемое содержимое.
 */
export function historyDedupKeys(history: readonly StoredMessage[]): Set<string> {
  const keys = new Set<string>();
  let lastTurnStart = 0;
  for (let index = 0; index < history.length; index++) {
    const item = history[index];
    if (isRecord(item) && item.kind === 'user_message') lastTurnStart = index;
  }
  for (let index = 0; index < history.length; index++) {
    const item = history[index];
    if (!isRecord(item)) continue;
    const inLastTurn = index >= lastTurnStart;
    switch (item.kind) {
      case 'user_message': if (inLastTurn) keys.add(`user:${textOf(item.text)}`); break;
      case 'text': if (inLastTurn) keys.add(`text:${textOf(item.text)}`); break;
      case 'thinking': if (inLastTurn) keys.add(`thinking:${textOf(item.text)}`); break;
      case 'tool_use': keys.add(`tool:${textOf(item.id)}`); break;
      case 'ask_question': keys.add(`tool:${textOf(item.toolUseId)}`); break;
      case 'plan_review': keys.add(`perm:${textOf(item.requestId)}`); break;
      case 'team_plan': keys.add(`team:${textOf(item.planId)}`); break;
      default: break;
    }
  }
  return keys;
}

/** Текст отказа хаба без обёртки SignalR: код отказа остаётся в строке. */
export function hubFailureText(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  const marker = raw.lastIndexOf('HubException: ');
  return marker >= 0 ? raw.slice(marker + 'HubException: '.length) : raw;
}

export class ChatSessionController implements LiveSession {
  private readonly api: ApiClient;
  private readonly token: string;
  private readonly hub: SessionHub;
  private readonly renderer: TerminalRenderer;
  private readonly verbose: boolean;
  private readonly turns: TurnRegistry;
  private readonly permissions: PermissionQueue;

  private epoch = 0;
  private sessionId: string | null = null;
  private buffering = false;
  private buffer: LiveMessage[] = [];
  private seen = new Set<string>();
  private seenIds = new Set<string>();

  private state: TurnState = 'idle';
  private closed = false;
  private unsubscribe: () => void;

  constructor(options: ChatSessionControllerOptions) {
    this.api = options.api;
    this.token = options.token;
    this.hub = options.hub;
    this.renderer = options.renderer;
    this.verbose = options.verbose ?? false;
    this.turns = options.turns ?? new TurnRegistry();
    this.permissions = options.permissions ?? new PermissionQueue(
      this.renderer,
      (sessionId, requestId, behavior) => this.hub.respondPermission(sessionId, requestId, behavior),
    );
    this.unsubscribe = this.hub.onMessage((message) => { this.handleLive(message); });
  }

  get session(): string | null {
    return this.sessionId;
  }

  get currentState(): TurnState {
    return this.state;
  }

  isBusy(): boolean {
    return BUSY_STATES.has(this.state);
  }

  hasPendingPermission(): boolean {
    return this.permissions.size > 0;
  }

  answerPermission(line: string): Promise<boolean> {
    return this.permissions.handleLine(line);
  }

  /**
   * Открыть чат: JoinSession ДО GET history, live-события во время загрузки буферизуются.
   * Возвращает снимок для печати вызывающим; после печати вызывающий зовёт flushBuffered(),
   * чтобы буфер лёг в ленту уже с дедупликацией. null — выбор перебит более поздним open.
   */
  async open(session: SessionDto): Promise<{ history: StoredMessage[] } | null> {
    const epoch = ++this.epoch;
    const previous = this.sessionId;
    this.sessionId = session.id;
    this.buffering = true;
    this.buffer = [];
    this.seen.clear();
    this.seenIds.clear();
    this.state = 'idle';
    this.permissions.clear();

    try {
      await this.hub.joinSession(session.id);
      if (epoch !== this.epoch) return null;
      if (previous !== null && previous !== session.id) {
        // Выходим из прежнего чата ПОСЛЕ удачного входа в новый: отказ JoinSession не
        // оставляет нас без ленты старого чата. События обоих фильтруются по sessionId.
        try {
          await this.hub.leaveSession(previous);
        } catch {
          // Не ушли со старого — новый уже открыт, лента прежнего просто не нужна.
        }
        if (epoch !== this.epoch) return null;
        this.turns.forget(previous);
      }
      const history = await this.readHistory(session);
      if (epoch !== this.epoch) return null;
      this.seen = historyDedupKeys(history);
      return { history };
    } catch (err) {
      if (epoch === this.epoch) {
        this.buffering = false;
        this.buffer = [];
        this.sessionId = previous;
        this.state = 'idle';
      }
      throw err;
    }
  }

  /** Применить буфер, накопленный во время history, и продолжить живую ленту. */
  flushBuffered(): void {
    if (!this.buffering) return;
    this.buffering = false;
    const pending = this.buffer.splice(0);
    for (const message of pending) {
      const key = contentKey(message);
      if (key !== null && (this.seen.has(key) || this.seenIds.has(key))) continue;
      if (key !== null) this.seenIds.add(key);
      this.dispatch(message);
    }
  }

  /** Строка хода: тот же SendMessage, что у веб-морды (пути/режим/auto клиент не выставляет). */
  async send(text: string): Promise<void> {
    const sessionId = this.sessionId;
    if (sessionId === null) {
      this.renderer.print('Сначала откройте чат: /chats → /open 1 или создайте: /new.', 'muted');
      return;
    }
    const trimmed = text.trim();
    if (trimmed === '') return;
    let outcome: SendOutcome;
    try {
      outcome = await this.hub.sendMessage(sessionId, trimmed);
    } catch (err) {
      this.reportFailure(err);
      return;
    }
    if (outcome === 'started') {
      // Отправитель своей реплики с сервера не получает (senderConnectionId) — печатаем сами.
      this.renderer.print(`Вы: ${trimmed}`);
      return;
    }
    this.renderer.print(
      outcome === 'queued-preempted'
        ? 'Сообщение в очереди: идущий ход прерван ради него.'
        : 'Сообщение в очереди: чат занят, отправлю после завершения хода.',
      'muted',
    );
  }

  /**
   * Прерывание хода. Не более одного Interrupt за серверный ход (TurnRegistry), отказ права
   * не выдаётся за остановку: «остановлено» печатается только по серверному exited/result.
   */
  async interrupt(): Promise<boolean> {
    const sessionId = this.sessionId;
    if (sessionId === null) {
      this.renderer.print('Чат не открыт: прерывать нечего.', 'muted');
      return false;
    }
    if (!this.isBusy()) {
      this.renderer.print('Ход не идёт: прерывать нечего.', 'muted');
      return false;
    }
    if (!this.turns.tryInterrupt(sessionId)) {
      this.renderer.print('Interrupt уже отправлен за этот ход: Второй Ctrl+C — выход.', 'muted');
      return false;
    }
    this.renderer.print('Отправляю Interrupt…', 'muted');
    try {
      await this.hub.interrupt(sessionId);
    } catch (err) {
      this.reportFailure(err);
      return false;
    }
    this.turns.acceptInterrupt(sessionId);
    this.renderer.print('Сервер принял Interrupt; жду завершения хода.', 'muted');
    return true;
  }

  /** EOF/не-TTY при живом соединении: ожидающие разрешения отклоняются. */
  async denyPendingOnEof(): Promise<void> {
    await this.permissions.denyAll();
  }

  /** Выход: LeaveSession и stop. Ход на сервере при этом продолжается. */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const sessionId = this.sessionId;
    this.epoch += 1;
    this.sessionId = null;
    this.buffering = false;
    this.buffer = [];
    this.state = 'idle';
    this.permissions.clear();
    this.unsubscribe();
    try {
      if (sessionId !== null) await this.hub.leaveSession(sessionId);
    } catch {
      // Соединение уже могло закрыться.
    }
    try {
      await this.hub.stop();
    } catch {
      // Остановка не должна шуметь при выходе.
    }
  }

  /** Единственный вход live-событий: публичный ради тестов, подписка уже стоит. */
  handleLive(message: LiveMessage): void {
    if (message.type === 'unknown') {
      if (this.verbose) {
        this.renderer.print(`Неизвестное событие: ${message.originalType || '—'}`, 'muted');
      }
      return;
    }
    if (this.sessionId === null || message.sessionId !== this.sessionId) return;
    if (this.buffering) {
      this.buffer.push(message);
      return;
    }
    const key = idKey(message);
    if (key !== null && this.seenIds.has(key)) return;
    if (key !== null) this.seenIds.add(key);
    this.dispatch(message);
  }

  private dispatch(message: LiveMessage): void {
    switch (message.type) {
      case 'status_changed': this.applyStatus(message.status, message.lastMessage); break;
      case 'turn_start_phase':
        this.renderer.status(message.phase === 'queued' ? 'Ход в очереди на запуск…' : 'Запускаю ход…');
        break;
      case 'session_started':
        this.renderer.status(`Ход · ${message.model} · ${message.mode}`, 'muted');
        break;
      case 'text_delta':
        this.renderer.stream(message.text);
        break;
      case 'thinking_delta':
        // Сырое reasoning не печатаем: только свёрнутый статус.
        this.renderer.status('Размышление…');
        break;
      case 'tool_use':
        this.renderer.status(`Инструмент: ${message.name}…`);
        break;
      case 'tool_started':
        this.renderer.status('Инструмент выполняется…');
        break;
      case 'tool_progress':
        this.renderer.status(`Инструмент${message.lastTool ? `: ${message.lastTool}` : ''}${message.label ? ` · ${message.label}` : ''}`);
        break;
      case 'tool_result':
        this.renderer.status(
          message.isError ? `Инструмент завершился ошибкой: ${message.content}` : 'Инструмент завершён.',
          message.isError ? 'error' : 'muted',
        );
        break;
      case 'permission_request':
        this.permissions.offer({
          sessionId: message.sessionId,
          requestId: message.requestId,
          toolName: message.toolName,
          toolInput: message.toolInput,
        });
        break;
      case 'interaction_resolved':
        this.permissions.resolve(message.kind, message.id);
        break;
      case 'user_message':
        this.renderer.print(message.auto ? `Авто: ${message.text}` : `Вы: ${message.text}`);
        break;
      case 'guest_text':
        this.renderer.print(`Гость: ${message.text}`);
        break;
      case 'pending_messages':
        this.renderer.print(
          message.items.length === 0
            ? 'Очередь сообщений пуста.'
            : `Очередь сообщений: ${message.items.length}.`,
          'muted',
        );
        break;
      case 'result':
        this.renderer.endStream();
        this.finishTurn();
        this.renderer.status(
          `Итог: ${message.subtype} · ${(message.durationMs / 1000).toFixed(1)} с`,
          message.subtype === 'success' ? 'success' : 'muted',
        );
        break;
      case 'error':
        this.renderer.endStream();
        this.renderer.error(message.text);
        if (message.action !== null && WEB_ACTIONS.has(message.action)) {
          this.renderer.print('Действие по этой ошибке доступно в веб-морде.', 'muted');
        }
        if (this.verbose && message.details !== null) this.renderer.print(`Детали: ${message.details}`, 'muted');
        break;
      case 'exited': {
        const interrupted = this.turns.wasInterrupted(message.sessionId);
        this.renderer.endStream();
        this.permissions.clear();
        this.finishTurn();
        this.renderer.print(
          interrupted ? 'Ход прерван.' : 'Процесс хода завершился; итога нет.',
          interrupted ? 'muted' : 'error',
        );
        break;
      }
      case 'chat_deleted':
        this.permissions.clear();
        this.turns.forget(message.sessionId);
        this.sessionId = null;
        this.state = 'idle';
        this.renderer.print('Чат удалён. Откройте другой: /chats.', 'muted');
        break;
      case 'chat_renamed':
        this.renderer.print(`Чат переименован: ${message.name}`, 'muted');
        break;
      case 'ask_question':
      case 'plan_review':
      case 'team_plan':
      case 'team_escalation':
      case 'provider_limit':
        // В MVP ответить нельзя: честная деградация вместо молчаливого зависания.
        this.renderer.print(
          'Сервер ждёт решения, которое в MVP доступно в веб-морде; здесь можно прервать ход (/stop или Ctrl+C).',
          'muted',
        );
        break;
      default:
        break;
    }
  }

  private applyStatus(status: string, lastMessage: string | null): void {
    const sessionId = this.sessionId;
    if (BUSY_STATES.has(status)) {
      if (sessionId !== null) this.turns.enter(sessionId);
      this.state = status as TurnState;
      this.renderer.status(
        status === 'waiting'
          ? 'Жду решения сервера… · Ctrl+C — прервать ход'
          : status === 'starting'
            ? 'Запускаю ход… · Ctrl+C — прервать'
            : 'Ход идёт… · Ctrl+C — прервать',
      );
      return;
    }
    if (sessionId !== null) this.turns.leave(sessionId);
    switch (status) {
      case 'active':
        this.state = 'active';
        this.renderer.status('Готов к вводу.', 'muted');
        break;
      case 'finished':
        this.state = 'finished';
        this.renderer.status('Ход завершён.', 'success');
        break;
      case 'error':
        this.state = 'error';
        this.renderer.status(`Ошибка хода${lastMessage !== null && lastMessage !== '' ? `: ${lastMessage}` : '.'}`, 'error');
        break;
      case 'orphaned':
        this.state = 'orphaned';
        // Без авто-перезапуска: процесса нет, это состояние сервера, а не повод начать ход.
        this.renderer.status('Процесса хода нет (orphaned). Автоматически он не перезапускается.', 'muted');
        break;
      default:
        this.state = 'idle';
        this.renderer.status(`Статус: ${status}`, 'muted');
        break;
    }
  }

  private finishTurn(): void {
    const sessionId = this.sessionId;
    if (sessionId !== null) this.turns.leave(sessionId);
    this.state = 'idle';
  }

  private async readHistory(session: SessionDto): Promise<StoredMessage[]> {
    return session.projectId
      ? await this.api.projectSessionHistory(this.token, session.projectId, session.id)
      : await this.api.chatHistory(this.token, session.id);
  }

  private reportFailure(error: unknown): void {
    const code = hubDenialCode(error);
    if (code === 'not_chat_author') {
      this.renderer.error('Сервер отказал: это может сделать только автор хода или владелец проекта.');
      return;
    }
    if (code === 'owner_settings') {
      this.renderer.error('Сервер отказал: действие доступно только владельцу чата.');
      return;
    }
    this.renderer.error(hubFailureText(error));
  }
}
