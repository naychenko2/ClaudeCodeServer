// Приёмка QA-B2 фичи «Межчатовые сообщения: уточнение в текущий ход» (эпик e6ca2974).
//
// Что проверяем живыми ходами двух чатов: уточнение (chats_send deliver=steer) входит в
// ТЕКУЩИЙ ход адресата без прерывания; явный queue и доклад ждут конца хода; на путях, где
// steer не поддержан (Waiting, цикл «до готово», непустая очередь, чужой актор), запись
// безопасно встаёт в очередь и не теряется.
//
// Поверхность — стенд ветки feat/inter-chat-steer-preempt с МОКОМ Anthropic-движка
// (steer-b2-mock.mjs, :18131): ход настоящий (claude CLI), ответ модели — мок. Мок держит
// ответ на запрос с маркером сценария (POST /mock/hold {contains}) — это детерминированное
// окно «идёт ход». Журнал мока помнит user-тексты запросов: по нему видно, что уточнение
// уехало в СЛЕДУЮЩИЙ запрос того же хода, а не стало новым.
//
// Вход на стенд: E2E_USER/E2E_PASS (на свежем стенде — admin/12345, Development+DevPassword).
// Скриншоты — .cc-attachments/qa-b2/shots/.

import { spawn, type ChildProcess } from 'node:child_process';
import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import { api, collectConsoleErrors, login, seed, type Api } from './helpers';

const MOCK = process.env.MOCK_URL || 'http://127.0.0.1:18131';
const MOCK_SCRIPT = '/home/an/Sources/ClaudeCodeServer-inter-chat-steer/frontend/e2e/qa/steer-b2-mock.mjs';
const SHOTS = '/home/an/Sources/ClaudeCodeServer-inter-chat-steer/.cc-attachments/qa-b2/shots';
const MODEL = 'qa-mock-model';
const FLAG = 'mid-turn-steering';
const PREFIX = 'qa-b2-';
const E2E_USER = process.env.E2E_USER || 'admin';
const E2E_PASS = process.env.E2E_PASS || '12345';

let request: APIRequestContext;
let token: string;
let client: Api;
let seeded: ReturnType<typeof seed>;
let mockProc: ChildProcess | null = null;
const extraUsers: string[] = [];

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

// ── мок-движок ─────────────────────────────────────────────────────────────────────────

async function mockUp(): Promise<boolean> {
  try { return (await fetch(`${MOCK}/mock/state`)).ok; } catch { return false; }
}

async function ensureMock(): Promise<void> {
  if (await mockUp()) return;
  mockProc = spawn(process.execPath, [MOCK_SCRIPT], { stdio: 'ignore' });
  for (let i = 0; i < 60; i++) {
    if (await mockUp()) return;
    await sleep(200);
  }
  throw new Error('мок-движок не поднялся');
}

async function mockPost(path: string, body: unknown = {}): Promise<void> {
  const r = await fetch(`${MOCK}${path}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  expect(r.ok, `мок ${path} → ${r.status}`).toBeTruthy();
}

interface MockRequest { path: string; model: string; held: boolean; texts: string[]; last: string; at: number }

async function mockLog(): Promise<MockRequest[]> {
  const r = await fetch(`${MOCK}/mock/log`);
  return (await r.json() as { requests: MockRequest[] }).requests;
}

const logIndex = async () => (await mockLog()).length;

/** Удержать следующий ответ на запрос, содержащий маркер: окно «идёт ход». */
const holdNext = (contains: string) => mockPost('/mock/hold', { next: 1, contains });

async function waitFor<T>(what: string, fn: () => Promise<T | false | null | undefined>,
  timeoutMs = 90_000, stepMs = 1000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v as T;
    if (Date.now() > deadline) throw new Error(`не дождались: ${what} (${timeoutMs} мс)`);
    await sleep(stepMs);
  }
}

async function waitHeld(contains: string, since: number, timeoutMs = 90_000): Promise<void> {
  await waitFor(`удержан запрос «${contains}»`, async () =>
    (await mockLog()).slice(since).some(r => r.held && r.texts.some(t => t.includes(contains))),
  timeoutMs);
}

async function waitModelSaw(text: string, since: number, timeoutMs = 90_000): Promise<void> {
  await waitFor(`запрос модели с «${text}»`, async () =>
    (await mockLog()).slice(since).some(r => !r.held && r.texts.some(t => t.includes(text))),
  timeoutMs);
}

async function modelSawCount(text: string, since: number): Promise<number> {
  return (await mockLog()).slice(since).filter(r => r.texts.some(t => t.includes(text))).length;
}

/** Сколько раз текст был НОВОЙ (последней) репликой запроса — доставка, а не история чата. */
async function newMessageCount(text: string, since: number): Promise<number> {
  return (await mockLog()).slice(since).filter(r => (r.last ?? '').includes(text)).length;
}

// ── API стенда ─────────────────────────────────────────────────────────────────────────

const hdr = (tok: string) => ({ Authorization: `Bearer ${tok}` });

async function setFlag(on: boolean, tok = token): Promise<void> {
  const r = await request.put('/api/feature-flags/' + FLAG,
    { headers: hdr(tok), data: { enabled: on } });
  expect(r.ok(), `флаг ${FLAG} → ${on} (${r.status()})`).toBeTruthy();
}

async function makeProject(tag: string): Promise<string> {
  const p = await seeded.project(`${PREFIX}${tag}-${Date.now()}`);
  return p.id;
}

async function makeChat(pid: string, tag: string, extra: Record<string, unknown> = {},
  tok = token): Promise<string> {
  const r = await request.post(`/api/projects/${pid}/sessions`, {
    headers: hdr(tok), data: { name: `${PREFIX}${tag}-${Date.now()}`, model: MODEL, ...extra },
  });
  const body = r.ok() ? '' : await r.text();
  expect(r.ok(), `чат ${tag} (${r.status()}) ${body}`).toBeTruthy();
  return (await r.json() as { id: string }).id;
}

/** Ход агентского REST-канала (wait=none): актор — владелец токена. */
async function startTurnApi(chatId: string, text: string, tok = token): Promise<void> {
  const r = await request.post(`/api/sessions/${chatId}/messages`,
    { headers: hdr(tok), data: { text, wait: 'none' } });
  expect(r.ok(), `старт хода (${r.status()})`).toBeTruthy();
}

/**
 * Доставка через REST-канал агентов (та же точка SessionMessagingService, что chats_send):
 * актор — владелец токена. X-Agent-Depth — обязательный признак «доверенная агентская подача»
 * для прямых REST-вызовов без сессии-вызывателя (иначе ядро уводит подачу в очередь).
 */
async function sendRest(chatId: string, tok: string, text: string, deliver: string):
  Promise<{ code: number; status: string }> {
  const r = await request.post(`/api/sessions/${chatId}/messages`, {
    headers: { ...hdr(tok), 'X-Agent-Depth': '1' },
    data: { text, wait: 'none', deliver },
  });
  const body = await r.json().catch(() => ({})) as { status?: string; error?: string };
  return { code: r.status(), status: body.status ?? body.error ?? '' };
}

async function statusOf(pid: string, chatId: string, tok = token): Promise<string> {
  const r = await request.get(`/api/projects/${pid}/sessions`, { headers: hdr(tok) });
  if (!r.ok()) return `http-${r.status()}`;
  const list = await r.json() as Array<{ id: string; status?: string }>;
  return list.find(s => s.id === chatId)?.status ?? 'unknown';
}

async function waitStatus(pid: string, chatId: string, want: (s: string) => boolean,
  what: string, timeoutMs = 90_000): Promise<string> {
  return waitFor(what, async () => {
    const s = await statusOf(pid, chatId);
    return want(s) ? s : false;
  }, timeoutMs);
}

async function waitTurnDone(pid: string, chatId: string, timeoutMs = 180_000): Promise<void> {
  await waitStatus(pid, chatId, s => s === 'active' || s === 'finished',
    `ход чата ${chatId} завершён`, timeoutMs);
}

interface HistEntry { kind?: string; text?: string; auto?: boolean | null; viaAgent?: boolean | null; senderPersonaId?: string | null }

async function historyOf(chatId: string): Promise<HistEntry[]> {
  const body = await client.get<{ items?: HistEntry[] } | HistEntry[]>(`/api/sessions/${chatId}/history`);
  return (Array.isArray(body) ? body : body.items ?? []) as HistEntry[];
}

async function pendingOf(chatId: string): Promise<unknown[]> {
  const body = await client.get<unknown[] | { items?: unknown[] }>(`/api/sessions/${chatId}/pending`);
  if (Array.isArray(body)) return body;
  return body?.items ?? [];
}

/** Вызов chats_send от лица живого чата-вызывателя (MCP-путь, как у настоящего хода). */
async function chatsSend(tok: string, callerChatId: string, targetChatId: string, text: string,
  deliver?: 'steer' | 'queue' | 'preempt', senderChatId?: string): Promise<{
    raw: string; status: string; hint?: string; position?: number; duplicate?: boolean }> {
  const r = await request.post(`/mcp/wsp/${callerChatId}`, {
    headers: {
      Authorization: `Bearer ${tok}`,
      'X-Caller-Session-Id': callerChatId,
      'X-Sender-Session-Id': senderChatId ?? callerChatId,
      'Content-Type': 'application/json',
    },
    data: {
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: {
        name: 'chats_send',
        arguments: { sessionId: targetChatId, text, wait: 'none', ...(deliver ? { deliver } : {}) },
      },
    },
  });
  expect(r.ok(), `chats_send → ${r.status()}`).toBeTruthy();
  const rpc = await r.json() as { result?: { isError?: boolean; content?: Array<{ text?: string }> } };
  const raw = rpc.result?.content?.[0]?.text ?? '';
  expect(rpc.result?.isError, `chats_send вернул ошибку: ${raw}`).not.toBe(true);
  const body = JSON.parse(raw) as { status: string; hint?: string; position?: number; duplicate?: boolean };
  return { raw, ...body };
}

async function mcpTool(server: string, route: string, tool: string, args: unknown,
  callerSessionId: string, tok = token): Promise<any> {
  const r = await request.post(`/mcp/${server}/${route}`, {
    headers: {
      Authorization: `Bearer ${tok}`,
      'X-Caller-Session-Id': callerSessionId,
      'Content-Type': 'application/json',
    },
    data: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: tool, arguments: args } },
  });
  expect(r.ok(), `mcp ${server}.${tool} → ${r.status()}`).toBeTruthy();
  const rpc = await r.json() as any;
  const text = rpc.result?.content?.[0]?.text ?? '';
  expect(rpc.result?.isError, `mcp ${server}.${tool}: ${text}`).not.toBe(true);
  try { return JSON.parse(text); } catch { return text; }
}

// ── UI ────────────────────────────────────────────────────────────────────────────────

/** Открыть чат: токен в localStorage; не пустило — настоящий вход формой. */
async function openChat(page: Page, tok: string, pid: string, chatId: string,
  user = E2E_USER, pass = E2E_PASS): Promise<void> {
  await page.addInitScript((tk) => localStorage.setItem('cc_token', tk as string), tok);
  await page.goto(`/#/project/${pid}/chat/${chatId}`);
  await page.waitForTimeout(3000);
  const body = await page.locator('body').innerText().catch(() => '');
  if (body.includes('Пароль') && body.includes('Войти')) {
    await page.locator('input[placeholder="Имя пользователя"]').fill(user);
    await page.locator('input[placeholder="Пароль"]').fill(pass);
    await page.locator('button', { hasText: 'Войти' }).first().click();
    await page.waitForTimeout(4000);
    await page.goto(`/#/project/${pid}/chat/${chatId}`);
    await page.waitForTimeout(3000);
  }
}

const composer = (page: Page) => page.locator('[data-composer-input] textarea').first();

async function sendViaUi(page: Page, text: string): Promise<void> {
  const c = composer(page);
  await c.fill(text);
  await c.press('Enter');
}

// ── фикстура ──────────────────────────────────────────────────────────────────────────

test.beforeAll(async ({ playwright, baseURL }) => {
  request = await playwright.request.newContext({ baseURL });
  token = await login(request);
  client = api(request, token);
  seeded = seed(client);
  await ensureMock();
  await setFlag(true);
});

test.afterAll(async () => {
  try { await setFlag(false); } catch { /* стенд мог лечь */ }
  for (const id of extraUsers.splice(0)) {
    try { await client.del(`/api/users/${id}`); } catch { /* уборка best-effort */ }
  }
  await seeded?.cleanup();
  if (mockProc) { mockProc.kill('SIGTERM'); mockProc = null; }
  await request?.dispose();
});

test.beforeEach(async () => {
  // Каждый сценарий начинает с чистых правил удержания: распустить всё, что осталось.
  await mockPost('/mock/hold', { on: false });
  await mockPost('/mock/release');
});

// ── Сценарий 1 ────────────────────────────────────────────────────────────────────────

test('S1 — обычный чат владельца: deliver=steer входит в идущий ход, второго хода нет', async ({ page }) => {
  test.setTimeout(300_000);
  await setFlag(true);
  const pid = await makeProject('s1');
  const sender = await makeChat(pid, 's1-sender');
  const target = await makeChat(pid, 's1-target');
  const from = await logIndex();
  const STEER = 'S1-УТОЧНЕНИЕ: считай только чётные числа';

  // Чат-отправитель — доверенный живой вызыватель (его ход держим, актор = владелец).
  await holdNext('S1-ХОД-ОТПРАВИТЕЛЯ');
  await startTurnApi(sender, 'S1-ХОД-ОТПРАВИТЕЛЯ: посчитай до пяти');
  await waitStatus(pid, sender, s => s === 'working', 'ход отправителя идёт');
  await waitHeld('S1-ХОД-ОТПРАВИТЕЛЯ', from);

  // Чат-адресат: ОБЫЧНЫЙ человеческий ход из интерфейса (ожидателя у него нет).
  await holdNext('S1-ХОД-ЦЕЛИ');
  await openChat(page, token, pid, target);
  await sendViaUi(page, 'S1-ХОД-ЦЕЛИ: посчитай до десяти');
  await waitStatus(pid, target, s => s === 'working', 'ход адресата идёт');
  await waitHeld('S1-ХОД-ЦЕЛИ', from);

  const sent = await chatsSend(token, sender, target, STEER, 'steer');
  console.log('S1-RESPONSE', sent.raw);
  expect(sent.status, `steer в идущий ход: ${sent.raw}`).toBe('steered');
  expect(sent.hint ?? '', 'подсказка без обещания ответа').toContain('отдельного ответа');
  expect(await pendingOf(target), 'уточнение не встало в очередь').toHaveLength(0);
  expect(await statusOf(pid, target), 'ход не прерван').toBe('working');
  await page.waitForTimeout(2000);
  await page.screenshot({ path: `${SHOTS}/s1-during.png` });

  // Отпускаем ходы: уточнение уходит в следующий запрос ТОГО ЖЕ хода.
  await mockPost('/mock/release');
  await waitTurnDone(pid, target);
  await waitModelSaw(STEER, from);

  const hist = await historyOf(target);
  const steers = hist.filter(h => h.kind === 'user' && (h.text ?? '').includes('S1-УТОЧНЕНИЕ'));
  const results = hist.filter(h => h.kind === 'result');
  console.log('S1-HISTORY-KINDS', JSON.stringify(hist.map(h => h.kind)));
  expect(steers.length, 'в истории одна запись уточнения').toBe(1);
  expect(results.length, 'один результат — второго хода нет').toBe(1);
  expect(await newMessageCount(STEER, from), 'уточнение доехало до модели ровно один раз').toBe(1);
  // Повторная доставка пришла бы дописывающей записью — даём ей шанс проявиться.
  await sleep(3000);
  expect(await newMessageCount(STEER, from), 'повторной доставки уточнения нет').toBe(1);
  expect(await statusOf(pid, target), 'после конца хода новых ходов нет').not.toBe('working');

  // Лента: одно уточнение, после F5 — то же самое.
  await page.waitForTimeout(1500);
  await page.screenshot({ path: `${SHOTS}/s1-after.png` });
  const bubbles = await page.locator('[data-feed-index]:has-text("S1-УТОЧНЕНИЕ")').count();
  console.log('S1-BUBBLES', bubbles);
  expect(bubbles, 'в ленте адресата одно уточнение').toBe(1);
  await page.reload();
  await page.waitForTimeout(4000);
  expect(await page.locator('[data-feed-index]:has-text("S1-УТОЧНЕНИЕ")').count(),
    'после F5 запись одна — дубля нет').toBe(1);

  // Отправитель: его ход тоже жив и завершился штатно.
  expect(await modelSawCount('S1-ХОД-ОТПРАВИТЕЛЯ', from), 'ход отправителя дошёл до модели').toBeGreaterThan(0);
});

// ── Сценарий 2 ────────────────────────────────────────────────────────────────────────

test('S2 — queue и доклад: очередь, ход не прерван; steer при непустой очереди — безопасный queued', async ({ page }) => {
  test.setTimeout(300_000);
  await setFlag(true);
  const pid = await makeProject('s2');
  const sender = await makeChat(pid, 's2-sender');
  const target = await makeChat(pid, 's2-target');
  const from = await logIndex();

  await holdNext('S2-ХОД-ОТПРАВИТЕЛЯ');
  await startTurnApi(sender, 'S2-ХОД-ОТПРАВИТЕЛЯ: посчитай до пяти');
  await waitStatus(pid, sender, s => s === 'working', 'ход отправителя идёт');
  await waitHeld('S2-ХОД-ОТПРАВИТЕЛЯ', from);

  await holdNext('S2-ХОД-ЦЕЛИ');
  await openChat(page, token, pid, target);
  await sendViaUi(page, 'S2-ХОД-ЦЕЛИ: посчитай до десяти');
  await waitStatus(pid, target, s => s === 'working', 'ход адресата идёт');
  await waitHeld('S2-ХОД-ЦЕЛИ', from);

  const q1 = await chatsSend(token, sender, target, 'S2-ОЧЕРЕДЬ: продолжай после хода', 'queue');
  console.log('S2-QUEUE-RESPONSE', q1.raw);
  expect(q1.status, 'явный queue — очередь').toBe('queued');
  expect(q1.position ?? 0, 'позиция в очереди').toBeGreaterThan(0);

  // Доклад — та же явная очередь (документированный режим докладов в chats_send).
  const q2 = await chatsSend(token, sender, target, 'S2-ДОКЛАД: промежуточный отчёт', 'queue');
  console.log('S2-REPORT-RESPONSE', q2.raw);
  expect(q2.status, 'доклад — очередь').toBe('queued');
  expect(q2.position ?? 0, 'доклад за очередью').toBeGreaterThan(1);
  expect(await statusOf(pid, target), 'ход не прерван ни очередью, ни докладом').toBe('working');
  expect((await pendingOf(target)).length, 'обе записи в очереди').toBe(2);

  // Безопасный fallback: явный steer при НЕПУСТОЙ очереди — не в ход, а в очередь.
  const fallback = await chatsSend(token, sender, target, 'S2-ФОЛБЭК-СТИР: не в ход', 'steer');
  console.log('S2-FALLBACK-RESPONSE', fallback.raw);
  expect(fallback.status, 'непустая очередь — безопасный queued').toBe('queued');
  expect((await pendingOf(target)).length, 'третья запись тоже в очереди').toBe(3);
  expect(await statusOf(pid, target), 'ход по-прежнему не прерван').toBe('working');
  const during = await historyOf(target);
  expect(during.filter(h => (h.text ?? '').includes('S2-ФОЛБЭК-СТИР')).length,
    'в идущий ход fallback не попал').toBe(0);

  await mockPost('/mock/release');
  await waitTurnDone(pid, target, 240_000);
  // Очередь дренируется после хода; ждём, пока все три записи доедут до модели.
  await waitModelSaw('S2-ОЧЕРЕДЬ', from, 150_000);
  await waitModelSaw('S2-ДОКЛАД', from, 150_000);
  await waitModelSaw('S2-ФОЛБЭК-СТИР', from, 150_000);
  await waitFor('очередь адресата опустела', async () => (await pendingOf(target)).length === 0, 150_000);

  const hist = await historyOf(target);
  for (const text of ['S2-ОЧЕРЕДЬ', 'S2-ДОКЛАД', 'S2-ФОЛБЭК-СТИР']) {
    expect(hist.filter(h => (h.text ?? '').includes(text)).length, `«${text}» ровно одна запись`).toBe(1);
    expect(await newMessageCount(text, from), `«${text}» доехало до модели ровно один раз`).toBe(1);
  }
  await sleep(3000);
  for (const text of ['S2-ОЧЕРЕДЬ', 'S2-ДОКЛАД', 'S2-ФОЛБЭК-СТИР']) {
    expect(await newMessageCount(text, from), `«${text}» не доставлено повторно`).toBe(1);
  }
  console.log('S2-RESULTS', hist.filter(h => h.kind === 'result').length);
  expect(hist.filter(h => h.kind === 'result').length, 'очередь доставлена отдельными ходами').toBeGreaterThan(1);
});

// ── Сценарий 3a ───────────────────────────────────────────────────────────────────────

test('S3a — auto-ход исполнителя задачи без ожидателя: steer принят, текст в том же ходе', async () => {
  test.setTimeout(300_000);
  await setFlag(true);
  const pid = await makeProject('s3a');
  const stamp = Date.now();
  const persona = await client.post<{ id: string }>('/api/personas', {
    name: `${PREFIX}исполнитель-${stamp}`, role: 'помощник', model: MODEL,
  });
  const setter = await makeChat(pid, 's3a-setter', { personaId: persona.id });
  const sender = await makeChat(pid, 's3a-sender', { personaId: persona.id });
  const from = await logIndex();
  const MARK = 'S3A-ЗАДАЧА-МАРКЕР';
  const STEER = 'S3A-УТОЧНЕНИЕ: считай только чётные числа';

  const task = await mcpTool('tasks', setter, 'tasks_create', {
    title: `Задача QA-B2 ${MARK}`, description: `Описание ${MARK}: посчитай числа.`,
    assignee: 'claude', personaId: persona.id,
  }, setter);
  expect(task.id, `задача создана: ${JSON.stringify(task).slice(0, 200)}`).toBeTruthy();

  await holdNext(MARK);
  const run = await mcpTool('tasks', setter, 'tasks_run_executor', { taskId: task.id }, setter);
  const exec = run.executorSessionId as string;
  console.log('S3A-EXEC-SESSION', exec);
  expect(exec, `сессия исполнителя: ${JSON.stringify(run).slice(0, 200)}`).toBeTruthy();
  await waitStatus(pid, exec, s => s === 'working', 'ход исполнителя идёт', 120_000);
  await waitHeld(MARK, from, 120_000);

  // Чат-отправитель — доверенный живой вызыватель: без его хода у подачи нет актора,
  // и гейт актора (B2) закрыл бы ход исполнителя, даже владельцу.
  await holdNext('S3A-ОТПРАВИТЕЛЬ-ХОД');
  await startTurnApi(sender, 'S3A-ОТПРАВИТЕЛЬ-ХОД: жди');
  await waitStatus(pid, sender, s => s === 'working', 'ход отправителя идёт');
  await waitHeld('S3A-ОТПРАВИТЕЛЬ-ХОД', from);

  const sent = await chatsSend(token, sender, exec, STEER, 'steer');
  console.log('S3A-RESPONSE', sent.raw);
  expect(sent.status, `auto-ход без ожидателя: ${sent.raw}`).toBe('steered');
  expect(await pendingOf(exec), 'уточнение не в очереди').toHaveLength(0);
  expect(await statusOf(pid, exec), 'ход исполнителя не прерван').toBe('working');

  await mockPost('/mock/release');
  await waitFor('ход исполнителя завершён', async () =>
    (await client.get<any>(`/api/tasks/${task.id}`)).claudeResult === 'success', 180_000);
  await waitModelSaw(STEER, from, 120_000);

  const hist = await historyOf(exec);
  const steers = hist.filter(h => (h.text ?? '').includes('S3A-УТОЧНЕНИЕ'));
  console.log('S3A-HISTORY-KINDS', JSON.stringify(hist.map(h => h.kind)));
  expect(steers.length, 'одна запись уточнения').toBe(1);
  expect(await newMessageCount(STEER, from), 'уточнение доехало до модели ровно один раз').toBe(1);
  await sleep(3000);
  expect(await newMessageCount(STEER, from), 'повторной доставки уточнения нет').toBe(1);
  const t = await client.get<any>(`/api/tasks/${task.id}`);
  expect(t.resultMarkdown ?? null, 'задача не закрыта сама').toBeNull();
});

// ── Сценарий 3b ───────────────────────────────────────────────────────────────────────

test('S3b — ход после drain без ожидателя: steer владельца принят', async ({ page }) => {
  test.setTimeout(300_000);
  await setFlag(true);
  const pid = await makeProject('s3b');
  const sender = await makeChat(pid, 's3b-sender');
  const target = await makeChat(pid, 's3b-target');
  const from = await logIndex();
  const QUEUED = 'S3B-ИЗ-ОЧЕРЕДИ';
  const STEER = 'S3B-УТОЧНЕНИЕ';

  // Ход-отправитель (доверенный вызыватель, актор — владелец).
  await holdNext('S3B-ХОД-ОТПРАВИТЕЛЯ');
  await startTurnApi(sender, 'S3B-ХОД-ОТПРАВИТЕЛЯ: посчитай до пяти');
  await waitStatus(pid, sender, s => s === 'working', 'ход отправителя идёт');
  await waitHeld('S3B-ХОД-ОТПРАВИТЕЛЯ', from);

  // Первый ход адресата — человеческий, из интерфейса.
  await holdNext('S3B-ПЕРВЫЙ');
  await openChat(page, token, pid, target);
  await sendViaUi(page, 'S3B-ПЕРВЫЙ: посчитай до десяти');
  await waitStatus(pid, target, s => s === 'working', 'ход адресата идёт');
  await waitHeld('S3B-ПЕРВЫЙ', from);

  // Пока ход идёт — реплика в очередь.
  const q = await chatsSend(token, sender, target, `${QUEUED}: доставь после хода`, 'queue');
  expect(q.status, `очередь: ${q.raw}`).toBe('queued');

  // Освобождаем первый ход, а ответ на дренажный ход держим: у дренажного хода нет ожидателя.
  await holdNext(QUEUED);
  await mockPost('/mock/release');
  await waitStatus(pid, target, s => s === 'working', 'дренажный ход идёт', 120_000);
  await waitHeld(QUEUED, from, 120_000);

  // Ход-отправитель после release уже закончился: актор подачи берётся из ЖИВОГО хода
  // вызывателя, поэтому заводим новый (иначе уточнение уйдёт в очередь как «чужое»).
  await holdNext('S3B-ОТПРАВИТЕЛЬ-2');
  await startTurnApi(sender, 'S3B-ОТПРАВИТЕЛЬ-2: жди');
  await waitStatus(pid, sender, s => s === 'working', 'ход отправителя (2) идёт');
  await waitHeld('S3B-ОТПРАВИТЕЛЬ-2', from);

  const sent = await chatsSend(token, sender, target, STEER, 'steer');
  console.log('S3B-RESPONSE', sent.raw);
  expect(sent.status, `ход после drain без ожидателя: ${sent.raw}`).toBe('steered');
  expect(await pendingOf(target), 'уточнение не в очереди').toHaveLength(0);
  expect(await statusOf(pid, target), 'дренажный ход не прерван').toBe('working');

  await mockPost('/mock/release');
  await waitTurnDone(pid, target, 180_000);
  await waitModelSaw(STEER, from, 120_000);

  const hist = await historyOf(target);
  expect(hist.filter(h => (h.text ?? '').includes('S3B-УТОЧНЕНИЕ')).length, 'одна запись уточнения').toBe(1);
  expect(hist.filter(h => (h.text ?? '').includes(QUEUED)).length, 'очередная реплика ровно один раз').toBe(1);
  console.log('S3B-RESULTS', hist.filter(h => h.kind === 'result').length);
  expect(hist.filter(h => (h.text ?? '').includes('S3B-ПЕРВЫЙ')).length, 'исходная реплика — одна запись').toBe(1);
  // Два хода (исходный и дренажный) — это минимум; хвост восстановления доставки (гарантия,
  // а не второй пользовательский ход) допускается, как и в прежних приёмках steering.
  expect(hist.filter(h => h.kind === 'result').length, 'ходы: исходный и дренажный').toBeGreaterThanOrEqual(2);
  expect(await newMessageCount(STEER, from), 'уточнение доехало до модели ровно один раз').toBe(1);
  await sleep(3000);
  expect(await newMessageCount(STEER, from), 'повторной доставки уточнения нет').toBe(1);
});

// ── Сценарий 4 ────────────────────────────────────────────────────────────────────────

test('S4 — общий проект: посторонний участник → queued, автор хода и владелец → steered', async ({ page }) => {
  test.setTimeout(360_000);
  const pid = await makeProject('s4');
  const stamp = Date.now();
  const peerName = `${PREFIX}peer-${stamp}`;
  const thirdName = `${PREFIX}third-${stamp}`;
  const PASS = 'QaB2Peer!2026';

  // Руководитель проекта: без него в общем проекте не создать чат (no_project_persona).
  const lead = await client.post<{ id: string }>('/api/personas', {
    name: `${PREFIX}руководитель-${stamp}`, role: 'помощник', model: MODEL,
    scope: 'project', projectId: pid,
  });
  const madeDefault = await request.post(`/api/personas/${lead.id}/make-default`, { headers: hdr(token) });
  expect(madeDefault.ok(), `руководитель проекта (${madeDefault.status()})`).toBeTruthy();

  const mkUser = async (username: string) => {
    const r = await request.post('/api/users', {
      headers: hdr(token), data: { username, password: PASS, role: 'user' },
    });
    expect(r.ok(), `пользователь ${username} (${r.status()})`).toBeTruthy();
    const u = await r.json() as { id: string };
    extraUsers.push(u.id);
    const lr = await request.post('/api/auth/login', { data: { username, password: PASS } });
    expect(lr.ok(), `вход ${username}`).toBeTruthy();
    const peerToken = (await lr.json() as { token: string }).token;
    // Общие проекты — рубильник инстанса уже включён, личный флаг нужен каждому участнику.
    const fr = await request.put('/api/feature-flags/shared-projects',
      { headers: hdr(peerToken), data: { enabled: true } });
    expect(fr.ok(), `флаг shared-projects для ${username}`).toBeTruthy();
    return { id: u.id, token: peerToken };
  };

  const fr = await request.put('/api/feature-flags/shared-projects',
    { headers: hdr(token), data: { enabled: true } });
  expect(fr.ok(), 'флаг shared-projects у админа').toBeTruthy();

  const peer = await mkUser(peerName);
  const third = await mkUser(thirdName);
  for (const username of [peerName, thirdName]) {
    const r = await request.post(`/api/projects/${pid}/members`,
      { headers: hdr(token), data: { username, role: 'editor' } });
    expect(r.ok(), `участник ${username} (${r.status()})`).toBeTruthy();
  }

  // Чат-адресат создаёт участник; ход в нём запускает ОН ЖЕ (автор хода — peer, владелец проекта — админ).
  const target = await makeChat(pid, 's4-target', {}, peer.token);
  const adminCaller = await makeChat(pid, 's4-admin-caller');
  const peerCaller = await makeChat(pid, 's4-peer-caller', {}, peer.token);

  const from = await logIndex();
  const PEER_STEER = 'S4-АВТОР-ХОДА: считай чётные';
  const ADMIN_STEER = 'S4-ВЛАДЕЛЕЦ: считай нечётные';
  const THIRD_STEER = 'S4-ПОСТОРОННИЙ: считай всё подряд';

  // Участнику инструмент chats_send закрыт штатным правилом общего проекта (OwnerOnly,
  // решение 01.11) — фиксируем это, а участнические подачи шлём REST-каналом агентов:
  // та же точка SessionMessagingService, актор — владелец JWT.
  await holdNext('S4-ПИР-ПРОБА');
  const peerTool = await chatsSend(peer.token, peerCaller, target, 'S4-ПРОБА-УЧАСТНИКА', 'steer')
    .then(r => ({ toolDenied: false, raw: r.raw }))
    .catch(e => ({ toolDenied: true, raw: String(e).slice(0, 200) }));
  console.log('S4-PEER-TOOL', JSON.stringify(peerTool));

  // Ход адресата — человеческий, от участника peer (автор хода), без ожидателя.
  await holdNext('S4-ЦЕЛЬ-ХОД');
  await openChat(page, peer.token, pid, target, peerName, PASS);
  await sendViaUi(page, 'S4-ЦЕЛЬ-ХОД: посчитай до десяти');
  await waitStatus(pid, target, s => s === 'working', 'ход адресата идёт');
  await waitHeld('S4-ЦЕЛЬ-ХОД', from);

  // Живой чат владельца — только для MCP-подачи (у актора подачи должен быть живой ход).
  await holdNext('S4-АДМИН-ХОД');
  await startTurnApi(adminCaller, 'S4-АДМИН-ХОД: жди');
  await waitStatus(pid, adminCaller, s => s === 'working', 'ход админа идёт');
  await waitHeld('S4-АДМИН-ХОД', from);

  const byPeer = await sendRest(target, peer.token, PEER_STEER, 'steer');
  console.log('S4-PEER-RESPONSE', JSON.stringify(byPeer));
  expect(byPeer.status, 'автор идущего хода вправе дополнить').toBe('steered');

  const byAdmin = await chatsSend(token, adminCaller, target, ADMIN_STEER, 'steer');
  console.log('S4-ADMIN-RESPONSE', byAdmin.raw);
  expect(byAdmin.status, 'владелец проекта вправе дополнить: ' + byAdmin.raw).toBe('steered');

  const byThird = await sendRest(target, third.token, THIRD_STEER, 'steer');
  console.log('S4-THIRD-RESPONSE', JSON.stringify(byThird));
  expect(byThird.status, 'посторонний участник — очередь').toBe('queued');
  expect(await pendingOf(target), 'в очереди только реплика постороннего').toHaveLength(1);
  expect(await statusOf(pid, target), 'ход адресата не прерван').toBe('working');

  await mockPost('/mock/release');
  await waitTurnDone(pid, target, 240_000);
  await waitFor('очередь адресата опустела', async () => (await pendingOf(target)).length === 0, 150_000);
  await waitModelSaw(PEER_STEER, from, 120_000);
  await waitModelSaw(ADMIN_STEER, from, 120_000);
  await waitModelSaw(THIRD_STEER, from, 120_000);
  // Оба принятых уточнения — в ОДНОМ ходе: их тексты встретились в одном запросе модели.
  const sameTurn = (await mockLog()).slice(from)
    .some(r => r.texts.some(t => t.includes(PEER_STEER)) && r.texts.some(t => t.includes(ADMIN_STEER)));
  expect(sameTurn, 'оба уточнения ушли в один и тот же ход').toBe(true);
  expect(await newMessageCount(THIRD_STEER, from), 'реплика постороннего доставлена один раз').toBe(1);
  await sleep(3000);
  // Дубль принятых уточнений ловится историей (ровно одна запись каждого, ниже): у чата
  // персоны CLI дописывает к последнему user-сообщению служебный блок, и счётчик «новых
  // реплик» по last-тексту здесь считал бы этот блок, а не доставку.
  expect(await newMessageCount(THIRD_STEER, from), 'реплика постороннего не доставлена повторно').toBe(1);

  const hist = await historyOf(target);
  expect(hist.filter(h => (h.text ?? '').includes(PEER_STEER)).length, 'уточнение автора — одна запись').toBe(1);
  expect(hist.filter(h => (h.text ?? '').includes(ADMIN_STEER)).length, 'уточнение владельца — одна запись').toBe(1);
  expect(hist.filter(h => (h.text ?? '').includes(THIRD_STEER)).length, 'реплика постороннего доставлена один раз').toBe(1);
  console.log('S4-RESULTS', hist.filter(h => h.kind === 'result').length);
  // Минимум два хода (цель и дренаж постороннего); хвост восстановления доставки допустим —
  // это гарантия доставки, а не второй пользовательский ход (пользовательские записи — по одной).
  expect(hist.filter(h => h.kind === 'result').length, 'ходы: цель и дренаж постороннего')
    .toBeGreaterThanOrEqual(2);
});

// ── Сценарий 5 ────────────────────────────────────────────────────────────────────────

test('S5 — Waiting и цикл «до готово»: безопасный queued, запись не теряется', async ({ page }) => {
  test.setTimeout(300_000);
  await setFlag(true);
  const pid = await makeProject('s5');
  const sender = await makeChat(pid, 's5-sender');
  const planChat = await makeChat(pid, 's5-plan', { mode: 'plan' });
  const loopChat = await makeChat(pid, 's5-loop');
  const from = await logIndex();

  // (а) Waiting: ход на карточке разрешения плана.
  await mockPost('/mock/tool', { name: 'ExitPlanMode' });
  await startTurnApi(planChat, 'S5-ПЛАН: составь план проверки');
  await waitStatus(pid, planChat, s => s === 'waiting', 'адресат ждёт разрешения', 90_000);

  await holdNext('S5-ОТПРАВИТЕЛЬ-1');
  await startTurnApi(sender, 'S5-ОТПРАВИТЕЛЬ-1: жди');
  await waitStatus(pid, sender, s => s === 'working', 'ход отправителя идёт');
  await waitHeld('S5-ОТПРАВИТЕЛЬ-1', from);

  const waiting = await chatsSend(token, sender, planChat, 'S5-УТОЧНЕНИЕ-В-WAITING', 'steer');
  console.log('S5-WAITING-RESPONSE', waiting.raw);
  expect(waiting.status, 'Waiting — безопасный queued: ' + waiting.raw).toBe('queued');
  expect(await statusOf(pid, planChat), 'Waiting не прерван').toBe('waiting');
  expect((await pendingOf(planChat)).length, 'запись в очереди Waiting-чата').toBe(1);
  const planHist = await historyOf(planChat);
  expect(planHist.filter(h => (h.text ?? '').includes('S5-УТОЧНЕНИЕ-В-WAITING')).length,
    'в ленту Waiting-чата уточнение не попало').toBe(0);

  // (б) Цикл «до готово»: ход идёт, уточнение ждёт конца цикла.
  const loopOn = await request.put(`/api/chats/${loopChat}/loop`, { headers: hdr(token), data: { enabled: true } });
  expect(loopOn.ok(), `цикл включён (${loopOn.status()})`).toBeTruthy();
  await holdNext('S5-ПЕТЛЯ-ХОД');
  await startTurnApi(loopChat, 'S5-ПЕТЛЯ-ХОД: посчитай');
  await waitStatus(pid, loopChat, s => s === 'working', 'ход в цикле идёт');
  await waitHeld('S5-ПЕТЛЯ-ХОД', from);

  const loop = await chatsSend(token, sender, loopChat, 'S5-УТОЧНЕНИЕ-В-ПЕТЛЕ', 'steer');
  console.log('S5-LOOP-RESPONSE', loop.raw);
  expect(loop.status, 'цикл «до готово» — безопасный queued: ' + loop.raw).toBe('queued');
  expect((await pendingOf(loopChat)).length, 'запись в очереди цикла').toBe(1);
  expect(await statusOf(pid, loopChat), 'ход в цикле не прерван').toBe('working');

  // Гасим цикл до отпускания — иначе он сам начнёт следующий ход.
  const loopOff = await request.put(`/api/chats/${loopChat}/loop`, { headers: hdr(token), data: { enabled: false } });
  expect(loopOff.ok(), `цикл выключен (${loopOff.status()})`).toBeTruthy();
  await mockPost('/mock/release');

  // Обе принятые записи живы: Waiting-очередь на месте, очередь цикла дренируется после хода.
  await waitModelSaw('S5-УТОЧНЕНИЕ-В-ПЕТЛЕ', from, 120_000);
  await waitFor('очередь петли опустела', async () => (await pendingOf(loopChat)).length === 0, 120_000);
  expect((await pendingOf(planChat)).length, 'запись Waiting-чата не потеряна').toBe(1);
  const loopHist = await historyOf(loopChat);
  expect(loopHist.filter(h => (h.text ?? '').includes('S5-УТОЧНЕНИЕ-В-ПЕТЛЕ')).length,
    'в цикле запись доставлена один раз').toBe(1);
});

// ── Сценарий «контроль» ───────────────────────────────────────────────────────────────

test('S0 — контроль: флаг выключен, явного deliver нет → прежний путь (очередь), steered не бывает', async () => {
  test.setTimeout(240_000);
  await setFlag(false);
  const pid = await makeProject('s0');
  const sender = await makeChat(pid, 's0-sender');
  const target = await makeChat(pid, 's0-target');
  const from = await logIndex();

  await holdNext('S0-ОТПРАВИТЕЛЬ');
  await startTurnApi(sender, 'S0-ОТПРАВИТЕЛЬ: жди');
  await waitStatus(pid, sender, s => s === 'working', 'ход отправителя идёт');
  await waitHeld('S0-ОТПРАВИТЕЛЬ', from);

  await holdNext('S0-ЦЕЛЬ');
  await startTurnApi(target, 'S0-ЦЕЛЬ: посчитай');
  await waitStatus(pid, target, s => s === 'working', 'ход адресата идёт');
  await waitHeld('S0-ЦЕЛЬ', from);

  const sent = await chatsSend(token, sender, target, 'S0-БЕЗ-РЕЖИМА', undefined);
  console.log('S0-RESPONSE', sent.raw);
  expect(sent.status, 'флаг выключен — прежний preempt/очередь').toBe('queued');
  await mockPost('/mock/release');
  await waitFor('реплика доставлена после прерывания хода', async () =>
    (await historyOf(target)).some(h => (h.text ?? '').includes('S0-БЕЗ-РЕЖИМА')), 120_000);
  const hist = await historyOf(target);
  expect(hist.filter(h => (h.text ?? '').includes('S0-БЕЗ-РЕЖИМА')).length,
    'реплика доставлена отдельным ходом').toBe(1);
});
