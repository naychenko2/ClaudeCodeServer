import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { api, login, type Api } from './helpers';

// Временный разведочный спек: как выглядит панель «Контекст» и «Чем» у сцены SANA (QA-3).
const PROJECT_NAME = 'SANA QA';
const OUT = '/home/an/Sources/ClaudeCodeServer/.cc-attachments/sana25-live';
const TEXT = 'лиса бежит по заснеженному полю';

let request: APIRequestContext;
let token: string;
let client: Api;
let projectId: string;
let sessionId: string;
let sceneId: string;
const t0 = () => `${((Date.now() - start) / 1000).toFixed(1)}s`;
const start = Date.now();

const vidBase = () => `/api/projects/${projectId}/video-editor`;
const sessVid = () => `${vidBase()}/sessions/${sessionId}`;

async function withTimeout<T>(p: Promise<T>, ms: number, tag: string): Promise<T | string> {
  let timer: NodeJS.Timeout | undefined;
  const to = new Promise<string>(r => { timer = setTimeout(() => r(`TIMEOUT ${ms}ms`), ms); });
  const res = await Promise.race([p.then(v => v as T), to]).catch(e => `ERR ${String(e)}`);
  if (timer) clearTimeout(timer);
  console.log(`[PROBE ${t0()}] ${tag} → ${JSON.stringify(res)}`);
  return res as T | string;
}

test.skip(!process.env.E2E_PASS, 'нужен E2E_PASS');

test.beforeAll(async ({ playwright, baseURL }) => {
  request = await playwright.request.newContext({ baseURL });
  token = await login(request);
  client = api(request, token);
  const projects = await client.get<Array<{ id: string; name: string }>>('/api/projects');
  projectId = projects.find(p => p.name === PROJECT_NAME)!.id;
  const s = await client.post<{ id: string }>(`/api/projects/${projectId}/sessions`, { name: `qa-sana25probe-${Date.now()}` });
  sessionId = s.id;
  const st = await client.get<any>(`${sessVid()}/scenes`);
  const created = await client.post<any>(`${sessVid()}/scenes`, { revision: st.revision, name: 'Сцена probe' });
  sceneId = created.scenes[created.scenes.length - 1].sceneId;
  const cur = (await client.get<any>(`${sessVid()}/scenes`)).scenes.find((x: any) => x.sceneId === sceneId);
  await client.put(`${sessVid()}/scenes/${sceneId}/settings`, {
    revision: (await client.get<any>(`${sessVid()}/scenes`)).revision,
    settings: { ...cur.settings, provider: 'local', model: 'sana-video-2.5', text: TEXT, durationSec: 5, aspect: '16:9', sound: true, count: 1 },
  });
});

test.afterAll(async () => {
  try { await client.del(`/api/projects/${projectId}/sessions/${sessionId}`); } catch { /* */ }
  await request?.dispose();
});

test('разведка панели', async ({ page }) => {
  test.setTimeout(180_000);
  page.setDefaultTimeout(15_000);
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.addInitScript(t => localStorage.setItem('cc_token', t as string), token);
  await withTimeout(page.goto(`/#/project/${projectId}/chat/${sessionId}`).then(() => 'goto ok'), 60_000, 'goto');
  await withTimeout(page.locator('[data-context-row]').waitFor({ state: 'visible' }).then(() => 'row visible'), 45_000, 'row');
  await page.waitForTimeout(1500);
  fs.mkdirSync(OUT, { recursive: true });
  await withTimeout(page.screenshot({ path: path.join(OUT, 'probe-01-chat.png') }).then(() => 'shot ok'), 20_000, 'screenshot');
  await withTimeout(page.evaluate(() => ({ url: location.href, chips: document.querySelectorAll('[data-action-chip]').length, shoot: document.querySelectorAll('[data-action-chip="shoot"]').length, row: document.querySelector('[data-context-row]')?.textContent?.slice(0, 120) ?? null })), 15_000, 'evaluate');
  await withTimeout(page.locator('[data-action-chip="shoot"]').count(), 15_000, 'count');
  // Клик по чипу через Playwright
  await withTimeout(page.locator('[data-action-chip="shoot"]').click().then(() => 'click ok'), 20_000, 'chip click');
  await page.waitForTimeout(1200);
  await withTimeout(page.evaluate(() => ({ checked: document.querySelector('[data-action-chip="shoot"]')?.getAttribute('aria-checked'), exec: document.querySelectorAll('[data-ctx-exec]').length, by: document.querySelector('[data-ctx-section="by"]')?.textContent?.slice(0, 160) ?? null })), 15_000, 'state after chip');
  // Панель: открыть по основному чипу
  const panelVisible = await page.locator('[data-context-panel]').isVisible().catch(() => false);
  console.log(`[PROBE ${t0()}] panel visible=${panelVisible}`);
  if (!panelVisible) {
    await withTimeout(page.locator('[data-context-row] [data-chip="primary"]').click().then(() => 'primary click ok'), 20_000, 'primary click');
    await page.waitForTimeout(1200);
  }
  await withTimeout(page.evaluate(() => ({ panel: !!document.querySelector('[data-context-panel]'), exec: document.querySelectorAll('[data-ctx-exec]').length, execBtns: document.querySelectorAll('[data-ctx-exec] button').length, by: document.querySelector('[data-ctx-section="by"]')?.textContent?.slice(0, 200) ?? null })), 15_000, 'panel state');
  await withTimeout(page.screenshot({ path: path.join(OUT, 'probe-02-panel.png') }).then(() => 'shot ok'), 20_000, 'screenshot2');
  await withTimeout(page.locator('[data-ctx-exec] button').first().click().then(() => 'exec click ok'), 20_000, 'exec click');
  await page.waitForTimeout(800);
  await withTimeout(page.evaluate(() => ({
    groups: [...document.querySelectorAll('[role="radiogroup"]')].map(g => ({ label: g.getAttribute('aria-label'), text: g.textContent?.slice(0, 60) })),
    radios: [...document.querySelectorAll('[role="radio"]')].map(r => (r.textContent ?? '').slice(0, 50)),
  })), 15_000, 'list');
  await withTimeout(page.screenshot({ path: path.join(OUT, 'probe-03-list.png') }).then(() => 'shot ok'), 20_000, 'screenshot3');
  const sanaRadio = page.getByRole('radio', { name: /SANA-Video 2\.5/ });
  await withTimeout(sanaRadio.click().then(() => 'sana click ok'), 15_000, 'sana click');
  await withTimeout(client.get<any>(`${sessVid()}/scenes`).then(st => st.scenes.find((x: any) => x.sceneId === sceneId)?.settings?.model), 15_000, 'model after click');
});
