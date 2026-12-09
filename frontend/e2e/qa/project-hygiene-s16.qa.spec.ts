// QA-приёмка S16: прогресс скана переживает сворачивание рельса (задача a0848581).
// Живой POST /scan на стенде идёт минуты, поэтому ответ скана удерживается
// route-моком до сигнала: панель успевает размонтироваться (рельс свёрнут) и
// смонтироваться заново, пока скан «идёт». Ассерты: строка «Идёт скан, начат
// в HH:MM · прошло N с» при повторном открытии и «Скан завершён в HH:MM»
// после ответа. Сценарий написан как код, но НЕ запускается исполнителем шага:
// e2e гоняет Вера на дев-стенде.
import { expect, test, type APIRequestContext, type BrowserContext, type Page } from '@playwright/test';
import { api, collectConsoleErrors, login, type Api } from './helpers';

const BASE = process.env.PLAYWRIGHT_BASE_URL || 'http://127.0.0.1:5642';

let token = '';
let raw: APIRequestContext | null = null;
let client: Api;
let ctx: BrowserContext;
let shared: Page;
let demoId = '';

// Вход через форму — один на прогон (rate-limit на /api/auth/login)
async function uiLogin(page: Page, user: string, pass: string): Promise<void> {
  await page.goto('/#/home');
  await page.waitForTimeout(1500);
  await page.evaluate(() => { localStorage.clear(); sessionStorage.clear(); });
  await page.reload();
  await page.waitForTimeout(2500);
  const userInput = page.locator('input[placeholder="Имя пользователя"]').first();
  await expect(userInput, 'форма входа видна').toBeVisible({ timeout: 20000 });
  for (let attempt = 1; attempt <= 4; attempt++) {
    await userInput.fill(user);
    await page.locator('input[placeholder="Пароль"]').first().fill(pass);
    const clicked = await page.getByRole('button', { name: /Войти|Вхожу/ }).first()
      .click({ force: true, timeout: 8000 }).then(() => true).catch(() => false);
    if (!clicked) { await page.reload(); await page.waitForTimeout(2500); continue; }
    await page.waitForTimeout(6000);
    if (await page.locator('input[placeholder="Имя пользователя"]').count() === 0) return;
    await page.waitForTimeout(15000);
  }
  throw new Error('вход не удался');
}

// Клик по пункту рельса «Гигиена» БЕЗ мыши: флаут-плашка перехватывает
// физический клик; DOM-click проходит чисто (образец v2-спека)
async function clickRailHygiene(page: Page): Promise<void> {
  await page.evaluate(() => {
    (document.querySelector('[data-rail-item="hygiene"] button') as HTMLElement | null)?.click();
  });
  await page.waitForTimeout(1500);
}

test.describe.configure({ mode: 'serial' });

test.beforeAll(async ({ request, playwright, browser }) => {
  test.setTimeout(300_000);
  token = await login(request);
  raw = await playwright.request.newContext({ baseURL: BASE });
  client = api(raw, token);

  // Проект-фикстура: любой существующий проект стенда годится — скан удержан моком
  const list = await client.get<Array<{ id: string; rootPath: string }>>('/api/projects');
  demoId = list[0]?.id ?? '';
  expect(demoId, 'на стенде есть проект').toBeTruthy();

  ctx = await browser.newContext({ viewport: { width: 1280, height: 1200 }, baseURL: BASE });
  shared = await ctx.newPage();
  await uiLogin(shared, 'admin', 'qa-hygiene');
});

test.afterAll(async () => {
  await ctx?.close();
  await raw?.dispose();
});

test('S16: сворачивание рельса во время скана не теряет прогресс; после ответа — «Скан завершён»', async () => {
  const page = shared;
  const errs = collectConsoleErrors(page);

  // Ответ POST /scan удерживается до сигнала: скан «идёт» все нужные секунды
  let releaseScan!: () => void;
  const gate = new Promise<void>(res => { releaseScan = res; });
  await page.route('**/api/admin/hygiene/scan', async route => {
    await gate;
    await route.fulfill({
      status: 200, contentType: 'application/json',
      body: JSON.stringify({
        scannedAt: new Date().toISOString(), state: 'done', trigger: 'manual',
        categories: [], projects: [],
      }),
    });
  });

  await page.goto(`/#/project/${demoId}`);
  await page.reload();
  await page.waitForTimeout(4000);
  if (!(await page.getByTestId('hygiene-panel').isVisible())) await clickRailHygiene(page);
  await expect(page.getByTestId('hygiene-panel'), 'панель открыта').toBeVisible({ timeout: 15000 });

  // Стенд может быть пуст: панель в EmptyState, где кнопки с testid нет —
  // ждём либо первый экран (hygiene-nums), либо пустое состояние, и скан
  // запускаем из того места, где кнопка реально есть (хвост R-S16-4)
  const scanBtn = page.getByTestId('hygiene-scan-btn');
  await expect(
    page.getByTestId('hygiene-nums').or(scanBtn),
    'панель загрузилась (числа или пустое состояние)',
  ).toBeVisible({ timeout: 15000 });
  if (await scanBtn.count() === 0) {
    await page.getByRole('button', { name: 'Сканировать' }).first().click();
  } else {
    await scanBtn.click();
  }
  await expect(page.getByTestId('hygiene-status'), 'скан идёт').toContainText(/Идёт скан, начат в \d{2}:\d{2}/, { timeout: 10000 });

  // Рельс свёрнут: панель размонтирована, скан всё ещё «идёт»
  await clickRailHygiene(page);
  await expect(page.getByTestId('hygiene-panel')).toBeHidden({ timeout: 15000 });
  await page.waitForTimeout(2000);

  // Повторное открытие: прогресс не сброшен — часы и длительность на месте
  await clickRailHygiene(page);
  await expect(page.getByTestId('hygiene-panel'), 'панель снова открыта').toBeVisible({ timeout: 15000 });
  const status = page.getByTestId('hygiene-status');
  await expect(status, 'после перемонтирования скан ещё «идёт»').toContainText(/Идёт скан, начат в \d{2}:\d{2} · прошло \d+ (с|мин)/, { timeout: 10000 });
  // Путь относительный: абсолютный каталог чужого worktree на стенде Веры может отсутствовать
  await page.screenshot({ path: 'test-results/qa-hygiene/s16-remount-running.png' });

  // Сервер ответил: стор в done — строка завершения и свежий снимок
  releaseScan();
  await expect(status, 'скан завершён').toContainText(/Скан завершён в \d{2}:\d{2}/, { timeout: 30000 });
  await expect(page.getByTestId('hygiene-nums'), 'свежий снимок показан').toBeVisible();
  await page.screenshot({ path: 'test-results/qa-hygiene/s16-done.png' });

  await page.unroute('**/api/admin/hygiene/scan');
  expect(errs.filter(e => !e.includes('409')), 'нет ошибок консоли').toEqual([]);
});