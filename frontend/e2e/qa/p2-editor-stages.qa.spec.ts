import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { collectConsoleErrors, login } from './helpers';

// QA-приёмка второй фазы «Интерактивные этапы фичи» (задача 58026058, кандидат 07364e213).
// Группа 1 — редактор шаблона и подтверждение маршрута: три режима этапа «Интервью»,
// раздельные «Показать»/«Требовать согласования», «План ведёт: штаб/задача», причины
// рекомендателя в подтверждении. Плюс переполнение и тач-цели 360/1280, светлая/тёмная.
//
// Данные — из p2-seed.mjs (ids.json). Реальный сервер, настоящий шаблон проекта; в подтверждении
// маршрута подменяется только ответ страницы с предложением рекомендателя (как в
// fa-template-stage-gates) — модель за один прогон не вызвать.

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const SHOTS = resolve(ROOT, '.cc-attachments/qa-p2');
const IDS = JSON.parse(readFileSync(resolve(SHOTS, 'ids.json'), 'utf8')) as {
  stamp: number; projectA: string; projectB: string;
  epics: { A1: string; A2: string; A3: string; B: string };
  templates: { tplA1: string; tplA2: string; tplB: string };
  tasks: Record<string, { id: string; version?: number; decision?: string }>;
};
const MIN = 40;
const tplName = () => /qa-p2-T1-\d+/;

let request: APIRequestContext;
let token: string;

test.beforeAll(async ({ playwright, baseURL }) => {
  mkdirSync(SHOTS, { recursive: true });
  request = await playwright.request.newContext({ baseURL });
  token = await login(request);
});

test.afterAll(async () => { await request?.dispose(); });

async function openApp(page: Page, path: string, width: number, theme: 'light' | 'dark' = 'light') {
  const raw = collectConsoleErrors(page, { withUrls: true });
  await page.addInitScript(t => localStorage.setItem('cc_token', t as string), token);
  await page.addInitScript(th => localStorage.setItem('theme-mode', th as string), theme);
  await page.setViewportSize({ width, height: 820 });
  await page.goto(path, { waitUntil: 'domcontentloaded' });
  // Один и тот же адрес во втором открытии не перезагружает SPA — сбрасываем состояние явно.
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(2200);
  // Шум стенда, а не дефект фичи: 404 на files/tree чужих проектов, чьи /tmp-каталоги давно
  // удалены (список проектов подгружает дерево каждого), и ERR_NETWORK_CHANGED при рестарте.
  return raw.filter(e => !/\/files\/tree/.test(e) && !/ERR_NETWORK_CHANGED/.test(e));
}

async function noOverflow(page: Page, what: string) {
  const d = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, w: window.innerWidth }));
  expect(d.sw, `${what}: документ не шире окна (${d.sw} > ${d.w})`).toBeLessThanOrEqual(d.w);
}

async function expectTouch(loc: import('@playwright/test').Locator, label: string) {
  const b = await loc.boundingBox();
  expect(b, `${label}: элемент есть`).not.toBeNull();
  expect(b!.height, `${label}: высота ≥ ${MIN}`).toBeGreaterThanOrEqual(MIN - 0.5);
  expect(b!.width, `${label}: ширина ≥ ${MIN}`).toBeGreaterThanOrEqual(MIN - 0.5);
}

const colorOf = (loc: import('@playwright/test').Locator) => loc.evaluate(el => getComputedStyle(el).color);

async function openProjectSettingsProcesses(page: Page) {
  const name = `qa-p2-A-${IDS.stamp}`;
  const title = page.getByText(name, { exact: true }).first();
  await title.waitFor({ timeout: 20000 });
  const row = title.locator('xpath=ancestor::div[contains(@style,"cursor: pointer")][1]');
  await row.getByLabel('Действия').first().click({ timeout: 15000 });
  // На мобиле пункт — «Настройки», на десктопе — «Редактировать».
  await page.getByText(/^(Настройки|Редактировать)$/).first().click({ timeout: 10000 });
  await page.waitForTimeout(1600);
  await page.getByText('Процессы', { exact: true }).first().click({ timeout: 15000 });
  await page.waitForTimeout(1200);
}

async function openAdminProcesses(page: Page) {
  await page.getByText('Процессы фичи', { exact: true }).first().click({ timeout: 20000 });
  await page.waitForTimeout(1200);
}

async function openTemplate(page: Page, name: RegExp) {
  await page.getByRole('button', { name }).first().click({ timeout: 20000 });
  await page.waitForTimeout(1200);
}

async function closeStageSettings(page: Page) {
  const back = page.getByLabel(/Назад к этапам|Закрыть настройку этапа/).first();
  if (await back.count()) await back.click({ timeout: 8000 });
  else await page.keyboard.press('Escape');
  await page.waitForTimeout(600);
}

// Проверка трёх режимов присутствия у этапа интервью (PillSwitch без aria-pressed:
// выбранный сегмент подсвечен цветом заголовка, соседний — вторичным).
async function assertInterviewModes(page: Page, strictTouch = true) {
  await page.locator('[aria-label="Этап «Интервью»"]').first().click({ timeout: 15000 });
  await page.waitForTimeout(800);
  const st = page.locator('[data-stage-settings]').first();
  await expect(st, 'открылись настройки этапа интервью').toBeVisible({ timeout: 5000 });
  const on = st.getByRole('button', { name: 'Всегда', exact: true });
  const opt = st.getByRole('button', { name: 'По решению', exact: true });
  const off = st.getByRole('button', { name: 'Нет', exact: true });
  await expect(on, 'режим «Всегда»').toBeVisible();
  await expect(opt, 'режим «По решению»').toBeVisible();
  await expect(off, 'режим «Нет»').toBeVisible();
  for (const [loc, label] of [[on, 'Всегда'], [opt, 'По решению'], [off, 'Нет']] as const) {
    const b = await loc.boundingBox();
    console.log(`режимы интервью: «${label}» ${b ? `${Math.round(b.width)}×${Math.round(b.height)}` : 'нет'}`);
    if (strictTouch) await expectTouch(loc, `режим «${label}»`);
    else expect(b?.height ?? 0, `режим «${label}» отрисован`).toBeGreaterThan(0);
  }
  const cOn = await colorOf(on);
  const cOpt = await colorOf(opt);
  expect(cOpt, 'активен один режим, а не оба').not.toBe(cOn);
  await off.click();
  await expect.poll(() => colorOf(off), 'переключились на «Нет»').toBe(cOpt);
  await on.click();
  await expect.poll(() => colorOf(on), 'переключились на «Всегда»').toBe(cOpt);
  await expect(st.getByText('Интервью', { exact: true }).first(), 'подпись блока интервью').toBeVisible();
  await closeStageSettings(page);
}

// ── 1a. 360, светлая: шаблон проекта — режимы интервью, замок согласования, исполнитель ──

test('Р1а · 360 светлая: три режима интервью, Show/Approval, «План ведёт»', async ({ page }) => {
  test.setTimeout(240_000);
  const errors = await openApp(page, '/#/projects', 360, 'light');
  await openProjectSettingsProcesses(page);
  await openTemplate(page, tplName());
  await noOverflow(page, 'редактор 360');
  await assertInterviewModes(page);

  await page.locator('[aria-label="Этап «План»"]').first().click({ timeout: 15000 });
  await page.waitForTimeout(800);
  const sp = page.locator('[data-stage-settings]').first();
  const show = sp.getByRole('switch', { name: 'Показать результат в чате' });
  const approval = sp.getByRole('switch', { name: 'Требовать согласования' });
  await expect(show, 'тумблер «Показать»').toBeVisible();
  await expect(approval, 'тумблер «Требовать согласования»').toBeVisible();
  await expect(show, '«Показать» включён по засеву').toHaveAttribute('aria-checked', 'true');
  await expect(approval, '«Согласование» включено по засеву').toHaveAttribute('aria-checked', 'true');
  await expect(sp.getByText('Согласование требует показа', { exact: true }), 'замок согласования').toBeVisible();
  await expectTouch(show, 'тумблер «Показать»');
  await expectTouch(approval, 'тумблер «Требовать согласования»');
  const staff = sp.getByRole('button', { name: 'Штаб', exact: true }).first();
  const taskBtn = sp.getByRole('button', { name: 'Задача', exact: true }).first();
  await expectTouch(staff, 'сегмент «Штаб»');
  await expectTouch(taskBtn, 'сегмент «Задача»');
  const cStaff = await colorOf(staff);
  const cTask = await colorOf(taskBtn);
  expect(cStaff, 'активен ровно один сегмент исполнителя').not.toBe(cTask);
  // Переключение доказывает, что по засеву активна «Задача»: у выбранного цвет акцента,
  // после клика «Штаб» акцент переходит к нему.
  await staff.click();
  await expect.poll(() => colorOf(staff), 'переключились на «Штаб»').toBe(cTask);
  await taskBtn.click();
  await expect.poll(() => colorOf(taskBtn), 'вернулись на «Задача»').toBe(cTask);
  await noOverflow(page, 'настройка этапа 360');
  await page.screenshot({ path: `${SHOTS}/r1a-plan-360-light.png`, fullPage: false });
  expect(errors, 'ошибок консоли нет').toEqual([]);
});

// ── 1б. 1280, светлая: проект-настройки — ширина кнопки этапа (находка про вёрстку) ──────

test('Р1б · 1280 светлая: настройки проекта — кнопка этапа не нулевой ширины', async ({ page }) => {
  test.setTimeout(180_000);
  const errors = await openApp(page, '/#/projects', 1280, 'light');
  await openProjectSettingsProcesses(page);
  await openTemplate(page, tplName());
  await page.waitForTimeout(800);
  const iv = page.locator('[aria-label="Этап «Интервью»"]').first();
  const b = await iv.boundingBox();
  console.log('Р1б · кнопка «Интервью» в настройках проекта 1280:', JSON.stringify(b));
  await page.screenshot({ path: `${SHOTS}/r1b-project-settings-1280.png`, fullPage: false });
  const over = await page.locator('[data-stage-settings]').count();
  console.log('Р1б · настроек этапа открыто:', over);
  // Критерий c4: цель ≥40 px. В узкой модалке проекта кнопка имени этапа схлопывается в 0 —
  // фиксируем фактическое значение, чтобы вынести в отчёт.
  expect.soft(b?.width ?? 0, 'кнопка этапа в настройках проекта на 1280 не схлопнута (факт: см. лог)').toBeGreaterThanOrEqual(MIN);
  expect(errors, 'ошибок консоли нет').toEqual([]);
});

// ── 1в. 1280, тёмная: глобальный редактор — независимые Show/Approval и замок ────────────

test('Р1в · 1280 тёмная: независимые тумблеры и замок согласования', async ({ page }) => {
  test.setTimeout(240_000);
  const errors = await openApp(page, '/#/specialties', 1280, 'dark');
  await openAdminProcesses(page);
  await openTemplate(page, /Полный цикл/);
  await noOverflow(page, 'глобальный редактор 1280');
  // 1280 — указатель мыши: размеры сегментов фиксируем числами, тач-порог 40 не применяем.
  await assertInterviewModes(page, false);

  await page.locator('[aria-label="Этап «План»"]').first().click({ timeout: 15000 });
  await page.waitForTimeout(800);
  const sp = page.locator('[data-stage-settings]').first();
  const show = sp.getByRole('switch', { name: 'Показать результат в чате' });
  const approval = sp.getByRole('switch', { name: 'Требовать согласования' });
  await expect(show, '«Показать» включён (полный цикл)').toHaveAttribute('aria-checked', 'true');
  await expect(approval, '«Согласование» выключено (полный цикл)').toHaveAttribute('aria-checked', 'false');
  console.log('1280 тумблеры:', JSON.stringify({
    show: await show.boundingBox(), approval: await approval.boundingBox(),
  }));
  // Независимость: «Показать» выключается отдельно, затем включение согласования
  // принудительно включает показ и запирает его.
  await show.click();
  await expect(show, '«Показать» выключается отдельно').toHaveAttribute('aria-checked', 'false');
  await approval.click();
  await expect(approval, 'согласование включилось').toHaveAttribute('aria-checked', 'true');
  await expect(show, 'согласование включило показ').toHaveAttribute('aria-checked', 'true');
  await expect(sp.getByText('Согласование требует показа', { exact: true }), 'замок виден').toBeVisible();
  await show.click();
  await expect(show, '«Показать» заперт при согласовании').toHaveAttribute('aria-checked', 'true');
  await noOverflow(page, 'настройка этапа 1280');
  await page.screenshot({ path: `${SHOTS}/r1v-plan-lock-1280-dark.png`, fullPage: false });
  expect(errors, 'ошибок консоли нет').toEqual([]);
});

// ── 2. Подтверждение маршрута: причины рекомендателя и результаты этапов ─────────────────

test('Р2 · подтверждение маршрута 360: строки причин; блок «Результаты этапов»', async ({ page }) => {
  test.setTimeout(240_000);
  page.on('request', r => { if (r.url().includes('/api/')) console.log('Р2 request', r.url()); });
  const errors = await openApp(page, `/#/project/${IDS.projectA}/feature/${IDS.epics.A2}?qa=${Date.now()}`, 360, 'light');

  // Предложение маршрута подставляем подменой ответа страницы (как в fa-template-stage-gates):
  // рекомендатель за один прогон не создать. UI и остальные данные — настоящие.
  const stageReasons: Record<string, string> = {
    interview: 'Запрос однозначен — интервью можно пропустить.',
    design: 'Фича меняет мобильную раскладку — дизайн нужен.',
  };
  await page.route(`**/api/tasks/features/${IDS.epics.A2}*`, async route => {
    console.log('Р2 · подмена ответа страницы фичи сработала:', route.request().url());
    const resp = await route.fetch();
    const json = await resp.json();
    json.run.epic.routeRequired = true;
    json.run.epic.workflow = null;
    json.run.epic.workflowProposal = {
      templateId: 'builtin-full-cycle', scope: 'global', skipped: ['interview'],
      rationale: 'Фича меняет мобильную раскладку, интервью не требуется.',
      proposedAt: '2026-12-10T10:00:00Z', model: 'ghost-medium', needsHuman: true, doubtReason: null,
      stageReasons,
    };
    await route.fulfill({ response: resp, json });
  });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(2200);

  await page.locator('[data-testid="feature-page-unconfirmed-confirm"]').first().click({ timeout: 15000 });
  const sheet = page.locator('[data-testid="workflow-route-sheet"]');
  await expect(sheet, 'шторка маршрута открылась').toBeVisible({ timeout: 10000 });
  const reasons = page.locator('[data-testid="feature-workflow-confirm-reason"]');
  await expect.poll(async () => reasons.count(), { timeout: 10000 }).toBe(2);
  expect(await page.locator('[data-testid="feature-workflow-confirm-reasons"]').count(), 'блок причин есть').toBe(1);
  await sheet.locator('[data-testid="feature-workflow-confirm-reasons"]').scrollIntoViewIfNeeded().catch(() => undefined);
  await page.screenshot({ path: `${SHOTS}/r2-route-reasons-360.png`, fullPage: false });

  // Критерий c1: Show/Approval сверяются в подтверждении. Ищем по смыслу: блок «Результаты
  // этапов» и переключатели показа/согласования внутри шторки.
  const resultsBlock = await sheet.getByText(/Результаты этапов/i).count();
  const gateSwitches = await sheet.getByRole('switch', { name: /Показать|Требовать согласования/ }).count();
  console.log('Р2 · подтверждение: блок «Результаты этапов» =', resultsBlock, ', тумблеров Show/Approval =', gateSwitches);
  // Фиксируем факт, а не желаемое: в подтверждении этих контролов нет — находка приёмки.
  expect.soft(resultsBlock, 'в подтверждении есть блок «Результаты этапов» (макет route-confirm-reasons.html)').toBeGreaterThan(0);
  expect.soft(gateSwitches, 'в подтверждении доступны Show/Approval').toBeGreaterThan(0);
  await noOverflow(page, 'шторка подтверждения 360');
  expect(errors, 'ошибок консоли нет').toEqual([]);
});

// ── 3. Маршрут не дублируется на повторном открытии страницы ─────────────────────────────

test('Р3 · страница фичи A1: маршрут и его строка не дублируются после перезагрузки', async ({ page }) => {
  test.setTimeout(180_000);
  const errors = await openApp(page, `/#/project/${IDS.projectA}/feature/${IDS.epics.A1}?qa=${Date.now()}`, 1280, 'light');
  await page.waitForTimeout(1200);
  const strip = page.locator('[data-testid="feature-route-row"]');
  const confirmed = page.locator('[data-testid="feature-workflow-confirm-confirmed"]');
  const before = await strip.count() + await confirmed.count();
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(2000);
  const after = await strip.count() + await confirmed.count();
  expect(before, 'строка/блок маршрута присутствует').toBeGreaterThan(0);
  expect(after, 'после перезагрузки маршрут не размножился').toBe(before);
  await page.screenshot({ path: `${SHOTS}/r3-route-once-1280.png`, fullPage: false });
  expect(errors, 'ошибок консоли нет').toEqual([]);
});
