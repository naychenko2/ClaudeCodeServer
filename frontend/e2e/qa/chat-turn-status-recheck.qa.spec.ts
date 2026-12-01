import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { api, collectConsoleErrors, login, seed, type Api } from './helpers';

// Вера · повторный замер индикатора хода (задача 47048817 · фича «Правки чата и страницы фичи»).
// После исправления дефекта 7921835b (коммиты 104a6fc64 + 551fed81a + 8a2b5a6fb) и принятого
// ревью fbbef06b. Продуктовый срез 8a2b5a6fb. Основа — копия спеки предыдущей QA (коммит edef437fb,
// которая — копия спеки aeda3197c frontend/e2e/qa/chat-final.qa.spec.ts), сокращённая до области индикатора хода и
// расширенная замерами этой задачи:
//   c1 — 360 и 390: при удержанном ходе обычного чата с историей и видимым Ctx индикатор
//        «идёт» читается и имеет реально видимую область, не перекрывает имя, Ctx и действия;
//        Ctx открывается кликом и клавиатурой; персона с длинным именем и простой чат без меты;
//        после финала статус исчезает, прежняя мета возвращается; тулбар 56 px + обычная линия,
//        без второго ряда;
//   c2 — 800: в активном обычном чате видны статус и прежние сведения (имя, зона; отдельно
//        .md-агент), не только в DOM/title; чат фичи на 360/390 — один подзаголовок и 56+2 px;
//        1280 — поведение прежнее, «Стоп» не меняется.
// Присутствие статуса или Ctx в DOM не считается видимостью: видимость = ненулевой бокс и
// elementFromPoint по центру элемента.
//
// Живой ход — через подставной движок audit-mock-engine.mjs (:18111) и провайдера «qa-mock»
// (backend/ClaudeHomeServer/appsettings.Local.json). Настоящие модели и медиа не трогаем.
// Модель чата — qa-mock-model.

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '../../..');
const OUT = path.join(REPO, '.cc-attachments/qa-chat-turn-status-fit');
const PREFIX = 'qa-ts-';
const MOCK_MODEL = 'qa-mock-model';
const MOCK_ENGINE = 'http://127.0.0.1:18111';

const DESKTOP = { width: 1280, height: 900 };
const MOBILE390 = { width: 390, height: 844 };
const MOBILE360 = { width: 360, height: 780 };
// 800 — середина полосы планшета (601–999): isTablet, не isMobile; ровно там правка
// сняла ложный бюджет мета-строки (возврат e9bfbccd). Меряем середину полосы.
const TABLET800 = { width: 800, height: 844 };

// Имена фикстуры: длинное имя чата и длинное имя персоны — тот же худший случай,
// что в тесте к6.5 («Рабочий чат перенумерации файлов проекта», «Глобальная»).
const CHAT_NAME_LONG = 'Рабочий чат перенумерации файлов проекта';
const PERSONA_NAME_LONG = 'Персона с очень длинным именем для замера шапки';
const AGENT_NAME = 'Агент-перенумерации';

let request: APIRequestContext;
let mock: APIRequestContext; // прямой канал к мок-движку: hold/release
let token: string;
let client: Api;
let seeded: ReturnType<typeof seed>;
let projectId: string;
let personaId: string;
let chatMain: string; // обычный чат с глобальной персоной (длинное имя) — мета с именем и зоной
let chatPlain: string; // простой чат (штатный личный помощник, мета вытесняется при ходе)
let featureId: string;
let featureChatId: string;

// Протокол замеров: каждое измерение пишется здесь и в afterAll уходит в OUT/measurements.json.
const measurements: Record<string, unknown> = {};
const record = (key: string, value: unknown) => { measurements[key] = value; console.log(key, JSON.stringify(value)); };

// Пересечения индикатора с Ctx/действиями/слотами собираются со всех размеров и
// утверждаются одним итоговым тестом: падение на одном размере не скрывает замеры остальных.
const findings: Array<{ where: string; with: string; box: unknown }> = [];

test.describe.configure({ mode: 'serial' });

test.beforeAll(async ({ playwright, baseURL }) => {
  request = await playwright.request.newContext({ baseURL });
  mock = await playwright.request.newContext({ baseURL: MOCK_ENGINE });
  token = await login(request);
  client = api(request, token);
  seeded = seed(client);
  mkdirSync(OUT, { recursive: true });

  const stamp = Date.now();
  const project = await seeded.project(`${PREFIX}p-${stamp}`, `/tmp/${PREFIX}p-${stamp}`);
  projectId = project.id;

  // глобальная персона с длинным именем: в проектном чате её зона отличается от контекста
  // → пилюля зоны в мета-строке есть (zoneDiffers, ChatHeaderBar.tsx:1650)
  const persona = await client.post<{ id: string }>('/api/personas', {
    name: PERSONA_NAME_LONG, specialty: 'analyst', scope: 'global',
  });
  personaId = persona.id; // персона чистится отдельно в afterAll

  const chat = await client.post<{ id: string }>(`/api/projects/${projectId}/sessions`, {
    name: CHAT_NAME_LONG, model: MOCK_MODEL, personaId,
  });
  chatMain = chat.id;
  // В личном проекте новый чат всегда получает провижнейную персону (SessionsController.cs:118-124).
  // «Простой чат без меты» = чат со штатным личным помощником: при живом ходе его мета вытесняется
  // из строки вся (rowTitle = зона+имя, в строке остаётся один индикатор) — это и есть «без меты»
  // в смысле критерия. Без собеседника ход на этом стенде не проходит (болен живой CLI, см. отчёт) —
  // поэтому явного чата без персоны не делаем.
  const plain = await client.post<{ id: string }>(`/api/projects/${projectId}/sessions`, {
    name: `${PREFIX}простой`, model: MOCK_MODEL,
  });
  chatPlain = plain.id;

  // чат фичи — через исполнителя шага (тот же путь, что в предыдущей QA): чат с TaskId
  // принадлежит фиче, в шапке — строка-подзаголовок (Ш10). Живой CLI стенда для этого не нужен.
  const epic = await client.post<{ id: string; title: string }>(`/api/projects/${projectId}/tasks`, {
    title: `${PREFIX}фича для замера индикатора — длинное название, которое обязано обрезаться первым`,
    role: 'feature',
  });
  featureId = epic.id;
  const step = await client.post<{ id: string }>(`/api/projects/${projectId}/tasks`, {
    title: `${PREFIX}шаг фичи`, role: 'step', featureId, stepRef: 'S1', assignee: 'claude',
  });
  await client.post(`/api/tasks/${featureId}/workflow/confirm`, { templateId: 'builtin-full-cycle' });
  const started = await client.post<{ linkedSessionId?: string; status?: string }>(
    `/api/tasks/${step.id}/execute`, {});
  console.log('исполнитель шага:', JSON.stringify({ status: started?.status, linkedSessionId: started?.linkedSessionId }).slice(0, 200));
  featureChatId = started?.linkedSessionId ?? '';
  await client.put(`/api/tasks/features/${featureId}/note`, {
    text: 'Голос фичи для повторного замера индикатора',
    featureEstimate: { remaining: ['шаг 1'], etaMinutes: 90, why: 'оценка' },
  });
});

test.afterAll(async () => {
  try {
    await mock?.post('/mock/release', {});
    await mock?.post('/mock/hold', { data: { on: false } });
  } catch { /* мок-движок мог уже быть остановлен */ }
  try { writeFileSync(path.join(OUT, 'measurements.json'), JSON.stringify(measurements, null, 2)); } catch { /* протокол — не критерий */ }
  if (personaId) await client?.del(`/api/personas/${personaId}`).catch(() => undefined);
  await seeded?.cleanup();
  await request?.dispose();
  await mock?.dispose();
});

async function openChat(page: Page, vp: { width: number; height: number }, id = chatMain) {
  await page.setViewportSize(vp);
  await page.addInitScript(t => localStorage.setItem('cc_token', t as string), token);
  await page.goto(`/#/project/${projectId}/chat/${id}`);
  await page.waitForTimeout(2500);
  await dismissToasts(page);
}

// Системные тосты (обновление CLI и т.п.) висят над шапкой и закрывают её на снимке:
// для замера геометрии шапки их закрываем явным «Закрыть» (NotificationToasts.tsx:255).
async function dismissToasts(page: Page) {
  for (let i = 0; i < 5; i++) {
    const close = page.locator('[data-testid="toast"] button[title="Закрыть"]').first();
    if (!(await close.count())) return;
    try { await close.click({ timeout: 2000 }); } catch { return; }
    await page.waitForTimeout(400);
  }
}

const appErrors = (errors: string[]) => errors.filter(e => !/net::ERR_|Failed to load resource/.test(e));

// Пресечение прямоугольников — «перекрывает» в смысле критерия (пересечение боксов).
function intersects(a: { x: number; y: number; w: number; h: number }, b: { x: number; y: number; w: number; h: number }): boolean {
  return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
}

// Замер шапки (тулбар + кромка + правый кластер + пилюля Ctx) — из предыдущей спеки без изменений.
async function measureHeader(page: Page, minHeight = '56px', panelIndex = 0) {
  return page.evaluate(([mh, idx]: [string, number]) => {
    const panels = document.querySelectorAll('[data-testid="chat-panel"]');
    const panel = panels[idx] as HTMLElement | undefined;
    if (!panel) return null;
    const findTb = (el: Element): HTMLElement | null => {
      if (getComputedStyle(el).minHeight === mh) return el as HTMLElement;
      for (const c of Array.from(el.children)) { const hit = findTb(c); if (hit) return hit; }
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
    const findCl = (el: Element): HTMLElement | null => {
      if (el instanceof HTMLElement && el.style.marginLeft === 'auto' && el.style.display === 'flex' && !el.style.maxWidth) return el;
      for (const c of Array.from(el.children)) { const hit = findCl(c); if (hit) return hit; }
      return null;
    };
    const cluster = findCl(tb);
    const clusterInfo = cluster ? {
      box: box(cluster),
      gap: parseFloat(getComputedStyle(cluster).gap || '0'),
      kids: Array.from(cluster.children).map(c => {
        const s = getComputedStyle(c);
        return { ...box(c), gap: parseFloat(s.gap || '0'), emptyFlex: s.display === 'flex' && c.childElementCount === 0, text: (c.textContent ?? '').trim().slice(0, 40) };
      }),
    } : null;
    const pill = Array.from(document.querySelectorAll('button'))
      .find(b => (b.getAttribute('aria-label') ?? '').includes('— нажмите для деталей')) as HTMLButtonElement | undefined;
    const ctx = pill ? (() => {
      const b = box(pill);
      const at = document.elementFromPoint(b.x + b.w / 2, b.y + b.h / 2);
      return { ...b, aria: pill.getAttribute('aria-label') ?? '', text: (pill.textContent ?? '').trim(), reachable: at !== null && (at === pill || pill.contains(at)) };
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

function isSingleRow(head: HeaderMeasure): boolean {
  const cs = head.rows.map(r => r.y + r.h / 2);
  return cs.length > 0 && Math.max(...cs) - Math.min(...cs) <= 3;
}

// Замер индикатора хода и его окружения: бокс индикатора, видимый текст, состав
// мета-строки (родителя), её title (то, что уступило место), боксы имени/зоны/агента
// в строке и правого кластера (действия и пилюля Ctx) — для проверки пересечений.
async function measureTurn(page: Page) {
  return page.evaluate(() => {
    const st = document.querySelector('[data-testid="chat-turn-status"]') as HTMLElement | null;
    if (!st) return null;
    const box = (el: Element) => {
      const r = el.getBoundingClientRect();
      return { x: Math.round(r.x * 10) / 10, y: Math.round(r.y * 10) / 10, w: Math.round(r.width * 10) / 10, h: Math.round(r.height * 10) / 10 };
    };
    const at = (b: { x: number; y: number; w: number; h: number }, el: Element) => {
      const hit = document.elementFromPoint(b.x + b.w / 2, b.y + b.h / 2);
      return hit !== null && (hit === el || el.contains(hit));
    };
    // Видимый бокс — layout-бокс, обрезанный по overflow:hidden/clip предков: это то, что
    // нарисовано. На 360 «контейнер уступания» кластера (ChatHeaderBar.tsx:2376) сжимается
    // и обрезает левый край пилюли Ctx (её layout-бокс выступает за него на 36 px) —
    // пересечение индикатора с НЕВИДИМОЙ частью соседа не была бы перекрытием для
    // пользователя. Сырые боксы соседей остаются в протоколе рядом с видимыми.
    const visibleBox = (el: Element) => {
      const r0 = el.getBoundingClientRect();
      let b = { x: r0.x, y: r0.y, w: r0.width, h: r0.height };
      let p = el.parentElement;
      while (p && b.w > 0 && b.h > 0) {
        const s = getComputedStyle(p);
        if (s.overflowX === 'hidden' || s.overflowX === 'clip') {
          const pr = p.getBoundingClientRect();
          const x2 = Math.min(b.x + b.w, pr.x + pr.width), y2 = Math.min(b.y + b.h, pr.y + pr.height);
          const nx = Math.max(b.x, pr.x), ny = Math.max(b.y, pr.y);
          b = { x: nx, y: ny, w: Math.max(0, x2 - nx), h: Math.max(0, y2 - ny) };
        }
        p = p.parentElement;
      }
      return { x: Math.round(b.x * 10) / 10, y: Math.round(b.y * 10) / 10, w: Math.round(b.w * 10) / 10, h: Math.round(b.h * 10) / 10 };
    };
    const stBox = box(st);
    const inner = st.querySelector('span') as HTMLElement | null; // внутренний span текста (ellipsis)
    const row = st.parentElement as HTMLElement | null; // мета-строка (ChatHeaderBar.tsx:1791-1799)
    // сам индикатор — не «сосед»: его собственный бокс из списка слотов убран
    const rowKids = row ? Array.from(row.children).filter(c => c !== st).map(c => ({ ...box(c), vis: visibleBox(c), text: (c.textContent ?? '').trim().slice(0, 60) })) : [];
    const findCl = (el: Element): HTMLElement | null => {
      if (el instanceof HTMLElement && el.style.marginLeft === 'auto' && el.style.display === 'flex' && !el.style.maxWidth) return el;
      for (const c of Array.from(el.children)) { const hit = findCl(c); if (hit) return hit; }
      return null;
    };
    const cluster = findCl(document.querySelector('[data-testid="chat-panel"]') ?? document.body);
    const clusterBtns = cluster ? Array.from(cluster.querySelectorAll('button')).map(b => {
      const b2 = box(b);
      return { ...b2, vis: visibleBox(b), aria: (b.getAttribute('aria-label') ?? b.getAttribute('title') ?? '').slice(0, 50), reachable: at(b2, b) };
    }) : [];
    const pill = Array.from(document.querySelectorAll('button'))
      .find(b => (b.getAttribute('aria-label') ?? '').includes('— нажмите для деталей')) as HTMLButtonElement | undefined;
    const ctx = pill ? { ...box(pill), vis: visibleBox(pill), text: (pill.textContent ?? '').trim(), reachable: at(box(pill), pill) } : null;
    return {
      box: stBox,
      visBox: visibleBox(st),
      reachable: at(stBox, st),
      titleAttr: st.getAttribute('title') ?? '',
      visibleText: inner ? (inner.textContent ?? '').trim() : '',
      innerBox: inner ? box(inner) : null,
      clipped: inner ? inner.scrollWidth > inner.clientWidth + 1 : false,
      rowBox: row ? box(row) : null,
      rowTitle: row?.getAttribute('title') ?? null,
      rowKids,
      clusterBtns,
      ctx,
    };
  });
}

type TurnMeasure = NonNullable<Awaited<ReturnType<typeof measureTurn>>>;

// Открыть поповер кольцевой пилюли Ctx: кликом или с клавиатурного фокуса (Enter по кнопке).
async function openCtxPopover(page: Page, viaKeyboard = false) {
  const pill = page.getByRole('button', { name: /— нажмите для деталей/ }).first();
  await pill.waitFor({ state: 'visible', timeout: 30_000 });
  const pillBox = await pill.boundingBox();
  if (viaKeyboard) { await pill.focus(); await page.keyboard.press('Enter'); }
  else { await pill.click(); }
  await page.waitForTimeout(700);
  const pop = await page.evaluate(() => {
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
  await page.mouse.click(5, 300);
  await page.waitForTimeout(300);
  return { pillBox, pop };
}

// Полный служебный ход на мок-движке (без удержания): даёт историю чата и оценку контекста
// (пилюля Ctx). Возвращает true, если ход дошёл до конца (индикатор исчез).
async function runMockTurn(page: Page): Promise<boolean> {
  const composer = page.locator('textarea').first();
  await composer.waitFor({ state: 'visible', timeout: 60_000 });
  await composer.fill('Повторный замер индикатора: служебный ход для истории');
  await page.locator('[data-composer-send]').click();
  const status = page.locator('[data-testid="chat-turn-status"]');
  try {
    await status.waitFor({ state: 'visible', timeout: 60_000 });
    await status.waitFor({ state: 'detached', timeout: 120_000 });
    return true;
  } catch { return false; }
}

async function ensureHistory(page: Page) {
  const pill = page.getByRole('button', { name: /— нажмите для деталей/ }).first();
  try { await pill.waitFor({ state: 'visible', timeout: 15_000 }); return; } catch { /* нет оценки — догреваем ход */ }
  console.log('Ctx нет — служебный ход для истории…');
  expect(await runMockTurn(page), 'служебный ход прошёл').toBe(true);
}

// Удержать ход до замера: hold на мок-движке → сообщение кнопкой композера → индикатор в DOM.
async function startHeldTurn(page: Page) {
  const held = await mock.post('/mock/hold', { data: { on: true } });
  expect(held.ok(), 'мок-движок принял удержание').toBeTruthy();
  const composer = page.locator('textarea').first();
  await composer.waitFor({ state: 'visible', timeout: 60_000 });
  await composer.fill('Повторный замер: удержанный ход');
  await page.locator('[data-composer-send]').click();
  const status = page.locator('[data-testid="chat-turn-status"]');
  await status.waitFor({ state: 'attached', timeout: 60_000 });
  await page.waitForTimeout(1500); // секунда-другая тиков — текст «идёт · N с» с числами
}

async function releaseHeldTurn(page: Page) {
  // снять hold до release: сам release флаг не сбрасывает, и следующий ход завис бы на нём
  await mock.post('/mock/hold', { data: { on: false } });
  const rel = await mock.post('/mock/release', {});
  console.log('release:', rel.status(), (await rel.text()).slice(0, 80));
  const status = page.locator('[data-testid="chat-turn-status"]');
  try { await status.waitFor({ state: 'detached', timeout: 120_000 }); } catch { /* финал доедет в логе */ }
}

// Общие проверки видимого индикатора для любого размера (c1/c2): ненулевой бокс,
// читаемый текст, элемент не закрыт другим. Пересечения с Ctx/действиями/слотами —
// отдельным assertOverlaps: при падении на них остальные проверки и протокол размера
// уже сняты, и в отчёте видно и видимость, и пересечение.
// fullForm=true (800/1280): строка имеет фактическую ширину — видна полная форма
// «идёт · N с · M действий». fullForm=false (360/390): после 8a2b5a6fb видимая форма
// собирается по фактическому бюджету строки (ChatHeaderBar.tsx:1405) — на мобиле это
// слово «идёт» целиком (clipped=false), секунды и счёт — в title. Доступность секунд
// и счёта на телефоне — открытый продуктовый вопрос 467e7884: здесь индикатор
// проверяется только геометрически, наличие title за их доступность не считается.
function assertIndicatorVisible(m: TurnMeasure, tag: string, fullForm: boolean) {
  expect(m, `${tag}: индикатор в DOM`).not.toBeNull();
  expect(m!.box.w, `${tag}: ширина индикатора ненулевая (в дефекте было 0)`).toBeGreaterThan(0);
  expect(m!.box.h, `${tag}: высота индикатора ненулевая`).toBeGreaterThan(0);
  expect(m!.visibleText, `${tag}: индикатор говорит «идёт»`).toContain('идёт');
  expect(m!.clipped, `${tag}: видимый текст не обрезан (слово читается целиком)`).toBe(false);
  expect(m!.titleAttr, `${tag}: title держит полную форму (секунды и счёт — там)`).toMatch(/идёт · \d+ с · \d+ (действие|действия|действий)/);
  expect(m!.reachable, `${tag}: индикатор не перекрыт другим элементом`).toBe(true);
  if (m!.ctx) expect(m!.ctx.reachable, `${tag}: Ctx доступна клику во время хода`).toBe(true);
  if (fullForm) {
    expect(m!.visibleText, `${tag}: на широкой строке видна полная форма`).toMatch(/идёт · \d+ с/);
    expect(m!.visibleText, `${tag}: полная форма считает действия`).toMatch(/\d+ (действие|действия|действий)/);
    expect(m!.titleAttr, `${tag}: title совпадает с видимым текстом`).toBe(m!.visibleText);
  } else {
    expect(m!.visibleText, `${tag}: на мобиле видимая форма — короткая «идёт»`).toBe('идёт');
  }
}

// c1 «не перекрывает имя, Ctx и действия»: пересечения бокса индикатора с пилюлей Ctx,
// действиями правого кластера и другими слотами мета-строки — собираются как данные
// (в протокол) и утверждаются в конце теста: все замеры размера успеют сняться.
// Пересечение — по ВИДИМЫМ боксам (vis): то, что реально нарисовано. Сосед, обрезанный
// overflow:hidden предка (на 360 — левый край Ctx в «контейнере уступания»), в пустом
// для пользователя месте перекрытия не даёт; сырые боксы соседей остаются в протоколе.
// Прежний красный кейс (текст индикатора 120.8 px поверх видимой Ctx 153..196) красен
// и так: там пересечение видимых боксов 43 px.
function collectOverlaps(m: TurnMeasure): Array<{ with: string; box: unknown }> {
  const out: Array<{ with: string; box: unknown }> = [];
  const me = m.visBox ?? m.box;
  if (m.ctx && m.ctx.vis && intersects(me, m.ctx.vis)) out.push({ with: 'ctx', box: m.ctx });
  for (const b of m.clusterBtns) if (b.vis && b.vis.w > 0 && b.vis.h > 0 && intersects(me, b.vis)) out.push({ with: b.aria, box: b });
  for (const k of m.rowKids) if (k.text !== '' && k.vis && intersects(me, k.vis)) out.push({ with: k.text, box: k });
  return out;
}

// c1: 360 и 390 — обычный чат с персоной (длинное имя), история и Ctx; удержанный ход:
// индикатор видимый, меты не пересекает; Ctx открывается кликом и клавиатурой; шапка
// 56+1 px одной строкой; после финала индикатор исчезает и прежняя мета возвращается.
for (const vp of [MOBILE360, MOBILE390]) {
  test(`${vp.width}: обычный чат с персоной — видимый индикатор при удержанном ходе, возврат меты после финала`, async ({ page }) => {
    const errors = collectConsoleErrors(page);
    await openChat(page, vp, chatMain);
    await ensureHistory(page);

    await startHeldTurn(page);
    let overlaps: Array<{ with: string; box: unknown }> = [];
    try {
      const m = await measureTurn(page);
      record(`${vp.width}-ход-индикатор`, m);
      assertIndicatorVisible(m!, `${vp.width}`, false);
      overlaps = collectOverlaps(m!);
      record(`${vp.width}-ход-пересечения`, overlaps);
      // состав строки при живом ходе на мобиле: индикатор резервирует место, второстепенное
      // уступает (это поведение правки) — фиксируем факт: что в строке, что в title
      const nameInRow = m!.rowKids.some(k => k.text.includes(CHAT_NAME_LONG));
      const zoneInRow = m!.rowKids.some(k => /Глобальн/i.test(k.text));
      record(`${vp.width}-ход-состав-строки`, { nameInRow, zoneInRow, rowTitle: m!.rowTitle, rowKids: m!.rowKids.map(k => k.text) });
      // имя либо целиком в строке без пересечения, либо целиком вытеснено в title — полуневидимости нет
      if (!nameInRow) {
        expect(m!.rowTitle ?? '', `на ${vp.width} вытесненное имя читается в title строки`).toContain(CHAT_NAME_LONG);
      }

      const head = await measureHeader(page);
      record(`${vp.width}-ход-шапка`, head);
      expect(head, 'шапка найдена').not.toBeNull();
      expect(head!.toolbarMinHeight, 'тулбар — min-height 56 px').toBe('56px');
      expect(head!.flexWrap, 'тулбар компакта — без переноса').toBe('nowrap');
      expect(isSingleRow(head!), 'дети тулбара в одной строке (второго ряда нет)').toBe(true);
      expect(head!.edgeHeight, 'в обычном чате кромки фичи нет').toBeNull();
      expect(head!.total, `высота шапки — 56 px плюс обычная линия (≤57), не второй ряд`).toBeLessThanOrEqual(57);

      // Ctx открывается кликом и клавиатурой прямо во время хода
      const byClick = await openCtxPopover(page, false);
      expect(byClick.pop, `поповер Ctx открылся кликом на ${vp.width}`).not.toBeNull();
      expect(byClick.pop!.hasContextRow, 'в поповере есть строка «Контекст»').toBe(true);
      const byKey = await openCtxPopover(page, true);
      expect(byKey.pop, `поповер Ctx открылся с клавиатуры на ${vp.width}`).not.toBeNull();
      expect(byKey.pop!.hasContextRow, 'поповер с клавиатуры — существующий').toBe(true);

      await page.screenshot({ path: path.join(OUT, `${String(vp.width)}-turn-held-${String(vp.width)}.png`) });
    } finally {
      await releaseHeldTurn(page);
    }

    // после финала: индикатора нет, прежняя мета (имя и зона) вернулась в строку
    const after = await measureTurn(page);
    record(`${vp.width}-после-финала`, after);
    expect(after, `после финала индикатор исчез на ${vp.width}`).toBeNull();
    const head2 = await measureHeader(page);
    const metaText = (head2?.rows ?? []).map(r => r.text).join(' ') + ' ' + (head2?.cluster?.kids ?? []).map(k => k.text).join(' ');
    const metaReturned = await page.evaluate((name: string) => {
      const st = document.querySelector('[data-testid="chat-turn-status"]');
      const row = st?.parentElement;
      if (row) return { inRow: (row.textContent ?? '').includes(name), title: row.getAttribute('title') };
      // строки хода больше нет — ищем имя в мета-строке шапки (любой flex-строке под заголовком)
      const panel = document.querySelector('[data-testid="chat-panel"]');
      const hit = panel && (panel.textContent ?? '').includes(name);
      return { inRow: !!hit, title: null };
    }, CHAT_NAME_LONG);
    record(`${vp.width}-возврат-меты`, { metaReturned, metaText });
    expect(metaReturned.inRow, `прежняя мета (имя чата) вернулась в строку на ${vp.width}`).toBe(true);
    expect(await page.evaluate(() => {
      const rows = Array.from(document.querySelectorAll('div')).filter(d => (d.textContent ?? '').includes('Глобальн'));
      return rows.length > 0;
    }), `зона персоны снова в шапке на ${vp.width}`).toBe(true);

    // c1 «не перекрывает имя, Ctx и действия» — собирается в итоговый тест
    findings.push(...overlaps.map(o => ({ where: `${vp.width} чат с персоной`, ...o })));

    await page.screenshot({ path: path.join(OUT, `${String(vp.width)}-after-final-${String(vp.width)}.png`) });
    expect(appErrors(errors), 'в консоли нет ошибок приложения').toEqual([]);
  });
}

// c1: «простой чат без меты» (штатный личный помощник, меты в строке при ходе не остаётся):
// при удержанном ходе индикатор всё равно видимый, в строке остаётся только он
// (зона+имя — в title); после финала индикатора нет.
test('360: простой чат — при ходе в строке только индикатор, меты не остаётся', async ({ page }) => {
  const errors = collectConsoleErrors(page);
  await openChat(page, MOBILE360, chatPlain);
  await ensureHistory(page);

  await startHeldTurn(page);
  try {
    const m = await measureTurn(page);
    record('360-без-меты-индикатор', m);
    assertIndicatorVisible(m!, '360 без меты', false);
    // мета вытесняется вся: в строке один индикатор, зона+имя — в title строки
    expect(m!.rowKids, 'кроме индикатора слотов меты в строке не остаётся').toHaveLength(0);
    expect(m!.rowTitle ?? '', 'зона и имя вытеснены в title строки').toContain('Глобальн');
    const head = await measureHeader(page);
    record('360-без-меты-шапка', head);
    expect(head, 'шапка найдена').not.toBeNull();
    expect(isSingleRow(head!), 'одна строка').toBe(true);
    expect(head!.total, 'высота ≤57').toBeLessThanOrEqual(57);
    await page.screenshot({ path: path.join(OUT, '360-plain-turn.png') });
    const overlaps = collectOverlaps(m!);
    record('360-без-меты-пересечения', overlaps);
    findings.push(...overlaps.map(o => ({ where: '360 простой чат', ...o })));
  } finally {
    await releaseHeldTurn(page);
  }
  expect(await measureTurn(page), 'после финала индикатора нет').toBeNull();
  expect(appErrors(errors), 'в консоли нет ошибок приложения').toEqual([]);
});

// c2: 800 (планшет) — в активном обычном чате статус И прежние сведения (имя, зона)
// в самой строке, не в title: на планшете бюджет мета-строки не действует (551fed81a).
test('800: активный чат с персоной — статус, имя и зона в строке, не в title', async ({ page }) => {
  const errors = collectConsoleErrors(page);
  await openChat(page, TABLET800, chatMain);
  await ensureHistory(page);

  await startHeldTurn(page);
  try {
    const m = await measureTurn(page);
    record('800-ход-индикатор', m);
    assertIndicatorVisible(m!, '800', true);
    const nameInRow = m!.rowKids.find(k => k.text.includes(CHAT_NAME_LONG));
    const zoneInRow = m!.rowKids.find(k => /Глобальн/i.test(k.text));
    record('800-состав-строки', { rowTitle: m!.rowTitle, rowKids: m!.rowKids.map(k => k.text) });
    expect(nameInRow, 'имя чата на 800 в самой строке').toBeTruthy();
    expect(zoneInRow, 'зона персоны на 800 в самой строке').toBeTruthy();
    expect(m!.rowTitle, 'мету на 800 не прячут в title строки').toBeFalsy();
    // видимая ширина имени на 800 — не обрезка в ноль
    expect(nameInRow!.w, 'имя на 800 имеет реальную ширину').toBeGreaterThan(50);
    const head = await measureHeader(page);
    record('800-шапка', head);
    expect(head, 'шапка найдена').not.toBeNull();
    expect(isSingleRow(head!), 'дети тулбара в одной строке').toBe(true);
    await page.screenshot({ path: path.join(OUT, '800-turn-held.png') });
    const overlaps = collectOverlaps(m!);
    record('800-пересечения', overlaps);
    findings.push(...overlaps.map(o => ({ where: '800 чат с персоной', ...o })));
  } finally {
    await releaseHeldTurn(page);
  }
  expect(await measureTurn(page), 'после финала индикатора нет').toBeNull();
  expect(appErrors(errors), 'в консоли нет ошибок приложения').toEqual([]);
});

// c2: сценарий с .md-агентом. Слот агента живёт только без персоны (ChatHeaderBar.tsx:1757),
// а без собеседника ход на этом стенде не проходит (болен живой CLI — проверяется здесь же,
// «индикатор пришедший»). Поэтому: явный чат без персоны с agentName, ход через REST-канал;
// если ход дошёл до страницы — агент должен быть в строке, не в title; если нет — случай
// остаётся непроверенным и это зафиксировано явно.
test('800: чат с .md-агентом без собеседника — ход через REST, агент в строке', async ({ page }) => {
  const errors = collectConsoleErrors(page);
  const s = await client.post<{ id: string }>(`/api/projects/${projectId}/sessions`, {
    name: `${PREFIX}агент-без-персоны`, model: MOCK_MODEL, agentName: AGENT_NAME,
  });
  const cleared = await client.post<any>(`/api/projects/${projectId}/sessions/${s.id}/persona`, { personaId: '', agentName: AGENT_NAME });
  record('агент-personaId', cleared?.personaId ?? null);

  await mock.post('/mock/hold', { data: { on: true } });
  let arrived = false;
  try {
    const sent = await request.post(`/api/sessions/${s.id}/messages`, {
      headers: { Authorization: `Bearer ${token}` },
      data: { text: 'Служебный ход: .md-агент без собеседника', wait: 'none' },
    });
    record('агент-send', { status: sent.status(), body: (await sent.text()).slice(0, 200) });
    console.log('ход без собеседника:', sent.status(), (await sent.text()).slice(0, 120));
    expect(sent.ok(), 'ход принят сервером').toBeTruthy();
    await openChat(page, TABLET800, s.id);
    const status = page.locator('[data-testid="chat-turn-status"]');
    arrived = await status.waitFor({ state: 'attached', timeout: 30_000 }).then(() => true).catch(() => false);
    record('агент-индикатор-пришедший', arrived);
    if (arrived) {
      await page.waitForTimeout(1500);
      const m = await measureTurn(page);
      record('800-агент-индикатор', m);
      assertIndicatorVisible(m!, '800 агент', true);
      const agentInRow = m!.rowKids.find(k => k.text.includes(AGENT_NAME));
      record('800-агент-состав', { rowTitle: m!.rowTitle, rowKids: m!.rowKids.map(k => k.text) });
      expect(agentInRow, `${AGENT_NAME} на 800 в самой строке, не в title`).toBeTruthy();
      expect(m!.rowTitle, 'агента на 800 не прячут в title строки').toBeFalsy();
      await page.screenshot({ path: path.join(OUT, '800-agent-held.png') });
      const overlaps = collectOverlaps(m!);
      record('800-агент-пересечения', overlaps);
      findings.push(...overlaps.map(o => ({ where: '800 чат с .md-агентом', ...o })));
    } else {
      // ход не дошёл до страницы: состояние шапки без хода — только фиксация, не проверка
      const head = await measureHeader(page);
      record('800-агент-шапка-без-хода', head);
      await page.screenshot({ path: path.join(OUT, '800-agent-no-turn.png') });
    }
  } finally {
    await mock.post('/mock/hold', { data: { on: false } });
    await mock.post('/mock/release', {});
  }
  expect(appErrors(errors), 'в консоли нет ошибок приложения').toEqual([]);
});

// c2: чат фичи на 360/390 — один подзаголовок, 56+2 px; индикатора хода в шапке нет
// даже при активном ходе (в чате фичи он не монтируется, ChatHeaderBar.tsx:1661-1662).
test('360 и 390: чат фичи — один подзаголовок, 58 px, индикатора нет даже при ходе', async ({ page }) => {
  const errors = collectConsoleErrors(page);
  expect(featureChatId, 'чат фичи создан исполнителем шага').toBeTruthy();
  for (const vp of [MOBILE360, MOBILE390]) {
    await openChat(page, vp, featureChatId);
    const head = await measureHeader(page);
    record(`${vp.width}-чат-фичи`, head);
    expect(head, 'шапка найдена').not.toBeNull();
    expect(head!.toolbarMinHeight, 'тулбар — 56 px').toBe('56px');
    expect(head!.edgeHeight, 'кромка фичи — 2 px').toBe(2);
    expect(head!.total, 'высота с кромкой — 58 px').toBe(58);
    const subCount = await page.locator('[data-testid="feature-chat-subtitle"]').count();
    expect(subCount, 'подзаголовок фичи — один').toBe(1);
    expect(await page.locator('[data-testid="chat-turn-status"]').count(), 'индикатора хода в шапке чата фичи нет').toBe(0);
    await page.screenshot({ path: path.join(OUT, `${String(vp.width)}-feature-chat.png`) });
  }

  // активный ход в чате фичи на мок-движке — индикатор в шапке всё равно не появляется
  let modelSwitched = false;
  for (let i = 0; i < 12 && !modelSwitched; i++) {
    try { await client.put(`/api/projects/${projectId}/sessions/${featureChatId}`, { model: MOCK_MODEL }); modelSwitched = true; }
    catch { await new Promise(r => setTimeout(r, 5_000)); }
  }
  expect(modelSwitched, 'модель чата фичи переведена на мок-движок').toBe(true);
  await mock.post('/mock/hold', { data: { on: true } });
  try {
    const sent = await request.post(`/api/sessions/${featureChatId}/messages`, {
      headers: { Authorization: `Bearer ${token}` },
      data: { text: 'Служебный ход: проверка отсутствия индикатора в чате фичи', wait: 'none' },
    });
    console.log('ход чата фичи:', sent.status(), (await sent.text()).slice(0, 120));
    expect(sent.ok(), 'ход принят').toBeTruthy();
    await page.waitForTimeout(4000); // ход идёт (hold) — шапка уже отрисована
    const cnt = await page.locator('[data-testid="chat-turn-status"]').count();
    record('чат-фичи-индикатор-при-ходе', cnt);
    expect(cnt, 'при активном ходе индикатора в шапке чата фичи нет').toBe(0);
    const subCount = await page.locator('[data-testid="feature-chat-subtitle"]').count();
    expect(subCount, 'подзаголовок фичи остаётся один').toBe(1);
  } finally {
    await mock.post('/mock/hold', { data: { on: false } });
    await mock.post('/mock/release', {});
  }
  expect(appErrors(errors), 'в консоли нет ошибок приложения').toEqual([]);
});

// c2: 1280 — поведение прежнее: кластер умеет перенос, Ctx и действия доступны;
// при удержанном ходе индикатор видимый и «Стоп» на месте (размер не изменился).
test('1280: десктоп без регрессии — индикатор видимый, «Стоп» и действия на месте', async ({ page }) => {
  const errors = collectConsoleErrors(page);
  await openChat(page, DESKTOP, chatMain);
  await ensureHistory(page);

  await startHeldTurn(page);
  try {
    const m = await measureTurn(page);
    record('1280-ход-индикатор', m);
    assertIndicatorVisible(m!, '1280', true);
    const nameInRow = m!.rowKids.some(k => k.text.includes(CHAT_NAME_LONG));
    const zoneInRow = m!.rowKids.some(k => /Глобальн/i.test(k.text));
    record('1280-состав-строки', { nameInRow, zoneInRow, rowTitle: m!.rowTitle });
    expect(nameInRow, 'на десктопе имя остаётся в строке (бюджет не действует)').toBe(true);
    expect(zoneInRow, 'на десктопе зона остаётся в строке').toBe(true);
    expect(m!.rowTitle, 'на десктопе мету не прячут в title').toBeFalsy();

    const stop = page.getByRole('button', { name: 'Остановить' });
    expect(await stop.count(), 'кнопка «Стоп» на месте').toBe(1);
    const stopBox = await stop.first().boundingBox();
    expect(stopBox, '«Стоп» — реальный элемент').not.toBeNull();
    expect(stopBox!.height, '«Стоп» не схата (≥20 px, как в предыдущей приёмке)').toBeGreaterThanOrEqual(20);

    const ctxBtn = m!.clusterBtns.find(b => (b.aria ?? '').includes('— нажмите для деталей'));
    expect(ctxBtn, 'Ctx на десктопе на месте').toBeTruthy();
    expect(ctxBtn!.reachable, 'Ctx доступна клику на 1280').toBe(true);
    expect(ctxBtn!.w, 'Ctx — реальный непустой элемент').toBeGreaterThan(20);
    const others = m!.clusterBtns.filter(b => !(b.aria ?? '').includes('— нажмите для деталей') && b.w > 0);
    expect(others.length, 'действия на десктопе есть').toBeGreaterThan(0);
    expect(others.filter(b => !b.reachable), 'перекрытых действий нет').toHaveLength(0);

    await page.screenshot({ path: path.join(OUT, '1280-turn-held.png') });
    const overlaps = collectOverlaps(m!);
    record('1280-пересечения', overlaps);
    findings.push(...overlaps.map(o => ({ where: '1280 десктоп', ...o })));
  } finally {
    await releaseHeldTurn(page);
  }
  expect(await measureTurn(page), 'после финала индикатора нет').toBeNull();
  expect(appErrors(errors), 'в консоли нет ошибок приложения').toEqual([]);
});

// c2: чат фичи на 1280 — строка фичи с счётом и сроком, название режется первым,
// слово состояния не сжимается (кейс предыдущей приёмки без изменений — регрессии нет).
test('1280: чат фичи — счёт и срок видны, название режется первым, слово состояния не сжимается', async ({ page }) => {
  const errors = collectConsoleErrors(page);
  await openChat(page, DESKTOP, featureChatId);
  await page.locator('[data-testid="feature-chat-subtitle"]').first().waitFor({ state: 'visible', timeout: 30_000 });
  const sub = page.locator('[data-testid="feature-chat-subtitle"]');
  expect(await sub.count(), 'подзаголовок фичи в шапке есть').toBe(1);
  const count = page.locator('[data-testid="feature-subtitle-count"]');
  expect(await count.count(), 'счёт виден').toBe(1);
  const countText = (await count.first().innerText()).trim();
  console.log('счёт/срок в строке фичи:', JSON.stringify(countText));
  expect(countText, 'счёт непустой').not.toBe('');
  const name = page.locator('[data-testid="feature-subtitle-name"]').first();
  const word = page.locator('[data-testid="feature-subtitle-word"]').first();
  if (await name.count()) {
    const nm = await name.evaluate(el => ({ sw: el.scrollWidth, cw: el.clientWidth, text: (el.textContent ?? '').trim() }));
    expect(nm.sw, 'длинное название обрезается (scrollWidth > clientWidth)').toBeGreaterThan(nm.cw);
  }
  if (await word.count()) {
    const wm = await word.evaluate(el => ({ sw: el.scrollWidth, cw: el.clientWidth, text: (el.textContent ?? '').trim() }));
    expect(wm.sw, 'слово состояния не сжимается').toBeLessThanOrEqual(wm.cw + 1);
  }
  await page.screenshot({ path: path.join(OUT, '1280-feature-chat.png') });
  expect(appErrors(errors), 'в консоли нет ошибок приложения').toEqual([]);
});

// c1/c2 «не перекрывает имя, Ctx и действия» — итог по всем замеренным размерам:
// ни одного пересечения бокса индикатора с Ctx, действиями кластера или слотами строки.
test('итог: индикатор хода нигде не перекрывает Ctx, действия и слоты мета-строки', async () => {
  expect(findings, `пересечения индикатора: ${JSON.stringify(findings)}`).toHaveLength(0);
});
