import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { api, collectConsoleErrors, login, seed, type Api } from './helpers';
// Переиспользование каркаса замера спеки QA-5 (comмит ede45dc31): тот же каркас шапки,
// индикатора, шторки и удержанного хода — без копирования. Общий каркас лежит в
// chatTurnSheet.ts (НЕ в spec-файле: Playwright 1.60 запрещает импорт тест-файла из
// тест-файла). Засев и фикстура этой задачи — свои.
import {
  MOBILE390, MOBILE360, MOBILE_TOUCH, CHAT_NAME_LONG, PERSONA_NAME_LONG, PLAIN_NAME,
  dismissToasts, measureHeader, measureTurn, isSingleRow, startHeldTurn, releaseHeldTurn,
  ensureHistory, openSheetByTouch, openSheetByKeyboard, closeSheetByKeyboard,
  measureSheetTurn, assertSheetTurnVisible, assertIndicatorVisible, appErrors,
  SHEET,
} from './chatTurnSheet';

// Вера · QA-6 · повторная проверка незакрытого перехода (задача 8890d814 · возврат QA-5 c2).
// Продуктовый срез 15fa8977d («состояние хода не переходит в другой чат — идентичность
// привязана к id сессии»). Проверяется ТОЛЬКО повтор незакрытого перехода и его соседние
// инварианты; новых сценариев нет.
// Сценарии:
//   1. 360/390 (касание): чат с удержанным ходом → тап по заголовку → тап по другому
//      (пустому) чату в шторке → подтверждение смены id (URL) → первый наблюдаемый кадр:
//      индикатора нет; непрерывное наблюдение 3 с (шаг ~250 мс): старый статус не появляется
//      ни в одном кадре; при повторном открытии шторки — нет старых деталей; клавиатурный
//      вход в шторку работает. Перед переходом — свои детали доступны, шапка 56 px одной
//      строкой (не сломаны ли инварианты правкой).
//   2. 360: живой → живой с совпадающим индексом реплики: в новом чате со своим активным
//      ходом — свои секунды и счёт, не прежнего чата.
//   3. 360: сохранение инвариантов правки — финал при открытой шторке снимает детали,
//      шторка остаётся открытой; без хода строк нет; тики при открытой шторке идут.
// Метод и границы наблюдения (для «первого наблюдаемого кадра»): подтверждение смены id —
// toHaveURL по id нового чата (timeout 15 с); первый кадр — немедленный снимок DOM и экрана
// сразу после подтверждения; далее 12 кадров за 3 с (шаг 250 мс). Кадры между тапом и
// подтверждением id НЕ наблюдаются (между ними — только ожидание URL); наблюдение — DOM
// страницы, не видео; «хоть раз виден» = любой кадр окна с ненулевым индикатором.
// Живой ход — только подставной движок audit-mock-engine.mjs (:18111) и провайдер «qa-mock»;
// фикстура синтетическая (префикс qa-t6-), убирается в afterAll. Прода и живых моделей нет.

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '../../..');
const OUT = path.join(REPO, '.cc-attachments/qa-chat-turn-switch');
const PREFIX = 'qa-t6-';
const MOCK_MODEL = 'qa-mock-model';
const MOCK_ENGINE = 'http://127.0.0.1:18111';

let request: APIRequestContext;
let mock: APIRequestContext;
let token: string;
let client: Api;
let seeded: ReturnType<typeof seed>;
let projectId: string;
let personaId: string;
let chatMain: string; // обычный чат с глобальной персоной (длинное имя) — живая мета-строка
let chatPlain: string; // обычный чат того же проекта без живого хода — цель перехода

// Протокол этой задачи — в свой каталог (снимки, кадры, замеры).
const measurements: Record<string, unknown> = {};
const record = (key: string, value: unknown) => { measurements[key] = value; console.log(key, JSON.stringify(value)); };

// serial — свой файловый скоуп (общий каркас вынесен в chatTurnSheet.ts, режим из спеки
// QA-5 больше не наследуется).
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

  const persona = await client.post<{ id: string }>('/api/personas', {
    name: PERSONA_NAME_LONG, specialty: 'analyst', scope: 'global',
  });
  personaId = persona.id;

  const chat = await client.post<{ id: string }>(`/api/projects/${projectId}/sessions`, {
    name: CHAT_NAME_LONG, model: MOCK_MODEL, personaId,
  });
  chatMain = chat.id;

  const plain = await client.post<{ id: string }>(`/api/projects/${projectId}/sessions`, {
    name: `${PREFIX}${PLAIN_NAME}`, model: MOCK_MODEL,
  });
  chatPlain = plain.id;
});

test.afterAll(async () => {
  try {
    await mock?.post('/mock/release', {});
    await mock?.post('/mock/hold', { data: { on: false } });
  } catch { /* мок-движок мог уже быть остановлен */ }
  try {
    const file = path.join(OUT, 'measurements.json');
    let prev: Record<string, unknown> = {};
    try { prev = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>; } catch { /* первый прогон */ }
    writeFileSync(file, JSON.stringify({ ...prev, ...measurements }, null, 2));
  } catch { /* протокол — не критерий */ }
  if (personaId) await client?.del(`/api/personas/${personaId}`).catch(() => undefined);
  await seeded?.cleanup();
  await request?.dispose();
  await mock?.dispose();
});

// Тап по другому чату в открытой шторке — настоящий переход (не перезагрузка, не remount,
// не прямой URL): тап по строке списка .cc-chat-switch. Возвращает отсечку t0 — для
// метки «подтверждение смены id» в протоколе.
async function switchToPlainChat(page: Page): Promise<number> {
  const target = page.getByRole('button', { name: new RegExp(PLAIN_NAME) }).first();
  await target.waitFor({ state: 'visible', timeout: 15_000 });
  await target.scrollIntoViewIfNeeded();
  const tb = await target.boundingBox();
  expect(tb, 'строка целевого чата в шторке имеет реальный бокс').not.toBeNull();
  const t0 = Date.now();
  await page.touchscreen.tap(Math.round(tb!.x + tb!.width / 2), Math.round(tb!.y + tb!.height / 2));
  await expect(page).toHaveURL(new RegExp(`chat/${chatPlain}`), { timeout: 15_000 });
  return t0;
}

// Первый наблюдаемый кадр после подтверждения смены id: снимок DOM сразу после toHaveURL.
async function firstFrame(page: Page) {
  return page.evaluate(() => {
    const st = document.querySelector('[data-testid="chat-turn-status"]') as HTMLElement | null;
    const inner = st?.querySelector('span');
    return {
      hash: location.hash,
      hasIndicator: st !== null,
      text: st ? (inner ? (inner.textContent ?? '').trim() : '') : null,
      title: st?.getAttribute('title') ?? null,
      sheetOpen: document.querySelector('.cc-sheet-card') !== null,
      sheetTurnRow: document.querySelector('[data-testid="chat-switcher-turn"]') !== null,
    };
  });
}

// Непрерывное наблюдение после подтверждения id: окно windowMs, шаг ~stepMs.
// Кадр — моментальный снимок DOM (evaluate) + метка времени от тапа.
async function watchWindow(page: Page, t0: number, windowMs: number, stepMs: number) {
  const frames: Array<{ tMs: number; hasIndicator: boolean; text: string | null; title: string | null }> = [];
  const end = Date.now() + windowMs;
  while (Date.now() < end) {
    const f = await page.evaluate(() => {
      const st = document.querySelector('[data-testid="chat-turn-status"]') as HTMLElement | null;
      const inner = st?.querySelector('span');
      return {
        hasIndicator: st !== null,
        text: st ? (inner ? (inner.textContent ?? '').trim() : '') : null,
        title: st?.getAttribute('title') ?? null,
      };
    });
    frames.push({ tMs: Date.now() - t0, ...f });
    await page.waitForTimeout(stepMs);
  }
  return frames;
}

const secondsOf = (s: string): number => parseInt(s.match(/идёт · (\d+) с/)?.[1] ?? '-1', 10);
const actionsOf = (s: string): number => parseInt(s.match(/· (\d+) (действие|действия|действий)/)?.[1] ?? '-1', 10);

// openChat — свой: импортированный openChat из спеки QA-5 замыкает её module-level
// projectId (первый прогон: мой id чата с чужим id проекта → пустое состояние проекта).
async function openChat(page: Page, vp: { width: number; height: number }, id: string) {
  await page.setViewportSize(vp);
  await page.addInitScript(t => localStorage.setItem('cc_token', t as string), token);
  await page.goto(`/#/project/${projectId}/chat/${id}`);
  await page.waitForTimeout(2500);
  await dismissToasts(page);
}

// ───────── 1. переход через шторку: в новом чате нет состояния прежнего хода ─────────

for (const vp of [MOBILE360, MOBILE390]) {
  test(`${vp.width}: переход через шторку — ни индикатора, ни старых деталей в новом чате`, async ({ browser }) => {
    const context = await browser.newContext({ ...MOBILE_TOUCH, viewport: vp });
    const page = await context.newPage();
    const errors = collectConsoleErrors(page);
    await openChat(page, vp, chatMain);
    await ensureHistory(page);
    await startHeldTurn(page, mock);
    try {
      // инварианты до перехода: свои детали доступны, однострочная шапка 56 px
      const mBefore = await measureTurn(page);
      record(`${vp.width}-до-перехода-индикатор`, mBefore);
      assertIndicatorVisible(mBefore!, `${vp.width} до перехода`, false);
      const head = await measureHeader(page);
      record(`${vp.width}-до-перехода-шапка`, { toolbarMinHeight: head?.toolbarMinHeight, singleRow: head ? isSingleRow(head) : null, total: head?.total });
      expect(head, 'шапка найдена').not.toBeNull();
      expect(head!.toolbarMinHeight, 'тулбар — min-height 56 px').toBe('56px');
      expect(isSingleRow(head!), 'дети тулбара в одной строке (второго ряда нет)').toBe(true);
      await openSheetByTouch(page);
      const sBefore = await measureSheetTurn(page);
      record(`${vp.width}-до-перехода-шторка`, { text: sBefore?.text, innerText: sBefore?.innerText });
      assertSheetTurnVisible(sBefore!, `${vp.width} до перехода`);
      const secsBefore = secondsOf(sBefore!.innerText);
      expect(secsBefore, 'отсчёт прежнего хода до перехода ненулевой (есть что проверять в новом чате)').toBeGreaterThanOrEqual(1);

      // ── переход: тап по другому чату в открытой шторке ──
      const t0 = await switchToPlainChat(page);
      const confirmedMs = Date.now() - t0;
      const first = await firstFrame(page);
      await page.screenshot({ path: path.join(OUT, `${String(vp.width)}-first-frame.png`) });
      record(`${vp.width}-первый-кадр`, { method: 'немедленный снимок DOM+экрана после toHaveURL(id нового чата)', confirmedMs, ...first });
      expect(first.hasIndicator, `${vp.width}: в первом наблюдаемом кадре нового чата нет индикатора «идёт»`).toBe(false);

      // непрерывное наблюдение 3 с: старый статус не появляется ни в одном кадре
      const frames = await watchWindow(page, t0, 3000, 250);
      record(`${vp.width}-наблюдение`, { method: 'poll DOM', windowMs: 3000, stepMs: 250, note: 'кадры между тапом и подтверждением id не наблюдаются', frames });
      const seen = frames.filter(f => f.hasIndicator);
      record(`${vp.width}-старый-статус-кадры`, seen);
      expect(seen, `${vp.width}: старый статус не виден ни в одном кадре наблюдения: ${JSON.stringify(seen)}`).toHaveLength(0);

      // при повторном открытии шторки — нет старых деталей
      await openSheetByTouch(page);
      const sAfter = await measureSheetTurn(page);
      record(`${vp.width}-шторка-после-перехода`, sAfter);
      await page.screenshot({ path: path.join(OUT, `${String(vp.width)}-sheet-after-switch.png`) });
      expect(sAfter, 'в новом чате при повторном открытии шторки нет строки с данными прежнего хода').toBeNull();
      // клавиатурный вход в шторку не сломан (закрыли Escape, открыли Enter)
      await closeSheetByKeyboard(page);
      await openSheetByKeyboard(page);
      expect(await measureSheetTurn(page), 'и с клавиатуры — без старых деталей').toBeNull();
      await closeSheetByKeyboard(page);
    } finally {
      await releaseHeldTurn(page, mock);
    }
    await context.close();
    expect(appErrors(errors), 'в консоли нет ошибок приложения').toEqual([]);
  });
}

// ───────── 2. живой → живой с совпадающим индексом: свои секунды, не прежнего чата ─────────

test('360: новый чат со своим активным ходом — свои секунды и счёт, не прежнего чата', async ({ browser }) => {
  test.setTimeout(180_000);
  const context = await browser.newContext({ ...MOBILE_TOUCH, viewport: MOBILE360 });
  const page = await context.newPage();
  const errors = collectConsoleErrors(page);
  await openChat(page, MOBILE360, chatMain);
  await ensureHistory(page);
  await startHeldTurn(page, mock);
  await page.waitForTimeout(9000); // прежнему ходу ≥10 с — секунды различимы в новом чате
  try {
    const mOld = await measureTurn(page);
    record('360-прежний-индикатор', { title: mOld?.titleAttr });
    const secsOld = secondsOf(mOld!.titleAttr);
    expect(secsOld, 'прежний ход живёт ≥10 с (есть что путать с новым чатом)').toBeGreaterThanOrEqual(10);

    await openSheetByTouch(page);
    const sOld = await measureSheetTurn(page);
    assertSheetTurnVisible(sOld!, '360 до перехода');
    const t0 = await switchToPlainChat(page);
    const first = await firstFrame(page);
    record('360-первый-кадр-живой-живой', { confirmedMs: Date.now() - t0, ...first });
    expect(first.hasIndicator, 'в первом кадре нового чата нет индикатора прежнего хода').toBe(false);

    // свой ход нового чата: индекс последней реплики совпадает (по одному сообщению в каждом)
    const composer = page.locator('textarea').first();
    await composer.waitFor({ state: 'visible', timeout: 60_000 });
    await composer.fill('Замер QA-6: свой ход нового чата');
    await page.locator('[data-composer-send]').click();
    const status = page.locator('[data-testid="chat-turn-status"]');
    await status.waitFor({ state: 'attached', timeout: 60_000 });
    await page.waitForTimeout(2500);
    const mNew = await measureTurn(page);
    record('360-новый-индикатор', { title: mNew?.titleAttr, visibleText: mNew?.visibleText });
    assertIndicatorVisible(mNew!, '360 новый ход', false);
    const secsNew = secondsOf(mNew!.titleAttr);
    expect(secsNew, `секунды нового чата — свои (≤6), не прежнего (${secsOld})`).toBeLessThanOrEqual(6);

    await openSheetByTouch(page);
    const sNew = await measureSheetTurn(page);
    record('360-новый-шторка', { text: sNew?.text, innerText: sNew?.innerText });
    assertSheetTurnVisible(sNew!, '360 новый ход');
    await page.screenshot({ path: path.join(OUT, '360-new-chat-own-turn.png') });
    const secsNewSheet = secondsOf(sNew!.innerText);
    const actsNew = actionsOf(sNew!.innerText);
    expect(secsNewSheet, 'в шторке нового чата — секунды своего хода, не прежнего').toBeLessThanOrEqual(8);
    expect(actsNew, 'счёт действий — нового чата (0), не прежнего').toBe(0);
    await closeSheetByKeyboard(page);
  } finally {
    await releaseHeldTurn(page, mock);
  }
  await context.close();
  expect(appErrors(errors), 'в консоли нет ошибок приложения').toEqual([]);
});

// ───────── 3. инварианты правки: финал при открытой шторке, тики, «без хода» ─────────

test('360: повтор инвариантов — финал при открытой шторке снимает детали; без хода строк нет', async ({ browser }) => {
  const context = await browser.newContext({ ...MOBILE_TOUCH, viewport: MOBILE360 });
  const page = await context.newPage();
  const errors = collectConsoleErrors(page);
  await openChat(page, MOBILE360, chatMain);
  await ensureHistory(page);
  await startHeldTurn(page, mock);
  await openSheetByTouch(page);
  const s = await measureSheetTurn(page);
  record('360-шторка-до-финала', { text: s?.text, innerText: s?.innerText });
  assertSheetTurnVisible(s!, '360 до финала');
  // тики идут при открытой шторке (не обнуляются при открытии)
  const secs1 = secondsOf(s!.innerText);
  expect(secs1, 'открытие шторки не сбрасывает отсчёт').toBeGreaterThanOrEqual(1);
  await page.waitForTimeout(2200);
  const s2 = await measureSheetTurn(page);
  const secs2 = secondsOf(s2!.innerText);
  record('360-шторка-тики', { secs1, secs2 });
  expect(secs2, 'при открытой шторке время обновляется').toBeGreaterThan(secs1);

  await releaseHeldTurn(page, mock);
  const after = await measureSheetTurn(page);
  record('360-шторка-после-финала', after);
  expect(after, 'при финале строка подробностей снимается').toBeNull();
  expect(await measureTurn(page), 'после финала индикатора нет').toBeNull();
  await expect(page.locator(SHEET).filter({ hasText: 'Чаты' }), 'шторка остаётся открытой').toBeVisible();
  await page.screenshot({ path: path.join(OUT, '360-sheet-after-final.png') });
  await closeSheetByKeyboard(page);

  // без живого хода: шторка открывается, строк подробностей нет
  await openSheetByTouch(page);
  expect(await measureSheetTurn(page), 'без хода строки подробностей нет').toBeNull();
  await closeSheetByKeyboard(page);

  await context.close();
  expect(appErrors(errors), 'в консоли нет ошибок приложения').toEqual([]);
});
