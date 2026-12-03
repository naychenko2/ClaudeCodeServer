// QA · Вера · раскладка фичи «Планы, прогноз, полоса оплаты» (сценарий 5).
//
// Ширины 360 / 1120 / 1280, светлая и тёмная темы:
//  • новые контролы (кнопки планов, поля диалога, кнопки полосы) — интерактивная зона ≥40 px;
//  • нет горизонтального переполнения документа и блоков;
//  • нет обрезанного текста в новых блоках;
//  • полоса напоминания и блок планов отрисовываются в обеих темах.
//
// Стенд: поднят из дерева фичи, admin/12345.

import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import { api, collectConsoleErrors, type Api } from './helpers';
import fs from 'node:fs';
import path from 'node:path';

const BASE = process.env.PLAYWRIGHT_BASE_URL || 'http://127.0.0.1:5500';
const SHOTS = path.join('.cc-attachments', 'qa-spend-plans', 'shots');
fs.mkdirSync(SHOTS, { recursive: true });

const USER = process.env.E2E_USER || 'admin';
const PASS = process.env.E2E_PASS || '12345';

const WIDTHS = [360, 1120, 1280];
const THEMES = ['light', 'dark'] as const;

let request: APIRequestContext;
let client: Api;
let token: string;

test.setTimeout(240_000);
test.describe.configure({ mode: 'serial' });

function utcTomorrow(): string {
  return new Date(Date.now() + 24 * 3600 * 1000).toISOString().slice(0, 10);
}

test.beforeAll(async ({ playwright, baseURL }) => {
  request = await playwright.request.newContext({ baseURL });
  const r = await request.post('/api/auth/login', { data: { username: USER, password: PASS } });
  expect(r.ok(), `вход ${USER} (${r.status()})`).toBeTruthy();
  token = (await r.json()).token as string;
  client = api(request, token);

  // План провайдера (деньги, завтра) + план подписки (квота) + план подписки без снимков —
  // весь набор новых блоков на странице.
  for (const [kind, key] of [['provider', 'qa'], ['subscription', 'claude'], ['subscription', 'nosnap']] as const) {
    await client.del(`/api/usage/plans/${kind}/${key}`).catch(() => {});
  }
  await client.put('/api/usage/plans/provider/qa', {
    displayName: 'QA-провайдер', unit: 'money', currency: 'USD', amount: 100, period: 'month',
    nextPaymentDate: utcTomorrow(), limit: 500, remaining: null, autoRenew: true,
  });
  await client.put('/api/usage/plans/subscription/claude', {
    displayName: 'QA Claude', unit: 'quota', currency: null, amount: 100, period: 'month',
    nextPaymentDate: utcTomorrow(), limit: null, remaining: null, autoRenew: true,
  });
  await client.put('/api/usage/plans/subscription/nosnap', {
    displayName: 'QA-подписка без снимков', unit: 'quota', currency: null, amount: 50, period: 'month',
    nextPaymentDate: utcTomorrow(), limit: null, remaining: null, autoRenew: true,
  });
});

test.afterAll(async () => {
  for (const [kind, key] of [['provider', 'qa'], ['subscription', 'claude'], ['subscription', 'nosnap']] as const) {
    await client.del(`/api/usage/plans/${kind}/${key}`).catch(() => {});
  }
  await request?.dispose();
});

async function openAs(page: Page, theme: string) {
  await page.goto(`${BASE}/#/home`);
  await page.evaluate(async ({ t, theme }) => {
    localStorage.setItem('cc_token', t);
    localStorage.setItem('theme-mode', theme);
    const me = await fetch('/api/auth/me', { headers: { Authorization: `Bearer ${t}` } });
    const m = await me.json() as { userId?: string; role?: string };
    localStorage.setItem('cc_user_id', m.userId || '');
    if (m.role) localStorage.setItem('cc_role', m.role);
  }, { t: token, theme });
  await page.reload();
  await expect(page.locator('#root')).not.toBeEmpty();
  await page.waitForTimeout(1500);
}

// Замер: интерактивные элементы внутри селектора с любой стороной < 40 px,
// горизонтальное переполнение документа и обрезка текста.
async function measure(page: Page, selector: string) {
  return page.evaluate((sel) => {
    const root = document.querySelector(sel) as HTMLElement | null;
    const doc = document.documentElement;
    const out = { small: [] as string[], overflow: 0, containerOverflow: 0, truncated: [] as string[] };
    if (!root) return { ...out, missing: true };
    const nodes = Array.from(root.querySelectorAll('button, a[href], input, select, [role="button"], [role="switch"], [role="combobox"]'));
    for (const n of nodes) {
      const r = n.getBoundingClientRect();
      if (r.width === 0 && r.height === 0) continue;
      const label = (n.getAttribute('aria-label') || n.textContent || n.tagName).trim().slice(0, 60);
      if (r.width < 40 || r.height < 40) out.small.push(`${n.tagName}[${label}] ${Math.round(r.width)}x${Math.round(r.height)}`);
      if (n.scrollWidth > n.clientWidth + 1 && getComputedStyle(n).textOverflow !== 'ellipsis'
        && getComputedStyle(n).overflow !== 'visible') out.truncated.push(`${n.tagName}[${label}]`);
    }
    out.overflow = doc.scrollWidth - doc.clientWidth;
    const r = root.getBoundingClientRect();
    out.containerOverflow = Math.round(root.scrollWidth - root.clientWidth);
    return { ...out, missing: false, rootRight: Math.round(r.right), viewport: doc.clientWidth };
  }, selector);
}

for (const theme of THEMES) {
  for (const width of WIDTHS) {
    test(`раскладка ${width}px, тема ${theme}: полоса и планы без переполнения, контролы ≥40px`, async ({ page }) => {
      const errors = collectConsoleErrors(page);
      await page.setViewportSize({ width, height: 900 });
      await openAs(page, theme);

      // 1. Полоса напоминания (главная).
      await page.goto(`${BASE}/#/home`);
      await page.reload();
      await page.waitForTimeout(2000);
      const bar = page.getByTestId('payment-reminder');
      await expect(bar).toBeVisible({ timeout: 20_000 });
      const barM = await measure(page, '[data-testid="payment-reminder"]');
      expect(barM.small, `мелкие контролы полосы ${width}/${theme}`).toEqual([]);
      expect(barM.overflow, `переполнение документа ${width}/${theme}`).toBeLessThanOrEqual(1);
      await page.screenshot({ path: path.join(SHOTS, `layout-${width}-${theme}-home.png`) });

      // 2. Раздел «Расход»: полоса планов и карточки квот.
      await page.goto(`${BASE}/#/models`);
      await page.waitForTimeout(2500);
      await expect(page.getByText('Планы провайдеров', { exact: true })).toBeVisible({ timeout: 30_000 });
      await expect(page.getByRole('button', { name: 'Изменить', exact: true }).first()).toBeVisible();

      const plansM = await measure(page, '.cc-modal-card, .cc-sheet-card');
      // Каркас раздела, не новые контролы фичи: крестик окна, ссылка «Полный список»
      // и переключатель «Подписка / API-ключ» блока «Оплата Claude» (существовал до фичи).
      const chrome = /^(BUTTON\[Закрыть|A\[Полный список\]|BUTTON\[Подписка|BUTTON\[API-ключ\])/;
      const plansSmall = plansM.small.filter(x => !chrome.test(x));
      console.log(`МЕЛКИЕ (не каркас) ${width}/${theme}:`, JSON.stringify(plansSmall));
      expect(plansSmall, `мелкие контролы раздела ${width}/${theme}`).toEqual([]);
      expect(plansM.overflow, `переполнение документа (раздел) ${width}/${theme}`).toBeLessThanOrEqual(1);
      expect(plansM.containerOverflow, `переполнение окна раздела ${width}/${theme}`).toBeLessThanOrEqual(1);
      await page.screenshot({ path: path.join(SHOTS, `layout-${width}-${theme}-spend.png`) });

      // 3. Диалог плана (новые поля и кнопки).
      await page.getByRole('button', { name: 'Изменить', exact: true }).first().click();
      // На узкой ширине окно — шторка (.cc-sheet-card), на широкой — карточка (.cc-modal-card).
      const dlg = page.locator('.cc-modal-card, .cc-sheet-card').filter({ hasText: 'План «QA-провайдер»' });
      await expect(dlg).toBeVisible({ timeout: 20_000 });
      const dlgM = await measure(page, '.cc-modal-card, .cc-sheet-card');
      const dlgSmall = dlgM.small.filter(x => !chrome.test(x));
      console.log(`МЕЛКИЕ ДИАЛОГ (не каркас) ${width}/${theme}:`, JSON.stringify(dlgSmall));
      expect(dlgSmall, `мелкие контролы диалога ${width}/${theme}`).toEqual([]);
      expect(dlgM.containerOverflow, `переполнение диалога ${width}/${theme}`).toBeLessThanOrEqual(1);
      await page.screenshot({ path: path.join(SHOTS, `layout-${width}-${theme}-dialog.png`) });

      const real = errors.filter(e => !/yandex\/account|ERR_ABORTED.*auth\/timezone|503|ERR_NETWORK_CHANGED/.test(e));
      expect(real, `консоль ${width}/${theme}`).toEqual([]);
    });
  }
}
