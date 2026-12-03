// SessionHubClient — закрытый транспорт живого канала AI Home (`/hubs/session`).
//
// Только этот модуль знает `@microsoft/signalr`. Наружу — девять операций и подписки;
// универсального `invoke(method, …)` нет по построению: команды REPL не получают
// произвольный вызов хаба (§7.3 разреза). Текстовый ход всегда уходит с
// `attachedPaths=[]`, `mode=null`, `auto=false`; разрешение — только `allow`/`deny`
// (постоянное разрешение на инструмент в MVP отсутствует).
//
// Порядок операций держат три guard'а: нет объекта, идёт start, идёт stop. Одновременные
// connect делят один startPromise; stop и следующий start сериализуются очередью
// (#serial), поэтому новый start не может начаться раньше завершения stop. Ошибки
// start/stop/invoke возвращаются ожидающему, внутренние цепочки всегда «погашены».
//
// Поднять соединение идемпотентно, и автоподъём — норма этого транспорта: после явного
// stop() следующая команда (#invokeHub → connect) сама поднимает новое соединение.
// Отдельного состояния «закрыто пользователем» здесь нет: различие «выход» / «обрыв»
// ведёт вызывающий (ChatSessionController: выход закрыт для своего чата, обрыв связи —
// для восстановления лентой). Явный stop() снимает обещание прежнего start: connect(),
// запрошенный после него, тем промисом воспользоваться не может — иначе «поднято»
// вернулось бы соединению, которое вот-вот опущено.
//
// Каждое соединение получает номер эпохи. События, пришедшие от отброшенного соединения
// (после stop или пересоздания), до подписчиков не доходят: старый epoch не перетекает
// в новый. Автоматический reconnect — свойство транспорта (`withAutomaticReconnect`);
// восстановление состояния и истории после разрыва сюда не входит: транспорт только
// сообщает событиями onReconnecting/onReconnected, а сверку ленты ведёт
// ChatSessionController (S4).
//
// `withAutomaticReconnect` действует только на обрыв связи (обрванный транспорт). Когда
// сервер закрывает соединение ШТАТНО (graceful shutdown, SIGTERM), библиотека зовёт
// onclose и повтор не начинает: живой клиент (TUI) сидел бы на старых данных, пока
// пользователь сам не даст команду. Поэтому после чужого onclose транспорт сам поднимает
// НОВОЕ соединение с тем же откатом и сообщает об этом теми же onReconnecting/
// onReconnected — rejoin и сверку данных ведут вызывающие (CatalogLive, S4). Свой stop()
// такого повтора не даёт: его onclose отсеян guard'ом эпохи в #ensureConnection.
//
// Логи библиотеки выключены (`LogLevel.None`), а тексты ошибок чистятся от `access_token`
// и JWT-подобных строк: токен не должен попасть ни в журнал, ни в вывод REPL.

import { AbortError, HttpError, HubConnectionBuilder, LogLevel, TimeoutError } from '@microsoft/signalr';
import { parseLiveMessage, type LiveMessage } from '../protocol/serverMessages.ts';

const STATE_CONNECTED = 'Connected';
const STATE_DISCONNECTED = 'Disconnected';

const SERVER_TIMEOUT_MS = 60_000;
const KEEP_ALIVE_MS = 15_000;
const MAX_RETRY_DELAY_MS = 30_000;

/**
 * Одна шкала отката на оба пути подъёма: её использует `withAutomaticReconnect`
 * (повторы библиотеки после обрыва) и наш собственный повтор после штатного закрытия
 * сервером. Первый повтор мгновенный, дальше экспоненциальный откат до 30 с.
 */
function retryDelayMs(previousRetryCount: number): number {
  return previousRetryCount === 0
    ? 0
    : Math.min(1000 * 2 ** (previousRetryCount - 1), MAX_RETRY_DELAY_MS);
}

// Минимальная поверхность HubConnection, которой пользуется клиент. Отдельный тип, а не
// HubConnection: тесты подставляют фейк и проверяют конкурентность без сети.
export type HubConnectionLike = {
  state: string;
  start(): Promise<void>;
  stop(): Promise<void>;
  invoke<T = void>(methodName: string, ...args: unknown[]): Promise<T>;
  on(methodName: string, handler: (...args: unknown[]) => void): void;
  off(methodName: string, handler?: (...args: unknown[]) => void): void;
  onreconnecting(handler: (error?: Error) => void): void;
  onreconnected(handler: (connectionId?: string) => void): void;
  onclose(handler: (error?: Error) => void): void;
};

export type ConnectionFactory = (
  url: string,
  options: { accessTokenFactory: () => string | Promise<string> },
) => HubConnectionLike;

export type SessionHubOptions = {
  /** Базовый адрес сервера, например `http://localhost:5000` (без хвостового слэша). */
  serverUrl: string;
  /** Текущий JWT профиля; вызывается на каждый start/reconnect. */
  getAccessToken: () => string | Promise<string>;
  /** Шов для тестов: по умолчанию настоящее соединение SignalR. */
  createConnection?: ConnectionFactory;
};

/**
 * Исход постановки сообщения в занятый чат — контракт хаба `SendMessage`.
 * Список единственный: тип выводится из него, рантайм-проверка читает его же —
 * новый исход появляется здесь, а не в двух местах.
 * 'refused' — реплика НЕ принята: ни баллона, ни записи в историю; в ленте только
 * карточка отказа от самого сервера (error-кадр с canRetry=false).
 */
export const SEND_OUTCOMES = ['started', 'queued', 'queued-preempted', 'refused'] as const;
export type SendOutcome = (typeof SEND_OUTCOMES)[number];
export type LiveMessageHandler = (message: LiveMessage) => void;
export type Unsubscribe = () => void;

/** Настоящее соединение SignalR с настройками транспорта. Экспортировано для обёртки
 * контрактного smoke (счётчик invoke) — сам транспорт при этом не меняется. */
export const defaultConnectionFactory: ConnectionFactory = (url, options) =>
  new HubConnectionBuilder()
    .withUrl(url, { accessTokenFactory: options.accessTokenFactory })
    // Согласовано с серверными ClientTimeoutInterval=60 / KeepAliveInterval=15: дрожащий
    // канал не рвётся на короткой тишине.
    .withServerTimeout(SERVER_TIMEOUT_MS)
    .withKeepAliveInterval(KEEP_ALIVE_MS)
    .withAutomaticReconnect({
      nextRetryDelayInMilliseconds: (ctx) => retryDelayMs(ctx.previousRetryCount),
    })
    // Своих сообщений библиотека не печатает: её логи содержат адрес соединения, а в нём
    // браузерном режиме бывает access_token. Диагностика — дело CLI, не библиотеки.
    .configureLogging(LogLevel.None)
    .build();

const ACCESS_TOKEN_IN_URL = /access_token=[^&\s"'#]+/gi;
const JWT_SHAPE = /eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}/g;
// Пароль в транспорт не входит (логин — REST), но правило «секретов нет в выводе» одно на
// весь CLI: форма `password: …` / `password=…` чистится здесь же, а не только в redactor
// контрактного smoke. Скрывается только значение — форма текста ошибки остаётся читаемой.
const PASSWORD_VALUE = /(password["']?\s*[:=]\s*["']?)[^,\s"'&}]+/gi;

/** Секреты транспорта наружу: access_token в URL, JWT-подобные строки, значения `password`. */
export function redactSecrets(text: string): string {
  return text
    .replace(ACCESS_TOKEN_IN_URL, 'access_token=***')
    .replace(JWT_SHAPE, '***')
    .replace(PASSWORD_VALUE, '$1***');
}

/**
 * Сервер отверг вызов метода, не трогая транспорт. Для операций членства
 * (`JoinProject`/`LeaveProject`) это значит, что изменение групп не произошло:
 * в обеих ручках работа с группой — первое ожидаемое действие, а отказ области
 * (`DeniedProject`) бросается ДО `AddToGroupAsync`. Единственный отказ, на котором
 * каталог сохраняет прежний факт и не опускает соединение. Любая другая ошибка
 * вызова исхода не доказывает: сервер мог применить действие до сбоя транспорта.
 *
 * В signalr v10 отдельного класса `HubException` нет: отказ метода и сбой транспорта
 * приходят обычным `Error`. Отказ метода опознаём ПРЯМЫМ признаком — маркером
 * `HubException: `, который SignalR ставит в текст ошибки серверного `HubException`
 * (серверная константа `SessionHub.DenialMarker`). Отрицательная эвристика «живое
 * соединение + не транспортный текст» подтверждала отказ там, где его не было:
 * транспортные тексты SignalR перечислить нельзя, и незнакомый сбой принимался за отказ.
 * Известные транспортные тексты и типы остаются исключением; всё прочее — недоказанный
 * исход. Разбор ниже, в `#invokeHub`.
 */
export class HubRejected extends Error {
  override readonly name = 'HubRejected';
}

/** Маркер серверного отказа метода в тексте ошибки SignalR (`SessionHub.DenialMarker`). */
const HUB_DENIAL_MARKER = 'HubException: ';

/** Текст ошибки вызова, которую транспорт породил сам (не отказ метода сервером). */
const TRANSPORT_FAILURE_TEXT = /timeout|timed out|cancel(?:l)?ed|underlying connection|connection (?:was )?closed|failed to (?:invoke|send|negotiate|start|connect)|websocket|network/i;

/** Сервер отверг вызов: SignalR обернул текст его `HubException` маркером отказа. */
function isHubDenial(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return message.includes(HUB_DENIAL_MARKER);
}

/** Сбой транспорта, а не отказ метода: его исход неизвестен. */
function isTransportFailure(error: unknown): boolean {
  if (error instanceof TimeoutError || error instanceof AbortError || error instanceof HttpError) return true;
  const message = error instanceof Error ? error.message : String(error);
  return TRANSPORT_FAILURE_TEXT.test(message);
}

// Ошибка транспорта наружу — с вычищенным текстом и без вложенной причины: сырой объект
// может нести URL с access_token в message/stack.
function safeError(error: unknown): Error {
  const raw = error instanceof Error ? error.message : String(error);
  const message = redactSecrets(raw);
  const safe = new Error(message);
  safe.name = 'HubTransportError';
  return safe;
}

export class SessionHubClient {
  #hubUrl: string;
  #getAccessToken: () => string | Promise<string>;
  #createConnection: ConnectionFactory;

  #connection: HubConnectionLike | null = null;
  #epoch = 0;

  #startPromise: Promise<void> | null = null;
  #stopPromise: Promise<void> | null = null;
  // Очередь операций соединения: stop и следующий start не пересекаются.
  #tail: Promise<void> = Promise.resolve();

  // Автоподъём после закрытия сервером (не нашего stop): одна отложенная попытка,
  // счётчик попыток подряд для общей с библиотекой шкалы отката и признак идущего
  // цикла — «связь вернулась» сообщается ровно один раз на цикл, независимо от того,
  // чей именно start его завершил.
  #reconnectTimer: NodeJS.Timeout | null = null;
  #reconnectAttempt = 0;
  #recovering = false;

  #messageHandlers = new Set<LiveMessageHandler>();
  #reconnectingHandlers = new Set<(error?: Error) => void>();
  #reconnectedHandlers = new Set<(connectionId?: string) => void>();
  #closeHandlers = new Set<(error?: Error) => void>();

  constructor(options: SessionHubOptions) {
    this.#hubUrl = `${options.serverUrl.replace(/\/+$/, '')}/hubs/session`;
    this.#getAccessToken = options.getAccessToken;
    this.#createConnection = options.createConnection ?? defaultConnectionFactory;
  }

  /**
   * Поднять соединение. Повторный вызов, пока идёт start, возвращает тот же промис —
   * второго `HubConnection.start()` не будет.
   */
  connect(): Promise<void> {
    if (this.#startPromise) return this.#startPromise;
    const run = this.#serial(() => this.#startOnce());
    this.#startPromise = run;
    const clear = (): void => {
      if (this.#startPromise === run) this.#startPromise = null;
    };
    void run.then(clear, clear);
    return run;
  }

  /**
   * Опустить соединение. Вызов во время start ждёт его завершения, а не обрывает;
   * следующий connect встанет в очередь после stop.
   */
  stop(): Promise<void> {
    if (this.#stopPromise) return this.#stopPromise;
    // Явный stop — намерение «соединения нет»: отложенная попытка автоподъёма после
    // чужого close снимается, иначе она подняла бы соединение после закрытия.
    this.#cancelReconnect();
    // Запрос stop снимает обещание ещё идущего start: он закончится и будет опущен
    // следом, поэтому не может считаться ответом на connect() после этого stop.
    this.#startPromise = null;
    const run = this.#serial(() => this.#stopOnce());
    this.#stopPromise = run;
    const clear = (): void => {
      if (this.#stopPromise === run) this.#stopPromise = null;
    };
    void run.then(clear, clear);
    return run;
  }

  async joinSession(sessionId: string): Promise<void> {
    await this.#invokeHub('JoinSession', sessionId);
  }

  async leaveSession(sessionId: string): Promise<void> {
    await this.#invokeHub('LeaveSession', sessionId);
  }

  /**
   * Членство в группах рассылки (каталог, CLI-TUI-3 §5): `user_{userId}` — свои чаты вне
   * проекта, `project_{projectId}` — списки выбранного проекта. Транспорт их просто
   * вызывает: периодичность (JoinUser один раз на соединение, JoinProject только для
   * выбранного проекта) и порядок «сначала членство, потом REST-снимок» — дело вызывающего.
   */
  async joinUser(userId: string): Promise<void> {
    await this.#invokeHub('JoinUser', userId);
  }

  async leaveUser(userId: string): Promise<void> {
    await this.#invokeHub('LeaveUser', userId);
  }

  async joinProject(projectId: string): Promise<void> {
    await this.#invokeHub('JoinProject', projectId);
  }

  async leaveProject(projectId: string): Promise<void> {
    await this.#invokeHub('LeaveProject', projectId);
  }

  /** Единственная сигнатура хода: пути вложений, режим и auto клиент не выставляет. */
  async sendMessage(sessionId: string, text: string): Promise<SendOutcome> {
    const outcome = await this.#invokeHub<string>('SendMessage', sessionId, text, [], null, false);
    if (!(SEND_OUTCOMES as readonly string[]).includes(outcome)) {
      throw new Error(`Сервер вернул неизвестный исход отправки: ${String(outcome)}`);
    }
    return outcome as SendOutcome;
  }

  async interrupt(sessionId: string): Promise<void> {
    await this.#invokeHub('Interrupt', sessionId);
  }

  /** Ответ на запрос разрешения: постоянное разрешение на инструмент в MVP отсутствует. */
  async respondPermission(
    sessionId: string,
    requestId: string,
    behavior: 'allow' | 'deny',
  ): Promise<void> {
    await this.#invokeHub('RespondPermission', sessionId, requestId, behavior);
  }

  /**
   * Подписка на разобранные живые события. Один обработчик регистрируется один раз,
   * независимо от числа вызовов on — транспортный слушатель тоже один на соединение.
   */
  onMessage(handler: LiveMessageHandler): Unsubscribe {
    this.#messageHandlers.add(handler);
    return () => {
      this.#messageHandlers.delete(handler);
    };
  }

  /** Сигнал транспорта «связь рвётся» — восстановление состояния не здесь (S4). */
  onReconnecting(handler: (error?: Error) => void): Unsubscribe {
    this.#reconnectingHandlers.add(handler);
    return () => {
      this.#reconnectingHandlers.delete(handler);
    };
  }

  /** Сигнал «связь вернулась»; повторный JoinSession и сверку истории ведёт контроллер. */
  onReconnected(handler: (connectionId?: string) => void): Unsubscribe {
    this.#reconnectedHandlers.add(handler);
    return () => {
      this.#reconnectedHandlers.delete(handler);
    };
  }

  /** Соединение закрыто окончательно (stop или исчерпан reconnect). */
  onClose(handler: (error?: Error) => void): Unsubscribe {
    this.#closeHandlers.add(handler);
    return () => {
      this.#closeHandlers.delete(handler);
    };
  }

  /**
   * Команда хаба: при отсутствии связи она сначала поднимает её (автоподъём — норма,
   * см. начало файла), поэтому «соединения нет» здесь возможно только в одной гонке:
   * чужой stop завершился между разрешением connect() и этим продолжением.
   */
  async #invokeHub<T = void>(method: string, ...args: unknown[]): Promise<T> {
    await this.connect();
    const conn = this.#connection;
    if (!conn) throw new Error('Соединение опустилось сразу после подъёма: команда не отправлена.');
    try {
      return await conn.invoke<T>(method, ...args);
    } catch (err) {
      // Отказ самого метода отделён от сбоя транспорта прямым признаком: маркер
      // `HubException: ` в тексте (его ставит серверный `HubException`). Транспортные
      // тексты — исключение на случай, если маркер встретится в сбое канала. Всё
      // остальное — недоказанный исход: сервер мог применить действие до сбоя. Текст
      // отказа так же чистится от секретов.
      if (conn.state === STATE_CONNECTED && isHubDenial(err) && !isTransportFailure(err)) {
        throw new HubRejected(redactSecrets(err instanceof Error ? err.message : String(err)));
      }
      throw safeError(err);
    }
  }

  async #startOnce(): Promise<void> {
    const conn = this.#ensureConnection();
    if (conn.state === STATE_CONNECTED) {
      this.#noteConnected();
      return;
    }
    // Connecting/Reconnecting — не наш start (свой мы уже сериализовали): честно сообщаем
    // вызывающему, а не запускаем второй. Восстановление после reconnect — S4.
    if (conn.state !== STATE_DISCONNECTED) {
      throw new Error(`Соединение не готово к старту: ${conn.state}`);
    }
    try {
      await conn.start();
    } catch (err) {
      throw safeError(err);
    }
    this.#noteConnected();
  }

  /**
   * Соединение живо. Если перед этим шёл автоподъём после чужого close, его отложенная
   * попытка больше не нужна — а подписчики должны узнать о восстановлении сейчас, а не
   * к следующему отложенному шагу: «связь вернулась» сообщаем один раз на подъём.
   */
  #noteConnected(): void {
    if (!this.#recovering) return;
    this.#cancelReconnect();
    this.#dispatch(this.#reconnectedHandlers, undefined);
  }

  async #stopOnce(): Promise<void> {
    const conn = this.#connection;
    if (!conn) return;
    // Колбэки этого соединения перестают действовать немедленно: события, пришедшие между
    // stop() и его завершением, не должны попасть в следующую эпоху.
    this.#epoch++;
    try {
      if (conn.state !== STATE_DISCONNECTED) await conn.stop();
    } catch (err) {
      throw safeError(err);
    } finally {
      if (this.#connection === conn) this.#connection = null;
    }
  }

  #ensureConnection(): HubConnectionLike {
    if (this.#connection) return this.#connection;
    const epoch = ++this.#epoch;
    const conn = this.#createConnection(this.#hubUrl, {
      accessTokenFactory: () => this.#resolveToken(),
    });
    this.#connection = conn;
    // Один транспортный обработчик на соединение, сколько бы подписчиков ни было.
    conn.on('message', (...args: unknown[]) => {
      if (epoch !== this.#epoch) return; // событие отброшенного соединения
      const first = args.length > 0 ? args[0] : undefined;
      this.#dispatchMessage(first);
    });
    conn.onreconnecting((error?: Error) => {
      if (epoch === this.#epoch) this.#dispatch(this.#reconnectingHandlers, error);
    });
    conn.onreconnected((connectionId?: string) => {
      if (epoch === this.#epoch) this.#dispatch(this.#reconnectedHandlers, connectionId);
    });
    conn.onclose((error?: Error) => {
      // Соединение закрыто окончательно (stop или исчерпан automatic reconnect).
      // Библиотека допускает повторный start() на том же объекте (после закрытия её
      // состояние Disconnected), но это уже другой жизненный цикл: следующий start
      // обязан поднять НОВОЕ соединение, а не оживлять закрытое. Ссылку сбрасываем,
      // эпоху двигаем — события закрытого соединения больше не доставляются.
      if (this.#connection === conn) this.#connection = null;
      if (epoch !== this.#epoch) return; // закрытие нашего stop: автоподъёма за ним нет
      this.#epoch++;
      this.#dispatch(this.#closeHandlers, error);
      // Дошёл только чужой close (graceful shutdown сервера или исчерпан reconnect
      // библиотеки): с ним `withAutomaticReconnect` уже не действует — транспорт сам
      // поднимает новое соединение с откатом.
      this.#scheduleReconnect();
    });
    return conn;
  }

  /**
   * Автоподъём после закрытия, не вызванного нашим stop: одна отложенная попытка на
   * общий с библиотекой откат; таймер не держит процесс. Сама попытка — сигнал
   * подписчикам (те же onReconnecting/onReconnected, что даёт библиотека при обрыве):
   * на новом соединении её onreconnected не сработает, поэтому «связь вернулась»
   * сообщаем сами — rejoin и сверку данных ведёт вызывающий (CatalogLive, S4).
   */
  #scheduleReconnect(): void {
    if (this.#reconnectTimer !== null) return;
    this.#recovering = true;
    const timer = setTimeout(() => {
      this.#reconnectTimer = null;
      this.#reconnectAttempt += 1;
      this.#dispatch(this.#reconnectingHandlers, undefined);
      void this.connect().then(
        () => {
          // Уведомление — в #noteConnected (его же зовёт успешный start любого
          // происхождения): один раз на цикл, без двойного сигнала в гонке.
          this.#noteConnected();
        },
        () => {
          // Сервера ещё нет: следующая попытка с выросшим откатом.
          this.#scheduleReconnect();
        },
      );
    }, retryDelayMs(this.#reconnectAttempt));
    timer.unref();
    this.#reconnectTimer = timer;
  }

  #cancelReconnect(): void {
    if (this.#reconnectTimer !== null) {
      clearTimeout(this.#reconnectTimer);
      this.#reconnectTimer = null;
    }
    this.#reconnectAttempt = 0;
    this.#recovering = false;
  }

  #dispatchMessage(raw: unknown): void {
    this.#dispatch(this.#messageHandlers, parseLiveMessage(raw));
  }

  #dispatch<T>(handlers: Set<(value: T) => void>, value: T): void {
    // Снимок множества: подписчик вправе отписаться прямо из обработчика.
    for (const handler of [...handlers]) {
      try {
        handler(value);
      } catch {
        // Один упавший подписчик не должен ломать доставку остальным.
      }
    }
  }

  async #resolveToken(): Promise<string> {
    return await this.#getAccessToken();
  }

  #serial<T>(work: () => Promise<T>): Promise<T> {
    // work выполняется и после отказа предыдущей операции: одна упавшая команда не
    // блокирует соединение навсегда.
    const run = this.#tail.then(work, work);
    this.#tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }
}
