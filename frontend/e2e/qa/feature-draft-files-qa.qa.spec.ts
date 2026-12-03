import { test, expect, type APIRequestContext, type Page, type Locator } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { api, collectConsoleErrors, login, type Api } from './helpers';

// Замер полосы вкладок окна «Файлы черновика» (правка 2dce9f12e: линия полосы переехала
// на обёртку окна — сирота после переноса линии на вызывающих).
//
// Окно живёт в карточке черновика плагина (настройки проекта → «Плагины» → «Черновики от
// агента»). Черновика на стенде нет (его собирает агент через MCP), поэтому ответы API
// подменяются фикстурой: список черновиков, предпросмотр и diff. Сама полоса вкладок —
// настоящий ui/Tabs в настоящем окне.

const RING = 4;
const SHOTS = '/home/an/Sources/ClaudeCodeServer-feature-ds/.cc-attachments/qa-feature-tabs-final';
const PREFIX = 'qa-draft-files-';
const BASE = process.env.PLAYWRIGHT_BASE_URL || 'http://127.0.0.1:5571';

let request: APIRequestContext;
let token: string;
let client: Api;
let projectId: string;
const created: Array<() => Promise<unknown>> = [];

const SLUG = 'qa-draft';
// Форма ответа — как её ждёт фронт (camelCase, types.ts): preview и diff.
const PREVIEW = {
  slug: SLUG, name: SLUG, version: '0.1.0', installedVersion: null,
  panels: [], commands: [], skills: ['skills/qa'], requestedPermissions: [], secrets: [],
  files: [
    { path: 'ccs-plugin.json', isDir: false, size: 217 },
    { path: 'skills/qa', isDir: true, size: 0 },
    { path: 'skills/qa/SKILL.md', isDir: false, size: 120 },
  ],
  validation: { isValid: true, problems: [] },
};
const DIFF = {
  status: 'new', slug: SLUG, id: `local-a/${SLUG}`, version: '0.1.0', installedVersion: null,
  manifest: null, truncated: false,
  added: [{ path: 'ccs-plugin.json', size: 217, binary: false, truncated: false, lines: null }],
  removed: [], modified: [],
};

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

  // Флаги плагинов по умолчанию выключены (dark launch) — без них не рисуется ни секция
  // «Плагины», ни «Черновики от агента». Включаем живьём, как это делает человек.
  await client.put('/api/feature-flags/plugins-mvp', { enabled: true });
  await client.put('/api/feature-flags/plugins-build-yourself', { enabled: true });
});

test.afterAll(async () => {
  for (const undo of created.splice(0).reverse()) {
    try { await undo(); } catch { /* уборка best-effort */ }
  }
  await request?.dispose();
});

async function open(page: Page, hash: string, theme: 'light' | 'dark', width = 1280) {
  await page.setViewportSize({ width, height: 900 });
  await page.addInitScript(t => localStorage.setItem('cc_token', t as string), token);
  await page.addInitScript(() => {
    localStorage.setItem('cc_role', 'admin');
    localStorage.setItem('cc_username', 'admin');
  });
  await page.addInitScript(t => localStorage.setItem('theme-mode', t), theme);
  await page.goto(`${BASE}/?qa=${Date.now()}${hash}`);
  await page.waitForTimeout(2500);
}

async function themeOf(page: Page): Promise<string> {
  return page.evaluate(() => (document.documentElement as HTMLElement).dataset.theme ?? '');
}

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

async function measureStrip(page: Page, kit: Locator, place: string) {
  const geo = await kit.evaluate(el => {
    const kitRect = el.getBoundingClientRect();
    const wrap = el.parentElement as HTMLElement;
    const wrapRect = wrap.getBoundingClientRect();
    const kitCs = getComputedStyle(el);
    const wrapCs = getComputedStyle(wrap);
    const active = el.querySelector('[role="tab"][aria-selected="true"]') as HTMLElement | null;
    const under = (active ?? el)?.querySelector('[data-testid="tab-underline"]') as HTMLElement | null;
    const tabRect = active ? active.getBoundingClientRect() : null;
    const underRect = under ? under.getBoundingClientRect() : null;
    const clippers: any[] = [];
    let n: HTMLElement | null = active ? active.parentElement : null;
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
        });
      }
      n = n.parentElement;
    }
    const margins = clippers.flatMap(c => [c.left, c.right, c.top, c.bottom]).filter(v => v !== null) as number[];
    return {
      kitRect: { l: +kitRect.left.toFixed(1), t: +kitRect.top.toFixed(1), r: +kitRect.right.toFixed(1), b: +kitRect.bottom.toFixed(1), h: +kitRect.height.toFixed(1) },
      wrapRect: { l: +wrapRect.left.toFixed(1), t: +wrapRect.top.toFixed(1), r: +wrapRect.right.toFixed(1), b: +wrapRect.bottom.toFixed(1), h: +wrapRect.height.toFixed(1) },
      kitPadding: kitCs.padding,
      kitBorderBottomWidth: +parseFloat(kitCs.borderBottomWidth || '0').toFixed(1),
      wrapBorderBottomWidth: +parseFloat(wrapCs.borderBottomWidth || '0').toFixed(1),
      wrapBorderBottomStyle: wrapCs.borderBottomStyle,
      tabRect: tabRect ? { l: +tabRect.left.toFixed(1), t: +tabRect.top.toFixed(1), r: +tabRect.right.toFixed(1), b: +tabRect.bottom.toFixed(1), h: +tabRect.height.toFixed(1) } : null,
      underRect: underRect ? { t: +underRect.top.toFixed(1), b: +underRect.bottom.toFixed(1), h: +underRect.height.toFixed(1) } : null,
      clippers,
      minMargin: margins.length ? +Math.min(...margins).toFixed(1) : null,
    };
  });

  const edge = await kit.evaluate(el => {
    const tab = el.querySelector('[role="tab"][aria-selected="true"]') as HTMLElement | null;
    const r = (tab ?? el).getBoundingClientRect();
    return { x: Math.max(0, r.left - 8), y: Math.max(0, r.bottom - 8), width: r.width + 16, height: 24 };
  });
  await page.screenshot({ path: `${SHOTS}/${place}-edge.png`, clip: edge });

  const active = kit.locator('[role="tab"][aria-selected="true"]').first();
  const fv = await focusVisible(page, active);
  const shadow = await active.evaluate(el => getComputedStyle(el).boxShadow);
  await page.waitForTimeout(150);
  const clip = await kit.evaluate(el => {
    const r = el.getBoundingClientRect();
    return { x: Math.max(0, r.left - 12), y: Math.max(0, r.top - 12), width: Math.min(1280, r.width + 24), height: r.height + 30 };
  });
  await page.screenshot({ path: `${SHOTS}/${place}.png`, clip });
  await page.screenshot({ path: `${SHOTS}/${place}-full.png`, fullPage: false });

  const lineInner = geo.wrapRect.b - geo.wrapBorderBottomWidth;
  return {
    place,
    theme: await themeOf(page),
    lineWidth: geo.wrapBorderBottomWidth,
    lineStyle: geo.wrapBorderBottomStyle,
    lineOnWrapper: geo.wrapBorderBottomWidth > 0,
    lineOnKit: geo.kitBorderBottomWidth > 0,
    kitPadding: geo.kitPadding,
    underHeight: geo.underRect?.h ?? null,
    gapToLine: geo.underRect ? +(lineInner - geo.underRect.b).toFixed(1) : null,
    kitBottomToLine: geo.tabRect ? +(lineInner - geo.tabRect.b).toFixed(1) : null,
    stripHeight: geo.wrapRect.h,
    kitHeight: geo.kitRect.h,
    tabHeight: geo.tabRect?.h ?? null,
    minMargin: geo.minMargin,
    ringFits: geo.minMargin === null ? true : geo.minMargin >= RING,
    clippers: geo.clippers,
    focusVisible: fv,
    shadow,
  };
}

/** Фикстура черновика: ответы API подменяются (черновика на стенде нет — его собирает агент). */
async function patchDrafts(page: Page) {
  await page.route('**/api/plugins/drafts', async route => {
    if (route.request().method() !== 'GET') return route.continue();
    await route.fulfill({
      status: 200, contentType: 'application/json',
      body: JSON.stringify([{
        slug: SLUG, id: `local-a/${SLUG}`, displayName: 'Фикстура замера', version: '0.1.0',
        updatedAt: '2026-12-03T00:00:00Z', problems: 0, installedSameVersion: false,
        installedVersion: null, rejected: false, expiresAt: null,
      }]),
    });
  });
  await page.route(`**/api/plugins/drafts/${SLUG}/preview`, async route => {
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(PREVIEW) });
  });
  await page.route(`**/api/plugins/drafts/${SLUG}/diff`, async route => {
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(DIFF) });
  });
}

test('окно «Файлы черновика»: линия, зазор черты, высота, запас кольца', async ({ page }) => {
  const errors = collectConsoleErrors(page);
  const out: any = {};

  for (const theme of ['dark', 'light'] as const) {
    await patchDrafts(page);
    await open(page, `#/project/${projectId}`, theme, 1280);

    // Шестерёнка в шапке → «Настройки проекта» → раздел «Плагины» → «Черновики от агента».
    const gear = page.locator('button[aria-label*="Настройки"]').first();
    await expect(gear).toBeVisible({ timeout: 20_000 });
    await gear.click();

    // Секция «Плагины» — аккордеон, свёрнут по умолчанию: раскрываем (клик по кнопке
    // заголовка внутри окна настроек — по DOM, минуя проверки на кликабельность).
    const opened = await page.evaluate(() => {
      const modal = document.querySelector('.cc-modal-card');
      if (!modal) return { ok: false, why: 'нет окна настроек' };
      const btn = Array.from(modal.querySelectorAll('button'))
        .find(b => (b.textContent ?? '').trim().startsWith('Плагины'));
      if (!btn) return { ok: false, why: 'нет кнопки «Плагины»' };
      (btn as HTMLElement).click();
      return { ok: true };
    });
    console.log('DEBUG-ACCORDION', JSON.stringify(opened));
    await page.waitForTimeout(1200);

    const filesBtn = page.getByRole('button', { name: 'Посмотреть файлы' }).first();
    if (!(await filesBtn.isVisible().catch(() => false))) {
      const dump = await page.evaluate(() => {
        const modal = document.querySelector('.cc-modal-card') as HTMLElement | null;
        return { text: (modal?.innerText ?? '').slice(0, 800), buttons: Array.from(document.querySelectorAll('button')).map(b => (b.textContent ?? '').trim()).filter(Boolean).slice(0, 40) };
      });
      console.log('DEBUG-DRAFT', JSON.stringify(dump));
    }
    await expect(filesBtn).toBeVisible({ timeout: 20_000 });
    await filesBtn.click();

    const kit = page.locator('[data-testid="draft-files-tabs"] [role="tablist"]');
    await expect(kit).toBeVisible({ timeout: 20_000 });
    out[theme] = await measureStrip(page, kit, `draft-files-${theme}-1280`);
  }

  console.log('STRIP-DRAFT', JSON.stringify(out));
  console.log('ERRORS', JSON.stringify(errors));
});
