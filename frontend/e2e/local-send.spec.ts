import { test, expect, type Page } from '@playwright/test';
import { newWorld, openChat } from './localSendMock';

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