// QA-REFUSED-CONTRACT · сквозная проверка контракта отказа на слитом состоянии master
// (задача 0e77ab13; контракт b49bb364, ревью 29c43d8d; S-SRV-8/S-SRV-9).
//
// Стенд: worktree ветки fix/rest-report-live-delivery (HEAD содержит fc4917e75 и 410962bfb),
// порт 5512, DataPath /home/an/qa-kids-data (фикстуры заведены вручную до прогона). Фейковый
// Anthropic-SSE движок на :18099 (провайдер qa из appsettings.Local.json) — для живых
// принятых ходов (.cc-attachments/qa-refused/fake-anthropic.py).
//
// Фикстуры (по пути TurnIntakeRefusedOutcomeTests):
//  A) отказ не-владельца детского чата: урок ребёнка qa_refused_child, отправитель —
//     qa_refused_stranger (опекун-куратор, Editor проекта-предмета, не владелец);
//  B) отказ сферы персоны: чат с сферной персоной «QA Сферная», чат её проекта вышел из её сферы.
// Контроль: обычный чат qa-refused-control (принятая реплика; сбой до хаба; «Повторить» на клике).
//
// Отправка — настоящим композером приложения (тот же путь useSession → SendMessage, чей
// исход проверяется), не «сырым» хабом: живая refusal-карточка приходит в то же подключение.

import { test, expect, type Page, type WebSocketRoute } from '@playwright/test';
import { readFileSync } from 'node:fs';

const BASE = process.env.PLAYWRIGHT_BASE_URL || 'http://127.0.0.1:5512';
const FAKE_DIR = '/home/an/Sources/ClaudeCodeServer/.cc-attachments/qa-refused';
const RUN = process.env.QA_REFUSED_RUN || Date.now().toString(36).slice(-6);
const N = (s: string) => `QA-refused ${RUN} ${s}`;

const report: string[] = [];
function note(s: string) { report.push(s); console.log(s); }
test.afterAll(() => { console.log('ИТОГ-QA-REFUSED\n' + report.join('\n')); });

const tokens: Record<string, string> = {};
async function login(user: string): Promise<string> {
  if (tokens[user]) return tokens[user];
  for (let i = 0; i < 12; i++) {
    const r = await fetch(`${BASE}/api/auth/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: user, password: '12345' }),
    });
    if (r.status === 200) { tokens[user] = (await r.json()).token; return tokens[user]; }
    if (r.status !== 429) throw new Error(`login ${user}: ${r.status}`);
    await new Promise(r => setTimeout(r, 12000));
  }
  throw new Error(`login ${user}: лимит входа`);
}

async function api(token: string, method: string, path: string, body?: unknown) {
  const r = await fetch(`${BASE}${path}`, {
    method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const txt = await r.text();
  let parsed: any = txt;
  try { parsed = JSON.parse(txt); } catch { /* текст */ }
  return { status: r.status, body: parsed };
}

// Вход в приложение под токеном (тот же приём, что в прежних QA-спеках).
async function uiLogin(page: Page, user: string) {
  const token = await login(user);
  await page.goto(`${BASE}/#/home`);
  await page.evaluate(async (t) => {
    sessionStorage.setItem('cc_token', t);
    localStorage.setItem('cc_token', t);
    const me = await fetch('/api/auth/me', { headers: { Authorization: `Bearer ${t}` } });
    const m: any = await me.json();
    sessionStorage.setItem('cc_user_id', m.userId || '');
    if (m.role) sessionStorage.setItem('cc_role', m.role);
  }, token);
  await page.reload();
  await page.waitForTimeout(1500);
}

// Проектный чат открывается маршрутом проекта (личный — /#/chat/{id}).
// Примечание по стенду: диплинк #/project/{pid}/chat/{id} и канал cc_pending_project_chat
// проигрывают автовыбору свежайшего чата (SessionList.tsx:507) — на чате с именем они
// не дают нужного. Поэтому пользовательский путь: полная загрузка на диплинк проекта,
// затем клик по карточке чата (ChatCard root — role="button", SessionList.tsx:1209).
async function openChat(page: Page, projectId: string, sessionId: string) {
  await page.goto(`${BASE}/#/project/${projectId}/chat/${sessionId}`);
  await page.reload();
  await page.waitForTimeout(2500);
}

// Тот же путь, но чат берётся кликом по имени — надёжный выбор нужного чата.
async function openChatByName(page: Page, projectId: string, chatName: string) {
  await page.goto(`${BASE}/#/project/${projectId}`);
  await page.reload();
  const re = new RegExp(chatName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const card = page.getByRole('button', { name: re }).first();
  await card.waitFor({ timeout: 20_000 });
  await card.click();
  await page.waitForTimeout(2000);
}

// Отправка настоящим композером: fill + Enter (тот же путь, что у пользователя).
async function sendViaComposer(page: Page, text: string) {
  const composer = page.locator('textarea.cc-composer-input');
  await composer.waitFor({ timeout: 20_000 });
  await composer.fill(text);
  await composer.press('Enter');
  await page.waitForTimeout(3000);
}

// Тело последнего запроса фейкового движка: что реально ушло в сеть.
function fakeLastBody(): string {
  try {
    const names = readFileSync(`${FAKE_DIR}/fake-requests.log`, 'utf8').trim().split('\n').filter(Boolean);
    for (let i = names.length - 1; i >= 0; i--) {
      const m = /body=([^\s]+\.bin)/.exec(names[i]);
      if (m) return readFileSync(`${FAKE_DIR}/${m[1]}`, 'utf8');
    }
    return '';
  } catch { return ''; }
}

// Счёт запросов к движку: по нему ждём НОВЫЙ запрос (после клика «Повторить»).
function fakeReqCount(): number {
  try {
    return readFileSync(`${FAKE_DIR}/fake-requests.log`, 'utf8').split('\n').filter(l => l.includes('body=')).length;
  } catch { return 0; }
}

async function fakeWaitNewBody(prev: number, timeoutMs: number): Promise<string> {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    if (fakeReqCount() > prev) return fakeLastBody();
    await new Promise(r => setTimeout(r, 2000));
  }
  return '';
}

// Последняя user-реплика тела запроса: что именно ушло в сеть этим ходом.
function lastUserText(body: string): string {
  try {
    const j = JSON.parse(body);
    const msgs = j.messages || [];
    for (let i = msgs.length - 1; i >= 0; i--) {
      if (msgs[i].role !== 'user') continue;
      const c = msgs[i].content;
      if (typeof c === 'string') return c;
      if (Array.isArray(c)) return c.map((p: any) => p.text || '').join(' ');
    }
    return '';
  } catch { return ''; }
}

// Текст ленты (без шапки/композера): по нему судим «что нарисовано».
async function feedText(page: Page): Promise<string> {
  return page.evaluate(() => {
    const el = document.querySelector('[data-feed-index]')?.closest('div');
    const root = el?.parentElement ?? document.body;
    return (root as HTMLElement).innerText;
  });
}

// Шлюз хаба: пока down=true, каждое новое подключение к /hubs/session обрывается
// (приложение уходит в offline). down=false — connectToServer(): прозрачная передача,
// хаб живой. Без connectToServer Playwright «мочит» соединение, и SignalR висел бы на
// handshake даже при снятом флаге. drop() — оборвать ЖИВОЕ соединение: тот самый момент
// «сбой до SendMessage» (invoke краснится сразу, локальная очередь не включается —
// она для офлайна). Гейт ставится ДО открытия чата: иначе живое соединение не поймано.
async function hubGate(page: Page): Promise<{ setDown: (down: boolean) => void; drop: () => void }> {
  let down = false;
  // SignalR при закрытом WS тихо падает на SSE/long-polling (HTTP на том же /hubs/session) —
  // гейт держит ОБА транспорта.
  let live: WebSocketRoute | null = null;
  await page.route(/\/hubs\/session/, r => { if (down) r.abort(); else r.fallback(); });
  await page.routeWebSocket(/\/hubs\/session/, ws => {
    if (down) { ws.close(); return; }
    live = ws;
    ws.connectToServer();
  });
  return {
    setDown: (v: boolean) => { down = v; },
    drop: () => { try { live?.close(); } catch { /* уже закрыто */ } },
  };
}

const waitAnswer = (page: Page) => page.waitForFunction(
  () => document.body.innerText.includes('Готово.'), { timeout: 90_000 },
).then(() => true).catch(() => false);

test.describe.configure({ mode: 'serial' });
// Тест 2 длинный: живой ход + сбой хаба + ожидание нового запроса движка.
test.setTimeout(480_000);

let adminToken = '';
let childToken = '';
let strangerToken = '';    // куратор-Editor: взрослый, который видит уроки (ребёнок сам
                           // читает историю только через хаб — REST-ручки закрыты гейтом И1)
let subjectProjectId = ''; // проект-предмет ребёнка
let zoneProjectId = '';    // обычный проект фикстуры
let childChatId = '';      // урок ребёнка (отказ не-владельца)
let zoneChatId = '';       // чат с сферной персоной (отказ сферы)

test.beforeAll(async () => {
  adminToken = await login('admin');
  childToken = await login('qa_refused_child');
  strangerToken = await login('qa_refused_stranger');

  // Опекун ребёнка = чужой пользователь: ChildCuratorSync делает его Editor проекта-предмета
  // (видит уроки, не владеет ими) — та же фигура, что «куратор читает, но не пишет» в B8d.
  const users = (await api(adminToken, 'GET', '/api/users')).body as any[];
  const childId = users.find(u => u.username === 'qa_refused_child')?.id;
  const strangerId = users.find(u => u.username === 'qa_refused_stranger')?.id;
  expect(childId && strangerId, 'учётки фикстуры должны быть на стенде').toBeTruthy();
  const prof = await api(adminToken, 'PUT', `/api/users/${childId}/child-profile`, {
    enabled: true,
    guardianUserIds: [strangerId],
    providerKey: 'qa', model: 'qa-opus', acknowledgeRouteRisk: true,
    spaces: { lessons: { windows: [{ from: '00:00', to: '23:59', weekdays: [1, 2, 3, 4, 5, 6, 7] }], dailyMinutes: 120 } },
    subjects: [{ id: 'qa-refused-subj', label: 'QA Предмет', glyph: '★', color: 'info', enabled: true }],
  });
  expect(prof.status, `профиль ребёнка: ${prof.status} ${JSON.stringify(prof.body)}`).toBeLessThan(400);

  // Фикстура A: новый урок ребёнка (тот же путь, что MkChildLessonAsync: детский чат,
  // отправитель не владелец).
  const subjectProjects = (await api(childToken, 'GET', '/api/projects')).body as any[];
  const subjectProject = subjectProjects.find(p => p.childSubjectId === 'qa-refused-subj');
  expect(subjectProject, 'проект-предмет фикстуры должен быть на стенде').toBeTruthy();
  subjectProjectId = subjectProject.id;
  const lesson = await api(childToken, 'POST', '/api/child/spaces/lessons/chat', { subject: 'qa-refused-subj' });
  expect([200, 201].includes(lesson.status), `урок: ${lesson.status} ${JSON.stringify(lesson.body)}`).toBeTruthy();
  childChatId = lesson.body.sessionId;

  // Фикстура B: чат с сферной персоной в проекте вне её сферы.
  const projects = (await api(adminToken, 'GET', '/api/projects')).body as any[];
  const zoneProject = projects.find(p => p.name === 'qa-refused-zone');
  expect(zoneProject, 'проект фикстуры сферы должен быть на стенде').toBeTruthy();
  zoneProjectId = zoneProject.id;
  const personas = (await api(adminToken, 'GET', '/api/personas')).body as any[];
  const spherePersona = personas.find(p => p.name === 'QA Сферная');
  expect(spherePersona, 'сферная персона фикстуры должна быть на стенде').toBeTruthy();
  const chat = await api(adminToken, 'POST', `/api/projects/${zoneProject.id}/sessions`,
    { name: N('zone-chat'), personaId: spherePersona.id });
  expect(chat.status, `чат сферы: ${chat.status} ${JSON.stringify(chat.body)}`).toBeLessThan(400);
  zoneChatId = chat.body.id;

  // Контроль: обычный чат с моделью фейкового движка (живые принятые ходы).
  const control = await api(adminToken, 'POST', `/api/projects/${zoneProject.id}/sessions`,
    { name: N('control-chat'), model: 'qa-opus' });
  expect([200, 201].includes(control.status), `контрольный чат: ${control.status}`).toBeTruthy();
  const control2 = await api(adminToken, 'POST', `/api/projects/${zoneProject.id}/sessions`,
    { name: N('control2-chat'), model: 'qa-opus' });
  expect([200, 201].includes(control2.status), `второй контрольный чат: ${control2.status}`).toBeTruthy();
});

// ── П1+П2+П5+П6: отказ не-владельца детского чата ───────────────────────────────
test('1 отказ не-владельца: ни баллона, ни второй ошибки; одна карточка без «Повторить»; история и статус чистые; следующий ход ребёнка идёт', async ({ page }) => {
  const marker = N('чужая реплика');

  // Чат ребёнка открывает чужой взрослый (куратор-Editor): в проекте-предмете его единственный
  // чат — этот урок; автовыбор списка приводит к нему же.
  await uiLogin(page, 'qa_refused_stranger');
  await openChat(page, subjectProjectId, childChatId);
  await sendViaComposer(page, marker);

  const feed = await feedText(page);
  // П1: баллона реплики нет, карточка отказа одна, второй ошибки нет.
  expect(feed.includes(marker), 'отклонённая реплика нарисовала баллон').toBeFalsy();
  const refusalCount = (feed.match(/владелец-ребёнок/g) ?? []).length;
  expect(refusalCount, `карточка отказа не-владельцу: ${refusalCount}`).toBe(1);
  const errCards = (feed.match(/Ход детского чата/g) ?? []).length;
  expect(errCards, `вторящаяся ошибка в ленте: ${errCards}`).toBe(1);
  // П2: под карточкой нет «Повторить» (сервер прислал canRetry=false).
  expect(await page.getByRole('button', { name: 'Повторить' }).count(),
    'под карточкой отказа есть «Повторить»').toBe(0);
  // П5 (веб-лента): плашки «ход завершился с ошибкой» нет (S-SRV-9).
  expect(feed, 'в ленте появилась плашка «ход завершился с ошибкой»').not.toContain('ход завершился с ошибкой');

  // П5 (история): ни реплики, ни result-кадра subtype=error; ровно одна карточка отказа.
  const hist = await api(strangerToken, 'GET', `/api/projects/${subjectProjectId}/sessions/${childChatId}/history`);
  const stored = (Array.isArray(hist.body) ? hist.body : hist.body.items) as any[];
  expect(stored.filter(m => m.kind === 'user_message'), 'отклонённая реплика легла в историю').toHaveLength(0);
  expect(stored.filter(m => m.kind === 'error'), 'карточка отказа в истории не одна').toHaveLength(1);
  expect(stored.filter(m => m.kind === 'result' && m.subtype === 'error'),
    'в истории появился result-кадр subtype=error (S-SRV-9)').toHaveLength(0);
  note(`П5-история: error=${stored.filter(m => m.kind === 'error').length}, result-error=0, user=0`);

  // П6: статус чата после отказа — не Error.
  const sessions = (await api(strangerToken, 'GET', `/api/projects/${subjectProjectId}/sessions`)).body as any[];
  const status = (Array.isArray(sessions) ? sessions : (sessions as any).items)
    .find((s: any) => s.id === childChatId)?.status ?? 'нет в списке';
  note(`П6-статус: ${status}`);
  expect(status, `статус чата после отказа: ${status}`).not.toBe('error');

  // П5 (детская лента): тот же чат глазами ребёнка — одна плашка сбоя, без «ход завершился с
  // ошибкой». По дизайну (childFeedFilter.ts:44-52) сырой текст отказа ребёнку не показывается:
  // не-маршрутный error рисует общую спокойную плашку CHILD_TURN_ERROR_TEXT.
  await uiLogin(page, 'qa_refused_child');
  // Самый свежий урок — наш (список сортирован newest). После входа ребёнка открытый
  // проект-предмет сохраняется — панель уроков уже перед ним; если бы нет — клик по плитке.
  const lessonRow = page.locator('[data-testid="child-lesson-row"]').first();
  const opened = await lessonRow.waitFor({ timeout: 10_000 }).then(() => true).catch(() => false);
  if (!opened) {
    const subjectTile = page.locator('[data-testid="child-subject-tile-qa-refused-subj"]');
    if (await subjectTile.count()) {
      await subjectTile.click();
    } else {
      await page.locator('[data-testid^="child-subject-tile-"]').first().click();
    }
    await lessonRow.waitFor({ timeout: 20_000 });
  }
  await lessonRow.click();
  // В детской ленте плашка рисуется без data-feed-index (ChatPanel.tsx:2280-2292) — ждём саму плашку.
  await page.waitForSelector('[data-child-turn-error]', { timeout: 20_000 });
  const childFeed = await feedText(page);
  const childErrPlates = await page.locator('[data-child-turn-error]').count();
  note(`П5-детская-лента: плашек-ошибок ${childErrPlates}, спокойная плашка: ${childFeed.includes('Помощник сейчас не может ответить')}, сырой текст отказа показан: ${childFeed.includes('владелец-ребёнок')}`);
  expect(childErrPlates, `в детской ленте плашек ошибки: ${childErrPlates}`).toBe(1);
  expect(childFeed, 'в детской ленте нет спокойной плашки сбоя').toContain('Помощник сейчас не может ответить');
  expect(childFeed, 'в детской ленте появилась плашка «ход завершился с ошибкой»').not.toContain('ход завершился с ошибкой');

  // П6: чат не остался занятым — своё сообщение ребёнка доходит до процесса.
  const ownMarker = N('свой урок');
  await sendViaComposer(page, ownMarker);
  const ownFeed = await feedText(page);
  expect(ownFeed.includes(ownMarker), 'после отказа своя реплика ребёнка не нарисовалась').toBeTruthy();
  const answered = await waitAnswer(page);
  note(`П6-живой-ход-ребёнка: баллон есть, ответ дошёл=${answered}`);
  expect(answered, 'после отказа следующий ход ребёнка не дошёл до процесса').toBeTruthy();
});

// ── П1+П2+П5 на отказе сферы; П3 на клике «Повторить» ───────────────────────────
test('2 отказ сферы: одна карточка с «Сменить собеседника», без «Повторить»; история чистая; «Повторить» на обычной карточке отправляет свою последнюю реплику, не чужую', async ({ page }) => {
  const marker = N('реплика вне сферы');

  // Гейт ставим ДО входа: живое соединение хаба нужно поймать (drop рвёт именно его).
  const gate = await hubGate(page);
  await uiLogin(page, 'admin');
  await openChatByName(page, zoneProjectId, N('zone-chat'));
  await sendViaComposer(page, marker);

  const feed = await feedText(page);
  expect(feed.includes(marker), 'отклонённая сферная реплика нарисовала баллон').toBeFalsy();
  const refusalCount = (feed.match(/Смените собеседника/g) ?? []).length;
  expect(refusalCount, `карточка отказа сферы: ${refusalCount}`).toBe(1);
  expect(await page.getByRole('button', { name: 'Повторить' }).count(),
    'под карточкой отказа сферы есть «Повторить»').toBe(0);
  expect(await page.getByRole('button', { name: 'Сменить собеседника' }).count(),
    'у отказа сферы нет предложения сменить собеседника').toBe(1);
  expect(feed, 'в ленте появилась плашка «ход завершился с ошибкой»').not.toContain('ход завершился с ошибкой');

  const hist = await api(adminToken, 'GET', `/api/projects/${zoneProjectId}/sessions/${zoneChatId}/history`);
  const stored = (Array.isArray(hist.body) ? hist.body : hist.body.items) as any[];
  expect(stored.filter(m => m.kind === 'user_message'), 'сферная реплика легла в историю').toHaveLength(0);
  expect(stored.filter(m => m.kind === 'error'), 'карточка отказа в истории не одна').toHaveLength(1);
  expect(stored.filter(m => m.kind === 'result' && m.subtype === 'error'),
    'в истории появился result-кадр subtype=error (S-SRV-9)').toHaveLength(0);
  note('П5-история(сфера): error=1, result-error=0, user=0');

  // П3 (механизм на клике, обычный чат): принятая реплика M1, затем сбой до хаба M2 —
  // «Повторить» под клиентской ошибкой отправляет ПОСЛЕДНЮЮ принятую реплику M1.
  // Ровно этот механизм закрыт на карточке отказа через canRetry=false (П1/П2 выше).
  await openChatByName(page, zoneProjectId, N('control-chat'));
  const m1 = N('свой первый');
  await sendViaComposer(page, m1);
  const ok1 = await waitAnswer(page);
  note(`П3-подготовка: ход M1 дошёл=${ok1}`);
  expect(ok1, 'контрольный живой ход не дошёл до процесса').toBeTruthy();
  // Ход должен честно завершиться: пока isWaiting, композер в состоянии «ждёт ответа».
  await page.waitForTimeout(25_000);

  // П3 «сбой до SendMessage»: рвём ЖИВОЕ соединение прямо перед отправкой. SignalR после
  // такого обрыва уходит в Reconnecting (onclose почти недостижим: делегат ретраев всегда
  // отдаёт число, offline.ts:257), приложение ещё online — композер жив. Отправка упирается
  // в 8-секундный отказ ensureConnected (signalr.ts:130) → «Ошибка отправки» с canRetry=true.
  const reqBefore = fakeReqCount();
  gate.setDown(true);
  gate.drop();
  const m2 = N('сбой до хаба');
  await sendViaComposer(page, m2);
  const hasErr = await page.waitForFunction(
    () => document.body.innerText.includes('Ошибка отправки'), { timeout: 30_000 },
  ).then(() => true).catch(() => false);
  const feedAfterFail = await feedText(page);
  note(`П3: клиентская ошибка=${hasErr}, баллона нет=${!feedAfterFail.includes(m2)}`);
  expect(hasErr, 'при сбое до хаба нет клиентской ошибки').toBeTruthy();
  expect(feedAfterFail.includes(m2), 'неотправленная реплика всё равно нарисовалась баллоном').toBeFalsy();

  // «Повторить» у карточки показывается при online (ChatItemView.tsx:2317): возвращаем хаб
  // (соединение под снятым гейтом поднимется) и ждём кнопку.
  gate.setDown(false);
  const retry = page.getByRole('button', { name: 'Повторить' });
  const hasRetry = await retry.first().waitFor({ timeout: 40_000 }).then(() => true).catch(() => false);
  note(`П3: «Повторить» после возврата хаба: ${hasRetry}`);
  expect(hasRetry, 'после возврата хаба у карточки сбоя нет «Повторить»').toBeTruthy();

  await retry.first().click();
  // Что ушло в сеть — по НОВОМУ запросу движка: его последняя user-реплика.
  const body = await fakeWaitNewBody(reqBefore, 120_000);
  const last = lastUserText(body);
  const sentM1 = last.includes('свой первый');
  const sentM2 = last.includes('сбой до хаба');
  note(`П3-клик: в сеть ушла M1(прежняя)=${sentM1}, M2(неотправленная)=${sentM2}`);
  expect(sentM1, '«Повторить» не отправил предыдущую реплику этого чата').toBeTruthy();
  expect(sentM2, '«Повторить» отправил неотправленную реплику').toBeFalsy();
});

// ── П4: контроль принятой реплики и сбоя до SendMessage ─────────────────────────
test('3 контроль: принятая реплика рисует ровно один баллон; сбой до хаба даёт клиентскую ошибку с «Повторить»', async ({ page }) => {
  const gate = await hubGate(page); // до входа: живое соединение нужно поймать
  await uiLogin(page, 'admin');
  await openChatByName(page, zoneProjectId, N('control2-chat')); // чистая лента: «Готово.» в ней появляется только от своего хода

  // Принятая реплика: ровно один баллон.
  const accepted = N('принятая реплика');
  await sendViaComposer(page, accepted);
  const feed = await feedText(page);
  const re = new RegExp(accepted.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g');
  const occurrences = (feed.match(re) ?? []).length;
  note(`П4-принятая: баллонов ${occurrences}`);
  expect(occurrences, `принятая реплика нарисована ${occurrences} раз(а), ожидается один`).toBe(1);
  const answered = await waitAnswer(page);
  expect(answered, 'принятый ход не дошёл до процесса').toBeTruthy();

  // Сбой отправки ДО SendMessage: рвём живое соединение прямо перед отправкой (тот же
  // механизм, что в П3): Reconnecting + 8-секундный отказ ensureConnected → карточка.
  gate.setDown(true);
  gate.drop();
  const offline = N('нет связи');
  await sendViaComposer(page, offline);
  const hasClientError = await page.waitForFunction(
    () => document.body.innerText.includes('Ошибка отправки'), { timeout: 30_000 },
  ).then(() => true).catch(() => false);
  const feed2 = await feedText(page);
  note(`П4-нет-связи: клиентская ошибка=${hasClientError}, баллона нет=${!feed2.includes(offline)}`);
  expect(hasClientError, 'при сбое до хаба нет клиентской ошибки').toBeTruthy();
  expect(feed2.includes(offline), 'неотправленная реплика нарисовалась баллоном').toBeFalsy();
  // «Повторить» — при online (ChatItemView.tsx:2317): возвращаем хаб и ждём реконнекта.
  gate.setDown(false);
  const hasRetry = await page.getByRole('button', { name: 'Повторить' }).first()
    .waitFor({ timeout: 40_000 }).then(() => true).catch(() => false);
  note(`П4-нет-связи: «Повторить» после возврата хаба=${hasRetry}`);
  expect(hasRetry, 'у клиентской ошибки нет кнопки «Повторить»').toBeTruthy();
});
