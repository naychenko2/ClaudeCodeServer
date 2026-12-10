// QA-2 · повторная приёмка трёх пунктов полосы задач фичи в мобильном хабе:
//   1) дефект 4fa79f8f — 319 шагов в контейнере 360/390, светлая/тёмная (0c86550db);
//   2) дефект 5469abf0 — живой пересчёт 0→3 и 3→12 без перезагрузки (cbc84d734);
//   3) шаг abad0b8c — полоса, смонтированная без сегментов, меряется при живом появлении (e8cc441bf).
// Стенд — master (e8cc441bf), данные — QA-набор andrey; фикстуры: FID_319 (312 принято из 319),
// FID_ZERO (план есть, 0 шагов → bar truthy с пустыми сегментами).
import { mkdirSync } from 'node:fs';
import { test, expect, type APIRequestContext, type BrowserContext, type Locator, type Page } from '@playwright/test';
import { api, collectConsoleErrors, login, type Api } from './helpers';

const PREFIX = 'qa-qa2-';
const SHOTS = '/home/an/Sources/ClaudeCodeServer/.cc-attachments/qa-bars-qa2';
mkdirSync(SHOTS, { recursive: true });

const FID_ZERO = 'b7084da4-ea6b-4f4f-8b68-420ce897f1d8';   // план pending, 0 шагов, чаты есть
const FID_319 = '45af8178-8435-4746-8f13-bd3cc781585e';    // 319 шагов (312 принято)

const shot = (name: string) => `${SHOTS}/${name}`;

let request: APIRequestContext;
let token: string;
let userId = '';
let client: Api;
const createdTasks: string[] = [];
// Ожидание индекса для FID_319 на момент прогона — с ним сверяем aria-подпись полосы.
let exp319 = { accepted: 0, review: 0, work: 0, notCreated: 0, total: 0 };

async function dismissToasts(page: Page): Promise<void> {
  await page.keyboard.press('Escape').catch(() => {});
  const closer = page.locator('[data-testid="toast"] button[title="Закрыть"]');
  for (let i = 0; i < 6; i++) {
    if (await closer.count() === 0) break;
    await closer.first().click({ timeout: 1000 }).catch(() => {});
  }
}

// sub из JWT (id пользователя): реальный вход через форму кладёт его в cc_user_id,
// а без cc_user_id ChatsPage не зовёт joinUser → группа user_{id} не слушается и
// ни один task_changed в браузер не приходит (живой пересчёт становится непроверяемым).
function subOfToken(jwt: string): string {
  const part = jwt.split('.')[1] ?? '';
  const json = JSON.parse(Buffer.from(part.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'));
  return String(json.sub ?? '');
}

// Мобильный хаб «Чаты» с заданными шириной, темой и видом списка — как после входа через форму.
async function boot(page: Page, context: BrowserContext, opts: { width: number; theme: 'light' | 'dark'; view: 'list' | 'projects' | 'features' }): Promise<void> {
  await page.setViewportSize({ width: opts.width, height: 900 });
  await context.addInitScript(([tk, uid, th, vw]) => {
    if (localStorage.getItem('__qa_booted')) return;
    localStorage.setItem('cc_token', tk as string);
    localStorage.setItem('cc_user_id', uid as string);
    localStorage.setItem('theme-mode', th as string);
    localStorage.setItem('cc_chats_hub_view', vw as string);
    localStorage.setItem('__qa_booted', '1');
  }, [token, userId, opts.theme, opts.view] as const);
  await page.goto('/#/chats');
  await expect(page.locator('#root')).not.toBeEmpty({ timeout: 30000 });
  await dismissToasts(page);
}

interface Seg { key: string; width: number; right: number }
interface BarMetrics {
  width: number; height: number; container: number; gap: number;
  segs: Seg[]; segSum: number; aria: string; overflowX: number; hostRight: number;
}

// Замер полосы: ширина хоста и родителя, ширины сегментов, зазоры, aria, переполнение страницы.
async function barMetrics(bar: Locator): Promise<BarMetrics> {
  return bar.evaluate(el => {
    const host = el as HTMLElement;
    const parent = host.parentElement as HTMLElement;
    const style = getComputedStyle(host);
    const hostRect = host.getBoundingClientRect();
    const segs = Array.from(host.children)
      .filter(c => (c.getAttribute('data-testid') || '').startsWith('feature-bar-'))
      .map(c => {
        const r = c.getBoundingClientRect();
        return { key: c.getAttribute('data-testid') || '', width: r.width, right: r.right };
      });
    return {
      width: hostRect.width,
      height: hostRect.height,
      container: parent.getBoundingClientRect().width,
      gap: parseFloat(style.columnGap || style.gap || '0') || 0,
      segs,
      segSum: segs.reduce((a, s) => a + s.width, 0),
      aria: host.getAttribute('aria-label') || '',
      overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      hostRight: hostRect.right,
    };
  });
}

// Числа корзин из aria-подписи полосы: «Готовность 98 %: 312 принято, 1 в работе, 6 не заведено».
// «в master» — ортогональный счётчик, в сегменты не входит — отбрасываем.
function countsFromAria(aria: string): number[] {
  const tail = aria.includes(':') ? aria.slice(aria.indexOf(':') + 1) : aria;
  return tail.split(',').map(s => s.trim()).filter(Boolean)
    .filter(s => !s.includes('в master'))
    .map(s => parseInt(s, 10))
    .filter(n => Number.isFinite(n));
}

// Дождаться, пока полоса измерится и её сегменты получат ненулевую ширину.
async function settledBar(bar: Locator): Promise<BarMetrics> {
  await expect.poll(async () => (await barMetrics(bar)).segSum, { timeout: 15000 }).toBeGreaterThan(0);
  return barMetrics(bar);
}

// Сегменты укладываются в хост-контейнер, сегменты не обрезаны; при fill — ещё и заполняют его.
function expectBarFits(m: BarMetrics, label: string, opts: { fill?: boolean } = {}): number {
  const n = m.segs.length;
  const span = m.segSum + m.gap * Math.max(0, n - 1);
  expect(m.height, `${label}: высота полосы`).toBeCloseTo(4, 0);
  expect(m.width, `${label}: полоса шире родителя`).toBeLessThanOrEqual(m.container + 1);
  expect(span, `${label}: сумма сегментов с зазорами вылезла из контейнера (${m.segSum} + ${m.gap}×${n - 1} > ${m.width})`)
    .toBeLessThanOrEqual(m.width + 1);
  if (opts.fill !== false) {
    expect(span, `${label}: полоса не заполняет контейнер (${span} < ${m.width})`).toBeGreaterThanOrEqual(m.width - 2);
  }
  // Ни один сегмент не обрезан справа за пределами хоста.
  for (const s of m.segs) {
    expect(s.right, `${label}: сегмент ${s.key} вылез за правый край хоста`).toBeLessThanOrEqual(m.hostRight + 1);
  }
  expect(m.overflowX, `${label}: горизонтальный overflow страницы`).toBeLessThanOrEqual(0);
  return span;
}

test.describe.configure({ mode: 'serial' });

test.beforeAll(async ({ playwright, baseURL }) => {
  request = await playwright.request.newContext({ baseURL });
  token = await login(request);
  userId = subOfToken(token);
  expect(userId, 'в JWT должен быть sub (id пользователя)').toBeTruthy();
  client = api(request, token);

  // Страховка от хвостов прошлого упавшего прогона: у фикстуры FID_ZERO должно быть 0 шагов.
  const feat = await client.get<any>(`/api/tasks/features/${FID_ZERO}`);
  for (const s of (feat.run?.steps ?? []) as Array<{ id: string; title: string }>) {
    if (String(s.title || '').startsWith(PREFIX)) await client.del(`/api/tasks/${s.id}`).catch(() => {});
  }

  const index = await client.get<any>('/api/tasks/features/index');
  const f319 = (index.features as any[]).find(f => f.featureId === FID_319);
  expect(f319, 'фикстура FID_319 должна быть в индексе').toBeTruthy();
  exp319 = {
    accepted: f319.stepsAccepted ?? 0,
    review: f319.stepsReview ?? 0,
    work: f319.stepsWork ?? 0,
    notCreated: f319.stepsNotCreated ?? 0,
    total: f319.stepsTotal ?? 0,
  };
  console.log('QA2-фикстура-319', JSON.stringify(exp319));

  const f0 = (index.features as any[]).find(f => f.featureId === FID_ZERO);
  expect(f0, 'фикстура FID_ZERO должна быть в индексе').toBeTruthy();
  expect(f0.stepsTotal, 'FID_ZERO должна стартовать с 0 шагов').toBe(0);
});

test.afterAll(async () => {
  for (const id of createdTasks.splice(0)) await client.del(`/api/tasks/${id}`).catch(() => {});
  await request?.dispose();
});

async function createSteps(n: number, status: 'todo' | 'done', stamp: number, from = 0): Promise<void> {
  for (let i = from; i < n; i++) {
    const t = await client.post<{ id: string }>('/api/tasks', {
      title: `${PREFIX}step-${stamp}-${i}`, featureId: FID_ZERO, role: 'step', status,
    });
    createdTasks.push(t.id);
  }
}

// ── Пункт 1: дефект 4fa79f8f — 319 шагов в контейнере, 360/390, светлая/тёмная ──────────
for (const width of [360, 390] as const) {
  for (const theme of ['light', 'dark'] as const) {
    test(`${width} · ${theme}: полоса на 319 шагах целиком внутри контейнера, видна вся картина`, async ({ page, context }) => {
      const errors = collectConsoleErrors(page);
      await boot(page, context, { width, theme, view: 'features' });
      await expect(page.locator('[data-testid^="hub-feature-group-"]').first()).toBeVisible({ timeout: 30000 });

      const g = page.locator(`[data-testid="hub-feature-group-${FID_319}"]`);
      await g.scrollIntoViewIfNeeded();
      const bar = g.locator('[data-testid="feature-group-bar"]');
      await expect(bar, 'полоса фичи на 319 шагах не появилась').toBeVisible({ timeout: 20000 });
      const m = await settledBar(bar);
      const label = `${width}·${theme}·319`;
      const span = expectBarFits(m, label);
      console.log(`QA2-319-${width}-${theme}`, JSON.stringify({ width: m.width, container: m.container, segSum: m.segSum, gap: m.gap, segs: m.segs, aria: m.aria, span }));

      // Все корзины в aria — в сегментах, в том же порядке; сумма = stepsTotal.
      const counts = countsFromAria(m.aria);
      const expected = [exp319.accepted, exp319.review, exp319.work, exp319.notCreated].filter(c => c > 0);
      expect(counts, `${label}: корзины aria не совпали с индексом`).toEqual(expected);
      expect(counts.reduce((a, b) => a + b, 0), `${label}: сумма корзин ≠ 319`).toBe(exp319.total);
      expect(m.segs.length, `${label}: число сегментов ≠ числу корзин в aria`).toBe(counts.length);

      // Пропорции: ширина сегмента = count × unit, unit = (хост − зазоры) / сумма (minWidth 1 — допуск).
      const total = counts.reduce((a, b) => a + b, 0);
      const unit = (m.width - m.gap * Math.max(0, m.segs.length - 1)) / total;
      for (const [i, s] of m.segs.entries()) {
        const expWidth = Math.max(counts[i] * unit, 1);
        expect(Math.abs(s.width - expWidth), `${label}: сегмент ${s.key} ${s.width} px при ${counts[i]}×${unit.toFixed(2)}`)
          .toBeLessThanOrEqual(1.5);
      }

      // Ключевое: «принято» НЕ занимает всю полосу — открытые шаги (1 в работе, 6 не заведено) видны.
      expect(m.segs[0].key, `${label}: первый сегмент не «принято»`).toBe('feature-bar-accepted');
      const open = m.segs.slice(1).reduce((a, s) => a + s.width, 0);
      expect(open, `${label}: открытые шаги не видны — полоса читается как 100 %`).toBeGreaterThan(3);
      expect(m.segs[0].width, `${label}: «принято» растянуто на всю полосу`).toBeLessThan(m.width - 2);

      await g.screenshot({ path: shot(`${width}-${theme}-319-group.png`) });
      await page.screenshot({ path: shot(`${width}-${theme}-319-page.png`) });
      expect(errors.filter(e => !/Failed to load resource/.test(e)), 'ошибки консоли').toEqual([]);
    });
  }
}

// ── Пункт 2: дефект 5469abf0 — живой пересчёт 0→3 и 3→12 в хабе ─────────────────────
test('390 · светлая: живой пересчёт полосы в хабе — 0→3 и 3→12 без перезагрузки', async ({ page, context }) => {
  const errors = collectConsoleErrors(page);
  await boot(page, context, { width: 390, theme: 'light', view: 'features' });
  await expect(page.locator('[data-testid^="hub-feature-group-"]').first()).toBeVisible({ timeout: 30000 });

  const g = page.locator(`[data-testid="hub-feature-group-${FID_ZERO}"]`);
  await g.scrollIntoViewIfNeeded();
  const bar = g.locator('[data-testid="feature-group-bar"]');
  // 0 шагов → полосы нет; компонент уже смонтирован (bar truthy, сегментов нет).
  await expect(bar, 'у фикстуры с 0 шагов полосы быть не должно').toHaveCount(0);

  // 0 → 3: 2 в работе (todo) + 1 принято (done).
  const stamp = Date.now();
  const t3 = Date.now();
  await createSteps(2, 'todo', stamp);
  const done = await client.post<{ id: string }>('/api/tasks', { title: `${PREFIX}step-${stamp}-done`, featureId: FID_ZERO, role: 'step', status: 'done' });
  createdTasks.push(done.id);
  await expect(bar, 'полоса не появилась живьём после 0 → 3 (потребовалась перезагрузка — дефект)').toBeVisible({ timeout: 15000 });
  const ms3 = Date.now() - t3;
  const m3 = await settledBar(bar);
  const c3 = countsFromAria(m3.aria);
  expect(c3.reduce((a, b) => a + b, 0), '0→3: в подписи не 3 шага').toBe(3);
  const span3 = expectBarFits(m3, '0→3', { fill: false });
  // 1–3 шага компактны: единица — потолок 40 px, полоса заметно уже контейнера.
  for (const [i, s] of m3.segs.entries()) {
    expect(Math.abs(s.width - c3[i] * 40), `0→3: сегмент ${s.key} ${s.width} px при ${c3[i]}×40`).toBeLessThanOrEqual(1);
  }
  expect(span3, '0→3: полоса растянулась на всю ширину').toBeLessThan(m3.width * 0.7);
  console.log('QA2-live-0-3', JSON.stringify({ ms: ms3, width: m3.width, segSum: m3.segSum, segs: m3.segs, aria: m3.aria }));

  // 3 → 12 (всего 11 в работе, 1 принято): полоса должна пересчитаться сама.
  const t12 = Date.now();
  await createSteps(12, 'todo', stamp, 3);
  await expect.poll(async () => countsFromAria((await barMetrics(bar)).aria).reduce((a, b) => a + b, 0), { timeout: 15000 })
    .toBe(12);
  const ms12 = Date.now() - t12;
  const m12 = await settledBar(bar);
  expectBarFits(m12, '3→12');
  // При неизмеренном контейнере было бы 12×40 = 480 px при хосте ~318 — заведомо больше.
  expect(m12.segSum, '12 шагов: полоса не влезла в контейнер (следствие незамера)').toBeLessThanOrEqual(m12.width + 1);
  console.log('QA2-live-3-12', JSON.stringify({ ms: ms12, width: m12.width, segSum: m12.segSum, segs: m12.segs, aria: m12.aria }));
  // «В пределах нескольких секунд»: событие → debounce 1.5 с → перезапрос индекса.
  expect(ms3, '0→3: обновление дольше 12 с').toBeLessThanOrEqual(12000);
  expect(ms12, '3→12: обновление дольше 12 с').toBeLessThanOrEqual(12000);

  await g.screenshot({ path: shot('390-light-live-12.png') });

  // Уборка внутри теста: пункт 3 должен стартовать с 0 шагов.
  for (const id of createdTasks.splice(0)) await client.del(`/api/tasks/${id}`).catch(() => {});
  await expect(bar, 'после удаления шагов полоса осталась (живой пересчёт не сработал)').toHaveCount(0, { timeout: 15000 });

  expect(errors.filter(e => !/Failed to load resource/.test(e)), 'ошибки консоли').toEqual([]);
});

// ── Пункт 3: шаг abad0b8c — полоса, смонтированная без сегментов, меряется при живом появлении
test('390 · тёмная: полоса без сегментов при монтировании меряется, когда 40 шагов приходят живьём', async ({ page, context }) => {
  const errors = collectConsoleErrors(page);
  await boot(page, context, { width: 390, theme: 'dark', view: 'features' });
  await expect(page.locator('[data-testid^="hub-feature-group-"]').first()).toBeVisible({ timeout: 30000 });

  const g = page.locator(`[data-testid="hub-feature-group-${FID_ZERO}"]`);
  await g.scrollIntoViewIfNeeded();
  const bar = g.locator('[data-testid="feature-group-bar"]');
  await expect(bar, 'стартовое состояние: полосы при 0 шагах быть не должно').toHaveCount(0);

  // Один залп: 30 принято + 10 в работе = 40 шагов. Индекс придёт один раз (debounce), полоса
  // появится сразу крупной — при незамере было бы 10×40 + 30×40 = 1600 px под overflow: hidden.
  const stamp = Date.now();
  await createSteps(10, 'todo', stamp);
  await createSteps(40, 'done', stamp, 10);

  await expect(bar, 'полоса не появилась живьём после 0 → 40 (потребовалась перезагрузка — дефект)').toBeVisible({ timeout: 15000 });
  const m = await settledBar(bar);
  const span = expectBarFits(m, '0→40 поздние сегменты');
  const counts = countsFromAria(m.aria);
  expect(counts.reduce((a, b) => a + b, 0), '0→40: в подписи не 40 шагов').toBe(40);
  // 2 сегмента (принято 30, в работе 10); при неизмеренном контейнере сумма была бы 1600.
  expect(m.segs.length).toBe(2);
  expect(m.segSum, `полоса 1600 px вместо контейнера (${m.segSum} px при хосте ${m.width})`).toBeLessThanOrEqual(m.width + 1);
  const unit = (m.width - m.gap) / 40;
  expect(Math.abs(m.segs[0].width - 30 * unit), 'сегмент «принято» не той ширины').toBeLessThanOrEqual(1.5);
  expect(Math.abs(m.segs[1].width - 10 * unit), 'сегмент «в работе» не той ширины').toBeLessThanOrEqual(1.5);
  console.log('QA2-late-40', JSON.stringify({ width: m.width, container: m.container, segSum: m.segSum, gap: m.gap, segs: m.segs, aria: m.aria, span }));

  await g.screenshot({ path: shot('390-dark-late-40.png') });
  await page.screenshot({ path: shot('390-dark-late-40-page.png') });
  expect(errors.filter(e => !/Failed to load resource/.test(e)), 'ошибки консоли').toEqual([]);
});
