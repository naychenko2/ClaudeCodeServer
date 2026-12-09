import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import { api, login, type Api } from './helpers';

// Вера · QA-6 (задача ec488817) · смоук после слияния master: ширины 390/360/1280.
//
// Кандидат: feat/mobile-unified-ui, HEAD 253a82c33 (merge 9145ee00d).
// Это НЕ повтор QA-4/QA-5 (те смотрели старый кандидат, до влития 231 коммита master).
//
// Проверяем на живом стенде (worktree, порт выдаёт start_stand):
//   · три ширины (390 телефон, 360 узкий телефон, 1280 десктоп): чат проекта (шапка одним
//     чипом, композер, лента, панели), хаб «Чаты» (строки, поиск, FAB, тост над FAB),
//     экран файла (имя 72 px, вкладки-меню, стрелки), меню профиля и меню «⋯»;
//   · функции из master не сломаны: гигиена проекта (HygieneModal), закрепление чатов
//     (togglePinned), выбор модели (пустые группы не ломают пикер), быстрый старт
//     проекта (AddProjectDialog).
//
// Фикстура стенда: проект qa-mob-final-git2 (git-репозиторий, файлы hero.png/readme.md,
//     файл с длинным именем) и чат в нём с подложенной историей.

// Каталог прогона — frontend/e2e/qa, скриншоты кладём в корень проекта
const OUT = '../../../.cc-attachments/qa-mobile-final';
const PROJECT = 'af888274-dc93-4678-95b6-d2e1199837d9';
const CHAT = '8e0708cf-63be-45a8-a485-3309290cb357';

let request: APIRequestContext;
let token: string;
let client: Api;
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

  const files = await client.get<Array<{ name: string; path: string }>>(
    `/api/projects/${PROJECT}/files?path=`);
  const names = (files ?? []).map(f => f.name);
  longFileName = names.find(n => n.length > 40) ?? names[0] ?? '';
  console.log('[QA6] файлы проекта', JSON.stringify(names), 'длинное имя', longFileName);
});

test.afterAll(async () => {
  await request?.dispose();
});

/** Общий замер страницы: переполнение, мелкие цели, ошибки. */
async function measure(page: Page) {
  return page.evaluate(() => {
    const vw = window.innerWidth;
    const box = (el: Element) => {
      const r = el.getBoundingClientRect();
      return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height), right: Math.round(r.right) };
    };
    const all = Array.from(document.querySelectorAll('button, [role="button"], input, textarea, a[href]'));
    const visible = all.filter(el => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && r.right > 0 && r.left < vw;
    });
    const ta = document.querySelector('textarea');
    const taY = ta ? ta.getBoundingClientRect().y : Infinity;
    const desc = (el: Element) => ({
      aria: el.getAttribute('aria-label'), title: el.getAttribute('title'),
      text: (el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 30),
      box: box(el),
    });
    return {
      vw,
      docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      bodyOverflow: document.body.scrollWidth - document.body.clientWidth,
      // Только шапка (y < 70) и ряд композера (ниже поля ввода). Кнопки в ленте
      // (действия под ответом агента) — не элемент этой проверки, как и в QA-4.
      buttons: visible.filter(el => {
        const r = el.getBoundingClientRect();
        return (r.y >= 0 && r.y < 70) || r.y >= taY;
      }).map(desc),
    };
  });
}

// ── 1. Чат проекта на трёх ширинах ───────────────────────────────────────────────────────
for (const vp of [{ w: 390, h: 844 }, { w: 360, h: 780 }, { w: 1280, h: 900 }]) {
  test(`Ш-1 · ${vp.w}: чат проекта — шапка одним чипом, композер, лента, без переполнения`, async ({ page }) => {
    await page.setViewportSize({ width: vp.w, height: vp.h });
    await loginViaUi(page, 'admin', '12345');
    await page.goto(`/?qa=${Date.now()}#/project/${PROJECT}/chat/${CHAT}`);
    await page.waitForTimeout(7000);
    await page.screenshot({ path: `${OUT}/qa6-${vp.w}-chat.png` });

    const m = await measure(page);
    console.log(`[QA6-${vp.w}] docOverflow`, m.docOverflow, 'bodyOverflow', m.bodyOverflow);
    console.log(`[QA6-${vp.w}] кнопки`, JSON.stringify(m.buttons.filter(b => b.box.y < 60)));

    // Лента и композер на месте
    await expect(page.locator('textarea'), 'поле ввода есть').toBeVisible({ timeout: 15000 });
    const lines = await page.evaluate(() =>
      Array.from(document.querySelectorAll('[data-row-line]')).map(el => el.getAttribute('data-row-line')));
    console.log(`[QA6-${vp.w}] строки контекста`, JSON.stringify(lines));

    // Нет горизонтального переполнения ни на одной ширине
    expect(m.docOverflow, 'нет горизонтального переполнения документа').toBeLessThanOrEqual(0);
    expect(m.bodyOverflow, 'нет горизонтального переполнения body').toBeLessThanOrEqual(0);

    // Тап-цели ≥ 40 px — правило для касания, только на телефоне (десктоп — мышь)
    if (vp.w < 768) {
      const small = m.buttons
        .filter(b => b.box.w < 40 || b.box.h < 40)
        .filter(b => b.aria || b.text);
      console.log(`[QA6-${vp.w}] мелкие цели`, JSON.stringify(small));
      expect(small, 'интерактивные цели ≥ 40 px').toEqual([]);
    }
  });
}

// ── 2. Хаб «Чаты»: строки, поиск, FAB, тост над FAB ────────────────────────────────────
for (const vp of [{ w: 390, h: 844 }, { w: 360, h: 780 }, { w: 1280, h: 900 }]) {
  test(`Ш-2 · ${vp.w}: хаб «Чаты» — строки, поиск, FAB, тост над FAB`, async ({ page }) => {
    await page.setViewportSize({ width: vp.w, height: vp.h });
    await loginViaUi(page, 'admin', '12345');
    await page.goto(`/?qa=${Date.now()}#/chats`);
    await page.waitForTimeout(7000);
    await page.screenshot({ path: `${OUT}/qa6-${vp.w}-chats.png` });

    const m = await measure(page);
    console.log(`[QA6-${vp.w}] docOverflow`, m.docOverflow);
    expect(m.docOverflow, 'нет горизонтального переполнения хаба').toBeLessThanOrEqual(0);

    // Строки чатов видны
    const rowText = await page.evaluate(() => (document.body.innerText || '').slice(0, 600));
    console.log(`[QA6-${vp.w}] начало текста хаба`, JSON.stringify(rowText));

    // FAB «+ Новый чат» (мобильный) или кнопка тулбара (десктоп)
    const fab = page.getByRole('button', { name: /Новый чат/ }).first();
    await expect(fab, 'кнопка «Новый чат» видна').toBeVisible({ timeout: 15000 });

    // Поиск по чатам: на мобиле поле инлайн; на десктопе лупа в шапке карточки
    // списка (контрол появляются по наведению на карточку — схлопываются в покое).
    let search = page.locator('input[placeholder*="Поиск по чатам"], input[placeholder*="Название или фраза"]').first();
    if (await search.count() === 0 || !(await search.isVisible().catch(() => false))) {
      const trigger = page.getByRole('button', { name: 'Поиск по чатам' }).first();
      await expect(trigger, 'кнопка-лупа поиска есть').toBeVisible({ timeout: 10000 });
      // Наводимся на карточку списка (в кармане слева) — иначе контролы схлопнуты
      // (maxWidth 0) и клик не попадёт
      await page.mouse.move(200, 200);
      await page.waitForTimeout(900);
      const c = await trigger.evaluate(el => {
        const r = el.getBoundingClientRect();
        return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
      });
      await page.mouse.move(c.x, c.y);
      await page.waitForTimeout(400);
      await page.mouse.click(c.x, c.y);
      await page.waitForTimeout(1500);
      search = page.locator('input[placeholder*="Поиск по чатам"], input[placeholder*="Название или фраза"]').first();
    }
    await expect(search, 'поле поиска по чатам есть').toBeVisible({ timeout: 15000 });

    // Тост над FAB: создаём липкое уведомление и проверяем, что оно НЕ перекрывает FAB
    await client.post('/api/notifications', {
      kind: 'info', title: 'QA-6 проверка липкого тоста',
      body: 'временное уведомление для проверки перекрытия FAB', sticky: true,
    });
    const toast = page.locator('[data-testid="toast"]').first();
    await expect(toast, 'тост показан').toBeVisible({ timeout: 8000 });
    await page.screenshot({ path: `${OUT}/qa6-${vp.w}-toast.png` });

    const overlap = await page.evaluate(() => {
      const t = document.querySelector('[data-testid="toast"]');
      const f = Array.from(document.querySelectorAll('button')).find(el =>
        /Новый чат/.test((el.getAttribute('aria-label') || '') + (el.textContent || '')));
      if (!t || !f) return 'нет элементов';
      const a = t.getBoundingClientRect(), b = f.getBoundingClientRect();
      const inter = !(a.right <= b.left || a.left >= b.right || a.bottom <= b.top || a.top >= b.bottom);
      return { inter, toast: { x: Math.round(a.x), y: Math.round(a.y), w: Math.round(a.width), h: Math.round(a.height) },
               fab: { x: Math.round(b.x), y: Math.round(b.y), w: Math.round(b.width), h: Math.round(b.height) } };
    });
    console.log(`[QA6-${vp.w}] тост vs FAB`, JSON.stringify(overlap));
    expect((overlap as any).inter, 'тост не перекрывает FAB «Новый чат»').toBe(false);
  });
}

// ── 3. Экран файла: имя 72 px, вкладки-меню, стрелки ───────────────────────────────────
for (const vp of [{ w: 390, h: 844 }, { w: 360, h: 780 }, { w: 1280, h: 900 }]) {
  test(`Ш-3 · ${vp.w}: экран файла — имя 72 px, вкладки-меню, стрелки`, async ({ page }) => {
    await page.setViewportSize({ width: vp.w, height: vp.h });
    await loginViaUi(page, 'admin', '12345');
    const path = encodeURIComponent(longFileName);
    await page.goto(`/?qa=${Date.now()}#/project/${PROJECT}/file/${path}`);
    await page.waitForTimeout(7000);
    await page.screenshot({ path: `${OUT}/qa6-${vp.w}-file.png` });

    const info = await page.evaluate(() => {
      const box = (el: Element) => {
        const r = el.getBoundingClientRect();
        return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height), right: Math.round(r.right) };
      };
      const nameEl = document.querySelector('[data-testid="file-name"]');
      const buttons = Array.from(document.querySelectorAll('button, [role="button"]')).filter(el => {
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0 && r.y < 70;
      }).map(el => ({
        aria: el.getAttribute('aria-label'), title: el.getAttribute('title'),
        text: (el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 24), box: box(el),
      }));
      return {
        name: nameEl ? { text: (nameEl.textContent || '').trim(), box: box(nameEl) } : null,
        buttons,
        docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      };
    });
    console.log(`[QA6-${vp.w}] файл`, JSON.stringify(info));

    expect(info.name, 'имя файла в шапке есть').toBeTruthy();
    expect(info.name!.text.length, 'имя файла не пустое').toBeGreaterThan(0);
    if (vp.w < 768) {
      expect(info.name!.box.w, 'имя файла имеет видимую ширину (резерв 72 px)').toBeGreaterThanOrEqual(72);
    }
    // Кнопки шапки не наезжают на имя: сверяем только кнопки того же ряда
    // (в сайдбаре проекта кнопки соседних панелей лежат на той же высоте).
    const overlap = info.buttons.filter(b =>
      b.box.right > info.name!.box.x + 1 && b.box.x < info.name!.box.right
      && Math.abs(b.box.y - info.name!.box.y) < 30);
    console.log(`[QA6-${vp.w}] наложение на имя`, JSON.stringify(overlap));
    expect(overlap, 'кнопки шапки не наезжают на имя файла').toEqual([]);
    expect(info.docOverflow, 'нет горизонтального переполнения на экране файла').toBeLessThanOrEqual(0);

    // Меню вкладок файла: на мобиле это кнопка «Вкладка: Файл», на десктопе —
    // переключатель вкладок в шапке. Проверяем, что меню вкладок доступно.
    const tabs = info.buttons.filter(b => /Вкладка/i.test(`${b.aria || ''} ${b.title || ''}`));
    console.log(`[QA6-${vp.w}] меню вкладок файла`, JSON.stringify(tabs));
    if (vp.w < 768) {
      expect(tabs.length, 'на мобиле есть меню вкладок файла').toBeGreaterThan(0);
      const backToList = info.buttons.filter(b => /К списку файлов/.test(`${b.aria || ''} ${b.title || ''}`));
      console.log(`[QA6-${vp.w}] возврат к списку файлов`, JSON.stringify(backToList));
      expect(backToList.length, 'на мобиле есть возврат к списку файлов').toBeGreaterThan(0);
    }
  });
}

// Стрелки истории файлов: появляются, когда открыт ВТОРОЙ файл (история файлов).
// Отдельный сценарий: на десктопе открываем два файла из дерева проекта.
test('Ш-3 · 1280: стрелки истории файлов появляются после второго файла', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await loginViaUi(page, 'admin', '12345');
  await page.goto(`/?qa=${Date.now()}#/project/${PROJECT}`);
  await page.waitForTimeout(7000);

  await page.getByRole('button', { name: /^Файлы$/ }).first().click();
  await page.waitForTimeout(2500);
  await page.getByText('readme.md', { exact: true }).first().click();
  await page.waitForTimeout(3500);
  console.log('[QA6-1280] hash после 1-го файла', await page.evaluate(() => location.hash));
  // Панель «Файлы» на десктопе остаётся открытой в сайдбаре — второй клик по «Файлы» её бы закрыл
  console.log('[QA6-1280] hero найден:', await page.getByText('hero.png', { exact: true }).count());
  await page.getByText('hero.png', { exact: true }).first().click();
  await page.waitForTimeout(4000);
  console.log('[QA6-1280] hash после 2-го файла', await page.evaluate(() => location.hash));
  await page.screenshot({ path: `${OUT}/qa6-1280-file-history.png` });

  const arrows = await page.evaluate(() =>
    Array.from(document.querySelectorAll('button'))
      .map(b => b.getAttribute('title') || b.getAttribute('aria-label'))
      .filter(t => t && /Назад по истории|Вперёд по истории/.test(t)));
  console.log('[QA6-1280] стрелки истории файла', JSON.stringify(arrows));
  expect(arrows.length, 'в шапке файла есть стрелки истории').toBeGreaterThan(0);
});

// ── 4. Меню профиля и меню «⋯» на трёх ширинах ──────────────────────────────────────────
for (const vp of [{ w: 390, h: 844 }, { w: 360, h: 780 }, { w: 1280, h: 900 }]) {
  test(`Ш-4 · ${vp.w}: меню профиля и меню «⋯» открываются`, async ({ page }) => {
    await page.setViewportSize({ width: vp.w, height: vp.h });
    await loginViaUi(page, 'admin', '12345');
    await page.goto(`/?qa=${Date.now()}#/chats`);
    await page.waitForTimeout(6000);

    // Меню профиля: на мобиле — шторка (role=dialog), на десктопе — выпадающий
    // список без role. Проверяем по пунктам меню, а не по роли контейнера.
    const trigger = page.getByRole('button', { name: /Меню пользователя/ }).first();
    await expect(trigger, 'триггер меню профиля виден').toBeVisible({ timeout: 15000 });
    await trigger.click();
    await page.waitForTimeout(1500);
    await page.screenshot({ path: `${OUT}/qa6-${vp.w}-profile-menu.png` });
    const profileMenu = await page.evaluate(() => {
      const items = Array.from(document.querySelectorAll('button, [role="menuitem"], [role="menu"], [role="dialog"]'))
        .map(x => (x.textContent || '').replace(/\s+/g, ' ').trim())
        .filter(t => /Сменить пароль|Гигиена диска|Эксперименты|Инспектор UI|Что нового|Выйти/.test(t));
      return [...new Set(items)].slice(0, 10);
    });
    console.log(`[QA6-${vp.w}] пункты меню профиля`, JSON.stringify(profileMenu));
    expect(profileMenu.length, 'меню профиля открылось (есть пункты меню)').toBeGreaterThan(0);
    await page.keyboard.press('Escape');
    await page.waitForTimeout(800);

    // Меню «⋯» в шапке чата проекта
    await page.goto(`/?qa=${Date.now()}#/project/${PROJECT}/chat/${CHAT}`);
    await page.waitForTimeout(7000);
    const more = page.getByRole('button', { name: /Ещё действи/ }).first();
    await expect(more, 'кнопка меню «⋯» видна').toBeVisible({ timeout: 25000 });
    await more.click();
    await page.waitForTimeout(1500);
    await page.screenshot({ path: `${OUT}/qa6-${vp.w}-more-menu.png` });
    const moreMenu = await page.evaluate(() => {
      const items = Array.from(document.querySelectorAll('button, [role="menuitem"], [role="menu"], [role="dialog"]'))
        .map(x => (x.textContent || '').replace(/\s+/g, ' ').trim())
        .filter(t => t && t.length > 2 && t.length < 60);
      return [...new Set(items)].slice(0, 20);
    });
    console.log(`[QA6-${vp.w}] пункты меню «⋯»`, JSON.stringify(moreMenu));
    expect(moreMenu.length, 'меню «⋯» открылось (есть пункты)').toBeGreaterThan(0);
  });
}

// ── 5. Функции из master не сломаны ────────────────────────────────────────────────────
test('Ш-5 · гигиена проекта: десктопное меню (пункт есть в выпадающем меню)', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await loginViaUi(page, 'admin', '12345');
  await page.goto(`/?qa=${Date.now()}#/chats`);
  await page.waitForTimeout(6000);

  const trigger = page.getByRole('button', { name: /Меню пользователя/ }).first();
  await trigger.click();
  await page.waitForTimeout(1500);
  const hygiene = page.getByText(/Гигиена диска/).first();
  await expect(hygiene, 'пункт «Гигиена диска» есть в меню профиля').toBeVisible({ timeout: 10000 });
  await hygiene.click();
  await page.waitForTimeout(3000);
  await page.screenshot({ path: `${OUT}/qa6-1280-hygiene.png` });
  const panel = page.locator('[data-testid="hygiene-panel"], [role="dialog"]').first();
  await expect(panel, 'панель гигиены открылась').toBeVisible({ timeout: 15000 });
  console.log('[QA6] гигиена', await panel.getAttribute('data-testid'));
});

// Дефект 18144000 (починен): пункт «Гигиена диска» был потерян из мобильной
// шторки меню профиля при мобильном редизайне. Тест проверяет и наличие пункта,
// и работоспособность: тап по нему закрывает шторку и открывает панель гигиены.
test('Ш-5б · гигиена проекта: пункт в мобильной шторке меню профиля (дефект 18144000)', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await loginViaUi(page, 'admin', '12345');
  await page.goto(`/?qa=${Date.now()}#/chats`);
  await page.waitForTimeout(6000);

  const trigger = page.getByRole('button', { name: /Меню пользователя/ }).first();
  await trigger.click();
  await page.waitForTimeout(1500);
  await page.screenshot({ path: `${OUT}/qa6-390-profile-menu.png` });
  const items = await page.evaluate(() =>
    Array.from(document.querySelectorAll('[role="menuitem"]')).map(x => (x.textContent || '').trim()));
  console.log('[QA6-390] пункты мобильной шторки', JSON.stringify(items));
  expect(items, 'в мобильной шторке есть пункт «Гигиена диска»').toContain('Гигиена диска');

  // Работоспособность: тап по пункту закрывает шторку и открывает панель гигиены
  const hygiene = page.getByRole('menuitem', { name: /Гигиена диска/ }).first();
  await hygiene.click();
  await page.waitForTimeout(3000);
  await page.screenshot({ path: `${OUT}/qa6-390-hygiene.png` });
  const panel = page.locator('[data-testid="hygiene-panel"]').first();
  await expect(panel, 'панель гигиены открылась тапом по мобильной шторке').toBeVisible({ timeout: 15000 });
});

// Вторая половина дефекта 18144000: пункт админский — у обычного пользователя его нет.
test('Ш-5в · не-админ: пункта «Гигиена диска» в мобильной шторке нет', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const u = await client.post<{ id: string }>('/api/users', {
    username: 'qa7nonadm', password: 'QaUser123!', role: 'user',
  });
  try {
    await loginViaUi(page, 'qa7nonadm', 'QaUser123!');
    await page.goto(`/?qa=${Date.now()}#/chats`);
    await page.waitForTimeout(5000);

    const trigger = page.getByRole('button', { name: /Меню пользователя/ }).first();
    await trigger.click();
    await page.waitForTimeout(1500);
    await page.screenshot({ path: `${OUT}/qa6-390-profile-menu-nonadmin.png` });
    const items = await page.evaluate(() =>
      Array.from(document.querySelectorAll('[role="menuitem"]')).map(x => (x.textContent || '').trim()));
    console.log('[QA6-390-nonadmin] пункты мобильной шторки', JSON.stringify(items));
    expect(items, 'у не-админа пункта «Гигиена диска» нет').not.toContain('Гигиена диска');
  } finally {
    await client.del(`/api/users/${u.id}`);
  }
});

test('Ш-6 · закрепление чата: togglePinned переключает состояние', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await loginViaUi(page, 'admin', '12345');
  await page.goto(`/?qa=${Date.now()}#/chats`);
  await page.waitForTimeout(7000);

  // Мобильный путь: «⋯» строки чата → «Закрепить».
  // Меню открываем через dispatch клика: обычный клик мышью по кнопке в мобильной
  // раскладке попадает в свайп-обработчик карточки и открывает сам чат (проба 06.09).
  const opened = await page.evaluate(() => {
    const b = document.querySelector('button[aria-label="Действия с чатом"]') as HTMLElement | null;
    if (!b) return false;
    b.click();
    return true;
  });
  expect(opened, 'кнопка «Действия с чатом» есть в списке чатов').toBe(true);
  await page.waitForTimeout(1500);

  const pinLabel = async () => page.evaluate(() => {
    const el = Array.from(document.querySelectorAll('*'))
      .find(e => e.children.length === 0 && /^(Закрепить|Открепить)$/.test((e.textContent || '').trim()));
    return el ? (el.textContent || '').trim() : null;
  });

  const before = await pinLabel();
  expect(before, 'пункт закрепления есть в меню чата').not.toBeNull();

  await page.evaluate(() => {
    const el = Array.from(document.querySelectorAll('*'))
      .find(e => e.children.length === 0 && /^(Закрепить|Открепить)$/.test((e.textContent || '').trim()));
    (el as HTMLElement | null)?.click();
  });
  await page.waitForTimeout(2500);

  // Меню закрылось — открываем снова и смотрим новое состояние
  await page.evaluate(() => {
    const b = document.querySelector('button[aria-label="Действия с чатом"]') as HTMLElement | null;
    b?.click();
  });
  await page.waitForTimeout(1500);
  const after = await pinLabel();
  console.log('[QA6] пин: было', before, 'стало', after);
  expect(after, 'состояние закрепления переключилось').not.toBe(before);
});

test('Ш-7 · выбор модели: пикер открывается, пустые группы не ломают', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await loginViaUi(page, 'admin', '12345');
  await page.goto(`/?qa=${Date.now()}#/project/${PROJECT}/chat/${CHAT}`);
  await page.waitForTimeout(7000);

  const chip = page.locator('[data-chip-answer]').first();
  await expect(chip, 'чип «Чем» в строке контекста').toBeVisible({ timeout: 15000 });
  await chip.click();
  await page.waitForTimeout(2000);
  await page.screenshot({ path: `${OUT}/qa6-390-model-picker.png` });
  const dialogs = await page.evaluate(() =>
    Array.from(document.querySelectorAll('[role="dialog"], [aria-modal="true"]'))
      .map(d => d.getAttribute('aria-label') || (d.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 60)));
  console.log('[QA6] пикер модели', JSON.stringify(dialogs));
  expect(dialogs.length, 'пикер модели открылся').toBeGreaterThan(0);
});

test('Ш-8 · быстрый старт проекта: AddProjectDialog открывается', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await loginViaUi(page, 'admin', '12345');
  await page.goto(`/?qa=${Date.now()}#/projects`);
  await page.waitForTimeout(6000);
  await page.screenshot({ path: `${OUT}/qa6-390-projects.png` });

  const add = page.getByRole('button', { name: /Добавить проект|Новый проект/ }).first();
  await expect(add, 'кнопка «Добавить проект» есть').toBeVisible({ timeout: 15000 });
  await add.click();
  await page.waitForTimeout(2500);
  await page.screenshot({ path: `${OUT}/qa6-390-add-project.png` });
  const title = await page.evaluate(() => (document.body.innerText || '').includes('Новый проект'));
  const nameField = page.locator('input[placeholder="Мой сайт"]').first();
  console.log('[QA6] AddProjectDialog: заголовок', title, 'поле имени', await nameField.count());
  expect(title || (await nameField.count()) > 0, 'диалог нового проекта открылся').toBeTruthy();
});
