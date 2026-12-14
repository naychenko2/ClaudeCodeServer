import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import { mkdirSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { api, login, type Api } from './helpers';

// Вера · приёмка мобильного интерфейса на едином кандидате 32e7d2056 (задача 181ab589).
// Блоки 1–3: общая шторка панелей, задачи и доска, заметки в шторке.
// Мир засевается через REST; снимки — в .cc-attachments/qa-m2-final.

const HERE = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.resolve(HERE, '../../../.cc-attachments/qa-m2-final');
const PREFIX = 'qa-m2f-';
const THEMES = ['light', 'dark'] as const;
const WIDTHS = [360, 390] as const;

let request: APIRequestContext;
let token: string;
let client: Api;
let projectId = '';
let emptyProjectId = '';
let chatId = '';
let personalId = '';
let taskTodoId = '';
let noteTitle = '';

const shot = async (page: Page, name: string) => {
  await page.screenshot({ path: path.join(OUT, `${name}.png`), fullPage: false });
};

async function setTheme(page: Page, theme: 'light' | 'dark') {
  await page.evaluate(t => {
    localStorage.setItem('theme-mode', t);
    document.documentElement.dataset.theme = t;
  }, theme);
  await page.waitForTimeout(150);
}

const visibleButton = (page: Page, name: string) =>
  page.getByRole('button', { name, exact: true }).filter({ visible: true }).first();

async function openSheet(page: Page) {
  await visibleButton(page, 'Панели').click();
  await expect(page.getByRole('dialog'), 'шторка открыта').toBeVisible({ timeout: 10_000 });
}

async function closeSheet(page: Page) {
  for (let i = 0; i < 4; i++) {
    if (!(await page.locator('.cc-overlay').count())) return;
    const close = page.getByRole('dialog').locator('button[aria-label="Закрыть"]').first();
    if (await close.count()) await close.click({ force: true }).catch(() => {});
    await page.waitForTimeout(120);
    if (await page.locator('.cc-overlay').count()) await page.keyboard.press('Escape');
    await page.waitForTimeout(120);
  }
  await expect(page.locator('.cc-overlay'), 'слой шторки снят').toHaveCount(0);
}

// Строки каталога «Все панели»: заголовки пунктов (текст строки без «на рельсе»)
async function catalogTitles(page: Page): Promise<string[]> {
  const dialog = page.getByRole('dialog');
  await visibleButton(page, 'Все панели').click();
  await expect(dialog.getByText('Все панели').first()).toBeVisible();
  await page.waitForTimeout(400);
  const texts = await dialog.locator('[role="button"]').evaluateAll(nodes =>
    nodes.filter(n => (n as HTMLElement).offsetParent !== null)
      .map(n => ((n as HTMLElement).innerText || n.getAttribute('aria-label') || '').split('\n')[0].trim())
      .filter(t => t && !t.startsWith('Все панели')),
  );
  return texts;
}

test.beforeAll(async ({ playwright, baseURL }) => {
  mkdirSync(OUT, { recursive: true });
  request = await playwright.request.newContext({ baseURL });
  token = await login(request);
  client = api(request, token);
  const stamp = Date.now();
  const root = `/tmp/${PREFIX}p-${stamp}`;
  const p = await client.post<any>('/api/projects', { name: `${PREFIX}проект-${stamp}`, rootPath: root, createDirectory: true });
  projectId = p.id;
  mkdirSync(path.join(root, 'docs'), { recursive: true });
  writeFileSync(path.join(root, 'readme.md'), '# Проект QA\n\nФайл для экрана и возврата.\n');
  writeFileSync(path.join(root, 'docs', 'notes.md'), 'Заметка файла\n');
  const ep = await client.post<any>('/api/projects', { name: `${PREFIX}пустой-${stamp}`, rootPath: `/tmp/${PREFIX}e-${stamp}`, createDirectory: true });
  emptyProjectId = ep.id;

  const c = await client.post<any>(`/api/projects/${projectId}/sessions`, { name: `${PREFIX}чат-${stamp}` });
  chatId = c.id;
  const pc = await client.post<any>('/api/chats', { name: `${PREFIX}личный-${stamp}` });
  personalId = pc.id;

  const t1 = await client.post<any>(`/api/projects/${projectId}/tasks`, { title: `${PREFIX}задача-туду-${stamp}`, status: 'todo' });
  taskTodoId = t1.id;
  await client.post<any>(`/api/projects/${projectId}/tasks`, { title: `${PREFIX}задача-готово-${stamp}`, status: 'done' });

  noteTitle = `${PREFIX}заметка-${stamp}`;
  await client.post('/api/notes', { title: noteTitle, content: '# Заметка QA\n\nТекст для проверки панели.', source: projectId });
});

test.afterAll(async () => {
  await client?.del(`/api/chats/${personalId}`).catch(() => {});
  await client?.del(`/api/projects/${emptyProjectId}`).catch(() => {});
  await client?.del(`/api/projects/${projectId}`).catch(() => {});
  await request?.dispose();
});

test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

test.beforeEach(async ({ context }) => {
  await context.addInitScript(tk => localStorage.setItem('cc_token', tk as string), token);
});

// ── Блок 1. Общая шторка ─────────────────────────────────────────────────────
test('1а. Проектный чат: одна шапка, один слой, рельса и каталог на 360/390 в обеих темах', async ({ page }) => {
  test.setTimeout(180_000);
  const problems: string[] = [];
  for (const theme of THEMES) {
    for (const width of WIDTHS) {
      const at = `${theme}/${width}`;
      await page.setViewportSize({ width, height: 844 });
      await page.goto(`/#/project/${projectId}/chat/${chatId}`);
      await expect(page.locator('[data-testid="chat-panel"]')).toBeVisible({ timeout: 20_000 });
      await setTheme(page, theme);
      // Клавиатурный путь: фокус на вызывающей кнопке до открытия — шторка обязана его вернуть
      await visibleButton(page, 'Панели').focus();
      await openSheet(page);
      const dialog = page.getByRole('dialog');
      if (await page.locator('.cc-overlay').count() !== 1) problems.push(`${at}: слоёв шторки ${await page.locator('.cc-overlay').count()}`);
      if (await page.locator('[data-testid="sheet-header"]').count() !== 1) problems.push(`${at}: шапок шторки ${await page.locator('[data-testid="sheet-header"]').count()}`);
      for (const name of ['Файлы', 'Задачи', 'Изменения', 'Контекст', 'Все панели']) {
        if (await dialog.locator(`button[aria-label="${name}"]`).count() !== 1) problems.push(`${at}: на рельсе нет «${name}»`);
      }
      const close = dialog.locator('button[aria-label="Закрыть"]').first();
      const cb = await close.boundingBox();
      if (!cb || cb.width < 39.5 || cb.height < 39.5) problems.push(`${at}: крестик ${cb ? `${cb.width}x${cb.height}` : 'нет'}`);
      await shot(page, `sheet-project-${theme}-${width}`);

      // Каталог — один раз на теме (состав не зависит от ширины, но проверяем обе)
      const titles = await catalogTitles(page);
      for (const need of ['План', 'Агенты', 'Персона', 'Контекст', 'Файлы', 'Изменения', 'Задачи', 'Документация', 'История решений', 'Знания', 'Заметки', 'Граф', 'Команда']) {
        if (!titles.includes(need)) problems.push(`${at}: в каталоге нет «${need}» (есть: ${titles.join(', ')})`);
      }
      await shot(page, `sheet-project-all-${theme}-${width}`);
      await closeSheet(page);
      await page.waitForTimeout(300);

      // Возврат фокуса: после закрытия фокус на вызывающей кнопке «Панели»
      const focusLabel = await page.evaluate(() => document.activeElement?.getAttribute('aria-label') ?? '');
      if (focusLabel !== 'Панели') problems.push(`${at}: фокус после закрытия на «${focusLabel}»`);
    }
  }
  expect(problems).toEqual([]);
});

test('1б. Личный чат: личный набор, «Звук из Личного» без двойной шапки', async ({ page }) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/#/chats');
  const row = page.locator('[role="button"]').filter({ hasText: `${PREFIX}личный` }).first();
  await expect(row, 'личный чат в хабе').toBeVisible({ timeout: 20_000 });
  await row.click();
  await expect(page.locator('[data-testid="chat-panel"]')).toBeVisible({ timeout: 20_000 });
  await setTheme(page, 'light');
  await openSheet(page);
  const titles = await catalogTitles(page);
  for (const need of ['Контекст', 'План', 'Агенты', 'Персона', 'Файлы', 'Звук из Личного']) {
    expect(titles, `в личном наборе есть «${need}»`).toContain(need);
  }
  expect(titles, 'в личном нет проектных «Задачи»/«Изменения»').not.toContain('Задачи');
  expect(titles).not.toContain('Изменения');
  await shot(page, 'sheet-personal-all-390');

  await page.getByRole('dialog').locator('[role="button"]').filter({ hasText: 'Звук из Личного' }).first().click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByText('Звук из Личного').first(), 'шапка панели «Звук из Личного»').toBeVisible({ timeout: 10_000 });
  expect(await page.locator('[data-testid="sheet-header"]').count(), 'ровно одна шапка').toBe(1);
  const headerText = await page.locator('[data-testid="sheet-header"]').first().innerText();
  expect(headerText, 'шапка называет панель').toContain('Звук из Личного');
  await shot(page, 'sheet-personal-sound-390');
  await closeSheet(page);
});

test('1в. Состояния шторки: пусто, загрузка, ошибка; счётчик задач', async ({ page }) => {
  test.setTimeout(120_000);
  const errors: string[] = [];
  await page.setViewportSize({ width: 390, height: 844 });
  // Пустой проект: панель «Заметки» — пустое состояние (в корне файлов есть виртуальная
  // папка «Заметки», поэтому FilesRootEmptyState там не наступает)
  await page.goto(`/#/project/${emptyProjectId}`);
  await expect(visibleButton(page, 'Панели')).toBeVisible({ timeout: 20_000 });
  await openSheet(page);
  await visibleButton(page, 'Все панели').click();
  await page.getByRole('dialog').locator('[role="button"]').filter({ hasText: 'Заметки' }).first().click();
  await expect(page.getByRole('dialog').getByText(/Пока нет заметок|Заметок пока нет/).first(), 'пустое состояние заметок').toBeVisible({ timeout: 10_000 });
  await shot(page, 'sheet-empty-notes-390');
  await closeSheet(page);

  // Счётчик задач на рельсе: 1 незакрытая (done не считается)
  await page.goto(`/#/project/${projectId}/chat/${chatId}`);
  await expect(page.locator('[data-testid="chat-panel"]')).toBeVisible({ timeout: 20_000 });
  await openSheet(page);
  const tasksBtn = page.getByRole('dialog').getByRole('button', { name: 'Задачи', exact: true });
  const badge = tasksBtn.locator('..').getByText('1', { exact: true });
  await expect(badge, 'счётчик задач = 1 (закрытая не считается)').toBeVisible({ timeout: 10_000 });
  await shot(page, 'sheet-counter-tasks-390');

  // Ошибка: 500 файловой группы — причина видна, а не тишина.
  // Перезагрузка обязательна: уже отрисованный кэш папки панель намеренно не сносит
  // (ошибка показывается только для ещё не загруженной папки)
  await closeSheet(page);
  await page.route(`**/api/projects/${projectId}/files**`, r => r.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"qa-fail"}' }));
  await page.reload();
  await expect(page.locator('[data-testid="chat-panel"]')).toBeVisible({ timeout: 20_000 });
  await openSheet(page);
  await expect(page.getByRole('dialog').getByText(/Не удалось|Нет связи/i).first(), 'ошибка панели видна').toBeVisible({ timeout: 10_000 });
  await shot(page, 'sheet-error-files-390');
  await closeSheet(page);
  await page.unroute(`**/api/projects/${projectId}/files**`);

  // Загрузка: задержанный ответ — скелет строк
  await page.route(`**/api/projects/${projectId}/files**`, async r => {
    await new Promise(res => setTimeout(res, 2500));
    await r.continue().catch(() => {});
  });
  await page.reload();
  await expect(page.locator('[data-testid="chat-panel"]')).toBeVisible({ timeout: 20_000 });
  await openSheet(page);
  const loadingSeen = await page.getByRole('dialog').locator('[aria-label="Загрузка"]').first().isVisible().catch(() => false);
  await shot(page, 'sheet-loading-files-390');
  if (!loadingSeen) errors.push('скелет загрузки панели не пойман');
  await page.waitForTimeout(2800);
  await page.unroute(`**/api/projects/${projectId}/files**`);
  await closeSheet(page);
  expect(errors, 'скелет загрузки').toEqual([]);
});


// ── Блок 2. Задачи и доска ──────────────────────────────────────────────────
async function openProjectTasks(page: Page) {
  await page.goto(`/#/project/${projectId}`);
  const seg = page.locator('button[aria-label="Задачи"][aria-pressed]').first();
  await expect(seg, 'сегмент «Задачи» в шапке проекта').toBeVisible({ timeout: 20_000 });
  await seg.click();
  await expect(page.getByRole('button', { name: 'Доска', exact: true }), 'сегменты «Список · Доска»').toBeVisible({ timeout: 10_000 });
}

test('2а. Доска на телефоне: одна колонка, чипы, карточка; перенос через шторку «Переместить в…»', async ({ page }) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 390, height: 844 });
  await openProjectTasks(page);
  await page.getByRole('button', { name: 'Доска', exact: true }).click();
  await expect(page.locator('[data-testid="move-column-list"]'), 'шторка не открыта заранее').toHaveCount(0);

  // Одна колонка за раз + чипы со счётчиками
  const chips = page.getByRole('button', { name: /К выполнению|В работе|Готово/ });
  await expect(chips.first(), 'чипы колонок').toBeVisible({ timeout: 10_000 });
  const chipTexts = await chips.evaluateAll(ns => ns.map(n => (n as HTMLElement).innerText.replace(/\s+/g, ' ').trim()));
  expect(chipTexts.join(' '), 'чипы колонок со счётчиками').toMatch(/К выполнению/);
  await shot(page, 'tasks-board-chips-390');
  // Карточка незакрытой задачи видна в колонке «К выполнению»
  await expect(page.getByText(`${PREFIX}задача-туду`, { exact: false }).first(), 'карточка задачи в колонке').toBeVisible({ timeout: 10_000 });

  // Карточка → экран задачи → строка «Колонка» → шторка переноса
  await page.getByText(`${PREFIX}задача-туду`, { exact: false }).first().click();
  await expect(page.getByRole('button', { name: 'Изменить', exact: true }), 'экран задачи открыт').toBeVisible({ timeout: 10_000 });
  await page.getByRole('button').filter({ hasText: 'Колонка' }).first().click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByText('Переместить в…').first(), 'шторка «Переместить в…»').toBeVisible({ timeout: 10_000 });
  await shot(page, 'tasks-move-sheet-390');
  await dialog.getByRole('radio', { name: /В работе/ }).click();
  await expect(page.locator('[data-testid="toast"]').filter({ hasText: 'Перенесено' }).first(), 'тост переноса').toBeVisible({ timeout: 10_000 });

  const fresh = await client.get<any>(`/api/tasks/${taskTodoId}`);
  expect(fresh.columnId, 'колонка на сервере').toBe('inProgress');
  expect(fresh.status, 'статус на сервере').toBe('inProgress');
  await page.waitForTimeout(600);
  await shot(page, 'tasks-after-move-390');

  // Перезагрузка: перенос держится, карточка в «В работе»
  await page.reload();
  await page.waitForTimeout(1500);
  const boardBtn = page.getByRole('button', { name: 'Доска', exact: true });
  if (await boardBtn.count()) await boardBtn.click();
  await page.getByRole('button', { name: /В работе/ }).first().click();
  await expect(page.getByText(`${PREFIX}задача-туду`, { exact: false }).first(), 'карточка после перезагрузки в новой колонке').toBeVisible({ timeout: 10_000 });
});

test('2б. Гонка «правка в полёте → удаление»: удалённая карточка не воскресает', async ({ page }) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 390, height: 844 });
  await openProjectTasks(page);
  const card = page.getByText(`${PREFIX}задача-туду`, { exact: false }).first();
  await page.getByRole('button', { name: 'Список', exact: true }).click();
  await expect(card, 'задача в списке').toBeVisible({ timeout: 10_000 });
  await card.click();
  await expect(page.getByRole('button', { name: 'Изменить', exact: true })).toBeVisible({ timeout: 10_000 });
  await page.getByRole('button', { name: 'Изменить', exact: true }).click();

  // Заголовок правим в форме (первое поле ввода формы)
  const titleInput = page.getByPlaceholder('Что нужно сделать?').first();
  await titleInput.fill(`${PREFIX}задача-туду-${Date.now()}-правка`);

  // PATCH задачи задерживаем: правка «в полёте»
  await page.route(`**/api/tasks/${taskTodoId}`, async r => {
    if (r.request().method() === 'PATCH' || r.request().method() === 'PUT') {
      await new Promise(res => setTimeout(res, 3000));
    }
    await r.continue();
  });
  await page.getByRole('button', { name: 'Готово', exact: true }).click();
  await page.waitForTimeout(200);

  // Пока правка в полёте — удаляем задачу через UI (корзина в форме + подтверждение)
  const trash = page.getByRole('button', { name: 'Удалить задачу' }).first();
  await trash.click({ force: true });
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByText('Удалить задачу?').first(), 'подтверждение удаления').toBeVisible({ timeout: 10_000 });
  await dialog.getByRole('button', { name: 'Удалить', exact: true }).click();

  await page.waitForTimeout(4200); // поздний ответ правки приходит после удаления
  const gone = await request.get(`/api/tasks/${taskTodoId}`, { headers: { Authorization: `Bearer ${token}` } });
  expect(gone.status(), 'задача удалена на сервере').toBe(404);
  // Список не воскрешает карточку
  await page.waitForTimeout(500);
  await page.goto(`/#/project/${projectId}`);
  await page.locator('button[aria-label="Задачи"][aria-pressed]').first().click();
  await page.getByRole('button', { name: 'Список', exact: true }).click();
  await expect(page.getByText(`${PREFIX}задача-туду`, { exact: false }), 'карточка не воскресла').toHaveCount(0, { timeout: 10_000 });
  await page.unroute(`**/api/tasks/${taskTodoId}`);
});

test('2в. Отказ удаления не морозит карточку: задача жива, повтор доступен', async ({ page }) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 390, height: 844 });
  // Своя задача: список «Готово» может быть свёрнут окном, а нам нужна видимая строка
  const own = await client.post<any>(`/api/projects/${projectId}/tasks`, { title: `${PREFIX}задача-удаление-${Date.now()}`, status: 'todo' });
  await openProjectTasks(page);
  await page.getByRole('button', { name: 'Список', exact: true }).click();
  await page.getByText(own.title, { exact: false }).first().click();
  await expect(page.getByRole('button', { name: 'Изменить', exact: true })).toBeVisible({ timeout: 10_000 });
  await page.getByRole('button', { name: 'Изменить', exact: true }).click();

  await page.route(`**/api/tasks/${own.id}`, async r => {
    if (r.request().method() === 'DELETE') {
      await r.abort('failed');
      return;
    }
    await r.continue();
  });
  await page.getByRole('button', { name: 'Удалить задачу' }).first().click({ force: true });
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByText('Удалить задачу?').first()).toBeVisible({ timeout: 10_000 });
  await dialog.getByRole('button', { name: 'Удалить', exact: true }).click();
  // Отказ: причина видна, кнопка подтверждения не зависла в загрузке
  await expect(page.locator('[data-testid="toast"]').first(), 'тост отказа').toBeVisible({ timeout: 10_000 });
  await page.unroute(`**/api/tasks/${own.id}`);
  const alive = await client.get<any>(`/api/tasks/${own.id}`);
  expect(alive.id, 'задача не удалена').toBe(own.id);
  await client.del(`/api/tasks/${own.id}`);
  await shot(page, 'tasks-delete-failed-390');
});

// ── Блок 3. Заметки в шторке ────────────────────────────────────────────────
test('3. Заметки: панель в шторке, открытие заметки, A→B→A без баннера, удаление', async ({ page }) => {
  test.setTimeout(180_000);
  await page.setViewportSize({ width: 390, height: 844 });
  const second = `${PREFIX}заметка-B-${Date.now()}`;
  await client.post('/api/notes', { title: second, content: '# Вторая\n\nТекст второй заметки.', source: projectId });

  await page.goto(`/#/project/${projectId}/chat/${chatId}`);
  await expect(page.locator('[data-testid="chat-panel"]')).toBeVisible({ timeout: 20_000 });
  await openSheet(page);
  await visibleButton(page, 'Все панели').click();
  await page.getByRole('dialog').locator('[role="button"]').filter({ hasText: 'Заметки' }).first().click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByText(noteTitle).first(), 'заметка в панели').toBeVisible({ timeout: 10_000 });
  await shot(page, 'notes-sheet-390');

  const openNote = async (title: string) => {
    if (!(await page.locator('.cc-overlay').count())) {
      await openSheet(page);
      await visibleButton(page, 'Все панели').click();
      await page.getByRole('dialog').locator('[role="button"]').filter({ hasText: 'Заметки' }).first().click();
    }
    await page.getByRole('dialog').getByText(title, { exact: false }).first().click();
    await expect(page.getByText('Текст для проверки панели.', { exact: false }).or(page.getByText('Текст второй заметки.')), 'заметка открылась в центре').toBeVisible({ timeout: 10_000 });
    // Шторка закрыта — «окна в окне» нет
    expect(await page.locator('.cc-overlay').count(), 'шторка закрыта при открытии заметки').toBe(0);
    await page.waitForTimeout(400);
    expect(await page.locator('[data-testid="toast"]').filter({ hasText: /Не удалось|баннер/i }).count(), 'баннера отказа над успехом нет').toBe(0);
  };

  await openNote(noteTitle);
  await shot(page, 'notes-opened-390');
  await page.goBack(); // вернуть шторку (М-1)
  await expect(page.getByRole('dialog'), 'назад вернул шторку на «Заметки»').toBeVisible({ timeout: 10_000 });
  await openNote(second);
  await page.goBack();
  await expect(page.getByRole('dialog')).toBeVisible({ timeout: 10_000 });
  await openNote(noteTitle); // A→B→A

  // Удаление заметки из панели: контекстное меню строки → «Удалить» → подтверждение
  await page.goBack();
  await expect(page.getByRole('dialog')).toBeVisible({ timeout: 10_000 });
  const row = page.getByRole('dialog').getByText(noteTitle, { exact: false }).first();
  await row.click({ button: 'right' });
  await page.getByText('Удалить', { exact: true }).last().click();
  const del = page.getByRole('dialog').filter({ hasText: 'Удалить заметку?' });
  await expect(del, 'подтверждение удаления заметки').toBeVisible({ timeout: 10_000 });
  await del.getByRole('button', { name: 'Удалить', exact: true }).click();
  await expect(page.getByRole('dialog').getByText(noteTitle, { exact: false }), 'заметка исчезла из панели').toHaveCount(0, { timeout: 10_000 });
  const listed = await client.get<any[]>(`/api/notes?source=${projectId}`);
  expect(listed.some(n => n.title === noteTitle), 'заметки нет на сервере').toBe(false);
});
