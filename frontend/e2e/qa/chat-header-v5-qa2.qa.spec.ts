import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import { api, collectConsoleErrors, login, type Api } from './helpers';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// Вера · QA-2 «Шапка чата V5+» (задача 3a536185) — повторная приёмка после ревью двух правок:
//   384e9b980 — дефект e20cf9d5: раздельные тач-зоны «Назад» и имени в мобильной шапке;
//   9793bda71 — дефект 04277468: кромка фичи — абсолютная полоса на нижней кромке шапки.
// Кандидат — 9793bda71 (HEAD ветки feat/chat-header-v5).
//
// Фикстура состояний — .qa/chat-header-v5-qa2-fixture.py → .qa/chat-header-v5-qa2-fixture.json:
// состояния фичи («не начата», «закрыта без мержа» 50 % / 0 % / без знаменателя, «смержена»,
// «ждёт согласия на мерж», «на паузе», «ждёт вас»), чат исполнителя (тихая ссылка), чат двух
// фичей (переключатель «1/N ›»), чат с персоной, групповой чат. Состояния — контролируемые
// данные тестового стенда: правка tasks.json/sessions.json при остановленном бэке (состояние
// выводится из полей задач: FeatureStates, FeatureProjector.ComputeState, FeatureStepAccounting).
//
// Живой ход для индикатора — подставной движок audit-mock-engine.mjs (:18111) и провайдер «qam»
// (backend/ClaudeHomeServer/appsettings.Local.json), модель чата qa-mock-model.
// Присутствие в DOM не считается видимостью: видимость = ненулевой бокс и elementFromPoint по центру.

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, '../../..');
const OUT = resolve(REPO, '.cc-attachments/qa-chat-header-v5-qa2');
const FIXTURE_PATH = resolve(HERE, '../../../.qa/chat-header-v5-qa2-fixture.json');
if (!existsSync(FIXTURE_PATH)) {
  throw new Error(`Нет фикстуры ${FIXTURE_PATH}: python3 .qa/chat-header-v5-qa2-fixture.py create|patch …`);
}
const FIXTURE = JSON.parse(readFileSync(FIXTURE_PATH, 'utf8'));
const MOCK = 'http://127.0.0.1:18111';
const MOCK_MODEL = 'qa-mock-model';

const DESKTOP = { width: 1280, height: 900 };
const W390 = { width: 390, height: 844 };
const W360 = { width: 360, height: 780 };

const measurements: Record<string, unknown> = {};
const record = (key: string, value: unknown) => { measurements[key] = value; console.log(key, JSON.stringify(value)); };

let request: APIRequestContext;
let mockApi: APIRequestContext;
let token: string;
let client: Api;
let created: Array<() => Promise<unknown>> = [];

// mode default: падение одного сценария не должно прятать замеры остальных
test.describe.configure({ mode: 'default' });

test.beforeAll(async ({ playwright, baseURL }) => {
  request = await playwright.request.newContext({ baseURL });
  mockApi = await playwright.request.newContext({ baseURL: MOCK });
  token = await login(request);
  client = api(request, token);
  mkdirSync(OUT, { recursive: true });
});

test.afterAll(async () => {
  try { await mockApi?.post('/mock/hold', { data: { on: false } }); await mockApi?.post('/mock/release', {}); } catch { /* мок мог быть остановлен */ }
  try { writeFileSync(resolve(OUT, 'measurements.json'), JSON.stringify(measurements, null, 2)); } catch { /* протокол не критерий */ }
  for (const undo of created.reverse()) { try { await undo(); } catch { /* best-effort */ } }
  await request?.dispose();
  await mockApi?.dispose();
});

async function openChat(page: Page, chatId: string, vp: { width: number; height: number }, theme: 'light' | 'dark', personal = false) {
  await page.setViewportSize(vp);
  await page.addInitScript(t => localStorage.setItem('cc_token', t as string), token);
  await page.addInitScript(t => localStorage.setItem('theme-mode', t as string), theme);
  // переход только по хэшу не перечитывает диплинк — грузим документ заново
  await page.goto(`/?qa=${Date.now()}/${personal ? '#/chats/' : `#/project/${FIXTURE.projectId}/chat/`}${chatId}`);
  await page.locator('[data-testid="chat-title"]').waitFor({ state: 'visible', timeout: 60_000 });
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  for (const btn of await page.locator('[data-testid="toast"] button[title="Закрыть"]').all()) {
    await btn.click().catch(() => undefined);
  }
}

type Box = { x: number; y: number; w: number; h: number };
const overlapX = (a: Box, b: Box) => Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x));

// Замер шапки — по фактическому рендеру (в продукте высота держится содержимым, min-height не выставляется).
async function measure(page: Page) {
  return page.evaluate(() => {
    const panel = document.querySelector('[data-testid="chat-panel"]');
    const title = document.querySelector('[data-testid="chat-title"]') as HTMLElement | null;
    if (!panel || !title) return null;
    let header: HTMLElement | null = null;
    for (let el = title.parentElement; el && el !== panel && el !== document.body; el = el.parentElement) {
      const h = el.getBoundingClientRect().height;
      if (h <= 200 && (!header || h > header.getBoundingClientRect().height)) header = el;
    }
    if (!header) return null;
    let toolbar: HTMLElement | null = null;
    for (const el of Array.from(header.querySelectorAll('div'))) {
      const h = el.getBoundingClientRect().height;
      if (!toolbar || h > toolbar.getBoundingClientRect().height) toolbar = el as HTMLElement;
    }
    const rect = (e: Element) => e.getBoundingClientRect();
    const canvas = document.createElement('canvas').getContext('2d')!;
    const px = (color: string) => { canvas.clearRect(0, 0, 1, 1); canvas.fillStyle = color; canvas.fillRect(0, 0, 1, 1); return [...canvas.getImageData(0, 0, 1, 1).data].slice(0, 3).join(','); };
    const lum = (c: string) => px(c).split(',').map(Number).map(b => b / 255)
      .map(s => s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4)
      .reduce((sum, s, i) => sum + s * [0.2126, 0.7152, 0.0722][i], 0);
    const bgOf = (el: Element | null): string => {
      for (let e = el; e; e = e.parentElement) {
        const c = getComputedStyle(e).backgroundColor;
        if (c && c !== 'rgba(0, 0, 0, 0)' && c !== 'transparent') return c;
      }
      return 'rgb(255, 255, 255)';
    };
    const tl = lum(getComputedStyle(title).color), bl = lum(bgOf(header));
    const ratio = (Math.max(tl, bl) + 0.05) / (Math.min(tl, bl) + 0.05);
    const edge = document.querySelector('[data-testid="chat-feature-edge"]') as HTMLElement | null;
    const acc = document.querySelector('[data-testid="feature-bar-accepted"]') as HTMLElement | null;
    const rest = document.querySelector('[data-testid="feature-bar-notCreated"]') as HTMLElement | null;
    const link = document.querySelector('[data-testid="feature-chat-link"]') as HTMLElement | null;
    const cs = getComputedStyle(document.documentElement);
    const tokenPx = (name: string) => px(cs.getPropertyValue(name).trim());
    // Видимость элемента: ненулевой бокс и непрозрачный отрисованный фон. elementFromPoint не
    // годится для кромки: она pointer-events:none и в hit-тесте её нет (макет .v5-edge).
    const visible = (el: Element | null) => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      if (r.width < 1 || r.height < 1) return false;
      const s = getComputedStyle(el);
      return s.display !== 'none' && s.visibility !== 'hidden' && Number(s.opacity) > 0;
    };
    // Интерактивные цели правого кластера и ряда идентичности — то, что меряем на пересечения
    const controls = Array.from(document.querySelectorAll<HTMLElement>(
      '[data-testid="chat-panel"] header button, [data-testid="chat-panel"] [role="button"], [data-testid="chat-panel"] a'))
      .filter(el => visible(el))
      .map(el => ({
        ...box(el),
        label: el.getAttribute('aria-label') ?? el.getAttribute('title') ?? (el.textContent ?? '').trim().slice(0, 40),
      }));
    function box(e: Element): Box {
      const r = e.getBoundingClientRect();
      return { x: Math.round(r.x * 10) / 10, y: Math.round(r.y * 10) / 10, w: Math.round(r.width * 10) / 10, h: Math.round(r.height * 10) / 10 };
    }
    return {
      height: Math.round(rect(header).height * 10) / 10,
      width: Math.round(rect(header).width * 10) / 10,
      ratio,
      titleText: title.textContent ?? '',
      titleIsLink: !!title.closest('a, button'),
      titleLabel: (title.closest('a, button') ?? title).getAttribute('aria-label') ?? '',
      toolbarH: toolbar ? Math.round(rect(toolbar).height * 10) / 10 : null,
      edgeH: edge ? Math.round(rect(edge).height * 10) / 10 : null,
      edgeBottomMinusHeaderBottom: edge ? Math.round((rect(edge).bottom - rect(header).bottom) * 10) / 10 : null,
      edgeWidthMinusHeaderWidth: edge ? Math.round((rect(edge).width - rect(header).width) * 10) / 10 : null,
      edgeVisible: visible(edge),
      accW: acc ? Math.round(rect(acc).width * 10) / 10 : null,
      restW: rest ? Math.round(rect(rest).width * 10) / 10 : null,
      accColor: acc ? px(getComputedStyle(acc).backgroundColor) : null,
      linkText: link?.textContent ?? '',
      aria: link?.getAttribute('aria-label') ?? (title.closest('a, button') ?? title).getAttribute('aria-label') ?? '',
      cInfo: tokenPx('--c-info'), cWarning: tokenPx('--c-warning'), cPlan: tokenPx('--c-plan'),
      cSuccess: tokenPx('--c-success'), cTextMuted: tokenPx('--c-text-muted'),
      controls,
    };
  });
}
// Шум сети (прерванные переходы, мой offline, ожидаемые 4xx на отказанных запросах) — не дефект
// страницы: в отчёт идут только настоящие ошибки страницы (скрипты, состояние, exceptions).
const realErrors = (e: string[]) => e.filter(x =>
  !/net::ERR_(NETWORK_CHANGED|ABORTED|FAILED)/.test(x) && !/Failed to load resource/.test(x));

async function titleLine(page: Page) {
  return (await page.locator('[data-testid="chat-title"]').textContent()) ?? '';
}

// ── c1 · тач-цели мобильной шапки после правки 384e9b980 ─────────────────────────────────

test('c1 · 390: тач-цели «Назад» и аватара персоны — обе ≥40×40, пересечения нет, действия свои', async ({ page }) => {
  const errors = collectConsoleErrors(page);
  await openChat(page, FIXTURE.personaChatId, W390, 'light');
  const back = page.locator('button[title="Назад к списку"]');
  const avatar = page.locator('button[aria-label^="Карточка персоны"]');
  await expect.soft(back, 'кнопка «Назад к списку» есть').toBeVisible();
  await expect.soft(avatar, 'тач-цель аватара персоны есть').toBeVisible();
  const bb = (await back.boundingBox())!;
  const ab = (await avatar.boundingBox())!;
  const inter = overlapX({ x: bb.x, y: bb.y, w: bb.width, h: bb.height }, { x: ab.x, y: ab.y, w: ab.width, h: ab.height });
  record('390.тач-цели', { back: bb, avatar: ab, пересечениеPx: inter });
  expect.soft(bb.width >= 40 && bb.height >= 40, `«Назад» ≥40×40 (${bb.width}×${bb.height})`).toBe(true);
  expect.soft(ab.width >= 40 && ab.height >= 40, `аватар ≥40×40 (${ab.width}×${ab.height})`).toBe(true);
  expect.soft(inter, `пересечение тач-целей (дефект e20cf9d5): ${inter} px`).toBe(0);

  // каждое действие своё: аватар → карточка персоны, «Назад» → список чатов
  await avatar.click();
  await expect.soft(page, 'клик по аватару ведёт к карточке персоны').toHaveURL(/#\/project\/[^/]+\/persona\//);
  await openChat(page, FIXTURE.personaChatId, W390, 'light');
  await back.click();
  // «Назад» в проектном чате — возврат к сайдбару (WorkspacePage.tsx:2755 backFromChat):
  // адрес перестаёт быть чатом, список чатов виден
  await expect.soft(page, '«Назад» уходит из чата к списку').not.toHaveURL(new RegExp(`/chat/${FIXTURE.personaChatId}`), { timeout: 15_000 });
  await expect.soft(page.getByText('qa-chv5q2-обычный', { exact: true }).first(), 'список чатов открыт').toBeVisible({ timeout: 15_000 });
  expect(realErrors(errors), 'ошибок консоли нет').toEqual([]);
});

test('c1 · 360 и 390: индикатор хода остаётся видимым (живой ход на мок-движке)', async ({ page }) => {
  const chat = await client.post<{ id: string }>(`/api/projects/${FIXTURE.projectId}/sessions`, {
    name: 'qa-chv5q2-ход для индикатора', model: MOCK_MODEL, personaId: FIXTURE.personaIds[0],
  });
  created.push(() => client.del(`/api/projects/${FIXTURE.projectId}/sessions/${chat.id}`));
  await mockApi.post('/mock/hold', { data: { on: true } });
  try {
    for (const vp of [W360, W390]) {
      await openChat(page, chat.id, vp, 'light');
      const composer = page.locator('textarea').first();
      await composer.waitFor({ state: 'visible', timeout: 60_000 });
      await composer.fill('Повторная приёмка шапки: удержанный ход');
      await page.locator('[data-composer-send]').click();
      const status = page.locator('[data-testid="chat-turn-status"]');
      await expect.soft(status, `индикатор хода появился (${vp.width})`).toBeVisible({ timeout: 30_000 });
      const m = (await measure(page))!;
      const box = await status.boundingBox();
      const visible = !!box && box.width >= 10 && box.height >= 10 &&
        await page.evaluate(([x, y]: number[]) => {
          const at = document.elementFromPoint(x, y);
          const el = document.querySelector('[data-testid="chat-turn-status"]');
          return !!at && !!el && (el === at || el.contains(at) || at.contains(el));
        }, [box!.x + box!.width / 2, box!.y + box!.height / 2]);
      record(`${vp.width}.индикатор`, { box, visible, текст: await status.getAttribute('title'), высотаШапки: m.height });
      expect.soft(visible, `индикатор реально виден (${vp.width})`).toBe(true);
      expect.soft(m.height, `шапка не выросла из-за индикатора (${vp.width})`).toBeLessThanOrEqual(58);
      // индикатор не наезжает на имя чата
      // индикатор не наезжает на имя чата: пересечение двухмерное (строки шапки стоят
      // друг под другом, горизонтальное совпадение x — норма, а не наезд)
      const title = await page.locator('[data-testid="chat-title"]').boundingBox();
      if (box && title) {
        const ox = Math.max(0, Math.min(box.x + box.width, title.x + title.width) - Math.max(box.x, title.x));
        const oy = Math.max(0, Math.min(box.y + box.height, title.y + title.height) - Math.max(box.y, title.y));
        record(`${vp.width}.индикатор.имя`, { ox, oy });
        expect.soft(ox > 0 && oy > 0, `индикатор не перекрывает имя (${vp.width}): ${ox}×${oy}`).toBe(false);
      }
      await page.locator('[data-testid="chat-turn-status"]').waitFor({ state: 'detached', timeout: 60_000 }).catch(() => undefined);
    }
  } finally {
    await mockApi.post('/mock/hold', { data: { on: false } });
    await mockApi.post('/mock/release', {});
  }
});

test('c1 · 390: групповой чат — стек участников на месте, целей с пересечением и <40 нет', async ({ page }) => {
  const errors = collectConsoleErrors(page);
  await openChat(page, FIXTURE.groupChatId, W390, 'light', true);
  const m = (await measure(page))!;
  const stack = await page.locator('[aria-label^="Участники чата"]').count();
  record('390.группа', { шапка: m.height, целей: m.controls.length, стек: stack, цели: m.controls });
  expect.soft(m.height, 'высота шапки группового чата на 390 — 56').toBe(56);
  expect.soft(stack, 'стек участников группы в шапке есть').toBeGreaterThan(0);
  const small = m.controls.filter(c => c.w < 40 || c.h < 40);
  const crossed: string[] = [];
  for (let i = 0; i < m.controls.length; i++) {
    for (let j = i + 1; j < m.controls.length; j++) {
      const a = m.controls[i], b = m.controls[j];
      const ox = Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x));
      const oy = Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));
      if (ox > 0 && oy > 0) crossed.push(`${a.label} × ${b.label} (${Math.round(ox * 10) / 10}×${Math.round(oy * 10) / 10})`);
    }
  }
  expect.soft(small.map(c => `${c.label} ${c.w}×${c.h}`), 'цели меньше 40×40').toEqual([]);
  expect.soft(crossed, 'пересекающихся тач-целей нет').toEqual([]);
  expect(realErrors(errors), 'ошибок консоли нет').toEqual([]);
});

// ── c2 · блок шапки после правки 9793bda71 ───────────────────────────────────────────────

test('c2 · 1280 и 390, обе темы: блок шапки ключевого и связанного чата 76/56, кромка в нижних 2 px', async ({ page }) => {
  const errors = collectConsoleErrors(page);
  for (const [width, vp, want] of [[1280, DESKTOP, 76], [390, W390, 56]] as const) {
    for (const theme of ['light', 'dark'] as const) {
      for (const [kind, chatId] of [['ключевой', FIXTURE.keyChats.run], ['связанный', FIXTURE.relChatId]] as const) {
        await openChat(page, chatId, vp, theme);
        const m = (await measure(page))!;
        record(`${width}.${theme}.${kind}`, { шапка: m.height, тулбар: m.toolbarH, кромкаH: m.edgeH, низКромкиМинусНизШапки: m.edgeBottomMinusHeaderBottom, ширинаКромкиМинусШирина: m.edgeWidthMinusHeaderWidth });
        expect.soft(m.height, `блок шапки ${kind} чата ${width}/${theme} = ${want} px (не min-height)`).toBe(want);
        expect.soft(m.edgeH, `кромка ровно 2 px (${kind}, ${width})`).toBe(2);
        expect.soft(Math.abs(m.edgeBottomMinusHeaderBottom!), `нижняя граница кромки = нижняя граница шапки (${kind}, ${width})`).toBeLessThanOrEqual(0.5);
        expect.soft(Math.abs(m.edgeWidthMinusHeaderWidth!), `кромка на всю ширину, переполнения нет (${kind}, ${width})`).toBeLessThanOrEqual(0.5);
        expect.soft(m.edgeVisible, `кромка видна (${kind}, ${width}/${theme})`).toBe(true);
        expect.soft(m.ratio, `контраст заголовка (${kind}, ${width}/${theme})`).toBeGreaterThanOrEqual(4.5);
      }
    }
  }
  expect(realErrors(errors), 'ошибок консоли нет').toEqual([]);
});

// ── c3 · состояния и прогресс кромки, переключатель, вход без поповера ───────────────────

const STATES: Array<{ key: string; word: string; color: 'cInfo' | 'cWarning' | 'cPlan' | 'cSuccess' | 'cTextMuted'; percent: number | null }> = [
  { key: 'run', word: 'не начата', color: 'cInfo', percent: 0 },
  { key: 'wait', word: 'ждёт вас', color: 'cWarning', percent: 0 },
  { key: 'paused', word: 'на паузе', color: 'cPlan', percent: 0 },
  { key: 'merge_pending', word: 'ждёт согласия на мерж', color: 'cWarning', percent: 100 },
  { key: 'merged', word: 'смержена', color: 'cSuccess', percent: 100 },
  { key: 'closed_part', word: 'закрыта без мержа', color: 'cTextMuted', percent: 50 },
  { key: 'closed_zero', word: 'закрыта без мержа', color: 'cTextMuted', percent: 0 },
  { key: 'closed_none', word: 'закрыта без мержа', color: 'cTextMuted', percent: null },
];

test('c3 · состояния и прогресс кромки: тон — состояние, длина — доля принятых; 0 % и «неизвестно» различимы', async ({ page }) => {
  const errors = collectConsoleErrors(page);
  for (const s of STATES) {
    await openChat(page, FIXTURE.keyChats[s.key], DESKTOP, 'light');
    const m = (await measure(page))!;
    const width = m.accW! + (m.restW ?? 0);
    const share = width > 0 ? Math.round((m.accW! / width) * 100) : null;
    record(`состояние.${s.key}`, { aria: m.aria, цвет: m.accColor, ожидаемый: m[s.color], доля: share, безЗнаменателя: m.restW === null });
    expect.soft(m.aria, `слово состояния «${s.word}» в доступном имени (${s.key})`).toContain(s.word);
    expect.soft(m.accColor, `цвет заполнения — тон состояния (${s.key})`).toBe(m[s.color]);
    if (s.percent === null) {
      // нет знаменателя: однотонная кромка состояния (нет дорожки «осталось», заполнение — вся ширина)
      expect.soft(m.restW, `нет дорожки «осталось» (${s.key})`).toBeNull();
      expect.soft(m.accW, `однотонная кромка на всю ширину (${s.key})`).toBeGreaterThan(100);
    } else if (s.percent === 0) {
      // известная 0 % — та же формула «длина = доля принятых»: нулевое заполнение + полная дорожка
      expect.soft(m.accW, `известная 0 %: заполнение нулевой длины (${s.key})`).toBe(0);
      expect.soft(m.restW, `известная 0 %: дорожка полная (${s.key})`).toBeGreaterThan(100);
    } else {
      expect.soft(share, `доля заполнения ${s.percent} % (${s.key})`).toBe(s.percent);
    }
    expect.soft(m.aria, `счёт назван (${s.key})`).toMatch(/Прогресс: /);
  }
  expect(realErrors(errors), 'ошибок консоли нет').toEqual([]);
});

test('c3 · переключатель «1/N ›»: меняет выбранную фичу, не страницу; на 390 цель ≥40', async ({ page }) => {
  const errors = collectConsoleErrors(page);
  for (const vp of [DESKTOP, W390]) {
    await openChat(page, FIXTURE.switchChatId, vp, 'light');
    const link = page.locator('[data-testid="feature-chat-link"]');
    const cycle = page.locator('[data-testid="feature-chat-cycle"]');
    await expect.soft(link, `тихая ссылка на фичу есть (${vp.width})`).toBeVisible();
    await expect.soft(cycle, `переключатель нескольких фич есть (${vp.width})`).toBeVisible();
    const before = await link.getAttribute('aria-label');
    const urlBefore = page.url();
    const box = await cycle.boundingBox();
    if (vp.width === 390) {
      expect.soft(box!.width >= 40 && box!.height >= 40, `тач-цель переключателя ≥40 (${box!.width}×${box!.height})`).toBe(true);
    }
    await cycle.click();
    const after = await link.getAttribute('aria-label');
    record(`переключатель.${vp.width}`, { до: before, после: after });
    expect.soft(after, 'переключатель меняет выбранную фичу').not.toBe(before);
    expect.soft(page.url(), 'страница не меняется').toBe(urlBefore);
    expect.soft(await titleLine(page), 'имя чата остаётся своим').toBe('qa-chv5q2-чат двух фичей');
  }
  expect(realErrors(errors), 'ошибок консоли нет').toEqual([]);
});

test('c3 · тихая ссылка связанного чата: страница фичи без поповера, возврат — фокус на ссылке', async ({ page }) => {
  await openChat(page, FIXTURE.relChatId, DESKTOP, 'light');
  const link = page.locator('[data-testid="feature-chat-link"]');
  await link.click();
  await expect.soft(page.locator('[data-testid="feature-popover"]'), 'поповера фичи нет').toHaveCount(0);
  const hero = page.locator('[data-testid="feature-page-hero-title"]');
  await hero.waitFor({ state: 'visible', timeout: 30_000 });
  await expect.soft(hero, 'открылась страница фичи').toBeVisible();
  await page.locator('[data-testid="feature-page-close"]').first().click();
  await page.locator('[data-testid="chat-title"]').waitFor({ state: 'visible' });
  await expect.soft(link, 'фокус вернулся на исходную ссылку').toBeFocused();
});

// ── c4 · прежнее переименование: чего не хватало в первой приёмке ─────────────────────────

async function openRename(page: Page) {
  // после закрытия диалога меню шапки открывается не с первого клика — повторяем попытку
  for (let i = 0; i < 3; i++) {
    await page.getByRole('button', { name: 'Ещё действия' }).click();
    const item = page.getByText('Переименовать', { exact: true }).first();
    if (await item.waitFor({ state: 'visible', timeout: 4000 }).then(() => true).catch(() => false)) {
      await item.click();
      await expect(page.getByRole('heading', { name: 'Переименовать фичу' })).toBeVisible();
      return;
    }
  }
  throw new Error('пункт «Переименовать» не открылся из меню шапки');
}

const featureTitle = async (featureId: string) =>
  ((await client.get<any>(`/api/tasks/features/index?projectId=${FIXTURE.projectId}`)).features as any[])
    .find(f => f.featureId === featureId)!.title as string;

test('c4 · двойное подтверждение — один запрос', async ({ page }) => {
  const errors = collectConsoleErrors(page);
  const before = await featureTitle(FIXTURE.ids.run);
  await openChat(page, FIXTURE.keyChats.run, DESKTOP, 'light');
  await openRename(page);
  let requests = 0;
  await page.route('**/api/tasks/features/*/title', async route => { requests++; await route.continue(); });
  await page.locator('input[title="Название фичи"]').fill(`${before} ещё раз`);
  const confirmBtn = page.getByRole('button', { name: 'Переименовать фичу' });
  await confirmBtn.click();
  await confirmBtn.click({ timeout: 5_000 }).catch(() => undefined); // второе нажатие не должно послать второй запрос
  await expect.soft(page.locator('[data-testid="chat-title"]'), 'имя изменилось').toContainText(`${before} ещё раз`, { timeout: 15_000 });
  record('двойное.подтверждение', { запросов: requests });
  expect.soft(requests, `двойное подтверждение — один запрос (было ${requests})`).toBe(1);
  // вернуть имя, чтобы фикстура осталась пригодной для следующих сценариев
  await client.put(`/api/tasks/${FIXTURE.ids.run}`, { title: before });
  expect(realErrors(errors), 'ошибок консоли нет').toEqual([]);
});

test('c4 · отказ 409 (имя изменилось из другой точки): видимый отказ, чистое повторное открытие, офлайн без ложного успеха', async ({ page }) => {
  const errors = collectConsoleErrors(page);
  const before = await featureTitle(FIXTURE.ids.run);
  await openChat(page, FIXTURE.keyChats.run, DESKTOP, 'light');
  await openRename(page);
  // имя эпика меняется из другой точки, пока диалог открыт: expectedTitle устаревает → 409
  const raced = `${before} на опережение`;
  await client.put(`/api/tasks/${FIXTURE.ids.run}`, { title: raced });
  await page.locator('input[title="Название фичи"]').fill(`${before} гонка`);
  await page.getByRole('button', { name: 'Переименовать фичу' }).click();
  const refusal = page.locator('[data-testid="chat-rename-error"]');
  await expect.soft(refusal, 'видимый отказ есть').toContainText('Название фичи уже изменилось', { timeout: 15_000 });
  await expect.soft(page.getByRole('heading', { name: 'Переименовать фичу' }), 'диалог остался открыт').toBeVisible();
  const liveTitle = await titleLine(page);

  // чистое повторное открытие: в новом диалоге старого отказа нет
  await page.getByRole('button', { name: 'Отмена' }).click();
  await openRename(page);
  await expect.soft(refusal, 'старый отказ в новом диалоге').toHaveCount(0);
  await page.getByRole('button', { name: 'Отмена' }).click();

  // после перечитывания — то имя, которое записано из другой точки
  await openChat(page, FIXTURE.keyChats.run, DESKTOP, 'light');
  const reloadedTitle = await titleLine(page);
  record('409.имя', { живаяШапкаПослеОтказа: liveTitle, послеПеречитывания: reloadedTitle });
  expect.soft(reloadedTitle, 'записанное из другой точки имя держится после перечитывания').toBe(raced);

  // офлайн: диалог открыт заранее, сеть гасится до подтверждения — отказа нет, и ложного успеха тоже
  await openRename(page);
  await page.context().setOffline(true);
  await page.locator('input[title="Название фичи"]').fill(`${raced} офлайн`);
  await page.getByRole('button', { name: 'Переименовать фичу' }).click();
  await expect.soft(refusal, 'офлайн даёт видимый отказ').toBeVisible({ timeout: 15_000 });
  expect.soft(await titleLine(page), 'после отказа имя прежнее').toBe(raced);
  await page.context().setOffline(false);
  await page.getByRole('button', { name: 'Отмена' }).click();
  await client.put(`/api/tasks/${FIXTURE.ids.run}`, { title: before });
  expect(realErrors(errors), 'ошибок консоли нет').toEqual([]);
});

test('c4 · поздний ответ после смены чата A→B→A: возврат — без оставленного отказа и без ложного успеха', async ({ page }) => {
  const errors = collectConsoleErrors(page);
  const targetTitle = ((await client.get<any>(`/api/tasks/features/index?projectId=${FIXTURE.projectId}`)).features as any[])
    .find(f => f.featureId === FIXTURE.ids.run)!.title;
  await openChat(page, FIXTURE.keyChats.run, DESKTOP, 'light');
  await openRename(page);
  // ответ затягиваем: пока он идёт, пользователь уходит в другой чат и возвращается
  await page.route('**/api/tasks/features/*/title*', async route => {
    await new Promise(r => setTimeout(r, 4000));
    await route.fulfill({ status: 409, contentType: 'application/json', body: JSON.stringify({ error: 'Название фичи уже изменилось', code: 'feature_title_conflict' }) });
  });
  await page.locator('input[title="Название фичи"]').fill(`${targetTitle} поздний`);
  await page.getByRole('button', { name: 'Переименовать фичу' }).click();
  await openChat(page, FIXTURE.ordinaryChatId, DESKTOP, 'light');
  await openChat(page, FIXTURE.keyChats.run, DESKTOP, 'light');
  await page.waitForTimeout(6000); // поздний ответ к этому моменту уже пришёл
  await expect.soft(await titleLine(page), 'имя не изменилось').toBe(targetTitle);
  await page.getByRole('button', { name: 'Ещё действия' }).click();
  await page.getByText('Переименовать', { exact: true }).first().click();
  await expect.soft(page.locator('[data-testid="chat-rename-error"]'), 'отложенный отказ не остался в шапке').toHaveCount(0);
  await page.getByRole('button', { name: 'Отмена' }).click();
  expect(realErrors(errors), 'ошибок консоли нет').toEqual([]);
});

test('c4 · вход из карточки списка чатов: тот же диалог переименования фичи', async ({ page }) => {
  const errors = collectConsoleErrors(page);
  // список чатов проекта открывается вместе с любым его чатом; карточка ключевого подписана
  // своим именем чата (не именем фичи) — по нему и находим
  await openChat(page, FIXTURE.ordinaryChatId, DESKTOP, 'light');
  const card = page.getByText('qa-chv5q2-ключевой run', { exact: true }).first();
  await expect.soft(card, 'карточка ключевого чата в списке есть').toBeVisible({ timeout: 20_000 });
  await card.hover();
  await page.getByTitle('Действия с чатом').first().click();
  await page.getByText('Переименовать', { exact: true }).first().click();
  await expect.soft(page.getByRole('heading', { name: 'Переименовать фичу' }), 'из карточки открывается тот же диалог фичи').toBeVisible();
  await expect.soft(page.getByText('Изменится имя фичи и её ключевого чата.'), 'пояснение о ключевом чате есть').toBeVisible();
  await page.getByRole('button', { name: 'Отмена' }).click();
  await expect.soft(page.getByRole('heading', { name: 'Переименовать фичу' }), 'отмена закрыла диалог').toHaveCount(0);
  expect(realErrors(errors), 'ошибок консоли нет').toEqual([]);
});
