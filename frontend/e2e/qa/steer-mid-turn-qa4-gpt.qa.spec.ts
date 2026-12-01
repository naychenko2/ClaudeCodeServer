// QA-4 · GPT-прокси (127.0.0.1:4141, локальный прокси Андрея): умеет ли уточнение.

import { test, expect, type APIRequestContext } from '@playwright/test';
import {
  BASE, SHOTS, history, login, makeProjectChat, openChat, pendingCards, send,
  sessionStatus, setFlag, steerBubbles, turnPassports, waitTurnActivity, waitTurnDone,
} from './steer-mid-turn-qa4-helpers';

const STEER_G = 'УТОЧНЕНИЕ-QA4-GPT: в конце ответа добавь строку-маркер ПРИНЯТО-QA4-GPT';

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

test('gpt — уточнение на GPT-прокси', async ({ page }) => {
  test.setTimeout(540000);
  await setFlag(request, token, true);
  const { projectId, chatId } = await makeProjectChat(request, token, 'gptmain', 'gpt-6.2-luna');
  await openChat(page, token, projectId, chatId);

  await send(page, 'Посчитай сумму чисел в файле a.txt и напиши её словами.');
  await waitTurnActivity(page, request, token, chatId);
  await page.waitForTimeout(1500);
  await send(page, STEER_G);
  await page.waitForTimeout(4000);
  const pending = await pendingCards(page).count();
  console.log('GPT-PENDING-DURING', pending);
  await page.screenshot({ path: `${SHOTS}/qa4-gpt-during.png`, fullPage: true });

  await waitTurnDone(page, request, token, projectId, chatId, 480000);
  await page.waitForTimeout(3000);
  const feed = await page.locator('body').innerText();
  console.log('GPT-FEED-HAS-MARKER', feed.includes('ПРИНЯТО-QA4-GPT'));
  console.log('GPT-STATUS', await sessionStatus(request, token, projectId, chatId));
  await page.screenshot({ path: `${SHOTS}/qa4-gpt-after.png`, fullPage: true });

  const hist = await history(request, token, chatId);
  const steerEntries = hist.filter((h) => String(h.text ?? '').includes('УТОЧНЕНИЕ-QA4-GPT'));
  console.log('GPT-HISTORY-STEER-ENTRIES', steerEntries.length);
  console.log('GPT-HISTORY-KINDS', JSON.stringify(hist.map((h) => h.kind)));

  const passports = await turnPassports(request, token, chatId);
  console.log('GPT-PASSPORTS', JSON.stringify(passports.map((p) => ({
    outcome: p.outcome, steers: p.steersAccepted, restored: p.steersRestored, final: p.finalModel,
  }))));

  await page.reload();
  await page.waitForTimeout(7000);
  const bubbles = await steerBubbles(page, STEER_G).count();
  console.log('GPT-AFTER-RELOAD-BUBBLES', bubbles);
  await page.screenshot({ path: `${SHOTS}/qa4-gpt-reload.png`, fullPage: true });

  expect(pending, 'уточнение не встало в очередь').toBe(0);
  expect(feed.includes('ПРИНЯТО-QA4-GPT'), 'ответ учитывает уточнение').toBeTruthy();
  expect(steerEntries.length, 'одна запись уточнения').toBe(1);
  expect(bubbles, 'после F5 один баллон').toBe(1);
  expect(passports.filter((x) => Number(x.steersAccepted) > 0).length, 'принято ровно один раз').toBe(1);
});
