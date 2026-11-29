// QA-4 · сценарий 4, фаза A: ход с ПРИНЯТЫМ уточнением остаётся висеть —
// рестарт сервера делает Вера между прогонами (stop_stand/start_stand).
// Фаза B (проверка после рестарта) — steer-mid-turn-qa4-restart-b.qa.spec.ts.
// ВАЖНО: этот спек НЕ завершает ход и НЕ выключает флаг: ход должен остаться живым.

import { test, expect, type APIRequestContext } from '@playwright/test';
import {
  BASE, login, makeProjectChat, openChat, pendingCards, send, setFlag,
} from './steer-mid-turn-qa4-helpers';

const STEER_R = 'УТОЧНЕНИЕ-QA4-РЕСТАРТ: в конце ответа добавь строку-маркер ПРИНЯТО-ПОСЛЕ-РЕСТАРТА';

export { STEER_R };

test.describe.configure({ mode: 'serial' });
let request: APIRequestContext;
let token: string;

test.beforeAll(async ({ playwright }) => {
  request = await playwright.request.newContext({ baseURL: BASE });
  token = await login(request);
});

test('фаза A — запустить ход, принять уточнение, оставить висеть', async ({ page }) => {
  test.setTimeout(180000);
  await setFlag(request, token, true);
  const { projectId, chatId } = await makeProjectChat(request, token, 'live4r', 'sonnet');
  console.log('RESTART-A-CHAT', projectId, chatId);
  await openChat(page, token, projectId, chatId);

  await send(page, 'Прочитай файлы a.txt b.txt c.txt d.txt e.txt f.txt g.txt h.txt i.txt j.txt из корня проекта — каждый ОТДЕЛЬНЫМ вызовом инструмента чтения, не Bash-ом, и после каждого файла выписывай промежуточную сумму. В конце дай итоговую таблицу.');
  // Ждём первого события хода, шлём уточнение, убеждаемся, что оно принято (не в очереди).
  const { waitTurnActivity } = await import('./steer-mid-turn-qa4-helpers');
  await waitTurnActivity(page, request, token, chatId);
  await page.waitForTimeout(1500);
  await send(page, STEER_R);
  await page.waitForTimeout(6000);
  const pending = await pendingCards(page).count();
  console.log('RESTART-A-PENDING', pending);
  expect(pending, 'уточнение принято в ход до рестарта').toBe(0);
  // Ход остаётся работать: страница закрывается, но НЕ Стопим и НЕ ждём завершения.
});
