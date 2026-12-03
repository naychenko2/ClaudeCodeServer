import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import { api, collectConsoleErrors, login, seed, type Api } from './helpers';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// QA-приёмка «Шапка чата V5+» (задача 92bb6ec7) — сценарии Д3–Д6 и правило 3 переименования.
// Фикстура — .qa/chat-header-v5-fixture.json (создаётся скриптом .qa/chat-header-v5-fixture.py):
// ключевой чат (имя = имя фичи), связанный чат шага, обычный чат, закрытая без мержа фича.
//
// Замер шапки — по фактическому рендеру: шапка = ближайший предок заголовка высотой ≥56 px
// (в продукте высота держится содержимым, min-height не выставляется).

const HERE = dirname(fileURLToPath(import.meta.url));
// Фикстура — файл от .qa/chat-header-v5-fixture.py (фаза create). Путь можно переопределить
// переменной QA_FIXTURE. Без файла прогон невозможен: ключевой чат фичи не собрать
// (старт фичи — метод персон, нужен живой ход).
const FIXTURE_PATH = process.env.QA_FIXTURE ?? resolve(HERE, '../../../.qa/chat-header-v5-fixture.json');
if (!existsSync(FIXTURE_PATH)) {
  throw new Error(`Нет файла фикстуры ${FIXTURE_PATH} — создай его: python3 .qa/chat-header-v5-fixture.py create <url> <user> <pass> <data-dir>`);
}
const FIXTURE = JSON.parse(readFileSync(FIXTURE_PATH, 'utf8'));

let request: APIRequestContext;
let token: string;
let client: Api;

test.describe.configure({ mode: 'default' });

test.beforeAll(async ({ playwright, baseURL }) => {
  request = await playwright.request.newContext({ baseURL });
  token = await login(request);
  client = api(request, token);
});

test.afterAll(async () => {
  await request?.dispose();
});

async function openChat(page: Page, chatId: string, width: number, theme: 'light' | 'dark') {
  await page.setViewportSize({ width, height: 900 });
  await page.context().addInitScript(tk => localStorage.setItem('cc_token', tk as string), token);
  await page.context().addInitScript(t => localStorage.setItem('theme-mode', t as string), theme);
  // переход только по хэшу не перечитывает диплинк — грузим документ заново
  await page.goto(`/?qa=${Date.now()}/#/project/${FIXTURE.projectId}/chat/${chatId}`);
  await page.locator('[data-testid="chat-title"]').waitFor({ state: 'visible', timeout: 60_000 });
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  // системный тост стенда висит над шапкой и перехватывает клики — закрываем
  for (const btn of await page.locator('[data-testid="toast"] button[title="Закрыть"]').all()) {
    await btn.click().catch(() => undefined);
  }
}

async function measure(page: Page) {
  return page.evaluate(() => {
    const panel = document.querySelector('[data-testid="chat-panel"]');
    const title = document.querySelector('[data-testid="chat-title"]') as HTMLElement | null;
    if (!panel || !title) return null;
    // Блок шапки — предок заголовка наибольшей высоты (в панели чата): без фичи это
    // 76 px (1280) / 56 px (390), с кромкой фичи — на 2 px больше, если кромка идёт
    // отдельной строкой под тулбаром.
    let header: HTMLElement | null = null;
    for (let el = title.parentElement; el && el !== panel && el !== document.body; el = el.parentElement) {
      const h = el.getBoundingClientRect().height;
      if (h <= 200 && (!header || h > header.getBoundingClientRect().height)) header = el;
    }
    if (!header) return null;
    // Тулбар — самая высокая внутренняя строка блока (без кромки)
    let toolbar: HTMLElement | null = null;
    for (const el of Array.from(header.querySelectorAll('div'))) {
      const h = el.getBoundingClientRect().height;
      if (!toolbar || h > toolbar.getBoundingClientRect().height) toolbar = el as HTMLElement;
    }
    const rect = (e: Element) => e.getBoundingClientRect();
    const canvas = document.createElement('canvas').getContext('2d')!;
    const px = (color: string) => { canvas.clearRect(0, 0, 1, 1); canvas.fillStyle = color; canvas.fillRect(0, 0, 1, 1); return [...canvas.getImageData(0, 0, 1, 1).data].slice(0, 3).join(','); };
    const lum = (color: string) => px(color).split(',').map(Number).map(b => b / 255)
      .map(s => s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4)
      .reduce((sum, s, i) => sum + s * [0.2126, 0.7152, 0.0722][i], 0);
    const bgOf = (el: Element | null): string => {
      for (let e = el; e; e = e.parentElement) {
        const c = getComputedStyle(e).backgroundColor;
        if (c && c !== 'rgba(0, 0, 0, 0)' && c !== 'transparent') return c;
      }
      return 'rgb(255, 255, 255)';
    };
    const tl = lum(getComputedStyle(title).color), bl = lum(bgOf(header));
    const ratio = (Math.max(tl, bl) + 0.05) / (Math.min(tl, bl) + 0.05);
    const edge = document.querySelector('[data-testid="feature-card-bar"]') as HTMLElement | null;
    const edgeWrap = document.querySelector('[data-testid="chat-feature-edge"]') as HTMLElement | null;
    const acc = document.querySelector('[data-testid="feature-bar-accepted"]') as HTMLElement | null;
    const rest = document.querySelector('[data-testid="feature-bar-notCreated"]') as HTMLElement | null;
    const cs = getComputedStyle(document.documentElement);
    const tokenPx = (name: string) => px(cs.getPropertyValue(name).trim());
    const meta = header.querySelector('[data-testid="chat-meta"]');
    return {
      height: rect(header).height,
      ratio,
      hasMeta: !!meta,
      metaText: meta?.textContent ?? '',
      titleText: title.textContent ?? '',
      titleIsLink: !!title.closest('a, button'),
      titleLabel: title.closest('a, button')?.getAttribute('aria-label') ?? title.getAttribute('aria-label') ?? '',
      edgeH: edge ? rect(edge).height : null,
      edgeInsideHeader: edge ? rect(edge).bottom <= rect(header).bottom + 1 : null,
      edgeGapAfterHeader: edge ? Math.round((rect(edge).top - rect(header).bottom) * 10) / 10 : null,
      toolbarH: toolbar ? Math.round(rect(toolbar).height * 10) / 10 : null,
      edgeTopMinusToolbarBottom: edge && toolbar ? Math.round((rect(edge).top - rect(toolbar).bottom) * 10) / 10 : null,
      edgeBottomMinusHeaderBottom: edge ? Math.round((rect(edge).bottom - rect(header).bottom) * 10) / 10 : null,
      edgeWidth: edge ? rect(edge).width : null,
      headerWidth: rect(header).width,
      blockH: edgeWrap ? Math.round(rect(edgeWrap.parentElement!).height * 10) / 10 : null,
      accColor: acc ? px(getComputedStyle(acc).backgroundColor) : null,
      accGrow: acc ? Number(getComputedStyle(acc).flexGrow) : null,
      restGrow: rest ? Number(getComputedStyle(rest).flexGrow) : null,
      cInfo: tokenPx('--c-info'), cTextMuted: tokenPx('--c-text-muted'), cSuccess: tokenPx('--c-success'),
    };
  });
}

test('ключевой чат: заголовок — имя фичи со ссылкой; дубля в мете нет; контраст ≥4,5:1', async ({ page }) => {
  const errors = collectConsoleErrors(page);
  for (const theme of ['light', 'dark'] as const) {
    await openChat(page, FIXTURE.keyChatId, 1280, theme);
    const title = page.locator('[data-testid="chat-title"]');
    await expect.soft(title, `заголовок ключевого чата (${theme})`).toHaveText(FIXTURE.epicTitle);
    await expect.soft(page.locator('[data-testid="feature-chat-link"]'), 'тихой ссылки фичи в ключевом чате нет').toHaveCount(0);
    const m = await measure(page);
    expect.soft(m, 'шапка не найдена').not.toBeNull();
    expect.soft(m!.titleIsLink, 'заголовок ключевого чата — ссылка').toBe(true);
    expect.soft(m!.titleLabel, 'доступное имя ссылки содержит имя фичи и назначение')
      .toMatch(new RegExp(`${FIXTURE.epicTitle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}.*ключевой чат фичи`));
    expect.soft(m!.metaText.includes(FIXTURE.epicTitle), 'дубля имени фичи в мете нет').toBe(false);
    expect.soft(m!.ratio, `контраст заголовка (${theme})`).toBeGreaterThanOrEqual(4.5);
    expect.soft(m!.height, 'высота шапки 76 px').toBeGreaterThanOrEqual(76);
  }
  expect(errors, 'ошибок консоли нет').toEqual([]);
});

test('тап по заголовку-ссылке: страница фичи без поповера, фокус на её заголовке, «К чату» — возврат фокуса', async ({ page }) => {
  await openChat(page, FIXTURE.keyChatId, 1280, 'light');
  await page.locator('[data-testid="chat-title"]').click({ force: true });
  await expect.soft(page.locator('[data-testid="feature-popover"]'), 'поповера фичи нет').toHaveCount(0);
  const hero = page.locator('[data-testid="feature-page-hero-title"]');
  await hero.waitFor({ state: 'visible', timeout: 30_000 });
  await expect.soft(hero, 'страница фичи открылась').toHaveText(FIXTURE.epicTitle);
  await expect.soft(hero, 'фокус на заголовке страницы').toBeFocused();
  // возврат из страницы фичи: на десктопе — значок ✕ (подпись «Закрыть»), на 390 — «Чат»
  // с полным текстом «К чату «…»» в title/aria-label
  const backBtn = page.locator('[data-testid="feature-page-close"]').first();
  await expect.soft(backBtn, 'кнопка возврата из страницы фичи есть').toBeVisible();
  await backBtn.click({ force: true });
  await page.locator('[data-testid="chat-title"]').waitFor({ state: 'visible' });
  await expect.soft(page.locator('[data-testid="chat-title"]'), 'фокус на исходной ссылке').toBeFocused();
});

test('связанный чат шага: своё имя + тихая ссылка на фичу в мете; кромка 2 px, цвет — состояние', async ({ page }) => {
  for (const width of [1280, 390]) {
    await openChat(page, FIXTURE.stepChatId, width, 'light');
    const title = page.locator('[data-testid="chat-title"]');
    await expect.soft(title, `заголовок связанного чата (${width})`).toHaveText('qa-chv5fix-чат шага');
    const link = page.locator('[data-testid="feature-chat-link"]');
    await expect.soft(link, 'тихая ссылка на фичу есть').toHaveCount(1);
    await expect.soft(link, 'ссылка ведёт на фичу').toHaveText(FIXTURE.epicTitle);
    const m = await measure(page);
    console.log(`измерение связанного чата ${width}:`, JSON.stringify(m));
    expect.soft(m, 'шапка не найдена').not.toBeNull();
    expect.soft(Math.abs(m!.edgeH! - 2), `кромка ровно 2 px (${width})`).toBeLessThanOrEqual(0.5);
    expect.soft(m!.edgeInsideHeader, 'кромка внутри высоты шапки').toBe(true);
    expect.soft(m!.accColor, `заполнение кромки — цвет состояния «идёт» (${width})`).toBe(m!.cInfo);
    expect.soft(m!.accGrow! + m!.restGrow!, 'части кромки = знаменатель').toBe(100);
    expect.soft(m!.accGrow!, 'незавершённая фича не выглядит принятой целиком').toBeLessThan(100);
  }
});

test('закрытая без мержа фича: кромка приглушена и не показывает 100 %', async ({ page }) => {
  await openChat(page, FIXTURE.closedChatId, 1280, 'light');
  const m = await measure(page);
  console.log('измерение закрытой фичи:', JSON.stringify(m));
  expect.soft(m, 'шапка не найдена').not.toBeNull();
  expect.soft(m!.edgeH, 'кромка есть').not.toBeNull();
  expect.soft(m!.accColor, 'заполнение закрытой без мержа — приглушённый цвет').toBe(m!.cTextMuted);
  expect.soft(m!.accGrow!, 'закрытая без мержа не обязана быть 100 %').toBeLessThan(100);
});

test('переименование из шапки: пояснение о фиче, отмена, успех — имя фичи и ключевого чата', async ({ page }) => {
  await openChat(page, FIXTURE.keyChatId, 1280, 'light');
  await page.getByRole('button', { name: 'Ещё действия' }).click();
  await page.getByText('Переименовать', { exact: true }).first().click();
  const dialog = page.getByRole('heading', { name: 'Переименовать фичу' });
  await expect.soft(dialog, 'диалог переименования фичи открылся').toBeVisible();
  await expect.soft(page.getByText('Изменится имя фичи и её ключевого чата.'), 'пояснение о ключевом чате есть').toBeVisible();
  const field = page.locator('input[title="Название фичи"]');
  await expect.soft(field, 'поле открыто текущим именем фичи').toHaveValue(FIXTURE.epicTitle);

  // Отмена — 0 изменений
  await page.getByRole('button', { name: 'Отмена' }).click();
  await expect.soft(page.locator('[data-testid="chat-title"]'), 'имя не изменилось после отмены').toHaveText(FIXTURE.epicTitle);

  // Успех: новое имя фичи и ключевого чата
  await page.getByRole('button', { name: 'Ещё действия' }).click();
  await page.getByText('Переименовать', { exact: true }).first().click();
  const newTitle = `${FIXTURE.epicTitle} · новое имя`;
  await page.locator('input[title="Название фичи"]').fill(newTitle);
  await page.getByRole('button', { name: 'Переименовать фичу' }).click();
  await expect.soft(page.locator('[data-testid="chat-title"]'), 'заголовок ключевого чата = новое имя')
    .toHaveText(newTitle, { timeout: 15_000 });
  // Имя чата шага не изменилось
  await openChat(page, FIXTURE.stepChatId, 1280, 'light');
  await expect.soft(page.locator('[data-testid="chat-title"]'), 'имя чата шага прежнее').toHaveText('qa-chv5fix-чат шага');
  // После перезагрузки имя сохранилось
  await openChat(page, FIXTURE.keyChatId, 1280, 'light');
  await expect.soft(page.locator('[data-testid="chat-title"]'), 'имя сохранилось после перезагрузки').toHaveText(newTitle);
  // Вернуть прежнее имя, чтобы фикстура осталась пригодной для повторов
  await page.getByRole('button', { name: 'Ещё действия' }).click();
  await page.getByText('Переименовать', { exact: true }).first().click();
  await page.locator('input[title="Название фичи"]').fill(FIXTURE.epicTitle);
  await page.getByRole('button', { name: 'Переименовать фичу' }).click();
  await expect.soft(page.locator('[data-testid="chat-title"]'), 'имя возвращено').toHaveText(FIXTURE.epicTitle, { timeout: 15_000 });
});

test('обычный чат: переименование прежнее (не диалог фичи)', async ({ page }) => {
  await openChat(page, FIXTURE.ordinaryChatId, 1280, 'light');
  await page.getByRole('button', { name: 'Ещё действия' }).click();
  await page.getByText('Переименовать', { exact: true }).first().click();
  await expect.soft(page.getByRole('heading', { name: 'Переименовать фичу' }), 'диалог фичи у обычного чата не открывается').toHaveCount(0);
  const input = page.locator('input[title="Название чата"], input[placeholder*="Название"], input[aria-label*="азвание"]').first();
  await expect.soft(input, 'поле названия чата доступно').toBeVisible();
});

test('на 390: тач-цель подтверждения ≥40, Escape закрывает диалог', async ({ page }) => {
  await openChat(page, FIXTURE.keyChatId, 390, 'light');
  await page.getByRole('button', { name: 'Ещё действия' }).click();
  await page.getByText('Переименовать', { exact: true }).first().click();
  const confirm = page.getByRole('button', { name: 'Переименовать фичу' });
  await expect.soft(confirm, 'кнопка подтверждения видна').toBeVisible();
  const box = await confirm.boundingBox();
  expect.soft(box!.width >= 40 && box!.height >= 40, `тач-цель подтверждения ≥40 (${box!.width}×${box!.height})`).toBe(true);
  await page.keyboard.press('Escape');
  await expect.soft(page.getByRole('heading', { name: 'Переименовать фичу' }), 'Escape закрыл диалог').toHaveCount(0);
});
