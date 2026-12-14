import { test, expect, type Page } from '@playwright/test';
import { newWorld, openChat, w, invocationsOf } from './localSendMock';

// LS-1, критерий c4: мгновенный показ ручной отправки на мок-хабе (localSendMock —
// свой мир теста, общий contextRowMock не трогается). Бэкенд не нужен: /api/** и хабы
// замоканы, dist раздаётся статикой. Запуск:
//   cd frontend; npm run build; npx vite preview --port 5322 --strictPort &
//   PLAYWRIGHT_BASE_URL=http://127.0.0.1:5322 npx playwright test e2e/local-send.spec.ts
//
// E1: ответ SendMessage задержан на 3000 мс. На +1000 и +2000 пузырь с текстом и
// «Отправляется…» видны в окне ленты; на +4000 «Отправляется…» — 0, баллонов с текстом — 1
// (исход 'started' заменил слой настоящим user_message). Сценарии: лента из 30 записей
// и пустой чат × вьюпорты 360 и 1280 — 4 теста.
// E2: исход 'queued', снимок pending_messages разослан ДО ответа (порядок живого
// сервера: BroadcastPendingAsync внутри SendMessageAsync; кадры уходят одним send —
// см. localSendMock). Карточка очереди с текстом реплики — 1, «Отправляется…» — 0:
// и до ответа, и после. 360 и 1280 — 2 теста.

test.use({ serviceWorkers: 'block' });

const M = { width: 360, height: 780 };
const D = { width: 1280, height: 900 };
const TEXT = 'реплика проверки отправки';

// Лента из 30 записей: 10 завершённых ходов (реплика + ответ + результат)
const historyFeed = (): Record<string, unknown>[] => {
  const feed: Record<string, unknown>[] = [];
  for (let i = 1; i <= 10; i++) {
    feed.push({ kind: 'user_message', text: `ход ${i}` });
    feed.push({ kind: 'text', text: `ответ ${i}` });
    feed.push({ kind: 'result', subtype: 'success', durationMs: 10, numTurns: 1 });
  }
  return feed;
};

async function sendText(page: Page, text: string) {
  await page.locator('[data-composer-input] textarea').fill(text);
  await page.locator('[data-composer-send]').click();
}

// Строка «Отправляется…» слоя — единственный её носитель (data-testid на записи)
const statusLine = (page: Page) => page.locator('[data-testid="local-send-status"]');
// Баллон с точным текстом: и слой, и подтверждённая реплика рендерят <p> с этим текстом
const bubble = (page: Page) => page.getByText(TEXT, { exact: true });

for (const [vpName, vp] of [['360', M], ['1280', D]] as Array<[string, { width: number; height: number }]>) {
  test(`LS-E1 лента 30 записей @${vpName}: пузырь с «Отправляется…» до ответа, один баллон после`, async ({ page }) => {
    newWorld({ outcome: 'started', delayMs: 3000, feed: historyFeed() });
    await openChat(page, { vp });
    await expect(page.locator('[data-testid="chat-feed"]')).toBeVisible({ timeout: 30_000 });

    await sendText(page, TEXT);

    // +1000 мс: обмен с хабом ещё в полёте — слой виден в окне ленты
    await page.waitForTimeout(1000);
    await expect(bubble(page)).toBeVisible();
    await expect(statusLine(page)).toHaveCount(1);
    await expect(statusLine(page)).toContainText('Отправляется…');
    // +2000 мс: всё ещё в полёте — показ не пропал раньше времени
    await page.waitForTimeout(1000);
    await expect(bubble(page)).toBeVisible();
    await expect(statusLine(page)).toHaveCount(1);

    // +4000 мс: исход пришёл ('started' в +3000) — слой снят, баллон один
    await page.waitForTimeout(2000);
    await expect(statusLine(page)).toHaveCount(0);
    await expect(page.locator('[data-testid="local-send"]')).toHaveCount(0);
    await expect(bubble(page)).toHaveCount(1);
  });

  test(`LS-E1 пустой чат @${vpName}: пузырь с «Отправляется…» до ответа, один баллон после`, async ({ page }) => {
    newWorld({ outcome: 'started', delayMs: 3000, feed: [] });
    await openChat(page, { vp });
    await expect(page.locator('[data-testid="chat-feed"]')).toBeVisible({ timeout: 30_000 });

    await sendText(page, TEXT);

    // Пустой экран на время отправки остаётся, снизу — слой «Отправляется…»
    await page.waitForTimeout(1000);
    await expect(bubble(page)).toBeVisible();
    await expect(statusLine(page)).toHaveCount(1);
    await page.waitForTimeout(1000);
    await expect(bubble(page)).toBeVisible();
    await expect(statusLine(page)).toHaveCount(1);

    await page.waitForTimeout(2000);
    await expect(statusLine(page)).toHaveCount(0);
    await expect(bubble(page)).toHaveCount(1);
  });

  test(`LS-E2 очередь @${vpName}: карточка очереди одна, «Отправляется…» 0 до ответа и после`, async ({ page }) => {
    newWorld({ outcome: 'queued', pushPending: true });
    await openChat(page, { vp });
    await expect(page.locator('[data-testid="chat-feed"]')).toBeVisible({ timeout: 30_000 });

    await sendText(page, TEXT);

    // Снимок очереди пришёл ДО ответа (кадры одним send): в коммите, где появилась
    // карточка, слой снят — «Отправляется…» 0, карточка с текстом реплики — одна.
    // До прихода кадров слой ещё виден, поэтому ждём сначала его исчезновения.
    await expect(statusLine(page)).toHaveCount(0);
    await expect(bubble(page)).toHaveCount(1); // единственная запись о реплике — карточка очереди
    await expect(bubble(page)).toBeVisible();

    // После ответа — та же картина: очередь не схлопнулась, слой не вернулся
    await page.waitForTimeout(800);
    await expect(statusLine(page)).toHaveCount(0);
    await expect(bubble(page)).toHaveCount(1);
  });
}

// === LS-2, критерий c4 ===
// E3: отказ хаба 'refused' — мок шлёт карточку ошибки (событие error) и отвечает
// отказом. После карточки: текст и вложение вернулись в поле композера
// (composerRestore с append), «Отправляется…» — 0, карточек отказа — 1, баллонов
// с текстом — 0. Третий тест — черновик на 360: набранное не затирается, текст
// реплики дописан в его конец. Сценарии: 360 и 1280 + черновик на 360 — 3 теста.
// E4: обрыв соединения после SendMessage (мок закрывает WebSocket) — карточка
// 'unconfirmed' с честным текстом и кнопками «Повторить»/«Убрать» (на 360 цель
// ≥ 40×40); реконнект: снимок БЕЗ реплики — карточка остаётся, снимок С репликой —
// карточки нет, баллон ровно 1, вызовов SendMessage 1 (автоповтора нет). 3 теста.

const UNCONFIRMED_TEXT = 'Отправка не подтверждена — связь прервалась. Если реплика уже есть в ленте, просто уберите эту карточку.';
const errorCard = (page: Page) => page.locator('[data-testid="chat-error-card"]');
const composerField = (page: Page) => page.locator('[data-composer-input] textarea');
const fileChip = (page: Page) => page.getByText('report.md').first();

for (const [vpName, vp] of [['360', M], ['1280', D]] as Array<[string, { width: number; height: number }]>) {
  test(`LS-E3 отказ @${vpName}: карточка одна, текст и вложение вернулись в поле, слой пуст`, async ({ page }) => {
    newWorld({ outcome: 'refused', pushErrorCard: true });
    await openChat(page, { vp });
    await expect(page.locator('[data-testid="chat-feed"]')).toBeVisible({ timeout: 30_000 });

    // Вложение — через тот же путь, что и скрепка: скрытый file input
    await page.locator('input[type="file"]').first().setInputFiles({
      name: 'report.md', mimeType: 'text/markdown', buffer: Buffer.from('# отчёт'),
    });
    await expect(fileChip(page)).toBeVisible();

    await sendText(page, TEXT);

    // Карточка отказа — серверная (событие error), своя карточки у клиента нет
    await expect(errorCard(page)).toHaveCount(1, { timeout: 10_000 });
    await expect(statusLine(page)).toHaveCount(0);
    // Текст и вложение вернулись в поле (composerRestore append), чип снова на месте
    await expect(composerField(page)).toHaveValue(TEXT, { timeout: 10_000 });
    await expect(fileChip(page)).toBeVisible();
    // Баллонов с текстом нет: реплика в переписку не принята. Считаем по классу
    // пузыря (UserMessageBubble — .cc-msg), а НЕ через getByText: React 19
    // синхронизирует defaultValue controlled textarea, и поле, в которое только
    // что вернулся текст, содержит его же text-узел — неэкранированный поиск
    // поймал бы само поле ввода вместо баллона ленты
    await expect(page.locator('[data-testid="local-send"]')).toHaveCount(0);
    await expect(page.locator('.cc-msg', { hasText: TEXT })).toHaveCount(0);
  });
}

test('LS-E3 черновик на 360: append — черновик не затёрт, текст дописан в конец', async ({ page }) => {
  newWorld({ outcome: 'refused', pushErrorCard: true, delayMs: 1500 });
  await openChat(page, { vp: M });
  await expect(page.locator('[data-testid="chat-feed"]')).toBeVisible({ timeout: 30_000 });

  await sendText(page, TEXT);
  // Пока ответ хаба в полёте (1500 мс), человек начал новый черновик
  await page.waitForTimeout(300);
  await composerField(page).fill('мой черновик');

  // Отказ пришёл: append — черновик на месте, реплика легла после разделителя «\n»
  await expect(composerField(page)).toHaveValue(`мой черновик\n${TEXT}`, { timeout: 10_000 });
  await expect(errorCard(page)).toHaveCount(1);
  await expect(statusLine(page)).toHaveCount(0);
});

test('LS-E4 обрыв @360: карточка unconfirmed, кнопки «Повторить»/«Убрать» ≥ 40×40', async ({ page }) => {
  newWorld({ dropConnection: true, holdReconnect: true });
  await openChat(page, { vp: M });
  await expect(page.locator('[data-testid="chat-feed"]')).toBeVisible({ timeout: 30_000 });

  await sendText(page, TEXT);

  // Исход неизвестен: своей error-карточки нет, «Отправляется…» тоже — карточка
  // 'unconfirmed' с честным текстом
  await expect(page.getByText(UNCONFIRMED_TEXT)).toBeVisible({ timeout: 15_000 });
  await expect(errorCard(page)).toHaveCount(0);
  await expect(statusLine(page)).toHaveCount(0);

  const retry = page.getByRole('button', { name: 'Повторить', exact: true });
  const remove = page.getByRole('button', { name: 'Убрать', exact: true });
  await expect(retry).toBeVisible();
  await expect(remove).toBeVisible();
  // Мобильная цель ≥ 40×40 (primitives: интерактив меньше 40 — находка замера)
  const rb = await retry.boundingBox();
  const mb = await remove.boundingBox();
  expect(rb, 'у «Повторить» есть box').toBeTruthy();
  expect(mb, 'у «Убрать» есть box').toBeTruthy();
  expect(rb!.width).toBeGreaterThanOrEqual(40);
  expect(rb!.height).toBeGreaterThanOrEqual(40);
  expect(mb!.width).toBeGreaterThanOrEqual(40);
  expect(mb!.height).toBeGreaterThanOrEqual(40);

  // Инвариант: ни один путь не переотправляет сам — вызов ровно один
  expect(invocationsOf('SendMessage')).toBe(1);
  // Сама реплика видна на карточке (пузырь слоя)
  await expect(bubble(page)).toHaveCount(1);
});

test('LS-E4 обрыв @1280: карточка unconfirmed с кнопками — тот же контент', async ({ page }) => {
  newWorld({ dropConnection: true, holdReconnect: true });
  await openChat(page, { vp: D });
  await expect(page.locator('[data-testid="chat-feed"]')).toBeVisible({ timeout: 30_000 });

  await sendText(page, TEXT);

  await expect(page.getByText(UNCONFIRMED_TEXT)).toBeVisible({ timeout: 15_000 });
  await expect(page.getByRole('button', { name: 'Повторить', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Убрать', exact: true })).toBeVisible();
  await expect(errorCard(page)).toHaveCount(0);
  expect(invocationsOf('SendMessage')).toBe(1);
});

test('LS-E4 реконнект @360: снимок без реплики — карточка остаётся, с репликой — гаснет, баллон 1', async ({ page }) => {
  newWorld({ dropConnection: true, holdReconnect: true });
  await openChat(page, { vp: M });
  await expect(page.locator('[data-testid="chat-feed"]')).toBeVisible({ timeout: 30_000 });

  await sendText(page, TEXT);
  const card = page.getByText(UNCONFIRMED_TEXT);
  await expect(card).toBeVisible({ timeout: 15_000 });

  // Этап 1 — реконнект с ПУСТЫМ снимком: карточка остаётся (реплики в ленте нет)
  w().holdReconnect = false;
  const joinsBefore = invocationsOf('JoinSession');
  await expect
    .poll(() => invocationsOf('JoinSession'), { timeout: 30_000, intervals: [500] })
    .toBeGreaterThan(joinsBefore); // реконнект состоялся: re-join в onReconnected
  await expect(card).toBeVisible();

  // Этап 2 — реплика в истории: сервер рвёт соединение, клиент переподключается
  // со свежим снимком — сверка гасит запись (автоповтора НЕТ)
  w().feed = [{ kind: 'user_message', text: TEXT }];
  w().hubs.at(-1)!.close();
  await expect(card).toHaveCount(0, { timeout: 30_000 });
  await expect(bubble(page)).toHaveCount(1); // реплика в ленте ровно один экземпляр
  expect(invocationsOf('SendMessage')).toBe(1);
});