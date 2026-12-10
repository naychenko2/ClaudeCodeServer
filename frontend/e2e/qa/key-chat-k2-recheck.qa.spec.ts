import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import { api, collectConsoleErrors, login, type Api } from './helpers';

// QA-2 · повторная проверка дефектов R4/R5 финального ревью 20d51484 после доработки
// e0cedad84 (ветка feat/key-chat-access). Часть 2 из двух: фикстура засеяна
// key-chat-k2-recheck-seed.qa.spec.ts, связи эпиков и статус закрытой фичи вписаны
// в data/tasks.json при остановленном стенде. Здесь только проверки интерфейса и уборка.
//
// R4 — раскрытая закрытая фича без чатов: тело не пустое, строка-ссылка с меткой,
// клик открывает чат, повторное раскрытие/сворачивание не теряет и не дублирует строку.
// R5 — полностью архивный проект: группа К2 видна, пустые состояния её не выталкивают
// и не рисуются рядом; без групп К2 «Все чаты в архиве» показывается как раньше.

const PROJECT_R4 = 'QA-K2R4 · закрытая фича с ключевым в архиве';
const PROJECT_R5 = 'QA-K2R5 · всё в архиве, фича с ключевым';
const PROJECT_R5N = 'QA-K2R5N · всё в архиве, без ключевого';
const EPIC_R4 = 'QA-K2R4 закрытая фича без чатов в срезе';
const EPIC_R5 = 'QA-K2R5 фича с ключевым чатом в архиве';
const CHAT_R4_KEY = 'QA-K2R4 ключевой чат другого проекта';

test.describe.configure({ mode: 'serial' });

let request: APIRequestContext;
let client: Api;
let token: string;
let projectR4: string;
let projectR5: string;
let projectR5N: string;
let keyR4Id: string;
let extraProjectless: string[] = [];

// Ошибки консоли и сетевые падения страницы — одни на тест, проверяются в конце.
function watch(page: Page) {
  const consoleErrors = collectConsoleErrors(page, { withUrls: true });
  const netErrors: string[] = [];
  page.on('requestfailed', r => {
    if (r.failure()?.errorText === 'net::ERR_ABORTED') return;
    netErrors.push(`${r.method()} ${r.url()} — ${r.failure()?.errorText ?? 'failed'}`);
  });
  page.on('response', r => {
    if (r.status() >= 500) netErrors.push(`${r.status()} ${r.request().method()} ${r.url()}`);
  });
  return { consoleErrors, netErrors };
}

function expectNoNoise(watchdog: ReturnType<typeof watch>) {
  const flaps = watchdog.consoleErrors.filter(e => e.includes('ERR_NETWORK_CHANGED'));
  const appErrors = watchdog.consoleErrors.filter(e => !e.includes('ERR_NETWORK_CHANGED'));
  const netFlaps = watchdog.netErrors.filter(e => e.includes('ERR_NETWORK_CHANGED'));
  const netErrors = watchdog.netErrors.filter(e => !e.includes('ERR_NETWORK_CHANGED'));
  if (flaps.length || netFlaps.length) {
    console.log('сетевой флап окружения (не ошибка приложения):', [...flaps, ...netFlaps]);
  }
  expect(appErrors, 'ошибок консоли нет').toEqual([]);
  expect(netErrors, 'упавших запросов нет').toEqual([]);
}

// Пресет списка чатов проекта (localStorage cc_chat_filters:<projectId>): режим «Фичи».
async function openProject(page: Page, projectId: string, filters: { search?: string; statuses?: string[] } = {}) {
  const preset = {
    origins: ['manual', 'task', 'automation'],
    statuses: filters.statuses ?? ['active', 'waiting', 'done', 'error'],
    personaId: null,
    only: [],
    search: filters.search ?? '',
    tags: [],
    groupBy: 'features',
    sortOrder: 'newest',
    hierarchy: true,
    archivedOnly: false,
    featureKinds: [],
  };
  await page.addInitScript(([tk, key, value]) => {
    localStorage.setItem('cc_token', tk as string);
    localStorage.setItem(key as string, value as string);
  }, [token, `cc_chat_filters:${projectId}`, JSON.stringify(preset)]);
  await page.goto(`/#/project/${projectId}`);
  // В проекте, где все фичи закрыты (R4), групп в DOM нет до раскрытия секции:
  // ждём любой из двух признаков готового списка.
  await expect(page.locator('[data-testid="feature-group-header"], [data-testid="closed-section-toggle"]').first())
    .toBeVisible({ timeout: 20_000 });
}

function groupOf(page: Page, title: string) {
  return page.locator('[data-testid="feature-group-header"]', { hasText: title }).locator('xpath=..');
}

// Секция «Закрытые» раскрыта — первый div после строки-переключателя это группа закрытой фичи.
function closedGroup(page: Page) {
  return page.locator('[data-testid="closed-section-toggle"] ~ div').first();
}

// Раскрыть секцию «Закрытые». Состояние раскрытия секции переживает переходы внутри
// SPA (хранится в localStorage), поэтому: свёрнута — кликаем, уже раскрыта — не трогаем.
// expectCollapsed — строгая проверка «до клика групп нет» (только для первого захода).
async function openClosedSection(page: Page, opts: { expectCollapsed?: boolean } = {}) {
  const toggle = page.locator('[data-testid="closed-section-toggle"]');
  await expect(toggle, 'строка «Закрытые · N ›» есть').toBeVisible();
  const header = page.locator('[data-testid="feature-group-header"]', { hasText: EPIC_R4 });
  if (opts.expectCollapsed) {
    await expect(header, 'до клика секция «Закрытые» свёрнута').toHaveCount(0);
  }
  if (await header.count() === 0) await toggle.click();
  await expect(header, 'закрытая фича под «Закрытые»').toBeVisible();
}

// Уборка фикстуры: проектные сессии поимённо (DELETE /api/chats не берёт проектные),
// затем проекты, затем внепроектный ключевой чат и каталоги.
const KEEP_FIXTURE = false;
const SHOTS = '/home/an/Sources/ClaudeCodeServer-key-chat-access/.cc-attachments/k2-recheck-qa';
async function shot(page: Page, name: string) {
  try {
    const { mkdirSync } = await import('node:fs');
    mkdirSync(SHOTS, { recursive: true });
    await page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage: true });
  } catch { /* снимок не критичен */ }
}

test.beforeAll(async ({ playwright, baseURL }) => {
  request = await playwright.request.newContext({ baseURL });
  token = await login(request);
  client = api(request, token);

  const projects = await client.get<Array<{ id: string; name: string }>>('/api/projects');
  const project = (name: string) => {
    const p = projects.find(x => x.name === name);
    expect(p, `проект «${name}» засеян`).toBeTruthy();
    return p!.id;
  };
  projectR4 = project(PROJECT_R4);
  projectR5 = project(PROJECT_R5);
  projectR5N = project(PROJECT_R5N);

  const chats = await client.get<Array<{ id: string; name: string }>>('/api/chats');
  const key = chats.find(c => c.name === CHAT_R4_KEY);
  expect(key, 'внепроектный ключевой чат R4 засеян').toBeTruthy();
  keyR4Id = key!.id;
  // Все внепроектные чаты фикстуры под уборку: их имена повторяются между циклами засева,
  // и один оставшийся сирота ломает следующий засев.
  extraProjectless = chats.filter(c => c.name.startsWith('QA-K2R')).map(c => c.id);
});

test.afterAll(async () => {
  if (request && !KEEP_FIXTURE) {
    for (const pid of [projectR4, projectR5, projectR5N]) {
      try {
        const sessions = await client.get<Array<{ id: string }>>(`/api/projects/${pid}/sessions`);
        for (const s of sessions) {
          try { await client.del(`/api/projects/${pid}/sessions/${s.id}`); } catch { /* best-effort */ }
        }
      } catch { /* best-effort */ }
      try { await client.del(`/api/projects/${pid}`); } catch { /* best-effort */ }
    }
    if (keyR4Id) {
      try { await client.del(`/api/chats/${keyR4Id}`); } catch { /* best-effort */ }
    }
    for (const id of extraProjectless) {
      try { await client.del(`/api/chats/${id}`); } catch { /* best-effort */ }
    }
    try {
      const { rmSync } = await import('node:fs');
      for (const d of ['proj-r4', 'proj-r5', 'proj-r5n']) {
        rmSync(`/home/an/qa-k2-recheck/${d}`, { recursive: true, force: true });
      }
    } catch { /* best-effort */ }
    await request.dispose();
  }
});

// ─── 1. R4: раскрытая закрытая фича без чатов — строка-ссылка в теле группы ───────────────
test('1. R4: раскрытая закрытая группа не пуста — строка-ссылка видна, не дублируется', async ({ page }) => {
  const watchdog = watch(page);
  await page.setViewportSize({ width: 1280, height: 900 });
  await openProject(page, projectR4);
  await openClosedSection(page, { expectCollapsed: true });

  const group = closedGroup(page);
  const link = group.locator('[data-testid="key-chat-link"]');
  // Свёрнутая группа: К1-путь на месте — одна строка «в архиве».
  await expect(link, 'свёрнутая закрытая фича: ровно одна строка-ссылка').toHaveCount(1);
  await expect(link).toContainText('в архиве');
  await shot(page, 'r4-before-expand');

  // Раскрываем группу шевроном — это и есть дефект R4.
  const chevron = group.locator('[data-testid="feature-group-chevron"]');
  await chevron.click();
  await expect(chevron, 'шеврон группы переключил раскрытие').toHaveAttribute('aria-expanded', 'true');
  await expect(link, 'R4: в раскрытой пустой группе строка-ссылка на месте и ровно одна').toHaveCount(1);
  await expect(link).toContainText('в архиве');
  await shot(page, 'r4-expanded');

  // Тело группы не пустое: строка-ссылка — единственный ребёнок-действие,
  // карточки чата (дубля) нет — чата в срезе проекта нет вовсе.
  const groupText = await group.innerText();
  expect(groupText, 'тело раскрытой группы не пустое').toContain('в архиве');

  // Свернуть — строка остаётся; раскрыть ещё раз — по-прежнему одна строка.
  await chevron.click();
  await expect(chevron).toHaveAttribute('aria-expanded', 'false');
  await expect(link, 'после сворачивания строка-ссылка видна').toHaveCount(1);
  await chevron.click();
  await expect(chevron).toHaveAttribute('aria-expanded', 'true');
  await expect(link, 'повторное раскрытие не дублирует строку-ссылку').toHaveCount(1);
  await shot(page, 'r4-expanded-again');
  expectNoNoise(watchdog);
});

// ─── 2. R4: клик по строке открывает ключевой чат ─────────────────────────────────────────
test('2. R4: клик по строке в раскрытой группе открывает ключевой чат (#/chats/{id})', async ({ page }) => {
  const watchdog = watch(page);
  await page.setViewportSize({ width: 1280, height: 900 });
  await openProject(page, projectR4);
  await openClosedSection(page);

  const group = closedGroup(page);
  await group.locator('[data-testid="feature-group-chevron"]').click();
  await expect(group.locator('[data-testid="feature-group-chevron"]')).toHaveAttribute('aria-expanded', 'true');

  const link = group.locator('[data-testid="key-chat-link"]');
  await expect(link).toBeVisible();
  await link.click();
  await page.waitForURL(new RegExp(`#/chats/${keyR4Id}`), { timeout: 15_000 });
  await expect(page.locator('[data-testid="chat-title"]'), 'ключевой чат открылся: имя фичи в шапке')
    .toHaveText(EPIC_R4, { timeout: 15_000 });
  await shot(page, 'r4-key-chat-opened');
  expectNoNoise(watchdog);
});

// ─── 3. R5: полностью архивный проект с группой К2 — группа видна, пустых состояний нет ──
test('3. R5: архивный проект с группой К2 — группа видна, «Все чаты в архиве» не рисуется', async ({ page }) => {
  const watchdog = watch(page);
  await page.setViewportSize({ width: 1280, height: 900 });
  await openProject(page, projectR5);

  const header = page.locator('[data-testid="feature-group-header"]', { hasText: EPIC_R5 });
  await expect(header, 'R5: группа фичи с ключевым чатом видна в списке').toBeVisible();
  const group = groupOf(page, EPIC_R5);
  const link = group.locator('[data-testid="key-chat-link"]');
  await expect(link, 'строка-ссылка ключевого чата в группе').toHaveCount(1);
  await expect(link).toContainText('в архиве');

  // Противоречащие пустые состояния рядом с живой группой не рисуются.
  await expect(page.getByText('Все чаты в архиве'), '«Все чаты в архиве» не рисуется').toHaveCount(0);
  await expect(page.getByText('Чатов пока нет'), '«Чатов пока нет» не рисуется').toHaveCount(0);
  await expect(page.getByText('Ничего не нашлось'), '«Ничего не нашлось» не рисуется').toHaveCount(0);

  // Группа не уехала за экран: её заголовок в пределах вьюпорта.
  const box = await header.boundingBox();
  expect(box, 'у группы есть геометрия').toBeTruthy();
  expect(box!.y, 'заголовок группы в видимой области').toBeLessThan(900);
  await shot(page, 'r5-archive-project-with-group');
  expectNoNoise(watchdog);
});

// ─── 4. R5: проект без групп К2 (всё в архиве) — пустое состояние прежнее ─────────────────
test('4. R5: без групп К2 «Все чаты в архиве» показывается как раньше', async ({ page }) => {
  const watchdog = watch(page);
  await page.setViewportSize({ width: 1280, height: 900 });
  // Тот же режим «Фичи», что и в R5: разница только в отсутствии группы К2.
  const preset = {
    origins: ['manual', 'task', 'automation'],
    statuses: ['active', 'waiting', 'done', 'error'],
    personaId: null, only: [], search: '', tags: [],
    groupBy: 'features', sortOrder: 'newest', hierarchy: true,
    archivedOnly: false, featureKinds: [],
  };
  await page.addInitScript(([tk, key, value]) => {
    localStorage.setItem('cc_token', tk as string);
    localStorage.setItem(key as string, value as string);
  }, [token, `cc_chat_filters:${projectR5N}`, JSON.stringify(preset)]);
  await page.goto(`/#/project/${projectR5N}`);
  await expect(page.getByText('Все чаты в архиве'), 'R5-негатив: пустое состояние на месте').toBeVisible({ timeout: 20_000 });
  await expect(page.locator('[data-testid="key-chat-link"]'), 'строк-ссылок нет').toHaveCount(0);
  await shot(page, 'r5n-archive-empty');
  expectNoNoise(watchdog);
});

// ─── 5. Регресс: фильтры строку не прячут, проект без чатов не рисует пустых состояний ──
test('5. регресс: поиск и фильтр статуса не прячут строку; «Чатов пока нет» не рисуется', async ({ page }) => {
  const watchdog = watch(page);
  await page.setViewportSize({ width: 1280, height: 900 });
  await openProject(page, projectR4, { search: 'zzz-нет-такого-слова' });

  await expect(page.getByText('Чатов пока нет'), 'проект без чатов: «Чатов пока нет» не рисуется рядом с группой К2')
    .toHaveCount(0);
  await expect(page.getByText('Ничего не нашлось'), '«Ничего не нашлось» не рисуется').toHaveCount(0);
  await expect(page.getByText('Все чаты в архиве'), '«Все чаты в архиве» не рисуется').toHaveCount(0);

  await openClosedSection(page);
  const link = closedGroup(page).locator('[data-testid="key-chat-link"]');
  await expect(link, 'поиск не прячет строку-ссылку').toHaveCount(1);
  await expect(link).toContainText('в архиве');
  await shot(page, 'regress-search');

  // Фильтр по статусу (только «ошибка») — строка та же.
  await openProject(page, projectR4, { statuses: ['error'] });
  await openClosedSection(page);
  const linkStatus = closedGroup(page).locator('[data-testid="key-chat-link"]');
  await expect(linkStatus, 'фильтр статуса не прячет строку-ссылку').toHaveCount(1);
  await expect(linkStatus).toContainText('в архиве');
  await shot(page, 'regress-status-filter');
  expectNoNoise(watchdog);
});
