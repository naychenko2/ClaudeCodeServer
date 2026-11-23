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

/** Добавить/убрать второго провайдера «qa2» (тот же мок) — для смены ПОСТАВЩИКА в С8:
 *  смена модели у того же поставщика переписывает поля чата сразу (намеренно), отложен
 *  перенос бывает только при смене поставщика. Бэкап — исходный набор, до правок. */
function flipQa2(on: boolean) {
  const cfg = JSON.parse(readFileSync(CONFIG, 'utf8'));
  if (on) {
    if (!existsSync(BACKUP)) {
      mkdirSync(resolve(process.cwd(), '.cc-attachments/qa/kids-g31'), { recursive: true });
      writeFileSync(BACKUP, JSON.stringify(cfg.LlmProviders, null, 2));
    }
    cfg.LlmProviders.qa2 = {
      DisplayName: 'QA-провайдер 2 (заглушка)', Enabled: true, ApiKey: 'qa2-key',
      AnthropicBaseUrl: 'http://127.0.0.1:18111',
      Models: [{ Id: 'qa2-model', DisplayName: 'QA2', PriceInMissPer1M: 1000, PriceOutPer1M: 2000 }],
    };
  } else {
    cfg.LlmProviders = JSON.parse(readFileSync(BACKUP, 'utf8'));
  }
  writeFileSync(CONFIG, JSON.stringify(cfg, null, 2));
  execFileSync('systemctl', ['--user', 'restart', 'ccs-qa-g31.service']);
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
  expect(seen['chat_mismatch'], 'для chat_mismatch назван свой заголовок').toMatch(/не совпадает с настройками/);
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

// ── Сценарий 8 (Г32): смена маршрута во время ответа — отложена; после конца — вход догоняет сам ──
// Живой ход тьютора — kickoff первого входа нового тестового ребёнка (prefix qa_g32_): чат
// правил создаётся «немым», kickoff запускает настоящий ход через провайдера «qa» (мок :18111,
// ответ задержан /mock/delay — окно «под идущим ходом» измеримо). Чужие данные стенда не
// трогаются; тестовый ребёнок убирается в finally. Правка cb793905b: rules/start сам зовёт
// RepinChildRulesAsync; под живым ходом перенос отложен, отказ называет ожидание; после
// конца — повторный вход без второго сохранения профиля.
const MOCK = 'http://127.0.0.1:18111';
const STORE = '/home/an/qa-kids-g31/sessions.json';
const KID_U = 'qa_g32_child';
const KID_PW = 'Childqa12345';

test('С8: смена маршрута во время ответа не переносит чат; после конца вход догоняет сам (Г32)', async () => {
  const dl = await req.post(`${MOCK}/mock/delay`, { data: { ms: 8000 } });
  console.log('QA-G32-MOCK-DELAY', dl.status(), await dl.text());
  // Второй поставщик в конфиге — чтобы менять ПОСТАВЩИКА (при смене модели того же
  // поставщика поля чата пишутся сразу, это намеренное поведение, не перенос).
  flipQa2(true);

  // Тестовый ребёнок + профиль с живым маршрутом qa/qa-opus и окном «сейчас».
  const create = await call('post', '/api/users', adminToken, { username: KID_U, password: KID_PW, role: 'user', executionEnvironment: 'container' });
  console.log('QA-G32-CREATE', create.status, JSON.stringify(create.body)?.slice(0, 160));
  expect(create.status < 300, 'тестовый ребёнок создан').toBe(true);
  const users = (await call('get', '/api/users', adminToken)).body as any[];
  const kidId = users.find(u => u.username === KID_U)?.id ?? '';
  expect(kidId, 'ребёнок найден').toBeTruthy();
  const kidToken = await tokenOf(KID_U, KID_PW);
  const prof0 = await call('put', `/api/users/${kidId}/child-profile`, adminToken, {
    enabled: true, guardianUserIds: [], providerKey: 'qa', model: 'qa-opus',
    spaces: { lessons: { windows: [WINDOW_NOW], dailyMinutes: 60 } },
    subjects: [{ id: 'math', label: 'Математика', glyph: '∑', color: 'info' }],
    acknowledgeRouteRisk: true,
  });
  console.log('QA-G32-PUT-0', prof0.status, JSON.stringify(prof0.body)?.slice(0, 120));
  expect(prof0.status, 'профиль ребёнка сохранён').toBe(200);

  try {
    // 1. Первый вход к правилам: новый чат + живой kickoff-ход тьютора.
    const s1 = await call('post', '/api/child/rules/start', kidToken);
    console.log('QA-G32-START-1', s1.status, JSON.stringify(s1.body));
    expect(s1.status, 'первый вход открыл чат правил').toBe(200);
    const sid = s1.body?.sessionId as string;
    expect(sid, 'чат назван').toBeTruthy();

    // 2. Взрослый меняет ПОСТАВЩИКА ПОКА тьютор отвечает.
    const put = await call('put', `/api/users/${kidId}/child-profile`, adminToken, {
      enabled: true, guardianUserIds: [], providerKey: 'qa2', model: 'qa2-model',
      spaces: { lessons: { windows: [WINDOW_NOW], dailyMinutes: 60 } },
      subjects: [{ id: 'math', label: 'Математика', glyph: '∑', color: 'info' }],
      acknowledgeRouteRisk: true,
    });
    expect(put.status, 'профиль с новым маршрутом сохранён').toBe(200);
    const during = await call('get', `/api/chats/${sid}`, kidToken);
    console.log('QA-G32-CHAT-DURING', JSON.stringify({ status: during.body?.status, model: during.body?.model, provider: during.body?.provider }));
    expect(during.body?.model, 'под идущим ходом чат остаётся на прежнем маршруте').toBe('qa-opus');
    expect(during.body?.provider, 'поставщик чата не изменён под живым ходом').toBe('qa');

    // 3. Следующий вход под живым ответом: отказ с честным текстом ожидания.
    const s2 = await call('post', '/api/child/rules/start', kidToken);
    console.log('QA-G32-START-2', s2.status, JSON.stringify(s2.body));
    expect(s2.status, 'под живым ходом — отказ').toBe(409);
    expect(s2.body?.code, 'тот же wire-код, нового не заводим').toBe('chat_mismatch');
    expect(s2.body?.message, 'отказ называет ожидание, а не общее расхождение').toMatch(/Дождись окончания ответа/);

    // 4. Ждём конца хода.
    const deadline = Date.now() + 180_000;
    let status = '';
    while (Date.now() < deadline) {
      const c = await call('get', `/api/chats/${sid}`, kidToken);
      status = c.body?.status ?? '';
      if (status !== 'starting' && status !== 'working') break;
      await new Promise(r => setTimeout(r, 2000));
    }
    console.log('QA-G32-AFTER-TURN-STATUS', status);
    expect(['waiting', 'finished', 'active', 'error', 'orphaned'].includes(status), `ход завершился (${status})`).toBe(true);

    // 5. Повторный вход БЕЗ второго сохранения профиля: чат догоняется сам.
    const s3 = await call('post', '/api/child/rules/start', kidToken);
    console.log('QA-G32-START-3', s3.status, JSON.stringify(s3.body));
    expect(s3.status, 'после конца хода вход догоняет сам').toBe(200);
    expect(s3.body?.sessionId, 'тот же чат, не новый').toBe(sid);

    const store = JSON.parse(readFileSync(STORE, 'utf8'));
    const items = Array.isArray(store) ? store : store.sessions ?? store.Sessions ?? [];
    const chat = items.find((s: any) => s.Id === sid);
    console.log('QA-G32-CHAT-AFTER', JSON.stringify({ model: chat?.Model, provider: chat?.Provider }));
    expect(chat?.Model, 'чат догнан до живого маршрута профиля').toBe('qa2-model');
    expect(chat?.Provider, 'поставщик — живой из профиля').toBe('qa2');
  } finally {
    // Всё на место: конфиг без qa2, мок быстрый; тестовый ребёнок убирается за собой.
    await req.post(`${MOCK}/mock/delay`, { data: { ms: 0 } }).catch(() => {});
    const del = await call('delete', `/api/users/${kidId}`, adminToken);
    console.log('QA-G32-CLEANUP', del.status);
    flipQa2(false);
  }
});
