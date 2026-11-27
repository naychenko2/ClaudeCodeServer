import { test, expect, type APIRequestContext, type BrowserContext, type Page } from '@playwright/test';
import { api, login, seed, type Api } from './helpers';

// Ошибки консоли с известными изъятиями ДЕВ-СТЕНДА без удалённых модулей:
// 502 на *-remote/remoteEntry.js (удалённые модули :5174–:5176 не подняты) и 404 на
// /api/providers/qa-fake/balance (у тестового провайдера balance нет). Это не продукт.
function collectErrors(page: Page): string[] {
  const sink: string[] = [];
  page.on('console', m => {
    if (m.type() !== 'error') return;
    const url = m.location()?.url ?? '';
    if (/remoteEntry\.js/.test(url) || /\/api\/providers\/qa-fake\/balance/.test(url)) return;
    // dynamic-remote-type-hints-plugin шлёт WS на локальный сервис :16322, которого на стенде нет —
    // шум плагина дев-окружения, к фиче отношения не имеет
    if (/dynamic-remote-type-hints-plugin/.test(url)) return;
    // обрыв соединения из-за flap-а интерфейсов CI-контейнеров на этой машине — окружение, не продукт
    if (m.text().includes('net::ERR_NETWORK_CHANGED')) return;
    sink.push(`[error] ${m.text()} @ ${url}`);
  });
  page.on('pageerror', e => sink.push(`[pageerror] ${e}`));
  return sink;
}

// QA-5 (2026-11-26, Вера): дефект 61a9f94f — диплинк на чат открывал свежайший, а не названный
// (фикс b41ba1cd9 в этой ветке). Стенд: бэкенд 3a256da12 на :5679, фронт-дев из этого дерева.
// Фикстура: проект с тремя чатами; самый свежий (послевний по активности) — c3, в адресе назван c1.
// Проверки — по содержимому центра (лента засевает уникальные тексты), не по счётчикам.

const PREFIX = 'qa-dl5-';
const MODEL = 'claude-sonnet-5-5';

test.describe.configure({ mode: 'serial' });

let request: APIRequestContext;
let token: string;
let client: Api;
let seeded: ReturnType<typeof seed>;
let projectId: string;
let c1: { id: string };
let c2: { id: string };
let c3: { id: string };
let name1: string;
let name2: string;
let name3: string;

const seedText = (n: number) => `${PREFIX}seed-text-chat-${n}`;

async function ensureRendered(page: Page) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try { await page.waitForSelector('#root > *', { timeout: 20000 }); return; }
    catch { try { await page.reload({ waitUntil: 'domcontentloaded' }); } catch { /* снова flap */ } }
  }
  throw new Error('после F5 приложение не отрисовалось (загрузка модулей рвётся: net::ERR_NETWORK_CHANGED)');
}

const userIdOf = (tk: string) => JSON.parse(Buffer.from(tk.split('.')[1], 'base64url').toString('utf8')).sub as string;

async function openWithToken(page: Page, context: BrowserContext, path: string) {
  // та же пара, что после реального входа (architecture-module.spec.ts:115): токен + id в одном хранилище
  await context.addInitScript(({ tk, uid }: { tk: string; uid: string }) => {
    localStorage.setItem('cc_token', tk);
    localStorage.setItem('cc_user_id', uid);
  }, { tk: token, uid: userIdOf(token) });
  // На этой машине в момент прогона работают CI-контейнеры Forgejo: veth-интерфейсы всплывают
  // и гаснут, и Chromium обрывает загрузку модулей с net::ERR_NETWORK_CHANGED — экран остаётся
  // пустым (это окружение, не продукт). Штатный путь пользователя после такой загрузки — F5:
  // повторяем goto/reload, пока приложение не отрисуется (#root с содержимым).
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      await page.goto(path, { waitUntil: 'domcontentloaded' });
    } catch {
      /* обрыв документа — пробуем заново */
    }
    try {
      await page.waitForSelector('#root > *', { timeout: 20000 });
      return;
    } catch {
      try { await page.reload({ waitUntil: 'domcontentloaded' }); } catch { /* снова flap */ }
      try { await page.waitForSelector('#root > *', { timeout: 20000 }); return; } catch { /* ещё раз */ }
    }
  }
  throw new Error('приложение не отрисовалось за 4 попытки (загрузка модулей рвётся: net::ERR_NETWORK_CHANGED)');
}

test.beforeAll(async ({ playwright, baseURL }) => {
  request = await playwright.request.newContext({ baseURL });
  token = await login(request);
  client = api(request, token);
  // провайдер стенда — qa-fake (:18099): ход должен идти через него, а не через родной Claude
  await client.put('/api/me/model-tiers', { strong: MODEL, medium: MODEL, weak: MODEL });
  seeded = seed(client);

  const stamp = Date.now();
  name1 = `${PREFIX}c1-${stamp}`;
  name2 = `${PREFIX}c2-${stamp}`;
  name3 = `${PREFIX}c3-${stamp}`;
  const project = await seeded.project(`${PREFIX}p-${stamp}`);
  projectId = project.id;
  c1 = await seeded.session(projectId, name1);
  c2 = await seeded.session(projectId, name2);
  c3 = await seeded.session(projectId, name3);

  // Сообщения засевает по порядку c1 → c2 → c3 и ждёт каждого хода (wait=turn):
  // последний активности — c3, он же свежайший в списке (SessionStore.cs:516 OrderByDescending(UpdatedAt)).
  for (const [id, n] of [[c1.id, 1], [c2.id, 2], [c3.id, 3]] as const) {
    const r = await client.post<{ status?: string }>(`/api/sessions/${id}/messages`, { text: seedText(n), wait: 'turn', timeoutSec: 90 });
    expect(r?.status, `засев чата ${n} должен завершиться ходом`).toBe('completed');
  }
});

test.afterAll(async () => {
  await seeded?.cleanup();
  await request?.dispose();
});

test('1. холодный старт по адресу: открыт названный чат, не свежайший', async ({ page, context }) => {
  await openWithToken(page, context, `/#/project/${projectId}/chat/${c1.id}`);
  const errors = collectErrors(page);
  const panel = page.locator('[data-testid="chat-panel"]');
  await expect(panel.getByText(seedText(1)), 'в центре нет сообщения названного чата').toBeVisible({ timeout: 60000 });
  await expect(panel.getByText(seedText(3)), 'в центре показался свежайший чат (дефект 61a9f94f)').not.toBeVisible();
  expect(page.url(), `адрес потерял названный чат (${page.url()})`).toContain(`/chat/${c1.id}`);
  expect(errors, `ошибки консоли: ${errors.join('\n')}`).toEqual([]);
});

test('2. обычный вход в проект (без адреса чата): открыт свежайший', async ({ page, context }) => {
  await openWithToken(page, context, `/#/project/${projectId}`);
  const errors = collectErrors(page);
  const panel = page.locator('[data-testid="chat-panel"]');
  await expect(panel.getByText(seedText(3)), 'в центре нет свежайшего чата').toBeVisible({ timeout: 60000 });
  await expect(panel.getByText(seedText(1)), 'в центре показался не свежайший чат').not.toBeVisible();
  // Примечание (факт, не требование фичи): холодный автовыбор НЕ пишет chatId в адрес —
  // запись истории с чатом стоит только под явным выбором (WorkspacePage.tsx:1954 `if (!autoSelect)`).
  // Это существующее поведение, фикс b41ba1cd9 его не трогает.
  expect(errors, `ошибки консоли: ${errors.join('\n')}`).toEqual([]);
});

test('3. F5 на адресе с чатом: тот же названный чат', async ({ page, context }) => {
  await openWithToken(page, context, `/#/project/${projectId}/chat/${c1.id}`);
  const errors = collectErrors(page);
  const panel = page.locator('[data-testid="chat-panel"]');
  await expect(panel.getByText(seedText(1)), 'до F5 в центре нет названного чата').toBeVisible({ timeout: 60000 });
  await page.reload({ waitUntil: 'domcontentloaded' }).catch(() => {});
  await ensureRendered(page);
  await expect(panel.getByText(seedText(1)), 'после F5 в центре нет названного чата').toBeVisible({ timeout: 60000 });
  await expect(panel.getByText(seedText(3)), 'после F5 в центре показался свежайший').not.toBeVisible();
  expect(page.url(), `после F5 адрес потерял чат (${page.url()})`).toContain(`/chat/${c1.id}`);
  expect(errors, `ошибки консоли: ${errors.join('\n')}`).toEqual([]);
});

test('4. явный клик по другому чату работает (держание адреса снято выбором)', async ({ page, context }) => {
  await openWithToken(page, context, `/#/project/${projectId}/chat/${c1.id}`);
  const errors = collectErrors(page);
  const panel = page.locator('[data-testid="chat-panel"]');
  await expect(panel.getByText(seedText(1)), 'до клика в центре нет названного чата').toBeVisible({ timeout: 60000 });
  await page.getByText(name2).first().click();
  await expect(panel.getByText(seedText(2)), 'после клика в центре нет выбранного чата').toBeVisible({ timeout: 60000 });
  await expect(panel.getByText(seedText(1)), 'после клика в центре остался прежний чат').not.toBeVisible();
  expect(page.url(), `после клика адрес не называет выбранный (${page.url()})`).toContain(`/chat/${c2.id}`);
  expect(errors, `ошибки консоли: ${errors.join('\n')}`).toEqual([]);
});
