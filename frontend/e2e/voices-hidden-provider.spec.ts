import { test, expect, type Page, type Route } from '@playwright/test';

// РБ «Голоса»: ненастроенного поставщика в интерфейсе нет вовсе (решение Андрея 11.12.2026).
// Три проверки в DOM вкладки «Голоса» (панель workspace, таблица «Где работает»):
//   1. каталог без Яндекса (ключ не задан — сервер его не отдаёт: YandexAudioEngine.Registered)
//      — строки «Яндекс» в DOM НЕТ (не «скрыта», а отсутствует);
//   2. настроенный поставщик (каталог с Яндексом, available=true) — строка ЕСТЬ (контроль:
//      фильтр не вырезал всё подряд);
//   3. настроен, но недоступен (available=false + причина) — строка ЕСТЬ с причиной.
// Бэкенд не нужен: приложение на vite dev-сервере, манифест модуля «Звук» регистрируется
// из исходников, /api/** и хаб — моки (паттерн context-actions-audio.spec.ts). Мок каталога
// повторяет ответ сервера: AudioCatalogView.Build отдаёт только заведённых поставщиков.
//
//   cd frontend; npx vite --port 5327 --strictPort --host 127.0.0.1 &
//   PLAYWRIGHT_BASE_URL=http://127.0.0.1:5327 npx playwright test e2e/voices-hidden-provider.spec.ts

const P = 'proj-voices';
const S = 'chat-voices';
const now = new Date('2026-10-03T10:00:00Z').toISOString();
// Разделитель записей SignalR (record separator) — без escape-последовательности
const RS = String.fromCharCode(30);

const VOICE = {
  slug: 'marina', name: 'Марина', kind: 'samples', path: 'voices/marina',
  samples: [{ file: 'a.wav' }], transcript: null, createdAt: now, providers: [], needsAttention: false,
};

interface Provider { key: string; label: string; priceUnit: string; available: boolean; reason: string | null; models: unknown[] }
const provider = (key: string, label: string, available = true, reason: string | null = null): Provider =>
  ({ key, label, priceUnit: 'free', available, reason, models: [] });

const PROJECT = { id: P, name: 'Проект голосов', rootPath: '/tmp/voices', createdAt: now, updatedAt: now, ownerId: 'u1', handsEnabled: true, handsRefusal: null };
const SESSION = { id: S, projectId: P, mode: 'default', status: 'finished', messageCount: 1, createdAt: now, updatedAt: now, name: 'Голоса', ownerId: 'u1' };
const GIT = { isRepo: false, branch: null, upstream: null, ahead: 0, behind: 0, detached: false, isWorktree: false, staged: [], unstaged: [], untracked: [] };

async function mockApi(page: Page, providers: Provider[]) {
  const catalog = { autoModelId: 'auto', maxCount: 4, autoProviders: [], providers };
  await page.route(u => u.pathname.startsWith('/hubs/'), async (r: Route) => {
    if (r.request().url().includes('negotiate')) {
      return r.fulfill({ json: { negotiateVersion: 1, connectionId: 'c', connectionToken: 'c', availableTransports: [{ transport: 'WebSockets', transferFormats: ['Text'] }] } });
    }
    return r.fulfill({ status: 404, body: '' });
  });
  await page.routeWebSocket(/\/hubs\//, ws => {
    ws.onMessage(m => {
      if (typeof m !== 'string') return;
      if (m.includes('"protocol"')) ws.send('{}' + RS);
      for (const rec of m.split(RS)) {
        const id = /"invocationId":"([^"]+)"/.exec(rec)?.[1];
        if (id) ws.send(JSON.stringify({ type: 3, invocationId: id, result: null }) + RS);
      }
    });
  });
  await page.route(u => u.pathname.startsWith('/api/'), async (r: Route) => {
    const url = new URL(r.request().url());
    const p = url.pathname.replace(/^\/api/, '');
    const method = r.request().method();
    const json = (body: unknown) => r.fulfill({ json: body });
    if (p === '/auth/me') {
      return json({ id: 'u1', userId: 'u1', username: 'admin', displayName: 'Андрей', role: 'admin', executionEnvironment: 'local', featureFlags: {}, subsystems: [] });
    }
    if (p === '/projects' && method === 'GET') return json([PROJECT]);
    if (p === `/projects/${P}`) return json(PROJECT);
    if (p === `/chats/${S}/history` || p === `/projects/${P}/sessions/${S}/history`) {
      return json([{ kind: 'user_message', text: 'привет', timestamp: Date.parse(now) - 60_000 }]);
    }
    if (p === `/chats/${S}` || p === `/projects/${P}/sessions/${S}`) return json(SESSION);
    if (p === '/chats' && method === 'GET') return json([SESSION]);
    if (p === `/projects/${P}/sessions` || p === `/projects/${P}/chats`) return json([SESSION]);
    if (p === `/projects/${P}/git/status`) return json(GIT);
    if (p === `/sessions/${S}/hands-status`) return json({ state: 'active', reason: null, deviceName: 'Рабочий ПК' });
    // ── звук: голоса и каталог (то, что грузит вкладка «Голоса»); состояние чата — пустое ──
    const ab = `/projects/${P}/audio-editor`;
    if (p === `${ab}/voices`) return json({ available: true, voices: [VOICE] });
    if (p === `${ab}/catalog`) return json(catalog);
    if (p === `${ab}/sessions/${S}/state`) {
      return json({ threads: { focus: null, revision: 1, threads: [] }, catalog, prefs: { voice: null, music: null, process: null } });
    }
    // ── контекст чата (нужен кнопке «В контекст») ──
    if (p === `/chats/${S}/context`) return json({ revision: 1, primary: null, refs: [] });
    const OBJ: Record<string, unknown> = {
      '/tasks/features/index': { features: [], chats: {} }, '/modules': { items: [] }, '/models': { models: [] },
      '/settings': {}, '/usage': { snapshots: [] }, '/home/summary': { active: [], recent: [] },
      '/chats/agents-presence': { agents: [], commands: [] }, '/watchdogs': { sessions: [], projects: [] },
      '/notifications/unread-count': { count: 0 }, '/subsystem-modules': { items: [] },
    };
    if (p in OBJ) return json(OBJ[p]);
    return method === 'GET' ? json([]) : json({});
  });
}

// Манифест модуля «Звук» из исходников dev-сервера: панель «Голоса» появляется в рельсе
async function registerAudio(page: Page) {
  await page.evaluate(async () => {
    const find = (part: string) => performance.getEntriesByType('resource').map(e => e.name).find(n => n.includes(part));
    const core = await import(/* @vite-ignore */ find('/src/lib/subsystems/registryCore.ts') ?? '/src/lib/subsystems/registryCore.ts');
    const mod = await import(/* @vite-ignore */ '/src/features/audioEditor/manifest.tsx');
    core.registerSubsystem({ ...mod.manifest, key: 'e2e-audio', core: true, tab: undefined });
  });
}

// Открыть вкладку «Голоса» и раскрыть карточку голоса: таблица «Где работает» на экране
async function openVoicesTab(page: Page, providers: Provider[]) {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.addInitScript(() => {
    localStorage.setItem('cc_token', 'e2e-token');
    localStorage.setItem('cc_user_id', 'u1');
    localStorage.setItem('theme-mode', 'light');
  });
  await mockApi(page, providers);
  await page.goto(`/#/project/${P}/chat/${S}`);
  await expect(page.locator('textarea').last()).toBeVisible({ timeout: 30_000 });
  await registerAudio(page);
  await page.getByRole('button', { name: 'Голоса' }).first().click();
  await expect(page.locator('[data-voice="marina"]')).toBeVisible({ timeout: 15_000 });
  await page.locator('[data-voice="marina"] button').first().click();
  await expect(page.getByText('Где работает')).toBeVisible({ timeout: 10_000 });
}

test('без ключа поставщика строки «Яндекс» в DOM нет — не скрыта, а отсутствует', async ({ page }) => {
  // Каталог как его отдаёт сервер без ключа Яндекса: YandexAudioEngine.Registered=false,
  // AudioCatalogView.Build его не включает
  await openVoicesTab(page, [provider('local', 'Локальные модели'), provider('fal', 'fal.ai')]);
  await expect(page.locator('[data-where="yandex"]')).toHaveCount(0);
  await expect(page.locator('[data-voice="marina"]')).not.toContainText('Яндекс');
  // Контроль: фильтр не вырезал всё — строки заведённых поставщиков на месте
  await expect(page.locator('[data-where="local-tts"]')).toBeVisible();
});

test('настроенный поставщик — строка есть (контроль фильтра)', async ({ page }) => {
  // Каталог с Яндексом (ключ задан): строка «Яндекс» присутствует
  await openVoicesTab(page, [provider('local', 'Локальные модели'), provider('yandex', 'Яндекс SpeechKit')]);
  const row = page.locator('[data-where="yandex"]');
  await expect(row).toBeVisible();
  await expect(row).toContainText('Яндекс');
  await expect(row).toContainText('не умеет');
});

test('настроен, но недоступен — строка есть с причиной', async ({ page }) => {
  // local настроен (тумблеры включены), но сервис не отвечает: available=false + причина
  await openVoicesTab(page, [provider('local', 'Локальные модели', false, 'ComfyUI не отвечает')]);
  const row = page.locator('[data-where="local-tts"]');
  await expect(row).toBeVisible();
  await expect(row).toContainText('ComfyUI не отвечает');
  await expect(row).toContainText('недоступен');
});