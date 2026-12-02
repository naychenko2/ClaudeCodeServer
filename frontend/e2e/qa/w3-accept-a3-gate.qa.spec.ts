// QA-A3-repeat-4 · поведение гейта авто-догрузки (b8e295a40, A3-3) на живом стенде W3.
//
// Приёмочный сценарий heavy-1080 (w3-accept-list.qa.spec.ts) этот спек НЕ меняет —
// проверяет только поведение нового гейта sentinelFireGate:
//   1) без Жеста история не докачивается: программный прыжок к верху окна, ожидание
//      и возврат вкладки из фона — ни запроса с before=, окно само не раскрывается
//      (прежний код: IntersectionObserver звал showEarlier на любом въезде сентинела);
//   2) легальный авто-гейт не заглушен: обычная прокрутка вверх к «Показать предыдущие»
//      по колесу продолжает докачивать сама, без клика по контролу;
//   3) клик по контролу работает всегда: локальное раскрытие (N) и серверная страница;
//   4) после остановки жеста цепочки повторных запросов нет.
//
// Доказательства — scripts/perf/artifacts/w3-qa-20261202/a3-gate.jsonl.

import { test, expect, type APIRequestContext, type BrowserContext, type Page } from '@playwright/test';
import { api, collectConsoleErrors, login } from './helpers';
import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ART_DIR = resolve(HERE, '../../../scripts/perf/artifacts/w3-qa-20261202');
const BASE_URL = (process.env.PLAYWRIGHT_BASE_URL || 'http://localhost:5000').replace(/\/+$/, '');
// Тот же тяжёлый чат 68 МиБ, что в приёмочном спеке
const HEAVY_CSID = '3fcb4b70-f79a-7ffc-e71b-9592244ececa';

let request: APIRequestContext;
let token: string;
let projectId = '';
let userId = '';
let sessions: Array<{ id: string; claudeSessionId: string; name: string }> = [];

function write(name: string, entry: unknown) {
  mkdirSync(ART_DIR, { recursive: true });
  appendFileSync(resolve(ART_DIR, name), JSON.stringify(entry) + '\n');
}

async function setupAuth(context: BrowserContext, pid: string) {
  await context.route('**/*', (route) =>
    route.request().url().startsWith(BASE_URL) ? route.continue() : route.abort(),
  );
  await context.addInitScript(([tk, uid, p]) => {
    localStorage.setItem('cc_token', tk as string);
    localStorage.setItem('cc_user_id', uid as string);
    localStorage.setItem('cc_chats_read_since', '1000000000000');
    localStorage.removeItem('cc_chat_filters:' + p as string);
  }, [token, userId, pid] as [string, string, string]);
}

// Состояние верха ленты за один вызов в странице: label контрола, видимость сентинела
// (1px-якорь перед обёрткой кнопки — ChatPanel.tsx:3220), позиция прокрутки.
async function feedState(page: Page) {
  return page.evaluate(() => {
    const panel = document.querySelector('[data-testid="chat-panel"]') as HTMLElement | null;
    const scroller = panel?.querySelector('[data-selection-scope="chat"]') as HTMLElement | null;
    if (!panel || !scroller) return null;
    const r = scroller.getBoundingClientRect();
    const btn = [...document.querySelectorAll('button')].find(
      (b) => (b.innerText || '').trim().startsWith('Показать предыдущие'),
    );
    const wrapper = btn?.parentElement as HTMLElement | null;
    const sentinel = (wrapper?.previousElementSibling ?? null) as HTMLElement | null;
    const sb = sentinel?.getBoundingClientRect();
    return {
      hasControl: !!btn,
      label: (btn?.innerText || '').trim(),
      sentinelVisible: !!sb && sb.bottom > r.top && sb.top < r.bottom,
      scrollTop: scroller.scrollTop,
      scrollHeight: scroller.scrollHeight,
    };
  });
}

const jumpTo = (page: Page, where: 'top' | 'bottom') =>
  page.evaluate((pos) => {
    const scroller = document.querySelector('[data-testid="chat-panel"]')?.querySelector('[data-selection-scope="chat"]') as HTMLElement;
    scroller.scrollTop = pos === 'top' ? 0 : scroller.scrollHeight;
  }, where);

test.describe.configure({ mode: 'serial' });

test.beforeAll(async ({ playwright }) => {
  request = await playwright.request.newContext({ baseURL: BASE_URL });
  token = await login(request);
  const client = api(request, token);
  userId = JSON.parse(Buffer.from(token.split('.')[1], 'base64').toString()).sub as string;
  const projects = await client.get<Array<{ id: string; sessionCount?: number }>>('/api/projects');
  const p = projects.find((x) => (x.sessionCount ?? 0) === 215) ?? projects[0];
  projectId = p!.id;
  sessions = await client.get<typeof sessions>(`/api/projects/${projectId}/sessions`);
});

test.afterAll(async () => {
  await request?.dispose();
});

test('гейт: без жеста не докачивает; колесо и клик — докачивают; цепочки нет', async ({ browser }) => {
  test.setTimeout(300_000);
  const s = sessions.find((x) => x.claudeSessionId === HEAVY_CSID);
  expect(s, 'тяжёлый чат есть в списке').toBeTruthy();
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await setupAuth(context, projectId);
  const page = await context.newPage();
  const errors = collectConsoleErrors(page);
  const historyReplies: Array<{ url: string; status: number }> = [];
  page.on('response', (res) => {
    const u = res.url();
    if (u.includes('/history?')) historyReplies.push({ url: u, status: res.status() });
  });
  const earlierLoads = () => historyReplies.filter((r) => r.url.includes('before='));

  try {
    await page.goto(`${BASE_URL}/#/project/${projectId}/chat/${s!.id}`);
    await page.waitForFunction(() => {
      const p = document.querySelector('[data-testid="chat-panel"]') as HTMLElement | null;
      return !!p && (p.innerText || '').length > 300;
    }, undefined, { timeout: 120_000 });
    await page.waitForTimeout(1500);
    const initial = historyReplies.find((r) => r.url.includes('after=-1') && r.url.includes('limit=100'));
    expect(initial, 'начальный кадр запрошен оконно').toBeTruthy();
    const st0 = await feedState(page);
    expect(st0?.hasControl, 'контрол «Показать предыдущие» есть').toBe(true);
    expect(st0!.label, 'окно не раскрыто: контрол с (N)').toMatch(/\(\d+\)/);

    // ── 1. Программный прыжок к верху окна: сентинел в вьюпорте, жеста нет ──────
    await jumpTo(page, 'top');
    await page.waitForTimeout(6000);
    const st1 = await feedState(page);
    expect(st1?.sentinelVisible, 'прыжок привёл сентинел в вьюпорт').toBe(true);
    expect(earlierLoads().length, 'без жеста ранняя страница не запрошена').toBe(0);
    expect(st1!.label, 'окно не раскрылось само').toMatch(/\(\d+\)/);

    // ── 2. Возврат вкладки из фона к верхней позиции ───────────────────────────
    const other = await context.newPage();
    await other.goto(`${BASE_URL}/`);
    await other.bringToFront();
    await page.waitForTimeout(3000);
    await page.bringToFront();
    await page.waitForTimeout(5000);
    const st2 = await feedState(page);
    expect(st2?.sentinelVisible, 'после возврата сентинел всё ещё в вьюпорте').toBe(true);
    expect(earlierLoads().length, 'возврат из фона не запускает докачку').toBe(0);
    expect(st2!.label, 'окно не раскрылось после возврата').toMatch(/\(\d+\)/);
    await other.close();

    // ── 3. Колесо вверх от низа окна: легальный авто-гейт докачивает сам ───────
    await jumpTo(page, 'bottom');
    await page.waitForTimeout(500);
    const box = await page.locator('[data-selection-scope="chat"]').boundingBox();
    expect(box, 'скроллер ленты виден').toBeTruthy();
    await page.mouse.move(box!.x + box!.width / 2, box!.y + box!.height / 2);
    const beforeWheel = earlierLoads().length;
    for (let i = 0; i < 30; i++) {
      await page.mouse.wheel(0, -400);
      await page.waitForTimeout(120);
    }
    await page.waitForTimeout(3000);
    const autoLoads = earlierLoads().length - beforeWheel;
    expect(autoLoads, 'колесо продолжило авто-докачку без клика по контролу').toBeGreaterThanOrEqual(1);
    expect(earlierLoads().every((r) => r.status === 200), 'авто-докачка по колесу — 200').toBe(true);

    // ── 4. После остановки жеста цепочки повторных запросов нет ─────────────────
    const afterWheel = earlierLoads().length;
    await page.waitForTimeout(4000);
    expect(earlierLoads().length, 'после остановки колеса новых запросов нет').toBe(afterWheel);

    // ── 5. Клик по контролу работает всегда (локальный шаг или серверная страница)
    const st3 = await feedState(page);
    expect(st3?.hasControl, 'после колеса контрол по-прежнему есть').toBe(true);
    const beforeClickEarlier = earlierLoads().length;
    const clickedLabel = await page.evaluate(() => {
      const btn = [...document.querySelectorAll('button')].find(
        (b) => (b.innerText || '').trim().startsWith('Показать предыдущие'),
      );
      const label = (btn?.innerText || '').trim();
      btn?.click();
      return label;
    });
    await page.waitForTimeout(3000);
    const st4 = await feedState(page);
    const newLoads = earlierLoads().length - beforeClickEarlier;
    const windowExpanded = st4!.label !== clickedLabel || !/\(\d+\)/.test(st4!.label) || !st4!.hasControl;
    expect(
      newLoads > 0 || windowExpanded,
      'клик по контролу раскрывает окно или запрашивает раннюю страницу',
    ).toBe(true);

    write('a3-gate.jsonl', {
      scenario: 'a3-gate',
      chat: s!.name,
      noGesture: { afterJump: st1, afterBackground: st2, earlierLoads: earlierLoads().length },
      wheel: { autoLoads, urls: earlierLoads().map((r) => r.url.replace(BASE_URL, '')) },
      chainAfterWheel: earlierLoads().length - afterWheel,
      click: { label: clickedLabel, newLoads, after: st4 },
      consoleErrors: errors.length,
    });
    console.log(
      `W3QA a3-gate noGestureLoads=${earlierLoads().length} autoByWheel=${autoLoads} ` +
      `chainAfterWheel=${earlierLoads().length - afterWheel} clickNew=${newLoads} expanded=${windowExpanded}`,
    );
  } finally {
    await context.close();
  }
});
