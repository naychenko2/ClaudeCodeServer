import { test, expect, type APIRequestContext, type Request, type Response } from '@playwright/test';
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
  // Внешние ресурсы блокируются (см. chat-perf-wave2: ERR_NETWORK_CHANGED на обрыве внешней сети)
  await context.route('**/*', (route) =>
    route.request().url().startsWith(BASE_URL) ? route.continue() : route.abort(),
  );
  const userId = JSON.parse(Buffer.from(token.split('.')[1], 'base64').toString()).sub as string;
  await context.addInitScript(([tk, uid]) => {
    localStorage.setItem('cc_token', tk as string);
    localStorage.setItem('cc_user_id', uid as string);
  }, [token, userId]);

  // Первый вход: список приходит полным 200 (кэша ещё нет), карточка засеянного чата видна
  await page.goto('/#/chats');
  const card = page.locator('.cc-card-shadow').filter({ hasText: chatName });
  await expect(card).toBeVisible();

  // Reload: второй GET — условный. Заголовок запроса и статус ответа ловим до reload.
  const chatsResponse = page.waitForEvent('response', (r: Response) => isChatsGetUrl(r.url(), r.request().method()));
  const chatsRequest = page.waitForEvent('request', (r: Request) => isChatsGetUrl(r.url(), r.method()));
  await page.reload({ waitUntil: 'domcontentloaded' });
  const resp = await chatsResponse;
  const req = await chatsRequest;
  expect(req.headers()['if-none-match'], 'reload-запрос несёт If-None-Match').toBeTruthy();
  expect(resp.status(), 'сервер отвечает 304 без тела').toBe(304);

  // 304 применён телом из кэша: карточка чата видна, empty-state «О чём поговорим?» — нет
  await expect(card).toBeVisible();
  const emptyState = page.getByText('О чём поговорим?');
  await expect(emptyState).toHaveCount(0);
});
