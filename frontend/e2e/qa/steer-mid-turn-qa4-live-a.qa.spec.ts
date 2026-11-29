// QA-4 · сценарий 1: Claude (подписка, основной путь), живой прогон.
// 1a — уточнение во время цепочки tool-вызовов; 1b — уточнение во время генерации текста.
// Проверяем: не в очереди, ответ учитывает, один баллон, после F5 один баллон/одна запись,
// второй ход не запускается, паспорта: один ход.

import { test, expect, type APIRequestContext } from '@playwright/test';
import {
  BASE, SHOTS, history, login, makeProjectChat, openChat, pendingCards, send,
  sessionStatus, setFlag, steerBubbles, stopButton, turnPassports,
  waitTurnActivity, waitTurnDone,
} from './steer-mid-turn-qa4-helpers';

const STEER_A = 'УТОЧНЕНИЕ-QA4-ИНСТРУМЕНТЫ: в самом конце ответа добавь отдельной строкой маркер ПРИНЯТО-УТОЧНЕНИЕ-QA4A';
const STEER_B = 'УТОЧНЕНИЕ-QA4-ТЕКСТ: в конце добавь отдельный абзац про Гольфстрим';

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

test('1a — уточнение во время tool-вызовов на живом Claude', async ({ page }) => {
  test.setTimeout(360000);
  await setFlag(request, token, true);
  // Явная модель sonnet: чат идёт на нативный Claude по подписке (~/.claude),
  // слот Strong (пресет QA4) на явную модель не влияет.
  const { projectId, chatId } = await makeProjectChat(request, token, 'live1a', 'sonnet');
  await openChat(page, token, projectId, chatId);
  const errors: string[] = [];
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('pageerror', (e) => errors.push(String(e)));

  await send(page, 'Прочитай файлы a.txt b.txt c.txt d.txt e.txt f.txt g.txt h.txt i.txt j.txt из корня проекта — каждый ОТДЕЛЬНЫМ вызовом инструмента чтения, не Bash-ом, и после каждого файла выписывай промежуточную сумму его чисел. В конце дай итоговую таблицу сумм.');
  await waitTurnActivity(page, request, token, chatId);
  await page.waitForTimeout(2000);

  // Окно хода открыто: уточнение должно приняться без очереди.
  await send(page, STEER_A);
  await page.waitForTimeout(5000);
  console.log('S1A-PENDING-DURING', await pendingCards(page).count());
  console.log('S1A-STEER-VISIBLE-DURING', (await page.locator('body').innerText()).includes('УТОЧНЕНИЕ-QA4-ИНСТРУМЕНТЫ'));
  await page.screenshot({ path: `${SHOTS}/qa4-s1a-during.png`, fullPage: true });
  expect(await pendingCards(page).count(), 'уточнение не встало в очередь').toBe(0);

  await waitTurnDone(page, request, token, projectId, chatId, 300000);
  await page.waitForTimeout(3000);
  const feed = await page.locator('body').innerText();
  console.log('S1A-STATUS', await sessionStatus(request, token, projectId, chatId));
  console.log('S1A-FEED-HAS-MARKER', feed.includes('ПРИНЯТО-УТОЧНЕНИЕ-QA4A'));
  await page.screenshot({ path: `${SHOTS}/qa4-s1a-after.png`, fullPage: true });

  const hist = await history(request, token, chatId);
  const steerEntries = hist.filter((h) => String(h.text ?? '').includes('УТОЧНЕНИЕ-QA4-ИНСТРУМЕНТЫ'));
  const results = hist.filter((h) => h.kind === 'result' || h.kind === 'assistant' && String(h.text ?? '').length > 0);
  console.log('S1A-HISTORY-KINDS', JSON.stringify(hist.map((h) => h.kind)));
  console.log('S1A-HISTORY-STEER-ENTRIES', steerEntries.length);
  console.log('S1A-HISTORY-RESULT-LIKE', results.length);

  expect(feed.includes('ПРИНЯТО-УТОЧНЕНИЕ-QA4A'), 'ответ учитывает уточнение (эхо-маркер)').toBeTruthy();
  expect(steerEntries.length, 'в истории одна запись уточнения').toBe(1);

  const passports = await turnPassports(request, token, chatId);
  console.log('S1A-PASSPORTS', JSON.stringify(passports.map((p) => ({ outcome: p.outcome, attempts: p.attempts, steers: p.steersAccepted, model: p.finalModel, cost: p.totalCostUsd }))));
  // Restore-хвост (доставка не доказана по транскрипту) допустим: это гарантия доставки,
  // а не «уточнение стало новым ходом». Запрещено другое: ДВА принятия и полноформатный
  // ход-дубль с уточнением как user-очередью.
  const withSteers = passports.filter((x) => Number(x.steersAccepted) > 0);
  console.log('S1A-PASSPORTS-WITH-STEERS', withSteers.length, '| total', passports.length);
  expect(withSteers.length, 'уточнение принято ровно один раз (не дублировано)').toBe(1);
  expect(passports.length, 'не больше одного restore-хвоста').toBeLessThanOrEqual(2);
  expect(Number((passports[0] as Record<string, unknown>).steersAccepted), 'паспорт: уточнение принято в том же ходе').toBe(1);

  // F5: один баллон, одна запись.
  await page.reload();
  await page.waitForTimeout(8000);
  const bubbles = await steerBubbles(page, STEER_A).count();
  const histAfter = await history(request, token, chatId);
  console.log('S1A-AFTER-RELOAD-BUBBLES', bubbles);
  console.log('S1A-AFTER-RELOAD-STEER-ENTRIES', histAfter.filter((h) => String(h.text ?? '').includes('УТОЧНЕНИЕ-QA4-ИНСТРУМЕНТЫ')).length);
  await page.screenshot({ path: `${SHOTS}/qa4-s1a-reload.png`, fullPage: true });
  expect(bubbles, 'после F5 один баллон уточнения').toBe(1);
  expect(histAfter.filter((h) => String(h.text ?? '').includes('УТОЧНЕНИЕ-QA4-ИНСТРУМЕНТЫ')).length, 'после F5 одна запись').toBe(1);
  expect(errors.filter((e) => e.includes('invoke')), 'хаб-вызовы без ошибок').toEqual([]);
});

test('1b — уточнение во время генерации текста на живом Claude', async ({ page }) => {
  test.setTimeout(360000);
  const { projectId, chatId } = await makeProjectChat(request, token, 'live1b', 'sonnet', false);
  await openChat(page, token, projectId, chatId);

  await send(page, 'Напиши развёрнутое эссе примерно на 1200 слов о морских течениях и их влиянии на климат планеты. Пиши очень подробно, с подзаголовками, не сокращай.');
  // Ловим момент, когда генерация уже стримит текст (первый элемент хода в ленте),
  // и шлём уточнение с минимальной задержкой — ход ещё идёт.
  await waitTurnActivity(page, request, token, chatId);
  await page.waitForTimeout(2000);
  await send(page, STEER_B);
  await page.waitForTimeout(5000);
  console.log('S1B-PENDING-DURING', await pendingCards(page).count());
  expect(await pendingCards(page).count(), 'уточнение не встало в очередь').toBe(0);
  await page.screenshot({ path: `${SHOTS}/qa4-s1b-during.png`, fullPage: true });

  await waitTurnDone(page, request, token, projectId, chatId, 300000);
  await page.waitForTimeout(3000);
  const feed = (await page.locator('body').innerText()).toLowerCase();
  console.log('S1B-FEED-HAS-GULFSTREAM', feed.includes('гольфстрим'));
  await page.screenshot({ path: `${SHOTS}/qa4-s1b-after.png`, fullPage: true });
  expect(feed.includes('гольфстрим'), 'ответ учитывает уточнение (абзац про Гольфстрим)').toBeTruthy();

  const hist = await history(request, token, chatId);
  const steerEntries = hist.filter((h) => String(h.text ?? '').includes('УТОЧНЕНИЕ-QA4-ТЕКСТ'));
  console.log('S1B-HISTORY-STEER-ENTRIES', steerEntries.length);
  expect(steerEntries.length, 'одна запись уточнения').toBe(1);

  const passports = await turnPassports(request, token, chatId);
  console.log('S1B-PASSPORTS', passports.length, JSON.stringify(passports.map((p) => ({ outcome: p.outcome, steers: p.steersAccepted }))));
  const withSteersB = passports.filter((x) => Number(x.steersAccepted) > 0);
  expect(withSteersB.length, 'уточнение принято ровно один раз').toBe(1);
  expect(passports.length, 'restore-хвост допустим не больше одного').toBeLessThanOrEqual(2);

  await page.reload();
  await page.waitForTimeout(8000);
  const bubbles = await steerBubbles(page, STEER_B).count();
  console.log('S1B-AFTER-RELOAD-BUBBLES', bubbles);
  await page.screenshot({ path: `${SHOTS}/qa4-s1b-reload.png`, fullPage: true });
  expect(bubbles, 'после F5 один баллон').toBe(1);
  expect((await stopButton(page).count()), 'кнопки Стоп нет — ход завершён').toBe(0);
});
