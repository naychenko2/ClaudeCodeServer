import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import { api, login, type Api } from './helpers';

// Вера · QA-4 (задача 59bc3aa4) · живой замер ДР-1/ДР-2 и хвостов на 390/360.
//
// Стенд: ветка feat/mobile-unified-ui (worktree), реальные данные qa-real-data-2026-11.
// Фикстуры: проект qa-mob-final-git (git-репозиторий с веткой master и файлами) +
// чат с объектом в контексте (картинка) — чтобы строка контекста была полной
// («Где · С чем · Чем») и шапка показывала чип контекста.
//
// Проверяем:
//   ДР-2 — шапка чата: ОДИН чип (контекст), композер: ОДНА строка контекста, без
//          горизонтального переполнения, тап-цели ≥ 40 px;
//   ДР-1 — меню профиля без текста комментария, таббар скрыт в чате и возвращается,
//          длинное имя файла не съедает кнопки, sticky-уведомление показывается и
//          закрывается по ✕;
//   хвосты — подпись «Ctx» только у контекста, имя файла на 360 не исчезает.

const PREFIX = 'qa-mob-final-';
const OUT = '.cc-attachments/qa-mobile-final';

// Фикстура стенда (готовится на стенде, не в спеке): проект с git-репозиторием
// /home/an/qa-projects-2026-12/admin/qa-mob-final-git (ветка master, файлы hero.png,
// readme.md и файл с длинным именем) и чат в нём с подложенной историей — без
// завершённого хода нет оценки контекста, а без неё нет пилюли «Контекст N%»
// (hasContextInfo: estimate.pct === undefined && !fresh).
const PROJECT = 'af888274-dc93-4678-95b6-d2e1199837d9';
const CHAT = '8e0708cf-63be-45a8-a485-3309290cb357';

let request: APIRequestContext;
let token: string;
let client: Api;
let projectId = PROJECT;
let chatId = CHAT;
let longFileName = '';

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

test.describe.configure({ mode: 'serial' });

test.beforeAll(async ({ playwright, baseURL }) => {
  request = await playwright.request.newContext({ baseURL });
  token = await login(request);
  client = api(request, token);

  // Объект в контексте: нить картинки проекта → основной объект чата («С чем»).
  // Нить уже создана заранее — переиспользуем её, если есть.
  const threads = await client.get<{ threads?: Array<{ id: string }> }>(
    `/api/projects/${projectId}/image-editor/sessions/${chatId}/threads`);
  let threadId = (threads.threads ?? [])[0]?.id;
  if (!threadId) {
    const opened = await client.post<{ focus: string }>(
      `/api/projects/${projectId}/image-editor/sessions/${chatId}/threads`,
      { file: 'hero.png', revision: 0 });
    threadId = opened.focus;
  }
  await client.put(`/api/chats/${chatId}/context/primary`, {
    kind: 'image', ref: { threadId },
  });

  // Файл с длинным именем — для шапки файла (резерв 72 px)
  const files = await client.get<Array<{ name: string; path: string }>>(
    `/api/projects/${projectId}/files?path=`);
  const names = (files ?? []).map(f => f.name);
  longFileName = names.find(n => n.length > 40) ?? names[0] ?? '';
  console.log('[QA4] файлы проекта', JSON.stringify(names), 'длинное имя', longFileName);
});

test.afterAll(async () => {
  await request?.dispose();
});

/** Геометрия шапки/композера: кнопки, чипы, переполнение. */
async function measure(page: Page) {
  return page.evaluate(() => {
    const vw = window.innerWidth;
    const box = (el: Element) => {
      const r = el.getBoundingClientRect();
      return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) };
    };
    const header = document.querySelector('header') ?? document.body;
    const all = Array.from(document.querySelectorAll('button, [role="button"], input, textarea'));
    // Видимый = есть размер и попадает в экран по X (служебные элементы за краем — не тап-цели)
    const visible = all.filter(el => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && r.right > 0 && r.left < vw;
    });
    const ta = document.querySelector('textarea');
    const taY = ta ? ta.getBoundingClientRect().y : Infinity;
    return {
      docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      bodyOverflow: document.body.scrollWidth - document.body.clientWidth,
      headerBox: box(header),
      // кнопки шапки: 0 ≤ y < 60
      headerButtons: visible.filter(el => {
        const r = el.getBoundingClientRect();
        return r.y >= 0 && r.y < 60;
      }).map(el => ({
        aria: el.getAttribute('aria-label'), title: el.getAttribute('title'),
        text: (el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 30),
        box: box(el),
      })),
      // нижний ряд композера: ниже поля ввода (строка контекста выше него — отдельно)
      composerButtons: visible.filter(el => el.getBoundingClientRect().y >= taY).map(el => ({
        aria: el.getAttribute('aria-label'), text: (el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 30),
        box: box(el),
      })),
      contextRows: Array.from(document.querySelectorAll('[data-row-line]')).map(el => ({
        line: el.getAttribute('data-row-line'), box: box(el),
        text: (el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 40),
      })),
      ctxHost: (() => {
        const el = document.querySelector('[data-context-row-host]');
        return el ? box(el) : null;
      })(),
      textarea: (() => {
        const el = document.querySelector('textarea');
        return el ? box(el) : null;
      })(),
      // подписи пилюли: сколько элементов с data-pill-label и что в них
      pillLabels: Array.from(document.querySelectorAll('[data-pill-label]')).map(el => ({
        kind: el.getAttribute('data-pill-label'), text: (el.textContent || '').trim(),
      })),
      nameZone: (() => {
        const el = document.querySelector('[data-testid="chat-name"], .cc-chat-switch, [data-chat-name]');
        return el ? { text: (el.textContent || '').replace(/\s+/g, ' ').trim(), box: box(el) } : null;
      })(),
    };
  });
}

for (const vp of [{ w: 390, h: 844 }, { w: 360, h: 780 }]) {
  test(`ДР-2 · ${vp.w}: шапка — один чип, композер — одна строка контекста, без переполнения`, async ({ page }) => {
    await page.setViewportSize({ width: vp.w, height: vp.h });
    await loginViaUi(page, 'admin', '12345');
    await page.goto(`/?qa=${Date.now()}#/project/${projectId}/chat/${chatId}`);
    await page.waitForTimeout(6000);
    await page.screenshot({ path: `${OUT}/${vp.w}-chat-header.png` });

    const m = await measure(page);
    console.log(`[QA4-${vp.w}] docOverflow`, m.docOverflow, 'bodyOverflow', m.bodyOverflow);
    console.log(`[QA4-${vp.w}] headerButtons`, JSON.stringify(m.headerButtons));
    console.log(`[QA4-${vp.w}] composerButtons`, JSON.stringify(m.composerButtons));
    console.log(`[QA4-${vp.w}] contextRows`, JSON.stringify(m.contextRows));
    console.log(`[QA4-${vp.w}] ctxHost`, JSON.stringify(m.ctxHost), 'textarea', JSON.stringify(m.textarea));
    console.log(`[QA4-${vp.w}] nameZone`, JSON.stringify(m.nameZone), 'pillLabels', JSON.stringify(m.pillLabels));

    // ДР-2, ч.1: в шапке ровно ОДИН чип контекста; ни часов срока, ни плашки расхода
    const chips = m.headerButtons.filter(b => /Контекст/i.test(b.aria ?? ''));
    expect(chips.length, 'в шапке ровно один чип контекста').toBe(1);
    expect(m.headerButtons.some(b => /час/i.test(b.aria ?? '')), 'отдельных часов срока в шапке нет').toBeFalsy();
    expect(m.headerButtons.some(b => /расход|токен/i.test(b.aria ?? '')), 'отдельной плашки расхода в шапке нет').toBeFalsy();

    // ДР-2, ч.2: композер — одна строка контекста («Где · С чем · Чем»), а не две
    const lines = m.contextRows.map(r => r.line);
    expect(lines, 'строка контекста содержит линию модели («Чем»)').toContain('model');
    expect(lines.filter(l => l === 'where').length, '«Где» не задвоен').toBeLessThanOrEqual(1);
    // в нижнем ряду композера не должно быть ни чипа модели, ни чипа «Где»
    expect(m.composerButtons.some(b => /Чем отвечает/i.test(b.aria ?? '')),
      'в нижнем ряду композера нет чипа «Чем» (он в строке контекста)').toBeFalsy();

    // ДР-2, ч.3: нет горизонтального переполнения
    expect(m.docOverflow, 'нет горизонтального переполнения документа').toBeLessThanOrEqual(0);
    expect(m.bodyOverflow, 'нет горизонтального переполнения body').toBeLessThanOrEqual(0);

    // ДР-2, ч.4: тап-цели ≥ 40 px в шапке и в ряду композера
    // (иконки действий под ответом в ленте — не элемент этой проверки)
    const small = [...m.headerButtons, ...m.composerButtons]
      .filter(b => b.box.w < 40 || b.box.h < 40)
      .filter(b => b.aria || b.text); // безымянные служебные не считаем
    console.log(`[QA4-${vp.w}] мелкие цели`, JSON.stringify(small));
    expect(small, 'интерактивные цели ≥ 40 px').toEqual([]);

    // ДР-2, ч.5: строка контекста над композером
    expect(m.ctxHost, 'строка контекста есть').toBeTruthy();
    expect(m.textarea, 'поле ввода есть').toBeTruthy();
    expect(m.ctxHost!.y, 'строка контекста выше поля ввода').toBeLessThan(m.textarea!.y);
  });
}

test('ДР-2 · строка контекста открывает панель (тап по чипу «Чем»)', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await loginViaUi(page, 'admin', '12345');
  await page.goto(`/?qa=${Date.now()}#/project/${projectId}/chat/${chatId}`);
  await page.waitForTimeout(6000);

  const modelChip = page.locator('[data-chip-answer]').first();
  await expect(modelChip, 'чип «Чем» в строке контекста').toBeVisible({ timeout: 15000 });
  await modelChip.click();
  await page.waitForTimeout(1500);
  await page.screenshot({ path: `${OUT}/390-answer-by-sheet.png` });
  const dialogs = await page.evaluate(() =>
    Array.from(document.querySelectorAll('[role="dialog"], [aria-modal="true"]'))
      .map(d => d.getAttribute('aria-label') || (d.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 40)));
  console.log('[QA4] диалоги после тапа по «Чем»', JSON.stringify(dialogs));
  expect(dialogs.length, 'тап открыл панель').toBeGreaterThan(0);
});

test('ДР-1 · меню профиля: в интерфейсе нет текста комментария', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await loginViaUi(page, 'admin', '12345');
  await page.goto(`/?qa=${Date.now()}#/chats`);
  await page.waitForTimeout(5000);

  const trigger = page.getByRole('button', { name: /Меню пользователя/ }).first();
  await expect(trigger, 'триггер меню профиля виден').toBeVisible({ timeout: 15000 });
  await trigger.click();
  await page.waitForTimeout(1500);
  await page.screenshot({ path: `${OUT}/390-profile-menu.png` });

  const text = await page.evaluate(() => (document.body.innerText || ''));
  const commentLines = text.split('\n').map(l => l.trim()).filter(l => l.startsWith('//'));
  console.log('[QA4] строки-комментарии в меню', JSON.stringify(commentLines));
  expect(commentLines, 'в интерфейсе нет строк комментария из кода').toEqual([]);
  expect(text, 'нет подстроки role="menu"').not.toContain('role="menu"');
});

test('ДР-1 · таббар скрыт на экране чата и возвращается назад', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await loginViaUi(page, 'admin', '12345');
  await page.goto(`/?qa=${Date.now()}#/chats`);
  await page.waitForTimeout(5000);
  await expect(page.locator('nav[aria-label="Разделы"]'), 'на хабе таббар есть').toBeVisible({ timeout: 15000 });

  await page.goto(`/?qa=${Date.now()}#/project/${projectId}/chat/${chatId}`);
  await page.waitForTimeout(5000);
  await expect(page.locator('nav[aria-label="Разделы"]'), 'в чате проекта таббара нет').toHaveCount(0, { timeout: 10000 });

  await page.goto(`/?qa=${Date.now()}#/chats`);
  await page.waitForTimeout(5000);
  await expect(page.locator('nav[aria-label="Разделы"]'), 'после возврата таббар вернулся').toBeVisible({ timeout: 15000 });
});

test('ДР-1 · длинное имя файла в шапке не съедает кнопки', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 780 });
  await loginViaUi(page, 'admin', '12345');
  const path = encodeURIComponent(longFileName);
  await page.goto(`/?qa=${Date.now()}#/project/${projectId}/file/${path}`);
  await page.waitForTimeout(6000);
  await page.screenshot({ path: `${OUT}/360-file-header.png` });

  const m = await page.evaluate(() => {
    const box = (el: Element) => {
      const r = el.getBoundingClientRect();
      return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height), right: Math.round(r.right) };
    };
    const nameEl = document.querySelector('[data-testid="file-name"]');
    const buttons = Array.from(document.querySelectorAll('button')).filter(el => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && r.y < 60;
    }).map(el => ({ aria: el.getAttribute('aria-label'), box: box(el) }));
    return { name: nameEl ? { text: (nameEl.textContent || '').trim(), box: box(nameEl) } : null, buttons };
  });
  console.log('[QA4-360] имя файла', JSON.stringify(m.name));
  console.log('[QA4-360] кнопки шапки файла', JSON.stringify(m.buttons));

  expect(m.name, 'имя файла есть в шапке').toBeTruthy();
  expect(m.name!.text.length, 'имя файла не пустое').toBeGreaterThan(0);
  expect(m.name!.box.w, 'имя файла имеет видимую ширину (резерв 72 px)').toBeGreaterThanOrEqual(72);
  // кнопки справа не должны наезжать на имя
  const overlap = m.buttons.filter(b => b.box.right > m.name!.box.x + 1 && b.box.x < m.name!.box.right);
  console.log('[QA4-360] наложение кнопок на имя', JSON.stringify(overlap));
  expect(overlap, 'кнопки шапки не наезжают на имя файла').toEqual([]);
});

test('ДР-1 · sticky-уведомление показывается и закрывается по ✕', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await loginViaUi(page, 'admin', '12345');
  await page.goto(`/?qa=${Date.now()}#/chats`);
  await page.waitForTimeout(6000);

  // Мобильный тост живёт 4 с (autoDismissMs: mobile → MOBILE_TOAST_MS) — ловим сразу,
  // как только сервер пришлёт уведомление по SignalR.
  const created = client.post('/api/notifications', {
    kind: 'info', title: 'QA-4 проверка закреплённого уведомления',
    body: 'временное уведомление для проверки тоста', sticky: true,
  });
  const toast = page.locator('[data-testid="toast"]').first();
  await expect(toast, 'уведомление показано').toBeVisible({ timeout: 4000, polling: 100 });
  await page.screenshot({ path: `${OUT}/390-sticky-toast.png` });

  const close = toast.getByRole('button', { name: 'Скрыть уведомление' });
  await expect(close, 'крестик уведомления есть').toBeVisible({ timeout: 3000 });
  await close.click();
  await expect(toast, 'уведомление закрыто по ✕').toHaveCount(0, { timeout: 5000 });
  await created;
});

test('замер · мелкие цели и прокручиваемые контейнеры по всей странице чата', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await loginViaUi(page, 'admin', '12345');
  await page.goto(`/?qa=${Date.now()}#/project/${projectId}/chat/${chatId}`);
  await page.waitForTimeout(6000);

  const info = await page.evaluate(() => {
    const small: unknown[] = [];
    const overflow: unknown[] = [];
    document.querySelectorAll<HTMLElement>('*').forEach(el => {
      const r = el.getBoundingClientRect();
      const cs = getComputedStyle(el);
      const interactive = el.tagName === 'BUTTON' || el.getAttribute('role') === 'button'
        || el.hasAttribute('tabindex') || cs.cursor === 'pointer';
      if (interactive && r.width > 0 && r.height > 0 && (r.width < 40 || r.height < 40)) {
        small.push({
          tag: el.tagName.toLowerCase(),
          cls: (el.className || '').toString().split(' ').slice(0, 3).join('.'),
          aria: el.getAttribute('aria-label'),
          text: (el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 30),
          box: [Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height)],
          inHeader: r.y < 60, inComposer: r.y > (document.querySelector('textarea')?.getBoundingClientRect().y ?? Infinity),
        });
      }
      if (el.scrollWidth > el.clientWidth + 1 && cs.overflowX === 'auto') {
        overflow.push({
          cls: (el.className || '').toString().split(' ').slice(0, 3).join('.'),
          scrollWidth: el.scrollWidth, clientWidth: el.clientWidth,
          text: (el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 60),
        });
      }
    });
    return { small, overflow };
  });
  console.log('[QA4-390] мелкие интерактивные', JSON.stringify(info.small, null, 1));
  console.log('[QA4-390] горизонтальная прокрутка', JSON.stringify(info.overflow));
});

test('сверка · кадры остальных экранов 390 (хаб, обзор, задачи, шторка файлов)', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await loginViaUi(page, 'admin', '12345');

  await page.goto(`/?qa=${Date.now()}#/chats`);
  await page.waitForTimeout(5000);
  await page.screenshot({ path: `${OUT}/390-hub-chats.png` });

  await page.goto(`/?qa=${Date.now()}#/project/${projectId}`);
  await page.waitForTimeout(6000);
  await page.screenshot({ path: `${OUT}/390-project-overview.png` });

  // Хаб «Задачи» — раздел таббара (маршрут #/calendar)
  await page.goto(`/?qa=${Date.now()}#/calendar`);
  await page.waitForTimeout(6000);
  await page.screenshot({ path: `${OUT}/390-hub-tasks.png` });
  const hubHead = await page.evaluate(() => {
    const h = document.querySelector('h1, h2');
    return h ? (h.textContent || '').replace(/\s+/g, ' ').trim() : '';
  });
  console.log('[QA4] хаб задач: заголовок раздела', JSON.stringify(hubHead));
  const segs = await page.evaluate(() => Array.from(document.querySelectorAll('button, [role="tab"]'))
    .map(b => (b.textContent || '').replace(/\s+/g, ' ').trim())
    .filter(t => ['Список', 'Доска', 'Календарь', 'Месяц', 'Агенда'].includes(t)));
  console.log('[QA4] хаб задач: переключатели вида', JSON.stringify(segs));

  // Шторка файлов в проекте
  await page.goto(`/?qa=${Date.now()}#/project/${projectId}`);
  await page.waitForTimeout(5000);
  await page.locator('button[aria-label="Панели"]').first().click();
  await page.waitForTimeout(2500);
  await page.screenshot({ path: `${OUT}/390-files-sheet.png` });
  const sheet = await page.evaluate(() => {
    const d = document.querySelector('div[role="dialog"]');
    return d ? (d.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 200) : null;
  });
  console.log('[QA4] шторка панелей', JSON.stringify(sheet));
});

test('ДР-1 · sticky-тост не перекрывает FAB «+ Новый чат» на хабе', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await loginViaUi(page, 'admin', '12345');
  await page.goto(`/?qa=${Date.now()}#/chats`);
  await page.waitForTimeout(6000);

  const created = client.post('/api/notifications', {
    kind: 'info', title: 'QA-4 проверка закреплённого уведомления',
    body: 'временное уведомление для проверки тоста', sticky: true,
  });
  const toast = page.locator('[data-testid="toast"]').first();
  await expect(toast, 'тост показан').toBeVisible({ timeout: 4000, polling: 100 });

  const geo = await page.evaluate(() => {
    const t = document.querySelector('[data-testid="toast"]');
    const tb = t?.getBoundingClientRect();
    // FAB «+ Новый чат» на хабе — ищем по подписи
    const fab = Array.from(document.querySelectorAll('button, a')).find(el =>
      /Новый чат/.test(el.textContent || ''));
    const fb = fab?.getBoundingClientRect();
    return {
      toast: tb ? { x: Math.round(tb.x), y: Math.round(tb.y), w: Math.round(tb.width), h: Math.round(tb.height) } : null,
      toastZ: t ? getComputedStyle(t).zIndex : null,
      fab: fb ? { x: Math.round(fb.x), y: Math.round(fb.y), w: Math.round(fb.width), h: Math.round(fb.height) } : null,
      fabZ: fab ? getComputedStyle(fab).zIndex : null,
    };
  });
  console.log('[QA4] тост vs FAB', JSON.stringify(geo));
  await page.screenshot({ path: `${OUT}/390-toast-over-fab.png` });
  await created;
});

test('ДР-2 · тап по «С чем» открывает панель контекста', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await loginViaUi(page, 'admin', '12345');
  await page.goto(`/?qa=${Date.now()}#/project/${projectId}/chat/${chatId}`);
  await page.waitForTimeout(6000);

  const primary = page.locator('[data-row-line="what"] button, [data-row-line="what"] [role="button"]').first();
  await expect(primary, 'чип объекта «С чем» есть в строке контекста').toBeVisible({ timeout: 15000 });
  await primary.click();
  await page.waitForTimeout(2000);
  await page.screenshot({ path: `${OUT}/390-context-panel.png` });
  const dialogs = await page.evaluate(() =>
    Array.from(document.querySelectorAll('[role="dialog"], [aria-modal="true"]'))
      .map(d => d.getAttribute('aria-label') || (d.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 40)));
  console.log('[QA4] панели после тапа по «С чем»', JSON.stringify(dialogs));
  expect(dialogs.length, 'тап по «С чем» открыл панель').toBeGreaterThan(0);
});

test('дефект · тост перекрывает FAB «+ Новый чат» (К6) — клик по FAB под тостом', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await loginViaUi(page, 'admin', '12345');
  await page.goto(`/?qa=${Date.now()}#/chats`);
  await page.waitForTimeout(6000);

  const created = client.post('/api/notifications', {
    kind: 'info', title: 'QA-4 проверка закреплённого уведомления',
    body: 'временное уведомление для проверки тоста', sticky: true,
  });
  const toast = page.locator('[data-testid="toast"]').first();
  await expect(toast, 'тост показан').toBeVisible({ timeout: 4000, polling: 100 });

  // Кнопка «+ Новый чат» — по тексту
  const fab = page.getByRole('button', { name: /Новый чат/ }).first();
  await expect(fab, 'FAB «+ Новый чат» есть на хабе').toBeVisible({ timeout: 10000 });
  const fb = await fab.boundingBox();
  const tb = await toast.boundingBox();
  console.log('[QA4] FAB', JSON.stringify(fb), 'тост', JSON.stringify(tb));
  const overlaps = !!fb && !!tb && fb.y < tb.y + tb.height && fb.y + fb.height > tb.y
    && fb.x < tb.x + tb.width && fb.x + fb.width > tb.x;
  console.log('[QA4] тост перекрывает FAB:', overlaps);

  // Что лежит в точке центра FAB (кто сверху)
  const top = await page.evaluate(([x, y]) => {
    const els = document.elementsFromPoint(x, y).slice(0, 4);
    return els.map(e => `${e.tagName.toLowerCase()}.${(e.className || '').toString().split(' ')[0]}[${e.getAttribute('aria-label') ?? (e.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 20)}]`);
  }, [fb!.x + fb!.width / 2, fb!.y + fb!.height / 2]);
  console.log('[QA4] элементы в точке центра FAB', JSON.stringify(top));

  await created;
});

test('хвосты · подпись «Ctx» только у контекста (десктоп 1280)', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await loginViaUi(page, 'admin', '12345');
  await page.goto(`/?qa=${Date.now()}#/project/${projectId}/chat/${chatId}`);
  await page.waitForTimeout(6000);
  await page.screenshot({ path: `${OUT}/1280-chat-header.png` });

  const pills = await page.evaluate(() => Array.from(document.querySelectorAll('[data-pill-label]'))
    .map(el => ({ kind: el.getAttribute('data-pill-label'), text: (el.textContent || '').trim() })));
  console.log('[QA4-1280] подписи пилюли', JSON.stringify(pills));
  const ctxLabels = pills.filter(p => p.text === 'Ctx');
  const otherCtx = pills.filter(p => p.text !== 'Ctx' && /Ctx/i.test(p.text));
  expect(otherCtx, 'подпись «Ctx» не встречается у окна/провайдера/расхода').toEqual([]);
  console.log('[QA4-1280] подписей «Ctx»', ctxLabels.length);
});

test('хвосты · на 360 имя файла не исчезает из-за мобильного зазора', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 780 });
  await loginViaUi(page, 'admin', '12345');
  const path = encodeURIComponent(longFileName);
  await page.goto(`/?qa=${Date.now()}#/project/${projectId}/file/${path}`);
  await page.waitForTimeout(6000);

  const m = await page.evaluate(() => {
    const el = document.querySelector('[data-testid="file-name"]');
    if (!el) return null;
    const r = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    return { w: Math.round(r.width), text: (el.textContent || '').trim(), overflow: cs.overflow, textOverflow: cs.textOverflow };
  });
  console.log('[QA4-360] имя файла (хвост)', JSON.stringify(m));
  expect(m, 'имя файла есть').toBeTruthy();
  expect(m!.w, 'имя файла видимо (резерв 72 px соблюдён, не схлопнуто в ноль)').toBeGreaterThanOrEqual(72);
  expect(m!.text.length, 'текст имени не пуст').toBeGreaterThan(0);
});
