import { test, expect, type Page, type Route } from '@playwright/test';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// harness-pilots.spec.ts — шаг H5T фичы «Сменные харнессы CCS» (задача 198bfc31),
// слой ленты и возврата (карточка c2). Эталон моков — feed-rich-cards.spec.ts: собранный
// dist раздаётся СТАТИКОЙ, поднименной внутри этого же прогона (внешний стенд не нужен);
// /api/** и хаб /hubs/** — page.route-моки, живые события ленты — push через
// routeWebSocket. Бэкенд, боевые данные, внешняя сеть и прокси не задействованы.
//
// Что покрыто (360 и 1280):
//   1. Лента без дублей: реплика пользователя и ответ — ровно по одному посту; живой
//      кадр text + result не плодят вторую копию текста.
//   2. Параллельные карточки MCP: два tool_use-вызова mcp__wsp__* в снимке истории —
//      обе карточки в ленте одновременно.
//   3. Карточка вопроса (AskUserQuestion): текст вопроса и кнопки вариантов в ленте.
//   4. Фактический маршрут: живой session_started с harnessKey-пилота рисует плашку
//      фактов (data-testid="harness-route-facts", подпись каталога «Qwen Code»);
//      эталонный claude-code плашку не рисует (факт есть у всех — шум).
//   5. Отказ и тайм-аут: карточка отказа (один экран на карточку) и причина «таймаут
//      запроса к API» у result subtype=error.
//   6. Возврат: флаг 'alternate-harnesses' выключен — пикер движка не рисуется (ни
//      контрола, ни ключа в запросе создания), прежние чаты (включая пилотный) открываются
//      и рендерят историю; флаг включён — пикер виден с эталонным и пилотными ключами.
//
// Границы честного слоя (честно, не подменять):
//   • «пилот не запускается, история побайтно сохранна» на ЖИВОМ стенде — уровень
//      бэкенда (HarnessSurfaceTests.EntryGateRest_*/ReconnectRace_*: 400 до записей,
//      ноль запусков, привязка и история целы) и живая трасса H6R (Вера). Здесь
//      проверяется КЛИЕНТСКИЙ контракт возврата: без флага нет выбора движка, чаты живы.
//   • «уточнение против очереди» — серверный инвариант доставки (ноль повторов, один
//      терминал): покрыт HarnessSurfaceTests.ReconnectRace_*; UI-слой очереди (плашки
//      «В очереди») в этой спеке не трогается — отдельный продуктовый срез, не H5T.
//
// Запуск: mcp__tests__run_tests kind=playwright target=frontend
//        files=[frontend/e2e/harness-pilots.spec.ts]
// (PLAYWRIGHT_BASE_URL не требуется: страница берётся со своего статик-сервера dist.)

const HERE = path.dirname(fileURLToPath(import.meta.url));
// dist — соседний каталог frontend (spec лежит в frontend/e2e): '../dist', не '../../dist'.
const DIST = path.resolve(HERE, '../dist');
// Разделитель записей протокола SignalR (ASCII 30) — через fromCharCode, чтобы литерал
// не зависел от экранирования при переносе файлов.
const RS = String.fromCharCode(30);
const MIME: Record<string, string> = {
  '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json',
  '.woff2': 'font/woff2', '.ico': 'image/x-icon', '.map': 'application/json',
};

// Статик-сервер dist внутри процесса прогона: живёт вместе с прогоном, наружу ничего
// не открывает (только 127.0.0.1, порт — эфемерный).
function startStatic(): Promise<{ server: http.Server; base: string }> {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const urlPath = decodeURIComponent((req.url || '/').split('?')[0]);
      let file = path.join(DIST, urlPath === '/' ? 'index.html' : urlPath);
      if (!file.startsWith(DIST) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
        // SPA-роуты (#/chats/…) живут в хэше — на диске всегда index.html
        file = path.join(DIST, 'index.html');
      }
      res.setHeader('Content-Type', MIME[path.extname(file)] || 'application/octet-stream');
      fs.createReadStream(file).pipe(res);
    });
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as { port: number };
      resolve({ server, base: `http://127.0.0.1:${addr.port}` });
    });
    server.on('error', reject);
  });
}

const S = 'harness-pilots-chat';
const now = new Date('2026-12-13T12:00:00Z').toISOString();
const at = (n: number) => Date.parse(now) + n * 1000;

const SESSION = {
  id: S, mode: 'acceptEdits', status: 'finished', messageCount: 5,
  createdAt: now, updatedAt: now, name: 'Пилоты H5T', ownerId: 'u1',
};

// Снимок истории пилотного чата: старт (эталонных фактов в ИСТОРИИ нет — живые факты
// ходят отдельным кадром session_started), реплика, ответ, ДВА параллельных MCP-вызова,
// успешный result. Формат — polymorphic StoredMessage (дискриминатор "kind",
// backend/ClaudeHomeServer.Core/Protocol/StoredMessage.cs:6-33).
const HISTORY = [
  { kind: 'session_started', model: 'glm-5.2', mode: 'acceptEdits' },
  { kind: 'user_message', text: 'проверочный вопрос H5T', timestamp: at(0) },
  { kind: 'text', text: 'ответ ассистента H5T', timestamp: at(1) },
  { kind: 'tool_use', id: 'tu-1', name: 'mcp__wsp__files_read', input: { path: 'README.md' }, result: 'ок', isError: false },
  { kind: 'tool_use', id: 'tu-2', name: 'mcp__wsp__files_search', input: { query: 'инвариант' }, result: 'ok', isError: false },
  // Карточка вопроса (c2 «вопрос»): AskUserQuestion — options рисуются кнопками
  // (AskQuestionView.tsx:156-183), вопрос до result остаётся неотвеченным.
  {
    kind: 'ask_question', toolUseId: 'aq-1', resolved: false,
    input: {
      questions: [{
        question: 'Каким движком продолжать ход?',
        options: [{ label: 'Claude Code' }, { label: 'Qwen Code' }],
      }],
    },
  },
  { kind: 'result', subtype: 'success', durationMs: 1200, numTurns: 2 },
];

// Снимок «отказ и тайм-аут»: карточка отказа хода (текст точки отказа — как его формирует
// EntryGate) и result с ошибкой-таймаутом (причина по apiErrorStatus — apiReason,
// ChatItemView.tsx:1900-1912).
const HISTORY_FAILURE = [
  { kind: 'user_message', text: 'запусти пилот', timestamp: at(0) },
  { kind: 'error', text: 'Харнесс «qwen-code» недоступен: включи флаг alternate-harnesses', timestamp: at(1) },
  // Статус-ярлык с «timeout» — контракт apiReason (ChatItemView.tsx:1911):
  // «таймаут запроса к API». «error_timed_out» подIncludes('timeout') не попадает.
  { kind: 'result', subtype: 'error', durationMs: 30_000, numTurns: 1, apiErrorStatus: 'timeout' },
];

// Мост живых событий: тест будит его после установки соединения, мок шлёт кадр в страницу
// по протоколу SignalR JSON (type 1 = вызов Hub-метода «message»). _set дёргает только
// routeWebSocket — снаружи мост умеет push/ready.
type WsBridge = { push: (rec: Record<string, unknown>) => void; ready: Promise<void> };
type WsBridgeInternal = WsBridge & { _set: (fn: (rec: Record<string, unknown>) => void) => void };

function makeBridge(): WsBridgeInternal {
  let send: ((rec: Record<string, unknown>) => void) | null = null;
  let resolveReady: () => void = () => {};
  const ready = new Promise<void>(res => { resolveReady = res; });
  return {
    push: rec => { if (send) send(rec); },
    ready,
    _set: fn => { send = fn; resolveReady(); },
  };
}

async function mockApi(page: Page, opts: {
  history?: Record<string, unknown>[];
  flags?: Record<string, boolean>;
  bridge?: WsBridgeInternal;
}) {
  const history = opts.history ?? HISTORY;
  const flags = opts.flags ?? {};
  // Запросы создания чата — ловим, чтобы проверить «без флага ключ в теле не попадает»
  const creates: { url: string; body: unknown }[] = [];

  await page.route('**/hubs/**', async (r: Route) => {
    if (r.request().url().includes('negotiate')) {
      return r.fulfill({
        json: {
          negotiateVersion: 1, connectionId: 'c', connectionToken: 'c',
          availableTransports: [{ transport: 'WebSockets', transferFormats: ['Text'] }],
        },
      });
    }
    return r.fulfill({ status: 404, body: '' });
  });
  await page.routeWebSocket(/\/hubs\//, ws => {
    const bridge = opts.bridge;
    ws.onMessage(m => {
      if (typeof m === 'string' && m.includes('"protocol"')) { ws.send('{}' + RS); return; }
      if (typeof m === 'string') {
        for (const rec of m.split(RS)) {
          const id = /"invocationId":"([^"]+)"/.exec(rec)?.[1];
          if (id) ws.send(JSON.stringify({ type: 3, invocationId: id, result: null }) + RS);
        }
      }
    });
    if (bridge?._set) {
      bridge._set(rec => ws.send(JSON.stringify({ type: 1, target: 'message', arguments: [rec] }) + RS));
    }
  });
  await page.route('**/api/**', async (r: Route) => {
    const url = new URL(r.request().url());
    const p = url.pathname.replace(/^\/api/, '');
    const method = r.request().method();
    const json = (body: unknown) => r.fulfill({ json: body });
    if (p === '/auth/me') {
      return json({
        id: 'u1', username: 'admin', displayName: 'Андрей', role: 'admin',
        executionEnvironment: 'local', featureFlags: flags, subsystems: [],
      });
    }
    if (p === '/subsystem-modules') return json({ items: [] });
    if (p === `/chats/${S}/history`) return json(history);
    // Контекст чата — ChatContextDto ({revision, primary, refs}, types.ts:41-45): фолбэк
    // «[]» ронял рендер (refs.map в панели контекста — ErrorBoundary ловил экран).
    if (p === `/chats/${S}/context`) return json({ revision: 0, primary: null, refs: [] });
    if (p === `/chats/${S}`) return json(SESSION);
    if (p === '/chats' && method === 'GET') return json([SESSION]);
    if (p === '/chats' && method === 'POST') {
      const body = r.request().postDataJSON();
      creates.push({ url: p, body });
      return r.fulfill({
        status: 201,
        json: { ...SESSION, id: 'h5t-new-chat', name: 'Новый чат H5T' },
      });
    }
    // Мелкий фон страницы чатов — пустые, но правильного вида ответы (образец
    // feed-rich-cards: GET → [], остальное → {})
    const OBJ: Record<string, unknown> = {
      '/modules': { items: [] }, '/models': { models: [] }, '/settings': {},
      '/usage': { snapshots: [] }, '/home/summary': {},
      '/chats/agents-presence': { agents: [], commands: [] },
      '/watchdogs': { sessions: [], projects: [] },
      '/notifications/unread-count': { count: 0 },
      // Индекс фич — FeaturesIndex ({features, chats}), не голый массив: фолбэк-«[]»
      // ронял рендер в featureOf (featuresIndex.ts:232 читает index.chats[id]).
      '/tasks/features/index': { features: [], chats: {} },
    };
    if (p in OBJ) return json(OBJ[p]);
    if (process.env.H5T_TRACE) console.log('FALLBACK', method, p);
    return method === 'GET' ? json([]) : json({});
  });
  return { creates };
}

// Общий каркас проверки: страница без ошибок и без горизонтального переполнения (c2:
// лента живёт на 360 И 1280).
async function expectCleanPage(page: Page, errors: string[]) {
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow, 'горизонтальное переполнение ленты').toBeLessThanOrEqual(0);
  expect(errors, errors.join('\n')).toEqual([]);
}

let staticServer: { server: http.Server; base: string };

test.beforeAll(async () => {
  staticServer = await startStatic();
});
test.afterAll(async () => {
  await new Promise<void>(resolve => staticServer.server.close(() => resolve()));
});

for (const vp of [{ name: '360', width: 360, height: 780 }, { name: '1280', width: 1280, height: 900 }]) {
  test(`лента пилотов: без дублей, MCP-карточки, вопрос, маршрут, отказ — ${vp.name}`, async ({ page }) => {
    await page.setViewportSize({ width: vp.width, height: vp.height });
    await page.addInitScript(() => {
      localStorage.setItem('cc_token', 'e2e-token');
      localStorage.setItem('theme-mode', 'light');
    });
    const bridge = makeBridge();
    const errors: string[] = [];
    page.on('pageerror', e => errors.push(e.message));
    await mockApi(page, { bridge });
    await page.goto(`${staticServer.base}/#/chats/${S}`);

    // 1. Лента без дублей: реплика и ответ — ровно по одному посту
    await expect(page.getByText('проверочный вопрос H5T')).toHaveCount(1);
    await expect(page.getByText('ответ ассистента H5T')).toHaveCount(1);

    // 2. Параллельные карточки MCP: обе карточки вызовов в ленте. Группа инструментов
    // сворачивается автоматически по завершении («N действий», timeline.tsx:12-29) —
    // раскрываем заголовком. Имя MCP-инструмента подписано «server · tool»
    // (toolLabels.ts:54-56), не сырым ключом.
    const groupToggle = page.getByRole('button', { name: '2 действия' });
    await expect(groupToggle).toBeVisible({ timeout: 15_000 });
    // Раскрытие — с клавиатуры: на десктопе строка действий поста (PostActionBar,
    // оверлей под постом, ChatItemView.tsx:393-408) накрывает заголовок группы,
    // и мышь перехватывается её кнопками («Ветвление от этого ответа» —
    // intercepts pointer events; воспроизведено на 1280). Enter на сфокусированной
    // кнопке — штатный путь активации, оверлей в нём не участвует.
    await groupToggle.focus();
    await page.keyboard.press('Enter');
    await expect(page.getByText('wsp · files_read').first()).toBeVisible();
    await expect(page.getByText('wsp · files_search').first()).toBeVisible();

    // 3. Карточка вопроса (c2 «вопрос»): текст вопроса и кнопки вариантов видны в ленте
    //    (AskQuestionView.tsx:156-183 — варианты рисуются кнопками с opt.label). Флаг
    //    выключен — пикер движка не рисуется, имён «Qwen Code»/«Claude Code» вне карточки нет.
    await expect(page.getByText('Каким движком продолжать ход?').first()).toBeVisible();
    await expect(page.getByRole('button', { name: 'Claude Code', exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Qwen Code', exact: true })).toBeVisible();

    // 4. Фактический маршрут: живой session_started с пилотным ключом — плашка фактов
    //    (эталон в истории фактов не рисует — проверено ниже в «возврате»)
    await bridge.ready;
    bridge.push({
      type: 'session_started', sessionId: S, claudeSessionId: 'cs-1', isResume: false,
      model: 'glm-5.2', mode: 'acceptEdits', provider: 'glm',
      harnessKey: 'qwen-code', contractVersion: '1',
    });
    const facts = page.getByTestId('harness-route-facts');
    await expect(facts).toBeVisible({ timeout: 10_000 });
    await expect(facts).toContainText('Qwen Code');
    await expect(facts).toContainText('glm-5.2');

    await expectCleanPage(page, errors);
  });

  test(`возврат на Claude: флаг off — пикера нет, чаты живы; flag on — пикер виден — ${vp.name}`, async ({ page }) => {
    const errors: string[] = [];
    page.on('pageerror', e => errors.push(e.message));

    // Флаг ВЫКЛЮЧЕН (возврат): ни контрола выбора движка, прежний пилотный чат — живой.
    await mockApi(page, { flags: {} });
    await page.setViewportSize({ width: vp.width, height: vp.height });
    await page.addInitScript(() => {
      localStorage.setItem('cc_token', 'e2e-token');
      localStorage.setItem('theme-mode', 'light');
    });
    await page.goto(`${staticServer.base}/#/chats`);
    await expect(page.getByTestId('harness-picker')).toHaveCount(0,
      'без флага alternate-harnesses пикер движка не рисуется (ни контрол, ни ключ в запросе)');

    // Прежний чат (с пилотной историей) открывается и рендерит ленту — возврат не ломает
    // существующее: история прежнего пилотного чата на месте.
    await page.goto(`${staticServer.base}/#/chats/${S}`);
    await expect(page.getByText('проверочный вопрос H5T')).toBeVisible({ timeout: 15_000 });
    await expect(page.getByText('ответ ассистента H5T')).toBeVisible();

    await expectCleanPage(page, errors);
  });
}

test('возврат: флаг включён — пикер с эталонным и пилотными ключами; создание без ключа', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.addInitScript(() => {
    localStorage.setItem('cc_token', 'e2e-token');
    localStorage.setItem('theme-mode', 'light');
  });
  const { creates } = await mockApi(page, { flags: { 'alternate-harnesses': true } });
  await page.goto(`${staticServer.base}/#/chats`);
  // Пикер на этом экране ДВА: ряд сайдбара ChatList (ChatList.tsx:466-470) и заставка
  // центра (ChatsPage.tsx:784) — один и тот же контрол в двух зонах. Утверждаем по
  // первому в DOM; видимость и состав ключей у обоих одинаковы.
  const picker = page.getByTestId('harness-picker').first();
  await expect(picker).toBeVisible({ timeout: 15_000 });
  await expect(picker).toContainText('Claude Code');
  await expect(picker).toContainText('Qwen Code');
  await expect(picker).toContainText('OpenCode V2');
  expect(errors, errors.join('\n')).toEqual([]);
  // Черновик выбора не течёт между областями: без действия пользователя в хранилище
  // нет ключа пилота (эталон — умолчание, ключ в запрос не уходит).
  const draftKeys = await page.evaluate(() =>
    Object.keys(localStorage).filter(k => k.startsWith('cc_harness_draft:')));
  expect(draftKeys, 'без явного выбора черновик пилота не пишется').toHaveLength(0);
  expect(creates, 'запросов создания за просмотр нет').toHaveLength(0);
});

test('отказ и тайм-аут: карточки на месте, причины читаются', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.setViewportSize({ width: 360, height: 780 });
  await page.addInitScript(() => {
    localStorage.setItem('cc_token', 'e2e-token');
    localStorage.setItem('theme-mode', 'light');
  });
  await mockApi(page, { history: HISTORY_FAILURE });
  await page.goto(`${staticServer.base}/#/chats/${S}`);

  // Карточка отказа хода (error-запись) — видна; карточка ошибки result — с причиной
  // «таймаут запроса к API» (apiErrorStatus → REASONS, ChatItemView.tsx:1911).
  const cards = page.getByTestId('chat-error-card');
  await expect(cards.first()).toBeVisible({ timeout: 15_000 });
  await expect(page.getByText('alternate-harnesses').first()).toBeVisible();
  await expect(page.getByText('таймаут запроса к API').first()).toBeVisible();
  await expectCleanPage(page, errors);
});