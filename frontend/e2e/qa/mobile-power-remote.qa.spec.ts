import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import { api, login, type Api } from './helpers';

// Вера · приёмка мобильной переделки (задача a5988083) · блок «Питание/Пульт».
// Живой стенд feat/mobile-unified-ui (:5560), телефон 360/390.
//
// ФАКТ ВЕТКИ (решение Х9д): пункты «Питание компьютера»/«Пульт управления» гейтятся
// gateAdminMenu — админ видит их ТОЛЬКО при включённом на сервере замке. Экраны с
// отказом («выключено на сервере», «недоступно на этой машине», «сервер не ответил»)
// через UI недостижимы: пункт прячется раньше, чем экран мог бы назвать причину.
// Отсюда проверяется фактически:
//   П-1 — выключенный рубильник: пунктов в меню НЕТ (fail-closed);
//   П-2 — включённый замок (route-подмена статуса «on»): пункты появляются, мобильные
//         экраны открываются и отдают свои формы;
//   П-4 — не-админ: пунктов нет.
// Недостижимость текстов отказа зафиксирована в отчёте задачи как расхождение
// с формулировкой критерия (экран рисует deniedText, но открыть его не из чего).

let request: APIRequestContext;
let token: string;
let client: Api;
let extraUserId: string | null = null;

async function loginViaUi(page: Page, username: string, password: string) {
  await page.goto('/#/home');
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

// Мобильное меню аватара: тап по аватару шапки хаба
async function openAvatarMenu(page: Page) {
  await page.locator('[role="button"][aria-label*="Меню пользователя"]').first().click({ timeout: 15000 });
  await page.waitForTimeout(1200);
}

async function bodyText(page: Page): Promise<string> {
  return (await page.locator('body').innerText()).replace(/\s+/g, ' ');
}

test.describe.configure({ mode: 'serial' });

test.beforeAll(async ({ playwright, baseURL }) => {
  request = await playwright.request.newContext({ baseURL });
  token = await login(request);
  client = api(request, token);
});

test.afterAll(async () => {
  if (extraUserId) await client.del(`/api/users/${extraUserId}`).catch(() => undefined);
  await request?.dispose();
});

test('П-1 · выключенный рубильник: пунктов питания и пульта в меню аватара нет', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 780 });
  await loginViaUi(page, 'admin', '12345');
  await page.goto(`/?qa=${Date.now()}#/chats`);
  await page.waitForTimeout(4000);

  await openAvatarMenu(page);
  const body = await bodyText(page);
  // Реальный статус стенда: PowerControl/RemoteCommands выключены (enabled=false)
  expect(body, 'пункта питания при выключенном замке нет').not.toContain('Питание компьютера');
  expect(body, 'пункта пульта при выключенном замке нет').not.toContain('Пульт управления');
  // Остальное меню живо: строки шторки на месте
  expect(body, 'меню аватара открылось').toContain('Выйти');
});

// ДЕФЕКТ М-2 (репро, после фикса — зелёный): при открытом замке тап по пункту
// открывает мобильный экран питания. До фикса шторка закрывалась на mousedown
// (click-outside десктопного меню считал тап по портальной шторке «внешним»),
// click по строке не доходил до onClick — экран не монтировался.
test('П-2 · включённый замок: пункт есть, мобильный экран питания открывается', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 780 });
  await loginViaUi(page, 'admin', '12345');
  // Подмена статуса «всё включено» ДО загрузки страницы: единственный замок,
  // при котором гейт пункта открыт; шапка опрашивает статус при монтировании
  await page.route('**/api/admin/power/status', route => route.fulfill({
    status: 200, contentType: 'application/json',
    body: JSON.stringify({ enabled: true, available: true, delaySeconds: 60, pending: null }),
  }));
  await page.route('**/api/admin/remote-commands', route => route.fulfill({
    status: 200, contentType: 'application/json',
    body: JSON.stringify({ enabled: true, actions: [] }),
  }));
  await page.goto(`/?qa=${Date.now()}#/chats`);
  await page.waitForTimeout(4000);

  await openAvatarMenu(page);
  expect(await bodyText(page), 'пункты появились при включённом замке').toContain('Питание компьютера');

  await page.getByText('Питание компьютера', { exact: true }).first().click();
  await page.waitForTimeout(1800);
  const body = await bodyText(page);
  // Маркеры разведены (R-М2, минор 2): раньше оба expect смотрели одно слово
  // «Перезагрузить» — дубль. «Сон» — кнопка ТОЛЬКО мобильной формы (десктопный
  // вариант — «Усыпить»), подтверждает мобильную ветку; «Перезагрузить» —
  // кнопка действия формы. Отказ НЕ показывается: замок «on», экран отдаёт форму.
  expect(body, 'мобильный экран питания открылся (мобильная форма)').toContain('Сон');
  expect(body, 'форма питания: кнопка перезагрузки на месте').toContain('Перезагрузить');
});

// П-3 (R-М2, минор 3): симметричная приёмка пульта по образцу П-2 — route-замок
// remote-commands → тап по «Пульт управления» → мобильный экран пульта. Замок
// отдаёт пустой список действий: экран показывает empty-state «Команд нет» —
// маркер, которого нет ни в меню аватара, ни на экране питания.
test('П-3 · включённый замок: тап по «Пульт управления» открывает мобильный экран пульта', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 780 });
  await loginViaUi(page, 'admin', '12345');
  await page.route('**/api/admin/power/status', route => route.fulfill({
    status: 200, contentType: 'application/json',
    body: JSON.stringify({ enabled: true, available: true, delaySeconds: 60, pending: null }),
  }));
  await page.route('**/api/admin/remote-commands', route => route.fulfill({
    status: 200, contentType: 'application/json',
    body: JSON.stringify({ enabled: true, actions: [] }),
  }));
  await page.goto(`/?qa=${Date.now()}#/chats`);
  await page.waitForTimeout(4000);

  await openAvatarMenu(page);
  expect(await bodyText(page), 'пункт пульта появился при включённом замке').toContain('Пульт управления');

  await page.getByText('Пульт управления', { exact: true }).first().click();
  await page.waitForTimeout(1800);
  const body = await bodyText(page);
  expect(body, 'мобильный экран пульта открылся (empty-state)').toContain('Команд нет');
  expect(body, 'подсказка empty-state пульта на месте').toContain('appsettings.Local.json');
});

test('П-4 · не-админ: пунктов питания и пульта в меню аватара нет (гейт fail-closed)', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 780 });
  const u = await client.post<{ id: string }>('/api/users', {
    username: 'qanotadmin', password: 'QaUser123!', role: 'user',
  });
  extraUserId = u.id;

  await loginViaUi(page, 'qanotadmin', 'QaUser123!');
  await page.goto(`/?qa=${Date.now()}#/chats`);
  await page.waitForTimeout(4000);

  await openAvatarMenu(page);
  const body = await bodyText(page);
  expect(body, 'пункта питания у не-админа нет').not.toContain('Питание компьютера');
  expect(body, 'пункта пульта у не-админа нет').not.toContain('Пульт управления');
});

test('П-5 · десктоп-контроль 1280: тот же поток открывает окно питания', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await loginViaUi(page, 'admin', '12345');
  await page.route('**/api/admin/power/status', route => route.fulfill({
    status: 200, contentType: 'application/json',
    body: JSON.stringify({ enabled: true, available: true, delaySeconds: 60, pending: null }),
  }));
  await page.route('**/api/admin/remote-commands', route => route.fulfill({
    status: 200, contentType: 'application/json',
    body: JSON.stringify({ enabled: true, actions: [] }),
  }));
  await page.goto(`/?qa=${Date.now()}#/chats`);
  await page.waitForTimeout(4000);

  await page.locator('[role="button"][aria-label*="Меню пользователя"]').first().click({ timeout: 15000 });
  await page.waitForTimeout(1200);
  await page.getByText('Питание компьютера', { exact: true }).first().click({ timeout: 15000 });
  await page.waitForTimeout(1500);
  console.log('DBG-P5:', (await bodyText(page)).slice(-300));
  expect(await bodyText(page), 'на десктопе окно питания открылось').toContain('Перезагрузить');
});
