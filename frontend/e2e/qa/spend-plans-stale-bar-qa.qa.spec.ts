// QA · Вера · чистый эксперимент: рассинхрон полосы и раздела.
//
// Один план на завтра → полоса на главной показывает «Оплата завтра».
// В разделе «Расход» отмечаем «Оплачено — новый период» (дата плана уезжает на месяц).
// Возврат на главную БЕЗ перезагрузки: полоса показывает прежнее «Оплата завтра» —
// человек только что отметил оплату, а полоса всё ещё требует её подтвердить.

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
  for (const [kind, key] of [['provider', 'qa'], ['subscription', 'claude'], ['subscription', 'nosnap']] as const) {
    await client.del(`/api/usage/plans/${kind}/${key}`).catch(() => {});
  }
});

test.afterAll(async () => {
  for (const [kind, key] of [['provider', 'qa'], ['subscription', 'claude'], ['subscription', 'nosnap']] as const) {
    await client.del(`/api/usage/plans/${kind}/${key}`).catch(() => {});
  }
  await request?.dispose();
});

test('полоса на главной после оплаты в разделе: без перезагрузки — устаревшая', async ({ page }) => {
  // Ровно один план.
  await client.put('/api/usage/plans/provider/qa', {
    displayName: 'QA-провайдер', unit: 'money', currency: 'USD', amount: 100, period: 'month',
    nextPaymentDate: utcTomorrow(), limit: 500, remaining: null, autoRenew: true,
  });

  await page.goto(`${BASE}/#/home`);
  await page.evaluate(async (t) => {
    localStorage.setItem('cc_token', t);
    const me = await fetch('/api/auth/me', { headers: { Authorization: `Bearer ${t}` } });
    const m = await me.json() as { userId?: string; role?: string };
    localStorage.setItem('cc_user_id', m.userId || '');
    if (m.role) localStorage.setItem('cc_role', m.role);
  }, token);
  await page.reload();
  await page.waitForTimeout(2500);
  const bar = page.getByTestId('payment-reminder');
  await expect(bar).toBeVisible({ timeout: 20_000 });
  console.log('ПОЛОСА ДО ОПЛАТЫ:', JSON.stringify(await bar.innerText()));

  // Раздел «Расход» → «Оплачено — новый период».
  await page.goto(`${BASE}/#/models`);
  await page.waitForTimeout(2500);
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

  // Сервер: плана «завтра» больше нет.
  const rem = await client.get<{ due: unknown[]; totalDue: number }>('/api/usage/plans?scope=reminder');
  console.log('REMINDER НА СЕРВЕРЕ:', JSON.stringify(rem));

  // Назад на главную без перезагрузки.
  await page.goto(`${BASE}/#/home`);
  await page.waitForTimeout(4000);
  const text = await page.getByTestId('payment-reminder').count()
    ? await page.getByTestId('payment-reminder').innerText() : '(полосы нет)';
  console.log('ПОЛОСА НА ГЛАВНОЙ БЕЗ ПЕРЕЗАГРУЗКИ:', JSON.stringify(text));

  // С перезагрузкой — честное состояние.
  await page.reload();
  await page.waitForTimeout(3000);
  const after = await page.getByTestId('payment-reminder').count()
    ? await page.getByTestId('payment-reminder').innerText() : '(полосы нет)';
  console.log('ПОЛОСА ПОСЛЕ ПЕРЕЗАГРУЗКИ:', JSON.stringify(after));
});
