import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import { api, collectConsoleErrors, login, type Api } from './helpers';

// QA-К2 · фича без чатов в срезе показывает ключевой чат (ветка feat/key-chat-access, шаг К2).
// Часть 2 из двух: фикстура засеяна key-chat-k2-seed.qa.spec.ts, связи эпиков
// (SourceSessionId/ExecutorLaunchedBySessionId) и статус закрытой фичи вписаны в
// data/tasks.json при остановленном стенде. Здесь только проверки интерфейса и уборка.
//
// Мир фикстуры:
//  · «QA-К2 открытая фича без чатов в срезе» — открыта, ключевой чат вне проектов,
//    других чатов нет → «В работе»: заголовок и одна строка-ссылка «в другом проекте».
//  · «QA-К2 закрытая фича без чатов в срезе» — закрыта, ключевой чат вне проектов
//    и в архиве, других чатов нет → под «Закрытые»: заголовок и строка «в архиве».
//  · «QA-К2 обычная фича с чатами» — ключевой чат и исполнитель в проекте;
//    исполнитель закреплён → «Закреплённые».
//  · «QA-К2 фича без ключевого и без чатов» — не рисуется вовсе.

const PROJECT = 'QA-К2 · ключевой чат вне среза';
const EPIC_OPEN = 'QA-К2 открытая фича без чатов в срезе';
const EPIC_CLOSED = 'QA-К2 закрытая фича без чатов в срезе';
const EPIC_NORMAL = 'QA-К2 обычная фича с чатами';
const EPIC_EMPTY = 'QA-К2 фича без ключевого и без чатов';
const CHAT_KEY_OTHER = 'QA-К2 ключевой чат другого проекта';
const CHAT_KEY_ARCH = 'QA-К2 ключевой чат в архиве';
const CHAT_KEY_OWN = 'QA-К2 ключевой чат в проекте';
const CHAT_RUNNER_OWN = 'QA-К2 чат-исполнитель обычной фичи';

test.describe.configure({ mode: 'serial' });

let request: APIRequestContext;
let client: Api;
let token: string;
let projectId: string;
let keyOtherId: string;
let keyArchId: string;

// Ошибки консоли и сетевые падения страницы — одни на тест, проверяются в конце.
function watch(page: Page) {
  const consoleErrors = collectConsoleErrors(page, { withUrls: true });
  const netErrors: string[] = [];
  // ERR_ABORTED — не падение запроса: браузер отменяет его при нашем же переходе
  // (SPA-смена раздела обрывает ещё не ушедшие PUT отметки прочтения/часового пояса).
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
  // ERR_NETWORK_CHANGED — смена сети на ХОСТЕ стенда, не ошибка приложения:
  // печатаем отдельно, чтобы прогон не падал на флапе окружения.
  const flaps = watchdog.consoleErrors.filter(e => e.includes('ERR_NETWORK_CHANGED'));
  const appErrors = watchdog.consoleErrors.filter(e => !e.includes('ERR_NETWORK_CHANGED'));
  // Тот же флап в перехвате запросов: шрифты не доехали с внешнего CDN (сеть хоста),
  // к приложению и стенду отношения не имеют.
  const netFlaps = watchdog.netErrors.filter(e => e.includes('ERR_NETWORK_CHANGED'));
  const netErrors = watchdog.netErrors.filter(e => !e.includes('ERR_NETWORK_CHANGED'));
  if (flaps.length || netFlaps.length) {
    console.log('сетевой флап окружения (не ошибка приложения):', [...flaps, ...netFlaps]);
  }
  expect(appErrors, 'ошибок консоли нет').toEqual([]);
  expect(netErrors, 'упавших запросов нет').toEqual([]);
}

// Пресет списка чатов (localStorage cc_chat_filters:<projectId>): режим «Фичи».
// statuses по умолчанию — все чипы, чтобы карточки чатов не прятались.
async function openProject(page: Page, filters: { search?: string; statuses?: string[] } = {}) {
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
    localStorage.setItem('cc_token', tk);
    localStorage.setItem(key, value);
  }, [token, `cc_chat_filters:${projectId}`, JSON.stringify(preset)]);
  await page.goto(`/#/project/${projectId}`);
  await expect(page.locator('[data-testid="feature-group-header"]').first()).toBeVisible({ timeout: 20_000 });
}

// Группа фичи — родитель заголовка (FeatureGroupHeader — div[data-testid]).
function groupOf(page: Page, title: string) {
  return page.locator('[data-testid="feature-group-header"]', { hasText: title }).locator('xpath=..');
}

// Секция «Закрытые» раскрыта — первый div после строки-переключателя это группа закрытой фичи.
function closedGroup(page: Page) {
  return page.locator('[data-testid="closed-section-toggle"] ~ div').first();
}

test.beforeAll(async ({ playwright, baseURL }) => {
  request = await playwright.request.newContext({ baseURL });
  token = await login(request);
  client = api(request, token);

  const projects = await client.get<Array<{ id: string; name: string }>>('/api/projects');
  const project = projects.find(p => p.name === PROJECT);
  expect(project, `проект «${PROJECT}» засеян`).toBeTruthy();
  projectId = project!.id;

  const tasks = await client.get<Array<{ id: string; title: string; role?: string; status?: unknown }>>(
    `/api/projects/${projectId}/tasks`);
  const epic = (title: string) => {
    const t = tasks.find(x => x.title === title);
    expect(t, `эпик «${title}» засеян`).toBeTruthy();
    return t!.id;
  };
  epic(EPIC_OPEN);
  epic(EPIC_CLOSED);
  epic(EPIC_NORMAL);
  epic(EPIC_EMPTY);

  const chats = await client.get<Array<{ id: string; name: string; projectId?: string | null }>>('/api/chats');
  const keyChat = (name: string) => {
    const c = chats.find(x => x.name === name);
    expect(c, `внепроектный чат «${name}» засеян`).toBeTruthy();
    return c!.id;
  };
  keyOtherId = keyChat(CHAT_KEY_OTHER);
  keyArchId = keyChat(CHAT_KEY_ARCH);
});

// Уборка фикстуры в afterAll: прогон не оставляет за собой проект, эпики и чаты.
const KEEP_FIXTURE = false;
// Скриншоты — в проект (папка вне git), чтобы приложить их к отчёту.
const SHOTS = '/home/an/Sources/ClaudeCodeServer/.cc-attachments/k2-qa';
async function shot(page: Page, name: string) {
  try {
    const { mkdirSync } = await import('node:fs');
    mkdirSync(SHOTS, { recursive: true });
    await page.screenshot({ path: `${SHOTS}/${name}.png` });
  } catch { /* снимок не критичен */ }
}

test.afterAll(async () => {
  if (request && !KEEP_FIXTURE) {
    // Уборка. Проект каскадом сносит задачи, но не сессии: сначала — все чаты проекта
    // проектной ручкой (GET /api/chats отдаёт только внепроектные, а DELETE /api/chats/{id}
    // на проектном чате не срабатывает: нужен DELETE /api/projects/{id}/sessions/{sid}),
    // затем проект, затем внепроектные ключевые чаты. Сбой шага не мешает остальным.
    if (projectId) {
      try {
        const projectChats = await client.get<Array<{ id: string }>>(`/api/projects/${projectId}/sessions`);
        for (const c of projectChats) {
          try { await client.del(`/api/projects/${projectId}/sessions/${c.id}`); } catch { /* best-effort */ }
        }
      } catch { /* best-effort */ }
    }
    try { await client.del(`/api/projects/${projectId}`); } catch { /* best-effort */ }
    for (const id of [keyOtherId, keyArchId]) {
      try { await client.del(`/api/chats/${id}`); } catch { /* best-effort */ }
    }
    try {
      const { rmSync } = await import('node:fs');
      rmSync('/home/an/qa-k2-2026-12/proj', { recursive: true, force: true });
    } catch { /* best-effort */ }
    await request.dispose();
  }
});

// ─── 1. Открытая фича без чатов в срезе: группа «В работе» со строкой «в другом проекте» ──
test('1. открытая фича без чатов в срезе: заголовок в «В работе» и одна строка-ссылка', async ({ page }) => {
  const watchdog = watch(page);
  await page.setViewportSize({ width: 1280, height: 900 });
  await openProject(page);

  const header = page.locator('[data-testid="feature-group-header"]', { hasText: EPIC_OPEN });
  await expect(header, 'заголовок открытой фичи в списке').toBeVisible();

  const group = groupOf(page, EPIC_OPEN);
  const link = group.locator('[data-testid="key-chat-link"]');
  await expect(link, 'под заголовком ровно одна строка-ссылка ключевого чата').toHaveCount(1);
  await expect(link).toContainText('в другом проекте');
  // Других чатов у фичи нет — карточек в группе быть не может.
  await expect(group.getByText(CHAT_KEY_OTHER), 'строк-карточек других чатов нет').toHaveCount(0);
  await shot(page, 'k2-list-open-empty-group');
  expectNoNoise(watchdog);
});

// ─── 2. Закрытая фича без чатов в срезе: под «Закрытые», метка «в архиве» ──────────────────
test('2. закрытая фича без чатов в срезе: под «Закрытые» заголовок и строка «в архиве»', async ({ page }) => {
  const watchdog = watch(page);
  await page.setViewportSize({ width: 1280, height: 900 });
  await openProject(page);

  const toggle = page.locator('[data-testid="closed-section-toggle"]');
  await expect(toggle, 'строка «Закрытые · N ›» есть').toBeVisible();
  await expect(toggle).toContainText('Закрытые');
  // Секция сама не раскрыта: заголовка закрытой фичи в DOM нет.
  await expect(page.locator('[data-testid="feature-group-header"]', { hasText: EPIC_CLOSED }),
    'до клика секция «Закрытые» свёрнута').toHaveCount(0);

  await toggle.click();
  const group = closedGroup(page);
  await expect(group.locator('[data-testid="feature-group-header"]'), 'закрытая фича под «Закрытые»')
    .toContainText(EPIC_CLOSED);
  const link = group.locator('[data-testid="key-chat-link"]');
  await expect(link, 'ровно одна строка-ссылка ключевого чата').toHaveCount(1);
  await expect(link).toContainText('в архиве');
  await shot(page, 'k2-list-closed-empty-group');
  expectNoNoise(watchdog);
});

// ─── 3. Клик по строке открывает ключевой чат, в шапке — имя фичи ──────────────────────────
test('3. клик по строке «в другом проекте» открывает ключевой чат: #/chats/{id}, имя фичи в шапке', async ({ page }) => {
  const watchdog = watch(page);
  await page.setViewportSize({ width: 1280, height: 900 });
  await openProject(page);

  const link = groupOf(page, EPIC_OPEN).locator('[data-testid="key-chat-link"]');
  await expect(link).toBeVisible();
  await link.click();
  await page.waitForURL(new RegExp(`#/chats/${keyOtherId}`), { timeout: 15_000 });
  // Признак открытого чата — заголовок шапки. У ключевого чата это имя фичи (Б1).
  await expect(page.locator('[data-testid="chat-title"]'), 'ключевой чат открылся: имя фичи в шапке')
    .toHaveText(EPIC_OPEN, { timeout: 15_000 });
  await shot(page, 'k2-open-key-chat');
  expectNoNoise(watchdog);
});

// ─── 4. Фильтры поиска и статуса строку не прячут; свёрнутость тоже ────────────────────────
test('4a. поиск, которого нет в ключевых чатах: строки обеих фич видны', async ({ page }) => {
  const watchdog = watch(page);
  await page.setViewportSize({ width: 1280, height: 900 });
  await openProject(page, { search: 'zzz-нет-такого-слова' });

  const openLink = groupOf(page, EPIC_OPEN).locator('[data-testid="key-chat-link"]');
  await expect(openLink, 'строка открытой фичи под поиском видна').toHaveCount(1);
  await expect(openLink).toContainText('в другом проекте');
  // Группа свёрнута, но строка-ссылка не спрятана.
  await expect(page.locator('[data-testid="feature-group-header"]', { hasText: EPIC_OPEN })).toBeVisible();

  const toggle = page.locator('[data-testid="closed-section-toggle"]');
  await expect(toggle).toBeVisible();
  await expect(page.locator('[data-testid="feature-group-header"]', { hasText: EPIC_CLOSED }),
    'поиск не раскрывает секцию сам').toHaveCount(0);
  await toggle.click();
  const closedLink = closedGroup(page).locator('[data-testid="key-chat-link"]');
  await expect(closedLink, 'строка закрытой фичи под поиском видна').toHaveCount(1);
  await expect(closedLink).toContainText('в архиве');
  expectNoNoise(watchdog);
});

test('4b. фильтр по статусу (только «ошибка»): строки ключевых чатов видны', async ({ page }) => {
  const watchdog = watch(page);
  await page.setViewportSize({ width: 1280, height: 900 });
  await openProject(page, { statuses: ['error'] });

  const openLink = groupOf(page, EPIC_OPEN).locator('[data-testid="key-chat-link"]');
  await expect(openLink, 'строка открытой фичи при фильтре статуса видна').toHaveCount(1);
  await expect(openLink).toContainText('в другом проекте');

  const toggle = page.locator('[data-testid="closed-section-toggle"]');
  await expect(toggle).toBeVisible();
  await toggle.click();
  const closedLink = closedGroup(page).locator('[data-testid="key-chat-link"]');
  await expect(closedLink, 'строка закрытой фичи при фильтре статуса видна').toHaveCount(1);
  await expect(closedLink).toContainText('в архиве');
  expectNoNoise(watchdog);
});

// ─── 5. Фича без ключевого чата и без чатов не рисуется ────────────────────────────────────
test('5. фича без keySessionId и без чатов: ни заголовка, ни пустой группы, ни «Без фичи»', async ({ page }) => {
  const watchdog = watch(page);
  await page.setViewportSize({ width: 1280, height: 900 });
  await openProject(page);

  await expect(page.locator('[data-testid="feature-group-header"]', { hasText: EPIC_EMPTY }),
    'заголовка пустой фичи нет').toHaveCount(0);
  await expect(page.getByText('Без фичи'), 'хвоста «Без фичи» нет — все чаты в фичах').toHaveCount(0);
  // Непустые группы на месте и не задеты.
  await expect(page.locator('[data-testid="feature-group-header"]', { hasText: EPIC_OPEN })).toBeVisible();
  await expect(page.locator('[data-testid="feature-group-header"]', { hasText: EPIC_NORMAL })).toBeVisible();
  expectNoNoise(watchdog);
});

// ─── 6. Обычные фичи не сломаны: группа с чатами, порядок групп, «Закреплённые» ────────────
test('6. обычная фича: группа с чатами, порядок групп как в индексе, «Закреплённые» на месте', async ({ page }) => {
  const watchdog = watch(page);
  await page.setViewportSize({ width: 1280, height: 900 });
  await openProject(page);

  // Секция «Закреплённые» — первой, в ней закреплённый исполнитель обычной фичи.
  const pinnedDivider = page.getByText('Закреплённые').first();
  await expect(pinnedDivider, 'секция «Закреплённые» есть').toBeVisible();
  const pinnedCard = page.getByText(CHAT_RUNNER_OWN).first();
  await expect(pinnedCard, 'закреплённый чат исполнителя виден').toBeVisible();

  // Обычная группа: ключевой чат виден сразу (свёрнутая группа), раскрытие — все чаты.
  const header = page.locator('[data-testid="feature-group-header"]', { hasText: EPIC_NORMAL });
  await expect(header, 'заголовок обычной фичи').toBeVisible();
  const group = groupOf(page, EPIC_NORMAL);
  await expect(group.getByText(CHAT_KEY_OWN).first(), 'ключевой чат обычной фичи в группе').toBeVisible();
  await expect(group.locator('[data-testid="key-chat-link"]'), 'строки-ссылки у обычной группы нет').toHaveCount(0);

  // Закреплённые из групп исключены (общее поведение списка, не К2): исполнитель
  // живёт в «Закреплённых», группа показывает свой ключевой чат.
  await header.locator('[data-testid="feature-group-chevron"]').click();
  await expect(header.locator('[data-testid="feature-group-chevron"]'),
    'шеврон группы переключает раскрытие').toHaveAttribute('aria-expanded', 'true');
  await expect(group.getByText(CHAT_RUNNER_OWN).first(), 'закреплённый чат в группе не дублируется').toHaveCount(0);

  // Порядок групп в списке = порядок features[] индекса (OrderRuns бэка, фронт не сортирует).
  const idx = await client.get<{ features: Array<{ featureId: string; title: string }> }>(
    `/api/tasks/features/index?projectId=${projectId}`);
  const expected = idx.features
    .filter(f => [EPIC_OPEN, EPIC_CLOSED, EPIC_NORMAL].includes(f.title))
    .map(f => f.title);
  const domTitles = await page.locator('[data-testid="feature-group-header"]').allInnerTexts();
  const domOrder = expected.filter(t => domTitles.some(d => d.includes(t)));
  // И закрытая фича — в конце секции «Закрытые» (её нет в DOM, пока секция свёрнута):
  // в открытом DOM порядок двух открытых фич обязан совпасть с индексом.
  const expectedOpen = expected.filter(t => t !== EPIC_CLOSED && t !== EPIC_EMPTY);
  expect(domOrder.filter(t => t !== EPIC_CLOSED), 'порядок открытых групп = порядок features[]').toEqual(expectedOpen);
  // Закрытая фича — в индексе и в секции «Закрытые».
  await page.locator('[data-testid="closed-section-toggle"]').click();
  const closedHeader = page.locator('[data-testid="feature-group-header"]', { hasText: EPIC_CLOSED });
  await expect(closedHeader, 'закрытая фича на месте в конце').toBeVisible();
  const closedY = (await closedHeader.boundingBox())!.y;
  const normalY = (await header.boundingBox())!.y;
  expect(closedY, 'секция «Закрытые» ниже открытых групп').toBeGreaterThan(normalY);
  await shot(page, 'k2-list-normal-and-pinned');
  expectNoNoise(watchdog);
});
