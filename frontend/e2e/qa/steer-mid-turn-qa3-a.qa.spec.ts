// QA-3 · mid-turn steering: регрессия прошлых сценариев (штатный, сбой истории, сбой рассылки).
//
// Поверхность — живой стенд ветки feat/mid-turn-steering с ФЕЙКОВЫМ Anthropic-движком
// (:18131). Мок удерживает ответ на ход человека (POST /mock/hold {next:1, marker}) —
// это окно «идёт ход», в которое QA отправляет уточнение.
//
// Флаг mid-turn-steering включается ТОЛЬКО своему пользователю (PUT /api/feature-flags/…)
// и в конце прогона возвращается в выключенное состояние.
//
// Скриншоты — .cc-attachments/steer-qa/shots/.

import { test, expect, type APIRequestContext } from '@playwright/test';
import {
  BASE, SHOTS, STEER_TEXT, breakHistoryTemporarily, history, login, makeChat, mockLog,
  mockPost, openChat, pendingCards, restoreHistory, sessionStatus, setFlag, steerBubbles, waitCsid,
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

test('сценарий 1 — штатный: уточнение в идущий ход не в очереди, ответ его учитывает, один баллон', async ({ page }) => {
  await setFlag(request, token, true);
  const { projectId, chatId } = await makeChat(request, token, 'qa3s1');

  await mockPost('/mock/hold', { next: 1, marker: 'ПЕРВЫЙ-ХОД' });
  await mockPost('/mock/text', { text: 'Ответ по первому ходу.' });

  await openChat(page, token, projectId, chatId);
  const errors: string[] = [];
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('pageerror', (e) => errors.push(String(e)));

  const composer = page.locator('[data-composer-input] textarea').first();
  expect(await composer.count(), 'композер доступен').toBeGreaterThan(0);

  await composer.fill('ПЕРВЫЙ-ХОД: посчитай что-нибудь');
  await composer.press('Enter');
  await page.waitForTimeout(6000);

  // Уточнение во время идущего хода.
  await composer.fill(STEER_TEXT);
  await composer.press('Enter');
  await page.waitForTimeout(4000);

  const during = await page.locator('body').innerText();
  console.log('S1-HAS-STEER-DURING', during.includes('УТОЧНЕНИЕ-ТЕСТ'));
  console.log('S1-PENDING-DURING', await pendingCards(page).count());
  await page.screenshot({ path: `${SHOTS}/qa3-s1-while-turn.png`, fullPage: true });

  await mockPost('/mock/release', {});
  await page.waitForTimeout(12000);

  const feed = await page.locator('body').innerText();
  console.log('S1-ANSWER-ACCOUNTED', feed.includes('Принято уточнение'));
  console.log('S1-PENDING-AFTER', await pendingCards(page).count());
  console.log('S1-STATUS-AFTER', await sessionStatus(request, token, projectId, chatId));
  // Отрицательный контроль: плашка о потере в здоровом сценарии НЕ показывается
  // (иначе проверка сценария 4 ничего бы не доказывала).
  console.log('S1-HAS-LOST-PLATE', feed.includes(LOST_TEXT));
  expect(feed.includes(LOST_TEXT), 'в здоровом сценарии плашки о потере нет').toBeFalsy();
  await page.screenshot({ path: `${SHOTS}/qa3-s1-after-turn.png`, fullPage: true });

  const log = await mockLog();
  const steerRequests = log.filter((r) => r.hasSteer);
  console.log('S1-ENGINE-REQUESTS', log.length, '| с уточнением:', steerRequests.length);

  const hist = await history(request, token, chatId);
  const steerEntries = hist.filter((h) => h.kind === 'user' && String(h.text ?? '').includes('УТОЧНЕНИЕ-ТЕСТ'));
  console.log('S1-HISTORY-STEER-ENTRIES', steerEntries.length);
  console.log('S1-HISTORY-KINDS', JSON.stringify(hist.map((h) => h.kind)));

  expect(await pendingCards(page).count(), 'уточнение не встало в очередь').toBe(0);
  expect(steerRequests.length, 'уточнение дошло до модели отдельным запросом').toBeGreaterThan(0);
  expect(feed.includes('Принято уточнение'), 'ответ учитывает уточнение').toBeTruthy();

  // После F5: одна запись и один баллон.
  await page.reload();
  await page.waitForTimeout(8000);
  const bubblesAfterReload = await steerBubbles(page, STEER_TEXT).count();
  console.log('S1-AFTER-RELOAD-STEER-BUBBLES', bubblesAfterReload);
  await page.screenshot({ path: `${SHOTS}/qa3-s1-after-reload.png`, fullPage: true });

  const histAfter = await history(request, token, chatId);
  const steerEntriesAfter = histAfter.filter((h) => h.kind === 'user' && String(h.text ?? '').includes('УТОЧНЕНИЕ-ТЕСТ'));
  console.log('S1-AFTER-RELOAD-HISTORY-STEER-ENTRIES', steerEntriesAfter.length);

  expect(bubblesAfterReload, 'после F5 ровно один баллон уточнения').toBe(1);
  expect(steerEntriesAfter.length, 'после F5 в истории ровно одна запись уточнения').toBe(1);
  expect(errors.filter((e) => e.includes('invoke')), 'хаб-вызовы без ошибок').toEqual([]);
});

test('сценарий 2 — сбой записи истории: после восстановления одна запись и один баллон, дубля нет', async ({ page }) => {
  await setFlag(request, token, true);
  const { projectId, chatId } = await makeChat(request, token, 'qa3s2');

  await mockPost('/mock/hold', { next: 1, marker: 'ПЕРВЫЙ-ХОД' });
  await mockPost('/mock/text', { text: 'Ответ по первому ходу.' });

  await openChat(page, token, projectId, chatId);
  const composer = page.locator('[data-composer-input] textarea').first();
  await composer.fill('ПЕРВЫЙ-ХОД: посчитай что-нибудь');
  await composer.press('Enter');
  await page.waitForTimeout(6000);

  const csid = await waitCsid(request, token, projectId, chatId, page);
  console.log('S2-CSID', csid);
  const histDirs = [chatId, csid].filter(Boolean).map((k) => `/home/an/Sources/ClaudeCodeServer-mid-turn-steering/.cc-attachments/steer-stand/data/sessions/${k}`);
  console.log('S2-HIST-DIRS', JSON.stringify(histDirs));

  const broken = await breakHistoryTemporarily(histDirs);
  console.log('S2-BROKEN', JSON.stringify(broken));

  await composer.fill(STEER_TEXT);
  await composer.press('Enter');
  await page.waitForTimeout(6000);

  await restoreHistory(histDirs);

  const feedDuring = await page.locator('body').innerText();
  console.log('S2-STEER-VISIBLE-DURING', feedDuring.includes('УТОЧНЕНИЕ-ТЕСТ'));
  await page.screenshot({ path: `${SHOTS}/qa3-s2-during.png`, fullPage: true });

  await mockPost('/mock/release', {});
  await page.waitForTimeout(12000);

  const feedAfter = await page.locator('body').innerText();
  console.log('S2-AFTER-HAS-ANSWER', feedAfter.includes('Принято уточнение'));
  // Плашка о потере допустима, если ремонтная дописка не успела записать историю:
  // значение логируем, а не проверяем — восстановление файла могло произойти позже
  // ремонтной попытки.
  console.log('S2-AFTER-HAS-LOST-PLATE', feedAfter.includes(LOST_TEXT));
  await page.screenshot({ path: `${SHOTS}/qa3-s2-after.png`, fullPage: true });

  await page.reload();
  await page.waitForTimeout(8000);
  const bubbles = await steerBubbles(page, STEER_TEXT).count();
  console.log('S2-AFTER-RELOAD-BUBBLES', bubbles);
  await page.screenshot({ path: `${SHOTS}/qa3-s2-after-reload.png`, fullPage: true });

  const hist = await history(request, token, chatId);
  const steerEntries = hist.filter((h) => h.kind === 'user' && String(h.text ?? '').includes('УТОЧНЕНИЕ-ТЕСТ'));
  console.log('S2-HISTORY-STEER-ENTRIES', steerEntries.length);
  console.log('S2-HISTORY-KINDS', JSON.stringify(hist.map((h) => h.kind)));

  expect(bubbles, 'после F5 ровно один баллон уточнения').toBe(1);
  expect(steerEntries.length, 'в истории ровно одна запись уточнения').toBe(1);
  expect(feedAfter.includes('Принято уточнение'), 'ответ учитывает уточнение').toBeTruthy();
});

test('сценарий 3 — сбой live-рассылки: после восстановления связи один баллон у обоих', async ({ page, browser }) => {
  await setFlag(request, token, true);
  const { projectId, chatId } = await makeChat(request, token, 'qa3s3');

  await mockPost('/mock/hold', { next: 1, marker: 'ПЕРВЫЙ-ХОД' });
  await mockPost('/mock/text', { text: 'Ответ по первому ходу.' });

  await openChat(page, token, projectId, chatId);
  const composer = page.locator('[data-composer-input] textarea').first();
  await composer.fill('ПЕРВЫЙ-ХОД: посчитай что-нибудь');
  await composer.press('Enter');
  await page.waitForTimeout(6000);

  // Второе устройство: та же сессия в ОТДЕЛЬНОМ контексте браузера.
  const secondCtx = await browser.newContext();
  const second = await secondCtx.newPage();
  await second.addInitScript((tk) => localStorage.setItem('cc_token', tk as string), token);
  await second.goto(`/#/project/${projectId}/chat/${chatId}`);
  await second.waitForTimeout(4000);

  await secondCtx.setOffline(true);
  await page.waitForTimeout(1500);

  await composer.fill(STEER_TEXT);
  await composer.press('Enter');
  await page.waitForTimeout(5000);

  const feedSender = await page.locator('body').innerText();
  console.log('S3-SENDER-HAS-STEER', feedSender.includes('УТОЧНЕНИЕ-ТЕСТ'));
  await page.screenshot({ path: `${SHOTS}/qa3-s3-sender.png`, fullPage: true });

  await mockPost('/mock/release', {});
  await page.waitForTimeout(10000);

  await secondCtx.setOffline(false);
  await second.reload();
  await second.waitForTimeout(8000);
  const secondBubbles = await steerBubbles(second, STEER_TEXT).count();
  console.log('S3-SECOND-BUBBLES', secondBubbles);
  await second.screenshot({ path: `${SHOTS}/qa3-s3-second.png`, fullPage: true });

  const senderBubbles = await steerBubbles(page, STEER_TEXT).count();
  console.log('S3-SENDER-BUBBLES', senderBubbles);

  const hist = await history(request, token, chatId);
  const steerEntries = hist.filter((h) => h.kind === 'user' && String(h.text ?? '').includes('УТОЧНЕНИЕ-ТЕСТ'));
  console.log('S3-HISTORY-STEER-ENTRIES', steerEntries.length);

  expect(senderBubbles, 'у отправителя ровно один баллон').toBe(1);
  expect(secondBubbles, 'у второго устройства ровно один баллон').toBe(1);
  expect(steerEntries.length, 'в истории ровно одна запись уточнения').toBe(1);
});
