// QA-Г40 · приёмка «Детский режим» после возврата финала 6e62cc21.
// Стенд: http://127.0.0.1:5561 (worktree kids-first-entry, ветка fix/kids-first-entry).
// Фронт раздаётся из frontend/dist этого дерева (собран заново перед прогоном), бэк — dotnet run.
//
// Проверяем (по постановке приёмки):
//   С1 — отзыв согласия галкой при живом маршруте сохраняется без 400 (было route_risk_unacknowledged);
//         смена маршрута без согласия — по-прежнему громкий отказ;
//   С2 — свежий ввод взрослого не пропадает, пока приходит ответ сервера (очередь неподтверждённых правок);
//   С3 — заголовок отказа «чат не тот» нейтральный (360 и 1280), причину называет текст сервера;
//   С5 — настоящий откат отказавшего PUT (500 на провижне предмета) возвращает снимок, снятый
//         ДО записи: отозванное согласие не воскресает, более позднее согласие ребёнка не затирается,
//         маршрут прежний; отказ валидатора и выключение режима профиль не портят;
//   С6 — два быстрых сохранения профиля: оба 200, тьютор один и живой.
//
// Фикстура: ребёнок qa_g40_child (container), профиль с живым маршрутом qa/qa-opus и предметом math.
// Уборка — в afterAll (пользователь удаляется).

import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import { mkdirSync, readFileSync, writeFileSync, rmSync, existsSync, statSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { ADMIN_U, ADMIN_PW, loginViaUi, openUserManagement, openChildSettings, call, tokenOf } from './kids-w5-helpers';

const BASE = process.env.PLAYWRIGHT_BASE_URL || 'http://127.0.0.1:5561';
const CHILD_U = 'qa_g40_child';
const CHILD_PW = 'Childqa12345';
const SHOTS = resolve(process.cwd(), '.cc-attachments/qa/kids-g40/shots');
// Конфиг этого дерева — запасной источник каталога данных стенда: DataPath указывает на
// projects.json, рядом лежат users.json и personas.json.
const STAND_CONFIG = resolve(process.cwd(), '../../../backend/ClaudeHomeServer/appsettings.Local.json');

// Каталог данных стенда. Стенд может быть поднят не на этом дереве и с чужим appsettings,
// поэтому каталог называет окружение (QA_DATA_PATH — тот каталог, где лежит его projects.json);
// конфиг этого дерева — только запасной путь для прогона «стенд рядом».
function standDataDir(): string {
  const fromEnv = process.env.QA_DATA_PATH;
  if (fromEnv) return resolve(fromEnv);
  const cfg = JSON.parse(readFileSync(STAND_CONFIG, 'utf8'));
  return dirname(String(cfg.DataPath));
}

const ROUTE = { providerKey: 'qa', model: 'qa-opus' };
const WINDOW_NOW = { from: '00:00', to: '23:59', weekdays: [1, 2, 3, 4, 5, 6, 7] };

let req: APIRequestContext;
let adminToken = '';
let childToken = '';
let childId = '';

test.describe.configure({ mode: 'serial' });

/** Тело профиля целиком (живой маршрут + предмет). */
function profileBody(patch: Record<string, unknown> = {}) {
  return {
    enabled: true,
    guardianUserIds: [],
    ...ROUTE,
    spaces: { lessons: { windows: [WINDOW_NOW], dailyMinutes: 60 } },
    subjects: [{ id: 'math', label: 'Математика', glyph: '∑', color: 'info', enabled: true }],
    acknowledgeRouteRisk: true,
    ...patch,
  };
}

async function putProfile(body: unknown) {
  return call(req, 'put', `/api/users/${childId}/child-profile`, adminToken, body);
}

async function profile() {
  const r = await call(req, 'get', `/api/users/${childId}/child-profile`, adminToken);
  return r.body?.profile ?? null;
}

/** Момент согласия ребёнка с правилами — из его собственного статуса (в DTO профиля поля нет). */
async function childRulesAgreedAt(): Promise<string | null> {
  const r = await call(req, 'get', '/api/child/status?space=lessons', childToken);
  return r.body?.status?.rulesAgreedAt ?? r.body?.rulesAgreedAt ?? null;
}

/** Стор персон стенда (файл в каталоге данных стенда) — единственное место, где видна
 *  персона ребёнка: админ персон чужого ребёнка не читает, ребёнок — не читает вовсе. */
async function readPersonaStore(): Promise<any[]> {
  const file = resolve(standDataDir(), 'personas.json');
  for (let i = 0; i < 20; i++) {
    if (existsSync(file)) {
      const list = JSON.parse(readFileSync(file, 'utf8'));
      if (Array.isArray(list)) return list;
    }
    await new Promise(r => setTimeout(r, 500));
  }
  throw new Error(`стор персон не прочитан: ${file}`);
}

/** Папка НОВОГО предмета так, как её соберёт провижн: {дом}/Предметы/{subjectId}.
 *  Дом берём из живого проекта-предмета (его RootPath = {дом}/Предметы/{живой id}) —
 *  провижн строит путь единственной точкой сборки, поэтому override'ы дома не дублируем. */
async function pendingSubjectFolder(liveSubjectId: string, newSubjectId: string): Promise<string> {
  const file = resolve(standDataDir(), 'projects.json');
  for (let i = 0; i < 20; i++) {
    if (existsSync(file)) {
      const list = JSON.parse(readFileSync(file, 'utf8'));
      const live = Array.isArray(list)
        ? list.find(p => p?.ChildSubjectId === liveSubjectId && p?.OwnerId === childId)
        : null;
      if (live?.RootPath) return resolve(dirname(String(live.RootPath)), newSubjectId);
    }
    await new Promise(r => setTimeout(r, 500));
  }
  throw new Error(`проект-предмет «${liveSubjectId}» не найден в ${file}`);
}

/** Собрать коллекцию ошибок консоли и не-2xx ответов. */
function watchErrors(page: Page) {
  const out: string[] = [];
  page.on('response', r => {
    const s = r.status();
    if (s >= 400) out.push(`${s} ${r.request().method()} ${r.url().replace(/^https?:\/\/[^/]+/, '')}`);
  });
  page.on('console', m => {
    if (m.type() === 'error') out.push(`console: ${m.text().slice(0, 200)}`);
  });
  return out;
}

test.beforeAll(async ({ playwright }) => {
  mkdirSync(SHOTS, { recursive: true });
  req = await playwright.request.newContext({ baseURL: BASE });
  adminToken = await tokenOf(req, ADMIN_U, ADMIN_PW);

  const users = (await call(req, 'get', '/api/users', adminToken)).body as any[];
  const stale = users.find(u => u.username === CHILD_U);
  if (stale) await call(req, 'delete', `/api/users/${stale.id}`, adminToken);

  const create = await call(req, 'post', '/api/users', adminToken, {
    username: CHILD_U, password: CHILD_PW, role: 'user', executionEnvironment: 'container',
  });
  expect(create.status, `ребёнок ${CHILD_U} создан (${create.status})`).toBeLessThan(300);
  const list = (await call(req, 'get', '/api/users', adminToken)).body as any[];
  childId = list.find(u => u.username === CHILD_U)?.id ?? '';
  expect(childId, 'ребёнок найден').toBeTruthy();
  childToken = await tokenOf(req, CHILD_U, CHILD_PW);

  await call(req, 'put', `/api/users/${childId}/child-mode`, adminToken, { enabled: true });
  const p = await putProfile(profileBody());
  console.log('QA-G40-FIXTURE-PUT', p.status, JSON.stringify(p.body)?.slice(0, 200));
  expect(p.status, 'профиль ребёнка сохранён').toBe(200);
});

test.afterAll(async () => {
  if (childId) await call(req, 'delete', `/api/users/${childId}`, adminToken).catch(() => {});
  await req?.dispose();
});

// ── С1 (API): отзыв согласия при живом маршруте и смена маршрута без согласия ───────────
test('С1-API: отзыв согласия галкой при живом маршруте — 200; смена маршрута без согласия — 400', async () => {
  // Фикстура: согласие стоит, маршрут живой.
  const before = await profile();
  console.log('QA-G40-C1-BEFORE', JSON.stringify({
    ack: before?.acknowledgeRouteRisk, at: before?.routeRiskAcknowledgedAt,
    route: [before?.providerKey, before?.model],
  }));
  expect(before?.acknowledgeRouteRisk, 'согласие стоит').toBe(true);

  // Отзыв: тот же маршрут + acknowledgeRouteRisk=false. До правки было 400 route_risk_unacknowledged.
  const revoke = await putProfile(profileBody({ acknowledgeRouteRisk: false }));
  console.log('QA-G40-C1-REVOKE', revoke.status, JSON.stringify(revoke.body)?.slice(0, 250));
  expect(revoke.status, 'отзыв согласия при живом маршруте сохранён').toBe(200);
  expect(revoke.body?.profile?.acknowledgeRouteRisk, 'согласие снято').toBe(false);
  expect(revoke.body?.profile?.routeRiskAcknowledgedAt ?? null, 'момент согласия обнулён').toBeNull();

  const after = await profile();
  expect(after?.acknowledgeRouteRisk, 'живое согласие снято').toBe(false);
  expect(after?.providerKey, 'маршрут прежний').toBe(ROUTE.providerKey);
  expect(after?.model, 'модель прежняя').toBe(ROUTE.model);

  // Смена маршрута без согласия — по-прежнему громкий отказ.
  const bad = await putProfile(profileBody({ providerKey: 'qa2', model: 'qa2-model', acknowledgeRouteRisk: false }));
  console.log('QA-G40-C1-BADROUTE', bad.status, JSON.stringify(bad.body)?.slice(0, 250));
  expect(bad.status, 'смена маршрута без согласия отбита').toBe(400);
  expect(bad.body?.code, 'тот же код отказа').toBe('route_risk_unacknowledged');

  // Неудачный PUT не записал ничего: маршрут и отзыв — прежние.
  const afterBad = await profile();
  expect(afterBad?.providerKey, 'маршрут не затёрт неудачным PUT').toBe(ROUTE.providerKey);
  expect(afterBad?.model, 'модель не затёрта').toBe(ROUTE.model);
  expect(afterBad?.acknowledgeRouteRisk, 'отзыв не воскрешён').toBe(false);

  // Возвращаю согласие — фикстура для следующих сценариев.
  const back = await putProfile(profileBody({ acknowledgeRouteRisk: true }));
  expect(back.status, 'согласие возвращено для следующих сценариев').toBe(200);
  expect((await profile())?.acknowledgeRouteRisk, 'согласие снова стоит').toBe(true);
});

// ── С5 (API): настоящий откат отказавшего PUT ────────────────────────────────────────
test('С5-API: откат отказавшего PUT (500 на провижне) не воскрешает отозванное согласие и не затирает более позднюю запись', async () => {
  // Порядок 1: согласие взрослого → согласие ребёнка на правила → отзыв согласия взрослого.
  expect((await profile())?.acknowledgeRouteRisk, 'согласие взрослого стоит').toBe(true);

  // Согласие ребёнка на правила (его чат правил открывается тем же маршрутом).
  const start = await call(req, 'post', '/api/child/rules/start', childToken);
  console.log('QA-G40-C5-START', start.status, JSON.stringify(start.body)?.slice(0, 250));
  expect(start.status, 'чат правил открыт').toBe(200);
  const sessionId = start.body?.sessionId as string;
  expect(sessionId, 'чат правил назван').toBeTruthy();

  const agree = await call(req, 'post', '/api/child/rules/agree', childToken, {
    sessionId, summary: 'Правила понятны: уроки в окне, всё можно остановить.',
  });
  console.log('QA-G40-C5-AGREE', agree.status, JSON.stringify(agree.body)?.slice(0, 250));
  expect(agree.status, 'согласие ребёнка записано').toBe(200);
  // Согласие ребёнка живёт в поле, которого нет в DTO профиля: читаем его статусом ребёнка.
  expect(await childRulesAgreedAt(), 'согласие ребёнка в живом профиле').toBeTruthy();

  // Отзыв согласия взрослого (тот же маршрут) — 200.
  const revoke = await putProfile(profileBody({ acknowledgeRouteRisk: false }));
  expect(revoke.status, 'отзыв согласия взрослого сохранён').toBe(200);
  const revoked = await profile();
  expect(revoked?.acknowledgeRouteRisk, 'согласие снято').toBe(false);
  expect(revoked?.routeRiskAcknowledgedAt ?? null, 'момент согласия обнулён').toBeNull();
  expect(await childRulesAgreedAt(), 'согласие ребёнка на месте (более поздняя запись)').toBeTruthy();

  // Порядок 1б — НАСТОЯЩИЙ откат. Запись проходит валидатор и стор (согласие уже отозвано, маршрут
  // тот же — законный отзыв), доходит до провижна предмета и падает там: на месте папки нового
  // предмета лежит файл, Directory.CreateDirectory бросает, контроллер откатывает профиль к
  // снимку, снятому ДО записи (UsersController.SetChildProfile → RollbackChildProfile на 500
  // tutor_provision_failed). Fail-open — откат, применивший снимок с уже отозванным согласием, —
  // ровно тот регресс, который ловит этот шаг: он остаётся красным на проверках ниже.
  const ROLLBACK_SUBJECT = 'rollback';
  const subjectFolder = await pendingSubjectFolder('math', ROLLBACK_SUBJECT);
  // Остаток прошлого прогона — файл-заглушка: убираем. Каталог здесь означал бы, что предмет
  // уже провижен и сценарий не в том состоянии — проверка ниже скажет об этом прямо.
  if (existsSync(subjectFolder) && !statSync(subjectFolder).isDirectory()) rmSync(subjectFolder, { force: true });
  expect(existsSync(subjectFolder), 'папки нового предмета ещё нет').toBe(false);
  mkdirSync(dirname(subjectFolder), { recursive: true });
  writeFileSync(subjectFolder, 'QA-G40: на месте папки предмета файл — провижн упадёт');
  let failed;
  try {
    failed = await putProfile(profileBody({
      subjects: [
        { id: 'math', label: 'Математика', glyph: '∑', color: 'info', enabled: true },
        { id: ROLLBACK_SUBJECT, label: 'Откат', glyph: '↩', color: 'warning', enabled: true },
      ],
      acknowledgeRouteRisk: false,
    }));
  } finally {
    rmSync(subjectFolder, { force: true });
  }
  console.log('QA-G40-C5-ROLLBACK', failed.status, JSON.stringify(failed.body)?.slice(0, 250));
  expect(failed.status, 'запись отказала на провижне предмета').toBe(500);
  expect(failed.body?.code, 'код отказа — провижн').toBe('tutor_provision_failed');

  // Откат вернул снимок ДО записи: отозванное согласие не воскресло, более позднее согласие
  // ребёнка не затёрто, маршрут прежний, новый предмет в профиле не остался.
  const afterRollback = await profile();
  expect(afterRollback?.acknowledgeRouteRisk, 'откат не воскресил отозванное согласие').toBe(false);
  expect(afterRollback?.routeRiskAcknowledgedAt ?? null, 'момент согласия не вернулся').toBeNull();
  expect(afterRollback?.providerKey, 'маршрут прежний').toBe(ROUTE.providerKey);
  expect(afterRollback?.model, 'модель прежняя').toBe(ROUTE.model);
  expect((afterRollback?.subjects ?? []).map((s: any) => s?.id), 'профиль целый: только math')
    .toEqual(['math']);
  expect(await childRulesAgreedAt(), 'согласие ребёнка не затёрто откатом').toBeTruthy();

  // Порядок 2: отказ валидатора (смена маршрута без согласия) — 400, записи нет и откатывать
  // нечего: профиль не меняется ни в чём.
  const bad = await putProfile(profileBody({ providerKey: 'qa2', model: 'qa2-model', acknowledgeRouteRisk: false }));
  console.log('QA-G40-C5-BAD', bad.status, JSON.stringify(bad.body)?.slice(0, 250));
  expect(bad.status, 'неудачный PUT отбит').toBe(400);
  expect(bad.body?.code, 'тот же код отказа').toBe('route_risk_unacknowledged');

  const afterBad = await profile();
  expect(afterBad?.acknowledgeRouteRisk, 'отказ валидатора не воскресил согласие').toBe(false);
  expect(afterBad?.routeRiskAcknowledgedAt ?? null, 'момент согласия не вернулся').toBeNull();
  expect(afterBad?.providerKey, 'маршрут не затёрт').toBe(ROUTE.providerKey);
  expect(await childRulesAgreedAt(), 'согласие ребёнка не затёрто').toBeTruthy();

  // Порядок 3: выключение режима — согласие не воскресает.
  const off = await putProfile({ enabled: false });
  console.log('QA-G40-C5-OFF', off.status, JSON.stringify(off.body)?.slice(0, 200));
  expect(off.status, 'режим выключен').toBe(200);
  const offProfile = await profile();
  expect(offProfile?.enabled, 'профиль выключен').toBe(false);
  expect(offProfile?.acknowledgeRouteRisk, 'выключение не воскресило согласие').toBe(false);

  // Возвращаю фикстуру для следующих сценариев.
  await call(req, 'put', `/api/users/${childId}/child-mode`, adminToken, { enabled: true });
  const up = await putProfile(profileBody({ acknowledgeRouteRisk: true }));
  expect(up.status, 'фикстура восстановлена').toBe(200);
});

// ── С6 (API): два быстрых сохранения профиля подряд ──────────────────────────────────
test('С6-API: два быстрых сохранения профиля — оба 200, тьютор один и живой', async () => {
  const before = await profile();
  const tutorBefore = (await call(req, 'get', `/api/users/${childId}/child-profile`, adminToken)).body?.tutorPersonaId ?? '';
  console.log('QA-G40-C6-BEFORE', JSON.stringify({ tutor: tutorBefore, ack: before?.acknowledgeRouteRisk }));

  // Два сохранения подряд, параллельно (новый контракт владения тьютором: оба — 200).
  // Тела РАЗНЫЕ по составу предметов: с одинаковыми телами итог «смесь полей» не отличить
  // от целого профиля — любой из двух ответов совпадёт с обоими телами. Запись идёт под
  // замком стора и заменяет профиль целиком, поэтому итог обязан быть ровно одним из двух
  // наборов, а не склейкой предметов из обоих запросов.
  const SET_A = [{ id: 'math', label: 'Математика', glyph: '∑', color: 'info', enabled: true }];
  const SET_B = [
    { id: 'physics', label: 'Физика', glyph: '⚛', color: 'warning', enabled: true },
    { id: 'chemistry', label: 'Химия', glyph: '⚗', color: 'accent', enabled: true },
  ];
  const [r1, r2] = await Promise.all([
    putProfile(profileBody({ subjects: SET_A })),
    putProfile(profileBody({ subjects: SET_B })),
  ]);
  console.log('QA-G40-C6-PARALLEL', r1.status, r2.status, JSON.stringify(r1.body)?.slice(0, 150), JSON.stringify(r2.body)?.slice(0, 150));
  expect(r1.status, 'первое сохранение — 200').toBe(200);
  expect(r2.status, 'второе сохранение — 200').toBe(200);

  // Профиль после гонки целый: набор предметов совпадает с одним из тел целиком — и id, и
  // подписи, и значки из того же набора. Склейка (math из A рядом с physics/chemistry из B,
  // или предмет с подписью от одного тела и значком от другого) — красный.
  const raced = await profile();
  const racedSubjects = (raced?.subjects ?? []).map((s: any) => ({ id: s?.id, label: s?.label, glyph: s?.glyph }));
  const pick = (set: typeof SET_A) => set.map(s => ({ id: s.id, label: s.label, glyph: s.glyph }));
  console.log('QA-G40-C6-SUBJECTS', JSON.stringify(racedSubjects));
  expect(
    [JSON.stringify(pick(SET_A)), JSON.stringify(pick(SET_B))],
    `профиль после гонки — не смесь, а целый один из наборов: ${JSON.stringify(racedSubjects)}`,
  ).toContain(JSON.stringify(racedSubjects));

  const t1 = r1.body?.tutorPersonaId ?? '';
  const t2 = r2.body?.tutorPersonaId ?? '';
  expect(t1, 'в ответе есть ключ тьютора').toBeTruthy();
  expect(t2, 'во втором ответе есть ключ тьютора').toBeTruthy();
  expect(t1, 'тьютор один и тот же (владение, а не запрос)').toBe(t2);
  if (tutorBefore) expect(t1, 'прежний тьютор не сменился').toBe(tutorBefore);

  // Ключ тьютора — живая персона. Персона принадлежит ребёнку (владение), поэтому админ
  // её персоной не читает (project_scope), а сам ребёнок персон не читает вовсе (child_mode):
  // проверяем живую запись в сторе персон стенда.
  const store = await readPersonaStore();
  const mine = store.filter(p => p.Id === t1);
  console.log('QA-G40-C6-STORE', JSON.stringify({ tutorId: t1, found: mine.length, owner: mine[0]?.OwnerId }));
  expect(mine.length, 'в сторе персон есть запись тьютора').toBe(1);
  expect(mine[0]?.OwnerId, 'персона принадлежит ребёнку').toBe(childId);

  // Помощник один: две быстрые записи не завели вторую персону-тьютора.
  // (у каждого пользователя есть ещё личный «Ассистент» — он не тьютор ребёнка.)
  const helpers = store.filter(p => p.OwnerId === childId && p.ProjectId == null && p.Name !== 'Ассистент');
  console.log('QA-G40-C6-HELPERS', JSON.stringify(helpers.map(p => ({ id: p.Id, name: p.Name }))));
  expect(helpers.length, 'у ребёнка ровно один тьютор-персона').toBe(1);
  expect(helpers[0]?.Id, 'это тот же ключ, что в профиле').toBe(t1);

  // Фикстура для UI-сценариев: гонка оставила один из двух наборов, а дальше окно настроек
  // и экран ребёнка ищут предмет math. Возвращаем исходный профиль.
  const back = await putProfile(profileBody());
  expect(back.status, 'фикстура после гонки восстановлена').toBe(200);
  const restored = (await profile())?.subjects ?? [];
  expect(restored.map((s: any) => s?.id), 'в профиле снова math').toEqual(['math']);
});

// ── С1 (UI): снятая галка при живом маршруте сохраняется без 400 ──────────────────────
test('С1-UI: снятие галки согласия в окне настроек при живом маршруте — без 400', async ({ page }) => {
  const errs = watchErrors(page);
  await page.setViewportSize({ width: 1280, height: 900 });
  await loginViaUi(page, ADMIN_U, ADMIN_PW);
  await page.waitForTimeout(2500);
  await openUserManagement(page);
  await openChildSettings(page, CHILD_U);

  // Раздел «Безопасность и согласие» (десктоп — вкладка).
  await page.getByRole('tab', { name: 'Безопасность и согласие' }).click({ force: true });
  await page.waitForTimeout(900);
  await expect(page.locator('[data-testid="child-safety-section"]')).toBeVisible({ timeout: 15000 });

  const box = page.getByRole('checkbox', { name: 'Я понимаю риски и беру их на себя' });
  await expect(box, 'галка согласия есть').toBeVisible({ timeout: 10000 });
  expect(await box.isChecked(), 'галка стоит (согласие есть)').toBe(true);
  await page.screenshot({ path: resolve(SHOTS, 'c1-consent-on.png'), fullPage: true });

  // Снимаем галку и сохраняем.
  await box.click({ force: true });
  await page.waitForTimeout(400);
  expect(await box.isChecked(), 'галка снята в черновике').toBe(false);
  // Ждём именно ответ сохранения профиля, а не фиксированную паузу: после него окно уже
  // перечитало профиль, и проверки ниже смотрят состоявшийся результат.
  const saved = page.waitForResponse(
    r => r.url().includes('/child-profile') && r.request().method() === 'PUT', { timeout: 30000 },
  );
  await page.locator('[data-testid="child-settings-save"]').click({ force: true });
  const savedResp = await saved;
  expect(savedResp.status(), 'сохранение профиля принято').toBe(200);
  await page.screenshot({ path: resolve(SHOTS, 'c1-consent-off.png'), fullPage: true });

  const saveError = page.locator('[data-testid="child-settings-save-error"]');
  expect(await saveError.count(), 'плашка отказа сохранения нет').toBe(0);
  // Считаем только отказы самой ручки профиля: посторонний 400/500 другого эндпоинта
  // (фоновый опрос, чужой виджет) — не дефект этого сценария и обрушить его не должен.
  const bad = errs.filter(e => /^(400|500)\b/.test(e) && e.includes('/child-profile'));
  console.log('QA-G40-C1UI-ERRS', JSON.stringify(errs.slice(0, 10)));
  expect(bad, 'ни одного 400/500 на ручке профиля').toEqual([]);

  const after = await profile();
  expect(after?.acknowledgeRouteRisk, 'отзыв сохранён в живом профиле').toBe(false);
  expect(after?.routeRiskAcknowledgedAt ?? null, 'момент согласия обнулён').toBeNull();

  // Возвращаю фикстуру.
  const up = await putProfile(profileBody({ acknowledgeRouteRisk: true }));
  expect(up.status, 'фикстура восстановлена').toBe(200);
});

// ── С2 (UI): свежий ввод не пропадает, пока приходит ответ сервера ────────────────────
test('С2-UI: ввод, сделанный под идущим сохранением, не затирается перечитыванием', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await loginViaUi(page, ADMIN_U, ADMIN_PW);
  await page.waitForTimeout(2500);
  await openUserManagement(page);
  await openChildSettings(page, CHILD_U);

  // Раздел «Предметы».
  await page.getByRole('tab', { name: 'Предметы' }).click({ force: true });
  await page.waitForTimeout(900);
  const nameField = page.locator('[data-testid="child-subjects-section"] input[placeholder="Математика"]').first();
  await expect(nameField, 'поле названия предмета есть').toBeVisible({ timeout: 15000 });

  // Перечитывание профиля после «Сохранить» задерживаем — окно ответа не совпадёт с вводом.
  await page.route('**/api/users/*/child-profile', async route => {
    if (route.request().method() === 'GET') {
      await new Promise(r => setTimeout(r, 4000));
    }
    await route.continue();
  });

  // Правка 1 — уходит в сохранение. Ответы PUT и следующего за ним перечитывания (GET)
  // ловим подпиской ДО клика, иначе ожидание может пропустить уже ушедший ответ.
  const putDone = page.waitForResponse(
    r => r.url().includes('/child-profile') && r.request().method() === 'PUT', { timeout: 30000 },
  );
  const rereadDone = page.waitForResponse(
    r => r.url().includes('/child-profile') && r.request().method() === 'GET', { timeout: 30000 },
  );
  await nameField.fill('Математика — QA');
  await page.waitForTimeout(600);
  await page.locator('[data-testid="child-settings-save"]').click({ force: true });

  // Правка 2 — уже во время полёта запроса: она не попала в PUT и должна уцелеть.
  await page.waitForTimeout(400);
  await nameField.fill('Математика — QA 2');
  await page.waitForTimeout(600);

  // Ждём состоявшегося обмена: ответ сохранения и ответ перечитывания (его роут держит
  // 4 с) — а не фиксированную паузу «на глазок».
  await putDone;
  await rereadDone;
  await page.screenshot({ path: resolve(SHOTS, 'c2-fresh-input.png'), fullPage: true });

  const value = await nameField.inputValue();
  console.log('QA-G40-C2-VALUE', JSON.stringify(value));
  expect(value, 'свежий ввод уцелел после ответа сервера').toBe('Математика — QA 2');

  const dirty = page.locator('[data-testid="child-settings-dirty"]');
  const dirtyText = await dirty.innerText().catch(() => '');
  console.log('QA-G40-C2-DIRTY', JSON.stringify(dirtyText));
  expect(dirtyText, 'форма осталась грязной (правка не подтверждена сервером)').toContain('несохранённые');

  // Уборка: возвращаю исходное название и сохраняю — ждём ответа обеих ручек (PUT и
  // перечитывания под задержкой), чтобы роут не снять посреди обмена.
  const cleanupPut = page.waitForResponse(
    r => r.url().includes('/child-profile') && r.request().method() === 'PUT', { timeout: 30000 },
  );
  const cleanupGet = page.waitForResponse(
    r => r.url().includes('/child-profile') && r.request().method() === 'GET', { timeout: 30000 },
  );
  await nameField.fill('Математика');
  await page.waitForTimeout(400);
  await page.locator('[data-testid="child-settings-save"]').click({ force: true });
  await cleanupPut;
  await cleanupGet;
  await page.unroute('**/api/users/*/child-profile');
});

// ── С3 (UI): нейтральный заголовок отказа chat_mismatch (360 и 1280) ───────────────────
test('С3-UI: заголовок отказа «чат не тот» нейтральный, причину называет сервер', async ({ page }) => {
  const SERVER_MSG = 'Тьютор ещё отвечает. Дождись окончания ответа и открой разговор ещё раз.';
  for (const width of [360, 1280]) {
    await page.setViewportSize({ width, height: 900 });
    // Снимок статуса и отказ rules/start — подставлены: экран ребёнка проверяется как он есть.
    await page.route('**/api/child/status*', route => route.fulfill({
      status: 200, contentType: 'application/json',
      body: JSON.stringify({
        state: 'rules_pending', space: 'lessons', minutesLeft: 60, windowEndsAt: null,
        nextWindowAt: null, warnMinutes: 5, maxAttachmentBytes: 10485760, attachmentTypes: [],
        rulesAgreedAt: null, dailyMinutes: 60, windows: [{ from: '00:00', to: '23:59' }],
        minutesToday: 0, rulesBlockedBy: null, routeUnavailable: false,
      }),
    }));
    await page.route('**/api/child/rules/start', route => route.fulfill({
      status: 409, contentType: 'application/json',
      body: JSON.stringify({ code: 'chat_mismatch', message: SERVER_MSG }),
    }));

    await page.addInitScript(({ t, id, u }) => {
      localStorage.setItem('cc_token', t);
      localStorage.setItem('cc_role', 'user');
      localStorage.setItem('cc_user_id', id);
      localStorage.setItem('cc_username', u);
      localStorage.removeItem('cc_open_project');
    }, { t: childToken, id: childId, u: CHILD_U });
    await page.goto('/#/home');
    await page.waitForTimeout(4000);
    await page.reload();
    await page.waitForTimeout(6000);

    // Ребёнок идёт через выбор предмета — как живой пользователь.
    const tile = page.locator('[data-testid="child-subject-tile-math"]').first();
    if (await tile.count() > 0) {
      await tile.click({ force: true });
      await page.waitForTimeout(8000);
    }
    console.log('QA-G40-C3-URL', width, page.url());

    const overlay = page.locator('[data-testid="child-rules-error"]');
    await expect(overlay, `оверлей отказа на ${width}`).toBeVisible({ timeout: 20000 });
    const text = await overlay.innerText();
    console.log('QA-G40-C3-TEXT', width, JSON.stringify(text.slice(0, 300)));
    await page.screenshot({ path: resolve(SHOTS, `c3-chatmismatch-${width}.png`), fullPage: true });

    expect(text, 'текст сервера показан как есть').toContain(SERVER_MSG);
    // Нейтральность заголовка — по признаку, а не по точной формулировке: смена текста не
    // должна быть падением, падать должно утверждение о настройках/несовпадении. Остаток
    // после вычитания причины сервера — это заголовок (и, возможно, кнопка повтора).
    const heading = text.replace(SERVER_MSG, '').trim();
    expect(heading, 'заголовок отказа на месте (не пустой)').not.toBe('');
    expect(heading, 'заголовок утверждает несовпадение с настройками')
      .not.toMatch(/настройк|не\s*совпад|несовпад|несоответств/i);

    await page.unroute('**/api/child/status*');
    await page.unroute('**/api/child/rules/start');
  }
});
