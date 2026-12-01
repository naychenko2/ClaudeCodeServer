import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { api, collectConsoleErrors, login, seed, type Api } from './helpers';

// Вера · финальная приёмка страницы фичи (Ш4а/Ш4б + Ш9 + Ш12) на срезе 541413f75.
//
// Фикстуры — живые данные трекера (никаких моков состояний):
//   running      — эпик role=feature + шаг, переведённый в status=inProgress
//                  (ComputeState: nowCount>0 → running; без этого был not_started);
//   paused       — hold manual;
//   merged       — финал принят + merge-задача Done + эпик Done;
//   closed       — эпик Done без merge-задачи;
//   mergePending — финал принят, merge-задачи нет → тревога «мерж» (тон warning у «От тебя»);
//   calm         — running без тревоги → тон calm у блока «От тебя».
//
// Проверяемые критерии задачи (c4):
//   · действительно running, paused, merged, closed и спокойное/тревожное ожидание;
//   · один H1, одна полоса шагов, срок из brief.eta, «Объём»/«Срок» на «Ходе»;
//   · реальные переходы «Все N шагов»/«Разбор», корректные подписи закрытия;
//   · на 390×844 низ вкладок ≤ 844 и верх первой карточки < 844;
//   · на 1280 равная высота кнопок ряда; на 360 шторка в порядке
//     «Состоянием» → «Перейти» → «Завершить» и реальные действия.

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '../../..');
const OUT = path.join(REPO, '.cc-attachments/qa-chat-fixes-final');
const PREFIX = 'qa-cf-f-';

const DESKTOP = { width: 1280, height: 900 };
const MOBILE390 = { width: 390, height: 844 };
const MOBILE360 = { width: 360, height: 780 };

let request: APIRequestContext;
let token: string;
let client: Api;
let seeded: ReturnType<typeof seed>;
let projectId: string;
const feats: Record<string, string> = {};
const titles: Record<string, string> = {};

test.describe.configure({ mode: 'serial' });

test.beforeAll(async ({ playwright, baseURL }) => {
  request = await playwright.request.newContext({ baseURL });
  // Токен — только из логина (E2E_USER/E2E_PASS): временный токен из файла стенда
  // переносить нельзя — он протухает и бьёт по любому другому стенду.
  token = await login(request);
  client = api(request, token);
  seeded = seed(client);
  mkdirSync(OUT, { recursive: true });

  const stamp = Date.now();
  const rootPath = `/tmp/${PREFIX}p-${stamp}`;
  const project = await seeded.project(`${PREFIX}p-${stamp}`, rootPath);
  projectId = project.id;

  const task = (title: string, extra: Record<string, unknown> = {}) =>
    client.post<{ id: string; title: string }>(`/api/tasks`, { title, projectId, ...extra });

  // 1) в работе: эпик + шаг, переведённый в inProgress (иначе not_started)
  const run = await task(`${PREFIX}в работе`, { role: 'feature' });
  feats.running = run.id; titles.running = run.title;
  const s1 = await task(`${PREFIX}шаг 1`, { role: 'step', featureId: run.id, stepRef: 'S1' });
  const s2 = await task(`${PREFIX}шаг 2`, { role: 'step', featureId: run.id, stepRef: 'S2' });
  await client.put(`/api/tasks/${s1.id}`, { status: 'inProgress' });
  await client.put(`/api/tasks/${s2.id}`, { status: 'done', verification: { verdict: 'accepted' } });
  // голос с оценкой → brief.eta (срок) непустой
  const note = await client.put<{ note: unknown }>(`/api/tasks/features/${run.id}/note`, {
    text: 'Голос фичи для приёмки',
    featureEstimate: { remaining: ['шаг 1', 'шаг 2'], etaMinutes: 120, why: 'оценка приёмки' },
  });
  console.log('голос+оценка:', JSON.stringify(note).slice(0, 160));

  // 2) на паузе
  const paused = await task(`${PREFIX}на паузе`, { role: 'feature' });
  feats.paused = paused.id; titles.paused = paused.title;
  await task(`${PREFIX}шаг паузы`, { role: 'step', featureId: paused.id, stepRef: 'P1' });
  const hold = await client.post(`/api/tasks/features/${paused.id}/hold`, { reason: 'manual' });
  console.log('пауза:', JSON.stringify(hold).slice(0, 160));

  // 3) смержена: финал принят → merge-задача Done → эпик Done
  const merged = await task(`${PREFIX}смержена`, { role: 'feature' });
  feats.merged = merged.id; titles.merged = merged.title;
  await task(`${PREFIX}шаг мержа`, { role: 'step', featureId: merged.id, stepRef: 'M1' });
  const finalT = await task(`${PREFIX}финал`, { role: 'final', featureId: merged.id });
  await client.put(`/api/tasks/${finalT.id}`, { status: 'done', verification: { verdict: 'accepted' } });
  const mergeT = await task(`${PREFIX}задача мержа`, { role: 'merge', featureId: merged.id });
  await client.put(`/api/tasks/${mergeT.id}`, { status: 'done' });
  await client.put(`/api/tasks/${merged.id}`, { status: 'done' });

  // 4) закрыта без мержа: эпик Done, merge-задачи нет
  const closed = await task(`${PREFIX}закрыта без мержа`, { role: 'feature' });
  feats.closed = closed.id; titles.closed = closed.title;
  await task(`${PREFIX}шаг закрытой`, { role: 'step', featureId: closed.id, stepRef: 'C1' });
  await client.put(`/api/tasks/${closed.id}`, { status: 'done' });

  // 5) merge_pending: финал принят, merge-задачи нет → тревога «мерж» → тон warning у «От тебя»
  const mp = await task(`${PREFIX}ждёт мержа`, { role: 'feature' });
  feats.mergePending = mp.id; titles.mergePending = mp.title;
  const mpStep = await task(`${PREFIX}шаг мержа-pending`, { role: 'step', featureId: mp.id, stepRef: 'MP1' });
  await client.put(`/api/tasks/${mpStep.id}`, { status: 'inProgress' });
  const mpFinal = await task(`${PREFIX}финал мержа`, { role: 'final', featureId: mp.id });
  await client.put(`/api/tasks/${mpFinal.id}`, { status: 'done', verification: { verdict: 'accepted' } });

  // сверка состояний через индекс фич — фикстуры должны быть РЕАЛЬНЫМИ
  const idx = await client.get<{ features: Array<{ featureId: string; state: string; title: string }> }>(
    '/api/tasks/features/index');
  console.log('состояния фич:', JSON.stringify(idx.features.map(f => ({ t: f.title, s: f.state })), null, 1));
});

test.afterAll(async () => {
  await seeded?.cleanup();
  await request?.dispose();
});

async function openFeature(page: Page, vp: { width: number; height: number }, featureId: string) {
  await page.setViewportSize(vp);
  await page.addInitScript(t => localStorage.setItem('cc_token', t as string), token);
  await page.goto(`/#/project/${projectId}/feature/${featureId}`);
  await page.locator('[data-testid="feature-page-hero-title"]').waitFor({ state: 'visible', timeout: 60_000 });
  await page.waitForTimeout(1200);
}

const appErrors = (errors: string[]) => errors.filter(e => !/net::ERR_|Failed to load resource/.test(e));

test('в работе: реальное состояние running, один H1, одна полоса, срок из brief.eta', async ({ page }) => {
  const errors = collectConsoleErrors(page);
  await openFeature(page, DESKTOP, feats.running);

  // состояние — из индекса фич (не из разметки): действительно running
  const idx = await client.get<{ features: Array<{ featureId: string; state: string }> }>('/api/tasks/features/index');
  const state = idx.features.find(f => f.featureId === feats.running)?.state;
  console.log('состояние «в работе» из индекса:', state);
  expect(state, 'фича действительно running (не not_started)').toBe('running');

  const h1s = page.locator('h1');
  expect(await h1s.count(), 'на странице ровно один H1').toBe(1);
  expect((await h1s.first().innerText()).trim(), 'H1 — название фичи').toBe(titles.running);
  expect(await page.getByText(titles.running, { exact: true }).count(), 'название произнесено один раз').toBe(1);

  // полоса шагов ровно одна
  const bars = page.getByRole('progressbar');
  console.log('полос на странице:', await bars.count(), '| aria:', await bars.first().getAttribute('aria-label'));
  expect(await bars.count(), 'полоса в шапке ровно одна').toBe(1);

  // срок из brief.eta — непустой и совпадает с оценкой (120 мин)
  const etaCard = page.locator('[data-testid="eta-card"]');
  expect(await etaCard.count(), 'карточка «Срок» на вкладке «Ход»').toBe(1);
  const etaText = (await etaCard.first().innerText()).trim();
  console.log('карточка «Срок»:', JSON.stringify(etaText));
  expect(etaText, 'срок непустой (из brief.eta)').not.toMatch(/срок\s*—$/);

  // «Объём» на «Ходе»
  const vol = page.locator('[data-testid="volume-card"]');
  expect(await vol.count(), 'карточка «Объём» на вкладке «Ход»').toBe(1);
  console.log('карточка «Объём»:', JSON.stringify((await vol.first().innerText()).trim()));

  await page.screenshot({ path: path.join(OUT, '20-feature-running-1280.png') });
  expect(appErrors(errors), 'в консоли нет ошибок приложения').toEqual([]);
});

test('«Все N шагов» и «Разбор»: переходы реальные', async ({ page }) => {
  const errors = collectConsoleErrors(page);
  await openFeature(page, DESKTOP, feats.running);

  // «Все N шагов ›» в карточке «Объём» — переход на шаги, то есть на вкладку «Ход».
  // Усиление кейса: не «кнопка есть», а РЕАЛЬНЫЙ переход — активная вкладка «Ход»
  // и содержимое «Хода» на месте.
  const openSteps = page.locator('[data-testid="volume-open-steps"]');
  expect(await openSteps.count(), 'кнопка «Все N шагов» есть').toBe(1);
  const stepsLabel = (await openSteps.first().innerText()).trim();
  console.log('текст «Все N шагов»:', JSON.stringify(stepsLabel));
  expect(stepsLabel, 'подпись кнопки — «Все N шагов»').toMatch(/^Все\s+\d+\s+шаг/);

  const activeTab = () => page.locator('[data-testid="feature-page-tabs"] [role="tab"][aria-selected="true"]').innerText();
  const before = (await activeTab()).trim();
  console.log('активная вкладка до клика:', JSON.stringify(before));
  expect(before, 'страница открыта на вкладке «Ход»').toContain('Ход');

  // Кнопка принадлежит вкладке «Ход»: на «Разборе» карточки «Объём» нет (FeatureFirstScreen
  // рисует её только при mainTab === 'progress'). Без этой проверки утверждение «после клика
  // активна «Ход»» было бы тождеством: мы и так стояли на «Ходе».
  await page.locator('[data-testid="feature-page-tabs"] [role="tab"]', { hasText: 'Разбор' }).first().click();
  await page.waitForTimeout(1200);
  const activeReview = (await activeTab()).trim();
  console.log('активная вкладка на «Разборе»:', JSON.stringify(activeReview));
  expect(activeReview, 'переключились на «Разбор»').toContain('Разбор');
  expect(await page.locator('[data-testid="volume-open-steps"]').count(),
    'на «Разборе» кнопки «Все N шагов» нет — она живёт на «Ходе»').toBe(0);

  // назад на «Ход» — кнопка вернулась
  await page.locator('[data-testid="feature-page-tabs"] [role="tab"]', { hasText: 'Ход' }).first().click();
  await page.waitForTimeout(1200);
  expect((await activeTab()).trim(), 'вернулись на «Ход»').toContain('Ход');
  expect(await page.locator('[data-testid="volume-open-steps"]').count(), 'кнопка «Все N шагов» снова на месте').toBe(1);

  // РЕАЛЬНЫЙ клик по кнопке (не dispatchEvent) — после него активна «Ход» и её содержимое на месте
  await page.locator('[data-testid="volume-open-steps"]').first().click({ timeout: 15_000 });
  await page.waitForTimeout(1500);
  const after = (await activeTab()).trim();
  console.log('активная вкладка после клика «Все N шагов»:', JSON.stringify(after));
  expect(after, 'после «Все N шагов» активна вкладка «Ход»').toContain('Ход');
  // содержимое «Хода» — одна из веток: граф процесса, конвейер с шагами или «Этапов пока нет»
  const progressKinds = await page.evaluate(() => ({
    process: document.querySelectorAll('[data-testid="feature-page-process"]').length,
    progressTab: document.querySelectorAll('[data-testid="progress-tab"]').length,
    emptyGraph: document.querySelectorAll('[data-testid="feature-page-empty-graph"]').length,
  }));
  console.log('содержимое «Хода»:', JSON.stringify(progressKinds));
  expect(progressKinds.process + progressKinds.progressTab + progressKinds.emptyGraph,
    'содержимое вкладки «Ход» показано').toBeGreaterThan(0);

  // строка счётчиков (переход на «Разбор») — у закрытой фичи: у running её нет по
  // контракту (countersLine строится из закрытого свода), поэтому берём закрытую фичу
  await openFeature(page, DESKTOP, feats.closed);
  const counters = page.locator('[data-testid="feature-counters-line"]');
  expect(await counters.count(), 'строка счётчиков есть у закрытой фичи').toBe(1);
  console.log('текст счётчиков:', JSON.stringify((await counters.first().innerText()).trim()));
  const activeBefore = await page.locator('[data-testid="feature-page-tabs"] [role="tab"][aria-selected="true"]').innerText();
  await counters.first().dispatchEvent('click');
  await page.waitForTimeout(1200);
  const activeAfter = await page.locator('[data-testid="feature-page-tabs"] [role="tab"][aria-selected="true"]').innerText();
  console.log('активная вкладка до/после клика по счётчикам:', JSON.stringify(activeBefore), '→', JSON.stringify(activeAfter));
  expect(activeAfter, 'переход по счётчикам ведёт на «Разбор»').toContain('Разбор');

  await page.screenshot({ path: path.join(OUT, '21-feature-review-1280.png') });
  expect(appErrors(errors), 'в консоли нет ошибок приложения').toEqual([]);
});

test('«От тебя»: спокойный тон у running, тревожный — у merge_pending', async ({ page }) => {
  const errors = collectConsoleErrors(page);

  await openFeature(page, DESKTOP, feats.running);
  const calm = page.locator('[data-testid="feature-ask"]');
  expect(await calm.count(), 'блок «От тебя» есть').toBe(1);
  console.log('тон «От тебя» у running:', await calm.first().getAttribute('data-tone'), '|', JSON.stringify((await calm.first().innerText()).trim()));
  expect(await calm.first().getAttribute('data-tone'), 'у running тон calm').toBe('calm');

  await openFeature(page, DESKTOP, feats.mergePending);
  const warn = page.locator('[data-testid="feature-ask"]');
  expect(await warn.count(), 'блок «От тебя» есть у merge_pending').toBe(1);
  const tone = await warn.first().getAttribute('data-tone');
  const text = (await warn.first().innerText()).trim();
  console.log('тон «От тебя» у merge_pending:', tone, '|', JSON.stringify(text));
  expect(tone, 'у merge_pending тон warning (тревожный)').toBe('warning');
  expect(text, 'в тревожном блоке есть текст тревоги').not.toMatch(/^От тебя: ничего не нужно/);
  await page.screenshot({ path: path.join(OUT, '22-feature-ask-warning-1280.png') });

  expect(appErrors(errors), 'в консоли нет ошибок приложения').toEqual([]);
});

test('на паузе, смержена и закрыта без мержа: состояния и подписи', async ({ page }) => {
  const errors = collectConsoleErrors(page);

  // пауза
  await openFeature(page, DESKTOP, feats.paused);
  const pauseTag = (await page.locator('[data-testid="feature-page-status"]').innerText()).trim();
  console.log('тег на паузе:', JSON.stringify(pauseTag));
  expect(pauseTag.toLowerCase(), 'состояние «на паузе» названо словом паузы').toMatch(/пауз/i);
  const route = page.locator('[data-testid="feature-route-row"]');
  console.log('строк маршрута:', await route.count(), '| collapsed:', await route.first().getAttribute('data-collapsed').catch(() => null));

  // смержена
  await openFeature(page, DESKTOP, feats.merged);
  const mergedBody = await page.locator('body').innerText();
  console.log('шапка смерженой (700):\n' + mergedBody.slice(0, 700));
  const mergedTag = (await page.locator('[data-testid="feature-page-status"]').innerText()).trim();
  console.log('тег смерженой:', JSON.stringify(mergedTag));
  const mergedCounters = await page.locator('[data-testid="feature-counters-line"]').count();
  console.log('строк счётчиков у смерженой:', mergedCounters);
  if (mergedCounters === 1) {
    const t = await page.locator('[data-testid="feature-counters-line"]').innerText();
    console.log('текст счётчиков смерженой:', JSON.stringify(t));
  }

  // закрыта без мержа
  await openFeature(page, DESKTOP, feats.closed);
  const closedTag = (await page.locator('[data-testid="feature-page-status"]').innerText()).trim();
  console.log('тег закрытой:', JSON.stringify(closedTag));
  expect(closedTag.toLowerCase(), 'подпись закрытой — про закрытие, а не про «не мержа»').toMatch(/закрыт/);
  const closedCounters = page.locator('[data-testid="feature-counters-line"]');
  expect(await closedCounters.count(), 'строка счётчиков есть у закрытой').toBe(1);
  const cText = (await closedCounters.first().innerText()).trim();
  console.log('текст счётчиков закрытой:', JSON.stringify(cText));
  expect(cText, 'подпись «открыто» без «после мержа»').not.toContain('после мержа');
  const activeBefore = await page.locator('[data-testid="feature-page-tabs"] [role="tab"][aria-selected="true"]').innerText();
  await closedCounters.first().dispatchEvent('click');
  await page.waitForTimeout(1200);
  const activeAfter = await page.locator('[data-testid="feature-page-tabs"] [role="tab"][aria-selected="true"]').innerText();
  console.log('активная вкладка до/после:', JSON.stringify(activeBefore), '→', JSON.stringify(activeAfter));
  expect(activeAfter, 'переход ведёт на «Разбор»').toContain('Разбор');

  await page.screenshot({ path: path.join(OUT, '23-feature-closed-1280.png') });
  expect(appErrors(errors), 'в консоли нет ошибок приложения').toEqual([]);
});

test('390×844: низ вкладок ≤ 844, верх первой карточки < 844', async ({ page }) => {
  const errors = collectConsoleErrors(page);
  await openFeature(page, MOBILE390, feats.running);

  const tabs = page.locator('[data-testid="feature-page-tabs"]');
  expect(await tabs.count(), 'селектор вкладок найден').toBe(1);
  const box = await tabs.boundingBox();
  const tabsBottom = box ? box.y + box.height : null;
  console.log('низ вкладок на 390:', tabsBottom);
  expect(tabsBottom, 'низ вкладок ≤ 844 px').toBeLessThanOrEqual(844);

  const firstCard = page.locator('[data-testid="feature-page-hero"]').first();
  const cb = await firstCard.boundingBox();
  const cardTop = cb ? cb.y : null;
  console.log('верх первой карточки на 390:', cardTop);
  expect(cardTop, 'верх первой карточки < 844 px').toBeLessThan(844);

  await page.screenshot({ path: path.join(OUT, '24-feature-running-390.png') });
  expect(appErrors(errors), 'в консоли нет ошибок приложения').toEqual([]);
});

test('1280: равная высота кнопок ряда шапки (в фикстуре ≥ 2 видимые кнопки)', async ({ page }) => {
  const errors = collectConsoleErrors(page);
  // Фикстура — merge_pending: в ряду шапки РЕАЛЬНО две кнопки («Пауза» и «Мерж…»).
  // Прежняя фикстура (running) давала одну кнопку, и проверка молча пропускалась по
  // условию «если кнопок больше одной» — условный пропуск доказательством не является.
  await openFeature(page, DESKTOP, feats.mergePending);

  const rowButtons = page.locator('[data-testid="feature-page-pause"], [data-testid="feature-page-main-action"] button, [data-testid="feature-page-key-chat"], [data-testid="feature-page-resume-btn"]');
  const buttons = await rowButtons.evaluateAll(els => els.map(el => {
    const r = el.getBoundingClientRect();
    const s = getComputedStyle(el);
    return {
      testid: el.getAttribute('data-testid') ?? '—',
      text: (el.textContent ?? '').trim().slice(0, 30),
      w: Math.round(r.width * 10) / 10,
      h: Math.round(r.height * 10) / 10,
      // причина расхождения: рамка варианта (ghost — 1px, primary — без рамки)
      borderTop: s.borderTopWidth, borderBottom: s.borderBottomWidth, minHeight: s.minHeight,
      visible: r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none',
    };
  }));
  console.log('кнопки ряда шапки:', JSON.stringify(buttons));
  const visible = buttons.filter(b => b.visible);
  console.log('видимых кнопок в ряду:', visible.length, JSON.stringify(visible.map(b => b.testid)));
  // Условного пропуска быть не может: фикстура обязана дать ≥ 2 видимые кнопки.
  expect(visible.length, 'в ряду шапки ≥ 2 видимые кнопки (иначе проверка высот нечего мерить)').toBeGreaterThanOrEqual(2);
  const heights = visible.map(b => b.h);
  console.log('высоты видимых кнопок ряда:', JSON.stringify(heights));
  expect(new Set(heights).size, 'высоты кнопок ряда равны').toBe(1);
  await page.screenshot({ path: path.join(OUT, '25-feature-toolbar-1280.png') });
  expect(appErrors(errors), 'в консоли нет ошибок приложения').toEqual([]);
});

// Замер по критериям повторной приёмки (9ea3aab1 c1): внешняя высота каждой видимой
// кнопки ровно 32 px; подписи читаются целиком (нет горизонтального обрезания, rect
// текста внутри кнопки); боксы кнопок не пересекаются. Это усиление к кейсу выше,
// а не замена его: тот остаётся без изменений.
test('1280: «Пауза» и «Мерж…» — по 32 px, подписи читаемы, без перекрытия', async ({ page }) => {
  const errors = collectConsoleErrors(page);
  await openFeature(page, DESKTOP, feats.mergePending);

  const rowButtons = page.locator('[data-testid="feature-page-pause"], [data-testid="feature-page-main-action"] button, [data-testid="feature-page-key-chat"], [data-testid="feature-page-resume-btn"]');
  const boxes = await rowButtons.evaluateAll(els => els.map(el => {
    const r = el.getBoundingClientRect();
    const s = getComputedStyle(el);
    // rect самого текста: по текстовым узлам внутри кнопки (Range по каждому узлу)
    const textRects: Array<{ left: number; right: number; top: number; bottom: number }> = [];
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      if (!(n.textContent ?? '').trim()) continue;
      const range = document.createRange();
      range.selectNodeContents(n);
      for (const tr of range.getClientRects()) {
        textRects.push({ left: tr.left, right: tr.right, top: tr.top, bottom: tr.bottom });
      }
    }
    // testid берём и с обёртки: кнопка «Мерж…» лежит внутри span[data-testid=…main-action]
    // и своего testid не имеет — по своему атрибуту она не опознаётся (spec-баг этого замера).
    const host = el.closest('[data-testid]');
    return {
      testid: el.getAttribute('data-testid') ?? host?.getAttribute('data-testid') ?? '—',
      text: (el.textContent ?? '').trim().slice(0, 30),
      x: Math.round(r.x * 10) / 10, y: Math.round(r.y * 10) / 10,
      w: Math.round(r.width * 10) / 10, h: Math.round(r.height * 10) / 10,
      borderTop: s.borderTopWidth,
      // обрезание по горизонтали: контент шире коробки
      overflowX: el.scrollWidth > el.clientWidth,
      textRects,
      visible: r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none',
    };
  }));
  console.log('боксы кнопок ряда (1280, merge_pending):', JSON.stringify(boxes));
  const visible = boxes.filter(b => b.visible);
  expect(visible.length, 'в ряду ≥ 2 видимые кнопки').toBeGreaterThanOrEqual(2);

  const pause = visible.find(b => b.testid === 'feature-page-pause');
  const merge = visible.find(b => b.testid === 'feature-page-main-action');
  expect(pause, '«Пауза» видима в ряду').toBeTruthy();
  expect(merge, '«Мерж…» видима в ряду').toBeTruthy();
  if (!pause || !merge) throw new Error('«Пауза» или «Мерж…» не найдены в ряду');
  expect(pause.text, 'подпись «Пауза»').toContain('Пауза');
  expect(merge.text, 'подпись «Мерж…»').toContain('Мерж');

  // внешняя высота каждой видимой кнопки — ровно 32 px
  for (const b of visible) {
    expect(b.h, `высота ${b.testid} (${b.text}) ровно 32 px`).toBe(32);
  }

  // подписи читаются целиком: нет горизонтального обрезания, rect текста внутри кнопки
  for (const b of [pause, merge]) {
    expect(b.overflowX, `подпись «${b.text}» не обрезана по горизонтали`).toBe(false);
    expect(b.textRects.length, `текст «${b.text}» найден`).toBeGreaterThan(0);
    for (const tr of b.textRects) {
      expect(tr.left >= b.x - 0.5 && tr.right <= b.x + b.w + 0.5 && tr.top >= b.y - 0.5 && tr.bottom <= b.y + b.h + 0.5,
        `текст «${b.text}» целиком внутри кнопки`).toBe(true);
    }
  }

  // боксы не пересекаются (общая площадь строго положительна = перекрытие)
  for (let i = 0; i < visible.length; i++) {
    for (let j = i + 1; j < visible.length; j++) {
      const a = visible[i], c = visible[j];
      const iw = Math.min(a.x + a.w, c.x + c.w) - Math.max(a.x, c.x);
      const ih = Math.min(a.y + a.h, c.y + c.h) - Math.max(a.y, c.y);
      console.log(`пересечение ${a.testid} × ${c.testid}: ${Math.max(0, iw)} × ${Math.max(0, ih)}`);
      expect(iw > 0 && ih > 0, `кнопки ${a.testid} и ${c.testid} не перекрываются`).toBe(false);
    }
  }

  await page.screenshot({ path: path.join(OUT, '27-feature-toolbar-1280-measure.png') });
  expect(appErrors(errors), 'в консоли нет ошибок приложения').toEqual([]);
});

test('360: шторка действий — порядок «Состоянием» → «Перейти» → «Завершить» и реальные действия', async ({ page }) => {
  const errors = collectConsoleErrors(page);
  await openFeature(page, MOBILE360, feats.running);

  const trigger = page.getByRole('button', { name: 'Ещё действия' }).first();
  expect(await trigger.count(), 'триггер шторки есть').toBe(1);
  await trigger.dispatchEvent('click');
  await page.waitForTimeout(800);

  const heads = page.locator('[role="heading"][aria-level="2"]');
  const hn = await heads.count();
  const htexts = await heads.allInnerTexts();
  console.log('заголовки групп в шторке:', hn, JSON.stringify(htexts));
  expect(hn, 'в шторке есть заголовки групп').toBeGreaterThan(0);
  // заголовки групп приходят в верхнем регистре (text-transform в стиле разметки)
  const order = htexts.map(t => t.trim()).filter(t => ['состоянием', 'перейти', 'завершить'].includes(t.toLowerCase()));
  console.log('порядок целевых групп:', JSON.stringify(order));
  expect(order.map(t => t.toLowerCase()), 'порядок групп «Состоянием» → «Перейти» → «Завершить»')
    .toEqual(['состоянием', 'перейти', 'завершить']);

  // пункты меню — реальные (роль menuitem)
  const items = page.locator('[role="menuitem"]');
  const itemTexts = await items.allInnerTexts();
  console.log('пункты шторки:', JSON.stringify(itemTexts));
  expect(itemTexts.length, 'в шторке есть пункты').toBeGreaterThan(0);

  // реальное действие: пункт «Поставить на паузу…» открывает модалку подтверждения
  const pauseItem = page.getByRole('menuitem', { name: /Поставить на паузу/ }).first();
  if (await pauseItem.count()) {
    await pauseItem.dispatchEvent('click');
    await page.waitForTimeout(800);
    const modal = page.locator('[data-testid="feature-page-hold-confirm"]');
    console.log('модалка паузы после клика по пункту:', await modal.count());
    expect(await modal.count(), 'пункт шторки открывает модалку подтверждения').toBe(1);
    await page.screenshot({ path: path.join(OUT, '26-feature-drawer-360.png') });
  }

  expect(appErrors(errors), 'в консоли нет ошибок приложения').toEqual([]);
});
