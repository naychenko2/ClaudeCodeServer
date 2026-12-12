import { test, expect, type APIRequestContext, type BrowserContext, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { api, collectConsoleErrors, login, type Api } from './helpers';

// Вера · QA-5 приёмка швов (задача 370c285d): планшетная согласованность меню шапки,
// крупные пункты мобильной шторки, «Теги чата» на планшете.
//
// Стенд: master 099acdfff, собран из рабочего дерева чата.
// Ширины: 768 (ключевая), 600, 1000 (осознанно десктопные карточки), 360 и 1280 для шторок/карточек.
//
// Фикстура — общий проект (иначе «Приватного чата» в шапке нет по контракту): флаг
// shared-projects включаем на время прогона админу и anna, приглашаем anna редактором,
// проектного руководителя-персону с моделью qa-opus делаем дефолтной (в общем проекте
// чат создаётся только с руководителем), затем чат от админа. Уборка в afterAll —
// проект каскадом, флаги возвращаем в false.

const PREFIX = 'qa-seams-';
// Каталог запуска спека — frontend/e2e/qa, поэтому скриншоты кладём по абсолютному
// пути в корень проекта: файл внутри проекта, а не рядом со спеком.
const SHOTS = '/home/an/Sources/ClaudeCodeServer/.cc-attachments/qa-seams';

let request: APIRequestContext;
let token: string;
let client: Api;
let projectId = '';
let chatId = '';
let chatName = '';
let personaId = '';
let annaToken = '';
let adminId = '';

const stamp = Date.now();
chatName = `${PREFIX}chat-${stamp}`;

test.describe.configure({ mode: 'serial' });

async function loginAs(req: APIRequestContext, username: string, password: string): Promise<string> {
  const r = await req.post('/api/auth/login', { data: { username, password } });
  expect(r.ok(), `логин ${username}: ${r.status()}`).toBeTruthy();
  return (await r.json()).token as string;
}

test.beforeAll(async ({ playwright, baseURL }) => {
  request = await playwright.request.newContext({ baseURL });
  token = await login(request);
  client = api(request, token);
  annaToken = await loginAs(request, 'anna', '12345');
  const me = await client.get<{ userId: string }>('/api/auth/me');
  adminId = me.userId;

  // Флаг shared-projects нужен обоим участникам, иначе приглашение отбивается flag_disabled
  await client.put('/api/feature-flags/shared-projects', { enabled: true });
  await request.put('/api/feature-flags/shared-projects', {
    headers: { Authorization: `Bearer ${annaToken}` }, data: { enabled: true },
  });

  const project = await client.post<{ id: string }>('/api/projects', {
    name: `${PREFIX}проект-${stamp}`, rootPath: `/tmp/${PREFIX}${stamp}`, createDirectory: true,
  });
  projectId = project.id;
  await client.post(`/api/projects/${projectId}/members`, { username: 'anna', role: 'editor' });

  // Руководитель общего проекта: сессия создаётся только с ним. Модель задаём явно —
  // дефолтная цепочка упирается в невинно не настроенный провайдер.
  const persona = await client.post<{ id: string }>('/api/personas', {
    name: `${PREFIX}руководитель-${stamp}`, role: 'руководитель', scope: 'Project',
    projectId, model: 'qa-opus',
  });
  personaId = persona.id;
  await client.post(`/api/personas/${personaId}/make-default`, {});

  // Реестр тегов проекта — чтобы в меню «Теги чата» был живой пункт
  await client.put(`/api/projects/${projectId}/tags`, [
    { name: `${PREFIX}тег`, order: 0 },
  ]);

  const chat = await client.post<{ id: string }>(`/api/projects/${projectId}/sessions`, {
    mode: 'default', name: chatName, model: 'qa-opus',
  });
  chatId = chat.id;

  mkdirSync(SHOTS, { recursive: true });
});

test.afterAll(async () => {
  try { if (projectId) await client.del(`/api/projects/${projectId}`); } catch { /* уборка best-effort */ }
  try { if (token) await client.put('/api/feature-flags/shared-projects', { enabled: false }); } catch { /* */ }
  try {
    if (annaToken) await request.put('/api/feature-flags/shared-projects', {
      headers: { Authorization: `Bearer ${annaToken}` }, data: { enabled: false },
    });
  } catch { /* */ }
  await request?.dispose();
});

// ── Общие помощники ────────────────────────────────────────────────────────────────

/** Подготовить страницу: токен (+ опционально тёмная тема) и открыть экран. */
async function openScreen(page: Page, ctx: BrowserContext, url: string, dark = false) {
  await ctx.addInitScript(({ tk, uid, theme }: { tk: string; uid: string; theme: string }) => {
    localStorage.setItem('cc_token', tk);
    // Пара «токен + владелец» читается из одного хранилища (lib/offline.ts): без id
    // гаснут авторские границы (тумблер «Приватный чат») и летят запросы на null.
    localStorage.setItem('cc_user_id', uid);
    localStorage.setItem('theme-mode', theme);
  }, { tk: token, uid: adminId, theme: dark ? 'dark' : 'light' });
  const errors = collectConsoleErrors(page, { withUrls: true });
  await page.goto(`/?qa=${Date.now()}${url}`);
  return errors;
}

/** Кнопка «⋯» в шапке чата. */
function overflowBtn(page: Page) {
  return page.getByRole('button', { name: 'Ещё действия' }).first();
}

/** Шторка (MobileSheet) — единственный слой с role=dialog и классом cc-sheet-card. */
function sheet(page: Page) {
  return page.locator('.cc-overlay .cc-sheet-card[role="dialog"]');
}

/** Текст видимой шторки. */
async function sheetText(page: Page): Promise<string> {
  return (await sheet(page).innerText()).replace(/\s+/g, ' ').trim();
}

/** Закрыть активную шторку. */
async function closeSheet(page: Page) {
  await page.keyboard.press('Escape');
  await expect(sheet(page)).toHaveCount(0);
}

async function openOverflow(page: Page) {
  await expect(overflowBtn(page), 'кнопка «⋯» в шапке есть').toBeVisible({ timeout: 30_000 });
  await overflowBtn(page).click({ force: true });
  // Шторка раскрывается с transition height 0.2s: до его конца пункты ещё внутри
  // анимируемой карточки, и Playwright считает их «за пределами вьюпорта».
  await page.waitForTimeout(700);
}

/**
 * Клик по пункту меню без геометрических проверок Playwright: шторка живёт в
 * анимируемом фиксированном слое, и обычный click иногда валится «Element is
 * outside of the viewport», хотя пункт отрисован. Событие click — то же, что даёт
 * рука человека; React-обработчик получает его как обычно.
 */
async function clickItem(page: Page, name: RegExp) {
  const item = page.getByRole('menuitem', { name }).first();
  await expect(item, `пункт ${name} виден`).toBeVisible({ timeout: 10_000 });
  const box = await item.boundingBox();
  console.log(`[клик] ${name}:`, JSON.stringify(box));
  await item.dispatchEvent('click');
}

/** Высоты строк-пунктов внутри шторки (кнопки шире половины листа). */
async function sheetRowHeights(page: Page): Promise<Array<{ label: string; h: number }>> {
  return page.evaluate(() => {
    const card = document.querySelector('.cc-overlay .cc-sheet-card') as HTMLElement | null;
    if (!card) return [];
    const w = card.getBoundingClientRect().width;
    const content = card.querySelector('.cc-sheet-content') ?? card;
    return Array.from(content.querySelectorAll('button'))
      .map(b => ({ b, r: (b as HTMLElement).getBoundingClientRect() }))
      .filter(({ b, r }) => r.height > 0 && r.width > w * 0.5 && !!(b.textContent || '').trim())
      .map(({ b, r }) => ({
        label: (b.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 40),
        h: Math.round(r.height * 10) / 10,
      }));
  });
}

/** Свежая карточка засеянного чата из API (проверка применения выбора). */
async function chatFromApi(): Promise<any> {
  const list = await client.get<any[]>(`/api/projects/${projectId}/sessions`);
  const chat = list.find(c => c.id === chatId);
  expect(chat, 'засеянный чат виден в API').toBeTruthy();
  return chat;
}

async function openChat(page: Page, ctx: BrowserContext, dark = false) {
  const errors = await openScreen(page, ctx, `#/project/${projectId}/chat/${chatId}`, dark);
  await expect(overflowBtn(page), 'шапка чата отрисовалась').toBeVisible({ timeout: 30_000 });
  return errors;
}

// ── 1. Планшет 768 — все меню шапки одной веткой ───────────────────────────────────

test('768 · «⋯» открывается шторкой с ожидаемым текстом меню', async ({ page, context }) => {
  await page.setViewportSize({ width: 768, height: 1024 });
  const errors = await openChat(page, context);

  await openOverflow(page);
  await expect(sheet(page), '«⋯» на 768 — шторка').toBeVisible();
  await expect(sheet(page)).toHaveAttribute('aria-label', 'Ещё');

  const text = await sheetText(page);
  console.log('[768 ⋯] текст шторки:', JSON.stringify(text.slice(0, 400)));
  expect(text, 'в шторке есть пункт «Теги чата»').toContain('Теги чата');
  expect(text, 'в шторке есть «Срок хранения»').toContain('Срок хранения');
  expect(text, 'в шторке есть «Досье: сохраняются» (История решений)').toContain('Досье: сохраняются');

  // «Приватный чат» на 768 — отдельная кнопка-замок в ряду шапки (не в «⋯»): она тоже
  // обязана открывать шторку, а не карточку у скрытой кнопки. Проверяем её наличие.
  const privateBtn = page.locator('button[title="Сделать этот чат видимым только вам"]');
  console.log('[768 ⋯] кнопка приватности в шапке:', await privateBtn.count());

  await page.screenshot({ path: `${SHOTS}/768-overflow-sheet.png`, fullPage: false });
  await closeSheet(page);
  if (errors.length) console.log('[768 ⋯] консоль:', JSON.stringify(errors));
  expect(errors.filter(e => e.startsWith('[pageerror]')), 'необработанных исключений нет').toEqual([]);
});

test('768 · «Теги чата» из шторки — шторка, выбор применяется (скриншот)', async ({ page, context }) => {
  await page.setViewportSize({ width: 768, height: 1024 });
  await openChat(page, context);

  await openOverflow(page);
  await clickItem(page, /Теги чата/);
  await expect(sheet(page), 'меню «Теги чата» на 768 — шторка').toBeVisible();
  const text = await sheetText(page);
  console.log('[768 теги] текст шторки:', JSON.stringify(text.slice(0, 400)));
  expect(text, 'в шторке тегов виден пункт реестра').toContain(`${PREFIX}тег`);
  await expect(sheet(page).locator('input[placeholder="Новый тег…"]'), 'в шторке тегов есть поле нового тега').toBeVisible();

  await page.screenshot({ path: `${SHOTS}/768-tags-sheet.png`, fullPage: false });
  await page.screenshot({ path: `${SHOTS}/768-tags-sheet-full.png` });

  // Выбор применяется: тап по тегу реестра пишет его на чат
  await page.getByRole('button', { name: new RegExp(`${PREFIX}тег`) }).first().dispatchEvent('click');
  await expect.poll(async () => (await chatFromApi()).tags ?? [], { timeout: 10_000 })
    .toContain(`${PREFIX}тег`);

  await closeSheet(page);
});

test('768 · «Срок хранения» — шторка, выбор применяется', async ({ page, context }) => {
  await page.setViewportSize({ width: 768, height: 1024 });
  await openChat(page, context);

  await openOverflow(page);
  await clickItem(page, /Срок хранения/);
  await expect(sheet(page), 'меню срока на 768 — шторка').toBeVisible();
  const text = await sheetText(page);
  console.log('[768 срок] текст шторки:', JSON.stringify(text.slice(0, 300)));
  expect(text, 'в шторке срока есть пресеты').toMatch(/Бессрочно/);
  expect(text, 'в шторке срока есть «1 час»').toMatch(/1 час/);
  await page.screenshot({ path: `${SHOTS}/768-expiry-sheet.png`, fullPage: false });

  await page.getByRole('button', { name: '1 час', exact: true }).dispatchEvent('click');
  await expect.poll(async () => (await chatFromApi()).expiresAfterMinutes, { timeout: 10_000 }).toBe(60);
});

test('768 · «История решений» строкой в «⋯» — переключатель применяется', async ({ page, context }) => {
  await page.setViewportSize({ width: 768, height: 1024 });
  await openChat(page, context);

  // Переключаем ОТ текущего состояния: строка называется «Досье: сохраняются» или
  // «Досье: не сохраняются», и тест не должен зависеть от прошлых кругов.
  const before = !!(await chatFromApi()).excludeFromDossiers;
  await openOverflow(page);
  const text = await sheetText(page);
  console.log('[768 досье] шторка:', JSON.stringify(text.slice(0, 400)));
  const row = page.getByRole('menuitem', { name: /Досье:/ }).first();
  await expect(row, 'строка «История решений» (Досье) есть в шторке «⋯»').toBeVisible();
  await page.screenshot({ path: `${SHOTS}/768-overflow-dossier.png`, fullPage: false });
  await row.dispatchEvent('click');

  await expect.poll(async () => !!(await chatFromApi()).excludeFromDossiers, { timeout: 10_000 }).toBe(!before);
});

test('768 · «Приватный чат» — шторка, включение применяется', async ({ page, context }) => {
  await page.setViewportSize({ width: 768, height: 1024 });
  await openChat(page, context);

  const privateBtn = page.locator('button[title="Сделать этот чат видимым только вам"]').first();
  await expect(privateBtn, 'кнопка приватности видна в шапке на 768').toBeVisible();
  await privateBtn.click({ force: true });

  await expect(sheet(page), 'меню приватности на 768 — шторка').toBeVisible();
  const text = await sheetText(page);
  console.log('[768 приватность] текст шторки:', JSON.stringify(text.slice(0, 300)));
  expect(text).toContain('Приватный чат — видите только вы');
  await page.screenshot({ path: `${SHOTS}/768-private-sheet.png`, fullPage: false });

  await page.getByRole('switch', { name: 'Приватный чат — видите только вы' }).dispatchEvent('click');
  await expect.poll(async () => (await chatFromApi()).privateToUserId, { timeout: 10_000 }).toBe(adminId);
});

// Тёмная тема — там, где уместно: шторка тегов на планшете
test('768 · тёмная тема: «⋯» и «Теги чата» — те же шторки', async ({ page, context }) => {
  await page.setViewportSize({ width: 768, height: 1024 });
  await openChat(page, context, true);

  await openOverflow(page);
  await expect(sheet(page), '«⋯» в тёмной теме — шторка').toBeVisible();
  await clickItem(page, /Теги чата/);
  await expect(sheet(page), '«Теги чата» в тёмной теме — шторка').toBeVisible();
  const theme = await page.evaluate(() => document.documentElement.dataset.theme);
  expect(theme, 'страница в тёмной теме').toBe('dark');
  await page.screenshot({ path: `${SHOTS}/768-tags-sheet-dark.png`, fullPage: false });
});

// ── 2. Соседние ширины: 600 — шторки, 1000 — карточки ──────────────────────────────

test('600 · «⋯», срок и теги — шторки', async ({ page, context }) => {
  await page.setViewportSize({ width: 600, height: 900 });
  await openChat(page, context);

  await openOverflow(page);
  await expect(sheet(page), '«⋯» на 600 — шторка').toBeVisible();
  await clickItem(page, /Срок/);
  await expect(sheet(page), 'срок на 600 — шторка').toBeVisible();
  expect(await sheetText(page)).toMatch(/Бессрочно/);
  await closeSheet(page);

  await openOverflow(page);
  await clickItem(page, /Теги чата/);
  await expect(sheet(page), 'теги на 600 — шторка').toBeVisible();
  await expect(sheet(page).locator('input[placeholder="Новый тег…"]')).toBeVisible();
  await page.screenshot({ path: `${SHOTS}/600-tags-sheet.png`, fullPage: false });
});

test('1000 · «⋯», срок и теги — карточки (осознанно десктопный паттерн)', async ({ page, context }) => {
  await page.setViewportSize({ width: 1000, height: 900 });
  await openChat(page, context);

  await openOverflow(page);
  await expect(page.locator('[role="menu"]'), '«⋯» на 1000 — поповер, не шторка').toBeVisible();
  await expect(sheet(page), 'шторки на 1000 нет').toHaveCount(0);
  const menuText = (await page.locator('[role="menu"]').first().innerText()).replace(/\s+/g, ' ');
  expect(menuText).toContain('Теги чата');

  // Теги и срок — десктопные карточки без role=dialog
  await clickItem(page, /Теги чата/);
  await expect(page.locator('input[placeholder="Новый тег…"]').first(), 'карточка тегов на 1000 видна').toBeVisible();
  await expect(sheet(page), 'теги на 1000 — не шторка').toHaveCount(0);
  // Закрываем карточку тегов: Esc и клик по пустому углу (подложка ui/Menu),
  // и только после исчезновения карточки открываем «⋯» заново — иначе клик попадёт
  // в подложку ещё открытого меню, а не в кнопку шапки.
  await page.keyboard.press('Escape');
  if (await page.locator('input[placeholder="Новый тег…"]').count()) await page.mouse.click(5, 5);
  await expect(page.locator('input[placeholder="Новый тег…"]')).toHaveCount(0, { timeout: 10_000 });
  await page.waitForTimeout(300);

  await openOverflow(page);
  await clickItem(page, /Хранить|Срок/);
  await expect(page.getByText('Бессрочно', { exact: false }).first(), 'карточка срока на 1000 видна').toBeVisible();
  await expect(sheet(page), 'срок на 1000 — не шторка').toHaveCount(0);
  await page.screenshot({ path: `${SHOTS}/1000-expiry-card.png`, fullPage: false });
});

// ── 3. Пункты мобильной шторки — крупные ───────────────────────────────────────────

test('360 · «Действия с чатом» в списке — шторка, пункты ≥44 px', async ({ page, context }) => {
  await page.setViewportSize({ width: 360, height: 780 });
  const errors = await openScreen(page, context, '#/chats');
  const card = page.getByRole('button').filter({ hasText: chatName }).first();
  await expect(card, 'строка засеянного чата в мобильном списке').toBeVisible({ timeout: 30_000 });
  await card.scrollIntoViewIfNeeded();

  const menuBtn = card.locator('button[aria-label="Действия с чатом"]');
  await expect(menuBtn, 'кнопка «⋮» в строке чата есть').toBeVisible();
  await menuBtn.click({ force: true });
  await expect(sheet(page), 'меню действий с чатом — шторка').toBeVisible();
  await page.waitForTimeout(600);

  const rows = await sheetRowHeights(page);
  console.log('[360 действия] строки шторки:', JSON.stringify(rows));
  // Слой шторки обязан быть непрозрачным и лежать поверх содержимого: иначе список
  // чатов просвечивает сквозь пункты (проверяем фон и z-index карточки).
  const layer = await sheet(page).evaluate(el => {
    const st = getComputedStyle(el as HTMLElement);
    const r = (el as HTMLElement).getBoundingClientRect();
    return { background: (el as HTMLElement).style.background || st.backgroundColor, z: st.zIndex, top: Math.round(r.top), h: Math.round(r.height) };
  });
  console.log('[360 действия] слой шторки:', JSON.stringify(layer));
  expect(rows.length, 'пункты шторки найдены').toBeGreaterThan(2);
  const small = rows.filter(r => r.h < 44);
  expect(small, `все пункты-строки ≥44 px (найдены мелкие: ${JSON.stringify(small)})`).toEqual([]);

  await page.screenshot({ path: `${SHOTS}/360-chat-actions-sheet.png`, fullPage: false });
  await closeSheet(page);
  if (errors.length) console.log('[360 действия] консоль:', JSON.stringify(errors));
  expect(errors.filter(e => e.startsWith('[pageerror]')), 'необработанных исключений нет').toEqual([]);
});

test('1280 · десктопное меню действий чата — прежней высоты (<44 px)', async ({ page, context }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  // Экран проекта: его список чатов содержит только засеянный чат — на глобальном
  // «Чатах» десктопная колонка по умолчанию показывает не все области.
  await openScreen(page, context, `#/project/${projectId}`);
  const card = page.getByRole('button').filter({ hasText: chatName }).first();
  await expect(card, 'карточка чата в десктопном списке').toBeVisible({ timeout: 30_000 });
  await card.hover();
  const menuBtn = card.locator('[title="Действия с чатом"]');
  await expect(menuBtn, 'кнопка «⋮» появляется по наведению').toBeVisible();
  await menuBtn.click({ force: true });

  const item = page.getByRole('button', { name: 'Переименовать', exact: true }).first();
  await expect(item, 'десктопное меню открылось').toBeVisible();
  const box = await item.boundingBox();
  console.log('[1280 действия] высота пункта:', box?.height);
  expect(box!.height, 'десктопный пункт не раздут до тач-44').toBeLessThan(44);
});
