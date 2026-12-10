import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import { mkdirSync, readFileSync } from 'node:fs';
import { api, collectConsoleErrors, seed, type Api } from './helpers';

// QA-приёмка волны «ключи медиа / история / шлюз / область локальной модели» на стенде
// Russia Running (build 2026-12-10, sha 7981ad3e2, https://87.228.24.16.sslip.io).
//
// Факты, которые проверяем на живом стенде:
//  1. Панель «Ферма» и её вкладка «Доступ» на стенде: /api/local-model/stats → configured:false,
//     значит блок «Ключи медиа» из Д3 не открыть. Фиксируем это скриншотом, а не «на глаз».
//  2. Выпуск/лимиты/секрет/отзыв — через доступный вход «Модели и расход → Применение → Шлюз медиа»
//     (тот же API api/admin/media-gateway/*, рубильник на стенде включён: installations → 200).
//  3. История медиа: записей source=media-gateway на площадке нет по построению (она клиент шлюза),
//     на стенде только image-editor/local-media; UI истории живёт в скрытой «Ферме».
//  4. Проверка связи шлюза и пресеты специальностей (dev-local → qwen3.8-flash-500k) — по экрану.
//
// Пароль админа — из файла 600, не из env и не в лог. Скриншоты — .cc-attachments/qa-keys.

const SHOTS = '/home/an/Sources/ClaudeCodeServer/.cc-attachments/qa-keys';
const PASS_FILE = '/home/an/Sources/ClaudeCodeServer/.cc-attachments/qa-keys/admin.pass';
const PANEL = '[role="complementary"][aria-label="Ферма"]';
const PREFIX = 'qa-keys-';
// Стенд Russia Running удалённый: run_tests пускает в PLAYWRIGHT_BASE_URL только loopback,
// поэтому адрес задаётся здесь (отдельный стенд, не локальная сборка).
const STAND = process.env.PLAYWRIGHT_BASE_URL || 'https://87.228.24.16.sslip.io';
test.use({ baseURL: STAND });

let request: APIRequestContext;
let token: string;
let client: Api;
let seeded: ReturnType<typeof seed>;
let projectId: string;
let stamp: number;

test.describe.configure({ mode: 'serial' });

// Логин админом стенда паролем из файла: секрет не попадает ни в env, ни в вывод.
async function adminLogin(r: APIRequestContext): Promise<string> {
  const password = readFileSync(PASS_FILE, 'utf8').trim();
  const res = await r.post('/api/auth/login', { data: { username: 'admin', password } });
  expect(res.ok(), `вход admin на стенде (${res.status()})`).toBeTruthy();
  return (await res.json()).token as string;
}

// Ключи localStorage до загрузки модулей: токен, роль, вкладка «Доступ» и зоны рельса
// с панелью «Ферма» справа (приём — как в external-llm-accept.qa.spec.ts).
async function presets(page: Page, tk: string) {
  await page.addInitScript((t: string) => {
    localStorage.setItem('cc_token', t);
    localStorage.setItem('cc_role', 'admin');
    localStorage.setItem('cc_username', 'admin');
    localStorage.setItem('cc_local_model_tab', 'external');
    localStorage.setItem('cc_ws_zones', JSON.stringify({
      left: { layout: [['chats']], stash: [] },
      right: { layout: [['localModel']], stash: [] },
    }));
  }, tk);
}

// Внешние домены блокируем (шрифты и прочее), свой стенд оставляем.
async function blockExternal(page: Page) {
  await page.route(/^https?:\/\/(?!87\.228\.24\.16|127\.0\.0\.1|localhost)/, r => r.abort());
}

// Удалённый стенд через локальный прокси иногда отдаёт документ медленно: три попытки
// по 30 с, каждая — новая навигация (reload прерывал динамические импорты и давал pageerror).
async function gotoApp(page: Page, path: string) {
  for (let attempt = 1; attempt <= 3; attempt++) {
    try { await page.goto(path, { waitUntil: 'domcontentloaded' }); } catch { /* повторим */ }
    try {
      await page.waitForFunction(() => (document.getElementById('root')?.childElementCount ?? 0) > 0, null, { timeout: 30000 });
      return;
    } catch { /* ещё попытка */ }
  }
  throw new Error(`приложение не отрисовалось за три попытки: ${path}`);
}

// «Модели и расход» → вкладка «Применение»: дожидаемся секций шлюза и поставщика картинок.
async function openApplyTab(page: Page) {
  await gotoApp(page, '/#/models');
  await expect(page.getByText('Модели и расход', { exact: true }).first()).toBeVisible({ timeout: 30000 });
  await page.getByRole('button', { name: 'Применение', exact: true }).first().click();
  // Заголовок «Шлюз медиа» в DOM не уникален (одноимённый <option> в селекте режима),
  // поэтому секцию опознаём по её тестовому id, а поставщика — по кнопке проверки связи.
  await expect(page.locator('[data-testid="mg-issue"]')).toBeVisible({ timeout: 20000 });
  await expect(page.getByRole('button', { name: 'Проверить связь', exact: true }).first()).toBeVisible({ timeout: 20000 });
}

test.beforeAll(async ({ playwright, baseURL }) => {
  request = await playwright.request.newContext({ baseURL });
  token = await adminLogin(request);
  client = api(request, token);
  seeded = seed(client);
  mkdirSync(SHOTS, { recursive: true });

  stamp = Date.now();
  const project = await seeded.project(`${PREFIX}p-${stamp}`, `/tmp/${PREFIX}${stamp}`);
  projectId = project.id;
});

test.afterAll(async () => {
  // Ключи шлюза: мягкий отзыв (жёсткого удаления у фичи нет) — все свои по префиксу.
  try {
    const items = await client.get<Array<{ id: string; name: string }>>('/api/admin/media-gateway/installations');
    for (const it of items) {
      if (!it.name.startsWith(PREFIX)) continue;
      await client.post(`/api/admin/media-gateway/installations/${it.id}/revoke`);
    }
  } catch { /* уборка best-effort */ }
  await seeded?.cleanup();
  await request?.dispose();
});

test('блок «Ключи медиа» в «Доступе»: на стенде панель «Ферма» скрыта (configured=false)', async ({ page }) => {
  const errors = collectConsoleErrors(page, { withUrls: true });
  await presets(page, token);
  await blockExternal(page);
  await page.setViewportSize({ width: 1280, height: 900 });
  await gotoApp(page, `/#/project/${projectId}`);
  // Лёгкий опрос configured (15 с) успевает ответить: даём странице устояться.
  await page.waitForTimeout(4000);

  const stats = await client.get<{ configured: boolean }>('/api/local-model/stats');
  const installs = await client.get<Array<{ id: string }>>('/api/admin/media-gateway/installations');
  expect(stats.configured, 'на стенде локальная модель не настроена').toBe(false);
  expect(Array.isArray(installs), 'ручки шлюза на стенде доступны (рубильник включён)').toBe(true);

  // Значка панели нет, вкладки «Доступ» нет, литерала «Ключи площадок»/«Ключи медиа» нет.
  expect(await page.locator('button[aria-label^="Ферма"], button[title^="Ферма"]').count(), 'значка «Ферма» нет').toBe(0);
  expect(await page.locator(PANEL).count(), 'панели «Ферма» нет').toBe(0);
  expect(await page.locator('button[aria-label="Внешний доступ"]').count(), 'вкладки «Доступ» нет').toBe(0);
  const body = await page.locator('body').innerText();
  expect(body.includes('Ключи площадок'), 'блока ключей площадок нет').toBe(false);
  expect(body.includes('Ключи медиа'), 'блока «Ключи медиа» нет').toBe(false);
  await page.screenshot({ path: `${SHOTS}/farm-hidden-1280.png`, fullPage: false });

  // Шум стенда: выключенная подсистема Yandex отдаёт 503 на опрос баланса — к волне не относится.
  const real = errors.filter(e => !/net::ERR_(NETWORK_CHANGED|ABORTED|FAILED)/.test(e) && !/\/api\/yandex\/account/.test(e));
  expect(real, 'ошибок консоли нет').toEqual([]);
});

test('360: «Фермы» нет и в меню «Ещё», горизонтального переполнения нет', async ({ browser }) => {
  const ctx = await browser.newContext({ viewport: { width: 360, height: 800 } });
  const page = await ctx.newPage();
  const errors = collectConsoleErrors(page, { withUrls: true });
  await presets(page, token);
  await blockExternal(page);
  await gotoApp(page, `/#/project/${projectId}`);
  await page.waitForTimeout(3500);

  const more = page.locator('button[aria-label^="Ещё"], button[title^="Ещё"]').first();
  if (await more.count()) {
    await more.evaluate((el: HTMLElement) => el.click());
    await page.waitForTimeout(800);
  }
  expect(await page.getByText('Ферма', { exact: true }).count(), 'пункта «Ферма» в меню нет').toBe(0);

  const m = await page.evaluate(() => {
    const measure = (el: HTMLElement | null) => el
      ? { cw: el.clientWidth, sw: el.scrollWidth, overflow: el.scrollWidth > el.clientWidth + 1 } : null;
    return { doc: measure(document.documentElement), body: measure(document.body) };
  });
  expect(m.doc!.overflow, 'документ без горизонтального переполнения').toBe(false);
  expect(m.body!.overflow, 'body без горизонтального переполнения').toBe(false);
  await page.screenshot({ path: `${SHOTS}/farm-hidden-360.png` });

  // Шум стенда: выключенная подсистема Yandex отдаёт 503 на опрос баланса — к волне не относится.
  const real = errors.filter(e => !/net::ERR_(NETWORK_CHANGED|ABORTED|FAILED)/.test(e) && !/\/api\/yandex\/account/.test(e));
  expect(real, 'ошибок консоли на 360 нет').toEqual([]);
  await ctx.close();
});

test('шлюз медиа: выпуск, лимиты 300/2, секрет один раз, перезагрузка, отзыв', async ({ page }) => {
  const errors = collectConsoleErrors(page, { withUrls: true });
  await presets(page, token);
  await blockExternal(page);
  await page.setViewportSize({ width: 1280, height: 900 });
  await openApplyTab(page);
  await page.screenshot({ path: `${SHOTS}/apply-tab-1280.png` });

  const name = `${PREFIX}gw-${stamp}`;

  // Выпуск: имя без лимита (в этой секции лимит задаётся после) → секрет один раз.
  await page.locator('[data-testid="mg-issue"]').click();
  await expect(page.getByLabel('Название инсталляции')).toBeVisible({ timeout: 15000 });
  await page.getByLabel('Название инсталляции').fill(name);
  await page.getByRole('button', { name: 'Выпустить', exact: true }).click();

  const secretBox = page.locator('[data-testid="mg-key"]');
  await expect(secretBox).toBeVisible({ timeout: 20000 });
  const secret = (await secretBox.innerText()).trim();
  expect(secret, 'секрет — полный ключ mgw_<id8>_<хвост>').toMatch(/^mgw_[0-9a-f]{8}_[A-Za-z0-9_-]{20,}$/);
  await page.screenshot({ path: `${SHOTS}/gateway-secret-once.png` });
  await page.locator('[data-testid="mg-done"]').click();

  // Строка появилась; лимиты 300/мин и 2 одновременно.
  const row = page.getByText(name, { exact: true }).first().locator('xpath=ancestor::div[contains(., "запросов/мин")][1]');
  await expect(row).toBeVisible({ timeout: 20000 });
  await row.locator('[data-testid^="mg-limits-"]').click();
  await expect(page.getByText(`Лимиты — ${name}`, { exact: true })).toBeVisible();
  await page.getByLabel('Запросов в минуту').fill('300');
  await page.getByLabel('Одновременных запросов').fill('2');
  // На вкладке три кнопки «Сохранить» (поставщик, ночные исполнители, модалка лимитов) — идём от заголовка.
  await page.locator(`xpath=//*[normalize-space()="Лимиты — ${name}"]/ancestor::div[.//button[normalize-space()="Сохранить"]][1]//button[normalize-space()="Сохранить"]`).click();
  await expect(page.getByText(`Лимиты — ${name}`, { exact: true })).toBeHidden({ timeout: 15000 });
  await expect(row).toContainText('300 запросов/мин');
  await expect(row).toContainText('2 одновременно');
  await page.screenshot({ path: `${SHOTS}/gateway-limits-300-2.png` });

  // Перезагрузка: лимиты на месте, секрета в DOM нет.
  await page.reload();
  await page.waitForFunction(() => (document.getElementById('root')?.childElementCount ?? 0) > 0, null, { timeout: 15000 });
  // Модалка открывалась кликом (не диплинком) и после reload не восстанавливается — открываем заново.
  await openApplyTab(page);
  const row2 = page.getByText(name, { exact: true }).first().locator('xpath=ancestor::div[contains(., "запросов/мин")][1]');
  await expect(row2).toContainText('300 запросов/мин');
  await expect(row2).toContainText('2 одновременно');
  const html = await page.content();
  expect(html.includes(secret), 'полного секрета после перезагрузки нет').toBe(false);
  await page.screenshot({ path: `${SHOTS}/gateway-after-reload.png` });

  // Отзыв с подтверждением: строка гаснет, повтора нет.
  await row2.locator('[data-testid^="mg-revoke-"]').click();
  await expect(page.getByText(`Отозвать ключ «${name}»?`, { exact: true })).toBeVisible();
  // Подтверждение — кнопка в модалке; в строке тоже есть «Отозвать», поэтому идём от заголовка.
  await page.locator(`xpath=//*[normalize-space()="Отозвать ключ «${name}»?"]/ancestor::div[.//button[normalize-space()="Отозвать"]][1]//button[normalize-space()="Отозвать"]`).click();
  await expect(page.getByText(name, { exact: true }).first().locator('xpath=ancestor::div[contains(., "запросов/мин")][1]'))
    .toContainText('Отозвана', { timeout: 15000 });
  await page.screenshot({ path: `${SHOTS}/gateway-revoked.png` });

  // Сервер подтверждает лимиты и отзыв.
  const after = await client.get<Array<{ name: string; revoked: boolean; limits: { maxRequestsPerMinute: number; maxConcurrentRequests: number } }>>(
    '/api/admin/media-gateway/installations');
  const mine = after.find(i => i.name === name);
  expect(mine, 'ключ на сервере').toBeTruthy();
  expect(mine!.limits.maxRequestsPerMinute).toBe(300);
  expect(mine!.limits.maxConcurrentRequests).toBe(2);
  expect(mine!.revoked, 'ключ отозван').toBe(true);

  // Шум стенда: выключенная подсистема Yandex отдаёт 503 на опрос баланса — к волне не относится.
  const real = errors.filter(e => !/net::ERR_(NETWORK_CHANGED|ABORTED|FAILED)/.test(e) && !/\/api\/yandex\/account/.test(e));
  expect(real, 'ошибок консоли нет').toEqual([]);
});

test('проверка связи шлюза: успех с протоколом, моделями и операциями', async ({ page }) => {
  const errors = collectConsoleErrors(page, { withUrls: true });
  await presets(page, token);
  await blockExternal(page);
  await page.setViewportSize({ width: 1280, height: 900 });
  await openApplyTab(page);

  await page.getByRole('button', { name: 'Проверить связь', exact: true }).first().click();
  const result = page.getByText(/Связь есть/).first();
  await expect(result).toBeVisible({ timeout: 30000 });
  const text = await result.innerText();
  expect(text, 'протокол назван').toMatch(/протокол \d+/);
  expect(text, 'число моделей и операций названо').toMatch(/Моделей: \d+.*операций: \d+/);
  await page.screenshot({ path: `${SHOTS}/gateway-check-link.png` });

  // Шум стенда: выключенная подсистема Yandex отдаёт 503 на опрос баланса — к волне не относится.
  const real = errors.filter(e => !/net::ERR_(NETWORK_CHANGED|ABORTED|FAILED)/.test(e) && !/\/api\/yandex\/account/.test(e));
  expect(real, 'ошибок консоли нет').toEqual([]);
});

test('история медиа: записей шлюза на площадке нет, есть только локальные', async ({ page }) => {
  // API-факт: на площадке source=media-gateway не бывает (она клиент шлюза), UI истории — в скрытой «Ферме».
  const hist = await client.get<{ records: Array<{ source?: string }> }>('/api/local-model/history');
  const sources = new Set(hist.records.map(r => r.source));
  expect(sources.has('media-gateway'), 'записей source=media-gateway на площадке нет').toBe(false);
  expect(hist.records.length, 'локальные записи в истории есть').toBeGreaterThan(0);

  const errors = collectConsoleErrors(page, { withUrls: true });
  await presets(page, token);
  await blockExternal(page);
  await page.setViewportSize({ width: 1280, height: 900 });
  await gotoApp(page, `/#/project/${projectId}`);
  await page.waitForTimeout(3500);
  // Вкладка «Медиа» живёт внутри панели «Ферма», а её на стенде нет.
  expect(await page.locator(PANEL).count(), 'UI истории медиа недоступен без «Фермы»').toBe(0);
  // Шум стенда: выключенная подсистема Yandex отдаёт 503 на опрос баланса — к волне не относится.
  const real = errors.filter(e => !/net::ERR_(NETWORK_CHANGED|ABORTED|FAILED)/.test(e) && !/\/api\/yandex\/account/.test(e));
  expect(real, 'ошибок консоли нет').toEqual([]);
});

test('специальности: у разработчика первая — локальная 500K, у координатора — облачная', async ({ page }) => {
  const errors = collectConsoleErrors(page, { withUrls: true });
  await presets(page, token);
  await blockExternal(page);
  await page.setViewportSize({ width: 1280, height: 900 });

  // Экран разработчика: пресет с локальной 500K.
  await gotoApp(page, '/#/specialties/backendExecutor');
  await expect(page.getByText(/Разработчик · локальная 500K/).first()).toBeVisible({ timeout: 30000 });
  await page.screenshot({ path: `${SHOTS}/specialty-backend-executor.png` });

  // Экран координатора: облачный пресет «Универсальная».
  await gotoApp(page, '/#/specialties/coordinator');
  await expect(page.getByText(/Пресет «Универсальная»/).first()).toBeVisible({ timeout: 30000 });
  const body = await page.locator('body').innerText();
  expect(body.includes('локальная 500K'), 'у координатора локальной 500K нет').toBe(false);
  await page.screenshot({ path: `${SHOTS}/specialty-coordinator.png` });

  // Шум стенда: выключенная подсистема Yandex отдаёт 503 на опрос баланса — к волне не относится.
  const real = errors.filter(e => !/net::ERR_(NETWORK_CHANGED|ABORTED|FAILED)/.test(e) && !/\/api\/yandex\/account/.test(e));
  expect(real, 'ошибок консоли нет').toEqual([]);
});

test('360: «Применение» и «Шлюз медиа» без горизонтального переполнения', async ({ browser }) => {
  const ctx = await browser.newContext({ viewport: { width: 360, height: 800 } });
  const page = await ctx.newPage();
  const errors = collectConsoleErrors(page, { withUrls: true });
  await presets(page, token);
  await blockExternal(page);
  await gotoApp(page, '/#/models');
  await page.getByRole('button', { name: 'Применение', exact: true }).first().click().catch(() => {});
  await expect(page.locator('[data-testid="mg-issue"]')).toBeVisible({ timeout: 30000 });

  const m = await page.evaluate(() => {
    const measure = (el: HTMLElement | null) => el
      ? { cw: el.clientWidth, sw: el.scrollWidth, overflow: el.scrollWidth > el.clientWidth + 1 } : null;
    const dialog = document.querySelector('[role="dialog"]') as HTMLElement | null;
    const title = [...document.querySelectorAll('div')].find(el => el.textContent?.trim() === 'Шлюз медиа') as HTMLElement | undefined;
    const card = title?.nextElementSibling as HTMLElement | null;
    return { doc: measure(document.documentElement), body: measure(document.body), dialog: measure(dialog), card: measure(card) };
  });
  expect(m.doc!.overflow, 'документ без горизонтального переполнения').toBe(false);
  expect(m.body!.overflow, 'body без горизонтального переполнения').toBe(false);
  if (m.dialog) expect(m.dialog.overflow, 'модалка без переполнения').toBe(false);
  if (m.card) expect(m.card.overflow, 'карточка «Шлюз медиа» без переполнения').toBe(false);
  await page.screenshot({ path: `${SHOTS}/gateway-360.png` });

  // Шум стенда: выключенная подсистема Yandex отдаёт 503 на опрос баланса — к волне не относится.
  const real = errors.filter(e => !/net::ERR_(NETWORK_CHANGED|ABORTED|FAILED)/.test(e) && !/\/api\/yandex\/account/.test(e));
  expect(real, 'ошибок консоли на 360 нет').toEqual([]);
  await ctx.close();
});
