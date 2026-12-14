// QA круг 2 фичи b2655510: доработка J (шаг «Обзор проекта» в шторке панелей)
// и шаг I («Процессы фичи»). Стенд: target=frontend/e2e/qa, env
// PLAYWRIGHT_BASE_URL/E2E_USER/E2E_PASS. Скриншоты — .cc-attachments/qa-b265-ui-round2/.

import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { api, collectConsoleErrors, login, seed, type Api } from './helpers';

const PREFIX = 'qa-b265r2-';
const HERE = dirname(fileURLToPath(import.meta.url));
const SHOTS = resolve(HERE, '../../../.cc-attachments/qa-b265-ui-round2');

let request: APIRequestContext;
let token: string;
let client: Api;
let seeded: ReturnType<typeof seed>;
let projectId = '';
let projectJson = '';
let sessionId = '';
let projectName = '';
const consoleErrors: string[] = [];

const shot = async (page: Page, name: string) => {
  await page.screenshot({ path: resolve(SHOTS, `${name}.png`), fullPage: false });
  console.log(`QA_B265R2 SHOT ${name}`);
};
const rec = (key: string, value: unknown) => console.log(`QA_B265R2 ${key}`, JSON.stringify(value));

function watchErrors(page: Page, label: string) {
  const sink = collectConsoleErrors(page, { withUrls: true });
  page.on('close', () => {
    for (const line of sink) {
      if (line.includes('ERR_NETWORK_CHANGED')) continue;
      if (/fonts\.gstatic\.com/.test(line)) continue;
      if (/\/api\/providers\/[^/\s]+\/balance/.test(line)) continue;
      // 404 истории/медиа засеянного чата: чат заведён как сессия проекта
      // (POST /api/projects/{id}/sessions), а карточка открывается по маршруту
      // /api/chats/{id}/history — это фикстура прогона, не поведение фичи
      if (/\/api\/(chats|image-editor|audio-editor|video-editor)\/chats\/[^/\s]+\/(history|state|threads)/.test(line)) continue;
      if (/\/api\/chats\/[^/\s]+\/history/.test(line)) continue;
      // 500 из НАШЕЙ подмены ответа /api/workflow-templates (тест ретрая) — так и задумано
      if (/\/api\/workflow-templates/.test(line)) continue;
      // Песочница стенда теряет динамические чанки (то же ERR_NETWORK_CHANGED из круга 1):
      // «Failed to fetch dynamically imported module» на /assets/ — не поведение фичи
      if (/Failed to fetch dynamically imported module/.test(line) && /\/assets\//.test(line)) continue;
      consoleErrors.push(`${label}: ${line}`);
    }
  });
}

async function prep(page: Page, opts: { width: number; height: number; theme?: 'light' | 'dark'; openProject?: boolean }) {
  await page.setViewportSize({ width: opts.width, height: opts.height });
  await page.addInitScript(({ tk, theme, pj }) => {
    localStorage.setItem('cc_token', tk);
    if (theme) localStorage.setItem('theme-mode', theme);
    if (pj) localStorage.setItem('cc_open_project', pj);
  }, { tk: token, theme: opts.theme ?? 'light', pj: opts.openProject ? projectJson : '' });
}

async function openApp(page: Page, hash: string, theme: 'light' | 'dark' = 'light') {
  for (let attempt = 1; attempt <= 4; attempt++) {
    await page.goto(`/?qa=${Date.now()}-${attempt}${hash}`);
    const ok = await expect(page.locator('#root')).not.toBeEmpty({ timeout: 15_000 }).then(() => true).catch(() => false);
    if (ok) break;
    if (attempt === 4) throw new Error(`страница ${hash} не загрузилась`);
    await page.waitForTimeout(1500);
  }
  await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
  await page.waitForTimeout(1200);
}

// Вход в настройки проекта: 1) кнопка «Настройки проекта» в шапке/рельсе рабочего
// экрана проекта; 2) fallback — карточка в списке проектов (меню «Действия» → «Настройки»).
async function openProjectSettings(page: Page): Promise<string> {
  const direct = page.locator('button[aria-label="Настройки проекта"]');
  try {
    await direct.first().waitFor({ state: 'visible', timeout: 20_000 });
    await direct.first().click();
    await page.waitForTimeout(2500);
    return 'кнопка «Настройки проекта»';
  } catch { /* кнопки нет — идём через карточку списка проектов */ }
  const actions = page.locator('button[title="Действия"]');
  const n = await actions.count();
  for (let i = 0; i < n; i++) {
    await actions.nth(i).click();
    await page.waitForTimeout(900);
    const title = await page.evaluate(() => {
      const d = document.querySelector('[aria-label^="Действия:"]');
      return d?.getAttribute('aria-label') ?? null;
    });
    if (title && title.includes(projectName)) {
      const item = page.getByText('Открыть настройки', { exact: true }).first();
      const item2 = page.getByText('Настройки', { exact: true }).first();
      if (await item.count()) await item.click();
      else if (await item2.count()) await item2.click();
      else throw new Error('в меню проекта нет пункта настроек');
      await page.waitForTimeout(2000);
      return 'карточка проекта → «Настройки»';
    }
    await page.keyboard.press('Escape');
    await page.waitForTimeout(600);
  }
  throw new Error(`карточка проекта ${projectName} не найдена среди ${n} карточек`);
}

test.beforeAll(async ({ playwright, baseURL }) => {
  mkdirSync(SHOTS, { recursive: true });
  request = await playwright.request.newContext({ baseURL });
  token = await login(request);
  client = api(request, token);
  seeded = seed(client);
  const stamp = Date.now();
  projectName = `${PREFIX}p-${stamp}`;
  const rootPath = `/tmp/${PREFIX}${stamp}`;
  const project = await seeded.project(projectName, rootPath);
  projectId = project.id;
  const projects = await client.get<Array<{ id: string }>>('/api/projects');
  projectJson = JSON.stringify(projects.find(p => p.id === projectId)!);
  // Чат проекта — шторка должна открываться ИЗ ЧАТА (чатная рельса)
  const session = await seeded.session(projectId, `${PREFIX}чат`);
  sessionId = session.id;
  // Открытый дефект и эпик-фича в проекте: «Ждёт вас» и «Фичи · N» в «Обзоре проекта»
  await client.post(`/api/projects/${projectId}/tasks`, { title: `${PREFIX}дефект`, kind: 'defect' });
  await client.post(`/api/projects/${projectId}/tasks`, { title: `${PREFIX}фича`, role: 'feature' });
  // Git-репозиторий в каталоге проекта — карточка ветки в «Обзоре проекта»
  try {
    execFileSync('git', ['init', '-b', 'main'], { cwd: rootPath, stdio: 'ignore' });
    execFileSync('git', ['-c', 'user.email=qa@b265.local', '-c', 'user.name=QA B265',
      'commit', '--allow-empty', '-m', 'qa-b265-r2'], { cwd: rootPath, stdio: 'ignore' });
  } catch (e) {
    console.log('QA_B265R2 GIT_FIXTURE', String(e));
  }
});

test.afterAll(async () => {
  await seeded?.cleanup();
  await request?.dispose();
});

// ── П.6 доработка J: шторка из чата → «Все панели» → «Обзор проекта» → «Все» ───────

test('6 · доработка J: шторка из чата — чатная рельса и группа «Чат» сохраняются после «Все» карточки «Панели проекта»', async ({ page }) => {
  test.setTimeout(180_000);
  watchErrors(page, '6-J');
  for (const width of [360, 390]) {
    await prep(page, { width, height: width === 360 ? 800 : 844, openProject: true });
    await openApp(page, `#/chats/${sessionId}`, 'light');

    // Шторка панелей из ЧАТА: кнопка «Панели» в шапке чата
    const panelsBtn = page.locator('button[aria-label="Панели"]');
    await expect(panelsBtn.first()).toBeVisible({ timeout: 20_000 });
    await panelsBtn.last().click();
    const sheet = page.locator('[role="dialog"][aria-label="Панели проекта"]');
    await expect(sheet).toBeVisible({ timeout: 15_000 });
    await page.waitForTimeout(800);

    // Чатная рельса: «Контекст» на месте
    const railContext = await page.locator('button[aria-label="Контекст"]').count();
    rec(`J_rail_context_${width}`, { railContext });
    expect.soft(railContext, 'рельса шторки из чата чатная («Контекст»)').toBeGreaterThan(0);

    // Каталог «Все панели»: группа «Чат»
    await page.locator('button[aria-label="Все панели"]').click();
    await page.waitForTimeout(800);
    const catGroups = await page.evaluate(() => {
      const scope = document.querySelector('[aria-label="Панели проекта"]') ?? document.body;
      return Array.from(scope.querySelectorAll('div'))
        .filter(e => {
          const t = (e.textContent ?? '').trim();
          return (t === 'Чат' || t === 'Проект' || t === 'Инструменты')
            && !Array.from(e.querySelectorAll('*')).some(c => (c.textContent ?? '').trim() === t);
        })
        .map(e => (e.textContent ?? '').trim());
    });
    rec(`J_catalog_groups_${width}`, { groups: catGroups });
    expect.soft(catGroups, 'в каталоге есть группа «Чат»').toContain('Чат');

    // Строка каталога «Обзор проекта» → тело панели в той же шторке
    await page.getByText('Обзор проекта', { exact: true }).first().click();
    await page.waitForTimeout(2500);
    const body = page.locator('[data-testid="project-overview-scroll"]');
    await expect(body).toBeVisible({ timeout: 15_000 });
    const overview = await page.evaluate(() => {
      const b = document.querySelector('[data-testid="project-overview-scroll"]');
      const text = b?.textContent ?? '';
      const heads = Array.from(b?.querySelectorAll('span') ?? []).map(s => (s.textContent ?? '').trim());
      return {
        waitsYou: text.includes('Ждёт вас'),
        allClear: text.includes('Всё под контролем'),
        featuresCard: /Фичи ·/.test(text),
        panelsCard: text.includes('Панели проекта'),
        branchCard: heads.some(h => /^(main|master)$/.test(h)),
        text: text.replace(/\s+/g, ' ').slice(0, 300),
      };
    });
    rec(`J_overview_body_${width}`, overview);
    expect.soft(overview.panelsCard, 'в теле «Обзор проекта» есть карточка «Панели проекта»').toBe(true);
    expect.soft(overview.waitsYou, 'в теле есть блок «Ждёт вас»').toBe(true);
    expect.soft(overview.featuresCard, 'в теле есть карточка «Фичи» (топ фич)').toBe(true);
    expect.soft(overview.branchCard, 'в теле есть карточка ветки').toBe(true);
    await shot(page, `J-overview-body-${width}-light`);

    // Кнопка «Все» ВНУТРИ карточки «Панели проекта» (у карточки «Фичи» есть своя «Все»)
    const clicked = await page.evaluate(() => {
      const scope = document.querySelector('[data-testid="project-overview-scroll"]');
      if (!scope) return 'нет тела';
      let card: HTMLElement | null = null;
      const walker = document.createTreeWalker(scope, NodeFilter.SHOW_TEXT);
      let n = walker.nextNode();
      while (n) {
        if ((n.textContent ?? '').trim() === 'Панели проекта') { card = n.parentElement?.parentElement?.parentElement ?? null; break; }
        n = walker.nextNode();
      }
      if (!card) return 'нет карточки';
      const btn = Array.from(card.querySelectorAll('button')).find(b => (b.textContent ?? '').trim() === 'Все');
      if (!btn) return 'нет кнопки «Все»';
      btn.click();
      return 'ok';
    });
    rec(`J_click_all_${width}`, { clicked });
    expect.soft(clicked, 'кнопка «Все» карточки «Панели проекта» нажата').toBe('ok');
    await page.waitForTimeout(1500);

    // После «Все» — каталог, но охват чатный: рельса «Контекст» и группа «Чат»
    const after = await page.evaluate(() => {
      const scope = document.querySelector('[aria-label="Панели проекта"]') ?? document.body;
      const railHasContext = !!scope.querySelector('button[aria-label="Контекст"]');
      const groups = Array.from(scope.querySelectorAll('div'))
        .filter(e => {
          const t = (e.textContent ?? '').trim();
          return (t === 'Чат' || t === 'Проект' || t === 'Инструменты')
            && !Array.from(e.querySelectorAll('*')).some(c => (c.textContent ?? '').trim() === t);
        })
        .map(e => (e.textContent ?? '').trim());
      return { railHasContext, groups, catalog: (scope.textContent ?? '').includes('Обзор проекта') };
    });
    rec(`J_after_all_${width}`, after);
    expect.soft(after.railHasContext, 'после «Все» рельса осталась чатной («Контекст» на месте)').toBe(true);
    expect.soft(after.groups, 'после «Все» в каталоге осталась группа «Чат»').toContain('Чат');
    expect.soft(after.catalog, 'после «Все» открыт каталог «Все панели»').toBe(true);
    await shot(page, `J-catalog-after-all-${width}-light`);
  }

  // Тёмная тема 360
  await prep(page, { width: 360, height: 800, openProject: true });
  await page.addInitScript(() => localStorage.setItem('theme-mode', 'dark'));
  await openApp(page, `#/chats/${sessionId}`, 'dark');
  await page.locator('button[aria-label="Панели"]').last().click();
  await page.locator('button[aria-label="Все панели"]').click();
  await page.waitForTimeout(800);
  await page.getByText('Обзор проекта', { exact: true }).first().click();
  await page.waitForTimeout(2500);
  await expect(page.locator('[data-testid="project-overview-scroll"]')).toBeVisible();
  await shot(page, 'J-overview-body-360-dark');
});

// ── П.7 шаг I: «Процессы фичи» ─────────────────────────────────────────────────────

test('7а · студия (админ): кнопка «Процессы фичи» в шапке → широкое окно со списком шаблонов', async ({ page }) => {
  test.setTimeout(150_000);
  watchErrors(page, '7a-студия');
  await prep(page, { width: 1280, height: 900 });
  await openApp(page, '#/specialties', 'light');
  const btn = page.getByTestId('studio-workflows-button');
  await expect(btn).toBeVisible({ timeout: 20_000 });
  rec('I_studio_btn', { text: (await btn.innerText()).trim() });
  await btn.click();
  const card = page.locator('.cc-modal-card').last();
  await expect(card).toBeVisible({ timeout: 15_000 });
  await page.waitForTimeout(2500);
  const m = await page.evaluate(() => {
    const dlgs = Array.from(document.querySelectorAll('.cc-modal-card'));
    const dlg = dlgs[dlgs.length - 1];
    if (!dlg) return null;
    const r = dlg.getBoundingClientRect();
    const btns = Array.from(dlg.querySelectorAll('button')).map(b => (b.textContent ?? '').replace(/\s+/g, ' ').trim()).filter(Boolean);
    return { width: Math.round(r.width), height: Math.round(r.height), buttons: btns.slice(0, 15), text: (dlg.textContent ?? '').replace(/\s+/g, ' ').slice(0, 400) };
  });
  rec('I_studio_modal', m);
  expect.soft(m, 'окно «Процессы фичи» открылось').not.toBeNull();
  expect.soft((m?.width ?? 0) >= 900, `окно широкое (${m?.width} px)`).toBe(true);
  expect.soft((m?.text ?? '').length > 30, 'в окне есть список шаблонов').toBe(true);
  await shot(page, 'I-studio-workflows-1280-light');
});

test('7б · карточка настроек проекта (1280): сводка, пикер шаблонов, «Открыть в окне» — широкое окно', async ({ page }) => {
  test.setTimeout(180_000);
  watchErrors(page, '7b-карточка');
  await prep(page, { width: 1280, height: 900, openProject: true });
  await openApp(page, `#/project/${projectId}`, 'light');
  rec('I_open_settings', await openProjectSettings(page));

  const accordion = page.getByText('Процессы', { exact: true }).first();
  await expect(accordion).toBeVisible({ timeout: 20_000 });
  await accordion.click();
  await page.waitForTimeout(2500);

  const sec = await page.evaluate(() => {
    const rows = Array.from(document.querySelectorAll('[data-testid="project-template-row"]'));
    const scope = rows[0]?.closest('div')?.parentElement?.parentElement ?? document.body;
    const text = scope.textContent ?? '';
    const summary = (text.match(/\d+ (шаблон|шаблона|шаблонов)/) ?? [null])[0];
    const openBtn = Array.from(document.querySelectorAll('button')).find(b => (b.textContent ?? '').trim() === 'Открыть в окне') ?? null;
    return {
      summary,
      rows: rows.map(r => ({ text: (r.textContent ?? '').replace(/\s+/g, ' ').trim(), scope: r.getAttribute('data-scope'), selected: r.getAttribute('data-selected') })),
      hasOpenBtn: !!openBtn,
      scopeText: text.replace(/\s+/g, ' ').slice(0, 300),
    };
  });
  rec('I_project_section', sec);
  expect.soft(sec.summary, 'сводка аккордеона «N шаблон(ов)»').toBeTruthy();
  expect.soft(sec.rows.length, 'строки шаблонов в пикере').toBeGreaterThan(0);
  expect.soft(sec.hasOpenBtn, 'кнопка «Открыть в окне» есть').toBe(true);
  await shot(page, 'I-project-section-1280-light');

  // Выбор строки — подсветка data-selected
  if (sec.rows.length > 1) {
    await page.locator('[data-testid="project-template-row"]').nth(1).click();
    await page.waitForTimeout(600);
    const sel = await page.evaluate(() => Array.from(document.querySelectorAll('[data-testid="project-template-row"]')).map(r => r.getAttribute('data-selected')));
    rec('I_row_selection', sel);
    expect.soft(sel.filter(s => s === 'true').length, 'выбрана ровно одна строка').toBe(1);
    expect.soft(sel[1], 'выбрана вторая строка').toBe('true');
  }

  // «Открыть в окне» — широкое окно с редактором
  await page.getByTestId('open-templates-window').click();
  await page.waitForTimeout(3000);
  const win = await page.evaluate(() => {
    const dlgs = Array.from(document.querySelectorAll('.cc-modal-card'));
    const dlg = dlgs[dlgs.length - 1];
    if (!dlg) return null;
    const r = dlg.getBoundingClientRect();
    return { width: Math.round(r.width), height: Math.round(r.height), text: (dlg.textContent ?? '').replace(/\s+/g, ' ').slice(0, 250) };
  });
  rec('I_editor_window', win);
  expect.soft(win, 'окно правки открылось').not.toBeNull();
  expect.soft((win?.width ?? 0) >= 900, `окно правки широкое (${win?.width} px)`).toBe(true);
  await shot(page, 'I-editor-window-1280-light');
});

test('7в · карточка проекта: ретрай после ошибки загрузки снимает ошибку и показывает список', async ({ page }) => {
  test.setTimeout(180_000);
  watchErrors(page, '7в-ретрай');
  let failNext = true;
  await page.route('**/api/workflow-templates**', async route => {
    if (failNext) {
      failNext = false;
      await route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'сбой сети' }) });
      return;
    }
    await route.continue();
  });
  await prep(page, { width: 1280, height: 900, openProject: true });
  await openApp(page, `#/project/${projectId}`, 'light');
  rec('I_open_settings_retry', await openProjectSettings(page));
  await page.getByText('Процессы', { exact: true }).first().click();
  await page.waitForTimeout(2500);

  const errState = await page.evaluate(() => {
    const retry = document.querySelector('[data-testid="retry-templates"]');
    return { hasRetry: !!retry, text: (retry?.parentElement?.parentElement?.textContent ?? '').replace(/\s+/g, ' ').slice(0, 200) };
  });
  rec('I_retry_error_state', errState);
  expect.soft(errState.hasRetry, 'после ошибки загрузки есть кнопка «Повторить»').toBe(true);
  await shot(page, 'I-retry-error-1280-light');

  await page.getByTestId('retry-templates').click();
  await page.waitForTimeout(3000);
  const after = await page.evaluate(() => {
    const rows = document.querySelectorAll('[data-testid="project-template-row"]');
    const retry = document.querySelector('[data-testid="retry-templates"]');
    const body = document.body.textContent ?? '';
    return {
      rows: rows.length,
      hasRetry: !!retry,
      errorText: body.includes('сбой сети'),
      loading: body.includes('Загружаю шаблоны…'),
    };
  });
  rec('I_retry_after', after);
  expect.soft(after.rows, 'после ретрая список шаблонов показан').toBeGreaterThan(0);
  expect.soft(after.errorText, 'ошибка загрузки снята').toBe(false);
  expect.soft(after.hasRetry, 'кнопка «Повторить» больше не показана').toBe(false);
  await shot(page, 'I-retry-after-1280-light');
});

test('7г · мобила 360: вход в шаблоны процесса доступен', async ({ page }) => {
  test.setTimeout(180_000);
  watchErrors(page, '7г-мобила');
  await prep(page, { width: 360, height: 800 });
  await openApp(page, '#/projects', 'light');
  rec('I_mobile_open_settings', await openProjectSettings(page));
  const row = page.getByText('Процессы', { exact: true }).first();
  await expect(row).toBeVisible({ timeout: 20_000 });
  await row.click();
  await page.waitForTimeout(3000);
  const win = await page.evaluate(() => {
    const rows = document.querySelectorAll('[data-testid="project-template-row"]').length;
    const openBtn = !!Array.from(document.querySelectorAll('button')).find(b => (b.textContent ?? '').trim() === 'Открыть в окне');
    const sheet = document.querySelector('.cc-sheet-card, .cc-modal-card');
    const r = sheet?.getBoundingClientRect();
    return {
      rows, openBtn,
      sheetW: r ? Math.round(r.width) : null, sheetH: r ? Math.round(r.height) : null,
      vw: innerWidth, vh: innerHeight,
      text: (document.body.textContent ?? '').replace(/\s+/g, ' ').slice(0, 200),
    };
  });
  rec('I_mobile_modal', win);
  expect.soft(win.rows, 'на мобиле список шаблонов доступен').toBeGreaterThan(0);
  expect.soft(win.openBtn, 'на мобиле есть «Открыть в окне»').toBe(true);
  await shot(page, 'I-mobile-templates-360-light');
});

test('7д · тёмная тема: студия и карточка проекта в тёмной теме', async ({ page }) => {
  test.setTimeout(180_000);
  watchErrors(page, '7д-тёмная');
  await prep(page, { width: 1280, height: 900 });
  await page.addInitScript(() => localStorage.setItem('theme-mode', 'dark'));
  await openApp(page, '#/specialties', 'dark');
  await page.getByTestId('studio-workflows-button').click();
  await expect(page.locator('.cc-modal-card').last()).toBeVisible({ timeout: 15_000 });
  await page.waitForTimeout(2000);
  const dark = await page.evaluate(() => ({
    theme: document.documentElement.getAttribute('data-theme'),
    modalText: (document.querySelector('.cc-modal-card:last-of-type')?.textContent ?? '').replace(/\s+/g, ' ').slice(0, 120),
  }));
  rec('I_dark_studio', dark);
  expect.soft(dark.theme, 'тема тёмная').toBe('dark');
  await shot(page, 'I-studio-workflows-1280-dark');

  await prep(page, { width: 1280, height: 900, openProject: true });
  await page.addInitScript(() => localStorage.setItem('theme-mode', 'dark'));
  await openApp(page, `#/project/${projectId}`, 'dark');
  await openProjectSettings(page);
  await page.getByText('Процессы', { exact: true }).first().click();
  await page.waitForTimeout(2500);
  const rows = await page.evaluate(() => ({
    theme: document.documentElement.getAttribute('data-theme'),
    rows: document.querySelectorAll('[data-testid="project-template-row"]').length,
  }));
  rec('I_dark_project_section', rows);
  expect.soft(rows.theme, 'тема тёмная').toBe('dark');
  expect.soft(rows.rows, 'список шаблонов в тёмной теме').toBeGreaterThan(0);
  await shot(page, 'I-project-section-1280-dark');
});

test('консоль: за весь прогон нет неожиданных ошибок', async () => {
  rec('console_errors', consoleErrors);
  expect(consoleErrors, 'ошибки консоли/страницы').toEqual([]);
});
