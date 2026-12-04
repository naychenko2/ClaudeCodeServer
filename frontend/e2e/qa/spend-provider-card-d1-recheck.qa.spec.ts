// QA · Вера · повторная проверка D1 (задача 22e77191, фича «Одна карточка провайдера»).
//
// Дефект D1 (вердикт 7b66ca96, returned): «Источник „Баланс провайдера“ в режиме
// „по расходу“ недоступен у провайдера с кошельком; причина в тексте ложная».
// Доработка: 022409499 (доступность по срезу баланса, а не по сохранённому плану).
//
// Сценарии:
//  S1. Ненастроенный провайдер с кошельком (wallet2 «QA-без настроек», мок-баланс 15 $):
//      «Настроить оплату» → «По расходу» → «Далее» → «Условия»: радио «Баланс провайдера»
//      ДОСТУПНО, ложной подсказки «Провайдер не отдаёт баланс» нет, при выборе источник
//      «Остаток по данным провайдера» показан, ручные поля неактивны.
//  S2. Уже настроенный провайдер с кошельком (wallet «QA-кошелёк», модель usage + ручной
//      план — тот случай, что ломал прежнюю проверку): «Изменить план» → «Условия»:
//      радио ДОСТУПНО, ложной подсказки нет.
//  S3. Контроль: провайдер БЕЗ кошелька (qa «QA-квоты», баланс в %): радио НЕДОСТУПНО
//      с честной причиной «Провайдер не отдаёт баланс — источник недоступен».
//
// ЖИВОЙ сервер: настройки оплаты, планы. МОК в браузере: квоты и балансы (как в приёмочном
// спек 3c0f5dde1). Стенд: worktree фичи, admin/12345 (Development → Auth:DevPassword).

import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import { api, collectConsoleErrors, type Api } from './helpers';
import fs from 'node:fs';
import path from 'node:path';

const BASE = process.env.PLAYWRIGHT_BASE_URL || 'http://127.0.0.1:5545';
const SHOTS = '/home/an/Sources/ClaudeCodeServer/.cc-attachments/qa-d1-recheck/shots';
fs.mkdirSync(SHOTS, { recursive: true });

const USER = process.env.E2E_USER || 'admin';
const PASS = process.env.E2E_PASS || '12345';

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

function iso(days: number): string {
  return new Date(Date.now() + days * 24 * 3600 * 1000).toISOString().slice(0, 10);
}
function isoFull(days: number): string {
  return new Date(Date.now() + days * 24 * 3600 * 1000).toISOString();
}

async function loginAs(page: Page, username: string, password: string) {
  const r = await request.post('/api/auth/login', { data: { username, password } });
  expect(r.ok(), `вход ${username} (${r.status()})`).toBeTruthy();
  const t = (await r.json()).token as string;
  await page.goto(`${BASE}/#/home`);
  await page.evaluate(async ({ t }) => {
    localStorage.setItem('cc_token', t);
    const me = await fetch('/api/auth/me', { headers: { Authorization: `Bearer ${t}` } });
    const m = await me.json() as { userId?: string; role?: string };
    localStorage.setItem('cc_user_id', m.userId || '');
    if (m.role) localStorage.setItem('cc_role', m.role);
  }, { t });
  await page.reload();
  await expect(page.locator('#root')).not.toBeEmpty();
}

// ---------- мок квот и балансов (тот же мир, что в приёмочном спек) ----------

interface World {
  balances: Record<string, unknown>;
}

function quotaBalance() {
  return {
    available: true, currency: '%', totalBalance: '', asOf: isoFull(0),
    windows: [
      { label: '5 часов', value: '32', resetsAt: isoFull(0.2), unit: 'percent' },
      { label: 'Неделя', value: '7', resetsAt: isoFull(5), unit: 'percent' },
    ],
  };
}
function moneyBalance(total: string) {
  return { available: true, currency: 'USD', totalBalance: total, asOf: isoFull(0), keyLimit: { remaining: 10, total: 20 } };
}

const WORLD: World = {
  balances: {
    qa: quotaBalance(),
    wallet: moneyBalance('128.40'),
    wallet2: moneyBalance('15.00'),
    wallet3: moneyBalance('7.25'),
  },
};

async function mockWorld(page: Page, world: World) {
  await page.route(/\/api\/usage(\?.*)?$/, async route => {
    await route.fulfill({
      status: 200, contentType: 'application/json',
      body: JSON.stringify({ snapshots: [], subscriptions: {}, rotationThreshold: 0.8, weeklyThreshold: 0.95 }),
    });
  });
  await page.route(/\/api\/providers\/([^/]+)\/usage/, async route => {
    const key = route.request().url().match(/\/api\/providers\/([^/]+)\/usage/)![1];
    const balance = world.balances[key] ?? null;
    await route.fulfill({
      status: 200, contentType: 'application/json',
      body: JSON.stringify({ balance, snapshots: [] }),
    });
  });
}

// ---------- карточки и диалог (как в приёмочном спек) ----------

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

function paymentDialog(page: Page) {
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

async function setModel(key: string, model: 'subscription' | 'usage' | null): Promise<string | null> {
  const row = await billingRow(key);
  const slice = await client.put<{ providers: Array<{ key: string; updatedAt: string | null }> }>(
    `/api/usage/provider-billing/${key}`, { model, updatedAt: row?.updatedAt ?? null });
  return slice.providers.find(p => p.key === key)?.updatedAt ?? null;
}

async function delPlan(kind: 'provider' | 'subscription', key: string) {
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

async function putPlan(kind: 'provider' | 'subscription', key: string, body: Record<string, unknown>, modelUpdatedAt: string | null = null) {
  await delPlan(kind, key);
  await client.put(`/api/usage/plans/${kind}/${key}`, { ...body, modelUpdatedAt });
}

test.beforeAll(async ({ playwright, baseURL }) => {
  request = await playwright.request.newContext({ baseURL });
  const r = await request.post('/api/auth/login', { data: { username: USER, password: PASS } });
  expect(r.ok(), `вход ${USER} (${r.status()})`).toBeTruthy();
  token = (await r.json()).token as string;
  client = api(request, token);
});

test.afterAll(async () => {
  // Уборка: планы и модели оплаты, которые сеяли сценарии.
  for (const key of ['wallet', 'qa', 'wallet2']) {
    await delPlan('provider', key).catch(() => {});
    await setModel(key, null).catch(() => {});
  }
  await request?.dispose();
});

// ---------- общий блок проверок D1 на шаге «Условия» ----------

// Диалог в режиме «по расходу» на шаге «Условия» (ProviderPaymentDialog.tsx:432-505):
// радио «Баланс провайдера» доступно (balanceGiven по кошельку среза), честная подсказка
// «Прогноз использует баланс по данным провайдера», ложной подсказки нет. При выборе
// источника «баланс» ручные поля и дата скрыты (рендерятся только для manual/limit);
// контроль — при «Ввести вручную» появляются. Возвращает текст диалога для отчёта.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function checkBalanceSourceAvailable(dialog: any, tag: string) {
  const balanceRadio = dialog.getByRole('radio', { name: /Баланс провайдера/ });
  await expect(balanceRadio, `${tag}: радио «Баланс провайдера» доступно`).toBeEnabled();
  await expect(dialog.getByText('Провайдер не отдаёт баланс', { exact: false }),
    `${tag}: ложной подсказки «Провайдер не отдаёт баланс» нет`).toHaveCount(0);
  await expect(dialog.getByText('Прогноз использует баланс по данным провайдера', { exact: false }),
    `${tag}: честная подсказка источника на месте`).toBeVisible();

  await balanceRadio.click();
  const pg = dialog.page();
  await pg.waitForTimeout(300);
  console.log(`${tag}: ДАМП ПОСЛЕ КЛИКА НА БАЛАНС:`, (await dialog.innerText()).slice(0, 800));
  await pg.screenshot({ path: path.join(SHOTS, `${tag}-after-balance-click.png`) });
  await expect(dialog.getByLabel('Ручной остаток'),
    `${tag}: при источнике «баланс» поле ручного остатка скрыто`).toHaveCount(0);
  await expect(dialog.getByLabel('Дата фиксации остатка'),
    `${tag}: при источнике «баланс» дата фиксации скрыта`).toHaveCount(0);
  await expect(dialog.getByLabel('Лимит, $'),
    `${tag}: при источнике «баланс» поле лимита скрыто`).toHaveCount(0);

  // Контроль: скрытие не глобальное — при «Ввести вручную» поля появляются.
  await dialog.getByRole('radio', { name: /Ввести вручную/ }).click();
  await expect(dialog.getByLabel('Ручной остаток'), `${tag}: при «Ввести вручную» поле появляется`).toBeVisible({ timeout: 10_000 });
  await expect(dialog.getByLabel('Дата фиксации остатка'), `${tag}: при «Ввести вручную» дата появляется`).toBeVisible();
  await dialog.getByRole('radio', { name: /Баланс провайдера/ }).click();
  await expect(dialog.getByLabel('Ручной остаток'), `${tag}: возврат к «балансу» снова скрывает поля`).toHaveCount(0);
  return dialog.innerText();
}

// ============================================================ S1

test('S1. Ненастроенный провайдер с кошельком: «Баланс провайдера» доступен в «по расходу»', async ({ page }) => {
  const errors = collectConsoleErrors(page);
  // Провайдер должен быть ненастроен: сбрасываем модель, если осталась от прошлого прогона.
  const row = await billingRow('wallet2');
  console.log('S1: wallet2 до посева:', JSON.stringify(row));
  if (row?.model) await setModel('wallet2', null);
  await delPlan('provider', 'wallet2');

  await loginAs(page, USER, PASS);
  await mockWorld(page, WORLD);
  await openSpendTab(page);
  await page.getByRole('button', { name: 'Развёрнуто', exact: true }).click();

  // Кошелёк виден на карточке — сервер его отдаёт (предусловие D1).
  await expect(page.getByText('Кошелёк провайдера', { exact: false }).first(),
    'S1: кошелёк провайдера виден на карточке').toBeVisible({ timeout: 20_000 });

  await (await buttonInCard(page, 'Настроить оплату', 'QA-без настроек')).click();
  const dialog = paymentDialog(page);
  await expect(dialog).toBeVisible({ timeout: 20_000 });

  // Шаг «Как платите» → «По расходу» → «Далее» → «Условия».
  await dialog.getByRole('radio', { name: /По расходу/ }).click();
  await dialog.getByRole('button', { name: 'Далее', exact: true }).click();
  await expect(dialog.getByText('2 · Условия', { exact: true })).toBeVisible({ timeout: 20_000 });
  await expect(dialog.getByText('Откуда брать остаток', { exact: false })).toBeVisible();

  const text = await checkBalanceSourceAvailable(dialog, 'S1');
  console.log('S1: ТЕКСТ ДИАЛОГА (Условия):', text.slice(0, 600));
  await page.screenshot({ path: path.join(SHOTS, 's1-balance-available.png') });

  // Отмена — ничего не записано.
  // На шаге «Условия» в футере «Назад/Сохранить»: назад на шаг 1, там «Отмена».
  await dialog.getByRole('button', { name: 'Назад', exact: true }).click();
  await dialog.getByRole('button', { name: 'Отмена', exact: true }).click();
  await expect(dialog).toBeHidden({ timeout: 20_000 });
  const after = await billingRow('wallet2');
  expect(after?.model, 'S1: настройка не записана после отмены').toBeFalsy();

  const real = errors.filter(e => !KNOWN_CONSOLE.some(re => re.test(e)));
  expect(real, 'консоль без неизвестных ошибок').toEqual([]);
});

// ============================================================ S2

test('S2. Настроенный провайдер с кошельком (план с ручным остатком): источник доступен', async ({ page }) => {
  const errors = collectConsoleErrors(page);
  // Тот случай, что ломал прежнюю проверку: сохранённая модель usage, план БЕЗ ссылки на
  // баланс (ручной остаток) — balanceGiven по плану был false при живом кошельке.
  const modelUpdatedAt = await setModel('wallet', 'usage');
  await putPlan('provider', 'wallet', {
    displayName: 'QA-кошелёк', unit: 'money', currency: 'USD', amount: null, period: null,
    nextPaymentDate: null, limit: null, remaining: 120, remainingAsOf: iso(-6), autoRenew: null,
  }, modelUpdatedAt);

  await loginAs(page, USER, PASS);
  await mockWorld(page, WORLD);
  await openSpendTab(page);
  await page.getByRole('button', { name: 'Развёрнуто', exact: true }).click();

  await (await buttonInCard(page, 'Изменить условия', 'QA-кошелёк')).click();
  const dialog = paymentDialog(page);
  await expect(dialog).toBeVisible({ timeout: 20_000 });
  // Диалог настроенного провайдера открывается сразу на «Условия» в режиме «по расходу».
  await expect(dialog.getByText('2 · Условия', { exact: true })).toBeVisible({ timeout: 20_000 });
  await expect(dialog.getByText('Режим: по расходу', { exact: false })).toBeVisible();

  const text = await checkBalanceSourceAvailable(dialog, 'S2');
  console.log('S2: ТЕКСТ ДИАЛОГА (Условия):', text.slice(0, 600));
  await page.screenshot({ path: path.join(SHOTS, 's2-configured-balance-available.png') });

  // На шаге «Условия» в футере «Назад/Сохранить»: назад на шаг 1, там «Отмена».
  await dialog.getByRole('button', { name: 'Назад', exact: true }).click();
  await dialog.getByRole('button', { name: 'Отмена', exact: true }).click();
  await expect(dialog).toBeHidden({ timeout: 20_000 });

  const real = errors.filter(e => !KNOWN_CONSOLE.some(re => re.test(e)));
  expect(real, 'консоль без неизвестных ошибок').toEqual([]);
});

// ============================================================ S3 (контроль)

test('S3. Контроль: провайдер без кошелька — источник недоступен с честной причиной', async ({ page }) => {
  const errors = collectConsoleErrors(page);
  // qa — баланс в процентах (квоты), денежного кошелька нет.
  const modelUpdatedAt = await setModel('qa', 'usage');
  await putPlan('provider', 'qa', {
    displayName: 'QA-квоты', unit: 'money', currency: 'USD', amount: null, period: null,
    nextPaymentDate: null, limit: null, remaining: 120, remainingAsOf: iso(-6), autoRenew: null,
  }, modelUpdatedAt);

  await loginAs(page, USER, PASS);
  await mockWorld(page, WORLD);
  await openSpendTab(page);
  await page.getByRole('button', { name: 'Развёрнуто', exact: true }).click();

  await (await buttonInCard(page, 'Изменить условия', 'QA-квоты')).click();
  const dialog = paymentDialog(page);
  await expect(dialog).toBeVisible({ timeout: 20_000 });
  await expect(dialog.getByText('2 · Условия', { exact: true })).toBeVisible({ timeout: 20_000 });

  const balanceRadio = dialog.getByRole('radio', { name: /Баланс провайдера/ });
  await expect(balanceRadio, 'S3: без кошелька радио «Баланс провайдера» недоступно').toBeDisabled();
  await expect(dialog.getByText('Провайдер не отдаёт баланс — источник недоступен', { exact: false }),
    'S3: честная причина на месте').toBeVisible();
  console.log('S3: ТЕКСТ ДИАЛОГА (Условия):', (await dialog.innerText()).slice(0, 600));
  await page.screenshot({ path: path.join(SHOTS, 's3-no-wallet-honest-reason.png') });

  // На шаге «Условия» в футере «Назад/Сохранить»: назад на шаг 1, там «Отмена».
  await dialog.getByRole('button', { name: 'Назад', exact: true }).click();
  await dialog.getByRole('button', { name: 'Отмена', exact: true }).click();
  await expect(dialog).toBeHidden({ timeout: 20_000 });

  const real = errors.filter(e => !KNOWN_CONSOLE.some(re => re.test(e)));
  expect(real, 'консоль без неизвестных ошибок').toEqual([]);
});