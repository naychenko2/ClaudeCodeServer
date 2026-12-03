// Контрактный smoke CLI против ЖИВОГО тестового AI Home.
//
// Opt-in: без всех трёх переменных AIH_TEST_URL / AIH_TEST_USER / AIH_TEST_PASSWORD
// скрипт отказывается запускаться (код 2), чтобы случайно не постучаться в чужой сервер.
// Значения не сохраняются и не печатаются: в вывод попадают только шаги, а адрес сервера,
// логин, пароль и JWT вычищаются из любого текста ошибки.
//
// Проверяется настоящий путь, который юнит-фейк не заменяет:
//   1. POST /api/auth/login выдаёт настоящий JWT;
//   2. без JWT сервер отклоняет и negotiate, и соединение SignalR;
//   3. с JWT клиент проходит negotiate/connect, входит в существующий чат через JoinSession
//      и штатно закрывает соединение.
//   4. Сценарий `--scenario turn` дополнительно отправляет настоящий ход и проверяет, что
//      первый `text_delta` пришёл РАНЬШЕ `result`, а завершающий статус — не `error`.
//   5. Сценарий `--scenario catalog` поднимает живой каталог (CatalogLive на настоящем
//      соединении): JoinUser ровно один, JoinProject — ровно выбранный проект,
//      JoinSession — ноль (каталог не входит в группы чатов; разрез §5).
//
// Запуск:  AIH_TEST_URL=… AIH_TEST_USER=… AIH_TEST_PASSWORD=… npm run test:contract [-- --scenario turn|catalog]
// Успех — код 0 и строка `login=ok negotiate=ok JoinSession=ok` (у хода — плюс `turn=ok`,
// у каталога — `catalog=ok JoinSession=0 JoinProject=ok`).

import { ApiClient } from '../../src/api/client.ts';
import { CatalogLive } from '../../src/catalog/live.ts';
import { CatalogStore } from '../../src/catalog/store.ts';
import { defaultConnectionFactory, redactSecrets, SessionHubClient, type ConnectionFactory, type HubConnectionLike } from '../../src/hub/client.ts';

const TIMEOUT_MS = 20_000;
/** Живой ход идёт через настоящую модель: ожидание длиннее обычных REST-проверок. */
const TURN_TIMEOUT_MS = 180_000;
/** Ожидание события проекта (filesChanged) после входа/правки файла. */
const PROJECT_EVENT_WAIT_MS = 8_000;
/** Окно тишины после LeaveProject: событие проекта приходить не должно. */
const LEAVE_SILENCE_MS = 4_000;

const TURN_PROMPT = 'Проверка CLI: ответь одним коротким словом «ок».';

type Scenario = 'join' | 'turn' | 'catalog';

function readScenario(argv: string[]): Scenario {
  const index = argv.indexOf('--scenario');
  if (index < 0) return 'join';
  const value = argv[index + 1];
  if (value === 'turn') return 'turn';
  if (value === 'catalog') return 'catalog';
  throw new SkipError(`contract smoke: неизвестный сценарий «${value ?? ''}»; доступны turn и catalog.`);
}

class SkipError extends Error {}
class ContractError extends Error {}

type Config = { url: string; username: string; password: string };

function readConfig(): Config {
  const url = process.env.AIH_TEST_URL?.trim() ?? '';
  const username = process.env.AIH_TEST_USER?.trim() ?? '';
  const password = process.env.AIH_TEST_PASSWORD ?? '';
  if (url === '' || username === '' || password === '') {
    throw new SkipError(
      'contract smoke не запущен: нужны AIH_TEST_URL, AIH_TEST_USER, AIH_TEST_PASSWORD (значения не печатаются).',
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new SkipError('contract smoke: AIH_TEST_URL не читается как URL (значение не печатается).');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new SkipError('contract smoke: AIH_TEST_URL должен начинаться с http:// или https://.');
  }
  return { url: url.replace(/\/+$/, ''), username, password };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// Формы секретов (access_token, JWT, password) — redactSecrets из транспорта: одна функция
// на весь CLI. Здесь к ней добавляется только точное значение этого запуска (url/логин/
// пароль/JWT), которого функция по форме не знает.
function redactor(values: string[]): (text: string) => string {
  return (text) => {
    let out = text;
    for (const value of values) {
      if (value.length > 0) out = out.split(value).join('***');
    }
    return redactSecrets(out);
  };
}

async function fetchJson(url: string, init: RequestInit = {}): Promise<unknown> {
  const response = await fetch(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!response.ok) {
    throw new ContractError(`сервер ответил ${response.status} на ${init.method ?? 'GET'} запрос`);
  }
  const text = await response.text();
  if (text.length === 0) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new ContractError('сервер вернул не-JSON ответ');
  }
}

function firstSessionId(payload: unknown): string | null {
  if (!Array.isArray(payload)) return null;
  for (const item of payload) {
    if (isRecord(item) && typeof item.id === 'string' && item.id.length > 0) return item.id;
  }
  return null;
}

async function findExistingSession(base: string, token: string): Promise<string> {
  // Сначала чаты вне проекта, затем чаты первого доступного проекта — так smoke работает
  // и на стенде, где заведён только личный чат.
  const chats = await fetchJson(`${base}/api/chats`, {
    headers: { accept: 'application/json', authorization: `Bearer ${token}` },
  });
  const fromChats = firstSessionId(chats);
  if (fromChats !== null) return fromChats;

  const projects = await fetchJson(`${base}/api/projects`, {
    headers: { accept: 'application/json', authorization: `Bearer ${token}` },
  });
  if (Array.isArray(projects)) {
    for (const project of projects) {
      if (!isRecord(project) || typeof project.id !== 'string' || project.id.length === 0) continue;
      const sessions = await fetchJson(`${base}/api/projects/${encodeURIComponent(project.id)}/sessions`, {
        headers: { accept: 'application/json', authorization: `Bearer ${token}` },
      });
      const sessionId = firstSessionId(sessions);
      if (sessionId !== null) return sessionId;
    }
  }
  throw new ContractError('у тестовой учётки нет ни одного чата: JoinSession проверить не на чем');
}

/**
 * Сценарий turn: настоящий SendMessage и проверка порядка живого потока. Первый
 * `text_delta` обязан прийти раньше `result`, а завершающий статус — не `error`.
 * Отказ права/ошибка хода печатаются текстом сервера (без секретов — их вычистит redact).
 */
async function runTurn(client: SessionHubClient, sessionId: string, report: (line: string) => void): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    let firstDelta: number | null = null;
    let resultAt: number | null = null;
    let errorText: string | null = null;
    let finished = false;
    let unsubscribe: () => void = () => {};

    const finish = (error: Error | null): void => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      unsubscribe();
      if (error !== null) {
        reject(error);
        return;
      }
      resolve();
    };

    const timer = setTimeout(() => {
      finish(new ContractError(
        `за ${Math.round(TURN_TIMEOUT_MS / 1000)} с ход не завершился `
        + `(первый text_delta: ${firstDelta === null ? 'не было' : 'был'})`,
      ));
    }, TURN_TIMEOUT_MS);

    unsubscribe = client.onMessage((message) => {
      if (message.type === 'unknown' || message.sessionId !== sessionId) return;
      switch (message.type) {
        case 'text_delta':
          if (firstDelta === null) firstDelta = Date.now();
          break;
        case 'status_changed':
          if (message.status === 'error') {
            finish(new ContractError(`завершающий статус хода — error${message.lastMessage ? `: ${message.lastMessage}` : ''}`));
          }
          break;
        case 'error':
          errorText = message.text;
          break;
        case 'result':
          resultAt = Date.now();
          if (firstDelta === null) {
            finish(new ContractError('result пришёл без единого text_delta: поток не проверен'));
            return;
          }
          if (resultAt < firstDelta) {
            finish(new ContractError('result пришёл раньше первого text_delta'));
            return;
          }
          finish(null);
          break;
        case 'exited':
          // После ручного Interrupt result не приходит, но здесь перерыв не заказывали.
          if (!finished) finish(new ContractError(`ход завершился без result${errorText ? `: ${errorText}` : ''}`));
          break;
        default:
          break;
      }
    });

    void client.sendMessage(sessionId, TURN_PROMPT).then(
      (outcome) => {
        if (outcome !== 'started') report(`SendMessage=${outcome}`);
      },
      (err) => {
        finish(err instanceof Error ? err : new Error(String(err)));
      },
    );
  });
  report('turn=ok text_delta_before_result=ok');
}

/**
 * Обёртка соединения: считает invoke по методу, всё остальное делегирует настоящему
 * соединению. Нужна ровно для вердикта «какие команды ушли на транспорт».
 */
function countingConnection(inner: HubConnectionLike, calls: string[]): HubConnectionLike {
  return {
    get state(): string { return inner.state; },
    start: (): Promise<void> => inner.start(),
    stop: (): Promise<void> => inner.stop(),
    invoke: <T,>(method: string, ...args: unknown[]): Promise<T> => {
      calls.push(`${method} ${args.map((a) => String(a)).join(' ')}`.trim());
      return inner.invoke<T>(method, ...args);
    },
    on: (method: string, handler: (...args: unknown[]) => void): void => { inner.on(method, handler); },
    off: (method: string, handler?: (...args: unknown[]) => void): void => { inner.off(method, handler); },
    onreconnecting: (handler: (error?: Error) => void): void => { inner.onreconnecting(handler); },
    onreconnected: (handler: (connectionId?: string) => void): void => { inner.onreconnected(handler); },
    onclose: (handler: (error?: Error) => void): void => { inner.onclose(handler); },
  };
}

/** Ждать условие не дольше потолка (внешнее событие — опрос редкий). */
async function waitUntil(condition: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (condition()) return true;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return condition();
}

/**
 * Раздражитель project-группы без правки хаба: запись командной памяти проекта
 * рассылается `TeamMemoryChangedMessage` в `project_{id}`. Добавление возвращает id
 * записи — уборка ею же.
 */
async function addTeamMemory(base: string, token: string, projectId: string, text: string): Promise<string> {
  const response = await fetch(`${base}/api/projects/${encodeURIComponent(projectId)}/team-memory`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify({ text, type: 'fact' }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!response.ok) throw new ContractError(`запись командной памяти ответила ${response.status}`);
  const body = await response.json();
  if (!isRecord(body) || typeof body.id !== 'string' || body.id.length === 0) {
    throw new ContractError('командная память не вернула id записи');
  }
  return body.id;
}

async function removeTeamMemory(base: string, token: string, projectId: string, entryId: string): Promise<void> {
  try {
    await fetch(`${base}/api/projects/${encodeURIComponent(projectId)}/team-memory/${encodeURIComponent(entryId)}`, {
      method: 'DELETE',
      headers: { accept: 'application/json', authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch {
    // Уборка пробы не меняет вердикт.
  }
}

/**
 * Сценарий catalog: живой каталог на настоящем соединении. Вердикты — по реальным
 * командам транспорта: JoinUser ровно один (личное — один раз на соединение),
 * JoinProject ровно выбранный проект (не веер на все проекты), JoinSession ноль
 * (каталог не входит в группы чатов — разрез §5).
 *
 * Сверх счёта вызовов проверяется ФАКТ группы без правки хаба: запись командной
 * памяти проекта рассылается в `project_{id}` сообщением `team_memory_changed` —
 * после JoinProject оно обязано прийти, после LeaveProject — нет.
 */
async function runCatalogScenario(config: Config, token: string, report: (line: string) => void): Promise<void> {
  const headers = { accept: 'application/json', authorization: `Bearer ${token}` };
  const me = await fetchJson(`${config.url}/api/auth/me`, { headers });
  if (!isRecord(me) || typeof me.userId !== 'string' || me.userId.length === 0) {
    throw new ContractError('me не вернул userId: каталог не с кем строить JoinUser');
  }
  const userId = me.userId;

  const projects = await fetchJson(`${config.url}/api/projects`, { headers });
  let projectId: string | null = null;
  if (Array.isArray(projects)) {
    for (const project of projects) {
      if (isRecord(project) && typeof project.id === 'string' && project.id.length > 0) {
        projectId = project.id;
        break;
      }
    }
  }
  if (projectId === null) throw new ContractError('у тестовой учётки нет ни одного проекта: JoinProject проверить не на чём');

  const calls: string[] = [];
  const factory: ConnectionFactory = (url, options) =>
    countingConnection(defaultConnectionFactory(url, options), calls);
  const hub = new SessionHubClient({ serverUrl: config.url, getAccessToken: () => token, createConnection: factory });
  const catalog = new CatalogLive({
    api: new ApiClient(config.url),
    hub,
    store: new CatalogStore(),
    token,
    userId,
  });

  let projectEvents = 0;
  const unsubscribe = hub.onMessage((message) => {
    // Групповые рассылки проекта не входят в union известных кадров CLI — приходят как
    // unknown с именем события сервера; имя и есть признак принадлежности группе.
    if (message.type === 'unknown' && message.originalType === 'team_memory_changed') projectEvents += 1;
  });
  const probes: string[] = [];
  try {
    await catalog.start();
    await catalog.setProject(projectId);
    const joinSession = calls.filter((line) => line.startsWith('JoinSession'));
    if (joinSession.length !== 0) {
      throw new ContractError(`каталог вызвал JoinSession ${joinSession.length} раз(а), ожидалось 0`);
    }
    const joinUser = calls.filter((line) => line.startsWith('JoinUser'));
    if (joinUser.length !== 1 || joinUser[0] !== `JoinUser ${userId}`) {
      throw new ContractError(`JoinUser должен быть ровно один и по своему userId, было: ${joinUser.join(' | ') || 'ни одного'}`);
    }
    const joinProject = calls.filter((line) => line.startsWith('JoinProject'));
    if (joinProject.length !== 1 || joinProject[0] !== `JoinProject ${projectId}`) {
      throw new ContractError(`JoinProject должен быть ровно один и по выбранному проекту, было: ${joinProject.join(' | ') || 'ни одного'}`);
    }

    // Событие группы после входа: запись командной памяти уходит в project_{id}.
    const afterJoin = projectEvents;
    probes.push(await addTeamMemory(config.url, token, projectId, 'contract probe: join ' + Date.now()));
    if (!(await waitUntil(() => projectEvents > afterJoin, PROJECT_EVENT_WAIT_MS))) {
      throw new ContractError('после успешного JoinProject событие project-группы не пришло');
    }
    report('project-events=ok');

    // Выход: то же событие в группу приходить не должно — мы в ней больше не состоим.
    const left = await catalog.setProject(null);
    if (left.outcome !== 'applied') {
      throw new ContractError(`выход из проекта не подтвердился: ${left.outcome}`);
    }
    const afterLeave = projectEvents;
    probes.push(await addTeamMemory(config.url, token, projectId, 'contract probe: leave ' + Date.now()));
    if (await waitUntil(() => projectEvents > afterLeave, LEAVE_SILENCE_MS)) {
      throw new ContractError('после LeaveProject событие project-группы всё ещё приходит');
    }
    report('leave-silent=ok');
  } finally {
    for (const entryId of probes) await removeTeamMemory(config.url, token, projectId, entryId);
    unsubscribe();
    try {
      await catalog.dispose();
    } catch {
      // Закрытие не должно затирать исход проверки.
    }
  }
  report('catalog=ok JoinSession=0 JoinUser=ok JoinProject=ok');
}

async function main(): Promise<number> {
  const config = readConfig();
  // Аргумент сценария разбирается до try: неизвестный сценарий — SkipError (код 2), а не отказ.
  const scenario = readScenario(process.argv.slice(2));
  const secrets = [config.url, config.username, config.password];
  const redact = redactor(secrets);
  const report = (line: string): void => {
    process.stdout.write(`${line}\n`);
  };

  try {
    // 1. Настоящий вход: JWT выдаёт сам сервер.
    const login = await fetchJson(`${config.url}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ username: config.username, password: config.password }),
    });
    if (!isRecord(login) || typeof login.token !== 'string' || login.token.length === 0) {
      throw new ContractError('login не вернул JWT');
    }
    const token = login.token;
    secrets.push(token);
    report('login=ok');

    // 2. Без JWT сервер обязан отказать — и на negotiate, и на соединении.
    const negotiateAnon = await fetch(`${config.url}/hubs/session/negotiate?negotiateVersion=1`, {
      method: 'POST',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (negotiateAnon.status !== 401) {
      throw new ContractError(`negotiate без JWT ответил ${negotiateAnon.status}, ожидался 401`);
    }
    const anonymous = new SessionHubClient({ serverUrl: config.url, getAccessToken: () => '' });
    let anonymousRejected = false;
    try {
      await anonymous.connect();
    } catch {
      anonymousRejected = true;
    } finally {
      try {
        await anonymous.stop();
      } catch {
        // Соединения не было — закрывать нечего.
      }
    }
    if (!anonymousRejected) {
      throw new ContractError('соединение SignalR без JWT не было отклонено сервером');
    }
    report('jwt-required=ok');

    // Каталог не пользуется чатами: свой путь, своё соединение, свои вердикты.
    if (scenario === 'catalog') {
      await runCatalogScenario(config, token, report);
      report('login=ok catalog=ok JoinSession=0 JoinProject=ok');
      return 0;
    }

    // 3. Существующий чат для JoinSession.
    const sessionId = await findExistingSession(config.url, token);

    // 4. Настоящий клиент: negotiate/connect и вход в чат.
    const client = new SessionHubClient({ serverUrl: config.url, getAccessToken: () => token });
    try {
      await client.connect();
      report('negotiate=ok');
      await client.joinSession(sessionId);
      report('JoinSession=ok');
      if (scenario === 'turn') await runTurn(client, sessionId, report);
    } finally {
      try {
        await client.stop();
      } catch {
        // Закрытие не должно затирать исход проверки.
      }
    }

    report(scenario === 'turn'
      ? 'login=ok negotiate=ok JoinSession=ok turn=ok'
      : 'login=ok negotiate=ok JoinSession=ok');
    return 0;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(`contract smoke: ${redact(message)}\n`);
    return 1;
  }
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (err) => {
    if (err instanceof SkipError) {
      process.stderr.write(`${err.message}\n`);
      process.exitCode = 2;
      return;
    }
    // Сюда попадают только отказы до чтения конфига (например, нечитаемый URL).
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(`contract smoke: ${message}\n`);
    process.exitCode = 1;
  },
);
