import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { api, collectConsoleErrors, login, seed, type Api } from './helpers';
// Общий каркас замера — в отдельном модуле (спека QA-6 импортирует тот же): см. chatTurnSheet.ts.
import {
  DESKTOP, MOBILE390, MOBILE360, TABLET800, MOBILE_TOUCH,
  CHAT_NAME_LONG, PERSONA_NAME_LONG, PLAIN_NAME,
  dismissToasts, measureHeader, measureTurn, isSingleRow, startHeldTurn, releaseHeldTurn,
  ensureHistory, openSheetByTouch, openSheetByKeyboard, closeSheetByKeyboard,
  measureSheetTurn, assertSheetTurnVisible, assertIndicatorVisible, appErrors,
  collectOverlaps, waitSheetSettled, TRIGGER_TITLE,
  SHEET,
} from './chatTurnSheet';

// Вера · «Шторка» — подробности хода в шторке переключателя чатов (задача 139b415a ·
// фича «Правки чата и страницы фичи», уточнение Ш5). Продуктовый срез 99519ba17
// (после принятого ревью 2e485d2b и сдачи 7921835b). Основана на спеке QA-4
// (frontend/e2e/qa/chat-turn-status-recheck.qa.spec.ts из 8bf2f0196): механика замера
// индикатора и пересечений — та же, без ослабления (видимость = ненулевой ВИДИМЫЙ бокс
// и elementFromPoint; пересечения — по видимым боксам, сырые остаются в протоколе).
// Добавлены сценарии этой задачи:
//   c1 — 360/390: при удержанном ходе и видимом Ctx тап по заголовку (ЯВНОЕ касание в
//        мобильном контексте: hasTouch+isMobile, touchscreen.tap — не клик мыши) и Enter
//        с клавиатуры открывают известную шторку «Чаты»; в ней полный текст «идёт · N с ·
//        M действий» виден без hover; строка доступна, не перекрывает список чатов; после
//        закрытия с клавиатуры фокус возвращается к триггеру;
//   c2 — открытие не сбрасывает отсчёт; при открытой шторке время обновляется, строки без
//        aria-live; при финале детали исчезают, шторка остаётся открытой; при смене чата
//        старые данные не появляются; без хода и в чате фичи строк подробностей нет;
//   c3 — 800/1280: полная строка индикатора сохранена; на 360/390 одной строкой остаются
//        Ctx и действия, шапка 56 px, «Стоп» не изменился.
// Живой ход — через подставной движок audit-mock-engine.mjs (:18111) и провайдера «qa-mock»
// (backend/ClaudeHomeServer/appsettings.Local.json). Настоящие модели и персональные
// данные не трогаем: фикстура — синтетическая, с префиксом qa-t5-, убирается в afterAll.
// Шторка — не role=dialog (Modal.tsx role не ставит): известная шторка опознаётся по
// .cc-sheet-card с заголовком «Чаты» (Modal.tsx:184-218, мобильная ветка).

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '../../..');
const OUT = path.join(REPO, '.cc-attachments/qa-chat-turn-sheet');
const PREFIX = 'qa-t5-';
const MOCK_MODEL = 'qa-mock-model';
const MOCK_ENGINE = 'http://127.0.0.1:18111';


let request: APIRequestContext;
let mock: APIRequestContext; // прямой канал к мок-движку: hold/release
let token: string;
let client: Api;
let seeded: ReturnType<typeof seed>;
let projectId: string;
let personaId: string;
let chatMain: string; // обычный чат с глобальной персоной (длинное имя) — мета с именем и зоной
let chatPlain: string; // обычный чат без живого хода (тот же проект)
let featureId: string;
let featureChatId: string;

// Протокол замеров: каждое измерение пишется здесь и в afterAll уходит в OUT/measurements.json.
const measurements: Record<string, unknown> = {};
const record = (key: string, value: unknown) => { measurements[key] = value; console.log(key, JSON.stringify(value)); };

// Пересечения индикатора с Ctx/действиями/слотами собираются как данные (в протокол) и
// утверждаются в КОНЦЕ каждого теста: все замеры размера успеют сняться до падения
// (тот же смысл, что «итогового теста» QA-4, но прогон можно дробить на части).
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
  // → пилюля зоны в мета-строке есть (zoneDiffers)
  const persona = await client.post<{ id: string }>('/api/personas', {
    name: PERSONA_NAME_LONG, specialty: 'analyst', scope: 'global',
  });
  personaId = persona.id; // персона чистится отдельно в afterAll

  const chat = await client.post<{ id: string }>(`/api/projects/${projectId}/sessions`, {
    name: CHAT_NAME_LONG, model: MOCK_MODEL, personaId,
  });
  chatMain = chat.id;

  // чат того же проекта без живого хода — цель смены чата в шторке
  const plain = await client.post<{ id: string }>(`/api/projects/${projectId}/sessions`, {
    name: `${PREFIX}${PLAIN_NAME}`, model: MOCK_MODEL,
  });
  chatPlain = plain.id;
});

// Чат фичи — ленивая фикстура: нужна только тесту чата фичи (создание через исполнителя
// шага — дорогой шаг, в других прогонах он не платится). Тот же путь, что в QA-4: чат с TaskId
// принадлежит фиче, в шапке — строка-подзаголовок (Ш10).
async function ensureFeatureChat() {
  if (featureChatId) return featureChatId;
  const epic = await client.post<{ id: string; title: string }>(`/api/projects/${projectId}/tasks`, {
    title: `${PREFIX}фича для замера шторки — длинное название, которое обязано обрезаться первым`,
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
    text: 'Голос фичи для замера «Шторки»',
    featureEstimate: { remaining: ['шаг 1'], etaMinutes: 90, why: 'оценка' },
  });
  return featureChatId;
}

test.afterAll(async () => {
  try {
    await mock?.post('/mock/release', {});
    await mock?.post('/mock/hold', { data: { on: false } });
  } catch { /* мок-движок мог уже быть остановлен */ }
  // протокол дописывается, а не перезаписывается: прогон дробится на части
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

export async function openChat(page: Page, vp: { width: number; height: number }, id = chatMain) {
  await page.setViewportSize(vp);
  await page.addInitScript(t => localStorage.setItem('cc_token', t as string), token);
  await page.goto(`/#/project/${projectId}/chat/${id}`);
  await page.waitForTimeout(2500);
  await dismissToasts(page);
}

// Системные тосты висят над шапкой и закрывают её на снимке: для замера геометрии закрываем.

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

// c1: 360 и 390 (с касанием) — тап по заголовку открывает известную шторку «Чаты», в ней
// полный текст хода без hover; Enter с клавиатуры — та же шторка и тот же текст; после
// закрытия с клавиатуры фокус возвращается к триггеру. Замер индикатора и пересечений —
// как в QA-4, без ослабления.
for (const vp of [MOBILE360, MOBILE390]) {
  test(`${vp.width}: «Шторка» по касанию и с клавиатуры — полный текст без пересечений, возврат фокуса`, async ({ browser }) => {
    const context = await browser.newContext({ ...MOBILE_TOUCH, viewport: vp });
    const page = await context.newPage();
    const errors = collectConsoleErrors(page);
    await openChat(page, vp, chatMain);
    await ensureHistory(page);

    await startHeldTurn(page, mock);
    let overlaps: Array<{ with: string; box: unknown }> = [];
    try {
      const m = await measureTurn(page);
      record(`${vp.width}-ход-индикатор`, m);
      assertIndicatorVisible(m!, `${vp.width}`, false);
      overlaps = collectOverlaps(m!);
      record(`${vp.width}-ход-пересечения`, overlaps);
      const nameInRow = m!.rowKids.some(k => k.text.includes(CHAT_NAME_LONG));
      const zoneInRow = m!.rowKids.some(k => /Глобальн/i.test(k.text));
      record(`${vp.width}-ход-состав-строки`, { nameInRow, zoneInRow, rowTitle: m!.rowTitle, rowKids: m!.rowKids.map(k => k.text) });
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

      // Ctx открывается кликом и клавиатурой прямо во время хода (регрессия прежнего замера)
      const byClick = await openCtxPopover(page, false);
      expect(byClick.pop, `поповер Ctx открылся кликом на ${vp.width}`).not.toBeNull();
      expect(byClick.pop!.hasContextRow, 'в поповере есть строка «Контекст»').toBe(true);
      const byKey = await openCtxPopover(page, true);
      expect(byKey.pop, `поповер Ctx открылся с клавиатуры на ${vp.width}`).not.toBeNull();
      expect(byKey.pop!.hasContextRow, 'поповер с клавиатуры — существующий').toBe(true);

      // ── «Шторка» по ЯВНОМУ касанию (hasTouch-контекст, touchscreen.tap) ──
      await openSheetByTouch(page);
      const s1 = await measureSheetTurn(page);
      record(`${vp.width}-шторка-после-тапа`, s1);
      assertSheetTurnVisible(s1!, `${vp.width} тап`);
      // секунды НЕ обнулились при открытии: к тапу ход живёт ≥1,5 с
      const secs1 = parseInt(s1!.innerText.match(/идёт · (\d+) с/)![1], 10);
      expect(secs1, `${vp.width}: открытие шторки не сбрасывает отсчёт (≥1)`).toBeGreaterThanOrEqual(1);
      // тики идут и при открытой шторке: через 2,2 с секунды больше
      await page.waitForTimeout(2200);
      const s2 = await measureSheetTurn(page);
      record(`${vp.width}-шторка-тики`, s2);
      const secs2 = parseInt(s2!.innerText.match(/идёт · (\d+) с/)![1], 10);
      expect(secs2, `${vp.width}: при открытой шторке время обновляется`).toBeGreaterThan(secs1);
      // aria-live у строки нет: тики не озвучиваются каждую секунду
      expect(s2!.ariaLive, 'у строки подробностей нет aria-live').toBeNull();
      expect(s2!.roleAttr, 'у строки нет role (читается как обычный текст)').toBeNull();
      // индикатор шапки живёт вместе со шторкой (тот же источник, не второй таймер)
      const mOpen = await measureTurn(page);
      expect(mOpen!.titleAttr, 'title индикатора и строка шторки — одна форма').toBe(s2!.innerText);
      await page.screenshot({ path: path.join(OUT, `${String(vp.width)}-sheet-open-touch.png`) });

      // закрыли тапом по крестику — индикатор жив, строки подробностей больше нет
      const closeBtn = page.locator(SHEET).getByRole('button', { name: 'Закрыть' });
      const cb = await closeBtn.boundingBox();
      expect(cb, 'крестик закрытия шторки на месте').not.toBeNull();
      await page.touchscreen.tap(Math.round(cb!.x + cb!.width / 2), Math.round(cb!.y + cb!.height / 2));
      await expect(page.locator(SHEET)).toHaveCount(0, { timeout: 10_000 });
      expect(await measureSheetTurn(page), 'после закрытия строки подробностей нет').toBeNull();
      const mAfterClose = await measureTurn(page);
      expect(mAfterClose!.visibleText, 'индикатор шапки жив после закрытия шторки').toBe('идёт');

      // ── «Шторка» с клавиатуры: Enter по триггеру — та же шторка, тот же текст ──
      await openSheetByKeyboard(page);
      const sKey = await measureSheetTurn(page);
      record(`${vp.width}-шторка-клавиатура`, sKey);
      await page.screenshot({ path: path.join(OUT, `${String(vp.width)}-sheet-open-keyboard.png`) });
      assertSheetTurnVisible(sKey!, `${vp.width} клавиатура`);
      // закрыли с клавиатуры (Escape) — фокус возвращается к триггеру
      await closeSheetByKeyboard(page);
      const focused = await page.evaluate(() => {
        const a = document.activeElement as HTMLElement | null;
        if (!a) return null;
        return (a.getAttribute('aria-label') ?? '').includes('Переключить чат') ? 'trigger' : (a.tagName ?? '');
      });
      record(`${vp.width}-возврат-фокуса`, focused);
      expect(focused, 'после закрытия с клавиатуры фокус вернулся к триггеру').toBe('trigger');

      // ── тап ещё раз: смена чата через список — в другом чате старых данных нет ──
      await openSheetByTouch(page);
      const target = page.getByRole('button', { name: new RegExp(PLAIN_NAME) }).first();
      await target.waitFor({ state: 'visible', timeout: 15_000 });
      // строка может лежать ниже сгиба скролла шторки: тап вне вьюпорта промахивается
      await target.scrollIntoViewIfNeeded();
      const tb = await target.boundingBox();
      await page.touchscreen.tap(Math.round(tb!.x + tb!.width / 2), Math.round(tb!.y + tb!.height / 2));
      await expect(page).toHaveURL(new RegExp(`chat/${chatPlain}`), { timeout: 15_000 });
      await page.waitForTimeout(2500);
      await openSheetByTouch(page);
      const sOther = await measureSheetTurn(page);
      record(`${vp.width}-шторка-смена-чата`, sOther);
      await page.screenshot({ path: path.join(OUT, `${String(vp.width)}-sheet-other-chat.png`) });
      expect(sOther, 'в другом чате строки с данными старого хода нет').toBeNull();
      await closeSheetByKeyboard(page);

    } finally {
      await releaseHeldTurn(page, mock);
    }
    // c1 «не перекрывает имя, Ctx и действия» — по всем замерам этого размера, снятым выше
    expect(overlaps, `${vp.width}: пересечений индикатора с Ctx/действиями/слотами нет: ${JSON.stringify(overlaps)}`).toHaveLength(0);
    await context.close();
    expect(appErrors(errors), 'в консоли нет ошибок приложения').toEqual([]);
  });
}

// c2: финал хода при ОТКРЫТОЙ шторке — строка подробностей снимается, сама шторка
// остаётся открытой; без живого хода строки в шторке нет вовсе.
test('360: финал при открытой шторке — детали сняты, шторка открыта; без хода строк нет', async ({ browser }) => {
  const context = await browser.newContext({ ...MOBILE_TOUCH, viewport: MOBILE360 });
  const page = await context.newPage();
  const errors = collectConsoleErrors(page);
  await openChat(page, MOBILE360, chatMain);
  await ensureHistory(page);

  await startHeldTurn(page, mock);
  await openSheetByTouch(page);
  const s = await measureSheetTurn(page);
  record('360-шторка-до-финала', s);
  assertSheetTurnVisible(s!, '360 до финала');

  await releaseHeldTurn(page, mock);
  const after = await measureSheetTurn(page);
  record('360-шторка-после-финала', after);
  expect(after, 'при финале строка подробностей снимается').toBeNull();
  expect(await measureTurn(page), 'после финала индикатора нет').toBeNull();
  await expect(page.locator(SHEET).filter({ hasText: 'Чаты' }), 'шторка остаётся открытой').toBeVisible();
  await page.screenshot({ path: path.join(OUT, '360-sheet-after-final.png') });
  await closeSheetByKeyboard(page);

  // без живого хода: открываем шторку ещё раз — строк подробностей нет
  await openSheetByTouch(page);
  const none = await measureSheetTurn(page);
  record('360-шторка-без-хода', none);
  expect(none, 'без хода строки подробностей нет').toBeNull();
  await expect(page.locator(SHEET).filter({ hasText: 'Чаты' }), 'шторка без хода открывается').toBeVisible();
  await closeSheetByKeyboard(page);

  await context.close();
  expect(appErrors(errors), 'в консоли нет ошибок приложения').toEqual([]);
});

// c2: чат фичи — при активном ходе индикатора в шапке нет и строки подробностей в шторке
// нет (тот же feature-гейт).
test('360: чат фичи — ни индикатора, ни строки подробностей при ходе', async ({ browser }) => {
  const context = await browser.newContext({ ...MOBILE_TOUCH, viewport: MOBILE360 });
  const page = await context.newPage();
  const errors = collectConsoleErrors(page);
  featureChatId = await ensureFeatureChat();
  expect(featureChatId, 'чат фичи создан исполнителем шага').toBeTruthy();
  await openChat(page, MOBILE360, featureChatId);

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
      data: { text: 'Служебный ход: в чате фичи подробностей нет', wait: 'none' },
    });
    expect(sent.ok(), 'ход принят').toBeTruthy();
    await page.waitForTimeout(4000); // ход идёт (hold) — шапка уже отрисована
    expect(await page.locator('[data-testid="chat-turn-status"]').count(), 'индикатора хода в шапке чата фичи нет').toBe(0);
    // тап по шеврону триггера: в чате фичи текст заголовка и центр зоны перекрыты
    // интерактивной строкой фичи (FeatureChatSubtitle — свой PressableArea с расширенной
    // тач-зоной): их касание открывает поповер фичи, а не шторку (зафиксировано пробником)
    const trig = page.getByRole('button', { name: TRIGGER_TITLE }).first();
    const tbx = await trig.boundingBox();
    expect(tbx, 'триггер заголовка в чате фичи есть').not.toBeNull();
    await page.touchscreen.tap(Math.round(tbx!.x + tbx!.width - 10), Math.round(tbx!.y + tbx!.height / 2));
    await expect(page.locator(SHEET).filter({ hasText: 'Чаты' })).toBeVisible({ timeout: 10_000 });
    await waitSheetSettled(page);
    const s = await measureSheetTurn(page);
    record('360-чат-фичи-шторка', s);
    expect(s, 'в шторке чата фичи строки подробностей нет').toBeNull();
    await page.screenshot({ path: path.join(OUT, '360-feature-chat-sheet.png') });
    await closeSheetByKeyboard(page);
  } finally {
    await mock.post('/mock/hold', { data: { on: false } });
    await mock.post('/mock/release', {});
  }
  await context.close();
  expect(appErrors(errors), 'в консоли нет ошибок приложения').toEqual([]);
});

// c3: 800 (планшет) — полная строка индикатора сохранена (мету активного чата не резать).
test('800: активный чат с персоной — полная форма в строке, не в title', async ({ page }) => {
  const errors = collectConsoleErrors(page);
  await openChat(page, TABLET800, chatMain);
  await ensureHistory(page);

  await startHeldTurn(page, mock);
  let overlaps: Array<{ with: string; box: unknown }> = [];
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
    expect(nameInRow!.w, 'имя на 800 имеет реальную ширину').toBeGreaterThan(50);
    const head = await measureHeader(page);
    record('800-шапка', head);
    expect(head, 'шапка найдена').not.toBeNull();
    expect(isSingleRow(head!), 'дети тулбара в одной строке').toBe(true);
    await page.screenshot({ path: path.join(OUT, '800-turn-held.png') });
    overlaps = collectOverlaps(m!);
    record('800-пересечения', overlaps);
  } finally {
    await releaseHeldTurn(page, mock);
  }
  expect(overlaps, `800: пересечений индикатора нет: ${JSON.stringify(overlaps)}`).toHaveLength(0);
  expect(await measureTurn(page), 'после финала индикатора нет').toBeNull();
  expect(appErrors(errors), 'в консоли нет ошибок приложения').toEqual([]);
});

// c3: 1280 — регрессия прежнего поведения: полная строка, «Стоп» и действия на месте,
// Ctx доступна. (Мобильной шторки на десктопной шапке нет — триггер рисуется только на мобиле.)
test('1280: десктоп без регрессии — полная форма, «Стоп» и действия на месте', async ({ page }) => {
  const errors = collectConsoleErrors(page);
  await openChat(page, DESKTOP, chatMain);
  await ensureHistory(page);

  await startHeldTurn(page, mock);
  let overlaps: Array<{ with: string; box: unknown }> = [];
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
    expect(stopBox!.height, '«Стоп» не схата (≥20 px, как в QA-4)').toBeGreaterThanOrEqual(20);

    const ctxBtn = m!.clusterBtns.find(b => (b.aria ?? '').includes('— нажмите для деталей'));
    expect(ctxBtn, 'Ctx на десктопе на месте').toBeTruthy();
    expect(ctxBtn!.reachable, 'Ctx доступна клику на 1280').toBe(true);
    expect(ctxBtn!.w, 'Ctx — реальный непустой элемент').toBeGreaterThan(20);
    const others = m!.clusterBtns.filter(b => !(b.aria ?? '').includes('— нажмите для деталей') && b.w > 0);
    expect(others.length, 'действия на десктопе есть').toBeGreaterThan(0);
    expect(others.filter(b => !b.reachable), 'перекрытых действий нет').toHaveLength(0);

    await page.screenshot({ path: path.join(OUT, '1280-turn-held.png') });
    overlaps = collectOverlaps(m!);
    record('1280-пересечения', overlaps);
  } finally {
    await releaseHeldTurn(page, mock);
  }
  expect(overlaps, `1280: пересечений индикатора с Ctx/действиями нет: ${JSON.stringify(overlaps)}`).toHaveLength(0);
  expect(await measureTurn(page), 'после финала индикатора нет').toBeNull();
  expect(appErrors(errors), 'в консоли нет ошибок приложения').toEqual([]);
});
