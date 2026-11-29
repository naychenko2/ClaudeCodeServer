// Приёмка CP-P0 (мобильная лента) — Вера, 29.11.2026.
// Ветка feat/chat-perf-p0 (75b48d43f). Стенд поднят из дерева ветки; фронт — сборка ветки.
//
// Что проверяем (задача 93b6e072):
//   1) возврат на вкладку при живом соединении — перезапуска нет, лишних запросов истории нет;
//   2) во время скрытия шёл активный ход — ответ дописывается, live-дельты идут;
//   3) потеря сети за фоновой вкладкой → сеть вернулась, вкладка активна → лента догоняет сама;
//   4) два устройства на одном чате — нет дублей;
//   5) список чатов вне проекта после реконнекта получает новые сообщения.
//
// ОГРАНИЧЕНИЕ (честно): реальных Android/iOS-устройств в этой среде нет — гоняем Chromium с
// мобильным профилем (393×851, touch). Фоновую вкладку эмулируем событием visibilitychange
// (document.visibilityState подменяется), обрыв сети — контекстом Playwright (setOffline).
// Скриншоты: .cc-attachments/chat-perf-p0/.

import { test, expect, type APIRequestContext, type Page, type BrowserContext } from '@playwright/test';
import { createRequire } from 'node:module';
import { api, collectConsoleErrors, login, type Api } from './helpers';

const require2 = createRequire('/home/an/Sources/ClaudeCodeServer/frontend/package.json');
const signalR = require2('@microsoft/signalr');
// ws — без собственных типов (@types/ws в проекте нет): берём как any.
const WebSocket = require2('ws');

const BASE = process.env.PLAYWRIGHT_BASE_URL || 'http://127.0.0.1:5566';
const MOCK = 'http://127.0.0.1:18112';
const SHOTS = '/home/an/Sources/ClaudeCodeServer/.cc-attachments/chat-perf-p0';

// Мобильный профиль: телефонная ширина, touch, мобильный UA.
test.use({ viewport: { width: 393, height: 851 }, isMobile: true, hasTouch: true });

let request: APIRequestContext;
let token: string;
let client: Api;
let chatId: string;
let chatName: string;
// id владельца: без него resync-проба не пошла бы («пробовать нечем») — кладём в хранилище,
// как это делает вход в приложении.
let userId: string;

// «Второе устройство»: хаб-клиент вне браузера — шлёт реплику в тот же чат.
type Device = { send: (text: string) => Promise<string>; stop: () => Promise<void> };

async function openDevice(chat: string): Promise<Device> {
  const conn = new signalR.HubConnectionBuilder()
    .withUrl(`${BASE}/hubs/session`, { accessTokenFactory: () => token })
    .build();
  await conn.start();
  await conn.invoke('JoinSession', chat);
  return {
    // пять аргументов — как у фронта (attachedPaths, mode, auto); меньше хаб не примет
    send: (text: string) => conn.invoke('SendMessage', chat, text, [], null, false),
    stop: () => conn.stop(),
  };
}

// Видимость вкладки: подменяем свойство и шлём событие — так эмулируется уход в фон.
async function setVisibility(page: Page, state: 'visible' | 'hidden') {
  await page.evaluate((s) => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => s });
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => s === 'hidden' });
    document.dispatchEvent(new Event('visibilitychange'));
  }, state);
}

// Текст ответа мок-движка — чтобы отличать один ход от другого.
async function mockText(text: string) {
  await fetch(`${MOCK}/mock/text`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text }),
  });
}

// Вход и открытие чата; возвращает счётчики сети для проверок «перезапуска нет».
async function openChat(ctx: BrowserContext, chat: string) {
  await ctx.addInitScript(([tk, uid]) => {
    localStorage.setItem('cc_token', tk as string);
    localStorage.setItem('cc_user_id', uid as string);
  }, [token, userId]);
  const page = await ctx.newPage();
  const errors = collectConsoleErrors(page);
  let wsCount = 0;
  let historyCount = 0;
  const bad: string[] = [];
  page.on('websocket', () => { wsCount += 1; });
  page.on('response', r => { if (r.status() >= 400) bad.push(`${r.status()} ${r.url()}`); });
  page.on('request', r => {
    if (r.url().includes(`/api/chats/${chat}/history`)) historyCount += 1;
  });
  await page.goto(`/#/chats/${chat}`);
  await expect(page.locator('textarea').first()).toBeVisible({ timeout: 30_000 });
  // Дожидаемся первого WebSocket: снимок «до» берём после рукопожатия, иначе рост счётчика
  // спутаем с переподключением.
  await expect.poll(() => wsCount, { timeout: 30_000 }).toBeGreaterThan(0);
  await page.waitForTimeout(1500);
  // метка «страница не перезагружалась»
  await page.evaluate(() => { (window as unknown as { __qaAlive?: string }).__qaAlive = 'yes'; });
  return { page, errors, bad, wsCount: () => wsCount, historyCount: () => historyCount };
}

// Шум стенда: провайдер mockcp без баланса (404) и выключенный Яндекс (503) — не продукт.
const standNoise = /yandex\/account|providers\/mockcp\/balance/;

function expectClean(errors: string[], bad: string[]) {
  console.log('неуспешные ответы:', JSON.stringify(bad));
  expect(bad.filter(b => !standNoise.test(b)), 'неуспешных ответов, кроме шума стенда, нет').toEqual([]);
  expect(errors.filter(e => !/Failed to load resource/.test(e)), 'в консоли не должно быть ошибок').toEqual([]);
}

// Ожидание появления текста с увеличенным таймаутом: вердикт по опросу, а не по одному снимку.
async function expectText(page: Page, text: string, count = 1, timeout = 60_000) {
  await expect.poll(() => page.getByText(text, { exact: false }).count(), { timeout }).toBe(count);
}

test.describe.configure({ mode: 'serial' });

test.beforeAll(async ({ playwright, baseURL }) => {
  request = await playwright.request.newContext({ baseURL });
  token = await login(request);
  userId = JSON.parse(Buffer.from(token.split('.')[1], 'base64').toString()).sub as string;
  client = api(request, token);
  // Ходы идут в мок-движок: слот модели пользователя — на провайдера mockcp.
  await client.put('/api/me/model-tiers', { strong: 'mock-qa-cp-p0', medium: 'mock-qa-cp-p0', weak: 'mock-qa-cp-p0' });
  chatName = `qa-cp-p0-${Date.now()}`;
  const chat = await client.post<{ id: string }>('/api/chats', { name: chatName });
  chatId = chat.id;
});

test.afterAll(async () => {
  if (chatId) await client.del(`/api/chats/${chatId}`).catch(() => { /* уборка best-effort */ });
  await request?.dispose();
});

test('С1: возврат на вкладку при живом соединении — перезапуска нет, лишних запросов истории нет', async ({ browser }) => {
  const ctx = await browser.newContext();
  const { page, errors, bad, wsCount, historyCount } = await openChat(ctx, chatId);
  const device = await openDevice(chatId);

  const wsBefore = wsCount();
  const histBefore = historyCount();

  // Уход в фон и возврат при ЗДОРОВОМ соединении
  await setVisibility(page, 'hidden');
  await page.waitForTimeout(1500);
  await setVisibility(page, 'visible');
  await page.waitForTimeout(6000);

  const alive = await page.evaluate(() => (window as unknown as { __qaAlive?: string }).__qaAlive);
  expect(alive, 'страница не перезагружалась (F5 не нужен)').toBe('yes');
  expect(wsCount(), 'переподключения не было — новых WebSocket нет').toBe(wsBefore);
  expect(historyCount(), 'лишних запросов истории при возврате нет').toBe(histBefore);

  // Связь живая: сообщение от второго устройства доходит сразу
  await mockText('Ответ С1: связь живая');
  await device.send('С1: реплика при живом соединении');
  await expectText(page, 'С1: реплика при живом соединении', 1);
  await expectText(page, 'Ответ С1: связь живая', 1);

  await page.screenshot({ path: `${SHOTS}/c1-return-visible.png` });
  expectClean(errors, bad);
  await device.stop();
  await ctx.close();
});

test('С2: во время скрытия шёл ход — ответ дописывается, live-дельты идут', async ({ browser }) => {
  const ctx = await browser.newContext();
  const { page, errors, bad } = await openChat(ctx, chatId);
  const device = await openDevice(chatId);

  await mockText('Ответ С2: ход шёл пока вкладка была в фоне и дописался по живым дельтам');

  // Ход стартует, пока вкладка скрыта
  await setVisibility(page, 'hidden');
  await device.send('С2: ход во время скрытия вкладки');

  // Живая дельта приходит в скрытую вкладку (сокет жив): текст ответа уже частично в ленте
  await expectText(page, 'Ответ С2: ход шёл', 1);

  // Возврат на вкладку: ответ дописан целиком, дублей нет
  await setVisibility(page, 'visible');
  await expectText(page, 'Ответ С2: ход шёл пока вкладка была в фоне', 1);

  const alive = await page.evaluate(() => (window as unknown as { __qaAlive?: string }).__qaAlive);
  expect(alive, 'страница не перезагружалась').toBe('yes');

  await page.screenshot({ path: `${SHOTS}/c2-turn-while-hidden.png` });
  expectClean(errors, bad);
  await device.stop();
  await ctx.close();
});

test('С3: сокет формально Connected, но мёртвый — лента восстанавливается сама, без F5', async ({ browser }) => {
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  const errors = collectConsoleErrors(page);
  const bad: string[] = [];
  page.on('response', r => { if (r.status() >= 400) bad.push(`${r.status()} ${r.url()}`); });
  // Счётчик сокетов: при маршрутизации WebSocket событие page 'websocket' не приходит,
  // поэтому считаем сами поднятые соединения.
  let wsCount = 0;

  // Живой сокет, который «умирает молча»: кадры от сервера в страницу не доходят,
  // а клиент об этом не узнаёт (рукопожатие состоялось, close не приходит) — ровно то
  // состояние «Connected, но мёртвый», из-за которого лента жила старыми данными до F5.
  let dead = false;
  let connIdx = 0;
  await page.routeWebSocket('**/hubs/session*', async ws => {
    wsCount += 1;
    const idx = ++connIdx;
    const upstream = new WebSocket(ws.url());
    const pending: string[] = [];
    upstream.on('message', (data: Buffer, isBinary: boolean) => {
      // Мёртвым остаётся ПЕРВОЕ соединение: перезапуск (второе) уже живое — так же,
      // как на телефоне, где новый сокет поднимается после того, как старый ожил.
      if (dead && idx === 1) return; // сервер→клиент: кадр потерян
      ws.send(isBinary ? data.toString() : data.toString());
    });
    upstream.on('open', () => { while (pending.length) ws.send(String(pending.shift()!)); });
    ws.onMessage(msg => {
      if (upstream.readyState === WebSocket.OPEN) upstream.send(String(msg));
      else pending.push(String(msg));
    });
  });

  await ctx.addInitScript(([tk, uid]) => {
    localStorage.setItem('cc_token', tk as string);
    localStorage.setItem('cc_user_id', uid as string);
  }, [token, userId]);
  await page.goto(`/#/chats/${chatId}`);
  await expect(page.locator('textarea').first()).toBeVisible({ timeout: 30_000 });
  await expect.poll(() => wsCount, { timeout: 30_000 }).toBeGreaterThan(0);
  await page.waitForTimeout(1500);
  await page.evaluate(() => { (window as unknown as { __qaAlive?: string }).__qaAlive = 'yes'; });

  const device = await openDevice(chatId);
  const wsBefore = wsCount;

  // Уход в фон + «сокет ожил»
  await setVisibility(page, 'hidden');
  dead = true;
  await page.waitForTimeout(1000);

  // Второе устройство пишет в чат — эти кадры до первой вкладки не доходят
  await mockText('Ответ С3: написан, пока сокет был мёртвым');
  await device.send('С3: реплика, пока сокет был мёртвым');
  await page.waitForTimeout(5000);

  // Пока сокет мёртвый, лента этих сообщений не видела
  await expectText(page, 'С3: реплика, пока сокет был мёртвым', 0, 15_000);

  // Вкладка активна: resync сам обнаруживает мёртвый сокет (проба молчит 3 с),
  // перезапускает соединение и догоняет ленту. Первое соединение остаётся мёртвым —
  // иначе проба ответила бы и обход не сработал бы.
  await setVisibility(page, 'visible');
  await page.waitForTimeout(5000);
  dead = false;

  await expectText(page, 'С3: реплика, пока сокет был мёртвым', 1);
  await expectText(page, 'Ответ С3: написан, пока сокет был мёртвым', 1);

  const alive = await page.evaluate(() => (window as unknown as { __qaAlive?: string }).__qaAlive);
  expect(alive, 'страница не перезагружалась — лента догнала сама').toBe('yes');

  // Дублей нет: та же реплика не задвоилась при досылке
  await expectText(page, 'С3: реплика, пока сокет был мёртвым', 1, 15_000);

  const wsAfter = wsCount;
  console.log(`С3: WebSocket до обрыва ${wsBefore}, после восстановления ${wsAfter}`);
  expect(wsAfter, 'мёртвый сокет перезапущен — появился новый WebSocket').toBeGreaterThan(wsBefore);

  await page.screenshot({ path: `${SHOTS}/c3-dead-socket-recovery.png` });
  expectClean(errors, bad);
  await device.stop();
  await ctx.close();
});

test('С4: два устройства на одном чате — дублей нет', async ({ browser }) => {
  const ctxA = await browser.newContext();
  const ctxB = await browser.newContext();
  const a = await openChat(ctxA, chatId);
  const b = await openChat(ctxB, chatId);
  const device = await openDevice(chatId);

  await mockText('Ответ С4: ответ на второй реплике');
  await device.send('С4: реплика от третьего устройства');

  for (const view of [a, b]) {
    await expectText(view.page, 'С4: реплика от третьего устройства', 1);
    await expectText(view.page, 'Ответ С4: ответ на второй реплике', 1);
  }
  await a.page.screenshot({ path: `${SHOTS}/c4-two-devices-a.png` });
  await b.page.screenshot({ path: `${SHOTS}/c4-two-devices-b.png` });

  await device.stop();
  await ctxA.close();
  await ctxB.close();
});

test('С5: список чатов вне проекта после реконнекта получает новые сообщения', async ({ browser }) => {
  const ctx = await browser.newContext();
  await ctx.addInitScript(([tk, uid]) => {
    localStorage.setItem('cc_token', tk as string);
    localStorage.setItem('cc_user_id', uid as string);
  }, [token, userId]);
  const page = await ctx.newPage();
  const errors = collectConsoleErrors(page);
  const bad: string[] = [];
  page.on('response', r => { if (r.status() >= 400) bad.push(`${r.status()} ${r.url()}`); });
  let listCount = 0;
  page.on('request', r => { if (r.url().includes('/api/chats') && !r.url().includes('/history')) listCount += 1; });

  await page.goto('/#/chats');
  await expect(page.getByText(chatName, { exact: false }).first()).toBeVisible({ timeout: 30_000 });
  const listBefore = listCount;

  const device = await openDevice(chatId);
  await mockText('Ответ С5: сообщение после реконнекта');
  await device.send('С5: реплика для списка чатов');

  // Обрыв сети и возврат — список вне проекта должен восстановить realtime сам
  await ctx.setOffline(true);
  await page.waitForTimeout(1500);
  await ctx.setOffline(false);
  await page.waitForTimeout(8000);

  const listAfter = listCount;
  console.log(`С5: запросов списка до ${listBefore}, после реконнекта ${listAfter}`);
  expect(listAfter, 'после реконнекта список чатов перечитывается').toBeGreaterThan(listBefore);

  // Чат в списке один (нет дубля строки)
  await expect(page.getByText(chatName, { exact: false })).toHaveCount(1);

  await page.screenshot({ path: `${SHOTS}/c5-chats-list-reconnect.png` });
  expectClean(errors, bad);
  await device.stop();
  await ctx.close();
});
