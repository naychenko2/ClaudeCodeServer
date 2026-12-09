import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { api, collectConsoleErrors, login, seed, type Api } from './helpers';

// QA-1 «Внешний доступ к локальной модели»: живая приёмка вкладки «Доступ» панели «Ферма»
// и замер ширины на 360 CSS px (замечание ревью R-Ф6: ширина доказана стилями, нужен живой замер).
//
// Стенд — юнит ccs-qa-extllm (:5642), ветка feat/local-model-external-provider, живой vLLM
// на :18020. Ключи нужных состояний (оценка «≈») засеваются через admin REST: ui_probe и
// эмуляция нажатий для этого не нужны.
//
// Скриншоты — .cc-attachments/external-llm-qa (служебная папка, в git не едет).

const PREFIX = 'qa-ext-';
const SHOTS = '/home/an/Sources/ClaudeCodeServer-wt/feat~local-model-external-provider/.cc-attachments/external-llm-qa';
const PANEL = '[role="complementary"][aria-label="Ферма"]';
const TAB_LABEL = 'Внешний доступ';

let request: APIRequestContext;
let token: string;
let client: Api;
let seeded: ReturnType<typeof seed>;
let projectId: string;
let userId: string;
let userToken: string;
let estName: string;
let userName: string;

test.describe.configure({ mode: 'serial' });

// Зоны рельса + роль: панель «Ферма» в правой зоне, вкладка — «Доступ».
// Ключи localStorage ставит init-скрипт (до загрузки модулей приложения).
async function presets(page: Page, tk: string, role: 'admin' | 'user', theme: 'light' | 'dark' = 'light') {
  await page.addInitScript(({ tk, role, theme }: { tk: string; role: string; theme: string }) => {
    localStorage.setItem('cc_token', tk);
    localStorage.setItem('cc_role', role);
    localStorage.setItem('cc_username', role === 'admin' ? 'admin' : 'qa-ext-user');
    localStorage.setItem('cc_local_model_tab', 'external');
    localStorage.setItem('theme-mode', theme);
    localStorage.setItem('cc_ws_zones', JSON.stringify({
      left: { layout: [['chats']], stash: [] },
      right: { layout: [['localModel']], stash: [] },
    }));
  }, { tk, role, theme });
}

// Внешние домены (шрифты и прочее) на стенде роняют загрузку страницы через
// net::ERR_NETWORK_CHANGED — блокируем до первой навигации (рецепт qa-stand-external-network-breaks-page-load).
async function blockExternal(page: Page) {
  await page.route(/^https?:\/\/(?!127\.0\.0\.1|localhost)/, r => r.abort());
}

// Навигация с одной страховочной перезагрузкой: при сетевом сбое окружения #root
// остаётся пустым, вторая навигация проходит (рецепт памяти команды).
async function gotoApp(page: Page, path: string) {
  await page.goto(path);
  try {
    await page.waitForFunction(() => (document.getElementById('root')?.childElementCount ?? 0) > 0, null, { timeout: 10000 });
  } catch {
    await page.reload();
  }
}

// Панель «Ферма» на десктопе — в правом рельсе; на мобиле — шторкой из меню «Ещё»
// (DOM-клики: тост уведомления на 360 перекрывает шапку и pointer-click упирается в него).
async function openPanel(page: Page, width: number) {
  if (width > 700) {
    await page.waitForSelector(PANEL, { timeout: 60000 });
    return;
  }
  const more = page.locator('button[aria-label^="Ещё"], button[title^="Ещё"]').first();
  await more.waitFor({ timeout: 30000 });
  await more.evaluate((el: HTMLElement) => el.click());
  const item = page.getByText('Ферма', { exact: true }).last();
  await item.waitFor({ timeout: 15000 });
  await item.evaluate((el: HTMLElement) => el.click());
  await page.waitForSelector(PANEL, { timeout: 30000 });
}

// Карточка ключа по имени: ближайший предок, у которого есть полоса «Сутки»
// (у отозванной карточки кнопок нет, а полоса расхода остаётся — опора общая).
function keyCard(page: Page, name: string) {
  const nameEl = page.getByText(name, { exact: true }).first();
  return nameEl.locator('xpath=ancestor::div[contains(., "Сутки")][1]');
}

async function ensureExternalTab(page: Page) {
  const tab = page.locator(`button[aria-label="${TAB_LABEL}"]`).first();
  await tab.waitFor({ timeout: 20000 });
  if ((await tab.getAttribute('aria-pressed')) !== 'true') {
    await tab.evaluate((el: HTMLElement) => el.click());
  }
  await expect(page.getByText('Ключи площадок', { exact: true }).first()).toBeVisible({ timeout: 20000 });
}

test.beforeAll(async ({ playwright, baseURL }) => {
  request = await playwright.request.newContext({ baseURL });
  token = await login(request);
  client = api(request, token);
  seeded = seed(client);

  const stamp = Date.now();
  const project = await seeded.project(`${PREFIX}p-${stamp}`, `/tmp/${PREFIX}${stamp}`);
  projectId = project.id;

  // Обычный пользователь: вкладка «Доступ» ему недоступна (admin-гейт).
  userName = `${PREFIX}user-${stamp}`;
  const user = await client.post<{ id: string; username: string }>('/api/users', {
    username: userName, password: 'UserPass123', role: 'user',
  });
  userId = user.id;
  const ur = await request.post('/api/auth/login', { data: { username: userName, password: 'UserPass123' } });
  expect(ur.ok(), 'вход обычного пользователя').toBeTruthy();
  userToken = (await ur.json()).token as string;

  // Фикстура «оценка»: ключ с расходом, списанным оценкой после обрыва SSE (в спеке UI
  // сам обрыв не воспроизводим без гонки — estimatedTokens засевается вызовом ниже).
  estName = `${PREFIX}est-${stamp}`;
  const est = await client.post<{ key: string; record: { id: string; name: string } }>('/api/admin/external-llm/keys', {
    name: estName,
  });
  const estKey = est.key;
  // Стрим с длинной генерацией и жёстким таймаутом клиента: сервер увидит обрыв и
  // спишет оценку. Ошибка/обрыв здесь — ожидаемый исход, поэтому не проверяем тело.
  try {
    await request.post('/ext/llm/v1/messages', {
      headers: { 'x-api-key': estKey, 'anthropic-version': '2023-06-01', 'Content-Type': 'application/json' },
      data: {
        model: 'qwen3.8-27b', max_tokens: 800, stream: true,
        messages: [{ role: 'user', content: 'Напиши длинный рассказ о море и рыбаках. Не останавливайся пораньше.' }],
      },
      timeout: 2000,
    });
  } catch {
    /* обрыв клиента по таймауту — ожидаемо */
  }
  // Леджер сбрасывает счётчики на диск раз в 5 с; ждём, иначе usage-ручка отдаст нули.
  await new Promise(r => setTimeout(r, 6000));
  mkdirSync(SHOTS, { recursive: true });
});

test.afterAll(async () => {
  // Ключи, выданные спеком, — мягкий отзыв (жёсткого удаления у фичи нет).
  try {
    const keys = await client.get<Array<{ id: string; name: string }>>('/api/admin/external-llm/keys');
    for (const k of keys) {
      if (!k.name.startsWith(PREFIX)) continue;
      await client.del(`/api/admin/external-llm/keys/${k.id}`);
    }
  } catch { /* уборка best-effort */ }
  try { if (userId) await request.delete(`/api/users/${userId}`, { headers: { Authorization: `Bearer ${token}` } }); } catch { /* best-effort */ }
  await seeded?.cleanup();
  await request?.dispose();
});

test('вкладка «Доступ»: выдача, секрет один раз, лимит 0, «≈», отзыв — всё без перезагрузки', async ({ page, context }) => {
  const errors = collectConsoleErrors(page);
  await presets(page, token, 'admin');
  await blockExternal(page);
  await page.setViewportSize({ width: 1280, height: 900 });
  await gotoApp(page, `/#/project/${projectId}`);
  await openPanel(page, 1280);
  await ensureExternalTab(page);

  // Блок «Подключение»: оба адреса и имя модели.
  await expect(page.getByText('Подключение', { exact: true }).first()).toBeVisible();
  const panelText = await page.locator(PANEL).innerText();
  expect(panelText).toContain('/ext/llm');
  expect(panelText).toContain('/ext/llm/v1');
  expect(panelText).toContain('Qwen 3.8 27B');

  // Оценка «≈»: фикстурный ключ с estimatedTokens > 0.
  const estCard = keyCard(page, estName);
  await expect(estCard).toBeVisible({ timeout: 20000 });
  await expect(estCard).toContainText('≈');

  // Выдача ключа: секрет показывается один раз, лимит суток 0.
  const name = `${PREFIX}ui-${Date.now()}`;
  await page.getByRole('button', { name: 'Выдать ключ' }).first().click();
  await expect(page.getByText('Новый ключ доступа', { exact: true })).toBeVisible();
  await page.getByPlaceholder('Например, Telegram-бот').fill(name);
  const numeric = page.locator('input[inputmode="numeric"]');
  await numeric.nth(0).fill('100000');
  await numeric.nth(1).fill('0');
  await page.getByRole('button', { name: 'Создать ключ' }).click();

  await expect(page.getByText('Ключ создан', { exact: true })).toBeVisible({ timeout: 15000 });
  const secret = (await page.locator('code').first().innerText()).trim();
  expect(secret, 'секрет — полный ключ ccsk_…').toMatch(/^ccsk_[a-z0-9]{8}_/);
  expect(secret.length, 'в секрете есть id и 32-байтный хвост').toBeGreaterThan(40);
  await page.screenshot({ path: `${SHOTS}/desktop-secret.png` });

  // «Готово» закрывает модалку; карточка появляется сама (refetch после мутации).
  await page.getByRole('button', { name: 'Готово' }).click();
  const card = keyCard(page, name);
  await expect(card).toBeVisible({ timeout: 20000 });

  // Полного секрета в DOM после закрытия нет (ни в тексте, ни в атрибутах).
  const html = await page.content();
  expect(html.includes(secret), 'полного секрета нет в DOM').toBe(false);

  // Лимит 0 = «исчерпана» (100 %), полоса danger.
  await expect(card).toContainText('исчерпана');

  // Правка лимитов: сутки 5000 → «исчерпана» уходит, число лимита видно.
  await card.locator('button', { hasText: 'Изменить лимиты' }).click();
  await expect(page.getByText('Лимиты ключа', { exact: true })).toBeVisible();
  const limNumeric = page.locator('input[inputmode="numeric"]');
  await limNumeric.nth(1).fill('5000');
  await page.getByRole('button', { name: 'Сохранить' }).click();
  await expect(page.getByText('Лимиты ключа', { exact: true })).toBeHidden({ timeout: 10000 });
  await expect(card).not.toContainText('исчерпана');
  await expect(card).toContainText('5 тыс.');

  // Отзыв с подтверждением: карточка переходит в «Отозван», действий нет.
  await card.locator('button', { hasText: 'Отозвать' }).click();
  await expect(page.getByText('Отозвать ключ?', { exact: true })).toBeVisible();
  // Подтверждение — кнопка В МОДАЛКЕ: карточка тоже несёт «Отозвать», индекс .last() ловил бы её.
  await page.locator('xpath=//h2[normalize-space()="Отозвать ключ?"]/ancestor::div[.//button[normalize-space()="Отозвать"]][1]//button[normalize-space()="Отозвать"]').click();
  await expect(page.getByText('Отозвать ключ?', { exact: true })).toBeHidden({ timeout: 10000 });
  const revokedCard = keyCard(page, name);
  await expect(revokedCard).toContainText('Отозван');
  await expect(revokedCard.locator('button', { hasText: 'Изменить лимиты' })).toHaveCount(0);

  // Ни одного перехода страницы за весь сценарий — список обновлялся без перезагрузки.
  const navs = await page.evaluate(() => performance.getEntriesByType('navigation').length);
  expect(navs, 'перезагрузки страницы не было').toBe(1);
  await page.screenshot({ path: `${SHOTS}/desktop-after-revoke.png` });

  // Список ключей не возвращает ни секрета, ни хеша.
  const keys = await client.get<Array<Record<string, unknown>>>('/api/admin/external-llm/keys');
  for (const k of keys) {
    expect(k).not.toHaveProperty('hash');
    expect(k).not.toHaveProperty('key');
    expect(JSON.stringify(k)).not.toContain(secret);
  }

  // Сетевые обрывы окружения (ERR_NETWORK_CHANGED / ERR_ABORTED при переходах) — не ошибки
  // фичи: в отчёте они отмечены отдельно, здесь фильтруем только их.
  const real = errors.filter(e => !/net::ERR_(NETWORK_CHANGED|ABORTED|FAILED)/.test(e));
  expect(real, 'ошибок в консоли нет').toEqual([]);
});

test('не-админ вкладку «Доступ» не видит (десктоп и 360)', async ({ browser }) => {
  // Десктоп: панели «Ферма» нет вовсе (гейт admin+configured), вкладки — тем более.
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await ctx.newPage();
  await presets(page, userToken, 'user');
  await blockExternal(page);
  await gotoApp(page, `/#/project/${projectId}`);
  await page.waitForTimeout(5000);
  expect(await page.locator('button[aria-label^="Ферма"], button[title^="Ферма"]').count(), 'значка «Ферма» нет').toBe(0);
  expect(await page.locator(`button[aria-label="${TAB_LABEL}"]`).count(), 'вкладки «Доступ» нет').toBe(0);
  expect((await page.locator('body').innerText()).includes('Внешний доступ'), 'текста «Внешний доступ» нет').toBe(false);
  await page.screenshot({ path: `${SHOTS}/user-desktop.png` });
  await ctx.close();

  // 360: меню «Ещё» — пункта «Ферма» нет.
  const mctx = await browser.newContext({ viewport: { width: 360, height: 800 } });
  const mpage = await mctx.newPage();
  await presets(mpage, userToken, 'user');
  await blockExternal(mpage);
  await gotoApp(mpage, `/#/project/${projectId}`);
  await mpage.waitForTimeout(4000);
  const more = mpage.locator('button[aria-label^="Ещё"], button[title^="Ещё"]').first();
  if (await more.count()) {
    await more.evaluate((el: HTMLElement) => el.click());
    await mpage.waitForTimeout(800);
  }
  expect(await mpage.getByText('Ферма', { exact: true }).count(), 'пункта «Ферма» в меню нет').toBe(0);
  expect(await mpage.locator(`button[aria-label="${TAB_LABEL}"]`).count(), 'вкладки «Доступ» нет').toBe(0);
  await mpage.screenshot({ path: `${SHOTS}/user-360.png` });
  await mctx.close();

  // Прямой вызов админ-REST токеном обычного пользователя — 403.
  const r = await request.get('/api/admin/external-llm/keys', { headers: { Authorization: `Bearer ${userToken}` } });
  expect(r.status(), 'админ-REST ключей закрыт для не-админа').toBe(403);
});

// Живой замер 360: обе темы, панель открыта шторкой, горизонтального переполнения нет.
// ui_probe на 360 панель не открывает (не кликает «Ещё» → «Ферма») — замер здесь, ui_probe
// на 1280 покрывает стандартные пороги.
for (const theme of ['light', 'dark'] as const) {
  test(`живой замер 360, ${theme === 'light' ? 'светлая' : 'тёмная'} тема: без горизонтального переполнения`, async ({ browser }) => {
    const ctx = await browser.newContext({ viewport: { width: 360, height: 800 } });
    const page = await ctx.newPage();
    const errors = collectConsoleErrors(page);
    await presets(page, token, 'admin', theme);
    await blockExternal(page);
    await gotoApp(page, `/#/project/${projectId}`);
    await openPanel(page, 360);
    await ensureExternalTab(page);
    await expect(page.locator(PANEL)).toBeVisible();
    await expect(page.getByText('Ключи площадок', { exact: true }).first()).toBeVisible({ timeout: 20000 });

    const m = await page.evaluate((panelSel: string) => {
      const panel = document.querySelector(panelSel) as HTMLElement | null;
      const tab = panel?.querySelector('button[aria-label="Внешний доступ"]')?.parentElement as HTMLElement | null;
      const measure = (el: HTMLElement | null) => el
        ? { cw: el.clientWidth, sw: el.scrollWidth, overflow: el.scrollWidth > el.clientWidth + 1 }
        : null;
      // Адресные строки блока «Подключение»: длинный URL обязан переноситься, не расширять панель.
      const codes = [...(panel?.querySelectorAll('span[style*="anywhere"]') ?? [])] as HTMLElement[];
      const doc = document.documentElement;
      return {
        theme: document.documentElement.dataset.theme,
        doc: measure(doc),
        body: measure(document.body),
        panel: measure(panel),
        tabstrip: measure(tab),
        wideValues: codes.filter(el => el.scrollWidth > el.clientWidth + 1).map(el => ({
          text: (el.textContent ?? '').slice(0, 60), cw: el.clientWidth, sw: el.scrollWidth,
        })),
      };
    }, PANEL);

    expect(m.theme, 'тема применилась').toBe(theme);
    expect(m.panel, 'панель найдена').not.toBeNull();
    expect(m.doc!.overflow, 'горизонтального переполнения документа нет').toBe(false);
    expect(m.body!.overflow, 'горизонтального переполнения body нет').toBe(false);
    expect(m.panel!.overflow, 'панель не шире своей области').toBe(false);
    expect(m.tabstrip!.overflow, 'переключатель вкладок не переполнен').toBe(false);
    expect(m.wideValues, 'адресные строки не вылезают за ширину').toEqual([]);

    // Числа замера — свидетельство приёмки (R-Ф6: ширина доказана живым замером).
    writeFileSync(`${SHOTS}/measure-360-${theme}.json`, JSON.stringify(m, null, 2));
    await page.screenshot({ path: `${SHOTS}/mobile-360-${theme}.png` });
    const real = errors.filter(e => !/net::ERR_(NETWORK_CHANGED|ABORTED|FAILED)/.test(e));
    expect(real, `ошибок в консоли нет (${theme})`).toEqual([]);
    await ctx.close();
  });
}
