import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import { api, login, type Api } from './helpers';
import { mkdirSync, writeFileSync } from 'node:fs';

// Вера · Р-2а c1 · живой замер высоты панели с рельса на мобиле (390×844 и 360×800).
// Стенд: worktree feat/mobile-wave2 на :5500 (frontend/dist свежий).
//
// Критерий c1: высота карточки шторки .cc-sheet-card ≥ 85 % высоты вьюпорта на ОБОИХ
// вьюпортах, при КОРОТКОМ контенте («Файлы» с 3 файлами).
// Низкие шторки (выбор модели, «Где», «Переместить в…») не открываем — по постановке
// они defaultHeight='half' и не менялись.

const PREFIX = 'qa-r2a-';

let request: APIRequestContext;
let token: string;
let client: Api;
let projectId: string;
let rootPath: string;

async function loginViaUi(page: Page, username: string, password: string) {
  await page.goto('/#/home');
  await page.waitForTimeout(1500);
  await page.evaluate(() => { localStorage.clear(); sessionStorage.clear(); });
  await page.reload();
  await page.waitForTimeout(2500);
  const userInput = page.locator('input[placeholder="Имя пользователя"]').first();
  await expect(userInput, 'форма входа видна').toBeVisible({ timeout: 20000 });
  for (let attempt = 1; attempt <= 4; attempt++) {
    await userInput.fill(username);
    await page.locator('input[placeholder="Пароль"]').first().fill(password);
    const clicked = await page.getByRole('button', { name: /Войти|Вхожу/ }).first()
      .click({ force: true, timeout: 8000 }).then(() => true).catch(() => false);
    if (!clicked) { await page.reload(); await page.waitForTimeout(2500); continue; }
    await page.waitForTimeout(6000);
    if (await page.locator('input[placeholder="Имя пользователя"]').count() === 0) return;
    await page.waitForTimeout(15000);
  }
  throw new Error('вход не удался');
}

test.describe.configure({ mode: 'serial' });

test.beforeAll(async ({ playwright, baseURL }) => {
  request = await playwright.request.newContext({ baseURL });
  token = await login(request);
  client = api(request, token);
  const stamp = Date.now();
  rootPath = `/tmp/${PREFIX}${stamp}`;
  mkdirSync(rootPath, { recursive: true });
  // Короткий контент: ровно 3 файла — панель «Файлы» не должна расти по контенту.
  for (const n of ['a.txt', 'b.txt', 'c.txt']) writeFileSync(`${rootPath}/${n}`, `файл ${n}\n`);
  const p = await client.post<{ id: string }>('/api/projects', {
    name: `${PREFIX}проект`, rootPath, createDirectory: true,
  });
  projectId = p.id;
});

test.afterAll(async () => {
  if (projectId) await client.del(`/api/projects/${projectId}`).catch(() => undefined);
  await request?.dispose();
});

async function measureSheetHeight(page: Page, width: number, height: number) {
  await page.setViewportSize({ width, height });
  await loginViaUi(page, 'admin', '12345');
  await page.goto(`/?qa=${Date.now()}#/project/${projectId}`);
  await page.waitForTimeout(4000);

  // Онбординг нового проекта перехватывает клики — уводим, если есть
  const later = page.getByRole('button', { name: /^Позже$/ }).first();
  if (await later.count() > 0 && await later.isVisible().catch(() => false)) {
    await later.click({ force: true }).catch(() => undefined);
    await page.waitForTimeout(1500);
  }

  // Открываем шторку панелей: кнопка «Панели» в мобильной шапке проекта.
  const panels = page.locator('button[aria-label="Панели"]').first();
  await expect(panels, 'кнопка «Панели» в шапке есть').toBeVisible({ timeout: 20000 });
  await panels.click({ force: true });
  await page.waitForTimeout(1500);

  // Шторка должна показать панель «Файлы» (дефолт сохтора) с коротким контентом.
  const card = page.locator('.cc-sheet-card');
  await expect(card, 'шторка открылась').toBeVisible({ timeout: 20000 });
  await page.waitForTimeout(1200);

  const box = await card.boundingBox();
  const viewport = page.viewportSize();
  const inner = await page.evaluate(() => ({ h: window.innerHeight, w: window.innerWidth }));
  const body = (await page.locator('body').innerText()).replace(/\s+/g, ' ');
  const cardH = box?.height ?? 0;
  const vpH = inner.h;
  const ratio = vpH > 0 ? cardH / vpH : 0;
  // eslint-disable-next-line no-console
  console.log(`MEASURE ${width}x${height}: card=${cardH.toFixed(1)}px viewportH=${vpH}px (viewport ${viewport?.width}x${viewport?.height}) ratio=${(ratio * 100).toFixed(1)}%`);
  // eslint-disable-next-line no-console
  console.log(`MEASURE-BODY ${width}: ${body.slice(0, 400)}`);
  return { cardH, vpH, ratio, body };
}

// Мутация критерия c1: снять явный `height` у карточки шторки (оставить только
// maxHeight) — панель должна схлопнуться по контенту и упасть НИЖЕ порога 85 %.
// Мутация делается в рантайме страницы: файлы и код продукта не меняются.
test('Р-2а c1 · мутация «убрать height, оставить maxHeight» роняет высоту ниже порога', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await loginViaUi(page, 'admin', '12345');
  await page.goto(`/?qa=${Date.now()}#/project/${projectId}`);
  await page.waitForTimeout(4000);
  const later = page.getByRole('button', { name: /^Позже$/ }).first();
  if (await later.count() > 0 && await later.isVisible().catch(() => false)) {
    await later.click({ force: true }).catch(() => undefined);
    await page.waitForTimeout(1500);
  }
  const panels = page.locator('button[aria-label="Панели"]').first();
  await expect(panels, 'кнопка «Панели» в шапке есть').toBeVisible({ timeout: 20000 });
  await panels.click({ force: true });
  await page.waitForTimeout(1500);

  const card = page.locator('.cc-sheet-card');
  await expect(card, 'шторка открылась').toBeVisible({ timeout: 20000 });
  await page.waitForTimeout(1200);

  const before = (await card.boundingBox())?.height ?? 0;
  // Мутация: height → auto (maxHeight остаётся — как «только maxHeight» без height)
  await card.evaluate(el => { (el as HTMLElement).style.height = 'auto'; });
  await page.waitForTimeout(800);
  const after = (await card.boundingBox())?.height ?? 0;
  const vpH = await page.evaluate(() => window.innerHeight);
  // eslint-disable-next-line no-console
  console.log(`MUTATE 390x844: before=${before.toFixed(1)}px after=${after.toFixed(1)}px viewportH=${vpH} ratio=${(after / vpH * 100).toFixed(1)}%`);
  expect(after, 'после снятия height карточка ниже порога 85 %').toBeLessThan(vpH * 0.85);
});

test('Р-2а c1 · 390×844: панель «Файлы» с 3 файлами занимает ≥ 85 % вьюпорта', async ({ page }) => {
  const m = await measureSheetHeight(page, 390, 844);
  expect(m.body, 'в шторке видны файлы проекта').toMatch(/a\.txt/);
  expect(m.cardH, `высота шторки ${m.cardH.toFixed(1)} px при вьюпорте ${m.vpH} px`)
    .toBeGreaterThanOrEqual(m.vpH * 0.85);
});

test('Р-2а c1 · 360×800: панель «Файлы» с 3 файлами занимает ≥ 85 % вьюпорта', async ({ page }) => {
  const m = await measureSheetHeight(page, 360, 800);
  expect(m.body, 'в шторке видны файлы проекта').toMatch(/a\.txt/);
  expect(m.cardH, `высота шторки ${m.cardH.toFixed(1)} px при вьюпорте ${m.vpH} px`)
    .toBeGreaterThanOrEqual(m.vpH * 0.85);
});
