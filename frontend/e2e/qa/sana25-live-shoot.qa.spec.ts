import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { api, collectConsoleErrors, login, type Api } from './helpers';

// SANA-Video 2.5 (QA-3, фаза А): живая съёмка через редактор на изолированном стенде.
//
// Стенд — дерево qa~sana25-cand @ 3c11fb306, QA-CCS http://127.0.0.1:5691, учётка admin
// (пароль из окружения E2E_PASS). ComfyUI стенда — через туннель http://127.0.0.1:18191 → :8191.
// Проверяем пункты 1, 3, 4 и 6 чек-листа:
//   1) цель брифа: только текст, 5 с, 1344×768, шаги/seed/fps — из /history ComfyUI, файл — ffprobe;
//   4) файл в плеере ленты, кадры отличаются (замеры движения — отдельным ffmpeg-разбором по скачанному файлу);
//   6) две съёмки SANA подряд без рестарта ComfyUI (/system_stats до/после).
// Звук (п.3) и кодек/кадры (п.1) меряются офлайн по скачанному mp4 — файлы кладём в .cc-attachments/sana25-live.
//
//   PLAYWRIGHT_BASE_URL=http://127.0.0.1:5691 E2E_USER=admin E2E_PASS=<пароль стенда> \
//   npx playwright test --config=e2e/qa/playwright.config.ts e2e/qa/sana25-live-shoot.qa.spec.ts

const PROJECT_NAME = 'SANA QA';
const PREFIX = 'qa-sana25live-';
const OUT = '/home/an/Sources/ClaudeCodeServer/.cc-attachments/sana25-live';
const SANA = 'sana-video-2.5';
const TEXT = 'лиса бежит по заснеженному полю, зимний солнечный день, камера следует за ней';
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

// ComfyUI стенда: очередь, статистика, история. Прямой loopback через туннель, без CCS-API.
const comfyGet = async <T = any>(p: string): Promise<T | null> => {
  const r = await request.get(`${COMFY}${p}`, { timeout: 15_000 }).catch(() => null);
  if (!r || !r.ok()) return null;
  return (await r.json()) as T;
};

async function openChat(page: Page) {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.addInitScript(t => localStorage.setItem('cc_token', t as string), token);
  const open = async () => {
    await page.goto(`/#/project/${projectId}/chat/${sessionId}`);
    await page.locator('[data-context-row]').waitFor({ state: 'visible', timeout: 45_000 });
    await expect(page.locator('[data-context-row] [data-chip="primary"]')).toContainText('Сцена', { timeout: 25_000 });
  };
  // В песочнице стенда бывает ERR_NETWORK_CHANGED — это сеть песочницы, не продукт: один повтор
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
const textIf = async (l: ReturnType<Page['locator']>) => ((await l.count()) ? l.first().innerText() : '');

// Выбор действия «Снять»: чип уже выбран — не трогаем (повторный клик снимает выбор)
async function selectShoot(page: Page) {
  const c = chip(page);
  if ((await c.getAttribute('aria-checked')) !== 'true') await c.click({ timeout: 20_000 });
  await expect(c).toHaveAttribute('aria-checked', 'true', { timeout: 15_000 });
}

const versionFile = (versionId: string) => `${sessVid()}/scenes/${sceneId}/versions/${versionId}/file`;
async function downloadVersion(versionId: string, out: string): Promise<number> {
  const r = await request.get(versionFile(versionId), { headers: { Authorization: `Bearer ${token}` }, timeout: 60_000 });
  expect(r.ok(), `скачивание версии ${versionId}: ${r.status()}`).toBeTruthy();
  const body = await r.body();
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, body);
  return body.length;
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
  const created = await client.post<any>(`${sessVid()}/scenes`, { revision: st.revision, name: `Сцена SANA live ${stamp}` });
  sceneId = created.scenes[created.scenes.length - 1].sceneId;

  // Сцена засеяна SANA — модель выбрана ВРУЧНУЮ (не «Авто»): без кадров только text-only-модель даёт
  // активный чип «Снять», а секция «Чем» раскрывается лишь у выбранного действия. В интерфейсе выбор
  // подтверждаем кликом по строке SANA в списке исполнителей (п.7 отдельно доказывает: «Авто» SANA не берёт)
  await putSettings({ provider: 'local', model: SANA, text: TEXT, durationSec: 5, aspect: '16:9', sound: true, count: 1 });
  await clearRefs();
});

test.afterAll(async () => {
  try { if (sessionId) await client.del(`/api/projects/${projectId}/sessions/${sessionId}`); } catch { /* best-effort */ }
  await request?.dispose();
});

test('п.1, 4, 6: цель брифа, две съёмки SANA подряд, версия в ленте', async ({ page }) => {
  test.setTimeout(900_000);
  page.setDefaultTimeout(20_000);
  const errors = collectConsoleErrors(page, { withUrls: true });
  const log: string[] = [];
  const note = (s: string) => { log.push(s); console.log(`[QA] ${s}`); };

  // ── Базовое состояние ComfyUI стенда ─────────────────────────────────────────
  const statsBefore = await comfyGet<any>('/system_stats');
  expect(statsBefore, 'ComfyUI стенда отвечает по /system_stats').toBeTruthy();
  const histBefore = await comfyGet<Record<string, unknown>>('/history');
  expect(histBefore, 'история ComfyUI читается').toBeTruthy();
  const histBeforeIds = new Set(Object.keys(histBefore ?? {}));
  note(`до съёмок: vram_free=${statsBefore.devices?.[0]?.vram_free}, ram_free=${statsBefore.system?.ram_free}, history=${histBeforeIds.size}`);

  // ── Ручной выбор SANA в «Чем» ───────────────────────────────────────────────
  // Секция «Чем» появляется только у выбранного действия: сначала чип «Снять», затем панель
  await openChat(page);
  await selectShoot(page);
  const panel = await openPanel(page);
  const by = panel.locator('[data-ctx-section="by"]');
  await expect(by, 'секция «Чем» есть у текстовой сцены').toBeVisible({ timeout: 15_000 });
  await by.locator('[data-ctx-exec] button').first().click();
  const list = page.getByRole('radiogroup', { name: 'Исполнитель' });
  await expect(list, 'список исполнителей открылся').toBeVisible({ timeout: 10_000 });
  const sanaRow = list.getByRole('radio', { name: /SANA-Video 2\.5/ });
  await expect(sanaRow, 'строка SANA-Video 2.5 в списке').toBeVisible();
  const sanaRowText = (await sanaRow.innerText().catch(() => '')) || '';
  note(`строка SANA: ${JSON.stringify(sanaRowText.replace(/\s+/g, ' ').trim().slice(0, 200))}`);
  expect(sanaRowText, 'строка помечена «экспериментальная»').toContain('экспериментальная');
  await sanaRow.click({ timeout: 15_000 });
  await page.keyboard.press('Escape');
  await expect.poll(async () => (await sceneOf()).settings.model, { timeout: 15_000 }).toBe(SANA);
  const manual = (await sceneOf()).settings;
  note(`выбор вручную: provider=${manual.provider}, model=${manual.model}`);
  expect(manual.provider, 'выбор человека записан в сцену').toBe('local');
  await shot(page, '01-manual-sana-1280.png');

  // ── Съёмка №1: цель брифа ───────────────────────────────────────────────────
  await openChat(page);
  await selectShoot(page);
  await openPanel(page);
  const priceText = (await textIf(footRoot(page))).replace(/\s+/g, ' ').trim();
  note(`низ панели перед съёмкой: ${JSON.stringify(priceText.slice(0, 200))}`);
  expect(priceText, 'в низу панели модель SANA и «бесплатно»').toContain('бесплатно');
  const runBtn = footButton(page);
  await expect(runBtn, 'кнопка запуска доступна').toBeEnabled();
  await runBtn.click();
  await expect(page.locator('[data-ctx-running]'), 'пошёл ход съёмки').toBeVisible({ timeout: 30_000 });
  await shot(page, '02-running-1280.png');

  await expect.poll(async () => ((await sceneOf()).versions ?? []).length, { timeout: 300_000, intervals: [2000] }).toBeGreaterThan(0);
  const scene1 = await sceneOf();
  const v1 = scene1.versions[0];
  const launch1 = scene1.launches[scene1.launches.length - 1];
  note(`съёмка 1: version=${v1.versionId} number=${v1.number} provider=${v1.provider} model=${v1.model} `
    + `${v1.width}x${v1.height} duration=${v1.durationSec} sound=${v1.hasSound} size=${v1.sizeBytes} status=${launch1?.status}`);
  expect(v1.model).toBe(SANA);
  expect(v1.provider).toBe('local');
  expect(v1.width, 'ширина версии из карточки').toBe(1344);
  expect(v1.height, 'высота версии из карточки').toBe(768);
  expect(v1.durationSec, 'длительность версии из карточки').toBe(5);
  expect(v1.hasSound, 'версия со звуком').toBe(true);
  expect(launch1?.status, 'запуск завершён штатно').toBe('done');
  const size1 = await downloadVersion(v1.versionId, path.join(OUT, 'sana25-target-1.mp4'));
  note(`файл 1: ${size1} байт → ${OUT}/sana25-target-1.mp4`);

  // Плеер в ленте: карточка сцены или превью запуска
  const player = page.locator('video[data-video-player], [data-video-launch-previews] video').first();
  await expect(player, 'в ленте есть плеер с файлом версии').toBeVisible({ timeout: 30_000 });
  await player.scrollIntoViewIfNeeded().catch(() => undefined);
  const media = await player.evaluate((el: HTMLVideoElement) => ({
    readyState: el.readyState, duration: el.duration, width: el.videoWidth, height: el.videoHeight,
    error: el.error ? el.error.code : null, currentSrc: el.currentSrc,
  }));
  note(`плеер: ${JSON.stringify(media)}`);
  // Пробуем воспроизвести: доказываем, что файл играется, а не только отрисован (кодек может быть не в headless-сборке)
  const played = await player.evaluate(async (el: HTMLVideoElement) => {
    try { await el.play(); } catch (e) { return { ok: false, error: String(e) }; }
    await new Promise(r => setTimeout(r, 1200));
    return { ok: el.currentTime > 0.1, currentTime: el.currentTime, paused: el.paused };
  });
  note(`воспроизведение в плеере: ${JSON.stringify(played)}`);
  await shot(page, '03-feed-player-1280.png');

  // ── Съёмка №2 подряд: без рестарта ComfyUI (п.6) ────────────────────────────
  await openChat(page);
  await selectShoot(page);
  await openPanel(page);
  const price2 = (await textIf(footRoot(page))).replace(/\s+/g, ' ').trim();
  note(`низ панели перед второй съёмкой: ${JSON.stringify(price2.slice(0, 200))}`);
  await footButton(page).click();
  await expect(page.locator('[data-ctx-running]'), 'вторая съёмка идёт').toBeVisible({ timeout: 30_000 });
  await expect.poll(async () => ((await sceneOf()).versions ?? []).length, { timeout: 300_000, intervals: [2000] }).toBeGreaterThan(1);
  const scene2 = await sceneOf();
  const v2 = scene2.versions[1];
  const launch2 = scene2.launches[scene2.launches.length - 1];
  note(`съёмка 2: version=${v2.versionId} number=${v2.number} ${v2.width}x${v2.height} duration=${v2.durationSec} status=${launch2?.status}`);
  expect(v2.model, 'вторая версия — SANA').toBe(SANA);
  expect(launch2?.status, 'вторая съёмка завершена').toBe('done');
  const size2 = await downloadVersion(v2.versionId, path.join(OUT, 'sana25-target-2.mp4'));
  note(`файл 2: ${size2} байт → ${OUT}/sana25-target-2.mp4`);
  await shot(page, '04-feed-two-versions-1280.png');

  // ── OOM/живучесть: /system_stats, история ──────────────────────────────────
  const statsAfter = await comfyGet<any>('/system_stats');
  expect(statsAfter, 'ComfyUI стенда жив после двух съёмок').toBeTruthy();
  const histAfter = await comfyGet<Record<string, unknown>>('/history');
  expect(histAfter, 'история ComfyUI читается после двух съёмок').toBeTruthy();
  const fresh = Object.entries(histAfter ?? {}).filter(([id]) => !histBeforeIds.has(id));
  note(`после двух съёмок: vram_free=${statsAfter.devices?.[0]?.vram_free}, ram_free=${statsAfter.system?.ram_free}, `
    + `history=${Object.keys(histAfter ?? {}).length}, новых записей=${fresh.length}`);
  expect(fresh.length, 'в истории ComfyUI ровно две новые съёмки').toBe(2);
  fs.mkdirSync(OUT, { recursive: true });
  fs.writeFileSync(path.join(OUT, 'comfy-history-shoots.json'), JSON.stringify(Object.fromEntries(fresh), null, 2));
  const freeNow = statsAfter.devices?.[0]?.vram_free ?? 0;
  const freeBefore = statsBefore.devices?.[0]?.vram_free ?? 0;
  note(`VRAM: до=${freeBefore}, после=${freeNow} (разница ${freeBefore - freeNow})`);
  expect(freeNow, 'VRAM после съёмок не осталась занятой (свободно > 4 ГБ)').toBeGreaterThan(4 * 1024 ** 3);
  expect(freeNow, 'VRAM вернулась к исходной (±2 ГБ)').toBeGreaterThan(freeBefore - 2 * 1024 ** 3);

  // ── Консоль ─────────────────────────────────────────────────────────────────
  const hard = errors.filter(e => e.startsWith('[pageerror]'));
  note(`ошибки консоли (${errors.length}): ${JSON.stringify(errors)}`);
  expect.soft(hard, 'нет падений страницы (pageerror)').toEqual([]);
  console.log(`[QA] ИТОГ:\n${log.join('\n')}`);
});
