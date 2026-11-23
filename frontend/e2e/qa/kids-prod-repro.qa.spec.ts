// QA-диагностика прода: детский режим — отказ правил и перекрытие меню.
// Задача 24011363 (Вера). Стенд: изолированный dev-стенд (worktree master + локальная сборка),
// отдельные тестовые дети и предмет «m».
//
// Фаза 1 (PHASE=1): маршрут ребёнка ЖИВ (запись пула claude есть в конфиге стенда) — контроль:
// правила открываются, урок создаётся, меню аватара меряется на 1280/768/360.
// Фаза 2 (PHASE=2): маршрут ребёнка МЁРТ (запись пула claude убрана из конфига, стенд
// перезапущен) — воспроизведение прод-симптома «Правила пока не открываются».
//
// Фикстура: admin + qa_kids_child (фаза 1) + qa_kids_child_b (фаза 2, без согласия) + предмет «m».
// Уборка ребёнка админом на этом стенде отказана сервером (409 owner_has_members: у проекта-предмета
// есть участник-куратор), поэтому фикстура живёт до конца стенда — стенд одноразовый.

import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';

const BASE = process.env.PLAYWRIGHT_BASE_URL || 'http://127.0.0.1:5500';
const ADMIN_U = process.env.E2E_USER || 'admin';
const ADMIN_PW = process.env.E2E_PASS || 'qa-admin-pass-2026';
const CHILD_U = 'qa_kids_child';       // фаза 1
const CHILD2_U = 'qa_kids_child_b';    // фаза 2 (создаётся в фазе 1, без согласия)
const CHILD_PW = 'Childqa12345';
const SUBJECT_ID = 'm';
const PHASE = process.env.QA_PHASE || '1';   // 1 — маршрут жив (контроль), 2 — маршрут мёртв (прод-симптом)
const SHOTS = resolve(process.cwd(), '../../../.cc-attachments/qa/kids-prod-repro/shots');

let req: APIRequestContext;
let adminToken = '';
let childId = '';
let child2Id = '';
let childToken = '';
let child2Token = '';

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

/** Настоящий вход через форму: init-скрипт с токеном на стенде не выживает. */
async function loginViaUi(page: Page, username: string, password: string) {
  await page.goto('/#/home');
  await page.waitForTimeout(1500);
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
    await page.waitForTimeout(15000);
  }
  throw new Error('вход не удался');
}

/** Сетевой журнал, ошибки консоли и тело ответа rules/start. */
function watch(page: Page) {
  const net: string[] = [];
  const errs: string[] = [];
  const bodies: Record<string, any> = {};
  page.on('response', async r => {
    const u = r.request().method() + ' ' + r.url().replace(/^https?:\/\/[^/]+/, '');
    net.push(`${r.status()} ${u}`);
    if (u.includes('/api/child/rules/start') && r.status() === 200) {
      try { bodies['rules'] = await r.json(); } catch { /* тело не JSON */ }
    }
    if (r.status() >= 400 && u.includes('/api/child')) {
      try { bodies['bad_' + r.status() + '_' + u.slice(u.indexOf('/api/child'))] = await r.json(); }
      catch { bodies['bad_' + u] = '<не JSON>'; }
    }
  });
  page.on('console', m => { if (m.type() === 'error') errs.push(m.text()); });
  page.on('pageerror', e => errs.push('pageerror: ' + e.message));
  return { net, errs, bodies };
}

/** Согласие с правилами через API (тот же путь, что кнопка «Договорились»):
 *  модал знакомства иначе не закрывается — он переоткрывается по каждому тику статуса. */
async function agreeRules(w: { bodies: Record<string, any> }, token: string) {
  const sid = w.bodies['rules']?.sessionId;
  if (!sid) { console.log('QA-AGREE', 'нет sessionId правил — согласие пропущено'); return false; }
  const r = await call('post', '/api/child/rules/agree', token, { sessionId: sid, summary: 'Договорились о правилах уроков.' });
  console.log('QA-AGREE', r.status, JSON.stringify(r.body).slice(0, 200));
  return r.status === 200;
}

/** Диагностика: что видно на странице (фреймы, кнопки, текст). */
async function probeFrames(page: Page, tag: string) {
  const frames = page.frames();
  const info: any[] = [];
  for (const f of frames) {
    const btns = await f.getByRole('button').allTextContents().catch(() => [] as string[]);
    info.push({ url: f.url().slice(0, 70), buttons: btns.filter(Boolean).slice(0, 12) });
  }
  const bodyLen = await page.locator('body').innerText().catch(() => '');
  const iframes = await page.locator('iframe').count();
  console.log(`QA-FRAMES-${tag}`, JSON.stringify({ frames: info, bodyLen: bodyLen.length, bodyHead: bodyLen.slice(0, 200), iframes }));
}

/** Снимок контекста наложения меню: кто над кем (для разбора перекрытия). */
async function stackingInfo(page: Page) {
  return page.evaluate(() => {
    const chain = (el: Element | null): any[] => {
      const out: any[] = [];
      let cur: Element | null = el;
      while (cur && out.length < 8) {
        const cs = getComputedStyle(cur as HTMLElement);
        out.push({
          tag: cur.tagName,
          cls: (cur.className || '').toString().slice(0, 50),
          pos: cs.position, z: cs.zIndex, of: cs.overflow,
          tr: cs.transform === 'none' ? '—' : 'да', op: cs.opacity,
        });
        cur = cur.parentElement;
      }
      return out;
    };
    const menuItem = Array.from(document.querySelectorAll('button')).find(b => (b.textContent || '').trim() === 'Выйти') as HTMLElement | undefined;
    const central = document.elementFromPoint(window.innerWidth / 2, window.innerHeight / 2) as HTMLElement | null;
    const centralChain = chain(central);
    return {
      itemChain: chain(menuItem ?? null),
      centralTag: central ? central.tagName + '.' + (central.className || '').toString().slice(0, 60) : null,
      centralChain,
    };
  });
}

test.describe.configure({ mode: 'serial' });

test.beforeAll(async ({ playwright }) => {
  mkdirSync(SHOTS, { recursive: true });
  req = await playwright.request.newContext({ baseURL: BASE });
  adminToken = await tokenOf(ADMIN_U, ADMIN_PW);

  const users = (await call('get', '/api/users', adminToken)).body as any[];
  const adminId = users.find(u => u.role === 'admin')?.id;

  async function ensureChild(username: string): Promise<string> {
    const found = users.find(u => u.username === username);
    let id = found?.id ?? '';
    if (!id) {
      const c = await call('post', '/api/users', adminToken, {
        username, password: CHILD_PW, role: 'user', executionEnvironment: 'container',
      });
      expect(c.status, `создание ${username}: ${JSON.stringify(c.body)}`).toBe(201);
      id = c.body.id;
    }
    await call('put', `/api/users/${id}/child-mode`, adminToken, { enabled: true });
    return id;
  }
  childId = await ensureChild(CHILD_U);
  child2Id = await ensureChild(CHILD2_U);

  // Профиль: маршрут ребёнка — запись пула 'claude' + модель 'opus' (как на проде),
  // предмет «m», широкое окно уроков (на проде окон нет — отдельная находка).
  const profile = {
    enabled: true, guardianUserIds: [adminId].filter(Boolean),
    providerKey: 'claude', model: 'opus',
    spaces: { lessons: { windows: [{ from: '00:00', to: '23:59', weekdays: [1, 2, 3, 4, 5, 6, 7] }], dailyMinutes: 60 } },
    subjects: [{ id: SUBJECT_ID, label: 'Математика', glyph: 'М', color: 'info', enabled: true }],
    acknowledgeRouteRisk: true, resetRules: true,
  };
  if (PHASE === '1') {
    for (const id of [childId, child2Id]) {
      const put = await call('put', `/api/users/${id}/child-profile`, adminToken, profile);
      console.log('QA-PROFILE-PUT', id === childId ? 'A' : 'B', put.status, JSON.stringify(put.body).slice(0, 300));
    }
  } else {
    for (const id of [childId, child2Id]) {
      const pr = await call('get', `/api/users/${id}/child-profile`, adminToken);
      console.log('QA-PROFILE-CURRENT', id === childId ? 'A' : 'B', pr.status, JSON.stringify(pr.body).slice(0, 300));
    }
  }

  // Какие маршруты сервер предлагает админу (свидетельство по конфигурации маршрута).
  const routes = await call('get', '/api/admin/child-routes', adminToken);
  console.log('QA-CHILD-ROUTES', PHASE, routes.status, JSON.stringify(routes.body).slice(0, 400));

  childToken = await tokenOf(CHILD_U, CHILD_PW);
  child2Token = await tokenOf(CHILD2_U, CHILD_PW);
  // Токен второго ребёнка — проверка, что логин без согласия проходит. Печатаем длину,
  // иначе переменная не читается и tsc -b валит сборку фронта (TS6133).
  console.log('QA-CHILD2-TOKEN-LEN', PHASE, child2Token.length);
});

test.afterAll(async () => {
  await req?.dispose();
});

// ── Фаза 2: маршрут мёртв — прод-симптом «Правила пока не открываются» ──────────────
test('Ф2: маршрут ребёнка не разрешается — правила не открываются (503)', async ({ page }) => {
  test.skip(PHASE !== '2', 'только фаза 2');
  const w = watch(page);
  await page.setViewportSize({ width: 1280, height: 900 });
  await loginViaUi(page, CHILD2_U, CHILD_PW);
  await page.goto('/#/home');
  await page.waitForTimeout(6000);

  const picker = page.locator('[data-testid="child-subject-picker"]');
  expect(await picker.count(), 'экран выбора предмета показан').toBeGreaterThan(0);
  await page.locator(`[data-testid="child-subject-tile-${SUBJECT_ID}"]`).click({ force: true });
  await page.waitForTimeout(12000);

  const rulesStart = w.net.filter(s => s.includes('/api/child/rules/start'));
  console.log('QA-F2-RULES-START', JSON.stringify(rulesStart));
  const body = await page.locator('body').innerText();
  console.log('QA-F2-TEXT', body.slice(0, 400));
  await page.screenshot({ path: resolve(SHOTS, 'f2-rules-refused-1280.png'), fullPage: true });
  console.log('QA-F2-CONSOLE', JSON.stringify(w.errs.slice(0, 10)));
  console.log('QA-F2-BAD-BODIES', JSON.stringify(w.bodies).slice(0, 1200));
  expect(rulesStart.some(s => s.startsWith('503')), 'POST /api/child/rules/start → 503').toBeTruthy();
  expect(body.includes('Правила пока не открываются'), 'ребёнку показан спокойный отказ').toBeTruthy();

  // Меню аватара НА ЭТОМ ЖЕ экране (как на проде): перекрыто ли центральной областью?
  for (const width of [1280, 768, 360]) {
    await page.setViewportSize({ width, height: 900 });
    await page.waitForTimeout(1500);
    const btn = page.locator('[aria-label="Меню"]').first();
    console.log('QA-F2-MENU-BTN', width, await btn.count());
    if (await btn.count() === 0) continue;
    const btnBox = await btn.boundingBox();
    await btn.click({ force: true });
    await page.waitForTimeout(1500);
    const item = page.getByRole('button', { name: 'Выйти' }).first();
    const itemCount = await item.count();
    let covered: any = null;
    let itemBox: any = null;
    if (itemCount > 0) {
      itemBox = await item.boundingBox();
      covered = await page.evaluate(({ x, y }) => {
        const el = document.elementFromPoint(x, y) as HTMLElement | null;
        if (!el) return { hit: null };
        return {
          hit: el.tagName + '.' + (el.className || '').toString().slice(0, 80),
          text: (el.textContent || '').trim().slice(0, 40),
          isExit: (el.textContent || '').trim().startsWith('Выйти'),
        };
      }, { x: itemBox!.x + itemBox!.width / 2, y: itemBox!.y + itemBox!.height / 2 });
    }
    const layers = await stackingInfo(page);
    // Числовое доказательство обрезки: ближайший предок с overflow:hidden против рамки карточки меню
    const clip = await page.evaluate(() => {
      const item = Array.from(document.querySelectorAll('button')).find(b => (b.textContent || '').trim() === 'Выйти') as HTMLElement | undefined;
      if (!item) return { noItem: true };
      const card = item.parentElement as HTMLElement;
      const cardRect = card.getBoundingClientRect();
      let clipper: any = null;
      let cur: Element | null = card.parentElement;
      while (cur) {
        const cs = getComputedStyle(cur as HTMLElement);
        if (cs.overflow !== 'visible') {
          const r = (cur as HTMLElement).getBoundingClientRect();
          clipper = { tag: cur.tagName, cls: (cur.className || '').toString().slice(0, 40), of: cs.overflow, rect: { x: r.x, y: r.y, w: r.width, h: r.height } };
          break;
        }
        cur = cur.parentElement;
      }
      const visibleBottom = clipper ? Math.min(cardRect.bottom, clipper.rect.y + clipper.rect.h) : cardRect.bottom;
      return { cardRect: { x: cardRect.x, y: cardRect.y, w: cardRect.width, h: cardRect.height }, clipper, visibleHeight: visibleBottom - cardRect.y };
    });
    if (itemCount === 0) {
      // Меню не открылось: ещё одна попытка (клик по кнопке) + разведка DOM
      await btn.click({ force: true }).catch(() => {});
      await page.waitForTimeout(1500);
      const again = await page.getByRole('button', { name: 'Выйти' }).count();
      const anyMenu = await page.evaluate(() => Array.from(document.querySelectorAll('button')).map(b => (b.textContent || '').trim()).filter(t => t === 'Выйти').length);
      console.log('QA-F2-MENU-RETRY', width, 'после повторного клика:', again, 'кнопок «Выйти» в DOM:', anyMenu);
      const item2 = page.getByRole('button', { name: 'Выйти' }).first();
      if (await item2.count() > 0) {
        const b2 = await item2.boundingBox();
        const cov2 = await page.evaluate(({ x, y }) => {
          const el = document.elementFromPoint(x, y) as HTMLElement | null;
          return el ? { hit: el.tagName + '.' + (el.className || '').toString().slice(0, 60), text: (el.textContent || '').trim().slice(0, 40), isExit: (el.textContent || '').trim().startsWith('Выйти') } : { hit: null };
        }, { x: b2!.x + b2!.width / 2, y: b2!.y + b2!.height / 2 });
        console.log('QA-F2-MENU-RETRY-MEASURE', JSON.stringify({ width, itemBox: b2, covered: cov2 }));
        await page.screenshot({ path: resolve(SHOTS, `f2-avatar-menu-${width}-retry.png`), fullPage: false });
      }
    }
    console.log('QA-F2-MENU', JSON.stringify({ width, btnBox, itemBox, itemCount, covered, clip }));
    // Перекрытый пункт не должен быть кликабельным: клик по нему уходит в оверлей.
    if (itemCount > 0 && covered && !covered.isExit) {
      await item.click({ force: true }).catch(() => {});
      await page.waitForTimeout(3000);
      const form = await page.locator('input[placeholder="Имя пользователя"]').count();
      console.log('QA-F2-MENU-CLICK', width, 'форма входа после клика по перекрытому «Выйти»:', form, '(0 — клик не сработал)');
    }
    console.log('QA-F2-MENU-LAYERS', JSON.stringify({ width, ...layers }));
    await page.screenshot({ path: resolve(SHOTS, `f2-avatar-menu-${width}.png`), fullPage: false });
  }
});

// ── Фаза 1: контроль — маршрут жив ────────────────────────────────────────────────
test('Ф1: первый вход, ворота правил (маршрут жив) — правила открываются', async ({ page }) => {
  test.skip(PHASE !== '1', 'только фаза 1');
  const w = watch(page);
  await page.setViewportSize({ width: 1280, height: 900 });
  await loginViaUi(page, CHILD_U, CHILD_PW);
  await page.goto('/#/home');
  await page.waitForTimeout(6000);

  const picker = page.locator('[data-testid="child-subject-picker"]');
  expect(await picker.count(), 'экран выбора предмета показан').toBeGreaterThan(0);
  await page.screenshot({ path: resolve(SHOTS, 'f1-picker-1280.png'), fullPage: true });

  await page.locator(`[data-testid="child-subject-tile-${SUBJECT_ID}"]`).click({ force: true });
  await page.waitForTimeout(10000);
  await probeFrames(page, 'F1');
  const rulesStart = w.net.filter(s => s.includes('/api/child/rules/start'));
  console.log('QA-F1-RULES-START', JSON.stringify(rulesStart));
  await page.screenshot({ path: resolve(SHOTS, 'f1-rules-modal-1280.png'), fullPage: true });
  expect(rulesStart.some(s => s.startsWith('200')), 'POST /api/child/rules/start → 200').toBeTruthy();

  // Согласие (тот же путь, что кнопка «Договорились») — дальше ворота закрыты.
  await agreeRules(w, childToken);
  await page.waitForTimeout(6000);
  await probeFrames(page, 'F1-after');
  await page.screenshot({ path: resolve(SHOTS, 'f1-after-agree-1280.png'), fullPage: true });
  console.log('QA-F1-CONSOLE', JSON.stringify(w.errs.slice(0, 10)));
});

// ── Меню аватара: кликабельность и перекрытие центральной областью ────────────────
test('Ф1: меню аватара на 1280/768/360 — кликабельно и не перекрыто', async ({ page }) => {
  test.skip(PHASE !== '1', 'только фаза 1');
  const report: any[] = [];
  for (const w of [1280, 768, 360]) {
    const net = watch(page);
    await page.setViewportSize({ width: w, height: 900 });
    await loginViaUi(page, CHILD_U, CHILD_PW);
    await page.goto('/#/home');
    await page.waitForTimeout(5000);
    const tile = page.locator(`[data-testid="child-subject-tile-${SUBJECT_ID}"]`);
    if (await tile.count() > 0) {
      await tile.click({ force: true });
      await page.waitForTimeout(8000);
    }
    await agreeRules(net, childToken);
    await page.waitForTimeout(4000);

    const menuBtn = page.locator('[aria-label="Меню"]').first();
    const btnCount = await menuBtn.count();
    console.log('QA-MENU-BTN', w, btnCount);
    if (btnCount === 0) { report.push({ w, btn: 0 }); continue; }
    const btnBox = await menuBtn.boundingBox();
    await menuBtn.click({ force: true });
    await page.waitForTimeout(1500);
    const item = page.getByRole('button', { name: 'Выйти' }).first();
    const itemCount = await item.count();
    let covered: any = null;
    let itemBox: any = null;
    if (itemCount > 0) {
      itemBox = await item.boundingBox();
      covered = await page.evaluate(({ x, y }) => {
        const el = document.elementFromPoint(x, y) as HTMLElement | null;
        if (!el) return { hit: null };
        return {
          hit: el.tagName + '.' + (el.className || '').toString().slice(0, 80),
          text: (el.textContent || '').trim().slice(0, 40),
          isExit: (el.textContent || '').trim().startsWith('Выйти'),
        };
      }, { x: itemBox!.x + itemBox!.width / 2, y: itemBox!.y + itemBox!.height / 2 });
    }
    const layers = await stackingInfo(page);
    console.log('QA-MENU', JSON.stringify({ w, btnBox, itemBox, itemCount, covered }));
    console.log('QA-MENU-LAYERS', JSON.stringify({ w, ...layers }));
    report.push({ w, btnBox, itemBox, itemCount, covered });
    await page.screenshot({ path: resolve(SHOTS, `f1-avatar-menu-${w}.png`), fullPage: false });
    if (itemCount > 0) {
      expect(covered && covered.isExit, `меню на ${w}: пункт «Выйти» перекрыт (${JSON.stringify(covered)})`).toBeTruthy();
      // Реальный клик по пункту (последний размер — ребёнок выйдет из учётной записи).
      if (w === 360) {
        await item.click({ force: true });
        await page.waitForTimeout(5000);
        const form = await page.locator('input[placeholder="Имя пользователя"]').count();
        console.log('QA-MENU-CLICK-EXIT', w, 'форма входа после клика:', form);
        expect(form, 'клик по «Выйти» работает — ребёнок вышел').toBeGreaterThan(0);
      }
    }
  }
  console.log('QA-MENU-REPORT', JSON.stringify(report));
});

// ── Урок: создание и открытие (контроль работоспособности предмета) ───────────────
test('Ф1: урок в предмете создаётся и открывается', async ({ page }) => {
  test.skip(PHASE !== '1', 'только фаза 1');
  const w = watch(page);
  await page.setViewportSize({ width: 1280, height: 900 });
  await loginViaUi(page, CHILD_U, CHILD_PW);
  await page.goto('/#/home');
  await page.waitForTimeout(5000);
  const tile = page.locator(`[data-testid="child-subject-tile-${SUBJECT_ID}"]`);
  if (await tile.count() > 0) {
    await tile.click({ force: true });
    await page.waitForTimeout(8000);
  }
  await agreeRules(w, childToken);
  await page.waitForTimeout(4000);
  const newLesson = page.locator('[data-testid="child-new-lesson"]').first();
  console.log('QA-LESSON-BTN', await newLesson.count());
  await page.screenshot({ path: resolve(SHOTS, 'f1-lessons-panel-1280.png'), fullPage: true });
  if (await newLesson.count() > 0) {
    await newLesson.click({ force: true });
    await page.waitForTimeout(10000);
    await page.screenshot({ path: resolve(SHOTS, 'f1-lesson-opened-1280.png'), fullPage: true });
    const text = await page.locator('body').innerText();
    console.log('QA-LESSON-TEXT', text.slice(0, 400));
    console.log('QA-LESSON-NET', JSON.stringify(w.net.filter(s => s.includes('/api/child'))));
  }
  console.log('QA-LESSON-CONSOLE', JSON.stringify(w.errs.slice(0, 10)));
});
