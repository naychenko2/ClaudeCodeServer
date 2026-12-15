import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import { api, collectConsoleErrors, login, type Api } from './helpers';

// QA фичи 446f75cc «Подсказки оркестратору после доклада» (карточка 0d312d95, SHA 4fe488f18):
// блок «Тексты этапа» в редакторе процесса (студия персон → проект → «Процессы фичи»),
// живая связка сохранения/предпросмотра через REST, тумблер Tasks:ReportHints:Enabled
// (дефолт выключен), 360/1280 в обеих темах.
// Поведение доставки при OFF/ON проверяется тестами TaskExecutionServiceDelegationReportTests
// (прямая сдача, очередь, две фичи одного чата, три исключённых пути) — отдельным прогоном.

const PREFIX = 'qa-hints-';
test.describe.configure({ mode: 'serial' });

let request: APIRequestContext;
let token: string;
let client: Api;
let project: any;
let tplUiName: string;
let tplUiId: string;
let tplApiId: string;
let tplParityName: string;
let tplParityId: string;

test.beforeAll(async ({ playwright, baseURL }) => {
  request = await playwright.request.newContext({ baseURL });
  token = await login(request);
  client = api(request, token);

  const stamp = Date.now();
  project = await client.post<any>('/api/projects', {
    name: `${PREFIX}p-${stamp}`, rootPath: `/tmp/${PREFIX}${stamp}`, createDirectory: true,
  });
  const list = await client.get<any[]>('/api/workflow-templates');
  const src = list.find(e => e.template.id === 'builtin-full-cycle')!.template;
  // Два проектных шаблона: API-тест портит свой 600 знаками, UI берёт чистый.
  const makeTpl = (suffix: string) => {
    const tpl = JSON.parse(JSON.stringify(src));
    tpl.id = `${PREFIX}t-${suffix}-${stamp}`;
    tpl.name = `${PREFIX}шаблон ${suffix} ${stamp}`;
    tpl.builtInKey = null;
    tpl.basedOn = null;
    return tpl;
  };
  const tplUi = makeTpl('ui');
  const tplApi = makeTpl('api');
  tplUiId = tplUi.id;
  tplUiName = tplUi.name;
  tplApiId = tplApi.id;
  for (const t of [tplUi, tplApi]) {
    const created = await client.post<any>(`/api/workflow-templates?projectId=${project.id}`, t);
    expect(created.id).toBe(t.id);
  }
});

test.afterAll(async () => {
  for (const id of [tplUiId, tplApiId, tplParityId]) {
    if (id) await client.del(`/api/workflow-templates/${id}?projectId=${project?.id}`);
  }
  if (project?.id) await client.del(`/api/projects/${project.id}`);
  await request?.dispose();
});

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
// Этап берётся step («Этап «Шаг»»): в макете stage-texts-v2 (F2 79ddd8b3) радиогруппа
// «Редактировать текст для…» и секция предпросмотра есть только у ролей с исходами —
// у interview (первый этап full-cycle) секции нет вовсе. Замеры (переполнение, подписи,
// тач-цели, темы) — структура прежняя, изменены только селекторы v1→v2: общий текст
// поля «Общий текст» (подпись Field) с aria-именем «Оркестратору после доклада:
// общий текст», счётчик [data-outcome-counter="common"] без пробелов («0/600»).

async function openStageTexts(page: Page, theme: 'light' | 'dark', width: number): Promise<string[]> {
  const errors = collectConsoleErrors(page);
  await page.context().addInitScript(tk => localStorage.setItem('cc_token', tk as string), token);
  await page.context().addInitScript(t => localStorage.setItem('theme-mode', t as string), theme);
  await page.context().addInitScript(p => localStorage.setItem('cc_open_project', JSON.stringify(p)), project);
  await page.setViewportSize({ width, height: 900 });
  await page.goto('/#/personas');
  // На мобиле рейл и содержимое — два экрана: сначала открываем «Командный центр».
  if (width < 1000) await page.getByRole('button', { name: /Командный центр/ }).click();
  const openProcesses = page.getByRole('button', { name: 'Процессы фичи' });
  await expect(openProcesses).toBeVisible();
  await openProcesses.click();
  await expect(page.getByText(`Процессы · ${project.name}`)).toBeVisible();
  await page.getByRole('button', { name: new RegExp(tplUiName) }).first().click();
  await expect(page.locator('[data-stage-index="0"]')).toBeVisible();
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
  const labels = [...drawer.querySelectorAll('label')]
    .filter(l => ['Исполнителю при постановке', 'Общий текст'].includes((l.textContent ?? '').trim()))
    .map(l => ({
      text: (l.textContent ?? '').trim(),
      scrollWidth: l.scrollWidth,
      clientWidth: l.clientWidth,
      height: Math.round(l.getBoundingClientRect().height * 10) / 10,
    }));
  // Замер — только контролы блока «Тексты этапа»: два поля, выбор примера, кнопка.
  const named = ['Исполнителю при постановке', 'Оркестратору после доклада: общий текст', 'Пример исхода']
    .map(n => drawer.querySelector(`[aria-label="${n}"]`))
    .filter(Boolean) as Element[];
  const previewBtn = [...drawer.querySelectorAll('button')]
    .find(b => (b.textContent ?? '').trim() === 'Предпросмотр');
  if (previewBtn) named.push(previewBtn);
  const controls = named.map(el => {
    const r = el.getBoundingClientRect();
    return {
      tag: el.tagName.toLowerCase(),
      name: el.getAttribute('aria-label') ?? (el.textContent ?? '').trim().slice(0, 40) ?? '',
      w: Math.round(r.width * 10) / 10,
      h: Math.round(r.height * 10) / 10,
    };
  });
  return {
    docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    theme: document.documentElement.dataset.theme,
    headingWidth: heading ? { scrollWidth: heading.scrollWidth, clientWidth: heading.clientWidth } : null,
    labels,
    controls,
  };
};

for (const theme of ['light', 'dark'] as const) {
  for (const width of [360, 1280]) {
    test(`стенд ${width}px ${theme}: поля, счётчик 500/600, предпросмотр, без переполнения`, async ({ page }) => {
      const errors = await openStageTexts(page, theme, width);
      await expect(page.locator('label', { hasText: 'Исполнителю при постановке' })).toBeVisible();
      await expect(page.locator('label', { hasText: 'Общий текст' })).toBeVisible();

      const counter = page.locator('[data-outcome-counter="common"]');
      await expect(counter).toHaveText('0/600');

      // Полное aria-имя: у варианта этапа имя «…: Сдан шаг» тоже содержит префикс —
      // точное имя снимает двусмысленность двух textareas (строгий режим Playwright).
      const field = page.getByRole('textbox', { name: 'Оркестратору после доклада: общий текст' });

      // 501 — рекомендация 500, но сохранить можно.
      await field.fill('А'.repeat(501));
      await expect(counter).toHaveText('501/600');
      await expect(page.getByText('Лучше уложиться в 500 знаков. Сохранить можно.')).toBeVisible();

      // 601 после trim — ошибка и предпросмотр заблокирован.
      await field.fill('А'.repeat(601));
      await expect(counter).toHaveText('601/600');
      await expect(page.getByText('Сократите текст до 600 знаков. Лишних знаков: 1.')).toBeVisible();
      await expect(page.getByRole('button', { name: 'Предпросмотр' })).toHaveAttribute('aria-disabled', 'true');

      // Осмысленный текст — предпросмотр возвращает серверный блок с этим текстом.
      const sample = `qa-подсказка-${Date.now()}`;
      await field.fill(sample);
      await expect(counter).toHaveText(`${sample.length}/600`);
      await page.getByRole('button', { name: 'Предпросмотр' }).click();
      const drawer = page.locator('[data-stage-settings]');
      await expect(drawer.getByText('Пример для оркестратора · Только чтение')).toBeVisible();
      await expect(drawer).toContainText(sample);

      const metrics = await page.evaluate(STAGE_TEXT_METRICS as any) as any;
      console.log(`METRICS ${width}/${theme}: ${JSON.stringify(metrics)}`);
      expect(metrics, 'замер блока «Тексты этапа» найден').not.toBeNull();
      expect(metrics.theme, 'тема применилась').toBe(theme);
      expect(metrics.docOverflow, 'нет горизонтального переполнения документа').toBeLessThanOrEqual(1);

      const labelTexts = metrics.labels.map((l: any) => l.text);
      expect(labelTexts).toEqual(expect.arrayContaining(['Исполнителю при постановке', 'Общий текст']));
      for (const l of metrics.labels) {
        expect(l.scrollWidth, `подпись «${l.text}» не обрезана`).toBeLessThanOrEqual(l.clientWidth + 1);
      }
      if (metrics.headingWidth) {
        expect(metrics.headingWidth.scrollWidth, 'заголовок «Тексты этапа» не обрезан')
          .toBeLessThanOrEqual(metrics.headingWidth.clientWidth + 1);
      }
      expect(metrics.controls.length, 'в блоке есть контролы').toBeGreaterThanOrEqual(3);
      if (width === 360) {
        for (const c of metrics.controls) {
          console.log(`CONTROL 360: ${JSON.stringify(c)}`);
          expect(c.h, `контрол «${c.name}» (${c.tag}) на 360 не ниже 44 px`).toBeGreaterThanOrEqual(44);
        }
      }
      expect(errors, 'в консоли нет ошибок').toEqual([]);
    });
  }
}

// ── 4. Паритет: список «Редактировать текст для…» ↔ ключи, которые сервер принимает на PUT ──
//
// Таблица — контракт v1 §2 (единственный источник: WorkflowRules.ReportOutcomeKeys на сервере,
// reportOutcomeKeys во frontend/src/features/workflowTemplates/workflowTemplateModel.ts):
// step → done, rework_done; review в режиме поиска → search; review, qa, final → ключи
// вердикта; cut/design/plan/interview/merge → ключей нет (UI-радио-группы у них нет,
// у merge блока нет вовсе; серверный PUT с любым ключом — 400).
// Тест сверяет ТРИ списка по каждому этапу: радиогруппа в DOM, вердикты PUT (200/400)
// по всем семи кандидатам и таблицу.

const ALL_OUTCOME_KEYS = [
  'done', 'rework_done', 'search', 'accepted', 'accepted_with_remarks', 'returned', 'no_verdict',
];
const VERDICT_KEYS = ['accepted', 'accepted_with_remarks', 'returned', 'no_verdict'];

// Этап-цепочка паритетного шаблона: все роли, два review (обычный и режим поиска),
// два review различаются Title (повтор роли), step с линией, NonSkippable (step/final/merge) — on.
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
  const stamp = Date.now();
  tplParityName = `${PREFIX}parity ${stamp}`;
  tplParityId = `${PREFIX}t-parity-${stamp}`;
  const tpl = {
    id: tplParityId, name: tplParityName, description: 'паритет ключей исходов',
    stages: [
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
    ],
  };
  const created = await client.post<any>(`/api/workflow-templates?projectId=${project.id}`, tpl);
  expect(created.id).toBe(tplParityId);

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
  const errors = collectConsoleErrors(page);
  await page.context().addInitScript(tk => localStorage.setItem('cc_token', tk as string), token);
  await page.context().addInitScript(p => localStorage.setItem('cc_open_project', JSON.stringify(p)), project);
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto('/#/personas');
  await page.getByRole('button', { name: 'Процессы фичи' }).click();
  await expect(page.getByText(`Процессы · ${project.name}`)).toBeVisible();
  await page.getByRole('button', { name: new RegExp(tplParityName) }).first().click();
  await expect(page.locator('[data-stage-index="0"]')).toBeVisible();
  const uiKeys: string[][] = [];
  for (let i = 0; i < current.stages.length; i++) {
    await page.locator(`[data-stage-index="${i}"] button[aria-label^="Этап "]`).click();
    const drawer = page.locator('[data-stage-settings]');
    await expect(drawer).toBeVisible();
    // Радиогруппа есть только у ролей с исходами; у остальных — пустой список.
    const keys = await drawer
      .locator('[role="radiogroup"][aria-label="Редактировать текст для…"] [data-outcome-key]')
      .evaluateAll(els => els.map(e => e.getAttribute('data-outcome-key') ?? ''));
    uiKeys.push(keys);
    // Escape здесь не годится: у шторки свой keydown-хендлер, а глобальный стек слоёв
    // (layerStack) по тому же Escape снимает и слой панели — редактор закрывается целиком.
    // Закрытие кнопкой «Закрыть настройку этапа» трогает только шторку.
    await page.locator('[data-stage-settings] button[aria-label="Закрыть настройку этапа"]').click();
    await expect(drawer).toBeHidden();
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
  expect(errors, 'в консоли нет ошибок').toEqual([]);
});
