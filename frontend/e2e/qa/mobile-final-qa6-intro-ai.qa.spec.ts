import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import { api, collectConsoleErrors, login, type Api } from './helpers';

// Вера · QA-6 (задача ec488817) · шов интро-карточек и AI-кнопка таббара.
//
// Кандидат: feat/mobile-unified-ui, HEAD 253a82c33 (merge 9145ee00d).
// Главный риск слияния — развод конфликта в ProjectIntroCard (баннер) и LeadCard
// (карточка руководителя): обе рендерятся рядом в сайдбаре проекта.
//
// Решение Андрея 10.12: карточка «Руководитель готов» не показывается никогда —
// кейс В (руководитель есть, баннер скрыт) теперь ждёт ПУСТОЙ экран.
//
// Проверяем:
//   · шов интро-карточек: нет руководителя → баннер; руководитель + каркас
//     'pending' → баннер; руководитель и баннер скрыт → ничего;
//     declined без руководителя → карточка. Ровно одна карточка на экране;
//     «Позже» гасит карточку, после перезагрузки она не возвращается;
//   · AI-кнопка таббара: idle → палитра; один ждущий чат → сразу в него;
//     несколько → шторка «Ждут вашего ответа» со списком и переходом;
//     состояние «работает» и точка знакомства.
//
// Фикстуры шва интро — проекты на стенде (созданы через REST, лид назначен
// make-default, каркас — POST /preset, declined — POST /intro/decline):
//   A 9d49fcbb… без руководителя, каркас pending, intro=null  → баннер (вариант А)
//   B 3a1d0790… руководитель есть, каркас pending, intro=null  → баннер (вариант Б)
//   C f226aa00… руководитель есть, каркас none, intro=done     → ничего (решение 10.12)
//   D ecdfaf80… без руководителя, declined, каркас pending      → карточка LeadCard
// Фикстура экрана — проект qa-mob-final-git2 с чатом (тот же, что в QA-4/QA-5).

const OUT = '../../../.cc-attachments/qa-mobile-final';

const PROJ_A = '9d49fcbb-c1bf-45eb-9e99-b14a57a0b6e3'; // баннер А: нет руководителя
const PROJ_B = '3a1d0790-c9c9-453a-b8bb-1e19d7b12e2d'; // баннер Б: руководитель + pending
const PROJ_C = 'f226aa00-8c62-4ca9-8532-f82e4934c2a6'; // карточка: руководитель, баннер скрыт
const PROJ_D = 'ecdfaf80-3ec1-4e95-95e3-35105e77e408'; // карточка: declined без руководителя

// Фикстура «busy»: личная задача со сроком сегодня — её панель держит
// beginAiBusy вокруг запроса классификации.
const TASK_TITLE = 'QA-6 задача busy';

let request: APIRequestContext;
let token: string;
let client: Api;
let taskId = '';

async function loginViaUi(page: Page, username: string, password: string) {
  await page.goto('/#/home');
  await page.waitForTimeout(1200);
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
    await page.waitForTimeout(12000);
  }
  throw new Error('вход не удался');
}

/** Что видно на экране проекта по карточкам знакомства. */
async function introState(page: Page) {
  return page.evaluate(() => {
    const has = (sel: string) => !!document.querySelector(sel);
    const text = (document.body.innerText || '');
    return {
      // Баннер ProjectIntroCard — по его testid'ам
      bannerQuick: has('[data-testid="intro-quick"]'),
      bannerLater: has('[data-testid="intro-later"]'),
      bannerScaffoldTitle: text.includes('Остался один шаг — папки и правила'),
      bannerNoLeadTitle: text.includes('У проекта пока нет руководителя'),
      // Карточка LeadCard (ветка «нет руководителя») — по тексту её кнопки.
      // Карточки «Руководитель готов» больше нет (решение Андрея 10.12)
      leadAssign: text.includes('Назначить руководителя'),
      leadNoLeadTitle: text.includes('У проекта пока нет руководителя') && text.includes('Назначить руководителя'),
    };
  });
}

test.describe.configure({ mode: 'serial' });

test.beforeAll(async ({ playwright, baseURL }) => {
  request = await playwright.request.newContext({ baseURL });
  token = await login(request);
  client = api(request, token);

  const today = new Date();
  const due = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
  const t = await client.post<{ id: string }>('/api/tasks', { title: TASK_TITLE, dueDate: due, status: 'todo' });
  taskId = t.id;
});

test.afterAll(async () => {
  if (taskId) await client.del(`/api/tasks/${taskId}`);
  await request?.dispose();
});

// ── 1. Шов интро-карточек ────────────────────────────────────────────────────────────────
const INTRO_CASES = [
  { id: PROJ_A, name: 'А: нет руководителя → баннер', expect: 'banner' },
  { id: PROJ_B, name: 'Б: руководитель + каркас pending → баннер', expect: 'banner' },
  { id: PROJ_C, name: 'В: руководитель, баннер скрыт → ничего (решение 10.12)', expect: 'none' },
  { id: PROJ_D, name: 'Г: declined без руководителя → карточка', expect: 'card' },
];

for (const c of INTRO_CASES) {
  test(`И-1 · ${c.name} (ровно одна карточка)`, async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await loginViaUi(page, 'admin', '12345');
    await page.goto(`/?qa=${Date.now()}#/project/${c.id}`);
    await page.waitForTimeout(7000);
    await page.screenshot({ path: `${OUT}/qa6-intro-${c.id.slice(0, 8)}.png` });

    const s = await introState(page);
    console.log(`[QA6] интро ${c.id.slice(0, 8)}`, JSON.stringify(s));

    const bannerVisible = s.bannerQuick || s.bannerLater;
    const cardVisible = s.leadAssign;

    // Ровно одна карточка: баннер и карточка не показываются одновременно
    expect(bannerVisible && cardVisible, 'на экране не обе карточки сразу').toBe(false);
    if (c.expect === 'banner') {
      expect(bannerVisible, 'показан баннер знакомства').toBe(true);
    } else if (c.expect === 'card') {
      expect(cardVisible, 'показана карточка руководителя').toBe(true);
    } else {
      // Решение 10.12: при руководителе и скрытом баннере экран пуст —
      // подсказку о готовности оставляет строка «Проект готов к работе»
      expect(bannerVisible, 'баннер не показан').toBe(false);
      expect(cardVisible, 'карточка руководителя не показана').toBe(false);
    }
  });
}

test('И-2 · «Позже» гасит карточку, после перезагрузки не возвращается', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await loginViaUi(page, 'admin', '12345');
  await page.goto(`/?qa=${Date.now()}#/project/${PROJ_A}`);
  await page.waitForTimeout(7000);

  const before = await introState(page);
  console.log('[QA6] интро до «Позже»', JSON.stringify(before));
  expect(before.bannerQuick || before.bannerLater, 'баннер показан до «Позже»').toBe(true);

  await page.locator('[data-testid="intro-later"]').first().click();
  await page.waitForTimeout(1500);
  const after = await introState(page);
  console.log('[QA6] интро после «Позже»', JSON.stringify(after));
  expect(after.bannerQuick && after.bannerLater, 'баннер погас после «Позже»').toBe(false);

  // Ключ «Позже» записан в localStorage
  const laterKey = await page.evaluate(id => localStorage.getItem(`cc_project_intro_later:${id}:lead`), PROJ_A);
  console.log('[QA6] ключ «Позже»', laterKey);
  expect(laterKey, 'ключ «Позже» записан').toBe('1');

  // После перезагрузки карточка не возвращается
  await page.reload();
  await page.waitForTimeout(7000);
  const reloaded = await introState(page);
  console.log('[QA6] интро после перезагрузки', JSON.stringify(reloaded));
  expect(reloaded.bannerQuick && reloaded.bannerLater, 'после перезагрузки баннер не вернулся').toBe(false);
});

test('И-3 · «Позже» карточки LeadCard гасит её (declined без руководителя)', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await loginViaUi(page, 'admin', '12345');
  await page.goto(`/?qa=${Date.now()}#/project/${PROJ_D}`);
  await page.waitForTimeout(7000);

  const before = await introState(page);
  console.log('[QA6] карточка до «Позже»', JSON.stringify(before));
  expect(before.leadAssign, 'карточка «Назначить руководителя» показана').toBe(true);

  await page.getByRole('button', { name: 'Позже', exact: true }).first().click();
  await page.waitForTimeout(1500);
  const after = await introState(page);
  console.log('[QA6] карточка после «Позже»', JSON.stringify(after));
  expect(after.leadAssign, 'карточка погасла после «Позже»').toBe(false);

  await page.reload();
  await page.waitForTimeout(7000);
  const reloaded = await introState(page);
  console.log('[QA6] карточка после перезагрузки', JSON.stringify(reloaded));
  expect(reloaded.leadAssign, 'после перезагрузки карточка не вернулась').toBe(false);
});

// ── 2. AI-кнопка таббара ────────────────────────────────────────────────────────────────
test('А-1 · idle: тап по AI-кнопке открывает палитру', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await loginViaUi(page, 'admin', '12345');
  await page.goto(`/?qa=${Date.now()}#/chats`);
  await page.waitForTimeout(7000);

  const fab = page.locator('.cc-fab[data-state]').first();
  await expect(fab, 'AI-кнопка таббара есть').toBeVisible({ timeout: 15000 });
  const state = await fab.getAttribute('data-state');
  const aria = await page.locator('.cc-fab[data-state]').first()
    .evaluate(el => el.parentElement?.getAttribute('aria-label'));
  console.log('[QA6] AI-кнопка: data-state', state, 'aria', aria);
  expect(state, 'в покое data-state=idle').toBe('idle');

  await fab.click();
  await page.waitForTimeout(2000);
  await page.screenshot({ path: `${OUT}/qa6-ai-palette.png` });
  const palette = await page.evaluate(() => {
    const d = Array.from(document.querySelectorAll('[role="dialog"], [aria-label="AI-палитра"]'));
    return d.map(x => x.getAttribute('aria-label') || (x.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 40));
  });
  console.log('[QA6] палитра', JSON.stringify(palette));
  expect(palette.length, 'палитра открылась').toBeGreaterThan(0);
  expect(palette.some(p => /AI-палитра|Что сделать/.test(p)), 'палитра AI открылась').toBe(true);
});

test('А-2 · точка знакомства видна, пока знакомство с ассистентом не пройдено', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await loginViaUi(page, 'admin', '12345');
  await page.goto(`/?qa=${Date.now()}#/chats`);
  await page.waitForTimeout(7000);

  const st = await page.evaluate(() => {
    const fab = document.querySelector('.cc-fab[data-state]');
    const btn = fab?.parentElement;
    const dot = fab ? [...fab.children].find(c =>
      (c as HTMLElement).getAttribute?.('aria-hidden') !== null
      && String((c as HTMLElement).style?.border ?? '').includes('solid')) : null;
    return { aria: btn?.getAttribute('aria-label'), dot: !!dot };
  });
  console.log('[QA6] точка знакомства', JSON.stringify(st));
  expect(st.aria, 'aria-label говорит про знакомство').toContain('знакомство');
  expect(st.dot, 'IntroDot нарисован на AI-кнопке').toBe(true);
});

test('А-3 · один ждущий чат: тап ведёт в него, палитра не открывается', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await loginViaUi(page, 'admin', '12345');
  // Статус 'waiting' на живом стенде не воспроизводится (его ставит только карточка
  // от живого CLI), поэтому состав ждущих подменяем на уровне ответа сводки:
  // проверяем ВЕТКУ фронта (развилку тапа и переход), а не серверную выдачу статуса.
  await page.route('**/api/home/summary*', async route => {
    const res = await route.fetch();
    const body = await res.json();
    const base = body.active?.[0];
    const waiting = {
      id: 'qa6-waiting-1', projectId: null, projectName: null, name: 'QA-6 ждущий чат',
      status: 'waiting', lastMessage: null, personaId: null, taskId: null, taskDone: false,
      messageCount: 1, updatedAt: new Date().toISOString(), origin: 'user', isPinned: false,
      tags: [], participants: null, expiresAfterMinutes: null,
    };
    await route.fulfill({
      status: 200, contentType: 'application/json',
      body: JSON.stringify({ ...body, active: [waiting, ...(base ? [base] : [])] }),
    });
  });

  await page.goto(`/?qa=${Date.now()}#/chats`);
  await page.waitForTimeout(8000);

  const fab = page.locator('.cc-fab[data-state]').first();
  await expect(fab, 'AI-кнопка таббара есть').toBeVisible({ timeout: 15000 });
  const state = await fab.getAttribute('data-state');
  const aria = await page.evaluate(() => {
    const f = document.querySelector('.cc-fab[data-state]');
    return f?.parentElement?.getAttribute('aria-label') ?? null;
  });
  console.log('[QA6] AI-кнопка: data-state', state, 'aria', aria);
  expect(state, 'при ждущем чате data-state=awaiting').toBe('awaiting');
  expect(aria, 'aria-label упоминает ожидание').toContain('ждёт ответа');

  await fab.click();
  await page.waitForTimeout(2500);
  await page.screenshot({ path: `${OUT}/qa6-ai-awaiting-one.png` });
  const after = await page.evaluate(() => ({
    hash: location.hash,
    openChat: localStorage.getItem('cc_open_chat'),
    palette: !!document.querySelector('[aria-label="AI-палитра"]'),
    sheet: (document.body.innerText || '').includes('Ждут вашего ответа'),
  }));
  console.log('[QA6] после тапа (один ждущий)', JSON.stringify(after));
  expect(after.palette, 'палитра не открылась').toBe(false);
  expect(after.sheet, 'шторка со списком не открылась (один ждущий)').toBe(false);
  expect(after.openChat, 'переход в ждущий чат задан').toBe('qa6-waiting-1');
});

test('А-6 · десктоп: плавающая FAB ведёт себя как раньше (палитра по тапу)', async ({ page }) => {
  const errors = collectConsoleErrors(page);
  const failed: string[] = [];
  page.on('response', r => { if (r.status() >= 400) failed.push(`${r.status()} ${r.url()}`); });
  page.on('requestfailed', r => failed.push(`failed ${r.url()}`));
  await page.setViewportSize({ width: 1280, height: 900 });
  await loginViaUi(page, 'admin', '12345');
  await page.goto(`/?qa=${Date.now()}#/chats`);
  await page.waitForTimeout(7000);

  const fab = page.locator('button.cc-fab[data-state]').first();
  await expect(fab, 'плавающая FAB на десктопе есть').toBeVisible({ timeout: 15000 });
  const state = await fab.getAttribute('data-state');
  const aria = await fab.getAttribute('aria-label');
  console.log('[QA6] десктоп FAB: data-state', state, 'aria', aria);
  expect(state, 'FAB в покое: data-state=idle').toBe('idle');

  await fab.click();
  await page.waitForTimeout(2000);
  await page.screenshot({ path: `${OUT}/qa6-1280-ai-palette.png` });
  const palette = await page.evaluate(() =>
    Array.from(document.querySelectorAll('[role="dialog"], [aria-label="AI-палитра"]'))
      .map(x => x.getAttribute('aria-label') || (x.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 40)));
  console.log('[QA6] десктоп палитра', JSON.stringify(palette));
  expect(palette.some(p => /AI-палитра|Что сделать/.test(p)), 'палитра открылась по тапу FAB').toBe(true);
  console.log('[QA6] ошибки консоли (десктоп FAB)', JSON.stringify(errors));
  const failedList = failed.slice(0, 20);
  console.log('[QA6] упавшие запросы', JSON.stringify(failedList));
  expect(errors.filter(e => !/503/.test(e)), 'ошибок консоли нет').toEqual([]);
});

test('А-5 · «работает»: data-state=busy, пока AI занят', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await loginViaUi(page, 'admin', '12345');
  // Задача-фикстура создаётся в beforeAll: панель задачи держит beginAiBusy
  // вокруг запроса классификации — ответ задерживаем, чтобы поймать busy.
  await page.route('**/api/tasks/ai/classify*', async route => {
    await new Promise(r => setTimeout(r, 6000));
    await route.fulfill({
      status: 200, contentType: 'application/json',
      body: JSON.stringify({ labels: [], priority: 'medium' }),
    });
  });

  await page.goto(`/?qa=${Date.now()}#/chats`);
  await page.waitForTimeout(6000);
  await page.getByRole('button', { name: 'Задачи', exact: true }).first().click();
  await page.waitForTimeout(4000);
  await page.getByText(TASK_TITLE).first().click();
  await page.waitForTimeout(3500);

  const fab = page.locator('.cc-fab[data-state]').first();
  await expect(fab, 'AI-кнопка таббара видна поверх панели задачи').toBeVisible({ timeout: 15000 });
  expect(await fab.getAttribute('data-state'), 'в покое data-state=idle').toBe('idle');

  // Запускаем AI-действие над открытой задачей (тот же путь, что из палитры)
  await page.evaluate(() =>
    window.dispatchEvent(new CustomEvent('cc-ai-run', { detail: { action: 'task.classify' } })));
  await page.waitForTimeout(1500);
  await page.screenshot({ path: `${OUT}/qa6-ai-busy.png` });
  expect(await fab.getAttribute('data-state'), 'пока AI занят — data-state=busy').toBe('busy');

  await page.waitForTimeout(6500);
  expect(await fab.getAttribute('data-state'), 'после завершения работы — data-state=idle').toBe('idle');
});

test('А-4 · несколько ждущих: шторка «Ждут вашего ответа» со списком и переходом', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await loginViaUi(page, 'admin', '12345');
  await page.route('**/api/home/summary*', async route => {
    const res = await route.fetch();
    const body = await res.json();
    const mk = (id: string, name: string) => ({
      id, projectId: null, projectName: null, name, status: 'waiting', lastMessage: null,
      personaId: null, taskId: null, taskDone: false, messageCount: 1,
      updatedAt: new Date().toISOString(), origin: 'user', isPinned: false,
      tags: [], participants: null, expiresAfterMinutes: null,
    });
    await route.fulfill({
      status: 200, contentType: 'application/json',
      body: JSON.stringify({ ...body, active: [mk('qa6-waiting-1', 'QA-6 первый'), mk('qa6-waiting-2', 'QA-6 второй')] }),
    });
  });

  await page.goto(`/?qa=${Date.now()}#/chats`);
  await page.waitForTimeout(8000);

  const fab = page.locator('.cc-fab[data-state]').first();
  await expect(fab, 'AI-кнопка таббара есть').toBeVisible({ timeout: 15000 });
  expect(await fab.getAttribute('data-state'), 'при нескольких ждущих data-state=awaiting').toBe('awaiting');

  await fab.click();
  await page.waitForTimeout(2000);
  await page.screenshot({ path: `${OUT}/qa6-ai-awaiting-many.png` });

  const sheet = await page.evaluate(() => {
    const d = Array.from(document.querySelectorAll('[role="dialog"], [aria-label]'))
      .find(x => /Ждут вашего ответа/.test((x.textContent || '')));
    return {
      found: !!d,
      aria: d?.getAttribute('aria-label') ?? null,
      rows: d ? Array.from(d.querySelectorAll('button')).map(b => (b.textContent || '').replace(/\s+/g, ' ').trim()) : [],
      palette: !!document.querySelector('[aria-label="AI-палитра"]'),
    };
  });
  console.log('[QA6] шторка ждущих', JSON.stringify(sheet));
  expect(sheet.found, 'шторка «Ждут вашего ответа» открылась').toBe(true);
  expect(sheet.rows.some(r => /QA-6 первый/.test(r)), 'в шторке есть первый ждущий чат').toBe(true);
  expect(sheet.rows.some(r => /QA-6 второй/.test(r)), 'в шторке есть второй ждущий чат').toBe(true);
  expect(sheet.palette, 'палитра не открылась').toBe(false);

  // Переход по строке шторки
  await page.getByRole('button', { name: /QA-6 второй/ }).first().click();
  await page.waitForTimeout(2500);
  const after = await page.evaluate(() => ({
    openChat: localStorage.getItem('cc_open_chat'),
    sheet: (document.body.innerText || '').includes('Ждут вашего ответа'),
  }));
  console.log('[QA6] после тапа по строке', JSON.stringify(after));
  expect(after.openChat, 'переход в выбранный чат задан').toBe('qa6-waiting-2');
  expect(after.sheet, 'шторка закрылась').toBe(false);
});
