import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { ApiClient, ConnectionError, RateLimitedError, UnauthorizedError, type FetchImpl } from '../src/api/client.ts';
import { AuthService } from '../src/auth.ts';
import { ConfigStore, type StoredCredentials } from '../src/config.ts';
import { profilePaths } from '../src/paths.ts';
import { TerminalRenderer } from '../src/terminal/renderer.ts';
import type { PromptResult } from '../src/terminal/repl.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const INDEX_TS = path.join(HERE, '..', 'src', 'index.ts');

type ScriptAnswer = { value: string; hidden?: boolean };

// Скрипт ответов вместо живого stdin: порядок тот же, что просит auth.ts
// (адрес → имя → скрытый пароль).
function scriptedPrompter(script: ScriptAnswer[]) {
  const asked: string[] = [];
  let i = 0;
  const next = (prompt: string, hidden: boolean): Promise<PromptResult> => {
    asked.push(prompt);
    const answer = script[i];
    if (answer === undefined) return Promise.resolve({ value: '', cancelled: true });
    i++;
    assert.equal(Boolean(answer.hidden), hidden, `скрытность ответа для «${prompt}»`);
    return Promise.resolve({ value: answer.value, cancelled: false });
  };
  return {
    asked,
    line: (prompt: string) => next(prompt, false),
    hidden: (prompt: string) => next(prompt, true),
  };
}

function capture() {
  const chunks: string[] = [];
  const stream = new Writable({
    write(chunk: unknown, _encoding: unknown, callback: () => void) {
      chunks.push(String(chunk));
      callback();
    },
  });
  return { stream, text: (): string => chunks.join('') };
}

function rendererWith(out = capture(), err = capture()) {
  const renderer = new TerminalRenderer(out.stream, err.stream);
  return { renderer, out, err };
}

type FakeReply = { status: number; body?: unknown; headers?: Record<string, string> };

function fakeFetch(handler: (url: string, init: RequestInit) => FakeReply): { fetch: FetchImpl; calls: string[] } {
  const calls: string[] = [];
  const impl: FetchImpl = async (input, init = {}) => {
    const url = String(input);
    calls.push(`${init.method ?? 'GET'} ${url}`);
    const reply = handler(url, init);
    return new Response(reply.body === undefined ? '' : JSON.stringify(reply.body), {
      status: reply.status,
      headers: reply.headers ?? {},
    });
  };
  return { fetch: impl, calls };
}

function tempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function storeIn(dir: string): ConfigStore {
  return new ConfigStore(profilePaths({ XDG_CONFIG_HOME: dir }, 'linux', dir));
}

function credsOf(token: string, overrides: Partial<StoredCredentials> = {}): StoredCredentials {
  return { token, expiresAt: '2030-01-01T00:00:00.000Z', serverUrl: 'http://srv.test', username: 'andrey', ...overrides };
}

const PASSWORD = 'секрет-пароль-9';

test('auth: успешный вход сохраняет только токен и профиль', async () => {
  const dir = tempDir('aih-auth-ok-');
  const store = storeIn(dir);
  const { renderer, out, err } = rendererWith();
  const api = fakeFetch(() => ({ status: 200, body: { token: 'jwt-1', expiresAt: '2030-01-01T00:00:00.000Z', username: 'andrey', displayName: 'Андрей' } }));
  const auth = new AuthService(store, (url) => new ApiClient(url, api.fetch));

  const session = await auth.loginInteractive(scriptedPrompter([
    { value: 'http://srv.test' },
    { value: 'andrey' },
    { value: PASSWORD, hidden: true },
  ]), renderer, null);

  assert.ok(session);
  assert.equal(session.token, 'jwt-1');
  const raw = fs.readFileSync(store.credentialsFile, 'utf8');
  const stored = JSON.parse(raw) as Record<string, unknown>;
  assert.deepEqual(Object.keys(stored).sort(), ['expiresAt', 'serverUrl', 'token', 'username']);
  assert.equal(stored.token, 'jwt-1');
  if (process.platform !== 'win32') assert.equal(fs.statSync(store.credentialsFile).mode & 0o777, 0o600);

  const cfgPath = path.join(path.join(dir, 'aih'), 'config.json');
  assert.deepEqual(JSON.parse(fs.readFileSync(cfgPath, 'utf8')), { serverUrl: 'http://srv.test', username: 'andrey' });

  // Пароль и JWT не попадают в вывод (их может видеть только файл профиля).
  const printed = out.text() + err.text();
  assert.ok(!printed.includes(PASSWORD));
  assert.ok(!printed.includes('jwt-1'));
  assert.deepEqual(api.calls, ['POST http://srv.test/api/auth/login']);
});

test('auth: повторный запуск не вызывает login', async () => {
  const dir = tempDir('aih-auth-resume-');
  const store = storeIn(dir);
  store.saveConfig({ serverUrl: 'http://srv.test', username: 'andrey' });
  store.saveCredentials(credsOf('jwt-1'));

  const api = fakeFetch((url) => url.endsWith('/api/auth/me')
    ? { status: 200, body: { userId: 'u-1', username: 'andrey' } }
    : { status: 200, body: {} });
  const auth = new AuthService(store, (url) => new ApiClient(url, api.fetch));

  const result = await auth.resume();
  assert.equal(result.kind, 'session');
  assert.deepEqual(api.calls, ['GET http://srv.test/api/auth/me']);
  // Идентичность профиля приходит с той же проверкой me(): путь TUI не делает второго
  // вызова — JoinUser строится ровно по этому userId (без него каталог не с кем
  // строить personal-подписку).
  if (result.kind !== 'session') throw new Error('unreachable');
  assert.equal(result.session.userId, 'u-1');
});

test('auth: путь входа — строчный: терминальных последовательностей в выводе нет', async () => {
  // «Вход завершается до alternate screen» — проверяется здесь, на месте входа:
  // Prompter и его вывод — только текст, никаких режимов терминала.
  const dir = tempDir('aih-auth-noalt-');
  const store = storeIn(dir);
  const { renderer, out, err } = rendererWith();
  const api = fakeFetch(() => ({ status: 200, body: { token: 'jwt-1', expiresAt: '2030-01-01T00:00:00.000Z', username: 'andrey' } }));
  const auth = new AuthService(store, (url) => new ApiClient(url, api.fetch));

  const session = await auth.loginInteractive(scriptedPrompter([
    { value: 'http://srv.test' },
    { value: 'andrey' },
    { value: PASSWORD, hidden: true },
  ]), renderer, null);
  assert.ok(session);

  const printed = out.text() + err.text();
  assert.ok(!printed.includes('\x1b[?1049'), 'вход вошёл в alternate screen');
  // \x1b здесь данные, не дефект шаблона.
  // eslint-disable-next-line no-control-regex
  assert.ok(!/\x1b\[/.test(printed), 'вход вывел терминальные последовательности');
  // После входа по argv userId ещё нет: /api/auth/login его не отдаёт — это честный null,
  // а не выдуманная идентичность.
  assert.equal(session.userId, null);
});

test('auth: неверный пароль не создаёт файлов входа', async () => {
  const dir = tempDir('aih-auth-401-');
  const store = storeIn(dir);
  const { renderer, err } = rendererWith();
  const api = fakeFetch(() => ({ status: 401, body: { error: 'Неверное имя пользователя или пароль' } }));
  const auth = new AuthService(store, (url) => new ApiClient(url, api.fetch));

  const session = await auth.loginInteractive(scriptedPrompter([
    { value: '' },
    { value: 'andrey' },
    { value: PASSWORD, hidden: true },
  ]), renderer, null);

  assert.equal(session, null);
  const profileDir = path.join(dir, 'aih');
  assert.equal(fs.existsSync(store.credentialsFile), false);
  assert.equal(fs.existsSync(path.join(profileDir, 'config.json')), false);
  assert.ok(err.text().includes('Неверное имя пользователя или пароль'));
  assert.ok(!err.text().includes(PASSWORD));
});

test('auth: 400 показывается серверным текстом, 429 — с Retry-After', async () => {
  const dir400 = tempDir('aih-auth-400-');
  const api400 = fakeFetch(() => ({ status: 400, body: { error: 'Укажите имя пользователя и пароль' } }));
  const bad = rendererWith();
  const auth400 = new AuthService(storeIn(dir400), (url) => new ApiClient(url, api400.fetch));
  const r400 = await auth400.loginInteractive(scriptedPrompter([{ value: '' }, { value: 'andrey' }, { value: PASSWORD, hidden: true }]), bad.renderer, null);
  assert.equal(r400, null);
  assert.ok(bad.err.text().includes('Укажите имя пользователя и пароль'));

  const dir429 = tempDir('aih-auth-429-');
  const api429 = fakeFetch(() => ({ status: 429, headers: { 'retry-after': '42' }, body: { error: 'Too many requests' } }));
  const over = rendererWith();
  const auth429 = new AuthService(storeIn(dir429), (url) => new ApiClient(url, api429.fetch));
  const r429 = await auth429.loginInteractive(scriptedPrompter([{ value: '' }, { value: 'andrey' }, { value: PASSWORD, hidden: true }]), over.renderer, null);
  assert.equal(r429, null);
  assert.ok(over.err.text().includes('429'));
  assert.ok(over.err.text().includes('42'));
  assert.equal(fs.existsSync(storeIn(dir429).credentialsFile), false);
});

test('api: 401/429/сетевой отказ — типизированные ошибки без пароля и токена в тексте', async () => {
  const unauth = fakeFetch(() => ({ status: 401, body: { error: 'Неверное имя пользователя или пароль' } }));
  const client = new ApiClient('http://srv.test', unauth.fetch);
  await assert.rejects(() => client.login('andrey', PASSWORD), UnauthorizedError);

  const limited = fakeFetch(() => ({ status: 429, headers: { 'retry-after': '7' } }));
  const limitedClient = new ApiClient('http://srv.test', limited.fetch);
  await assert.rejects(() => limitedClient.login('andrey', PASSWORD), (err: unknown) => {
    assert.ok(err instanceof RateLimitedError);
    assert.equal(err.retryAfter, '7');
    return true;
  });

  const broken: FetchImpl = async () => {
    throw new TypeError(`fetch failed: body=${JSON.stringify({ password: PASSWORD })}`);
  };
  const offline = new ApiClient('http://srv.test', broken);
  await assert.rejects(() => offline.login('andrey', PASSWORD), (err: unknown) => {
    assert.ok(err instanceof ConnectionError);
    assert.ok(!err.message.includes(PASSWORD));
    assert.ok(err.message.includes('Нет связи с сервером http://srv.test'));
    return true;
  });
});

test('auth: поздний 401 по старому токену не трогает более свежий вход', async () => {
  const dir = tempDir('aih-auth-late401-');
  const store = storeIn(dir);
  store.saveConfig({ serverUrl: 'http://srv.test', username: 'andrey' });
  store.saveCredentials(credsOf('old-token'));

  const other = new ConfigStore(profilePaths({ XDG_CONFIG_HOME: dir }, 'linux', dir));
  const api = fakeFetch((url) => {
    if (url.endsWith('/api/auth/me')) {
      // Пока этот запрос шёл, другой клиент вошёл заново и записал свежий токен.
      other.saveCredentials(credsOf('new-token'));
      return { status: 401, body: { error: 'Неверное имя пользователя или пароль' } };
    }
    return { status: 200, body: {} };
  });
  const auth = new AuthService(store, (url) => new ApiClient(url, api.fetch));

  const result = await auth.resume();
  assert.equal(result.kind, 'expired');
  const still = store.loadCredentials();
  assert.ok(still !== null);
  assert.equal(still.token, 'new-token'); // удалять можно только тот токен, что на диске
});

test('auth: истёкший по сроку токен снимается до запроса', async () => {
  const dir = tempDir('aih-auth-expired-');
  const store = storeIn(dir);
  store.saveConfig({ serverUrl: 'http://srv.test', username: 'andrey' });
  store.saveCredentials(credsOf('jwt-old', { expiresAt: '2020-01-01T00:00:00.000Z' }));

  const api = fakeFetch(() => ({ status: 200, body: {} }));
  const auth = new AuthService(store, (url) => new ApiClient(url, api.fetch));
  const result = await auth.resume();
  assert.equal(result.kind, 'expired');
  assert.equal(store.loadCredentials(), null);
  assert.deepEqual(api.calls, []); // к серверу с мёртвым токеном не идём
});

test('auth: чужой профиль не отдаёт токен другому серверу', async () => {
  const dir = tempDir('aih-auth-pair-');
  const store = storeIn(dir);
  // Профиль указывает на другой сервер — токен лежит под http://srv.test.
  store.saveConfig({ serverUrl: 'http://other.test', username: 'andrey' });
  store.saveCredentials(credsOf('jwt-1'));

  const api = fakeFetch(() => ({ status: 200, body: { userId: 'u-1', username: 'andrey' } }));
  const auth = new AuthService(store, (url) => new ApiClient(url, api.fetch));
  const result = await auth.resume();
  assert.equal(result.kind, 'none');
  assert.deepEqual(api.calls, []); // чужой токен не ушёл на other.test
});

test('auth: обрыв связи не роняет локальный профиль', async () => {
  const dir = tempDir('aih-auth-offline-');
  const store = storeIn(dir);
  store.saveConfig({ serverUrl: 'http://srv.test', username: 'andrey' });
  store.saveCredentials(credsOf('jwt-1'));

  const broken: FetchImpl = async () => { throw new TypeError('fetch failed'); };
  const auth = new AuthService(store, (url) => new ApiClient(url, broken));
  const result = await auth.resume();
  assert.equal(result.kind, 'offline');
  assert.ok(store.loadCredentials());
});

test('auth: logout удаляет только соответствующий credentials', async () => {
  const dir = tempDir('aih-auth-logout-');
  const store = storeIn(dir);
  store.saveConfig({ serverUrl: 'http://srv.test', username: 'andrey' });
  store.saveCredentials(credsOf('jwt-1'));

  const { renderer, out } = rendererWith();
  const auth = new AuthService(store);
  const code = await auth.logout(renderer);
  assert.equal(code, 0);
  assert.equal(store.loadCredentials(), null);
  assert.ok(out.text().includes('удалены'));

  // Повторный logout не выдумывает удалённый профиль.
  const again = rendererWith();
  assert.equal(await auth.logout(again.renderer), 0);
  assert.ok(again.out.text().includes('нет'));
});

// Реальный процесс клиента: spawn (не spawnSync) — сервер этого теста живёт в родителе,
// и синхронное ожидание ребёнка заблокировало бы его event loop: ребёнок ждал бы ответа ввек.
function runCli(args: string[], input: string, env: Record<string, string>): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, { env: {
      ...process.env,
      ...(env.XDG_CONFIG_HOME ? { LOCALAPPDATA: env.XDG_CONFIG_HOME } : {}),
      ...env,
    } });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => { stdout += chunk; });
    child.stderr.on('data', (chunk: string) => { stderr += chunk; });
    const timer = setTimeout(() => { child.kill('SIGKILL'); }, 20_000);
    child.on('close', (code) => { clearTimeout(timer); resolve({ status: code, stdout, stderr }); });
    child.stdin.end(input);
  });
}

test('auth: сквозной прогон реального процесса — argv, stdout и stderr без пароля и JWT', async () => {
  const dir = tempDir('aih-auth-e2e-');
  const seen: string[] = [];
  const server = http.createServer((req, res) => {
    seen.push(req.url ?? '');
    if (req.url === '/api/auth/login') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ token: 'jwt-e2e', expiresAt: '2030-01-01T00:00:00.000Z', username: 'andrey', displayName: 'Андрей' }));
      return;
    }
    if (req.url === '/api/auth/me') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ userId: 'u-1', username: 'andrey', role: 'admin' }));
      return;
    }
    res.writeHead(404).end('{}');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  const url = `http://127.0.0.1:${port}`;

  try {
    // Путь пароля — только stdin (скрытый prompt): argv ребёнка его не несёт.
    // «Вход выполнен» ниже доказывает, что пароль дошёл; этот ассерт — что не через argv
    // запущенного клиента (аргументы spawn), а не процесса теста, как было раньше.
    const loginArgs = [INDEX_TS, 'login', '--server', url];
    assert.ok(!loginArgs.some((arg) => arg.includes(PASSWORD)), 'пароль попал в argv запущенного клиента');
    const login = await runCli(loginArgs, `andrey\n${PASSWORD}\n`, { XDG_CONFIG_HOME: dir });
    assert.equal(login.status, 0, login.stderr);
    assert.ok(login.stdout.includes('Вход выполнен'));
    assert.ok(!login.stdout.includes(PASSWORD), 'пароль попал в stdout');
    assert.ok(!(login.stdout + login.stderr).includes('jwt-e2e'), 'JWT попал в вывод');
    const stored = JSON.parse(fs.readFileSync(storeIn(dir).credentialsFile, 'utf8')) as StoredCredentials;
    assert.equal(stored.token, 'jwt-e2e');
    if (process.platform !== 'win32') assert.equal(fs.statSync(storeIn(dir).credentialsFile).mode & 0o777, 0o600);

    // Повторный запуск: только me(), без login. Живой REPL требует TTY (S3b),
    // поэтому запуск с pipe заранее отклоняется — профиль при этом уже проверен.
    const run = await runCli([INDEX_TS], '/quit\n', { XDG_CONFIG_HOME: dir });
    assert.equal(run.status, 1, run.stderr);
    assert.ok(run.stdout.includes('Вход: andrey'));
    assert.ok(run.stderr.includes('интерактивного терминала'));
    assert.ok(!run.stdout.includes('jwt-e2e'));
    // headless/pipe не получает ANSI и alternate screen: вывод — только текст отказа.
    // \x1b здесь данные, не дефект шаблона.
  // eslint-disable-next-line no-control-regex
    assert.ok(!/\x1b\[/.test(run.stdout + run.stderr), 'в pipe-вывод попали терминальные последовательности');

    // Тот же headless при явном --tui: не-TTY сильнее флага — тот же текстовый отказ,
    // без alternate screen и без попытки поднять экран.
    const tuiPipe = await runCli([INDEX_TS, '--tui'], '/quit\n', { XDG_CONFIG_HOME: dir });
    assert.equal(tuiPipe.status, 1, tuiPipe.stderr);
    assert.ok(tuiPipe.stderr.includes('интерактивного терминала'));
    // \x1b здесь данные, не дефект шаблона.
  // eslint-disable-next-line no-control-regex
    assert.ok(!/\x1b\[/.test(tuiPipe.stdout + tuiPipe.stderr), '--tui в pipe вывел терминальные последовательности');
    assert.ok(seen.some((u) => u === '/api/auth/me'));
    assert.ok(!seen.some((u) => u === '/api/auth/login' && seen.lastIndexOf(u) > seen.lastIndexOf('/api/auth/me')));
  } finally {
    server.close();
  }
});
