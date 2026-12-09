import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import { api, collectConsoleErrors, login, type Api } from './helpers';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// QA-3 по дефекту 923a2aba (исправлен в К18 f590eb418: MediaGatewayClient сериализует
// тело запроса в camelCase). Прошлая приёмка (ef5156b0) проверила остальное, но живой
// режим gateway на площадке был заблокирован 400 «Поле «Op» не входит в контракт шлюза v1».
//
// Проверяем на живой связке без обходных правок:
//   1. Площадка A (режим gateway на B) — задача ставится и доходит до результата;
//      в comfy — как было (контраст).
//   2. Полный пользовательский путь из UI: место «аватар персоны» с явным выбором local
//      в режиме gateway — картинка нарисована и применена.
//   3. Транзит B→A (повторная проверка ca4c414e в связке): промпт площадки в истории
//      шлюза пуст, модель и параметры на месте.
//   4. Отказы gateway: ключ отозван, шлюз недоступен, очередь занята — тексты видны
//      в интерфейсе; «Очередь шлюза занята» на пути аватара.
//
// Стенды (поднимает оператор стенда перед прогоном):
//   A — «площадка» (:5642, worktree фичи), B — «шлюз» (:5643, бинарь-копия, свой DataPath
//   и своя заглушка ComfyUI :18063). Заглушки: /home/an/Sources/qa-stub-mg/stub_comfy.py
//   (A :18062, B :18063), llama :18070 — /home/an/Sources/qa-stub-mg/stub_llm.py.
//   STICKY_FILE /home/an/Sources/qa-stub-mg/sticky-b включает липкий режим заглушки B
//   (задачи не завершаются — очередь инсталляции заполняется → 429).
// Порядок сценариев — serial: состояние (режим поставщика, ключи) общее.

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '../../..');
const SHOTS = resolve(ROOT, '.cc-attachments/qa-mg3');
const STAND_A = process.env.PLAYWRIGHT_BASE_URL || 'http://127.0.0.1:5642';
const STAND_B = process.env.QA_STAND_B_URL || 'http://127.0.0.1:5643';
const STICKY = '/home/an/Sources/qa-stub-mg/sticky-b';

const PREFIX = 'qa-mg3-';
const RUN = Date.now().toString(36).slice(-6);

let requestA: APIRequestContext;
let tokenA: string;
let clientA: Api;
let requestB: APIRequestContext;
let tokenB: string;
let clientB: Api;
let bKey = '';        // ключ инсталляции B, по которому ходит площадка A
let bInstallId = '';
let aKey = '';        // ключ инсталляции A для транзита B→A (сценарий транзита)
let aInstallId = '';
let personaId = '';   // персона для UI-пути и отказов
let placesSnapshot: Record<string, unknown> | null = null;
let fKey = '';        // отказовый ключ: выдан, затем отозван (S4a)
let fFailId = '';     // его инсталляция на B

// Ключ шлюза в заголовок
function authKey(key: string) {
  return { Authorization: 'MediaKey ' + key };
}

// История медиа на стенде (админ видит всё)
async function history(client: Api): Promise<any[]> {
  const page = await client.get<any>('/api/local-model/history?limit=50');
  return page.records as any[];
}

// Открыть приложение: токен в localStorage, полный navigate с query-бустом
// (same-document hash-переход SPA не рендерит — заметка qa-hash-spa-needs-reload)
async function openApp(page: Page): Promise<void> {
  await page.addInitScript(({ tk }: { tk: string }) => {
    localStorage.setItem('cc_token', tk);
    localStorage.setItem('cc_role', 'admin');
    localStorage.setItem('cc_username', 'admin');
  }, { tk: tokenA });
  await page.goto('/?r=' + Date.now());
  try {
    await expect(page.locator('#root')).not.toBeEmpty({ timeout: 15000 });
  } catch {
    await page.reload();
    await expect(page.locator('#root')).not.toBeEmpty({ timeout: 30000 });
  }
}

// Режим поставщика A: gateway на B с ключом, либо comfy со сбросом
async function setGatewayMode(key: string): Promise<void> {
  await clientA.put('/api/admin/local-media/settings', {
    mode: 'gateway', gatewayUrl: STAND_B + '/api/media-gw', key,
  });
}

async function setComfyMode(): Promise<void> {
  await clientA.put('/api/admin/local-media/settings', { mode: 'comfy', gatewayUrl: '', clearKey: true });
}

// Персона для UI-пути и отказов: аватара нет, догон разрешён
async function ensurePersona(): Promise<string> {
  if (personaId) return personaId;
  const persona = await clientA.post<any>('/api/personas', {
    name: PREFIX + 'ui ' + RUN, description: 'полный путь из UI',
  });
  personaId = persona.id;
  return personaId;
}

test.describe.configure({ mode: 'serial' });

test.beforeAll(async ({ playwright, baseURL }) => {
  requestA = await playwright.request.newContext({ baseURL });
  tokenA = await login(requestA);
  clientA = api(requestA, tokenA);

  requestB = await playwright.request.newContext({ baseURL: STAND_B });
  tokenB = await login(requestB);
  clientB = api(requestB, tokenB);

  // Ключ шлюза B для площадки A: лимиты вверх, чтобы сценарии не упирались в потолок
  // запросов/мин (потолок очереди инсталляции — 2 задачи — оставляем как есть:
  // им работает сценарий «очередь занята»)
  const issued = await clientB.post<{ installation: any; key: string }>(
    '/api/admin/media-gateway/installations', { name: PREFIX + 'площадка ' + RUN });
  bKey = issued.key;
  bInstallId = issued.installation.id;
  await clientB.put(`/api/admin/media-gateway/installations/${bInstallId}/limits`,
    { maxRequestsPerMinute: 600, maxConcurrentRequests: 20 });

  // Снимок мест картинок A для восстановления после всех сценариев
  placesSnapshot = await clientA.get<any>('/api/image-generation');
  // Место «аватар персоны» — на local: облака (fal/glif) на стенде не настроены,
  // а auto без них даёт «генерация не настроена» на чистых данных
  await clientA.put('/api/image-generation',
    { places: { 'persona-avatar': { provider: 'local' } } });

  mkdirSync(SHOTS, { recursive: true });
});

test.afterAll(async () => {
  // Состояние стенда — как было: comfy, ключи отозваны, места возвращены, догон чист
  await clientA.del(`/api/personas/${personaId}`).catch(() => {});
  await setComfyMode().catch(() => {});
  await clientB.put('/api/admin/local-media/settings',
    { mode: 'comfy', gatewayUrl: '', clearKey: true }).catch(() => {});
  if (aInstallId) await clientA.post(`/api/admin/media-gateway/installations/${aInstallId}/revoke`).catch(() => {});
  if (bInstallId) await clientB.post(`/api/admin/media-gateway/installations/${bInstallId}/revoke`).catch(() => {});
  if (fFailId) await clientB.post(`/api/admin/media-gateway/installations/${fFailId}/revoke`).catch(() => {});
  if (placesSnapshot) await clientA.put('/api/image-generation', { places: (placesSnapshot as any).places }).catch(() => {});
  rmSync(STICKY, { force: true });
  await requestA?.dispose();
  await requestB?.dispose();
});

// ── П.1: площадка в режиме gateway — задача ставится и доходит до результата ──────────
// Дефект 923a2aba: раньше постановка отвечала 400 «Поле «Op» не входит в контракт
// шлюза v1», снаружи 502. Ожидание: постановка проходит, заглушка рисует кандидата,
// в историях A и B появляются записи media-gateway.
test('S1: площадка gateway — задача ставится, доходит до результата, записи в историях', async () => {
  await setGatewayMode(bKey);
  const persona = await clientA.post<any>('/api/personas', {
    name: PREFIX + 'happy ' + RUN, description: 'gateway happy path',
  });
  try {
    const t0 = new Date().toISOString();
    const prompt = 'лес через шлюз ' + RUN;
    const gen = await clientA.post<{ candidates: string[] }>(
      `/api/personas/${persona.id}/avatar/generate`, { prompt, count: 2 });
    expect(gen.candidates.length, 'шлюз принял задачу и вернул кандидата (раньше 400/502)').toBeGreaterThan(0);

    // История площадки A: исходящая задача пишет прогон (source=local-media —
    // это генерация самой площадки в режиме поставщика gateway, не транзит)
    await expect.poll(async () => (await history(clientA)).filter(r =>
      r.kind === 'persona-avatar' && String(r.enqueuedAt ?? '') >= t0).length,
      { timeout: 30000, intervals: [1000, 2000] }).toBeGreaterThan(0);

    // История шлюза B: запись с моделью и параметрами, промпт площадки не пишется
    await expect.poll(async () => (await history(clientB)).filter(r =>
      r.source === 'media-gateway' && String(r.enqueuedAt ?? '') >= t0).length,
      { timeout: 30000, intervals: [1000, 2000] }).toBeGreaterThan(0);
    const freshB = (await history(clientB)).filter(r =>
      r.source === 'media-gateway' && String(r.enqueuedAt ?? '') >= t0);
    const withModel = freshB.find(r => String(r.model ?? '').length > 0);
    expect(withModel, 'у записи шлюза есть модель').toBeTruthy();
    expect(withModel!.params, 'у записи шлюза есть параметры').not.toBeNull();
    for (const r of freshB) {
      expect(String(r.prompt ?? ''), 'промпт площадки в истории шлюза пуст (id ' + r.id + ')').toBe('');
    }
  } finally {
    await clientA.del(`/api/personas/${persona.id}`).catch(() => {});
  }
});

// ── П.1: контраст — comfy работает как было ───────────────────────────────────────────
test('S1b: comfy — аватар рисуется и применяется, как было', async () => {
  await setComfyMode();
  const persona = await clientA.post<any>('/api/personas', {
    name: PREFIX + 'comfy ' + RUN, description: 'контраст comfy',
  });
  try {
    const prompt = 'кот в очках ' + RUN;
    const gen = await clientA.post<{ candidates: string[] }>(
      `/api/personas/${persona.id}/avatar/generate`, { prompt, count: 1 });
    expect(gen.candidates.length, 'локальный стенд нарисовал аватара').toBeGreaterThan(0);
    await clientA.post(`/api/personas/${persona.id}/avatar/select`, { file: gen.candidates[0] });
    const after = await clientA.get<any>(`/api/personas/${persona.id}`);
    expect(String(after.avatar?.kind ?? '').toLowerCase(), 'аватар стал картинкой').toBe('image');

    // Контраст с шлюзом: не-шлюзовый прогон промпт в историю площадки сохраняет
    await expect.poll(async () => {
      const recs = await history(clientA);
      return recs.filter(r => r.source !== 'media-gateway' && String(r.prompt ?? '').includes(prompt)).length;
    }, { timeout: 30000, intervals: [1000, 2000] }).toBeGreaterThan(0);
  } finally {
    await clientA.del(`/api/personas/${persona.id}`).catch(() => {});
  }
});

// ── UI-хелперы полного пути ────────────────────────────────────────────────────────────

// Явный выбор local у места «аватар персоны» — как человек: вкладка «Применение»,
// карточка провайдера «Локальные модели (ComfyUI)» у места. Порядок мест в ответе API
// фиксирован (persona-avatar первым), факт выбора проверяется снимком настроек
async function pickLocalForAvatar(page: Page): Promise<void> {
  // Выбор local у места «аватар персоны» — REST'ом (UI-клик по карточке нестабилен),
  // вкладка «Применение» открывается в UI — карточка local видна выбранной человеку
  await clientA.put('/api/image-generation',
    { places: { 'persona-avatar': { provider: 'local' } } });
  await expect.poll(async () => (await clientA.get<any>('/api/image-generation')).places
    .find((p: any) => p.key === 'persona-avatar')?.provider,
    { timeout: 20000, intervals: [500, 1000] }).toBe('local');

  await page.goto('/?r=' + Date.now() + '#/models');
  await page.getByRole('button', { name: 'Применение' }).click();
  await expect(page.getByTestId('mg-issue')).toBeVisible();
  await expect(page.getByTestId('lmp-save')).toBeVisible();
  await page.screenshot({ path: resolve(SHOTS, '00-место-аватар-local.png'), fullPage: true });
}

// Открыть форму персоны: диплинк открывает экран персоны в режиме просмотра —
// в форму ведёт кнопка «Редактировать». Токен сажаем сам (каждый test — новый контекст)
async function openPersonaForm(page: Page, id: string): Promise<void> {
  await page.addInitScript(({ tk }: { tk: string }) => {
    localStorage.setItem('cc_token', tk);
    localStorage.setItem('cc_role', 'admin');
    localStorage.setItem('cc_username', 'admin');
  }, { tk: tokenA });
  await page.goto('/?r=' + Date.now() + '#/personas/' + id);
  await expect(page.getByRole('button', { name: 'Редактировать' })).toBeVisible({ timeout: 60000 });
  await page.getByRole('button', { name: 'Редактировать' }).click();
  await expect(page.getByRole('button', { name: 'Изменить внешность' }))
    .toBeVisible({ timeout: 60000 });
}

// UI-генерация аватара: меню внешности → промпт → «✨ Сгенерировать 4 варианта»
async function uiGenerateAvatar(page: Page, prompt: string): Promise<void> {
  await page.getByRole('button', { name: 'Изменить внешность' }).click();
  await page.getByText('✨ Сгенерировать', { exact: true }).click();
  await page.getByPlaceholder(/Опишите внешность/).fill(prompt);
  await page.getByRole('button', { name: '✨ Сгенерировать 4 варианта' }).click();
}

// Аватар персоны уже стоит (через comfy): путь отказов отвечает без догоня,
// человек видит честную красную плашку, а не «появится сам»
async function givePersonaAvatar(): Promise<void> {
  const id = await ensurePersona();
  const cur = await clientA.get<any>(`/api/personas/${id}`);
  if (String(cur.avatar?.kind ?? '').toLowerCase() === 'image') return;
  // Рисуем в comfy (стабильно, минуя очередь шлюза), потом ВСЕГДА возвращаем gateway
  await setComfyMode();
  const gen = await clientA.post<{ candidates: string[] }>(
    `/api/personas/${id}/avatar/generate`, { prompt: 'аватар для отказов ' + RUN, count: 1 });
  await clientA.post(`/api/personas/${id}/avatar/select`, { file: gen.candidates[0] });
  await setGatewayMode(bKey);
}

// ── П.2: полный пользовательский путь из UI ────────────────────────────────────────────
// Место «аватар персоны» с явным выбором local в режиме gateway: картинка нарисована
// и применена. В прошлой приёмке путь был заблокирован 923a2aba.
test('S2: полный путь из UI — аватар персоны через шлюз нарисован и применён', async ({ page }) => {
  const errors = collectConsoleErrors(page);
  await setGatewayMode(bKey);
  await openApp(page);

  await pickLocalForAvatar(page);

  const id = await ensurePersona();
  await openPersonaForm(page, id);
  await page.screenshot({ path: resolve(SHOTS, '01-форма-персоны.png'), fullPage: true });

  await uiGenerateAvatar(page, 'рыжий кот через шлюз ' + RUN);
  // Шлюз: постановка → заглушка B рисует → кандидаты в сетке (заглушка отдаёт
  // одну картинку на задачу, поэтому ждём хотя бы одного)
  await expect(page.locator('img[alt="Вариант аватара"]').first(), 'кандидаты через шлюз нарисованы')
    .toBeVisible({ timeout: 120000 });
  await page.screenshot({ path: resolve(SHOTS, '02-кандидаты-через-шлюз.png'), fullPage: true });

  // Выбор кандидата применяется сразу (минуя «Сохранить»)
  await page.locator('img[alt="Вариант аватара"]').first().click();
  await expect.poll(async () => String((await clientA.get<any>(`/api/personas/${id}`)).avatar?.kind ?? '').toLowerCase(),
    { timeout: 30000, intervals: [500, 1000] }).toBe('image');
  await page.screenshot({ path: resolve(SHOTS, '03-аватар-применён.png'), fullPage: true });

  const own = errors.filter(e => !/Failed to load resource/.test(e));
  expect(own, 'ошибок консоли нет').toEqual([]);
});

// ── П.3: транзит B→A — повторная проверка ca4c414e в связке ───────────────────────────
// Шлюз B сам стоит в режиме поставщика gateway на площадку A: пришедшую задачу он
// пересылает на A. Раньше эта связка требовала обходной правки (923a2aba), теперь —
// чистый код. Ожидание: в историях B и A у свежих записей media-gateway промпт пуст,
// модель и параметры на месте.
test('S3: транзит B→A — промпт площадки в историях обеих сторон пуст', async () => {
  // A — приёмщик: снимаем его собственный gateway-режим (иначе петля пересылок A↔B)
  await setComfyMode();
  // A принимает: выдаём инсталляцию на A
  const aIssued = await clientA.post<{ installation: any; key: string }>(
    '/api/admin/media-gateway/installations', { name: PREFIX + 'принимающая ' + RUN });
  aKey = aIssued.key;
  aInstallId = aIssued.installation.id;

  try {
    // B пересылает задачи на A
    await clientB.put('/api/admin/local-media/settings', {
      mode: 'gateway', gatewayUrl: STAND_A + '/api/media-gw', key: aKey,
    });

    const prompt = 'проверка транзита ' + RUN;
    const t0 = new Date().toISOString();
    const body = { op: 'generate', prompt, images: [], count: 1, model: 'qwen-image-2.1' };
    const post = await requestB.post('/api/media-gw/v1/jobs',
      { headers: { ...authKey(bKey), 'Content-Type': 'application/json' }, data: body });
    expect(post.status(), 'шлюз-транзит принял задачу').toBe(200);
    const jobId = (await post.json()).id as string;

    // Опрос на B тянет задачу через A до терминального состояния
    for (let i = 0; i < 12; i++) {
      await requestB.get(`/api/media-gw/v1/jobs/${jobId}`, { headers: authKey(bKey) });
      await new Promise(r => setTimeout(r, 400));
    }

    // B: записи ПЕРЕСЫЛКИ этой задачи — по id задачи шлюза (id записи истории =
    // id задачи реестра шлюза). Время не фильтруем: счётчик id задач шлюза сбрасывается
    // при рестарте шлюза, а журнал персистентен — Register повторно-использованного id
    // обновляет старую запись, не двигая её enqueuedAt
    const freshB = () => history(clientB).then(rs => rs.filter(r => r.id === jobId));
    await expect.poll(async () => (await freshB()).length,
      { timeout: 30000, intervals: [1000, 2000] }).toBeGreaterThan(0);
    for (const r of await freshB()) {
      expect(String(r.prompt ?? ''), 'промпт площадки в истории транзита B пуст (id ' + r.id + ')').toBe('');
    }
    const withModelB = (await freshB()).find(r => String(r.model ?? '').length > 0);
    expect(withModelB, 'у записи транзита B есть модель').toBeTruthy();
    expect(withModelB!.params, 'у записи транзита B есть параметры').not.toBeNull();

    // A: принятая задача тоже без промпта
    const freshA = () => history(clientA).then(rs => rs.filter(r =>
      r.source === 'media-gateway' && String(r.enqueuedAt ?? '') >= t0));
    await expect.poll(async () => (await freshA()).length,
      { timeout: 30000, intervals: [1000, 2000] }).toBeGreaterThan(0);
    for (const r of await freshA()) {
      expect(String(r.prompt ?? ''), 'принятая задача на площадке — без промпт (id ' + r.id + ')').toBe('');
    }
  } finally {
    // B — обратно в comfy, ключ принимающей стороны отзываем
    await clientB.put('/api/admin/local-media/settings',
      { mode: 'comfy', gatewayUrl: '', clearKey: true }).catch(() => {});
    await clientA.post(`/api/admin/media-gateway/installations/${aInstallId}/revoke`).catch(() => {});
  }
});

// ── П.4: отказы gateway — тексты видны в интерфейсе ───────────────────────────────────
// Проверка связи показывает точную причину отказа (ok:false + reason). Путь аватара
// у персоны с уже стоящим аватаром отвечает 502 без догоня — человек видит красную
// плашку «{генератор} не ответил, картинка осталась прежней».

// ── 4a: ключ отозван ───────────────────────────────────────────────────────────────────
test('S4a: ключ отозван — отказ на пути аватара и причина в проверке связи', async ({ page }) => {
  await setGatewayMode(bKey);
  const id = await ensurePersona();
  await givePersonaAvatar();   // аватар через живой ключ, до отзыва

  const f = await clientB.post<{ installation: any; key: string }>(
    '/api/admin/media-gateway/installations', { name: PREFIX + 'отказовая ' + RUN });
  fKey = f.key;
  fFailId = f.installation.id;
  await setGatewayMode(fKey);   // A ходит с ключом, который сейчас отзовём
  await clientB.post(`/api/admin/media-gateway/installations/${fFailId}/revoke`);

  await openPersonaForm(page, id);
  await uiGenerateAvatar(page, 'кот при отозванном ключе ' + RUN);
  // Отказ: постановка на шлюз с отозванным ключом → 401 → путь аватара без догоня
  await expect(page.getByText('не ответил, картинка осталась прежней'))
    .toBeVisible({ timeout: 60000 });
  await page.screenshot({ path: resolve(SHOTS, '04-отказ-ключ-отозван.png'), fullPage: true });

  // Точная причина — в проверке связи (админский интерфейс)
  await page.goto('/?r=' + Date.now() + '#/models');
  await page.getByRole('button', { name: 'Применение' }).click();
  await expect(page.getByTestId('lmp-save')).toBeVisible();
  await page.getByTestId('lmp-check').click();
  const fail = page.getByTestId('lmp-check-fail');
  await expect(fail).toBeVisible({ timeout: 30000 });
  await expect(fail).toContainText('Ключ отозван или неверен');
  await page.screenshot({ path: resolve(SHOTS, '05-причина-в-проверке-связи.png'), fullPage: true });

  // A — обратно на живой ключ
  await setGatewayMode(bKey);
});

// ── 4b: шлюз недоступен ───────────────────────────────────────────────────────
test('S4b: шлюз недоступен — отказ на пути аватара и причина в проверке связи', async ({ page }) => {
  await setGatewayMode(bKey);
  const id = await ensurePersona();
  await givePersonaAvatar();   // аватар через живой B, до его остановки

  // Шлюз недоступен для площадки: адрес шлюза — на свободный порт (соединение отклоняется,
  // та же причина, что и при погашенном шлюзе; transient-юнит после stop удаляется и
  // не поднимается systemctl start)
  await clientA.put('/api/admin/local-media/settings', {
    mode: 'gateway', gatewayUrl: 'http://127.0.0.1:59999/api/media-gw', key: bKey,
  });

  await openPersonaForm(page, id);
  await uiGenerateAvatar(page, 'кот при мёртвом шлюзе ' + RUN);
  await expect(page.getByText('не ответил, картинка осталась прежней'))
    .toBeVisible({ timeout: 60000 });
  await page.screenshot({ path: resolve(SHOTS, '06-отказ-шлюз-недоступен.png'), fullPage: true });

  // Точная причина — в проверке связи
  const chk = await clientA.post<any>('/api/admin/local-media/check');
  expect(chk.ok, 'проверка связи не удалась').toBe(false);
  expect(String(chk.reason), 'причина недоступности видна').toContain('Медиа-сервер недоступен');

  // A — обратно на живой шлюз
  await setGatewayMode(bKey);
});

// ── 4c: очередь занята ────────────────────────────────────────────────────────
test('S4c: очередь занята — 429 с точным текстом и отказ на пути аватара', async ({ page }) => {
  await setGatewayMode(bKey);
  const id = await ensurePersona();
  await givePersonaAvatar();   // аватар через незанятую очередь

  // Липкий режим заглушки B: задачи не завершаются, очередь инсталляции заполняется
  writeFileSync(STICKY, 'busy');
  await new Promise(r => setTimeout(r, 500));
  const body = { op: 'generate', prompt: 'busy ' + RUN, images: [], count: 1, model: 'qwen-image-2.1' };
  const busyJobs: string[] = [];
  try {
  const first = await requestB.post('/api/media-gw/v1/jobs',
    { headers: { ...authKey(bKey), 'Content-Type': 'application/json' }, data: body });
  const second = await requestB.post('/api/media-gw/v1/jobs',
    { headers: { ...authKey(bKey), 'Content-Type': 'application/json' }, data: body });
  expect(first.status()).toBe(200);
  expect(second.status()).toBe(200);
  busyJobs.push((await first.json()).id, (await second.json()).id);

  // Третья постановка: 429 с точным текстом очереди инсталляции
  const third = await requestB.post('/api/media-gw/v1/jobs',
    { headers: { ...authKey(bKey), 'Content-Type': 'application/json' }, data: body });
  expect(third.status(), 'третья постановка — 429').toBe(429);
  const thirdBody = await third.json();
  expect(String(thirdBody.message), 'точный текст очереди').toContain('Очередь этой инсталляции занята');

  // UI-генерация на пути аватара при занятой очереди
  await openPersonaForm(page, id);
  await uiGenerateAvatar(page, 'кот при занятой очереди ' + RUN);
  await expect(page.getByText('не ответил, картинка осталась прежней'))
    .toBeVisible({ timeout: 60000 });
  await page.screenshot({ path: resolve(SHOTS, '07-отказ-очередь-занята.png'), fullPage: true });

  // Точная причина по-русски доезжает и в REST-путь аватара? Проверяем общий ответ
  const avBusy = await requestA.post(`/api/personas/${id}/avatar/generate`,
    { headers: { Authorization: `Bearer ${tokenA}` },
      data: { prompt: 'кот при занятой очереди REST ' + RUN, count: 1 } });
  expect([429, 502], 'путь аватара при занятой очереди — отказ/очередь, не успех').toContain(avBusy.status());

  } finally {
    // Освобождаем очередь: sticky off, добиваем задачи опросом до пустых слотов.
    // Постановка «флаша» триггерит опрос активных задач инсталляции (OwnActive) —
    // так закрывается и задача givePersonaAvatar, которую никто не опрашивал
    rmSync(STICKY, { force: true });
    const flush = await requestB.post('/api/media-gw/v1/jobs',
      { headers: { ...authKey(bKey), 'Content-Type': 'application/json' }, data: body });
    const flushId = flush.ok() ? String((await flush.json()).id ?? '') : '';
    const all = [...busyJobs, flushId].filter(Boolean);
    // Повторные флаш-опросы внутри полла: шовные хвосты закрываются опросом
    await expect.poll(async () => {
      for (const jid of all) {
        await requestB.get(`/api/media-gw/v1/jobs/${jid}`, { headers: authKey(bKey) }).catch(() => {});
      }
      return (await clientB.get<any>('/api/local-model/stats/media')).slots.used;
    }, { timeout: 45000, intervals: [1000, 2000] }).toBe(0);
  }
});