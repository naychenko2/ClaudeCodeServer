// QA-Г31 · живая приёмка первого входа детского режима (Вера).
// Стенд: http://127.0.0.1:5561 (worktree kids-first-entry, ветка fix/kids-first-entry после
// слияния МЕРЖ-8). Фронт раздаётся из frontend/dist этого дерева, бэк — dotnet run из него же.
//
// Сценарии: 1 — первый вход без причины (названа причина, нет обещания уведомления);
// 2 — разные причины дают разные тексты; 3 — меню взрослого поверх ворот (1280/768/360);
// 4 — у взрослого видна причина и переход; 5 — плашка не врёт; 6 — чат правил догоняет
// смену маршрута.

import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';

const CONFIG = resolve(process.cwd(), '../../../backend/ClaudeHomeServer/appsettings.Local.json');
const BACKUP = resolve(process.cwd(), '.cc-attachments/qa/kids-g31/providers-backup.json');

/** Убрать/вернуть провайдера «qa» из конфига стенда и перезапустить стенд.
 *  Живой «маршрут не резолвится»: профиль ребёнка ссылается на провайдера, которого нет. */
function flipProvider(on: boolean) {
  const cfg = JSON.parse(readFileSync(CONFIG, 'utf8'));
  if (on) {
    // Возвращаем ровно исходный набор провайдеров (бэкап снимается один раз).
    cfg.LlmProviders = JSON.parse(readFileSync(BACKUP, 'utf8'));
  } else {
    if (!existsSync(BACKUP)) {
      mkdirSync(resolve(process.cwd(), '.cc-attachments/qa/kids-g31'), { recursive: true });
      writeFileSync(BACKUP, JSON.stringify(cfg.LlmProviders, null, 2));
    }
    delete cfg.LlmProviders.qa;
  }
  writeFileSync(CONFIG, JSON.stringify(cfg, null, 2));
  execFileSync('systemctl', ['--user', 'restart', 'ccs-qa-g31.service']);
  // Ждём, пока стенд снова отвечает.
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    try {
      const r = execFileSync('curl', ['-s', '-o', '/dev/null', '-w', '%{http_code}',
        `${BASE}/api/projects`], { encoding: 'utf8' });
      if (r.trim() === '401') return;
    } catch { /* стенд ещё поднимается */ }
    execFileSync('sleep', ['2']);
  }
  throw new Error('стенд не поднялся после рестарта');
}

const BASE = process.env.PLAYWRIGHT_BASE_URL || 'http://127.0.0.1:5561';
const ADMIN_U = 'admin';
const ADMIN_PW = process.env.E2E_PASS || 'dev-master';
const CHILD_U = 'qa_g31_child';
const CHILD_PW = 'Childqa12345';
const SUBJECT = 'math';
const SHOTS = resolve(process.cwd(), '.cc-attachments/qa/kids-g31/shots');

let req: APIRequestContext;
let adminToken = '';
let childToken = '';
let childId = '';
let projectId = '';

test.describe.configure({ mode: 'serial' });

async function call(method: string, url: string, token: string, data?: unknown) {
  const r = await (req as any)[method](url, {
    headers: { Authorization: `Bearer ${token}` },
    ...(data === undefined ? {} : { data }),
  });
  const text = await r.text();
  let body: any = undefined;
  try { body = text ? JSON.parse(text) : undefined; } catch { body = text; }
  return { status: r.status(), body: body ?? null };
}

async function tokenOf(username: string, password: string) {
  const r = await req.post('/api/auth/login', { data: { username, password } });
  expect(r.ok(), `логин ${username} (${r.status()})`).toBeTruthy();
  return (await r.json()).token as string;
}

/** Профиль ребёнка целиком — под смену сценариев. */
async function putProfile(patch: any) {
  const cur = (await call('get', `/api/users/${childId}/child-profile`, adminToken)).body?.profile ?? {};
  const next = {
    enabled: true,
    guardianUserIds: cur.guardianUserIds ?? [],
    providerKey: cur.providerKey ?? 'qa',
    model: cur.model ?? 'qa-opus',
    spaces: cur.spaces ?? {},
    subjects: cur.subjects ?? [],
    acknowledgeRouteRisk: cur.acknowledgeRouteRisk ?? true,
    ...patch,
  };
  const res = await call('put', `/api/users/${childId}/child-profile`, adminToken, next);
  console.log('QA-PUT-PROFILE', res.status, JSON.stringify(res.body)?.slice(0, 300));
  return res;
}

const WINDOW_NOW = { from: '00:00', to: '23:59', weekdays: [1, 2, 3, 4, 5, 6, 7] };
// Окно, в котором сейчас нет ребёнка: раннее утро (локальное время стенда ~19:00).
function windowNotNow(): { from: string; to: string; weekdays: number[] } {
  return { from: '03:00', to: '04:00', weekdays: [1, 2, 3, 4, 5, 6, 7] };
}

/** Живой статус ребёнка — чтобы читать не только текст, но и код состояния. */
async function childStatus() {
  const r = await call('get', '/api/child/status?space=lessons', childToken);
  return r.body ?? {};
}

/** Вход ребёнка и открытие проекта-предмета. */
async function openChildProject(page: Page, width: number) {
  const bad: string[] = [];
  page.on('response', (r) => { if (r.status() >= 400) bad.push(`${r.status()} ${r.request().method()} ${r.url()}`); });
  page.on('console', (m) => { if (m.type() === 'error') bad.push(`console: ${m.text().slice(0, 160)}`); });
  await page.setViewportSize({ width, height: 900 });
  await page.addInitScript(({ t, id, u }) => {
    localStorage.setItem('cc_token', t);
    localStorage.setItem('cc_role', 'user');
    localStorage.setItem('cc_user_id', id);
    localStorage.setItem('cc_username', u);
    localStorage.removeItem('cc_open_project');
  }, { t: childToken, id: childId, u: CHILD_U });
  await page.goto('/#/home');
  await page.waitForTimeout(3000);
  // Перезагрузка: init-скрипт снимает открытый проект, и ребёнок видит выбор предмета.
  await page.reload();
  await page.waitForTimeout(7000);
  // Ребёнок идёт через выбор предмета — как живой пользователь.
  const tile = page.locator(`[data-testid="child-subject-tile-${SUBJECT}"]`).first();
  for (let attempt = 1; attempt <= 3; attempt++) {
    if (await tile.count() === 0) break;
    await tile.click({ force: true });
    await page.waitForTimeout(6000);
    console.log('QA-G31-CHILD-URL-AFTER-CLICK', attempt, page.url());
    if (page.url().includes('/project/')) break;
  }
  await page.waitForTimeout(4000);
  console.log('QA-G31-CHILD-URL', page.url());
  console.log('QA-G31-CHILD-BAD', JSON.stringify(bad.slice(0, 12)));
}

/** Тексты видимых оверлеев ворот/состояния. */
async function overlayTexts(page: Page) {
  const out: Record<string, string> = {};
  for (const id of ['child-rules-blocked', 'child-rules-error', 'child-timeup-overlay']) {
    const el = page.locator(`[data-testid="${id}"]`);
    if (await el.count() > 0 && await el.first().isVisible().catch(() => false)) {
      out[id] = (await el.first().innerText()).trim();
    }
  }
  return out;
}

test.beforeAll(async ({ playwright }) => {
  mkdirSync(SHOTS, { recursive: true });
  req = await playwright.request.newContext({ baseURL: BASE });
  adminToken = await tokenOf(ADMIN_U, ADMIN_PW);
  childToken = await tokenOf(CHILD_U, CHILD_PW);
  const users = (await call('get', '/api/users', adminToken)).body as any[];
  childId = users.find(u => u.username === CHILD_U)?.id ?? '';
  expect(childId, 'ребёнок есть на стенде').toBeTruthy();
  const projects = (await call('get', '/api/projects', childToken)).body as any[];
  const math = projects.find(p => p.childSubjectId === SUBJECT);
  expect(math, 'проект-предмет есть').toBeTruthy();
  projectId = math.id;
  console.log('QA-G31-PROJECT', projectId);
  // Флаг детского режима админу: без него в «Пользователях» нет кнопки настроек ребёнка.
  await call('put', '/api/feature-flags/child-mode', adminToken, { enabled: true });
});

test.afterAll(async () => {
  await req?.dispose();
});

// ── Сценарий 1: первый вход без причины ────────────────────────────────────────────
test('С1: без маршрута ребёнку названа причина, а не «Правила пока не открываются»', async ({ page }) => {
  // Маршрут ребёнка ссылается на провайдера, которого на стенде нет: маршрут не резолвится.
  await putProfile({ providerKey: 'qa', model: 'qa-opus', acknowledgeRouteRisk: true });
  flipProvider(false);
  try {
    const status = (await call('get', '/api/child/status?space=lessons', childToken)).body;
    console.log('QA-G31-STATUS-NO-ROUTE', JSON.stringify(status));
    expect(status.routeUnavailable, 'бэк называет мёртвый маршрут').toBe(true);

    await openChildProject(page, 1280);
    const texts = await overlayTexts(page);
    console.log('QA-G31-OVERLAYS-NO-ROUTE', JSON.stringify(texts));
    await page.screenshot({ path: resolve(SHOTS, 's1-no-route-1280.png'), fullPage: true });

    const blocked = page.locator('[data-testid="child-rules-blocked"]');
    expect(await blocked.count(), 'показан экран причины').toBeGreaterThan(0);
    const body = await page.locator('body').innerText();
    expect(body, 'причина названа').toMatch(/Помощник пока не может начать|Маршрут не|не на чём работать/);
    expect(body, 'нет безликого текста ворот').not.toContain('Правила пока не открываются');
    expect(body, 'нет обещания уведомления взрослым').not.toMatch(/уведом/i);
    expect(body, 'нет обещания отправки взрослым').not.toMatch(/взрослым отправ/i);
  } finally {
    flipProvider(true);
  }
});

// ── Сценарий 2: разные причины — разные тексты ─────────────────────────────────────
test('С2: разные причины дают разные тексты (route_unavailable, out_of_window, budget_exhausted, time_up, chat_mismatch)', async ({ page }) => {
  const seen: Record<string, string> = {};

  // 1) route_unavailable — живой отказ бэка (маршрут не резолвится: провайдера нет на стенде).
  await putProfile({ providerKey: 'qa', model: 'qa-opus', acknowledgeRouteRisk: true });
  flipProvider(false);
  await openChildProject(page, 1280);
  let t = await overlayTexts(page);
  seen['route_unavailable'] = t['child-rules-blocked'] ?? t['child-rules-error'] ?? '(нет оверлея)';
  console.log('QA-G31-TEXT-route_unavailable', JSON.stringify(seen['route_unavailable']));
  flipProvider(true);

  // 2) out_of_window — окна не покрывают сейчас.
  await putProfile({
    providerKey: 'qa', model: 'qa-opus', acknowledgeRouteRisk: true,
    spaces: { lessons: { windows: [windowNotNow()], dailyMinutes: 60 } },
  });
  const st2 = await childStatus();
  console.log('QA-G31-STATUS-out_of_window', JSON.stringify(st2).slice(0, 260));
  expect(st2.rulesBlockedBy, 'бэк называет причину out_of_window').toBe('out_of_window');
  await openChildProject(page, 1280);
  t = await overlayTexts(page);
  seen['out_of_window'] = t['child-timeup-overlay'] ?? t['child-rules-blocked'] ?? '(нет оверлея)';
  console.log('QA-G31-TEXT-out_of_window', JSON.stringify(seen['out_of_window']));

  // 3) budget_exhausted — дневной бюджет исчерпан.
  await putProfile({
    providerKey: 'qa', model: 'qa-opus', acknowledgeRouteRisk: true,
    dailyBudgetUsd: 0,
    spaces: { lessons: { windows: [WINDOW_NOW], dailyMinutes: 60 } },
  });
  const st3 = await childStatus();
  console.log('QA-G31-STATUS-budget_exhausted', JSON.stringify(st3).slice(0, 260));
  expect(st3.rulesBlockedBy, 'бэк называет причину budget_exhausted').toBe('budget_exhausted');
  await openChildProject(page, 1280);
  t = await overlayTexts(page);
  seen['budget_exhausted'] = t['child-timeup-overlay'] ?? t['child-rules-blocked'] ?? '(нет оверлея)';
  console.log('QA-G31-TEXT-budget_exhausted', JSON.stringify(seen['budget_exhausted']));

  // 4) time_up — дневной лимит минут исчерпан (нулевой лимит).
  await putProfile({
    providerKey: 'qa', model: 'qa-opus', acknowledgeRouteRisk: true,
    dailyBudgetUsd: null,
    spaces: { lessons: { windows: [WINDOW_NOW], dailyMinutes: 0 } },
  });
  const st4 = await childStatus();
  console.log('QA-G31-STATUS-time_up', JSON.stringify(st4).slice(0, 260));
  expect(st4.rulesBlockedBy, 'бэк называет причину time_up').toBe('time_up');
  await openChildProject(page, 1280);
  t = await overlayTexts(page);
  seen['time_up'] = t['child-timeup-overlay'] ?? t['child-rules-blocked'] ?? '(нет оверлея)';
  console.log('QA-G31-TEXT-time_up', JSON.stringify(seen['time_up']));

  // 5) chat_mismatch — ответ бэка подставлен (живой путь закрыт догоном маршрута, см. отчёт).
  await putProfile({
    providerKey: 'qa', model: 'qa-opus', acknowledgeRouteRisk: true,
    spaces: { lessons: { windows: [WINDOW_NOW], dailyMinutes: 60 } },
  });
  await page.route('**/api/child/rules/start', async (route) => {
    await route.fulfill({
      status: 409, contentType: 'application/json',
      body: JSON.stringify({ code: 'chat_mismatch', message: 'Занятие пока недоступно. Попроси взрослого открыть настройки детского режима.' }),
    });
  });
  await openChildProject(page, 1280);
  await page.waitForTimeout(4000);
  t = await overlayTexts(page);
  seen['chat_mismatch'] = t['child-rules-error'] ?? '(нет оверлея)';
  console.log('QA-G31-TEXT-chat_mismatch', JSON.stringify(seen['chat_mismatch']));
  await page.screenshot({ path: resolve(SHOTS, 's2-chat-mismatch-1280.png'), fullPage: true });
  await page.unroute('**/api/child/rules/start');

  // Тексты различаются: не «один на все случаи».
  const values = Object.values(seen);
  expect(new Set(values).size, `тексты различаются: ${JSON.stringify(seen)}`).toBeGreaterThanOrEqual(4);
  // chat_mismatch — своё нейтральное заглавие (WorkspacePage.tsx:463): оно не называет
  // причину, причину называет message бэка ниже (ADR-041).
  expect(seen['chat_mismatch'], 'для chat_mismatch назван свой заголовок').toMatch(/сейчас не выходит/);
  expect(seen['route_unavailable'], 'для route_unavailable назван свой заголовок').toMatch(/Помощник пока не может начать/);
});

// ── Сценарий 3: меню взрослого поверх ворот ────────────────────────────────────────
test('С3: «Выйти» кликабельна поверх ворот правил на 1280/768/360', async ({ page }) => {
  await putProfile({ providerKey: 'qa', model: 'qa-opus', acknowledgeRouteRisk: true });
  flipProvider(false);
  for (const w of [1280, 768, 360]) {
    await openChildProject(page, w);
    const overlay = page.locator('[data-testid="child-rules-blocked"]');
    expect(await overlay.count(), `на ${w} показан оверлей ворот`).toBeGreaterThan(0);

    const menuBtn = page.locator('button[aria-label="Меню"]').first();
    expect(await menuBtn.count(), `на ${w} есть кнопка меню`).toBeGreaterThan(0);
    await menuBtn.click({ force: true });
    await page.waitForTimeout(1200);

    const exitItem = page.getByText('Выйти', { exact: true }).first();
    expect(await exitItem.count(), `на ${w} пункт «Выйти» виден`).toBeGreaterThan(0);
    const box = await exitItem.boundingBox();
    expect(box, `на ${w} пункт «Выйти» измерим`).toBeTruthy();
    // Что лежит поверх центра пункта: сам пункт (или его потомок), а не оверлей.
    const top = await page.evaluate(({ x, y }) => {
      const el = document.elementFromPoint(x, y) as HTMLElement | null;
      return {
        tag: el?.tagName ?? null,
        text: (el?.textContent ?? '').trim().slice(0, 40),
        inOverlay: !!el?.closest('[data-testid="child-rules-blocked"]'),
      };
    }, { x: box!.x + box!.width / 2, y: box!.y + box!.height / 2 });
    console.log(`QA-G31-MENU-${w}`, JSON.stringify(top));
    expect(top.inOverlay, `на ${w} пункт «Выйти» не перекрыт оверлеем`).toBe(false);
    await page.screenshot({ path: resolve(SHOTS, `s3-menu-over-gate-${w}.png`), fullPage: true });
  }
  flipProvider(true);
});

// ── Сценарий 4: у взрослого видна причина и переход ────────────────────────────────
test('С4: у взрослого плашка причины и переход в нужный раздел', async ({ page }) => {
  // Причина: окон нет (правится в разделе «Время» — значит, переход ведёт туда).
  await putProfile({
    providerKey: 'qa', model: 'qa-opus', acknowledgeRouteRisk: true,
    spaces: { lessons: { windows: [], dailyMinutes: 60 } },
  });
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.addInitScript(({ t }) => {
    localStorage.setItem('cc_token', t);
    localStorage.setItem('cc_role', 'admin');
  }, { t: adminToken });
  await page.goto('/#/home');
  await page.waitForTimeout(6000);

  const avatar = page.locator('[role="button"][aria-label^="Меню пользователя"]').first();
  expect(await avatar.count(), 'меню аватара есть').toBeGreaterThan(0);
  await avatar.evaluate((el: HTMLElement) => el.click());
  await page.waitForTimeout(1200);
  const usersItem = page.getByRole('button', { name: 'Пользователи', exact: true }).first();
  expect(await usersItem.count(), 'пункт «Пользователи» есть').toBeGreaterThan(0);
  await usersItem.evaluate((el: HTMLElement) => el.click());
  await page.waitForTimeout(2500);

  const openBtns = page.locator('[data-testid="child-settings-open"]');
  await expect(openBtns.first(), 'кнопка настроек ребёнка есть').toBeVisible({ timeout: 20000 });
  const n = await openBtns.count();
  for (let i = 0; i < n; i++) {
    await openBtns.nth(i).click({ force: true });
    await page.waitForTimeout(2000);
    const dialog = page.locator('.cc-modal-card, .cc-sheet-card').last();
    const text = await dialog.innerText().catch(() => '');
    if (text.includes('Настройки детского режима') && text.includes(CHILD_U)) break;
    await page.locator('.cc-modal-card, .cc-sheet-card').last()
      .getByRole('button', { name: 'Закрыть' }).last().click({ force: true }).catch(() => {});
    await page.waitForTimeout(1000);
  }

  const notice = page.locator('[data-testid="child-settings-readiness"]');
  await expect(notice, 'плашка причины видна').toBeVisible({ timeout: 20000 });
  const noticeText = await notice.innerText();
  console.log('QA-G31-ADMIN-NOTICE', JSON.stringify(noticeText));
  expect(noticeText, 'плашка называет причину').toMatch(/Ребёнок не сможет начать занятия/);
  expect(noticeText, 'причина названа (окон нет)').toMatch(/Окон нет/);
  await page.screenshot({ path: resolve(SHOTS, 's4-admin-notice-1280.png'), fullPage: true });

  // Переход: кнопка плашки ведёт в раздел «Время» (окна — причина здесь).
  const go = page.locator('[data-testid="child-settings-readiness-go"]');
  await expect(go, 'переход в плашке есть').toBeVisible({ timeout: 10000 });
  await go.click({ force: true });
  await page.waitForTimeout(1500);
  const after = await page.locator('.cc-modal-card, .cc-sheet-card').last().innerText();
  console.log('QA-G31-ADMIN-AFTER-GO', JSON.stringify(after.slice(0, 300)));
  expect(after, 'открылся раздел «Время»').toMatch(/Время|Окн|окн/i);
  expect(after, 'в разделе есть окна (а не заглушка)').not.toMatch(/Раздел «[^»]+» наполнит следующий шаг/);
  await page.screenshot({ path: resolve(SHOTS, 's4-admin-go-time-1280.png'), fullPage: true });
});

// ── Сценарий 5: плашка не врёт ─────────────────────────────────────────────────────
test('С5: после «Сохранить» плашка остаётся при неустранённой причине и исчезает при устранённой', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.addInitScript(({ t }) => {
    localStorage.setItem('cc_token', t);
    localStorage.setItem('cc_role', 'admin');
  }, { t: adminToken });

  const openChildWindow = async () => {
    await page.goto('/#/home');
    await page.waitForTimeout(5000);
    const avatar = page.locator('[role="button"][aria-label^="Меню пользователя"]').first();
    await avatar.evaluate((el: HTMLElement) => el.click());
    await page.waitForTimeout(1000);
    await page.getByRole('button', { name: 'Пользователи', exact: true }).first()
      .evaluate((el: HTMLElement) => el.click());
    await page.waitForTimeout(2500);
    const openBtns = page.locator('[data-testid="child-settings-open"]');
    await expect(openBtns.first(), 'кнопка настроек есть').toBeVisible({ timeout: 20000 });
    const n = await openBtns.count();
    for (let i = 0; i < n; i++) {
      await openBtns.nth(i).click({ force: true });
      await page.waitForTimeout(2000);
      const dialog = page.locator('.cc-modal-card, .cc-sheet-card').last();
      const text = await dialog.innerText().catch(() => '');
      if (text.includes('Настройки детского режима') && text.includes(CHILD_U)) return;
      await page.locator('.cc-modal-card, .cc-sheet-card').last()
        .getByRole('button', { name: 'Закрыть' }).last().click({ force: true }).catch(() => {});
      await page.waitForTimeout(1000);
    }
    throw new Error('окно настроек ребёнка не открылось');
  };

  // Поломанный профиль: окон нет → причина есть.
  await putProfile({
    providerKey: 'qa', model: 'qa-opus', acknowledgeRouteRisk: true,
    spaces: { lessons: { windows: [], dailyMinutes: 60 } },
  });
  await openChildWindow();
  const notice = page.locator('[data-testid="child-settings-readiness"]');
  await expect(notice, 'плашка видна (окон нет)').toBeVisible({ timeout: 20000 });

  // «Сохранить» с неустранённой причиной — плашка остаётся.
  const saveBtn = page.getByRole('button', { name: 'Сохранить', exact: true }).last();
  await saveBtn.click({ force: true });
  await page.waitForTimeout(4000);
  console.log('QA-G31-AFTER-SAVE-BROKEN', JSON.stringify((await overlayTexts(page))));
  const noticeAfter = page.locator('[data-testid="child-settings-readiness"]');
  expect(await noticeAfter.count(), 'плашка осталась после сохранения').toBeGreaterThan(0);
  await page.screenshot({ path: resolve(SHOTS, 's5-save-broken-1280.png'), fullPage: true });

  // Устраняем причину в разделе «Время»: добавляем окно и сохраняем.
  const go = page.locator('[data-testid="child-settings-readiness-go"]');
  if (await go.count() > 0) {
    await go.click({ force: true });
    await page.waitForTimeout(1200);
  }
  const addWindow = page.getByRole('button', { name: /Добавить окно/i }).first();
  expect(await addWindow.count(), 'кнопка «Добавить окно» есть').toBeGreaterThan(0);
  await addWindow.click({ force: true });
  await page.waitForTimeout(1200);
  const fromField = page.locator('input[placeholder="09:00"]').last();
  const toField = page.locator('input[placeholder="20:00"]').last();
  await fromField.fill('00:00');
  await toField.fill('23:59');
  await page.waitForTimeout(800);
  await page.screenshot({ path: resolve(SHOTS, 's5-time-section-1280.png'), fullPage: true });
  await page.getByRole('button', { name: 'Сохранить', exact: true }).last().click({ force: true });
  await page.waitForTimeout(5000);

  const noticeFinal = page.locator('[data-testid="child-settings-readiness"]');
  const finalCount = await noticeFinal.count();
  const finalText = finalCount > 0 ? await noticeFinal.innerText() : '';
  console.log('QA-G31-AFTER-FIX-SAVE', finalCount, JSON.stringify(finalText));
  await page.screenshot({ path: resolve(SHOTS, 's5-after-fix-1280.png'), fullPage: true });
  expect(finalCount, 'после устранения причины плашка исчезла (по свежему чтению)').toBe(0);

  // Сверка с сервером: окна действительно записались.
  const prof = (await call('get', `/api/users/${childId}/child-profile`, adminToken)).body?.profile;
  console.log('QA-G31-PROFILE-AFTER-FIX', JSON.stringify(prof?.spaces));
  expect((prof?.spaces?.lessons?.windows ?? []).length, 'окно записалось на сервере').toBeGreaterThan(0);
});

// ── Сценарий 7: причина видна ребёнку на телефоне; 768/1280 — без регрессии ─────────
// Повторная проверка дефекта f501452f (Г31-д1): на 360 экран причины был нулевым боксом
// внутри скрытого центра. Правка 635b6d2b3 вынесла оверлеи на уровень контентной зоны.
test('С7: на 360 причина видна ребёнку (ниже шапки, дитя зоны); на 768/1280 — без регрессии', async ({ page }) => {
  await putProfile({
    providerKey: 'qa', model: 'qa-opus', acknowledgeRouteRisk: true,
    spaces: { lessons: { windows: [WINDOW_NOW], dailyMinutes: 60 } },
  });
  flipProvider(false);
  try {
    const st = await childStatus();
    console.log('QA-G31-STATUS-360', JSON.stringify(st).slice(0, 200));
    expect(st.routeUnavailable, 'бэк называет мёртвый маршрут').toBe(true);

    for (const w of [360, 768, 1280]) {
      await openChildProject(page, w);
      const probe = await page.evaluate(() => {
        const pick = (id: string) => {
          const el = document.querySelector(`[data-testid="${id}"]`) as HTMLElement | null;
          const box = el?.getBoundingClientRect();
          return {
            inDom: !!el,
            box: box ? { x: Math.round(box.x), y: Math.round(box.y), w: Math.round(box.width), h: Math.round(box.height) } : null,
            visible: !!el && getComputedStyle(el).display !== 'none' && !!el.offsetParent
              && (el.getBoundingClientRect().width > 0),
          };
        };
        const center = document.querySelector('[data-testid="workspace-center-container"]') as HTMLElement | null;
        return {
          blocked: pick('child-rules-blocked'),
          error: pick('child-rules-error'),
          timeup: pick('child-timeup-overlay'),
          centerDisplay: center ? getComputedStyle(center).display : null,
          visibleText: (document.body.innerText || '').slice(0, 400),
        };
      });
      console.log(`QA-G31-PROBE-${w}`, JSON.stringify(probe));
      await page.screenshot({ path: resolve(SHOTS, `s7-reason-${w}.png`), fullPage: true });
      expect(probe.blocked.visible, `на ${w} экран причины измерим и не скрыт`).toBe(true);
      expect(probe.visibleText, `ребёнок на ${w} видит причину, а не панель уроков`)
        .toMatch(/Помощник пока не может начать/);

      if (w === 360) {
        // Структура телефона (Г27-хвост3): оверлей — дитя контентной зоны, а не скрытого
        // центра, и строго ниже шапки (шапка вне зоны).
        const structure = await page.evaluate(() => {
          const overlay = document.querySelector('[data-testid="child-rules-blocked"]') as HTMLElement | null;
          const zone = document.querySelector('[data-testid="mobile-content-zone"]');
          const header = document.querySelector('[data-testid="mobile-header"]');
          const ob = overlay?.getBoundingClientRect();
          const hb = header?.getBoundingClientRect();
          return {
            inZone: !!overlay && !!zone && zone.contains(overlay),
            inCenter: !!overlay?.closest('[data-testid="workspace-center-container"]'),
            headerBottom: hb ? Math.round(hb.bottom) : null,
            overlayTop: ob ? Math.round(ob.top) : null,
          };
        });
        console.log('QA-G31-STRUCT-360', JSON.stringify(structure));
        expect(structure.inZone, 'оверлей — дитя контентной зоны телефона').toBe(true);
        expect(structure.inCenter, 'оверлей не внутри скрытого центра').toBe(false);
        expect(structure.overlayTop, 'оверлей начинается не выше низа шапки')
          .toBeGreaterThanOrEqual((structure.headerBottom ?? 0) - 1);

        // А если ребёнок сам нажмёт «Новый урок» — под экраном причины кнопки быть не должно.
        const newLesson = page.getByRole('button', { name: /Новый урок/i }).first();
        if (await newLesson.count() > 0 && await newLesson.isVisible().catch(() => false)) {
          await newLesson.click({ force: true });
          await page.waitForTimeout(6000);
          const after = await page.evaluate(() => (document.body.innerText || '').slice(0, 400));
          console.log('QA-G31-AFTER-NEW-LESSON-360', JSON.stringify(after));
          await page.screenshot({ path: resolve(SHOTS, 's7-after-new-lesson-360.png'), fullPage: true });
          expect(after, 'и после «Новый урок» причина остаётся названа').toMatch(/Помощник пока не может начать/);
        }
      }
    }
  } finally {
    flipProvider(true);
  }
});

// ── Сценарий 6: чат правил догоняет смену маршрута ─────────────────────────────────
test('С6: смена маршрута взрослым — чат правил догнался, ребёнок видит актуальное окно', async ({ page }) => {
  // Чистый профиль с принятым маршрутом.
  await putProfile({
    providerKey: 'qa', model: 'qa-opus', acknowledgeRouteRisk: true,
    spaces: { lessons: { windows: [WINDOW_NOW], dailyMinutes: 60 } },
  });
  // Ребёнок открывает первый вход — создаётся чат правил.
  await openChildProject(page, 1280);
  await page.waitForTimeout(5000);
  const start1 = (await call('post', '/api/child/rules/start', childToken)).body;
  console.log('QA-G31-RULES-START-1', JSON.stringify(start1));
  expect(start1?.sessionId, 'чат правил создан').toBeTruthy();

  // Взрослый меняет маршрут профиля (другая модель того же провайдера — маршрут принимается).
  const put = await putProfile({
    providerKey: 'qa', model: 'qa-opus-2', acknowledgeRouteRisk: true,
    spaces: { lessons: { windows: [WINDOW_NOW], dailyMinutes: 60 } },
  });
  expect(put.status, 'профиль с новым маршрутом сохранён').toBe(200);

  // Следующий вход ребёнка: тот же чат, без отказа chat_mismatch.
  const start2 = (await call('post', '/api/child/rules/start', childToken)).body;
  console.log('QA-G31-RULES-START-2', JSON.stringify(start2));
  expect(start2?.code, 'отказа нет').toBeUndefined();
  expect(start2?.sessionId, 'тот же чат правил').toBe(start1.sessionId);

  // Чат правил догнал маршрут: в сторе сессии у него новая модель.
  const store = JSON.parse(readFileSync('/home/an/qa-kids-g31/sessions.json', 'utf8'));
  const rulesChat = (Array.isArray(store) ? store : store.sessions ?? [])
    .find((s: any) => s.Id === start1.sessionId);
  console.log('QA-G31-RULES-CHAT', JSON.stringify({
    model: rulesChat?.Model, provider: rulesChat?.ProviderKey ?? rulesChat?.Provider,
  }));
  expect(rulesChat?.Model, 'чат правил переведён на новый маршрут').toBe('qa-opus-2');
});

// ── Сценарий 8 (Г35): первый ответ ребёнку в ПЕСОЧНИЦЕ — успешный; смена поставщика под живым
// ходом отложена, после конца вход догоняет сам ────────────────────────────────────────────────
// Ребёнок — среда `container`: ход идёт внутри cc-sandbox, где 127.0.0.1 — сам контейнер.
// Поэтому адрес движка проверяется ИЗ ПЕСОЧНИЦЫ: провайдеры `qa`/`qa2` на стенде настроены ДО
// старта на sandbox-доступный адрес (172.17.0.1 — шлюз docker-сети), а не на loopback. Мок
// слушает 0.0.0.0 и помнит адрес источника: журнал `/mock/log` доказывает, что POST /v1/messages
// пришёл из контейнера (172.17.0.x), а не с хоста (127.0.0.1).
//
// Спека НЕ трогает конфиг стенда и НЕ перезапускает стенд (Г35): оба поставщика заданы заранее,
// смена поставщика — это PUT профиля ребёнка, а окно «идущего хода» — управляемое удержание
// ответа движка (`/mock/hold` + `/mock/release`): никакой паузы «на глаз».
//
// ─── РЕЦЕПТ ПОДГОТОВКИ СТЕНДА (без него С8 не запускается; правится руками ДО прогона) ───
//
// 1. Провайдеры — ТОЛЬКО тестовые, в `backend/ClaudeHomeServer/appsettings.Local.json` стенда
//    (файл вне git; боевые ключи и боевые провайдеры сюда НЕ попадают):
//      "LlmProviders": {
//        "qa":  { "Enabled": true, "ApiKey": "qa-key",  "AnthropicBaseUrl": "http://172.17.0.1:18111",
//                 "Models": [ { "Id": "qa-opus" }, { "Id": "qa-opus-2" } ] },
//        "qa2": { "Enabled": true, "ApiKey": "qa2-key", "AnthropicBaseUrl": "http://172.17.0.1:18111",
//                 "Models": [ { "Id": "qa2-model" } ] }
//      }
//    `qa`/`qa-opus` — маршрут первого хода; `qa-opus-2` — второй маршрут того же провайдера
//    (сценарий 7); `qa2`/`qa2-model` — новый ПОСТАВЩИК под живым ходом (шаг 3 С8): без него
//    PUT профиля ребёнка падает и сценарий не идёт.
//
// 2. Адреса — РАЗНЫЕ, их не смешивают:
//      172.17.0.1:18111  — адрес ДВИЖКА для провайдера: шлюз docker-сети, из контейнера
//                           cc-sandbox достучаться можно ТОЛЬКО так. 127.0.0.1 в контейнере —
//                           сам контейнер: ход упал бы с ECONNREFUSED (ANTHROPIC_BASE_URL
//                           не переписывается на host.docker.internal — рерайз есть только
//                           у MCP env/url).
//      127.0.0.1:18111    — адрес УПРАВЛЕНИЯ моком с ХОСТА: /mock/hold, /mock/release,
//                           /mock/text, /mock/log, /mock/state. Мок слушает 0.0.0.0:18111,
//                           поэтому из песочницы он виден по 172.17.0.1.
//      172.17.0.1 — не «IP контейнера»: это шлюз docker-сети (docker network inspect bridge).
//      MOCK (в спеке) — адрес управления с хоста; адрес движка для CLI — из конфига провайдера.
//
// 3. MCP-канал песочницы: в том же `appsettings.Local.json` должно быть
//      "Sandbox": { "McpApiUrl": "http://host.docker.internal:<порт стенда>" }
//    иначе MCP-инструменты ребёнка уедут на боевой инстанс, а не на стенд.
//
// 4. ПЕРЕЗАПУСТИТЬ стенд после правки appsettings.Local.json: реестр провайдеров снимает
//    снимок конфига на старте и на лету его не перечитывает. Без рестарта новый `qa2`
//    не появится, и PUT профиля ребёнка упадёт.
//
// 5. Поднять мок-движок: `node frontend/e2e/qa/mock-engine-qa7.mjs` (слушает 0.0.0.0:18111).
//    Живой настоящий движок (:18021) для этого сценария НЕ годится: нужен управляемый
//    ответ и журнал с адресом источника.
//
// 6. Уборка (без боевых данных): спека сама создаёт и удаляет тестового ребёнка `qa_g35_child`
//    (шаги 2 и finally), снимает удержание и отпускает ответ движка. Проверить после прогона:
//      GET http://127.0.0.1:18111/mock/state → hold=false, pending=0;
//      в users.json стенда нет `qa_g35_child`;
//    фразу движка (`/mock/text`) спека намеренно НЕ трогает — её смена есть предмет
//    отрицательной пробы М35; вернуть эталон должен тот, кто её сменил.
const MOCK = 'http://127.0.0.1:18111';            // управление движком — с ХОСТА
const MOCK_PHRASE = 'Считаем вместе. 2+2=4.';     // ожидаемая фраза ответа движка
const KID_U = 'qa_g35_child';
const KID_PW = 'Childqa12345';

/** Мок: удержание ответа — измеримое окно «идущего хода» вместо паузы. */
async function mockHold(on: boolean) {
  const r = await req.post(`${MOCK}/mock/hold`, { data: { on } });
  console.log('QA-G35-MOCK-HOLD', r.status());
}

/** Мок: отпустить удержанные ответы. */
async function mockRelease() {
  const r = await req.post(`${MOCK}/mock/release`);
  console.log('QA-G35-MOCK-RELEASE', r.status());
}

/** Мок: журнал запросов к движку (путь, модель, адрес источника). */
async function mockLog(): Promise<Array<{ path: string; method: string; model: string | null; remote: string }>> {
  const r = await req.get(`${MOCK}/mock/log`);
  const body = await r.json().catch(() => ({ requests: [] }));
  return (body?.requests ?? []) as Array<{ path: string; method: string; model: string | null; remote: string }>;
}

/** Ждём наблюдаемого признака идущего хода: движок принял POST /v1/messages ИЗ ПЕСОЧНИЦЫ.
 *  loopback хоста (127.0.0.1, ::1) — это хостовые обращения к управлению, ход ребёнка — нет. */
async function waitSandboxTurn(baseline: number, timeoutMs: number) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const log = await mockLog();
    const hit = log.slice(baseline).find(e =>
      e.path === '/v1/messages'
      && !e.remote.startsWith('127.')
      && !e.remote.startsWith('::1')
      && !e.remote.startsWith('::ffff:127.'));
    if (hit) return hit;
    await new Promise(r => setTimeout(r, 1000));
  }
  return null;
}

/** Дождаться статуса чата: только перечисленные считаем успехом. */
async function waitStatus(sid: string, token: string, wanted: string[], timeoutMs: number) {
  const deadline = Date.now() + timeoutMs;
  let status = '';
  while (Date.now() < deadline) {
    const c = await call('get', `/api/chats/${sid}`, token);
    status = c.body?.status ?? '';
    if (wanted.includes(status)) return status;
    await new Promise(r => setTimeout(r, 2000));
  }
  return status;
}

/** История чата: kind-ы и тексты — по-настоящему, без подмены API. */
async function historyOf(sid: string, token: string): Promise<any[]> {
  const h = await call('get', `/api/chats/${sid}/history`, token);
  return Array.isArray(h.body) ? h.body : [];
}

test('С8: первый ответ ребёнку в песочнице успешен; смена поставщика под живым ходом отложена (Г35)', async () => {
  // Фразу ответа движка спека НЕ задаёт: эталон зафиксирован в MOCK_PHRASE, а движок отвечает
  // своей текущей фразой. Так работает отрицательная проба М35: ответили другой фразой — С8
  // падает ровно на проверке текста истории; вернули фразу — снова зелёный.
  await mockHold(true);
  const baseline = (await mockLog()).length;

  // Свежий тестовый ребёнок: контейнерная среда, ход пойдёт в песочнице.
  const users = (await call('get', '/api/users', adminToken)).body as any[];
  const stale = users.find(u => u.username === KID_U);
  if (stale) {
    const del = await call('delete', `/api/users/${stale.id}`, adminToken);
    console.log('QA-G35-DELETE-STALE', del.status);
  }
  const create = await call('post', '/api/users', adminToken, {
    username: KID_U, password: KID_PW, role: 'user', executionEnvironment: 'container',
  });
  console.log('QA-G35-CREATE', create.status, JSON.stringify(create.body)?.slice(0, 160));
  expect(create.status < 300, 'тестовый ребёнок создан').toBe(true);
  const list = (await call('get', '/api/users', adminToken)).body as any[];
  const kidId = list.find(u => u.username === KID_U)?.id ?? '';
  expect(kidId, 'ребёнок найден').toBeTruthy();
  const kidToken = await tokenOf(KID_U, KID_PW);

  const profile = {
    enabled: true, guardianUserIds: [], providerKey: 'qa', model: 'qa-opus',
    spaces: { lessons: { windows: [WINDOW_NOW], dailyMinutes: 60 } },
    subjects: [{ id: 'math', label: 'Математика', glyph: '∑', color: 'info' }],
    acknowledgeRouteRisk: true,
  };
  const prof0 = await call('put', `/api/users/${kidId}/child-profile`, adminToken, profile);
  console.log('QA-G35-PUT-0', prof0.status, JSON.stringify(prof0.body)?.slice(0, 160));
  expect(prof0.status, 'профиль ребёнка сохранён').toBe(200);

  try {
    // 1. Первый вход: чат правил и живой kickoff-ход тьютора (ответ движка удержан).
    const s1 = await call('post', '/api/child/rules/start', kidToken);
    console.log('QA-G35-START-1', s1.status, JSON.stringify(s1.body));
    expect(s1.status, 'первый вход открыл чат правил').toBe(200);
    const sid = s1.body?.sessionId as string;
    expect(sid, 'чат назван').toBeTruthy();

    // 2. Ход идёт — и это видно по журналу движка: запрос пришёл ИЗ ПЕСОЧНИЦЫ.
    const turn = await waitSandboxTurn(baseline, 45_000);
    console.log('QA-G35-SANDBOX-TURN', JSON.stringify(turn));
    expect(turn, 'ход ребёнка дошёл до движка из песочницы').toBeTruthy();
    expect(turn!.model, 'ход шёл по маршруту qa/qa-opus').toBe('qa-opus');
    const during = await call('get', `/api/chats/${sid}`, kidToken);
    console.log('QA-G35-CHAT-DURING', JSON.stringify({
      status: during.body?.status, model: during.body?.model, provider: during.body?.provider,
    }));
    expect(['starting', 'working'], 'чат в работе под идущим ходом').toContain(during.body?.status);

    // 3. Взрослый меняет ПОСТАВЩИКА, пока тьютор отвечает.
    const put = await call('put', `/api/users/${kidId}/child-profile`, adminToken, {
      ...profile, providerKey: 'qa2', model: 'qa2-model',
    });
    console.log('QA-G35-PUT-1', put.status, JSON.stringify(put.body)?.slice(0, 160));
    expect(put.status, 'профиль с новым поставщиком сохранён').toBe(200);

    // 4. Старый поставщик чата до конца хода не меняется.
    const during2 = await call('get', `/api/chats/${sid}`, kidToken);
    console.log('QA-G35-CHAT-DURING-2', JSON.stringify({
      status: during2.body?.status, model: during2.body?.model, provider: during2.body?.provider,
    }));
    expect(during2.body?.provider, 'под идущим ходом чат остаётся на прежнем поставщике').toBe('qa');
    expect(during2.body?.model, 'модель чата прежняя').toBe('qa-opus');

    // 5. Следующий вход под живым ходом — отказ с честным текстом ожидания.
    const s2 = await call('post', '/api/child/rules/start', kidToken);
    console.log('QA-G35-START-2', s2.status, JSON.stringify(s2.body));
    expect(s2.status, 'под живым ходом — отказ').toBe(409);
    expect(s2.body?.code, 'тот же wire-код, нового не заводим').toBe('chat_mismatch');
    expect(s2.body?.message, 'отказ называет ожидание, а не общее расхождение').toMatch(/Дождись окончания ответа/);

    // 6. Отпускаем ответ движка — ход завершается штатно.
    await mockRelease();

    // 7. Ход завершён успешно: статус finished (waiting/active/error/orphaned — не успех).
    const status = await waitStatus(sid, kidToken, ['finished'], 90_000);
    console.log('QA-G35-AFTER-TURN-STATUS', status);
    expect(status, 'ход завершился успешно').toBe('finished');

    // 8. История чата: успешный результат хода и фраза движка — из настоящей истории.
    const hist = await historyOf(sid, kidToken);
    console.log('QA-G35-HISTORY-KINDS', JSON.stringify(hist.map((m: any) => m.kind)));
    const results = hist.filter((m: any) => m.kind === 'result');
    expect(results.length, 'в истории есть результат хода').toBeGreaterThan(0);
    expect(results[0].subtype, 'результат хода — успешный').toBe('success');
    const texts = hist.filter((m: any) => m.kind === 'text').map((m: any) => m.text ?? '');
    console.log('QA-G35-HISTORY-TEXTS', JSON.stringify(texts).slice(0, 300));
    expect(texts.join('\n'), 'в истории есть ожидаемая фраза движка').toContain(MOCK_PHRASE);
    const directives = hist.filter((m: any) => m.kind === 'user_message' && m.systemDirective === true);
    expect(directives.length, 'стартовая директива была одна').toBe(1);

    // 9. Повторный вход БЕЗ второго сохранения профиля: чат догоняется сам.
    const s3 = await call('post', '/api/child/rules/start', kidToken);
    console.log('QA-G35-START-3', s3.status, JSON.stringify(s3.body));
    expect(s3.status, 'после конца хода вход догоняет сам').toBe(200);
    expect(s3.body?.sessionId, 'тот же чат, не новый').toBe(sid);
    const after = await call('get', `/api/chats/${sid}`, kidToken);
    console.log('QA-G35-CHAT-AFTER', JSON.stringify({
      model: after.body?.model, provider: after.body?.provider,
    }));
    expect(after.body?.provider, 'чат переведён на нового поставщика').toBe('qa2');
    expect(after.body?.model, 'модель чата — из живого профиля').toBe('qa2-model');
    const hist2 = await historyOf(sid, kidToken);
    const directives2 = hist2.filter((m: any) => m.kind === 'user_message' && m.systemDirective === true);
    expect(directives2.length, 'второй стартовой директивы не было').toBe(1);

    // 10. Согласие с правилами — тем же чатом.
    const agree = await call('post', '/api/child/rules/agree', kidToken, {
      sessionId: sid, summary: 'Правила понятны: уроки в окне, всё можно остановить.',
    });
    console.log('QA-G35-AGREE', agree.status, JSON.stringify(agree.body));
    expect(agree.status, 'согласие записано').toBe(200);
    expect(agree.body?.rulesAgreedAt, 'момент согласия есть').toBeTruthy();

    // 11. После согласия первый вход закрыт.
    const s4 = await call('post', '/api/child/rules/start', kidToken);
    console.log('QA-G35-START-4', s4.status, JSON.stringify(s4.body));
    expect(s4.status, 'после согласия вход закрыт').toBe(409);
    expect(s4.body?.code, 'тот же wire-код').toBe('rules_already_agreed');
  } finally {
    // Уборка — даже при падении: движок отпускаем и разжимаем, ребёнка удаляем. Фразу ответа
    // НЕ трогаем: её смена — предмет отрицательной пробы М35, и вернуть её должен тот, кто её
    // сменил (после возврата фразы С8 снова зелёный).
    await mockRelease().catch(() => {});
    await mockHold(false).catch(() => {});
    const del = await call('delete', `/api/users/${kidId}`, adminToken).catch(() => null);
    console.log('QA-G35-CLEANUP', del?.status);
  }
});
