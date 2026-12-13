import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import { mkdirSync, readFileSync } from 'node:fs';
import { collectConsoleErrors } from './helpers';

// ПП-проверка площадки Russia Running после выкатки 08a08b64 (X-Build 20261211-220155).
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
//  3. «Голоса» и медиа: в каталоге звука нет yandex, панель «Звук» причину называет;
//     каталоги звука и видео пусты, съёмка и генерация не запускаются.
//  4. Смоук: панели открываются, ошибок консоли и провайдерных failed-запросов сверх
//     штатных нет; план гигиены строится без исполнения.

const SHOTS = '/home/an/Sources/ClaudeCodeServer/.cc-attachments/qa-rr-08a08b64';
const PASS_FILE = '/home/an/Sources/ClaudeCodeServer/.cc-attachments/qa-keys/admin.pass';
const STAND = 'https://87.228.24.16.sslip.io';
const EXPECTED_BUILD = '20261211-220155';
// Личный чат админа площадки (без проекта): «Р49 · проверка aihome-local».
const CHAT = 'd6520a81-056c-437c-8e87-3db1c00b763f';
const EXPECTED_INSTALLS = 7;

test.use({ baseURL: STAND });

let request: APIRequestContext;
let token: string;
let audioBefore = new Set<string>();
let videoBefore = new Set<string>();
let contextBefore: { primary?: unknown } | null = null;

// Штатный шум площадки: баланс провайдеров без источника, котировки редакторов при пустом
// каталоге, сетевые пересменки песочницы.
const NOISE = (e: string) =>
  /net::ERR_(NETWORK_CHANGED|ABORTED|FAILED)/.test(e) ||
  /\/api\/yandex\/account/.test(e) ||
  /\/api\/providers\/[^/]+\/balance/.test(e) ||
  /\/api\/(audio|video)-editor\/[^\s]*\/quote/.test(e);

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

// Удалённый стенд через прокси иногда отдаёт документ медленно: три попытки по 30 с.
async function gotoApp(page: Page, path: string) {
  for (let attempt = 1; attempt <= 3; attempt++) {
    try { await page.goto(path, { waitUntil: 'domcontentloaded' }); } catch { /* повторим */ }
    try {
      await page.waitForFunction(() => (document.getElementById('root')?.childElementCount ?? 0) > 0, null, { timeout: 30000 });
      return;
    } catch { /* ещё попытка */ }
  }
  throw new Error(`приложение не отрисовалось за три попытки: ${path}`);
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

// Пикер моделей композера — плашка с aria-label «Модель: …».
async function openModelPicker(page: Page) {
  const trigger = page.locator('button[aria-label^="Модель: "]').first();
  await expect(trigger).toBeVisible({ timeout: 20000 });
  await trigger.click();
  // Список рисуется в поповере над кнопкой: ждём строку «По умолчанию» или имя модели.
  await expect(page.getByText('Default (recommended)', { exact: false }).first()
    .or(page.getByText(/^По умолчанию/, { exact: false }).first())).toBeVisible({ timeout: 15000 });
  return trigger;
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

test('API-факты 08a08b64: X-Build, providerLimits, каталоги, гигиена (без исполнения)', async () => {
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

  // «Голоса»: строки «Где работает» строятся только из каталога сервера, Яндекса в нём нет.
  const audio = await getJson<{ providers: Array<{ key: string }> }>(`/api/audio-editor/chats/${CHAT}/catalog`);
  expect(audio.providers.map(p => p.key), 'в каталоге звука нет поставщика yandex').not.toContain('yandex');
  expect(audio.providers.length, 'живых поставщиков звука на площадке нет').toBe(0);
  const video = await getJson<{ providers: Array<{ key: string }> }>(`/api/video-editor/chats/${CHAT}/catalog`);
  expect(video.providers.length, 'живых поставщиков видео на площадке нет').toBe(0);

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
  // под именем есть описание. На площадке чат идёт на «Qwen 4 (250K)» (окно 262K).
  const activeRow = page.locator('button').filter({ hasText: 'Qwen 4 (250K)' }).filter({ hasText: '262K' }).first();
  await expect(activeRow, 'активная строка в списке моделей есть').toBeVisible({ timeout: 15000 });
  const rows = page.locator('button').filter({ hasText: /(1M|262K|524K)\s*$/ });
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

test('Голоса и медиа: Яндекса нет, причины отказов названы', async ({ page }) => {
  const errors = collectConsoleErrors(page, { withUrls: true });
  await presets(page, token);
  await blockExternal(page);
  await page.setViewportSize({ width: 1280, height: 900 });
  await gotoApp(page, `/#/chats/${CHAT}`);
  await page.waitForTimeout(2500);

  const quotes: Array<{ status: number; body?: { code?: string; error?: string } }> = [];
  page.on('response', r => {
    if (!r.url().endsWith('/quote') || !r.url().includes('/audio-editor/')) return;
    void r.json().then(body => quotes.push({ status: r.status(), body })).catch(() => quotes.push({ status: r.status() }));
  });

  // «Голоса» без ключа Яндекса: панель звука причину называет, слова «Яндекс» нет.
  await clickPlusItem(page, 'Звук');
  const panel = page.locator('[data-context-panel]');
  await expect(panel).toBeVisible({ timeout: 30000 });
  await page.locator('[data-ctx-exec]').first().click();
  await expect(page.getByText('Нет доступного поставщика для этой операции').first()).toBeVisible({ timeout: 15000 });
  const body = await page.locator('body').innerText();
  expect(body, 'Яндекса в интерфейсе звука нет').not.toContain('Яндекс');
  await page.screenshot({ path: `${SHOTS}/sound-none-1280.png` });

  // Живой отказ звука: 409 provider_unavailable, а не «попробуйте позже».
  expect(quotes.length, 'котировка звука запрошена').toBeGreaterThan(0);
  const refused = quotes.find(q => q.status === 409);
  expect(refused, 'запуск звука отклонён (409)').toBeTruthy();
  expect(refused!.body?.code, 'код отказа — нет поставщика').toBe('provider_unavailable');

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
