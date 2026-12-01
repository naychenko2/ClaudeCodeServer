// W3-0b · Браузерная часть замера волны 3 (список чатов и четыре тяжёлых чата).
//
// Замер, а не проверка фичи: ни одного утверждения о корректности продукта здесь
// нет — спека снимает числа и складывает их в JSONL-артефакт рядом с отчётом.
// Ошибка сценария (таймаут ожидания кадра) НЕ подменяется нулём: такая итерация
// помечается error и в сводку не идёт.
//
// Что меряется:
//   1) список чатов проекта (215 чатов): TTFB, decoded/wire-байты, доля 200 против 304
//      для /projects/{id}/sessions и /tasks/features/index; ширины 1280 и 360;
//      холодный клиент (новый контекст) и повторный (reload в том же контексте);
//   2) клиентские меры приложения данных: cpw2:sessions-fresh, cpw2:fidx-fresh
//      и интервал «применение данных → первый корректный кадр» (apply→firstGood);
//   3) число DOM-карточек в первом корректном кадре;
//   4) четыре тяжёлых чата: клиентская обработка ответа (парс) и JS heap;
//      полный ответ против страницы ?after=-1&limit=100.
//
// Запуск: спек сам ничего не сеет и ничего не убирает (стенд — синтетический снимок).
// Артефакт: scripts/perf/artifacts/w3-0b-20261201/<сценарий>.jsonl (append).

import { test, expect, type APIRequestContext, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { api, collectConsoleErrors, login, type Api } from './helpers';
import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ART_DIR = resolve(HERE, '../../../scripts/perf/artifacts/w3-0b-20261201');
const BASE_URL = (process.env.PLAYWRIGHT_BASE_URL || 'http://localhost:5000').replace(/\/+$/, '');
const REPEATS = 30;
// Стартовый номер итерации: прогон дробят на части (потолок прогона — 9 минут),
// вторая часть дописывает итерации с номера START_AT в отдельный файл артефакта.
const START_AT = 15;
const FIRST_GOOD_TIMEOUT_MS = Number(process.env.W3B_TIMEOUT_MS || 45_000);

// Четыре тяжёлых чата снимка: ClaudeSessionId → размер history.json на диске (Б).
const HEAVY: Array<{ csid: string; bytes: number; name: string }> = [
  { csid: '3fcb4b70-f79a-7ffc-e71b-9592244ececa', bytes: 71_303_169, name: 'Разбор профилирования чатов' },
  { csid: '5dadc47c-959e-7b42-9368-293733ad743a', bytes: 59_768_833, name: 'Оптимизация кэша ленты' },
  { csid: 'b385bdba-6361-3f97-2cd5-bae9cb0fb446', bytes: 45_088_769, name: 'Релиз и полноэкранная карта' },
  { csid: '9ed65ef5-2f89-e313-c3bc-d38b9582aff2', bytes: 27_262_977, name: 'План по ускорению первого кадра' },
];

let request: APIRequestContext;
let token: string;
let client: Api;
let projectId = '';
let userId = '';
let sessions: Array<{ id: string; claudeSessionId: string; name: string }> = [];

// ── Сэмплер состояния списка (initScript, до кода приложения) ──────────────────
// Считает карточки DOM и группы фич; «хороший» кадр — карточки появились.
// Группы на мобильной ширине не рисуются (их 0) — тогда хорошим считаем кадр с карточками.
const SAMPLER = () => {
  const state = { samples: [] as any[], firstGoodT: null as number | null };
  (window as any).__w3b = state;
  performance.setResourceTimingBufferSize(5000);
  performance.addEventListener('resourcetimingbufferfull', () => performance.setResourceTimingBufferSize(5000));
  const tick = () => {
    const cards = document.querySelectorAll('.cc-card-shadow').length;
    const groups = document.querySelectorAll('[data-testid="feature-group-header"]').length;
    const good = cards > 0 && (groups === 0 || groups > 0);
    const s = { t: Math.round(performance.now()), cards, groups, good };
    state.samples.push(s);
    if (good && state.firstGoodT === null) state.firstGoodT = s.t;
  };
  tick();
  (window as any).__w3bTimer = setInterval(tick, 16);
};

type Sample = { t: number; cards: number; groups: number; good: boolean };

type Entry = {
  scenario: string;
  width: number;
  mode: 'cold' | 'repeat';
  iteration: number;
  firstGoodMs: number | null;
  applyToFirstGoodMs: number | null;
  fidxApplyToFirstGoodMs: number | null;
  measures: Record<string, number | null>;
  marks: Record<string, number | null>;
  list: { ttfbMs: number | null; totalMs: number | null; wireBytes: number | null; decodedBytes: number | null; transferBytes: number | null } | null;
  fidx: { ttfbMs: number | null; totalMs: number | null; wireBytes: number | null; decodedBytes: number | null; transferBytes: number | null } | null;
  // Условный ответ 304: тела нет, на проводе только заголовки.
  notModified: { listTransferBytes: number | null; fidxTransferBytes: number | null };
  statuses: { sessions: number[]; fidx: number[] };
  dom: { cards: number; groups: number };
  error: string | null;
};

function artifact(name: string) {
  mkdirSync(ART_DIR, { recursive: true });
  return resolve(ART_DIR, name);
}

function write(name: string, entry: Entry) {
  appendFileSync(artifact(name), JSON.stringify(entry) + '\n');
}

async function setupAuth(context: BrowserContext) {
  // Внешние ресурсы (шрифты Google) блокируются: при обрыве внешней сети Chromium помечает
  // весь сетевой стек как сменившийся (ERR_NETWORK_CHANGED) и рвёт ОДНОВРЕМЕННО локальные
  // модули приложения — страница остаётся без карточек. Шрифты в измеряемую метрику не входят.
  await context.route('**/*', (route) =>
    route.request().url().startsWith(BASE_URL) ? route.continue() : route.abort(),
  );
  await context.addInitScript(([tk, uid, pid]) => {
    localStorage.setItem('cc_token', tk as string);
    localStorage.setItem('cc_user_id', uid as string);
    // Фильтр «Фичи» — тот же, что в UI: без него индекс фич не грузится вовсе.
    localStorage.setItem('cc_chat_filters:' + pid as string, JSON.stringify({ groupBy: 'features' }));
  }, [token, userId, projectId] as [string, string, string]);
  await context.addInitScript(SAMPLER);
}

function pickResource(resources: any[], pathname: string) {
  const list = resources.filter((r) => {
    try { return new URL(r.name).pathname === pathname; } catch { return false; }
  });
  if (!list.length) return null;
  // Последний ответ С ТЕЛОМ (200): приложение шлёт запрос списка дважды (первый отменяется),
  // а последним по времени часто идёт условный ответ 304 без тела.
  const withBody = list.filter((r) => (r.encodedBodySize || 0) > 0);
  return withBody.length ? withBody[withBody.length - 1] : list[list.length - 1];
}

async function collect(page: Page, scenario: string, width: number, mode: 'cold' | 'repeat', iteration: number, statuses: Entry['statuses']): Promise<Entry> {
  let timedOut = false;
  try {
    await page.waitForFunction(() => (window as any).__w3b?.firstGoodT !== null, undefined, { timeout: FIRST_GOOD_TIMEOUT_MS });
  } catch {
    timedOut = true;
  }
  await page.waitForTimeout(300);

  const raw: any = await page.evaluate(() => {
    const c = (window as any).__w3b || { samples: [], firstGoodT: null };
    return {
      firstGoodT: c.firstGoodT,
      samples: c.samples,
      resources: performance.getEntriesByType('resource').map((r: any) => ({
        name: r.name, requestStart: r.requestStart, responseStart: r.responseStart, responseEnd: r.responseEnd,
        encodedBodySize: r.encodedBodySize, decodedBodySize: r.decodedBodySize, transferSize: r.transferSize,
      })),
      marks: performance.getEntriesByType('mark').filter((m: any) => m.name.startsWith('cpw2:')).map((m: any) => ({ name: m.name, t: m.startTime })),
      measures: performance.getEntriesByType('measure').filter((m: any) => m.name.startsWith('cpw2:')).map((m: any) => ({ name: m.name, start: m.startTime, duration: m.duration })),
    };
  });

  const mark = (name: string) => raw.marks.find((m: any) => m.name === name)?.t ?? null;
  const measure = (name: string) => raw.measures.find((m: any) => m.name === name)?.duration ?? null;
  const sessionsApplied = mark('cpw2:sessions-fresh-applied');
  const fidxApplied = mark('cpw2:fidx-fresh-applied');
  const good: Sample[] = raw.samples.filter((s: Sample) => s.good);
  const first = good[0] ?? null;

  const listRes = pickResource(raw.resources, `/api/projects/${projectId}/sessions`);
  const fidxRes = pickResource(raw.resources, '/api/tasks/features/index');
  const emptyOf = (pathname: string) => {
    const list = raw.resources.filter((r: any) => {
      try { return new URL(r.name).pathname === pathname && (r.encodedBodySize || 0) === 0; } catch { return false; }
    });
    return list.length ? list[list.length - 1].transferSize : null;
  };
  const res = (r: any) => r ? {
    ttfbMs: Math.round(r.responseStart - r.requestStart),
    totalMs: Math.round(r.responseEnd - r.requestStart),
    wireBytes: r.encodedBodySize,
    decodedBytes: r.decodedBodySize,
    transferBytes: r.transferSize,
  } : null;

  const entry: Entry = {
    scenario, width, mode, iteration,
    firstGoodMs: raw.firstGoodT,
    applyToFirstGoodMs: raw.firstGoodT !== null && sessionsApplied !== null ? Math.round(raw.firstGoodT - sessionsApplied) : null,
    fidxApplyToFirstGoodMs: raw.firstGoodT !== null && fidxApplied !== null ? Math.round(raw.firstGoodT - fidxApplied) : null,
    measures: {
      'cpw2:sessions-fresh': measure('cpw2:sessions-fresh'),
      'cpw2:fidx-fresh': measure('cpw2:fidx-fresh'),
      'cpw2:group-features': measure('cpw2:group-features'),
    },
    marks: {
      'cpw2:sessions-request-start': mark('cpw2:sessions-request-start'),
      'cpw2:sessions-fresh-applied': sessionsApplied,
      'cpw2:fidx-request-start': mark('cpw2:fidx-request-start'),
      'cpw2:fidx-fresh-applied': fidxApplied,
    },
    list: res(listRes),
    fidx: res(fidxRes),
    notModified: {
      listTransferBytes: emptyOf(`/api/projects/${projectId}/sessions`),
      fidxTransferBytes: emptyOf('/api/tasks/features/index'),
    },
    statuses,
    dom: { cards: first ? first.cards : 0, groups: first ? first.groups : 0 },
    error: timedOut ? 'timeout' : null,
  };
  write(scenario + (START_AT ? '-p2' : '') + '.jsonl', entry);
  console.log(`W3B ${scenario} #${iteration} w${width} ${mode}: firstGood=${entry.firstGoodMs} apply→good=${entry.applyToFirstGoodMs} ` +
    `fidxFresh=${entry.measures['cpw2:fidx-fresh']} list=${entry.list?.ttfbMs}/${entry.list?.wireBytes} fidx=${entry.fidx?.ttfbMs}/${entry.fidx?.wireBytes} ` +
    `cards=${entry.dom.cards} statuses=${JSON.stringify(statuses)}`);
  return entry;
}

async function listIteration(browser: Browser, scenario: string, width: number, mode: 'cold' | 'repeat', iteration: number) {
  const context = await browser.newContext({ viewport: { width, height: width === 360 ? 780 : 900 } });
  const page = await context.newPage();
  const statuses: Entry['statuses'] = { sessions: [], fidx: [] };
  page.on('response', (res) => {
    const u = res.url();
    if (!u.startsWith(BASE_URL)) return;
    const p = new URL(u).pathname;
    if (p === `/api/projects/${projectId}/sessions`) statuses.sessions.push(res.status());
    else if (p === '/api/tasks/features/index') statuses.fidx.push(res.status());
  });
  const errors = collectConsoleErrors(page);
  try {
    await setupAuth(context);
    await page.goto(`${BASE_URL}/#/project/${projectId}`);
    if (mode === 'repeat') {
      // Повторный вход = полное успешное открытие в этом же контексте, затем reload.
      // Прогрев может не состояться (обрыв сети) — это не повод ронять прогон: итерация
      // уйдёт в отчёт как отказ, а n останется заявленным.
      try {
        await page.waitForFunction(() => (window as any).__w3b?.firstGoodT !== null, undefined, { timeout: FIRST_GOOD_TIMEOUT_MS });
        await page.waitForTimeout(1500);
        await page.reload();
      } catch {
        await page.reload().catch(() => {});
      }
    }
    const entry = await collect(page, scenario, width, mode, iteration, statuses);
    // Итерация с обрывом (кадр не дождан) записывается как есть и НЕ роняет прогон:
    // n должен остаться заявленным, а отказы — видны отдельным счётчиком в отчёте.
    if (entry.error || entry.firstGoodMs === null || entry.list === null || entry.fidx === null
      || entry.measures['cpw2:sessions-fresh'] === null || entry.measures['cpw2:fidx-fresh'] === null
      || entry.dom.cards === 0) {
      console.log(`W3B ОТКАЗ ${scenario} #${iteration}: ${entry.error ?? 'неполная запись'} cards=${entry.dom.cards}`);
      return;
    }
    // Ошибки консоли — для протокола, не как утверждение: стенд шумит (404 статики модулей).
    if (errors.length) console.log(`W3B console (итерация ${iteration}): ${errors.length} шт., первые: ${errors.slice(0, 2).join(' | ')}`);
  } finally {
    await context.close();
  }
}

test.describe.configure({ mode: 'serial' });

test.beforeAll(async ({ playwright }) => {
  request = await playwright.request.newContext({ baseURL: BASE_URL });
  token = await login(request);
  client = api(request, token);
  userId = JSON.parse(Buffer.from(token.split('.')[1], 'base64').toString()).sub as string;

  const projects = await client.get<Array<{ id: string; name: string; sessionCount?: number }>>('/api/projects');
  const p = projects.find((x) => (x.sessionCount ?? 0) === 215) ?? projects[0];
  expect(p, 'на стенде есть проект со 215 чатами').toBeTruthy();
  projectId = p!.id;
  sessions = await client.get<Array<{ id: string; claudeSessionId: string; name: string }>>(`/api/projects/${projectId}/sessions`);
  expect(sessions.length, 'в проекте 215 чатов').toBe(215);
  console.log(`W3B fixed: project=${projectId} sessions=${sessions.length}`);
});

test.afterAll(async () => {
  await request?.dispose();
});

// ── Список чатов: 1280, холодный клиент ───────────────────────────────────────
test('W3-0B список 1280 холодный', async ({ browser }) => {
  test.setTimeout(REPEATS * 60_000 + 120_000);
  for (let i = START_AT; i < REPEATS; i++) await listIteration(browser, 'list-1280-cold', 1280, 'cold', i);
});

// ── Список чатов: 1280, повторный вход ─────────────────────────────────────────
test('W3-0B список 1280 повторный', async ({ browser }) => {
  test.setTimeout(REPEATS * 60_000 + 120_000);
  for (let i = START_AT; i < REPEATS; i++) await listIteration(browser, 'list-1280-repeat', 1280, 'repeat', i);
});

// ── Список чатов: 360, холодный клиент ────────────────────────────────────────
test('W3-0B список 360 холодный', async ({ browser }) => {
  test.setTimeout(REPEATS * 60_000 + 120_000);
  for (let i = START_AT; i < REPEATS; i++) await listIteration(browser, 'list-360-cold', 360, 'cold', i);
});

// ── Список чатов: 360, повторный вход ──────────────────────────────────────────
test('W3-0B список 360 повторный', async ({ browser }) => {
  test.setTimeout(REPEATS * 60_000 + 120_000);
  for (let i = START_AT; i < REPEATS; i++) await listIteration(browser, 'list-360-repeat', 360, 'repeat', i);
});
