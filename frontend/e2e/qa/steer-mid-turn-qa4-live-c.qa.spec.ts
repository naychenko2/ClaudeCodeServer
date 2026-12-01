// QA-4 · сценарий 5 (критерий c7 на живом пути): сторонние провайдеры.
// Для каждого: умеет ли адаптер mid-turn (уточнение без очереди + учёт в том же ходе).
//   glm-5.3-flash  — сторонний API (api.z.ai, ключ в Local.json стенда);
//   qwen3.8-27b    — CLI-локаль (vLLM 192.168.7.83:18021 через claude CLI);
//   gpt-6.2-luna   — GPT-прокси Андрея (127.0.0.1:4141), если жив.

import { test, expect, type APIRequestContext } from '@playwright/test';
import {
  BASE, SHOTS, history, login, makeProjectChat, openChat, pendingCards, send,
  sessionStatus, setFlag, steerBubbles, turnPassports, waitTurnActivity, waitTurnDone,
} from './steer-mid-turn-qa4-helpers';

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

async function providerCase(page: import('@playwright/test').Page, tag: string, model: string, steerText: string, marker: string) {
  test.setTimeout(420000);
  await setFlag(request, token, true);
  const { projectId, chatId } = await makeProjectChat(request, token, tag, model);
  await openChat(page, token, projectId, chatId);
  const errors: string[] = [];
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });

  await send(page, 'Посчитай сумму чисел в файле a.txt и напиши её словами.');
  await waitTurnActivity(page, request, token, chatId);
  await page.waitForTimeout(1500);
  await send(page, steerText);
  await page.waitForTimeout(4000);
  const pending = await pendingCards(page).count();
  console.log(`${tag.toUpperCase()}-PENDING-DURING`, pending);
  await page.screenshot({ path: `${SHOTS}/qa4-${tag}-during.png`, fullPage: true });

  await waitTurnDone(page, request, token, projectId, chatId, 360000);
  await page.waitForTimeout(3000);
  const feed = await page.locator('body').innerText();
  console.log(`${tag.toUpperCase()}-FEED-HAS-MARKER`, feed.includes(marker));
  console.log(`${tag.toUpperCase()}-STATUS`, await sessionStatus(request, token, projectId, chatId));
  await page.screenshot({ path: `${SHOTS}/qa4-${tag}-after.png`, fullPage: true });

  const hist = await history(request, token, chatId);
  const steerEntries = hist.filter((h) => String(h.text ?? '').includes(steerText.split(':')[0]));
  console.log(`${tag.toUpperCase()}-HISTORY-STEER-ENTRIES`, steerEntries.length);
  console.log(`${tag.toUpperCase()}-HISTORY-KINDS`, JSON.stringify(hist.map((h) => h.kind)));

  const passports = await turnPassports(request, token, chatId);
  console.log(`${tag.toUpperCase()}-PASSPORTS`, JSON.stringify(passports.map((p) => ({
    outcome: p.outcome, steers: p.steersAccepted, restored: p.steersRestored, final: p.finalModel,
  }))));

  await page.reload();
  await page.waitForTimeout(7000);
  const bubbles = await steerBubbles(page, steerText).count();
  console.log(`${tag.toUpperCase()}-AFTER-RELOAD-BUBBLES`, bubbles);
  await page.screenshot({ path: `${SHOTS}/qa4-${tag}-reload.png`, fullPage: true });

  expect(pending, `${tag}: уточнение не встало в очередь`).toBe(0);
  expect(feed.includes(marker), `${tag}: ответ учитывает уточнение`).toBeTruthy();
  expect(steerEntries.length, `${tag}: одна запись уточнения`).toBe(1);
  expect(bubbles, `${tag}: после F5 один баллон`).toBe(1);
  const withSteers = passports.filter((x) => Number(x.steersAccepted) > 0);
  expect(withSteers.length, `${tag}: уточнение принято ровно один раз`).toBe(1);
}

test('glm — уточнение на стороннем API GLM', async ({ page }) => {
  await providerCase(page, 'glm', 'glm-5.3-flash',
    'УТОЧНЕНИЕ-QA4-GLM: в конце ответа добавь строку-маркер ПРИНЯТО-QA4-GLM', 'ПРИНЯТО-QA4-GLM');
});

test('qwen — уточнение на CLI-локали (vLLM qwen3.8-27b)', async ({ page }) => {
  await providerCase(page, 'qwen', 'qwen3.8-27b',
    'УТОЧНЕНИЕ-QA4-QWEN: в конце ответа добавь строку-маркер ПРИНЯТО-QA4-QWEN', 'ПРИНЯТО-QA4-QWEN');
});

test('gpt — уточнение на GPT-прокси (127.0.0.1:4141)', async ({ page }) => {
  await providerCase(page, 'gpt', 'gpt-6.2-luna',
    'УТОЧНЕНИЕ-QA4-GPT: в конце ответа добавь строку-маркер ПРИНЯТО-QA4-GPT', 'ПРИНЯТО-QA4-GPT');
});
