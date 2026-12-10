import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import { api, login, type Api } from './helpers';
import { execSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// Вера · QA-Р2 «Повторная проверка: шапка файла и навигация «Персоны/Ещё»» (задача db3654e9).
// Ветка feat/mobile-wave2 (HEAD d2908849). Один спек на все пункты (docs/operations/qa-stand.md):
// 1) шапка файла на 360/390 (дефект 98c35769); 2) шесть сценариев навигации «Ещё»/«Персоны»;
// 3) прокрутка панели с рельса и кромка строки refs (5 прогонов на 360).

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, '../../..');
const OUT = resolve(REPO, '.cc-attachments/qa-mobile-wave2-r2');
const PREFIX = 'qa-mob2r2-';

const W360 = { width: 360, height: 780 };
const W390 = { width: 390, height: 844 };
const D1440 = { width: 1440, height: 900 };
const LONG_FILE = 'qa-very-long-file-name-for-header-check-on-mobile-single-line-20261209-abcd.txt';
const FILES = Array.from({ length: 40 }, (_, i) => `qa-r2-file-${String(i + 1).padStart(2, '0')}.txt`);

const measurements: Record<string, unknown> = {};
const record = (key: string, value: unknown) => {
  measurements[key] = value;
  console.log(key, JSON.stringify(value));
};
const shot = async (page: Page, name: string) => {
  await page.screenshot({ path: resolve(OUT, `${name}.png`), fullPage: false });
  console.log(`SHOT ${name}`);
};

let request: APIRequestContext;
let token: string;
let client: Api;
let PID = '';
let CID = '';
let gitDir = '';

// Не serial: падение одного пункта не должно скрывать остальные (workers=1 в конфиге,
// поэтому порядок всё равно объявленный, а beforeAll — один на файл).

test.beforeAll(async ({ playwright, baseURL }) => {
  mkdirSync(OUT, { recursive: true });
  request = await playwright.request.newContext({ baseURL });
  token = await login(request);
  client = api(request, token);

  // Фикстура: git-репо с длинным файлом в корне и 40 файлами для длинного списка панели
  const stamp = Date.now();
  gitDir = `/tmp/${PREFIX}git-${stamp}`;
  mkdirSync(`${gitDir}/docs`, { recursive: true });
  mkdirSync(`${gitDir}/src`, { recursive: true });
  writeFileSync(`${gitDir}/${LONG_FILE}`, 'alpha\nbeta\ngamma delta\nepsilon\nzeta\n');
  writeFileSync(`${gitDir}/docs/notes.md`, '# notes\n');
  writeFileSync(`${gitDir}/src/main.ts`, 'export const app = 1;\n');
  for (const f of FILES) writeFileSync(`${gitDir}/${f}`, `line in ${f}\n`);
  execSync(`cd ${gitDir} && git init -b main -q && git config user.email qa@local && git config user.name qa && git add -A && git commit -qm "фикстура QA-Р2"`);

  const project = await client.post('/api/projects', {
    name: `${PREFIX}git-${stamp}`, rootPath: gitDir, createDirectory: false, enableGit: true,
  }) as any;
  PID = project.id;
  // Серверный git-инит дописывает .gitignore: коммитим, чтобы дерево осталось чистым
  execSync(`cd ${gitDir} && git add -A && git commit -qm "gitignore стенда" || true`);

  // Чат с референсами — для кромки строки refs
  const s = await client.post(`/api/projects/${PID}/sessions`, { name: `${PREFIX}чат-refs-${stamp}` }) as any;
  CID = s.id;
  for (const p of [`docs/notes.md`, 'README.md', 'src/main.ts']) {
    const cur = await client.get(`/api/chats/${CID}/context`) as any;
    await client.post(`/api/chats/${CID}/context/refs`, { kind: 'project-file', ref: { path: p }, revision: cur.revision });
  }
});

test.afterAll(async () => {
  try { await client.del(`/api/projects/${PID}/sessions/${CID}`); } catch { /* best-effort */ }
  try { await client.del(`/api/projects/${PID}`); } catch { /* best-effort */ }
  try { if (gitDir) rmSync(gitDir, { recursive: true, force: true }); } catch { /* best-effort */ }
  try { writeFileSync(resolve(OUT, 'measurements.json'), JSON.stringify(measurements, null, 2)); } catch { /* протокол не критерий */ }
  await request?.dispose();
});

// Вход в приложение — токеном из API-логина: инициализация его не сбрасывает, если он валиден.
// Если не подхватился — форма (docs/operations/qa-stand.md, rate-limit лечится повтором).
async function openApp(page: Page, hash: string, vp: { width: number; height: number }) {
  await page.setViewportSize(vp);
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']).catch(() => undefined);
  await page.addInitScript(t => { try { localStorage.setItem('cc_token', t as string); } catch { /* приватный режим */ } }, token);
  await page.goto(`/?qa=${Date.now()}/#${hash}`);
  await page.waitForTimeout(1500);
  // Форма входа видна — токен не подхватился: входим формой (rate-limit лечится повтором)
  for (let i = 0; i < 3; i++) {
    const u = page.getByPlaceholder('Имя пользователя');
    if (!await u.isVisible().catch(() => false)) break;
    await u.fill(process.env.E2E_USER || 'admin');
    await page.getByPlaceholder('Пароль').fill(process.env.E2E_PASS || '12345');
    await page.getByRole('button', { name: 'Войти' }).click();
    await page.waitForTimeout(2500);
    if (await u.isVisible().catch(() => false)) await page.waitForTimeout(21000); // 429 — ждём окно
  }
  await page.goto(`/?qa=${Date.now()}/#${hash}`);
  await page.waitForTimeout(1200);
  await dismissOverlays(page);
}

// Esc здесь НЕ жмём: на экране файла (CenterViewShell, useEscapeClose) он закрывает
// просмотр, и шапка исчезает ещё до замеров. Закрываем только оверлей знакомства.
async function dismissOverlays(page: Page) {
  for (const name of ['Позже', 'Пропустить']) {
    const b = page.getByRole('button', { name });
    if (await b.first().isVisible().catch(() => false)) await b.first().click().catch(() => undefined);
  }
  await page.waitForTimeout(300);
}

// ── П.1 Шапка файла на 360/390 (дефект 98c35769) ─────────────────────────────────────
async function fileHeader(page: Page, vp: { width: number; height: number }, tag: string) {
  await openApp(page, `/project/${PID}/file/${encodeURIComponent(LONG_FILE)}`, vp);
  const name = page.locator('[data-testid="file-name"]');
  await name.waitFor({ state: 'visible', timeout: 30000 });
  await page.waitForTimeout(900);

  const m = await page.evaluate(() => {
    const inner = document.querySelector('[data-testid="file-name"]') as HTMLElement | null;
    if (!inner) return null;
    const vis = (e: Element) => {
      const st = getComputedStyle(e);
      const r = e.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && st.visibility !== 'hidden' && st.display !== 'none' && Number(st.opacity) > 0;
    };
    // Все интерактивные элементы верхней полосы (y < 100): кнопки, ссылки, role=button
    const els = Array.from(document.querySelectorAll('button, a[href], [role="button"]')) as HTMLElement[];
    const header = els.filter(e => {
      const r = e.getBoundingClientRect();
      return r.y >= 0 && r.y < 100 && vis(e);
    }).map(e => {
      const b = e.getBoundingClientRect();
      return {
        label: (e.title || e.getAttribute('aria-label') || (e.textContent ?? '').trim()).slice(0, 40),
        x: Math.round(b.x * 10) / 10, y: Math.round(b.y * 10) / 10,
        w: Math.round(b.width * 10) / 10, h: Math.round(b.height * 10) / 10,
        right: Math.round((b.x + b.width) * 10) / 10,
      };
    }).sort((a, b) => a.x - b.x);
    const dotsEl = header.length ? els.find(e => {
      const r = e.getBoundingClientRect();
      return (e.title === 'Ещё') && r.y >= 0 && r.y < 100 && vis(e);
    }) : null;
    const dots = dotsEl ? (() => {
      const b = (dotsEl as HTMLElement).getBoundingClientRect();
      return { x: Math.round(b.x * 10) / 10, w: Math.round(b.width * 10) / 10, right: Math.round((b.x + b.width) * 10) / 10 };
    })() : null;
    const nb = inner.getBoundingClientRect();
    return {
      viewport: window.innerWidth,
      nameWidth: Math.round(nb.width * 10) / 10,
      header,
      maxRight: header.length ? Math.max(...header.map(b => b.right)) : 0,
      dots,
    };
  });
  record(`p1_header_${tag}`, m);
  await shot(page, `p1-file-header-${tag}`);

  expect(m, 'шапка файла отрисовалась').toBeTruthy();
  // «···» открывает меню
  const dots = page.locator('button[title="Ещё"]').first();
  await dots.click();
  await page.waitForTimeout(600);
  const menu = await page.evaluate(() => {
    const vis = (e: HTMLElement) => {
      const st = getComputedStyle(e);
      return e.getClientRects().length > 0 && st.visibility !== 'hidden' && st.display !== 'none' && Number(st.opacity) > 0;
    };
    const els = ([...document.querySelectorAll('[role="dialog"], [role="menu"]')] as HTMLElement[]).filter(vis);
    return { count: els.length, text: els.map(e => (e.textContent ?? '').trim().slice(0, 120)) };
  });
  record(`p1_dots_menu_${tag}`, menu);
  await shot(page, `p1-file-menu-${tag}`);
  if (menu.count > 0) {
    await page.keyboard.press('Escape');
    await page.waitForTimeout(500);
  }

  // Лупа нажимается и открывает поиск
  const searchToggle = page.locator('button[title="Поиск по файлу"]').first();
  await searchToggle.click();
  const search = page.locator('input[placeholder="Поиск по файлу"]');
  const searchOk = await search.waitFor({ state: 'visible', timeout: 5000 }).then(() => true).catch(() => false);
  record(`p1_search_${tag}`, { visible: searchOk });
  await shot(page, `p1-file-search-${tag}`);
  // Закрываем поиск повторным тапом по лупе (Esc закрыл бы весь просмотр файла)
  if (searchOk) { await searchToggle.click(); await page.waitForTimeout(400); }

  // «Скопировать путь» работает: буфер + тост
  await page.locator('button[title="Скопировать путь"]').first().click();
  await page.waitForTimeout(600);
  const clip = await page.evaluate(() => navigator.clipboard.readText().catch(() => ''));
  const toast = await page.getByText('Путь скопирован').first().isVisible().catch(() => false);
  record(`p1_copy_${tag}`, { clip, toast });
  await shot(page, `p1-file-copy-${tag}`);

  // Проверки — после сбора всех свидетельств, чтобы одно падение не съедало остальные
  expect(m!.maxRight, `max right ${m!.maxRight} ≤ ${vp.width} на ${tag}`).toBeLessThanOrEqual(vp.width);
  expect(m!.dots, '«···» есть в шапке').toBeTruthy();
  expect(m!.dots!.right, '«···» полностью в пределах экрана').toBeLessThanOrEqual(vp.width);
  expect(m!.dots!.w, '«···» не сжата до нуля').toBeGreaterThanOrEqual(32);
  expect(menu.count, '«···» открыла меню').toBeGreaterThan(0);
  expect(searchOk, 'лупа открыла поиск по файлу').toBe(true);
  expect(clip, 'в буфере полный путь файла').toBe(LONG_FILE);
  expect(toast, 'тост «Путь скопирован» показан').toBeTruthy();
}

test('1a · шапка файла на 360', async ({ page }) => {
  await fileHeader(page, W360, '360');
});

test('1b · шапка файла на 390', async ({ page }) => {
  await fileHeader(page, W390, '390');
});

// ── П.2 Навигация «Ещё»/«Персоны» — шесть сценариев, каждый отдельным тестом ──────────
async function hashIs(page: Page, hash: string) {
  await page.waitForFunction(h => location.hash === h, hash, { timeout: 15000 }).catch(() => undefined);
  return page.evaluate(() => location.hash);
}
const moreMenuVisible = (page: Page) => page.getByText('Каждый день', { exact: true }).first().isVisible().catch(() => false);

// Раздел хаба на десктопе: пилюля HubTabs (aria-label) либо меню «Разделы» в шапке
async function hubSection(page: Page, label: string) {
  const pill = page.locator(`button[aria-label="${label}"]`).first();
  if (await pill.isVisible().catch(() => false)) { await pill.click(); return; }
  await page.locator('button[title="Разделы"], button[aria-label="Разделы"]').first().click();
  await page.waitForTimeout(400);
  await page.getByRole('button', { name: label, exact: true }).first().click();
}

// Вход в «Заметки» как у человека: с хаба через «Ещё» (мобила) или пилюлю шапки.
// Прямой диплинк #/notes стартует с fallback «Чаты» до регистрации MF-remote, поэтому
// стартовый экран сценариев набираем кликами, а не адресом.
async function gotoNotes(page: Page, vp: { width: number; height: number }) {
  if (vp.width > 600) await hubSection(page, 'Заметки');
  else {
    await tapTab(page, 'Ещё');
    await page.getByRole('button', { name: 'Заметки', exact: true }).first().click();
  }
  await page.waitForTimeout(1200);
}
const tab = (page: Page, label: string) => page.locator('nav[aria-label="Разделы"]').getByRole('button', { name: label, exact: true });

async function tapTab(page: Page, label: string) {
  await tab(page, label).first().click();
  await page.waitForTimeout(1200);
}

function watchConsole(page: Page) {
  const errors: string[] = [];
  page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('pageerror', e => errors.push(`[pageerror] ${e.message}`));
  return errors;
}
// Сетевой шум стенда (ERR_NETWORK_CHANGED и т.п.) — не ошибка сценария: пишем его
// в протокол отдельно, а проверяем только ошибки приложения и pageerror.
const clean = (e: string[]) => e.filter(x => !/Failed to load resource|net::ERR_/.test(x));

test('2.1 · 360: Заметки → Чаты → таб «Ещё» возвращает прежний экран «Заметки»', async ({ page }) => {
  const errors = watchConsole(page);
  await openApp(page, '/chats', W360);
  await gotoNotes(page, W360);
  expect(await hashIs(page, '#/notes'), 'старт на «Заметках»').toBe('#/notes');
  await tapTab(page, 'Чаты');
  expect(await hashIs(page, '#/chats'), 'перешли в «Чаты»').toBe('#/chats');
  await tapTab(page, 'Ещё');
  const hash = await hashIs(page, '#/notes');
  const menu = await moreMenuVisible(page);
  record('p2_1_back_from_chats', { hash, menu });
  await shot(page, 'p2-1-back-to-notes-360');
  expect(hash, 'таб «Ещё» вернул на прежний экран «Заметки», а не меню').toBe('#/notes');
  expect(menu, 'меню «Ещё» не открылось').toBe(false);
  record('p2_1_console', errors);
  record('console_raw', errors);
  expect(clean(errors), 'ошибок консоли нет').toEqual([]);
});

test('2.2 · 360: из «Заметок» меню «Ещё» → «Персоны» открывает «Персоны»', async ({ page }) => {
  const errors = watchConsole(page);
  await openApp(page, '/chats', W360);
  await gotoNotes(page, W360);
  expect(await hashIs(page, '#/notes'), 'старт на «Заметках»').toBe('#/notes');
  await tapTab(page, 'Ещё'); // изнутри группы — меню «Ещё»
  expect(await hashIs(page, '#/more'), 'открылось меню «Ещё»').toBe('#/more');
  const personasRow = page.getByRole('button', { name: 'Персоны', exact: true }).first();
  await personasRow.click();
  await page.waitForTimeout(1200);
  const hash = await hashIs(page, '#/personas');
  const menu = await moreMenuVisible(page);
  record('p2_2_personas_from_notes', { hash, menu });
  await shot(page, 'p2-2-personas-from-notes-360');
  expect(hash, 'открылся раздел «Персоны», а не «Заметки»').toBe('#/personas');
  expect(menu, 'меню «Ещё» больше не показано').toBe(false);
  record('p2_2_console', errors);
  record('console_raw', errors);
  expect(clean(errors), 'ошибок консоли нет').toEqual([]);
});

test('2.3 · 360: из «Заметок» повторный тап по табу «Ещё» открывает меню «Ещё»', async ({ page }) => {
  const errors = watchConsole(page);
  await openApp(page, '/chats', W360);
  await gotoNotes(page, W360);
  expect(await hashIs(page, '#/notes'), 'старт на «Заметках»').toBe('#/notes');
  await tapTab(page, 'Ещё');
  const hash = await hashIs(page, '#/more');
  const menu = await moreMenuVisible(page);
  record('p2_3_repeat_more', { hash, menu });
  await shot(page, 'p2-3-repeat-more-360');
  expect(hash, 'открылся экран «Ещё»').toBe('#/more');
  expect(menu, 'виден экран «Ещё» с группами').toBe(true);
  record('p2_3_console', errors);
  record('console_raw', errors);
  expect(clean(errors), 'ошибок консоли нет').toEqual([]);
});

test('2.4 · 360: Заметки → Задачи → «Ещё» возвращает «Заметки» (память таба вне группы)', async ({ page }) => {
  const errors = watchConsole(page);
  await openApp(page, '/chats', W360);
  await gotoNotes(page, W360);
  expect(await hashIs(page, '#/notes'), 'старт на «Заметках»').toBe('#/notes');
  await tapTab(page, 'Задачи');
  expect(await hashIs(page, '#/calendar'), 'перешли в «Задачи»').toBe('#/calendar');
  await tapTab(page, 'Ещё');
  const hash = await hashIs(page, '#/notes');
  const menu = await moreMenuVisible(page);
  record('p2_4_back_from_tasks', { hash, menu });
  await shot(page, 'p2-4-back-to-notes-from-tasks-360');
  expect(hash, 'таб «Ещё» вернул на «Заметки»').toBe('#/notes');
  expect(menu, 'меню «Ещё» не открылось').toBe(false);
  record('p2_4_console', errors);
  record('console_raw', errors);
  expect(clean(errors), 'ошибок консоли нет').toEqual([]);
});

test('2.5 · 360: тап «Ещё» с «Главной» и со «Знаний» открывает меню', async ({ page }) => {
  const errors = watchConsole(page);
  await openApp(page, '/home', W360);
  expect(await hashIs(page, '#/home'), 'старт на «Главной»').toBe('#/home');
  await tapTab(page, 'Ещё');
  const hashHome = await hashIs(page, '#/more');
  const menuHome = await moreMenuVisible(page);
  await shot(page, 'p2-5-more-from-home-360');
  expect(hashHome, 'с «Главной» «Ещё» открывает меню').toBe('#/more');
  expect(menuHome, 'меню «Ещё» видно (с «Главной»)').toBe(true);

  await page.goto(`/?qa=${Date.now()}/#/knowledge`);
  await page.waitForTimeout(1500);
  await dismissOverlays(page);
  expect(await hashIs(page, '#/knowledge'), 'старт на «Знаниях»').toBe('#/knowledge');
  await tapTab(page, 'Ещё');
  const hashKnow = await hashIs(page, '#/more');
  const menuKnow = await moreMenuVisible(page);
  record('p2_5_more_from_home_knowledge', { home: { hashHome, menuHome }, knowledge: { hashKnow, menuKnow } });
  await shot(page, 'p2-5-more-from-knowledge-360');
  expect(hashKnow, 'со «Знаний» «Ещё» открывает меню').toBe('#/more');
  expect(menuKnow, 'меню «Ещё» видно (со «Знаний»)').toBe(true);
  record('p2_5_console', errors);
  record('console_raw', errors);
  expect(clean(errors), 'ошибок консоли нет').toEqual([]);
});

test('2.6 · 1440: Заметки → Персоны → Заметки (таба «Ещё» нет)', async ({ page }) => {
  const errors = watchConsole(page);
  await openApp(page, '/chats', D1440);
  await gotoNotes(page, D1440);
  expect(await hashIs(page, '#/notes'), 'старт на «Заметках»').toBe('#/notes');
  // Клик «Персоны» из «Заметок» открывает «Персоны»
  await hubSection(page, 'Персоны');
  await page.waitForTimeout(1200);
  const hash1 = await hashIs(page, '#/personas');
  record('p2_6_notes_to_personas', { hash: hash1 });
  await shot(page, 'p2-6-personas-1440');
  expect(hash1, 'клик «Персоны» из «Заметок» открыл «Персоны»').toBe('#/personas');
  // И обратно «Заметки»
  await hubSection(page, 'Заметки');
  await page.waitForTimeout(1200);
  const hash2 = await hashIs(page, '#/notes');
  record('p2_6_personas_to_notes', { hash: hash2 });
  await shot(page, 'p2-6-back-to-notes-1440');
  expect(hash2, '«Заметки» из «Персон» открыли «Заметки»').toBe('#/notes');
  record('p2_6_console', errors);
  record('console_raw', errors);
  expect(clean(errors), 'ошибок консоли нет').toEqual([]);
});

// ── П.3а Прокрутка панели с рельса: длинный список файлов доходит до конца ───────────
test('3.1 · 360: панель «Файлы» прокручивается до последнего элемента, кромка строки внутри экрана', async ({ page }) => {
  const errors = watchConsole(page);
  await openApp(page, `/project/${PID}`, W360);
  await page.locator('[aria-label="Панели"]').first().click();
  const panels = page.locator('[role="dialog"][aria-label="Панели проекта"]');
  await panels.waitFor({ state: 'visible', timeout: 15000 });
  await page.waitForTimeout(500);
  await panels.locator('button[aria-label="Файлы"]').first().click();
  const filesTitle = page.locator('[data-testid="files-sheet-title"]');
  await filesTitle.waitFor({ state: 'visible', timeout: 15000 });
  await page.waitForTimeout(900);

  // Снимок скроллеров шторки и попытка программной прокрутки каждого
  const probe = () => page.evaluate(() => {
    const dlg = Array.from(document.querySelectorAll('[role="dialog"]'))
      .find(d => d.querySelector('[data-testid="files-sheet-title"]')) as HTMLElement | undefined;
    if (!dlg) return null;
    const all = Array.from(dlg.querySelectorAll('*')) as HTMLElement[];
    const scrollers = all.map(el => {
      const st = getComputedStyle(el);
      return { el, oy: st.overflowY, sh: el.scrollHeight, ch: el.clientHeight, top: Math.round(el.scrollTop) };
    }).filter(x => x.oy !== 'visible' || x.sh > x.ch + 4)
      .map(x => ({ oy: x.oy, sh: x.sh, ch: x.ch, top: x.top, cls: String(x.el.className).slice(0, 40) }));
    let moved = false;
    for (const x of all) {
      const st = getComputedStyle(x);
      if (st.overflowY !== 'auto' && st.overflowY !== 'scroll') continue;
      const before = x.scrollTop;
      x.scrollTop = x.scrollHeight;
      if (x.scrollTop > before) moved = true;
    }
    const rows = all.filter(e => e.children.length === 0 && /^qa-r2-file-\d\d\.txt$/.test((e.textContent ?? '').trim())).length;
    const last = all.filter(e => e.children.length === 0 && (e.textContent ?? '').trim() === 'qa-very-long-file-name-for-header-check-on-mobile-single-line-20261209-abcd.txt').pop();
    const tb = document.querySelector('nav[aria-label="Разделы"]') as HTMLElement | null;
    const lb = last ? last.getBoundingClientRect() : null;
    const tbb = tb ? tb.getBoundingClientRect() : null;
    return {
      scrollers, moved, rows,
      last: lb ? { top: Math.round(lb.top * 10) / 10, bottom: Math.round(lb.bottom * 10) / 10, h: Math.round(lb.height * 10) / 10 } : null,
      tabbarTop: tbb ? Math.round(tbb.top * 10) / 10 : null,
      viewportH: window.innerHeight,
    };
  });
  const initial = await probe();
  // Жест пользователя: колесо над видимой строкой списка
  const row20 = await page.getByText('qa-r2-file-20.txt', { exact: true }).first().boundingBox().catch(() => null);
  if (row20) await page.mouse.move(row20.x + 40, row20.y + row20.height / 2);
  await page.mouse.wheel(0, 1500);
  await page.waitForTimeout(700);
  const afterWheel = await probe();
  record('p3_1_files_scroll', { initial, afterWheel });
  await shot(page, 'p3-1-files-scroll-360');
  // Полноэкранная шторка (fillHeight, шаг Р-2а) лежит поверх нижнего таббара, поэтому
  // критерий первой волны «кромка не уходит под таббар» устарел (дефект c47da6e4):
  // шторка перекрывает таббар — это не дефект прокрутки. Формулировка как в r3 2a/2b
  // (mobile-wave2-r3.qa.spec.ts): кромка последней строки внутри viewport, а точка
  // над таббаром перекрыта строкой списка, а не навигацией.
  const chrome = await page.evaluate(() => {
    const nav = document.querySelector('nav[aria-label="Разделы"]') as HTMLElement | null;
    const at = document.elementFromPoint(Math.round(window.innerWidth / 2), Math.round((nav?.getBoundingClientRect().top ?? 715) + 20));
    return at ? { tag: at.tagName, text: (at.textContent ?? '').trim().slice(0, 40) } : null;
  });
  record('p3_1_chrome', chrome);
  const scrolled = initial!.moved || afterWheel!.scrollers.some((s, i) => s.top !== initial!.scrollers[i]?.top);
  expect(initial, 'шторка «Файлы» открылась').toBeTruthy();
  expect(initial!.rows, 'в списке все 40 файлов (контент длиннее панели)').toBe(40);
  expect(scrolled, 'панель реально прокручивается (scrollTop сдвинулся)').toBe(true);
  expect(afterWheel!.last, 'последний файл списка найден').toBeTruthy();
  expect(afterWheel!.last!.bottom, `кромка последней строки ${afterWheel!.last!.bottom} внутри экрана ${W360.height}`).toBeLessThanOrEqual(W360.height);
  expect(afterWheel!.last!.top, 'последняя строка не уехала выше экрана').toBeGreaterThanOrEqual(0);
  expect(chrome?.tag, 'над таббаром лежит строка списка, а не перекрывающая навигация').not.toBe('NAV');
  record('p3_1_console', errors);
  record('console_raw', errors);
  expect(clean(errors), 'ошибок консоли нет').toEqual([]);
});

// ── П.3б Кромка строки refs: 5 прогонов на 360 ───────────────────────────────────────
test('3.2 · 360: кромка строки refs не открывает меню — 5 прогонов', async ({ page }) => {
  const errors = watchConsole(page);
  await openApp(page, `/project/${PID}/chat/${CID}`, W360);
  const host = page.locator('[data-context-row-host]');
  await host.waitFor({ state: 'visible', timeout: 20000 });
  await page.locator('[data-row-line="refs"]').first().waitFor({ state: 'visible', timeout: 10000 });
  await page.waitForTimeout(700);

  const runs: { at: { x: number; y: number }; opened: number; detail: unknown }[] = [];
  for (let i = 0; i < 5; i++) {
    const rect = await page.locator('[data-row-line="refs"]').first().boundingBox();
    expect(rect, 'строка refs измерена').toBeTruthy();
    const cx = rect!.x + rect!.width - 6;
    const cy = rect!.y + rect!.height - 1;
    await page.mouse.click(cx, cy);
    await page.waitForTimeout(700);
    const open = await page.evaluate(() => {
      const vis = (e: HTMLElement) => {
        const st = getComputedStyle(e);
        return e.getClientRects().length > 0 && st.visibility !== 'hidden' && st.display !== 'none' && Number(st.opacity) > 0;
      };
      const els = ([...document.querySelectorAll('[role="dialog"], [role="menu"]')] as HTMLElement[]).filter(vis);
      return { count: els.length, detail: els.map(e => ({ label: e.getAttribute('aria-label'), text: (e.textContent ?? '').trim().slice(0, 60) })) };
    });
    runs.push({ at: { x: Math.round(cx), y: Math.round(cy) }, opened: open.count, detail: open.detail });
    if (i === 0) await shot(page, 'p3-2-refs-edge-360');
    if (open.count > 0) {
      await page.keyboard.press('Escape').catch(() => undefined);
      await page.waitForTimeout(500);
    }
  }
  const opened = runs.filter(r => r.opened > 0).length;
  record('p3_2_refs_edge_runs', { runs, opened, verdict: opened === 0 ? 'стабильно: 0/5' : `флак: ${opened}/5` });
  record('p3_2_console', errors);
  expect(opened, `клик по кромке refs не открывает меню (открылось ${opened}/5)`).toBe(0);
  record('console_raw', errors);
  expect(clean(errors), 'ошибок консоли нет').toEqual([]);
});
