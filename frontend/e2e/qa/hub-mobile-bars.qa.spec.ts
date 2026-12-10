// QA-1 · приёмка мобильных «Чатов» (переключатель вида, поиск по проектам) и полосы
// задач фичи. Живой прогон трёх сдач: ef97f8ddf (переключатель), d8bd52a31 (поиск),
// dd40de8aa (полоса трекера). Стенд — из рабочего дерева master, данные — QA-набор andrey.
//
// Сценарии: 360/390/1440, светлая/тёмная. Фикстуры — свой проект с двумя чатами
// (главный закреплён) и личный чат; шаги для фичи «0 задач → задачи появились» заводятся
// через API и удаляются в afterAll.
import { mkdirSync } from 'node:fs';
import { test, expect, type APIRequestContext, type BrowserContext, type Locator, type Page } from '@playwright/test';
import { api, collectConsoleErrors, login, seed, type Api } from './helpers';

const PREFIX = 'qa-qa1-';
const SHOTS = '/home/an/Sources/ClaudeCodeServer/.cc-attachments/qa-mobile-qa1';
mkdirSync(SHOTS, { recursive: true });

// Реальные фичи QA-набора andrey (проверены через GET /api/tasks/features/index).
const FID_ZERO = 'b7084da4-ea6b-4f4f-8b68-420ce897f1d8';   // 0 шагов, чат виден, idle
const FID_14 = '76117203-5303-4cc6-bd1b-05616823105f';     // 14 шагов (10+), merged
const FID_319 = '45af8178-8435-4746-8f13-bd3cc781585e';    // 319 шагов (30+), merged
const CHAT_FEATURE = 'Текстовый клиент для приложения';
const CHAT_ARCHIVED = 'Баланс подписки Chat GPT';

const shot = (name: string) => `${SHOTS}/${name}`;

let request: APIRequestContext;
let token: string;
let client: Api;
let seeded: ReturnType<typeof seed>;
let projectId = '';
let mainName = '';
let secondName = '';
let personalName = '';
let chatMainId = '';
let personalId = '';
const createdTasks: string[] = [];

async function dismissToasts(page: Page): Promise<void> {
  await page.keyboard.press('Escape').catch(() => {});
  const closer = page.locator('[data-testid="toast"] button[title="Закрыть"]');
  for (let i = 0; i < 6; i++) {
    if (await closer.count() === 0) break;
    await closer.first().click({ timeout: 1000 }).catch(() => {});
  }
}

// Открыть мобильный хаб «Чаты» с заданной шириной, темой и видом списка.
async function boot(page: Page, context: BrowserContext, opts: { width: number; theme: 'light' | 'dark'; view: 'list' | 'projects' | 'features' }): Promise<void> {
  await page.setViewportSize({ width: opts.width, height: 900 });
  // Инициализация один раз на контекст: иначе addInitScript выполняется и на reload,
  // возвращая вид к исходному и ломая проверку «выбор переживает перезагрузку».
  await context.addInitScript(([tk, th, vw]) => {
    if (localStorage.getItem('__qa_booted')) return;
    localStorage.setItem('cc_token', tk as string);
    localStorage.setItem('theme-mode', th as string);
    localStorage.setItem('cc_chats_hub_view', vw as string);
    localStorage.setItem('__qa_booted', '1');
  }, [token, opts.theme, opts.view] as const);
  await page.goto('/#/chats');
  await expect(page.locator('#root')).not.toBeEmpty({ timeout: 30000 });
  await dismissToasts(page);
}

const seg = (page: Page, label: string) => page.getByRole('button', { name: label, exact: true });
const scroller = (page: Page) => page.locator('[data-testid="chats-scroll"]');
const searchField = (page: Page) => page.getByPlaceholder('Поиск по чатам');
const results = (page: Page) => page.getByRole('listbox', { name: 'Результаты поиска' });
// Результат поиска по имени чата: доступное имя строки начинается с названия,
// дальше — время и персона. Якорь в начале отсекает совпадения по сниппетам.
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const resultByName = (page: Page, name: string) => page.getByRole('option', { name: new RegExp('^' + escapeRe(name)) });

// Замер полосы трекера: ширина хоста, контейнера, сегментов, зазор, подпись aria.
async function barMetrics(bar: Locator): Promise<{
  width: number; height: number; container: number; gap: string;
  segs: Array<{ key: string; width: number }>; segSum: number; aria: string; overflowX: number;
}> {
  return bar.evaluate(el => {
    const host = el as HTMLElement;
    const parent = host.parentElement as HTMLElement;
    const style = getComputedStyle(host);
    const segs = Array.from(host.children)
      .filter(c => (c.getAttribute('data-testid') || '').startsWith('feature-bar-'))
      .map(c => ({ key: c.getAttribute('data-testid') || '', width: c.getBoundingClientRect().width }));
    return {
      width: host.getBoundingClientRect().width,
      height: host.getBoundingClientRect().height,
      container: parent.getBoundingClientRect().width,
      gap: style.columnGap || style.gap,
      segs,
      segSum: segs.reduce((a, s) => a + s.width, 0),
      aria: host.getAttribute('aria-label') || '',
      overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    };
  });
}

// Числа корзин из aria-подписи полосы: «Готовность 69 %: 1 в master, 22 принято, 6 в работе».
// «в master» — ортогональный счётчик, в сегменты не входит — отбрасываем.
function countsFromAria(aria: string): number[] {
  const tail = aria.includes(':') ? aria.slice(aria.indexOf(':') + 1) : aria;
  return tail.split(',').map(s => s.trim()).filter(Boolean)
    .filter(s => !s.includes('в master'))
    .map(s => parseInt(s, 10))
    .filter(n => Number.isFinite(n));
}

test.describe.configure({ mode: 'serial' });

test.beforeAll(async ({ playwright, baseURL }) => {
  request = await playwright.request.newContext({ baseURL });
  token = await login(request);
  client = api(request, token);
  seeded = seed(client);

  const stamp = Date.now();
  const project = await seeded.project(`${PREFIX}p-${stamp}`, `/tmp/${PREFIX}p-${stamp}`);
  projectId = project.id;
  mainName = `${PREFIX}chat-main-${stamp}`;
  secondName = `${PREFIX}chat-second-${stamp}`;
  personalName = `${PREFIX}personal-${stamp}`;
  // Модель задаём явно: дефолтный провайдер владельца на стенде не настроен (GPT без ключа),
  // а сдача про чаты и отправку — ход должен идти в подставной движок aud-opus.
  const main = await client.post<{ id: string }>(`/api/projects/${projectId}/sessions`, { name: mainName, model: 'aud-opus' });
  chatMainId = main.id;
  await client.post(`/api/projects/${projectId}/sessions`, { name: secondName, model: 'aud-opus' });
  // Закреплённый чат должен идти первым внутри своей группы, хотя он не самый свежий.
  await client.put(`/api/chats/${chatMainId}/user-state`, { pinned: true });
  const personal = await client.post<{ id: string }>('/api/chats', { name: personalName, model: 'aud-opus' });
  personalId = personal.id;
});

test.afterAll(async () => {
  for (const id of createdTasks.splice(0)) await client.del(`/api/tasks/${id}`).catch(() => {});
  if (personalId) await client.del(`/api/chats/${personalId}`).catch(() => {});
  await seeded?.cleanup();
  await request?.dispose();
});

test('360 · светлая: переключатель вида — один ряд, цели ≥40, архив, прокрутка, поиск', async ({ page, context }) => {
  const errors = collectConsoleErrors(page);
  await boot(page, context, { width: 360, theme: 'light', view: 'list' });

  // 1. Три сегмента, один ряд, без горизонтальной прокрутки, тач-цели ≥40.
  const labels = ['Список', 'По проектам', 'По фичам'];
  const boxes: Array<{ x: number; y: number; width: number; height: number }> = [];
  for (const label of labels) {
    const b = seg(page, label);
    await expect(b).toBeVisible();
    const box = await b.boundingBox();
    expect(box, `сегмент «${label}» не измерен`).not.toBeNull();
    boxes.push(box!);
  }
  const tops = boxes.map(b => Math.round(b.y));
  expect(new Set(tops).size, `сегменты не в один ряд: ${tops.join(',')}`).toBe(1);
  for (const [i, b] of boxes.entries()) {
    expect(b.width, `ширина сегмента «${labels[i]}»`).toBeGreaterThanOrEqual(40);
    expect(b.height, `высота сегмента «${labels[i]}»`).toBeGreaterThanOrEqual(40);
  }
  const track = await seg(page, 'Список').evaluate(el => {
    const p = el.parentElement as HTMLElement;
    return { sw: p.scrollWidth, cw: p.clientWidth };
  });
  expect(track.sw, 'дорожка сегментов не прокручивается').toBeLessThanOrEqual(track.cw + 1);

  // 2. Список обрезан серверным потолком — есть короткая пометка.
  await expect(page.getByText('Показаны не все чаты')).toBeVisible({ timeout: 15000 });

  // 3. «Архив» выключен по умолчанию: архивного чата нет, обычный есть.
  const archivedPill = page.getByText('Архив', { exact: true }).first();
  const chipBgOff = await archivedPill.evaluate(el => getComputedStyle(el).backgroundColor);
  await expect(page.getByText(CHAT_ARCHIVED, { exact: true })).toHaveCount(0);
  await expect(page.getByText(CHAT_FEATURE, { exact: true }).first()).toBeVisible({ timeout: 20000 });
  await archivedPill.click();
  await expect(page.getByText(CHAT_ARCHIVED, { exact: true }).first()).toBeVisible({ timeout: 20000 });
  await expect(page.getByText(CHAT_FEATURE, { exact: true })).toHaveCount(0);
  const chipBgOn = await page.getByText('Архив', { exact: true }).first().evaluate(el => getComputedStyle(el).backgroundColor);
  expect(chipBgOn, 'чип «Архив» не переключился визуально').not.toBe(chipBgOff);
  await page.getByText('Архив', { exact: true }).first().click();
  await expect(page.getByText(CHAT_FEATURE, { exact: true }).first()).toBeVisible({ timeout: 20000 });

  // 4. Прокрутка сохраняется при смене вида.
  await scroller(page).evaluate(el => { el.scrollTop = 600; });
  await expect.poll(() => scroller(page).evaluate(el => el.scrollTop)).toBeGreaterThan(500);
  await seg(page, 'По проектам').click();
  await expect(page.locator('[data-testid^="hub-project-group-"]').first()).toBeVisible({ timeout: 20000 });
  const afterSwitch = await scroller(page).evaluate(el => el.scrollTop);
  expect(Math.abs(afterSwitch - 600), `прокрутка не сохранена: ${afterSwitch}`).toBeLessThanOrEqual(2);

  // 5. Известный минор: при активном поиске переключатель виден и кликабелен, но
  //    картинку не меняет — выдача поиска рендерится выше ветки вида.
  await seg(page, 'Список').click();
  await searchField(page).fill(mainName);
  await expect(results(page)).toBeVisible({ timeout: 15000 });
  await expect(resultByName(page, mainName)).toBeVisible();
  await seg(page, 'По проектам').click();
  await expect(results(page), 'при активном поиске выдача должна остаться (известный минор)').toBeVisible();
  await expect(resultByName(page, mainName)).toBeVisible();
  await expect(page.locator('[data-testid^="hub-project-group-"]'), 'группы под поиском не рисуются').toHaveCount(0);
  await expect(searchField(page), 'смена вида не снимает поиск').toHaveValue(mainName);
  await page.screenshot({ path: shot('360-light-known-minor-search-view.png') });

  // 6. Выбор вида переживает перезагрузку.
  await searchField(page).fill('');
  await seg(page, 'По проектам').click();
  await expect(page.locator('[data-testid^="hub-project-group-"]').first()).toBeVisible({ timeout: 20000 });
  const scrolledTo = 400;
  await scroller(page).evaluate((el, v) => { el.scrollTop = v; }, scrolledTo);
  await page.reload();
  await expect(page.locator('[data-testid^="hub-project-group-"]').first()).toBeVisible({ timeout: 30000 });
  const activeWeight = await seg(page, 'По проектам').evaluate(el => getComputedStyle(el).fontWeight);
  expect(activeWeight, 'после перезагрузки активен не выбранный вид').toBe('600');

  await page.screenshot({ path: shot('360-light-projects.png') });
  expect(errors.filter(e => !/Failed to load resource/.test(e)), 'ошибки консоли').toEqual([]);
});

test('360 · светлая: «По проектам» — порядок, закреплённые, открытие и отправка', async ({ page, context }) => {
  const errors = collectConsoleErrors(page);
  await boot(page, context, { width: 360, theme: 'light', view: 'projects' });

  const groups = page.locator('[data-testid^="hub-project-group-"]');
  await expect(groups.first()).toBeVisible({ timeout: 30000 });

  // Группы: проекты по алфавиту (ru), «Без проекта» последней.
  const keys = await groups.evaluateAll(els => els.map(e => e.getAttribute('data-testid') || ''));
  expect(keys[keys.length - 1], '«Без проекта» должна быть последней группой').toBe('hub-project-group-none');
  const titles = await groups.evaluateAll(els => els.map(e => (e.firstElementChild?.textContent || '').trim()));
  const projectTitles = titles.slice(0, -1);
  expect(projectTitles, 'проекты не по алфавиту').toEqual([...projectTitles].sort((a, b) => a.localeCompare(b, 'ru')));
  expect(titles[titles.length - 1]).toBe('Без проекта');

  // Внутри группы проекта: закреплённый чат первым (он не самый свежий).
  const group = page.locator(`[data-testid="hub-project-group-${projectId}"]`);
  await group.scrollIntoViewIfNeeded();
  const rows = group.locator('[role="button"]');
  await expect(rows.first(), 'закреплённый чат не первый в группе').toContainText(mainName);
  expect(await rows.count()).toBeGreaterThanOrEqual(2);

  // Тап по проектному чату открывает его; отправка сообщения доходит до ответа.
  await rows.first().click();
  await expect(page.locator('[data-testid="chat-panel"]')).toBeVisible({ timeout: 20000 });
  const composer = page.locator('textarea.cc-composer-input');
  await expect(composer).toBeVisible({ timeout: 15000 });
  const message = `${PREFIX}привет-${Date.now()}`;
  await composer.fill(message);
  await page.locator('[data-composer-send]').click();
  await expect(page.getByText(message, { exact: false }).first(), 'сообщение человека не появилось').toBeVisible({ timeout: 15000 });
  await expect(page.getByText('Готово:', { exact: false }).first(), 'ответ исполнителя не пришёл').toBeVisible({ timeout: 120000 });
  await page.screenshot({ path: shot('360-light-chat-sent.png') });

  // Назад к списку и поиск: проектный чат находится и открывается.
  await page.locator('[title="Назад к списку"]').click();
  await expect(searchField(page)).toBeVisible({ timeout: 15000 });
  await searchField(page).fill(mainName);
  await expect(results(page)).toBeVisible({ timeout: 15000 });
  await resultByName(page, mainName).click();
  await expect(page.locator('[data-testid="chat-panel"]')).toBeVisible({ timeout: 20000 });
  await page.locator('[title="Назад к списку"]').click();

  // Личный чат по-прежнему находится.
  await searchField(page).fill(personalName);
  await expect(resultByName(page, personalName)).toBeVisible({ timeout: 15000 });
  await resultByName(page, personalName).click();
  await expect(page.locator('[data-testid="chat-panel"]')).toBeVisible({ timeout: 20000 });
  await page.locator('[title="Назад к списку"]').click();

  // Архивный проектный чат: включаем «Архив» и ищем.
  await page.getByText('Архив', { exact: true }).first().click();
  await searchField(page).fill('Баланс подписки');
  await expect(resultByName(page, CHAT_ARCHIVED), 'архивный проектный чат не найден').toBeVisible({ timeout: 15000 });
  await resultByName(page, CHAT_ARCHIVED).click();
  await expect(page.locator('[data-testid="chat-panel"]')).toBeVisible({ timeout: 20000 });
  await page.locator('[title="Назад к списку"]').click();
  // Архив включён: смена вида не сбрасывает фильтр — в «По проектам» тоже только архивные.
  await searchField(page).fill('');
  await seg(page, 'По проектам').click();
  await expect(page.getByText(CHAT_ARCHIVED, { exact: true }).first(), 'фильтр «Архив» потерялся при смене вида').toBeVisible({ timeout: 20000 });
  await expect(page.getByText(CHAT_FEATURE, { exact: true }), 'обычный чат попал в архивный вид').toHaveCount(0);
  await seg(page, 'Список').click();
  // Выключаем «Архив»: следующие проверки — про обычные видимые чаты.
  await page.getByText('Архив', { exact: true }).first().click();
  await expect(page.getByText(CHAT_FEATURE, { exact: true }).first()).toBeVisible({ timeout: 20000 });

  // Видимые в списке чаты находятся поиском (выборка из разных проектов).
  for (const name of ['Проблема с конвейером', 'Интервью и анализ прототипа']) {
    await searchField(page).fill(name);
    await expect(resultByName(page, name), `видимый чат «${name}» не найден поиском`).toBeVisible({ timeout: 15000 });
  }

  await page.screenshot({ path: shot('360-light-search-archive.png') });
  expect(errors.filter(e => !/Failed to load resource/.test(e)), 'ошибки консоли').toEqual([]);
});

test('390 · тёмная: «По фичам», полоса задач (1–3, 10+, 30+) и попап «По трекеру»', async ({ page, context }) => {
  const errors = collectConsoleErrors(page);
  await boot(page, context, { width: 390, theme: 'dark', view: 'features' });
  await expect(page.locator('[data-testid^="hub-feature-group-"]').first()).toBeVisible({ timeout: 30000 });

  // «Без фичи» последней, заголовок фичи со стадией.
  const keys = await page.locator('[data-testid^="hub-feature-group-"]').evaluateAll(els => els.map(e => e.getAttribute('data-testid') || ''));
  expect(keys[keys.length - 1], '«Без фичи» должна быть последней группой').toBe('hub-feature-group-none');
  const g14 = page.locator(`[data-testid="hub-feature-group-${FID_14}"]`);
  await g14.scrollIntoViewIfNeeded();
  await expect(g14.locator('[data-testid="feature-group-body"]')).toContainText('Транскрибация');
  expect((await g14.locator('[data-testid="feature-group-status"]').textContent() || '').trim().length).toBeGreaterThan(0);

  // Тап по заголовку ведёт на страницу фичи.
  await g14.locator('[data-testid="feature-group-body"]').click();
  // На мобиле страница фичи — отдельная раскладка (FeaturePageMobile), заголовка hero нет.
  await expect(
    page.locator('[data-testid="feature-mobile-body"], [data-testid="feature-page-hero-title"]').first(),
    'страница фичи не открылась',
  ).toBeVisible({ timeout: 40000 });
  // Возврат в хаб: перезагрузка, чтобы hash-маршрут применился на старте (страница фичи
  // переключила таб на «Проекты»).
  await page.goto('/#/chats');
  await page.reload();
  await expect(page.locator('[data-testid^="hub-feature-group-"]').first()).toBeVisible({ timeout: 30000 });

  // 10+ задач: полоса заполняет ширину контейнера без остатка.
  const b14 = g14.locator('[data-testid="feature-group-bar"]');
  await expect(b14).toBeVisible();
  const m14 = await barMetrics(b14);
  expect(m14.height, 'высота полосы').toBeCloseTo(4, 0);
  expect(m14.gap).toContain('2');
  // Заполнение меряем по ширине самой полосы (100% контентной части), а не по
  // bounding-ширине родителя: у родителя есть внутренние поля 12 px.
  expect(m14.segSum + 2 * (m14.segs.length - 1), '10+ задач: полоса не заполняет ширину').toBeCloseTo(m14.width, 0);
  console.log('QA-полоса-14', JSON.stringify({ width: m14.width, segSum: m14.segSum, segs: m14.segs, aria: m14.aria }));

  // 30+ задач: полоса не вылезает за контейнер (торальная обрезка внутри), страница без overflow.
  const g319 = page.locator(`[data-testid="hub-feature-group-${FID_319}"]`);
  await g319.scrollIntoViewIfNeeded();
  const b319 = g319.locator('[data-testid="feature-group-bar"]');
  await expect(b319).toBeVisible();
  const m319 = await barMetrics(b319);
  expect(m319.width, 'полоса шире контейнера').toBeLessThanOrEqual(m319.container + 1);
  expect(m319.overflowX, 'появился горизонтальный overflow страницы').toBeLessThanOrEqual(0);
  console.log('QA-полоса-319', JSON.stringify({ width: m319.width, segSum: m319.segSum, segs: m319.segs, aria: m319.aria }));
  await page.screenshot({ path: shot('390-dark-features.png') });
  await g319.screenshot({ path: shot('390-dark-319-clipped.png') });

  // 1–3 задачи: фича без плана → 0 сегментов; задачи появляются → полоса пересчитывается.
  const g0 = page.locator(`[data-testid="hub-feature-group-${FID_ZERO}"]`);
  await g0.scrollIntoViewIfNeeded();
  await expect(g0.locator('[data-testid="feature-group-bar"]'), 'у фичи без плана не должно быть полосы').toHaveCount(0);

  const stamp = Date.now();
  for (const [i, status] of ['todo', 'todo', 'done'].entries()) {
    const t = await client.post<{ id: string }>('/api/tasks', {
      title: `${PREFIX}step-${stamp}-${i}`, featureId: FID_ZERO, role: 'step', status,
    });
    createdTasks.push(t.id);
  }
  const b0 = g0.locator('[data-testid="feature-group-bar"]');
  let neededReload = false;
  try {
    await expect(b0, 'полоса не появилась после заведения задач').toBeVisible({ timeout: 25000 });
  } catch {
    neededReload = true;
    await page.reload();
    await expect(page.locator(`[data-testid="hub-feature-group-${FID_ZERO}"] [data-testid="feature-group-bar"]`), 'полоса не появилась и после перезагрузки').toBeVisible({ timeout: 30000 });
  }
  const b0Now = page.locator(`[data-testid="hub-feature-group-${FID_ZERO}"] [data-testid="feature-group-bar"]`);
  const m0 = await barMetrics(b0Now);
  const counts0 = countsFromAria(m0.aria);
  expect(counts0.reduce((a, b) => a + b, 0), 'число задач в подписи').toBe(3);
  // Единица — потолок 40: сегмент = count × 40, полоса заметно уже контейнера.
  for (const [i, s] of m0.segs.entries()) {
    expect(Math.abs(s.width - counts0[i] * 40), `сегмент ${s.key}: ${s.width} px при ${counts0[i]} задачах`).toBeLessThanOrEqual(1);
  }
  expect(m0.segSum, '1–3 задачи: полоса растянулась на всю ширину').toBeLessThan(m0.width * 0.7);
  console.log('QA-полоса-3', JSON.stringify({ width: m0.width, counts: counts0, segs: m0.segs, aria: m0.aria }));
  await g0.screenshot({ path: shot('390-dark-3-tasks-compact.png') });
  await page.screenshot({ path: shot('390-dark-bar-3-tasks.png') });

  // 10+ в этой же полосе: добавляем задачи — сумма сегментов заполняет ширину.
  for (let i = 3; i < 12; i++) {
    const t = await client.post<{ id: string }>('/api/tasks', {
      title: `${PREFIX}step-${stamp}-${i}`, featureId: FID_ZERO, role: 'step', status: 'todo',
    });
    createdTasks.push(t.id);
  }
  let live12 = true;
  try {
    await expect(b0Now, 'полоса не пересчиталась до 12 задач живьём').toHaveAttribute('aria-label', /10 в работе|11 в работе|12 в работе/, { timeout: 20000 });
  } catch {
    live12 = false;
    await page.reload();
    await expect(page.locator(`[data-testid="hub-feature-group-${FID_ZERO}"] [data-testid="feature-group-bar"]`), 'полоса не пересчиталась и после перезагрузки').toHaveAttribute('aria-label', /10 в работе|11 в работе|12 в работе/, { timeout: 30000 });
  }
  const m12 = await barMetrics(page.locator(`[data-testid="hub-feature-group-${FID_ZERO}"] [data-testid="feature-group-bar"]`));
  expect(m12.segSum + 2 * (m12.segs.length - 1), '10+ задач: полоса не заполнила ширину').toBeCloseTo(m12.width, 0);
  console.log('QA-полоса-12', JSON.stringify({ width: m12.width, segSum: m12.segSum, segs: m12.segs, aria: m12.aria, live12 }));

  // Разбор сценария ревью: полоса пересчиталась сама (без перезагрузки) или после неё.
  test.info().annotations.push({ type: 'bar-recalc', description: `0→3: ${neededReload ? 'после перезагрузки' : 'живьём'}; 3→12: ${live12 ? 'живьём' : 'после перезагрузки'}` });

  // Тап по строке чата открывает чат.
  await g14.scrollIntoViewIfNeeded();
  await g14.getByText('Проблема с конвейером', { exact: true }).click();
  await expect(page.locator('[data-testid="chat-panel"]')).toBeVisible({ timeout: 25000 });

  // Попап «По трекеру» — только десктопная поверхность: на мобиле пилюля плана
  // заменена статичной сводной строкой (ChatItemView, K-1), кнопки раскрытия нет.
  // Чат «Проблема с конвейером» — личный (виден в десктопном списке), фича 76117203,
  // 14 принято, inMaster 14 → штриховка «в master» на всей полосе.
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/#/chats/dc834630-e242-4780-b8a0-8c163adbdc2d');
  await expect(page.locator('[data-testid="chat-panel"]')).toBeVisible({ timeout: 25000 });
  const pill = page.locator('button[aria-label^="Показать "]').last();
  await expect(pill, 'пилюля плана/исполнения фичи не появилась').toBeVisible({ timeout: 40000 });
  await pill.scrollIntoViewIfNeeded();
  await pill.click();
  const tb = page.locator('[data-testid="feature-truth-bar"]');
  if (!(await tb.isVisible().catch(() => false))) {
    // Режим по умолчанию оказался «План хода» — переключаем на «Исполнение фичи».
    await page.getByRole('button', { name: 'Исполнение фичи', exact: true }).click();
  }
  await expect(tb, 'полоса в попапе «По трекеру» не появилась').toBeVisible({ timeout: 20000 });
  const mt = await barMetrics(tb);
  expect(mt.height, 'высота полосы в попапе').toBeCloseTo(4, 0);
  expect(mt.gap).toContain('2');
  await expect(tb.locator('[data-testid="feature-bar-master"]'), 'штриховка «в master» пропала').toBeVisible();
  expect(countsFromAria(mt.aria).length, 'корзины в попапе').toBeGreaterThanOrEqual(1);
  console.log('QA-полоса-попап', JSON.stringify({ width: mt.width, segs: mt.segs, aria: mt.aria }));
  await page.screenshot({ path: shot('1440-dark-truth-popup.png') });

  expect(errors.filter(e => !/Failed to load resource/.test(e)), 'ошибки консоли').toEqual([]);
});

test('1440 · светлая: десктопный список не затронут мобильным переключателем', async ({ page, context }) => {
  const errors = collectConsoleErrors(page);
  await boot(page, context, { width: 1440, theme: 'light', view: 'projects' });

  // Мобильного переключателя на десктопе нет.
  await expect(page.getByRole('button', { name: 'По проектам', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'По фичам', exact: true })).toHaveCount(0);

  // Десктопный список — прежний scope=mine: личный чат виден, проектный — нет.
  await expect(page.getByText(personalName, { exact: true }).first(), 'личный чат не виден в десктопном списке').toBeVisible({ timeout: 30000 });
  await expect(page.getByText(mainName, { exact: true }), 'проектный чат попал в десктопный список').toHaveCount(0);

  await page.screenshot({ path: shot('1440-light-desktop.png') });

  // Полоса задач в попапе «По трекеру» — светлая тема, тот же личный чат фичи.
  // Открываем строкой списка (чат вне проекта — он в десктопном списке).
  await page.getByText('Проблема с конвейером', { exact: true }).first().click();
  await expect(page.locator('[data-testid="chat-panel"]')).toBeVisible({ timeout: 25000 });
  const pill = page.locator('button[aria-label^="Показать "]').last();
  await expect(pill, 'пилюля плана/исполнения фичи не появилась').toBeVisible({ timeout: 40000 });
  await pill.click();
  const tb = page.locator('[data-testid="feature-truth-bar"]');
  if (!(await tb.isVisible().catch(() => false))) {
    await page.getByRole('button', { name: 'Исполнение фичи', exact: true }).click();
  }
  await expect(tb, 'полоса в попапе «По трекеру» не появилась').toBeVisible({ timeout: 20000 });
  await expect(tb.locator('[data-testid="feature-bar-master"]'), 'штриховка «в master» пропала в светлой теме').toBeVisible();
  await page.screenshot({ path: shot('1440-light-truth-popup.png') });

  expect(errors.filter(e => !/Failed to load resource/.test(e)), 'ошибки консоли').toEqual([]);
});
