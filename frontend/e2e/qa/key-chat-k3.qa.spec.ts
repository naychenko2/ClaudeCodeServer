import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import { api, collectConsoleErrors, login, type Api } from './helpers';

// QA-3 · повторная проверка дефекта финала e059de6d (returned) после доработки
// 1af03ec2 (коммит b4a00af4b + merge свежего master 7c4258939), ветка feat/key-chat-access.
// Часть 2 из двух: фикстура засеяна key-chat-k3-seed.qa.spec.ts, связи эпиков
// (SourceSessionId) и статус закрытой фичи вписаны в data/tasks.json при остановленном
// стенде. Здесь только проверки интерфейса и уборка.
//
// Что проверяется:
//  1. Хаб «По фичам» (scope=all, мобильный): фича с keySessionId, но без чатов во входе,
//     НЕ даёт заголовка группы — под чипами «Ждут вас»/«Непрочитанные» и под поиском;
//     пустых заголовков фич (включая закрытые и чужой проект) нет.
//  2. Список чатов проекта (режим «Фичи») по-прежнему показывает пустую группу К2
//     со строкой-ссылкой ключевого чата: keepKeyOnly включён только здесь.
//  3. Регресс: свёрнутая закрытая фича с ключевым чатом — строка видна, клик открывает
//     чат; хаб с обычными фичами рисуется как раньше (фича → «Без фичи», переключение вида).
//  4. Ошибок консоли и упавших запросов нет; уборка фикстуры полная.

const PREFIX = 'QA-K3';
const PROJECT_1 = `${PREFIX} · проект с фичами`;
const PROJECT_2 = `${PREFIX} · второй проект`;
const EPIC_LIVE = `${PREFIX} фича с живым чатом`;
const EPIC_KEYONLY = `${PREFIX} фича без чатов, ключевой в архиве`;
const EPIC_CLOSED = `${PREFIX} закрытая фича с ключевым`;
const EPIC_OTHER = `${PREFIX} чужая фича с ключевым`;
const CHAT_KEY_ARCH = `${PREFIX} ключевой чат в архиве`;
const CHAT_KEY_CLOSED = `${PREFIX} ключевой чат закрытой`;

test.describe.configure({ mode: 'serial' });

let request: APIRequestContext;
let client: Api;
let token: string;
let project1: string;
let project2: string;
let keyArchId: string;
let keyClosedId: string;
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

// Мобильный хаб «Чаты» (scope=all): вид «По фичам» включается своим ключом, а не фильтрами.
async function openHub(page: Page) {
  await page.setViewportSize({ width: 360, height: 740 });
  await page.addInitScript(([tk]) => {
    localStorage.setItem('cc_token', tk);
    localStorage.setItem('cc_chats_hub_view', 'features');
    // Базовая отметка прочтения — в прошлом: иначе новый браузер считает все чаты
    // прочитанными (baseline = момент первого списка), и чипы «Ждут вас»/«Непрочитанные»
    // не показывают ни одного чата — группировку под чипом тогда не проверить.
    localStorage.setItem('cc_chats_read_since', '1');
  }, [token]);
  await page.goto('/#/chats');
  await expect(page.locator('[data-testid="feature-group-header"]', { hasText: EPIC_LIVE }).first())
    .toBeVisible({ timeout: 20_000 });
}

// Заголовки фич в хабе: только те, что реально нарисованы (пустых быть не должно).
function featureHeaders(page: Page) {
  return page.locator('[data-testid="feature-group-header"]');
}

// Пресет списка чатов проекта (localStorage cc_chat_filters:<projectId>): режим «Фичи».
async function openProject(page: Page, projectId: string, filters: { search?: string } = {}) {
  const preset = {
    origins: ['manual', 'task', 'automation'],
    statuses: ['active', 'waiting', 'done', 'error'],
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
  await expect(page.locator('[data-testid="feature-group-header"], [data-testid="closed-section-toggle"]').first())
    .toBeVisible({ timeout: 20_000 });
}

function groupOf(page: Page, title: string) {
  return page.locator('[data-testid="feature-group-header"]', { hasText: title }).locator('xpath=..');
}

const SHOTS = '/home/an/Sources/ClaudeCodeServer-key-chat-access/.cc-attachments/k3-qa';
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
  project1 = project(PROJECT_1);
  project2 = project(PROJECT_2);

  const chats = await client.get<Array<{ id: string; name: string }>>('/api/chats');
  const byName = (name: string) => {
    const c = chats.find(x => x.name === name);
    expect(c, `чат «${name}» засеян`).toBeTruthy();
    return c!.id;
  };
  keyArchId = byName(CHAT_KEY_ARCH);
  keyClosedId = byName(CHAT_KEY_CLOSED);
  extraProjectless = chats.filter(c => c.name.startsWith(PREFIX)).map(c => c.id);
});

test.afterAll(async () => {
  if (request) {
    for (const pid of [project1, project2]) {
      try {
        const sessions = await client.get<Array<{ id: string }>>(`/api/projects/${pid}/sessions`);
        for (const s of sessions) {
          try { await client.del(`/api/projects/${pid}/sessions/${s.id}`); } catch { /* best-effort */ }
        }
      } catch { /* best-effort */ }
      try { await client.del(`/api/projects/${pid}`); } catch { /* best-effort */ }
    }
    for (const id of extraProjectless) {
      try { await client.del(`/api/chats/${id}`); } catch { /* best-effort */ }
    }
    try {
      const { rmSync } = await import('node:fs');
      for (const d of ['proj1', 'proj2']) {
        rmSync(`/home/an/qa-k3-2026-12/${d}`, { recursive: true, force: true });
      }
    } catch { /* best-effort */ }
    await request.dispose();
  }
});

// ─── 1. Хаб «По фичам» под чипами: пустых заголовков нет ───────────────────────────────
test('1. хаб «По фичам»: под чипами «Ждут вас»/«Непрочитанные» пустых заголовков фич нет', async ({ page }) => {
  const watchdog = watch(page);
  await openHub(page);

  // «Все»: единственный заголовок фичи — фича с живым чатом; хвост «Без фичи» — после неё.
  await expect(featureHeaders(page), 'заголовок ровно у фичи с чатом').toHaveCount(1);
  await expect(featureHeaders(page).first()).toContainText(EPIC_LIVE);
  const order = await page.$$eval('[data-testid^="hub-feature-group-"]',
    els => els.map(e => e.getAttribute('data-testid')));
  expect(order.length, 'группа фичи и хвост «Без фичи»').toBe(2);
  expect(order[1], '«Без фичи» — последней').toBe('hub-feature-group-none');
  await shot(page, 'hub-all');

  // Чип «Ждут вас» (живой чат непрочитан): пустых заголовков остальных фич быть не должно.
  await page.getByText('Ждут вас', { exact: true }).click();
  await expect(featureHeaders(page), '«Ждут вас»: заголовок только у фичи с видимым чатом').toHaveCount(1);
  await expect(featureHeaders(page).first()).toContainText(EPIC_LIVE);
  for (const title of [EPIC_KEYONLY, EPIC_CLOSED, EPIC_OTHER]) {
    await expect(page.locator('[data-testid="feature-group-header"]', { hasText: title }),
      `«Ждут вас»: нет пустого заголовка «${title}»`).toHaveCount(0);
  }
  await shot(page, 'hub-chip-wait');

  // Чип «Непрочитанные» — то же.
  await page.getByText('Непрочитанные', { exact: true }).click();
  await expect(featureHeaders(page), '«Непрочитанные»: заголовок только у фичи с видимым чатом').toHaveCount(1);
  await expect(featureHeaders(page).first()).toContainText(EPIC_LIVE);
  for (const title of [EPIC_KEYONLY, EPIC_CLOSED, EPIC_OTHER]) {
    await expect(page.locator('[data-testid="feature-group-header"]', { hasText: title }),
      `«Непрочитанные»: нет пустого заголовка «${title}»`).toHaveCount(0);
  }
  await shot(page, 'hub-chip-unread');
  expectNoNoise(watchdog);
});

// ─── 2. Хаб «По фичам» под поиском: пустых заголовков нет ──────────────────────────────
test('2. хаб «По фичам»: под поиском пустых заголовков фич нет', async ({ page }) => {
  const watchdog = watch(page);
  await openHub(page);
  const search = page.getByRole('searchbox', { name: 'Поиск по чатам' });

  // Один символ — локальный фильтр по названию; группы рисуются, пустых заголовков нет.
  await search.fill('ж');
  await expect(featureHeaders(page), 'локальный поиск: заголовок только у фичи с совпавшим чатом')
    .toHaveCount(1);
  await expect(featureHeaders(page).first()).toContainText(EPIC_LIVE);
  for (const title of [EPIC_KEYONLY, EPIC_CLOSED, EPIC_OTHER]) {
    await expect(page.locator('[data-testid="feature-group-header"]', { hasText: title }),
      `поиск: нет пустого заголовка «${title}»`).toHaveCount(0);
  }
  await shot(page, 'hub-search-local');

  // Два и более символов — серверный поиск: выдача плоская, заголовков фич нет вовсе.
  await search.fill('живой');
  await expect(page.getByRole('listbox', { name: 'Результаты поиска' }), 'серверная выдача поиска')
    .toBeVisible({ timeout: 15_000 });
  await expect(featureHeaders(page), 'серверный поиск: заголовков фич нет (выдача плоская)').toHaveCount(0);
  await shot(page, 'hub-search-remote');
  expectNoNoise(watchdog);
});

// ─── 3. Список проекта в режиме «Фичи»: пустая группа К2 со строкой-ссылкой ────────────
test('3. список чатов проекта: пустая группа К2 со строкой-ссылкой ключевого чата', async ({ page }) => {
  const watchdog = watch(page);
  await page.setViewportSize({ width: 1280, height: 900 });
  await openProject(page, project1);

  const group = groupOf(page, EPIC_KEYONLY);
  await expect(group.locator('[data-testid="feature-group-header"]'), 'заголовок группы К2').toBeVisible();
  const link = group.locator('[data-testid="key-chat-link"]');
  await expect(link, 'в пустой группе — ровно одна строка-ссылка').toHaveCount(1);
  await expect(link).toContainText('в архиве');
  await expect(group.locator('[data-testid="chat-row-avatar"]'),
    'чатов в группе нет — только строка-ссылка').toHaveCount(0);
  await shot(page, 'list-k2-group');

  await link.click();
  await page.waitForURL(new RegExp(`#/chats/${keyArchId}`), { timeout: 15_000 });
  await expect(page.locator('[data-testid="chat-title"]'), 'клик открыл ключевой чат фичи')
    .toHaveText(EPIC_KEYONLY, { timeout: 15_000 });
  await shot(page, 'list-k2-opened');
  expectNoNoise(watchdog);
});

// ─── 4. Регресс: свёрнутая закрытая фича и обычный хаб ─────────────────────────────────
test('4. регресс: свёрнутая закрытая фича — строка видна, клик открывает чат', async ({ page }) => {
  const watchdog = watch(page);
  await page.setViewportSize({ width: 1280, height: 900 });
  await openProject(page, project1);

  const toggle = page.locator('[data-testid="closed-section-toggle"]');
  await expect(toggle, 'секция «Закрытые» есть').toBeVisible();
  const closedHeader = page.locator('[data-testid="feature-group-header"]', { hasText: EPIC_CLOSED });
  if (await closedHeader.count() === 0) await toggle.click();
  await expect(closedHeader, 'закрытая фича в секции «Закрытые»').toBeVisible();

  // Группа свёрнута — строка-ссылка всё равно видна.
  const group = groupOf(page, EPIC_CLOSED);
  const chevron = group.locator('[data-testid="feature-group-chevron"]');
  await expect(chevron, 'группа свёрнута по умолчанию').toHaveAttribute('aria-expanded', 'false');
  const link = group.locator('[data-testid="key-chat-link"]');
  await expect(link, 'в свёрнутой группе строка-ссылка видна').toBeVisible();
  await shot(page, 'regress-closed-collapsed');

  await link.click();
  await page.waitForURL(new RegExp(`#/chats/${keyClosedId}`), { timeout: 15_000 });
  await expect(page.locator('[data-testid="chat-title"]'), 'клик по строке открыл ключевой чат закрытой фичи')
    .toHaveText(EPIC_CLOSED, { timeout: 15_000 });
  await shot(page, 'regress-closed-opened');
  expectNoNoise(watchdog);
});

test('5. регресс: хаб «По фичам» рисуется как раньше — фича → «Без фичи», переключение вида', async ({ page }) => {
  const watchdog = watch(page);
  await openHub(page);

  // Обычная раскладка: фича с чатом, под ней хвост «Без фичи».
  await expect(featureHeaders(page), 'заголовок фичи с чатом').toHaveCount(1);
  const order = await page.$$eval('[data-testid^="hub-feature-group-"]',
    els => els.map(e => e.getAttribute('data-testid')));
  expect(order.length, 'две группы: фича и хвост').toBe(2);
  expect(order[1], '«Без фичи» последней').toBe('hub-feature-group-none');

  // Переключение вида: «Список» — плоский, заголовков фич нет; назад «По фичам» — снова группа.
  await page.getByRole('button', { name: 'Список', exact: true }).click();
  await expect(featureHeaders(page), 'вид «Список»: заголовков фич нет').toHaveCount(0);
  await shot(page, 'hub-view-list');

  await page.getByRole('button', { name: 'По фичам', exact: true }).click();
  await expect(featureHeaders(page), 'возврат к «По фичам»: заголовок фичи снова один').toHaveCount(1);
  await expect(featureHeaders(page).first()).toContainText(EPIC_LIVE);
  await shot(page, 'hub-view-features-back');
  expectNoNoise(watchdog);
});
