import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { collectConsoleErrors, login, api as apiOf } from './helpers';

// Точечный замер c3 шага 2F: поле «Требования» в настройках этапов interview и cut
// (360/1280 × светлая/тёмная). Только измерение; критерий — кнопки ≥40×40 CSS px,
// scrollWidth − clientWidth ≤ 0.
//
// Путь: маршрут #/specialties с 12.12.2026 ведёт в новую студию специальностей, входа
// «Процессы фичи» там больше нет (панель осталась в legacy-странице и в «Команде» проекта).
// Редактор шаблонов в текущей сборке открывается из настроек проекта: #/projects → строка
// проекта → «Настройки/Редактировать» → секция «Процессы» → шаблон проекта → этап.
// Шаблон проекта — копия «Полного цикла» (interview и cut на месте), создаётся через API.
//
// Каждая комбинация — свой файл замера: после падения Playwright перезапускает воркер
// и обнуляет модульное состояние, а файл переживает.

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const OUT_DIR = resolve(ROOT, '.cc-attachments/c3-requirements');
const BASE = process.env.PLAYWRIGHT_BASE_URL || 'http://localhost:5000';

let request: APIRequestContext;
let client: ReturnType<typeof apiOf>;
let token: string;

test.beforeAll(async ({ playwright, baseURL }) => {
  request = await playwright.request.newContext({ baseURL });
  token = await login(request);
  client = apiOf(request, token);
  mkdirSync(OUT_DIR, { recursive: true });
});

test.afterAll(async () => {
  await request?.dispose();
});

interface Setup { projectId: string; projectName: string; tplName: string; tplId: string; rootPath: string }

async function setupProject(): Promise<Setup> {
  const stamp = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
  const projectName = `qa-c3-${stamp}`;
  const rootPath = `${tmpdir()}/qa-c3-${stamp}`;
  const project = await client.post<{ id: string }>('/api/projects',
    { name: projectName, rootPath, createDirectory: true });

  // Копия встроенного «Полного цикла» в проект: у него этапы interview и cut стоят в
  // допустимом порядке (у blankTemplate interview последний — сервер такой шаблон отвергает).
  const entries = await client.get<Array<{ scope: string; template: { builtInKey?: string | null; stages: unknown[] } }>>(
    '/api/workflow-templates');
  const full = entries.find(e => e.template.builtInKey === 'full-cycle')?.template;
  expect(full, 'встроенный «Полный цикл» есть').toBeTruthy();
  const tplName = `qa-c3-tpl-${stamp}`;
  const created = await client.post<{ id: string }>(
    `/api/workflow-templates?projectId=${project.id}`,
    { id: '', name: tplName, description: '', version: 0, expectedVersion: 0, stages: full!.stages });
  return { projectId: project.id, projectName, tplName, tplId: created.id, rootPath };
}

async function teardownProject(s: Setup): Promise<void> {
  try { await client.del(`/api/workflow-templates/${s.tplId}?projectId=${s.projectId}`); } catch { /* best-effort */ }
  try { await client.del(`/api/projects/${s.projectId}`); } catch { /* best-effort */ }
  try { rmSync(s.rootPath, { recursive: true, force: true }); } catch { /* best-effort */ }
}

const r1 = (n: number) => Math.round(n * 10) / 10;

async function openProjectProcesses(page: Page, s: Setup): Promise<void> {
  const title = page.getByText(s.projectName, { exact: true }).first();
  await title.waitFor({ timeout: 20000 });
  const row = title.locator('xpath=ancestor::div[contains(@style,"cursor: pointer")][1]');
  await row.getByLabel('Действия').first().click({ timeout: 15000 });
  // На мобиле пункт — «Настройки», на десктопе — «Редактировать».
  await page.getByText(/^(Настройки|Редактировать)$/).first().click({ timeout: 10000 });
  await page.waitForTimeout(1600);
  await page.getByText('Процессы', { exact: true }).first().click({ timeout: 15000 });
  await page.waitForTimeout(1200);
  await page.getByRole('button', { name: new RegExp(s.tplName) }).first().click({ timeout: 20000 });
  await page.waitForTimeout(1200);
}

async function measureCombo(page: Page, s: Setup): Promise<Array<Record<string, unknown>>> {
  const out: Array<Record<string, unknown>> = [];
  await openProjectProcesses(page, s);

  for (const stage of [{ role: 'interview', label: 'Интервью' }, { role: 'cut', label: 'Разрез' }] as const) {
    await page.locator(`[aria-label="Этап «${stage.label}»"]`).first().click({ timeout: 15000 });
    const drawer = page.locator('[data-stage-settings]').first();
    await expect(drawer, `шторка этапа ${stage.role}`).toBeVisible({ timeout: 10000 });

    const label = drawer.locator('label', { hasText: 'Требования' }).first();
    await expect(label, `поле «Требования» у ${stage.role}`).toBeVisible({ timeout: 10000 });
    const field = label.locator('xpath=..');
    await field.scrollIntoViewIfNeeded();

    const btnAuto = field.getByRole('button', { name: 'По ситуации', exact: true });
    const btnList = field.getByRole('button', { name: 'Запросить список', exact: true });
    await expect(btnAuto, 'кнопка «По ситуации»').toBeVisible();
    await expect(btnList, 'кнопка «Запросить список»').toBeVisible();
    const boxAuto = await btnAuto.boundingBox();
    const boxList = await btnList.boundingBox();
    // Дорожка сегментов — первый div внутри обёртки поля (после label, до подсказки).
    const track = field.locator('div').first();

    out.push({
      stage: stage.role,
      auto: boxAuto ? { w: r1(boxAuto.width), h: r1(boxAuto.height) } : null,
      list: boxList ? { w: r1(boxList.width), h: r1(boxList.height) } : null,
      fieldOverflow: await field.evaluate(el => el.scrollWidth - el.clientWidth),
      trackOverflow: await track.evaluate(el => el.scrollWidth - el.clientWidth),
    });

    // Esc закрыл бы всё модальное окно редактора — шторку закрываем её же кнопкой:
    // на мобиле «Назад к этапам», на десктопе «Закрыть настройку этапа».
    await page.getByLabel(/Назад к этапам|Закрыть настройку этапа/).first().click({ timeout: 10000 });
    await expect(drawer).toHaveCount(0, { timeout: 10000 });
    await page.waitForTimeout(400);
  }
  return out;
}

const COMBOS = [
  { width: 360, theme: 'light' as const },
  { width: 360, theme: 'dark' as const },
  { width: 1280, theme: 'light' as const },
  { width: 1280, theme: 'dark' as const },
];

const outFile = (width: number, theme: string) => resolve(OUT_DIR, `c3-${width}-${theme}.json`);

for (const combo of COMBOS) {
  test(`замер «Требования»: ${combo.width} ${combo.theme}`, async ({ browser }) => {
    const s = await setupProject();
    const context = await browser.newContext({ viewport: { width: combo.width, height: 900 } });
    const page = await context.newPage();
    const errors = collectConsoleErrors(page);
    const rows: Array<Record<string, unknown>> = [];
    try {
      await context.addInitScript(({ tk, th }) => {
        localStorage.setItem('cc_token', tk as string);
        localStorage.setItem('theme-mode', th as string);
      }, { tk: token, th: combo.theme });

      // Загрузка с ретраями: в песочнице случается ERR_NETWORK_CHANGED, это не продукт.
      let loaded = false;
      for (let i = 0; i < 3 && !loaded; i++) {
        try {
          await page.goto(`${BASE}/#/projects`, { waitUntil: 'domcontentloaded' });
          await expect(page.locator('#root')).not.toBeEmpty();
          loaded = true;
        } catch {
          await page.waitForTimeout(1000);
        }
      }
      expect(loaded, `${combo.width}: приложение загрузилось`).toBeTruthy();
      await expect.poll(() => page.evaluate(() => document.documentElement.dataset.theme))
        .toBe(combo.theme);
      await page.waitForTimeout(1200);

      rows.push(...await measureCombo(page, s));
    } finally {
      writeFileSync(outFile(combo.width, combo.theme), JSON.stringify({
        viewport: combo.width, theme: combo.theme, rows, consoleErrors: errors,
      }, null, 2), 'utf8');
      await context.close();
      await teardownProject(s);
    }
    expect(rows.length, `${combo.width}/${combo.theme}: замерены оба этапа`).toBe(2);
  });
}

// Отчёт по всем файлам и мягкая проверка c3: отклонения печатаются, попадают в артефакт,
// но не отменяют уже снятые числа.
test('сводка c3: 8 строк, отклонения от 40×40 и переполнения', async () => {
  const rows: Array<Record<string, unknown> & { viewport: number; theme: string; stage: string;
    auto: { w: number; h: number } | null; list: { w: number; h: number } | null;
    fieldOverflow: number; trackOverflow: number }> = [];
  const errors: string[] = [];
  for (const combo of COMBOS) {
    try {
      const d = JSON.parse(readFileSync(outFile(combo.width, combo.theme), 'utf8'));
      for (const row of d.rows ?? []) rows.push({ viewport: combo.width, theme: combo.theme, ...row });
      errors.push(...(d.consoleErrors ?? []));
    } catch { /* файла нет — комбинация не снялась */ }
  }
  // eslint-disable-next-line no-console
  console.log('ЗАМЕР c3:', JSON.stringify(rows));
  // eslint-disable-next-line no-console
  console.log('КОНСОЛЬ c3:', JSON.stringify(errors));
  expect(rows.length, 'сняты все 8 комбинаций (2 этапа × 2 ширины × 2 темы)').toBe(8);

  const deviations: string[] = [];
  for (const row of rows) {
    for (const [key, name] of [['auto', 'По ситуации'], ['list', 'Запросить список']] as const) {
      const b = row[key];
      const where = `${row.viewport}/${row.theme}/${row.stage}`;
      if (!b) deviations.push(`${where}: кнопка «${name}» не измерена`);
      else if (b.w < 40 || b.h < 40) deviations.push(`${where}: «${name}» ${b.w}×${b.h} < 40×40`);
    }
    if (row.fieldOverflow > 0) deviations.push(`${row.viewport}/${row.theme}/${row.stage}: поле переполнено на ${row.fieldOverflow}`);
    if (row.trackOverflow > 0) deviations.push(`${row.viewport}/${row.theme}/${row.stage}: дорожка переполнена на ${row.trackOverflow}`);
  }
  // eslint-disable-next-line no-console
  console.log('ОТКЛОНЕНИЯ c3:', JSON.stringify(deviations));
  expect.soft(deviations, `отклонения c3 (полный замер — ${OUT_DIR})`).toEqual([]);
});
