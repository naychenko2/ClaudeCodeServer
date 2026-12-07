// QA-приёмка «Гигиены диска» (задача cdc044c3), фаза 1: стенд Enabled=true, Mode=DryRun.
// Доступ, точка рельса, панель, сухой прогон, чистка (removed/cleaned/skipped), пауза,
// CAS плана, устойчивость. Фаза 2 (Enabled=false) — project-hygiene-off.qa.spec.ts.
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type APIRequestContext, type BrowserContext, type Page } from '@playwright/test';
import { api, collectConsoleErrors, login, type Api } from './helpers';
import { D, SHOTS, makeBusy, killBusy, treeDigest } from './project-hygiene-helpers';

const HERE = path.dirname(fileURLToPath(import.meta.url));

let token = '';
let raw: APIRequestContext | null = null;
let client: Api;
const BASE = process.env.PLAYWRIGHT_BASE_URL || 'http://127.0.0.1:5614';
// Один контекст и страница на весь прогон: вход через форму бьёт по rate-limit,
// десяток входов съедает время тестов (и это не то, что мы проверяем).
let ctx: BrowserContext;
let shared: Page;
let demoId = '';
let brokenId = '';
let qaUserId = '';
let qaUserToken = '';
let digestRepoBefore = '';
let digestTreesBefore = '';

test.beforeAll(async ({ request, playwright, browser }) => {
  // Скан обходит весь системный /tmp (33k записей на этой машине) — идёт минуты,
  // поэтому хуку нужен свой потолок
  test.setTimeout(600_000);
  // Фикстура: git-репо с тремя деревьями-кандидатами (чистка прошлого прогона
  // сносит их — пересоздаём, чтобы прогон был воспроизводимым)
  execFileSync('bash', [path.join(HERE, 'project-hygiene-setup.sh')], { stdio: 'pipe' });

  token = await login(request);
  // Своё API-контекст: request из beforeAll в тестах переиспользовать нельзя
  raw = await playwright.request.newContext({ baseURL: BASE });
  client = api(raw, token);
  fs.mkdirSync(SHOTS, { recursive: true });

  // Пользователь qa_hyg_user (не админ)
  const users = await client.get<Array<{ id: string; username: string }>>('/api/users');
  let u = users.find(x => x.username === 'qa_hyg_user');
  if (!u) {
    await client.post('/api/users', {
      username: 'qa_hyg_user', password: 'hyg-user-12345', role: 'user', executionEnvironment: 'local',
    });
  }
  const users2 = await client.get<Array<{ id: string; username: string }>>('/api/users');
  qaUserId = users2.find(x => x.username === 'qa_hyg_user')!.id;
  qaUserToken = (await request.post('/api/auth/login', {
    data: { username: 'qa_hyg_user', password: 'qa-hygiene' },
  }).then(r => r.json())).token as string;
  expect(qaUserToken, 'токен qa_hyg_user').toBeTruthy();

  // Проекты: demo (git-репо с деревьями) и broken (не-git — ошибка проекта в снимке)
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

  // Снимок инвентаря: до плана (plan делает prune висячих записей)
  await client.post('/api/admin/hygiene/scan');

  // Режим On — чтобы ручная чистка была доступна (в конфиге стенда Mode=DryRun).
  // Паузы нет: предыдущий прогон мог оставить оверрайд.
  await client.put('/api/admin/hygiene/settings', { mode: 'on', pauseUntil: null });

  digestRepoBefore = treeDigest(`${D}/qa-repo`);
  digestTreesBefore = treeDigest(`${D}/qa-trees`);

  // Общий контекст и страница: вход через форму один на весь прогон (rate-limit).
  // baseURL обязателен: page.goto('/#/home') без него невалиден.
  ctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, baseURL: BASE });
  shared = await ctx.newPage();
  await uiLogin(shared, 'admin', 'qa-hygiene');
});

test.afterAll(async ({ request }) => {
  killBusy();
  await ctx?.close();
  const cleanup = api(request, token);
  if (demoId) try { await cleanup.del(`/api/projects/${demoId}`); } catch { /* best effort */ }
  if (brokenId) try { await cleanup.del(`/api/projects/${brokenId}`); } catch { /* best effort */ }
  if (qaUserId) try { await cleanup.del(`/api/users/${qaUserId}`); } catch { /* best effort */ }
  await raw?.dispose();
});

// Вход через форму (init-скрипт с токеном на стенде не выживает). Один вход на весь
// прогон: rate-limit на /api/auth/login иначе съедает время тестов.
async function uiLogin(page: import('@playwright/test').Page, user: string, pass: string): Promise<void> {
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

// Открыть панель «Гигиена диска» через меню аватара (путь доступен и на мобиле).
// Навигация на #/home сбрасывает модалки предыдущего сценария: иначе клик по меню
// упирается в оверлей открытой панели и тест висит до таймаута.
async function openHygieneViaAvatar(page: import('@playwright/test').Page): Promise<void> {
  // Закрыть всё, что могло остаться открытым (панель, шторку «Ещё»): навигация по
  // hash не размонтирует оверлеи, и клик по меню аватара упирается в них (тест виснет).
  await page.keyboard.press('Escape');
  await page.waitForTimeout(400);
  await page.keyboard.press('Escape');
  await page.waitForTimeout(400);
  await page.goto('/#/home');
  await page.waitForTimeout(1200);
  await page.getByRole('button', { name: /Меню пользователя/ }).click();
  const item = page.getByRole('button', { name: 'Гигиена диска' });
  await expect(item, 'пункт «Гигиена диска» в меню аватара').toBeVisible({ timeout: 15000 });
  await item.click();
  await expect(page.getByText('Категории хвостов'), 'панель открылась').toBeVisible({ timeout: 15000 });
}


// ── Сценарии 1–2: доступ и точка рельса ─────────────────────────────────────

test('доступ: админ — пункт рельса, меню аватара, янтарная точка с подсказкой', async () => {
  const page = shared;
  // Рельс живёт на странице проекта; высокий viewport, чтобы «Гигиена» влезла в столбец
  await page.goto(`/#/project/${demoId}`);
  await page.setViewportSize({ width: 1280, height: 2200 });
  await page.waitForTimeout(2500);

  const railBtn = page.locator('[data-rail-item="hygiene"]');
  await expect(railBtn, 'пункт рельса виден админу').toBeVisible();

  // Точка янтарная: кандидатов ≥ 50 ГБ (sparse 60 ГБ в artifacts, решение != Skip)
  const fill = await railBtn.locator('svg circle').first().getAttribute('fill');
  expect(fill, 'точка рельса янтарная').toBe('var(--c-warning)');

  // Подсказка «Свободно X · можно освободить ≈Y» в плашке при наведении
  await railBtn.hover();
  await expect(page.getByText(/Свободно \d+ ГБ · можно освободить ≈\d+ ГБ/), 'подсказка рельса')
    .toBeVisible({ timeout: 5000 });

  // Меню аватара содержит «Гигиена диска»
  await page.getByRole('button', { name: /Меню пользователя/ }).click();
  await expect(page.getByRole('button', { name: 'Гигиена диска' })).toBeVisible();
  await page.keyboard.press('Escape');
});

test('доступ: обычный пользователь — пунктов нет, API 403', async ({ page }) => {
  // API-уровень: ручки гигиены под [Authorize(Roles="admin")]
  const r = await page.request.get('/api/admin/hygiene', { headers: { Authorization: `Bearer ${qaUserToken}` } });
  expect(r.status(), 'GET status не-админу').toBe(403);
  const s = await page.request.post('/api/admin/hygiene/scan', { headers: { Authorization: `Bearer ${qaUserToken}` } });
  expect(s.status(), 'POST scan не-админу').toBe(403);

  // UI: вход qa_hyg_user → ни рельса (в проекте), ни меню аватара
  await uiLogin(page, 'qa_hyg_user', 'qa-hygiene');
  await page.goto(`/#/project/${demoId}`);
  await page.waitForTimeout(2000);
  await expect(page.locator('[data-rail-item="hygiene"]'), 'пункта рельса нет').toHaveCount(0);
  await page.getByRole('button', { name: /Меню пользователя/ }).click();
  await expect(page.getByRole('button', { name: 'Гигиена диска' }), 'пункта в меню аватара нет').toHaveCount(0);
});

// ── Сценарий 2: панель — блоки, категории, проекты, история, темы, ширины ────

test('панель: 14 категорий с объёмами и режимами; проект раскрыт с причинами; история', async () => {
  const page = shared;
  await openHygieneViaAvatar(page);
  const errs = collectConsoleErrors(page);

  // Блок 2: категории — 14 строк, ключевые объёмы совпадают со снимком
  await expect(page.getByTestId('hygiene-categories')).toBeVisible();
  for (let id = 1; id <= 14; id++) {
    await expect(page.getByTestId(`hygiene-category-${id}`), `категория ${id}`).toBeVisible();
  }
  // Артефакты (категория 1): два дерева с bin/obj — artifacts и busy
  const cat1 = page.getByTestId('hygiene-category-1');
  await expect(cat1).toContainText('Артефакты простаивающего дерева');
  await expect(cat1).toContainText('2');

  // Блок 3: проекты — demo с деревьями; broken (не git) виден, но без деревьев:
  // git-ошибка в живом стенде даёт пустой список (WorktreeListAsync глотает отказ git),
  // метка «ошибка» в снимке — это перехват ИСКЛЮЧЕНИЯ (проверяется подложенным снимком
  // в отдельном тесте устойчивости)
  const projectsBox = page.getByTestId('hygiene-projects');
  await expect(projectsBox).toBeVisible();
  await expect(projectsBox.getByText('qa-hygiene-demo')).toBeVisible();
  await expect(projectsBox.getByText('qa-hygiene-broken')).toBeVisible();

  // Раскрытие проекта и причина решения у дерева
  await projectsBox.getByText('qa-hygiene-demo').first().click();
  await expect(page.getByText('ветка не влита, простаивает').first(), 'причина CleanArtifacts').toBeVisible({ timeout: 5000 });
  await expect(page.getByText('ветка влита, дерево чистое').first(), 'причина RemoveWorktree').toBeVisible();

  // Блок 4: история за 30 дней — до первого прохода пустая (панель не падает)
  await expect(page.locator('[aria-label="Освобождено по дням за 30 дней"]')).toBeVisible();

  // Ошибок консоли нет
  expect(errs, 'нет ошибок консоли').toEqual([]);
});

// Переключить тему без перезагрузки: тема — это data-theme на <html>, а цвета в
// design.ts — CSS-переменные (var(--c-...)), поэтому переключение мгновенное.
// Перезагрузка при открытой модалке вешает навигацию — проверено.
async function setTheme(page: import('@playwright/test').Page, mode: 'light' | 'dark'): Promise<void> {
  await page.evaluate((m) => {
    localStorage.setItem('theme-mode', m);
    document.documentElement.dataset.theme = m;
  }, mode);
  await page.waitForTimeout(600);
}

// Скриншоты панели: светлая/тёмная темы на 1280 и 360 (постановка требует 4 комбинации).
// Без fullPage: fixed-оверлей на fullPage-скриншоте даёт наложение страниц (артефакт).
test('панель: скриншоты светлая/тёмная, 1280/360', async () => {
  const page = shared;
  await test.step('1280 светлая', async () => {
    await page.setViewportSize({ width: 1280, height: 900 });
    await setTheme(page, 'light');
    await openHygieneViaAvatar(page);
    await page.waitForTimeout(1500); // анимация открытия: снимок во время неё с наложением
    await page.screenshot({ path: `${SHOTS}/panel-1280-light.png` });
  });

  await test.step('1280 тёмная', async () => {
    await setTheme(page, 'dark');
    await page.waitForTimeout(1500);
    await page.screenshot({ path: `${SHOTS}/panel-1280-dark.png` });
  });

  // 360: тот же путь через меню аватара
  await test.step('360 светлая', async () => {
    await page.setViewportSize({ width: 360, height: 780 });
    await page.waitForTimeout(800);
    await setTheme(page, 'light');
    await openHygieneViaAvatar(page);
    await page.waitForTimeout(1500);
    await page.screenshot({ path: `${SHOTS}/panel-360-light.png` });
  });

  await test.step('360 тёмная', async () => {
    await setTheme(page, 'dark');
    await page.waitForTimeout(1500);
    await page.screenshot({ path: `${SHOTS}/panel-360-dark.png` });
  });

  // Вернуть светлую тему и десктопный вьюпорт для следующих сценариев
  await page.setViewportSize({ width: 1280, height: 900 });
  await setTheme(page, 'light');
});

// Мобила 360: одна колонка, без переполнения. Тач-цели проверяются отдельным
// тестом: чипы-фильтры панели ниже порога 40 (дефект, заведён в трекере).
test('мобила 360: панель без переполнения', async () => {
  const page = shared;
  await page.setViewportSize({ width: 360, height: 780 });
  await openHygieneViaAvatar(page);

  const audit = await page.evaluate(() => {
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
    return { issues: issues.slice(0, 10), overflow: maxOverflow, small };
  });
  expect(audit.issues, 'нет горизонтального переполнения').toEqual([]);
  expect(audit.overflow, 'нет переполнения вправо').toBeLessThanOrEqual(1);
  // Тач-цели: ожидаем ≥ 40. Известный дефект (заведён в трекере): чипы-фильтры
  // панели — 27px. Пока дефект жив, сверяем, что мелкие цели — РОВНО эти три чипа:
  // после фикса тест покраснеет (список станет пустым) — сигнал обновить проверку.
  const chipLabels = audit.small.map(s => s.split(':')[1].split(' = ')[0]).sort();
  expect(chipLabels, 'мелкие цели — только чипы-фильтры (известный дефект)').toEqual([
    'защищено', 'кандидаты', 'ошибка',
  ]);
  for (const s of audit.small) expect(s, 'высота чипа 27px').toMatch(/= \d+x27$/);

  // Критерий c1: на 360 кнопка «Почистить» доступна (мобильная ветка таблицы)
  const cleanBtn = page.getByRole('button', { name: 'Почистить', exact: true }).first();
  await expect(cleanBtn, '«Почистить» на 360').toBeVisible();
  const box = await cleanBtn.boundingBox();
  expect(box!.width, 'кнопка не обрезана по ширине').toBeGreaterThan(0);
  expect(box!.x + box!.width, 'кнопка внутри экрана').toBeLessThanOrEqual(361);
});

// Мобильный путь: пункт «Гигиена диска» в меню «⋯ Ещё» воркспейса со статусом
test('мобила 360: меню «Ещё» — пункт Гигиена со статусом «можно освободить»', async () => {
  const page = shared;
  await page.setViewportSize({ width: 360, height: 780 });
  // Переход по hash не перезагружает страницу — оверлей прошлой панели остаётся
  // и перехватывает клики. Поэтому навигация с перезагрузкой.
  await page.goto(`/#/project/${demoId}`);
  await page.reload();
  await page.waitForTimeout(4000);

  await page.locator('button[title="Ещё"]').first().click();
  // В мобильном bottom-sheet пункт — role=menuitem, не button
  const item = page.getByRole('menuitem', { name: /Гигиена диска/ });
  await expect(item, 'пункт в «Ещё»').toBeVisible({ timeout: 8000 });
  await expect(item, 'статус янтарной точки').toContainText('можно освободить');

  // Шторку закрываем: иначе следующий сценарий кликает под ней и виснет
  await page.keyboard.press('Escape');
  await page.waitForTimeout(500);
});

// Свежий план уборки: тесты самодостаточны (порядок прогона не важен)
async function makePlan(): Promise<{ planId: string; items: Array<{ treePath: string; action: string; reason: string }> }> {
  return client.post('/api/admin/hygiene/plan', { projectIds: null });
}

// ── Сценарий 3: сухой прогон — план ничего не удаляет ───────────────────────

test('сухой прогон: план строится, дисковое состояние побайтово не меняется', async () => {
  const plan = await makePlan();
  expect(plan.planId, 'planId получен').toBeTruthy();
  const paths = plan.items.map(i => i.treePath).sort();

  // Ожидание: три кандидата из qa-hygiene-demo; висячая запись prune-ом убрана
  expect(paths, 'состав плана').toEqual([
    `${D}/qa-trees/artifacts`,
    `${D}/qa-trees/busy`,
    `${D}/qa-trees/merged`,
  ]);
  const byPath = Object.fromEntries(plan.items.map(i => [i.treePath, i.action]));
  expect(byPath[`${D}/qa-trees/artifacts`]).toBe('CleanArtifacts');
  expect(byPath[`${D}/qa-trees/busy`]).toBe('CleanArtifacts');
  expect(byPath[`${D}/qa-trees/merged`]).toBe('RemoveWorktree');

  // Ничего не удалено: дайджесты qa-repo и qa-trees до/после plan идентичны
  expect(treeDigest(`${D}/qa-repo`)).toBe(digestRepoBefore);
  expect(treeDigest(`${D}/qa-trees`)).toBe(digestTreesBefore);
});

// UI-диалог «Сухой прогон»: показывает состав плана, ничего не удаляет
test('UI: сухой прогон показывает план уборки', async () => {
  const page = shared;
  // Тесты самодостаточны: предыдущие мобильные сценарии оставили ширину 360
  await page.setViewportSize({ width: 1280, height: 2200 });
  await openHygieneViaAvatar(page);

  // Кнопка действия «Сухой прогон» — последняя с такой подписью (первая — сегмент режима)
  await page.getByRole('button', { name: 'Сухой прогон' }).last().click();
  await expect(page.getByText('Сухой прогон: план уборки'), 'диалог плана').toBeVisible({ timeout: 15000 });
  await expect(page.getByText(`${D}/qa-trees/artifacts`)).toBeVisible();
  await expect(page.getByText('ветка не влита, простаивает').first()).toBeVisible();
  await page.getByRole('button', { name: 'Закрыть' }).last().click();
});

// ── Сценарии 4–5: чистка и защиты (пауза, CAS плана) ────────────────────────

test('защиты: clean под паузой 409, смена режима паузу не снимает, null снимает', async () => {
  // Режим On (иначе clean откажет по режиму раньше, чем по паузе)
  await client.put('/api/admin/hygiene/settings', { mode: 'on' });
  const plan = await makePlan();
  // Пауза до +2 дней: clean отклоняется, план НЕ сгорает (проверка режима/паузы до занятия)
  const until = new Date(Date.now() + 2 * 24 * 3600 * 1000).toISOString();
  await client.put('/api/admin/hygiene/settings', { pauseUntil: until });
  const st1 = await client.get<{ pauseUntil: string | null }>('/api/admin/hygiene');
  expect(st1.pauseUntil, 'пауза поставлена').toBeTruthy();

  const c1 = await cleanExpect(plan.planId, 409);
  expect(c1, 'clean под паузой').toMatchObject({ status: 409, error: 'paused' });

  // Смена режима БЕЗ pauseUntil: пауза не снимается
  await client.put('/api/admin/hygiene/settings', { mode: 'dryrun' });
  const st2 = await client.get<{ pauseUntil: string | null; mode: string }>('/api/admin/hygiene');
  expect(st2.mode, 'режим DryRun').toBe('DryRun');
  expect(st2.pauseUntil, 'пауза осталась после смены режима').toBeTruthy();

  // Явный null снимает паузу
  await client.put('/api/admin/hygiene/settings', { pauseUntil: null });
  const st3 = await client.get<{ pauseUntil: string | null }>('/api/admin/hygiene');
  expect(st3.pauseUntil, 'пауза снята').toBeNull();

  // Возврат режима On для последующих сценариев
  await client.put('/api/admin/hygiene/settings', { mode: 'on' });
});

test('чистка: removed/cleaned/skipped по плану; CAS плана; план-не-найден', async () => {
  killBusy();
  // План строим ДО занятия дерева: занятое дерево исключается из плана
  // (SkipReason «занят процессом»), а пропуск с причиной даёт перепроверка
  // на этапе clean — объект занимают между планом и чисткой.
  const plan = await makePlan();
  makeBusy();
  await new Promise(r => setTimeout(r, 1500));

  const r = await client.post<{
    removed: string[]; cleaned: string[]; skipped: Array<{ path: string; reason: string }>;
    freedBytes: number; planId: string;
  }>('/api/admin/hygiene/clean', { planId: plan.planId });

  // Ровно три исхода: merged снесён, артефакты очищены, busy пропущен
  expect(r.removed, 'removed[] — только снесённые').toEqual([`${D}/qa-trees/merged`]);
  expect(r.cleaned, 'cleaned[] — дерево живо, мусор снесён').toEqual([`${D}/qa-trees/artifacts`]);
  expect(r.skipped, 'skipped с причиной').toHaveLength(1);
  expect(r.skipped[0].path).toBe(`${D}/qa-trees/busy`);
  expect(r.skipped[0].reason, 'причина — занят процессом').toContain('занят процессом');
  expect(r.freedBytes, 'освобождено > 0').toBeGreaterThan(0);
  expect(r.planId).toBe(plan.planId);

  // Дисковая фактура: merged исчез, артефакты снесены, sparse и исходник живы,
  // занятое дерево с артефактами не тронуто
  expect(fs.existsSync(`${D}/qa-trees/merged`), 'merged каталог исчез').toBe(false);
  expect(fs.existsSync(`${D}/qa-trees/artifacts/backend/Demo/bin`), 'bin снесён').toBe(false);
  expect(fs.existsSync(`${D}/qa-trees/artifacts/backend/Demo/obj`), 'obj снесён').toBe(false);
  expect(fs.existsSync(`${D}/qa-trees/artifacts/frontend/dist`), 'dist снесён').toBe(false);
  expect(fs.existsSync(`${D}/qa-trees/artifacts/frontend/node_modules`), 'node_modules снесён').toBe(false);
  expect(fs.existsSync(`${D}/qa-trees/artifacts/sparse.bin`), 'sparse не тронут').toBe(true);
  expect(fs.existsSync(`${D}/qa-trees/artifacts/file.txt`), 'исходник жив').toBe(true);
  expect(fs.existsSync(`${D}/qa-trees/busy/backend/Demo/bin/b.bin`), 'занятое дерево не тронуто').toBe(true);

  // CAS плана: второй clean того же плана — 409 plan_used
  const again = await cleanExpect(plan.planId, 409);
  expect(again.error, 'второй clean').toBe('plan_used');

  // Левый id — 404 plan_not_found
  const missing = await cleanExpect('00000000000000000000000000000000', 404);
  expect(missing.error).toBe('plan_not_found');
});

// UI-поток чистки: кнопка «Почистить» → подтверждение → итог. Тест самодостаточен:
// пересоздаёт фикстуру (предыдущий сценарий уже чистил) и заново сканирует.
test('UI: чистка через кнопку — подтверждение и итог', async () => {
  execFileSync('bash', [path.join(HERE, 'project-hygiene-setup.sh')], { stdio: 'pipe' });
  killBusy();
  makeBusy();
  await new Promise(r => setTimeout(r, 1200));
  await client.post('/api/admin/hygiene/scan');

  const page = shared;
  // Общая страница shared к этому моменту осталась на ширине 360 (предыдущие
  // мобильные сценарии); модалка на мобиле рендерится без класса .cc-modal-card,
  // поэтому для диалога подтверждения возвращаем десктопную ширину.
  await page.setViewportSize({ width: 1280, height: 2200 });
  await openHygieneViaAvatar(page);
  // Кнопка «Почистить» в таблице категорий: у Button проп называется dataTestId,
  // поэтому data-testid="hygiene-clean-btn" из панели в DOM не попадает (дефект).
  await page.getByRole('button', { name: 'Почистить', exact: true }).first().click();
  await expect(page.getByText('Почистить хвосты?'), 'диалог подтверждения').toBeVisible({ timeout: 15000 });
  // Класс .cc-modal-card есть и у самой панели, и у диалога — берём последнюю карточку.
  await page.locator('.cc-modal-card').last()
    .getByRole('button', { name: 'Почистить', exact: true }).click();
  await expect(page.getByText('Итог чистки'), 'итог UI-чистки').toBeVisible({ timeout: 60000 });
  // merged снесён (удалено 1). Занятое дерево в этот раз НЕ попало в план:
  // снимок сделан после makeBusy(), а планировщик исключает занятые деревья
  // (SkipReason на этапе плана). Пропуск с причиной проверяет API-сценарий
  // «чистка: removed/cleaned/skipped», где план строится ДО занятия.
  await expect(page.getByText(/Удалено 1/)).toBeVisible();
  await expect(page.getByText(/пропущено 0/), 'занятое дерево не попало в план').toBeVisible();
  expect(fs.existsSync(`${D}/qa-trees/busy/backend/Demo/bin/b.bin`), 'занятое дерево живо').toBe(true);
  await page.getByRole('button', { name: 'Закрыть' }).last().click();
});

// ── Сценарий 6: устойчивость — история, снимок не раскрывает чаты ────────────

// Живой путь «проект с ошибкой» на стенде недостижим: git-ошибка в
// WorktreeListAsync превращается в пустой список (не в исключение), а метка Error
// в снимке ставится только при исключении. Проверяем ветку подложенным снимком:
// data/hygiene/inventory.json — публичный контракт панели, её читает GetStatus.
test('устойчивость: проект с ошибкой в снимке — плашка есть, панель не падает', async () => {
  // Снимок инвентаря лежит в каталоге данных стенда (не в каталоге фикстуры)
  const invPath = '/tmp/ccs-hygiene-qa-data/data/hygiene/inventory.json';
  const original = fs.readFileSync(invPath, 'utf8');
  try {
    const snap = JSON.parse(original);
    snap.Projects = (snap.Projects ?? []).map((p: { ProjectName: string }) => (
      p.ProjectName === 'qa-hygiene-demo'
        ? { ...p, Error: 'git worktree list: сбой чтения', Trees: [] }
        : p
    ));
    fs.writeFileSync(invPath, JSON.stringify(snap));

    const page = shared;
    await openHygieneViaAvatar(page);
    await expect(
      page.getByText('Список деревьев проекта получить не удалось'),
      'плашка ошибки проекта',
    ).toBeVisible({ timeout: 10000 });
    // Панель жива: остальные блоки на месте
    await expect(page.getByTestId('hygiene-categories')).toBeVisible();
  } finally {
    fs.writeFileSync(invPath, original);
  }
});


test('устойчивость: история пуста (ручной clean не пишет), снимок не раскрывает содержимое чатов', async () => {
  const h = await client.get<{ passes: unknown[] }>('/api/admin/hygiene/history?days=30');
  expect(h.passes, 'история пуста — проходов не было').toEqual([]);

  // Снимок несёт только пути деревьев/категории: нет путей чатов и текстов
  const s = await client.get<{ projects: Array<{ trees: Array<{ path: string }> }> }>('/api/admin/hygiene');
  const allText = JSON.stringify(s);
  expect(allText, 'нет путей сессий').not.toContain('data/sessions');
  expect(allText, 'нет истории чатов').not.toContain('history.json');
  for (const p of s.projects) {
    for (const t of p.trees) {
      expect(
        t.path.startsWith(`${D}/qa-repo`) || t.path.startsWith(`${D}/qa-trees`),
        `путь дерева вне известных корней: ${t.path}`,
      ).toBe(true);
    }
  }
});

// clean с явным ожиданием кода (409/404): api() умеет только ok-ответы
async function cleanExpect(planToUse: string, expected: number): Promise<{ status: number; error: string }> {
  const r = await raw!.post('/api/admin/hygiene/clean', {
    headers: { Authorization: `Bearer ${token}` },
    data: { planId: planToUse },
  });
  expect(r.status(), `clean → ${expected}`).toBe(expected);
  const body = await r.json().catch(() => ({}) as Record<string, unknown>);
  return { status: r.status(), error: String((body as Record<string, unknown>).error ?? '') };
}