// QA · Вера · приёмка фичи «Расход: сброс, без переключателя оплаты, прогноз окон»
// (ветка feat/spend-quota-reset-billing).
//
// Что проверяем живьём:
//  1. Карточка подписки: строка прогноза под окном («≈ N % к сбросу — в пределах окна»
//     и «Кончится ≈ …, за … до сброса · темп ≈ N % окна»), у подписки без снимков —
//     «Нет снимков квоты.»; старого графика окна и «средней загрузки» нет.
//  2. Денежный прогноз «Хватит до оплаты» на месте (вердикт плана ok).
//  3. Переключателя «Оплата Claude — Подписка/API-ключ» нет; сервер отдаёт режим оплаты
//     «subscription» (старое значение «api» в настройках недостижимо при чтении).
//  4. Не-админ: нет планов и нет запросов планов.
//
// Данные окон, прогноза и планов подставлены МОКОМ ответов API: окна и прогноз считает
// сервер (WindowPace), планы — серверный прогноз расхода; нам нужен детерминированный мир.
//
// Стенд: worktree фичи, admin/12345 (Development → Auth:DevPassword).

import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import { api, collectConsoleErrors, type Api } from './helpers';
import fs from 'node:fs';
import path from 'node:path';

const BASE = process.env.PLAYWRIGHT_BASE_URL || 'http://127.0.0.1:5500';
const SHOTS = path.join('.cc-attachments', 'qa-spend-plans', 'shots');
fs.mkdirSync(SHOTS, { recursive: true });

const USER = process.env.E2E_USER || 'admin';
const PASS = process.env.E2E_PASS || '12345';
const NON_ADMIN = 'qa-plain-user';

// Неразрывный пробел перед «%» — форматтер печатает «65 %», обычным пробелом не поймать.
const NBSP = String.fromCharCode(0xA0);
const IN_WINDOW = new RegExp(`^≈ \\d+${NBSP}% к сбросу — в пределах окна$`);
const CROSSING = new RegExp(`^Кончится ≈ .+ — за .+ до сброса · темп ≈ \\d+${NBSP}% окна$`);

// Известный стендовой шум: внешние сервисы без ключей, прерванный запрос часовой зоны,
// remoteEntry динамических модулей (в dev-сборке их нет).
const KNOWN_CONSOLE = [
  /\/api\/yandex\/account/,
  /ERR_ABORTED/,
  /Failed to load resource.*(404|500|502|503)/,
  /ERR_NETWORK_CHANGED/,
  // Aborted dynamic import: страница перезагружается, пока модуль ещё грузится
  // (чанк hostInit на диске есть) — стендовой шум, не ошибка приложения.
  /Failed to fetch dynamically imported module/,
];

let request: APIRequestContext;
let client: Api;
let token: string;

test.setTimeout(240_000);
test.describe.configure({ mode: 'serial' });

function isoIn(hours: number): string {
  return new Date(Date.now() + hours * 3600_000).toISOString();
}
function utcTomorrow(): string {
  return new Date(Date.now() + 24 * 3600 * 1000).toISOString().slice(0, 10);
}

// Токен админа берём из beforeAll (вход под rate-limit, файлы спек идут параллельно);
// не-админ логинится своим запросом — он один на прогон.
async function loginAs(page: Page, username: string, password: string, role: string | null) {
  let t = token;
  if (username !== USER) {
    const r = await request.post('/api/auth/login', { data: { username, password } });
    expect(r.ok(), `вход ${username} (${r.status()})`).toBeTruthy();
    t = (await r.json()).token as string;
  }
  await page.goto(`${BASE}/#/home`);
  await page.evaluate(async ({ t, role }) => {
    localStorage.setItem('cc_token', t);
    const me = await fetch('/api/auth/me', { headers: { Authorization: `Bearer ${t}` } });
    const m = await me.json() as { userId?: string; role?: string };
    localStorage.setItem('cc_user_id', m.userId || '');
    const effectiveRole = role ?? m.role;
    if (effectiveRole) localStorage.setItem('cc_role', effectiveRole);
    // Тема фиксирована: иначе тон строки и токен темы меряются в разные моменты
    // (тема применяется асинхронно) и сравнение цветов даёт ложный красный.
    localStorage.setItem('theme-mode', 'light');
  }, { t, role });
  await page.reload();
  // Приложение монтируется не мгновенно (модульная загрузка) — ждём с запасом.
  await expect(page.locator('#root')).not.toBeEmpty({ timeout: 60_000 });
  await page.waitForTimeout(1500);
}

// Подписка с окнами и прогнозом (windowPaces приезжает с полного ответа /api/usage).
const SUB_USAGE = {
  snapshots: [
    {
      timestamp: isoIn(-1), limitType: 'five_hour', utilization: 0.4, status: 'ok',
      isUsingOverage: false, resetsAt: isoIn(2), subscriptionKey: 'claude', source: 'probe',
    },
    {
      timestamp: isoIn(-1), limitType: 'seven_day', utilization: 0.9, status: 'ok',
      isUsingOverage: false, resetsAt: isoIn(72), subscriptionKey: 'claude', source: 'probe',
    },
  ],
  name: 'QA Claude',
  inRotation: true,
  utilization: 0.4,
  exhausted: false,
  tier: 'Max 5×',
  supportsOpus: true,
  supports1M: true,
  weeklyUtilization: 0.9,
  unavailableModels: [],
  // Уровень тревоги окна — серверный (WindowPace.LevelOf): фронт пороги не считает,
  // только печатает тон по level. five_hour — в норме (ok), seven_day — кончится
  // раньше сброса (risk).
  windowPaces: {
    five_hour: {
      usedPct: 40, elapsedPct: 60, projectedPct: 66.7, pacePct: 320,
      crossingAt: null, minutesToReset: 120, level: 'ok',
    },
    seven_day: {
      usedPct: 90, elapsedPct: 57, projectedPct: 157, pacePct: 379,
      crossingAt: isoIn(7), minutesToReset: 4320, level: 'risk',
    },
  },
};

// План провайдера с денежным вердиктом «Хватит до оплаты».
const PLANS_OK = {
  plans: [
    {
      kind: 'provider', key: 'qa-plan', displayName: 'QA-план', unit: 'money', currency: 'USD',
      amount: 100, period: 'month', nextPaymentDate: utcTomorrow(), limit: 500, remaining: 400,
      remainingAsOf: new Date().toISOString().slice(0, 10), autoRenew: true,
      verdict: 'ok', basis: null, etaDate: null, remainingAtPayment: 32, unusedShare: null,
      avgPct: null, avgDays: 0, measuredSpend: null, reason: null, requiresConfirmation: false,
      remainingSource: 'manual', remainingStale: false, signal: null, windowPace: null,
      windowUsedPct: null, updatedAt: new Date().toISOString(),
    },
    {
      // План подписки без снимков квоты — карточка-заглушка «Нет снимков квоты.»
      kind: 'subscription', key: 'nosnap2', displayName: 'QA-подписка без снимков',
      unit: 'quota', currency: null, amount: 100, period: 'month',
      nextPaymentDate: utcTomorrow(), limit: null, remaining: null, autoRenew: true,
      verdict: 'no_forecast', basis: null, etaDate: null, remainingAtPayment: null,
      unusedShare: null, avgPct: null, avgDays: 0, measuredSpend: null, reason: null,
      requiresConfirmation: false, remainingSource: 'none', remainingStale: false,
      signal: null, windowPace: null, windowUsedPct: null,
      updatedAt: new Date().toISOString(),
    },
  ],
  updatedAt: new Date().toISOString(),
};

async function mockWorld(page: Page) {
  await page.route(/\/api\/usage(\?.*)?$/, async route => {
    await route.fulfill({
      status: 200, contentType: 'application/json',
      body: JSON.stringify({
        snapshots: [],
        subscriptions: { claude: SUB_USAGE },
        rotationThreshold: 0.8, weeklyThreshold: 0.95,
      }),
    });
  });
  await page.route(/\/api\/usage\/plans/, async route => {
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(PLANS_OK) });
  });
}

async function openSpendTab(page: Page, tab = 'Расход') {
  await page.goto(`${BASE}/#/models`);
  const tabBtn = page.getByRole('button', { name: tab, exact: true });
  await expect(tabBtn.first()).toBeVisible({ timeout: 30_000 });
  await tabBtn.first().click();
  await expect(page.getByText('Квоты подписок · израсходовано', { exact: true })).toBeVisible({ timeout: 30_000 });
}

test.beforeAll(async ({ playwright, baseURL }) => {
  request = await playwright.request.newContext({ baseURL });
  const r = await request.post('/api/auth/login', { data: { username: USER, password: PASS } });
  expect(r.ok(), `вход ${USER} (${r.status()})`).toBeTruthy();
  token = (await r.json()).token as string;
  client = api(request, token);

  const users = await client.get<Array<{ username: string }>>('/api/users');
  if (!users.some(u => u.username === NON_ADMIN)) {
    await client.post('/api/users', { username: NON_ADMIN, password: 'qa-plain-12345', role: 'user' });
  }
});

test.afterAll(async () => {
  const users = await client.get<Array<{ id: string; username: string }>>('/api/users').catch(() => []);
  const plain = users.find(u => u.username === NON_ADMIN);
  if (plain) await client.del(`/api/users/${plain.id}`).catch(() => {});
  await request?.dispose();
});

test('1. Карточка подписки: строка прогноза под окном, без графика окна и «средней загрузки»', async ({ page }) => {
  const errors = collectConsoleErrors(page);
  await loginAs(page, USER, PASS, 'admin');
  await mockWorld(page);
  await openSpendTab(page);
  await page.getByRole('button', { name: 'Развёрнуто', exact: true }).click();

  const modal = page.locator('.cc-modal-card, .cc-sheet-card').last();
  await expect(modal).toBeVisible({ timeout: 30_000 });

  // Строка прогноза под окном подписки: обе формы.
  const inWindow = modal.getByText(IN_WINDOW);
  const crossing = modal.getByText(CROSSING);
  await expect(inWindow.first()).toBeVisible({ timeout: 20_000 });
  await expect(crossing.first()).toBeVisible({ timeout: 20_000 });
  console.log('ПОДПИСКА «В ПРЕДЕЛАХ ОКНА»:', await inWindow.first().innerText());
  console.log('ПОДПИСКА «КОНЧИТСЯ»:', await crossing.first().innerText());

  // Цвет строки прогноза по level: «в пределах окна» — нейтральная, «кончится» — красная.
  const toneOf = async (text: RegExp) => {
    const el = modal.getByText(text).first();
    return await el.evaluate(e => getComputedStyle(e.closest('[style*="color"]') as HTMLElement).color);
  };
  // Токен темы читаем В ОБЛАСТИ модалки: у приложения несколько областей темы,
  // и токен из другой области даёт ложное сравнение.
  const varOf = async (v: string) => await modal.evaluate((modalEl, name) => {
    const probe = document.createElement('span');
    probe.style.color = `var(${name})`;
    probe.style.position = 'absolute';
    probe.style.visibility = 'hidden';
    modalEl.appendChild(probe);
    const c = getComputedStyle(probe).color;
    probe.remove();
    return c;
  }, v);
  console.log('ЦВЕТ СТРОКИ «В ПРЕДЕЛАХ ОКНА»:', await toneOf(IN_WINDOW));
  console.log('ЦВЕТ СТРОКИ «КОНЧИТСЯ»:', await toneOf(CROSSING));
  expect(await toneOf(IN_WINDOW), 'строка «в пределах окна» — нейтральная').toBe(await varOf('--c-text-muted'));
  expect(await toneOf(CROSSING), 'строка «кончится раньше сброса» — красная').toBe(await varOf('--c-danger-text'));

  // Старый график окна, «Предел» и «средняя загрузка» сняты.
  await expect(modal.getByText(/^Предел ≈/)).toHaveCount(0);
  await expect(modal.getByText(/^Сброс /)).toHaveCount(0);
  await expect(modal.getByText('снимки', { exact: true })).toHaveCount(0);
  await expect(modal.getByText('оценка', { exact: true })).toHaveCount(0);
  await expect(modal.getByText('Средняя загрузка', { exact: true })).toHaveCount(0);
  await expect(modal.getByText('в среднем за', { exact: false })).toHaveCount(0);

  // Подписка без снимков — заглушка, а не нулевые шкалы.
  await expect(modal.getByText('Нет снимков квоты.', { exact: true })).toBeVisible({ timeout: 20_000 });
  await expect(modal.getByText('0 %', { exact: true })).toHaveCount(0);

  const real = errors.filter(e => !KNOWN_CONSOLE.some(re => re.test(e)));
  expect(real, 'консоль без неизвестных ошибок').toEqual([]);
});

test('2. Денежный прогноз «Хватит до оплаты» на месте', async ({ page }) => {
  const errors = collectConsoleErrors(page);
  await loginAs(page, USER, PASS, 'admin');
  await mockWorld(page);
  await openSpendTab(page);
  await page.getByRole('button', { name: 'Развёрнуто', exact: true }).click();

  const modal = page.locator('.cc-modal-card, .cc-sheet-card').last();
  await expect(modal.getByText(/Хватит до оплаты/).first()).toBeVisible({ timeout: 20_000 });
  console.log('ДЕНЕЖНЫЙ ПРОГНОЗ:', await modal.getByText(/Хватит до оплаты/).first().innerText());

  const real = errors.filter(e => !KNOWN_CONSOLE.some(re => re.test(e)));
  expect(real, 'консоль без неизвестных ошибок').toEqual([]);
});

test('3. Переключателя «Оплата Claude» нет, сервер отдаёт подписку', async ({ page }) => {
  const errors = collectConsoleErrors(page);
  await loginAs(page, USER, PASS, 'admin');
  await mockWorld(page);
  await openSpendTab(page);

  const modal = page.locator('.cc-modal-card, .cc-sheet-card').last();
  await expect(modal).toBeVisible({ timeout: 30_000 });
  // Переключателя режима оплаты Claude в разделе расхода нет.
  await expect(modal.getByText('Оплата Claude', { exact: false })).toHaveCount(0);
  await expect(modal.getByRole('radio', { name: /API-ключ/ })).toHaveCount(0);
  await expect(modal.getByRole('button', { name: 'Подписка', exact: true })).toHaveCount(0);

  // Сервер всегда отдаёт «subscription»: старое «api» в настройках недостижимо.
  const settings = await client.get<{ claudeBilling?: string }>('/api/settings');
  expect(settings.claudeBilling, 'режим оплаты Claude — только подписка').toBe('subscription');

  // Лёгкий срез лимитов прогноза не несёт — «раздел лимитов» прогноз не показывает.
  const limits = await client.get<Record<string, unknown>>('/api/usage?scope=limits');
  expect(limits.windowPaces ?? null, 'в лёгком scope=limits прогноза нет').toBeNull();

  const real = errors.filter(e => !KNOWN_CONSOLE.some(re => re.test(e)));
  expect(real, 'консоль без неизвестных ошибок').toEqual([]);
});

test('4. Не-админ: нет планов и нет запросов планов', async ({ page }) => {
  const errors = collectConsoleErrors(page);
  await loginAs(page, NON_ADMIN, 'qa-plain-12345', 'user');

  const calls: string[] = [];
  page.on('request', r => { if (r.url().includes('/api/usage/plans')) calls.push(r.url()); });

  await openSpendTab(page);
  const modal = page.locator('.cc-modal-card, .cc-sheet-card').last();
  await expect(modal).toBeVisible({ timeout: 30_000 });
  // Админских блоков планов на экране нет.
  await expect(modal.getByText('Задать план', { exact: true })).toHaveCount(0);
  await expect(modal.getByText('Изменить план', { exact: true })).toHaveCount(0);
  expect(calls.filter(u => u.includes('/api/usage/plans')), 'запрос планов не уходит').toEqual([]);

  const real = errors.filter(e => !KNOWN_CONSOLE.some(re => re.test(e)));
  expect(real, 'консоль без неизвестных ошибок').toEqual([]);
});
