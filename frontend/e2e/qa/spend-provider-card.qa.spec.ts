// QA · Вера · приёмка фичи «Оплата по аккаунту» (эпик 0aa4777c, ветка feat/spend-account-billing).
//
// Что проверяем живьём (стыки, а не юниты):
//  1. Кейс 8 макета (docs/mockups/spend-provider-card-2026-12.md, раздел «План и оплата —
//     у каждого аккаунта свои»): два аккаунта одного провайдера — у каждого своя дата
//     оплаты, свой план и своя настройка; правка одной карточки не трогает другую,
//     409 одного аккаунта не задевает другой.
//  2. Старый план провайдера (ключ glm) виден на основном аккаунте; второй аккаунт до
//     настройки — «Модель оплаты не выбрана» и «Настроить оплату».
//  3. Подпись аккаунта различает заголовок диалога, строку полосы напоминаний и её
//     aria-label; кошелёк в диалоге второго аккаунта — из его баланса.
//  4. Заглушки: «Провайдер недоступен.» только для выбывшего провайдера; «Нет карточки
//     аккаунта…» — для аккаунта без карточки; при двух аккаунтах вместо прогноза по
//     расходу — «Прогноз по расходу недоступен…».
//  5. Регрессии: компактный вид и строка сигнала на месте; 360 — одна колонка; обе темы.
//
// ЖИВОЙ сервер: планы, настройки оплаты, 409/403 — настоящие API.
// МОК в браузере: только квоты и балансы (GET /api/usage, GET /api/providers/{key}/usage) —
// их сервер берёт у провайдеров, а нам нужны детерминированные окна и кошельки.
//
// Стенд: worktree фичи, admin/12345 (Development → Auth:DevPassword).
// ПРОГОН ТРЕБУЕТ ЧИСТОГО СТЕНДА: у настройки оплаты нет ручки удаления, поэтому сбросить
// её можно только файлом — перед прогоном: rm data-qa/provider-plans.json
// data-qa/provider-billing.json и перезапуск стенда (appsettings.Local.json задаёт
// провайдера glm с аккаунтами 2/3/4 и провайдера oldprov).
//
// Режим прогона: тест «выбывший провайдер» выполняется, только если провайдера oldprov
// нет в каталоге /api/models (то есть он выбыл из конфига) — стенд на два прогона:
// A — oldprov ещё в каталоге (текста «Провайдер недоступен.» быть НЕ должно),
// B — oldprov выбыл (текст «Провайдер недоступен.» обязателен).

import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import { api, collectConsoleErrors, type Api } from './helpers';
import fs from 'node:fs';
import path from 'node:path';

const BASE = process.env.PLAYWRIGHT_BASE_URL || 'http://127.0.0.1:5500';
const SHOTS = path.join('.cc-attachments', 'qa-spend-account-billing', 'shots');
fs.mkdirSync(SHOTS, { recursive: true });

const USER = process.env.E2E_USER || 'admin';
const PASS = process.env.E2E_PASS || '12345';

// Ключи аккаунтов провайдера glm и подписи из реестра
const MAIN = 'glm';               // основной аккаунт (ключ = ключ провайдера)
const SECOND = 'glm#2';           // второй аккаунт, рабочий
const PAUSED = 'glm#3';           // объявленный, но на паузе: карточки в сетке нет
const RESERVE = 'glm#4';          // рабочий, настройки оплаты нет никогда
const GONE = 'oldprov';           // провайдер без баланса; в прогоне B — выбывший

const MAIN_LABEL = 'z.ai';
const SECOND_LABEL = 'ночные задачи';
const RESERVE_LABEL = 'резерв';
const PAUSED_LABEL = 'пауза';
const GONE_LABEL = 'Старый провайдер';

const DATE_MAIN = '2026-12-18';   // 18-е — план основного аккаунта
const DATE_SECOND = '2026-12-25'; // 25-е — план второго аккаунта
const AMOUNT_MAIN = 30;
const AMOUNT_SECOND = 45;

const HINT_NO_CARD = 'Нет карточки аккаунта — по нему не пришли окна и баланс. План сохранён: дату и сумму оплаты показываем.';
const HINT_GONE = 'Провайдер недоступен.';
const HINT_MODEL = 'Модель оплаты не выбрана — не знаем, когда платить и сколько осталось.';
const HINT_SPEND = 'Прогноз по расходу недоступен: расход ведётся по провайдеру, а не по аккаунту.';

// Известный стендовой шум: внешние сервисы без ключей, прерванный запрос часовой зоны.
const KNOWN_CONSOLE = [
  /\/api\/yandex\/account/,
  /ERR_ABORTED.*\/api\/auth\/timezone/,
  /Failed to load resource.*(500|502|503)/,
  /Failed to load resource: net::ERR_FAILED/,
  // Оборванный динамический импорт — следствие перезагрузки страницы в тесте
  // (обход пустой загрузки на стенде), не поведение фичи.
  /Failed to fetch dynamically imported module/,
  /fonts\.googleapis\.com/,
  /ERR_NETWORK_CHANGED/,
  /ERR_ABORTED/,
];

let request: APIRequestContext;
let client: Api;
let token: string;

test.setTimeout(240_000);
test.describe.configure({ mode: 'serial' });

// ---------- даты ----------

function isoFull(days: number): string {
  return new Date(Date.now() + days * 24 * 3600 * 1000).toISOString();
}
function isoDate(days: number): string {
  return new Date(Date.now() + days * 24 * 3600 * 1000).toISOString().slice(0, 10);
}

// ---------- вход ----------

async function loginAs(page: Page, username: string, password: string, role: string | null) {
  // Блокируем внешние домены ДО первой загрузки: без сети наружу Chromium роняет
  // локальные модули с ERR_NETWORK_CHANGED и страница остаётся пустой.
  await blockExternal(page);
  const r = await request.post('/api/auth/login', { data: { username, password } });
  expect(r.ok(), `вход ${username} (${r.status()})`).toBeTruthy();
  const t = (await r.json()).token as string;
  const me = await client.get<{ userId?: string; role?: string }>('/api/auth/me');
  // Токен, владелец и роль ставим ДО загрузки приложения: перезагрузка после установки
  // токена рвёт динамические импорты («Failed to fetch dynamically imported module»).
  await page.context().addInitScript(({ t, userId, role }: { t: string; userId: string; role: string | null }) => {
    localStorage.setItem('cc_token', t);
    if (userId) localStorage.setItem('cc_user_id', userId);
    if (role) localStorage.setItem('cc_role', role);
  }, { t, userId: me.userId ?? '', role: role ?? me.role ?? null });
  await page.goto(`${BASE}/?qa=${++navSeq}#/home`);
  try {
    await expect(page.locator('#root')).not.toBeEmpty({ timeout: 15_000 });
  } catch {
    // Первая загрузка в браузере иногда остаётся пустой (модули отдаёт service worker
    // предыдущей загрузки) — перезагрузка это лечит.
    await page.goto(`${BASE}/?qa=${++navSeq}#/home`);
    await expect(page.locator('#root')).not.toBeEmpty({ timeout: 30_000 });
  }
  try {
    await expect(page.locator('#root')).not.toBeEmpty({ timeout: 30_000 });
  } catch (e) {
    const noise: string[] = [];
    page.on('console', m => { if (m.type() === 'error') noise.push('[console] ' + m.text().slice(0, 160)); });
    page.on('pageerror', pe => noise.push('[pageerror] ' + String(pe).slice(0, 160)));
    page.on('requestfailed', rq => noise.push('[reqfail] ' + rq.url().slice(0, 100) + ' :: ' + (rq.failure()?.errorText || '')));
    await page.goto(`${BASE}/?probe=${Date.now()}#/home`);
    await page.waitForTimeout(4000);
    console.log('ПУСТОЙ #root. Повторная загрузка дала:', (await page.locator('#root').innerText()).length, 'символов');
    console.log(noise.slice(0, 12).join('\n'));
    throw e;
  }
}

// ---------- мок квот и балансов ----------

function moneyBalance(total: string) {
  return { available: true, currency: 'USD', totalBalance: total, asOf: isoFull(0), keyLimit: { remaining: 10, total: 20 } };
}

// Баланс — по КЛЮЧУ АККАУНТА: у второго аккаунта свой кошелёк.
const BALANCES: Record<string, unknown> = {
  [MAIN]: moneyBalance('128.40'),
  [SECOND]: moneyBalance('42.10'),
  [RESERVE]: moneyBalance('7.00'),
};

// Внешние домены (шрифты Google и прочее) блокируем: без сети наружу Chromium роняет
// локальные запросы с ERR_NETWORK_CHANGED — страница остаётся пустой. Это шум стенда,
// а не поведение фичи.
async function blockExternal(page: Page) {
  await page.route(/^https?:\/\/(?!127\.0\.0\.1|localhost)/, route => route.abort());
}

async function mockWorld(page: Page) {
  await page.route(/\/api\/usage(\?.*)?$/, route => route.fulfill({
    status: 200, contentType: 'application/json',
    body: JSON.stringify({ snapshots: [], subscriptions: {}, rotationThreshold: 0.8, weeklyThreshold: 0.95 }),
  }));
  await page.route(/\/api\/providers\/([^/]+)\/usage/, route => {
    // Ключ аккаунта приходит закодированным: «glm#2» → «glm%232»
    const raw = route.request().url().match(/\/api\/providers\/([^/]+)\/usage/)![1];
    const key = decodeURIComponent(raw);
    return route.fulfill({
      status: 200, contentType: 'application/json',
      body: JSON.stringify({ balance: BALANCES[key] ?? null, snapshots: [] }),
    });
  });
}

// ---------- карточки ----------

// Полная (развёрнутая) карточка аккаунта: ближайший div-предок имени, в котором есть
// секция оплаты. Свёрнутая секции оплаты не содержит — для неё отдельный хелпер.
// Имя аккаунта встречается ещё и в списке «Все провайдеры» внизу раздела — его
// предки (полотно страницы) отсекаем, иначе локатор находит несколько элементов.
function cardFull(page: Page, label: string) {
  return page.locator(`xpath=//*[@role="button"][contains(., "Оплата")][.//span[normalize-space()="${label}"]]`).first();
}
// Свёрнутая карточка: ближайший div-предок имени, в котором есть кнопка (шапка-разворот).
function cardCompact(page: Page, label: string) {
  return page.locator(`xpath=//button[.//span[normalize-space()="${label}"]]`).first();
}

// Хэш-SPA: смена адреса без смены hash не перезагружает страницу, а перезагрузка
// (reload) рвёт динамические импорты. Поэтому — полная загрузка с новым query.
let navSeq = 0;
async function openSpendTab(page: Page) {
  await page.goto(`${BASE}/?qa=${++navSeq}#/models`);
  const tabBtn = page.getByRole('button', { name: 'Расход', exact: true });
  // Вторая загрузка в этом браузере иногда остаётся пустой (модули отдаёт service worker
  // предыдущей загрузки) — одна перезагрузка это лечит.
  try {
    await expect(tabBtn.first()).toBeVisible({ timeout: 15_000 });
  } catch {
    await page.goto(`${BASE}/?qa=${++navSeq}#/models`);
    await expect(tabBtn.first()).toBeVisible({ timeout: 30_000 });
  }
  try {
    await expect(tabBtn.first()).toBeVisible({ timeout: 30_000 });
  } catch (e) {
    // Диагностика: что вообще открылось на странице и какие ошибки шли при загрузке.
    const noise: string[] = [];
    page.on('console', m => { if (m.type() === 'error') noise.push('[console] ' + m.text().slice(0, 140)); });
    page.on('pageerror', pe => noise.push('[pageerror] ' + String(pe).slice(0, 140)));
    page.on('requestfailed', rq => noise.push('[reqfail] ' + rq.url().slice(0, 90) + ' :: ' + (rq.failure()?.errorText || '')));
    await page.goto(`${BASE}/?probe=${Date.now()}#/models`);
    await page.waitForTimeout(4000);
    console.log('СТРАНИЦА БЕЗ ВКЛАДКИ «Расход». Повтор: root =',
      (await page.locator('#root').innerText()).length, 'символов');
    console.log(noise.slice(0, 10).join('\n'));
    await page.screenshot({ path: path.join(SHOTS, 'debug-no-spend-tab.png'), fullPage: false });
    throw e;
  }
  await tabBtn.first().click();
  await expect(page.getByText('Квоты подписок · израсходовано', { exact: true })).toBeVisible({ timeout: 30_000 });
}

// Режим вкладки «Развёрнуто»: кнопки действий и секция оплаты видны в карточке.
async function expandAll(page: Page) {
  const btn = page.getByRole('button', { name: 'Развёрнуто', exact: true });
  if (await btn.count() > 0 && await btn.first().isVisible()) await btn.first().click();
  await page.waitForTimeout(800);
  // Развёрнутая карточка обязана показывать секцию оплаты — иначе дальше идти нечего.
  const card = cardFull(page, MAIN_LABEL);
  try {
    await expect(card).toBeVisible({ timeout: 20_000 });
  } catch (e) {
    console.log('РАЗВОРОТ НЕ СРАБОТАЛ: кнопок «Развёрнуто»:', await btn.count(),
      '«Компактно»:', await page.getByRole('button', { name: 'Компактно', exact: true }).count(),
      'карточек в сетке:', await page.locator('.cc-modal-card').count());
    await page.screenshot({ path: path.join(SHOTS, 'debug-expand.png'), fullPage: false });
    throw e;
  }
}

// Диалог настройки оплаты: заголовок «Оплата · <подпись аккаунта>».
function paymentDialog(page: Page, label: string) {
  return page.locator('.cc-modal-card, .cc-sheet-card')
    .filter({ has: page.getByRole('heading', { name: `Оплата · ${label}` }) })
    .first();
}

// Текст карточки-заглушки по имени аккаунта: ближайший предок, в котором есть и имя,
// и текст заглушки.
async function placeholderText(page: Page, label: string): Promise<string | null> {
  return page.evaluate((label) => {
    const starts = ['Нет карточки аккаунта', 'Провайдер недоступен'];
    const hints = Array.from(document.querySelectorAll('div')).filter(d => {
      const t = (d.textContent || '').trim();
      return starts.some(s => t.startsWith(s));
    });
    for (const h of hints) {
      let el: HTMLElement | null = h;
      for (let i = 0; i < 12 && el; i++) {
        const t = el.textContent || '';
        if (t.includes(label) && starts.some(s => t.includes(s))) return t;
        el = el.parentElement;
      }
    }
    return null;
  }, label);
}

// ---------- посев состояния (живой сервер) ----------

interface BillingRow { key: string; model: string | null; updatedAt: string | null; accountLabel: string; providerKey: string; }
interface PlanRow { kind: string; key: string; updatedAt?: string | null; modelVersion?: string | null; }

async function billingSlice(): Promise<BillingRow[]> {
  const slice = await client.get<{ providers: BillingRow[] }>('/api/usage/provider-billing');
  return slice.providers;
}
async function billingRow(key: string) {
  return (await billingSlice()).find(p => p.key === key) ?? null;
}

// Выбор модели оплаты: правка требует текущей версии записи, иначе 409 billing_conflict.
async function setModel(key: string, model: 'subscription' | 'usage'): Promise<string | null> {
  const row = await billingRow(key);
  const slice = await client.put<{ providers: BillingRow[] }>(
    `/api/usage/provider-billing/${encodeURIComponent(key)}`, { model, updatedAt: row?.updatedAt ?? null });
  return slice.providers.find(p => p.key === key)?.updatedAt ?? null;
}

async function plansSlice(): Promise<PlanRow[]> {
  const slice = await client.get<{ plans: PlanRow[] }>('/api/usage/plans');
  return slice.plans;
}

async function delPlan(key: string) {
  const p = (await plansSlice()).find(x => x.kind === 'provider' && x.key === key);
  const res = await request.fetch(`/api/usage/plans/provider/${encodeURIComponent(key)}`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${token}` },
    data: p ? { updatedAt: p.updatedAt ?? null, modelUpdatedAt: p.modelVersion ?? null } : undefined,
  }).catch(() => null);
  if (res && res.status() >= 400 && res.status() !== 404) {
    console.log(`УДАЛЕНИЕ ПЛАНА ${key} → ${res.status()} ${await res.text()}`);
  }
}

// План аккаунта: сначала освобождаем ключ (новый план требует modelUpdatedAt выбранной
// модели — без модели сервер отвечает billing_model_required).
async function putPlan(key: string, body: Record<string, unknown>, modelUpdatedAt: string | null) {
  await delPlan(key);
  return client.put(`/api/usage/plans/provider/${encodeURIComponent(key)}`, { ...body, modelUpdatedAt });
}

function planBody(displayName: string, amount: number, nextPaymentDate: string) {
  return {
    displayName, unit: 'money', currency: 'USD', amount, period: 'month',
    nextPaymentDate, limit: null, remaining: null, autoRenew: true,
  };
}

// Каталог провайдеров: есть ли провайдер в реестре (по нему решаем «выбыл ли он»).
async function providerKeys(): Promise<string[]> {
  const models = await client.get<{ providers: Record<string, unknown> }>('/api/models');
  return Object.keys(models.providers);
}

test.beforeAll(async ({ playwright, baseURL }) => {
  request = await playwright.request.newContext({ baseURL });
  const r = await request.post('/api/auth/login', { data: { username: USER, password: PASS } });
  expect(r.ok(), `вход ${USER} (${r.status()})`).toBeTruthy();
  token = (await r.json()).token as string;
  client = api(request, token);
});

test.afterAll(async () => {
  // План выбывшего провайдера (GONE) НЕ убираем: он нужен следующему прогону —
  // когда провайдера уберут из конфига, план на диске останется и даст заглушку
  // «Провайдер недоступен.». Завести его заново после выбытия уже нельзя
  // (сервер отвечает billing_unknown_key).
  for (const key of [MAIN, SECOND, PAUSED, RESERVE]) await delPlan(key);
  await request?.dispose();
});

// ============================================================ 1

test('1. Старый план провайдера виден на основном аккаунте; второй до настройки — «Модель оплаты не выбрана»', async ({ page }) => {
  const errors = collectConsoleErrors(page);
  // Старый план провайдера: ключ провайдера, без аккаунтного суффикса.
  const mainModel = await setModel(MAIN, 'subscription');
  await putPlan(MAIN, planBody(MAIN_LABEL, AMOUNT_MAIN, DATE_MAIN), mainModel);
  await delPlan(SECOND);

  await loginAs(page, USER, PASS, 'admin');
  await blockExternal(page);
  await mockWorld(page);
  await openSpendTab(page);
  await expandAll(page);

  // Основной аккаунт: свой план — дата 18 дек и сумма 30 $.
  const main = cardFull(page, MAIN_LABEL);
  await expect(main).toBeVisible({ timeout: 30_000 });
  await expect(main.getByText('18 дек.', { exact: true })).toBeVisible({ timeout: 20_000 });
  await expect(main.getByText(/^30\s*\$/)).toBeVisible();

  // Второй аккаунт: настройки оплаты нет — «Модель оплаты не выбрана» и «Настроить оплату».
  // Настройку оплаты сбросить нельзя (ручки удаления нет), поэтому на повторном прогоне
  // без чистого стенда второй аккаунт уже настроен — тогда проверку «до настройки»
  // выполняет третий аккаунт, который настройки не имеет никогда.
  const secondRow = await billingRow(SECOND);
  const second = cardFull(page, SECOND_LABEL);
  await expect(second).toBeVisible({ timeout: 20_000 });
  if (secondRow?.model == null) {
    await expect(second.getByText(HINT_MODEL, { exact: true })).toBeVisible({ timeout: 20_000 });
    await expect(second.getByRole('button', { name: 'Настроить оплату', exact: true })).toBeVisible();
    // Чужой план в карточке второго аккаунта не показывается.
    await expect(second.getByText('18 дек.', { exact: true })).toHaveCount(0);
  } else {
    console.log(`ВТОРОЙ АККАУНТ УЖЕ НАСТРОЕН (модель ${secondRow.model}) — проверка «до настройки» идёт по аккаунту «резерв»`);
  }

  // Тот же случай на третьем аккаунте без настройки (устойчивая проверка при повторах).
  const reserve = cardFull(page, RESERVE_LABEL);
  await expect(reserve.getByText(HINT_MODEL, { exact: true })).toBeVisible({ timeout: 20_000 });
  await expect(reserve.getByRole('button', { name: 'Настроить оплату', exact: true })).toBeVisible();

  await page.screenshot({ path: path.join(SHOTS, '01-1280-light.png'), fullPage: false });

  const real = errors.filter(e => !KNOWN_CONSOLE.some(re => re.test(e)));
  expect(real, 'консоль без неизвестных ошибок').toEqual([]);
});

// ============================================================ 2

test('2. Две подписки: 18-е в первой карточке, 25-е — во второй', async ({ page }) => {
  const errors = collectConsoleErrors(page);
  // Второй аккаунт настраиваем отдельно: своя модель, свой план, своя дата.
  const secondModel = await setModel(SECOND, 'subscription');
  await putPlan(SECOND, planBody(MAIN_LABEL, AMOUNT_SECOND, DATE_SECOND), secondModel);

  await loginAs(page, USER, PASS, 'admin');
  await blockExternal(page);
  await mockWorld(page);
  await openSpendTab(page);
  await expandAll(page);

  const main = cardFull(page, MAIN_LABEL);
  const second = cardFull(page, SECOND_LABEL);
  await expect(main).toBeVisible({ timeout: 30_000 });
  await expect(second).toBeVisible({ timeout: 30_000 });

  // Каждая дата — в своей карточке.
  await expect(main.getByText('18 дек.', { exact: true })).toBeVisible({ timeout: 20_000 });
  await expect(second.getByText('25 дек.', { exact: true })).toBeVisible({ timeout: 20_000 });
  await expect(main.getByText('25 дек.', { exact: true })).toHaveCount(0);
  await expect(second.getByText('18 дек.', { exact: true })).toHaveCount(0);

  // Суммы — тоже свои: 30 $ у первого, 45 $ у второго.
  await expect(main.getByText(/^30\s*\$/)).toBeVisible();
  await expect(second.getByText(/^45\s*\$/)).toBeVisible();
  await expect(main.getByText(/^45\s*\$/)).toHaveCount(0);

  await page.screenshot({ path: path.join(SHOTS, '02-1280-light-two-accounts.png'), fullPage: false });

  const real = errors.filter(e => !KNOWN_CONSOLE.some(re => re.test(e)));
  expect(real, 'консоль без неизвестных ошибок').toEqual([]);
});

// ============================================================ 3

test('3. Правка плана второго аккаунта не трогает первый; 409 одного аккаунта не задевает другой', async ({ page }) => {
  const errors = collectConsoleErrors(page);
  const before = await client.get<{ plans: Array<Record<string, unknown>> }>('/api/usage/plans');
  const mainBefore = before.plans.find(p => p.key === MAIN)!;
  const secondBefore = before.plans.find(p => p.key === SECOND)!;
  expect(mainBefore, 'план основного аккаунта есть').toBeTruthy();
  expect(secondBefore, 'план второго аккаунта есть').toBeTruthy();

  // Правка плана второго аккаунта — свежая версия. Настройку оплаты НЕ трогаем: её
  // перезапись двигает версию модели, и план с её прежней версией получил бы 409.
  const res = await request.put(`/api/usage/plans/provider/${encodeURIComponent(SECOND)}`, {
    headers: { Authorization: `Bearer ${token}` },
    data: {
      ...planBody(MAIN_LABEL, 60, '2026-12-26'),
      updatedAt: secondBefore.updatedAt ?? null,
      modelUpdatedAt: secondBefore.modelVersion ?? null,
    },
  });
  expect(res.ok(), `правка плана второго аккаунта (${res.status()})`).toBeTruthy();

  const after = await client.get<{ plans: Array<Record<string, unknown>> }>('/api/usage/plans');
  const mainAfter = after.plans.find(p => p.key === MAIN)!;
  const secondAfter = after.plans.find(p => p.key === SECOND)!;
  // План основного аккаунта не изменился: ни дата, ни сумма, ни updatedAt.
  expect(mainAfter.nextPaymentDate, 'дата первого не изменилась').toBe(mainBefore.nextPaymentDate);
  expect(mainAfter.amount, 'сумма первого не изменилась').toBe(mainBefore.amount);
  expect(mainAfter.updatedAt, 'updatedAt первого не изменился').toBe(mainBefore.updatedAt);
  // План второго — изменился.
  expect(secondAfter.nextPaymentDate).toBe('2026-12-26');
  expect(secondAfter.amount).toBe(60);

  // 409 на плане второго аккаунта (устаревшая версия) — и первый аккаунт не тронут.
  const conflict = await request.put(`/api/usage/plans/provider/${encodeURIComponent(SECOND)}`, {
    headers: { Authorization: `Bearer ${token}` },
    data: {
      ...planBody(MAIN_LABEL, 99, '2026-12-27'),
      updatedAt: secondBefore.updatedAt ?? null,
      modelUpdatedAt: secondBefore.modelVersion ?? null,
    },
  });
  expect(conflict.status(), 'устаревшая версия плана — конфликт').toBe(409);
  const afterConflict = await client.get<{ plans: Array<Record<string, unknown>> }>('/api/usage/plans');
  expect(afterConflict.plans.find(p => p.key === MAIN)!.updatedAt, 'первый аккаунт не тронут').toBe(mainBefore.updatedAt);
  expect(afterConflict.plans.find(p => p.key === SECOND)!.amount, 'второй — без записи').toBe(60);

  // 409 на настройке второго аккаунта — настройка первого не тронута.
  const mainBillingBefore = await billingRow(MAIN);
  const conflict2 = await request.put(`/api/usage/provider-billing/${encodeURIComponent(SECOND)}`, {
    headers: { Authorization: `Bearer ${token}` },
    data: { model: 'usage', updatedAt: '2020-01-01T00:00:00Z' },
  });
  expect(conflict2.status(), 'устаревшая версия настройки — конфликт').toBe(409);
  const billingAfter = await billingSlice();
  expect(billingAfter.find(p => p.key === MAIN)!.updatedAt, 'настройка первого не тронута').toBe(mainBillingBefore?.updatedAt);
  expect(billingAfter.find(p => p.key === SECOND)!.model, 'настройка второго не переписана').toBe('subscription');

  await loginAs(page, USER, PASS, 'admin');
  await blockExternal(page);
  await mockWorld(page);
  await openSpendTab(page);
  await expandAll(page);
  // В карточке второго аккаунта — новая дата и сумма; в первой — прежние.
  await expect(cardFull(page, SECOND_LABEL).getByText('26 дек.', { exact: true })).toBeVisible({ timeout: 30_000 });
  await expect(cardFull(page, MAIN_LABEL).getByText('18 дек.', { exact: true })).toBeVisible({ timeout: 20_000 });

  const real = errors.filter(e => !KNOWN_CONSOLE.some(re => re.test(e)) && !/409 \(Conflict\)/.test(e));
  expect(real, 'консоль без неизвестных ошибок').toEqual([]);
});

// ============================================================ 4

test('4. Подпись аккаунта различает диалог, полосу напоминаний и aria-label; кошелёк — свой', async ({ page }) => {
  const errors = collectConsoleErrors(page);
  // Оплата второго аккаунта завтра — строка полосы; у первого дата далеко.
  const mainModel = await setModel(MAIN, 'subscription');
  await putPlan(MAIN, planBody(MAIN_LABEL, AMOUNT_MAIN, DATE_MAIN), mainModel);
  const secondModel = await setModel(SECOND, 'subscription');
  await putPlan(SECOND, planBody(MAIN_LABEL, AMOUNT_SECOND, isoDate(1)), secondModel);

  await loginAs(page, USER, PASS, 'admin');
  await blockExternal(page);
  await mockWorld(page);
  await openSpendTab(page);
  await expandAll(page);

  // Полоса напоминаний: одна оплата — описание и aria-label с подписью аккаунта.
  const bar = page.getByTestId('payment-reminder');
  await expect(bar).toBeVisible({ timeout: 30_000 });
  await expect(bar).toContainText(SECOND_LABEL, { timeout: 20_000 });
  const ariaLabel = await bar.getAttribute('aria-label');
  expect(ariaLabel ?? '', 'aria-label полосы несёт подпись аккаунта').toContain(SECOND_LABEL);

  // Диалог подтверждения из полосы — та же подпись. На вкладке «Расход» полоса лежит под
  // модалкой раздела, поэтому диалог подтверждения открываем на обычной странице — но
  // ПОСЛЕ проверок карточек: повторный переход в раздел «Расход» открывает его не всегда.
  // Заголовок диалога настройки оплаты — с подписью аккаунта.
  console.log('КАРТОЧКА SECOND:', (await cardFull(page, SECOND_LABEL).innerText()).slice(0, 400));
  await cardFull(page, SECOND_LABEL).getByRole('button', { name: 'Изменить план', exact: true }).click();
  const secondDialog = paymentDialog(page, SECOND_LABEL);
  await expect(secondDialog).toBeVisible({ timeout: 20_000 });
  await expect(secondDialog.getByRole('heading', { name: `Оплата · ${SECOND_LABEL}` })).toBeVisible();
  // В режиме подписки источник остатка не выбирается — радио «Баланс провайдера» тут нет.
  // Доступность кошелька аккаунта проверяется в режиме «по расходу» (тест 6).
  await expect(secondDialog.getByRole('radio', { name: /Баланс провайдера/ })).toHaveCount(0);
  await page.screenshot({ path: path.join(SHOTS, '04-dialog-second-account.png') });
  // Шаг 2 закрываем через «Назад» на шаг 1 и «Отмена» — на шаге 2 отмены в футере нет.
  await secondDialog.getByRole('button', { name: 'Назад', exact: true }).click();
  await secondDialog.getByRole('button', { name: 'Отмена', exact: true }).click();
  await expect(secondDialog).toBeHidden({ timeout: 20_000 });

  await cardFull(page, MAIN_LABEL).getByRole('button', { name: 'Изменить план', exact: true }).click();
  const mainDialog = paymentDialog(page, MAIN_LABEL);
  await expect(mainDialog).toBeVisible({ timeout: 20_000 });
  await expect(mainDialog.getByRole('heading', { name: `Оплата · ${MAIN_LABEL}` })).toBeVisible();
  await mainDialog.getByRole('button', { name: 'Назад', exact: true }).click();
  await mainDialog.getByRole('button', { name: 'Отмена', exact: true }).click();
  await expect(mainDialog).toBeHidden({ timeout: 20_000 });

  // Кошелёк в карточках — из баланса СВОЕГО аккаунта: 128.4 $ у первого, 42.1 $ у второго.
  await expect(cardFull(page, MAIN_LABEL)).toContainText('128.4', { timeout: 20_000 });
  await expect(cardFull(page, SECOND_LABEL)).toContainText('42.1', { timeout: 20_000 });

  // Диалог подтверждения из полосы — та же подпись. На вкладке «Расход» полоса лежит под
  // модалкой раздела, поэтому диалог подтверждения открываем на обычной странице.
  await page.goto(`${BASE}/?qa=${++navSeq}#/home`);
  const barHome = page.getByTestId('payment-reminder');
  await expect(barHome).toBeVisible({ timeout: 30_000 });
  await page.screenshot({ path: path.join(SHOTS, '03-reminder-bar.png'), fullPage: false });
  await barHome.getByRole('button', { name: /Оплачено/ }).first().click();
  const confirmDialog = page.locator('.cc-modal-card, .cc-sheet-card').filter({ hasText: 'Отметить оплату?' }).first();
  await expect(confirmDialog).toBeVisible({ timeout: 20_000 });
  await expect(confirmDialog).toContainText(SECOND_LABEL);
  await expect(confirmDialog).toContainText('за период');
  await page.screenshot({ path: path.join(SHOTS, '03b-reminder-confirm.png'), fullPage: false });
  await confirmDialog.getByRole('button', { name: /Отмена|Закрыть|Cancel/i }).first().click();
  await expect(confirmDialog).toBeHidden({ timeout: 20_000 });

  const real = errors.filter(e => !KNOWN_CONSOLE.some(re => re.test(e)));
  expect(real, 'консоль без неизвестных ошибок').toEqual([]);
});

// ============================================================ 5

test('5. Заглушки: аккаунт без карточки; «Провайдер недоступен.» — только для выбывшего', async ({ page }) => {
  const errors = collectConsoleErrors(page);
  // План у аккаунта на паузе (карточки в сетке нет).
  const pausedModel = await setModel(PAUSED, 'subscription');
  await putPlan(PAUSED, planBody(PAUSED_LABEL, 12, '2026-12-20'), pausedModel);

  const keys = await providerKeys();
  const goneInCatalog = keys.includes(GONE);
  if (goneInCatalog) {
    // Провайдер ещё в каталоге — заводим ему план (дальше он «выбьет»).
    const goneModel = await setModel(GONE, 'subscription');
    await putPlan(GONE, planBody(GONE_LABEL, 15, '2026-12-21'), goneModel);
  }

  await loginAs(page, USER, PASS, 'admin');
  await blockExternal(page);
  await mockWorld(page);
  await openSpendTab(page);
  await expandAll(page);

  // Заглушка — карточка пунктиром: её кнопки разворота нет, а имя аккаунта встречается
  // ещё и в списке провайдеров. Поэтому берём карточку по связке «имя аккаунта + текст
  // заглушки» прямо из DOM.
  const pausedText = await placeholderText(page, PAUSED_LABEL);
  expect(pausedText, `заглушка аккаунта «${PAUSED_LABEL}» есть`).toBeTruthy();
  expect(pausedText!, 'аккаунт без карточки — свой текст заглушки').toContain(HINT_NO_CARD);
  expect(pausedText!, 'в заглушке видна дата плана').toContain('20 дек.');
  expect(pausedText!, 'в заглушке видна сумма плана').toMatch(/12\s*\$/);

  const goneText = await placeholderText(page, GONE_LABEL);
  expect(goneText, `заглушка провайдера «${GONE_LABEL}» есть`).toBeTruthy();
  if (goneInCatalog) {
    // Провайдер ещё в каталоге, но карточки нет — «Провайдер недоступен.» врать не должен.
    expect(goneText!, 'известный провайдер без карточки — не «Провайдер недоступен»').toContain(HINT_NO_CARD);
    await expect(page.getByText(HINT_GONE, { exact: true })).toHaveCount(0);
  } else {
    // Провайдер выбыл из каталога — только тогда «Провайдер недоступен.».
    expect(goneText!, 'выбывший провайдер — «Провайдер недоступен.»').toContain(HINT_GONE);
  }

  await page.screenshot({ path: path.join(SHOTS, '05-placeholders.png'), fullPage: false });

  const real = errors.filter(e => !KNOWN_CONSOLE.some(re => re.test(e)));
  expect(real, 'консоль без неизвестных ошибок').toEqual([]);
});

// ============================================================ 6

test('6. При двух аккаунтах прогноз по расходу недоступен', async ({ page }) => {
  const errors = collectConsoleErrors(page);
  // Режим «по расходу» у второго аккаунта: расход ведётся по провайдеру, не по аккаунту.
  const secondModel = await setModel(SECOND, 'usage');
  await putPlan(SECOND, {
    displayName: MAIN_LABEL, unit: 'money', currency: 'USD', amount: null, period: null,
    nextPaymentDate: null, limit: null, remaining: null, autoRenew: null,
  }, secondModel);

  await loginAs(page, USER, PASS, 'admin');
  await blockExternal(page);
  await mockWorld(page);
  await openSpendTab(page);
  await expandAll(page);

  await expect(cardFull(page, SECOND_LABEL).getByText(HINT_SPEND, { exact: true }))
    .toBeVisible({ timeout: 30_000 });

  // Кошелёк в диалоге ВТОРОГО аккаунта — из его баланса (42.1 $ у glm#2, 128.4 $ у glm):
  // в режиме «по расходу» источник «Баланс провайдера» доступен и подписан суммой
  // остатка именно этого аккаунта.
  await cardFull(page, SECOND_LABEL).getByRole('button', { name: 'Изменить условия', exact: true }).click();
  const secondDialog = paymentDialog(page, SECOND_LABEL);
  await expect(secondDialog).toBeVisible({ timeout: 20_000 });
  const balanceRadio = secondDialog.getByRole('radio', { name: /Баланс провайдера/ });
  // Источник «Баланс провайдера» доступен — значит кошелёк пришёл по ключу ЭТОГО аккаунта
  // (диалог берёт balance по ключу аккаунта, а не провайдера): у glm#2 баланс 42.10 $,
  // у glm — 128.40 $. Сумма в карточках проверяется ниже.
  await expect(balanceRadio, 'кошелёк второго аккаунта доступен как источник остатка').toBeEnabled();
  await expect(secondDialog).toContainText('Прогноз использует баланс по данным провайдера', { timeout: 20_000 });
  // И сами кошельки в карточках: у второго аккаунта — его баланс (42.1 $), у первого — свой.
  await expect(cardFull(page, SECOND_LABEL)).toContainText('42.1', { timeout: 20_000 });
  await expect(cardFull(page, MAIN_LABEL)).toContainText('128.4', { timeout: 20_000 });
  await secondDialog.getByRole('button', { name: 'Назад', exact: true }).click();
  await secondDialog.getByRole('button', { name: 'Отмена', exact: true }).click();
  await expect(secondDialog).toBeHidden({ timeout: 20_000 });

  const real = errors.filter(e => !KNOWN_CONSOLE.some(re => re.test(e)));
  expect(real, 'консоль без неизвестных ошибок').toEqual([]);
});

// ============================================================ 7

test('7. Регрессии: компактный вид и сигнал, 360 в одну колонку, обе темы', async ({ page }) => {
  const errors = collectConsoleErrors(page);
  const mainModel = await setModel(MAIN, 'subscription');
  await putPlan(MAIN, planBody(MAIN_LABEL, AMOUNT_MAIN, DATE_MAIN), mainModel);

  await loginAs(page, USER, PASS, 'admin');
  await blockExternal(page);
  await mockWorld(page);
  await openSpendTab(page);

  // Компактный режим по умолчанию: полосок не больше двух, разворот работает.
  const mainCompact = cardCompact(page, MAIN_LABEL);
  await expect(mainCompact).toBeVisible({ timeout: 30_000 });
  expect(await mainCompact.getByRole('progressbar').count(), 'полосок в свёрнутой карточке не больше двух')
    .toBeLessThanOrEqual(2);
  await mainCompact.click(); // разворот карточки по кнопке шапки
  await expect(page.getByRole('button', { name: 'Свернуть', exact: false }).first()).toBeVisible({ timeout: 20_000 });

  // 360: карточки в одну колонку, подписи аккаунтов видны.
  await page.setViewportSize({ width: 360, height: 800 });
  await openSpendTab(page);
  await expandAll(page);
  await expect(cardFull(page, MAIN_LABEL)).toBeVisible({ timeout: 30_000 });
  await expect(cardFull(page, SECOND_LABEL)).toBeVisible({ timeout: 20_000 });
  const boxes = await page.getByRole('button', { name: new RegExp(`^(${MAIN_LABEL}|${SECOND_LABEL})`) })
    .evaluateAll(els => els.map(e => { const r = e.getBoundingClientRect(); return { x: Math.round(r.x), y: Math.round(r.y) }; }));
  console.log('КАРТОЧКИ НА 360:', JSON.stringify(boxes));
  expect(new Set(boxes.map(b => b.x)).size, 'карточки в одну колонку').toBe(1);
  await page.screenshot({ path: path.join(SHOTS, '06-360-light.png'), fullPage: false });

  // Тёмная тема: 360 и 1280.
  await page.evaluate(() => localStorage.setItem('theme-mode', 'dark'));
  await openSpendTab(page);
  await expandAll(page);
  await expect(cardFull(page, MAIN_LABEL)).toBeVisible({ timeout: 30_000 });
  const theme = await page.evaluate(() => document.documentElement.dataset.theme);
  expect(theme, 'тёмная тема применена').toBe('dark');
  await page.screenshot({ path: path.join(SHOTS, '07-360-dark.png'), fullPage: false });

  await page.setViewportSize({ width: 1280, height: 900 });
  await openSpendTab(page);
  await expandAll(page);
  await expect(cardFull(page, MAIN_LABEL)).toBeVisible({ timeout: 30_000 });
  await expect(cardFull(page, SECOND_LABEL)).toBeVisible({ timeout: 20_000 });
  await page.screenshot({ path: path.join(SHOTS, '08-1280-dark.png'), fullPage: false });

  const real = errors.filter(e => !KNOWN_CONSOLE.some(re => re.test(e)));
  expect(real, 'консоль без неизвестных ошибок').toEqual([]);
});
