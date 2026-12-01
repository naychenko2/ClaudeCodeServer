// L1 · Клиентские базовые замеры списка чатов (волна 2, разрез §6.4).
//
// Четыре сценария: обычный режим (глобальный список чатов, GET /api/chats) и режим
// «Фичи» (список проекта, GET /api/projects/{id}/sessions + GET /api/tasks/features/index)
// × холодный/повторный вход. Метрика — от начала навигации до первой строки, прошедшей
// DOM-контроль: реальной кликабельной карточки с ожидаемым содержимым (не empty-state,
// не «Загружаем фичи…», не карточка вне группы фичи).
//
// Границы (постановка L1): холодный клиент = новый browser context с пустыми
// IndexedDB/HTTP-кэшами при уже запущенном сервере; повторный = page.reload() в ТОМ ЖЕ
// контексте после полного успешного открытия (тёплые IndexedDB/HTTP-кэш и сервер).
// Рестарт сервера с «холодным клиентом» не смешивается: сервер поднят до прогона и не трогается.
//
// Формат записи — контракт scripts/perf/chat-perf-wave2-baseline.sh (фаза ui):
// строка `CPW2-REPORT-ENTRY: {json}` на каждый прогон сценария. Повторения — env
// CPW2_UI_REPEATS=N (каждый повтор = новый browser context внутри теста), n≥30 на сценарий.
//
// Фазы в записи: list (server/TTFB/bytes по Resource Timing), feature index (там же),
// клиентские measures приложения данных и группировки (performance.mark/measure в
// ChatsPage/SessionList/ChatList/featuresIndex), firstGood (DOM-сэмплер, шаг 16 мс).
// cached-first и fresh-correct — отдельные поля. Несевшие итерации остаются в записи
// с error='timeout' — не подменяются нулями.
//
// Ограничения точки (честно): React Profiler в prod-сборке React 19 без profiling-build
// onRender не даёт (react.dev/reference/react/Profiler; facebook/react#32992) — фаза
// «React render/commit» публикуется как интервал «применение данных → первый корректный
// кадр» (в него входит и группировка; её отдельная мера — cpw2:group-*).

import { test, expect, type APIRequestContext, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { api, collectConsoleErrors, login, type Api } from './helpers';

const PROJECT_NAME = process.env.CPW2_PROJECT_NAME || 'CP2-00 Perf';
const PROJECT_ID_ENV = process.env.CPW2_PROJECT_ID || '';
const BASE_URL = (process.env.PLAYWRIGHT_BASE_URL || 'http://localhost:5000').replace(/\/+$/, '');

// ── Сэмплер состояния списка (initScript, до кода приложения) ──────────────────
// t — performance.now(), т.е. от timeOrigin страницы = от начала измеряемой навигации;
// те же часы, что у performance.mark приложения и Resource Timing.
const SAMPLER = ([expectedChat, expectedFeature, featuresMode]: [string, string, boolean]) => {
  const state = { samples: [] as any[], firstGoodT: null as number | null, loadMs: null as number | null };
  (window as any).__cpw2 = state;
  // Буфер Resource Timing по умолчанию 250 — страница тянет сотни модулей иконок и API-запросы
  // вытесняются. Расширяем буфер до съёма и держим расширенным на переполнении.
  performance.setResourceTimingBufferSize(5000);
  performance.addEventListener('resourcetimingbufferfull', () => performance.setResourceTimingBufferSize(5000));
  const tick = () => {
    const cards = Array.from(document.querySelectorAll('.cc-card-shadow'));
    const headers = Array.from(document.querySelectorAll('[data-testid="feature-group-header"]'));
    const expected = expectedChat ? cards.some((c) => (c.textContent || '').includes(expectedChat)) : false;
    let groupOk = false;
    for (const h of headers) {
      if ((h.textContent || '').includes(expectedFeature)) {
        const box = h.parentElement;
        if (box && box.querySelector('.cc-card-shadow')) { groupOk = true; break; }
      }
    }
    const good = featuresMode ? (groupOk && cards.length > 0) : expected;
    const s = {
      t: Math.round(performance.now()),
      cards: cards.length,
      groups: headers.length,
      expected, groupOk, good,
    };
    state.samples.push(s);
    if (good && state.firstGoodT === null) state.firstGoodT = s.t;
  };
  tick();
  (window as any).__cpw2Timer = setInterval(tick, 16);
  window.addEventListener('load', () => { state.loadMs = Math.round(performance.now()); });
};

type Sample = { t: number; cards: number; groups: number; expected: boolean; groupOk: boolean; good: boolean };

type Raw = {
  firstGoodT: number | null;
  loadMs: number | null;
  samples: Sample[];
  resources: Array<{ name: string; start: number; requestStart: number; responseStart: number; duration: number; encodedBodySize: number; decodedBodySize: number; transferSize: number }>;
  marks: Array<{ name: string; t: number }>;
  measures: Array<{ name: string; start: number; duration: number }>;
};

type Entry = {
  scenario: string;
  firstGoodMs: number | null;
  freshCorrectMs: number | null;
  cachedFirstMs: number | null;
  navMs: number | null;
  // true: кадр в момент firstGood прошёл DOM-контроль. Мутация «засчитывать строку до
  // DOM-контроля» (firstGood := момент применения данных) ломает именно это поле.
  atGood: boolean;
  list: { serverMs: number; ttfbMs: number; bytes: number; decodedBytes: number } | null;
  featureIndex: { serverMs: number; bytes: number; decodedBytes: number } | null;
  measures: Record<string, number | null>;
  marks: Record<string, number | null>;
  firstCommit: { actualMs: number | null };
  commitsCount: number;
  dom: { cards: number; groups: number };
  error: string | null;
};

// Ожидания точки — из данных стенда (фикстура CP2-00): конкретный чат и конкретная
// фича с привязанным чатом. Без них DOM-контроль нечем мерить.
let request: APIRequestContext;
let token: string;
let client: Api;
let projectId = '';
let expectedGlobalChat = '';
let expectedFeatureTitle = '';

function firstNamedChat(chats: Array<{ id: string; name?: string; archivedAt?: string | null }>): string {
  const c = chats.find((x) => !x.archivedAt && (x.name || '').trim().length > 0);
  return (c?.name || '').trim();
}

async function setupAuth(context: BrowserContext, featuresMode: boolean) {
  // Внешние ресурсы (шрифты Google) блокируются: при обрыве внешней сети Chromium
  // помечает весь сетевой стек как сменившийся (ERR_NETWORK_CHANGED) и рвёт ОДНОВРЕМЕННО
  // локальные модули приложения — страница остаётся без карточек (наблюдено 30.11.2026
  // на итерации 6 из 24). Шрифты не входят в измеряемую метрику (firstGood — появление
  // кликабельной карточки), поэтому их отсечение делает прогон воспроизводимым, а не
  // меняет то, что меряется.
  await context.route('**/*', (route) =>
    route.request().url().startsWith(BASE_URL) ? route.continue() : route.abort(),
  );
  const userId = JSON.parse(Buffer.from(token.split('.')[1], 'base64').toString()).sub as string;
  await context.addInitScript(([tk, uid]) => {
    localStorage.setItem('cc_token', tk as string);
    localStorage.setItem('cc_user_id', uid as string);
  }, [token, userId]);
  if (featuresMode) {
    // Режим «Фичи» — тот же пользовательский фильтр, что в UI (cc_chat_filters по проекту)
    await context.addInitScript(([pid]) => {
      localStorage.setItem('cc_chat_filters:' + pid, JSON.stringify({ groupBy: 'features' }));
    }, [projectId]);
  }
  await context.addInitScript(SAMPLER, [
    featuresMode ? '' : expectedGlobalChat,
    featuresMode ? expectedFeatureTitle : '',
    featuresMode,
  ] as [string, string, boolean]);
}

function readFirstMark(marks: Raw['marks'], name: string): number | null {
  const m = marks.filter((x) => x.name === name);
  return m.length ? m[0].t : null;
}

function readFirstMeasure(measures: Raw['measures'], name: string, afterT = -Infinity): number | null {
  const m = measures.filter((x) => x.name === name && x.start >= afterT);
  return m.length ? m[0].duration : null;
}

function findResource(resources: Raw['resources'], pathEnd: string) {
  return resources.find((r) => { try { return new URL(r.name).pathname === pathEnd; } catch { return false; } }) ?? null;
}

async function collectEntry(page: Page, scenario: string, listPath: string, featuresMode: boolean): Promise<Entry> {
  let timedOut = false;
  try {
    await page.waitForFunction(() => (window as any).__cpw2 && (window as any).__cpw2.firstGoodT !== null, undefined, { timeout: FIRST_GOOD_TIMEOUT_MS });
  } catch {
    timedOut = true;
  }
  // Дай выборке закрыться после первой корректной точки (сэмплер пишет каждые 16 мс)
  await page.waitForTimeout(300);

  const raw: Raw = await page.evaluate(() => {
    const c = (window as any).__cpw2 || { samples: [], firstGoodT: null, loadMs: null };
    return {
      firstGoodT: c.firstGoodT,
      loadMs: c.loadMs,
      samples: c.samples,
      resources: performance.getEntriesByType('resource').map((r: any) => ({
        name: r.name, start: r.startTime, requestStart: r.requestStart, responseStart: r.responseStart,
        duration: r.duration, encodedBodySize: r.encodedBodySize, decodedBodySize: r.decodedBodySize, transferSize: r.transferSize,
      })),
      marks: performance.getEntriesByType('mark').filter((m: any) => m.name.startsWith('cpw2:')).map((m: any) => ({ name: m.name, t: m.startTime })),
      measures: performance.getEntriesByType('measure').filter((m: any) => m.name.startsWith('cpw2:')).map((m: any) => ({ name: m.name, start: m.startTime, duration: m.duration })),
    };
  });

  const freshAppliedT = readFirstMark(raw.marks, 'cpw2:sessions-fresh-applied');
  const cachedAppliedT = readFirstMark(raw.marks, 'cpw2:sessions-cached-applied');
  const fidxAppliedT = readFirstMark(raw.marks, 'cpw2:fidx-fresh-applied');

  const goodSamples = raw.samples.filter((s) => s.good);
  const firstGoodMs = raw.firstGoodT;
  // fresh-correct: первая корректная точка ПОСЛЕ применения свежего ответа
  const freshCorrect = freshAppliedT === null ? null : goodSamples.find((s) => s.t >= freshAppliedT) ?? null;
  // cached-first: корректная точка, рождённая кэшем (после применения кэша, до свежего ответа)
  const cachedFirst = cachedAppliedT === null
    ? null
    : goodSamples.find((s) => s.t >= cachedAppliedT && (freshAppliedT === null || s.t < freshAppliedT)) ?? null;
  // Кадр в момент firstGood обязан быть DOM-проверенным (страж критерия c3)
  const at = raw.samples.filter((s) => s.t <= (firstGoodMs ?? -1)).at(-1);

  const listRes = findResource(raw.resources, listPath);
  const fidxRes = featuresMode ? findResource(raw.resources, '/api/tasks/features/index') : null;

  const entry: Entry = {
    scenario,
    firstGoodMs,
    freshCorrectMs: freshCorrect?.t ?? null,
    cachedFirstMs: cachedFirst?.t ?? null,
    navMs: raw.loadMs,
    atGood: at?.good === true,
    // bytes — размер на проводе (encodedBodySize, с учётом сжатия сервера); decodedBytes —
    // размер разобранного тела. Оба публикуются: «bytes» в таблицах — это провод.
    list: listRes
      ? { serverMs: Math.round(listRes.duration), ttfbMs: Math.round(listRes.responseStart - listRes.requestStart), bytes: listRes.encodedBodySize, decodedBytes: listRes.decodedBodySize }
      : null,
    featureIndex: fidxRes ? { serverMs: Math.round(fidxRes.duration), bytes: fidxRes.encodedBodySize, decodedBytes: fidxRes.decodedBodySize } : null,
    measures: {
      'cpw2:sessions-fresh': readFirstMeasure(raw.measures, 'cpw2:sessions-fresh'),
      'cpw2:fidx-fresh': featuresMode ? readFirstMeasure(raw.measures, 'cpw2:fidx-fresh') : null,
      // первая группировка ПОСЛЕ применения данных (пересчёты на hover/поллинг не в счёт)
      'cpw2:group-features': readFirstMeasure(raw.measures, 'cpw2:group-features', freshAppliedT ?? -Infinity),
      'cpw2:group-tree': readFirstMeasure(raw.measures, 'cpw2:group-tree', freshAppliedT ?? -Infinity),
    },
    marks: {
      'cpw2:sessions-cached-applied': cachedAppliedT,
      'cpw2:sessions-fresh-applied': freshAppliedT,
      'cpw2:fidx-cache-applied': readFirstMark(raw.marks, 'cpw2:fidx-cache-applied'),
      'cpw2:fidx-fresh-applied': fidxAppliedT,
    },
    // «React render/commit»: от применения данных до первого корректного кадра
    // (Profiler в prod-сборке React 19 не даёт onRender — см. шапку файла)
    firstCommit: { actualMs: firstGoodMs !== null && freshAppliedT !== null ? Math.round(firstGoodMs - freshAppliedT) : null },
    // churn: сколько раз набор карточек менялся между кадрами — proxy повторных коммитов
    commitsCount: raw.samples.reduce((n, s, i) => (i > 0 && s.cards !== raw.samples[i - 1].cards ? n + 1 : n), 0),
    dom: {
      cards: goodSamples.length ? goodSamples[0].cards : 0,
      groups: goodSamples.length ? goodSamples[0].groups : 0,
    },
    error: timedOut ? 'timeout' : null,
  };

  console.log('CPW2-REPORT-ENTRY: ' + JSON.stringify(entry));
  console.log(`CPW2 ${scenario}: firstGood=${entry.firstGoodMs}ms cachedFirst=${entry.cachedFirstMs}ms freshCorrect=${entry.freshCorrectMs}ms ` +
    `list=${entry.list ? entry.list.serverMs + 'ms/' + entry.list.bytes + 'B' : '—'} fidx=${entry.featureIndex ? entry.featureIndex.serverMs + 'ms' : '—'} ` +
    `sessionsFresh=${entry.measures['cpw2:sessions-fresh']}ms group=${entry.measures['cpw2:group-features'] ?? entry.measures['cpw2:group-tree']}ms`);
  return entry;
}

function expectClean(errors: string[]) {
  expect(errors.filter((e) => !/Failed to load resource/.test(e)), 'ошибок консоли нет (кроме 404 статики/шума стенда)').toEqual([]);
}

// Общие утверждения по записи: метрика — DOM-проверенная, данные — с конца навигации.
function assertEntry(entry: Entry, featuresMode: boolean) {
  expect(entry.error, 'итерация завершилась: первая корректная строка дождана').toBeNull();
  expect(entry.firstGoodMs, 'firstGood измерен').not.toBeNull();
  expect(entry.firstGoodMs!, 'firstGood положительный').toBeGreaterThan(0);
  expect(entry.atGood, 'момент firstGood — кадр, прошедший DOM-контроль (не skeleton и не кадр без контроля)').toBe(true);

  expect(entry.list, 'запрос списка попал в Resource Timing measured-навигации').not.toBeNull();
  expect(entry.measures['cpw2:sessions-fresh'], 'мера приложения списка есть').not.toBeNull();
  if (featuresMode) {
    expect(entry.featureIndex, 'запрос индекса фич попал в Resource Timing').not.toBeNull();
    expect(entry.measures['cpw2:fidx-fresh'], 'мера приложения индекса фич есть').not.toBeNull();
    expect(entry.measures['cpw2:group-features'], 'мера группировки по фичам есть').not.toBeNull();
    expect(entry.dom.groups, 'первая корректная точка — с группой фич').toBeGreaterThan(0);
  } else {
    expect(entry.measures['cpw2:group-tree'], 'мера сборки дерева списка есть').not.toBeNull();
  }
}

// Повторы: CPW2_UI_REPEATS=N (по умолчанию 1). Каждый повтор — новый browser context
// внутри одного теста: --repeat-each перечитывал бы файл-сетап на каждый повтор, а
// /api/auth/login ограничен 10 запросами на окно (Program.cs, политика «auth-login») —
// 30 повторов упирались бы в 429. Сетап (логин + ожидания) — один раз на worker.
const REPEATS = Math.max(1, Number(process.env.CPW2_UI_REPEATS || 1));

// Таймаут ожидания первого корректного кадра: 45 с — на загруженной машине
// (соседние сессии) часть итераций упиралась в него и роняла прогон на 14-й
// итерации, теряя n. Метрика от таймаута не зависит: firstGood — момент
// появления кадра, а не предел ожидания; увеличение снимает ЛОЖНЫЕ таймауты,
// не меняя ни того, что меряется, ни отсечки по времени.
const FIRST_GOOD_TIMEOUT_MS = Number(process.env.CPW2_FIRST_GOOD_TIMEOUT_MS || 120_000);

test.describe.configure({ mode: 'serial' });

test.beforeAll(async ({ playwright }) => {
  request = await playwright.request.newContext({ baseURL: process.env.PLAYWRIGHT_BASE_URL || 'http://localhost:5000' });
  token = await login(request);
  client = api(request, token);

  const projects = await client.get<Array<{ id: string; name: string }>>('/api/projects');
  const p = PROJECT_ID_ENV ? projects.find((x) => x.id === PROJECT_ID_ENV) : projects.find((x) => x.name === PROJECT_NAME);
  expect(p, `проект фикстуры «${PROJECT_NAME}» на стенде (засев scripts/perf/fixture-seed.py)`).toBeTruthy();
  projectId = p!.id;

  const globalChats = await client.get<Array<{ id: string; name?: string; archivedAt?: string | null }>>('/api/chats');
  expectedGlobalChat = firstNamedChat(globalChats);
  expect(expectedGlobalChat, 'в глобальном списке есть именованный чат фикстуры').not.toBe('');

  const index = await client.get<{ features: Array<{ featureId: string; title: string; keySessionId?: string | null }>; chats: Record<string, Array<{ featureId: string }>> }>(
    `/api/tasks/features/index?projectId=${projectId}`);
  const linked = index.features.find((f) => Object.values(index.chats || {}).some((links) => links.some((l) => l.featureId === f.featureId)));
  expect(linked, 'в датасете есть фича с привязанным чатом (§6.4: «несколько связей чат×фича»)').toBeTruthy();
  expectedFeatureTitle = linked!.title;
  console.log(`CPW2 fixed: project=${projectId} expectedChat=${expectedGlobalChat} expectedFeature=${expectedFeatureTitle}`);
});

test.afterAll(async () => {
  await request?.dispose();
});

// Одна итерация сценария: новый context (холодный клиент) → навигация → замер.
// warmup=true: сначала полное успешное открытие в этом же context (оно и греет кэши),
// затем reload — это и есть «повторный вход в том же контексте».
async function runIteration(browser: Browser, scenario: string, url: string, listPath: string, featuresMode: boolean, warmup: boolean) {
  const context = await browser.newContext();
  const page = await context.newPage();
  try {
    const errors = collectConsoleErrors(page);
    await setupAuth(context, featuresMode);
    await page.goto(url);
    if (warmup) {
      await page.waitForFunction(() => (window as any).__cpw2?.firstGoodT !== null, undefined, { timeout: FIRST_GOOD_TIMEOUT_MS });
      // Дать дописать passive-кэш (idbSet идёт в фоне за ответом)
      await page.waitForTimeout(1500);
      await page.reload();
    }
    const entry = await collectEntry(page, scenario, listPath, featuresMode);
    assertEntry(entry, featuresMode);
    if (!warmup) {
      expect(entry.firstCommit.actualMs!, 'от применения данных до первого кадра есть интервал').toBeGreaterThan(0);
    }
    expectClean(errors);
  } finally {
    await context.close();
  }
}

// ── С1: обычный режим, холодный клиент — глобальный список чатов ────────────────
test('С1 обычный холодный: глобальный список чатов', async ({ browser }) => {
  test.setTimeout(REPEATS * 40_000 + 60_000);
  for (let i = 0; i < REPEATS; i++) await runIteration(browser, 'normal-cold', '/#/chats', '/api/chats', false, false);
});

// ── С2: обычный режим, повторный вход — тот же context, reload ─────────────────
test('С2 обычный повторный: глобальный список чатов (тот же context)', async ({ browser }) => {
  test.setTimeout(REPEATS * 40_000 + 60_000);
  for (let i = 0; i < REPEATS; i++) await runIteration(browser, 'normal-repeat', '/#/chats', '/api/chats', false, true);
});

// ── С3: «Фичи», холодный клиент — список проекта ───────────────────────────────
test('С3 фичи холодный: список проекта (режим «Фичи»)', async ({ browser }) => {
  test.setTimeout(REPEATS * 40_000 + 60_000);
  for (let i = 0; i < REPEATS; i++) await runIteration(browser, 'features-cold', `/#/project/${projectId}`, `/api/projects/${projectId}/sessions`, true, false);
});

// ── С4: «Фичи», повторный вход — тот же context, reload ────────────────────────
test('С4 фичи повторный: список проекта (тот же context)', async ({ browser }) => {
  test.setTimeout(REPEATS * 40_000 + 60_000);
  for (let i = 0; i < REPEATS; i++) await runIteration(browser, 'features-repeat', `/#/project/${projectId}`, `/api/projects/${projectId}/sessions`, true, true);
});
