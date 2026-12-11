import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { api, collectConsoleErrors, login, seed, type Api } from './helpers';

// Вера · приёмка фичи «Закрыть без проверки» (эпик 8b3fdeea).
// Сценарии 1–7 из карточки QA: диалог у эпика без свидетельств, отмена, подтверждение и
// пометка на карточке, отказ у шага, поведение дефекта, обычное закрытие эпика со
// свидетельствами, мобильная раскладка (360) в двух темах.
//
// Кнопка статуса «Готово» — это STATUS_LABEL.done (lib/tasks.ts), а не «Выполнено»:
// «Выполнено» в интерфейсе нет. Карточка со значком пометки (TaskCard) живёт в панели
// «Задачи» (кнопка рельсы «Панели») или в мобильном списке хаба «Календарь».

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '../../..');
const OUT = path.join(REPO, '.cc-attachments/qa-close-unchecked');
const PREFIX = 'qa-cu-';

const DESKTOP = { width: 1280, height: 900 };
const MOBILE360 = { width: 360, height: 780 };

const BADGE = 'Закрыто без проверки';
const DIALOG_TITLE = 'Закрыть без проверки?';

let request: APIRequestContext;
let token: string;
let client: Api;
let seeded: ReturnType<typeof seed>;
let projectId: string;

let epicUncheckedId: string;
let epicUncheckedTitle: string;
let epicEvidenceId: string;
let epicEvidenceTitle: string;
let stepId: string;
let stepTitle: string;
let defectId: string;
let defectTitle: string;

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

  // На стенде висят непрочитанные липкие уведомления прошлых QA-прогонов: они ложатся
  // поверх панели задач и закрывают карточку. Помечаем прочитанными — тосты не всплывают.
  await client.put('/api/notifications/read-all', {});

  const stamp = Date.now();
  projectId = (await seeded.project(`${PREFIX}p-${stamp}`, `/tmp/${PREFIX}${stamp}`)).id;

  // 1) Эпик с критериями приёмки и БЕЗ свидетельств — сценарии 1–3, 7.
  epicUncheckedTitle = `${PREFIX}эпик без свидетельств ${stamp}`;
  const epicUnchecked = await client.post<TaskJson>(`/api/projects/${projectId}/tasks`, {
    title: epicUncheckedTitle,
    role: 'feature',
    acceptance: [
      { id: 'c1', text: 'Результат детерминирован' },
      { id: 'c2', text: 'Регрессий нет' },
    ],
  });
  epicUncheckedId = epicUnchecked.id;

  // 2) Эпик с ПОЛНЫМИ свидетельствами — сценарий 6.
  epicEvidenceTitle = `${PREFIX}эпик со свидетельствами ${stamp}`;
  const epicEvidence = await client.post<TaskJson>(`/api/projects/${projectId}/tasks`, {
    title: epicEvidenceTitle,
    role: 'feature',
    acceptance: [{ id: 'c1', text: 'Сборка зелёная' }],
  });
  epicEvidenceId = epicEvidence.id;
  await client.put<TaskJson>(`/api/tasks/${epicEvidenceId}`, {
    evidence: [{ criterionId: 'c1', how: 'npm run build', result: '0 ошибок' }],
  });

  // 3) Обычный шаг с критериями без свидетельств — сценарий 4. Свой эпик, чтобы закрытие
  // главного фикстура не зависело от состава соседней фичи.
  const epicForStep = await client.post<TaskJson>(`/api/projects/${projectId}/tasks`, {
    title: `${PREFIX}эпик для шага ${stamp}`,
    role: 'feature',
  });
  stepTitle = `${PREFIX}шаг без свидетельств ${stamp}`;
  const step = await client.post<TaskJson>(`/api/projects/${projectId}/tasks`, {
    title: stepTitle,
    role: 'step',
    featureId: epicForStep.id,
    stepRef: 'S1',
    acceptance: [{ id: 's1', text: 'Шаг собран и проверен' }],
  });
  stepId = step.id;

  // 4) Дефект — сценарий 5.
  defectTitle = `${PREFIX}дефект ${stamp}`;
  const defect = await client.post<TaskJson>(`/api/projects/${projectId}/tasks`, {
    title: defectTitle,
    kind: 'defect',
  });
  defectId = defect.id;
});

test.afterAll(async () => {
  await seeded?.cleanup();
  await request?.dispose();
});

async function openTask(page: Page, taskId: string, vp: { width: number; height: number }, theme: 'light' | 'dark', title: string) {
  await page.setViewportSize(vp);
  await page.addInitScript(([tk, mode]) => {
    // about:blank (навигация для перезапуска init-скриптов) localStorage не даёт
    try {
      localStorage.setItem('cc_token', tk as string);
      localStorage.setItem('theme-mode', mode as string);
    } catch { /* прослужебная страница */ }
  }, [token, theme]);
  // about:blank обязателен: повторный goto на тот же hash не перезагружает документ, и
  // init-скрипт смены темы тогда не сработал бы (проверяли тёмную тему на светлой странице)
  await page.goto('about:blank');
  await page.goto(`/#/project/${projectId}/task/${taskId}`);
  // Стенд из свежей сборки грузит remote-модули: на холодную пауза бывает 15–20 с
  await expect(page.getByRole('heading', { name: title }).first()).toBeVisible({ timeout: 75_000 });
  await expect.poll(() => page.evaluate(() => document.documentElement.dataset.theme)).toBe(theme);
}

// Кнопка статуса «Готово» (рельс на широкой панели, сегмент — на узкой/мобильной).
const doneButton = (page: Page) => page.getByRole('button', { name: 'Готово', exact: true }).last();
const dialogTitle = (page: Page) => page.getByText(DIALOG_TITLE, { exact: true });

// Панель «Задачи» — место, где живёт карточка (TaskCard) со значком пометки. Открывается
// кнопкой рельсы «Панели» (доступное имя — «Задачи: N активных»). Открываем ПОСЛЕ действия
// в карточке задачи: панель справа и детали в центре живут вместе.
async function ensureTasksPanel(page: Page) {
  const railBtn = page.getByRole('button', { name: /^Задачи/ });
  await expect(railBtn.first()).toBeVisible({ timeout: 10_000 });
  await railBtn.first().click();
  await expect(page.getByText('Задачи', { exact: true }).first()).toBeVisible({ timeout: 10_000 });
}

async function taskJson(id: string): Promise<TaskJson> {
  return client.get<TaskJson>(`/api/tasks/${id}`);
}

const appErrors = (errors: string[]) => errors.filter(e => !/net::ERR_|Failed to load resource/.test(e));

test('1. эпик без свидетельств: «Готово» открывает диалог «Закрыть без проверки?», а не тупик', async ({ page }) => {
  const errors = collectConsoleErrors(page);
  await openTask(page, epicUncheckedId, DESKTOP, 'light', epicUncheckedTitle);

  await doneButton(page).click();
  await expect(dialogTitle(page)).toBeVisible({ timeout: 10_000 });
  await expect(page.getByText('По критериям приёмки нет свидетельств', { exact: false })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Закрыть без проверки', exact: true })).toBeVisible();
  // Тупика с текстом отказа нет: тост об отказе не показывается
  await expect(page.getByText(/нет свидетельств по критериям приёмки/)).toHaveCount(0);
  await page.screenshot({ path: path.join(OUT, '01-dialog-epic-1280-light.png') });

  expect(appErrors(errors), 'в консоли нет ошибок приложения').toEqual([]);
});

test('2. отмена: задача не закрыта, пометки нет', async ({ page }) => {
  await openTask(page, epicUncheckedId, DESKTOP, 'light', epicUncheckedTitle);
  await doneButton(page).click();
  await expect(dialogTitle(page)).toBeVisible({ timeout: 10_000 });
  await page.getByRole('button', { name: 'Отмена', exact: true }).click();
  await expect(dialogTitle(page)).toHaveCount(0);

  const t = await taskJson(epicUncheckedId);
  expect(t.status, 'статус не изменился').not.toBe('done');
  expect(t.outcome ?? null, 'пометки нет').toBeNull();
  await page.screenshot({ path: path.join(OUT, '02-after-cancel-1280-light.png') });
});

test('3. подтверждение: эпик закрыт, на карточке бейдж; переоткрытие снимает пометку', async ({ page }) => {
  const errors = collectConsoleErrors(page);
  await openTask(page, epicUncheckedId, DESKTOP, 'light', epicUncheckedTitle);
  await doneButton(page).click();
  await expect(dialogTitle(page)).toBeVisible({ timeout: 10_000 });
  await page.getByRole('button', { name: 'Закрыть без проверки', exact: true }).click();
  await expect(dialogTitle(page)).toHaveCount(0);

  const closed = await taskJson(epicUncheckedId);
  expect(closed.status).toBe('done');
  expect(closed.outcome).toBe('closedWithoutCheck');
  expect(closed.completedAt, 'CompletedAt выставлен').toBeTruthy();

  // Карточка (TaskCard) в панели задач получает бейдж «Закрыто без проверки»
  await ensureTasksPanel(page);
  await expect(page.getByText(BADGE, { exact: true }).first()).toBeVisible({ timeout: 15_000 });
  await page.screenshot({ path: path.join(OUT, '03-closed-badge-1280-light.png') });

  // Повторное открытие эпика («К выполнению») сбрасывает пометку и бейдж
  await page.getByRole('button', { name: 'К выполнению', exact: true }).first().click();
  await expect(page.getByText(BADGE, { exact: true })).toHaveCount(0, { timeout: 15_000 });
  const reopened = await taskJson(epicUncheckedId);
  expect(reopened.status).toBe('todo');
  expect(reopened.outcome ?? null, 'пометка снята').toBeNull();
  await page.screenshot({ path: path.join(OUT, '04-reopened-no-badge-1280-light.png') });

  expect(appErrors(errors), 'в консоли нет ошибок приложения').toEqual([]);
});

test('4. шаг без свидетельств: отказ с перечнем критериев, диалога нет', async ({ page }) => {
  const errors = collectConsoleErrors(page);
  await openTask(page, stepId, DESKTOP, 'light', stepTitle);
  await doneButton(page).click();

  await expect(dialogTitle(page)).toHaveCount(0);
  await expect(page.getByText(/нет свидетельств по критериям приёмки/)).toBeVisible({ timeout: 10_000 });
  await expect(page.getByText(/s1: Шаг собран и проверен/)).toBeVisible();
  const t = await taskJson(stepId);
  expect(t.status, 'шаг не закрылся').not.toBe('done');
  expect(t.outcome ?? null).toBeNull();
  await page.screenshot({ path: path.join(OUT, '05-step-refusal-1280-light.png') });

  expect(appErrors(errors), 'в консоли нет ошибок приложения').toEqual([]);
});

test('5. дефект: поведение как раньше — диалога «без проверки» нет, отказ бэка', async ({ page }) => {
  const errors = collectConsoleErrors(page);
  await openTask(page, defectId, DESKTOP, 'light', defectTitle);
  await doneButton(page).click();

  await expect(dialogTitle(page)).toHaveCount(0);
  await expect(page.getByText(/Дефект нельзя закрывать без Verification/)).toBeVisible({ timeout: 10_000 });
  const t = await taskJson(defectId);
  expect(t.status, 'дефект не закрылся').not.toBe('done');
  await page.screenshot({ path: path.join(OUT, '06-defect-refusal-1280-light.png') });

  expect(appErrors(errors), 'в консоли нет ошибок приложения').toEqual([]);
});

test('6. эпик с полными свидетельствами: закрывается обычно, без диалога и пометки', async ({ page }) => {
  const errors = collectConsoleErrors(page);
  await openTask(page, epicEvidenceId, DESKTOP, 'light', epicEvidenceTitle);
  await doneButton(page).click();

  await expect(dialogTitle(page)).toHaveCount(0);
  const t = await taskJson(epicEvidenceId);
  expect(t.status).toBe('done');
  expect(t.outcome ?? null, 'пометки нет').toBeNull();

  // Панель задач открыта: карточка закрытого эпика на экране, а бейджа на ней нет —
  // так «обычное закрытие» отличимо от закрытия без проверки
  await ensureTasksPanel(page);
  await expect(page.getByText(epicEvidenceTitle, { exact: true }).first()).toBeVisible({ timeout: 10_000 });
  await expect(page.getByText(BADGE, { exact: true })).toHaveCount(0);
  await page.screenshot({ path: path.join(OUT, '07-epic-with-evidence-closed-1280-light.png') });

  expect(appErrors(errors), 'в консоли нет ошибок приложения').toEqual([]);
});

test('7. мобила 360: диалог и бейдж в светлой и тёмной темах', async ({ page }) => {
  const errors = collectConsoleErrors(page);

  // Светлая тема: диалог — шторка снизу (ждём окончания выезда, иначе снимок ловит анимацию)
  await openTask(page, epicUncheckedId, MOBILE360, 'light', epicUncheckedTitle);
  await doneButton(page).click();
  await expect(dialogTitle(page)).toBeVisible({ timeout: 10_000 });
  await page.waitForTimeout(700);
  await page.screenshot({ path: path.join(OUT, '08-mobile-dialog-360-light.png') });
  await page.getByRole('button', { name: 'Отмена', exact: true }).click();
  await expect(dialogTitle(page)).toHaveCount(0);

  // Тёмная тема: тот же диалог, подтверждение
  await openTask(page, epicUncheckedId, MOBILE360, 'dark', epicUncheckedTitle);
  await doneButton(page).click();
  await expect(dialogTitle(page)).toBeVisible({ timeout: 10_000 });
  await page.waitForTimeout(700);
  await page.screenshot({ path: path.join(OUT, '09-mobile-dialog-360-dark.png') });
  await page.getByRole('button', { name: 'Закрыть без проверки', exact: true }).click();
  await expect(dialogTitle(page)).toHaveCount(0);
  const closed = await taskJson(epicUncheckedId);
  expect(closed.status).toBe('done');
  expect(closed.outcome).toBe('closedWithoutCheck');

  // Бейдж на карточке (TaskCard) в мобильном списке хаба «Календарь»
  await page.goto('/#/calendar');
  await expect(page.getByText(epicUncheckedTitle, { exact: true }).first()).toBeVisible({ timeout: 75_000 });
  await expect(page.getByText(BADGE, { exact: true }).first()).toBeVisible({ timeout: 15_000 });
  await page.getByText(BADGE, { exact: true }).first().scrollIntoViewIfNeeded();
  await page.waitForTimeout(300);
  await page.screenshot({ path: path.join(OUT, '10-mobile-badge-360-dark.png') });

  // Та же карточка в светлой теме — перезагрузка с init-скриптом светлой темы
  await page.addInitScript(() => {
    try { localStorage.setItem('theme-mode', 'light'); } catch { /* about:blank */ }
  });
  await page.goto('about:blank');
  await page.goto('/#/calendar');
  await expect(page.getByText(epicUncheckedTitle, { exact: true }).first()).toBeVisible({ timeout: 75_000 });
  await expect(page.getByText(BADGE, { exact: true }).first()).toBeVisible({ timeout: 15_000 });
  await expect.poll(() => page.evaluate(() => document.documentElement.dataset.theme)).toBe('light');
  await page.getByText(BADGE, { exact: true }).first().scrollIntoViewIfNeeded();
  await page.waitForTimeout(300);
  await page.screenshot({ path: path.join(OUT, '11-mobile-badge-360-light.png') });

  expect(appErrors(errors), 'в консоли нет ошибок приложения').toEqual([]);
});
