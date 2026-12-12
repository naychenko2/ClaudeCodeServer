import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { collectConsoleErrors, login } from './helpers';

// QA-приёмка второй фазы «Интерактивные этапы фичи» (задача 58026058, кандидат 07364e213).
// Группа 2 — карточки результата этапа в чате, «Планы и макеты» на странице фичи, права
// участника общего проекта и явный отказ композера «Обсудить с командой».
//
// История чата засеяна p2-seed.mjs --history (настоящий history.json стенда), решения идут
// боевым POST /api/tasks/{id}/stage-decision; состояние карточек сверяется со стором задач.

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const SHOTS = resolve(ROOT, '.cc-attachments/qa-p2');
const IDS = JSON.parse(readFileSync(resolve(SHOTS, 'ids.json'), 'utf8')) as {
  stamp: number; projectA: string; projectB: string;
  chatA: { id: string }; chatB: { id: string }; chatBpriv: { id: string };
  reader: { username: string; password: string };
  epics: { A1: string; A2: string; A3: string; B: string };
  tasks: Record<string, { id: string; version?: number; decision?: string }>;
};
const MIN = 40;

let request: APIRequestContext;
let token: string;
let readerToken: string;

test.beforeAll(async ({ playwright, baseURL }) => {
  mkdirSync(SHOTS, { recursive: true });
  request = await playwright.request.newContext({ baseURL });
  token = await login(request);
  const r = await request.post('/api/auth/login', { data: { username: IDS.reader.username, password: IDS.reader.password } });
  expect(r.ok(), 'вход участника общего проекта').toBeTruthy();
  readerToken = (await r.json()).token as string;
});

test.afterAll(async () => { await request?.dispose(); });

async function openApp(page: Page, path: string, width: number, theme: 'light' | 'dark', tk = token) {
  const raw = collectConsoleErrors(page);
  await page.addInitScript(t => localStorage.setItem('cc_token', t as string), tk);
  await page.addInitScript(th => localStorage.setItem('theme-mode', th as string), theme);
  await page.setViewportSize({ width, height: 820 });
  await page.goto(path, { waitUntil: 'domcontentloaded' });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await waitShell(page, path);
  // Шум стенда, а не дефект фичи: ERR_NETWORK_CHANGED при рестарте стенда.
  return raw.filter(e => !/ERR_NETWORK_CHANGED/.test(e));
}

// Оболочка приложения после загрузки. На стенде редкий первый рендер зависает на
// «Проверяю вход» — один повторный reload выправляет. Ждём именно присутствие в DOM:
// панель чата на мобильной раскладке может быть скрыта CSS, но она есть.
async function waitShell(page: Page, path: string) {
  await page.waitForTimeout(2000);
  const need = path.includes('/feature/')
    ? '[data-testid="feature-page"], [data-testid="feature-mobile-chips"], [data-testid="feature-page-tabs"]'
    : '[data-testid="chat-panel"], textarea.cc-composer-input';
  const shell = page.locator(need).first();
  try {
    await shell.waitFor({ state: 'attached', timeout: 9000 });
  } catch {
    await page.reload({ waitUntil: 'domcontentloaded' });
    await shell.waitFor({ state: 'attached', timeout: 15000 });
  }
  await page.waitForTimeout(700);
}

async function noOverflow(page: Page, what: string) {
  const d = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, w: window.innerWidth }));
  expect(d.sw, `${what}: документ не шире окна (${d.sw} > ${d.w})`).toBeLessThanOrEqual(d.w);
}

const chatUrl = (pid: string, chat: string) => `/#/project/${pid}/chat/${chat}`;
const featureUrl = (pid: string, epic: string) => `/#/project/${pid}/feature/${epic}`;
const cardBy = (page: Page, title: string, version?: 'v1' | 'v2') => {
  let loc = page.locator('[data-testid="stage-result-card"]').filter({ hasText: title });
  if (version) {
    loc = loc.filter({ has: page.locator('[data-testid="stage-result-version"]').filter({ hasText: new RegExp(`^${version}$`) }) });
  }
  return loc.first();
};

async function openMaterials(page: Page) {
  await page.locator('[role="tab"], [data-testid="feature-mobile-chips"]').first().waitFor({ timeout: 15000 });
  // 1280 — вкладки (role=tab), 360 — чипы мобильной страницы (role=group «Вкладки фичи»).
  const tab = page.getByRole('tab', { name: /Материалы/ });
  if (await tab.count()) { await tab.first().click({ timeout: 20000 }); }
  else {
    await page.getByRole('group', { name: 'Вкладки фичи' }).getByRole('button', { name: /Материалы/ })
      .first().click({ timeout: 20000 });
  }
  await page.waitForTimeout(1000);
}

// ── 1. Карточки состояний и решения из чата (владелец) ───────────────────────────────────

test('К1 · чат владельца 1280: pending, approved, show-only, superseded; решения и комментарий', async ({ page }) => {
  test.setTimeout(240_000);
  page.on('request', r => { if (r.url().includes('stage-decision')) console.log('POST stage-decision', r.url()); });
  const errors = await openApp(page, chatUrl(IDS.projectA, IDS.chatA.id), 1280, 'light');

  const cards = page.locator('[data-testid="stage-result-card"]');
  await expect.poll(() => cards.count(), { timeout: 15000 }).toBe(5);
  await expect(cardBy(page, 'План A1').getByTestId('stage-result-state'), 'план A1 ждёт согласования').toHaveText('ждёт согласования');
  await expect(cardBy(page, 'Дизайн A1').getByTestId('stage-result-state'), 'дизайн A1 согласован авто').toHaveText('согласовано');
  await expect(cardBy(page, 'План A2').getByTestId('stage-result-state'), 'план A2 — только показ').toHaveText('только показ');
  await expect(cardBy(page, 'План A3', 'v1').getByTestId('stage-result-superseded'), 'v1 A3 заменена').toBeVisible();
  await expect(cardBy(page, 'План A3', 'v2').getByTestId('stage-result-state'), 'v2 A3 ждёт согласования').toHaveText('ждёт согласования');
  await page.screenshot({ path: `${SHOTS}/k1-chat-cards-1280.png`, fullPage: true });

  // Согласование из карточки: кнопки исчезают, состояние становится «согласовано».
  const planA1 = cardBy(page, 'План A1');
  await planA1.getByTestId('stage-result-approve').click({ timeout: 10000 });
  await expect(planA1.getByTestId('stage-result-state'), 'после решения — согласовано').toHaveText('согласовано', { timeout: 10000 });
  await expect(planA1.getByTestId('stage-result-approved'), 'подпись согласования').toBeVisible();
  await expect(planA1.getByTestId('stage-result-approve'), 'кнопок решения больше нет').toHaveCount(0);

  // Возврат v2: комментарий обязателен, кнопка отправки включается только после ввода.
  const planA3v2 = cardBy(page, 'План A3', 'v2');
  await planA3v2.getByTestId('stage-result-rework').click({ timeout: 10000 });
  const comment = planA3v2.getByTestId('stage-result-comment');
  await expect(comment, 'поле комментария возврата').toBeVisible();
  const submit = planA3v2.getByTestId('stage-result-submit-return');
  await expect(submit, 'без комментария отправка запрещена').toBeDisabled();
  await comment.fill('Верните раздел «Риски»: он потерялся в v2.');
  await expect(submit, 'с комментарием отправка доступна').toBeEnabled();
  await submit.click();
  await expect(planA3v2.getByTestId('stage-result-returned'), 'карточка показывает возврат').toBeVisible({ timeout: 10000 });
  await expect(planA3v2.getByTestId('stage-result-returned'), 'комментарий возврата виден').toContainText('Риски');
  await expect(planA3v2.getByTestId('stage-result-approve'), 'после возврата решений нет').toHaveCount(0);
  await page.screenshot({ path: `${SHOTS}/k1-chat-decided-1280.png`, fullPage: false });

  // Повторное открытие чата не размножает карточки и сохраняет решения из стора задач.
  for (let i = 0; i < 2; i++) {
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(2200);
    await expect.poll(() => cards.count(), { timeout: 12000 }).toBe(5);
    await expect(cardBy(page, 'План A1').getByTestId('stage-result-state'), 'решение v1 не откатилось').toHaveText('согласовано');
    await expect(cardBy(page, 'План A3', 'v2').getByTestId('stage-result-returned'), 'возврат v2 не откатился').toBeVisible();
  }
  expect(errors, 'ошибок консоли нет').toEqual([]);
});

// ── 2. Карточка на 360 и в тёмной теме; переполнение и тач-цели ──────────────────────────

test('К2 · чат 360 светлая и 1280 тёмная: карточка pending, переполнение, тач-цели', async ({ page }) => {
  test.setTimeout(240_000);
  for (const [width, theme] of [[360, 'light'], [1280, 'dark']] as const) {
    const errors = await openApp(page, chatUrl(IDS.projectB, IDS.chatB.id), width, theme);
    const card = cardBy(page, 'План B');
    await expect(card, `карточка плана B (${width}/${theme})`).toBeVisible({ timeout: 15000 });
    await expect(card.getByTestId('stage-result-state'), 'ждёт решения владельца').toHaveText('ждёт согласования');
    await noOverflow(page, `чат ${width}/${theme}`);
    const approve = card.getByTestId('stage-result-approve');
    const rework = card.getByTestId('stage-result-rework');
    const bA = await approve.boundingBox();
    const bR = await rework.boundingBox();
    console.log(`К2 · ${width}/${theme} кнопки карточки: Согласовать ${JSON.stringify(bA)}, На доработку ${JSON.stringify(bR)}`);
    if (width === 360) {
      expect(bA?.height ?? 0, 'кнопка «Согласовать» на 360 ≥ 40').toBeGreaterThanOrEqual(MIN - 0.5);
      expect(bR?.height ?? 0, 'кнопка «На доработку» на 360 ≥ 40').toBeGreaterThanOrEqual(MIN - 0.5);
    }
    const cw = await card.evaluate(el => ({ sw: el.scrollWidth, cw: el.clientWidth }));
    expect(cw.sw, 'карточка без горизонтального переполнения').toBeLessThanOrEqual(cw.cw);
    await page.screenshot({ path: `${SHOTS}/k2-chat-${width}-${theme}.png`, fullPage: false });
    expect(errors, 'ошибок консоли нет').toEqual([]);
  }
});

// ── 3. «Планы и макеты»: бейджи решений, читалка, отсутствие плашек, стабильность ────────

test('К3 · страница фичи: бейджи решений, читалка, отсутствие плашек, без дублей', async ({ page }) => {
  test.setTimeout(300_000);
  // A1: план согласован из чата (К1), дизайн согласован авто — бейджи на карточках, плашек нет.
  let errors = await openApp(page, featureUrl(IDS.projectA, IDS.epics.A1), 1280, 'light');
  await openMaterials(page);
  await expect(page.getByTestId('plan-row').filter({ hasText: /План A1|Дизайн A1/ })).toHaveCount(2);
  await expect(page.getByTestId('plan-row').filter({ hasText: 'План A1' }).getByTestId('plan-decision-badge'), 'план согласован').toHaveText('согласовано');
  await expect(page.getByTestId('plan-row').filter({ hasText: 'Дизайн A1' }).getByTestId('plan-decision-badge'), 'дизайн согласован').toHaveText('согласовано');
  await expect(page.getByTestId('stage-decision-plate'), 'решать нечего — плашек нет').toHaveCount(0);
  await noOverflow(page, 'материалы A1 1280');
  await page.screenshot({ path: `${SHOTS}/k3-materials-a1-1280.png`, fullPage: true });

  // Читалка: текст документа подтягивается по задаче (read-only план).
  await page.getByTestId('plan-row').filter({ hasText: 'План A1' }).click();
  await expect(page.getByTestId('plan-reader'), 'открылась читалка').toBeVisible({ timeout: 10000 });
  await expect(page.getByTestId('plan-reader-body'), 'текст плана виден').toContainText('Текст плана для читалки', { timeout: 10000 });
  await page.screenshot({ path: `${SHOTS}/k3-plan-reader-1280.png`, fullPage: false });
  await page.getByRole('button', { name: /Все документы/ }).first().click({ timeout: 8000 }).catch(() => undefined);

  // A2, 1280 тёмная: согласования нет — бейджа ожидания нет, плашки нет.
  await openApp(page, featureUrl(IDS.projectA, IDS.epics.A2), 1280, 'dark');
  await openMaterials(page);
  await expect(page.getByTestId('plan-row').filter({ hasText: 'План A2' }), 'план A2 в материалах').toBeVisible({ timeout: 10000 });
  await expect(page.getByTestId('plan-row').filter({ hasText: 'План A2' }).getByTestId('plan-decision-badge'), 'без согласования бейджа нет').toHaveCount(0);
  await expect(page.getByTestId('stage-decision-plate'), 'плашки нет').toHaveCount(0);
  await noOverflow(page, 'материалы A2 1280 тёмная');
  await page.screenshot({ path: `${SHOTS}/k3-materials-a2-1280-dark.png`, fullPage: true });

  // 360: мобильная страница фичи. Вкладки «Планы и макеты» у неё нет (Сводка/Шаги/
  // Решения/Макеты/События) — фиксируем фактический состав как ограничение поверхности.
  await openApp(page, featureUrl(IDS.projectA, IDS.epics.A3), 360, 'light');
  const mobileTabs = await page.getByRole('group', { name: 'Вкладки фичи' }).getByRole('button').allInnerTexts().catch(() => []);
  console.log('К3 · мобильные вкладки фичи 360:', JSON.stringify(mobileTabs), ', карточек плана в DOM:', await page.getByTestId('plan-row').count());
  await expect(mobileTabs, 'мобильные вкладки найдены').not.toHaveLength(0);
  await expect(page.getByTestId('plan-row'), 'на 360 вкладки с документами нет').toHaveCount(0);
  await noOverflow(page, 'страница фичи 360');
  await page.screenshot({ path: `${SHOTS}/k3-mobile-360.png`, fullPage: false });

  // A3: после возврата v2 — карточка одна (последняя версия), плашки нет; фиксируем бейдж.
  await openApp(page, featureUrl(IDS.projectA, IDS.epics.A3), 1280, 'light');
  await openMaterials(page);
  const a3 = page.getByTestId('plan-row').filter({ hasText: 'План A3' });
  console.log('К3 · карточек плана A3:', await a3.count(), ', бейдж:', await a3.getByTestId('plan-decision-badge').allInnerTexts().catch(() => []));
  await expect(a3, 'в сетке одна карточка последней версии').toHaveCount(1);
  await expect(page.getByTestId('stage-decision-plate'), 'возвращённый план не просит решения').toHaveCount(0);
  await noOverflow(page, 'материалы A3 1280');
  expect(errors, 'ошибок консоли нет').toEqual([]);
});

// ── 4. Участник общего проекта: видит результат, решать не может, запроса нет ───────────

test('К4 · участник общего проекта: кнопки недоступны, POST не уходит', async ({ page }) => {
  test.setTimeout(240_000);
  let decisionCalls = 0;
  page.on('request', r => { if (r.url().includes('stage-decision')) decisionCalls++; });
  const errors = await openApp(page, chatUrl(IDS.projectB, IDS.chatB.id), 1280, 'light', readerToken);
  const card = cardBy(page, 'План B');
  console.log('К4 · URL', page.url(), ', карточек в ленте:', await page.locator('[data-testid="stage-result-card"]').count());
  await expect(card, 'участник видит карточку').toBeVisible({ timeout: 20000 });
  await expect(card.getByTestId('stage-result-owner-only'), 'подпись «решает владелец»').toBeVisible();
  const approve = card.getByTestId('stage-result-approve');
  await expect(approve, 'кнопка решения недоступна участнику').toBeDisabled();
  await approve.click({ force: true });
  await page.waitForTimeout(800);
  expect(decisionCalls, 'POST решения от участника не ушёл').toBe(0);
  await page.screenshot({ path: `${SHOTS}/k4-participant-chat-1280.png`, fullPage: false });

  // Страница фичи общего проекта глазами участника: результат он видит (карточка выше), но
  // «Планы и макеты» ему НЕ открывается — принятое ограничение e3118f83 (не дефект круга):
  // ручка отдаёт 404, экран пустой. Фиксируем факт, а не желаемое.
  await openApp(page, featureUrl(IDS.projectB, IDS.epics.B), 1280, 'light', readerToken);
  const noFeature = page.getByText(/Фичи больше нет|Эпик удалён/);
  const featureVisible = await page.getByTestId('feature-page').count();
  const planRows = await page.getByTestId('plan-row').count();
  const plates = await page.getByTestId('stage-decision-plate').count();
  const apiFeature = await request.get(`/api/tasks/features/${IDS.epics.B}`, { headers: { Authorization: `Bearer ${readerToken}` } });
  console.log('К4 · участник: страница фичи в DOM =', featureVisible, ', API /features/{B} =', apiFeature.status(), ', «Фичи больше нет» =', await noFeature.count(), ', планов =', planRows, ', плашек =', plates);
  await page.screenshot({ path: `${SHOTS}/k4-participant-feature-1280.png`, fullPage: false });
  expect(apiFeature.status(), 'участнику общего проекта «Планы и макеты» недоступны (принятое ограничение e3118f83)').toBe(404);
  expect(planRows, 'участнику не показаны планы (материалы недоступны)').toBe(0);
  expect(plates, 'участнику не показаны плашки решения').toBe(0);
  await expect(noFeature.first(), 'участнику показан пустой экран вместо материалов').toBeVisible({ timeout: 10000 });
  // У участника 403/404 на недоступные ему ручки — ожидаемое следствие принятого ограничения
  // (e3118f83), а не дефект: отсекаем их, остальные ошибки консоли — дефект.
  const unexpected = errors.filter(e => !/status of (403|404)/.test(e));
  expect(unexpected, 'ошибок консоли нет (кроме ожидаемых 403/404 участника)').toEqual([]);
});

// ── 5. Композер: «Обсудить с командой» → явный отказ на приватном чате ───────────────────

test('К5 · композер: запуск фичи командой на приватном чате — явный отказ', async ({ page }) => {
  test.setTimeout(180_000);
  const errors = await openApp(page, chatUrl(IDS.projectB, IDS.chatBpriv.id), 1280, 'light');
  const discuss = page.getByTitle('Обсудить с командой').first();
  await expect(discuss, 'кнопка «Обсудить с командой»').toBeVisible({ timeout: 20000 });
  await discuss.click();
  await page.getByText('Запустить фичу командой', { exact: true }).first().click({ timeout: 10000 });
  const input = page.locator('textarea.cc-composer-input').first();
  await expect(input, 'поле вводной режима фичи').toBeVisible({ timeout: 8000 });
  await input.fill('Проверить явный отказ на приватном чате');
  await input.press('Enter');
  await expect(page.getByText(/Приватный чат нельзя сделать штабом или групповым/).first(),
    'явный отказ штаба на приватном чате').toBeVisible({ timeout: 10000 });
  await expect(input, 'текст остался в поле').toHaveValue('Проверить явный отказ на приватном чате');
  await page.screenshot({ path: `${SHOTS}/k5-private-refusal-1280.png`, fullPage: false });
  // Отказ сервера 409 — ожидаемая часть сценария: браузер пишет его как failed resource.
  expect(errors.filter(e => !/409 \(Conflict\)/.test(e)), 'ошибок консоли, кроме ожидаемого 409, нет').toEqual([]);
});
