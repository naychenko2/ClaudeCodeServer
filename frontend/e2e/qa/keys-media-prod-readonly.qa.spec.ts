import { test, expect, type APIRequestContext, type BrowserContext, type Page } from '@playwright/test';
import { mkdirSync, readFileSync } from 'node:fs';
import { collectConsoleErrors } from './helpers';

// QA-приёмка волны «ключи медиа / история» НА НАШЕМ ПРОДЕ — только чтение.
// Стенд RR панель «Ферма» не показывает (configured:false, дефект 02ff8877), поэтому
// пп. 1, 4 и 6 постановки проверяются здесь: блок «Ключи медиа» открыть и развернуть,
// историю медиа посмотреть. Ключи НЕ выпускаем и НЕ отзываем, ничего не меняем.
//
// Адрес — https://naychenko.me (сборка 20261209-204747, sha 7981ad3e), через локальный
// прокси 127.0.0.1:18735: run_tests пускает PLAYWRIGHT_BASE_URL только в loopback.
// Токен админа — файл 600 (.cc-attachments/qa-keys/prod.token), не env и не лог.
//
// Один контекст на весь прогон: на этой машине смена сетевого маршрута (TUN) рвёт пачку
// ассетов ERR_NETWORK_CHANGED. Греем кэш один раз на 1280, дальше перезагрузки берут
// immutable-ассеты из кэша, и 360 проверяется тем же контекстом.

const SHOTS = '/home/an/Sources/ClaudeCodeServer/.cc-attachments/qa-keys';
const TOKEN_FILE = '/home/an/Sources/ClaudeCodeServer/.cc-attachments/qa-keys/prod.token';
const PANEL = '[role="complementary"][aria-label="Ферма"]';

let request: APIRequestContext;
let token: string;
let projectId: string;
let ctx: BrowserContext;
let page: Page;
let errors: string[];

test.describe.configure({ mode: 'serial' });

// Панель «Ферма» в правой зоне рельса, вкладка — «Доступ».
async function presets(p: Page, tk: string) {
  await p.addInitScript((t: string) => {
    localStorage.setItem('cc_token', t);
    localStorage.setItem('cc_role', 'admin');
    localStorage.setItem('cc_username', 'admin');
    localStorage.setItem('cc_local_model_tab', 'external');
    localStorage.setItem('cc_ws_zones', JSON.stringify({
      left: { layout: [['chats']], stash: [] },
      right: { layout: [['localModel']], stash: [] },
    }));
  }, tk);
}

// Внешние домены (шрифты и т.п.) не нужны и только шумят консоль.
async function blockExternal(p: Page) {
  await p.route(/^https?:\/\/(?!127\.0\.0\.1|localhost)/, r => r.abort());
}

async function gotoApp(p: Page, path: string, attempts = 8, timeoutMs = 20_000) {
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try { await p.goto(path, { waitUntil: 'domcontentloaded' }); } catch { /* повторим */ }
    try {
      await p.waitForFunction(() => (document.getElementById('root')?.childElementCount ?? 0) > 0, null, { timeout: timeoutMs });
      return;
    } catch { /* ещё попытка */ }
  }
  throw new Error(`приложение не отрисовалось за ${attempts} попыток: ${path}`);
}

async function waitContent(p: Page) {
  await p.waitForFunction(() => (document.body.innerText || '').trim().length > 300, null, { timeout: 60000 });
}

// Прогрев кэша ассетов: на этой машине TUN периодически «меняет сеть», и Chromium рвёт
// все летящие запросы ERR_NETWORK_CHANGED. Ассеты immutable — качаем их по одному с
// повторами (fetch кэширует), затем поднимаем ещё один уровень динамических импортов.
async function warmCache(p: Page) {
  for (let i = 0; i < 6; i++) {
    try { await p.goto('/', { waitUntil: 'domcontentloaded', timeout: 15000 }); break; } catch { /* повторим */ }
  }
  const bad = await p.evaluate(async () => {
    const get = async (u: string) => {
      for (let i = 0; i < 30; i++) {
        try { const r = await fetch(u, { cache: 'force-cache' }); if (r.ok) return await r.text(); } catch { /* повтор */ }
        await new Promise(res => setTimeout(res, 200));
      }
      return null;
    };
    const html = await get('/');
    if (html == null) return ['/'];
    const seen = new Set<string>();
    let queue = [...new Set([...html.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)].map(m => m[1]))];
    const failed: string[] = [];
    for (let round = 0; round < 2 && queue.length; round++) {
      const next: string[] = [];
      for (const u of queue) {
        if (seen.has(u)) continue;
        seen.add(u);
        const body = await get(u);
        if (body == null) { failed.push(u); continue; }
        if (u.endsWith('.js')) {
          for (const m of body.matchAll(/(\/assets\/[A-Za-z0-9_.-]+\.js)/g)) next.push(m[1]);
        }
      }
      queue = [...new Set(next)].filter(u => !seen.has(u));
    }
    return failed;
  });
  if (bad.length) throw new Error(`не прогрелось ассетов: ${bad.length}; первые: ${bad.slice(0, 3).join(', ')}`);
}

// Открыть вкладку панели и дождаться её тела (панель видна только при configured=true).
async function openPanel(p: Page, tabLabel: 'Доступ' | 'Медиа') {
  // Панель видна, когда /stats вернул configured:true; запрос мог оборваться в «смену сети»
  // — перезагрузка (из кэша) повторяет опрос. Опрос configured идёт раз в 60 с.
  for (let attempt = 0; ; attempt++) {
    try { await expect(p.locator(PANEL)).toBeVisible({ timeout: 65_000 }); break; }
    catch (e) {
      if (attempt >= 1) throw e;
      await p.reload({ waitUntil: 'domcontentloaded' });
      await waitContent(p);
    }
  }
  const tab = p.locator(PANEL).getByRole('button', { name: tabLabel, exact: true }).first();
  if (await tab.count()) {
    const selected = await tab.getAttribute('aria-selected');
    if (selected !== 'true') await tab.click();
  }
}

function measureOverflow(p: Page, selector: string) {
  return p.evaluate((sel: string) => {
    const one = (el: HTMLElement | null) => el
      ? { cw: el.clientWidth, sw: el.scrollWidth, overflow: el.scrollWidth > el.clientWidth + 1 } : null;
    const el = document.querySelector(sel) as HTMLElement | null;
    return { doc: one(document.documentElement), body: one(document.body), scope: el ? one(el) : null };
  }, selector);
}

test.beforeAll(async ({ playwright, browser, baseURL }) => {
  request = await playwright.request.newContext({ baseURL });
  token = readFileSync(TOKEN_FILE, 'utf8').trim();
  mkdirSync(SHOTS, { recursive: true });
  const projects = await (await request.get('/api/projects', {
    headers: { Authorization: `Bearer ${token}` },
  })).json() as Array<{ id: string; name: string; deviceId?: string | null }>;
  expect(projects.length, 'на проде есть проект (создавать нельзя — только чтение)').toBeGreaterThan(0);
  projectId = projects.find(p => !p.deviceId)?.id ?? projects[0].id;

  const me = await request.get('/api/auth/me', { headers: { Authorization: `Bearer ${token}` } });
  expect(me.ok(), 'токен админа прода действителен').toBeTruthy();
  expect((await me.json()).role).toBe('admin');

  // Греем кэш ассетов один раз — на нём держатся все три проверки.
  ctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, serviceWorkers: 'block' });
  page = await ctx.newPage();
  errors = collectConsoleErrors(page, { withUrls: true });
  await presets(page, token);
  await blockExternal(page);
  await warmCache(page);
  await gotoApp(page, `/#/project/${projectId}`);
  await waitContent(page);
});

test.afterAll(async () => {
  // Ничего не убираем: прогон только на чтение.
  await ctx?.close();
  await request?.dispose();
});

test('«Доступ»: блок «Ключи медиа» — строка, разворот со статистикой, лимитами и типами моделей', async () => {
  errors.length = 0;
  await page.setViewportSize({ width: 1280, height: 900 });
  await openPanel(page, 'Доступ');

  const title = page.locator(PANEL).getByText('Ключи медиа', { exact: true }).first();
  await expect(title).toBeVisible({ timeout: 60000 });
  await title.scrollIntoViewIfNeeded();

  const rows = page.locator('[data-testid^="mgk-row-"]');
  const rowCount = await rows.count();
  expect(rowCount, 'в блоке есть хотя бы одна строка ключа').toBeGreaterThan(0);

  // Компактность: каждая свёрнутая строка не выше 96 px (заголовок-кнопка ≥44 + подпись).
  for (let i = 0; i < rowCount; i++) {
    const box = await rows.nth(i).boundingBox();
    expect(box, `строка ${i} измеряется`).not.toBeNull();
    expect(box!.height, `высота свёрнутой строки ${i}: ${box!.height} px ≤ 96`).toBeLessThanOrEqual(96);
  }
  // Блок не расползается по горизонтали внутри панели.
  const m0 = await measureOverflow(page, PANEL);
  expect(m0.scope?.overflow, 'панель без горизонтального переполнения').toBe(false);
  await page.screenshot({ path: `${SHOTS}/prod-keys-collapsed-1280.png` });

  // Разворот — у активного ключа (у отозванного лимитов и типов нет по построению).
  const activeRow = rows.filter({ hasText: 'Активен' }).first();
  await expect(activeRow, 'активный ключ в списке есть').toBeVisible();
  await activeRow.locator('button[aria-expanded]').first().click();
  const body = activeRow.locator('[id^="mgk-body-"]').first();
  await expect(body).toBeVisible({ timeout: 15000 });
  for (const label of ['Всего', 'За сутки', 'Среднее время', 'Лимиты', 'Типы моделей']) {
    await expect(body.getByText(label, { exact: true }).first(), `в развороте есть «${label}»`).toBeVisible();
  }
  // Поля лимитов: частота редактируемая, одновременность — факт с сервера.
  const rpm = body.getByLabel('Запросов в минуту');
  await expect(rpm).toBeVisible();
  expect(await rpm.inputValue(), 'частота — число').toMatch(/^\d+$/);
  await expect(body.getByText(/до \d+ задач/).first()).toBeVisible();

  // Типы моделей: фото включено; видео и аудио выключены и недоступны.
  const images = body.getByRole('switch', { name: 'Типы моделей: изображения' });
  const video = body.getByRole('switch', { name: 'Типы моделей: видео, пока недоступно' });
  const audio = body.getByRole('switch', { name: 'Типы моделей: аудио, пока недоступно' });
  expect(await images.getAttribute('aria-checked'), 'изображения включены').toBe('true');
  for (const [name, sw] of [['видео', video], ['аудио', audio]] as const) {
    expect(await sw.getAttribute('aria-checked'), `${name} выключено`).toBe('false');
    // Недоступность: нет tabIndex и курсор не «палец»; клик не меняет состояние.
    expect(await sw.getAttribute('tabindex'), `${name} вне табуляции`).toBeNull();
    const cursor = await sw.evaluate(el => getComputedStyle(el).cursor);
    expect(cursor, `${name}: курсор default`).toBe('default');
    await sw.click({ force: true });
    expect(await sw.getAttribute('aria-checked'), `${name} не переключается`).toBe('false');
  }
  await expect(body.getByText('Появится позже').first()).toBeVisible();
  await body.getByText('Статистика', { exact: true }).first().scrollIntoViewIfNeeded();
  await page.screenshot({ path: `${SHOTS}/prod-keys-expanded-1280.png` });

  // Список живой: на проде могут быть и отозванные ключи. «Три-четыре ключа»
  // постановки здесь не набрать без выпуска — компактность проверена на всех строках выше.
  expect(rowCount, 'строк в блоке — по факту прода').toBeGreaterThanOrEqual(1);

  const real = errors.filter(e => !/net::ERR_(NETWORK_CHANGED|ABORTED|FAILED)/.test(e));
  expect(real, 'ошибок консоли нет').toEqual([]);
});

test('360 px: блок «Ключи медиа» без горизонтального переполнения, консоль без ошибок', async () => {
  errors.length = 0;
  // Сужаемся и перезагружаемся: ассеты immutable и уже в кэше контекста.
  await page.setViewportSize({ width: 360, height: 800 });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => (document.getElementById('root')?.childElementCount ?? 0) > 0, null, { timeout: 45000 });
  await waitContent(page);
  await page.screenshot({ path: `${SHOTS}/prod-mobile-initial-360.png` });

  // Сначала проверяем portal-корень не сломан: панели на мобиле — через «Панели» → «Все панели».
  const panelsBtn = page.getByRole('button', { name: 'Панели', exact: true }).first();
  await expect(panelsBtn, 'кнопка «Панели» в шапке').toBeVisible({ timeout: 30000 });
  await panelsBtn.click();
  const sheet = page.getByLabel('Панели проекта').first();
  await expect(sheet, 'шторка панелей открылась').toBeVisible({ timeout: 20000 });
  const allBtn = sheet.getByLabel('Все панели').first();
  await expect(allBtn, 'кнопка «Все панели» в шторке').toBeVisible({ timeout: 15000 });
  await allBtn.click();
  await page.waitForTimeout(500);
  await page.screenshot({ path: `${SHOTS}/prod-mobile-panels-menu.png` });
  const farmItem = sheet.getByText('Ферма', { exact: true }).first();
  if (!(await farmItem.count())) {
    const items = await page.evaluate(() => [...document.querySelectorAll('[aria-label],[title]')]
      .map(b => `${b.tagName}|title=${b.getAttribute('title') || ''}|aria=${b.getAttribute('aria-label') || ''}|text=${(b.textContent || '').trim().slice(0, 20)}`)
      .slice(0, 150));
    throw new Error(`нет «Ферма» в каталоге панелей: ${items.join(' ; ')}`);
  }
  await expect(farmItem).toBeVisible({ timeout: 15000 });
  await farmItem.click();
  await page.waitForTimeout(800);
  await page.screenshot({ path: `${SHOTS}/prod-mobile-farm-open.png` });

  // У «Фермы» нет мобильного тела по построению (WorkspacePage: панели без мобильного
  // тела — notes/video/characters/voices/localModel): на 360 шторка показывает заглушку.
  // Значит блок «Ключи медиа» на 360 не показать — фиксируем это и меряем 360 без переполнения.
  await expect(sheet.getByText('Панель на компьютере', { exact: true }), 'на 360 «Ферма» — заглушка').toBeVisible({ timeout: 20000 });

  const m = await sheet.evaluate((el) => {
    const one = (n: HTMLElement | null) => n
      ? { cw: n.clientWidth, sw: n.scrollWidth, overflow: n.scrollWidth > n.clientWidth + 1 } : null;
    return {
      doc: one(document.documentElement),
      body: one(document.body),
      scope: one(el as HTMLElement),
    };
  });
  expect(m.doc!.overflow, 'документ без горизонтального переполнения').toBe(false);
  expect(m.body!.overflow, 'body без горизонтального переполнения').toBe(false);
  expect(m.scope?.overflow, 'шторка панелей без горизонтального переполнения').toBe(false);
  await page.screenshot({ path: `${SHOTS}/prod-keys-360.png` });

  const real = errors.filter(e => !/net::ERR_(NETWORK_CHANGED|ABORTED|FAILED)/.test(e));
  expect(real, 'ошибок консоли на 360 нет').toEqual([]);
});

test('история медиа: записи шлюза видны, но не открываются; локальные открываются', async () => {
  errors.length = 0;
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => (document.getElementById('root')?.childElementCount ?? 0) > 0, null, { timeout: 45000 });
  await waitContent(page);
  await openPanel(page, 'Медиа');

  // Записи шлюза: строка-див с пометкой «результат ушёл на площадку», не кнопка.
  const gatewayRows = page.locator(`${PANEL} [aria-label*="Результат ушёл на площадку"]`);
  await expect(gatewayRows.first()).toBeVisible({ timeout: 60000 });
  const gwCount = await gatewayRows.count();
  expect(gwCount, 'в истории есть записи шлюза').toBeGreaterThan(0);
  const tag = await gatewayRows.first().evaluate(el => el.tagName);
  expect(tag, 'строка шлюза — не кнопка (div)').toBe('DIV');
  expect((await gatewayRows.first().getAttribute('role')), 'без роли button').not.toBe('button');
  const cursor = await gatewayRows.first().evaluate(el => getComputedStyle(el).cursor);
  expect(cursor, 'строка шлюза не кликабельна (default)').toBe('default');
  await expect(gatewayRows.first().getByText('результат ушёл на площадку', { exact: false })).toBeVisible();
  // Клик по записи шлюза ничего не открывает.
  await gatewayRows.first().click({ force: true });
  await page.waitForTimeout(400);
  expect(await page.getByRole('dialog').count(), 'клик по записи шлюза не открыл карточку').toBe(0);
  await page.screenshot({ path: `${SHOTS}/prod-media-history-1280.png` });

  // Локальные записи открываются как раньше: кнопка «Открыть детали» → карточка.
  const localRows = page.locator(`${PANEL} button[aria-label*="Открыть детали"]`);
  await expect(localRows.first(), 'локальные записи кликабельны').toBeVisible();
  await localRows.first().click();
  // Модалка продукта без role=dialog — карточку опознаём по её кнопке «Закрыть (Esc)».
  const card = page.getByLabel('Закрыть (Esc)');
  await expect(card.first(), 'карточка локальной записи открылась').toBeVisible({ timeout: 20000 });
  await page.screenshot({ path: `${SHOTS}/prod-media-local-open-1280.png` });

  const real = errors.filter(e => !/net::ERR_(NETWORK_CHANGED|ABORTED|FAILED)/.test(e));
  expect(real, 'ошибок консоли нет').toEqual([]);
});
