// QA-3 · Вера · адресная повторная проверка сохранения даты плана (дефект 2cef1909, правка d3e3a292e).
//
// Фикстуры засеяны до прогона (seed.mjs + правка data/ + рестарт стенда):
//   qasub — модель «subscription», план 100 $/мес, лимит 500, расхода нет → остаток расчётный 500;
//   qaman — модель «subscription», сохранённый ручной снимок 42 $ от 2026-11-20;
//   qabal — плана без модели (конфиг оплаты снят с диска), провайдер отдаёт баланс 77.70 $ → остаток balance.
// Каждый тест меняет ТОЛЬКО дату следующей оплаты через форму и проверяет исход через API и после перезагрузки.

import { test, expect, type APIRequestContext, type Locator, type Page } from '@playwright/test';
import { api, collectConsoleErrors, type Api } from './helpers';

const BASE = process.env.PLAYWRIGHT_BASE_URL || 'http://127.0.0.1:5573';
const USER = process.env.E2E_USER || 'admin';
const PASS = process.env.E2E_PASS || '12345';
const SHOTS = '/home/an/Sources/ClaudeCodeServer-provider-billing/.cc-attachments/qa-w23';

// Известный стендовой шум (тот же список, что в приёмочных спеках фичи).
const KNOWN_CONSOLE = [
  /\/api\/yandex\/account/,
  /ERR_ABORTED.*\/api\/auth\/timezone/,
  /Failed to load resource.*503/,
  /ERR_NETWORK_CHANGED/,
];

let request: APIRequestContext;
let client: Api;
let token: string;

test.setTimeout(180_000);
test.describe.configure({ mode: 'serial' });

async function loginAs(page: Page) {
  await page.goto(`${BASE}/#/home`);
  await page.evaluate(async (t) => {
    localStorage.setItem('cc_token', t);
    const me = await fetch('/api/auth/me', { headers: { Authorization: `Bearer ${t}` } });
    const m = await me.json() as { userId?: string; role?: string };
    localStorage.setItem('cc_user_id', m.userId || '');
    if (m.role) localStorage.setItem('cc_role', m.role);
  }, token);
  await page.reload();
  await expect(page.locator('#root')).not.toBeEmpty();
  await page.waitForTimeout(1200);
}

async function openSpendTab(page: Page) {
  await page.goto(`${BASE}/#/models`);
  const tabBtn = page.getByRole('button', { name: 'Расход', exact: true });
  await expect(tabBtn.first()).toBeVisible({ timeout: 30_000 });
  await tabBtn.first().click();
  await page.waitForTimeout(800);
}

// Строка плана в полосе «Планы провайдеров» — div с grid-template-columns (ProviderPlanRow.tsx:210-217).
// Двухколоночная раскладка 'minmax(0,1fr) auto' своя только у строки плана: сетка карточек квот
// (QuotasTab.tsx:1151) — 'minmax(0, 1fr) minmax(0, 1fr)', и она тоже содержит имя плана в тексте
// карточки — на голбом grid-селекторе эти два блока дали strict-mode конфликт (первый прогон).
function planRow(page: Page, name: string): Locator {
  return page.locator('div[style*="1fr) auto"]').filter({ hasText: name });
}

async function openPlanEditor(page: Page, name: string): Promise<Locator> {
  const row = planRow(page, name);
  await expect(row).toBeVisible({ timeout: 20_000 });
  await row.getByRole('button', { name: 'Изменить', exact: true }).click();
  const dlg = page.locator('.cc-modal-card').filter({ hasText: `План «${name}»` });
  await expect(dlg).toBeVisible({ timeout: 20_000 });
  return dlg;
}

async function changeDateOnly(page: Page, name: string, newDate: string): Promise<Locator> {
  const dlg = await openPlanEditor(page, name);
  const dateInput = dlg.getByLabel('Дата следующей оплаты');
  await expect(dateInput).toBeVisible();
  await dateInput.fill(newDate);
  await dlg.getByRole('button', { name: 'Сохранить', exact: true }).click();
  return dlg;
}

async function getPlan(key: string) {
  const snap = await client.get<{ plans: Array<Record<string, unknown> & { key: string; kind: string }> }>('/api/usage/plans');
  return snap.plans.find(p => p.kind === 'provider' && p.key === key);
}

function cleanErrors(errors: string[]): string[] {
  return errors.filter(e => !KNOWN_CONSOLE.some(re => re.test(e)));
}

test.beforeAll(async ({ playwright, baseURL }) => {
  request = await playwright.request.newContext({ baseURL });
  const r = await request.post('/api/auth/login', { data: { username: USER, password: PASS } });
  expect(r.ok(), `вход ${USER} (${r.status()})`).toBeTruthy();
  token = (await r.json()).token as string;
  client = api(request, token);
  // Фикстуры должны быть на стенде до прогона (см. шапку файла).
  for (const key of ['qasub', 'qaman', 'qabal']) {
    const p = await getPlan(key);
    expect(p, `фикстура ${key} засеяна`).toBeTruthy();
  }
});

test.afterAll(async () => {
  // Фикстуры не удаляем: их засев требует рестарта стенда (у qabal намеренно нет конфига
  // оплаты), а сам стенд изолированный и гасится после прогона — мусора на боевом дереве нет.
  await request?.dispose();
});

test('1 · план подписки с расчётным остатком: правка только даты сохраняется, ручной снимок не появляется', async ({ page }) => {
  const errors = collectConsoleErrors(page);
  await loginAs(page);
  await openSpendTab(page);

  const before = await getPlan('qasub');
  expect(before!.nextPaymentDate, 'базовая дата — 2026-12-05').toBe('2026-12-05');
  expect(before!.remainingSource, 'базовый источник — computed').toBe('computed');

  const dlg = await changeDateOnly(page, 'QA-подписка', '2026-12-20');
  // «Сохранить» прошёл: диалог закрылся, ошибки поля нет.
  await expect(dlg, 'диалог закрыт после сохранения').toHaveCount(0, { timeout: 15_000 });
  await page.screenshot({ path: `${SHOTS}/1-after-save.png` });

  const after = await getPlan('qasub');
  expect(after!.nextPaymentDate, 'дата сохранена на сервере').toBe('2026-12-20');
  expect(after!.remainingSource, 'источник остатка остался computed (ручной снимок не появился)').toBe('computed');

  // После перезагрузки: строка показывает новую дату и не называет остаток ручным.
  await page.reload();
  await openSpendTab(page);
  const row = planRow(page, 'QA-подписка');
  await expect(row).toContainText('20 дек.', { timeout: 20_000 });
  const rowText = await row.innerText();
  console.log('СТРОКА qasub ПОСЛЕ ПЕРЕЗАГРУЗКИ:', JSON.stringify(rowText));
  expect(rowText, 'в строке нет «Указано вручную»').not.toContain('Указано вручную');

  // И сама форма после перезагрузки открыта с новой датой (дата сохранена, а не только в ответе).
  const dlg2 = await openPlanEditor(page, 'QA-подписка');
  await expect(dlg2.getByLabel('Дата следующей оплаты')).toHaveValue('2026-12-20');
  await page.screenshot({ path: `${SHOTS}/1-form-after-reload.png` });
  await dlg2.getByRole('button', { name: 'Отмена', exact: true }).click();
  await expect(dlg2).toHaveCount(0, { timeout: 10_000 });

  expect(cleanErrors(errors), 'консоль без неизвестных ошибок').toEqual([]);
});

test('2 · провайдер с балансом (поля остатка выключены): правка только даты сохраняется', async ({ page }) => {
  const errors = collectConsoleErrors(page);
  await loginAs(page);
  await openSpendTab(page);

  const before = await getPlan('qabal');
  expect(before!.nextPaymentDate, 'базовая дата — 2026-12-05').toBe('2026-12-05');
  expect(before!.remainingSource, 'базовый источник — balance').toBe('balance');

  const dlg = await openPlanEditor(page, 'QA-баланс');
  // Состояние формы из дефекта: поля остатка выключены, но предполнены балансом.
  await expect(dlg.getByLabel('Остаток вручную'), 'поле остатка выключено').toBeDisabled();
  await expect(dlg.getByLabel('Дата фиксации остатка'), 'дата фиксации выключена').toBeDisabled();
  await expect(dlg.getByLabel('Остаток вручную')).toHaveValue('77.7');
  await page.screenshot({ path: `${SHOTS}/2-form-balance.png` });

  await dlg.getByLabel('Дата следующей оплаты').fill('2026-12-21');
  await dlg.getByRole('button', { name: 'Сохранить', exact: true }).click();
  await expect(dlg, 'диалог закрыт после сохранения').toHaveCount(0, { timeout: 15_000 });

  const after = await getPlan('qabal');
  expect(after!.nextPaymentDate, 'дата сохранена').toBe('2026-12-21');
  expect(after!.remainingSource, 'источник остался balance').toBe('balance');
  expect(after!.remaining, 'баланс не уехал в ручной снимок').toBe(77.7);

  await page.reload();
  await openSpendTab(page);
  await expect(planRow(page, 'QA-баланс')).toContainText('21 дек.', { timeout: 20_000 });

  expect(cleanErrors(errors), 'консоль без неизвестных ошибок').toEqual([]);
});

test('3 · сохранённый ручной снимок не теряется при правке даты оплаты', async ({ page }) => {
  const errors = collectConsoleErrors(page);
  await loginAs(page);
  await openSpendTab(page);

  const before = await getPlan('qaman');
  expect(before!.remainingSource, 'базовый источник — manual').toBe('manual');
  expect(before!.remaining, 'базовый ручной остаток 42').toBe(42);
  expect(before!.remainingAsOf, 'базовая дата фиксации').toBe('2026-11-20');

  const dlg = await changeDateOnly(page, 'QA-ручной', '2026-12-22');
  await expect(dlg, 'диалог закрыт после сохранения').toHaveCount(0, { timeout: 15_000 });

  const after = await getPlan('qaman');
  expect(after!.nextPaymentDate, 'дата сохранена').toBe('2026-12-22');
  expect(after!.remainingSource, 'источник остался manual').toBe('manual');
  expect(after!.remaining, 'ручной остаток 42 цел').toBe(42);
  expect(after!.remainingAsOf, 'дата фиксации целая').toBe('2026-11-20');

  await page.reload();
  await openSpendTab(page);
  const row = planRow(page, 'QA-ручной');
  await expect(row).toContainText('22 дек.', { timeout: 20_000 });
  const rowText = await row.innerText();
  console.log('СТРОКА qaman ПОСЛЕ ПЕРЕЗАГРУЗКИ:', JSON.stringify(rowText));
  expect(rowText, 'строка по-прежнему называет остаток ручным').toContain('Указано вручную');
  await page.screenshot({ path: `${SHOTS}/3-row-manual-kept.png` });

  expect(cleanErrors(errors), 'консоль без неизвестных ошибок').toEqual([]);
});

test('4 · ввод ручного остатка без даты фиксации по-прежнему блокируется', async ({ page }) => {
  const errors = collectConsoleErrors(page);
  await loginAs(page);
  await openSpendTab(page);

  const before = await getPlan('qasub');
  const dlg = await openPlanEditor(page, 'QA-подписка');
  const rem = dlg.getByLabel('Остаток вручную');
  await rem.fill('100');
  await dlg.getByRole('button', { name: 'Сохранить', exact: true }).click();

  // Блокировка формы: тот же текст, что был до правки; диалог не закрылся.
  await expect(dlg.getByText('Укажите дату фиксации остатка'), 'текст блокировки').toBeVisible({ timeout: 10_000 });
  await page.screenshot({ path: `${SHOTS}/4-blocked-no-date.png` });

  // И на сервере ничего не изменилось: PUT не ушёл.
  const after = await getPlan('qasub');
  expect(after!.nextPaymentDate, 'дата плана не тронута').toBe(before!.nextPaymentDate);
  expect(after!.updatedAt, 'план не перезаписан').toBe(before!.updatedAt);

  expect(cleanErrors(errors), 'консоль без неизвестных ошибок').toEqual([]);
});

test('5 · очистка поля остатка (обход) сохраняется без ошибок, расчётный остаток не становится ручным', async ({ page }) => {
  const errors = collectConsoleErrors(page);
  await loginAs(page);
  await openSpendTab(page);

  const dlg = await openPlanEditor(page, 'QA-подписка');
  const rem = dlg.getByLabel('Остаток вручную');
  await expect(rem, 'предполнен расчётным остатком').toHaveValue('500');
  await rem.fill('');
  await dlg.getByRole('button', { name: 'Сохранить', exact: true }).click();
  await expect(dlg, 'диалог закрыт — очистка проходит без ошибок').toHaveCount(0, { timeout: 15_000 });

  const after = await getPlan('qasub');
  expect(after!.remainingSource, 'источник остался computed').toBe('computed');
  expect(after!.nextPaymentDate, 'дата прежняя (из теста 1)').toBe('2026-12-20');

  expect(cleanErrors(errors), 'консоль без неизвестных ошибок').toEqual([]);
});
