import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { api, collectConsoleErrors, login, seed, type Api } from './helpers';

// Вера · повторный замер мобильной шапки (задача cac5e597 · фича «Правки чата и страницы фичи»).
// После исправления дефекта 66daa380 (коммиты 47fb1d7e3 + 42b97a111) и принятого дельта-ревью 740c2b89.
// Продуктовый срез 42b97a111. Это копия спеки первой приёмки (коммит 5b5d1f860), сокращённая до
// области c2 и расширенная повторными замерами c1/c2 этой задачи:
//   c1 — 360: исходное репро с видимым Ctx: чат фичи 56 px тулбар + 2 px кромка = 58 px; обычный
//        чат — одна строка, Ctx не меняет высоты; на 390 повтор с длинным именем; на 1280 без
//        регрессии десктопа; измерены реальные непустые элементы;
//   c2 — на 360 и 390 Ctx читается, не перекрыта, клик и клавиатурный фокус открывают существующий
//        поповер; соседние действия доступны; подзаголовок один; «Стена» (реальная компактная ветка
//        601–999 px, без бейджей): нет пустого элемента и лишнего зазора; обычный чат во время хода.
//
// Живой ход — через подставной движок audit-mock-engine.mjs (:18111) и провайдера «qa-mock»
// (конфиг стенда backend/ClaudeHomeServer/appsettings.Local.json). Настоящие модели и медиа не трогаем.
// Модель чата — qa-mock-model.

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '../../..');
const OUT = path.join(REPO, '.cc-attachments/qa-chat-header-recheck');
const PREFIX = 'qa-cf-c-';
const MOCK_MODEL = 'qa-mock-model';

const DESKTOP = { width: 1280, height: 900 };
const MOBILE390 = { width: 390, height: 844 };
const MOBILE360 = { width: 360, height: 780 };
// «Стена» живёт при w > MOBILE_MAX (WallPage.tsx:75); её реальная compact-ветка шапки —
// узкий планшет 601–999 px (isTablet, ChatHeaderBar.tsx:1406). Меряем середину полосы.
const WALL = { width: 700, height: 844 };

let request: APIRequestContext;
let token: string;
let client: Api;
let seeded: ReturnType<typeof seed>;
let projectId: string;
let chatId: string;
let featureId: string;
let featureTitle: string;
let featureChatId: string;

// Протокол замеров: каждое измерение пишется здесь и в afterAll уходит в OUT/measurements.json —
// «цифры в .cc-attachments» без ручного переписывания из консоли.
const measurements: Record<string, unknown> = {};
const record = (key: string, value: unknown) => { measurements[key] = value; console.log(key, JSON.stringify(value)); };

test.describe.configure({ mode: 'serial' });

test.beforeAll(async ({ playwright, baseURL }) => {
  request = await playwright.request.newContext({ baseURL });
  token = await login(request);
  client = api(request, token);
  seeded = seed(client);
  mkdirSync(OUT, { recursive: true });

  const stamp = Date.now();
  const rootPath = `/tmp/${PREFIX}p-${stamp}`;
  const project = await seeded.project(`${PREFIX}p-${stamp}`, rootPath);
  projectId = project.id;

  // чат на подставной модели — для живого хода
  const chat = await client.post<{ id: string }>(`/api/projects/${projectId}/sessions`, {
    name: `${PREFIX}чат`, model: MOCK_MODEL,
  });
  chatId = chat.id;

  // фича с живым шагом — для чата фичи (подзаголовок, счёт, срок).
  // Задачи создаём через /api/projects/{id}/tasks: POST /api/tasks projectId ИГНОРИРУЕТ
  // (задача остаётся личной), и такая задача не привязывается к фиче по проекту.
  const epic = await client.post<{ id: string; title: string }>(`/api/projects/${projectId}/tasks`, {
    title: `${PREFIX}фича для чата — длинное название, которое обязано обрезаться первым`,
    role: 'feature',
  });
  featureId = epic.id; featureTitle = epic.title;
  const step = await client.post<{ id: string }>(`/api/projects/${projectId}/tasks`, {
    title: `${PREFIX}шаг фичи`, role: 'step', featureId, stepRef: 'S1', assignee: 'claude',
  });
  // маршрут фичи подтверждаем — без него запуск исполнителя отказывает 400
  await client.post(`/api/tasks/${featureId}/workflow/confirm`, { templateId: 'builtin-full-cycle' });
  // исполнитель шага создаёт СЕССИЮ с TaskId = задача — это вид связи «executor»:
  // чат принадлежит фиче, и в шапке рисуется строка-подзаголовок (Ш10).
  const started = await client.post<{ linkedSessionId?: string; status?: string }>(
    `/api/tasks/${step.id}/execute`, {});
  console.log('исполнитель шага:', JSON.stringify({ status: started?.status, linkedSessionId: started?.linkedSessionId }).slice(0, 200));
  featureChatId = started?.linkedSessionId ?? '';
  // История чата фичи нужна, чтобы пилюля Ctx в нём реально рендерилась (hasContextInfo,
  // ChatHeaderBar.tsx:502). Её даёт настоящий ход исполнителя — как в первой приёмке.
  // Модель чата на ходу менять нельзя (400 «Идёт ответ ассистента»), поэтому не меняем.
  await client.put(`/api/tasks/features/${featureId}/note`, {
    text: 'Голос фичи для повторного замера шапки',
    featureEstimate: { remaining: ['шаг 1'], etaMinutes: 90, why: 'оценка' },
  });
});

test.afterAll(async () => {
  try { writeFileSync(path.join(OUT, 'measurements.json'), JSON.stringify(measurements, null, 2)); } catch { /* протокол — не критерий */ }
  await seeded?.cleanup();
  await request?.dispose();
});

async function openChat(page: Page, vp: { width: number; height: number }, id = chatId) {
  await page.setViewportSize(vp);
  await page.addInitScript(t => localStorage.setItem('cc_token', t as string), token);
  await page.goto(`/#/project/${projectId}/chat/${id}`);
  await page.waitForTimeout(2500);
  await dismissToasts(page);
}

// Системные тосты (на стенде — «Доступна новая версия claude CLI») висят над шапкой
// и закрывают кнопки: для замера геометрии их надо закрыть (то же в спеке QA-5).
async function dismissToasts(page: Page) {
  for (let i = 0; i < 5; i++) {
    const close = page.locator('[data-testid="toast"] button[title="Закрыть"]').first();
    if (!(await close.count())) return;
    try { await close.click({ timeout: 2000 }); } catch { return; }
    await page.waitForTimeout(400);
  }
}

const appErrors = (errors: string[]) => errors.filter(e => !/net::ERR_|Failed to load resource/.test(e));

// Замер шапки: тулбар (min-height 56 = TB.heightMobile на компакте / 52 = TB.heightDesktop)
// + кромка фичи (edge 2 px). Ожидание по критерию — 58 px на компакте; факт — этот замер.
// В правом кластере (marginLeft:auto) считаются РЕАЛЬНЫЕ элементы: их боксы, пустые flex-обёртки
// с nonzero gap (дефект «фантомных 8px» в «Стене») и доступность Ctx (elementFromPoint по центру).
async function measureHeader(page: Page, minHeight = '56px', panelIndex = 0) {
  return page.evaluate(([mh, idx]: [string, number]) => {
    const panels = document.querySelectorAll('[data-testid="chat-panel"]');
    const panel = panels[idx] as HTMLElement | undefined;
    if (!panel) return null;
    const findTb = (el: Element): HTMLElement | null => {
      if (getComputedStyle(el).minHeight === mh) return el as HTMLElement;
      for (const c of Array.from(el.children)) {
        const hit = findTb(c);
        if (hit) return hit;
      }
      return null;
    };
    const tb = findTb(panel);
    if (!tb) return null;
    const box = (el: Element) => {
      const r = el.getBoundingClientRect();
      return { x: Math.round(r.x * 10) / 10, y: Math.round(r.y * 10) / 10, w: Math.round(r.width * 10) / 10, h: Math.round(r.height * 10) / 10 };
    };
    const tbBox = box(tb);
    const edge = document.querySelector('[data-testid="chat-feature-edge"]') as HTMLElement | null;
    // Кластер — по INLINE-стилю: вычисленный marginLeft:'auto' в flexbox отдаёт
    // использованное значение в px, на него не опознать
    const findCl = (el: Element): HTMLElement | null => {
      // правый кластер: margin-left:auto + display:flex, без maxWidth (у обёртки
      // островной шапки margin:0 auto — тот же longhand, это не кластер)
      if (el instanceof HTMLElement && el.style.marginLeft === 'auto' && el.style.display === 'flex' && !el.style.maxWidth) return el;
      for (const c of Array.from(el.children)) {
        const hit = findCl(c);
        if (hit) return hit;
      }
      return null;
    };
    const cluster = findCl(tb);
    const clusterInfo = cluster ? {
      box: box(cluster),
      gap: parseFloat(getComputedStyle(cluster).gap || '0'),
      kids: Array.from(cluster.children).map(c => {
        const s = getComputedStyle(c);
        return {
          ...box(c),
          gap: parseFloat(s.gap || '0'),
          emptyFlex: s.display === 'flex' && c.childElementCount === 0,
          text: (c.textContent ?? '').trim().slice(0, 40),
        };
      }),
    } : null;
    const pill = Array.from(document.querySelectorAll('button'))
      .find(b => (b.getAttribute('aria-label') ?? '').includes('— нажмите для деталей')) as HTMLButtonElement | undefined;
    const ctx = pill ? (() => {
      const b = box(pill);
      const at = document.elementFromPoint(b.x + b.w / 2, b.y + b.h / 2);
      return {
        ...b,
        aria: pill.getAttribute('aria-label') ?? '',
        text: (pill.textContent ?? '').trim(),
        reachable: at !== null && (at === pill || pill.contains(at)),
      };
    })() : null;
    return {
      panelCount: panels.length,
      toolbarHeight: tbBox.h,
      toolbarMinHeight: getComputedStyle(tb).minHeight,
      flexWrap: getComputedStyle(tb).flexWrap,
      edgeHeight: edge ? box(edge).h : null,
      total: edge ? Math.round((tbBox.h + box(edge).h) * 10) / 10 : tbBox.h,
      rows: Array.from(tb.children).map(c => ({ ...box(c), text: (c.textContent ?? '').trim().slice(0, 30) })),
      cluster: clusterInfo,
      ctx,
    };
  }, [minHeight, panelIndex] as [string, number]);
}

type HeaderMeasure = NonNullable<Awaited<ReturnType<typeof measureHeader>>>;

// Одна ли это строка: вертикальные середины всех детей тулбара совпадают (align-items:center
// при разной высоте элементов даёт разные верхние края — по ним строку не определить;
// при переносе кластера на вторую строку середины разъезжаются сильнее всего).
function isSingleRow(head: HeaderMeasure): boolean {
  const cs = head.rows.map(r => r.y + r.h / 2);
  return cs.length > 0 && Math.max(...cs) - Math.min(...cs) <= 3;
}

// Открыть поповер кольцевой пилюли Ctx: кликом или с клавиатурного фокуса (Enter по кнопке).
// Поповер — элемент-ребёнок обёртки пилюли с zIndex 41 (BadgeShell, ChatHeaderBar.tsx:227-256).
async function openCtxPopover(page: Page, viaKeyboard = false) {
  const pill = page.getByRole('button', { name: /— нажмите для деталей/ }).first();
  await pill.waitFor({ state: 'visible', timeout: 30_000 });
  const pillBox = await pill.boundingBox();
  if (viaKeyboard) {
    await pill.focus();
    await page.keyboard.press('Enter');
  } else {
    await pill.click();
  }
  await page.waitForTimeout(700);
  const pop = await page.evaluate(() => {
    // поповер — любой слой с zIndex 41 (BadgeShell); кнопка обёрнута Tooltip,
    // искать «по parentElement» нельзя — поднимемся не до того узла
    const cands = Array.from(document.querySelectorAll('div')).filter(c => {
      const s = getComputedStyle(c);
      return (s.position === 'fixed' || s.position === 'absolute') && parseInt(s.zIndex || '0') === 41;
    });
    if (!cands.length) return null;
    const cand = cands.find(c => /Контекст/.test(c.textContent ?? '')) ?? cands[0];
    const r = cand.getBoundingClientRect();
    const text = cand.textContent ?? '';
    return {
      x: Math.round(r.x * 10) / 10, y: Math.round(r.y * 10) / 10,
      w: Math.round(r.width * 10) / 10, h: Math.round(r.height * 10) / 10,
      hasContextRow: /Контекст/.test(text),
      snippet: text.slice(0, 120),
    };
  });
  // закрыть (клик по оверлею) — чтобы поповер не мешал следующим замерам в этом же тесте
  await page.mouse.click(5, 300);
  await page.waitForTimeout(300);
  return { pillBox, pop };
}

// Соседние действия ряда: кнопки кластера (кроме Ctx) с их доступностью по elementFromPoint.
async function clusterActions(page: Page) {
  return page.evaluate(() => {
    const btn = Array.from(document.querySelectorAll('button'))
      .find(b => (b.getAttribute('aria-label') ?? '').includes('— нажмите для деталей'));
    const findCl = (el: Element): HTMLElement | null => {
      // правый кластер: margin-left:auto + display:flex, без maxWidth (у обёртки
      // островной шапки margin:0 auto — тот же longhand, это не кластер)
      if (el instanceof HTMLElement && el.style.marginLeft === 'auto' && el.style.display === 'flex' && !el.style.maxWidth) return el;
      for (const c of Array.from(el.children)) {
        const hit = findCl(c);
        if (hit) return hit;
      }
      return null;
    };
    let cluster: HTMLElement | null = null;
    if (btn) {
      // от пилюли — вверх до кластера (обёртка BadgeShell → контейник бейджей → кластер)
      let n: HTMLElement | null = btn;
      for (let i = 0; i < 6 && n; i++) {
        if (n.style.marginLeft === 'auto') { cluster = n; break; }
        n = n.parentElement;
      }
    }
    if (!cluster) cluster = findCl(document.querySelector('[data-testid="chat-panel"]') ?? document.body);
    if (!cluster) return null;
    return Array.from(cluster.querySelectorAll('button')).map(b => {
      const aria = b.getAttribute('aria-label') ?? '';
      if (aria.includes('— нажмите для деталей')) return null; // сама Ctx — вне этого списка
      const r = b.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) return null;
      const at = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
      const cover = (at && !(at === b || b.contains(at)))
        ? `${at.tagName.toLowerCase()}${at.getAttribute('data-testid') ? `[${at.getAttribute('data-testid')}]` : ''}${at.getAttribute('aria-label') ? `{${at.getAttribute('aria-label')}}` : ''}`
        : null;
      return {
        name: (aria || b.getAttribute('title') || (b.textContent ?? '')).trim().slice(0, 40),
        x: Math.round(r.x * 10) / 10, y: Math.round(r.y * 10) / 10,
        w: Math.round(r.width * 10) / 10, h: Math.round(r.height * 10) / 10,
        reachable: at !== null && (at === b || b.contains(at)),
        cover,
      };
    }).filter(Boolean);
  });
}

// Живой ход в этом чате через мок-движок: текст в композер → отправка кнопкой (на мобиле
// Enter переносит строку, отправка только кнопкой — Composer.tsx:1544; кнопка одна на все
// ширины). Возвращает true, если ход прошёл до конца (индикатор исчез).
async function runMockTurn(page: Page): Promise<boolean> {
  const composer = page.locator('textarea').first();
  await composer.waitFor({ state: 'visible', timeout: 60_000 });
  await composer.fill('Повторный замер: служебный ход приёмки');
  await page.locator('[data-composer-send]').click();
  const status = page.locator('[data-testid="chat-turn-status"]');
  try {
    await status.waitFor({ state: 'visible', timeout: 60_000 });
    await status.waitFor({ state: 'detached', timeout: 120_000 });
    return true;
  } catch { return false; }
}

// Живой ход: старт → индикатор в шапке → окончание (критерий c2 первой приёмки, без изменений).
test('живой ход: старт → индикатор в шапке → окончание', async ({ page }) => {
  const errors = collectConsoleErrors(page);
  await openChat(page, DESKTOP);

  const composer = page.locator('textarea').first();
  await composer.waitFor({ state: 'visible', timeout: 60_000 });
  await composer.fill('Проверка живого хода на подставном движке');
  await composer.press('Enter');
  console.log('сообщение отправлено, ждём индикатор хода…');

  // индикатор хода в шапке: «идёт · N с · M действий»
  const status = page.locator('[data-testid="chat-turn-status"]');
  await status.waitFor({ state: 'visible', timeout: 60_000 });
  const statusText = (await status.innerText()).trim();
  console.log('индикатор хода:', JSON.stringify(statusText));
  expect(statusText, 'индикатор хода показывает «идёт» и секунды').toMatch(/идёт · \d+ с/);
  expect(statusText, 'индикатор хода считает действия').toMatch(/\d+ (действие|действия|действий)/);

  await page.screenshot({ path: path.join(OUT, '10-chat-turn-running-1280.png') });

  // кнопка «Стоп» во время хода (вместо «Отправить»)
  const stop = page.getByRole('button', { name: 'Остановить' });
  const stopCount = await stop.count();
  console.log('кнопка «Стоп» во время хода:', stopCount);
  expect(stopCount, 'во время хода в композере есть кнопка «Стоп»').toBe(1);
  const stopBox = await stop.first().boundingBox();
  if (stopBox) console.log('размер кнопки «Стоп» (px):', Math.round(stopBox.width * 10) / 10, '×', Math.round(stopBox.height * 10) / 10);

  // окончание хода: индикатор исчезает, в ленте есть итог
  await status.waitFor({ state: 'detached', timeout: 120_000 });
  console.log('индикатор хода исчез — ход завершён');
  const feed = page.locator('[data-testid="chat-feed"]');
  expect(await feed.count(), 'лента одна').toBe(1);
  const feedText = await feed.innerText();
  expect(feedText, 'в ленте есть ответ агента').toContain('Готово');

  await page.screenshot({ path: path.join(OUT, '11-chat-turn-finished-1280.png') });
  expect(appErrors(errors), 'в консоли нет ошибок приложения').toEqual([]);
});

// c1: обычный чат на 360 с видимой Ctx — одна строка, высоты не растёт (дефект был 97 px).
test('360: обычный чат — одна строка при видимом Ctx, высота не растёт', async ({ page }) => {
  const errors = collectConsoleErrors(page);
  await openChat(page, MOBILE360, chatId);
  // после живого хода estimate есть; если почему-то нет — догреваем свой ход на мок-движке
  const pill = page.getByRole('button', { name: /— нажмите для деталей/ }).first();
  try { await pill.waitFor({ state: 'visible', timeout: 15_000 }); } catch {
    console.log('Ctx в обычном чате нет — служебный ход для истории…');
    expect(await runMockTurn(page), 'служебный ход прошёл').toBe(true);
  }
  const head = await measureHeader(page);
  record('360-обычный-чат', head);
  expect(head, 'шапка найдена').not.toBeNull();
  expect(head!.ctx, 'пилюля Ctx в шапке').not.toBeNull();
  expect(head!.toolbarMinHeight, 'тулбар — min-height 56 px (TB.heightMobile)').toBe('56px');
  expect(head!.flexWrap, 'тулбар компакта — без переноса').toBe('nowrap');
  expect(isSingleRow(head!), 'дети тулбара в одной строке').toBe(true);
  expect(head!.edgeHeight, 'в обычном чате кромки фичи нет').toBeNull();
  // Ctx не меняет высоту: тулбар остаётся на min-height (±1px линии к ленте), не 97 px как в дефекте
  expect(head!.total, 'высота шапки не выросла из-за Ctx (было 97 px в дефекте)').toBeLessThanOrEqual(57);
  expect(head!.ctx!.w, 'Ctx — реальный непустой элемент').toBeGreaterThan(20);
  expect(head!.ctx!.reachable, 'Ctx доступна клику (не перекрыта)').toBe(true);

  await page.screenshot({ path: path.join(OUT, '12-chat-mobile-360.png') });
  expect(appErrors(errors), 'в консоли нет ошибок приложения').toEqual([]);
});

// c1: чат фичи на 360 — структура шапки и один подзаголовок (как в первой приёмке).
test('360: чат фичи — структура шапки и один подзаголовок', async ({ page }) => {
  const errors = collectConsoleErrors(page);
  expect(featureChatId, 'чат фичи создан исполнителем шага').toBeTruthy();
  await openChat(page, MOBILE360, featureChatId);

  const head = await measureHeader(page);
  record('360-чат-фичи-структура', head);
  expect(head, 'шапка найдена').not.toBeNull();
  expect(head!.toolbarMinHeight, 'тулбар — min-height 56 px (TB.heightMobile)').toBe('56px');
  expect(head!.edgeHeight, 'кромка фичи — 2 px').toBe(2);

  // «без двойного подзаголовка»: строка-подзаголовок фичи ровно одна
  const subtitles = page.locator('[data-testid="feature-chat-subtitle"]');
  const subCount = await subtitles.count();
  console.log('подзаголовков фичи у чата фичи на 360:', subCount);
  expect(subCount, 'подзаголовок фичи — один (не дубль)').toBe(1);

  await page.screenshot({ path: path.join(OUT, '12b-chat-feature-mobile-360.png') });
  expect(appErrors(errors), 'в консоли нет ошибок приложения').toEqual([]);
});

// c1 (он же c2 первой приёмки): высота мобильной шапки чата фичи с кромкой — ровно 58 px.
// Ожидаемое закреплено критерием; в первой приёмке факт был 98 px (дефект 66daa380).
test('360: высота шапки 58 px с кромкой (критерий c2)', async ({ page }) => {
  const errors = collectConsoleErrors(page);
  await openChat(page, MOBILE360, featureChatId);
  // Ctx в фикстуре обязательна: историю даёт настоящий ход исполнителя. Если живой CLI стенда
  // не жив (на тестовом стенде OAuth CLI просрочен), ход исполнителя заканчивается ошибкой
  // без contextTokens — оценки контекста нет. Тогда переводим модель чата фичи на мок-движок
  // (это можно только когда живого хода нет — отсюда повтор) и догреваем служебный ход.
  const pill = page.getByRole('button', { name: /— нажмите для деталей/ }).first();
  try { await pill.waitFor({ state: 'visible', timeout: 40_000 }); } catch {
    console.log('Ctx в чате фичи нет — переводим модель на qa-mock и служебный ход для истории…');
    let modelSwitched = false;
    for (let i = 0; i < 12 && !modelSwitched; i++) {
      try {
        await client.put(`/api/projects/${projectId}/sessions/${featureChatId}`, { model: MOCK_MODEL });
        modelSwitched = true;
      } catch { await new Promise(r => setTimeout(r, 5_000)); }
    }
    expect(modelSwitched, 'модель чата фичи переведена на мок-движок').toBe(true);
    // служебный ход — через REST-канал (SessionMessagesController.cs:148): wait=turn
    // ждёт окончания хода; композер исполнительского чата для этого не надёжен
    const sent = await request.post(`/api/sessions/${featureChatId}/messages`, {
      headers: { Authorization: `Bearer ${token}` },
      data: { text: 'Служебный ход: служебный ход приёмки', wait: 'turn', timeoutSec: 120 },
    });
    console.log('служебный ход:', sent.status(), (await sent.text()).slice(0, 160));
    expect(sent.ok(), 'служебный ход принят и завершён').toBeTruthy();
    await page.reload();
    await page.waitForTimeout(3_000);
    await pill.waitFor({ state: 'visible', timeout: 30_000 });
  }
  const head = await measureHeader(page);
  record('360-шапка-58px', head);
  expect(head, 'шапка найдена').not.toBeNull();
  expect(head!.ctx, 'замер с видимой Ctx (условие репро)').not.toBeNull();
  expect(isSingleRow(head!), 'дети тулбара в одной строке').toBe(true);
  expect(head!.toolbarHeight, 'тулбар — 56 px').toBe(56);
  expect(head!.total, 'высота мобильной шапки с кромкой — 58 px').toBe(58);

  await page.screenshot({ path: path.join(OUT, '12c-chat-feature-360-ctx.png') });
  expect(appErrors(errors), 'в консоли нет ошибок приложения').toEqual([]);
});

// c1: на 390 повторить с длинным именем — те же 58 px, одна строка, Ctx видима.
test('390: чат фичи с длинным именем — те же 58 px', async ({ page }) => {
  const errors = collectConsoleErrors(page);
  await openChat(page, MOBILE390, featureChatId);
  const head = await measureHeader(page);
  record('390-шапка-58px', head);
  expect(head, 'шапка найдена').not.toBeNull();
  expect(head!.ctx, 'Ctx видима и на 390').not.toBeNull();
  expect(isSingleRow(head!), 'дети тулбара в одной строке').toBe(true);
  expect(head!.toolbarHeight, 'тулбар — 56 px').toBe(56);
  expect(head!.total, 'высота с кромкой — 58 px').toBe(58);
  const subCount = await page.locator('[data-testid="feature-chat-subtitle"]').count();
  expect(subCount, 'подзаголовок фичи — один').toBe(1);

  await page.screenshot({ path: path.join(OUT, '13-chat-feature-390.png') });
  expect(appErrors(errors), 'в консоли нет ошибок приложения').toEqual([]);
});

// c2: на 360 и 390 Ctx читается, не перекрыта, клик и клавиатурный фокус открывают существующий
// поповер (с строкой «Контекст»); соседние действия ряда доступны; подзаголовок один.
test('360 и 390: Ctx читается, не перекрыта, клик и клавиатура открывают поповер', async ({ page }) => {
  const errors = collectConsoleErrors(page);
  const results: Record<string, unknown> = {};
  for (const vp of [MOBILE360, MOBILE390]) {
    const tag = `ctx-${vp.width}`;
    await openChat(page, vp, featureChatId);
    const head = await measureHeader(page);
    expect(head, 'шапка найдена').not.toBeNull();
    expect(head!.ctx, `Ctx в шапке на ${vp.width}`).not.toBeNull();
    expect(head!.ctx!.text.length, `текст Ctx на ${vp.width} непустой`).toBeGreaterThan(0);
    expect(head!.ctx!.reachable, `Ctx не перекрыта на ${vp.width}`).toBe(true);

    // клик мышью → поповер с строкой «Контекст»
    const byClick = await openCtxPopover(page, false);
    expect(byClick.pop, `поповер открылся кликом на ${vp.width}`).not.toBeNull();
    expect(byClick.pop!.hasContextRow, `в поповере на ${vp.width} есть строка «Контекст»`).toBe(true);
    expect(byClick.pop!.w, `поповер на экране (${vp.width})`).toBeGreaterThan(100);
    expect(byClick.pop!.x, `левый край поповера не за экраном`).toBeGreaterThanOrEqual(0);
    expect(byClick.pop!.x + byClick.pop!.w, `правый край поповера не за экраном`).toBeLessThanOrEqual(vp.width);

    // клавиатурный фокус + Enter → тот же поповер
    const byKey = await openCtxPopover(page, true);
    expect(byKey.pop, `поповер открылся с клавиатуры на ${vp.width}`).not.toBeNull();
    expect(byKey.pop!.hasContextRow, `поповер с клавиатуры — существующий (со строкой «Контекст»)`).toBe(true);

    // соседние действия доступны
    const actions = await clusterActions(page);
    expect(actions, 'ряд действий найден').not.toBeNull();
    expect(actions!.length, `соседние действия на ${vp.width} есть`).toBeGreaterThan(0);
    const unreachable = actions!.filter(a => !a!.reachable);
    expect(unreachable, `перекрытых действий на ${vp.width} нет: ${JSON.stringify(unreachable)}`).toHaveLength(0);
    const subCount = await page.locator('[data-testid="feature-chat-subtitle"]').count();
    expect(subCount, 'подзаголовок один').toBe(1);

    results[tag] = { ctx: head!.ctx, popoverClick: byClick.pop, popoverKey: byKey.pop, actions };
    await page.screenshot({ path: path.join(OUT, `14-ctx-popover-${vp.width}.png`) });
  }
  record('ctx-360-390', results);
  expect(appErrors(errors), 'в консоли нет ошибок приложения').toEqual([]);
});

// c2: «Стена» — реальная compact-ветка (700 px: w > MOBILE_MAX, isTablet → isCompact;
// в «Стене» бейджей нет вовсе — costBadges=null, ChatHeaderBar.tsx:1879). Нет пустого
// flex-элемента с зазором перед действиями и лишнего зазора; действия доступны.
test('Стена 700: компактная ветка без бейджей — нет пустого элемента и лишнего зазора', async ({ page }) => {
  const errors = collectConsoleErrors(page);
  // состав стены — PUT /api/me/wall {chatIds} (полная замена состава, MyWallController.cs:39)
  await client.put('/api/me/wall', { chatIds: [chatId] });
  await page.setViewportSize(WALL);
  await page.addInitScript(t => localStorage.setItem('cc_token', t as string), token);
  await page.goto('/#/wall');
  const panel = page.locator('[data-testid="chat-panel"]').first();
  await panel.waitFor({ state: 'visible', timeout: 30_000 });
  await page.waitForTimeout(3000);
  await dismissToasts(page); // системный тост иначе перекрывает «Ещё действия» в шапке

  const head = await measureHeader(page);
  record('стена-700', head);
  expect(head, 'шапка колонки найдена').not.toBeNull();
  expect(head!.panelCount, 'колонка с чатом одна').toBe(1);
  expect(head!.flexWrap, 'тулбар компакта — без переноса').toBe('nowrap');
  expect(isSingleRow(head!), 'дети тулбара в одной строке').toBe(true);
  expect(head!.cluster, 'правый кластер на месте').not.toBeNull();
  expect(head!.ctx, 'в «Стене» бейджей нет — Ctx отсутствует').toBeNull();
  // пустой flex-элемент с nonzero gap (тот самый «фантомный» контейник) — нет ни в кластере…
  const emptyGap = head!.cluster!.kids.filter(k => k.emptyFlex && k.gap > 0);
  expect(emptyGap, `пустых flex-элементов с зазором в кластере нет: ${JSON.stringify(emptyGap)}`).toHaveLength(0);
  const ownEmpty = head!.cluster!.kids.filter(k => k.w === 0 || k.h === 0);
  expect(ownEmpty, `пустых (нулевой ширины) элементов в кластере нет: ${JSON.stringify(ownEmpty)}`).toHaveLength(0);
  // …и в самом кластере-обёртке: его gap не стоит на пустом месте — в кластере есть действия
  expect(head!.cluster!.kids.length, 'в кластере есть реальные элементы').toBeGreaterThan(0);
  // лишнего зазора нет: соседние элементы кластера стоят вплотную к своему gap (≤ gap + 1 px)
  const kids = [...head!.cluster!.kids].sort((a, b) => a.x - b.x);
  const gaps = kids.slice(1).map((k, i) => Math.round((k.x - (kids[i].x + kids[i].w)) * 10) / 10);
  console.log('фактические зазоры между элементами кластера:', JSON.stringify(gaps));
  for (const g of gaps) {
    expect(g, `зазор ${g} px не больше заявленного gap кластера`).toBeLessThanOrEqual(head!.cluster!.gap + 1);
  }

  const actions = await clusterActions(page);
  expect(actions, 'ряд действий найден').not.toBeNull();
  expect(actions!.length, 'действия «Стены» есть').toBeGreaterThan(0);
  expect(actions!.filter(a => !a!.reachable), 'перекрытых действий нет').toHaveLength(0);

  await page.screenshot({ path: path.join(OUT, '15-wall-700.png') });
  await client.put('/api/me/wall', { chatIds: [] }); // стена — личное состояние пользователя, очищаем за собой
  expect(appErrors(errors), 'в консоли нет ошибок приложения').toEqual([]);
});

// c2: обычный чат во время хода — индикатор, «Стоп» и Ctx в одном ряду (ход держим на мок-движке).
test('360: обычный чат во время хода — индикатор, «Стоп» и Ctx в одном ряду', async ({ page }) => {
  const errors = collectConsoleErrors(page);
  await request.post('/mock/hold', { data: { on: true } });
  try {
    await openChat(page, MOBILE360, chatId);
    const composer = page.locator('textarea').first();
    await composer.waitFor({ state: 'visible', timeout: 60_000 });
    await composer.fill('Служебный ход удержания для замера шапки');
    await page.locator('[data-composer-send]').click();

    // На 360 индикатор живёт в мета-строке (мета есть — «Личный помощник · Ассистент»),
    // отдельной мобильной строки нет. Поэтому ждём появления в DOM, а видимость
    // (ненулевой бокс) — отдельная проверка, её результат пишется в протокол.
    const status = page.locator('[data-testid="chat-turn-status"]');
    await status.waitFor({ state: 'attached', timeout: 60_000 });
    const statusText = (await status.getAttribute('title')) ?? '';
    const statusBox = await status.boundingBox();
    record('360-во-время-хода-индикатор', { text: statusText, box: statusBox, visible: statusBox !== null && statusBox.width > 0 });
    console.log('индикатор хода на 360:', JSON.stringify(statusText), 'box:', JSON.stringify(statusBox));
    expect(statusText, 'индикатор хода на месте').toMatch(/идёт · \d+ с/);

    const head = await measureHeader(page);
    record('360-во-время-хода', head);
    expect(head, 'шапка найдена').not.toBeNull();
    expect(isSingleRow(head!), 'дети тулбара в одной строке').toBe(true);
    expect(head!.total, 'высота не выросла из-за индикатора и Ctx').toBeLessThanOrEqual(57);
    expect(head!.ctx, 'Ctx видима во время хода').not.toBeNull();
    expect(head!.ctx!.reachable, 'Ctx доступна клику во время хода').toBe(true);

    const stop = page.getByRole('button', { name: 'Остановить' });
    expect(await stop.count(), 'кнопка «Стоп» на месте').toBe(1);
    const stopBox = await stop.first().boundingBox();
    expect(stopBox, '«Стоп» — реальный элемент').not.toBeNull();
    expect(stopBox!.height, '«Стоп» не схата').toBeGreaterThanOrEqual(20);

    await page.screenshot({ path: path.join(OUT, '16-chat-turn-360.png') });
  } finally {
    await request.post('/mock/release', {});
    const status = page.locator('[data-testid="chat-turn-status"]');
    try { await status.waitFor({ state: 'detached', timeout: 60_000 }); } catch { /* финал доедет в логе */ }
  }
  expect(appErrors(errors), 'в консоли нет ошибок приложения').toEqual([]);
});

// c1: на 1280 нет регрессии десктопа: строка фичи с счётом и сроком, название режется первым,
// слово состояния не сжимается (кейс первой приёмки, без изменений).
test('1280: счёт и срок видны, длинное название режется первым, слово состояния не сжимается', async ({ page }) => {
  const errors = collectConsoleErrors(page);
  await openChat(page, DESKTOP, featureChatId);
  // строка фичи в шапке рисуется после загрузки снимка фичи — ждём её
  await page.locator('[data-testid="feature-chat-subtitle"]').first()
    .waitFor({ state: 'visible', timeout: 30_000 });

  const sub = page.locator('[data-testid="feature-chat-subtitle"]');
  expect(await sub.count(), 'подзаголовок фичи в шапке есть').toBe(1);

  // счёт и срок видны на 1280
  const count = page.locator('[data-testid="feature-subtitle-count"]');
  expect(await count.count(), 'счёт виден').toBe(1);
  const countText = (await count.first().innerText()).trim();
  console.log('счёт/срок в строке фичи:', JSON.stringify(countText));
  expect(countText, 'счёт непустой').not.toBe('');

  // длинное название обрезается первым: у названия scrollWidth > clientWidth,
  // а у слова состояния scrollWidth ≤ clientWidth + 1
  const name = page.locator('[data-testid="feature-subtitle-name"]').first();
  const word = page.locator('[data-testid="feature-subtitle-word"]').first();
  const nCount = await name.count();
  const wCount = await word.count();
  console.log('название:', nCount, '| слово состояния:', wCount);
  if (nCount > 0) {
    const nm = await name.evaluate(el => ({ sw: el.scrollWidth, cw: el.clientWidth, text: (el.textContent ?? '').trim() }));
    console.log('размеры названия:', JSON.stringify(nm));
    expect(nm.sw, 'длинное название обрезается (scrollWidth > clientWidth)').toBeGreaterThan(nm.cw);
  }
  if (wCount > 0) {
    const wm = await word.evaluate(el => ({ sw: el.scrollWidth, cw: el.clientWidth, text: (el.textContent ?? '').trim() }));
    console.log('размеры слова состояния:', JSON.stringify(wm));
    expect(wm.sw, 'слово состояния не сжимается (scrollWidth ≤ clientWidth + 1)').toBeLessThanOrEqual(wm.cw + 1);
  }

  await page.screenshot({ path: path.join(OUT, '17-chat-desktop-1280.png') });
  expect(appErrors(errors), 'в консоли нет ошибок приложения').toEqual([]);
});

// c1: на 1280 нет регрессии десктопной ветки. В живом приложении десктопный чат один в
// центре — шапка-остров (headerIsland, DesktopWorkspace.tsx:720), не тулбар 52px из
// изолированного компонента; поэтому меряем то, что правка могла сломать на десктопе:
// правый кластер умеет переноситься (wrap — ветка !isCompact, ChatHeaderBar.tsx:2269),
// Ctx и действия на месте и доступны.
test('1280: десктоп без регрессии — кластер умеет перенос, Ctx и действия доступны', async ({ page }) => {
  const errors = collectConsoleErrors(page);
  await openChat(page, DESKTOP, featureChatId);
  const info = await page.evaluate(() => {
    const findCl = (el: Element): HTMLElement | null => {
      // правый кластер: margin-left:auto + display:flex, без maxWidth (у обёртки
      // островной шапки margin:0 auto — тот же longhand, это не кластер)
      if (el instanceof HTMLElement && el.style.marginLeft === 'auto' && el.style.display === 'flex' && !el.style.maxWidth) return el;
      for (const c of Array.from(el.children)) { const hit = findCl(c); if (hit) return hit; }
      return null;
    };
    const cluster = findCl(document.querySelector('[data-testid="chat-panel"]') ?? document.body);
    if (!cluster) return null;
    const s = getComputedStyle(cluster);
    const cb = cluster.getBoundingClientRect();
    // строка островной шапки (2497) или тулбар (2545) — то, что держит правый край
    let row: HTMLElement | null = null;
    let n: HTMLElement | null = cluster;
    for (let i = 0; i < 5 && n; i++) {
      const rs = getComputedStyle(n);
      if (rs.flexWrap === 'wrap' || (rs.minHeight !== '0px' && rs.minHeight !== 'auto')) { row = n; break; }
      n = n.parentElement;
    }
    const buttons = Array.from(cluster.querySelectorAll('button')).flatMap(b => {
      const r = b.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) return [];
      const at = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
      return [{
        aria: (b.getAttribute('aria-label') ?? b.getAttribute('title') ?? '').slice(0, 60),
        w: Math.round(r.width * 10) / 10, h: Math.round(r.height * 10) / 10,
        reachable: at !== null && (at === b || b.contains(at)),
      }];
    });
    return {
      cluster: { flexWrap: s.flexWrap, w: Math.round(cb.width * 10) / 10, h: Math.round(cb.height * 10) / 10 },
      row: row ? { flexWrap: getComputedStyle(row).flexWrap, minHeight: getComputedStyle(row).minHeight } : null,
      buttons,
    };
  });
  record('1280-десктоп', info);
  expect(info, 'десктопный правый кластер найден').not.toBeNull();
  // десктопная ветка: перенос кластера (2269) или строки шапки (2497) — любой из двух живых
  const wrapOk = info!.cluster.flexWrap === 'wrap' || info!.row?.flexWrap === 'wrap';
  expect(wrapOk, `десктопный перенос жив: cluster=${info!.cluster.flexWrap} row=${info!.row?.flexWrap ?? '—'}`).toBe(true);
  const ctxBtn = info!.buttons.find(b => (b.aria ?? '').includes('— нажмите для деталей'));
  expect(ctxBtn, 'Ctx на десктопе на месте').toBeTruthy();
  expect(ctxBtn!.reachable, 'Ctx доступна клику на 1280').toBe(true);
  expect(ctxBtn!.w, 'Ctx — реальный непустой элемент').toBeGreaterThan(20);
  const others = info!.buttons.filter(b => !(b.aria ?? '').includes('— нажмите для деталей'));
  expect(others.length, 'действия на десктопе есть').toBeGreaterThan(0);
  expect(others.filter(b => !b.reachable), 'перекрытых действий нет').toHaveLength(0);

  await page.screenshot({ path: path.join(OUT, '18-chat-desktop-header-1280.png') });
  expect(appErrors(errors), 'в консоли нет ошибок приложения').toEqual([]);
});

// c2 первой приёмки: поповер фичи в чате открывается и ведёт к фиче (без изменений).
test('поповер фичи в чате: открывается и ведёт к фиче', async ({ page }) => {
  const errors = collectConsoleErrors(page);
  await openChat(page, DESKTOP, featureChatId);

  const sub = page.locator('[data-testid="feature-chat-subtitle"]').first();
  expect(await sub.count(), 'строка фичи в шапке есть').toBe(1);
  await sub.dispatchEvent('click');
  await page.waitForTimeout(900);

  const pop = page.locator('[data-testid="feature-popover"]');
  console.log('поповер открылся:', await pop.count());
  expect(await pop.count(), 'поповер открылся').toBe(1);
  const toFeature = page.locator('[data-testid="feature-popover-to-feature"]');
  expect(await toFeature.count(), 'в поповере есть переход «К фиче»').toBe(1);
  const aria = await toFeature.first().getAttribute('aria-label');
  console.log('aria-label перехода:', JSON.stringify(aria));
  expect(aria ?? '', 'доступное имя перехода называет фичу').toContain(featureTitle.slice(0, 20));

  await page.screenshot({ path: path.join(OUT, '19-chat-feature-popover-1280.png') });

  // Усиление кейса: не «кнопка есть», а РЕАЛЬНЫЙ переход по ней — маршрут и страница.
  // «К фиче» без указателя возврата ведёт на страницу фичи (FeatureChatCard.onToFeature →
  // openFeaturePage → cc-open-feature → WorkspacePage: setOpenFeatureId + navPush),
  // маршрут — #/project/{id}/feature/{fid} (lib/nav.ts:63).
  await toFeature.first().click({ timeout: 15_000 });
  await page.waitForURL(/#\/project\/[^/]+\/feature\//, { timeout: 30_000 });
  await page.waitForTimeout(1500);
  const url = page.url();
  console.log('маршрут после «К фиче»:', url);
  expect(url, 'после «К фиче» маршрут ведёт на страницу фичи').toContain(`/feature/${featureId}`);
  await page.locator('[data-testid="feature-page-hero-title"]').waitFor({ state: 'visible', timeout: 60_000 });
  const heroTitle = (await page.locator('[data-testid="feature-page-hero-title"]').innerText()).trim();
  console.log('H1 страницы фичи после перехода:', JSON.stringify(heroTitle));
  expect(heroTitle, 'страница фичи открылась — её название').toBe(featureTitle);
  await page.screenshot({ path: path.join(OUT, '19b-chat-to-feature-route-1280.png') });
  expect(appErrors(errors), 'в консоли нет ошибок приложения').toEqual([]);
});

// c2 первой приёмки: согласованность состояний на трёх поверхностях (без изменений).
// Согласованность состояний на трёх поверхностях (кейс первой приёмки, адаптирован):
// на тестовом стенде живой исполнитель мёртв (нет auth CLI), его ход упал — шаг получил
// ExecutorStoppedAt и фича проектируется в состоянии «stopped» (FeatureProjector.cs:1015),
// не «running». Это не правка шапки; проверяем то, что проверяли: одно и то же слово
// словаря (RUN_WORDS, lib/chatGroups.ts:377) на индексе, странице и строке чата.
test('согласованность состояний на трёх поверхностях', async ({ page }) => {
  const errors = collectConsoleErrors(page);
  // 1) индекс фич — слово состояния
  const idx = await client.get<{ features: Array<{ featureId: string; state: string; title: string }> }>('/api/tasks/features/index');
  const row = idx.features.find(f => f.featureId === featureId);
  const state = row?.state ?? '';
  console.log('состояние в индексе:', state);
  expect(['running', 'stopped'], 'фича в рабочем состоянии (running) или после остановки исполнителя (stopped)').toContain(state);
  const word = state === 'running' ? 'идёт' : 'стоит'; // RUN_WORDS

  // 2) страница фичи — тег
  await page.setViewportSize(DESKTOP);
  await page.addInitScript(t => localStorage.setItem('cc_token', t as string), token);
  await page.goto(`/#/project/${projectId}/feature/${featureId}`);
  await page.locator('[data-testid="feature-page-hero-title"]').waitFor({ state: 'visible', timeout: 60_000 });
  await page.waitForTimeout(1200);
  const pageTag = (await page.locator('[data-testid="feature-page-status"]').innerText()).trim();
  console.log('слово на странице фичи:', JSON.stringify(pageTag));
  expect(pageTag.toLowerCase(), 'слово на странице фичи — из словаря состояний').toContain(word);

  // 3) строка чата — слово в подзаголовке
  await openChat(page, DESKTOP, featureChatId);
  const word2 = page.locator('[data-testid="feature-subtitle-word"]').first();
  const wc = await word2.count();
  console.log('слово в строке чата:', wc ? JSON.stringify((await word2.innerText()).trim()) : '—');
  expect(wc, 'слово состояния в строке чата есть').toBe(1);
  const chatWord = (await word2.innerText()).trim().toLowerCase();
  expect(chatWord, 'слово в строке чата — то же слово словаря').toContain(word);
  console.log('слово на странице фичи:', JSON.stringify(pageTag.toLowerCase()));
  expect(appErrors(errors), 'в консоли нет ошибок приложения').toEqual([]);
});

// c2 первой приёмки: чип ветки «ветка {имя}» на 360 и 1280 (без изменений).
test('чип ветки: доступное имя «ветка {имя}» на 360 и 1280', async ({ page, playwright, baseURL }) => {
  const errors = collectConsoleErrors(page);
  const req = await playwright.request.newContext({ baseURL });
  const cl = api(req, token);

  // проект с настоящим git-репозиторием: без него чипа ветки нет
  const stamp = Date.now();
  const root = `/tmp/${PREFIX}git-${stamp}`;
  mkdirSync(root, { recursive: true });
  execFileSync('git', ['init', '-q', '-b', 'feature/qa-branch', '.'], { cwd: root });
  execFileSync('git', ['config', 'user.email', 'qa@local'], { cwd: root });
  execFileSync('git', ['config', 'user.name', 'QA'], { cwd: root });
  writeFileSync(path.join(root, 'a.txt'), 'hi\n');
  execFileSync('git', ['add', '.'], { cwd: root });
  execFileSync('git', ['commit', '-qm', 'init'], { cwd: root });

  const proj = await cl.post<{ id: string }>('/api/projects', { name: `${PREFIX}git`, rootPath: root, createDirectory: false });
  const chat = await cl.post<{ id: string }>(`/api/projects/${proj.id}/sessions`, { name: `${PREFIX}git-чат`, model: MOCK_MODEL });

  for (const w of [MOBILE360, DESKTOP]) {
    await page.setViewportSize(w);
    await page.addInitScript(t => localStorage.setItem('cc_token', t as string), token);
    await page.goto(`/#/project/${proj.id}/chat/${chat.id}`);
    await page.waitForTimeout(6000);

    const chip = page.locator('[data-chip="git"]').first();
    expect(await chip.count(), `чип ветки есть на ${w.width}`).toBe(1);
    const aria = (await chip.getAttribute('aria-label')) ?? '';
    const title = (await chip.getAttribute('title')) ?? '';
    const text = (await chip.innerText()).trim();
    console.log(`чип ветки (${w.width}): aria=${JSON.stringify(aria)} title=${JSON.stringify(title)} text=${JSON.stringify(text)}`);
    // доступное имя (aria-label при наличии, иначе текст) начинается с «ветка {имя}»
    const name = (aria || title || text);
    expect(name, `доступное имя чипа ветки на ${w.width} начинается с «ветка {имя}»`).toMatch(/^ветка \S+/);
    expect(name, `в имени чипа есть имя ветки на ${w.width}`).toContain('feature/qa-branch');
  }

  await cl.del(`/api/projects/${proj.id}`);
  await req.dispose();
  expect(appErrors(errors), 'в консоли нет ошибок приложения').toEqual([]);
});

// ---------------------------------------------------------------------------
// Покрытие c3, перенесённое из первой приёмки (5b5d1f860): в сокращённой до c2
// версии (aeda3197c) оно выпало, а в первой волне (w1) его нет — терять нечего.
// Переносим КАК ЕСТЬ (логика проверок не менялась), с новыми именами скриншотов:
//   · пустой чат: одно пустое состояние, настройки и селектор не дублируются;
//   · панель «Контекст»: пустое состояние одно (пустой чат);
//   · панель «Контекст»: после наполнения — разделы, а не пустое состояние;
//   · меню модели на 1280: композер не смещается, строка ≤ 40 px;
//   · меню «+»: вложение отделено, «Создать» с тремя пунктами, подсказка одна.
test('пустой чат: одно пустое состояние, настройки и селектор не дублируются', async ({ page }) => {
  const errors = collectConsoleErrors(page);
  // новый пустой чат
  const empty = await client.post<{ id: string }>(`/api/projects/${projectId}/sessions`, { name: `${PREFIX}пустой`, model: MOCK_MODEL });
  await openChat(page, MOBILE390, empty.id);

  const toggle = page.locator('[data-testid="chat-settings-toggle"]');
  // Ждём появления: пустой чат на мобиле рендерится не мгновенно, а счёт сразу после
  // открытия даёт 0 — это не «кнопки нет», это «ещё не отрисована».
  await toggle.first().waitFor({ state: 'visible', timeout: 30_000 });
  expect(await toggle.count(), 'кнопка настроек одна').toBe(1);
  const ariaExpanded = await toggle.first().getAttribute('aria-expanded');
  console.log('настройки раскрыты (aria-expanded):', ariaExpanded);
  expect(ariaExpanded, 'настройки по умолчанию свёрнуты').toBe('false');

  // раскрытие
  await toggle.first().dispatchEvent('click');
  await page.waitForTimeout(600);
  expect(await toggle.first().getAttribute('aria-expanded'), 'настройки раскрылись').toBe('true');
  const panel = page.locator('#chat-settings-panel');
  expect(await panel.count(), 'панель настроек есть').toBe(1);

  // селектор собеседника не дублируется строкой настройки
  const companion = page.locator('[data-testid="companion-selector"]');
  console.log('селекторов собеседника:', await companion.count());
  expect(await companion.count(), 'селектор собеседника один').toBe(1);

  await page.screenshot({ path: path.join(OUT, 'c3-15-chat-empty-390.png') });
  expect(appErrors(errors), 'в консоли нет ошибок приложения').toEqual([]);
});

test('панель «Контекст»: пустое состояние одно (пустой чат)', async ({ page }) => {
  const errors = collectConsoleErrors(page);
  const empty = await client.post<{ id: string }>(`/api/projects/${projectId}/sessions`, { name: `${PREFIX}пустой-контекст`, model: MOCK_MODEL });
  await openChat(page, DESKTOP, empty.id);

  // панель проекта → «Контекст»
  const ctxBtn = page.getByRole('button', { name: /^Контекст$/ }).first();
  expect(await ctxBtn.count(), 'кнопка панели «Контекст» есть').toBe(1);
  await ctxBtn.dispatchEvent('click');
  await page.waitForTimeout(1200);

  const emptyState = page.locator('[data-testid="context-empty"]');
  const eCount = await emptyState.count();
  console.log('пустое состояние панели:', eCount);
  expect(eCount, 'пустое состояние панели — ровно одно').toBe(1);
  const text = (await emptyState.first().innerText()).trim();
  console.log('текст пустого состояния:', JSON.stringify(text));
  expect(text.toLowerCase(), 'пустое состояние говорит, что контекст пуст').toContain('пуст');

  // разделов вместо пустого состояния нет
  expect(await page.locator('[data-ctx-section]').count(), 'в пустой панели разделов нет').toBe(0);

  await page.screenshot({ path: path.join(OUT, 'c3-16a-chat-context-empty-1280.png') });
  await client.del(`/api/projects/${projectId}/sessions/${empty.id}`);
  expect(appErrors(errors), 'в консоли нет ошибок приложения').toEqual([]);
});

test('панель «Контекст»: после наполнения — разделы, а не пустое состояние', async ({ page }) => {
  const errors = collectConsoleErrors(page);
  await openChat(page, DESKTOP, chatId);

  // 1) пустая панель: строка контекста в пустом чате есть только если есть объект.
  //    Создаём черновик через меню «+» (заглушка, без реальной генерации) — он становится
  //    основным объектом контекста, и строка контекста появляется.
  const plus = page.getByRole('button', { name: /Прикрепить файл/ }).first();
  await plus.dispatchEvent('click');
  await page.waitForTimeout(700);
  const create = page.locator('button', { hasText: /^Картинка$/ }).last();
  await create.dispatchEvent('click');
  await page.waitForTimeout(1500);

  const row = page.locator('[role="toolbar"][aria-label="Контекст хода"]');
  const rowCount = await row.count();
  console.log('строка контекста после наполнения:', rowCount);
  expect(rowCount, 'строка контекста появилась после наполнения').toBe(1);

  // клик по чипу объекта открывает панель «Контекст»
  const chip = row.locator('[data-chip]').first();
  await chip.dispatchEvent('click');
  await page.waitForTimeout(1500);

  const empty = page.locator('[data-testid="context-empty"]');
  const sections = page.locator('[data-ctx-section]');
  const eCount = await empty.count();
  const sCount = await sections.count();
  console.log('пустое состояние панели:', eCount, '| разделов:', sCount);
  // после наполнения — разделы, а не пустое состояние
  expect(eCount, 'наполненная панель не показывает пустое состояние').toBe(0);
  expect(sCount, 'после наполнения появились разделы').toBeGreaterThan(0);
  const names = await sections.evaluateAll(els => els.map(el => el.getAttribute('data-ctx-section')));
  console.log('разделы панели:', JSON.stringify(names));
  await page.screenshot({ path: path.join(OUT, 'c3-16-chat-context-panel-1280.png') });

  expect(appErrors(errors), 'в консоли нет ошибок приложения').toEqual([]);
});

test('меню модели на 1280: композер не смещается, строка ≤ 40 px', async ({ page }) => {
  const errors = collectConsoleErrors(page);
  await openChat(page, DESKTOP, chatId);

  const trigger = page.getByRole('button', { name: /^Модель:/ }).first();
  expect(await trigger.count(), 'триггер меню модели есть').toBe(1);

  const composer = page.locator('textarea').first();
  const before = await composer.boundingBox();

  await trigger.dispatchEvent('click');
  await page.waitForTimeout(900);

  const rows = page.locator('button', { hasText: /QA Mock Model/ });
  const rc = await rows.count();
  console.log('строк меню модели с нашей моделью:', rc);
  expect(rc, 'в меню есть строка модели').toBeGreaterThan(0);
  const heights = await rows.evaluateAll(els => els.map(el => Math.round(el.getBoundingClientRect().height * 10) / 10));
  console.log('высоты строк модели на 1280:', JSON.stringify(heights));
  for (const h of heights) {
    expect(h, 'строка модели на 1280 ≤ 40 px').toBeLessThanOrEqual(40);
  }

  const after = await composer.boundingBox();
  console.log('композер до/после:', JSON.stringify(before), JSON.stringify(after));
  if (before && after) {
    expect(Math.abs(after.y - before.y), 'композер не смещается при открытии меню модели').toBeLessThanOrEqual(1);
  }

  await page.screenshot({ path: path.join(OUT, 'c3-17-chat-model-menu-1280.png') });
  expect(appErrors(errors), 'в консоли нет ошибок приложения').toEqual([]);
});

test('меню «+»: вложение отделено, «Создать» с тремя пунктами, подсказка одна и только после выбора', async ({ page }) => {
  const errors = collectConsoleErrors(page);
  await openChat(page, DESKTOP, chatId);

  const toastTexts = () => page.locator('[data-testid="toast"]').allInnerTexts();
  const plus = page.getByRole('button', { name: /Прикрепить файл/ }).first();
  console.log('кнопка «＋» найдена:', await plus.count());
  expect(await plus.count(), 'кнопка «＋» есть').toBe(1);
  // Тосты считаем ПО НОВЫМ (снимок до/после), а не по числу: на стенде живут системные
  // уведомления («Доступна новая версия claude CLI») — они не про меню «+» и не должны
  // ломать проверку «подсказка появляется только после выбора».
  const toastsPreMenu = await toastTexts();
  await plus.dispatchEvent('click');
  await page.waitForTimeout(900);
  const toastsAfterOpen = await toastTexts();
  const newOnOpen = toastsAfterOpen.filter(t => !toastsPreMenu.includes(t));
  console.log('тосты до открытия меню:', JSON.stringify(toastsPreMenu), '| новые после открытия:', JSON.stringify(newOnOpen));
  expect(newOnOpen.length, 'открытие меню «+» не добавляет тост').toBe(0);

  // группа «Создать» — заголовок role=heading
  const head = page.locator('[role="heading"][aria-level="2"]', { hasText: 'Создать' });
  console.log('заголовок группы «Создать»:', await head.count());
  expect(await head.count(), 'в меню «+» есть группа «Создать»').toBe(1);

  // пункты меню — обычные <button> (без role=menuitem). Берём их ВНУТРИ карточки меню:
  // вне неё есть одноимённые ярлыки проекта («Картинка/Звук/Видео»).
  const menuItems = await page.evaluate(() => {
    const head = Array.from(document.querySelectorAll('[role="heading"]'))
      .find(h => (h.textContent ?? '').trim().toLowerCase() === 'создать');
    if (!head) return null;
    let node: HTMLElement = head.parentElement!;
    for (let i = 0; i < 6 && node.parentElement; i++) {
      const btns = Array.from(node.querySelectorAll('button'))
        .filter(b => /^(Прикрепить файл|Картинка|Звук|Видео)$/.test((b.textContent ?? '').trim()));
      if (btns.length >= 4) break;
      node = node.parentElement;
    }
    const btns = Array.from(node.querySelectorAll('button'))
      .filter(b => /^(Прикрепить файл|Картинка|Звук|Видео)$/.test((b.textContent ?? '').trim()));
    return btns.map(b => {
      const r = b.getBoundingClientRect();
      return {
        text: (b.textContent ?? '').trim(),
        title: (b.getAttribute('title') ?? '').trim(),
        y: Math.round(r.y * 10) / 10,
        h: Math.round(r.height * 10) / 10,
        lines: (b.textContent ?? '').trim().split('\n').length,
      };
    });
  });
  console.log('пункты меню «+»:', JSON.stringify(menuItems));
  expect(menuItems, 'карточка меню «+» найдена').not.toBeNull();

  // вложение отделено и сверху
  const attach = menuItems!.find(i => i.text === 'Прикрепить файл');
  const create = menuItems!.find(i => i.text === 'Картинка');
  expect(attach, 'пункт «Прикрепить файл» есть').toBeTruthy();
  expect(create, 'пункт «Картинка» есть').toBeTruthy();
  console.log('y «Прикрепить файл»:', attach!.y, '| y «Картинка»:', create!.y);
  expect(attach!.y, '«Прикрепить файл» — выше пункта группы «Создать»').toBeLessThan(create!.y);

  // три пункта группы «Создать»
  for (const name of ['Картинка', 'Звук', 'Видео']) {
    expect(menuItems!.some(i => i.text === name), `пункт «${name}» есть`).toBe(true);
  }

  // подсказка (hint) до выбора не показана вторыми подписями
  const twoLine = menuItems!.filter(i => i.lines > 1);
  console.log('пункты с двумя строками (вторая подпись):', JSON.stringify(twoLine.map(i => i.text)));
  expect(twoLine.length, 'до выбора у пунктов нет второй подписи').toBe(0);

  // тост подсказки — только ПОСЛЕ выбора

  await page.screenshot({ path: path.join(OUT, 'c3-18-chat-plus-menu-1280.png') });

  // выбираем пункт группы «Создать» — после него появляется ровно один тост-подсказка
  const createBtn = page.locator('button', { hasText: /^Картинка$/ }).last();
  const titles = await createBtn.evaluate(el => (el.getAttribute('title') ?? '').trim());
  console.log('title пункта «Картинка»:', JSON.stringify(titles));
  await createBtn.dispatchEvent('click');
  await page.waitForTimeout(1400);
  const toastsAfterPick = await toastTexts();
  const fresh = toastsAfterPick.filter(t => !toastsAfterOpen.includes(t));
  console.log('тосты после выбора:', JSON.stringify(toastsAfterPick), '| новые:', JSON.stringify(fresh));
  expect(fresh.length, 'после выбора подсказка показана ровно один раз').toBe(1);
  const toastText = fresh[0];
  console.log('текст тоста:', JSON.stringify(toastText.trim()));
  await page.screenshot({ path: path.join(OUT, 'c3-19-chat-plus-toast-1280.png') });

  expect(appErrors(errors), 'в консоли нет ошибок приложения').toEqual([]);
});
