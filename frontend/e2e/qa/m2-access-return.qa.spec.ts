import { test, expect, type Page, type APIRequestContext } from '@playwright/test';
import { existsSync, readFileSync } from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { api, collectConsoleErrors, login, type Api } from './helpers';

// M2-Q0 · Первая сквозная проверка доступа и возврата (Вера).
// Собранное дерево: E2 + W1L/W1C/W1P/W1V/W1X (влиты в feature/b1bb-m2-e2).
//
// Мир готовится seed-скриптом m2-access-return.seed.mjs (проекты, чаты, длинная
// история в data/ — история живого чата сбрасывается пустым снимком при остановке
// стенда, поэтому пишется между остановкой и стартом). Здесь — только проверки;
// ids читаются из фикстуры /tmp/qa-m2q0-fixture.json, уборка — здесь же.

const THEMES = ['light', 'dark'] as const;
const HERE = path.dirname(fileURLToPath(import.meta.url));
// Q0-3: свой каталог снимков — прошлый круг не затираем
const SHOTS = path.resolve(HERE, '../../../.cc-attachments/qa-m2q0-3');
const FIXTURE = '/tmp/qa-m2q0-fixture.json';

interface Fixture {
  projectId: string; emptyProjectId: string;
  chatId: string; emptyChatId: string; personalChatId: string;
  projectName: string; chatName: string; emptyChatName: string; personalName: string;
  projectRoot: string; emptyProjectRoot: string; stamp: number;
}

let request: APIRequestContext;
let token: string;
let client: Api;
let fx: Fixture;
let projectId: string;
let emptyProjectId: string;
let chatId: string;
let emptyChatId: string;
let personalChatId: string;

function firstVisible(page: Page, name: string) {
  // «Панели» есть и в шапке проекта, и в шапке чата — берём видимую копию.
  return page.getByRole('button', { name, exact: true }).filter({ visible: true }).first();
}

async function collectPanelSet(page: Page): Promise<string[]> {
  await firstVisible(page, 'Панели').click();
  const dialog = page.getByRole('dialog');
  await expect(dialog, 'шторка панелей открыта').toBeVisible();
  await firstVisible(page, 'Все панели').click();
  await expect(dialog.getByText('Все панели').first()).toBeVisible();
  // Два совпадающих чтения подряд: каталог дорисовывается после открытия, и
  // одиночное чтение ловило набор без хвостовой строки («Инструменты»).
  let prev = '';
  for (let attempt = 0; attempt < 6; attempt++) {
    const buttons = dialog.locator('[role="button"]');
    const n = await buttons.count();
    const out: string[] = [];
    for (let i = 0; i < n; i++) {
      const b = buttons.nth(i);
      if (!(await b.isVisible())) continue;
      const label = (await b.getAttribute('aria-label')) ?? '';
      const text = (await b.innerText()).split('\n')[0].trim();
      const v = (label || text).trim();
      if (v && !v.startsWith('Все панели')) out.push(v);
    }
    out.sort();
    const key = out.join('|');
    if (key && key === prev) return out;
    prev = key;
    await page.waitForTimeout(200);
  }
  return prev.split('|').filter(Boolean);
}

async function closeSheet(page: Page): Promise<void> {
  // Крестик, Esc, тап по затемнению — пока слой шторки не снят. Портал MobileSheet
  // держит .cc-overlay: пока он в DOM, следующий тап по шапке перехватывается им.
  for (let i = 0; i < 4; i++) {
    if (!(await page.locator('.cc-overlay').count())) return;
    const close = page.getByRole('dialog').locator('button[aria-label="Закрыть"]').first();
    if (await close.count()) await close.click({ force: true }).catch(() => {});
    await page.keyboard.press('Escape');
    await page.waitForTimeout(150);
    if (await page.locator('.cc-overlay').count()) await page.mouse.click(6, 6);
    await page.waitForTimeout(150);
  }
  await expect(page.locator('.cc-overlay'), 'слой шторки снят').toHaveCount(0);
}

async function openChatFromHub(page: Page, name: string): Promise<void> {
  await page.goto('/#/chats');
  const row = page.locator('[role="button"]').filter({ hasText: name }).first();
  await expect(row, 'строка чата в хабе').toBeVisible({ timeout: 20_000 });
  await row.click();
}

const feedState = `(() => {
  const feed = document.querySelector('[data-testid="chat-feed"]');
  if (!feed) return null;
  let el = feed;
  while (el && el.scrollHeight <= el.clientHeight + 2) el = el.parentElement;
  if (!el) return null;
  const rootTop = el.getBoundingClientRect().top;
  const nodes = el.querySelectorAll('[data-feed-index]');
  let anchor = null;
  for (const n of nodes) {
    if (n.getBoundingClientRect().top >= rootTop - 1) { anchor = n.getAttribute('data-feed-index'); break; }
  }
  return { scrollTop: Math.round(el.scrollTop), anchor, scrollHeight: el.scrollHeight, clientHeight: el.clientHeight };
})()`;

async function setFeedMiddle(page: Page): Promise<void> {
  await page.evaluate(`(() => {
    const feed = document.querySelector('[data-testid="chat-feed"]');
    if (!feed) return;
    let el = feed;
    while (el && el.scrollHeight <= el.clientHeight + 2) el = el.parentElement;
    if (el) el.scrollTop = Math.floor((el.scrollHeight - el.clientHeight) / 2);
  })()`);
}

async function selectFeedText(page: Page): Promise<string> {
  return page.evaluate(`(() => {
    const feed = document.querySelector('[data-testid="chat-feed"]');
    if (!feed) return '';
    const nodes = feed.querySelectorAll('[data-feed-index]');
    const target = nodes[Math.floor(nodes.length / 2)];
    if (!target) return '';
    const walker = document.createTreeWalker(target, NodeFilter.SHOW_TEXT);
    let node = walker.nextNode();
    while (node && (!node.textContent || node.textContent.trim().length < 12)) node = walker.nextNode();
    if (!node) return '';
    const range = document.createRange();
    range.setStart(node, 0);
    range.setEnd(node, Math.min(24, node.textContent.length));
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
    return sel.toString();
  })()`) as Promise<string>;
}

const readSelection = `(() => window.getSelection()?.toString() ?? '')()`;

async function prepareReader(page: Page): Promise<{ before: { scrollTop: number; anchor: string }; selected: string }> {
  await page.goto(`/#/project/${projectId}/chat/${chatId}`);
  const feed = page.locator('[data-testid="chat-feed"]');
  await expect(feed).toBeVisible({ timeout: 20_000 });
  await expect(feed.locator('[data-feed-index]').first(), 'лента с историей из фикстуры').toBeVisible({ timeout: 20_000 });
  await setFeedMiddle(page);
  const before = await page.evaluate(feedState) as { scrollTop: number; anchor: string } | null;
  expect(before?.anchor, 'якорь снят с середины ленты').toBeTruthy();
  expect(before!.scrollTop, 'лента прокручена от начала').toBeGreaterThan(20);
  const selected = await selectFeedText(page);
  expect(selected.length, 'выделение установлено').toBeGreaterThan(4);
  await page.locator('textarea.cc-composer-input').fill(`черновик Q0 ${fx.stamp}`);
  return { before: before!, selected };
}

async function openFileFromChatPanel(page: Page): Promise<void> {
  await firstVisible(page, 'Панели').click();
  await expect(page.getByRole('dialog')).toBeVisible();
  const fileRow = page.locator('[data-testid="file-row-readme.md"]');
  if (!(await fileRow.isVisible().catch(() => false))) await firstVisible(page, 'Файлы').click();
  await expect(fileRow).toBeVisible({ timeout: 20_000 });
  // Прикрепление к сообщению — контекстное меню строки.
  await fileRow.click({ button: 'right' });
  const attach = page.getByRole('button', { name: 'Прикрепить к чату' });
  if (await attach.count() && await attach.first().isVisible()) await attach.first().click();
  else await page.keyboard.press('Escape');
  await page.locator('[data-testid="file-row-readme.md"]').click();
  await expect(page.getByRole('button', { name: 'К списку файлов' })).toBeVisible({ timeout: 15_000 });
}

// Без serial: падение одной группы не скрывает остальные.
test.describe.configure({ mode: 'default' });

test.beforeAll(async ({ playwright, baseURL }) => {
  request = await playwright.request.newContext({ baseURL });
  token = await login(request);
  client = api(request, token);
  if (!existsSync(FIXTURE)) throw new Error(`${FIXTURE} нет — сначала прогони m2-access-return.seed.mjs`);
  fx = JSON.parse(readFileSync(FIXTURE, 'utf8')) as Fixture;
  await client.get(`/api/chats/${fx.chatId}`);
  await client.get(`/api/chats/${fx.personalChatId}`);
  ({ projectId, emptyProjectId, chatId, emptyChatId, personalChatId } = fx);
});

test.afterAll(async () => {
  // Засеянное НЕ убираем здесь: Playwright перезапускает worker после падения теста,
  // и afterAll отработал бы посреди прогона, снеся мир следующим проверкам. Мир
  // (проекты, чаты, история, фикстура) убирается после всего прогона — командой
  // из отчёта (см. m2-access-return.seed.mjs) либо очисткой data/ стенда.
  await request?.dispose();
});

test.beforeEach(async ({ context }) => {
  await context.addInitScript(tk => localStorage.setItem('cc_token', tk as string), token);
});

// 1. Один проектный чат — одинаковый набор из двух списков и по ссылке.
test('1. Проектный чат: хаб, «Чаты» проекта и прямая ссылка дают один набор панелей', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const errors = collectConsoleErrors(page);

  await openChatFromHub(page, fx.chatName);
  await expect(page, 'хаб направил к владельцу').toHaveURL(new RegExp(`#/project/${projectId}/chat/${chatId}`));
  await expect(page.locator('[data-testid="chat-feed"]')).toBeVisible({ timeout: 20_000 });
  const fromHub = await collectPanelSet(page);
  await page.screenshot({ path: path.join(SHOTS, '1-hub-panels.png') });
  await closeSheet(page);

  await page.goto(`/#/project/${projectId}`);
  await page.getByRole('button', { name: 'Чаты', exact: true }).first().click();
  const projectRow = page.locator('[role="button"]').filter({ hasText: fx.chatName }).first();
  await expect(projectRow, 'строка чата в «Чатах» проекта').toBeVisible({ timeout: 20_000 });
  await projectRow.click();
  await expect(page, 'список проекта направил к владельцу').toHaveURL(new RegExp(`#/project/${projectId}/chat/${chatId}`));
  await expect(page.locator('[data-testid="chat-feed"]')).toBeVisible({ timeout: 20_000 });
  const fromProject = await collectPanelSet(page);
  await closeSheet(page);

  await page.goto(`/#/project/${projectId}/chat/${chatId}`);
  await expect(page.locator('[data-testid="chat-feed"]')).toBeVisible({ timeout: 20_000 });
  const fromLink = await collectPanelSet(page);
  await page.screenshot({ path: path.join(SHOTS, '1-link-panels.png') });

  test.info().annotations.push({ type: 'panel-set', description: fromHub.join(' | ') });
  expect(fromHub.length, 'набор не пуст').toBeGreaterThan(0);
  expect(fromProject, 'список проекта = хаб').toEqual(fromHub);
  expect(fromLink, 'ссылка = хаб').toEqual(fromHub);
  const body = await page.locator('body').innerText();
  expect(body.includes('Панель на компьютере'), 'заглушек «Панель на компьютере» нет').toBe(false);
  expect(await page.getByRole('dialog').count(), 'ровно одна шторка').toBe(1);
  expect(await page.locator('[data-testid="chat-panel"]').count(), 'один смонтированный ChatPanel').toBe(1);
  expect(errors.filter(e => !/favicon|ResizeObserver/.test(e)), 'ошибки консоли').toEqual([]);
});

// 2. До отправки: панели доступны, файл открывается и «назад» возвращает в тот же чат.
test('2. Пустой проектный чат: до первого сообщения панели доступны, файл открывается и возвращает', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const errors = collectConsoleErrors(page);
  await page.goto(`/#/project/${projectId}/chat/${emptyChatId}`);
  await expect(page.locator('[data-testid="chat-panel"]')).toBeVisible({ timeout: 20_000 });

  await firstVisible(page, 'Панели').click();
  await expect(page.getByRole('dialog')).toBeVisible();
  const fileRow = page.locator('[data-testid="file-row-readme.md"]');
  if (!(await fileRow.isVisible().catch(() => false))) await firstVisible(page, 'Файлы').click();
  await expect(fileRow, 'файл виден в панели до отправки').toBeVisible({ timeout: 20_000 });
  await page.screenshot({ path: path.join(SHOTS, '2-before-send-files.png') });
  await fileRow.click();

  await expect(page.getByRole('button', { name: 'К списку файлов' }), 'назад экрана файла').toBeVisible({ timeout: 15_000 });
  await page.screenshot({ path: path.join(SHOTS, '2-file-screen.png') });
  await page.getByRole('button', { name: 'К списку файлов' }).click();
  await expect(page.getByRole('dialog'), 'назад из файла вернул шторку').toBeVisible({ timeout: 15_000 });
  await closeSheet(page);
  await page.screenshot({ path: path.join(SHOTS, '2-after-back.png') });
  await expect(page.locator('[data-testid="chat-panel"]'), 'чат на месте после возврата').toBeVisible();
  expect(errors.filter(e => !/favicon|ResizeObserver/.test(e)), 'ошибки консоли').toEqual([]);
});

// 3. Возврат: браузерные назад/вперёд, якорь/смещение/выделение/черновик/вложение, плашка.
test('3. Возврат из файла: тот же чат, якорь, смещение, выделение, черновик и вложение', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const errors = collectConsoleErrors(page);
  const { before, selected } = await prepareReader(page);

  await openFileFromChatPanel(page);
  const chipOnFile = await page.locator('[data-testid="return-to-chat-chip"]').count();
  // Плашка — тач-цель: обе стороны ≥40 (критерий приёмки).
  if (chipOnFile) {
    const cb = await page.locator('[data-testid="return-to-chat-chip"]').first().boundingBox();
    expect(cb && cb.width >= 40 && cb.height >= 40, `плашка ≥40 (${cb ? `${Math.round(cb.width)}x${Math.round(cb.height)}` : 'нет bbox'})`).toBeTruthy();
  }
  await page.screenshot({ path: path.join(SHOTS, '3-file-from-chat.png') });

  await page.goBack();
  await expect(page.getByRole('button', { name: 'К списку файлов' }), 'назад закрыл ровно один слой').toHaveCount(0, { timeout: 15_000 });
  await expect(page.locator('[data-testid="chat-panel"]'), 'браузерный назад вернул в тот же чат').toBeVisible();
  expect(await page.getByRole('dialog').count(), 'не больше одной шторки').toBeLessThanOrEqual(1);
  if (await page.getByRole('dialog').count()) await closeSheet(page);

  const after = await page.evaluate(feedState) as { scrollTop: number; anchor: string } | null;
  const selectionAfter = await page.evaluate(readSelection) as string;
  const draftAfter = await page.locator('textarea.cc-composer-input').inputValue();
  const attachAfter = await page.getByTitle('readme.md').count();
  // Мягко: собираем ВСЕ свидетельства состояния в одном прогоне, даже если позиция
  // не восстановилась (иначе первая же неудача скрывает остальные).
  expect.soft(after?.anchor, 'тот же якорь после возврата').toBe(before.anchor);
  expect.soft(Math.abs((after?.scrollTop ?? 0) - before.scrollTop), 'смещение восстановлено (±2px)').toBeLessThanOrEqual(2);
  expect.soft(selectionAfter, 'выделение пережило уход в файл').toBe(selected);
  expect.soft(draftAfter, 'черновик на месте').toContain(`черновик Q0 ${fx.stamp}`);
  expect.soft(attachAfter, 'вложение на месте').toBeGreaterThan(0);
  test.info().annotations.push({
    type: 'return-state',
    description: `якорь ${before.anchor}→${after?.anchor}; scrollTop ${before.scrollTop}→${after?.scrollTop}; `
      + `выделение ${selected.length}→${selectionAfter.length} симв.; черновик ${draftAfter.length}; вложений ${attachAfter}`,
  });

  await page.goForward();
  await expect(page.getByRole('button', { name: 'К списку файлов' }), 'вперёд вернул файл').toBeVisible({ timeout: 15_000 });
  expect(await page.getByRole('button', { name: 'К списку файлов' }).count(), 'вперёд не удваивает слой').toBe(1);

  // Без выданного билета плашки нет: прямая ссылка на файл без чата.
  const page2 = await page.context().newPage();
  await page2.setViewportSize({ width: 390, height: 844 });
  await page2.goto(`/#/project/${projectId}/file/readme.md`);
  await expect(page2.locator('[data-testid="chat-panel"]'), 'чата на прямой ссылке файла нет').toHaveCount(0);
  expect(await page2.locator('[data-testid="return-to-chat-chip"]').count(), 'без чата плашки нет').toBe(0);
  await page2.close();

  expect(errors.filter(e => !/favicon|ResizeObserver/.test(e)), 'ошибки консоли').toEqual([]);
  test.info().annotations.push({ type: 'return-chip', description: `return-to-chat-chip на экране файла: ${chipOnFile}` });
});

// 3б. Плашка возврата — отдельный путь возврата из постановки Q0.
test('3б. Плашка возврата на экране файла: видна и возвращает в тот же чат', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await prepareReader(page);
  await openFileFromChatPanel(page);
  await page.screenshot({ path: path.join(SHOTS, '3b-file-chip.png') });
  const chip = page.locator('[data-testid="return-to-chat-chip"]');
  await expect(chip, 'плашка возврата на экране файла из чата').toBeVisible({ timeout: 10_000 });
  await chip.click();
  await expect(page.locator('[data-testid="chat-panel"]'), 'плашка вернула в тот же чат').toBeVisible({ timeout: 15_000 });
});

// 3в. Цели шторки в режиме заполнения: ручка «Опустить до половины» и крестик «Закрыть» — ≥40.
test('3в. Цели шторки в режиме заполнения: ручка и крестик ≥40 на 360 и 390 в обеих темах', async ({ page }) => {
  test.setTimeout(150_000);
  const small: string[] = [];
  const measured: string[] = [];
  const vps = [{ width: 360, height: 840 }, { width: 390, height: 844 }];
  for (const theme of THEMES) {
    for (const vp of vps) {
      const at = `${theme}/${vp.width}`;
      await page.setViewportSize(vp);
      await page.goto(`/#/project/${projectId}/chat/${chatId}`);
      await expect(page.locator('[data-testid="chat-panel"]')).toBeVisible({ timeout: 20_000 });
      await page.evaluate(t => {
        localStorage.setItem('theme-mode', t);
        document.documentElement.dataset.theme = t;
      }, theme);
      await firstVisible(page, 'Панели').click();
      await expect(page.getByRole('dialog')).toBeVisible();
      // Лист панелей в режиме заполнения: ручка сверху, крестик в шапке.
      for (const name of ['Опустить до половины', 'Закрыть']) {
        const loc = page.getByRole('button', { name, exact: true }).filter({ visible: true });
        await expect(loc, `цель «${name}» есть в шторке (${at})`).toHaveCount(1);
        const bs = await loc.first().boundingBox();
        const w = bs ? bs.width : NaN;
        const h = bs ? bs.height : NaN;
        measured.push(`${at}: «${name}» ${bs ? `${w.toFixed(2)}x${h.toFixed(2)}` : 'нет bbox'}`);
        if (!bs || w < 40 || h < 40) {
          small.push(`${at}: «${name}» ${bs ? `${w.toFixed(2)}x${h.toFixed(2)}` : 'нет bbox'}`);
        }
      }
      await page.screenshot({ path: path.join(SHOTS, `3v-sheet-${theme}-${vp.width}.png`) });
      await closeSheet(page);
    }
  }
  test.info().annotations.push({ type: 'sheet-targets', description: `цели<40: ${small.join('; ') || 'нет'}` });
  test.info().annotations.push({ type: 'sheet-targets-raw', description: measured.join('; ') });
  expect(small, 'цели шторки в режиме заполнения ≥40').toEqual([]);
});

// 4. Личное: только личный набор; проект без чата; неразрешённый проект не подменяется личным.
test('4. Личный чат — только личный набор; проект без чата; чужой проект не подменяется личным', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const errors = collectConsoleErrors(page);
  await openChatFromHub(page, fx.personalName);
  await expect(page.locator('[data-testid="chat-panel"]'), 'личный чат открыт').toBeVisible({ timeout: 20_000 });

  const set = await collectPanelSet(page);
  await page.screenshot({ path: path.join(SHOTS, '4-personal-panels.png') });
  await closeSheet(page);

  const projectOnly = ['Команда', 'Навыки', 'Граф кода', 'Архитектура', 'Знания', 'Документы', 'Изменения', 'Задачи'];
  expect(set.filter(x => projectOnly.includes(x)), 'проектных панелей в личном наборе 0').toEqual([]);
  expect(set, 'личный набор не пуст').not.toEqual([]);
  test.info().annotations.push({ type: 'personal-set', description: set.join(' | ') });

  // Проект без чата: проектный набор без сессионных панелей.
  await page.goto(`/#/project/${emptyProjectId}`);
  await expect(page.locator('body')).toContainText('qa-m2q0-безчатов', { timeout: 20_000 });
  const projectSet = await collectPanelSet(page);
  await page.screenshot({ path: path.join(SHOTS, '4-project-no-chat.png') });
  await closeSheet(page);
  expect(projectSet, 'проект без чата: есть проектные панели').toContain('Файлы');
  expect(projectSet.includes('Контекст'), 'сессионной панели «Контекст» вне чата нет').toBe(false);

  // Неразрешённый проект не подменяется личным.
  await page.goto('/#/project/00000000-0000-0000-0000-000000000000/chat/11111111-1111-1111-1111-111111111111');
  await page.waitForTimeout(2000);
  expect(page.url().includes(`/chats/${personalChatId}`), 'личный чат не подставлен').toBe(false);
  expect(await page.locator('[data-testid="chat-panel"]').count(), 'чата на неразрешённом проекте нет').toBe(0);
  await page.screenshot({ path: path.join(SHOTS, '4-unknown-project.png') });

  expect(errors.filter(e => !/favicon|ResizeObserver/.test(e)), 'ошибки консоли').toEqual([]);
});

// 5. Размеры: 360×840 и 390×844, обе темы — цели ≥40, без горизонтальных переполнений.
test('5. Размеры 360 и 390, обе темы: цели ≥40, нет переполнений в шторке и на экране файла', async ({ page }) => {
  test.setTimeout(150_000);
  const errors = collectConsoleErrors(page);
  const small: string[] = [];
  const overflows: string[] = [];
  const vps = [{ width: 360, height: 840 }, { width: 390, height: 844 }];
  for (const theme of THEMES) {
    await page.setViewportSize(vps[0]);
    await page.goto(`/#/project/${projectId}/chat/${chatId}`);
    await expect(page.locator('[data-testid="chat-panel"]')).toBeVisible({ timeout: 20_000 });
    // Тема — тем же ключом, что читает lib/themeMode, и сразу в dataset (без перезагрузки).
    await page.evaluate(t => {
      localStorage.setItem('theme-mode', t);
      document.documentElement.dataset.theme = t;
    }, theme);

    for (const vp of vps) {
      const at = `${theme}/${vp.width}`;
      await page.setViewportSize(vp);
      if (await page.locator('.cc-overlay').count()) {
        await page.screenshot({ path: path.join(SHOTS, `dbg-overlay-${theme}-${vp.width}.png`) });
        await closeSheet(page);
      }
      await firstVisible(page, 'Панели').click();
      await expect(page.getByRole('dialog')).toBeVisible();
      await firstVisible(page, 'Все панели').click();
      await expect(page.getByRole('dialog').getByText('Все панели').first()).toBeVisible();

      const m = await page.evaluate(`(() => {
        const d = document.querySelector('[role="dialog"]');
        const small = [];
        for (const el of d.querySelectorAll('button, [role="button"]')) {
          const r = el.getBoundingClientRect();
          if (r.width === 0 || r.height === 0) continue;
          if (r.width < 40 || r.height < 40) small.push((el.getAttribute('aria-label') || el.innerText || '').trim().slice(0, 30) + ' ' + Math.round(r.width) + 'x' + Math.round(r.height));
        }
        const doc = document.documentElement;
        return { small, overflow: doc.scrollWidth - doc.clientWidth };
      })()`) as { small: string[]; overflow: number };
      for (const s of m.small) small.push(`${at}: ${s}`);
      if (m.overflow > 1) overflows.push(`${at}: ${m.overflow}px`);
      await page.screenshot({ path: path.join(SHOTS, `5-sheet-${theme}-${vp.width}.png`) });
      await closeSheet(page);

      // Экран файла — только на 390: шапка/тело, «назад» ≥40.
      if (vp.width === 390) {
        await firstVisible(page, 'Панели').click();
        await expect(page.getByRole('dialog')).toBeVisible();
        if (!(await page.locator('[data-testid="file-row-readme.md"]').isVisible().catch(() => false))) {
          await firstVisible(page, 'Файлы').click();
        }
        await page.locator('[data-testid="file-row-readme.md"]').click();
        const back = page.getByRole('button', { name: 'К списку файлов' });
        await expect(back).toBeVisible({ timeout: 15_000 });
        const bs = await back.boundingBox();
        if (!bs || bs.width < 40 || bs.height < 40) small.push(`${at}: назад на файле ${bs ? `${Math.round(bs.width)}x${Math.round(bs.height)}` : 'нет'}`);
        const fo = await page.evaluate(`document.documentElement.scrollWidth - document.documentElement.clientWidth`) as number;
        if (fo > 1) overflows.push(`${at}: файл ${fo}px`);
        await page.screenshot({ path: path.join(SHOTS, `5-file-${theme}-${vp.width}.png`) });
        await page.keyboard.press('Escape');
        await page.waitForTimeout(200);
      }
    }
  }
  test.info().annotations.push({ type: 'sizes', description: `цели<40: ${small.join('; ') || 'нет'}; переполнения: ${overflows.join('; ') || 'нет'}` });
  expect(overflows, 'горизонтальных переполнений нет').toEqual([]);
  expect(small, 'все цели ≥40').toEqual([]);
  expect(errors.filter(e => !/favicon|ResizeObserver/.test(e)), 'ошибки консоли').toEqual([]);
});

// 3г. Выделение ВНЕ ленты: не превращается в ложный возврат и не снимается само.
test('3г. Выделение вне ленты не прилипает как ложный возврат и не снимается', async ({ page }) => {
  test.setTimeout(150_000);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`/#/project/${projectId}/chat/${chatId}`);
  await expect(page.locator('[data-testid="chat-feed"]')).toBeVisible({ timeout: 20_000 });

  // Текстовый узел ВНЕ ленты (шапка/заголовок) — это и есть «выделение не из ленты».
  const pickOutside = `(() => {
    const feed = document.querySelector('[data-testid="chat-feed"]');
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    let node = walker.nextNode();
    while (node) {
      const el = node.parentElement;
      const text = node.textContent || '';
      const ok = el && !feed?.contains(el) && el.offsetParent !== null
        && text.trim().length >= 10
        && !['SCRIPT', 'STYLE', 'TEXTAREA', 'INPUT', 'OPTION'].includes(el.tagName);
      if (ok) {
        const range = document.createRange();
        range.setStart(node, 0);
        range.setEnd(node, Math.min(12, text.length));
        const sel = window.getSelection();
        sel.removeAllRanges();
        sel.addRange(range);
        return sel.toString();
      }
      node = walker.nextNode();
    }
    return '';
  })()`;

  const outside = await page.evaluate(pickOutside) as string;
  expect(outside.length, 'выделение вне ленты установлено').toBeGreaterThan(4);
  await page.screenshot({ path: path.join(SHOTS, '3g-selection-outside.png') });

  // Уход в файл и возврат: выделение вне ленты не должно стать «выделением ленты».
  await openFileFromChatPanel(page);
  await page.goBack();
  await expect(page.locator('[data-testid="chat-panel"]'), 'вернулись в чат').toBeVisible({ timeout: 15_000 });
  const afterReturn = await page.evaluate(readSelection) as string;
  const feedText = await page.evaluate(`(() => {
    const feed = document.querySelector('[data-testid="chat-feed"]');
    return feed ? (feed.innerText || '').slice(0, 400) : '';
  })()`) as string;
  await page.screenshot({ path: path.join(SHOTS, '3g-after-return.png') });

  expect.soft(afterReturn.includes(outside), 'выделение вне ленты не прилипло как возврат').toBe(false);
  expect.soft(afterReturn.length, 'после возврата без выделения в ленте пусто').toBe(0);
  expect.soft(
    feedText.length > 0 && afterReturn.length > 0 && feedText.includes(afterReturn.slice(0, 20)),
    'прилипло выделение из ленты, которого не выделяли',
  ).toBe(false);
  // В поле ввода выделение не появилось само.
  const taSel = await page.evaluate(`(() => {
    const ta = document.querySelector('textarea.cc-composer-input');
    return ta ? { s: ta.selectionStart, e: ta.selectionEnd, v: ta.value } : null;
  })()`) as { s: number; e: number; v: string } | null;
  expect.soft(taSel?.s, 'в поле ввода нет выделения').toBe(taSel?.e ?? -1);

  // Живое выделение вне ленты после возврата не снимается само.
  const again = await page.evaluate(pickOutside) as string;
  expect(again.length, 'выделение вне ленты ставится снова').toBeGreaterThan(4);
  await page.waitForTimeout(800);
  const kept = await page.evaluate(readSelection) as string;
  expect(kept, 'выделение вне ленты пережило возврат без снятия').toBe(again);

  // Шторку панелей закрываем за собой: оставленный слой иначе ловит следующий
  // тест (на замерах целей шторки уже видели: 3в краснел после 3г).
  if (await page.locator('.cc-overlay').count()) await closeSheet(page);
});
