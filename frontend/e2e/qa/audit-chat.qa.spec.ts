import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import { api, collectConsoleErrors, login, seed, type Api } from './helpers';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

// Аудит экрана чата: снимки состояний на ЖИВОМ стенде.
// Стенд: PLAYWRIGHT_BASE_URL (docs/operations/qa-stand.md). Движок хода — подставной
// Anthropic-совместимый мок на :18111 (audit-mock-engine.mjs): настоящий провайдер на
// стенде не отвечает (OAuth CLI протух), а без живого хода не увидеть стрим, карточку
// инструмента и завершение хода. Второй источник состояний ленты — история-фикстура
// (history.json чата на диске стенда), собранная в том же формате, что пишет сервер.

const PREFIX = 'qa-audit-';
const REPO = '/home/an/Sources/ClaudeCodeServer';
const OUT = path.join(REPO, 'docs/research/chat-audit-2026-11/screens');
const DATA_DIR = process.env.AUDIT_DATA_DIR || '/home/an/qa-kids-data';
const MOCK = process.env.AUDIT_MOCK || 'http://127.0.0.1:18111';

const DESKTOP = { width: 1440, height: 900 };
const MOBILE = { width: 390, height: 844 };

let request: APIRequestContext;
let token: string;
let client: Api;
let seeded: ReturnType<typeof seed>;
let liveChat: string;
let fixtureChat: string;
let emptyChat: string;
let projectId: string;
let rootPath: string;

async function shot(page: Page, name: string) {
  await page.screenshot({ path: path.join(OUT, `${name}.png`) });
  console.log(`SHOT ${name}`);
}

// Спрятать системные тосты: они перекрывают правый верхний угол.
async function closeToasts(page: Page) {
  for (const b of await page.getByRole('button', { name: 'Закрыть' }).all()) {
    try { await b.click({ timeout: 700 }); } catch { /* уже закрыт */ }
  }
}

async function openChat(page: Page, chatId: string) {
  await page.goto(`/#/project/${projectId}/chat/${chatId}`);
  // На мобиле вид переключается со списка чатов на чат НЕ сразу: пока грузятся
  // данные, на экране панель списка. Без ожидания панели чата снимок 02 снимал
  // список чатов вместо пустого чата.
  await page.locator('[data-testid="chat-panel"]').waitFor({ state: 'visible', timeout: 60_000 });
  await page.waitForTimeout(2500);
  await closeToasts(page);
}

// Область прокрутки ленты — ВНУТРЕННИЙ div (overflowY:auto), а не внешний
// [data-testid=chat-panel]: он flex-контейнер, его scrollTop всегда 0, и потому
// прокрутка «в начало/в середину» не сдвигала ленту — снимки выходили одинаковыми.
const FEED = '[data-testid="chat-panel"] [data-selection-scope="chat"]';

// Позиция прокрутки — чтобы отличать «прокрутилось» от «не сдвинулось».
async function feedState(page: Page): Promise<{ scrollTop: number; scrollHeight: number; clientHeight: number }> {
  return page.locator(FEED).evaluate(el => ({
    scrollTop: el.scrollTop, scrollHeight: el.scrollHeight, clientHeight: el.clientHeight,
  }));
}

// История-фикстура: длинный разговор с карточками инструментов, ошибкой и прерыванием.
function buildHistory(now: number) {
  const msgs: any[] = [];
  let t = now - 55 * 60 * 1000;
  const step = (ms: number) => { t += ms; return t; };
  msgs.push({ kind: 'session_started', model: 'aud-opus', mode: 'default' });
  const topics = [
    'Покажи структуру проекта и собери сводку по нему.',
    'Какие в нём файлы? Перечисли верхний уровень.',
    'Прочитай README и выдели главное.',
    'А что в CLAUDE.md?',
    'Собери короткую сводку по обоим файлам.',
    'Есть ли в проекте тесты?',
    'Покажи, где лежат данные.',
    'Сделай итоговый список того, что нашёл.',
  ];
  for (const q of topics) {
    msgs.push({ kind: 'user_message', text: q, timestamp: step(1000) });
    msgs.push({ kind: 'text', text: 'Смотрю корень проекта.', timestamp: step(3000) });
    msgs.push({
      kind: 'tool_use', id: `toolu_fx_${msgs.length}`, name: 'Bash',
      input: { command: 'ls -la' },
      result: 'README.md\nCLAUDE.md\ndata\n',
      startedAt: step(100), finishedAt: step(700), started: true,
    });
    msgs.push({ kind: 'text', text: 'Нашёл файлы. Собираю сводку по корню.', timestamp: step(1200) });
    msgs.push({ kind: 'result', subtype: 'success', durationMs: 5200, numTurns: 2, timestamp: step(300) });
  }
  // ход с ошибкой
  msgs.push({ kind: 'user_message', text: 'А теперь запусти сборку, она долгая.', timestamp: step(20000) });
  msgs.push({
    kind: 'tool_use', id: 'toolu_fx_err', name: 'Bash',
    input: { command: 'npm run build' },
    result: 'error: команда не найдена',
    isError: true,
    startedAt: step(100), finishedAt: step(4300), started: true,
  });
  msgs.push({ kind: 'text', text: 'Сборка упала: команда не найдена.', timestamp: step(1000) });
  msgs.push({ kind: 'error', text: 'Ход завершился с ошибкой (error)', details: 'exit code 127: npm run build — command not found', action: 'Повторить', timestamp: step(200) });
  // прерывание
  msgs.push({ kind: 'user_message', text: 'Попробуй ещё раз, но недолго.', timestamp: step(40000) });
  msgs.push({ kind: 'text', text: 'Запускаю заново, остановлю при первом ответе.', timestamp: step(1500) });
  msgs.push({ kind: 'interrupted', timestamp: step(5000) });
  // последний обмен
  msgs.push({ kind: 'user_message', text: 'Покажи, что уже успел.', timestamp: step(60000) });
  msgs.push({ kind: 'text', text: 'Успел прочитать README и запустить ls — вот сводка по файлам корня.', timestamp: step(1200) });
  msgs.push({ kind: 'result', subtype: 'success', durationMs: 5100, numTurns: 1, timestamp: step(300) });
  return msgs;
}

test.describe.configure({ mode: 'serial' });

test.beforeAll(async ({ playwright, baseURL }) => {
  request = await playwright.request.newContext({ baseURL });
  token = await login(request);
  client = api(request, token);
  seeded = seed(client);
  mkdirSync(OUT, { recursive: true });

  const stamp = Date.now();
  rootPath = `/tmp/${PREFIX}proj-${stamp}`;
  mkdirSync(rootPath, { recursive: true });
  writeFileSync(path.join(rootPath, 'README.md'), '# Демо-проект\n\nОписание проекта для аудита интерфейса.\n');
  writeFileSync(path.join(rootPath, 'CLAUDE.md'), '# Карта проекта\n\nКороткое описание.\n');
  // файл для вызова Read в подставном движке
  writeFileSync('/tmp/qa-audit-readme.md', '# Демо-проект\n\nОписание проекта для аудита интерфейса.\n');

  const p = await seeded.project(`${PREFIX}p-${stamp}`, rootPath);
  projectId = p.id;

  // Живой чат: модель — подставной движок аудита
  const live = await client.post<{ id: string }>(`/api/projects/${projectId}/sessions`, { name: `${PREFIX}live-${stamp}`, model: 'aud-opus' });
  liveChat = live.id;

  // Пустой чат — ОТДЕЛЬНЫЙ, без хода: снимки «пустого состояния» 01/02 обязаны
  // показывать ленту ДО первого сообщения. Раньше они снимались с того же живого
  // чата, где ход уже прошёл, — в кадре оказывались «перечисли 2 файла» и «План хода 2/2».
  const empty = await client.post<{ id: string }>(`/api/projects/${projectId}/sessions`, { name: `${PREFIX}empty-${stamp}` });
  emptyChat = empty.id;

  // Чат-фикстура: свою csid; историю кладём на диск ДО создания чата — иначе аккумулятор
  // сессии поднимается пустым и диск не перечитывается (SessionHistory.GetHistoryAsync).
  const csid = `${PREFIX}fixture-${stamp}`;
  const csidDir = path.join(DATA_DIR, 'sessions', csid);
  mkdirSync(csidDir, { recursive: true });
  writeFileSync(path.join(csidDir, 'history.json'), JSON.stringify(buildHistory(Date.now()), null, 2));
  const fix = await client.post<{ id: string }>(`/api/projects/${projectId}/sessions`, { name: `${PREFIX}history-${stamp}`, resumeSessionId: csid });
  fixtureChat = fix.id;
});

test.afterAll(async () => {
  if (fixtureChat) await client.del(`/api/projects/${projectId}/sessions/${fixtureChat}`);
  if (liveChat) await client.del(`/api/projects/${projectId}/sessions/${liveChat}`);
  if (emptyChat) await client.del(`/api/projects/${projectId}/sessions/${emptyChat}`);
  await seeded?.cleanup();
  await request?.dispose();
});

test('живой ход: стрим, карточка инструмента, план, завершение', async ({ page, context }) => {
  const errors = collectConsoleErrors(page);
  await context.addInitScript(tk => localStorage.setItem('cc_token', tk as string), token);
  await page.setViewportSize(DESKTOP);
  await openChat(page, liveChat);

  // Модель — подставной движок
  await page.getByRole('button', { name: /Модель:/ }).click();
  await page.waitForTimeout(800);
  await shot(page, '05-composer-model-menu');
  await page.getByText('Audit Opus').first().click();
  await page.waitForTimeout(600);
  await closeToasts(page);

  // Ход: держим ответ мока, чтобы поймать состояние «идёт»
  await fetch(`${MOCK}/mock/hold`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ on: true }) });
  await fetch(`${MOCK}/mock/path`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path: '/tmp/qa-audit-readme.md' }) });
  const box = page.getByPlaceholder('Написать Ассистенту…');
  await box.click();
  await box.fill('перечисли 2 файла в корне проекта');
  await box.press('Enter');
  await page.waitForTimeout(6000);
  await shot(page, '08-turn-running');

  await fetch(`${MOCK}/mock/release`, { method: 'POST' });
  await page.waitForTimeout(2500);
  await shot(page, '09-turn-stream');

  await page.waitForTimeout(3000);
  await shot(page, '10-turn-tool-use');

  await page.waitForTimeout(3000);
  await shot(page, '11-turn-plan');

  // Ждём конца хода: кнопка «Остановить» в композере исчезает
  await page.locator('button[title="Остановить"]').first().waitFor({ state: 'detached', timeout: 90_000 }).catch(() => console.log('кнопка «Остановить» не исчезла'));
  await page.waitForTimeout(1500);
  await shot(page, '12-turn-complete');

  // Разворачиваем карточку инструмента («N действие»)
  const group = page.getByText(/^\d+ действие/);
  if (await group.count()) {
    await group.first().click();
    await page.waitForTimeout(800);
    await shot(page, '10b-turn-tool-card-expanded');
  }

  const text = await page.locator('[data-testid=chat-panel]').innerText();
  console.log('PANEL AFTER TURN:\n' + text.slice(0, 2000));
  console.log('CONSOLE ERRORS:', JSON.stringify(errors.slice(0, 8)));
  expect(text, 'в ленте есть финальный ответ подставного движка').toContain('Готово');
});

test('состояния ленты из истории-фикстуры', async ({ page, context }) => {
  collectConsoleErrors(page);
  await context.addInitScript(tk => localStorage.setItem('cc_token', tk as string), token);
  await page.setViewportSize(DESKTOP);
  await openChat(page, fixtureChat);
  await page.waitForTimeout(1500);

  const feed = page.locator('[data-testid="chat-panel"]');
  const scroller = page.locator(FEED);

  // Начало ленты: scrollTop = 0. Проверяем, что прокрутка реально встала в ноль,
  // — иначе «верх» и «середина» выходят одинаковыми (хвост фикстуры).
  await scroller.evaluate(el => { el.scrollTop = 0; });
  await page.waitForTimeout(800);
  const top = await feedState(page);
  expect(top.scrollTop, 'лента прокручена в начало').toBe(0);
  await shot(page, '15-long-history-top');

  // Середина: 45% высоты прокрутки. Проверяем, что позиция ИЗМЕНИЛАСЬ относительно
  // верха и не совпала с хвостом.
  await scroller.evaluate(el => { el.scrollTop = Math.round(el.scrollHeight * 0.45); });
  await page.waitForTimeout(800);
  const mid = await feedState(page);
  expect(mid.scrollTop, 'позиция прокрутки в середине отличается от верха').toBeGreaterThan(top.scrollTop);
  expect(mid.scrollTop, 'середина ленты не совпала с хвостом').toBeLessThan(mid.scrollHeight - mid.clientHeight);
  await shot(page, '15-long-history-middle');

  // Хвост: до конца.
  await scroller.evaluate(el => { el.scrollTop = el.scrollHeight; });
  await page.waitForTimeout(800);
  const bottom = await feedState(page);
  expect(bottom.scrollTop, 'лента прокручена в хвост').toBeGreaterThan(mid.scrollTop);
  await shot(page, '15-long-history-bottom');

  const text = await feed.innerText();
  console.log('FIXTURE FEED (хвост):\n' + text.slice(-1200));
  expect(text, 'в фикстуре есть ошибка хода').toContain('Ход завершился с ошибкой');
});

test('пустой чат: состояния ДО первого хода', async ({ page, context }) => {
  collectConsoleErrors(page);
  await context.addInitScript(tk => localStorage.setItem('cc_token', tk as string), token);

  // Свежая сессия БЕЗ хода: лента обязана быть пустой. Раньше снимки 01/02 снимались
  // с живого чата ПОСЛЕ хода — в кадре оказывались «перечисли 2 файла» и «План хода 2/2».
  const panel = page.locator('[data-testid="chat-panel"]');
  const replies = () => panel.locator('.cc-msg').count();

  await page.setViewportSize(DESKTOP);
  await openChat(page, emptyChat);
  await page.waitForTimeout(1500);

  expect(await replies(), 'в пустом чате нет ни одной реплики').toBe(0);
  const text = await panel.innerText();
  expect(text, 'в пустом чате нет текста прошедшего хода').not.toContain('перечисли 2 файла');
  expect(text, 'в пустом чате нет карточки плана хода').not.toContain('План хода');
  expect(text, 'в пустом чате видно пустое состояние').toContain('Чем помочь?');
  await shot(page, '01-chat-empty-desktop');

  // То же на мобиле. Перезагрузка нужна: смена ширины сама по себе не перечитывает
  // адрес, и на мобиле вид остаётся «список чатов» — чат в кадр не попадал.
  await page.setViewportSize(MOBILE);
  await page.reload();
  await openChat(page, emptyChat);
  await page.waitForTimeout(1500);
  expect(await replies(), 'в пустом чате на мобиле нет ни одной реплики').toBe(0);
  // Композер виден → на экране именно чат, а не панель списка чатов
  await page.getByPlaceholder(/Написать/).first().waitFor({ state: 'visible', timeout: 30_000 });
  await shot(page, '02-chat-empty-mobile');
});

test('композер, меню и контекст', async ({ page, context }) => {
  collectConsoleErrors(page);
  await context.addInitScript(tk => localStorage.setItem('cc_token', tk as string), token);
  await page.setViewportSize(DESKTOP);
  await openChat(page, liveChat);

  // крупный план композера
  const box = page.getByPlaceholder('Написать Ассистенту…');
  const b = await box.boundingBox();
  if (b) {
    await page.screenshot({
      path: path.join(OUT, '03-composer-desktop.png'),
      clip: { x: Math.max(0, b.x - 40), y: Math.max(0, b.y - 150), width: Math.min(DESKTOP.width, 900), height: 260 },
    });
    console.log('SHOT 03-composer-desktop');
  }

  // меню «+» (прикрепить)
  await page.getByRole('button', { name: /Прикрепить файл/ }).click();
  await page.waitForTimeout(800);
  await shot(page, '04-composer-attach-menu');
  await page.keyboard.press('Escape');
  await page.mouse.click(600, 200);

  // меню выбора модели
  await page.getByRole('button', { name: /Модель:/ }).click();
  await page.waitForTimeout(800);
  await shot(page, '05b-composer-model-menu');
  await page.keyboard.press('Escape');
  await page.mouse.click(600, 200);

  // панель контекста хода
  await page.getByRole('button', { name: 'Контекст', exact: true }).click();
  await page.waitForTimeout(1200);
  await shot(page, '06-context-panel');
  await page.getByRole('button', { name: 'Добавить из…' }).click();
  await page.waitForTimeout(800);
  await shot(page, '06b-context-add-menu');

  // добавляем файл проекта в контекст хода (REST-ручка контекста) — появляется строка контекста
  await client.post(`/api/chats/${liveChat}/context/refs`, { kind: 'project-file', ref: { path: 'README.md' }, revision: 0 });
  await page.waitForTimeout(2000);
  await shot(page, '10-context-row-file');
});

test('список чатов: фильтры и группировка', async ({ page, context }) => {
  collectConsoleErrors(page);
  await context.addInitScript(tk => localStorage.setItem('cc_token', tk as string), token);
  await page.setViewportSize(DESKTOP);
  await openChat(page, liveChat);

  const grouping = page.getByRole('button', { name: /Группировка:/ });
  if (await grouping.count()) {
    await grouping.first().dispatchEvent('click');
    await page.waitForTimeout(800);
    await shot(page, '07-chat-list-grouping');
    await page.keyboard.press('Escape');
    await page.mouse.click(700, 300);
  }

  const filters = page.getByRole('button', { name: 'Фильтры и поиск' });
  if (await filters.count()) {
    await filters.first().dispatchEvent('click');
    await page.waitForTimeout(800);
    await shot(page, '07b-chat-list-filters');
    await page.keyboard.press('Escape');
  }
});

test('мобильные состояния', async ({ page, context }) => {
  collectConsoleErrors(page);
  await context.addInitScript(tk => localStorage.setItem('cc_token', tk as string), token);
  await page.setViewportSize(MOBILE);
  await openChat(page, liveChat);

  // мобильная лента с сообщениями
  await openChat(page, fixtureChat);
  await page.waitForTimeout(1200);
  await shot(page, '16-mobile-feed');

  // мобильный композер крупным планом
  const box = page.getByPlaceholder(/Написать/);
  const b = await box.boundingBox();
  if (b) {
    await page.screenshot({
      path: path.join(OUT, '17-mobile-composer.png'),
      clip: { x: 0, y: Math.max(0, b.y - 130), width: MOBILE.width, height: 260 },
    });
    console.log('SHOT 17-mobile-composer');
  }
});
