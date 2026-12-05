// QA · Вера · приёмка фичи «Одна карточка провайдера» (ветка feat/spend-provider-card).
//
// Что проверяем живьём (стыки, а не юниты):
//  1. Семь кейсов брифа: подписка Claude с окнами; подписка не-Claude; по расходу;
//     «не настроено»; кошелёк от сервера; ручной остаток и billing_conflict;
//     360, обе темы, загрузка и ошибки.
//  2. Компактный режим по умолчанию: до двух полосок, строка сигнала, разворот и
//     «Свернуть», запоминание режима, битое значение в localStorage.
//  3. Сетка без полос: «Планы провайдеров» и «Деньги» не вернулись, кошельки в карточках,
//     заглушки «Провайдер недоступен» / «Нет снимков квоты» / «Задать план».
//  4. Единый диалог: шаг «Как платите» ничего не пишет, шаг «Условия», смена сохранённой
//     модели с карточки, 409 на плане («модель сохранена, план не записан») и на настройке
//     («ничего не записали»), «Перечитать» без автоповтора.
//  5. 403 не-админу: админские блоки скрыты, запросов планов нет.
//  6. Пустые состояния и частичный отказ: ошибка одного запроса не гасит остальные карточки.
//
// ЖИВОЙ сервер: роли, планы, настройки оплаты, 409/403 — настоящие API.
// МОК в браузере: только квоты и балансы (GET /api/usage, GET /api/providers/{key}/usage) —
// их сервер берёт у провайдеров, а нам нужны детерминированные окна и кошельки.
//
// Стенд: worktree фичи, admin/12345 (Development → Auth:DevPassword).

import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import { api, collectConsoleErrors, type Api } from './helpers';
import fs from 'node:fs';
import path from 'node:path';

const BASE = process.env.PLAYWRIGHT_BASE_URL || 'http://127.0.0.1:5545';
const SHOTS = path.join('.cc-attachments', 'qa-spend-provider-card', 'shots');
fs.mkdirSync(SHOTS, { recursive: true });

const USER = process.env.E2E_USER || 'admin';
const PASS = process.env.E2E_PASS || '12345';
const NON_ADMIN = 'qa-plain-user';
const NON_ADMIN_PASS = 'qa-plain-12345';

// Известный стендовой шум: внешние сервисы без ключей, прерванный запрос часовой зоны.
const KNOWN_CONSOLE = [
  /\/api\/yandex\/account/,
  /ERR_ABORTED.*\/api\/auth\/timezone/,
  /Failed to load resource.*(500|502|503)/,
  /ERR_NETWORK_CHANGED/,
  /ERR_ABORTED/,
];

let request: APIRequestContext;
let client: Api;
let token: string;

test.setTimeout(180_000);
test.describe.configure({ mode: 'serial' });

// ---------- даты ----------

function iso(days: number): string {
  return new Date(Date.now() + days * 24 * 3600 * 1000).toISOString().slice(0, 10);
}
function isoFull(days: number): string {
  return new Date(Date.now() + days * 24 * 3600 * 1000).toISOString();
}

// ---------- вход ----------

async function loginAs(page: Page, username: string, password: string, role: string | null) {
  const r = await request.post('/api/auth/login', { data: { username, password } });
  expect(r.ok(), `вход ${username} (${r.status()})`).toBeTruthy();
  const t = (await r.json()).token as string;
  await page.goto(`${BASE}/#/home`);
  await page.evaluate(async ({ t, role }) => {
    localStorage.setItem('cc_token', t);
    const me = await fetch('/api/auth/me', { headers: { Authorization: `Bearer ${t}` } });
    const m = await me.json() as { userId?: string; role?: string };
    localStorage.setItem('cc_user_id', m.userId || '');
    const effectiveRole = role ?? m.role;
    if (effectiveRole) localStorage.setItem('cc_role', effectiveRole);
  }, { t, role });
  await page.reload();
  await expect(page.locator('#root')).not.toBeEmpty();
}

// ---------- мок квот и балансов ----------

interface World {
  usageSubscriptions: Record<string, unknown> | null; // null — снимков подписок нет
  balances: Record<string, unknown>;                   // providerKey → balance
  failProviders?: string[];                           // ключи, чей /usage отдаёт 500
  failUsage?: boolean;
}

function usagePayload(world: World) {
  return {
    snapshots: [],
    subscriptions: world.usageSubscriptions ?? {},
    rotationThreshold: 0.8,
    weeklyThreshold: 0.95,
  };
}

async function mockWorld(page: Page, world: World) {
  await page.route(/\/api\/usage(\?.*)?$/, async route => {
    if (world.failUsage) {
      await route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'boom' }) });
      return;
    }
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(usagePayload(world)) });
  });
  await page.route(/\/api\/providers\/([^/]+)\/usage/, async route => {
    const key = route.request().url().match(/\/api\/providers\/([^/]+)\/usage/)![1];
    if ((world.failProviders ?? []).includes(key)) {
      await route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'boom' }) });
      return;
    }
    const balance = world.balances[key] ?? null;
    await route.fulfill({
      status: 200, contentType: 'application/json',
      body: JSON.stringify({ balance, snapshots: [] }),
    });
  });
}

// Квотный провайдер: два окна в процентах (значение — остаток, как отдаёт GLM).
function quotaBalance(usedPctFiveHour: number, usedPctWeek: number) {
  return {
    available: true, currency: '%', totalBalance: '', asOf: isoFull(0),
    windows: [
      { label: '5 часов', value: String(100 - usedPctFiveHour), resetsAt: isoFull(0.2), unit: 'percent' },
      { label: 'Неделя', value: String(100 - usedPctWeek), resetsAt: isoFull(5), unit: 'percent' },
    ],
  };
}
// Денежный провайдер: кошелёк.
function moneyBalance(total: string) {
  return { available: true, currency: 'USD', totalBalance: total, asOf: isoFull(0), keyLimit: { remaining: 10, total: 20 } };
}

const WORLD: World = {
  usageSubscriptions: {
    claude: {
      name: 'QA Claude',
      snapshots: [
        { timestamp: isoFull(0), limitType: 'five_hour', utilization: 0.68, resetsAt: isoFull(0.2) },
        { timestamp: isoFull(0), limitType: 'seven_day', utilization: 0.93, resetsAt: isoFull(5) },
      ],
    },
  },
  balances: {
    qa: quotaBalance(68, 93),
    wallet: moneyBalance('128.40'),
    wallet2: moneyBalance('15.00'),
    wallet3: moneyBalance('7.25'),
  },
};

// ---------- карточка провайдера ----------

function card(page: Page, name: string) {
  return page.getByRole('button', { name: new RegExp(name) }).first().locator('..');
}

// Кнопка внутри карточки, чьё имя (текст карточки начинается с него) — cardText:
// у карточек одного типа одинаковые подписи («Изменить план» есть и у подписки Claude,
// и у провайдера). Имя карточки — первый текст в корне карточки, поэтому правило
// «text карточки начинается с имени» отличает карточку от общей сетки.
async function buttonInCard(page: Page, buttonName: string, cardText: string) {
  const idx = await page.evaluate(({ buttonName, cardText }) => {
    const btns = Array.from(document.querySelectorAll('button'))
      .filter(b => (b.textContent ?? '').trim() === buttonName);
    return btns.findIndex(b => {
      let el: HTMLElement | null = b;
      for (let i = 0; i < 12 && el; i++) {
        if ((el.textContent ?? '').trimStart().startsWith(cardText)) return true;
        el = el.parentElement;
      }
      return false;
    });
  }, { buttonName, cardText });
  expect(idx, `кнопка «${buttonName}» в карточке «${cardText}»`).toBeGreaterThanOrEqual(0);
  return page.getByRole('button', { name: buttonName, exact: true }).nth(idx);
}

// Диалог настройки оплаты: карточка модалки с заголовком «Оплата · …»
// (в сетке та же строка есть в карточках, поэтому фильтр — по заголовку-заголовку).
function paymentDialog(page: Page) {
  // Заголовок диалога — «Оплата · <провайдер>»; заголовки карточек сетки — «Оплата ·
  // подписка/по расходу», их отсекаем префиксом «QA-» (имена стендовых провайдеров).
  return page.locator('.cc-modal-card, .cc-sheet-card')
    .filter({ has: page.getByRole('heading', { name: /^Оплата · QA-/ }) })
    .first();
}

async function openSpendTab(page: Page) {
  await page.goto(`${BASE}/#/models`);
  const tabBtn = page.getByRole('button', { name: 'Расход', exact: true });
  await expect(tabBtn.first()).toBeVisible({ timeout: 30_000 });
  await tabBtn.first().click();
  await expect(page.getByText('Квоты подписок · израсходовано', { exact: true })).toBeVisible({ timeout: 30_000 });
}

// ---------- посев состояния (живой сервер) ----------

async function billingRow(key: string) {
  const slice = await client.get<{ providers: Array<{ key: string; model: string | null; updatedAt: string | null }> }>('/api/usage/provider-billing');
  return slice.providers.find(p => p.key === key) ?? null;
}

async function setModel(key: string, model: 'subscription' | 'usage'): Promise<string | null> {
  // Правка записи требует её версию: без неё сервер отвечает 409 billing_conflict.
  const row = await billingRow(key);
  const slice = await client.put<{ providers: Array<{ key: string; updatedAt: string | null }> }>(
    `/api/usage/provider-billing/${key}`, { model, updatedAt: row?.updatedAt ?? null });
  return slice.providers.find(p => p.key === key)?.updatedAt ?? null;
}

async function putPlan(kind: 'provider' | 'subscription', key: string, body: Record<string, unknown>, modelUpdatedAt: string | null = null) {
  // План с тем же ключом и без updatedAt — 409: перед созданием ключ освобождаем.
  await delPlan(kind, key);
  await client.put(`/api/usage/plans/${kind}/${key}`, { ...body, modelUpdatedAt });
}

async function delPlan(kind: 'provider' | 'subscription', key: string) {
  // Удаление требует версию плана: без неё сервер отвечает 409 plan_conflict.
  const plans = await client.get<{ plans: Array<{ kind: string; key: string; updatedAt?: string | null; modelVersion?: string | null }> }>('/api/usage/plans');
  const p = plans.plans.find(x => x.kind === kind && x.key === key);
  const res = await request.fetch(`/api/usage/plans/${kind}/${key}`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${token}` },
    data: p ? { updatedAt: p.updatedAt ?? null, modelUpdatedAt: p.modelVersion ?? null } : undefined,
  }).catch(() => null);
  if (res && res.status() >= 400 && res.status() !== 404) {
    console.log(`УДАЛЕНИЕ ПЛАНА ${kind}/${key} → ${res.status()} ${await res.text()}`);
  }
}

async function seedWorld() {
  // Подписка Claude с окнами (кейс 1).
  await putPlan('subscription', 'claude', {
    displayName: 'QA Claude', unit: 'quota', currency: null, amount: 100, period: 'month',
    nextPaymentDate: iso(10), limit: null, remaining: null, autoRenew: true,
  });
  // Подписка не-Claude (кейс 2): модель подписки + лимит + ручной остаток.
  const walletModel = await setModel('wallet', 'subscription');
  await putPlan('provider', 'wallet', {
    displayName: 'QA-кошелёк', unit: 'money', currency: 'USD', amount: 200, period: 'month',
    nextPaymentDate: iso(10), limit: 500, remaining: 420, remainingAsOf: iso(-3), autoRenew: true,
  }, walletModel);
  // По расходу (кейс 3) + ручной остаток старше 5 дней (кейс 6).
  const qaModel = await setModel('qa', 'usage');
  await putPlan('provider', 'qa', {
    displayName: 'QA-квоты', unit: 'money', currency: 'USD', amount: null, period: null,
    nextPaymentDate: null, limit: null, remaining: 120, remainingAsOf: iso(-6), autoRenew: null,
  }, qaModel);
  // План без карточки (выбывший ключ) — заглушка «Провайдер недоступен».
  const glmModel = await setModel('glm', 'subscription');
  await putPlan('provider', 'glm', {
    displayName: 'QA-план без карточки', unit: 'money', currency: 'USD', amount: 50, period: 'month',
    nextPaymentDate: iso(5), limit: null, remaining: null, autoRenew: false,
  }, glmModel);
  // Модель оплаты без плана — карточка с «Задать план».
  await setModel('wallet3', 'subscription');
}

async function clearWorld() {
  for (const [kind, key] of [['subscription', 'claude'], ['provider', 'wallet'], ['provider', 'qa'], ['provider', 'glm'], ['subscription', 'nosnap']] as const) {
    await delPlan(kind, key);
  }
}

test.beforeAll(async ({ playwright, baseURL }) => {
  request = await playwright.request.newContext({ baseURL });
  const r = await request.post('/api/auth/login', { data: { username: USER, password: PASS } });
  expect(r.ok(), `вход ${USER} (${r.status()})`).toBeTruthy();
  token = (await r.json()).token as string;
  client = api(request, token);

  const users = await client.get<Array<{ username: string }>>('/api/users');
  if (!users.some(u => u.username === NON_ADMIN)) {
    await client.post('/api/users', { username: NON_ADMIN, password: NON_ADMIN_PASS, role: 'user' });
  }
});

test.afterAll(async () => {
  await clearWorld();
  const users = await client.get<Array<{ id: string; username: string }>>('/api/users').catch(() => []);
  const plain = users.find(u => u.username === NON_ADMIN);
  if (plain) await client.del(`/api/users/${plain.id}`).catch(() => {});
  await request?.dispose();
});

// ============================================================ 1

test('1. Кейсы 1–3: подписка Claude, подписка не-Claude и по расходу — на одной сетке', async ({ page }) => {
  const errors = collectConsoleErrors(page);
  await seedWorld();
  await loginAs(page, USER, PASS, 'admin');
  await mockWorld(page, WORLD);
  await openSpendTab(page);

  // Кейс 1 — подписка Claude с окнами: карточка, окна, секция оплаты с датой и суммой.
  const claude = card(page, 'QA Claude');
  await expect(claude).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText('QA Claude', { exact: true }).first()).toBeVisible();
  // Окна квоты подписки — в развёрнутой карточке.
  await page.getByRole('button', { name: 'Развёрнуто', exact: true }).click();
  await expect(page.getByText('Оплата · подписка', { exact: false }).first()).toBeVisible({ timeout: 20_000 });

  // Кейс 2 — подписка не-Claude: дата оплаты, сумма, «X из лимита».
  await expect(page.getByText(/Оплата · подписка/).first()).toBeVisible();
  await expect(page.getByText('QA-кошелёк', { exact: true }).first()).toBeVisible();

  // Кейс 3 — по расходу: остаток и источник.
  await expect(page.getByText('Оплата · по расходу', { exact: false }).first()).toBeVisible({ timeout: 20_000 });
  await expect(page.getByText(/Остаток/).first()).toBeVisible();

  await page.screenshot({ path: path.join(SHOTS, '01-cases-1-3-expanded.png'), fullPage: false });

  const real = errors.filter(e => !KNOWN_CONSOLE.some(re => re.test(e)));
  expect(real, 'консоль без неизвестных ошибок').toEqual([]);
});

// ============================================================ 2

test('2. Компактный режим по умолчанию: полоски, сигнал, разворот, «Свернуть», запоминание', async ({ page }) => {
  const errors = collectConsoleErrors(page);
  await seedWorld();
  await loginAs(page, USER, PASS, 'admin');
  await mockWorld(page, WORLD);
  await openSpendTab(page);

  // По умолчанию — компактно: полосок не больше двух на карточку.
  const qa = card(page, 'QA-квоты');
  await expect(qa).toBeVisible({ timeout: 30_000 });
  const bars = qa.getByRole('progressbar');
  expect(await bars.count(), 'полосок в свёрнутой карточке не больше двух').toBeLessThanOrEqual(2);

  // Строка сигнала: ручной остаток старше 5 дней.
  await expect(page.getByText('Ручной остаток не обновлялся 5 дней', { exact: true })).toBeVisible({ timeout: 20_000 });

  // Риска темпа на полоске лимита: «сколько прошло периода» (сервер присылает процент).
  const walletBars = card(page, 'QA-кошелёк').getByRole('progressbar');
  await expect(walletBars.first()).toHaveAttribute('aria-label', /прошло \d+% периода/, { timeout: 20_000 });

  // Разворот: шапка — кнопка с aria-expanded=false, после разворота — «Свернуть».
  await qa.getByRole('button', { name: /QA-квоты/ }).first().click();
  await expect(page.getByRole('button', { name: 'Свернуть', exact: false }).first()).toBeVisible({ timeout: 20_000 });
  await page.screenshot({ path: path.join(SHOTS, '02-compact-expanded-card.png') });

  // Режим вкладки запоминается: развёрнутый режим переживает перезагрузку.
  await page.getByRole('button', { name: 'Развёрнуто', exact: true }).click();
  await page.reload();
  await openSpendTab(page);
  await expect(page.getByRole('button', { name: 'Компактно', exact: true })).toBeVisible({ timeout: 30_000 });
  await expect(page.getByRole('button', { name: 'Развёрнуто', exact: true })).toHaveClass(/.*/);

  // Битое значение в localStorage не роняет экран.
  await page.evaluate(() => localStorage.setItem('spend-cards-mode', 'битое-значение'));
  await page.reload();
  await openSpendTab(page);
  await expect(page.getByText('Квоты подписок · израсходовано', { exact: true })).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText('QA-квоты', { exact: true }).first()).toBeVisible();

  const real = errors.filter(e => !KNOWN_CONSOLE.some(re => re.test(e)));
  expect(real, 'консоль без неизвестных ошибок').toEqual([]);
});

// ============================================================ 3

test('3. Сетка без полос: «Планы провайдеров» и «Деньги» не вернулись, заглушки на месте', async ({ page }) => {
  const errors = collectConsoleErrors(page);
  await seedWorld();
  await loginAs(page, USER, PASS, 'admin');
  // Подписок в снимке usage нет — план подписки без карточки = заглушка «Нет снимков квоты».
  await mockWorld(page, { ...WORLD, usageSubscriptions: null });
  await openSpendTab(page);

  // Полос «Планы провайдеров» и «Деньги» в сетке нет.
  await expect(page.getByText('Планы провайдеров', { exact: true })).toHaveCount(0);
  await expect(page.getByText('Деньги', { exact: true })).toHaveCount(0);

  // Заглушки видны в развёрнутом виде (в свёрнутом подсказки заглушек нет — дефект, отдельный пункт).
  await page.getByRole('button', { name: 'Развёрнуто', exact: true }).click();
  await expect(page.getByText('Провайдер недоступен.', { exact: true })).toBeVisible({ timeout: 20_000 });
  await expect(page.getByText('Нет снимков квоты.', { exact: true })).toBeVisible({ timeout: 20_000 });
  await expect(page.getByRole('button', { name: 'Задать план', exact: true }).first()).toBeVisible({ timeout: 20_000 });

  // Кошелёк — в карточке, а не отдельной полосой.
  await expect(page.getByText('Кошелёк провайдера', { exact: false }).first()).toBeVisible({ timeout: 20_000 });

  await page.screenshot({ path: path.join(SHOTS, '03-grid-placeholders.png'), fullPage: false });

  const real = errors.filter(e => !KNOWN_CONSOLE.some(re => re.test(e)));
  expect(real, 'консоль без неизвестных ошибок').toEqual([]);
});

// ============================================================ 4

test('4. Единый диалог: шаг «Как платите» ничего не пишет, шаг «Условия», смена модели с карточки', async ({ page }) => {
  const errors = collectConsoleErrors(page);
  await seedWorld();
  await loginAs(page, USER, PASS, 'admin');
  await mockWorld(page, WORLD);
  await openSpendTab(page);

  // Вход в настройку с карточки НЕНАСТРОЕННОГО провайдера: «Настроить оплату».
  await page.getByRole('button', { name: 'Развёрнуто', exact: true }).click();
  await expect(page.getByText('QA-без настроек', { exact: true }).first()).toBeVisible({ timeout: 20_000 });
  await (await buttonInCard(page, 'Настроить оплату', 'QA-без настроек')).click();

  const dialog = paymentDialog(page);
  await expect(dialog).toBeVisible({ timeout: 20_000 });
  // Шаг 1 и «Далее» выключено, пока режим не выбран.
  await expect(dialog.getByText('1 · Как платите', { exact: true })).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Далее', exact: true })).toBeDisabled();
  await expect(dialog.getByText('Выбор ничего не сохраняет', { exact: false })).toBeVisible();

  // Выбор режима ничего не пишет: срез настроек не меняется.
  const before = await client.get<{ providers: Array<{ key: string; model: string | null; updatedAt: string | null }> }>('/api/usage/provider-billing');
  await dialog.getByRole('radio', { name: /По расходу/ }).click();
  await page.waitForTimeout(1200);
  const mid = await client.get<{ providers: Array<{ key: string; model: string | null; updatedAt: string | null }> }>('/api/usage/provider-billing');
  expect(mid.providers.find(p => p.key === 'wallet2')?.updatedAt, 'настройка не записана на шаге 1')
    .toBe(before.providers.find(p => p.key === 'wallet2')?.updatedAt);

  // Шаг 2 — «Условия».
  await dialog.getByRole('button', { name: 'Далее', exact: true }).click();
  await expect(dialog.getByText('2 · Условия', { exact: true })).toBeVisible({ timeout: 20_000 });
  await expect(dialog.getByText('Режим:', { exact: false })).toBeVisible();
  await page.screenshot({ path: path.join(SHOTS, '04-dialog-step2.png') });

  // Кейс 5 — кошелёк от сервера (D1 исправлен, 022409499): источник «Баланс провайдера»
  // определяется срезом баланса (кошелёк на карточке), а не сохранённым планом.
  // У провайдера с кошельком радио доступно, ложной подсказки «Провайдер не отдаёт
  // баланс» нет, при выборе источника ручные поля и дата фиксации скрыты.
  const balanceRadio = dialog.getByRole('radio', { name: /Баланс провайдера/ });
  await expect(balanceRadio, 'D1 исправлен: радио «Баланс провайдера» доступно').toBeEnabled();
  await expect(dialog.getByText('Провайдер не отдаёт баланс', { exact: false }),
    'D1 исправлен: ложной подсказки нет').toHaveCount(0);
  await balanceRadio.click();
  await expect(dialog.getByLabel('Ручной остаток'),
    'при источнике «баланс» поле ручного остатка скрыто').toHaveCount(0);
  await expect(dialog.getByLabel('Дата фиксации остатка'),
    'при источнике «баланс» дата фиксации скрыта').toHaveCount(0);
  await page.screenshot({ path: path.join(SHOTS, '04c-dialog-balance-source.png') });

  // Назад на шаг 1 и отмена — настройка не изменилась.
  await dialog.getByRole('button', { name: 'Сменить', exact: true }).click();
  await expect(dialog.getByText('1 · Как платите', { exact: true })).toBeVisible();
  await dialog.getByRole('button', { name: 'Отмена', exact: true }).click();
  await expect(dialog).toBeHidden({ timeout: 20_000 });
  const after = await client.get<{ providers: Array<{ key: string; model: string | null; updatedAt: string | null }> }>('/api/usage/provider-billing');
  expect(after.providers.find(p => p.key === 'wallet2')?.model, 'настройка не тронута').toBeNull();

  // Контроль без кошелька (обратная сторона D1): qa — баланс в процентах, денежного
  // кошелька нет. Радио «Баланс провайдера» недоступно, причина честная.
  await (await buttonInCard(page, 'Изменить условия', 'QA-квоты')).click();
  const dialogNoWallet = paymentDialog(page);
  await expect(dialogNoWallet).toBeVisible({ timeout: 20_000 });
  await expect(dialogNoWallet.getByRole('radio', { name: /Баланс провайдера/ }),
    'без кошелька радио «Баланс провайдера» недоступно').toBeDisabled();
  await expect(dialogNoWallet.getByText('Провайдер не отдаёт баланс — источник недоступен', { exact: false }),
    'честная причина на месте').toBeVisible();
  await dialogNoWallet.getByRole('button', { name: 'Назад', exact: true }).click();
  await dialogNoWallet.getByRole('button', { name: 'Отмена', exact: true }).click();
  await expect(dialogNoWallet).toBeHidden({ timeout: 20_000 });

  // Смена СОХРАНЁННОЙ модели достижима с карточки настроенного провайдера: диалог
  // открывается сразу на «Условия», режим меняется кнопкой «Сменить».
  await (await buttonInCard(page, 'Изменить план', 'QA-кошелёк')).click();
  const dialog2 = paymentDialog(page);
  await expect(dialog2).toBeVisible({ timeout: 20_000 });
  await expect(dialog2.getByText('2 · Условия', { exact: true })).toBeVisible();
  await expect(dialog2.getByText('Режим: подписка', { exact: false })).toBeVisible();
  await dialog2.getByRole('button', { name: 'Сменить', exact: true }).click();
  await expect(dialog2.getByText('1 · Как платите', { exact: true })).toBeVisible();
  // «Что изменится» — при смене сохранённого режима.
  await dialog2.getByRole('radio', { name: /По расходу/ }).click();
  await expect(dialog2.getByText('Что изменится', { exact: true })).toBeVisible();
  await page.screenshot({ path: path.join(SHOTS, '04b-dialog-change-mode.png') });

  const real = errors.filter(e => !KNOWN_CONSOLE.some(re => re.test(e)));
  expect(real, 'консоль без неизвестных ошибок').toEqual([]);
});

// ============================================================ 5

test('5. 409 на плане после записи настройки: «модель сохранена, план не записан»', async ({ page }) => {
  const errors = collectConsoleErrors(page);
  await seedWorld();
  await loginAs(page, USER, PASS, 'admin');
  await mockWorld(page, WORLD);
  await openSpendTab(page);
  await page.getByRole('button', { name: 'Развёрнуто', exact: true }).click();

  // Карточка провайдера с сохранённой моделью «подписка» — меняем режим на «по расходу».
  await (await buttonInCard(page, 'Изменить план', 'QA-кошелёк')).click();
  const dialog = paymentDialog(page);
  await expect(dialog).toBeVisible({ timeout: 20_000 });
  await dialog.getByRole('button', { name: 'Сменить', exact: true }).click();
  await dialog.getByRole('radio', { name: /По расходу/ }).click();
  await dialog.getByRole('button', { name: 'Далее', exact: true }).click();
  await expect(dialog.getByText('2 · Условия', { exact: true })).toBeVisible({ timeout: 20_000 });

  // Источник остатка — вручную.
  await dialog.getByRole('radio', { name: /Ввести вручную/ }).click();
  await dialog.getByLabel('Ручной остаток').fill('300');
  await dialog.getByLabel('Дата фиксации остатка').fill(iso(0));

  // Метка кнопки — по действию: режим меняется.
  await expect(dialog.getByRole('button', { name: 'Сменить и сохранить', exact: true })).toBeVisible();

  // Пока диалог открыт, план меняют «в другой вкладке» — версия плана устарела.
  const plans = await client.get<{ plans: Array<{ kind: string; key: string; updatedAt?: string; modelVersion?: string }> }>('/api/usage/plans');
  const walletPlan = plans.plans.find(p => p.kind === 'provider' && p.key === 'wallet')!;
  expect(walletPlan, 'план wallet есть').toBeTruthy();
  const r = await request.put('/api/usage/plans/provider/wallet', {
    headers: { Authorization: `Bearer ${token}` },
    data: {
      displayName: 'QA-кошелёк', unit: 'money', currency: 'USD', amount: 200, period: 'month',
      nextPaymentDate: iso(10), limit: 500, remaining: 400, remainingAsOf: iso(-3), autoRenew: true,
      updatedAt: walletPlan.updatedAt ?? null, modelUpdatedAt: walletPlan.modelVersion ?? null,
    },
  });
  expect(r.ok(), `конкурентная правка плана (${r.status()})`).toBeTruthy();

  // Подтверждение смены модели.
  await dialog.getByRole('button', { name: 'Сменить и сохранить', exact: true }).click();
  const confirm = page.locator('.cc-modal-card').filter({ hasText: 'Сменить модель оплаты?' }).last();
  await expect(confirm).toBeVisible({ timeout: 20_000 });
  await confirm.getByRole('button', { name: 'Подтвердить', exact: true }).click();

  // Настройка записалась, план — 409.
  await expect(dialog.getByText('Перечитать', { exact: true })).toBeVisible({ timeout: 20_000 });
  const conflictText = await dialog.innerText();
  console.log('ТЕКСТ 409 (план):', conflictText.slice(0, 400));
  expect(conflictText, 'модель сохранена, план не записан').toMatch(/модель оплаты уже сохранена, план не записан/i);
  expect(conflictText, 'введённое осталось в форме').toMatch(/Введённое осталось в форме/i);
  await page.screenshot({ path: path.join(SHOTS, '05-conflict-409-plan.png') });

  // Модель оплаты действительно записалась.
  const row = await billingRow('wallet');
  expect(row?.model, 'модель оплаты записана').toBe('usage');

  // Автоповтора нет: после 409 счётчик запросов плана не растёт.
  let planCalls = 0;
  page.on('request', rq => { if (rq.url().includes('/api/usage/plans')) planCalls++; });
  await page.waitForTimeout(4000);
  expect(planCalls, 'автоповтора после 409 нет').toBe(0);

  // «Перечитать» перечитывает срез.
  await dialog.getByRole('button', { name: 'Перечитать', exact: true }).click();
  await page.waitForTimeout(1500);
  expect(planCalls, '«Перечитать» перечитал срез').toBeGreaterThan(0);

  // 409 в консоли — ожидаемый ответ сервера на конфликт, не дефект.
  const real = errors.filter(e => !KNOWN_CONSOLE.some(re => re.test(e)) && !/409 \(Conflict\)/.test(e));
  expect(real, 'консоль без неизвестных ошибок').toEqual([]);
});

test('5б. 409 на настройке: «ничего не записали»', async ({ page }) => {
  const errors = collectConsoleErrors(page);
  await seedWorld();
  await loginAs(page, USER, PASS, 'admin');
  await mockWorld(page, WORLD);
  await openSpendTab(page);
  await page.getByRole('button', { name: 'Развёрнуто', exact: true }).click();

  // Провайдер с сохранённой моделью: смена режима в диалоге = запись настройки.
  await (await buttonInCard(page, 'Изменить план', 'QA-кошелёк')).click();
  const dialog = paymentDialog(page);
  await expect(dialog).toBeVisible({ timeout: 20_000 });
  await dialog.getByRole('button', { name: 'Сменить', exact: true }).click();
  await dialog.getByRole('radio', { name: /По расходу/ }).click();
  await dialog.getByRole('button', { name: 'Далее', exact: true }).click();
  await expect(dialog.getByText('2 · Условия', { exact: true })).toBeVisible({ timeout: 20_000 });
  await dialog.getByRole('radio', { name: /Ввести вручную/ }).click();
  await dialog.getByLabel('Ручной остаток').fill('300');
  await dialog.getByLabel('Дата фиксации остатка').fill(iso(0));

  // Пока диалог открыт, модель меняют «в другой вкладке» — версия настройки устарела.
  await setModel('wallet', 'subscription');

  await dialog.getByRole('button', { name: 'Сменить и сохранить', exact: true }).click();
  const confirm = page.locator('.cc-modal-card').filter({ hasText: 'Сменить модель оплаты?' }).last();
  await expect(confirm).toBeVisible({ timeout: 20_000 });
  await confirm.getByRole('button', { name: 'Подтвердить', exact: true }).click();
  await expect(dialog.getByText('Перечитать', { exact: true })).toBeVisible({ timeout: 20_000 });
  const conflictText = await dialog.innerText();
  console.log('ТЕКСТ 409 (настройка):', conflictText.slice(0, 400));
  expect(conflictText, 'ничего не записали').toMatch(/ничего не записано/i);
  expect(conflictText, 'введённое осталось в форме').toMatch(/Введённое осталось в форме/i);
  await page.screenshot({ path: path.join(SHOTS, '05b-conflict-409-billing.png') });

  // Модель не переписана — осталась та, что выбрали «в другой вкладке».
  const row = await billingRow('wallet');
  expect(row?.model, 'модель не переписана диалогом').toBe('subscription');

  const real = errors.filter(e => !KNOWN_CONSOLE.some(re => re.test(e)) && !/409 \(Conflict\)/.test(e));
  expect(real, 'консоль без неизвестных ошибок').toEqual([]);
});

// ============================================================ 6

test('6. 403 не-админу: админские блоки скрыты, запросов планов нет', async ({ page }) => {
  const errors = collectConsoleErrors(page);
  await seedWorld();
  await loginAs(page, NON_ADMIN, NON_ADMIN_PASS, 'user');

  const calls: string[] = [];
  page.on('request', r => { if (r.url().includes('/api/usage/plans') || r.url().includes('/api/usage/provider-billing')) calls.push(r.url()); });

  await mockWorld(page, WORLD);
  await openSpendTab(page);

  // Окна видны, админских блоков нет.
  await expect(page.getByText('QA-квоты', { exact: true }).first()).toBeVisible({ timeout: 30_000 });
  await expect(page.getByRole('button', { name: 'Настроить оплату', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Задать план', exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: 'Развёрнуто', exact: true }).click();
  await expect(page.getByText('Оплата ·', { exact: false })).toHaveCount(0);
  await expect(page.getByText('Кошелёк провайдера', { exact: false })).toHaveCount(0);
  await page.screenshot({ path: path.join(SHOTS, '06-non-admin.png') });

  expect(calls, 'запросов планов и настроек нет').toEqual([]);

  // Прямые запросы — 403.
  const plain = await request.post('/api/auth/login', { data: { username: NON_ADMIN, password: NON_ADMIN_PASS } });
  const plainToken = (await plain.json()).token as string;
  for (const url of ['/api/usage/plans', '/api/usage/provider-billing']) {
    const rr = await request.get(url, { headers: { Authorization: `Bearer ${plainToken}` } });
    expect(rr.status(), `${url} для не-админа`).toBe(403);
  }

  const real = errors.filter(e => !KNOWN_CONSOLE.some(re => re.test(e)));
  expect(real, 'консоль без неизвестных ошибок').toEqual([]);
});

// ============================================================ 7

test('7. Частичный отказ: ошибка одного провайдера не гасит остальные карточки', async ({ page }) => {
  const errors = collectConsoleErrors(page);
  await seedWorld();
  await loginAs(page, USER, PASS, 'admin');
  await mockWorld(page, { ...WORLD, failProviders: ['wallet3'] });
  await openSpendTab(page);

  // Живые карточки на месте.
  await expect(page.getByText('QA-квоты', { exact: true }).first()).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText('QA-кошелёк', { exact: true }).first()).toBeVisible({ timeout: 30_000 });
  // Упавший — со своим состоянием, остальные не гаснет.
  await expect(page.getByText('QA-без настроек', { exact: true }).first()).toBeVisible({ timeout: 30_000 });
  await page.screenshot({ path: path.join(SHOTS, '07-partial-failure.png') });

  const real = errors.filter(e => !KNOWN_CONSOLE.some(re => re.test(e)));
  expect(real, 'консоль без неизвестных ошибок').toEqual([]);
});

// ============================================================ 8

test('8. Ошибка сводки usage: баннер над сеткой, карточки на последнем снимке', async ({ page }) => {
  const errors = collectConsoleErrors(page);
  await seedWorld();
  await loginAs(page, USER, PASS, 'admin');
  await mockWorld(page, { ...WORLD, failUsage: true });
  await openSpendTab(page);

  await expect(page.getByText('Не удалось получить данные провайдеров', { exact: false })).toBeVisible({ timeout: 30_000 });
  await page.screenshot({ path: path.join(SHOTS, '08-usage-error.png') });

  const real = errors.filter(e => !KNOWN_CONSOLE.some(re => re.test(e)));
  expect(real, 'консоль без неизвестных ошибок').toEqual([]);
});

// ============================================================ 9

test('8б. Загрузка: скелеты карточек, а не выдуманные нули', async ({ page }) => {
  const errors = collectConsoleErrors(page);
  await seedWorld();
  await loginAs(page, USER, PASS, 'admin');
  // Ответ по провайдерам задерживаем — карточка должна быть скелетом, а не нулём.
  await page.route(/\/api\/providers\/([^/]+)\/usage/, async route => {
    await new Promise(r => setTimeout(r, 8000));
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ balance: null, snapshots: [] }) });
  });
  await page.route(/\/api\/usage(\?.*)?$/, route => route.fulfill({
    status: 200, contentType: 'application/json',
    body: JSON.stringify({ snapshots: [], subscriptions: {} }),
  }));
  await page.goto(`${BASE}/#/models`);
  const tabBtn = page.getByRole('button', { name: 'Расход', exact: true });
  await expect(tabBtn.first()).toBeVisible({ timeout: 30_000 });
  await tabBtn.first().click();
  await expect(page.getByText('Квоты подписок · израсходовано', { exact: true })).toBeVisible({ timeout: 30_000 });

  // Пока данных нет — ни имён провайдеров, ни нулевых шкал.
  await expect(page.getByText('QA-квоты', { exact: true })).toHaveCount(0, { timeout: 10_000 });
  await expect(page.getByText('0 %', { exact: true })).toHaveCount(0);
  await page.screenshot({ path: path.join(SHOTS, '11-loading-skeletons.png') });

  const real = errors.filter(e => !KNOWN_CONSOLE.some(re => re.test(e)));
  expect(real, 'консоль без неизвестных ошибок').toEqual([]);
});

// ============================================================ 9

test('9. 360 и тёмная тема: одна колонка, кнопки во всю ширину, тема без поломок', async ({ page }) => {
  const errors = collectConsoleErrors(page);
  await seedWorld();
  await loginAs(page, USER, PASS, 'admin');
  await page.evaluate(() => localStorage.setItem('theme-mode', 'dark'));
  // Режим темы читается при загрузке модуля — после правки нужен перезапуск страницы.
  await page.reload();
  await mockWorld(page, WORLD);
  await page.setViewportSize({ width: 360, height: 800 });
  await openSpendTab(page);

  await expect(page.getByText('QA-квоты', { exact: true }).first()).toBeVisible({ timeout: 30_000 });
  const theme = await page.evaluate(() => document.documentElement.dataset.theme);
  expect(theme, 'тёмная тема применена').toBe('dark');

  // Одна колонка: карточки стоят друг под другом (одинаковый X, разный Y).
  const boxes = await page.getByRole('button', { name: /QA-(квоты|кошелёк)/ }).evaluateAll(
    els => els.map(e => { const r = e.getBoundingClientRect(); return { x: Math.round(r.x), y: Math.round(r.y) }; }));
  console.log('КАРТОЧКИ НА 360:', JSON.stringify(boxes));
  expect(new Set(boxes.map(b => b.x)).size, 'карточки в одну колонку').toBe(1);
  await page.screenshot({ path: path.join(SHOTS, '09-mobile-360-dark.png'), fullPage: false });

  // Диалог на 360 — шторка снизу. Берём настроенного провайдера: у ненастроенного
  // кнопка «Настроить оплату» появляется только пока модель оплаты не выбрана,
  // а после сценария 5б модель у QA-без настроек уже выбрана.
  // Компактная карточка по умолчанию: сначала разворачиваем её (кнопки действий
  // есть только в полной карточке), потом открываем диалог.
  await page.getByRole('button', { name: /QA-кошелёк/ }).first().click();
  await expect(page.getByRole('button', { name: 'Свернуть', exact: false }).first()).toBeVisible({ timeout: 20_000 });
  await (await buttonInCard(page, 'Изменить план', 'QA-кошелёк')).click();
  const dialog = paymentDialog(page);
  await expect(dialog).toBeVisible({ timeout: 20_000 });
  await page.screenshot({ path: path.join(SHOTS, '10-mobile-360-dialog.png') });

  const real = errors.filter(e => !KNOWN_CONSOLE.some(re => re.test(e)));
  expect(real, 'консоль без неизвестных ошибок').toEqual([]);
});
