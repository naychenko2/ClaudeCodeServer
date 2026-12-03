// CLI-HL-4: контракт «никакого интерактива в headless».
//
// Что держится здесь, а что — в соседних файлах: headless.test.ts держит поведение
// раннера по всем исходам (коды, таймеры, гонки); этот файл держит ровно одну границу —
// «нужен человек» НЕ превращается в интерактивную карточку: ни строк диалога в stdout,
// ни RespondPermission на хабе, ни ожидания ответа — прогон закрывается кодом 5 за секунды.
// Транспорт и REST подменены, как в headless.test.ts; ниже — тот же контракт на собранном
// пакете (process-level): dist/index.js без профиля и справка --help.

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { type Writable } from 'node:stream';

import { ApiClient, type FetchImpl } from '../src/api/client.ts';
import type { ParsedArgs } from '../src/args.ts';
import type { SessionDto } from '../src/api/types.ts';
import { type Session } from '../src/auth.ts';
import { type LiveMessage } from '../src/protocol/serverMessages.ts';
import { runHeadless, type HeadlessRun } from '../src/headless/run.ts';
import { EXIT_NEEDS_HUMAN } from '../src/headless/exit-codes.ts';
import { FakeHub } from './helpers/fake-hub.ts';

type RunArgs = Extract<ParsedArgs, { kind: 'run' }>;

const SESSION: Session = { serverUrl: 'http://srv.test', username: 'u', token: 'Т', expiresAt: '2099-01-01T00:00:00Z', userId: null };
const CHAT: SessionDto = { id: 'c1', name: 'чат', projectId: null, status: 'active' };

/**
 * Строки интерактивной карточки разрешения (terminal/permissions.ts: пункты выбора и
 * строка снятия запроса). В headless их не должен видеть ни один поток.
 */
const CARD_STRINGS = ['разрешить один раз', 'отклонить', 'Запрос разрешения'];

/**
 * Потолок ожидания прогона. «Нужен человек» закрывает его сразу (finish в
 * onInteractionRequired, run.ts). Если вернуть карточку — ответа на неё в headless
 * никто не даст, терминального кадра не будет, и прогон не завершится вовсе:
 * этот потолок и есть красная граница мутации.
 */
const FINISH_DEADLINE_MS = 2_000;

function makeArgs(over: Partial<RunArgs> = {}): RunArgs {
  return {
    kind: 'run',
    serverUrl: null,
    projectId: null,
    chatId: null,
    personaId: null,
    text: 'привет',
    json: false,
    quiet: false,
    timeoutSec: null,
    mode: null,
    model: null,
    ...over,
  };
}

function json(payload: unknown): Response {
  return new Response(JSON.stringify(payload), { status: 200, headers: { 'content-type': 'application/json' } });
}

type Harness = {
  run: (args: RunArgs) => Promise<HeadlessRun>;
  out: () => string;
  errs: () => string;
  hub: FakeHub;
};

/** Та же подмена живого канала и REST, что в headless.test.ts, — только нужная этому сценарию. */
function makeHarness(): Harness {
  const hub = new FakeHub();
  const outBuf: string[] = [];
  const errBuf: string[] = [];
  const stdout = { write: (chunk: string) => { outBuf.push(String(chunk)); } } as unknown as Writable;
  const stderr = { write: (chunk: string) => { errBuf.push(String(chunk)); } } as unknown as Writable;

  const fetchImpl: FetchImpl = async (input, init) => {
    const pathName = new URL(String(input)).pathname;
    const method = String((init as RequestInit | undefined)?.method ?? 'GET').toUpperCase();
    if (method === 'GET' && /\/history$/.test(pathName)) return json([]);
    if (method === 'POST' && /^\/api\/chats$/.test(pathName)) return json(CHAT);
    return json(null);
  };

  const deps = {
    api: new ApiClient('http://srv.test', fetchImpl),
    hub,
    stdout,
    stderr,
    onSigint: () => () => {},
    // Потолок ожидания после прерывания — короткий: здесь он не решает исход.
    graceMs: 50,
  };
  const run = async (args: RunArgs): Promise<HeadlessRun> => {
    const r = await runHeadless(args, SESSION, deps);
    // Тот же вывод, что делает runHeadlessMain: строка --json пишется после прогона.
    if (args.json === true && r.jsonLine !== null) stdout.write(`${r.jsonLine}\n`);
    return r;
  };
  return { run, out: () => outBuf.join(''), errs: () => errBuf.join(''), hub };
}

/** Ждать, пока раннер дойдёт до отправки: порядок живой ленты задаёт этот ожидатель. */
async function waitSend(hub: FakeHub): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (hub.calls.some((call) => call.startsWith('send:'))) return;
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  throw new Error('send не дошёл до хаба');
}

/**
 * Завершить прогон не позже потолка или краснеть с причиной. Именно здесь тест
 * краснеет на возврате интерактива: карточка висит без ответа, прогон не заканчивается.
 */
async function within<T>(p: Promise<T>, ms: number, why: string): Promise<T> {
  let timer: NodeJS.Timeout | null = null;
  try {
    return await Promise.race([
      p,
      new Promise<never>((_, reject) => { timer = setTimeout(() => { reject(new Error(`${why}: прогон не завершился за ${ms} мс`)); }, ms); }),
    ]);
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

const statusMsg = (sessionId: string, value: string): LiveMessage =>
  ({ type: 'status_changed', sessionId, status: value, lastMessage: null, messageCount: 0 });
const permissionMsg = (sessionId: string, requestId: string): LiveMessage =>
  ({ type: 'permission_request', sessionId, requestId, toolName: 'Bash', toolInput: { command: 'ls' } });

// ── контракт: «нужен человек» — код, а не карточка ──────────────────────────────

// Мутация (CLI-HL-4 c2): снять onInteractionRequired у контроллера раннера →
// permission_request идёт в PermissionQueue (карточка), ответа никто не даёт,
// терминального кадра нет — прогон не завершается, и тест краснеет на потолке 2 с.
// Проверено на копии дерева; в рабочем дереве мутации нет.
test('нет интерактива: permission_request → код 5 за ≤2 с, карточки и perm: нет', async () => {
  const h = makeHarness();
  const p = h.run(makeArgs());
  await waitSend(h.hub);
  // Сервер спросил разрешение и ждёт: ход в 'waiting' может стоять до серверного таймаута.
  h.hub.emit(statusMsg('c1', 'waiting'));
  h.hub.emit(permissionMsg('c1', 'r1'));

  const r = await within(p, FINISH_DEADLINE_MS, 'раннер ждёт ответа на разрешение');
  assert.equal(r.code, EXIT_NEEDS_HUMAN);
  assert.equal(r.envelope?.result, 'needs-human');

  // Ни одной строки диалога разрешения в stdout — карточки здесь не печатают.
  for (const card of CARD_STRINGS) {
    assert.ok(!h.out().includes(card), `stdout содержит строку интерактивной карточки: ${card}`);
  }
  // Терминальной разметки нет ни в одном потоке headless-прогона.
  assert.ok(!h.out().includes('\x1b'), 'в stdout headless-прогона появилась ANSI-последовательность');
  assert.ok(!h.errs().includes('\x1b'), 'в stderr headless-прогона появилась ANSI-последовательность');

  // Ход прерван: сервер не должен ждать ответа от ушедшего клиента.
  assert.ok(h.hub.calls.some((call) => call.startsWith('interrupt:')), 'раннер не прервал висящий ход');
  // RespondPermission не уходил ни на один запрос: headless ответить не может (R-CLI-HL-2).
  assert.ok(!h.hub.calls.some((call) => call.startsWith('perm:')), 'headless ответил на разрешение');
});

// ── тот же контракт на собранном пакете (process-level) ──────────────────────────

const DIST_INDEX = path.resolve(import.meta.dirname, '..', 'dist', 'index.js');

/** dist обязан быть собран: тот же порядок шагов, что в .github/workflows/cli.yml (build → test). */
function requireBuilt(): void {
  if (!existsSync(DIST_INDEX)) {
    throw new Error('dist/index.js не собран — npm run build перед тестом (тот же порядок, что в CI-джобе CLI)');
  }
}

// Без профиля: авторизация отвечает кодом, а не приглашением входа — 4. Сетевого вызова
// здесь нет (resume без config не идёт на сервер), поэтому прогон не зависит от стенда.
// Временные HOME/XDG закрывают и чужой профиль: реальный ~/.config/aih процесса не виден.
test('run --json без профиля: код 4, stdout пуст, stderr без ANSI', () => {
  requireBuilt();
  const dir = mkdtempSync(path.join(os.tmpdir(), 'aih-no-interactive-auth-'));
  try {
    const res = spawnSync(process.execPath, [DIST_INDEX, 'run', '--json', 'x'], {
      encoding: 'utf8',
      env: { ...process.env, HOME: dir, XDG_CONFIG_HOME: dir, LOCALAPPDATA: dir },
      timeout: 20_000,
    });
    assert.equal(res.status, 4, res.stderr);
    // Ни строки в stdout: отказа нет ни в --json-строке, ни в тексте.
    assert.equal(res.stdout, '');
    // Понятная строка о профиле — в stderr и без escape-последовательностей.
    assert.ok(res.stderr.includes('Профиль'), `stderr не сказал про профиль: ${res.stderr}`);
    assert.ok(!res.stderr.includes('\x1b'), 'в stderr без терминала появилась ANSI-последовательность');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Справка обязана знать headless-путь: и форму запуска, и машинный флаг. Её полное
// описание — в README; здесь держится только то, что справка не разошлась с флагами args.ts.
test('--help: справка знает headless — run и --json в выводе', () => {
  requireBuilt();
  const res = spawnSync(process.execPath, [DIST_INDEX, '--help'], { encoding: 'utf8', timeout: 20_000 });
  assert.equal(res.status, 0, res.stderr);
  assert.ok(res.stdout.includes('run'), 'в --help нет формы запуска aih run');
  assert.ok(res.stdout.includes('--json'), 'в --help нет флага --json');
  // Граница --timeout и смысл кода 5 — в справке, а не только в README.
  assert.ok(res.stdout.includes('2147483'), 'в --help нет верхней границы --timeout');
  assert.ok(res.stdout.includes('нужен человек'), 'в --help нет смысла кода 5');
});

// ── контракт запуска: чужой адрес и пустой запрос ────────────────────────────────

/** Каталог профиля с заданными файлами: тот же временный HOME/XDG, что в тесте без профиля. */
function makeProfileDir(files: Record<string, string>): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'aih-profile-'));
  const cfgDir = path.join(dir, 'aih');
  mkdirSync(cfgDir, { recursive: true });
  for (const [name, body] of Object.entries(files)) writeFileSync(path.join(cfgDir, name), body);
  return dir;
}

/** Тот же запуск собранного пакета на временном профиле. */
function runCli(argv: string[], home: string) {
  return spawnSync(process.execPath, [DIST_INDEX, ...argv], {
    encoding: 'utf8',
    env: { ...process.env, HOME: home, XDG_CONFIG_HOME: home, LOCALAPPDATA: home },
    timeout: 20_000,
  });
}

const PROFILE_FILES = {
  'config.json': JSON.stringify({ serverUrl: 'http://127.0.0.1:9', username: 'u' }),
  'credentials.json': JSON.stringify({
    token: 'Т', expiresAt: '2099-01-01T00:00:00Z', serverUrl: 'http://127.0.0.1:9', username: 'u',
  }),
};

// Явный --server не молча подменяется адресом сохранённого профиля и не получает токен
// чужого профиля: сверка — до всякого сетевого вызова. Без этой правки здесь был бы
// «Нет связи с сервером http://127.0.0.1:9» — то есть прогон пошёл бы на сеть профиля,
// а про запрос человека ничего не было бы сказано.
test('run --server чужого профиля: понятный отказ до сети', () => {
  requireBuilt();
  const dir = makeProfileDir(PROFILE_FILES);
  try {
    const res = runCli(['run', 'привет', '--server', 'http://127.0.0.1:8'], dir);
    assert.equal(res.status, 2, res.stderr);
    assert.ok(res.stderr.includes('не совпадает'), `stderr не назвал подменённый адрес: ${res.stderr}`);
    assert.ok(res.stderr.includes('http://127.0.0.1:8'), `в отказе нет адреса флага: ${res.stderr}`);
    assert.ok(!res.stderr.includes('Нет связи'), `прогон всё же пошёл на сеть: ${res.stderr}`);
    assert.ok(!res.stderr.includes('\x1b'), 'в stderr появилась ANSI-последовательность');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Явный «run» без текста — отказ разбора: ни профиля, ни сети, ни чата (прежде он уходил
// в интерактивный путь, который на не-TTY ещё и успевал создать чат до своего отказа).
test('run без текста: отказ использования, stdout пуст', () => {
  requireBuilt();
  const dir = mkdtempSync(path.join(os.tmpdir(), 'aih-no-text-'));
  try {
    const res = runCli(['run', '--json'], dir);
    assert.equal(res.status, 2, res.stderr);
    assert.ok(res.stderr.includes('Использование:'), `нет строки использования: ${res.stderr}`);
    assert.equal(res.stdout, '');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Сбой чтения профиля — общий код 1 (он вне таблицы кодов headless: это не исход хода),
// строка — одна и без escape-последовательностей: её пишет тот же путь, что и raw-исключения.
test('повреждённый профиль: код 1, stderr без ANSI', () => {
  requireBuilt();
  const dir = makeProfileDir({ 'config.json': '{' });
  try {
    const res = runCli(['run', 'привет'], dir);
    assert.equal(res.status, 1, `stdout=${res.stdout} stderr=${res.stderr}`);
    assert.ok(res.stderr.startsWith('! '), `нет строки отказа: ${res.stderr}`);
    assert.ok(!res.stderr.includes('\x1b'), 'в stderr появилась ANSI-последовательность');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
