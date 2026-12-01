import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { api, collectConsoleErrors, login, seed, type Api } from './helpers';

// Вера · тёмная тема: снимки ключевых экранов (без чувствительных данных) + кнопка «Стоп».
//
// Тёмная тема включается ключом localStorage 'theme-mode' (frontend/src/lib/themeMode.ts).
// Снимки: страница фичи (360 и 1280), чат (1280), лента (360) — синтетические данные.

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '../../..');
const OUT = path.join(REPO, '.cc-attachments/qa-chat-fixes-final');
const PREFIX = 'qa-cf-d-';
const MOCK_MODEL = 'qa-mock-model';

const DESKTOP = { width: 1280, height: 900 };
const MOBILE360 = { width: 360, height: 780 };

let request: APIRequestContext;
let token: string;
let client: Api;
let seeded: ReturnType<typeof seed>;
let projectId: string;
let chatId: string;
let featureId: string;

test.describe.configure({ mode: 'serial' });

test.beforeAll(async ({ playwright, baseURL }) => {
  request = await playwright.request.newContext({ baseURL });
  // Токен — только из логина (E2E_USER/E2E_PASS): временный токен из файла стенда не переносим.
  token = await login(request);
  client = api(request, token);
  seeded = seed(client);
  mkdirSync(OUT, { recursive: true });

  const stamp = Date.now();
  const rootPath = `/tmp/${PREFIX}p-${stamp}`;
  const project = await seeded.project(`${PREFIX}p-${stamp}`, rootPath);
  projectId = project.id;

  const chat = await client.post<{ id: string }>(`/api/projects/${projectId}/sessions`, {
    name: `${PREFIX}чат`, model: MOCK_MODEL,
  });
  chatId = chat.id;

  const epic = await client.post<{ id: string; title: string }>(`/api/projects/${projectId}/tasks`, {
    title: `${PREFIX}фича (тёмная тема)`, role: 'feature',
  });
  featureId = epic.id;
  const step = await client.post<{ id: string }>(`/api/projects/${projectId}/tasks`, {
    title: `${PREFIX}шаг`, role: 'step', featureId, stepRef: 'S1', assignee: 'claude',
  });
  await client.post(`/api/tasks/${featureId}/workflow/confirm`, { templateId: 'builtin-full-cycle' });
  await client.post(`/api/tasks/${step.id}/execute`, {});
  await client.put(`/api/tasks/features/${featureId}/note`, {
    text: 'Голос фичи для тёмной темы',
    featureEstimate: { remaining: ['шаг 1'], etaMinutes: 90, why: 'оценка' },
  });
});

test.afterAll(async () => {
  await seeded?.cleanup();
  await request?.dispose();
});

async function openDark(page: Page, vp: { width: number; height: number }, hash: string) {
  await page.setViewportSize(vp);
  await page.addInitScript(([tk, mode]) => {
    localStorage.setItem('cc_token', tk as string);
    localStorage.setItem('theme-mode', mode as string);
  }, [token, 'dark']);
  await page.goto(hash);
  await page.waitForTimeout(4000);
}

test('тёмная тема: страница фичи на 1280 и 360', async ({ page }) => {
  const errors = collectConsoleErrors(page);
  await openDark(page, DESKTOP, `/#/project/${projectId}/feature/${featureId}`);
  await page.locator('[data-testid="feature-page-hero-title"]').waitFor({ state: 'visible', timeout: 60_000 });
  await page.waitForTimeout(1500);
  const theme = await page.evaluate(() => document.documentElement.getAttribute('data-theme') ?? document.body.className);
  console.log('тема страницы фичи:', JSON.stringify(theme));
  await page.screenshot({ path: path.join(OUT, '30-dark-feature-1280.png') });

  await openDark(page, MOBILE360, `/#/project/${projectId}/feature/${featureId}`);
  await page.locator('[data-testid="feature-page-hero-title"]').waitFor({ state: 'visible', timeout: 60_000 });
  await page.waitForTimeout(1500);
  await page.screenshot({ path: path.join(OUT, '31-dark-feature-360.png') });

  expect(errors.filter(e => !/net::ERR_|Failed to load resource/.test(e)), 'в консоли нет ошибок приложения').toEqual([]);
});

test('тёмная тема: чат на 1280', async ({ page }) => {
  const errors = collectConsoleErrors(page);
  await openDark(page, DESKTOP, `/#/project/${projectId}/chat/${chatId}`);
  await page.waitForTimeout(2500);
  await page.screenshot({ path: path.join(OUT, '32-dark-chat-1280.png') });
  await openDark(page, MOBILE360, `/#/project/${projectId}/chat/${chatId}`);
  await page.waitForTimeout(2500);
  await page.screenshot({ path: path.join(OUT, '33-dark-chat-360.png') });
  expect(errors.filter(e => !/net::ERR_|Failed to load resource/.test(e)), 'в консоли нет ошибок приложения').toEqual([]);
});
