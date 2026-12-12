import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import { mkdirSync, readFileSync } from 'node:fs';
import { collectConsoleErrors } from './helpers';

// ПП-проверка площадки Russia Running на da809e94 (X-Build 20261212-082920):
// «Приватный чат» на планшете (шторка 768 / карточка 1024) и независимый взгляд
// на порог шапки. Только чтение настроек: ключи, провайдеры, типы и профили не меняются,
// медиа не включается, «Освободить» не жмётся, проекты и чаты не удаляются.
// Единственная запись — срок QA-чата («1 час»), сразу возвращается в исходное значение.
//
// Что проверяем живьём:
//  1. Сборка площадки и её состояние для «Приватного чата»: у админа нет ни одного
//     доступного проекта (/api/projects → []), все чаты личные (projectId=null),
//     флаг shared-projects у админа выключен. Тумблер по построению не рендерится —
//     это и есть причина, почему пункт 1 постановки на этой площадке не проверяется.
//  2. Планшет 768×1024: «⋯» и меню срока — шторки (role=dialog), пункты срабатывают
//     (переименование открывает диалог, «1 час» применяется на сервере и возвращается).
//  3. Планшет 1024×768: те же пункты, но форма — десктопные карточки (role=dialog=0).
//  4. Медиа не включено (каталоги звука/видео пусты), ошибок консоли нет.

const SHOTS = '/home/an/Sources/ClaudeCodeServer/.cc-attachments/qa-rr-private-da809e94';
const PASS_FILE = '/home/an/Sources/ClaudeCodeServer/.cc-attachments/qa-keys/admin.pass';
const STAND = 'https://87.228.24.16.sslip.io';
const EXPECTED_BUILD = '20261212-082920';
// Личный чат админа площадки (вне проекта): «Р49 · проверка aihome-local».
const CHAT = 'd6520a81-056c-437c-8e87-3db1c00b763f';

test.use({ baseURL: STAND });

let request: APIRequestContext;
let token: string;
let userId: string | null = null;
let expiresBefore: number | null = null;

const NOISE = (e: string) =>
  /net::ERR_(NETWORK_CHANGED|ABORTED|FAILED)/.test(e) ||
  /\/api\/yandex\/account/.test(e) ||
  /\/api\/providers\/[^/]+\/balance/.test(e);

function authHeaders() {
  return { Authorization: `Bearer ${token}` };
}

async function getJson<T>(path: string): Promise<T> {
  const r = await request.get(path, { headers: authHeaders() });
  expect(r.ok(), `GET ${path} → ${r.status()}`).toBeTruthy();
  return (await r.json()) as T;
}

async function chatState(): Promise<{ expiresAfterMinutes: number | null; model: string; projectId: string | null }> {
  const all = await getJson<Array<{ id: string; expiresAfterMinutes: number | null; model: string; projectId: string | null }>>('/api/chats');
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

async function presets(page: Page, tk: string, uid: string | null) {
  await page.addInitScript((args: { tk: string; uid: string | null }) => {
    localStorage.setItem('cc_token', args.tk);
    localStorage.setItem('cc_role', 'admin');
    localStorage.setItem('cc_username', 'admin');
    // readStoredUserId читает именно cc_user_id: без него тумблер приватности
    // не отрисовался бы даже в общем проекте — проверка была бы неправдивой
    if (args.uid) localStorage.setItem('cc_user_id', args.uid);
  }, { tk, uid });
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
  try {
    userId = (await getJson<{ userId?: string }>('/api/auth/me')).userId ?? null;
  } catch { userId = null; }
  mkdirSync(SHOTS, { recursive: true });
  expiresBefore = (await chatState()).expiresAfterMinutes;
});

test.afterAll(async () => {
  try {
    if ((await chatState()).expiresAfterMinutes !== expiresBefore) await setExpiry(expiresBefore);
  } catch { /* площадка недоступна */ }
  await request?.dispose();
});

test('сборка площадки и предусловие «Приватного чата»', async () => {
  const health = await request.get('/api/health');
  expect(health.status(), 'health площадки').toBe(204);
  expect(health.headers()['x-build'], 'X-Build').toBe(EXPECTED_BUILD);

  const projects = await getJson<Array<{ id: string; name: string }>>('/api/projects');
  const flags = await getJson<{ values: Record<string, boolean> }>('/api/feature-flags');
  const chats = await getJson<Array<{ id: string; projectId: string | null }>>('/api/chats');
  const projectChats = chats.filter(c => !!c.projectId);
  console.log(`PROBE PRECONDITION ${JSON.stringify({
    projects: projects.map(p => p.name), projectCount: projects.length,
    sharedProjectsFlag: flags.values['shared-projects'] ?? null,
    projectChats: projectChats.length, chats: chats.length, adminUserId: userId,
  })}`);

  // Из этого набора следует, что общий проект на площадке недостижим для админа:
  // ни одного доступного проекта нет, все чаты личные, флаг общих проектов выключен.
  expect(projects.length, 'у админа площадки нет доступных проектов').toBe(0);
  expect(projectChats.length, 'все чаты админа — личные (вне проектов)').toBe(0);
  expect(flags.values['shared-projects'] ?? false, 'флаг shared-projects у админа выключен').toBe(false);
  expect((await chatState()).projectId, 'QA-чат вне проекта').toBeNull();
});

async function tabletScenario(page: Page, w: number, h: number, tag: string, sheetForm: boolean) {
  const errors = collectConsoleErrors(page, { withUrls: true });
  const failed: string[] = [];
  page.on('requestfailed', req => failed.push(`${req.method()} ${req.url()} :: ${req.failure()?.errorText}`));

  await page.setViewportSize({ width: w, height: h });
  await presets(page, token, userId);
  await blockExternal(page);
  await gotoApp(page, `/#/chats/${CHAT}`);
  await page.waitForTimeout(1200);
  await shot(page, `${tag}-chat`);

  // Тумблер «Приватный чат»: на площадке его нет — фиксируем факт и причину.
  const privateText = await page.getByText('Приватный чат', { exact: false }).count();
  const privateSwitch = await page.locator('[aria-label="Приватный чат — видите только вы"]').count();
  const privateBtnTitle = await page.locator('button[title*="видимым только вам"], button[title*="видите только вы"]').count();
  console.log(`PROBE ${tag} PRIVATE ${JSON.stringify({ privateText, privateSwitch, privateBtnTitle })}`);
  expect(privateText + privateSwitch + privateBtnTitle, 'тумблера приватности на площадке нет (нет общего проекта)').toBe(0);

  // «⋯»: на 768 — шторка (role=dialog), на 1024 — десктопная карточка
  await openOverflow(page);
  const overflowDialogs = await dialogCount(page);
  const overflowText = (await page.locator('body').innerText()).replace(/\s+/g, ' ');
  await shot(page, `${tag}-overflow`);
  console.log(`PROBE ${tag} OVERFLOW ${JSON.stringify({ overflowDialogs, sheetForm })}`);
  expect(overflowText, 'в меню «⋯» есть «Переименовать»').toContain('Переименовать');
  expect(overflowText, 'в меню «⋯» есть «Срок хранения»').toContain('Срок хранения');
  if (sheetForm) expect(overflowDialogs, '«⋯» на 768 — шторка (role=dialog)').toBeGreaterThan(0);
  else expect(overflowDialogs, '«⋯» на 1024 — карточка, а не шторка').toBe(0);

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

  // «Срок хранения» из «⋯» — меню срока открывается (дефект 926cfaf9)
  await openOverflow(page);
  await page.getByText('Срок хранения', { exact: true }).first().click();
  await page.waitForTimeout(700);
  const expiryOpen = await page.getByText('Бессрочно', { exact: true }).count() > 0;
  const expiryDialogs = await dialogCount(page);
  await shot(page, `${tag}-expiry-from-overflow`);
  console.log(`PROBE ${tag} EXPIRY-FROM-OVERFLOW ${JSON.stringify({ expiryOpen, expiryDialogs })}`);
  expect(expiryOpen, 'пункт «Срок хранения» открыл меню срока').toBe(true);
  if (sheetForm) expect(expiryDialogs, 'меню срока на 768 — шторка').toBeGreaterThan(0);
  else expect(expiryDialogs, 'меню срока на 1024 — карточка, а не шторка').toBe(0);

  if (tag === '768') {
    // Пункт меню срока срабатывает: «1 час» применяется на сервере и виден в шапке.
    await page.getByText('1 час', { exact: true }).first().click();
    await page.waitForTimeout(1200);
    expect((await chatState()).expiresAfterMinutes, 'выбор «1 час» применён на сервере').toBe(60);
    const headTitle = await page.locator('button[title^="Временный чат"]').first().getAttribute('title');
    console.log(`PROBE 768 EXPIRY-APPLIED ${JSON.stringify({ headTitle })}`);
    expect(headTitle, 'шапка показывает временный чат').toBeTruthy();
    await shot(page, '768-expiry-applied');
    // Назад в исходное состояние тем же меню: площадку не меняем.
    await page.locator('button[title^="Временный чат"]').first().click();
    await page.waitForTimeout(600);
    await page.getByText('Бессрочно', { exact: true }).first().click();
    await page.waitForTimeout(1200);
    expect((await chatState()).expiresAfterMinutes, 'срок возвращён в исходное значение').toBe(expiresBefore);
  } else {
    await page.keyboard.press('Escape');
    await page.waitForTimeout(300);
  }

  // Кнопка срока в ряду шапки — то же правило формы
  const expiryBtn = page.locator('button[title^="Чат хранится бессрочно"], button[title^="Временный чат"]').first();
  if (await expiryBtn.count() > 0) {
    await expiryBtn.click();
    await page.waitForTimeout(600);
    const directOpen = await page.getByText('Бессрочно', { exact: true }).count() > 0;
    const directDialogs = await dialogCount(page);
    await shot(page, `${tag}-expiry-direct`);
    console.log(`PROBE ${tag} EXPIRY-DIRECT ${JSON.stringify({ directOpen, directDialogs })}`);
    expect(directOpen, 'кнопка срока открывает меню срока').toBe(true);
    if (sheetForm) expect(directDialogs, 'меню срока кнопкой на 768 — шторка').toBeGreaterThan(0);
    await page.keyboard.press('Escape');
    await page.waitForTimeout(300);
  }

  const significant = errors.filter(e => !NOISE(e));
  const failedSignificant = failed.filter(e => !NOISE(e));
  console.log(`PROBE ${tag} ERRORS ${JSON.stringify({ errors: significant, failed: failedSignificant })}`);
  expect(significant, 'ошибок консоли сверх штатных нет').toEqual([]);
  expect(failedSignificant, 'failed-запросов сверх штатных нет').toEqual([]);
}

test('планшет 768×1024: шторки и срабатывающие пункты', async ({ page }) => {
  await tabletScenario(page, 768, 1024, '768', true);
});

test('планшет 1024×768: те же пункты, форма — карточки', async ({ page }) => {
  await tabletScenario(page, 1024, 768, '1024', false);
});

test('медиа не включено: каталоги звука и видео пусты, меню «＋» на месте', async ({ page }) => {
  const audio = await getJson<{ providers: Array<{ key: string }> }>(`/api/audio-editor/chats/${CHAT}/catalog`);
  const video = await getJson<{ providers: Array<{ key: string }> }>(`/api/video-editor/chats/${CHAT}/catalog`);
  console.log(`PROBE MEDIA ${JSON.stringify({ audio, video })}`);
  expect(audio.providers, 'каталог звука пуст — медиа не включено').toEqual([]);
  expect(video.providers, 'каталог видео пуст — медиа не включено').toEqual([]);

  const errors = collectConsoleErrors(page, { withUrls: true });
  await presets(page, token, userId);
  await blockExternal(page);
  await page.setViewportSize({ width: 768, height: 1024 });
  await gotoApp(page, `/#/chats/${CHAT}`);
  await page.waitForTimeout(1000);
  const plus = page.locator('button[aria-haspopup="menu"]').first();
  await expect(plus, 'кнопка «＋» композера').toBeVisible({ timeout: 20000 });
  await plus.click();
  await page.waitForTimeout(500);
  const plusItems = {
    attach: await page.getByText('Прикрепить файл', { exact: true }).count(),
    audio: await page.getByText('Звук', { exact: true }).count(),
    video: await page.getByText('Видео', { exact: true }).count(),
    image: await page.getByText('Картинка', { exact: true }).count(),
  };
  await shot(page, '768-plus');
  console.log(`PROBE PLUS ${JSON.stringify(plusItems)}`);
  expect(plusItems.attach + plusItems.audio + plusItems.video, 'меню «＋» показывает вложения и медиа').toBeGreaterThan(0);
  await page.keyboard.press('Escape');
  await page.waitForTimeout(300);

  const significant = errors.filter(e => !NOISE(e));
  console.log(`PROBE MEDIA ERRORS ${JSON.stringify({ errors: significant })}`);
  expect(significant, 'ошибок консоли сверх штатных нет').toEqual([]);
});
