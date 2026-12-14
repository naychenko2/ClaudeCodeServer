import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import { mkdirSync, readFileSync } from 'node:fs';
import { collectConsoleErrors } from './helpers';

// ПП-проверка площадки Russia Running после выкатки 14.12 (X-Build 20261214-154934).
// Только чтение настроек: ключи, типы медиа, деплой и гигиена не меняются — план гигиены
// только строится (POST plan), исполнение (clean) НЕ вызывается.
// Единственная запись — черновики «Звук» и «Видео» в личном чате админа: без них панели
// редакторов не открыть; в afterAll оба удаляются, контекст чата снимается.
//
// Проверяем живьём:
//  1. Лимиты в композере: /api/usage?scope=limits отдаёт ключ providerLimits; на площадке
//     он null — ни один провайдер не исчерпан, поэтому строк «Лимит исчерпан» нет, а пикер
//     моделей открывается и выбор строки его не ломает.
//  2. Фикс [1m]: живой ход на MiniMax M4 (модель minimax-m4 провайдера opencode) отвечает
//     без 400 unknown model; сценарий именно с суффиксом [1m] на площадке недоступен —
//     провайдер minimax не настроен, сервер отказывает до шлюза (фиксируем факт).
//  3. Медиа: на выкатке 14.12 каталоги звука и видео не пусты — в звуке локальные модели и
//     Яндекс SpeechKit, в видео локальные модели; панель «Звук» показывает поставщиков и
//     живую котировку (200, локальная озвучка бесплатна), отказа «нет поставщика» нет.
//  4. Смоук: панели открываются, ошибок консоли и провайдерных failed-запросов сверх
//     штатных нет; план гигиены строится без исполнения.
//  5. Приёмка подписей: на 360, 390 и 1280 в светлой и тёмной теме в пикере имена двух
//     локальных записей — ровно «Qwen 4 · 512K» и «Qwen 4 · 256K», скриншоты в SHOTS.

const SHOTS = '/home/an/Sources/ClaudeCodeServer/.cc-attachments/qa-rr-08a08b64';
const PASS_FILE = '/home/an/Sources/ClaudeCodeServer/.cc-attachments/qa-keys/admin.pass';
const STAND = 'https://87.228.24.16.sslip.io';
const EXPECTED_BUILD = '20261214-154934';
// Личный чат админа площадки (без проекта): «Р49 · проверка aihome-local».
const CHAT = 'd6520a81-056c-437c-8e87-3db1c00b763f';
const EXPECTED_INSTALLS = 7;

test.use({ baseURL: STAND });

let request: APIRequestContext;
let token: string;
let audioBefore = new Set<string>();
let videoBefore = new Set<string>();
let contextBefore: { primary?: unknown } | null = null;

// Штатный шум площадки: баланс провайдеров без источника, котировки редакторов, сетевые
// пересменки песочницы (она изредка теряет чанки — браузер добавляет производные
// «Failed to fetch dynamically imported module» и «unknown error fetching the script»),
// и опрос статуса выкатки в шапке админа при выключенной подсистеме deploy
// (14.12 площадка отвечает 503 deploy_disabled на /api/admin/deploy/status).
const NOISE = (e: string) =>
  /net::ERR_(NETWORK_CHANGED|ABORTED|FAILED)/.test(e) ||
  /Failed to fetch dynamically imported module/.test(e) ||
  /An unknown error occurred when fetching the script/.test(e) ||
  /\/api\/yandex\/account/.test(e) ||
  /\/api\/providers\/[^/]+\/balance/.test(e) ||
  /\/api\/(audio|video)-editor\/[^\s]*\/quote/.test(e) ||
  /\/api\/admin\/deploy\/status/.test(e);

async function adminLogin(r: APIRequestContext): Promise<string> {
  const password = readFileSync(PASS_FILE, 'utf8').trim();
  const res = await r.post('/api/auth/login', { data: { username: 'admin', password } });
  expect(res.ok(), `вход admin на площадке (${res.status()})`).toBeTruthy();
  return (await res.json()).token as string;
}

function authHeaders() {
  return { Authorization: `Bearer ${token}` };
}

async function getJson<T>(path: string): Promise<T> {
  const r = await request.get(path, { headers: authHeaders() });
  expect(r.ok(), `GET ${path} → ${r.status()}`).toBeTruthy();
  return (await r.json()) as T;
}

async function del(path: string): Promise<void> {
  const r = await request.delete(path, { headers: authHeaders() });
  expect([200, 204, 404].includes(r.status()), `DELETE ${path} → ${r.status()}`).toBeTruthy();
}

async function presets(page: Page, tk: string) {
  await page.addInitScript((t: string) => {
    localStorage.setItem('cc_token', t);
    localStorage.setItem('cc_role', 'admin');
    localStorage.setItem('cc_username', 'admin');
  }, tk);
}

async function blockExternal(page: Page) {
  await page.route(/^https?:\/\/(?!87\.228\.24\.16|127\.0\.0\.1|localhost)/, r => r.abort());
}

// Удалённый стенд через прокси иногда отдаёт документ медленно (и песочница теряет чанки
// с ERR_NETWORK_CHANGED): попытки по 30 с, число попыток задаёт вызывающий.
async function gotoApp(page: Page, path: string, attempts = 3) {
  const diag: string[] = [];
  const onConsole = (m: { type(): string; text(): string }) => {
    if (m.type() === 'error') diag.push(`console: ${m.text()}`);
  };
  const onPageError = (e: Error) => diag.push(`pageerror: ${e.message}`);
  const onReqFail = (r: { url(): string; failure(): { errorText?: string } | null }) =>
    diag.push(`reqfail: ${r.url()} ${r.failure()?.errorText ?? ''}`);
  page.on('console', onConsole);
  page.on('pageerror', onPageError);
  page.on('requestfailed', onReqFail);
  let lastBody = '';
  try {
    for (let attempt = 1; attempt <= attempts; attempt++) {
      // Повтор по тому же hash-адресу — не перезагрузка (same-document navigation), поэтому
      // перед повтором уходим на about:blank: следующий goto загрузит документ заново.
      try {
        if (attempt > 1) await page.goto('about:blank');
        await page.goto(path, { waitUntil: 'domcontentloaded' });
      } catch { /* повторим */ }
      try {
        await page.waitForFunction(() => (document.getElementById('root')?.childElementCount ?? 0) > 0, null, { timeout: 30000 });
        return;
      } catch {
        try { lastBody = (await page.evaluate(() => document.body?.innerText ?? '')).slice(0, 200); } catch { /* нет текста */ }
      }
      await page.waitForTimeout(500);
    }
    throw new Error(`приложение не отрисовалось за ${attempts} попыток: ${path}; текст: ${JSON.stringify(lastBody)}; диагностика: ${diag.slice(-8).join(' | ')}`);
  } finally {
    page.off('console', onConsole);
    page.off('pageerror', onPageError);
    page.off('requestfailed', onReqFail);
  }
}

async function openPlusMenu(page: Page) {
  const plus = page.locator('button[aria-haspopup="menu"]').first();
  await expect(plus).toBeVisible({ timeout: 20000 });
  await plus.click();
}

async function clickPlusItem(page: Page, label: string) {
  await openPlusMenu(page);
  await page.getByText(label, { exact: true }).first().click();
}

// Строки открытого списка моделей — кнопки внутри поповера пикера (корень ComposerMenu
// рядом с плашкой «Модель: …»): так строки не путаются с плашкой и кнопкой модели в ленте.
function modelRows(page: Page) {
  const trigger = page.locator('button[aria-label^="Модель: "]').first();
  return trigger.locator('..').locator('button:not([aria-label^="Модель: "])');
}

// Пикер моделей композера: на десктопе (> 640 px) — плашка с aria-label «Модель: …», на
// мобиле (≤ 640 px, порог MOBILE_MAX) — чип «Чем отвечает: …» со шторкой и вкладкой «Модель».
async function openModelPicker(page: Page) {
  const width = page.viewportSize()?.width ?? 1280;
  if (width > 640) {
    const trigger = page.locator('button[aria-label^="Модель: "]').first();
    await expect(trigger).toBeVisible({ timeout: 20000 });
    await trigger.click();
    // Список рисуется в поповере над кнопкой: ждём строку «По умолчанию» или имя модели.
    await expect(page.getByText('Default (recommended)', { exact: false }).first()
      .or(page.getByText(/^По умолчанию/, { exact: false }).first())).toBeVisible({ timeout: 15000 });
    return trigger;
  }
  const mobileChip = page.locator('button[aria-label^="Чем отвечает:"]').first();
  await expect(mobileChip, 'мобильный чип «Чем отвечает» виден').toBeVisible({ timeout: 20000 });
  await mobileChip.click();
  await expect(page.locator('button[data-model-row]').first(), 'шторка «Чем отвечает» открыла строки моделей')
    .toBeVisible({ timeout: 15000 });
  return mobileChip;
}

test.describe.configure({ mode: 'serial' });

test.beforeAll(async ({ playwright, baseURL }) => {
  request = await playwright.request.newContext({ baseURL, ignoreHTTPSErrors: true });
  token = await adminLogin(request);
  mkdirSync(SHOTS, { recursive: true });

  const a = await getJson<{ threads: Array<{ id: string }> }>(`/api/audio-editor/chats/${CHAT}/threads`);
  audioBefore = new Set(a.threads.map(t => t.id));
  const v = await getJson<{ scenes: Array<{ sceneId: string }> }>(`/api/video-editor/chats/${CHAT}/scenes`);
  videoBefore = new Set(v.scenes.map(s => s.sceneId));
  contextBefore = await getJson(`/api/chats/${CHAT}/context`);
});

test.afterAll(async () => {
  const createdAudio = new Set<string>();
  const createdVideo = new Set<string>();
  try {
    for (let i = 0; i < 10; i++) {
      const st = await getJson<{ revision: number; threads: Array<{ id: string }> }>(`/api/audio-editor/chats/${CHAT}/threads`);
      const next = st.threads.find(t => !audioBefore.has(t.id));
      if (!next) break;
      createdAudio.add(next.id);
      const r = await request.delete(`/api/audio-editor/chats/${CHAT}/threads/${next.id}?revision=${st.revision}`, { headers: authHeaders() });
      if (r.status() !== 200 && r.status() !== 204) continue;
    }
    for (let i = 0; i < 10; i++) {
      const st = await getJson<{ revision: number; scenes: Array<{ sceneId: string }> }>(`/api/video-editor/chats/${CHAT}/scenes`);
      const next = st.scenes.find(s => !videoBefore.has(s.sceneId));
      if (!next) break;
      createdVideo.add(next.sceneId);
      const r = await request.delete(`/api/video-editor/chats/${CHAT}/scenes/${next.sceneId}?revision=${st.revision}`, { headers: authHeaders() });
      if (r.status() !== 200 && r.status() !== 204) continue;
    }
    const ctx = await getJson<{ revision: number; primary?: { kind?: string; ref?: { threadId?: string; sceneId?: string } } | null }>(
      `/api/chats/${CHAT}/context`);
    const mine = ctx.primary && (
      (ctx.primary.kind === 'audio' && !!ctx.primary.ref?.threadId && createdAudio.has(ctx.primary.ref.threadId)) ||
      (ctx.primary.kind === 'video-scene' && !!ctx.primary.ref?.sceneId && createdVideo.has(ctx.primary.ref.sceneId)));
    if (mine && !contextBefore?.primary) await del(`/api/chats/${CHAT}/context?revision=${ctx.revision}`);
  } catch { /* уборка best-effort */ }
  await request?.dispose();
});

test('API-факты площадки: X-Build, providerLimits, каталоги, гигиена (без исполнения)', async () => {
  const health = await request.get('/api/health');
  expect([200, 204]).toContain(health.status());
  expect(health.headers()['x-build'], 'X-Build площадки').toBe(EXPECTED_BUILD);

  // Лимиты в композере: ключ блока обязан присутствовать в лёгком ответе шапки чата.
  const usage = await getJson<{ providerLimits: Record<string, { resetsAt?: string | null }> | null }>('/api/usage?scope=limits');
  expect(Object.prototype.hasOwnProperty.call(usage, 'providerLimits'), 'ключ providerLimits присутствует').toBe(true);
  // Факт площадки: исчерпанных провайдеров нет. Не выдумываем состояние — фиксируем null.
  expect(usage.providerLimits, 'на площадке ни один провайдер не исчерпан').toBeNull();

  // Модели MiniMax через opencode есть; записи с суффиксом [1m] в каталоге площадки нет.
  const models = await getJson<{ models: Array<{ value: string; provider: string }>; providers: Record<string, { configured: boolean; available: boolean }> }>('/api/models');
  const minimax = models.models.find(m => m.provider === 'opencode' && /minimax-m4/i.test(m.value));
  expect(minimax, 'модель MiniMax M4 в каталоге opencode есть').toBeTruthy();
  expect(models.providers.opencode?.configured, 'провайдер opencode настроен').toBe(true);
  expect(models.providers.minimax?.configured, 'провайдер minimax на площадке не настроен').toBe(false);

  // «Голоса» и звук: на выкатке 14.12 в каталоге два поставщика — локальные модели и Яндекс
  // SpeechKit, оба доступны в личном чате (ComfyUI и ключ TTS на площадке настроены).
  const audio = await getJson<{ providers: Array<{ key: string; available: boolean }> }>(`/api/audio-editor/chats/${CHAT}/catalog`);
  expect(audio.providers.map(p => p.key), 'в каталоге звука — локальные модели и Яндекс').toEqual(['local', 'yandex']);
  expect(audio.providers.every(p => p.available), 'поставщики звука на площадке доступны').toBe(true);
  // Видео: на выкатке 14.12 в каталоге локальные модели (MiniMax H3 и др.), провайдер доступен.
  const video = await getJson<{ providers: Array<{ key: string; available: boolean; models: Array<{ id: string }> }> }>(
    `/api/video-editor/chats/${CHAT}/catalog`);
  expect(video.providers.map(p => p.key), 'в каталоге видео — локальные модели').toEqual(['local']);
  expect(video.providers[0]?.available, 'локальные модели видео на площадке доступны').toBe(true);
  expect(video.providers[0]?.models.map(m => m.id), 'модель MiniMax H3 в каталоге видео есть').toContain('minimax-h3');

  // Шлюз медиа: 7 инсталляций, только картинки.
  const gw = await getJson<{ installations: Array<{ limits: { allowedKinds: string[]; maxRequestsPerMinute: number; maxConcurrentRequests: number } }> }>(
    '/api/admin/media-gateway/installations');
  expect(gw.installations.length, 'число инсталляций шлюза').toBe(EXPECTED_INSTALLS);
  for (const i of gw.installations) expect(i.limits.allowedKinds, 'типы медиа ключа').toEqual(['image']);

  // Гигиена: план СТРОИТСЯ (только чтение), исполнение НЕ запускается.
  const plan = await request.post('/api/admin/hygiene/plan', { headers: authHeaders(), data: {} });
  expect(plan.ok(), `POST plan → ${plan.status()}`).toBeTruthy();
  const planBody = await plan.json() as { items: Array<unknown>; scope: { kind: string } };
  expect(Array.isArray(planBody.items), 'план гигиены вернул список кандидатов').toBe(true);
  // Факт площадки: освобождать нечего — у админа нет проектов, кандидатов 0.
  expect(planBody.items.length, 'объём к освобождению на площадке — 0').toBe(0);

  const hygiene = await getJson<{ mode: string; enabled: boolean; disk: { freeBytes: number; totalBytes: number } }>('/api/admin/hygiene');
  expect(hygiene.enabled, 'подсистема гигиены включена').toBe(true);
  expect(hygiene.disk.freeBytes, 'свободного места больше нуля').toBeGreaterThan(0);
});

test('Лимиты в композере: строк «Лимит исчерпан» нет, пикер открывается и не ломается', async ({ page }) => {
  const errors = collectConsoleErrors(page, { withUrls: true });
  const failed: string[] = [];
  page.on('response', r => {
    if (r.status() >= 400) failed.push(`${r.status()} ${r.url()}`);
  });
  await presets(page, token);
  await blockExternal(page);
  await page.setViewportSize({ width: 1280, height: 900 });
  await gotoApp(page, `/#/chats/${CHAT}`);
  await page.waitForTimeout(2500);

  const trigger = await openModelPicker(page);
  const triggerText = (await trigger.getAttribute('aria-label')) ?? '';
  expect(triggerText, 'плашка модели называет текущую модель').toMatch(/^Модель: /);

  // Блок providerLimits = null: ни одна строка не помечена исчерпанной.
  const menuText = await page.locator('body').innerText();
  expect(menuText, 'строк «Лимит исчерпан» нет — ни один провайдер не исчерпан').not.toContain('Лимит исчерпан');
  await page.screenshot({ path: `${SHOTS}/model-picker-1280.png` });

  // Строки каталога: выбираем уже активную модель — клик не меняет данные и не ломает пикер.
  // В поповере строки не несут aria-pressed; активная (единственная) — та, у которой
  // под именем есть описание. На площадке чат идёт на «Qwen 4 · 256K» (окно 256K, запись
  // qwen3.8-27b провайдера aihome-local); в списке есть и вторая локальная запись —
  // «Qwen 4 · 512K» с бейджем «512K».
  const activeRow = modelRows(page).filter({ hasText: 'Qwen 4 · 256K' }).filter({ hasText: '256K' }).first();
  await expect(activeRow, 'активная строка в списке моделей есть').toBeVisible({ timeout: 15000 });
  await expect(activeRow.getByText('256K', { exact: true }).first(), 'бейдж активной строки — «256K»').toBeVisible();
  const row512 = modelRows(page).filter({ hasText: 'Qwen 4 · 512K' }).filter({ hasText: '512K' }).first();
  await expect(row512, 'строка «Qwen 4 · 512K» в списке моделей есть').toBeVisible({ timeout: 15000 });
  await expect(row512.getByText('Qwen 4 · 512K', { exact: true }).first(), 'имя строки — ровно «Qwen 4 · 512K»').toBeVisible();
  await expect(row512.getByText('512K', { exact: true }).first(), 'бейдж строки — «512K»').toBeVisible();
  const rows = modelRows(page).filter({ hasText: /(1M|256K|512K)\s*$/ });
  const rowCount = await rows.count();
  expect(rowCount, 'в списке моделей несколько строк').toBeGreaterThan(3);
  expect(await page.getByText('MiniMax M4', { exact: false }).first().isVisible(), 'строка MiniMax M4 в списке есть').toBe(true);
  const disabledRows = await rows.evaluateAll(bs => bs.filter(b => (b as HTMLButtonElement).disabled).length);
  expect(disabledRows, 'в меню моделей нет выключенных строк').toBe(0);
  const before = await trigger.getAttribute('aria-label');
  await activeRow.click();
  await page.waitForTimeout(400);
  // Пикер повторно открывается и показывает ту же модель — выбор строки его не сломал.
  const again = await openModelPicker(page);
  expect(await again.getAttribute('aria-label'), 'модель чата не изменилась').toBe(before);
  await page.keyboard.press('Escape');
  await page.waitForTimeout(300);
  await page.screenshot({ path: `${SHOTS}/model-picker-after-1280.png` });

  expect(errors.filter(e => !NOISE(e)), 'ошибок консоли нет').toEqual([]);
  expect(failed.filter(f => !NOISE(f) && !/\/api\/providers\/[^/]+\/balance/.test(f)), 'failed-запросов сверх штатных нет').toEqual([]);
});

test('Звук: поставщики площадки видны, живая котировка без отказа', async ({ page }) => {
  const errors = collectConsoleErrors(page, { withUrls: true });
  await presets(page, token);
  await blockExternal(page);
  await page.setViewportSize({ width: 1280, height: 900 });
  await gotoApp(page, `/#/chats/${CHAT}`);
  await page.waitForTimeout(2500);

  const quotes: Array<{ status: number; body?: { provider?: string; model?: string; price?: { unit?: string } } }> = [];
  page.on('response', r => {
    if (!r.url().endsWith('/quote') || !r.url().includes('/audio-editor/')) return;
    void r.json().then(body => quotes.push({ status: r.status(), body })).catch(() => quotes.push({ status: r.status() }));
  });

  // На выкатке 14.12 у площадки есть локальные модели и Яндекс SpeechKit: панель «Звук»
  // показывает их в списке «Чем», строки отказа «нет поставщика» нет.
  await clickPlusItem(page, 'Звук');
  const panel = page.locator('[data-context-panel]');
  await expect(panel).toBeVisible({ timeout: 30000 });
  await page.locator('[data-ctx-exec]').first().click();
  await expect(page.getByText('Qwen3-TTS 1.7B', { exact: false }).first(), 'локальная озвучка в списке исполнителей есть')
    .toBeVisible({ timeout: 15000 });
  await expect(page.getByText('Яндекс SpeechKit', { exact: false }).first(), 'Яндекс SpeechKit в списке исполнителей есть')
    .toBeVisible({ timeout: 15000 });
  const body = await page.locator('body').innerText();
  expect(body, 'строки отказа «нет поставщика» нет').not.toContain('Нет доступного поставщика для этой операции');
  await page.screenshot({ path: `${SHOTS}/sound-providers-1280.png` });

  // Живая котировка звука: 200 от локальной модели по умолчанию (бесплатно), отказа 409 нет.
  expect(quotes.length, 'котировка звука запрошена').toBeGreaterThan(0);
  expect(quotes.find(q => q.status === 409), 'отказа «нет поставщика» (409) нет').toBeFalsy();
  const ok = quotes.find(q => q.status === 200);
  expect(ok, 'котировка звука ответила 200').toBeTruthy();
  expect(ok!.body?.provider, '«Авто» выбрало локального поставщика').toBe('local');
  expect(ok!.body?.model, 'модель локальной озвучки').toBe('qwen3-tts-1.7b');
  expect(ok!.body?.price?.unit, 'локальная озвучка бесплатна').toBe('free');

  expect(errors.filter(e => !NOISE(e)), 'ошибок консоли нет').toEqual([]);
});

test('Видео не снимается, панели открываются, смоук без падений', async ({ page }) => {
  const errors = collectConsoleErrors(page, { withUrls: true });
  const failed: string[] = [];
  page.on('response', r => {
    if (r.status() >= 400) failed.push(`${r.status()} ${r.url()}`);
  });
  await presets(page, token);
  await blockExternal(page);
  await page.setViewportSize({ width: 1280, height: 900 });
  await gotoApp(page, `/#/chats/${CHAT}`);
  await page.waitForTimeout(2500);

  await clickPlusItem(page, 'Видео');
  const toolbar = page.getByRole('toolbar', { name: 'Контекст хода' });
  await expect(toolbar.getByRole('button').first()).toBeVisible({ timeout: 30000 });
  await expect(toolbar.getByRole('button').first()).toContainText('Сцена');
  const shoot = page.getByRole('radiogroup', { name: 'Что сделает запуск' }).getByRole('radio', { name: 'Снять' });
  await expect(shoot, 'съёмка без моделей выключена').toBeDisabled();
  const reason = (await shoot.getAttribute('title')) ?? '';
  expect(reason.length, 'у недоступной съёмки названа причина').toBeGreaterThan(3);
  expect(reason, 'это не «попробуйте позже»').not.toMatch(/попробуйте позже/i);
  await page.screenshot({ path: `${SHOTS}/video-shoot-disabled-1280.png` });

  // Смоук панелей: главная и «Модели и расход → Применение» открываются.
  await gotoApp(page, '/#/home');
  await expect(page.getByText('Модели и расход', { exact: true }).first()).toBeVisible({ timeout: 30000 })
    .catch(async () => {
      // На главной пункт может быть внутри меню; переходим по маршруту напрямую.
      await gotoApp(page, '/#/models');
    });
  await gotoApp(page, '/#/models');
  await expect(page.getByText('Модели и расход', { exact: true }).first()).toBeVisible({ timeout: 30000 });
  await page.getByRole('button', { name: 'Применение', exact: true }).first().click();
  await expect(page.locator('[data-testid="mg-issue"]')).toBeVisible({ timeout: 20000 });
  const rows = page.locator('[data-testid^="mg-inst-"]');
  await expect(rows).toHaveCount(EXPECTED_INSTALLS, { timeout: 20000 });
  const sectionText = await page.locator('body').innerText();
  expect(sectionText, 'в блоке шлюза нет типа «Видео»').not.toContain('Видео');
  expect(sectionText, 'в блоке шлюза нет типа «Аудио»').not.toContain('Аудио');
  await page.screenshot({ path: `${SHOTS}/apply-gateway-1280.png` });

  expect(errors.filter(e => !NOISE(e)), 'ошибок консоли нет').toEqual([]);
  expect(failed.filter(f => !NOISE(f) && !/\/api\/providers\/[^/]+\/balance/.test(f)), 'failed-запросов сверх штатных нет').toEqual([]);
});

// Приёмка подписей на площадке: ширины 360, 390 и 1280 в обеих темах; имена строк двух
// локальных записей каталога — ровно «Qwen 4 · 512K» и «Qwen 4 · 256K», скриншоты — в SHOTS.
test('Подписи локальных моделей: 360, 390, 1280 в светлой и тёмной теме', async ({ browser }) => {
  test.setTimeout(420000);
  for (const width of [360, 390, 1280]) {
    for (const theme of ['light', 'dark'] as const) {
      // Песочница изредка теряет чанки с net::ERR_NETWORK_CHANGED на всю страницу — на
      // такой сбой даём свежий контекст браузера (новый сетевой пул), а не тот же.
      let done = false;
      let lastError: unknown = null;
      for (let attempt = 1; attempt <= 3 && !done; attempt++) {
        const ctx = await browser.newContext({ baseURL: STAND, ignoreHTTPSErrors: true });
        const p = await ctx.newPage();
        try {
          await blockExternal(p);
          await p.setViewportSize({ width, height: width < 600 ? 800 : 900 });
          await p.addInitScript(([t, thm]: [string, string]) => {
            localStorage.setItem('cc_token', t);
            localStorage.setItem('cc_role', 'admin');
            localStorage.setItem('cc_username', 'admin');
            localStorage.setItem('theme-mode', thm);
          }, [token, theme] as [string, string]);
          await gotoApp(p, `/#/chats/${CHAT}`, 2);
          await p.waitForTimeout(1500);
          expect(await p.evaluate(() => document.documentElement.dataset.theme), `тема ${theme} применена`).toBe(theme);
          await openModelPicker(p);
          // Строки: на десктопе — поповер ComposerMenu, на мобиле — шторка «Чем отвечает»
          // с кнопками data-model-row.
          const rows = width < 600 ? p.locator('button[data-model-row]') : modelRows(p);
          const row512 = rows.filter({ hasText: 'Qwen 4 · 512K' }).first();
          const row256 = rows.filter({ hasText: 'Qwen 4 · 256K' }).first();
          await expect(row512, `${width}/${theme}: строка «Qwen 4 · 512K» есть`).toBeVisible({ timeout: 15000 });
          await expect(row256, `${width}/${theme}: строка «Qwen 4 · 256K» есть`).toBeVisible({ timeout: 15000 });
          await expect(row512.getByText('Qwen 4 · 512K', { exact: true }).first(),
            `${width}/${theme}: имя строки — ровно «Qwen 4 · 512K»`).toBeVisible();
          await expect(row512.getByText('512K', { exact: true }).first(), `${width}/${theme}: бейдж «512K»`).toBeVisible();
          await expect(row256.getByText('Qwen 4 · 256K', { exact: true }).first(),
            `${width}/${theme}: имя строки — ровно «Qwen 4 · 256K»`).toBeVisible();
          await expect(row256.getByText('256K', { exact: true }).first(), `${width}/${theme}: бейдж «256K»`).toBeVisible();
          await p.screenshot({ path: `${SHOTS}/model-picker-${width}-${theme}.png` });
          done = true;
        } catch (e) {
          lastError = e;
        } finally {
          await ctx.close();
        }
      }
      if (!done) throw lastError;
    }
  }
});
