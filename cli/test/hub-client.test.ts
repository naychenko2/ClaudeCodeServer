// Транспорт хаба без сети: конкурентность connect/stop, отписки, эпохи и закрытая
// поверхность. Настоящий `@microsoft/signalr` здесь заменён фейком через шов
// `createConnection` — проверяется именно поведение SessionHubClient, а не библиотеки.

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  SessionHubClient,
  type ConnectionFactory,
  type HubConnectionLike,
  type SessionHubOptions,
} from '../src/hub/client.ts';
import type { LiveMessage } from '../src/protocol/serverMessages.ts';

type Listener = (...args: unknown[]) => void;

class FakeConnection implements HubConnectionLike {
  state = 'Disconnected';
  startCalls = 0;
  stopCalls = 0;
  invocations: unknown[][] = [];
  events: string[] = [];

  startImpl: () => Promise<void> = async () => {};
  stopImpl: () => Promise<void> = async () => {};
  invokeImpl: (method: string, args: unknown[]) => Promise<unknown> = async () => 'started';

  #messageListeners = new Set<Listener>();
  #reconnecting: Array<(error?: Error) => void> = [];
  #reconnected: Array<(connectionId?: string) => void> = [];
  #close: Array<(error?: Error) => void> = [];

  async start(): Promise<void> {
    this.startCalls++;
    this.events.push('start:begin');
    this.state = 'Connecting';
    try {
      await this.startImpl();
      this.state = 'Connected';
      this.events.push('start:end');
    } catch (err) {
      this.state = 'Disconnected';
      this.events.push('start:fail');
      throw err;
    }
  }

  async stop(): Promise<void> {
    this.stopCalls++;
    this.events.push('stop:begin');
    this.state = 'Disconnecting';
    try {
      await this.stopImpl();
    } finally {
      this.state = 'Disconnected';
      this.events.push('stop:end');
    }
  }

  invoke<T = void>(method: string, ...args: unknown[]): Promise<T> {
    this.invocations.push([method, ...args]);
    return this.invokeImpl(method, args) as Promise<T>;
  }

  on(methodName: string, handler: Listener): void {
    assert.equal(methodName, 'message', 'клиент подписывается только на событие message');
    this.#messageListeners.add(handler);
  }

  off(_methodName: string, handler?: Listener): void {
    if (handler) this.#messageListeners.delete(handler);
    else this.#messageListeners.clear();
  }

  onreconnecting(handler: (error?: Error) => void): void {
    this.#reconnecting.push(handler);
  }

  onreconnected(handler: (connectionId?: string) => void): void {
    this.#reconnected.push(handler);
  }

  onclose(handler: (error?: Error) => void): void {
    this.#close.push(handler);
  }

  emitMessage(payload: unknown): void {
    for (const listener of [...this.#messageListeners]) listener(payload);
  }

  emitReconnected(connectionId?: string): void {
    for (const handler of [...this.#reconnected]) handler(connectionId);
  }

  emitClose(error?: Error): void {
    for (const handler of [...this.#close]) handler(error);
  }
}

type Deferred<T> = { promise: Promise<T>; resolve: (value: T) => void; reject: (reason: unknown) => void };

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const tick = (): Promise<void> => new Promise<void>((resolve) => setImmediate(resolve));

function makeClient(configure?: (conn: FakeConnection, index: number) => void): {
  client: SessionHubClient;
  created: FakeConnection[];
  urls: string[];
} {
  const created: FakeConnection[] = [];
  const urls: string[] = [];
  const factory: ConnectionFactory = (url) => {
    urls.push(url);
    const conn = new FakeConnection();
    configure?.(conn, created.length);
    created.push(conn);
    return conn;
  };
  const options: SessionHubOptions = {
    // Хвостовой слэш проверяется заодно: адрес хаба не должен дать двойной «//».
    serverUrl: 'http://srv.test/',
    getAccessToken: () => 'token-1',
    createConnection: factory,
  };
  return { client: new SessionHubClient(options), created, urls };
}

test('2 одновременных connect дают ровно один HubConnection.start', async () => {
  const gate = deferred<void>();
  const { client, created, urls } = makeClient((conn) => {
    conn.startImpl = () => gate.promise;
  });

  const first = client.connect();
  const second = client.connect();
  assert.equal(first, second, 'одновременные connect делят один startPromise');

  await tick();
  assert.equal(created.length, 1);
  assert.equal(created[0]!.startCalls, 1);
  assert.deepEqual(urls, ['http://srv.test/hubs/session']);

  gate.resolve();
  await Promise.all([first, second]);
  assert.equal(created[0]!.startCalls, 1);

  // Соединение уже поднято: следующий connect не запускает start заново.
  await client.connect();
  assert.equal(created[0]!.startCalls, 1);
});

test('stop во время start ждёт start и не порождает unhandled rejection', async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown): void => {
    unhandled.push(reason);
  };
  process.on('unhandledRejection', onUnhandled);
  try {
    const gate = deferred<void>();
    const { client, created } = makeClient((conn) => {
      conn.startImpl = () => gate.promise;
    });
    const connectP = client.connect();
    const stopP = client.stop();
    gate.reject(new Error('нет связи'));

    await assert.rejects(connectP, /нет связи/);
    await stopP;
    await tick();
    assert.deepEqual(unhandled, []);

    const conn = created[0]!;
    assert.equal(conn.startCalls, 1);
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});

test('stop во время start: stop начинается после завершения start', async () => {
  const gate = deferred<void>();
  const { client, created } = makeClient((conn) => {
    conn.startImpl = () => gate.promise;
  });
  const connectP = client.connect();
  const stopP = client.stop();

  await tick();
  const conn = created[0]!;
  assert.deepEqual(conn.events, ['start:begin'], 'stop не должен начаться раньше конца start');

  gate.resolve();
  await connectP;
  await stopP;
  assert.deepEqual(conn.events, ['start:begin', 'start:end', 'stop:begin', 'stop:end']);
});

test('новый start не начинается раньше завершения stop', async () => {
  const { client, created } = makeClient();
  await client.connect();

  const stopGate = deferred<void>();
  created[0]!.stopImpl = () => stopGate.promise;

  const stopP = client.stop();
  const connectP = client.connect();
  let connectSettled = false;
  void connectP.then(
    () => {
      connectSettled = true;
    },
    () => {
      connectSettled = true;
    },
  );

  await tick();
  assert.equal(connectSettled, false, 'connect обязан ждать завершения stop');
  assert.equal(created.length, 1, 'новое соединение не создаётся, пока stop не завершён');

  stopGate.resolve();
  await stopP;
  await connectP;
  assert.equal(created.length, 2);
  assert.equal(created[1]!.startCalls, 1);
});

test('повторная подписка on не множит доставку, off снимает именно свой handler', async () => {
  const { client, created } = makeClient();
  await client.connect();
  const conn = created[0]!;

  const seenA: string[] = [];
  const seenB: string[] = [];
  const handlerA = (message: LiveMessage): void => {
    if (message.type === 'text_delta') seenA.push(message.text);
  };
  const handlerB = (message: LiveMessage): void => {
    if (message.type === 'text_delta') seenB.push(message.text);
  };

  const offA1 = client.onMessage(handlerA);
  client.onMessage(handlerA);
  const offB = client.onMessage(handlerB);

  conn.emitMessage({ type: 'text_delta', sessionId: 's-1', text: 'раз' });
  assert.equal(seenA.length, 1, 'повторная подписка не должна множить доставку');
  assert.equal(seenB.length, 1);

  offA1();
  conn.emitMessage({ type: 'text_delta', sessionId: 's-1', text: 'два' });
  assert.equal(seenA.length, 1, 'off снял ровно handler A');
  assert.equal(seenB.length, 2, 'handler B остался подписан');

  offB();
  conn.emitMessage({ type: 'text_delta', sessionId: 's-1', text: 'три' });
  assert.equal(seenA.length, 1);
  assert.equal(seenB.length, 2);
});

test('события старой эпохи не доходят до подписчиков нового соединения', async () => {
  const { client, created } = makeClient();
  await client.connect();
  const first = created[0]!;

  const oldSeen: string[] = [];
  client.onMessage((message) => {
    if (message.type === 'text_delta') oldSeen.push(message.text);
  });
  first.emitMessage({ type: 'text_delta', sessionId: 's-1', text: 'до stop' });
  assert.deepEqual(oldSeen, ['до stop']);

  await client.stop();
  await client.connect();
  const second = created[1]!;
  assert.notEqual(first, second);

  const newSeen: string[] = [];
  client.onMessage((message) => {
    if (message.type === 'text_delta') newSeen.push(message.text);
  });

  first.emitMessage({ type: 'text_delta', sessionId: 's-1', text: 'старая эпоха' });
  assert.deepEqual(newSeen, [], 'старое событие не должно попасть новому подписчику');
  assert.deepEqual(oldSeen, ['до stop'], 'и давнему подписчику тоже');

  second.emitMessage({ type: 'text_delta', sessionId: 's-1', text: 'новая эпоха' });
  assert.deepEqual(newSeen, ['новая эпоха']);
  assert.deepEqual(oldSeen, ['до stop', 'новая эпоха']);
});

test('публичная поверхность закрыта: только операции и подписки, generic invoke отсутствует', () => {
  const publicMethods = Object.getOwnPropertyNames(SessionHubClient.prototype)
    .filter((name) => name !== 'constructor')
    .sort();
  // Состав ровно тот, что declares модуль: операции ленты, членство в группах (каталог)
  // и подписки. Любая новая команда добавляется здесь, а не появляется молча.
  assert.deepEqual(
    publicMethods,
    [
      'connect',
      'interrupt',
      'joinSession',
      'joinProject',
      'joinUser',
      'leaveSession',
      'leaveProject',
      'leaveUser',
      'onClose',
      'onMessage',
      'onReconnected',
      'onReconnecting',
      'respondPermission',
      'sendMessage',
      'stop',
    ].sort(),
  );

  const { client } = makeClient();
  const forbidden = [
    'invoke',
    'allowAlways',
    'allow_always',
    'AnswerQuestion',
    'answerQuestion',
    'RespondPlan',
    'respondPlan',
    'SetMode',
    'setMode',
  ];
  for (const name of forbidden) {
    assert.equal((client as unknown as Record<string, unknown>)[name], undefined, `метод ${name}`);
  }
});

test('sendMessage передаёт attachedPaths=[], mode=null, auto=false; разрешение — только allow|deny', async () => {
  const { client, created } = makeClient();
  const outcome = await client.sendMessage('s-1', 'привет');
  assert.equal(outcome, 'started');

  await client.joinSession('s-1');
  await client.interrupt('s-1');
  await client.respondPermission('s-1', 'rq-1', 'allow');
  await client.respondPermission('s-1', 'rq-2', 'deny');
  await client.leaveSession('s-1');

  const conn = created[0]!;
  assert.deepEqual(conn.invocations, [
    ['SendMessage', 's-1', 'привет', [], null, false],
    ['JoinSession', 's-1'],
    ['Interrupt', 's-1'],
    ['RespondPermission', 's-1', 'rq-1', 'allow'],
    ['RespondPermission', 's-1', 'rq-2', 'deny'],
    ['LeaveSession', 's-1'],
  ]);
});

test('клиент знает весь список исходов SendMessage; новое значение сервера остаётся неизвестным', async () => {
  // 'refused' — серверный исход отказа ДО принятия (TurnIntake: RefuseTurnAsync): он не должен
  // читаться сбоем отправки. Значение вне списка — по-прежнему неизвестный исход: предупреждение
  // о нём живёт на стороне контроллера, клиент только поднимает ошибку.
  let outcomeValue = 'refused';
  const { client } = makeClient((conn) => {
    conn.invokeImpl = async () => outcomeValue;
  });
  assert.equal(await client.sendMessage('s-1', 'привет'), 'refused', 'refused не принят известным исходом');

  outcomeValue = 'paused';
  await assert.rejects(client.sendMessage('s-1', 'ещё'), /неизвестный исход отправки: paused/);
});

test('ошибки invoke возвращаются вызывающему и не несут токен', async () => {
  const token = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1LTEifQ.abcdefgh';
  const client = new SessionHubClient({
    serverUrl: 'http://srv.test',
    getAccessToken: () => token,
    createConnection: () => {
      const conn = new FakeConnection();
      conn.invokeImpl = async () => {
        throw new Error(`HubException: not_chat_author: только автор хода (attempt ws://srv.test/hubs/session?access_token=${token})`);
      };
      return conn;
    },
  });

  await assert.rejects(client.joinSession('s-1'), (err: unknown) => {
    assert.ok(err instanceof Error);
    assert.match(err.message, /not_chat_author/);
    assert.equal(err.message.includes(token), false, 'JWT не должен попасть в текст ошибки');
    assert.equal(/access_token=ey/.test(err.message), false, 'access_token вычищен');
    return true;
  });
});

test('команда после явного stop поднимает новое соединение: автоподъём — норма транспорта', async () => {
  const { client, created } = makeClient();
  await client.connect();
  await client.joinSession('s-1');
  await client.stop();
  assert.equal(created[0]!.stopCalls, 1);

  // После stop следующая команда не «теряет связь», а поднимает её заново — это
  // ожидаемое поведение, а не исключение (оно же нужно пути восстановления: resync зовёт
  // joinSession). Отдельного состояния «закрыто пользователем» транспорт не держит.
  await client.joinSession('s-2');
  assert.equal(created.length, 2, 'новое соединение, а не прежнее');
  assert.equal(created[1]!.state, 'Connected');
  assert.deepEqual(created[1]!.invocations, [['JoinSession', 's-2']]);
  assert.equal(created[0]!.invocations.length, 1, 'старому соединению больше ничего не ушло');
});

test('connect, запрошенный пока идёт stop, не получает промис прежнего start', async () => {
  const startGate = deferred<void>();
  const stopGate = deferred<void>();
  const { client, created } = makeClient((conn) => {
    conn.startImpl = () => startGate.promise;
    conn.stopImpl = () => stopGate.promise;
  });

  const first = client.connect();
  const stopP = client.stop();
  const second = client.connect();
  assert.notEqual(second, first, 'прежний start не может быть ответом на connect после stop');

  let settled = false;
  void second.then(
    () => {
      settled = true;
    },
    () => {
      settled = true;
    },
  );

  startGate.resolve();
  await first;
  await tick();
  // Соединение первого start вот-вот опущено этим stop: называть его поднятым нельзя —
  // иначе вызывающий отправит ход в соединение, которого больше нет.
  assert.equal(settled, false, 'connect не разрешается соединением, которое опускают');
  assert.equal(created.length, 1, 'нового соединения ещё нет: сначала завершается stop');

  stopGate.resolve();
  await stopP;
  await second;
  assert.equal(created.length, 2, 'после stop поднимается своё соединение');
  assert.equal(created[1]!.state, 'Connected');
});

test('ошибка транспорта не несёт ни JWT, ни значения password в тексте', async () => {
  const token = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1LTEifQ.abcdefgh';
  const client = new SessionHubClient({
    serverUrl: 'http://srv.test',
    getAccessToken: () => token,
    createConnection: () => {
      const conn = new FakeConnection();
      // Форма, которую может дать сервер: тело запроса в тексте ошибки — JSON и form.
      conn.invokeImpl = async () => {
        throw new Error('HubException: bad_request: {"username":"andrey","password":"sekr3t"} password=sekr3t form=ok');
      };
      return conn;
    },
  });

  await assert.rejects(client.joinSession('s-1'), (err: unknown) => {
    assert.ok(err instanceof Error);
    assert.match(err.message, /bad_request/);
    assert.ok(!err.message.includes('sekr3t'), 'значение password вычищено');
    assert.ok(!err.message.includes(token), 'JWT не попал в текст ошибки');
    assert.match(err.message, /password":"\*\*\*"/, 'форма текста сохранена, скрыто только значение');
    return true;
  });
});

test('подписки на reconnected/close доставляются только из живого соединения', async () => {
  const { client, created } = makeClient();
  await client.connect();
  const first = created[0]!;

  const events: string[] = [];
  client.onReconnecting(() => events.push('reconnecting'));
  client.onReconnected((connectionId) => events.push(`reconnected:${connectionId ?? ''}`));
  client.onClose(() => events.push('close'));

  first.emitReconnected('c-1');
  first.emitClose();
  assert.deepEqual(events, ['reconnected:c-1', 'close']);

  await client.stop();
  await client.connect();
  events.length = 0;

  first.emitReconnected('c-old');
  first.emitClose();
  assert.deepEqual(events, [], 'старая эпоха не доставляет события');
});

test('гонка: окончательное закрытие между разрешением connect() и продолжением команды не оставляет команду без соединения', async () => {
  const { client, created } = makeClient();
  await client.connect();
  const first = created[0]!;

  // Команда берёт уже идущий connect(): его промис разрешается, но до продолжения
  // команды успевает прийти окончательное закрытие соединения (исчерпан reconnect).
  // Это единственное окно, где #connection может опуститься после разрешения connect().
  const connectP = client.connect();
  void connectP.then(() => first.emitClose(new Error('closed for good')));
  const command = client.joinSession('s-1');

  await assert.rejects(command, /Соединение опустилось сразу после подъёма/);
  assert.deepEqual(first.invocations, [], 'закрытому соединению команда не отправлена');

  // Следующая команда восстанавливает связь новым соединением: автоподъём — норма транспорта.
  await client.joinSession('s-2');
  assert.equal(created.length, 2);
  assert.deepEqual(created[1]!.invocations, [['JoinSession', 's-2']]);
});

test('членство в группах: joinUser/joinProject идут через тот же автоподъём и доходят до хаба', async () => {
  const { client, created } = makeClient();

  // Ни одного явного connect: команды членства поднимают соединение сами (автоподъём).
  await client.joinUser('u-1');
  await client.joinProject('p-1');
  await client.joinProject('p-2');
  await client.leaveProject('p-1');
  await client.leaveUser('u-1');

  assert.equal(created.length, 1, 'одна группа — не новый connection');
  assert.deepEqual(
    created[0]!.invocations.map((call) => call[0]),
    ['JoinUser', 'JoinProject', 'JoinProject', 'LeaveProject', 'LeaveUser'],
  );
  assert.deepEqual(created[0]!.invocations[1], ['JoinProject', 'p-1'], 'args — id без добавок');
});

test('каталожное соединение: ни одной команды членства не подменяется JoinSession', async () => {
  // Контракт каталога (CLI-TUI-3 §5): отдельный коннектор входит только в группы.
  // Если транспорт когда-нибудь подменит group-join на JoinSession — этот тест красный.
  const { client, created } = makeClient();
  await client.joinUser('u-1');
  await client.joinProject('p-1');
  const methods = created[0]!.invocations.map((call) => call[0]);
  assert.ok(!methods.includes('JoinSession'), 'JoinSession — не операция каталожного членства');
});

test('после окончательного закрытия следующий start поднимает новое соединение, а не оживляет закрытое', async () => {
  const { client, created } = makeClient();
  await client.connect();
  const first = created[0]!;

  const closes: Array<Error | undefined> = [];
  client.onClose((error) => closes.push(error));

  // automatic reconnect исчерпан: библиотека переводит соединение в Disconnected и зовёт onclose.
  first.state = 'Disconnected';
  first.emitClose(new Error('reconnect exhausted'));
  assert.equal(closes.length, 1);
  assert.match(closes[0]!.message, /reconnect exhausted/);

  // Прежний start() на закрытом объекте не зовётся: поднимается новое соединение.
  await client.joinSession('s-1');
  assert.equal(created.length, 2, 'поднято новое соединение');
  assert.notEqual(created[1], first);
  assert.equal(first.startCalls, 1, 'закрытому соединению start больше не зовётся');
  assert.equal(created[1]!.startCalls, 1);
  assert.deepEqual(created[1]!.invocations, [['JoinSession', 's-1']]);
});

// Дефект fb325809: `withAutomaticReconnect` не действует на штатное закрытие сервером
// (graceful shutdown): после него библиотека зовёт только onclose. Живой клиент (TUI)
// оставался на старых данных. Транспорт обязан сам поднимать новое соединение с откатом
// и сообщать о восстановлении — rejoin и сверку данных ведёт вызывающий.

test('после штатного закрытия сервером транспорт сам поднимает новое соединение', async () => {
  const { client, created } = makeClient();
  await client.connect();
  const first = created[0]!;

  const events: string[] = [];
  client.onReconnecting(() => events.push('reconnecting'));
  client.onReconnected(() => events.push('reconnected'));
  client.onClose(() => events.push('close'));

  // graceful shutdown: сервер закрыл соединение штатно, библиотека повтор не начинает.
  first.state = 'Disconnected';
  first.emitClose();
  assert.deepEqual(events, ['close'], 'сначала честно сообщено закрытие');

  // Первая попытка мгновенная (тот же откат, что у withAutomaticReconnect).
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(created.length, 2, 'поднято новое соединение без команды пользователя');
  assert.notEqual(created[1], first);
  assert.equal(created[1]!.startCalls, 1);
  assert.deepEqual(events, ['close', 'reconnecting', 'reconnected'],
    'подъём сообщён подписчикам: без этого сигнала CatalogLive не начнёт rejoin');
});

test('сервер ещё не поднялся: следующая попытка — с выросшим откатом, и она доводит до соединения', async () => {
  const { client, created } = makeClient((conn, index) => {
    // Новый бэкенд ещё не слушает адрес: первая попытка отказа, со второй — поднят.
    if (index === 1) {
      let attempts = 0;
      conn.startImpl = async () => { attempts += 1; if (attempts === 1) throw new Error('ECONNREFUSED'); };
    }
  });
  await client.connect();
  const first = created[0]!;

  const events: string[] = [];
  client.onReconnecting(() => events.push('reconnecting'));
  client.onReconnected(() => events.push('reconnected'));

  first.state = 'Disconnected';
  first.emitClose();

  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(created.length, 2, 'первая попытка была');
  assert.equal(created[1]!.startCalls, 1);
  assert.deepEqual(events, ['reconnecting'], 'неудачная попытка «восстановления» не объявляет');

  // Отказ первой попытки — microtask-цепочка: окно отката открывается после него,
  // ждём подтверждения отказа, иначе окно считаем от неверного момента.
  await new Promise((resolve) => setImmediate(resolve));

  // Откат: вторая попытка не раньше 1 с от отказа — до истечения окна новых попыток нет.
  await new Promise((resolve) => setTimeout(resolve, 500));
  assert.equal(created[1]!.startCalls, 1, 'до истечения отката новой попытки нет');

  // Вторая попытка — после отката, на том же объекте соединения: неудачный start()
  // не закрытое соединение, его повтор разрешён (новый объект — только после close,
  // см. предыдущий тест).
  await new Promise((resolve) => setTimeout(resolve, 700));
  assert.equal(created[1]!.startCalls, 2, 'вторая попытка после выросшего отката');
  assert.deepEqual(events, ['reconnecting', 'reconnecting', 'reconnected'],
    'поднятое после отказа соединение объявлено восстановленным');
});

test('явный stop снимает отложенную попытку автоподъёма', async () => {
  const { client, created } = makeClient();
  await client.connect();
  const first = created[0]!;

  first.state = 'Disconnected';
  first.emitClose();
  // Намерение «соединения нет» — раньше первой отложенной попытки.
  await client.stop();

  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(created.length, 1, 'после stop автоподъёма нет');
});

test('закрытие нашего stop автоподъёма не поднимает: это намерение, а не обрыв', async () => {
  const { client, created } = makeClient();
  await client.connect();
  const first = created[0]!;

  await client.stop();
  // Настоящий SignalR на stop() зовёт onclose соединения: он отсеян guard'ом эпохи.
  first.emitClose();

  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(created.length, 1, 'закрытие по явной команде — не повод поднимать соединение');
});
