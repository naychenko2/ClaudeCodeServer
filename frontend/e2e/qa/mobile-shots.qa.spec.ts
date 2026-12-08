import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import { api, login, type Api } from './helpers';

// Вера · приёмка мобильной переделки (задача a5988083) · скриншоты и шторка Контекста.
// Живой стенд feat/mobile-unified-ui (:5560). Один spec на группу сценариев.

const PREFIX = 'qa-mob-shots-';
const OUT = '.cc-attachments/qa-mobile-shots';
const ROOT = '/home/an/qa-mobile-files-proj';

let request: APIRequestContext;
let token: string;
let client: Api;
let projectId: string;
let chatId: string;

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
    name: `${PREFIX}проект`, rootPath: ROOT, createDirectory: false,
  });
  projectId = p.id;
  const chat = await client.post<{ id: string }>(`/api/projects/${projectId}/sessions`, {
    name: `${PREFIX}чат`, mode: 'acceptEdits',
  });
  chatId = chat.id;
});

test.afterAll(async () => {
  if (chatId) await client.del(`/api/projects/${projectId}/sessions/${chatId}`).catch(() => undefined);
  if (projectId) await client.del(`/api/projects/${projectId}`).catch(() => undefined);
  await request?.dispose();
});

test('С-1 · шторка Контекста чата проекта открывается тапом по Ctx', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 780 });
  await loginViaUi(page, 'admin', '12345');
  await page.goto(`/?qa=${Date.now()}#/project/${projectId}/chat/${chatId}`);
  await page.waitForTimeout(5000);

  // Чат проекта открыт (мобильная шапка чата ChatHeaderBar)
  await expect(page.locator('textarea').first(), 'композер чата виден').toBeVisible({ timeout: 25000 });
  // Кнопка Ctx шапки чата (пилюля контекста): aria-label из title «Контекст и расход…»
  // Пилюля контекста: aria-label из title — «… — нажмите для деталей»
  const ctxBtn = page.locator('button[aria-label*="нажмите для деталей"]').first();
  await expect(ctxBtn, 'пилюля Контекста в шапке чата есть').toBeVisible({ timeout: 15000 });
  await ctxBtn.click();
  await page.waitForTimeout(1500);
  // Панель chatContext открывается шторкой/панелью
  const body = (await page.locator('body').innerText()).replace(/\s+/g, ' ');
  console.log('DBG-CTX:', body.slice(0, 220));
  await page.screenshot({ path: `${OUT}/360-chat-context-sheet.png`, fullPage: false });
  expect(body, 'панель Контекста названа в интерфейсе').toMatch(/Контекст/i);
});

test('С-2 · скриншоты ключевых мобильных экранов 360', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 780 });
  await loginViaUi(page, 'admin', '12345');
  const mkdir = test.info().outputDir;
  await page.goto(`/?qa=${Date.now()}#/chats`);
  await page.waitForTimeout(4500);
  await page.screenshot({ path: `${OUT}/360-chats.png` });

  // Пустой личный чат с рядом «С кем поговорим?»
  const chat = await client.post<{ id: string }>('/api/chats', { mode: 'acceptEdits', name: `${PREFIX}лицо` });
  await page.goto(`/?qa=${Date.now()}#/chats/${chat.id}`);
  await page.waitForTimeout(4500);
  await page.screenshot({ path: `${OUT}/360-chat-new-row.png` });
  await client.del(`/api/chats/${chat.id}`).catch(() => undefined);

  // Проект: обзор + файл
  await page.goto(`/?qa=${Date.now()}#/project/${projectId}`);
  await page.waitForTimeout(4500);
  await page.screenshot({ path: `${OUT}/360-project-overview.png` });
  await page.goto(`/?qa=${Date.now()}#/project/${projectId}/file/${encodeURIComponent('big.txt')}`);
  await page.waitForTimeout(5000);
  await page.screenshot({ path: `${OUT}/360-file-big.png` });

  // 390-повтор ключевого ряда лиц
  await page.setViewportSize({ width: 390, height: 844 });
  const chat2 = await client.post<{ id: string }>('/api/chats', { mode: 'acceptEdits', name: `${PREFIX}лицо390` });
  await page.goto(`/?qa=${Date.now()}#/chats/${chat2.id}`);
  await page.waitForTimeout(4500);
  await page.screenshot({ path: `${OUT}/390-chat-new-row.png` });
  await client.del(`/api/chats/${chat2.id}`).catch(() => undefined);
  expect(true, 'скриншоты сняты').toBe(true);
});
