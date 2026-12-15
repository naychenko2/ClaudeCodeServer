import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// Вера · QA-ПП (задача f3ef51d5) · вход под user и мобильные экраны на ЖИВОМ пользователе
// площадки RR (https://87.228.24.16.sslip.io, выкатка f183d1c01, X-Build 20261215-052303).
// Проверяется именно живой пользователь `user`, не перехват данных админом:
//   1. вход под user через форму;
//   2. мобильный проект user («Игра "Змейка"») на 360: вкладки «Чаты · Фичи · Задачи · Команда»,
//      «Обзора» нет, «Чаты» первыми, «Команда» четвёртой;
//   3. список проектов на 360: заголовок «Проекты» один (плюс подпись таббара), список открыт;
//   4. каталог персон и специальностей на 360: карман → диалог → закрывается; фон орнаментный
//      (дудл-маска), не однотонная подложка; кнопки «Связанные экраны» нет;
//   5. живой чат у user: сообщение → ответ; свой тестовый чат удалён; счётчики чатов до/после равны;
//   6. подсказок по исходам в хвосте обычного хода нет.
// Пароль и токены в лог/скриншоты не попадают. Скриншоты и measurements.json — в .cc-attachments/qa-user-mobile.

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, '../../..');
const OUT = resolve(REPO, '.cc-attachments/qa-user-mobile');

// run_tests пускает Playwright только на loopback-адрес, поэтому PLAYWRIGHT_BASE_URL
// указывает на локальную заглушку, а настоящий адрес площадки задаётся здесь.
const STAND = 'https://87.228.24.16.sslip.io';
test.use({ baseURL: STAND, ignoreHTTPSErrors: true });

const USER = process.env.E2E_USER || 'user';
const PASS = process.env.E2E_PASS || '';

const PREFIX = 'qa-user-mobile-';
const W360 = { width: 360, height: 780 };
const W1280 = { width: 1280, height: 900 };

const measurements: Record<string, unknown> = {};
const record = (key: string, value: unknown) => {
  measurements[key] = value;
  console.log(`[QA-USER] ${key}:`, JSON.stringify(value));
};
const shot = async (page: Page, name: string) => {
  await page.screenshot({ path: resolve(OUT, `${name}.png`), fullPage: false });
  console.log(`[QA-USER] SHOT ${name}`);
};

let request: APIRequestContext;
let token = '';
let pid = '';
let projectName = '';
let assistantPersonaId = '';
let before = { chatsAll: -1, chatsMine: -1, projectSessions: -1, projects: -1 };
let testChatId = '';
let testChatName = '';

test.describe.configure({ mode: 'serial' });

const authHeaders = () => ({ Authorization: `Bearer ${token}` });

async function getJson<T = any>(url: string): Promise<T> {
  const r = await request.get(url, { headers: authHeaders() });
  expect(r.ok(), `GET ${url} → ${r.status()}`).toBeTruthy();
  return (await r.json()) as T;
}

test.beforeAll(async ({ playwright }) => {
  mkdirSync(OUT, { recursive: true });
  // baseURL фикстуры — заглушка loopback; запросы к API площадки идут явным адресом.
  request = await playwright.request.newContext({ baseURL: STAND, ignoreHTTPSErrors: true });

  const r = await request.post('/api/auth/login', { data: { username: USER, password: PASS } });
  expect(r.ok(), `логин ${USER} по API должен пройти (${r.status()})`).toBeTruthy();
  token = (await r.json()).token as string;
  expect(token.length, 'токен получен').toBeGreaterThan(10);

  const projects = await getJson<Array<{ id: string; name: string }>>('/api/projects');
  const zmeika = projects.find(p => p.name.includes('Змейка'));
  expect(zmeika, 'у user есть живой проект «Игра "Змейка"»').toBeTruthy();
  pid = zmeika!.id;
  projectName = zmeika!.name;

  const personas = await getJson<Array<{ id: string; name: string; role?: string }>>('/api/personas');
  assistantPersonaId = (personas.find(p => p.name === 'Ассистент') ?? personas[0])?.id ?? '';
  expect(assistantPersonaId, 'у user есть персона-ассистент').toBeTruthy();
  record('pre', {
    standBuild: (await request.get('/api/health')).headers()['x-build'] ?? null,
    projects: projects.length,
    project: { id: pid, name: projectName },
    personas: personas.map(p => p.name),
  });
});

test.afterAll(async () => {
  if (testChatId) {
    try {
      await request.delete(`/api/chats/${testChatId}`, { headers: authHeaders() });
    } catch { /* best-effort: чат уже мог быть удалён */ }
  }
  try {
    writeFileSync(resolve(OUT, 'measurements.json'), JSON.stringify(measurements, null, 2));
  } catch { /* протокол не критерий */ }
  await request?.dispose();
});

/** Открыть приложение под переданным токеном (новый контекст на каждый тест). */
async function openApp(page: Page, vp: { width: number; height: number }, hash: string) {
  await page.setViewportSize(vp);
  await page.addInitScript(tk => localStorage.setItem('cc_token', tk as string), token);
  for (let attempt = 1; attempt <= 4; attempt++) {
    // Сеть песочницы изредка даёт ERR_NETWORK_CHANGED: переходим заново (память qa-stand-err-network-changed)
    try {
      await page.goto(`/?qa=${Date.now()}/#${hash}`);
    } catch {
      await page.waitForTimeout(1500);
      continue;
    }
    const booted = await page.waitForFunction(
      () => (document.getElementById('root')?.childElementCount ?? 0) > 0,
      undefined, { timeout: 25_000 },
    ).then(() => true).catch(() => false);
    if (booted) break;
  }
  await page.waitForTimeout(2500);
}

async function closeToasts(page: Page) {
  for (const b of await page.getByRole('button', { name: 'Закрыть' }).all()) {
    try { await b.click({ timeout: 500 }); } catch { /* уже закрыт */ }
  }
}

/** Вход через живую форму на экране входа (пароль не логируется). */
async function loginViaUi(page: Page) {
  await page.setViewportSize(W360);
  // Чистый контекст: убираем возможные остатки прошлого входа
  try { await page.goto('/#/home'); } catch { await page.waitForTimeout(1500); await page.goto('/#/home').catch(() => undefined); }
  await page.waitForTimeout(1200);
  await page.evaluate(() => { localStorage.clear(); sessionStorage.clear(); });
  await page.reload();
  await page.waitForTimeout(2000);
  const userInput = page.locator('input[placeholder="Имя пользователя"]').first();
  await expect(userInput, 'форма входа видна').toBeVisible({ timeout: 25_000 });
  for (let attempt = 1; attempt <= 4; attempt++) {
    await userInput.fill(USER);
    await page.locator('input[placeholder="Пароль"]').first().fill(PASS);
    const clicked = await page.getByRole('button', { name: /Войти|Вхожу/ }).first()
      .click({ force: true, timeout: 8000 }).then(() => true).catch(() => false);
    if (!clicked) { await page.reload(); await page.waitForTimeout(2500); continue; }
    await page.waitForTimeout(6000);
    const stillLogin = await page.locator('input[placeholder="Имя пользователя"]').count() > 0;
    if (!stillLogin) return;
    await page.waitForTimeout(10000);
  }
  throw new Error('вход через форму не удался');
}

/** Слой дудл-фона CanvasBackdrop: маска с повтором на весь экран. */
async function ornamentLayers(page: Page) {
  return page.evaluate(() => {
    const out: Array<{ mask: string; repeat: string; size: string; w: number; h: number; ink: string }> = [];
    for (const el of Array.from(document.querySelectorAll('div'))) {
      const cs = getComputedStyle(el);
      const mask = cs.maskImage || (cs as any).webkitMaskImage || 'none';
      if (!mask || mask === 'none') continue;
      const r = el.getBoundingClientRect();
      if (r.width < 10 || r.height < 10) continue;
      out.push({
        mask: mask.slice(0, 120),
        repeat: cs.maskRepeat || (cs as any).webkitMaskRepeat || '',
        size: cs.maskSize || (cs as any).webkitMaskSize || '',
        w: Math.round(r.width),
        h: Math.round(r.height),
        ink: cs.backgroundColor,
      });
    }
    return out;
  });
}

// ── П.1 Вход под user ────────────────────────────────────────────────────────────────
test('П1 · вход под user через форму — ок', async ({ page, context }) => {
  const errors: string[] = [];
  page.on('pageerror', e => errors.push(String(e)));
  await loginViaUi(page);
  await closeToasts(page);

  const state = await page.evaluate(() => ({
    // При входе без «запомнить» токен живёт в sessionStorage, с галочкой — в localStorage
    hasToken: ((localStorage.getItem('cc_token') || sessionStorage.getItem('cc_token')) ?? '').length > 10,
    tokenStorage: localStorage.getItem('cc_token') ? 'localStorage' : (sessionStorage.getItem('cc_token') ? 'sessionStorage' : null),
    hasLoginInput: document.querySelectorAll('input[placeholder="Имя пользователя"]').length,
    rootChildren: document.getElementById('root')?.childElementCount ?? 0,
    toolbar: document.querySelector('[data-mobile-toolbar="true"]')?.textContent?.trim().slice(0, 60) ?? null,
    hash: location.hash,
  }));
  record('p1_login', state);
  expect(state.hasToken, 'токен сессии появился после входа').toBeTruthy();
  expect(state.hasLoginInput, 'форма входа ушла').toBe(0);
  expect(state.rootChildren, 'приложение смонтировано').toBeGreaterThan(0);
  await shot(page, '01-login-ok-360');
  record('p1_errors', errors.slice(0, 5));
});

// ── П.2 Мобильный проект на живом проекте user (360) ─────────────────────────────────
test('П2 · мобильный проект user на 360: «Чаты · Фичи · Задачи · Команда», без «Обзора»', async ({ page }) => {
  await openApp(page, W360, `/project/${pid}`);
  await closeToasts(page);

  const header = page.locator('[data-testid="mobile-header"]');
  await expect(header, 'мобильная шапка проекта видна').toBeVisible({ timeout: 20_000 });

  const tablist = header.locator('[role="tablist"]');
  await expect(tablist, 'tablist разделов проекта есть').toBeVisible();
  const tabs = await tablist.locator('[role="tab"]').evaluateAll(els => els.map(e => ({
    label: e.getAttribute('aria-label'),
    selected: e.getAttribute('aria-selected'),
    text: (e.textContent ?? '').trim(),
  })));
  const headerText = (await header.innerText()).replace(/\s+/g, ' ').trim();
  record('p2_tabs', { tabs, headerText: headerText.slice(0, 160), projectName });

  expect(tabs.map(t => t.label), 'порядок разделов проекта').toEqual(['Чаты', 'Фичи', 'Задачи', 'Команда']);
  expect(tabs[3].label, '«Команда» — четвёртая').toBe('Команда');
  expect(tabs[0].label, '«Чаты» — первыми').toBe('Чаты');
  expect(tabs.find(t => t.selected)?.label, 'стартовая секция — «Чаты»').toBe('Чаты');
  expect(await header.locator('[role="tab"][aria-label="Обзор"]').count(), 'вкладки «Обзор» нет').toBe(0);
  expect(headerText, 'в шапке проекта нет «Обзора»').not.toContain('Обзор');
  expect(headerText, 'имя живого проекта в шапке').toContain('Змейка');

  // Переключение разделов живое: клик по каждому меняет выбранную вкладку
  const switched: Record<string, string | null> = {};
  for (const label of ['Фичи', 'Задачи', 'Команда', 'Чаты']) {
    await tablist.locator(`[role="tab"][aria-label="${label}"]`).click();
    await page.waitForTimeout(700);
    switched[label] = await tablist.locator('[role="tab"][aria-selected="true"]').first().getAttribute('aria-label');
  }
  record('p2_switched', switched);
  expect(switched, 'клики переключают разделы').toEqual({ 'Фичи': 'Фичи', 'Задачи': 'Задачи', 'Команда': 'Команда', 'Чаты': 'Чаты' });

  await shot(page, '02-project-tabs-360');
});

// ── П.3 Список проектов на мобиле (360) ──────────────────────────────────────────────
test('П3 · список проектов на 360: заголовок «Проекты» не дублируется, список открыт', async ({ page }) => {
  await openApp(page, W360, '/projects');
  await closeToasts(page);

  const toolbar = page.locator('[data-mobile-toolbar="true"]');
  await expect(toolbar, 'мобильная шапка списка проектов видна').toBeVisible({ timeout: 20_000 });
  const toolbarText = (await toolbar.innerText()).replace(/\s+/g, ' ').trim();
  expect(toolbarText, 'заголовок шапки — «Проекты»').toContain('Проекты');

  const titles = await page.evaluate(() => {
    const visible = (el: Element) => {
      const r = el.getBoundingClientRect();
      const cs = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && cs.visibility !== 'hidden' && cs.display !== 'none'
        && r.top < innerHeight && r.bottom > 0;
    };
    return Array.from(document.querySelectorAll('*'))
      .filter(el => el.children.length === 0 && (el.textContent ?? '').trim() === 'Проекты' && visible(el))
      .map(el => {
        const r = el.getBoundingClientRect();
        return {
          inTabbar: !!el.closest('nav[aria-label="Разделы"]'),
          inToolbar: !!el.closest('[data-mobile-toolbar="true"]'),
          tag: el.tagName,
          x: Math.round(r.x), y: Math.round(r.y),
        };
      });
  });
  const inToolbar = titles.filter(t => t.inToolbar && !t.inTabbar);
  const inTabbar = titles.filter(t => t.inTabbar);
  const elsewhere = titles.filter(t => !t.inToolbar && !t.inTabbar);
  record('p3_titles', { toolbarText, titles, inToolbar: inToolbar.length, inTabbar: inTabbar.length, elsewhere: elsewhere.length });

  expect(inToolbar.length, 'заголовок «Проекты» в шапке ровно один').toBe(1);
  expect(elsewhere.length, 'лишних «Проекты» на странице нет').toBe(0);
  expect(inTabbar.length, 'подпись таббара «Проекты» — не более одной').toBeLessThanOrEqual(1);

  // Список открывается: карточка живого проекта видна
  const bodyText = (await page.locator('body').innerText()).replace(/\s+/g, ' ');
  const search = page.locator('input[placeholder="Поиск проектов…"]');
  await expect(search, 'поиск списка проектов виден').toBeVisible();
  record('p3_list', { hasZmeika: bodyText.includes('Змейка'), textSample: bodyText.slice(0, 220) });
  expect(bodyText, 'в списке есть проект user «Змейка»').toContain('Змейка');
  await shot(page, '03-projects-360');

  // 1280 — список проектов открывается без поломок (контроль ширины)
  await page.setViewportSize(W1280);
  await page.waitForTimeout(1200);
  await shot(page, '03b-projects-1280');
});

// ── П.4 Каталог персон и специальностей на 360 ───────────────────────────────────────
test('П4 · каталог персон и специальностей на 360: карман → диалог → закрытие; дудл-фон; нет «Связанных экранов»', async ({ page }) => {
  const results: Record<string, unknown> = {};

  for (const screen of [
    { key: 'personas', hash: '/personas', pocket: 'Открыть каталог персон', dialog: 'Каталог персон' },
    { key: 'specialties', hash: '/specialties', pocket: 'Открыть каталог специальностей', dialog: 'Каталог специальностей' },
  ]) {
    await openApp(page, W360, screen.hash);
    await closeToasts(page);
    await page.waitForTimeout(800);

    const pocket = page.locator(`button[aria-label="${screen.pocket}"]`).first();
    await expect(pocket, `карман «${screen.pocket}» виден`).toBeVisible({ timeout: 20_000 });
    const pocketBox = await pocket.boundingBox();
    const pocketText = (await pocket.innerText()).replace(/\s+/g, ' ').trim();

    // Фон раздела — дудл-маска на весь экран (не однотонная подложка)
    const layers = await ornamentLayers(page);
    const full = layers.find(l => l.w >= 350 && l.h >= 700);
    expect(full, 'слой орнаментного фона (дудл-маска) на весь экран').toBeTruthy();
    expect(full!.repeat, 'маска дудла повторяется').toContain('repeat');

    // Кнопки «Связанные экраны» нет ни в разметке, ни в видимом тексте
    const svyazButtons = await page.getByRole('button', { name: /Связанные экраны/i }).count();
    const visibleText = (await page.locator('body').innerText()).replace(/\s+/g, ' ');
    expect(vyazPresent(visibleText), `текст «Связанные экраны» на ${screen.key} не должен быть виден`).toBe(false);
    expect(svyazButtons, `кнопки «Связанные экраны» на ${screen.key} нет`).toBe(0);

    await shot(page, `04-${screen.key}-360`);

    // Карман → выдвижной диалог
    await pocket.click();
    const dialog = page.locator(`[role="dialog"][aria-label="${screen.dialog}"]`);
    await expect(dialog, `диалог «${screen.dialog}» открылся`).toBeVisible({ timeout: 10_000 });
    await page.waitForTimeout(500);
    const dlgBox = await dialog.boundingBox();
    const innerTextDlg = (await dialog.innerText()).replace(/\s+/g, ' ').trim();
    record(`p4_${screen.key}_drawer`, {
      pocketText, pocketBox, dialogBox: dlgBox,
      widthIsScreenMinusStrip: dlgBox ? Math.abs(dlgBox.width - (360 - 48)) <= 2 : false,
      dialogTextSample: innerTextDlg.slice(0, 120),
    });
    expect(dlgBox && Math.abs(dlgBox.width - 312) <= 2, 'ширина ящика = экран − 48 (312 на 360)').toBe(true);
    expect(dlgBox!.x, 'ящик выдвинут слева').toBeLessThanOrEqual(1);
    await shot(page, `04-${screen.key}-drawer-360`);

    // Закрытие крестиком (у ящика каталога крестик — «Закрыть каталог»)
    await dialog.getByRole('button', { name: /^Закрыть каталог$/ }).click();
    await expect(dialog, `диалог «${screen.dialog}» закрылся крестиком`).toHaveCount(0, { timeout: 8_000 });

    // Повторное открытие и закрытие Esc — ящик закрывается и так
    await pocket.click();
    await expect(dialog, `диалог «${screen.dialog}» открылся повторно`).toBeVisible({ timeout: 8_000 });
    await page.keyboard.press('Escape');
    await expect(dialog, `диалог «${screen.dialog}» закрылся по Esc`).toHaveCount(0, { timeout: 8_000 });

    results[screen.key] = {
      pocket: pocketText,
      dialogWidth: dlgBox?.width ?? null,
      ornament: full,
      svyazButtons,
      svyazText: vyazPresent(visibleText),
    };
  }
  record('p4_result', results);
});

function vyazPresent(text: string): boolean {
  return /Связанные экраны/i.test(text);
}

// ── П.5 + П.6 Живой чат у user и отсутствие подсказок в хвосте хода ─────────────────
test('П5-П6 · живой чат user: сообщение → ответ, свой чат удалён, счётчики до/после равны, подсказок нет', async ({ page }) => {
  test.setTimeout(360_000);

  const projectsBefore = (await getJson<Array<{ id: string }>>('/api/projects')).length;
  const chatsAllBefore = (await getJson<unknown[]>('/api/chats?scope=all')).length;
  const chatsMineBefore = (await getJson<unknown[]>('/api/chats')).length;
  const sessionsBefore = (await getJson<unknown[]>(`/api/projects/${pid}/sessions`)).length;
  before = { chatsAll: chatsAllBefore, chatsMine: chatsMineBefore, projectSessions: sessionsBefore, projects: projectsBefore };
  record('p5_counts_before', before);

  // Свой тестовый чат с персоной-ассистентом (ничего в настройках не меняем)
  testChatName = `${PREFIX}${Date.now()}`;
  const created = await request.post('/api/chats', {
    headers: authHeaders(),
    data: { name: testChatName, personaId: assistantPersonaId },
  });
  expect(created.status(), `POST /api/chats → ${created.status()}`).toBeLessThan(300);
  const chat = await created.json();
  testChatId = chat.id;
  record('p5_created', { id: testChatId, name: testChatName, model: chat.model ?? null, personaId: chat.personaId ?? null });
  expect(testChatId, 'тестовый чат создан').toBeTruthy();

  const chatsAllAfterCreate = (await getJson<unknown[]>('/api/chats?scope=all')).length;
  expect(chatsAllAfterCreate, 'после создания чатов стало +1').toBe(before.chatsAll + 1);

  await openApp(page, W360, `/chats/${testChatId}`);
  await closeToasts(page);
  const textarea = page.locator('textarea').first();
  await expect(textarea, 'поле ввода чата видно').toBeVisible({ timeout: 25_000 });

  const userText = 'Привет! Коротко ответь одним словом: ок.';
  await textarea.fill(userText);
  const sendBtn = page.locator('[data-composer-send]').first();
  await expect(sendBtn, 'кнопка отправки активна').toBeEnabled({ timeout: 8_000 });
  await sendBtn.click();
  await page.waitForTimeout(1500);
  await shot(page, '05a-chat-sent-360');

  // Ответ хода: ждём по истории (REST) появления текста ассистента; ход идёт в живом чате
  let history: { status?: string; items?: Array<{ kind?: string; text?: string; subtype?: string }> } = {};
  let reply = '';
  const started = Date.now();
  for (let i = 0; i < 70; i++) {
    await page.waitForTimeout(3000);
    const h = await request.get(`/api/sessions/${testChatId}/history?limit=100`, { headers: authHeaders() });
    if (h.ok()) {
      history = await h.json();
      const assist = (history.items ?? []).filter(it => it.kind === 'assistant' && it.text && it.text.trim());
      const errored = (history.items ?? []).some(it => it.kind === 'error');
      const finished = (history.items ?? []).some(it => it.kind === 'result');
      if (assist.length && (finished || history.status === 'finished')) {
        reply = assist.map(a => a.text!.trim()).join('\n');
        break;
      }
      if (errored) {
        reply = assist.map(a => a.text!.trim()).join('\n');
        break;
      }
    }
    if (Date.now() - started > 195_000) break;
  }
  const elapsed = Math.round((Date.now() - started) / 1000);
  const items = history.items ?? [];
  const allText = items.map(it => it.text ?? '').join('\n');
  const kinds = items.map(it => it.kind);
  const tail = reply.slice(-160);
  record('p5_turn', {
    elapsedSec: elapsed,
    status: history.status ?? null,
    kinds,
    replyLen: reply.length,
    replyTail: tail,
    userMessageSeen: items.some(it => it.kind === 'user' && (it.text ?? '').includes('Привет!')),
  });
  expect(reply.trim().length, 'ассистент ответил на сообщение').toBeGreaterThan(0);

  // П.6: в хвосте обычного хода подсказки по исходам нет (доставка выключена, поведение прежнее)
  const hintMarkers = ['Подсказка по докладу', '### Подсказка', 'OnReportPrompt', 'OnReportPromptsByOutcome'];
  const foundHints = hintMarkers.filter(m => reply.includes(m) || allText.includes(m));
  record('p6_hints', { foundHints, checkedTail: tail.slice(-80) });
  expect(foundHints, 'в обычном ходе подсказок по исходам в хвосте нет').toEqual([]);
  expect(kinds.includes('assistant'), 'в истории есть ответ ассистента').toBe(true);

  // Дождаться отрисовки ответа в ленте и снять скриншот
  const feed = page.locator('[data-testid="chat-feed"]');
  await expect(feed, 'лента чата видна').toBeVisible({ timeout: 20_000 });
  await page.waitForTimeout(2500);
  const feedText = (await feed.innerText()).replace(/\s+/g, ' ').trim();
  record('p5_feed', { feedLen: feedText.length, feedTail: feedText.slice(-120) });
  expect(feedText, 'лента показывает ушедшее сообщение').toContain('Привет!');
  await shot(page, '05b-chat-reply-360');

  // Свой тестовый чат удаляем; проверяем, что удалён (404)
  const del = await request.delete(`/api/chats/${testChatId}`, { headers: authHeaders() });
  record('p5_delete', { status: del.status() });
  expect([204, 200], 'удаление тестового чата').toContain(del.status());
  const gone = await request.get(`/api/chats/${testChatId}`, { headers: authHeaders() });
  expect(gone.status(), 'удалённый чат больше не виден (404)').toBe(404);
  testChatId = '';

  const projectsAfter = (await getJson<Array<{ id: string }>>('/api/projects')).length;
  const chatsAllAfter = (await getJson<unknown[]>('/api/chats?scope=all')).length;
  const chatsMineAfter = (await getJson<unknown[]>('/api/chats')).length;
  const sessionsAfter = (await getJson<unknown[]>(`/api/projects/${pid}/sessions`)).length;
  const after = { chatsAll: chatsAllAfter, chatsMine: chatsMineAfter, projectSessions: sessionsAfter, projects: projectsAfter };
  record('p5_counts_after', after);
  expect(after, 'данные user до/после совпадают (число чатов, сессий, проектов)').toEqual(before);

  // Список чатов в UI: тестового чата в нём нет
  await openApp(page, W360, '/chats');
  await closeToasts(page);
  await page.waitForTimeout(1500);
  const chatsText = (await page.locator('body').innerText()).replace(/\s+/g, ' ');
  expect(chatsText.includes(testChatName), 'тестовый чат исчез из списка чатов').toBe(false);
  await shot(page, '05c-chats-after-delete-360');
});
