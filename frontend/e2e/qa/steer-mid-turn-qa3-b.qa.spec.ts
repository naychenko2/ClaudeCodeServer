// QA-3 · mid-turn steering: новое поведение круга — сигнал о потере уточнения и «Стоп»
// при активном уточнении.
//
// Сценарий 4 — неизлечимый сбой записи истории (каталог не возвращаем) + уточнение:
//   ожидаем плашку «Уточнение не удалось сохранить, оно могло быть учтено в ответе»,
//   ход при этом УСПЕШЕН (не ошибка), чат освобождён, в ленте нет двух баллонов.
//
// Сценарий 5 — «Стоп» при активном уточнении: прерванный текст возвращается в композер,
// очередь не залипает, после F5 без дублей.
//
// Поверхность — живой стенд ветки feat/mid-turn-steering с ФЕЙКОВЫМ движком (:18131).
// Флаг mid-turn-steering включается ТОЛЬКО своему пользователю и в конце возвращается
// в выключенное состояние.

import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import {
  BASE, SHOTS, STEER_TEXT, breakHistoryForever, history, login, makeChat, mockPost, openChat,
  pendingCards, sessionStatus, setFlag, steerBubbles, waitCsid,
} from './steer-mid-turn-qa3-helpers';

const LOST_TEXT = 'Уточнение не удалось сохранить, оно могло быть учтено в ответе';

test.describe.configure({ mode: 'serial' });

let request: APIRequestContext;
let token: string;

test.beforeAll(async ({ playwright }) => {
  request = await playwright.request.newContext({ baseURL: BASE });
  token = await login(request);
});

test.afterAll(async () => {
  try { await setFlag(request, token, false); } catch { /* стенд мог лечь */ }
  await request?.dispose();
});

/** Ждать появления текста в ленте до потолка ожидания. */
async function waitForText(page: Page, text: string, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if ((await page.locator('body').innerText()).includes(text)) return true;
    await page.waitForTimeout(1000);
  }
  return false;
}

test('сценарий 4 — неизлечимый сбой истории: плашка о потере уточнения, ход успешен, чат свободен', async ({ page }) => {
  await setFlag(request, token, true);
  const { projectId, chatId } = await makeChat(request, token, 'qa3s4');

  await mockPost('/mock/hold', { next: 1, marker: 'ПЕРВЫЙ-ХОД' });
  await mockPost('/mock/text', { text: 'Ответ по первому ходу.' });

  await openChat(page, token, projectId, chatId);
  const composer = page.locator('[data-composer-input] textarea').first();
  await composer.fill('ПЕРВЫЙ-ХОД: посчитай что-нибудь');
  await composer.press('Enter');
  await page.waitForTimeout(6000);

  const csid = await waitCsid(request, token, projectId, chatId, page);
  console.log('S4-CSID', csid);
  const histDirs = [chatId, csid].filter(Boolean).map((k) => `/home/an/Sources/ClaudeCodeServer-mid-turn-steering/.cc-attachments/steer-stand/data/sessions/${k}`);

  // Сбой НЕОБРАТИМЫЙ: каталог не возвращаем.
  const broken = await breakHistoryForever(histDirs);
  console.log('S4-BROKEN-KEPT', JSON.stringify(broken));

  await composer.fill(STEER_TEXT);
  await composer.press('Enter');
  await page.waitForTimeout(6000);

  const during = await page.locator('body').innerText();
  console.log('S4-STEER-VISIBLE-DURING', during.includes('УТОЧНЕНИЕ-ТЕСТ'));

  await mockPost('/mock/release', {});
  await page.waitForTimeout(12000);

  // Плашка о потере может прийти с дописывающей доставкой — ждём с запасом.
  const hasLost = await waitForText(page, LOST_TEXT, 30000);
  console.log('S4-HAS-LOST-PLATE', hasLost);
  const feed = await page.locator('body').innerText();
  console.log('S4-HAS-ANSWER', feed.includes('Ответ по первому ходу.'));
  console.log('S4-STATUS', await sessionStatus(request, token, projectId, chatId));
  console.log('S4-PENDING', await pendingCards(page).count());
  const bubbles = await steerBubbles(page, STEER_TEXT).count();
  console.log('S4-BUBBLES', bubbles);
  await page.screenshot({ path: `${SHOTS}/qa3-s4-after.png`, fullPage: true });

  // Ход успешен: ответ первого хода на месте, статус не Error, кнопки «Стоп» нет.
  const stopCount = await page.locator('button[title="Остановить"]').count();
  console.log('S4-STOP-BUTTON', stopCount);
  const status = await sessionStatus(request, token, projectId, chatId);

  const hist = await history(request, token, chatId);
  const steerEntries = hist.filter((h) => h.kind === 'user' && String(h.text ?? '').includes('УТОЧНЕНИЕ-ТЕСТ'));
  console.log('S4-HISTORY-STEER-ENTRIES', steerEntries.length);
  console.log('S4-HISTORY-KINDS', JSON.stringify(hist.map((h) => h.kind)));

  // F5: без дублей.
  await page.reload();
  await page.waitForTimeout(8000);
  const bubblesReload = await steerBubbles(page, STEER_TEXT).count();
  const feedReload = await page.locator('body').innerText();
  console.log('S4-AFTER-RELOAD-BUBBLES', bubblesReload);
  console.log('S4-AFTER-RELOAD-HAS-LOST', feedReload.includes(LOST_TEXT));
  await page.screenshot({ path: `${SHOTS}/qa3-s4-after-reload.png`, fullPage: true });

  expect(hasLost, `плашка «${LOST_TEXT}» видна`).toBeTruthy();
  expect(feed.includes('Ответ по первому ходу.'), 'ход успешен: ответ первого хода на месте').toBeTruthy();
  expect(status, 'статус чата не Error').not.toBe('Error');
  expect(bubbles, 'в ленте нет двух баллонов уточнения').toBeLessThanOrEqual(1);
  expect(bubblesReload, 'после F5 баллонов уточнения не больше одного').toBeLessThanOrEqual(1);
});

test('сценарий 5 — «Стоп» при активном уточнении: текст в композере, очередь не залипла, после F5 без дублей', async ({ page }) => {
  await setFlag(request, token, true);
  const { projectId, chatId } = await makeChat(request, token, 'qa3s5');

  await mockPost('/mock/hold', { next: 1, marker: 'ПЕРВЫЙ-ХОД' });
  await mockPost('/mock/text', { text: 'Ответ по первому ходу.' });

  await openChat(page, token, projectId, chatId);
  const composer = page.locator('[data-composer-input] textarea').first();
  await composer.fill('ПЕРВЫЙ-ХОД: посчитай что-нибудь');
  await composer.press('Enter');
  await page.waitForTimeout(6000);

  // Уточнение при живом ходе — оно в приёме/в очереди восстановления.
  await composer.fill(STEER_TEXT);
  await composer.press('Enter');
  await page.waitForTimeout(4000);
  console.log('S5-PENDING-BEFORE-STOP', await pendingCards(page).count());

  const stop = page.locator('button[title="Остановить"]').first();
  console.log('S5-STOP-COUNT', await stop.count());
  expect(await stop.count(), 'кнопка «Стоп» доступна при живом ходе').toBeGreaterThan(0);
  await stop.click();
  await page.waitForTimeout(6000);

  const value = await composer.inputValue();
  console.log('S5-COMPOSER-AFTER-STOP', JSON.stringify(value));
  const pendingAfter = await pendingCards(page).count();
  console.log('S5-PENDING-AFTER-STOP', pendingAfter);
  const status = await sessionStatus(request, token, projectId, chatId);
  console.log('S5-STATUS-AFTER-STOP', status);
  const feedAfterStop = await page.locator('body').innerText();
  console.log('S5-FEED-HAS-LOST', feedAfterStop.includes(LOST_TEXT));
  await page.screenshot({ path: `${SHOTS}/qa3-s5-after-stop.png`, fullPage: true });

  await mockPost('/mock/release', {});
  await page.waitForTimeout(8000);

  // F5: без дублей.
  await page.reload();
  await page.waitForTimeout(8000);
  const bubblesReload = await steerBubbles(page, STEER_TEXT).count();
  const pendingReload = await pendingCards(page).count();
  console.log('S5-AFTER-RELOAD-BUBBLES', bubblesReload);
  console.log('S5-AFTER-RELOAD-PENDING', pendingReload);
  const composerReload = await composer.inputValue();
  console.log('S5-COMPOSER-AFTER-RELOAD', JSON.stringify(composerReload));
  await page.screenshot({ path: `${SHOTS}/qa3-s5-after-reload.png`, fullPage: true });

  const hist = await history(request, token, chatId);
  const steerEntries = hist.filter((h) => h.kind === 'user' && String(h.text ?? '').includes('УТОЧНЕНИЕ-ТЕСТ'));
  console.log('S5-HISTORY-STEER-ENTRIES', steerEntries.length);
  console.log('S5-HISTORY-KINDS', JSON.stringify(hist.map((h) => h.kind)));

  expect(value.trim().length, 'прерванный текст вернулся в композер').toBeGreaterThan(0);
  expect(status, 'после «Стоп» чат не в Working').not.toBe('Working');
  expect(pendingReload, 'после F5 очередь не залипла').toBe(0);
  expect(bubblesReload, 'после F5 баллонов уточнения не больше одного').toBeLessThanOrEqual(1);
  expect(steerEntries.length, 'в истории не больше одной записи уточнения').toBeLessThanOrEqual(1);
});
