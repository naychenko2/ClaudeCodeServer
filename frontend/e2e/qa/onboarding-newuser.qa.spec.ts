// Приёмка знакомства (онбординга) — сквозной сценарий нового пользователя.
// Стенд: qa-mock-движок на :18199 (см. onboarding-mock-engine.mjs) отвечает вместо LLM,
// поэтому интервью идёт настоящими ходами CLI, а правки персон — настоящим кодом.
//
// Сценарии:
//   A — первый вход, личное знакомство, проектное знакомство (проект и обычный);
//   B — отклонения: отказ от каркаса, перезагрузка посреди знакомства, два проекта подряд,
//       проект без руководителя, повторное открытие знакомства.
//
// Каждый тест — свой свежий пользователь (префикс qa-onb-), уборка в afterAll.

import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import { api, collectConsoleErrors, type Api } from './helpers';

const PREFIX = 'qa-onb-';

test.describe.configure({ mode: 'serial' });

let request: APIRequestContext;
let adminToken: string;
let admin: Api;

// Свежий пользователь: создаём через админский API, ставим слоты на qa-mock-model,
// чтобы его ходы уходили в мок-движок, а не в боевой LLM.
type FreshUser = { username: string; password: string; token: string; id: string };
const createdUsers: string[] = [];
const createdProjects: string[] = [];

async function freshUser(tag: string): Promise<FreshUser> {
  const stamp = Date.now().toString().slice(-6);
  const username = `${PREFIX}${tag}-${stamp}`;
  const password = 'qa-onboarding-pass-2026';
  const u = await admin.post<{ id: string }>('/api/users', { username, password, role: 'user' });
  createdUsers.push(u.id);
  await admin.put(`/api/admin/users/${u.id}/model-tiers`, {
    strong: 'qa-mock-model', medium: 'qa-mock-model', weak: 'qa-mock-model',
  });
  const r = await request.post('/api/auth/login', { data: { username, password } });
  expect(r.ok(), `вход нового пользователя ${username} → ${r.status()}`).toBeTruthy();
  const token = (await r.json()).token as string;
  return { username, password, token, id: u.id };
}

async function userApi(token: string): Promise<Api> {
  return api(request, token);
}

async function createProject(token: string, name: string): Promise<string> {
  const cl = await userApi(token);
  const root = `/tmp/${PREFIX}${Date.now().toString().slice(-8)}`;
  const p = await cl.post<{ id: string }>('/api/projects', { name, rootPath: root, createDirectory: true });
  createdProjects.push(p.id);
  return p.id;
}

// Внешние домены (шрифты) отдаём пустым ответом ДО первой загрузки. Именно fulfill, а не
// abort: abort рвёт сетевой стек Chromium, и он начинает валить ЛОКАЛЬНЫЕ запросы
// ERR_NETWORK_CHANGED — страница остаётся пустой (проверено 07.12.2026).
async function blockExternal(page: Page): Promise<void> {
  await page.route(/^https?:\/\/(?!127\.0\.0\.1|localhost)/, r => r.fulfill({ status: 204, body: '' }));
}

// Hash-SPA: смена hash без перезагрузки не переключает экран (память qa-hash-spa-needs-reload).
// Настоящая загрузка документа — goto с query-бустом: N растёт, same-document не случится.
// Первая загрузка бывает пустой (динамический импорт порвался) — перезагружаем; при второй
// пустой собираем ошибки консоли в отчёт, чтобы видеть причину.
let navSeq = 0;
async function goHash(page: Page, route: string): Promise<void> {
  const root = page.locator('#root');
  const pageErrors: string[] = [];
  page.on('pageerror', e => pageErrors.push(String(e).slice(0, 200)));
  for (let attempt = 1; attempt <= 5; attempt++) {
    navSeq += 1;
    // Навигация иногда обрывается (ERR_ABORTED: приложение перезагружает страницу само) —
    // это не повод падать, следующая попытка цикла.
    const navigated = await page.goto(`/?r=${navSeq}${route}`)
      .then(() => true).catch(() => false);
    if (!navigated) continue;
    // Ждём РЕНДЕР, а не просто видимость: #root есть в статическом index.html и «виден»
    // раньше, чем React смонтирует содержимое (проверено 07.12.2026 — evaluate сразу даёт 0).
    // И ждём конца проверки входа: заставка «Проверяю вход» — тоже ребёнок #root, при быстрых
    // переходах она залипает и страница выглядит готовой, хотя приложение ещё не поднялось.
    const appeared = await root.waitFor({ state: 'visible', timeout: 30_000 })
      .then(() => root.locator(':scope > *').first().waitFor({ state: 'attached', timeout: 30_000 }))
      .then(() => expect(page.getByText('Проверяю вход')).toHaveCount(0, { timeout: 30_000 }))
      .then(() => true).catch(() => false);
    if (appeared) return;
    // Между попытками снимаю SW и кэши (память qa-stand-project-switch-and-sw:
    // SW может молча отдать кэш); затем перезагрузка идёт уже без SW
    await page.evaluate(async () => {
      try {
        for (const r of await navigator.serviceWorker.getRegistrations()) await r.unregister();
        for (const k of await caches.keys()) await caches.delete(k);
      } catch { /* нет SW — не страшно */ }
    }).catch(() => { /* страница могла не исполниться */ });
    const errs = await page.evaluate(() =>
      (performance.getEntriesByType('resource') as PerformanceResourceTiming[])
        .filter(e => e.responseStatus && e.responseStatus >= 400)
        .map(e => `${e.name.slice(-60)} → ${e.responseStatus}`));
    test.info().attachments.push({
      name: `пусто-попытка-${attempt}-${route.slice(0, 20)}`,
      contentType: 'text/plain',
      body: Buffer.from(`#root пуст: ${(await root.count()) ? 'да' : 'нет'}\n` +
        `url: ${page.url()}\n` +
        `ошибки ресурсов:\n${errs.join('\n') || '(нет)'}\n` +
        `исключения страницы:\n${pageErrors.join('\n') || '(нет)'}`),
    });
  }
  await expect(root).not.toBeEmpty({ timeout: 120_000 });
}

// Вход в приложение настоящей формой: init-скрипт с токеном не выживает (см. память
// qa-login-via-form-only), а rate-limit на /api/auth/login лечится повтором.
async function loginViaUi(page: Page, username: string, password: string): Promise<void> {
  await blockExternal(page);
  await goHash(page, '/');
  const field = page.getByPlaceholder('Имя пользователя');
  await field.waitFor({ state: 'visible', timeout: 60_000 });
  for (let attempt = 1; attempt <= 4; attempt++) {
    await field.fill(username);
    await page.getByPlaceholder('Пароль').fill(password);
    await page.getByRole('button', { name: 'Войти' }).click();
    try {
      // Форма должна уйти — иначе попытка не засчитана (429 под видом неверного пароля)
      await field.waitFor({ state: 'detached', timeout: 15_000 });
      return;
    } catch {
      if (attempt < 4) await page.waitForTimeout(20_000);
    }
  }
  throw new Error('вход через форму не удался');
}

// Скриншот-свидетельство: пишем рядом с артефактами прогона.
async function shot(page: Page, name: string): Promise<void> {
  await page.screenshot({ path: `test-results/qa-onboarding-w1/${name}.png`, fullPage: false });
}

// Дождаться, пока ассистент ответит: ждём появления текста в ленте.
// Отправка реплики из UI + ожидание результата по REST-истории (не по SignalR-ленте).
async function sayRest(page: Page, token: string, sid: string, reply: string): Promise<void> {
  const from = await countResults(token, sid);
  const box = page.locator('textarea.cc-composer-input').last();
  await box.waitFor({ state: 'visible', timeout: 60_000 });
  await box.fill(reply);
  await box.press('Enter');
  await waitResultApi(token, sid, from);
}
// Проектная версия sayRest: история по /api/projects/{pid}/sessions/{sid}/history.
async function sayRestProject(page: Page, token: string, pid: string, sid: string, reply: string): Promise<void> {
  const cl = await userApi(token);
  const h = await cl.get<any>(`/api/projects/${pid}/sessions/${sid}/history`);
  const arr: any[] = Array.isArray(h) ? h : (h.messages ?? []);
  const from = arr.filter(m => m.kind === 'result').length;
  const box = page.locator('textarea.cc-composer-input').last();
  await box.waitFor({ state: 'visible', timeout: 60_000 });
  await box.fill(reply);
  await box.press('Enter');
  const t0 = Date.now();
  for (;;) {
    const hh = await cl.get<any>(`/api/projects/${pid}/sessions/${sid}/history`);
    const a2: any[] = Array.isArray(hh) ? hh : (hh.messages ?? []);
    if (a2.filter(m => m.kind === 'result').length > from) return;
    if (Date.now() - t0 > 90_000) return;
    await new Promise(r => setTimeout(r, 1200));
  }
}
async function waitForText(page: Page, text: string, timeout = 60_000): Promise<void> {
  await expect(page.getByText(text, { exact: false }).first()).toBeVisible({ timeout });
}

// Отправить реплику в композере оверлея знакомства и дождаться ответа.
async function say(page: Page, reply: string, expectText: string): Promise<void> {
  const box = page.locator('textarea.cc-composer-input').last();
  await box.fill(reply);
  await box.press('Enter');
  await waitForText(page, expectText);
}

// URL упавших ответов (для диагностики 404/5xx в консоли).
function trackFails(page: Page): string[] {
  const sink: string[] = [];
  page.on('response', r => { if (r.status() >= 400) sink.push(`${r.status()} ${r.url()}`); });
  return sink;
}
// Ожидание нового result в истории по REST ( SignalR под нагрузкой вянет — REST надёжен).
async function waitResultApi(token: string, sid: string, from: number, timeoutMs = 90_000): Promise<any[]> {
  const cl = await userApi(token);
  const t0 = Date.now();
  for (;;) {
    const h = await cl.get<any>(`/api/chats/${sid}/history`);
    const arr: any[] = Array.isArray(h) ? h : (h.messages ?? []);
    if (arr.filter(m => m.kind === 'result').length > from) return arr;
    if (Date.now() - t0 > timeoutMs) return arr;
    await new Promise(r => setTimeout(r, 1200));
  }
}
async function countResults(token: string, sid: string): Promise<number> {
  const cl = await userApi(token);
  const h = await cl.get<any>(`/api/chats/${sid}/history`);
  const arr: any[] = Array.isArray(h) ? h : (h.messages ?? []);
  return arr.filter(m => m.kind === 'result').length;
}
async function me(token: string): Promise<any> {
  const cl = await userApi(token);
  return cl.get<any>('/api/auth/me');
}

// Шум route-блокировки внешних доменов (шрифты дают net::ERR_FAILED) — не ошибка фичи.
function realErrors(errors: string[]): string[] {
  // Шум стенда: 404 баланса мок-провайдера, рваный динамический импорт при перезагрузке,
  // оборванные внешние шрифты при route-блокировке
  return errors.filter(e => !e.includes('ERR_FAILED') && !e.includes('ERR_NETWORK_CHANGED')
    && !e.includes('404 (Not Found)')
    && !e.includes('Failed to fetch dynamically imported module'));
}

// Переключить режим мок-движка: его ручки живут вне стенда (свой порт).
// 'project-nomarker' — сценарий без маркера <project-preset> (волна 1, пункт 4).
const MOCK_URL = process.env.QA_MOCK_URL || 'http://127.0.0.1:18199';
async function mockMode(mode: 'auto' | 'user' | 'project' | 'project-nomarker'): Promise<void> {
  const r = await request.post(`${MOCK_URL}/mock/interview`, { data: { mode } });
  expect(r.ok(), `мок-движок: режим ${mode} → ${r.status()}`).toBeTruthy();
}

test.beforeAll(async ({ playwright, baseURL }) => {
  request = await playwright.request.newContext({ baseURL });
  const r = await request.post('/api/auth/login', { data: { username: process.env.E2E_USER || 'admin', password: process.env.E2E_PASS || '12345' } });
  expect(r.ok(), `вход admin → ${r.status()} (пароль свежего стенда — из лога, env E2E_PASS)`).toBeTruthy();
  adminToken = (await r.json()).token as string;
  admin = api(request, adminToken);
});

test.afterAll(async () => {
  for (const id of createdProjects.splice(0).reverse()) {
    try { await admin.del(`/api/projects/${id}`); } catch { /* уборка best-effort */ }
  }
  for (const id of createdUsers.splice(0).reverse()) {
    try { await admin.del(`/api/users/${id}`); } catch { /* уборка best-effort */ }
  }
  await request?.dispose();
});

// ── Сценарий A ────────────────────────────────────────────────────────────────

test('A1: первый вход нового пользователя — видны все три приглашения', async ({ page }) => {
  const u = await freshUser('a1');
  const errors = collectConsoleErrors(page);
  const fails = trackFails(page);
  await loginViaUi(page, u.username, u.password);

  const m = await me(u.token);
  expect(m.needsOnboarding, 'новый пользователь ждёт знакомства').toBe(true);
  expect(m.defaultPersonaId, 'у нового пользователя есть дефолт-персона (заготовка)').toBeTruthy();

  // 1. Карточка-приглашение в разделе «Персоны»
  await goHash(page, '/#/personas');
  await expect(page.getByText('Ваш ассистент пока стандартный')).toBeVisible({ timeout: 30_000 });
  await expect(page.getByRole('button', { name: 'Познакомиться' }).first()).toBeVisible();
  await shot(page, 'a1-02-персоны-приглашение');

  // 2. Точка у аватара — суффикс в aria-label кнопки AI-действий
  const fab = page.getByRole('button', { name: /AI-действия/ });
  await expect(fab).toBeVisible({ timeout: 20_000 });
  await expect(fab).toHaveAttribute('aria-label', /знакомство с ассистентом не пройдено/);

  // 3. Строка в настройках проекта: у проекта без руководителя
  const projectId = await createProject(u.token, `${PREFIX}a1-проект`);
  await goHash(page, `/#/project/${projectId}`);
  await page.getByRole('button', { name: 'Настройки проекта' }).first().click();
  await expect(page.getByText('У проекта нет руководителя')).toBeVisible({ timeout: 30_000 });
  await expect(page.getByRole('button', { name: 'Познакомиться с проектом' })).toBeVisible();
  await shot(page, 'a1-03-настройки-проекта');

  if (realErrors(errors).length) console.log('сеть:', JSON.stringify(fails));
  expect(realErrors(errors), 'в консоли не должно быть ошибок фичи').toEqual([]);
});

test('A2: личное знакомство до конца — персона обновлена, приглашения погасли', async ({ page }) => {
  const u = await freshUser('a2');
  const errors = collectConsoleErrors(page);
  const fails = trackFails(page);
  await loginViaUi(page, u.username, u.password);

  await goHash(page, '/#/personas');
  await page.getByRole('button', { name: 'Познакомиться' }).first().click();
  // Оверлей знакомства
  await expect(page.getByRole('button', { name: 'Начать заново' })).toBeVisible({ timeout: 30_000 });

  await waitForText(page, 'как к вам обращаться');
  const sid = (await me(u.token)).onboardingSessionId as string;
  await sayRest(page, u.token, sid, 'Меня зовут Анна, я веду разработку внутреннего сервиса.');
  await sayRest(page, u.token, sid, 'Общайся тепло и по делу, коротко, без воды.');
  await shot(page, 'a2-02-предпросмотр-персоны');
  // Финал без третьей реплики: мок назначает дефолт сразу после правки персоны,
  // оверлей закрывается сам по result финализирующего хода
  await expect(page.getByRole('button', { name: 'Начать заново' })).toBeHidden({ timeout: 90_000 });
  await shot(page, 'a2-03-финал');

  // Персона обновлена: имя, роль
  const cl = await userApi(u.token);
  const personas = await cl.get<any>('/api/personas');
  const list: any[] = Array.isArray(personas) ? personas : (personas.personas ?? []);
  const current = await me(u.token);
  const p = list.find((x: any) => x.id === current.defaultPersonaId);
  expect(p?.name, 'имя ассистента').toBe('Анна');
  expect(p?.role, 'роль ассистента').toBe('Личный ассистент');

  // Приглашения погасли: needsOnboarding снят, карточки в «Персонах» больше нет
  const m = await me(u.token);
  expect(m.needsOnboarding, 'знакомство завершено').toBe(false);
  await goHash(page, '/#/personas');
  await expect(page.getByText('Ваш ассистент пока стандартный')).toHaveCount(0, { timeout: 30_000 });
  await shot(page, 'a2-04-приглашение-погасло');

  if (realErrors(errors).length) console.log('сеть:', JSON.stringify(fails));
  expect(realErrors(errors), 'в консоли не должно быть ошибок фичи').toEqual([]);
});

// ── Хелпер: личное знакомство до конца (нужно всем проектным сценариям) ───────
// Оверлей закрывается сам по result финализирующего хода (set_default без подтверждения).
// Страница должна быть РЕАЛЬНО отрисована, иначе «баннера нет» — истина на пустом экране
// Открыть страницу проекта и дождаться баннера знакомства. Приложение изредка залипает
// на заставке при быстрых переходах подряд (B3 открывает два проекта один за другим) —
// тогда повторяем навигацию, а не ждём мёртвые 180 с.
async function goProjectWithBanner(page: Page, pid: string): Promise<void> {
  const primary = page.getByTestId('intro-primary');
  for (let attempt = 1; attempt <= 3; attempt++) {
    await goHash(page, `/#/project/${pid}`);
    if (await primary.waitFor({ state: 'visible', timeout: 20_000 }).then(() => true).catch(() => false)) return;
  }
  await expect(primary, 'баннер знакомства проекта').toBeVisible({ timeout: 10_000 });
}

async function expectPageRendered(page: Page): Promise<void> {
  await expect(page.locator('#root')).not.toBeEmpty({ timeout: 60_000 });
  await expect(page.getByText('Чаты').first()).toBeVisible({ timeout: 60_000 });
}

async function finishUserIntro(page: Page, token: string): Promise<void> {
  await goHash(page, '/#/personas');
  await page.getByRole('button', { name: 'Познакомиться' }).first().click();
  await expect(page.getByRole('button', { name: 'Начать заново' })).toBeVisible({ timeout: 60_000 });
  await waitForText(page, 'как к вам обращаться');
  const sid = (await me(token)).onboardingSessionId as string;
  await sayRest(page, token, sid, 'Меня зовут Анна, я веду разработку.');
  await sayRest(page, token, sid, 'Общайся тепло и по делу.');
  await expect(page.getByRole('button', { name: 'Начать заново' })).toBeHidden({ timeout: 90_000 });
}

// ── Сценарий A (продолжение) ──────────────────────────────────────────────────

test('A3: проектное знакомство (разработка софта) — каркас, команда, руководитель', async ({ page }) => {
  const u = await freshUser('a3');
  const errors = collectConsoleErrors(page);
  const fails = trackFails(page);
  await loginViaUi(page, u.username, u.password);
  await finishUserIntro(page, u.token);

  const projectId = await createProject(u.token, `${PREFIX}a3-разработка софта`);
  const cl = await userApi(u.token);
  await goHash(page, `/#/project/${projectId}`);

  // Баннер рабочего пространства: руководителя нет — открываем по первичной кнопке
  await expect(page.getByText('У проекта пока нет руководителя')).toBeVisible({ timeout: 30_000 });
  await shot(page, 'a3-01-баннер-проекта');
  await page.getByTestId('intro-primary').click();
  await expect(page.getByRole('button', { name: 'Из разговора' })).toBeVisible({ timeout: 30_000 });

  await waitForText(page, 'Знакомимся с проектом');
  const psid = (await cl.get<any>(`/api/projects/${projectId}`)).onboardingSessionId as string;
  await sayRestProject(page, u.token, projectId, psid, 'Это про разработку софта — внутренний сервис на Python.');
  await sayRestProject(page, u.token, projectId, psid, 'Нужна задача отслеживания багов, чтобы команда их разбирала.');

  // Карточка каркаса: выбираем «Создать»
  await expect(page.getByText('Разложить проект по полочкам')).toBeVisible({ timeout: 30_000 });
  await shot(page, 'a3-02-карточка-каркаса');
  await page.getByRole('button', { name: 'Создать', exact: true }).first().click();
  // Доклад о применении каркаса приходит ходом от приложения
  await waitForText(page, 'Готово: создала каркас');

  // Команда: мок предлагает Тимура, соглашаемся
  await say(page, 'Да, давай собери команду.', 'я бы позвал Тимур');
  await say(page, 'Да, давай.', 'Создаю Тимура');
  // Финал без реплики: set_default закрывает сессию, оверлей гаснет по result
  await expect(page.getByRole('button', { name: 'Из разговора' })).toBeHidden({ timeout: 60_000 });
  await shot(page, 'a3-03-финал-проектного');

  // Итог: руководитель назначен, каркас применён
  const pr = await cl.get<any>(`/api/projects/${projectId}`);
  expect(pr.defaultPersonaId, 'у проекта появился руководитель').toBeTruthy();
  expect(pr.presetKey, 'каркас применён').toBe('dev');

  // Баннер погас: карточек обоих вариантов на проекте больше нет
  await goHash(page, `/#/project/${projectId}`);
  await expectPageRendered(page);
  await expect(page.getByText('У проекта пока нет руководителя')).toHaveCount(0, { timeout: 30_000 });
  await expect(page.getByText('Разложить проект по полочкам?')).toHaveCount(0, { timeout: 30_000 });
  await shot(page, 'a3-04-баннер-погас');

  if (realErrors(errors).length) console.log('сеть:', JSON.stringify(fails));
  expect(realErrors(errors), 'в консоли не должно быть ошибок фичи').toEqual([]);
});

test('A4: обычный проект (документы) — тоже доходит до руководителя', async ({ page }) => {
  const u = await freshUser('a4');
  const errors = collectConsoleErrors(page);
  const fails = trackFails(page);
  await loginViaUi(page, u.username, u.password);
  await finishUserIntro(page, u.token);

  const projectId = await createProject(u.token, `${PREFIX}a4-договоры`);
  const cl = await userApi(u.token);
  await goHash(page, `/#/project/${projectId}`);
  await expect(page.getByText('У проекта пока нет руководителя').first()).toBeVisible({ timeout: 30_000 });
  await page.getByTestId('intro-primary').click();
  await expect(page.getByRole('button', { name: 'Из разговора' })).toBeVisible({ timeout: 30_000 });

  await waitForText(page, 'Знакомимся с проектом');
  const psid = (await cl.get<any>(`/api/projects/${projectId}`)).onboardingSessionId as string;
  await sayRestProject(page, u.token, projectId, psid, 'Это про документы: договоры и регламенты.');
  await sayRestProject(page, u.token, projectId, psid, 'Нужен регламент согласования договоров.');

  await expect(page.getByText('Разложить проект по полочкам')).toBeVisible({ timeout: 30_000 });
  await shot(page, 'a4-01-карточка-каркаса');
  await page.getByRole('button', { name: 'Создать', exact: true }).first().click();
  await waitForText(page, 'Готово: создала каркас');

  await say(page, 'Да, давай собери команду.', 'я бы позвал Тимур');
  await say(page, 'Да, давай.', 'Создаю Тимура');
  // Финал без реплики: set_default закрывает сессию, оверлей гаснет по result
  await expect(page.getByRole('button', { name: 'Из разговора' })).toBeHidden({ timeout: 60_000 });
  await shot(page, 'a4-02-финал-проектного');

  const pr = await cl.get<any>(`/api/projects/${projectId}`);
  expect(pr.defaultPersonaId, 'у проекта появился руководитель').toBeTruthy();
  expect(pr.presetKey, 'каркас применён').toBe('docs');

  if (realErrors(errors).length) console.log('сеть:', JSON.stringify(fails));
  expect(realErrors(errors), 'в консоли не должно быть ошибок фичи').toEqual([]);
});

// ── Сценарий B ────────────────────────────────────────────────────────────────

test('B1: отказ от каркаса («Не нужно») — отказ зафиксирован', async ({ page }) => {
  const u = await freshUser('b1');
  await loginViaUi(page, u.username, u.password);
  const cl = await userApi(u.token);
  await finishUserIntro(page, u.token);

  const projectId = await createProject(u.token, `${PREFIX}b1-разработка`);
  await goHash(page, `/#/project/${projectId}`);
  await page.getByTestId('intro-primary').click();
  await expect(page.getByRole('button', { name: 'Из разговора' })).toBeVisible({ timeout: 30_000 });

  await waitForText(page, 'Знакомимся с проектом');
  const psid = (await cl.get<any>(`/api/projects/${projectId}`)).onboardingSessionId as string;
  await sayRestProject(page, u.token, projectId, psid, 'Это про разработку софта.');
  await sayRestProject(page, u.token, projectId, psid, 'Нужна задача отслеживания багов.');

  await page.getByRole('button', { name: 'Не нужно' }).first().click();
  await waitForText(page, 'Каркас не нужен');
  await shot(page, 'b1-01-отказ-от-каркаса');

  const pr = await cl.get<any>(`/api/projects/${projectId}`);
  expect(pr.presetKey, 'отказ зафиксирован в presetKey=none').toBe('none');
});

test('B2: перезагрузка посреди знакомства — разговор продолжается', async ({ page }) => {
  const u = await freshUser('b2');
  await loginViaUi(page, u.username, u.password);

  await goHash(page, '/#/personas');
  await page.getByRole('button', { name: 'Познакомиться' }).first().click();
  await expect(page.getByRole('button', { name: 'Начать заново' })).toBeVisible({ timeout: 60_000 });
  await waitForText(page, 'как к вам обращаться');
  const sid = (await me(u.token)).onboardingSessionId as string;
  await sayRest(page, u.token, sid, 'Меня зовут Анна, я веду разработку.');

  // Перезагрузка посреди интервью: после второй реплики мок уже финализирует —
  // «посреди» здесь ровно между репликами
  await page.reload();
  await goHash(page, '/#/personas');
  await page.getByRole('button', { name: 'Познакомиться' }).first().click();
  await expect(page.getByRole('button', { name: 'Начать заново' })).toBeVisible({ timeout: 60_000 });
  // Прежняя реплика на месте — разговор не начат заново
  await expect(page.getByText('Меня зовут Анна', { exact: false }).first()).toBeVisible();
  await shot(page, 'b2-01-после-перезагрузки');

  await sayRest(page, u.token, sid, 'Общайся тепло и по делу.');
  await expect(page.getByRole('button', { name: 'Начать заново' })).toBeHidden({ timeout: 90_000 });
  const m = await me(u.token);
  expect(m.needsOnboarding, 'знакомство завершилось после перезагрузки').toBe(false);
});

test('B3: два проекта подряд — у каждого своя сессия знакомства', async ({ page }) => {
  const u = await freshUser('b3');
  await loginViaUi(page, u.username, u.password);
  const cl = await userApi(u.token);
  await finishUserIntro(page, u.token);

  const pids = [
    await createProject(u.token, `${PREFIX}b3-первый`),
    await createProject(u.token, `${PREFIX}b3-второй`),
  ];
  for (const [i, pid] of pids.entries()) {
    if (i > 0) {
      // Диплинк не переключает проект с проекта: App переписывает hash по history.state,
      // где лежит снимок прежнего проекта. Чищу state и выхожу на список проектов
      await page.evaluate(() => history.replaceState(null, '', ' '));
      await goHash(page, '/#/projects');
    }
    await goProjectWithBanner(page, pid);
    await page.getByTestId('intro-primary').click();
    await expect(page.getByRole('button', { name: 'Из разговора' })).toBeVisible({ timeout: 30_000 });
    await waitForText(page, 'Знакомимся с проектом');
    const psid = (await cl.get<any>(`/api/projects/${pid}`)).onboardingSessionId as string;
    await sayRestProject(page, u.token, pid, psid, 'Это про разработку софта.');
    await sayRestProject(page, u.token, pid, psid, 'Нужна первая задача.');
    await page.getByRole('button', { name: 'Создать', exact: true }).first().click();
    await waitForText(page, 'Готово: создала каркас');
    await say(page, 'Да, давай собери команду.', 'я бы позвал Тимур');
    await say(page, 'Да, давай.', 'Создаю Тимура');
  // Финал без реплики: set_default закрывает сессию, оверлей гаснет по result
  await expect(page.getByRole('button', { name: 'Из разговора' })).toBeHidden({ timeout: 60_000 });
    const pr = await cl.get<any>(`/api/projects/${pid}`);
    expect(pr.defaultPersonaId, `проект №${i + 1}: руководитель назначен`).toBeTruthy();
    expect(pr.onboardingSessionId ?? null, `проект №${i + 1}: сессия знакомства закрыта`).toBeNull();
  }
});

// B4: проект без руководителя — баннер висит и предлагает путь
test('B4: проект без руководителя — баннер гаснет только по «Позже»', async ({ page }) => {
  const u = await freshUser('b4');
  await loginViaUi(page, u.username, u.password);
  const projectId = await createProject(u.token, `${PREFIX}b4-без-руководителя`);

  await goHash(page, `/#/project/${projectId}`);
  await expect(page.getByText('У проекта пока нет руководителя')).toBeVisible({ timeout: 30_000 });
  await shot(page, 'b4-01-баннер');

  // «Позже» гасит карточку в этом браузере (localStorage)
  await page.getByRole('button', { name: 'Позже' }).first().click();
  await expectPageRendered(page);
  await expect(page.getByText('У проекта пока нет руководителя')).toHaveCount(0, { timeout: 10_000 });
  await shot(page, 'b4-02-после-позже');
});

// B5: повторное открытие знакомства после финала — финал не сбрасывается
test('B5: повторное открытие знакомства после финала — не запускает заново', async ({ page }) => {
  const u = await freshUser('b5');
  await loginViaUi(page, u.username, u.password);

  await finishUserIntro(page, u.token);

  // Прямой заход в оверлей знакомства после финала
  await goHash(page, '/#/intro');
  await page.waitForTimeout(5_000);
  await shot(page, 'b5-01-повторное-открытие');
  const m = await me(u.token);
  expect(m.needsOnboarding, 'финал не сбрасывается повторным открытием').toBe(false);
});

// B6 (волна 1, D1+D3): карточку каркаса закрыли БЕЗ выбора — баннер «Остался один шаг»
// завершается «Закончить без папок» БЕЗ перезагрузки (presetKey='none'), а «Настроить
// подробнее» открывает НОВУЮ сессию знакомства (≠ завершённой).
test('B6: каркас без выбора — «Закончить без папок» гасит баннер без перезагрузки; «Настроить подробнее» — новая сессия', async ({ page }) => {
  const u = await freshUser('b6');
  const errors = collectConsoleErrors(page);
  const fails = trackFails(page);
  const cl = await userApi(u.token);
  await loginViaUi(page, u.username, u.password);
  await finishUserIntro(page, u.token);

  const projectId = await createProject(u.token, `${PREFIX}b6-каркас-без-выбора`);
  await goHash(page, `/#/project/${projectId}`);
  await expect(page.getByText('У проекта пока нет руководителя')).toBeVisible({ timeout: 30_000 });
  await page.getByTestId('intro-primary').click();
  await expect(page.getByRole('button', { name: 'Из разговора' })).toBeVisible({ timeout: 30_000 });
  await waitForText(page, 'Знакомимся с проектом');
  const psid = (await cl.get<any>(`/api/projects/${projectId}`)).onboardingSessionId as string;
  expect(psid, 'сессия знакомства открыта').toBeTruthy();

  // Доводим интервью до предложения каркаса
  await sayRestProject(page, u.token, projectId, psid, 'Это про разработку софта — внутренний сервис.');
  await sayRestProject(page, u.token, projectId, psid, 'Нужна задача отслеживания багов.');
  await expect(page.getByText('Разложить проект по полочкам')).toBeVisible({ timeout: 30_000 });
  await shot(page, 'b6-01-карточка-каркаса');

  // КЛЮЧЕВОЙ шаг D1: карточку НЕ выбираем — разговор продолжается до финала знакомства.
  await sayRestProject(page, u.token, projectId, psid, 'Да, давай собери команду.');
  await waitForText(page, 'я бы позвал Тимур');
  await sayRestProject(page, u.token, projectId, psid, 'Да, давай.');
  await expect(page.getByRole('button', { name: 'Из разговора' })).toBeHidden({ timeout: 90_000 });
  await shot(page, 'b6-02-знакомство-завершено-без-выбора');

  // Состояние после финала без выбора каркаса
  const pr = await cl.get<any>(`/api/projects/${projectId}`);
  expect(pr.defaultPersonaId, 'руководитель назначен').toBeTruthy();
  expect(pr.presetKey, 'каркас остался pending — человек его не выбрал').toBe('pending');
  expect(pr.onboardingSessionId ?? null, 'сессия знакомства закрыта').toBeNull();

  // Баннер варианта Б по серверному состоянию
  await goHash(page, `/#/project/${projectId}`);
  await expectPageRendered(page);
  await expect(page.getByText('Остался один шаг — папки и правила')).toBeVisible({ timeout: 30_000 });
  await shot(page, 'b6-03-баннер-остался-один-шаг');

  // D3: «Настроить подробнее» после финала — новая сессия знакомства (≠ завершённой)
  await page.getByTestId('intro-primary').click();
  await expect(page.getByRole('button', { name: 'Из разговора' })).toBeVisible({ timeout: 30_000 });
  await waitForText(page, 'Знакомимся с проектом');
  const pr2 = await cl.get<any>(`/api/projects/${projectId}`);
  expect(pr2.onboardingSessionId, 'новая сессия открыта').toBeTruthy();
  expect(pr2.onboardingSessionId, 'новая сессия ≠ завершённой').not.toBe(psid);

  // Выходим из оверлея: «Позже» в шапке оверлея (title про сохранение разговора).
  // Кнопка баннера «Позже» тоже есть, но у неё другой title («Скрыть на этом устройстве»)
  await page.locator('button[title*="Выйти — разговор сохранится"]').first().click();
  await expect(page.getByRole('button', { name: 'Из разговора' })).toHaveCount(0, { timeout: 15_000 });
  await expect(page.getByText('Остался один шаг — папки и правила')).toBeVisible({ timeout: 30_000 });

  // D1: «Закончить без папок» — баннер гаснет БЕЗ перезагрузки страницы
  await page.evaluate(() => { (window as any).__qaNoReload = true; });
  await page.getByTestId('intro-decline').click();
  await expect(page.getByText('Остался один шаг — папки и правила')).toHaveCount(0, { timeout: 30_000 });
  const noReload = await page.evaluate(() => (window as any).__qaNoReload === true);
  expect(noReload, 'баннер погас без перезагрузки страницы').toBe(true);
  await shot(page, 'b6-04-после-закончить-без-папок');
  const pr3 = await cl.get<any>(`/api/projects/${projectId}`);
  expect(pr3.presetKey, 'presetKey=none зафиксирован').toBe('none');

  if (realErrors(errors).length) console.log('сеть:', JSON.stringify(fails));
  expect(realErrors(errors), 'в консоли не должно быть ошибок фичи').toEqual([]);
});
// B7: отложить знакомство («Позже») и вернуться позже + страховка «Начать заново»
test('B7: «Позже» откладывает знакомство, возврат продолжает тот же разговор', async ({ page }) => {
  const u = await freshUser('b7');
  const errors = collectConsoleErrors(page);
  const fails = trackFails(page);
  await loginViaUi(page, u.username, u.password);

  await goHash(page, '/#/personas');
  await page.getByRole('button', { name: 'Познакомиться' }).first().click();
  await waitForText(page, 'как к вам обращаться');
  const sid1 = (await me(u.token)).onboardingSessionId as string;
  await sayRest(page, u.token, sid1, 'Меня зовут Анна, я веду разработку.');

  // Страховки на месте?
  const restartBtn = await page.getByRole('button', { name: 'Начать заново' }).count();
  const applyBtn = await page.getByRole('button', { name: 'Применить итоги разговора' }).count();
  console.log('B7 кнопки-страховки: «Начать заново» =', restartBtn, ', «Применить итоги разговора» =', applyBtn);
  await shot(page, 'b7-01-знакомство-и-страховки');

  // «Позже» — отложить и уйти
  await page.getByRole('button', { name: 'Позже' }).first().click();
  await expect(page.getByRole('button', { name: 'Начать заново' })).toBeHidden({ timeout: 15_000 });
  await shot(page, 'b7-02-после-позже');
  const sid2 = (await me(u.token)).onboardingSessionId as string;
  console.log('B7 сессия знакомства до/после «Позже»:', sid1, '/', sid2, '— сохранилась =', sid1 === sid2);
  expect(sid2, 'разговор сохранился — сессия та же').toBe(sid1);

  // Возвращаемся позже — разговор продолжается с того же места
  await goHash(page, '/#/personas');
  await page.getByRole('button', { name: 'Познакомиться' }).first().click();
  await expect(page.getByRole('button', { name: 'Начать заново' })).toBeVisible({ timeout: 60_000 });
  await shot(page, 'b7-03-возврат-разговора');

  // «Начать заново» — страховка: переспрашивает заново
  await page.getByRole('button', { name: 'Начать заново' }).click();
  await page.waitForTimeout(1_500);
  await shot(page, 'b7-04-подтверждение-заново');
  const confirm = page.getByRole('button', { name: 'Начать заново', exact: true }).last();
  await confirm.click({ timeout: 15_000 });
  await page.waitForTimeout(8_000);
  await shot(page, 'b7-05-после-заново');
  const sid3 = (await me(u.token)).onboardingSessionId as string;
  console.log('B7 сессия после «Начать заново»:', sid3, '— новая =', sid3 !== sid1);

  if (realErrors(errors).length) console.log('сеть:', JSON.stringify(fails));
  expect(realErrors(errors), 'в консоли не должно быть ошибок фичи').toEqual([]);
});

// B8 (волна 1, D2): «Больше не предлагать» — серверный отказ, он переживает другой
// браузер (новый browser context с чистым storage); «Вернуть» в тосте возвращает баннер.
test('B8: отказ переживает новый браузер, «Вернуть» в тосте возвращает баннер', async ({ page, browser }) => {
  const u = await freshUser('b8');
  const errors = collectConsoleErrors(page);
  const fails = trackFails(page);
  const cl = await userApi(u.token);
  await loginViaUi(page, u.username, u.password);
  const projectId = await createProject(u.token, `${PREFIX}b8-отказ-знакомство`);
  await goHash(page, `/#/project/${projectId}`);
  await expect(page.getByText('У проекта пока нет руководителя')).toBeVisible({ timeout: 30_000 });

  // Второй контекст логиним ДО «Больше не предлагать»: у тоста «Вернуть» потолок 8 с,
  // поэтому тяжёлый вход — до клика, а сам клик «Вернуть» — сразу после него
  const ctx2 = await browser.newContext();
  const page2 = await ctx2.newPage();
  await loginViaUi(page2, u.username, u.password);
  await goHash(page2, `/#/project/${projectId}`);
  await expect(page2.getByText('У проекта пока нет руководителя')).toBeVisible({ timeout: 30_000 });
  await shot(page2, 'b8-01-второй-контекст-баннер-есть');

  // Цикл 1: отказ → «Вернуть» в тосте (в пределах окна 8 с) — баннер вернулся
  await page.getByTestId('intro-decline').click();
  await expect(page.getByTestId('toast')).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId('toast').getByRole('button', { name: 'Вернуть' })).toBeVisible();
  await page.getByTestId('toast').getByRole('button', { name: 'Вернуть' }).click();
  await expect(page.getByText('У проекта пока нет руководителя')).toBeVisible({ timeout: 30_000 });
  const r1 = await cl.get<any>(`/api/projects/${projectId}`);
  expect(r1.introState ?? null, 'после «Вернуть» отказ снят').not.toBe('declined');

  // Цикл 2: отказ снова — теперь проверяем новый контекст (чистый storage)
  await page.getByTestId('intro-decline').click();
  await expect(page.getByTestId('toast')).toBeVisible({ timeout: 15_000 });
  const r2 = await cl.get<any>(`/api/projects/${projectId}`);
  expect(r2.introState, 'отказ дошёл до сервера (D2)').toBe('declined');
  // Обновляем второй контекст через goHash: у него ретраи на пустой #root и залипшую
  // «Проверяю вход» — голый reload на этом стенде иногда отдаёт пустую страницу
  await goHash(page2, `/#/project/${projectId}`);
  await expectPageRendered(page2);
  await expect(page2.getByText('У проекта пока нет руководителя')).toHaveCount(0, { timeout: 30_000 });
  await shot(page2, 'w1-d2-новый-контекст-баннера-нет');
  // «Вернуть» — баннер возвращается в обоих браузерах после обновления
  await page.getByTestId('toast').getByRole('button', { name: 'Вернуть' }).click();
  await expect(page.getByText('У проекта пока нет руководителя')).toBeVisible({ timeout: 30_000 });
  const r3 = await cl.get<any>(`/api/projects/${projectId}`);
  expect(r3.introState ?? null, 'после второго «Вернуть» отказ снят').not.toBe('declined');
  await shot(page2, 'w1-d2-второй-контекст-после-возврата');
  await ctx2.close();

  if (realErrors(errors).length) console.log('сеть:', JSON.stringify(fails));
  expect(realErrors(errors), 'в консоли не должно быть ошибок фичи').toEqual([]);
});

// B9 (волна 1, сценарий 4): модель НЕ выдала маркер <project-preset> — карточка каркаса
// не показывается, знакомство доходит до финала, руководитель назначен, баннер варианта Б
// завершается «Закончить без папок» (presetKey='none').
test('B9: маркера нет — карточки каркаса нет, «Закончить без папок» работает', async ({ page }) => {
  const u = await freshUser('b9');
  const errors = collectConsoleErrors(page);
  const fails = trackFails(page);
  const cl = await userApi(u.token);
  await loginViaUi(page, u.username, u.password);
  await finishUserIntro(page, u.token);
  const projectId = await createProject(u.token, `${PREFIX}b9-без-маркера`);
  await goHash(page, `/#/project/${projectId}`);
  await page.getByTestId('intro-primary').click();
  await expect(page.getByRole('button', { name: 'Из разговора' })).toBeVisible({ timeout: 30_000 });
  await waitForText(page, 'Знакомимся с проектом');
  const psid = (await cl.get<any>(`/api/projects/${projectId}`)).onboardingSessionId as string;

  // Режим мока «без маркера» — на шаге каркаса <project-preset> не выдаётся
  await mockMode('project-nomarker');
  try {
    await sayRestProject(page, u.token, projectId, psid, 'Это про разработку софта — внутренний сервис.');
    await sayRestProject(page, u.token, projectId, psid, 'Нужна задача отслеживания багов.');
    // Карточки каркаса нет: маркера не было
    await expect(page.getByText('Разложить проект по полочкам')).toHaveCount(0, { timeout: 10_000 });
    await shot(page, 'b9-01-карточки-каркаса-нет');
  } finally {
    await mockMode('auto');
  }

  // Дальше разговор идёт обычным сценарием (режим вернули в auto)
  await sayRestProject(page, u.token, projectId, psid, 'Да, давай собери команду.');
  await waitForText(page, 'я бы позвал Тимур');
  await sayRestProject(page, u.token, projectId, psid, 'Да, давай.');
  await expect(page.getByRole('button', { name: 'Из разговора' })).toBeHidden({ timeout: 90_000 });
  await shot(page, 'b9-02-финал-без-маркера');

  const pr = await cl.get<any>(`/api/projects/${projectId}`);
  expect(pr.defaultPersonaId, 'руководитель назначен').toBeTruthy();
  expect(pr.presetKey, 'каркас остался pending').toBe('pending');
  expect(pr.onboardingSessionId ?? null, 'сессия знакомства закрыта').toBeNull();

  // Вариант Б: «Закончить без папок» работает и когда маркера не было
  await goHash(page, `/#/project/${projectId}`);
  await expectPageRendered(page);
  await expect(page.getByText('Остался один шаг — папки и правила')).toBeVisible({ timeout: 30_000 });
  await page.evaluate(() => { (window as any).__qaNoReload = true; });
  await page.getByTestId('intro-decline').click();
  await expect(page.getByText('Остался один шаг — папки и правила')).toHaveCount(0, { timeout: 30_000 });
  expect(await page.evaluate(() => (window as any).__qaNoReload === true), 'баннер погас без перезагрузки').toBe(true);
  await shot(page, 'b9-03-после-закончить-без-папок');
  const pr2 = await cl.get<any>(`/api/projects/${projectId}`);
  expect(pr2.presetKey, 'presetKey=none зафиксирован').toBe('none');

  if (realErrors(errors).length) console.log('сеть:', JSON.stringify(fails));
  expect(realErrors(errors), 'в консоли не должно быть ошибок фичи').toEqual([]);
});

// B10 (волна 1, сценарий 5): на ширине 360 px кнопки баннера — не меньше 40 px по высоте
// (тач-цель, proposal.md:204-216). Проверяем вариант А: он появляется сразу после создания
// проекта, без интервью. Кнопки обоих вариантов — один компонент Button size="md".
test('B10: ширина 360 — кнопки баннера не ниже 40 px', async ({ page }) => {
  const u = await freshUser('b10');
  const errors = collectConsoleErrors(page);
  await page.setViewportSize({ width: 360, height: 780 });
  await loginViaUi(page, u.username, u.password);
  const projectId = await createProject(u.token, `${PREFIX}b10-360`);
  await goHash(page, `/#/project/${projectId}`);
  await expect(page.getByText('У проекта пока нет руководителя')).toBeVisible({ timeout: 30_000 });
  await shot(page, 'b10-01-баннер-360');

  // Кнопки баннера — по testId: primary, decline, later
  const ids = ['intro-primary', 'intro-decline', 'intro-later'];
  const heights: Record<string, number> = {};
  for (const id of ids) {
    const box = await page.getByTestId(id).boundingBox();
    expect(box, `кнопка ${id} видна на 360`).not.toBeNull();
    heights[id] = Math.round((box?.height ?? 0) * 10) / 10;
    expect(heights[id], `высота ${id} ≥ 40 px`).toBeGreaterThanOrEqual(40);
  }
  console.log('B10 высоты кнопок:', JSON.stringify(heights));

  if (realErrors(errors).length) console.log('ошибки консоли:', JSON.stringify(realErrors(errors)));
  expect(realErrors(errors), 'в консоли не должно быть ошибок фичи').toEqual([]);
});
