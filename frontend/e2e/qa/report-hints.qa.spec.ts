import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import { api, collectConsoleErrors, login, type Api } from './helpers';

// QA фичи 446f75cc «Подсказки оркестратору после доклада»: блок «Тексты этапа» в
// редакторе процесса (студия персон → проект → «Процессы фичи»), макет stage-texts-v2
// (общий текст + варианты по исходам + предпросмотр), живая связка сохранения/предпросмотра
// через REST, тумблер Tasks:ReportHints:Enabled (дефолт выключен), 360/1280 в обеих темах,
// конфликт 409, очистка с отменой, режим поиска у review и подписи-исключения.

const PREFIX = 'qa-hints-';
test.describe.configure({ mode: 'serial' });

let request: APIRequestContext;
let token: string;
let client: Api;
let project: any;
let sourceTemplate: any;
let tplUiName: string;
let tplUiId: string;
let tplApiId: string;
let tplVarId: string;
let tplParityName: string;
let tplParityId: string;
let tplSearchId: string;

// Копия встроенного full-cycle под своим id/именем: проектные шаблоны, не задеваем общие.
function makeTemplate(suffix: string, stamp: number): any {
  const tpl = JSON.parse(JSON.stringify(sourceTemplate));
  tpl.id = `${PREFIX}t-${suffix}-${stamp}`;
  tpl.name = `${PREFIX}шаблон ${suffix} ${stamp}`;
  tpl.builtInKey = null;
  tpl.basedOn = null;
  return tpl;
}

// Ошибки консоли песочницы (ERR_NETWORK_CHANGED на пачке динамических чанков) — не продукт.
function meaningfulErrors(errors: string[]): string[] {
  return errors.filter(e => !e.includes('ERR_NETWORK_CHANGED'));
}

test.beforeAll(async ({ playwright, baseURL }) => {
  request = await playwright.request.newContext({ baseURL });
  token = await login(request);
  client = api(request, token);

  const stamp = Date.now();
  project = await client.post<any>('/api/projects', {
    name: `${PREFIX}p-${stamp}`, rootPath: `/tmp/${PREFIX}${stamp}`, createDirectory: true,
  });
  const list = await client.get<any[]>('/api/workflow-templates');
  sourceTemplate = list.find(e => e.template.id === 'builtin-full-cycle')!.template;

  // Проектные шаблоны: REST-тесты портят свой, UI берёт чистый.
  const tplUi = makeTemplate('ui', stamp);
  const tplApi = makeTemplate('api', stamp);
  const tplVar = makeTemplate('var', stamp);
  tplUiId = tplUi.id;
  tplUiName = tplUi.name;
  tplApiId = tplApi.id;
  tplVarId = tplVar.id;

  // Паритетный шаблон: все роли, два review (обычный и режим поиска).
  tplParityName = `${PREFIX}шаблон parity ${stamp}`;
  tplParityId = `${PREFIX}t-parity-${stamp}`;
  const parityTpl = {
    id: tplParityId, name: tplParityName, description: 'паритет ключей исходов',
    stages: parityStages(),
  };

  // Шаблон для переключателя режима поиска у review: поиск + обычная проверка, чисто.
  tplSearchId = `${PREFIX}t-search-${stamp}`;
  const searchTpl = {
    id: tplSearchId, name: `${PREFIX}шаблон поиск ${stamp}`, description: 'режим поиска у review',
    stages: [
      { id: 'search', role: 'review', title: 'Поиск', noVerdict: true, presence: 'on' },
      { id: 'review', role: 'review', title: 'Проверка', presence: 'on' },
    ],
  };

  for (const t of [tplUi, tplApi, tplVar, parityTpl, searchTpl]) {
    const created = await client.post<any>(`/api/workflow-templates?projectId=${project.id}`, t);
    expect(created.id).toBe(t.id);
  }
});

test.afterAll(async () => {
  for (const id of [tplUiId, tplApiId, tplVarId, tplParityId, tplSearchId]) {
    if (id) await client.del(`/api/workflow-templates/${id}?projectId=${project?.id}`);
  }
  if (project?.id) await client.del(`/api/projects/${project.id}`);
  await request?.dispose();
});

// Этап-цепочка паритетного шаблона: все роли, два review (обычный и режим поиска),
// два review различаются Title (повтор роли), step с линией, NonSkippable (step/final/merge) — on.
function parityStages(): any[] {
  return [
    { id: 'interview', role: 'interview', presence: 'optional' },
    { id: 'cut', role: 'cut', presence: 'on', after: ['interview'] },
    { id: 'design', role: 'design', presence: 'optional', after: ['cut'] },
    { id: 'plan', role: 'plan', presence: 'on', after: ['design'] },
    { id: 'step-back', role: 'step', lane: 'back', presence: 'on', after: ['plan'] },
    { id: 'search', role: 'review', title: 'Поиск', noVerdict: true, presence: 'on', after: ['step-back'] },
    { id: 'review', role: 'review', title: 'Проверка', presence: 'on', after: ['search'] },
    { id: 'qa', role: 'qa', presence: 'optional', after: ['review'] },
    { id: 'final', role: 'final', presence: 'on', after: ['qa'] },
    { id: 'merge', role: 'merge', presence: 'on', after: ['final'] },
  ];
}

// ── 1. Живая связка фронт↔бэк через REST (c3) ───────────────────────────────────────────

test('сохранение: 600 знаков + краевой пробел проходит, 601 после trim — 400, предпросмотр совпадает с сохранением', async () => {
  const got = await client.get<any>(`/api/workflow-templates/${tplApiId}?projectId=${project.id}`);
  const idx = got.stages.findIndex((s: any) => s.role !== 'merge');
  expect(idx, 'в шаблоне есть этап, отличный от merge').toBeGreaterThanOrEqual(0);

  // 600 значащих знаков + краевой пробел: сырая строка 601, после trim — 600 → сохраняется.
  const text600 = 'А'.repeat(600);
  const save = { ...got, stages: got.stages.map((s: any, i: number) => i === idx ? { ...s, onReportPrompt: `${text600} ` } : s), expectedVersion: got.version };
  const saved = await client.put<any>(`/api/workflow-templates/${tplApiId}?projectId=${project.id}`, save);
  expect(saved.stages[idx].onReportPrompt, 'краевой пробел срезан, 600 знаков сохранены').toBe(text600);

  const reread = await client.get<any>(`/api/workflow-templates/${tplApiId}?projectId=${project.id}`);
  expect((reread.stages[idx].onReportPrompt ?? '').length, 'длина сохранённого — ровно 600').toBe(600);

  // 601 после trim — 400 с понятным текстом.
  const bad = { ...reread, stages: reread.stages.map((s: any, i: number) => i === idx ? { ...s, onReportPrompt: 'Б'.repeat(601) } : s), expectedVersion: reread.version };
  const r = await request.put(`/api/workflow-templates/${tplApiId}?projectId=${project.id}`, {
    headers: { Authorization: `Bearer ${token}` },
    data: bad,
  });
  expect(r.status(), '601 знак после trim — отказ валидации').toBe(400);
  const errText = JSON.stringify(await r.json());
  expect(errText).toContain('Оркестратору после доклада');
  expect(errText).toContain('длиннее 600');

  // Предпросмотр на сохранённом значении: текст этапа целиком в ответе сервера.
  const stage = reread.stages[idx];
  const preview = await client.post<any>('/api/workflow-templates/report-hint-preview', {
    role: stage.role,
    stageId: stage.id || stage.role,
    title: stage.title ?? null,
    lane: stage.lane ?? null,
    onReportPrompt: reread.stages[idx].onReportPrompt,
    sample: 'done',
  });
  expect(preview.text, 'предпросмотр отдаёт тот же текст, что сохранён').toContain(text600);
  expect(preview.text).toContain('### Подсказка по докладу');

  // Предпросмотр подчиняется тому же лимиту: 601 → 400.
  const rv = await request.post('/api/workflow-templates/report-hint-preview', {
    headers: { Authorization: `Bearer ${token}` },
    data: {
      role: stage.role, stageId: stage.id || stage.role, title: stage.title ?? null,
      lane: stage.lane ?? null, onReportPrompt: 'Б'.repeat(601), sample: 'done',
    },
  });
  expect(rv.status(), 'предпросмотр с 601 — тот же 400, что у сохранения').toBe(400);
});

// ── 1b. Варианты по исходам: PUT → GET, 400 с именем варианта, 601 после trim, preview ──

test('варианты по исходам: PUT → GET, 400 называет вариант, 601 после trim, предпросмотр и источники', async () => {
  let cur = await client.get<any>(`/api/workflow-templates/${tplVarId}?projectId=${project.id}`);
  const stepIdx = cur.stages.findIndex((s: any) => s.role === 'step');
  const reviewIdx = cur.stages.findIndex((s: any) => s.role === 'review');
  const planIdx = cur.stages.findIndex((s: any) => s.role === 'plan');
  expect(stepIdx, 'в шаблоне есть step').toBeGreaterThanOrEqual(0);
  expect(reviewIdx, 'в шаблоне есть review').toBeGreaterThanOrEqual(0);
  expect(planIdx, 'в шаблоне есть plan').toBeGreaterThanOrEqual(0);

  const doneText = 'Текст для сданного шага';
  const reworkText = 'Текст для сданной доработки';
  const returnedText = 'Текст для возврата';
  const commonText = 'Общий текст реакции';
  const mapStage = (idx: number, patch: any) =>
    cur.stages.map((s: any, i: number) => (i === idx ? { ...s, ...patch } : s));
  const rawPut = async (stages: any[]) => {
    const r = await request.put(`/api/workflow-templates/${tplVarId}?projectId=${project.id}`, {
      headers: { Authorization: `Bearer ${token}` },
      data: { ...cur, stages, expectedVersion: cur.version },
    });
    let body: any = {};
    try { body = await r.json(); } catch { /* пустое тело */ }
    return { status: r.status(), body, text: JSON.stringify(body) };
  };

  // PUT с вариантами: step — done/rework_done (у rework_done края), review — returned + общий.
  const saved = await client.put<any>(`/api/workflow-templates/${tplVarId}?projectId=${project.id}`, {
    ...cur,
    stages: cur.stages.map((s: any, i: number) => {
      if (i === stepIdx) return { ...s, onReportPromptsByOutcome: { done: doneText, rework_done: `  ${reworkText}  ` } };
      if (i === reviewIdx) return { ...s, onReportPrompt: commonText, onReportPromptsByOutcome: { returned: returnedText } };
      return s;
    }),
    expectedVersion: cur.version,
  });
  expect(saved.stages[stepIdx].onReportPromptsByOutcome, 'края значения варианта срезаны').toEqual({ done: doneText, rework_done: reworkText });

  cur = await client.get<any>(`/api/workflow-templates/${tplVarId}?projectId=${project.id}`);
  expect(cur.stages[stepIdx].onReportPromptsByOutcome, 'повторный GET возвращает варианты').toEqual({ done: doneText, rework_done: reworkText });
  expect(cur.stages[reviewIdx].onReportPrompt).toBe(commonText);
  expect(cur.stages[reviewIdx].onReportPromptsByOutcome).toEqual({ returned: returnedText });

  // 400 называет вариант: неизвестный ключ.
  let r = await rawPut(mapStage(stepIdx, { onReportPromptsByOutcome: { magic: 'x' } }));
  expect(r.status, 'неизвестный ключ варианта — 400').toBe(400);
  expect(r.text).toContain('неизвестный ключ исхода «magic»');

  // 400 называет вариант: ключ не допустим для роли.
  r = await rawPut(mapStage(stepIdx, { onReportPromptsByOutcome: { accepted: 'x' } }));
  expect(r.status, 'ключ чужой роли — 400').toBe(400);
  expect(r.text).toContain('ключ исхода «accepted» не допустим для роли «step»');

  // 400 называет вариант: у роли без исходов (plan) любой ключ — отказ.
  r = await rawPut(mapStage(planIdx, { onReportPromptsByOutcome: { done: 'x' } }));
  expect(r.status, 'ключ у роли без исходов — 400').toBe(400);
  expect(r.text).toContain('у роли «plan» исходов нет');
  expect(r.text).toContain('«done»');

  // 601 после trim у варианта — 400 с именем ключа (края маскируют длину в сырой строке).
  r = await rawPut(mapStage(stepIdx, { onReportPromptsByOutcome: { done: ` \n ${'Б'.repeat(601)} \n ` } }));
  expect(r.status, '601 после trim у варианта — 400').toBe(400);
  expect(r.text).toContain('текст исхода «done» длиннее 600');

  // 600 после trim с краевыми пробелами — проходит, сохраняется ровно 600.
  const text600 = 'В'.repeat(600);
  const saved600 = await client.put<any>(`/api/workflow-templates/${tplVarId}?projectId=${project.id}`, {
    ...cur,
    stages: mapStage(stepIdx, { onReportPromptsByOutcome: { done: ` \n ${text600} \n ` } }),
    expectedVersion: cur.version,
  });
  expect(saved600.stages[stepIdx].onReportPromptsByOutcome.done.length, 'ровно 600 после trim').toBe(600);
  cur = await client.get<any>(`/api/workflow-templates/${tplVarId}?projectId=${project.id}`);
  expect(cur.stages[stepIdx].onReportPromptsByOutcome.done).toBe(text600);

  // Режим поиска у review: допустим только search; чужой ключ — 400.
  const savedSearch = await client.put<any>(`/api/workflow-templates/${tplVarId}?projectId=${project.id}`, {
    ...cur,
    stages: mapStage(reviewIdx, {
      noVerdict: true,
      onReportPromptsByOutcome: { search: 'Поиск завершён, проверка обязательна' },
    }),
    expectedVersion: cur.version,
  });
  expect(savedSearch.stages[reviewIdx].onReportPromptsByOutcome).toEqual({ search: 'Поиск завершён, проверка обязательна' });
  cur = await client.get<any>(`/api/workflow-templates/${tplVarId}?projectId=${project.id}`);
  r = await rawPut(mapStage(reviewIdx, { onReportPromptsByOutcome: { done: 'x' } }));
  expect(r.status, 'review в режиме поиска принимает только search').toBe(400);
  expect(r.text).toContain('ключ исхода «done» не допустим для роли «review»');

  // Вернуть обычный review для предпросмотра: returned + общий.
  const restored = await client.put<any>(`/api/workflow-templates/${tplVarId}?projectId=${project.id}`, {
    ...cur,
    stages: mapStage(reviewIdx, {
      noVerdict: null, onReportPrompt: commonText, onReportPromptsByOutcome: { returned: returnedText },
    }),
    expectedVersion: cur.version,
  });
  expect(restored.stages[reviewIdx].noVerdict ?? null).toBeNull();
  cur = await client.get<any>(`/api/workflow-templates/${tplVarId}?projectId=${project.id}`);

  // Предпросмотр: три источника — из исхода, из общего, без текста.
  const pvOutcome = await client.post<any>('/api/workflow-templates/report-hint-preview', {
    role: 'review', stageId: 'review', noVerdict: false, onReportPrompt: commonText,
    onReportPromptsByOutcome: { returned: returnedText }, outcome: 'returned',
  });
  expect(pvOutcome.source, 'свой вариант исхода — источник «из исхода»').toBe('outcome');
  expect(pvOutcome.outcome).toBe('returned');
  expect(pvOutcome.text).toContain(returnedText);
  expect(typeof pvOutcome.deliveryEnabled, 'deliveryEnabled — boolean из тумблера').toBe('boolean');

  const pvStage = await client.post<any>('/api/workflow-templates/report-hint-preview', {
    role: 'review', stageId: 'review', onReportPrompt: commonText,
    onReportPromptsByOutcome: { returned: returnedText }, outcome: 'accepted_with_remarks',
  });
  expect(pvStage.source, 'без своего варианта — источник «из общего»').toBe('stage');
  expect(pvStage.text).toContain(commonText);
  expect(pvStage.text).not.toContain(returnedText);

  const pvBase = await client.post<any>('/api/workflow-templates/report-hint-preview', {
    role: 'review', stageId: 'review', onReportPrompt: '', onReportPromptsByOutcome: {},
    outcome: 'accepted_with_remarks',
  });
  expect(pvBase.source, 'оба текста пусты — источник «без текста»').toBe('base');
  expect(pvBase.text).not.toContain(commonText);

  // Предпросмотр с 601 у варианта (после trim) — 400 с именем ключа.
  const rp = await request.post('/api/workflow-templates/report-hint-preview', {
    headers: { Authorization: `Bearer ${token}` },
    data: {
      role: 'review', stageId: 'review',
      onReportPromptsByOutcome: { returned: ` \n ${'Б'.repeat(601)} \n ` }, outcome: 'returned',
    },
  });
  expect(rp.status(), '601 у варианта в предпросмотре — 400').toBe(400);
  expect(JSON.stringify(await rp.json())).toContain('исхода «returned»');
});

test('предпросмотр: deliveryEnabled — фактическое значение тумблера, текст приходит при любом', async () => {
  const r = await client.post<any>('/api/workflow-templates/report-hint-preview', {
    role: 'step', stageId: 'step', outcome: 'done',
    onReportPromptsByOutcome: { done: 'маркер-превью' },
  });
  console.log(`DELIVERY-API: ${JSON.stringify({ deliveryEnabled: r.deliveryEnabled, source: r.source })}`);
  expect(typeof r.deliveryEnabled).toBe('boolean');
  expect(r.source).toBe('outcome');
  expect(r.text).toContain('маркер-превью');
});

// ── 2. Тумблер доставки: дефолт выключен (c4) ───────────────────────────────────────────

test('тумблер Tasks:ReportHints:Enabled по умолчанию выключен', () => {
  const appsettings = readFileSync(
    fileURLToPath(new URL('../../../backend/ClaudeHomeServer/appsettings.json', import.meta.url)),
    'utf8',
  );
  expect(JSON.parse(appsettings).Tasks?.ReportHints?.Enabled, 'дефолт конфига — false до итога пилота').toBe(false);
});

// ── 3. Стенд: блок «Тексты этапа» (c2) ─────────────────────────────────────────────────
//
// Этап берётся step («Этап «Шаг»»): в макете stage-texts-v2 радиогруппа «Редактировать
// текст для…» и секция предпросмотра есть только у ролей с исходами — у interview
// (первый этап full-cycle) секции нет вовсе. Замеры: переполнение, подписи, тач-цели,
// ширина панели (540 на 1280, весь экран 360 с содержимым 336 на телефоне), темы.

async function enterApp(page: Page, opts: { theme?: 'light' | 'dark'; width: number }): Promise<string[]> {
  const errors = collectConsoleErrors(page);
  await page.context().addInitScript(tk => localStorage.setItem('cc_token', tk as string), token);
  if (opts.theme) {
    await page.context().addInitScript(t => localStorage.setItem('theme-mode', t as string), opts.theme);
  }
  await page.context().addInitScript(p => localStorage.setItem('cc_open_project', JSON.stringify(p)), project);
  await page.setViewportSize({ width: opts.width, height: 900 });
  let lastErr: unknown;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await page.goto('/#/personas');
      // Старая навигация — рельс с «Командным центром» и «Процессами фичи»;
      // новая мобильная (b2655510) — карман каталога персон. Ждём любой из входов.
      await page.getByRole('button', { name: /Командный центр|Процессы фичи|Открыть каталог персон/ }).first()
        .waitFor({ state: 'visible', timeout: 20_000 });
      return errors;
    } catch (e) {
      lastErr = e;
      await page.waitForTimeout(800);
    }
  }
  throw lastErr;
}

async function openTemplate(page: Page, tplName: string, width: number): Promise<void> {
  if (width < 1000) {
    // Новая мобильная навигация (b2655510): в студии персон обзор раздела без «Командного
    // центра» и TeamHub, а у рабочей области проекта новая шапка без меню «Ещё» —
    // «Процессы фичи» открываются из списка проектов: проект → «К проектам» → «⋮» →
    // «Настройки» → «Процессы» → «Открыть в окне». Старая навигация идёт через рельс.
    const newMobileNav = await page.locator('button[aria-label="Открыть каталог персон"]').count() > 0;
    if (newMobileNav) {
      await page.goto(`/#/project/${project.id}`);
      // Смена только hash не перемонтирует приложение — перезагружаем, чтобы диплинк
      // проекта разобрался с нуля (как открытие в новой вкладке).
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.locator('[data-testid="mobile-header"]').waitFor({ state: 'visible', timeout: 20_000 });
      await page.getByRole('button', { name: 'К проектам' }).first().click();
      const row = page.getByText(project.name, { exact: true })
        .locator('xpath=ancestor::div[.//button[@title="Действия"]][1]');
      await expect(row, 'карточка проекта в списке проектов').toBeVisible();
      await row.locator('button[title="Действия"]').click();
      await page.getByRole('menuitem', { name: 'Настройки', exact: true }).click();
      const processes = page.getByRole('button', { name: /Процессы/ }).first();
      await expect(processes).toBeVisible();
      await processes.click();
      await page.getByRole('button', { name: 'Открыть в окне' }).click();
      const editorModal = page.locator('.cc-overlay').filter({ hasText: `Процессы · ${project.name}` });
      await expect(editorModal).toBeVisible();
      // Имя шаблона есть и в фоновой секции «Процессы» диалога настроек — кликаем в окне редактора.
      await editorModal.getByRole('button', { name: new RegExp(tplName) }).first().click();
      await expect(page.locator('[data-stage-index="0"]')).toBeVisible();
      return;
    }
    await page.getByRole('button', { name: /Командный центр/ }).click();
  }
  const openProcesses = page.getByRole('button', { name: 'Процессы фичи' });
  await expect(openProcesses).toBeVisible();
  await openProcesses.click();
  await expect(page.getByText(`Процессы · ${project.name}`)).toBeVisible();
  await page.getByRole('button', { name: new RegExp(tplName) }).first().click();
  await expect(page.locator('[data-stage-index="0"]')).toBeVisible();
}

async function openStageIndex(page: Page, index: number): Promise<void> {
  await page.locator(`[data-stage-index="${index}"] button[aria-label^="Этап "]`).click();
  await expect(page.locator('[data-stage-settings]')).toBeVisible();
}

async function closeStage(page: Page, width: number): Promise<void> {
  const drawer = page.locator('[data-stage-settings]');
  if (width < 1000) await drawer.getByRole('button', { name: 'Готово' }).click();
  else await drawer.locator('button[aria-label="Закрыть настройку этапа"]').click();
  await expect(drawer).toBeHidden();
}

async function openStageTexts(page: Page, theme: 'light' | 'dark', width: number): Promise<string[]> {
  const errors = await enterApp(page, { theme, width });
  await openTemplate(page, tplUiName, width);
  await page.locator('button[aria-label="Этап «Шаг»"]').click();
  await expect(page.locator('[data-stage-settings]')).toBeVisible();
  await expect(page.getByText('Тексты этапа', { exact: true })).toBeVisible();
  return errors;
}

const STAGE_TEXT_METRICS = () => {
  const drawer = document.querySelector('[data-stage-settings]') as HTMLElement | null;
  if (!drawer) return null;
  const heading = [...drawer.querySelectorAll('div')]
    .find(el => (el.textContent ?? '').trim() === 'Тексты этапа') as HTMLElement | undefined;
  const wantedLabels = ['Исполнителю при постановке', 'Общий текст', 'Сдан шаг'];
  const labels = [...drawer.querySelectorAll('label')]
    .filter(l => wantedLabels.includes((l.textContent ?? '').trim()))
    .map(l => ({
      text: (l.textContent ?? '').trim(),
      scrollWidth: l.scrollWidth,
      clientWidth: l.clientWidth,
      height: Math.round(l.getBoundingClientRect().height * 10) / 10,
    }));
  // Замер — контролы блока «Тексты этапа»: оба поля, варианты, поле варианта, очистка,
  // выбор примера и кнопка предпросмотра.
  const selectors = [
    '[aria-label="Исполнителю при постановке"]',
    '[aria-label="Оркестратору после доклада: общий текст"]',
    '[data-outcome-key]',
    '[aria-label="Оркестратору после доклада: Сдан шаг"]',
    '[data-testid="clear-outcome"]',
    '[aria-label="Пример исхода"]',
    '[data-testid="report-hint-preview"]',
  ];
  const seen = new Set<Element>();
  const els: Element[] = [];
  for (const sel of selectors) {
    for (const el of Array.from(drawer.querySelectorAll(sel))) {
      if (!seen.has(el)) { seen.add(el); els.push(el); }
    }
  }
  const controls = els.map(el => {
    const r = el.getBoundingClientRect();
    return {
      tag: el.tagName.toLowerCase(),
      name: el.getAttribute('aria-label') ?? (el.getAttribute('data-outcome-key') ?? (el.textContent ?? '').trim().slice(0, 40)),
      w: Math.round(r.width * 10) / 10,
      h: Math.round(r.height * 10) / 10,
    };
  });
  const radios = [...drawer.querySelectorAll('[data-outcome-key]')].map(el => ({
    key: el.getAttribute('data-outcome-key'),
    scrollWidth: el.scrollWidth,
    clientWidth: el.clientWidth,
    w: Math.round(el.getBoundingClientRect().width * 10) / 10,
    h: Math.round(el.getBoundingClientRect().height * 10) / 10,
  }));
  const asideRect = drawer.getBoundingClientRect();
  const scroller = drawer.lastElementChild as HTMLElement | null;
  let contentW: number | null = null;
  let scrollOverflow: number | null = null;
  if (scroller) {
    const cs = getComputedStyle(scroller);
    contentW = Math.round(
      (scroller.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight)) * 10,
    ) / 10;
    scrollOverflow = scroller.scrollWidth - scroller.clientWidth;
  }
  const resultLabel = [...drawer.querySelectorAll('span')]
    .find(s => (s.textContent ?? '').trim() === 'Пример для оркестратора · Только чтение');
  const resultBox = resultLabel?.parentElement as HTMLElement | undefined;
  const resultOverflow = resultBox ? resultBox.scrollWidth - resultBox.clientWidth : null;
  return {
    docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    drawerW: Math.round(asideRect.width * 10) / 10,
    contentW,
    scrollOverflow,
    resultOverflow,
    theme: document.documentElement.dataset.theme,
    headingWidth: heading ? { scrollWidth: heading.scrollWidth, clientWidth: heading.clientWidth } : null,
    labels,
    controls,
    radios,
  };
};

for (const theme of ['light', 'dark'] as const) {
  for (const width of [360, 1280]) {
    test(`стенд ${width}px ${theme}: stage-texts-v2 — счётчики, 601 варианта, очистка с отменой, предпросмотр, замеры`, async ({ page }) => {
      const errors = await openStageTexts(page, theme, width);
      const drawer = page.locator('[data-stage-settings]');

      await expect(page.getByText('Оркестратору после доклада', { exact: true })).toBeVisible();
      await expect(page.getByText('Редактировать текст для…', { exact: true })).toBeVisible();
      await expect(page.locator('label', { hasText: 'Исполнителю при постановке' })).toBeVisible();
      await expect(page.locator('label', { hasText: 'Общий текст' })).toBeVisible();

      const radios = page.locator('[role="radio"][data-outcome-key]');
      await expect(radios).toHaveCount(2);
      await expect(page.locator('[role="radio"][data-outcome-key="done"]')).toHaveAttribute('aria-checked', 'true');
      await expect(page.locator('[role="radio"][data-outcome-key="rework_done"]')).toHaveAttribute('aria-checked', 'false');

      const commonCounter = page.locator('[data-outcome-counter="common"]');
      const doneCounter = page.locator('[data-outcome-counter="done"]');
      await expect(commonCounter).toHaveText('0/600');
      await expect(doneCounter).toHaveText('0/600');
      await expect(page.locator('[data-outcome-counter="rework_done"]')).toHaveText('0/600');
      await expect(page.getByText(/Не задано — берётся общий текст/)).toBeVisible();

      const clearBtn = page.locator('[data-testid="clear-outcome"]');
      await expect(clearBtn).toBeDisabled();

      const commonField = page.getByRole('textbox', { name: 'Оркестратору после доклада: общий текст' });
      const variantField = page.getByRole('textbox', { name: 'Оркестратору после доклада: Сдан шаг' });
      await expect(variantField).toBeVisible();

      // 501 — рекомендация 500, 601 — ошибка общего текста и предпросмотр закрыт.
      await commonField.fill('А'.repeat(501));
      await expect(commonCounter).toHaveText('501/600');
      await expect(page.getByText('Лучше уложиться в 500 знаков. Сохранить можно.')).toBeVisible();
      await commonField.fill('А'.repeat(601));
      await expect(commonCounter).toHaveText('601/600');
      await expect(doneCounter, 'счётчик варианта не задет общим текстом').toHaveText('0/600');
      await expect(page.getByText('Сократите текст до 600 знаков. Лишних знаков: 1.')).toBeVisible();
      await expect(page.locator('[data-testid="report-hint-preview"]')).toHaveAttribute('aria-disabled', 'true');

      // Осмысленный общий текст + 601 в варианте: ошибка адресована варианту и его счётчику.
      const sampleCommon = `qa-общий-${width}-${theme}`;
      await commonField.fill(sampleCommon);
      await expect(commonCounter).toHaveText(`${sampleCommon.length}/600`);
      await variantField.fill('Б'.repeat(601));
      await expect(doneCounter).toHaveText('Ошибка · 601/600');
      await expect(page.locator('[data-outcome-counter="rework_done"]')).toHaveText('0/600');
      await expect(page.locator('[data-outcome-hint]')).toContainText('Сократите текст до 600 знаков. Лишних знаков: 1.');
      await expect(page.locator('[data-testid="report-hint-preview"]')).toHaveAttribute('aria-disabled', 'true');

      // Сводка ошибок редактора ссылается на вариант, сохранение закрыто.
      const reactionSummary = page.locator('[data-testid="reaction-error-summary"]');
      await expect(reactionSummary).toContainText('Исправьте поле «Сдан шаг», чтобы сохранить шаблон.');
      // Кнопка «Сохранить» именно в окне редактора шаблона: на мобиле под ним может
      // остаться фон со своей кнопкой «Сохранить».
      const editorSave = page.locator('.cc-overlay')
        .filter({ has: page.locator('[data-stage-index="0"]') })
        .getByRole('button', { name: 'Сохранить', exact: true });
      await expect(editorSave).toBeDisabled();

      // Валидный вариант: счётчик варианта, ошибка и сводка уходят.
      const sampleVariant = `qa-вариант-${width}-${theme}`;
      await variantField.fill(sampleVariant);
      await expect(doneCounter).toHaveText(`${sampleVariant.length}/600`);
      await expect(reactionSummary).toHaveCount(0);

      // Очистка с отменой: текст снимается, подсказка объясняет, отмена возвращает как было.
      await expect(clearBtn).toHaveText('Очистить вариант');
      await clearBtn.click();
      await expect(variantField).toHaveValue('');
      await expect(clearBtn).toHaveText('Отменить очистку');
      await expect(page.locator('[data-outcome-hint]')).toContainText('Вариант очищен. Не задано — берётся общий текст');
      await clearBtn.click();
      await expect(variantField).toHaveValue(sampleVariant);
      await expect(clearBtn).toHaveText('Очистить вариант');

      // Предпросмотр: подпись условности, список примеров как у вариантов роли.
      await expect(page.getByText('Пример, не реальная доставка')).toBeVisible();
      await expect(page.getByText('Посмотреть пример для исхода…')).toBeVisible();
      const sampleSelect = page.locator('select[aria-label="Пример исхода"]');
      const optionLabels = await sampleSelect.locator('option').evaluateAll(
        els => els.map(e => (e.textContent ?? '').trim()),
      );
      expect(optionLabels).toEqual(['Сдан шаг', 'Сдана доработка']);

      const previewBtn = page.locator('[data-testid="report-hint-preview"]');
      await previewBtn.click();
      await expect(drawer.getByText('Пример для оркестратора · Только чтение')).toBeVisible();
      const resultBox = drawer.locator('div').filter({ hasText: 'Пример для оркестратора · Только чтение' }).last();
      await expect(resultBox).toContainText('Источник: из исхода');
      await expect(resultBox).toContainText(sampleVariant);
      await expect(resultBox).toContainText('### Подсказка по докладу');

      // Состояние тумблера — по фактическому ответу сервера; плашка выключенной доставки
      // ровно тогда, когда доставка выключена (стенд OFF/ON прогоняется отдельно).
      const probe = await client.post<any>('/api/workflow-templates/report-hint-preview', {
        role: 'step', stageId: 'step', outcome: 'done',
        onReportPromptsByOutcome: { done: sampleVariant },
      });
      const deliveryEnabled = probe.deliveryEnabled === true;
      console.log(`DELIVERY ${width}/${theme}: ${JSON.stringify({ deliveryEnabled, source: probe.source })}`);
      const offWarning = drawer.getByText('Доставка выключена. Оркестратору ничего не будет доставлено.');
      if (deliveryEnabled) await expect(offWarning).toHaveCount(0);
      else await expect(offWarning).toBeVisible();

      // Смена примера убирает старый результат; исход без своего варианта берёт общий.
      await sampleSelect.selectOption('rework_done');
      await expect(drawer.getByText('Выберите исход и нажмите «Предпросмотр». Задача не создастся.')).toBeVisible();
      await previewBtn.click();
      await expect(resultBox).toContainText('Источник: из общего');
      await expect(resultBox).toContainText(sampleCommon);
      await expect(resultBox).not.toContainText(sampleVariant);

      // Общий очищен — источник «без текста», чужой вариант не подмешан.
      await commonField.fill('');
      await previewBtn.click();
      await expect(resultBox).toContainText('Источник: без текста');
      await expect(resultBox).not.toContainText(sampleVariant);

      // Правка текста сбрасывает показанный результат.
      await variantField.fill(`${sampleVariant}X`);
      await expect(drawer.getByText('Выберите исход и нажмите «Предпросмотр». Задача не создастся.')).toBeVisible();
      await previewBtn.click();
      await expect(resultBox).toContainText('Источник: без текста');

      // Замеры блока на этой ширине и теме (с открытым результатом предпросмотра).
      const metrics = await page.evaluate(STAGE_TEXT_METRICS as any) as any;
      console.log(`METRICS ${width}/${theme}: ${JSON.stringify(metrics)}`);
      expect(metrics, 'замер блока «Тексты этапа» найден').not.toBeNull();
      expect(metrics.theme, 'тема применилась').toBe(theme);
      expect(metrics.docOverflow, 'нет горизонтального переполнения документа').toBeLessThanOrEqual(1);
      expect(metrics.scrollOverflow, 'нет горизонтального переполнения шторки').toBeLessThanOrEqual(1);
      expect(metrics.resultOverflow, 'результат предпросмотра не переполнен').toBeLessThanOrEqual(1);
      if (width === 1280) {
        expect(metrics.drawerW, 'панель на 1280 — 540px').toBe(540);
      } else {
        expect(metrics.drawerW, 'панель на 360 — весь экран').toBe(360);
        expect(metrics.contentW, 'внутри панели на 360 — 336px').toBe(336);
      }

      const labelTexts = metrics.labels.map((l: any) => l.text);
      expect(labelTexts).toEqual(expect.arrayContaining(['Исполнителю при постановке', 'Общий текст', 'Сдан шаг']));
      for (const l of metrics.labels) {
        expect(l.scrollWidth, `подпись «${l.text}» не обрезана`).toBeLessThanOrEqual(l.clientWidth + 1);
      }
      if (metrics.headingWidth) {
        expect(metrics.headingWidth.scrollWidth, 'заголовок «Тексты этапа» не обрезан')
          .toBeLessThanOrEqual(metrics.headingWidth.clientWidth + 1);
      }
      for (const rd of metrics.radios) {
        expect(rd.scrollWidth, `карточка варианта ${rd.key} не переполнена`).toBeLessThanOrEqual(rd.clientWidth + 1);
      }
      expect(metrics.controls.length, 'в блоке «Тексты этапа» найдены контролы').toBeGreaterThanOrEqual(7);
      const minTarget = width === 360 ? 44 : 40;
      for (const c of metrics.controls) {
        expect(c.h, `контрол «${c.name}» (${c.tag}) на ${width} не ниже ${minTarget}px`).toBeGreaterThanOrEqual(minTarget);
      }
      expect(meaningfulErrors(errors), 'в консоли нет ошибок').toEqual([]);
    });
  }
}

// ── 4. Паритет: список «Редактировать текст для…» ↔ ключи, которые сервер принимает на PUT ──
//
// Таблица — контракт v1 §2 (единственный источник: WorkflowRules.ReportOutcomeKeys на сервере,
// reportOutcomeKeys в workflowTemplateModel.ts):
// step → done, rework_done; review в режиме поиска → search; review, qa, final → ключи
// вердикта; cut/design/plan/interview/merge → ключей нет (UI-радио-группы у них нет,
// у merge блока нет вовсе; серверный PUT с любым ключом — 400).
// Тест сверяет ТРИ списка по каждому этапу: радиогруппа в DOM, вердикты PUT (200/400)
// по всем семи кандидатам и таблицу.

const ALL_OUTCOME_KEYS = [
  'done', 'rework_done', 'search', 'accepted', 'accepted_with_remarks', 'returned', 'no_verdict',
];
const VERDICT_KEYS = ['accepted', 'accepted_with_remarks', 'returned', 'no_verdict'];

const EXPECTED_PARITY: Array<{ stage: string; keys: string[] }> = [
  { stage: 'interview', keys: [] },
  { stage: 'cut', keys: [] },
  { stage: 'design', keys: [] },
  { stage: 'plan', keys: [] },
  { stage: 'step-back', keys: ['done', 'rework_done'] },
  { stage: 'search', keys: ['search'] },
  { stage: 'review', keys: VERDICT_KEYS },
  { stage: 'qa', keys: VERDICT_KEYS },
  { stage: 'final', keys: VERDICT_KEYS },
  { stage: 'merge', keys: [] },
];

test('паритет: список «Редактировать текст для…» по каждой роли и режиму равен ключам PUT сервера', async ({ page }) => {
  // 1) Сервер: PUT-проба каждого из семи кандидатов на каждом этапе. 200 — ключ принят,
  // 400 — отвергнут. Успешная PUT двигает версию — текущий шаблон перечитываем из ответа.
  const got = await client.get<any>(`/api/workflow-templates/${tplParityId}?projectId=${project.id}`);
  let current = got;
  const serverKeys = new Map<string, string[]>();
  for (let i = 0; i < current.stages.length; i++) {
    const stageId: string = current.stages[i].id;
    const accepted: string[] = [];
    for (const k of ALL_OUTCOME_KEYS) {
      const body = {
        ...current,
        stages: current.stages.map((s: any, j: number) =>
          j === i ? { ...s, onReportPromptsByOutcome: { [k]: 'паритет' } } : s),
        expectedVersion: current.version,
      };
      const r = await request.put(`/api/workflow-templates/${tplParityId}?projectId=${project.id}`, {
        headers: { Authorization: `Bearer ${token}` },
        data: body,
      });
      if (r.status() === 200) {
        current = await r.json();
        accepted.push(k);
      } else {
        expect(r.status(), `этап ${stageId}, ключ ${k} — сервер отверг (ожидался 400)`).toBe(400);
      }
    }
    serverKeys.set(stageId, accepted);
  }

  // 2) UI: открыть каждый этап шаблона и снять список «Редактировать текст для…».
  const errors = await enterApp(page, { width: 1280 });
  await openTemplate(page, tplParityName, 1280);
  const uiKeys: string[][] = [];
  for (let i = 0; i < current.stages.length; i++) {
    await openStageIndex(page, i);
    const drawer = page.locator('[data-stage-settings]');
    // Радиогруппа есть только у ролей с исходами; у остальных — пустой список.
    const keys = await drawer
      .locator('[role="radiogroup"][aria-label="Редактировать текст для…"] [data-outcome-key]')
      .evaluateAll(els => els.map(e => e.getAttribute('data-outcome-key') ?? ''));
    uiKeys.push(keys);
    // Закрытие кнопкой «Закрыть настройку этапа» трогает только шторку (Escape снял бы
    // и слой панели редактора целиком).
    await closeStage(page, 1280);
  }

  // 3) Тройное сверение: UI-список ↔ ключи PUT-пробы ↔ таблица контракта.
  expect(current.stages.length).toBe(EXPECTED_PARITY.length);
  for (let i = 0; i < current.stages.length; i++) {
    const stageId: string = current.stages[i].id;
    const expected = EXPECTED_PARITY.find(e => e.stage === stageId);
    expect(expected, `этап ${stageId} есть в таблице паритета`).toBeTruthy();
    expect(uiKeys[i], `список UI этапа ${stageId}`).toEqual(expected!.keys);
    expect(serverKeys.get(stageId)!, `ключи PUT сервера этапа ${stageId}`).toEqual(expected!.keys);
  }
  expect(meaningfulErrors(errors), 'в консоли нет ошибок').toEqual([]);
});

// ── 5. Режим поиска у review: переключатель, конфликт несовместимых вариантов ────────────

test('режим поиска у review: переключатель, конфликт с возвратом и явной очисткой', async ({ page }) => {
  const errors = await enterApp(page, { theme: 'light', width: 1280 });
  await openTemplate(page, `${PREFIX}шаблон поиск`, 1280);
  const drawer = page.locator('[data-stage-settings]');
  const toggle = drawer.locator('[role="switch"][aria-label="Режим поиска"]');
  const clearAndContinue = drawer.getByRole('button', { name: 'Очистить и продолжить' });
  const back = drawer.getByRole('button', { name: 'Вернуться' });
  const conflict = drawer.getByText('Смена режима не применена: вернитесь или очистите эти варианты явно.');

  // Этап 0 — поиск (NoVerdict=true): только «Поиск завершён», тумблер включён.
  await openStageIndex(page, 0);
  await expect(toggle).toHaveAttribute('aria-checked', 'true');
  await expect(drawer.locator('[role="radiogroup"][aria-label="Редактировать текст для…"] [data-outcome-key]'))
    .toHaveCount(1);
  await expect(drawer.locator('[data-outcome-key="search"]')).toBeVisible();
  const searchOptions = await drawer.locator('select[aria-label="Пример исхода"] option')
    .evaluateAll(els => els.map(e => (e.textContent ?? '').trim()));
  expect(searchOptions).toEqual(['Поиск завершён']);

  const searchField = drawer.getByRole('textbox', { name: 'Оркестратору после доклада: Поиск завершён' });
  await searchField.fill('мой текст поиска');
  // Смена режима с несовместимым текстом остановлена: тумблер не переключился, текст цел.
  await toggle.click();
  await expect(conflict).toBeVisible();
  await expect(drawer.getByText('Несовместимые варианты: «Поиск завершён».')).toBeVisible();
  await expect(toggle).toHaveAttribute('aria-checked', 'true');
  await expect(searchField).toHaveValue('мой текст поиска');
  await back.click();
  await expect(conflict).toHaveCount(0);
  await expect(toggle).toHaveAttribute('aria-checked', 'true');
  await expect(searchField).toHaveValue('мой текст поиска');

  // Явная очистка: режим меняется, несовместимый вариант удалён, список — вердикты.
  await toggle.click();
  await expect(conflict).toBeVisible();
  await clearAndContinue.click();
  await expect(conflict).toHaveCount(0);
  await expect(toggle).toHaveAttribute('aria-checked', 'false');
  const verdictKeys = await drawer
    .locator('[role="radiogroup"][aria-label="Редактировать текст для…"] [data-outcome-key]')
    .evaluateAll(els => els.map(e => e.getAttribute('data-outcome-key') ?? ''));
  expect(verdictKeys).toEqual(VERDICT_KEYS);
  const verdictOptions = await drawer.locator('select[aria-label="Пример исхода"] option')
    .evaluateAll(els => els.map(e => (e.textContent ?? '').trim()));
  expect(verdictOptions).toEqual(['Принято', 'Принято с замечаниями', 'Возвращено', 'Закрыто без решения']);

  // Возврат в режим поиска проходит без конфликта: очищенный текст не мешает.
  await toggle.click();
  await expect(conflict).toHaveCount(0);
  await expect(toggle).toHaveAttribute('aria-checked', 'true');
  await expect(drawer.locator('[data-outcome-key="search"]')).toBeVisible();
  await expect(drawer.getByRole('textbox', { name: 'Оркестратору после доклада: Поиск завершён' })).toHaveValue('');
  await closeStage(page, 1280);

  // Этап 1 — обычная проверка: тумблер выключен, четыре вердикта; включение с текстом
  // «Возвращено» останавливается, явная очистка удаляет вариант.
  await openStageIndex(page, 1);
  await expect(toggle).toHaveAttribute('aria-checked', 'false');
  const keys2 = await drawer
    .locator('[role="radiogroup"][aria-label="Редактировать текст для…"] [data-outcome-key]')
    .evaluateAll(els => els.map(e => e.getAttribute('data-outcome-key') ?? ''));
  expect(keys2).toEqual(VERDICT_KEYS);
  // Открыт первый вариант («Принято»); выбор «Возвращено» показывает его поле.
  await drawer.locator('[role="radio"][data-outcome-key="returned"]').click();
  const returnedField = drawer.getByRole('textbox', { name: 'Оркестратору после доклада: Возвращено' });
  await returnedField.fill('мой текст возврата');
  await toggle.click();
  await expect(conflict).toBeVisible();
  await expect(drawer.getByText('Несовместимые варианты: «Возвращено».')).toBeVisible();
  await expect(toggle).toHaveAttribute('aria-checked', 'false');
  await expect(returnedField).toHaveValue('мой текст возврата');
  await clearAndContinue.click();
  await expect(conflict).toHaveCount(0);
  await expect(toggle).toHaveAttribute('aria-checked', 'true');
  await expect(drawer.locator('[data-outcome-key="search"]')).toBeVisible();
  // Вернуть режим: очищенный «Возвращено» не мешает, счётчик варианта — 0/600.
  await toggle.click();
  await expect(conflict).toHaveCount(0);
  await expect(toggle).toHaveAttribute('aria-checked', 'false');
  await expect(drawer.locator('[data-outcome-counter="returned"]')).toHaveText('0/600');
  await closeStage(page, 1280);

  expect(meaningfulErrors(errors), 'в консоли нет ошибок').toEqual([]);
});

// ── 6. Подписи-исключения: merge / interview / cut / design / plan ───────────────────────

const EXCEPTION_METRICS = () => {
  const drawer = document.querySelector('[data-stage-settings]') as HTMLElement | null;
  if (!drawer) return null;
  const bel = drawer.querySelector('[data-outcome-exception]') as HTMLElement | null;
  const scroller = drawer.lastElementChild as HTMLElement | null;
  let contentW: number | null = null;
  let scrollOverflow: number | null = null;
  if (scroller) {
    const cs = getComputedStyle(scroller);
    contentW = Math.round(
      (scroller.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight)) * 10,
    ) / 10;
    scrollOverflow = scroller.scrollWidth - scroller.clientWidth;
  }
  const r = drawer.getBoundingClientRect();
  return {
    docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    drawerW: Math.round(r.width * 10) / 10,
    contentW,
    scrollOverflow,
    theme: document.documentElement.dataset.theme,
    exceptionText: bel ? (bel.textContent ?? '').trim() : null,
    exceptionOverflow: bel ? bel.scrollWidth - bel.clientWidth : null,
  };
};

const INTERVIEW_EXCEPTION = 'Здесь исходы не настраиваются. Интервью ведётся в основном чате.';
const RESULT_CARD_EXCEPTION = 'Если результат показан только в карточке, оркестратор не получит подсказку.';

for (const cfg of [
  { width: 1280, theme: 'light' as const },
  { width: 360, theme: 'dark' as const },
]) {
  test(`подписи-исключения ${cfg.width}px ${cfg.theme}: merge, interview, cut, design, plan`, async ({ page }) => {
    const errors = await enterApp(page, { theme: cfg.theme, width: cfg.width });
    await openTemplate(page, tplParityName, cfg.width);
    const drawer = page.locator('[data-stage-settings]');

    // interview — 0, cut — 1, design — 2, plan — 3, merge — 9 (состав parityStages).
    const cases: Array<{ index: number; role: string; exception: string | null }> = [
      { index: 0, role: 'interview', exception: INTERVIEW_EXCEPTION },
      { index: 1, role: 'cut', exception: RESULT_CARD_EXCEPTION },
      { index: 2, role: 'design', exception: RESULT_CARD_EXCEPTION },
      { index: 3, role: 'plan', exception: RESULT_CARD_EXCEPTION },
      { index: 9, role: 'merge', exception: null },
    ];
    for (const c of cases) {
      await openStageIndex(page, c.index);
      const promptField = drawer.getByRole('textbox', { name: 'Исполнителю при постановке' });
      await expect(promptField, `${c.role}: поле исполнителю на месте`).toBeVisible();
      await expect(
        drawer.locator('[role="radiogroup"][aria-label="Редактировать текст для…"]'),
        `${c.role}: выбора вариантов нет`,
      ).toHaveCount(0);
      await expect(drawer.getByText('Посмотреть пример для исхода…'), `${c.role}: секции предпросмотра нет`).toHaveCount(0);

      if (c.role === 'merge') {
        await expect(drawer.getByText('Тексты этапа', { exact: true }), 'merge: блока реакции нет вовсе').toHaveCount(0);
        await expect(drawer.getByText('Оркестратору после доклада', { exact: true })).toHaveCount(0);
        await expect(drawer.locator('[data-outcome-exception]')).toHaveCount(0);
        await expect(drawer.getByRole('textbox', { name: 'Оркестратору после доклада: общий текст' })).toHaveCount(0);
      } else {
        const commonField = drawer.getByRole('textbox', { name: 'Оркестратору после доклада: общий текст' });
        await expect(commonField, `${c.role}: общий текст остаётся`).toBeVisible();
        const exceptionBox = drawer.locator('[data-outcome-exception]');
        await expect(exceptionBox, `${c.role}: подпись-исключение показана`).toHaveText(c.exception!);
        await expect(drawer.getByText('Тексты этапа', { exact: true })).toBeVisible();
      }

      const metrics = await page.evaluate(EXCEPTION_METRICS as any) as any;
      console.log(`EXCEPTION ${c.role} ${cfg.width}/${cfg.theme}: ${JSON.stringify(metrics)}`);
      expect(metrics.theme).toBe(cfg.theme);
      expect(metrics.docOverflow, `${c.role}: нет переполнения документа`).toBeLessThanOrEqual(1);
      expect(metrics.scrollOverflow, `${c.role}: нет переполнения шторки`).toBeLessThanOrEqual(1);
      expect(metrics.drawerW, `${c.role}: ширина панели`).toBe(cfg.width === 1280 ? 540 : 360);
      if (cfg.width === 360) expect(metrics.contentW, `${c.role}: содержимое 336 на 360`).toBe(336);
      if (c.exception === null) {
        expect(metrics.exceptionText, 'merge: подписи-исключения нет').toBeNull();
      } else {
        expect(metrics.exceptionText).toBe(c.exception);
        expect(metrics.exceptionOverflow, `${c.role}: подпись-исключение не переполнена`).toBeLessThanOrEqual(1);
      }
      await closeStage(page, cfg.width);
    }

    expect(meaningfulErrors(errors), 'в консоли нет ошибок').toEqual([]);
  });
}

// ── 7. Конфликт 409 при сохранении: черновик цел, обе кнопки, явная загрузка vN ──────────

for (const width of [1280, 360] as const) {
  test(`конфликт 409 ${width}px: плашка над формой, черновик сохранён, загрузка версии сервера`, async ({ page }) => {
    const errors = await enterApp(page, { theme: 'light', width });
    await openTemplate(page, tplUiName, width);
    const drawer = page.locator('[data-stage-settings]');

    await page.locator('button[aria-label="Этап «Шаг»"]').click();
    await expect(drawer).toBeVisible();
    const commonField = drawer.getByRole('textbox', { name: 'Оркестратору после доклада: общий текст' });
    const mine = `мои-правки-${width}-${Date.now()}`;
    await commonField.fill(mine);
    await closeStage(page, width);

    // Пока редактор открыт со старой версией, шаблон меняют в другом окне (API).
    const server = await client.get<any>(`/api/workflow-templates/${tplUiId}?projectId=${project.id}`);
    const stepIdx = server.stages.findIndex((s: any) => s.role === 'step');
    expect(stepIdx).toBeGreaterThanOrEqual(0);
    const serverText = `сервер-409-${width}-${Date.now()}`;
    const bumped = await client.put<any>(`/api/workflow-templates/${tplUiId}?projectId=${project.id}`, {
      ...server,
      stages: server.stages.map((s: any, i: number) => (i === stepIdx ? { ...s, onReportPrompt: serverText } : s)),
      expectedVersion: server.version,
    });

    // Кнопка «Сохранить» именно в окне редактора шаблона (фон может нести свою).
    await page.locator('.cc-overlay')
      .filter({ has: page.locator('[data-stage-index="0"]') })
      .getByRole('button', { name: 'Сохранить', exact: true }).click();
    const conflictNotice = page.getByText(
      `Шаблон изменён в другом окне — теперь это v${bumped.version}. Ваши правки не записаны.`,
    );
    await expect(conflictNotice).toBeVisible();
    const reloadBtn = page.getByRole('button', {
      name: new RegExp(`Загрузить v${bumped.version} — мои правки пропадут`),
    });
    const saveAsNewBtn = page.getByRole('button', { name: 'Сохранить мои правки новым шаблоном' });
    await expect(reloadBtn).toBeVisible();
    await expect(saveAsNewBtn).toBeVisible();

    // Черновик сохранён: своя правка на месте.
    await page.locator('button[aria-label="Этап «Шаг»"]').click();
    await expect(commonField).toHaveValue(mine);
    await closeStage(page, width);

    if (width === 360) {
      for (const b of [reloadBtn, saveAsNewBtn]) {
        const box = await b.boundingBox();
        console.log(`CONFLICT-BTN 360: ${JSON.stringify({ text: (await b.textContent())?.trim(), h: box?.height })}`);
        expect(box?.height ?? 0, 'кнопка конфликта на телефоне — не ниже 40px').toBeGreaterThanOrEqual(40);
      }
    }

    // Явная загрузка версии сервера: плашка уходит, форма показывает серверный текст.
    await reloadBtn.click();
    await expect(conflictNotice).toHaveCount(0);
    await page.locator('button[aria-label="Этап «Шаг»"]').click();
    await expect(commonField).toHaveValue(serverText);
    await closeStage(page, width);

    // 409 — штатный ответ конфликта: браузер пишет его в консоль как упавший ресурс.
    const unexpected = meaningfulErrors(errors)
      .filter(e => !e.includes('Failed to load resource: the server responded with a status of 409 (Conflict)'));
    expect(unexpected, 'в консоли нет ошибок, кроме штатного 409').toEqual([]);
  });
}
