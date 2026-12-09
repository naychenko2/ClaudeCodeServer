import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import { api, login, type Api } from './helpers';

// Вера · приёмка мобильной переделки (задача a5988083) · блок «Файлы».
// Живой стенд из worktree feat/mobile-unified-ui (:5560), телефон 360/390.
//
// Сценарии блока (Р-П4 / Р-П4м / Р-П4х / Р-П4д3):
//   Ф-1 — файл на 8000 строк: в окне кода не более 1000 строк (MOBILE_CODE_WINDOW),
//         кнопка «Показать ещё N строк»;
//   Ф-2 — поиск с совпадением в КОНЦЕ файла: кнопка «Показать совпадение (строка N)»
//         и переход к совпадению;
//   Ф-3 — поиск с совпадением в НАЧАЛЕ файла: то же самое (кнопка левее окна);
//   Ф-4 — после перехода к совпадению доступна кнопка «В начало»;
//   Ф-5 — бинарный файл: отказ с ИМЕНЕМ и РАЗМЕРОМ файла.
//
// Вход — настоящей формой. Данные — проект с файлами на диске (создаётся скриптом ниже).

const PREFIX = 'qa-mob-files-';
const ROOT = '/home/an/qa-mobile-files-proj';

let request: APIRequestContext;
let token: string;
let client: Api;
let projectId: string;

async function loginViaUi(page: Page, username: string, password: string) {
  await page.goto('/#/home');
  await page.waitForTimeout(1500);
  await page.evaluate(() => { localStorage.clear(); sessionStorage.clear(); });
  await page.reload();
  await page.waitForTimeout(2500);
  const userInput = page.locator('input[placeholder="Имя пользователя"]').first();
  await expect(userInput, 'форма входа видна').toBeVisible({ timeout: 20000 });
  for (let attempt = 1; attempt <= 4; attempt++) {
    await userInput.fill(username);
    await page.locator('input[placeholder="Пароль"]').first().fill(password);
    const clicked = await page.getByRole('button', { name: /Войти|Вхожу/ }).first()
      .click({ force: true, timeout: 8000 }).then(() => true).catch(() => false);
    if (!clicked) { await page.reload(); await page.waitForTimeout(2500); continue; }
    await page.waitForTimeout(6000);
    if (await page.locator('input[placeholder="Имя пользователя"]').count() === 0) return;
    await page.waitForTimeout(15000);
  }
  throw new Error('вход не удался');
}

test.describe.configure({ mode: 'serial' });

test.beforeAll(async ({ playwright, baseURL }) => {
  request = await playwright.request.newContext({ baseURL });
  token = await login(request);
  client = api(request, token);
  const p = await client.post<{ id: string }>('/api/projects', {
    name: `${PREFIX}проект`, rootPath: ROOT, createDirectory: true,
  });
  projectId = p.id;
});

test.afterAll(async () => {
  if (projectId) await client.del(`/api/projects/${projectId}`).catch(() => undefined);
  await request?.dispose();
});

/** Открыть мобильный просмотр файла: маршрут #/project/{id}/file/{path}. */
async function openFile(page: Page, path: string) {
  await page.goto(`/?qa=${Date.now()}#/project/${projectId}/file/${encodeURIComponent(path)}`);
  await page.waitForTimeout(4000);
}

test('Ф-1 · файл на 8000 строк: окно 1000 строк и кнопка «Показать ещё»', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 780 });
  await loginViaUi(page, 'admin', '12345');
  await openFile(page, 'big.txt');

  // Сколько строк в DOM окна
  const lines = await page.locator('div[data-selection-scope="doc"] > div').count();
  expect(lines, 'в окне кода не больше 1000 строк').toBeLessThanOrEqual(1000);
  expect(lines, 'окно кода не пустое').toBeGreaterThan(0);

  const more = page.locator('[data-testid="mobile-code-more"]');
  await expect(more, 'кнопка «Показать ещё» на месте').toBeVisible({ timeout: 15000 });
  const moreText = (await more.innerText()).replace(/\s+/g, ' ');
  expect(moreText, 'кнопка называет, сколько строк осталось').toMatch(/Показать ещё \d+ строк/);

  // После нажатия окно расширяется на 1000 строк, кнопка остаётся
  const before = lines;
  await more.click();
  await page.waitForTimeout(1200);
  const after = await page.locator('div[data-selection-scope="doc"] > div').count();
  expect(after, 'окно расширилось на 1000 строк').toBeGreaterThan(before);
  expect(after, 'окно всё ещё не больше 2000 строк').toBeLessThanOrEqual(2000);
});

test('Ф-2 · поиск: совпадение в конце файла — кнопка «Показать совпадение (строка N)» и переход', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await loginViaUi(page, 'admin', '12345');
  await openFile(page, 'big.txt');

  const search = page.locator('input[placeholder="Поиск по файлу"]');
  await expect(search, 'поле поиска по файлу на месте').toBeVisible({ timeout: 15000 });
  await search.fill('ХВОСТ-МАРКЕР');
  await page.waitForTimeout(1500);

  const jump = page.locator('[data-testid="mobile-code-jump-to-match"]');
  await expect(jump, 'кнопка перехода к совпадению показана').toBeVisible({ timeout: 10000 });
  const jumpText = (await jump.innerText()).replace(/\s+/g, ' ');
  expect(jumpText, 'кнопка называет номер строки совпадения').toMatch(/Показать совпадение \(строка \d+\)/);

  await jump.click();
  await page.waitForTimeout(1200);
  const body = await page.locator('body').innerText();
  expect(body, 'строка совпадения в окне').toContain('ХВОСТ-МАРКЕР');
});

test('Ф-3 · совпадение ЛЕВЕЕ окна: кнопка «Показать совпадение (строка 1)» появляется и работает', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 780 });
  await loginViaUi(page, 'admin', '12345');
  await openFile(page, 'big.txt');

  const search = page.locator('input[placeholder="Поиск по файлу"]');

  // Сначала уводим окно от начала: переход к совпадению в хвосте
  await search.fill('ХВОСТ-МАРКЕР');
  await page.waitForTimeout(1500);
  await page.locator('[data-testid="mobile-code-jump-to-match"]').click();
  await page.waitForTimeout(1200);

  // Теперь ищем совпадение в НАЧАЛЕ файла — оно ЛЕВЕЕ окна
  await search.fill('НАЧАЛО-МАРКЕР');
  await page.waitForTimeout(1500);

  const jump = page.locator('[data-testid="mobile-code-jump-to-match"]');
  await expect(jump, 'кнопка перехода к совпадению левее окна показана').toBeVisible({ timeout: 10000 });
  const jumpText = (await jump.innerText()).replace(/\s+/g, ' ');
  expect(jumpText, 'кнопка называет номер строки совпадения').toMatch(/Показать совпадение \(строка 1\)/);

  await jump.click();
  await page.waitForTimeout(1200);
  const body = await page.locator('body').innerText();
  expect(body, 'строка совпадения в окне').toContain('НАЧАЛО-МАРКЕР');
});

test('Ф-4 · после перехода к совпадению в конце файла доступна кнопка «В начало»', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await loginViaUi(page, 'admin', '12345');
  await openFile(page, 'big.txt');

  const search = page.locator('input[placeholder="Поиск по файлу"]');
  await search.fill('ХВОСТ-МАРКЕР');
  await page.waitForTimeout(1500);
  await page.locator('[data-testid="mobile-code-jump-to-match"]').click();
  await page.waitForTimeout(1200);

  const toStart = page.locator('[data-testid="mobile-code-to-start"]');
  await expect(toStart, 'кнопка «В начало» после перехода к совпадению на месте').toBeVisible({ timeout: 10000 });
  await toStart.click();
  await page.waitForTimeout(1200);

  const body = await page.locator('body').innerText();
  expect(body, 'после «В начало» видно начало файла').toContain('НАЧАЛО-МАРКЕР');
  await expect(page.locator('[data-testid="mobile-code-to-start"]'),
    'после возврата в начало кнопка «В начало» не нужна').toHaveCount(0, { timeout: 5000 });
});

test('Ф-5 · бинарный файл: отказ называет имя и размер', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 780 });
  await loginViaUi(page, 'admin', '12345');
  await openFile(page, 'data.bin');

  const body = (await page.locator('body').innerText()).replace(/\s+/g, ' ');
  expect(body, 'отказ называет имя файла').toContain('data.bin');
  expect(body, 'отказ называет размер файла').toMatch(/\d+(\.\d+)?\s*(МБ|КБ|байт)/);
  expect(body, 'отказ объясняет, что файл двоичный или велик')
    .toMatch(/двоичный|слишком большой/i);
});
