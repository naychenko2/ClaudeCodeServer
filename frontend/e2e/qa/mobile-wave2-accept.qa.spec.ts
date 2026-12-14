import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import { api, login, type Api } from './helpers';
import { execSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// Вера · QA-Р «Приёмка второй волны мобильного UI: 360, 390 и 1440» (задача 01cdedd6).
// Один спек на все пункты приёмки (docs/operations/qa-stand.md): 1 панель рельса,
// 2 строка контекста, 3 тап-зоны, 4 шапка файла, 5 обзор проекта, 6 список чатов
// (перелив статуса через ход на мок-движке audit-mock-engine.mjs :18111),
// 7 список задач, 8 шторка «Файлы», 9 меню профиля, 10 ветки и «Где», 11 регрессия 1440.
// Все числа складываются в measurements.json, скриншоты — в OUT.

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, '../../..');
const OUT = resolve(REPO, '.cc-attachments/qa-mobile-wave2');
const PREFIX = 'qa-mob2-';

const W360 = { width: 360, height: 780 };
const W390 = { width: 390, height: 844 };
const D1440 = { width: 1440, height: 900 };

const MOCK = 'http://127.0.0.1:18111';
const LONG_BRANCH = 'qa-mob2/very-long-branch-name-for-ellipsis-check-in-context-row-20261209';
const LONG_FILE = 'qa-very-long-file-name-for-header-check-on-mobile-single-line-20261209-abcd.txt';
const OBJ_FILE = 'docs/notes.md';

const measurements: Record<string, unknown> = {};
const record = (key: string, value: unknown) => { measurements[key] = value; console.log(key, JSON.stringify(value)); };
const shot = async (page: Page, name: string) => {
  await page.screenshot({ path: resolve(OUT, `${name}.png`), fullPage: false });
  console.log(`SHOT ${name}`);
};

const boxOf = (b: { x: number; y: number; width: number; height: number } | null) =>
  b ? { x: Math.round(b.x * 10) / 10, y: Math.round(b.y * 10) / 10, w: Math.round(b.width * 10) / 10, h: Math.round(b.height * 10) / 10 } : null;

const overlap = (a: { x: number; y: number; width: number; height: number }, b: { x: number; y: number; width: number; height: number }) =>
  Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x)) * Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y));

let request: APIRequestContext;
let token: string;
let client: Api;
let PID = '';
let CID = '';
let CID2 = '';
let CID3 = '';
let CIDP = '';
let CIDP2 = '';
let gitDir = '';
let rootPath = '';

test.describe.configure({ mode: 'serial' });

test.beforeAll(async ({ playwright, baseURL }) => {
  mkdirSync(OUT, { recursive: true });
  request = await playwright.request.newContext({ baseURL });
  token = await login(request);
  client = api(request, token);

  // Git-фикстура: репо с чистым деревом, длинным файлом и длинной веткой (не checkout)
  const stamp = Date.now();
  gitDir = `/tmp/${PREFIX}git-${stamp}`;
  rootPath = gitDir;
  execSync(`mkdir -p ${gitDir}/docs && cd ${gitDir} && git init -b main -q`);
  execSync(`cd ${gitDir} && git config user.email qa@local && git config user.name qa`);
  execSync(`mkdir -p ${gitDir}/src && echo app > ${gitDir}/src/main.ts`);
  execSync(`mkdir -p ${gitDir}/qa-mob2 && touch ${gitDir}/qa-mob2/.gitkeep`);
  execSync(`echo notes > ${gitDir}/${OBJ_FILE}`);
  execSync(`echo long > ${gitDir}/${LONG_FILE}`);
  execSync(`cd ${gitDir} && git add -A && git commit -qm "фикстура приёмки"`);

  const project = await client.post('/api/projects', {
    name: `${PREFIX}git-${stamp}`, rootPath, createDirectory: false, enableGit: true,
  }) as any;
  PID = project.id;

  // Серверный git-инит дописывает .gitignore: коммичу его, чтобы дерево осталось чистым,
  // а чтобы счётчик публикации не рисовался (bare-форма чипа ветки) — пушу обе ветки
  // в локальный bare-remote, как «всё отправлено»
  execSync(`cd ${gitDir} && git add -A && git commit -qm "gitignore стенда" || true`);
  execSync(`cd ${gitDir} && git branch ${JSON.stringify(LONG_BRANCH)}`);
  execSync(`mkdir -p ${gitDir}-origin && cd ${gitDir}-origin && git init -q --bare`);
  execSync(`cd ${gitDir} && git remote add origin ${gitDir}-origin && git push -q -u origin main`);
  execSync(`cd ${gitDir} && git push -q origin ${JSON.stringify(LONG_BRANCH)}`);

  const s1 = await client.post(`/api/projects/${PID}/sessions`, { name: `${PREFIX}чат-контекст-${stamp}`, model: 'aud-opus' }) as any;
  CID = s1.id;
  const s2 = await client.post(`/api/projects/${PID}/sessions`, { name: `${PREFIX}чат-хода-${stamp}`, model: 'aud-opus' }) as any;
  CID2 = s2.id;
  const s3 = await client.post(`/api/projects/${PID}/sessions`, { name: `${PREFIX}чат-третий-${stamp}` }) as any;
  CID3 = s3.id;
  // Личный чат для перелива статуса в хабе «Чаты» (ChatCard полный список) и второй — для пары строк
  const pc = await client.post('/api/chats', { name: `${PREFIX}чат-хода-личный`, model: 'aud-opus' }) as any;
  CIDP = pc.id ?? pc.Id;
  const pc2 = await client.post('/api/chats', { name: `${PREFIX}чат-второй-личный` }) as any;
  CIDP2 = pc2.id ?? pc2.Id;
  await client.post(`/api/projects/${PID}/sessions`, { name: `${PREFIX}чат-третий-${stamp}` });

  // Объект — нить картинки (только медиа-виды могут быть primary; image описывает и «Чем»),
  // референсы — файлы проекта (+3 refs, чтобы в строке был «+N»)
  const th = await client.post(`/api/projects/${PID}/image-editor/sessions/${CID}/threads`, { draftFolder: 'qa-mob2' }) as any;
  console.log('THREAD', JSON.stringify(th));
  const threadId = th?.threads?.[0]?.id ?? th?.focus;
  const ctx = await client.get(`/api/chats/${CID}/context`) as any;
  await client.put(`/api/chats/${CID}/context/primary`, {
    kind: 'image', ref: { threadId }, revision: ctx.revision,
  });
  // Референсы (+3) — в отдельный чат CID3, чтобы главная строка п.2 осталась без refs-строки;
  // primary в CID3 нужен для проверки крестика (п.3)
  const th3 = await client.post(`/api/projects/${PID}/image-editor/sessions/${CID3}/threads`, { draftFolder: 'qa-mob2' }) as any;
  const ctx3 = await client.get(`/api/chats/${CID3}/context`) as any;
  await client.put(`/api/chats/${CID3}/context/primary`, { kind: 'image', ref: { threadId: th3?.threads?.[0]?.id ?? th3?.focus }, revision: ctx3.revision });
  for (const p of [OBJ_FILE, 'README.md', 'src/main.ts']) {
    const cur = await client.get(`/api/chats/${CID3}/context`) as any;
    await client.post(`/api/chats/${CID3}/context/refs`, { kind: 'project-file', ref: { path: p }, revision: cur.revision });
  }

  // Личные задачи для хаба: простая и с дедлайном (чип)
  await client.post('/api/tasks', { title: `${PREFIX}задача-простая` });
  await client.post('/api/tasks', { title: `${PREFIX}задача-с-дедлайном`, dueDate: '2026-12-10', dueTime: '12:00' });
});

test.afterAll(async () => {
  try {
    await fetch(`${MOCK}/mock/release`, { method: 'POST' }).catch(() => undefined);
  } catch { /* мок может быть не запущен */ }
  for (const [method, url] of [
    ['del', `/api/projects/${PID}/sessions/${CID}`],
    ['del', `/api/projects/${PID}/sessions/${CID2}`],
    ['del', `/api/projects/${PID}/sessions/${CID3}`],
    ['del', `/api/chats/${CIDP}`],
    ['del', `/api/chats/${CIDP2}`],
    ['del', `/api/projects/${PID}`],
  ] as const) {
    try { await (client as any)[method](url); } catch { /* best-effort */ }
  }
  try {
    const tasks = await client.get('/api/tasks?limit=200') as Array<{ id: string; title: string }>;
    for (const t of tasks.filter(t => t.title.startsWith(PREFIX))) await client.del(`/api/tasks/${t.id}`);
  } catch { /* best-effort */ }
  try { if (gitDir) rmSync(gitDir, { recursive: true, force: true }); } catch { /* best-effort */ }
  try { writeFileSync(resolve(OUT, 'measurements.json'), JSON.stringify(measurements, null, 2)); } catch { /* протокол не критерий */ }
  await request?.dispose();
});

async function openApp(page: Page, hash: string, vp: { width: number; height: number }, theme: 'light' | 'dark' = 'light') {
  await page.setViewportSize(vp);
  await page.addInitScript(t => localStorage.setItem('cc_token', t as string), token);
  await page.addInitScript(t => localStorage.setItem('theme-mode', t as string), theme);
  // Сеть песочницы нестабильна (ERR_NETWORK_CHANGED): динамический импорт собственных
  // чанков приложения может падать («Failed to fetch dynamically imported module»),
  // и приложение не стартует вовсе — #root пуст, дальнейшие клики висят до потолка
  // теста. Ждём монтирование React и при неудаче переходим заново (до 3 попыток).
  for (let attempt = 1; attempt <= 3; attempt++) {
    await page.goto(`/?qa=${Date.now()}/#${hash}`);
    const booted = await page.waitForFunction(
      () => (document.getElementById('root')?.childElementCount ?? 0) > 0,
      undefined, { timeout: 20_000 },
    ).then(() => true).catch(() => false);
    if (booted) break;
  }
  await page.waitForTimeout(2500);
}

// Закрыть системные тосты (перекрывают углы)
async function closeToasts(page: Page) {
  for (const b of await page.getByRole('button', { name: 'Закрыть' }).all()) {
    try { await b.click({ timeout: 500 }); } catch { /* уже закрыт */ }
  }
}

const TABBAR = 'nav[aria-label="Разделы"]';

async function tabbarTop(page: Page): Promise<number | null> {
  const b = await page.locator(TABBAR).boundingBox().catch(() => null);
  return b ? b.y : null;
}

// ── П.1 Панель рельса: почти весь экран ──────────────────────────────────────────────
async function measureRailPanel(page: Page, vp: { width: number; height: number }, tag: string) {
  await openApp(page, `/project/${PID}`, vp);
  await closeToasts(page);
  // Шторка панелей из шапки проекта
  await page.locator('[aria-label="Панели"]').first().click();
  const sheet = page.locator('[role="dialog"][aria-label="Панели проекта"]');
  await sheet.waitFor({ state: 'visible', timeout: 15000 });
  await page.waitForTimeout(600);
  const sRect = await sheet.boundingBox();
  const tb = await tabbarTop(page);
  const sContent = await sheet.locator('.cc-sheet-content').evaluate(el => ({
    scrollHeight: el.scrollHeight, clientHeight: el.clientHeight,
  })).catch(() => null);
  record(`p1_${tag}_sheet`, {
    box: boxOf(sRect), viewport: vp, tabbarTop: tb,
    ratio: sRect ? Math.round((sRect.height / vp.height) * 1000) / 10 : null,
    contentScroll: sContent, bottomUnderTabbar: !!(sRect && tb && sRect.y + sRect.height > tb + 1),
  });
  await shot(page, `p1-panels-sheet-${tag}`);
  // Панель «Файлы» из рельса
  await sheet.locator('button[aria-label="Файлы"]').first().click();
  // Актуальный DOM (дефект 2c8cf6c9 — устаревший якорь files-sheet-title):
  // заголовок панели рисует ОБЩАЯ шапка шторки (MobileSheet h2 в
  // [data-testid="sheet-header"]); files-sheet-title в теле живёт только когда
  // панель НЕ внутри шторки (мобильный сайдбар). Панель открывается в том же
  // диалоге «Панели проекта» — меряем его.
  const filesHeader = sheet.locator('[data-testid="sheet-header"] h2');
  await expect(filesHeader, 'панель «Файлы» не открылась в шторке').toHaveText('Файлы', { timeout: 15000 });
  await page.waitForTimeout(600);
  const fRect = await sheet.boundingBox();
  const fContent = await sheet.locator('.cc-sheet-content').evaluate(el => ({
    scrollHeight: el.scrollHeight, clientHeight: el.clientHeight,
    canScroll: el.scrollHeight > el.clientHeight,
  })).catch(() => null);
  const tb2 = await tabbarTop(page);
  record(`p1_${tag}_files`, {
    box: boxOf(fRect), ratio: fRect ? Math.round((fRect.height / vp.height) * 1000) / 10 : null,
    content: fContent, tabbarTop: tb2,
    bottomUnderTabbar: !!(fRect && tb2 && fRect.y + fRect.height > tb2 + 1),
  });
  await shot(page, `p1-files-panel-${tag}`);
}

test('1 · панель рельса ≥85% на 360 и 390', async ({ page }) => {
  await measureRailPanel(page, W360, '360');
  await measureRailPanel(page, W390, '390');
});

// ── П.2 Строка контекста — одна строка на 360 ────────────────────────────────────────
test('2 · строка контекста: одна строка, чипы на 360', async ({ page }) => {
  await execSync(`git -C ${gitDir} checkout -q ${JSON.stringify(LONG_BRANCH)}`);
  await openApp(page, `/project/${PID}/chat/${CID}`, W360);
  await closeToasts(page);
  const host = page.locator('[data-context-row-host]');
  await host.waitFor({ state: 'visible', timeout: 20000 });
  await page.locator('[data-chip-answer]').waitFor({ state: 'visible', timeout: 8000 }).catch(() => record('p2_answer_chip', 'чип модели не появился за 8с'));
  const dirty = execSync(`git -C ${gitDir} status --porcelain`).toString().trim();
  record('p2_git_dirty', dirty || 'чисто');
  await page.waitForTimeout(600);
  const m = await host.evaluate(() => {
    const host = document.querySelector('[data-context-row-host]') as HTMLElement;
    const hr = host.getBoundingClientRect();
    const mains = host.querySelectorAll('[data-row-line="main"]');
    const refs = host.querySelector('[data-row-line="refs"]');
    const git = host.querySelector('[data-chip="git"]');
    const bare = host.querySelector('[data-git-bare]');
    const label = host.querySelector('[data-chip-label]');
    const more = host.querySelector('[data-chip="more"]');
    const answer = host.querySelector('[data-chip-answer]');
    const exec = host.querySelector('[data-chip="exec"]');
    const kinds = Array.from(host.querySelectorAll('[data-chip]')).map(c => c.getAttribute('data-chip'));
    const box = (e: Element | null) => {
      if (!e) return null;
      const b = (e as HTMLElement).getBoundingClientRect();
      return { x: Math.round(b.x * 10) / 10, y: Math.round(b.y * 10) / 10, w: Math.round(b.width * 10) / 10, h: Math.round(b.height * 10) / 10 };
    };
    const spans = bare ? Array.from(bare.querySelectorAll('span')) as HTMLElement[] : [];
    const gitName = spans.length ? spans[spans.length - 1] : null;
    return {
      hostH: Math.round(hr.height * 10) / 10,
      mainCount: mains.length,
      hasRefs: !!refs,
      chips: kinds,
      git: box(git),
      bare: !!bare,
      gitText: git ? git.textContent : null,
      gitNameEllipsis: gitName ? { sw: gitName.scrollWidth, cw: gitName.clientWidth } : null,
      primaryLabel: label ? label.textContent : null,
      labelEllipsis: label ? { sw: (label as HTMLElement).scrollWidth, cw: (label as HTMLElement).clientWidth } : null,
      moreText: more ? more.textContent : null,
      answerLabel: answer ? answer.getAttribute('aria-label') : null,
      answer: box(answer),
      execTitle: exec ? exec.getAttribute('title') : null,
      exec: box(exec),
    };
  });
  record('p2_context_row_360', m);
  await shot(page, 'p2-context-row-360');
  expect(m.mainCount, 'главная строка ровно одна').toBe(1);
  expect(m.hostH, 'высота хоста ≤48').toBeLessThanOrEqual(48.1);
  expect(m.bare, 'чип ветки в чистой форме (значок + слово «ветка»)').toBeTruthy();
  expect(m.gitText ?? '', 'слово «ветка» на месте').toContain('ветка');
  expect(m.gitNameEllipsis && m.gitNameEllipsis.sw > m.gitNameEllipsis.cw, 'имя ветки сжато многоточием').toBeTruthy();
  if (m.exec && m.labelEllipsis) {
    expect(m.labelEllipsis.sw <= m.labelEllipsis.cw + 1, 'подпись объекта не обрезана при «Чем»').toBeTruthy();
  }
});

test('3 · тап-зоны «+N» и крестика ≥36; кромка refs не открывает меню', async ({ page }) => {
  await openApp(page, `/project/${PID}/chat/${CID3}`, W360);
  await closeToasts(page);
  const host = page.locator('[data-context-row-host]');
  await host.waitFor({ state: 'visible', timeout: 20000 });
  await page.locator('[data-chip-x]').first().waitFor({ state: 'visible', timeout: 8000 }).catch(() => undefined);
  await page.waitForTimeout(600);
  const rects = await host.evaluate(el => {
    const r = (sel: string) => {
      const e = el.querySelector(sel) as HTMLElement | null;
      if (!e) return null;
      const b = e.getBoundingClientRect();
      // Фактическая тап-цель: ближайший интерактивный предок, если сам элемент меньше 36
      let t: HTMLElement = e;
      while (t && t.getBoundingClientRect().width < 36 && t.parentElement && t.parentElement !== el) t = t.parentElement;
      const tb = t.getBoundingClientRect();
      return { visual: { w: Math.round(b.width * 10) / 10, h: Math.round(b.height * 10) / 10 }, hit: { w: Math.round(tb.width * 10) / 10, h: Math.round(tb.height * 10) / 10 }, rect: b.toJSON() as any };
    };
    const refs = el.querySelector('[data-row-line="refs"]');
    const main = el.querySelector('[data-row-line="main"]');
    return {
      more: r('[data-chip="more"]'),
      x: r('[data-chip-x]'),
      refsRect: refs ? refs.getBoundingClientRect().toJSON() as any : null,
      mainRect: main ? main.getBoundingClientRect().toJSON() as any : null,
    };
  });
  record('p3_tap_zones_360', rects);
  expect(rects.more, 'чип «+N» найден').toBeTruthy();
  expect(rects.more!.hit.w, '«+N» hit-ширина ≥36').toBeGreaterThanOrEqual(36);
  expect(rects.more!.hit.h, '«+N» hit-высота ≥36').toBeGreaterThanOrEqual(36);
  if (rects.x) {
    expect(rects.x.hit.w, 'крестик hit-ширина ≥36').toBeGreaterThanOrEqual(36);
    expect(rects.x.hit.h, 'крестик hit-высота ≥36').toBeGreaterThanOrEqual(36);
  }
  if (rects.refsRect && rects.mainRect) {
    const ov = overlap(rects.refsRect, rects.mainRect);
    record('p3_refs_main_overlap', { overlap: Math.round(ov * 10) / 10 });
    // Клик по правой нижней кромке refs (свободное место строки, не чип): меню открыться не должно
    const cx = rects.refsRect.x + rects.refsRect.width - 6;
    const cy = rects.refsRect.y + rects.refsRect.height - 1;
    await page.mouse.click(cx, cy);
    await page.waitForTimeout(700);
    const openMenu = await page.evaluate(() => {
      const vis = (e: HTMLElement) => {
        const st = getComputedStyle(e);
        return e.getClientRects().length > 0 && st.visibility !== 'hidden' && st.display !== 'none' && Number(st.opacity) > 0;
      };
      const els = ([...document.querySelectorAll('[role="dialog"], [role="menu"]')] as HTMLElement[]).filter(vis);
      return {
        count: els.length,
        detail: els.map(e => ({ label: e.getAttribute('aria-label'), testid: e.getAttribute('data-testid'), text: (e.textContent ?? '').trim().slice(0, 80) })),
      };
    });
    record('p3_edge_click_open_menus', { at: { x: Math.round(cx), y: Math.round(cy) }, ...openMenu });
    expect(openMenu.count, `клик по кромке refs не открыл меню (открылось: ${JSON.stringify(openMenu.detail)})`).toBe(0);
  }
  await shot(page, 'p3-tap-zones-360');
});

// ── П.4 Шапка экрана файла: одна строка, кнопки не перекрываются ─────────────────────
async function fileHeader(page: Page, vp: { width: number; height: number }, tag: string) {
  await openApp(page, `/project/${PID}/file/${encodeURIComponent(LONG_FILE)}`, vp);
  await closeToasts(page);
  const name = page.locator('[data-testid="file-name"]');
  await name.waitFor({ state: 'visible', timeout: 30000 });
  await page.waitForTimeout(800);
  const m = await page.evaluate(() => {
    const inner = document.querySelector('[data-testid="file-name"]') as HTMLElement;
    if (!inner) return null;
    const nb = inner.getBoundingClientRect();
    // Полный состав кнопок шапки: всё с title/aria-label в верхней полосе (y<70)
    const hdrButtons = Array.from(document.querySelectorAll('button[title], button[aria-label]'))
      .map(e => e as HTMLElement)
      .filter(e => {
        const b = e.getBoundingClientRect();
        return b.y >= 0 && b.y < 70 && b.width > 0;
      })
      .map(e => {
        const b = e.getBoundingClientRect();
        return { label: (e.title || e.getAttribute('aria-label') || '').slice(0, 30), x: Math.round(b.x * 10) / 10, y: Math.round(b.y * 10) / 10, w: Math.round(b.width * 10) / 10, h: Math.round(b.height * 10) / 10, right: Math.round((b.x + b.width) * 10) / 10 };
      })
      .sort((a, b) => a.x - b.x);
    // span-многоточие внутри имени
    const spans = Array.from(inner.querySelectorAll('span')).map(sp => sp as HTMLElement);
    const ellSpan = spans.find(sp => getComputedStyle(sp).textOverflow === 'ellipsis');
    const ell = ellSpan ? { sw: ellSpan.scrollWidth, cw: ellSpan.clientWidth, overflow: getComputedStyle(ellSpan).textOverflow } : null;
    return {
      nameBox: { w: Math.round(nb.width * 10) / 10, h: Math.round(nb.height * 10) / 10 },
      ell, hdrButtons,
      headerButtonsRight: hdrButtons.length ? Math.max(...hdrButtons.map(b => b.right)) : 0,
    };
  });
  record(`p4_file_header_${tag}`, m);
  await shot(page, `p4-file-header-${tag}`);
  expect(m, 'шапка файла отрисовалась').toBeTruthy();
  expect(m!.nameBox.w, 'имя файла ≥96 px').toBeGreaterThanOrEqual(96);
  expect(m!.ell, 'имя с многоточием (span с ellipsis)').toBeTruthy();
  expect(m!.ell!.sw > m!.ell!.cw, 'многоточие реально работает (scrollWidth > clientWidth)').toBeTruthy();
  // Кнопки лупа/копия/главное не упираются в край экрана (дефект волны — запись без фейла,
  // числа для карточки дефекта)
  const over = (m!.hdrButtons || []).filter(b => b.right > vp.width + 1);
  record(`p4_over_edge_${tag}`, over);
}

test('4 · шапка файла на 360 и 390', async ({ page }) => {
  await fileHeader(page, { width: 360, height: 780 }, '360');
  await fileHeader(page, { width: 390, height: 844 }, '390');
});

// ── П.5 Секции проекта (E п.5: «Чаты · Фичи · Задачи · Команда», «Обзор» удалён) ────
// Приведён к новой навигации (хвост уборки E): старый тест мерил порядок секций
// «Недавние чаты»/«Панели проекта» и карточки «выше таббара» — этих сущностей
// в новой раскладке нет. Проверки: ветка в шапке, состав вкладок-секций,
// карточка знакомства — ПЕРВАЯ в потоке чатов (слот intro ProjectChatsSegment)
// и её нет в остальных секциях
test('5 · секция «Чаты»: ветка в шапке, карточка знакомства — первая в потоке', async ({ page }) => {
  await openApp(page, `/project/${PID}`, W360);
  await closeToasts(page);
  await page.waitForTimeout(1500);
  const m = await page.evaluate(() => {
    const header = document.querySelector('[data-testid="mobile-header"]');
    const headerBranch = header ? header.textContent.includes('qa-mob2') || header.textContent.includes('main') : false;
    const introBtn = document.querySelector('[data-testid="intro-primary"], [data-testid="intro-variant"], [data-testid="intro-quick"]') as HTMLElement | null;
    // Вкладки-секции взрослого мобила (InlineSegmented tabs, М3)
    const tablist = document.querySelector('[role="tablist"][aria-label="Разделы проекта"]');
    const tabs = tablist
      ? Array.from(tablist.querySelectorAll('[role="tab"]')).map(t => (t.textContent || '').trim())
      : [];
    // Поток чатов: intro-слот — первый элемент (ProjectChatsSegment, E Q1=А)
    const scroll = document.querySelector('[data-testid="segment-chats-scroll"]');
    const firstChild = scroll ? scroll.firstElementChild : null;
    const firstIsIntro = !!(firstChild && firstChild.querySelector('[data-testid^="intro-"]'));
    return { headerBranch, tabs, introVisible: !!introBtn, firstIsIntro };
  });
  record('p5_chats_360', m);
  await shot(page, 'p5-chats-360');
  expect(m.headerBranch, 'в шапке проекта видна текущая ветка (имя ветки в шапке)').toBeTruthy();
  // Новая навигация: четыре секции вместо прежнего набора с «Обзором»
  expect(m.tabs, 'состав вкладок-секций').toEqual(['Чаты', 'Фичи', 'Задачи', 'Команда']);
  expect(m.introVisible, 'карточка знакомства показана в секции «Чаты»').toBeTruthy();
  expect(m.firstIsIntro, 'карточка знакомства — первый блок потока чатов').toBeTruthy();
  // В остальных секциях карточек знакомства нет
  for (const seg of ['Фичи', 'Задачи', 'Команда']) {
    await page.getByRole('tab', { name: seg, exact: true }).click();
    await page.waitForTimeout(1200);
    const introCount = await page.locator('[data-testid^="intro-"]').count();
    record(`p5_section_${seg}`, { introCount });
    expect(introCount, `в секции «${seg}» нет карточек знакомства`).toBe(0);
    await shot(page, `p5-section-${seg}-360`);
  }
});

// ── П.6 Список чатов: разделители, перелив статуса в обеих темах ─────────────────────
test('6 · список чатов: линии, высоты, перелив статуса (hold мока)', async ({ page }) => {
  // Ход на мок-движке в ЛИЧНОМ чате: держим «идущим», статусы смотрим в хабе «Чаты»
  await fetch(`${MOCK}/mock/hold`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ on: true }) });
  await openApp(page, `/chats/${CIDP}`, W360);
  await closeToasts(page);
  const composer = page.getByPlaceholder(/Написать/).first();
  await composer.click();
  await composer.fill('перечисли файлы проекта');
  await page.locator('[data-composer-send]').click();
  await page.waitForTimeout(6000);
  const running = await page.locator('button[title="Остановить"]').count();
  record('p6_turn_started', { runningButton: running });
  expect(running, 'ход запущен (кнопка «Остановить» видна)').toBeGreaterThan(0);

  const listStates: Record<string, unknown> = {};
  for (const [tag, vp, theme] of [['360-light', W360, 'light'], ['360-dark', W360, 'dark'], ['1440-light', D1440, 'light'], ['1440-dark', D1440, 'dark']] as const) {
    // Хаб «Чаты» на всех ширинах — полный ChatCard-список с переливом.
    // #/chats восстанавливает последний чат из снимка — возвращаемся к списку таббаром
    await openApp(page, `/chats`, vp, theme);
    await page.waitForTimeout(1500);
    if (await page.locator('[data-testid="chat-panel"]').isVisible().catch(() => false)) {
      const back = page.locator('button[title="Назад к списку"]').first();
      if (await back.count()) await back.click().catch(() => undefined);
      await page.waitForTimeout(1500);
    }
    await page.waitForTimeout(1500);
    await shot(page, `p6-list-${tag}`);
    const row = page.locator('button:visible, [role="button"]:visible').filter({ hasText: 'чат-хода' }).first();
    await row.waitFor({ state: 'visible', timeout: 15000 });
    const data = await row.evaluate(el => {
      const self = el as HTMLElement;
      const selfCn = typeof self.className === 'string' ? self.className : '';
      let card: HTMLElement | null = (selfCn.includes('cc-card-shadow') || selfCn.includes('cc-tint')) ? self : null;
      if (!card) card = self.querySelector('[class*="cc-card-shadow"], [class*="cc-tint"]') as HTMLElement | null;
      if (!card) {
        let cur: HTMLElement | null = self.parentElement;
        while (cur && cur !== document.body) {
          const cn = typeof cur.className === 'string' ? cur.className : '';
          if (cn.includes('cc-card-shadow') || cn.includes('cc-tint')) { card = cur; break; }
          cur = cur.parentElement;
        }
      }
      const elc = card ?? self;
      const st = getComputedStyle(elc);
      const flow = elc.className.includes('cc-tint--flow');
      const rgb = st.backgroundColor.match(/\d+/g) ?? [];
      return { card: !!card, flow, bg: st.backgroundColor, rgb: rgb.map(Number), alpha: rgb.length === 4 ? rgb[3] : 1, statusC: st.getPropertyValue('--cc-status-c').trim(), tintA: st.getPropertyValue('--cc-tint-a').trim() };
    });
    const rows = await page.evaluate(() => {
      const cards = Array.from(document.querySelectorAll('[class*="cc-card-shadow"]')) as HTMLElement[];
      return cards
        .filter(e => e.getBoundingClientRect().height > 30)
        .map(e => {
          const rowEl = (e.parentElement as HTMLElement) ?? e;
          const rb = rowEl.getBoundingClientRect();
          return {
            h: Math.round(rb.height * 10) / 10,
            bb: getComputedStyle(e).borderBottomWidth + ' ' + getComputedStyle(e).borderBottomColor,
          };
        });
    });
    const divider = await page.getByText('Сегодня', { exact: true }).first().isVisible().catch(() => false);
    listStates[tag] = { running: data.flow, card: data.card, bg: data.bg, alpha: data.alpha, statusC: data.statusC, tintA: data.tintA, rows, dayDividerVisible: divider };
    await shot(page, `p6-chat-list-${tag}`);
  }
  record('p6_chat_list_states', listStates);
  const l360 = listStates['360-light'] as any, d360 = listStates['360-dark'] as any;
  const l1440 = listStates['1440-light'] as any, d1440 = listStates['1440-dark'] as any;
  expect(l360.card, 'строка найдена как ChatCard').toBeTruthy();
  expect(l360.running, 'перелив статуса идёт на мобиле (светлая)').toBeTruthy();
  expect(l1440.running, 'перелив статуса идёт на десктопе (светлая)').toBeTruthy();
  expect(l360.statusC === l1440.statusC && l360.statusC.length > 0, 'оттенок статуса совпадает с десктопом (светлая)').toBeTruthy();
  expect(d360.statusC === d1440.statusC && d360.statusC.length > 0, 'оттенок статуса совпадает с десктопом (тёмная)').toBeTruthy();
  expect(l360.alpha, 'фон под переливом непрозрачен (светлая)').toBe(1);
  expect(d360.alpha, 'фон под переливом непрозрачен (тёмная)').toBe(1);
  const darkRgb = (String(d360.bg).match(/\d+/g) ?? []).map(Number);
  expect(darkRgb.length >= 3, 'фон тёмной темы разобран').toBeTruthy();
  expect(darkRgb[0] + darkRgb[1] + darkRgb[2], 'в тёмной теме фон тёмный карточный (не белый)').toBeLessThan(400);
  const rows360 = l360.rows as Array<{ h: number; bb: string }>;
  expect(rows360.length, 'в списке есть строки').toBeGreaterThanOrEqual(2);
  const last = rows360[rows360.length - 1];
  const prev0 = rows360[rows360.length - 2];
  record('p6_rows_360', { last, prev0, dividerVisible: l360.dayDividerVisible });
  const alphaOf = (bb: string) => {
    if (/^0px/.test(bb) || /transparent/.test(bb)) return 0;
    const m = bb.match(/rgba\([^)]*,\s*([\d.]+)\)/);
    return m ? Number(m[1]) : 1;
  };
  expect(alphaOf(prev0.bb) > 0, 'между соседями линия есть').toBeTruthy();
  expect(alphaOf(last.bb) === 0, 'под последней строкой черты нет').toBeTruthy();
  expect(Math.abs(last.h - prev0.h), 'высота последней строки равна соседним').toBeLessThanOrEqual(2);
  expect(l360.dayDividerVisible, 'граница групп по дням видна («Сегодня»)').toBeTruthy();
  // Отпустить ход и дождаться конца
  await fetch(`${MOCK}/mock/release`, { method: 'POST' });
  await openApp(page, `/chats/${CIDP}`, W360);
  await page.locator('button[title="Остановить"]').first().waitFor({ state: 'detached', timeout: 90_000 }).catch(() => record('p6_turn_end', 'кнопка «Остановить» не исчезла за 90с'));
  record('p6_turn_end', 'ход завершён');
});

test('7 · задачи: строки 56, скелет 56, вид «Неделя» переживает мобилу', async ({ page }) => {
  // Скелет 56: замедляем /api/tasks и ловим скелетон
  await page.route('**/api/tasks**', async route => {
    await new Promise(r => setTimeout(r, 1200));
    await route.continue().catch(() => undefined);
  });
  // Отдельный заход без 2,5-секундного ожидания openApp — иначе скелет уже исчез
  await page.setViewportSize(W360);
  await page.addInitScript(t => localStorage.setItem('cc_token', t as string), token);
  await page.goto(`/?qa=${Date.now()}/#/calendar`);
  const skel = page.locator('[data-testid="hub-list-skeleton"]');
  const skelSeen = await skel.waitFor({ state: 'visible', timeout: 4000 }).then(() => true).catch(() => false);
  if (skelSeen) {
    const sk = await skel.evaluate(el => {
      const all = Array.from(el.querySelectorAll('*')) as HTMLElement[];
      const heights = all
        .map(e => Math.round(e.getBoundingClientRect().height * 10) / 10)
        .filter(h => h >= 40 && h <= 90);
      const uniq = Array.from(new Set(heights)).sort((a, b) => a - b);
      return { rowHeights: uniq, count: heights.length };
    });
    record('p7_skeleton_360', sk);
    expect(sk.rowHeights.length, 'скелет-строки найдены').toBeGreaterThan(0);
    expect(sk.rowHeights.every(h => h === 56), `скелет-строки 56 px (факт: ${JSON.stringify(sk.rowHeights)})`).toBeTruthy();
    await shot(page, 'p7-skeleton-360');
  } else record('p7_skeleton_360', 'скелет не пойман');
  await page.unroute('**/api/tasks**');
  await page.waitForTimeout(2000);
  const rows = await page.evaluate(() => {
    const groups = [...document.querySelectorAll('[data-testid^="hub-group-"]')] as HTMLElement[];
    const out: Array<{ text: string; h: number }> = [];
    for (const g of groups) {
      for (const card of [...g.children]) {
        const b = card.getBoundingClientRect();
        if (b.height > 0) out.push({ text: card.textContent?.slice(0, 40) ?? '', h: Math.round(b.height * 10) / 10 });
      }
    }
    return out;
  });
  record('p7_task_rows_360', rows);
  const simple = rows.find(r => r.text?.includes('задача-простая'));
  const due = rows.find(r => r.text?.includes('задача-с-дедлайном'));
  if (simple) expect(simple.h, 'простая строка ровно 56').toBe(56);
  if (due) expect(due.h, 'строка с чипами не меньше 56').toBeGreaterThanOrEqual(56);
  await shot(page, 'p7-tasks-360');

  // Вид «Неделя» на десктопе → мобила → перезагрузка
  await openApp(page, `/calendar`, D1440);
  await page.getByRole('button', { name: 'Неделя', exact: true }).first().click();
  await page.waitForTimeout(800);
  const viewAfterPick = await page.evaluate(() => localStorage.getItem('cc_cal_view'));
  record('p7_view_desktop_pick', { cc_cal_view: viewAfterPick });
  await page.reload();
  await page.waitForTimeout(2500);
  const weekActiveDesktop = await page.getByRole('button', { name: 'Неделя', exact: true }).first().getAttribute('aria-pressed').catch(() => null);
  record('p7_after_reload_desktop', { weekAriaPressed: weekActiveDesktop, cc_cal_view: await page.evaluate(() => localStorage.getItem('cc_cal_view')) });
  // Сузить до мобилы: активный сегмент не пропадает, вид не затирается
  await page.setViewportSize(W360);
  await page.waitForTimeout(1200);
  const mob = await page.evaluate(() => {
    // Активный сегмент вида помечен только фоном (bits.tsx: active ? accentLight : transparent)
    const segs = Array.from(document.querySelectorAll('button'))
      .filter(b => /^(Список|Доска|Календарь|Месяц|Неделя|Агенда)$/.test((b.textContent ?? '').trim()) && (b as HTMLElement).offsetParent !== null)
      .map(b => ({ label: (b.textContent ?? '').trim(), bg: getComputedStyle(b).backgroundColor, color: getComputedStyle(b).color }));
    const active = segs.filter(x => x.bg !== 'rgba(0, 0, 0, 0)' && x.bg !== 'transparent').map(x => x.label);
    return { active, segs, cc_cal_view: localStorage.getItem('cc_cal_view') };
  });
  record('p7_after_narrow_mobile', mob);
  expect(mob.active.length, 'после сужения есть активный сегмент').toBeGreaterThanOrEqual(1);
  expect(mob.cc_cal_view, 'сохранённый вид не затёрт при открытии на мобиле').toBe(viewAfterPick);
  await page.reload();
  await page.waitForTimeout(2000);
  const afterReload = await page.evaluate(() => localStorage.getItem('cc_cal_view'));
  record('p7_after_reload_mobile', { cc_cal_view: afterReload });
  expect(afterReload, 'вид не затёрт и после перезагрузки на мобиле').toBe(viewAfterPick);
  await shot(page, 'p7-tasks-mobile-narrow-360');
});

// ── П.8 Шторка «Файлы»: заголовок/крошка, строки 56, переход десктоп↔мобила ──────────
test('8 · шторка «Файлы»: строки 56, переход раскладок не ломает', async ({ page }) => {
  await openApp(page, `/project/${PID}`, W360);
  await closeToasts(page);
  await page.locator('[aria-label="Панели"]').first().click();
  const sheet = page.locator('[role="dialog"][aria-label="Панели проекта"]');
  await sheet.waitFor({ state: 'visible', timeout: 15000 });
  await sheet.locator('button[aria-label="Файлы"]').first().click();
  // Якорь 2c8cf6c9: заголовок панели — в общей шапке шторки (h2), не в теле
  const filesHeader = sheet.locator('[data-testid="sheet-header"] h2');
  await expect(filesHeader, 'панель «Файлы» не открылась в шторке').toHaveText('Файлы', { timeout: 15000 });
  await page.waitForTimeout(800);
  const head = {
    title: await filesHeader.textContent().catch(() => null),
    crumb: await sheet.locator('[data-testid="files-crumb"]').first().textContent().catch(() => null),
  };
  const fileRows = await page.evaluate(() => {
    const vis = (e: HTMLElement) => {
      const st = getComputedStyle(e);
      return e.getClientRects().length > 0 && st.visibility !== 'hidden' && st.display !== 'none';
    };
    const dlgs = ([...document.querySelectorAll('[role="dialog"]')] as HTMLElement[]).filter(vis);
    const dlg = dlgs[dlgs.length - 1];
    if (!dlg) return null;
    // Строки файлов — div высотой 56 (ROW_MOBILE), не кнопки: ищем по имени файла
    const names = ['README.md', 'docs', 'src', 'qa-very-long'];
    const out: Array<{ text: string; h: number }> = [];
    const all = Array.from(dlg.querySelectorAll('*')) as HTMLElement[];
    for (const el of all) {
      const t = (el.textContent ?? '').trim();
      if (!names.some(n => t.startsWith(n)) || el.children.length > 3) continue;
      let cur: HTMLElement | null = el;
      while (cur && cur !== dlg) {
        const h = cur.getBoundingClientRect().height;
        if (h >= 50 && h <= 70) { out.push({ text: t.slice(0, 40), h: Math.round(h * 10) / 10 }); break; }
        cur = cur.parentElement;
      }
    }
    return out;
  });
  record('p8_files_sheet_360', { head, rows: fileRows });
  await shot(page, 'p8-files-sheet-360');
  expect(head.title, 'заголовок «Файлы» на месте').toContain('Файлы');
  const rowH = fileRows?.filter(r => r.h > 0) ?? [];
  expect(rowH.length, 'строки файлов найдены').toBeGreaterThan(0);
  for (const r of rowH) expect(r.h, `строка «${r.text}» = ${r.h} px (нужно ≥56)`).toBeGreaterThanOrEqual(56);

  // Переход десктоп↔мобила: открыть панель файлов на 1440 и сузить
  await openApp(page, `/project/${PID}`, D1440);
  await closeToasts(page);
  const railBtn = page.getByRole('button', { name: 'Файлы', exact: true }).first();
  if (await railBtn.count()) {
    await railBtn.click();
    await page.waitForTimeout(1500);
    await page.setViewportSize(W360);
    await page.waitForTimeout(1500);
    // Проверка шторки (якорь 2c8cf6c9): заголовок панели — в общей шапке
    const filesSheetOpen = async (): Promise<boolean> => {
      const dlg = page.locator('[role="dialog"][aria-label="Панели проекта"]');
      if (!(await dlg.isVisible().catch(() => false))) return false;
      const t = await dlg.locator('[data-testid="sheet-header"] h2').first().textContent().catch(() => null);
      return (t ?? '').includes('Файлы');
    };
    let mobileSheetOk = await filesSheetOpen();
    const keptOpen = mobileSheetOk;
    if (!mobileSheetOk) {
      // Раскладка сменилась и панель закрылась — шторка должна открываться заново без поломок
      await closeToasts(page);
      const panelsBtn = page.locator('[aria-label="Панели"]').first();
      if (await panelsBtn.count()) {
        await panelsBtn.click();
        const sheet2 = page.locator('[role="dialog"][aria-label="Панели проекта"]');
        await sheet2.waitFor({ state: 'visible', timeout: 10000 }).catch(() => undefined);
        await sheet2.locator('button[aria-label="Файлы"]').first().click().catch(() => undefined);
        await page.waitForTimeout(1200);
        mobileSheetOk = await filesSheetOpen();
      }
    }
    record('p8_desktop_to_mobile', { mobileSheetOk, keptOpen });
    expect(mobileSheetOk, 'после сужения шторка «Файлы» открывается и жива').toBeTruthy();
    await shot(page, 'p8-files-after-resize-360');
    await page.setViewportSize(D1440);
    await page.waitForTimeout(1500);
    const desktopOk = await page.getByRole('button', { name: 'Файлы', exact: true }).first().isVisible().catch(() => false);
    record('p8_mobile_to_desktop', { desktopOk });
    expect(desktopOk, 'после расширения панель «Файлы» жива').toBeTruthy();
    await shot(page, 'p8-files-back-1440');
  } else {
    record('p8_desktop_to_mobile', 'кнопка «Файлы» на десктопной рельсе не найдена — путь не проверен');
  }
});

// ── П.9 Меню профиля ─────────────────────────────────────────────────────────────────
test('9 · меню профиля: на мобиле без «Специальностей» и «Аналитики токенов»', async ({ page }) => {
  // На мобиле меню профиля живёт в шапке раздела «Ещё» (у «Главной» шапка с «назад»)
  await openApp(page, `/more`, W360);
  await closeToasts(page);
  await shot(page, 'p9-more-360');
  const diag = await page.evaluate(() => ({
    avatars: document.querySelectorAll('.cc-avatarmenu').length,
    byLabel: document.querySelectorAll('[aria-label*="Меню пользователя"]').length,
    header: !!document.querySelector('[data-testid="mobile-header"]'),
    head: (document.body.innerText || '').slice(0, 100).replace(/\n/g, ' | '),
  }));
  record('p9_diag_360', diag);
  const trig = page.locator('[aria-label*="Меню пользователя"], .cc-avatarmenu').first();
  await trig.waitFor({ state: 'visible', timeout: 15000 });
  await trig.click();
  await page.waitForTimeout(800);
  const items = await page.evaluate(() => {
    const menus = [...document.querySelectorAll('[role="menu"]')] as HTMLElement[];
    const open = menus.filter(e => e.offsetParent !== null);
    const m = open[open.length - 1];
    return m ? [...m.querySelectorAll('[role="menuitem"]')].map(i => i.textContent?.trim()) : [];
  });
  record('p9_mobile_menu_items', { items });
  await shot(page, 'p9-profile-menu-360');
  expect(items.some(t => t?.includes('Специальности')), 'на мобиле нет «Специальностей»').toBeFalsy();
  expect(items.some(t => t?.includes('Аналитика токенов')), 'на мобиле нет «Аналитики токенов»').toBeFalsy();
  await page.keyboard.press('Escape').catch(() => undefined);
  await page.waitForTimeout(500);

  await page.setViewportSize(D1440);
  await page.waitForTimeout(1200);
  await page.locator('.cc-avatarmenu').first().click();
  await page.waitForTimeout(800);
  const itemsD = await page.evaluate(() => {
    // Десктопный дропдаун — обычные кнопки без role=menuitem
    const vis = (e: HTMLElement) => {
      const st = getComputedStyle(e);
      return e.getClientRects().length > 0 && st.visibility !== 'hidden' && st.display !== 'none';
    };
    return ([...document.querySelectorAll('button')] as HTMLElement[])
      .filter(vis)
      .map(b => (b.textContent ?? '').trim())
      .filter(t => t.length > 0 && t.length < 40);
  });
  record('p9_desktop_menu_items', { items: itemsD });
  await shot(page, 'p9-profile-menu-1440');
  expect(itemsD.some(t => t?.includes('Специальности')), 'на десктопе «Специальности» есть').toBeTruthy();
  expect(itemsD.some(t => t?.includes('Аналитика токенов')), 'на десктопе «Аналитика токенов» есть').toBeTruthy();
});

// ── П.10 Ветки и «Где»: свежий список без перезагрузки ───────────────────────────────
test('10 · checkout из терминала → шторка «Где» показывает свежую ветку', async ({ page }) => {
  await execSync(`git -C ${gitDir} checkout -q main`);
  await openApp(page, `/project/${PID}`, W360);
  await closeToasts(page);
  await page.evaluate(() => { (window as any).__qaNoReload = true; });
  // Панель «Изменения» → строка ветки → «Где работаем»
  await page.locator('[aria-label="Панели"]').first().click();
  const sheet = page.locator('[role="dialog"][aria-label="Панели проекта"]');
  await sheet.waitFor({ state: 'visible', timeout: 15000 });
  await sheet.locator('button[aria-label="Изменения"]').first().click();
  const branchRow = page.locator('button[aria-label*="сменить"]').filter({ hasText: /ветка|main/ }).first();
  await branchRow.waitFor({ state: 'visible', timeout: 15000 });
  // Внешний checkout «из терминала»
  await execSync(`git -C ${gitDir} checkout -q ${JSON.stringify(LONG_BRANCH)}`);
  await branchRow.click();
  const where = page.locator('[role="dialog"]').filter({ hasText: 'Где работаем' }).first();
  await where.waitFor({ state: 'visible', timeout: 15000 });
  await page.waitForTimeout(1200);
  const sheetVisible = await page.getByText('Где работаем', { exact: false }).first().isVisible().catch(() => false);
  const m = await page.evaluate((br) => {
    const vis = (e: HTMLElement) => {
      const st = getComputedStyle(e);
      return e.getClientRects().length > 0 && st.visibility !== 'hidden' && st.display !== 'none';
    };
    const cur = ([...document.querySelectorAll('[aria-current="true"]')] as HTMLElement[]).filter(vis)[0] ?? null;
    const texts = ([...document.querySelectorAll('button, div')] as HTMLElement[]).filter(vis).map(e => (e.textContent ?? ''));
    const currentRow = texts.find(t => t.includes(br) && t.includes('текущая')) ?? null;
    return {
      current: cur ? (cur.getAttribute('aria-label') ?? cur.textContent?.trim()) : null,
      hasLongBranch: texts.some(t => t.includes(br)),
      currentRowMarks: !!currentRow,
      noReload: (window as any).__qaNoReload === true,
      sheetVisible: true,
    };
  }, LONG_BRANCH);
  expect(sheetVisible, 'шторка «Где работаем» открылась').toBeTruthy();
  expect(m!.noReload, 'страница не перезагружалась').toBeTruthy();
  expect(m!.hasLongBranch, 'свежий список содержит длинную ветку').toBeTruthy();
  expect(m!.currentRowMarks, 'длинная ветка помечена «текущая»').toBeTruthy();
  if (m!.current) expect(m!.current, 'aria-current у текущей ветки').toContain('qa-mob2/very-long');
});

// ── П.11 Регрессия 1440 ──────────────────────────────────────────────────────────────
test('11 · регрессия десктопа 1440: обзор, чаты, файл, задачи', async ({ page }) => {
  const errors: string[] = [];
  await openApp(page, `/project/${PID}`, D1440);
  page.on('console', msg => { if (msg.type() === 'error') errors.push(msg.text()); });
  await closeToasts(page);
  await page.waitForTimeout(1500);
  const noHScroll = await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1);
  record('p11_project_1440', { noHorizontalScroll: noHScroll });
  await shot(page, 'p11-project-1440');
  expect(noHScroll, 'обзор проекта без горизонтального скролла').toBeTruthy();

  await page.getByText('Чаты', { exact: true }).first().click().catch(() => undefined);
  await page.waitForTimeout(2000);
  const rowsOk = await page.evaluate(() => document.querySelectorAll('[class*="cc-card-shadow"]').length);
  const bodyHead = await page.evaluate(() => (document.body.innerText || '').slice(0, 120).replace(/\n/g, ' | '));
  record('p11_chats_1440', { rows: rowsOk, head: bodyHead });
  await shot(page, 'p11-chats-1440');

  // Снимок перетирает файловый хеш — открываем файл человекоподобно: панель «Файлы» → файл
  await openApp(page, `/project/${PID}`, D1440);
  await closeToasts(page);
  const filesRail = page.locator('button[title="Файлы"], button[aria-label="Файлы"]').first();
  const fileInPanel = page.getByText('qa-very-long-file-name-for-header-check', { exact: false }).first();
  for (let attempt = 0; attempt < 2; attempt++) {
    if (await filesRail.count()) { await filesRail.click().catch(() => undefined); }
    await fileInPanel.waitFor({ state: 'visible', timeout: 8000 }).catch(() => undefined);
    if (await fileInPanel.isVisible().catch(() => false)) {
      await fileInPanel.click().catch(() => undefined);
      await page.waitForTimeout(2500);
      const opened = (await page.locator('[data-testid="file-name"]').isVisible().catch(() => false))
        || (await page.getByText('Long', { exact: false }).first().isVisible().catch(() => false));
      if (opened) break;
    }
  }
  await shot(page, 'p11-file-1440-raw');
  // На десктопе шапки с data-testid=file-name нет (это мобильная ветка) — проверяем,
  // что открылся сам просмотр файла: содержимое и панель «Файлы»
  const name = page.locator('[data-testid="file-name"]');
  const mobileHeader = await name.isVisible().catch(() => false);
  const contentVisible = await page.getByText('Long', { exact: false }).first().isVisible().catch(() => false);
  const filesPanel = await page.getByText('Файлы', { exact: true }).first().isVisible().catch(() => false);
  const nb = mobileHeader ? await name.boundingBox() : null;
  const head = await page.evaluate(() => (document.body.innerText || '').slice(0, 120).replace(/\n/g, ' | '));
  record('p11_file_1440', { mobileHeader, contentVisible, filesPanel, nameBox: boxOf(nb), head });
  expect(contentVisible || mobileHeader, 'экран файла открылся на 1440 (виден просмотр)').toBeTruthy();
  await shot(page, 'p11-file-1440');

  await openApp(page, `/calendar`, D1440);
  await closeToasts(page);
  await page.waitForTimeout(2000);
  const tasksOk = await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1);
  record('p11_tasks_1440', { noHorizontalScroll: tasksOk });
  await shot(page, 'p11-tasks-1440');
  const realErrors = errors.filter(e => !/Failed to load resource|net::ERR_/.test(e));
  record('p11_console_errors', realErrors);
  expect(realErrors, 'ошибок консоли на регрессии нет').toEqual([]);
});
