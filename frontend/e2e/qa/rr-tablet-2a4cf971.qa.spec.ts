import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import { mkdirSync, readFileSync } from 'node:fs';
import { collectConsoleErrors } from './helpers';

// ПП-проверка площадки Russia Running на 2a4cf971 (X-Build 20261212-073557).
// Ключи, провайдеры, типы и профили не меняются, GPT не включается, «Освободить» не жмётся.
// Записи ровно две и обе обратимые: срок хранения QA-чата (1 час → назад «Бессрочно»)
// и черновики звука/видео для панелей редакторов (удаляются в afterAll) — без них
// причину «нечем запускать» не увидеть, ровно как в прошлой ПП-проверке площадки.
//
// Проверяем живьём:
//  1. Планшет 768×1024: меню срока, шторка «⋯» открываются шторкой; пункты срабатывают
//     (шторка → диалог переименования, шторка → меню срока, выбор срока применяется).
//  2. Планшет 1024×768: то же единое правило (порог шапки < 1000 — здесь десктопные
//     карточки, как и задумано релизом: «на 600 и 1000+ поведение прежнее»), пункты
//     так же срабатывают.
//  3. Каталог моделей: /api/models не пуст, GPT нет, opencode доступен; чип модели
//     называет модель из каталога (поле name), а не технический id.
//  4. Медиа не включено: каталоги звука и видео пусты, Яндекса в каталоге звука нет,
//     панели «Звук» и «Видео» называют причину «нет доступного поставщика».
//  5. Смоук: ошибок консоли и failed-запросов сверх штатных нет.

const SHOTS = '/home/an/Sources/ClaudeCodeServer/.cc-attachments/qa-rr-2a4cf971-tablet';
const PASS_FILE = '/home/an/Sources/ClaudeCodeServer/.cc-attachments/qa-keys/admin.pass';
const STAND = 'https://87.228.24.16.sslip.io';
const EXPECTED_BUILD = '20261212-073557';
// Личный чат админа площадки (без проекта): «Р49 · проверка aihome-local».
const CHAT = 'd6520a81-056c-437c-8e87-3db1c00b763f';

test.use({ baseURL: STAND });

let request: APIRequestContext;
let token: string;
let expiresBefore: number | null = null;
let audioBefore = new Set<string>();
let videoBefore = new Set<string>();
let contextBefore: { primary?: { kind?: string; ref?: Record<string, unknown> } | null } | null = null;

const NOISE = (e: string) =>
  /net::ERR_(NETWORK_CHANGED|ABORTED|FAILED)/.test(e) ||
  /\/api\/yandex\/account/.test(e) ||
  /\/api\/providers\/[^/]+\/balance/.test(e) ||
  /\/api\/(audio|video)-editor\/[^\s]*\/quote/.test(e);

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

async function chatState(): Promise<{ expiresAfterMinutes: number | null; model: string }> {
  const all = await getJson<Array<{ id: string; expiresAfterMinutes: number | null; model: string }>>('/api/chats');
  const c = all.find(x => x.id === CHAT);
  expect(c, 'QA-чат на месте').toBeTruthy();
  return c!;
}

async function setExpiry(minutes: number | null): Promise<void> {
  const r = await request.patch(`/api/chats/${CHAT}`, {
    headers: authHeaders(), data: { expiresAfterMinutes: minutes },
  });
  expect(r.ok(), `PATCH срока → ${r.status()} ${r.ok() ? '' : await r.text()}`).toBeTruthy();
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

async function gotoApp(page: Page, path: string) {
  for (let attempt = 1; attempt <= 3; attempt++) {
    try { await page.goto(path, { waitUntil: 'domcontentloaded' }); } catch { /* повторим */ }
    try {
      await page.waitForSelector('[data-testid="chat-panel"]', { timeout: 30000 });
      return;
    } catch { /* ещё попытка */ }
  }
  throw new Error(`панель чата не отрисовалась за три попытки: ${path}`);
}

async function shot(page: Page, name: string) {
  await page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage: false });
}

const dialogCount = (page: Page) => page.locator('[role="dialog"]').count();

async function openOverflow(page: Page) {
  await page.locator('button[aria-label="Ещё действия"]').first().click();
  await page.waitForTimeout(500);
}

test.describe.configure({ mode: 'serial' });

test.beforeAll(async ({ playwright, baseURL }) => {
  request = await playwright.request.newContext({ baseURL, ignoreHTTPSErrors: true });
  const password = readFileSync(PASS_FILE, 'utf8').trim();
  const res = await request.post('/api/auth/login', { data: { username: 'admin', password } });
  expect(res.ok(), `вход admin на площадке (${res.status()})`).toBeTruthy();
  token = (await res.json()).token as string;
  mkdirSync(SHOTS, { recursive: true });
  expiresBefore = (await chatState()).expiresAfterMinutes;

  const a = await getJson<{ threads: Array<{ id: string }> }>(`/api/audio-editor/chats/${CHAT}/threads`);
  audioBefore = new Set(a.threads.map(t => t.id));
  const v = await getJson<{ scenes: Array<{ sceneId: string }> }>(`/api/video-editor/chats/${CHAT}/scenes`);
  videoBefore = new Set(v.scenes.map(s => s.sceneId));
  contextBefore = await getJson(`/api/chats/${CHAT}/context`);
});

test.afterAll(async () => {
  // Возврат срока и удаление черновиков, заведённых проверкой (удаление требует ревизию).
  try {
    if ((await chatState()).expiresAfterMinutes !== expiresBefore) await setExpiry(expiresBefore);
  } catch { /* площадка недоступна */ }
  const createdAudio = new Set<string>();
  const createdVideo = new Set<string>();
  try {
    for (let i = 0; i < 10; i++) {
      const st = await getJson<{ revision: number; threads: Array<{ id: string }> }>(`/api/audio-editor/chats/${CHAT}/threads`);
      const next = st.threads.find(t => !audioBefore.has(t.id));
      if (!next) break;
      createdAudio.add(next.id);
      await request.delete(`/api/audio-editor/chats/${CHAT}/threads/${next.id}?revision=${st.revision}`, { headers: authHeaders() });
    }
    for (let i = 0; i < 10; i++) {
      const st = await getJson<{ revision: number; scenes: Array<{ sceneId: string }> }>(`/api/video-editor/chats/${CHAT}/scenes`);
      const next = st.scenes.find(s => !videoBefore.has(s.sceneId));
      if (!next) break;
      createdVideo.add(next.sceneId);
      await request.delete(`/api/video-editor/chats/${CHAT}/scenes/${next.sceneId}?revision=${st.revision}`, { headers: authHeaders() });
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

test('сборка площадки — 2a4cf971 / X-Build 20261212-073557', async () => {
  const r = await request.get('/api/health');
  expect(r.status(), 'health площадки').toBe(204);
  expect(r.headers()['x-build'], 'X-Build').toBe(EXPECTED_BUILD);
});

test('каталог моделей: не пуст, GPT нет, opencode доступен', async () => {
  const d = await getJson<{
    models: Array<{ value: string; provider: string; name?: string }>;
    providers: Record<string, { configured: boolean; available: boolean }>;
    assignments: Record<string, string>;
  }>('/api/models');
  const gpt = d.models.filter(m => m.provider === 'gpt' || /gpt/i.test(m.value));
  console.log(`PROBE MODELS ${JSON.stringify({
    count: d.models.length, gpt: gpt.map(m => m.value),
    opencode: d.providers.opencode, gptProvider: d.providers.gpt, assignments: d.assignments,
  })}`);
  expect(d.models.length, 'каталог моделей не пуст').toBeGreaterThan(0);
  expect(gpt, 'GPT-моделей в каталоге нет (провайдер без ключа)').toEqual([]);
  expect(d.providers.gpt?.configured, 'провайдер gpt не настроен').toBe(false);
  expect(d.providers.opencode?.available, 'opencode доступен').toBe(true);
});

test('медиа не включено: каталоги звука и видео пусты, Яндекса нет', async () => {
  const audio = await getJson<{ providers: Array<{ key: string }> }>(`/api/audio-editor/chats/${CHAT}/catalog`);
  const video = await getJson<{ providers: Array<{ key: string }> }>(`/api/video-editor/chats/${CHAT}/catalog`);
  console.log(`PROBE MEDIA ${JSON.stringify({ audio, video })}`);
  expect(audio.providers, 'каталог звука пуст — медиа не включено').toEqual([]);
  expect(video.providers, 'каталог видео пуст — медиа не включено').toEqual([]);
  const text = JSON.stringify(audio).toLowerCase();
  expect(text.includes('yandex') || text.includes('яндекс'), 'Яндекса в каталоге звука нет').toBe(false);
});

async function tabletScenario(page: Page, w: number, h: number, tag: string, mobileForm: boolean) {
  const errors = collectConsoleErrors(page, { withUrls: true });
  const failed: string[] = [];
  page.on('requestfailed', req => failed.push(`${req.method()} ${req.url()} :: ${req.failure()?.errorText}`));

  await page.setViewportSize({ width: w, height: h });
  await presets(page, token);
  await blockExternal(page);
  await gotoApp(page, `/#/chats/${CHAT}`);
  await page.waitForTimeout(1000);
  await shot(page, `${tag}-chat`);

  // Чип модели композера: имя из каталога (поле name), а не технический id
  const chip = page.locator('button[aria-label^="Модель: "]').first();
  await expect(chip, 'чип модели в композере').toBeVisible({ timeout: 20000 });
  const chipLabel = (await chip.getAttribute('aria-label')) ?? '';
  const catalog = await getJson<{ models: Array<{ value: string; name?: string }> }>('/api/models');
  const sessionModel = (await chatState()).model;
  const catalogName = catalog.models.find(m => m.value === sessionModel)?.name ?? null;
  await shot(page, `${tag}-model-chip`);
  console.log(`PROBE ${tag} CHIP ${JSON.stringify({ chipLabel, sessionModel, catalogName })}`);
  expect(chipLabel, 'чип называет модель из каталога').toContain(catalogName ?? '__нет имени в каталоге__');

  // «⋯»: на 768 — шторка (role=dialog), на 1024 — десктопная карточка. Одно правило шапки.
  await openOverflow(page);
  const overflowDialogs = await dialogCount(page);
  const overflowText = (await page.locator('body').innerText()).replace(/\s+/g, ' ');
  await shot(page, `${tag}-overflow`);
  console.log(`PROBE ${tag} OVERFLOW ${JSON.stringify({ overflowDialogs, mobileForm })}`);
  expect(overflowText, 'в меню «⋯» есть «Переименовать»').toContain('Переименовать');
  expect(overflowText, 'в меню «⋯» есть «Срок хранения»').toContain('Срок хранения');
  if (mobileForm) expect(overflowDialogs, '«⋯» на планшете — шторка (role=dialog)').toBeGreaterThan(0);
  else expect(overflowDialogs, '«⋯» на 1024 — десктопная карточка, а не шторка').toBe(0);

  // Пункт «Переименовать» — переход в диалог, а не «закрылось и всё»
  await page.getByText('Переименовать', { exact: true }).first().click();
  await page.waitForTimeout(700);
  const renameOpen = await page.getByRole('dialog').filter({ hasText: 'Переименовать чат' }).count() > 0
    || await page.getByText('Переименовать чат', { exact: true }).count() > 0;
  await shot(page, `${tag}-rename-dialog`);
  console.log(`PROBE ${tag} RENAME ${JSON.stringify({ renameOpen })}`);
  expect(renameOpen, 'пункт «Переименовать» открыл диалог').toBe(true);
  await page.keyboard.press('Escape');
  await page.waitForTimeout(400);

  // «Срок хранения» из «⋯» — меню срока открывается (к8, дефект 926cfaf9)
  await openOverflow(page);
  await page.getByText('Срок хранения', { exact: true }).first().click();
  await page.waitForTimeout(700);
  const expiryFromOverflowOpen = await page.getByText('Бессрочно', { exact: true }).count() > 0;
  const expiryDialogs = await dialogCount(page);
  await shot(page, `${tag}-expiry-from-overflow`);
  console.log(`PROBE ${tag} EXPIRY-FROM-OVERFLOW ${JSON.stringify({ expiryFromOverflowOpen, expiryDialogs })}`);
  expect(expiryFromOverflowOpen, 'пункт «Срок хранения» открыл меню срока').toBe(true);
  if (mobileForm) expect(expiryDialogs, 'меню срока на планшете — шторка').toBeGreaterThan(0);

  if (tag === '768') {
    // Пункт меню срока срабатывает: «1 час» применяется на сервере и виден в шапке.
    await page.getByText('1 час', { exact: true }).first().click();
    await page.waitForTimeout(1200);
    expect((await chatState()).expiresAfterMinutes, 'выбор «1 час» применён на сервере').toBe(60);
    const headTitle = await page.locator('button[title^="Временный чат"]').first().getAttribute('title');
    console.log(`PROBE 768 EXPIRY-APPLIED ${JSON.stringify({ headTitle })}`);
    expect(headTitle, 'шапка показывает временный чат').toBeTruthy();
    await shot(page, '768-expiry-applied');
    // Назад в «Бессрочно» тем же меню: состояние площадки не меняем.
    await page.locator('button[title^="Временный чат"]').first().click();
    await page.waitForTimeout(600);
    await page.getByText('Бессрочно', { exact: true }).first().click();
    await page.waitForTimeout(1200);
    expect((await chatState()).expiresAfterMinutes, 'срок возвращён в «Бессрочно»').toBe(expiresBefore);
  } else {
    await page.keyboard.press('Escape');
    await page.waitForTimeout(300);
  }

  // Кнопка срока в ряду шапки открывается по тому же правилу
  const expiryBtn = page.locator('button[title^="Чат хранится бессрочно"], button[title^="Временный чат"]').first();
  const hasExpiryBtn = await expiryBtn.count() > 0;
  if (hasExpiryBtn) {
    await expiryBtn.click();
    await page.waitForTimeout(600);
    const expiryOpen = await page.getByText('Бессрочно', { exact: true }).count() > 0;
    const btnDialogs = await dialogCount(page);
    await shot(page, `${tag}-expiry-direct`);
    console.log(`PROBE ${tag} EXPIRY-DIRECT ${JSON.stringify({ expiryOpen, btnDialogs })}`);
    expect(expiryOpen, 'кнопка срока открывает меню срока').toBe(true);
    if (mobileForm) expect(btnDialogs, 'меню срока кнопкой — шторка').toBeGreaterThan(0);
    await page.keyboard.press('Escape');
    await page.waitForTimeout(300);
  }

  // Меню «＋» композера: ярлыки «Звук» и «Видео» есть (редакторы открываются),
  // но запускать нечем — это проверит отдельный сценарий панелей.
  const plus = page.locator('button[aria-haspopup="menu"]').first();
  let plusItems = { attach: 0, audio: 0, video: 0, image: 0 };
  if (await plus.count() > 0) {
    await plus.click();
    await page.waitForTimeout(500);
    plusItems = {
      attach: await page.getByText('Прикрепить файл', { exact: true }).count(),
      audio: await page.getByText('Звук', { exact: true }).count(),
      video: await page.getByText('Видео', { exact: true }).count(),
      image: await page.getByText('Картинка', { exact: true }).count(),
    };
    await shot(page, `${tag}-plus`);
    await page.keyboard.press('Escape');
    await page.waitForTimeout(200);
  }
  console.log(`PROBE ${tag} PLUS ${JSON.stringify(plusItems)}`);

  const significant = errors.filter(e => !NOISE(e));
  const failedSignificant = failed.filter(e => !NOISE(e));
  console.log(`PROBE ${tag} ERRORS ${JSON.stringify({ errors: significant, failed: failedSignificant })}`);
  expect(significant, 'ошибок консоли сверх штатных нет').toEqual([]);
  expect(failedSignificant, 'failed-запросов сверх штатных нет').toEqual([]);
}

test('планшет 768×1024: шторки и срабатывающие пункты', async ({ page }) => {
  await tabletScenario(page, 768, 1024, '768', true);
});

test('планшет 1024×768: то же правило, пункты срабатывают', async ({ page }) => {
  await tabletScenario(page, 1024, 768, '1024', false);
});

test('телефон 390: чип «Чем» мобильной губы называет модель из каталога', async ({ page }) => {
  await presets(page, token);
  await blockExternal(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await gotoApp(page, `/#/chats/${CHAT}`);
  await page.waitForTimeout(1200);
  const lip = page.locator('button[aria-label^="Чем отвечает: "]').first();
  await expect(lip, 'чип «Чем» мобильной губы').toBeVisible({ timeout: 20000 });
  const label = (await lip.getAttribute('aria-label')) ?? '';
  const catalog = await getJson<{ models: Array<{ value: string; name?: string }> }>('/api/models');
  const model = (await chatState()).model;
  const catalogName = catalog.models.find(m => m.value === model)?.name ?? '';
  await shot(page, '390-cheem-chip');
  console.log(`PROBE 390 CHEEM ${JSON.stringify({ label, catalogName })}`);
  expect(label, 'чип «Чем» называет модель из каталога, а не id').toContain(catalogName);
});

test('Звук и Видео: панели открываются, запускать нечем — причина названа', async ({ page }) => {
  const errors = collectConsoleErrors(page, { withUrls: true });
  await presets(page, token);
  await blockExternal(page);
  await page.setViewportSize({ width: 768, height: 1024 });
  await gotoApp(page, `/#/chats/${CHAT}`);
  await page.waitForTimeout(1200);

  // Звук: черновик открывает панель «Контекст», исполнителя нет — причина в «Чем».
  const plus = page.locator('button[aria-haspopup="menu"]').first();
  await plus.click();
  await page.waitForTimeout(400);
  await page.getByText('Звук', { exact: true }).last().click();
  const panel = page.locator('[data-context-panel]');
  await expect(panel, 'панель «Контекст» открылась черновиком звука').toBeVisible({ timeout: 30000 });
  await expect(page.getByText('Чем', { exact: false }).first()).toBeVisible({ timeout: 20000 });
  await page.locator('[data-ctx-exec]').first().click();
  const reason = page.getByText('Нет доступного поставщика для этой операции').first();
  await expect(reason, 'причина «нет поставщика» названа для звука').toBeVisible({ timeout: 15000 });
  await shot(page, '768-sound-no-provider');
  expect(await page.locator('body').innerText(), 'Яндекса в интерфейсе звука нет').not.toContain('Яндекс');
  // Панель «Контекст» — шторка поверх композера: закрываем кнопкой, иначе «＋» не нажать.
  await page.keyboard.press('Escape');
  await page.waitForTimeout(300);
  const panelClose = page.locator('button[title^="Закрыть панель"]').first();
  if (await panelClose.count() > 0) await panelClose.click();
  await page.waitForTimeout(600);
  await expect(panel, 'панель «Контекст» закрыта').toBeHidden({ timeout: 10000 });

  // Видео: сцена заводится, снимать нечем — причина на сером чипе «Снять».
  await plus.click();
  await page.waitForTimeout(400);
  await page.getByText('Видео', { exact: true }).last().click();
  await page.waitForTimeout(2500);
  const toolbar = page.getByRole('toolbar', { name: 'Контекст хода' });
  await expect(toolbar.getByRole('button').first(), 'чип сцены в строке контекста').toBeVisible({ timeout: 30000 });
  await expect(toolbar.getByRole('button').first(), 'основной объект — сцена').toContainText('Сцена');
  const shoot = page.getByRole('radiogroup', { name: 'Что сделает запуск' }).getByRole('radio', { name: 'Снять' });
  await expect(shoot, 'съёмка без поставщиков недоступна').toBeDisabled();
  const shootReason = (await shoot.getAttribute('title')) ?? '';
  console.log(`PROBE VIDEO ${JSON.stringify({ shootReason })}`);
  expect(shootReason.length, 'у недоступной съёмки названа причина').toBeGreaterThan(3);
  expect(shootReason, 'это не «попробуйте позже»').not.toMatch(/попробуйте позже/i);
  await toolbar.getByRole('button').first().click();
  await expect(panel, 'панель «Контекст» видео открылась').toBeVisible({ timeout: 20000 });
  await shot(page, '768-video-scene');

  expect(errors.filter(e => !NOISE(e)), 'ошибок консоли сверх штатных нет').toEqual([]);
});
