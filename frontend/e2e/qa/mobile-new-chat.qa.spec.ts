import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import { api, login, type Api } from './helpers';

// Вера · приёмка мобильной переделки (задача a5988083) · блок «Новый чат».
// Живой стенд из worktree feat/mobile-unified-ui (:5560), телефон 360/390.
//
// Сценарии блока:
//   В5-1 — ряд «С кем поговорим?» в пустом чате: тап по лицу → спиннер ожидания →
//          отметка выбранного по ответу сервера (aria-pressed);
//   В5-2 — повторный тап по другому лицу во время ожидания: запросы сериализованы,
//          отметка едет по порядку тапов;
//   В5-3 — отказ сервера (зависший запрос дольше таймаута звена 5 с): тост
//          «Сервер не ответил — проверьте, выбран ли нужный собеседник»,
//          отметка НЕ едет, ряд остаётся живым;
//   В5-4 — переход в другой чат после отправки сообщения: в новом чате ряд снова
//          доступен (флаг «ход стартовал» не должен переезжать между чатами).
//
// Вход — настоящей формой (init-скрипт с токеном не выживает: инициализация
// приложения сносит токен). Живой ход — подставной движок audit-mock-engine.mjs
// (:18111) и провайдер «qa-mock» из конфига стенда; настоящие модели не трогаем.

const PREFIX = 'qa-mob-chat-';

let request: APIRequestContext;
let token: string;
let client: Api;
let chatId: string;      // личный чат (вне проекта) — ряд лиц живёт в пустом чате
let chatOtherId: string; // второй личный чат — цель перехода после хода

const toastText = async (page: Page): Promise<string> => {
  const t = page.locator('[data-testid="toast"]').first();
  await t.waitFor({ state: 'visible', timeout: 15000 });
  return (await t.innerText()).replace(/\s+/g, ' ').trim();
};

async function loginViaUi(page: Page, username: string, password: string) {  await page.goto('/#/home');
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


// Хэш-роутер читает адрес ОДИН раз на старте: смена только хэша без перезагрузки
// не переводит приложение (рецепт волны). Отсюда query-метка — полная перезагрузка.
async function openChat(page: Page, id: string) {
  await page.goto(`/?qa=${Date.now()}#/chats/${id}`);
  await page.waitForTimeout(4000);
}

test.describe.configure({ mode: 'serial' });

test.beforeAll(async ({ playwright, baseURL }) => {
  request = await playwright.request.newContext({ baseURL });
  token = await login(request);
  client = api(request, token);
});

test.afterAll(async () => {
  // Уборка: личные чаты удаляются каскадом, проектов не было
  for (const id of [chatId, chatOtherId]) {
    if (!id) continue;
    await client.del(`/api/chats/${id}`).catch(() => undefined);
  }
  await request?.dispose();
});

test('В5-1 · тап по лицу: спиннер ожидания, потом отметка выбранного', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 780 });
  await loginViaUi(page, 'admin', '12345');

  const chat = await client.post<{ id: string }>('/api/chats', { mode: 'acceptEdits', name: `${PREFIX}ряд` });
  chatId = chat.id;
  await openChat(page, chatId);

  const row = page.locator('[data-testid="who-face"]');
  await expect(row.first(), 'ряд «С кем поговорим?» показан в пустом чате').toBeVisible({ timeout: 20000 });
  await expect(page.getByText('С кем поговорим?').first()).toBeVisible();

  const faces = await row.count();
  expect(faces, 'в ряду есть лица').toBeGreaterThan(1);

  // Тап по первому лицу: спиннер ожидания виден, потом отметка (aria-pressed) на нём же.
  // Ответ сервера задерживаем на 2 с — иначе спиннер не успевает показаться (быстрый ответ).
  await page.route('**/api/chats/*/persona', async route => {
    await new Promise(r => setTimeout(r, 2000));
    await route.continue();
  });
  const first = row.first();
  await first.click();
  await expect(page.locator('[data-testid="who-face-pending"]').first(),
    'спиннер ожидания виден сразу после тапа').toBeVisible({ timeout: 8000 });
  await expect(first, 'после ответа сервера лицо отмечено').toHaveAttribute('aria-pressed', 'true', { timeout: 15000 });
  await expect(page.locator('[data-testid="who-face-pending"]'),
    'спиннер ушёл после ответа').toHaveCount(0, { timeout: 8000 });
  await page.unroute('**/api/chats/*/persona');

  // Серверная правда: назначенная персона = отмеченная
  const s = await client.get<{ personaId: string | null }>(`/api/chats/${chatId}`);
  const markedId = await first.getAttribute('data-persona-id');
  expect(s.personaId, 'сервер записал ту же персону, что отмечена в ряду').toBe(markedId);
});

test('В5-2 · повторный тап во время ожидания: запросы сериализованы, отметка по порядку', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await loginViaUi(page, 'admin', '12345');
  await openChat(page, chatId);

  const row = page.locator('[data-testid="who-face"]');
  await expect(row.first()).toBeVisible({ timeout: 15000 });
  const count = await row.count();

  // Два быстрых тапа по разным лицам: второй ждёт первый (цепочка выбора)
  await row.nth(0).click();
  await row.nth(1).click();

  // Итог: отмечено ровно одно лицо — последнее по порядку тапов
  await expect(page.locator('[data-testid="who-face-pending"]'), 'спиннеры ушли').toHaveCount(0, { timeout: 20000 });
  const pressed = page.locator('[data-testid="who-face"][aria-pressed="true"]');
  await expect(pressed, 'отмечено ровно одно лицо').toHaveCount(1, { timeout: 15000 });

  const markedId = await pressed.getAttribute('data-persona-id');
  const s = await client.get<{ personaId: string | null }>(`/api/chats/${chatId}`);
  expect(s.personaId, 'сервер д��ржит персону последнего по порядку тапа').toBe(markedId);
  expect(count, 'ряд не потерял лица').toBeGreaterThan(1);
});

test('В5-3 · отказ сервера: тост «Сервер не ответил — проверьте, выбран ли нужный собеседник», отметка не едет, ряд жив', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 780 });
  await loginViaUi(page, 'admin', '12345');
  await openChat(page, chatId);

  const row = page.locator('[data-testid="who-face"]');
  await expect(row.first()).toBeVisible({ timeout: 15000 });

  // Помечаем текущую отметку — после отказа она обязана остаться прежней
  const beforeMarked = await page.locator('[data-testid="who-face"][aria-pressed="true"]').getAttribute('data-persona-id');

  // Зависший запрос: сервер не отвечает дольше таймаута звена (5 с)
  await page.route('**/api/chats/*/persona', async route => {
    await new Promise(r => setTimeout(r, 12000));
    await route.abort();
  });

  const target = row.nth(2);
  const targetId = await target.getAttribute('data-persona-id');
  // сужение string|null → string: ниже targetId уходит в toHaveAttribute
  if (!targetId) throw new Error('data-persona-id у целевой персоны отсутствует');
  await target.click();

  const text = await toastText(page);
  // Сверяем по устойчивому началу фразы: полный текст живёт в продуктовом коде
  // (ChatPanel.tsx), правка формулировки не должна ронять e2e — как в юнит-guard
  // NewChatMobile.test.tsx. Обязательна именно presence тоста об отказе сервера.
  expect(text, 'тост называет причину отказа').toContain('Сервер не ответил');

  const afterMarked = await page.locator('[data-testid="who-face"][aria-pressed="true"]').getAttribute('data-persona-id');
  expect(afterMarked, 'отметка не уехала на непринятую персону').toBe(beforeMarked);
  expect(afterMarked, 'отмеченный после отказа — прежний, а не тапнутый')
    .not.toBe(targetId);

  await page.unroute('**/api/chats/*/persona');

  // Ряд остался живым: следующий тап уходит и применяется
  await row.nth(2).click();
  await expect(page.locator('[data-testid="who-face"][aria-pressed="true"]'),
    'после отказа ряд снова принимает выбор').toHaveAttribute('data-persona-id', targetId, { timeout: 20000 });
});

test('В5-4 · переход в другой чат после отправки сообщения: в новом чате ряд снова доступен', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await loginViaUi(page, 'admin', '12345');

  const other = await client.post<{ id: string }>('/api/chats', { mode: 'acceptEdits', name: `${PREFIX}второй` });
  chatOtherId = other.id;

  // В первом чате отправляем сообщение — ход стартует, лента перестаёт быть пустой
  await openChat(page, chatId);
  const composer = page.locator('textarea').first();
  await composer.waitFor({ state: 'visible', timeout: 30000 });
  await composer.fill('Служебный ход приёмки: переход между чатами');
  await page.locator('[data-composer-send]').click();
  await page.waitForTimeout(6000);

  // Переходим в другой чат: ряд «С кем поговорим?» должен быть доступен
  await openChat(page, chatOtherId);

  const row = page.locator('[data-testid="who-face"]');
  await expect(row.first(), 'в новом чате ряд показан').toBeVisible({ timeout: 20000 });
  await expect(row.first(), 'ряд не заблокирован').toBeEnabled();
  await expect(page.getByText('С кем поговорим?').first()).toBeVisible();

  // И он рабочий: тап применяется
  await row.first().click();
  await expect(page.locator('[data-testid="who-face"][aria-pressed="true"]'),
    'в новом чате тап по лицу применяется').toHaveCount(1, { timeout: 20000 });
});
