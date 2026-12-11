import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { api, collectConsoleErrors, login, seed, type Api } from './helpers';

// Вера · дополнительная приёмка фичи «Закрыть без проверки» — СТРАНИЦА ФИЧИ
// (эпик 8b3fdeea, доработка 27f9e8f3, исправление 0b673e795).
//
// Прежний QA 3d4da61d принял панель задачи (спек tasks-close-unchecked.qa.spec.ts),
// но финал вернули: страница фичи шла PUT без outcome и упиралась в красный отказ.
// Здесь проверяется именно модалка «Закрыть фичу…» из меню ⋯ в шапке FeaturePage.
//
// Фикстуры — живые данные трекера: эпики role=feature, созданные через API стенда.
// Условие «нужна пометка» — epicNeedsCloseWithoutCheck (lib/tasks.ts:871): роль эпика,
// непустые критерии и хотя бы один критерий без свидетельства.

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '../../..');
const OUT = path.join(REPO, '.cc-attachments/qa-feature-close-unchecked');
const PREFIX = 'qa-fcu-';

const DESKTOP = { width: 1280, height: 900 };
const MOBILE360 = { width: 360, height: 780 };

const BADGE = 'Закрыто без проверки';
const UNCHECKED_BTN = 'feature-page-close-unchecked-confirm';
const REGULAR_BTN = 'feature-page-close-confirm';
const NOTE = 'feature-page-close-unchecked-note';
const ERROR = 'feature-page-close-error';
const CANCEL = 'feature-page-close-cancel';

let request: APIRequestContext;
let token: string;
let client: Api;
let seeded: ReturnType<typeof seed>;
let projectId: string;

let epicUncheckedId: string;
let epicUncheckedTitle: string;
let epicNoCriteriaId: string;
let epicNoCriteriaTitle: string;
let epicEvidenceId: string;
let epicEvidenceTitle: string;
let epicMobileId: string;
let epicMobileTitle: string;

interface TaskJson {
  id: string;
  title: string;
  status: string;
  outcome?: string | null;
  role?: string | null;
  completedAt?: string | null;
}

test.describe.configure({ mode: 'serial' });

test.beforeAll(async ({ playwright, baseURL }) => {
  request = await playwright.request.newContext({ baseURL });
  token = await login(request);
  client = api(request, token);
  seeded = seed(client);
  mkdirSync(OUT, { recursive: true });

  // Липкие уведомления прошлых прогонов ложатся поверх панели задач — гасим их.
  await client.put('/api/notifications/read-all', {});

  const stamp = Date.now();
  projectId = (await seeded.project(`${PREFIX}p-${stamp}`, `/tmp/${PREFIX}${stamp}`)).id;

  const task = (title: string, extra: Record<string, unknown> = {}) =>
    client.post<TaskJson>(`/api/projects/${projectId}/tasks`, { title, ...extra });

  // 1) Эпик с критериями и БЕЗ свидетельств — сценарии 1–3 и 6.
  epicUncheckedTitle = `${PREFIX}эпик без свидетельств ${stamp}`;
  epicUncheckedId = (await task(epicUncheckedTitle, {
    role: 'feature',
    acceptance: [
      { id: 'c1', text: 'Результат детерминирован' },
      { id: 'c2', text: 'Регрессий нет' },
    ],
  })).id;

  // 2) Эпик без критериев — сценарий 4а.
  epicNoCriteriaTitle = `${PREFIX}эпик без критериев ${stamp}`;
  epicNoCriteriaId = (await task(epicNoCriteriaTitle, { role: 'feature' })).id;

  // 3) Эпик с ПОЛНЫМИ свидетельствами — сценарий 4б.
  epicEvidenceTitle = `${PREFIX}эпик со свидетельствами ${stamp}`;
  epicEvidenceId = (await task(epicEvidenceTitle, {
    role: 'feature',
    acceptance: [{ id: 'c1', text: 'Сборка зелёная' }],
  })).id;
  await client.put<TaskJson>(`/api/tasks/${epicEvidenceId}`, {
    evidence: [{ criterionId: 'c1', how: 'npm run build', result: '0 ошибок' }],
  });

  // 4) Отдельный эпик для мобильной раскладки — сценарий 6 (чтобы не зависеть от закрытия).
  epicMobileTitle = `${PREFIX}эпик мобильный ${stamp}`;
  epicMobileId = (await task(epicMobileTitle, {
    role: 'feature',
    acceptance: [{ id: 'm1', text: 'Мобильная раскладка проверена' }],
  })).id;

  // Сверка: условие пометки на бэке действительно должно быть истинным у фикстуры 1.
  // Ответ страницы — { run: { epic: TaskItem } } (FeaturePage читает page.page.run).
  const page0 = await client.get<{ run?: { epic?: { role?: string; acceptance?: unknown[]; evidence?: unknown[] } } }>(
    `/api/tasks/features/${epicUncheckedId}`);
  console.log('run.epic фикстуры 1:', JSON.stringify({
    role: page0.run?.epic?.role,
    acceptance: page0.run?.epic?.acceptance?.length ?? 0,
    evidence: page0.run?.epic?.evidence?.length ?? 0,
  }));
});

test.afterAll(async () => {
  await seeded?.cleanup();
  await request?.dispose();
});

// Тема задаётся до загрузки документа. about:blank обязателен: повторный goto на тот же
// hash не перезагружает документ, и init-скрипт новой темы не сработал бы.
async function openFeature(page: Page, featureId: string, vp: { width: number; height: number }, theme: 'light' | 'dark') {
  await page.setViewportSize(vp);
  await page.addInitScript(([tk, mode]) => {
    try {
      localStorage.setItem('cc_token', tk as string);
      localStorage.setItem('theme-mode', mode as string);
    } catch { /* about:blank не даёт localStorage */ }
  }, [token, theme]);
  await page.goto('about:blank');
  await page.goto(`/#/project/${projectId}/feature/${featureId}`);
  // Имя фичи: на десктопе — H1 в теле (feature-page-hero-title), на мобиле (≤600) —
  // строка в шапке (feature-page-title): отдельного H1 у мобильной раскладки нет.
  const titleTestId = vp.width <= 600 ? 'feature-page-title' : 'feature-page-hero-title';
  await page.locator(`[data-testid="${titleTestId}"]`).waitFor({ state: 'visible', timeout: 75_000 });
  await expect.poll(() => page.evaluate(() => document.documentElement.dataset.theme)).toBe(theme);
}

// Меню ⋯ шапки: кнопка «Ещё действия» → пункт «Закрыть фичу…» → модалка подтверждения.
// На мобиле меню — шторка (MobileSheet) с анимацией выезда: клик по координатам в момент
// движения уходит в оверлей и меню закрывается без действия. Поэтому на мобиле ждём
// успокоения шторки и шлём click прямо элементу (тот же onClick, что у пользователя).
async function openCloseModal(page: Page, mobile = false) {
  const trigger = page.getByRole('button', { name: 'Ещё действия' }).first();
  await expect(trigger).toBeVisible({ timeout: 15_000 });
  await trigger.click();
  const item = page.getByRole('menuitem', { name: /Закрыть фичу/ }).first();
  await expect(item).toBeVisible({ timeout: 10_000 });
  if (mobile) {
    await page.waitForTimeout(600);
    await item.dispatchEvent('click');
  } else {
    await item.click();
  }
  await expect(page.locator(`[data-testid="${CANCEL}"]`)).toBeVisible({ timeout: 10_000 });
}

function hexToRgb(hex: string): string {
  const m = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex.trim());
  if (!m) return hex;
  return `rgb(${parseInt(m[1], 16)}, ${parseInt(m[2], 16)}, ${parseInt(m[3], 16)})`;
}

async function dangerBg(page: Page): Promise<string> {
  const cssVar = await page.evaluate(() =>
    getComputedStyle(document.documentElement).getPropertyValue('--c-danger').trim());
  return hexToRgb(cssVar);
}

const taskJson = (id: string) => client.get<TaskJson>(`/api/tasks/${id}`);
const appErrors = (errors: string[]) => errors.filter(e => !/net::ERR_|Failed to load resource/.test(e));

async function toastText(page: Page): Promise<string> {
  const toast = page.locator('[data-testid="toast"]').last();
  await expect(toast).toBeVisible({ timeout: 10_000 });
  return (await toast.innerText()).trim();
}

// Карточка задачи (TaskCard) с бейджем пометки живёт в панели «Задачи» —
// открываем её кнопкой рельсы после действия в шапке фичи.
async function badgeInTasksPanel(page: Page) {
  const railBtn = page.getByRole('button', { name: /^Задачи/ }).first();
  await expect(railBtn).toBeVisible({ timeout: 15_000 });
  await railBtn.click();
  const badge = page.getByText(BADGE, { exact: true }).first();
  await expect(badge).toBeVisible({ timeout: 15_000 });
  return badge;
}

// ── 1. Эпик с критериями без свидетельств: модалка предлагает явную пометку ──
test('1. страница фичи: модалка «Закрыть фичу…» — danger-кнопка «Закрыть без проверки» и пояснение', async ({ page }) => {
  const errors = collectConsoleErrors(page);
  await openFeature(page, epicUncheckedId, DESKTOP, 'light');
  await openCloseModal(page);

  const unchecked = page.locator(`[data-testid="${UNCHECKED_BTN}"]`);
  await expect(unchecked).toBeVisible();
  expect((await unchecked.innerText()).trim(), 'подпись danger-кнопки').toBe('Закрыть без проверки');

  // danger: фон кнопки — токен --c-danger текущей темы (primary был бы акцентом)
  const bg = await unchecked.evaluate(el => getComputedStyle(el).backgroundColor);
  console.log('фон кнопки «Закрыть без проверки»:', bg, '| токен --c-danger:', await dangerBg(page));
  expect(bg, 'кнопка окрашена как danger').toBe(await dangerBg(page));

  // Пояснение про отсутствие свидетельств
  const note = page.locator(`[data-testid="${NOTE}"]`);
  await expect(note).toBeVisible();
  expect((await note.innerText()).trim(), 'текст пояснения').toContain('нет свидетельств');

  // Обычного «Закрыть» нет — иначе тупик с отказом бэка остался бы
  expect(await page.locator(`[data-testid="${REGULAR_BTN}"]`).count(), 'обычной кнопки «Закрыть» нет').toBe(0);
  // Красной плашки отказа нет: до действия её быть не может
  expect(await page.locator(`[data-testid="${ERROR}"]`).count(), 'красного текста отказа нет').toBe(0);

  await page.screenshot({ path: path.join(OUT, '01-feature-dialog-1280-light.png') });
  expect(appErrors(errors), 'в консоли нет ошибок приложения').toEqual([]);
});

// ── 2. Отмена: эпик не закрыт, пометки нет ──
test('2. отмена в модалке: эпик не закрыт, пометки нет', async ({ page }) => {
  await openFeature(page, epicUncheckedId, DESKTOP, 'light');
  await openCloseModal(page);
  await page.locator(`[data-testid="${CANCEL}"]`).click();
  await expect(page.locator(`[data-testid="${CANCEL}"]`)).toHaveCount(0);

  const t = await taskJson(epicUncheckedId);
  expect(t.status, 'статус не изменился').not.toBe('done');
  expect(t.outcome ?? null, 'пометки нет').toBeNull();
  await page.screenshot({ path: path.join(OUT, '02-feature-after-cancel-1280-light.png') });
});

// ── 3. Подтверждение: эпик закрыт с пометкой, тост и бейдж ──
test('3. подтверждение: статус done + outcome, тост «с пометкой», бейдж в карточке', async ({ page }) => {
  const errors = collectConsoleErrors(page);
  await openFeature(page, epicUncheckedId, DESKTOP, 'light');
  await openCloseModal(page);
  await page.locator(`[data-testid="${UNCHECKED_BTN}"]`).click();
  await expect(page.locator(`[data-testid="${CANCEL}"]`)).toHaveCount(0, { timeout: 15_000 });

  const closed = await taskJson(epicUncheckedId);
  expect(closed.status, 'статус done').toBe('done');
  expect(closed.outcome, 'пометка closedWithoutCheck').toBe('closedWithoutCheck');
  expect(closed.completedAt, 'CompletedAt выставлен').toBeTruthy();

  const toast = await toastText(page);
  console.log('тост после закрытия:', JSON.stringify(toast));
  expect(toast, 'тост сообщает о пометке').toMatch(/с пометкой/);

  const badge = await badgeInTasksPanel(page);
  expect((await badge.innerText()).trim(), 'бейдж «Закрыто без проверки»').toBe(BADGE);
  await page.screenshot({ path: path.join(OUT, '03-feature-closed-badge-1280-light.png') });

  expect(appErrors(errors), 'в консоли нет ошибок приложения').toEqual([]);
});

// ── 4. Эпик без критериев и эпик с полными свидетельствами: обычное «Закрыть» ──
test('4а. эпик без критериев: модалка с обычным «Закрыть», закрытие без пометки', async ({ page }) => {
  const errors = collectConsoleErrors(page);
  await openFeature(page, epicNoCriteriaId, DESKTOP, 'light');
  await openCloseModal(page);

  const regular = page.locator(`[data-testid="${REGULAR_BTN}"]`);
  await expect(regular).toBeVisible();
  expect((await regular.innerText()).trim(), 'подпись обычной кнопки').toBe('Закрыть');
  expect(await page.locator(`[data-testid="${UNCHECKED_BTN}"]`).count(), 'кнопки «без проверки» нет').toBe(0);
  expect(await page.locator(`[data-testid="${NOTE}"]`).count(), 'пояснения про свидетельства нет').toBe(0);

  await regular.click();
  await expect(page.locator(`[data-testid="${CANCEL}"]`)).toHaveCount(0, { timeout: 15_000 });
  const t = await taskJson(epicNoCriteriaId);
  expect(t.status).toBe('done');
  expect(t.outcome ?? null, 'пометки нет').toBeNull();
  await page.screenshot({ path: path.join(OUT, '04a-feature-no-criteria-closed-1280-light.png') });
  expect(appErrors(errors), 'в консоли нет ошибок приложения').toEqual([]);
});

test('4б. эпик с полными свидетельствами: модалка с обычным «Закрыть», закрытие без пометки', async ({ page }) => {
  const errors = collectConsoleErrors(page);
  await openFeature(page, epicEvidenceId, DESKTOP, 'light');
  await openCloseModal(page);

  const regular = page.locator(`[data-testid="${REGULAR_BTN}"]`);
  await expect(regular).toBeVisible();
  expect((await regular.innerText()).trim(), 'подпись обычной кнопки').toBe('Закрыть');
  expect(await page.locator(`[data-testid="${UNCHECKED_BTN}"]`).count(), 'кнопки «без проверки» нет').toBe(0);

  await regular.click();
  await expect(page.locator(`[data-testid="${CANCEL}"]`)).toHaveCount(0, { timeout: 15_000 });
  const t = await taskJson(epicEvidenceId);
  expect(t.status).toBe('done');
  expect(t.outcome ?? null, 'пометки нет').toBeNull();
  await page.screenshot({ path: path.join(OUT, '04b-feature-with-evidence-closed-1280-light.png') });
  expect(appErrors(errors), 'в консоли нет ошибок приложения').toEqual([]);
});

// ── 6. Мобила 360: модалка в светлой и тёмной темах, влезает по ширине ──
test('6. мобила 360: модалка в светлой и тёмной темах, без переполнения', async ({ page }) => {
  const errors = collectConsoleErrors(page);

  // Светлая: открыли, сняли, отменили (эпик остаётся для тёмной проверки)
  await openFeature(page, epicMobileId, MOBILE360, 'light');
  await openCloseModal(page, true);
  await page.waitForTimeout(700);
  for (const t of [UNCHECKED_BTN, NOTE, CANCEL]) {
    const box = await page.locator(`[data-testid="${t}"]`).boundingBox();
    expect(box, `${t} в кадре 360`).not.toBeNull();
    if (box) {
      expect(box.x, `${t}: левый край ≥ 0`).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width, `${t}: правый край ≤ 360`).toBeLessThanOrEqual(360.5);
    }
  }
  const dialogW = await page.evaluate(() => document.documentElement.scrollWidth);
  expect(dialogW, 'горизонтального переполнения документа нет').toBeLessThanOrEqual(360);
  await page.screenshot({ path: path.join(OUT, '06a-mobile-dialog-360-light.png') });
  await page.locator(`[data-testid="${CANCEL}"]`).click();
  await expect(page.locator(`[data-testid="${CANCEL}"]`)).toHaveCount(0);

  // Тёмная: тот же диалог, подтверждение
  await openFeature(page, epicMobileId, MOBILE360, 'dark');
  await openCloseModal(page, true);
  await page.waitForTimeout(700);
  const bg = await page.locator(`[data-testid="${UNCHECKED_BTN}"]`).evaluate(el => getComputedStyle(el).backgroundColor);
  expect(bg, 'в тёмной теме кнопка danger').toBe(await dangerBg(page));
  await page.screenshot({ path: path.join(OUT, '06b-mobile-dialog-360-dark.png') });

  await page.locator(`[data-testid="${UNCHECKED_BTN}"]`).click();
  await expect(page.locator(`[data-testid="${CANCEL}"]`)).toHaveCount(0, { timeout: 15_000 });
  const t = await taskJson(epicMobileId);
  expect(t.status).toBe('done');
  expect(t.outcome).toBe('closedWithoutCheck');

  expect(appErrors(errors), 'в консоли нет ошибок приложения').toEqual([]);
});
