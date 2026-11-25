// QA · волна «настройка выбора модели судьи вики»: интерфейс на живом стенде.
//
// A. Кнопка «Проверить» в панели «Применение» (строка места wiki-judge): четыре состояния
//    (покой → проба → успех → ошибка), busy-guard, понятный русский текст отказа,
//    кнопка есть ТОЛЬКО у строки судьи.
// B. Карточка ночи в «Вики → Настройки»: строки диагностики судьи после прогона,
//    пусто ≠ «неизвестно», порядок «кодовые отказы → отложенные → отказ судьи»,
//    read-only строка о маршруте судьи.
// C. Админ-ручка пробы: ok=true с названными маршрутом и моделью; при выключенной Notes — 503.
//
// Стенды: A — боевой маршрут судьи (пресет «Сильный — Opus»); B — тот же код с фиктивным
// движком вместо локальной модели (сценарии отказа); C — подсистема Notes выключена (503).
// Адрес приходит в env: QA_STAND_A / QA_STAND_B / QA_STAND_C.
//
// Режим фиктивного движка стенда B переключается файлом /tmp/qa-fake-llm-mode:
//   garbage — движок отвечает обычным текстом (проба: «ответ модели не разобран») —
//              это прогон A2 (текст отказа в UI);
//   error   — движок отвечает 500 (вызов падает: карточка ночи получает первую причину
//              и отложенные операции) — это прогон B2/B3 (порядок строк «по ходу ночи»).
// Скриншоты — в каталог SHOTS.

import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import { api } from './helpers';
import fs from 'node:fs';
import path from 'node:path';

const STAND_A = process.env.QA_STAND_A || 'http://127.0.0.1:5563';
const STAND_B = process.env.QA_STAND_B || 'http://127.0.0.1:5564';
const STAND_C = process.env.QA_STAND_C || 'http://127.0.0.1:5565';
const SHOTS = process.env.QA_SHOTS_DIR || '/home/an/Sources/ClaudeCodeServer/.cc-attachments/qa-wiki-judge/shots';
fs.mkdirSync(SHOTS, { recursive: true });

test.setTimeout(300_000);
test.describe.configure({ mode: 'serial' });

const USER = process.env.E2E_USER || 'admin';
const PASS = process.env.E2E_PASS || '12345';

let request: APIRequestContext;

test.beforeAll(async ({ playwright, baseURL }) => {
  request = await playwright.request.newContext({ baseURL });
});

test.afterAll(async () => {
  await request?.dispose();
});

async function tokenFor(base: string): Promise<string> {
  const r = await request.post(`${base}/api/auth/login`, { data: { username: USER, password: PASS } });
  expect(r.ok(), `вход ${USER} на ${base} (${r.status()})`).toBeTruthy();
  return (await r.json()).token as string;
}

// Вход через токен (роль — из /api/auth/me): форма входа проверяется другими спеками.
async function uiLogin(page: Page, base: string) {
  const token = await tokenFor(base);
  await page.goto(`${base}/#/home`);
  await page.evaluate(async (t) => {
    localStorage.setItem('cc_token', t);
    const me = await fetch('/api/auth/me', { headers: { Authorization: `Bearer ${t}` } });
    const m = await me.json() as { userId?: string; role?: string };
    localStorage.setItem('cc_user_id', m.userId || '');
    if (m.role) localStorage.setItem('cc_role', m.role);
  }, token);
  await page.reload();
  await expect(page.locator('#root')).not.toBeEmpty();
  await page.waitForTimeout(1500);
}

// Панель «Модели и расход» → вкладка «Применение» → строка места wiki-judge.
async function openJudgeRow(page: Page, base: string) {
  await page.goto(`${base}/#/models`);
  const applyTab = page.getByRole('button', { name: 'Применение', exact: true });
  await expect(applyTab, 'вкладка «Применение» есть').toBeVisible({ timeout: 30_000 });
  await applyTab.click();
  const row = page.locator('[data-testid="action-row-wiki-judge"]');
  await expect(row, 'строка места wiki-judge есть').toBeVisible({ timeout: 30_000 });
  await row.scrollIntoViewIfNeeded();
  return row;
}

// Настройки вики: «Заметки» → «Вики» → «Настройки».
async function openWikiSettings(page: Page, _base: string, mobile: boolean) {
  // Тост стенда («Доступна новая версия claude CLI») перекрывает верх панели — гасим.
  const toastClose = page.locator('button[title="Закрыть"]');
  if (await toastClose.count()) await toastClose.first().click({ force: true }).catch(() => {});
  if (mobile) {
    await page.getByRole('button', { name: 'Ещё', exact: true }).click({ timeout: 20_000 });
    await page.waitForTimeout(600);
    await page.getByRole('menuitem', { name: 'Заметки', exact: true }).click({ timeout: 20_000 });
    await page.getByRole('button', { name: 'Вики', exact: true }).click({ timeout: 20_000 });
    await page.getByRole('button', { name: /Решения, журнал, здоровье, настройки/ }).click({ timeout: 20_000 });
  } else {
    const notesNav = page.getByRole('button', { name: 'Заметки', exact: true }).first();
    await expect(notesNav, 'раздел «Заметки» есть').toBeVisible({ timeout: 30_000 });
    await notesNav.click({ timeout: 20_000 });
  }
  const settingsRail = page.getByRole('button', { name: 'Настройки', exact: true }).first();
  await expect(settingsRail, 'кнопка «Настройки» вики есть').toBeVisible({ timeout: 30_000 });
  await settingsRail.click({ timeout: 20_000 });
  await expect(page.locator('[data-testid="wiki-nightly-judge-route-note"]'), 'карточка ночи открылась')
    .toBeVisible({ timeout: 30_000 });
  // Блок итога ночи — выше по прокрутке панели: домотаем до него, иначе снимок его не покажет.
  await page.locator('[data-testid="wiki-nightly-card"]').scrollIntoViewIfNeeded().catch(() => {});
  await page.waitForTimeout(400);
}

test('A1. кнопка «Проверить» есть только у строки судьи; успех называет маршрут и модель', async ({ page }) => {
  await uiLogin(page, STAND_A);
  const row = await openJudgeRow(page, STAND_A);

  // Кнопка пробы — ровно одна на всю панель, и она внутри строки wiki-judge.
  const allButtons = page.locator('[data-testid="judge-probe"]');
  await expect(allButtons, 'кнопка пробы в панели одна').toHaveCount(1);
  await expect(row.locator('[data-testid="judge-probe"]'), 'кнопка у строки судьи есть').toBeVisible();

  // Соседние строки места (не судья) кнопки не имеют.
  const otherRow = page.locator('[data-testid="action-row-chat-title"]');
  if (await otherRow.count()) {
    expect(await otherRow.locator('[data-testid="judge-probe"]').count(), 'у чужой строки кнопки нет').toBe(0);
  }

  // Состояние покоя: подпись «Проверить», результата нет.
  const btn = row.locator('[data-testid="judge-probe"]');
  await expect(btn, 'кнопка в покое называет действие').toContainText('Проверить');
  expect(await row.locator('[data-testid="judge-probe-result"]').count(), 'результата до пробы нет').toBe(0);
  await page.screenshot({ path: path.join(SHOTS, 'apply-probe-before.png') });

  // Состояние пробы: «Проверяю…» и кнопка неактивна.
  const probeCalls: string[] = [];
  page.on('request', r => { if (r.url().includes('/wiki-judge/probe')) probeCalls.push(r.url()); });
  const result = row.locator('[data-testid="judge-probe-result"]');
  let text = '';
  let attempts = 0;
  let callsBefore = 0;
  for (; attempts < 3; attempts++) {
    callsBefore = probeCalls.length;
    await btn.click();
    await expect(row.locator('[data-testid="judge-probe"]'), 'во время пробы кнопка пишет «Проверяю…»')
      .toContainText('Проверяю…', { timeout: 10_000 });

    // busy-guard: второе нажатие во время пробы второй запрос не порождает.
    await row.locator('[data-testid="judge-probe"]').click({ force: true }).catch(() => {});
    await expect(result, 'ответ пробы пришёл').toBeVisible({ timeout: 120_000 });
    text = (await result.innerText()).replace(/\s+/g, ' ');
    // Отказ «недоступно офлайн» — состояние вкладки, а не отказ пробы: ждём
    // связи и повторяем (запрос при этом наружу не уходил).
    if (!/недоступно офлайн/i.test(text)) break;
    await page.waitForTimeout(3000);
  }
  expect(probeCalls.length - callsBefore, `за одну пробу ровно один запрос (было ${probeCalls.length - callsBefore})`).toBe(1);

  // Состояние успеха: назван маршрут и модель, ни «unknown», ни сырой код.
  fs.writeFileSync(path.join(SHOTS, 'probe-success.json'), JSON.stringify({ text, probeCalls, attempts }, null, 2));
  await page.screenshot({ path: path.join(SHOTS, 'apply-probe-success.png') });
  expect(text, `текст успеха: ${text}`).not.toMatch(/unknown|неизвестно/i);
  expect(text, 'назван маршрут (модель провайдера)').toMatch(/gpt-6\.2-astra|MiniMax|deepseek/i);
  expect(text, 'названа фактически ответившая модель').toMatch(/gpt-6\.2-astra|MiniMax|deepseek/i);
  expect(text, 'нет кода ошибки в тексте').not.toMatch(/\b(4\d\d|5\d\d)\b/);
});

test('A2. отказ пробы: понятный русский текст, без «unknown» и без кода', async ({ page }) => {
  test.skip(!STAND_B, 'стенд B (сломанный маршрут судьи) не задан');
  await uiLogin(page, STAND_B);
  const row = await openJudgeRow(page, STAND_B);
  const btn = row.locator('[data-testid="judge-probe"]');
  await btn.click();
  const result = row.locator('[data-testid="judge-probe-result"]');
  await expect(result, 'ответ отказа пришёл').toBeVisible({ timeout: 180_000 });
  const text = (await result.innerText()).replace(/\s+/g, ' ');
  fs.writeFileSync(path.join(SHOTS, 'probe-error.json'), JSON.stringify({ text }, null, 2));
  await page.screenshot({ path: path.join(SHOTS, 'apply-probe-error.png') });
  expect(text, `текст отказа: ${text}`).toContain('Судья отказал');
  expect(text, 'текст отказа без сырого «unknown»').not.toMatch(/unknown/i);
  expect(text, 'текст отказа без HTTP-кода').not.toMatch(/\b(4\d\d|5\d\d)\b/);
  expect(text, 'названа причина по-русски').toMatch(/[а-яё]/i);
});

test('B1. карточка ночи: сводка судьи с названными моделями, read-only строка о маршруте', async ({ page }) => {
  await uiLogin(page, STAND_A);
  await openWikiSettings(page, STAND_A, false);

  const card = page.locator('[data-testid="wiki-nightly-judge-route-note"]');
  await expect(card, 'read-only строка о маршруте судьи есть').toBeVisible();
  const noteText = (await card.innerText()).replace(/\s+/g, ' ');
  expect(noteText, `read-only строка: ${noteText}`).toContain('Настраивается');
  // Маршрут судьи настраивается в «Поставщиках моделей» → «Применение» — истина: кнопка
  // «Проверить» и правка маршрута живут именно там.
  expect(noteText, 'строка указывает на «Поставщиках моделей» → «Применение»')
    .toMatch(/Поставщик.{0,3} моделях|Применени/);

  // Строка о маршруте судьи — read-only: ни кнопок, ни полей ввода в блоке настроек.
  const settingsPanel = page.locator('[data-testid="wiki-nightly-judge-route-note"]');
  expect(await settingsPanel.locator('button, input, select').count(), 'в read-only строке нет контролов').toBe(0);

  // Диагностика судьи: после прогона есть сводка с названными моделями.
  const summary = page.locator('[data-testid="wiki-nightly-judge-line"]');
  await expect(summary, 'сводка судьи видна').toBeVisible({ timeout: 30_000 });
  const sumText = (await summary.innerText()).replace(/\s+/g, ' ');
  fs.writeFileSync(path.join(SHOTS, 'night-card-success.json'), JSON.stringify({ noteText, sumText }, null, 2));
  expect(sumText, `сводка: ${sumText}`).not.toMatch(/неизвестно|unknown/i);
  expect(sumText, 'сводка называет ответившую модель').toMatch(/gpt-6\.2-astra|MiniMax|deepseek/i);

  // Пусто ≠ «неизвестно»: в карточке нет ни одного «неизвестно/unknown» — ни в сводке,
  // ни в строках вокруг неё.
  const nightCard = page.locator('[data-testid="wiki-nightly-card"]');
  const cardText = (await nightCard.innerText()).replace(/\s+/g, ' ');
  fs.writeFileSync(path.join(SHOTS, 'night-card-full.json'), JSON.stringify({ cardText }, null, 2));
  expect(cardText, `в карточке нет «неизвестно»: ${cardText}`).not.toMatch(/неизвестно|unknown/i);
  await page.screenshot({ path: path.join(SHOTS, 'night-card.png') });
});

test('B3. порядок строк карточки ночи «по ходу ночи»: кодовые отказы → отложенные → отказ судьи', async ({ page }) => {
  test.skip(!STAND_B, 'стенд B (ночь с отказом судьи) не задан');
  await uiLogin(page, STAND_B);
  await openWikiSettings(page, STAND_B, false);

  const order = await page.evaluate(() => {
    const ids = ['wiki-nightly-code-rejected', 'wiki-nightly-judge-deferred', 'wiki-nightly-judge-failure', 'wiki-nightly-judge-line'];
    return ids.map(id => {
      const el = document.querySelector(`[data-testid="${id}"]`) as HTMLElement | null;
      return { id, present: !!el, top: el ? Math.round(el.getBoundingClientRect().top) : -1,
        text: el ? (el.textContent || '').replace(/\s+/g, ' ').trim() : '' };
    });
  });
  fs.writeFileSync(path.join(SHOTS, 'night-card-order.json'), JSON.stringify(order, null, 2));
  const present = order.filter(o => o.present);
  expect(present.length, `в карточке есть строки ночи: ${JSON.stringify(order)}`).toBeGreaterThan(1);
  for (let i = 1; i < present.length; i++) {
    expect(present[i].top, `строка «${present[i].id}» идёт после «${present[i - 1].id}»`)
      .toBeGreaterThanOrEqual(present[i - 1].top);
  }
  // Порядок задуман как «кодовые отказы → отложенные → отказ судьи»: на стенде B есть все три.
  const byId = Object.fromEntries(order.map(o => [o.id, o]));
  expect(byId['wiki-nightly-code-rejected'].present, 'строка кодовых отказов есть').toBe(true);
  expect(byId['wiki-nightly-judge-deferred'].present, 'строка отложенных есть').toBe(true);
  expect(byId['wiki-nightly-judge-failure'].present, 'строка отказа судьи есть').toBe(true);
  expect(byId['wiki-nightly-judge-line'].present, 'сводка при несостоявшемся проходе не рисуется').toBe(false);
  await page.screenshot({ path: path.join(SHOTS, 'night-card-order.png') });
});

test('B2. отказ судьи в карточке ночи: назван маршрут, модель и первая причина', async ({ page }) => {
  test.skip(!STAND_B, 'стенд B (сломанный маршрут судьи) не задан');
  await uiLogin(page, STAND_B);
  await openWikiSettings(page, STAND_B, false);
  const failure = page.locator('[data-testid="wiki-nightly-judge-failure"]');
  await expect(failure, 'строка «судья не доведён» есть').toBeVisible({ timeout: 30_000 });
  const text = (await failure.innerText()).replace(/\s+/g, ' ');
  fs.writeFileSync(path.join(SHOTS, 'night-card-failure.json'), JSON.stringify({ text }, null, 2));
  expect(text, `строка отказа: ${text}`).toContain('первая причина');
  expect(text, 'причина названа, а не «неизвестно»').not.toMatch(/неизвестно/i);
  // Сводка при несостоявшемся проходе не показывается — числа разорванного прохода не итог.
  expect(await page.locator('[data-testid="wiki-nightly-judge-line"]').count(),
    'сводка судьи при отказе не рисуется').toBe(0);
  await page.screenshot({ path: path.join(SHOTS, 'night-card-failure.png') });
});

test('B4. пусто ≠ «неизвестно»: ночь без вызовов судьи не рисует строк про судью', async ({ page }) => {
  // Убираем пакет из-под судьи и гоним ночь заново: вызовов судьи нет, диагностика пустая.
  // Итог и пакеты возвращаем на место — стенд остаётся пригодным для следующих прогонов.
  const token = await tokenFor(STAND_A);
  const client = api(request, token);
  const wikiRoot = '/home/an/qa-wiki-judge-data/wiki/qa-wiki-judge-owner';
  const pkgDir = path.join(wikiRoot, 'keeper/packages');
  const lastFile = path.join(wikiRoot, 'keeper/nightly-last.json');
  const lastBackup = lastFile + '.qa-backup';
  const moved: string[] = [];
  if (fs.existsSync(lastFile)) fs.copyFileSync(lastFile, lastBackup);
  for (const f of fs.readdirSync(pkgDir)) {
    if (!f.endsWith('.json')) continue;
    const backup = path.join(pkgDir, `qa-off-${f}`);
    fs.renameSync(path.join(pkgDir, f), backup);
    moved.push(backup);
  }
  try {
    await client.post('/api/wiki/settings/nightly/run');
    await expect.poll(async () => {
      const s = await client.get<{ lastNight: { judgeCalls: number } | null }>('/api/wiki/settings');
      return s.lastNight?.judgeCalls ?? -1;
    }, { timeout: 240_000, message: 'ночь без пакетов прошла' }).toBe(0);

    await uiLogin(page, STAND_A);
    await openWikiSettings(page, STAND_A, false);
    expect(await page.locator('[data-testid="wiki-nightly-judge-line"]').count(),
      'сводки судьи без вызовов нет').toBe(0);
    expect(await page.locator('[data-testid="wiki-nightly-judge-failure"]').count(),
      'строки отказа судьи без вызовов нет').toBe(0);
    const body = (await page.locator('body').innerText()).replace(/\s+/g, ' ');
    expect(body, 'в интерфейсе нет «неизвестно» вместо пустоты').not.toMatch(/неизвестно/i);
    await page.screenshot({ path: path.join(SHOTS, 'night-card-empty.png') });
  } finally {
    for (const b of moved) fs.renameSync(b, path.join(pkgDir, path.basename(b).replace('qa-off-', '')));
    if (fs.existsSync(lastBackup)) fs.copyFileSync(lastBackup, lastFile);
  }
});

test('C1. админ-ручка пробы: ok=true с названными маршрутом и моделью', async () => {
  const token = await tokenFor(STAND_A);
  const client = api(request, token);
  const res = await client.post<{ ok: boolean; route: string | null; model: string | null; costUsd: number | null; error: string | null }>(
    '/api/admin/local-actions/wiki-judge/probe');
  fs.writeFileSync(path.join(SHOTS, 'probe-api.json'), JSON.stringify(res, null, 2));
  expect(res.ok, 'проба прошла').toBe(true);
  expect(res.route, 'маршрут назван').toBeTruthy();
  expect(res.route, 'маршрут не «unknown» и не пусто').not.toMatch(/unknown/i);
  expect(res.model, 'модель названа').toBeTruthy();
  expect(res.model, 'модель не «unknown»').not.toMatch(/unknown/i);
  expect(res.error, 'ошибки нет').toBeNull();
});

test('C2. при выключенной Notes проба честно отвечает 503', async () => {
  test.skip(!STAND_C, 'стенд C (Notes выключена) не задан');
  const token = await tokenFor(STAND_C);
  const r = await request.post(`${STAND_C}/api/admin/local-actions/wiki-judge/probe`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  const body = await r.text();
  fs.writeFileSync(path.join(SHOTS, 'probe-503.json'), JSON.stringify({ status: r.status(), body }, null, 2));
  expect(r.status(), `статус пробы при выключенной Notes: ${r.status()} ${body}`).toBe(503);
  expect(body, 'ответ называет причину по-русски').toMatch(/[а-яё]/i);
  expect(body, 'ответ не «unknown»').not.toMatch(/unknown/i);
});

test('D2. тёмная тема на десктопе: карточка ночи и «Применение» читаемы', async ({ browser }) => {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  try {
    const page = await ctx.newPage();
    await page.addInitScript(() => localStorage.setItem('theme-mode', 'dark'));
    await uiLogin(page, STAND_A);

    await page.goto(`${STAND_A}/#/models`);
    await page.getByRole('button', { name: 'Применение', exact: true }).click();
    const row = page.locator('[data-testid="action-row-wiki-judge"]');
    await expect(row).toBeVisible({ timeout: 30_000 });
    await row.scrollIntoViewIfNeeded();
    await row.locator('[data-testid="judge-probe"]').click();
    await expect(row.locator('[data-testid="judge-probe-result"]'), 'ответ пробы в тёмной теме')
      .toBeVisible({ timeout: 120_000 });
    await page.screenshot({ path: path.join(SHOTS, 'desktop-1280-apply-dark.png') });

    // Модалка «Модели и расход» живёт поверх: закрываем её перед переходом в «Заметки».
    await page.keyboard.press('Escape');
    await page.waitForTimeout(500);
    await page.goto(`${STAND_A}/#/home`);
    await page.waitForTimeout(1500);
    await openWikiSettings(page, STAND_A, false);
    const applied = await page.evaluate(() => document.documentElement.dataset.theme);
    expect(applied, 'тёмная тема применена').toBe('dark');
    const cardMetrics = await page.evaluate(() => {
      const doc = document.documentElement;
      const el = document.querySelector('[data-testid="wiki-nightly-card"]') as HTMLElement | null;
      const r = el?.getBoundingClientRect() ?? null;
      return {
        docOverflow: doc.scrollWidth - doc.clientWidth,
        viewport: doc.clientWidth,
        card: r ? { left: Math.round(r.left), right: Math.round(r.right), width: Math.round(r.width), height: Math.round(r.height) } : null,
      };
    });
    fs.writeFileSync(path.join(SHOTS, 'desktop-1280-night-dark.json'), JSON.stringify(cardMetrics, null, 2));
    expect(cardMetrics.docOverflow, 'карточка ночи без переполнения (1280/dark)').toBeLessThanOrEqual(0);
    expect(cardMetrics.card, 'карточка ночи видна').toBeTruthy();
    expect(cardMetrics.card!.right, 'карточка в пределах экрана').toBeLessThanOrEqual(1280);
    await page.screenshot({ path: path.join(SHOTS, 'desktop-1280-night-dark.png') });
  } finally {
    await ctx.close();
  }
});

test('D1. мобильная раскладка 360: карточка ночи и «Применение» не разъезжаются', async ({ browser }) => {
  for (const theme of ['light', 'dark'] as const) {
    const ctx = await browser.newContext({ viewport: { width: 360, height: 800 } });
    try {
      const page = await ctx.newPage();
      await page.addInitScript((t) => localStorage.setItem('theme-mode', t), theme);
      await uiLogin(page, STAND_A);

      // Панель «Применение» на 360.
      await page.goto(`${STAND_A}/#/models`);
      const applyTab = page.getByRole('button', { name: 'Применение', exact: true });
      await expect(applyTab).toBeVisible({ timeout: 30_000 });
      await applyTab.click();
      const row = page.locator('[data-testid="action-row-wiki-judge"]');
      await expect(row).toBeVisible({ timeout: 30_000 });
      await row.scrollIntoViewIfNeeded();
      const btn = row.locator('[data-testid="judge-probe"]');
      await expect(btn, 'кнопка пробы видна на 360').toBeVisible();
      await btn.click();
      await expect(row.locator('[data-testid="judge-probe-result"]'), 'ответ пробы на 360')
        .toBeVisible({ timeout: 120_000 });
      const metrics = await page.evaluate(() => {
        const doc = document.documentElement;
        const el = document.querySelector('[data-testid="judge-probe-result"]') as HTMLElement | null;
        const r = el?.getBoundingClientRect() ?? null;
        const b = document.querySelector('[data-testid="judge-probe"]') as HTMLElement | null;
        const rb = b?.getBoundingClientRect() ?? null;
        return {
          docOverflow: doc.scrollWidth - doc.clientWidth,
          viewport: doc.clientWidth,
          result: r ? { left: Math.round(r.left), right: Math.round(r.right), width: Math.round(r.width) } : null,
          button: rb ? { left: Math.round(rb.left), right: Math.round(rb.right), width: Math.round(rb.width), height: Math.round(rb.height) } : null,
        };
      });
      fs.writeFileSync(path.join(SHOTS, `mobile-360-apply-${theme}.json`), JSON.stringify(metrics, null, 2));
      expect(metrics.docOverflow, `нет горизонтального переполнения (360/${theme})`).toBeLessThanOrEqual(0);
      expect(metrics.result, 'ответ пробы виден').toBeTruthy();
      expect(metrics.result!.right, 'ответ пробы в пределах экрана').toBeLessThanOrEqual(360);
      expect(metrics.result!.left, 'ответ пробы не уехал влево').toBeGreaterThanOrEqual(0);
      expect(metrics.button, 'кнопка пробы видна').toBeTruthy();
      expect(metrics.button!.right, 'кнопка пробы в пределах экрана').toBeLessThanOrEqual(360);
      expect(metrics.button!.height, 'кнопка не схлопнута').toBeGreaterThanOrEqual(24);
      await page.screenshot({ path: path.join(SHOTS, `mobile-360-apply-${theme}.png`), fullPage: false });

      // Карточка ночи на 360. Модалку «Модели и расход» закрываем: её оверлей перехватывает
      // клики по левой навигации.
      await page.keyboard.press('Escape');
      await page.waitForTimeout(500);
      await page.goto(`${STAND_A}/#/home`);
      await page.waitForTimeout(1500);
      await openWikiSettings(page, STAND_A, true);
      const cardMetrics = await page.evaluate(() => {
        const doc = document.documentElement;
        const el = document.querySelector('[data-testid="wiki-nightly-judge-route-note"]') as HTMLElement | null;
        const r = el?.getBoundingClientRect() ?? null;
        return {
          docOverflow: doc.scrollWidth - doc.clientWidth,
          viewport: doc.clientWidth,
          note: r ? { left: Math.round(r.left), right: Math.round(r.right), width: Math.round(r.width), height: Math.round(r.height) } : null,
        };
      });
      fs.writeFileSync(path.join(SHOTS, `mobile-360-night-${theme}.json`), JSON.stringify(cardMetrics, null, 2));
      expect(cardMetrics.docOverflow, `карточка ночи без переполнения (360/${theme})`).toBeLessThanOrEqual(0);
      expect(cardMetrics.note, 'карточка ночи видна на 360').toBeTruthy();
      expect(cardMetrics.note!.right, 'карточка ночи в пределах экрана').toBeLessThanOrEqual(360);
      expect(cardMetrics.note!.height, 'карточка ночи не схлопнута').toBeGreaterThan(10);
      await page.screenshot({ path: path.join(SHOTS, `mobile-360-night-${theme}.png`) });
    } finally {
      await ctx.close();
    }
  }
});
