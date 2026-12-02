// QA-3 · приёмка волны 3, часть 1: список проекта и тяжёлый чат.
//
// Проверяем поведение, а не код (стенд — синтетика /srv/ccs/w3-synth, 215 чатов):
//   1) первый кадр списка монтирует ≤40 карточек, «Показать ещё» добавляет ровно 40;
//   2) счётчики свёрнутой ветки считаются по ПОЛНОМУ списку: 10 вложенных / 10
//      непрочитанных и до, и после догрузки (ветка засеяна PUT /parent вне спека —
//      см. отчёт §8; здесь только чтение);
//   3) фильтры/сортировка/архив не сломаны;
//   4) тяжёлый чат (68 МиБ): первый кадр — окно after=-1&limit=100, не вся история;
//      «Показать предыдущие» догружает раннюю страницу, видимые карточки не прыгают.
//
// Доказательства складываются в scripts/perf/artifacts/w3-qa-20261202/list.jsonl.

import { test, expect, type APIRequestContext, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { api, collectConsoleErrors, login, type Api } from './helpers';
import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ART_DIR = resolve(HERE, '../../../scripts/perf/artifacts/w3-qa-20261202');
const BASE_URL = (process.env.PLAYWRIGHT_BASE_URL || 'http://localhost:5000').replace(/\/+$/, '');
// Ветка засеяна до прогона: родитель — первый чат списка, десять детей — вне окна 40.
const HEAVY_CSID = '3fcb4b70-f79a-7ffc-e71b-9592244ececa'; // 68 МиБ

let request: APIRequestContext;
let token: string;
let client: Api;
let projectId = '';
let userId = '';
let sessions: Array<{ id: string; claudeSessionId: string; name: string }> = [];

function write(name: string, entry: unknown) {
  mkdirSync(ART_DIR, { recursive: true });
  appendFileSync(resolve(ART_DIR, name), JSON.stringify(entry) + '\n');
}

async function setupAuth(context: BrowserContext, pid: string) {
  await context.route('**/*', (route) =>
    route.request().url().startsWith(BASE_URL) ? route.continue() : route.abort(),
  );
  await context.addInitScript(([tk, uid, p]) => {
    localStorage.setItem('cc_token', tk as string);
    localStorage.setItem('cc_user_id', uid as string);
    // Baseline прочтения — старый, иначе свежие синтетические чаты не считаются
    // непрочитанными (reatState.readBaseline); ветка обязана показать «непрочитанных 10».
    localStorage.setItem('cc_chats_read_since', '1000000000000');
    localStorage.removeItem('cc_chat_filters:' + p as string);
  }, [token, userId, pid] as [string, string, string]);
}

async function openProject(browser: Browser, width: number): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext({ viewport: { width, height: width === 360 ? 780 : 900 } });
  await setupAuth(context, projectId);
  const page = await context.newPage();
  await page.goto(`${BASE_URL}/#/project/${projectId}`);
  await page.waitForFunction(() => document.querySelectorAll('.cc-card-shadow').length > 0, undefined, { timeout: 60_000 });
  await page.waitForTimeout(800);
  return { context, page };
}

const cardCount = (page: Page) => page.evaluate(() => document.querySelectorAll('.cc-card-shadow').length);
const pill = (page: Page) => page.locator(`button[aria-label*="вложенных чатов"]`).first();

test.describe.configure({ mode: 'serial' });

test.beforeAll(async ({ playwright }) => {
  request = await playwright.request.newContext({ baseURL: BASE_URL });
  token = await login(request);
  client = api(request, token);
  userId = JSON.parse(Buffer.from(token.split('.')[1], 'base64').toString()).sub as string;
  const projects = await client.get<Array<{ id: string; name: string; sessionCount?: number }>>('/api/projects');
  const p = projects.find((x) => (x.sessionCount ?? 0) === 215) ?? projects[0];
  projectId = p!.id;
  sessions = await client.get<Array<{ id: string; claudeSessionId: string; name: string }>>(`/api/projects/${projectId}/sessions`);
  expect(sessions.length, 'в проекте 215 чатов').toBe(215);
});

test.afterAll(async () => {
  await request?.dispose();
});

// ── 1. Окно карточек 1280 ─────────────────────────────────────────────────────
test('список 1280: первый кадр 40, «Показать ещё» +40, ветка 10/10', async ({ browser }) => {
  test.setTimeout(180_000);
  const { context, page } = await openProject(browser, 1280);
  const errors = collectConsoleErrors(page);
  const statuses = { sessions: [] as number[], fidx: [] as number[] };
  page.on('response', (res) => {
    const u = res.url();
    if (!u.startsWith(BASE_URL)) return;
    const path = new URL(u).pathname;
    if (path === `/api/projects/${projectId}/sessions`) statuses.sessions.push(res.status());
    else if (path === '/api/tasks/features/index') statuses.fidx.push(res.status());
  });
  try {
    const first = await cardCount(page);
    const b0 = await pill(page).getAttribute('aria-label');
    expect(first, 'первый кадр монтирует ровно 40 карточек').toBe(40);
    expect(b0, 'пилюля ветки до догрузки: 10 вложенных / 10 непрочитанных').toContain('вложенных чатов 10');
    expect(b0).toContain('непрочитанных 10');

    await page.getByRole('button', { name: /^Показать ещё/ }).click();
    await page.waitForTimeout(500);
    const second = await cardCount(page);
    const b1 = await pill(page).getAttribute('aria-label');
    expect(second, '«Показать ещё» добавила ровно 40').toBe(80);
    expect(b1, 'счётчик ветки после догрузки тот же — по полному списку').toContain('вложенных чатов 10');
    expect(b1).toContain('непрочитанных 10');
    write('list.jsonl', { scenario: 'list-1280', firstCards: first, afterMoreCards: second, pillBefore: b0, pillAfter: b1, statuses, consoleErrors: errors.length });
  } finally {
    await context.close();
  }
});

// ── 2. Окно карточек 360 ──────────────────────────────────────────────────────
test('список 360: первый кадр 40, «Показать ещё» +40, ветка 10/10', async ({ browser }) => {
  test.setTimeout(180_000);
  const { context, page } = await openProject(browser, 360);
  try {
    const first = await cardCount(page);
    const b0 = await pill(page).getAttribute('aria-label');
    expect(first).toBe(40);
    expect(b0).toContain('вложенных чатов 10');
    expect(b0).toContain('непрочитанных 10');
    const btn = page.getByRole('button', { name: /^Показать ещё/ });
    const box = await btn.boundingBox();
    expect(box, 'кнопка «Показать ещё» видна').toBeTruthy();
    expect(box!.height, 'тач-высота «Показать ещё» ≥40').toBeGreaterThanOrEqual(40);
    await btn.click();
    await page.waitForTimeout(500);
    expect(await cardCount(page)).toBe(80);
    expect(await pill(page).getAttribute('aria-label')).toContain('вложенных чатов 10');
    write('list.jsonl', { scenario: 'list-360', firstCards: first, afterMoreCards: 80, pillBefore: b0, showMoreHeight: box!.height });
  } finally {
    await context.close();
  }
});

// ── 3. Фильтры / сортировка / архив ───────────────────────────────────────────
test('фильтры, сортировка и архив не сломаны', async ({ browser }) => {
  test.setTimeout(180_000);
  // Поиск: карточки только с совпадением, окно не больше 40. Фильтр задаём тем же
  // персистом, что пишет сама панель (cc_chat_filters:{pid}): клик по триггеру в
  // тулбаре перекрыт ручкой перетаскивания острова, а проверяем мы список, не поповер.
  const ctx1 = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await setupAuth(ctx1, projectId);
  await ctx1.addInitScript((p) => {
    localStorage.setItem('cc_chat_filters:' + p, JSON.stringify({ groupBy: 'days', search: 'Рефакторинг' }));
  }, projectId);
  const p1 = await ctx1.newPage();
  await p1.goto(`${BASE_URL}/#/project/${projectId}`);
  await p1.waitForFunction(() => document.querySelectorAll('.cc-card-shadow').length > 0, undefined, { timeout: 60_000 });
  await p1.waitForTimeout(600);
  const matched = await p1.evaluate(() => {
    const cards = [...document.querySelectorAll('.cc-card-shadow')] as HTMLElement[];
    return { n: cards.length, titles: cards.slice(0, 5).map((c) => (c.innerText || '').split('\n')[0]) };
  });
  expect(matched.n, 'поиск вернул непустой список').toBeGreaterThan(0);
  expect(matched.n, 'поиск не выводит больше окна').toBeLessThanOrEqual(40);
  expect(matched.titles.every((t) => /Рефакторинг/i.test(t)), 'все карточки совпали с поиском').toBe(true);
  await ctx1.close();

  // Режим «без групп» + архив: тот же размер окна и пустой архив проекта.
  const ctx2 = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await setupAuth(ctx2, projectId);
  await ctx2.addInitScript((p) => {
    localStorage.setItem('cc_chat_filters:' + p, JSON.stringify({ groupBy: 'none' }));
  }, projectId);
  const p2 = await ctx2.newPage();
  await p2.goto(`${BASE_URL}/#/project/${projectId}`);
  await p2.waitForFunction(() => document.querySelectorAll('.cc-card-shadow').length > 0, undefined, { timeout: 60_000 });
  await p2.waitForTimeout(500);
  expect(await cardCount(p2), 'режим «без групп» держит окно 40').toBe(40);
  await ctx2.close();

  const ctx3 = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await setupAuth(ctx3, projectId);
  await ctx3.addInitScript((p) => {
    localStorage.setItem('cc_chat_filters:' + p, JSON.stringify({ groupBy: 'days', archivedOnly: true }));
  }, projectId);
  const p3 = await ctx3.newPage();
  await p3.goto(`${BASE_URL}/#/project/${projectId}`);
  await p3.waitForTimeout(2500);
  const archiveText = await p3.locator('body').innerText();
  expect(archiveText, 'архив проекта пуст — честный empty-state').toContain('Архивных чатов нет');
  await ctx3.close();
  write('list.jsonl', { scenario: 'filters', searchCards: matched.n, searchTitles: matched.titles, archive: 'Архивных чатов нет' });
});

// ── 4. Тяжёлый чат: окно первого кадра и ранняя страница ──────────────────────
test('тяжёлый чат 68 МиБ: первый кадр — окно 100, «Показать предыдущие» без скачка', async ({ browser }) => {
  test.setTimeout(300_000);
  const s = sessions.find((x) => x.claudeSessionId === HEAVY_CSID);
  expect(s, 'тяжёлый чат есть в списке').toBeTruthy();
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await setupAuth(context, projectId);
  const page = await context.newPage();
  const errors = collectConsoleErrors(page);
  const historyReplies: any[] = [];
  page.on('response', async (res) => {
    if (!res.url().includes('/history')) return;
    try { historyReplies.push({ url: res.url(), status: res.status(), body: await res.json() }); } catch { /* не тело */ }
  });
  const t0 = Date.now();
  await page.goto(`${BASE_URL}/#/project/${projectId}/chat/${s!.id}`);
  await page.waitForFunction(() => {
    const p = document.querySelector('[data-testid="chat-panel"]') as HTMLElement | null;
    return !!p && (p.innerText || '').length > 300;
  }, undefined, { timeout: 120_000 });
  const firstGoodMs = Date.now() - t0;
  await page.waitForTimeout(1200);
  const initial = historyReplies.find((r) => r.url.includes('after=-1') && r.url.includes('limit=100'));
  expect(initial, 'первый кадр запрошен оконно: after=-1&limit=100').toBeTruthy();
  const envelope = initial!.body;
  expect(envelope.messages.length, 'в первом кадре ровно 100 записей').toBe(100);
  expect(envelope.total, 'история больше кадра').toBeGreaterThan(100);
  expect(envelope.start, 'окно — хвост истории').toBe(envelope.total - 100);
  const domMsgs = await page.locator('.cc-msg').count();
  expect(domMsgs, 'DOM первого кадра ≤100 записей').toBeLessThanOrEqual(100);

  // Ранняя страница: локальные раскрытия до конца окна, затем серверный запрос.
  const control = page.getByRole('button', { name: /^Показать предыдущие/ });
  expect(await control.count(), 'контрол «Показать предыдущие» есть').toBeGreaterThan(0);
  const beforeEarlier = historyReplies.length;
  // Сначала раскрываем локальное окно до конца: кнопка с «(N)» — локальный шаг,
  // без скобок — серверный запрос.
  for (let i = 0; i < 6; i++) {
    if (await control.count() === 0) break;
    const label = (await control.first().innerText()) || '';
    if (!/\(\d+\)/.test(label)) break;
    await control.first().click().catch(() => {});
    await page.waitForTimeout(700);
  }
  // Замер и клик — ОДНИМ вызовом в странице: любой скролл приложения между ними не
  // попадёт в сравнение. Берём первую видимую карточку (верх окна ленты), запоминаем её
  // текст и положение, и сразу жмём «Показать предыдущие» из DOM (клик Playwright
  // предварительно прокручивает кнопку к верху — это не часть prepend).
  const anchor = await page.evaluate(() => {
    const panel = document.querySelector('[data-testid="chat-panel"]') as HTMLElement | null;
    const scroller = panel?.querySelector('[data-selection-scope="chat"]') as HTMLElement | null;
    if (!panel || !scroller) return null;
    const r = scroller.getBoundingClientRect();
    const visible = ([...document.querySelectorAll('.cc-msg')] as HTMLElement[])
      .filter((m) => { const b = m.getBoundingClientRect(); return b.bottom > r.top + 4 && b.top < r.bottom - 4; });
    if (!visible.length) return null;
    // Две карточки: у НИЗА видимой части (главный свидетель «не прыгнуло» — от неё до
    // окна несколько карточек, слияние на верхней границе её не касается) и в СЕРЕДИНЕ.
    const pick = (m: HTMLElement) => ({
      text: (m.innerText || '').replace(/\s+/g, ' ').slice(0, 200),
      top: m.getBoundingClientRect().top,
    });
    const anchors = [pick(visible[Math.max(0, visible.length - 2)]), pick(visible[Math.floor(visible.length / 2)])];
    const scrollTop = scroller.scrollTop;
    const scrollHeight = scroller.scrollHeight;
    const btn = [...document.querySelectorAll('button')].find(b => (b.innerText || '').trim() === 'Показать предыдущие');
    const label = (btn?.innerText || '').trim();
    const btnBottom = btn ? btn.getBoundingClientRect().bottom : null;
    const firstMsg = visible[0].getBoundingClientRect().top;
    btn?.click();
    return { anchors, scrollTop, scrollHeight, clicked: !!btn, label, btnBottom, firstMsg };
  });
  expect(anchor, 'в ленте есть видимые карточки').toBeTruthy();
  expect(anchor!.clicked, 'серверная кнопка «Показать предыдущие» нажата').toBe(true);
  await page.waitForTimeout(2000);
  const after = await page.evaluate((needles) => {
    const panel = document.querySelector('[data-testid="chat-panel"]') as HTMLElement | null;
    const scroller = panel?.querySelector('[data-selection-scope="chat"]') as HTMLElement | null;
    if (!panel || !scroller) return null;
    const all = [...document.querySelectorAll('.cc-msg')] as HTMLElement[];
    const tops = (needles as string[]).map((needle) => {
      const same = all.find((m) => ((m.innerText || '').replace(/\s+/g, ' ')).includes(needle));
      return same ? same.getBoundingClientRect().top : null;
    });
    const btn = [...document.querySelectorAll('button')].find(b => (b.innerText || '').trim().startsWith('Показать предыдущие'));
    const firstMsgEl = all.find((m) => { const b = m.getBoundingClientRect(); return b.bottom > scroller.getBoundingClientRect().top; });
    return {
      tops, scrollTop: scroller.scrollTop, scrollHeight: scroller.scrollHeight, msgs: all.length,
      label: (btn?.innerText || '').trim(),
      btnBottom: btn ? btn.getBoundingClientRect().bottom : null,
      firstMsg: firstMsgEl ? firstMsgEl.getBoundingClientRect().top : null,
    };
  }, anchor!.anchors.map(a => a.text));
  const jumps = anchor!.anchors.map((a, i) => after?.tops[i] == null ? -1 : Math.abs(after!.tops[i]! - a.top));
  const jump = jumps[0]; // главный свидетель — карточка у низа видимой части
  const earlier = historyReplies.slice(beforeEarlier).find((r) => r.url.includes('before='));
  expect(earlier, 'ранняя страница запрошена с before=').toBeTruthy();
  expect(earlier!.url, 'запрос несёт fp якоря').toContain('fp=');
  expect(earlier!.status, 'ранняя страница — 200').toBe(200);
  write('list.jsonl', {
    scenario: 'heavy-1080', chat: s!.name, firstGoodMs, domMsgs,
    initial: { start: envelope.start, total: envelope.total, count: envelope.messages.length, anchorFp: envelope.anchorFp, hasMore: envelope.hasMore },
    earlier: { url: earlier!.url.replace(BASE_URL, ''), status: earlier!.status, count: earlier!.body?.messages?.length, start: earlier!.body?.start, reset: earlier!.body?.reset, anchorIndex: earlier!.body?.anchorIndex },
    jumpsPx: jumps.map(j => Number(j.toFixed(1))),
    before: { tops: anchor!.anchors.map(a => Number(a.top.toFixed(1))), scrollTop: anchor!.scrollTop, scrollHeight: anchor!.scrollHeight, label: anchor!.label, btnBottom: anchor!.btnBottom, firstMsg: anchor!.firstMsg },
    after,
    consoleErrors: errors.length,
  });
  expect(after, 'карточки остались в DOM после prepend').toBeTruthy();
  expect(jumps.every(j => j >= 0), 'обе карточки-свидетеля найдены').toBe(true);
  expect(jump, `карточки у низа видимой части не прыгнули (сдвиг ${jump.toFixed(1)}px)`).toBeLessThanOrEqual(4);
  console.log(`W3QA heavy firstGood=${firstGoodMs}ms domMsgs=${domMsgs} initial=${envelope.start}..${envelope.total} earlier=${earlier!.status} jumps=[${jumps.map(j => j.toFixed(1)).join(', ')}] scroll=${anchor!.scrollTop}->${after!.scrollTop}`);
  await context.close();
});
