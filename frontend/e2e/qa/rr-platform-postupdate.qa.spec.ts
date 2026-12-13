import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import { mkdirSync, readFileSync } from 'node:fs';
import { collectConsoleErrors } from './helpers';

// ПП-проверка площадки Russia Running после выкатки e651c2b14 (X-Build 20261211-211513).
// Только чтение настроек: ключи, типы медиа и деплой не меняются. Единственная запись —
// черновик «Звук» и черновик сцены «Видео» в личном чате админа: без них экраны редакторов
// не открыть; в afterAll оба удаляются, контекст чата снимается.
//
// Проверяем живьём:
//  1. «Голоса» без ключа Яндекса: источник строк «Где работает» — серверный каталог звука;
//     каталог обязан не содержать поставщика yandex (иначе строка появилась бы).
//  2. Видео и звук не включены: каталоги поставщиков пусты, шлюз открыт только под «image».
//  3. «Шлюз медиа» в «Применение»: 7 инсталляций, лимиты, связь с шлюзом; «Ферма → Доступ» —
//     проверяем, открывается ли она на площадке (при configured=false её нет — фиксируем факт).
//  4. Смоук: панель «Звук» открывается, операций запуска нет — причина названа в «Чем».

const SHOTS = '/home/an/Sources/ClaudeCodeServer/.cc-attachments/qa-rr-20261211';
const PASS_FILE = '/home/an/Sources/ClaudeCodeServer/.cc-attachments/qa-keys/admin.pass';
const STAND = 'https://87.228.24.16.sslip.io';
const EXPECTED_BUILD = '20261211-211513';
// Личный чат админа площадки (без проекта): «Р49 · проверка aihome-local».
const CHAT = 'd6520a81-056c-437c-8e87-3db1c00b763f';
// Админ-API шлюза держит на площадке 7 ключей, выпущенных прошлыми QA; они отозваны.
const EXPECTED_INSTALLS = 7;

test.use({ baseURL: STAND });

let request: APIRequestContext;
let token: string;
let audioBefore = new Set<string>();
let videoBefore = new Set<string>();
let contextBefore: { primary?: { kind?: string; ref?: Record<string, unknown> } | null } | null = null;

const NOISE = (e: string) =>
  /net::ERR_(NETWORK_CHANGED|ABORTED|FAILED)/.test(e) ||
  /\/api\/yandex\/account/.test(e) ||
  // Баланс провайдера aihome-local ручки не имеет — платформа-провайдер без счёта.
  /\/api\/providers\/[^/]+\/balance/.test(e) ||
  // Ожидаемый отказ котировки звука/видео на площадке без поставщиков — проверяем его отдельно.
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

// Внешние домены не нужны (шрифты и прочее), свой стенд оставляем.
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

async function openApplyTab(page: Page) {
  await gotoApp(page, '/#/models');
  await expect(page.getByText('Модели и расход', { exact: true }).first()).toBeVisible({ timeout: 30000 });
  await page.getByRole('button', { name: 'Применение', exact: true }).first().click();
  await expect(page.locator('[data-testid="mg-issue"]')).toBeVisible({ timeout: 20000 });
}

// Меню «＋» композера: у взрослого чата это меню ярлыков «Картинка/Звук/Видео».
async function openPlusMenu(page: Page) {
  const plus = page.locator('button[aria-haspopup="menu"]').first();
  await expect(plus).toBeVisible({ timeout: 20000 });
  await plus.click();
}

async function clickPlusItem(page: Page, label: string) {
  await openPlusMenu(page);
  await page.getByText(label, { exact: true }).first().click();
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
  // Уборка: черновики, заведённые проверкой, и контекст, если он указывает на них.
  // DELETE в обоих редакторах требует актуальную ревизию: 409 — перечитать и повторить.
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

test('API-факты релиза: X-Build, режим шлюза, каталоги поставщиков', async () => {
  const health = await request.get('/api/health');
  expect([200, 204]).toContain(health.status());
  expect(health.headers()['x-build'], 'X-Build площадки').toBe(EXPECTED_BUILD);

  const stats = await getJson<{ configured: boolean }>('/api/local-model/stats');
  expect(stats.configured, 'локальная текстовая модель площадки не настроена').toBe(false);

  const media = await getJson<{ mode: string; gatewayUrl: string | null }>('/api/admin/local-media/settings');
  expect(media.mode, 'режим поставщика картинок — шлюз').toBe('gateway');

  const gw = await getJson<{ installations: Array<{ name: string; revoked: boolean; limits: { maxRequestsPerMinute: number; maxConcurrentRequests: number; allowedKinds: string[] } }> }>(
    '/api/admin/media-gateway/installations');
  expect(gw.installations.length, 'число инсталляций шлюза').toBe(EXPECTED_INSTALLS);
  for (const i of gw.installations) {
    expect(i.limits.allowedKinds, `типы медиа ключа ${i.name}`).toEqual(['image']);
    expect(i.limits.maxRequestsPerMinute).toBeGreaterThan(0);
    expect(i.limits.maxConcurrentRequests).toBeGreaterThan(0);
  }

  // «Голоса»: строки «Где работает» строятся только из каталога сервера. Яндекса в нём нет.
  const audio = await getJson<{ providers: Array<{ key: string }> }>(`/api/audio-editor/chats/${CHAT}/catalog`);
  expect(audio.providers.map(p => p.key), 'в каталоге звука нет поставщика yandex').not.toContain('yandex');
  expect(audio.providers.length, 'живых поставщиков звука на площадке нет').toBe(0);

  const video = await getJson<{ providers: Array<{ key: string }> }>(`/api/video-editor/chats/${CHAT}/catalog`);
  expect(video.providers.length, 'живых поставщиков видео на площадке нет').toBe(0);
});

test('«Применение»: «Шлюз медиа» показывает 7 инсталляций, лимиты и живую связь', async ({ page }) => {
  const errors = collectConsoleErrors(page, { withUrls: true });
  await presets(page, token);
  await blockExternal(page);
  await page.setViewportSize({ width: 1280, height: 900 });
  await openApplyTab(page);

  // Стратегия честно говорит, что локальной модели нет — этим же живёт видимость «Фермы».
  await expect(page.getByText('Локальная модель не настроена.', { exact: false }).first()).toBeVisible();

  // Секция «Шлюз медиа»: 7 строк с лимитами, все ключи отозваны (наследие прошлых QA).
  const issue = page.locator('[data-testid="mg-issue"]');
  await issue.scrollIntoViewIfNeeded();
  // Заголовок секции — отдельный div над карточкой; карточка с ключами — следующий сосед.
  const section = page.locator('xpath=//div[normalize-space()="Шлюз медиа"]/following-sibling::div[1]');
  await expect(section).toBeVisible();
  const rows = page.locator('[data-testid^="mg-inst-"]');
  await expect(rows).toHaveCount(EXPECTED_INSTALLS, { timeout: 20000 });
  const sectionText = await section.innerText();
  expect(sectionText, 'лимиты в строках названы').toMatch(/запросов\/мин/);
  expect(sectionText, 'одновременные запросы названы').toMatch(/одновременно/);
  expect(sectionText, 'все ключи прошлых QA отозваны').toContain('Отозвана');
  expect(sectionText, 'в блоке шлюза нет типа «Видео»').not.toContain('Видео');
  expect(sectionText, 'в блоке шлюза нет типа «Аудио»').not.toContain('Аудио');
  expect(sectionText, 'пустого блока «ключей пока нет» нет').not.toContain('Ключей пока нет');
  await page.screenshot({ path: `${SHOTS}/apply-gateway-1280.png` });

  // Живая связь со шлюзом: протокол, число моделей и операций (генерацию не запускаем).
  await page.getByRole('button', { name: 'Проверить связь', exact: true }).first().click();
  const link = page.getByText(/Связь есть/).first();
  await expect(link).toBeVisible({ timeout: 40000 });
  const linkText = await link.innerText();
  expect(linkText, 'протокол назван').toMatch(/протокол \d+/);
  expect(linkText, 'число моделей и операций названо').toMatch(/Моделей: \d+.*операций: \d+/);
  await page.screenshot({ path: `${SHOTS}/apply-gateway-link.png` });

  // «Поставщик картинок»: режим — шлюз, адрес и ключ замаскирован.
  expect(await page.locator('body').innerText()).toContain('Шлюз медиа');

  expect(errors.filter(e => !NOISE(e)), 'ошибок консоли нет').toEqual([]);
});

test('«Ферма → Доступ» при configured=false: панели и «Ключей медиа» нет', async ({ page }) => {
  const errors = collectConsoleErrors(page, { withUrls: true });
  await presets(page, token);
  await blockExternal(page);
  await page.setViewportSize({ width: 1280, height: 900 });
  await gotoApp(page, '/#/home');
  await page.waitForTimeout(4000);

  // Факт площадки: локальная модель не настроена — значка «Ферма» и её вкладки «Доступ» нет.
  expect(await page.locator('button[aria-label^="Ферма"], button[title^="Ферма"]').count(), 'значка «Ферма» нет').toBe(0);
  expect(await page.locator('button[aria-label="Внешний доступ"]').count(), 'вкладки «Доступ» нет').toBe(0);
  const body = await page.locator('body').innerText();
  expect(body.includes('Ключи медиа'), 'блока «Ключи медиа» нет').toBe(false);
  await page.screenshot({ path: `${SHOTS}/home-no-farm-1280.png` });

  // 360: в меню «Ещё» пункта «Ферма» тоже нет, горизонтального переполнения нет.
  await page.setViewportSize({ width: 360, height: 800 });
  await page.waitForTimeout(1500);
  const more = page.locator('button[aria-label^="Ещё"], button[title^="Ещё"]').first();
  if (await more.count()) {
    await more.evaluate((el: HTMLElement) => el.click());
    await page.waitForTimeout(800);
  }
  expect(await page.getByText('Ферма', { exact: true }).count(), 'пункта «Ферма» в меню нет').toBe(0);
  const m = await page.evaluate(() => {
    const measure = (el: HTMLElement | null) => el
      ? { cw: el.clientWidth, sw: el.scrollWidth, overflow: el.scrollWidth > el.clientWidth + 1 } : null;
    return { doc: measure(document.documentElement), body: measure(document.body) };
  });
  expect(m.doc!.overflow, 'документ без горизонтального переполнения').toBe(false);
  await page.screenshot({ path: `${SHOTS}/home-no-farm-360.png` });

  expect(errors.filter(e => !NOISE(e)), 'ошибок консоли нет').toEqual([]);
});

test('Звук: панель открывается, запускать нечем — причина в «Чем»', async ({ page }) => {
  const errors = collectConsoleErrors(page, { withUrls: true });
  await presets(page, token);
  await blockExternal(page);
  await page.setViewportSize({ width: 1280, height: 900 });
  await gotoApp(page, `/#/chats/${CHAT}`);
  await page.waitForTimeout(2500);

  // Отказы котировки звука: на площадке без поставщиков панель сама спрашивает цену.
  const quotes: Array<{ status: number; body?: { code?: string; error?: string } }> = [];
  page.on('response', r => {
    if (!r.url().endsWith('/quote') || !r.url().includes('/audio-editor/')) return;
    void r.json().then(body => quotes.push({ status: r.status(), body })).catch(() => quotes.push({ status: r.status() }));
  });

  await clickPlusItem(page, 'Звук');

  // Черновик «Новый звук» открывает панель «Контекст» сам (createDraft + autoReveal).
  const panel = page.locator('[data-context-panel]');
  await expect(panel).toBeVisible({ timeout: 30000 });
  await expect(page.getByText('Чем', { exact: false }).first()).toBeVisible({ timeout: 20000 });
  await page.screenshot({ path: `${SHOTS}/sound-panel-1280.png` });

  // «Чем» → список исполнителей: «Авто» недоступно с понятной причиной, поставщиков нет.
  await page.locator('[data-ctx-exec]').first().click();
  await expect(page.getByText('Нет доступного поставщика для этой операции').first()).toBeVisible({ timeout: 15000 });
  const body = await page.locator('body').innerText();
  expect(body, 'Яндекса в интерфейсе звука нет').not.toContain('Яндекс');
  await page.screenshot({ path: `${SHOTS}/sound-executor-none-1280.png` });

  // Живой отказ: запрос генерации отклонён сервером с понятным кодом, а не «попробуйте позже».
  expect(quotes.length, 'котировка звука запрошена').toBeGreaterThan(0);
  const refused = quotes.find(q => q.status === 409);
  expect(refused, 'запуск звука отклонён (409)').toBeTruthy();
  expect(refused!.body?.code, 'код отказа — нет поставщика').toBe('provider_unavailable');
  expect(refused!.body?.error, 'причина отказа названа').toBeTruthy();

  expect(errors.filter(e => !NOISE(e)), 'ошибок консоли нет').toEqual([]);
});

test('Видео: сцену завести можно, снимать нечем — моделей нет', async ({ page }) => {
  const errors = collectConsoleErrors(page, { withUrls: true });
  await presets(page, token);
  await blockExternal(page);
  await page.setViewportSize({ width: 1280, height: 900 });
  await gotoApp(page, `/#/chats/${CHAT}`);
  await page.waitForTimeout(2500);

  // Отказы котировки видео (если панель её запросит) — фиксируем код и текст.
  const quotes: Array<{ status: number; body?: { code?: string; error?: string } }> = [];
  page.on('response', r => {
    if (!r.url().endsWith('/quote') || !r.url().includes('/video-editor/')) return;
    void r.json().then(body => quotes.push({ status: r.status(), body })).catch(() => quotes.push({ status: r.status() }));
  });

  await clickPlusItem(page, 'Видео');
  // Сцена становится основным объектом контекста; открываем панель кликом по чипу.
  // Строка контекста на сборке площадки — toolbar «Контекст хода», первый чип — основной объект.
  const toolbar = page.getByRole('toolbar', { name: 'Контекст хода' });
  await expect(toolbar.getByRole('button').first()).toBeVisible({ timeout: 30000 });
  await expect(toolbar.getByRole('button').first()).toContainText('Сцена');
  // Съёмка в строке недоступна: моделей нет — «Снять» выключено.
  await expect(
    page.getByRole('radiogroup', { name: 'Что сделает запуск' }).getByRole('radio', { name: 'Снять' }),
  ).toBeDisabled();
  await toolbar.getByRole('button').first().click();
  const panel = page.locator('[data-context-panel]');
  await expect(panel).toBeVisible({ timeout: 20000 });
  await page.screenshot({ path: `${SHOTS}/video-panel-1280.png` });

  // Причина недоступности съёмки названа в подсказке серого чипа «Снять» (не «попробуйте позже»).
  // На голой сцене без кадров первая причина — кадры; каталог поставщиков пуст (проверено по API),
  // поэтому съёмка недоступна в любом случае.
  const shoot = page.getByRole('radiogroup', { name: 'Что сделает запуск' }).getByRole('radio', { name: 'Снять' });
  const chipReason = (await shoot.getAttribute('title')) ?? '';
  expect(chipReason.length, 'у недоступной съёмки названа причина').toBeGreaterThan(3);
  expect(chipReason, 'это не «попробуйте позже»').not.toMatch(/попробуйте позже/i);
  await page.screenshot({ path: `${SHOTS}/video-shoot-disabled-1280.png` });

  // Редактор сцены открывается (смоук вертикали): текст, звук клипа, «Готово».
  await panel.getByRole('button', { name: 'Редактор сцены', exact: true }).click();
  await expect(page.getByRole('heading', { name: /Сцена · Сцена/ })).toBeVisible({ timeout: 20000 });
  await page.screenshot({ path: `${SHOTS}/video-editor-1280.png` });

  // Котировка съёмки не проходит ни разу: либо отказ с кодом, либо её вовсе не спрашивали.
  expect(quotes.some(q => q.status === 200), 'котировка съёмки не проходит').toBe(false);
  for (const q of quotes) {
    expect(q.status, 'отказ котировки — 4xx').toBeGreaterThanOrEqual(400);
    expect(q.body?.code ?? q.body?.error, 'причина отказа названа').toBeTruthy();
  }

  expect(errors.filter(e => !NOISE(e)), 'ошибок консоли нет').toEqual([]);
});
