// Общие помощники спек «Шторка» (QA-5) и «переключение чата через шторку» (QA-6).
// Отдельный модуль (НЕ spec-файл): Playwright 1.60 запрещает импорт одного тест-файла
// из другого («should not import test file»), а обе спеки пользуются одним каркасом замера.
// Логика замера — как в исходных спеках, без изменений; состояние (токен, проект, чат) —
// своё у каждой спеки, поэтому ход-управление получает канал к мок-движку параметром.

import { expect, devices, type APIRequestContext, type Page } from '@playwright/test';

// Экспорты — для переиспользования спеки QA-6 (chat-turn-switch-qa6.qa.spec.ts): тот же
// каркас замера без копирования. Засев и фикстура у неё свои.
export const DESKTOP = { width: 1280, height: 900 };
export const MOBILE390 = { width: 390, height: 844 };
export const MOBILE360 = { width: 360, height: 780 };
// 800 — середина полосы планшета (601–999): там мету активного чата не резать (551fed81a).
export const TABLET800 = { width: 800, height: 844 };

// Мобильный контекст — с настоящим касанием: профиль devices['iPhone 13'] (hasTouch,
// isMobile) со своим вьюпортом. Касание проверяется ЯВНО: page.touchscreen.tap по центру
// зоны; клик мыши его не подменяет.
export const MOBILE_TOUCH = { ...devices['iPhone 13'] };

// Имена фикстуры — тот же худший случай, что в к6.5 и в QA-4.
export const CHAT_NAME_LONG = 'Рабочий чат перенумерации файлов проекта';
export const PERSONA_NAME_LONG = 'Персона с очень длинным именем для замера шапки';
export const PLAIN_NAME = 'без хода'; // чат без живого хода — для проверки смены чата

export async function dismissToasts(page: Page) {
  for (let i = 0; i < 5; i++) {
    const close = page.locator('[data-testid="toast"] button[title="Закрыть"]').first();
    if (!(await close.count())) return;
    try { await close.click({ timeout: 2000 }); } catch { return; }
    await page.waitForTimeout(400);
  }
}

export const appErrors = (errors: string[]) => errors.filter(e => !/net::ERR_|Failed to load resource/.test(e));

// Пресечение прямоугольников — «перекрывает» в смысле критерия.
function intersects(a: { x: number; y: number; w: number; h: number }, b: { x: number; y: number; w: number; h: number }): boolean {
  return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
}

// Полный текст «идёт · N с · M действий» с числами — одна форма на title индикатора и строку шторки.
export const FULL_FORM = /идёт · \d+ с · \d+ (действие|действия|действий)/;

// Замер шапки (тулбар + кромка + правый кластер + пилюля Ctx) — из QA-4 без изменений.
export async function measureHeader(page: Page, minHeight = '56px', panelIndex = 0) {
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

export type HeaderMeasure = NonNullable<Awaited<ReturnType<typeof measureHeader>>>;

export function isSingleRow(head: HeaderMeasure): boolean {
  const cs = head.rows.map(r => r.y + r.h / 2);
  return cs.length > 0 && Math.max(...cs) - Math.min(...cs) <= 3;
}

// Замер индикатора хода и его окружения — из QA-4 без изменений: видимый бокс (обрезка по
// overflow:hidden/clip предков), боксы Ctx/действий/слотов, title строки.
export async function measureTurn(page: Page) {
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
    // Видимый бокс — то, что реально нарисовано (урок 8bf2f01: сырой бокс обрезанного
    // «контейнера уступания» даёт ложное срабатывание на 360).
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
    const inner = st.querySelector('span') as HTMLElement | null;
    const row = st.parentElement as HTMLElement | null;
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

export type TurnMeasure = NonNullable<Awaited<ReturnType<typeof measureTurn>>>;

// Полный служебный ход на мок-движке (без удержания): даёт историю чата и оценку контекста
// (пилюля Ctx). Возвращает true, если ход дошёл до конца (индикатор исчез).
async function runMockTurn(page: Page): Promise<boolean> {
  const composer = page.locator('textarea').first();
  await composer.waitFor({ state: 'visible', timeout: 60_000 });
  await composer.fill('Замер «Шторки»: служебный ход для истории');
  await page.locator('[data-composer-send]').click();
  const status = page.locator('[data-testid="chat-turn-status"]');
  try {
    await status.waitFor({ state: 'visible', timeout: 60_000 });
    await status.waitFor({ state: 'detached', timeout: 120_000 });
    return true;
  } catch { return false; }
}

export async function ensureHistory(page: Page) {
  const pill = page.getByRole('button', { name: /— нажмите для деталей/ }).first();
  try { await pill.waitFor({ state: 'visible', timeout: 15_000 }); return; } catch { /* нет оценки — догреваем ход */ }
  console.log('Ctx нет — служебный ход для истории…');
  expect(await runMockTurn(page), 'служебный ход прошёл').toBe(true);
}

// Удержать ход до замера: hold на мок-движке → сообщение кнопкой композера → индикатор в DOM.
export async function startHeldTurn(page: Page, mock: APIRequestContext) {
  const held = await mock.post('/mock/hold', { data: { on: true } });
  expect(held.ok(), 'мок-движок принял удержание').toBeTruthy();
  const composer = page.locator('textarea').first();
  await composer.waitFor({ state: 'visible', timeout: 60_000 });
  await composer.fill('Замер «Шторки»: удержанный ход');
  await page.locator('[data-composer-send]').click();
  const status = page.locator('[data-testid="chat-turn-status"]');
  await status.waitFor({ state: 'attached', timeout: 60_000 });
  await page.waitForTimeout(1500); // секунда-другая тиков — «идёт · N с · M …» с числами
}

export async function releaseHeldTurn(page: Page, mock: APIRequestContext) {
  // снять hold до release: сам release флаг не сбрасывает, и следующий ход завис бы на нём
  await mock.post('/mock/hold', { data: { on: false } });
  const rel = await mock.post('/mock/release', {});
  console.log('release:', rel.status(), (await rel.text()).slice(0, 80));
  const status = page.locator('[data-testid="chat-turn-status"]');
  try { await status.waitFor({ state: 'detached', timeout: 120_000 }); } catch { /* финал доедет в логе */ }
}

export function assertIndicatorVisible(m: TurnMeasure, tag: string, fullForm: boolean) {
  expect(m, `${tag}: индикатор в DOM`).not.toBeNull();
  expect(m!.box.w, `${tag}: ширина индикатора ненулевая (в дефекте было 0)`).toBeGreaterThan(0);
  expect(m!.box.h, `${tag}: высота индикатора ненулевая`).toBeGreaterThan(0);
  expect(m!.visibleText, `${tag}: индикатор говорит «идёт»`).toContain('идёт');
  expect(m!.clipped, `${tag}: видимый текст не обрезан (слово читается целиком)`).toBe(false);
  expect(m!.titleAttr, `${tag}: title держит полную форму (секунды и счёт — там)`).toMatch(FULL_FORM);
  expect(m!.reachable, `${tag}: индикатор не перекрыт другим элементом`).toBe(true);
  if (m!.ctx) expect(m!.ctx.reachable, `${tag}: Ctx доступна клику во время хода`).toBe(true);
  if (fullForm) {
    expect(m!.visibleText, `${tag}: на широкой строке видна полная форма`).toMatch(FULL_FORM);
    expect(m!.titleAttr, `${tag}: title совпадает с видимым текстом`).toBe(m!.visibleText);
  } else {
    expect(m!.visibleText, `${tag}: на мобиле видимая форма — короткая «идёт»`).toBe('идёт');
  }
}

// Пересечения — по ВИДИМЫМ боксам (урок 8bf2f01): сырой бокс обрезанного соседа на 360
// даёт ложное срабатывание; сырые боксы остаются в протоколе рядом с видимыми.
export function collectOverlaps(m: TurnMeasure): Array<{ with: string; box: unknown }> {
  const out: Array<{ with: string; box: unknown }> = [];
  const me = m.visBox ?? m.box;
  if (m.ctx && m.ctx.vis && intersects(me, m.ctx.vis)) out.push({ with: 'ctx', box: m.ctx });
  for (const b of m.clusterBtns) if (b.vis && b.vis.w > 0 && b.vis.h > 0 && intersects(me, b.vis)) out.push({ with: b.aria, box: b });
  for (const k of m.rowKids) if (k.text !== '' && k.vis && intersects(me, k.vis)) out.push({ with: k.text, box: k });
  return out;
}

// ───────── «Шторка» ─────────

export const TRIGGER_TITLE = 'Переключить чат';
// Известная шторка «Чаты» — мобильная ветка Modal: .cc-overlay > .cc-sheet-card с <h2>Чаты</h2>.
export const SHEET = '.cc-sheet-card';

// Ждать конец анимации выезда шторки (cc-sheet-in: translateY(100%)→0, 0.26 с):
// мерить посреди выезда — координаты кадров анимации, а не layout (первый провал QA-5).
export async function waitSheetSettled(page: Page) {
  await page.evaluate(async () => {
    const card = document.querySelector('.cc-sheet-card');
    if (!card) return;
    await Promise.all(Array.from(card.getAnimations()).map(a => a.finished.catch(() => undefined)));
  });
}

export async function openSheetByTouch(page: Page) {
  const trig = page.getByRole('button', { name: TRIGGER_TITLE }).first();
  await trig.waitFor({ state: 'visible', timeout: 30_000 });
  const b = await trig.boundingBox();
  expect(b, 'триггер заголовка имеет реальный бокс').not.toBeNull();
  // ЯВНОЕ касание в мобильном контексте (hasTouch): touchscreen.tap по центру зоны —
  // не клик мыши и не tap() без touch-контекста.
  await page.touchscreen.tap(Math.round(b!.x + b!.width / 2), Math.round(b!.y + b!.height / 2));
  await expect(page.locator(SHEET).filter({ hasText: 'Чаты' })).toBeVisible({ timeout: 10_000 });
  await waitSheetSettled(page);
}

export async function openSheetByKeyboard(page: Page) {
  const trig = page.getByRole('button', { name: TRIGGER_TITLE }).first();
  await trig.waitFor({ state: 'visible', timeout: 30_000 });
  await trig.focus();
  await page.keyboard.press('Enter');
  await expect(page.locator(SHEET).filter({ hasText: 'Чаты' })).toBeVisible({ timeout: 10_000 });
  await waitSheetSettled(page);
}

export async function closeSheetByKeyboard(page: Page) {
  await page.keyboard.press('Escape');
  await expect(page.locator(SHEET)).toHaveCount(0, { timeout: 10_000 });
}

// Замер строки подробностей в шторке: бокс и видимый бокс строки, её текст и атрибуты
// (aria-live/role — их НЕ должно быть), её title (текст не должен прятаться в title/hover),
// доступность (elementFromPoint), позиции относительно списка чатов (.cc-chat-switch)
// и пересечения с ним.
export async function measureSheetTurn(page: Page) {
  return page.evaluate(() => {
    const row = document.querySelector('[data-testid="chat-switcher-turn"]') as HTMLElement | null;
    if (!row) return null;
    const sheet = row.closest('.cc-sheet-card') as HTMLElement | null;
    const box = (el: Element) => {
      const r = el.getBoundingClientRect();
      return { x: Math.round(r.x * 10) / 10, y: Math.round(r.y * 10) / 10, w: Math.round(r.width * 10) / 10, h: Math.round(r.height * 10) / 10 };
    };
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
    const at = (b: { x: number; y: number; w: number; h: number }, el: Element) => {
      const hit = document.elementFromPoint(b.x + b.w / 2, b.y + b.h / 2);
      return hit !== null && (hit === el || el.contains(hit));
    };
    // пересечение боксов — локально к evaluate (node-ная intersects в браузере нет)
    const inter = (a: { x: number; y: number; w: number; h: number }, b: { x: number; y: number; w: number; h: number }) =>
      a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
    const inner = row.querySelector('span') as HTMLElement | null;
    const rb = box(row);
    const vb = visibleBox(row);
    const listRows = sheet ? Array.from(sheet.querySelectorAll('.cc-chat-switch')).map(bEl => ({ ...box(bEl), text: (bEl.textContent ?? '').trim().slice(0, 40) })) : [];
    const overlaps = listRows.filter(l => l.w > 0 && l.h > 0 && inter(vb, l));
    const above = listRows.filter(l => l.y < vb.y - 1);
    // диагностика для отчёта: карточка шторки, скролл-контейнер и его scrollTop,
    // что реально лежит над центром строки
    const cardRect = sheet ? box(sheet) : null;
    let scroller: HTMLElement | null = row.parentElement;
    while (scroller) {
      const s = getComputedStyle(scroller);
      if (s.overflowY === 'auto' || s.overflowY === 'scroll') break;
      scroller = scroller.parentElement;
    }
    const scrollerInfo = scroller ? { ...box(scroller), scrollTop: Math.round(scroller.scrollTop) } : null;
    const hit = document.elementFromPoint(rb.x + rb.w / 2, rb.y + rb.h / 2) as HTMLElement | null;
    const hitInfo = hit ? { tag: hit.tagName, testid: hit.dataset?.testid ?? '', cls: String(hit.className ?? '').slice(0, 40) } : null;
    // размеры viewport глазами страницы: layout vs visual (мобильная эмуляция)
    const vv = window.visualViewport;
    const viewportInfo = {
      innerWidth: window.innerWidth, innerHeight: window.innerHeight,
      visual: vv ? { w: Math.round(vv.width), h: Math.round(vv.height), scale: vv.scale, offsetTop: Math.round(vv.offsetTop) } : null,
    };
    return {
      box: rb,
      visBox: vb,
      reachable: at(rb, row),
      cardRect,
      scrollerInfo,
      hitInfo,
      viewportInfo,
      text: (row.textContent ?? '').trim(),
      innerText: inner ? (inner.textContent ?? '').trim() : '',
      innerClipped: inner ? inner.scrollWidth > inner.clientWidth + 1 : false,
      titleAttr: row.getAttribute('title') ?? '',
      ariaLive: row.getAttribute('aria-live') ?? null,
      roleAttr: row.getAttribute('role') ?? null,
      listRows,
      overlaps,
      rowsAbove: above,
    };
  });
}

export type SheetTurnMeasure = NonNullable<Awaited<ReturnType<typeof measureSheetTurn>>>;

export function assertSheetTurnVisible(m: SheetTurnMeasure, tag: string) {
  expect(m, `${tag}: строка подробностей в шторке`).not.toBeNull();
  expect(m!.box.w, `${tag}: ширина строки ненулевая`).toBeGreaterThan(0);
  expect(m!.box.h, `${tag}: высота строки ненулевая`).toBeGreaterThan(0);
  // Полный текст виден НАРЯДОВАННЫМ, без hover: сам span несёт «идёт · N с · M действий»
  expect(m!.innerText, `${tag}: полный текст с секундами и счётом виден без hover`).toMatch(FULL_FORM);
  expect(m!.innerClipped, `${tag}: текст строки не обрезан`).toBe(false);
  expect(m!.titleAttr, `${tag}: текст не прячется в title (hover не нужен)`).toBe('');
  expect(m!.reachable, `${tag}: строка доступна — по ней можно ударить`).toBe(true);
  expect(m!.overlaps, `${tag}: строка не перекрывает список чатов`).toHaveLength(0);
  expect(m!.rowsAbove, `${tag}: подробности — раньше списка чатов`).toHaveLength(0);
}
