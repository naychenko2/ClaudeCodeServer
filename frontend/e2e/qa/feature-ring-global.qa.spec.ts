import { test, expect, type APIRequestContext, type Page, type Locator } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { api, login, type Api } from './helpers';

// Замер нового focus-кольца продукта (коммит 14ecdcff8): SHADOW.focus =
// «0 0 0 2px <ядро>, 0 0 0 4px rgba(...)» — ядро сплошным цветом + ореол.
//
// Что меряем (места вне экрана фичи, где кольцо общее для всего продукта):
//   1. ОБРЕЗКА: запас от края элемента до ближайшего обрезающего предка
//      (overflow != visible) — кольцо 4 px должно в него укладываться.
//   2. ВИД: читается ли ореол как свечение или кольцо выглядит плотным 2 px.
//   3. TOGGLE во включённом положении: видно ли ядро на своём accent-фоне.
//   4. Обычные элементы: не стало ли кольцо слишком заметным.
//
// Места — продуктовые (работают и на собранном стенде). Витрина #/ui-kit
// существует только в dev-сборке (import.meta.env.DEV), поэтому меряется
// отдельно и помечается «(dev)», когда доступна.

const RING = 4;                 // наружный радиус кольца (ореол), px
const SHOTS = '/home/an/Sources/ClaudeCodeServer-feature-ds/.cc-attachments/qa-feature-ring';
const PREFIX = 'qa-ring-';
const BASE = process.env.PLAYWRIGHT_BASE_URL || 'http://127.0.0.1:5561';

let request: APIRequestContext;
let token: string;
let client: Api;
let chatId: string;
let projectId: string;
let epicId: string;
const created: Array<() => Promise<unknown>> = [];

test.describe.configure({ mode: 'serial' });

test.beforeAll(async ({ playwright, baseURL }) => {
  mkdirSync(SHOTS, { recursive: true });
  request = await playwright.request.newContext({ baseURL });
  token = await login(request);
  client = api(request, token);
  const stamp = Date.now();
  const chat = await client.post<{ id: string }>('/api/chats', { name: `${PREFIX}чат` });
  chatId = chat.id;
  created.push(() => client.del(`/api/chats/${chatId}`));
  const p = await client.post<{ id: string }>('/api/projects', {
    name: `${PREFIX}p-${stamp}`, rootPath: `/tmp/${PREFIX}p-${stamp}`, createDirectory: true,
  });
  projectId = p.id;
  created.push(() => client.del(`/api/projects/${projectId}`));
  const epic = await client.post<{ id: string }>(`/api/projects/${projectId}/tasks`, {
    title: `${PREFIX}epic-${stamp}`, description: 'Фикстура замера кольца фокуса', role: 'feature',
  });
  epicId = epic.id;
  created.push(() => client.del(`/api/tasks/${epicId}`));
});

test.afterAll(async () => {
  for (const undo of created.splice(0).reverse()) {
    try { await undo(); } catch { /* уборка best-effort */ }
  }
  await request?.dispose();
});

// ── инструменты замера ───────────────────────────────────────────────────────────────────

function parseRgb(rgb: string): [number, number, number, number] {
  const m = rgb.match(/rgba?\(([^)]+)\)/);
  if (!m) return [0, 0, 0, 1];
  const parts = m[1].split(',').map(x => parseFloat(x.trim()));
  return [parts[0] ?? 0, parts[1] ?? 0, parts[2] ?? 0, parts.length > 3 ? parts[3] : 1];
}
function luminance(rgb: string): number {
  const p = parseRgb(rgb);
  if (p[3] < 1) return -1;
  const f = (v: number) => { const c = v / 255; return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4); };
  return 0.2126 * f(p[0]) + 0.7152 * f(p[1]) + 0.0722 * f(p[2]);
}
function contrast(a: string, b: string): number {
  const l1 = luminance(a), l2 = luminance(b);
  if (l1 < 0 || l2 < 0) return -1;
  const hi = Math.max(l1, l2), lo = Math.min(l1, l2);
  return +((hi + 0.05) / (lo + 0.05)).toFixed(2);
}
/** Полупрозрачный цвет поверх непрозрачной подложки (композит по альфе). */
function over(fg: string, bg: string): string {
  const f = parseRgb(fg), b = parseRgb(bg);
  const a = f[3];
  const mix = (i: number) => Math.round(f[i] * a + b[i] * (1 - a));
  return `rgb(${mix(0)}, ${mix(1)}, ${mix(2)})`;
}

/** Фактическая подложка под элементом: первый непрозрачный фон вверх по дереву. */
async function surfaceBg(locator: Locator): Promise<string> {
  return locator.evaluate(el => {
    let node: HTMLElement | null = (el as HTMLElement).parentElement;
    while (node) {
      const bg = getComputedStyle(node).backgroundColor;
      const m = bg.match(/rgba?\(([^)]+)\)/);
      const a = m && m[1].split(',').length > 3 ? parseFloat(m[1].split(',')[3]) : 1;
      if (a >= 1 && bg !== 'rgba(0, 0, 0, 0)') return bg;
      node = node.parentElement;
    }
    return 'rgba(0, 0, 0, 0)';
  });
}

/**
 * Геометрия кольца: прямоугольник элемента и цепочка обрезающих предков
 * (overflow != visible) с запасами от каждой стороны. Запас — расстояние от
 * края элемента до края предка: меньше RING → кольцо срежется.
 */
async function ringGeometry(locator: Locator, ring: number): Promise<any> {
  return locator.evaluate((el, ring) => {
    const r = el.getBoundingClientRect();
    const clippers: any[] = [];
    let n = el.parentElement;
    while (n) {
      const cs = getComputedStyle(n);
      const clips = cs.overflow !== 'visible' || cs.overflowX !== 'visible' || cs.overflowY !== 'visible';
      if (clips) {
        const nr = n.getBoundingClientRect();
        clippers.push({
          tag: n.tagName,
          cls: String(n.className || '').slice(0, 48),
          overflow: `${cs.overflow}/${cs.overflowX}/${cs.overflowY}`,
          left: +(r.left - nr.left).toFixed(1),
          right: +(nr.right - r.right).toFixed(1),
          top: +(r.top - nr.top).toFixed(1),
          bottom: +(nr.bottom - r.bottom).toFixed(1),
        });
      }
      n = n.parentElement;
    }
    const margins = clippers.flatMap(c => [c.left, c.right, c.top, c.bottom]);
    const min = margins.length ? Math.min(...margins) : null;
    return {
      rect: { l: +r.left.toFixed(1), t: +r.top.toFixed(1), r: +r.right.toFixed(1), b: +r.bottom.toFixed(1), w: +r.width.toFixed(1), h: +r.height.toFixed(1) },
      clippers,
      minMargin: min,
      ringFits: min === null ? true : min >= ring,
    };
  }, ring);
}

/** Фокус с клавиатуры: :focus-visible нужен для кольца на :focus-visible-контролах. */
async function focusVisible(page: Page, loc: Locator): Promise<boolean> {
  // Одно нажатие клавиши включает клавиатурную модальность — после него и
  // программный focus() даёт :focus-visible.
  await page.keyboard.press('Tab');
  // Фокус ставим напрямую: locator.focus() ждёт «стабильности» элемента, а страница
  // фичи перерисовывается по таймеру (useNow) — элемент никогда не бывает стабильным.
  await loc.evaluate(el => (el as HTMLElement).focus());
  await page.waitForTimeout(150);
  const ok = await loc.evaluate(el => el.matches(':focus-visible'));
  if (ok) return true;
  // Фолбэк: дойти Tab'ом (клавиатурная модальность включает :focus-visible).
  for (let i = 0; i < 15; i++) {
    await page.keyboard.press('Tab');
    const hit = await loc.evaluate(el => el === document.activeElement && el.matches(':focus-visible'));
    if (hit) return true;
  }
  return false;
}

/** Разбор box-shadow на ядро и ореол: «0 0 0 2px rgb(...) , 0 0 0 4px rgba(...)». */
function parseShadow(shadow: string): { core: string | null; halo: string | null; spreads: number[] } {
  const layers = shadow.match(/(rgba?\([^)]*\)|#[0-9A-Fa-f]{3,8})/g) ?? [];
  const spreads = (shadow.match(/0 0 0 (\d+(?:\.\d+)?)px/g) ?? []).map(s => parseFloat(s.replace(/[^0-9.]/g, '')));
  const core = layers.find(l => l.startsWith('#')) ?? (layers.find(l => !/,\s*0\.\d+\)$/.test(l)) ?? null);
  const halo = layers.find(l => l !== core) ?? null;
  return { core, halo, spreads };
}

/** Снимок области вокруг элемента (кольцо выходит за рамку — нужен запас). */
async function shotAround(page: Page, loc: Locator, name: string, pad = 14) {
  const g = await ringGeometry(loc, RING);
  const r = g.rect;
  await page.screenshot({
    path: `${SHOTS}/${name}.png`,
    clip: {
      x: Math.max(0, r.l - pad), y: Math.max(0, r.t - pad),
      width: Math.min(1280 - Math.max(0, r.l - pad), r.r - r.l + pad * 2),
      height: r.b - r.t + pad * 2,
    },
  });
}

/** Полный замер одного места: геометрия + стили фокуса + контрасты. */
async function measure(page: Page, loc: Locator, name: string) {
  // Подложка: собственный непрозрачный фон элемента, иначе — первый непрозрачный фон вверх.
  const ownBg = await loc.evaluate(el => getComputedStyle(el).backgroundColor);
  const m = ownBg.match(/rgba?\(([^)]+)\)/);
  const alpha = m && m[1].split(',').length > 3 ? parseFloat(m[1].split(',')[3]) : 1;
  const bg = (alpha >= 1 && ownBg !== 'rgba(0, 0, 0, 0)') ? ownBg : await surfaceBg(loc);
  const geo = await ringGeometry(loc, RING);
  const fv = await focusVisible(page, loc);
  await page.waitForTimeout(200);
  const styles = await loc.evaluate(el => {
    const cs = getComputedStyle(el);
    return { shadow: cs.boxShadow, bg: cs.backgroundColor, outline: `${cs.outlineWidth} ${cs.outlineStyle} ${cs.outlineColor}` };
  });
  const { core, halo, spreads } = parseShadow(styles.shadow);
  await shotAround(page, loc, name);
  return {
    name, focusVisible: fv, bg, ownBg, geo,
    shadow: styles.shadow, outline: styles.outline,
    core, halo, spreads,
    coreOverBg: core ? over(core, bg) : null,
    coreContrastToBg: core ? contrast(core, bg) : null,
    haloOverBg: halo ? over(halo, bg) : null,
    haloContrastToBg: halo ? contrast(over(halo, bg), bg) : null,
  };
}

// ── страницы ────────────────────────────────────────────────────────────────────────────

async function open(page: Page, url: string, theme: 'light' | 'dark', width = 1280) {
  await page.setViewportSize({ width, height: 900 });
  await page.addInitScript(t => localStorage.setItem('cc_token', t as string), token);
  await page.goto(url);
  await page.waitForTimeout(2000);
  // Тему ставим после первой загрузки и перезагружаем: addInitScript'ы накапливаются
  // и выполняются в обратном порядке — при двух темах подряд последняя установка
  // терялась (замер отдавал светлую вместо тёмной).
  await page.evaluate(t => localStorage.setItem('theme-mode', t as string), theme);
  await page.reload();
  await page.waitForTimeout(4000);
  await page.mouse.move(0, 0);
  await page.waitForTimeout(300);
}

/** Эффективная тема страницы (data-theme на <html>). */
async function themeOf(page: Page): Promise<string> {
  return page.evaluate(() => (document.documentElement as HTMLElement).dataset.theme ?? '');
}

// ── 1. Места вне экрана фичи: обрезка кольца ─────────────────────────────────────────────

test('обрезка кольца: продуктовые места вне экрана фичи', async ({ page }) => {
  const out: any = {};

  // Место 1 — строка чата в списке.
  await open(page, `${BASE}/?qa=1#/chats`, 'dark');
  const chatRow = page.locator('.cc-chat-card-focus').first();
  await expect(chatRow).toBeVisible({ timeout: 20_000 });
  out['строка чата'] = { ...await measure(page, chatRow, 'ring-chat-row-dark'), theme: await themeOf(page) };

  // Место 2 — обычная кнопка Button в шапке списка (контроль: у Button кольца нет).
  const newChat = page.locator('[data-testid="chat-new-button"]');
  await expect(newChat).toBeVisible({ timeout: 20_000 });
  out['кнопка «Новый чат» (Button — контроль)'] = { ...await measure(page, newChat, 'ring-newchat-dark'), theme: await themeOf(page) };

  // Место 3 — кнопка cc-iconbtn в шапке чата.
  await open(page, `${BASE}/?qa=2#/chats/${chatId}`, 'dark');
  const more = page.getByRole('button', { name: 'Ещё действия' });
  await expect(more).toBeVisible({ timeout: 20_000 });
  out['кнопка «Ещё действия» (cc-iconbtn)'] = { ...await measure(page, more, 'ring-chat-more-dark'), theme: await themeOf(page) };

  // Место 4 — поле ввода (композер): контроль «кольца нет».
  const composer = page.locator('textarea.cc-composer-input');
  await expect(composer).toBeVisible({ timeout: 20_000 });
  out['поле ввода (композер — контроль)'] = { ...await measure(page, composer, 'ring-composer-dark'), theme: await themeOf(page) };

  console.log('RING-1', JSON.stringify(out));
  expect(true).toBe(true);
});

// ── 1а. Вкладка страницы фичи и витрина ui-кита (dev) ───────────────────────────────────

test('обрезка кольца: вкладка страницы фичи и витрина', async ({ page }) => {
  const out: any = {};

  // Место 5 — вкладка полосы страницы фичи (cc-tab).
  await open(page, `${BASE}/?qa=3#/project/${projectId}/feature/${epicId}`, 'dark');
  const tab = page.locator('[data-testid="feature-page-tabs"] [role="tab"]').first();
  await expect(tab).toBeVisible({ timeout: 20_000 });
  console.log('FEATURE-STATE', JSON.stringify(await page.evaluate(() => ({
    tabs: document.querySelectorAll('[role="tab"]').length,
    hash: location.hash,
    text: (document.body.innerText || '').slice(0, 200),
  }))));
  try {
    out['вкладка страницы фичи (cc-tab)'] = { ...await measure(page, tab, 'ring-feature-tab-dark'), theme: await themeOf(page) };
  } catch (e) {
    out['вкладка страницы фичи (cc-tab)'] = { error: String(e).slice(0, 200) };
  }

  // Общий план: как кольцо выглядит на фоне обычных элементов (пункт 4).
  await tab.evaluate(el => (el as HTMLElement).focus());
  await page.waitForTimeout(300);
  await page.screenshot({ path: `${SHOTS}/feature-tab-context.png`, fullPage: false });

  // Место 6 — витрина ui-кита (только dev-сборка): вкладка и кнопка.
  await open(page, `${BASE}/?qa=4#/ui-kit`, 'dark');
  const kitTab = page.getByRole('tab');
  if (await kitTab.count() > 0) {
    const t = kitTab.first();
    await expect(t).toBeVisible({ timeout: 20_000 });
    out['вкладка ui-кита (dev)'] = { ...await measure(page, t, 'ring-kit-tab-dark'), theme: await themeOf(page) };
  }
  const kitBtn = page.locator('button.cc-iconbtn');
  if (await kitBtn.count() > 0) {
    const b = kitBtn.first();
    await expect(b).toBeVisible({ timeout: 20_000 });
    out['кнопка ui-кита (dev)'] = { ...await measure(page, b, 'ring-kit-button-dark'), theme: await themeOf(page) };
  }

  console.log('RING-1b', JSON.stringify(out));
  expect(true).toBe(true);
});

// ── 1б. Обрезка на узком экране 360: запасы там меньше ───────────────────────────────────

test('обрезка кольца на 360: строка чата и вкладка', async ({ page }) => {
  const out: any = {};

  await open(page, `${BASE}/?qa=6#/chats`, 'dark', 360);
  const chatRow = page.locator('.cc-chat-card-focus').first();
  await expect(chatRow).toBeVisible({ timeout: 20_000 });
  out['360: строка чата'] = { ...await measure(page, chatRow, 'ring-360-chat-row'), theme: await themeOf(page) };

  await open(page, `${BASE}/?qa=7#/project/${projectId}/feature/${epicId}`, 'dark', 360);
  const tab = page.locator('[data-testid="feature-page-tabs"] [role="tab"]').first();
  await expect(tab).toBeVisible({ timeout: 20_000 });
  out['360: вкладка страницы фичи'] = { ...await measure(page, tab, 'ring-360-feature-tab'), theme: await themeOf(page) };

  console.log('RING-360', JSON.stringify(out));
  expect(true).toBe(true);
});

// ── 2. Вид: ядро и ореол в обеих темах ───────────────────────────────────────────────────

test('вид кольца: ядро и ореол в светлой и тёмной темах', async ({ page }) => {
  const out: any = {};
  for (const theme of ['light', 'dark'] as const) {
    await open(page, `${BASE}/?qa=8#/chats/${chatId}`, theme);
    const more = page.getByRole('button', { name: 'Ещё действия' });
    await expect(more).toBeVisible({ timeout: 20_000 });
    out[theme] = { ...await measure(page, more, `ring-chat-more-${theme}`), theme: await themeOf(page) };
    await page.screenshot({ path: `${SHOTS}/chat-${theme}.png`, fullPage: false });
  }
  console.log('RING-2', JSON.stringify(out));
  expect(true).toBe(true);
});

// ── 3. Toggle во включённом положении (страница входа: «Запомнить меня») ─────────────────

test('toggle во включённом положении: видно ли ядро на accent-фоне', async ({ page }) => {
  const out: any = {};
  for (const theme of ['light', 'dark'] as const) {
    // Без токена: приложение показывает форму входа, где тумблер focusable.
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto(`${BASE}/?qa=9#/`);
    await page.waitForTimeout(3000);
    await page.evaluate(t => localStorage.setItem('theme-mode', t as string), theme);
    await page.reload();
    await page.waitForTimeout(6000);
    const sw = page.locator('[role="switch"][tabindex="0"]');
    await expect(sw).toBeVisible({ timeout: 20_000 });
    const checked = await sw.getAttribute('aria-checked');
    // Включить, если выключен.
    if (checked !== 'true') {
      await sw.click();
      await page.waitForTimeout(300);
    }
    const m = await measure(page, sw, `ring-toggle-on-${theme}`);
    out[theme] = { ...m, checkedAfter: await sw.getAttribute('aria-checked'), theme: await themeOf(page) };
    // Для сравнения — то же кольцо на выключенном тумблере (фон track, не accent).
    await sw.click();
    await page.waitForTimeout(300);
    const off = await measure(page, sw, `ring-toggle-off-${theme}`);
    out[`${theme}: выключен`] = { ...off, checkedAfter: await sw.getAttribute('aria-checked'), theme: await themeOf(page) };
    console.log(`TOGGLE-${theme}`, JSON.stringify(out[theme]));
  }
  console.log('RING-3', JSON.stringify(out));
  expect(true).toBe(true);
});
