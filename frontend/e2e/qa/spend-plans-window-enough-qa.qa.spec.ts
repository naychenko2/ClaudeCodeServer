// QA · Вера · край графика окна: «Предел» только при пересечении строго ДО сброса.
//
// Две подписки:
//  • claude — растущая утилизация: пересечение 100 % наступает до сброса → «Предел ≈ …»;
//  • qa2 — плоская утилизация: хватит до сброса → «Предел» быть НЕ должно.

import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import { api, type Api } from './helpers';
import path from 'node:path';

const BASE = process.env.PLAYWRIGHT_BASE_URL || 'http://127.0.0.1:5500';
const USER = process.env.E2E_USER || 'admin';
const PASS = process.env.E2E_PASS || '12345';

let request: APIRequestContext;
let client: Api;
let token: string;

test.setTimeout(180_000);
test.describe.configure({ mode: 'serial' });

test.beforeAll(async ({ playwright, baseURL }) => {
  request = await playwright.request.newContext({ baseURL });
  const r = await request.post('/api/auth/login', { data: { username: USER, password: PASS } });
  expect(r.ok()).toBeTruthy();
  token = (await r.json()).token as string;
  client = api(request, token);
});

test.afterAll(async () => {
  for (const key of ['claude', 'qa2']) await client.del(`/api/usage/plans/subscription/${key}`).catch(() => {});
  await request?.dispose();
});

test('график окна: пересечение → «Предел», хватит до сброса → без «Предел»', async ({ page }) => {
  const d = new Date(Date.now() + 24 * 3600 * 1000).toISOString().slice(0, 10);
  await client.put('/api/usage/plans/subscription/claude', {
    displayName: 'QA Claude', unit: 'quota', currency: null, amount: 100, period: 'month',
    nextPaymentDate: d, limit: null, remaining: null, autoRenew: true,
  });
  await client.put('/api/usage/plans/subscription/qa2', {
    displayName: 'QA Flat', unit: 'quota', currency: null, amount: 50, period: 'month',
    nextPaymentDate: d, limit: null, remaining: null, autoRenew: true,
  });

  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`${BASE}/#/home`);
  await page.evaluate(async (t) => {
    localStorage.setItem('cc_token', t);
    const me = await fetch('/api/auth/me', { headers: { Authorization: `Bearer ${t}` } });
    const m = await me.json() as { userId?: string; role?: string };
    localStorage.setItem('cc_user_id', m.userId || '');
    if (m.role) localStorage.setItem('cc_role', m.role);
  }, token);
  await page.reload();
  await page.waitForTimeout(2000);
  await page.goto(`${BASE}/#/models`);
  const tab = page.getByRole('button', { name: 'Расход', exact: true }).first();
  await expect(tab).toBeVisible({ timeout: 30_000 });
  await tab.click();
  await page.waitForTimeout(2500);

  // Карточка «QA Claude» — растущий график: «Предел ≈ …» есть.
  const claudeCard = page.locator('div').filter({ hasText: 'QA Claude' }).last();
  await expect(page.getByText('QA Claude', { exact: true }).first()).toBeVisible({ timeout: 20_000 });
  const limitCount = await page.getByText(/^Предел ≈/).count();
  console.log('ЧИСЛО «Предел ≈» НА РАЗДЕЛЕ:', limitCount);
  expect(limitCount, 'у растущей подписки есть «Предел ≈»').toBeGreaterThanOrEqual(1);

  // Карточка «QA Flat» — плоский график: «Предел» не появляется.
  // Карточка qa2 — та, у которой есть блок плана («Изменить план»).
  const flatCard = page.locator('div').filter({ hasText: 'QA Flat' })
    .filter({ has: page.getByRole('button', { name: 'Изменить план', exact: true }) }).last();
  await flatCard.scrollIntoViewIfNeeded();
  await page.waitForTimeout(1000);
  const flatText = await flatCard.innerText();
  console.log('КАРТОЧКА QA Flat:', JSON.stringify(flatText.slice(0, 400)));
  expect(flatText, 'у плоской подписки «Предел» нет').not.toContain('Предел');
  await page.screenshot({ path: path.join('.cc-attachments', 'qa-spend-plans', 'shots', '07-window-enough.png') });
});
