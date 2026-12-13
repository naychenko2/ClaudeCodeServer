import { test, expect, type APIRequestContext, type APIResponse } from '@playwright/test';
import { createHmac } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { api, collectConsoleErrors, login, type Api } from './helpers';

// QA-2 (задача 57d0d126): повторная приёмка доработки M6 на кандидате bd5b1572c.
// Проверяем ровно два дефекта прошлого отчёта (43fa6c1c) плюс сквозной прогон S3→S4:
//   D1 — строка подтверждённого маршрута после агентской смены по мандату обязана говорить
//        «изменил агент» (не «подтверждено человеком»), без бейджа «авто»;
//   D2 — чип выбора этапа в форме «Разрешить агенту…» помечен выбором (aria-pressed + оформление),
//        повторный клик снимает метку;
//   S3→S4 — человеческий путь подписи (заявка → подтверждение → метки → откат) не сломан.
//
// Агентские шаги идут настоящим путём продукта: сервисный JWT владельца (jwt-secret.txt в
// data-каталоге стенда) + POST /mcp/tasks/{sessionId}, tool tasks_change_route.

const PREFIX = 'qa-rcm2-';
const SHOTS = '.cc-attachments/qa-route-mandate-qa2';

test.describe.configure({ mode: 'serial' });

let request: APIRequestContext;
let client: Api;
let token: string;
let svcToken: string;
let projectId: string;
let sessionId: string;
let tplA: string;
const created: string[] = [];

function repoRoot(): string {
  return resolve(process.cwd(), '../../..');
}

function standDataDir(): string {
  const candidates = [
    resolve(repoRoot(), 'backend/ClaudeHomeServer/bin/Debug/net10.0/data'),
    resolve('/home/an/Sources/ClaudeCodeServer-route-mandate', 'backend/ClaudeHomeServer/bin/Debug/net10.0/data'),
  ];
  const found = candidates.find(p => existsSync(resolve(p, 'jwt-secret.txt')));
  return found ?? candidates[0];
}

function base64url(input: string | Buffer): string {
  return Buffer.from(input).toString('base64url');
}

function mintServiceToken(secret: string, userId: string): string {
  const now = Math.floor(Date.now() / 1000);
  const head = base64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const body = base64url(JSON.stringify({
    sub: userId, typ: 'svc', role: 'user', name: 'mcp-tasks',
    iss: 'ClaudeHomeServer', aud: 'ClaudeHomeServer',
    nbf: now - 120, iat: now - 120, exp: now + 3600,
  }));
  const sig = createHmac('sha256', secret).update(`${head}.${body}`).digest('base64url');
  return `${head}.${body}.${sig}`;
}

interface McpAnswer { isError: boolean; text: string; result?: any }

async function mcp(method: string, name: string | null, args: unknown): Promise<McpAnswer> {
  const r = await request.post(`/mcp/tasks/${sessionId}`, {
    headers: { Authorization: `Bearer ${svcToken}`, 'X-Caller-Session-Id': sessionId },
    data: method === 'tools/call'
      ? { jsonrpc: '2.0', id: 1, method, params: { name, arguments: args } }
      : { jsonrpc: '2.0', id: 1, method },
  });
  expect(r.ok(), `POST /mcp/tasks ${method} → ${r.status()} ${await r.text()}`).toBeTruthy();
  const body = await r.json() as { result?: any };
  return {
    isError: !!body.result?.isError,
    text: body.result?.content?.[0]?.text ?? '',
    result: body.result,
  };
}

async function changeRoute(featureId: string, reason: string, skipped?: string[]): Promise<McpAnswer> {
  return mcp('tools/call', 'tasks_change_route', {
    featureId, reason, ...(skipped ? { skipped } : {}),
  });
}

async function issueMandate(featureId: string, body: Record<string, unknown>): Promise<APIResponse> {
  return request.post(`/api/tasks/${featureId}/workflow/mandate`, {
    headers: { Authorization: `Bearer ${token}` }, data: body,
  });
}

async function workflowState(featureId: string): Promise<any> {
  return client.get(`/api/tasks/${featureId}/workflow`);
}

function stage(role: string, presence: 'on' | 'optional', after: string[] = []) {
  return { role, presence, ...(after.length ? { after } : {}) };
}

async function makeFeature(title: string): Promise<string> {
  const epic = await client.post<any>(`/api/projects/${projectId}/tasks`, {
    title, role: 'feature', assignee: 'me', description: 'QA-фича смены маршрута агентом.',
  });
  expect(epic?.id, `эпик «${title}» создан`).toBeTruthy();
  created.push(epic.id);
  return epic.id;
}

async function confirmRoute(epicId: string, templateId: string, skipped: string[] = []) {
  const r = await request.post(`/api/tasks/${epicId}/workflow/confirm`, {
    headers: { Authorization: `Bearer ${token}` },
    data: { templateId, scope: 'global', skipped },
  });
  expect(r.ok(), `confirm ${epicId} → ${r.status()} ${await r.text()}`).toBeTruthy();
}

test.beforeAll(async ({ playwright, baseURL }) => {
  mkdirSync(SHOTS, { recursive: true });
  request = await playwright.request.newContext({ baseURL });
  token = await login(request);
  client = api(request, token);

  const dataDir = standDataDir();
  const secret = readFileSync(resolve(dataDir, 'jwt-secret.txt'), 'utf8').trim();
  const users = JSON.parse(readFileSync(resolve(dataDir, 'users.json'), 'utf8'));
  const admin = (users.users ?? []).find((u: any) => String(u.username ?? u.Username).toLowerCase() === 'admin');
  expect(admin, `admin в ${resolve(dataDir, 'users.json')}`).toBeTruthy();
  svcToken = mintServiceToken(secret, admin.id ?? admin.Id);

  const stamp = Date.now();
  const project = await client.post<any>('/api/projects', {
    name: `${PREFIX}p-${stamp}`, rootPath: `/tmp/${PREFIX}${stamp}`, createDirectory: true,
  });
  projectId = project.id;
  created.push(`PROJECT:${projectId}`);
  const session = await client.post<any>(`/api/projects/${projectId}/sessions`, { name: `${PREFIX}chat-${stamp}` });
  sessionId = session.id;

  const a = await client.post<any>('/api/workflow-templates', {
    name: `${PREFIX}tpl-a-${stamp}`,
    stages: [
      stage('cut', 'on'),
      stage('plan', 'on', ['cut']),
      stage('step', 'on', ['plan']),
      stage('review', 'optional', ['step']),
      stage('qa', 'optional', ['review']),
      stage('final', 'on', ['qa']),
      stage('merge', 'on', ['final']),
    ],
  });
  tplA = a?.id ?? a?.template?.id;
  expect(tplA, 'шаблон A создан').toBeTruthy();
});

test.afterAll(async () => {
  if (tplA) await client.del(`/api/workflow-templates/${tplA}`).catch(() => undefined);
  for (const id of created.filter(x => !x.startsWith('PROJECT:'))) {
    await client.del(`/api/tasks/${id}`).catch(() => undefined);
  }
  for (const id of created.filter(x => x.startsWith('PROJECT:'))) {
    await client.del(`/api/projects/${id.slice('PROJECT:'.length)}`).catch(() => undefined);
  }
  await request?.dispose();
});

// ─── D1: строка подтверждённого маршрута после агентской смены ──────────────────

test('D1: агентская смена по мандату — строка говорит «изменил агент», без бейджа «авто»', async ({ browser }) => {
  test.setTimeout(180_000);
  const epic = await makeFeature(`${PREFIX}d1-agent`);
  await confirmRoute(epic, tplA);
  const issued = await issueMandate(epic, { templateId: null, skipped: ['qa'], expiresInHours: 24 });
  expect(issued.ok(), `мандат выдан: ${await issued.text()}`).toBeTruthy();

  const answer = await changeRoute(epic, 'QA: агент снимает проверку qa по разрешению', ['qa']);
  expect(answer.isError, `применено: ${answer.text}`).toBe(false);
  expect(answer.text).toContain('applied');
  const applied = await workflowState(epic);
  expect(applied.confirmed.skipped).toEqual(['qa']);
  expect(applied.history?.[0]?.source, 'запись — агент').toBe('agent');
  expect(applied.mandate?.state, 'мандат израсходован').toBe('used');

  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  const errs = collectConsoleErrors(page);
  await ctx.addInitScript((tk: string) => {
    localStorage.setItem('cc_token', tk); localStorage.setItem('theme-mode', 'light');
  }, token);
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`/#/project/${projectId}/feature/${epic}`, { waitUntil: 'domcontentloaded' });
  const row = page.locator('[data-testid="feature-route-row"]');
  await row.waitFor({ timeout: 30_000 });
  await expect(row, 'шапка «Маршрут» — метка «изменил агент»').toContainText('изменил агент');
  await row.click();

  // Строка подтверждённого маршрута в раскрытом блоке.
  const confirmedRow = page.locator('[data-testid="feature-workflow-confirm-confirmed"]');
  await expect(confirmedRow).toBeVisible();
  const text = (await confirmedRow.innerText()).replace(/\s+/g, ' ').trim();
  console.log('D1 строка подтверждённого:', JSON.stringify(text));
  expect(text, 'D1: строка называет агента, а не человека').toContain('изменил агент');
  expect(text, 'D1: «подтверждено человеком» не показывается').not.toContain('подтверждено человеком');
  await expect(confirmedRow.getByText('авто', { exact: true })).toHaveCount(0);
  await expect(page.locator('[data-testid="feature-workflow-confirm-line"]')).not.toContainText('выбрано моделью');

  // Шапка и журнал — как в прошлом отчёте, не меняются.
  const entries = page.locator('[data-testid="feature-route-agent-history-entry"]');
  await expect(entries).toHaveCount(1);
  await expect(entries.first()).toContainText('Агент');
  await expect(entries.first()).toContainText('по разовому разрешению');
  await page.screenshot({ path: `${SHOTS}/d1-agent-confirmed-1280-light.png`, fullPage: true });
  expect(errs, 'консоль без ошибок').toEqual([]);
  await page.close(); await ctx.close();
});

// ─── D2: чип выбора этапа в форме «Разрешить агенту…» ──────────────────────────

test('D2: выбранный чип этапа помечен (aria-pressed + оформление), повторный клик снимает метку', async ({ browser }) => {
  test.setTimeout(180_000);
  const epic = await makeFeature(`${PREFIX}d2-chip`);
  await confirmRoute(epic, tplA);

  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  const errs = collectConsoleErrors(page);
  await ctx.addInitScript((tk: string) => {
    localStorage.setItem('cc_token', tk); localStorage.setItem('theme-mode', 'light');
  }, token);
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`/#/project/${projectId}/feature/${epic}`, { waitUntil: 'domcontentloaded' });
  await page.locator('[data-testid="feature-route-row"]').waitFor({ timeout: 30_000 });
  await page.locator('[data-testid="feature-route-row"]').click();
  await page.locator('[data-testid="feature-route-agent-issue-open"]').click();

  const chip = page.locator('[data-testid="feature-route-agent-skip-qa"] button');
  await expect(chip).toBeVisible();
  const style = async () => chip.evaluate((el: Element) => ({
    pressed: el.getAttribute('aria-pressed'),
    border: getComputedStyle(el).borderTopColor,
    bg: getComputedStyle(el).backgroundColor,
  }));

  // Замер без hover-подсветки: курсор уводим в сторону перед каждым замером.
  await page.mouse.move(5, 5);
  await page.waitForTimeout(300); // transition 0.12s: замер после кадра, а не посередине
  const before = await style();
  expect(before.pressed, 'до клика чип не выбран').not.toBe('true');

  await page.locator('[data-testid="feature-route-agent-skip-qa"]').click();
  await page.mouse.move(5, 5);
  await page.waitForTimeout(300);
  const after = await style();
  console.log('D2 чип до:', JSON.stringify(before), 'после:', JSON.stringify(after));
  expect(after.pressed, 'D2: выбранный чип помечен aria-pressed=true').toBe('true');
  expect(
    after.border !== before.border || after.bg !== before.bg,
    `D2: выбранный чип отличается оформлением (рамка ${after.border} / фон ${after.bg})`,
  ).toBe(true);
  await page.screenshot({ path: `${SHOTS}/d2-chip-selected-1280-light.png`, fullPage: true });

  // Повторный клик снимает метку.
  await page.locator('[data-testid="feature-route-agent-skip-qa"]').click();
  await page.mouse.move(5, 5);
  await page.waitForTimeout(300);
  const off = await style();
  console.log('D2 чип после повторного клика:', JSON.stringify(off));
  expect(off.pressed, 'D2: повторный клик снимает aria-pressed').not.toBe('true');
  expect(
    off.border === before.border && off.bg === before.bg,
    'D2: оформление вернулось к исходному',
  ).toBe(true);

  expect(errs, 'консоль без ошибок').toEqual([]);
  await page.close(); await ctx.close();
});

// ─── S3→S4 сквозной: человеческий путь подписи не сломан ──────────────────────

test('S3→S4: заявка → подтверждение → метки → откат (человеческий путь)', async ({ browser }) => {
  test.setTimeout(180_000);
  const epic = await makeFeature(`${PREFIX}s3-s4`);
  await confirmRoute(epic, tplA);

  // Заявка агента без мандата.
  const reason = 'QA: **снять** проверку qa [ссылка](https://example.com)';
  const submitted = await changeRoute(epic, reason, ['qa']);
  expect(submitted.text, 'заявка подана').toContain('requested');

  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  const errs = collectConsoleErrors(page);
  await ctx.addInitScript((tk: string) => {
    localStorage.setItem('cc_token', tk); localStorage.setItem('theme-mode', 'light');
  }, token);
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`/#/project/${projectId}/feature/${epic}`, { waitUntil: 'domcontentloaded' });
  const row = page.locator('[data-testid="feature-route-row"]');
  await row.waitFor({ timeout: 30_000 });
  await expect(row, 'строка несёт метку заявки').toContainText('заявка агента');
  await row.click();

  const card = page.locator('[data-testid="feature-route-agent-request"]');
  await expect(card).toBeVisible();
  await expect(card).toContainText('Заявка агента');
  const diff = card.locator('[data-testid="feature-route-agent-diff"]');
  await expect(diff).toContainText('Было');
  await expect(diff).toContainText('Стало');
  const quote = card.locator('[data-testid="feature-route-agent-request-reason"]');
  await expect(quote).toContainText('снять проверку qa');
  expect(await quote.innerText()).not.toContain('**');
  expect(await quote.locator('a').count(), 'ссылок в цитате агента нет').toBe(0);

  // До решения строка подтверждённого маршрута — человек (подтверждение ручное).
  const confirmedRow = page.locator('[data-testid="feature-workflow-confirm-confirmed"]');
  await expect(confirmedRow).toContainText('подтверждено человеком');
  await expect(confirmedRow.getByText('авто', { exact: true })).toHaveCount(0);
  await page.screenshot({ path: `${SHOTS}/s3-request-pending-1280-light.png`, fullPage: true });

  // Подтверждение человеком.
  await page.locator('[data-testid="feature-route-agent-approve"]').click();
  await expect(page.locator('[data-testid="feature-route-agent-message"]')).toContainText('Заявка применена');
  await expect(card).toHaveCount(0);
  await expect(row, 'метка заявки ушла').not.toContainText('заявка агента');
  await expect(row, 'метка «изменил агент» не появилась').not.toContainText('изменил агент');

  const state = await workflowState(epic);
  expect(state.confirmed.skipped, 'маршрут применён').toEqual(['qa']);
  expect(state.pendingRequest, 'заявка закрыта').toBeNull();
  expect(state.history?.[0]?.source, 'запись журнала — человек').toBe('human');
  expect(state.history?.[0]?.requestId, 'в записи есть id заявки').toBeTruthy();

  // После подтверждения человеком строка подтверждённого маршрута — «подтверждено человеком».
  const afterHuman = page.locator('[data-testid="feature-workflow-confirm-confirmed"]');
  await expect(afterHuman).toContainText('подтверждено человеком');
  await expect(afterHuman).not.toContainText('изменил агент');

  // Откат: «Вернуть» у последней записи возвращает прежний маршрут.
  const entries = page.locator('[data-testid="feature-route-agent-history-entry"]');
  await expect(entries).toHaveCount(1);
  await page.locator('[data-testid="feature-route-agent-rollback"]').click();
  await expect(page.locator('[data-testid="feature-route-agent-message"]')).toContainText('Прежний маршрут восстановлен');
  const rolled = await workflowState(epic);
  expect(rolled.confirmed.skipped, 'прежний маршрут вернулся').toEqual([]);
  expect(rolled.history?.length, 'в журнале две записи').toBe(2);
  expect(rolled.history?.[0]?.kind, 'новая запись — откат').toBe('rollback');
  await expect(entries).toHaveCount(2);
  await expect(entries.nth(0).locator('[data-testid="feature-route-agent-rollback"]')).toHaveCount(1);
  await expect(entries.nth(1).locator('[data-testid="feature-route-agent-rollback"]')).toHaveCount(0);

  await page.screenshot({ path: `${SHOTS}/s4-rollback-1280-light.png`, fullPage: true });
  expect(errs, 'консоль без ошибок').toEqual([]);
  await page.close(); await ctx.close();
});
