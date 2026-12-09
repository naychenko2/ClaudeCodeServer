import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import { api, collectConsoleErrors, login, type Api } from './helpers';
import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// Перепроверка дефектов прошлого отчёта (QA d4f2f1ec, карточка ef5156b0):
//   2c8ff01a — 500 на POST /api/media-gw/v1/jobs (гонка MarkStarted/Complete);
//   ca4c414e — промпт площадки в истории шлюза (два режима: comfy и gateway);
//   e584b959 — подпись «ComfyUI» карточки медиа в режиме gateway;
//   3a29a04d — tsc в QA-спеке (проверяется отдельно: npx tsc -b, не Playwright).
// Плюс сквозной смоук: ключ, режим, проверка связи, аватар через локальный стенд.
//
// Стенды: A — «площадка» (:5642, worktree фичи), B — «шлюз» (:5643, свой DataPath и
// свой ComfyUI-стенд :18063). Заглушки ComfyUI — /home/an/Sources/qa-stub-mg/stub_comfy.py.
// Порядок сценариев — serial: состояние (режим поставщика, ключи) общее.

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '../../..');
const SHOTS = resolve(ROOT, '.cc-attachments/qa-mg2');
const STAND_B = process.env.QA_STAND_B_URL || 'http://127.0.0.1:5643';

const PREFIX = 'qa-mg2-';
const RUN = Date.now().toString(36).slice(-6);

let requestA: APIRequestContext;
let tokenA: string;
let clientA: Api;
let requestB: APIRequestContext;
let tokenB: string;
let clientB: Api;
let bKey = '';
let bInstallId = '';
let personaId = '';

// Ключ пишется в лог стенда только при выпуске; в отчёт и скриншоты не попадает
function authKey(key: string) {
  return { Authorization: 'MediaKey ' + key };
}

async function openApp(page: Page): Promise<void> {
  await page.addInitScript(({ tk }: { tk: string }) => {
    localStorage.setItem('cc_token', tk);
    localStorage.setItem('cc_role', 'admin');
    localStorage.setItem('cc_username', 'admin');
  }, { tk: tokenA });
  await page.goto('/');
  await expect(page.locator('#root')).not.toBeEmpty();
}

// Вкладка «Применение» админки: «Шлюз медиа» и «Поставщик картинок» рядом
async function openApplyTab(page: Page): Promise<void> {
  await page.goto('/#/models');
  await page.getByRole('button', { name: 'Применение' }).click();
  await expect(page.getByTestId('mg-issue')).toBeVisible();
  await expect(page.getByTestId('lmp-save')).toBeVisible();
}

// История медиа на стенде (админ видит всё)
async function history(client: Api): Promise<any[]> {
  const page = await client.get<any>('/api/local-model/history?limit=50');
  return page.records as any[];
}

test.describe.configure({ mode: 'serial' });

test.beforeAll(async ({ playwright, baseURL }) => {
  requestA = await playwright.request.newContext({ baseURL });
  tokenA = await login(requestA);
  clientA = api(requestA, tokenA);

  requestB = await playwright.request.newContext({ baseURL: STAND_B });
  tokenB = await login(requestB);
  clientB = api(requestB, tokenB);

  // Ключ шлюза B: лимиты поднимаем, чтобы параллельная постановка не упиралась
  // в потолок очереди (дефолты: 2 одновременных, 60 запросов/мин)
  const issued = await clientB.post<{ installation: any; key: string }>(
    '/api/admin/media-gateway/installations', { name: PREFIX + 'перепроверка ' + RUN });
  bKey = issued.key;
  bInstallId = issued.installation.id;
  await clientB.put(`/api/admin/media-gateway/installations/${bInstallId}/limits`,
    { maxRequestsPerMinute: 600, maxConcurrentRequests: 20 });

  mkdirSync(SHOTS, { recursive: true });
});

test.afterAll(async () => {
  // Режим поставщика площадки — на comfy (как оставляла прошлая приёмка), ключи отзываем
  if (personaId) await clientA.del(`/api/personas/${personaId}`).catch(() => {});
  await clientA.put('/api/admin/local-media/settings', { mode: 'comfy', gatewayUrl: '', clearKey: true }).catch(() => {});
  if (bInstallId) await clientB.post(`/api/admin/media-gateway/installations/${bInstallId}/revoke`).catch(() => {});
  await requestA?.dispose();
  await requestB?.dispose();
});

// ── Дефект 2c8ff01a ───────────────────────────────────────────────────────────────────
// Параллельный опрос завершающейся задачи + постановка новой: раньше тут 500 (необработанное
// InvalidOperationException «MarkStarted: запись исчезла между проверкой и записью»).
// Ожидание: все ответы не 5xx (200/202/429), ни одного 500.
test('D1: параллельный опрос завершающейся задачи + постановка новой — без 500', async () => {
  const body = { op: 'generate', prompt: 'лес', images: [], count: 1, model: 'qwen-image-2.1' };
  const codes: number[] = [];
  const jobIds: string[] = [];

  // 15 раундов: постановка пачкой, опрос уже поставленных вперемешку с новыми
  for (let round = 0; round < 15; round++) {
    // Постановка первой задачи раунда
    const r0 = await requestB.post('/api/media-gw/v1/jobs',
      { headers: { ...authKey(bKey), 'Content-Type': 'application/json' }, data: body });
    codes.push(r0.status());
    if (r0.ok()) jobIds.push((await r0.json()).id);

    // Параллельно: опрос последних задач и постановка ещё двух
    const ops = [
      ...jobIds.slice(-4).map(id => requestB.get(`/api/media-gw/v1/jobs/${id}`, { headers: authKey(bKey) })),
      ...jobIds.slice(-2).map(id => requestB.get(`/api/media-gw/v1/jobs/${id}/result`, { headers: authKey(bKey) })),
      requestB.post('/api/media-gw/v1/jobs',
        { headers: { ...authKey(bKey), 'Content-Type': 'application/json' }, data: body }),
      requestB.post('/api/media-gw/v1/jobs',
        { headers: { ...authKey(bKey), 'Content-Type': 'application/json' }, data: body }),
    ];
    const answered = await Promise.all(ops);
    codes.push(...answered.map(r => r.status()));
    // Последние два запроса пачки — постановки новых задач: их id нужны для следующих опросов
    for (const r of answered.slice(-2)) {
      if (r.ok()) jobIds.push((await r.json().catch(() => ({ id: '' }))).id);
    }
    await new Promise(r => setTimeout(r, 200));
  }

  const bad = codes.filter(c => c >= 500);
  console.log('D1: всего ответов ' + codes.length + ', коды: ' + JSON.stringify(codes));
  expect(bad, 'ответов 5xx нет, коды: ' + codes.join(',')).toEqual([]);
  expect(codes.filter(c => c === 200 || c === 202).length, 'задачи принимаются').toBeGreaterThan(0);

  // Добиваем очередь: каждая задача завершается первым же опросом (заглушка ComfyUI
  // отдаёт историю успеха и убирает задачу из своей очереди). Иначе хвост задач
  // держит слот и следующий сценарий упирается в «очередь занята» — шум, не дефект.
  for (let pass = 0; pass < 4; pass++) {
    for (const id of jobIds) {
      await requestB.get(`/api/media-gw/v1/jobs/${id}`, { headers: authKey(bKey) });
    }
    await new Promise(r => setTimeout(r, 300));
  }
  await expect.poll(async () => (await clientB.get<any>('/api/local-model/stats/media')).slots.used,
    { timeout: 30000, intervals: [1000, 2000] }).toBe(0);
});

// ── Дефект ca4c414e, режим шлюза ──────────────────────────────────────────────────────
// Промпт пользователя площадки не должен попадать в журнал шлюза (ADR-044 §5),
// но модель и параметры — остаются.
test('D2a: шлюз — записи media-gateway без промпта, модель и параметры на месте', async () => {
  // Своя задача с уникальным промптом: проверка не должна проходить на хвосте чужих записей
  const prompt = 'проверка утечки ' + RUN;
  const body = { op: 'generate', prompt, images: [], count: 1, model: 'qwen-image-2.1' };
  const t0 = new Date().toISOString();
  const post = await requestB.post('/api/media-gw/v1/jobs',
    { headers: { ...authKey(bKey), 'Content-Type': 'application/json' }, data: body });
  expect(post.status(), 'шлюз принял задачу').toBe(200);
  const jobId = (await post.json()).id as string;

  // Завершаем задачу опросом (заглушка ComfyUI отдаёт успех первым же /history)
  for (let i = 0; i < 10; i++) {
    await requestB.get(`/api/media-gw/v1/jobs/${jobId}`, { headers: authKey(bKey) });
  }

  // Запись прогона свежая: enqueuedAt не раньше постановки (запись шлюза или Comfy-шва)
  await expect.poll(async () => {
    const recs = (await history(clientB)).filter(r => r.source === 'media-gateway');
    return recs.filter(r => String(r.enqueuedAt ?? '') >= t0).length;
  }, { timeout: 30000, intervals: [1000, 2000] }).toBeGreaterThan(0);

  const recs = (await history(clientB)).filter(r => r.source === 'media-gateway');
  const fresh = recs.filter(r => String(r.enqueuedAt ?? '') >= t0);
  const withModel = fresh.find(r => String(r.model ?? '').length > 0);
  expect(withModel, 'у свежей записи есть модель').toBeTruthy();
  expect(withModel!.params, 'у свежей записи есть параметры').not.toBeNull();
  // Промпт не пишется ни в одну СВЕЖУЮ запись шлюза — ни в запись самой задачи, ни в прогон
  // Comfy-шва под prompt_id стенда (там и жила утечка). Старые записи не трогаем:
  // на стенде могли остаться следы прогонов до фикса.
  for (const r of fresh) {
    expect(String(r.prompt ?? ''), 'промпт площадки не пишется ни в одну свежую запись шлюза (id ' + r.id + ')').toBe('');
  }
});

// ── Дефект ca4c414e, обход «шлюз + режим через шлюз» ──────────────────────────────────
// Транзит: шлюз B (MediaGateway включён) сам стоит в режиме поставщика gateway и
// пересылает пришедшую задачу на площадку A через RemoteImageMediaAdapter. Там раньше
// и жила утечка — прогон задачи шлюза писался с промптом площадки.
test('D2b: шлюз-транзит в режиме gateway — промпт не уезжает, модель и параметры на месте', async () => {
  // A принимает задачи как обычная площадка: её шлюз включён, ComfyUI — заглушка
  const aIssued = await clientA.post<{ installation: any; key: string }>(
    '/api/admin/media-gateway/installations', { name: PREFIX + 'принимающая ' + RUN });
  const aKey = aIssued.key;
  const aInstallId = aIssued.installation.id;
  try {
    // B пересылает задачи на A — связка «шлюз + режим через шлюз»
    await clientB.put('/api/admin/local-media/settings', {
      mode: 'gateway', gatewayUrl: 'http://127.0.0.1:5642/api/media-gw', key: aKey,
    });

    const prompt = 'проверка транзита ' + RUN;
    const t0 = new Date().toISOString();
    const body = { op: 'generate', prompt, images: [], count: 1, model: 'qwen-image-2.1' };
    const post = await requestB.post('/api/media-gw/v1/jobs',
      { headers: { ...authKey(bKey), 'Content-Type': 'application/json' }, data: body });
    expect(post.status(), 'шлюз-транзит принял задачу').toBe(200);
    const jobId = (await post.json()).id as string;

    // Опрос задачи на B тянет её через A до терминального состояния
    for (let i = 0; i < 12; i++) {
      await requestB.get(`/api/media-gw/v1/jobs/${jobId}`, { headers: authKey(bKey) });
      await new Promise(r => setTimeout(r, 300));
    }

    // На B — свежая запись пересылки (source=media-gateway) без промпта
    const freshB = () => history(clientB).then(rs => rs.filter(r =>
      r.source === 'media-gateway' && String(r.enqueuedAt ?? '') >= t0));
    await expect.poll(async () => (await freshB()).length,
      { timeout: 30000, intervals: [1000, 2000] }).toBeGreaterThan(0);
    for (const r of await freshB()) {
      expect(String(r.prompt ?? ''), 'промпт площадки не уезжает в историю транзита (id ' + r.id + ')').toBe('');
    }
    const freshWithModel = (await freshB()).find(r => String(r.model ?? '').length > 0);
    expect(freshWithModel, 'у свежей записи транзита есть модель').toBeTruthy();
    expect(freshWithModel!.params, 'у свежей записи транзита есть параметры').not.toBeNull();

    // На A — принятая задача тоже помечена media-gateway и тоже без промпта
    const freshA = () => history(clientA).then(rs => rs.filter(r =>
      r.source === 'media-gateway' && String(r.enqueuedAt ?? '') >= t0));
    await expect.poll(async () => (await freshA()).length,
      { timeout: 30000, intervals: [1000, 2000] }).toBeGreaterThan(0);
    for (const r of await freshA()) {
      expect(String(r.prompt ?? ''), 'принятая задача на площадке — без промпта (id ' + r.id + ')').toBe('');
    }
  } finally {
    // Возвращаем B в comfy, ключ принимающей стороны отзываем
    await clientB.put('/api/admin/local-media/settings',
      { mode: 'comfy', gatewayUrl: '', clearKey: true }).catch(() => {});
    await clientA.post(`/api/admin/media-gateway/installations/${aInstallId}/revoke`).catch(() => {});
  }
});

// ── Контраст: не-шлюзовые прогоны промпт сохраняют ────────────────────────────────────
test('D2c: режим comfy — промпт в истории остаётся, как было', async () => {
  await clientA.put('/api/admin/local-media/settings', { mode: 'comfy', gatewayUrl: '', clearKey: true });
  await clientA.put('/api/image-generation', { places: { 'persona-avatar': { provider: 'local' } } });

  const persona = await clientA.post<any>('/api/personas', {
    name: PREFIX + 'comfy ' + RUN, description: 'контраст: промпт остаётся',
  });
  const prompt = 'кот в очках ' + RUN;
  const gen = await clientA.post<{ candidates: string[] }>(`/api/personas/${persona.id}/avatar/generate`,
    { prompt, count: 1 });
  expect(gen.candidates.length, 'локальный ComfyUI-стенд нарисовал аватара').toBeGreaterThan(0);
  // Выбор кандидата — смоуковый шаг «аватар локально нарисован и применён»
  await clientA.post(`/api/personas/${persona.id}/avatar/select`, { file: gen.candidates[0] });
  const after = await clientA.get<any>(`/api/personas/${persona.id}`);
  expect(String(after.avatar?.kind ?? '').toLowerCase(), 'аватар стал картинкой').toBe('image');
  await clientA.del(`/api/personas/${persona.id}`);

  // Аватар дополняет промпт шаблоном студии, поэтому сравниваем по вхождению текста
  await expect.poll(async () => {
    const recs = await history(clientA);
    return recs.filter(r => r.source !== 'media-gateway' && String(r.prompt ?? '').includes(prompt)).length;
  }, { timeout: 30000, intervals: [1000, 2000] }).toBeGreaterThan(0);
});

// ── Дефект e584b959 ───────────────────────────────────────────────────────────────────
// В режиме gateway карточка медиа-стенда — «Стенд поставщика», слова «ComfyUI» нет;
// в режиме comfy подпись «ComfyUI» как была.
test('D3: подпись карточки медиа — gateway «Стенд поставщика», comfy «ComfyUI»', async ({ page }) => {
  // Режим gateway, площадка смотрит на живой шлюз B
  await clientA.put('/api/admin/local-media/settings', {
    mode: 'gateway', gatewayUrl: STAND_B + '/api/media-gw', key: bKey,
  });
  await expect.poll(async () => (await clientA.get<any>('/api/local-model/stats/media')).gateway,
    { timeout: 20000, intervals: [1000, 2000] }).toBe(true);

  await openApp(page);
  await page.evaluate(() => localStorage.setItem('cc_local_model_tab', 'media'));
  const project = await clientA.post<{ id: string }>('/api/projects', {
    name: PREFIX + 'панель ' + RUN, rootPath: '/tmp/' + PREFIX + 'панель-' + RUN, createDirectory: true,
  });
  await page.goto('/?r=' + Date.now());
  await page.getByText(PREFIX + 'панель ' + RUN, { exact: true }).first().click();
  await expect(page.getByTestId('chat-new-button')).toBeVisible({ timeout: 30000 });

  const rail = page.locator('button[aria-label^="Ферма"]');
  if (await rail.count() > 0 && await rail.first().isVisible()) {
    await rail.first().click();
  } else {
    const more = page.locator('button[aria-label="Ещё"]');
    await expect(more.first(), 'меню «Ещё» есть').toBeVisible({ timeout: 60000 });
    await more.first().click();
    await page.getByText('Ферма', { exact: true }).first().click();
  }
  const panel = page.locator('[role="complementary"][aria-label="Ферма"]');
  await expect(panel, 'панель «Ферма» открылась').toBeVisible({ timeout: 60000 });
  await expect(panel.getByText('Стенд поставщика', { exact: true }), 'gateway: подпись «Стенд поставщика»').toBeVisible({ timeout: 40000 });
  await expect(panel.getByText('ComfyUI'), 'gateway: слова «ComfyUI» нет').toHaveCount(0);
  await page.screenshot({ path: resolve(SHOTS, '01-gateway-подпись-стенд-поставщика.png'), fullPage: true });

  // Режим comfy — подпись прежняя
  await clientA.put('/api/admin/local-media/settings', { mode: 'comfy', gatewayUrl: '', clearKey: true });
  await expect.poll(async () => (await clientA.get<any>('/api/local-model/stats/media')).gateway,
    { timeout: 20000, intervals: [1000, 2000] }).not.toBe(true);
  await page.reload();
  await expect(panel, 'панель «Ферма» после смены режима').toBeVisible({ timeout: 60000 });
  await expect(panel.getByText('ComfyUI', { exact: true }), 'comfy: подпись «ComfyUI» на месте').toBeVisible({ timeout: 40000 });
  await page.screenshot({ path: resolve(SHOTS, '02-comfy-подпись.png'), fullPage: true });
  await clientA.del('/api/projects/' + project.id);
});

// ── Смоук ─────────────────────────────────────────────────────────────────────────────
// Ключ ввести в форме поставщика, сохранить, нажать проверку связи — «Связь есть».
test('Смоук: ключ и адрес в форме, проверка связи — «Связь есть»', async ({ page }) => {
  const errors = collectConsoleErrors(page);
  await openApp(page);
  await openApplyTab(page);

  // Режим gateway, адрес и ключ — через форму (не API): так это делает человек
  await page.getByTitle('Режим поставщика').selectOption('gateway');
  await page.getByLabel('Адрес шлюза').fill(STAND_B + '/api/media-gw');
  await page.getByLabel('Ключ инсталляции').fill(bKey);
  await page.getByTestId('lmp-save').click();
  await expect(page.getByTestId('lmp-check')).toBeVisible();

  // Проверка связи — по сохранённым настройкам
  await page.getByTestId('lmp-check').click();
  await expect(page.getByTestId('lmp-check-ok')).toBeVisible({ timeout: 30000 });
  await expect(page.getByTestId('lmp-check-ok')).toContainText('Связь есть');
  await page.screenshot({ path: resolve(SHOTS, '03-проверка-связи-ок.png'), fullPage: true });

  // Ключ наружу не отдаётся — только маска
  const settings = await clientA.get<any>('/api/admin/local-media/settings');
  expect(settings.mode).toBe('gateway');
  expect(String(settings.keyMasked ?? '')).toMatch(/^•+.{0,4}$/);
  expect(JSON.stringify(settings).includes(bKey), 'полного ключа в снимке нет').toBe(false);

  const own = errors.filter(e => !/Failed to load resource/.test(e));
  expect(own, 'ошибок консоли нет').toEqual([]);

  // Возвращаем comfy — стенд живёт дальше в исходном режиме
  await clientA.put('/api/admin/local-media/settings', { mode: 'comfy', gatewayUrl: '', clearKey: true });
});
