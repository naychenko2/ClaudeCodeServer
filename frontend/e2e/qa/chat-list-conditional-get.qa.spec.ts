import { test, expect, type APIRequestContext } from '@playwright/test';
import { api, login, type Api } from './helpers';

// Дефект «условный GET L2 не работает из UI»: кэш браузера на авторизованные ответы
// не создаётся (Chromium), при принудительном 304 — пустой экран. Проверка фикса —
// клиентский условный GET в request(): повторный GET /api/chats (после reload) идёт
// с If-None-Match, сервер отвечает 304 без тела, список применяется из кэша —
// карточки видны, empty-state не показывается.
//
// Сервер (ETagJsonResult) в проверку входит: его 304 по If-None-Match уже покрыт
// ChatListConditionalGetTests. Здесь — UI-поток: страница, idb, fetch-заголовки.

const PREFIX = 'qa-cgid-';
const BASE_URL = (process.env.PLAYWRIGHT_BASE_URL || 'http://localhost:5000').replace(/\/+$/, '');

let request: APIRequestContext;
let token: string;
let client: Api;
let chatId = '';
let chatName = '';

test.describe.configure({ mode: 'serial' });

test.beforeAll(async ({ playwright, baseURL }) => {
  request = await playwright.request.newContext({ baseURL });
  token = await login(request);
  client = api(request, token);
  // Засев: чат вне проекта с именем — что искать в списке после 304
  chatName = `${PREFIX}${Date.now()}`;
  const chat = await client.post<{ id: string }>('/api/chats', { name: chatName });
  chatId = chat.id;
});

test.afterAll(async () => {
  if (chatId) await client.del(`/api/chats/${chatId}`).catch(() => {});
  await request?.dispose();
});

// GET /api/chats — точно по пути (поллинг и refetch идут в ту же ручку)
function isChatsGetUrl(url: string, method: string): boolean {
  try {
    return new URL(url).pathname === '/api/chats' && method === 'GET';
  } catch {
    return false;
  }
}

test('повторный GET /api/chats после reload: If-None-Match → 304 → список из кэша', async ({ page, context }) => {
  // Ошибки приложения (с BASE_URL): ERR_FAILED от намеренно заблокированных внешних
  // шрифтов (route.abort) — ожидаемый шум маршрутизации, в проверку не входит
  const errors: string[] = [];
  page.on('console', m => {
    if (m.type() !== 'error') return;
    if (!(m.location()?.url ?? '').startsWith(BASE_URL)) return;
    errors.push(`[error] ${m.text()}`);
  });
  page.on('pageerror', e => errors.push(`[pageerror] ${e}`));
  // Внешние ресурсы блокируются (см. chat-perf-wave2: ERR_NETWORK_CHANGED на обрыве внешней сети)
  await context.route('**/*', (route) =>
    route.request().url().startsWith(BASE_URL) ? route.continue() : route.abort(),
  );
  const userId = JSON.parse(Buffer.from(token.split('.')[1], 'base64').toString()).sub as string;
  await context.addInitScript(([tk, uid]) => {
    localStorage.setItem('cc_token', tk as string);
    localStorage.setItem('cc_user_id', uid as string);
  }, [token, userId]);

  // Лента ответов /api/chats за весь тест: статус + был ли условный заголовок
  const chats: Array<{ status: number; ifNoneMatch: string | null }> = [];
  page.on('response', (r) => {
    if (isChatsGetUrl(r.url(), r.request().method())) {
      chats.push({ status: r.status(), ifNoneMatch: r.request().headers()['if-none-match'] ?? null });
    }
  });

  // Первый вход: список приходит полным 200 (кэша ещё нет), карточка засеянного чата видна
  await page.goto('/#/chats');
  const card = page.locator('.cc-card-shadow').filter({ hasText: chatName });
  await expect(card).toBeVisible();

  // Reload: список обязан примениться из кэша (главный фикс дефекта — не пустой экран)
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(card).toBeVisible({ timeout: 15000 });

  // Второй GET в этой же вкладке — условный: If-None-Match был, сервер ответил 304
  expect(chats.some(c => c.ifNoneMatch), 'повторный GET несёт If-None-Match').toBeTruthy();
  expect(chats.some(c => c.status === 304), 'сервер отвечает 304 без тела').toBeTruthy();
  // Итог: приложение без ошибок консоли
  expect(errors, `ошибки консоли: ${errors.join('; ')}`).toEqual([]);
});
