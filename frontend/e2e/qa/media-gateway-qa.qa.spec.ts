import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import { api, collectConsoleErrors, login, type Api } from './helpers';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { execSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// Приёмка фичи «Локальные картинки на площадке» (ADR-044, медиа-шлюз v1) целиком:
// стыки и отказы глазами пользователя. Стенд — из worktree фичи (appsettings.Local.json
// рядом), ключи инсталляций живут только в данных стенда и гасятся отзывом.
//
// Порядок сценариев (mode: serial) — состояние общее: ключ, режим поставщика и флаг
// шлюза меняются по ходу, и следующий шаг опирается на предыдущий.

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '../../..');
const CONFIG_PATH = resolve(ROOT, 'backend/ClaudeHomeServer/appsettings.Local.json');
const SHOTS = resolve(ROOT, '.cc-attachments/qa-mg');
const STAND_URL = process.env.PLAYWRIGHT_BASE_URL || 'http://127.0.0.1:5642';
// Второй стенд — шлюз на стороне поставщика (свой ComfyUI, липкие задачи)
const STAND_B_URL = process.env.QA_STAND_B_URL || 'http://127.0.0.1:5643';

const PREFIX = 'qa-mg-';
// Имя инсталляции — уникально на прогон: ключи живут в данных стенда, повторный прогон не должен путать строки
const RUN = Date.now().toString(36).slice(-6);
const INST_NAME = PREFIX + 'площадка RR ' + RUN;

let request: APIRequestContext;
let token: string;
let client: Api;
let issuedKey = '';
let installId = '';
let personaId = '';

function readConfig(): any {
  return JSON.parse(readFileSync(CONFIG_PATH, 'utf-8'));
}
function writeConfig(cfg: any): void {
  writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2), 'utf-8');
}
async function setGatewayEnabled(on: boolean): Promise<void> {
  const cfg = readConfig();
  cfg.MediaGateway = { ...(cfg.MediaGateway || {}), Enabled: on };
  writeConfig(cfg);
  // Конфиг перечитывается живьём (reloadOnChange) — ждём смены поведения ручек
  await expect.poll(async () => {
    const r = await request.get('/api/media-gw/v1/health', { headers: { Authorization: 'MediaKey ' + issuedKey } });
    return r.status();
  }, { timeout: 20000, intervals: [500, 1000, 2000] }).toBe(on ? 200 : 404);
}

// Вход в приложение — настоящей формой: роль админа живёт в localStorage (cc_role),
// init-скрипт с одним токеном даёт обычного пользователя, и админские секции молчат.
async function loginViaUi(page: Page): Promise<void> {
  // На POST /api/auth/login стоит rate-limit: частые входы дают 429, а форма показывает
  // «Неверное имя пользователя или пароль». Это не пароль — ждём и повторяем вход.
  for (let attempt = 1; attempt <= 4; attempt++) {
    await page.goto('/');
    await page.getByPlaceholder('Имя пользователя').fill('admin');
    await page.getByPlaceholder('Пароль').fill('12345');
    await page.getByRole('button', { name: 'Войти' }).click();
    const stillThere = await page.getByPlaceholder('Имя пользователя')
      .isVisible({ timeout: 15000 }).catch(() => true);
    if (!stillThere) return;
    await page.waitForTimeout(25000);
  }
  throw new Error('не удалось войти в приложение (rate-limit на /api/auth/login)');
}

// Вход в приложение без формы: роль админа живёт в localStorage (cc_role), а токен
// кладём тем же init-скриптом, что и в остальных QA-спеках. Форма проверяется один раз
// (тест 2): на /api/auth/login стоит rate-limit, частые входы дают 429.
async function openApp(page: Page): Promise<void> {
  await page.addInitScript(({ tk }: { tk: string }) => {
    localStorage.setItem('cc_token', tk);
    localStorage.setItem('cc_role', 'admin');
    localStorage.setItem('cc_username', 'admin');
  }, { tk: token });
  await page.goto('/');
  await expect(page.locator('#root')).not.toBeEmpty();
}

// Модалка «Модели и расход» → вкладка «Применение» (там живут обе секции фичи)
async function openApplyTab(page: Page): Promise<void> {
  await page.goto('/#/models');
  await page.getByRole('button', { name: 'Применение' }).click();
  // Обе секции фичи на вкладке: «Шлюз медиа» (выпуск ключей) и «Поставщик картинок»
  await expect(page.getByTestId('mg-issue')).toBeVisible();
  await expect(page.getByTestId('lmp-save')).toBeVisible();
}

test.describe.configure({ mode: 'serial' });

test.beforeAll(async ({ playwright, baseURL }) => {
  request = await playwright.request.newContext({ baseURL });
  token = await login(request);
  client = api(request, token);
  mkdirSync(SHOTS, { recursive: true });
});

test.afterAll(async () => {
  // Ключи и сущности — за собой: ключ отзываем, персону удаляем
  if (installId) await client.post(`/api/admin/media-gateway/installations/${installId}/revoke`).catch(() => {});
  if (personaId) await client.del(`/api/personas/${personaId}`).catch(() => {});
  // Шлюз возвращаем во включённое состояние — стенд живёт и после прогона
  try { await setGatewayEnabled(true); } catch { /* стенд уже погашен */ }
  await request?.dispose();
});

// 1. Шлюз выключен: ручек нет (404), остальное приложение работает
test('шлюз выключен: ручки отвечают 404, приложение живо', async () => {
  // Свой ключ — чтобы отличать «ручки нет» (404) от «ключ неверен» (401)
  const own = await client.post<{ installation: any; key: string }>(
    '/api/admin/media-gateway/installations', { name: PREFIX + 'выключен' });
  issuedKey = own.key;
  await setGatewayEnabled(false);

  const withKey = await request.get('/api/media-gw/v1/health', { headers: { Authorization: 'MediaKey ' + issuedKey } });
  expect(withKey.status(), 'ручка шлюза при выключенном флаге').toBe(404);
  const withoutKey = await request.get('/api/media-gw/v1/health');
  // Наблюдение (не дефект): без ключа ручка отвечает 401 даже при выключенном шлюзе —
  // «как будто её нет» (404) держится только для запроса с ключом. Отмечаю в отчёте.
  expect(withoutKey.status(), 'без ключа при выключенном шлюзе — 401 (ручка видна)').toBe(401);

  // Остальное приложение не сломано: проекты, чаты и админка отвечают
  const projects = await request.get('/api/projects', { headers: { Authorization: 'Bearer ' + token } });
  expect(projects.status()).toBe(200);
  const admin = await request.get('/api/admin/media-gateway/installations', { headers: { Authorization: 'Bearer ' + token } });
  expect(admin.status(), 'админ-ручка ключей жива и при выключенном шлюзе').toBe(200);

  await setGatewayEnabled(true);
  const back = await request.get('/api/media-gw/v1/health', { headers: { Authorization: 'MediaKey ' + issuedKey } });
  expect(back.status(), 'после возврата флага шлюз снова отвечает').toBe(200);
});

// 2. Админка: выпуск ключа, показ один раз, лимиты, отзыв
test('админка «Шлюз медиа»: ключ выпускается, показывается один раз, лимиты и отзыв', async ({ page }) => {
  const errors = collectConsoleErrors(page);
  // Какие именно запросы падают с 5xx — иначе «ошибка в консоли» без адреса
  const failed: string[] = [];
  // Только ручки фичи: 503 на /api/yandex/account — не настроенный на стенде Яндекс, к фиче отношения не имеет
  page.on('response', r => {
    if (r.status() >= 500 && /media-gw|local-media|image-generation/.test(r.url())) failed.push(`${r.status()} ${r.url()}`);
  });
  await loginViaUi(page);
  await openApplyTab(page);

  await page.getByTestId('mg-issue').click();
  await page.getByLabel('Название инсталляции').fill(INST_NAME);
  await page.getByRole('button', { name: 'Выпустить', exact: true }).click();

  // Ключ показан один раз — в модалке показа
  const keyBox = page.getByTestId('mg-key');
  await expect(keyBox).toBeVisible();
  issuedKey = (await keyBox.innerText()).trim();
  expect(issuedKey.length, 'выпущенный ключ не пустой').toBeGreaterThan(10);
  await page.screenshot({ path: resolve(SHOTS, '01-выпуск-ключа.png'), fullPage: true });

  await page.getByTestId('mg-done').click();
  await expect(keyBox).toHaveCount(0);

  // В списке ключа нет — ни целиком, ни в виде маски; есть только имя и «Активна»
  const body = await page.locator('body').innerText();
  expect(body.includes(issuedKey), 'выпущенный ключ не остался в DOM').toBe(false);
  await expect(page.getByText(INST_NAME)).toBeVisible();
  const row = page.locator('[data-testid^="mg-inst-"]').filter({ hasText: INST_NAME });
  await expect(row.getByText('Активна', { exact: true })).toBeVisible();

  // Лимиты: правимые значения видны в строке
  await row.getByRole('button', { name: 'Лимиты' }).click();
  await page.getByLabel('Запросов в минуту').fill('7');
  await page.getByLabel('Одновременных запросов').fill('3');
  await page.getByRole('button', { name: 'Сохранить' }).last().click();  // кнопка в модалке лимитов
  await expect(row.getByText('7 запросов/мин')).toBeVisible();
  await expect(row.getByText('3 одновременно')).toBeVisible();

  // Отзыв: ключ гаснет сразу, строка becomes «Отозвана»
  await row.getByRole('button', { name: 'Отозвать' }).click();
  await page.getByRole('button', { name: 'Отозвать', exact: true }).last().click();  // кнопка в диалоге подтверждения
  await expect(row.getByText('Отозвана', { exact: true })).toBeVisible();
  await page.screenshot({ path: resolve(SHOTS, '02-отзыв-ключа.png'), fullPage: true });

  // Секрет в списке инсталляций — только маска: полного ключа нет в ответе ручки
  const list = await client.get<any[]>('/api/admin/media-gateway/installations');
  const mine = list.find(i => i.name === INST_NAME);
  expect(mine, 'строка инсталляции видна').toBeTruthy();
  installId = mine.id;
  expect(JSON.stringify(list).includes(issuedKey), 'в списке инсталляций нет полного ключа').toBe(false);

  expect(failed, 'запросов с 5xx нет').toEqual([]);
  // Ошибки консоли фильтруем: неразобранный Яндекс-аккаунт на стенде — шум, не фича
  // «Failed to load resource» без адреса дублирует проверку 5xx по URL выше — отбрасываем
  const own = errors.filter(e => !/Failed to load resource/.test(e));
  expect(own, 'в консоли нет ошибок фичи').toEqual([]);
});

// 3. Ручки шлюза: без ключа 401, с ключом 200, отозванный ключ 401
test('ручки шлюза: без ключа 401, с ключом 200, отозванный ключ 401', async () => {
  // Режим поставщика — на comfy: стенд A сам себе шлюз (живость медиа), иначе health
  // «unavailable» из-за прошлого прогона
  await client.put('/api/admin/local-media/settings', { mode: 'comfy', gatewayUrl: '', clearKey: true });

  // Ключ выпущенный уже отозван (п.2) — с ним 401
  const revoked = await request.get('/api/media-gw/v1/health', { headers: { Authorization: 'MediaKey ' + issuedKey } });
  expect(revoked.status(), 'отозванный ключ не работает сразу').toBe(401);

  const noKey = await request.get('/api/media-gw/v1/health');
  expect(noKey.status(), 'без ключа — 401').toBe(401);

  // Свежий ключ: 200 на health и capabilities
  const fresh = await client.post<{ installation: any; key: string }>(
    '/api/admin/media-gateway/installations', { name: PREFIX + 'свежий' });
  const liveKey = fresh.key;
  installId = fresh.installation.id;   // отзывать будем этот
  // Живость медиа-стенда кэшируется пробой (тик 2 с) — ждём, пока стенд переключится на comfy
  await expect.poll(async () => {
    const r = await request.get('/api/media-gw/v1/health', { headers: { Authorization: 'MediaKey ' + liveKey } });
    if (r.status() !== 200) return String(r.status());
    return String((await r.json()).status);
  }, { timeout: 30000, intervals: [1000, 2000, 3000] }).toBe('ok');
  const caps = await request.get('/api/media-gw/v1/capabilities', { headers: { Authorization: 'MediaKey ' + liveKey } });
  expect(caps.status()).toBe(200);

  // Ключ шлюза не открывает обычные ручки приложения
  const projects = await request.get('/api/projects', { headers: { Authorization: 'MediaKey ' + liveKey } });
  expect(projects.status(), 'ключ шлюза не открывает JWT-ручки').toBe(401);

  // Чужой id задачи — 404 (не 403): чужое не подтверждаем
  const foreign = await request.get('/api/media-gw/v1/jobs/00000000-0000-0000-0000-000000000000',
    { headers: { Authorization: 'MediaKey ' + liveKey } });
  expect(foreign.status(), 'чужой id задачи — 404').toBe(404);
  issuedKey = liveKey;   // живой ключ для следующих шагов
});

// 4. Режим поставщика: переключение off/comfy/gateway и дословные ошибки
test('режим поставщика: подсказка «сначала сохраните», проверка связи, ошибки дословно', async ({ page }) => {
  await openApp(page);
  await openApplyTab(page);

  const modeSelect = page.getByTitle('Режим поставщика');
  const saveBtn = page.getByTestId('lmp-save');

  // gateway без адреса — локальная ошибка формы, дословно
  await modeSelect.selectOption('gateway');
  await saveBtn.click();
  await expect(page.getByText('Укажите адрес шлюза')).toBeVisible();

  // Проверка связи недоступна, пока форма не сохранена
  await expect(page.getByTestId('lmp-check-hint')).toBeVisible();
  await expect(page.getByTestId('lmp-check-hint')).toContainText('Сначала сохраните изменения');
  await expect(page.getByTestId('lmp-check')).toHaveCount(0);
  await page.screenshot({ path: resolve(SHOTS, '03-проверка-связи-подсказка.png'), fullPage: true });

  // Сохраняем gateway с живым ключом и адресом стенда
  await page.getByLabel('Адрес шлюза').fill(STAND_URL + '/api/media-gw');
  await page.getByLabel('Ключ инсталляции').fill(issuedKey);
  await saveBtn.click();
  await expect(page.getByTestId('lmp-check')).toBeVisible();

  // Проверка связи по сохранённым настройкам — успех
  await page.getByTestId('lmp-check').click();
  await expect(page.getByTestId('lmp-check-ok')).toBeVisible();
  await expect(page.getByTestId('lmp-check-ok')).toContainText('Связь есть');
  await page.screenshot({ path: resolve(SHOTS, '04-проверка-связи-ок.png'), fullPage: true });

  // Ключ наружу не отдаётся — только хвост
  const settings = await client.get<any>('/api/admin/local-media/settings');
  expect(settings.mode).toBe('gateway');
  expect(settings.keyMasked).toMatch(/^•+.{0,4}$/);
  expect(JSON.stringify(settings).includes(issuedKey), 'полный ключ не уезжает в снимок').toBe(false);

  // Ключ в режиме не-gateway — честный 400 с текстом бэка
  const bad = await request.put('/api/admin/local-media/settings', {
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    data: { mode: 'comfy', gatewayUrl: STAND_URL + '/api/media-gw', key: issuedKey },
  });
  expect(bad.status()).toBe(400);
  expect((await bad.json()).error).toContain('Ключ инсталляции задаётся только в режиме «gateway»');
});

// 5. Отказы видны в интерфейсе: отозванный ключ, недоступный шлюз, занятая очередь
test('отказы: ключ отозван, медиа-сервер недоступен, очередь шлюза занята — тексты видны', async ({ page, playwright }) => {
  await openApp(page);
  await openApplyTab(page);

  // Отзываем ключ — проверка связи обязана сказать «Ключ отозван или неверен»
  await client.post(`/api/admin/media-gateway/installations/${installId}/revoke`);
  await page.getByTestId('lmp-check').click();
  await expect(page.getByTestId('lmp-check-fail')).toBeVisible();
  await expect(page.getByTestId('lmp-check-fail')).toContainText('Ключ отозван или неверен');
  await page.screenshot({ path: resolve(SHOTS, '05-отказ-ключ-отозван.png'), fullPage: true });

  // Недоступный шлюз: адрес на мёртвый порт. Ключ при смене адреса надо передать заново
  const dead = 'http://127.0.0.1:5699/api/media-gw';
  await page.getByLabel('Адрес шлюза').fill(dead);
  await page.getByLabel('Ключ инсталляции').fill(issuedKey);
  await page.getByTestId('lmp-save').click();
  await expect(page.getByTestId('lmp-check')).toBeVisible();
  await page.getByTestId('lmp-check').click();
  await expect(page.getByTestId('lmp-check-fail')).toBeVisible();
  await expect(page.getByTestId('lmp-check-fail')).toContainText('Медиа-сервер недоступен');
  await page.screenshot({ path: resolve(SHOTS, '06-отказ-шлюз-недоступен.png'), fullPage: true });

  // Занятая очередь шлюза: отдельный стенд-шлюз (B) с липким ComfyUI — задачи не доходят
  // до конца, слоты заняты. Шлюз отказывает по потолку очереди инсталляции (429 busy).
  // Стенд B перезапускаем: его очередь липких задач должна быть пустой (иначе 429 придёт
  // уже на первую задачу и потолок инсталляции не проверить).
  execSync('systemctl --user restart ccs-qa-mg-comfy2.service ccs-qa-mg-b.service', { stdio: 'ignore' });
  const bReq = await playwright.request.newContext({ baseURL: STAND_B_URL });
  await expect.poll(async () => {
    const r = await bReq.post('/api/auth/login', {
      data: { username: 'admin', password: '12345' }, headers: { 'Content-Type': 'application/json' },
    }).catch(() => null);
    return r ? r.status() : 0;
  }, { timeout: 60000, intervals: [1000, 2000, 3000] }).toBe(200);
  const bToken = await login(bReq);
  const bClient = api(bReq, bToken);
  const bIssued = await bClient.post<{ installation: any; key: string }>(
    '/api/admin/media-gateway/installations', { name: PREFIX + 'очередь' });
  const bHeaders = { Authorization: 'MediaKey ' + bIssued.key, 'Content-Type': 'application/json' };
  const body = { op: 'generate', prompt: 'лес', images: [], count: 1, model: 'qwen-image-2.1' };
  const codes: number[] = [];
  let busyMessage = '';
  // 500 — известный дефект (гонка MarkStarted/Complete в реестре ComfyUI): он не должен
  // ломать проверку потолка очереди, но попадает в отчёт отдельным дефектом
  for (let i = 0; i < 6 && !codes.includes(429); i++) {
    const r = await bReq.post('/api/media-gw/v1/jobs', { headers: bHeaders, data: body });
    codes.push(r.status());
    if (r.status() === 429) {
      const err = await r.json();
      busyMessage = String(err.message ?? '');
    }
  }
  expect(codes.includes(429), 'шлюз отказал по очереди (429), коды: ' + codes.join(',')).toBe(true);
  expect(busyMessage.toLowerCase(), 'шлюз отвечает «очередь занята»: ' + busyMessage).toContain('очередь');
  expect(codes.filter(c => c === 202 || c === 200).length, 'задачи принимаются до потолка, коды: ' + codes.join(',')).toBeGreaterThanOrEqual(2);

  // Площадка (наш стенд) смотрит на этот шлюз: аватар не рисуется — остаются инициалы
  await client.put('/api/image-generation', { places: { 'persona-avatar': { provider: 'local' } } });
  await client.put('/api/admin/local-media/settings', {
    mode: 'gateway', gatewayUrl: STAND_B_URL + '/api/media-gw', key: bIssued.key,
  });
  const busyPersona = await client.post<any>('/api/personas', { name: PREFIX + 'очередь-персона' });
  // Отказ честный: 502 «Не удалось сгенерировать изображение» (queued — проба повторится)
  const busyResp = await request.post(`/api/personas/${busyPersona.id}/avatar/generate`, {
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    data: { prompt: 'кот в очках', count: 1 },
  });
  expect([200, 502], 'при занятой очереди генерация не выдаёт картинку, код ' + busyResp.status()).toContain(busyResp.status());
  if (busyResp.status() === 200) {
    expect((await busyResp.json()).candidates.length, 'при занятой очереди картинки нет').toBe(0);
  }
  const busyAvatar = await client.get<any>(`/api/personas/${busyPersona.id}`);
  expect(busyAvatar.avatar?.kind, 'при отказе остаются инициалы').toBe('initials');
  await client.del(`/api/personas/${busyPersona.id}`);
});

// 6. Аватары на локальных моделях: local рисует через локальный стенд
test('аватар персоны: явный выбор local рисует картинку через локальный стенд', async () => {
  // Возвращаем режим поставщика на comfy — локальный ComfyUI-стенд
  await client.put('/api/admin/local-media/settings', { mode: 'comfy', gatewayUrl: '', clearKey: true });

  // Место «аватар персоны» — явный local
  const saved = await client.put<any>('/api/image-generation', { places: { 'persona-avatar': { provider: 'local' } } });
  const place = (saved.places as any[]).find(p => p.key === 'persona-avatar');
  expect(place.provider).toBe('local');

  const caps = await client.get<any>('/api/personas/avatar/caps');
  expect(caps.provider, 'аватар рисует локальный провайдер').toBe('local');

  // Персона и генерация аватара
  const persona = await client.post<any>('/api/personas', { name: PREFIX + 'персона', description: 'персона для приёмки шлюза' });
  personaId = persona.id;
  const gen = await client.post<{ candidates: string[] }>(`/api/personas/${personaId}/avatar/generate`,
    { prompt: 'кот в очках', count: 1 });
  expect(gen.candidates.length, 'локальный стенд нарисовал аватар').toBeGreaterThan(0);

  // Выбор кандидата — аватар стал картинкой
  const sel = await client.post(`/api/personas/${personaId}/avatar/select`, { file: gen.candidates[0] });
  expect(sel).toBeTruthy();
  const avatarPersona = await client.get<any>(`/api/personas/${personaId}`);
  expect(String(avatarPersona.avatar?.kind ?? '').toLowerCase(), 'аватар стал картинкой').toBe('image');
  expect(avatarPersona.avatar?.imageFile, 'файл аватара на месте').toBeTruthy();
});

// 4. Режим gateway: «стенд на стороне поставщика» в «Медиа» и «Стенды», очередь занята
test('в режиме gateway: «стенд на стороне поставщика», без числовых панелей, очередь занята', async ({ page, playwright }) => {
  // Площадка смотрит на занятый шлюз B: липкие задачи держат очередь
  const bReq = await playwright.request.newContext({ baseURL: STAND_B_URL });
  const bToken = await login(bReq);
  const bClient = api(bReq, bToken);
  const bIssued = await bClient.post<{ installation: any; key: string }>(
    '/api/admin/media-gateway/installations', { name: PREFIX + 'панель' });
  const bHeaders = { Authorization: 'MediaKey ' + bIssued.key, 'Content-Type': 'application/json' };
  const body = { op: 'generate', prompt: 'лес', images: [], count: 1, model: 'qwen-image-2.1' };
  for (let i = 0; i < 2; i++) {
    const r = await bReq.post('/api/media-gw/v1/jobs', { headers: bHeaders, data: body });
    // 429 — очередь шлюза уже занята (задачи прошлых прогонов висят) — для проверки это то же самое
    expect([200, 202, 429], 'задача принята шлюзом или отказ по очереди, код ' + r.status()).toContain(r.status());
  }
  await client.put('/api/admin/local-media/settings', {
    mode: 'gateway', gatewayUrl: STAND_B_URL + '/api/media-gw', key: bIssued.key,
  });

  // Снимок медиа площадки: режим шлюза, своих карт и железа нет
  const media = await client.get<any>('/api/local-model/stats/media');
  expect(media.gateway, 'снимок медиа — режим шлюза').toBe(true);
  // Занятость шлюза приходит монитором (тик 2 с) — ждём свежий снимок
  await expect.poll(async () => (await client.get<any>('/api/local-model/stats/media')).slots.used,
    { timeout: 20000, intervals: [1000, 2000] }).toBeGreaterThan(0);
  expect(media.gpus ?? null, 'своих видеокарт площадка не перечисляет').toBe(null);
  expect(media.hardware ?? null, 'своего железа у площадки нет').toBe(null);

  // Панель «Ферма» (= «Локальные модели») в правой зоне проекта, вкладка «Медиа»
  await page.addInitScript(({ tk }: { tk: string }) => {
    localStorage.setItem('cc_token', tk);
    localStorage.setItem('cc_role', 'admin');
    localStorage.setItem('cc_username', 'admin');
    // вкладку панели задаём один раз: дальше её переключает сам тест
    if (!localStorage.getItem('cc_local_model_tab')) localStorage.setItem('cc_local_model_tab', 'media');
  }, { tk: token });
  // Панель живёт в правой зоне проекта — нужен проект
  const project = await client.post<{ id: string }>('/api/projects', {
    name: PREFIX + 'проект', rootPath: '/tmp/' + PREFIX + 'проект-' + RUN, createDirectory: true,
  });
  // Проект открываем кликом по списку: прямой hash-роут на проект с холодным списком
  // иногда уводит на «Проекты»
  await page.goto('/?r=' + Date.now());
  await page.getByText(PREFIX + 'проект', { exact: true }).first().click();
  await expect(page.getByTestId('chat-new-button')).toBeVisible({ timeout: 30000 });

  // Панель открывается кнопкой рельса (или пунктом меню «Ещё» на узкой ширине)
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
  await expect(panel.getByText('Модель в памяти'), 'строка «Модель в памяти»').toBeVisible({ timeout: 40000 });
  await expect(panel.getByText('стенд на стороне поставщика', { exact: true }), 'модель — стенд поставщика').toBeVisible();
  await expect(panel.getByText('Генерации считает стенд на стороне поставщика'), 'очередь — стенд поставщика').toBeVisible();
  // Занятые слоты: «Очередь свободна» врать нельзя
  await expect(panel.getByText('Очередь свободна'), 'при занятых слотах «свободна» не пишется').toHaveCount(0);
  await page.screenshot({ path: resolve(SHOTS, '07-медиа-шлюз-стенд-поставщика.png'), fullPage: true });

  // Вкладка «Стенды»: вместо железа — «Стенд на стороне поставщика».
  // Вкладка панели живёт в localStorage (cc_local_model_tab) — переключаем её и перезагружаем
  // страницу: кнопка в шапке панели перекрыта рельсом, клик по ней не проходит.
  await page.evaluate(() => localStorage.setItem('cc_local_model_tab', 'hardware'));
  await page.reload();
  await expect(panel, 'панель «Ферма» открылась на вкладке «Стенды»').toBeVisible({ timeout: 60000 });
  await expect(panel.getByText('Стенд на стороне поставщика'), 'вкладка «Стенды» — стенд поставщика').toBeVisible({ timeout: 30000 });
  await expect(panel.getByText('медиа-стенд поставщика'), 'пояснение про стенд поставщика').toBeVisible();
  await page.screenshot({ path: resolve(SHOTS, '08-стенды-шлюз-стенд-поставщика.png'), fullPage: true });
  await client.del('/api/projects/' + project.id);
});

// 7. «Автоматически» не выбирает local
test('в «Автоматически» провайдер local не выбирается', async () => {
  await client.put('/api/image-generation', { places: { 'persona-avatar': { provider: 'auto' } } });
  const snapshot = await client.get<any>('/api/image-generation');
  const place = (snapshot.places as any[]).find(p => p.key === 'persona-avatar');
  expect(place.provider).toBe('auto');
  expect(place.activeProvider, 'local не попадает в «Автоматически»').not.toBe('local');

  const caps = await client.get<any>('/api/personas/avatar/caps');
  expect(caps.provider, 'в «Автоматически» провайдер не local').not.toBe('local');
});

// 8. Вход в приложение настоящей формой (роль админа из localStorage после входа)
test('вход в приложение формой открывает админские секции', async ({ page }) => {
  await loginViaUi(page);
  await openApplyTab(page);
  await expect(page.getByTestId('mg-issue')).toBeVisible();
});
