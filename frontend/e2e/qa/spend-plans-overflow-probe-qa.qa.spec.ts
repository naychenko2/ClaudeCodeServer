// QA · Вера · разбор находок ui_probe по разделу «Расход» (переполнение 668/664,
// «обрезанный» текст 33×1). Спека-диагностика: что это за узлы и чья это вина —
// каркас фичи или новая полоса планов.

import { test, expect, type APIRequestContext, type Page } from '@playwright/test';

const BASE = process.env.PLAYWRIGHT_BASE_URL || 'http://127.0.0.1:5500';
const USER = process.env.E2E_USER || 'admin';
const PASS = process.env.E2E_PASS || '12345';

let request: APIRequestContext;
let token: string;

test.setTimeout(180_000);
test.describe.configure({ mode: 'serial' });

test.beforeAll(async ({ playwright, baseURL }) => {
  request = await playwright.request.newContext({ baseURL });
  const r = await request.post('/api/auth/login', { data: { username: USER, password: PASS } });
  expect(r.ok()).toBeTruthy();
  token = (await r.json()).token as string;
});

test.afterAll(async () => { await request?.dispose(); });

async function openSpend(page: Page) {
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
  await page.waitForTimeout(3000);
}

test('диагностика: что даёт переполнение 668/664 и «обрезанный» узел 33×1', async ({ page }) => {
  await openSpend(page);

  const info = await page.evaluate(() => {
    const content = document.querySelector('.cc-modal-content') as HTMLElement | null;
    if (!content) return { missing: true };
    const kids = Array.from(content.children) as HTMLElement[];
    const out = kids.map((k, i) => ({
      i,
      scrollWidth: k.scrollWidth,
      clientWidth: k.clientWidth,
      overflowX: getComputedStyle(k).overflowX,
      text: (k.textContent || '').trim().slice(0, 80),
      childOverflows: Array.from(k.querySelectorAll('*')).filter(c => c.scrollWidth > c.clientWidth + 1)
        .map(c => ({
          tag: c.tagName,
          cls: c.className?.toString?.().slice(0, 40),
          sw: c.scrollWidth, cw: c.clientWidth,
          overflowX: getComputedStyle(c).overflowX,
          text: (c.textContent || '').trim().slice(0, 50),
        })).slice(0, 8),
    }));
    // Узел 33×1 — кандидат «скрытый текст для озвучки» (clipPath inset(50%)).
    const clipped = Array.from(document.querySelectorAll('*')).filter(c => {
      const r = c.getBoundingClientRect();
      return r.width <= 2 && r.height <= 2 && (c.textContent || '').trim().length > 0;
    }).map(c => ({
      tag: c.tagName, cls: c.className?.toString?.().slice(0, 40),
      clipPath: getComputedStyle(c).clipPath,
      position: getComputedStyle(c).position,
      overflow: getComputedStyle(c).overflow,
      text: (c.textContent || '').trim().slice(0, 120),
    }));
    // Кто выходит за правую/левую границу содержимого модалки.
    const cRect = content.getBoundingClientRect();
    const spills = Array.from(content.querySelectorAll('*')).map(el => {
      const r = el.getBoundingClientRect();
      return { el, right: r.right, left: r.left, w: r.width };
    }).filter(x => x.right > cRect.right + 0.5 || x.left < cRect.left - 0.5)
      .map(x => ({
        tag: x.el.tagName,
        cls: x.el.className?.toString?.().slice(0, 40),
        src: x.el.getAttribute('data-cc-src'),
        right: Math.round(x.right), left: Math.round(x.left), w: Math.round(x.w),
        contentRight: Math.round(cRect.right), contentLeft: Math.round(cRect.left),
        position: getComputedStyle(x.el).position,
        text: (x.el.textContent || '').trim().slice(0, 40),
      }));
    return { missing: false, kids: out, clipped: clipped.length, spills };
  });
  console.log('МОДАЛКА:', JSON.stringify(info, null, 1));
});
