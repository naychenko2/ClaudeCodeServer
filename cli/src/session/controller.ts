// ChatSessionController — конечный автомат живого хода (§3–§5 разреза MVP).
//
// Локальное состояние — `idle`; серверные состояния (`starting/working/waiting/active/
// finished/error/orphaned`) приходят `status_changed`. `working/waiting` занимают
// ход, `active/finished/error` возвращают в idle (текст ошибки остаётся в статусе),
// `orphaned` показывается без перезапуска — как состояние чата, а не как рассказ о его ходе.
//
// `starting` — значение по умолчанию новорождённого чата (Session.cs:419): сервер никогда
// не переводит статус в Starting (переходы — только Working/Active/… через ApplyStatusAsync),
// живой ход на проводе всегда `working`. Поэтому `starting` не занимает ход: это покой,
// а не обещание хода (дефект 49453b08: «Запускаю ход…» в покое и Ctrl+C в Interrupt).
//
// Конкурентность версионируется парой sessionId + epoch: каждый open увеличивает epoch и
// начинает буферизацию live-событий. JoinSession идёт ДО GET history; снимок применяется
// один раз к своему epoch, затем буфер дедуплицируется: по id — и текст по продолжению
// снимка (история хранит текст хода блоком, живая лента — дельтами; сравнение целых
// строк здесь не работает, см. consumeTextTail). Номер хода из TurnRegistry проброшен
// через LiveSession.turnSeq(): по нему потребитель шва видит смену хода. Событие
// прежнего чата (или прежнего epoch) текущий чат не меняет.
//
// S4: разрыв связи не роняет REPL и не скрывает возможный пропуск. Каждый reconnect
// увеличивает connectionEpoch и запускает сверку — JoinSession текущего чата (сервер сам
// повторяет статус, ожидающий интерактив и очередь сообщений), полный GET history, замена
// снимка и разбор накопленного live-буфера. Сверка single-flight на пару sessionId + epoch:
// два запуска для одного поколения дают одно чтение, поздняя history старого поколения
// отбрасывается. Если разрыв пришёлся на незавершённый поток, предупреждение о возможном
// пропуске печатается один раз на поколение (SignalR зовёт onReconnecting несколько раз
// подряд), а на ближайшем result/exited история сверяется ещё раз. Неудачная сверка не
// съедает live-буфер: его кадры разбираются против прежнего снимка — они могли прийти
// во время чтения истории.
//
// Конец хода (result/exited) перечитывает историю и заменяет снимок: /history читает
// локальный снимок, и он обязан отражать текущую сессию, а не момент открытия чата
// (a2fafa19). Это не сверка после обрыва: соединения не менялось, поэтому JoinSession
// и снимок очереди здесь не участвуют. Одна перечитка на ход.

// Разрешения — очередь PermissionQueue (FIFO, dedup по requestId). Ответы переживают
// reconnect: снимок истории меняет ключи истории, но не состав отвеченных запросов, а
// replay уже решённого запроса не даёт второго RespondPermission. При смене чата и при
// выходе ожидающие запросы отклоняются (denyAll), а не снимаются молча: сервер не должен
// ждать ответа клиента, который ушёл. Interrupt — один на серверный ход: и попытка, и
// исход её вызова живут в общем TurnRegistry, привязанные к sessionId + seq, а не в
// экземпляре контроллера и не в REPL. Поэтому exited, пришедший раньше ответа хаба,
// ждёт settle этого вызова: итоговая строка хода печатается одна и только по
// доказательству — result или подтверждённому Interrupt.
//
// Занятость хода: `acceptedSend` — принятая сервером отправка (любой исход SendMessage:
// «started» начал ход, «queued» возможен только пока чат занят). Она занимает ход сразу,
// не дожидаясь серверного status_changed: Ctrl+C сразу после отправки должен прерывать,
// а не сообщать «Ход не идёт». Снимается она вместе с концом хода (result/exited) и при
// смене чата/выходе; обрыв связи её не снимает — ход на сервере продолжается.
//
// Вывод (CLI-TUI-5, §3 разреза полноэкранного клиента): контроллер больше не пишет в
// TerminalRenderer напрямую. Каждая его строка — semantic effect вида (FeedLine из
// session/snapshot.ts): он входит в ленту снимка с монотонной revision и печатается
// презентером (InlineSessionPresenter → print/stream/status), а тот же вид читает TUI
// через snapshot()/subscribe. Одна очередь вывода на метод-точку входа: строки метода
// выходят в своём порядке после его тела — так порядок относительно прямого вывода
// PermissionQueue (её диалог и ответы — её собственный вывод) остаётся тем же, что был.
// Источник правды один: лента и состояние живут здесь, презентер и снимок — их виды.

import type { ApiClient } from '../api/client.ts';
import { type SessionDto, type SessionModeDto, isSessionMode } from '../api/types.ts';
import type { SendOutcome, SessionHubClient } from '../hub/client.ts';
import type { LiveMessage, PendingMessage, UserMessageLiveMessage } from '../protocol/serverMessages.ts';
import type { StoredMessage } from '../protocol/storedMessages.ts';
import { type ContextFacts, type ContextKind } from '../terminal/context-line.ts';
import { type PermissionChoice, PermissionQueue, hubDenialCode } from '../terminal/permissions.ts';
import { type RendererStyle, TerminalRenderer } from '../terminal/renderer.ts';
import { type TextPicker } from '../terminal/text-picker.ts';
import { InlineSessionPresenter } from './inline-presenter.ts';
import { type Activity, type FeedLine, type SessionSnapshot, type SnapshotListener } from './snapshot.ts';

/** Локальное состояние хода: idle плюс серверные статусы. */
export type TurnState = 'idle' | 'starting' | 'working' | 'waiting' | 'active' | 'finished' | 'error' | 'orphaned';

// Живой ход на проводе — только эти статусы. `starting` здесь нет сознательно:
// это дефолт новорождённого чата, а не фаза хода (см. преамбулу).
const BUSY_STATES: ReadonlySet<string> = new Set(['working', 'waiting']);

// error.action, при которых действие доступно только в веб-морде (§4.2 разреза).
const WEB_ACTIONS: ReadonlySet<string> = new Set(['window-1m-drop', 'change-companion', 'child-route-refusal']);

/**
 * Исход вызова Interrupt: accepted — хаб подтвердил; denied — сервер отказал
 * (права/владелец), это не остановка; unknown — ответа нет (таймаут или обрыв).
 * Неизвестность не выдаётся ни за прерывание, ни за самостоятельное падение.
 */
export type InterruptOutcome = 'accepted' | 'denied' | 'unknown';

/** Вызов хаба за конкретный ход: его Promise — общий для всех потребителей реестра. */
type InterruptCall = {
  readonly seq: number;
  readonly promise: Promise<InterruptOutcome>;
  settled: boolean;
  outcome: InterruptOutcome | null;
};

/**
 * Общий реестр ходов: один маркер Interrupt на СЕРВЕРНЫЙ ход. Живёт вне контроллера,
 * поэтому второй экземпляр (например, после переоткрытия чата) не отправит второй
 * Interrupt за тот же ход и увидит ожидание уже отправленного. `enter` не двигает номер,
 * пока ход уже занят.
 */
export class TurnRegistry {
  private readonly sessions = new Map<string, {
    busy: boolean;
    seq: number;
    attemptedSeq: number;
    acceptedSeq: number;
    /** Вызов Interrupt текущего (или последнего) хода с его исходом. */
    interrupt: InterruptCall | null;
  }>();

  /** Отметить начатый/идущий ход; возвращает номер хода. */
  enter(sessionId: string): number {
    let state = this.sessions.get(sessionId);
    if (state === undefined) {
      state = { busy: false, seq: 0, attemptedSeq: 0, acceptedSeq: 0, interrupt: null };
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

  /** Номер текущего хода; 0 — записи нет (чат ещё никогда не был занят). */
  currentSeq(sessionId: string): number {
    return this.sessions.get(sessionId)?.seq ?? 0;
  }

  /**
   * Начать попытку Interrupt: возвращает seq попытки, а не только «можно/нельзя» —
   * вызов хаба и его исход регистрируются за ЭТИМ номером. 0 — прерывать нечего или
   * за текущий ход Interrupt уже уходил.
   */
  tryInterrupt(sessionId: string): number {
    const state = this.sessions.get(sessionId);
    if (state === undefined || !state.busy) return 0;
    if (state.attemptedSeq === state.seq) return 0;
    state.attemptedSeq = state.seq;
    return state.seq;
  }

  /**
   * Зарегистрировать вызов хаба за попытку `seq`. Promise резолвится исходом и живёт в
   * общем состоянии хода: его дожидаются и exited, и выход REPL, не владея им.
   */
  registerInterrupt(sessionId: string, seq: number, promise: Promise<InterruptOutcome>): void {
    const state = this.sessions.get(sessionId);
    if (state === undefined || state.seq !== seq) return;
    const call: InterruptCall = { seq, promise, settled: false, outcome: null };
    state.interrupt = call;
    const settle = (outcome: InterruptOutcome): void => {
      call.settled = true;
      call.outcome = outcome;
    };
    void promise.then(settle, () => { settle('unknown'); });
  }

  /**
   * Сервер принял Interrupt **этого** хода. busy не проверяется: подтверждение приходит
   * и после конца хода (exited уже пришёл), и именно оно делает поздний итог «прерванным».
   * Ответ прежнего seq после начала нового хода игнорируется: реестр уже на другом номере.
   */
  acceptInterrupt(sessionId: string, seq: number): void {
    const state = this.sessions.get(sessionId);
    if (state !== undefined && state.seq === seq) state.acceptedSeq = seq;
  }

  /** Незавершённый вызов Interrupt этого seq; null — вызова нет или он уже завершён. */
  pendingInterrupt(sessionId: string, seq: number): Promise<InterruptOutcome> | null {
    const call = this.sessions.get(sessionId)?.interrupt;
    if (call === undefined || call === null) return null;
    if (call.seq !== seq || call.settled) return null;
    return call.promise;
  }

  /** Завершённый исход вызова этого seq; null — вызова не было или он ещё идёт. */
  interruptOutcome(sessionId: string, seq: number): InterruptOutcome | null {
    const call = this.sessions.get(sessionId)?.interrupt;
    if (call === undefined || call === null || call.seq !== seq) return null;
    return call.outcome;
  }

  // Отметка прерывания живёт до конца ТОГО хода: номер seq сменится только на следующем
  // входе в busy, поэтому поздний exited того же хода остаётся «прерванным».
  wasInterrupted(sessionId: string, seq: number = this.currentSeq(sessionId)): boolean {
    const state = this.sessions.get(sessionId);
    return state !== undefined && state.seq === seq && state.acceptedSeq === seq;
  }

  forget(sessionId: string): void {
    this.sessions.delete(sessionId);
  }
}

/** Поверхность хаба, которой пользуется контроллер (в тестах подставляется фейк). */
export type SessionHub = Pick<
  SessionHubClient,
  | 'joinSession' | 'leaveSession' | 'sendMessage' | 'interrupt' | 'respondPermission'
  | 'onMessage' | 'onReconnecting' | 'onReconnected' | 'onClose' | 'stop'
>;

/**
 * События для внешнего хранилища (ContextStore). Контроллер — источник правды о ленте:
 * после сверки он отдаёт полный снимок, а переименование и удаление чата на сервере
 * доносит до выбранного контекста, чтобы заголовок и /history не жили старым.
 */
export type LiveSessionEvents = {
  historyReplaced?: (sessionId: string, history: StoredMessage[]) => void;
  chatRenamed?: (sessionId: string, name: string) => void;
  chatClosed?: (sessionId: string) => void;
};

/**
 * Текущий выбранный контекст для строки контекста (CLI-UI-3a). Его держит ContextStore
 * (выбор делает реестр команд), а не контроллер — поэтому он читается, а не приходит
 * событием. null — контекста сейчас нет: строка не меняется по чужому выбору.
 */
export type LiveContextSource = () => { projectId: string | null; projectName: string; chatName: string | null } | null;

/**
 * Исход хода для headless-раннера (CLI-HL-2): ровно один вызов на терминальный кадр.
 * 'result' — ход закрылся result-кадром (subtype и длительность — его собственные);
 * 'exited' — процесс закрылся без result; outcome — исход Interrupt этого хода
 * (null — Interrupt не отправлялся), то же различение, что у итоговой строки печати.
 */
export type TurnEndInfo =
  | { kind: 'result'; subtype: string; durationMs: number; seq: number }
  | { kind: 'exited'; outcome: InterruptOutcome | null; seq: number };

/** Интерактив, которого клиент сам ответить не может: решение — за человеком (CLI-HL-2). */
export type InteractionKind = 'permission' | 'question' | 'plan' | 'team' | 'provider-limit';

/** Веб-интерактивный кадр → вид решения, которое нужно человеку (CLI-HL-2). */
function interactionKindFor(type: string): InteractionKind {
  switch (type) {
    case 'ask_question': return 'question';
    case 'plan_review': return 'plan';
    case 'team_plan': case 'team_escalation': return 'team';
    default: return 'provider-limit';
  }
}

/** Шов контроллера для REPL: всё, что нужно построчному вводу. */
export type LiveSession = {
  /**
   * Открыть чат; `sameChat` — этот чат был открыт и раньше: лента осталась его
   * (строки живого хода в ней), и вызывающий не печатает историю заново.
   * `seeded` (CLI-W3-2) — лента уже содержит полную историю этого открытия: вызывающий
   * не печатает её хвост (printOpened), иначе записи оказались бы в ленте дважды.
   */
  open(session: SessionDto): Promise<{ history: StoredMessage[]; sameChat: boolean; seeded?: boolean } | null>;
  /**
   * Применить ответ смены настроек этого же чата (CLI-W2-2): модель/режим/собеседник
   * обновляются из ответа сервера, без повторного open — лента, очередь и JoinSession
   * при смене настроек не меняются, и перечитывать их было бы вторым рассказом о том же.
   * Чужой или уже закрытый чат — false: ответ Older открытия не подставляется в новый вид.
   */
  settingsChanged?(session: SessionDto): boolean;
  flushBuffered(): void;
  /**
   * Выбранный контекст сменился (CLI-UI-3a): перечитать его и обновить строку.
   * Зовёт реестр команд после apply() своего выбора; без вызова строка обновится
   * на ближайшем событии чата.
   */
  contextChanged?(): void;
  /** Отправить реплику и вернуть её исход (CLI-HL-2); 'unknown' — исход неизвестен. */
  send(text: string): Promise<SendOutcome | 'unknown'>;
  interrupt(): Promise<boolean>;
  isBusy(): boolean;
  /**
   * Номер текущего хода в общем реестре; 0 — чат не открыт или ещё никогда не был занят.
   * Номер меняется только на начале нового хода: потребитель (цепочка Ctrl+C в REPL)
   * обязан сбрасывать свою цепочку при его смене — цепочка прерванного хода не должна
   * переходить на ход, начатый другим клиентом без единого нажатия.
   */
  turnSeq(): number;
  hasPendingPermission(): boolean;
  answerPermission(line: string): Promise<boolean>;
  /**
   * Enter по стрелочному выбору разрешения (CLI-UI-3d): подтверждает ровно выбранный
   * пункт, ровно один раз. false — выбирать нечего (запроса нет или выбор уже закрыт).
   */
  submitSelectedPermission(): Promise<boolean>;
  /**
   * Живой picker выбора разрешения (CLI-UI-3d): зона ввода направляет в него ↑/↓ и
   * Enter вместо списка команд — второго readline и второй машины выбора нет.
   * null — выбирать нечего: ожидающих нет или выбор закрыт.
   */
  permissionSelection?(): TextPicker<PermissionChoice> | null;
  /**
   * Вернуть закрытый выбор (явный ↑/↓ после Esc): true — выбор снова открыт.
   */
  restorePermissionSelection?(): boolean;
  denyPendingOnEof(): Promise<void>;
  close(): Promise<void>;
  /**
   * Read-only снимок очереди сообщений (CLI-UI-3c /queue): порядок — серверный,
   * потребитель ничего в нём не меняет и ничего не изымает.
   */
  readonly pendingSnapshot: readonly PendingMessage[];
  /**
   * Настройки текущего открытого чата, какие видит живой канал (CLI-W2-2): то, что пришло
   * его open(SessionDto), `session_started` и ответом смены. Read-only, как pendingSnapshot:
   * /mode без аргумента показывает именно их, а не то, что было в DTO момента открытия
   * (после первого хода режим говорит сервер). Чата нет — null: «текущих настроек» нет.
   */
  settings?(): { model: string | null; mode: string | null; personaId: string | null } | null;
  /**
   * Есть ли сохранённый текст после «Стоп», который не удалось вставить в занятый
   * буфер: по этому правилу живёт доступность /restore (та же запись, что у /stop).
   */
  readonly canRestore: boolean;
  /**
   * /restore: повторить сохранённый текст в строке ввода. true — текст вставлен
   * в ПУСТОЙ буфер и сохранение снято; false — сохранения нет или буфер занят
   * (черновик человека не затирается, текст остаётся).
   */
  restoreComposer(): boolean;
  /**
   * Строка отчётности вне хода (выбор команды, отказ, эхо набранного): входит в ленту
   * вида и поднимает новый кадр (доработка CLI-TUI-9: в TUI отчётность команд рисует
   * кадр, а не stdout мимо него). Печать в терминал — за потребителем вида: REPL
   * печатает сам (его путь — прямой вывод), TUI рисует из снимника.
   */
  presentExternal?(line: FeedLine): void;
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
  /** Шов к внешнему контексту: сверенная история, переименование и удаление чата. */
  events?: LiveSessionEvents;
  /** Источник выбранного контекста для строки контекста (проект/чат). */
  contextSource?: LiveContextSource;
  /** Потолок ожидания ответа на Interrupt (мс); по умолчанию — константа модуля. */
  interruptAckTimeoutMs?: number;
  /**
   * true — вид печатает не терминал: строки ленты входят в снимник и рисуются кадром
   * (путь TUI, доработка CLI-TUI-9). Прямая печать в alternate screen сдвигает строки
   * мимо кадра, и его diff рассинхронизируется; здесь presenter в flushOut молчит, а
   * строка контекста не пишется, потому что renderer — feed-backed (его refreshContext
   * — no-op). Печать отчётности команд идёт в ту же ленту: через их FeedBackedRenderer
   * → presentExternal.
   */
  feedBackedOutput?: boolean;
  /**
   * Исход хода для headless-раннера (CLI-HL-2): ровно один вызов на терминальный кадр
   * хода; 'result' побеждает отложенный 'exited' (тот же guard finalizedSeq, что у печати
   * итога). После смены чата, 'chat_deleted' и 'close' для снятого хода не вызывается;
   * отказ колбэка не роняет контроллер. Без опции — поведение прежнее.
   */
  onTurnEnd?: (info: TurnEndInfo) => void;
  /**
   * «Нужен человек» вместо интерактивной карточки (CLI-HL-2). При заданной:
   * permission_request НЕ ставится в PermissionQueue (карточка не печатается,
   * RespondPermission не отправляется), а отдаётся колбэку; ask_question/plan_review/
   * team_plan/team_escalation/provider_limit идут колбэку вместо строки «Сервер ждёт
   * решения…». Без опции — поведение прежнее бит-в-бит.
   */
  onInteractionRequired?: (kind: InteractionKind, detail: unknown) => void;
};

/**
 * Потолок ожидания ответа хаба на Interrupt: молчащий сервер не должен превращать
 * неизвестность в выдуманный исход, но и держать ход вечно тоже не должен.
 */
const DEFAULT_INTERRUPT_ACK_TIMEOUT_MS = 15_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function textOf(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

/** Ключ дедупликации по id: вызов и результат — разные кадры одного инструмента. */
function idKey(message: LiveMessage): string | null {
  switch (message.type) {
    case 'tool_use': return `tool:${message.id}`;
    case 'tool_result': return `result:${message.toolUseId}`;
    case 'permission_request': return `perm:${message.requestId}`;
    case 'plan_review': return `perm:${message.requestId}`;
    case 'ask_question': return `tool:${message.toolUseId}`;
    case 'team_plan': return `team:${message.planId}`;
    case 'interaction_resolved': return `resolved:${message.kind}:${message.id}`;
    default: return null;
  }
}

/** Ключи дедупликации снимка: id, идентичности доставки и хвосты текста последнего хода. */
type SnapshotKeys = {
  ids: Set<string>;
  users: Set<string>;
  /** Полный текст последнего хода по виду ('text' | 'thinking' | 'guest'). */
  tails: Map<string, string>;
};

/**
 * Ключи дедупликации снимка — с теми же префиксами, что у live-кадров.
 *
 * Содержимое (текст, реплики) берётся только из ПОСЛЕДНЕГО хода — от последней
 * user_message до конца: снимок прошлых ходов не должен глушить новый ответ, случайно
 * совпавший по тексту. Идентификаторы (инструменты, запросы) уникальны и берутся целиком.
 * `result` в дедупликацию не входит: это граница хода, а не повторяемое содержимое.
 *
 * Текст не становится ключом целой строки: история хранит текст хода блоками
 * (TurnAccumulator → StoredTextMessage), а живая лента даёт тот же текст дельтами —
 * точковое совпадение дельты с блоком не случается никогда, и текст печатается дважды.
 * Поэтому текст — хвост последнего хода по виду (text/thinking/guest), и дельта
 * опознаётся как его продолжение (см. consumeTextTail).
 */
function historyDedupKeys(history: readonly StoredMessage[]): SnapshotKeys {
  const ids = new Set<string>();
  const users = new Set<string>();
  const tails = new Map<string, string>();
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
      case 'user_message': {
        if (!inLastTurn) break;
        // Реплика без отметки времени не даёт идентификатора доставки: текстовый ключ
        // глушил бы настоящую повторную реплику. Ключ — у любой реплики с отметкой:
        // с 4ffef4a1f сервер метку обычной реплики ставит в точке приёма, одним числом
        // с live-баллоном (дефект 2b9a5252). Метка здесь — только идентичность доставки
        // для дедупа; признак служебного сообщения — auto/senderChatName (см. isServiceMessage).
        if (item.timestamp !== null) users.add(`user:${item.timestamp}:${textOf(item.text)}`);
        break;
      }
      // Текст — не целые строки, а хвост последнего хода по виду: дельты живой ленты
      // опознаются как его продолжение (см. consumeTextTail).
      case 'text': if (inLastTurn) tails.set('text', (tails.get('text') ?? '') + textOf(item.text)); break;
      case 'thinking': if (inLastTurn) tails.set('thinking', (tails.get('thinking') ?? '') + textOf(item.text)); break;
      case 'tool_use': {
        const id = textOf(item.id);
        ids.add(`tool:${id}`);
        // История дописывает результат в запись вызова. Пустой результат тоже сохранён,
        // а сами этапы прогресса ещё не означают, что результат пришёл.
        if (typeof item.result === 'string' || typeof item.finishedAt === 'number' || item.isError === true) {
          ids.add(`result:${id}`);
        }
        break;
      }
      case 'ask_question': ids.add(`tool:${textOf(item.toolUseId)}`); break;
      case 'plan_review': ids.add(`perm:${textOf(item.requestId)}`); break;
      case 'team_plan': ids.add(`team:${textOf(item.planId)}`); break;
      default: break;
    }
  }
  return { ids, users, tails };
}

/**
 * Идентичность доставки user_message. Метку несёт и обычная реплика человека: сервер
 * ставит её в точке приёма и отдаёт одним числом в live-баллон и в запись истории
 * (4ffef4a1f, дефект 2b9a5252) — поэтому ключ из живого кадра и из снимка совпадают.
 * Кадр без метки (сервер до этой правки) идентификатора не даёт — он не дедуплицируется
 * вовсе. Наличие метки — не признак служебного сообщения, а только идентичность доставки
 * для дедупа: признак служебного — auto/senderChatName (см. isServiceMessage).
 */
function userMessageKey(message: UserMessageLiveMessage): string | null {
  if (message.timestamp === null) return null;
  return `user:${message.timestamp}:${message.text}`;
}

/**
 * Признак отправителя user_message — минимальная форма, которую несут и live-сообщение
 * (serverMessages.ts:109), и сохранённая запись истории (storedMessages.ts:23).
 * В снимке истории поля может не быть вовсе (readHistory не разбирает записи,
 * api/client.ts:121-128) — поэтому форма опциональна и проверка ниже на это рассчитана.
 */
export type UserMessageOrigin = { auto?: boolean | null; senderChatName?: string | null };

/**
 * Служебное сообщение, а не реплика человека: доклад задачи или решение команды.
 * Признак — `auto` либо имя чата-отправителя (`senderChatName`), как в веб-морде
 * (chatReducer.ts:567). Отметка времени (`timestamp`) признаком служебного НЕ является:
 * с 4ffef4a1f её несёт и обычная реплика человека, и метка нужна только для дедупа
 * доставки — иначе реплика человека уезжала бы в ветку докладов.
 */
function isServiceMessage(message: UserMessageOrigin): boolean {
  return message.auto === true || (typeof message.senderChatName === 'string' && message.senderChatName !== '');
}

/**
 * Подпись user_message — одна для живой ленты и снимка /history: служебный доклад
 * не выдаётся за реплику человека. Разъезжание подписей ленты и истории — дефект,
 * который эта функция и закрывает (хвост ревью a25ba32c7).
 */
export function userMessageLabel(message: UserMessageOrigin): string {
  if (!isServiceMessage(message)) return 'Вы: ';
  const from = message.senderChatName;
  return typeof from === 'string' && from !== '' ? `Из «${from}»: ` : 'Авто: ';
}

/**
 * Стиль строки реплики (CLI-W3-3): тон ленты определяется там, где известен смысл, —
 * реплика человека несёт стиль 'userMessage' (в ленте — роль userMessage темы), служебный
 * доклад — обычная строка. Различает тот же признак, что и подпись (isServiceMessage):
 * рендер строку по тексту не распознаёт.
 */
export function userMessageStyle(message: UserMessageOrigin): RendererStyle {
  return isServiceMessage(message) ? 'plain' : 'userMessage';
}

/**
 * Записи истории → строки ленты (CLI-W3-2): ОДНА разметка для снимка в ленту TUI и для
 * печати /history (terminal/commands.ts printHistory). Строки ровно те, что печатались
 * в REPL с S2 ('Вы: '/'Ответ: '/'· инструмент:'/'· итог:', 'Ошибка хода:'), — лента
 * открытого чата и срез /history говорят об одних записях одно и то же. Неизвестный
 * kind — без строки (тот же смысл, что default в printHistory: не ошибка и не падение).
 */
type HistoryFeedLine = Extract<FeedLine, { kind: 'print' } | { kind: 'error' }>;

export function historyFeedLines(history: readonly StoredMessage[]): HistoryFeedLine[] {
  const out: HistoryFeedLine[] = [];
  for (const item of history) {
    // Форма записи проверена только типом (readHistory не разбирает поля) — поля
    // читаются с запасным значением, как в printHistory.
    if (!isRecord(item)) continue;
    switch (item.kind) {
      case 'user_message':
        out.push({ kind: 'print', text: `${userMessageLabel(item)}${textOf(item.text)}`, style: userMessageStyle(item) });
        break;
      case 'text':
        out.push({ kind: 'print', text: `Ответ: ${textOf(item.text)}`, style: 'plain' });
        break;
      case 'tool_use': {
        const name = typeof item.name === 'string' ? item.name : '—';
        out.push({ kind: 'print', text: `· инструмент: ${name}`, style: 'plain' });
        break;
      }
      case 'result': {
        const subtype = typeof item.subtype === 'string' ? item.subtype : '—';
        out.push({ kind: 'print', text: `· итог: ${subtype}`, style: 'plain' });
        break;
      }
      case 'error':
        out.push({ kind: 'error', text: `Ошибка хода: ${textOf(item.text)}` });
        break;
      case 'interrupted':
        out.push({ kind: 'print', text: '· ход остановлен пользователем', style: 'plain' });
        break;
      case 'session_started': {
        const model = typeof item.model === 'string' ? item.model : '—';
        const mode = typeof item.mode === 'string' ? item.mode : '—';
        out.push({ kind: 'print', text: `· ход: ${model} · ${mode}`, style: 'muted' });
        break;
      }
      case 'thinking':
        out.push({ kind: 'print', text: '· размышление (свёрнуто)', style: 'muted' });
        break;
      default:
        break;
    }
  }
  return out;
}

/**
 * Строки снимка очереди сообщений (CLI-UI-3c): ОДНОТ форматтер для /queue и для
 * автоматической печати изменений. Номер `[N]` даёт реплике адрес — по нему идёт
 * `/queue N` и выбор в picker'е; прежняя метка «в очереди» сохранена: новый формат
 * не ослабляет существующий контракт печати. При занятом ходе отделитель говорит,
 * что эти реплики ещё не запущены: queued и активный ход — разные состояния.
 */
export function formatQueueLines(items: readonly PendingMessage[], busy: boolean): string[] {
  if (items.length === 0) return ['Очередь пуста · 0 реплик.', 'Очередь сообщений пуста.'];
  const lines = [`Очередь сообщений: ${items.length}.`];
  if (busy) lines.push('Идущий ход отделён: эти реплики ещё не запущены (queued).');
  for (const [index, item] of items.entries()) {
    const from = item.senderChatName !== null && item.senderChatName !== '' ? ` из «${item.senderChatName}»` : '';
    lines.push(`  [${index + 1}] в очереди${from}: ${item.text}`);
  }
  return lines;
}

/**
 * Состояние живого хода → вид состояния строки контекста. `starting` — покой
 * (дефолт новорождённого чата, не фаза хода), `orphaned` — состояние чата без обещания
 * хода: в строке это «…», а не «ход идёт»/«готов» — ни того, ни другого нет.
 */
function contextKindForState(state: TurnState): ContextKind {
  switch (state) {
    case 'working': case 'waiting': return 'working';
    case 'error': return 'error';
    // 'finished' — жизненный цикл, а не доказательство успеха (тот же смысл, что в
    // строке статуса): маркер «✓» («готов») ему не ставится.
    case 'active': return 'ready';
    case 'finished': return 'idle';
    case 'orphaned': return 'idle';
    default: return 'idle';
  }
}

/** Текст состояния для строки контекста: словесный и короткий, тот же смысл, что у строки статуса. */
function contextStateText(state: TurnState): string {
  switch (state) {
    case 'working': return 'ход идёт';
    case 'waiting': return 'ждёт решения';
    case 'active': return 'готов к вводу';
    case 'finished': return 'ход завершён';
    case 'error': return 'ошибка хода';
    case 'orphaned': return 'состояние orphaned';
    default: return 'ожидание';
  }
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
  private readonly events: LiveSessionEvents;
  private readonly contextSource: LiveContextSource | null;
  private readonly interruptAckTimeoutMs: number;
  /** true — вид рисует кадр, не терминал (см. ChatSessionControllerOptions.feedBackedOutput). */
  private readonly feedBackedOutput: boolean;
  /** Швы headless-раннера (CLI-HL-2): исход хода и «нужен человек» вместо карточки. */
  private readonly onTurnEndCb: ((info: TurnEndInfo) => void) | null;
  private readonly onInteractionRequiredCb: ((kind: InteractionKind, detail: unknown) => void) | null;

  private epoch = 0;
  private sessionId: string | null = null;
  private sessionDto: SessionDto | null = null;
  private buffering = false;
  /**
   * Кадры открытого чата, накопленные на время чтения history: unknown-кадр (у него нет
   * id чата) в буфер не попадает — его снимает точка входа handleLive, поэтому тип буфера
   * — только кадры с id: разбор буфера сверяет id с текущим чатом.
   */
  private buffer: Extract<LiveMessage, { sessionId: string }>[] = [];
  /** Идентичности доставки снимка (user_message с отметкой). */
  private seen = new Set<string>();
  /** Id-ключи живых кадров этого поколения: тот же кадр не печатается дважды. */
  private seenIds = new Set<string>();
  /** Id-ключи снимка истории: реплей сохранённого кадра не печатается из буфера. */
  private snapshotIds = new Set<string>();
  /** Идентичности уже напечатанных user_message: повтор той же доставки не печатается. */
  private seenUsers = new Set<string>();
  /**
   * Хвост текста последнего хода снимка по виду ('text' | 'thinking' | 'guest'):
   * дельта живой ленты опознаётся как его продолжение, а не как целая строка
   * (см. consumeTextTail). Пустой хвост, начало нового хода в буфере и первый не
   * подходящий кадр цепочку закрывают.
   */
  private textTails = new Map<string, string>();
  /** В буфере этого окна начался новый ход: его текст не продолжение снимка. */
  private bufferNewTurn = false;
  /** Снимок очереди сообщений: заменяется целиком на каждый pending_messages. */
  private pendingItems: PendingMessage[] = [];
  /**
   * Запросы разрешения, на которые ответ ушёл от ЭТОГО клиента. Вердикт разрешения
   * сервер рассылает во всю группу чата, включая того, кто ответил (TurnProcessHost.cs:662),
   * и на живом стенде этот кадр приходит раньше, чем RespondPermission вернётся: без
   * различения свой ответ читается как чужой (b76df024). Свой запрос очередь снимет сама.
   */
  private ownAnswers = new Set<string>();
  /**
   * Поколение восстановления, подтвердившее снимок очереди (434b495c). Снимок переживает
   * сверку (сервер повторяет его в JoinSession), но только снимок текущего поколения
   * подтверждает его: очередь — состояние текущего процесса сервера, и что именно он
   * держит после перезапуска, говорит только его собственный снимок. После заведённой
   * сверки без pending_messages старый снимок не подтверждён ничем — это призрак,
   * он снимается с честным «пуста».
   */
  private pendingSnapshotEpoch = 0;
  /** true — последний снимок очереди прислал сервер, а не остался от прежней сверки. */
  private pendingFresh = false;
  /**
   * Текст composer_restore, который не удалось вставить в занятый буфер (CLI-UI-3c):
   * он не теряется — ждёт /restore. Снимается после успешной вставки и очищается при
   * text=null, смене чата и выходе: чужой текст не может вернуться в другой чат.
   */
  private restoreText: string | null = null;

  /** Номер поколения восстановления: каждый reconnect (и open/close) увеличивает его. */
  private connectionEpoch = 0;
  /** Идущая сверка: ключ sessionId + epoch, чтобы не запускать вторую параллельно. */
  private resync: { key: string; promise: Promise<void> } | null = null;
  /** Идущая послеходовая перечитка истории: одной на ход, параллельной второй не бывает. */
  private historyRefresh: { key: string; promise: Promise<void> } | null = null;
  /** true — снимок этого хода уже перечитан: догнавший его result/exited не даёт второго чтения. */
  private historyRefreshedForTurn = false;
  /** Разрыв случился при незавершённом потоке: текст мог потеряться. */
  private deltaSinceTurnEnd = false;
  /** Поколение, для которого пропуск уже напечатан: onReconnecting повторяется попытками. */
  private warnedMissFor = -1;
  /** После показа предупреждения о пропуске ближайший result/exited сверяет историю ещё раз. */
  private verifyAfterTurn = false;

  private state: TurnState = 'idle';
  /**
   * Модель текущего чата: приходит `session_started`, гасится при смене чата/выходе.
   * До прихода — null: в строке контекста поле честно опущено.
   */
  private model: string | null = null;
  /**
   * Режим прав и собеседник текущего чата (CLI-W2-2): свойства конкретного чата,
   * приходят open(SessionDto) и `session_started` (он — факт идущего хода: сервер
   * говорит тот режим, с которым он реально идёт), гасятся при смене чата и выходе.
   * Неизвестный wire-режим — null («неизвестен»), а не подставленный «acceptEdits».
   */
  private mode: SessionModeDto | null = null;
  private personaId: string | null = null;
  /**
   * Текущий шаг хода (инструмент/размышление): меняется tool_*- и thinking-кадрами,
   * снимается терминальным кадром хода (result/error/exited), сменой чата и выходом —
   * за пределами хода текущего шага нет (см. session/snapshot.ts: Activity).
   */
  private activity: Activity | null = null;
  /**
   * id вызова текущего шага (CLI-W4-ACTIVITY): путь наследуют только кадры того же
   * вызова — `tool_started`/`tool_progress` с другим `toolUseId` чужой путь не несут.
   */
  private activityToolUseId: string | null = null;
  /** Отправка принята сервером: ход занят, пока не закончился (см. преамбулу). */
  private acceptedSend = false;
  /** seq хода, чей итог уже напечатан: повторный терминальный кадр не даёт второй строки. */
  private finalizedSeq: number | null = null;
  /** seq хода, чей exited ждёт ответа на отправленный Interrupt. */
  private pendingExit: number | null = null;
  private closed = false;
  private unsubscribes: Array<() => void> = [];

  /**
   * Лента вида (session/snapshot.ts): строки контроллера в порядке их появления.
   * Она — состояние контроллера, а не второй журнал: печатает её презентер, читает TUI.
   */
  private feedLines: FeedLine[] = [];
  /** Номер кадра вида: +1 на каждое изменение (строки или состояние). */
  private snapshotRevision = 0;
  private readonly snapshotListeners = new Set<SnapshotListener>();
  /** Строковый презентер: адаптер вида к нынешним print/stream/status TerminalRenderer. */
  private readonly presenter: InlineSessionPresenter;
  /**
   * Очередь вывода текущего метода-точки входа: его строки входят в ленту и печатаются
   * на flush() — после тела метода. Так порядок относительно прямого вывода
   * PermissionQueue (её диалог и ответы — её собственный вывод) остаётся прежним.
   */
  private pendingOut: FeedLine[] = [];
  /** Текст текущего потока ответа (для streamTail снимка); пуст — потока нет. */
  private streamBuffer = '';

  constructor(options: ChatSessionControllerOptions) {
    this.api = options.api;
    this.token = options.token;
    this.hub = options.hub;
    this.renderer = options.renderer;
    this.presenter = new InlineSessionPresenter(this.renderer);
    this.verbose = options.verbose ?? false;
    this.turns = options.turns ?? new TurnRegistry();
    this.events = options.events ?? {};
    this.contextSource = options.contextSource ?? null;
    this.interruptAckTimeoutMs = options.interruptAckTimeoutMs ?? DEFAULT_INTERRUPT_ACK_TIMEOUT_MS;
    this.feedBackedOutput = options.feedBackedOutput === true;
    this.onTurnEndCb = options.onTurnEnd ?? null;
    this.onInteractionRequiredCb = options.onInteractionRequired ?? null;
    this.permissions = options.permissions ?? new PermissionQueue(
      this.renderer,
      async (sessionId, requestId, behavior) => {
        // Ответ считается своим с момента отправки: разрешение снимется им же, и печатать
        // его «ответом другого клиента» нельзя. Отказанная отправка своей не остаётся.
        this.ownAnswers.add(requestId);
        try {
          await this.hub.respondPermission(sessionId, requestId, behavior);
        } catch (err) {
          this.ownAnswers.delete(requestId);
          throw err;
        }
      },
    );
    this.unsubscribes = [
      this.hub.onMessage((message) => { this.handleLive(message); }),
      this.hub.onReconnecting(() => { this.handleReconnecting(); }),
      this.hub.onReconnected(() => { this.handleReconnected(); }),
      this.hub.onClose(() => { this.handleClose(); }),
    ];
  }

  /**
   * Read-only снимок живого сессии (CLI-TUI-5): вид контроллера в момент вызова.
   * Ключ — sessionId; revision монотонна; epoch — поколение восстановления (поздняя
   * работа старого поколения в вид не входит: её отбрасывают isLiveResync/open-гейты).
   */
  snapshot(): SessionSnapshot {
    return {
      sessionId: this.sessionId,
      revision: this.snapshotRevision,
      epoch: this.connectionEpoch,
      feed: [...this.feedLines],
      streaming: this.streamBuffer !== '',
      streamTail: this.streamBuffer,
      pending: [...this.pendingItems],
      permissionCount: this.permissions.size,
      permission: this.permissions.current,
      model: this.model,
      mode: this.mode,
      personaId: this.personaId,
      activity: this.activity,
    };
  }

  /**
   * Подписаться на снимок: слушатель получает каждый новый кадр (тот же объект для всех
   * подписчиков). Возвращает отписку. Отказ слушателя не обрывает ход и не даёт
   * unhandled rejection — он ловится на вызове.
   */
  subscribe(listener: SnapshotListener): () => void {
    this.snapshotListeners.add(listener);
    return () => { this.snapshotListeners.delete(listener); };
  }

  /** Semantic effect вида: входит в очередь вывода текущего метода и печатается на flush(). */
  private emit(line: FeedLine): void {
    this.pendingOut.push(line);
  }

  /** Строка содержимого ленты в stdout ('error' — та же строка с маркером «! », не stderr). */
  private printLine(text: string, style: RendererStyle = 'plain'): void {
    this.emit({ kind: 'print', text, style });
  }

  /** Строка отказа в stderr — тот же слот, что писал renderer.error напрямую. */
  private errorLine(text: string): void {
    this.emit({ kind: 'error', text });
  }

  /**
   * Строка состояния (status-слот). `event: true` — однократное событие состояния
   * (итог хода, обрыв и восстановление связи, orphaned): оно переживает момент и
   * входит в ленту кадра; без отметки — транзиентный прогресс, который лена не хранит.
   */
  private statusLine(text: string, style: RendererStyle = 'muted', event = false): void {
    this.emit({ kind: 'status', text, style, event });
  }

  /** Кусок потока ответа; его текст накапливается в streamTail снимка. */
  private streamLine(text: string): void {
    this.streamBuffer += text;
    this.emit({ kind: 'stream', text });
  }

  /** Закрыть поток ответа: строка конца — часть порядка ленты («Итог:» идёт после неё). */
  private endStreamLine(): void {
    this.streamBuffer = '';
    this.emit({ kind: 'endStream' });
  }

  /**
   * Вынести очередь вывода: строки входят в ленту (revision +1), печатаются presentером
   * и доходят до подписчиков одним кадром. Зовётся на конце каждого метода-точки входа
   * и перед вызовами, печатающими напрямую (PermissionQueue), — иначе их строки
   * оказались бы перед уже собранными строками метода.
   */
  private flushOut(): void {
    if (this.pendingOut.length === 0) return;
    const lines = this.pendingOut;
    this.pendingOut = [];
    const from = this.feedLines.length;
    for (const line of lines) this.feedLines.push(line);
    this.snapshotRevision += 1;
    // В feed-backed пути (TUI) лента рисуется кадром из снимника: печать презентером
    // добавила бы те же строки в stdout мимо кадра (двойной вывод и рассинхрон diff).
    if (!this.feedBackedOutput) this.presenter.emitFeed(this.feedLines, from);
    this.notifySubscribers();
  }

  /** Изменение состояния без строк (смена чата, ответ разрешения): новый кадр вида без печати. */
  private publishState(): void {
    if (this.pendingOut.length > 0) { this.flushOut(); return; }
    this.snapshotRevision += 1;
    this.notifySubscribers();
  }

  private notifySubscribers(): void {
    if (this.snapshotListeners.size === 0) return;
    const frame = this.snapshot();
    for (const listener of [...this.snapshotListeners]) {
      // Отказ подписчика — не отказ хода: потребитель вида не владеет контроллером.
      try {
        listener(frame);
      } catch {
        // Слушатель отвечает за себя; контроллер продолжает.
      }
    }
  }

  get session(): string | null {
    return this.sessionId;
  }

  /** Read-only снимок очереди: тот же массив, что держит автомат; потребитель его не меняет. */
  get pendingSnapshot(): readonly PendingMessage[] {
    return this.pendingItems;
  }

  get canRestore(): boolean {
    return this.restoreText !== null;
  }

  /**
   * /restore: вставляет сохранённый текст через тот же шов prefill (пустой буфер —
   * право человека на черновик сильнее). При отказе текст остаётся: повтор возможен,
   * когда строка освободится.
   */
  restoreComposer(): boolean {
    const text = this.restoreText;
    if (text === null) return false;
    if (this.renderer.inputZone?.prefill?.(text) !== true) return false;
    this.restoreText = null;
    return true;
  }

  /**
   * Строка отчётности вне хода (доработка CLI-TUI-9): выбор команды, отказ, эхо
   * набранного — входят в ленту вида и поднимают новый кадр. Печать/рисование — за
   * потребителем вида: REPL печатает сам (его путь — прямой вывод, он и правильный),
   * TUI рисует ленту из снимника. Порядок — тот же emit/flushOut, что у строк хода.
   */
  presentExternal(line: FeedLine): void {
    this.emit(line);
    this.flushOut();
  }

  get currentState(): TurnState {
    return this.state;
  }

  /** Занятый ход: серверный статус или принятая сервером отправка (см. `acceptedSend`). */
  isBusy(): boolean {
    return BUSY_STATES.has(this.state) || this.acceptedSend;
  }

  /**
   * Номер текущего хода в общем реестре; 0 — чат не открыт или ещё никогда не был занят.
   * Меняется только на начале нового хода (TurnRegistry.enter поднимает номер, когда ход
   * не занят) — по нему потребитель шва отличает новый ход от продолжения прежнего.
   */
  turnSeq(): number {
    const sessionId = this.sessionId;
    return sessionId === null ? 0 : this.turns.currentSeq(sessionId);
  }

  /**
   * Отдать известные факты контекста в строку (CLI-UI-3a).
   *
   * Событие чата, который больше не выбран, не меняет строку нового чата: событие
   * прежнего чата отсекается по sessionId в handleLive, а транспортные кадры
   * (reconnect/resync) не несут чужих фактов контекста.
   * `connection` — свойство транспорта, а не чата: оно применяется независимо от выбора.
   * Проект/чат подставляются из текущего ContextStore: строка всегда говорит то, что
   * выбрано сейчас, а не то, что было при событии. Модель — свойство открытого чата,
   * а не выбора: она в строке только пока строка говорит чат, к которому она относится
   * (после выбора без открытия — явно null: setContext merge'ит патч, и опущенное поле
   * оставило бы в строке модель прежнего чата).
   */
  private pushContext(patch: Partial<ContextFacts>): void {
    if (this.closed) return;
    const scoped = Object.keys(patch).some((key) => key !== 'connection');
    const facts: Partial<ContextFacts> = { ...patch };
    if (scoped) {
      const context = this.contextSource?.() ?? null;
      if (context !== null) {
        facts.projectId = context.projectId;
        facts.projectName = context.projectName;
        facts.chatName = context.chatName;
      }
      const hasChat = context === null ? this.sessionId !== null : context.chatName !== null;
      facts.model = hasChat ? this.model : null;
    }
    this.renderer.setContext(facts);
  }

  /**
   * Выбор контекста сменился (openThroughLive, /use): перечитать текущий ContextStore
   * и обновить строку текущим состоянием. Строка обязана следовать за выбором и без
   * открытого чата: /use <проект> без открытия показывает новый проект, а не прежний
   * контекст. Модель и состояние — свои: после смены чата модели ещё нет (до
   * session_started — честно опущена, и выбор без открытия её тоже опускает: модель —
   * свойство чата), а состояние нового чата — его текущий статус, а не прежнее
   * состояние прежнего.
   */
  contextChanged(): void {
    // Зовёт тот, кто только что применил выбор: его поколение всегда последнее.
    // Буфер ещё не разобран — это не мешает: буферные кадры относятся к этому же чату
    // и допишут строку своим состоянием при flush.
    if (this.closed) return;
    this.pushContext({ kind: contextKindForState(this.state), stateText: contextStateText(this.state) });
  }

  hasPendingPermission(): boolean {
    return this.permissions.size > 0;
  }

  answerPermission(line: string): Promise<boolean> {
    // Ответ и его строка — вывод самой очереди: строки контроллера должны предшествовать.
    this.flushOut();
    return this.afterAnswer(this.permissions.handleLine(line));
  }

  /**
   * Enter по стрелочному выбору: подтверждает ровно выбранный пункт очереди
   * (начальный выбор — «отклонить»). Состояние строки возвращает тот же шов, что
   * обычный ответ.
   */
  submitSelectedPermission(): Promise<boolean> {
    const picker = this.permissions.selectionPicker;
    if (picker === null) return Promise.resolve(false);
    const choice = picker.submit();
    if (choice === null) return Promise.resolve(false);
    this.flushOut();
    return this.afterAnswer(this.permissions.answerSelected(choice));
  }

  /** Текущий picker выбора разрешения для зоны ввода (repl.ts). */
  permissionSelection(): TextPicker<PermissionChoice> | null {
    return this.permissions.selectionPicker;
  }

  /** Вернуть закрытый выбор разрешения: явный ↑/↓ после Esc открывает его заново. */
  restorePermissionSelection(): boolean {
    return this.permissions.restoreSelection();
  }

  /**
   * Общий хвост любого ответа: свой ответ серверный interaction_resolved своего
   * requestId не печатает (b76df024), поэтому состояние строки возвращает сам
   * ответивший: очередь пуста — строка говорит текущий ход.
   */
  private afterAnswer(answered: Promise<boolean>): Promise<boolean> {
    return answered.then((done) => {
      if (done && this.permissions.size === 0) {
        this.pushContext({ kind: contextKindForState(this.state), stateText: contextStateText(this.state) });
      }
      // Ответ изменил permissionCount вида: кадр без строк (очередь печатала сама).
      if (done) this.publishState();
      return done;
    });
  }

  /**
   * Открыть чат: JoinSession ДО GET history, live-события во время загрузки буферизуются.
   * Возвращает снимок для печати вызывающим; после печати вызывающий зовёт flushBuffered(),
   * чтобы буфер лёг в ленту уже с дедупликацией. null — выбор перебит более поздним open.
   * `sameChat` — тот же чат открыт повторно: лента осталась его, и вызывающий не печатает
   * историю заново (решение доработки b5361b00 — см. openThroughLive в commands.ts).
   */
  async open(session: SessionDto): Promise<{ history: StoredMessage[]; sameChat: boolean; seeded: boolean } | null> {
    const epoch = ++this.epoch;
    const previous = this.sessionId;
    const sameChat = previous === session.id;
    this.sessionId = session.id;
    this.sessionDto = session;
    // Открытие — тоже смена поколения: незавершённая сверка прежнего чата не должна
    // применить свой снимок поверх только что выбранного.
    this.connectionEpoch += 1;
    this.buffering = true;
    this.buffer = [];
    this.pendingFresh = false;
    this.seen.clear();
    this.seenIds.clear();
    this.snapshotIds.clear();
    this.seenUsers.clear();
    this.textTails.clear();
    this.bufferNewTurn = false;
    this.pendingItems = [];
    this.pendingSnapshotEpoch = 0;
    this.deltaSinceTurnEnd = false;
    this.warnedMissFor = -1;
    this.verifyAfterTurn = false;
    this.historyRefreshedForTurn = false;
    this.state = 'idle';
    // Модель — свойство конкретного чата: до его session_started поле честно опущено.
    this.model = null;
    // Режим и собеседник — тоже свойства этого чата: их говорит его DTO (тот же Session,
    // который открыли). Неизвестное или отсутствующее значение — null, а не прежнее
    // значение прежнего чата: чужой режим в строке нового был бы неправдой.
    this.mode = isSessionMode(session.mode) ? session.mode : null;
    this.personaId = typeof session.personaId === 'string' && session.personaId !== '' ? session.personaId : null;
    // Текущего шага ещё нет: он начнётся первыми кадрами хода (или буфера этого окна).
    this.activity = null;
    this.activityToolUseId = null;
    this.acceptedSend = false;
    // Лента нового чата начинается с чистого листа: итог прежнего хода к ней не относится,
    // а seq у другого чата может совпасть числом.
    this.finalizedSeq = null;
    this.pendingExit = null;

    try {
      await this.hub.joinSession(session.id);
      if (epoch !== this.epoch) return null;
      if (previous !== null && previous !== session.id) {
        // Выходим из прежнего чата ПОСЛЕ удачного входа в новый: отказ JoinSession не
        // оставляет нас без ленты старого чата. События обоих фильтруются по sessionId.
        // Здесь же и смена: ожидающие разрешения прежнего чата отклоняются, а не снимаются
        // молча — ушедший клиент не должен держать серверный запрос до его таймаута.
        // Повторное открытие того же чата их не трогает: они относятся к оставшемуся
        // открытым хода, а не к ушедшему клиенту.
        await this.permissions.denyAll();
        try {
          await this.hub.leaveSession(previous);
        } catch {
          // Не ушли со старого — новый уже открыт, лента прежнего просто не нужна.
        }
        if (epoch !== this.epoch) return null;
        this.turns.forget(previous);
        // Смена чата снимает и сохранённый текст прежнего: /restore другого чата —
        // чужая реплика в новой ленте.
        this.restoreText = null;
        // Лента принадлежит текущей сессии: строки прежнего чата в новый не переходят —
        // TUI читает snapshot().feed напрямую. Для REPL печать не меняется: презентер
        // выводит только срез [from..end), а история нового чата печатается вызывающим
        // (printOpened), минуя ленту.
        this.feedLines = [];
        this.pendingOut = [];
      }
      const history = await this.readHistory(session);
      if (epoch !== this.epoch) return null;
      this.applySnapshotKeys(history);
      // Лента feed-backed вида (TUI) получает полную историю сама, до сброса живого
      // буфера: TUI читает snapshot().feed напрямую, а печать вызывающего давала бы в
      // ленте только хвост (дефект репро CLI-W3-1: 4 строки из 60). Ключи дедупа уже
      // применены выше — живые кадры окна загрузки не дублируют seeded-записи.
      // Путь презентера (REPL) не тронут: там историю печатает вызывающий (printOpened),
      // и лента её не заполняется — прежний текстовый вывод остаётся прежним.
      const seedFeed = this.feedBackedOutput && !sameChat && history.length > 0;
      if (seedFeed) {
        for (const line of historyFeedLines(history)) this.emit(line);
      }
      // Строку открытого чата печатает вызывающий (openThroughLive → contextChanged):
      // сам open остаётся без вывода — снимок печатается один раз и в своём порядке.
      // Вид при этом сменился (новый sessionId, пустая лента и очередь) — кадр без строк.
      this.publishState();
      return { history, sameChat, seeded: seedFeed };
    } catch (err) {
      if (epoch === this.epoch) {
        this.buffering = false;
        this.buffer = [];
        this.sessionId = previous;
        this.state = 'idle';
        this.publishState();
      }
      throw err;
    }
  }

  /**
   * Настройки открытого чата, какие видел этот канал (см. LiveSession.settings).
   * Чата нет — null: их не о чем спрашивать.
   */
  settings(): { model: string | null; mode: string | null; personaId: string | null } | null {
    if (this.sessionId === null) return null;
    return { model: this.model, mode: this.mode, personaId: this.personaId };
  }

  /**
   * Применить ответ смены настроек этого же чата (CLI-W2-2): только их и новый кадр вида.
   * Повторного open здесь нет по праву: смена модели/режима/собеседника не меняет ни
   * JoinSession, ни историю, ни очередь — перечитать их значило бы второй раз рассказать
   * то же о том же чате. Чужой или уже закрытый чат — false: ответ older открытия
   * не подставляется в новый вид (тот же порядок, что у apply() контекста).
   */
  settingsChanged(session: SessionDto): boolean {
    if (this.closed || this.sessionId === null || this.sessionId !== session.id) return false;
    this.model = typeof session.model === 'string' && session.model !== '' ? session.model : this.model;
    if (isSessionMode(session.mode)) this.mode = session.mode;
    this.personaId = typeof session.personaId === 'string' && session.personaId !== '' ? session.personaId : this.personaId;
    this.publishState();
    return true;
  }

  /** Применить буфер, накопленный во время history, и продолжить живую ленту. */
  flushBuffered(): void {
    if (!this.buffering) return;
    this.buffering = false;
    const pending = this.buffer.splice(0);
    let merged = false;
    for (const message of pending) {
      // Кадр относится к открытому чату: тот же guard, что у точки входа live-событий,
      // но сверяется ПОСЛЕ каждого кадра — сам разбор может закрыть чат (chat_deleted),
      // и оставшиеся кадры мёртвой сессии (или второй chat_deleted) уже не разбираются.
      if (this.sessionId === null || message.sessionId !== this.sessionId) continue;
      if (this.isBufferedDuplicate(message)) {
        // Слив шага — изменение состояния без строк: кадр публикует хвост метода.
        merged = this.mergeToolUseRepeat(message) || merged;
        continue;
      }
      this.dispatch(message);
    }
    // Изменившийся шаг (путь повторного tool_use) без строк обновил бы вид молча —
    // публикуем штатным publishState. Совпавший повтор кадра не даёт вовсе.
    if (merged) this.publishState();
    else this.flushOut();
  }

  /**
   * Строка хода: тот же SendMessage, что у веб-морды (пути/режим/auto клиент не выставляет).
   * Возвращает исход отправки (CLI-HL-2): headless-раннеру нужен достоверный исход без
   * исключения — сбой транспорта есть 'unknown' (та же строка предупреждения), а не проброс
   * наружу; отправки не было (чата нет, пустой текст) — тоже 'unknown': исхода нет, и
   * честное значение для этого — только оно. Вызовы REPL/TUI, игнорирующие результат,
   * от этого не меняются.
   */
  async send(text: string): Promise<SendOutcome | 'unknown'> {
    const sessionId = this.sessionId;
    if (sessionId === null) {
      this.printLine('Сначала откройте чат: /chats → /open 1 или создайте: /new.', 'muted');
      this.flushOut();
      return 'unknown';
    }
    const trimmed = text.trim();
    if (trimmed === '') return 'unknown';
    let outcome: SendOutcome;
    try {
      outcome = await this.hub.sendMessage(sessionId, trimmed);
    } catch (err) {
      this.reportFailure(err);
      // Idempotency key у SendMessage нет: автоповтор мог бы отправить ход дважды.
      // Исход неизвестен — человек повторит сам, а лента сверяется после reconnect.
      this.printLine(
        'Исход отправки неизвестен: сообщение могло не дойти. Автоповтора нет; сверьтесь с лентой (/history).',
        'muted',
      );
      this.flushOut();
      return 'unknown';
    }
    if (outcome === 'refused') {
      // Реплика отклонена ДО принятия: ход не начинался — ни баллона, ни занятости хода,
      // ни автоповтора. Причина отказа — в серверном error-кадре: он и есть единственная
      // строка клиента об этом отказе (та же одна точка правды, что в веб-морде — b49bb364).
      return outcome;
    }
    // Сервер принял сообщение: ход занят сразу, не дожидаясь status_changed — Ctrl+C
    // сразу после отправки должен прерывать ход, а не сообщать «Ход не идёт».
    // Тот же факт входит и в общий реестр: без него первый Ctrl+C в этом окне получил бы
    // «Interrupt уже отправлен за этот ход», хотя за этот ход ещё ничего не уходило.
    this.acceptedSend = true;
    this.turns.enter(sessionId);
    if (outcome === 'started') {
      // Отправитель своей реплики с сервера не получает (senderConnectionId) — печатаем сами.
      this.printLine(`Вы: ${trimmed}`, 'userMessage');
      this.flushOut();
      return outcome;
    }
    this.printLine(
      outcome === 'queued-preempted'
        ? 'Сообщение в очереди: идущий ход прерван ради него.'
        : 'Сообщение в очереди: чат занят, отправлю после завершения хода.',
      'muted',
    );
    this.flushOut();
    return outcome;
  }

  /**
   * Прерывание хода. Не более одного Interrupt за серверный ход (TurnRegistry), отказ права
   * не выдаётся за остановку: «Ход прерван.» печатается только по серверному терминальному
   * кадру и только если вызов этого seq подтверждён. Результат вызова живёт в реестре, а
   * возвращённый Promise — тот же, что ждёт REPL при выходе (потребитель, не владелец).
   */
  async interrupt(): Promise<boolean> {
    const sessionId = this.sessionId;
    if (sessionId === null) {
      this.printLine('Чат не открыт: прерывать нечего.', 'muted');
      this.flushOut();
      return false;
    }
    if (!this.isBusy()) {
      this.printLine('Ход не идёт: прерывать нечего.', 'muted');
      this.flushOut();
      return false;
    }
    const seq = this.turns.tryInterrupt(sessionId);
    if (seq === 0) {
      this.printLine('Interrupt уже отправлен за этот ход: Второй Ctrl+C — выход.', 'muted');
      this.flushOut();
      return false;
    }
    this.printLine('Отправляю Interrupt…', 'muted');
    const promise = this.requestInterrupt(sessionId, seq);
    this.turns.registerInterrupt(sessionId, seq, promise);
    // Исходные строки (onInterruptSettled/reportFailure) приходят после await:
    // «Отправляю…» обязано быть напечатано до них — тот же порядок, что был.
    this.flushOut();
    return (await promise) === 'accepted';
  }

  /**
   * Вызов хаба и его исход за конкретный seq. Ответа ждём не дольше потолка: молчащий
   * сервер даёт исход unknown, а не выдуманное «прервано» или «упало». Отказ права
   * печатается сразу и остаётся отдельной строкой; обрыв транспорта — тоже unknown.
   */
  private requestInterrupt(sessionId: string, seq: number): Promise<InterruptOutcome> {
    const attempt = this.hub.interrupt(sessionId).then(
      (): InterruptOutcome => 'accepted',
      (err: unknown): InterruptOutcome => {
        if (hubDenialCode(err) === null) return 'unknown';
        this.reportFailure(err);
        return 'denied';
      },
    );
    let timer: NodeJS.Timeout | null = null;
    const timeout = new Promise<InterruptOutcome>((resolve) => {
      timer = setTimeout(() => { resolve('unknown'); }, this.interruptAckTimeoutMs);
      timer.unref(); // ожидание ответа не держит процесс живым само по себе
    });
    return Promise.race([attempt, timeout])
      .finally(() => { if (timer !== null) clearTimeout(timer); })
      .then((outcome) => {
        this.onInterruptSettled(sessionId, seq, outcome);
        return outcome;
      });
  }

  /**
   * Ответ на Interrupt получен. Подтверждение ставится только за свой seq (реестр сам
   * отбросит ответ прежнего хода). Строка «жду завершения» — до итоговой: после result
   * или после смены хода её уже не печатаем.
   */
  private onInterruptSettled(sessionId: string, seq: number, outcome: InterruptOutcome): void {
    if (outcome === 'accepted') this.turns.acceptInterrupt(sessionId, seq);
    if (this.finalizedSeq === seq) return;
    if (this.closed || this.sessionId !== sessionId) return;
    if (this.turns.currentSeq(sessionId) !== seq) return;
    if (outcome === 'accepted') {
      this.printLine('Сервер принял Interrupt; жду завершения хода.', 'muted');
    }
    this.flushOut();
  }

  /** EOF/не-TTY при живом соединении: ожидающие разрешения отклоняются. */
  async denyPendingOnEof(): Promise<void> {
    // Очередь печатает отказ сама: строки контроллера должны предшествовать ей.
    this.flushOut();
    await this.permissions.denyAll();
    this.publishState();
  }

  /** Выход: LeaveSession и stop. Ход на сервере при этом продолжается. */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const sessionId = this.sessionId;
    this.epoch += 1;
    this.connectionEpoch += 1;
    this.sessionId = null;
    this.sessionDto = null;
    this.buffering = false;
    this.buffer = [];
    this.pendingItems = [];
    this.pendingSnapshotEpoch = 0;
    this.restoreText = null;
    this.state = 'idle';
    this.model = null;
    this.mode = null;
    this.personaId = null;
    this.activity = null;
    this.activityToolUseId = null;
    this.acceptedSend = false;
    this.finalizedSeq = null;
    this.pendingExit = null;
    // Тот же смысл, что при смене чата: ожидающие запросы отклоняются, пока соединение
    // ещё живо, — иначе сервер держит их до своего таймаута. Очередь печатает их сама:
    // строки контроллера должны предшествовать её строкам.
    this.flushOut();
    await this.permissions.denyAll();
    for (const unsubscribe of this.unsubscribes.splice(0)) unsubscribe();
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
    // Вид закрыт: чата, очереди и модели больше нет — кадр без строк.
    this.publishState();
  }

  /** Единственный вход live-событий: публичный ради тестов, подписка уже стоит. */
  handleLive(message: LiveMessage): void {
    if (message.type === 'unknown') {
      if (this.verbose) {
        this.printLine(`Неизвестное событие: ${message.originalType || '—'}`, 'muted');
      }
      this.flushOut();
      return;
    }
    if (this.sessionId === null || message.sessionId !== this.sessionId) return;
    if (this.buffering) {
      // Начало нового хода в буфере — граница: текст после неё не продолжение снимка,
      // даже если совпал с ним дословно. turn_start_phase приходит только с началом
      // хода (status_changed — нет: сервер повторяет и текущий статус в JoinSession).
      if (message.type === 'turn_start_phase') this.bufferNewTurn = true;
      this.buffer.push(message);
      return;
    }
    const key = idKey(message);
    if (key !== null) {
      // Повтор результата может прийти уже после разбора буфера сверки.
      if (this.seenIds.has(key) || (message.type === 'tool_result' && this.snapshotIds.has(key))) {
        // Повтор с новыми данными (путь того же вызова) — новое состояние вида: его
        // публикует штатный publishState. Без смены шага кадра нет.
        if (this.mergeToolUseRepeat(message)) this.publishState();
        return;
      }
      this.seenIds.add(key);
    }
    this.dispatch(message);
    // Точка входа live-событий: строки разобранного кадра выносятся здесь.
    this.flushOut();
  }

  /**
   * Транспорт сообщает о разрыве. Ход на сервере продолжается — клиент только честно
   * сообщает об этом и запоминает, что поток мог оборваться посередине.
   */
  private handleReconnecting(): void {
    if (this.closed || this.sessionId === null) return;
    // Связь — свойство транспорта: строка контекста отмечает разрыв независимо от чата.
    this.pushContext({ connection: 'reconnecting' });
    this.statusLine('Связь с сервером потеряна; восстанавливаю…', 'muted', true);
    if (this.deltaSinceTurnEnd) {
      this.verifyAfterTurn = true;
      // Одна и та же потеря связи даёт несколько попыток reconnect: строка о пропуске —
      // один раз на поколение, иначе лента заполняется повтором одного и того же.
      if (this.warnedMissFor !== this.connectionEpoch) {
        this.warnedMissFor = this.connectionEpoch;
        this.printLine('Часть потока могла быть пропущена; лента будет сверена с историей.', 'muted');
      }
    }
    this.flushOut();
  }

  /** Связь вернулась: новое поколение и одна сверка ленты на это поколение. */
  private handleReconnected(): void {
    const sessionId = this.sessionId;
    if (this.closed || sessionId === null) return;
    this.connectionEpoch += 1;
    this.pushContext({ connection: 'online' });
    this.statusLine('Связь восстановлена; сверяю ленту с историей…', 'muted', true);
    this.flushOut();
    this.startResync(sessionId).catch((err: unknown) => { this.reportResyncFailure(err); });
  }

  /** Соединение закрыто окончательно (stop или исчерпан reconnect): REPL продолжает жить. */
  private handleClose(): void {
    if (this.closed || this.sessionId === null) return;
    // Соединение закрыто окончательно: строка говорит это честно, пока REPL жив.
    this.pushContext({ connection: 'offline', kind: 'idle', stateText: 'соединение закрыто' });
    this.errorLine('Соединение с сервером закрыто. Ход на сервере не остановлен.');
    this.printLine('Локальные /help, /history и /quit работают; любая серверная команда сообщит об обрыве.', 'muted');
    this.flushOut();
  }

  /**
   * Сверка ленты: single-flight на пару sessionId + epoch. Повторный запуск в том же
   * поколении (например, когда result приходит вслед за reconnect) получает тот же промис,
   * поэтому второго чтения истории нет.
   */
  private startResync(sessionId: string): Promise<void> {
    const epoch = this.connectionEpoch;
    const key = `${sessionId}:${epoch}`;
    if (this.resync !== null && this.resync.key === key) return this.resync.promise;
    const promise = this.resyncNow(sessionId, epoch);
    const record = { key, promise };
    this.resync = record;
    const clear = (): void => {
      if (this.resync === record) this.resync = null;
    };
    void promise.then(clear, clear);
    return promise;
  }

  /**
   * Последовательность восстановления: JoinSession (сервер сам повторяет статус,
   * ожидающий интерактив и очередь сообщений) → полный GET history → замена снимка →
   * разбор live-буфера с дедупликацией. Результат поколения, которое уже перебито
   * следующим reconnect или сменой чата, отбрасывается: к своему epoch применяется
   * только свой снимок.
   */
  private async resyncNow(sessionId: string, epoch: number): Promise<void> {
    const session = this.sessionDto;
    if (session === null || session.id !== sessionId) return;
    this.buffering = true;
    this.buffer = [];
    this.bufferNewTurn = false;
    // С этой сверки снимок очереди ещё не приходил: всё, что есть сейчас, — прежний.
    this.pendingFresh = false;
    try {
      await this.hub.joinSession(sessionId);
      if (!this.isLiveResync(sessionId, epoch)) return;
      const history = await this.readHistory(session);
      if (!this.isLiveResync(sessionId, epoch)) return;
      this.applySnapshot(history);
      this.flushBuffered();
      // Снимок очереди подтверждён этим же поколением (сервер прислал его в JoinSession
      // или позже) — оставляем его. Не подтверждён — старый снимок не показываем: он мог
      // описывать очередь, которой уже нет (434b495c).
      if (this.pendingSnapshotEpoch !== epoch) {
        this.pendingItems = [];
        for (const line of formatQueueLines(this.pendingItems, false)) {
          this.printLine(line, 'muted');
        }
      }
      this.events.historyReplaced?.(sessionId, history);
      this.printLine(`Лента сверена с историей: ${history.length} записей.`, 'muted');
      this.flushOut();
    } catch (err) {
      if (this.isLiveResync(sessionId, epoch)) {
        // Снимок не заменился, но кадры, пришедшие во время неудачной сверки, — живые:
        // их разбор против прежних ключей дедупликации честен. Молча их выбросить —
        // значит потерять то, что клиент уже получил.
        this.flushBuffered();
        // Очередь сообщений приходит с JoinSession этой сверки; раз она не состоялась,
        // прежний снимок — не последние сведения о ней, а «призрак».
        if (!this.pendingFresh && this.pendingItems.length > 0) {
          this.pendingItems = [];
          this.printLine('Очередь сообщений: состояние неизвестно (сверка не удалась).', 'muted');
        }
      }
      this.flushOut();
      throw err;
    }
  }

  /**
   * Снимок истории становится ключами дедупликации. seenIds очищается: replay разрешения
   * после reconnect должен дойти до очереди (уже решённые отсекаются её собственным
   * множеством отвеченных). seenUsers и очередь сообщений здесь не трогаются: их снимок
   * приходит отдельно (user_message с отметкой доставки, pending_messages целиком), и
   * несогласованный снимок снимает сама сверка — applySnapshot к нему не обращается.
   */
  private applySnapshot(history: StoredMessage[]): void {
    this.applySnapshotKeys(history);
    this.seenIds.clear();
  }

  /** Снимок становится своими ключами: id, идентичностями доставки и хвостами текста. */
  private applySnapshotKeys(history: StoredMessage[]): void {
    const keys = historyDedupKeys(history);
    this.seen = keys.users;
    this.snapshotIds = keys.ids;
    this.textTails = keys.tails;
  }

  /**
   * true — буферный кадр уже представлен снимком: по id, а текстовый кадр без id —
   * как продолжение текста снимка (разная гранулярность: блок истории против дельт ленты).
   * Id-ключ записывается в seenIds: тот же кадр не должен пройти дважды в одном поколении.
   */
  private isBufferedDuplicate(message: LiveMessage): boolean {
    const id = idKey(message);
    if (id !== null) {
      if (this.seenIds.has(id) || this.snapshotIds.has(id)) return true;
      this.seenIds.add(id);
      return false;
    }
    switch (message.type) {
      case 'text_delta': return this.consumeTextTail('text', message.text);
      case 'thinking_delta': return this.consumeTextTail('thinking', message.text);
      case 'guest_text': return this.consumeTextTail('guest', message.text);
      default: return false;
    }
  }

  /**
   * true — текстовый кадр является продолжением снимка, а не новым текстом. История
   * хранит текст хода блоками, живая лента даёт тот же текст дельтами: точковое
   * сравнение целых строк печатало бы снятый ход второй раз. Кадр — продолжение, пока
   * он входит в остаток хвоста с его начала; хвост сдвигается на кадр. Первый не
   * подошедший кадр закрывает цепочку вида: дальше текст считается новым и со снимком
   * не сверяется — настоящий новый ответ не должен быть проглочен совпадением.
   */
  private consumeTextTail(kind: string, text: string): boolean {
    if (this.bufferNewTurn) {
      this.textTails.delete(kind);
      return false;
    }
    const rest = this.textTails.get(kind);
    if (rest === undefined) return false;
    if (!rest.startsWith(text)) {
      this.textTails.delete(kind);
      return false;
    }
    if (rest.length === text.length) this.textTails.delete(kind);
    else this.textTails.set(kind, rest.slice(text.length));
    return true;
  }

  private isLiveResync(sessionId: string, epoch: number): boolean {
    return !this.closed && this.sessionId === sessionId && this.connectionEpoch === epoch;
  }

  /** Ближайшие result/exited после предупреждения о пропуске: сверка ещё раз. */
  private scheduleVerify(): void {
    const sessionId = this.sessionId;
    if (!this.verifyAfterTurn || sessionId === null) return;
    this.verifyAfterTurn = false;
    this.printLine('Сверяю ленту с историей после восстановления связи…', 'muted');
    this.startResync(sessionId).catch((err: unknown) => { this.reportResyncFailure(err); });
  }

  /**
   * Конец хода: снимок ленты перечитывается с сервера. /history показывает локальный
   * снимок (terminal/commands.ts), и без этой перечитки он остаётся тем, что было на
   * момент открытия чата: реплики и ответы текущей сессии в нём отсутствуют (a2fafa19).
   * Здесь не нужно то, что нужно после обрыва: соединения не менялось — очередь сообщений
   * и ожидающий интерактив сервер уже знает своё состояние, и JoinSession ради него не
   * зовётся. Окно чтения — буфер, как при сверке после обрыва: кадры, пришедшие во время
   * чтения, не теряются и не печатаются вторым разом. Одна перечитка на ход: догнавший
   * этот же ход result или exited второго чтения не дают, следующий ход — получает свою.
   */
  private refreshHistoryAfterTurn(): void {
    const sessionId = this.sessionId;
    const session = this.sessionDto;
    if (this.closed || sessionId === null || session === null) return;
    const epoch = this.connectionEpoch;
    const key = `${sessionId}:${epoch}`;
    // Та же сверка этого поколения уже идёт (или идёт перечитка) — второе чтение не нужно.
    if (this.resync !== null && this.resync.key === key) return;
    if (this.historyRefresh !== null && this.historyRefresh.key === key) return;
    // Содержимое этого хода уже перечитано: догнавший result или exited второй цели не даёт.
    if (this.historyRefreshedForTurn) return;
    this.historyRefreshedForTurn = true;
    const promise = this.readHistoryNow(session, sessionId, epoch);
    const record = { key, promise };
    this.historyRefresh = record;
    const clear = (): void => {
      if (this.historyRefresh === record) this.historyRefresh = null;
    };
    void promise.then(clear, clear);
  }

  /** Перечитать историю и заменить снимок; результат чужого поколения отбрасывается. */
  private async readHistoryNow(session: SessionDto, sessionId: string, epoch: number): Promise<void> {
    this.buffering = true;
    this.buffer = [];
    // Буфер очищен: прежний признак «в буфере начался новый ход» к нему уже не относится.
    this.bufferNewTurn = false;
    try {
      const history = await this.readHistory(session);
      if (!this.isLiveResync(sessionId, epoch)) return;
      this.applySnapshot(history);
      this.flushBuffered();
      this.events.historyReplaced?.(sessionId, history);
    } catch {
      // Снимок не заменился: вид остаётся прежним, а кадры, дошедшие во время чтения,
      // разбираются против прежних ключей — они живые.
      this.flushBuffered();
    }
    this.flushOut();
  }

  /**
   * true — реплику нужно напечатать. Дедуп идёт только по идентичности доставки
   * (отметке времени): с 4ffef4a1f её несёт и обычная реплика человека — тем же
   * числом, что её запись истории, поэтому живой кадр опознаётся снимком. Без метки
   * (сервер до этой правки) совпадение текста повтором не считается. Сверка со снимком
   * истории — та же идентичность: replay уже сохранённого сообщения после reconnect
   * не печатается второй раз. Служебность здесь не участвует: метка — не признак
   * доклада (он — auto/senderChatName, см. isServiceMessage).
   */
  private markUserMessage(message: UserMessageLiveMessage): boolean {
    const key = userMessageKey(message);
    if (key === null) return true;
    if (this.seen.has(key) || this.seenUsers.has(key)) return false;
    this.seenUsers.add(key);
    return true;
  }

  /** Доставленное из очереди сообщение снимает свой элемент; true — элемент был в снимке. */
  private dropPending(text: string): boolean {
    const index = this.pendingItems.findIndex((item) => item.text === text);
    if (index < 0) return false;
    this.pendingItems.splice(index, 1);
    return true;
  }

  /**
   * Снимок очереди печатается содержимым, а не только размером: «в очереди 2» без того,
   * что в ней, — состояние, которое человек не может ни проверить, ни снять.
   * Формат — общий с /queue (formatQueueLines): автомат изменений и команда говорят
   * одно и то же о том же снимке.
   */
  private renderPendingQueue(): void {
    for (const line of formatQueueLines(this.pendingItems, this.isBusy())) {
      this.printLine(line, 'muted');
    }
  }

  private reportResyncFailure(error: unknown): void {
    if (this.closed) return;
    this.errorLine(`Сверка ленты не удалась: ${hubFailureText(error)}`);
    this.printLine('Лента может быть неполной; /history покажет сохранённое.', 'muted');
    this.flushOut();
  }

  /**
   * Список чатов после удаления: те же ручки, что у /chats (projectSessions / chats).
   * Формат строки свой — терминальные метки времени и метки чата здесь не нужны.
   */
  private async showChatList(projectId: string | null): Promise<void> {
    try {
      const chats = projectId === null
        ? await this.api.chats(this.token)
        : await this.api.projectSessions(this.token, projectId);
      // Пока шло чтение, выбор мог смениться (/open, /new) — список прежнего контекста не нужен.
      if (this.sessionId !== null) return;
      if (chats.length === 0) {
        this.printLine('Чатов больше нет. Новый: /new [название].', 'muted');
        this.flushOut();
        return;
      }
      for (const [index, chat] of chats.entries()) {
        this.printLine(`  ${index + 1}  ${chat.name ?? chat.id} · ${chat.status ?? '—'}`);
      }
      this.printLine('Открыть: /open 1 · создать: /new', 'muted');
      this.flushOut();
    } catch (err) {
      this.reportFailure(err);
      this.printLine('Список чатов не получился; он доступен через /chats.', 'muted');
      this.flushOut();
    }
  }

  /**
   * Текущий шаг хода (снимок: Activity). Его ставят только tool_*- и thinking-кадры;
   * что именно несёт кадр — решает место вызова (имени и метки у него может не быть),
   * здесь ничего не додумывается. Строки состояния печатает тот же код, что прежде:
   * вид — данные рядом с лентой, а не вместо неё.
   */
  private setActivity(next: Activity): void {
    const clean: Activity = { phase: next.phase };
    if (next.toolName !== undefined) clean.toolName = next.toolName;
    if (next.toolPath !== undefined) clean.toolPath = next.toolPath;
    if (next.label !== undefined) clean.label = next.label;
    if (next.completedWith !== undefined) clean.completedWith = next.completedWith;
    this.activity = clean;
  }

  /**
   * Путь из явного поля поддержанного инструмента (CLI-W4-ACTIVITY): у Read — строковый
   * `input.file_path`. Ничего не додумывается: другой инструмент, нестроковое или
   * отсутствующее поле — пути нет; сам файл не читается и его локация не угадывается.
   */
  private toolPathOf(name: string, input: unknown): string | undefined {
    if (name !== 'Read' || typeof input !== 'object' || input === null) return undefined;
    const raw = (input as Record<string, unknown>).file_path;
    return typeof raw === 'string' && raw.length > 0 ? raw : undefined;
  }

  /**
   * Повтор вызова того же id (доработка 00201d74): сервер шлёт сначала tool_use с пустым
   * input (ранняя карточка content_block_start), затем повторяет тот же id с заполненным
   * input — именно этот кадр несёт file_path. Ключ дедупа не снимается: повтор не входит в
   * ленту и не печатает status-строку — имя и путь живого шага того же id обновляются на
   * месте, фаза сохраняется (одна строка инструмента на вызов). Чужой id, шаг вне живой
   * фазы — без изменений; повтор без пути не стирает уже названный (путь не регрессит
   * после сверки).
   *
   * Возвращает true, только когда шаг действительно изменился: на этом признаке точки
   * входа (handleLive, flushBuffered) публикуют новый кадр вида (publishState) — иначе
   * повтор остаётся немым и кадров «на всякий случай» не появляется.
   */
  private mergeToolUseRepeat(message: LiveMessage): boolean {
    if (message.type !== 'tool_use') return false;
    const current = this.activity;
    if (current === null || message.id !== this.activityToolUseId) return false;
    const phase = current.phase;
    if (phase !== 'tool' && phase !== 'running' && phase !== 'progress') return false;
    const next: Activity = {
      phase,
      toolName: message.name,
      toolPath: this.toolPathOf(message.name, message.input) ?? current.toolPath,
      label: current.label,
    };
    // Сравнение по всем полям шага: повтор с теми же данными — не изменение вида.
    if (
      current.phase === next.phase
      && current.toolName === next.toolName
      && current.toolPath === next.toolPath
      && current.label === next.label
    ) {
      return false;
    }
    this.setActivity(next);
    return true;
  }

  /**
   * Исход хода — шву headless-раннера (CLI-HL-2). Ровно один вызов на терминальный
   * кадр: обе точки вызова стоят за guard'ом finalizedSeq (там же, где печать итога),
   * поэтому 'result' закрыл ход — 'exited' того же seq уже не придёт. Отказ колбэка —
   * не отказ хода: потребитель исхода не владеет контроллером (тот же порядок, что у subscribe).
   */
  private fireTurnEnd(info: TurnEndInfo): void {
    if (this.onTurnEndCb === null) return;
    try {
      this.onTurnEndCb(info);
    } catch {
      // Колбэк отвечает за себя; контроллер продолжает.
    }
  }

  /** Нужен человек вместо карточки — шву headless-раннера (CLI-HL-2). Тот же лов отказ. */
  private fireInteractionRequired(kind: InteractionKind, detail: unknown): void {
    if (this.onInteractionRequiredCb === null) return;
    try {
      this.onInteractionRequiredCb(kind, detail);
    } catch {
      // Колбэк отвечает за себя; контроллер продолжает.
    }
  }

  private dispatch(message: LiveMessage): void {
    switch (message.type) {
      case 'status_changed': this.applyStatus(message.status, message.lastMessage); break;
      case 'turn_start_phase':
        this.statusLine(message.phase === 'queued' ? 'Ход в очереди на запуск…' : 'Запускаю ход…');
        break;
      case 'session_started':
        // Модель текущего чата: с этого кадра она известна и входит в строку контекста.
        this.model = message.model;
        // Режим идущего хода — факт сервера: он же подтверждение смены /mode и ответ на
        // случай, когда чат ведёт не тот режим, что был в его DTO (сменил другой клиент).
        this.mode = isSessionMode(message.mode) ? message.mode : null;
        this.pushContext({ kind: contextKindForState(this.state), stateText: contextStateText(this.state) });
        this.statusLine(`Ход · ${message.model} · ${message.mode}`, 'muted');
        break;
      case 'text_delta':
        this.deltaSinceTurnEnd = true;
        this.streamLine(message.text);
        break;
      case 'thinking_delta':
        // Сырое reasoning не печатаем: только свёрнутый статус.
        this.setActivity({ phase: 'thinking' });
        this.statusLine('Размышление…');
        break;
      case 'tool_use': {
        // Путь — только явный и только у поддержанного инструмента (toolPathOf): новый
        // вызов начинается без чужого пути, его id — граница наследования для будущих кадров.
        this.activityToolUseId = message.id;
        this.setActivity({ phase: 'tool', toolName: message.name, toolPath: this.toolPathOf(message.name, message.input) });
        this.statusLine(`Инструмент: ${message.name}…`);
        break;
      }
      case 'tool_started':
        // Кадр несёт только toolUseId: имя текущего шага остаётся — фаза без имени не
        // ответила бы, какой именно инструмент выполняется. Путь — только у того же
        // вызова: чужой toolUseId не получает чужой путь (CLI-W4-ACTIVITY).
        this.setActivity({
          phase: 'running',
          toolName: this.activity?.toolName,
          toolPath: message.toolUseId === this.activityToolUseId ? this.activity?.toolPath : undefined,
        });
        this.statusLine('Инструмент выполняется…');
        break;
      case 'tool_progress': {
        // Кадр может не нести ни имени, ни метки (lastTool/label опциональны): тот же
        // инструмент продолжает идти — берётся то, что сказал последний названный кадр.
        // И путь — только того же вызова: при параллельных вызовах чужой был бы неправдой.
        this.setActivity({
          phase: 'progress',
          toolName: message.lastTool ?? this.activity?.toolName,
          label: message.label ?? this.activity?.label,
          toolPath: message.toolUseId === this.activityToolUseId ? this.activity?.toolPath : undefined,
        });
        this.statusLine(`Инструмент${message.lastTool ? `: ${message.lastTool}` : ''}${message.label ? ` · ${message.label}` : ''}`);
        break;
      }
      case 'tool_result':
        // Шаг инструмента закрыт (с ошибкой или без): он остаётся текущим до следующего
        // кадра — сам ход продолжается, и «шага нет» здесь было бы раньше времени.
        // Кадр называет только toolUseId. При параллельных вызовах имя текущего шага
        // может относиться к другому инструменту, поэтому не переносим его.
        this.setActivity({ phase: 'completed', completedWith: message.isError ? 'error' : 'ok' });
        this.statusLine(
          message.isError ? `Инструмент завершился ошибкой: ${message.content}` : 'Инструмент завершён.',
          message.isError ? 'error' : 'muted',
        );
        break;
      case 'permission_request':
        if (this.onInteractionRequiredCb !== null) {
          // Интерактивной карточки нет (CLI-HL-2): очередь не заводится — ни печати диалога,
          // ни RespondPermission; нужда решения идёт шву, человек решает вне ленты.
          this.fireInteractionRequired('permission', {
            sessionId: message.sessionId,
            requestId: message.requestId,
            toolName: message.toolName,
            toolInput: message.toolInput,
          });
          break;
        }
        // Диалог разрешения печатает сама очередь: строки этого метода должны
        // предшествовать ей — тот же порядок, что был при прямом выводе.
        this.flushOut();
        this.permissions.offer({
          sessionId: message.sessionId,
          requestId: message.requestId,
          toolName: message.toolName,
          toolInput: message.toolInput,
        });
        this.pushContext({ kind: 'permission', stateText: 'ждёт решения' });
        // Ожидающий запрос — часть вида (permissionCount): кадр без строк.
        this.publishState();
        break;
      case 'interaction_resolved':
        // Свой ответ: тот же кадр приходит и отправителю. Очередь снимет запрос своим
        // ответом — называть его «ответом другого клиента» нельзя (b76df024).
        if (message.kind === 'permission' && this.ownAnswers.has(message.id)) break;
        // Снятие запроса очередь печатает сама: сначала — строки этого метода.
        this.flushOut();
        this.permissions.resolve(message.kind, message.id);
        // Разрешение снято чужим ответом: состояние возвращается текущему ходу.
        if (this.permissions.size === 0) {
          this.pushContext({ kind: contextKindForState(this.state), stateText: contextStateText(this.state) });
        }
        this.publishState();
        break;
      case 'user_message':
        // Повтор доставки (доклад, replay после reconnect) отсекается по идентичности;
        // реплика без неё печатается всегда. Служебное сообщение различается по
        // auto/senderChatName, а не по наличию метки времени (см. isServiceMessage).
        if (this.markUserMessage(message)) {
          const wasQueued = this.dropPending(message.text);
          this.printLine(`${userMessageLabel(message)}${message.text}`, userMessageStyle(message));
          // Сообщение снялось из снимка очереди: остаток очереди — то, что ещё ждёт.
          if (wasQueued) this.renderPendingQueue();
        }
        break;
      case 'guest_text':
        this.printLine(`Гость: ${message.text}`);
        break;
      case 'pending_messages':
        // Сервер присылает полный снимок очереди: он заменяет локальный целиком
        // и подтверждает его для текущей сверки.
        this.pendingItems = [...message.items];
        this.pendingSnapshotEpoch = this.connectionEpoch;
        this.pendingFresh = true;
        this.renderPendingQueue();
        break;
      case 'composer_restore': {
        // «Стоп» вернул прерванное пользовательское сообщение (фича «честная очередь»):
        // сервер изъял его из очереди и отдал обратно клиенту — без этой ветки текст
        // терялся для человека (дефект 0c656e7a). Путь один — предзаполнение строки ввода:
        // текст ставится в ПУСТОЙ буфер, человек правит и жмёт Enter. text=null — нечего
        // возвращать (прерван авто/агентский ход, своих в очереди не было): ни подстановки,
        // ни строки; и прежде сохранённый текст при этом снимается — он больше не ждёт.
        // Набранный черновик важнее серверного restore: prefill вернёт false (тот же
        // приоритет, что на вебе — Composer.tsx), но текст не теряется: он сохраняется
        // для /restore (CLI-UI-3c) и становится доступным в реестре, когда строка освободится.
        if (message.text === null) {
          this.restoreText = null;
          break;
        }
        if (this.renderer.inputZone?.prefill?.(message.text) === true) {
          this.restoreText = null;
          this.printLine('Сообщение вернулось в строку ввода: отредактируй и отправь.', 'muted');
        } else {
          this.restoreText = message.text;
          this.printLine('Набранный черновик сохранён; возвращённое сообщение сохранено: /restore.', 'muted');
        }
        break;
      }
      case 'result': {
        // result — терминальный кадр и доказательство штатного конца: он побеждает
        // отложенный exited и поздний ответ Interrupt, второй строки уже не будет.
        const seq = this.turns.currentSeq(message.sessionId);
        // Ход этого seq уже закрыт другим терминальным кадром (повторный result или
        // поздний result после exited): тот же guard, что у 'exited' ниже. Исход
        // принятого хода не меняется второй раз — ни строки «Итог:», ни fireTurnEnd.
        if (this.finalizedSeq === seq) break;
        // «Итог:» — исход хода, который клиент действительно наблюдал: занятый реестр или
        // принятая отправка. result-кадр с subtype 'error' без наблюдаемого хода — серверное
        // закрытие отказанной реплики (его error+result+exited идут раньше ответа хаба
        // 'refused'): карточка отказа уже в ленте, исход несуществовавшего хода не заявляется.
        const observedTurn = this.turns.isBusy(message.sessionId) || this.acceptedSend;
        this.endStreamLine();
        this.deltaSinceTurnEnd = false;
        this.pendingExit = null;
        this.finishTurn();
        this.finalizedSeq = seq;
        if (message.subtype !== 'error' || observedTurn) {
          this.statusLine(
            `Итог: ${message.subtype} · ${(message.durationMs / 1000).toFixed(1)} с`,
            message.subtype === 'success' ? 'success' : 'muted',
            true,
          );
          // Тот же круг, что у печати итога: закрытие отказанной реплики (несуществовавший
          // ход) исходом не заявляется — раннер знает его по исходу send 'refused'.
          this.fireTurnEnd({ kind: 'result', subtype: message.subtype, durationMs: message.durationMs, seq });
        }
        this.scheduleVerify();
        // Ход закончен: его содержимое уже в истории сервера. Снимок перечитывается,
        // чтобы /history показывал текущую сессию, а не момент открытия чата.
        this.refreshHistoryAfterTurn();
        break;
      }
      case 'error':
        this.endStreamLine();
        // Ошибка оборвала попытку: её последний шаг — не текущий (тот же смысл, что у
        // deltaSinceTurnEnd ниже: обрыв после этого не должен выдаваться за пропуск).
        this.activity = null;
        this.activityToolUseId = null;
        this.errorLine(message.text);
        this.pushContext({ kind: 'error', stateText: 'ошибка хода' });
        // Поток оборван ошибкой — это конец попытки, а не висящий посередине поток.
        // Следующий обрыв не должен за это выдавать ложный пропуск.
        this.deltaSinceTurnEnd = false;
        if (message.action !== null && WEB_ACTIONS.has(message.action)) {
          this.printLine('Действие по этой ошибке доступно в веб-морде.', 'muted');
        }
        if (this.verbose && message.details !== null) this.printLine(`Детали: ${message.details}`, 'muted');
        break;
      case 'exited': {
        // exited — второй терминальный кадр хода. Если ответ на отправленный Interrupt
        // этого seq ещё не пришёл, исход откладывается до его settle: иначе клиент
        // закрывал бы ход ошибкой, хотя сервер уже подтверждает прерывание. Сам
        // handleLive не блокируется — result того же хода по-прежнему побеждает.
        const seq = this.turns.currentSeq(message.sessionId);
        this.endStreamLine();
        this.deltaSinceTurnEnd = false;
        this.permissions.clear();
        this.finishTurn();
        if (this.finalizedSeq !== seq) {
          const pending = this.turns.pendingInterrupt(message.sessionId, seq);
          if (pending !== null) {
            if (this.pendingExit !== seq) {
              this.pendingExit = seq;
              void pending.then((outcome) => {
                // Смена чата, chat_deleted и close снимают pendingExit: снятый ход
                // исхода не получает (CLI-HL-2) — тот же guard, что у печати итога.
                if (this.pendingExit !== seq || this.finalizedSeq === seq) return;
                this.pendingExit = null;
                this.finalizedSeq = seq;
                this.renderInterruptOutcome(outcome);
                this.fireTurnEnd({ kind: 'exited', outcome, seq });
              });
            }
          } else {
            this.finalizedSeq = seq;
            const outcome = this.turns.interruptOutcome(message.sessionId, seq);
            this.renderInterruptOutcome(outcome);
            this.fireTurnEnd({ kind: 'exited', outcome, seq });
          }
        }
        this.scheduleVerify();
        this.refreshHistoryAfterTurn();
        break;
      }
      case 'chat_deleted': {
        const projectId = this.sessionDto?.projectId ?? null;
        this.permissions.clear();
        this.turns.forget(message.sessionId);
        this.sessionId = null;
        this.sessionDto = null;
        this.pendingItems = [];
        this.pendingSnapshotEpoch = 0;
        this.restoreText = null;
        this.seenUsers.clear();
        this.textTails.clear();
        this.acceptedSend = false;
        this.finalizedSeq = null;
        this.pendingExit = null;
        this.state = 'idle';
        this.model = null;
        // Чата больше нет — нет и его настроек с текущим шагом: вид не должен нести
        // модель/режим/собеседника мёртвой сессии в строку следующего контекста.
        this.mode = null;
        this.personaId = null;
        this.activity = null;
        this.activityToolUseId = null;
        // Лента была у удалённого чата: с ним она уходит — снимок не должен нести
        // строки мёртвой сессии; ниже начинаются только строки нового состояния.
        this.feedLines = [];
        this.pendingOut = [];
        this.events.chatClosed?.(message.sessionId);
        // Чата больше нет: строка говорит то, что осталось — контекст без чата.
        this.pushContext({ kind: 'idle', stateText: 'чат удалён' });
        this.printLine('Чат удалён.', 'muted');
        // «Возвращает к списку» буквально: тот же список, что даёт /chats, а не подсказка о нём.
        void this.showChatList(projectId);
        break;
      }
      case 'chat_renamed':
        if (this.sessionDto !== null && this.sessionDto.id === message.sessionId) {
          this.sessionDto = { ...this.sessionDto, name: message.name };
        }
        this.events.chatRenamed?.(message.sessionId, message.name);
        this.printLine(`Чат переименован: ${message.name}`, 'muted');
        break;
      case 'ask_question':
      case 'plan_review':
      case 'team_plan':
      case 'team_escalation':
      case 'provider_limit':
        if (this.onInteractionRequiredCb !== null) {
          // Нужен человек, а карточки, которая бы его позвала, здесь нет (CLI-HL-2):
          // нужда решения идёт шву вместо строки «в веб-морде».
          this.fireInteractionRequired(interactionKindFor(message.type), message);
          break;
        }
        // В MVP ответить нельзя: честная деградация вместо молчаливого зависания.
        this.printLine(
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
      // Новый ход: его содержимое ещё не перечитано.
      this.historyRefreshedForTurn = false;
      this.state = status as TurnState;
      this.pushContext({ kind: contextKindForState(this.state), stateText: contextStateText(this.state) });
      this.statusLine(
        status === 'waiting'
          ? 'Жду решения сервера… · Ctrl+C — прервать ход'
          : 'Ход идёт… · Ctrl+C — прервать',
      );
      return;
    }
    if (sessionId !== null) this.turns.leave(sessionId);
    switch (status) {
      case 'active':
        this.state = 'active';
        this.statusLine('Готов к вводу.', 'muted');
        break;
      case 'starting':
        // Дефолт новорождённого чата, а не фаза хода: в покое не утверждаем, что ход
        // идёт, и не занимаем реестр ходов — Ctrl+C в покое очищает ввод (49453b08).
        this.state = 'idle';
        this.statusLine('Готов к вводу.', 'muted');
        break;
      case 'finished':
        // Изменение жизненного цикла, а не доказательство успеха: ✓ даёт только result.
        this.state = 'finished';
        this.statusLine('Ход завершён.', 'muted');
        break;
      case 'error':
        this.state = 'error';
        this.statusLine(`Ошибка хода${lastMessage !== null && lastMessage !== '' ? `: ${lastMessage}` : '.'}`, 'error');
        break;
      case 'orphaned':
        this.state = 'orphaned';
        // Без авто-перезапуска: это состояние сервера, а не повод начать ход.
        // О том, был ли перед этим ход, клиент не знает ничего: Orphaned ставится только
        // при загрузке сервера (SessionStore.cs:237) из живого статуса — и это одинаково
        // и оборванный ход, и чат, который никогда не использовался. Поэтому сказано то,
        // что клиент видел честно: состояние чата, а не его прошлое.
        this.statusLine(
          'Состояние чата — orphaned: хода сейчас нет, и автоматически он не начинается. Статус виден в /chats.',
          'muted',
          true,
        );
        break;
      default:
        // Неизвестный статус: о ходе ничего не утверждаем — и снятая отправка не должна
        // держать занятость, которой больше нет.
        this.acceptedSend = false;
        this.state = 'idle';
        this.statusLine(`Статус: ${status}`, 'muted');
        break;
    }
    // Не-занятый статус: строка контекста следует за ним (busy-ветка сделала это выше).
    this.pushContext({ kind: contextKindForState(this.state), stateText: contextStateText(this.state) });
  }

  private finishTurn(): void {
    const sessionId = this.sessionId;
    if (sessionId !== null) this.turns.leave(sessionId);
    this.acceptedSend = false;
    this.state = 'idle';
    // Ход закончен: «текущего шага» больше нет — держать последний инструмент в виде
    // после result/exited значило бы показывать шаг мёртвого хода.
    this.activity = null;
    this.activityToolUseId = null;
    // Ход закончен: строка выходит из «ход идёт». «Готов» (маркер ✓) заявит только
    // status=active или result — их здесь нет; «ожидание» — то, что действительно известно.
    this.pushContext({ kind: 'idle', stateText: 'ожидание' });
  }

  /**
   * Итоговая строка хода, закрытого exited. Ровно один из четырёх исходов:
   * подтверждённый Interrupt — «прерван»; отказ или отсутствие Interrupt — «итога нет»;
   * неизвестный ответ — предупреждение, а не утверждение о падении или остановке.
   */
  private renderInterruptOutcome(outcome: InterruptOutcome | null): void {
    if (outcome === 'accepted') {
      this.printLine('Ход прерван.', 'muted');
      this.flushOut();
      return;
    }
    if (outcome === 'unknown') {
      this.printLine('Процесс хода завершился; ответ на Interrupt не получен.', 'muted');
      this.flushOut();
      return;
    }
    this.printLine('Процесс хода завершился; итога нет.', 'error');
    this.flushOut();
  }

  private async readHistory(session: SessionDto): Promise<StoredMessage[]> {
    return session.projectId
      ? await this.api.projectSessionHistory(this.token, session.projectId, session.id)
      : await this.api.chatHistory(this.token, session.id);
  }

  private reportFailure(error: unknown): void {
    const code = hubDenialCode(error);
    if (code === 'not_chat_author') {
      this.errorLine('Сервер отказал: это может сделать только автор хода или владелец проекта.');
      this.flushOut();
      return;
    }
    if (code === 'owner_settings') {
      this.errorLine('Сервер отказал: действие доступно только владельцу чата.');
      this.flushOut();
      return;
    }
    this.errorLine(hubFailureText(error));
    this.flushOut();
  }
}
