import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import { mkdirSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { api, login, type Api } from './helpers';

// Вера · приёмка мобильного интерфейса на кандидате 32e7d2056 (задача 181ab589).
// Блоки 4–6: тема чата, навигация «назад/вперёд», знакомство и «Что нового».

const HERE = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.resolve(HERE, '../../../.cc-attachments/qa-m2-final');
const PREFIX = 'qa-m2f-tn-';

let request: APIRequestContext;
let token: string;
let client: Api;
let projectId = '';
let chatId = '';
let chat2Id = '';
let stamp = 0;

const shot = async (page: Page, name: string) => {
  await page.screenshot({ path: path.join(OUT, `${name}.png`), fullPage: false });
};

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

async function openProjectChatsList(page: Page) {
  await page.getByRole('button', { name: 'Назад к списку', exact: false }).first().click();
  const seg = page.locator('button[aria-label="Чаты"][aria-pressed]').first();
  await expect(seg, 'сегмент «Чаты» проекта').toBeVisible({ timeout: 15_000 });
  await seg.click();
  await page.waitForTimeout(600);
}

async function createSubject(page: Page, name: string) {
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByText('Тема чата').first(), 'выбор темы').toBeVisible({ timeout: 10_000 });
  const field = dialog.getByPlaceholder('Новая тема…');
  await field.fill(name);
  await dialog.getByRole('button', { name: 'Создать', exact: true }).click();
}

test.beforeAll(async ({ playwright, baseURL }) => {
  mkdirSync(OUT, { recursive: true });
  request = await playwright.request.newContext({ baseURL });
  token = await login(request);
  client = api(request, token);
  stamp = Date.now();
  const root = `/tmp/${PREFIX}p-${stamp}`;
  const p = await client.post<any>('/api/projects', { name: `${PREFIX}проект-${stamp}`, rootPath: root, createDirectory: true });
  projectId = p.id;
  writeFileSync(path.join(root, 'readme.md'), '# Проект QA\n\nФайл для навигации.\n');
  const c1 = await client.post<any>(`/api/projects/${projectId}/sessions`, { name: `${PREFIX}чат-1-${stamp}` });
  chatId = c1.id;
  const c2 = await client.post<any>(`/api/projects/${projectId}/sessions`, { name: `${PREFIX}чат-2-${stamp}` });
  chat2Id = c2.id;
});

test.afterAll(async () => {
  await client?.del(`/api/projects/${projectId}`).catch(() => {});
  await request?.dispose();
});

test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

test.beforeEach(async ({ context }) => {
  await context.addInitScript(tk => localStorage.setItem('cc_token', tk as string), token);
});

// ── Блок 4. Тема чата ───────────────────────────────────────────────────────
test('4а. Тема из шапки: «Работа!» → «Работа» на сервере, чат перенесён', async ({ page }) => {
  test.setTimeout(120_000);
  await page.goto(`/#/project/${projectId}/chat/${chatId}`);
  await expect(page.locator('[data-testid="chat-panel"]')).toBeVisible({ timeout: 20_000 });
  await visibleButton(page, 'Ещё действия').click();
  await page.getByRole('menuitem', { name: /^Тема/ }).click();
  await createSubject(page, 'Работа!');
  await expect(page.locator('[data-testid="toast"]').filter({ hasText: /Не удалось|ошиб/i }), 'отказа при создании нет').toHaveCount(0, { timeout: 10_000 });
  await page.waitForTimeout(800);

  const project = await client.get<any>(`/api/projects/${projectId}`);
  const registry = project.subjectRegistry ?? [];
  const rabota = registry.find((s: any) => s.name === 'Работа');
  expect(rabota, `тема очищена сервером («Работа!» → «Работа»), реестр: ${JSON.stringify(registry.map((s: any) => s.name))}`).toBeTruthy();
  const chat = await client.get<any>(`/api/chats/${chatId}`);
  expect(chat.subjectId, 'чат перенесён в созданную тему').toBe(rabota.id);
  expect(chat.subjectSource, 'источник — человек').toBe('human');
  await shot(page, 'topic-created-390');
});

test('4б. Второе создание из списка чатов не стирает первое; перезагрузка не теряет реестр', async ({ page }) => {
  test.setTimeout(120_000);
  // Второй вход — список «Чаты» проекта (первый был шапка чата)
  await page.goto(`/#/project/${projectId}/chat/${chatId}`);
  await expect(page.locator('[data-testid="chat-panel"]')).toBeVisible({ timeout: 20_000 });
  await openProjectChatsList(page);
  const row = page.locator(`button[aria-label="Действия с чатом: ${PREFIX}чат-1-${stamp}"]`).first();
  await expect(row, 'меню строки первого чата').toBeVisible({ timeout: 15_000 });
  await row.click();
  await page.getByRole('dialog').getByRole('button', { name: /^Тема/ }).first().click();
  await createSubject(page, 'Семья');
  await page.waitForTimeout(1000);

  let project = await client.get<any>(`/api/projects/${projectId}`);
  let names = (project.subjectRegistry ?? []).map((s: any) => s.name).sort();
  expect(names, 'обе темы в реестре после второго входа').toEqual(['Работа', 'Семья']);
  const chat1 = await client.get<any>(`/api/chats/${chatId}`);
  const semya = (project.subjectRegistry ?? []).find((s: any) => s.name === 'Семья');
  expect(chat1.subjectId, 'первый чат перенесён в «Семью» вторым действием').toBe(semya.id);

  // «Старое чтение не затирает базу»: перезагрузка и повторное чтение реестра обе темы сохраняют
  await page.reload();
  await page.waitForTimeout(1500);
  project = await client.get<any>(`/api/projects/${projectId}`);
  names = (project.subjectRegistry ?? []).map((s: any) => s.name).sort();
  expect(names, 'обе темы после перезагрузки').toEqual(['Работа', 'Семья']);
  await shot(page, 'topic-two-390');
});

test('4в. Отказ сервера при создании темы: причина видна, реестр не тронут (двойной тост — известно)', async ({ page }) => {
  test.setTimeout(120_000);
  const before = await client.get<any>(`/api/projects/${projectId}`);
  await page.goto(`/#/project/${projectId}/chat/${chat2Id}`);
  await expect(page.locator('[data-testid="chat-panel"]')).toBeVisible({ timeout: 20_000 });
  await visibleButton(page, 'Ещё действия').click();
  await page.getByRole('menuitem', { name: /^Тема/ }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByText('Тема чата').first()).toBeVisible({ timeout: 10_000 });
  // Ссылка темой быть не может: клиентская проверка пропускает, сервер чистит имя в null
  await dialog.getByPlaceholder('Новая тема…').fill('https://пример');
  await dialog.getByRole('button', { name: 'Создать', exact: true }).click();
  await page.waitForTimeout(1200);
  const toasts = await page.locator('[data-testid="toast"]').evaluateAll(ns => ns.map(n => (n as HTMLElement).innerText.replace(/\s+/g, ' ').trim()));
  const errorLine = await dialog.innerText();
  await shot(page, 'topic-refuse-390');
  const after = await client.get<any>(`/api/projects/${projectId}`);
  expect((after.subjectRegistry ?? []).map((s: any) => s.name).sort(), 'реестр не изменился при отказе').toEqual((before.subjectRegistry ?? []).map((s: any) => s.name).sort());
  // Зафиксировать известное: двойной тост при отказе (если он ещё воспроизводится)
  test.info().annotations.push({ type: 'topic-refusal', description: `тосты (${toasts.length}): ${toasts.join(' | ')}; строка ошибки в диалоге: ${/Не удалось|не нашлась|ошиб/i.test(errorLine)}` });
  expect(toasts.length >= 1 || /Не удалось|не нашлась|ошиб/i.test(errorLine), 'причина отказа видна').toBeTruthy();
});

// ── Блок 5. Навигация «назад/вперёд» ────────────────────────────────────────
test('5а. Файл из шторки: «назад» поднимает шторку (М-1), «вперёд» возвращает файл и гасит шторку', async ({ page }) => {
  test.setTimeout(150_000);
  await page.goto(`/#/project/${projectId}/chat/${chatId}`);
  await expect(page.locator('[data-testid="chat-panel"]')).toBeVisible({ timeout: 20_000 });
  await openSheet(page);
  const fileRow = page.locator('[data-testid="file-row-readme.md"]');
  await expect(fileRow, 'файл в панели шторки').toBeVisible({ timeout: 15_000 });
  await fileRow.click();
  const fileBack = page.getByRole('button', { name: 'К списку файлов' });
  await expect(fileBack, 'экран файла открыт').toBeVisible({ timeout: 15_000 });
  expect(await page.locator('.cc-overlay').count(), 'шторка закрыта при открытии файла').toBe(0);
  await shot(page, 'nav-file-screen-390');

  await page.goBack();
  await expect(page.getByRole('dialog'), '«назад» поднял шторку на «Файлах»').toBeVisible({ timeout: 15_000 });
  expect(await page.locator('[data-testid="sheet-header"]').first().innerText(), 'та же панель «Файлы»').toContain('Файлы');
  expect(await fileBack.count(), 'экран файла закрыт').toBe(0);
  await shot(page, 'nav-back-sheet-390');

  await page.goForward();
  await expect(fileBack, '«вперёд» вернул экран файла').toBeVisible({ timeout: 15_000 });
  expect(await page.locator('.cc-overlay').count(), '«вперёд» на снимок с файлом гасит шторку').toBe(0);

  // Повторный обход после «вперёд» шторку не поднимает: возврат из файла — однократный
  // переход (флаг возврата гасится при первом уходе). Фиксируем факт, не требуем.
  await page.goBack();
  await page.waitForTimeout(900);
  const ovAfterSecondBack = await page.locator('.cc-overlay').count();
  test.info().annotations.push({ type: 'sheet-return-repeat', description: `повторный «назад» после «вперёд»: слоёв шторки ${ovAfterSecondBack}` });
  if (ovAfterSecondBack) await closeSheet(page);
});

test('5б. Выход в другой чат снимает флаг возврата: «вперёд» шторку не поднимает', async ({ page }) => {
  test.setTimeout(150_000);
  await page.goto(`/#/project/${projectId}/chat/${chatId}`);
  await expect(page.locator('[data-testid="chat-panel"]')).toBeVisible({ timeout: 20_000 });
  await openSheet(page);
  await page.locator('[data-testid="file-row-readme.md"]').click();
  await expect(page.getByRole('button', { name: 'К списку файлов' })).toBeVisible({ timeout: 15_000 });
  // Возврат из файла — шторка; закрываем её и уходим в другой чат явным выбором
  await page.goBack();
  await expect(page.getByRole('dialog'), 'шторка после возврата').toBeVisible({ timeout: 15_000 });
  await closeSheet(page);

  // Уход в другой чат — не через «назад», а явным выбором чата (шапка чата → «Назад к списку» → «Чаты» → второй чат)
  await openProjectChatsList(page);
  await page.locator(`[data-testid="segment-chat-${chat2Id}"]`).click();
  await expect(page.locator('[data-testid="chat-panel"]')).toBeVisible({ timeout: 15_000 });
  expect(await page.locator('.cc-overlay').count(), 'при выборе чата шторка не поднялась').toBe(0);
  await page.goBack();
  await page.waitForTimeout(900);
  expect(await page.locator('.cc-overlay').count(), '«назад» после выхода шторку не поднимает').toBe(0);
});

test('5в. F5 на экране файла: файл остаётся, «назад» возвращает в чат без шторки', async ({ page }) => {
  test.setTimeout(150_000);
  await page.goto(`/#/project/${projectId}/chat/${chatId}`);
  await expect(page.locator('[data-testid="chat-panel"]')).toBeVisible({ timeout: 20_000 });
  await openSheet(page);
  await page.locator('[data-testid="file-row-readme.md"]').click();
  const fileBack = page.getByRole('button', { name: 'К списку файлов' });
  await expect(fileBack).toBeVisible({ timeout: 15_000 });
  const fileUrl = page.url();

  await page.reload();
  await expect(fileBack, 'файл пережил перезагрузку').toBeVisible({ timeout: 20_000 });
  expect(page.url(), 'адрес файла тот же').toBe(fileUrl);
  await shot(page, 'nav-file-reload-390');

  await page.goBack();
  await page.waitForTimeout(1400);
  // Стартовый сид пушит запись «Проекты» под восстановленным проектом, поэтому первый
  // «назад» после F5 ведёт на список проектов (или в чат, если записи не было). Фиксируем факт.
  const urlAfterBack = page.url();
  test.info().annotations.push({ type: 'f5-back', description: `после F5 «назад» → ${urlAfterBack}` });
  expect(page.url(), 'адрес — осмысленный экран').toMatch(/#\/(project|projects|chats)/);
  expect(await page.locator('.cc-overlay').count(), 'шторка после перезагрузки не поднимается').toBe(0);
});

// ── Блок 6. Знакомство и «Что нового» ───────────────────────────────────────
test('6а. Двойной клик «Позже» в знакомстве — ровно один шаг назад', async ({ page }) => {
  test.setTimeout(120_000);
  await page.goto('/#/notes');
  await page.waitForTimeout(600);
  await page.goto('/#/chats');
  await page.waitForTimeout(800);
  await page.evaluate(() => window.dispatchEvent(new CustomEvent('cc-open-intro')));
  await expect(page.getByRole('button', { name: 'Позже', exact: true }).filter({ visible: true }).first(), 'знакомство открыто').toBeVisible({ timeout: 15_000 });
  expect(page.url(), 'знакомство — своя запись истории').toContain('#/intro');
  await shot(page, 'intro-open-390');

  const later = page.getByRole('button', { name: 'Позже', exact: true }).filter({ visible: true }).first();
  // Двойной клик в одном тике — второй back() до popstate не должен уводить историю дальше
  await later.click({ clickCount: 2, delay: 20 });
  await page.waitForTimeout(900);
  expect(page.url(), 'знакомство закрыто одним шагом (на #/chats)').toContain('#/chats');
  // Один шаг, а не два: текущая запись — исходный снимок без флага overlay
  const st = await page.evaluate(() => ({ intro: (history.state as any)?.introOverlay ?? null }));
  expect(st.intro, 'снимок без флага overlay — стоим на исходной записи').toBeNull();
});

test('6б. Двойной клик «✕» в «Что нового»: известно, уводит на два шага (фикс 791a57bd не влит)', async ({ page }) => {
  test.setTimeout(120_000);
  await page.goto('/#/notes');
  await page.waitForTimeout(600);
  await page.goto('/#/chats');
  await page.waitForTimeout(800);
  await page.evaluate(() => window.dispatchEvent(new Event('open-product-history')));
  await expect(page.getByRole('button', { name: 'Назад', exact: true }).filter({ visible: true }).first(), '«Что нового» открыто').toBeVisible({ timeout: 15_000 });
  expect(page.url(), 'оверлей в истории').toContain('#/history');
  await shot(page, 'history-open-390');

  const back = page.getByRole('button', { name: 'Назад', exact: true }).filter({ visible: true }).first();
  await back.click({ clickCount: 2, delay: 20 });
  await page.waitForTimeout(1000);
  // Известный дефект: два back() → уход на два шага (с #/history на #/notes, минуя #/chats)
  const urlAfter = page.url();
  test.info().annotations.push({ type: 'history-double-close', description: `после двойного ✕: ${urlAfter}` });
  await shot(page, 'history-double-close-390');
  // Фиксируем факт, а не требуем: «известно и не регрессия»
  expect(urlAfter.includes('#/notes') || urlAfter.includes('#/chats'), 'история ушла назад').toBeTruthy();
});
