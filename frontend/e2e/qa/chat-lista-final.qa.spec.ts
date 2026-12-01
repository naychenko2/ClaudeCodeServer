import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { api, collectConsoleErrors, login, seed, type Api } from './helpers';

// Вера · первая волна правок чата (Ш2/Ш3) — приёмка на живом стенде.
// Сценарии: лента (длинная история, граница дней вне стартового окна, подгрузка вверх,
// время в подписи автора, мобильная сводка с планом 1/2, раскрытие выполненного плана,
// ошибка/прерывание/лимит), фильтры (три группы нулей мышью и клавиатурой, ненулевой
// фильтр), шапка списка чатов (три кнопки: доступное имя + title).
//
// Токен — только из логина (E2E_USER/E2E_PASS). Самодельный JWT из секрета стенда
// (data/jwt-secret.txt) и временный токен из файла НЕ переносим: и то и другое —
// машинные артефакты чужого стенда.

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '../../..');
// Каталог данных стенда — по умолчанию (DataPath не переопределён): от него зависит
// фикстура истории ленты (history.json кладётся на диск стенда). Если стенд запущен
// с переопределённым DataPath, каталог надо задать здесь тем же путём.
const DATA_DIR = path.join(REPO, 'backend/ClaudeHomeServer/bin/Debug/net10.0/data');
const OUT = path.join(REPO, '.cc-attachments/qa-chat-fixes-final');
const PREFIX = 'qa-cf-l-';

const DESKTOP = { width: 1440, height: 900 };
const MOBILE = { width: 360, height: 780 };

let request: APIRequestContext;
let token: string;
let client: Api;
let seeded: ReturnType<typeof seed>;
let projectId: string;
let fixtureChat: string;
let secondUserId: string | null = null;
let adminId = '';

// Вход произвольного пользователя стенда — по его же паре (логин/пароль): токен
// выдаёт сам стенд, подпись вручную не нужна.
async function loginAs(req: APIRequestContext, username: string, password: string): Promise<string> {
  const r = await req.post('/api/auth/login', { data: { username, password } });
  expect(r.ok(), `логин ${username} должен пройти (${r.status()})`).toBeTruthy();
  return (await r.json()).token as string;
}

// Идентификатор владельца из его же токена (claim sub) — вместо чужого hardcoded GUID.
function jwtSubject(t: string): string {
  const part = (t.split('.')[1] ?? '').replace(/-/g, '+').replace(/_/g, '/');
  const json = Buffer.from(part, 'base64').toString('utf8');
  return String((JSON.parse(json) as { sub?: string }).sub ?? '');
}

test.describe.configure({ mode: 'serial' });

// ── Фикстура истории ленты ────────────────────────────────────────────────────────────
// Формат — как пишет сервер (history.json чата на диске стенда). Файл кладём ДО создания
// чата: иначе аккумулятор сессии поднимается пустым и диск не перечитывается.
const YESTERDAY = 26 * 60 * 60 * 1000;

function todoTool(id: string, name: string, input: unknown, result: string, ts: number) {
  return { kind: 'tool_use', id, name, input, result, startedAt: ts, finishedAt: ts + 300, started: true, timestamp: ts };
}

function buildHistory(now: number, otherUserId: string | null) {
  const msgs: any[] = [{ kind: 'session_started', model: 'qa-w1', mode: 'default' }];
  const step = (ms: number) => { now += ms; return now; };

  // 60 вчерашних реплик — их начало дня уходит за стартовое окно (WINDOW_FIRST = 50)
  for (let i = 0; i < 30; i++) {
    msgs.push({ kind: 'user_message', text: `вчера вопрос ${i + 1}`, timestamp: now - YESTERDAY + i * 1000 });
    msgs.push({ kind: 'text', text: `вчера ответ ${i + 1}`, timestamp: now - YESTERDAY + i * 1000 + 500 });
  }
  // сегодня: план (снимок выполненного + текущая пачка 1 из 2)
  msgs.push({ kind: 'user_message', text: 'сегодня план', timestamp: step(1000) });
  const t1 = step(100);
  msgs.push(todoTool('tu_1', 'TaskCreate', { subject: 'Открыть корень проекта' }, 'Task #1 created successfully: Открыть корень проекта', t1));
  msgs.push(todoTool('tu_2', 'TaskCreate', { subject: 'Выбрать два файла' }, 'Task #2 created successfully: Выбрать два файла', t1 + 50));
  msgs.push(todoTool('tu_3', 'TaskUpdate', { taskId: '1', status: 'completed' }, 'Task #1 updated', t1 + 100));
  msgs.push(todoTool('tu_4', 'TaskUpdate', { taskId: '2', status: 'completed' }, 'Task #2 updated', t1 + 150));
  // следующая пачка: 1 из 2 выполнено → сводка «план 1/2»
  msgs.push(todoTool('tu_5', 'TaskCreate', { subject: 'Собрать итог' }, 'Task #3 created successfully: Собрать итог', t1 + 200));
  msgs.push(todoTool('tu_6', 'TaskCreate', { subject: 'Проверить результат' }, 'Task #4 created successfully: Проверить результат', t1 + 250));
  msgs.push(todoTool('tu_7', 'TaskUpdate', { taskId: '3', status: 'completed' }, 'Task #3 updated', t1 + 300));
  msgs.push({ kind: 'text', text: 'Готово, план выполнен частично.', timestamp: step(400) });
  // реплика другого участника — над ней подпись автора с временем (HH:MM)
  msgs.push({ kind: 'user_message', text: 'реплика второго участника', timestamp: step(300), senderUserId: otherUserId });
  // лимит цикла «до готово»
  msgs.push({ kind: 'work_loop_stopped', reason: 'limit', text: 'Цикл остановлен: достигнут лимит шагов', timestamp: step(200) });
  // ошибка хода: неизвестный подтип → «ход завершился с ошибкой», ключ в title
  msgs.push({ kind: 'result', subtype: 'qa_unknown_subtype', durationMs: 1200, numTurns: 3, timestamp: step(200) });
  // прерывание
  msgs.push({ kind: 'interrupted', timestamp: step(200) });
  // последний (успешный) итог — на нём сводная плашка turn-meta
  msgs.push({ kind: 'result', subtype: 'success', durationMs: 5200, numTurns: 1, timestamp: step(300) });
  return msgs;
}

test.beforeAll(async ({ playwright, baseURL }) => {
  request = await playwright.request.newContext({ baseURL });
  token = await login(request);
  client = api(request, token);
  adminId = jwtSubject(token);
  seeded = seed(client);
  mkdirSync(OUT, { recursive: true });

  const stamp = Date.now();
  const rootPath = `/tmp/${PREFIX}p-${stamp}`;
  mkdirSync(rootPath, { recursive: true });
  const project = await seeded.project(`${PREFIX}p-${stamp}`, rootPath);
  projectId = project.id;

  // второй участник — чтобы над чужой репликой появилась подпись автора со временем.
  // Порядок важен: чаты создаются в ЛИЧНОМ проекте, а участник добавляется после —
  // в общем проекте сервер требует руководителя, и создание чата падает с 400.
  try {
    await client.put('/api/feature-flags/shared-projects', { enabled: true });
    const uname = `${PREFIX}user2`.replace(/-/g, '_');
    const u = await client.post<{ id: string }>('/api/users', {
      username: uname, password: 'qa-w1-pass-12345', role: 'user',
    });
    secondUserId = u.id;
    // флаг «Общие проекты» у приглашаемого (иначе приглашение отклоняется)
    const u2token = await loginAs(request, uname, 'qa-w1-pass-12345');
    const u2 = api(request, u2token);
    await u2.put('/api/feature-flags/shared-projects', { enabled: true });
  } catch (e) {
    console.log('второй участник не завёлся:', String(e));
  }

  // история-фикстура на диске стенда
  const csid = `${PREFIX}fx-${stamp}`;
  const csidDir = path.join(DATA_DIR, 'sessions', csid);
  mkdirSync(csidDir, { recursive: true });
  writeFileSync(path.join(csidDir, 'history.json'), JSON.stringify(buildHistory(Date.now(), secondUserId)));
  const fix = await client.post<{ id: string }>(`/api/projects/${projectId}/sessions`, { name: `${PREFIX}feed-${stamp}`, resumeSessionId: csid });
  fixtureChat = fix.id;

  // ещё два чата — чтобы у фильтров были ненулевые счётчики
  await client.post<{ id: string }>(`/api/projects/${projectId}/sessions`, { name: `${PREFIX}second-${stamp}` });
  await client.post<{ id: string }>(`/api/projects/${projectId}/sessions`, { name: `${PREFIX}third-${stamp}` });

  // и только теперь проект становится общим: над чужой репликой появится подпись автора
  if (secondUserId) {
    try {
      const add = await client.post(`/api/projects/${projectId}/members`, { username: `${PREFIX}user2`.replace(/-/g, '_'), role: 'editor' });
      console.log('участник добавлен:', JSON.stringify(add).slice(0, 200));
    } catch (e) {
      console.log('участник не добавлен:', String(e));
    }
  }
});

test.afterAll(async () => {
  if (secondUserId) {
    try { await client.del(`/api/projects/${projectId}/members/${secondUserId}`); } catch { /* уборка best-effort */ }
    try { await client.del(`/api/users/${secondUserId}`); } catch { /* уборка best-effort */ }
  }
  await seeded?.cleanup();
  await request?.dispose();
});

async function openChat(page: Page, vp: { width: number; height: number }, chatId: string) {
  await page.setViewportSize(vp);
  await page.addInitScript(([tk, uid]) => {
    localStorage.setItem('cc_token', tk as string);
    localStorage.setItem('cc_user_id', uid as string);
  }, [token, adminId]);
  await page.goto(`/#/project/${projectId}/chat/${chatId}`);
  await page.locator('[data-testid="chat-feed"]').waitFor({ state: 'visible', timeout: 60_000 });
  await page.waitForTimeout(1200);
}

const feed = (page: Page) => page.locator('[data-testid="chat-feed"]');

// Сетевой шум стенда (ERR_NETWORK_CHANGED и подобное) — не дефект приложения: отделяем
// ошибки приложения от сбоев загрузки ресурсов окружения.
const appErrors = (errors: string[]) => errors.filter(e => !/net::ERR_|Failed to load resource/.test(e));
// Область ПРОКРУТКИ ленты — внешний div (overflowY:auto), а не контейнер chat-feed:
// у chat-feed свой scrollTop всегда 0, и прокрутка к верху не срабатывала.
const scroller = (page: Page) => page.locator('[data-selection-scope="chat"]');

test('лента: длинная история, граница дней вне стартового окна, подгрузка вверх', async ({ page }) => {
  const errors = collectConsoleErrors(page);
  await openChat(page, DESKTOP, fixtureChat);

  expect(await page.locator('[data-testid="chat-feed"]').count(), 'chat-feed ровно один').toBe(1);

  const dividers = feed(page).getByText('Вчера', { exact: true });
  expect(await dividers.count(), 'разделитель «Вчера» в окне ровно один').toBe(1);

  // плашка не липкая (в ленте нет групповой обёртки дня)
  const sticky = await dividers.first().evaluate(el => {
    let n: HTMLElement | null = el as HTMLElement;
    while (n) {
      if ((n.getAttribute('style') ?? '').includes('sticky')) return true;
      n = n.parentElement;
    }
    return false;
  });
  expect(sticky, 'разделитель ленты без липкости').toBe(false);

  // подгрузка вверх: окно расширяется, разделитель не дублируется
  const before = await feed(page).locator('[data-feed-index]').count();
  await scroller(page).evaluate(el => { el.scrollTop = 0; });
  await page.waitForTimeout(1500);
  await scroller(page).evaluate(el => { el.scrollTop = 0; });
  await page.waitForTimeout(1500);
  const after = await feed(page).locator('[data-feed-index]').count();
  console.log('узлов ленты до/после подгрузки вверх:', before, after);
  expect(after, 'окно ленты расширилось подгрузкой вверх').toBeGreaterThan(before);
  expect(await feed(page).getByText('Вчера', { exact: true }).count(), 'после подгрузки разделитель по-прежнему один').toBe(1);

  await page.screenshot({ path: path.join(OUT, '01-feed-desktop-top.png') });
  expect(appErrors(errors), 'в консоли нет ошибок приложения').toEqual([]);
});

test('лента: время в подписи автора — строго HH:MM', async ({ page }) => {
  const errors = collectConsoleErrors(page);
  await openChat(page, DESKTOP, fixtureChat);
  await feed(page).evaluate(el => { el.scrollTop = el.scrollHeight; });
  await page.waitForTimeout(800);

  const authorLines = feed(page).locator('[data-testid="message-author"]');
  const n = await authorLines.count();
  console.log('подписей автора в ленте:', n, JSON.stringify(await authorLines.allInnerTexts()));
  if (secondUserId) {
    expect(n, 'подпись автора есть (общий проект со вторым участником)').toBeGreaterThan(0);
    const times = await authorLines.locator('span[title]').allInnerTexts();
    const stamps = times.filter(t => /^\d{2}:\d{2}$/.test(t.trim()));
    expect(stamps.length, 'в подписи есть метка времени HH:MM').toBeGreaterThan(0);
    for (const s of stamps) expect(s.trim()).toMatch(/^\d{2}:\d{2}$/);
  }
  await page.screenshot({ path: path.join(OUT, '02-feed-author-time.png') });
  expect(appErrors(errors), 'в консоли нет ошибок приложения').toEqual([]);
});

test('лента: ошибка, прерывание и лимит показаны примитивами', async ({ page }) => {
  const errors = collectConsoleErrors(page);
  await openChat(page, DESKTOP, fixtureChat);
  const f = feed(page);
  await scroller(page).evaluate(el => { el.scrollTop = el.scrollHeight; });
  await page.waitForTimeout(800);

  expect(await f.locator('[data-testid="chat-error-card"]').count(), 'карточка ошибки ровно одна').toBe(1);
  expect(await f.locator('[data-testid="chat-interrupt-pill"]').count(), 'пилюля прерывания ровно одна').toBe(1);
  expect(await f.locator('[data-testid="chat-limit-pill"]').count(), 'пилюля лимита ровно одна').toBe(1);

  // неизвестный подтип ошибки: текст без скобок и без ключа, ключ — в title
  const card = f.locator('[data-testid="chat-error-card"]').first();
  const cardText = (await card.innerText()).trim();
  console.log('текст карточки ошибки:', JSON.stringify(cardText));
  expect(cardText, 'текст ошибки без скобок с подтипом').not.toMatch(/\(.+\)/);
  expect(cardText, 'текст ошибки без сырого ключа').not.toContain('qa_unknown_subtype');
  expect(cardText.toLowerCase(), 'есть фраза «ход завершился с ошибкой»').toContain('ход завершился с ошибкой');
  const keyed = await card.locator('[title="qa_unknown_subtype"]').count();
  expect(keyed, 'ключ подтипа в title').toBe(1);

  await page.screenshot({ path: path.join(OUT, '03-feed-desktop-states.png') });
  expect(appErrors(errors), 'в консоли нет ошибок приложения').toEqual([]);
});

test('лента: выполненный план свёрнут в строку и раскрывается по клику', async ({ page }) => {
  const errors = collectConsoleErrors(page);
  await openChat(page, DESKTOP, fixtureChat);
  const f = feed(page);
  await scroller(page).evaluate(el => { el.scrollTop = el.scrollHeight; });
  await page.waitForTimeout(800);

  const toggle = f.locator('[data-testid="chat-plan-toggle"]');
  expect(await toggle.count(), 'снимок плана ровно один').toBe(1);
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await expect(toggle).toContainText('План выполнен');
  await expect(toggle).toContainText('2 из 2');

  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  await expect(f.getByText('Открыть корень проекта').first()).toBeVisible();

  await page.screenshot({ path: path.join(OUT, '04-feed-plan-open.png') });
  expect(appErrors(errors), 'в консоли нет ошибок приложения').toEqual([]);
});

test('360: одна сводная плашка с «план 1/2»', async ({ page }) => {
  const errors = collectConsoleErrors(page);
  await openChat(page, MOBILE, fixtureChat);
  const f = feed(page);
  await scroller(page).evaluate(el => { el.scrollTop = el.scrollHeight; });
  await page.waitForTimeout(800);

  const meta = f.locator('[data-testid="turn-meta"]');
  const n = await meta.count();
  console.log('turn-meta на 360:', n, 'тексты:', JSON.stringify(await meta.allInnerTexts()));
  expect(n, 'сводных плашек на 360 ровно одна').toBe(1);
  const text = await meta.first().innerText();
  expect(text, 'сводка содержит «план 1/2»').toContain('план 1/2');
  expect(text, 'сводка упоминает шаги').toContain('шаг');

  await page.screenshot({ path: path.join(OUT, '05-feed-mobile-360.png') });
  expect(appErrors(errors), 'в консоли нет ошибок приложения').toEqual([]);
});

test('Ш2 · замер на 360: контролы ≥ 40×40 ( ui_probe-селектор )', async ({ page }) => {
  await openChat(page, MOBILE, fixtureChat);
  const f = feed(page);
  await scroller(page).evaluate(el => { el.scrollTop = el.scrollHeight; });
  await page.waitForTimeout(800);

  const sel = '[data-testid=chat-error-card] button, [data-testid=chat-interrupt-pill] button, [data-testid=chat-plan-toggle], [data-testid=chat-limit-pill] button';
  const boxes = await f.locator(sel).evaluateAll(els => els.map(el => {
    const r = el.getBoundingClientRect();
    return {
      testid: el.closest('[data-testid]')?.getAttribute('data-testid') ?? '(внутри карточки)',
      text: (el.textContent ?? '').trim().slice(0, 40),
      w: Math.round(r.width * 10) / 10,
      h: Math.round(r.height * 10) / 10,
    };
  }));
  console.log('Ш2-замер на 360:', JSON.stringify(boxes, null, 1));
  expect(boxes.length, 'выборка непустая (0 — вакуумный провал)').toBeGreaterThan(0);
  // критерий c1: обе кнопки «Повторить» — тач-цель не меньше 40×40 px
  const retry = boxes.filter(b => b.text === 'Повторить');
  console.log('кнопок «Повторить» в выборке:', retry.length, JSON.stringify(retry));
  expect(retry.length, 'обе кнопки «Повторить» найдены поштучно').toBe(2);
  for (const b of retry) {
    expect(b.w, `«Повторить» (${b.testid}): ширина ≥ 40 px`).toBeGreaterThanOrEqual(40);
    expect(b.h, `«Повторить» (${b.testid}): высота ≥ 40 px`).toBeGreaterThanOrEqual(40);
  }
  await page.screenshot({ path: path.join(OUT, '08-feed-mobile-controls-360.png') });
});

test('фильтры (десктоп): три группы нулей — серый текст, без клика, вне клавиатуры', async ({ page }) => {
  const errors = collectConsoleErrors(page);
  await page.setViewportSize(DESKTOP);
  await page.addInitScript(([tk, uid]) => {
    localStorage.setItem('cc_token', tk as string);
    localStorage.setItem('cc_user_id', uid as string);
  }, [token, adminId]);
  await page.goto(`/#/project/${projectId}/chat/${fixtureChat}`);
  await page.locator('[data-testid="chat-feed"]').waitFor({ state: 'visible', timeout: 120_000 });

  // Триггер фильтра перекрыт панелью-островом — кликаем событием (как в аудите чата),
  // иначе Playwright ждёт кликабельности и упирается в таймаут.
  await page.getByRole('button', { name: 'Фильтры и поиск' }).first().dispatchEvent('click');
  await page.waitForTimeout(800);

  // Поповер фильтра живёт в портале: ищем его по полю поиска (внутри — FilterContent)
  const search = page.getByPlaceholder('Поиск по названию…');
  await search.waitFor({ state: 'visible', timeout: 15_000 });
  const pop = search.locator('xpath=../..');
  const zeros = pop.locator('button[aria-disabled="true"]');
  const zeroCount = await zeros.count();
  console.log('нулевых фильтров:', zeroCount);
  expect(zeroCount, 'нулевых фильтров больше нуля').toBeGreaterThan(0);

  // три группы: Статус, Тип, Показать только — в каждой есть ноль
  for (const section of ['Статус', 'Тип', 'Показать только']) {
    // обёртка секции: заголовок → его div → div секции
    const sec = pop.getByText(section, { exact: true }).locator('xpath=../..');
    const z = sec.locator('button[aria-disabled="true"]');
    const c = await z.count();
    console.log(`группа «${section}»: нулей ${c}`);
    expect(c, `в группе «${section}» есть нулевой счётчик`).toBeGreaterThan(0);
    const style = await z.first().evaluate(el => {
      const cs = getComputedStyle(el);
      return { border: cs.borderStyle, tabIndex: (el as HTMLElement).tabIndex, color: cs.color };
    });
    expect(style.border, 'у нуля нет рамки-чипа').toBe('none');
    expect(style.tabIndex, 'у нуля tabIndex = -1').toBe(-1);
  }

  // клик по нулю не меняет фильтр
  const before = await zeros.first().evaluate(el => el.outerHTML);
  await zeros.first().dispatchEvent('click');
  await page.waitForTimeout(600);
  const after = await zeros.first().evaluate(el => el.outerHTML);
  expect(after, 'клик по нулю ничего не меняет').toBe(before);

  // клавиатура: нулевой фильтр ВЫШЕ из табуляции (tabIndex = -1) — при обходе Tab
  // с поля поиска фокус на нём не встаёт. Проверяем обходом, а не вызовом focus():
  // программно сфокусировать элемент с tabIndex = -1 можно.
  await search.focus();
  const reached = await zeros.first().evaluate(el => {
    const target = el as HTMLElement;
    for (let i = 0; i < 40; i++) {
      const before = document.activeElement;
      // следующий фокусируемый элемент по порядку DOM
      const all = Array.from(document.querySelectorAll<HTMLElement>('a[href],button,input,select,textarea,[tabindex]'))
        .filter(n => n.tabIndex >= 0 && !n.hasAttribute('disabled'));
      // activeElement — HTMLElement (body либо элемент); иначе он не в списке фокусируемых
      const idx = before instanceof HTMLElement ? all.indexOf(before) : -1;
      const next = all[idx + 1];
      if (!next) break;
      next.focus();
      if (document.activeElement === target) return true;
    }
    return false;
  });
  expect(reached, 'нулевой фильтр не попадает в табуляцию').toBe(false);

  // ненулевой фильтр работает: клик меняет вид чипа
  const nz = pop.locator('button:not([aria-disabled="true"])').filter({ hasText: /\d/ });
  console.log('ненулевых чипов в поповере:', await nz.count());
  expect(await nz.count(), 'есть ненулевые счётчики').toBeGreaterThan(0);
  const chip = nz.first();
  const chipBefore = await chip.evaluate(el => el.getAttribute('style') ?? '');
  await chip.dispatchEvent('click');
  await page.waitForTimeout(600);
  const chipAfter = await chip.evaluate(el => el.getAttribute('style') ?? '');
  console.log('чип до/после клика:', chipBefore.slice(0, 140), '||', chipAfter.slice(0, 140));
  expect(chipAfter, 'ненулевой фильтр меняет состояние чипа').not.toBe(chipBefore);

  await page.screenshot({ path: path.join(OUT, '06-filters-desktop.png') });
  expect(appErrors(errors), 'в консоли нет ошибок приложения').toEqual([]);
});

test('фильтры (мобильный): те же нули в шторке', async ({ page }) => {
  const errors = collectConsoleErrors(page);
  await page.setViewportSize(MOBILE);
  await page.addInitScript(([tk, uid]) => {
    localStorage.setItem('cc_token', tk as string);
    localStorage.setItem('cc_user_id', uid as string);
  }, [token, adminId]);
  // на мобильном список чатов — отдельный экран: открываем проект, а не чат
  await page.goto(`/#/project/${projectId}`);
  await page.waitForTimeout(4000);

  const trigger = page.getByRole('button', { name: /Фильтры/ }).first();
  await trigger.waitFor({ state: 'visible', timeout: 30_000 });
  expect(await trigger.count(), 'триггер фильтров на мобильном есть').toBeGreaterThan(0);
  await trigger.dispatchEvent('click');
  await page.waitForTimeout(1000);

  const search = page.getByPlaceholder('Поиск по названию…');
  await search.waitFor({ state: 'visible', timeout: 15_000 });
  const sheet = search.locator('xpath=../..');
  const zeros = sheet.locator('button[aria-disabled="true"]');
  const zeroCount = await zeros.count();
  console.log('нулевых фильтров в мобильной шторке:', zeroCount);
  expect(zeroCount, 'в мобильной шторке нулевые счётчики есть').toBeGreaterThan(0);

  const style = await zeros.first().evaluate(el => {
    const cs = getComputedStyle(el);
    return { border: cs.borderStyle, tabIndex: (el as HTMLElement).tabIndex };
  });
  expect(style.border, 'у нуля нет рамки-чипа').toBe('none');
  expect(style.tabIndex, 'у нуля tabIndex = -1').toBe(-1);

  const before = await zeros.first().evaluate(el => el.outerHTML);
  await zeros.first().dispatchEvent('click');
  await page.waitForTimeout(500);
  expect(await zeros.first().evaluate(el => el.outerHTML), 'клик по нулю ничего не меняет').toBe(before);

  await page.screenshot({ path: path.join(OUT, '07-filters-mobile-360.png') });
  expect(appErrors(errors), 'в консоли нет ошибок приложения').toEqual([]);
});

test('шапка списка чатов: у трёх кнопок есть доступное имя и title', async ({ page }) => {
  const errors = collectConsoleErrors(page);
  await page.setViewportSize(DESKTOP);
  await page.addInitScript(([tk, uid]) => {
    localStorage.setItem('cc_token', tk as string);
    localStorage.setItem('cc_user_id', uid as string);
  }, [token, adminId]);
  await page.goto(`/#/project/${projectId}/chat/${fixtureChat}`);
  await page.locator('[data-testid="chat-feed"]').waitFor({ state: 'visible', timeout: 60_000 });
  await page.waitForTimeout(800);

  for (const name of ['Группировка', 'Архивные', 'Новый чат']) {
    const btn = page.getByRole('button', { name, exact: true }).first();
    expect(await btn.count(), `кнопка «${name}» найдена по доступному имени`).toBeGreaterThan(0);
    const title = await btn.getAttribute('title');
    console.log(`«${name}» → title:`, JSON.stringify(title));
    expect((title ?? '').trim(), `у «${name}» есть подсказка title`).not.toBe('');
  }

  // Намеренно скрытые подсказки: IconButton без title остаётся без него (Ш3 менял только
  // правило «title при явном ariaLabel»). Ищем кнопки с доступным именем и БЕЗ title.
  const noTitle = await page.locator('button[aria-label]:not([title])').evaluateAll(
    els => els.map(el => el.getAttribute('aria-label')).slice(0, 8));
  console.log('кнопок с именем и без title:', JSON.stringify(noTitle));

  await page.screenshot({ path: path.join(OUT, '07-chat-list-toolbar.png') });
  expect(appErrors(errors), 'в консоли нет ошибок приложения').toEqual([]);
});
