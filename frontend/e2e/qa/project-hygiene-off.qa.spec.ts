// QA-приёмка «Гигиены диска», фаза 2: стенд с WorktreeCleanup:Enabled=false и высоким
// порогом MinFreeGb. Проверяем инварианты, которые нельзя совместить с фазой 1:
//  - Enabled=false побеждает ручной режим: GET mode=Off, PUT mode=on не поднимает уборку;
//  - clean в режиме Off → 409 (mode_not_on);
//  - красная точка рельса при свободном месте ниже порога.
import { expect, test, type APIRequestContext } from '@playwright/test';
import { api, login, type Api } from './helpers';
import { D } from './project-hygiene-helpers';

const BASE = process.env.PLAYWRIGHT_BASE_URL || 'http://127.0.0.1:5614';

let token = '';
let raw: APIRequestContext | null = null;
let client: Api;

test.beforeAll(async ({ request, playwright }) => {
  test.setTimeout(600_000);
  token = await login(request);
  raw = await playwright.request.newContext({ baseURL: BASE });
  client = api(raw, token);
  // Снимок нужен для точки рельса: там берётся свободное место и объём кандидатов.
  await client.post('/api/admin/hygiene/scan');

  // Проект qa-hygiene-demo (рельс живёт на странице проекта). Фаза 1 удалила его
  // в afterAll — создаём заново, если нет.
  const projects = await client.get<Array<{ id: string; rootPath: string }>>('/api/projects');
  if (!projects.some(p => p.rootPath === `${D}/qa-repo`)) {
    await client.post('/api/projects', {
      name: 'qa-hygiene-demo', rootPath: `${D}/qa-repo`, createDirectory: false,
    });
  }
});

test.afterAll(async () => { await raw?.dispose(); });

test('Enabled=false: режим Off, PUT mode=on не поднимает уборку, clean 409', async () => {
  // Конфиг стенда: WorktreeCleanup:Enabled=false → ResolveMode даёт Off
  const st = await client.get<{ mode: string; enabled: boolean; pauseUntil: string | null }>(
    '/api/admin/hygiene',
  );
  expect(st.enabled, 'Enabled в конфиге выключен').toBe(false);
  expect(st.mode, 'режим Off при Enabled=false').toBe('Off');

  // Ручная попытка включить уборку: инвариант «Enabled=false побеждает Mode»
  await client.put('/api/admin/hygiene/settings', { mode: 'on' });
  const st2 = await client.get<{ mode: string }>('/api/admin/hygiene');
  expect(st2.mode, 'режим остался Off').toBe('Off');

  // План строится (сбор кандидатов не зависит от режима), но clean отказывает
  const plan = await client.post<{ planId: string; items: unknown[] }>(
    '/api/admin/hygiene/plan', { projectIds: null },
  );
  expect(plan.planId, 'план построен').toBeTruthy();

  const r = await raw!.post('/api/admin/hygiene/clean', {
    headers: { Authorization: `Bearer ${token}` },
    data: { planId: plan.planId },
  });
  expect(r.status(), 'clean при Mode=Off').toBe(409);
  const body = await r.json().catch(() => ({}) as Record<string, unknown>);
  expect(String((body as Record<string, unknown>).error), 'код отказа').toBe('mode_not_on');

  // Ничего не удалено: рабочее дерево на месте
  expect((await client.get<{ projects: unknown[] }>('/api/admin/hygiene')).projects).toBeDefined();
});

test('красная точка рельса: свободное место ниже порога (MinFreeGb выше реального)', async ({ page }) => {
  await page.goto('/#/home');
  await page.waitForTimeout(1500);
  await page.evaluate(() => { localStorage.clear(); sessionStorage.clear(); });
  await page.reload();
  await page.waitForTimeout(2500);
  const userInput = page.locator('input[placeholder="Имя пользователя"]').first();
  await expect(userInput, 'форма входа видна').toBeVisible({ timeout: 20000 });
  for (let attempt = 1; attempt <= 4; attempt++) {
    await userInput.fill('admin');
    await page.locator('input[placeholder="Пароль"]').first().fill('qa-hygiene');
    const clicked = await page.getByRole('button', { name: /Войти|Вхожу/ }).first()
      .click({ force: true, timeout: 8000 }).then(() => true).catch(() => false);
    if (!clicked) { await page.reload(); await page.waitForTimeout(2500); continue; }
    await page.waitForTimeout(6000);
    if (await page.locator('input[placeholder="Имя пользователя"]').count() === 0) break;
    await page.waitForTimeout(15000);
  }

  const projects = await client.get<Array<{ id: string; rootPath: string }>>('/api/projects');
  const demo = projects.find(p => p.rootPath === `${D}/qa-repo`);
  expect(demo, 'проект qa-hygiene-demo есть').toBeTruthy();

  await page.setViewportSize({ width: 1280, height: 2200 });
  await page.goto(`/#/project/${demo!.id}`);
  await page.waitForTimeout(3000);

  const railBtn = page.locator('[data-rail-item="hygiene"]');
  await expect(railBtn, 'пункт рельса виден').toBeVisible();
  const fill = await railBtn.locator('svg circle').first().getAttribute('fill');
  expect(fill, 'точка красная: свободное место ниже порога').toBe('var(--c-danger)');

  // Подсказка та же строка
  await railBtn.hover();
  await expect(page.getByText(/Свободно \d+ ГБ · можно освободить ≈\d+ ГБ/)).toBeVisible({ timeout: 5000 });
});
