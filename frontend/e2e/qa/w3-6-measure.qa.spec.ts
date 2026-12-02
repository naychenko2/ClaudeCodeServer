// W3-6 · финальный парный замер волны 3 (HEAD против базы W3-0 раздела 6).
//
// Один прогон = один сценарий (W36_SEL), n итераций (W36_N, по умолчанию 30) с номера
// W36_START — прогон дробится под потолок run_tests в 9 минут.
//
//   list-days-cold | list-days-repeat | list-features-cold | list-features-repeat
//   open-0 … open-3   (открытие тяжёлого чата: 0 — 68 МиБ, 1 — 57, 2 — 43, 3 — 26)
//
// «Холодный клиент» — новый browser context; «повторный» — полное успешное открытие
// в том же контексте, затем reload. Метрики: firstGood (первый кадр с карточками/сообщениями),
// штатные меры приложения cpw2:* (request→apply), TTFB/провод/разжатое из Resource Timing,
// DOM-карточки первого кадра, JS heap, long tasks. Числа — в scripts/perf/artifacts/
// w3-6-20261202/<сценарий>.jsonl.

import { test, expect, type APIRequestContext, type Browser, type BrowserContext, type CDPSession, type Page } from '@playwright/test';
import { api, collectConsoleErrors, login, type Api } from './helpers';
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadavg } from 'node:os';

const HERE = dirname(fileURLToPath(import.meta.url));
const ART_DIR = resolve(HERE, '../../../scripts/perf/artifacts/w3-6-20261202');
const BASE_URL = (process.env.PLAYWRIGHT_BASE_URL || 'http://localhost:5000').replace(/\/+$/, '');
// Параметры прогона: env недоступен (run_tests пускает только три ключа), поэтому
// сценарий/порция задаются файлом .cc-attachments/w36-run.json (пишется перед прогоном).
const RUN = (() => {
  try { return JSON.parse(readFileSync(resolve(HERE, '../../../.cc-attachments/w36-run.json'), 'utf8')); }
  catch { return {} as Record<string, unknown>; }
})();
const SEL = process.env.W36_SEL || String(RUN.sel || 'list-days-cold');
const N = Number(process.env.W36_N || RUN.n || 30);
const START = Number(process.env.W36_START || RUN.start || 0);
const FIRST_GOOD_TIMEOUT_MS = 45_000;

const HEAVY = [
  { csid: '3fcb4b70-f79a-7ffc-e71b-9592244ececa', fileBytes: 71_303_169, name: 'Разбор профилирования чатов' },
  { csid: '5dadc47c-959e-7b42-9368-293733ad743a', fileBytes: 59_768_833, name: 'Оптимизация кэша ленты' },
  { csid: 'b385bdba-6361-3f97-2cd5-bae9cb0fb446', fileBytes: 45_088_769, name: 'Релиз и полноэкранная карта' },
  { csid: '9ed65ef5-2f89-e313-c3bc-d38b9582aff2', fileBytes: 27_262_977, name: 'План по ускорению первого кадра' },
];

let request: APIRequestContext;
let token: string;
let client: Api;
let projectId = '';
let userId = '';
let sessions: Array<{ id: string; claudeSessionId: string; name: string }> = [];

function write(entry: unknown) {
  mkdirSync(ART_DIR, { recursive: true });
  appendFileSync(resolve(ART_DIR, `${SEL}.jsonl`), JSON.stringify(entry) + '\n');
}

const SAMPLER = () => {
  const state = { samples: [] as any[], firstGoodT: null as number | null };
  (window as any).__w36 = state;
  performance.setResourceTimingBufferSize(5000);
  const tick = () => {
    const cards = document.querySelectorAll('.cc-card-shadow').length;
    const msgs = document.querySelectorAll('.cc-msg').length;
    // Полный кадр списка — 40 смонтированных карточек (окно D1). Частичный кадр из
    // клиентского кэша и кадр восстановленного чата за первый кадр СПИСКА не считаем.
    const good = cards >= 40;
    const s = { t: Math.round(performance.now()), cards, msgs, good };
    state.samples.push(s);
    if (good && state.firstGoodT === null) state.firstGoodT = s.t;
  };
  tick();
  (window as any).__w36Timer = setInterval(tick, 16);
};

async function setupAuth(context: BrowserContext, group: 'days' | 'features') {
  await context.route('**/*', (route) =>
    route.request().url().startsWith(BASE_URL) ? route.continue() : route.abort(),
  );
  await context.addInitScript(([tk, uid, pid, g]) => {
    localStorage.setItem('cc_token', tk as string);
    localStorage.setItem('cc_user_id', uid as string);
    localStorage.setItem('cc_chats_read_since', '1000000000000');
    localStorage.setItem('cc_chat_filters:' + pid as string, JSON.stringify({ groupBy: g }));
    performance.setResourceTimingBufferSize(5000);
  }, [token, userId, projectId, group] as [string, string, string, string]);
  await context.addInitScript(SAMPLER);
}

function pickResource(resources: any[], pathname: string) {
  const list = resources.filter((r) => { try { return new URL(r.name).pathname === pathname; } catch { return false; } });
  if (!list.length) return null;
  const withBody = list.filter((r) => (r.encodedBodySize || 0) > 0);
  return withBody.length ? withBody[withBody.length - 1] : list[list.length - 1];
}

async function collect(page: Page, statuses: { sessions: number[]; fidx: number[] }) {
  let timedOut = false;
  try {
    await page.waitForFunction(() => (window as any).__w36?.firstGoodT !== null, undefined, { timeout: FIRST_GOOD_TIMEOUT_MS });
  } catch { timedOut = true; }
  await page.waitForTimeout(300);
  const raw: any = await page.evaluate(() => {
    const c = (window as any).__w36 || { samples: [], firstGoodT: null };
    return {
      firstGoodT: c.firstGoodT,
      samples: c.samples,
      resources: performance.getEntriesByType('resource').map((r: any) => ({
        name: r.name, requestStart: r.requestStart, responseStart: r.responseStart, responseEnd: r.responseEnd,
        encodedBodySize: r.encodedBodySize, decodedBodySize: r.decodedBodySize, transferSize: r.transferSize,
      })),
      marks: performance.getEntriesByType('mark').filter((m: any) => m.name.startsWith('cpw2:')).map((m: any) => ({ name: m.name, t: m.startTime })),
      measures: performance.getEntriesByType('measure').filter((m: any) => m.name.startsWith('cpw2:')).map((m: any) => ({ name: m.name, duration: m.duration })),
      longTasks: performance.getEntriesByType('longtask').map((x: any) => Math.round(x.duration)),
    };
  });
  const mark = (name: string) => raw.marks.find((m: any) => m.name === name)?.t ?? null;
  const measure = (name: string) => raw.measures.find((m: any) => m.name === name)?.duration ?? null;
  const good = raw.samples.filter((s: any) => s.good);
  const first = good[0] ?? null;
  const listRes = pickResource(raw.resources, `/api/projects/${projectId}/sessions`);
  const fidxRes = pickResource(raw.resources, '/api/tasks/features/index');
  const res = (r: any) => r ? {
    ttfbMs: Math.round(r.responseStart - r.requestStart),
    totalMs: Math.round(r.responseEnd - r.requestStart),
    wireBytes: r.encodedBodySize, decodedBytes: r.decodedBodySize, transferBytes: r.transferSize,
  } : null;
  return {
    firstGoodMs: raw.firstGoodT,
    applyToFirstGoodMs: raw.firstGoodT !== null && mark('cpw2:sessions-fresh-applied') !== null ? Math.round(raw.firstGoodT - mark('cpw2:sessions-fresh-applied')) : null,
    measures: {
      'cpw2:sessions-fresh': measure('cpw2:sessions-fresh'),
      'cpw2:fidx-fresh': measure('cpw2:fidx-fresh'),
    },
    list: res(listRes), fidx: res(fidxRes),
    statuses,
    dom: { cards: first ? first.cards : 0, msgs: first ? first.msgs : 0 },
    longTasks: raw.longTasks,
    error: timedOut ? 'timeout' : null,
  };
}

test.describe.configure({ mode: 'serial' });

test.beforeAll(async ({ playwright }) => {
  request = await playwright.request.newContext({ baseURL: BASE_URL });
  token = await login(request);
  client = api(request, token);
  userId = JSON.parse(Buffer.from(token.split('.')[1], 'base64').toString()).sub as string;
  const projects = await client.get<Array<{ id: string; name: string; sessionCount?: number }>>('/api/projects');
  const p = projects.find((x) => (x.sessionCount ?? 0) === 215) ?? projects[0];
  projectId = p!.id;
  sessions = await client.get<Array<{ id: string; claudeSessionId: string; name: string }>>(`/api/projects/${projectId}/sessions`);
});

test.afterAll(async () => {
  await request?.dispose();
});

// ── Список: один сценарий на прогон ──────────────────────────────────────────
test('W3-6 список', async ({ browser }) => {
  test.skip(SEL.startsWith('open-'), 'в этом прогоне — тяжёлый чат');
  test.setTimeout(560_000);
  const [, group, mode] = SEL.split('-') as [string, 'days' | 'features', 'cold' | 'repeat'];
  expect(['days', 'features']).toContain(group);
  expect(['cold', 'repeat']).toContain(mode);
  const loadStart = loadavg().map((x) => Math.round(x * 10) / 10);
  for (let i = START; i < START + N; i++) {
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const page = await context.newPage();
    const statuses = { sessions: [] as number[], fidx: [] as number[] };
    page.on('response', (r) => {
      const u = r.url();
      if (!u.startsWith(BASE_URL)) return;
      const path = new URL(u).pathname;
      if (path === `/api/projects/${projectId}/sessions`) statuses.sessions.push(r.status());
      else if (path === '/api/tasks/features/index') statuses.fidx.push(r.status());
    });
    const errors = collectConsoleErrors(page);
    try {
      await setupAuth(context, group);
      await page.goto(`${BASE_URL}/#/project/${projectId}`);
      if (mode === 'repeat') {
        try {
          await page.waitForFunction(() => (window as any).__w36?.firstGoodT !== null, undefined, { timeout: FIRST_GOOD_TIMEOUT_MS });
          await page.waitForTimeout(1500);
          await page.reload();
        } catch { await page.reload().catch(() => {}); }
      }
      const entry = await collect(page, statuses);
      write({ scenario: SEL, iteration: i, ...entry, consoleErrors: errors.length, loadavg: loadStart });
      console.log(`W36 ${SEL} #${i}: firstGood=${entry.firstGoodMs} apply→good=${entry.applyToFirstGoodMs} ` +
        `sessions-fresh=${entry.measures['cpw2:sessions-fresh']} fidx-fresh=${entry.measures['cpw2:fidx-fresh']} ` +
        `cards=${entry.dom.cards} statuses=${JSON.stringify(statuses)}`);
    } finally {
      await context.close();
    }
  }
  write({ scenario: SEL, summary: true, loadavgStart: loadStart, loadavgEnd: loadavg().map((x) => Math.round(x * 10) / 10), n: N, start: START });
});

// ── Открытие тяжёлого чата: один чат на прогон ───────────────────────────────
test('W3-6 открытие тяжёлого чата', async ({ browser }) => {
  test.skip(!SEL.startsWith('open-'), 'в этом прогоне — список');
  test.setTimeout(560_000);
  const idx = Number(SEL.split('-')[1]);
  const h = HEAVY[idx];
  expect(h, `чат open-${idx} объявлен`).toBeTruthy();
  const s = sessions.find((x) => x.claudeSessionId === h.csid);
  expect(s, `чат ${h.name} есть`).toBeTruthy();
  const loadStart = loadavg().map((x) => Math.round(x * 10) / 10);
  for (let i = START; i < START + N; i++) {
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    await setupAuth(context, 'days');
    const page = await context.newPage();
    const cdp: CDPSession = await context.newCDPSession(page);
    await cdp.send('Performance.enable');
    await cdp.send('HeapProfiler.enable');
    const errors = collectConsoleErrors(page);
    const hist: any[] = [];
    page.on('response', async (r) => {
      if (!r.url().includes('/history')) return;
      let body: any = null;
      try { body = await r.json(); } catch { /* нет тела */ }
      hist.push({ url: r.url(), status: r.status(), body });
    });
    try {
      // Как в базе W3-0 §6.2: сначала список проекта (приложение уже поднято),
      // затем переход в чат по hash — это same-document навигация, без перезагрузки SPA.
      await page.goto(`${BASE_URL}/#/project/${projectId}`);
      await page.waitForFunction(() => document.querySelectorAll('.cc-card-shadow').length > 0, undefined, { timeout: 120_000 });
      await page.waitForTimeout(500);
      await cdp.send('HeapProfiler.collectGarbage');
      const metricsBefore2: any = await cdp.send('Performance.getMetrics');
      const heapBeforeList = Math.round((metricsBefore2.metrics.find((x: any) => x.name === 'JSHeapUsedSize')?.value ?? 0) / 1048576 * 10) / 10;
      const t0 = Date.now();
      await page.goto(`${BASE_URL}/#/project/${projectId}/chat/${s!.id}`);
      await page.waitForFunction(() => {
        const p = document.querySelector('[data-testid="chat-panel"]') as HTMLElement | null;
        return !!p && (p.innerText || '').length > 300;
      }, undefined, { timeout: 120_000 });
      const firstGoodMs = Date.now() - t0;
      await page.waitForTimeout(1500);
      const initial = hist.find((r) => r.url.includes('after=-1') && r.url.includes('limit=100'));
      await cdp.send('HeapProfiler.collectGarbage');
      const m: any = await cdp.send('Performance.getMetrics');
      const heapAfter = Math.round((m.metrics.find((x: any) => x.name === 'JSHeapUsedSize')?.value ?? 0) / 1048576 * 10) / 10;
      const dom = await page.evaluate(() => ({
        msgs: document.querySelectorAll('.cc-msg').length,
        longTasks: performance.getEntriesByType('longtask').map((x: any) => Math.round(x.duration)),
      }));
      const entry = {
        scenario: SEL, chat: h.name, fileBytes: h.fileBytes, iteration: i, firstGoodMs,
        response: initial ? { status: initial.status, count: initial.body?.messages?.length, start: initial.body?.start, total: initial.body?.total } : null,
        domMsgs: dom.msgs, longTasks: dom.longTasks,
        heapBeforeMiB: heapBeforeList, heapAfterMiB: heapAfter,
        consoleErrors: errors.length, loadavg: loadStart,
      };
      write(entry);
      console.log(`W36 open-${idx} #${i}: firstGood=${firstGoodMs}ms msgs=${dom.msgs} resp=${initial?.body?.messages?.length}/${initial?.body?.total} heap=${heapBeforeList}→${heapAfter}MiB`);
    } finally {
      await context.close();
    }
  }
  write({ scenario: SEL, summary: true, loadavgStart: loadStart, loadavgEnd: loadavg().map((x) => Math.round(x * 10) / 10), n: N, start: START });
});
