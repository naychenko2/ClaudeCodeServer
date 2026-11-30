// QA-4 · прогрев CLI-локали (vLLM qwen3.8-27b): холодный первый ход с большим промптом
// идёт минуты — греем коротким ходом, чтобы основной прогон с уточнением уложился в потолок.

import { test, expect, type APIRequestContext } from '@playwright/test';
import {
  BASE, login, makeProjectChat, openChat, send, setFlag, waitTurnActivity, waitTurnDone,
} from './steer-mid-turn-qa4-helpers';

test.describe.configure({ mode: 'serial' });
let request: APIRequestContext;
let token: string;

test.beforeAll(async ({ playwright }) => {
  request = await playwright.request.newContext({ baseURL: BASE });
  token = await login(request);
});

test('прогрев qwen — короткий ход', async ({ page }) => {
  test.setTimeout(540000);
  await setFlag(request, token, true);
  const { projectId, chatId } = await makeProjectChat(request, token, 'qwenwarm', 'qwen3.8-27b');
  console.log('QWEN-WARM-CHAT', projectId, chatId);
  await openChat(page, token, projectId, chatId);
  await send(page, 'Ответь одним словом: готово.');
  await waitTurnActivity(page, request, token, chatId);
  await waitTurnDone(page, request, token, projectId, chatId, 480000);
  const { history } = await import('./steer-mid-turn-qa4-helpers');
  const hist = await history(request, token, chatId);
  console.log('QWEN-WARM-KINDS', JSON.stringify(hist.map((h) => h.kind)));
  expect(hist.some((h) => h.kind === 'result'), 'прогревочный ход завершился').toBeTruthy();
});
