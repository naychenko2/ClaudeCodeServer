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
const SHOTS = '/home/an/Sources/ClaudeCodeServer-task-executor-auto-steer/.cc-attachments/qa-autosteer/shots';
const FLAG = 'mid-turn-steering';
const PREFIX = 'qa-agentdeliv-';
const STEER_TEXT = 'УТОЧНЕНИЕ-АГЕНТА: считай только чётные числа';
const EXEC_MARKER = 'QA-МАРКЕР-ЗАДАЧИ-R1-5';
const STEER_ON_TEXT = 'УТОЧНЕНИЕ-АГЕНТА-ИСПОЛНИТЕЛЮ: считай только чётные числа';
const STEER_OFF_TEXT = 'УТОЧНЕНИЕ-АГЕНТА-ОФФ: считай только нечётные числа';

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

// Фикстура сценария с исполнителем: проект, персона на mock-model, чат-постановщик
// (через него идут tasks_create/tasks_run_executor) и отдельный чат-наблюдатель
// (из него уходит уточнение). Уборка — в afterAll.
const execCleanup: Array<() => Promise<unknown>> = [];

async function makeExecutorFixture(tag: string) {
  const stamp = Date.now();
  const project = await seeded.project(`${PREFIX}exec-${tag}-${stamp}`, `/tmp/${PREFIX}exec-${tag}-${stamp}`);
  const persona = await client.post<{ id: string }>('/api/personas', {
    name: `${PREFIX}исполнитель-${tag}-${stamp}`, role: 'помощник', model: 'mock-model',
  });
  execCleanup.push(() => client.del(`/api/personas/${persona.id}`));
  const setterChat = await client.post<{ id: string }>(`/api/projects/${project.id}/sessions`, {
    name: `${PREFIX}постановщик-${tag}-${stamp}`, model: 'mock-model', personaId: persona.id,
  });
  const senderChat = await client.post<{ id: string }>(`/api/projects/${project.id}/sessions`, {
    name: `${PREFIX}наблюдатель-${tag}-${stamp}`, model: 'mock-model', personaId: persona.id,
  });
  return {
    projectId: project.id,
    personaId: persona.id,
    setterChatId: setterChat.id,
    senderChatId: senderChat.id,
  };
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
async function chatsSendAsAgent(agentChatId: string, targetChatId: string, text: string,
  deliver?: 'steer' | 'queue' | 'preempt'): Promise<string> {
  const r = await request.post(`/mcp/wsp/${agentChatId}`, {
    headers: {
      Authorization: `Bearer ${token}`,
      'X-Caller-Session-Id': agentChatId,
      'X-Sender-Session-Id': agentChatId,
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
  const rpc = await r.json() as any;
  return rpc.result.content[0].text as string;
}

/** MCP-вызов инструмента: /mcp/{server}/{route}, JSON-RPC tools/call. */
async function mcpTool(server: string, route: string, tool: string, args: unknown,
  callerSessionId: string): Promise<any> {
  const r = await request.post(`/mcp/${server}/${route}`, {
    headers: {
      Authorization: `Bearer ${token}`,
      'X-Caller-Session-Id': callerSessionId,
      'Content-Type': 'application/json',
    },
    data: {
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: tool, arguments: args },
    },
  });
  expect(r.ok(), `mcp ${server}.${tool} → ${r.status()}`).toBeTruthy();
  const rpc = await r.json() as any;
  const text = rpc.result?.content?.[0]?.text ?? '';
  expect(rpc.result?.isError, `mcp ${server}.${tool}: ${text}`).not.toBe(true);
  try { return JSON.parse(text); } catch { return text; }
}

/** Ожидание условия: опрос с шагом, понятный текст при провале. */
async function waitFor(cond: () => Promise<boolean>, timeoutMs: number, what: string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await cond()) return;
    if (Date.now() > deadline) throw new Error(`не дождались: ${what} (${timeoutMs} мс)`);
    await new Promise(r => setTimeout(r, 1000));
  }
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
  for (const undo of execCleanup.splice(0).reverse()) {
    try { await undo(); } catch { /* уборка best-effort */ }
  }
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

// ── R1-5: настоящий tasks_run_executor → steer в auto-ход исполнителя ──────────────────
//
// Сценарий идёт через продуктовый путь целиком: MCP tasks_create → MCP tasks_run_executor
// (настоящий исполнитель, отдельная сессия, настоящий claude CLI) → уточнение из другого
// живого чата через chats_send deliver="steer". Мок движка (:18131) держит ответ на ход
// исполнителя — это окно «идёт ход», в которое уточнение и должно попасть.

/** Создать задачу и запустить настоящего исполнителя; вернуть id задачи и сессии исполнителя. */
async function startExecutor(fx: { projectId: string; personaId: string; setterChatId: string },
  title: string, description: string) {
  const task = await mcpTool('tasks', fx.setterChatId, 'tasks_create', {
    title, description, assignee: 'claude', personaId: fx.personaId,
  }, fx.setterChatId);
  expect(task.id, `задача создана: ${JSON.stringify(task).slice(0, 300)}`).toBeTruthy();

  // Держим ответ движка на ход исполнителя и запоминаем, где кончился журнал.
  await mockPost('/mock/hold', { next: 1 });
  const logBefore = (await mockLog()).length;

  const run = await mcpTool('tasks', fx.setterChatId, 'tasks_run_executor', { taskId: task.id },
    fx.setterChatId);
  const executorSessionId = run.executorSessionId as string;
  expect(executorSessionId, `исполнитель получил свою сессию: ${JSON.stringify(run).slice(0, 300)}`)
    .toBeTruthy();

  await waitFor(async () => (await statusOf(fx.projectId, executorSessionId)) === 'working',
    60_000, 'сессия исполнителя перешла в Working');
  // Ответ движка действительно удержан на ходе исполнителя (иначе окна «идёт ход» нет).
  await waitFor(async () => {
    const fresh = (await mockLog()).slice(logBefore);
    return fresh.some(r => r.held && r.texts.some(t => t.includes(EXEC_MARKER)));
  }, 60_000, 'ответ движка удержан на ходе исполнителя');

  return { taskId: task.id as string, executorSessionId, logBefore };
}

test('c4 — флаг включён: auto-ход исполнителя принимает steer, уточнение уходит в следующий запрос того же хода', async () => {
  await setFlag(true);
  const fx = await makeExecutorFixture('c4');
  const { taskId, executorSessionId, logBefore } = await startExecutor(fx,
    `Задача исполнителя ON ${EXEC_MARKER}`, `Описание задачи ${EXEC_MARKER}`);

  // Уточнение из ДРУГОГО живого чата, явный deliver="steer".
  const raw = await chatsSendAsAgent(fx.senderChatId, executorSessionId, STEER_ON_TEXT, 'steer');
  const out = JSON.parse(raw) as { status: string; hint?: string };
  expect(out.status, `при включённом флаге auto-ход исполнителя принял уточнение: ${raw}`).toBe('steered');
  expect(out.hint ?? '', 'подсказка без обещания ответа').toContain('отдельного ответа');

  const pending = await client.get<any[]>(`/api/sessions/${executorSessionId}/pending`);
  expect(Array.isArray(pending) ? pending.length : 0, 'в очереди сессии исполнителя пусто').toBe(0);
  expect(await statusOf(fx.projectId, executorSessionId),
    'ход исполнителя не прерван (Interrupt=0)').toBe('working');

  // Отпускаем движок: ход исполнителя доходит до конца.
  await mockPost('/mock/release', {});
  await waitFor(async () => (await client.get<any>(`/api/tasks/${taskId}`)).claudeResult === 'success',
    120_000, 'ход исполнителя завершился успехом');

  const fresh = (await mockLog()).slice(logBefore);
  // Журнал движка общий для всех ходов стенда: между запросами одного хода могут вклиниться
  // чужие (фоновые подписи проекта, ход другого сценария). Поэтому «следующий запрос» ищем
  // по СОДЕРЖАНИЮ разговора: первый запрос с маркером задачи — ход исполнителя, следующий
  // запрос с тем же маркером (история разговора) — его продолжение.
  const withMarker = fresh.filter(r => r.texts.some(t => t.includes(EXEC_MARKER)));
  expect(withMarker.length, 'запросы хода исполнителя: первый и его продолжение').toBeGreaterThanOrEqual(2);
  expect(withMarker[1].texts.some(t => t.includes(STEER_ON_TEXT)),
    'уточнение ушло в СЛЕДУЮЩИЙ запрос того же хода').toBe(true);
  expect(fresh.filter(r => r.texts.some(t => t.includes(STEER_ON_TEXT))).length,
    'уточнение доставлено ровно один раз').toBe(1);
  await new Promise(r => setTimeout(r, 3000)); // дать проявиться возможному повтору
  expect((await mockLog()).slice(logBefore).filter(r => r.texts.some(t => t.includes(STEER_ON_TEXT))).length,
    'уточнение доставлено ровно один раз (после ожидания)').toBe(1);

  // Лента сессии исполнителя: одна реплика уточнения с автором-персоной.
  const hist = await historyOf(executorSessionId);
  const recs = hist.filter(h => (h.text ?? '').includes(STEER_ON_TEXT));
  expect(recs.length, 'в истории одна запись уточнения').toBe(1);
  expect(recs[0].senderPersonaId, 'автор — персона отправителя').toBe(fx.personaId);
  expect(recs[0].viaAgent, 'реплика помечена как агентская').toBe(true);
  expect(recs[0].auto, 'реплика не авто-промпт').not.toBe(true);
  expect(hist.filter(h => h.kind === 'result').length, 'один результат хода').toBe(1);
  expect(hist.filter(h => h.kind === 'user' && h.auto === true).length,
    'ровно один auto-промпт — второго хода и ретрая не было').toBe(1);

  // Задача не закрыта сама: итог не записан, статус прежний.
  const t = await client.get<any>(`/api/tasks/${taskId}`);
  expect(t.status, 'задача не закрыта без tasks_complete').toBe('inProgress');
  expect(t.claudeResult, 'исход хода — success').toBe('success');
  expect(t.resultMarkdown ?? null, 'итог не записан — самозакрытия не было').toBeNull();
});

test('c5 — флаг выключен: тот же auto-ход исполнителя — очередь, без Interrupt, доставка ровно один раз', async () => {
  await setFlag(false);
  const fx = await makeExecutorFixture('c5');
  const { taskId, executorSessionId, logBefore } = await startExecutor(fx,
    `Задача исполнителя OFF ${EXEC_MARKER}`, `Описание задачи OFF ${EXEC_MARKER}`);

  const raw = await chatsSendAsAgent(fx.senderChatId, executorSessionId, STEER_OFF_TEXT, 'steer');
  const out = JSON.parse(raw) as { status: string; position?: number };
  expect(out.status, `при выключенном флаге — очередь, а не steered: ${raw}`).toBe('queued');

  const pending = await client.get<any[]>(`/api/sessions/${executorSessionId}/pending`);
  expect(Array.isArray(pending) ? pending.length : 0, 'реплика стоит в очереди сессии').toBeGreaterThan(0);
  expect(await statusOf(fx.projectId, executorSessionId),
    'ход исполнителя не прерван (Interrupt=0)').toBe('working');

  // Освобождаем движок: ход заканчивается, и очередная реплика доезжает после него.
  await mockPost('/mock/release', {});
  // Реплика уходит в модель отдельным запросом ПОСЛЕ конца хода исполнителя: ждём именно
  // запроса (запись в ленте появляется раньше, чем CLI реально позвал движок).
  await waitFor(async () => (await mockLog()).slice(logBefore)
    .some(r => r.texts.some(t => t.includes(STEER_OFF_TEXT))), 60_000, 'реплика из очереди ушла в модель');
  await new Promise(r => setTimeout(r, 3000)); // дать проявиться возможному повтору

  const fresh = (await mockLog()).slice(logBefore);
  expect(fresh.filter(r => r.texts.some(t => t.includes(STEER_OFF_TEXT))).length,
    'в модель реплика ушла ровно один раз').toBe(1);

  const hist = await historyOf(executorSessionId);
  const recs = hist.filter(h => (h.text ?? '').includes(STEER_OFF_TEXT));
  expect(recs.length, 'реплика доставлена ровно один раз').toBe(1);

  const t = await client.get<any>(`/api/tasks/${taskId}`);
  expect(t.status, 'задача не закрыта сама').toBe('inProgress');
});
