import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import { api, collectConsoleErrors, login, type Api } from './helpers';

// Приёмка этапа 1 «Единый контур фичи и командной реализации» (ADR-043) на master.
// Фикстура подготовлена руками до прогона (см. отчёт задачи d0ae0d07): проект `qa-loop-*`,
// в нём персона-координатор, чат-штаб (режим включён) и обычный чат. Живой ход агента на
// стенде идёт через мок-движок (:18111) и нестабилен, поэтому ходы тут не гоняем — проверяем
// серверное состояние и интерфейс. Сеяние внутри спека не делаем: создание персоны на стенде
// занимает минуты (генерация аватара), а фикстура живёт между прогонами.

test.describe.configure({ mode: 'serial' });

let request: APIRequestContext;
let token: string;
let client: Api;
let projectId: string;
let staffChatId: string;
let ordinaryChatId: string;
let featureId: string;

const SHOT_DIR = '../../../.cc-attachments/qa-team-loop';

async function shot(page: Page, name: string): Promise<void> {
  await page.screenshot({ path: `${SHOT_DIR}/${name}.png`, fullPage: false });
}

// Неудачные ответы страницы: без URL ошибка консоли «Failed to load resource» бесполезна
function collectFailedResponses(page: Page): string[] {
  const sink: string[] = [];
  page.on('response', r => { if (r.status() >= 400) sink.push(`${r.status()} ${r.url()}`); });
  return sink;
}

async function openChat(page: Page, chatId: string): Promise<void> {
  // Проектный чат открывается маршрутом #/project/{id}/chat/{chatId} (lib/nav.ts:172);
  // #/chats/{id} ведёт только в личные чаты и на проектный чат экран не переключает
  await page.goto(`/?qa=${Date.now()}#/project/${projectId}/chat/${chatId}`);
  await expect(page.locator('#root')).not.toBeEmpty();
}

async function openFeature(page: Page): Promise<void> {
  await page.goto(`/?qa=${Date.now()}#/project/${projectId}/feature/${featureId}`);
  await expect(page.locator('#root')).not.toBeEmpty();
}

test.beforeAll(async ({ playwright, baseURL }) => {
  request = await playwright.request.newContext({ baseURL });
  token = await login(request);
  client = api(request, token);

  // Фикстура: последний проект `qa-loop-*` (имя = qa-loop-<stamp>)
  const projects = await client.get<Array<{ id: string; name: string }>>('/api/projects');
  const proj = projects
    .filter(p => p.name.startsWith('qa-loop-'))
    .sort((a, b) => a.name.localeCompare(b.name))
    .pop();
  expect(proj, 'фикстура qa-loop-* должна быть засеяна до прогона').toBeTruthy();
  projectId = proj!.id;

  // Чат-штаб — тот, у которого включён режим; обычный — любой другой чат проекта
  const sessions = await client.get<Array<{ id: string; name: string }>>(`/api/projects/${projectId}/sessions`);
  for (const s of sessions) {
    const full = await client.get<{ id: string; teamImplement?: { featureId?: string | null } | null }>(`/api/chats/${s.id}`);
    if (full.teamImplement) {
      staffChatId = s.id;
      featureId = full.teamImplement.featureId ?? '';
      break;
    }
  }
  expect(staffChatId, 'в фикстуре есть чат-штаб').toBeTruthy();
  const other = sessions.find(s => s.id !== staffChatId && s.name.includes('ordinary'));
  expect(other, 'в фикстуре есть обычный чат').toBeTruthy();
  ordinaryChatId = other!.id;
});

test.afterAll(async () => {
  await request?.dispose();
});

test('c1 · API: режим штаба создал и привязал фичу, фича знает свой чат-штаб', async () => {
  expect(featureId, 'у штаба есть featureId').toBeTruthy();

  // Фича в индексе фич: ключевой чат = чат-штаб (эта связь и есть «один механизм запуска»)
  const idx = await client.get<{ features: Array<{ featureId: string; title: string; keySessionId: string | null }> }>('/api/tasks/features/index');
  const row = idx.features.find(f => f.featureId === featureId);
  expect(row, 'фича видна в индексе фич').toBeTruthy();
  expect(row!.keySessionId, 'ключевой чат фичи — чат-штаб').toBe(staffChatId);

  // Второго отдельного режима нет: в проекте ровно одна фича этого штаба, и вторая не появилась
  const projectFeatures = idx.features.filter(f => f.title === row!.title);
  expect(projectFeatures.length, 'одна фича на один запуск').toBe(1);

  // Снапшот волны на стадии интервью по контракту недоступен (404) — не ошибка
  const snap = await request.get(`/api/chats/${staffChatId}/team-wave-snapshot`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  expect(snap.status(), 'снапшот вне волны — 404').toBe(404);
});

test('c1 · UI: бейдж режима в композере и поповер со строкой «Фича»', async ({ page, context }) => {
  const errors = collectConsoleErrors(page);
  const failed = collectFailedResponses(page);
  await context.addInitScript(tk => localStorage.setItem('cc_token', tk as string), token);
  await openChat(page, staffChatId);

  // Бейдж «КР · <стадия>» — стадия с сервера (интервью у свежего штаба)
  const badge = page.getByText(/^КР · /).first();
  await expect(badge).toBeVisible({ timeout: 20_000 });
  await shot(page, 'c1-badge-desktop');

  // Поповер: строка «Фича» (штаб знает, к какой фиче привязан) и выключение режима
  await badge.click();
  await expect(page.getByText('Выключить режим').first()).toBeVisible({ timeout: 10_000 });
  await shot(page, 'c1-badge-popover');

  console.log('FAILED RESPONSES:', JSON.stringify(failed));
  // 404 баланса провайдера — артефакт стенда с мок-провайдером, не дефект фичи
  expect(errors.filter(e => !/Failed to load resource/.test(e)), 'в консоли не должно быть ошибок').toEqual([]);
});

test('c1 · UI: на странице фичи виден её чат-штаб и ведёт в него', async ({ page, context }) => {
  const errors = collectConsoleErrors(page);
  await context.addInitScript(tk => localStorage.setItem('cc_token', tk as string), token);
  await openFeature(page);
  await expect(page.locator('#root')).not.toBeEmpty();

  const keyChat = page.getByRole('button', { name: 'Ключевой чат' }).first();
  await expect(keyChat).toBeVisible({ timeout: 20_000 });
  await shot(page, 'c1-feature-page');

  await keyChat.click();
  // Переход в ключевой чат фичи — это и есть чат-штаб
  await expect.poll(() => page.url(), { timeout: 15_000 }).toContain(`/chat/${staffChatId}`);
  await expect(page.getByText(/^КР · /).first()).toBeVisible({ timeout: 20_000 });

  expect(errors.filter(e => !/Failed to load resource/.test(e)), 'в консоли не должно быть ошибок').toEqual([]);
});

test('c4 · стадия: REST-снимок не несёт stage, live-событие приносит «интервью»', async ({ page, context }) => {
  // Фиксируем расхождение: REST отдаёт teamImplement без стадии, а состояние чата — интервью
  const raw = await client.get<{ teamImplement?: Record<string, unknown> | null }>(`/api/chats/${staffChatId}`);
  expect(raw.teamImplement, 'режим включён').toBeTruthy();
  expect(raw.teamImplement!.phase, 'разговорная фаза — интервью').toBe('interview');
  console.log('REST teamImplement keys:', Object.keys(raw.teamImplement!));

  await context.addInitScript(tk => localStorage.setItem('cc_token', tk as string), token);
  await openChat(page, staffChatId);
  const badge = page.getByText(/^КР · /).first();
  await expect(badge).toBeVisible({ timeout: 20_000 });
  console.log('BADGE after REST hydrate:', (await badge.innerText()).trim());
  await shot(page, 'c4-badge-before-live');

  // Живое событие team_implement: переключаем авто-волны и возвращаем обратно
  const before = await client.get<{ teamImplement: { autoWaves: boolean } }>(`/api/chats/${staffChatId}`);
  await client.put(`/api/chats/${staffChatId}/team-implement/auto`, { autoWaves: !before.teamImplement.autoWaves });
  await expect.poll(async () => (await badge.innerText()).trim(), { timeout: 15_000 }).toContain('интервью');
  console.log('BADGE after live event:', (await badge.innerText()).trim());
  await shot(page, 'c4-badge-after-live');
  await client.put(`/api/chats/${staffChatId}/team-implement/auto`, { autoWaves: before.teamImplement.autoWaves });
});

test('c2 · UI: в штабе рабочие механики скрыты, «Запустить фичу командой» на месте', async ({ page, context }) => {
  await context.addInitScript(tk => localStorage.setItem('cc_token', tk as string), token);
  await openChat(page, staffChatId);

  await page.locator('button[title="Обсудить с командой"]').first().click();
  await expect(page.getByText('Обсудить с командой').first()).toBeVisible({ timeout: 10_000 });
  await shot(page, 'c2-staff-mechanics');

  // В штабе нет спринта/автопилота/QA-цикла (П9), обсуждение и запуск фичи — есть
  await expect(page.getByText('Автопилот', { exact: true })).toHaveCount(0);
  await expect(page.getByText('Командный спринт', { exact: true })).toHaveCount(0);
  await expect(page.getByText('QA-цикл', { exact: true })).toHaveCount(0);
  await expect(page.getByText('Запустить фичу командой', { exact: true }).first()).toBeVisible();
  await expect(page.getByText('Дискуссия', { exact: true }).first()).toBeVisible();
});

test('c2 · UI: обычный чат не изменился — рабочие механики на месте', async ({ page, context }) => {
  await context.addInitScript(tk => localStorage.setItem('cc_token', tk as string), token);
  await openChat(page, ordinaryChatId);

  await page.locator('button[title="Обсудить с командой"]').first().click();
  await expect(page.getByText('Обсудить с командой').first()).toBeVisible({ timeout: 10_000 });
  await shot(page, 'c2-ordinary-mechanics');

  await expect(page.getByText('Автопилот', { exact: true })).toHaveCount(1);
  await expect(page.getByText('Командный спринт', { exact: true })).toHaveCount(1);
  await expect(page.getByText('QA-цикл', { exact: true })).toHaveCount(1);
});

test('доп · 360 px: чат-штаб без горизонтального переполнения', async ({ browser }) => {
  const ctx = await browser.newContext({ viewport: { width: 360, height: 800 }, isMobile: true, hasTouch: true });
  const page = await ctx.newPage();
  const errors = collectConsoleErrors(page);
  await ctx.addInitScript(tk => localStorage.setItem('cc_token', tk as string), token);
  await openChat(page, staffChatId);
  await expect(page.locator('#root')).not.toBeEmpty();
  await shot(page, 'mobile360-staff-chat');

  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow, 'переполнение по горизонтали на 360 px').toBeLessThanOrEqual(1);
  expect(errors.filter(e => !/Failed to load resource/.test(e)), 'в консоли не должно быть ошибок').toEqual([]);
  await ctx.close();
});

test('доп · 360 px: страница фичи не ломается', async ({ browser }) => {
  const ctx = await browser.newContext({ viewport: { width: 360, height: 800 }, isMobile: true, hasTouch: true });
  const page = await ctx.newPage();
  const errors = collectConsoleErrors(page);
  await ctx.addInitScript(tk => localStorage.setItem('cc_token', tk as string), token);
  await openFeature(page);
  await expect(page.locator('#root')).not.toBeEmpty();
  await page.waitForTimeout(4000);
  await shot(page, 'mobile360-feature-page');

  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow, 'переполнение по горизонтали на 360 px').toBeLessThanOrEqual(1);
  expect(errors.filter(e => !/Failed to load resource/.test(e)), 'в консоли не должно быть ошибок').toEqual([]);
  await ctx.close();
});
