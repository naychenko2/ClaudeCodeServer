// W3-0b · Четыре тяжёлых чата: клиентская сторона.
//
// Два сценария на каждый тяжёлый чат:
//   1) «ответ» — контролируемый fetch из страницы приложения: полная история против
//      страницы ?after=-1&limit=100. Меряется сетевая часть (TTFB, wire/decoded-байты),
//      клиентский разбор тела (text() + JSON.parse) и JS heap до/после.
//   2) «открытие» — открытие чата в UI (клик по карточке списка): сколько стоит первый
//      кадр сообщений, что приложение запросило и сколько заняла куча.
//
// Замер, а не проверка фичи: утверждений о корректности здесь нет, кроме «страница
// пришла» и «сообщения показались». Артефакт: scripts/perf/artifacts/w3-0b-20261201/heavy.jsonl.

import { test, expect, type APIRequestContext, type BrowserContext, type CDPSession, type Page } from '@playwright/test';
import { api, collectConsoleErrors, login, type Api } from './helpers';
import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ART_DIR = resolve(HERE, '../../../scripts/perf/artifacts/w3-0b-20261201');
const BASE_URL = (process.env.PLAYWRIGHT_BASE_URL || 'http://localhost:5000').replace(/\/+$/, '');
const ROUNDS = 3;

// csid → размер history.json на диске (Б) и название чата в списке.
const HEAVY = [
  { csid: '3fcb4b70-f79a-7ffc-e71b-9592244ececa', fileBytes: 71_303_169, name: 'Разбор профилирования чатов' },
  { csid: '5dadc47c-959e-7b42-9368-293733ad743a', fileBytes: 59_768_833, name: 'Оптимизация кэша ленты' },
  { csid: 'b385bdba-6361-3f97-2cd5-bae9cb0fb446', fileBytes: 45_088_769, name: 'Релиз и полноэкранная карта' },
  { csid: '9ed65ef5-2f89-e313-c3bc-d38b9582aff2', fileBytes: 27_262_977, name: 'План по ускорению первого кадра' },
];

let request: APIRequestContext;
let token: string;
let client: Api;
let userId = '';
let projectId = '';
let sessions: Array<{ id: string; claudeSessionId: string; name: string }> = [];

function write(entry: any) {
  mkdirSync(ART_DIR, { recursive: true });
  appendFileSync(resolve(ART_DIR, 'heavy.jsonl'), JSON.stringify(entry) + '\n');
}

async function heapMiB(cdp: CDPSession) {
  await cdp.send('HeapProfiler.collectGarbage');
  const m = await cdp.send('Performance.getMetrics');
  const used = m.metrics.find((x: any) => x.name === 'JSHeapUsedSize')?.value ?? 0;
  return Math.round(used / 1048576 * 10) / 10;
}

async function newAppPage(context: BrowserContext) {
  const page = await context.newPage();
  await context.addInitScript(([tk, uid]) => {
    localStorage.setItem('cc_token', tk as string);
    localStorage.setItem('cc_user_id', uid as string);
    performance.setResourceTimingBufferSize(5000);
  }, [token, userId] as [string, string]);
  return page;
}

// Клиентский разбор ответа: fetch → text() → JSON.parse, с замерами внутри страницы.
async function fetchAndParse(page: Page, url: string) {
  return page.evaluate(async ([u, tk]) => {
    const t0 = performance.now();
    const r = await fetch(u as string, { headers: { Authorization: 'Bearer ' + tk } });
    const tHead = performance.now();
    const text = await r.text();
    const tText = performance.now();
    const json = JSON.parse(text);
    const tParse = performance.now();
    const messages = Array.isArray(json) ? json.length : (json.messages?.length ?? -1);
    return {
      status: r.status,
      ttfbMs: Math.round(tHead - t0),
      bodyMs: Math.round(tText - tHead),
      parseMs: Math.round(tParse - tText),
      totalMs: Math.round(tParse - t0),
      textBytes: text.length,
      messages,
    };
  }, [url, token] as [string, string]);
}

async function resourceFor(page: Page, url: string) {
  return page.evaluate((u) => {
    const list = performance.getEntriesByType('resource').filter((r: any) => r.name.startsWith(u));
    if (!list.length) return null;
    // Resource Timing: responseStart/encodedBodySize живут на PerformanceResourceTiming,
    // getEntriesByType отдаёт базовый PerformanceEntry — приводим к реальному типу записи
    const r = list[list.length - 1] as PerformanceResourceTiming;
    return {
      ttfbMs: Math.round(r.responseStart - r.requestStart),
      totalMs: Math.round(r.responseEnd - r.requestStart),
      wireBytes: r.encodedBodySize,
      decodedBytes: r.decodedBodySize,
      transferBytes: r.transferSize,
    };
  }, url);
}

test.describe.configure({ mode: 'serial' });

test.beforeAll(async ({ playwright }) => {
  request = await playwright.request.newContext({ baseURL: BASE_URL });
  token = await login(request);
  client = api(request, token);
  userId = JSON.parse(Buffer.from(token.split('.')[1], 'base64').toString()).sub as string;
  const projects = await client.get<Array<{ id: string; sessionCount?: number }>>('/api/projects');
  const p = projects.find((x) => (x.sessionCount ?? 0) === 215) ?? projects[0];
  projectId = p!.id;
  sessions = await client.get<Array<{ id: string; claudeSessionId: string; name: string }>>(`/api/projects/${projectId}/sessions`);
});

test.afterAll(async () => {
  await request?.dispose();
});

// ── Сценарий 1: ответ истории — полный против страницы limit=100 ──────────────
test('W3-0B тяжёлые чаты: ответ (полный против страницы limit=100)', async ({ browser }) => {
  test.setTimeout(ROUNDS * 4 * 120_000 + 120_000);
  for (const h of HEAVY) {
    const s = sessions.find((x) => x.claudeSessionId === h.csid);
    expect(s, `чат ${h.name} есть в списке проекта`).toBeTruthy();
    const base = `${BASE_URL}/api/projects/${projectId}/sessions/${s!.id}/history`;
    const variants: Array<{ mode: string; url: string }> = [
      { mode: 'full', url: base },
      { mode: 'page', url: `${base}?after=-1&limit=100` },
    ];
    for (const v of variants) {
      const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
      const page = await newAppPage(context);
      const cdp = await context.newCDPSession(page);
      await cdp.send('Performance.enable');
      await cdp.send('HeapProfiler.enable');
      await page.goto(`${BASE_URL}/#/chats`);
      await page.waitForTimeout(1500);
      const heapBefore = await heapMiB(cdp);
      for (let i = 0; i < ROUNDS; i++) {
        const parsed = await fetchAndParse(page, v.url);
        const res = await resourceFor(page, v.url);
        const heapAfter = await heapMiB(cdp);
        const entry = {
          scenario: 'heavy-response',
          chat: h.name,
          csid: h.csid,
          fileBytes: h.fileBytes,
          mode: v.mode,
          round: i,
          parsed,
          resource: res,
          heapBeforeMiB: heapBefore,
          heapAfterMiB: heapAfter,
        };
        write(entry);
        console.log(`W3B heavy ${h.name} ${v.mode} #${i}: ttfb=${parsed.ttfbMs}ms body=${parsed.bodyMs}ms parse=${parsed.parseMs}ms ` +
          `bytes=${parsed.textBytes} msgs=${parsed.messages} wire=${res?.wireBytes} dec=${res?.decodedBytes} heap ${heapBefore}→${heapAfter}MiB`);
        expect(parsed.status, 'ответ пришёл').toBe(200);
      }
      await context.close();
    }
  }
});

// ── Сценарий 2: открытие чата в UI ────────────────────────────────────────────
test('W3-0B тяжёлые чаты: открытие в UI', async ({ browser }) => {
  test.setTimeout(4 * 180_000 + 120_000);
  for (const h of HEAVY) {
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const page = await newAppPage(context);
    const cdp = await context.newCDPSession(page);
    await cdp.send('Performance.enable');
    await cdp.send('HeapProfiler.enable');
    const errors = collectConsoleErrors(page);
    await page.goto(`${BASE_URL}/#/project/${projectId}`);
    await page.waitForFunction(() => document.querySelectorAll('.cc-card-shadow').length > 0, undefined, { timeout: 120_000 });
    const heapBefore = await heapMiB(cdp);
    const s = sessions.find((x) => x.claudeSessionId === h.csid)!;
    const t0 = Date.now();
    // Прямой маршрут в чат: в списке названия синтетики повторяются, а по клику открылся бы
    // не тот чат — маршрут по id однозначен.
    await page.goto(`${BASE_URL}/#/project/${projectId}/chat/${s.id}`);
    // Первый кадр сообщений: панель чата наполнилась текстом.
    let firstGood: number | null = null;
    try {
      await page.waitForFunction(() => {
        const p = document.querySelector('[data-testid="chat-panel"]') as HTMLElement | null;
        return !!p && (p.innerText || '').length > 300;
      }, undefined, { timeout: 120_000 });
      firstGood = Date.now() - t0;
    } catch { /* первый кадр не дождан — фиксируем null */ }
    await page.waitForTimeout(2000);
    const info = await page.evaluate((sid) => {
      const p = document.querySelector('[data-testid="chat-panel"]') as HTMLElement | null;
      const hist = performance.getEntriesByType('resource').filter((r: any) => r.name.includes('/history')).map((r: any) => ({
        u: new URL(r.name).pathname.split('/').slice(-2).join('/') + new URL(r.name).search,
        own: new URL(r.name).pathname.includes(sid),
        ttfb: Math.round(r.responseStart - r.requestStart),
        total: Math.round(r.responseEnd - r.requestStart),
        wire: r.encodedBodySize,
        dec: r.decodedBodySize,
      }));
      return {
        panelText: p ? (p.innerText || '').length : 0,
        hasMore: !!p && (p.innerText || '').includes('Показать предыдущие'),
        historyRequests: hist,
        longTasks: performance.getEntriesByType('longtask').map((x: any) => Math.round(x.duration)),
      };
    }, s.id);
    const heapAfter = await heapMiB(cdp);
    const entry = {
      scenario: 'heavy-open-ui',
      chat: h.name,
      csid: h.csid,
      fileBytes: h.fileBytes,
      firstGoodMs: firstGood,
      ...info,
      heapBeforeMiB: heapBefore,
      heapAfterMiB: heapAfter,
      consoleErrors: errors.length,
    };
    write(entry);
    console.log(`W3B open ${h.name}: firstGood=${firstGood}ms panelText=${info.panelText} hasMore=${info.hasMore} ` +
      `heap ${heapBefore}→${heapAfter}MiB history=${JSON.stringify(info.historyRequests.slice(-3))}`);
    await context.close();
  }
});
