import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { api, collectConsoleErrors, login, type Api } from './helpers';

// QA-4, фаза Б, пункт 6 (рабочий comfyui-h3 :8188): UI-часть — «Снять» серая при кадре A,
// «Авто» не берёт SANA, консоль без pageerror. Без съёмок (запусков на GPU 0).

const PROJECT_NAME = 'SANA QA';
const PREFIX = 'qa4p6-';
const SANA = 'sana-video-2.5';
const TEXT = 'зимнее поле, лиса';
const REFUSAL = 'SANA-Video 2.5 снимает только по тексту: уберите кадры A и B или выберите другую модель';

let request: APIRequestContext;
let token: string;
let client: Api;
let projectId: string;
let projectRoot: string;
let sessionId: string;
let sceneId: string;

const vidBase = () => `/api/projects/${projectId}/video-editor`;
const sessVid = () => `${vidBase()}/sessions/${sessionId}`;
const ctxBase = () => `/api/chats/${sessionId}/context`;
const scenesState = () => client.get<any>(`${sessVid()}/scenes`);
const ctxState = () => client.get<any>(ctxBase());

async function openChat(page: Page) {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.addInitScript(t => localStorage.setItem('cc_token', t as string), token);
  const open = async () => {
    await page.goto(`/#/project/${projectId}/chat/${sessionId}`);
    await page.locator('[data-context-row]').waitFor({ state: 'visible', timeout: 45_000 });
    await expect(page.locator('[data-context-row] [data-chip="primary"]')).toBeVisible({ timeout: 25_000 });
  };
  await open().catch(() => open());
  await page.waitForTimeout(700);
}
const chip = (page: Page) => page.locator('[data-action-chip="shoot"]');

test.describe.configure({ mode: 'serial' });
test.skip(!process.env.E2E_PASS, 'нужен E2E_PASS с паролем стенда :5691');

test.beforeAll(async ({ playwright, baseURL }) => {
  request = await playwright.request.newContext({ baseURL });
  token = await login(request);
  client = api(request, token);
  const projects = await client.get<Array<{ id: string; name: string; rootPath: string }>>('/api/projects');
  const project = projects.find(p => p.name === PROJECT_NAME)!;
  projectId = project.id;
  projectRoot = project.rootPath;
  const stamp = Date.now();
  const session = await client.post<{ id: string }>(`/api/projects/${projectId}/sessions`, { name: `${PREFIX}chat-${stamp}` });
  sessionId = session.id;
  const st = await scenesState();
  const created = await client.post<any>(`${sessVid()}/scenes`, { revision: st.revision, name: `${PREFIX}scene-${stamp}` });
  sceneId = created.scenes[created.scenes.length - 1].sceneId;
  const cur = (await scenesState()).scenes.find((s: any) => s.sceneId === sceneId);
  await client.put<any>(`${sessVid()}/scenes/${sceneId}/settings`,
    { revision: (await scenesState()).revision, settings: { ...cur.settings, provider: 'local', model: SANA, text: TEXT, durationSec: 5, aspect: '16:9', sound: true, count: 1, frameA: null, frameB: null } });
});

test.afterAll(async () => {
  try { if (sessionId) await client.del(`/api/projects/${projectId}/sessions/${sessionId}`); } catch { /* best-effort */ }
  await request?.dispose();
});

test('п.6 UI: серая «Снять» с кадром A, «Авто» не SANA, pageerror 0', async ({ page }) => {
  test.setTimeout(180_000);
  page.setDefaultTimeout(20_000);
  const errors = collectConsoleErrors(page, { withUrls: true });
  const log: string[] = [];
  const note = (s: string) => { log.push(s); console.log(`[QA] ${s}`); };

  // без кадров — «Снять» не серая
  await openChat(page);
  let c = chip(page);
  await expect(c).toBeVisible({ timeout: 20_000 });
  note(`без кадров: gray=${(await c.getAttribute('data-gray')) !== null}, title=${JSON.stringify(await c.getAttribute('title'))}`);
  expect((await c.getAttribute('data-gray')) !== null, 'без кадров «Снять» активна').toBe(false);

  // кадр A как референс контекста → «Снять» серая, причина про текст
  const frameA = `video/кадры/${PREFIX}${Date.now()}-A.png`;
  fs.mkdirSync(path.join(projectRoot, 'video/кадры'), { recursive: true });
  fs.writeFileSync(path.join(projectRoot, frameA), Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64'));
  try {
    const ctx = await ctxState();
    await client.post<any>(`${ctxBase()}/refs`, { kind: 'project-file', ref: { path: frameA }, role: 'frame-a', revision: ctx.revision });
    await openChat(page);
    c = chip(page);
    await expect(c).toHaveAttribute('data-gray', /.*/, { timeout: 15_000 });
    const title = (await c.getAttribute('title')) ?? '';
    note(`кадр A: gray=${(await c.getAttribute('data-gray')) !== null}, title=${JSON.stringify(title)}`);
    expect(title, 'причина дословно про текст').toContain(REFUSAL);
  } finally {
    const ctx = await ctxState();
    for (const ref of ctx.refs ?? []) if (ref.role === 'frame-a' || ref.role === 'frame-b') await client.del(`${ctxBase()}/refs/${ref.id}?revision=${ctx.revision}`);
    try { fs.rmSync(path.join(projectRoot, frameA), { force: true }); } catch { /* best-effort */ }
  }

  // «Авто»: quote (провайдер/модель пустые) не даёт SANA
  const st = await scenesState();
  const autoCreated = await client.post<any>(`${sessVid()}/scenes`, { revision: st.revision, name: 'Авто p6' });
  const autoId = autoCreated.scenes[autoCreated.scenes.length - 1].sceneId;
  const autoCur = (await scenesState()).scenes.find((s: any) => s.sceneId === autoId);
  await client.put<any>(`${sessVid()}/scenes/${autoId}/settings`, { revision: (await scenesState()).revision, settings: { ...autoCur.settings, provider: null, model: null, text: TEXT, durationSec: 5, aspect: '16:9', sound: true, count: 1, frameA: null, frameB: null } });
  const quote = await client.post<any>(`${vidBase()}/quote`, { sessionId, sceneId: autoId, count: 1, durationSec: 5, aspect: '16:9', sound: true });
  note(`«Авто» quote → model=${quote?.model} provider=${quote?.provider}`);
  expect(quote?.model, '«Авто» не выбрал SANA').not.toBe(SANA);

  const hard = errors.filter(e => e.startsWith('[pageerror]'));
  note(`ошибки консоли (${errors.length}): ${JSON.stringify(errors)}`);
  expect(hard, 'нет pageerror').toEqual([]);
  console.log(`[QA] ИТОГ:\n${log.join('\n')}`);
});
