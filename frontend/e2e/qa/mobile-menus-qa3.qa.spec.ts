import { test, expect, type Page } from '@playwright/test';
import { login, api } from './helpers';

// Вера · приёмка волны «мобильные меню и ряды лиц» (задача 479c21b9, ветка feat/mobile-fixes).
// Живой стенд :5521 из рабочего дерева (frontend/dist пересобран из ветки 46882c0fc).
//
// Б-1 — меню на телефоне открывается ШТОРКОЙ снизу (.cc-overlay > .cc-sheet-card),
//       пункты крупные (≥ 40 px), шторка закрывается тапом по фону, И ПУНКТ СРАБАТЫВАЕТ
//       (тап по строке не гасит шторку раньше click);
// Б-2 — «+» в ряду лиц (R-МОБ-1): раскрытие В ПОТОКЕ, без всплывашки; повторный тап
//       сворачивает; выбор лица закрывает раскрытие; «Групповой чат» доступен;
// Б-3 — подпись модели (R-МОБ-2): имя модели, а не псевдоним/DisplayName; та же строка
//       в меню называет модель так же;
// Б-4 — два известных незакрытых места: «+» в стеке аватаров группового чата и «Срок»
//       в задаче — остаются десктопными (карточки e856b4ed / d44f530d живы);
// Б-5 — на 1280 меню остаётся выпадашкой (десктоп без регрессии).

const CHAT_PERSONAL = 'e3f8d48e-aae9-4556-baef-24345bf2e8fd';
const PROJECT = 'af888274-dc93-4678-95b6-d2e1199837d9';
const PROJECT_CHAT = '8e0708cf-63be-45a8-a485-3309290cb357';
const GROUP_PROJECT = 'a0044aa5-f192-4e55-a4de-45868a955d62';
const GROUP_CHAT = '10ec6b63-d750-4c86-a95b-fbb6c19a5a98';

async function loginViaUi(page: Page, username: string, password: string) {
  await page.goto('/#/home');
  await page.waitForTimeout(1200);
  await page.evaluate(() => { localStorage.clear(); sessionStorage.clear(); });
  await page.reload();
  await page.waitForTimeout(2500);
  const userInput = page.locator('input[placeholder="Имя пользователя"]').first();
  await expect(userInput, 'форма входа видна').toBeVisible({ timeout: 20000 });
  for (let attempt = 1; attempt <= 4; attempt++) {
    await userInput.fill(username);
    await page.locator('input[placeholder="Пароль"]').first().fill(password);
    const clicked = await page.getByRole('button', { name: /Войти|Вхожу/ }).first()
      .click({ force: true, timeout: 8000 }).then(() => true).catch(() => false);
    if (!clicked) { await page.reload(); await page.waitForTimeout(2500); continue; }
    await page.waitForTimeout(6000);
    if (await page.locator('input[placeholder="Имя пользователя"]').count() === 0) return;
    await page.waitForTimeout(12000);
  }
  throw new Error('вход не удался');
}

/** Что открылось поверх экрана: шторка снизу, поповер у кнопки или ничего. */
async function overlayKind(page: Page) {
  return page.evaluate(() => {
    const sheet = document.querySelector('.cc-overlay .cc-sheet-card') as HTMLElement | null;
    if (sheet) {
      const r = sheet.getBoundingClientRect();
      const items = Array.from(sheet.querySelectorAll('button'))
        .map(b => b.getBoundingClientRect())
        .filter(b => b.width > 0 && b.height > 0);
      return {
        kind: 'sheet' as const,
        bottomGap: Math.round(window.innerHeight - r.bottom),
        width: Math.round(r.width),
        vw: window.innerWidth,
        items: items.length,
        smallItems: items.filter(b => b.width < 40 || b.height < 40).length,
      };
    }
    const menus = Array.from(document.querySelectorAll('[role="menu"]'));
    if (menus.length) {
      const r = (menus[0] as HTMLElement).getBoundingClientRect();
      return { kind: 'popup' as const, width: Math.round(r.width), vw: window.innerWidth };
    }
    const pop = Array.from(document.querySelectorAll('body *')).filter(el => {
      const st = getComputedStyle(el);
      if (st.position !== 'fixed' && st.position !== 'absolute') return false;
      if (el.closest('.cc-overlay')) return false;
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0 || r.width >= window.innerWidth - 40) return false;
      return (el.textContent || '').trim().length > 0;
    });
    if (pop.length) {
      const r = pop[0].getBoundingClientRect();
      return { kind: 'popup' as const, width: Math.round(r.width), vw: window.innerWidth };
    }
    return { kind: 'none' as const };
  });
}

// ── Б-1: меню на телефоне — шторка снизу ─────────────────────────────────────────────

test('Б-1а · 360: «⋯» шапки личного чата — шторка снизу, крупные пункты, закрытие по фону', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 780 });
  await loginViaUi(page, 'admin', '12345');
  await page.goto(`/?qa=${Date.now()}#/chats/${CHAT_PERSONAL}`);
  await page.waitForTimeout(9000);

  await page.getByRole('button', { name: 'Ещё действия' }).first().click({ force: true });
  await page.waitForTimeout(1500);
  const m = await overlayKind(page);
  console.log('[Б-1а]', JSON.stringify(m));
  expect(m.kind, 'меню шапки открылось шторкой, а не поповером').toBe('sheet');
  expect(m.bottomGap, 'шторка прижата к низу экрана').toBeLessThanOrEqual(2);
  expect(m.width, 'шторка во всю ширину экрана').toBe(m.vw);
  expect(m.smallItems, 'все пункты шторки — тач-цель ≥ 40 px').toBe(0);

  await page.mouse.click(10, 10);
  await page.waitForTimeout(800);
  expect(await page.locator('.cc-overlay .cc-sheet-card').count(), 'тап по фону закрывает шторку').toBe(0);
});

test('Б-1б · 390: «⋯» шапки проектного чата — шторка снизу', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await loginViaUi(page, 'admin', '12345');
  await page.goto(`/?qa=${Date.now()}#/project/${PROJECT}/chat/${PROJECT_CHAT}`);
  await page.waitForTimeout(9000);

  await page.getByRole('button', { name: 'Ещё действия' }).first().click({ force: true });
  await page.waitForTimeout(1500);
  const m = await overlayKind(page);
  console.log('[Б-1б]', JSON.stringify(m));
  expect(m.kind, 'меню шапки проекта открылось шторкой').toBe('sheet');
  expect(m.bottomGap).toBeLessThanOrEqual(2);
  expect(m.smallItems, 'пункты шторки крупные').toBe(0);
});

test('Б-1в · 360: пункт мобильной шторки шапки СРАБАТЫВАЕТ (тап не гасит шторку раньше click)', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 780 });
  await loginViaUi(page, 'admin', '12345');
  await page.goto(`/?qa=${Date.now()}#/project/${PROJECT}/chat/${PROJECT_CHAT}`);
  await page.waitForTimeout(9000);

  await page.getByRole('button', { name: 'Ещё действия' }).first().click({ force: true });
  await page.waitForTimeout(1500);
  const item = page.getByRole('menuitem', { name: /Переименовать/ }).first();
  await expect(item, 'пункт «Переименовать» есть в шторке шапки').toBeVisible();

  const box = (await item.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.waitForTimeout(250);
  const alive = await page.locator('.cc-overlay .cc-sheet-card').count();
  console.log('[Б-1в] шторок после mousedown:', alive);
  expect(alive, 'шторка не размонтировалась на mousedown — пункт получит click').toBe(1);
  await page.mouse.up();
  await page.waitForTimeout(2500);

  const dialogs = await page.evaluate(() =>
    Array.from(document.querySelectorAll('[role="dialog"]')).map(e => (e.textContent || '').replace(/\s+/g, ' ').slice(0, 80)));
  console.log('[Б-1в] диалоги после тапа:', JSON.stringify(dialogs));
  expect(dialogs.length, 'тап по «Переименовать» открыл диалог переименования').toBeGreaterThan(0);
});

test('Б-1г · 360: «Срок хранения» из шторки шапки открывает выбор срока', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 780 });
  await loginViaUi(page, 'admin', '12345');
  await page.goto(`/?qa=${Date.now()}#/project/${PROJECT}/chat/${PROJECT_CHAT}`);
  await page.waitForTimeout(9000);

  await page.getByRole('button', { name: 'Ещё действия' }).first().click({ force: true });
  await page.waitForTimeout(1500);
  const item = page.getByRole('menuitem', { name: /Срок/ }).first();
  await expect(item, 'пункт «Срок хранения» есть в шторке шапки').toBeVisible();
  const before = await page.locator('.cc-overlay').count();
  await item.click({ force: true });
  await page.waitForTimeout(2000);
  const opened = await page.evaluate(() => {
    const texts = Array.from(document.querySelectorAll('body *'))
      .filter(el => {
        const st = getComputedStyle(el);
        if (st.position !== 'fixed' && st.position !== 'absolute') return false;
        const r = el.getBoundingClientRect();
        return r.width > 100 && r.height > 40 && r.width < window.innerWidth - 20;
      })
      .map(el => (el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 120));
    return texts;
  });
  const sheetText = await page.evaluate(() =>
    (document.querySelector('.cc-overlay .cc-sheet-card')?.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 200));
  console.log('[Б-1г] оверлеев до/после:', before, await page.locator('.cc-overlay').count(),
    '| текст шторки:', JSON.stringify(sheetText), '| поповеры:', JSON.stringify(opened.slice(0, 3)));
  // Меню выбора срока обязано быть шторкой (или поповером) с вариантами срока —
  // «1 час», «1 день», «бессрочно» и т.п. Пустой экран — дефект.
  const mentions = /час|день|недел|месяц|бессроч/i;
  expect(sheetText + ' ' + opened.join(' '), 'меню выбора срока показало варианты срока').toMatch(mentions);
});

test('Б-1д · 360: «Действия с чатом» в списке чатов — шторка снизу, крупные пункты', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 780 });
  await loginViaUi(page, 'admin', '12345');
  await page.goto(`/?qa=${Date.now()}#/chats`);
  await page.waitForTimeout(8000);

  const btn = page.locator('button[aria-label="Действия с чатом"]').first();
  await expect(btn, 'кнопка «Действия с чатом» есть в строке чата').toBeVisible({ timeout: 15000 });
  await btn.scrollIntoViewIfNeeded();
  await btn.click({ force: true });
  await page.waitForTimeout(1800);
  const m = await overlayKind(page);
  console.log('[Б-1д]', JSON.stringify(m));
  expect(m.kind, 'меню действий с чатом открылось шторкой').toBe('sheet');
  expect(m.bottomGap).toBeLessThanOrEqual(2);
  expect(m.smallItems, 'пункты шторки списка чатов крупные (≥ 40 px)').toBe(0);
});

// ── Б-2: ряд лиц «Ещё» на мобиле ───────────────────────────────────────────────────

test('Б-2 · 360: «Ещё» в ряду лиц разворачивает список на месте, без всплывашки', async ({ page, request }) => {
  const token = await login(request);
  const client = api(request, token);
  const created: string[] = [];
  try {
    // Персон нужно больше пяти: иначе разница «свёрнуто/развёрнуто» не наблюдается
    for (let i = 1; i <= 6; i++) {
      const p = await client.post<{ id: string }>('/api/personas', {
        name: `qa-mob3-персона ${i}`, role: `роль ${i}`, scope: 'Global',
      });
      created.push(p.id);
    }
    await page.setViewportSize({ width: 360, height: 780 });
    await loginViaUi(page, 'admin', '12345');
    await page.goto(`/?qa=${Date.now()}#/chats`);
    await page.waitForTimeout(6000);
    await page.getByRole('button', { name: /Новый чат/ }).first().click({ force: true });
    await page.waitForTimeout(5000);

    const faces = page.locator('[data-testid="who-face"]');
    const more = page.getByTestId('who-more');
    await expect(more, 'кнопка «Ещё» в ряду лиц есть').toBeVisible({ timeout: 15000 });
    const before = await faces.count();
    console.log('[Б-2] лиц свёрнуто:', before);
    expect(before, 'ряд свёрнут (первые пять)').toBeLessThanOrEqual(6);

    await more.click({ force: true });
    await page.waitForTimeout(1200);
    const after = await faces.count();
    const overlays = await page.locator('.cc-overlay').count();
    const afterText = (await more.innerText()).trim();
    console.log('[Б-2] лиц развёрнуто:', after, '| оверлеев:', overlays, '| кнопка:', afterText);

    expect(overlays, 'раскрытие ряда не открывает всплывашку поверх экрана').toBe(0);
    expect(after, 'развёрнутый ряд показывает больше лиц').toBeGreaterThan(before);
    expect(afterText, 'кнопка предлагает свернуть').toContain('Свернуть');
    await expect(page.getByTestId('who-group'), 'в развёрнутом ряду есть «Групповой чат»').toBeVisible({ timeout: 8000 });

    await more.click({ force: true });
    await page.waitForTimeout(1000);
    expect(await faces.count(), 'повторный тап сворачивает ряд').toBe(before);
    expect((await more.innerText()).trim(), 'кнопка снова «Ещё»').toContain('Ещё');
  } finally {
    for (const id of created) await client.del(`/api/personas/${id}`).catch(() => {});
  }
});

test('Б-2б · 390: выбор лица в развёрнутом ряду закрывает раскрытие', async ({ page, request }) => {
  const token = await login(request);
  const client = api(request, token);
  const created: string[] = [];
  try {
    for (let i = 1; i <= 6; i++) {
      const p = await client.post<{ id: string }>('/api/personas', {
        name: `qa-mob3b-персона ${i}`, role: `роль ${i}`, scope: 'Global',
      });
      created.push(p.id);
    }
    await page.setViewportSize({ width: 390, height: 844 });
    await loginViaUi(page, 'admin', '12345');
    await page.goto(`/?qa=${Date.now()}#/chats`);
    await page.waitForTimeout(6000);
    await page.getByRole('button', { name: /Новый чат/ }).first().click({ force: true });
    await page.waitForTimeout(5000);

    const faces = page.locator('[data-testid="who-face"]');
    const more = page.getByTestId('who-more');
    const before = await faces.count();
    await more.click({ force: true });
    await page.waitForTimeout(1000);
    expect(await faces.count(), 'ряд развёрнут').toBeGreaterThan(before);

    const last = faces.last();
    const id = await last.getAttribute('data-persona-id');
    await last.click({ force: true });
    await page.waitForTimeout(2500);
    const after = await faces.count();
    console.log('[Б-2б] лиц после выбора:', after, '| выбрана персона:', id);
    expect(after, 'выбор лица закрывает раскрытие').toBe(before);
  } finally {
    for (const id of created) await client.del(`/api/personas/${id}`).catch(() => {});
  }
});

// ── Б-3: подпись модели ─────────────────────────────────────────────────────────────

test('Б-3 · 360: чип модели в строке контекста называет МОДЕЛЬ, а не псевдоним', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 780 });
  await loginViaUi(page, 'admin', '12345');
  await page.goto(`/?qa=${Date.now()}#/chats/${CHAT_PERSONAL}`);
  await page.waitForTimeout(9000);

  const chip = page.locator('[data-chip-answer-label]').first();
  await expect(chip, 'чип модели есть в строке контекста').toBeVisible({ timeout: 15000 });
  const text = (await chip.innerText()).trim();
  console.log('[Б-3] чип модели:', JSON.stringify(text));
  expect(text, 'в чипе — имя модели (Opus/Sonnet/Haiku/имя локальной), а не псевдоним «Сильная»')
    .not.toMatch(/^(Сильная|Средняя|Слабая)$/);
});

test('Б-3б · 1280: кнопка модели в композере — имя модели, не провайдер', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await loginViaUi(page, 'admin', '12345');
  await page.goto(`/?qa=${Date.now()}#/chats/${CHAT_PERSONAL}`);
  await page.waitForTimeout(9000);

  const trigger = page.locator('button[aria-label^="Модель:"]').first();
  await expect(trigger, 'кнопка модели в композере есть').toBeVisible({ timeout: 15000 });
  const aria = (await trigger.getAttribute('aria-label')) || '';
  const text = (await trigger.innerText()).replace(/\s+/g, ' ').trim();
  console.log('[Б-3б] кнопка модели:', JSON.stringify({ aria, text }));
  expect(text, 'в кнопке видно имя модели').not.toBe('');
  expect(text, 'в кнопке нет названия провайдера в скобках').not.toMatch(/\(.+\)/);
});

// ── Б-4: два известных незакрытых места остаются десктопными ─────────────────────────

test('Б-4а · 360: «+» в стеке аватаров группового чата — ещё десктопный поповер (e856b4ed)', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 780 });
  await loginViaUi(page, 'admin', '12345');
  await page.goto(`/?qa=${Date.now()}#/project/${GROUP_PROJECT}/chat/${GROUP_CHAT}`);
  await page.waitForTimeout(9000);

  const stack = page.locator('[aria-label^="Участники чата"]').first();
  await expect(stack, 'стек аватаров участников в шапке есть').toBeVisible({ timeout: 20000 });
  await stack.click({ force: true });
  await page.waitForTimeout(1500);
  const m = await overlayKind(page);
  console.log('[Б-4а]', JSON.stringify(m));
  expect(m.kind, '«+» участников ещё поповер, а не шторка (карточка e856b4ed жива)').toBe('popup');
});

test('Б-4б · 360: «Срок» в задаче — ещё десктопный поповер (d44f530d)', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 780 });
  await loginViaUi(page, 'admin', '12345');
  await page.goto('/#/calendar');
  await page.waitForTimeout(8000);

  const card = page.locator('[data-testid="hub-list"] >> text=QA-6 задача busy').first();
  await expect(card, 'карточка задачи есть в списке').toBeVisible({ timeout: 15000 });
  await card.scrollIntoViewIfNeeded();
  await card.click({ force: true });
  await page.waitForTimeout(4000);

  const edit = page.getByRole('button', { name: 'Изменить' }).first();
  if (await edit.count() === 0) {
    console.log('[Б-4б] кнопки «Изменить» нет; текст:',
      JSON.stringify((await page.locator('body').innerText()).replace(/\s+/g, ' ').slice(0, 300)));
  } else {
    await edit.click({ force: true });
    await page.waitForTimeout(2500);
  }
  const due = page.locator('button[data-due-popover]').first();
  await expect(due, 'чип «Дата…» в редакторе задачи есть').toBeVisible({ timeout: 10000 });
  await due.click({ force: true });
  await page.waitForTimeout(1500);
  const cal = await page.evaluate(() => {
    const found = Array.from(document.querySelectorAll('body *')).find(e => {
      const st = getComputedStyle(e);
      if (st.position !== 'fixed' && st.position !== 'absolute') return false;
      const r = e.getBoundingClientRect();
      const t = (e.textContent || '');
      return r.width > 200 && r.height > 150 && /ПнВт|Пн\s?Вт|2026|2027/.test(t);
    }) as HTMLElement | undefined;
    const r = found?.getBoundingClientRect();
    return { w: r ? Math.round(r.width) : 0, h: r ? Math.round(r.height) : 0, text: (found?.textContent || '').replace(/\s+/g, ' ').slice(0, 60) };
  });
  console.log('[Б-4б] календарь срока:', JSON.stringify(cal));
  expect(cal.w, '«Срок» в задаче — десктопный календарь-поповер, а не шторка (карточка d44f530d жива)').toBeGreaterThan(200);
});

// ── Б-5: десктопная регрессия ───────────────────────────────────────────────────────

test('Б-5 · 1280: «⋯» в шапке чата — выпадашка, не шторка', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await loginViaUi(page, 'admin', '12345');
  await page.goto(`/?qa=${Date.now()}#/chats/${CHAT_PERSONAL}`);
  await page.waitForTimeout(9000);

  await page.getByRole('button', { name: 'Ещё действия' }).first().click({ force: true });
  await page.waitForTimeout(1500);
  const m = await overlayKind(page);
  console.log('[Б-5]', JSON.stringify(m));
  expect(m.kind, 'на 1280 меню осталось выпадашкой').toBe('popup');
});
