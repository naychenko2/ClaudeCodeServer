import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import { login } from './helpers';

// Вера · повторная приёмка (задача f6bb206c) · пункт 5 «Заметки» (класс М-2).
// Дефект первого круга (a5988083): контекстное меню заметки на таче закрывалось
// на touchstart раньше, чем действие пункта доходило до обработчика, — тап по
// «Переместить в…» не выполнял действие (подменю папок не открывалось).
// Фикс (9332c8672): onTouchStart со stopPropagation на контейнере меню — окно
// больше не закрывает меню на touchstart.
//
// Проверка — живой стенд feat/mobile-unified-ui, телефон 360, тач-эмуляция
// (hasTouch/isMobile).
//
// Жест эмулируется событиями прямо, а не Playwright .tap(): в этом окружении
// .tap() приходит как mousedown/click мимо кнопки (уводит по соседней строке
// списка) и проверяет не то, что нужно. Порядок Pointer Events, как у тача:
// pointerdown → touchstart → … → click.
//
// Ожидание: после тапа по «Переместить в…» открывается подменю целевых папок
// («Корень» + папки источника) — действие выполнено, меню не закрылось раньше.

let request: APIRequestContext;

async function loginViaUi(page: Page, username: string, password: string) {
  await page.goto('/#/home');
  await page.waitForTimeout(1500);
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
    await page.waitForTimeout(15000);
  }
  throw new Error('вход не удался');
}

test.describe.configure({ mode: 'serial' });

// Тач-эмуляция обязательна: дефект был именно про touchstart (мышиный click проходил).
test.use({ hasTouch: true, isMobile: true });

test.beforeAll(async ({ playwright, baseURL }) => {
  request = await playwright.request.newContext({ baseURL });
  await login(request); // логин нужен, чтобы стенд отдал рабочую сессию хелперам
});

test.afterAll(async () => {
  await request?.dispose();
});

/** Long-press по строке: touchstart → пауза (таймер меню 500 мс) → touchend. */
async function longPress(page: Page, x: number, y: number) {
  await page.evaluate(async ({ px, py }: { px: number; py: number }) => {
    const el = document.elementFromPoint(px, py) as HTMLElement | null;
    if (!el) throw new Error('нет элемента под точкой long-press');
    const mk = (type: 'touchstart' | 'touchend') => {
      const t = new Touch({ identifier: 1, target: el, clientX: px, clientY: py });
      const active = type === 'touchstart';
      return new TouchEvent(type, {
        touches: active ? [t] : [], targetTouches: active ? [t] : [],
        changedTouches: [t], bubbles: true, cancelable: true,
      });
    };
    el.dispatchEvent(mk('touchstart'));
    await new Promise(r => setTimeout(r, 900));
    el.dispatchEvent(mk('touchend'));
  }, { px: x, py: y });
  await page.waitForTimeout(500);
}

/** Тап по пункту меню: pointerdown → touchstart (как у настоящего тача). */
async function tapItem(page: Page, x: number, y: number) {
  await page.evaluate(({ px, py }: { px: number; py: number }) => {
    const el = document.elementFromPoint(px, py) as HTMLElement | null;
    if (!el) throw new Error('нет элемента под точкой тапа');
    el.dispatchEvent(new PointerEvent('pointerdown', {
      bubbles: true, cancelable: true, clientX: px, clientY: py,
      pointerType: 'touch', pointerId: 1, isPrimary: true,
    }));
    const t = new Touch({ identifier: 1, target: el, clientX: px, clientY: py });
    el.dispatchEvent(new TouchEvent('touchstart', {
      touches: [t], targetTouches: [t], changedTouches: [t], bubbles: true, cancelable: true,
    }));
  }, { px: x, py: y });
  await page.waitForTimeout(1200);
}

test('З-1 · тап по «Переместить в…» в контекстном меню заметки выполняет действие (тач)', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 780 });
  await loginViaUi(page, 'admin', '12345');
  await page.goto(`/?qa=${Date.now()}#/notes`);
  await page.waitForTimeout(8000);

  const row = page.getByText('2026-10-24', { exact: true }).first();
  await expect(row, 'строка заметки в списке есть').toBeVisible({ timeout: 25000 });
  const rowBox = (await row.boundingBox())!;
  await longPress(page, rowBox.x + rowBox.width / 2, rowBox.y + rowBox.height / 2);

  const moveItem = page.getByText('Переместить в...', { exact: true }).first();
  await expect(moveItem, 'контекстное меню заметки открылось long-press’ом').toBeVisible({ timeout: 10000 });
  const itemBox = (await moveItem.boundingBox())!;

  await tapItem(page, itemBox.x + itemBox.width / 2, itemBox.y + itemBox.height / 2);

  const body = (await page.locator('body').innerText()).replace(/\s+/g, ' ');
  // Подменю целевых папок («Корень» + папки источника) — признак выполненного действия
  expect(body, 'после тапа открылось подменю целевых папок').toContain('Корень');
  expect(body, 'подменю показывает папки источника').toContain('Journal');
});
