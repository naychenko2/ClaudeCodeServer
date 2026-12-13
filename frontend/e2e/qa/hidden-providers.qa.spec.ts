import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import { api, collectConsoleErrors, login, type Api } from './helpers';

// Вера · QA-1 приёмки фичи «Запрещённые провайдеры в локальных проектах» (ветка
// feat/local-hidden-providers, дерево ClaudeCodeServer-local-hidden-providers).
// Живой стенд: юнит ccs-qa-hidden47d5 :5621 из этого дерева, данные — /home/an/qa-hidden-providers-data.
// Конфиг стенда (appsettings.Local.json): LlmProviders:qahid (Enabled, HiddenInLocalProjects=true,
// модель qa-flash) и LlmProviders:aud (Enabled, без флага, модель aud-opus) — контроль.
// Засев: проекты «QA Серверный» (DeviceId=null) и «QA Локальный» (DeviceId=qa-device-1);
// чаты: серверный на qa-flash, локальный на aud-opus, локальный на скрытом qa-flash;
// назначения chat-new/chat-persona → qa-flash (local-actions.json).
// Проверяются сценарии 1 и 2 задания (каталог и пикеры) плюс пути записи B3.

const P_SERVER = '11111111-1111-4111-8111-111111111111';
const P_LOCAL = '22222222-2222-4222-8222-222222222222';
const C_SERVER = '33333333-3333-4333-8333-333333333333';
const C_LOCAL = '44444444-4444-4444-8444-444444444444';
const C_LOCAL_HIDDEN = '55555555-5555-4555-8555-555555555555';
const OUT = 'test-results/qa-hidden-providers';

let request: APIRequestContext;
let token: string;
let client: Api;

test.describe.configure({ mode: 'serial' });

test.beforeAll(async ({ playwright, baseURL }) => {
  request = await playwright.request.newContext({ baseURL });
  token = await login(request);
  client = api(request, token);
});

test.afterAll(async () => {
  await request?.dispose();
});

// Загрузка на стенде изредка теряет чанки (ERR_NETWORK_CHANGED) — повторяем goto,
// как советует памятка qa-stand-err-network-changed. У локального проекта доп. ждём
// ответ проекции GET /api/models?projectId= (пикер до ready пуст — это штатное состояние).
async function openChat(page: Page, projectId: string, chatId: string) {
  const catalog = page.waitForResponse(
    r => r.url().includes(`/api/models?projectId=${projectId}`) && r.status() === 200,
    { timeout: 30000 },
  ).catch(() => null);
  for (let attempt = 1; attempt <= 3; attempt++) {
    await page.goto(`/?qa=${Date.now()}#/project/${projectId}/chat/${chatId}`);
    const ok = await page.locator('[data-testid="chat-panel"]').waitFor({ state: 'visible', timeout: 25000 })
      .then(() => true).catch(() => false);
    if (ok) {
      if (projectId === P_LOCAL) await catalog;
      return;
    }
  }
  throw new Error('панель чата не смонтировалась');
}

// Меню модели: клик по кнопке и ожидание, пока проекция наполнит список (до ready меню пустое)
async function openModelMenu(page: Page, labelPrefix = 'Модель:') {
  const trigger = page.locator(`button[aria-label^="${labelPrefix}"]`).first();
  await expect(trigger, 'кнопка модели в композере').toBeVisible({ timeout: 20000 });
  const wrap = trigger.locator('xpath=..');
  for (let attempt = 1; attempt <= 10; attempt++) {
    if ((await trigger.getAttribute('aria-expanded')) !== 'true') await trigger.click();
    await page.waitForTimeout(700);
    if (await wrap.locator('div button').count() > 2) return { trigger, wrap };
  }
  return { trigger, wrap };
}

async function errorsOf(page: Page): Promise<string[]> {
  const errors = collectConsoleErrors(page);
  await page.waitForTimeout(500);
  return errors.filter(e => !e.includes('ERR_NETWORK_CHANGED'));
}

// ── Сценарий 1 и 2: проектный каталог GET /api/models?projectId= ──────────────────────

test('С1/С2 · каталог: локальный проект скрывает qahid целиком, глобальный — как прежде', async () => {
  const global = await client.get<any>('/api/models');
  expect(Object.keys(global.providers), 'глобально: запрещённый провайдер виден').toContain('qahid');
  expect(global.models.some((m: any) => m.value === 'qa-flash'), 'глобально: модель qa-flash видна').toBeTruthy();
  expect(global.assignments['chat-new'], 'глобально: назначение chat-new — qa-flash').toBe('qa-flash');
  expect(global.assignments['chat-persona'], 'глобально: назначение chat-persona — qa-flash').toBe('qa-flash');

  const local = await client.get<any>(`/api/models?projectId=${P_LOCAL}`);
  expect(Object.keys(local.providers), 'локально: провайдер qahid убран целиком').not.toContain('qahid');
  expect(local.models.some((m: any) => m.value === 'qa-flash'), 'локально: модели qa-flash нет').toBe(false);
  expect(local.assignments['chat-new'], 'локально: запрещённое назначение → null').toBeNull();
  expect(local.assignments['chat-persona'], 'локально: запрещённое назначение chat-persona → null').toBeNull();
  expect(Object.keys(local.providers), 'локально: разрешённый контрольный провайдер на месте').toContain('aud');

  const server = await client.get<any>(`/api/models?projectId=${P_SERVER}`);
  expect(Object.keys(server.providers), 'серверный проект: флаг не действует').toContain('qahid');
  expect(server.models.some((m: any) => m.value === 'qa-flash'), 'серверный проект: модель qa-flash видна').toBeTruthy();
  expect(server.assignments['chat-new'], 'серверный проект: назначение не тронуто').toBe('qa-flash');

  // Несуществующий/чужой projectId — 404, глобальный каталог при отказе не выдаётся
  const r = await request.get(`/api/models?projectId=99999999-9999-4999-8999-999999999999`,
    { headers: { Authorization: `Bearer ${token}` } });
  expect(r.status(), 'неизвестный projectId → 404').toBe(404);
  const body = await r.text();
  expect(body, 'при 404 каталог не отдаётся').not.toContain('"providers"');
});

// ── Пути записи B3: явный выбор запрещённой цели отвергается ──────────────────────────

test('B3 · явный выбор запрещённого провайдера в локальном проекте — 400, в серверном — 200', async () => {
  const headers = { Authorization: `Bearer ${token}` };
  const putLocal = await request.put(`/api/projects/${P_LOCAL}/sessions/${C_LOCAL}`,
    { headers, data: { model: 'qa-flash' } });
  expect(putLocal.status(), 'смена модели на запрещённую в локальном чате → 400').toBe(400);
  expect(await putLocal.text(), 'честный текст отказа').toContain('запрещён в локальных проектах');

  const migrate = await request.post(`/api/chats/${C_LOCAL}/migrate-provider`,
    { headers, data: { model: 'qa-flash' } });
  expect(migrate.status(), 'migrate-provider на запрещённого → 400').toBe(400);
  expect(await migrate.text(), 'тот же честный текст').toContain('запрещён в локальных проектах');

  // После отказов чат остался на разрешённой паре aud-opus/aud
  const still = await client.get<any>(`/api/projects/${P_LOCAL}/sessions`);
  const local = (Array.isArray(still) ? still : still.sessions ?? []).find((s: any) => s.id === C_LOCAL);
  expect(local?.model, 'отказ не тронул модель чата').toBe('aud-opus');
  expect(local?.provider, 'отказ не тронул провайдера чата').toBe('aud');

  const putServer = await request.put(`/api/projects/${P_SERVER}/sessions/${C_SERVER}`,
    { headers, data: { model: 'qa-flash' } });
  expect(putServer.status(), 'в серверном проекте флаг не действует → 200').toBe(200);
});

// ── Сценарий 1: видимость в пикере композера ─────────────────────────────────────────

test('С1а · 1280 серверный проект: в меню модели есть QA Скрытый и QA Flash', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.context().addInitScript(tk => localStorage.setItem('cc_token', tk as string), token);
  await openChat(page, P_SERVER, C_SERVER);

  const { wrap } = await openModelMenu(page);
  await expect(wrap.getByText('QA Скрытый', { exact: true }), 'группа скрытого провайдера видна в серверном проекте')
    .toBeVisible({ timeout: 8000 });
  await expect(wrap.getByText('QA Flash (скрытый)', { exact: true }).first(), 'модель скрытого провайдера видна')
    .toBeVisible();
  await expect(wrap.getByText('Audit Opus', { exact: true }).first(), 'контрольный провайдер виден').toBeVisible();
  await page.screenshot({ path: `${OUT}/1280-server-picker.png` });
  expect(await errorsOf(page), 'ошибок консоли нет').toEqual([]);
});

test('С1б · 1280 локальный проект: в меню модели запрещённого провайдера НЕТ', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.context().addInitScript(tk => localStorage.setItem('cc_token', tk as string), token);
  await openChat(page, P_LOCAL, C_LOCAL);

  const { wrap } = await openModelMenu(page);
  // Заголовки групп в меню рисуются только при двух и более провайдерах (claude на стенде
  // без OAuth недоступен и отфильтрован), поэтому контролем служит сама разрешённая модель.
  await expect(wrap.getByText('Audit Opus', { exact: true }).first(), 'разрешённая модель в меню есть').toBeVisible();
  expect(await wrap.getByText('QA Скрытый', { exact: true }).count(), 'группы запрещённого провайдера нет').toBe(0);
  expect(await wrap.getByText('QA Flash (скрытый)', { exact: true }).count(), 'модели запрещённого провайдера нет').toBe(0);
  await page.screenshot({ path: `${OUT}/1280-local-picker.png` });
  expect(await errorsOf(page), 'ошибок консоли нет').toEqual([]);
});

test('С1в · 1280 локальный чат на скрытом провайдере: плашка «Модель недоступна», списка запрещённой нет', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.context().addInitScript(tk => localStorage.setItem('cc_token', tk as string), token);
  await openChat(page, P_LOCAL, C_LOCAL_HIDDEN);

  const { trigger, wrap } = await openModelMenu(page, 'Модель чата недоступна');
  await expect(trigger, 'плашка называет старый выбор нейтрально и объясняет причину').toBeVisible();
  await expect(trigger).toContainText('Модель');
  await expect(wrap.getByText('Audit Opus', { exact: true }).first(), 'разрешённые модели на месте').toBeVisible();
  expect(await wrap.getByText('QA Скрытый', { exact: true }).count(), 'запрещённой группы нет').toBe(0);
  await page.screenshot({ path: `${OUT}/1280-local-stale-picker.png` });
  expect(await errorsOf(page), 'ошибок консоли нет').toEqual([]);
});

test('С1г · 360 локальный проект: шторка «Чем отвечает» → «Модель» без запрещённого провайдера', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 780 });
  await page.context().addInitScript(tk => localStorage.setItem('cc_token', tk as string), token);
  await openChat(page, P_LOCAL, C_LOCAL);

  const chip = page.locator('[data-chip-answer]').first();
  await expect(chip, 'чип «Чем» в строке контекста').toBeVisible({ timeout: 20000 });
  await chip.click();
  const list = page.locator('[data-model-picker-list]').first();
  await expect(list, 'вкладка «Модель» открылась списком проекции').toBeVisible({ timeout: 15000 });
  await expect(list.getByText('Audit Opus', { exact: true }).first(), 'разрешённая модель в шторке есть').toBeVisible();
  expect(await list.getByText('QA Скрытый', { exact: true }).count(), 'запрещённой группы в шторке нет').toBe(0);
  expect(await list.getByText('QA Flash (скрытый)', { exact: true }).count(), 'запрещённой модели в шторке нет').toBe(0);
  const status = page.locator('[data-model-picker-status]');
  expect(await status.count(), 'проекция готова, служебной строки загрузки/ошибки нет').toBe(0);
  await page.screenshot({ path: `${OUT}/360-local-sheet.png` });
  expect(await errorsOf(page), 'ошибок консоли нет').toEqual([]);
});
