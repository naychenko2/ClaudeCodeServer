import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { api, collectConsoleErrors, login, type Api } from './helpers';

// SANA-Video 2.5 (QA-3, фаза А), пункт 5: отмена съёмки через редактор.
//
//   5а) отмена посреди съёмки (задание уже на :8191): статус «отменено», очередь :8191 пуста,
//       VRAM возвращается, стенд жив (/system_stats 200), затем повтор той же сцены снимает успешно;
//   5б) отмена до постановки задания (сразу после запуска, до появления задания в очереди ComfyUI).
//
//   PLAYWRIGHT_BASE_URL=http://127.0.0.1:5691 E2E_USER=admin E2E_PASS=<пароль стенда> \
//   npx playwright test --config=e2e/qa/playwright.config.ts e2e/qa/sana25-live-cancel.qa.spec.ts

const PROJECT_NAME = 'SANA QA';
const PREFIX = 'qa-sana25c-';
const OUT = '/home/an/Sources/ClaudeCodeServer/.cc-attachments/sana25-live';
const SANA = 'sana-video-2.5';
const TEXT = 'лиса бежит по заснеженному полю, зимний солнечный день';
const COMFY = 'http://127.0.0.1:18191';

let request: APIRequestContext;
let token: string;
let client: Api;
let projectId: string;
let sessionId: string;
let sceneId: string;

const vidBase = () => `/api/projects/${projectId}/video-editor`;
const sessVid = () => `${vidBase()}/sessions/${sessionId}`;
const ctxBase = () => `/api/chats/${sessionId}/context`;

const scenesState = () => client.get<any>(`${sessVid()}/scenes`);
const sceneOf = async () => (await scenesState()).scenes.find((s: any) => s.sceneId === sceneId);
const putSettings = async (patch: Record<string, unknown>) => {
  const st = await scenesState();
  const scene = st.scenes.find((s: any) => s.sceneId === sceneId);
  const settings = { ...scene.settings, ...patch };
  return client.put<any>(`${sessVid()}/scenes/${sceneId}/settings`, { revision: st.revision, settings });
};
const ctxState = () => client.get<any>(ctxBase());
const clearRefs = async () => {
  let c = await ctxState();
  for (const ref of c.refs ?? []) {
    if (ref.role === 'frame-a' || ref.role === 'frame-b') {
      await client.del(`${ctxBase()}/refs/${ref.id}?revision=${c.revision}`);
      c = await ctxState();
    }
  }
};

const shot = async (page: Page, name: string) => {
  fs.mkdirSync(OUT, { recursive: true });
  await page.screenshot({ path: path.join(OUT, name) });
};

const comfyGet = async <T = any>(p: string): Promise<T | null> => {
  const r = await request.get(`${COMFY}${p}`, { timeout: 15_000 }).catch(() => null);
  if (!r || !r.ok()) return null;
  return (await r.json()) as T;
};
const queueSizes = async () => {
  const q = await comfyGet<{ queue_running: unknown[]; queue_pending: unknown[] }>('/queue');
  return q ? { running: q.queue_running.length, pending: q.queue_pending.length } : null;
};
const vramFree = async (): Promise<number | null> => {
  const s = await comfyGet<any>('/system_stats');
  return s?.devices?.[0]?.vram_free ?? null;
};
const historyIds = async (): Promise<string[] | null> => {
  const h = await comfyGet<Record<string, unknown>>('/history');
  return h ? Object.keys(h) : null;
};

async function openChat(page: Page) {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.addInitScript(t => localStorage.setItem('cc_token', t as string), token);
  const open = async () => {
    await page.goto(`/#/project/${projectId}/chat/${sessionId}`);
    await page.locator('[data-context-row]').waitFor({ state: 'visible', timeout: 45_000 });
    await expect(page.locator('[data-context-row] [data-chip="primary"]')).toContainText('Сцена', { timeout: 25_000 });
  };
  await open().catch(() => open());
  await page.waitForTimeout(800);
}

async function openPanel(page: Page) {
  const panel = page.locator('[data-context-panel]');
  if (!(await panel.isVisible().catch(() => false))) {
    await page.locator('[data-context-row] [data-chip="primary"]').click({ timeout: 20_000 });
    const raise = page.getByRole('button', { name: 'Поднять шторку' });
    if (await raise.count()) await raise.first().click({ timeout: 10_000 });
  }
  await expect(panel).toBeVisible({ timeout: 15_000 });
  return panel;
}

const chip = (page: Page) => page.locator('[data-action-chip="shoot"]');
const footRoot = (page: Page) => page.locator('[aria-label="Контекст"] [data-ctx-section="foot"]');
const footButton = (page: Page) => footRoot(page).locator('[data-ctx-run] button').first();
const stopButton = (page: Page) => footRoot(page).getByRole('button', { name: 'Остановить' });

async function selectShoot(page: Page) {
  const c = chip(page);
  if ((await c.getAttribute('aria-checked')) !== 'true') await c.click({ timeout: 20_000 });
  await expect(c).toHaveAttribute('aria-checked', 'true', { timeout: 15_000 });
}

// Ручной выбор SANA в «Чем» — как у человека, не через API.
// Секция «Чем» появляется только у выбранного действия: сначала чип «Снять», затем панель
async function pickSana(page: Page) {
  await selectShoot(page);
  const panel = await openPanel(page);
  await panel.locator('[data-ctx-exec] button').first().click();
  const list = page.getByRole('radiogroup', { name: 'Исполнитель' });
  await expect(list).toBeVisible({ timeout: 10_000 });
  await list.getByRole('radio', { name: /SANA-Video 2\.5/ }).click({ timeout: 15_000 });
  await page.keyboard.press('Escape');
  await expect.poll(async () => (await sceneOf()).settings.model, { timeout: 15_000 }).toBe(SANA);
}

test.describe.configure({ mode: 'serial' });
test.skip(!process.env.E2E_PASS, 'нужен E2E_PASS с паролем стенда :5691');

test.beforeAll(async ({ playwright, baseURL }) => {
  request = await playwright.request.newContext({ baseURL });
  token = await login(request);
  client = api(request, token);

  const projects = await client.get<Array<{ id: string; name: string }>>('/api/projects');
  const project = projects.find(p => p.name === PROJECT_NAME);
  expect(project, `на стенде есть проект «${PROJECT_NAME}»`).toBeTruthy();
  projectId = project!.id;

  const stamp = Date.now();
  const session = await client.post<{ id: string }>(`/api/projects/${projectId}/sessions`, { name: `${PREFIX}chat-${stamp}` });
  sessionId = session.id;

  const st = await scenesState();
  const created = await client.post<any>(`${sessVid()}/scenes`, { revision: st.revision, name: `Сцена SANA cancel ${stamp}` });
  sceneId = created.scenes[created.scenes.length - 1].sceneId;
  // SANA — модель выбрана вручную (не «Авто»): без кадров только text-only-модель даёт активный чип «Снять»
  await putSettings({ provider: 'local', model: SANA, text: TEXT, durationSec: 5, aspect: '16:9', sound: true, count: 1 });
  await clearRefs();
});

test.afterAll(async () => {
  try { if (sessionId) await client.del(`/api/projects/${projectId}/sessions/${sessionId}`); } catch { /* best-effort */ }
  await request?.dispose();
});

test('п.5: отмена посреди съёмки, повтор, отмена до постановки задания', async ({ page }) => {
  test.setTimeout(900_000);
  page.setDefaultTimeout(20_000);
  const errors = collectConsoleErrors(page, { withUrls: true });
  const log: string[] = [];
  const note = (s: string) => { log.push(s); console.log(`[QA] ${s}`); };

  const vramBefore = await vramFree();
  const histBefore = await historyIds();
  expect(vramBefore, 'ComfyUI стенда отвечает (стенд жив)').not.toBeNull();
  expect(histBefore, 'история ComfyUI читается').not.toBeNull();
  note(`до отмен: vram_free=${vramBefore}, history=${histBefore!.length}`);

  await openChat(page);
  await pickSana(page);

  // ── 5а: отмена посреди съёмки ───────────────────────────────────────────────
  await openChat(page);
  await selectShoot(page);
  await openPanel(page);
  await footButton(page).click();
  await expect(page.locator('[data-ctx-running]'), 'съёмка пошла').toBeVisible({ timeout: 30_000 });

  // Ждём появления задания в очереди ComfyUI — отменяем именно идущую съёмку
  const queued = await expect.poll(async () => (await queueSizes())?.running ?? 0, { timeout: 90_000, intervals: [500] }).toBeGreaterThan(0)
    .then(() => true).catch(() => false);
  const qNow = await queueSizes();
  const peakVram = await vramFree();
  note(`задание на :8191: ${queued ? 'в очереди' : 'НЕ появилось'}, queue=${JSON.stringify(qNow)}, vram_free во время съёмки=${peakVram}`);

  const tAsk = Date.now();
  await stopButton(page).click({ timeout: 15_000 });
  note(`нажал «Остановить» через ${Date.now() - tAsk} мс после проверки очереди`);

  // Статус запуска — «отменено»
  await expect.poll(async () => ((await sceneOf()).launches ?? [])[0]?.status, { timeout: 60_000, intervals: [500] })
    .toBe('cancelled').catch(async () => {
      const l = ((await sceneOf()).launches ?? [])[0];
      note(`статус отмены не пришёл: ${JSON.stringify(l)}`);
    });
  const sceneCancelled = await sceneOf();
  const launchCancelled = (sceneCancelled.launches ?? [])[0];
  note(`после отмены: статус=${launchCancelled?.status}, версий=${(sceneCancelled.versions ?? []).length}, error=${JSON.stringify(launchCancelled?.error)}`);
  expect.soft(launchCancelled?.status, 'статус запуска — отменено').toBe('cancelled');

  // Очередь :8191 пуста
  await expect.poll(async () => (await queueSizes())?.running ?? 0, { timeout: 60_000, intervals: [500] }).toBe(0);
  const qAfter = await queueSizes();
  note(`очередь после отмены: ${JSON.stringify(qAfter)}`);
  expect.soft(qAfter?.pending, 'в очереди :8191 не осталось заданий').toBe(0);
  expect.soft(qAfter?.running, 'в работе :8191 не осталось заданий').toBe(0);

  // VRAM возвращается
  await expect.poll(async () => (await vramFree()) ?? 0, { timeout: 60_000, intervals: [1000] })
    .toBeGreaterThan((vramBefore ?? 0) - 2 * 1024 ** 3).catch(() => undefined);
  const vramAfter = await vramFree();
  note(`VRAM: до=${vramBefore}, во время=${peakVram}, после отмены=${vramAfter} (разница ${(vramBefore ?? 0) - (vramAfter ?? 0)})`);
  expect.soft(vramAfter, 'VRAM после отмены вернулась (±2 ГБ от исходной)').toBeGreaterThan((vramBefore ?? 0) - 2 * 1024 ** 3);

  // Стенд жив
  const statsAfter = await comfyGet<any>('/system_stats');
  expect.soft(statsAfter, '/system_stats отвечает 200 после отмены').toBeTruthy();

  // Отменённая съёмка: ComfyUI кладёт в /history запись прерванного прогона (execution_interrupted),
  // поэтому «записи нет» — неверная проверка; важно, что она НЕ успешная
  const histAfterCancel = await comfyGet<Record<string, any>>('/history');
  const freshCancel = Object.entries(histAfterCancel ?? {}).filter(([id]) => !histBefore!.includes(id));
  const freshStatuses = freshCancel.map(([, e]) => `${e?.status?.status_str}/${String(e?.status?.completed)}`);
  note(`history после отмены: всего=${histAfterCancel ? Object.keys(histAfterCancel).length : '—'}, новые записи=${JSON.stringify(freshStatuses)}`);
  expect.soft(freshStatuses.some(s => s.startsWith('success')), 'отменённая съёмка не завершилась успехом в /history').toBe(false);

  await openChat(page);
  await shot(page, '40-cancelled-1280.png');

  // ── 5а (продолжение): повтор той же сцены снимает успешно ──────────────────
  await selectShoot(page);
  await openPanel(page);
  await footButton(page).click();
  await expect(page.locator('[data-ctx-running]'), 'повторная съёмка пошла').toBeVisible({ timeout: 30_000 });
  await expect.poll(async () => ((await sceneOf()).versions ?? []).length, { timeout: 300_000, intervals: [2000] }).toBeGreaterThan(0);
  const sceneRepeat = await sceneOf();
  const vRepeat = sceneRepeat.versions[0];
  const lRepeat = sceneRepeat.launches[sceneRepeat.launches.length - 1];
  note(`повтор: version=${vRepeat.versionId} ${vRepeat.width}x${vRepeat.height} ${vRepeat.durationSec}с model=${vRepeat.model} status=${lRepeat?.status}`);
  expect.soft(vRepeat.model, 'повтор снят SANA').toBe(SANA);
  expect.soft(lRepeat?.status, 'повтор завершён штатно').toBe('done');
  await openChat(page);
  await shot(page, '41-repeat-ok-1280.png');

  // ── 5б: отмена до постановки задания ────────────────────────────────────────
  const histBeforeFast = await historyIds();
  await selectShoot(page);
  await openPanel(page);
  const t0 = Date.now();
  await footButton(page).click();
  await expect(page.locator('[data-ctx-running]'), 'быстрый запуск пошёл').toBeVisible({ timeout: 30_000 });
  await stopButton(page).click({ timeout: 15_000 });
  const fastMs = Date.now() - t0;
  note(`отмена «до постановки»: от клика запуска до «Остановить» ${fastMs} мс`);

  await expect.poll(async () => ((await sceneOf()).launches ?? []).slice(-1)[0]?.status, { timeout: 60_000, intervals: [500] })
    .toBe('cancelled').catch(() => undefined);
  const sceneFast = await sceneOf();
  const lFast = (sceneFast.launches ?? []).slice(-1)[0];
  note(`быстрая отмена: статус=${lFast?.status}, версий всего=${(sceneFast.versions ?? []).length}`);
  expect.soft(lFast?.status, 'быстрая отмена дала статус «отменено»').toBe('cancelled');
  expect.soft((sceneFast.versions ?? []).length, 'быстрая отмена не добавила версии').toBe((sceneRepeat.versions ?? []).length);

  // Главная проверка 5б: отменённое до постановки задание не должно появиться на :8191.
  // Наблюдаем 10 с: очередь и новые записи истории. Увидели — фиксируем (это дефект) и ждём,
  // пока задание доиграет, чтобы не оставлять стенд занятым.
  let remoteJob = false;
  const remoteSeen: string[] = [];
  for (let i = 0; i < 20; i++) {
    const q = await queueSizes();
    const h = await comfyGet<Record<string, any>>('/history');
    const fresh = Object.keys(h ?? {}).filter(id => !histBeforeFast!.includes(id));
    if ((q?.running ?? 0) + (q?.pending ?? 0) > 0 || fresh.length) {
      remoteJob = true;
      remoteSeen.push(`queue=${JSON.stringify(q)}, fresh=${JSON.stringify(fresh.map(id => `${id.slice(0, 8)}:${h?.[id]?.status?.status_str ?? '?'}`))}`);
      break;
    }
    await page.waitForTimeout(500);
  }
  note(`после быстрой отмены: задание на :8191 ${remoteJob ? 'ПОЯВИЛОСЬ' : 'не появилось'}; ${remoteSeen.join(' | ')}`);
  expect.soft(remoteJob, 'отмена до постановки задания не отправляет задание в ComfyUI').toBe(false);
  if (remoteJob) {
    // Не бросаем чужую работу: дожидаемся, пока очередь опустеет (потолок 4 мин), и только потом идём дальше
    await expect.poll(async () => {
      const q = await queueSizes();
      return (q?.running ?? 0) + (q?.pending ?? 0);
    }, { timeout: 240_000, intervals: [2000] }).toBe(0).catch(() => undefined);
    const histFinal = await comfyGet<Record<string, any>>('/history');
    const freshFinal = Object.entries(histFinal ?? {}).filter(([id]) => !histBeforeFast!.includes(id));
    note(`после дренажа: новые записи=${JSON.stringify(freshFinal.map(([id, e]) => `${id.slice(0, 8)}:${e?.status?.status_str ?? '?'}/${String(e?.status?.completed)}`))}`);
  }
  const statsFast = await comfyGet<any>('/system_stats');
  expect.soft(statsFast, 'стенд жив после быстрой отмены (/system_stats 200)').toBeTruthy();

  const hard = errors.filter(e => e.startsWith('[pageerror]'));
  note(`ошибки консоли (${errors.length}): ${JSON.stringify(errors)}`);
  expect.soft(hard, 'нет падений страницы (pageerror)').toEqual([]);
  console.log(`[QA] ИТОГ:\n${log.join('\n')}`);
});
