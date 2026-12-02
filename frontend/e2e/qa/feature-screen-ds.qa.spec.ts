import { test, expect, type APIRequestContext, type Page, type Locator } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { api, collectConsoleErrors, login, type Api } from './helpers';

// Визуальная приёмка первого пакета правок экрана фичи (коммит 20d5d1ec0):
//  1) дорожка прогресса шапки и дорожка шкалы срока (C.bgInset → C.progressTrack);
//  2) кнопки «N счётчиков ›» и «Маршрут: … ›» (сброс UA-стилей нативной кнопки);
//  3) EmptyState в плотных строках (высота блока против строки);
//  4) иконка Info в кнопке «Почему так» (verticalAlign:-3).
//
// Фикстура: живой эпик-фича на стенде (REST), состояния (прогресс / счётчики / маршрут
// подтверждённый / маршрут ждёт) — подмена ответа GET /api/tasks/features/{id} перехватом
// маршрута: те же поля DTO, что отдаёт бэк, меняются значениями.
// Тема — параметром ?theme=dark|light в URL (init-скрипт кладёт theme-mode в localStorage).

const PREFIX = 'qa-feature-ds-';
const SHOTS = '/home/an/Sources/ClaudeCodeServer-feature-ds/.cc-attachments/qa-feature-ds';

let request: APIRequestContext;
let token: string;
let client: Api;
let projectId: string;
let epicId: string;
const created: Array<() => Promise<unknown>> = [];

test.describe.configure({ mode: 'serial' });

test.beforeAll(async ({ playwright, baseURL }) => {
  mkdirSync(SHOTS, { recursive: true });
  request = await playwright.request.newContext({ baseURL });
  token = await login(request);
  client = api(request, token);

  const stamp = Date.now();
  const p = await client.post<{ id: string }>('/api/projects', {
    name: `${PREFIX}p-${stamp}`, rootPath: `/tmp/${PREFIX}${stamp}`, createDirectory: true,
  });
  projectId = p.id;
  created.push(() => client.del(`/api/projects/${projectId}`));

  const epic = await client.post<{ id: string }>(`/api/projects/${projectId}/tasks`, {
    title: `${PREFIX}epic-${stamp}`, description: 'Фикстура визуальной приёмки экрана фичи', role: 'feature',
  });
  epicId = epic.id;
  created.push(() => client.del(`/api/tasks/${epicId}`));

  for (const ref of ['s1', 's2', 's3']) {
    const st = await client.post<{ id: string }>(`/api/projects/${projectId}/tasks`, {
      title: `${PREFIX}step-${ref}`, description: 'Шаг фикстуры', role: 'step', featureId: epicId, stepRef: ref,
      worktreePath: '/home/an/Sources/ClaudeCodeServer-feature-ds', worktreeBranch: 'fix/feature-screen-ds',
    });
    created.push(() => client.del(`/api/tasks/${st.id}`));
  }
});

test.afterAll(async () => {
  for (const undo of created.splice(0).reverse()) {
    try { await undo(); } catch { /* уборка best-effort */ }
  }
  await request?.dispose();
});

// ── инструменты замера ───────────────────────────────────────────────────────────────────

type Metrics = {
  w: number; h: number; bg: string; color: string;
  border: string; radius: string; shadow: string; appearance: string;
  padding: string; fontSize: string; outline: string;
};

async function metrics(locator: Locator): Promise<Metrics> {
  return locator.evaluate(el => {
    const r = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    return {
      w: +r.width.toFixed(1), h: +r.height.toFixed(1),
      bg: cs.backgroundColor, color: cs.color,
      border: `${cs.borderTopWidth} ${cs.borderTopStyle} ${cs.borderTopColor}`,
      radius: cs.borderRadius, shadow: cs.boxShadow, appearance: cs.appearance,
      padding: cs.padding, fontSize: cs.fontSize,
      outline: `${cs.outlineWidth} ${cs.outlineStyle} ${cs.outlineColor}`,
    };
  });
}

function luminance(rgb: string): number {
  const m = rgb.match(/rgba?\(([^)]+)\)/);
  if (!m) return -1;
  const parts = m[1].split(',').map(x => parseFloat(x));
  if (parts.length > 3 && parts[3] < 1) return -1;
  const f = (v: number) => { const c = v / 255; return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4); };
  return 0.2126 * f(parts[0]) + 0.7152 * f(parts[1]) + 0.0722 * f(parts[2]);
}
function contrast(a: string, b: string): number {
  const l1 = luminance(a), l2 = luminance(b);
  if (l1 < 0 || l2 < 0) return -1;
  const hi = Math.max(l1, l2), lo = Math.min(l1, l2);
  return +((hi + 0.05) / (lo + 0.05)).toFixed(2);
}

// Фактическая подложка под элементом: первый непрозрачный фон вверх по дереву.
async function surfaceBg(locator: Locator): Promise<string> {
  return locator.evaluate(el => {
    let node: HTMLElement | null = (el as HTMLElement).parentElement;
    while (node) {
      const bg = getComputedStyle(node).backgroundColor;
      const m = bg.match(/rgba?\(([^)]+)\)/);
      const a = m && m[1].split(',').length > 3 ? parseFloat(m[1].split(',')[3]) : 1;
      if (a >= 1 && bg !== 'rgba(0, 0, 0, 0)') return bg;
      node = node.parentElement;
    }
    return 'rgba(0, 0, 0, 0)';
  });
}

// Подмена ответа страницы фичи.
async function patchFeature(page: Page, mutate: (json: any) => void): Promise<void> {
  // Точный адрес страницы фичи: /api/tasks/features/{id} — индекс и список (/features,
  // /features/index) под общий шаблон не попадают, у них другой формат ответа.
  await page.route(`**/api/tasks/features/${epicId}*`, async route => {
    const resp = await route.fetch();
    const json = await resp.json();
    mutate(json);
    await route.fulfill({ response: resp, json });
  });
}

// Варианты состояний фичи.
function runWithProgress(json: any) {
  json.run.stepProgress = { ...json.run.stepProgress, total: 10, accepted: 6, review: 1, work: 3, notCreated: 0 };
  json.run.meta = { ...json.run.meta, stagesDone: 3, stagesTotal: 8, parallelBranches: 0, progressPct: 38, approx: false, etaMinutes: 150 };
  json.brief = { ...(json.brief ?? {}), eta: { minutes: 150 } };
}
function runMerged(json: any) {
  json.run.state = 'merged';
  json.run.closed = true;
  json.run.summary = { mergedAt: '2026-11-26T10:00:00Z', durationMinutes: 1328, tasks: 21, steps: 12, stepsOpen: 0, loops: 1 };
  json.run.verdicts = { accepted: 8, acceptedWithRemarks: 1, returned: 1, withdrawn: 0 };
  json.run.postMergeTails = [];
  json.run.stepProgress = { ...json.run.stepProgress, total: 12, accepted: 12, followUpTotal: 2, followUpAccepted: 2 };
}
function runRouteConfirmed(json: any) {
  json.run.epic.routeRequired = true;
  json.run.epic.workflow = {
    templateId: 'builtin-full-cycle', scope: 'global', stages: [], skipped: [],
    confirmedVersion: 1, confirmedAt: '2026-11-20T10:00:00Z', confirmedByUser: true,
  };
  json.run.epic.workflowProposal = null;
}
function runRouteAwaiting(json: any) {
  json.run.epic.routeRequired = true;
  json.run.epic.workflow = null;
  json.run.epic.workflowProposal = {
    templateId: 'builtin-full-cycle', scope: 'global', skipped: [], rationale: 'По истории проекта полный цикл не рекомендован.',
    proposedAt: '2026-11-20T10:00:00Z', model: 'ghost-medium', needsHuman: true, doubtReason: null,
  };
}

async function openFeature(page: Page, width: number, theme: 'light' | 'dark') {
  await page.addInitScript(t => localStorage.setItem('cc_token', t as string), token);
  await page.setViewportSize({ width, height: 900 });
  await page.goto(`/?theme=${theme}&qa=${Date.now()}#/project/${projectId}/feature/${epicId}`);
  try {
    await expect(page.locator('[data-testid="feature-page-hero-title"]')).toBeVisible({ timeout: 20_000 });
  } catch (e) {
    await page.screenshot({ path: `${SHOTS}/FAIL-${theme}-${width}.png`, fullPage: true });
    console.log('FAIL_BODY', (await page.locator('body').innerText()).slice(0, 800));
    throw e;
  }
  await page.waitForTimeout(400);
}

async function openReviewTab(page: Page) {
  const tab = page.getByRole('tab', { name: 'Разбор' }).first();
  if (await tab.count()) {
    await tab.click({ timeout: 15_000 }).catch(() => {});
    await page.waitForTimeout(700);
  }
}

// ── 1. Дорожка прогресса ────────────────────────────────────────────────────────────────

test('дорожка прогресса шапки: цвет и контраст к фону в обеих темах', async ({ page }) => {
  const errors = collectConsoleErrors(page);
  await page.addInitScript(() => {
    const q = new URLSearchParams(location.search).get('theme');
    if (q) localStorage.setItem('theme-mode', q);
  });
  await patchFeature(page, runWithProgress);

  await openFeature(page, 1280, 'dark');
  const dark = await metrics(page.locator('[data-testid="feature-page-progress"]'));
  const darkFill = await metrics(page.locator('[data-testid="feature-page-progress"] > div'));
  const darkParentBg = await surfaceBg(page.locator('[data-testid="feature-page-progress"]'));
  const darkBodyBg = await page.locator('body').evaluate(el => getComputedStyle(el).backgroundColor);
  const darkTheme = await page.locator('html').evaluate(el => (el as HTMLElement).dataset.theme);
  await page.screenshot({ path: `${SHOTS}/road-dark-1280.png`, fullPage: true });

  await openFeature(page, 1280, 'light');
  const light = await metrics(page.locator('[data-testid="feature-page-progress"]'));
  const lightFill = await metrics(page.locator('[data-testid="feature-page-progress"] > div'));
  const lightParentBg = await surfaceBg(page.locator('[data-testid="feature-page-progress"]'));
  const lightBodyBg = await page.locator('body').evaluate(el => getComputedStyle(el).backgroundColor);
  const lightTheme = await page.locator('html').evaluate(el => (el as HTMLElement).dataset.theme);
  await page.screenshot({ path: `${SHOTS}/road-light-1280.png`, fullPage: true });

  await openFeature(page, 360, 'dark');
  await page.screenshot({ path: `${SHOTS}/road-dark-360.png`, fullPage: true });

  console.log('ROAD_DARK', JSON.stringify({ theme: darkTheme, dark, darkFill, darkParentBg, darkBodyBg, contrastToParent: contrast(dark.bg, darkParentBg), contrastToBody: contrast(dark.bg, darkBodyBg) }));
  console.log('ROAD_LIGHT', JSON.stringify({ theme: lightTheme, light, lightFill, lightParentBg, lightBodyBg, contrastToParent: contrast(light.bg, lightParentBg), contrastToBody: contrast(light.bg, lightBodyBg) }));
  console.log('ERRORS', JSON.stringify(errors));
  expect(errors, 'в консоли не должно быть ошибок').toEqual([]);
});

test('дорожка шкалы срока на вкладке «Разбор»: цвет и контраст в обеих темах', async ({ page }) => {
  await page.addInitScript(() => {
    const q = new URLSearchParams(location.search).get('theme');
    if (q) localStorage.setItem('theme-mode', q);
  });
  await patchFeature(page, json => {
    runWithProgress(json);
    json.brief = {
      ...(json.brief ?? {}),
      initialEtaMinutes: 240,
      estimate: { p25: 30, p75: 120, median: 60, sampleSize: 7 },
      note: { estimate: { etaMinutes: 150 }, byPersonaId: null },
    };
    json.stats = { ...(json.stats ?? {}), typical: { duration: { p25: 40, p50: 70, p75: 200, median: 90 } } };
  });

  await openFeature(page, 1280, 'dark');
  await openReviewTab(page);
  const trackD = page.locator('[data-testid="review-eta-track"]').first();
  const hasD = await trackD.count();
  let darkOut: any = null;
  if (hasD) {
    const m = await metrics(trackD);
    const cardBg = await page.locator('[data-testid="review-eta"]').evaluate(el => getComputedStyle(el).backgroundColor);
    darkOut = { m, cardBg, contrastToCard: contrast(m.bg, cardBg) };
    await page.screenshot({ path: `${SHOTS}/scale-dark-1280.png`, fullPage: true });
  }

  await openFeature(page, 1280, 'light');
  await openReviewTab(page);
  const trackL = page.locator('[data-testid="review-eta-track"]').first();
  let lightOut: any = null;
  if (await trackL.count()) {
    const m = await metrics(trackL);
    const cardBg = await page.locator('[data-testid="review-eta"]').evaluate(el => getComputedStyle(el).backgroundColor);
    lightOut = { m, cardBg, contrastToCard: contrast(m.bg, cardBg) };
    await page.screenshot({ path: `${SHOTS}/scale-light-1280.png`, fullPage: true });
  }

  console.log('SCALE_DARK', JSON.stringify(darkOut));
  console.log('SCALE_LIGHT', JSON.stringify(lightOut));
  console.log('SCALE_HAS_TRACK', hasD);
  expect(hasD, 'шкала срока отрисовалась').toBeGreaterThan(0);
});

// ── 2. Кнопки ───────────────────────────────────────────────────────────────────────────

test('кнопка «N счётчиков ›» у смерженной фичи: без UA-плашки, hover и focus видны', async ({ page }) => {
  await page.addInitScript(() => {
    const q = new URLSearchParams(location.search).get('theme');
    if (q) localStorage.setItem('theme-mode', q);
  });
  await patchFeature(page, runMerged);

  await openFeature(page, 1280, 'dark');
  const btn = page.locator('[data-testid="feature-counters-line"]');
  await expect(btn).toBeVisible();
  const base = await metrics(btn);
  const parentBg = await page.locator('[data-testid="feature-page-hero"]').evaluate(el => getComputedStyle(el.parentElement as Element).backgroundColor);
  const text = await btn.innerText();
  await btn.hover();
  await page.waitForTimeout(150);
  const hover = await metrics(btn);
  await page.mouse.move(0, 0);
  await btn.focus();
  await page.waitForTimeout(150);
  const focus = await metrics(btn);
  await page.screenshot({ path: `${SHOTS}/counters-dark-1280.png`, fullPage: true });

  await openFeature(page, 1280, 'light');
  const light = await metrics(page.locator('[data-testid="feature-counters-line"]'));
  const lightParent = await page.locator('[data-testid="feature-page-hero"]').evaluate(el => getComputedStyle(el.parentElement as Element).backgroundColor);
  await page.screenshot({ path: `${SHOTS}/counters-light-1280.png`, fullPage: true });

  await openFeature(page, 360, 'dark');
  const counters360 = await metrics(page.locator('[data-testid="feature-counters-line"]'));
  await page.screenshot({ path: `${SHOTS}/counters-dark-360.png`, fullPage: true });

  console.log('COUNTERS_DARK', JSON.stringify({ text, base, hover, focus, parentBg, contrastText: contrast(base.color, parentBg) }));
  console.log('COUNTERS_360', JSON.stringify({ counters360 }));
  console.log('COUNTERS_LIGHT', JSON.stringify({ light, lightParent, contrastText: contrast(light.color, lightParent) }));
});

test('кнопка «Маршрут: … ›»: спокойная у подтверждённого, с рамкой у ждущей', async ({ page }) => {
  await page.addInitScript(() => {
    const q = new URLSearchParams(location.search).get('theme');
    if (q) localStorage.setItem('theme-mode', q);
  });

  // Подтверждённый маршрут.
  await patchFeature(page, runRouteConfirmed);
  await openFeature(page, 1280, 'dark');
  const calm = page.locator('[data-testid="feature-route-row"]');
  await expect(calm).toBeVisible();
  const calmText = await calm.innerText();
  const calmTone = await calm.getAttribute('data-tone');
  const calmM = await metrics(calm);
  await calm.hover();
  await page.waitForTimeout(150);
  const calmHover = await metrics(calm);
  await calm.focus();
  await page.waitForTimeout(150);
  const calmFocus = await metrics(calm);
  await page.screenshot({ path: `${SHOTS}/route-calm-dark-1280.png`, fullPage: true });

  await openFeature(page, 1280, 'light');
  const calmL = await metrics(page.locator('[data-testid="feature-route-row"]'));
  await page.screenshot({ path: `${SHOTS}/route-calm-light-1280.png`, fullPage: true });

  // Awaiting: ждёт подтверждения.
  await page.unroute(`**/api/tasks/features/${epicId}*`);
  await patchFeature(page, runRouteAwaiting);
  await openFeature(page, 1280, 'dark');
  const wait = page.locator('[data-testid="feature-route-row"]');
  await expect(wait).toBeVisible();
  const waitText = await wait.innerText();
  const waitTone = await wait.getAttribute('data-tone');
  const waitM = await metrics(wait);
  await page.screenshot({ path: `${SHOTS}/route-awaiting-dark-1280.png`, fullPage: true });

  await openFeature(page, 1280, 'light');
  const waitL = await metrics(page.locator('[data-testid="feature-route-row"]'));
  await page.screenshot({ path: `${SHOTS}/route-awaiting-light-1280.png`, fullPage: true });

  await openFeature(page, 360, 'dark');
  const wait360 = await metrics(page.locator('[data-testid="feature-route-row"]'));
  await page.screenshot({ path: `${SHOTS}/route-awaiting-dark-360.png`, fullPage: true });
  await page.unroute(`**/api/tasks/features/${epicId}*`);
  await patchFeature(page, runRouteConfirmed);
  await openFeature(page, 360, 'dark');
  const calm360 = await metrics(page.locator('[data-testid="feature-route-row"]'));
  await page.screenshot({ path: `${SHOTS}/route-calm-dark-360.png`, fullPage: true });

  console.log('ROUTE_CALM_DARK', JSON.stringify({ calmText, calmTone, calmM, calmHover, calmFocus }));
  console.log('ROUTE_CALM_LIGHT', JSON.stringify({ calmL }));
  console.log('ROUTE_AWAIT_DARK', JSON.stringify({ waitText, waitTone, waitM }));
  console.log('ROUTE_360', JSON.stringify({ wait360, calm360 }));
  console.log('ROUTE_AWAIT_LIGHT', JSON.stringify({ waitL }));
});

// ── 3. EmptyState в плотных строках ─────────────────────────────────────────────────────

test('пустые состояния: изменённые ветки достижимы ли и как выглядит блок EmptyState', async ({ page }) => {
  await page.addInitScript(() => {
    const q = new URLSearchParams(location.search).get('theme');
    if (q) localStorage.setItem('theme-mode', q);
  });

  // (а) Живой эквивалент изменённых мест: EmptyState compact inline с иконкой ICON_SIZE.lg
  //     («Этапов пока нет» на странице фичи — те же пропсы, что у «Шагов пока нет»).
  await page.unroute(`**/api/tasks/features/${epicId}*`);
  await patchFeature(page, json => {
    json.run.stages = [];
    json.run.epic.routeRequired = true;
    json.run.epic.workflow = null;
    json.run.epic.workflowProposal = null;
  });
  await openFeature(page, 1280, 'light');
  const graphEmpty = page.locator('[data-testid="feature-page-empty-graph"]');
  const hasGraph = await graphEmpty.count();
  let graph: any = null;
  if (hasGraph) {
    const m = await metrics(graphEmpty);
    const inner = await graphEmpty.evaluate(el => {
      const kid = el.firstElementChild as HTMLElement | null;
      if (!kid) return null;
      const r = kid.getBoundingClientRect();
      const cs = getComputedStyle(kid);
      return { w: +r.width.toFixed(1), h: +r.height.toFixed(1), padding: cs.padding, gap: cs.gap };
    });
    const iconBox = await graphEmpty.evaluate(el => {
      const box = el.querySelector('svg')?.parentElement as HTMLElement | null;
      if (!box) return null;
      const r = box.getBoundingClientRect();
      return { w: +r.width.toFixed(1), h: +r.height.toFixed(1) };
    });
    graph = { m, inner, iconBox, title: await graphEmpty.innerText() };
    await page.screenshot({ path: `${SHOTS}/empty-graph-1280.png`, fullPage: true });
  }

  // (б) Изменённые в пакете ветки: достижимы ли из живого UI.
  await page.unroute(`**/api/tasks/features/${epicId}*`);
  await patchFeature(page, json => { runWithProgress(json); json.run.now = []; });
  await openFeature(page, 1280, 'light');
  const timelineNoExec = await page.locator('[data-testid="timeline-stage-no-executors"]').count();
  const stageEmpty = await page.locator('[data-testid="stage-screen-empty"]').count();
  const stepsEmpty = await page.locator('[data-testid="feature-steps-empty"]').count();

  // (в) Пустое состояние ВНУТРИ плотного списка — экран этапа, вкладка «Артефакты».
  let artifacts: any = null;
  const openStage = page.locator('[data-testid="feature-stage-area-open"]');
  if (await openStage.count()) {
    await openStage.first().click().catch(() => {});
    await page.waitForTimeout(700);
    const artTab = page.getByRole('tab', { name: 'Артефакты' }).first();
    if (await artTab.count()) { await artTab.click().catch(() => {}); await page.waitForTimeout(600); }
    const art = page.locator('[data-testid="stage-artifacts-empty"]');
    if (await art.count()) {
      const m = await metrics(art);
      const inner = await art.evaluate(el => {
        const kid = el.firstElementChild as HTMLElement | null;
        if (!kid) return null;
        const r = kid.getBoundingClientRect();
        const cs = getComputedStyle(kid);
        return { w: +r.width.toFixed(1), h: +r.height.toFixed(1), padding: cs.padding };
      });
      artifacts = { m, inner, title: await art.innerText() };
      await page.screenshot({ path: `${SHOTS}/empty-artifacts-1280.png`, fullPage: true });
    }
  }

  console.log('EMPTY_GRAPH', JSON.stringify({ hasGraph, graph }));
  console.log('EMPTY_REACHABLE', JSON.stringify({ timelineNoExec, stageEmpty, stepsEmpty }));
  console.log('EMPTY_ARTIFACTS', JSON.stringify({ artifacts }));
  await openFeature(page, 360, 'light');
  await page.screenshot({ path: `${SHOTS}/empty-360.png`, fullPage: true });
});

// ── 4. Иконка Info в кнопке «Почему так» ────────────────────────────────────────────────

test('иконка Info в кнопке «Почему так»: вертикальное выравнивание (мобильная шторка)', async ({ page }) => {
  await page.addInitScript(() => {
    const q = new URLSearchParams(location.search).get('theme');
    if (q) localStorage.setItem('theme-mode', q);
  });
  await patchFeature(page, runRouteAwaiting);
  await openFeature(page, 360, 'light');
  const row = page.locator('[data-testid="feature-route-row"]');
  await expect(row).toBeVisible();
  await row.click();
  await page.waitForTimeout(700);
  const btn = page.locator('[data-testid="feature-workflow-confirm-info"]');
  await expect(btn).toBeVisible();
  const box = await btn.evaluate(el => {
    const svg = el.querySelector('svg') as SVGElement | null;
    const sr = svg?.getBoundingClientRect();
    const br = el.getBoundingClientRect();
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    let node: Text | null = null;
    while (walker.nextNode()) { const t = walker.currentNode as Text; if (t.textContent?.trim()) node = t; }
    const tr = node?.parentElement?.getBoundingClientRect();
    return {
      svgTop: sr ? +sr.top.toFixed(1) : null, svgH: sr ? +sr.height.toFixed(1) : null,
      svgBottom: sr ? +sr.bottom.toFixed(1) : null,
      btnTop: +br.top.toFixed(1), btnBottom: +br.bottom.toFixed(1), btnH: +br.height.toFixed(1),
      textTop: tr ? +tr.top.toFixed(1) : null, textBottom: tr ? +tr.bottom.toFixed(1) : null,
      textH: tr ? +tr.height.toFixed(1) : null,
      svgStyle: svg ? (svg.getAttribute('style') ?? '') : null,
    };
  });
  console.log('INFO_ICON', JSON.stringify(box));
  await page.screenshot({ path: `${SHOTS}/info-icon-360.png`, fullPage: true });
});
