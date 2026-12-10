import { test, expect, type APIRequestContext } from '@playwright/test';
import { api, collectConsoleErrors, login, seed, type Api } from './helpers';

// Приёмка фичи «усилие рассуждения (effort) в ячейках тиров» (эпик a83873f7) целиком:
// контракт REST (специальность/персона/превью/чат), наследование ячейки, стык
// «превью ↔ Session.Effort», права участника общего проекта и вёрстка ячеек на 1280/360.
// Стенд — docs/operations/qa-stand.md; всё засеянное — с префиксом qa-te-, уборка в afterAll.

const P = 'qa-te-';

test.describe.configure({ mode: 'serial' });

let request: APIRequestContext;
let token: string;
let client: Api;
let seeded: ReturnType<typeof seed>;
const stamp = Date.now();
const createdPersonas: string[] = [];
const createdChats: string[] = [];
const createdUsers: string[] = [];
const createdProjects: string[] = [];
let origGlobal: any;
// Специальность-роль для проверок наследования
const ROLE = 'reviewer';

function authHeaders(t = token) { return { Authorization: `Bearer ${t}` }; }

async function getSettings() {
  return client.get<any>('/api/specialties/settings');
}

// Запись глобального слоя целиком: GET → правка записи роли → PUT. layer — из GET.
async function putRole(roleKey: string, patch: Record<string, unknown>) {
  const s = await getSettings();
  const global = s.global;
  const specialties = { ...(global.specialties ?? {}) };
  specialties[roleKey] = { ...(specialties[roleKey] ?? {}), ...patch };
  const layer = { specialties, defaultSpecialty: global.defaultSpecialty ?? null, presets: global.presets ?? [] };
  return client.put<any>('/api/specialties/settings/global', layer);
}

async function createPersona(body: Record<string, unknown>) {
  const p = await client.post<any>('/api/personas', body);
  createdPersonas.push(p.id);
  return p;
}

async function preview(query: string) {
  return client.get<any>(`/api/models/preview?${query}`);
}

async function createChat(personaId: string) {
  const s = await client.post<any>(`/api/personas/${personaId}/chats`, { mode: 'auto' });
  createdChats.push(s.id);
  return s;
}

test.beforeAll(async ({ playwright, baseURL }) => {
  request = await playwright.request.newContext({ baseURL });
  token = await login(request);
  client = api(request, token);
  seeded = seed(client);

  // Снимок настроек специальностей — восстановим в afterAll
  origGlobal = (await getSettings()).global;
});

test.afterAll(async () => {
  // Уборка в обратном порядке; сбой шага не мешает остальным
  for (const id of createdChats.reverse()) { try { await client.del(`/api/chats/${id}`); } catch { /* */ } }
  for (const id of createdPersonas.reverse()) { try { await client.del(`/api/personas/${id}`); } catch { /* */ } }
  for (const id of createdProjects.reverse()) { try { await client.del(`/api/projects/${id}`); } catch { /* */ } }
  for (const id of createdUsers.reverse()) { try { await client.del(`/api/users/${id}`); } catch { /* */ } }
  // Вернуть исходный слой настроек специальностей
  try {
    if (origGlobal) {
      await client.put('/api/specialties/settings/global', {
        specialties: origGlobal.specialties ?? {},
        defaultSpecialty: origGlobal.defaultSpecialty ?? null,
        presets: origGlobal.presets ?? [],
      });
    }
  } catch { /* */ }
  await seeded?.cleanup();
  await request?.dispose();
});

// ── 1. Специальность: ячейка усилия сохраняется, читается, сбрасывается ──────────────────

test('1. специальность: усилие ячеек сохраняется, нормализуется по регистру, сбрасывается', async () => {
  // Модель ячейке тоже задаём: без неё превью не покажет ответ (model=null)
  await putRole(ROLE, { tierStrong: 'sonnet', tierMedium: 'haiku', effortStrong: 'high', effortMedium: 'medium' });

  const s1 = await getSettings();
  const rec = s1.global.specialties[ROLE];
  expect(rec.effortStrong, 'усилие сильной ячейки сохранено').toBe('high');
  expect(rec.effortMedium, 'усилие средней ячейки сохранено').toBe('medium');
  expect(rec.effortWeak ?? null, 'слабая ячейка пуста как и была').toBeNull();

  // Регистр при записи нормализуется в нижний (контракт api.md)
  await putRole(ROLE, { effortStrong: 'HIGH' });
  const s2 = await getSettings();
  expect(s2.global.specialties[ROLE].effortStrong, 'HIGH хранится как high').toBe('high');

  // Незнакомое значение — 400, а не тихая запись
  const bad = await request.put('/api/specialties/settings/global', {
    headers: authHeaders(),
    data: {
      specialties: { [ROLE]: { ...s2.global.specialties[ROLE], effortStrong: 'turbo' } },
      defaultSpecialty: s2.global.defaultSpecialty ?? null,
      presets: s2.global.presets ?? [],
    },
  });
  expect(bad.status(), 'неизвестное усилие отвергается').toBe(400);

  // Сброс: пустая строка в whole-layer записи = «ячейка не задана»
  await putRole(ROLE, { effortStrong: '' });
  const s3 = await getSettings();
  expect(s3.global.specialties[ROLE].effortStrong ?? null, 'пустая строка сняла значение').toBeNull();

  // Вернуть рабочее состояние для следующих проверок
  await putRole(ROLE, { effortStrong: 'high' });
});

// ── 2. Персона: наследование, своё, сброс, фолбэк Persona.Effort ─────────────────────────

test('2. персона: наследует от специальности, «своё» переопределяет, сброс к наследованию', async () => {
  // Самодостаточный засев ячейки специальности
  await putRole(ROLE, { tierStrong: 'sonnet', effortStrong: 'high' });
  const persona = await createPersona({ name: `${P}inherit`, specialty: ROLE, scope: 'global' });

  // Пустая ячейка → усилие из ячейки специальности + модель от специальности
  const p1 = await preview(`personaId=${persona.id}&place=chat-persona`);
  expect(p1.effort, 'усилие унаследовано от специальности').toBe('high');
  expect(p1.effortSource, 'источник — ячейка специальности').toBe('specialty-cell');
  expect(p1.model, 'модель тоже от специальности').toBe('sonnet');

  // Своё усилие переопределяет
  await client.put(`/api/personas/${persona.id}`, { effortStrong: 'low' });
  const p2 = await preview(`personaId=${persona.id}&place=chat-persona`);
  expect(p2.effort, 'своё усилие ячейки сильнее специальности').toBe('low');
  expect(p2.effortSource, 'источник — ячейка персоны').toBe('persona-cell');

  // Сброс к наследованию
  await client.put(`/api/personas/${persona.id}`, { effortStrong: '' });
  const got = await client.get<any>(`/api/personas/${persona.id}`);
  expect(got.effortStrong ?? null, 'сброс записал null').toBeNull();
  const p3 = await preview(`personaId=${persona.id}&place=chat-persona`);
  expect(p3.effort, 'после сброса снова специальность').toBe('high');
  expect(p3.effortSource).toBe('specialty-cell');
});

test('2b. персона: пустая ячейка → «Усилие по умолчанию» (Persona.Effort), источник persona-effort', async () => {
  // Слабая ячейка специальности не задана — фолбэк на Persona.Effort
  const persona = await createPersona({ name: `${P}fallback`, specialty: ROLE, scope: 'global' });
  await client.put(`/api/personas/${persona.id}`, { effort: 'xhigh' });

  const p = await preview(`personaId=${persona.id}&place=chat-persona&tier=weak`);
  expect(p.effort, 'фолбэк — усилие по умолчанию персоны').toBe('xhigh');
  expect(p.effortSource, 'источник — persona-effort').toBe('persona-effort');
  expect(p.effortApplied, 'сервер уже привёл усилие к провайдеру').toBe('xhigh');
});

test('2c. персона: счётчик «своё · N из 3» считает ячейку по модели ИЛИ усилию', async () => {
  // Ячейка своя, если задана модель или усилие. Проверяем через модель формы:
  // модель strong + усилие medium = 2 своих ячейки.
  const persona = await createPersona({ name: `${P}count`, specialty: ROLE, scope: 'global' });
  await client.put(`/api/personas/${persona.id}`, { tierStrong: 'sonnet', effortMedium: 'max' });
  const got = await client.get<any>(`/api/personas/${persona.id}`);
  expect(got.tierStrong).toBe('sonnet');
  expect(got.effortMedium).toBe('max');
  expect(got.effortStrong ?? null).toBeNull();
  // Счётчик рисует фронт по ownTierCount({...}) — проверяется в UI-блоке ниже.
});

// ── 3. Стык «превью ↔ Session.Effort» ──────────────────────────────────────────────────

test('3. «Сейчас пойдёт» совпадает с усилием, записанным в новый чат персоны', async () => {
  const persona = await createPersona({ name: `${P}chat-pair`, specialty: ROLE, scope: 'global' });
  await client.put(`/api/personas/${persona.id}`, { effortStrong: 'max' });

  const p = await preview(`personaId=${persona.id}&place=chat-persona`);
  expect(p.effort).toBe('max');
  expect(p.effortSource).toBe('persona-cell');

  const chat = await createChat(persona.id);
  expect(chat.effort, 'Session.Effort = пара «модель · усилие» из превью').toBe('max');
  expect(chat.model, 'модель чата совпадает с превью').toBe(p.model);

  // Превью чата по sessionId показывает факт сессии (источник null)
  const bySession = await preview(`sessionId=${chat.id}`);
  expect(bySession.effort, 'превью чата = записанное усилие').toBe('max');
  expect(bySession.effortSource ?? null, 'факт сессии не имеет источника-ячейки').toBeNull();
});

test('3b. явное усилие чата сильнее ячейки, превью это показывает', async () => {
  const persona = await createPersona({ name: `${P}chat-explicit`, specialty: ROLE, scope: 'global' });
  await client.put(`/api/personas/${persona.id}`, { effortStrong: 'high' });
  const chat = await createChat(persona.id);
  expect(chat.effort).toBe('high');

  // Смена усилия уже созданного чата: превращается в факт сессии
  const upd = await client.put<any>(`/api/chats/${chat.id}`, { effort: 'low' });
  expect(upd.effort, 'явное усилие чата записано').toBe('low');

  const p = await preview(`sessionId=${chat.id}`);
  expect(p.effort, 'превью чата показывает усилие чата, а не ячейки').toBe('low');
  expect(p.effortSource ?? null, 'источник — не ячейка').toBeNull();
  expect(p.effortApplied).toBe('low');
});

test('3c. усилие нигде не задано — null, дефолт CLI, чат пишется без усилия', async () => {
  // Специальность без записей (analyst не трогали) и без Persona.Effort
  const persona = await createPersona({ name: `${P}none`, specialty: 'analyst', scope: 'global' });
  const p = await preview(`personaId=${persona.id}&place=chat-persona`);
  expect(p.effort ?? null, 'усилие не задано').toBeNull();
  expect(p.effortSource ?? null).toBeNull();
  const chat = await createChat(persona.id);
  expect(chat.effort ?? null, 'чат идёт без --effort').toBeNull();
});

// ── 4. Регрессии: существующие персоны и чаты ───────────────────────────────────────────

test('4. персона без настроек ведёт себя как раньше (поля усилия null, чат без усилия)', async () => {
  const legacy = (await client.get<any[]>('/api/personas')).find(p => p.name === 'Ассистент');
  expect(legacy, 'дефолтная персона стенда на месте').toBeTruthy();
  expect(legacy.effortStrong ?? null, 'новых полей нет — null').toBeNull();
  expect(legacy.effortMedium ?? null).toBeNull();
  expect(legacy.effortWeak ?? null).toBeNull();

  const chat = await createChat(legacy.id);
  expect(chat.effort ?? null, 'чат старой персоны без усилия').toBeNull();
});

// ── 5. Права участника общего проекта ───────────────────────────────────────────────────

test('6. участник общего проекта не меняет ячейку усилия владельца (403), владелец регистр принимает', async () => {
  // Общие проекты: рубильник включён в appsettings.Local стенда, флаг — у обоих пользователей
  await client.put('/api/feature-flags/shared-projects', { enabled: true });

  const uname = `${P}part${stamp}`;
  const created = await request.post('/api/users', {
    headers: authHeaders(),
    data: { username: uname, password: 'QaPass12345!', role: 'user' },
  });
  expect(created.ok(), 'участник заведён').toBeTruthy();
  const partId = (await created.json()).id as string;
  createdUsers.push(partId);

  const partLogin = await request.post('/api/auth/login', { data: { username: uname, password: 'QaPass12345!' } });
  expect(partLogin.ok()).toBeTruthy();
  const partToken = (await partLogin.json()).token as string;
  const partClient = api(request, partToken);
  await partClient.put('/api/feature-flags/shared-projects', { enabled: true });

  // Проект владельца и персона проекта (владелец — админ)
  const proj = await client.post<any>('/api/projects', {
    name: `${P}shared-${stamp}`, rootPath: `/tmp/${P}shared-${stamp}`, createDirectory: true,
  });
  createdProjects.push(proj.id);
  const addMember = await request.post(`/api/projects/${proj.id}/members`, {
    headers: authHeaders(),
    data: { username: uname, role: 'editor' },
  });
  expect(addMember.ok(), 'участник добавлен редактором').toBeTruthy();

  const persona = await createPersona({
    name: `${P}shared-persona`, specialty: ROLE, scope: 'project', projectId: proj.id,
  });

  // Участник пытается задать усилие — отказ «только владелец» (право ConfigurePersonas
  // в обычном общем проекте есть только у владельца — дверь атрибута)
  const denied = await request.put(`/api/personas/${persona.id}`, {
    headers: authHeaders(partToken),
    data: { effortStrong: 'high' },
  });
  expect(denied.status(), 'участнику усилие ячейки запрещено').toBe(403);

  // Дверь отказывает по РОЛИ, а не по значению поля: то же значение иным регистром
  // участнику тоже 403 (ложного/особого пути для «HIGH при high» у двери нет).
  // Сам гейт тела «HIGH при high — не смена» живьём через участника недостижим
  // (дверь раньше), его держит юнит-тест PersonaEffortCellsApiTests.
  const caseOnly = await request.put(`/api/personas/${persona.id}`, {
    headers: authHeaders(partToken),
    data: { effortStrong: 'HIGH' },
  });
  expect(caseOnly.status(), 'участник получает 403 и на то же значение в другом регистре').toBe(403);

  // Владелец задаёт значение и повторяет его иным регистром — обе записи приняты,
  // хранится нормализованное нижнее
  const ownerSet = await request.put(`/api/personas/${persona.id}`, {
    headers: authHeaders(),
    data: { effortStrong: 'high' },
  });
  expect(ownerSet.ok()).toBeTruthy();
  const ownerSame = await request.put(`/api/personas/${persona.id}`, {
    headers: authHeaders(),
    data: { effortStrong: 'HIGH' },
  });
  expect(ownerSame.status(), 'владельцу «HIGH» при «high» не даёт отказа').toBeLessThan(400);
  const after = await client.get<any>(`/api/personas/${persona.id}`);
  expect(after.effortStrong, 'значение нормализовано и осталось high').toBe('high');

  // Настоящая смена усилие участнику по-прежнему запрещена
  const denied2 = await request.put(`/api/personas/${persona.id}`, {
    headers: authHeaders(partToken),
    data: { effortStrong: 'low' },
  });
  expect(denied2.status()).toBe(403);
  const unchanged = await client.get<any>(`/api/personas/${persona.id}`);
  expect(unchanged.effortStrong, 'отказанная запись не изменила значение').toBe('high');
});

// ── 7. UI: форма персоны — усилие в ячейках и счётчик ─────────────────────────────────

async function openPersonaEdit(page: any, personaId: string) {
  await page.goto(`/#/personas/${personaId}`);
  const edit = page.locator('button[title="Редактировать"], button[title="Изменить"]').first();
  await edit.waitFor({ state: 'visible', timeout: 15000 });
  await edit.click();
  await page.getByTestId('models-group').waitFor({ state: 'visible', timeout: 15000 });
}

test('7. UI 1280: три EffortPicker в ячейках, счётчик «своё · N из 3», значение с сервера', async ({ page, context }) => {
  const errors = collectConsoleErrors(page);
  await context.addInitScript(tk => localStorage.setItem('cc_token', tk as string), token);
  await page.setViewportSize({ width: 1280, height: 900 });

  await putRole(ROLE, { tierMedium: 'haiku', effortStrong: 'high' });
  const persona = await createPersona({ name: `${P}ui-persona`, specialty: ROLE, scope: 'global' });
  await client.put(`/api/personas/${persona.id}`, { tierStrong: 'sonnet', effortMedium: 'high' });

  await openPersonaEdit(page, persona.id);

  const pickers = page.getByRole('button', { name: /Усилие для уровня/ });
  await expect(pickers, 'пикер усилия в каждой из трёх ячеек').toHaveCount(3);
  // Усилие средней ячейки — с сервера
  await expect(page.getByRole('button', { name: /Усилие для уровня «Средняя», выбрано: Высокий/ })).toBeVisible();
  // Счётчик считает ячейку по модели ИЛИ усилию: strong (модель) + medium (усилие) = 2
  await expect(page.getByText('своё · 2 из 3')).toBeVisible();
  // Габарит поля на десктопе — 32 (макет tier-effort-cell-v1)
  const deskBox = await page.getByRole('button', { name: /Усилие для уровня «Средняя»/ }).boundingBox();
  expect(deskBox && deskBox.height, 'триггер усилия на 1280 высотой 32').toBeGreaterThanOrEqual(31);
  expect(deskBox && deskBox.height).toBeLessThanOrEqual(33);
  // «Сейчас пойдёт» под средней ячейкой: пара и источник от ячейки персоны
  await expect(page.getByText(/усилие «Высокий» — усилие из ячейки персоны/).first())
    .toBeVisible({ timeout: 15000 });

  expect(errors, 'ошибок консоли нет').toEqual([]);
});

test('7b. UI 1280: смена усилия в меню и сохранение формы доходят до сервера', async ({ page, context }) => {
  await context.addInitScript(tk => localStorage.setItem('cc_token', tk as string), token);
  await page.setViewportSize({ width: 1280, height: 900 });

  const persona = await createPersona({ name: `${P}ui-save`, specialty: ROLE, scope: 'global' });
  await client.put(`/api/personas/${persona.id}`, { tierStrong: 'sonnet' });

  await openPersonaEdit(page, persona.id);
  const strong = page.getByRole('button', { name: /Усилие для уровня «Сильная»/ });
  await strong.click();
  await page.getByRole('button', { name: /^Максимум Самый долгий/ }).click();
  // Триггер показывает выбранное значение
  await expect(page.getByRole('button', { name: /Усилие для уровня «Сильная», выбрано: Максимум/ })).toBeVisible();
  await page.getByRole('button', { name: 'Сохранить', exact: true }).first().click();

  await expect.poll(async () => {
    const got = await client.get<any>(`/api/personas/${persona.id}`);
    return got.effortStrong;
  }, { timeout: 15000 }).toBe('max');
});

test('7c. UI 360: ячейка колонкой, триггер открывает шторку, горизонтального скролла нет', async ({ page, context }) => {
  const errors = collectConsoleErrors(page);
  await context.addInitScript(tk => localStorage.setItem('cc_token', tk as string), token);
  await page.setViewportSize({ width: 360, height: 780 });

  const persona = await createPersona({ name: `${P}ui-mobile`, specialty: ROLE, scope: 'global' });
  await client.put(`/api/personas/${persona.id}`, { tierStrong: 'sonnet', effortStrong: 'medium' });

  await openPersonaEdit(page, persona.id);
  await expect(page.getByRole('button', { name: /Усилие для уровня/ })).toHaveCount(3);

  // Габарит поля на мобиле — 44 (FIELD.heightMobile)
  const mobBox = await page.getByRole('button', { name: /Усилие для уровня «Сильная»/ }).boundingBox();
  expect(mobBox && mobBox.height, 'триггер усилия на 360 высотой 44').toBeGreaterThanOrEqual(43);

  // Триггер усилия на 360 открывает шторку (MobileSheet), а не выпадашку под триггером
  await page.getByRole('button', { name: /Усилие для уровня «Сильная»/ }).click();
  const sheetClose = page.getByRole('button', { name: 'Закрыть' });
  await expect(sheetClose, 'открылась шторка с крестиком').toBeVisible();
  await expect(page.getByRole('button', { name: /^Высокий Глубже разбор/ })).toBeVisible();
  await sheetClose.click();

  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow, 'на 360 нет горизонтального переполнения').toBeLessThanOrEqual(1);
  expect(errors, 'ошибок консоли нет').toEqual([]);
});

test('7d. UI 360: подстрока чипа «Модель» в обзоре персоны усечена многоточием и несёт title', async ({ page, context }) => {
  await context.addInitScript(tk => localStorage.setItem('cc_token', tk as string), token);
  await page.setViewportSize({ width: 360, height: 780 });

  const persona = await createPersona({ name: `${P}ui-chip`, specialty: ROLE, scope: 'global' });
  await client.put(`/api/personas/${persona.id}`, { effort: 'high' });

  await page.goto(`/#/personas/${persona.id}`);
  const chip = page.getByText('Модель', { exact: true }).first();
  await chip.waitFor({ state: 'visible', timeout: 15000 });
  // Соседний элемент чипа — значение и приглушённая подстрока; у всего чипа есть title
  const chipBox = chip.locator('xpath=..');
  const title = await chipBox.getAttribute('title');
  expect(title && title.length > 0, 'у чипа «Модель» есть title с полным текстом').toBeTruthy();
  // Пара «модель · усилие» и приглушённый источник усилия — в самом чипе
  const chipText = await chipBox.innerText();
  expect(chipText, 'в чипе пара «модель · «усилие»»').toContain('«');
  expect(chipText, 'в чипе подстрока источника усилия').toMatch(/усилие —/);
  // Приглушённая подстрока (источник усилия) рендерится и усекается стилем ellipsis
  const sub = chipBox.locator('span').filter({ hasText: /усилие —/ }).first();
  await expect(sub, 'подстрока источника усилия есть').toBeVisible();
  const css = await sub.evaluate(el => {
    const s = getComputedStyle(el as HTMLElement);
    return { textOverflow: s.textOverflow, whiteSpace: s.whiteSpace };
  });
  expect(css.textOverflow).toBe('ellipsis');
  expect(css.whiteSpace).toBe('nowrap');
});

// ── 8. UI: специальность — значение из API, сброс, тёмная тема ─────────────────────────

test('8. UI специальности: усилие ячейки видно из сохранённых настроек, «По умолчанию» сбрасывает', async ({ page, context }) => {
  await context.addInitScript(tk => localStorage.setItem('cc_token', tk as string), token);
  await page.setViewportSize({ width: 1280, height: 900 });
  await putRole(ROLE, { effortStrong: 'high' });

  await page.goto(`/#/specialties/${ROLE}/edit`);
  const strong = page.getByRole('button', { name: /Усилие для уровня «Сильная»/ });
  await strong.waitFor({ state: 'visible', timeout: 15000 });
  await expect(strong).toContainText('Высокий');

  // Перезагрузка — значение на месте (сохранено, а не только в стейте)
  await page.reload();
  await expect(page.getByRole('button', { name: /Усилие для уровня «Сильная»/ })).toContainText('Высокий');

  // Сброс через UI: стартовая опция «По умолчанию» + «Сохранить»
  await page.getByRole('button', { name: /Усилие для уровня «Сильная»/ }).click();
  await page.getByRole('button', { name: /^По умолчанию Как решит/ }).click();
  await page.getByRole('button', { name: 'Сохранить', exact: true }).first().click();
  await expect.poll(async () => (await getSettings()).global.specialties[ROLE]?.effortStrong ?? null, { timeout: 15000 }).toBeNull();

  // Вернуть рабочее значение
  await putRole(ROLE, { effortStrong: 'high' });
});

test('8b. UI 360: специальность — шторка усилия, светлая и тёмная темы без переполнения', async ({ page, context }) => {
  await context.addInitScript(tk => localStorage.setItem('cc_token', tk as string), token);
  await page.setViewportSize({ width: 360, height: 780 });
  // Самодостаточный засев: средняя ячейка специальности задана (не зависим от порядка тестов)
  await putRole(ROLE, { effortMedium: 'medium' });

  for (const scheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    await page.goto(`/#/specialties/${ROLE}/edit`);
    const trigger = page.getByRole('button', { name: /Усилие для уровня «Средняя»/ });
    await trigger.waitFor({ state: 'visible', timeout: 15000 });
    await expect(trigger).toContainText('Средний');
    const box = await trigger.boundingBox();
    expect(box && box.height, `триггер усилия на 360 (${scheme}) высотой 44`).toBeGreaterThanOrEqual(43);
    const theme = await page.evaluate(() => document.documentElement.dataset.theme);
    expect(theme, `тема ${scheme} применена`).toBe(scheme);

    await trigger.click();
    await expect(page.getByRole('button', { name: 'Закрыть' }), `шторка в теме ${scheme}`).toBeVisible();
    await page.getByRole('button', { name: 'Закрыть' }).click();

    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(overflow, `нет переполнения на 360 (${scheme})`).toBeLessThanOrEqual(1);
  }
});

test('7e. UI: персона с одним своим усилием (модели нет) открывается в «Своё» и показывает счётчик', async ({ page, context }) => {
  await context.addInitScript(tk => localStorage.setItem('cc_token', tk as string), token);
  await page.setViewportSize({ width: 1280, height: 900 });

  const persona = await createPersona({ name: `${P}ui-effonly`, specialty: ROLE, scope: 'global' });
  await client.put(`/api/personas/${persona.id}`, { effortStrong: 'high' });

  await openPersonaEdit(page, persona.id);
  // Диагностика фактического состояния формы (для шагов воспроизведения дефекта)
  console.log('[7e] models-group:', (await page.getByTestId('models-group').innerText()).replace(/\n+/g, ' | '));
  // Ячейка своя по усилию: пикер виден и несёт значение, счётчик — «1 из 3»
  await expect(page.getByRole('button', { name: /Усилие для уровня «Сильная», выбрано: Высокий/ })).toBeVisible();
  await expect(page.getByText('своё · 1 из 3')).toBeVisible();
});
