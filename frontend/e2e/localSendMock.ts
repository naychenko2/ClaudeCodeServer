import type { Page, Route, WebSocketRoute } from '@playwright/test';

// Мок-хаб для local-send.spec.ts (LS-1): бэкенд не нужен — /api/** и хабы замоканы,
// собранный dist раздаётся статикой (тот же приём, что у contextRowMock.ts:137–158;
// общий мок НЕ трогается — здесь свой мир теста). Тест управляет исходом SendMessage:
//   outcome — что вернёт хаб ('started' | 'queued' | …);
//   delayMs — задержка ответа (E1: 3000 мс — окно «Отправляется…» управляемое);
//   pushPending — перед ответом разослать снимок pending_messages (E2): так делает живой
//     сервер — очередь рассылается ДО возврата исход-результата (PendingQueueService
//     BroadcastPendingAsync внутри SendMessageAsync). Кадры события и результата уходят
//     ОДНИМ send (склейка протокола SignalR): клиент обрабатывает их в одной задаче, и
//     React коммитит карточку очереди и снятие слоя «Отправляется…» одним рендером —
//     проверка E2 детерминирована.

export const P = 'proj-ls';
export const S = 'chat-ls';

// Разделитель записей протокола SignalR (U+001E): через fromCharCode — литеральный
// управляющий символ в исходнике читается плохо и зря его ищет линтер
const RS = String.fromCharCode(30);

export const now = new Date('2026-12-14T10:00:00Z').toISOString();

export interface World {
  // Исход SendMessage (по умолчанию 'started' — ход запущен)
  outcome: string;
  // Задержка ответа хаба, мс: 0 — сразу
  delayMs: number;
  // Перед ответом разослать pending_messages со своей репликой в очереди (E2)
  pushPending: boolean;
  // Записи ленты чата (E1: 30 записей или пустой чат)
  feed: Record<string, unknown>[];
  hubs: WebSocketRoute[];
  invocations: { target: string; args: unknown[] }[];
}

let world: World;
export const w = () => world;

export function newWorld(o: Partial<World> = {}) {
  world = { outcome: 'started', delayMs: 0, pushPending: false, feed: [], hubs: [], invocations: [], ...o };
  return world;
}

const PROJECT = {
  id: P, name: 'Чат отправки', rootPath: '/tmp/ls', createdAt: now, updatedAt: now, ownerId: 'u1',
};
const SESSION = {
  id: S, projectId: P, mode: 'default', status: 'finished', messageCount: 1, createdAt: now, updatedAt: now,
  name: 'Мгновенный показ', ownerId: 'u1',
};

// Ответ на SendMessage: снимок очереди (если задан) и исход одним send — живой сервер
// шлёт pending_messages до возврата исхода (BroadcastPendingAsync внутри SendMessageAsync)
function respondSendMessage(ws: WebSocketRoute, id: string, args: unknown[]) {
  const eventFrames = world.pushPending
    ? JSON.stringify({
        type: 1, target: 'message',
        arguments: [{
          type: 'pending_messages', sessionId: S,
          items: [{ id: 'pm-e2', text: String(args[1] ?? ''), enqueuedAt: now, kind: 'user' }],
        }],
      }) + RS
    : '';
  const resultFrame = JSON.stringify({ type: 3, invocationId: id, result: world.outcome }) + RS;
  const send = () => ws.send(eventFrames + resultFrame);
  if (world.delayMs > 0) setTimeout(send, world.delayMs);
  else send();
}

export async function mockApi(page: Page) {
  // Только корневые /hubs/ и /api/: на dev-сервере Vite исходники лежат и под src/**/api/
  await page.route(u => u.pathname.startsWith('/hubs/'), async (r: Route) => {
    if (r.request().url().includes('negotiate')) {
      return r.fulfill({ json: { negotiateVersion: 1, connectionId: 'c', connectionToken: 'c', availableTransports: [{ transport: 'WebSockets', transferFormats: ['Text'] }] } });
    }
    return r.fulfill({ status: 404, body: '' });
  });
  await page.routeWebSocket(/\/hubs\//, ws => {
    if (ws.url().includes('/hubs/session')) world.hubs.push(ws);
    ws.onMessage(m => {
      if (typeof m !== 'string') return;
      if (m.includes('"protocol"')) { ws.send('{}' + RS); return; }
      for (const rec of m.split(RS)) {
        const id = /"invocationId":"([^"]+)"/.exec(rec)?.[1];
        if (!id) continue;
        const inv = JSON.parse(rec) as { target?: string; arguments?: unknown[] };
        if (inv.target) world.invocations.push({ target: inv.target, args: inv.arguments ?? [] });
        if (inv.target === 'SendMessage') respondSendMessage(ws, id, inv.arguments ?? []);
        else ws.send(JSON.stringify({ type: 3, invocationId: id, result: null }) + RS);
      }
    });
  });
  await page.route(u => u.pathname.startsWith('/api/'), async (r: Route) => {
    const url = new URL(r.request().url());
    const p = url.pathname.replace(/^\/api/, '');
    const method = r.request().method();
    const json = (body: unknown) => r.fulfill({ json: body });
    if (p === '/auth/me')
      return json({ id: 'u1', userId: 'u1', username: 'admin', displayName: 'Андрей', role: 'admin', executionEnvironment: 'local', featureFlags: {}, subsystems: [] });
    if (p === '/projects' && method === 'GET') return json([PROJECT]);
    if (p === `/projects/${P}`) return json(PROJECT);
    if (p === `/chats/${S}/history` || p === `/projects/${P}/sessions/${S}/history`) return json(world.feed);
    if (p === `/chats/${S}` || p === `/projects/${P}/sessions/${S}`) return json(SESSION);
    if (p === '/chats' && method === 'GET') return json([SESSION]);
    if (p === `/projects/${P}/sessions` || p === `/projects/${P}/chats`) return json([SESSION]);
    // Контекст чата и мелочи шапки: пустые, но живой формы (строка контекста их ждёт)
    if (p === `/chats/${S}/context` || p === `/projects/${P}/chats/${S}/context`) return json({ revision: 1, primary: null, refs: [] });
    if (p === `/chats/${S}/context/saved-files`) return json([]);
    if (p === `/projects/${P}/git/status`)
      return json({ isRepo: false, branch: null, upstream: null, ahead: 0, behind: 0, detached: false, isWorktree: false, staged: [], unstaged: [], untracked: [] });
    const OBJ: Record<string, unknown> = {
      '/chats/agents-presence': { agents: [], commands: [] },
      '/models': { models: [] },
      '/settings': {},
      '/notifications/unread-count': { count: 0 },
      '/subsystem-modules': { items: [] },
      '/tasks/features/index': { features: [], chats: {} },
      '/modules': { items: [] },
      '/usage': { snapshots: [] },
      // Объектные формы — десктоп-воркспейс при маунте поднимает взрослые опросы:
      // со списком вместо объекта экран падал в error boundary («e is not iterable»)
      '/home/summary': { active: [], recent: [] },
      '/watchdogs': { sessions: [], projects: [] },
    };
    if (p in OBJ) return json(OBJ[p]);
    return method === 'GET' ? json([]) : json({});
  });
}

export async function openChat(page: Page, o: { vp: { width: number; height: number } }) {
  await page.setViewportSize(o.vp);
  await page.addInitScript(() => {
    localStorage.setItem('cc_token', 'e2e-token');
    localStorage.setItem('cc_user_id', 'u1');
    localStorage.setItem('theme-mode', 'light');
  });
  await mockApi(page);
  await page.goto(`/#/project/${P}/chat/${S}`);
}