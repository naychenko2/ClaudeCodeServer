import { test, expect, type Page } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { newWorld, openChat, primary, ref, w } from './contextRowMock';

// Строка контекста над полем ввода (ADR-023, 1ф-2). Бэкенд не нужен: API контекста и хабы — моки
// (живого API контекста на момент написания нет), dist раздаётся статикой. Запуск:
//   cd frontend; npm run build; npx vite preview --port 5322 --strictPort &
//   PLAYWRIGHT_BASE_URL=http://127.0.0.1:5322 CR_SHOTS_DIR=../.cc-attachments/context-row npx playwright test e2e/context-row.spec.ts

const SHOTS = process.env.CR_SHOTS_DIR || '';
test.use({ serviceWorkers: 'block' });

const row = (page: Page) => page.locator('[data-context-row]');
const chip = (page: Page, kind: string) => row(page).locator(`[data-chip="${kind}"]`);
const D = { width: 1440, height: 900 };
const M = { width: 360, height: 780 };

// Вертикаль картинок при imageRemote читает нить объекта (kind.tsx, versions.find):
// без неё thumb вертикали крашит страницу. Нить-заглушка с версией v2 объекта
const heroThreads = () => [{
  id: 'thread-hero', file: 'images/hero.png', lineage: [], draftFolder: null,
  stacks: [], currentStackId: null, currentStepId: null, settings: null, pendingJobId: null,
  createdAt: '2026-10-03T10:00:00Z',
  versions: [{ id: 'v2', number: 2, jobId: 'j1', variant: 1, baseVersionId: 'origin', baseStepId: null, steps: [], currentStepId: null, createdAt: '2026-10-03T10:00:00Z' }],
  currentVersionId: 'v2',
}];

async function shot(page: Page, name: string) {
  if (!SHOTS) return;
  fs.mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: path.join(SHOTS, name) });
}

// Строка и её чипы ни на пиксель не шире номиналов: не наезжают друг на друга
async function noOverlap(page: Page) {
  const boxes = await row(page).locator('[data-chip]').evaluateAll(els => els.map(e => { const r = e.getBoundingClientRect(); return [r.left, r.right]; }));
  for (let i = 1; i < boxes.length; i++) expect(boxes[i][0], 'чипы не наезжают').toBeGreaterThanOrEqual(boxes[i - 1][1] - 0.5);
}

test('1440: строка из ветки, объекта и референсов; страница не прокручивается вбок', async ({ page }) => {
  // imageRemote: чип объекта рисует подпись вида (image-editor — MF-remote, без него — «Раздел не загрузился»)
  newWorld({ imageRemote: true, threads: heroThreads(), imageCatalog: { providers: [] }, ctx: { primary: primary(), refs: [ref('r1', 'Аня'), ref('r2', 'palette.png')] } });
  await openChat(page, { vp: D });
  await expect(row(page)).toBeVisible({ timeout: 30_000 });
  await expect(chip(page, 'git')).toBeVisible();
  await expect(chip(page, 'primary')).toContainText('hero.png');
  await expect(chip(page, 'primary')).toContainText('v2');
  await expect(chip(page, 'ref')).toHaveCount(2);
  await expect(chip(page, 'exec'), '«Чем» в «Чате» не рисуется').toHaveCount(0);
  // Высота десктопной строки — губа composerLip: row 32 + edge 4 + inner 15 + рамка 2 = 53
  // (lib/design.ts:247, shell в ContextRowView.tsx). Губа такая с 07.10 (a7fc60f57),
  // ассерт не обновлялся с 03.10 — дефект 541d3408 (перевыдача c261bdda)
  expect((await row(page).boundingBox())!.height).toBe(53);
  await noOverlap(page);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await shot(page, 'row-1440.png');
});

test('1440: ветка при свободном месте без многоточия, имя целиком', async ({ page }) => {
  newWorld({ ctx: { primary: primary(), refs: [ref('r1', 'Аня')] } });
  await openChat(page, { vp: D });
  await expect(row(page)).toBeVisible({ timeout: 30_000 });
  const cut = await chip(page, 'git').locator('span').first().evaluate(() => {
    const el = document.querySelector('[data-chip="git"] span') as HTMLElement | null;
    return el ? el.scrollWidth > el.clientWidth + 1 : false;
  });
  expect(cut, 'имя ветки не режется').toBe(false);
  await expect(chip(page, 'git')).toContainText('feat/video-editor');
  await shot(page, 'git-1440.png');
});

// Р-2: на телефоне губа — одна смысловая строка «Где · С чем · Чем»; референсы — отдельной
// строкой над ней. Инвариант держится при любом составе контекста.
for (const width of [360, 390]) {
  test(`${width}: одна главная строка (ветка · объект · модель), хост ≤ 48, страница не уезжает вбок`, async ({ page }) => {
    // Без refs: ровно одна строка data-row-line="main". Вертикаль картинок не грузим:
    // c1 — про раскладку губы, а не про подпись вида (MF-remote редактора в моке без
    // полного окружения падает на format(), к Р-2 это не относится)
    newWorld({ ctx: { primary: primary() } });
    await openChat(page, { vp: { width, height: 780 } });
    await expect(row(page)).toBeVisible({ timeout: 30_000 });
    await expect(row(page).locator('[data-row-line]')).toHaveCount(1);
    const main = row(page).locator('[data-row-line="main"]');
    await expect(main).toHaveCount(1);
    await expect(row(page).locator('[data-row-line="refs"]')).toHaveCount(0);
    // Высота хоста губы: 4 (поле) + 28 (строка) + 14 (заезд под поле) + 2 (рамка) = 48
    const hostBox = (await page.locator('[data-context-row-host]').boundingBox())!;
    expect(hostBox.height, `хост ${hostBox.height} px`).toBeLessThanOrEqual(48);
    await expect(chip(page, 'git')).toBeVisible();
    // Объект в строке (подпись вида без вертикали может быть плашкой — раскладке это не мешает)
    await expect(chip(page, 'primary')).toBeVisible();
    // Чип «Чем отвечает» — в той же строке, а не отдельной
    await expect(main.locator('[data-chip-answer]')).toBeVisible();
    await noOverlap(page);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await shot(page, `row-${width}.png`);
  });
}

// c2 (2555fa12): референсы — отдельной строкой над главной, без обрезки тап-зон
test('360: 2 refs — отдельная строка refs, «+N» и крестик кликабельны целиком (≥ 36)', async ({ page }) => {
  newWorld({ ctx: { primary: primary(), refs: [ref('r1', 'Аня'), ref('r2', 'palette.png')] } });
  await openChat(page, { vp: M });
  await expect(row(page)).toBeVisible({ timeout: 30_000 });
  await expect(row(page).locator('[data-row-line]')).toHaveCount(2);
  const lines = await row(page).locator('[data-row-line]').evaluateAll(els => els.map(e => e.getAttribute('data-row-line')));
  // refs лежит выше главной — порядок DOM совпадает с визуальным
  expect(lines).toEqual(['refs', 'main']);
  const refsLine = row(page).locator('[data-row-line="refs"]');
  expect(await refsLine.evaluate(el => el.scrollWidth <= el.clientWidth + 1), 'строка refs без бокового переполнения').toBe(true);
  // Реальная высота тап-зон не срезана вертикальным клипом: у «+N» и крестика зона 40
  const moreBox = (await refsLine.locator('[data-chip="more"]').boundingBox())!;
  expect(moreBox.height, `зона «+N» ${moreBox.height} px`).toBeGreaterThanOrEqual(36);
  const xBox = (await refsLine.locator('[data-chip-x]').first().boundingBox())!;
  expect(xBox.height, `зона крестика ${xBox.height} px`).toBeGreaterThanOrEqual(36);
  // Точка внутри зоны «+N» действительно попадает в неё (elementFromPoint)
  const inside = await page.evaluate(([x, y]) => {
    const el = document.elementFromPoint(x, y);
    return !!el?.closest('[data-chip="more"]');
  }, [moreBox.x + moreBox.width / 2, moreBox.y + moreBox.height - 4]);
  expect(inside, 'низ зоны «+N» не перехвачен соседом').toBe(true);
  // Крестик и «+N» работают: тап по «+N» открывает «Подключено к ходу»
  await chip(page, 'more').click();
  await expect(page.getByText('Подключено к ходу').first()).toBeVisible();
  await page.keyboard.press('Escape');
  await shot(page, 'row-360-refs.png');
});

// c3: тап по нижней кромке строки refs не открывает меню нижней строки
test('360: кромка refs не перекрыта тап-зоной главной строки; тап не открывает чужое меню', async ({ page }) => {
  newWorld({ ctx: { primary: primary(), refs: [ref('r1', 'Аня')] } });
  await openChat(page, { vp: M });
  await expect(row(page)).toBeVisible({ timeout: 30_000 });
  const refsBox = (await row(page).locator('[data-row-line="refs"]').boundingBox())!;
  const model = page.locator('[data-chip-answer]');
  const modelBox = (await model.boundingBox())!;
  // Точка на нижней кромке строки refs, по вертикали чипа модели главной строки: при зазоре
  // 12 она в зазоре; при сжатом зазоре сюда дотягивался бы тап-слой нижней строки
  const edgeX = modelBox.x + modelBox.width / 2;
  const edgeY = refsBox.y + refsBox.height - 1;
  const hit = await page.evaluate(([x, y]) => {
    const el = document.elementFromPoint(x, y);
    return {
      main: !!el?.closest('[data-row-line="main"]'),
      answer: !!el?.closest('[data-chip-answer]'),
      refs: !!el?.closest('[data-row-line="refs"]'),
    };
  }, [edgeX, edgeY]);
  expect(hit.answer, 'кромка refs захвачена тап-зоной чипа модели').toBe(false);
  expect(hit.main, 'кромка refs захвачена главной строкой').toBe(false);
  expect(hit.refs, 'точка попала в строку refs').toBe(true);
  // Реальный тап по кромке ничего не открывает: ни меню ветки, ни шторки «Чем отвечает»
  await page.mouse.click(edgeX, edgeY);
  await expect(page.getByText('Зафиксировать всё дерево')).toHaveCount(0);
  await expect(page.getByRole('dialog', { name: /Чем отвечает/ })).toHaveCount(0);
  await shot(page, 'row-360-edge.png');
});

// c4: на 360 каждый чип главной строки открывает свою шторку
test('360: чипы открывают «Ветка», «Чем отвечает» и «Подключено к ходу»', async ({ page }) => {
  newWorld({ ctx: { primary: primary(), refs: [ref('r1', 'Аня')] } });
  await openChat(page, { vp: M });
  await expect(row(page)).toBeVisible({ timeout: 30_000 });
  await chip(page, 'git').click();
  await expect(page.getByRole('heading', { name: 'Ветка' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('heading', { name: 'Ветка' })).toHaveCount(0);
  await page.locator('[data-chip-answer]').click();
  await expect(page.getByRole('dialog', { name: /Чем отвечает/ })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog', { name: /Чем отвечает/ })).toHaveCount(0);
  await chip(page, 'more').click();
  await expect(page.getByText('Подключено к ходу').first()).toBeVisible();
  await page.keyboard.press('Escape');
});

test('1440, тёмная тема: строка читается', async ({ page }) => {
  newWorld({ ctx: { primary: primary({ by: 'agent' }), refs: [ref('r1', 'Аня')] } });
  await openChat(page, { vp: D, theme: 'dark' });
  await expect(row(page)).toBeVisible({ timeout: 30_000 });
  await expect(page.locator('[data-agent-mark]').first()).toBeVisible();
  await shot(page, 'row-1440-dark.png');
});

test('строка прилегает к полю ввода (геометрия, не только видимость)', async ({ page }) => {
  newWorld({ ctx: { primary: primary() } });
  await openChat(page, { vp: D });
  await expect(row(page)).toBeVisible({ timeout: 30_000 });
  // Губа строки заезжает под поле (COMPOSER_LIP.overlap = 12 px): низ строки лежит НИЖЕ верха поля,
  // а не висит над ним зазором. Измеряем перекрытие, а не только наличие.
  // boundingBox() = {x, y, width, height}: низ = y + height, верх = y.
  const rowBox = (await row(page).boundingBox())!;
  const cardBox = (await page.locator('[data-composer-card]').boundingBox())!;
  const overlap = rowBox.y + rowBox.height - cardBox.y;
  expect(overlap, `перекрытие строки и поля = ${overlap.toFixed(1)} px (ожидалось ~12, без зазора)`)
    .toBeGreaterThanOrEqual(8);
  expect(overlap).toBeLessThanOrEqual(16);
  await shot(page, 'row-1440-geometry.png');
});

test('✕ снимает объект, «Вернуть» возвращает; референсы не трогаются', async ({ page }) => {
  newWorld({ imageRemote: true, threads: heroThreads(), imageCatalog: { providers: [] }, ctx: { primary: primary(), refs: [ref('r1', 'Аня')] } });
  await openChat(page, { vp: D });
  await expect(chip(page, 'primary')).toBeVisible({ timeout: 30_000 });
  await chip(page, 'primary').locator('[data-chip-x]').click();
  await expect(chip(page, 'primary')).toHaveCount(0);
  await expect(chip(page, 'ref')).toHaveCount(1);
  await expect(page.locator('[data-context-notice]')).toContainText('Выбор снят — поле снова «Чат»');
  await page.locator('[data-undo]').click();
  await expect(chip(page, 'primary')).toContainText('hero.png');
  await expect(page.locator('[data-context-notice]')).toHaveCount(0);
  const puts = w().mutations.filter(m => m.method === 'PUT');
  expect(puts.map(m => (m.body as { kind: string | null }).kind)).toEqual([null, 'image']);
});

test('полоса «Вернуть» стоит в хосте строки', async ({ page }) => {
  newWorld({ ctx: { primary: primary() } });
  await openChat(page, { vp: D });
  await expect(chip(page, 'primary')).toBeVisible({ timeout: 30_000 });
  // Снять объект (✕ на чипе) → полоса «Вернуть» (UndoNotice) встаёт на строке
  await chip(page, 'primary').locator('[data-chip-x]').click();
  await expect(page.locator('[data-context-notice]'), '«Вернуть» не появился').toBeVisible();
  // Полоса — внутри хоста строки ([data-context-row-host]), а не отдельным элементом страницы
  await expect(page.locator('[data-context-row-host] [data-context-notice]'), '«Вернуть» в хосте').toHaveCount(1);
  await shot(page, 'undo-host-1440.png');
});

test('«Вернуть» без текстовой строки: полоса есть, самой строки нет', async ({ page }) => {
  // Ветка ContextRowView без ушка: ни ветки, ни объекта (проект без git) — строки контекста нет,
  // но полоса «Вернуть» обязана остаться (иначе снятый объект не вернуть).
  newWorld({ noGit: true, ctx: { primary: primary() } });
  await openChat(page, { vp: D });
  await expect(chip(page, 'primary')).toBeVisible({ timeout: 30_000 });
  await chip(page, 'primary').locator('[data-chip-x]').click();
  await expect(page.locator('[data-context-notice]'), '«Вернуть» не появился').toBeVisible();
  await expect(page.locator('[data-context-row]'), 'строки контекста нет — объект снят, ветки нет').toHaveCount(0);
  await expect(page.locator('[data-context-row-host] [data-context-notice]'), '«Вернуть» в хосте').toHaveCount(1);
  await page.locator('[data-undo]').click();
  await expect(chip(page, 'primary'), 'объект не вернулся').toBeVisible();
  await expect(page.locator('[data-context-notice]')).toHaveCount(0);
});

test('«+N ›» открывает список подключённого, «Очистить контекст» снимает всё', async ({ page }) => {
  // 6 референсов не влезают в строку: часть уходит в «+N ›»
  const refs = ['Аня', 'palette.png', 'mood.jpg', 'logo.png', 'sky.png', 'sun.png'].map((n, i) => ref(`r${i}`, n, { role: i === 0 ? 'char' : 'style' }));
  newWorld({ ctx: { primary: primary(), refs } });
  await openChat(page, { vp: D });
  await expect(chip(page, 'more')).toBeVisible({ timeout: 30_000 });
  await expect(chip(page, 'more')).toContainText('+');
  await chip(page, 'more').click();
  await expect(page.getByText('Подключено к ходу')).toBeVisible();
  await expect(page.getByText('образец стиля').first()).toBeVisible();
  await shot(page, 'refs-list-1440.png');
  await page.getByText('Очистить контекст').click();
  await expect(chip(page, 'primary')).toHaveCount(0);
  await expect(chip(page, 'ref')).toHaveCount(0);
  expect(w().mutations.some(m => m.method === 'DELETE' && m.path === '/')).toBe(true);
  // ветка остаётся
  await expect(chip(page, 'git')).toBeVisible();
});

test('меню ветки: «Зафиксировать только этот чат» шлёт поручение со списком сохранённых файлов', async ({ page }) => {
  newWorld({ ctx: { primary: primary() }, savedFiles: [{ path: 'images/hero.v2.png', threadKind: 'image', savedAt: '2026-10-03T09:00:00Z' }] });
  await openChat(page, { vp: D });
  await chip(page, 'git').click();
  await expect(page.getByText('Зафиксировать всё дерево')).toBeVisible();
  await expect(page.getByText('Опубликовать 1', { exact: false })).toBeVisible();
  await shot(page, 'git-menu-1440.png');
  await page.getByText('Зафиксировать только этот чат').click();
  await expect.poll(() => w().invocations.filter(i => i.target === 'SendMessage').length).toBeGreaterThan(0);
  const sent = JSON.stringify(w().invocations.find(i => i.target === 'SendMessage')!.args);
  expect(sent).toContain('Зафиксируй');
  expect(sent).toContain('images/hero.v2.png');
});

test('чипа «Руки» в поле ввода нет, полосы «Руки» тоже', async ({ page }) => {
  newWorld({ ctx: { primary: primary() } });
  await openChat(page, { vp: D });
  await expect(page.locator('textarea').last()).toBeVisible({ timeout: 30_000 });
  await expect(page.locator('[data-composer-strip="hands"]')).toHaveCount(0);
  await expect(page.locator('[data-git-strip]')).toHaveCount(0);
});

test('личный чат без объекта: строки нет', async ({ page }) => {
  newWorld({ personal: true });
  await openChat(page, { vp: D });
  await expect(page.locator('textarea').last()).toBeVisible({ timeout: 30_000 });
  await expect(row(page)).toHaveCount(0);
});

test('проект без git и без объекта: строки нет', async ({ page }) => {
  newWorld({ noGit: true, ctx: { primary: null } });
  await openChat(page, { vp: D });
  await expect(page.locator('textarea').last()).toBeVisible({ timeout: 30_000 });
  // Ни ветки, ни объекта — губы нет (ContextRowView возвращает null без предложения «Вернуть»)
  await expect(row(page)).toHaveCount(0);
});

// ── Панель «Контекст» (1ф-3) ──

const panel = (page: Page) => page.locator('[data-context-panel]');
const SHOTS_PANEL = process.env.CP_SHOTS_DIR || '';
async function shotPanel(page: Page, name: string) {
  if (!SHOTS_PANEL) return;
  fs.mkdirSync(SHOTS_PANEL, { recursive: true });
  await page.screenshot({ path: path.join(SHOTS_PANEL, name) });
}

test('чип объекта открывает панель «Контекст», повторный клик мигает «С чем»; кнопка панели одна', async ({ page }) => {
  newWorld({ imageRemote: true, threads: heroThreads(), imageCatalog: { providers: [] }, ctx: { primary: primary(), refs: [ref('r1', 'Аня', { role: 'char' }), ref('r2', 'palette.png')] } });
  await openChat(page, { vp: D });
  await expect(chip(page, 'primary')).toBeVisible({ timeout: 30_000 });
  await expect(panel(page)).toHaveCount(0);
  await chip(page, 'primary').click();
  await expect(panel(page)).toBeVisible();
  await expect(page.locator('[data-ctx-section="where"]')).toContainText('feat/video-editor');
  await expect(page.locator('[data-ctx-section="with"]')).toContainText('hero.png');
  // Секция «С чем» рисует p.sub ?? primary.version (ContextPanel.tsx:166); при imageRemote
  // sub = versionName = «версия 2» (kind.tsx:98, thread/model.ts:126). Точное 'v2' стало
  // несовместимо, когда кейс перевели на imageRemote 09.12 (b6d9d95ee) — дефект 541d3408
  await expect(page.locator('[data-ctx-section="with"]')).toContainText('версия 2');
  // «Чат»: «Чем» и «Параметры» — пустые состояния
  // Пустое состояние «Чем»: в мире выбрано действие («Нарисовать»), цена ещё не рассчитана —
  // секция рисует execPending (ContextPanel.tsx:33). Старый текст «Исполнитель появится, когда
  // в поле выбрано действие» (execChat) ушёл 29.11 (22e211c10) — дефект 541d3408, найден прогоном
  await expect(page.locator('[data-ctx-section="by"]')).toContainText('Исполнители появятся после расчёта цены выбранного действия');
  await expect(page.locator('[data-ctx-section="plus"] [data-ctx-ref]')).toHaveCount(2);
  await expect(page.locator('[data-ctx-card]')).toHaveAttribute('data-ctx-flash', '0');
  await shotPanel(page, 'panel-1440.png');
  // повторный клик по чипу при открытой панели мигает карточкой
  await chip(page, 'primary').click();
  await expect(page.locator('[data-ctx-card]')).toHaveAttribute('data-ctx-flash', '1');
  await expect(page.locator('[data-ctx-card]')).toHaveAttribute('data-ctx-flash', '0', { timeout: 5_000 });
  // В рельсе одна кнопка панели генерации. Имя кнопки = заголовок панели «Контекст»
  // (PANEL_META.chatContext.title, закреплён юнитом contextPanelHost.test.ts:46) — без ёлочек;
  // старый regex /«Контекст»/ совпадал лишь с корешком «Развернуть панель «Контекст»»
  // (GenerationPanel.tsx:454), а он живёт только в свёрнутом виде — дефект 541d3408, найден прогоном 10.12
  await expect(page.getByRole('button', { name: 'Контекст', exact: true })).toHaveCount(1);
});

test('панель: ✕ у карточки снимает объект, ✕ у пилюли отключает референс, «Очистить контекст»', async ({ page }) => {
  newWorld({ ctx: { primary: primary(), refs: [ref('r1', 'Аня', { role: 'char' }), ref('r2', 'palette.png')] } });
  await openChat(page, { vp: D });
  await chip(page, 'primary').click();
  await expect(panel(page)).toBeVisible();
  await page.locator('[data-ctx-section="plus"] [data-ctx-ref]').first().getByRole('button', { name: /Отключить/ }).click();
  await expect(page.locator('[data-ctx-section="plus"] [data-ctx-ref]')).toHaveCount(1);
  await page.locator('[data-ctx-clear]').click();
  await expect(page.locator('[data-ctx-section="with"]')).toContainText('Ничего не выбрано');
  expect(w().mutations.some(m => m.method === 'DELETE' && m.path === '/')).toBe(true);
});

test('панель на 360: шторка по просьбе, секции читаются, страница не уезжает вбок', async ({ page }) => {
  newWorld({ ctx: { primary: primary(), refs: [ref('r1', 'Аня', { role: 'char' })] } });
  await openChat(page, { vp: M });
  await expect(chip(page, 'primary')).toBeVisible({ timeout: 30_000 });
  await expect(page.locator('[data-gen-sheet]')).toHaveCount(0);
  await chip(page, 'primary').click();
  await expect(page.locator('[data-gen-sheet]')).toBeVisible();
  await expect(page.locator('[data-ctx-section="with"]')).toContainText('hero.png');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await shotPanel(page, 'panel-360.png');
});

