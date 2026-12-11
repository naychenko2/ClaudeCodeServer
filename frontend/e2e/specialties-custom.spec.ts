import { test, expect, type APIRequestContext, type Page } from '@playwright/test';

// F2b: админ-форма специальности-данных против живого стенда.
// Сценарий целиком: админ создаёт специальность в UI → она появляется в пикере
// формы персоны и сохраняется у персоны → удаление занятой записи блокируется
// 409 с числом персон → после смены специальности персоны удаление проходит.
//
// Требуется стенд с админом (E2E_USER/E2E_PASS, по умолчанию admin/12345) и
// собранным фронтом (стенд :5000 раздаёт dist последней сборки).

const USER = process.env.E2E_USER || 'admin';
const PASS = process.env.E2E_PASS || '12345';

type Created = { key: string; label: string; personaId: string };

let token = '';

async function login(request: APIRequestContext): Promise<string> {
  const r = await request.post('/api/auth/login', { data: { username: USER, password: PASS } });
  expect(r.ok(), 'логин должен пройти').toBeTruthy();
  return (await r.json()).token as string;
}

const auth = () => ({ Authorization: `Bearer ${token}` });
const userIdOf = (tk: string) =>
  JSON.parse(Buffer.from(tk.split('.')[1], 'base64url').toString('utf8')).sub as string;

async function openAs(page: Page, hash: string): Promise<void> {
  await page.goto(`/${hash}`);
  await page.locator('body').waitFor({ state: 'visible' });
}

test.describe.configure({ mode: 'serial' });

test('создание специальности в UI видно в пикере персоны, удаление занятой — 409', async ({ page, context, playwright, baseURL }) => {
  const request = await playwright.request.newContext({ baseURL });
  token = await login(request);
  const userId = userIdOf(token);

  const stamp = Date.now();
  const key = `e2eCustom${stamp}`;
  const label = `E2E своя специальность ${stamp}`;
  const personaName = `E2E персона ${stamp}`;
  const created: Partial<Created> = { key, label };

  await context.addInitScript(({ tk, uid }) => {
    localStorage.setItem('cc_token', tk);
    localStorage.setItem('cc_user_id', uid);
  }, { tk: token, uid: userId });

  try {
    // === 1. Создание через админ-форму ===
    await openAs(page, '#/specialties/new');
    await expect(page.getByLabel('Ключ специальности')).toBeVisible({ timeout: 30_000 });
    await page.getByLabel('Ключ специальности').fill(key);
    await page.getByLabel('Название специальности').fill(label);
    await page.getByLabel('Чем занимается специальность').fill('Проверка админ-формы специальности-данных.');

    const createResp = page.waitForResponse(r =>
      r.url().includes('/api/specialties/custom/') && r.request().method() === 'POST');
    await page.getByRole('button', { name: 'Создать специальность' }).click();
    const createdResp = await createResp;
    expect(createdResp.ok(), `создание специальности: ${createdResp.status()} ${await createdResp.text()}`).toBeTruthy();

    // Список перечитывает каталог — новая запись видна с пометкой «своя»
    const customList = page.getByTestId('specialty-custom-list');
    await expect(customList.getByText(label, { exact: false }).first()).toBeVisible({ timeout: 15_000 });

    // === 2. Персона: специальность есть в пикере и сохраняется ===
    const personaResp = await request.post('/api/personas', {
      headers: auth(),
      data: { name: personaName, specialty: 'none' },
    });
    expect(personaResp.ok(), `персона создаётся: ${personaResp.status()}`).toBeTruthy();
    const persona = await personaResp.json() as { id: string };
    created.personaId = persona.id;

    await openAs(page, `#/personas/${persona.id}`);
    await expect(page.getByTitle('Редактировать').first()).toBeVisible({ timeout: 30_000 });
    await page.getByTitle('Редактировать').first().click();

    const specialtySelect = page.locator('select[aria-label="Специальность"]');
    await expect(specialtySelect).toBeVisible({ timeout: 15_000 });
    await expect(specialtySelect.locator(`option[value="${key}"]`)).toHaveCount(1);

    await specialtySelect.selectOption(key);
    const putResp = page.waitForResponse(r =>
      /\/api\/personas\/[^/]+$/.test(new URL(r.url()).pathname) && r.request().method() === 'PUT');
    await page.getByTestId('persona-form-footer').getByRole('button', { name: 'Сохранить' }).click();
    expect((await putResp).ok(), 'сохранение персоны').toBeTruthy();

    const saved = await (await request.get(`/api/personas/${persona.id}`, { headers: auth() })).json() as
      { specialtyKey?: string | null; specialty?: string | null };
    expect(saved.specialtyKey ?? saved.specialty, 'у персоны сохранён ключ записи реестра').toBe(key);

    // === 3. Удаление занятой записи: 409 с числом персон ===
    await openAs(page, '#/specialties');
    await expect(customList.getByText(label, { exact: false }).first()).toBeVisible({ timeout: 20_000 });
    await page.getByRole('button', { name: 'Удалить специальность' }).last().click();
    await page.getByRole('button', { name: 'Удалить', exact: true }).click();

    await expect(page.getByText('Нельзя удалить специальность')).toBeVisible({ timeout: 15_000 });
    await expect(page.getByText(/использует 1 персона/)).toBeVisible();
    await page.getByRole('button', { name: 'Понятно' }).click();

    // === 4. После смены специальности персоны запись удаляется ===
    const clearResp = await request.put(`/api/personas/${persona.id}`, {
      headers: auth(),
      data: { specialty: 'none' },
    });
    expect(clearResp.ok(), 'смена специальности персоны на «не задана»').toBeTruthy();

    await page.reload();
    await expect(customList.getByText(label, { exact: false }).first()).toBeVisible({ timeout: 20_000 });
    await page.getByRole('button', { name: 'Удалить специальность' }).last().click();
    await page.getByRole('button', { name: 'Удалить', exact: true }).click();
    await expect(page.getByText('Нельзя удалить специальность')).toHaveCount(0);
    await expect(customList.getByText(label, { exact: false })).toHaveCount(0, { timeout: 15_000 });
  } finally {
    // Уборка: занятую запись не удалить, пока жива персона, — сначала персона
    try {
      if (created.personaId) await request.delete(`/api/personas/${created.personaId}`, { headers: auth() });
      await request.delete(`/api/specialties/custom/${key}`, { headers: auth() });
    } catch { /* уборка best-effort */ }
    await request.dispose();
  }
});
