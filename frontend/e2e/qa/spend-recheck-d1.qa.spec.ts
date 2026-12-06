import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import { api, login, type Api } from './helpers';

// Повторная приёмка D1 (ff0fe7e2): проверка руками, без опоры на спеку приёмки.
// 1) после reload раздел подхватывает профильный режим; 2) клик, профиль, откат при 500.

const MODE_GROUP = '[aria-label="Режим подсчёта токенов"]';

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
  try { await client.put('/api/auth/spend-token-mode', { mode: 'full' }); } catch { /* стенд погашен */ }
  await request?.dispose();
});

test('D1: после reload раздел подхватывает профильный режим', async ({ page }) => {
  await page.addInitScript((tk: string) => localStorage.setItem('cc_token', tk), token);
  await page.setViewportSize({ width: 1280, height: 900 });

  // Профиль в «Эффективные» — так, как его оставил человек
  await client.put('/api/auth/spend-token-mode', { mode: 'effective' });

  await page.goto('/?qa=eff2#/spend');
  await expect(page.locator(MODE_GROUP)).toBeVisible({ timeout: 30_000 });

  // Подпись под hero — эффективная
  await expect(page.getByText('без чтения кэша: вход + запись кэша + выход')).toBeVisible({ timeout: 30_000 });
  // Плитка «cache create» вместо «cache read»
  await expect(page.getByText('cache create', { exact: true })).toBeVisible();
  await expect(page.getByText('cache read', { exact: true })).toHaveCount(0);
  // Запросы раздела — с tokens=effective
  const reqs: string[] = [];
  page.on('request', r => { if (r.url().includes('/api/spend/')) reqs.push(r.url()); });
  await page.reload();
  await expect(page.getByText('без чтения кэша: вход + запись кэша + выход')).toBeVisible({ timeout: 30_000 });
  await page.waitForTimeout(2000);
  const spendReqs = reqs.filter(r => r.includes('/api/spend/'));
  expect(spendReqs.length, 'запросы раздела должны уйти').toBeGreaterThan(0);
  for (const r of spendReqs) expect(r, 'запрос раздела несёт tokens=effective').toContain('tokens=effective');
});

test('D1: клик переключает, выбор в профиле, откат при 500 с тостом', async ({ page }) => {
  await page.addInitScript((tk: string) => localStorage.setItem('cc_token', tk), token);
  await page.setViewportSize({ width: 1280, height: 900 });
  await client.put('/api/auth/spend-token-mode', { mode: 'full' });
  await page.goto('/?qa=eff2#/spend');
  await expect(page.locator(MODE_GROUP)).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText('вход + запись кэша + чтение кэша + выход')).toBeVisible({ timeout: 30_000 });

  // Клик по «Эффективные» — режим меняется и сохраняется в профиле
  await page.locator(MODE_GROUP).getByText('Эффективные', { exact: true }).click();
  await expect(page.getByText('без чтения кэша: вход + запись кэша + выход')).toBeVisible({ timeout: 15_000 });
  await expect.poll(async () => (await client.get<{ spendTokenMode: string }>('/api/auth/me')).spendTokenMode,
    { timeout: 15_000 }).toBe('effective');

  // Отказ PUT: выбор откатывается к ПОСЛЕДНЕМУ ПОДТВЕРЖДЁННОМУ значению
  // (контракт стора), тост показывает ошибку. Поэтому база отката — full:
  // ставим профиль в full, перезагружаем (стор сидится из /me = full),
  // роняем PUT и кликаем «Эффективные» — ожидаем возврат к «Полные».
  await client.put('/api/auth/spend-token-mode', { mode: 'full' });
  await page.reload();
  await expect(page.getByText('вход + запись кэша + чтение кэша + выход')).toBeVisible({ timeout: 30_000 });

  await page.route('**/api/auth/spend-token-mode', route =>
    route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"стенд"}' }));
  await page.locator(MODE_GROUP).getByText('Эффективные', { exact: true }).click();
  await expect(page.getByText('Режим не сохранён')).toBeVisible({ timeout: 15_000 });
  await expect(page.getByText('вход + запись кэша + чтение кэша + выход')).toBeVisible({ timeout: 15_000 });
  await expect.poll(async () => (await client.get<{ spendTokenMode: string }>('/api/auth/me')).spendTokenMode,
    { timeout: 15_000 }).toBe('full');
  await page.unroute('**/api/auth/spend-token-mode');
});
