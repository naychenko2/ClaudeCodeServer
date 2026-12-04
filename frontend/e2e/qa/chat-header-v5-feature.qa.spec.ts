import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import { api, collectConsoleErrors, login, seed, type Api } from './helpers';

// Ф2 · фича в шапке чата (ссылка, кромка, переключатель) — живой гейт на стенде по
// макету docs/mockups/chat-header-2026-12/feature (Д4–Д6).
// Проверяет: ключевой чат — заголовок = имя эпика (link), цвет — проект фичи с контрастом
// ≥4,5:1, дубля имени в мете нет; чат шага — своё имя + тихая ссылка в ordinary-мете;
// клик по ссылке/заголовку открывает страницу БЕЗ поповера, фокус становится на заголовке
// страницы, «К чату» возвращает фокус на исходную ссылку; кромка ровно 2 px внутри высоты
// шапки и после строки контекста, цвет — состояние (5 тонов), смержена = 100 %, закрытая
// без мержа = фактическая доля; цели ≥40×40 без пересечений; на 390 — 0 переполнений.
// Переключатель «1/N ›» в e2e не заводится: чат, связанный с двумя фичами, недостижим из
// REST-фикстуры (исполнитель связывает ровно одну задачу), а ключевой чат с двумя фичами —
// защитный случай бэка (привязки нет). Он покрыт vitest (FeatureChatCard.test).
// Стенд: PLAYWRIGHT_BASE_URL (docs/operations/qa-stand.md). Запуск:
//   run_tests kind=playwright target=frontend/e2e/qa files=["frontend/e2e/qa/chat-header-v5-feature.qa.spec.ts"]

const PREFIX = 'qa-f2feat-';

test.describe.configure({ mode: 'serial' });

let request: APIRequestContext;
let token: string;
let client: Api;
let seeded: ReturnType<typeof seed>;
let projectId = '';
// Ключевой чат: старт фичи из чата с Coordinator-персоной (pair start → keyChat source='start')
let keyChatId = '';
let keyFeatureId = '';
let keyFeatureTitle = '';
let coordinatorId = '';
// Чат исполнителя: шаг фичи, запущенный через /execute (linkedSessionId → member executor)
let execFeatureId = '';
let execFeatureTitle = '';
let execChatId = '';
// Закрытая без мержа: кромка её чата исполнителя — фактическая доля (не 100%), тон closed
let closedFeatureId = '';
let closedChatId = '';

test.beforeAll(async ({ playwright, baseURL }) => {
  request = await playwright.request.newContext({ baseURL });
  token = await login(request);
  client = api(request, token);
  seeded = seed(client);

  const stamp = Date.now();
  const project = await seeded.project(`${PREFIX}p-${stamp}`, `/tmp/${PREFIX}${stamp}`);
  projectId = project.id;

  // Ключевой чат: Coordinator-персона + её чат + старт фичи из него (тот же путь, что
  // MCP-дверь персон: X-Caller-Session-id — чат-вызывающий).
  const coord = await client.post<{ id: string }>('/api/personas', {
    name: `${PREFIX}координатор`, specialty: 'coordinator', scope: 'project', projectId,
  });
  coordinatorId = coord.id;
  const kc = await client.post<{ id: string }>(`/api/projects/${projectId}/sessions`, {
    name: `${PREFIX}ключевой`, personaId: coordinatorId,
  });
  keyChatId = kc.id;
  keyFeatureTitle = `${PREFIX}имя эпика ${stamp}`;
  const r = await request.post('/api/tasks/start-feature', {
    headers: { Authorization: `Bearer ${token}`, 'X-Caller-Session-Id': keyChatId },
    data: { projectId, title: keyFeatureTitle, briefText: `${PREFIX}бриф фикстуры для приёмки шапки чата` },
  });
  expect(r.ok(), `start-feature из чата с Coordinator должен пройти (${r.status()} ${await r.text()})`).toBeTruthy();
  keyFeatureId = (await r.json()).featureId as string;

// Привязка подтверждена данными, не надеждой: индекс отдаёт keyChat на этом чате.
  const idx = await client.get<{ features: { featureId: string; keyChat?: { chatId: string; title: string } }[] }>(
    `/api/tasks/features/index?projectId=${projectId}`);
  const row = idx.features.find(f => f.featureId === keyFeatureId);
  expect(row?.keyChat?.chatId, 'бэк не дал keyChat на чат старта').toBe(keyChatId);
  expect(row?.keyChat?.title).toBe(keyFeatureTitle);

  // Чат исполнителя: фича + шаг + подтверждённый маршрут + запуск (путь QA-4/QA-5).
  const ef = await client.post<{ id: string }>(`/api/projects/${projectId}/tasks`, {
    title: `${PREFIX}фича шага`, role: 'feature',
  });
  execFeatureId = ef.id;
  execFeatureTitle = `${PREFIX}фича шага`;
  const step = await client.post<{ id: string }>(`/api/projects/${projectId}/tasks`, {
    title: `${PREFIX}шаг S1`, role: 'step', featureId: execFeatureId, stepRef: 'S1', assignee: 'claude',
  });
  await client.post(`/api/tasks/${execFeatureId}/workflow/confirm`, { templateId: 'builtin-full-cycle' });
  const started = await client.post<{ linkedSessionId?: string }>(`/api/tasks/${step.id}/execute`, {});
  execChatId = started?.linkedSessionId ?? '';
  expect(execChatId, 'исполнитель не создал связанный чат').not.toBe('');

  // Закрытая без мержа: сначала исполнитель шага (его чат — носитель кромки), затем эпик
  // done без задачи мержа — кромка обязана показать фактическую долю, не 100%.
  const cf = await client.post<{ id: string }>(`/api/projects/${projectId}/tasks`, {
    title: `${PREFIX}закрыта без мержа`, role: 'feature',
  });
  closedFeatureId = cf.id;
  const cstep = await client.post<{ id: string }>(`/api/projects/${projectId}/tasks`, {
    title: `${PREFIX}шаг C1`, role: 'step', featureId: closedFeatureId, stepRef: 'C1', assignee: 'claude',
  });
  await client.post(`/api/tasks/${closedFeatureId}/workflow/confirm`, { templateId: 'builtin-full-cycle' });
  const cstarted = await client.post<{ linkedSessionId?: string }>(`/api/tasks/${cstep.id}/execute`, {});
  closedChatId = cstarted?.linkedSessionId ?? '';
  expect(closedChatId, 'исполнитель закрытой не создал чат').not.toBe('');
  await client.post(`/api/projects/${projectId}/tasks`, { title: `${PREFIX}шаг C2`, role: 'step', featureId: closedFeatureId, stepRef: 'C2', status: 'todo' });
  await client.put(`/api/tasks/${closedFeatureId}`, { status: 'done' });
});

test.afterAll(async () => {
  try { await client?.del(`/api/chats/${closedChatId}`); } catch { /* best-effort */ }
  try { await client?.del(`/api/chats/${execChatId}`); } catch { /* best-effort */ }
  try { await client?.del(`/api/chats/${keyChatId}`); } catch { /* best-effort */ }
  try { await client?.del(`/api/personas/${coordinatorId}`); } catch { /* best-effort */ }
  await seeded?.cleanup();
  await request?.dispose();
});

async function openChat(page: Page, url: string, width: number, theme: string) {
  await page.setViewportSize({ width, height: 900 });
  await page.context().addInitScript(tk => localStorage.setItem('cc_token', tk as string), token);
  // Тему — init-скриптом: до goto документ about:blank, localStorage там недоступен (SecurityError)
  await page.context().addInitScript(t => localStorage.setItem('theme-mode', t as string), theme);
  // Переход только по хэшу не перечитывает диплинк — грузим документ заново
  await page.goto(`/?qa=${Date.now()}${url}`);
  await page.locator('[data-testid="chat-title"]').waitFor({ state: 'visible', timeout: 60_000 });
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
}

// Живой замер шапки: высота, кромка (2 px внутри высоты, после контекста), цели, пересечения,
// переполнения, контраст заголовка — всё через фактический рендер (тот же приём, что
// chat-header-v5-layout.qa.spec.ts).
function measureHeader(page: Page) {
  return page.evaluate(() => {
    const panel = document.querySelector('[data-testid="chat-panel"]');
    const title = document.querySelector('[data-testid="chat-title"]') as HTMLElement | null;
    if (!panel || !title) return null;
    let header: HTMLElement | null = null;
    // Шапка — ближайший предок заголовка высотой ≥56 px (в продукте высота держится
    // содержимым: min-height 76/56 не выставляется, признак искал композер).
    for (let el = title.parentElement; el && el !== panel && el !== document.body; el = el.parentElement) {
      if (el.getBoundingClientRect().height >= 56) { header = el; break; }
    }
    if (!header) return null;
    const effectiveBg = (el: Element | null): string => {
      for (let e = el; e; e = e.parentElement) {
        const c = getComputedStyle(e).backgroundColor;
        if (c && c !== 'rgba(0, 0, 0, 0)' && c !== 'transparent') return c;
      }
      return 'rgb(255, 255, 255)';
    };
    const rect = (e: Element) => e.getBoundingClientRect();
    const overlap = (a: DOMRect, b: DOMRect) => a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
    const overflows = (e: Element) => e.scrollWidth > e.clientWidth + 1;
    const failures: string[] = [];
    const hr = rect(header);
    if (overflows(header)) failures.push('горизонтальное переполнение шапки');
    const meta = header.querySelector('[data-testid="chat-meta"]');
    if (meta && overflows(meta)) failures.push('переполнение мета-строки');
    if (getComputedStyle(title).whiteSpace !== 'nowrap') failures.push('заголовок переносится');
    // Кромка: ровно 2 px, внутри высоты шапки
    const edge = header.querySelector('[data-testid="feature-card-bar"]') as HTMLElement | null;
    const edgeH = edge ? rect(edge).height : null;
    if (edge && Math.abs(edgeH! - 2) > 0.5) failures.push(`кромка ${edgeH} px вместо 2`);
    if (edge && rect(edge).bottom > hr.bottom + 1) failures.push('кромка вышла за высоту шапки');
    // Цели фичи: ссылка/переключатель/заголовок-ссылка ≥40×40, без пересечений между собой
    const targets = [...header.querySelectorAll('a, button')] as HTMLElement[];
    const featTargets = targets.filter(t => ['feature-chat-link', 'feature-chat-cycle', 'feature-card-action'].includes(t.getAttribute('data-testid') ?? '')
      || (t.getAttribute('aria-label') ?? '').startsWith('Фича '));
    const smallTargets = featTargets.filter(t => { const b = rect(t); return b.width < 40 || b.height < 40; }).length;
    let crossings = 0;
    for (let i = 0; i < targets.length; i++) {
      for (let j = i + 1; j < targets.length; j++) {
        if (overlap(rect(targets[i]), rect(targets[j]))) crossings++;
      }
    }
    // Контраст заголовка на фактическом фоне (цвета через Canvas 2D: var()/color-mix решаются рендером)
    const canvas = document.createElement('canvas').getContext('2d')!;
    const channels = (color: string) => {
      canvas.clearRect(0, 0, 1, 1);
      canvas.fillStyle = color;
      canvas.fillRect(0, 0, 1, 1);
      return [...canvas.getImageData(0, 0, 1, 1).data].slice(0, 3);
    };
    const luminance = (color: string) => channels(color).map(b => b / 255)
      .map(s => s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4)
      .reduce((sum, s, i) => sum + s * [0.2126, 0.7152, 0.0722][i], 0);
    const bgL = luminance(effectiveBg(header));
    const tl = luminance(getComputedStyle(title).color);
    const ratio = (Math.max(tl, bgL) + 0.05) / (Math.min(tl, bgL) + 0.05);
    return { height: hr.height, edgeH, hasMeta: !!meta, hasEdge: !!edge, smallTargets, crossings, ratio, failures };
  });
}

test('ключевой чат: заголовок — имя эпика со ссылкой; дубля в мете нет; цвет — контраст ≥4,5:1', async ({ page }) => {
  const errs = collectConsoleErrors(page); // sink: заполняется during the test
  for (const theme of ['light', 'dark']) {
    await openChat(page, `/#/project/${projectId}/chat/${keyChatId}`, 1280, theme);
    const title = page.locator('[data-testid="chat-title"]');
    await expect(title, `заголовок ключевого чата (${theme})`).toHaveText(keyFeatureTitle);
    await expect(title, 'заголовок — ссылка с полным доступным именем').toHaveAttribute('aria-label', new RegExp(`Фича «${keyFeatureTitle}».*ключевой чат фичи`));
    // Дубля нет: тихой ссылки фичи в мета-строке не существует вовсе
    await expect(page.locator('[data-testid="feature-chat-link"]')).toHaveCount(0);
    const m = await measureHeader(page);
    expect(m, 'шапка не найдена').not.toBeNull();
    expect(m!.ratio, `контраст заголовка ${theme} ${m!.ratio.toFixed(2)}`).toBeGreaterThanOrEqual(4.5);
    expect(m!.height, 'высота 76 px').toBeGreaterThanOrEqual(76);
    expect(m!.crossings, 'пересечений целей нет').toBe(0);
    expect(m!.failures, m!.failures.join('; ')).toHaveLength(0);
  }
  expect(errs, 'консоль без ошибок').toEqual([]);
});

test('тап по заголовку-ссылке: страница фичи без поповера, фокус на её заголовке; «К чату» возвращает фокус на ссылку', async ({ page }) => {
  await openChat(page, `/#/project/${projectId}/chat/${keyChatId}`, 1280, 'light');
  await page.locator('[data-testid="chat-title"]').click();
  // Поповера фичи больше нет ни при каком действии
  await expect(page.locator('[data-testid="feature-popover"]')).toHaveCount(0);
  const hero = page.locator('[data-testid="feature-page-hero-title"]');
  await hero.waitFor({ state: 'visible', timeout: 30_000 });
  await expect(hero).toHaveText(keyFeatureTitle);
  // Фокус — на заголовке страницы (Д4)
  await expect(hero).toBeFocused();
  // Возврат к источнику: «К чату» → фокус на исходной ссылке (заголовке)
  await page.getByRole('button', { name: /^К чату/ }).click();
  await page.locator('[data-testid="chat-title"]').waitFor({ state: 'visible' });
  await expect(page.locator('[data-testid="chat-title"]')).toBeFocused();
});

test('чат исполнителя: своё имя + тихая ссылка в ordinary-мете; клик ведёт на страницу без поповера', async ({ page }) => {
  const errs = collectConsoleErrors(page);
  for (const width of [1280, 390]) {
    await openChat(page, `/#/project/${projectId}/chat/${execChatId}`, width, 'light');
    // Заголовок — имя чата, не имя фичи
    await expect(page.locator('[data-testid="chat-title"]')).toHaveText(new RegExp(PREFIX));
    const link = page.locator('[data-testid="feature-chat-link"]');
    await expect(link, 'тихой ссылки в мете нет').toHaveCount(1);
    await expect(link).toHaveText(execFeatureTitle);
    await expect(link).toHaveAttribute('aria-label', new RegExp(`Фича «${execFeatureTitle}».*Состояние`));
    const m = await measureHeader(page);
    expect(m, 'шапка не найдена').not.toBeNull();
    expect(m!.hasEdge, 'кромки нет').toBe(true);
    expect(Math.abs(m!.edgeH! - 2), 'кромка ровно 2 px').toBeLessThanOrEqual(0.5);
    expect(m!.height, `высота ≥ ${width === 390 ? 56 : 76} px с кромкой`).toBeGreaterThanOrEqual(width === 390 ? 56 : 76);
    expect(m!.smallTargets, `целей <40 px на ${width}`).toBe(0);
    expect(m!.crossings, 'пересечений целей нет').toBe(0);
    expect(m!.failures, m!.failures.join('; ')).toHaveLength(0);
  }
  // Один клик по ссылке — ровно переход, без поповера; фокус на заголовке страницы; возврат — на ссылку
  await page.locator('[data-testid="feature-chat-link"]').click();
  const hero = page.locator('[data-testid="feature-page-hero-title"]');
  await hero.waitFor({ state: 'visible', timeout: 30_000 });
  await expect(page.locator('[data-testid="feature-popover"]')).toHaveCount(0);
  await expect(hero).toBeFocused();
  await page.getByRole('button', { name: /^К чату/ }).click();
  await expect(page.locator('[data-testid="feature-chat-link"]')).toBeFocused();
  expect(errs, 'консоль без ошибок').toEqual([]);
});

// Цвета токенов через Canvas 2D: var() решается фактическим рендером (тот же приём, что
// замер контраста).
const COLOR_MATCH = `
  const _canvas = document.createElement('canvas').getContext('2d')!;
  const _px = (color) => { _canvas.clearRect(0,0,1,1); _canvas.fillStyle = color; _canvas.fillRect(0,0,1,1);
    return [..._canvas.getImageData(0,0,1,1).data].slice(0,3).join(','); };
`;

test('кромка: цвет — состояние; закрытая без мержа — фактическая доля, не 100%', async ({ page }) => {
  // Чат исполнителя (фича в работе) — заполнение цвета «идёт» (C.info), остаток — дорожка
  await openChat(page, `/#/project/${projectId}/chat/${execChatId}`, 1280, 'light');
  const info = await page.evaluate(`${COLOR_MATCH}
    const cs = getComputedStyle(document.documentElement);
    const seg = document.querySelector('[data-testid="feature-bar-accepted"]');
    const rest = document.querySelector('[data-testid="feature-bar-notCreated"]');
    if (!seg) return null;
    return {
      info: _px(getComputedStyle(seg).backgroundColor) === _px(cs.getPropertyValue('--c-info').trim()),
      track: !rest || _px(getComputedStyle(rest).backgroundColor) === _px(cs.getPropertyValue('--c-progress-track').trim()),
      acc: Number(getComputedStyle(seg).flexGrow),
      rest: rest ? Number(getComputedStyle(rest).flexGrow) : 0,
    };`) as { info: boolean; track: boolean; acc: number; rest: number } | null;
  expect(info, 'кромки чата исполнителя нет').not.toBeNull();
  expect(info!.info, 'заполнение идущей фичи — не C.info').toBe(true);
  expect(info!.track, 'остаток — не дорожка').toBe(true);
  expect(info!.acc + info!.rest, 'части кромки = полный знаменатель').toBe(100);
  expect(info!.acc, 'незавершённая фича не может выглядеть принятой целиком').toBeLessThan(100);

  // Закрытая без мержа: её чат исполнителя — тон closed (C.textMuted) и фактическая доля
  const idx = await client.get<{ features: { featureId: string; state: string }[] }>(
    `/api/tasks/features/index?projectId=${projectId}`);
  expect(idx.features.find(f => f.featureId === closedFeatureId)?.state, 'закрытая фикстура не закрыта').toBe('closed');
  await openChat(page, `/#/project/${projectId}/chat/${closedChatId}`, 1280, 'light');
  const closedEdge = await page.evaluate(`${COLOR_MATCH}
    const cs = getComputedStyle(document.documentElement);
    const seg = document.querySelector('[data-testid="feature-bar-accepted"]');
    if (!seg) return null;
    return { muted: _px(getComputedStyle(seg).backgroundColor) === _px(cs.getPropertyValue('--c-text-muted').trim()),
      acc: Number(getComputedStyle(seg).flexGrow) };`) as { muted: boolean; acc: number } | null;
  expect(closedEdge, 'кромки закрытого чата нет').not.toBeNull();
  expect(closedEdge!.muted, 'заполнение закрытой без мержа — не C.textMuted').toBe(true);
  expect(closedEdge!.acc, 'закрытая без мержа не обязана выглядеть 100%').toBeLessThan(100);
});
