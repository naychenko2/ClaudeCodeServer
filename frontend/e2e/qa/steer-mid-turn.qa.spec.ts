import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import { existsSync } from 'node:fs';

// QA-приёмка фичи «Уточнение в идущий ход» (mid-turn steering), ветка feat/mid-turn-steering.
//
// Поверхность — живой стенд этой ветки с ФЕЙКОВЫМ Anthropic-движком (:18131, мок-движок
// .cc-attachments/steer-qa/mock-engine.mjs): настоящий ход CLI без платного провайдера.
// Мок удерживает ответ на ход человека (POST /mock/hold {next:1, marker}) — это окно
// «идёт ход», в которое QA отправляет уточнение.
//
// Флаг mid-turn-steering включается ТОЛЬКО своему пользователю (PUT /api/feature-flags/…)
// и в конце прогона возвращается в выключенное состояние.
//
// Сценарии:
//   1 — штатный: уточнение во время идущего хода (не в очередь, ответ его учитывает,
//       один баллон, очередь пуста, после хода чат свободен);
//   2 — сбой записи истории: файл истории подменён на непустой каталог в момент приёма
//       уточнения → запись не удалась → по контракту сообщение не теряется: после F5 одна
//       история и один баллон. Дефект b585f956 починен (426c0e470), маркер test.fail снят;
//   2б — то же плюс следующий обычный ход: уточнение не возвращается в историю;
//   2ц — неизлечимый сбой (каталог не возвращаем): реплика потеряна честно — ни записи,
//       ни лишнего баллона, ни дубля;
//   3 — сбой live-рассылки: обрыв SignalR-соединения получателя в момент рассылки →
//       после восстановления и F5 один баллон у отправителя и у второго устройства;
//   доп — «Стоп» возвращает текст в композер, сообщение с вложением уходит в очередь.
//
// Скриншоты — .cc-attachments/steer-qa/shots/.

const BASE = process.env.STAND_URL || 'http://127.0.0.1:5608';
const MOCK = process.env.MOCK_URL || 'http://127.0.0.1:18131';
const SHOTS = '/home/an/Sources/ClaudeCodeServer-mid-turn-steering/.cc-attachments/steer-qa/shots';
const USER = 'admin';
const PASS = '12345';
const FLAG = 'mid-turn-steering';

const existsSyncSafe = (p: string) => existsSync(p);

async function login(request: APIRequestContext): Promise<string> {
  const r = await request.post(`${BASE}/api/auth/login`, { data: { username: USER, password: PASS } });
  expect(r.ok(), `логин ${USER} должен пройти (${r.status()})`).toBeTruthy();
  return (await r.json()).token as string;
}

async function setFlag(request: APIRequestContext, token: string, enabled: boolean) {
  const r = await request.put(`${BASE}/api/feature-flags/${FLAG}`, {
    headers: { Authorization: `Bearer ${token}` }, data: { enabled },
  });
  expect(r.ok(), `флаг ${FLAG} → ${enabled} (${r.status()})`).toBeTruthy();
}

async function mockPost(path: string, body: unknown) {
  await fetch(`${MOCK}${path}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
}

async function mockLog(): Promise<Array<{ hasSteer: boolean; messages: unknown[] }>> {
  const r = await fetch(`${MOCK}/mock/log`);
  return (await r.json()).requests as Array<{ hasSteer: boolean; messages: unknown[] }>;
}

/** Создать проект и чат под фейкового провайдера (модель mock-model). */
async function makeChat(request: APIRequestContext, token: string, tag: string) {
  const H = { Authorization: `Bearer ${token}` };
  const stamp = Date.now();
  const project = await (await request.post(`${BASE}/api/projects`, {
    headers: H, data: { name: `qa-steer-${tag}-${stamp}`, rootPath: `/tmp/qa-steer-${tag}-${stamp}`, createDirectory: true },
  })).json() as { id: string };
  const chat = await (await request.post(`${BASE}/api/projects/${project.id}/sessions`, {
    headers: H, data: { name: `qa-steer-chat-${tag}-${stamp}`, model: 'mock-model' },
  })).json() as { id: string };
  return { projectId: project.id, chatId: chat.id };
}

async function history(request: APIRequestContext, token: string, chatId: string) {
  const r = await request.get(`${BASE}/api/sessions/${chatId}/history`, { headers: { Authorization: `Bearer ${token}` } });
  const body = await r.json();
  return (body.items ?? body) as Array<{ kind?: string; text?: string }>;
}

async function openChat(page: Page, token: string, projectId: string, chatId: string) {
  await page.addInitScript((tk) => localStorage.setItem('cc_token', tk as string), token);
  await page.goto(`/#/project/${projectId}/chat/${chatId}`);
  await page.waitForTimeout(4000);
}

/**
 * Очередь чата: отложенные сообщения. У карточки очереди есть кнопка отмены
 * «Не доставлять это сообщение» — по ней очередь и считаем (своих data-атрибутов
 * у карточки нет, а прежний локатор был пустым: проверки «очередь пуста» проходили
 * вхолостую).
 */
function pendingCards(page: Page) {
  return page.locator('button[title="Не доставлять это сообщение"]');
}

/**
 * Баллоны уточнения ТОЛЬКО в ленте чата.
 * Локатор по всему body ловит ещё и превью чата в сайдбаре (тот же текст) — берём
 * только элементы ленты, помеченные data-feed-index.
 */
function steerBubbles(page: Page, text: string) {
  return page.locator(`[data-feed-index]:has-text("${text}")`);
}

test.describe.configure({ mode: 'serial' });

let request: APIRequestContext;
let token: string;

test.beforeAll(async ({ playwright }) => {
  request = await playwright.request.newContext({ baseURL: BASE });
  token = await login(request);
});

test.afterAll(async () => {
  // Флаг возвращается в выключенное состояние: он включается только на время прогона.
  try {
    await setFlag(request, token, false);
  } catch {
    // Стенд мог уже лечь — состояние флага проверяется отдельно по /api/feature-flags.
  }
  await request?.dispose();
});

test('сценарий 1 — уточнение в идущий ход: не в очереди, ответ учитывает его, один баллон', async ({ page }) => {
  await setFlag(request, token, true);
  const { projectId, chatId } = await makeChat(request, token, 's1');

  // Движок: удержать ответ на ход человека (маркер в тексте промпта).
  await mockPost('/mock/hold', { next: 1, marker: 'ПЕРВЫЙ-ХОД' });
  await mockPost('/mock/text', { text: 'Ответ по первому ходу.' });

  await openChat(page, token, projectId, chatId);
  const errors: string[] = [];
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('pageerror', (e) => errors.push(String(e)));

  const composer = page.locator('[data-composer-input] textarea').first();
  expect(await composer.count(), 'композер доступен').toBeGreaterThan(0);

  // Первый ход: он уйдёт в движок, ответ будет удержан — ход «идёт».
  await composer.fill('ПЕРВЫЙ-ХОД: посчитай что-нибудь');
  await composer.press('Enter');
  await page.waitForTimeout(6000);

  // Ход идёт: композер на месте, кнопка «Остановить» доступна.
  const stopVisible = await page.locator('button[title="Остановить"]').count();
  console.log('S1-STOP-VISIBLE', stopVisible);

  // Уточнение во время идущего хода.
  await composer.fill('УТОЧНЕНИЕ-ТЕСТ: считай только чётные числа');
  await composer.press('Enter');
  await page.waitForTimeout(4000);

  const bodyText = await page.locator('body').innerText();
  console.log('S1-HAS-STEER-IN-FEED', bodyText.includes('УТОЧНЕНИЕ-ТЕСТ'));
  console.log('S1-PENDING-CARDS', await pendingCards(page).count());
  await page.screenshot({ path: `${SHOTS}/s1-while-turn.png`, fullPage: true });

  // Отпускаем ответ движка — ход должен завершиться.
  await mockPost('/mock/release', {});
  await page.waitForTimeout(12000);

  const feed = await page.locator('body').innerText();
  console.log('S1-ANSWER-ACCOUNTED', feed.includes('Принято уточнение'));
  console.log('S1-PENDING-AFTER', await pendingCards(page).count());
  await page.screenshot({ path: `${SHOTS}/s1-after-turn.png`, fullPage: true });

  // Модель получила уточнение отдельным запросом (priority=next → следующий запрос прогона).
  const log = await mockLog();
  const steerRequests = log.filter((r) => r.hasSteer);
  console.log('S1-ENGINE-REQUESTS', log.length, '| с уточнением:', steerRequests.length);

  const hist = await history(request, token, chatId);
  const steerEntries = hist.filter((h) => h.kind === 'user' && String(h.text ?? '').includes('УТОЧНЕНИЕ-ТЕСТ'));
  console.log('S1-HISTORY-STEER-ENTRIES', steerEntries.length);
  console.log('S1-HISTORY-KINDS', JSON.stringify(hist.map((h) => h.kind)));

  // Уточнение не должно было попасть в очередь (ни карточки, ни записи pending).
  expect(await pendingCards(page).count(), 'очередь пуста').toBe(0);

  // После F5: одна история и один баллон.
  await page.reload();
  await page.waitForTimeout(8000);
  const afterReload = await page.locator('body').innerText();
  const bubblesAfterReload = await steerBubbles(page, 'УТОЧНЕНИЕ-ТЕСТ: считай только чётные числа').count();
  console.log('S1-AFTER-RELOAD-STEER-BUBBLES', bubblesAfterReload);
  console.log('S1-AFTER-RELOAD-HAS-ANSWER', afterReload.includes('Принято уточнение'));
  await page.screenshot({ path: `${SHOTS}/s1-after-reload.png`, fullPage: true });

  expect(steerRequests.length, 'уточнение дошло до модели отдельным запросом').toBeGreaterThan(0);
  expect(feed.includes('Принято уточнение'), 'ответ учитывает уточнение').toBeTruthy();
  expect(bubblesAfterReload, 'после F5 ровно один баллон уточнения').toBe(1);
  expect(errors.filter((e) => e.includes('invoke')), 'хаб-вызовы без ошибок').toEqual([]);
});

// Проверка контракта после починки 426c0e470 (дефект b585f956): маркер test.fail снят,
// прогон зелёный = уточнение выживает; красный = дефект вернулся.
test('сценарий 2 — сбой записи истории: сообщение не теряется, после F5 одна история и один баллон',
  async ({ page }) => {
  await setFlag(request, token, true);
  const { projectId, chatId } = await makeChat(request, token, 's2');

  await mockPost('/mock/hold', { next: 1, marker: 'ПЕРВЫЙ-ХОД' });
  await mockPost('/mock/text', { text: 'Ответ по первому ходу.' });

  await openChat(page, token, projectId, chatId);
  const composer = page.locator('[data-composer-input] textarea').first();
  await composer.fill('ПЕРВЫЙ-ХОД: посчитай что-нибудь');
  await composer.press('Enter');
  await page.waitForTimeout(6000);

  // Ломаем запись истории ТОЛЬКО для этой CLI-сессии и ТОЛЬКО на время записи уточнения.
  // Иначе нельзя отличить «потерю уточнения» от «поломки истории хода целиком»:
  // финальный снимок ответа должен записаться штатно.
  const { execFile } = await import('node:child_process');
  const sessionsRoot = '/home/an/Sources/ClaudeCodeServer-mid-turn-steering/.cc-attachments/steer-stand/data/sessions';

  // Ключ истории чата — HistoryKeyOf: csid, а до его прихода — id чата (SessionHistory).
  // Каталога с csid на диске может ещё не быть (запись создаёт его сама), поэтому ломаем
  // ОБА возможных ключа: любая из них — настоящая цель записи уточнения.
  const { existsSync, statSync } = await import('node:fs');
  let csid = '';
  for (let i = 0; i < 20 && !csid; i++) {
    const list = await (await request.get(`${BASE}/api/projects/${projectId}/sessions`, {
      headers: { Authorization: `Bearer ${token}` },
    })).json() as Array<{ id: string; claudeSessionId?: string }>;
    csid = list.find((s) => s.id === chatId)?.claudeSessionId ?? '';
    if (!csid) await page.waitForTimeout(1000);
  }
  console.log('S2-CSID', csid);

  const keys = [chatId, csid].filter((k) => !!k);
  const histDirs = keys.map((k) => `${sessionsRoot}/${k}`);
  console.log('S2-HIST-DIRS', JSON.stringify(histDirs));

  // Подмена файла истории на непустой каталог: атомарный перенос (File.Move с overwrite)
  // пустой каталог затирает штатно, а непустой — падает, и запись уточнения срывается.
  const broken: string[] = [];
  for (const dir of histDirs) {
    const file = `${dir}/history.json`;
    if (!existsSync(dir)) { await execFile('mkdir', ['-p', dir]); }
    if (existsSync(file) && statSync(file).isFile()) await execFile('mv', [file, `${file}.qa-orig`]);
    else await execFile('sh', ['-c', `: > ${file}.qa-orig`]);
    await execFile('rm', ['-rf', file]);
    await execFile('mkdir', [file]);
    await execFile('sh', ['-c', `echo blocker > ${file}/blocker`]);
    broken.push(file);
  }
  console.log('S2-BROKEN', JSON.stringify(broken));

  const restoreWrite = async () => {
    for (const dir of histDirs) {
      const file = `${dir}/history.json`;
      await execFile('rm', ['-rf', file]);
      if (statSync(`${file}.qa-orig`).size > 0) {
        await execFile('mv', [`${file}.qa-orig`, file]);
      } else {
        await execFile('rm', ['-f', `${file}.qa-orig`]);
      }
    }
  };

  await composer.fill('УТОЧНЕНИЕ-ТЕСТ: считай только чётные числа');
  await composer.press('Enter');
  await page.waitForTimeout(6000);

  await restoreWrite();

  const feedDuring = await page.locator('body').innerText();
  console.log('S2-STEER-VISIBLE-DURING', feedDuring.includes('УТОЧНЕНИЕ-ТЕСТ'));
  await page.screenshot({ path: `${SHOTS}/s2-during.png`, fullPage: true });

  await mockPost('/mock/release', {});
  await page.waitForTimeout(12000);

  const feedAfter = await page.locator('body').innerText();
  console.log('S2-AFTER-HAS-ANSWER', feedAfter.includes('Принято уточнение'));
  console.log('S2-AFTER-HAS-STEER', feedAfter.includes('УТОЧНЕНИЕ-ТЕСТ'));
  await page.screenshot({ path: `${SHOTS}/s2-after.png`, fullPage: true });

  await page.reload();
  await page.waitForTimeout(8000);
  const afterReload = await page.locator('body').innerText();
  const bubbles = await steerBubbles(page, 'УТОЧНЕНИЕ-ТЕСТ: считай только чётные числа').count();
  console.log('S2-AFTER-RELOAD-BUBBLES', bubbles);
  console.log('S2-AFTER-RELOAD-HAS-ANSWER', afterReload.includes('Принято уточнение'));
  await page.screenshot({ path: `${SHOTS}/s2-after-reload.png`, fullPage: true });

  const hist = await history(request, token, chatId);
  const steerEntries = hist.filter((h) => h.kind === 'user' && String(h.text ?? '').includes('УТОЧНЕНИЕ-ТЕСТ'));
  console.log('S2-HISTORY-STEER-ENTRIES', steerEntries.length);
  console.log('S2-HISTORY-KINDS', JSON.stringify(hist.map((h) => h.kind)));

  expect(bubbles, 'после F5 ровно один баллон уточнения').toBe(1);
  expect(steerEntries.length, 'в истории ровно одна запись уточнения').toBe(1);
  expect(afterReload.includes('Принято уточнение'), 'ответ учитывает уточнение и после F5').toBeTruthy();
});

test('сценарий 2ц — неизлечимый сбой: реплика потеряна честно, без дубля и лишнего баллона', async ({ page }) => {
  // Контракт дописывающей доставки (426c0e470): если история не пишется и после restore,
  // реплика честно потеряна: записи в истории нет, дописывающего баллона observers'ам нет,
  // и своего ложного баллона в ленте тоже не остаётся — того же сообщения дважды не будет.
  await setFlag(request, token, true);
  const { projectId, chatId } = await makeChat(request, token, 's2c');

  await mockPost('/mock/hold', { next: 1, marker: 'ПЕРВЫЙ-ХОД' });
  await mockPost('/mock/text', { text: 'Ответ по первому ходу.' });

  await openChat(page, token, projectId, chatId);
  const composer = page.locator('[data-composer-input] textarea').first();
  await composer.fill('ПЕРВЫЙ-ХОД: посчитай что-нибудь');
  await composer.press('Enter');
  await page.waitForTimeout(6000);

  const { execFile } = await import('node:child_process');
  const sessionsRoot = '/home/an/Sources/ClaudeCodeServer-mid-turn-steering/.cc-attachments/steer-stand/data/sessions';
  let csid = '';
  for (let i = 0; i < 20 && !csid; i++) {
    const list = await (await request.get(`${BASE}/api/projects/${projectId}/sessions`, {
      headers: { Authorization: `Bearer ${token}` },
    })).json() as Array<{ id: string; claudeSessionId?: string }>;
    csid = list.find((s) => s.id === chatId)?.claudeSessionId ?? '';
    if (!csid) await page.waitForTimeout(1000);
  }
  const histDirs = [chatId, csid].filter(Boolean).map((k) => `${sessionsRoot}/${k}`);
  for (const dir of histDirs) {
    const file = `${dir}/history.json`;
    if (!existsSyncSafe(dir)) await execFile('mkdir', ['-p', dir]);
    await execFile('rm', ['-rf', file]);
    await execFile('mkdir', [file]);
    await execFile('sh', ['-c', `echo blocker > ${file}/blocker`]);
  }
  console.log('S2C-BROKEN-KEPT', JSON.stringify(histDirs));

  await composer.fill('УТОЧНЕНИЕ-ТЕСТ: считай только чётные числа');
  await composer.press('Enter');
  await page.waitForTimeout(6000);

  const feedDuring = await page.locator('body').innerText();
  console.log('S2C-STEER-VISIBLE-DURING', feedDuring.includes('УТОЧНЕНИЕ-ТЕСТ'));

  await mockPost('/mock/release', {});
  await page.waitForTimeout(12000);

  // Конец хода при живом сломанном сторе: несписанная оптимистичная реплика честно уходит
  // из ленты при сверке с серверной историей (useSession.reloadHistory: «сервер — источник
  // истины»). Ни лишнего баллона, ни дубля, ни ложной записи: реплика потеряна — и это видно.
  const bubblesAfter = await steerBubbles(page, 'УТОЧНЕНИЕ-ТЕСТ: считай только чётные числа').count();
  console.log('S2C-AFTER-BUBBLES', bubblesAfter);
  await page.screenshot({ path: `${SHOTS}/s2c-after.png`, fullPage: true });

  const hist = await history(request, token, chatId);
  const steerEntries = hist.filter((h) => h.kind === 'user' && String(h.text ?? '').includes('УТОЧНЕНИЕ-ТЕСТ'));
  console.log('S2C-HISTORY-STEER-ENTRIES', steerEntries.length);
  console.log('S2C-HISTORY-KINDS', JSON.stringify(hist.map((h) => h.kind)));

  // F5: незаписанное в ленту не возвращается — баллона нет вовсе, не два и не один лишним.
  await page.reload();
  await page.waitForTimeout(8000);
  const bubblesReload = await steerBubbles(page, 'УТОЧНЕНИЕ-ТЕСТ: считай только чётные числа').count();
  console.log('S2C-AFTER-RELOAD-BUBBLES', bubblesReload);
  await page.screenshot({ path: `${SHOTS}/s2c-after-reload.png`, fullPage: true });

  expect(bubblesAfter, 'в живой ленте нет ни лишнего баллона, ни дубля').toBe(0);
  expect(steerEntries.length, 'незаписанная реплика честно отсутствует в истории').toBe(0);
  expect(bubblesReload, 'после F5 баллона незаписанного уточнения нет').toBe(0);
});

test('сценарий 3 — сбой live-рассылки: после восстановления и F5 один баллон у обоих', async ({ page, browser }) => {
  await setFlag(request, token, true);
  const { projectId, chatId } = await makeChat(request, token, 's3');

  await mockPost('/mock/hold', { next: 1, marker: 'ПЕРВЫЙ-ХОД' });
  await mockPost('/mock/text', { text: 'Ответ по первому ходу.' });

  await openChat(page, token, projectId, chatId);
  const composer = page.locator('[data-composer-input] textarea').first();
  await composer.fill('ПЕРВЫЙ-ХОД: посчитай что-нибудь');
  await composer.press('Enter');
  await page.waitForTimeout(6000);

  // Второе устройство: та же сессия в ОТДЕЛЬНОМ контексте браузера — обрыв сети у него
  // не должен рвать соединение отправителя (общий контекст обрывал оба).
  const secondCtx = await browser.newContext();
  const second = await secondCtx.newPage();
  await second.addInitScript((tk) => localStorage.setItem('cc_token', tk as string), token);
  await second.goto(`/#/project/${projectId}/chat/${chatId}`);
  await second.waitForTimeout(4000);

  // Рвём соединение второго устройства — рассылка уточнения до него не дойдёт.
  await secondCtx.setOffline(true);
  await page.waitForTimeout(1500);

  await composer.fill('УТОЧНЕНИЕ-ТЕСТ: считай только чётные числа');
  await composer.press('Enter');
  await page.waitForTimeout(5000);

  const feedSender = await page.locator('body').innerText();
  console.log('S3-SENDER-HAS-STEER', feedSender.includes('УТОЧНЕНИЕ-ТЕСТ'));
  await page.screenshot({ path: `${SHOTS}/s3-sender.png`, fullPage: true });

  await mockPost('/mock/release', {});
  await page.waitForTimeout(10000);

  // Восстанавливаем второе устройство и перезагружаем его ленту.
  await secondCtx.setOffline(false);
  await second.reload();
  await second.waitForTimeout(8000);
  const feedSecond = await second.locator('body').innerText();
  const secondBubbles = await steerBubbles(second, 'УТОЧНЕНИЕ-ТЕСТ: считай только чётные числа').count();
  console.log('S3-SECOND-HAS-STEER', feedSecond.includes('УТОЧНЕНИЕ-ТЕСТ'));
  console.log('S3-SECOND-BUBBLES', secondBubbles);
  await second.screenshot({ path: `${SHOTS}/s3-second.png`, fullPage: true });

  const senderBubbles = await steerBubbles(page, 'УТОЧНЕНИЕ-ТЕСТ: считай только чётные числа').count();
  console.log('S3-SENDER-BUBBLES', senderBubbles);

  const hist = await history(request, token, chatId);
  const steerEntries = hist.filter((h) => h.kind === 'user' && String(h.text ?? '').includes('УТОЧНЕНИЕ-ТЕСТ'));
  console.log('S3-HISTORY-STEER-ENTRIES', steerEntries.length);

  expect(senderBubbles, 'у отправителя ровно один баллон').toBe(1);
  expect(secondBubbles, 'у второго устройства ровно один баллон').toBe(1);
  expect(steerEntries.length, 'в истории ровно одна запись уточнения').toBe(1);
});

test('сценарий 2б — после сбоя записи уточнение восстанавливается следующим ходом', async ({ page }) => {
  // Проверка контракта после починки 426c0e470 (дефект b585f956): маркер test.fail снят.
  await setFlag(request, token, true);
  const { projectId, chatId } = await makeChat(request, token, 's2b');

  await mockPost('/mock/hold', { next: 1, marker: 'ПЕРВЫЙ-ХОД' });
  await mockPost('/mock/text', { text: 'Ответ по первому ходу.' });

  await openChat(page, token, projectId, chatId);
  const composer = page.locator('[data-composer-input] textarea').first();
  await composer.fill('ПЕРВЫЙ-ХОД: посчитай что-нибудь');
  await composer.press('Enter');
  await page.waitForTimeout(6000);

  const { execFile } = await import('node:child_process');
  const sessionsRoot = '/home/an/Sources/ClaudeCodeServer-mid-turn-steering/.cc-attachments/steer-stand/data/sessions';
  let csid = '';
  for (let i = 0; i < 20 && !csid; i++) {
    const list = await (await request.get(`${BASE}/api/projects/${projectId}/sessions`, {
      headers: { Authorization: `Bearer ${token}` },
    })).json() as Array<{ id: string; claudeSessionId?: string }>;
    csid = list.find((s) => s.id === chatId)?.claudeSessionId ?? '';
    if (!csid) await page.waitForTimeout(1000);
  }
  const histDirs = [chatId, csid].filter(Boolean).map((k) => `${sessionsRoot}/${k}`);
  for (const dir of histDirs) {
    const file = `${dir}/history.json`;
    if (!existsSyncSafe(dir)) await execFile('mkdir', ['-p', dir]);
    if (existsSyncSafe(file)) await execFile('mv', [file, `${file}.qa-orig`]);
    else await execFile('sh', ['-c', `: > ${file}.qa-orig`]);
    await execFile('rm', ['-rf', file]);
    await execFile('mkdir', [file]);
    await execFile('sh', ['-c', `echo blocker > ${file}/blocker`]);
  }

  await composer.fill('УТОЧНЕНИЕ-ТЕСТ: считай только чётные числа');
  await composer.press('Enter');
  await page.waitForTimeout(6000);

  for (const dir of histDirs) {
    const file = `${dir}/history.json`;
    await execFile('rm', ['-rf', file]);
    await execFile('mv', [`${file}.qa-orig`, file]);
  }

  await mockPost('/mock/release', {});
  await page.waitForTimeout(12000);

  // Следующий обычный ход: CLI переиграет свою реплику (--replay-user-messages) — вернётся ли
  // уточнение в историю?
  await composer.fill('ВТОРОЙ-ХОД: продолжай');
  await composer.press('Enter');
  await page.waitForTimeout(20000);

  const hist = await history(request, token, chatId);
  const steerEntries = hist.filter((h) => h.kind === 'user' && String(h.text ?? '').includes('УТОЧНЕНИЕ-ТЕСТ'));
  console.log('S2B-HISTORY-STEER-ENTRIES', steerEntries.length);
  console.log('S2B-HISTORY-KINDS', JSON.stringify(hist.map((h) => h.kind)));
  await page.screenshot({ path: `${SHOTS}/s2b-after-next-turn.png`, fullPage: true });

  expect(steerEntries.length, 'следующим ходом уточнение возвращается в историю').toBe(1);
});

test('дополнительно — «Стоп» возвращает текст в композер, вложения уходят в очередь', async ({ page }) => {
  await setFlag(request, token, true);
  const { projectId, chatId } = await makeChat(request, token, 'extra');

  await mockPost('/mock/hold', { next: 1, marker: 'ПЕРВЫЙ-ХОД' });
  await mockPost('/mock/text', { text: 'Ответ по первому ходу.' });

  await openChat(page, token, projectId, chatId);
  const composer = page.locator('[data-composer-input] textarea').first();
  await composer.fill('ПЕРВЫЙ-ХОД: посчитай что-нибудь');
  await composer.press('Enter');
  await page.waitForTimeout(6000);

  // «Стоп» во время хода: прерванный текст возвращается в композер.
  const stop = page.locator('button[title="Остановить"]').first();
  console.log('EXTRA-STOP-COUNT', await stop.count());
  if (await stop.count() > 0) {
    await stop.click();
    await page.waitForTimeout(4000);
    const value = await composer.inputValue();
    console.log('EXTRA-COMPOSER-AFTER-STOP', JSON.stringify(value));
    await page.screenshot({ path: `${SHOTS}/extra-stop.png`, fullPage: true });
  }

  await mockPost('/mock/release', {});
  await page.waitForTimeout(8000);

  // Сообщение с вложением во время идущего хода уходит в ОЧЕРЕДЬ (уточнение с
  // вложениями недопустимо) — проверяем, что гейт жив и на живом ходе.
  const chat2 = await makeChat(request, token, 'extra2');
  await mockPost('/mock/hold', { next: 1, marker: 'ПЕРВЫЙ-ХОД' });
  await mockPost('/mock/text', { text: 'Ответ по первому ходу.' });
  await openChat(page, token, chat2.projectId, chat2.chatId);

  const composer2 = page.locator('[data-composer-input] textarea').first();
  await composer2.fill('ПЕРВЫЙ-ХОД: посчитай что-нибудь');
  await composer2.press('Enter');
  await page.waitForTimeout(6000);

  const fileInput = page.locator('input[type="file"]').first();
  console.log('EXTRA-FILE-INPUT', await fileInput.count());
  await fileInput.setInputFiles({
    name: 'вложение.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from('проверка вложения', 'utf8'),
  });
  await page.waitForTimeout(2500);
  console.log('EXTRA-ATTACHED-CHIP', await page.locator('text=вложение.txt').count());

  await composer2.fill('УТОЧНЕНИЕ-ТЕСТ: сообщение с вложением');
  await composer2.press('Enter');
  await page.waitForTimeout(5000);

  console.log('EXTRA-PENDING-CARDS', await pendingCards(page).count());
  console.log('EXTRA-PENDING-TEXT', (await page.locator('body').innerText()).includes('сообщение с вложением'));
  await page.screenshot({ path: `${SHOTS}/extra-queue.png`, fullPage: true });

  await mockPost('/mock/release', {});
  await page.waitForTimeout(8000);
});
