import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { api, collectConsoleErrors, login, seed, type Api } from './helpers';

// M4-QA: живая проверка фронта М2ф на общей сборке master (форма ответа бэка
// { installations, stand } вместо массива). Проверяем два места:
//  1. «Ключи медиа» во вкладке «Доступ» панели «Ферма» — список открывается, над ним
//     блок «Нагрузка стенда», а p95 = null показан как «нет данных», а не ноль.
//  2. «Шлюз медиа» в «Модели и расход → Применение» — список открывается и обновляется
//     после действия с ключом (выпуск тестового ключа).
// Плюс: перезагрузка страницы перечитывает список, ответ installations — объект,
// ошибок рендера в консоли нет.
//
// Стенд: master 8aa6c9495, админ admin/12345 (Development, DevPassword).

const SHOTS = '/home/an/Sources/ClaudeCodeServer/.cc-attachments/qa-m4-keys';
const PREFIX = 'qa-m4-';
const PANEL = '[role="complementary"][aria-label="Ферма"]';
const INSTALLATIONS_URL = '/api/admin/media-gateway/installations';

let request: APIRequestContext;
let token: string;
let client: Api;
let seeded: ReturnType<typeof seed>;
let projectId: string;
let stamp: number;

test.describe.configure({ mode: 'serial' });

// Логин админом стенда: учётка дефолтная (Development, DevPassword).
async function adminLogin(r: APIRequestContext): Promise<string> {
  const res = await r.post('/api/auth/login', { data: { username: 'admin', password: '12345' } });
  expect(res.ok(), `вход admin на стенде (${res.status()})`).toBeTruthy();
  return (await res.json()).token as string;
}

// Токен, роль и раскладка зон: панель «Ферма» справа, вкладка «Доступ» (cc_local_model_tab).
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

// Ответ installations должен быть ОБЪЕКТОМ { installations, stand } — на старой форме
// (массив) фронт падал с «x.map is not a function».
async function watchInstallations(page: Page) {
  const seen: Array<{ status: number; isObject: boolean; hasInstallations: boolean; hasStand: boolean }> = [];
  page.on('response', async resp => {
    if (!resp.url().includes(INSTALLATIONS_URL)) return;
    // Только чтение списка: POST выпуска отвечает другой формой ({ installation, key }).
    if (resp.request().method() !== 'GET') return;
    let isObject = false, hasInstallations = false, hasStand = false;
    try {
      const j = await resp.json();
      isObject = typeof j === 'object' && j !== null && !Array.isArray(j);
      hasInstallations = isObject && Array.isArray((j as any).installations);
      hasStand = isObject && (j as any).stand != null;
    } catch { /* не JSON — отметим как не-объект */ }
    seen.push({ status: resp.status(), isObject, hasInstallations, hasStand });
  });
  return seen;
}

async function gotoApp(page: Page, path: string) {
  await page.goto(path, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => (document.getElementById('root')?.childElementCount ?? 0) > 0, null, { timeout: 30000 });
}

// «Модели и расход» → вкладка «Применение»: дожидаемся секции «Шлюз медиа».
async function openApplyTab(page: Page) {
  await gotoApp(page, '/#/models');
  await expect(page.getByText('Модели и расход', { exact: true }).first()).toBeVisible({ timeout: 30000 });
  await page.getByRole('button', { name: 'Применение', exact: true }).first().click();
  await expect(page.locator('[data-testid="mg-issue"]')).toBeVisible({ timeout: 20000 });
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
  // Ключи шлюза жёсткого удаления не имеют — отзываем свои по префиксу.
  try {
    const items = await client.get<Array<{ id: string; name: string }>>(INSTALLATIONS_URL);
    for (const it of items) {
      if (!it.name?.startsWith(PREFIX)) continue;
      await client.post(`/api/admin/media-gateway/installations/${it.id}/revoke`);
    }
  } catch { /* уборка best-effort */ }
  await seeded?.cleanup();
  await request?.dispose();
});

test('«Ключи медиа» в «Ферме»: список открыт, «Нагрузка стенда» видна, p95 = «нет данных»', async ({ page }) => {
  const errors = collectConsoleErrors(page, { withUrls: true });
  const seen = await watchInstallations(page);
  await presets(page, token);
  await page.setViewportSize({ width: 1280, height: 900 });
  await gotoApp(page, `/#/project/${projectId}`);
  await page.waitForTimeout(4000);

  // Панель «Ферма» — только при настроенной локальной модели; на стенде она есть.
  await expect(page.locator(PANEL), 'панель «Ферма» открылась').toBeVisible({ timeout: 60000 });
  await page.locator('button[aria-label="Внешний доступ"]').first().click();

  const card = page.locator('[data-testid="mgk-stand-load"]');
  await expect(card, 'блок «Нагрузка стенда» виден').toBeVisible({ timeout: 30000 });
  const loadText = await card.innerText();
  // Заголовок набран капителью через text-transform — сравниваем без учёта регистра.
  expect(loadText.toLowerCase(), 'в блоке есть заголовок').toContain('нагрузка стенда');
  expect(loadText, 'есть строка про p95').toContain('p95 ожидания наших');
  // p95 = null → «нет данных», а не 0
  expect(loadText, 'p95 показан как «нет данных», а не ноль').toContain('нет данных');
  expect(loadText, 'нуля у p95 нет').not.toMatch(/p95 ожидания наших\s*0(\.0+)?\s*(с|мс)/);

  // Блок «Ключи медиа» — карточка с заголовком, список читается без падения.
  await expect(page.getByText('Ключи медиа', { exact: true }).first(), 'в панели есть блок «Ключи медиа»')
    .toBeVisible({ timeout: 20000 });
  const panelText = await page.locator(PANEL).innerText();
  expect(panelText, 'нет сообщения о падении разбора').not.toContain('is not a function');

  // Ответ installations — объект { installations, stand }.
  expect(seen.length, 'ручка installations отозвалась').toBeGreaterThan(0);
  for (const s of seen) {
    expect(s.status, 'ручка installations отвечает 200').toBe(200);
    expect(s.isObject, 'ответ — объект, а не массив').toBe(true);
    expect(s.hasInstallations, 'в объекте есть installations').toBe(true);
    expect(s.hasStand, 'в объекте есть stand').toBe(true);
  }

  // Скриншот с блоком «Нагрузка стенда» в кадре: панель прокручиваем к карточке.
  await card.scrollIntoViewIfNeeded();
  await page.waitForTimeout(500);
  await page.screenshot({ path: `${SHOTS}/farm-media-keys-1280.png`, fullPage: false });
  await card.screenshot({ path: `${SHOTS}/farm-stand-load-1280.png` });

  // Шум стенда: выключенная подсистема Yandex отдаёт 503 на опрос баланса — к фиче не относится.
  const real = errors.filter(e => !/net::ERR_(NETWORK_CHANGED|ABORTED|FAILED)/.test(e) && !/\/api\/yandex\/account/.test(e));
  expect(real, 'ошибок консоли нет').toEqual([]);
});

test('перезагрузка страницы: список ключей медиа перечитывается', async ({ page }) => {
  const errors = collectConsoleErrors(page, { withUrls: true });
  const seen = await watchInstallations(page);
  await presets(page, token);
  await page.setViewportSize({ width: 1280, height: 900 });
  await gotoApp(page, `/#/project/${projectId}`);
  await page.waitForTimeout(4000);
  await expect(page.locator(PANEL), 'панель «Ферма» открылась').toBeVisible({ timeout: 60000 });
  await page.locator('button[aria-label="Внешний доступ"]').first().click();
  await expect(page.locator('[data-testid="mgk-stand-load"]')).toBeVisible({ timeout: 30000 });
  await page.locator('[data-testid="mgk-stand-load"]').scrollIntoViewIfNeeded();
  const before = seen.length;

  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => (document.getElementById('root')?.childElementCount ?? 0) > 0, null, { timeout: 30000 });
  await page.waitForTimeout(4000);
  await expect(page.locator(PANEL), 'после перезагрузки панель «Ферма» открылась').toBeVisible({ timeout: 60000 });
  await page.locator('button[aria-label="Внешний доступ"]').first().click();
  await expect(page.locator('[data-testid="mgk-stand-load"]'), 'блок «Нагрузка стенда» после перезагрузки виден')
    .toBeVisible({ timeout: 30000 });

  expect(seen.length, 'после перезагрузки список перечитан').toBeGreaterThan(before);
  // Шум стенда: выключенная подсистема Yandex отдаёт 503 на опрос баланса — к фиче не относится.
  const real = errors.filter(e => !/net::ERR_(NETWORK_CHANGED|ABORTED|FAILED)/.test(e) && !/\/api\/yandex\/account/.test(e));
  expect(real, 'ошибок консоли нет').toEqual([]);
  await page.screenshot({ path: `${SHOTS}/farm-media-keys-after-reload.png`, fullPage: false });
});

test('«Шлюз медиа» в «Расходе моделей»: список открывается и обновляется после выпуска ключа', async ({ page }) => {
  const errors = collectConsoleErrors(page, { withUrls: true });
  const seen = await watchInstallations(page);
  await presets(page, token);
  await page.setViewportSize({ width: 1280, height: 900 });
  await openApplyTab(page);

  const section = page.locator('[data-testid="mg-issue"]').locator('xpath=ancestor::*[.//text()[contains(., "Шлюз медиа")]][1]');
  const secText = await section.innerText();
  expect(secText.toLowerCase(), 'секция «Шлюз медиа» на месте').toContain('шлюз медиа');
  await page.screenshot({ path: `${SHOTS}/spend-gateway-before.png` });

  const name = `${PREFIX}gw-${stamp}`;
  await page.locator('[data-testid="mg-issue"]').click();
  await expect(page.getByLabel('Название инсталляции')).toBeVisible({ timeout: 15000 });
  await page.getByLabel('Название инсталляции').fill(name);
  await page.getByRole('button', { name: 'Выпустить', exact: true }).click();

  const secretBox = page.locator('[data-testid="mg-key"]');
  await expect(secretBox, 'секрет показан один раз').toBeVisible({ timeout: 20000 });
  const secret = (await secretBox.innerText()).trim();
  expect(secret, 'секрет — полный ключ mgw_<id8>_<хвост>').toMatch(/^mgw_[0-9a-f]{8}_[A-Za-z0-9_-]{20,}$/);
  await page.screenshot({ path: `${SHOTS}/spend-gateway-secret.png` });
  await page.locator('[data-testid="mg-done"]').click();

  // Строка нового ключа появилась в списке — то есть список обновился после действия.
  const row = page.getByText(name, { exact: true }).first().locator('xpath=ancestor::div[contains(., "запросов/мин")][1]');
  await expect(row, 'новый ключ появился в списке').toBeVisible({ timeout: 20000 });
  await page.screenshot({ path: `${SHOTS}/spend-gateway-after-issue.png` });

  // Отзыв ключа: после действия список перечитывается — ручка installations зовётся снова.
  const beforeRevoke = seen.length;
  await row.locator('[data-testid^="mg-revoke-"]').click();
  await expect(page.getByText(`Отозвать ключ «${name}»?`, { exact: true })).toBeVisible({ timeout: 15000 });
  await page.locator(`xpath=//*[normalize-space()="Отозвать ключ «${name}»?"]/ancestor::div[.//button[normalize-space()="Отозвать"]][1]//button[normalize-space()="Отозвать"]`).click();
  await expect(row, 'строка помечена как отозванная').toContainText('Отозвана', { timeout: 20000 });
  expect(seen.length, 'после отзыва список перечитан (ручка installations звалась снова)').toBeGreaterThan(beforeRevoke);
  await page.screenshot({ path: `${SHOTS}/spend-gateway-revoked.png` });

  // Форма ответа — объект { installations, stand } на каждом чтении.
  for (const s of seen) {
    expect(s.status, 'ручка installations отвечает 200').toBe(200);
    expect(s.isObject, 'ответ — объект, а не массив').toBe(true);
    expect(s.hasInstallations, 'в объекте есть installations').toBe(true);
    expect(s.hasStand, 'в объекте есть stand').toBe(true);
  }

  // Сервер видит тот же ключ: форма ответа — объект, ключ отозван.
  const after = await client.get<{ installations: Array<{ id: string; name: string; revoked: boolean }>; stand: { ownWaitP95SecondsLast24Hours: number | null } }>(INSTALLATIONS_URL);
  expect(Array.isArray(after.installations), 'ответ installations — объект с массивом installations').toBe(true);
  expect(after.stand, 'в ответе есть stand').toBeTruthy();
  expect(after.stand.ownWaitP95SecondsLast24Hours, 'p95 у стенда — null («нет данных»)').toBe(null);
  const mine = after.installations.find(i => i.name === name);
  expect(mine, 'выпущенный ключ есть на сервере').toBeTruthy();
  expect(mine!.revoked, 'ключ отозван на сервере').toBe(true);

  // Шум стенда: выключенная подсистема Yandex отдаёт 503 на опрос баланса — к фиче не относится.
  const real = errors.filter(e => !/net::ERR_(NETWORK_CHANGED|ABORTED|FAILED)/.test(e) && !/\/api\/yandex\/account/.test(e));
  expect(real, 'ошибок консоли нет').toEqual([]);
});
