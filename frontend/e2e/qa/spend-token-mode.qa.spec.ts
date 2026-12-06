import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import { api, login, type Api } from './helpers';

// Приёмка фичи «Аналитика токенов: режим эффективных токенов» (эпик df64cba2).
// Сценарий на живом стенде: тумблер режима, переживание перезагрузки, откат при
// ошибке PUT, паспорт хода (чтение кэша «не в счёте»), деньги/счётчики в обоих режимах.

const MODE_GROUP = '[aria-label="Режим подсчёта токенов"]';

// Ошибки консоли, которые относятся к приложению. Шрифты с fonts.googleapis.com
// в этом окружении роняются по net::ERR_NETWORK_CHANGED (внешняя сеть машины) —
// к фиче отношения не имеют, и в отчёт не идут. Ошибки приложения (pageerror,
// ошибки наших запросов) — идут.
function collectAppErrors(page: Page) {
  const sink: string[] = [];
  page.on('console', m => {
    if (m.type() !== 'error') return;
    const t = m.text();
    if (t.includes('net::ERR_NETWORK_CHANGED')) return;
    sink.push(`[error] ${t}`);
  });
  page.on('pageerror', e => sink.push(`[pageerror] ${e}`));
  return sink;
}

let request: APIRequestContext;
let token: string;
let client: Api;

// Без serial: падение одного сценария не должно каскадировать остальные —
// каждый проверяет свой кусок контракта независимо.
test.describe.configure({ mode: 'default' });

test.beforeAll(async ({ playwright, baseURL }) => {
  request = await playwright.request.newContext({ baseURL });
  token = await login(request);
  client = api(request, token);
});

test.afterAll(async () => {
  // Возврат к полному режиму, чтобы стенд не остался в изменённом состоянии
  try {
    await client.put('/api/auth/spend-token-mode', { mode: 'full' });
  } catch { /* стенд мог уже быть погашен */ }
  await request?.dispose();
});

async function openSpend(page: Page, opts: { width?: number; height?: number; theme?: 'light' | 'dark' } = {}) {
  // addInitScript на страницу, а не на контекст: страница-фикстура уже создана
  // к моменту вызова, и контекстный скрипт её не покрывает.
  await page.addInitScript((tk: string) => localStorage.setItem('cc_token', tk), token);
  if (opts.theme) {
    await page.addInitScript((th: string) => localStorage.setItem('theme-mode', th), opts.theme);
  }
  if (opts.width) await page.setViewportSize({ width: opts.width, height: opts.height ?? 900 });
  // query в URL обязателен: деплинк читается ОДИН раз на старте, и без него
  // «#/#/spend» схлопывается в «#/#/home» (раздел не открывается).
  await page.goto('/?qa=eff#/spend');
  await expect(page.locator(MODE_GROUP)).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText('ходов', { exact: true })).toBeVisible({ timeout: 30_000 });
}

async function currentMode(client: Api): Promise<string> {
  const me = await client.get<{ spendTokenMode: string }>('/api/auth/me');
  return me.spendTokenMode;
}

// Итог в шапке раздела — крупное число над подписью. Формат как fmtTok: «97.2k», «1.2M».
async function heroTotal(page: Page): Promise<number> {
  const txt = (await page.locator('span[title="Открыть в анализе"]').first().innerText()).trim();
  const m = /^([\d.]+)([kM])?$/.exec(txt.replace(/\s/g, ''));
  if (!m) throw new Error(`не разобрали итог: «${txt}»`);
  const base = Number(m[1]);
  return m[2] === 'M' ? Math.round(base * 1e6) : m[2] === 'k' ? Math.round(base * 1e3) : base;
}

test('тумблер режима: переключение меняет итог, деньги и счётчики не меняются', async ({ page }) => {
  const errors = collectAppErrors(page);
  await openSpend(page, { width: 1280, height: 900 });

  await client.put('/api/auth/spend-token-mode', { mode: 'full' });
  await page.reload();
  await expect(page.locator(MODE_GROUP)).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText('ходов', { exact: true })).toBeVisible({ timeout: 30_000 });

  const fullTotal = await heroTotal(page);
  const fullTurns = await page.getByText('ходов', { exact: true }).locator('..').locator('div').first().innerText();
  const fullRub = await page.getByText('озвучка', { exact: true }).count()
    ? await page.getByText('озвучка', { exact: true }).locator('..').locator('div').first().innerText()
    : null;

  // Подсказка под hero видна в полном режиме
  await expect(page.getByText('вход + запись кэша + чтение кэша + выход')).toBeVisible();

  // Переключаем на эффективные
  await page.locator(MODE_GROUP).getByText('Эффективные', { exact: true }).click();
  await expect(page.getByText('без чтения кэша: вход + запись кэша + выход')).toBeVisible({ timeout: 15_000 });
  await expect.poll(() => currentMode(client), { timeout: 15_000 }).toBe('effective');

  const effTotal = await heroTotal(page);
  expect(effTotal, 'эффективный итог меньше полного').toBeLessThan(fullTotal);

  // Деньги и счётчики не изменились
  const effTurns = await page.getByText('ходов', { exact: true }).locator('..').locator('div').first().innerText();
  expect(effTurns, 'число ходов не зависит от режима').toBe(fullTurns);
  const effRub = await page.getByText('озвучка', { exact: true }).count()
    ? await page.getByText('озвучка', { exact: true }).locator('..').locator('div').first().innerText()
    : null;
  expect(effRub, 'рубли озвучки не зависят от режима').toBe(fullRub);

  // Плитки hero складываются в итог: in + out + cache create = итог.
  // Числа беру из API (плитки округлены до «k», обратно из текста не точны),
  // а из UI проверяю, что показаны именно эти значения и что в эффективном
  // режиме на месте плитка «cache create» вместо «cache read».
  const ov = await client.get<{ totals: { input: number; output: number; cacheCreation: number; cacheRead: number; total: number } }>(
    '/api/spend/overview?scope=all&tokens=effective');
  const t = ov.totals;
  expect(t.input + t.output + t.cacheCreation, 'вход + выход + запись кэша = итог').toBe(t.total);
  // На экране итог округлён (fmtTok: «97.2k»), поэтому сверяем форматированную строку
  const fmtTok = (n: number) => {
    const r = Math.round(n);
    if (r >= 1e6) return (r / 1e6).toFixed(1).replace(/\.0$/, '') + 'M';
    if (r >= 1e3) return (r / 1e3).toFixed(1).replace(/\.0$/, '') + 'k';
    return String(r);
  };
  const heroText = (await page.locator('span[title="Открыть в анализе"]').first().innerText()).trim();
  expect(heroText, 'итог на экране = форматированный итог из API').toBe(fmtTok(t.total));

  const tiles = await page.evaluate(() => {
    const out: Record<string, string> = {};
    document.querySelectorAll('*').forEach(el => {
      if (el.children.length === 0) {
        const label = el.textContent?.trim() ?? '';
        if (label === 'in / out' || label === 'cache create' || label === 'cache read') {
          const value = el.previousElementSibling?.textContent?.trim() ?? '';
          out[label] = value;
        }
      }
    });
    return out;
  });
  expect(tiles['cache create'], 'в эффективном режиме показана плитка cache create').toBeDefined();
  expect(tiles['cache read'], 'в эффективном режиме плитки cache read нет').toBeUndefined();
  expect(tiles['in / out'], 'плитка in / out показана').toBeDefined();

  expect(errors, 'в консоли не должно быть ошибок').toEqual([]);
});

// КРАСНЫЙ ТЕСТ — свидетельство дефекта D1: выбор режима не переживает
// перезагрузку страницы. /me отдаёт 'effective', а раздел после reload
// показывает «Полные» и запрашивает tokens=full: стор режима существует
// в двух экземплярах (хост сидит из /me, remote-чанк spend читает свой).
test('выбор режима переживает перезагрузку и хранится в профиле', async ({ page }) => {
  await openSpend(page, { width: 1280, height: 900 });
  await client.put('/api/auth/spend-token-mode', { mode: 'effective' });
  await page.reload();
  await expect(page.locator(MODE_GROUP)).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText('ходов', { exact: true })).toBeVisible({ timeout: 30_000 });

  await expect.poll(() => currentMode(client)).toBe('effective');
  // ВНИМАНИЕ: ожидаемое поведение — после перезагрузки экран показывает
  // сохранённый эффективный режим. На текущем стенде этого НЕ происходит
  // (/me отдаёт effective, экран остаётся в полном режиме) — дефект D1.
  await expect(page.getByText('без чтения кэша: вход + запись кэша + выход')).toBeVisible();

  // Возврат к полному
  await client.put('/api/auth/spend-token-mode', { mode: 'full' });
  await page.reload();
  await expect(page.getByText('вход + запись кэша + чтение кэша + выход')).toBeVisible({ timeout: 30_000 });
});

test('ошибка PUT: выбор откатывается к прежнему, тост показывает ошибку', async ({ page }) => {
  await openSpend(page, { width: 1280, height: 900 });
  await client.put('/api/auth/spend-token-mode', { mode: 'full' });
  await page.reload();
  await expect(page.getByText('вход + запись кэша + чтение кэша + выход')).toBeVisible({ timeout: 30_000 });

  // Роняем PUT режима
  await page.route('**/api/auth/spend-token-mode', route =>
    route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"стенд"}' }));

  await page.locator(MODE_GROUP).getByText('Эффективные', { exact: true }).click();

  // Тост об ошибке
  await expect(page.getByText('Режим не сохранён')).toBeVisible({ timeout: 15_000 });
  // Откат: подпись под hero снова полная, профиль не изменился
  await expect(page.getByText('вход + запись кэша + чтение кэша + выход')).toBeVisible({ timeout: 15_000 });
  expect(await currentMode(client), 'профиль остался в полном режиме').toBe('full');

  await page.unroute('**/api/auth/spend-token-mode');
});

test('паспорт хода: Cache read приглушён с «не в счёте» и не входит в полосы состава', async ({ page }) => {
  await openSpend(page, { width: 1280, height: 900 });
  // Режим включаем кликом по тумблеру (после reload он не подхватывается — дефект D1,
  // см. соседний тест), поэтому здесь так: так проверяется сам паспорт.
  await page.locator(MODE_GROUP).getByText('Эффективные', { exact: true }).click();
  await expect(page.getByText('без чтения кэша: вход + запись кэша + выход')).toBeVisible({ timeout: 15_000 });
  await expect.poll(() => currentMode(client), { timeout: 15_000 }).toBe('effective');

  // Клик по строке «Дорогие ходы» открывает анализ с паспортом выбранного хода
  const card = page.getByText('Дорогие ходы').locator('xpath=ancestor::div[1]/..');
  await card.locator('text=/\\d{2}\\.\\d{2} \\d{2}:\\d{2}/').first().click();
  await expect(page.getByText('Паспорт хода')).toBeVisible({ timeout: 20_000 });

  // Плитка Cache read остаётся, но помечена «не в счёте»
  const passport = page.locator('text=Паспорт хода').locator('..').locator('..');
  await expect(passport.getByText('не в счёте')).toBeVisible();
  await expect(passport.getByText('Cache read', { exact: true })).toBeVisible();

  // В составе хода полосы «Cache read» нет
  const compSection = page.locator('text=Состав хода по типам токенов').locator('..');
  await expect(compSection.getByText('Cache read', { exact: true })).toHaveCount(0);
  await expect(compSection.getByText('Input', { exact: true })).toBeVisible();

  await client.put('/api/auth/spend-token-mode', { mode: 'full' });
});

test('мобильный 360: тумблер-переключатель переключает режим', async ({ page }) => {
  const errors = collectAppErrors(page);
  await openSpend(page, { width: 360, height: 900 });
  const fullTotal = await heroTotal(page);
  await page.locator(MODE_GROUP).getByText('Эффективные', { exact: true }).click();
  await expect(page.getByText('без чтения кэша: вход + запись кэша + выход')).toBeVisible({ timeout: 15_000 });
  await expect.poll(() => currentMode(client), { timeout: 15_000 }).toBe('effective');
  const effTotal = await heroTotal(page);
  expect(effTotal, 'эффективный итог на мобиле меньше полного').toBeLessThan(fullTotal);
  await client.put('/api/auth/spend-token-mode', { mode: 'full' });
  expect(errors, 'в консоли не должно быть ошибок').toEqual([]);
});

test('скриншоты 360 и 1280 в обеих темах', async ({ context, baseURL }) => {
  const shots: string[] = [];
  for (const theme of ['light', 'dark'] as const) {
    for (const width of [360, 1280]) {
      const ctx = await context.browser()!.newContext({ viewport: { width, height: 900 }, baseURL: baseURL! });
      await ctx.addInitScript(tk => localStorage.setItem('cc_token', tk as string), token);
      await ctx.addInitScript(th => localStorage.setItem('theme-mode', th as string), theme);
      const p = await ctx.newPage();
      await p.goto('/?qa=eff#/spend');
      await expect(p.locator(MODE_GROUP)).toBeVisible({ timeout: 30_000 });
      await expect(p.getByText('ходов', { exact: true })).toBeVisible({ timeout: 30_000 });
      const dir = '/home/an/Sources/ClaudeCodeServer-spend-token-modes/.cc-attachments/qa-eff';
      const file = `${dir}/spend-${theme}-${width}.png`;
      await p.screenshot({ path: file, fullPage: false });
      shots.push(file);
      // Тот же кадр в эффективном режиме — тумблер переключается кликом
      await p.locator(MODE_GROUP).getByText('Эффективные', { exact: true }).click();
      await expect(p.getByText('без чтения кэша: вход + запись кэша + выход')).toBeVisible({ timeout: 15_000 });
      const fileEff = `${dir}/spend-${theme}-${width}-effective.png`;
      await p.screenshot({ path: fileEff, fullPage: false });
      shots.push(fileEff);
      await ctx.close();
    }
  }
  console.log('СКРИНШОТЫ: ' + shots.join(', '));
  expect(shots.length).toBe(8);
});
