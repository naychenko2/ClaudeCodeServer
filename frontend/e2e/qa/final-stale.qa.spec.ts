import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { api, collectConsoleErrors, login, type Api } from './helpers';

// Вера · QA фичи «Финал устарел» (эпик b8e4874c) на странице фичи.
//
// Фикстуры — живые данные трекера, без моков: эпик role=feature с требованиями acceptance,
// финал role=final, закрытый с принятым вердиктом и свидетельствами по каждому R (гейт
// EnsureClosable). Снимок финала фиксируется при закрытии; правка требований эпика после
// этого делает финал устаревшим.
//
// Сценарии задачи:
//   1) добавили R после принятого финала → плашка «Финал устарел» со списком R и советом,
//      кнопки мержа нет, создание merge-задачи отвергается;
//   2) изменили текст R → то же, пометка «изменился текст»;
//   3) без изменений — «к мержу» как раньше (merge_pending, кнопка «Мерж…»);
//   4) повторная приёмка финала снимает признак;
//   5) историческая фича без требований не блокируется;
//   6) запуск merge-задачи на устаревшем финале — внятный отказ (один текст), POST /merge →
//      409 final_stale и диалог (тост, перезапрос, плашка).

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '../../..');
const OUT = path.join(REPO, '.cc-attachments/final-stale');
const PREFIX = 'qa-fs-';

const DESKTOP = { width: 1280, height: 900 };

// Дословный текст отказа сервера (FeatureProjector.FinalStaleText) для одного R2.
const FINAL_STALE_TEXT_R2 =
  'Финал устарел: финальное ревью принято по другим требованиям — R2 в его приёмке нет или их текст '
  + 'изменился. Переоткройте финал и примите его заново по текущим требованиям либо уберите лишнее из эпика.';

interface TaskJson { id: string; title: string; role?: string }

let request: APIRequestContext;
let token: string;
let client: Api;
let projectId: string;
const taskIds: string[] = [];

const R1 = { id: 'R1', text: 'Первый результат виден на экране' };
const R2 = { id: 'R2', text: 'Второй результат проверен' };
const R3 = { id: 'R3', text: 'Третье требование добавлено после приёмки' };

type Fixture = { epic: string; final: string };
const fx: Record<string, Fixture> = {};
let mergeTaskId = '';

test.describe.configure({ mode: 'serial' });

test.beforeAll(async ({ playwright, baseURL }) => {
  request = await playwright.request.newContext({ baseURL });
  token = await login(request);
  client = api(request, token);
  mkdirSync(OUT, { recursive: true });

  const stamp = Date.now();
  const project = await client.post<{ id: string }>('/api/projects', {
    name: `${PREFIX}p-${stamp}`, rootPath: `/tmp/${PREFIX}${stamp}`, createDirectory: true,
  });
  projectId = project.id;

  const mkTask = async (title: string, extra: Record<string, unknown> = {}): Promise<TaskJson> => {
    const t = await client.post<TaskJson>(`/api/projects/${projectId}/tasks`, { title, ...extra });
    taskIds.push(t.id);
    return t;
  };
  const mkEpic = (name: string, acceptance?: Array<{ id: string; text: string }>) =>
    mkTask(`${PREFIX}${name}-${stamp}`, { role: 'feature', ...(acceptance ? { acceptance } : {}) });
  const mkFinal = (epicId: string, name: string) =>
    mkTask(`${PREFIX}${name}-финал-${stamp}`, { role: 'final', featureId: epicId });
  const closeFinal = async (finalId: string, criteria: Array<{ id: string; text: string }>) => {
    await client.put(`/api/tasks/${finalId}`, {
      status: 'done',
      verification: { verdict: 'accepted' },
      evidence: criteria.map(c => ({ criterionId: c.id, how: 'приёмка финала', result: 'проверено' })),
    });
  };
  const setAcceptance = (epicId: string, acceptance: Array<{ id: string; text: string }>) =>
    client.put(`/api/tasks/${epicId}`, { acceptance });

  // 1) Добавили R3 после принятого финала.
  const e1 = await mkEpic('добавили-R', [R1, R2]);
  const f1 = await mkFinal(e1.id, 'добавили-R');
  await closeFinal(f1.id, [R1, R2]);
  await setAcceptance(e1.id, [R1, R2, R3]);
  fx.added = { epic: e1.id, final: f1.id };

  // 2) Изменили текст R2 после принятого финала.
  const e2 = await mkEpic('изменили-R', [R1, R2]);
  const f2 = await mkFinal(e2.id, 'изменили-R');
  await closeFinal(f2.id, [R1, R2]);
  const R2new = { id: 'R2', text: 'Второй результат уточнён после приёмки' };
  await setAcceptance(e2.id, [R1, R2new]);
  fx.changed = { epic: e2.id, final: f2.id };

  // 3) Требования не менялись — как раньше.
  const e3 = await mkEpic('актуальный', [R1, R2]);
  const f3 = await mkFinal(e3.id, 'актуальный');
  await closeFinal(f3.id, [R1, R2]);
  fx.actual = { epic: e3.id, final: f3.id };

  // 4) Повторная приёмка: добавили R3, переоткрыли финал и приняли заново по R1,R2,R3.
  const e4 = await mkEpic('переприёмка', [R1, R2]);
  const f4 = await mkFinal(e4.id, 'переприёмка');
  await closeFinal(f4.id, [R1, R2]);
  await setAcceptance(e4.id, [R1, R2, R3]);
  await client.put(`/api/tasks/${f4.id}`, { status: 'inProgress' });
  await closeFinal(f4.id, [R1, R2, R3]);
  fx.reaccept = { epic: e4.id, final: f4.id };

  // 5) Историческая фича без требований.
  const e5 = await mkEpic('легаси-без-требований');
  const f5 = await mkFinal(e5.id, 'легаси-без-требований');
  await closeFinal(f5.id, []);
  fx.legacy = { epic: e5.id, final: f5.id };

  // 6a) Merge-задача создана заранее (финал актуален), затем финал устарел — дверь запуска.
  const e6 = await mkEpic('merge-дверь', [R1]);
  const f6 = await mkFinal(e6.id, 'merge-дверь');
  await closeFinal(f6.id, [R1]);
  const mt = await mkTask(`${PREFIX}задача-мержа-${stamp}`, { role: 'merge', featureId: e6.id });
  mergeTaskId = mt.id;
  await setAcceptance(e6.id, [R1, R2]);
  fx.merge = { epic: e6.id, final: f6.id };

  // 6b) Диалог мержа: страница открывается на актуальном финале, требования меняются при
  // открытом диалоге → 409 final_stale.
  const e7 = await mkEpic('диалог-409', [R1]);
  const f7 = await mkFinal(e7.id, 'диалог-409');
  await closeFinal(f7.id, [R1]);
  fx.dialog = { epic: e7.id, final: f7.id };
});

test.afterAll(async () => {
  for (const id of taskIds.splice(0).reverse()) {
    try { await client.del(`/api/tasks/${id}`); } catch { /* уборка best-effort */ }
  }
  try { await client.del(`/api/projects/${projectId}`); } catch { /* уборка best-effort */ }
  await request?.dispose();
});

async function openFeature(page: Page, width: number, featureId: string): Promise<void> {
  await page.setViewportSize({ width, height: 900 });
  await page.addInitScript(t => localStorage.setItem('cc_token', t as string), token);
  let loaded = false;
  for (let i = 0; i < 3 && !loaded; i++) {
    try {
      await page.goto(`/#/project/${projectId}/feature/${featureId}`);
      await page.locator('[data-testid="feature-page-hero-title"]').waitFor({ state: 'visible', timeout: 60_000 });
      loaded = true;
    } catch { await page.waitForTimeout(1000); }
  }
  expect(loaded, 'страница фичи открылась').toBeTruthy();
  await page.waitForTimeout(1200);
}

const appErrors = (errors: string[]) => errors.filter(e => !/net::ERR_|Failed to load resource/.test(e));
const mergeButtons = (page: Page) => page.locator('[data-testid="feature-page-main-action"] button', { hasText: 'Мерж' });

async function runOf(epicId: string): Promise<{
  state: string; ready: boolean; finalStaleRequirements?: Array<{ id: string; text: string; change: string }> | null;
}> {
  const p = await client.get<{ run: { state: string; ready: boolean; finalStaleRequirements?: Array<{ id: string; text: string; change: string }> | null } }>(
    `/api/tasks/features/${epicId}`);
  return p.run;
}

test('1) R добавлено после финала: плашка, список R, совет, мержа нет; merge-задачу создать нельзя', async ({ page }) => {
  const errors = collectConsoleErrors(page);
  const run = await runOf(fx.added.epic);
  expect(run.state, 'фича не в merge_pending').not.toBe('merge_pending');
  expect(run.ready, 'готовность к мержу снята').toBe(false);
  expect(run.finalStaleRequirements, 'сервер отдаёт список устаревших R').toEqual([
    { id: 'R3', text: R3.text, change: 'added' },
  ]);

  await openFeature(page, DESKTOP.width, fx.added.epic);

  const notice = page.locator('[data-testid="feature-final-stale-notice"]');
  await expect(notice, 'плашка «Финал устарел» видна').toBeVisible();
  const text = await notice.innerText();
  expect(text, 'заголовок плашки').toContain('Финал устарел');
  expect(text, 'строка добавленного R3').toContain(`R3 · этого требования не было в приёмке финала — ${R3.text}`);
  expect(text, 'совет, что делать').toContain('Переоткройте финальное ревью и примите его заново');
  expect(await page.locator('[data-testid="feature-final-stale-open"]').count(), 'кнопка «Открыть финал»').toBe(1);

  const tag = (await page.locator('[data-testid="feature-page-status"]').innerText()).trim();
  expect(tag, 'тег страницы — «финал устарел»').toContain('финал устарел');
  expect(await mergeButtons(page).count(), 'кнопки «Мерж…» на странице нет').toBe(0);

  // Дверь создания merge-задачи: отказ с тем же текстом устаревания.
  const raw = await request.post(`/api/projects/${projectId}/tasks`, {
    headers: { Authorization: `Bearer ${token}` },
    data: { title: `${PREFIX}незаконный-мерж-${Date.now()}`, role: 'merge', featureId: fx.added.epic },
  });
  expect(raw.status(), 'создание merge-задачи при устаревшем финале отвергнуто').toBe(400);
  const body = await raw.json() as { error?: string };
  expect(body.error ?? '', 'отказ начинается с «Финал устарел»').toContain('Финал устарел');
  expect(body.error ?? '', 'отказ называет R3').toContain('R3');

  await page.screenshot({ path: path.join(OUT, '1-added-1280.png'), fullPage: true });
  expect(appErrors(errors), 'ошибок приложения в консоли нет').toEqual([]);
});

test('2) Текст R изменён: плашка с пометкой «изменился текст»', async ({ page }) => {
  const errors = collectConsoleErrors(page);
  const run = await runOf(fx.changed.epic);
  expect(run.ready, 'готовность снята').toBe(false);
  expect(run.finalStaleRequirements, 'R2 помечен changed').toEqual([
    { id: 'R2', text: 'Второй результат уточнён после приёмки', change: 'changed' },
  ]);

  await openFeature(page, DESKTOP.width, fx.changed.epic);
  const notice = page.locator('[data-testid="feature-final-stale-notice"]');
  await expect(notice, 'плашка видна').toBeVisible();
  const text = await notice.innerText();
  expect(text, 'строка изменённого R2').toContain('R2 · изменился текст после приёмки финала — Второй результат уточнён после приёмки');
  expect((await page.locator('[data-testid="feature-page-status"]').innerText()).trim(), 'тег «финал устарел»').toContain('финал устарел');
  expect(await mergeButtons(page).count(), 'кнопки «Мерж…» нет').toBe(0);

  await page.screenshot({ path: path.join(OUT, '2-changed-1280.png'), fullPage: true });
  expect(appErrors(errors), 'ошибок приложения нет').toEqual([]);
});

test('3) Требования не менялись: merge_pending и кнопка «Мерж…» как раньше', async ({ page }) => {
  const errors = collectConsoleErrors(page);
  const run = await runOf(fx.actual.epic);
  expect(run.state, 'состояние merge_pending').toBe('merge_pending');
  expect(run.ready, 'готовность к мержу').toBe(true);
  expect(run.finalStaleRequirements ?? null, 'поля устаревания нет').toBeNull();

  await openFeature(page, DESKTOP.width, fx.actual.epic);
  expect(await page.locator('[data-testid="feature-final-stale-notice"]').count(), 'плашки нет').toBe(0);
  const tag = (await page.locator('[data-testid="feature-page-status"]').innerText()).trim();
  expect(tag, 'тег состояния — про ожидание мержа').toContain('мерж');
  expect(tag, 'тег не говорит «финал устарел»').not.toContain('финал устарел');
  expect(await mergeButtons(page).count(), 'кнопка «Мерж…» есть').toBe(1);

  await page.screenshot({ path: path.join(OUT, '3-actual-1280.png'), fullPage: true });
  expect(appErrors(errors), 'ошибок приложения нет').toEqual([]);
});

test('4) Повторная приёмка финала снимает признак: снова merge_pending', async ({ page }) => {
  const errors = collectConsoleErrors(page);
  const run = await runOf(fx.reaccept.epic);
  expect(run.state, 'снова merge_pending').toBe('merge_pending');
  expect(run.ready, 'готовность вернулась').toBe(true);
  expect(run.finalStaleRequirements ?? null, 'списка устаревших R нет').toBeNull();

  await openFeature(page, DESKTOP.width, fx.reaccept.epic);
  expect(await page.locator('[data-testid="feature-final-stale-notice"]').count(), 'плашки нет').toBe(0);
  expect(await mergeButtons(page).count(), 'кнопка «Мерж…» вернулась').toBe(1);
  expect((await page.locator('[data-testid="feature-page-status"]').innerText()).trim(), 'тег не про устаревание').not.toContain('финал устарел');

  await page.screenshot({ path: path.join(OUT, '4-reaccept-1280.png'), fullPage: true });
  expect(appErrors(errors), 'ошибок приложения нет').toEqual([]);
});

test('5) Историческая фича без требований не блокируется', async ({ page }) => {
  const errors = collectConsoleErrors(page);
  const run = await runOf(fx.legacy.epic);
  expect(run.state, 'историческая фича — merge_pending').toBe('merge_pending');
  expect(run.ready, 'готовность есть').toBe(true);
  expect(run.finalStaleRequirements ?? null, 'устаревания нет').toBeNull();

  await openFeature(page, DESKTOP.width, fx.legacy.epic);
  expect(await page.locator('[data-testid="feature-final-stale-notice"]').count(), 'плашки нет').toBe(0);
  expect(await mergeButtons(page).count(), 'кнопка «Мерж…» есть').toBe(1);

  await page.screenshot({ path: path.join(OUT, '5-legacy-1280.png'), fullPage: true });
  expect(appErrors(errors), 'ошибок приложения нет').toEqual([]);
});

test('6) Диалог мержа: правка R при открытом диалоге → 409 final_stale, тост, плашка; дверь запуска — тот же текст', async ({ page }) => {
  const errors = collectConsoleErrors(page);

  // Страница открыта на актуальном финале — кнопка и диалог настоящие.
  await openFeature(page, DESKTOP.width, fx.dialog.epic);
  expect(await mergeButtons(page).count(), 'кнопка «Мерж…» на месте').toBe(1);
  await mergeButtons(page).first().click();
  // Модалка не несёт role="dialog": опознаём по заголовку «Смержить «…»».
  const dialogTitle = page.getByText(/Смержить «/).first();
  await expect(dialogTitle, 'диалог мержа открыт').toBeVisible({ timeout: 10_000 });

  // Требования эпика меняются, пока диалог открыт.
  await client.put(`/api/tasks/${fx.dialog.epic}`, { acceptance: [R1, R2] });

  await page.getByRole('button', { name: 'Мерж', exact: true }).click({ timeout: 10_000 });

  // На стенде может висеть системный тост (обновление CLI) — берём именно наш.
  const toast = page.locator('[data-testid="toast"]', { hasText: 'Мерж отложен' }).first();
  await expect(toast, 'тост об отложенном мерже').toBeVisible({ timeout: 15_000 });
  const toastText = await toast.innerText();
  expect(toastText, 'тост: мерж отложен').toContain('Мерж отложен');
  expect(toastText, 'тост объясняет причину').toContain('финал устарел — проверьте требования на странице фичи');

  await expect(dialogTitle, 'диалог закрыт после 409').toHaveCount(0, { timeout: 10_000 });
  expect(await page.locator('[data-testid="feature-merge-error"]').count(), 'красной ошибки мержа нет').toBe(0);

  const notice = page.locator('[data-testid="feature-final-stale-notice"]');
  await expect(notice, 'плашка «Финал устарел» появилась после перезапроса').toBeVisible({ timeout: 15_000 });
  expect(await notice.innerText(), 'в плашке назван R2').toContain('R2');
  expect((await page.locator('[data-testid="feature-page-status"]').innerText()).trim(), 'тег «финал устарел»').toContain('финал устарел');
  await page.screenshot({ path: path.join(OUT, '6-dialog-409-1280.png'), fullPage: true });

  // POST /merge напрямую: 409, код final_stale, список R, дословный текст отказа.
  const mergeRaw = await request.post(`/api/tasks/features/${fx.dialog.epic}/merge`, {
    headers: { Authorization: `Bearer ${token}` }, data: {},
  });
  expect(mergeRaw.status(), 'POST /merge → 409').toBe(409);
  const mergeBody = await mergeRaw.json() as {
    error?: string; code?: string; staleRequirements?: Array<{ id: string; text: string; change: string }>;
  };
  expect(mergeBody.code, 'код final_stale').toBe('final_stale');
  expect(mergeBody.staleRequirements, 'список отставших R').toEqual([{ id: 'R2', text: R2.text, change: 'added' }]);
  expect(mergeBody.error, 'текст отказа — FinalStaleText').toBe(FINAL_STALE_TEXT_R2);

  // Дверь запуска уже созданной merge-задачи (кнопка «Выполнить» на карточке): тот же текст.
  const execRaw = await request.post(`/api/tasks/${mergeTaskId}/execute`, {
    headers: { Authorization: `Bearer ${token}` }, data: {},
  });
  expect(execRaw.status(), 'запуск merge-задачи отвергнут').toBe(400);
  const execBody = await execRaw.json() as { error?: string };
  expect(execBody.error, 'текст отказа двери запуска совпадает с POST /merge').toBe(FINAL_STALE_TEXT_R2);

  expect(appErrors(errors), 'ошибок приложения нет').toEqual([]);
});
