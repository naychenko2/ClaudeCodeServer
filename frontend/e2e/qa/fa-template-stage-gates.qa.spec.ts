import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { api, collectConsoleErrors, login, seed, type Api } from './helpers';

// QA-F-A (ветка fix/team-plan-once, коммит 0412d2615): реальная проверка 360 px новых
// контролов редактора шаблона («Результат этапа» у plan, плитка «Интервью») и блока причин
// в подтверждении маршрута. Проверяем не стили в fakeDom, а живую вёрстку: горизонтальное
// переполнение документа и контейнеров, размеры тач-целей, замок «Согласование требует показа»,
// строки причин и оверрайд «вы: … · модель: …» в шторке и в строке «ждёт вас».
//
// Данные — живые, из API; предложение маршрута с stageReasons подставляется подменой ответа
// страницы фичи (/api/tasks/features/{id}), как в feature-screen-ds.qa.spec.ts: серверное
// предложение за один прогон не создать (его пишет рекомендатель), а проверяем мы вёрстку.

const SHOTS = '.cc-attachments/qa-fa';
const PREFIX = 'qa-fa-';
// Минимальная тач-цель задачи.
const MIN = 40;

let request: APIRequestContext;
let token: string;
let client: Api;
let seeded: ReturnType<typeof seed>;
let projectId: string;
let projectName: string;
let epicId: string;
let tpl: any;
let customTplId: string;

const box = async (loc: import('@playwright/test').Locator) => loc.boundingBox();

test.describe.configure({ mode: 'serial' });

test.beforeAll(async ({ playwright, baseURL }) => {
  mkdirSync(SHOTS, { recursive: true });
  request = await playwright.request.newContext({ baseURL });
  token = await login(request);
  client = api(request, token);
  seeded = seed(client);

  const stamp = Date.now();
  projectName = `${PREFIX}p-${stamp}`;
  const project = await seeded.project(projectName, `/tmp/${PREFIX}${stamp}`);
  projectId = project.id;
  await seeded.session(projectId, `${PREFIX}chat-${stamp}`);
  const epic = await client.post<{ id: string }>('/api/tasks', { title: `${PREFIX}фича-${stamp}`, projectId, role: 'feature' });
  epicId = epic.id;

  const tpls = await client.get<any[]>('/api/workflow-templates');
  tpl = tpls.find(e => e.template.id === 'builtin-full-cycle')!.template;

  // Копия «Полного цикла» без интервью: у всех встроенных пресетов interview уже есть (роль
  // одиночная), поэтому плитка в палитре у них disabled. Чтобы проверить добавление корнем,
  // нужен шаблон, в котором интервью нет.
  const stages = JSON.parse(JSON.stringify(tpl.stages)).filter((s: any) => s.role !== 'interview');
  let prev: string | null = null;
  for (const s of stages) {
    s.after = prev ? [prev] : [];
    prev = s.id ?? s.role;
  }
  const created = await client.post<any>('/api/workflow-templates', {
    id: '', name: `${PREFIX}без-интервью-${stamp}`, description: 'фикстура QA-F-A', version: 0, stages,
  });
  customTplId = created.id;
});

test.afterAll(async () => {
  if (customTplId) await client.del(`/api/workflow-templates/${customTplId}`).catch(() => undefined);
  await seeded?.cleanup();
  await request?.dispose();
});

async function openApp(page: Page, path: string, width: number, theme: 'light' | 'dark' = 'light') {
  const errors = collectConsoleErrors(page);
  await page.addInitScript(t => localStorage.setItem('cc_token', t as string), token);
  await page.addInitScript((th) => localStorage.setItem('theme-mode', th as string), theme);
  await page.setViewportSize({ width, height: 820 });
  await page.goto(path, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(2500);
  return errors;
}

// Документ и контейнер без горизонтального переполнения.
async function noOverflow(page: Page, what: string) {
  const d = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, w: window.innerWidth }));
  expect(d.sw, `${what}: документ не шире окна (${d.sw} > ${d.w})`).toBeLessThanOrEqual(d.w);
}

async function openProcesses(page: Page) {
  await page.getByText('Процессы фичи', { exact: true }).first().click({ timeout: 20000 });
  await page.waitForTimeout(1200);
}

async function openTemplate(page: Page, name: RegExp) {
  await page.getByRole('button', { name }).first().click({ timeout: 20000 });
  await page.waitForTimeout(1200);
}

async function openPlanSettings(page: Page) {
  await page.locator('[aria-label="Этап «План»"]').first().click({ timeout: 15000 });
  await page.waitForTimeout(1000);
  const st = page.locator('[data-stage-settings]');
  await expect(st, 'открылась настройка этапа plan').toBeVisible({ timeout: 5000 });
  return st;
}

// Тач-цель: обе стороны не меньше 40.
async function expectTouch(loc: import('@playwright/test').Locator, label: string) {
  const b = await box(loc);
  expect(b, `${label}: элемент есть`).not.toBeNull();
  expect(b!.height, `${label}: высота ≥ ${MIN}`).toBeGreaterThanOrEqual(MIN);
  expect(b!.width, `${label}: ширина ≥ ${MIN}`).toBeGreaterThanOrEqual(MIN);
}

// ── 1. Редактор шаблона, 360 px, светлая тема ─────────────────────────────────────────────

test('С1а · настройка plan 360, светлая: «Результат этапа», тач-цели, замок согласования', async ({ page }) => {
  test.setTimeout(180_000);
  const errors = await openApp(page, '/#/specialties', 360, 'light');
  await openProcesses(page);
  await openTemplate(page, /Полный цикл/);
  await noOverflow(page, 'редактор');
  await page.screenshot({ path: `${SHOTS}/c1a-editor-360-light.png`, fullPage: true });

  const st = await openPlanSettings(page);
  expect(await st.getByText('Результат этапа', { exact: true }).count(), 'секция «Результат этапа» видна').toBe(1);

  const show = st.getByRole('switch', { name: 'Показать результат в чате' });
  const approval = st.getByRole('switch', { name: 'Требовать согласования' });
  await expect(show, 'тумблер «Показать в чате»').toBeVisible();
  await expect(approval, 'тумблер «Требовать согласования»').toBeVisible();
  await expectTouch(show, 'тумблер «Показать в чате»');
  await expectTouch(approval, 'тумблер «Требовать согласования»');

  const staff = st.getByRole('button', { name: 'Штаб', exact: true }).first();
  const task = st.getByRole('button', { name: 'Задача', exact: true }).first();
  await expectTouch(staff, 'сегмент «План ведёт: Штаб»');
  await expectTouch(task, 'сегмент «План ведёт: Задача»');

  // Замок: согласование включает показ и запирает его.
  expect(await show.getAttribute('aria-checked'), 'в шаблоне plan показан по умолчанию').toBe('true');
  await show.click();
  await expect(show, '«Показать» выключается отдельно').toHaveAttribute('aria-checked', 'false');
  await approval.click();
  await expect(approval, 'согласование включилось').toHaveAttribute('aria-checked', 'true');
  await expect(show, 'включение согласования включает показ').toHaveAttribute('aria-checked', 'true');
  await expect(st.getByText('Согласование требует показа', { exact: true }), 'замок виден').toBeVisible();
  await show.click();
  await expect(show, '«Показать» заперт при включённом согласовании').toHaveAttribute('aria-checked', 'true');
  await noOverflow(page, 'настройка этапа');
  await page.screenshot({ path: `${SHOTS}/c1a-plan-lock-360-light.png`, fullPage: false });
  expect(errors, 'ошибок консоли нет').toEqual([]);
});

// ── 2. Редактор шаблона, 360 px, тёмная тема ──────────────────────────────────────────────

test('С1б · настройка plan 360, тёмная: тач-цели и отсутствие переполнения', async ({ page }) => {
  test.setTimeout(180_000);
  const errors = await openApp(page, '/#/specialties', 360, 'dark');
  await openProcesses(page);
  await openTemplate(page, /Полный цикл/);
  await noOverflow(page, 'редактор (тёмная)');
  const st = await openPlanSettings(page);
  const show = st.getByRole('switch', { name: 'Показать результат в чате' });
  const approval = st.getByRole('switch', { name: 'Требовать согласования' });
  await expectTouch(show, 'тумблер «Показать в чате» (тёмная)');
  await expectTouch(approval, 'тумблер «Требовать согласования» (тёмная)');
  await expectTouch(st.getByRole('button', { name: 'Штаб', exact: true }).first(), 'сегмент «Штаб» (тёмная)');
  await expectTouch(st.getByRole('button', { name: 'Задача', exact: true }).first(), 'сегмент «Задача» (тёмная)');
  await approval.click();
  await expect(st.getByText('Согласование требует показа', { exact: true }), 'замок виден в тёмной теме').toBeVisible();
  await noOverflow(page, 'настройка этапа (тёмная)');
  await page.screenshot({ path: `${SHOTS}/c1b-plan-lock-360-dark.png`, fullPage: false });
  expect(errors, 'ошибок консоли нет').toEqual([]);
});

// ── 3. Плитка «Интервью» в «+ Добавить этап», 360 px ──────────────────────────────────────

test('С2 · плитка «Интервью»: у пресета выключена, в шаблоне без интервью добавляет корнем', async ({ page }) => {
  test.setTimeout(180_000);
  const errors = await openApp(page, '/#/specialties', 360, 'light');
  await openProcesses(page);

  // Встроенный «Полный цикл»: interview уже есть — плитка видна и выключена (одиночная роль).
  await openTemplate(page, /Полный цикл/);
  await page.getByRole('button', { name: 'Добавить этап', exact: true }).first().click({ timeout: 12000 });
  await page.waitForTimeout(500);
  const groupFull = page.locator('[role="group"][aria-label="Роль нового этапа"]');
  const chipFull = groupFull.getByRole('button', { name: 'Интервью', exact: true });
  await expect(chipFull, 'плитка «Интервью» на 360').toBeVisible();
  await expectTouch(chipFull, 'плитка «Интервью» (пресет)');
  expect(await chipFull.getAttribute('aria-disabled'), 'в пресете интервью уже есть — плитка выключена').toBe('true');

  // Шаблон без интервью: плитка включается и ставит этап корнем маршрута.
  await page.getByRole('button', { name: '‹ Процессы' }).first().click({ timeout: 10000 }).catch(() => page.keyboard.press('Escape'));
  await page.waitForTimeout(800);
  await openTemplate(page, new RegExp(`${PREFIX}без-интервью`));
  await page.getByRole('button', { name: 'Добавить этап', exact: true }).first().click({ timeout: 12000 });
  await page.waitForTimeout(500);
  const group = page.locator('[role="group"][aria-label="Роль нового этапа"]');
  const chip = group.getByRole('button', { name: 'Интервью', exact: true });
  await expect(chip, 'плитка «Интервью» доступна').toBeVisible();
  expect(await chip.getAttribute('aria-disabled'), 'этапа ещё нет — плитка включена').toBeNull();
  // Палитра не переполняется по горизонтали: чипы переносятся на новую строку.
  const palette = await group.evaluate(el => ({ sw: el.scrollWidth, cw: el.clientWidth }));
  expect(palette.sw, 'палитра без горизонтального переполнения').toBeLessThanOrEqual(palette.cw);
  await chip.click({ timeout: 10000 });
  await page.waitForTimeout(800);

  const root = page.locator('[data-stage-index="0"]').filter({ has: page.locator('[aria-label="Этап «Интервью»"]') });
  expect(await root.count(), 'интервью встало первым этапом (корнем)').toBe(1);
  await noOverflow(page, 'редактор после добавления интервью');
  await root.scrollIntoViewIfNeeded().catch(() => undefined);
  await page.screenshot({ path: `${SHOTS}/c2-interview-root-360.png`, fullPage: true });
  expect(errors, 'ошибок консоли нет').toEqual([]);
});

// ── 4. Состояние «только просмотр» не сломано ─────────────────────────────────────────────

test('С3 · проектные настройки 360: глобальный шаблон только для чтения', async ({ page }) => {
  test.setTimeout(180_000);
  const errors = await openApp(page, '/#/projects', 360, 'light');
  await expect(page.getByText(projectName).first(), 'засеянный проект виден').toBeVisible({ timeout: 15000 });
  await page.getByTitle('Действия').first().click({ timeout: 10000 });
  await page.getByText('Настройки', { exact: true }).first().click({ timeout: 10000 });
  await page.waitForTimeout(1800);
  await page.getByText('Процессы', { exact: true }).first().click({ timeout: 10000 });
  await page.waitForTimeout(1200);
  await openTemplate(page, /Полный цикл/);

  await expect(page.getByText('Глобальный шаблон правит администратор. Здесь его можно скопировать в проект.'), 'плашка read-only').toBeVisible({ timeout: 8000 });
  expect(await page.getByRole('button', { name: 'Добавить этап', exact: true }).count(), 'в read-only добавить этап нельзя').toBe(0);
  await noOverflow(page, 'read-only редактор');

  // Новые тумблеры в read-only видны, но не переключаются.
  const st = await openPlanSettings(page);
  const approval = st.getByRole('switch', { name: 'Требовать согласования' });
  await expect(approval, 'тумблер виден в read-only').toBeVisible();
  await expectTouch(approval, 'тумблер согласования (read-only)');
  await approval.click();
  await expect(approval, 'в read-only тумблер не переключается').toHaveAttribute('aria-checked', 'false');
  await noOverflow(page, 'read-only настройка этапа');
  await page.screenshot({ path: `${SHOTS}/c3-readonly-360.png`, fullPage: true });
  expect(errors, 'ошибок консоли нет').toEqual([]);
});

// ── 5. Подтверждение маршрута 360: причины в шторке, оверрайд, строка «ждёт вас» ──────────

test('С4 · подтверждение 360: шторка с причинами, оверрайд человека и мобильная строка', async ({ page }) => {
  test.setTimeout(240_000);
  const errors = await openApp(page, `/#/project/${projectId}/feature/${epicId}?qa=${Date.now()}`, 360, 'light');

  const ids: string[] = tpl.stages.filter((s: any) => s.presence === 'optional').map((s: any) => s.id ?? s.role);
  const stageReasons: Record<string, string> = {};
  for (const id of ids) stageReasons[id] = `Модель считает «${id}» необязательным: в этой фиче менять нечего, лишний этап тянет срок.`;
  const proposal = {
    templateId: 'builtin-full-cycle', scope: 'global', skipped: ['design'],
    rationale: 'В фиче нет работ по дизайну интерфейса — достаточно разреза и шага.',
    proposedAt: '2026-12-10T10:00:00Z', model: 'ghost-medium', needsHuman: true, doubtReason: null,
    stageReasons,
  };
  await page.route(`**/api/tasks/features/${epicId}*`, async route => {
    const resp = await route.fetch();
    const json = await resp.json();
    json.run.epic.routeRequired = true;
    json.run.epic.workflow = null;
    json.run.epic.workflowProposal = proposal;
    await route.fulfill({ response: resp, json });
  });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(2500);

  // «Подтвердить» из плашки: блок на мобиле — шторка, она открывается сразу (sheetOpenRequest).
  const openBtn = page.locator('[data-testid="feature-page-unconfirmed-confirm"]').first();
  await expect(openBtn, 'плашка про неподтверждённый маршрут').toBeVisible({ timeout: 10000 });
  await openBtn.click();
  const sheet = page.locator('[data-testid="workflow-route-sheet"]');
  await expect(sheet, 'шторка «Маршрут фичи» открылась').toBeVisible({ timeout: 10000 });

  const reasons = page.locator('[data-testid="feature-workflow-confirm-reasons"]');
  await expect(reasons, 'блок «Причины по этапам» в шторке').toBeVisible();
  const lines = page.locator('[data-testid="feature-workflow-confirm-reason"]');
  expect(await lines.count(), 'по строке на каждый optional-этап с причиной').toBe(ids.length);
  for (let i = 0; i < ids.length; i++) {
    const m = await lines.nth(i).evaluate(el => ({ sw: el.scrollWidth, cw: el.clientWidth, text: el.textContent ?? '' }));
    expect(m.sw, `строка причины ${i + 1} без переполнения: ${m.text.slice(0, 60)}`).toBeLessThanOrEqual(m.cw);
  }
  const sh = await sheet.evaluate(el => ({ sw: el.scrollWidth, cw: el.clientWidth }));
  expect(sh.sw, 'шторка без горизонтального переполнения').toBeLessThanOrEqual(sh.cw);
  await noOverflow(page, 'шторка маршрута');

  // Мобильная строка подтверждения живёт в sheetMode-ветке блока и остаётся в DOM под
  // открытой шторкой: её вёрстка (перенос «ждёт вас» + шаблон + «Посмотреть») проверяется
  // здесь же, независимо от того, что шторка уже раскрыта по sheetOpenRequest.
  const row = page.locator('[data-testid="feature-workflow-confirm-mobile-row"]');
  await expect(row, 'мобильная строка «ждёт вас» отрисована').toHaveCount(1);
  await expect(row, 'строка называет состояние').toContainText('ждёт вас');
  const r = await row.evaluate(el => ({ sw: el.scrollWidth, cw: el.clientWidth }));
  expect(r.sw, 'мобильная строка без переполнения').toBeLessThanOrEqual(r.cw);
  await expectTouch(page.locator('[data-testid="feature-workflow-confirm-mobile-open"]'), 'кнопка «Посмотреть»');
  await reasons.scrollIntoViewIfNeeded().catch(() => undefined);
  await page.waitForTimeout(300);
  await page.screenshot({ path: `${SHOTS}/c4-sheet-reasons-360.png`, fullPage: false });

  // Оверрайд человека приоритетнее причины модели: вернуть снятый моделью «Дизайн».
  await page.locator('[data-ladder-chip="design"]').first().click({ timeout: 8000 });
  await page.waitForTimeout(600);
  await expect(reasons, 'оверрайд «вы: оставить · модель: снять» читается')
    .toContainText('вы: оставить · модель: снять');
  await reasons.scrollIntoViewIfNeeded().catch(() => undefined);
  await page.waitForTimeout(300);
  await page.screenshot({ path: `${SHOTS}/c4-override-360.png`, fullPage: false });

  // Закрыть шторку: блок сворачивается в строку «Маршрут: … ›» (onSheetClosed), повторный
  // вход в неё снова открывает шторку — причины на месте.
  await page.keyboard.press('Escape');
  await expect(sheet, 'шторка закрылась').toBeHidden({ timeout: 8000 });
  const routeRow = page.locator('[data-testid="feature-route-row"]').first();
  await expect(routeRow, 'свёрнутая строка маршрута видна').toBeVisible();
  await page.screenshot({ path: `${SHOTS}/c4-mobile-row-360.png`, fullPage: false });
  await routeRow.click();
  await expect(sheet, 'строка маршрута снова открывает шторку').toBeVisible({ timeout: 8000 });
  await expect(reasons, 'причины на месте после повторного открытия').toBeVisible();
  expect(errors, 'ошибок консоли нет').toEqual([]);
});
