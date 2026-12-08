import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import { api, login, type Api } from './helpers';

// Вера · приёмка мобильной переделки (задача a5988083) · блок «Регрессия десктопа 1280».
// Живой стенд feat/mobile-unified-ui (:5560).
//
//   Д-1 — на 1280 поля логина 50 px (десктопная ветка IconField), мобильные ветки
//         не включаются: мобильного таббара «Разделы» нет;
//   Д-2 — на 1280 мобильная шторка меню аватара не рисуется: меню — дропдаун (без cc-overlay
//         MobileSheet); экран питания открывается (контроль уже в mobile-power-remote П-5);
//   Д-3 — на 360 таббар «Разделы» есть, высота 64 (TB.tabbarMobile).

const PREFIX = 'qa-mob-dreg-';

let request: APIRequestContext;
let token: string;
let client: Api;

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
    await page.locator('input[placeholder="Пароль"]') .first().fill(password);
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
});

test.afterAll(async () => {
  await request?.dispose();
});

test('Д-1 · 1280: поля логина 50, мобильного таббара нет', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto('/#/home');
  await page.evaluate(() => { localStorage.clear(); sessionStorage.clear(); });
  await page.reload();
  await page.waitForTimeout(3000);
  const userInput = page.locator('input[placeholder="Имя пользователя"]').first();
  await expect(userInput, 'форма входа видна на 1280').toBeVisible({ timeout: 20000 });
  const box = await userInput.evaluate(el => {
    const field = el.closest('div[style]') as HTMLElement | null;
    const h = field ? field.getBoundingClientRect().height : el.getBoundingClientRect().height;
    return { h, tabbar: !!document.querySelector('nav[aria-label="Разделы"]') };
  });
  expect(box.h, 'десктопное поле логина 50 px').toBe(50);
  expect(box.tabbar, 'мобильного таббара на 1280 нет').toBe(false);
});

test('Д-2 · 1280: меню аватара — дропдаун, без мобильной шторки', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await loginViaUi(page, 'admin', '12345');
  await page.goto(`/?qa=${Date.now()}#/chats`);
  await page.waitForTimeout(4000);

  await page.locator('[role="button"][aria-label*="Меню пользователя"]').first().click({ timeout: 15000 });
  await page.waitForTimeout(1000);
  // Десктоп: нет мобильной шторки (cc-overlay MobileSheet), есть дропдаун-меню
  const sheetOverlay = await page.locator('div.cc-overlay').count();
  expect(sheetOverlay, 'мобильной шторки на 1280 нет').toBe(0);
  const body = (await page.locator('body').innerText()).replace(/\s+/g, ' ');
  expect(body, 'дропдаун-меню открылось: пункт смены пароля виден').toContain('Сменить пароль');
});

test('Д-3 · 360: мобильный таббар есть, высота 64', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 780 });
  await loginViaUi(page, 'admin', '12345');
  await page.goto(`/?qa=${Date.now()}#/chats`);
  await page.waitForTimeout(4000);
  const bar = page.locator('nav[aria-label="Разделы"]');
  await expect(bar, 'мобильный таббар на 360 есть').toBeVisible({ timeout: 15000 });
  const h = await bar.evaluate(el => el.getBoundingClientRect().height);
  // 64 (TB.tabbarMobile) + 1px borderTop: boxSizing content-box, полоса с кромкой
  expect(h, 'высота таббара 64 + 1px кромка').toBe(65);
});
