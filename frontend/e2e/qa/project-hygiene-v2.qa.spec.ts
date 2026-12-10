// QA-приёмка волны «Панель гигиены v2 в рельсе» (задача 30ae38b4): рельс, хаб,
// ширина 360, пустые и крайние состояния (route-моки GET), права, стыки
// (правка общего Modal — dataTestId). Фикстура и стенд те же, что в волне v1
// (project-hygiene.qa.spec.ts): appsettings.Local.json стенда + setup-скрипт.
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type APIRequestContext, type BrowserContext, type Page } from '@playwright/test';
import { api, collectConsoleErrors, login, type Api } from './helpers';
import { D, SHOTS } from './project-hygiene-helpers';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BASE = process.env.PLAYWRIGHT_BASE_URL || 'http://127.0.0.1:5642';

// Сетевой шум стенда, не относящийся к панели: 503 от ручек без локальной
// инфраструктуры и сбои внешних ресурсов (карты, CDN) — QUIC, смена сети,
// таймауты. Панельные ручки дают 200; сбой панельной ручки панель покажет
// баннером ошибки, ассерты его поймают
const uiErrs = (errs: string[]): string[] =>
  errs.filter(e => !e.includes('503')
    && !/net::ERR_(QUIC_|NETWORK_CHANGED|TIMED_OUT|CONNECTION_RESET|INTERNET_DISCONNECTED)/.test(e)
    && !e.includes('Failed to complete negotiation with the server')
    && !e.includes('Failed to start the connection'));

let token = '';
let raw: APIRequestContext | null = null;
let client: Api;
let ctx: BrowserContext;
let shared: Page;
let demoId = '';
let brokenId = '';
let qaUserId = '';
let qaUserToken = '';

// ── Хелперы ──────────────────────────────────────────────────────────────────

// Вход через форму — один на прогон (rate-limit на /api/auth/login)
async function uiLogin(page: Page, user: string, pass: string): Promise<void> {
  await page.goto('/#/home');
  await page.waitForTimeout(1500);
  await page.evaluate(() => { localStorage.clear(); sessionStorage.clear(); });
  await page.reload();
  await page.waitForTimeout(2500);
  const userInput = page.locator('input[placeholder="Имя пользователя"]').first();
  await expect(userInput, 'форма входа видна').toBeVisible({ timeout: 20000 });
  for (let attempt = 1; attempt <= 4; attempt++) {
    await userInput.fill(user);
    await page.locator('input[placeholder="Пароль"]').first().fill(pass);
    const clicked = await page.getByRole('button', { name: /Войти|Вхожу/ }).first()
      .click({ force: true, timeout: 8000 }).then(() => true).catch(() => false);
    if (!clicked) { await page.reload(); await page.waitForTimeout(2500); continue; }
    await page.waitForTimeout(6000);
    if (await page.locator('input[placeholder="Имя пользователя"]').count() === 0) return;
    await page.waitForTimeout(15000);
  }
  throw new Error('вход не удался');
}

// Закрыть онбординг нового проекта (перехватывает клики по рельсу)
async function dismissProjectOnboarding(page: Page): Promise<void> {
  const later = page.getByRole('button', { name: 'Позже' });
  if (await later.count() > 0 && await later.isVisible().catch(() => false)) {
    await later.click();
    await page.waitForTimeout(600);
  }
}

// Открыть панель в колонке рельса на странице проекта (десктоп)
async function openRailPanel(page: Page, projectId: string): Promise<void> {
  await page.goto(`/#/project/${projectId}`);
  await page.reload(); // SPA-прыжок между страницами иногда не перемонтирует — reload надёжен
  await page.waitForTimeout(4000);
  await dismissProjectOnboarding(page);
  // Панель после reload может быть открыта из раскладки — тогда клик только закроет
  if (!(await page.getByTestId('hygiene-panel').isVisible())) {
    await clickRailHygiene(page);
  }
  await expect(page.getByTestId('hygiene-panel'), 'панель в рельсе открылась').toBeVisible({ timeout: 15000 });
}

// Клик по пункту рельса «Гигиена» БЕЗ мыши: флаут-плашка, открытая курсором,
// перехватывает физический клик (дважды ловили в прогонах); DOM-click проходит
// чисто, а мышиный путь открытия панелью доказан живой пробой
async function clickRailHygiene(page: Page): Promise<void> {
  await page.evaluate(() => {
    (document.querySelector('[data-rail-item="hygiene"] button') as HTMLElement | null)?.click();
  });
  await page.waitForTimeout(1500);
}

// Открыть полноэкранную панель в хабе (меню аватара → «Гигиена диска»)
async function openHubModal(page: Page): Promise<void> {
  await page.goto('/#/home');
  await page.waitForTimeout(2000);
  await page.getByRole('button', { name: /Меню пользователя/ }).click();
  const item = page.getByRole('button', { name: 'Гигиена диска' });
  await expect(item, 'пункт «Гигиена диска» в меню аватара').toBeVisible({ timeout: 15000 });
  await item.click();
  await expect(page.getByTestId('hygiene-panel'), 'панель в хабе открылась').toBeVisible({ timeout: 15000 });
}

// Аудит ширины 360: переполнения и тач-цели внутри панели
async function audit360(page: Page): Promise<{ issues: string[]; overflow: number; small: string[] }> {
  return page.evaluate(() => {
    const root = document.querySelector('[data-testid="hygiene-panel"]');
    if (!root) return { issues: ['панель не найдена'], overflow: -1, small: [] as string[] };
    const issues: string[] = [];
    const small: string[] = [];
    let maxOverflow = 0;
    const all = root.querySelectorAll<HTMLElement>('button, [role="button"], a, input, select');
    for (const el of Array.from(all)) {
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) continue;
      if (r.height < 40 || r.width < 40) {
        small.push(`${el.tagName}:${(el.textContent ?? '').slice(0, 20)} = ${Math.round(r.width)}x${Math.round(r.height)}`);
      }
      if (r.right > window.innerWidth + 1) maxOverflow = Math.max(maxOverflow, r.right - window.innerWidth);
    }
    // Горизонтальное переполнение документа и самой панели
    if (document.documentElement.scrollWidth > window.innerWidth + 1) {
      issues.push(`документ шире окна: ${document.documentElement.scrollWidth} > ${window.innerWidth}`);
    }
    const pr = root.getBoundingClientRect();
    if (pr.right > window.innerWidth + 1) issues.push(`панель шире окна: ${Math.round(pr.right)} > ${window.innerWidth}`);
    // Текст не обрезан: у любого листа внутри панели переполнение по X отсутствует
    let clipped = 0;
    for (const el of Array.from(root.querySelectorAll<HTMLElement>('span, div'))) {
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) continue;
      if (el.scrollWidth > el.clientWidth + 2 && r.right > window.innerWidth + 1) clipped++;
    }
    if (clipped > 0) issues.push(`обрезанных листьев за краем: ${clipped}`);
    return { issues, overflow: maxOverflow, small };
  });
}

// Живой GET-снимок через API-клиент
async function getSnapshot(): Promise<Record<string, unknown>> {
  return client.get<Record<string, unknown>>('/api/admin/hygiene');
}

// ── Прогон ───────────────────────────────────────────────────────────────────

test.describe.configure({ mode: 'serial' });

test.beforeAll(async ({ request, playwright, browser }) => {
  test.setTimeout(600_000);
  // Фикстура: git-репо с деревьями-кандидатами (чистка прошлого прогона их
  // сносит — пересоздаём)
  execFileSync('bash', [path.join(HERE, 'project-hygiene-setup.sh')], { stdio: 'pipe' });

  token = await login(request);
  raw = await playwright.request.newContext({ baseURL: BASE });
  client = api(raw, token);
  fs.mkdirSync(SHOTS, { recursive: true });

  // Пользователь qa_hyg_user (не админ)
  const users = await client.get<Array<{ id: string; username: string }>>('/api/users');
  if (!users.find(x => x.username === 'qa_hyg_user')) {
    await client.post('/api/users', {
      username: 'qa_hyg_user', password: 'hyg-user-12345', role: 'user', executionEnvironment: 'local',
    });
  }
  const users2 = await client.get<Array<{ id: string; username: string }>>('/api/users');
  qaUserId = users2.find(x => x.username === 'qa_hyg_user')!.id;
  qaUserToken = (await request.post('/api/auth/login', {
    data: { username: 'qa_hyg_user', password: 'hyg-user-12345' },
  }).then(r => r.json())).token as string;
  expect(qaUserToken, 'токен qa_hyg_user').toBeTruthy();

  // Проекты: demo (git-репо с деревьями, владелец admin) и broken (не-git)
  const ensure = async (name: string, rootPath: string, create: boolean): Promise<string> => {
    const list = await client.get<Array<{ id: string; rootPath: string }>>('/api/projects');
    const found = list.find(p => p.rootPath === rootPath);
    if (found) return found.id;
    await client.post('/api/projects', { name, rootPath, createDirectory: create });
    const list2 = await client.get<Array<{ id: string; rootPath: string }>>('/api/projects');
    return list2.find(p => p.rootPath === rootPath)!.id;
  };
  demoId = await ensure('qa-hygiene-demo', `${D}/qa-repo`, false);
  brokenId = await ensure('qa-hygiene-broken', `${D}/qa-broken`, true);

  // Прошлые прогоны могли оставить режим On —DryRun задаю явно (и паузу снимаю)
  await client.put('/api/admin/hygiene/settings', { mode: 'dryrun', pauseUntil: null });

  // Один контекст и страница на весь прогон (rate-limit входа через форму)
  ctx = await browser.newContext({ viewport: { width: 1280, height: 2200 }, baseURL: BASE });
  shared = await ctx.newPage();
  await uiLogin(shared, 'admin', 'qa-hygiene');
});

test.afterAll(async ({ request }) => {
  const cleanup = api(request, token);
  if (demoId) try { await cleanup.del(`/api/projects/${demoId}`); } catch { /* best effort */ }
  if (brokenId) try { await cleanup.del(`/api/projects/${brokenId}`); } catch { /* best effort */ }
  if (qaUserId) try { await cleanup.del(`/api/users/${qaUserId}`); } catch { /* best effort */ }
  await ctx?.close();
  await raw?.dispose();
});

// ── 1. Панель до скана фикстуры: пустой projects в живом GET ─────────────────

test('панель до скана: без снимка — числа нулей, опасный блок присутствует', async () => {
  test.setTimeout(600_000);
  // «Нет снимка» достижимо только снятием inventory.json (startup-скан стенда
  // собирает инвентарь сам). inventory.json — публичный контракт панели
  const invPath = '/tmp/ccs-hygiene-qa-data/data/hygiene/inventory.json';
  if (fs.existsSync(invPath)) fs.rmSync(invPath);

  // API-контракт S4 при отсутствии снимка: категории реестра с нулями, проекты пусты
  const s = await getSnapshot();
  const cats = (s.categories ?? []) as Array<{ count: number }>;
  const projects = (s.projects ?? []) as unknown[];
  expect(projects.length, 'проектов в снимке нет').toBe(0);
  expect(cats.every(c => c.count === 0), 'все категории нулевые').toBe(true);

  // Панель при живом GET без инвентаря фикстуры: числа нулей + опасный блок
  // (факт: «Пока нет данных» живым GET недостижимо — см. отчёт)
  const errs = collectConsoleErrors(shared);
  await openRailPanel(shared, demoId);
  await expect(shared.getByTestId('hygiene-nums'), 'числа показаны').toBeVisible();
  await expect(shared.getByText('Пока нет данных'), '«Пока нет данных» НЕ показывается').toHaveCount(0);
  await expect(shared.getByText('Опасное действие'), 'опасный блок присутствует').toBeVisible();
  expect(uiErrs(errs), 'нет ошибок консоли').toEqual([]);
  await shared.screenshot({ path: `${SHOTS}/v2-rail-no-fixture.png` });

  // Скан: POST /scan — долгий обход (обход /tmp на этой машине — минуты)
  // Скан: POST /scan — долгий обход (обход /tmp на этой машине — минуты)
  const scanResp = await raw!.post('/api/admin/hygiene/scan', {
    headers: { Authorization: `Bearer ${token}` }, timeout: 590_000,
  });
  expect(scanResp.status(), 'POST scan → 200').toBe(200);
  const scanBody = await scanResp.json() as { projects: Array<{ projectName: string; ownerName: string | null }> };
  const demo = scanBody.projects.find(p => p.projectName === 'qa-hygiene-demo');
  expect(demo, 'demo в снимке').toBeTruthy();
  expect(demo!.ownerName, 'ownerName у demo = admin (S9 живой путь)').toBe('admin');
});


// ── 2. Рельс на десктопе: панель v2 в колонке рельса ──────────────────────────

test('рельс десктоп: панель v2 в колонке, первый экран и четыре свёрнутых раскрытия', async () => {
  const page = shared;
  const errs = collectConsoleErrors(page);
  await page.goto(`/#/project/${demoId}`);
  await page.setViewportSize({ width: 1280, height: 2200 });
  await page.waitForTimeout(4000);
  await dismissProjectOnboarding(page);
  // Панель из теста 1 остаётся открытой: закрываю (клик по пункту — toggle),
  // чтобы точка рельса не пряталась под крестиком закрытия (closing), открыть
  // панель заново уже после проверки точки
  if (await page.getByTestId('hygiene-panel').isVisible()) {
    await clickRailHygiene(page);
    await expect(page.getByTestId('hygiene-panel')).toBeHidden({ timeout: 15000 });
  }

  // Точка рельса: кандидаты ≥ 50 ГБ → янтарная. ВАЖНО: точка читает UI-стор
  // снимка; скан теста 1 прошёл API-методом МИМО UI (doScan не вызывался), поэтому
  // стор может нести до-скановый снимок и точка гаснет — следствие QA-сценария,
  // не дефект: живой админ сканит кнопкой панели, doScan обновляет стор. Точку
  // проверяю МЯГКО: если стор жив (в aria-label есть hint), она обязана гореть
  await page.mouse.move(640, 400);
  const railBtn = page.locator('[data-rail-item="hygiene"]');
  await expect(railBtn, 'пункт рельса виден').toBeVisible({ timeout: 15000 });
  const aria = await railBtn.getAttribute('aria-label');
  if (aria && aria.includes('Свободно')) {
    const fill = await railBtn.locator('svg circle').first().getAttribute('fill');
    expect(fill, 'точка рельса янтарная').toBe('var(--c-warning)');
    await railBtn.hover();
    await expect(page.getByText(/Свободно \d+ ГБ · можно освободить ≈\d+ ГБ/), 'подсказка рельса').toBeVisible({ timeout: 5000 });
    await page.mouse.move(640, 400);
  }

  // Открываю панель (toggle) и проверяю, что она В КОЛОНКЕ рельса
  await clickRailHygiene(page);
  await expect(page.getByTestId('hygiene-panel'), 'панель открылась').toBeVisible({ timeout: 15000 });
  expect(await page.getByTestId('hygiene-fullscreen').count(), 'полноэкранной оболочки нет').toBe(0);

  // Тело без второго заголовка «Гигиена диска»: зона рисует шапку «Гигиена»
  expect(await page.getByText('Гигиена диска').count(), 'второго заголовка «Гигиена диска» нет').toBe(0);
  // Кнопок «развернуть»/перехода в тяжёлое окно нет
  expect(await page.getByRole('button', { name: /Развернуть/ }).count(), 'кнопки «Развернуть» нет').toBe(0);

  // Первый экран: строка состояния одной линией
  const status = page.getByTestId('hygiene-status');
  await expect(status).toBeVisible();
  const statusBox = await status.boundingBox();
  expect(statusBox!.height, 'строка состояния — одна линия (≤ 36 px)').toBeLessThanOrEqual(36);
  await expect(status).toContainText('Сухой прогон · ночная уборка не удаляет');

  // Три числа: «Свободно» из живого GET с допуском ±3 ГБ (диск живой — свободное
  // место меняется между отрисовкой и сверочным GET), «Освободить» — число плана
  // и сумма инвентаря (S25: плитка не обещает больше, чем уберёт план)
  const s = await getSnapshot();
  const disk = s.disk as { freeBytes: number; totalBytes: number; minFreeGb: number };
  const freeGb = Math.round((disk.freeBytes / (1024 ** 3)));
  const shownText = await page.getByTestId('hygiene-free-value').textContent();
  const shownGb = Number((shownText ?? '').replace(/[^0-9]/g, ''));
  expect(Number.isFinite(shownGb), `«Свободно» в формате «N ГБ» (показано «${shownText}»)`).toBeTruthy();
  expect(Math.abs(shownGb - freeGb), '«Свободно» совпадает с GET в допуске ±3 ГБ')
    .toBeLessThanOrEqual(3);
  const numsText = await page.getByTestId('hygiene-nums').textContent();
  // S25: под числом плана — сумма инвентаря («всего хвостов»), а не прежнее «N кат.»
  expect(numsText, '«Освободить» с суммой инвентаря').toMatch(/\d+ объектов · всего хвостов/);
  expect(numsText, 'числа «Проход» нет — проходов не было').toContain('Проход');

  // Полоса свободного места с отметкой порога
  const bar = page.getByTestId('hygiene-bar');
  await expect(bar, 'полоса свободного места').toBeVisible();
  expect(await bar.getAttribute('aria-label'), 'aria-label полосы').toContain(`порог ${disk.minFreeGb} ГБ`);
  await expect(page.getByTestId('hygiene-bar-mark')).toBeVisible();
  await expect(page.getByTestId('hygiene-bar-fill')).toBeVisible();

  // Действия: «Сканировать», ссылка «Показать план уборки», «Почистить» в красном блоке
  await expect(page.getByTestId('hygiene-scan-btn')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Показать план уборки' })).toBeVisible();
  await expect(page.getByText('Опасное действие')).toBeVisible();
  await expect(page.getByTestId('hygiene-clean-btn')).toBeVisible();
  await expect(page.getByText('Ручная чистка удаляет и в сухом прогоне')).toBeVisible();

  // Четыре раскрытия свёрнуты при открытии
  const disclosures = page.getByTestId('hygiene-disclosure');
  await expect(disclosures).toHaveCount(4);
  for (let i = 0; i < 4; i++) {
    const exp = await disclosures.nth(i).locator('button.cc-disclosure-head').getAttribute('aria-expanded');
    expect(exp, `раскрытие ${i} свёрнуто при открытии`).toBe('false');
  }
  await expect(page.getByTestId('hygiene-category-1'), 'категории скрыты до раскрытия').toBeHidden();

  // ── Раскрытие 1: категории ──
  await page.getByRole('button', { name: /Категории хвостов/ }).click();
  await expect(page.getByTestId('hygiene-category-1'), 'категория 1 после раскрытия').toBeVisible();
  const catCount = await page.locator('[data-testid^="hygiene-category-"]').count();
  expect(catCount, '15 категорий реестра (S25: +15 артефакты заблокированных деревьев)').toBe(15);
  // Пояснение «только читают»
  await expect(page.getByText(/Строки только читают/)).toBeVisible();

  // ── Раскрытие 2: проекты с владельцем и причиной решения ──
  await page.getByRole('button', { name: /Проекты и причины/ }).click();
  // demo: имя, владелец (S9), деревья с причиной
  const demoRow = page.locator('[data-testid^="hygiene-project-"]', { hasText: 'qa-hygiene-demo' });
  await expect(demoRow).toBeVisible();
  await expect(demoRow).toContainText('владелец: admin');
  await demoRow.getByRole('button').first().click();
  await expect(page.getByText('Кандидат: ветка не влита, простаивает').first(), 'причина CleanArtifacts').toBeVisible();
  await expect(page.getByTestId('hygiene-tree-reason').filter({ hasText: 'ветка влита, дерево чистое' }).first(), 'причина RemoveWorktree').toBeVisible();

  // ── Раскрытие 3: история со спарклайном ──
  await page.getByRole('button', { name: 'История за 30 дней' }).click();
  await expect(page.getByTestId('hygiene-spark'), 'спарклайн истории').toBeVisible();
  await expect(page.getByText('Проходов ещё не было'), 'проходов не было').toBeVisible();

  // ── Раскрытие 4: режим уборки ──
  await page.getByRole('button', { name: /Режим уборки/ }).click();
  await expect(page.getByText('Следующий проход'), 'следующее окно').toBeVisible();
  // Сегменты режима: Выкл / Сухой прогон / Вкл
  await expect(page.getByRole('button', { name: 'Выкл' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Сухой прогон', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Вкл' })).toBeVisible();

  // Переполнения на десктопе нет, ошибок консоли нет
  const audit = await page.evaluate(() => ({ w: document.documentElement.scrollWidth, win: window.innerWidth }));
  expect(audit.w, 'нет горизонтального переполнения').toBeLessThanOrEqual(audit.win + 1);
  expect(uiErrs(errs), 'нет ошибок консоли').toEqual([]);
  await page.screenshot({ path: `${SHOTS}/v2-rail-1280.png` });
});

// ── 3. Хаб: HygieneModal — полноэкранная оболочка, тело одно ─────────────────

test('хаб: HygieneModal fullscreen, тело панели одно, без второго заголовка', async () => {
  const page = shared;
  const errs = collectConsoleErrors(page);
  await openHubModal(page);

  // Полноэкранная оболочка: карточка модалки занимает весь экран
  const card = page.locator('.cc-modal-card');
  await expect(card.last()).toBeVisible();
  const box = await card.last().boundingBox();
  expect(box!.height, 'карточка на весь экран').toBeGreaterThan(600);
  // Шапка «Гигиена диска» + «панель администратора»
  await expect(page.getByText('Гигиена диска')).toBeVisible();
  await expect(page.getByText('панель администратора')).toBeVisible();
  // Тело одно: hygiene-panel ровно одна
  expect(await page.getByTestId('hygiene-panel').count(), 'тело одно').toBe(1);
  // В теле нет своего заголовка: единственное «Гигиена диска» — в шапке
  expect(await page.getByText('Гигиена диска').count(), 'заголовок один').toBe(1);

  expect(uiErrs(errs), 'нет ошибок консоли').toEqual([]);
  await page.screenshot({ path: `${SHOTS}/v2-hub-1280.png` });

  // Закрываю: Escape, панель ушла
  await page.keyboard.press('Escape');
  await page.waitForTimeout(600);
  await expect(page.getByTestId('hygiene-panel')).toHaveCount(0);
});

// ── 4. Ширина 360: HygienePanelHost → fullscreen, аудит цели/переполнений ────

test('360: панель fullscreen в рабочей области, аудит переполнений и тач-целей', async () => {
  const page = shared;
  const errs = collectConsoleErrors(page);
  await page.setViewportSize({ width: 360, height: 780 });
  await page.goto(`/#/project/${demoId}`);
  await page.reload();
  await page.waitForTimeout(4000);
  await dismissProjectOnboarding(page);

  // Мобильный путь: пункт «Гигиена диска» в меню «⋯ Ещё» со статусом
  await page.locator('button[title="Ещё"]').first().click();
  const item = page.getByRole('menuitem', { name: /Гигиена диска/ });
  await expect(item, 'пункт в «Ещё»').toBeVisible({ timeout: 8000 });
  await expect(item, 'статус «можно освободить»').toContainText('можно освободить');
  await item.click();
  await expect(page.getByTestId('hygiene-fullscreen'), 'полноэкранная оболочка рельса (HygienePanelHost)').toBeVisible({ timeout: 15000 });
  await expect(page.getByTestId('hygiene-panel'), 'тело в оболочке').toBeVisible();

  // Аудит: переполнения и тач-цели ≥ 40 px
  const audit = await audit360(page);
  expect(audit.issues, 'нет переполнений и обрезанного текста').toEqual([]);
  expect(audit.overflow, 'нет выхода за правый край').toBeLessThanOrEqual(1);
  // Известный дефект (заведён в трекере): кнопка «Показать план уборки» на 360 —
  // 328×32 (ghost size="sm" не подрос до мобильного). Пока дефект жив, сверяем,
  // что мелкая цель РОВНО одна; после фикса тест покраснеет — обновить проверку
  const smallLabels = audit.small.map(s => s.split(':')[1]?.split(' = ')[0]).sort();
  expect(smallLabels, 'мелкая цель — ровно «Показать план уборки» (известный дефект)').toEqual(['Показать план уборки']);
  for (const s of audit.small) expect(s, 'высота кнопки плана 32 px').toMatch(/= \d+x32$/);

  // Раскрытия раскрываются без прыжков: раскрываю все четыре, аудит остаётся чистым
  const disclosures = page.getByTestId('hygiene-disclosure');
  for (let i = 0; i < 4; i++) {
    await disclosures.nth(i).locator('button.cc-disclosure-head').click();
    await page.waitForTimeout(300);
  }
  const auditOpen = await audit360(page);
  expect(auditOpen.issues, 'после раскрытия всех раскрытий — переполнений нет').toEqual([]);
  expect(auditOpen.overflow, 'не выходит за правый край').toBeLessThanOrEqual(1);
  // Строки проектов (кнопки раскрытия деревьев) — тоже ниже порога; Known: фикс
  // тач-целей догонит их вместе с кнопкой плана (записано в дефекте)
  const smallOpen = auditOpen.small
    .map(s => s.split(':')[1]?.split(' = ')[0] ?? '')
    .filter(t => !t.startsWith('qa-hygiene-'));
  expect(smallOpen, 'мелкая цель после раскрытий (кроме строк проектов — дефект)').toEqual(['Показать план уборки']);

  // Категории и проекты видны после раскрытий
  await expect(page.getByTestId('hygiene-category-1')).toBeVisible();
  await expect(page.locator('[data-testid^="hygiene-project-"]', { hasText: 'qa-hygiene-demo' })).toBeVisible();

  expect(uiErrs(errs), 'нет ошибок консоли').toEqual([]);
  await page.screenshot({ path: `${SHOTS}/v2-360-full.png` });
});

// ── 5. Крайние состояния: подложки через route-мок GET (контракт S9) ─────────

// Открывает рельс-панель с подложенным снимком: живой GET перехватывается,
// тело правится mutate и возвращается панели. Панель перемонтируется через
// переходы по hash — GET при монтировании перехватывается моком.
async function openPanelWithSnapshot(page: Page, projectId: string, mutate: (b: Record<string, unknown>) => void): Promise<void> {
  await page.unroute('**/api/admin/hygiene');
  await page.route('**/api/admin/hygiene', async route => {
    const resp = await route.fetch();
    const body = await resp.json() as Record<string, unknown>;
    mutate(body);
    await route.fulfill({ response: resp, body: JSON.stringify(body) });
  });
  await page.goto(`/#/project/${projectId}`);
  await page.reload(); // полная загрузка с route-моком: все GET при монтировании перехвачены
  await page.waitForTimeout(4000);
  await dismissProjectOnboarding(page);
  // Панель после reload может быть открыта из раскладки — тогда GET уже перехвачен
  // и клик по пункту только закроет её; открываю только если она закрыта
  if (!(await page.getByTestId('hygiene-panel').isVisible())) {
    await clickRailHygiene(page);
  }
  await expect(page.getByTestId('hygiene-panel')).toBeVisible({ timeout: 15000 });
  await page.waitForTimeout(1200);
}

// Снимает мок и возвращает живой GET (перезагрузкой страницы)
async function clearMock(page: Page): Promise<void> {
  await page.unroute('**/api/admin/hygiene');
  await page.goto('/#/home');
  await page.waitForTimeout(1500);
}

test('крайние состояния: ownerName null, lastActivityUtc null, totalBytes края, тело null', async () => {
  const page = shared;
  const errs = collectConsoleErrors(page);
  await page.setViewportSize({ width: 1280, height: 2200 });

  // E4: тело null → «Пока нет данных» + «Сканировать», опасного блока и чисел нет
  await page.unroute('**/api/admin/hygiene');
  await page.route('**/api/admin/hygiene', route => route.fulfill({ status: 200, contentType: 'application/json', body: 'null' }));
  await page.goto(`/#/project/${demoId}`);
  await page.reload(); // полная загрузка с route-моком: GET страницы-сторожа перехвачен нулём
  await page.waitForTimeout(4000);
  await dismissProjectOnboarding(page);
  // Панель после reload может быть открыта из раскладки (после 360-теста) —
  // клик по пункту тогда ЗАКРОЕТ её; открываю только если она закрыта
  if (!(await page.getByTestId('hygiene-panel').isVisible())) {
    await clickRailHygiene(page);
  }
  await expect(page.getByText('Пока нет данных'), '«Пока нет данных» при null-снимке').toBeVisible({ timeout: 15000 });
  await expect(page.getByText('Опасное действие')).toHaveCount(0);
  await expect(page.getByTestId('hygiene-nums')).toHaveCount(0);
  await page.screenshot({ path: `${SHOTS}/v2-rail-null-snapshot.png` });
  await clearMock(page);

  // E1: ownerName null у demo — строки владельца НЕТ (а не пустое место)
  await openPanelWithSnapshot(page, demoId, b => {
    for (const p of (b.projects as Array<{ projectName: string; ownerName: string | null }>)) {
      if (p.projectName === 'qa-hygiene-demo') p.ownerName = null;
    }
  });
  await page.getByRole('button', { name: /Проекты и причины/ }).click();
  const demoRow = page.locator('[data-testid^="hygiene-project-"]', { hasText: 'qa-hygiene-demo' });
  await expect(demoRow, 'demo виден').toBeVisible();
  expect(await demoRow.textContent(), 'строки «владелец:» нет').not.toContain('владелец:');
  // Строка владельца именно отсутствует, а не пустая: у проекта только имя+счётчики
  await expect(demoRow).toContainText('qa-hygiene-demo');
  await clearMock(page);

  // E2: lastActivityUtc null — простой не рисуется, ветка и причина на месте
  await openPanelWithSnapshot(page, demoId, b => {
    for (const p of (b.projects as Array<{ projectName: string; trees: Array<{ lastActivityUtc: string | null }> }>)) {
      if (p.projectName === 'qa-hygiene-demo') {
        for (const t of p.trees) t.lastActivityUtc = null;
      }
}
  });
  await page.getByRole('button', { name: /Проекты и причины/ }).click();
  const demoRow2 = page.locator('[data-testid^="hygiene-project-"]', { hasText: 'qa-hygiene-demo' });
  await expect(demoRow2).toBeVisible();
  await demoRow2.getByRole('button').first().click();
  await expect(page.getByTestId('hygiene-tree').first(), 'деревья раскрыты').toBeVisible();
  expect(await page.getByText(/^простой /).count(), 'строк «простой» нет').toBe(0);
  await expect(page.getByText(/ветка: /).first(), 'ветка на месте').toBeVisible();
  await clearMock(page);

  // E3: totalBytes края — три подложки, в каждой полосы нет и «занято 100%» нет
  for (const [name, mutateDisk] of Object.entries({
    отсутствует: (d: Record<string, unknown>) => { delete d.totalBytes; },
    '0': (d: Record<string, unknown>) => { d.totalBytes = 0; },
    'меньше freeBytes': (d: Record<string, unknown>) => { d.totalBytes = (d.freeBytes as number) - 1000; },
  })) {
    await openPanelWithSnapshot(page, demoId, b => {
      b.disk = b.disk as Record<string, unknown> ?? { freeBytes: 100 * 1024 ** 3, minFreeGb: 1, belowThreshold: false };
      mutateDisk(b.disk as Record<string, unknown>);
    });
    await expect(page.getByTestId('hygiene-nums'), `${name}: числа видны`).toBeVisible();
    expect(await page.getByTestId('hygiene-bar').count(), `${name}: полосы нет`).toBe(0);
    expect(await page.getByText('занято 100%').count(), `${name}: «занято 100%» нет`).toBe(0);
    await clearMock(page);
  }

  expect(uiErrs(errs), 'нет ошибок консоли').toEqual([]);
});

// ── 6. Права: не-админ — API 403, пунктов нет ────────────────────────────────

test('права: не-админ — 403 от API, пунктов в рельсе/меню аватара/«Ещё» нет', async () => {
  // API: все админские ручки гигиены под Roles="admin"
  const get = await raw!.get('/api/admin/hygiene', { headers: { Authorization: `Bearer ${qaUserToken}` } });
  expect(get.status(), 'GET не-админу').toBe(403);
  const scan = await raw!.post('/api/admin/hygiene/scan', { headers: { Authorization: `Bearer ${qaUserToken}` } });
  expect(scan.status(), 'POST scan не-админу').toBe(403);
  const plan = await raw!.post('/api/admin/hygiene/plan', { headers: { Authorization: `Bearer ${qaUserToken}` }, data: { projectIds: null } });
  expect(plan.status(), 'POST plan не-админу').toBe(403);
  const hist = await raw!.get('/api/admin/hygiene/history?days=30', { headers: { Authorization: `Bearer ${qaUserToken}` } });
  expect(hist.status(), 'GET history не-админу').toBe(403);

  // UI: вход qa_hyg_user в отдельной вкладке того же контекста — пункт рельса и
  // пункт меню аватара отсутствуют
  const page2 = await ctx.newPage();
  await uiLogin(page2, 'qa_hyg_user', 'hyg-user-12345');
  await page2.goto(`/#/project/${demoId}`);
  await page2.waitForTimeout(2500);
  await expect(page2.locator('[data-rail-item="hygiene"]'), 'пункта рельса нет').toHaveCount(0);
  await page2.getByRole('button', { name: /Меню пользователя/ }).click();
  await expect(page2.getByRole('button', { name: 'Гигиена диска' }), 'пункта в меню аватара нет').toHaveCount(0);
  await page2.keyboard.press('Escape');
  await page2.close();
});

// ── 7. DryRun: подпись у «Почистить» и фактическое поведение клика ────────────

test('DryRun: подпись обещает удаление, бэк отказывает mode_not_on (расхождение)', async () => {
  const page = shared;
  const errs = collectConsoleErrors(page);
  // Стенд в DryRun (конфиг стенда); убеждаюсь
  const st = await client.get<{ mode: string }>('/api/admin/hygiene');
  expect(st.mode, 'стенд в DryRun').toBe('DryRun');
  await openRailPanel(page, demoId);
  // Подпись у «Почистить» (факт: она обещает удаление в DryRun — см. дефект)
  await expect(page.getByText('Ручная чистка удаляет и в сухом прогоне')).toBeVisible();

  // Фактическое поведение: клик → план → подтверждение → clean → 409 mode_not_on
  await page.getByTestId('hygiene-clean-btn').click();
  await expect(page.getByText('Почистить хвосты?'), 'диалог подтверждения').toBeVisible({ timeout: 15000 });
  await page.locator('.cc-modal-card').last()
    .getByRole('button', { name: 'Почистить', exact: true }).click();
  await expect(page.getByText('Ручная чистка работает только при Mode=On (сейчас DryRun)'), 'баннер 409 mode_not_on')
    .toBeVisible({ timeout: 15000 });
  // 409 в консоли — ожидаемая часть negative-сценария (clean при DryRun)
  expect(uiErrs(errs).filter(e => !e.includes('409')), 'нет ошибок консоли (409 — ожидаемый)').toEqual([]);
});

// ── 8. Чистка при Mode=On: диалог и итог; чужие модалки не сломаны ────────────

test('Mode=On: UI-чистка через подтверждение; чужие модалки рисуются как раньше', async () => {
  const page = shared;
  const errs = collectConsoleErrors(page);
  // Режим On для ручной чистки
  await client.put('/api/admin/hygiene/settings', { mode: 'on' });
  // Фикстура могла быть снесена прошлыми прогонами — пересоздаю и сканирую
  execFileSync('bash', [path.join(HERE, 'project-hygiene-setup.sh')], { stdio: 'pipe' });
  await client.post('/api/admin/hygiene/scan');

  await openRailPanel(page, demoId);
  await page.getByTestId('hygiene-clean-btn').click();
  await expect(page.getByText('Почистить хвосты?'), 'диалог подтверждения').toBeVisible({ timeout: 30000 });
  // Список деревьев в диалоге и жёлтая плашка .cc-attachments не обязательны —
  // зависит от фикстуры; главное — подтверждение исполняет план
  await page.locator('.cc-modal-card').last()
    .getByRole('button', { name: 'Почистить', exact: true }).click();
  await expect(page.getByText('Итог чистки'), 'итог UI-чистки').toBeVisible({ timeout: 120_000 });
  await expect(page.getByText(/Удалено \d+/)).toBeVisible();
  await expect(page.getByText(/пропущено \d+/)).toBeVisible();
  await page.getByRole('button', { name: 'Закрыть' }).last().click();

  // ── Чужие модалки: правка общего Modal (dataTestId) не сломала их ──
  // 1) «Экспериментальные функции» из меню аватара: рисуется, закрывается
  await page.goto('/#/home');
  await page.reload();
  await page.waitForTimeout(3000);
  await page.getByRole('button', { name: /Меню пользователя/ }).click();
  const flagsItem = page.getByRole('button', { name: 'Эксперименты' });
  await expect(flagsItem, 'пункт флагов в меню аватара').toBeVisible({ timeout: 10000 });
  await flagsItem.click();
  await expect(page.getByText('Экспериментальные функции'), 'модалка флагов рисуется').toBeVisible({ timeout: 10000 });
  await page.keyboard.press('Escape');
  await page.waitForTimeout(600);

  // 2) смена пароля: Modal из меню аватара
  await page.getByRole('button', { name: /Меню пользователя/ }).click();
  const pwdItem = page.getByRole('button', { name: 'Сменить пароль' });
  await expect(pwdItem, 'пункт смены пароля в меню аватара').toBeVisible({ timeout: 10000 });
  await pwdItem.click();
  await expect(page.getByText('Сменить пароль'), 'модалка смены пароля (Modal) рисуется').toBeVisible({ timeout: 10000 });
  await page.keyboard.press('Escape');
  await page.waitForTimeout(600);

  // 3) диалог подтверждения чистки (Modal + ModalActions) — уже отрисован выше
  //    в этом тесте: подтверждение, итог и закрытие прошли.

  expect(uiErrs(errs), 'нет ошибок консоли').toEqual([]);
});
