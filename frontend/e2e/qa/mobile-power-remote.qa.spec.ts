import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import { api, login, type Api } from './helpers';

// Вера · приёмка мобильной переделки (задача a5988083) · блок «Питание/Пульт».
// Живой стенд feat/mobile-unified-ui (:5560), телефон 360/390.
//
// ФАКТ ВЕТКИ (решение Х9д): пункты «Питание компьютера»/«Пульт управления» гейтятся
// gateAdminMenu — админ видит их ТОЛЬКО при включённом на сервере замке. Экраны с
// отказом («выключено на сервере», «недоступно на этой машине», «сервер не ответил»)
// через UI недостижимы: пункт прячется раньше, чем экран мог бы назвать причину.
// У пульта к этому добавляется инвариант «пустой список команд = фичи нет»
// (serverLocks.ts: 'empty', комментарий HubHeader.tsx): замок с actions: [] даёт
// remoteLock='empty' → remoteEnabled=false → пункта в меню НЕТ, и empty-state
// «Команд нет» на мобильном экране при этом замке недостижим в принципе.
// Отсюда проверяется фактически:
//   П-1 — выключенный рубильник: пунктов в меню НЕТ (fail-closed);
//   П-2 — включённый замок (route-подмена статуса «on»): пункты появляются, мобильные
//         экраны открываются и отдают свои формы;
//   П-3 — замок пульта с ПУСТЫМ списком команд: пункта НЕТ (fail-closed);
//   П-4 — замок пульта с НЕПУСТЫМ списком: пункт есть, тап открывает мобильный экран;
//   П-5 — не-админ: пунктов нет;
//   П-6 — десктоп-контроль 1280: тот же поток открывает окно питания.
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

// П-3 (M2х-2, переписан по вердикту R-М2х): прежняя версия проверяла тап по пункту
// при actions: [] — но такой замок разбирается в 'empty' (serverLocks.ts:18-19),
// remoteEnabled = remoteLock === 'on' (HubHeader.tsx:435, :682) → пункта в меню НЕТ
// (инвариант «пустой список команд = фичи нет», сторож HubHeaderLocks.test.tsx:167).
// Проверять здесь нечего: fail-closed — сам факт отсутствия пункта.
// Оговорка (R-М2х-2, минор 3): кейс НЕ различает remoteLock 'empty' от 'disabled'/
// 'unknown' — все три состояния прячут пункт «Пульт управления» одинаково, и зелёный
// результат не доказывает, что статус прочитан именно как 'empty'. Различение состояний
// держат unit-сторожи: serverLocks.test.ts и HubHeaderLocks.test.tsx:167.
test('П-3 · замок пульта с пустым списком команд: пункта «Пульт управления» в меню нет (fail-closed)', async ({ page }) => {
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
  const body = await bodyText(page);
  // Меню живо и открыто, соседний замок (питание «on») свой пункт даёт —
  // отсутствие пульта обусловлено именно 'empty', а не сломанным меню
  expect(body, 'меню аватара открылось').toContain('Выйти');
  expect(body, 'питание при «on» по-прежнему в меню').toContain('Питание компьютера');
  expect(body, 'пункта пульта при пустом списке команд нет').not.toContain('Пульт управления');
});

// П-4 (M2х-2): симметричная приёмка пульта по образцу П-2 — но замок с НЕПУСТЫМ
// списком: только при actions.length > 0 remoteLock='on' и пункт в меню появляется.
// Статус и refresh подменены route'ами: на стенде RemoteCommands выключен, живой
// refresh вернул бы 403 и зашумил карточку строкой ошибки.
test('П-4 · замок пульта с непустым списком: пункт есть, тап открывает мобильный экран пульта', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 780 });
  await loginViaUi(page, 'admin', '12345');
  await page.route('**/api/admin/power/status', route => route.fulfill({
    status: 200, contentType: 'application/json',
    body: JSON.stringify({ enabled: true, available: true, delaySeconds: 60, pending: null }),
  }));
  // refresh одного действия: экран дёргает его по каждому действию после снимка
  await page.route('**/api/admin/remote-commands/*/refresh', route => route.fulfill({
    status: 200, contentType: 'application/json',
    body: JSON.stringify({ ok: true, state: 'stopped', busy: false, checkedAt: '2026-12-08T09:00:00Z', lastExitCode: null }),
  }));
  await page.route('**/api/admin/remote-commands', route => route.fulfill({
    status: 200, contentType: 'application/json',
    body: JSON.stringify({
      enabled: true,
      actions: [{
        key: 'tunnel', title: 'Туннель VS Code', mode: 'daemon', state: 'stopped',
        busy: false, checkedAt: null, lastExitCode: null, url: null,
      }],
    }),
  }));
  await page.goto(`/?qa=${Date.now()}#/chats`);
  await page.waitForTimeout(4000);

  await openAvatarMenu(page);
  expect(await bodyText(page), 'пункт пульта появился при непустом списке команд').toContain('Пульт управления');

  await page.getByText('Пульт управления', { exact: true }).first().click();
  await page.waitForTimeout(1800);
  const body = await bodyText(page);
  // Маркеры мобильной строки действия (RemoteCommandsModal MobileActionRow): имя,
  // способ запуска, слово-метка состояния и вторичные кнопки. «Запустить» — только
  // title/aria-label кнопки, в innerText его нет, поэтому не проверяется.
  // Оговорка (R-М2х-2, минор 4): мобильность экрана держится на маркере «демон» —
  // десктопная карточка ActionCard mode не выводит. При рефакторинге «демон» может
  // появиться и в десктопной карточке — тогда кейс потеряет мобильный признак;
  // пересматривать маркер вместе с таким рефакторингом.
  expect(body, 'мобильный экран пульта открылся (строка действия)').toContain('Туннель VS Code');
  expect(body, 'способ запуска виден').toContain('демон');
  expect(body, 'слово-метка состояния на месте').toContain('Остановлен');
  expect(body, 'вторичные кнопки строки на месте').toContain('Обновить');
  expect(body, 'empty-state при непустом списке не показывается').not.toContain('Команд нет');
});

test('П-5 · не-админ: пунктов питания и пульта в меню аватара нет (гейт fail-closed)', async ({ page }) => {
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

test('П-6 · десктоп-контроль 1280: тот же поток открывает окно питания', async ({ page }) => {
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
