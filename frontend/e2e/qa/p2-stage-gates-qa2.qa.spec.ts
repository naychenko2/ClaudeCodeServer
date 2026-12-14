import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { collectConsoleErrors, login } from './helpers';

// QA-приёмка второй фазы, круг 2 (задача 40fcc11d, кандидат 683b6e0b1, ветка fix/team-plan-once).
// Три цели круга:
//   Р1б / 3c6e9ac6 — кнопка этапа «Интервью» в настройках проекта: не схлопнута (ширина ≥40 CSS px)
//   и открывает настройку; замеры 1280 и 360, светлая и тёмная темы.
//   Р2  / 2fedad9e — блок «Результаты этапов» в подтверждении маршрута: оба переключателя,
//   согласование запирает показ, подтверждение через НАСТОЯЩИЙ сервер, перечитывание маршрута
//   (гейты сохранены, шаблон не изменился) и сохранение выбора после перезагрузки.
//   К4  / e3118f83 — участник общего проекта: результат в чате и в карточке задачи, права
//   согласования нет; «Планы и макеты» ему недоступно (принятое ограничение, не дефект круга).
//
// Плюс серверная часть Р2 на том же стенде (API, в отчёте помечено «серверный путь»):
//   • прямой частичный запрос show=false на этапе с Approval=true → 400, маршрут не записан;
//   • наследование при обновлении шаблона сохраняет показ;
//   • старый запрос (тело без gates) → 200;
//   • повторный confirm с gates на подтверждённом маршруте → 409 route_gates_frozen.
//
// Данные — из p2-seed.mjs (ids.json). Стенд: реальный дев-стенд worktree; шаблон глобальный
// «Полный цикл» и проектные шаблоны фикстуры — настоящие, модель не подменялась: маршрут
// выбирает человек (штатная ветка интерфейса), сервер отвечает по-настоящему.
//
// ПОРЯДОК ПРОГОНА: p2-stage-cards.qa.spec.ts идёт ПЕРВЫМ (он ждёт «План A1» и «План B» в
// состоянии «ждёт согласования»); круг 2 согласует «План B» под конец и портит состояние
// фикстуры для повторного круга 1.

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const SHOTS = resolve(ROOT, '.cc-attachments/qa-p2');
const IDS = JSON.parse(readFileSync(resolve(SHOTS, 'ids.json'), 'utf8')) as {
  stamp: number; projectA: string; projectB: string;
  chatA: { id: string }; chatB: { id: string };
  reader: { username: string; password: string };
  epics: { A1: string; A2: string; A3: string; B: string };
  templates: { tplA1: string; tplA2: string; tplB: string };
  tasks: Record<string, { id: string; version?: number; decision?: string }>;
};
const MIN = 40;
const FULL_CYCLE = 'builtin-full-cycle';

let request: APIRequestContext;
let token: string;
let readerToken: string;

test.beforeAll(async ({ playwright, baseURL }) => {
  mkdirSync(SHOTS, { recursive: true });
  request = await playwright.request.newContext({ baseURL });
  token = await login(request);
  const r = await request.post('/api/auth/login', { data: { username: IDS.reader.username, password: IDS.reader.password } });
  expect(r.ok(), 'вход участника общего проекта').toBeTruthy();
  readerToken = (await r.json()).token as string;
});

test.afterAll(async () => { await request?.dispose(); });

async function openApp(page: Page, path: string, width: number, theme: 'light' | 'dark' = 'light', tk = token) {
  const raw = collectConsoleErrors(page, { withUrls: true });
  await page.addInitScript(t => localStorage.setItem('cc_token', t as string), tk);
  await page.addInitScript(th => localStorage.setItem('theme-mode', th as string), theme);
  await page.setViewportSize({ width, height: 820 });
  await page.goto(path, { waitUntil: 'domcontentloaded' });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(2200);
  // Шум стенда, а не дефект фичи: 404 на files/tree чужих проектов, чьи /tmp-каталоги давно
  // удалены (список проектов подгружает дерево каждого), и ERR_NETWORK_CHANGED при рестарте.
  return raw.filter(e => !/\/files\/tree/.test(e) && !/ERR_NETWORK_CHANGED/.test(e));
}

// Настройки проекта → «Процессы» (модалка узкая: редактор складывается в стопку).
async function openProjectSettingsProcesses(page: Page) {
  const name = `qa-p2-A-${IDS.stamp}`;
  const title = page.getByText(name, { exact: true }).first();
  await title.waitFor({ timeout: 20000 });
  const row = title.locator('xpath=ancestor::div[contains(@style,"cursor: pointer")][1]');
  await row.getByLabel('Действия').first().click({ timeout: 15000 });
  await page.getByText(/^(Настройки|Редактировать)$/).first().click({ timeout: 10000 });
  await page.waitForTimeout(1600);
  await page.getByText('Процессы', { exact: true }).first().click({ timeout: 15000 });
  await page.waitForTimeout(1200);
}

// ── Р1б. Кнопка этапа «Интервью» в настройках проекта: 1280/360, обе темы ────────────────

for (const [width, theme] of [[1280, 'light'], [1280, 'dark'], [360, 'light'], [360, 'dark']] as const) {
  test(`Р1б · настройки проекта ${width}/${theme}: кнопка «Интервью» не схлопнута и открывает настройку`, async ({ page }) => {
    test.setTimeout(240_000);
    const errors = await openApp(page, '/#/projects', width, theme);
    await openProjectSettingsProcesses(page);
    // Шаблон фикстуры: «qa-p2-T1-<stamp>» (у него есть этап «Интервью»).
    await page.getByRole('button', { name: /qa-p2-T1-\d+/ }).first().click({ timeout: 20000 });
    await page.waitForTimeout(1200);

    const iv = page.locator('[aria-label="Этап «Интервью»"]').first();
    await expect(iv, 'кнопка этапа «Интервью» есть в настройках проекта').toBeVisible({ timeout: 15000 });
    const b = await iv.boundingBox();
    console.log(`Р1б · ${width}/${theme} кнопка «Интервью»: ${JSON.stringify(b)}`);
    expect(b, `Р1б ${width}/${theme}: кнопка «Интервью» измерена`).not.toBeNull();
    expect(b!.width, `Р1б ${width}/${theme}: ширина кнопки «Интервью» ≥ ${MIN} (факт ${b!.width.toFixed(1)})`).toBeGreaterThanOrEqual(MIN - 0.5);
    expect(b!.height, `Р1б ${width}/${theme}: кнопка «Интервью» отрисована (факт ${b!.height.toFixed(1)})`).toBeGreaterThan(0);

    // Настройка этапа открывается (кнопка имени этапа — единственный путь).
    await iv.click({ timeout: 10000 });
    const st = page.locator('[data-stage-settings]').first();
    await expect(st, `Р1б ${width}/${theme}: настройка этапа открылась`).toBeVisible({ timeout: 8000 });
    await expect(st.getByText('Интервью', { exact: true }).first(), 'подпись блока настройки').toBeVisible();
    await page.screenshot({ path: `${SHOTS}/r1b-qa2-project-settings-${width}-${theme}.png`, fullPage: false });
    expect(errors, 'ошибок консоли нет').toEqual([]);
  });
}

// ── Р2. Блок «Результаты этапов» в подтверждении маршрута (настоящий сервер) ──────────────

test('Р2 · подтверждение маршрута 1280: блок «Результаты этапов», замок, подтверждение сервером', async ({ page }) => {
  test.setTimeout(300_000);
  // Свой неподтверждённый эпик: маршрут фикстуры уже подтверждён (у него гейты заморожены).
  const epic = await (await request.post(`/api/projects/${IDS.projectA}/tasks`, {
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    data: { title: 'QA2 · приёмка гейтов маршрута', role: 'feature' },
  })).json() as any;
  expect(epic.id, 'эпик создан').toBeTruthy();
  console.log('Р2 · эпик под маршрут:', epic.id);

  const errors = await openApp(page, `/#/project/${IDS.projectA}/feature/${epic.id}?qa=${Date.now()}`, 1280, 'light');

  // Неподтверждённый маршрут: строка «Маршрут: … ›» открывает блок подтверждения.
  const row = page.locator('[data-testid="feature-route-row"]').first();
  await expect(row, 'строка маршрута есть').toBeVisible({ timeout: 20000 });
  await row.click({ timeout: 10000 });
  const block = page.locator('[data-testid="feature-workflow-confirm"]').first();
  await expect(block, 'блок подтверждения открылся').toBeVisible({ timeout: 10000 });

  // Шаблон выбирает человек — штатная ветка: глобальный «Полный цикл» (у «Плана» show=true,
  // approval=false: оверрайд есть над чем, и он проверяем).
  const select = page.locator('select[title="Шаблон маршрута"]').first();
  await expect(select, 'выбор шаблона доступен').toBeVisible({ timeout: 10000 });
  await select.selectOption(`global:${FULL_CYCLE}`);
  await page.waitForTimeout(800);

  const gates = page.locator('[data-testid="feature-workflow-confirm-gates"]').first();
  await expect(gates, 'блок «Результаты этапов» есть').toBeVisible({ timeout: 10000 });
  await expect(gates.getByText('Результаты этапов', { exact: true }), 'заголовок блока').toBeVisible();

  // Оба переключателя у этапа «План».
  const planRow = gates.locator('[data-testid="feature-workflow-confirm-gate"][data-stage-id="plan"]').first();
  await expect(planRow, 'строка этапа «План» есть').toBeVisible();
  const show = planRow.getByRole('switch', { name: 'Показать «План» в чате' });
  const approval = planRow.getByRole('switch', { name: 'Требовать согласование «План»' });
  await expect(show, 'переключатель показа').toBeVisible();
  await expect(approval, 'переключатель согласования').toBeVisible();
  await expect(show, 'показ «Плана» включён по шаблону').toHaveAttribute('aria-checked', 'true');
  await expect(approval, 'согласование «Плана» выключено по шаблону').toHaveAttribute('aria-checked', 'false');

  // Согласование включается и запирает показ: показ остаётся включённым, клик по нему ничего не меняет.
  await approval.click({ timeout: 10000 });
  await expect(approval, 'согласование включено').toHaveAttribute('aria-checked', 'true');
  await expect(show, 'показ включён вместе с согласованием').toHaveAttribute('aria-checked', 'true');
  await expect(gates.getByText('Согласование требует показа', { exact: true }), 'замок показан').toBeVisible();
  await show.click({ timeout: 5000 });
  await expect(show, 'показ заперт: клик не выключает его').toHaveAttribute('aria-checked', 'true');
  await page.screenshot({ path: `${SHOTS}/r2-qa2-gates-block-1280.png`, fullPage: false });

  // Подтверждение — настоящий сервер (никаких подмен): ждём ответ ручки confirm.
  const [confirmResp] = await Promise.all([
    page.waitForResponse(r => r.url().includes('/workflow/confirm') && r.request().method() === 'POST', { timeout: 30000 }),
    page.locator('[data-testid="feature-workflow-confirm-submit"]').first().click({ timeout: 10000 }),
  ]);
  expect(confirmResp.status(), `подтверждение маршрута принято сервером (ответ ${confirmResp.status()})`).toBe(200);
  const body = await confirmResp.json() as { workflow?: { stages?: { id: string; show?: boolean; approval?: boolean }[] } };
  const plan = body.workflow?.stages?.find(s => s.id === 'plan');
  console.log('Р2 · подтверждённый этап plan из ответа сервера:', JSON.stringify(plan));
  expect(plan?.approval, 'этап «План» в подтверждённом маршруте требует согласования').toBe(true);
  expect(plan?.show, 'этап «План» в подтверждённом маршруте показан').toBe(true);

  // Перечитывание маршрута с сервера: настройки сохранены (stages лежат в задаче, не в DTO подтверждения).
  const reread = await (await request.get(`/api/tasks/${epic.id}`, { headers: { Authorization: `Bearer ${token}` } })).json() as any;
  const rereadPlan = reread.workflow?.stages?.find((s: any) => s.id === 'plan');
  console.log('Р2 · маршрут после перечитывания:', JSON.stringify(reread.workflow?.templateId), JSON.stringify(rereadPlan), 'gates', JSON.stringify(reread.workflow?.gates));
  expect(rereadPlan?.approval, 'перечитанный маршрут: согласование этапа «План» сохранено').toBe(true);
  expect(rereadPlan?.show, 'перечитанный маршрут: показ этапа «План» сохранён').toBe(true);

  // Шаблон в сторе не изменился (подтверждение гейтов шаблон не пишет).
  const tpls = await (await request.get(`/api/workflow-templates?projectId=${IDS.projectA}`, { headers: { Authorization: `Bearer ${token}` } })).json() as any[];
  const full = tpls.find(e => e.template?.id === FULL_CYCLE)!.template;
  const planTpl = full.stages.find((s: any) => s.role === 'plan');
  console.log('Р2 · шаблон «Полный цикл» после подтверждения: version', full.version, 'plan', JSON.stringify(planTpl));
  expect(full.version, 'версия шаблона не выросла').toBe(2);
  expect(planTpl?.approval ?? false, 'в шаблоне согласование у «Плана» не включено').toBe(false);

  // Выбор переживает перезагрузку страницы: маршрут подтверждён, гейт записан.
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(2500);
  const rowAfter = page.locator('[data-testid="feature-route-row"]').first();
  await expect(rowAfter, 'после перезагрузки строка маршрута есть').toBeVisible({ timeout: 15000 });
  await rowAfter.click({ timeout: 10000 });
  await expect(page.locator('[data-testid="feature-workflow-confirm-confirmed"]').first(),
    'после перезагрузки маршрут подтверждён').toBeVisible({ timeout: 15000 });
  const after = await (await request.get(`/api/tasks/${epic.id}`, { headers: { Authorization: `Bearer ${token}` } })).json() as any;
  const afterPlan = after.workflow?.stages?.find((s: any) => s.id === 'plan');
  expect(afterPlan?.approval, 'после перезагрузки согласование этапа «План» на месте').toBe(true);
  expect(afterPlan?.show, 'после перезагрузки показ этапа «План» на месте').toBe(true);
  await page.screenshot({ path: `${SHOTS}/r2-qa2-confirmed-after-reload-1280.png`, fullPage: false });
  expect(errors, 'ошибок консоли нет').toEqual([]);
});

// ── Р2 (серверный путь, тот же стенд): 400 без записи, наследование, старый запрос, 409 ─────

test('Р2-сервер · прямой частичный запрос, наследование при обновлении, старый запрос, 409', async () => {
  test.setTimeout(180_000);
  const auth = { headers: { Authorization: `Bearer ${token}` } };

  // Свой проектный шаблон: «План» с show=true, approval не задан — для проверки наследования.
  const stages = [
    { role: 'interview', presence: 'optional', show: true, approval: false },
    { role: 'plan', presence: 'on', show: true },
  ];
  const tplName = `qa-p2-G-${Date.now()}`;
  const created = await (await request.post(`/api/workflow-templates?projectId=${IDS.projectA}`, {
    headers: { ...auth.headers, 'Content-Type': 'application/json' },
    data: { id: '', name: tplName, description: 'фикстура приёмки круга 2', version: 0, stages },
  })).json() as any;
  const tplId = created.template?.id ?? created.id;
  expect(tplId, 'свой проектный шаблон создан').toBeTruthy();

  const newEpic = async (title: string) => {
    const e = await (await request.post(`/api/projects/${IDS.projectA}/tasks`, {
      headers: { ...auth.headers, 'Content-Type': 'application/json' },
      data: { title, role: 'feature' },
    })).json() as any;
    return e.id as string;
  };

  // (1) Прямой частичный запрос: скрыть обязательный результат (show=false) на этапе,
  //     у которого Approval=true в шаблоне, → 400 и маршрут НЕ записан.
  const epicA = await newEpic('QA2 · прямой частичный гейт');
  const bad = await request.post(`/api/tasks/${epicA}/workflow/confirm`, {
    headers: { ...auth.headers, 'Content-Type': 'application/json' },
    data: { templateId: IDS.templates.tplA1, gates: { plan: { show: false } } },
  });
  const badBody = await bad.text();
  console.log('Р2-сервер · прямой частичный запрос →', bad.status(), badBody.slice(0, 200));
  expect(bad.status(), 'прямой частичный запрос отвергнут сервером').toBe(400);
  expect(badBody, 'ответ называет противоречие Approval/Show').toContain('Approval=true');
  const wfA = await (await request.get(`/api/tasks/${epicA}/workflow`, { headers: auth.headers })).json() as any;
  expect(wfA.confirmed, 'маршрут не записан после отказа').toBeNull();

  // (2) Наследование при обновлении шаблона: подтвердили show=false у этапа без Approval,
  //     затем шаблон обновлён (у «Плана» появилось Approval=true) и маршрут подтверждён заново
  //     без gates → наследованный show=false не запечатывает новое требование: показ включён.
  const epicB = await newEpic('QA2 · наследование гейтов при обновлении шаблона');
  const first = await request.post(`/api/tasks/${epicB}/workflow/confirm`, {
    headers: { ...auth.headers, 'Content-Type': 'application/json' },
    data: { templateId: tplId, gates: { plan: { show: false } } },
  });
  expect(first.status(), 'первое подтверждение с гейтом принято').toBe(200);
  const cur = await (await request.get(`/api/workflow-templates/${tplId}?projectId=${IDS.projectA}`, { headers: auth.headers })).json() as any;
  const next = JSON.parse(JSON.stringify(cur));
  next.stages = next.stages.map((s: any) => (s.role === 'plan' ? { ...s, approval: true } : s));
  const upd = await request.put(`/api/workflow-templates/${tplId}?projectId=${IDS.projectA}`, {
    headers: { ...auth.headers, 'Content-Type': 'application/json' },
    data: { ...next, expectedVersion: cur.version },
  });
  expect(upd.status(), 'шаблон обновлён (version+1)').toBe(200);
  const second = await request.post(`/api/tasks/${epicB}/workflow/confirm`, {
    headers: { ...auth.headers, 'Content-Type': 'application/json' },
    data: { templateId: tplId },
  });
  expect(second.status(), 'повторное подтверждение без gates принято').toBe(200);
  const wfB = await (await request.get(`/api/tasks/${epicB}`, { headers: auth.headers })).json() as any;
  const planB = wfB.workflow?.stages?.find((s: any) => s.id === 'plan');
  console.log('Р2-сервер · этап «plan» после наследования:', JSON.stringify(planB), 'gates', JSON.stringify(wfB.workflow?.gates), 'confirmedVersion', wfB.workflow?.confirmedVersion);
  expect(planB?.approval, 'новое требование согласования взято из шаблона').toBe(true);
  expect(planB?.show, 'наследованный show=false не запечатан: показ остался включённым').toBe(true);

  // (3) Старый запрос (тело без поля gates) — прежнее поведение: 200, без оверрайдов.
  const epicC = await newEpic('QA2 · старый запрос без gates');
  const legacy = await request.post(`/api/tasks/${epicC}/workflow/confirm`, {
    headers: { ...auth.headers, 'Content-Type': 'application/json' },
    data: { templateId: tplId },
  });
  expect(legacy.status(), 'старый запрос (без gates) принят').toBe(200);
  const wfC = await (await request.get(`/api/tasks/${epicC}`, { headers: auth.headers })).json() as any;
  expect(wfC.workflow?.gates ?? null, 'старый запрос: оверрайдов нет').toBeNull();

  // (4) 409 route_gates_frozen: подтверждённый маршрут + новые гейты → 409, маршрут не затёрт.
  const frozen = await request.post(`/api/tasks/${epicC}/workflow/confirm`, {
    headers: { ...auth.headers, 'Content-Type': 'application/json' },
    data: { templateId: tplId, gates: { plan: { approval: true } } },
  });
  const frozenBody = await frozen.text();
  console.log('Р2-сервер · повторный confirm с gates →', frozen.status(), frozenBody.slice(0, 200));
  expect(frozen.status(), 'повторный confirm с гейтами на подтверждённом маршруте → 409').toBe(409);
  expect(frozenBody, 'ответ называет route_gates_frozen').toContain('route_gates_frozen');
  const wfC2 = await (await request.get(`/api/tasks/${epicC}`, { headers: auth.headers })).json() as any;
  expect(wfC2.workflow?.gates ?? null, 'маршрут не затёрт гейтами после 409').toBeNull();
});

// ── К4. Участник общего проекта: результат в чате и карточке задачи, права нет ───────────

test('К4 · участник общего проекта: результат в чате и карточке задачи, решение недоступно', async ({ page }) => {
  test.setTimeout(240_000);
  let decisionCalls = 0;
  page.on('request', r => { if (r.url().includes('stage-decision')) decisionCalls++; });
  const errors = await openApp(page, `/#/project/${IDS.projectB}/chat/${IDS.chatB.id}`, 1280, 'light', readerToken);

  // Результат в чате: карточка видна участнику. Права согласования у него нет: пока
  // результат ждёт решения — кнопка заперта с подписью «решает владелец»; после решения
  // владельца кнопок нет вовсе. Оба состояния равноценны для проверки «решать нельзя».
  const card = page.locator('[data-testid="stage-result-card"]').filter({ hasText: 'План B' }).first();
  await expect(card, 'участник видит карточку результата в чате').toBeVisible({ timeout: 20000 });
  const approve = card.getByTestId('stage-result-approve');
  const state = await card.getByTestId('stage-result-state').innerText();
  console.log('К4 · состояние карточки «План B» у участника:', state);
  if (await approve.count()) {
    await expect(approve, 'кнопка решения недоступна участнику').toBeDisabled();
    await expect(card.getByTestId('stage-result-owner-only'), 'подпись «решает владелец»').toBeVisible();
    await approve.click({ force: true });
    await page.waitForTimeout(800);
    expect(decisionCalls, 'POST решения от участника не ушёл').toBe(0);
  } else {
    expect(state, 'решение по «Плану B» уже принято владельцем').toBe('согласовано');
  }
  await page.screenshot({ path: `${SHOTS}/k4-qa2-participant-chat-1280.png`, fullPage: false });

  // Ошибки консоли на странице чата участника: 403/404 допустимы (нет прав решать, часть
  // данных закрыта), остальное — дефект.
  const readerUnexpected = errors.filter(e => !/status of (403|404)/.test(e));
  expect(readerUnexpected, 'ошибок консоли у участника нет (кроме ожидаемых 403/404)').toEqual([]);

  // Результат в карточке задачи: задача доступна и содержит итог.
  const taskRes = await request.get(`/api/tasks/${IDS.tasks.planB.id}`, { headers: { Authorization: `Bearer ${readerToken}` } });
  expect(taskRes.status(), 'карточка задачи участнику доступна').toBe(200);
  const taskBody = await taskRes.json() as any;
  expect(String(taskBody.resultMarkdown ?? ''), 'в карточке задачи виден результат').toContain('План B');

  // «Планы и макеты» (страница фичи) участнику недоступно — принятое ограничение e3118f83,
  // не дефект круга: фиксируем факт.
  const featureRes = await request.get(`/api/tasks/features/${IDS.epics.B}`, { headers: { Authorization: `Bearer ${readerToken}` } });
  console.log('К4 · «Планы и макеты» участнику: API /features →', featureRes.status(), (await featureRes.text()).slice(0, 120));
  expect(featureRes.status(), 'участнику общего проекта страница фичи недоступна (принятое ограничение)').toBe(404);
  await openApp(page, `/#/project/${IDS.projectB}/feature/${IDS.epics.B}?qa=${Date.now()}`, 1280, 'light', readerToken);
  await expect(page.getByText(/Фичи больше нет|Эпик удалён/).first(),
    'участнику показан пустой экран вместо материалов').toBeVisible({ timeout: 15000 });
  await page.screenshot({ path: `${SHOTS}/k4-qa2-participant-feature-1280.png`, fullPage: false });

  // Права решения на СВОЁМ плане (не зависит от состояния фикстуры): участнику общего
  // проекта сервер отказывает в решении (403), владельцу — принимает и пишет решение.
  const ownerHeaders = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  const epic = await (await request.post(`/api/projects/${IDS.projectB}/tasks`, {
    headers: ownerHeaders, data: { title: 'QA2 · права решения', role: 'feature' },
  })).json() as any;
  const route = await request.post(`/api/tasks/${epic.id}/workflow/confirm`, {
    headers: ownerHeaders, data: { templateId: IDS.templates.tplB },
  });
  expect(route.status(), 'маршрут своей фичи подтверждён').toBe(200);
  const plan = await (await request.post(`/api/projects/${IDS.projectB}/tasks`, {
    headers: ownerHeaders, data: { title: 'QA2 · план для проверки прав', featureId: epic.id, role: 'plan' },
  })).json() as any;
  await request.put(`/api/tasks/${plan.id}`, {
    headers: ownerHeaders, data: { status: 'done', resultMarkdown: '# План для проверки прав\n\nИтог.' },
  });
  const denied = await request.post(`/api/tasks/${plan.id}/stage-decision`, {
    headers: { Authorization: `Bearer ${readerToken}`, 'Content-Type': 'application/json' },
    data: { version: 1, decision: 'approved' },
  });
  console.log('К4 · участник шлёт решение по чужой фиче →', denied.status(), (await denied.text()).slice(0, 160));
  expect(denied.status(), 'участнику общего проекта решение запрещено сервером').toBe(403);

  // У владельца согласование работает — в интерфейсе: плашка «Согласовать» на своей
  // странице фичи («Планы и макеты») доступна и даёт «согласовано».
  const ownerErrors = await openApp(page, `/#/project/${IDS.projectB}/feature/${epic.id}?qa=${Date.now()}`, 1280, 'light');
  const materials = page.getByRole('tab', { name: /Материалы/ });
  if (await materials.count()) await materials.first().click({ timeout: 20000 });
  await page.waitForTimeout(1200);
  const plate = page.getByTestId('stage-decision-plate').filter({ hasText: 'QA2 · план для проверки прав' }).first();
  await expect(plate, 'у владельца видна плашка решения своего плана').toBeVisible({ timeout: 15000 });
  await expect(plate.getByTestId('plate-approve'), 'кнопка «Согласовать» у владельца доступна').toBeEnabled();
  await plate.getByTestId('plate-approve').click({ timeout: 10000 });
  await expect(plate.getByTestId('plate-pending-badge'), 'плашка погасла после решения').toHaveCount(0, { timeout: 15000 });
  const decided = await (await request.get(`/api/tasks/${plan.id}`, { headers: ownerHeaders })).json() as any;
  console.log('К4 · после решения владельца в UI состояние задачи:', decided.stageDecision?.state);
  expect(decided.stageDecision?.state, 'решение владельца записано').toBe('approved');
  await page.screenshot({ path: `${SHOTS}/k4-qa2-owner-plate-approved-1280.png`, fullPage: false });

  // Ошибки консоли на странице фичи владельца: тот же фильтр 403/404, что и в финальной
  // проверке этого теста (см. конец К4).
  const ownerUnexpectedPlate = ownerErrors.filter(e => !/status of (403|404)/.test(e));
  expect(ownerUnexpectedPlate, 'ошибок консоли на странице фичи владельца нет (кроме ожидаемых 403/404)').toEqual([]);

  const ownerErrors2 = await openApp(page, `/#/project/${IDS.projectB}/chat/${IDS.chatB.id}`, 1280, 'light');
  const ownerCard = page.locator('[data-testid="stage-result-card"]').filter({ hasText: 'План B' }).first();
  await expect(ownerCard, 'владелец видит карточку').toBeVisible({ timeout: 20000 });
  const ownerApprove = ownerCard.getByTestId('stage-result-approve');
  if (await ownerApprove.count()) {
    await expect(ownerApprove, 'у владельца кнопка решения доступна').toBeEnabled();
    await ownerApprove.click({ timeout: 10000 });
    await expect(ownerCard.getByTestId('stage-result-state'), 'после решения владельца — «согласовано»').toHaveText('согласовано', { timeout: 10000 });
    await expect(ownerCard.getByTestId('stage-result-approve'), 'кнопок решения больше нет').toHaveCount(0);
  }
  await page.screenshot({ path: `${SHOTS}/k4-qa2-owner-approved-1280.png`, fullPage: false });
  const ownerUnexpected = ownerErrors2.filter(e => !/status of (403|404)/.test(e));
  expect(ownerUnexpected, 'ошибок консоли нет (кроме ожидаемых 403/404)').toEqual([]);
});
