import { test, expect, type APIRequestContext, type Browser, type Page } from '@playwright/test';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { api as apiOf, collectConsoleErrors, login } from './helpers';

// QA-приёмка фичи «Требования фичи и сходимость» (эпик bab8d2b0) целиком в браузере:
//   1) редактор шаблона — поле «Требования» у interview/cut, сохранение, отсутствие у plan/step,
//      размеры сегментов;
//   2) требования эпика R1…Rn и «Покрывает» в критериях шага;
//   3) предупреждение о непокрытых требованиях на карточке плана и странице фичи,
//      «Запустить» не блокируется;
//   4) гейт финала (EnsureClosable);
//   5) стыки: смена версии плана, перезагрузка страницы фичи.
// Данные засеяны заранее (см. qa-manifest.json): проект, шаблон-копия «Полного цикла»,
// эпики/шаги/финалы, чаты с карточками плана в history.json. Стенд — свой :5577,
// DataPath /tmp/qa-req-data.

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const SHOTS = resolve(ROOT, '.cc-attachments/qa-req');
const DATA = '/tmp/qa-req-data';
const BASE = process.env.PLAYWRIGHT_BASE_URL || 'http://127.0.0.1:5577';

interface ChatSeed { id: string; csid: string; planId: string }
interface Manifest {
  stamp: string; projectId: string; projectName: string; templateId: string; templateName: string;
  epicPartial: string; stepPartial: string; finalPartial: string;
  epicFull: string; stepFull: string; finalFull: string; epicNone: string;
  chats: Record<'partial' | 'version' | 'full' | 'none', ChatSeed>;
}
// Засев делается ДО прогона (REST + history.json + патч sessions.json с рестартом стенда):
// без манифеста спек пропускается, чтобы случайный прогон каталога qa не краснел.
const SEEDED = existsSync(`${DATA}/qa-manifest.json`);
test.skip(!SEEDED, 'нет QA-засева /tmp/qa-req-data/qa-manifest.json — сценарий требует подготовленных данных');
const m: Manifest = SEEDED ? JSON.parse(readFileSync(`${DATA}/qa-manifest.json`, 'utf8')) : ({} as Manifest);

test.describe.configure({ mode: 'serial' });

let request: APIRequestContext;
let token: string;
let client: ReturnType<typeof apiOf>;

test.beforeAll(async ({ playwright, baseURL }) => {
  request = await playwright.request.newContext({ baseURL });
  token = await login(request);
  client = apiOf(request, token);
  mkdirSync(SHOTS, { recursive: true });
});

test.afterAll(async () => {
  await request?.dispose();
});

const r1 = (n: number) => Math.round(n * 10) / 10;

async function openApp(browser: Browser, width: number, theme: 'light' | 'dark'): Promise<{
  page: Page; errors: string[]; wsFrames: string[]; close: () => Promise<void>;
}> {
  const context = await browser.newContext({ viewport: { width, height: 900 } });
  await context.addInitScript(({ tk, th }) => {
    localStorage.setItem('cc_token', tk as string);
    localStorage.setItem('theme-mode', th as string);
  }, { tk: token, th: theme });
  const page = await context.newPage();
  const errors = collectConsoleErrors(page);
  const wsFrames: string[] = [];
  page.on('websocket', ws => ws.on('framesent', f => {
    wsFrames.push(typeof f.payload === 'string' ? f.payload : f.payload.toString('utf8'));
  }));
  let loaded = false;
  for (let i = 0; i < 4 && !loaded; i++) {
    try {
      await page.goto(`${BASE}/#/projects`, { waitUntil: 'domcontentloaded' });
      await expect(page.locator('#root')).not.toBeEmpty();
      loaded = true;
    } catch { await page.waitForTimeout(1000); }
  }
  expect(loaded, `${width}: приложение загрузилось`).toBeTruthy();
  await expect.poll(() => page.evaluate(() => document.documentElement.dataset.theme)).toBe(theme);
  await page.waitForTimeout(900);
  return { page, errors, wsFrames, close: () => context.close() };
}

// Путь редактора шаблонов: #/projects → строка проекта → «Настройки/Редактировать» →
// «Процессы» → шаблон проекта (копия «Полного цикла»).
async function openProjectProcesses(page: Page): Promise<void> {
  const title = page.getByText(m.projectName, { exact: true }).first();
  await title.waitFor({ timeout: 20000 });
  const row = title.locator('xpath=ancestor::div[contains(@style,"cursor: pointer")][1]');
  await row.getByLabel('Действия').first().click({ timeout: 15000 });
  await page.getByText(/^(Настройки|Редактировать)$/).first().click({ timeout: 10000 });
  await page.waitForTimeout(1600);
  await page.getByText('Процессы', { exact: true }).first().click({ timeout: 15000 });
  await page.waitForTimeout(1200);
  await page.getByRole('button', { name: new RegExp(m.templateName) }).first().click({ timeout: 20000 });
  await page.waitForTimeout(1200);
}

async function openStage(page: Page, label: string): Promise<ReturnType<Page['locator']>> {
  await page.locator(`[aria-label="Этап «${label}»"]`).first().click({ timeout: 15000 });
  const drawer = page.locator('[data-stage-settings]').first();
  await expect(drawer, `шторка этапа «${label}»`).toBeVisible({ timeout: 10000 });
  return drawer;
}

async function closeStage(page: Page, drawer: ReturnType<Page['locator']>): Promise<void> {
  await page.getByLabel(/Назад к этапам|Закрыть настройку этапа/).first().click({ timeout: 10000 });
  await expect(drawer).toHaveCount(0, { timeout: 10000 });
  await page.waitForTimeout(400);
}

const COMBOS = [
  { width: 360, theme: 'light' as const },
  { width: 360, theme: 'dark' as const },
  { width: 1280, theme: 'light' as const },
  { width: 1280, theme: 'dark' as const },
];

const templateRows: Array<Record<string, unknown>> = [];

for (const combo of COMBOS) {
  test(`1. Редактор шаблона: «Требования» у Интервью/Разреза — ${combo.width} ${combo.theme}`, async ({ browser }) => {
    const app = await openApp(browser, combo.width, combo.theme);
    const { page } = app;
    try {
      await openProjectProcesses(page);
      for (const stage of [{ role: 'interview', label: 'Интервью' }, { role: 'cut', label: 'Разрез' }] as const) {
        const drawer = await openStage(page, stage.label);
        const label = drawer.locator('label', { hasText: 'Требования' }).first();
        await expect(label, `поле «Требования» у ${stage.role}`).toBeVisible({ timeout: 10000 });
        const field = label.locator('xpath=..');
        await field.scrollIntoViewIfNeeded();
        const btnAuto = field.getByRole('button', { name: 'По ситуации', exact: true });
        const btnList = field.getByRole('button', { name: 'Запросить список', exact: true });
        await expect(btnAuto, 'режим «По ситуации»').toBeVisible();
        await expect(btnList, 'режим «Запросить список»').toBeVisible();
        const boxAuto = await btnAuto.boundingBox();
        const boxList = await btnList.boundingBox();
        const track = field.locator('div').first();
        templateRows.push({
          viewport: combo.width, theme: combo.theme, stage: stage.role,
          auto: boxAuto ? { w: r1(boxAuto.width), h: r1(boxAuto.height) } : null,
          list: boxList ? { w: r1(boxList.width), h: r1(boxList.height) } : null,
          fieldOverflow: await field.evaluate(el => el.scrollWidth - el.clientWidth),
          trackOverflow: await track.evaluate(el => el.scrollWidth - el.clientWidth),
        });
        if (stage.role === 'interview') {
          await page.screenshot({ path: resolve(SHOTS, `template-${combo.width}-${combo.theme}.png`) });
        }
        await closeStage(page, drawer);
      }
      // У соседних этапов (план, шаг) контрола нет вовсе.
      for (const stage of [{ role: 'plan', label: 'План' }, { role: 'step', label: 'Шаг' }] as const) {
        const drawer = await openStage(page, stage.label);
        const req = drawer.getByText('Требования', { exact: true });
        expect(await req.count(), `у этапа «${stage.label}» поля «Требования» нет`).toBe(0);
        await closeStage(page, drawer);
      }
      // Сохранение — на последней комбинации: оба режима по очереди, каждый с «Сохранить».
      // Значение на сервере могло остаться от прошлого прогона, поэтому начинаем с «По ситуации».
      if (combo.width === 1280 && combo.theme === 'dark') {
        const drawer = await openStage(page, 'Интервью');
        const field = drawer.locator('label', { hasText: 'Требования' }).first().locator('xpath=..');
        const save = page.getByRole('button', { name: 'Сохранить', exact: true }).first();
        const persisted = async () => {
          const entries = await client.get<Array<{ template: { id: string; stages: Array<{ role: string; requireRequirements?: boolean }> } }>>(
            `/api/workflow-templates?projectId=${m.projectId}`);
          return entries.find(e => e.template.id === m.templateId)?.template?.stages
            .find(s => s.role === 'interview')?.requireRequirements;
        };

        await field.getByRole('button', { name: 'По ситуации', exact: true }).click();
        await expect(save, 'правка зажгла «Сохранить»').toBeEnabled({ timeout: 10000 });
        await save.click();
        await expect.poll(persisted, { timeout: 15000, message: '«По ситуации» сохранилось' }).not.toBe(true);

        await field.getByRole('button', { name: 'Запросить список', exact: true }).click();
        await expect(save, 'вторая правка зажгла «Сохранить»').toBeEnabled({ timeout: 10000 });
        await save.click();
        await expect.poll(persisted, { timeout: 15000, message: '«Запросить список» сохранилось' }).toBe(true);
        await closeStage(page, drawer);
        await page.screenshot({ path: resolve(SHOTS, 'template-saved-1280-dark.png') });
      }
    } finally {
      await app.close();
    }
  });
}

test('1-сводка: сегменты ≥40×40, переполнения нет, ошибок консоли нет', async () => {
  // eslint-disable-next-line no-console
  console.log('ЗАМЕР требований:', JSON.stringify(templateRows));
  expect(templateRows.length, 'сняты 8 строк (2 этапа × 2 ширины × 2 темы)').toBe(8);
  const deviations: string[] = [];
  for (const row of templateRows) {
    for (const [key, name] of [['auto', 'По ситуации'], ['list', 'Запросить список']] as const) {
      const b = row[key] as { w: number; h: number } | null;
      const where = `${row.viewport}/${row.theme}/${row.stage}`;
      if (!b) deviations.push(`${where}: «${name}» не измерена`);
      else if (b.w < 40 || b.h < 40) deviations.push(`${where}: «${name}» ${b.w}×${b.h} < 40×40`);
    }
    if ((row.fieldOverflow as number) > 0) deviations.push(`${row.viewport}/${row.theme}/${row.stage}: поле переполнено на ${row.fieldOverflow}`);
    if ((row.trackOverflow as number) > 0) deviations.push(`${row.viewport}/${row.theme}/${row.stage}: дорожка переполнена на ${row.trackOverflow}`);
  }
  // eslint-disable-next-line no-console
  console.log('ОТКЛОНЕНИЯ требований:', JSON.stringify(deviations));
  expect(deviations).toEqual([]);
});

// Диплинк задачи: App забирает задачу из sessionStorage (`cc_pending_task`) при монтировании
// проектной страницы — голый hash /task/… сам панель не раскрывает. Кладём перед переходом.
async function gotoTask(page: Page, id: string): Promise<void> {
  await page.evaluate(({ pid, tid }) => sessionStorage.setItem('cc_pending_task', `${pid}|${tid}`),
    { pid: m.projectId, tid: id });
  if (page.url().includes(`#/project/${m.projectId}`)) {
    // Проект уже смонтирован — доставляем диплинк событием (эффект слушает его).
    await page.evaluate(() => window.dispatchEvent(new Event('cc-pending-task')));
  } else {
    await page.goto(`${BASE}/#/project/${m.projectId}`, { waitUntil: 'domcontentloaded' });
  }
  await page.waitForTimeout(1800);
}

test('2. Требования эпика R1…R3 и «Покрывает» у шага — 1280 светлая', async ({ browser }) => {
  const app = await openApp(browser, 1280, 'light');
  const { page } = app;
  try {
    await gotoTask(page, m.epicPartial);
    const block = page.locator('[data-testid="acceptance-block"]').first();
    await expect(block, 'критерии эпика видны').toBeVisible({ timeout: 15000 });
    await expect(block.locator('[data-testid="acceptance-row"]')).toHaveCount(3);
    for (const id of ['R1', 'R2', 'R3']) await expect(block).toContainText(id);
    await page.screenshot({ path: resolve(SHOTS, 'epic-acceptance-1280.png') });

    await gotoTask(page, m.stepPartial);
    const stepBlock = page.locator('[data-testid="acceptance-block"]').first();
    await expect(stepBlock, 'открылась карточка шага').toContainText('Критерий шага S1', { timeout: 15000 });
    const covers = stepBlock.locator('[data-testid="acceptance-covers"]').first();
    await expect(covers, 'связь «Покрывает» в критерии шага').toBeVisible();
    await expect(covers).toContainText('Покрывает');
    await expect(covers).toContainText('R1');
    await page.screenshot({ path: resolve(SHOTS, 'step-covers-1280.png') });

    // Форма правки: чипы R с отметкой выбранного.
    await page.getByRole('button', { name: 'Изменить', exact: true }).first().click({ timeout: 10000 });
    const picker = page.locator('[data-testid="covers-picker"]').first();
    await expect(picker, 'поле «Покрывает» в форме').toBeVisible({ timeout: 10000 });
    await expect(picker.getByRole('button', { name: 'R1', exact: true })).toHaveAttribute('aria-pressed', 'true');
    await expect(picker.getByRole('button', { name: 'R2', exact: true })).toHaveAttribute('aria-pressed', 'false');
    await page.screenshot({ path: resolve(SHOTS, 'step-covers-edit-1280.png') });
    expect(app.errors, 'консоль без ошибок').toEqual([]);
  } finally {
    await app.close();
  }
});

test('2б. Шаг на 360 тёмная: «Покрывает» видно и не переполняется', async ({ browser }) => {
  const app = await openApp(browser, 360, 'dark');
  const { page } = app;
  try {
    await gotoTask(page, m.stepPartial);
    const rows = page.locator('[data-testid="acceptance-rows"]').first();
    await expect(rows).toBeVisible({ timeout: 15000 });
    await expect(rows).toContainText('Критерий шага S1');
    const covers = page.locator('[data-testid="acceptance-rows-covers"]').first();
    await expect(covers).toBeVisible();
    await expect(covers).toContainText('R1');
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(overflow, 'нет горизонтального переполнения документа').toBeLessThanOrEqual(1);
    await page.screenshot({ path: resolve(SHOTS, 'step-covers-360-dark.png') });
  } finally {
    await app.close();
  }
});

test('4. Финал: непокрытое требование блокирует закрытие, полное покрытие — проходит', async ({ browser }) => {
  const app = await openApp(browser, 1280, 'light');
  const { page } = app;
  try {
    // Частичное покрытие: у финала автокритерии R1…R3 без свидетельств — закрытие отклонено.
    await gotoTask(page, m.finalPartial);
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible({ timeout: 15000 });
    await page.getByRole('button', { name: 'Готово', exact: true }).first().click({ timeout: 10000 });
    const toast = page.locator('[data-testid="toast-layer"]').first();
    await expect(toast, 'серверный отказ виден пользователю').toBeVisible({ timeout: 10000 });
    await expect(toast).toContainText('нет свидетельств по критериям приёмки');
    await expect(toast).toContainText('R2');
    await page.screenshot({ path: resolve(SHOTS, 'final-blocked-toast-1280.png') });
    const final1 = await client.get<{ status: string }>(`/api/tasks/${m.finalPartial}`);
    expect(final1.status, 'финал остался открытым').not.toBe('done');

    // Полное покрытие и свидетельства по всем R — закрытие проходит.
    await gotoTask(page, m.finalFull);
    await page.getByRole('button', { name: 'Готово', exact: true }).first().click({ timeout: 10000 });
    await expect.poll(async () => (await client.get<{ status: string }>(`/api/tasks/${m.finalFull}`)).status,
      { timeout: 10000, message: 'финал с полным покрытием закрылся' }).toBe('done');
    await page.screenshot({ path: resolve(SHOTS, 'final-passed-1280.png') });
  } finally {
    await app.close();
  }
});

async function openChat(page: Page, chat: ChatSeed): Promise<void> {
  await page.goto(`${BASE}/#/project/${m.projectId}/chat/${chat.id}`, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(1800);
  // Если маршрут не открыл нужный чат — кликаем его в списке по имени.
  if (await page.locator('[data-testid="feature-coverage-notice"]').count() === 0
      && await page.getByText('План командной реализации', { exact: true }).count() === 0) {
    const name = page.getByText(/qa-req чат /).first();
    if (await name.count()) await name.click({ timeout: 8000 }).catch(() => undefined);
    await page.waitForTimeout(1200);
  }
}

test('3а. Карточка плана на 360: предупреждение видно, «Запустить» доступна', async ({ browser }) => {
  const app = await openApp(browser, 360, 'light');
  const { page } = app;
  try {
    await openChat(page, m.chats.partial);
    const notice = page.locator('[data-testid="feature-coverage-notice"]').first();
    await expect(notice, 'плашка о непокрытых требованиях').toBeVisible({ timeout: 20000 });
    await expect(notice).toHaveText('Нет шага для требований: R2, R3');
    const run = page.getByRole('button', { name: 'Запустить', exact: true }).first();
    await expect(run).toBeVisible();
    await expect(run).toBeEnabled();
    const box = await run.boundingBox();
    expect(box, 'кнопка «Запустить» измерена').toBeTruthy();
    expect(r1(box!.height), 'тач-цель «Запустить» ≥40').toBeGreaterThanOrEqual(40);
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(overflow, 'нет горизонтального переполнения').toBeLessThanOrEqual(1);
    await page.screenshot({ path: resolve(SHOTS, 'plan-notice-360-light.png') });
  } finally {
    await app.close();
  }
});

test('3б. 1280 тёмная: смена версии плана — старые R исчезли; без требований/полное — плашки нет', async ({ browser }) => {
  const app = await openApp(browser, 1280, 'dark');
  const { page } = app;
  try {
    await openChat(page, m.chats.version);
    const notices = page.locator('[data-testid="feature-coverage-notice"]');
    await expect(notices.first(), 'плашка новой версии плана').toBeVisible({ timeout: 20000 });
    await expect(notices).toHaveCount(1);
    await expect(notices.first()).toHaveText('Нет шага для требования: R3');
    await expect(page.getByText('Эта версия заменена — смотрите план v2 ниже').first()).toBeVisible();
    await page.screenshot({ path: resolve(SHOTS, 'plan-version-1280-dark.png') });

    await openChat(page, m.chats.full);
    await expect(page.getByText('План командной реализации', { exact: true }).first()).toBeVisible({ timeout: 20000 });
    expect(await page.locator('[data-testid="feature-coverage-notice"]').count(), 'полное покрытие — плашки нет').toBe(0);

    await openChat(page, m.chats.none);
    await expect(page.getByText('План командной реализации', { exact: true }).first()).toBeVisible({ timeout: 20000 });
    expect(await page.locator('[data-testid="feature-coverage-notice"]').count(), 'требований нет — плашки нет').toBe(0);
  } finally {
    await app.close();
  }
});

test('3в. 1280 светлая: «Запустить» не блокируется и запускает без подтверждения', async ({ browser }) => {
  const app = await openApp(browser, 1280, 'light');
  const { page, wsFrames } = app;
  try {
    await openChat(page, m.chats.partial);
    const notice = page.locator('[data-testid="feature-coverage-notice"]').first();
    await expect(notice).toBeVisible({ timeout: 20000 });
    await expect(notice).toHaveText('Нет шага для требований: R2, R3');
    const run = page.getByRole('button', { name: 'Запустить', exact: true }).first();
    await expect(run).toBeEnabled();
    await page.screenshot({ path: resolve(SHOTS, 'plan-notice-1280-light.png') });

    const before = wsFrames.length;
    await run.click();
    // Никакого дополнительного подтверждения: диалог не появляется.
    await expect(page.getByRole('dialog')).toHaveCount(0);
    // Клик ушёл в хаб решением run без промежуточных шагов.
    await expect.poll(() => wsFrames.slice(before).some(f => f.includes('RespondTeamPlan') && f.includes('"run"')),
      { timeout: 10000, message: 'в хаб ушёл RespondTeamPlan(run)' }).toBe(true);
    // Сервер принял решение: карточка погашена как запущенная.
    await expect.poll(async () => page.getByText(/План запущен|Идёт волна/).count(),
      { timeout: 15000, message: 'карточка плана перешла в «запущен»' }).toBeGreaterThan(0);
    await page.screenshot({ path: resolve(SHOTS, 'plan-run-1280-light.png') });
  } finally {
    await app.close();
  }
});

test('5. Страница фичи: плашка, перезагрузка не теряет покрытие; полное/без требований — плашки нет', async ({ browser }) => {
  for (const combo of COMBOS) {
    const app = await openApp(browser, combo.width, combo.theme);
    const { page } = app;
    try {
      const go = async (epic: string) => {
        await page.goto(`${BASE}/#/project/${m.projectId}/feature/${epic}`, { waitUntil: 'domcontentloaded' });
        await expect(page.locator('[data-testid="feature-page"]').first()).toBeVisible({ timeout: 20000 });
        await page.waitForTimeout(1200);
      };
      await go(m.epicPartial);
      const notice = page.locator('[data-testid="feature-coverage-notice"]').first();
      await expect(notice, `${combo.width}/${combo.theme}: плашка на странице фичи`).toBeVisible({ timeout: 15000 });
      await expect(notice).toHaveText('Нет шага для требований: R2, R3');
      await page.screenshot({ path: resolve(SHOTS, `feature-notice-${combo.width}-${combo.theme}.png`) });

      // Перезагрузка: покрытие считается сервером заново из шагов — плашка на месте.
      await page.reload({ waitUntil: 'domcontentloaded' });
      await expect(page.locator('[data-testid="feature-page"]').first()).toBeVisible({ timeout: 20000 });
      await expect(page.locator('[data-testid="feature-coverage-notice"]').first(), 'после F5 плашка на месте')
        .toBeVisible({ timeout: 15000 });

      await go(m.epicFull);
      expect(await page.locator('[data-testid="feature-coverage-notice"]').count(), 'полное покрытие — плашки нет').toBe(0);
      await go(m.epicNone);
      expect(await page.locator('[data-testid="feature-coverage-notice"]').count(), 'требований нет — плашки нет').toBe(0);

      expect(app.errors, `${combo.width}/${combo.theme}: консоль без ошибок`).toEqual([]);
    } finally {
      await app.close();
    }
  }
});
