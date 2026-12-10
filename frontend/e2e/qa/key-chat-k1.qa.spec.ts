import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import { api, collectConsoleErrors, login, type Api } from './helpers';

// QA-К1 · ключевой чат в списке и на странице фичи (ветка feat/key-chat-access).
// Часть 2 из двух: фикстура засеяна key-chat-k1-seed.qa.spec.ts, связи эпиков
// (SourceSessionId/ExecutorLaunchedBySessionId) и ожидание человека вписаны в data/tasks.json
// при остановленном стенде. Здесь только проверки интерфейса и уборка.
//
// Мир фикстуры:
//  · «LLM-wiki — база знаний, которую ведёт ИИ» — закрытая; ключевой чат «Фича LLM-wiki —
//    ведение (Софья)» архивный и вне проекта; в проекте живёт чат-исполнитель.
//  · «QA-К1 фича с тревогой без чата» — открыта, тревога wait без linkedSessionId;
//    ключевой чат архивный и вне проекта.
//  · «QA-К1 открытая фича с ключевым в проекте» — открыта, ключевой чат живёт в проекте.

const PROJECT = 'QA-К1 · ключевой чат';
const EPIC_CLOSED = 'LLM-wiki — база знаний, которую ведёт ИИ';
const EPIC_ALERT = 'QA-К1 фича с тревогой без чата';
const EPIC_OPEN = 'QA-К1 открытая фича с ключевым в проекте';
const CHAT_CLOSED_RUNNER = 'QA-К1 чат-исполнитель закрытой';
const CHAT_ALERT_RUNNER = 'QA-К1 чат-исполнитель тревоги';
const CHAT_OPEN_RUNNER = 'QA-К1 чат-исполнитель открытой';
const CHAT_OPEN_KEY = 'QA-К1 ключевой чат в проекте';
const CHAT_CLOSED_KEY = 'Фича LLM-wiki — ведение (Софья)';
const CHAT_ALERT_KEY = 'QA-К1 ключевой чат тревоги';

test.describe.configure({ mode: 'serial' });

let request: APIRequestContext;
let client: Api;
let token: string;
let projectId: string;
let epicAlertId: string;
let keyClosedId: string;
let keyAlertId: string;

// Ошибки консоли и сетевые падения страницы — одни на тест, проверяются в конце.
function watch(page: Page) {
  const consoleErrors = collectConsoleErrors(page, { withUrls: true });
  const netErrors: string[] = [];
  // ERR_ABORTED — не падение запроса: браузер отменяет его при нашем же переходе
  // (SPA-смена раздела обрывает ещё не ушедшие PUT отметки прочтения/часового пояса).
  // Падением считаем только запрос, который реально не дошёл до сервера по другой причине.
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
  // ERR_NETWORK_CHANGED — смена сети на ХОСТЕ стенда (флап интерфейса/VPN), не ошибка
  // приложения: ресурс не доехал из-за окружения. Выносим отдельно и печатаем, чтобы
  // прогон не падал на сетевом флапе окружения, но факт был виден в отчёте.
  const flaps = watchdog.consoleErrors.filter(e => e.includes('ERR_NETWORK_CHANGED'));
  const appErrors = watchdog.consoleErrors.filter(e => !e.includes('ERR_NETWORK_CHANGED'));
  if (flaps.length) console.log('сетевой флап окружения (не ошибка приложения):', flaps);
  expect(appErrors, 'ошибок консоли нет').toEqual([]);
  expect(watchdog.netErrors, 'упавших запросов нет').toEqual([]);
}

// Пресет списка чатов (localStorage cc_chat_filters:<projectId>): режим «Фичи»; фильтры
// задаются точечно. statuses по умолчанию — все чипы, чтобы карточки чатов не прятались.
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

  const tasks = await client.get<Array<{ id: string; title: string; role?: string }>>(`/api/projects/${projectId}/tasks`);
  const epic = (title: string) => {
    const t = tasks.find(x => x.title === title);
    expect(t, `эпик «${title}» засеян`).toBeTruthy();
    return t!.id;
  };
  epic(EPIC_CLOSED);
  epicAlertId = epic(EPIC_ALERT);
  epic(EPIC_OPEN);

  const chats = await client.get<Array<{ id: string; name: string; projectId?: string | null }>>('/api/chats');
  const keyChat = (name: string) => {
    const c = chats.find(x => x.name === name);
    expect(c, `внепроектный чат «${name}» засеян`).toBeTruthy();
    return c!.id;
  };
  keyClosedId = keyChat(CHAT_CLOSED_KEY);
  keyAlertId = keyChat(CHAT_ALERT_KEY);
});

// Уборка фикстуры в afterAll: прогон не оставляет за собой проект, эпики и чаты.
const KEEP_FIXTURE = false;
// Скриншоты — в проект (папка вне git), чтобы приложить их к отчёту.
const SHOTS = '/home/an/Sources/ClaudeCodeServer/.cc-attachments/k1-qa';
async function shot(page: Page, name: string) {
  try { await page.screenshot({ path: `${SHOTS}/${name}.png` }); } catch { /* снимок не критичен */ }
}

test.afterAll(async () => {
  if (request && !KEEP_FIXTURE) {
    // Уборка. Проект каскадом сносит задачи, но не сессии: после него в sessions.json
    // остаются чаты-сироты с прежними именами, и следующий засев patch.py свяжет эпики
    // с чужими чаты (наблюдено 10.12). Поэтому сначала — все чаты проекта поимённо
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
    for (const id of [keyClosedId, keyAlertId]) {
      try { await client.del(`/api/chats/${id}`); } catch { /* best-effort */ }
    }
    try { const { rmSync } = await import('node:fs'); rmSync('/home/an/qa-k1-2026-12/proj', { recursive: true, force: true }); } catch { /* best-effort */ }
    await request.dispose();
  }
});

// ─── 1. Список чатов: закрытая фича, свёрнутая группа, строка ключевого чата ────────────────
test('1. закрытая фича LLM-wiki: под заголовком одна строка «в архиве», клик открывает чат', async ({ page }) => {
  const watchdog = watch(page);
  await page.setViewportSize({ width: 1280, height: 900 });
  await openProject(page);

  const toggle = page.locator('[data-testid="closed-section-toggle"]');
  await expect(toggle, 'строка «Закрытые · N ›» есть').toBeVisible();
  await expect(toggle).toContainText('Закрытые');
  // Секция сама не раскрыта: группы закрытой фичи в DOM нет.
  await expect(page.locator('[data-testid="feature-group-header"]', { hasText: EPIC_CLOSED }), 'до клика секция «Закрытые» свёрнута').toHaveCount(0);

  await toggle.click();
  const group = closedGroup(page);
  await expect(group.locator('[data-testid="feature-group-header"]'), 'группа LLM-wiki раскрыта').toContainText(EPIC_CLOSED);

  const link = group.locator('[data-testid="key-chat-link"]');
  await expect(link, 'под заголовком ровно одна строка ключевого чата').toHaveCount(1);
  await expect(link).toContainText('в архиве');
  // Группа свёрнута: карточки живого чата-исполнителя нет, есть только строка ключевого.
  await expect(group.getByText(CHAT_CLOSED_RUNNER), 'группа свёрнута — прочих чатов нет').toHaveCount(0);
  await shot(page, 'k1-list-closed-group');

  await link.click();
  await page.waitForURL(new RegExp(`#/chats/${keyClosedId}`), { timeout: 15_000 });
  await expect(page.getByText(CHAT_CLOSED_KEY).first(), 'открылся архивный ключевой чат').toBeVisible({ timeout: 15_000 });
  expectNoNoise(watchdog);
});

// ─── 2. Фильтры и свёрнутость строку не скрывают ───────────────────────────────────────────
test('2a. поиск, которого нет в ключевом чате: строка видна, карточки группы скрыты', async ({ page }) => {
  const watchdog = watch(page);
  await page.setViewportSize({ width: 1280, height: 900 });
  await openProject(page, { search: 'zzz-нет-такого-слова' });

  const toggle = page.locator('[data-testid="closed-section-toggle"]');
  await expect(toggle).toBeVisible();
  await expect(page.locator('[data-testid="feature-group-header"]', { hasText: EPIC_CLOSED }), 'фильтр не раскрывает секцию сам').toHaveCount(0);

  await toggle.click();
  const group = closedGroup(page);
  const link = group.locator('[data-testid="key-chat-link"]');
  await expect(link, 'строка ключевого чата под поиском видна').toHaveCount(1);
  await expect(link).toContainText('в архиве');
  await expect(group.getByText(CHAT_CLOSED_RUNNER), 'карточка чата отсечена поиском').toHaveCount(0);
  expectNoNoise(watchdog);
});

test('2b. фильтр по статусу (только «ошибка»): строка ключевого чата видна', async ({ page }) => {
  const watchdog = watch(page);
  await page.setViewportSize({ width: 1280, height: 900 });
  await openProject(page, { statuses: ['error'] });

  const toggle = page.locator('[data-testid="closed-section-toggle"]');
  await expect(toggle).toBeVisible();
  await expect(page.locator('[data-testid="feature-group-header"]', { hasText: EPIC_CLOSED }), 'фильтр статуса не раскрывает секцию').toHaveCount(0);

  await toggle.click();
  const group = closedGroup(page);
  await expect(group.locator('[data-testid="key-chat-link"]'), 'строка ключевого чата при фильтре статуса видна').toHaveCount(1);
  await expect(group.getByText(CHAT_CLOSED_RUNNER), 'карточка чата отсечена статусом').toHaveCount(0);
  expectNoNoise(watchdog);
});

// ─── 3. Раскрытые группы: ключевой первым, у архивного — строка над деревом ────────────────
test('3. раскрытая группа: ключевой чат первым; у открытой фичи с архивным ключевым — строка над деревом', async ({ page }) => {
  const watchdog = watch(page);
  await page.setViewportSize({ width: 1280, height: 900 });
  await openProject(page);

  // Открытая фича с ключевым чатом в проекте: ключевой — первым в раскрытой группе.
  const openHeader = page.locator('[data-testid="feature-group-header"]', { hasText: EPIC_OPEN });
  await expect(openHeader).toBeVisible();
  await openHeader.locator('[data-testid="feature-group-chevron"]').click();
  const openGroup = openHeader.locator('xpath=..');
  const keyCard = openGroup.getByText(CHAT_OPEN_KEY).first();
  const runnerCard = openGroup.getByText(CHAT_OPEN_RUNNER).first();
  await expect(keyCard).toBeVisible();
  await expect(runnerCard).toBeVisible();
  const [keyBox, runnerBox] = await Promise.all([keyCard.boundingBox(), runnerCard.boundingBox()]);
  expect(keyBox!.y, 'ключевой чат выше остальных в раскрытой группе').toBeLessThan(runnerBox!.y);
  await expect(openGroup.locator('[data-testid="chat-feature-role"]', { hasText: 'ключевой' })).toHaveCount(1);
  await shot(page, 'k1-list-expanded-group');

  // Открытая фича с архивным ключевым: строка-ссылка над деревом группы.
  const alertHeader = page.locator('[data-testid="feature-group-header"]', { hasText: EPIC_ALERT });
  await expect(alertHeader).toBeVisible();
  const alertGroup = alertHeader.locator('xpath=..');
  const alertLink = alertGroup.locator('[data-testid="key-chat-link"]');
  await expect(alertLink, 'строка ключевого чата у открытой фичи').toBeVisible();
  await expect(alertLink).toContainText('в архиве');

  await alertHeader.locator('[data-testid="feature-group-chevron"]').click();
  const alertRunner = alertGroup.getByText(CHAT_ALERT_RUNNER).first();
  await expect(alertRunner, 'дерево группы раскрыто').toBeVisible();
  const [linkBox, runnerBox2] = await Promise.all([alertLink.boundingBox(), alertRunner.boundingBox()]);
  expect(linkBox!.y, 'строка ключевого чата стоит над деревом').toBeLessThan(runnerBox2!.y);
  expectNoNoise(watchdog);
});

// ─── 4. Страница фичи с тревогой без linkedSessionId: десктоп ───────────────────────────────
test('4. страница фичи с тревогой без чата (десктоп): нет «Ответить», «Ключевой чат» работает', async ({ page }) => {
  const watchdog = watch(page);
  // Предусловие фикстуры — из индекса: тревога wait БЕЗ чата исполнителя.
  const idx = await client.get<{ features: Array<{ featureId: string; kind: string; attention: { kind: string; sessionId: string | null } | null }> }>(
    `/api/tasks/features/index?projectId=${projectId}`);
  const alert = idx.features.find(f => f.featureId === epicAlertId)!;
  expect(alert.kind, 'фича ждёт человека').toBe('waiting_you');
  expect(alert.attention?.kind, 'тревога wait').toBe('wait');
  expect(alert.attention?.sessionId ?? null, 'у тревоги нет чата исполнителя').toBeNull();

  await page.setViewportSize({ width: 1280, height: 900 });
  await page.addInitScript(tk => localStorage.setItem('cc_token', tk as string), token);
  await page.goto(`/#/project/${projectId}/feature/${epicAlertId}`);

  // Ждём именно шапку страницы фичи: она монтируется после загрузки проектов и среза индекса.
  await page.locator('[data-testid="feature-page-hero-title"]').waitFor({ state: 'visible', timeout: 60_000 });
  console.log('страница фичи открыта:', page.url());
  // Главного действия тревоги нет: мёртвой кнопки «Ответить»/«Чат {имя}» не рисуем.
  await expect(page.locator('[data-testid="feature-page-main-action"]'), 'главного действия нет').toHaveCount(0);
  await expect(page.getByRole('button', { name: /^Ответить/ }), 'кнопки «Ответить» нет').toHaveCount(0);
  await expect(page.getByRole('button', { name: /^Чат / }), 'кнопки «Чат {имя}» нет').toHaveCount(0);

  const keyButton = page.locator('[data-testid="feature-page-key-chat"]');
  await expect(keyButton, '«Ключевой чат» есть и при тревоге').toBeVisible();
  await expect(keyButton).toHaveText('Ключевой чат');
  await shot(page, 'k1-feature-page-desktop');
  await keyButton.click();
  await page.waitForURL(new RegExp(`#/chats/${keyAlertId}`), { timeout: 15_000 });
  // Признак открытого чата — заголовок шапки. У ключевого чата это имя фичи (Б1:
  // Session.Name не переписывается, а на экране его нет), поэтому ждём chat-title.
  await expect(page.locator('[data-testid="chat-title"]'), 'ключевой чат открылся: имя фичи в шапке').toHaveText(EPIC_ALERT, { timeout: 15_000 });
  expectNoNoise(watchdog);
});

// ─── 5. То же на ширине 360: ключевой чат в шапке и в ⋯ ────────────────────────────────────
test('5. страница фичи с тревогой без чата (360): ключевой чат в шапке и ⋯, «Ответить» нет', async ({ page }) => {
  const watchdog = watch(page);
  await page.setViewportSize({ width: 360, height: 800 });
  await page.addInitScript(tk => localStorage.setItem('cc_token', tk as string), token);
  await page.goto(`/#/project/${projectId}/feature/${epicAlertId}`);

  // На 360 имени в теле нет: ждём шапку страницы (имя фичи в шапке 56).
  await page.locator('[data-testid="feature-page-title"]').waitFor({ state: 'visible', timeout: 60_000 });
  await expect(page.locator('[data-testid="feature-page-main-action"]'), 'главного действия нет и на 360').toHaveCount(0);
  await expect(page.getByRole('button', { name: /^Ответить/ }), 'кнопки «Ответить» нет и на 360').toHaveCount(0);

  // В шапке 56 — «Чат фичи» (ключевой чат), доступен и при тревоге.
  const headerKeyChat = page.locator('[data-testid="feature-page-key-chat"]');
  await expect(headerKeyChat, '«Чат фичи» в шапке при тревоге').toBeVisible();
  await expect(headerKeyChat).toHaveText('Чат фичи');

  // И тот же ключевой чат — первым пунктом группы «Перейти» в ⋯.
  // Внизу экрана — таббар с «Ещё»; меню фичи называется иначе — «Ещё действия».
  await page.getByRole('button', { name: 'Ещё действия' }).click();
  const keyItem = page.getByRole('menuitem', { name: 'Открыть ключевой чат' });
  await expect(keyItem, 'пункт «ключевой чат» в ⋯ есть при тревоге').toBeVisible();
  await shot(page, 'k1-feature-page-360-menu');
  await page.keyboard.press('Escape');

  // Переход — кнопкой шапки «Чат фичи» (та же дверь openChatById, что у пункта ⋯).
  await headerKeyChat.click();
  await expect.poll(() => page.url(), { timeout: 15_000 }).toContain(`#/chats/${keyAlertId}`);
  await expect(page.locator('[data-testid="chat-title"]'), 'ключевой чат открылся с шапки страницы фичи: имя фичи в шапке').toHaveText(EPIC_ALERT, { timeout: 15_000 });
  expectNoNoise(watchdog);
});
