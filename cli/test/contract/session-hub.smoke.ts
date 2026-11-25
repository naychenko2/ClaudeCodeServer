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
//
// Запуск:  AIH_TEST_URL=… AIH_TEST_USER=… AIH_TEST_PASSWORD=… npm run test:contract
// Успех — код 0 и строка `login=ok negotiate=ok JoinSession=ok`.

import { SessionHubClient } from '../../src/hub/client.ts';

const TIMEOUT_MS = 20_000;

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

function redactor(values: string[]): (text: string) => string {
  return (text) => {
    let out = text;
    for (const value of values) {
      if (value.length > 0) out = out.split(value).join('***');
    }
    return out
      .replace(/access_token=[^&\s"'#]+/gi, 'access_token=***')
      .replace(/eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}/g, '***');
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

async function main(): Promise<number> {
  const config = readConfig();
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

    // 3. Существующий чат для JoinSession.
    const sessionId = await findExistingSession(config.url, token);

    // 4. Настоящий клиент: negotiate/connect и вход в чат.
    const client = new SessionHubClient({ serverUrl: config.url, getAccessToken: () => token });
    try {
      await client.connect();
      report('negotiate=ok');
      await client.joinSession(sessionId);
      report('JoinSession=ok');
    } finally {
      try {
        await client.stop();
      } catch {
        // Закрытие не должно затирать исход проверки.
      }
    }

    report('login=ok negotiate=ok JoinSession=ok');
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
