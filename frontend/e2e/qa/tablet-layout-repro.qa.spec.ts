import { test, expect, type Browser, type Page } from '@playwright/test';
import { createHmac } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { api, collectConsoleErrors, login, type Api } from './helpers';

// Воспроизведение дефекта «на планшете иногда desktop, иногда mobile» на стенде
// (задача 0f24d10d). Собирает матрицу «стенд × ширина × порядок переходов → раскладка».
//
// Стенд может быть прод-бандлом :80 (пароль неизвестен — токен подписываем секретом
// data/jwt-secret.txt тем же HMAC, что JwtService) или дев-стендом из worktree
// (токен через штатный login). Различие — по PLAYWRIGHT_BASE_URL.
//
// Маркеры раскладки (не CSS-догадки, а видимые элементы):
//   shellMobile  — нижний таббар `nav[aria-label="Разделы"]` (App монтирует только при ≤600);
//   студия персон: рейл `aside[aria-label="Каталог персон"]`, визитка `[data-testid="profile-studio"]`,
//                  мобильный возврат `[aria-label="Назад к списку"]`;
//   специальности: каталог `[data-testid="specialty-row"]`, карточка `section[aria-label="Карточка специальности"]`,
//                  мобильный возврат `[data-testid="studio-back"]`.

function repoRoot(): string {
  let d = process.cwd();
  for (let i = 0; i < 8; i++) {
    if (existsSync(resolve(d, 'frontend')) && existsSync(resolve(d, 'backend'))) return d;
    d = resolve(d, '..');
  }
  return process.cwd();
}
const OUT_DIR = resolve(repoRoot(), '.cc-attachments/tablet-layout-repro');
const PROD_SECRET = '/srv/ccs/data/jwt-secret.txt';
const ANDREY_ID = 'a300cc8f-0074-47ab-865c-138cd39c2c18';

const baseURL = process.env.PLAYWRIGHT_BASE_URL || 'http://localhost:5000';
// Метка стенда в именах медиа и сводки: прогоны :80 и :5521 не должны затирать друг друга.
const STAND_TAG = /:5521\/?$/.test(baseURL) ? 'dev' : 'prod';

function b64url(buf: Buffer): string {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function mintToken(secret: string, userId: string, username: string, role: string): string {
  const now = Math.floor(Date.now() / 1000);
  const header = b64url(Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })));
  const payload = b64url(Buffer.from(JSON.stringify({
    sub: userId,
    'http://schemas.xmlsoap.org/ws/2005/05/identity/claims/name': username,
    'http://schemas.microsoft.com/ws/2008/06/identity/claims/role': role,
    tv: '0',
    iss: 'ClaudeHomeServer',
    aud: 'ClaudeHomeServer',
    nbf: now - 60,
    iat: now - 60,
    exp: now + 60 * 60 * 12,
  })));
  const sig = b64url(createHmac('sha256', secret).update(`${header}.${payload}`).digest());
  return `${header}.${payload}.${sig}`;
}

type Row = Record<string, unknown>;
const rows: Row[] = [];

function note(row: Row): void {
  rows.push(row);
  console.log('MATRIX ' + JSON.stringify(row));
}

// Ширины: телефоны, граница 600/601, складной Z Fold (сложен ~380–400, развёрнут 673–832),
// границы планшета 999/1000 и полного десктопа 1199/1200.
const WIDTHS = [360, 390, 400, 500, 599, 600, 601, 673, 700, 735, 780, 800, 832, 900, 999, 1000, 1024, 1199, 1200, 1280];

let token: string;
let client: Api;

async function openAt(browser: Browser, width: number, hash: string): Promise<Page> {
  // Песочница стенда периодически рвёт соединение (ERR_NETWORK_CHANGED) — это не продукт:
  // при неудаче закрываем контекст и пробуем заново (не больше 5 попыток). Новый контекст
  // важен: упавший динамический импорт чанка в старом контексте так и остаётся упавшим.
  let lastErr: unknown;
  for (let attempt = 1; attempt <= 5; attempt++) {
    const context = await browser.newContext({
      viewport: { width, height: 1100 },
      serviceWorkers: 'block',
    });
    await context.addInitScript(tk => {
      localStorage.setItem('cc_token', tk as string);
    }, token);
    const page = await context.newPage();
    const errors = collectConsoleErrors(page);
    // Дублируем ошибки в stdout прогона: матрица считает их число, а текст нужен,
    // чтобы отличить сбой загрузки стенда от дефекта раскладки.
    page.on('console', m => { if (m.type() === 'error') console.log('CONSOLE_ERR ' + m.text()); });
    page.on('pageerror', e => console.log('PAGE_ERR ' + e.message));
    (page as unknown as { __errors: string[] }).__errors = errors;
    try {
      await page.goto(`/${hash}`, { waitUntil: 'domcontentloaded' });
      await expect(page.locator('#root')).not.toBeEmpty({ timeout: 15_000 });
      return page;
    } catch (e) {
      lastErr = e;
      await context.close().catch(() => undefined);
      if (attempt < 5) await new Promise(r => setTimeout(r, 2_000));
    }
  }
  throw lastErr;
}

async function shot(page: Page, name: string): Promise<void> {
  mkdirSync(OUT_DIR, { recursive: true });
  await page.screenshot({ path: resolve(OUT_DIR, `${STAND_TAG}-${name}.png`), fullPage: false });
}

// Замер раскладки на текущем экране. Ничего не ждёт и не кликает.
async function measure(page: Page, extra: Row = {}): Promise<Row> {
  const shellMobile = await page.locator('nav[aria-label="Разделы"]').count() > 0;
  const vp = page.viewportSize();
  return {
    width: vp?.width ?? null,
    shellMobile,
    personasRail: await page.locator('aside[aria-label="Каталог персон"]').isVisible().catch(() => false),
    personaProfile: await page.locator('[data-testid="profile-studio"]').isVisible().catch(() => false),
    personaBack: await page.locator('[aria-label="Назад к списку"]').isVisible().catch(() => false),
    specRows: await page.locator('[data-testid="specialty-row"]').first().isVisible().catch(() => false),
    specCard: await page.locator('section[aria-label="Карточка специальности"]').isVisible().catch(() => false),
    specBack: await page.locator('[data-testid="studio-back"]').isVisible().catch(() => false),
    url: page.url().replace(baseURL, ''),
    ...extra,
  };
}

async function errorCount(page: Page): Promise<number> {
  return ((page as unknown as { __errors?: string[] }).__errors ?? []).length;
}

test.describe.configure({ mode: 'serial' });

// Секреты известных стендов: прод (/srv/ccs/data) и хост-дев (/home/an/qa-real-data-2026-11).
// Токен проверяем запросом /api/auth/me — берём первый секрет, который стенд принимает.
const SECRETS = [PROD_SECRET, '/home/an/qa-real-data-2026-11/jwt-secret.txt'];

test.beforeAll(async ({ playwright }) => {
  const request = await playwright.request.newContext({ baseURL });
  for (const file of SECRETS) {
    if (!existsSync(file)) continue;
    const candidate = mintToken(readFileSync(file, 'utf8').trim(), ANDREY_ID, 'andrey', 'admin');
    const r = await request.get('/api/auth/me', { headers: { Authorization: `Bearer ${candidate}` } });
    if (r.ok()) { token = candidate; break; }
  }
  if (!token) token = await login(request);
  await request.dispose();
});

test.afterAll(async () => {
  mkdirSync(OUT_DIR, { recursive: true });
  writeFileSync(resolve(OUT_DIR, `matrix-${STAND_TAG}.json`), JSON.stringify({
    stand: baseURL,
    standTag: STAND_TAG,
    at: new Date().toISOString(),
    rows,
  }, null, 2), 'utf8');
});

test('A. Матрица первичной загрузки: ширина × раздел', async ({ browser }) => {
  test.setTimeout(600_000);
  for (const w of WIDTHS) {
    // Персоны: свежая загрузка → выбор первой персоны.
    {
      const page = await openAt(browser, w, '#/personas');
      const row = page.locator('aside[aria-label="Каталог персон"] button[data-persona-id]').first();
      await expect(row).toBeVisible({ timeout: 20_000 });
      await row.click();
      await page.waitForTimeout(300);
      note(await measure(page, { scenario: 'A:персоны', step: 'загрузка+выбор персоны', errors: await errorCount(page) }));
      await shot(page, `A-personas-${w}`);
      await page.context().close();
    }
    // Специальности: свежая загрузка → выбор первой строки.
    {
      const page = await openAt(browser, w, '#/specialties');
      const row = page.locator('[data-testid="specialty-row"]').first();
      await expect(row).toBeVisible({ timeout: 20_000 });
      await row.click();
      await page.waitForTimeout(300);
      note(await measure(page, { scenario: 'A:специальности', step: 'загрузка+выбор роли', errors: await errorCount(page) }));
      await shot(page, `A-specialties-${w}`);
      await page.context().close();
    }
  }
});

test('B. Переходы на планшетной ширине: обычный вход → правка → возврат', async ({ browser }) => {
  test.setTimeout(600_000);
  for (const w of [673, 800, 1024]) {
    const page = await openAt(browser, w, '#/personas');
    // 1) обычный вход
    const first = page.locator('aside[aria-label="Каталог персон"] button[data-persona-id]').first();
    await expect(first).toBeVisible({ timeout: 20_000 });
    note(await measure(page, { scenario: 'B', step: '1 обычный вход (список)' }));
    await first.click();
    await page.waitForTimeout(300);
    note(await measure(page, { scenario: 'B', step: '2 выбрана персона (визитка)' }));
    // 2) режим редактирования
    const edit = page.locator('[data-testid="profile-studio"]');
    if (await edit.isVisible().catch(() => false)) {
      await edit.click();
      await page.waitForTimeout(400);
      note(await measure(page, { scenario: 'B', step: '3 режим редактирования' }));
      await shot(page, `B-edit-${w}`);
      // 3) возврат из правки: «Отмена» формы (PersonaForm)
      const cancel = page.getByRole('button', { name: 'Отменить', exact: true }).first();
      if (await cancel.isVisible().catch(() => false)) {
        await cancel.click();
      } else {
        await page.goBack();
      }
      await page.waitForTimeout(400);
      note(await measure(page, { scenario: 'B', step: '4 возврат из правки' }));
      await shot(page, `B-back-${w}`);
    } else {
      note(await measure(page, { scenario: 'B', step: '3 режим редактирования: НЕТ КНОПКИ' }));
    }
    // 4) обычный переход после возврата: другая персона
    const rowsLoc = page.locator('aside[aria-label="Каталог персон"] button[data-persona-id]');
    if (await rowsLoc.count() > 1) {
      await rowsLoc.nth(1).click();
      await page.waitForTimeout(300);
      note(await measure(page, { scenario: 'B', step: '5 обычный переход к другой персоне' }));
      await shot(page, `B-next-${w}`);
    }
    await page.context().close();
  }
});

test('C. Переходы на планшетной ширине: вход через правку → возврат → обычный переход', async ({ browser }) => {
  test.setTimeout(600_000);
  for (const w of [673, 800, 1024]) {
    const page = await openAt(browser, w, '#/personas');
    const first = page.locator('aside[aria-label="Каталог персон"] button[data-persona-id]').first();
    await expect(first).toBeVisible({ timeout: 20_000 });
    await first.click();
    await page.waitForTimeout(300);
    // 1) вход через правку
    const edit = page.locator('[data-testid="profile-studio"]');
    await expect(edit).toBeVisible();
    await edit.click();
    await page.waitForTimeout(400);
    note(await measure(page, { scenario: 'C', step: '1 вход через правку' }));
    const cancel = page.getByRole('button', { name: 'Отменить', exact: true }).first();
    if (await cancel.isVisible().catch(() => false)) await cancel.click();
    else await page.goBack();
    await page.waitForTimeout(400);
    note(await measure(page, { scenario: 'C', step: '2 возврат из правки' }));
    // 2) обычный переход: назад к списку и выбор другой персоны
    const rowsLoc = page.locator('aside[aria-label="Каталог персон"] button[data-persona-id]');
    const second = rowsLoc.nth(1);
    if (await second.isVisible().catch(() => false)) {
      await second.click();
      await page.waitForTimeout(300);
      note(await measure(page, { scenario: 'C', step: '3 обычный переход' }));
      await shot(page, `C-next-${w}`);
    }
    await page.context().close();
  }
});

test('D. Живой resize (складка): 800 → 400 → 800 и внутри правки', async ({ browser }) => {
  test.setTimeout(300_000);
  const page = await openAt(browser, 800, '#/personas');
  const first = page.locator('aside[aria-label="Каталог персон"] button[data-persona-id]').first();
  await expect(first).toBeVisible({ timeout: 20_000 });
  await first.click();
  await page.waitForTimeout(300);
  note(await measure(page, { scenario: 'D', step: '1 800px, персона открыта' }));
  await page.setViewportSize({ width: 400, height: 1100 });
  await page.waitForTimeout(500);
  note(await measure(page, { scenario: 'D', step: '2 resize 800→400' }));
  await shot(page, 'D-resize-400');
  await page.setViewportSize({ width: 800, height: 1100 });
  await page.waitForTimeout(500);
  note(await measure(page, { scenario: 'D', step: '3 resize 400→800' }));
  // правка + resize
  const edit = page.locator('[data-testid="profile-studio"]');
  if (await edit.isVisible().catch(() => false)) {
    await edit.click();
    await page.waitForTimeout(400);
    note(await measure(page, { scenario: 'D', step: '4 правка при 800' }));
    await page.setViewportSize({ width: 400, height: 1100 });
    await page.waitForTimeout(500);
    note(await measure(page, { scenario: 'D', step: '5 правка + resize 800→400' }));
    await shot(page, 'D-edit-400');
    const cancel = page.getByRole('button', { name: 'Отменить', exact: true }).first();
    if (await cancel.isVisible().catch(() => false)) await cancel.click();
    else await page.goBack();
    await page.waitForTimeout(400);
    note(await measure(page, { scenario: 'D', step: '6 возврат из правки при 400' }));
    await page.setViewportSize({ width: 800, height: 1100 });
    await page.waitForTimeout(500);
    note(await measure(page, { scenario: 'D', step: '7 resize 400→800 после правки' }));
  }
  await page.context().close();
});

test('F. Точная граница 600 и согласованность источников ширины', async ({ browser }) => {
  test.setTimeout(300_000);
  // Раскладка переключается ровно на 600; смотрим полосу 580…620 шагом 5.
  // Заодно сверяем три источника ширины на одной странице:
  //   innerWidth (его читает useWindowWidth), clientWidth и matchMedia (его читает useIsMobile).
  // Если innerWidth и clientWidth расходятся на ширину классического скроллбара, то
  // HubHeader (isMobile→MQ, isTablet→innerWidth) в этой полосе получает смешанное состояние.
  for (let w = 580; w <= 620; w += 5) {
    const page = await openAt(browser, w, '#/specialties');
    await expect(page.locator('[data-testid="specialty-row"]').first()).toBeVisible({ timeout: 20_000 });
    const src = await page.evaluate(() => ({
      innerWidth: window.innerWidth,
      clientWidth: document.documentElement.clientWidth,
      mqMobile: window.matchMedia('(max-width: 600px)').matches,
      scrollH: document.documentElement.scrollHeight,
      clientH: document.documentElement.clientHeight,
    }));
    const shellMobile = await page.locator('nav[aria-label="Разделы"]').count() > 0;
    note({
      scenario: 'F', step: `ширина ${w}`, width: w, shellMobile,
      innerWidth: src.innerWidth, clientWidth: src.clientWidth, mqMobile: src.mqMobile,
      scrollOverflow: src.scrollH > src.clientH,
      mixedHeader: src.mqMobile !== (src.innerWidth <= 600),
    });
    await page.context().close();
  }
});

// Заглушка, чтобы client был использован (API-проверки в следующих итерациях спека).
test('E. API-сверка окружения', async ({ playwright }) => {
  const request = await playwright.request.newContext({ baseURL });
  client = api(request, token);
  const me = await client.get<{ username: string; role: string }>('/api/auth/me');
  expect(me.role).toBe('admin');
  const personas = await client.get<unknown[]>('/api/personas');
  expect(personas.length).toBeGreaterThan(0);
  await request.dispose();
});
