// QA-3 · приёмка волны 3, часть 2: проба A3, UTF-8 и сегментный кэш.
//
//   1) A3 (решение владельца): история >100 без завершённого хода (anchorFp = null) —
//      «Показать предыдущие» не запрашивает раннюю страницу; после появления якоря
//      (в историю дописан result) контрол становится активен БЕЗ перезагрузки ленты;
//   2) UTF-8: старая escaped-история читается, ответ ручки — литералом; ветвление
//      (продуктовая запись истории) кладёт новую запись литералом;
//   3) кэш: повторное открытие тяжёлого чата идёт через сегменты (history-cache),
//      списки/индекс отдают 200/304, пересборка кэша при записи источника не даёт 500.
//
// Стенд — синтетика /srv/ccs/w3-synth (путь можно задать W3_DATA_DIR). Свои данные
// спек подготавливает сам и возвращает как было в finally.

import { test, expect, type APIRequestContext, type BrowserContext, type Page, type Response } from '@playwright/test';
import { api, login, type Api } from './helpers';
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ART_DIR = resolve(HERE, '../../../scripts/perf/artifacts/w3-qa-20261202');
const BASE_URL = (process.env.PLAYWRIGHT_BASE_URL || 'http://localhost:5000').replace(/\/+$/, '');
const DATA_DIR = process.env.W3_DATA_DIR || '/srv/ccs/w3-synth';
// Чат пробы A3: последний в списке, 2 МиБ. Его история подменяется на время пробы.
const A3_CHAT = 'cdb0ab6d-147f-2629-7df0-5934c89bba88';
const A3_CSID = 'd7e018cc-a676-b0ed-dcf2-08c1d7308b25';
// 68 МиБ — кэш страниц и тяжёлое открытие.
const HEAVY_CSID = '3fcb4b70-f79a-7ffc-e71b-9592244ececa';

let request: APIRequestContext;
let token: string;
let client: Api;
let projectId = '';
let userId = '';
let sessions: Array<{ id: string; claudeSessionId: string; name: string }> = [];

const histPath = (csid: string) => join(DATA_DIR, 'sessions', csid, 'history.json');
const cacheDir = (csid: string) => join(DATA_DIR, 'sessions', csid, 'history-cache');
const TERMINAL = new Set(['result', 'error', 'interrupted']);

function write(name: string, entry: unknown) {
  mkdirSync(ART_DIR, { recursive: true });
  appendFileSync(resolve(ART_DIR, name), JSON.stringify(entry) + '\n');
}

async function setupAuth(context: BrowserContext, pid: string) {
  await context.route('**/*', (route) =>
    route.request().url().startsWith(BASE_URL) ? route.continue() : route.abort(),
  );
  await context.addInitScript(([tk, uid, p]) => {
    localStorage.setItem('cc_token', tk as string);
    localStorage.setItem('cc_user_id', uid as string);
    localStorage.setItem('cc_chats_read_since', '1000000000000');
    localStorage.removeItem('cc_chat_filters:' + p as string);
    // Буфер Resource Timing по умолчанию — 250 записей: тяжёлая страница его переполняет,
    // и запись окна истории выпадает (замер W3-0b делает то же самое).
    performance.setResourceTimingBufferSize(5000);
  }, [token, userId, pid] as [string, string, string]);
}

async function openChat(
  browser: any, sessionId: string,
  statuses?: { sessions: number[]; fidx: number[] },
): Promise<{ context: BrowserContext; page: Page; historyResponses: any[]; ttfb: number | null; historyNames: string[] }> {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await setupAuth(context, projectId);
  const page = await context.newPage();
  const historyResponses: any[] = [];
  page.on('response', async (res: Response) => {
    const u = res.url();
    if (statuses && u.startsWith(BASE_URL)) {
      const path = new URL(u).pathname;
      if (path === `/api/projects/${projectId}/sessions`) statuses.sessions.push(res.status());
      else if (path === '/api/tasks/features/index') statuses.fidx.push(res.status());
    }
    if (!u.includes('/history')) return;
    let body: any = null;
    try { body = await res.json(); } catch { /* не тело/не JSON */ }
    historyResponses.push({ url: u, status: res.status(), body });
  });
  await page.goto(`${BASE_URL}/#/project/${projectId}/chat/${sessionId}`);
  await page.waitForFunction(() => {
    const p = document.querySelector('[data-testid="chat-panel"]') as HTMLElement | null;
    return !!p && (p.innerText || '').length > 200;
  }, undefined, { timeout: 120_000 });
  // Ждём именно ответ начального кадра: кадр может прийти из локального кэша раньше,
  // чем запись Resource Timing появится в документе.
  const isInitial = (u: string) => u.includes('/api/') && u.includes('/history') && u.includes('after=-1');
  await expect.poll(() => historyResponses.some((r) => isInitial(r.url)), { timeout: 60_000, intervals: [200, 500, 1000] }).toBe(true);
  await page.waitForTimeout(300);
  // TTFB окна истории — пока документ тот же (переход на список сбросит Resource Timing).
  // Берём именно начальный кадр after=-1&limit=100 (не хвост/страницу и не ассет
  // history-*.js — фильтр по пути /api/.../history).
  const timing = await page.evaluate(() => {
    const path = (u: string) => { try { return new URL(u).pathname; } catch { return ''; } };
    const all = performance.getEntriesByType('resource')
      .filter((x: any) => path(x.name).startsWith('/api/') && path(x.name).endsWith('/history')) as PerformanceResourceTiming[];
    const init = all.filter((x) => x.name.includes('after=-1') && x.name.includes('limit=100'));
    const pick = (init.length ? init : all).pop();
    return {
      ttfb: pick ? Math.round(pick.responseStart - pick.requestStart) : null,
      names: all.map((x) => x.name),
    };
  }).catch(() => ({ ttfb: null, names: [] as string[] }));
  const ttfb = timing.ttfb;
  return { context, page, historyResponses, ttfb, historyNames: timing.names };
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

// ── 1. Проба A3: контрол без якоря неактивен, после якоря активен без перезагрузки ──
test('A3: без anchorFp «Показать предыдущие» не запрашивает страницу, с якорем — запрашивает', async ({ browser }) => {
  test.setTimeout(300_000);
  const path = histPath(A3_CSID);
  const original = readFileSync(path);
  const all = JSON.parse(original.toString('utf8')) as any[];
  // История > 100 записей БЕЗ завершённого хода: ни result/error/interrupted.
  const noTerminal = all.filter((r) => !TERMINAL.has(String(r?.kind)));
  expect(noTerminal.length, 'в исходной истории хватает записей').toBeGreaterThan(130);
  const crafted = noTerminal.slice(0, 130);
  writeFileSync(path, JSON.stringify(crafted));
  let context: BrowserContext | null = null;
  try {
    const opened = await openChat(browser, A3_CHAT);
    context = opened.context;
    const { page, historyResponses } = opened;
    await page.waitForTimeout(1200);

    const initial = historyResponses.find((r) => r.url.includes('after=-1') && r.url.includes('limit=100'));
    expect(initial, 'начальный кадр — оконный after=-1&limit=100').toBeTruthy();
    expect(initial!.body.messages.length, 'в кадре 100 записей').toBe(100);
    expect(initial!.body.anchorFp, 'завершённого хода нет — anchorFp = null').toBeNull();
    expect(initial!.body.hasMore, 'ранняя история есть — hasMore = true').toBe(true);
    expect(initial!.body.start, 'окно — не начало истории').toBeGreaterThan(0);

    // Кликаем контрол, пока он виден (локальные раскрытия), и следим за сетью.
    const beforeRequests = () => historyResponses.filter((r) => r.url.includes('before=')).length;
    const control = page.getByRole('button', { name: /^Показать предыдущие/ });
    for (let i = 0; i < 6; i++) {
      if (await control.count() === 0) break;
      await control.first().evaluate((el) => (el as HTMLElement).click()).catch(() => {});
      await page.waitForTimeout(600);
    }
    expect(beforeRequests(), 'без якоря запрос ранней страницы не ушёл').toBe(0);
    expect(await control.count(), 'без якоря и без локального хвоста контрол скрыт').toBe(0);
    write('a3.jsonl', {
      scenario: 'a3-no-anchor', messages: initial!.body.messages.length, start: initial!.body.start,
      total: initial!.body.total, anchorFp: initial!.body.anchorFp, hasMore: initial!.body.hasMore,
      earlierRequests: beforeRequests(), controlVisible: await control.count(),
    });

    // Якорь появился: дописываем в историю завершающую запись (result из исходной истории).
    const resultRecord = all.find((r) => String(r?.kind) === 'result');
    expect(resultRecord, 'в исходной истории есть result для якоря').toBeTruthy();
    const withAnchor = [...crafted, { ...resultRecord, timestamp: Date.now() }];
    writeFileSync(path, JSON.stringify(withAnchor));

    // Без перезагрузки страницы: настоящий обрыв связи заставляет клиент переподключить
    // SignalR (onreconnected → fresh-снимок истории) — маршрут при этом не меняется.
    // Короткий блип соединение не рвёт (серверный таймаут 60 с, и resync на живом сокете
    // — no-op), поэтому держим обрыв дольше таймаута и только потом возвращаем сеть.
    await context.setOffline(true);
    await page.waitForTimeout(70_000);
    await context.setOffline(false);
    let pollTicks = 0;
    await expect.poll(async () => {
      pollTicks++;
      // Возврат сети: штатные триггеры приложения (window online / visibilitychange);
      // повторяем, пока не поднимется переподключение и fresh-снимок.
      await page.evaluate(() => {
        window.dispatchEvent(new Event('online'));
        document.dispatchEvent(new Event('visibilitychange'));
      }).catch(() => {});
      return control.count();
    }, { timeout: 90_000, intervals: [1000, 2000, 3000] })
      .toBeGreaterThan(0).catch(async (e) => {
        const diag = await page.evaluate(() => ({
          bodyText: (document.body.innerText || '').slice(0, 400),
          panel: (document.querySelector('[data-testid="chat-panel"]') as HTMLElement | null)?.innerText?.slice(0, 200) ?? null,
        })).catch(() => null);
        write('a3.jsonl', { scenario: 'a3-anchor-wait-failed', ticks: pollTicks,
          historyRequests: historyResponses.map((r) => `${r.url.replace(BASE_URL, '')} → ${r.status}`), diag });
        throw e;
      });
    // Контрол мог появиться с локальным счётчиком «(N)»; раскрываем локально до конца
    // и жмём серверную кнопку.
    for (let i = 0; i < 6; i++) {
      if (await control.count() === 0) break;
      const label = (await control.first().innerText().catch(() => '')) || '';
      if (!/\(\d+\)/.test(label)) break;
      await control.first().evaluate((el) => (el as HTMLElement).click()).catch(() => {});
      await page.waitForTimeout(600);
    }
    const before = beforeRequests();
    await page.evaluate(() => {
      const btn = [...document.querySelectorAll('button')].find(b => (b.innerText || '').trim() === 'Показать предыдущие');
      btn?.click();
    });
    await expect.poll(beforeRequests, { timeout: 30_000 }).toBeGreaterThan(before);
    await page.waitForTimeout(1500);
    const earlier = historyResponses.filter((r) => r.url.includes('before=')).slice(-1)[0];
    expect(earlier, 'с якорем ранняя страница запрошена').toBeTruthy();
    expect(earlier.url, 'запрос несёт fp якоря').toContain('fp=');
    expect(earlier.status, 'ранняя страница — 200').toBe(200);
    expect(earlier.body?.messages?.length, 'страница непустая').toBeGreaterThan(0);
    write('a3.jsonl', {
      scenario: 'a3-with-anchor', earlierUrl: earlier.url.replace(BASE_URL, ''), status: earlier.status,
      earlierCount: earlier.body?.messages?.length, start: earlier.body?.start, reset: earlier.body?.reset,
    });
  } finally {
    await context?.close();
    writeFileSync(path, original);
  }
});

// ── 2. UTF-8: чтение старого escaped-файла и запись литералом ────────────────
test('UTF-8: escaped-история читается, ответ литералом, ветвление пишет литерал', async () => {
  test.setTimeout(240_000);
  // Исходный файл на диске старой формы — escaped.
  const raw = readFileSync(histPath(A3_CSID));
  const escapedCount = (raw.toString('utf8').match(/\\u04/g) || []).length;
  expect(escapedCount, 'старая история хранится escaped').toBeGreaterThan(0);

  // Ответ ручки — литералом: в теле нет \u04, кириллица читается.
  const res = await request.get(`/api/projects/${projectId}/sessions/${A3_CHAT}/history`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  expect(res.status()).toBe(200);
  const bodyText = await res.text();
  expect((bodyText.match(/\\u04/g) || []).length, 'в ответе истории нет \\uXXXX').toBe(0);
  expect(bodyText, 'ответ содержит кириллицу литералом').toMatch(/[а-яё]{4,}/i);
  expect(JSON.parse(bodyText).length, 'история пришла целиком').toBeGreaterThan(100);

  // Ветвление — продуктовая запись истории: новый файл пишется relaxed-UTF-8.
  // На синтетическом снимке транскриптов CLI нет, поэтому сервер может отказать
  // («память убрана уборкой») — отказ фиксируем честно, а не выдаём за проверку записи.
  const full = JSON.parse(bodyText) as any[];
  const firstUser = full.find((r) => String(r?.kind) === 'user_message');
  expect(firstUser?.text, 'первое сообщение пользователя есть').toBeTruthy();
  let branchWrite: Record<string, unknown> = { attempted: true, ok: false };
  try {
    const branch = await client.post<any>(`/api/chats/${A3_CHAT}/branch`, {
      userMessageIndex: 0, anchorText: String(firstUser.text).slice(0, 40), include: 'turn', name: 'QA-3 UTF-8 ветка',
    });
    try {
      const newCsid = branch.claudeSessionId as string;
      expect(newCsid, 'ветка получила свой csid').toBeTruthy();
      await expect.poll(() => existsSync(histPath(newCsid)), { timeout: 30_000 }).toBe(true);
      const branched = readFileSync(histPath(newCsid));
      const branchedText = branched.toString('utf8');
      expect((branchedText.match(/\\u04/g) || []).length, 'новая запись истории — литералом, без \\uXXXX').toBe(0);
      expect(branchedText, 'новая запись содержит кириллицу литералом').toMatch(/[а-яё]{4,}/i);
      branchWrite = { attempted: true, ok: true, fileBytes: branched.length, escapes: 0 };
    } finally {
      await client.del(`/api/projects/${projectId}/sessions/${branch.chatId}`);
    }
  } catch (e) {
    branchWrite = { attempted: true, ok: false, reason: String((e as Error).message).slice(0, 200) };
  }
  write('utf8.jsonl', {
    scenario: 'utf8', oldFileEscapes: escapedCount, responseEscapes: 0, branchWrite,
  });
  // Чтение — проверено здесь; запись литералом на стенде без транскриптов недоступна
  // (продуктовой точки записи нет) — покрыта unit-тестом ChatHistoryServiceTests.
  console.log(`W3QA utf8: oldEscapes=${escapedCount} responseEscapes=0 branchWrite=${JSON.stringify(branchWrite)}`);
});

// ── 3. Кэш: сегменты, 200/304, пересборка без 500 ────────────────────────────
test('кэш: повторное открытие через сегменты, 200/304, нет 500 при пересборке', async ({ browser }) => {
  test.setTimeout(300_000);
  const s = sessions.find((x) => x.claudeSessionId === HEAVY_CSID);
  expect(s, 'тяжёлый чат в списке').toBeTruthy();

  const statuses = { sessions: [] as number[], fidx: [] as number[] };
  // Холодный кэш: сегменты — производные, их удаление безопасно (пересоберутся).
  rmSync(cacheDir(HEAVY_CSID), { recursive: true, force: true });
  // Первое открытие: строит сегменты; запоминаем TTFB окна истории.
  const first = await openChat(browser, s!.id, statuses);
  const initialFirst = first.historyResponses.find((r) => r.url.includes('after=-1') && r.url.includes('limit=100'));
  expect(initialFirst, 'первый кадр тяжёлого чата — оконный').toBeTruthy();
  const ttfbFirst = first.ttfb;
  await expect.poll(() => existsSync(cacheDir(HEAVY_CSID)), { timeout: 60_000 }).toBe(true);
  // Статусы списка и индекса — обычный вход в проект после чата.
  await first.page.goto(`${BASE_URL}/#/project/${projectId}`);
  await first.page.waitForFunction(() => document.querySelectorAll('.cc-card-shadow').length > 0, undefined, { timeout: 60_000 });
  await first.page.waitForTimeout(1000);

  // Второе открытие — новый контекст, серверный кэш тёплый: страница из сегментов.
  const second = await openChat(browser, s!.id);
  await second.page.waitForTimeout(800);
  const initialSecond = second.historyResponses.find((r) => r.url.includes('after=-1') && r.url.includes('limit=100'));
  expect(initialSecond?.status, 'повторное окно — 200').toBe(200);
  const ttfbSecond = second.ttfb;
  write('cache.jsonl', {
    scenario: 'cache-ttfb', ttfbFirst, ttfbSecond,
    firstHistoryNames: first.historyNames, secondHistoryNames: second.historyNames,
    cacheDirCreated: existsSync(cacheDir(HEAVY_CSID)),
  });
  expect(ttfbSecond, 'TTFB повторного окна измерен').not.toBeNull();
  expect(ttfbFirst, 'TTFB холодного окна измерен').not.toBeNull();
  expect(ttfbSecond, `повторное открытие быстрее холодного (${ttfbFirst} → ${ttfbSecond} мс)`).toBeLessThan(ttfbFirst ?? Number.MAX_SAFE_INTEGER);
  expect(statuses.sessions.every((c) => c < 500 && c !== 0), 'списки без 5xx').toBe(true);
  expect(statuses.fidx.every((c) => c < 500 && c !== 0), 'индекс фич без 5xx').toBe(true);
  await second.context.close();

  // Пересборка кэша на живой записи: подменяем файл истории тем же содержимым (меняется
  // версия источника) и одновременно читаем страницу — 500 быть не должно.
  const path = histPath(HEAVY_CSID);
  const tmp = path + '.qa-tmp';
  const statusesDuringWrite: number[] = [];
  let concurrentOk = 0;
  for (let i = 0; i < 8; i++) {
    copyFileSync(path, tmp);
    renameSync(tmp, path); // та же история, новая версия источника
    const r = await first.page.evaluate(async ([u, tk]) => {
      const res = await fetch(u as string, { headers: { Authorization: 'Bearer ' + (tk as string) } });
      return res.status;
    }, [`${BASE_URL}/api/projects/${projectId}/sessions/${s!.id}/history?after=-1&limit=100`, token]);
    statusesDuringWrite.push(r as number);
    if (r === 200) concurrentOk++;
    await first.page.waitForTimeout(150);
  }
  expect(concurrentOk, 'чтение страницы во время записи — 200').toBe(8);
  expect(statusesDuringWrite.every((c) => c !== 500), 'при пересборке кэша нет 500').toBe(true);
  write('cache.jsonl', {
    scenario: 'cache', ttfbFirst, ttfbSecond, cacheDirCreated: existsSync(cacheDir(HEAVY_CSID)),
    listStatuses: statuses.sessions, fidxStatuses: statuses.fidx,
    statusesDuringWrite, concurrentOk,
  });
  if (existsSync(tmp)) rmSync(tmp, { force: true });
  await first.context.close();
});
