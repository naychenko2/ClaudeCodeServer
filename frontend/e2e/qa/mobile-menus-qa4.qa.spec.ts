import { test, expect, type Page } from '@playwright/test';

// Вера · QA-4 · повторная приёмка ровно по трём дефектам отчёта 479c21b9 (returned).
// Живой стенд :5521, frontend/dist пересобран из ветки feat/mobile-fixes (c73d0f3e2).
//
// 1. ccee2e31 — тап по пункту мобильной шторки «⋯»: действие срабатывает, шторка не
//    размонтировалась на mousedown; тап по фону шторку закрывает; на 1280 поповер
//    закрывается по клику вне.
// 2. 926cfaf9 — «Срок хранения» из шторки «⋯» открывает меню срока (на телефоне —
//    шторкой), пресеты видны, выбор применяется и отражается в чате.
// 3. d0274363 — мобильный чип модели [data-chip-answer-label] называет МОДЕЛЬ
//    («Opus»), а не псевдоним («Сильная»); тултип то же; строка в меню выбора
//    модели совпадает.

const CHAT_PERSONAL = 'e3f8d48e-aae9-4556-baef-24345bf2e8fd';
const PROJECT = 'af888274-dc93-4678-95b6-d2e1199837d9';
const PROJECT_CHAT = '8e0708cf-63be-45a8-a485-3309290cb357';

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
    if (sheet) return { kind: 'sheet' as const };
    const menus = Array.from(document.querySelectorAll('[role="menu"]'));
    if (menus.length) return { kind: 'popup' as const };
    return { kind: 'none' as const };
  });
}

/**
 * Меню срока — отдельный примитив: на телефоне это шторка MobileSheet, на планшете
 * и десктопе — поповер ui/Menu (он НЕ помечен role="menu", поэтому ищем по тексту
 * пресетов в видимом плавающем слое).
 */
async function expiryMenuText(page: Page): Promise<string> {
  return page.evaluate(() => {
    const hits: string[] = [];
    document.querySelectorAll('body *').forEach(el => {
      const st = getComputedStyle(el);
      if (st.position !== 'fixed' && st.position !== 'absolute') return;
      const r = el.getBoundingClientRect();
      if (r.width < 60 || r.height < 30) return;
      const t = (el.textContent || '').replace(/\s+/g, ' ').trim();
      if (/Бессрочно/.test(t)) hits.push(t.slice(0, 300));
    });
    return hits[0] || '';
  });
}

/** Текст видимой шторки/поповера — что вообще показано пользователю. */
async function overlayText(page: Page): Promise<string> {
  return page.evaluate(() => {
    const sheet = document.querySelector('.cc-overlay .cc-sheet-card');
    const menu = document.querySelector('[role="menu"]');
    const el = (sheet || menu) as HTMLElement | null;
    return (el?.textContent || '').replace(/\s+/g, ' ').trim();
  });
}

async function openOverflowSheet(page: Page) {
  const btn = page.getByRole('button', { name: 'Ещё действия' }).first();
  await expect(btn, 'кнопка «⋯» в шапке есть').toBeVisible({ timeout: 20000 });
  await btn.click({ force: true });
  await page.waitForTimeout(1500);
}

// ── 1. ccee2e31 — тап по пункту мобильной шторки ───────────────────────────────────

test('1а · 360: тап по «Переименовать» в шторке «⋯» СРАБАТЫВАЕТ (шторка не гаснет на mousedown)', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 780 });
  await loginViaUi(page, 'admin', '12345');
  await page.goto(`/?qa=${Date.now()}#/project/${PROJECT}/chat/${PROJECT_CHAT}`);
  await page.waitForTimeout(9000);

  await openOverflowSheet(page);
  expect((await overlayKind(page)).kind, 'меню шапки открылось шторкой').toBe('sheet');

  const item = page.getByRole('menuitem', { name: /Переименовать/ }).first();
  await expect(item, 'пункт «Переименовать» есть в шторке').toBeVisible();

  const box = (await item.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.waitForTimeout(250);
  const alive = await page.locator('.cc-overlay .cc-sheet-card').count();
  console.log('[1а] шторок после mousedown:', alive);
  expect(alive, 'шторка не размонтировалась на mousedown — пункт получит click').toBe(1);
  await page.mouse.up();
  await page.waitForTimeout(2500);

  const dialogText = await page.evaluate(() =>
    Array.from(document.querySelectorAll('.cc-overlay .cc-sheet-card, .cc-modal-card'))
      .map(e => (e.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 60)));
  console.log('[1а] оверлеи после тапа:', JSON.stringify(dialogText));
  const renameOpen = await page.getByText('Переименовать чат', { exact: false }).count();
  expect(renameOpen, 'тап по «Переименовать» открыл диалог переименования').toBeGreaterThan(0);
});

test('1б · 360: тап по «Закрепить» в шторке «⋯» СРАБАТЫВАЕТ', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 780 });
  await loginViaUi(page, 'admin', '12345');
  await page.goto(`/?qa=${Date.now()}#/project/${PROJECT}/chat/${PROJECT_CHAT}`);
  await page.waitForTimeout(9000);

  await openOverflowSheet(page);
  const item = page.getByRole('menuitem', { name: /^(Закрепить|Открепить)/ }).first();
  await expect(item, 'пункт закрепления есть в шторке').toBeVisible();

  const box = (await item.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.waitForTimeout(250);
  expect(await page.locator('.cc-overlay .cc-sheet-card').count(), 'шторка жива на mousedown').toBe(1);
  await page.mouse.up();
  await page.waitForTimeout(2500);

  // Закрепление — состояние чата: после тапа шторка закрылась, а действие отработало
  // (пункт сменился на «Открепить», если чат закрепился).
  await openOverflowSheet(page);
  const text = await overlayText(page);
  console.log('[1б] состав шторки после тапа:', JSON.stringify(text.slice(0, 200)));
  const pinned = /Открепить/.test(text);
  const stillUnpinned = /(?<!От)Закрепить/.test(text);
  console.log('[1б] закреплён:', pinned, '| остался незакреплённым:', stillUnpinned);
  expect(pinned || !stillUnpinned, 'тап по «Закрепить» изменил состояние чата (пункт сменился)').toBeTruthy();
  // Возвращаем как было (если закрепили — открепляем обратно тем же пунктом)
  if (pinned) {
    const back = page.getByRole('menuitem', { name: /Открепить/ }).first();
    await back.click({ force: true });
    await page.waitForTimeout(1500);
  }
});

test('1в · 360: тап по «AI-действия» в шторке «⋯» СРАБАТЫВАЕТ (открывается AI-палитра)', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 780 });
  await loginViaUi(page, 'admin', '12345');
  await page.goto(`/?qa=${Date.now()}#/project/${PROJECT}/chat/${PROJECT_CHAT}`);
  await page.waitForTimeout(9000);

  await openOverflowSheet(page);
  const item = page.getByRole('menuitem', { name: /AI-действия/ }).first();
  await expect(item, 'пункт «AI-действия» есть в шторке на телефоне').toBeVisible();
  // Пункт может лежать ниже кромки экрана — доводим до видимости, иначе тап ушёл бы мимо
  await item.scrollIntoViewIfNeeded();
  await page.waitForTimeout(400);

  const box = (await item.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.waitForTimeout(250);
  expect(await page.locator('.cc-overlay .cc-sheet-card').count(), 'шторка жива на mousedown').toBe(1);
  await page.mouse.up();
  await page.waitForTimeout(2500);

  const palette = await page.locator('[role="dialog"][aria-label="AI-палитра"]').count();
  console.log('[1в] AI-палитр открыто:', palette);
  expect(palette, 'тап по «AI-действия» открыл AI-палитру').toBeGreaterThan(0);
});

test('1г · 360: тап по фону закрывает мобильную шторку «⋯»', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 780 });
  await loginViaUi(page, 'admin', '12345');
  await page.goto(`/?qa=${Date.now()}#/project/${PROJECT}/chat/${PROJECT_CHAT}`);
  await page.waitForTimeout(9000);

  await openOverflowSheet(page);
  expect(await page.locator('.cc-overlay .cc-sheet-card').count(), 'шторка открылась').toBe(1);
  await page.mouse.click(10, 10);
  await page.waitForTimeout(1000);
  expect(await page.locator('.cc-overlay .cc-sheet-card').count(), 'тап по фону закрывает шторку').toBe(0);
});

test('1д · 1280: поповер «⋯» в шапке закрывается по клику вне', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await loginViaUi(page, 'admin', '12345');
  await page.goto(`/?qa=${Date.now()}#/chats/${CHAT_PERSONAL}`);
  await page.waitForTimeout(9000);

  await openOverflowSheet(page);
  expect((await overlayKind(page)).kind, 'на 1280 меню — выпадашка').toBe('popup');
  await page.mouse.click(10, 10);
  await page.waitForTimeout(1000);
  expect(await page.locator('[role="menu"]').count(), 'клик вне закрывает поповер').toBe(0);
});

// ── 2. 926cfaf9 — «Срок хранения» из мобильной шторки ──────────────────────────────

test('2а · 360: «Срок хранения» из шторки «⋯» открывает меню срока с пресетами', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 780 });
  await loginViaUi(page, 'admin', '12345');
  await page.goto(`/?qa=${Date.now()}#/project/${PROJECT}/chat/${PROJECT_CHAT}`);
  await page.waitForTimeout(9000);

  await openOverflowSheet(page);
  const item = page.getByRole('menuitem', { name: /Срок/ }).first();
  await expect(item, 'пункт «Срок хранения» есть в шторке шапки').toBeVisible();

  const box = (await item.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.waitForTimeout(250);
  expect(await page.locator('.cc-overlay .cc-sheet-card').count(), 'шторка жива на mousedown').toBe(1);
  await page.mouse.up();
  await page.waitForTimeout(2500);

  const kind = (await overlayKind(page)).kind;
  const text = await expiryMenuText(page);
  console.log('[2а] что открылось:', kind, '| текст:', JSON.stringify(text.slice(0, 240)));
  expect(text, 'меню срока открылось и показало пресеты').not.toBe('');
  expect(text, 'в меню срока видны пресеты').toMatch(/1 час/i);
  expect(text, 'в меню срока виден «Бессрочно»').toMatch(/Бессрочно/i);
});

test('2б · 360: выбор срока из мобильного меню применяется и отражается в чате', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 780 });
  await loginViaUi(page, 'admin', '12345');
  await page.goto(`/?qa=${Date.now()}#/project/${PROJECT}/chat/${PROJECT_CHAT}`);
  await page.waitForTimeout(9000);

  await openOverflowSheet(page);
  const item = page.getByRole('menuitem', { name: /Срок/ }).first();
  await item.click({ force: true });
  await page.waitForTimeout(2000);

  const preset = page.getByRole('button', { name: '1 час', exact: true }).first();
  await expect(preset, 'пресет «1 час» доступен в меню срока').toBeVisible({ timeout: 10000 });
  await preset.click({ force: true });
  await page.waitForTimeout(3000);

  // Отражение в чате: пункт в шторке «⋯» теперь называет срок, а не «Срок хранения»
  await openOverflowSheet(page);
  const text = await overlayText(page);
  console.log('[2б] шторка после выбора срока:', JSON.stringify(text.slice(0, 240)));
  expect(text, 'пункт срока отражает выбранное значение').toMatch(/Срок чата|Хранить/i);
  expect(text, 'старое «Срок хранения» ушло').not.toMatch(/Срок хранения/);

  // Возврат состояния: срок обратно бессрочный (исходное значение чата)
  const back = page.getByRole('menuitem', { name: /Срок чата|Хранить/ }).first();
  if (await back.count() > 0) {
    await back.click({ force: true });
    await page.waitForTimeout(2000);
    const forever = page.getByRole('button', { name: 'Бессрочно', exact: true }).first();
    if (await forever.count() > 0) {
      await forever.click({ force: true });
      await page.waitForTimeout(2500);
      console.log('[2б] срок возвращён в «Бессрочно»');
    }
  }
});

test('2в · 768 (планшет): «Срок хранения» из меню «⋯» открывает меню срока (десктопный поповер)', async ({ page }) => {
  await page.setViewportSize({ width: 768, height: 1024 });
  await loginViaUi(page, 'admin', '12345');
  await page.goto(`/?qa=${Date.now()}#/project/${PROJECT}/chat/${PROJECT_CHAT}`);
  await page.waitForTimeout(9000);

  await openOverflowSheet(page);
  const kind = (await overlayKind(page)).kind;
  console.log('[2в] «⋯» на 768 открывает:', kind);
  const item = page.getByRole('menuitem', { name: /Срок/ }).first();
  await expect(item, 'пункт «Срок хранения» есть в меню «⋯» на планшете').toBeVisible();
  await item.click({ force: true });
  await page.waitForTimeout(2500);

  // На планшете меню срока — десктопный поповер (ui/Menu сам решает по useIsMobile),
  // поэтому ищем его по тексту пресетов, а не по классу шторки.
  const text = await expiryMenuText(page);
  console.log('[2в] меню срока на 768:', JSON.stringify(text.slice(0, 200)));
  expect(text, 'меню срока открылось на планшете').not.toBe('');
  expect(text, 'в меню срока видны пресеты').toMatch(/1 час/i);
  expect(text, 'в меню срока виден «Бессрочно»').toMatch(/Бессрочно/i);
});

// ── 3. d0274363 — мобильный чип модели ─────────────────────────────────────────────

test('3а · 360: чип модели в строке контекста называет МОДЕЛЬ, а не псевдоним', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 780 });
  await loginViaUi(page, 'admin', '12345');
  await page.goto(`/?qa=${Date.now()}#/chats/${CHAT_PERSONAL}`);
  await page.waitForTimeout(9000);

  const chip = page.locator('[data-chip-answer-label]').first();
  await expect(chip, 'чип модели есть в строке контекста').toBeVisible({ timeout: 15000 });
  const text = (await chip.innerText()).trim();
  console.log('[3а] чип модели:', JSON.stringify(text));
  expect(text, 'в чипе — имя модели (Opus/Sonnet/Haiku/имя локальной), а не псевдоним «Сильная»')
    .not.toMatch(/^(Сильная|Средняя|Слабая|Ультра|Универсальная)$/);
  expect(text, 'в чипе непустое имя модели').not.toBe('');
});

test('3б · 360: тултип чипа модели называет то же, что и строка в меню выбора модели', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 780 });
  await loginViaUi(page, 'admin', '12345');
  await page.goto(`/?qa=${Date.now()}#/chats/${CHAT_PERSONAL}`);
  await page.waitForTimeout(9000);

  const chipBtn = page.locator('[data-chip-answer]').first();
  await expect(chipBtn, 'кнопка чипа модели есть').toBeVisible({ timeout: 15000 });
  const label = (await page.locator('[data-chip-answer-label]').first().innerText()).trim();
  const title = (await chipBtn.getAttribute('title')) || '';
  const aria = (await chipBtn.getAttribute('aria-label')) || '';
  console.log('[3б] подпись:', JSON.stringify(label), '| title:', JSON.stringify(title), '| aria:', JSON.stringify(aria));
  expect(title, 'тултип чипа называет модель той же подписью, что и сам чип').toContain(label);
  expect(aria, 'aria-label чипа называет модель той же подписью').toContain(label);

  // Меню выбора модели (шторка «Чем отвечает» → вкладка «Модель»): строка выбранной
  // модели должна называться так же, как чип.
  await chipBtn.click({ force: true });
  await page.waitForTimeout(2500);
  const sheetText = await overlayText(page);
  console.log('[3б] меню выбора модели:', JSON.stringify(sheetText.slice(0, 300)));
  expect(sheetText, 'меню выбора модели открылось').toContain('Модель');
  expect(sheetText, 'строка выбранной модели в меню называется так же, как чип').toContain(label);
});
