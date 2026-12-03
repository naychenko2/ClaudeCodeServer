import { test, expect, type APIRequestContext, type Page, type Locator } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { api, collectConsoleErrors, login, type Api } from './helpers';

// Повторный визуальный замер экрана фичи после доработки e153a0c3 (коммит 9baa61b23):
// hover-фон обеих кнопок в обеих темах, focus-кольцо SHADOW.focus, тач-цель 40 px на 360,
// ветка awaiting под наведением и положение текста после отрицательного margin.
//
// Отличие от первого замера (feature-screen-ds.qa.spec.ts): перед каждым «спокойным» замером
// курсор уводится в (0,0) — в первом прогоне он оставался над кнопкой, и «спокойный» фон
// в светлой теме оказывался не спокойным (hover-фон). Фокус и hover меряются явно.

const PREFIX = 'qa-feature-ds2-';
const SHOTS = '/home/an/Sources/ClaudeCodeServer-feature-ds/.cc-attachments/qa-feature-ds2';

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
    title: `${PREFIX}epic-${stamp}`, description: 'Фикстура повторного замера экрана фичи', role: 'feature',
  });
  epicId = epic.id;
  created.push(() => client.del(`/api/tasks/${epicId}`));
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
  border: string; shadow: string; padding: string; margin: string; outline: string;
};

async function metrics(locator: Locator): Promise<Metrics> {
  return locator.evaluate(el => {
    const r = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    return {
      w: +r.width.toFixed(1), h: +r.height.toFixed(1),
      bg: cs.backgroundColor, color: cs.color,
      border: `${cs.borderTopWidth} ${cs.borderTopStyle} ${cs.borderTopColor}`,
      shadow: cs.boxShadow, padding: cs.padding, margin: cs.margin,
      outline: `${cs.outlineWidth} ${cs.outlineStyle} ${cs.outlineColor}`,
    };
  });
}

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

// Полупрозрачный цвет поверх непрозрачной подложки: композит по альфе.
function over(fg: string, bg: string): string {
  const f = parseRgb(fg), b = parseRgb(bg);
  const a = f[3];
  const mix = (i: number) => Math.round(f[i] * a + b[i] * (1 - a));
  return `rgb(${mix(0)}, ${mix(1)}, ${mix(2)})`;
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

// Левый край ТЕКСТА (Range по содержимому), левый край рамки кнопки, её колонки и цепочка
// обрезающих предков (overflow != visible) — сможет ли кольцо 3px быть срезано.
async function geometry(locator: Locator): Promise<any> {
  return locator.evaluate(el => {
    const range = document.createRange();
    range.selectNodeContents(el);
    const tr = range.getBoundingClientRect();
    const r = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    const ring = 4;   // наружный радиус нового кольца (ядро 2 px + ореол 4 px, 14ecdcff8)
    const clippers: any[] = [];
    let n = el.parentElement;
    while (n) {
      const ncs = getComputedStyle(n);
      const clipped = ncs.overflow !== 'visible' || ncs.overflowX !== 'visible' || ncs.overflowY !== 'visible';
      if (clipped) {
        const nr = n.getBoundingClientRect();
        clippers.push({
          tag: n.tagName, testid: n.getAttribute('data-testid'),
          overflow: `${ncs.overflow}/${ncs.overflowX}/${ncs.overflowY}`,
          rect: { l: +nr.left.toFixed(1), t: +nr.top.toFixed(1), r: +nr.right.toFixed(1), b: +nr.bottom.toFixed(1) },
          cutsRing: nr.left > r.left - ring || nr.right < r.right + ring || nr.top > r.top - ring || nr.bottom < r.bottom + ring,
        });
      }
      n = n.parentElement;
    }
    // Колонка страницы: ближайший предок с шириной заметно больше кнопки (общий отступ).
    const parent = el.parentElement as HTMLElement;
    const pr = parent.getBoundingClientRect();
    return {
      textLeft: +tr.left.toFixed(1), textWidth: +tr.width.toFixed(1),
      boxLeft: +r.left.toFixed(1), boxRight: +r.right.toFixed(1),
      boxTop: +r.top.toFixed(1), boxBottom: +r.bottom.toFixed(1),
      parentLeft: +pr.left.toFixed(1), parentRight: +pr.right.toFixed(1),
      paddingLeft: cs.paddingLeft, paddingRight: cs.paddingRight,
      marginLeft: cs.marginLeft, marginRight: cs.marginRight,
      clippers,
    };
  });
}

// Подмена ответа страницы фичи.
async function patchFeature(page: Page, mutate: (json: any) => void): Promise<void> {
  await page.route(`**/api/tasks/features/${epicId}*`, async route => {
    const resp = await route.fetch();
    const json = await resp.json();
    mutate(json);
    await route.fulfill({ response: resp, json });
  });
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
  await page.addInitScript(() => {
    const q = new URLSearchParams(location.search).get('theme');
    if (q) localStorage.setItem('theme-mode', q);
  });
  await page.setViewportSize({ width, height: 900 });
  await page.goto(`/?theme=${theme}&qa=${Date.now()}#/project/${projectId}/feature/${epicId}`);
  await expect(page.locator('[data-testid="feature-page-hero-title"]')).toBeVisible({ timeout: 20_000 });
  await page.mouse.move(0, 0);          // курсор увести: «спокойное» состояние — без наведения
  await page.waitForTimeout(400);
}

// Скриншот области вокруг элемента (кольцо выходит за рамку — нужен запас).
async function shotAround(page: Page, loc: Locator, name: string) {
  const g = await geometry(loc);
  const pad = 16;
  await page.screenshot({
    path: `${SHOTS}/${name}.png`,
    clip: {
      x: Math.max(0, g.boxLeft - pad), y: Math.max(0, g.boxTop - pad),
      width: Math.min(1280 - Math.max(0, g.boxLeft - pad), g.boxRight - g.boxLeft + pad * 2),
      height: g.boxBottom - g.boxTop + pad * 2,
    },
  });
}

// ── 1. Счётчики: hover-фон в обеих темах, focus-кольцо, тач-цель ────────────────────────

test('счётчики: hover-фон в обеих темах, focus-кольцо, тач-цель 40 px на 360', async ({ page }) => {
  const errors = collectConsoleErrors(page);
  await patchFeature(page, runMerged);
  const out: any = {};

  for (const theme of ['dark', 'light'] as const) {
    await openFeature(page, 1280, theme);
    const btn = page.locator('[data-testid="feature-counters-line"]');
    await expect(btn).toBeVisible();
    const cardBg = await surfaceBg(btn);
    const base = await metrics(btn);
    const baseGeo = await geometry(btn);

    await btn.hover();
    await page.waitForTimeout(200);
    const hover = await metrics(btn);
    const hoverGeo = await geometry(btn);
    await shotAround(page, btn, `counters-hover-${theme}-1280`);

    await page.mouse.move(0, 0);
    await page.waitForTimeout(150);
    await btn.focus();
    await page.waitForTimeout(200);
    const focus = await metrics(btn);
    await shotAround(page, btn, `counters-focus-${theme}-1280`);

    out[theme] = {
      theme: await page.locator('html').evaluate(el => (el as HTMLElement).dataset.theme),
      cardBg,
      base, hover, focus,
      baseGeo, hoverGeo,
      contrastTextOnHover: contrast(hover.color, hover.bg),
      contrastTextOnCard: contrast(base.color, cardBg),
      contrastHoverVsCard: contrast(hover.bg, cardBg),
      ringColor: focus.shadow,
      ringOverCard: (() => {
        const m = focus.shadow.match(/rgba?\([^)]+\)/);
        return m ? over(m[0], cardBg) : null;
      })(),
      ringContrastToCard: (() => {
        const m = focus.shadow.match(/rgba?\([^)]+\)/);
        return m ? contrast(over(m[0], cardBg), cardBg) : -1;
      })(),
    };
  }

  // 360: тач-цель ровно 40 px и спокойный вид без фона/рамки.
  await openFeature(page, 360, 'dark');
  const btn360 = page.locator('[data-testid="feature-counters-line"]');
  await expect(btn360).toBeVisible();
  const m360 = await metrics(btn360);
  const g360 = await geometry(btn360);
  await page.screenshot({ path: `${SHOTS}/counters-360-dark.png`, fullPage: true });
  out.counters360 = { m360, g360 };

  console.log('COUNTERS2', JSON.stringify(out));
  console.log('ERRORS', JSON.stringify(errors));
  expect(errors, 'в консоли не должно быть ошибок').toEqual([]);
});

// ── 2. Маршрут: hover-фон в обеих темах, focus-кольцо, положение текста ─────────────────

test('маршрут (спокойная ветка): hover-фон в обеих темах, focus-кольцо, текст на месте', async ({ page }) => {
  const errors = collectConsoleErrors(page);
  await patchFeature(page, runRouteConfirmed);
  const out: any = {};

  for (const theme of ['dark', 'light'] as const) {
    await openFeature(page, 1280, theme);
    const row = page.locator('[data-testid="feature-route-row"]');
    await expect(row).toBeVisible();
    const cardBg = await surfaceBg(row);
    const base = await metrics(row);
    const baseGeo = await geometry(row);
    // Сосед по левому краю колонки: заголовок фичи.
    const titleGeo = await geometry(page.locator('[data-testid="feature-page-hero-title"]'));

    await row.hover();
    await page.waitForTimeout(200);
    const hover = await metrics(row);
    const hoverGeo = await geometry(row);
    await shotAround(page, row, `route-hover-${theme}-1280`);

    await page.mouse.move(0, 0);
    await page.waitForTimeout(150);
    await row.focus();
    await page.waitForTimeout(200);
    const focus = await metrics(row);
    await shotAround(page, row, `route-focus-${theme}-1280`);

    out[theme] = {
      theme: await page.locator('html').evaluate(el => (el as HTMLElement).dataset.theme),
      cardBg, base, hover, focus, baseGeo, hoverGeo, titleGeo,
      contrastTextOnHover: contrast(hover.color, hover.bg),
      contrastTextOnCard: contrast(base.color, cardBg),
      contrastHoverVsCard: contrast(hover.bg, cardBg),
      ringContrastToCard: (() => {
        const m = focus.shadow.match(/rgba?\([^)]+\)/);
        return m ? contrast(over(m[0], cardBg), cardBg) : -1;
      })(),
    };
  }

  await openFeature(page, 360, 'dark');
  const row360 = page.locator('[data-testid="feature-route-row"]');
  await expect(row360).toBeVisible();
  out.route360 = { m: await metrics(row360), g: await geometry(row360) };
  await page.screenshot({ path: `${SHOTS}/route-360-dark.png`, fullPage: true });

  console.log('ROUTE2', JSON.stringify(out));
  console.log('ERRORS', JSON.stringify(errors));
  expect(errors, 'в консоли не должно быть ошибок').toEqual([]);
});

// ── 3. Ветка awaiting: наведение не перебивает план-фон и рамку ───────────────────────────

test('маршрут (ждёт решения): наведение сохраняет план-фон и рамку', async ({ page }) => {
  const errors = collectConsoleErrors(page);
  await patchFeature(page, runRouteAwaiting);
  const out: any = {};

  for (const theme of ['dark', 'light'] as const) {
    await openFeature(page, 1280, theme);
    const row = page.locator('[data-testid="feature-route-row"]');
    await expect(row).toBeVisible();
    const base = await metrics(row);
    const tone = await row.getAttribute('data-tone');
    const baseGeo = await geometry(row);
    const titleGeo = await geometry(page.locator('[data-testid="feature-page-hero-title"]'));
    await row.hover();
    await page.waitForTimeout(250);
    const hover = await metrics(row);
    await shotAround(page, row, `route-awaiting-hover-${theme}-1280`);
    await page.mouse.move(0, 0);
    await page.waitForTimeout(150);
    await row.focus();
    await page.waitForTimeout(200);
    const focus = await metrics(row);
    await shotAround(page, row, `route-awaiting-focus-${theme}-1280`);
    out[theme] = { tone, base, hover, focus, baseGeo, titleGeo };
  }

  console.log('AWAIT2', JSON.stringify(out));
  console.log('ERRORS', JSON.stringify(errors));
  expect(errors, 'в консоли не должно быть ошибок').toEqual([]);
});

// ── 4. Мелкие цели на 360 (разбор находки ui_probe: кнопка 93.8×24) ──────────────────────

test('мелкие цели на 360: что именно меньше 40 px', async ({ page }) => {
  await openFeature(page, 360, 'dark');
  const small = await page.evaluate(() => {
    const out: any[] = [];
    const els = Array.from(document.querySelectorAll('button, a, [role="button"], input, select, textarea'));
    for (const el of els as HTMLElement[]) {
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) continue;
      if (r.width < 40 || r.height < 40) {
        out.push({
          tag: el.tagName, testid: el.getAttribute('data-testid'), cls: el.className,
          w: +r.width.toFixed(1), h: +r.height.toFixed(1),
          text: (el.textContent ?? '').trim().slice(0, 40),
        });
      }
    }
    return out;
  });
  await page.screenshot({ path: `${SHOTS}/small-targets-360-dark.png`, fullPage: true });
  console.log('SMALL360', JSON.stringify(small));
});
