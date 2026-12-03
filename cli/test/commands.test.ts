// Каркас S1: границы argv и санитизации вывода.
// S2: единый реестр команд и его контракты — точные пути и тела REST, выбор контекста и
// его гонка, неизвестный исход создания, пустые списки и серверные отказы, поведение
// подсказки (префикс, Tab, Enter, Esc) и то, что вывод не исполняет ANSI/OSC.

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import type { Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';

import { ArgumentError, DEFAULT_SERVER_URL, normalizeServerUrl, parseArgs } from '../src/args.ts';
import { ApiClient, type FetchImpl } from '../src/api/client.ts';
import type { SessionDto } from '../src/api/types.ts';
import { ConfigStore } from '../src/config.ts';
import type { LiveMessage, PendingMessage } from '../src/protocol/serverMessages.ts';
import { isStoredMessageArray } from '../src/protocol/storedMessages.ts';
import { profilePaths } from '../src/paths.ts';
import {
  type CommandContext, type CommandRegistry, type HelpState, type ListChoice, type NewChatSelection, availableSpecs, chatLine, completionInput, createCommandRegistry,
  ContextStore, filterByPrefix, formatCommandLines, formatHelpLines, helpLines, isCommandAvailable, openListPicker,
  openQueuePicker, personaLine, PERSONAL_LABEL, projectChoiceLine, reportCommandError,
} from '../src/terminal/commands.ts';
import { type ContextFacts, formatContextLine } from '../src/terminal/context-line.ts';
import { cellWidth, truncateToCells } from '../src/tui/cells.ts';
import { printStartupBanner, STARTUP_HINT } from '../src/terminal/greeting.ts';
import { lineIntent, releaseRawMode, ReplTerminal, startRepl } from '../src/terminal/repl.ts';
import { sanitizeForTerminal, TerminalRenderer } from '../src/terminal/renderer.ts';
import { ChatSessionController, type LiveSession } from '../src/session/controller.ts';
import { FakeHub } from './helpers/fake-hub.ts';

/** Пункт каталога моделей (форма GET /api/models). */
const MODELS = [{ value: 'opus', displayName: 'Opus 4.5' }, { value: 'sonnet', displayName: null }];

/** Чат с настройками — тот же Session, что отдаёт список чатов или ответ смены. */
function chatWithSettings(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 's1', name: 'Чат с настройками', projectId: 'p1', status: 'active', updatedAt: '2026-12-01T10:00:00Z',
    model: 'sonnet', mode: 'acceptEdits', personaId: 'per1', ...over,
  };
}

test('CLI-W2-2 c1: /new с флагами — тело создания с personaId/model/mode; номер резолвится по списку контекста', async () => {
  const { fetch, calls } = makeFetch([
    { match: /\/api\/projects$/, method: 'GET', body: PROJECTS },
    { match: /\/api\/personas\?scope=context&projectId=p1/, method: 'GET', body: PERSONAS },
    { match: /\/api\/projects\/p1\/sessions$/, method: 'POST', body: chatWithSettings({ id: 'n1', name: 'Мой чат', personaId: 'per1', model: 'opus', mode: 'plan' }) },
    { match: /\/api\/projects\/p1\/sessions\/n1\/history$/, method: 'GET', body: [] },
    { match: /\/api\/chats$/, method: 'POST', body: { id: 'n2', name: null, projectId: null, status: 'starting', model: 'sonnet', mode: 'acceptEdits', personaId: 'per2' } },
    { match: /\/api\/chats\/n2\/history$/, method: 'GET', body: [] },
  ]);
  const registry = createCommandRegistry();
  const { c, out } = makeCtx(fetch);
  const run = quietRunner(registry, c);

  await run('/use', ['1']);
  await run('/new', ['Мой', 'чат', '--persona', '1', '--model', 'opus', '--mode', 'plan']);
  // Номер собеседника — по списку текущего контекста (тот же быстрый путь, что /talk).
  assert.equal(calls[1]!.url, 'http://srv.test/api/personas?scope=context&projectId=p1', 'номер персоны не разрешён списком контекста');
  assert.equal(calls[2]!.method, 'POST');
  assert.equal(calls[2]!.url, 'http://srv.test/api/projects/p1/sessions', 'не та ручка создания проектного чата');
  assert.deepEqual(calls[2]!.body, { mode: 'plan', name: 'Мой чат', personaId: 'per1', model: 'opus' }, 'имя не перебито флагами или флаги не вошли в тело');
  for (const key of FORBIDDEN_CREATE_KEYS) assert.ok(!(key in (calls[2]!.body as object)), `в теле POST есть ${key}`);

  // Личный путь: id берётся как дан (списка не было), mode без флага — прежний умолчание.
  // (calls[3] — GET истории созданного проектного чата: он относится к первому /new.)
  await run('/use', ['0']);
  await run('/new', ['--persona', 'per2', '--model', 'sonnet']);
  assert.equal(calls[4]!.method, 'POST');
  assert.equal(calls[4]!.url, 'http://srv.test/api/chats', 'не та ручка создания чата вне проекта');
  assert.deepEqual(calls[4]!.body, { mode: 'acceptEdits', personaId: 'per2', model: 'sonnet' }, 'имени нет в теле — оно и не было названо');

  // Отказ разбора — строка использования, до всякого запроса: опечатка в флаге не съедает
  // имя чата и не делает второй попытки на сервере.
  const before = calls.length;
  await run('/new', ['чат', '--mode', 'turbo']);
  await run('/new', ['чат', '--model']);
  assert.equal(calls.length, before, 'отказанный аргумент дошёл до сервера');
  assert.match(out(), /Неизвестный режим «turbo»/);
  assert.match(out(), /Флаг --model требует значение/);
});

test('CLI-W2-2 c1: /model, /persona и /mode меняются одной сменой; путь — по типу чата', async () => {
  const PROJECT = chatWithSettings();
  const PERSONAL = chatWithSettings({ id: 'c1', name: 'Личный', projectId: null, model: null, personaId: null, mode: 'default' });
  const { fetch, calls } = makeFetch([
    { match: /\/api\/projects$/, method: 'GET', body: PROJECTS },
    { match: /\/api\/projects\/p1\/sessions$/, method: 'GET', body: [PROJECT] },
    { match: /\/api\/projects\/p1\/sessions\/s1$/, method: 'PUT', body: { ...PROJECT, model: 'opus' } },
    { match: /\/api\/projects\/p1\/sessions\/s1\/persona$/, method: 'POST', body: { ...PROJECT, personaId: 'per2' } },
    { match: /\/api\/projects\/p1\/sessions\/s1\/history$/, method: 'GET', body: [] },
    { match: /\/api\/chats$/, method: 'GET', body: [PERSONAL] },
    { match: /\/api\/chats\/c1$/, method: 'PUT', body: { ...PERSONAL, model: 'opus' } },
    { match: /\/api\/chats\/c1\/persona$/, method: 'POST', body: { ...PERSONAL, personaId: 'per2' } },
    { match: /\/api\/chats\/c1\/history$/, method: 'GET', body: [] },
    { match: /\/api\/chats\/s1\/mode$/, method: 'PUT', body: { ...PROJECT, mode: 'plan' } },
    { match: /\/api\/models$/, method: 'GET', body: { models: MODELS } },
    { match: /\/api\/personas\?scope=context&projectId=p1/, method: 'GET', body: PERSONAS },
    { match: /\/api\/personas\?scope=context$/, method: 'GET', body: PERSONAS },
  ]);
  const registry = createCommandRegistry();
  const { c, out } = makeCtx(fetch);
  const run = quietRunner(registry, c);

  await run('/use', ['1']);
  await run('/open', ['1']);
  const callsOfSettings = calls.length;

  // Номер модели — по каталогу сервера (своего списка CLI не держит), затем ровно одна
  // PUT проектной сессии: правки чата вне проекта живут на /chats/{id}, здесь — нет.
  await run('/model', ['1']);
  assert.equal(calls[callsOfSettings]!.url, 'http://srv.test/api/models', 'варианты модели не взяты из каталога сервера');
  assert.equal(calls[callsOfSettings + 1]!.method, 'PUT');
  assert.equal(calls[callsOfSettings + 1]!.url, 'http://srv.test/api/projects/p1/sessions/s1', 'не та ручка смены модели проектной сессии');
  assert.deepEqual(calls[callsOfSettings + 1]!.body, { model: 'opus' }, 'в теле смены модели есть лишнее');
  assert.equal(c.ctx.current.chat?.model, 'opus', 'ответ смены не применился к выбранному чату');

  // Номер собеседника — по списку контекста; тело — с явным agentName:null (не .md-агент).
  await run('/persona', ['2']);
  assert.equal(calls[callsOfSettings + 2]!.url, 'http://srv.test/api/personas?scope=context&projectId=p1');
  assert.equal(calls[callsOfSettings + 3]!.url, 'http://srv.test/api/projects/p1/sessions/s1/persona', 'не та ручка смены собеседника проектной сессии');
  assert.deepEqual(calls[callsOfSettings + 3]!.body, { personaId: 'per2', agentName: null });
  assert.equal(c.ctx.current.chat?.personaId, 'per2', 'ответ смены собеседника не применился');

  // Режим прав — общий путь для чата любого типа (ChatsController.SetMode резолвит
  // владельца через проект; своей ручки режима у SessionsController нет).
  await run('/mode', ['plan']);
  assert.equal(calls[callsOfSettings + 4]!.method, 'PUT');
  assert.equal(calls[callsOfSettings + 4]!.url, 'http://srv.test/api/chats/s1/mode', 'не та ручка смены режима');
  assert.deepEqual(calls[callsOfSettings + 4]!.body, { mode: 'plan' });
  assert.equal(c.ctx.current.chat?.mode, 'plan', 'ответ смены режима не применился');

  // Неизвестный режим — строка с допустимыми токенами, без запроса: их список и есть
  // правило (api/types.ts: SESSION_MODES).
  const afterSettings = calls.length;
  await run('/mode', ['turbo']);
  assert.equal(calls.length, afterSettings, 'неизвестный режим ушёл на сервер');
  assert.match(out(), /Неизвестный режим «turbo»\. Допустимые: default\/acceptEdits\/plan\/auto\/dontAsk\/bypass/);

  // Личный чат: те же команды — свои ручки.
  await run('/use', ['0']);
  await run('/open', ['1']);
  const personalFrom = calls.length;
  await run('/model', ['opus']);
  assert.equal(calls[personalFrom]!.method, 'PUT');
  assert.equal(calls[personalFrom]!.url, 'http://srv.test/api/chats/c1', 'не та ручка смены модели чата вне проекта');
  await run('/persona', ['1']);
  assert.equal(calls[personalFrom + 2]!.url, 'http://srv.test/api/chats/c1/persona', 'не та ручка смены собеседника чата вне проекта');
});

test('CLI-W2-2 c1: без аргумента — текущее и варианты; режима не спрашивают ни у кого', async () => {
  const PROJECT = chatWithSettings();
  const { fetch, calls } = makeFetch([
    { match: /\/api\/projects$/, method: 'GET', body: PROJECTS },
    { match: /\/api\/projects\/p1\/sessions$/, method: 'GET', body: [PROJECT] },
    { match: /\/api\/projects\/p1\/sessions\/s1\/history$/, method: 'GET', body: [] },
    { match: /\/api\/models$/, method: 'GET', body: { models: MODELS } },
    { match: /\/api\/personas\?scope=context&projectId=p1/, method: 'GET', body: PERSONAS },
  ]);
  const registry = createCommandRegistry();
  const { c, out } = makeCtx(fetch);
  const run = quietRunner(registry, c);
  await run('/use', ['1']);
  await run('/open', ['1']);
  const opened = calls.length;

  // Режим известен из DTO чата: его список — локальные wire-токены, сетевого вызова нет.
  await run('/mode');
  assert.equal(calls.length, opened, '/mode сделал сетевой вызов');
  assert.match(out(), /Режим прав · acceptEdits/);
  for (const mode of ['default', 'acceptEdits', 'plan', 'auto', 'dontAsk', 'bypass']) {
    assert.ok(out().includes(mode), `в списке нет режима ${mode}`);
  }
  assert.match(out(), /acceptEdits · сейчас/);

  await run('/model');
  assert.equal(calls[opened]!.url, 'http://srv.test/api/models');
  assert.match(out(), /Модель чата · sonnet/);
  assert.match(out(), /opus · Opus 4\.5/);
  assert.match(out(), /sonnet · сейчас/, 'текущее не отмечено в вариантах');

  // Текущий собеседник — id в строке «сейчас» и имя в списке вариантов: id в каждой
  // строке списка не нужен (тот же порядок, что у /personas).
  await run('/persona');
  assert.match(out(), /Собеседник чата · per1/);
  assert.ok(out().includes('Софья'), 'варианты персон не показаны');
  assert.match(out(), /Софья · sofya · проект · сейчас/, 'текущий собеседник не отмечен в вариантах');
  assert.match(out(), /Назначить: \/persona <n\|id>/);
});

test('Хвосты финала W2: currentSettings сливает по полям — живой режим жив, собеседник из DTO, когда его живой канал не знает', async () => {
  // Состояние дефекта: чат открыт без собеседника; режим живой канал узнал из кадра
  // session_started (тот кадр собеседника на wire не несёт вовсе), а собеседник появился
  // в DTO этого же чата (смена на сервере, контекст перечитан). Целиком живой объект
  // дал бы «неизвестно», хотя TUI эту персону показывает.
  const CHAT: SessionDto = {
    id: 's1', name: 'Чат с настройками', projectId: 'p1', status: 'active', updatedAt: '2026-12-01T10:00:00Z',
    model: 'sonnet', mode: 'acceptEdits', personaId: null,
  };
  const { c, controller, hub, out } = makeLiveHarness([
    { match: /\/api\/projects$/, method: 'GET', body: PROJECTS },
    { match: /\/api\/projects\/p1\/sessions$/, method: 'GET', body: [CHAT] },
    { match: /\/api\/projects\/p1\/sessions\/s1\/history$/, method: 'GET', body: [] },
    { match: /\/api\/personas\?scope=context&projectId=p1/, method: 'GET', body: PERSONAS },
  ]);
  const registry = createCommandRegistry();
  const run = quietRunner(registry, c);
  await run('/use', ['1']);
  await run('/open', ['1']);
  // Живой кадр идущего хода: режим факт сервера; собеседника этот кадр не несёт вовсе.
  hub.emit({
    type: 'session_started', sessionId: 's1', claudeSessionId: 'cs-1', isResume: false,
    model: 'opus', mode: 'plan', cwd: null, toolCount: 0, mcpServers: null, provider: 'claude', capabilities: null, turnWorktree: null,
  });
  // Собеседник — в DTO этого же чата: ответ смены пришёл с другой стороны, контекст перечитан.
  c.ctx.apply(c.ctx.nextGeneration(), { chat: { ...CHAT, personaId: 'per1' } });

  await run('/persona');
  assert.match(out(), /Собеседник чата · per1/, 'собеседник из DTO не показан');
  assert.match(out(), /Софья · sofya · проект · сейчас/, 'текущий собеседник не отмечен в вариантах');
  assert.ok(!out().includes('неизвестно'), 'живой объект целиком скрыл собеседника из DTO');

  // Живое поле остаётся живым: режим из session_started не подменяется DTO.
  await run('/mode');
  assert.match(out(), /Режим прав · plan/, 'живой режим не показан');
  assert.match(out(), /plan · сейчас/, 'живой режим не отмечен в вариантах');
  assert.equal(controller.settings?.()?.mode, 'plan', 'живой режим не тот, что сказал ход');
});

test('CLI-W2-2 c3: отказ смены не меняет текущий выбор, не повторяет запрос и не становится rejection', async () => {
  const PROJECT = chatWithSettings();
  let puts = 0;
  const impl: FetchImpl = async (input, init) => {
    const method = (init?.method ?? 'GET').toUpperCase();
    if (method === 'PUT') {
      puts += 1;
      return jsonResponse({ error: 'Действие доступно только владельцу чата', code: 'owner_settings' }, 403);
    }
    if (String(input).endsWith('/api/projects/p1/sessions/s1/history')) return jsonResponse([]);
    if (String(input).endsWith('/api/projects/p1/sessions')) return jsonResponse([PROJECT]);
    if (String(input).endsWith('/api/projects')) return jsonResponse(PROJECTS);
    return jsonResponse([]);
  };
  const registry = createCommandRegistry();
  const { c, errs } = makeCtx(impl);
  const run = quietRunner(registry, c);
  await run('/use', ['1']);
  await run('/open', ['1']);
  await run('/mode', ['bypass']);
  assert.equal(puts, 1, 'отказанный PUT повторился сам');
  // Текст отказа — у сервера, в stderr (тот же путь reportCommandError, что у /new);
  // локального обхода прав нет: текущий выбор остаётся прежним.
  assert.ok(errs().includes('только владельцу чата'), 'текст отказа не взят у сервера');
  assert.equal(c.ctx.current.chat?.mode, 'acceptEdits', 'отказ изменил текущий выбор');
  // Отказ снимает guard: следующая попытка возможна — её делает только человек.
  await run('/mode', ['plan']);
  assert.equal(puts, 2, 'после отказа смена была невозможна навсегда');
});

test('CLI-W2-2 c4: две смены настроек одного чата — один запрос и понятный отказ второму', async () => {
  const PROJECT = chatWithSettings();
  // Гейт — само ожидание, а не один Response: тело ответа читается один раз, и вторая
  // смена получила бы «пустой ответ» вместо ответа (fixture, не код).
  let releasePut: () => void = () => {};
  const putGate = new Promise<void>((resolve) => { releasePut = resolve; });
  const puts: { url: string; body: unknown }[] = [];
  const impl: FetchImpl = async (input, init) => {
    const method = (init?.method ?? 'GET').toUpperCase();
    const url = String(input);
    if (method === 'PUT') {
      const raw = init?.body;
      puts.push({ url, body: typeof raw === 'string' ? JSON.parse(raw) : undefined });
      await putGate;
      return jsonResponse({ ...PROJECT, mode: 'plan' });
    }
    if (url.endsWith('/api/projects/p1/sessions/s1/history')) return jsonResponse([]);
    if (url.endsWith('/api/projects/p1/sessions')) return jsonResponse([PROJECT]);
    if (url.endsWith('/api/projects')) return jsonResponse(PROJECTS);
    return jsonResponse([]);
  };
  const registry = createCommandRegistry();
  const { c, out, errs } = makeCtx(impl);
  const run = quietRunner(registry, c);
  await run('/use', ['1']);
  await run('/open', ['1']);

  const modeSpec = registry.find((spec) => spec.name === '/mode')!;
  const first = modeSpec.run(c, ['plan']);
  await settle();
  // Вторая попытка — пока первая в полёте: она отбивается до fetch (второго PUT нет)
  // и говорится строкой отказа, а не молчанием.
  await modeSpec.run(c, ['bypass']);
  assert.equal(puts.length, 1, 'вторая смена тоже ушла на сервер');
  assert.match(errs(), /Смена настроек этого чата уже выполняется/);
  assert.ok(out().includes('Чат с настройками'), 'отказ второй смены убрал открытый чат из вывода');

  releasePut();
  await first;
  assert.deepEqual(puts[0]!.body, { mode: 'plan' });
  assert.equal(c.ctx.current.chat?.mode, 'plan', 'ответ первой смены не применился');

  // После конца — новая смена возможна: guard снят и успехом, и отказом.
  await modeSpec.run(c, ['auto']);
  assert.equal(puts.length, 2, 'после завершённой смены guard не снялся');
});

test('CLI-W2-2 c4: поздний ответ смены не перетирает более поздний выбор чата', async () => {
  const FIRST = chatWithSettings();
  const SECOND = chatWithSettings({ id: 's2', name: 'Другой чат' });
  let releasePut: (response: Response) => void = () => {};
  const putGate = new Promise<Response>((resolve) => { releasePut = resolve; });
  const impl: FetchImpl = async (input, init) => {
    const method = (init?.method ?? 'GET').toUpperCase();
    const url = String(input);
    if (method === 'PUT') return await putGate;
    if (url.includes('/history')) return jsonResponse([]);
    if (url.endsWith('/api/projects/p1/sessions')) return jsonResponse([FIRST, SECOND]);
    if (url.endsWith('/api/projects')) return jsonResponse(PROJECTS);
    return jsonResponse([]);
  };
  const registry = createCommandRegistry();
  const { c } = makeCtx(impl);
  const run = quietRunner(registry, c);
  await run('/use', ['1']);
  await run('/open', ['1']);

  const modelSpec = registry.find((spec) => spec.name === '/model')!;
  const inFlight = modelSpec.run(c, ['opus']);
  await settle();
  // Пока смена в полёте, человек открыл другой чат: он и есть последний выбор.
  await run('/open', ['2']);
  assert.equal(c.ctx.current.chat?.id, 's2');

  releasePut(jsonResponse({ ...FIRST, model: 'opus' }));
  await inFlight;
  assert.equal(c.ctx.current.chat?.id, 's2', 'устаревший ответ смены перетёр новый чат');
  assert.notEqual(c.ctx.current.chat?.model, 'opus', 'ответ старого чата вошёл в новый выбор');
});

test('args: --help/-h/help и версия', () => {
  assert.deepEqual(parseArgs(['--help']), { kind: 'help' });
  assert.deepEqual(parseArgs(['-h']), { kind: 'help' });
  assert.deepEqual(parseArgs(['help']), { kind: 'help' });
  assert.deepEqual(parseArgs(['--version']), { kind: 'version' });
});

// Общий снимок «run без настроек» — форма, которую сохраняют все ветки запуска.
const PLAIN_RUN = { kind: 'run', serverUrl: null, projectId: null, personaId: null, text: null, json: false, quiet: false, timeoutSec: null, mode: null, model: null };

test('args: пустые argv — обычный запуск, login/logout — свои команды', () => {
  assert.deepEqual(parseArgs([]), PLAIN_RUN);
  assert.deepEqual(parseArgs(['login']), { kind: 'login', serverUrl: null });
  assert.deepEqual(parseArgs(['logout']), { kind: 'logout' });
});

test('args: --server нормализуется, чужой протокол и висящий флаг — ArgumentError', () => {
  assert.deepEqual(parseArgs(['login', '--server', 'https://home.test/']), { kind: 'login', serverUrl: 'https://home.test' });
  assert.equal(normalizeServerUrl('http://a.test///'), 'http://a.test');
  assert.throws(() => normalizeServerUrl('ftp://a.test'), ArgumentError);
  assert.throws(() => normalizeServerUrl('не url'), ArgumentError);
  assert.throws(() => parseArgs(['login', '--server']), ArgumentError);
  assert.throws(() => parseArgs(['logout', '--server', 'http://a.test']), ArgumentError);
  // Не-флаговое первое слово больше не «неизвестная команда»: это positional-текст (args-headless).
  assert.deepEqual(parseArgs(['чаты']), { ...PLAIN_RUN, text: 'чаты' });
});

test('args: ключ профиля канонический — один адрес через origin', () => {
  // Регистр хоста, путь, userinfo и порт по умолчанию не делают из одного адреса второй профиль.
  assert.equal(normalizeServerUrl('http://LocalHost:5000'), 'http://localhost:5000');
  assert.equal(normalizeServerUrl('http://a.test/proxy/'), 'http://a.test');
  assert.equal(normalizeServerUrl('http://user:pass@a.test:80/'), 'http://a.test');
  assert.equal(normalizeServerUrl('https://Home.Test:443'), 'https://home.test');
  // Канонизация идемпотентна: повторный прогон по каноническому ключу его не меняет.
  assert.equal(normalizeServerUrl(normalizeServerUrl('http://a.test///')), 'http://a.test');
  // Тот же адрес, записанный по-разному, — один ключ: флаг и сохранённый профиль совпадают.
  assert.equal(normalizeServerUrl('http://LOCALHOST:5000/app/'), DEFAULT_SERVER_URL);
  // Форма без слова run: явный «run» без текста — отказ разбора (его держит args-headless).
  assert.deepEqual(parseArgs(['--server', 'http://LOCALHOST:5000/app/']), {
    ...PLAIN_RUN, serverUrl: DEFAULT_SERVER_URL,
  });
});

test('args: пароль и JWT не имеют места в argv — ни флага, ни поля для них', () => {
  // Скрытый prompt и тело POST живут в auth.ts; args.ts знает только команды и --server.
  assert.throws(() => parseArgs(['login', '--password', 'секрет']), ArgumentError);
  assert.throws(() => parseArgs(['login', '--token', 'jwt']), ArgumentError);
  assert.throws(() => parseArgs(['run', '-p', 'секрет']), ArgumentError);
  assert.equal(DEFAULT_SERVER_URL, 'http://localhost:5000');
});

test('args: флаги выбора контекста берут id, не текст и не настройки', () => {
  assert.deepEqual(parseArgs(['--project', 'p1', '--persona', 'per1']), {
    ...PLAIN_RUN, projectId: 'p1', personaId: 'per1',
  });
  assert.deepEqual(parseArgs(['--server', 'http://a.test', '--persona', 'per1']), {
    ...PLAIN_RUN, serverUrl: 'http://a.test', personaId: 'per1',
  });
  // Флаг без значения и неизвестный флаг — тот же отказ, что в S1 (--model теперь легален: args-headless).
  assert.throws(() => parseArgs(['--project']), ArgumentError);
  assert.throws(() => parseArgs(['--persona', '']), ArgumentError);
  assert.throws(() => parseArgs(['--private']), ArgumentError);
  // '--chat' больше не флаг контекста (решение 03.12): тот же штатный неизвестный флаг.
  assert.throws(() => parseArgs(['--chat', 'c1']), ArgumentError);
});

test('renderer: ANSI/OSC/DCS вырезаются, текст и перевод строк остаются', () => {
  assert.equal(sanitizeForTerminal('\x1b[31mкрасный\x1b[0m текст'), 'красный текст');
  assert.equal(sanitizeForTerminal('\x1b]0;заголовок\x07метка'), 'метка');
  assert.equal(sanitizeForTerminal('\x1b]52;c;YQ==\x1b\\буфер'), 'буфер');
  assert.equal(sanitizeForTerminal('\x1bP1;данные\x1b\\остаток'), 'остаток');
  assert.equal(sanitizeForTerminal('строка\nвторая\tтаб'), 'строка\nвторая\tтаб');
  assert.equal(sanitizeForTerminal('x\x00y\x0bz\x1f\x7fw'), 'xyzw');
  // Одиночный ESC без последовательности не остаётся в выводе.
  assert.equal(sanitizeForTerminal('a\x1bb'), 'ab');
});

// --- фикстуры и помощники S2 ---

const PROJECTS = [
  { id: 'p1', name: 'AI Home', sessionCount: 2 },
  { id: 'p2', name: 'Домашняя инфраструктура', sessionCount: 0 },
];
const PROJECT_SESSIONS = [{ id: 's1', name: 'Макет терминала', projectId: 'p1', status: 'active', updatedAt: '2026-11-25T10:00:00Z' }];
const PERSONAL_CHATS = [{ id: 'c1', name: 'Планы на неделю', projectId: null, status: 'active', updatedAt: '2026-11-25T09:00:00Z' }];
const PERSONAS = [{ id: 'per1', name: 'Софья', handle: 'sofya', projectId: 'p1' }, { id: 'per2', name: 'Алиса', handle: 'alisa' }];

/**
 * Чего в теле POST создания быть не должно: приватность, resume и .md-агента выбирает
 * или не принимает этот путь (§4.4). model и mode здесь с CLI-W2-2: их человек просит
 * явно (--model/--mode), и отсутствие флага проверяется другим тестом — тело без них
 * остаётся { mode: 'acceptEdits', name? }.
 */
const FORBIDDEN_CREATE_KEYS = ['private', 'resumeSessionId', 'agentName', 'effort'];

type Call = { method: string; url: string; body: Record<string, unknown> | undefined };
type Rule = { match: RegExp; method?: string; status?: number; body?: unknown };

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json' } });
}

function makeFetch(rules: Rule[]): { fetch: FetchImpl; calls: Call[] } {
  const calls: Call[] = [];
  const impl: FetchImpl = async (input, init) => {
    const url = String(input);
    const method = (init?.method ?? 'GET').toUpperCase();
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : undefined;
    calls.push({ method, url, body });
    const rule = rules.find((r) => r.match.test(url) && (r.method === undefined || r.method === method));
    return jsonResponse(rule?.body ?? [], rule?.status ?? 200);
  };
  return { fetch: impl, calls };
}

function makeRenderer(): { renderer: TerminalRenderer; out: () => string; errs: () => string } {
  const outLines: string[] = [];
  const errLines: string[] = [];
  const to = { write: (chunk: string) => { outLines.push(String(chunk)); } } as unknown as Writable;
  const te = { write: (chunk: string) => { errLines.push(String(chunk)); } } as unknown as Writable;
  const renderer = new TerminalRenderer(to, te);
  return { renderer, out: () => outLines.join(''), errs: () => errLines.join('') };
}

function makeCtx(fetchImpl: FetchImpl): { c: CommandContext; ctx: ContextStore; out: () => string; errs: () => string } {
  const { renderer, out, errs } = makeRenderer();
  const ctx = new ContextStore();
  const c: CommandContext = { api: new ApiClient('http://srv.test', fetchImpl), token: 'Т', ctx, renderer };
  return { c, ctx, out, errs };
}

/**
 * Живой контроллер поверх тех же фикстур: /queue и /restore читают настоящий снимок.
 * rules — необязательные стабы fetch: путь /open по id требует GET чата и его history.
 */
function makeLiveHarness(rules: Rule[] = [{ match: /.*/, body: [] }]): {
  c: CommandContext; controller: ChatSessionController; hub: FakeHub; out: () => string; errs: () => string;
} {
  const { fetch } = makeFetch(rules);
  const { renderer, out, errs } = makeRenderer();
  const hub = new FakeHub();
  const api = new ApiClient('http://srv.test', fetch);
  const controller = new ChatSessionController({ api, token: 'Т', hub, renderer });
  const c: CommandContext = { api, token: 'Т', ctx: new ContextStore(), renderer, session: controller };
  return { c, controller, hub, out, errs };
}

/** Элемент снимка очереди — та же форма, что даёт парсер pending_messages. */
function queuedItem(id: string, text: string, senderChatName: string | null = null): PendingMessage {
  return {
    id, text, senderPersonaId: null, senderOrigin: null, enqueuedAt: '2026-11-27T10:00:00Z',
    senderChatName, kind: 'user', attachedPaths: null, mode: null, waitingForDevice: false, senderUserId: null,
  };
}

function runner(registry: CommandRegistry, c: CommandContext) {
  return async (name: string, args: string[] = []): Promise<void> => {
    const spec = registry.find((item) => item.name === name);
    if (spec === undefined) throw new Error(`в реестре нет команды ${name}`);
    await spec.run(c, args);
  };
}

/** Тот же путь отказа, что в index.ts: rejection ловит вызывающий и печатает renderer. */
function quietRunner(registry: CommandRegistry, c: CommandContext) {
  const run = runner(registry, c);
  return async (name: string, args: string[] = []): Promise<void> => {
    try {
      await run(name, args);
    } catch (err) {
      reportCommandError(c.renderer, err);
    }
  };
}

/** Дать событиям ввода и цепочкам промисов завершиться до следующей проверки. */
function settle(): Promise<void> {
  return new Promise((resolve) => { setImmediate(resolve); });
}

/**
 * Дождаться строки в выводе — а не паузы: «подождать settle()» держит тест на скорости
 * машины. Не дождёмся за потолок — false: тест краснеет сам, а не висит.
 */
function waitForLine(snapshot: () => string, needle: string, timeoutMs = 2_000): Promise<boolean> {
  return new Promise((resolve) => {
    const timer = setInterval(() => {
      if (snapshot().includes(needle)) { clearTimeout(timer); resolve(true); }
    }, 10);
    setTimeout(() => { clearInterval(timer); resolve(snapshot().includes(needle)); }, timeoutMs);
  });
}

/**
 * Дождаться клавишного события на вводе терминала — а не паузы: одиночный Esc
 * распознаётся только по истечении escapeCodeTimeout (repl.ts), и «подождать 60 мс»
 * держит тест на скорости машины, а не на самом событии. Не дождёмся за потолок —
 * false: тест краснеет сам, а не висит.
 */
function waitKey(input: PassThrough, name: string, timeoutMs = 2_000): Promise<boolean> {
  return new Promise((resolve) => {
    const finish = (ok: boolean): void => {
      clearTimeout(timer);
      input.removeListener('keypress', onKey);
      resolve(ok);
    };
    const onKey = (_str: string | undefined, key: { name?: string }): void => {
      if ((key?.name ?? '') === name) finish(true);
    };
    const timer = setTimeout(() => { finish(false); }, timeoutMs);
    input.on('keypress', onKey);
  });
}

/**
 * Прогнать REPL на переданных строках: одна строка = один клавишный жест.
 * \x1e в начале — набрать текст без выполнения, \r — Enter по текущему буферу,
 * \t — Tab, \x1b — Esc, \x1b[A/B — выбор в списке.
 * done() закрывает ввод (EOF) и возвращает код выхода; send() добавляет жёст позже —
 * так один прогон проверяет и состояние после каждого шага.
 */
function openRepl(
  c: CommandContext,
  registry: CommandRegistry,
  session?: LiveSession,
  interruptExitTimeoutMs?: number,
): { send: (line: string) => void; done: () => Promise<number> } {
  const input = new PassThrough();
  const result = startRepl(c.renderer, {
    registry,
    context: c,
    session,
    interruptExitTimeoutMs,
    onCommand: async (name, args) => {
      const spec = registry.find((item) => item.name === `/${name}`);
      if (spec === undefined) {
        c.renderer.error(`Неизвестная команда: /${name}`);
        return null;
      }
      try {
        await spec.run(c, args);
      } catch (err) {
        reportCommandError(c.renderer, err);
      }
      return null;
    },
    input,
  });
  return {
    send: (line: string) => { input.write(`${line}\n`); },
    done: async () => { input.end(); return await result; },
  };
}

async function driveRepl(lines: string[], c: CommandContext, registry: CommandRegistry): Promise<number> {
  const repl = openRepl(c, registry);
  for (const line of lines) repl.send(line);
  return await repl.done();
}

test('реестр: в нём есть каждая команда S2; /help и подсказка печатают одни описания', () => {
  const registry = createCommandRegistry();
  const names = registry.map((spec) => spec.name);
  for (const name of ['/projects', '/use', '/chats', '/open', '/new', '/personas', '/talk', '/history', '/help', '/quit']) {
    assert.ok(names.includes(name), `в реестре нет ${name}`);
  }
  const help = helpLines(registry, 'idle');
  const popup = formatCommandLines(registry);
  for (const spec of registry) {
    // Одна и та же запись реестра в обоих списках: расхождения описаний быть не может.
    assert.ok(help.some((line) => line.includes(`${spec.usage} `) && line.includes(spec.description)), `/help не печатает ${spec.name}`);
    assert.ok(popup.some((line) => line.includes(`${spec.usage} `) && line.includes(spec.description)), `подсказка не печатает ${spec.name}`);
  }
});

test('реестр: префикс оставляет только совпадения; дописывание даёт пробел только с аргументом', () => {
  const registry = createCommandRegistry();
  // '/p' находит и /persona (настройка открытого чата, CLI-W2-2): без контекста фильтр
  // читает только префикс — правило доступности к нему не применяется.
  assert.deepEqual(filterByPrefix(registry, '/p').map((spec) => spec.name), ['/projects', '/personas', '/persona']);
  assert.deepEqual(filterByPrefix(registry, '/pr').map((spec) => spec.name), ['/projects']);
  assert.equal(filterByPrefix(registry, '/zz').length, 0);
  // С аргументом — дописывание с пробелом (сразу продолжается ввод), без аргумента — без него.
  assert.equal(completionInput('/o', filterByPrefix(registry, '/o')[0]!), '/open ');
  assert.equal(completionInput('/qu', filterByPrefix(registry, '/qu')[0]!), '/quit');
});

test('S2 /c1: каталоги проектного пути — точные пути и тела создания', async () => {
  const { fetch, calls } = makeFetch([
    { match: /\/api\/projects$/, method: 'GET', body: PROJECTS },
    { match: /\/api\/projects\/p1\/sessions$/, method: 'GET', body: PROJECT_SESSIONS },
    { match: /\/api\/projects\/p1\/sessions$/, method: 'POST', body: { id: 'n1', name: 'Мой чат', projectId: 'p1', status: 'starting' } },
    { match: /\/api\/projects\/p1\/sessions\/n1\/history$/, method: 'GET', body: [] },
    { match: /\/api\/personas\?scope=context/, method: 'GET', body: PERSONAS },
    { match: /\/api\/personas\/per1\/chats$/, method: 'POST', body: { id: 'n2', name: 'Чат с Софьей', projectId: 'p1', status: 'starting' } },
    { match: /\/api\/projects\/p1\/sessions\/n2\/history$/, method: 'GET', body: [] },
  ]);
  const registry = createCommandRegistry();
  const { c, out } = makeCtx(fetch);
  const run = runner(registry, c);

  await run('/projects');
  assert.equal(calls[0]!.method, 'GET');
  assert.equal(calls[0]!.url, 'http://srv.test/api/projects');
  assert.match(out(), /1 {2}AI Home/);

  await run('/use', ['1']);
  assert.equal(calls[1]!.url, 'http://srv.test/api/projects');
  assert.match(out(), /Проект выбран: AI Home/);

  await run('/chats');
  assert.equal(calls[2]!.method, 'GET');
  assert.equal(calls[2]!.url, 'http://srv.test/api/projects/p1/sessions');

  await run('/new', ['Мой чат']);
  assert.equal(calls[3]!.method, 'POST');
  assert.equal(calls[3]!.url, 'http://srv.test/api/projects/p1/sessions');
  assert.deepEqual(calls[3]!.body, { mode: 'acceptEdits', name: 'Мой чат' });
  for (const key of FORBIDDEN_CREATE_KEYS) assert.ok(!(key in (calls[3]!.body as object)), `в теле POST есть ${key}`);
  // Открытый чат читается своей history-ручкой: проектный — через проект.
  assert.equal(calls[4]!.url, 'http://srv.test/api/projects/p1/sessions/n1/history');

  await run('/personas');
  assert.equal(calls[5]!.url, 'http://srv.test/api/personas?scope=context&projectId=p1');

  // Номер персоны резолвится по её списку: сначала GET персон текущего контекста,
  // затем ровно один POST создания.
  await run('/talk', ['1']);
  assert.equal(calls[6]!.url, 'http://srv.test/api/personas?scope=context&projectId=p1');
  assert.equal(calls[7]!.method, 'POST');
  assert.equal(calls[7]!.url, 'http://srv.test/api/personas/per1/chats');
  const talkBody = calls[7]!.body as Record<string, unknown>;
  assert.equal(talkBody.mode, 'acceptEdits');
  assert.equal(talkBody.projectId, 'p1');
  for (const key of FORBIDDEN_CREATE_KEYS) assert.ok(!(key in talkBody), `в теле POST есть ${key}`);
  assert.equal(calls[8]!.url, 'http://srv.test/api/projects/p1/sessions/n2/history');
});

test('S2 /c1: личный путь — /api/chats без проектной приставки', async () => {
  const { fetch, calls } = makeFetch([
    { match: /\/api\/chats$/, method: 'GET', body: PERSONAL_CHATS },
    { match: /\/api\/chats$/, method: 'POST', body: { id: 'n3', name: 'Личный чат', projectId: null, status: 'starting' } },
    { match: /\/api\/chats\/n3\/history$/, method: 'GET', body: [] },
    { match: /\/api\/personas\?scope=context$/, method: 'GET', body: [PERSONAS[1]] },
  ]);
  const registry = createCommandRegistry();
  const { c, out } = makeCtx(fetch);
  const run = runner(registry, c);

  await run('/use', ['0']);
  assert.match(out(), /Контекст выбран: Личное/);
  assert.equal(c.ctx.current.projectId, null);

  await run('/chats');
  assert.equal(calls[0]!.method, 'GET');
  assert.equal(calls[0]!.url, 'http://srv.test/api/chats');

  await run('/new');
  assert.equal(calls[1]!.method, 'POST');
  assert.equal(calls[1]!.url, 'http://srv.test/api/chats');
  assert.deepEqual(calls[1]!.body, { mode: 'acceptEdits' });
  assert.equal(calls[2]!.url, 'http://srv.test/api/chats/n3/history');

  // Без проекта scope=context идёт без projectId: арендатор — сам вызывающий.
  await run('/personas');
  assert.equal(calls[3]!.url, 'http://srv.test/api/personas?scope=context');
});

test('S2 /c2: /open резолвит чат и выбирает history-ручку по его projectId', async () => {
  const { fetch, calls } = makeFetch([
    { match: /\/api\/chats\/s1$/, method: 'GET', body: { id: 's1', name: 'Макет терминала', projectId: 'p1', status: 'active' } },
    { match: /\/api\/projects$/, method: 'GET', body: PROJECTS },
    { match: /\/api\/projects\/p1\/sessions\/s1\/history$/, method: 'GET', body: [{ kind: 'text', text: 'готово' }] },
    { match: /\/api\/chats\/c1$/, method: 'GET', body: { id: 'c1', name: 'Планы на неделю', projectId: null, status: 'active' } },
    { match: /\/api\/chats\/c1\/history$/, method: 'GET', body: [] },
  ]);
  const registry = createCommandRegistry();
  const { c, ctx } = makeCtx(fetch);
  const run = runner(registry, c);

  await run('/open', ['s1']);
  assert.equal(calls[0]!.url, 'http://srv.test/api/chats/s1');
  // Проектный чат без предварительного /use: контекст переключается на его проект
  // (тот же выбор, что /use), и только затем читается history-ручка этого проекта
  // (дефект 7eec53a4: шапка и список оставались «Личного» при проектном чате).
  assert.equal(calls[1]!.url, 'http://srv.test/api/projects');
  assert.equal(calls[2]!.url, 'http://srv.test/api/projects/p1/sessions/s1/history');
  assert.equal(ctx.current.projectId, 'p1', 'scope открытого чата не его проект');
  assert.equal(ctx.current.projectName, 'AI Home', 'имя контекста не имя проекта чата');
  assert.equal(ctx.current.chat?.id, 's1');

  // Личный чат (projectId null): проектного списка нет, контекст не переключается.
  await run('/open', ['c1']);
  assert.equal(calls[3]!.url, 'http://srv.test/api/chats/c1');
  assert.equal(calls[4]!.url, 'http://srv.test/api/chats/c1/history');
  assert.equal(calls.length, 5, 'для личного чата был лишний запрос проектов');
});

test('S2 /c2: отказ списка проектов не отменяет открытие — чат открыт в прежнем контексте', async () => {
  const { fetch, calls } = makeFetch([
    { match: /\/api\/chats\/s1$/, method: 'GET', body: { id: 's1', name: 'Макет терминала', projectId: 'p1', status: 'active' } },
    { match: /\/api\/projects$/, method: 'GET', status: 502, body: { error: 'сервер не готов' } },
    { match: /\/api\/projects\/p1\/sessions\/s1\/history$/, method: 'GET', body: [] },
  ]);
  const registry = createCommandRegistry();
  const { c, ctx } = makeCtx(fetch);
  await runner(registry, c)('/open', ['s1']);
  // Имя проекта не выдумывается локально: контекст остаётся прежним, чат открыт.
  assert.equal(ctx.current.projectId, null);
  assert.equal(ctx.current.chat?.id, 's1');
  assert.ok(calls.some((call) => call.url === 'http://srv.test/api/projects/p1/sessions/s1/history'));
});

test('S2 /c2: чужой или удалённый id — серверный отказ и 0 дополнительных вызовов', async () => {
  const { fetch, calls } = makeFetch([
    { match: /\/api\/chats\/zz$/, method: 'GET', status: 404, body: { error: 'Чат не найден' } },
    { match: /\/api\/personas\/per9\/chats$/, method: 'POST', status: 403, body: { error: 'Недостаточно прав для хода в этом проекте' } },
  ]);
  const registry = createCommandRegistry();
  const { c, errs } = makeCtx(fetch);
  const run = quietRunner(registry, c);

  await run('/open', ['zz']);
  assert.match(errs(), /Чат не найден/);
  await run('/talk', ['per9']);
  assert.match(errs(), /Недостаточно прав/);

  // Ни одного лишнего вызова после отказа: локального обхода прав нет.
  assert.equal(calls.length, 2);
});

test('S2 /c3: поздний успешный /open A не возвращает A поверх B', async () => {
  const gates = new Map<string, () => void>();
  const impl: FetchImpl = async (input) => {
    const url = String(input);
    const id = /(?:chats|sessions)\/([^/?]+)/.exec(url)?.[1] ?? '';
    if (url.endsWith('/history')) {
      if (id === 'A') await new Promise<void>((resolve) => { gates.set(id, resolve); });
      return jsonResponse([{ kind: 'text', text: `лента ${id}` }]);
    }
    return jsonResponse({ id, name: `Чат ${id}`, projectId: 'p1', status: 'active' });
  };
  const registry = createCommandRegistry();
  const { c, out } = makeCtx(impl);
  const run = runner(registry, c);

  const openA = run('/open', ['A']);
  const openB = run('/open', ['B']);
  await openB;
  assert.equal(c.ctx.current.chat?.id, 'B');
  assert.ok(!out().includes('Чат A'), 'A напечатан как текущий');

  gates.get('A')?.();
  await openA;
  assert.equal(c.ctx.current.chat?.id, 'B');
  assert.ok(!out().includes('Чат A'), 'поздний A изменил выбранный чат');
});

test('S2 /c3: ошибка older запроса не затирает новый выбор', async () => {
  const gates = new Map<string, () => void>();
  const impl: FetchImpl = async (input) => {
    const url = String(input);
    const id = /(?:chats|sessions)\/([^/?]+)/.exec(url)?.[1] ?? '';
    if (url.endsWith('/history')) {
      if (id === 'A') await new Promise<void>((resolve) => { gates.set(id, resolve); });
      if (id === 'A') return jsonResponse({ error: 'Чат не найден' }, 404);
      return jsonResponse([]);
    }
    return jsonResponse({ id, name: `Чат ${id}`, projectId: 'p1', status: 'active' });
  };
  const registry = createCommandRegistry();
  const { c, out } = makeCtx(impl);
  const run = runner(registry, c);

  const openA = run('/open', ['A']);
  await run('/open', ['B']);
  gates.get('A')?.();
  await openA.catch(() => undefined); // rejection печатает вызывающий (index.ts), не сам выбор

  assert.equal(c.ctx.current.chat?.id, 'B');
  assert.ok(!out().includes('Чат A'));
});

test('S2 /c4: неизвестный исход POST — ровно одна попытка и «исход неизвестен»', async () => {
  let posts = 0;
  const impl: FetchImpl = async (input, init) => {
    if ((init?.method ?? 'GET') === 'POST') {
      posts += 1;
      if (posts === 1) throw new TypeError('fetch failed'); // обрыв до ответа: исхода нет
      return jsonResponse({ id: 'x1', projectId: null });
    }
    return jsonResponse([]);
  };
  const registry = createCommandRegistry();
  const { c, out, errs } = makeCtx(impl);
  const run = quietRunner(registry, c);

  await run('/new', ['Мой чат']);
  assert.equal(posts, 1, 'после неизвестного исхода был автоповтор POST');
  assert.ok(errs().includes('исход неизвестен'));
  assert.ok(out().includes('повторит запрос'), 'нет подсказки, что повтор делает только человек');
  assert.equal(c.ctx.current.chat, null, 'отказанное создание не открыло чат');

  // Вторая попытка — только потому, что человек дал новую команду.
  await run('/new', ['Второй']);
  assert.equal(posts, 2);
});

test('S2 /c4: отказанный POST тоже не повторяется сам', async () => {
  let posts = 0;
  const impl: FetchImpl = async (_input, init) => {
    if ((init?.method ?? 'GET') === 'POST') {
      posts += 1;
      return jsonResponse({ error: 'Новый чат создаётся только с персоной' }, 400);
    }
    return jsonResponse([]);
  };
  const registry = createCommandRegistry();
  const { c, errs } = makeCtx(impl);
  await quietRunner(registry, c)('/new', []);
  assert.equal(posts, 1);
  assert.ok(errs().includes('только с персоной'));
});

test('S2 /c5: «/» показывает доступные команды окном 8 строк; префикс оставляет совпадения', async () => {
  const { fetch, calls } = makeFetch([{ match: /.*/, body: [] }]);
  const registry = createCommandRegistry();
  const { c, out } = makeCtx(fetch);
  const repl = openRepl(c, registry);

  repl.send('\x1e/');
  await settle();
  const all = out();
  // Окно видимого списка — 8 строк (CLI-UI-3b): первые 8 доступных записей.
  // /stop в покое недоступен вовсе (нет живого занятого хода) — его нет ни в окне,
  // ни на странице дальше: фильтр читает правило доступности той же записи.
  const first = availableSpecs(registry, c).slice(0, 8);
  for (const spec of first) {
    assert.ok(all.includes(spec.usage), `в подсказке нет ${spec.usage}`);
    assert.ok(all.includes(spec.description), `в подсказке нет описания ${spec.name}`);
  }
  assert.ok(!all.includes('/stop'), 'недоступная в покое /stop попала в подсказку');
  // Строки списка: «> » (выбранная) или два отступа — и сразу имя команды.
  assert.equal(
    all.split('\n').filter((line) => /^(?:> | {2})\/\S+/.test(line)).length,
    8,
    'видимое окно списка не равна 8 строкам',
  );

  // Дальнейший префикс оставляет только совпадения.
  repl.send('\x1e/pr');
  await settle();
  const after = out().slice(all.length);
  assert.ok(after.includes('/projects'));
  assert.ok(!after.includes('/personas'), 'список не отфильтрован по префиксу');

  assert.equal(await repl.done(), 0);
  assert.equal(calls.length, 0, 'навигация по подсказке сделала сетевой вызов');
});

test('S2 /c5: Tab дописывает выбранную команду, Enter выполняет её ровно один раз (--no-tui: /projects — текст, 17cc4b83)', async () => {
  const { fetch, calls } = makeFetch([{ match: /\/api\/projects$/, body: PROJECTS }]);
  const registry = createCommandRegistry();
  const { c, out } = makeCtx(fetch);
  const repl = openRepl(c, registry);
  repl.send('\x1e/p');
  repl.send('\x1e/pr');
  await settle();
  repl.send('\t');
  await settle();
  assert.ok(!out().includes('Проекты:'), 'Tab выполнил команду');
  // Enter выполняет ровно один раз: в REPL таблица не действует (её отметку ставит только
  // TUI) — /projects печатает прежний текст: ровно один GET projects и список, не окно выбора.
  repl.send('\r');
  await settle();
  assert.equal(calls.filter((call) => call.url === 'http://srv.test/api/projects').length, 1, 'Enter выполнил не один раз');
  assert.ok(out().includes('Проекты:'), 'Enter не напечатал список проектов');
  assert.ok(!out().includes('> AI Home · 2 чат(ов)'), 'у /projects в REPL появился стрелочный выбор (граница --no-tui)');
  assert.ok(!out().includes('Неизвестная команда'));
  assert.equal(await repl.done(), 0);
});

test('S2 /c5: Esc скрывает список и ничего не выполняет; повторный Enter — обычная ошибка', async () => {
  const { fetch, calls } = makeFetch([{ match: /.*/, body: [] }]);
  const registry = createCommandRegistry();
  const { c, out, errs } = makeCtx(fetch);
  const repl = openRepl(c, registry);
  repl.send('\x1e/p');
  await settle();
  repl.send('\x1b');
  await settle();
  assert.ok(!out().includes('Проекты:'), 'Esc выполнил команду');
  // Исходный текст остался: неизвестный префикс получает обычную ошибку, 0 сетевых вызовов.
  repl.send('\r');
  assert.equal(await repl.done(), 0);
  assert.equal(calls.length, 0, 'после Esc был сетевой вызов');
  assert.ok(errs().includes('Неизвестная команда'));
});

test('S2 /c5: вывод названий и истории не содержит управляющих последовательностей', async () => {
  const { fetch } = makeFetch([
    { match: /\/api\/projects$/, body: [{ id: 'p1', name: 'AI\x1b[31m Home\x1b]0;хедер\x07', sessionCount: 1 }] },
    { match: /\/api\/projects\/p1\/sessions$/, body: [{ id: 's1', name: 'Чат\x1b[1m\x1b]52;c;YQ==\x1b\\', projectId: 'p1', status: 'active' }] },
    { match: /\/api\/projects\/p1\/sessions\/s1\/history$/, body: [{ kind: 'text', text: 'ответ\x1b[32m\x00' }] },
  ]);
  const registry = createCommandRegistry();
  const { c, out } = makeCtx(fetch);
  const code = await driveRepl(['/projects', '/use 1', '/chats', '/open 1', '/history'], c, registry);
  assert.equal(code, 0);
  const text = out();
  // Управляющие байты ищутся кодом, а не литералом в regex: тест по определению
  // работает ими, и держать их в шаблоне — тот же шум, что в правиле no-control-regex.
  const hasControl = [...text].some((ch) => {
    const code = ch.charCodeAt(0);
    return (code < 0x20 && ch !== '\n' && ch !== '\t') || code === 0x7f;
  });
  assert.ok(!hasControl, 'в выводе остались ESC/OSC/control-байты');
  assert.ok(text.includes('AI Home'));
  assert.ok(text.includes('ответ'));
});

test('S2: пустые списки, пустая история и серверный отказ не ломают REPL', async () => {
  const { fetch } = makeFetch([
    { match: /\/api\/projects$/, body: [] },
    { match: /\/api\/chats$/, method: 'GET', body: [] },
    { match: /\/api\/chats$/, method: 'POST', body: { id: 'n9', name: 'Первый чат', projectId: null, status: 'starting' } },
    { match: /\/api\/chats\/n9\/history$/, body: [] },
    { match: /\/api\/chats\/zz$/, status: 404, body: { error: 'Чат не найден' } },
    { match: /\/api\/personas\?scope=context$/, body: [] },
  ]);
  const registry = createCommandRegistry();
  const { c, out, errs } = makeCtx(fetch);
  const code = await driveRepl(
    ['/projects', '/use 0', '/history', '/chats', '/open zz', '/new Первый чат', '/history', '/personas', '/help', '/quit'],
    c, registry,
  );
  assert.equal(code, 0);
  const text = out() + errs();
  assert.ok(text.includes('Проектов пока нет.'), 'пустой список проектов без empty-state');
  assert.ok(text.includes('Чатов пока нет.'), 'пустой список чатов без empty-state');
  assert.ok(text.includes('Персон в этом контексте нет.'), 'пустой список персон без empty-state');
  assert.ok(text.includes('Сначала откройте чат'), '/history до открытия чата');
  assert.ok(text.includes('История пуста'), 'пустая история нового чата');
  assert.ok(text.includes('Чат не найден'), 'серверный 404 не напечатан');
  assert.ok(text.includes('Команды:'), 'REPL не продолжился после отказов');
});

test('S2: неизвестная slash-команда — 0 сетевых вызовов', async () => {
  const { fetch, calls } = makeFetch([{ match: /.*/, body: [] }]);
  const registry = createCommandRegistry();
  const { c, errs } = makeCtx(fetch);
  const code = await driveRepl(['/zzz', '/quit'], c, registry);
  assert.equal(code, 0);
  assert.equal(calls.length, 0);
  assert.ok(errs().includes('Неизвестная команда'));
});

test('history: плоский массив — полный снимок, страница — не снимок', () => {
  assert.equal(isStoredMessageArray([{ kind: 'text', text: 'a' }]), true);
  assert.equal(isStoredMessageArray([]), true);
  // Ответ с after/before — объект { messages, ... }: CLI его не запрашивает (§4.4).
  assert.equal(isStoredMessageArray({ messages: [], hasMore: false, cursor: 3 }), false);
});

test('history: /history берёт последние N из уже выбранного снимка, неизвестный kind не мешает', async () => {
  const history = [
    { kind: 'user_message', text: 'вопрос' },
    { kind: 'text', text: 'первый ответ' },
    { kind: 'module_record', module: 'imageeditor' },
    { kind: 'text', text: 'второй ответ' },
    { kind: 'result', subtype: 'success' },
  ];
  const { fetch } = makeFetch([
    { match: /\/api\/chats\/c1$/, body: { id: 'c1', name: 'Планы', projectId: null, status: 'active' } },
    { match: /\/api\/chats\/c1\/history$/, body: history },
  ]);
  const registry = createCommandRegistry();
  const { c, out } = makeCtx(fetch);
  const run = runner(registry, c);
  await run('/open', ['c1']);
  const opened = out();
  // При открытии показывается короткий хвост полного снимка, а не весь снимок.
  assert.ok(opened.includes('последние 4 из 5'));
  assert.ok(!opened.includes('вопрос'), 'при открытии показан не хвост снимка');

  const before = out().length;
  await run('/history', ['2']);
  const shown = out().slice(before);
  assert.ok(shown.includes('последние 2 из 5'));
  assert.ok(shown.includes('второй ответ'));
  assert.ok(shown.includes('итог: success'));
  assert.ok(!shown.includes('первый ответ'));

  await run('/history', ['99']);
  assert.ok(out().slice(out().length - 200).includes('1..50'));
});

test('history: /history подписывает доклад докладом, а реплику человека — репликой (та же логика, что в живой ленте)', async () => {
  const history = [
    { kind: 'user_message', text: 'вопрос' },
    { kind: 'user_message', text: 'доклад', senderChatName: 'Задача: собрать' },
    { kind: 'user_message', text: 'авто-доклад', auto: true },
  ];
  const { fetch } = makeFetch([
    { match: /\/api\/chats\/c1$/, body: { id: 'c1', name: 'Планы', projectId: null, status: 'active' } },
    { match: /\/api\/chats\/c1\/history$/, body: history },
  ]);
  const registry = createCommandRegistry();
  const { c, out } = makeCtx(fetch);
  const run = runner(registry, c);
  await run('/open', ['c1']);
  await run('/history');
  const shown = out();
  assert.ok(shown.includes('Вы: вопрос'), 'реплика человека не подписана как реплика');
  assert.ok(shown.includes('Из «Задача: собрать»: доклад'), 'доклад по имени чата не подписан как доклад');
  assert.ok(shown.includes('Авто: авто-доклад'), 'авто-доклад не подписан как авто-доклад');
  assert.ok(!shown.includes('Вы: доклад'), 'доклад печатается как реплика человека');
  assert.ok(!shown.includes('Вы: авто-доклад'), 'авто-доклад печатается как реплика человека');
});

// CLI-TUI-19 (ревью 2871fcf3): потребитель sameChat. Флаг сам тестируется на контроллере
// (session.test.ts, «CLI-TUI-9: sameChat»), но guard в openThroughLive —
// `if (!opened.sameChat) printOpened(...)` (commands.ts) — держал только удалённый TUI-тест
// из tui-command-output.test.ts: на пути S2 (makeCtx без живого канала) флага нет, а стаб
// fakeLiveSession всегда возвращает false. Сценарий поломки без guard: повторное открытие
// печатает снимок истории заново — «· итог:» из истории встаёт рядом с живым «Итог:» того
// же хода. Здесь — настоящий контроллер с настоящим снимком, тот же путь, что у /open.
test('CLI-TUI-19: /open того же чата второй раз историю не печатает; другого чата — печатает', async () => {
  const { c, out } = makeLiveHarness([
    { match: /\/api\/chats\/c1\/history$/, body: [
      { kind: 'text', text: 'первый ответ' },
      { kind: 'result', subtype: 'success' },
    ] },
    { match: /\/api\/chats\/c1$/, body: { id: 'c1', name: 'Планы', projectId: null, status: 'active' } },
    { match: /\/api\/chats\/c2\/history$/, body: [{ kind: 'text', text: 'ответ второго' }] },
    { match: /\/api\/chats\/c2$/, body: { id: 'c2', name: 'Второй', projectId: null, status: 'active' } },
    { match: /.*/, body: [] },
  ]);
  const run = runner(createCommandRegistry(), c);
  const count = (needle: string): number => out().split(needle).length - 1;

  // Первое открытие: sameChat=false — guard разрешает печать: снимок и его «· итог:».
  await run('/open', ['c1']);
  assert.equal(count('История: последние 2 из 2'), 1, 'первое открытие не напечатало снимок');
  assert.equal(count('· итог: success'), 1, 'итог снимка не напечатан');
  assert.ok(out().includes('Ответ: первый ответ'), 'текст снимка не напечатан');

  // Второе открытие того же чата: sameChat=true — guard запрещает повторную печать.
  // Строки первого остаются в ленте ровно по одному разу: второго «· итог:» нет.
  await run('/open', ['c1']);
  assert.equal(count('История: последние 2 из 2'), 1, 'повторное открытие того же чата напечатало историю заново');
  assert.equal(count('· итог: success'), 1, 'повторное открытие продублировало итог того же хода');
  assert.ok(out().includes('Ответ: первый ответ'), 'повторное открытие сняло строки первого');

  // Другой чат: sameChat=false — печать возвращается: guard не запрещает новый чат.
  await run('/open', ['c2']);
  assert.equal(count('История: последние'), 2, 'открытие другого чата не напечатало его историю');
  assert.ok(out().includes('Ответ: ответ второго'), 'история нового чата не напечатана');
});

// --- S3b: живой REPL — Ctrl+C, /stop, /quit, разрешение и EOF ---

function fakeLiveSession(initialBusy: boolean, interruptGate?: Promise<void>): {
  live: LiveSession;
  calls: string[];
  setBusy: (value: boolean) => void;
  setPending: (value: boolean) => void;
  setTurnSeq: (value: number) => void;
} {
  const calls: string[] = [];
  let busy = initialBusy;
  let pending = false;
  let turnSeq = initialBusy ? 1 : 0;
  const live: LiveSession = {
    async open() { return { history: [], sameChat: false }; },
    flushBuffered() {},
    async send(text: string) { calls.push(`send:${text}`); return 'started' as const; },
    async interrupt() {
      calls.push('interrupt');
      // Задержка ответа сервера: на ней проверяется порядок «дождаться Interrupt → close».
      if (interruptGate !== undefined) await interruptGate;
      return true;
    },
    isBusy: () => busy,
    // Номер хода стаб держит отдельно от занятости: тест «цепочка не переживает смену
    // хода» меняет его вручную, не трогая isBusy.
    turnSeq: () => turnSeq,
    hasPendingPermission: () => pending,
    async answerPermission(line: string) { calls.push(`perm:${line}`); return true; },
    // Выбор стрелками на стабе не открывается: нет живого picker'а — только быстрые пути.
    async submitSelectedPermission() { calls.push('perm:selected'); return true; },
    async denyPendingOnEof() { calls.push('deny-eof'); },
    async close() { calls.push('close'); },
    // Очередь и сохранённый текст у стаба пустые всегда: сценарии /queue и /restore
    // проверяются на живом контроллере с FakeHub — там снимок настоящий.
    pendingSnapshot: [],
    canRestore: false,
    restoreComposer: () => false,
  };
  return {
    live,
    calls,
    setBusy: (value) => { busy = value; },
    setPending: (value) => { pending = value; },
    setTurnSeq: (value) => { turnSeq = value; },
  };
}

test('S3b c4: Ctrl+C во время хода — один Interrupt, второй Ctrl+C — выход без Interrupt', async () => {
  const { live, calls } = fakeLiveSession(true);
  const { c } = makeCtx(makeFetch([{ match: /.*/, body: [] }]).fetch);
  const repl = openRepl(c, createCommandRegistry(), live);

  repl.send('\x03');
  await settle();
  assert.deepEqual(calls, ['interrupt'], 'первый Ctrl+C должен дать ровно один Interrupt');
  assert.ok(!calls.includes('close'), 'первый Ctrl+C уже вышел');

  repl.send('\x03');
  assert.equal(await repl.done(), 0);
  assert.equal(calls.filter((call) => call === 'interrupt').length, 1, 'второй Ctrl+C отправил второй Interrupt');
  assert.ok(calls.includes('close'), 'выход не закрыл живой канал');
});

test('S3b c4: выход дожидается отправленного Interrupt и только потом закрывает канал', async () => {
  let releaseInterrupt: () => void = () => {};
  const interruptGate = new Promise<void>((resolve) => { releaseInterrupt = resolve; });
  const { live, calls } = fakeLiveSession(true, interruptGate);
  const { c } = makeCtx(makeFetch([{ match: /.*/, body: [] }]).fetch);
  const repl = openRepl(c, createCommandRegistry(), live);

  repl.send('\x03');
  await settle();
  assert.deepEqual(calls, ['interrupt'], 'первый Ctrl+C не отправил Interrupt');

  // Второй Ctrl+C — выход, но ответ на Interrupt ещё не пришёл: канал закрывать рано.
  repl.send('\x03');
  await settle();
  await settle();
  assert.ok(!calls.includes('close'), 'выход закрыл канал, не дождавшись ответа на Interrupt');

  releaseInterrupt();
  await settle();
  assert.equal(await repl.done(), 0);
  assert.deepEqual(calls, ['interrupt', 'close'], 'закрытие канала не после завершения Interrupt');
});

test('S3b c4: Ctrl+C в покое — очистка и только второй подряд выход', async () => {
  const { live, calls } = fakeLiveSession(false);
  const { c, out } = makeCtx(makeFetch([{ match: /.*/, body: [] }]).fetch);
  const repl = openRepl(c, createCommandRegistry(), live);

  repl.send('\x03');
  await settle();
  assert.ok(!calls.includes('interrupt'), 'Idle Ctrl+C отправил Interrupt');
  assert.ok(!calls.includes('close'), 'первый Idle Ctrl+C уже вышел');
  assert.ok(out().includes('Ввод очищен'));

  repl.send('\x03');
  assert.equal(await repl.done(), 0);
  assert.equal(calls.filter((call) => call === 'interrupt').length, 0);
  assert.ok(calls.includes('close'));
});

test('S3b c4: Ctrl+C в покое не засчитывается ходу, начатому не пользователем', async () => {
  // Очередь от другого клиента начинает ход, пока пользователь ничего не вводил: строка
  // сброса не приходит, и прежний общий счётчик давал выход вместо Interrupt.
  const { live, calls, setBusy } = fakeLiveSession(false);
  const { c, out } = makeCtx(makeFetch([{ match: /.*/, body: [] }]).fetch);
  const repl = openRepl(c, createCommandRegistry(), live);

  repl.send('\x03');
  await settle();
  assert.ok(out().includes('Ввод очищен'), 'Ctrl+C в покое не снял строку');
  assert.equal(calls.length, 0, 'Ctrl+C в покое что-то отправил');

  setBusy(true); // ход начал другой клиент — пользователь строки не вводил
  repl.send('\x03');
  await settle();
  assert.equal(calls.filter((call) => call === 'interrupt').length, 1, 'Ctrl+C в чужом ходе не прервал ход');
  assert.ok(!calls.includes('close'), 'Ctrl+C в чужом ходе вышел вместо прерывания');

  // И только второй Ctrl+C подряд уже в этом ходе — выход, как и в своём ходе.
  repl.send('\x03');
  assert.equal(await repl.done(), 0);
  assert.equal(calls.filter((call) => call === 'interrupt').length, 1, 'второй Ctrl+C отправил второй Interrupt');
  assert.ok(calls.includes('close'), 'второй Ctrl+C в ходе не закрыл живой канал');
});

test('S3b c4: цепочка Ctrl+C не переживает смену хода без нажатий', async () => {
  // Ход 1 прерван и закончился; ход 2 начал другой клиент — пользователь не нажимал
  // ничего, кроме того Ctrl+C. Цепочка прежнего хода в новый переходить не должна:
  // первый Ctrl+C в ходе 2 обязан прервать его, а не выйти.
  const { live, calls, setBusy, setTurnSeq } = fakeLiveSession(true);
  const { c, out } = makeCtx(makeFetch([{ match: /.*/, body: [] }]).fetch);
  const repl = openRepl(c, createCommandRegistry(), live);

  repl.send('\x03'); // ход 1: Interrupt
  await settle();
  assert.deepEqual(calls, ['interrupt'], 'первый Ctrl+C не прервал ход 1');

  setBusy(false);
  setTurnSeq(2); // ход 1 закончился, очередь другого клиента начала ход 2
  setBusy(true);
  const before = out().length;
  repl.send('\x03');
  await settle();
  assert.equal(
    calls.filter((call) => call === 'interrupt').length,
    2,
    'Ctrl+C в новом ходе не прервал его — цепочка прежнего хода перешла в новый',
  );
  assert.ok(!calls.includes('close'), 'Ctrl+C в новом ходе вышел вместо Interrupt');
  assert.ok(out().slice(before).includes('прерываю ход'), 'Ctrl+C в новом ходе не показал прерывание');

  repl.send('\x03'); // и только второй подряд уже в ходе 2 — выход
  assert.equal(await repl.done(), 0);
  assert.equal(calls.filter((call) => call === 'interrupt').length, 2, 'второй Ctrl+C отправил второй Interrupt');
  assert.ok(calls.includes('close'), 'второй Ctrl+C в ходе не закрыл живой канал');
});

test('S3b c4: /stop равен первому Ctrl+C, /quit вызывает 0 Interrupt', async () => {
  const { live, calls } = fakeLiveSession(true);
  const { c } = makeCtx(makeFetch([{ match: /.*/, body: [] }]).fetch);
  c.session = live;
  const repl = openRepl(c, createCommandRegistry(), live);

  repl.send('/stop');
  await settle();
  assert.equal(calls.filter((call) => call === 'interrupt').length, 1, '/stop не прервал ход');

  repl.send('/quit');
  assert.equal(await repl.done(), 0);
  assert.equal(calls.filter((call) => call === 'interrupt').length, 1, '/quit отправил Interrupt');
  assert.ok(calls.includes('close'), '/quit не закрыл канал');
});

test('S3b c4: /quit с аргументом завершает клиент, а не уходит в реестр', async () => {
  const { live, calls } = fakeLiveSession(false);
  const { c } = makeCtx(makeFetch([{ match: /.*/, body: [] }]).fetch);
  let registryCalls = 0;
  // Заглушка реестра считает попадания: при выходе по «/quit …» её быть не должно.
  const registry: CommandRegistry = createCommandRegistry().map((spec) => (
    spec.name === '/quit' ? { ...spec, run: async () => { registryCalls += 1; } } : spec
  ));
  const repl = openRepl(c, registry, live);

  repl.send('/quit сейчас');
  assert.equal(await repl.done(), 0);
  assert.equal(registryCalls, 0, '/quit с аргументом ушёл в реестр вместо выхода');
  assert.ok(calls.includes('close'), '/quit с аргументом не закрыл живой канал');
});

test('S3b c4: /quit во время выполнения команды не теряется', () => {
  // Строка выхода, пришедшая поверх выполняющейся команды, не отбрасывается: она
  // выполнится сразу после текущей. Обычные строки в это время по-прежнему пропускаются.
  assert.equal(lineIntent('/help', false), 'run');
  assert.equal(lineIntent('/help', true), 'skip-busy');
  assert.equal(lineIntent('/quit', false), 'quit');
  assert.equal(lineIntent('/quit сейчас', false), 'quit');
  assert.equal(lineIntent('/quit', true), 'quit-after-current');
  assert.equal(lineIntent('/quit сейчас', true), 'quit-after-current');
  // /quitfoo — не выход: имя команды другое, его разберёт обычный путь.
  assert.equal(lineIntent('/quitfoo', true), 'skip-busy');
});

test('S3b c4: молчащий сервер не держит выход дольше потолка ожидания Interrupt', async () => {
  // Interrupt ушёл, ответа не будет никогда (обрыв между Interrupt и ответом).
  const mute = new Promise<void>(() => {});
  const { live, calls } = fakeLiveSession(true, mute);
  const { c, out } = makeCtx(makeFetch([{ match: /.*/, body: [] }]).fetch);
  const repl = openRepl(c, createCommandRegistry(), live, 20);

  repl.send('\x03');
  await settle();
  repl.send('\x03');
  const started = Date.now();
  const result = await Promise.race([
    repl.done(),
    new Promise<never>((_, reject) => {
      setTimeout(() => reject(new Error('выход ждёт ответ на Interrupt без потолка')), 2_000);
    }),
  ]);
  const waited = Date.now() - started;

  assert.equal(result, 0);
  assert.ok(waited < 2_000, `выход не уложился в потолок: ${waited} мс`);
  assert.ok(calls.includes('close'), 'выход по потолку не закрыл живой канал');
  assert.ok(
    out().includes('не подтвердил прерывание'),
    'выход по потолку не сообщил, что сервер не подтвердил прерывание',
  );
});

test('S3b c4: печать внутри открытого потока возвращает зону ввода', () => {
  const log: string[] = [];
  const out = {
    isTTY: true,
    write: (chunk: string) => { log.push(String(chunk)); return true; },
  } as unknown as Writable;
  const renderer = new TerminalRenderer(out, out);
  renderer.inputZone = {
    hide: () => { log.push('<hide>'); },
    show: () => { log.push('<show>'); },
  };

  // Обычная строка: зона убирается до записи и возвращается после.
  renderer.status('Ход · strong · ask');
  const text = log.join('');
  assert.ok(text.indexOf('<hide>') < text.indexOf('Ход · strong'), 'статус напечатан поверх строки ввода');
  assert.ok(text.lastIndexOf('<show>') > text.indexOf('Ход · strong'), 'строка ввода не вернулась после статуса');

  // Поток ответа: зона снимается на весь ответ. Печать внутри потока закрывает его
  // строку и обязана вернуть зону сама — endStream после этого уже no-op.
  log.length = 0;
  renderer.stream('текст ответа');
  assert.equal(log.filter((chunk) => chunk === '<hide>').length, 1, 'зона не скрылась на потоке ответа');
  renderer.print('готово');
  assert.ok(
    log.lastIndexOf('<show>') > log.indexOf('готово'),
    'печать внутри открытого потока оставила зону ввода скрытой',
  );
  renderer.endStream();
  assert.equal(log.filter((chunk) => chunk === '<show>').length, 1, 'зона возвращалась повторно');
});

test('renderer: статус при открытом потоке встаёт отдельной строкой', () => {
  const log: string[] = [];
  const zoneLog: string[] = [];
  const out = {
    isTTY: false,
    write: (chunk: string) => { log.push(String(chunk)); return true; },
  } as unknown as Writable;
  const renderer = new TerminalRenderer(out, out);
  renderer.inputZone = {
    hide: () => { zoneLog.push('hide'); },
    show: () => { zoneLog.push('show'); },
  };

  renderer.stream('Стрим: первая часть ответа.');
  renderer.stream(' Вторая часть.');
  renderer.status('Готов к вводу.');

  // Статус не прилипает к строке ответа: перед ним перевод строки.
  const expected = 'Стрим: первая часть ответа. Вторая часть.\nГотов к вводу.\n';
  assert.equal(log.join(''), expected, 'статус склеился с последней строкой потокового ответа');
  // Поток закрыт самим статусом: endStream после него уже no-op, лишней пустой строки нет.
  renderer.endStream();
  assert.equal(log.join(''), expected, 'endStream после статуса добавил лишнюю строку');
  // Зона ввода вернулась: статус закрыл поток и показал её сам.
  assert.deepEqual(zoneLog, ['hide', 'show'], 'зона ввода не вернулась после статуса в потоке');
});

test('S3b t4: внешняя печать при открытой зоне ввода не перемешивает её', async () => {
  const { terminal, input, out, renderer } = rawTerminal(createCommandRegistry());
  const pending = terminal.line('› ');
  input.write('abc');
  await settle();

  renderer.print('ответ сервера');
  await settle();
  const text = out();
  // Строка ответа отделена переводом строки и не прилипла к строке ввода.
  assert.ok(text.includes('ответ сервера\n'), 'внешняя строка не отделена переводом строки');
  assert.ok(!/ответ сервера› /.test(text), 'внешняя печать склеена со строкой ввода');
  // Зона вернулась после внешней строки — с прежним набранным текстом.
  assert.ok(
    text.lastIndexOf('› abc') > text.indexOf('ответ сервера'),
    'зона ввода не вернулась после внешней строки',
  );

  terminal.close();
  await pending;
});

test('S3b t1: набор во время потока ответа не рисует зону поверх ответа', async () => {
  const { terminal, input, out, renderer } = rawTerminal(createCommandRegistry());
  const pending = terminal.line('› ');
  input.write('a');
  await settle();
  assert.ok(out().includes('› a'), 'зона ввода не отрисована до потока');

  renderer.stream('ответ сервера');
  input.write('b');
  await settle();
  // До конца потока строка ввода не печатается: иначе «…текст› b» осталось бы в ленте.
  const during = out().slice(out().indexOf('ответ сервера'));
  assert.ok(!during.includes('› '), 'во время потока зона ввода легла в строку ответа');

  renderer.endStream();
  await settle();
  assert.ok(out().includes('› ab'), 'после потока зона ввода не вернулась с набранным текстом');

  terminal.close();
  await pending;
});

test('S3b t8: печать во время потока возвращает строку ввода живому REPL', async () => {
  const { terminal, input, out, renderer } = rawTerminal(createCommandRegistry());
  const pending = terminal.line('› ');
  input.write('y');
  await settle();
  assert.ok(out().includes('› y'), 'зона ввода не отрисована до потока');

  // Жизненный сценарий: ответ печатается → сервер просит разрешение → карточка
  // закрывает поток. После карточки человек обязан видеть, где набирать ответ.
  renderer.stream('Разрешить ход? [y/N]');
  input.write('n');
  await settle();
  renderer.print('карточка разрешения');
  await settle();
  const afterCard = out().slice(out().indexOf('карточка разрешения'));
  assert.ok(afterCard.includes('› yn'), 'после печати во время потока строки ввода нет');

  // Поток закрыт самой печатью: endStream после неё — no-op и не должен терять зону.
  renderer.endStream();
  await settle();
  assert.ok(out().includes('› yn'), 'endStream потерял возвращённую строку ввода');

  input.write('\r');
  assert.deepEqual(await pending, { value: 'yn', cancelled: false });
  terminal.close();
});

test('S3b t6: Enter во время потока — эхо команды уходит отдельной строкой', async () => {
  const { terminal, input, out, renderer } = rawTerminal(createCommandRegistry());
  const pending = terminal.line('› ');
  // Поток уже открыт: его строка на экране ещё не закрыта.
  renderer.stream('Стрим: первая часть ответа.');
  await settle();
  input.write('/stop');
  await settle();
  input.write('\r');
  assert.deepEqual(await pending, { value: '/stop', cancelled: false });

  const text = out();
  assert.ok(
    text.includes('Стрим: первая часть ответа.\n› /stop\n'),
    `эхо команды приклеилось к строке ответа: ${JSON.stringify(text)}`,
  );

  terminal.close();
});

test('S3b t7: после эха во время потока следующий вывод не отделяется пустой строкой', async () => {
  const { terminal, input, out, renderer } = rawTerminal(createCommandRegistry());
  const pending = terminal.line('› ');
  renderer.stream('Стрим: первая часть ответа.');
  await settle();
  input.write('/stop');
  await settle();
  input.write('\r');
  assert.deepEqual(await pending, { value: '/stop', cancelled: false });

  // Следующая внешняя строка — как «Отправляю Interrupt…» после /stop. Строка потока
  // уже закрыта эхом, поэтому renderer не должен добавлять ещё один перевод.
  renderer.print('Отправляю Interrupt…');
  await settle();

  const text = out();
  assert.ok(
    text.includes('Стрим: первая часть ответа.\n› /stop\nОтправляю Interrupt…\n'),
    `между эхом и следующим выводом лишняя пустая строка: ${JSON.stringify(text)}`,
  );

  terminal.close();
});

test('S3b t5: сбой точки входа снимает raw-режим', () => {
  const modes: boolean[] = [];
  const input = {
    setRawMode: (mode: boolean) => { modes.push(mode); },
  } as unknown as NodeJS.ReadStream;
  releaseRawMode(input);
  assert.deepEqual(modes, [false], 'после сбоя raw-режим остался включённым');

  // Не-TTY: setRawMode нет — выход без исключения.
  releaseRawMode({} as NodeJS.ReadStream);
  // Терминал закрылся раньше: ошибка возврата режима не выходит наружу.
  releaseRawMode({
    setRawMode: () => { throw new Error('терминал уже закрыт'); },
  } as unknown as NodeJS.ReadStream);
});

test('S3b t6: второй Ctrl+C во время команды выходит, не дожидаясь следующей строки', async () => {
  let releaseHistory: () => void = () => {};
  const gate = new Promise<void>((resolve) => { releaseHistory = resolve; });
  let markHistoryStarted: () => void = () => {};
  const historyStarted = new Promise<boolean>((resolve) => { markHistoryStarted = () => { resolve(true); }; });
  const impl: FetchImpl = async (request) => {
    const url = String(request);
    // История висит: команда /open ещё выполняется, когда приходят два Ctrl+C.
    if (url.endsWith('/history')) { markHistoryStarted(); await gate; return jsonResponse([]); }
    return jsonResponse({ id: 'c1', name: 'Чат', projectId: null, status: 'active' });
  };
  const { c } = makeCtx(impl);
  const repl = openTtyRepl(c, createCommandRegistry());

  repl.send('/open c1\r');
  // Ждём события, а не паузы: команда дошла до history-запроса. Только тогда Ctrl+C
  // приходят «во время команды»: без этой границы тест зелён и на том, что команды нет.
  const inFlight = await Promise.race([
    historyStarted,
    new Promise<boolean>((resolve) => { setTimeout(() => { resolve(false); }, 1_500); }),
  ]);
  assert.equal(inFlight, true, 'команда не дошла до history-запроса: Ctrl+C пришли не «во время команды»');

  repl.send('\x03');
  await settle();
  repl.send('\x03'); // второй подряд — выход
  await settle();
  // Порядок зафиксирован: оба Ctrl+C приходят, пока команда висит; после releaseHistory()
  // новых клавиш тест не посылает вовсе. Выход, отложенный до следующей строки,
  // до вердикта не доходит и краснеет по таймауту race.
  releaseHistory();

  const result = await Promise.race([
    repl.done(),
    new Promise<never>((_, reject) => {
      setTimeout(() => reject(new Error('выход отложен до следующей строки')), 1_500);
    }),
  ]);
  assert.equal(result, 0, 'второй Ctrl+C не завершил REPL');
});

test('S3b c3: ожидающее разрешение перехватывает строку — она не уходит ходом', async () => {
  const { live, calls, setPending } = fakeLiveSession(false);
  const { c } = makeCtx(makeFetch([{ match: /.*/, body: [] }]).fetch);
  setPending(true);
  const repl = openRepl(c, createCommandRegistry(), live);

  repl.send('y');
  await settle();
  assert.deepEqual(calls, ['perm:y'], 'строка разрешения ушла в чат как ход');
});

test('S3b c3: EOF при живом соединении отклоняет ожидающие разрешения', async () => {
  const { live, calls } = fakeLiveSession(false);
  const { c } = makeCtx(makeFetch([{ match: /.*/, body: [] }]).fetch);
  const repl = openRepl(c, createCommandRegistry(), live);
  assert.equal(await repl.done(), 0);
  assert.deepEqual(calls, ['deny-eof', 'close'], 'EOF не отклонил разрешения или не закрыл канал');
});

test('S3b c3: пустой Enter при висящем разрешении отклоняет его, без запроса — no-op', async () => {
  // Первый прогон: карточка висит, пустая строка — это ответ «отклонить», а не тишина.
  {
    const { live, calls, setPending } = fakeLiveSession(false);
    setPending(true);
    const { c } = makeCtx(makeFetch([{ match: /.*/, body: [] }]).fetch);
    const repl = openRepl(c, createCommandRegistry(), live);
    repl.send('');
    await settle();
    assert.deepEqual(calls, ['perm:'], 'пустой Enter не отклонил ожидающее разрешение');
    assert.equal(await repl.done(), 0);
  }
  // Второй прогон: запроса нет — пустая строка не уходит ни ходом, ни ответом.
  {
    const { live, calls } = fakeLiveSession(false);
    const { c } = makeCtx(makeFetch([{ match: /.*/, body: [] }]).fetch);
    const repl = openRepl(c, createCommandRegistry(), live);
    repl.send('');
    await settle();
    assert.deepEqual(calls, [], 'пустая строка без разрешения что-то отправила');
    repl.send('/quit');
    assert.equal(await repl.done(), 0);
  }
});

// --- CLI-UI-3d: стрелочный выбор разрешения на строке ввода ---
// Диалог подключается к тому же редактору, что держит черновик (шов inputZone.
// openPermission, тот же порядок, что prefill/openQueue): выбор — picker очереди,
// Enter подтверждает выбранный, черновик остаётся. Быстрые пути 1/3/y/n работают
// и здесь; «2» и неизвестный ввод запрос не снимают.

const permissionRequestMsg = (requestId: string, toolName = 'Bash'): LiveMessage => ({
  type: 'permission_request', sessionId: 's1', requestId, toolName, toolInput: { command: 'git status --short' },
});

test('CLI-UI-3d c1: запрос открывает выбор на строке; ↑+Enter при черновике — ровно один allow и тот же черновик без повторного набора', async () => {
  const { c, controller, hub, out } = makeLiveHarness();
  await controller.open({ id: 's1', name: 'Чат', projectId: null, status: 'active' });
  controller.flushBuffered();

  const repl = openRepl(c, createCommandRegistry(), controller);
  await settle(); // startRepl дошёл до строчного цикла: он связал зону ввода с редактором

  hub.emit(permissionRequestMsg('p-1'));
  await settle();
  const text = out();
  assert.ok(text.includes('? Разрешение 1 из 1'), 'нет диалога с инструментом и аргументами');
  assert.ok(text.includes('git status --short'), 'аргументы не напечатаны');
  assert.ok(text.includes('> отклонить'), 'начальный выбор не на «отклонить»');

  // Черновик набран до ответа: приход разрешения его не затёр.
  repl.send('\x1eмой черновик');
  await settle();

  // ↑ поднимает выбор на allow.
  repl.send('\x1b[A');
  await settle();
  assert.ok(out().includes('> разрешить один раз'), '↑ не передвинул выбор на «разрешить один раз»');

  // Enter по набранному черновику после ↑ — подтверждение выбора, а не попытка ответа:
  // ровно один allow, черновик не съеден и не ушёл ходом.
  repl.send('\r');
  await settle();
  assert.deepEqual(hub.calls.filter((call) => call.startsWith('perm:')), ['perm:p-1:allow'], 'Enter отправил не выбранный allow или не ровно один');
  assert.ok(out().includes('Разрешено один раз.'), 'нет подтверждения ответа');
  assert.equal(controller.hasPendingPermission(), false, 'ответ не закрыл запрос');
  assert.ok(!hub.calls.some((call) => call.includes('мой черновик')), 'черновик ушёл ходом или ответом при подтверждении');

  // Тот же черновик без повторного набора: Enter после ответа отправляет его ходом.
  // Раньше здесь набиралось «мой черновик» заново — потеря буфера не ловилась.
  repl.send('\r');
  await settle();
  assert.ok(hub.calls.some((call) => call.includes('мой черновик')), 'после ответа черновик не ушёл ходом — он потерян');
  assert.equal(hub.calls.filter((call) => call.startsWith('perm:')).length, 1, 'после ответа черновик отвеченное разрешение');

  repl.send('/quit');
  assert.equal(await repl.done(), 0);
});

test('CLI-UI-3d c1: Enter по черновику без касания выбора — попытка ответа, черновик остаётся; пустой Enter — выбранный пункт', async () => {
  const { c, controller, hub } = makeLiveHarness();
  await controller.open({ id: 's1', name: 'Чат', projectId: null, status: 'active' });
  controller.flushBuffered();
  const repl = openRepl(c, createCommandRegistry(), controller);
  await settle();

  hub.emit(permissionRequestMsg('p-1a'));
  await settle();

  // Черновик + Enter без стрелок: текст — попытка быстрого пути, неизвестный съедается
  // (тот же контракт, что до 3d), запрос остаётся — и черновик остаётся на строке.
  repl.send('\x1eмой черновик');
  await settle();
  repl.send('\r');
  await settle();
  assert.equal(controller.hasPendingPermission(), true, 'Enter по черновику снял запрос');
  assert.equal(hub.calls.filter((call) => call.startsWith('perm:')).length, 0, 'черновик ответил на разрешение');

  // Пустой Enter при неизменном выборе — подтверждение: ровно один выбранный deny.
  repl.send('\r');
  await settle();
  assert.deepEqual(hub.calls.filter((call) => call.startsWith('perm:')), ['perm:p-1a:deny'], 'пустой Enter не подтвердил выбранный пункт');

  // Черновик пережил весь цикл: после ответа он уходит ходом, без повторного набора.
  repl.send('\r');
  await settle();
  assert.ok(hub.calls.some((call) => call.includes('мой черновик')), 'после ответа черновик не вернулся строкой');

  repl.send('/quit');
  assert.equal(await repl.done(), 0);
});

test('CLI-UI-3d c2: Enter при начальном выборе — deny; «2» и неизвестный ввод оставляют запрос', async () => {
  const { c, controller, hub, out } = makeLiveHarness();
  await controller.open({ id: 's1', name: 'Чат', projectId: null, status: 'active' });
  controller.flushBuffered();
  const repl = openRepl(c, createCommandRegistry(), controller);
  await settle();

  hub.emit(permissionRequestMsg('p-2'));
  await settle();

  // Быстрые пути не единственный способ, но и неизвестное не снимает запрос.
  repl.send('может быть');
  await settle();
  assert.equal(controller.hasPendingPermission(), true, 'неизвестный ввод снял запрос');
  repl.send('2');
  await settle();
  assert.equal(controller.hasPendingPermission(), true, '«2» сняла запрос (always на Hub нет)');
  assert.equal(hub.calls.filter((call) => call.startsWith('perm:')).length, 0, 'неизвестный ввод или «2» что-то отправили');

  // Enter при начальном состоянии — безопасный отказ, ровно один.
  repl.send('\r');
  await settle();
  assert.deepEqual(hub.calls.filter((call) => call.startsWith('perm:')), ['perm:p-2:deny'], 'Enter при начальном выборе не отклонил');
  assert.ok(out().includes('Разрешение отклонено.'), 'нет подтверждения отказа');

  repl.send('/quit');
  assert.equal(await repl.done(), 0);
});

test('CLI-UI-3d c2: быстрый путь «1» через REPL даёт allow; при 40 колонках строки диалога не шире 40', async () => {
  const { c, controller, hub, out } = makeLiveHarness();
  await controller.open({ id: 's1', name: 'Чат', projectId: null, status: 'active' });
  controller.flushBuffered();
  const repl = openRepl(c, createCommandRegistry(), controller);
  await settle();

  hub.emit(permissionRequestMsg('p-3', 'Write'));
  await settle();
  assert.ok(out().includes('Write'), 'имя инструмента не напечатано');
  repl.send('1');
  await settle();
  assert.deepEqual(hub.calls.filter((call) => call.startsWith('perm:')), ['perm:p-3:allow'], 'быстрый путь 1 не дал allow');

  repl.send('/quit');
  assert.equal(await repl.done(), 0);
});

test('CLI-UI-3d c3: ответ другого клиента закрывает выбор с 0 ответов и возвращает черновик', async () => {
  const { c, controller, hub, out } = makeLiveHarness();
  await controller.open({ id: 's1', name: 'Чат', projectId: null, status: 'active' });
  controller.flushBuffered();
  const repl = openRepl(c, createCommandRegistry(), controller);
  await settle();

  repl.send('\x1eмой черновик');
  await settle();
  hub.emit(permissionRequestMsg('p-4'));
  await settle();
  assert.ok(out().includes('> отклонить'), 'выбор не открылся на строке');

  // Решение принято в другом клиенте: выбор закрыт, ответа из CLI нет.
  hub.emit({ type: 'interaction_resolved', sessionId: 's1', kind: 'permission', id: 'p-4', answers: null, decision: 'allow', approved: null, feedback: null });
  await settle();
  assert.ok(out().includes('ответ дан в другом клиенте'), 'снятие не сообщено');
  assert.equal(controller.hasPendingPermission(), false, 'запрос остался открытым');
  assert.equal(hub.calls.filter((call) => call.startsWith('perm:')).length, 0, 'CLI ответил на снятый запрос');

  // Черновик жив: Enter отправляет его ходом, а не ответом.
  repl.send('\r');
  await settle();
  assert.ok(hub.calls.some((call) => call.includes('мой черновик')), 'после снятия черновик не вернулся строкой');

  repl.send('/quit');
  assert.equal(await repl.done(), 0);
});

test('CLI-UI-3d c1: raw-форма — те же клавиши: ↑/↓ водят выбор, Enter — ровно один ответ, эха нет', async () => {
  const { c, controller, hub, out } = makeLiveHarness();
  await controller.open({ id: 's1', name: 'Чат', projectId: null, status: 'active' });
  controller.flushBuffered();

  // Карточка диалога пишется renderer'ом (out), зона ввода — потоком терминала (repl.out):
  // рамка зоны читается с того потока, куда её пишет владелец строки.
  const repl = openTtyRepl(c, createCommandRegistry(), controller);
  await settle();

  hub.emit(permissionRequestMsg('p-5'));
  await settle();
  assert.ok(out().includes('? Разрешение 1 из 1'), 'raw-форма не показала диалог');
  assert.ok(lastFrame(repl.out()).some((line) => line.startsWith('> отклонить')), 'raw-форма: начальный выбор не на «отклонить»');

  // Enter при начальном выборе — отказ; эха (пустой строки «›») нет.
  const before = repl.out().length;
  repl.send('\r');
  await settle();
  assert.deepEqual(hub.calls.filter((call) => call.startsWith('perm:')), ['perm:p-5:deny'], 'Enter при начальном выборе не отклонил');
  assert.ok(!repl.out().slice(before).includes('› \n'), 'ответ эхоился как пустая строка');

  // Второй запрос — снова reject; ↑ и Enter — выбранный allow.
  hub.emit(permissionRequestMsg('p-6'));
  await settle();
  assert.ok(lastFrame(repl.out()).some((line) => line.startsWith('> отклонить')), 'второй диалог начался не с reject');
  repl.send('\x1b[A');
  await settle();
  assert.ok(lastFrame(repl.out()).some((line) => line.startsWith('> разрешить один раз')), '↑ не передвинул выбор');
  repl.send('\r');
  await settle();
  assert.deepEqual(hub.calls.filter((call) => call.startsWith('perm:')), ['perm:p-5:deny', 'perm:p-6:allow'], 'Enter не отправил выбранный allow');

  repl.send('/quit\r');
  assert.equal(await repl.done(), 0);
});

test('CLI-UI-3d c1: raw-форма — ↑+Enter при черновике: ровно один allow, эха нет, тот же черновик на строке', async () => {
  const { c, controller, hub, out } = makeLiveHarness();
  await controller.open({ id: 's1', name: 'Чат', projectId: null, status: 'active' });
  controller.flushBuffered();
  const repl = openTtyRepl(c, createCommandRegistry(), controller);
  await settle();

  hub.emit(permissionRequestMsg('p-7'));
  await settle();
  assert.ok(out().includes('? Разрешение 1 из 1'), 'raw-форма не показала диалог');

  // Черновик набран на raw-строке (без Enter): приход диалога его не затёр — он в кадре.
  repl.send('мой черновик');
  await settle();
  assert.ok(lastFrame(repl.out()).some((line) => line.includes('› мой черновик')), 'черновика нет в кадре при диалоге');

  repl.send('\x1b[A');
  await settle();
  assert.ok(lastFrame(repl.out()).some((line) => line.startsWith('> разрешить один раз')), '↑ не передвинул выбор');

  // Enter по черновику после ↑: подтверждение выбора. Эха нет (ответ — не строка
  // пользователя), черновик остаётся в кадре — тот же текст, без повторного набора.
  const before = repl.out().length;
  repl.send('\r');
  await settle();
  assert.deepEqual(hub.calls.filter((call) => call.startsWith('perm:')), ['perm:p-7:allow'], 'Enter не отправил выбранный allow');
  assert.equal(controller.hasPendingPermission(), false, 'ответ не закрыл запрос');
  const after = repl.out().slice(before);
  assert.ok(!after.includes('мой черновик\n'), 'ответ эхоился как строка пользователя');
  assert.ok(lastFrame(after).some((line) => line.includes('› мой черновик')), 'после ответа черновика нет на строке');

  // Тот же черновик без повторного набора: Enter отправляет его ходом.
  repl.send('\r');
  await settle();
  assert.ok(hub.calls.some((call) => call.includes('мой черновик')), 'после ответа черновик не ушёл ходом');

  repl.send('/quit\r');
  assert.equal(await repl.done(), 0);
});

test('CLI-UI-3d c1: открытый список команд при висящем запросе — ↑/Enter подтверждают выбор запроса, не команду', async () => {
  const { c, controller, hub, out } = makeLiveHarness();
  await controller.open({ id: 's1', name: 'Чат', projectId: null, status: 'active' });
  controller.flushBuffered();
  const repl = openRepl(c, createCommandRegistry(), controller);
  await settle();

  hub.emit(permissionRequestMsg('p-8'));
  await settle();

  // Черновик «/open» открывает и фильтр команд: стрелки при висящем запросе водят
  // выбор запроса (тот же приоритет, что без черновика).
  repl.send('\x1e/open');
  await settle();
  repl.send('\x1b[A');
  await settle();
  assert.ok(out().includes('> разрешить один раз'), '↑ не передвинул выбор запроса');

  // Enter подтверждает выбранный пункт: ровно один allow, /open не выполнена.
  // (После 3e выполнение «/open» без аргумента — список чатов: его пустой список
  // виден по empty-state; при подтверждённом выборе его быть не может.)
  repl.send('\r');
  await settle();
  assert.deepEqual(hub.calls.filter((call) => call.startsWith('perm:')), ['perm:p-8:allow'], 'Enter ответил не на выбор запроса');
  assert.ok(!out().includes('Чатов пока нет.'), 'команда выполнена при подтверждённом выборе');

  // Черновик «/open» цел: следующий Enter выполняет его как команду (тот же путь,
  // что без разрешения: выбранный пункт реестра → список чатов).
  repl.send('\r');
  await settle();
  assert.ok(out().includes('Чатов пока нет.'), 'черновик команды не выполнен после ответа');

  repl.send('/quit');
  assert.equal(await repl.done(), 0);
});

test('CLI-UI-3d c3: снятие другим клиентом после съеденного черновика возвращает его на строку', async () => {
  const { c, controller, hub } = makeLiveHarness();
  await controller.open({ id: 's1', name: 'Чат', projectId: null, status: 'active' });
  controller.flushBuffered();
  const repl = openRepl(c, createCommandRegistry(), controller);
  await settle();

  hub.emit(permissionRequestMsg('p-9'));
  await settle();

  // Черновик + Enter без касания: текст съеден как неизвестный ответ, его копия
  // держится у редактора.
  repl.send('\x1eмой черновик');
  await settle();
  repl.send('\r');
  await settle();
  assert.equal(controller.hasPendingPermission(), true, 'съеденный текст снял запрос');

  // Запрос решён в другом клиенте: копия возвращается на строку без повторного набора.
  hub.emit({ type: 'interaction_resolved', sessionId: 's1', kind: 'permission', id: 'p-9', answers: null, decision: 'allow', approved: null, feedback: null });
  await settle();
  repl.send('\r');
  await settle();
  assert.ok(hub.calls.some((call) => call.includes('мой черновик')), 'после снятия черновик не вернулся строкой');

  repl.send('/quit');
  assert.equal(await repl.done(), 0);
});

/** Терминал raw-ввода на трубах: те же клавиши, что с настоящего TTY (обработчик один). */
function rawTerminal(registry: CommandRegistry, context?: CommandContext): {
  terminal: ReplTerminal;
  input: PassThrough;
  out: () => string;
  renderer: TerminalRenderer;
} {
  const input = new PassThrough();
  const output = new PassThrough();
  let text = '';
  output.setEncoding('utf8');
  output.on('data', (chunk: string) => { text += chunk; });
  const renderer = new TerminalRenderer(output as unknown as Writable, output as unknown as Writable);
  const terminal = new ReplTerminal(
    renderer,
    registry,
    input as unknown as NodeJS.ReadStream,
    output as unknown as Writable,
    context,
  );
  return { terminal, input, out: () => text, renderer };
}

/**
 * TTY-форма REPL на трубах: raw-цикл целиком. Потоки передаются явно — тем же путём,
 * что настоящий терминал, иначе выход из raw-формы нечем проверить.
 */
function openTtyRepl(
  c: CommandContext,
  registry: CommandRegistry,
  session?: LiveSession,
): { input: PassThrough; send: (keys: string) => void; done: () => Promise<number>; out: () => string } {
  const input = new PassThrough();
  const output = new PassThrough();
  let text = '';
  output.setEncoding('utf8');
  // Вывод читается: на нём проверяются кадры raw-зоны; поток не придерживает цикл.
  output.on('data', (chunk: string) => { text += chunk; });
  const result = startRepl(c.renderer, {
    registry,
    context: c,
    session,
    input,
    output: output as unknown as Writable,
    tty: true,
    onCommand: async (name, args) => {
      const spec = registry.find((item) => item.name === `/${name}`);
      if (spec === undefined) {
        c.renderer.error(`Неизвестная команда: /${name}`);
        return null;
      }
      try {
        await spec.run(c, args);
      } catch (err) {
        reportCommandError(c.renderer, err);
      }
      return null;
    },
  });
  return {
    input, // открыт для waitKey: одиночный Esc ждёт recognition по таймауту, а не по паузе
    send: (keys: string) => { input.write(keys); },
    done: async () => await result,
    out: () => text,
  };
}

test('S3b c2: raw-терминал — Tab дописывает команду и не выполняет её', async () => {
  const registry = createCommandRegistry();
  const { terminal, input, out } = rawTerminal(registry);
  const pending = terminal.line('› ');
  input.write('/op');
  await settle();
  input.write('\t');
  await settle();
  assert.ok(out().includes('/open '), 'Tab не дописал команду в строку ввода');
  let resolved = false;
  void pending.then(() => { resolved = true; });
  await settle();
  assert.equal(resolved, false, 'Tab выполнил команду');
  input.write('\r');
  assert.deepEqual(await pending, { value: '/open ', cancelled: false });
  terminal.close();
});

test('S3b c2: raw-терминал — Esc скрывает список, Enter отдаёт набранное, стрелки водят выбор', async () => {
  const registry = createCommandRegistry();
  {
    const { terminal, input, out } = rawTerminal(registry);
    const pending = terminal.line('› ');
    input.write('/pr');
    await settle();
    // Граница «до»: список открыт — его строки в выводе.
    const shown = out();
    assert.ok(shown.includes('/projects'), 'при наборе /pr список подсказок не появился');
    input.write('\x1b');
    // Ждём события: распознавания одиночного Esc (escapeCodeTimeout, repl.ts), а не паузы в 60 мс.
    assert.ok(await waitKey(input, 'escape'), 'одиночный Esc не был распознан терминалом');
    // Скрытие списка — то, что заявлено именем: зона после Esc перечеркнута без строк списка.
    // Если зону не перечеркать, список остаётся на экране, а Enter всё равно отдаёт
    // набранное — раньше этот случай проходил незамеченным.
    const after = out().slice(shown.length);
    assert.ok(after.includes('› /pr'), 'после Esc строка ввода не вернулась');
    assert.ok(!after.includes('/projects'), 'Esc не скрыл список подсказок');
    input.write('\r');
    // Без Esc список отдал бы выбранную запись реестра — /projects.
    assert.deepEqual(await pending, { value: '/pr', cancelled: false });
    terminal.close();
  }
  {
    const { terminal, input } = rawTerminal(registry);
    const pending = terminal.line('› ');
    input.write('/');
    await settle();
    input.write('\x1b[B'); // стрелка вниз: второй пункт списка
    await settle();
    input.write('\r');
    const result = await pending;
    assert.equal(result.value, '/use ', 'стрелка вниз не перевела выбор на вторую команду');
    terminal.close();
  }
});

test('S3b c2: raw-терминал — Ctrl+C отдаётся REPL, Ctrl+D и close закрывают ввод', async () => {
  const registry = createCommandRegistry();
  const { terminal, input } = rawTerminal(registry);
  let sigints = 0;
  terminal.onSigint = () => { sigints += 1; };
  const pending = terminal.line('› ');
  input.write('\x03');
  await settle();
  assert.equal(sigints, 1, 'Ctrl+C не дошёл до обработчика REPL');
  // Выход закрывает терминал на любом пути: ожидающий вопрос получает EOF, а не висит.
  terminal.close();
  assert.deepEqual(await pending, { value: '', cancelled: true, reason: 'eof' });
  assert.equal((await terminal.line('› ')).reason, 'eof');
});

// --- R-COMPOSER-RESTORE: терминал защищает набранный черновик (дефект 0c656e7a) ---
// Предзаполнение строки (composer_restore) проходит через один шов — renderer.inputZone.prefill:
// на raw-форме его держит ReplTerminal (repl.ts), на строчной — редактор за startRepl.
// Тот же приоритет, что на вебе: текст ставится только в ПУСТУЮ строку.

test('R-COMPOSER-RESTORE: raw-терминал — prefill заполняет пустую строку; набранный черновик сохраняется', async () => {
  const registry = createCommandRegistry();
  {
    // Пустой буфер: текст лёг в строку — он виден в строке ввода и уходит по Enter.
    const { terminal, input, out, renderer } = rawTerminal(registry);
    const pending = terminal.line('› ');
    assert.ok(renderer.inputZone?.prefill !== undefined, 'терминал не связал prefill с зоной ввода');
    assert.equal(renderer.inputZone!.prefill!('реплика в очереди'), true, 'prefill не принял текст в пустую строку');
    assert.ok(out().includes('› реплика в очереди'), 'предзаполненный текст не виден в строке ввода');
    input.write('\r');
    assert.deepEqual(await pending, { value: 'реплика в очереди', cancelled: false }, 'Enter отдал не предзаполненный текст');
    terminal.close();
  }
  {
    // Занятый буфер: серверный текст не затирает черновик — он остаётся нетронутым.
    const { terminal, input, out, renderer } = rawTerminal(registry);
    const pending = terminal.line('› ');
    input.write('мой черновик');
    await settle();
    assert.equal(renderer.inputZone!.prefill!('текст сервера'), false, 'prefill затёр набранный черновик');
    assert.ok(!out().includes('текст сервера'), 'серверный текст попал в строку с набранным черновиком');
    input.write('\r');
    assert.deepEqual(await pending, { value: 'мой черновик', cancelled: false }, 'Enter отдал серверный текст, а не набранный');
    terminal.close();
  }
});

test('R-COMPOSER-RESTORE: строчная форма startRepl — тот же приоритет черновика', async () => {
  const { live, calls } = fakeLiveSession(false);
  const { c } = makeCtx(makeFetch([{ match: /.*/, body: [] }]).fetch);
  const registry = createCommandRegistry();
  const repl = openRepl(c, registry, live);
  await settle(); // startRepl дошёл до строчного цикла: он связал зону ввода с редактором
  const zone = c.renderer.inputZone;
  assert.ok(zone?.prefill !== undefined, 'startRepl не связал prefill с зоной ввода');

  // Пустой буфер: текст принят и уходит по Enter.
  assert.equal(zone!.prefill!('реплика в очереди'), true, 'prefill не принял текст в пустую строку');
  repl.send('\r');
  await settle();
  assert.ok(calls.includes('send:реплика в очереди'), 'предзаполненный текст не ушёл по Enter');

  // Занятый буфер: prefill вернул false, по Enter уходит набранное, а не серверный текст.
  repl.send('\x1eмой черновик');
  await settle();
  assert.equal(zone!.prefill!('текст сервера'), false, 'prefill затёр набранный черновик');
  repl.send('\r');
  await settle();
  assert.ok(calls.includes('send:мой черновик'), 'по Enter ушло не набранное');
  assert.ok(!calls.includes('send:текст сервера'), 'отклонённый серверный текст всё же ушёл ходом');

  repl.send('/quit');
  assert.equal(await repl.done(), 0);
});

// --- CLI-UI-3c: /queue со стрелочным выбором и /restore ---
// Снимок очереди и сохранённый текст читаются на живом контроллере с FakeHub:
// /queue и /restore проверяются на настоящом снимке, не на стабе.

test('CLI-UI-3c /queue c1: два элемента — [1], [2], пометка queued; ↓ и Enter — полный текст, 0 отправок', async () => {
  const { c, controller, hub, out } = makeLiveHarness();
  await controller.open({ id: 's1', name: 'Чат', projectId: null, status: 'active' });
  controller.flushBuffered();
  hub.emit({ type: 'status_changed', sessionId: 's1', status: 'working', lastMessage: null, messageCount: 0 });
  hub.emit({ type: 'pending_messages', sessionId: 's1', items: [queuedItem('m1', 'первое'), queuedItem('m2', 'второе')] });
  const before = out().length;

  const repl = openRepl(c, createCommandRegistry(), controller);
  repl.send('/queue');
  await settle();
  const shown = out().slice(before);
  assert.ok(shown.includes('Очередь сообщений: 2'), 'размер очереди не сказан');
  assert.ok(shown.includes('[1] в очереди: первое'), 'первый элемент без номера [1]');
  assert.ok(shown.includes('[2] в очереди: второе'), 'второй элемент без номера [2]');
  assert.ok(shown.includes('ещё не запущены (queued)'), 'queued не отделён от активного хода');

  // ↓ — тот же общий picker, что у реестра команд: маркер «>» у второго элемента.
  repl.send('\x1b[B');
  await settle();
  assert.ok(out().includes('> [2] в очереди: второе'), 'маркер выбора не у второго элемента');

  // Enter — ПОЛНЫЙ текст выбранного новым блоком scrollback: не изъятие, не отправка.
  repl.send('\r');
  await settle();
  const at = out().indexOf('Полная реплика из очереди');
  assert.ok(at >= 0, 'полный текст не напечатан');
  const block = out().slice(at);
  assert.ok(block.includes('второе'), 'в блоке нет текста выбранной реплики');
  assert.ok(block.includes('не отправлено повторно'), 'read-only просмотр не назван');
  assert.ok(!block.includes('Вы: '), 'реплика напечатана как отправленная');
  assert.equal(controller.pendingSnapshot.length, 2, 'элемент изъят из очереди');
  assert.equal(hub.calls.filter((call) => call.startsWith('send:')).length, 0, 'Enter или /queue что-то отправили');

  repl.send('/quit');
  assert.equal(await repl.done(), 0);
});

test('CLI-UI-3c /queue c1: быстрый путь /queue 2 даёт тот же полный текст; несуществующего номера нет', async () => {
  const { c, controller, hub, out } = makeLiveHarness();
  await controller.open({ id: 's1', name: 'Чат', projectId: null, status: 'active' });
  controller.flushBuffered();
  hub.emit({ type: 'pending_messages', sessionId: 's1', items: [queuedItem('m1', 'первое'), queuedItem('m2', 'второе')] });

  const run = runner(createCommandRegistry(), c);
  await run('/queue', ['2']);
  const at = out().indexOf('Полная реплика из очереди');
  assert.ok(at >= 0, '/queue N не напечатал полный текст');
  assert.ok(out().slice(at).includes('второе'), 'в блоке нет текста реплики 2');
  assert.equal(controller.pendingSnapshot.length, 2, '/queue N изъял элемент');
  assert.equal(hub.calls.filter((call) => call.startsWith('send:')).length, 0, '/queue N что-то отправил');

  const before = out().length;
  await run('/queue', ['5']);
  assert.ok(out().slice(before).includes('В очереди нет реплики 5'), 'несуществующий номер не назван честно');
});

test('CLI-UI-3c c2: пустая очередь — «Очередь пуста · 0 реплик»; занятый черновик сохраняется и /restore его возвращает', async () => {
  const { c, controller, hub, out } = makeLiveHarness();
  await controller.open({ id: 's1', name: 'Чат', projectId: null, status: 'active' });
  controller.flushBuffered();

  const registry = createCommandRegistry();
  const repl = openRepl(c, registry, controller);
  await settle(); // startRepl дошёл до строчного цикла: связал зону ввода и openQueue

  // Пустой снимок — empty-state, а не молчание.
  repl.send('/queue');
  await settle();
  assert.ok(out().includes('Очередь пуста · 0 реплик'), 'пустая очередь не названа');

  // «Стоп» вернул текст при занятом черновике: черновик не затёрт, текст сохранён,
  // /restore появился в реестре доступных.
  hub.emit({ type: 'status_changed', sessionId: 's1', status: 'working', lastMessage: null, messageCount: 0 });
  repl.send('\x1eмой черновик');
  await settle();
  hub.emit({ type: 'composer_restore', sessionId: 's1', text: 'реплика из очереди', attachedPaths: null, mode: null });
  await settle();
  assert.ok(out().includes('сохранено: /restore'), 'сохранение не сообщено');
  assert.ok(filterByPrefix(registry, '/res', c).some((spec) => spec.name === '/restore'), '/restore не в списке доступных');

  // Черновик уходит первым (приоритет человека), и только потом /restore: строка
  // свободна — текст предзаполняется, сохранение снимается.
  repl.send('\r');
  await settle();
  assert.ok(hub.calls.includes('send:s1:мой черновик'), 'по Enter ушло не набранное');
  assert.ok(!hub.calls.some((call) => call.includes('реплика из очереди')), 'сохранённый текст ушёл без человека');

  repl.send('/restore');
  await settle();
  assert.ok(out().includes('возвращено в строку ввода'), '/restore не предзаполнил строку');
  assert.equal(controller.canRestore, false, 'успешный /restore не снял сохранение');

  // Повторный /restore: сохранения нет — команда недоступна, это и есть ответ об отсутствии.
  const before = out().length;
  repl.send('/restore');
  await settle();
  assert.ok(out().slice(before).includes('Команда сейчас недоступна'), 'повторный /restore не ответил об отсутствии');
  assert.ok(!out().slice(before).includes('реплика из очереди'), 'текст вставился второй раз');

  // Выход: несказанный предзаполненный текст не уходит ходом сам.
  repl.send('/quit');
  assert.equal(await repl.done(), 0);
  assert.ok(!hub.calls.some((call) => call.includes('реплика из очереди')), 'несказанный текст всё же отправился');
});

test('CLI-UI-3c c4: строки списка очереди при 40 колонках не шире 40 ячеек', () => {
  const items = [
    queuedItem('m1', 'очень длинная реплика, которая на сорока колонках должна сжиматься в списке, а не разъезжать'),
    queuedItem('m2', 'вторая'),
  ];
  const picker = openQueuePicker(() => items, () => true, 40);
  const lines = picker.visibleLines();
  assert.ok(lines.length > 0);
  for (const line of lines) {
    assert.ok(cellWidth(line) <= 40, `строка picker занимает ${cellWidth(line)} ячеек: ${line}`);
  }
  // И при живой ширине меньше колонки — сжимается, а не разъезжается.
  for (const width of [30, 24]) {
    for (const line of openQueuePicker(() => items, () => false, width).visibleLines()) {
      assert.ok(cellWidth(line) <= width, `при ${width} строка занимает ${cellWidth(line)} ячеек`);
    }
  }
});

test('CLI-UI-3c c3: гонки — смена чата снимает restore, два /restore не дают двойной вставки, доставка снимает свой элемент', async () => {
  const { c, controller, hub, out } = makeLiveHarness();
  const other: SessionDto = { id: 's2', name: 'Другой чат', projectId: null, status: 'active' };
  await controller.open({ id: 's1', name: 'Чат', projectId: null, status: 'active' });
  controller.flushBuffered();

  // Черновик занят → сохранение. Открытие другого чата снимает чужой текст: /restore
  // больше нет, и в новый чат он не переезжает.
  hub.emit({ type: 'composer_restore', sessionId: 's1', text: 'текст прежнего чата', attachedPaths: null, mode: null });
  assert.equal(controller.canRestore, true, 'сохранение не появилось при занятом черновике');
  await controller.open(other);
  controller.flushBuffered();
  assert.equal(controller.canRestore, false, 'старый кадр выжил после open другого чата');
  // Та же запись реестра, что читают фильтр и выполнение: restore прежнего чата
  // недоступен и не может быть выполнен.
  const spec = createCommandRegistry().find((entry) => entry.name === '/restore')!;
  assert.ok(!isCommandAvailable(spec, c), 'restore прежнего чата считается доступным');
  assert.ok(!out().includes('текст прежнего чата'), 'чужой текст всё же предзаполнен');

  // Две попытки в занятый буфер: текст сохраняется один (последний), и одна успешная
  // вставка его снимает — второй /restore второй вставки не даёт.
  await controller.open({ id: 's1', name: 'Чат', projectId: null, status: 'active' });
  controller.flushBuffered();
  const zoneCalls: string[] = [];
  let zoneBusy = true;
  c.renderer.inputZone = { hide: () => {}, show: () => {}, prefill: (text: string) => { zoneCalls.push(text); return !zoneBusy; } };
  hub.emit({ type: 'composer_restore', sessionId: 's1', text: 'первый текст', attachedPaths: null, mode: null });
  hub.emit({ type: 'composer_restore', sessionId: 's1', text: 'второй текст', attachedPaths: null, mode: null });
  assert.equal(controller.canRestore, true, 'сохранение после отказа prefill пропало');
  zoneBusy = false;
  assert.equal(controller.restoreComposer(), true, 'первый /restore не вставил текст');
  assert.equal(controller.canRestore, false, 'успешный /restore не снял сохранение');
  assert.equal(controller.restoreComposer(), false, 'второй /restore дал вторую вставку');
  assert.deepEqual(zoneCalls, ['первый текст', 'второй текст', 'второй текст'], 'вставки были не теми текстами');

  // Доставка из очереди снимает ровно свой элемент: второй остаётся в снимке и в /queue.
  hub.emit({ type: 'pending_messages', sessionId: 's1', items: [queuedItem('m1', 'доставляемое'), queuedItem('m2', 'остающееся')] });
  hub.emit({
    type: 'user_message', sessionId: 's1', text: 'доставляемое', attachedPaths: null, senderPersonaId: null,
    auto: false, senderOrigin: null, senderChatName: null, staffNote: null, timestamp: 123, delegationTaskId: null, senderUserId: null,
  });
  assert.deepEqual(controller.pendingSnapshot.map((item) => item.text), ['остающееся'], 'доставка сняла не свой элемент');
  const at = out().length;
  await runner(createCommandRegistry(), c)('/queue');
  const shown = out().slice(at);
  assert.ok(shown.includes('[1] в очереди: остающееся'), 'остаток очереди не показан под номером [1]');
  assert.ok(!shown.includes('в очереди: доставляемое'), 'доставленный элемент всё ещё в списке');
});

test('S4 c4: обрыв на каждом из трёх POST создания — ровно одна попытка', async () => {
  const runCase = async (
    prepare: (c: CommandContext) => Promise<void>,
    name: string,
    args: string[],
  ): Promise<void> => {
    let posts = 0;
    const impl: FetchImpl = async (_input, init) => {
      if ((init?.method ?? 'GET') === 'POST') {
        posts += 1;
        throw new TypeError('fetch failed'); // исход неизвестен: ответа не было
      }
      return jsonResponse([]);
    };
    const registry = createCommandRegistry();
    const { c, errs } = makeCtx(impl);
    await prepare(c);
    await quietRunner(registry, c)(name, args);
    assert.equal(posts, 1, `после неизвестного исхода POST ${name} был автоповтор`);
    assert.ok(errs().includes('исход неизвестен'), `обрыв POST ${name} не сообщён`);
  };

  // Личный /new.
  await runCase(async (c) => { await c.ctx.apply(c.ctx.nextGeneration(), { projectId: null }); }, '/new', ['Чат']);
  // Проектный /new.
  await runCase(async (c) => { await c.ctx.apply(c.ctx.nextGeneration(), { projectId: 'p1' }); }, '/new', ['Чат']);
  // /talk с персоной по прямому id.
  await runCase(async () => {}, '/talk', ['per9']);
});

test('S4 c5: /quit при живом соединении — LeaveSession и stop, 0 Interrupt', async () => {
  const { fetch } = makeFetch([{ match: /.*/, body: [] }]);
  const { renderer } = makeRenderer();
  const hub = new FakeHub();
  const api = new ApiClient('http://srv.test', fetch);
  const controller = new ChatSessionController({ api, token: 'Т', hub, renderer });
  await controller.open({ id: 's1', name: 'Чат', projectId: null, status: 'active' });
  controller.flushBuffered();
  hub.emit({ type: 'status_changed', sessionId: 's1', status: 'working', lastMessage: null, messageCount: 0 });
  assert.equal(controller.isBusy(), true);

  const c: CommandContext = { api, token: 'Т', ctx: new ContextStore(), renderer, session: controller };
  const repl = openRepl(c, createCommandRegistry(), controller);
  repl.send('/quit');
  assert.equal(await repl.done(), 0);

  assert.equal(hub.count('leave:'), 1, '/quit не покинул чат');
  assert.equal(hub.count('stop'), 1, '/quit не остановил соединение');
  assert.equal(hub.count('interrupt:'), 0, '/quit прервал серверный ход');
  assert.equal(controller.session, null);
});

test('S4 c5: второй Ctrl+C — LeaveSession и stop, Interrupt остаётся один', async () => {
  const { fetch } = makeFetch([{ match: /.*/, body: [] }]);
  const { renderer } = makeRenderer();
  const hub = new FakeHub();
  const api = new ApiClient('http://srv.test', fetch);
  const controller = new ChatSessionController({ api, token: 'Т', hub, renderer });
  await controller.open({ id: 's1', name: 'Чат', projectId: null, status: 'active' });
  controller.flushBuffered();
  hub.emit({ type: 'status_changed', sessionId: 's1', status: 'working', lastMessage: null, messageCount: 0 });

  const c: CommandContext = { api, token: 'Т', ctx: new ContextStore(), renderer, session: controller };
  const repl = openRepl(c, createCommandRegistry(), controller);
  repl.send('\x03');
  await settle();
  repl.send('\x03');
  assert.equal(await repl.done(), 0);

  assert.equal(hub.count('interrupt:'), 1, 'выход отправил второй Interrupt');
  assert.equal(hub.count('leave:'), 1, 'выход не покинул чат');
  assert.equal(hub.count('stop'), 1, 'выход не остановил соединение');
});

test('S3b c5: в пакете нет allow_always, AnswerQuestion и RespondPlan', () => {
  const files: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.name.endsWith('.ts')) files.push(path);
    }
  };
  walk('src');
  const text = files.map((file) => readFileSync(file, 'utf8')).join('\n');
  for (const needle of ['allow_always', 'AnswerQuestion', 'RespondPlan']) {
    assert.ok(!text.includes(needle), `в пакете появился ${needle}`);
  }
});

// ─── Стартовая шапка (CLI-GREETING): заголовок в рамке, вход, подсказка ───

const INDEX_TS = fileURLToPath(new URL('../src/index.ts', import.meta.url));
const STARTUP_INFO = { version: '0.1.0', username: 'andrey', serverUrl: 'http://srv.test' };

/**
 * Псевдо-TTY writer: is-TTY объявлен явно — краска и опускание рамки решаются им и
 * шириной из аргумента, без настоящего терминала в тесте.
 */
function fakeTty(): { renderer: TerminalRenderer; text: () => string } {
  const stream = new PassThrough();
  stream.setEncoding('utf8');
  let text = '';
  stream.on('data', (chunk: string) => { text += chunk; });
  Object.defineProperty(stream, 'isTTY', { value: true });
  const renderer = new TerminalRenderer(stream as unknown as Writable, stream as unknown as Writable);
  return { renderer, text: () => text };
}

/** Переменные цвета на время теста и возврат: тесты не оставляют NO_COLOR/COLORTERM друг другу. */
function withEnv<T>(vars: Record<string, string | undefined>, fn: () => T): T {
  const saved = new Map(Object.keys(vars).map((key) => [key, process.env[key]]));
  for (const [key, value] of Object.entries(vars)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return fn();
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

test('GREETING c1: шапка — заголовок в рамке, строка входа и подсказка до приглашения', () => {
  const { renderer, text } = fakeTty();
  withEnv({ NO_COLOR: '1' }, () => printStartupBanner(renderer, STARTUP_INFO, 60));
  const [topLine = '', titleLine = '', bottomLine = '', blankLine = '', entryLine = '', hintLine = ''] = text().split('\n');
  assert.equal(topLine, `╭${'─'.repeat(58)}╮`, 'рамка не по заданной ширине');
  assert.ok(titleLine.includes('AI Home CLI · 0.1.0'), 'заголовок с версией не в рамке');
  assert.equal(bottomLine, `╰${'─'.repeat(58)}╯`, 'низ рамки не на месте');
  assert.equal(blankLine, '', 'после рамки нет пустой строки');
  assert.ok(entryLine.startsWith('✓ Вход: andrey · http://srv.test'), 'строка входа не оставлена как была');
  assert.ok(hintLine.includes(STARTUP_HINT), 'подсказка /help и /quit не одной строкой');
});

test('GREETING c2: ширина шапки — не шире 80 и не шире терминала; узкий терминар — без рамки', () => {
  // Широкий терминал: шапка не растягивается дальше ширины макета.
  const wide = fakeTty();
  withEnv({ NO_COLOR: '1' }, () => printStartupBanner(wide.renderer, STARTUP_INFO, 120));
  const [wideTop = ''] = wide.text().split('\n');
  assert.equal(wideTop.length, 80, 'шапка шире 80 колонок');

  // Ширина меньше рамки: простая строка заголовка, box-drawing не появляется.
  const narrow = fakeTty();
  withEnv({ NO_COLOR: '1' }, () => printStartupBanner(narrow.renderer, STARTUP_INFO, 30));
  const narrowText = narrow.text();
  assert.ok(narrowText.includes('AI Home CLI · 0.1.0'), 'заголовок пропал на узком терминале');
  assert.ok(!narrowText.includes('╭') && !narrowText.includes('─'), 'рамка не опущена на узком терминале');

  // Ширина неизвестна: потолок — ширина макета, не догадка шире.
  const unknown = fakeTty();
  withEnv({ NO_COLOR: '1' }, () => printStartupBanner(unknown.renderer, STARTUP_INFO, undefined));
  const [unknownTop = ''] = unknown.text().split('\n');
  assert.equal(unknownTop.length, 80, 'без columns шапка шире потолка');
});

test('GREETING c2: NO_COLOR и не-TTY — без ANSI-цвета; truecolor и 256 — ближайший к фирменному оранжевому', () => {
  const truecolor = fakeTty();
  withEnv({ NO_COLOR: undefined, COLORTERM: 'truecolor' }, () => printStartupBanner(truecolor.renderer, STARTUP_INFO, 60));
  assert.ok(truecolor.text().includes('\x1b[38;2;217;119;87m'), 'truecolor-терминал не получил C.accent #D97757');

  const x256 = fakeTty();
  withEnv({ NO_COLOR: undefined, COLORTERM: undefined, TERM: 'xterm-256color' }, () => printStartupBanner(x256.renderer, STARTUP_INFO, 60));
  assert.ok(x256.text().includes('\x1b[38;5;173m'), '256-цветному терминалу не дан ближайший оранжевый');

  const noColor = fakeTty();
  withEnv({ NO_COLOR: '1', COLORTERM: 'truecolor' }, () => printStartupBanner(noColor.renderer, STARTUP_INFO, 60));
  assert.ok(!noColor.text().includes('\x1b['), 'NO_COLOR не снял краску');

  // 16-цветному терминару фирменный оранжевый не доступен — та же шапка без окраски.
  const plain16 = fakeTty();
  withEnv({ NO_COLOR: undefined, COLORTERM: undefined, TERM: 'xterm' }, () => printStartupBanner(plain16.renderer, STARTUP_INFO, 60));
  assert.ok(!plain16.text().includes('\x1b['), '16-цветный терминар получил ANSI-escape');
});

// ─── CLI-UI-3a: адаптивная строка контекста (форматтер) ───

const CONTEXT_FACTS: ContextFacts = {
  projectId: 'p1',
  projectName: 'AI Home',
  chatName: 'Макет терминала 🎨',
  model: 'Sonnet 4.5',
  connection: 'online',
  kind: 'working',
  stateText: 'ход идёт',
};

test('context-line c1: при 80 видны проект/чат, известная модель, связь и состояние', () => {
  const line = formatContextLine(CONTEXT_FACTS, 80);
  assert.ok(line.startsWith('❯ ●'), 'маркер состояния не в начале строки');
  assert.ok(line.includes('AI Home / Макет терминала 🎨'), 'контекст не полный');
  assert.ok(line.includes('Sonnet 4.5'), 'модель не показана');
  assert.ok(line.includes('связь ✓'), 'связь не показана');
  assert.ok(line.includes('ход идёт'), 'состояние не показано');
  assert.ok(cellWidth(line) <= 80, `строка шире 80 ячеек: ${cellWidth(line)}`);
});

test('context-line c1: при 40 модель и длинное имя чата выпадают; связь и словесное состояние остаются', () => {
  const line = formatContextLine(CONTEXT_FACTS, 40);
  assert.ok(cellWidth(line) <= 40, `строка шире 40 ячеек: ${cellWidth(line)}`);
  assert.ok(!line.includes('Sonnet'), 'модель не выпала при 40');
  assert.ok(!line.includes('терминала'), 'длинное имя чата не сокращено при 40');
  assert.ok(!line.includes('🎨'), 'emoji из длинного имени не остался в сокращённой строке');
  // Сокращение — до короткого имени, а не выбрасывание чата совсем (тот же narrow, что в макете).
  assert.ok(line.includes('AI Home / Макет'), 'короткое имя чата не осталось при 40');
  assert.ok(line.includes('связь ✓'), 'связь не осталась при 40');
  assert.ok(line.includes('ход идёт'), 'словесное состояние не осталось при 40');
});

test('context-line c1: кириллица и emoji в имени чата считаются по ячейкам, строка не выходит за ширину', () => {
  // Широкие символы стоят 2 ячейки: строка обязана умещаться по ячейкам, а не по code unit'ам.
  const wideName: ContextFacts = { ...CONTEXT_FACTS, chatName: 'Макет 日本語 🎨 терминала' };
  for (const width of [80, 40, 30]) {
    const line = formatContextLine(wideName, width);
    assert.ok(cellWidth(line) <= width, `при ${width} строка занимает ${cellWidth(line)} ячеек`);
  }
});

test('context-line: без модели поле честно опущено, без чата строка говорит только проект', () => {
  const noModel = formatContextLine({ ...CONTEXT_FACTS, model: null }, 80);
  assert.ok(!noModel.includes('Sonnet'));
  assert.ok(noModel.includes('AI Home / Макет терминала 🎨'));
  assert.ok(noModel.includes('связь ✓'));

  const noChat = formatContextLine({ ...CONTEXT_FACTS, chatName: null }, 80);
  assert.ok(noChat.includes('AI Home'));
  assert.ok(!noChat.includes('Макет'));
  // Известное поле не прячется из-за отсутствия соседнего: широкая форма показывает
  // всё, что известно (в живом потоке модели без открытого чата не бывает).
  assert.ok(noChat.includes('Sonnet 4.5'));
  assert.ok(noChat.includes('связь ✓'));
  assert.ok(noChat.includes('ход идёт'));
});

test('context-line: метки состояний и связи — текстовые знаки, не цвет', () => {
  const working = formatContextLine({ ...CONTEXT_FACTS, kind: 'working' }, 80);
  const permission = formatContextLine({ ...CONTEXT_FACTS, kind: 'permission', stateText: 'ждёт решения' }, 80);
  const offline = formatContextLine({ ...CONTEXT_FACTS, connection: 'offline', stateText: 'связь потеряна' }, 80);
  assert.ok(working.startsWith('❯ ●'), 'маркер хода не в начале строки');
  assert.ok(permission.startsWith('❯ !'), 'маркер разрешения не в начале строки');
  assert.ok(offline.includes('связь ✗'), 'маркер потерянной связи не показан');
  assert.ok(offline.includes('связь потеряна'), 'словесное состояние связи отсутствует');
});

test('context-line: при любой живой ширине строка умещается и сохраняет маркер состояния и связь', () => {
  // 12 ячеек — минимальная ширина, при которой «маркер + связь» умещается физически;
  // ниже неё живого терминала нет (в них не умещается даже приглашение ввода).
  for (let width = 12; width <= 90; width += 1) {
    const line = formatContextLine(CONTEXT_FACTS, width);
    assert.ok(cellWidth(line) <= width, `при ${width} строка занимает ${cellWidth(line)} ячеек`);
    assert.ok(line.startsWith('❯ ●'), `при ${width} потерян маркер состояния`);
    assert.ok(line.includes('связь'), `при ${width} потеряна связь`);
  }
  // За пределом — самая короткая честная строка: она не выходит за ширину и не молчит.
  const tiny = formatContextLine(CONTEXT_FACTS, 8);
  assert.ok(cellWidth(tiny) <= 8);
  assert.ok(tiny.startsWith('❯ ●'));
});

test('cell-width/truncate: кириллица 1, combining 0, emoji 2; surrogate pair не рвётся', () => {
  assert.equal(cellWidth('привет'), 6);
  assert.equal(cellWidth('🎨'), 2);
  // Подсчёт по code point'ам: сам ZWJ своей ячейки не занимает, а эмодзи последовательности
  // считаются каждый — это запас в безопасную сторону (переоценка ширины укорачивает строку,
  // но никогда не выпускает её за границу).
  assert.equal(cellWidth('‍'), 0);
  assert.equal(cellWidth('👩‍💻'), 4);
  assert.equal(cellWidth('é'), 1);
  // Сокращение по code point'ам: половина surrogate pair в результате не остаётся никогда.
  const cut = truncateToCells('a🎨b', 3);
  assert.equal(cut, 'a…');
  for (const ch of cut) {
    const cp = ch.codePointAt(0)!;
    assert.ok(cp < 0xd800 || cp > 0xdfff, 'в результате одинокий surrogate');
  }
  assert.equal(truncateToCells('абвгд', 3), 'аб…');
  assert.equal(truncateToCells('аб', 5), 'аб');
});

// ─── CLI-UI-3a c2: живой REPL — строка контекста при открытом потоке ───

test('CLI-UI-3a c2: обновление контекста во время text_delta не вклеивается в ответ; перерисовывается только слот статуса', async () => {
  const registry = createCommandRegistry();
  const { fetch } = makeFetch([{ match: /.*/, body: [] }]);
  const input = new PassThrough();
  const output = new PassThrough();
  let text = '';
  output.setEncoding('utf8');
  output.on('data', (chunk: string) => { text += chunk; });
  // Псевдо-TTY с известной шириной: на ней строка собирается полной формой.
  Object.defineProperty(output, 'isTTY', { value: true });
  Object.defineProperty(output, 'columns', { value: 80 });
  const renderer = new TerminalRenderer(output as unknown as Writable, output as unknown as Writable);
  const hub = new FakeHub();
  const controller = new ChatSessionController({
    api: new ApiClient('http://srv.test', fetch),
    token: 'Т',
    hub,
    renderer,
    contextSource: () => ({ projectId: 'p1', projectName: 'AI Home', chatName: 'Речевой чат' }),
  });
  await controller.open({ id: 's1', name: 'Речевой чат', projectId: 'p1', status: 'active' });
  controller.flushBuffered();
  const replResult = startRepl(renderer, {
    registry,
    session: controller,
    input,
    output: output as unknown as Writable,
    tty: true,
    onCommand: async () => null,
  });
  await settle();

  hub.emit({ type: 'status_changed', sessionId: 's1', status: 'working', lastMessage: null, messageCount: 0 });
  await settle();
  assert.ok(
    text.split('\n').some((line) => line.startsWith('❯ ●') && line.includes('Речевой чат')),
    'строка контекста открытого чата не нарисована',
  );

  // Поток ответа: дельта, смена фактов (модель), ещё одна дельта, конец хода.
  hub.emit({ type: 'text_delta', sessionId: 's1', text: 'Первая часть ответа.' });
  await settle();
  hub.emit({
    type: 'session_started', sessionId: 's1', claudeSessionId: 'c1', isResume: false,
    model: 'Sonnet 4.5', mode: 'default', cwd: null, toolCount: 0, mcpServers: null,
    provider: 'claude', capabilities: null, turnWorktree: null,
  });
  await settle();
  hub.emit({ type: 'text_delta', sessionId: 's1', text: ' Вторая часть.' });
  await settle();

  // Текст ответа цел и не прерван служебной строкой внутри строки.
  assert.ok(text.includes('Первая часть ответа.'), 'первая дельта потеряна');
  assert.ok(text.includes('Вторая часть.'), 'вторая дельта потеряна');
  assert.ok(
    !text.split('\n').some((line) => line.includes('часть') && line.includes('❯')),
    'строка контекста вклеилась в текст ответа',
  );
  // Новая строка контекста с моделью — отдельная строка.
  assert.ok(
    text.split('\n').some((line) => line.startsWith('❯') && line.includes('Sonnet 4.5')),
    'строка контекста с новой моделью не нарисована',
  );
  // Ответ не перепечатан: перерисовывается только слот, не scrollback.
  assert.equal(text.split('Первая часть ответа.').length, 2, 'текст ответа перепечатан');
  // Alternate screen не включается: лента остаётся обычной (вне шага CLI-UI-3a).
  assert.ok(!text.includes('\x1b[?1049h'), 'включён alternate screen');
  // Перерисовка слота — курсорные управления, их ровно столько, сколько смен строки.
  assert.ok(text.includes('\x1b[1A\x1b[2K'), 'нет перерисовки строки статуса');

  hub.emit({
    type: 'result', sessionId: 's1', subtype: 'success', durationMs: 1200, numTurns: 1, usage: null,
    totalCostUsd: null, apiErrorStatus: null, permissionDenials: null, contextTokens: null, usageModel: null,
    durationApiMs: null, promptCache: null, upstreamProvider: null, upstreamModel: null,
  });
  await settle();
  // Выход по Ctrl+D: на raw-форме EOF — клавиша, а не конец потока (тот же путь, что
  // в существующих TTY-тестах); после него поток ввода закрывается.
  input.write('\x04');
  input.end();
  assert.equal(await replResult, 0);
});

// ─── CLI-UI-3a c3: не-TTY и NO_COLOR — текстовые маркеры без escape и рамок ───

test('CLI-UI-3a c3: не-TTY снимок — ни ESC, ни box-drawing; маркеры связи и состояния текстовые', async () => {
  const registry = createCommandRegistry();
  const { fetch } = makeFetch([{ match: /.*/, body: [] }]);
  const { renderer, out } = makeRenderer();
  const hub = new FakeHub();
  const api = new ApiClient('http://srv.test', fetch);
  const ctx = new ContextStore();
  const controller = new ChatSessionController({
    api, token: 'Т', hub, renderer,
    contextSource: () => ({ projectId: 'p1', projectName: 'AI Home', chatName: 'Пайп' }),
  });
  const c: CommandContext = { api, token: 'Т', ctx, renderer, session: controller };
  await controller.open({ id: 's1', name: 'Пайп', projectId: 'p1', status: 'active' });
  controller.flushBuffered();
  const repl = openRepl(c, registry, controller);
  await settle();

  // Не-TY-поток не сообщает ширину; вызывающий, который её знает, передаёт её явно.
  renderer.setContext({ connection: 'online', kind: 'ready', stateText: 'готов к вводу' }, 40);
  hub.emit({ type: 'status_changed', sessionId: 's1', status: 'working', lastMessage: null, messageCount: 0 });
  await settle();

  const text = out();
  assert.ok(!text.includes('\x1b'), 'в не-TTY выводе появился ESC');
  for (const box of ['╭', '│', '╰']) assert.ok(!text.includes(box), `в не-TTY выводе появился ${box}`);
  assert.ok(text.includes('связь ✓'), 'текстовый маркер связи отсутствует');
  assert.ok(text.includes('ход идёт'), 'словесное состояние отсутствует');
  assert.ok(text.includes('AI Home / Пайп'), 'контекст открытого чата отсутствует');

  repl.send('/quit');
  assert.equal(await repl.done(), 0);
});

test('CLI-UI-3a c3: NO_COLOR — та же строка без escape', () => {
  withEnv({ NO_COLOR: '1', COLORTERM: 'truecolor' }, () => {
    const { renderer, text: readText } = fakeTty();
    renderer.setContext({ ...CONTEXT_FACTS, connection: 'reconnecting', stateText: 'связь потеряна' }, 80);
    const text = readText();
    assert.ok(!text.includes('\x1b'), 'NO_COLOR не снял escape');
    assert.ok(text.includes('связь ~'), 'маркер восстанавливаемой связи отсутствует');
    assert.ok(text.includes('связь потеряна'), 'словесное состояние связи отсутствует');
  });
});

// ─── CLI-UI-3a rework (071ad844): /use обязан обновлять строку контекста ───

/** Тот же источник фактов, что в живом REPL (index.ts): строка читает выбранный ContextStore. */
function contextSourceOf(ctx: ContextStore) {
  return (): { projectId: string | null; projectName: string; chatName: string | null } => {
    const current = ctx.current;
    return {
      projectId: current.projectId,
      projectName: current.projectName,
      chatName: current.chat === null ? null : (typeof current.chat.name === 'string' ? current.chat.name.trim() : ''),
    };
  };
}

test('CLI-UI-3a: /use без открытого чата обновляет строку; модель прежнего чата к выбору без чата не переходит', async () => {
  const { fetch } = makeFetch([
    { match: /\/api\/chats\/c1$/, body: { id: 'c1', name: 'Прежний чат', projectId: null, status: 'active' } },
    { match: /\/api\/chats\/c1\/history$/, body: [] },
    { match: /\/api\/projects$/, body: PROJECTS },
    { match: /\/api\/projects\/p1\/sessions$/, body: PROJECT_SESSIONS },
    { match: /\/api\/projects\/p1\/sessions\/s1\/history$/, body: [] },
  ]);
  const registry = createCommandRegistry();
  const { renderer, out } = makeRenderer();
  const api = new ApiClient('http://srv.test', fetch);
  const ctx = new ContextStore();
  const hub = new FakeHub();
  const controller = new ChatSessionController({ api, token: 'Т', hub, renderer, contextSource: contextSourceOf(ctx) });
  const c: CommandContext = { api, token: 'Т', ctx, renderer, session: controller };
  const run = runner(registry, c);
  // Стартовая строка с известной шириной: на ней полная форма (в тесте нет терминала).
  renderer.setContext({ connection: 'online', kind: 'ready', stateText: 'готов к вводу' }, 80);
  const lastLine = (): string => out().split('\n').filter((line) => line.startsWith('❯')).at(-1) ?? '';

  // Прежний контекст: личный чат, у его хода известна модель.
  await run('/open', ['c1']);
  hub.emit({
    type: 'session_started', sessionId: 'c1', claudeSessionId: 'c-1', isResume: false,
    model: 'Sonnet 4.5', mode: 'default', cwd: null, toolCount: 0, mcpServers: null,
    provider: 'claude', capabilities: null, turnWorktree: null,
  });
  await settle();
  const openedLine = lastLine();
  assert.ok(openedLine.includes('Прежний чат'), 'строка открытого чата не нарисована');
  assert.ok(openedLine.includes('Sonnet 4.5'), 'модель открытого чата не в строке контекста');

  // Выбор проекта без открытия чата: строка обязана перейти на новый контекст сама.
  await run('/use', ['1']);
  await settle();
  const chosenLine = lastLine();
  assert.ok(chosenLine.includes('AI Home'), 'после /use строка не показала выбранный проект');
  assert.ok(!chosenLine.includes('Прежний'), 'прежний чат остался в строке после выбора');
  assert.ok(!chosenLine.includes('Sonnet'), 'модель прежнего чата перешла к контексту без чата');

  // Список после выбора — уже нового контекста: прежний не всплывает ни в чём.
  await run('/chats');
  assert.ok(out().includes('Чаты · AI Home'), 'список после /use не относится к выбранному проекту');

  // Открытие чата нового проекта: строка говорит новый чат, прежняя модель не вернулась.
  await run('/open', ['1']);
  await settle();
  const newLine = lastLine();
  assert.ok(newLine.includes('AI Home / Макет терминала'), 'после /open строка не показала новый чат');
  assert.ok(!newLine.includes('Прежний'), 'прежний чат вернулся в строку контекста');
  assert.ok(!newLine.includes('Sonnet'), 'модель прежнего чата осталась у нового чата');
});

test('CLI-UI-3a: первый выбор при никогда не открытом чате тоже обновляет строку', async () => {
  const { fetch } = makeFetch([{ match: /\/api\/projects$/, body: PROJECTS }]);
  const registry = createCommandRegistry();
  const { renderer, out } = makeRenderer();
  const api = new ApiClient('http://srv.test', fetch);
  const ctx = new ContextStore();
  const controller = new ChatSessionController({ api, token: 'Т', hub: new FakeHub(), renderer, contextSource: contextSourceOf(ctx) });
  const c: CommandContext = { api, token: 'Т', ctx, renderer, session: controller };
  renderer.setContext({ connection: 'online', kind: 'ready', stateText: 'готов к вводу' }, 80);

  await runner(registry, c)('/use', ['2']);
  await settle();
  const line = out().split('\n').filter((line) => line.startsWith('❯')).at(-1) ?? '';
  assert.ok(line.includes('Домашняя инфраструктура'), 'выбор без открытого чата оставил прежнюю строку');
  assert.ok(line.includes('связь ✓'), 'строка потеряла связь при обновлении');
});

test('GREETING c1: реальный процесс под pipe — шапки нет, строка входа и отказ не-TTY остались', async () => {
  const dir = mkdtempSync(join(os.tmpdir(), 'aih-greeting-'));
  const server = http.createServer((req, res) => {
    if (req.url === '/api/auth/me') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ userId: 'u-1', username: 'andrey', role: 'admin' }));
      return;
    }
    res.writeHead(404).end('{}');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const store = new ConfigStore(profilePaths({ XDG_CONFIG_HOME: dir, LOCALAPPDATA: dir }));
  store.saveConfig({ serverUrl: url, username: 'andrey' });
  store.saveCredentials({ token: 'jwt-greet', expiresAt: '2030-01-01T00:00:00.000Z', serverUrl: url, username: 'andrey' });

  try {
    // Пайп без is-TTY и columns: шапка не строится вовсе, вывод остаётся машинно читаемым.
    // COLORTERM стоит выставить: без него «без ANSI» доказывал бы и отсутствие цвета в среде.
    const child = spawn(process.execPath, [INDEX_TS], {
      env: { ...process.env, XDG_CONFIG_HOME: dir, LOCALAPPDATA: dir, COLORTERM: 'truecolor' },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => { stdout += chunk; });
    child.stderr.on('data', (chunk: string) => { stderr += chunk; });
    const timer = setTimeout(() => { child.kill('SIGKILL'); }, 20_000);
    child.stdin.end();
    const status = await new Promise<number | null>((resolve) => {
      child.on('close', (code) => { clearTimeout(timer); resolve(code); });
    });
    assert.equal(status, 1, stderr);
    assert.ok(stdout.includes('Вход: andrey'), 'под пайп пропала строка входа');
    assert.ok(!stdout.includes('AI Home CLI'), 'шапка печатается в pipe');
    assert.ok(!stdout.includes(STARTUP_HINT), 'подсказка шапки печатается в pipe');
    assert.ok(!stdout.includes('\x1b[') && !stderr.includes('\x1b['), 'в pipe появился ANSI-цвет');
    assert.ok(stderr.includes('интерактивного терминала'), 'отказ не-TTY изменился');
  } finally {
    server.close();
  }
});

// ─── CLI-UI-3b: общий picker и единый реестр «/» ───

/**
 * Последний кадр зоны raw-ввода: после последней перерисовки (erase — '\x1b[2K' на
 * каждой строке старой кадра) новый кадр — до конца вывода.
 */
function lastFrame(text: string): string[] {
  const at = text.lastIndexOf('\x1b[2K');
  return (at < 0 ? text : text.slice(at + '\x1b[2K'.length)).split('\n');
}

test('CLI-UI-3b c1: «/zzz» — честный пустой результат; Esc скрывает, Backspace продолжает фильтр, 0 сетевых вызовов', async () => {
  const { fetch, calls } = makeFetch([{ match: /.*/, body: [] }]);
  const registry = createCommandRegistry();
  const { c, out, errs } = makeCtx(fetch);
  const repl = openRepl(c, registry);

  // «фильтр открыт, совпадений 0» — не «подсказка закрыта»: пустой результат виден
  // сразу при наборе, с подсказкой Esc/Backspace (тот же текст, что в макете).
  repl.send('\x1e/zzz');
  await settle();
  assert.ok(out().includes('Нет команд для «/zzz»'), 'пустой результат фильтра не показан');
  assert.ok(out().includes('Esc — скрыть'), 'нет подсказки Esc');
  assert.ok(out().includes('Backspace — изменить фильтр'), 'нет подсказки Backspace');

  // Backspace продолжает фильтр: '/zz' — тоже честный пустой результат.
  repl.send('\x1e/zz');
  await settle();
  assert.ok(out().includes('Нет команд для «/zz»'), 'Backspace не продолжил фильтр');

  // Esc скрывает подсказку: после него строк пустого результата в выводе нет.
  const before = out().length;
  repl.send('\x1b');
  await settle();
  assert.ok(!out().slice(before).includes('Нет команд для'), 'Esc не скрыл пустой результат');

  // Enter по закрытой подсказке: набранное — неизвестная команда, 0 сетевых вызовов.
  repl.send('\r');
  await settle();
  assert.ok(errs().includes('Неизвестная команда'), 'Enter не завершил набранное');
  assert.equal(calls.length, 0, 'пустой фильтр или неизвестная команда сделали сетевой вызов');
  assert.equal(await repl.done(), 0);
});

test('CLI-UI-3b c1: после Esc любая правка продолжает фильтр: стереть — пустой результат, набрать «/» — список', async () => {
  const { fetch, calls } = makeFetch([{ match: /.*/, body: [] }]);
  const registry = createCommandRegistry();
  const { c, out } = makeCtx(fetch);
  const repl = openRepl(c, registry);

  // Инвариант: «Esc — скрыть, Backspace — изменить фильтр». Скрытие переживает один
  // жест, но не границу между ними: следующая правка открывает фильтр заново
  // (type() снимает dismissed) — иначе «скрыть» было бы «закрыть до конца строки».
  repl.send('\x1e/zzz');
  await settle();
  assert.ok(out().includes('Нет команд для «/zzz»'), 'пустой результат не показан');

  const afterEsc = out().length;
  repl.send('\x1b'); // Esc — скрыть, ничего не стирая
  await settle();
  assert.ok(!out().slice(afterEsc).includes('Нет команд для'), 'Esc не скрыл пустой результат');

  // Правка после Esc (та же форма, что в c1): пустой результат вернулся.
  repl.send('\x1e/zz');
  await settle();
  assert.ok(out().slice(afterEsc).includes('Нет команд для «/zz»'), 'правка после Esc не продолжила фильтр');

  // Та же граница на второй половине инварианта: не только пустой результат, но и список.
  const afterList = out().length;
  repl.send('\x1e/');
  await settle();
  assert.ok(out().slice(afterList).includes('/projects'), 'набор «/» после Esc не вернул список');

  repl.send('/quit\r');
  assert.equal(await repl.done(), 0);
  assert.equal(calls.length, 0, 'навигация скрытого фильтра сделала сетевой вызов');
});

test('CLI-UI-3b c2: raw-TTY — «>» реально двигается стрелками; Tab дописывает, Enter выполняет ровно один раз, Esc закрывает без выполнения', async () => {
  const { fetch, calls } = makeFetch([{ match: /.*/, body: [] }]);
  const registry = createCommandRegistry();
  // Кадр зоны читается из output терминала (repl.out()), строки команд — из renderer
  // контекста (out()): в тесте это два потока, в живом REPL — один.
  const { c, out } = makeCtx(fetch);
  const repl = openTtyRepl(c, registry);

  repl.send('/');
  await settle();
  // Граница «до»: маркер на первом пункте.
  let frame = lastFrame(repl.out());
  assert.ok(frame.some((line) => line.startsWith('> /projects')), 'маркер не на первом пункте');

  repl.send('\x1b[B'); // ↓
  await settle();
  frame = lastFrame(repl.out());
  const markedLine = frame.find((line) => line.startsWith('> ')) ?? '';
  assert.ok(markedLine.startsWith('> /use'), 'после ↓ маркер не перешёл на вторую запись');
  assert.ok(!frame.some((line) => line.startsWith('> /projects')), 'старый выбор остался помеченным');

  repl.send('\t'); // Tab дописывает выбранное и не выполняет
  await settle();
  assert.ok(repl.out().includes('› /use '), 'Tab не дописал выбранную команду в строку');
  assert.equal(calls.length, 0, 'навигация и Tab сделали сетевой вызов');

  // Enter — ровно одно выполнение: один GET projects и окно стрелочного выбора вместо
  // строки «использование» (CLI-UI-3e: /use без аргумента выбирает тем же списком).
  repl.send('\r');
  await settle();
  assert.equal(calls.length, 1, 'Enter выполнил команду не один раз');
  frame = lastFrame(repl.out());
  assert.ok(frame.some((line) => line.startsWith('> Личное')), 'Enter не открыл стрелочный выбор списка');

  // Быстрый повторный Enter после выполнения: выбор пункта, а не второе выполнение той
  // же команды — сетевой вызов остаётся одним, контекст применён.
  repl.send('\r');
  await settle();
  assert.equal(calls.length, 1, 'повторный Enter выполнил команду второй раз');
  assert.equal(c.ctx.current.projectId, null, 'выбранный пункт не применён');
  assert.ok(out().includes('Контекст выбран: Личное'), 'итог выбора не сказан');

  repl.send('/quit\r');
  assert.equal(await repl.done(), 0);

  // Esc закрывает picker без выполнения: Enter после него отдаёт набранное, а не выбор.
  {
    const secondFetch = makeFetch([{ match: /.*/, body: [] }]);
    const secondCtx = makeCtx(secondFetch.fetch);
    const second = openTtyRepl(secondCtx.c, registry);
    second.send('/u');
    await settle();
    second.send('\x1b[B'); // выбор на /use
    await settle();
    second.send('\x1b'); // Esc — закрыть без действия
    // Ждём события (распознавания одиночного Esc), а не паузы: тот же порядок, что в
    // существующем raw-тесте с waitKey.
    assert.ok(await waitKey(second.input, 'escape'), 'одиночный Esc не был распознан');
    assert.equal(secondFetch.calls.length, 0, 'Esc выполнил выбранную команду');
    second.send('\r');
    await settle();
    assert.ok(secondCtx.errs().includes('Неизвестная команда: /u'), 'Enter после Esc отдал не набранное');
    second.send('/quit\r');
    assert.equal(await second.done(), 0);
  }
});

test('CLI-UI-3b c4: /stop показывается только при busy; прямой ввод недоступной — строка без hub и 0 вызовов', async () => {
  const registry = createCommandRegistry();
  const stopSpec = registry.find((spec) => spec.name === '/stop')!;
  {
    // Покой (живого канала нет): /stop нет в подсказке; прямой ввод — строка о
    // недоступности, 0 сетевых вызовов. /help по доступности проверяет свой тест ниже.
    const { fetch, calls } = makeFetch([{ match: /.*/, body: [] }]);
    const { c, out } = makeCtx(fetch);
    // То же правило, что читает фильтр и выполнение, читается и здесь напрямую.
    assert.equal(isCommandAvailable(stopSpec, c), false, 'в покое /stop считается доступной');
    assert.ok(!availableSpecs(registry, c).includes(stopSpec), 'недоступный /stop в списке доступных');
    const repl = openRepl(c, registry);
    repl.send('\x1e/');
    await settle();
    assert.ok(out().includes('/projects'), 'подсказка не открылась');
    assert.ok(!out().includes('/stop'), 'недоступная в покое /stop показалась в подсказке');

    // Строка «/stop» в покое: фильтр честно говорит, что команд нет, а выполнение —
    // что команда недоступна. Оба — без обращения к сети.
    repl.send('/stop');
    await settle();
    const after = out().slice(out().length - 400);
    assert.ok(after.includes('Нет команд для «/stop»'), 'нет честного пустого результата для /stop');
    assert.ok(after.includes('Команда сейчас недоступна'), 'нет строки о недоступности команды');
    assert.equal(calls.length, 0, 'недоступная команда сделала сетевой вызов');
    assert.equal(await repl.done(), 0);
  }
  {
    // Тот же покой, но строка команды без набора префикса: тот же отказ без hub.
    const { fetch, calls } = makeFetch([{ match: /.*/, body: [] }]);
    const { c, out } = makeCtx(fetch);
    const code = await driveRepl(['/stop', '/quit'], c, registry);
    assert.equal(code, 0);
    assert.ok(out().includes('Команда сейчас недоступна'), 'нет строки о недоступности команды');
    assert.equal(calls.length, 0, 'недоступная команда сделала сетевой вызов');
  }
  {
    // Занятый ход: /stop видим в фильтре (тот же «/st» из макета) и выполняется ровно
    // один раз. В полном списке он на второй странице окна — тот же picker, что и для
    // остальных списков.
    const { live, calls } = fakeLiveSession(true);
    const { c, out } = makeCtx(makeFetch([{ match: /.*/, body: [] }]).fetch);
    c.session = live;
    assert.equal(isCommandAvailable(stopSpec, c), true, 'при busy /stop считается недоступной');
    const repl = openRepl(c, registry, live);
    repl.send('\x1e/st');
    await settle();
    assert.ok(out().includes('/stop'), 'доступный при busy /stop не показан в фильтре');
    repl.send('\r');
    await settle();
    assert.equal(calls.filter((call) => call === 'interrupt').length, 1, '/stop не прервал ровно один раз');
    assert.equal(await repl.done(), 0);
  }
});

test('CLI-UI-3b c4: /help печатает только доступные: в покое без /stop, при busy — с /stop', async () => {
  const registry = createCommandRegistry();
  {
    // Покой: /help читает то же правило доступности, что фильтр и выполнение
    // (availableSpecs), — и напрямую, и по строке REPL с переданным контекстом.
    const { fetch } = makeFetch([{ match: /.*/, body: [] }]);
    const { c, out } = makeCtx(fetch);
    const help = helpLines(registry, 'idle', c);
    assert.ok(help.some((line) => line.includes('/projects')), '/help потерял доступную команду');
    assert.ok(!help.some((line) => line.includes('/stop')), 'недоступная в покое /stop в /help');

    const repl = openRepl(c, registry);
    repl.send('/help\r');
    await settle();
    assert.ok(out().includes('/projects'), '/help не напечатал доступную команду');
    assert.ok(!out().includes('/stop'), 'недоступная в покое /stop в выводе /help');
    repl.send('/quit\r');
    assert.equal(await repl.done(), 0);
  }
  {
    // Занятый ход: /stop доступна и появляется в /help. Без этой половины теста
    // «фильтровать всё всегда» прошёл бы зелёным.
    const { live } = fakeLiveSession(true);
    const { c, out } = makeCtx(makeFetch([{ match: /.*/, body: [] }]).fetch);
    c.session = live;
    assert.ok(helpLines(registry, 'busy', c).some((line) => line.includes('/stop')), 'доступная при busy /stop не в /help');
    const repl = openRepl(c, registry, live);
    repl.send('/help\r');
    await settle();
    assert.ok(out().includes('/stop'), 'при busy /help не напечатал /stop');
    repl.send('/quit\r');
    assert.equal(await repl.done(), 0);
  }
});

test('CLI-UI-3b c4: список при 40 колонках — каждая строка ≤40 ячеек; NO_COLOR сохраняет маркер «>» без ANSI-цвета', () => {
  const registry = createCommandRegistry();
  // Формат одной записи реестра при известной ширине: ни строка не выходит за 40.
  const lines = formatCommandLines(registry, 40);
  assert.equal(lines.length, registry.length);
  for (const line of lines) {
    assert.ok(cellWidth(line) <= 40, `строка списка шире 40 ячеек (${cellWidth(line)}): ${line}`);
  }
  // И при живой ширине меньше самой колонки — строка сжимается, а не разъезжается.
  for (const width of [40, 30, 24]) {
    for (const line of formatCommandLines(registry, width)) {
      assert.ok(cellWidth(line) <= width, `при ${width} строка занимает ${cellWidth(line)} ячеек`);
    }
  }
});

test('CLI-UI-3b c4: raw-терминал при 40 колонках и NO_COLOR — маркер «>» без ANSI-цвета', async () => {
  const registry = createCommandRegistry();
  const { c } = makeCtx(makeFetch([{ match: /.*/, body: [] }]).fetch);
  const input = new PassThrough();
  const output = new PassThrough();
  let text = '';
  output.setEncoding('utf8');
  output.on('data', (chunk: string) => { text += chunk; });
  Object.defineProperty(output, 'isTTY', { value: true });
  Object.defineProperty(output, 'columns', { value: 40 });
  const renderer = new TerminalRenderer(output as unknown as Writable, output as unknown as Writable);
  const terminal = new ReplTerminal(
    renderer,
    registry,
    input as unknown as NodeJS.ReadStream,
    output as unknown as Writable,
    c,
  );
  // Ширина терминала известна — как в живом REPL (startRepl зовёт refreshContext).
  renderer.refreshContext(40);

  const pending = terminal.line('› ');
  withEnv({ NO_COLOR: '1', COLORTERM: 'truecolor' }, () => {
    input.write('/');
  });
  await settle();
  const frame = lastFrame(text);
  const marked = frame.filter((line) => line.startsWith('> '));
  assert.equal(marked.length, 1, 'в кадре нет ровно одного маркера «>»');
  for (const line of frame) {
    if (line.trim() === '') continue;
    assert.ok(cellWidth(line) <= 40, `при 40 колонках строка занимает ${cellWidth(line)} ячеек: ${line}`);
  }
  // Маркер — текстовый: при NO_COLOR (и truecolor в среде) в кадре нет SGR-краски.
  // SGR ищется кодом, а не regex с управляющим символом: та же граница, что в тесте
  // «вывод названий не содержит управляющих последовательностей».
  const ESC = String.fromCharCode(0x1b);
  const hasSgr = text.split(ESC + '[').some((tail) => /^[0-9;]*m/.test(tail));
  assert.ok(!hasSgr, 'в выводе появился ANSI-цвет при NO_COLOR');
  terminal.close();
  await pending;
});

// --- CLI-UI-3e: стрелочный выбор проектов, чатов и персон ---
// /use, /open и /talk без аргумента открывают тот же общий picker, что реестр команд и
// очередь: окно не больше 8 строк длинного списка, ←/→ листают страницы, Enter делает
// ровно тот же выбор, что та же команда с аргументом, и ровно один раз; Esc закрывает
// без действия. Быстрые пути с номером или id остаются теми же.

const MANY_PROJECTS = Array.from({ length: 12 }, (_, index) => ({
  id: `p${index + 1}`, name: `Проект ${index + 1}`, sessionCount: index,
}));
const MANY_SESSIONS: SessionDto[] = Array.from({ length: 12 }, (_, index) => ({
  id: `s${index + 1}`, name: `Чат ${index + 1}`, projectId: 'p1', status: 'active', updatedAt: '2026-11-27T10:00:00Z',
}));
const MANY_PERSONAS = Array.from({ length: 12 }, (_, index) => ({
  id: `per${index + 1}`, name: `Персона ${index + 1}`, handle: `per${index + 1}`, projectId: 'p1',
}));

/**
 * Строки окна выбора в кадре зоны: строка пункта — маркер «>» или отступ и сам текст
 * пункта. Текстовый список тех же данных (`/projects`) отличается: у его строк после
 * отступа стоит номер, поэтому в окно он не попадает.
 */
function windowLines(frame: string[], prefixes: string[]): string[] {
  return frame.filter((line) =>
    (line.startsWith('> ') || line.startsWith('  ')) && prefixes.some((prefix) => line.slice(2).startsWith(prefix)));
}

/** Индекс строки с маркером в окне. */
function markedIndex(lines: string[]): number {
  return lines.findIndex((line) => line.startsWith('> '));
}

test('CLI-UI-3e c1: /use без аргумента — окно проектов с «Личное»; ↓ и Enter выбирают ровно один проект', async () => {
  const { fetch, calls } = makeFetch([{ match: /\/api\/projects$/, method: 'GET', body: PROJECTS }]);
  const registry = createCommandRegistry();
  const { c, out } = makeCtx(fetch);
  const repl = openRepl(c, registry);
  await settle();

  repl.send('/use');
  await settle();
  const shown = out();
  assert.ok(shown.includes('> AI Home · 2 чат(ов)'), 'первый пункт не выбран и не помечен');
  assert.ok(shown.includes('  Домашняя инфраструктура · 0 чат(ов)'), 'второй пункт не в окне');
  assert.ok(shown.includes(`  ${PERSONAL_LABEL}`), '«Личное» не в списке выбора');
  assert.equal(calls.filter((call) => call.url.includes('/api/projects')).length, 1, '/use без аргумента сделал не один GET projects');

  // ↓ — тот же общий picker, что у реестра команд: маркер переходит на второй пункт.
  repl.send('\x1b[B');
  await settle();
  assert.ok(out().includes('> Домашняя инфраструктура'), 'маркер не перешёл на второй пункт');

  // Enter — ровно тот же выбор, что `/use 1`: тот же итог, та же применённая запись.
  repl.send('\r');
  await settle();
  assert.equal(c.ctx.current.projectId, 'p2', 'выбран не второй проект');
  assert.ok(out().includes('Проект выбран: Домашняя инфраструктура · p2'), 'итог выбора не назван полным текстом пункта');
  // Повторный Enter после закрытого выбора: второго выполнения той же команды нет.
  repl.send('\r');
  await settle();
  assert.equal(calls.filter((call) => call.url.includes('/api/projects')).length, 1, 'повторный Enter повторил выбор');
  assert.equal(c.ctx.current.projectId, 'p2', 'повторный Enter выбрал другой пункт');

  repl.send('/quit');
  assert.equal(await repl.done(), 0);
});

test('CLI-UI-3e c1: /open без аргумента — чаты текущего контекста; Enter открывает ровно один чат', async () => {
  const { fetch, calls } = makeFetch([
    { match: /\/api\/projects$/, method: 'GET', body: PROJECTS },
    { match: /\/api\/projects\/p1\/sessions$/, method: 'GET', body: PROJECT_SESSIONS },
    { match: /\/api\/projects\/p1\/sessions\/s1\/history$/, method: 'GET', body: [] },
  ]);
  const registry = createCommandRegistry();
  const { c, out } = makeCtx(fetch);
  await runner(registry, c)('/use', ['1']);

  const repl = openRepl(c, registry);
  repl.send('/open');
  await settle();
  assert.ok(out().includes('> Макет терминала · active'), 'чат текущего контекста не в окне выбора');

  repl.send('\r');
  await settle();
  assert.equal(c.ctx.current.chat?.id, 's1', 'Enter открыл не выбранный чат');
  assert.ok(out().includes('── AI Home / Макет терминала · s1'), 'открытый чат не назван полным текстом');
  const historyCalls = () => calls.filter((call) => call.url.includes('/history')).length;
  assert.equal(historyCalls(), 1, 'Enter открыл чат не один раз');

  // Второй Enter: выбор закрыт своим submit(), второй history-запрос и второй чат — нет.
  repl.send('\r');
  await settle();
  assert.equal(historyCalls(), 1, 'повторный Enter открыл чат второй раз');

  repl.send('/quit');
  assert.equal(await repl.done(), 0);
});

// /talk без аргумента — стрелочный выбор персон (CLI-UI-3e): граница --no-tui, возвращённая
// финальным ревью 17cc4b83. Таблица «команда → диалог/текст» — контракт TUI (там /talk —
// текст, см. tui-jsvision-app.test.ts); в REPL его прежний путь и прежний тест живы.
test('CLI-UI-3e c1 c4: /talk без аргумента — персоны контекста; Enter создаёт ровно один чат', async () => {
  const { fetch, calls } = makeFetch([
    { match: /\/api\/projects$/, method: 'GET', body: PROJECTS },
    { match: /\/api\/personas\?scope=context&projectId=p1$/, method: 'GET', body: PERSONAS },
    { match: /\/api\/personas\/per1\/chats$/, method: 'POST', body: { id: 'n2', name: 'Чат с Софьей', projectId: 'p1', status: 'starting' } },
    { match: /\/api\/projects\/p1\/sessions\/n2\/history$/, method: 'GET', body: [] },
  ]);
  const registry = createCommandRegistry();
  const { c, out } = makeCtx(fetch);
  await runner(registry, c)('/use', ['1']);

  const repl = openRepl(c, registry);
  repl.send('/talk');
  await settle();
  assert.ok(out().includes('> Софья · sofya · проект'), 'персона не в окне выбора');

  repl.send('\r');
  await settle();
  assert.equal(calls.filter((call) => call.method === 'POST').length, 1, 'Enter создал не один чат');
  assert.equal(c.ctx.current.chat?.id, 'n2', 'созданный чат не стал открытым');
  assert.ok(out().includes('Новый чат с персоной создан.'), 'создание не сказано');

  // Двойной Enter: выбор закрыт первым Enter'ом — второго POST создания нет никогда.
  repl.send('\r');
  await settle();
  assert.equal(calls.filter((call) => call.method === 'POST').length, 1, 'двойной Enter создал второй чат');

  repl.send('/quit');
  assert.equal(await repl.done(), 0);
});

// Граница --no-tui (17cc4b83): таблица «команда → диалог» — контракт TUI, REPL её отметку
// не ставит. Здесь проверяется ровно её смысл: табличные команды в живом REPL печатают
// текст, а стрелочный выбор живут только прежние команды CLI-UI-3e (/use, /open, /talk).
test('--no-tui: табличные команды в REPL остаются текстом; стрелочный выбор — только /use, /open, /talk (17cc4b83)', async () => {
  const { fetch } = makeFetch([
    { match: /\/api\/projects$/, method: 'GET', body: PROJECTS },
    { match: /\/api\/projects\/p1\/sessions$/, method: 'GET', body: [chatWithSettings()] },
    { match: /\/api\/projects\/p1\/sessions\/s1$/, method: 'GET', body: chatWithSettings() },
    { match: /\/api\/projects\/p1\/sessions\/s1\/history$/, method: 'GET', body: [] },
    { match: /\/api\/personas\?scope=context&projectId=p1$/, method: 'GET', body: PERSONAS },
    { match: /\/api\/models$/, method: 'GET', body: { models: MODELS } },
  ]);
  const registry = createCommandRegistry();
  const { c, out } = makeCtx(fetch);
  // Живой контекст — до открытия REPL: startRepl ставит свои швы (openList) при входе,
  // шов до его создания был бы затёртым (тот же порядок, что у живой формы).
  const repl = openRepl(c, registry);
  await runner(registry, c)('/use', ['1']);
  await runner(registry, c)('/open', ['1']);
  assert.equal(c.ctx.current.chat?.id, 's1', 'тест без открытого чата: /persona, /model, /mode недоступны');
  // Причина прямо здесь: /persona без открытого чата отвечает «Сначала откройте чат» и
  // не делает ни одной строки списка — весь тест тогда падает на первой подсказке.
  assert.ok(!out().includes('Сначала откройте чат'), 'REPL отвечает «нет открытого чата»');

  // Табличные команды: текст, не окно выбора (прежний формат и прежние подсказки).
  // Окно выбора рисуется «> …» сразу после строки — «…\n> …»; в печатном списке та же
  // строка идёт с отступом «   …» — проверка различает их по началу строки.
  const textOf = async (cmd: string, marker: string, hint: string): Promise<void> => {
    const before = out();
    // «Выполнить как набрано» — тот же путь человека, который закрыл подсказку Esc'ом:
    // Enter по открытому списку completion'а выполняет первый пункт (штатный смысл
    // редактора CLI-UI-3b), а после Esc выполняется набранный текст (тот же приём,
    // что в тесте S2 /c5 «Esc … повторный Enter — обычная ошибка»).
    repl.send(`\x1e${cmd}`);
    await settle();
    repl.send('\x1b');
    await settle();
    repl.send('\r');
    const ran = await waitForLine(out, hint);
    assert.ok(ran, `${cmd} не дал прежней подсказки; вывод: ${JSON.stringify(out().slice(before.length))}`);
    const added = out().slice(before.length);
    assert.ok(!added.includes(`\n> ${marker}`), `${cmd} открыл стрелочный выбор в REPL (граница --no-tui)`);
  };
  // /talk — стрелочный выбор прежних команд живёт (CLI-UI-3e): его окно видно сразу.
  repl.send('/talk');
  const picked = await waitForLine(out, '> Софья · sofya · проект');
  assert.ok(picked, 'REPL не показал окно выбора /talk: строки композера не доходят до реестра');
  await textOf('/projects', 'AI Home', 'стрелками: /use без аргумента');
  await textOf('/chats', 'Чат с настройками', 'стрелками: /open без аргумента');
  await textOf('/persona', 'Софья', 'Назначить: /persona <n|id>');
  await textOf('/model', 'opus', 'Выбрать: /model <n|значение>.');
  await textOf('/mode', 'bypass', 'Сменить: /mode <режим>.');
  assert.ok(out().includes('Проекты:'), '/projects не напечатал список');
  assert.ok(out().includes('Модель чата · sonnet'), '/model не назвал текущее значение текстом');

  repl.send('/quit');
  assert.equal(await repl.done(), 0);
});

test('CLI-UI-3e c2: 12 проектов и «Личное» — окно не больше 8 строк; ↓ ведёт окно за выбором, ←/→ листают страницы, маркер всегда видим; Esc — 0 вызовов', async () => {
  const { fetch, calls } = makeFetch([{ match: /\/api\/projects$/, body: MANY_PROJECTS }]);
  const registry = createCommandRegistry();
  const { c } = makeCtx(fetch);
  const repl = openTtyRepl(c, registry);
  // Пункты выбора проектов: 12 проектов сервера + «Личное» последним — тот же состав,
  // что у текстового /projects.
  const POINTS = ['Проект ', 'Личное '];
  await settle();

  repl.send('/use');
  repl.send('\r'); // Enter по дописанной команде: выполнить — и открыть окно выбора
  await settle();
  let lines = windowLines(lastFrame(repl.out()), POINTS);
  assert.equal(lines.length, 8, 'окно показывает не 8 пунктов из 13');
  assert.ok(lines[0]!.startsWith('> Проект 1'), 'первый пункт не выбран и не помечен');
  assert.ok(!lines.some((line) => line.includes('Проект 9')), 'девятый пункт виден в окне');

  // ↓ до нижнего края окна: окно подтягивается за выбором, маркер остаётся видимым.
  for (let step = 0; step < 7; step += 1) repl.send('\x1b[B');
  await settle();
  lines = windowLines(lastFrame(repl.out()), POINTS);
  assert.equal(markedIndex(lines), 7, 'маркер не у выбранного пункта окна');
  assert.ok(lines[7]!.startsWith('> Проект 8'), 'выбран не восьмой пункт');

  // Ещё один ↓: окно прокручивается, первого пункта уже нет — маркер всё ещё виден.
  repl.send('\x1b[B');
  await settle();
  lines = windowLines(lastFrame(repl.out()), POINTS);
  assert.equal(lines.length, 8, 'после прокрутки окно шире 8 строк');
  assert.ok(!lines.some((line) => line.includes('Проект 1 ')), 'окно не прокрутилось за выбором');
  assert.equal(markedIndex(lines), 7, 'после прокрутки маркер не виден');
  assert.ok(lines[7]!.startsWith('> Проект 9'), 'выбран не девятый пункт');

  // → — следующая страница; за границей списка — последний пункт («Личное»), он видим.
  repl.send('\x1b[C');
  await settle();
  lines = windowLines(lastFrame(repl.out()), POINTS);
  assert.equal(lines.length, 8, 'на последней странице окно шире 8 строк');
  assert.equal(markedIndex(lines), 7, 'последний пункт не виден в окне');
  assert.ok(lines[7]!.startsWith('> Личное'), '→ не довёл до последнего пункта');

  // ← — назад на страницу: выбор на пункте пятом по счёту, маркер снова виден.
  repl.send('\x1b[D');
  await settle();
  lines = windowLines(lastFrame(repl.out()), POINTS);
  assert.equal(markedIndex(lines), 0, 'после ← маркер не виден');
  assert.ok(lines[0]!.startsWith('> Проект 5'), '← не вернул на прежнюю страницу');

  // Esc закрывает выбор без действия: поздние ↓ и Enter не выбирают старый пункт.
  repl.send('\x1b');
  assert.ok(await waitKey(repl.input, 'escape'), 'одиночный Esc не был распознан');
  assert.equal(windowLines(lastFrame(repl.out()), POINTS).length, 0, 'Esc не закрыл окно выбора');
  const before = calls.length;
  repl.send('\x1b[B');
  repl.send('\r');
  await settle();
  assert.equal(c.ctx.current.projectId, null, 'после Esc старый пункт всё же выбран');
  assert.equal(calls.length, before, 'после Esc был ещё один сетевой вызов');

  repl.send('/quit\r'); // raw-форма: строка выполняется только Enter'ом
  assert.equal(await repl.done(), 0);
});

test('CLI-UI-3e c2: 12 чатов и 12 персон — то же окно 8 и те же страницы: отдельной машины под каждый список нет', () => {
  const chats = openListPicker(MANY_SESSIONS, chatLine);
  assert.equal(chats.count, 12);
  assert.equal(chats.visibleLines().length, 8, 'окно чатов шире 8 строк');
  assert.ok(chats.visibleLines()[0]!.startsWith('> Чат 1 ·'), 'первый чат не выбран');
  chats.page(1);
  const chatLines = chats.visibleLines();
  assert.equal(chatLines.length, 8, 'после страницы окно чатов шире 8 строк');
  assert.equal(markedIndex(chatLines), 7, 'после страницы маркер не виден');
  assert.ok(chatLines[7]!.startsWith('> Чат 9 ·'), '→ не перенес чаты на следующую страницу');

  const personas = openListPicker(MANY_PERSONAS, personaLine);
  assert.equal(personas.visibleLines().length, 8, 'окно персон шире 8 строк');
  personas.move(1);
  assert.ok(personas.visibleLines()[1]!.startsWith('> Персона 2 ·'), '↓ не двигает выбор в списке персон');
  personas.close();
  assert.equal(personas.submit(), null, 'Esc вернул пункт персоны');
});

test('CLI-UI-3e c3: быстрые пути не сломаны: /use 0, /use N, /open N, /open id, /talk N', async () => {
  const { fetch, calls } = makeFetch([
    { match: /\/api\/projects$/, method: 'GET', body: PROJECTS },
    { match: /\/api\/projects\/p1\/sessions$/, method: 'GET', body: PROJECT_SESSIONS },
    { match: /\/api\/projects\/p1\/sessions\/s1\/history$/, method: 'GET', body: [] },
    { match: /\/api\/chats\/s1$/, method: 'GET', body: PROJECT_SESSIONS[0] },
    { match: /\/api\/personas\?scope=context&projectId=p1$/, method: 'GET', body: PERSONAS },
    { match: /\/api\/personas\/per1\/chats$/, method: 'POST', body: { id: 'n4', name: 'Чат с Софьей', projectId: 'p1', status: 'starting' } },
    { match: /\/api\/projects\/p1\/sessions\/n4\/history$/, method: 'GET', body: [] },
  ]);
  const registry = createCommandRegistry();
  const { c, errs } = makeCtx(fetch);
  const run = runner(registry, c);

  await run('/use', ['0']);
  assert.equal(c.ctx.current.projectId, null, '/use 0 не выбрал личное пространство');

  await run('/open', ['s1']);
  assert.equal(c.ctx.current.chat?.id, 's1', '/open <id> не открыл чат');

  await run('/use', ['2']);
  assert.equal(c.ctx.current.projectId, 'p2', '/use <номер> не выбрал проект');

  await run('/use', ['1']);
  assert.equal(c.ctx.current.projectId, 'p1', '/use <номер> не выбрал первый проект');

  // Номер за списком и «последний номер» (позиция «Личного» в стрелочном списке) —
  // прежний ответ об отсутствии: быстрый путь резолвится по проектам, «Личное» в нём
  // остаётся строкой 0, а не последним номером.
  await run('/use', ['3']);
  await run('/use', ['99']);
  assert.equal(errs().split('Проект не найден').length - 1, 2, 'несуществующий номер не назван честно');
  assert.equal(c.ctx.current.projectId, 'p1', 'несуществующий номер изменил контекст');

  await run('/open', ['1']);
  assert.equal(c.ctx.current.chat?.id, 's1', '/open <номер> не открыл чат текущего контекста');

  await run('/talk', ['1']);
  assert.equal(calls.filter((call) => call.method === 'POST').length, 1, '/talk <номер> создал не один чат');
  assert.equal(c.ctx.current.chat?.id, 'n4', '/talk <номер> не открыл созданный чат');
});

test('CLI-UI-3e c3: /projects, /chats и /personas остаются текстовыми списками и печатают подсказку о стрелочном входе', async () => {
  const { fetch } = makeFetch([
    { match: /\/api\/projects$/, method: 'GET', body: PROJECTS },
    { match: /\/api\/projects\/p1\/sessions$/, method: 'GET', body: PROJECT_SESSIONS },
    { match: /\/api\/personas\?scope=context&projectId=p1$/, method: 'GET', body: PERSONAS },
  ]);
  const registry = createCommandRegistry();
  const { c, out } = makeCtx(fetch);
  const run = runner(registry, c);

  await run('/projects');
  assert.ok(out().includes('1  AI Home · 2 чат(ов)'), 'список проектов изменил формат');
  assert.ok(out().includes('стрелками: /use без аргумента'), '/projects не сказал про стрелочный вход');

  await run('/use', ['1']);
  await run('/chats');
  assert.ok(out().includes('1  Макет терминала · s1 · active'), 'список чатов изменил формат');
  assert.ok(out().includes('стрелками: /open без аргумента'), '/chats не сказал про стрелочный вход');

  await run('/personas');
  assert.ok(out().includes('1  Софья · sofya · проект'), 'список персон изменил формат');
  // Подсказка — прежняя (CLI-UI-3e, возвращена 17cc4b83): /talk в REPL — стрелочный выбор.
  assert.ok(out().includes('стрелками: /talk без аргумента'), '/personas не сказал про стрелочный вход');

  // Без шва REPL'а (тест команды напрямую) стрелочного выбора нет: /use печатает тот же
  // список текстом и ту же подсказку — пустого ответа не бывает.
  await run('/use', []);
  assert.ok(out().includes('0  Личное · чаты без проекта'), '/use без REPL не напечатал список');
  assert.ok(out().includes('стрелками: /use без аргумента'), '/use без REPL не сказал про стрелочный вход');
});

test('CLI-UI-3e c4: поздний ответ старого /use не открывает picker поверх нового выбора и не меняет контекст', async () => {
  const calls: Call[] = [];
  let releaseLate: (() => void) | null = null;
  let slowUsed = false;
  const impl: FetchImpl = async (input, init) => {
    const url = String(input);
    calls.push({ method: (init?.method ?? 'GET').toUpperCase(), url, body: undefined });
    if (url.includes('/api/projects') && !slowUsed) {
      slowUsed = true; // первый список идёт медленно: это и есть older выбор
      await new Promise<void>((resolve) => { releaseLate = resolve; });
    }
    return jsonResponse(url.includes('/api/projects') ? PROJECTS : []);
  };
  const registry = createCommandRegistry();
  const { c, out } = makeCtx(impl);
  const opened: number[] = [];
  c.openList = <T,>(request: ListChoice<T>) => { opened.push(request.items.length); };
  const run = runner(registry, c);

  const late = run('/use', []); // older: медленный список
  await run('/use', ['2']); // newer: применён сразу
  assert.equal(c.ctx.current.projectId, 'p2', 'новый выбор не применён');
  releaseLate!();
  await late;
  assert.deepEqual(opened, [], 'поздний список открыл picker поверх нового контекста');
  assert.ok(!out().includes('Проект выбран: AI Home'), 'поздний ответ всё же применил older выбор');
});

// Путь выбора с отказом API (CLI-UI-3e c4) — прежний /talk-путь: он держит границу
// --no-tui, возвращённую финальным ревью 17cc4b83 (таблица — контракт TUI, её тесты —
// в tui-jsvision-app.test.ts).
test('CLI-UI-3e c4: отказ API на пути выбора — строка renderer’а, живой REPL и ровно одна попытка POST', async () => {
  const { fetch, calls } = makeFetch([
    { match: /\/api\/projects$/, method: 'GET', body: PROJECTS },
    { match: /\/api\/personas\?scope=context&projectId=p1$/, method: 'GET', body: PERSONAS },
    { match: /\/api\/personas\/per1\/chats$/, method: 'POST', status: 403, body: { error: 'Недостаточно прав для хода в этом проекте' } },
  ]);
  const registry = createCommandRegistry();
  const { c, out, errs } = makeCtx(fetch);
  await runner(registry, c)('/use', ['1']);

  const repl = openRepl(c, registry);
  repl.send('/talk');
  await settle();
  assert.ok(out().includes('> Софья · sofya · проект'), 'персона не в окне выбора');

  repl.send('\r');
  await settle();
  assert.ok(errs().includes('Недостаточно прав'), 'отказ выбора не напечатан строкой renderer’а');
  assert.equal(calls.filter((call) => call.method === 'POST').length, 1, 'отказанный POST повторился сам');
  assert.equal(c.ctx.current.chat, null, 'отказанный чат стал открытым');

  // Живой REPL: следующая команда работает как обычно (локальная — без новых запросов).
  const before = calls.length;
  repl.send('/history');
  await settle();
  assert.ok(out().includes('Сначала откройте чат'), 'REPL не продолжился после отказа выбора');
  assert.equal(calls.length, before, 'отказ выбора породил повторный запрос');

  repl.send('/quit');
  assert.equal(await repl.done(), 0);
});

test('CLI-UI-3e c5: строки выбора проектов, чатов и персон при 40 колонках не шире 40 ячеек; на узкой ширине сжимаются, а не разъезжаются', () => {
  const projects = [
    { id: 'p1', name: 'Длинное имя проекта домашней инфраструктуры и медиа', meta: '12 чат(ов)' },
    { id: 'p2', name: 'Проект', meta: '0 чат(ов)' },
  ];
  const chats: SessionDto[] = [
    { id: 's1', name: 'Длинное имя чата, которое на сорока колонках должно сжиматься, а не разъезжать', projectId: 'p1', status: 'active', updatedAt: '2026-11-27T10:00:00Z' },
  ];
  const personas = [
    { id: 'per1', name: 'Длинное имя персоны для проверки ширины строки выбора', handle: 'long-handle-name', projectId: 'p1' },
  ];
  const check = (width: number): void => {
    for (const line of openListPicker(projects, projectChoiceLine, width).visibleLines()) {
      assert.ok(cellWidth(line) <= width, `при ${width} строка проекта занимает ${cellWidth(line)} ячеек: ${line}`);
    }
    for (const line of openListPicker(chats, chatLine, width).visibleLines()) {
      assert.ok(cellWidth(line) <= width, `при ${width} строка чата занимает ${cellWidth(line)} ячеек: ${line}`);
    }
    for (const line of openListPicker(personas, personaLine, width).visibleLines()) {
      assert.ok(cellWidth(line) <= width, `при ${width} строка персоны занимает ${cellWidth(line)} ячеек: ${line}`);
    }
  };
  for (const width of [40, 30, 24]) check(width);
  // Маркер и текст остаются: сжатие не убирает «>» и не оставляет пустую строку.
  const marked = openListPicker(projects, projectChoiceLine, 40).visibleLines();
  assert.ok(marked[0]!.startsWith('> '), 'после сжатия маркер не на строке пункта');
  assert.ok(marked[0]!.length > 2, 'после сжатия от строки пункта ничего не осталось');
});

// ─── CLI-UI-3f: контекстная «?»-справка ───
// «?» на пустом вводе — временная текстовая справка перед строкой ввода: режим той же
// зоны ввода, не второй readline и не overlay поверх истории. Состояние выбирается по
// фактам LiveSession и активного picker'а: разрешение ближе выбора, выбор ближе возврата
// текста «Стопа», возврат ближе занятого хода; иначе покой. /help и «?» печатают один
// набор строк: команды из реестра по правилу доступности и клавиши текущего состояния.

/** Строки блока клавиш: от заголовка «Клавиши · …» до конца справки. */
function helpKeyLines(lines: string[]): string[] {
  const at = lines.findIndex((line) => line.startsWith('Клавиши ·'));
  return at < 0 ? [] : lines.slice(at);
}

/** Последний блок справки в выводе: от последнего заголовка до конца текста. */
function lastHelpBlock(text: string): string {
  const at = text.lastIndexOf('Клавиши ·');
  return at < 0 ? '' : text.slice(at);
}

test('CLI-UI-3f c1: состояния справки описывают только реальные клавиши; Ctrl+Enter, Стоп по Esc и always не рекламируются', () => {
  const registry = createCommandRegistry();
  const states: Array<[HelpState, string[]]> = [
    ['idle', ['Enter', '/', 'Tab', '↑/↓', 'Esc']],
    ['busy', ['Enter', 'очередь', '/stop', 'Ctrl+C']],
    ['permission', ['↑/↓ + Enter', '1 или y', '3, n или Enter']],
    ['picker', ['↑/↓', '←/→', 'Enter', 'Esc']],
    ['afterStop', ['/restore', 'Enter']],
  ];
  const allKeys: string[] = [];
  for (const [state, needles] of states) {
    const keys = helpKeyLines(helpLines(registry, state));
    assert.ok(keys.length > 0, `для состояния «${state}» справка без блока клавиш`);
    for (const needle of needles) {
      assert.ok(keys.some((line) => line.includes(needle)), `для состояния «${state}» не названа клавиша «${needle}»`);
    }
    allKeys.push(keys.join('\n'));
  }
  const joined = allKeys.join('\n');
  // Только реальные клавиши: steer в активный ход в CLI нет, ход по Esc не останавливается,
  // постоянное разрешение снимается только в веб-морде.
  assert.ok(!joined.includes('Ctrl+Enter'), 'справка рекламирует Ctrl+Enter: steer в CLI нет');
  assert.ok(!joined.toLowerCase().includes('always'), 'справка рекламирует always: постоянного разрешения в CLI нет');
  assert.ok(!/Esc[^\n]*Стоп|Стоп[^\n]*Esc/.test(joined), 'справка рекламирует Стоп по Esc: Esc скрывает список');
  // /restore — только в состоянии с сохранённым текстом: в покое и в занятом ходе его строки нет.
  assert.ok(!helpKeyLines(helpLines(registry, 'idle')).join('\n').includes('/restore'), 'в покое справка обещала /restore без сохранения');
  assert.ok(!helpKeyLines(helpLines(registry, 'busy')).join('\n').includes('/restore'), 'в занятом ходе справка обещала /restore');
});

test('CLI-UI-3f c2: «?» на пустом буфере открывает и повторно закрывает справку: 0 SendMessage и 0 RespondPermission; «?» в непустом буфере остаётся текстом', async () => {
  const { live, calls } = fakeLiveSession(false);
  const { c, out } = makeCtx(makeFetch([{ match: /.*/, body: [] }]).fetch);
  const registry = createCommandRegistry();
  const repl = openRepl(c, registry, live);
  await settle();

  // Первый «?» открывает справку: плоский блок перед строкой ввода, ровно один.
  repl.send('?');
  await settle();
  const opened = out();
  assert.ok(opened.includes('Клавиши · готов к вводу'), '«?» не открыл справку');
  assert.ok(opened.includes('Команды:'), 'справка потеряла список команд');
  assert.equal(opened.split('Клавиши ·').length - 1, 1, 'блок справки напечатан более одного раза');
  assert.equal(calls.length, 0, '«?» отправил сообщение или ответил на запрос');

  // Повторный «?» закрывает её: ничего не печатается заново и ничего не отправляется.
  const at = out().length;
  repl.send('?');
  await settle();
  assert.equal(out().slice(at), '', 'повторный «?» не закрыл справку или напечатал что-то снова');
  assert.equal(calls.length, 0, 'повторный «?» отправил сообщение или ответил на запрос');

  // Esc закрывает справку тем же жестом — молча.
  repl.send('?');
  await settle();
  const at2 = out().length;
  repl.send('\x1b');
  await settle();
  assert.equal(out().slice(at2), '', 'Esc не закрыл справку молча');

  // «?» в непустом буфере — символ текста: строка идёт обычным путём, справка не открывается.
  const at3 = out().length;
  repl.send('что?');
  await settle();
  assert.ok(calls.includes('send:что?'), '«?» в тексте не остался частью сообщения');
  assert.ok(!out().slice(at3).includes('Клавиши ·'), '«?» в тексте открыл справку');

  repl.send('/quit');
  assert.equal(await repl.done(), 0);
});

test('CLI-UI-3f c2: /help и «?» — один набор строк текущего состояния', async () => {
  const { fetch } = makeFetch([{ match: /.*/, body: [] }]);
  const registry = createCommandRegistry();
  const { c, out } = makeCtx(fetch);
  const repl = openRepl(c, registry);
  await settle();

  repl.send('?');
  await settle();
  const viaHelp = out();
  assert.ok(viaHelp.includes('Клавиши · готов к вводу'), '«?» не открыл справку');
  const expected = helpLines(registry, 'idle', c);
  for (const line of expected) {
    assert.ok(viaHelp.includes(line), `справка «?» без строки: ${line}`);
  }

  const at = viaHelp.length;
  repl.send('/help');
  await settle();
  const printed = out().slice(at);
  for (const line of expected) {
    assert.ok(printed.includes(line), '/help без той же строки: ' + line);
  }

  repl.send('/quit');
  assert.equal(await repl.done(), 0);
});

test('CLI-UI-3f c1/c3: «?» в открытом выборе не выбирает пункт: справка состояния «выбор» показана, ↑ продолжает водить тот же выбор', async () => {
  const { fetch, calls } = makeFetch([{ match: /\/api\/projects$/, method: 'GET', body: PROJECTS }]);
  const registry = createCommandRegistry();
  const { c, out } = makeCtx(fetch);
  const repl = openRepl(c, registry);
  await settle();

  // Стрелочный выбор проектов (CLI-UI-3e): окно открыто.
  repl.send('/use');
  await settle();
  assert.ok(out().includes('> AI Home · 2 чат(ов)'), 'окно выбора не открылось');

  // «?» — жест зоны ввода: не «Enter по пункту», не сетевой вызов; вместо окна — справка выбора
  // (тот же assist-слот, что в макете: helpRows вместо списка, не overlay поверх истории).
  const before = calls.length;
  repl.send('?');
  await settle();
  assert.ok(lastHelpBlock(out()).includes('Клавиши · выбор'), '«?» не открыл справку состояния «выбор»');
  assert.ok(lastHelpBlock(out()).includes('←/→'), 'в справке выбора нет страниц ←/→');
  assert.equal(calls.length, before, '«?» в picker сделал сетевой вызов');
  assert.equal(c.ctx.current.projectId, null, '«?» выбрал пункт');

  // Выбор жив за справкой: ↑ ведёт его по-прежнему (виден не маркер, а результат),
  // Enter выбирает ровно тот же путь, что с аргументом, — и второй «?» закрывает справку.
  repl.send('\x1b[B');
  await settle();
  repl.send('\r');
  await settle();
  assert.equal(c.ctx.current.projectId, 'p2', 'Enter за справкой выбрал не второй пункт');
  assert.equal(calls.filter((call) => call.url.includes('/api/projects')).length, 1, 'выбор за справкой повторил GET projects');

  repl.send('/quit');
  assert.equal(await repl.done(), 0);
});

test('CLI-UI-3f c1: в состоянии разрешения «?» не отвечает на запрос и не открывает справку: её роль говорит сам диалог', async () => {
  const { c, controller, hub, out } = makeLiveHarness();
  await controller.open({ id: 's1', name: 'Чат', projectId: null, status: 'active' });
  controller.flushBuffered();
  const registry = createCommandRegistry();
  const repl = openRepl(c, registry, controller);
  await settle();

  hub.emit(permissionRequestMsg('p-7'));
  await settle();
  assert.ok(out().includes('> отклонить'), 'выбор разрешения не открылся');

  // «?» — не ответ: запрос жив, 0 отправок; справка не открывается — диалог уже сказал клавиши.
  const at = out().length;
  repl.send('?');
  await settle();
  assert.equal(controller.hasPendingPermission(), true, '«?» ответил на запрос разрешения');
  assert.equal(hub.calls.filter((call) => call.startsWith('perm:')).length, 0, '«?» отправил ответ разрешения');
  assert.ok(!out().slice(at).includes('Клавиши ·'), 'в состоянии разрешения «?» открыл справку вместо диалога');

  // Быстрые пути и выбор работают как раньше: «1» — ровно один allow.
  repl.send('1');
  await settle();
  assert.deepEqual(hub.calls.filter((call) => call.startsWith('perm:')), ['perm:p-7:allow'], 'быстрый путь 1 не дал allow');

  repl.send('/quit');
  assert.equal(await repl.done(), 0);
});

test('CLI-UI-3f c1: после Стоп справка говорит /restore ровно когда есть сохранённый текст', async () => {
  const { c, controller, hub, out } = makeLiveHarness();
  await controller.open({ id: 's1', name: 'Чат', projectId: null, status: 'active' });
  controller.flushBuffered();
  const registry = createCommandRegistry();
  const repl = openRepl(c, registry, controller);
  await settle();

  // В покое без сохранения /restore нет ни в списке команд, ни в клавишах.
  repl.send('?');
  await settle();
  assert.ok(lastHelpBlock(out()).includes('Клавиши · готов к вводу'), 'справка в покое не открылась');
  assert.ok(!out().includes('/restore'), 'без сохранения справка обещала /restore');
  repl.send('?');
  await settle();

  // «Стоп» вернул текст при занятом черновике: сохранение есть — справка после Стоп.
  hub.emit({ type: 'status_changed', sessionId: 's1', status: 'working', lastMessage: null, messageCount: 0 });
  repl.send('\x1eмой черновик');
  await settle();
  hub.emit({ type: 'composer_restore', sessionId: 's1', text: 'реплика из очереди', attachedPaths: null, mode: null });
  await settle();
  assert.equal(controller.canRestore, true, 'сохранение не появилось');

  // Черновик снят (пустая \x1e-строка) — «?» на пустом буфере: состояние «после Стоп».
  repl.send('\x1e');
  await settle();
  repl.send('?');
  await settle();
  assert.ok(lastHelpBlock(out()).includes('Клавиши · после Стоп'), 'справка не перешла в состояние после Стоп');
  assert.ok(lastHelpBlock(out()).includes('/restore'), 'в справке после Стоп нет /restore');

  // Успешный /restore снимает сохранение: следующая справка — снова покой без обещаний.
  // (Предзаполненный текст перед новым «?» снят пустой \x1e-строкой: человек решил не говорить его.)
  repl.send('?');
  await settle();
  repl.send('/restore');
  await settle();
  assert.equal(controller.canRestore, false, 'успешный /restore не снял сохранение');
  hub.emit({ type: 'status_changed', sessionId: 's1', status: 'idle', lastMessage: null, messageCount: 1 });
  repl.send('\x1e');
  await settle();
  repl.send('?');
  await settle();
  assert.ok(lastHelpBlock(out()).includes('Клавиши · готов к вводу'), 'после /restore справка осталась после Стоп');
  assert.ok(!lastHelpBlock(out()).includes('/restore'), 'после /restore справка всё ещё обещает /restore');

  repl.send('/quit');
  assert.equal(await repl.done(), 0);
});

test('CLI-UI-3f c3: смена состояния при открытой справке — следующий кадр о новом состоянии; поздний permission/result не возвращает устаревшую', async () => {
  const { c, controller, hub, out } = makeLiveHarness();
  await controller.open({ id: 's1', name: 'Чат', projectId: null, status: 'active' });
  controller.flushBuffered();
  const registry = createCommandRegistry();
  const repl = openTtyRepl(c, registry, controller);
  await settle();

  // Открытая справка: покой. Кадр зоны — на потоке терминала (repl.out), лента — на out().
  repl.send('?\r');
  await settle();
  assert.ok(repl.out().includes('Клавиши · готов к вводу'), 'в TTY-форме «?» не открыл справку');

  // Начался ход: следующий кадр — о занятом состоянии, не устаревший.
  hub.emit({ type: 'status_changed', sessionId: 's1', status: 'working', lastMessage: null, messageCount: 0 });
  await settle();
  assert.ok(lastHelpBlock(repl.out()).includes('Клавиши · поток и очередь'), 'кадр после смены статуса не о занятом ходе');

  // Пришло разрешение: следующий кадр — о разрешении; лента (заголовок диалога) не перерисовывается.
  hub.emit(permissionRequestMsg('p-8'));
  await settle();
  assert.ok(out().includes('? Разрешение 1 из 1'), 'диалог разрешения не напечатан');
  assert.equal(out().split('? Разрешение 1 из 1').length - 1, 1, 'заголовок диалога перерисован — это перерисовка scrollback');
  assert.ok(lastHelpBlock(repl.out()).includes('Клавиши · разрешение'), 'кадр после пришедшего разрешения не о состоянии «разрешение»');
  assert.ok(lastHelpBlock(repl.out()).includes('1 или y'), 'в справке разрешения нет быстрого пути');

  // Ответ выбранным allow: кадр возвращает справку — о теперешнем состоянии (ход ещё занят).
  repl.send('\x1b[A');
  await settle();
  repl.send('\r');
  await settle();
  assert.deepEqual(hub.calls.filter((call) => call.startsWith('perm:')), ['perm:p-8:allow'], 'Enter не отправил выбранный allow');
  assert.ok(lastHelpBlock(repl.out()).includes('Клавиши · поток и очередь'), 'после ответа справка не вернулась о текущем состоянии');

  // Ход закончился: последний кадр — о покое; первый кадр не вернулся.
  hub.emit({ type: 'status_changed', sessionId: 's1', status: 'idle', lastMessage: null, messageCount: 1 });
  await settle();
  assert.ok(lastHelpBlock(repl.out()).includes('Клавиши · готов к вводу'), 'кадр после конца хода не о покое');

  repl.send('/quit\r');
  assert.equal(await repl.done(), 0);
});

test('CLI-UI-3f c4: справка при 40 колонках не шире 40 ячеек; не-TTY печатает плоский блок один раз и без ANSI при NO_COLOR', () => {
  const registry = createCommandRegistry();
  for (const state of ['idle', 'busy', 'permission', 'picker', 'afterStop'] as const) {
    for (const width of [40, 30, 24]) {
      for (const line of formatHelpLines(helpLines(registry, state), width)) {
        assert.ok(cellWidth(line) <= width, `при ${width} строка справки занимает ${cellWidth(line)} ячеек: ${line}`);
      }
    }
    // Без ширины строки остаются целыми.
    assert.deepEqual(formatHelpLines(helpLines(registry, state)), helpLines(registry, state));
  }
});

test('CLI-UI-3f c4: снимок при 40 колонках — ни одна строка кадра со справкой не шире 40 ячеек', async () => {
  const registry = createCommandRegistry();
  const { c } = makeCtx(makeFetch([{ match: /.*/, body: [] }]).fetch);
  const input = new PassThrough();
  const output = new PassThrough();
  let text = '';
  output.setEncoding('utf8');
  output.on('data', (chunk: string) => { text += chunk; });
  Object.defineProperty(output, 'isTTY', { value: true });
  Object.defineProperty(output, 'columns', { value: 40 });
  const renderer = new TerminalRenderer(output as unknown as Writable, output as unknown as Writable);
  const terminal = new ReplTerminal(
    renderer,
    registry,
    input as unknown as NodeJS.ReadStream,
    output as unknown as Writable,
    c,
  );
  // Ширина терминала известна — как в живом REPL (startRepl зовёт refreshContext).
  renderer.refreshContext(40);
  const pending = terminal.line('› ');
  input.write('?\r');
  await settle();
  const frame = lastFrame(text);
  assert.ok(frame.some((line) => line.startsWith('Клавиши ·')), 'справка не в кадре зоны ввода');
  for (const line of frame) {
    if (line.trim() === '') continue;
    assert.ok(cellWidth(line) <= 40, `при 40 колонках строка кадра занимает ${cellWidth(line)} ячеек: ${line}`);
  }
  terminal.close();
  await pending;
});

test('CLI-UI-3f c4: не-TTY справка — плоский блок без управляющих последовательностей; NO_COLOR не меняет вывод', async () => {
  const { live } = fakeLiveSession(false);
  const { c, out } = makeCtx(makeFetch([{ match: /.*/, body: [] }]).fetch);
  const registry = createCommandRegistry();
  const repl = openRepl(c, registry, live);
  await settle();

  withEnv({ NO_COLOR: '1' }, () => { repl.send('?'); });
  await settle();
  const shown = out();
  assert.ok(shown.includes('Клавиши · готов к вводу'), 'плоская справка не напечатана');
  // Плоский блок: ни ESC, ни маркера выбора, ни cursor-escape — на не-TTY это шум в логе.
  const hasControl = [...shown].some((ch) => {
    const code = ch.charCodeAt(0);
    return (code < 0x20 && ch !== '\n' && ch !== '\t') || code === 0x7f;
  });
  assert.ok(!hasControl, 'в не-TTY выводе справки остались ESC/escape-последовательности');
  assert.ok(!shown.split('\n').some((line) => line.startsWith('> ')), 'в справке появился маркер выбора');
  assert.equal(shown.split('Клавиши ·').length - 1, 1, 'блок справки напечатан более одного раза');

  repl.send('/quit');
  assert.equal(await repl.done(), 0);
});

// ─── Стык CLI-UI-3d × CLI-UI-3f: «?»-справка и выбор разрешения ───
// Одно правило для обеих форм: повторный «?» при открытой справке — жест закрытия
// справки, и он проверяется раньше подтверждения выбранного пункта. При живой справке
// человек спрашивает о состоянии, а не отвечает на запрос: 0 ответов, живой запрос,
// закрытая справка; выбор за справкой жив и подтверждается обычным Enter.

test('CLI-UI-3d/3f стык (строчная форма): повторный «?» при касанном выборе закрывает справку: 0 ответов, запрос жив', async () => {
  const { c, controller, hub, out } = makeLiveHarness();
  await controller.open({ id: 's1', name: 'Чат', projectId: null, status: 'active' });
  controller.flushBuffered();
  const repl = openRepl(c, createCommandRegistry(), controller);
  await settle();

  // В покое открыта «?»-справка.
  repl.send('?');
  await settle();
  assert.ok(lastHelpBlock(out()).includes('Клавиши · готов к вводу'), 'справка не открылась');

  // Пришло разрешение: справка остаётся (её снимает только её жест), диалог открыт под ней.
  hub.emit(permissionRequestMsg('p-9'));
  await settle();
  assert.ok(out().includes('> отклонить'), 'диалог разрешения не открылся');
  assert.ok(lastHelpBlock(out()).includes('Клавиши ·'), 'справка исчезла при приходе разрешения');

  // ↑ касает выбор: поднимает его на «разрешить один раз».
  repl.send('\x1b[A');
  await settle();

  // Повторный «?» — жест закрытия, а не ответ: 0 отправок, запрос жив, справка не печатается снова.
  const at = out().length;
  repl.send('?');
  await settle();
  assert.equal(hub.calls.filter((call) => call.startsWith('perm:')).length, 0, '«?» ответил на запрос разрешения');
  assert.equal(controller.hasPendingPermission(), true, '«?» снял запрос разрешения');
  assert.ok(!out().slice(at).includes('Клавиши ·'), 'после закрытия справка напечатана снова');

  // Выбор за справкой жив и не тронут: пустой Enter подтверждает ровно выбранный allow.
  repl.send('\r');
  await settle();
  assert.deepEqual(hub.calls.filter((call) => call.startsWith('perm:')), ['perm:p-9:allow'], 'Enter за справкой подтвердил не выбранный allow');

  repl.send('/quit');
  assert.equal(await repl.done(), 0);
});

test('CLI-UI-3d/3f стык (raw-форма): «?» при касанном выборе закрывает справку: 0 ответов, запрос жив, выбор подтверждается следующим Enter', async () => {
  const { c, controller, hub } = makeLiveHarness();
  await controller.open({ id: 's1', name: 'Чат', projectId: null, status: 'active' });
  controller.flushBuffered();
  const repl = openTtyRepl(c, createCommandRegistry(), controller);
  await settle();

  // В покое открыта «?»-справка: она в кадре зоны ввода.
  repl.send('?\r');
  await settle();
  assert.ok(lastFrame(repl.out()).some((line) => line.startsWith('Клавиши ·')), 'справка не открылась в кадре');

  // Пришло разрешение: справка остаётся, её снимает только её жест.
  hub.emit(permissionRequestMsg('p-10'));
  await settle();
  assert.ok(lastFrame(repl.out()).some((line) => line.startsWith('Клавиши ·')), 'справка исчезла при приходе разрешения');

  // ↑ касает выбор: поднимает его на «разрешить один раз».
  repl.send('\x1b[A');
  await settle();

  // «?» + Enter: закрывает справку, не отвечает: 0 отправок, запрос жив, буфер потреблён.
  const before = repl.out().length;
  repl.send('?\r');
  await settle();
  assert.equal(hub.calls.filter((call) => call.startsWith('perm:')).length, 0, '«?» ответил на запрос разрешения');
  assert.equal(controller.hasPendingPermission(), true, '«?» снял запрос разрешения');
  const frame = lastFrame(repl.out().slice(before));
  assert.ok(!frame.some((line) => line.startsWith('Клавиши ·')), 'после закрытия справка осталась в кадре');
  assert.ok(!frame.some((line) => line.includes('› ?')), 'буфер «?» остался в кадре: жест не потреблён');
  assert.ok(frame.some((line) => line.startsWith('> разрешить один раз')), 'закрытая справка не вернула выбор в кадр');

  // Выбор за справкой жив и не тронут: Enter подтверждает ровно выбранный allow.
  repl.send('\r');
  await settle();
  assert.deepEqual(hub.calls.filter((call) => call.startsWith('perm:')), ['perm:p-10:allow'], 'Enter за справкой подтвердил не выбранный allow');

  repl.send('/quit\r');
  assert.equal(await repl.done(), 0);
});

// Релизная доработка (вердикт 74335646): «?» — жест, а не набор. При уже сохранённой
// копии съеденного черновика набранный «?» не снимает её в type() и не становится
// ею в noteDraftCandidate: при снятии запроса на строку возвращается исходный текст,
// а не одинокий «?». Регрессия — обе формы ввода.

test('CLI-UI-3d/3f стык (строчная форма): набранный «?» не снимает сохранённую копию и не становится ею: после снятия на строке исходный черновик', async () => {
  const { c, controller, hub } = makeLiveHarness();
  await controller.open({ id: 's1', name: 'Чат', projectId: null, status: 'active' });
  controller.flushBuffered();
  const repl = openRepl(c, createCommandRegistry(), controller);
  await settle();

  hub.emit(permissionRequestMsg('p-11'));
  await settle();

  // Черновик + Enter без касания: текст съеден как неизвестный ответ, копия держится.
  repl.send('\x1eмой черновик');
  await settle();
  repl.send('\r');
  await settle();
  assert.equal(controller.hasPendingPermission(), true, 'съеденный текст снял запрос');

  // Набор «?» — жест, а не новый набор: он не снимает сохранённую копию (type()).
  repl.send('\x1e?');
  await settle();
  // Enter по «?» при живом запросе — не ответ и не черновик: он не становится копией (noteDraftCandidate).
  repl.send('\r');
  await settle();
  assert.equal(controller.hasPendingPermission(), true, '«?» снял запрос разрешения');
  assert.equal(hub.calls.filter((call) => call.startsWith('perm:')).length, 0, '«?» ответил на запрос разрешения');

  // Запрос снят в другом клиенте: на строку возвращается исходный черновик, не одинокий «?».
  hub.emit({ type: 'interaction_resolved', sessionId: 's1', kind: 'permission', id: 'p-11', answers: null, decision: 'allow', approved: null, feedback: null });
  await settle();
  repl.send('\r');
  await settle();
  assert.ok(hub.calls.some((call) => call === 'send:s1:мой черновик'), 'после снятия черновик не вернулся строкой — «?» его съел');
  assert.ok(!hub.calls.some((call) => call === 'send:s1:?'), 'одинокий «?» ушёл строкой вместо черновика');

  repl.send('/quit');
  assert.equal(await repl.done(), 0);
});

test('CLI-UI-3d/3f стык (raw-форма): набранный «?» не снимает сохранённую копию: после снятия черновик возвращается в кадр строки', async () => {
  const { c, controller, hub } = makeLiveHarness();
  await controller.open({ id: 's1', name: 'Чат', projectId: null, status: 'active' });
  controller.flushBuffered();
  const repl = openTtyRepl(c, createCommandRegistry(), controller);
  await settle();

  hub.emit(permissionRequestMsg('p-12'));
  await settle();

  // Черновик набран на raw-строке и выполнен Enter'ом: текст съеден, копия держится.
  repl.send('мой черновик');
  await settle();
  repl.send('\r');
  await settle();
  assert.equal(controller.hasPendingPermission(), true, 'съеденный текст снял запрос');

  // Набор «?» — жест, а не новый набор: копия не снимается (type()). Человек передумал — снял «?».
  repl.send('?');
  await settle();
  repl.send('\x7f');
  await settle();

  // Запрос снят в другом клиенте: черновик возвращается в кадр строки, а не одинокий «?».
  hub.emit({ type: 'interaction_resolved', sessionId: 's1', kind: 'permission', id: 'p-12', answers: null, decision: 'allow', approved: null, feedback: null });
  await settle();
  assert.ok(lastFrame(repl.out()).some((line) => line.includes('мой черновик')), 'после снятия черновика нет в кадре — «?» его съел');

  // Тот же черновик без повторного набора: Enter отправляет его ходом.
  repl.send('\r');
  await settle();
  assert.ok(hub.calls.some((call) => call === 'send:s1:мой черновик'), 'по Enter ушло не сохранённое');
  assert.ok(!hub.calls.some((call) => call === 'send:s1:?'), 'одинокий «?» ушёл строкой вместо черновика');

  repl.send('/quit\r');
  assert.equal(await repl.done(), 0);
});

// ── CLI-W3-6: команда → диалог по таблице реестра ──────────────────────────────────────

/**
 * Ручной шов стрелочного выбора — та же подпись, что подключает экран (TUI): openList плюс
 * отметка таблицы dialogTable — их ставит только он (17cc4b83). Команда зовёт шов, тест
 * держит сам запрос и решает, что с ним сделать: `choose` — это Enter по выбранному пункту,
 * отсутствие вызова — Esc.
 */
function captureList(c: CommandContext): { request: () => ListChoice<unknown> | null } {
  let captured: ListChoice<unknown> | null = null;
  c.openList = <T,>(request: ListChoice<T>) => { captured = request as unknown as ListChoice<unknown>; };
  c.dialogTable = true;
  return { request: () => captured };
}

test('CLI-W3-6 c2: /projects и /chats при шве открывают выбор; выбор — путь /use и /open; без выбора — 0 действий', async () => {
  const { fetch, calls } = makeFetch([
    { match: /\/api\/projects$/, method: 'GET', body: PROJECTS },
    { match: /\/api\/projects\/p1\/sessions$/, method: 'GET', body: PROJECT_SESSIONS },
    { match: /\/api\/projects\/p1\/sessions\/s1\/history$/, method: 'GET', body: [] },
  ]);
  const registry = createCommandRegistry();
  const { c, out } = makeCtx(fetch);
  const opened = captureList(c);
  const projectsGet = () => calls.filter((call) => call.url.includes('/api/projects')).length;

  // /projects: список с выбираемым значением — при шве это выбор, не текст.
  await runner(registry, c)('/projects');
  const projectsReq = opened.request();
  assert.ok(projectsReq !== null, '/projects при шве не открыл выбор');
  assert.equal(projectsReq.title, 'Проект', 'выбор не называет, что в нём выбирают');
  assert.equal(projectsReq.items.length, PROJECTS.length + 1, '«Личное» не последний пункт выбора');
  assert.equal(projectsGet(), 1, '/projects сделал не один GET projects');
  // До выбора — ни действия, ни нового запроса: контекст прежний (путь Esc).
  assert.equal(c.ctx.current.projectId, null, 'контекст изменился до выбора');
  // Выбор — ровно тот же путь, что `/use <id>`: итог назван полным текстом пункта.
  await projectsReq!.choose(projectsReq!.items[0]!);
  assert.equal(c.ctx.current.projectId, 'p1', 'выбор не применил проект');
  assert.ok(out().includes('Проект выбран: AI Home · p1'), 'итог выбора не назван');
  assert.equal(projectsGet(), 1, 'выбор породил второй запрос');

  // /chats: тот же выбор чатов, что /open без аргумента; выбор — тот же путь, что /open <id>.
  await runner(registry, c)('/chats');
  const chatsReq = opened.request();
  assert.ok(chatsReq !== null, '/chats при шве не открыл выбор');
  assert.equal(chatsReq.title, 'Чат', 'выбор чатов не назван');
  const historyGet = () => calls.filter((call) => call.url.includes('/history')).length;
  assert.equal(historyGet(), 0, 'до выбора чата был history-запрос');
  await chatsReq!.choose(chatsReq!.items[0]!);
  assert.equal(c.ctx.current.chat?.id, 's1', 'выбор не открыл чат');
  assert.ok(out().includes('── AI Home / Макет терминала · s1'), 'открытый чат не назван полным текстом');
  assert.equal(historyGet(), 1, 'выбор открыл чат не один раз');
});

test('CLI-W3-6 c2: /persona, /model и /mode при шве открывают выбор; выбор — ровно одна смена; без выбора — ничего не меняется', async () => {
  const chatWithCurrent = {
    id: 's1', name: 'Чат с настройками', projectId: 'p1', status: 'active', updatedAt: '2026-11-25T10:00:00Z',
    model: 'sonnet', mode: 'acceptEdits', personaId: 'per1',
  };
  const { fetch, calls } = makeFetch([
    { match: /\/api\/projects$/, method: 'GET', body: PROJECTS },
    { match: /\/api\/projects\/p1\/sessions$/, method: 'GET', body: [chatWithCurrent] },
    { match: /\/api\/projects\/p1\/sessions\/s1\/history$/, method: 'GET', body: [] },
    { match: /\/api\/personas\?scope=context&projectId=p1$/, method: 'GET', body: PERSONAS },
    { match: /\/api\/models$/, method: 'GET', body: { models: MODELS } },
    { match: /\/api\/projects\/p1\/sessions\/s1\/persona$/, method: 'POST', body: { ...chatWithCurrent, personaId: 'per2' } },
    { match: /\/api\/projects\/p1\/sessions\/s1$/, method: 'PUT', body: { ...chatWithCurrent, model: 'opus' } },
  ]);
  const registry = createCommandRegistry();
  const { c, out } = makeCtx(fetch);
  const opened = captureList(c);
  const run = runner(registry, c);
  const changes = (method: string, suffix: string) =>
    calls.filter((call) => call.method === method && call.url.endsWith(suffix)).length;

  await run('/use', ['1']);
  // Открытие по номеру — по списку контекста: его чат и есть чат с текущими настройками.
  await run('/open', ['1']);

  // /model: диалог каталога с отметкой текущего; выбор — ровно та же смена, что /model <значение>.
  await run('/model');
  const modelReq = opened.request();
  assert.ok(modelReq !== null, '/model при шве не открыл выбор');
  assert.equal(modelReq.title, 'Модель', 'диалог моделей не назван');
  const currentOption = modelReq.items.find((item) => modelReq.render(item).includes('· сейчас'));
  assert.ok(currentOption !== undefined, 'текущая модель не помечена в диалоге');
  const otherOption = modelReq.items.find((item) => !modelReq.render(item).includes('· сейчас'))!;
  assert.equal(changes('PUT', '/s1'), 0, 'до выбора модели был PUT');
  await modelReq.choose(otherOption);
  assert.equal(changes('PUT', '/s1'), 1, 'выбор модели дал не ровно один PUT');
  assert.ok(out().includes('Модель: opus.'), 'смена модели не названа');

  // /mode: диалог режимов, опасный помечен; без выбора (путь Esc) — ни PUT, ни смены.
  await run('/mode');
  const modeReq = opened.request();
  assert.ok(modeReq !== null, '/mode при шве не открыл выбор');
  assert.ok(modeReq.items.some((item) => modeReq.render(item).includes('опасно')), 'опасный режим не помечен');
  assert.equal(changes('PUT', '/mode'), 0, 'до выбора режима был PUT mode');
  opened.request(); // здесь нет choose — тот же исход, что Esc: смена не уходит.

  // /persona: выбор — ровно тот же POST, что /persona <id>.
  await run('/persona');
  const personaReq = opened.request();
  assert.ok(personaReq !== null, '/persona при шве не открыл выбор');
  await personaReq!.choose(personaReq!.items.find((item) => personaReq!.render(item).includes('Алиса'))!);
  assert.equal(changes('POST', '/persona'), 1, 'выбор собеседника дал не ровно один POST');
  assert.ok(out().includes('Собеседник: Алиса · per2.'), 'смена собеседника не названа');
});

test('CLI-W3-6 rework: имя формы /new, совпадающее с флагом, — отказ строкой разбора, чат не создаётся', async () => {
  const { fetch, calls } = makeFetch([
    { match: /\/api\/chats$/, method: 'POST', body: { id: 'n1', name: 'Нормальный чат', projectId: null, status: 'starting' } },
    { match: /\/api\/chats\/n1\/history$/, method: 'GET', body: [] },
  ]);
  const registry = createCommandRegistry();
  const { c, out } = makeCtx(fetch);
  // Шов формы: тест играет экран — держит переданный create и зовёт его с выбранным значением.
  let create: ((selection: NewChatSelection) => void) | undefined;
  c.openNewChat = (fn: (selection: NewChatSelection) => void): void => { create = fn; };
  await runner(registry, c)('/new');
  const callCreate = create;
  assert.ok(callCreate !== undefined, 'шов формы не вызван');
  // Имя, совпадающее с флагом: «--persona» в поле имени — флаг без значения, а не имя.
  // Тот же отказ, что у явного ввода, а не молчаливое создание чата без имени.
  callCreate({ name: '--persona' });
  await settle();
  assert.match(out(), /Флаг --persona требует значение/);
  assert.equal(calls.filter((call) => call.method === 'POST').length, 0, 'отказанное имя дошло до сервера');
  // Обычное имя — создание как прежде: отказ касается только ошибки разбора.
  callCreate({ name: 'Нормальный чат' });
  await settle();
  const post = calls.find((call) => call.method === 'POST');
  assert.ok(post !== undefined, 'обычное имя не создало чат');
  assert.equal(post.body?.name, 'Нормальный чат', 'имя не вошло в тело');
});

test('review-repl: /open в текущем проекте не ждёт списка проектов и не публикует область заново', async () => {
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  let projects = 0;
  let publications = 0;
  const fetch: FetchImpl = async (input) => {
    const path = new URL(String(input)).pathname;
    if (path === '/api/projects') {
      projects += 1;
      if (projects > 1) await held;
      return jsonResponse(PROJECTS);
    }
    if (path === '/api/chats/s1') return jsonResponse(chatWithSettings());
    if (path === '/api/projects/p1/sessions/s1/history') return jsonResponse([]);
    throw new Error(`Неожиданный запрос: ${path}`);
  };
  const { c, ctx } = makeCtx(fetch);
  const run = runner(createCommandRegistry(), c);
  await run('/use', ['p1']);
  assert.equal(ctx.current.projectId, 'p1');
  const unsubscribe = ctx.onAreaPublished(() => { publications += 1; });
  const opening = run('/open', ['s1']);
  try {
    await settle();
    assert.deepEqual(
      { projects, chat: ctx.current.chat?.id, publications },
      { projects: 1, chat: 's1', publications: 0 },
    );
  } finally {
    release();
    await opening;
    unsubscribe();
  }
  assert.equal(publications, 0, 'переоткрытие в той же области повторно опубликовало область');
});
