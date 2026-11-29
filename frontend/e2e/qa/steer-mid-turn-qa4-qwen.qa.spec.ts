// QA-4 · CLI-локаль: уточнение на qwen3.8-27b (vLLM через claude CLI), чат прогрет.

import { test, expect, type APIRequestContext } from '@playwright/test';
import {
  BASE, SHOTS, history, login, makeProjectChat, openChat, pendingCards, send,
  sessionStatus, setFlag, steerBubbles, turnPassports, waitTurnActivity, waitTurnDone,
} from './steer-mid-turn-qa4-helpers';

const STEER_Q = 'УТОЧНЕНИЕ-QA4-QWEN: в конце ответа добавь строку-маркер ПРИНЯТО-QA4-QWEN';

test.describe.configure({ mode: 'serial' });
let request: APIRequestContext;
let token: string;

test.beforeAll(async ({ playwright }) => {
  request = await playwright.request.newContext({ baseURL: BASE });
  token = await login(request);
});

test.afterAll(async () => {
  try { await setFlag(request, token, false); } catch { /* ignore */ }
  await request?.dispose();
});

test('qwen — уточнение на CLI-локали', async ({ page }) => {
  test.setTimeout(540000);
  await setFlag(request, token, true);
  const { projectId, chatId } = await makeProjectChat(request, token, 'qwenmain', 'qwen3.8-27b');
  await openChat(page, token, projectId, chatId);

  await send(page, 'Посчитай сумму чисел в файле a.txt и напиши её словами.');
  await waitTurnActivity(page, request, token, chatId);
  await page.waitForTimeout(1500);
  await send(page, STEER_Q);
  await page.waitForTimeout(4000);
  const pending = await pendingCards(page).count();
  console.log('QWEN-PENDING-DURING', pending);
  await page.screenshot({ path: `${SHOTS}/qa4-qwen-during.png`, fullPage: true });

  await waitTurnDone(page, request, token, projectId, chatId, 480000);
  await page.waitForTimeout(3000);
  const feed = await page.locator('body').innerText();
  console.log('QWEN-FEED-HAS-MARKER', feed.includes('ПРИНЯТО-QA4-QWEN'));
  console.log('QWEN-STATUS', await sessionStatus(request, token, projectId, chatId));
  await page.screenshot({ path: `${SHOTS}/qa4-qwen-after.png`, fullPage: true });

  const hist = await history(request, token, chatId);
  const steerEntries = hist.filter((h) => String(h.text ?? '').includes('УТОЧНЕНИЕ-QA4-QWEN'));
  console.log('QWEN-HISTORY-STEER-ENTRIES', steerEntries.length);
  console.log('QWEN-HISTORY-KINDS', JSON.stringify(hist.map((h) => h.kind)));

  const passports = await turnPassports(request, token, chatId);
  console.log('QWEN-PASSPORTS', JSON.stringify(passports.map((p) => ({
    outcome: p.outcome, steers: p.steersAccepted, restored: p.steersRestored, final: p.finalModel,
  }))));

  await page.reload();
  await page.waitForTimeout(7000);
  const bubbles = await steerBubbles(page, STEER_Q).count();
  console.log('QWEN-AFTER-RELOAD-BUBBLES', bubbles);
  await page.screenshot({ path: `${SHOTS}/qa4-qwen-reload.png`, fullPage: true });

  expect(pending, 'уточнение не встало в очередь').toBe(0);
  expect(feed.includes('ПРИНЯТО-QA4-QWEN'), 'ответ учитывает уточнение').toBeTruthy();
  expect(steerEntries.length, 'одна запись уточнения').toBe(1);
  expect(bubbles, 'после F5 один баллон').toBe(1);
  expect(passports.filter((x) => Number(x.steersAccepted) > 0).length, 'принято ровно один раз').toBe(1);
});
