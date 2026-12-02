// Приёмка межагентной доставки (AG-3/AG-4): флаг, steered, Waiting.
//
// Поверхность — живой стенд ветки feat/agent-mid-turn-steering с ФЕЙКОВЫМ Anthropic-движком
// (:18131). Мок удерживает ответ на ход цели (POST /mock/hold {next:1}) — это окно
// «идёт ход», в которое агент-персона шлёт уточнение.
//
// Роли в прогоне:
//   • чат-отправитель (персона) — источник агентского уточнения; вызов chats_send идёт
//     через MCP с живым callerSessionId (доверенный вызывающий) и X-Sender-Session-Id
//     отправителя (отсюда автор-персона в записи);
//   • чат-цель — занят идущим ходом (Working + живой TurnWaiter).
//
// Скриншоты — .cc-attachments/steer-qa/shots/.

import { test, expect, type APIRequestContext } from '@playwright/test';
import { api, collectConsoleErrors, login, seed, type Api } from './helpers';

const MOCK = process.env.MOCK_URL || 'http://127.0.0.1:18131';
const SHOTS = '/home/an/Sources/ClaudeCodeServer-agent-mid-turn-steering/.cc-attachments/steer-qa/shots';
const FLAG = 'mid-turn-steering';
const PREFIX = 'qa-agentdeliv-';
const STEER_TEXT = 'УТОЧНЕНИЕ-АГЕНТА: считай только чётные числа';

test.describe.configure({ mode: 'serial' });

let request: APIRequestContext;
let token: string;
let client: Api;
let seeded: ReturnType<typeof seed>;
let projectId: string;
let personaId: string;
let agentChatId: string;

async function mockPost(path: string, body: unknown) {
  await fetch(`${MOCK}${path}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
}

async function mockLog(): Promise<Array<{ held: boolean; texts: string[] }>> {
  const r = await fetch(`${MOCK}/mock/log`);
  const body = await r.json() as { requests: Array<{ held: boolean; texts: string[] }> };
  return body.requests;
}

async function setFlag(on: boolean) {
  await client.put(`/api/feature-flags/${FLAG}`, { enabled: on });
}

/** Ча�� персоны (отправитель) и чат-цель под фейкового провайдера. */
async function makeChats(tag: string, mode?: string) {
  const stamp = Date.now();
  const project = await seeded.project(`${PREFIX}${tag}-${stamp}`, `/tmp/${PREFIX}${tag}-${stamp}`);
  const persona = await client.post<{ id: string }>('/api/personas', {
    name: `${PREFIX}персона-${stamp}`, role: 'помощник', model: 'mock-model',
  });
  const agentChat = await client.post<{ id: string }>(`/api/projects/${project.id}/sessions`, {
    name: `${PREFIX}отправитель-${stamp}`, model: 'mock-model', personaId: persona.id,
  });
  const target = await client.post<{ id: string }>(`/api/projects/${project.id}/sessions`, {
    name: `${PREFIX}цель-${stamp}`, model: 'mock-model', personaId: persona.id, ...(mode ? { mode } : {}),
  });
  return { projectId: project.id, personaId: persona.id, agentChatId: agentChat.id, targetChatId: target.id };
}

/** Запустить ход в целевом чате и держать ответ мока (окно «идёт ход»). */
async function startBusyTurn(targetChatId: string, text: string) {
  await mockPost('/mock/hold', { next: 1 });
  await client.post(`/api/sessions/${targetChatId}/messages`, { text });
  await new Promise(r => setTimeout(r, 5000));
}

async function statusOf(projectId: string, chatId: string): Promise<string> {
  const list = await client.get<Array<{ id: string; status?: string }>>(`/api/projects/${projectId}/sessions`);
  return list.find(s => s.id === chatId)?.status ?? 'unknown';
}

/** Вызов chats_send от имени агента: MCP, живой callerSessionId, отправитель — чат персоны. */
async function chatsSendAsAgent(agentChatId: string, targetChatId: string, text: string): Promise<string> {
  const r = await request.post(`/mcp/wsp/${agentChatId}`, {
    headers: {
      Authorization: `Bearer ${token}`,
      'X-Caller-Session-Id': agentChatId,
      'X-Sender-Session-Id': agentChatId,
      'Content-Type': 'application/json',
    },
    data: {
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'chats_send', arguments: { sessionId: targetChatId, text, wait: 'none' } },
    },
  });
  expect(r.ok(), `chats_send → ${r.status()}`).toBeTruthy();
  const rpc = await r.json() as any;
  return rpc.result.content[0].text as string;
}

async function historyOf(chatId: string): Promise<Array<{ kind?: string; text?: string; senderPersonaId?: string | null; viaAgent?: boolean | null; auto?: boolean | null }>> {
  const body = await client.get<any>(`/api/sessions/${chatId}/history`);
  return (body.items ?? body) as any;
}

test.beforeAll(async ({ playwright, baseURL }) => {
  request = await playwright.request.newContext({ baseURL });
  token = await login(request);
  client = api(request, token);
  seeded = seed(client);
  const stamp = Date.now();
  const project = await seeded.project(`${PREFIX}p-${stamp}`, `/tmp/${PREFIX}p-${stamp}`);
  projectId = project.id;
  const persona = await client.post<{ id: string }>('/api/personas', {
    name: `${PREFIX}персона-общая-${stamp}`, role: 'помощник', model: 'mock-model',
  });
  personaId = persona.id;
  const agentChat = await client.post<{ id: string }>(`/api/projects/${projectId}/sessions`, {
    name: `${PREFIX}отправитель-общий-${stamp}`, model: 'mock-model', personaId: persona.id,
  });
  agentChatId = agentChat.id;
});

test.afterAll(async () => {
  try { await setFlag(false); } catch { /* стенд мог лечь */ }
  await seeded?.cleanup();
  await request?.dispose();
});

test('c1 — флаг выключен: прежний путь — очередь и прерывание хода, steered не бывает', async () => {
  await setFlag(false);
  const { projectId: pid, targetChatId } = await makeChats('c1');
  await startBusyTurn(targetChatId, 'C1: ПЕРВЫЙ ХОД');
  expect(await statusOf(pid, targetChatId), 'цель занята').toBe('working');

  const raw = await chatsSendAsAgent(agentChatId, targetChatId, 'C1-ОЧЕРЕДЬ');
  const out = JSON.parse(raw) as { status: string; position?: number };
  expect(out.status, `при выключенном флаге — очередь, а не steered: ${raw}`).toBe('queued');
  expect(out.position ?? 0).toBeGreaterThan(0);

  // Прежнее поведение preempt: реплика НЕ уходит в идущий ход — она стоит в очереди,
  // а идущий ход прерывается (в логе сервера — Interrupt callsite=agent-message).
  const histNow = await historyOf(targetChatId);
  expect(histNow.filter(h => (h.text ?? '') === 'C1-ОЧЕРЕДЬ').length,
    'в идущий ход реплика не попала (прежний путь — очередь)').toBe(0);

  await mockPost('/mock/release', {});
  await new Promise(r => setTimeout(r, 15000));
  const hist = await historyOf(targetChatId);
  const users = hist.filter(h => h.kind === 'user');
  expect(users.length, 'исходный ход и отдельный ход из очереди').toBeGreaterThanOrEqual(2);
  expect(users.some(h => (h.text ?? '') === 'C1-ОЧЕРЕДЬ'), 'реплика доставлена отдельным ходом').toBeTruthy();
  expect(pid).toBeTruthy();
});

test('c2 — флаг включён: steered, реплика в идущем ходе, одна запись и автор-персона', async () => {
  await setFlag(true);
  const { projectId: pid, targetChatId } = await makeChats('c2');
  await startBusyTurn(targetChatId, 'C2: ПЕРВЫЙ ХОД');
  expect(await statusOf(pid, targetChatId), 'цель занята').toBe('working');

  const raw = await chatsSendAsAgent(agentChatId, targetChatId, STEER_TEXT);
  const out = JSON.parse(raw) as { status: string; hint?: string };
  expect(out.status, `при включённом флаге — steered: ${raw}`).toBe('steered');
  expect(out.hint ?? '', 'подсказка без обещания ответа').toContain('отдельного ответа');

  // Реплика не в очереди цели — она в идущем ходе.
  const pending = await client.get<any[]>(`/api/sessions/${targetChatId}/pending`);
  expect(Array.isArray(pending) ? pending.length : 0, 'в очереди цели пусто').toBe(0);

  // Отпускаем ответ мока — ход продолжается, и уточнение уходит в следующий запрос к модели.
  await mockPost('/mock/release', {});
  await new Promise(r => setTimeout(r, 8000));
  const log = await mockLog();
  const withSteer = log.some(r => r.texts.some(t => t.includes('УТОЧНЕНИЕ-АГЕНТА')));
  expect(withSteer, 'уточнение ушло в идущий ход (CLI взял его из stdin)').toBeTruthy();

  // История цели: одна запись реплики, автор — персона, не авто-цикл.
  const hist = await historyOf(targetChatId);
  const records = hist.filter(h => h.kind === 'user' && (h.text ?? '').includes('УТОЧНЕНИЕ-АГЕНТА'));
  expect(records.length, 'в истории одна запись уточнения').toBe(1);
  expect(records[0].senderPersonaId, 'автор — персона, а не владелец').toBe(personaId);
  expect(records[0].auto, 'цикл «до готово» от чужого имени не запускался').not.toBe(true);
  expect(records[0].viaAgent, 'реплика помечена как агентская').toBe(true);
  expect(pid).toBeTruthy();
});

test('c3 — цель в Waiting (карточка разрешения): steer невозможен, очередь, карточка цела', async () => {
  await setFlag(true);
  // Режим чата — «план»: именно в нём CLI приносит ExitPlanMode как control_request,
  // а сервер ставит Waiting и ждёт решения человека (карточка разрешения).
  const { projectId: pid, targetChatId } = await makeChats('c3', 'plan');
  await mockPost('/mock/tool', { name: 'ExitPlanMode' });
  await client.post(`/api/sessions/${targetChatId}/messages`, { text: 'C3: ХОД С КАРТОЧКОЙ' });
  await new Promise(r => setTimeout(r, 10000));
  expect(await statusOf(pid, targetChatId), 'цель ждёт разрешения').toBe('waiting');

  const raw = await chatsSendAsAgent(agentChatId, targetChatId, 'C3-УТОЧНЕНИЕ');
  const out = JSON.parse(raw) as { status: string };
  expect(out.status, `в Waiting steer невозможен — очередь: ${raw}`).toBe('queued');

  await new Promise(r => setTimeout(r, 3000));
  expect(await statusOf(pid, targetChatId), 'ход не прерван, карточка разрешения на месте').toBe('waiting');

  const pending = await client.get<any[]>(`/api/sessions/${targetChatId}/pending`);
  expect(Array.isArray(pending) ? pending.length : 0, 'реплика стоит в очереди').toBeGreaterThan(0);
  const hist = await historyOf(targetChatId);
  expect(hist.filter(h => (h.text ?? '').includes('C3-УТОЧНЕНИЕ')).length,
    'в ленте уточнения нет — оно в очереди').toBe(0);
});

test('UI — в ленте цели одна реплика-уточнение, в композере отправителя её нет', async ({ page, context }) => {
  await setFlag(true);
  const { projectId: pid, agentChatId: agentChat, targetChatId } = await makeChats('ui');
  await startBusyTurn(targetChatId, 'UI: ПЕРВЫЙ ХОД');
  await chatsSendAsAgent(agentChat, targetChatId, STEER_TEXT);

  const errors = collectConsoleErrors(page);
  await context.addInitScript(tk => localStorage.setItem('cc_token', tk as string), token);

  await page.goto(`/#/project/${pid}/chat/${targetChatId}`);
  await page.waitForTimeout(5000);
  await page.screenshot({ path: `${SHOTS}/ui-target-feed.png`, fullPage: false });
  const feed = await page.locator('body').innerText();
  expect(feed, 'уточнение видно в ленте цели').toContain('УТОЧНЕНИЕ-АГЕНТА');
  // Считаем баллоны в ЛЕНТЕ: превью чата в сайдбаре содержит тот же текст и баллоном не является.
  const bubbles = page.locator('[data-feed-index]:has-text("УТОЧНЕНИЕ-АГЕНТА")');
  expect(await bubbles.count(), 'в ленте цели ровно одно уточнение — второго баллона нет').toBe(1);

  // После перезагрузки страницы (F5) запись всё та же одна — дубля нет.
  await page.reload();
  await page.waitForTimeout(4000);
  const bubblesAfter = page.locator('[data-feed-index]:has-text("УТОЧНЕНИЕ-АГЕНТА")');
  expect(await bubblesAfter.count(), 'после F5 запись одна и та же — дубля нет').toBe(1);

  await page.goto(`/#/project/${pid}/chat/${agentChat}`);
  await page.waitForTimeout(5000);
  await page.screenshot({ path: `${SHOTS}/ui-agent-composer.png`, fullPage: false });
  const composerText = await page.locator('[data-composer-input]').first().innerText().catch(() => '');
  expect(composerText, 'в композере отправителя реплики нет').not.toContain('УТОЧНЕНИЕ-АГЕНТА');
  // 404 по ресурсу стенда (favicon/ассет) — не дефект фичи; важны ошибки приложения.
  const appErrors = errors.filter(e => !e.includes('Failed to load resource'));
  expect(appErrors, 'в консоли нет ошибок приложения').toEqual([]);
});
