// QA · Вера · повторная приёмка (QA-2) фичи «Расход» после доработок.
//
// Дефект 05bf1231 (тост): «Оплачено — новый период» из диалога плана в «Расходе» обязан
// дать тост «Оплата отмечена. Следующая — <дата>», дата — та, что вернул сервер
// (сдвиг периода), видно без перезагрузки. Фикс 02f166939.
// Дефект 58061fc1 (свежесть полосы): полоса на /#/home после оплаты того же плана
// в разделе перечитывается сама и исчезает (при пустом due) — без перезагрузки и без
// ожидания планового опроса в 15 минут. Фикс d35579e15.

import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import { api, collectConsoleErrors, type Api } from './helpers';

const BASE = process.env.PLAYWRIGHT_BASE_URL || 'http://127.0.0.1:5500';
const USER = process.env.E2E_USER || 'admin';
const PASS = process.env.E2E_PASS || '12345';

// Известный стендовой шум (тот же список, что в приёмочном спеке фичи).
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

// Завтра по UTC — даты считает сервер (Controller.BuildReminder: today в UTC).
function utcTomorrow(): string {
  const d = new Date(Date.now() + 24 * 3600 * 1000);
  return d.toISOString().slice(0, 10);
}

// Та же форматировка, что у closePeriodToast: «4 января 2027», без ведущего нуля.
const MONTHS_FULL = ['января', 'февраля', 'марта', 'апреля', 'мая', 'июня', 'июля', 'августа', 'сентября', 'октября', 'ноября', 'декабря'];
function formatDateFull(iso: string): string {
  const [y, m, d] = iso.slice(0, 10).split('-').map(Number);
  return `${d} ${MONTHS_FULL[m - 1]} ${y}`;
}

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

// План «завтра» через API — подготовка состояния, не проверка UI.
async function seedPlanTomorrow() {
  await client.del('/api/usage/plans/provider/qa').catch(() => {});
  await client.put('/api/usage/plans/provider/qa', {
    displayName: 'QA-провайдер', unit: 'money', currency: 'USD', amount: 100, period: 'month',
    nextPaymentDate: utcTomorrow(), limit: 500, remaining: null, autoRenew: true,
  });
}

// Диалог плана → «Оплачено — новый период» → подтверждение «Оплачено».
async function closePeriodViaDialog(page: Page) {
  await page.getByRole('button', { name: 'Изменить', exact: true }).first().click();
  const dlg = page.locator('.cc-modal-card').filter({ hasText: 'План «QA-провайдер»' });
  await expect(dlg).toBeVisible({ timeout: 20_000 });
  await dlg.getByRole('button', { name: 'Оплачено — новый период', exact: true }).click();
  const confirm = page.locator('.cc-modal-card').filter({ hasText: 'Оплачено — новый период' }).last();
  await expect(confirm).toBeVisible();
  await confirm.getByRole('button', { name: 'Оплачено', exact: true }).click();
}

test.beforeAll(async ({ playwright, baseURL }) => {
  request = await playwright.request.newContext({ baseURL });
  const r = await request.post('/api/auth/login', { data: { username: USER, password: PASS } });
  expect(r.ok(), `вход ${USER} (${r.status()})`).toBeTruthy();
  token = (await r.json()).token as string;
  client = api(request, token);
  await client.del('/api/usage/plans/provider/qa').catch(() => {});
});

test.afterAll(async () => {
  await client.del('/api/usage/plans/provider/qa').catch(() => {});
  await request?.dispose();
});

test('05bf1231 · тост «Оплата отмечена» с серверной датой после close-period из диалога', async ({ page }) => {
  const errors = collectConsoleErrors(page);
  await seedPlanTomorrow();
  await loginAs(page);
  await openSpendTab(page);

  await closePeriodViaDialog(page);

  // Тост обязан появиться сам, без перезагрузки страницы.
  const toast = page.getByTestId('toast');
  await expect(toast.first(), 'тост после подтверждения оплаты').toBeVisible({ timeout: 10_000 });
  const texts = await toast.allInnerTexts();
  const joined = texts.join('\n');
  console.log('ТОСТ ПОСЛЕ CLOSE-PERIOD:', JSON.stringify(joined));

  // Дата в тосте — авторитетная из ответа сервера: сравниваем с фактическим сдвигом плана.
  const plans = await client.get<{ plans: Array<{ key: string; nextPaymentDate: string }> }>('/api/usage/plans');
  const plan = plans.plans.find(p => p.key === 'qa');
  expect(plan, 'план после сдвига жив').toBeTruthy();
  const newDate = plan!.nextPaymentDate;
  expect(newDate, 'дата сдвинулась с «завтра»').not.toBe(utcTomorrow());

  const expected = `Следующая — ${formatDateFull(newDate)}`;
  expect(joined, 'тост: заголовок').toContain('Оплата отмечена');
  expect(joined, `тост: дата — следующая после сдвига (${expected})`).toContain(expected);

  const real = errors.filter(e => !KNOWN_CONSOLE.some(re => re.test(e)));
  expect(real, 'консоль без неизвестных ошибок').toEqual([]);
});

test('58061fc1 · полоса на /#/home перечитывается после оплаты в разделе, без перезагрузки', async ({ page }) => {
  const errors = collectConsoleErrors(page);
  await seedPlanTomorrow();
  await loginAs(page);

  const bar = page.getByTestId('payment-reminder');

  // Базовое состояние: план «завтра» → полоса видна на /#/home (после загрузки страницы).
  await page.reload();
  await expect(bar).toBeVisible({ timeout: 20_000 });
  await expect(bar).toContainText('Оплата завтра');
  console.log('ПОЛОСА ДО ОПЛАТЫ:', JSON.stringify(await bar.innerText()));

  // Тот же план оплачивается в разделе «Расход» — без перезагрузки страницы.
  await openSpendTab(page);
  await closePeriodViaDialog(page);
  await page.waitForTimeout(2000);

  // Сервер: due пустой — полосе показывать нечего.
  const rem = await client.get<{ due: unknown[]; totalDue: number }>('/api/usage/plans?scope=reminder');
  console.log('REMINDER НА СЕРВЕРЕ ПОСЛЕ ОПЛАТЫ:', JSON.stringify(rem));
  expect(rem.due.length, 'на сервере оплат ждать некому').toBe(0);

  // Возврат на главную по хешу (без page.reload) — полоса обязана исчезнуть сама,
  // не дожидаясь планового опроса в 15 минут.
  await page.goto(`${BASE}/#/home`);
  await expect(bar, 'полоса перечитана после мутации в разделе').toHaveCount(0, { timeout: 15_000 });

  const real = errors.filter(e => !KNOWN_CONSOLE.some(re => re.test(e)));
  expect(real, 'консоль без неизвестных ошибок').toEqual([]);
});
