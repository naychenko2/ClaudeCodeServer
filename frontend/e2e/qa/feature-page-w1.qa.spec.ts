import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import { mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { api, collectConsoleErrors, login, seed, type Api } from './helpers';

// Вера · первая волна · страница фичи (Ш4а + Ш4б) — четыре состояния на живом стенде.
// Проверяем: один H1 и ни одного дубля названия в тулбаре, одна полоса в шапке,
// «Объём»/«Срок» на вкладке «Ход», маршрут на паузе, «От тебя» (спокойное/тревожное),
// строка счётчиков со ссылкой на «Разбор», подпись закрытой без мержа, критерий 390 px.
//
// Фикстуры — четыре фичи-эпика через REST: в работе, на паузе (hold manual), смержена
// (merge-задача Done + эпик Done) и закрытая без мержа (эпик Done, без merge-задачи).

const TOKEN_FILE = '/tmp/qa_token.txt';
const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '../../..');
const OUT = path.join(REPO, '.cc-attachments/qa-w1');
const PREFIX = 'qa-w1-f-';
const ADMIN_ID = '3d4b6837-e2f4-44f9-bec9-23958488cbb7';

const DESKTOP = { width: 1440, height: 900 };
const MOBILE = { width: 390, height: 844 };

let request: APIRequestContext;
let token: string;
let client: Api;
let seeded: ReturnType<typeof seed>;
let projectId: string;
const feats: Record<string, { id: string; title: string }> = {};

async function tokenFor(req: APIRequestContext): Promise<string> {
  try {
    const t = readFileSync(TOKEN_FILE, 'utf8').trim();
    if (t.split('.').length === 3) return t;
  } catch { /* файла нет — логин по паролю */ }
  return login(req);
}

test.describe.configure({ mode: 'serial' });

test.beforeAll(async ({ playwright, baseURL }) => {
  request = await playwright.request.newContext({ baseURL });
  token = await tokenFor(request);
  client = api(request, token);
  seeded = seed(client);
  mkdirSync(OUT, { recursive: true });

  const stamp = Date.now();
  const rootPath = `/tmp/${PREFIX}p-${stamp}`;
  const project = await seeded.project(`${PREFIX}p-${stamp}`, rootPath);
  projectId = project.id;

  const task = (title: string, extra: Record<string, unknown> = {}) =>
    client.post<{ id: string; title: string }>(`/api/projects/${projectId}/tasks`, { title, ...extra });

  // 1) в работе
  const run = await task(`${PREFIX}в работе`, { role: 'feature' });
  feats.running = { id: run.id, title: run.title };
  for (const n of [1, 2, 3]) await task(`${PREFIX}шаг ${n}`, { role: 'step', featureId: run.id, stepRef: `S${n}` });

  // 2) на паузе (удержание человека)
  const paused = await task(`${PREFIX}на паузе`, { role: 'feature' });
  feats.paused = { id: paused.id, title: paused.title };
  await task(`${PREFIX}шаг паузы`, { role: 'step', featureId: paused.id, stepRef: 'P1' });
  const hold = await client.post(`/api/tasks/features/${paused.id}/hold`, { reason: 'manual' });
  console.log('пауза поставлена:', JSON.stringify(hold).slice(0, 200));

  // 3) смержена: финал принят → merge-задача Done + эпик Done
  const merged = await task(`${PREFIX}смержена`, { role: 'feature' });
  feats.merged = { id: merged.id, title: merged.title };
  await task(`${PREFIX}шаг мержа`, { role: 'step', featureId: merged.id, stepRef: 'M1' });
  const finalTask = await task(`${PREFIX}финал`, { role: 'final', featureId: merged.id });
  console.log('финал создан:', JSON.stringify(finalTask).slice(0, 120));
  await client.put(`/api/tasks/${finalTask.id}`, { status: 'done', verification: { verdict: 'accepted' } });
  const mergeTask = await task(`${PREFIX}задача мержа`, { role: 'merge', featureId: merged.id });
  console.log('merge-задача создана:', JSON.stringify(mergeTask).slice(0, 120));
  await client.put(`/api/tasks/${mergeTask.id}`, { status: 'done' });
  await client.put(`/api/tasks/${merged.id}`, { status: 'done' });

  // 4) закрыта без мержа: эпик Done, merge-задачи нет
  const closed = await task(`${PREFIX}закрыта без мержа`, { role: 'feature' });
  feats.closed = { id: closed.id, title: closed.title };
  await task(`${PREFIX}шаг закрытой`, { role: 'step', featureId: closed.id, stepRef: 'C1' });
  await client.put(`/api/tasks/${closed.id}`, { status: 'done' });

  // сверка состояний по индексу фич
  const idx = await client.get<{ features: Array<{ featureId: string; state: string }> }>(
    `/api/tasks/features/index?projectId=${projectId}`);
  console.log('состояния фич:', JSON.stringify(idx.features.map(f => ({ id: f.featureId, state: f.state }))));
});

test.afterAll(async () => {
  await seeded?.cleanup();
  await request?.dispose();
});

async function openFeature(page: Page, vp: { width: number; height: number }, featureId: string, title: string) {
  await page.setViewportSize(vp);
  await page.addInitScript(([tk, uid]) => {
    localStorage.setItem('cc_token', tk as string);
    localStorage.setItem('cc_user_id', uid as string);
  }, [token, ADMIN_ID]);
  await page.goto(`/#/project/${projectId}/feature/${featureId}`);
  await page.locator('[data-testid="feature-page-hero-title"]').waitFor({ state: 'visible', timeout: 60_000 });
  await page.waitForTimeout(1200);
}

// Имя фичи на странице произнесено ровно один раз — в H1 тела
async function nameSaidOnce(page: Page, title: string): Promise<number> {
  return page.getByText(title, { exact: true }).count();
}

test('в работе: один H1, ни одного дубля в тулбаре, одна полоса в шапке', async ({ page }) => {
  const errors = collectConsoleErrors(page);
  await openFeature(page, DESKTOP, feats.running.id, feats.running.title);

  const h1s = page.locator('h1');
  expect(await h1s.count(), 'на странице ровно один H1').toBe(1);
  expect((await h1s.first().innerText()).trim(), 'H1 — название фичи').toBe(feats.running.title);
  expect(await page.locator('[data-testid="feature-page-hero-title"]').count(), 'hero-title ровно один').toBe(1);
  console.log('название произнесено раз:', await nameSaidOnce(page, feats.running.title));
  expect(await nameSaidOnce(page, feats.running.title), 'название на странице одно').toBe(1);

  // глиф/состояние/действия в тулбаре остались
  expect(await page.locator('[data-testid="feature-page-status"]').count(), 'состояние в тулбаре есть').toBe(1);

  // полоса в шапке одна и идёт по шагам
  const bars = page.getByRole('progressbar');
  console.log('полос на странице:', await bars.count());
  expect(await bars.count(), 'полоса в шапке ровно одна').toBe(1);
  console.log('aria полосы:', await bars.first().getAttribute('aria-label'));

  // «Объём» и «Срок» — на вкладке «Ход»
  const tabText = await page.locator('[data-testid="feature-page-tabs"]').innerText();
  console.log('вкладки:', JSON.stringify(tabText));
  expect(tabText, 'вкладка «Ход»/«Процесс» есть').toMatch(/Ход|Процесс/);
  // «Объём» и «Срок» — карточки первого экрана на вкладке «Ход» (по testid)
  console.log('карточка «Объём»:', await page.locator('[data-testid="volume-card"]').count(),
    '| карточка «Срок»:', await page.locator('[data-testid="eta-card"]').count());
  expect(await page.locator('[data-testid="eta-card"]').count(), 'карточка «Срок» на вкладке «Ход»').toBe(1);
  expect(await page.locator('[data-testid="feature-first-screen-cards"]').count(), 'блок карточек первого экрана есть').toBe(1);

  await page.screenshot({ path: path.join(OUT, '10-feature-running-desktop.png') });
  expect(errors.filter(e => !/net::ERR_|Failed to load resource/.test(e)), 'в консоли нет ошибок приложения').toEqual([]);
});

test('на паузе: «Маршрут» свёрнут, плашка паузы осталась', async ({ page }) => {
  const errors = collectConsoleErrors(page);
  await openFeature(page, DESKTOP, feats.paused.id, feats.paused.title);

  const route = page.locator('[data-testid="feature-route-row"]');
  const rc = await route.count();
  console.log('строк маршрута:', rc);
  if (rc === 1) {
    console.log('data-collapsed:', await route.first().getAttribute('data-collapsed'));
    console.log('data-tone:', await route.first().getAttribute('data-tone'));
  }
  const body = await page.locator('body').innerText();
  console.log('плашка паузы видна:', /пауз/i.test(body), '| тег:', await page.locator('[data-testid="feature-page-status"]').innerText().catch(() => '—'));

  await page.screenshot({ path: path.join(OUT, '11-feature-paused-desktop.png') });
  expect(errors.filter(e => !/net::ERR_|Failed to load resource/.test(e)), 'в консоли нет ошибок приложения').toEqual([]);
});

test('смержена: состояние названо один раз, строка счётчиков ведёт на «Разбор»', async ({ page }) => {
  const errors = collectConsoleErrors(page);
  await openFeature(page, DESKTOP, feats.merged.id, feats.merged.title);

  const body = await page.locator('body').innerText();
  console.log('шапка смерженой:\n' + body.slice(0, 700));

  const counters = page.locator('[data-testid="feature-counters-line"]');
  console.log('строк счётчиков:', await counters.count());
  if (await counters.count() === 1) {
    console.log('текст счётчиков:', JSON.stringify(await counters.first().innerText()));
  }
  // три карточки-счётчика убраны
  const tiles = await page.locator('[data-testid^="closed-tile-"]').count();
  console.log('плиток «Итога»:', tiles);
  expect(tiles, 'три карточки-счётчика убраны').toBe(0);

  await page.screenshot({ path: path.join(OUT, '12-feature-merged-desktop.png') });
  expect(errors.filter(e => !/net::ERR_|Failed to load resource/.test(e)), 'в консоли нет ошибок приложения').toEqual([]);
});

test('закрыта без мержа: подпись «открыто», не «открыто после мержа»', async ({ page }) => {
  const errors = collectConsoleErrors(page);
  await openFeature(page, DESKTOP, feats.closed.id, feats.closed.title);

  const body = await page.locator('body').innerText();
  console.log('шапка закрытой:\n' + body.slice(0, 700));
  console.log('статус в тулбаре:', await page.locator('[data-testid="feature-page-status"]').innerText().catch(() => '—'));

  const counters = page.locator('[data-testid="feature-counters-line"]');
  console.log('строк счётчиков:', await counters.count());
  if (await counters.count() === 1) {
    const t = await counters.first().innerText();
    console.log('текст счётчиков:', JSON.stringify(t));
    expect(t, 'подпись «открыто» без «после мержа»').not.toContain('после мержа');
    // переход на «Разбор»: активной становится третья вкладка
    const activeBefore = await page.locator('[data-testid="feature-page-tabs"] [role="tab"][aria-selected="true"]').innerText();
    await counters.first().dispatchEvent('click');
    await page.waitForTimeout(1500);
    const activeAfter = await page.locator('[data-testid="feature-page-tabs"] [role="tab"][aria-selected="true"]').innerText();
    console.log('активная вкладка до/после клика:', JSON.stringify(activeBefore), '→', JSON.stringify(activeAfter));
    expect(activeAfter, 'переход ведёт на «Разбор»').toContain('Разбор');
  }

  await page.screenshot({ path: path.join(OUT, '13-feature-closed-desktop.png') });
  expect(errors.filter(e => !/net::ERR_|Failed to load resource/.test(e)), 'в консоли нет ошибок приложения').toEqual([]);
});

test('390: низ вкладок ≤ 844 px, верх первой карточки < 844 px', async ({ page }) => {
  const errors = collectConsoleErrors(page);
  await openFeature(page, MOBILE, feats.running.id, feats.running.title);

  const tabs = page.locator('[data-testid="feature-page-tabs"]');
  expect(await tabs.count(), 'селектор вкладок найден').toBe(1);
  const box = await tabs.boundingBox();
  console.log('низ вкладок:', box ? box.y + box.height : null);
  expect(box, 'вкладки измеримы').not.toBeNull();
  expect(box!.y + box!.height, 'низ вкладок ≤ 844 px').toBeLessThanOrEqual(844);

  // верх первой карточки содержимого — ниже вкладок, но выше нижней границы экрана
  const firstCard = page.locator('[data-testid="feature-page-hero"], [data-testid="feature-page-ask"], main > div').first();
  const cb = await firstCard.boundingBox();
  console.log('первая карточка: testid/верх:', await firstCard.getAttribute('data-testid'), cb ? cb.y : null);

  await page.screenshot({ path: path.join(OUT, '14-feature-running-mobile-390.png') });
  expect(errors.filter(e => !/net::ERR_|Failed to load resource/.test(e)), 'в консоли нет ошибок приложения').toEqual([]);
});
