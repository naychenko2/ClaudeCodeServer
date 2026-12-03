import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import { api, login, seed, type Api } from './helpers';

// Ф3 · подтверждение переименования в чате — живой гейт на стенде по
// docs/mockups/chat-header-2026-12/feature (Д4, правило 3).
// Проверяет: штатное «Переименовать» ключевого чата объясняет «Изменится имя фичи и её
// ключевого чата» и заканчивается кнопкой «Переименовать фичу» (одна команда Б1); тот же
// диалог из карточки списка; отмена = 0 изменений; 409 feature_title_conflict = видимый
// отказ, диалог открыт, имена прежние; Ф3-Д: отказ живёт только в открытом диалоге —
// «409 → „Отмена“ → открыть снова» и поздний ответ после смены чата A→B→A не показывают
// [data-testid="chat-rename-error"] в новом диалоге; обычный чат = прежняя inline-правка;
// штатная правка эпика (TaskEditForm) обновляет заголовок ключевого чата и ссылки чатов-шагов
// через индекс, после перезагрузки имя сохраняется; имена чатов шагов не меняются; на 390 —
// диалог и тач-цель подтверждения ≥40, Escape закрывает.
// Стенд: PLAYWRIGHT_BASE_URL (docs/operations/qa-stand.md). Запуск:
//   run_tests kind=playwright target=frontend/e2e/qa files=["frontend/e2e/qa/chat-header-v5-rename.qa.spec.ts"]

const PREFIX = 'qa-f3ren-';

test.describe.configure({ mode: 'serial' });

let request: APIRequestContext;
let token: string;
let client: Api;
let seeded: ReturnType<typeof seed>;
let projectId = '';
// Ключевой чат: старт фичи из чата с Coordinator-персоной (pair start → keyChat source='start')
let keyChatId = '';
let keyFeatureId = '';
let keyFeatureTitle = '';
let keyChatName = '';
let coordinatorId = '';
// Чат шага (исполнитель): своё имя + тихая ссылка на фичу в мете — проверка ссылок
let stepFeatureId = '';
let stepChatId = '';
let stepChatName = '';

test.beforeAll(async ({ playwright, baseURL }) => {
  request = await playwright.request.newContext({ baseURL });
  token = await login(request);
  client = api(request, token);
  seeded = seed(client);

  const stamp = Date.now();
  const project = await seeded.project(`${PREFIX}p-${stamp}`, `/tmp/${PREFIX}${stamp}`);
  projectId = project.id;

  const coord = await client.post<{ id: string }>('/api/personas', {
    name: `${PREFIX}координатор`, specialty: 'coordinator', scope: 'project', projectId,
  });
  coordinatorId = coord.id;
  keyChatName = `${PREFIX}ключевой`;
  const kc = await client.post<{ id: string }>(`/api/projects/${projectId}/sessions`, {
    name: keyChatName, personaId: coordinatorId,
  });
  keyChatId = kc.id;
  keyFeatureTitle = `${PREFIX}имя эпика ${stamp}`;
  const r = await request.post('/api/tasks/start-feature', {
    headers: { Authorization: `Bearer ${token}`, 'X-Caller-Session-Id': keyChatId },
    data: { projectId, title: keyFeatureTitle },
  });
  expect(r.ok(), `start-feature из чата с Coordinator должен пройти (${r.status()} ${await r.text()})`).toBeTruthy();
  keyFeatureId = (await r.json()).featureId as string;

  // Привязка подтверждена данными: индекс отдаёт keyChat на этом чате (тот же корень,
  // что у диалога: expectedTitle берётся из keyChat.title)
  const idx = await client.get<{ features: { featureId: string; keyChat?: { chatId: string; title: string } }[] }>(
    `/api/tasks/features/index?projectId=${projectId}`);
  const row = idx.features.find(f => f.featureId === keyFeatureId);
  expect(row?.keyChat?.chatId, 'бэк не дал keyChat на чат старта').toBe(keyChatId);
  expect(row?.keyChat?.title).toBe(keyFeatureTitle);

  // Чат шага: фича + шаг + подтверждённый маршрут + запуск (linkedSessionId → member executor)
  const sf = await client.post<{ id: string }>(`/api/projects/${projectId}/tasks`, {
    title: `${PREFIX}фича шага`, role: 'feature',
  });
  stepFeatureId = sf.id;
  const step = await client.post<{ id: string }>(`/api/projects/${projectId}/tasks`, {
    title: `${PREFIX}шаг S1`, role: 'step', featureId: stepFeatureId, stepRef: 'S1', assignee: 'claude',
  });
  stepChatName = `${PREFIX}шаг S1`;
  await client.post(`/api/tasks/${stepFeatureId}/workflow/confirm`, { templateId: 'builtin-full-cycle' });
  const started = await client.post<{ linkedSessionId?: string }>(`/api/tasks/${step.id}/execute`, {});
  stepChatId = started?.linkedSessionId ?? '';
  expect(stepChatId, 'исполнитель не создал связанный чат').not.toBe('');
});

test.afterAll(async () => {
  try { await client?.del(`/api/chats/${stepChatId}`); } catch { /* best-effort */ }
  try { await client?.del(`/api/chats/${keyChatId}`); } catch { /* best-effort */ }
  try { await client?.del(`/api/personas/${coordinatorId}`); } catch { /* best-effort */ }
  await seeded?.cleanup();
  await request?.dispose();
});

async function openChat(page: Page, chatId: string, width: number) {
  await page.setViewportSize({ width, height: 900 });
  await page.context().addInitScript(tk => localStorage.setItem('cc_token', tk as string), token);
  await page.goto(`/#/project/${projectId}/chat/${chatId}`);
  await page.locator('[data-testid="chat-title"]').waitFor({ state: 'visible', timeout: 60_000 });
}

// Диалог из шапки: «⋯» → «Переименовать» (rename по умолчанию в меню, не в ряду)
async function openRenameFromHeader(page: Page) {
  await page.getByRole('button', { name: 'Ещё действия' }).click();
  await page.getByText('Переименовать', { exact: true }).first().click();
}
const dialogTitle = (page: Page) => page.getByRole('heading', { name: 'Переименовать фичу' });
const dialogField = (page: Page) => page.locator('input[title="Название фичи"]');
const confirmBtn = (page: Page) => page.getByRole('button', { name: 'Переименовать фичу' });

test('ключевой чат: «Переименовать» объясняет изменение фичи и меняет её одной командой', async ({ page }) => {
  await openChat(page, keyChatId, 1280);
  // заголовок ключевого чата — имя эпика (Ф2) — исходное состояние
  await expect(page.locator('[data-testid="chat-title"]')).toContainText(keyFeatureTitle);

  await openRenameFromHeader(page);
  await expect(dialogTitle(page), 'диалог не назван переименованием фичи').toBeVisible();
  await expect(page.getByText('Изменится имя фичи и её ключевого чата.'), 'пояснения о фиче и ключевом чате нет').toBeVisible();
  await expect(dialogField(page), 'поле открыто не текущим именем фичи').toHaveValue(keyFeatureTitle);
  await expect(confirmBtn(page), 'кнопки «Переименовать фичу» нет').toBeVisible();

  const next = `${keyFeatureTitle} v2`;
  await dialogField(page).fill(next);
  await confirmBtn(page).click();
  // успех: диалог закрыт; заголовок обновляется через индекс (task_changed → перезапрос)
  await expect(dialogTitle(page)).toHaveCount(0);
  await expect(page.locator('[data-testid="chat-title"]'), 'заголовок не показал новое имя').toContainText(next, { timeout: 15_000 });
  keyFeatureTitle = next;

  // имена чатов шагов не меняются: чат шага остаётся своим именем, ссылка — на новое имя фичи
  await openChat(page, stepChatId, 1280);
  await expect(page.locator('[data-testid="chat-title"]')).toContainText(stepChatName);
  await expect(page.locator('[data-testid="feature-chat-link-name"]'), 'ссылка не обновилась до нового имени').toContainText(next, { timeout: 15_000 });

  const epic = await client.get<{ title: string }>(`/api/tasks/${keyFeatureId}`);
  expect(epic.title, 'изменился не один эпик').toBe(next);
});

test('тот же диалог из карточки списка; отмена — 0 запросов, имя прежнее', async ({ page }) => {
  await openChat(page, stepChatId, 1280); // любой чат проекта: список слева, карточка ключевого подписана своим именем чата
  const keyCard = page.getByText(keyChatName, { exact: true }).first();
  await keyCard.hover();
  await page.getByTitle('Действия с чатом').first().click();
  await page.getByText('Переименовать', { exact: true }).first().click();
  await expect(dialogTitle(page), 'из карточки открылся не тот диалог').toBeVisible();
  await expect(page.getByText('Изменится имя фичи и её ключевого чата.'), 'пояснения нет').toBeVisible();
  await expect(confirmBtn(page), 'кнопки «Переименовать фичу» нет').toBeVisible();
  await dialogField(page).fill(`${keyFeatureTitle} x`);
  await page.getByRole('button', { name: 'Отмена' }).click();
  await expect(dialogTitle(page)).toHaveCount(0);
  const epic = await client.get<{ title: string }>(`/api/tasks/${keyFeatureId}`);
  expect(epic.title, 'отмена изменила эпик').toBe(keyFeatureTitle);
});

test('409 feature_title_conflict: видимый отказ, диалог открыт, имена прежние', async ({ page }) => {
  await openChat(page, keyChatId, 1280);
  await openRenameFromHeader(page);
  // имя эпика меняется из другой точки, пока диалог открыт: expectedTitle устаревает
  await client.put(`/api/tasks/${keyFeatureId}`, { title: `${keyFeatureTitle} concurrent` });
  const before = keyFeatureTitle;
  keyFeatureTitle = `${keyFeatureTitle} concurrent`;
  await dialogField(page).fill(`${before} raced`);
  await confirmBtn(page).click();
  await expect(page.locator('[data-testid="chat-rename-error"]'), 'отказа 409 нет').toContainText('Название фичи уже изменилось', { timeout: 10_000 });
  await expect(dialogTitle(page), 'диалог закрылся как успех').toBeVisible();
  await expect(page.locator('[data-testid="chat-title"]')).toContainText(keyFeatureTitle);
});

// Ф3-Д: «отказ видим, пока диалог открыт; новый диалог чист» — живой случай на стенде
test('Ф3-Д · 409 → «Отмена» → открыть снова: чистого диалога старый отказ не касается', async ({ page }) => {
  await openChat(page, keyChatId, 1280);
  await openRenameFromHeader(page);
  // имя эпика меняется из другой точки, пока диалог открыт: expectedTitle устаревает
  await client.put(`/api/tasks/${keyFeatureId}`, { title: `${keyFeatureTitle} raced2` });
  const before = keyFeatureTitle;
  keyFeatureTitle = `${keyFeatureTitle} raced2`;
  await dialogField(page).fill(`${before} retry`);
  await confirmBtn(page).click();
  await expect(page.locator('[data-testid="chat-rename-error"]'), 'отказа 409 нет').toContainText('Название фичи уже изменилось', { timeout: 10_000 });
  await page.getByRole('button', { name: 'Отмена' }).click();
  await expect(dialogTitle(page)).toHaveCount(0);
  // Новый диалог — чистый: отказ принадлежал закрытому
  await openRenameFromHeader(page);
  await expect(dialogTitle(page), 'диалог не открылся снова').toBeVisible();
  await expect(page.locator('[data-testid="chat-rename-error"]'), 'старый отказ в новом диалоге').toHaveCount(0);
  await page.getByRole('button', { name: 'Отмена' }).click();
  const epic = await client.get<{ title: string }>(`/api/tasks/${keyFeatureId}`);
  expect(epic.title, 'закрытый диалог изменил эпик').toBe(keyFeatureTitle);
});

test('Ф3-Д · поздний ответ после смены чата A→B→A: возврат — без оставленного отказа', async ({ page }) => {
  await openChat(page, keyChatId, 1280); // A
  await openRenameFromHeader(page);
  await client.put(`/api/tasks/${keyFeatureId}`, { title: `${keyFeatureTitle} raced3` });
  keyFeatureTitle = `${keyFeatureTitle} raced3`;
  await dialogField(page).fill(`${keyFeatureTitle} late`);
  await confirmBtn(page).click();
  // Смена чата до ответа (A→B→A): диалог закрыт сменой, заказ оставлен
  await page.getByText(stepChatName, { exact: true }).first().click();
  await expect(page.locator('[data-testid="chat-title"]')).toContainText(stepChatName);
  await page.getByText(keyChatName, { exact: true }).first().click();
  await expect(page.locator('[data-testid="chat-title"]')).toContainText(keyFeatureTitle, { timeout: 15_000 });
  // Поздний ответ прежнего заказа не льётся на новый диалог: открыть — чисто
  await openRenameFromHeader(page);
  await expect(dialogTitle(page), 'диалог не открылся').toBeVisible();
  await expect(page.locator('[data-testid="chat-rename-error"]'), 'поздний отказ показался в новом диалоге').toHaveCount(0);
  await page.getByRole('button', { name: 'Отмена' }).click();
});

test('обычный чат: прежняя inline-правка, диалога фичи нет', async ({ page }) => {
  await openChat(page, stepChatId, 1280);
  const card = page.getByText(stepChatName, { exact: true }).first();
  await card.hover();
  await page.getByTitle('Действия с чатом').first().click();
  await page.getByText('Переименовать', { exact: true }).first().click();
  await expect(page.locator('input[aria-label="Название чата"]'), 'inline-правка не открылась').toBeVisible();
  await expect(dialogTitle(page), 'для обычного чата открылся диалог фичи').toHaveCount(0);
  await page.locator('input[aria-label="Название чата"]').fill(`${stepChatName} v2`);
  stepChatName = `${stepChatName} v2`;
  await page.keyboard.press('Enter');
  await expect(card).toBeVisible({ timeout: 10_000 });
});

test('штатная правка эпика обновляет заголовок ключевого чата и ссылки; после перезагрузки имя сохраняется', async ({ page }) => {
  // штатный редактор эпика: карточка задачи → «Изменить» (TaskEditForm, без переработки)
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.context().addInitScript(tk => localStorage.setItem('cc_token', tk as string), token);
  await page.goto(`/#/project/${projectId}/task/${keyFeatureId}`);
  await page.getByRole('button', { name: 'Изменить' }).click();
  const titleInput = page.locator('input[placeholder="Что нужно сделать?"]');
  await titleInput.waitFor({ state: 'visible' });
  const next = `${keyFeatureTitle} via-editor`;
  await titleInput.fill(next);
  await page.getByRole('button', { name: 'Готово' }).click();

  await openChat(page, keyChatId, 1280);
  await expect(page.locator('[data-testid="chat-title"]'), 'заголовок не обновился по индексу').toContainText(next, { timeout: 15_000 });
  await openChat(page, stepChatId, 1280);
  await expect(page.locator('[data-testid="feature-chat-link-name"]'), 'ссылка не обновилась').toContainText(next, { timeout: 15_000 });

  // после перезагрузки имя — из индекса (бэка), не из локального состояния
  await page.reload();
  await page.locator('[data-testid="chat-title"]').waitFor({ state: 'visible', timeout: 60_000 });
  await expect(page.locator('[data-testid="feature-chat-link-name"]')).toContainText(next, { timeout: 15_000 });
  keyFeatureTitle = next;
});

test('телефон 390: подтверждение из шапки, тач-цель ≥40, Escape закрывает', async ({ page }) => {
  await openChat(page, keyChatId, 390);
  await openRenameFromHeader(page);
  await expect(dialogTitle(page), 'на 390 диалога нет').toBeVisible();
  const box = await confirmBtn(page).boundingBox();
  expect(box, 'кнопки подтверждения нет').not.toBeNull();
  expect(box!.height, `тач-цель подтверждения ${box!.height} < 40`).toBeGreaterThanOrEqual(40);
  await page.keyboard.press('Escape');
  await expect(dialogTitle(page), 'Escape не закрыл диалог').toHaveCount(0);
  const epic = await client.get<{ title: string }>(`/api/tasks/${keyFeatureId}`);
  expect(epic.title, 'закрытыйEscape диалог изменил эпик').toBe(keyFeatureTitle);
});
