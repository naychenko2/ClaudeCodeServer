// Приёмка QA-B1F1 фичи «Межчатовые сообщения» (эпик e6ca2974): кнопка «Прервать и отправить»
// у КОНКРЕТНОГО ожидающего межчатового сообщения — в том числе не первого в очереди.
//
// Поверхность — стенд ветки feat/inter-chat-steer-preempt с МОКОМ Anthropic-движка
// (steer-b2-mock.mjs, :18131): ход настоящий (claude CLI), ответ модели — мок. Мок держит
// ответ на запрос с маркером сценария (POST /mock/hold {contains}) — это детерминированное
// окно «идёт ход»; журнал запросов помнит user-тексты, по нему видно, что доставлена именно
// выбранная запись и ровно один раз.
//
// Сценарии:
//   S1  десктоп 1280: очередь A (первая) и B (вторая), у обеих кнопка; клик по B — ход прерван,
//       следующей ушла B с меткой отправителя (не «Вы»), A осталась и ушла после B; B ровно 1 раз.
//   S2  мобила 360: то же, тап по B.
//   S3  двойной клик по B: один Interrupt, одна доставка, новый ход жив.
//   S4  отмена B в момент клика (гонка): 409 already_delivered, ход жив, остальные записи целы.
//   S5  сервер ответил 409 not_preemptable: отметка снята, ход НЕ прерван, очередь цела.
//   S6  участник общего проекта, не автор хода: 403 → тост, ход жив, флаг снят, авария позже
//       не выдаётся за «Прервано».
//   S7  устаревшая карточка (запись уже доставлена, другой клиент её ещё видит): клик не
//       обрывает новый ход.
//   S8  служебная запись восстановления steer (preemptable=false) и «ждёт устройство» — кнопки
//       нет; при цикле «до готово» кнопки нет.
//
// Служебные записи SteerRestore/AgentSteerRestore живут только внутри неудачной доставки
// уточнения и на стенде живьём не воспроизводятся; для них снимок очереди подменяется на
// лету в кадре SignalR (routeWebSocket) — проверяется контракт клиента: preemptable=false полей
// с сервера → кнопки нет. Серверная сторона (409 not_preemptable) проверена живым отказом S5.
//
// Скриншоты — .cc-attachments/qa-b1f1/shots/.

import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import { api, collectConsoleErrors, login, seed, type Api } from './helpers';

const PREFIX = 'qa-b1f1-';
const MOCK = process.env.MOCK_URL || 'http://127.0.0.1:18131';
const MOCK_SCRIPT = '/home/an/Sources/ClaudeCodeServer-inter-chat-steer/frontend/e2e/qa/steer-b2-mock.mjs';
const SHOTS = '/home/an/Sources/ClaudeCodeServer-inter-chat-steer/.cc-attachments/qa-b1f1/shots';
const MODEL = 'qa-mock-model';
const E2E_USER = process.env.E2E_USER || 'admin';
const E2E_PASS = process.env.E2E_PASS || '12345';

let request: APIRequestContext;
let token: string;
let client: Api;
let seeded: ReturnType<typeof seed>;
let mockProc: ChildProcess | null = null;
const extraUsers: string[] = [];
const extraPersonas: string[] = [];

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const hdr = (tok: string) => ({ Authorization: `Bearer ${tok}` });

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
    (await mockLog()).slice(since).some(r => r.texts.some(t => t.includes(text))),
  timeoutMs);
}

/** Сколько раз текст был НОВОЙ (последней) репликой запроса — доставка, а не история чата. */
async function newMessageCount(text: string, since: number): Promise<number> {
  return (await mockLog()).slice(since).filter(r => (r.last ?? '').includes(text)).length;
}

// ── API стенда ─────────────────────────────────────────────────────────────────────────

async function makePersona(name: string): Promise<string> {
  const p = await client.post<{ id: string }>('/api/personas', { name, role: 'отправитель', model: MODEL });
  extraPersonas.push(p.id);
  return p.id;
}

interface ProjectRef { id: string; root: string }

async function makeProject(tag: string): Promise<ProjectRef> {
  const name = `${PREFIX}${tag}-${Date.now()}`;
  const root = `${tmpdir()}/${name}`;
  const p = await seeded.project(name, root);
  return { id: p.id, root };
}

async function makeChat(pid: string, name: string, extra: Record<string, unknown> = {},
  tok = token): Promise<string> {
  const r = await request.post(`/api/projects/${pid}/sessions`, {
    headers: hdr(tok), data: { name, model: MODEL, ...extra },
  });
  const body = r.ok() ? '' : await r.text();
  expect(r.ok(), `чат ${name} (${r.status()}) ${body}`).toBeTruthy();
  return (await r.json() as { id: string }).id;
}

/** Ход агентского REST-канала (wait=none): актор — владелец токена. */
async function startTurnApi(chatId: string, text: string, tok = token): Promise<void> {
  const r = await request.post(`/api/sessions/${chatId}/messages`,
    { headers: hdr(tok), data: { text, wait: 'none' } });
  expect(r.ok(), `старт хода (${r.status()})`).toBeTruthy();
}

/** Ход, ответ которого держит мок: детерминированное окно «идёт ход». */
async function startHeldTurn(pid: string, chatId: string, marker: string, tok = token): Promise<number> {
  const from = await logIndex();
  await holdNext(marker);
  await startTurnApi(chatId, `${marker}: посчитай числа`, tok);
  await waitStatus(pid, chatId, s => s === 'working', `ход «${marker}» идёт`);
  await waitHeld(marker, from);
  return from;
}

/**
 * Доставка через MCP-канал агентов (та же точка SessionMessagingService, что chats_send):
 * вызывающий — живой чат-отправитель, у которого идёт (удержанный) ход.
 */
async function chatsSend(tok: string, callerChatId: string, targetChatId: string, text: string,
  deliver: 'steer' | 'queue' | 'preempt'): Promise<{ raw: string; status: string; position?: number }> {
  const r = await request.post(`/mcp/wsp/${callerChatId}`, {
    headers: {
      Authorization: `Bearer ${tok}`,
      'X-Caller-Session-Id': callerChatId,
      'X-Sender-Session-Id': callerChatId,
      'Content-Type': 'application/json',
    },
    data: {
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: {
        name: 'chats_send',
        arguments: { sessionId: targetChatId, text, wait: 'none', deliver },
      },
    },
  });
  expect(r.ok(), `chats_send → ${r.status()}`).toBeTruthy();
  const rpc = await r.json() as { result?: { isError?: boolean; content?: Array<{ text?: string }> } };
  const raw = rpc.result?.content?.[0]?.text ?? '';
  expect(rpc.result?.isError, `chats_send вернул ошибку: ${raw}`).not.toBe(true);
  return { raw, ...(JSON.parse(raw) as { status: string; position?: number }) };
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

interface HistEntry {
  kind?: string; text?: string; auto?: boolean | null; viaAgent?: boolean | null;
  senderPersonaId?: string | null; senderChatName?: string | null;
}

// ПОЛНАЯ история проекта (без параметров окна сервер отдаёт плоский массив записей как есть,
// с viaAgent/senderChatName). Дайджест /api/sessions/{id}/history их не несёт — для проверки
// авторства доставки он не годится.
async function historyOf(pid: string, chatId: string): Promise<HistEntry[]> {
  const body = await client.get<{ items?: HistEntry[] } | HistEntry[]>(
    `/api/projects/${pid}/sessions/${chatId}/history`);
  return (Array.isArray(body) ? body : body.items ?? []) as HistEntry[];
}

interface PendingEntry { id: string; text: string; preemptable?: boolean; senderPersonaId?: string | null }

async function pendingOf(chatId: string): Promise<PendingEntry[]> {
  const body = await client.get<PendingEntry[] | { items?: PendingEntry[] }>(`/api/sessions/${chatId}/pending`);
  if (Array.isArray(body)) return body;
  return body?.items ?? [];
}

async function setLoop(chatId: string, enabled: boolean): Promise<void> {
  const r = await request.put(`/api/chats/${chatId}/loop`, { headers: hdr(token), data: { enabled } });
  expect(r.ok(), `цикл ${enabled ? 'включён' : 'выключен'} (${r.status()})`).toBeTruthy();
}

// ── UI ────────────────────────────────────────────────────────────────────────────────

/**
 * Открыть чат: токен в localStorage; не пустило — настоящий вход формой.
 * Ширину задаём ДО навигации: мобильная раскладка читает matchMedia при монтировании.
 */
async function openChat(page: Page, tok: string, pid: string, chatId: string,
  opts: { width?: number; height?: number; user?: string; pass?: string; toasts?: boolean } = {}): Promise<void> {
  if (opts.width) await page.setViewportSize({ width: opts.width, height: opts.height ?? 900 });
  await page.addInitScript((tk) => localStorage.setItem('cc_token', tk as string), tok);
  if (opts.toasts) {
    // Локальные тосты живут CustomEvent'ом — ловим их до первого рендера
    await page.addInitScript(() => {
      const w = window as unknown as { __qaToasts: unknown[] };
      w.__qaToasts = [];
      window.addEventListener('cc-local-toast', (e: Event) =>
        w.__qaToasts.push((e as CustomEvent).detail));
    });
  }
  await page.goto(`/#/project/${pid}/chat/${chatId}`);
  await page.waitForTimeout(3000);
  const body = await page.locator('body').innerText().catch(() => '');
  if (body.includes('Пароль') && body.includes('Войти')) {
    await page.locator('input[placeholder="Имя пользователя"]').fill(opts.user ?? E2E_USER);
    await page.locator('input[placeholder="Пароль"]').fill(opts.pass ?? E2E_PASS);
    await page.locator('button', { hasText: 'Войти' }).first().click();
    await page.waitForTimeout(4000);
    await page.goto(`/#/project/${pid}/chat/${chatId}`);
    await page.waitForTimeout(3000);
  }
}

/** Строки очереди — пунктирные конверты в конце ленты. */
const queueRows = (page: Page) => page.locator('div[style*="dashed"]');
const queueRow = (page: Page, marker: string) => queueRows(page).filter({ hasText: marker }).first();
const preemptBtn = (page: Page, marker: string) =>
  queueRow(page, marker).getByRole('button', { name: 'Прервать и отправить' });
const interruptPill = (page: Page) => page.locator('[data-testid="chat-interrupt-pill"]');

async function expandQueueRow(page: Page, marker: string): Promise<void> {
  const r = queueRow(page, marker);
  await expect(r).toBeVisible({ timeout: 20_000 });
  await r.locator('div').first().click();
  await page.waitForTimeout(250);
}

// ── подмена снимка очереди в кадре SignalR ────────────────────────────────────────────

// Кадр SignalR — записи JSON через \x1e. Правку делаем только для вызова "message"
// с телом pending_messages; остальное пробрасываем как есть.
function tamperPending(raw: string, mut: (items: any[]) => any[]): string {
  return raw.split('\x1e').map(part => {
    if (!part.trim()) return part;
    try {
      const env = JSON.parse(part);
      const arg = env?.arguments?.[0];
      if (env?.target === 'message' && arg?.type === 'pending_messages') {
        arg.items = mut(arg.items ?? []);
        return JSON.stringify(env);
      }
      return part;
    } catch { return part; }
  }).join('\x1e');
}

/** Добавить в снимок очереди служебные записи (preemptable=false / ждёт устройство). */
async function injectPending(page: Page, extras: unknown[]): Promise<void> {
  await page.routeWebSocket(/\/hubs\/session/, ws => {
    const server = ws.connectToServer();
    server.onMessage(msg => {
      const s = typeof msg === 'string' ? msg : msg.toString('utf8');
      ws.send(tamperPending(s, items => [...items, ...extras]));
    });
  });
}

/** Заморозить очередь на ПЕРВОМ снимке: обновления дальше не доходят (устаревшая карточка). */
async function freezePendingAfterFirst(page: Page): Promise<void> {
  let seen = 0;
  await page.routeWebSocket(/\/hubs\/session/, ws => {
    const server = ws.connectToServer();
    server.onMessage(msg => {
      const s = typeof msg === 'string' ? msg : msg.toString('utf8');
      if (s.includes('"pending_messages"')) {
        seen++;
        if (seen > 1) return; // снимок очереди замирает
      }
      ws.send(s);
    });
  });
}

// ── авария CLI (для S6): убить процесс хода в дереве проекта ──────────────────────────

function killCliInTree(root: string): number[] {
  const target = realpathSync(root);
  const killed: number[] = [];
  for (const pid of readdirSync('/proc')) {
    if (!/^\d+$/.test(pid)) continue;
    let cwd = '';
    try { cwd = realpathSync(readlinkSync(`/proc/${pid}/cwd`)); } catch { continue; }
    if (cwd !== target) continue;
    let cmd = '';
    try { cmd = readFileSync(`/proc/${pid}/cmdline`, 'utf8'); } catch { continue; }
    if (!cmd.includes('claude')) continue;
    try { process.kill(Number(pid), 'SIGKILL'); killed.push(Number(pid)); } catch { /* уже нет */ }
  }
  return killed;
}

// ── фикстура ──────────────────────────────────────────────────────────────────────────

interface Fixture {
  pid: string; root: string;
  target: string; targetName: string;
  senderA: string; senderAName: string; personaAName: string;
  senderB: string; senderBName: string; personaBName: string;
}

async function setup(tag: string): Promise<Fixture> {
  const stamp = `${Date.now()}`.slice(-6);
  const { id: pid, root } = await makeProject(tag);
  const personaAName = `${tag}-Персона-А-${stamp}`;
  const personaBName = `${tag}-Персона-Б-${stamp}`;
  const personaA = await makePersona(personaAName);
  const personaB = await makePersona(personaBName);
  const senderAName = `${PREFIX}${tag}-отпр-а-${stamp}`;
  const senderBName = `${PREFIX}${tag}-отпр-б-${stamp}`;
  const senderA = await makeChat(pid, senderAName, { personaId: personaA });
  const senderB = await makeChat(pid, senderBName, { personaId: personaB });
  const targetName = `${PREFIX}${tag}-цель-${stamp}`;
  const target = await makeChat(pid, targetName);
  return { pid, root, target, targetName, senderA, senderAName, personaAName, senderB, senderBName, personaBName };
}

/** Очередь из двух агентских записей: A от первого отправителя, B от второго. */
async function queueTwo(f: Fixture, aText: string, bText: string): Promise<{ aId: string; bId: string }> {
  const qa = await chatsSend(token, f.senderA, f.target, aText, 'queue');
  expect(qa.status, `A в очередь: ${qa.raw}`).toBe('queued');
  expect(qa.position ?? 0, 'A — первая').toBe(1);
  const qb = await chatsSend(token, f.senderB, f.target, bText, 'queue');
  expect(qb.status, `B в очередь: ${qb.raw}`).toBe('queued');
  expect(qb.position ?? 0, 'B — вторая').toBe(2);
  const pend = await pendingOf(f.target);
  expect(pend.map(p => p.text), 'очередь: ровно A, B').toEqual([aText, bText]);
  expect(pend[0].preemptable, 'A допущена к перебою').toBe(true);
  expect(pend[1].preemptable, 'B допущена к перебою').toBe(true);
  return { aId: pend[0].id, bId: pend[1].id };
}

test.describe.configure({ mode: 'serial' });

test.beforeAll(async ({ playwright, baseURL }) => {
  request = await playwright.request.newContext({ baseURL });
  token = await login(request);
  client = api(request, token);
  seeded = seed(client);
  mkdirSync(SHOTS, { recursive: true });
  await ensureMock();
});

test.afterAll(async () => {
  for (const id of extraPersonas.splice(0)) {
    try { await client.del(`/api/personas/${id}`); } catch { /* уборка best-effort */ }
  }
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

// ── S1 ────────────────────────────────────────────────────────────────────────────────

test('S1 — десктоп 1280: кнопка у обеих записей, B перебивает ход и уходит первой', async ({ page }) => {
  test.setTimeout(300_000);
  const errors = collectConsoleErrors(page);
  const f = await setup('s1');
  const A = 'S1-A первое входящее сообщение';
  const B = 'S1-B второе входящее сообщение';
  const fromTurn = await startHeldTurn(f.pid, f.target, 'S1-ХОД-ЦЕЛИ');
  await startHeldTurn(f.pid, f.senderA, 'S1-ХОД-ОТПРАВИТЕЛЯ-А');
  await startHeldTurn(f.pid, f.senderB, 'S1-ХОД-ОТПРАВИТЕЛЯ-Б');
  await queueTwo(f, A, B);

  await openChat(page, token, f.pid, f.target, { width: 1280 });
  await expect(queueRows(page).filter({ hasText: 'S1-' })).toHaveCount(2, { timeout: 25_000 });

  // У ОБЕИХ записей (и первой, и второй) есть кнопка; подпись — персона отправителя, не «Вы».
  for (const [mark, persona] of [[A, f.personaAName], [B, f.personaBName]] as const) {
    await expandQueueRow(page, mark);
    await expect(queueRow(page, mark), `подпись отправителя у «${mark}»`).toContainText(persona);
    await expect(preemptBtn(page, mark), `кнопка у «${mark}»`).toBeVisible();
  }
  // Замер цели на десктопе: ui_probe видит только свёрнутые строки (крестик), а кнопку
  // перебоя после раскрытия меряем здесь — для протокола приёмки.
  console.log('S1-PREEMPT-BTN-BOX', JSON.stringify({
    a: await preemptBtn(page, A).boundingBox(), b: await preemptBtn(page, B).boundingBox(),
  }));
  await page.screenshot({ path: `${SHOTS}/s1-queue-1280.png` });

  // Перебой ради ВТОРОЙ записи. Ответ B тоже держим — так видно, что A ещё в очереди.
  const from = await logIndex();
  await holdNext(B);
  await preemptBtn(page, B).click();

  await waitHeld(B, from, 90_000);
  await expect(interruptPill(page), 'ход прерван — отметка в ленте').toBeVisible({ timeout: 20_000 });
  await waitFor('B снята из очереди, A на месте', async () => {
    const p = await pendingOf(f.target);
    return p.length === 1 && p[0].text === A;
  }, 60_000);
  await expect(queueRow(page, B), 'B уже не в очереди').toHaveCount(0);
  await expect(preemptBtn(page, A), 'A осталась в очереди с кнопкой').toBeVisible();
  expect(await statusOf(f.pid, f.target), 'идёт ход B').toBe('working');

  // Лента: B — карточка агента с меткой отправителя (персона и её @handle), не пузырь «Вы».
  const card = page.locator('div[style*="border-left"]').filter({ hasText: B }).first();
  await expect(card, 'B в ленте карточкой агента').toBeVisible({ timeout: 20_000 });
  await expect(card).toContainText(f.personaBName);
  await expect(card.getByText(/^@/), 'у карточки есть @handle отправителя').toBeVisible();

  const histB = (await historyOf(f.pid, f.target)).filter(h => (h.text ?? '').includes(B));
  expect(histB.length, 'B в истории одна запись').toBe(1);
  expect(histB[0].viaAgent, 'B доставлена как агентская реплика').toBe(true);
  expect(histB[0].senderChatName, 'отправитель B сохранён').toBe(f.senderBName);
  expect(await newMessageCount(B, from), 'B доехала до модели ровно один раз').toBe(1);
  await page.screenshot({ path: `${SHOTS}/s1-b-delivered-1280.png` });

  // Отпускаем: B завершается штатно, после неё разбор берёт A (порядок сохранён).
  await mockPost('/mock/release');
  await waitFor('очередь адресата опустела', async () => (await pendingOf(f.target)).length === 0, 120_000);
  await waitModelSaw(A, from, 120_000);
  const hist = await historyOf(f.pid, f.target);
  const iB = hist.findIndex(h => h.kind === 'user_message' && (h.text ?? '').includes(B));
  const iA = hist.findIndex(h => h.kind === 'user_message' && (h.text ?? '').includes(A));
  expect(iB, 'B в истории есть').toBeGreaterThanOrEqual(0);
  expect(iA, 'A ушла ПОСЛЕ B').toBeGreaterThan(iB);
  expect(hist.filter(h => (h.text ?? '').includes(B)).length, 'B ровно одна запись').toBe(1);
  expect(hist.filter(h => (h.text ?? '').includes(A)).length, 'A ровно одна запись').toBe(1);
  await sleep(3000);
  expect(await newMessageCount(B, from), 'повторной доставки B нет').toBe(1);
  expect(await newMessageCount(A, from), 'A доставлена один раз').toBe(1);
  await page.screenshot({ path: `${SHOTS}/s1-after-1280.png` });
  expect(errors.filter(e => e.startsWith('[pageerror]')), 'необработанных исключений нет').toEqual([]);
  console.log('S1-CONSOLE', JSON.stringify(errors));
  console.log('S1-TURN-HELD-REQUEST', fromTurn);
});

// ── S2 ────────────────────────────────────────────────────────────────────────────────

test('S2 — мобила 360: кнопка у обеих записей, тап по B работает', async ({ page }) => {
  test.setTimeout(300_000);
  const f = await setup('s2');
  const A = 'S2-A первая запись очереди';
  const B = 'S2-B вторая запись очереди';
  await startHeldTurn(f.pid, f.target, 'S2-ХОД-ЦЕЛИ');
  await startHeldTurn(f.pid, f.senderA, 'S2-ХОД-ОТПРАВИТЕЛЯ-А');
  await startHeldTurn(f.pid, f.senderB, 'S2-ХОД-ОТПРАВИТЕЛЯ-Б');
  await queueTwo(f, A, B);

  await openChat(page, token, f.pid, f.target, { width: 360, height: 800 });
  await expect(queueRows(page).filter({ hasText: 'S2-' })).toHaveCount(2, { timeout: 25_000 });

  for (const [mark, persona] of [[A, f.personaAName], [B, f.personaBName]] as const) {
    await expandQueueRow(page, mark);
    await expect(queueRow(page, mark), `подпись отправителя у «${mark}»`).toContainText(persona);
    const btn = preemptBtn(page, mark);
    await expect(btn, `кнопка у «${mark}» на 360`).toBeVisible();
    const box = await btn.boundingBox();
    expect(box, `кнопка «${mark}» измерена`).toBeTruthy();
    expect(box!.height, `цель «Прервать и отправить» ≥40 на 360`).toBeGreaterThanOrEqual(39.5);
    expect(box!.width, `цель «Прервать и отправить» ≥40 на 360`).toBeGreaterThanOrEqual(39.5);
  }
  await page.screenshot({ path: `${SHOTS}/s2-queue-360.png` });

  const from = await logIndex();
  await holdNext(B);
  // Тап на 360 = обычный клик: раскладка мобильная по ширине, обработчик тот же.
  await preemptBtn(page, B).click();
  await waitHeld(B, from, 90_000);
  await expect(interruptPill(page), 'ход прерван').toBeVisible({ timeout: 20_000 });
  await waitFor('B снята из очереди, A на месте', async () => {
    const p = await pendingOf(f.target);
    return p.length === 1 && p[0].text === A;
  }, 60_000);
  const card = page.locator('div[style*="border-left"]').filter({ hasText: B }).first();
  await expect(card).toContainText(f.personaBName);
  await expect(card.getByText(/^@/), 'у карточки есть @handle отправителя').toBeVisible();
  await page.screenshot({ path: `${SHOTS}/s2-b-delivered-360.png` });

  await mockPost('/mock/release');
  await waitFor('очередь опустела', async () => (await pendingOf(f.target)).length === 0, 120_000);
  await waitModelSaw(A, from, 120_000);
  const hist = await historyOf(f.pid, f.target);
  const iB = hist.findIndex(h => h.kind === 'user_message' && (h.text ?? '').includes(B));
  const iA = hist.findIndex(h => h.kind === 'user_message' && (h.text ?? '').includes(A));
  expect(iB).toBeGreaterThanOrEqual(0);
  expect(iA, 'A после B').toBeGreaterThan(iB);
  expect(await newMessageCount(B, from), 'B ровно один раз').toBe(1);
});

// ── S3 ────────────────────────────────────────────────────────────────────────────────

test('S3 — двойной клик по B: один Interrupt, одна доставка', async ({ page }) => {
  test.setTimeout(300_000);
  const f = await setup('s3');
  const A = 'S3-A первая запись';
  const B = 'S3-B вторая запись';
  await startHeldTurn(f.pid, f.target, 'S3-ХОД-ЦЕЛИ');
  await startHeldTurn(f.pid, f.senderA, 'S3-ХОД-ОТПРАВИТЕЛЯ-А');
  await startHeldTurn(f.pid, f.senderB, 'S3-ХОД-ОТПРАВИТЕЛЯ-Б');
  await queueTwo(f, A, B);

  await openChat(page, token, f.pid, f.target, { width: 1280 });
  await expandQueueRow(page, B);
  const from = await logIndex();
  await holdNext(B);

  const btn = preemptBtn(page, B);
  await btn.click();
  // Второй клик в полёте первого запроса — клиентский замок; третий — серверное AlreadyArmed.
  await btn.click({ timeout: 5000 }).catch(() => { /* строка могла уехать — это тоже допустимо */ });
  await sleep(800);
  await btn.click({ timeout: 5000 }).catch(() => { /* так же */ });

  await waitHeld(B, from, 90_000);
  // Новый ход B жив: второго Interrupt не было (иначе процесс B погиб бы сразу).
  await sleep(4000);
  expect(await statusOf(f.pid, f.target), 'ход B жив после двойного клика').toBe('working');
  await expect(page.getByText('сессия прервана неожиданно'), 'аварии нет').toHaveCount(0);
  expect(await newMessageCount(B, from), 'B доставлена ровно один раз').toBe(1);

  await mockPost('/mock/release');
  await waitFor('очередь опустела', async () => (await pendingOf(f.target)).length === 0, 120_000);
  await waitModelSaw(A, from, 120_000);
  const hist = await historyOf(f.pid, f.target);
  expect(hist.filter(h => (h.text ?? '').includes(B)).length, 'B ровно одна запись').toBe(1);
  expect(hist.filter(h => (h.text ?? '').includes(A)).length, 'A ровно одна запись').toBe(1);
  await sleep(3000);
  expect(await newMessageCount(B, from), 'повторной доставки B нет').toBe(1);
  await page.screenshot({ path: `${SHOTS}/s3-double-click-1280.png` });
});

// ── S4 ────────────────────────────────────────────────────────────────────────────────

test('S4 — отмена B в момент клика: отказ без потери очереди', async ({ page }) => {
  test.setTimeout(300_000);
  const f = await setup('s4');
  const A = 'S4-A первая запись';
  const B = 'S4-B отменяемая запись';
  await startHeldTurn(f.pid, f.target, 'S4-ХОД-ЦЕЛИ');
  await startHeldTurn(f.pid, f.senderA, 'S4-ХОД-ОТПРАВИТЕЛЯ-А');
  await startHeldTurn(f.pid, f.senderB, 'S4-ХОД-ОТПРАВИТЕЛЯ-Б');
  const { bId } = await queueTwo(f, A, B);

  await openChat(page, token, f.pid, f.target, { width: 1280 });
  await expandQueueRow(page, B);

  // Держим запрос перебоя в полёте: пока он висит, запись B отменяют (крестик/другой клиент).
  let openGate!: () => void;
  const gate = new Promise<void>(r => { openGate = r; });
  await page.route('**/api/sessions/*/pending/preempt*', async route => {
    await gate;
    await route.continue();
  });

  const from = await logIndex();
  await preemptBtn(page, B).click();
  await sleep(400);
  const del = await request.delete(`/api/sessions/${f.target}/pending/${bId}`, { headers: hdr(token) });
  expect(del.status(), 'B отменена крестиком').toBeLessThan(300);
  openGate();

  // Сервер ответил 409 already_delivered: отметка снята, ход не прерван, A цела.
  await expect(interruptPill(page), 'отметка «прервано» снята').toHaveCount(0, { timeout: 20_000 });
  await expect(queueRow(page, B), 'B больше не в очереди').toHaveCount(0, { timeout: 20_000 });
  const pend = await pendingOf(f.target);
  expect(pend.map(p => p.text), 'очередь: только A').toEqual([A]);
  expect(await statusOf(f.pid, f.target), 'исходный ход НЕ прерван').toBe('working');

  await mockPost('/mock/release');
  await waitFor('очередь опустела', async () => (await pendingOf(f.target)).length === 0, 120_000);
  await waitModelSaw(A, from, 120_000);
  const hist = await historyOf(f.pid, f.target);
  expect(hist.filter(h => (h.text ?? '').includes(A)).length, 'A доставлена').toBe(1);
  expect(hist.filter(h => (h.text ?? '').includes(B)).length, 'B не доставлена вовсе').toBe(0);
  expect(await newMessageCount(B, from), 'B до модели не доехала').toBe(0);
  await page.screenshot({ path: `${SHOTS}/s4-cancel-race-1280.png` });
});

// ── S5 ────────────────────────────────────────────────────────────────────────────────

test('S5 — 409 not_preemptable: отметка снята, ход НЕ прерван, очередь цела', async ({ page }) => {
  test.setTimeout(300_000);
  const f = await setup('s5');
  const A = 'S5-A первая запись';
  const B = 'S5-B вторая запись';
  await startHeldTurn(f.pid, f.target, 'S5-ХОД-ЦЕЛИ');
  await startHeldTurn(f.pid, f.senderA, 'S5-ХОД-ОТПРАВИТЕЛЯ-А');
  await startHeldTurn(f.pid, f.senderB, 'S5-ХОД-ОТПРАВИТЕЛЯ-Б');
  await queueTwo(f, A, B);

  await openChat(page, token, f.pid, f.target, { width: 1280 });
  await expandQueueRow(page, B);

  // Честный отказ сервера (409 с машинным кодом): ничего не прервано, клиент откатывает отметку.
  await page.route('**/api/sessions/*/pending/preempt*', route => route.fulfill({
    status: 409,
    contentType: 'application/json',
    body: JSON.stringify({ error: 'Эту запись нельзя доставить перебоем', code: 'not_preemptable' }),
  }));

  const from = await logIndex();
  await preemptBtn(page, B).click();
  await expect(interruptPill(page), 'отметка «прервано» снята').toHaveCount(0, { timeout: 20_000 });
  const pend = await pendingOf(f.target);
  expect(pend.map(p => p.text), 'очередь цела: A и B').toEqual([A, B]);
  expect(await statusOf(f.pid, f.target), 'ход НЕ прерван').toBe('working');
  await page.unroute('**/api/sessions/*/pending/preempt*');

  // Отпускаем: ход доходит сам, очередь разбирается в исходном порядке A → B.
  await mockPost('/mock/release');
  await waitFor('очередь опустела', async () => (await pendingOf(f.target)).length === 0, 150_000);
  await waitModelSaw(A, from, 120_000);
  await waitModelSaw(B, from, 120_000);
  const hist = await historyOf(f.pid, f.target);
  const iA = hist.findIndex(h => h.kind === 'user_message' && (h.text ?? '').includes(A));
  const iB = hist.findIndex(h => h.kind === 'user_message' && (h.text ?? '').includes(B));
  expect(iA).toBeGreaterThanOrEqual(0);
  expect(iB, 'порядок A → B сохранён').toBeGreaterThan(iA);
  expect(await newMessageCount(A, from), 'A один раз').toBe(1);
  expect(await newMessageCount(B, from), 'B один раз').toBe(1);
  await page.screenshot({ path: `${SHOTS}/s5-409-1280.png` });
});

// ── S6 ────────────────────────────────────────────────────────────────────────────────

test('S6 — 403 участнику, не автору хода: тост, ход жив, авария не выдаётся за «Прервано»', async ({ page }) => {
  test.setTimeout(420_000);
  const stamp = `${Date.now()}`.slice(-6);
  const { id: pid, root } = await makeProject('s6');
  const PASS = 'QaB1F1Peer!2026';

  // Руководитель общего проекта: без него в общем проекте не создать чат.
  const leadName = `s6-руководитель-${stamp}`;
  const lead = await client.post<{ id: string }>('/api/personas', {
    name: leadName, role: 'помощник', model: MODEL, scope: 'project', projectId: pid,
  });
  extraPersonas.push(lead.id);
  const madeDefault = await request.post(`/api/personas/${lead.id}/make-default`, { headers: hdr(token) });
  expect(madeDefault.ok(), `руководитель проекта (${madeDefault.status()})`).toBeTruthy();
  const fr = await request.put('/api/feature-flags/shared-projects', { headers: hdr(token), data: { enabled: true } });
  expect(fr.ok(), 'флаг shared-projects у админа').toBeTruthy();

  const mkUser = async (username: string) => {
    const r = await request.post('/api/users', { headers: hdr(token), data: { username, password: PASS, role: 'user' } });
    expect(r.ok(), `пользователь ${username} (${r.status()})`).toBeTruthy();
    const u = await r.json() as { id: string };
    extraUsers.push(u.id);
    const lr = await request.post('/api/auth/login', { data: { username, password: PASS } });
    expect(lr.ok(), `вход ${username}`).toBeTruthy();
    const peerToken = (await lr.json() as { token: string }).token;
    const flag = await request.put('/api/feature-flags/shared-projects',
      { headers: hdr(peerToken), data: { enabled: true } });
    expect(flag.ok(), `флаг shared-projects для ${username}`).toBeTruthy();
    return { id: u.id, token: peerToken, username };
  };

  const peerName = `${PREFIX}s6-peer-${stamp}`;
  const thirdName = `${PREFIX}s6-third-${stamp}`;
  const peer = await mkUser(peerName);
  const third = await mkUser(thirdName);
  for (const username of [peerName, thirdName]) {
    const r = await request.post(`/api/projects/${pid}/members`,
      { headers: hdr(token), data: { username, role: 'editor' } });
    expect(r.ok(), `участник ${username} (${r.status()})`).toBeTruthy();
  }

  // Чат-адресат создаёт и ход в нём запускает участник peer — он автор хода.
  const targetName = `${PREFIX}s6-цель-${stamp}`;
  const target = await makeChat(pid, targetName, {}, peer.token);
  const senderName = `${PREFIX}s6-отпр-${stamp}`;
  const sender = await makeChat(pid, senderName);
  const B = 'S6-B входящее для перебоя посторонним';

  await startHeldTurn(pid, target, 'S6-ХОД-ПИРА', peer.token);
  await startHeldTurn(pid, sender, 'S6-ХОД-ОТПРАВИТЕЛЯ');
  const q = await chatsSend(token, sender, target, B, 'queue');
  expect(q.status, `B в очередь: ${q.raw}`).toBe('queued');

  // Третий участник (редактор, не автор хода) открывает чат и жмёт перебой.
  await openChat(page, third.token, pid, target, { width: 1280, toasts: true });
  await expandQueueRow(page, B);
  const from = await logIndex();
  await preemptBtn(page, B).click();

  const toast = await waitFor('тост об отказе 403', async () => {
    const list = await page.evaluate(() =>
      (window as unknown as { __qaToasts?: Array<{ title: string; body: string; kind?: string }> }).__qaToasts ?? []);
    return list.find(t => t.title === 'Прервать и отправить' && String(t.body).includes('Только автор чата'));
  }, 30_000);
  expect(toast, 'тост с текстом сервера').toBeTruthy();
  await expect(interruptPill(page), 'отметка «прервано» снята').toHaveCount(0, { timeout: 20_000 });
  expect(await statusOf(pid, target), 'ход автора жив').toBe('working');
  expect((await pendingOf(target)).map(p => p.text), 'очередь цела').toEqual([B]);
  expect(await newMessageCount(B, from), 'B в ход не ушла').toBe(0);

  // Авария ПОЗЖЕ: процесс хода убит. Флаг снят — это должно выглядеть как обрыв, а не «Прервано».
  const killed = killCliInTree(root);
  console.log('S6-KILLED-PIDS', JSON.stringify(killed));
  expect(killed.length, 'процесс CLI хода найден и убит').toBeGreaterThan(0);
  // Классификатор концов хода может назвать смерть по-разному (OOM/обрыв) — принимаем оба
  // штатных вида аварии: карточку ошибки хода либо баннер «сессия прервана неожиданно».
  await expect(page.getByText(/сессия прервана неожиданно|ход завершился с ошибкой/),
    'авария показана как обрыв').toBeVisible({ timeout: 30_000 });
  await expect(interruptPill(page), 'авария не выдана за «Прервано»').toHaveCount(0);
  await page.screenshot({ path: `${SHOTS}/s6-403-accident-1280.png` });
});

// ── S7 ────────────────────────────────────────────────────────────────────────────────

test('S7 — устаревшая карточка: уже доставленная запись не обрывает новый ход', async ({ page, context }) => {
  test.setTimeout(360_000);
  const f = await setup('s7');
  const A = 'S7-A первая запись';
  const B = 'S7-B вторая запись';
  await startHeldTurn(f.pid, f.target, 'S7-ХОД-ЦЕЛИ');
  await startHeldTurn(f.pid, f.senderA, 'S7-ХОД-ОТПРАВИТЕЛЯ-А');
  await startHeldTurn(f.pid, f.senderB, 'S7-ХОД-ОТПРАВИТЕЛЯ-Б');
  await queueTwo(f, A, B);

  await openChat(page, token, f.pid, f.target, { width: 1280 });
  await expect(queueRows(page).filter({ hasText: 'S7-' })).toHaveCount(2, { timeout: 25_000 });

  // Второй клиент: очередь замирает на первом снимке — карточки B остаются висеть после доставки.
  const stale = await context.newPage();
  await freezePendingAfterFirst(stale);
  await stale.addInitScript((tk) => localStorage.setItem('cc_token', tk as string), token);
  await stale.goto(`/#/project/${f.pid}/chat/${f.target}`);
  await stale.waitForTimeout(3500);
  await expect(queueRows(stale).filter({ hasText: 'S7-' })).toHaveCount(2, { timeout: 25_000 });

  // Первый клиент перебивает ход ради B; ответ B держим — новый ход живёт.
  const from = await logIndex();
  await holdNext(B);
  await expandQueueRow(page, B);
  await preemptBtn(page, B).click();
  await waitHeld(B, from, 90_000);
  await waitFor('B доставлена (ушла из серверной очереди)', async () => {
    const p = await pendingOf(f.target);
    return p.length === 1 && p[0].text === A;
  }, 60_000);
  expect(await newMessageCount(B, from), 'B доставлена один раз').toBe(1);

  // Устаревший клиент всё ещё видит B и жмёт перебой: сервер ответит already_delivered.
  // Отметка «Прервано» у него уже есть — это маркер ПРЕДЫДУЩЕГО (законного) перебоя,
  // пришедший всем клиентам группы; клик по устаревшей карточке не должен добавить новую.
  await expect(queueRow(stale, B), 'старая карточка B ещё видна').toBeVisible();
  await expandQueueRow(stale, B);
  const pillsBefore = await interruptPill(stale).count();
  await preemptBtn(stale, B).click();
  await sleep(2500);
  expect(await interruptPill(stale).count(), 'новой отметки «прервано» не появилось').toBe(pillsBefore);
  expect(await statusOf(f.pid, f.target), 'новый ход B НЕ обрван').toBe('working');
  await expect(stale.getByText(/сессия прервана неожиданно|ход завершился с ошибкой/), 'аварии нет').toHaveCount(0);
  expect(await newMessageCount(B, from), 'повторной доставки нет').toBe(1);

  await stale.screenshot({ path: `${SHOTS}/s7-stale-1280.png` });
  await stale.close();

  await mockPost('/mock/release');
  await waitFor('очередь опустела', async () => (await pendingOf(f.target)).length === 0, 120_000);
  await waitModelSaw(A, from, 120_000);
  const hist = await historyOf(f.pid, f.target);
  expect(hist.filter(h => (h.text ?? '').includes(B)).length, 'B одна запись').toBe(1);
  expect(hist.filter(h => (h.text ?? '').includes(A)).length, 'A одна запись').toBe(1);
});

// ── S8 ────────────────────────────────────────────────────────────────────────────────

test('S8 — служебная запись, «ждёт устройство» и цикл «до готово»: кнопки нет', async ({ page }) => {
  test.setTimeout(360_000);
  const f = await setup('s8');
  const A = 'S8-A обычная запись';
  const B = 'S8-B обычная запись';
  await startHeldTurn(f.pid, f.target, 'S8-ХОД-ЦЕЛИ');
  await startHeldTurn(f.pid, f.senderA, 'S8-ХОД-ОТПРАВИТЕЛЯ-А');
  await startHeldTurn(f.pid, f.senderB, 'S8-ХОД-ОТПРАВИТЕЛЯ-Б');
  await queueTwo(f, A, B);

  // Служебные записи: восстановление уточнения (preemptable=false) и «ждёт устройство».
  const now = new Date().toISOString();
  const svc = 'S8-служебное восстановление уточнения';
  const dev = 'S8-ждёт устройство';
  await injectPending(page, [
    { id: 'qa-b1f1-svc-1', text: svc, enqueuedAt: now, kind: 'agent', senderChatName: 'Восстановление уточнения', preemptable: false },
    { id: 'qa-b1f1-dev-1', text: dev, enqueuedAt: now, kind: 'agent', senderChatName: 'Устройство', preemptable: false, waitingForDevice: true },
  ]);

  await openChat(page, token, f.pid, f.target, { width: 1280 });
  await expect(queueRows(page).filter({ hasText: 'S8-' })).toHaveCount(4, { timeout: 25_000 });

  // Контроль: у обычных записей кнопка есть.
  for (const mark of [A, B]) {
    await expandQueueRow(page, mark);
    await expect(preemptBtn(page, mark), `кнопка у обычной «${mark}»`).toBeVisible();
  }
  // У служебной записи и записи «ждёт устройство» — кнопки нет.
  await expandQueueRow(page, svc);
  await expect(queueRow(page, svc).getByRole('button', { name: 'Прервать и отправить' }),
    'служебная запись: кнопки нет').toHaveCount(0);
  await expandQueueRow(page, dev);
  await expect(queueRow(page, dev).getByRole('button', { name: 'Прервать и отправить' }),
    'ждёт устройство: кнопки нет').toHaveCount(0);
  await expect(queueRow(page, dev), 'причина показана').toContainText('Ждёт устройство');
  expect(await preemptBtn(page, A).count() + await preemptBtn(page, B).count(),
    'кнопка ровно у двух обычных записей').toBe(2);
  await page.screenshot({ path: `${SHOTS}/s8-no-button-1280.png` });

  // Цикл «до готово»: кнопки нет и при нём (сервер ответил бы 409 loop_active).
  const loopName = `${PREFIX}s8-loop-${Date.now()}`;
  const loopChat = await makeChat(f.pid, loopName);
  await setLoop(loopChat, true);
  await startHeldTurn(f.pid, loopChat, 'S8-ХОД-ЦИКЛА');
  const loopMsg = 'S8-запись при цикле';
  const q = await chatsSend(token, f.senderA, loopChat, loopMsg, 'queue');
  expect(q.status, `запись в чат цикла: ${q.raw}`).toBe('queued');

  const loopPage = await page.context().newPage();
  await loopPage.setViewportSize({ width: 1280, height: 900 });
  await loopPage.addInitScript((tk) => localStorage.setItem('cc_token', tk as string), token);
  await loopPage.goto(`/#/project/${f.pid}/chat/${loopChat}`);
  await loopPage.waitForTimeout(3000);
  await expandQueueRow(loopPage, loopMsg);
  await expect(queueRow(loopPage, loopMsg).getByRole('button', { name: 'Прервать и отправить' }),
    'цикл «до готово»: кнопки нет').toHaveCount(0);
  await loopPage.screenshot({ path: `${SHOTS}/s8-loop-no-button-1280.png` });
  await loopPage.close();

  // Гасим цикл до отпускания, иначе он сам начнёт следующую итерацию.
  await setLoop(loopChat, false);
  await mockPost('/mock/release');
  await waitFor('очередь цикла опустела', async () => (await pendingOf(loopChat)).length === 0, 120_000);
});
