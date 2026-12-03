import { test, expect, type APIRequestContext, type Page, type Locator } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { api, collectConsoleErrors, login, type Api } from './helpers';

// Подтверждающий замер после доработки 0f433280 (коммит e5a388cc3): правка затронула
// общий ui/Tabs — вкладки везде.
//
// Что меряем в каждой из трёх полос вкладок (страница фичи, экран этапа, окно настроек
// ребёнка):
//  1. ЗАПАС ДО ОБРЕЗАЮЩЕГО ПРЕДКА: расстояние от края активной вкладки до края
//     обрезающего предка (overflow != visible) — кольцо 4 px должно в него укладываться.
//     Прежний замер: запас 1 px, ringFits = false (снизу срезалось 4 px ореола).
//  2. ЛИНИЯ ПОД ПОЛОСОЙ: она на обёртке вызывающего, не на ките (kit borderBottom = 0).
//  3. ЗАЗОР ПОДЧЁРКИВАНИЯ: активная вкладка — underline на нижней грани кнопки; между ним
//     и линией полосы теперь запас (padding-bottom кита). Замеряем: не оторвалась ли
//     подчёркивание от линии.
//  4. ВЫСОТА БЛОКА: прежняя высота считается из прежних значений кита
//     (padding 4/8/0 + borderBottom 1 px) — сравниваем с измеренной.
//
// Плюс Toggle: ядро кольца на accent-фоне (ядро — фон темы), контраст к accent ≥3:1;
// выключенный — обычное кольцо, как было.

const RING = 4;                 // наружный радиус кольца (ядро 2 px + ореол 4 px)
const SHOTS = '/home/an/Sources/ClaudeCodeServer-feature-ds/.cc-attachments/qa-feature-tabs-ring';
const PREFIX = 'qa-tabs-ring-';
const BASE = process.env.PLAYWRIGHT_BASE_URL || 'http://127.0.0.1:5500';

let request: APIRequestContext;
let token: string;
let client: Api;
let projectId: string;
let epicId: string;
let taskId: string;
const created: Array<() => Promise<unknown>> = [];

// Тесты независимы: каждый открывает свою страницу, падение одного не должен снимать
// остальные измерения.
test.describe.configure({ mode: 'default' });

test.beforeAll(async ({ playwright, baseURL }) => {
  mkdirSync(SHOTS, { recursive: true });
  request = await playwright.request.newContext({ baseURL });
  token = await login(request);
  client = api(request, token);

  const stamp = Date.now();
  const p = await client.post<{ id: string }>('/api/projects', {
    name: `${PREFIX}p-${stamp}`, rootPath: `/tmp/${PREFIX}p-${stamp}`, createDirectory: true,
  });
  projectId = p.id;
  created.push(() => client.del(`/api/projects/${projectId}`));

  const epic = await client.post<{ id: string }>(`/api/projects/${projectId}/tasks`, {
    title: `${PREFIX}epic-${stamp}`, description: 'Фикстура замера полос вкладок', role: 'feature',
  });
  epicId = epic.id;
  created.push(() => client.del(`/api/tasks/${epicId}`));

  const step = await client.post<{ id: string }>(`/api/projects/${projectId}/tasks`, {
    title: `${PREFIX}step-${stamp}`, description: 'Шаг фикстуры', role: 'step', featureId: epicId,
  });
  taskId = step.id;
  created.push(() => client.del(`/api/tasks/${taskId}`));
});

test.afterAll(async () => {
  for (const undo of created.splice(0).reverse()) {
    try { await undo(); } catch { /* уборка best-effort */ }
  }
  await request?.dispose();
});

// ── инструменты ──────────────────────────────────────────────────────────────────────────

async function open(page: Page, hash: string, theme: 'light' | 'dark', width = 1280) {
  await page.setViewportSize({ width, height: 900 });
  await page.addInitScript(t => localStorage.setItem('cc_token', t as string), token);
  // Роль админа живёт в localStorage ('cc_role') — без неё в меню аватара нет пункта
  // «Пользователи» (окно настроек ребёнка открывается оттуда).
  await page.addInitScript(() => {
    localStorage.setItem('cc_role', 'admin');
    localStorage.setItem('cc_username', 'admin');
  });
  await page.addInitScript(t => localStorage.setItem('theme-mode', t), theme);
  await page.goto(`${BASE}/?qa=${Date.now()}${hash}`);
  await page.waitForTimeout(2500);
  await page.mouse.move(0, 0);
  await page.waitForTimeout(200);
}

async function themeOf(page: Page): Promise<string> {
  return page.evaluate(() => (document.documentElement as HTMLElement).dataset.theme ?? '');
}

/** Фокус с клавиатуры: :focus-visible нужен для кольца на :focus-visible-контролах. */
async function focusVisible(page: Page, loc: Locator): Promise<boolean> {
  await page.keyboard.press('Tab');
  await loc.evaluate(el => (el as HTMLElement).focus());
  await page.waitForTimeout(150);
  if (await loc.evaluate(el => el.matches(':focus-visible'))) return true;
  for (let i = 0; i < 15; i++) {
    await page.keyboard.press('Tab');
    const hit = await loc.evaluate(el => el === document.activeElement && el.matches(':focus-visible'));
    if (hit) return true;
  }
  return false;
}

/**
 * Замер одной полосы вкладок. Меряем по киту ([role=tablist]): его родитель — обёртка
 * вызывающего (та, что несёт линию полосы).
 */
async function measureStrip(page: Page, kit: Locator, place: string) {
  const geo = await kit.evaluate(el => {
    const kitRect = el.getBoundingClientRect();
    const wrap = el.parentElement as HTMLElement;
    const wrapRect = wrap.getBoundingClientRect();
    const kitCs = getComputedStyle(el);
    const wrapCs = getComputedStyle(wrap);
    const active = el.querySelector('[role="tab"][aria-selected="true"]') as HTMLElement | null;
    const anyTab = (active ?? el.querySelector('[role="tab"]')) as HTMLElement | null;
    const tabRect = anyTab ? anyTab.getBoundingClientRect() : null;
    const tabCs = anyTab ? getComputedStyle(anyTab) : null;
    // Цепочка обрезающих предков от вкладки.
    const clippers: any[] = [];
    let n: HTMLElement | null = anyTab ? anyTab.parentElement : null;
    while (n) {
      const cs = getComputedStyle(n);
      const clips = cs.overflow !== 'visible' || cs.overflowX !== 'visible' || cs.overflowY !== 'visible';
      if (clips) {
        const nr = n.getBoundingClientRect();
        clippers.push({
          tag: n.tagName, cls: String(n.className || '').slice(0, 40),
          overflow: `${cs.overflow}/${cs.overflowX}/${cs.overflowY}`,
          left: tabRect ? +(tabRect.left - nr.left).toFixed(1) : null,
          right: tabRect ? +(nr.right - tabRect.right).toFixed(1) : null,
          top: tabRect ? +(tabRect.top - nr.top).toFixed(1) : null,
          bottom: tabRect ? +(nr.bottom - tabRect.bottom).toFixed(1) : null,
          clipBottom: +nr.bottom.toFixed(1),
        });
      }
      n = n.parentElement;
    }
    const margins = clippers.flatMap(c => [c.left, c.right, c.top, c.bottom]).filter(v => v !== null) as number[];
    return {
      kitRect: { l: +kitRect.left.toFixed(1), t: +kitRect.top.toFixed(1), r: +kitRect.right.toFixed(1), b: +kitRect.bottom.toFixed(1), h: +kitRect.height.toFixed(1) },
      wrapRect: { l: +wrapRect.left.toFixed(1), t: +wrapRect.top.toFixed(1), r: +wrapRect.right.toFixed(1), b: +wrapRect.bottom.toFixed(1), h: +wrapRect.height.toFixed(1) },
      kitPadding: kitCs.padding,
      kitBorderBottom: `${kitCs.borderBottomWidth} ${kitCs.borderBottomStyle} ${kitCs.borderBottomColor}`,
      kitBorderBottomWidth: +parseFloat(kitCs.borderBottomWidth || '0').toFixed(1),
      wrapBorderBottom: `${wrapCs.borderBottomWidth} ${wrapCs.borderBottomStyle} ${wrapCs.borderBottomColor}`,
      wrapBorderBottomWidth: +parseFloat(wrapCs.borderBottomWidth || '0').toFixed(1),
      tabRect: tabRect ? { l: +tabRect.left.toFixed(1), t: +tabRect.top.toFixed(1), r: +tabRect.right.toFixed(1), b: +tabRect.bottom.toFixed(1), h: +tabRect.height.toFixed(1) } : null,
      tabBorderBottom: tabCs ? `${tabCs.borderBottomWidth} ${tabCs.borderBottomStyle} ${tabCs.borderBottomColor}` : null,
      clippers,
      minMargin: margins.length ? +Math.min(...margins).toFixed(1) : null,
    };
  });

  // Снимок нижней кромки полосы увеличенно (CSS zoom на обёртке — рендер крупнее, а
  // координаты пересчитываются после увеличения): видно подчёркивание активной вкладки,
  // зазор до линии полосы и саму линию.
  const zoomInfo = await kit.evaluate(el => {
    const wrap = el.parentElement as HTMLElement;
    const prev = wrap.style.zoom;
    wrap.style.zoom = '3';
    const tab = el.querySelector('[role="tab"][aria-selected="true"]') as HTMLElement | null;
    const r = (tab ?? el).getBoundingClientRect();
    const wr = wrap.getBoundingClientRect();
    return {
      prev,
      x: Math.max(0, r.left - 8), y: Math.max(0, r.bottom - 12),
      width: r.width + 16, height: Math.max(30, (wr.bottom - r.bottom) + 22),
    };
  });
  await page.screenshot({ path: `${SHOTS}/${place}-edge.png`, clip: { x: zoomInfo.x, y: zoomInfo.y, width: zoomInfo.width, height: zoomInfo.height } });
  await kit.evaluate((el, prev) => { (el.parentElement as HTMLElement).style.zoom = prev; }, zoomInfo.prev);


  // Фокус на активной вкладке: кольцо должно быть видно (и не срезано).
  const active = kit.locator('[role="tab"][aria-selected="true"]').first();
  const fv = await focusVisible(page, active);
  const shadow = await active.evaluate(el => getComputedStyle(el).boxShadow);
  await page.waitForTimeout(150);

  // Скриншот полосы с кольцом и линией под ней.
  const clip = await kit.evaluate(el => {
    const r = el.getBoundingClientRect();
    return { x: Math.max(0, r.left - 12), y: Math.max(0, r.top - 12), width: Math.min(1280, r.width + 24), height: r.height + 30 };
  });
  await page.screenshot({ path: `${SHOTS}/${place}.png`, clip });

  // Производные числа.
  const clearanceBottom = geo.tabRect ? +(geo.kitRect.b - geo.tabRect.b).toFixed(1) : null;
  const lineY = geo.wrapRect.b - geo.wrapBorderBottomWidth;      // где проходит линия обёртки
  const gapUnderlineToLine = geo.tabRect ? +(lineY - geo.tabRect.b).toFixed(1) : null;
  // Прежняя высота блока: кит был padding 4/8/0 + borderBottom 1 px; обёртка — своя линия.
  const padTop = parseFloat(geo.kitPadding.split(/\s+/)[0] ?? '0');
  const prevKitH = padTop + (geo.tabRect?.h ?? 0) + 1;          // +1 px — прежняя линия на ките
  const prevWrapH = prevKitH + (geo.wrapBorderBottomWidth > 0 ? 1 : 0);

  return {
    place,
    theme: await themeOf(page),
    ...geo,
    clearanceBottom,
    minMargin: geo.minMargin,
    ringFits: geo.minMargin === null ? true : geo.minMargin >= RING,
    gapUnderlineToLine,
    focusVisible: fv,
    shadow,
    wrapHeight: geo.wrapRect.h,
    prevWrapHeight: +prevWrapH.toFixed(1),
    heightDelta: +(geo.wrapRect.h - prevWrapH).toFixed(1),
  };
}

// ── фикстуры ответов ────────────────────────────────────────────────────────────────────

/** Фикстура фичи с маршрутом и одной активной стадией — чтобы дойти до экрана этапа. */
async function patchFeature(page: Page) {
  await page.route(`**/api/tasks/features/${epicId}*`, async route => {
    const resp = await route.fetch();
    const json = await resp.json();
    const run = json.run ?? (json.run = {});
    run.state = 'merged';
    run.closed = true;
    run.steps = [{ id: taskId, title: 'Шаг фикстуры', status: 'inProgress', role: 'step', featureId: epicId, stepRef: 'Ш1' }];
    run.reviews = [];
    run.qa = [];
    run.final = null;
    run.merge = null;
    run.verdicts = { accepted: 0, acceptedWithRemarks: 0, returned: 0, withdrawn: 0, loops: 0 };
    run.progress = 0.5;
    run.ready = false;
    run.epic = run.epic ?? {};
    run.epic.id = epicId;
    run.epic.title = 'Фикстура полос вкладок';
    run.epic.projectId = projectId;
    run.epic.workflow = {
      templateId: 'builtin-full-cycle', scope: 'global', stages: [], skipped: [],
      confirmedVersion: 1, confirmedAt: '2026-11-20T10:00:00Z', confirmedByUser: true,
    };
    run.epic.workflowProposal = null;
    run.stages = [{
      key: 'qa', id: 'qa', role: 'qa', title: 'Приёмка', lane: null, after: [], column: 0,
      state: 'active', tone: 'accent', passes: 1, taskIds: [taskId], rounds: [],
      firstStartedAt: '2026-11-20T10:00:00Z', lastCompletedAt: null, barEnd: null,
      approxMinutes: 0, overlapsActive: false, executors: [], taskCount: 1,
    }];
    await route.fulfill({ response: resp, json });
  });

  // Экран этапа: ответ сервиса стадии.
  await page.route('**/api/tasks/*/stage*', async route => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        taskId, featureId: epicId, role: 'qa', stepRef: 'Ш1', title: 'Шаг фикстуры', status: 'inProgress',
        stage: null,
        artifacts: { commits: [], commitsAvailable: false, linkedFiles: [], resultMarkdown: null },
        input: { templateName: null, text: '', executorSessionId: null },
        review: { own: null, reviews: [], awaitingHuman: null },
        metrics: null,
        questions: [],
        stageSummary: { executorSessionId: null, tasks: null, executor: null, returns: 0, kpi: null, tasks2: null },
      }),
    });
  });
}

// ── 1. Полоса страницы фичи ─────────────────────────────────────────────────────────────

test('полоса страницы фичи: запас кольца, линия, зазор подчёркивания, высота', async ({ page }) => {
  const errors = collectConsoleErrors(page);
  const out: any = {};
  for (const theme of ['dark', 'light'] as const) {
    for (const width of [1280, 360] as const) {
      await open(page, `#/project/${projectId}/feature/${epicId}`, theme, width);
      const kit = page.locator('[data-testid="feature-page-tabs"] [role="tablist"]');
      await expect(kit).toBeVisible({ timeout: 20_000 });
      out[`${theme}-${width}`] = await measureStrip(page, kit, `feature-tabs-${theme}-${width}`);
    }
  }
  console.log('STRIP-FEATURE', JSON.stringify(out));
  console.log('ERRORS', JSON.stringify(errors));
  expect(errors, 'в консоли не должно быть ошибок').toEqual([]);
});

// ── 2. Полоса экрана этапа ───────────────────────────────────────────────────────────────

test('полоса экрана этапа: запас кольца, линия, зазор подчёркивания, высота', async ({ page }) => {
  const errors = collectConsoleErrors(page);
  await patchFeature(page);
  const out: any = {};
  for (const theme of ['dark', 'light'] as const) {
    for (const width of [1280, 360] as const) {
      await open(page, `#/project/${projectId}/feature/${epicId}`, theme, width);
      const openBtn = page.locator('[data-testid="feature-stage-area-open"]');
      await expect(openBtn).toBeVisible({ timeout: 20_000 });
      await openBtn.click();
      const kit = page.locator('[data-testid="stage-screen-tabs"] [role="tablist"]');
      await expect(kit).toBeVisible({ timeout: 20_000 });
      out[`${theme}-${width}`] = await measureStrip(page, kit, `stage-tabs-${theme}-${width}`);
    }
  }
  console.log('STRIP-STAGE', JSON.stringify(out));
  console.log('ERRORS', JSON.stringify(errors));
  expect(errors, 'в консоли не должно быть ошибок').toEqual([]);
});

// ── 3. Полоса окна настроек ребёнка ──────────────────────────────────────────────────────

/**
 * Окно настроек ребёнка открывается только у пользователя ПЕСОЧНИЦЫ с включённым детским
 * режимом (UserManagementModal.childRow: executionEnvironment === 'container' и профиль
 * enabled). На стенде админ — local, поэтому два ответа подменяются: список пользователей
 * и профиль ребёнка. Сама полоса вкладок — обычный ui/Tabs, подменяется только видимость.
 */
async function patchChild(page: Page) {
  await page.route('**/api/users', async route => {
    const resp = await route.fetch();
    const json = await resp.json();
    const list = Array.isArray(json) ? json : [json];
    for (const u of list) u.executionEnvironment = 'container';
    await route.fulfill({ response: resp, json: list });
  });
  await page.route('**/api/users/*/child-profile*', async route => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        profile: {
          enabled: true, subjects: [], guardians: [], time: null, safety: null,
          consent: null, mode: null,
        },
      }),
    });
  });
}

test('полоса окна настроек ребёнка: запас кольца, линия, зазор подчёркивания, высота', async ({ page }) => {
  const errors = collectConsoleErrors(page);
  const out: any = {};

  for (const theme of ['dark', 'light'] as const) {
    // Свой контекст на тему: меню аватара остаётся открытым между итерациями и мешает.
    const ctx = await page.context().browser()!.newContext({ viewport: { width: 1280, height: 900 } });
    const cp = await ctx.newPage();
    await cp.addInitScript(t => localStorage.setItem('cc_token', t as string), token);
    await cp.addInitScript(() => {
      localStorage.setItem('cc_role', 'admin');
      localStorage.setItem('cc_username', 'admin');
      localStorage.setItem('theme-mode', 'THEME');
    });
    await cp.addInitScript(t => localStorage.setItem('theme-mode', t), theme);
    await patchChild(cp);
    await cp.goto(`${BASE}/?qa=${Date.now()}#/projects`);
    await cp.waitForTimeout(2500);

    const avatar = cp.locator('[role="button"][aria-label^="Меню пользователя"]').first();
    await expect(avatar).toBeVisible({ timeout: 20_000 });
    await avatar.click();
    await cp.getByRole('button', { name: 'Пользователи' }).click();
    const openChild = cp.locator('[data-testid="child-settings-open"]').first();
    await expect(openChild).toBeVisible({ timeout: 20_000 });
    await openChild.click();
    const kit = cp.locator('[role="tablist"][aria-label="Разделы настроек ребёнка"]');
    await expect(kit).toBeVisible({ timeout: 20_000 });
    out[theme] = await measureStrip(cp, kit, `child-tabs-${theme}-1280`);
    await ctx.close();
  }

  // На 360 окно ребёнка показывает список разделов, а не полосу вкладок (header = backBar,
  // тело = navList), поэтому полосы там нет — мерять нечего.

  console.log('STRIP-CHILD', JSON.stringify(out));
  console.log('ERRORS', JSON.stringify(errors));
  expect(errors, 'в консоли не должно быть ошибок').toEqual([]);
});

// ── 4. Toggle: кольцо на accent-фоне ─────────────────────────────────────────────────────

function parseRgb(rgb: string): [number, number, number, number] {
  const m = rgb.match(/rgba?\(([^)]+)\)/);
  if (!m) return [0, 0, 0, 1];
  const parts = m[1].split(',').map(x => parseFloat(x.trim()));
  return [parts[0] ?? 0, parts[1] ?? 0, parts[2] ?? 0, parts.length > 3 ? parts[3] : 1];
}
function luminance(rgb: string): number {
  const p = parseRgb(rgb);
  if (p[3] < 1) return -1;
  const f = (v: number) => { const c = v / 255; return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4); };
  return 0.2126 * f(p[0]) + 0.7152 * f(p[1]) + 0.0722 * f(p[2]);
}
function contrast(a: string, b: string): number {
  const l1 = luminance(a), l2 = luminance(b);
  if (l1 < 0 || l2 < 0) return -1;
  const hi = Math.max(l1, l2), lo = Math.min(l1, l2);
  return +((hi + 0.05) / (lo + 0.05)).toFixed(2);
}
function over(fg: string, bg: string): string {
  const f = parseRgb(fg), b = parseRgb(bg);
  const a = f[3];
  const mix = (i: number) => Math.round(f[i] * a + b[i] * (1 - a));
  return `rgb(${mix(0)}, ${mix(1)}, ${mix(2)})`;
}

test('Toggle: включённый — кольцо фоном темы к accent-фону; выключенный — как было', async ({ page }) => {
  const errors = collectConsoleErrors(page);
  const out: any = {};

  for (const theme of ['dark', 'light'] as const) {
    // Живой тумблер: «Запомнить меня» на странице входа — он фокусируем (focusable),
    // переключается кликом и заливается accent во включённом состоянии.
    const ctx = await page.context().browser()!.newContext({ viewport: { width: 1280, height: 900 } });
    const lp = await ctx.newPage();
    await lp.addInitScript(t => localStorage.setItem('theme-mode', t), theme);
    await lp.goto(`${BASE}/?qa=${Date.now()}`);
    const sw = lp.locator('[role="switch"]').first();
    await expect(sw).toBeVisible({ timeout: 20_000 });

    const read = async () => sw.evaluate(el => {
      const cs = getComputedStyle(el);
      return { bg: cs.backgroundColor, shadow: cs.boxShadow, checked: el.getAttribute('aria-checked') };
    });
    const shot = async (name: string) => lp.screenshot({ path: `${SHOTS}/${name}.png`, clip: await sw.evaluate(el => {
      const r = el.getBoundingClientRect();
      return { x: Math.max(0, r.left - 24), y: Math.max(0, r.top - 24), width: r.width + 48, height: r.height + 48 };
    }) });

    // Выключенный: залит track, кольцо обычное (ядро — accent).
    const offBefore = await read();
    await sw.evaluate(el => (el as HTMLElement).focus());
    await lp.waitForTimeout(250);
    const offFocus = await read();
    await shot(`toggle-off-${theme}`);

    // Включённый: клик по тумблеру → фон accent, кольцо — фон темы.
    await sw.click();
    await expect(sw).toHaveAttribute('aria-checked', 'true', { timeout: 10_000 });
    await sw.evaluate(el => (el as HTMLElement).focus());
    await lp.waitForTimeout(250);
    const onFocus = await read();
    await shot(`toggle-on-${theme}`);

    const coreOf = (shadow: string) => (shadow.match(/rgba?\([^)]+\)|#[0-9A-Fa-f]{3,8}/g) ?? [])[0] ?? null;
    const offCore = coreOf(offFocus.shadow);
    const onCore = coreOf(onFocus.shadow);
    out[theme] = {
      theme: await lp.evaluate(() => (document.documentElement as HTMLElement).dataset.theme ?? ''),
      offBefore, offFocus, onFocus,
      offCore,
      offCoreContrastToTrack: offCore ? contrast(over(offCore, offFocus.bg), offFocus.bg) : null,
      onCore,
      onCoreContrastToAccent: onCore ? contrast(onCore, onFocus.bg) : null,
      onBg: onFocus.bg,
    };
    await ctx.close();
  }

  console.log('TOGGLE', JSON.stringify(out));
  console.log('ERRORS', JSON.stringify(errors));
  expect(errors, 'в консоли не должно быть ошибок').toEqual([]);
});
