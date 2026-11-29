// QA-4 · сценарий 4, фаза B: после рестарта сервера посреди хода с принятым уточнением.
// Ожидания: уточнение не повторилось (одна запись) и не исчезло молча; ход завершается
// (auto-resume), ответ учитывает уточнение; после F5 без дублей.

import { test, expect, type APIRequestContext } from '@playwright/test';
import {
  BASE, SHOTS, history, login, openChat, pendingCards, sessionStatus, setFlag,
  steerBubbles, turnPassports, waitFor,
} from './steer-mid-turn-qa4-helpers';

const STEER_R = 'УТОЧНЕНИЕ-QA4-РЕСТАРТ: в конце ответа добавь строку-маркер ПРИНЯТО-ПОСЛЕ-РЕСТАРТА';
const PROJECT_ID = '7bc0acd5-8169-4121-b087-9ec81addcb1e';
const CHAT_ID = '19eb53be-41fa-4adb-a32a-c34181a5bc07';

test.describe.configure({ mode: 'serial' });
let request: APIRequestContext;
let token: string;

test.beforeAll(async ({ playwright }) => {
  request = await playwright.request.newContext({ baseURL: BASE });
  token = await login(request);
});

test.afterAll(async () => {
  try { await setFlag(request, token, false); } catch { /* стенд могли погасить */ }
  await request?.dispose();
});

test('фаза B — после рестарта уточнение не повторилось и не исчезло', async ({ page }) => {
  test.setTimeout(420000);
  await setFlag(request, token, true);

  // Auto-resume возобновляет ход после старта (WarmupSeconds 15) — ждём завершения.
  await waitFor('turn-done-after-restart', async () => {
    const st = (await sessionStatus(request, token, PROJECT_ID, CHAT_ID)).toLowerCase();
    return st === 'active' || st === 'finished';
  }, 360000, 5000);

  await openChat(page, token, PROJECT_ID, CHAT_ID);
  await page.waitForTimeout(4000);

  const hist = await history(request, token, CHAT_ID);
  const steerEntries = hist.filter((h) => String(h.text ?? '').includes('УТОЧНЕНИЕ-QA4-РЕСТАРТ'));
  console.log('RESTART-B-HISTORY-KINDS', JSON.stringify(hist.map((h) => h.kind)));
  console.log('RESTART-B-STEER-ENTRIES', steerEntries.length);
  console.log('RESTART-B-PENDING', await pendingCards(page).count());

  const feed = await page.locator('body').innerText();
  console.log('RESTART-B-FEED-HAS-MARKER', feed.includes('ПРИНЯТО-ПОСЛЕ-РЕСТАРТА'));
  await page.screenshot({ path: `${SHOTS}/qa4-restart-b-after.png`, fullPage: true });

  const passports = await turnPassports(request, token, CHAT_ID);
  console.log('RESTART-B-PASSPORTS', JSON.stringify(passports.map((p) => ({
    outcome: p.outcome, steers: p.steersAccepted, restored: p.steersRestored,
    rep: p.steersReplayed, lost: p.steersLost, dur: p.durationSeconds,
  }))));

  // F5: без дублей.
  await page.reload();
  await page.waitForTimeout(8000);
  const bubbles = await steerBubbles(page, STEER_R).count();
  const histAfter = await history(request, token, CHAT_ID);
  console.log('RESTART-B-AFTER-RELOAD-BUBBLES', bubbles);
  console.log('RESTART-B-AFTER-RELOAD-STEER-ENTRIES',
    histAfter.filter((h) => String(h.text ?? '').includes('УТОЧНЕНИЕ-QA4-РЕСТАРТ')).length);
  await page.screenshot({ path: `${SHOTS}/qa4-restart-b-reload.png`, fullPage: true });

  expect(steerEntries.length, 'уточнение не повторилось и не исчезло: ровно одна запись').toBe(1);
  expect(bubbles, 'после F5 один баллон уточнения').toBe(1);
  expect(await pendingCards(page).count(), 'очередь пуста').toBe(0);
  expect(feed.includes('ПРИНЯТО-ПОСЛЕ-РЕСТАРТА'), 'ответ после рестарта учитывает уточнение').toBeTruthy();
});
