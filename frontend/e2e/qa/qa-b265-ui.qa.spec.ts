// QA фичи «интерфейсные правки — телефоны, десктоп, обе темы» (задача 23ed06d5,
// ветка feat/b2655510-ui). Пункты 1–6 на стенде: 360/390/1280, светлая и тёмная темы.
// Запуск: target=frontend/e2e/qa, env PLAYWRIGHT_BASE_URL/E2E_USER/E2E_PASS.
// Скриншоты — .cc-attachments/qa-b265-ui/ (вне git).

import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { api, collectConsoleErrors, login, seed, type Api } from './helpers';

const PREFIX = 'qa-b265-';
const HERE = dirname(fileURLToPath(import.meta.url));
const SHOTS = resolve(HERE, '../../../.cc-attachments/qa-b265-ui');

test.describe.configure({ mode: 'default' });

let request: APIRequestContext;
let token: string;
let client: Api;
let seeded: ReturnType<typeof seed>;
let projectId = '';
let projectJson = '';
let projectPersonaId = '';
let ownSpecA = '';
let ownSpecB = '';
const globalPersonaIds: string[] = [];
let navCounter = 0;
const consoleErrors: string[] = [];

const shot = async (page: Page, name: string) => {
  await page.screenshot({ path: resolve(SHOTS, `${name}.png`), fullPage: false });
  console.log(`QA_B265 SHOT ${name}`);
};
const rec = (key: string, value: unknown) => console.log(`QA_B265 ${key}`, JSON.stringify(value));

function watchErrors(page: Page, label: string) {
  const sink = collectConsoleErrors(page, { withUrls: true });
  page.on('close', () => {
    for (const line of sink) {
      if (line.includes('ERR_NETWORK_CHANGED')) continue;
      if (/fonts\.gstatic\.com/.test(line)) continue;
      // проба баланса провайдера на свежем стенде (нет ключей) — не наша фича
      if (/\/api\/providers\/[^/\s]+\/balance/.test(line)) continue;
      consoleErrors.push(`${label}: ${line}`);
    }
  });
}

async function prep(page: Page, opts: { width: number; height: number; theme?: 'light' | 'dark'; openProject?: boolean }) {
  await page.setViewportSize({ width: opts.width, height: opts.height });
  await page.addInitScript(({ tk, theme, pj }) => {
    localStorage.setItem('cc_token', tk);
    if (theme) localStorage.setItem('theme-mode', theme);
    if (pj) localStorage.setItem('cc_open_project', pj);
  }, { tk: token, theme: opts.theme ?? 'light', pj: opts.openProject ? projectJson : '' });
}

async function openApp(page: Page, hash: string, theme: 'light' | 'dark' = 'light') {
  // Песочница стенда изредка теряет динамические чанки (ERR_NETWORK_CHANGED) — ретраим загрузку
  for (let attempt = 1; attempt <= 4; attempt++) {
    await page.goto(`/?qa=${++navCounter}${hash}`);
    const ok = await expect(page.locator('#root')).not.toBeEmpty({ timeout: 15_000 }).then(() => true).catch(() => false);
    if (ok) break;
    if (attempt === 4) throw new Error(`страница ${hash} не загрузилась за 4 попытки`);
    await page.waitForTimeout(1500);
  }
  await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
  await page.waitForTimeout(800);
}

const drawer = (page: Page, name: string) => page.locator(`[role="dialog"][aria-label="${name}"]`);

test.beforeAll(async ({ playwright, baseURL }) => {
  mkdirSync(SHOTS, { recursive: true });
  request = await playwright.request.newContext({ baseURL });
  token = await login(request);
  client = api(request, token);
  seeded = seed(client);

  const stamp = Date.now();
  const project = await seeded.project(`${PREFIX}p-${stamp}`, `/tmp/${PREFIX}${stamp}`);
  projectId = project.id;
  const projects = await client.get<Array<{ id: string }>>('/api/projects');
  projectJson = JSON.stringify(projects.find(p => p.id === projectId)!);

  // 10 глобальных персон: их хватает на «Показать ещё 3» после 8 строк рельса
  for (let i = 1; i <= 10; i++) {
    const p = await client.post<{ id: string }>('/api/personas', {
      name: `${PREFIX}Гл-${String(i).padStart(2, '0')}`, scope: 'global', color: 'orange',
    });
    globalPersonaIds.push(p.id);
  }
  // Проектная персона — для области «Команда» и мобильной секции «Команда»
  const pp = await client.post<{ id: string }>('/api/personas', {
    name: `${PREFIX}Проект`, scope: 'project', projectId, specialty: 'planner',
  });
  projectPersonaId = pp.id;
  // Две свои специальности реестра: A — для действий десктопа, B — для мобилы
  ownSpecA = `${PREFIX.replace(/-/g, '')}a${String(stamp).slice(-5)}`;
  ownSpecB = `${PREFIX.replace(/-/g, '')}b${String(stamp).slice(-5)}`;
  await client.post(`/api/specialties/custom/${ownSpecA}`, { label: `QA своя A ${stamp}`, base: 'analyst', icon: 'chart-line', color: 'blue' });
  await client.post(`/api/specialties/custom/${ownSpecB}`, { label: `QA своя B ${stamp}`, base: 'analyst', icon: 'chart-line', color: 'blue' });
});

test.afterAll(async () => {
  for (const key of [ownSpecA, ownSpecB]) {
    if (!key) continue;
    try { await client.del(`/api/specialties/custom/${key}`); } catch { /* best-effort */ }
  }
  for (const id of [...globalPersonaIds, projectPersonaId].filter(Boolean)) {
    try { await client.del(`/api/personas/${id}`); } catch { /* best-effort */ }
  }
  await seeded?.cleanup();
  await request?.dispose();
});

// ── П.1 десктоп: рельс персон и специальностей (1280, обе темы) ─────────────────────

test('1 · десктоп 1280: рельс персон — панель, чип области, поиск, «Показать ещё», ⋮/переименование/удаление', async ({ page }) => {
  test.setTimeout(150_000);
  watchErrors(page, '1-персоны');
  await prep(page, { width: 1280, height: 900, openProject: true });
  await openApp(page, '#/personas');

  const aside = page.locator('aside[aria-label="Каталог персон"]');
  await expect(aside).toBeVisible();
  await expect(page.getByText('Персоны', { exact: true }).first()).toBeVisible();
  await shot(page, '1280-personas-light');

  // Чип области в шапке панели: в покое (мышь вне панели) по макету М1 ВИДЕН.
  // PanelShell прячет слот side="left" через controlsFade (maxWidth:0, opacity:0).
  const chipRest = await page.evaluate(() => {
    const chip = document.querySelector('button[title="Область каталога"]') as HTMLElement | null;
    const slot = chip?.parentElement as HTMLElement | null;
    const st = slot ? getComputedStyle(slot) : null;
    const r = chip?.getBoundingClientRect();
    const at = r ? document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2) : null;
    return {
      chipFound: !!chip,
      slotMaxWidth: st?.maxWidth ?? null,
      slotOpacity: st?.opacity ?? null,
      hitTarget: at ? `${at.tagName}.${(at as HTMLElement).className}` : null,
      hitIsChip: !!(chip && at && (at === chip || chip.contains(at))),
    };
  });
  rec('chip_at_rest', chipRest);
  expect.soft(chipRest.chipFound, 'чип области есть в DOM').toBe(true);
  expect.soft(chipRest.hitIsChip, 'чип области виден и кликабелен в покое (макет М1: шапка с чипом, скрыт только поиск)').toBe(true);

  // Меню области — после наведения мыши на панель (обход скрытия) и обычным кликом
  await aside.hover();
  await page.waitForTimeout(300);
  await page.locator('button[title="Область каталога"]').click();
  await page.waitForTimeout(300);
  await shot(page, '1280-personas-area-menu');
  const areaMenuText = await page.locator('body').innerText();
  rec('area_menu', { hasGlobal: areaMenuText.includes('Глобальные ·'), hasTeam: areaMenuText.includes('Команда'), hasSpec: areaMenuText.includes('Специальности ·') });
  // Переключаемся в «Глобальные» (по умолчанию при открытом проекте — «Команда»)
  await page.getByRole('button', { name: /^Глобальные/ }).last().click();
  await page.waitForTimeout(500);

  // «Показать ещё» после 8 строк
  const rows = aside.locator('[data-persona-id]');
  await expect(rows.first()).toBeVisible();
  const visibleBefore = await rows.count();
  const showMore = aside.getByRole('button', { name: /Показать ещё/ });
  rec('personas_rows', { visibleBefore, showMoreVisible: await showMore.isVisible().catch(() => false) });
  expect.soft(visibleBefore, 'в рельсе после 8 строк кнопка «Показать ещё»').toBe(8);
  if (await showMore.isVisible().catch(() => false)) {
    rec('show_more_text', (await showMore.innerText()).trim());
    await showMore.click();
    await page.waitForTimeout(400);
    const after = await rows.count();
    rec('personas_rows_after_more', after);
    expect.soft(after, 'после «Показать ещё» видны все 11 глобальных').toBeGreaterThan(8);
  }

  // ⋮ → Переименовать (инлайн-поле, Enter сохраняет)
  const targetId = globalPersonaIds[0];
  const row = aside.locator(`[data-persona-id="${targetId}"]`);
  await row.scrollIntoViewIfNeeded();
  await row.hover();
  await page.waitForTimeout(200);
  await row.locator('[data-testid="list-row-menu"] button').click();
  await page.waitForTimeout(300);
  const menuText = await page.locator('body').innerText();
  rec('row_menu', { hasDup: menuText.includes('Дублировать'), hasRename: menuText.includes('Переименовать'), hasDel: menuText.includes('Удалить…') });
  await shot(page, '1280-personas-row-menu');
  await page.getByRole('button', { name: /Переименовать/ }).last().click();
  const renameInput = page.locator('input[aria-label="Имя персоны"]');
  await expect(renameInput).toBeVisible();
  await renameInput.fill(`${PREFIX}Гл-01-renamed`);
  await renameInput.press('Enter');
  await expect(row).toContainText(`${PREFIX}Гл-01-renamed`, { timeout: 10_000 });
  const afterRename = await client.get<Array<{ id: string; name: string }>>('/api/personas');
  rec('rename_api', afterRename.find(p => p.id === targetId)?.name ?? null);
  expect.soft(afterRename.find(p => p.id === targetId)?.name, 'имя персоны сохранено на сервере').toBe(`${PREFIX}Гл-01-renamed`);

  // ⋮ → Удалить… (диалог подтверждения)
  const delId = globalPersonaIds[1];
  const delRow = aside.locator(`[data-persona-id="${delId}"]`);
  await delRow.scrollIntoViewIfNeeded();
  await delRow.hover();
  await page.waitForTimeout(200);
  await delRow.locator('[data-testid="list-row-menu"] button').click();
  await page.waitForTimeout(300);
  await page.getByRole('button', { name: 'Удалить…', exact: true }).last().click();
  await expect(page.getByText('Удалить персону?')).toBeVisible();
  await shot(page, '1280-personas-delete-dialog');
  await page.getByRole('button', { name: 'Удалить', exact: true }).last().click();
  await expect(aside.locator(`[data-persona-id="${delId}"]`)).toHaveCount(0, { timeout: 10_000 });
  rec('delete_row', 'removed');

  // Поиск по рельсу: иконка в шапке (в покое скрыта — наводим), поле, очистка
  await aside.hover();
  const searchBtn = page.locator('button[title="Поиск по персонаам"]');
  rec('persona_search_btn', { count: await searchBtn.count(), title: await searchBtn.first().getAttribute('title').catch(() => null) });
  if (await searchBtn.count()) {
    await searchBtn.first().click();
    const q = page.getByPlaceholder('Роль, имя или адрес…');
    await expect(q).toBeVisible();
    await q.fill('несуществующее-имя-zzz');
    await expect(aside.getByText('Никого не нашли')).toBeVisible();
    await aside.getByRole('button', { name: 'Сбросить' }).click();
    await expect(q).toHaveCount(0);
    // Повторно: Esc закрывает и очищает зону поиска
    await searchBtn.first().click();
    await q.fill('Ассистент');
    await q.press('Escape');
    await expect(q).toHaveCount(0);
  }

  // Тёмная тема — скриншот того же экрана
  await page.addInitScript(() => localStorage.setItem('theme-mode', 'dark'));
  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await page.waitForTimeout(800);
  await shot(page, '1280-personas-dark');
});

test('1 · десктоп 1280: рельс специальностей — фильтр, «Показать ещё», меню ⋮, переименование, удаление', async ({ page }) => {
  test.setTimeout(150_000);
  watchErrors(page, '1-специальности');
  await prep(page, { width: 1280, height: 900, openProject: true });
  await openApp(page, '#/specialties');

  const aside = page.locator('[aria-label="Каталог специальностей"]');
  await expect(aside).toBeVisible();
  await shot(page, '1280-specialties-light');

  // Чип-подпись области «Специальности» в покое
  const chipRest = await page.evaluate(() => {
    const chip = document.querySelector('[data-testid="studio-area-chip"]') as HTMLElement | null;
    const slot = chip?.parentElement as HTMLElement | null;
    const st = slot ? getComputedStyle(slot) : null;
    return { found: !!chip, slotMaxWidth: st?.maxWidth ?? null, slotOpacity: st?.opacity ?? null };
  });
  rec('spec_area_chip_at_rest', chipRest);

  const rows = aside.locator('[data-testid="specialty-row"]');
  await expect(rows.first()).toBeVisible();
  const before = await rows.count();
  const more = page.getByTestId('studio-show-more');
  rec('spec_rows', { before, moreVisible: await more.isVisible().catch(() => false), moreText: await more.innerText().catch(() => null) });
  expect.soft(before, 'первых 8 строк каталога').toBe(8);
  if (await more.isVisible().catch(() => false)) {
    await more.click();
    await page.waitForTimeout(400);
    rec('spec_rows_after_more', await rows.count());
    expect.soft(await rows.count(), 'после «Показать ещё» каталог раскрыт').toBeGreaterThan(8);
  }

  // Фильтр (иконка в шапке — видна при наведении/активном фильтре)
  await aside.hover();
  await page.waitForTimeout(250);
  const filterBtn = page.locator('button[title="Фильтр каталога"]');
  rec('filter_btn_visible', await filterBtn.isVisible().catch(() => false));
  await filterBtn.click();
  await page.waitForTimeout(300);
  await shot(page, '1280-specialties-filter-menu');
  const hasFilterTitle = await page.getByText('Показывать', { exact: true }).isVisible().catch(() => false);
  rec('filter_menu', { hasFilterTitle });
  await page.getByTestId('studio-filter-custom').click();
  await page.waitForTimeout(500);
  const customRows = await rows.count();
  const rowKeys = await rows.evaluateAll(els => els.map(e => e.getAttribute('data-key')));
  rec('filter_custom_rows', { customRows, rowKeys });
  expect.soft(customRows, 'фильтр «Свои» показывает только свои специальности (2)').toBe(2);
  expect.soft(rowKeys.includes(ownSpecA) && rowKeys.includes(ownSpecB), 'в «Свои» есть обе QA-записи').toBe(true);
  // Точка активного фильтра и видимость иконки без наведения
  await page.mouse.move(900, 500);
  await page.waitForTimeout(300);
  const filterStillVisible = await page.locator('button[title="Фильтр каталога"]').isVisible().catch(() => false);
  const dotVisible = await page.getByTestId('studio-filter-dot').isVisible().catch(() => false);
  rec('filter_active_rest', { filterStillVisible, dotVisible });
  expect.soft(filterStillVisible, 'иконка активного фильтра видна вне наведения').toBe(true);
  expect.soft(dotVisible, 'точка активного фильтра видна').toBe(true);
  // Сброс фильтра
  await page.locator('button[title="Фильтр каталога"]').click();
  await page.waitForTimeout(250);
  await page.getByTestId('studio-filter-all').click();
  await page.waitForTimeout(400);
  // Сброс фильтра сбрасывает окно строк к 8 — раскрываем каталог целиком
  const moreAgain = page.getByTestId('studio-show-more');
  if (await moreAgain.isVisible().catch(() => false)) { await moreAgain.click(); await page.waitForTimeout(400); }

  // Своя специальность: ⋮ → Переименовать (инлайн) и Удалить
  const ownRow = aside.locator(`[data-testid="specialty-row"][data-key="${ownSpecA}"]`);
  await ownRow.scrollIntoViewIfNeeded();
  await ownRow.hover();
  await page.waitForTimeout(200);
  await ownRow.locator('[data-testid="list-row-menu"] button').click();
  await page.waitForTimeout(300);
  await shot(page, '1280-specialties-own-menu');
  await page.getByRole('button', { name: /Переименовать/ }).last().click();
  const renameInput = page.locator('input[aria-label="Новое имя специальности"]');
  await expect(renameInput).toBeVisible();
  await renameInput.fill(`QA своя A переименована`);
  await renameInput.press('Enter');
  await expect(ownRow).toContainText('QA своя A переименована', { timeout: 10_000 });
  rec('spec_rename', 'ok');

  // Удаление своей специальности через меню
  await ownRow.hover();
  await page.waitForTimeout(200);
  await ownRow.locator('[data-testid="list-row-menu"] button').click();
  await page.waitForTimeout(300);
  await page.getByRole('button', { name: /Удалить…/ }).last().click();
  await expect(page.getByText('Удалить специальность?')).toBeVisible();
  await shot(page, '1280-specialties-delete-dialog');
  await page.getByRole('button', { name: 'Удалить', exact: true }).last().click();
  await expect(aside.locator(`[data-testid="specialty-row"][data-key="${ownSpecA}"]`)).toHaveCount(0, { timeout: 10_000 });
  rec('spec_delete', 'removed');

  // Встроенная специальность: пункты меню видны, переименование/удаление выключены
  const builtinRow = aside.locator('[data-testid="specialty-row"]').first();
  await builtinRow.hover();
  await page.waitForTimeout(200);
  await builtinRow.locator('[data-testid="list-row-menu"] button').click();
  await page.waitForTimeout(300);
  const menuState = await page.evaluate(() => {
    const labels = ['Переименовать', 'Удалить…', 'Дублировать как свою', 'Новая специальность'];
    const btns = Array.from(document.querySelectorAll('button')).filter(b => {
      const t = (b.textContent ?? '').trim();
      return labels.some(l => t === l || t.startsWith(l)) && (b as HTMLElement).getClientRects().length > 0;
    });
    return btns.map(b => {
      const t = (b.textContent ?? '').trim();
      return {
        label: labels.find(l => t === l || t.startsWith(l)) ?? t,
        disabled: (b as HTMLButtonElement).disabled,
        ariaDisabled: b.getAttribute('aria-disabled'),
      };
    });
  });
  rec('builtin_menu', menuState);
  expect.soft(menuState.some(m => m.label === 'Дублировать как свою'), 'у встроенной есть «Дублировать как свою»').toBe(true);
  const renameItem = menuState.find(m => m.label === 'Переименовать');
  const delItem = menuState.find(m => m.label === 'Удалить…');
  expect.soft(renameItem && (renameItem.disabled || renameItem.ariaDisabled === 'true'), '«Переименовать» у встроенной выключено').toBe(true);
  expect.soft(delItem && (delItem.disabled || delItem.ariaDisabled === 'true'), '«Удалить…» у встроенной выключено').toBe(true);
  await shot(page, '1280-specialties-builtin-menu');
  await page.keyboard.press('Escape');

  // Тёмная тема
  await page.addInitScript(() => localStorage.setItem('theme-mode', 'dark'));
  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await page.waitForTimeout(800);
  await shot(page, '1280-specialties-dark');
});

// ── П.2/П.3: холст с орнаментом в обеих темах; «Связанные экраны» убраны ───────────

test('2-3 · фон-холст с орнаментом в обеих темах и отсутствие «Связанных экранов» (360/390/1280)', async ({ page }) => {
  test.setTimeout(180_000);
  watchErrors(page, '2-3');
  await prep(page, { width: 1280, height: 900, openProject: true });
  const findings: Record<string, unknown> = {};
  for (const width of [360, 390, 1280]) {
    for (const theme of ['light', 'dark'] as const) {
      await page.setViewportSize({ width, height: width === 1280 ? 900 : 800 });
      for (const route of ['personas', 'specialties']) {
        await page.addInitScript(({ t }) => localStorage.setItem('theme-mode', t), { t: theme });
        await openApp(page, `#/${route}`, theme);
        const m = await page.evaluate(() => {
          // CanvasBackdrop: два слоя position:absolute inset:0 на корне страницы, у одного mask-image/background-image с data:image/svg
          const layers = Array.from(document.querySelectorAll('div')).filter(el => {
            const st = getComputedStyle(el);
            return st.position === 'absolute' && st.inset === '0px' && (st.maskImage.includes('svg') || st.backgroundImage.includes('svg') || st.maskImage.includes('data:'));
          }).map(el => {
            const st = getComputedStyle(el);
            return { mask: st.maskImage.slice(0, 60), bg: st.backgroundColor, opacity: st.opacity, peek: st.backgroundImage.slice(0, 40) };
          });
          const text = document.body.innerText;
          return {
            theme: document.documentElement.getAttribute('data-theme'),
            layers: layers.length,
            layerInfo: layers,
            related: text.includes('Связанные экраны'),
            relatedButtons: Array.from(document.querySelectorAll('button, a')).filter(b => (b.textContent ?? '').includes('Связанные экраны')).length,
            hScroll: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
          };
        });
        findings[`${route}-${width}-${theme}`] = m;
        expect.soft(m.theme, `${route}/${width}/${theme}: тема применена`).toBe(theme);
        expect.soft(m.layers, `${route}/${width}/${theme}: слой орнамента на холсте`).toBeGreaterThanOrEqual(1);
        expect.soft(m.related || m.relatedButtons > 0, `${route}/${width}/${theme}: «Связанные экраны» убраны`).toBe(false);
        expect.soft(m.hScroll, `${route}/${width}/${theme}: нет горизонтального переполнения`).toBe(false);
        await shot(page, `canvas-${route}-${width}-${theme}`);
      }
    }
  }
  rec('canvas_findings', findings);
});

// ── П.1 мобила: выдвижной ящик, поиск, шторка действий, фокус, старт-обзор ──────────

test('1 · мобила 360/390: ящик каталога персон, поиск/очистка, шторка действий и фокус на ⋮, старт-обзор, команда без проекта', async ({ page }) => {
  test.setTimeout(180_000);
  watchErrors(page, '1-мобила-персоны');
  await prep(page, { width: 360, height: 800 });
  for (const width of [360, 390]) {
    await page.setViewportSize({ width, height: width === 360 ? 800 : 844 });
    await openApp(page, '#/personas', 'light');
    // Старт — обзор, не пустой экран и не список
    await expect(page.getByRole('heading', { name: 'Ваши персоны' })).toBeVisible();
    await expect(page.locator('aside[aria-label="Каталог персон"]')).toHaveCount(0);
    const toolbars = await page.locator('[data-mobile-toolbar]').count();
    rec(`mob_personas_start_${width}`, { toolbars, pocket: await page.getByRole('button', { name: 'Открыть каталог персон' }).isVisible() });
    expect.soft(toolbars, 'одна мобильная шапка раздела').toBe(1);
    await shot(page, `mob-${width}-personas-start-light`);

    await page.getByRole('button', { name: 'Открыть каталог персон' }).click();
    const dlg = drawer(page, 'Каталог персон');
    await expect(dlg).toBeVisible();
    const box = await dlg.boundingBox();
    rec(`mob_personas_drawer_${width}`, { width: box?.width });
    expect.soft(Math.round(box?.width ?? 0), `ширина ящика на ${width} = ${width} − 48`).toBe(width - 48);
    await shot(page, `mob-${width}-personas-drawer-light`);

    // Элементы ящика: поиск 40, «+ Персона», сегменты области, чипы, строки «Обзор»/«Активность», «Показать ещё»
    await expect(dlg.getByPlaceholder('Роль, имя или адрес…')).toBeVisible();
    await expect(dlg.getByRole('button', { name: /Персона/ }).first()).toBeVisible();
    const dlgText = await dlg.innerText();
    rec(`mob_personas_drawer_content_${width}`, {
      overview: dlgText.includes('Обзор'), activity: dlgText.includes('Активность'),
      memory: dlgText.includes('Память'), showMore: /Показать ещё/.test(dlgText),
    });
    expect.soft(dlgText.includes('Обзор') && dlgText.includes('Активность'), 'входы «Обзор» и «Активность» в ящике').toBe(true);

    // Поиск: пустая выдача → «Никого не нашли», «Сбросить»; совпадение; «Очистить поиск» 40×40
    if (width === 360) {
      const q = dlg.getByPlaceholder('Роль, имя или адрес…');
      await q.fill('нет-такой-персоны-zzz');
      await expect(dlg.getByText('Никого не нашли')).toBeVisible();
      await shot(page, 'mob-360-personas-drawer-empty-search-light');
      await dlg.getByRole('button', { name: 'Сбросить' }).click();
      await expect(q).toHaveValue('');
      await q.fill('Ассистент');
      await page.waitForTimeout(400);
      const clear = dlg.getByRole('button', { name: 'Очистить поиск' });
      await expect(clear).toBeVisible();
      const cb = await clear.boundingBox();
      rec('clear_search_btn', { w: Math.round(cb?.width ?? 0), h: Math.round(cb?.height ?? 0) });
      expect.soft((cb?.width ?? 0) >= 40 && (cb?.height ?? 0) >= 40, '«Очистить поиск» ≥ 40×40').toBe(true);
      await clear.click();
      await expect(q).toHaveValue('');
      await page.waitForTimeout(300);
    }

    // Шторка действий строки и возврат фокуса на «⋮» после Esc
    const seededRow = dlg.locator(`[data-persona-id="${globalPersonaIds[2]}"]`);
    await seededRow.scrollIntoViewIfNeeded();
    await seededRow.hover();
    await page.waitForTimeout(200);
    const menuBtn = seededRow.locator('[data-testid="list-row-menu"] button');
    const mb = await menuBtn.boundingBox();
    rec(`row_menu_btn_${width}`, { w: Math.round(mb?.width ?? 0), h: Math.round(mb?.height ?? 0), visible: await menuBtn.isVisible() });
    expect.soft((mb?.width ?? 0) >= 40 && (mb?.height ?? 0) >= 40, '«⋮» на мобиле 40×40').toBe(true);
    await menuBtn.click();
    await page.waitForTimeout(400);
    const sheet = page.locator('[role="dialog"][aria-label^="Действия:"]');
    await expect(sheet).toBeVisible();
    await shot(page, `mob-${width}-personas-actions-sheet-light`);
    const sheetText = await sheet.innerText();
    rec(`sheet_${width}`, { text: sheetText.replace(/\s+/g, ' ').slice(0, 200) });
    expect.soft(sheetText.includes('Переименовать') && sheetText.includes('Удалить'), 'пункты шторки: переименовать/удалить').toBe(true);
    await page.keyboard.press('Escape');
    await expect(sheet).toHaveCount(0);
    await page.waitForTimeout(300);
    const focusInfo = await page.evaluate(() => {
      const el = document.activeElement as HTMLElement | null;
      return { tag: el?.tagName, title: el?.getAttribute('title'), label: el?.getAttribute('aria-label'), inRow: !!el?.closest('[data-persona-id]') };
    });
    rec(`focus_after_esc_${width}`, focusInfo);
    expect.soft(focusInfo.title === 'Действия со строкой' || focusInfo.label === 'Действия со строкой', 'фокус вернулся на «⋮» после Esc').toBe(true);

    // «Команда» без проекта → «Команда открывается в проекте»
    await dlg.getByRole('button', { name: 'Команда', exact: true }).click();
    await page.waitForTimeout(400);
    await dlg.getByRole('button', { name: 'Закрыть каталог' }).click();
    await expect(page.getByText('Команда открывается в проекте')).toBeVisible();
    await shot(page, `mob-${width}-personas-team-no-project-light`);
  }

  // Тёмная тема 360: старт и ящик
  await page.setViewportSize({ width: 360, height: 800 });
  await page.addInitScript(() => localStorage.setItem('theme-mode', 'dark'));
  await openApp(page, '#/personas', 'dark');
  await shot(page, 'mob-360-personas-start-dark');
  await page.getByRole('button', { name: 'Открыть каталог персон' }).click();
  await expect(drawer(page, 'Каталог персон')).toBeVisible();
  await shot(page, 'mob-360-personas-drawer-dark');
});

test('1 · мобила 360/390: ящик каталога специальностей — чипы фильтра, «Показать ещё», шторка действий', async ({ page }) => {
  test.setTimeout(180_000);
  watchErrors(page, '1-мобила-специальности');
  await prep(page, { width: 360, height: 800 });
  for (const width of [360, 390]) {
    await page.setViewportSize({ width, height: width === 360 ? 800 : 844 });
    await openApp(page, '#/specialties', 'light');
    await expect(page.getByRole('heading', { name: /Ваши специальности/ })).toBeVisible();
    rec(`mob_spec_start_${width}`, { pocket: await page.getByRole('button', { name: 'Открыть каталог специальностей', exact: true }).isVisible() });
    await shot(page, `mob-${width}-specialties-start-light`);

    await page.getByRole('button', { name: 'Открыть каталог специальностей', exact: true }).click();
    const dlg = drawer(page, 'Каталог специальностей');
    await expect(dlg).toBeVisible();
    const box = await dlg.boundingBox();
    rec(`mob_spec_drawer_${width}`, { width: box?.width });
    expect.soft(Math.round(box?.width ?? 0), `ширина ящика специальностей на ${width}`).toBe(width - 48);
    await shot(page, `mob-${width}-specialties-drawer-light`);

    await expect(dlg.getByPlaceholder('Найти специальность')).toBeVisible();
    const rows = dlg.locator('[data-testid="specialty-row"]');
    await expect(rows.first()).toBeVisible();
    const before = await rows.count();
    const more = dlg.getByRole('button', { name: /Показать ещё/ });
    const moreText = await more.innerText().catch(() => null);
    rec(`mob_spec_rows_${width}`, { before, moreText });
    if (await more.isVisible().catch(() => false)) {
      await more.click();
      await page.waitForTimeout(500);
      rec(`mob_spec_rows_after_${width}`, await rows.count());
      expect.soft(await rows.count(), 'после «Показать ещё» каталог раскрыт').toBeGreaterThan(8);
    }
    // Чипы фильтра Все/Встроенные/Свои
    const chips = await dlg.locator('[data-testid^="studio-filter-"]').count();
    rec(`mob_spec_chips_${width}`, chips);
    expect.soft(chips, 'чипы фильтра в ящике специальностей (3)').toBe(3);
    await dlg.getByTestId('studio-filter-custom').click();
    await page.waitForTimeout(500);
    const keysCustom = await rows.evaluateAll(els => els.map(e => e.getAttribute('data-key')));
    rec(`mob_spec_custom_${width}`, keysCustom);
    expect.soft(keysCustom.includes(ownSpecB), 'фильтр «Свои» показывает свою специальность B').toBe(true);
    await dlg.getByTestId('studio-filter-all').click();
    await page.waitForTimeout(400);

    // Шторка действий встроенной специальности: пункты выключены, фокус возвращается
    const builtin = rows.first();
    await builtin.scrollIntoViewIfNeeded();
    await builtin.hover();
    await page.waitForTimeout(200);
    await builtin.locator('[data-testid="list-row-menu"] button').click();
    await page.waitForTimeout(400);
    const sheet = page.locator('[role="dialog"][aria-label^="Действия:"]');
    await expect(sheet).toBeVisible();
    const sText = await sheet.innerText();
    rec(`spec_sheet_${width}`, { text: sText.replace(/\s+/g, ' ').slice(0, 220) });
    await shot(page, `mob-${width}-specialties-actions-sheet-light`);
    expect.soft(sText.includes('Дублировать как свою'), 'у встроенной специальности есть «Дублировать как свою»').toBe(true);
    await page.keyboard.press('Escape');
    await expect(sheet).toHaveCount(0);
    await page.waitForTimeout(300);
    const focusTitle = await page.evaluate(() => document.activeElement?.getAttribute('title'));
    rec(`spec_focus_after_esc_${width}`, focusTitle);
    expect.soft(focusTitle === 'Действия со строкой', 'фокус вернулся на «⋮» после Esc').toBe(true);
  }

  await page.setViewportSize({ width: 360, height: 800 });
  await page.addInitScript(() => localStorage.setItem('theme-mode', 'dark'));
  await openApp(page, '#/specialties', 'dark');
  await shot(page, 'mob-360-specialties-start-dark');
  await page.getByRole('button', { name: 'Открыть каталог специальностей', exact: true }).click();
  await expect(drawer(page, 'Каталог специальностей')).toBeVisible();
  await shot(page, 'mob-360-specialties-drawer-dark');
});

// ── П.4: мобильная навигация проекта ────────────────────────────────────────────────

test('4 · мобила 360/390: секции Чаты·Фичи·Задачи·Команда, онбординг первым в Чаты, старые ссылки на Обзор, Команда', async ({ page }) => {
  test.setTimeout(180_000);
  watchErrors(page, '4-навигация');
  await prep(page, { width: 360, height: 800 });

  for (const width of [360, 390]) {
    await page.setViewportSize({ width, height: width === 360 ? 800 : 844 });
    await openApp(page, `#/project/${projectId}`, 'light');
    const tablist = page.locator('[role="tablist"][aria-label="Разделы проекта"]');
    await expect(tablist).toBeVisible();
    const tabs = await tablist.locator('[role="tab"]').evaluateAll(els => els.map(e => (e.textContent ?? '').trim()));
    rec(`tabs_${width}`, tabs);
    expect.soft(tabs, `секции проекта на ${width}`).toEqual(['Чаты', 'Фичи', 'Задачи', 'Команда']);

    // Карточка знакомства — первый элемент потока «Чаты»
    const scroll = page.getByTestId('segment-chats-scroll');
    await expect(scroll).toBeVisible();
    await expect(scroll.locator(':scope > *').first().locator('[data-testid^="intro-"]').first()).toBeVisible({ timeout: 15_000 });
    const introState = await page.evaluate(() => {
      const s = document.querySelector('[data-testid="segment-chats-scroll"]');
      const first = s?.firstElementChild as HTMLElement | null;
      return { firstIsIntro: !!first?.querySelector('[data-testid^="intro-"]'), introCount: document.querySelectorAll('[data-testid^="intro-"]').length };
    });
    rec(`intro_${width}`, introState);
    expect.soft(introState.firstIsIntro, 'карточка знакомства — первый блок потока чатов').toBe(true);
    await shot(page, `mob-${width}-project-chats-light`);

    // В остальных секциях карточек знакомства нет; «Команда» — мобильный экран со списком проекта
    for (const seg of ['Фичи', 'Задачи', 'Команда']) {
      await page.getByRole('tab', { name: seg, exact: true }).click();
      await page.waitForTimeout(800);
      const introCount = await page.locator('[data-testid^="intro-"]').count();
      rec(`section_${seg}_${width}`, { introCount });
      expect.soft(introCount, `в секции «${seg}» нет карточек знакомства`).toBe(0);
      if (seg === 'Команда') {
        await expect(page.getByText(`${PREFIX}Проект`).first()).toBeVisible({ timeout: 10_000 });
        await shot(page, `mob-${width}-project-team-light`);
      }
    }

    // Старая прямая ссылка на «Обзор» проекта ведёт в «Чаты»
    await openApp(page, `#/project/${projectId}/overview`, 'light');
    const tablist2 = page.locator('[role="tablist"][aria-label="Разделы проекта"]');
    await expect(tablist2).toBeVisible();
    const activeTab = await tablist2.locator('[role="tab"][aria-selected="true"]').innerText().catch(() => null);
    const chatsVisible = await page.getByTestId('segment-chats-scroll').isVisible().catch(() => false);
    rec(`overview_link_${width}`, { activeTab: activeTab?.trim() ?? null, chatsVisible, hash: new URL(page.url()).hash });
    expect.soft(activeTab?.trim(), 'старая ссылка /overview открывает секцию «Чаты»').toBe('Чаты');
    expect.soft(chatsVisible, 'поток «Чаты» виден по старой ссылке /overview').toBe(true);
  }

  // Тёмная тема: Чаты и Команда
  await page.setViewportSize({ width: 360, height: 800 });
  await page.addInitScript(() => localStorage.setItem('theme-mode', 'dark'));
  await openApp(page, `#/project/${projectId}`, 'dark');
  await shot(page, 'mob-360-project-chats-dark');
  await page.getByRole('tab', { name: 'Команда', exact: true }).click();
  await page.waitForTimeout(800);
  await shot(page, 'mob-360-project-team-dark');

  // «Команда» убрана из шторки панелей на мобиле
  await page.getByRole('tab', { name: 'Чаты', exact: true }).click();
  await page.waitForTimeout(500);
  await page.locator('[aria-label="Панели"]').first().click();
  const sheet = page.locator('[role="dialog"][aria-label="Панели проекта"]');
  await sheet.waitFor({ state: 'visible', timeout: 10_000 });
  const sheetText = await sheet.innerText();
  rec('panels_sheet_has_team', { hasTeam: sheetText.includes('Команда') });
  expect.soft(sheetText.includes('Команда'), 'в шторке панелей нет «Команды»').toBe(false);
});

// ── П.5: подписи локальных моделей (Spend и другие экраны сходятся на Name) ──────────

test('5 · /#/spend и выбор модели: локальная модель — «Qwen 4 · 500K» без скобок, один источник подписи', async ({ page }) => {
  test.setTimeout(150_000);
  watchErrors(page, '5-подписи');
  let chatId = '';
  try {
    const ch = await client.post<{ id?: string; Id?: string }>('/api/chats', { name: `${PREFIX}чат-модели`, model: 'qwen-4-500k' });
    chatId = ch.id ?? ch.Id ?? '';
  } catch (e) {
    rec('model_chat_create_error', String(e));
  }

  await prep(page, { width: 1280, height: 900 });
  await openApp(page, '#/spend', 'light');
  await page.waitForTimeout(1500);
  const diagModels = await page.evaluate(async () => {
    try {
      const tk = localStorage.getItem('cc_token');
      const r = await fetch('/api/models', { headers: { Authorization: `Bearer ${tk}` } });
      const j = await r.json();
      return {
        status: r.status,
        qwen: (j.models ?? []).find((m: any) => m.value === 'qwen-4-500k') ?? null,
        prov: j.providers?.['local-qa'] ?? null,
      };
    } catch (e) { return { error: String(e) }; }
  });
  rec('spend_diag_models', diagModels);
  const resEntries = await page.evaluate(() => performance.getEntriesByType('resource').map((e: any) => e.name).filter((n: string) => n.includes('/api/models') || n.includes('/api/auth/me')));
  rec('spend_diag_resources', resEntries);
  await page.waitForTimeout(2500);
  const ovText = await page.locator('body').innerText();
  rec('spend_overview_labels', {
    hasName: ovText.includes('Qwen 4 · 500K'),
    hasRawId: ovText.includes('qwen-4-500k'),
    hasDisplayWithParens: ovText.includes('Локальная (Qwen 500K)'),
  });
  expect.soft(ovText.includes('Qwen 4 · 500K'), 'в обзоре расхода подпись «Qwen 4 · 500K»').toBe(true);
  expect.soft(ovText.includes('qwen-4-500k'), 'сырой id модели в обзоре не показан').toBe(false);
  expect.soft(ovText.includes('Локальная (Qwen 500K)'), 'подпись с «(…)» не показана').toBe(false);
  await shot(page, '1280-spend-overview-light');

  // Анализ (pivot по модели) — та же подпись
  const analysisBtn = page.getByRole('button', { name: /^Анализ/ }).first();
  if (await analysisBtn.isVisible().catch(() => false)) {
    await analysisBtn.click();
    await page.waitForTimeout(1200);
    const anText = await page.locator('body').innerText();
    rec('spend_analysis_labels', { hasName: anText.includes('Qwen 4 · 500K'), hasRawId: anText.includes('qwen-4-500k'), hasParens: anText.includes('Локальная (Qwen 500K)') });
    expect.soft(anText.includes('Qwen 4 · 500K'), 'в анализе расхода подпись «Qwen 4 · 500K»').toBe(true);
    expect.soft(anText.includes('qwen-4-500k'), 'сырой id модели в анализе не показан').toBe(false);
    await shot(page, '1280-spend-analysis-light');
  } else rec('spend_analysis_labels', 'кнопка «Анализ» не найдена');

  // Тёмная тема и мобила 360
  await page.addInitScript(() => localStorage.setItem('theme-mode', 'dark'));
  await openApp(page, '#/spend', 'dark');
  await page.waitForTimeout(1200);
  await shot(page, '1280-spend-overview-dark');
  await page.setViewportSize({ width: 360, height: 800 });
  await page.addInitScript(() => localStorage.setItem('theme-mode', 'light'));
  await openApp(page, '#/spend', 'light');
  await page.waitForTimeout(1200);
  const mText = await page.locator('body').innerText();
  rec('spend_mobile_360', { hasName: mText.includes('Qwen 4 · 500K'), hasRawId: mText.includes('qwen-4-500k') });
  expect.soft(mText.includes('Qwen 4 · 500K'), 'на 360 в расходе та же подпись').toBe(true);
  await shot(page, '360-spend-light');

  // Другой экран с меткой модели — чат с этой моделью (ModelPicker): подпись совпадает
  if (chatId) {
    await page.setViewportSize({ width: 1280, height: 900 });
    await openApp(page, `#/chats/${chatId}`, 'light');
    await page.waitForTimeout(1200);
    const chatText = await page.locator('body').innerText();
    rec('chat_model_label', { hasName: chatText.includes('Qwen 4 · 500K'), hasParens: chatText.includes('Локальная (Qwen 500K)'), hasRawId: chatText.includes('qwen-4-500k') });
    expect.soft(chatText.includes('Qwen 4 · 500K'), 'в чате метка модели та же — Name каталога').toBe(true);
    await shot(page, '1280-chat-model-label-light');
    try { await client.del(`/api/chats/${chatId}`); } catch { /* best-effort */ }
  }
});

// ── П.6: дубль заголовка «Проекты» в мобильной шапке ─────────────────────────────────

test('6 · мобила 360/390: один заголовок «Проекты» в мобильной шапке, нет второй шапки', async ({ page }) => {
  watchErrors(page, '6-проекты');
  await prep(page, { width: 360, height: 800 });
  for (const width of [360, 390]) {
    await page.setViewportSize({ width, height: width === 360 ? 800 : 844 });
    await openApp(page, '#/projects', 'light');
    const m = await page.evaluate(() => {
      const toolbars = document.querySelectorAll('[data-mobile-toolbar]');
      const heads = Array.from(document.querySelectorAll('h1, h2, h3, [role="heading"], div, span'))
        .filter(e => (e.textContent ?? '').trim() === 'Проекты' && (e as HTMLElement).getClientRects().length > 0)
        // только листовые узлы заголовка: обёртка и её единственный потомок дают одну надпись
        .filter(e => !Array.from(e.querySelectorAll('*')).some(c => (c.textContent ?? '').trim() === 'Проекты'))
        .map(e => ({ tag: e.tagName, y: Math.round(e.getBoundingClientRect().top) }));
      const top = heads.filter(h => h.y < 140);
      return { toolbars: toolbars.length, topTitles: top.length, heads };
    });
    rec(`projects_header_${width}`, m);
    expect.soft(m.toolbars, 'одна мобильная шапка раздела на /#/projects').toBe(1);
    expect.soft(m.topTitles, 'заголовок «Проекты» в шапке один (дубль устранён)').toBe(1);
    await shot(page, `mob-${width}-projects-light`);
  }
  await page.setViewportSize({ width: 360, height: 800 });
  await page.addInitScript(() => localStorage.setItem('theme-mode', 'dark'));
  await openApp(page, '#/projects', 'dark');
  await shot(page, 'mob-360-projects-dark');
});

test('1 · мобила 360: область «Команда» с проектом — входы «Обзор/Память/Активность» в ящике', async ({ page }) => {
  test.setTimeout(90_000);
  watchErrors(page, '1-мобила-команда');
  await prep(page, { width: 360, height: 800, openProject: true });
  await openApp(page, '#/personas', 'light');
  await expect(page.getByRole('heading', { name: /Команда «/ })).toBeVisible();
  await page.getByRole('button', { name: 'Открыть каталог персон' }).click();
  const dlg = drawer(page, 'Каталог персон');
  await expect(dlg).toBeVisible();
  await expect(dlg.locator(`[data-persona-id="${projectPersonaId}"]`)).toBeVisible();
  const order = await dlg.evaluate(el => {
    const rows = Array.from(el.querySelectorAll('[data-testid="list-row"]'))
      .map(r => (r.textContent ?? '').replace(/\s+/g, ' ').trim())
      .filter(t => t.startsWith('Обзор') || t.startsWith('Память') || t.startsWith('Активность'));
    return rows;
  });
  rec('team_drawer_entries', order);
  expect.soft(order.some(t => t.startsWith('Память')), 'в области «Команда» есть вход «Память»').toBe(true);
  expect.soft(order.map(t => t.startsWith('Обзор') ? 'Обзор' : t.startsWith('Память') ? 'Память' : 'Активность'), 'порядок входов: Обзор, Память, Активность').toEqual(['Обзор', 'Память', 'Активность']);
  await shot(page, 'mob-360-personas-team-drawer-light');
});

test('диагностика: фокус после Esc из шторки действий на тач-контексте', async ({ browser, baseURL }) => {
  const ctx = await browser.newContext({ viewport: { width: 360, height: 800 }, hasTouch: true, isMobile: true });
  const p = await ctx.newPage();
  await p.addInitScript(tk => localStorage.setItem('cc_token', tk as string), token);
  await p.goto(`${baseURL}/#/personas`);
  await p.locator('#root').waitFor();
  await p.waitForTimeout(1200);
  const media = await p.evaluate(() => ({
    hoverHover: matchMedia('(hover: hover)').matches,
    hoverNone: matchMedia('(hover: none)').matches,
    pointerFine: matchMedia('(pointer: fine)').matches,
    anyHover: matchMedia('(any-hover: hover)').matches,
  }));
  rec('touch_media', media);
  // Настоящий палец шлёт pointerdown с pointerType='touch' — без него эмуляция Playwright
  // остаётся мышью, и canHover остаётся true
  await p.evaluate(() => window.dispatchEvent(new PointerEvent('pointerdown', { pointerType: 'touch', bubbles: true })));
  await p.getByRole('button', { name: 'Открыть каталог персон' }).click();
  const dlg = p.locator('[role="dialog"][aria-label="Каталог персон"]');
  await dlg.waitFor();
  // Эмулированный click прислал pointerType='mouse' — возвращаем признак пальца
  await p.evaluate(() => window.dispatchEvent(new PointerEvent('pointerdown', { pointerType: 'touch', bubbles: true })));
  await p.waitForTimeout(200);
  const row = dlg.locator(`[data-persona-id="${globalPersonaIds[3]}"]`);
  await row.scrollIntoViewIfNeeded();
  const mb = row.locator('[data-testid="list-row-menu"] button');
  rec('touch_menu_btn_disabled', await mb.isDisabled());
  const mbb = await mb.boundingBox();
  await p.touchscreen.tap((mbb?.x ?? 0) + (mbb?.width ?? 0) / 2, (mbb?.y ?? 0) + (mbb?.height ?? 0) / 2);
  await p.waitForTimeout(400);
  await p.waitForTimeout(400);
  const sheet = p.locator('[role="dialog"][aria-label^="Действия:"]');
  await sheet.waitFor();
  const focusInSheet = await p.evaluate(() => {
    const el = document.activeElement as HTMLElement | null;
    return { tag: el?.tagName, title: el?.getAttribute('title'), label: el?.getAttribute('aria-label'), inRow: !!el?.closest('[data-persona-id]') };
  });
  rec('touch_focus_after_open', focusInSheet);
  await p.keyboard.press('Escape');
  await p.waitForTimeout(300);
  const after = await p.evaluate(() => {
    const el = document.activeElement as HTMLElement | null;
    return { tag: el?.tagName, title: el?.getAttribute('title'), inRow: !!el?.closest('[data-persona-id]') };
  });
  rec('touch_focus_after_esc', after);
  // Повторно: закрытие крестиком «Закрыть» в самой шторке
  if (!(await mb.isDisabled().catch(() => true))) {
    await p.touchscreen.tap((mbb?.x ?? 0) + (mbb?.width ?? 0) / 2, (mbb?.y ?? 0) + (mbb?.height ?? 0) / 2);
    await p.waitForTimeout(400);
    const closeBtn = sheet.getByRole('button', { name: 'Закрыть' });
    rec('sheet_close_btn', await closeBtn.count());
    const cbb = await closeBtn.first().boundingBox();
    await p.touchscreen.tap((cbb?.x ?? 0) + (cbb?.width ?? 0) / 2, (cbb?.y ?? 0) + (cbb?.height ?? 0) / 2);
    await p.waitForTimeout(400);
    const afterClose = await p.evaluate(() => {
      const el = document.activeElement as HTMLElement | null;
      return { tag: el?.tagName, title: el?.getAttribute('title'), inRow: !!el?.closest('[data-persona-id]') };
    });
    rec('touch_focus_after_close_btn', afterClose);
  }
  await ctx.close();
});

test('консоль: за весь прогон нет неожиданных ошибок', async () => {
  rec('console_errors', consoleErrors);
  expect(consoleErrors, 'ошибки консоли/страницы').toEqual([]);
});
