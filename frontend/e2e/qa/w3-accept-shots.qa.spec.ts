// QA-3 · скриншоты приёмки волны 3 (в .cc-attachments/, вне репозитория).
// Сценарии: список 1280 и 360 (до/после «Показать ещё»), пустой архив,
// открытый тяжёлый чат, проба A3 в двух состояниях (без якоря / с якорем).

import { test, type APIRequestContext, type Browser, type BrowserContext } from '@playwright/test';
import { api, login, type Api } from './helpers';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const SHOTS = resolve(HERE, '../../../.cc-attachments/w3-qa-20261202');
const BASE_URL = (process.env.PLAYWRIGHT_BASE_URL || 'http://localhost:5000').replace(/\/+$/, '');
const DATA_DIR = process.env.W3_DATA_DIR || '/srv/ccs/w3-synth';
const A3_CHAT = 'cdb0ab6d-147f-2629-7df0-5934c89bba88';
const A3_CSID = 'd7e018cc-a676-b0ed-dcf2-08c1d7308b25';
const HEAVY_CSID = '3fcb4b70-f79a-7ffc-e71b-9592244ececa';
const TERMINAL = new Set(['result', 'error', 'interrupted']);
let request: APIRequestContext;
let token = '';
let client: Api;
let projectId = '';
let userId = '';
let sessions: Array<{ id: string; claudeSessionId: string }> = [];

async function ctx(browser: Browser, width: number, extra?: Record<string, string>): Promise<BrowserContext> {
  const context = await browser.newContext({ viewport: { width, height: width === 360 ? 780 : 900 } });
  await context.route('**/*', (route) => route.request().url().startsWith(BASE_URL) ? route.continue() : route.abort());
  await context.addInitScript(([tk, uid, pid, ex]) => {
    localStorage.setItem('cc_token', tk as string);
    localStorage.setItem('cc_user_id', uid as string);
    localStorage.setItem('cc_chats_read_since', '1000000000000');
    localStorage.removeItem('cc_chat_filters:' + pid);
    for (const [k, v] of Object.entries(ex as Record<string, string>)) localStorage.setItem(k, v);
  }, [token, userId, projectId, extra ?? {}] as [string, string, string, Record<string, string>]);
  return context;
}

test.beforeAll(async ({ playwright }) => {
  request = await playwright.request.newContext({ baseURL: BASE_URL });
  token = await login(request);
  client = api(request, token);
  userId = JSON.parse(Buffer.from(token.split('.')[1], 'base64').toString()).sub as string;
  const projects = await client.get<Array<{ id: string; sessionCount?: number }>>('/api/projects');
  projectId = (projects.find((x) => (x.sessionCount ?? 0) === 215) ?? projects[0])!.id;
  sessions = await client.get(`/api/projects/${projectId}/sessions`);
  mkdirSync(SHOTS, { recursive: true });
});
test.afterAll(async () => { await request?.dispose(); });

test('список 1280 и 360', async ({ browser }) => {
  test.setTimeout(180_000);
  for (const width of [1280, 360]) {
    const context = await ctx(browser, width);
    const page = await context.newPage();
    await page.goto(`${BASE_URL}/#/project/${projectId}`);
    await page.waitForFunction(() => document.querySelectorAll('.cc-card-shadow').length >= 40, undefined, { timeout: 60_000 });
    await page.waitForTimeout(600);
    await page.screenshot({ path: join(SHOTS, `list-${width}.png`) });
    await page.getByRole('button', { name: /^Показать ещё/ }).click();
    await page.waitForTimeout(650);
    await page.screenshot({ path: join(SHOTS, `list-${width}-more.png`) });
    await context.close();
  }

  // Пустой архив (режим архивных снимка пуст).
  const context = await ctx(browser, 1280, { [`cc_chat_filters:${projectId}`]: JSON.stringify({ groupBy: 'days', archivedOnly: true }) });
  const page = await context.newPage();
  await page.goto(`${BASE_URL}/#/project/${projectId}`);
  await page.waitForTimeout(2500);
  await page.screenshot({ path: join(SHOTS, 'archive-empty-1280.png') });
  await context.close();
});

test('тяжёлый чат', async ({ browser }) => {
  test.setTimeout(180_000);
  const s = sessions.find((x) => x.claudeSessionId === HEAVY_CSID)!;
  const context = await ctx(browser, 1280);
  const page = await context.newPage();
  await page.goto(`${BASE_URL}/#/project/${projectId}`);
  await page.waitForFunction(() => document.querySelectorAll('.cc-card-shadow').length > 0, undefined, { timeout: 60_000 });
  await page.goto(`${BASE_URL}/#/project/${projectId}/chat/${s.id}`);
  await page.waitForFunction(() => ((document.querySelector('[data-testid="chat-panel"]') as HTMLElement | null)?.innerText || '').length > 300, undefined, { timeout: 120_000 });
  await page.waitForTimeout(1200);
  await page.screenshot({ path: join(SHOTS, 'heavy-chat-1280.png') });
  await context.close();
});

test('проба A3: без якоря и с якорем', async ({ browser }) => {
  test.setTimeout(300_000);
  const path = join(DATA_DIR, 'sessions', A3_CSID, 'history.json');
  const original = readFileSync(path);
  const all = JSON.parse(original.toString('utf8')) as any[];
  const crafted = all.filter((r) => !TERMINAL.has(String(r?.kind))).slice(0, 130);
  writeFileSync(path, JSON.stringify(crafted));
  const context = await ctx(browser, 1280);
  try {
    const page = await context.newPage();
    await page.goto(`${BASE_URL}/#/project/${projectId}/chat/${A3_CHAT}`);
    await page.waitForFunction(() => ((document.querySelector('[data-testid="chat-panel"]') as HTMLElement | null)?.innerText || '').length > 200, undefined, { timeout: 120_000 });
    await page.waitForTimeout(800);
    await page.screenshot({ path: join(SHOTS, 'a3-no-anchor-1280.png') });
    // Контрол без якоря скрыт — фиксируем отсутствие кнопки.
    const absent = await page.getByRole('button', { name: /^Показать предыдущие/ }).count();
    console.log(`A3 без якоря: кнопок «Показать предыдущие» = ${absent}`);

    const resultRecord = all.find((r) => String(r?.kind) === 'result');
    writeFileSync(path, JSON.stringify([...crafted, { ...resultRecord, timestamp: Date.now() }]));
    await context.setOffline(true);
    await page.waitForTimeout(70_000);
    await context.setOffline(false);
    for (let i = 0; i < 40; i++) {
      await page.evaluate(() => { window.dispatchEvent(new Event('online')); document.dispatchEvent(new Event('visibilitychange')); }).catch(() => {});
      if (await page.getByRole('button', { name: /^Показать предыдущие/ }).count() > 0) break;
      await page.waitForTimeout(2000);
    }
    await page.waitForTimeout(500);
    await page.screenshot({ path: join(SHOTS, 'a3-with-anchor-1280.png') });
  } finally {
    await context.close();
    writeFileSync(path, original);
  }
});
