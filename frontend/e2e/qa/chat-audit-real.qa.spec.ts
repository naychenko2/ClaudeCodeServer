import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { api, collectConsoleErrors, login, type Api } from './helpers';

// А1-реал · снимки страницы фичи и чата на РЕАЛЬНЫХ данных заказчика.
//
// Стенд: бэкенд из этого дерева + боевые данные (копия /srv/ccs/data), вход реальным
// пользователем andrey. Только чтение: ни одно сообщение не отправляется, ничего не
// удаляется и не архивируется, настройки не меняются.
//
// Идентификаторы фич — боевые (эпики Андрея в проекте «AI Home»):
//   в работе   — «Фича: текстовый клиент AI Home (CLI)»
//   блокер     — «Руки без UIA: довести до боя» (фича на паузе, ждёт человека)
//   смержена   — «Фича: детский режим (волна 1 — «Уроки», волна 2 — «Студия»…)»
//   закрыта    — «Модульные тесты: отвязать от монолита и разнести по вертикалям»

const OUT = '/home/an/Sources/ClaudeCodeServer/docs/research/chat-audit-2026-11/screens/';
const PID = 'fedfe8c3-eaab-48ae-a5bd-1661bb68f7cc';

const FEATURE = {
  running: {
    id: '1c5a2169-4b83-40d9-8d82-cc6cd5e0675a',
    title: 'Фича: текстовый клиент AI Home (CLI)',
    state: 'в работе',
  },
  blocked: {
    id: '2de7bf3a-7030-43da-a34e-3d98a181d407',
    title: 'Руки без UIA: довести до боя',
    state: 'на паузе (ждёт человека)',
  },
  merged: {
    id: '45af8178-8435-4746-8f13-bd3cc781585e',
    title: 'Фича: детский режим',
    state: 'смержена',
  },
  closed: {
    id: '27dd9c17-d2da-4faa-8184-7e9cfd848584',
    title: 'Модульные тесты: отвязать от монолита',
    state: 'закрыта',
  },
} as const;

// Ключевой чат фичи «в работе» — тот, что открывается кнопкой «Ключевой чат» в шапке фичи.
const KEY_CHAT = '738b8d7c-df5a-4b86-8b19-22641e86e35c';

const DESKTOP = { width: 1440, height: 900 };
const MOBILE = { width: 390, height: 844 };

test.describe.configure({ mode: 'serial' });

let request: APIRequestContext;
let token: string;
let client: Api;

test.beforeAll(async ({ playwright, baseURL }) => {
  mkdirSync(OUT, { recursive: true });
  request = await playwright.request.newContext({ baseURL });
  token = await login(request);
  client = api(request, token);
  const features = await client.get<Array<{ featureId: string }>>('/api/tasks/features');
  expect(features.some(f => f.featureId === FEATURE.running.id), 'на стенде есть фича «в работе»').toBeTruthy();
  expect(features.some(f => f.featureId === FEATURE.blocked.id), 'на стенде есть фича на паузе').toBeTruthy();
  expect(features.some(f => f.featureId === FEATURE.merged.id), 'на стенде есть смерженная фича').toBeTruthy();
});

test.afterAll(async () => { await request?.dispose(); });

// Системный тост (новость про обновление CLI) висит поверх правого верхнего угла.
// К предмету разбора он отношения не имеет, поэтому на время снимков слой тостов скрываем
// (только отображение, данные не трогаем).
const HIDE_TOASTS = '[data-testid="toast-layer"]{display:none !important;}'
  + '[role="status"][data-cc-fab]{display:none !important;}';

async function open(page: Page, hash: string, marker: string): Promise<void> {
  await page.addInitScript(t => localStorage.setItem('cc_token', t as string), token);
  await page.goto(`/#${hash}`);
  await page.addStyleTag({ content: HIDE_TOASTS });
  await page.getByText(marker, { exact: false }).first().waitFor({ state: 'visible', timeout: 90_000 });
  await page.waitForTimeout(2500);
}

// Шапка фичи ЦЕЛИКОМ: от строки с названием до строки вкладок.
async function headerClip(page: Page, title: string): Promise<{ x: number; y: number; width: number; height: number }> {
  // заголовок фичи — h1 на самой странице (в списке чатов такой же текст есть, он скрыт/в списке)
  const titleLoc = page.locator('h1').filter({ hasText: title }).first();
  await titleLoc.waitFor({ state: 'visible', timeout: 60_000 });
  const t = (await titleLoc.boundingBox())!;
  expect(t, 'название фичи видно').not.toBeNull();
  // у закрытой фичи вкладка называется «Ход», а не «Процесс»
  const tabBoxes = await page.getByText(/^(Процесс|Ход)$/).all().then(async els => {
    const out: Array<{ x: number; y: number; width: number; height: number }> = [];
    for (const el of els) {
      const b = await el.boundingBox();
      if (b && b.width > 0) out.push(b);
    }
    return out;
  });
  const tab = tabBoxes.filter(b => b.y > t.y).sort((a, b) => a.y - b.y)[0];
  const x = Math.max(0, Math.round(t.x - 16));
  const y = Math.max(0, Math.round(t.y - 46));
  const bottom = tab ? Math.round(tab.y + tab.height + 10) : Math.round(y + 640);
  return { x, y, width: 1440 - x, height: Math.max(200, Math.min(bottom - y, 900 - y)) };
}

test('шапка фичи «в работе» — целиком, десктоп 1440×900', async ({ page }) => {
  await page.setViewportSize(DESKTOP);
  await open(page, `/project/${PID}/feature/${FEATURE.running.id}`, FEATURE.running.title);
  await page.screenshot({ path: `${OUT}real-01-feature-header-desktop.png`, clip: await headerClip(page, FEATURE.running.title) });
  await page.screenshot({ path: `${OUT}real-02-feature-running-desktop.png` });
});

test('фича с блокером (на паузе) — шапка целиком', async ({ page }) => {
  await page.setViewportSize(DESKTOP);
  await open(page, `/project/${PID}/feature/${FEATURE.blocked.id}`, FEATURE.blocked.title);
  await page.screenshot({ path: `${OUT}real-03-feature-blocked-desktop.png`, clip: await headerClip(page, FEATURE.blocked.title) });
});

test('смерженная фича — шапка целиком', async ({ page }) => {
  await page.setViewportSize(DESKTOP);
  await open(page, `/project/${PID}/feature/${FEATURE.merged.id}`, FEATURE.merged.title);
  await page.screenshot({ path: `${OUT}real-04-feature-merged-desktop.png`, clip: await headerClip(page, FEATURE.merged.title) });
});

test('закрытая фича — шапка целиком', async ({ page }) => {
  await page.setViewportSize(DESKTOP);
  await open(page, `/project/${PID}/feature/${FEATURE.closed.id}`, FEATURE.closed.title);
  await page.screenshot({ path: `${OUT}real-05-feature-closed-desktop.png`, clip: await headerClip(page, FEATURE.closed.title) });
});

test('список шагов фичи и карточка шага', async ({ page }) => {
  await page.setViewportSize(DESKTOP);
  await open(page, `/project/${PID}/feature/${FEATURE.running.id}`, FEATURE.running.title);

  // список шагов — блок «Задачи ветки» на вкладке «Процесс»
  const list = page.getByText('Задачи ветки', { exact: false }).first();
  if (await list.isVisible().catch(() => false)) {
    await list.scrollIntoViewIfNeeded();
    await page.waitForTimeout(1500);
    await page.screenshot({ path: `${OUT}real-06-feature-steps-desktop.png` });
  } else {
    console.log('Блок «Задачи ветки» не найден — список шагов не снят');
  }

  // карточка шага — экран этапа: «Открыть этап →» в карточке блока «Производство»
  const openStage = page.getByRole('button', { name: 'Открыть этап →' }).first();
  await openStage.scrollIntoViewIfNeeded();
  await openStage.click();
  await page.waitForTimeout(6000);
  await page.addStyleTag({ content: HIDE_TOASTS });
  await page.screenshot({ path: `${OUT}real-07-feature-step-card-desktop.png` });
});

test('чат внутри фичи — лента, строка контекста, композер (десктоп)', async ({ page }) => {
  await page.setViewportSize(DESKTOP);
  await open(page, `/project/${PID}/chat/${KEY_CHAT}`, 'Фича: текстовый клиент');
  await page.screenshot({ path: `${OUT}real-08-chat-in-feature-desktop.png` });
});

test('чат внутри фичи — мобила 390×844', async ({ page }) => {
  await page.setViewportSize(MOBILE);
  // на мобиле чип фичи в шапке скрыт — ждём композер
  await open(page, `/project/${PID}/chat/${KEY_CHAT}`, 'Написать');
  await page.screenshot({ path: `${OUT}real-09-chat-in-feature-mobile.png` });
});

test('мобильная страница фичи 390×844', async ({ page }) => {
  await page.setViewportSize(MOBILE);
  // на мобиле заголовок фичи в списке чатов скрыт — ждём строку с эпиком на самой странице
  await open(page, `/project/${PID}/feature/${FEATURE.running.id}`, 'эпик 1c5a2169');
  await page.screenshot({ path: `${OUT}real-10-feature-mobile.png` });
});
