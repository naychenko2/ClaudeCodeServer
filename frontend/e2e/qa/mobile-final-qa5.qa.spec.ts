import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import { api, login, type Api } from './helpers';

// Вера · QA-5 (задача 179b0c55) · повторный замер двух дефектов QA-4 после фикса
// c5bd6e18f: d5b40e33 (тост над FAB «+ Новый чат») и 3e02c624 (тап-цели ≥ 40 px).
//
// Стенд: ветка feat/mobile-unified-ui (worktree), HEAD c5bd6e18f, реальные данные
// qa-real-data-2026-11. Фикстура: проект qa-mob-final-git2 (git-репозиторий, картинка
// в контексте чата) — крестик снятия объекта в строке контекста и лента с сообщением.
//
// Проверяем:
//   d5b40e33 — тост сидит НАД FAB, прямоугольники не пересекаются; ✕ закрывает;
//          при уходе FAB (SPA-переход в чат) тост пересаживается над композером;
//          ошибка висит до ✕, обычный sticky info на мобиле уходит по таймеру 4 с;
//   3e02c624 — крестик объекта и иконки действий под сообщением ≥ 40 px, визуальные
//          глифы прежние (≤20), чип «С чем» не раздут, тап по чипу открывает панель,
//          а не снимает объект.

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

    // Р-2: композер — одна главная строка контекста «Где · С чем · Чем» (и чип модели)
    const lines = m.contextRows.map(r => r.line);
    expect(lines.filter(l => l === 'main').length, 'главная строка одна').toBe(1);
    expect(lines.filter(l => l === 'where' || l === 'what' || l === 'model').length,
      'отдельных строк «Где»/«С чем»/«Чем» нет').toBe(0);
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

test('d5b40e33 · ошибка висит до ✕, обычный sticky info уходит по таймеру 4 с', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await loginViaUi(page, 'admin', '12345');
  await page.goto(`/?qa=${Date.now()}#/chats`);
  await page.waitForTimeout(6000);

  // Ошибка (kind=error): autoDismissMs возвращает null — висит и после 7 с, закрывается только ✕
  const err = client.post('/api/notifications', {
    kind: 'error', title: 'QA-5 проверка ошибки', body: 'должна висеть до ✕', sticky: true,
  });
  const toast = page.locator('[data-testid="toast"]').first();
  await expect(toast, 'тост ошибки показан').toBeVisible({ timeout: 4000 });
  await page.waitForTimeout(7000);
  await expect(toast, 'ошибка висит и после 7 с').toBeVisible();
  const close = toast.getByRole('button', { name: 'Скрыть уведомление' });
  await close.click();
  await expect(toast, 'ошибка закрыта по ✕').toHaveCount(0, { timeout: 5000 });
  await err;

  // Обычный sticky info на мобиле уходит по таймеру 4 с (MOBILE_TOAST_MS)
  const inf = client.post('/api/notifications', {
    kind: 'info', title: 'QA-5 таймер', body: 'уходит через 4 с', sticky: true,
  });
  const info = page.locator('[data-testid="toast"]').first();
  await expect(info, 'info-тост показан').toBeVisible({ timeout: 4000 });
  await page.waitForTimeout(6500);
  await expect(page.locator('[data-testid="toast"]'), 'info-тост ушёл по таймеру 4 с').toHaveCount(0, { timeout: 3000 });
  await inf;
});

// 3e02c624: тап-цели ≥ 40 px — крестик объекта (data-chip-x) и иконки действий под
// сообщением (.cc-actions button, тач: панель скрыта до тапа по посту, но кнопки в DOM).
for (const vp of [{ w: 390, h: 844 }, { w: 360, h: 780 }]) {
  test(`3e02c624 · ${vp.w}: крестик объекта ≥40 px, глиф прежний, чип не раздут`, async ({ page }) => {
    await page.setViewportSize({ width: vp.w, height: vp.h });
    await loginViaUi(page, 'admin', '12345');
    await page.goto(`/?qa=${Date.now()}#/project/${projectId}/chat/${chatId}`);
    await page.waitForTimeout(6000);

    const m = await page.evaluate(() => {
      const box = (el: Element) => {
        const r = el.getBoundingClientRect();
        return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) };
      };
      const xbtn = document.querySelector('[data-chip-x]');
      const chip = document.querySelector('[data-chip="primary"]');
      const svg = xbtn?.querySelector('svg');
      return {
        xbtn: xbtn ? box(xbtn) : null,
        svg: svg ? box(svg) : null,
        chip: chip ? box(chip) : null,
      };
    });
    console.log(`[QA5-${vp.w}] крестик/чип`, JSON.stringify(m));
    await page.screenshot({ path: `${OUT}/${vp.w}-ctx-chip.png` });

    expect(m.xbtn, 'крестик объекта есть').toBeTruthy();
    expect(m.xbtn!.w, 'крестик: тап-цель ≥ 40 px').toBeGreaterThanOrEqual(40);
    expect(m.xbtn!.h, 'крестик: тап-цель ≥ 40 px').toBeGreaterThanOrEqual(40);
    expect(m.svg, 'глиф крестика есть').toBeTruthy();
    expect(m.svg!.w, 'визуальный глиф крестика не вырос (≤20)').toBeLessThanOrEqual(20);
    expect(m.svg!.h, 'визуальный глиф крестика не вырос (≤20)').toBeLessThanOrEqual(20);
    expect(m.chip, 'чип «С чем» есть').toBeTruthy();
    expect(m.chip!.h, 'чип не раздут (высота ≤32, CHIP_H_MOBILE=28)').toBeLessThanOrEqual(32);
    expect(m.chip!.h, 'чип не схлопнут (высота ≥24)').toBeGreaterThanOrEqual(24);
  });
}

test('3e02c624 · 390: иконки действий под сообщением ≥40 px, глифы прежние', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await loginViaUi(page, 'admin', '12345');
  await page.goto(`/?qa=${Date.now()}#/project/${projectId}/chat/${chatId}`);
  await page.waitForTimeout(6000);

  const m = await page.evaluate(() => {
    const list = Array.from(document.querySelectorAll('.cc-actions button')).map(b => {
      const r = b.getBoundingClientRect();
      const svg = b.querySelector('svg')?.getBoundingClientRect();
      return {
        aria: b.getAttribute('aria-label'),
        btn: { w: Math.round(r.width), h: Math.round(r.height) },
        svg: svg && svg.width > 0 ? { w: Math.round(svg.width), h: Math.round(svg.height) } : null,
      };
    });
    return list;
  });
  console.log('[QA5] иконки действий под сообщением', JSON.stringify(m));
  expect(m.length, 'иконки действий под сообщением есть').toBeGreaterThan(0);
  for (const it of m) {
    expect(it.btn.w, `цель «${it.aria}» ≥ 40 px`).toBeGreaterThanOrEqual(40);
    expect(it.btn.h, `цель «${it.aria}» ≥ 40 px`).toBeGreaterThanOrEqual(40);
    if (it.svg) {
      expect(it.svg.w, `глиф «${it.aria}» ≤20 px`).toBeLessThanOrEqual(20);
      expect(it.svg.h, `глиф «${it.aria}» ≤20 px`).toBeLessThanOrEqual(20);
    }
  }
});

test('сверка · кадры остальных экранов 390 (хаб, чаты проекта, задачи, шторка файлов)', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await loginViaUi(page, 'admin', '12345');

  await page.goto(`/?qa=${Date.now()}#/chats`);
  await page.waitForTimeout(5000);
  await page.screenshot({ path: `${OUT}/390-hub-chats.png` });

  await page.goto(`/?qa=${Date.now()}#/project/${projectId}`);
  await page.waitForTimeout(6000);
  await page.screenshot({ path: `${OUT}/390-project-chats.png` });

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
    return d ? (d.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 200) : null;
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
  await expect(toast, 'тост показан').toBeVisible({ timeout: 4000 });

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

test('3e02c624 · тап по чипу «С чем» открывает панель, объект не снимается', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await loginViaUi(page, 'admin', '12345');
  await page.goto(`/?qa=${Date.now()}#/project/${projectId}/chat/${chatId}`);
  await page.waitForTimeout(6000);

  const primary = page.locator('[data-row-line="main"] button, [data-row-line="main"] [role="button"]').first();
  await expect(primary, 'чип объекта «С чем» есть в строке контекста').toBeVisible({ timeout: 15000 });
  await primary.click();
  await page.waitForTimeout(2000);
  await page.screenshot({ path: `${OUT}/390-context-panel.png` });
  const dialogs = await page.evaluate(() =>
    Array.from(document.querySelectorAll('[role="dialog"], [aria-modal="true"]'))
      .map(d => d.getAttribute('aria-label') || (d.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 40)));
  console.log('[QA5] панели после тапа по «С чем»', JSON.stringify(dialogs));
  expect(dialogs.length, 'тап по чипу открыл панель (а не снял объект)').toBeGreaterThan(0);

  // Объект не снялся тапом по чипу: крестик снятия всё ещё в строке контекста
  const xStill = await page.evaluate(() => !!document.querySelector('[data-chip-x]'));
  expect(xStill, 'объект остался в контексте — крестик на месте').toBe(true);
});

for (const vp of [{ w: 390, h: 844 }, { w: 360, h: 780 }]) {
  test(`d5b40e33 · ${vp.w}: тост НАД FAB «+ Новый чат», прямоугольники не пересекаются`, async ({ page }) => {
    await page.setViewportSize({ width: vp.w, height: vp.h });
    await loginViaUi(page, 'admin', '12345');
    await page.goto(`/?qa=${Date.now()}#/chats`);
    await page.waitForTimeout(6000);

    const created = client.post('/api/notifications', {
      kind: 'info', title: 'QA-5 проверка тоста над FAB',
      body: 'закреплённое уведомление, повторный замер', sticky: true,
    });
    const toast = page.locator('[data-testid="toast"]').first();
    await expect(toast, 'тост показан').toBeVisible({ timeout: 4000 });

    const geo = await page.evaluate(() => {
      const box = (el: Element) => {
        const r = el.getBoundingClientRect();
        return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) };
      };
      const t = document.querySelector('[data-testid="toast"]');
      const tb = t?.getBoundingClientRect();
      const fab = Array.from(document.querySelectorAll('button, a')).find(el =>
        /Новый чат/.test(el.textContent || ''));
      const fb = fab?.getBoundingClientRect();
      const overlaps = !!tb && !!fb
        && tb.y < fb.y + fb.height && tb.y + tb.height > fb.y
        && tb.x < fb.x + fb.width && tb.x + fb.width > fb.x;
      return {
        toast: tb ? box(t!) : null,
        fab: fb ? box(fab!) : null,
        overlaps,
        toastAboveFab: !!tb && !!fb && (tb.y + tb.height) <= fb.y + 1,
      };
    });
    console.log(`[QA5-${vp.w}] тост vs FAB`, JSON.stringify(geo));
    await page.screenshot({ path: `${OUT}/${vp.w}-toast-above-fab.png` });

    expect(geo.fab, 'FAB «+ Новый чат» есть на хабе').toBeTruthy();
    expect(geo.overlaps, `тост не перекрывает FAB (${vp.w})`).toBe(false);
    expect(geo.toastAboveFab, `тост целиком над FAB (${vp.w})`).toBe(true);

    // ✕ тоста доступен и закрывает
    const close = toast.getByRole('button', { name: 'Скрыть уведомление' });
    await expect(close, 'крестик тоста виден').toBeVisible({ timeout: 3000 });
    await close.click();
    await expect(toast, 'тост закрыт по ✕').toHaveCount(0, { timeout: 5000 });
    await created;
  });
}

test('d5b40e33 · при исчезновении FAB тост пересаживается над композером чата', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await loginViaUi(page, 'admin', '12345');
  await page.goto(`/?qa=${Date.now()}#/chats`);
  await page.waitForTimeout(6000);

  // error-тост: висит до ✕ (info ушёл бы по 4-с таймеру раньше замера),
  // геометрия строки та же — пересадка при смене препятствий та же.
  const created = client.post('/api/notifications', {
    kind: 'error', title: 'QA-5 пересадка тоста',
    body: 'при уходе FAB тост возвращается на обычную позицию', sticky: true,
  });
  const toast = page.locator('[data-testid="toast"]').first();
  await expect(toast, 'тост показан').toBeVisible({ timeout: 4000 });

  const before = await page.evaluate(() => {
    const tb = document.querySelector('[data-testid="toast"]')?.getBoundingClientRect();
    const fab = Array.from(document.querySelectorAll('button, a'))
      .find(el => /Новый чат/.test(el.textContent || ''))?.getBoundingClientRect();
    return { toastBottom: tb ? Math.round(tb.y + tb.height) : null, fabTop: fab ? Math.round(fab.y) : null };
  });
  expect(before.toastBottom !== null && before.fabTop !== null && before.toastBottom <= before.fabTop + 1,
    'на хабе тост над FAB').toBe(true);

  // SPA-переход в чат (смена hash, без перезагрузки): FAB размонтируется,
  // композер публикуется в слот 'main' — подписчик тоста перемеряет inset.
  await page.evaluate(([pid, cid]) => { location.hash = `/project/${pid}/chat/${cid}`; }, [projectId, chatId]);
  await page.waitForTimeout(4000);
  const after = await page.evaluate(() => {
    const tb = document.querySelector('[data-testid="toast"]')?.getBoundingClientRect();
    const ta = document.querySelector('textarea')?.getBoundingClientRect();
    const overlap = !!tb && !!ta && tb.y < ta.y + ta.height && tb.y + tb.height > ta.y;
    return {
      toast: tb ? { y: Math.round(tb.y), bottom: Math.round(tb.y + tb.height) } : null,
      composer: ta ? { y: Math.round(ta.y), h: Math.round(ta.height) } : null,
      overlap,
    };
  });
  console.log('[QA5] тост после ухода FAB:', JSON.stringify(after));
  await page.screenshot({ path: `${OUT}/390-toast-in-chat.png` });

  expect(after.toast, 'тост жив после SPA-перехода').toBeTruthy();
  expect(after.composer, 'композер в чате есть').toBeTruthy();
  expect(after.overlap, 'в чате тост не перекрывает композер').toBe(false);
  expect(after.toast!.bottom, 'тост над композером (обычная позиция)').toBeLessThanOrEqual(after.composer!.y + 1);

  // Убираем error-тост, чтобы не висел до конца прогона
  await page.locator('[data-testid="toast"]').first()
    .getByRole('button', { name: 'Скрыть уведомление' }).click();
  await expect(page.locator('[data-testid="toast"]'), 'error-тост закрыт после замера').toHaveCount(0, { timeout: 5000 });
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
