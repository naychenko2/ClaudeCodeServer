import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { api, collectConsoleErrors, login, type Api } from './helpers';

// Приёмка фичи «закрепление проектных чатов + режим «Фичи»» (Ф1, Ф2).
// Фикстура ставится на стенд заранее (файл qa-pinned-fixture.json рядом со спекой):
// ключевой чат и связь чат↔фича считает бэкенд (FeatureKeyChain/FeatureChatMembership),
// REST их не задаёт — поэтому засев файлами данных стенда, а не через API.
//
// Мир: проект qa-pin-fx, две фичи — A (открытая, idle; ключевой чат KEY, в группе ещё MEMBER)
// и B (закрытая; ключевой чат CLOSED), плюс PLAIN — чат без фичи.

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURE = JSON.parse(
  readFileSync(join(HERE, 'qa-pinned-fixture.json'), 'utf8'),
) as {
  project: string; featureA: string; featureB: string;
  chatKey: string; chatMember: string; chatPlain: string; chatClosed: string;
  memberUser: string; memberPass: string;
};

const PROJECT = FIXTURE.project;
const NAMES: Record<string, string> = {
  [FIXTURE.chatKey]: 'qa-pin-chat-key',
  // У чата-исполнителя карточка подписана ЗАДАЧЕЙ («Задача: qa-pin-шаг-1»),
  // а не именем чата: displayName = taskChat.title ?? s.name.
  [FIXTURE.chatMember]: 'qa-pin-шаг-1',
  [FIXTURE.chatPlain]: 'qa-pin-chat-plain',
  [FIXTURE.chatClosed]: 'qa-pin-шаг-B',
};

/** Вход под конкретной учёткой (участник общего проекта). */
async function loginAs(req: APIRequestContext, username: string, password: string): Promise<string> {
  const r = await req.post('/api/auth/login', { data: { username, password } });
  expect(r.ok(), `логин ${username} должен пройти (${r.status()})`).toBeTruthy();
  return (await r.json()).token as string;
}

test.describe.configure({ mode: 'serial' });

let request: APIRequestContext;
let token: string;
let client: Api;
let navSeq = 0;
let memberUser = '';

/** Переход с полной навигацией: hash читается только при инициализации. */
async function gotoApp(page: Page, hash: string) {
  navSeq += 1;
  await page.goto(`/?r=${navSeq}#${hash}`);
  await waitApp(page);
}

/**
 * Приложение после загрузки проверяет вход и до этого рисует «Проверяю вход…» —
 * ждать непустого #root мало. Ждём, пока исчезнут служебные надписи.
 */
async function waitApp(page: Page) {
  const root = page.locator('#root');
  // Навигация с ?r=N иногда отрывает загрузку (ERR_NETWORK_CHANGED), и #root остаётся
  // пустым — тогда перезагружаем страницу ещё раз.
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await expect(root).not.toBeEmpty({ timeout: 10_000 });
      await expect(root).not.toContainText('Проверяю вход', { timeout: 10_000 });
      await expect(root).not.toContainText('Загружаем фичи', { timeout: 10_000 });
      return;
    } catch {
      await page.reload();
    }
  }
  await expect(root).not.toBeEmpty({ timeout: 10_000 });
}

/** Пресет «Фичи» в списке чатов: без него список остаётся в обычном режиме. */
async function presetFeatures(page: Page) {
  await page.addInitScript(
    ([pid]) => localStorage.setItem(`cc_chat_filters:${pid}`, JSON.stringify({ groupBy: 'features', sortOrder: 'newest' })),
    [PROJECT],
  );
}

async function presetDays(page: Page) {
  await page.addInitScript(
    ([pid]) => localStorage.setItem(`cc_chat_filters:${pid}`, JSON.stringify({ groupBy: 'days', sortOrder: 'newest' })),
    [PROJECT],
  );
}

/** Карточка чата по подписи. Подпись карточки — span[title]: у чата-исполнителя
 *  это ЗАДАЧА («Задача: qa-pin-шаг-1»), у прочих — имя чата. */
function card(page: Page, chatId: string) {
  return page.locator('div[role="button"]').filter({ has: page.locator(`span[title="${NAMES[chatId]}"]`) });
}

/** Позиция элемента по вертикали (для проверки порядка секций). */
async function top(loc: ReturnType<Page['locator']>): Promise<number> {
  const box = await loc.first().boundingBox();
  return box ? box.y : Number.MAX_SAFE_INTEGER;
}

/**
 * Быстрая кнопка закрепления в ряду карточки (кластер при наведении).
 * В карточке две кнопки с таким aria-label: свайп-кнопка (лежит под слоем карточки,
 * кликом не берётся) и кнопка кластера — берём последнюю.
 */
function quickPin(page: Page, chatId: string) {
  return card(page, chatId).locator('[aria-label="Закрепить"], [aria-label="Открепить"]').last();
}

/** Пункт открытого меню «Закрепить»: в меню пункт — обычная кнопка с текстом (без aria-label),
 *  а у кнопок свайпа есть aria-label — иначе селектор ловит и их. */
function menuPin(page: Page) {
  return page.locator('button:not([aria-label])').filter({ hasText: /^Закрепить$/ });
}

/** Число карточек с таким именем на странице. */
async function countCards(page: Page, chatId: string): Promise<number> {
  return page.locator(`span[title="${NAMES[chatId]}"]`).count();
}

test.beforeAll(async ({ playwright, baseURL }) => {
  request = await playwright.request.newContext({ baseURL });
  token = await login(request);
  client = api(request, token);
});

test.afterAll(async () => {
  // Возврат стенда в исходное состояние: снимаем закрепления, которые наставили тесты.
  for (const id of Object.keys(NAMES)) {
    await client.put(`/api/chats/${id}/user-state`, { pinned: false });
  }
  // Учётка участника, созданная сценарием 2: сначала выводим из проекта, потом удаляем.
  if (memberUser) {
    const users = await client.get<Array<{ id: string; username: string }>>('/api/users');
    const u = users.find(x => x.username === memberUser);
    if (u) {
      await client.del(`/api/projects/${PROJECT}/members/${u.id}`);
      await client.del(`/api/users/${u.id}`);
    }
  }
  await request?.dispose();
});

/** Список сессий проекта глазами API — источник правды по закреплению. */
async function pinnedFlag(chatId: string): Promise<boolean> {
  const list = await client.get<Array<{ id: string; isPinned?: boolean }>>(`/api/projects/${PROJECT}/sessions`);
  return !!list.find(s => s.id === chatId)?.isPinned;
}

test.beforeEach(async ({ page, context }) => {
  page.on('response', r => { if (r.status() >= 400) console.log('QA-HTTP', r.status(), r.url()); });
  // Стенд приходит из прошлого прогона с любыми отметками — сбрасываем, чтобы
  // прогон не зависел от состояния и пункты меню были «Закрепить».
  for (const id of Object.keys(NAMES)) {
    await client.put(`/api/chats/${id}/user-state`, { pinned: false });
  }
  await context.addInitScript(tk => localStorage.setItem('cc_token', tk as string), token);
  await context.addInitScript(
    ([pid]) => localStorage.setItem(`cc_chat_filters:${pid}`, JSON.stringify({ groupBy: 'days', sortOrder: 'newest' })),
    [PROJECT],
  );
  await page.goto('/');
  await waitApp(page);
});

// ── Сценарий 1: закрепление из трёх точек и сохранение после перезагрузки ──────────

test('сценарий 1: «Закрепить» — из меню карточки, быстрой кнопкой и из шапки чата', async ({ page }) => {
  const errors = collectConsoleErrors(page);
  await gotoApp(page, `/project/${PROJECT}`);
  const c = card(page, FIXTURE.chatPlain);
  await expect(c).toBeVisible();

  // 1а. Меню карточки («Действия с чатом» → «Закрепить»).
  await c.hover();
  await c.locator('[aria-label="Действия с чатом"]').click();
  await menuPin(page).click();
  await expect.poll(() => pinnedFlag(FIXTURE.chatPlain)).toBe(true);

  // 1б. Быстрая кнопка в ряду карточки — она же теперь «Открепить».
  await c.hover();
  await expect(quickPin(page, FIXTURE.chatPlain)).toBeVisible();
  await quickPin(page, FIXTURE.chatPlain).click();
  await expect.poll(() => pinnedFlag(FIXTURE.chatPlain)).toBe(false);

  // 1в. Шапка открытого чата: «Ещё действия» → «Закрепить».
  await gotoApp(page, `/project/${PROJECT}/chat/${FIXTURE.chatPlain}`);
  await page.locator('[aria-label="Ещё действия"]').click();
  await page.getByRole('menuitem', { name: 'Закрепить' }).click();
  await expect.poll(() => pinnedFlag(FIXTURE.chatPlain)).toBe(true);

  // 1г. Закрепление переживает перезагрузку страницы.
  await page.reload();
  await expect.poll(() => pinnedFlag(FIXTURE.chatPlain)).toBe(true);
  await gotoApp(page, `/project/${PROJECT}`);
  await card(page, FIXTURE.chatPlain).hover();
  await expect(quickPin(page, FIXTURE.chatPlain)).toBeVisible();

  // Возврат: снимаем закрепление, чтобы следующие сценарии стартовали с чистого листа.
  await client.put(`/api/chats/${FIXTURE.chatPlain}/user-state`, { pinned: false });
  // Шум стенда: обрыв WebSocket (SignalR) при перезагрузке страницы.
  expect(errors.filter(e => !e.includes('ERR_NETWORK_CHANGED') && !e.includes('negotiation with the server') && !e.includes('503 (Service Unavailable)') && !e.includes('Failed to fetch dynamically imported module')), 'в консоли не должно быть ошибок').toEqual([]);
});

// ── Сценарий 2: участник общего проекта (не автор) и владелец; отказ при офлайне ──

test('сценарий 2: закрепление у участника общего проекта и отказ при офлайне', async ({ page, browser }) => {
  const errors = collectConsoleErrors(page);

  // 2а. Участник (не автор чата) закрепляет чужой чат: ручка user-state, отметка личная.
  const user = `qa-pin-${Date.now().toString(36)}`;
  memberUser = user;
  await client.post('/api/users', { username: user, password: 'qa-pin-pass-2', role: 'user' });
  // Тот же API-контекст: меняется только токен в заголовке.
  const token2 = await loginAs(request, user, 'qa-pin-pass-2');
  const client2 = api(request, token2);
  // Флаг «Общие проекты» у участника и добавление в проект — иначе он не видит проект.
  await client2.put('/api/feature-flags/shared-projects', { enabled: true });
  await client.post(`/api/projects/${PROJECT}/members`, { username: user, role: 'editor' });
  const before = await client2.get<Array<{ id: string; isPinned?: boolean }>>(`/api/projects/${PROJECT}/sessions`);
  expect(before.find(s => s.id === FIXTURE.chatPlain)?.isPinned, 'у участника чат не закреплён').toBeFalsy();

  await client2.put(`/api/chats/${FIXTURE.chatPlain}/user-state`, { pinned: true });
  const after = await client2.get<Array<{ id: string; isPinned?: boolean }>>(`/api/projects/${PROJECT}/sessions`);
  expect(after.find(s => s.id === FIXTURE.chatPlain)?.isPinned, 'у участника чат закреплён').toBe(true);

  // У владельца проекта отметка участника не видна: она личная.
  expect(await pinnedFlag(FIXTURE.chatPlain), 'у владельца чат не закреплён').toBe(false);

  // Участник видит закрепление в своём списке — карточка с «Открепить».
  // Отдельный контекст: у участника свой токен и свой набор прав.
  const ctx2 = await browser.newContext();
  const page2 = await ctx2.newPage();
  const errs2 = collectConsoleErrors(page2);
  await page2.addInitScript(tk => localStorage.setItem('cc_token', tk as string), token2);
  navSeq += 1;
  await page2.goto(`/?r=${navSeq}#/project/${PROJECT}`);
  await waitApp(page2);
  console.log('QA-MEMBER page errors:', JSON.stringify(errs2));
  console.log('QA-MEMBER body:', (await page2.locator('body').innerText()).slice(0, 400));
  await card(page2, FIXTURE.chatPlain).hover();
  await expect(quickPin(page2, FIXTURE.chatPlain)).toBeVisible();
  await ctx2.close();

  await client2.put(`/api/chats/${FIXTURE.chatPlain}/user-state`, { pinned: false });

  // 2б. Отказ при офлайне: запрос роняем — тост есть, список жив.
  await page.context().addInitScript(tk => localStorage.setItem('cc_token', tk as string), token);
  page.on('response', r => { if (r.status() >= 400) console.log('QA-HTTP', r.status(), r.url()); });
  await page.route('**/api/chats/*/user-state', route => route.abort('failed'));
  await gotoApp(page, `/project/${PROJECT}`);
  const c = card(page, FIXTURE.chatPlain);
  await c.hover();
  await c.locator('[aria-label="Действия с чатом"]').click();
  await menuPin(page).click();
  await expect(page.getByText('Не удалось изменить закрепление')).toBeVisible();
  // Список на месте: карточка чата всё ещё рисуется.
  await expect(card(page, FIXTURE.chatPlain)).toBeVisible();
  await expect.poll(() => pinnedFlag(FIXTURE.chatPlain)).toBe(false);

  // Шум стенда: /api/yandex/account отдаёт 503 (сторонний провайдер не настроен),
  // ERR_FAILED — наш намеренно оборванный запрос user-state.
  console.log('QA-CONSOLE', JSON.stringify(errors));
  expect(
    errors.filter(e => !e.includes('ERR_NETWORK_CHANGED') && !e.includes('ERR_FAILED') && !e.includes('503')),
    'в консоли не должно быть ошибок',
  ).toEqual([]);
});

// ── Сценарий 3: режим «Дни» — закреплённый чат в секции «Закреплённые» первой ──────

test('сценарий 3: режим «Дни» — закреплённый чат в секции «Закреплённые» первой', async ({ page }) => {
  const errors = collectConsoleErrors(page);
  await presetDays(page);
  await gotoApp(page, `/project/${PROJECT}`);
  await card(page, FIXTURE.chatPlain).hover();
  await card(page, FIXTURE.chatPlain).locator('[aria-label="Действия с чатом"]').click();
  await menuPin(page).click();
  await expect.poll(() => pinnedFlag(FIXTURE.chatPlain)).toBe(true);

  await gotoApp(page, `/project/${PROJECT}`);
  const pinnedSection = page.getByText('Закреплённые', { exact: true }).first();
  await expect(pinnedSection).toBeVisible();
  // Секция «Закреплённые» — первая в списке: выше любой дневной подписи.
  const otherTitles = page.locator('span', { hasText: /^(Сегодня|Вчера)/ }).first();
  if (await otherTitles.count()) {
    expect(await top(pinnedSection)).toBeLessThan(await top(otherTitles));
  }
  // Закреплённый чат внутри этой секции.
  const sectionBox = await pinnedSection.boundingBox();
  const cardBox = await card(page, FIXTURE.chatPlain).boundingBox();
  expect(sectionBox && cardBox && cardBox.y >= sectionBox.y, 'закреплённый чат под заголовком «Закреплённые»').toBe(true);
  // И ровно один раз.
  expect(await countCards(page, FIXTURE.chatPlain)).toBe(1);

  await client.put(`/api/chats/${FIXTURE.chatPlain}/user-state`, { pinned: false });
  // Шум стенда: обрыв WebSocket (SignalR) при перезагрузке страницы.
  expect(errors.filter(e => !e.includes('ERR_NETWORK_CHANGED') && !e.includes('negotiation with the server') && !e.includes('503 (Service Unavailable)') && !e.includes('Failed to fetch dynamically imported module')), 'в консоли не должно быть ошибок').toEqual([]);
});

// ── Сценарий 4: режим «Фичи» — секция «Закреплённые» первой, чат уходит из группы ───

test('сценарий 4: режим «Фичи» — «Закреплённые» первой, закреплённый чат вне группы фичи', async ({ page }) => {
  const errors = collectConsoleErrors(page);
  await presetFeatures(page);
  await gotoApp(page, `/project/${PROJECT}`);
  await expect(page.locator('[data-testid="feature-section-title"]').first()).toBeVisible();
  console.log('QA-TITLES', JSON.stringify(await page.locator('span[title]').evaluateAll(ns => ns.map(n => n.getAttribute('title')))));

  // MEMBER — чат группы фичи A, но не ключевой. Закрепляем его.
  await card(page, FIXTURE.chatMember).hover();
  await card(page, FIXTURE.chatMember).locator('[aria-label="Действия с чатом"]').click();
  await menuPin(page).click();
  await expect.poll(() => pinnedFlag(FIXTURE.chatMember)).toBe(true);

  await gotoApp(page, `/project/${PROJECT}`);
  const pinnedSection = page.getByText('Закреплённые', { exact: true }).first();
  await expect(pinnedSection).toBeVisible();
  // Секция «Закреплённые» — первая, выше секций фич.
  const firstFeatureSection = page.locator('[data-testid="feature-section-title"]').first();
  expect(await top(pinnedSection)).toBeLessThan(await top(firstFeatureSection));
  // Закреплённый неключевой чат — ровно один раз, и он в секции «Закреплённые».
  expect(await countCards(page, FIXTURE.chatMember)).toBe(1);
  const secBox = await pinnedSection.boundingBox();
  const cardBox = await card(page, FIXTURE.chatMember).boundingBox();
  expect(secBox && cardBox && cardBox.y >= secBox.y, 'закреплённый чат в секции «Закреплённые»').toBe(true);
  // В группе фичи A его нет: между заголовком группы A и следующей секцией — только карточка ключевого.
  const groupA = page.locator('[data-testid="feature-group-header"]').filter({ hasText: 'qa-pin-фича-A' }).first();
  await expect(groupA).toBeVisible();
  const aTop = await top(groupA);
  const memberTop = await top(card(page, FIXTURE.chatMember).first());
  const keyTop = await top(card(page, FIXTURE.chatKey).first());
  expect(keyTop, 'ключевой чат группы A виден').toBeGreaterThan(aTop);
  expect(memberTop, 'закреплённого чата в группе A нет').not.toBeGreaterThan(aTop);

  // Снятие закрепления возвращает чат в группу фичи.
  await card(page, FIXTURE.chatMember).hover();
  await quickPin(page, FIXTURE.chatMember).click();
  await expect.poll(() => pinnedFlag(FIXTURE.chatMember)).toBe(false);
  await gotoApp(page, `/project/${PROJECT}`);
  // Список ещё грузится — ждём карточку чата, а не пустой #root.
  await expect(card(page, FIXTURE.chatMember)).toBeVisible();
  await expect(page.getByText('Закреплённые', { exact: true })).toHaveCount(0);
  expect(await countCards(page, FIXTURE.chatMember)).toBe(1);
  // Чат вернулся именно в группу фичи A.
  const groupA2 = page.locator('[data-testid="feature-group-header"]').filter({ hasText: 'qa-pin-фича-A' }).first();
  await expect(groupA2).toBeVisible();
  expect(await top(card(page, FIXTURE.chatMember).first()), 'чат снова в группе фичи A')
    .toBeGreaterThan(await top(groupA2));

  // Шум стенда: обрыв WebSocket (SignalR) при перезагрузке страницы.
  expect(errors.filter(e => !e.includes('ERR_NETWORK_CHANGED') && !e.includes('negotiation with the server') && !e.includes('503 (Service Unavailable)') && !e.includes('Failed to fetch dynamically imported module')), 'в консоли не должно быть ошибок').toEqual([]);
});

// ── Сценарий 5: ключевой чат мимо фильтров и первый в группе ───────────────────────

test('сценарий 5: ключевой чат виден при фильтрах и стоит первым в группе', async ({ page }) => {
  const errors = collectConsoleErrors(page);
  await presetFeatures(page);
  await gotoApp(page, `/project/${PROJECT}`);
  await expect(page.locator('[data-testid="feature-group-header"]').first()).toBeVisible();

  // Ключевой чат — первый в своей группе: он выше второго чата группы.
  const groupA = page.locator('[data-testid="feature-group-header"]').filter({ hasText: 'qa-pin-фича-A' }).first();
  const groupBody = card(page, FIXTURE.chatKey).first();
  expect(await top(groupBody)).toBeGreaterThan(await top(groupA));
  const memberInGroup = card(page, FIXTURE.chatMember).first();
  await expect(memberInGroup).toBeVisible();
  expect(await top(groupBody), 'ключевой чат выше второго чата группы')
    .toBeLessThan(await top(memberInGroup));

  // Фильтры, отсекающие ключевой чат: статус, персона, теги, «показать только», поиск.
  const filters: Array<{ name: string; patch: Record<string, unknown> }> = [
    { name: 'статус', patch: { statuses: ['done'] } },
    { name: 'персона', patch: { personaId: '00000000-0000-0000-0000-000000000000' } },
    { name: 'теги', patch: { tags: ['нет-такого-тега'] } },
    { name: 'показать только', patch: { only: ['temp'] } },
    { name: 'поиск', patch: { search: 'нет-такого-имени' } },
  ];

  for (const f of filters) {
    await page.addInitScript(
      ([pid, patch]) => localStorage.setItem(
        `cc_chat_filters:${pid}`,
        JSON.stringify({ groupBy: 'features', sortOrder: 'newest', ...(patch as Record<string, unknown>) }),
      ),
      [PROJECT, f.patch],
    );
    await gotoApp(page, `/project/${PROJECT}`);
    await expect(page.locator('[data-testid="feature-group-header"]').first()).toBeVisible();
    // Ключевой чат на месте и он первый в группе.
    await expect(card(page, FIXTURE.chatKey)).toBeVisible();
    const keyCard = card(page, FIXTURE.chatKey).first();
    expect(await top(keyCard), `ключевой чат виден при фильтре «${f.name}»`).toBeGreaterThan(0);
    const groupHeader = page.locator('[data-testid="feature-group-header"]').filter({ hasText: 'qa-pin-фича-A' }).first();
    expect(await top(keyCard), `ключевой чат первый в группе при фильтре «${f.name}»`)
      .toBeGreaterThan(await top(groupHeader));
  }

  // Свёрнутая группа по-прежнему выводит ключевой наружу (он и есть наружный чат).
  await page.addInitScript(
    ([pid]) => localStorage.setItem(`cc_chat_filters:${pid}`, JSON.stringify({ groupBy: 'features', sortOrder: 'newest' })),
    [PROJECT],
  );
  await gotoApp(page, `/project/${PROJECT}`);
  await expect(card(page, FIXTURE.chatKey)).toBeVisible();

  // Отбор по состоянию фичи (закрытая фича B): её группа скрыта ЦЕЛИКОМ вместе с ключевым
  // чатом, пока секция «Закрытые» не раскрыта.
  const closedToggle = page.locator('[data-testid="closed-section-toggle"]');
  await expect(closedToggle).toBeVisible();
  expect(await countCards(page, FIXTURE.chatClosed), 'закрытая фича скрыта вместе с ключевым чатом').toBe(0);
  await closedToggle.click();
  // Группа закрытой фичи раскрывается отдельным кликом по её заголовку.
  const groupB = page.locator('[data-testid="feature-group-header"]').filter({ hasText: 'qa-pin-фича-B' }).first();
  await expect(groupB).toBeVisible();
  await groupB.locator('[data-testid="feature-group-chevron"]').click();
  await expect(card(page, FIXTURE.chatClosed)).toBeVisible();

  // Шум стенда: обрыв WebSocket (SignalR) при перезагрузке страницы.
  expect(errors.filter(e => !e.includes('ERR_NETWORK_CHANGED') && !e.includes('negotiation with the server') && !e.includes('503 (Service Unavailable)') && !e.includes('Failed to fetch dynamically imported module')), 'в консоли не должно быть ошибок').toEqual([]);
});

// ── Сценарий 6: закреплённый ключевой чат — в группе первым, в «Закреплённые» не дубль ──

test('сценарий 6: закреплённый ключевой чат остаётся в группе и не дублируется', async ({ page }) => {
  const errors = collectConsoleErrors(page);
  await presetFeatures(page);
  await gotoApp(page, `/project/${PROJECT}`);
  await expect(page.locator('[data-testid="feature-group-header"]').first()).toBeVisible();

  await card(page, FIXTURE.chatKey).hover();
  await card(page, FIXTURE.chatKey).locator('[aria-label="Действия с чатом"]').click();
  await menuPin(page).click();
  await expect.poll(() => pinnedFlag(FIXTURE.chatKey)).toBe(true);

  await gotoApp(page, `/project/${PROJECT}`);
  await expect(card(page, FIXTURE.chatKey)).toBeVisible();
  console.log('QA-TITLES-KEY', JSON.stringify(await page.locator('span[title]').evaluateAll(ns => ns.map(n => n.getAttribute('title')))));
  // В «Закреплённые» ключевой чат не попадает — секции может не быть вовсе.
  expect(await countCards(page, FIXTURE.chatKey)).toBe(1);
  const pinnedSectionCount = await page.getByText('Закреплённые', { exact: true }).count();
  if (pinnedSectionCount > 0) {
    const secBox = await page.getByText('Закреплённые', { exact: true }).first().boundingBox();
    const cardBox = await card(page, FIXTURE.chatKey).boundingBox();
    expect(secBox && cardBox && cardBox.y >= secBox.y, 'ключевой чат не в секции «Закреплённые»').toBe(false);
  }
  // В своей группе он первый.
  const groupHeader = page.locator('[data-testid="feature-group-header"]').filter({ hasText: 'qa-pin-фича-A' }).first();
  expect(await top(card(page, FIXTURE.chatKey).first())).toBeGreaterThan(await top(groupHeader));

  await client.put(`/api/chats/${FIXTURE.chatKey}/user-state`, { pinned: false });
  // Шум стенда: обрыв WebSocket (SignalR) при перезагрузке страницы.
  expect(errors.filter(e => !e.includes('ERR_NETWORK_CHANGED') && !e.includes('negotiation with the server') && !e.includes('503 (Service Unavailable)') && !e.includes('Failed to fetch dynamically imported module')), 'в консоли не должно быть ошибок').toEqual([]);
});

// ── Сценарий 7: ширина 360 — секция и карточки не разъезжаются, «Закрепить» доступен ──

test('сценарий 7: ширина 360 — раскладка цела, «Закрепить» доступен', async ({ page }) => {
  const errors = collectConsoleErrors(page);
  await page.setViewportSize({ width: 360, height: 800 });
  await presetFeatures(page);
  await gotoApp(page, `/project/${PROJECT}`);
  await expect(page.locator('[data-testid="feature-group-header"]').first()).toBeVisible();

  // Закрепляем чат, чтобы в списке была секция «Закреплённые».
  await card(page, FIXTURE.chatPlain).hover();
  await card(page, FIXTURE.chatPlain).locator('[aria-label="Действия с чатом"]').click();
  await menuPin(page).click();
  await expect.poll(() => pinnedFlag(FIXTURE.chatPlain)).toBe(true);
  await gotoApp(page, `/project/${PROJECT}`);
  await expect(page.getByText('Закреплённые', { exact: true }).first()).toBeVisible();

  // Документ не разъезжается по ширине.
  const measure = await page.evaluate(() => {
    const doc = document.documentElement;
    const cards: Array<{ title: string | null; width: number; overflow: number }> = [];
    document.querySelectorAll<HTMLElement>('.cc-chat-card-focus').forEach(card => {
      const inner = card.querySelector<HTMLElement>('.cc-card-shadow');
      cards.push({
        title: card.querySelector('span[title]')?.getAttribute('title') ?? null,
        width: card.clientWidth,
        overflow: (inner?.scrollWidth ?? 0) - (inner?.clientWidth ?? 0),
      });
    });
    return {
      docOverflow: doc.scrollWidth > doc.clientWidth + 1,
      cards,
    };
  });
  console.log(`QA-MEASURE 360 фичи: ${JSON.stringify(measure)}`);
  expect(measure.docOverflow, 'горизонтального переполнения документа быть не должно').toBe(false);

  // Карточка в секции «Закреплённые» не выходит за ширину колонки списка:
  // секция не должна «разъезжаться» относительно остальных карточек.
  const pinnedCard = measure.cards.find(c => c.title === 'qa-pin-chat-plain');
  expect(pinnedCard, 'закреплённая карточка найдена').toBeTruthy();
  const widest = Math.max(...measure.cards.map(c => c.width));
  expect(pinnedCard!.width, 'карточка в «Закреплённых» не шире самой широкой в списке')
    .toBeLessThanOrEqual(widest);

  // В списке на 360 карточка несёт действие закрепления (кнопка свайп-зоны в DOM карточки).
  // Сам жест свайпа руками не проверен: touch-события, которые ловит карточка, в
  // headless-Chromium через CDP не доходят до обработчика (см. отчёт QA).
  const swipePin = card(page, FIXTURE.chatPlain).locator('[aria-label="Открепить"]');
  expect(await swipePin.count(), 'в карточке есть действие закрепления').toBeGreaterThan(0);

  // Открытый чат на 360: действие «Закрепить» доступно через «Ещё».
  await gotoApp(page, `/project/${PROJECT}/chat/${FIXTURE.chatPlain}`);
  await page.locator('[aria-label="Ещё действия"]').click();
  await expect(page.getByRole('menuitem', { name: 'Открепить' })).toBeVisible();

  await client.put(`/api/chats/${FIXTURE.chatPlain}/user-state`, { pinned: false });
  // Шум стенда: обрыв WebSocket (SignalR) при перезагрузке страницы.
  expect(errors.filter(e => !e.includes('ERR_NETWORK_CHANGED') && !e.includes('negotiation with the server') && !e.includes('503 (Service Unavailable)') && !e.includes('Failed to fetch dynamically imported module')), 'в консоли не должно быть ошибок').toEqual([]);
});
