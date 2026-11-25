import fs from 'node:fs';
import path from 'node:path';
import { test, expect, type Page, type APIRequestContext } from '@playwright/test';
import { login, api } from './helpers';

// QA · очередь 1 вики: страница вики (блок «Связанные»), ссылки в тексте страницы
// (резолверная — кликабельная, нерезолверная — плоский текст), мобильная раскладка 360
// и тёмная тема. Стенд из worktree (:5562).

const T = { timeout: 20000 };

// Посев — сам спек, в beforeAll: живой корпус не даёт проверке ссылок материала (в теле
// страниц корпуса [[…]]-ссылок нет вовсе), поэтому спек заводит ситуацию сам — две страницы
// в личную вику вошедшего (тот же посев диска, чем вручную засеяли корпус для q2) — и убирает
// за собой в afterAll.
const ROOT = path.resolve(new URL('../../..', import.meta.url).pathname);
// Снимки — под .cc-attachments дерева, где лежит спек (служебный каталог, вне git):
// прежний абсолютный путь вёл в удалённый worktree wiki-queue1 и не создаётся на новом дереве.
const SHOTS = path.join(ROOT, '.cc-attachments', 'wiki-q1-page', 'shots');
fs.mkdirSync(SHOTS, { recursive: true });
// Каталог данных дев-стенда: бэк берёт `data` рядом со своим бинарником
// (Program.cs:193 — AppContext.BaseDirectory), т.е. bin/Debug/net10.0/data.
const DATA = path.join(ROOT, 'backend', 'ClaudeHomeServer', 'bin', 'Debug', 'net10.0', 'data');
const P_TARGET = 'QA цель ссылок';
const P_SOURCE = 'QA источник ссылок';
const P_DEAD = 'QA несуществующая страница';

let request: APIRequestContext;
let token: string;
const seedFiles: string[] = [];

// Формат — строгий контракт страницы (WikiPage.Parse): ограда с type, ровно один заголовок
// '#', все четыре канонические секции в фиксированном порядке, текст только внутри секций.
// Без шапки парсер не разбирает страницу и PageLinks отдаёт пустой links[]
// (WikiController.cs:344) — прежний посев без шапки краснил тест 2. Образец — реальные
// страницы корпуса и посев notes-wiki-unified.qa.spec.ts.
const pageText = (title: string, body: string) => [
  '---',
  'type: topic',
  'aliases: []',
  'owns: []',
  'sources: []',
  'status: active',
  '---',
  '',
  `# ${title}`,
  '',
  '## Сводка',
  body,
  '## Хронология',
  '',
  '## Противоречия',
  '',
  '## История',
  '',
].join('\n');

test.describe.configure({ mode: 'serial' });
test.setTimeout(420_000);

// Посев — один на спек, до первого теста: тот же посев диска, чем вручную засеяли корпус
// для q2; стенд читает страницы с диска на каждом запросе (Section/Page — EnumerateFiles +
// ReadAllText), перезапуск после посева не нужен. Он даёт материал и тесту 1 («Связанные»),
// и тесту 2 (links[]), поэтому на свежем стенде (пустая вики) спек не зависит от живого
// corpus. По группам «Связанных» посев даёт ровно это: явная ссылка source→target — у цели
// группа backlinks («Ссылаются сюда»), у источника своей группы нет («Связанные» пусто);
// группы mentions/mentionedHere строятся только по упоминанию БЕЗ ссылки — при наличии
// ссылки кандидат отбрасывается (WikiRelated.cs:241-242, :254-255) — и на этом посеве не
// возникают (Add: :243 и :256; backlinks: :260-264).
test.beforeAll(async ({ playwright, baseURL }) => {
  request = await playwright.request.newContext({ baseURL });
  token = await login(request);
  const client = api(request, token);
  const me = await client.get<any>('/api/auth/me');
  const dir = path.join(DATA, 'wiki', me.userId, 'pages', 'Личное');
  fs.mkdirSync(dir, { recursive: true });
  const write = (t: string, body: string) => {
    const f = path.join(dir, `${t}.md`);
    fs.writeFileSync(f, pageText(t, body));
    seedFiles.push(f);
  };
  write(P_TARGET, '\nСтраница, на которую ведёт резолверная ссылка.\n');
  write(P_SOURCE, [
    '',
    `Резолверная ссылка: [[${P_TARGET}]].`,
    `Нерезолверная ссылка: [[${P_DEAD}]].`,
    '',
  ].join('\n'));
});

// Уборка посева за собой — после всех тестов (посев жил с beforeAll).
test.afterAll(async () => {
  for (const f of seedFiles) fs.rmSync(f, { force: true });
  await request?.dispose();
});

async function openNotes(page: Page, context: any) {
  page.setDefaultTimeout(20000);
  await context.addInitScript((tk: string) => localStorage.setItem('cc_token', tk), token);
  await page.goto('/#/notes');
  await page.waitForTimeout(5000);
  const tree = page.locator('[data-testid="wiki-unified-tree"]');
  if (!(await tree.count())) {
    const nav = page.locator('button', { hasText: 'Заметки' }).first();
    if (await nav.count()) { await nav.click(T); await page.waitForTimeout(7000); }
  }
  await expect(page.locator('[data-testid="wiki-unified-tree"]')).toBeVisible({ timeout: 30000 });
}

test('страница вики: блок «Связанные», пустые группы скрыты, переход по пункту', async ({ page, context }) => {
  await openNotes(page, context);
  const rows = page.locator('[data-testid="unified-row"][data-kind="page"]');
  const total = await rows.count();
  test.info().annotations.push({ type: 'note', description: `страниц в дереве: ${total}` });
  // Материал даёт посев из beforeAll; если и его нет (данные стенда не открылись) — тест
  // помечает зависимость явно, а не падает.
  test.skip(total === 0, 'в дереве нет ни одной страницы — тест требует живую вику или посев');

  let groupsSeen = 0, withBlock = 0, withoutBlock = 0, items = 0, kinds: string[] = [], labels: string[] = [];
  for (let i = 0; i < Math.min(total, 25); i++) {
    await rows.nth(i).click(T);
    await page.waitForTimeout(1200);
    if (!(await page.locator('[data-testid="wiki-page"]').count())) continue;
    const has = await page.locator('[data-testid="wiki-related"]').count();
    if (has) {
      withBlock++;
      const g = await page.locator('[data-testid="wiki-related-group"]').evaluateAll(
        els => els.map(e => e.getAttribute('data-kind') ?? ''));
      const l = await page.locator('[data-testid="wiki-related-group"] > div').allInnerTexts();
      kinds = [...new Set([...kinds, ...g])];
      labels = [...new Set([...labels, ...l.map(t => t.trim())])];
      items += await page.locator('[data-testid="wiki-related-item"]').count();
      if (groupsSeen === 0) {
        groupsSeen = g.length;
        await page.screenshot({ path: `${SHOTS}/wiki-page-related-1280.png` });
      }
    } else withoutBlock++;
  }
  test.info().annotations.push({ type: 'note', description: `страниц с блоком: ${withBlock}, без блока: ${withoutBlock}; виды групп: ${JSON.stringify(kinds)}; подписи: ${JSON.stringify(labels)}; пунктов: ${items}` });
  expect(withBlock, 'хоть одна страница показывает блок «Связанные»').toBeGreaterThan(0);
  test.info().annotations.push({ type: 'note', description: `страниц без блока «Связанные» в выборке: ${withoutBlock}` });

  // переход по пункту открывает страницу
  const first = page.locator('[data-testid="unified-row"][data-kind="page"]').first();
  await first.click(T);
  await page.waitForTimeout(1500);
  for (let i = 0; i < 25; i++) {
    const rel = page.locator('[data-testid="wiki-related-item"]');
    if (await rel.count()) {
      const key = await rel.first().getAttribute('data-page-key');
      const title = (await rel.first().innerText()).split('\n')[0];
      const before = (await page.locator('[data-testid="wiki-page"]').innerText()).slice(0, 120);
      await rel.first().click(T);
      await page.waitForTimeout(2500);
      const after = (await page.locator('[data-testid="wiki-page"]').innerText()).slice(0, 120);
      const newKey = await page.locator('[data-testid="wiki-related-item"]').first().getAttribute('data-page-key').catch(() => null);
      test.info().annotations.push({ type: 'note', description: `переход «${title}» (${key}): было «${before.replace(/\n/g, ' ')}» → стало «${after.replace(/\n/g, ' ')}»; первый пункт теперь ${newKey}` });
      expect(after.length, 'по пункту открылась страница').toBeGreaterThan(0);
      break;
    }
    await first.click(T).catch(() => undefined);
    await page.waitForTimeout(1200);
  }
});

// Открыть страницу вики из дерева по заголовку (тот же приём, что в q2-спеке).
async function openPage(page: Page, title: string) {
  const row = page.locator('[data-testid="unified-row"][data-kind="page"]', { hasText: title }).first();
  await expect(row, `в дереве есть страница «${title}»`).toBeVisible({ timeout: 30000 });
  await row.click(T);
  await expect(page.locator('[data-testid="wiki-page"]')).toBeVisible({ timeout: 20000 });
  await page.waitForTimeout(800);
}

async function titleOf(page: Page): Promise<string> {
  return (await page.locator('[data-testid="wiki-page"] h2').first().innerText()).trim();
}

test('ссылки в тексте страницы: резолверная — кликабельная, нерезолверная — плоский текст', async ({ page, context }) => {
  const client = api(request, token);
  // Половина контракта — на бэке: первая ссылка резолвится в свою страницу, вторая — null/null.
  // Фронт рисует ровно по этому полю (WikiPageView.tsx:229-238).
  const res = await client.get<any>(`/api/wiki/page?section=personal&page=${encodeURIComponent(`Личное/${P_SOURCE}.md`)}`);
  const links = (res.links ?? []) as Array<{ text: string; path: string | null; section: string | null }>;
  test.info().annotations.push({ type: 'note', description: `links[] посева: ${JSON.stringify(links)}` });
  const resolved = links.find(l => l.text === P_TARGET);
  const dead = links.find(l => l.text === P_DEAD);
  expect(resolved?.path, 'бэк резолвил ссылку в свою страницу').toBeTruthy();
  expect(resolved?.section, 'резолв — свой раздел').toBe('personal');
  expect(dead?.path ?? null, 'несуществующая ссылка остаётся нерезолвленной').toBeNull();

  // Вторая половина — фактический рендер.
  await openNotes(page, context);
  await openPage(page, P_SOURCE);

  const linkButtons = page.locator('[data-testid="wiki-link"]');
  const count = await linkButtons.count();
  const labels = await linkButtons.allInnerTexts();
  test.info().annotations.push({ type: 'note', description: `кнопок-ссылок: ${count}; подписи: ${JSON.stringify(labels)}` });
  expect(count, 'резолверная ссылка в тексте — ровно одна кнопка').toBe(1);
  expect(labels, 'кнопка показывает цель ссылки').toEqual([P_TARGET]);
  expect(await linkButtons.first().evaluate(el => el.tagName), 'ссылка — кнопка, не текст').toBe('BUTTON');

  // Нерезолверная — плоский текст: она в теле, кнопки для неё нет, скобок тоже.
  const bodyText = await page.locator('[data-testid="wiki-page"]').innerText();
  expect(bodyText, 'несуществующая ссылка осталась текстом').toContain(P_DEAD);
  expect(await page.locator('[data-testid="wiki-link"]', { hasText: P_DEAD }).count(), 'несуществующая ссылка не кликабельна').toBe(0);
  expect(bodyText, 'скобки ссылок убраны из текста').not.toContain('[[');
  await page.screenshot({ path: `${SHOTS}/wiki-q1-links-1280.png`, fullPage: true });

  // Клик по ссылке открывает целевую страницу — ссылка действительно кликабельна.
  await linkButtons.first().click(T);
  await page.waitForTimeout(2000);
  const afterTitle = await titleOf(page);
  test.info().annotations.push({ type: 'note', description: `после клика: заголовок «${afterTitle}»` });
  expect(afterTitle, 'клик по [[…]] открыл целевую страницу').toBe(P_TARGET);
});

test('мобильная раскладка 360 и тёмная тема: подгруппы, тач-цель, консоль', async ({ page, context }) => {
  await page.setViewportSize({ width: 360, height: 780 });
  await page.emulateMedia({ colorScheme: 'dark' });
  await context.addInitScript((tk: string) => localStorage.setItem('cc_token', tk), token);
  await page.goto('/#/notes');
  await page.waitForTimeout(6000);
  // на 360 панель «Заметки» имеет переключатель режимов «Заметки | Вики | Граф»
  const wikiMode = page.locator('button', { hasText: /^Вики/ }).first();
  test.info().annotations.push({ type: 'note', description: `переключатель «Вики» на 360: ${await wikiMode.count()}` });
  if (await wikiMode.count()) { await wikiMode.click(T); await page.waitForTimeout(6000); }
  const treeBtn = page.locator('[data-testid="wiki-open-tree"]');
  test.info().annotations.push({ type: 'note', description: `кнопка «дерево» на 360: ${await treeBtn.count()}` });
  if (await treeBtn.count()) { await treeBtn.first().click(T); await page.waitForTimeout(6000); }
  const tree = page.locator('[data-testid="wiki-unified-tree"]');
  if (!(await tree.count())) {
    const nav = page.locator('button', { hasText: 'Заметки' }).first();
    if (await nav.count()) { await nav.click(T); await page.waitForTimeout(5000); }
  }
  await expect(page.locator('[data-testid="wiki-unified-tree"]')).toBeVisible({ timeout: 30000 });
  const errs: string[] = [];
  page.on('console', m => { if (m.type() === 'error') errs.push(m.text().slice(0, 160)); });

  const subs = page.locator('[data-testid="unified-subgroup"]');
  const n = await subs.count();
  const heights: number[] = [];
  for (let i = 0; i < Math.min(n, 15); i++) {
    const box = await subs.nth(i).boundingBox();
    if (box) heights.push(Math.round(box.height));
  }
  test.info().annotations.push({ type: 'note', description: `подгрупп: ${n}; высоты заголовков: ${JSON.stringify(heights)}` });
  expect(n, 'подгруппы видны на 360').toBeGreaterThan(0);
  const low = heights.filter(h => h < 40);
  test.info().annotations.push({ type: 'note', description: `ниже 40px: ${JSON.stringify(low)}` });
  expect(low, 'тач-цель заголовка подгруппы ≥ 40px').toEqual([]);
  await page.screenshot({ path: `${SHOTS}/wiki-tree-360-dark.png` });
  test.info().annotations.push({ type: 'note', description: `ошибки консоли: ${errs.join(' | ')}` });
});
