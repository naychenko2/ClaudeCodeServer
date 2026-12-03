// QA · Вера · живой сценарий: план создан/оплачен В РАЗДЕЛЕ → полоса на главной.
//
// Вопрос: полоса-напоминание опрашивает сервер раз в 15 минут и кэширует ответ в
// localStorage. После действий в разделе «Расход» (создание плана, «Оплачено — новый
// период») полоса на других экранах остаётся прежней — человек видит «Оплата завтра»
// про оплату, которую уже отметил. Этот спек фиксирует факт: без перезагрузки страницы
// полоса не обновляется.

import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import { api, type Api } from './helpers';

const BASE = process.env.PLAYWRIGHT_BASE_URL || 'http://127.0.0.1:5500';
const USER = process.env.E2E_USER || 'admin';
const PASS = process.env.E2E_PASS || '12345';

let request: APIRequestContext;
let client: Api;
let token: string;

test.setTimeout(180_000);
test.describe.configure({ mode: 'serial' });

function utcTomorrow(): string {
  return new Date(Date.now() + 24 * 3600 * 1000).toISOString().slice(0, 10);
}

test.beforeAll(async ({ playwright, baseURL }) => {
  request = await playwright.request.newContext({ baseURL });
  const r = await request.post('/api/auth/login', { data: { username: USER, password: PASS } });
  expect(r.ok()).toBeTruthy();
  token = (await r.json()).token as string;
  client = api(request, token);
});

test.afterAll(async () => {
  await client.del('/api/usage/plans/provider/qa').catch(() => {});
  await request?.dispose();
});

async function loginAs(page: Page) {
  await page.goto(`${BASE}/#/home`);
  await page.evaluate(async (t) => {
    localStorage.setItem('cc_token', t);
    const me = await fetch('/api/auth/me', { headers: { Authorization: `Bearer ${t}` } });
    const m = await me.json() as { userId?: string; role?: string };
    localStorage.setItem('cc_user_id', m.userId || '');
    if (m.role) localStorage.setItem('cc_role', m.role);
  }, token);
  await page.reload();
  await page.waitForTimeout(1500);
}

test('полоса после создания плана в разделе: без перезагрузки не появляется (наблюдение)', async ({ page }) => {
  await client.del('/api/usage/plans/provider/qa').catch(() => {});
  await loginAs(page);

  // Создаём план в разделе «Расход» (как человек), дата оплаты — завтра.
  await page.goto(`${BASE}/#/models`);
  const tab = page.getByRole('button', { name: 'Расход', exact: true }).first();
  await expect(tab).toBeVisible({ timeout: 30_000 });
  await tab.click();
  await page.getByRole('button', { name: 'Задать план', exact: true }).first().click();
  const dlg = page.locator('.cc-modal-card, .cc-sheet-card').filter({ hasText: 'Новый план' });
  await expect(dlg).toBeVisible({ timeout: 20_000 });
  await dlg.locator('select').first().selectOption({ label: 'QA-провайдер' });
  await dlg.getByLabel('Дата следующей оплаты').fill(utcTomorrow());
  await dlg.getByLabel('Сумма оплаты').fill('100');
  await dlg.getByRole('button', { name: 'Сохранить', exact: true }).click();
  await expect(dlg).toBeHidden({ timeout: 20_000 });

  // План на сервере есть — а полоса на главной без перезагрузки молчит.
  const plans = await client.get<{ plans: Array<{ key: string }> }>('/api/usage/plans');
  expect(plans.plans.some(p => p.key === 'qa'), 'план создан').toBeTruthy();

  await page.goto(`${BASE}/#/home`);
  await page.waitForTimeout(4000);
  const barCount = await page.getByTestId('payment-reminder').count();
  console.log('ПОЛОСА НА ГЛАВНОЙ БЕЗ ПЕРЕЗАГРУЗКИ (после создания плана):', barCount);

  await page.reload();
  await page.waitForTimeout(3000);
  const barAfterReload = await page.getByTestId('payment-reminder').count();
  console.log('ПОЛОСА НА ГЛАВНОЙ ПОСЛЕ ПЕРЕЗАГРУЗКИ:', barAfterReload);
  expect(barAfterReload, 'после перезагрузки полоса видна').toBe(1);
});

test('полоса после «Оплачено» в разделе: на главной остаётся прежняя (наблюдение)', async ({ page }) => {
  await loginAs(page);
  // План на завтра (создан предыдущим тестом) — полоса на главной есть после перезагрузки.
  await page.goto(`${BASE}/#/home`);
  await page.reload();
  await page.waitForTimeout(3000);
  await expect(page.getByTestId('payment-reminder')).toBeVisible({ timeout: 20_000 });

  // Закрываем период в разделе «Расход» — дата плана уезжает на месяц.
  await page.goto(`${BASE}/#/models`);
  const tab = page.getByRole('button', { name: 'Расход', exact: true }).first();
  await expect(tab).toBeVisible({ timeout: 30_000 });
  await tab.click();
  await page.getByRole('button', { name: 'Изменить', exact: true }).first().click();
  const dlg = page.locator('.cc-modal-card, .cc-sheet-card').filter({ hasText: 'План «QA-провайдер»' });
  await expect(dlg).toBeVisible({ timeout: 20_000 });
  await dlg.getByRole('button', { name: 'Оплачено — новый период', exact: true }).click();
  const confirm = page.locator('.cc-modal-card, .cc-sheet-card').filter({ hasText: 'Оплачено — новый период' }).last();
  await confirm.getByRole('button', { name: 'Оплачено', exact: true }).click();
  await page.waitForTimeout(3000);

  // Сервер: плана с датой «завтра» больше нет.
  const rem = await client.get<{ due: unknown[] }>('/api/usage/plans?scope=reminder');
  console.log('REMINDER ПОСЛЕ ЗАКРЫТИЯ ПЕРИОДА:', JSON.stringify(rem));

  // Главная без перезагрузки: полоса всё ещё просит оплату (устаревший ответ/кэш).
  await page.goto(`${BASE}/#/home`);
  await page.waitForTimeout(4000);
  const staleText = await page.getByTestId('payment-reminder').count()
    ? await page.getByTestId('payment-reminder').innerText() : '(полосы нет)';
  console.log('ПОЛОСА НА ГЛАВНОЙ БЕЗ ПЕРЕЗАГРУЗКИ (после оплаты):', JSON.stringify(staleText));

  await page.reload();
  await page.waitForTimeout(3000);
  const afterReload = await page.getByTestId('payment-reminder').count();
  console.log('ПОЛОСА ПОСЛЕ ПЕРЕЗАГРУЗКИ:', afterReload);
});
