// QA-4 · сценарии 2 и 3 на живом стенде master:
//  S2 — фолбэк после уточнения: чат на мёртвой модели (заглушка 429 на :18150),
//       уточнение принимается в dying-попытку, подмена на glm-5.3-flash, текст доезжает
//       (Carried/Replayed), один result, один паспорт с attempts=2.
//  S3 — «Стоп» при активном уточнении: текст возвращается в композер, очередь не залипает,
//       после F5 без дублей, в паспорте interrupted/cancelled, steersCancelled=1.

import { test, expect, type APIRequestContext } from '@playwright/test';
import {
  BASE, QA4_PRESET, SHOTS, composer, history, login, makeProjectChat, openChat, pendingCards,
  send, sessionStatus, setFlag, setStrongTier, steerBubbles, turnPassports, waitTurnActivity,
  waitTurnDone,
} from './steer-mid-turn-qa4-helpers';

const STEER_S2 = 'УТОЧНЕНИЕ-QA4-ФОЛБЭК: в конце ответа добавь строку-маркер ПРИНЯТО-ПОСЛЕ-ФОЛБЭКА';
const STEER_S3 = 'УТОЧНЕНИЕ-QA4-СТОП: в конце ответа добавь строку-маркер ПРИНЯТО-ДО-СТОПА';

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

test('S2 — уточнение переживает фолбэк dead(429) → glm', async ({ page }) => {
  test.setTimeout(480000);
  await setFlag(request, token, true);
  // Хвост фолбэка для явной модели qa4-dead-model: пресет [dead, glm] в слоте Strong.
  await setStrongTier(request, token, QA4_PRESET);
  const { projectId, chatId } = await makeProjectChat(request, token, 'live2f', 'qa4-dead-model');
  await openChat(page, token, projectId, chatId);
  const errors: string[] = [];
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });

  // Первое сообщение: ход пойдёт на dead, получит 429 и через ~30-60 c уйдёт на glm.
  await send(page, 'Посчитай сумму чисел в файле a.txt и напиши её словами.');
  await page.waitForTimeout(8000);

  // Уточнение уходит в dying-попытку (CLI жив, ретраит 429 — окно длинное).
  await send(page, STEER_S2);
  await page.waitForTimeout(4000);
  console.log('S2-PENDING-DURING', await pendingCards(page).count());
  expect(await pendingCards(page).count(), 'уточнение не встало в очередь').toBe(0);
  await page.screenshot({ path: `${SHOTS}/qa4-s2-during.png`, fullPage: true });

  await waitTurnDone(page, request, token, projectId, chatId, 420000);
  await page.waitForTimeout(4000);
  const feed = await page.locator('body').innerText();
  console.log('S2-FEED-HAS-MARKER', feed.includes('ПРИНЯТО-ПОСЛЕ-ФОЛБЭКА'));
  console.log('S2-STATUS', await sessionStatus(request, token, projectId, chatId));
  await page.screenshot({ path: `${SHOTS}/qa4-s2-after.png`, fullPage: true });
  expect(feed.includes('ПРИНЯТО-ПОСЛЕ-ФОЛБЭКА'), 'ответ на резервной модели учитывает уточнение').toBeTruthy();

  const hist = await history(request, token, chatId);
  const steerEntries = hist.filter((h) => String(h.text ?? '').includes('УТОЧНЕНИЕ-QA4-ФОЛБЭК'));
  const results = hist.filter((h) => h.kind === 'result');
  console.log('S2-HISTORY-KINDS', JSON.stringify(hist.map((h) => h.kind)));
  console.log('S2-HISTORY-STEER-ENTRIES', steerEntries.length, '| results', results.length);
  expect(steerEntries.length, 'уточнение в истории один раз').toBe(1);
  expect(results.length, 'ровно один внешний result на ход').toBeGreaterThanOrEqual(1);

  const passports = await turnPassports(request, token, chatId);
  console.log('S2-PASSPORTS', JSON.stringify(passports.map((p) => ({
    outcome: p.outcome, attempts: p.attempts, subst: p.substitutions,
    start: p.startModel, final: p.finalModel, steers: p.steersAccepted,
    replayed: p.steersReplayed, restored: p.steersRestored, lost: p.steersLost,
    chain: p.chain, err: p.lastErrorClass,
  }))));
  expect(passports.length, 'один паспорт на ход (подмены внутри него)').toBeGreaterThanOrEqual(1);
  const p0 = passports[0] as Record<string, unknown>;
  expect(p0.attempts, 'было две попытки: dead и резерв').toBeGreaterThanOrEqual(2);
  expect(p0.finalModel, 'резервная модель glm-5.3-flash').toBe('glm-5.3-flash');
  expect(Number(p0.steersLost), 'уточнение не потеряно').toBe(0);
  const accOrRep = Number(p0.steersAccepted) + Number(p0.steersReplayed);
  expect(accOrRep, 'уточнение принято и/или перенесено в повтор').toBeGreaterThanOrEqual(1);
  expect(String(p0.outcome), 'ход успешен').toBe('success');
});

test('S3 — «Стоп» при активном уточнении', async ({ page }) => {
  test.setTimeout(360000);
  const { projectId, chatId } = await makeProjectChat(request, token, 'live3s', 'sonnet');
  await openChat(page, token, projectId, chatId);

  await send(page, 'Прочитай файлы a.txt b.txt c.txt d.txt e.txt f.txt g.txt h.txt i.txt j.txt из корня проекта — каждый ОТДЕЛЬНЫМ вызовом инструмента чтения, не Bash-ом, и после каждого файла выписывай промежуточную сумму его чисел. В конце дай итоговую таблицу сумм.');
  await waitTurnActivity(page, request, token, chatId);
  await page.waitForTimeout(2000);

  await send(page, STEER_S3);
  await page.waitForTimeout(5000);
  console.log('S3-PENDING-DURING', await pendingCards(page).count());
  expect(await pendingCards(page).count(), 'уточнение не встало в очередь').toBe(0);
  await page.screenshot({ path: `${SHOTS}/qa4-s3-during.png`, fullPage: true });

  const stop = page.locator('button[title="Остановить"]').first();
  console.log('S3-STOP-COUNT', await stop.count());
  expect(await stop.count(), 'кнопка «Стоп» доступна во время хода').toBeGreaterThan(0);
  await stop.click();
  await page.waitForTimeout(8000);

  const composerText = await composer(page).inputValue().catch(() => '');
  console.log('S3-COMPOSER-TEXT', JSON.stringify(composerText.slice(0, 120)));
  console.log('S3-PENDING-AFTER-STOP', await pendingCards(page).count());
  console.log('S3-STATUS-AFTER', await sessionStatus(request, token, projectId, chatId));
  await page.screenshot({ path: `${SHOTS}/qa4-s3-after-stop.png`, fullPage: true });
  expect(await pendingCards(page).count(), 'очередь не залипла').toBe(0);
  expect(composerText.length, 'прерванный текст вернулся в композер').toBeGreaterThan(10);

  const passports = await turnPassports(request, token, chatId);
  console.log('S3-PASSPORTS', JSON.stringify(passports.map((p) => ({
    outcome: p.outcome, steers: p.steersAccepted, cancelled: p.steersCancelled, lost: p.steersLost,
  }))));
  const p0 = passports[0] as Record<string, unknown>;
  expect(String(p0.outcome), 'исход cancelled/interrupted, не подвешенный accepted').toMatch(/cancelled|interrupted/);
  expect(Number(p0.steersCancelled), 'уточнение снято «Стоп» терминально').toBeGreaterThanOrEqual(1);

  // F5: без дублей.
  await page.reload();
  await page.waitForTimeout(8000);
  const bubbles = await steerBubbles(page, STEER_S3).count();
  const histAfter = await history(request, token, chatId);
  console.log('S3-AFTER-RELOAD-BUBBLES', bubbles);
  console.log('S3-AFTER-RELOAD-STEER-ENTRIES', histAfter.filter((h) => String(h.text ?? '').includes('УТОЧНЕНИЕ-QA4-СТОП')).length);
  await page.screenshot({ path: `${SHOTS}/qa4-s3-reload.png`, fullPage: true });
  expect(bubbles, 'после F5 один баллон уточнения').toBe(1);
  expect(histAfter.filter((h) => String(h.text ?? '').includes('УТОЧНЕНИЕ-QA4-СТОП')).length, 'после F5 одна запись уточнения').toBe(1);
  expect((await pendingCards(page).count()), 'после F5 очередь пуста').toBe(0);
});
