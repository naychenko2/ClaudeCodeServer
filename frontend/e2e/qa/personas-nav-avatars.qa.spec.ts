import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import { api, collectConsoleErrors, login, seed, type Api } from './helpers';

// QA выложенного дев-инстанса после мержа feature/95956633-candidate (задача ea7d6108).
// Что проверяем поведением:
//  1) диплинки (#/personas[/{id}], #/specialties[/{key}], #/project/{id}/chat/{chatId})
//     открывают адресованный экран и не схлопывают под-адрес;
//  2) внешняя смена hash (вставка адреса, location.hash = …) не глушится гейтом обхода
//     истории: маркер ставится только при совпадении снимка с адресом (snapshotMatchesHash);
//  3) «назад/вперёд» браузера восстанавливает экран из снимка (маркер обхода работает);
//  4) страницы персон и специальностей открываются, аватарки специальностей грузятся (200).
//
// Семантика M2-E2д («отмена отложенного входа при popstate») в дереве и бандле ОТСУТСТВУЕТ
// (её нет ни в master, ни в ветке-кандидате — живёт только в feature/b1bb-m2-*), поэтому
// поведением здесь не проверяется: это не регрессия слияния, а отсутствие кода.

const PREFIX = 'qa-nav-';

test.describe.configure({ mode: 'serial' });

let request: APIRequestContext;
let token: string;
let client: Api;
let seeded: ReturnType<typeof seed>;
let projectId: string;
let chatId: string;
let chatName: string;
let specKeyA: string;
let specLabelA: string;
let specKeyB: string;
let specLabelB: string;
let persona: { id: string; name: string } | null = null;

test.beforeAll(async ({ playwright, baseURL }) => {
  request = await playwright.request.newContext({ baseURL });
  token = await login(request);
  client = api(request, token);
  seeded = seed(client);

  const stamp = Date.now();
  const project = await seeded.project(`${PREFIX}p-${stamp}`);
  projectId = project.id;
  chatName = `${PREFIX}chat-${stamp}`;
  // Модель задаём явно: проект по умолчанию наследует ненастроенный провайдер стенда,
  // а нам нужен только чат (ход не запускаем). Уборка — каскадом с проектом.
  const session = await client.post<{ id: string }>(
    `/api/projects/${projectId}/sessions`, { name: chatName, model: 'default' });
  chatId = session.id;

  // Каталог специальностей: берём две роли с гарантированными аватарками в сборке.
  const catalog = await client.get<Array<{ key: string; label: string }>>('/api/specialties');
  const has = (k: string) => catalog.some(e => e.key === k);
  specKeyA = has('analyst') ? 'analyst' : catalog.find(e => e.key !== 'none')!.key;
  specKeyB = has('tester') ? 'tester' : catalog.filter(e => e.key !== 'none' && e.key !== specKeyA)[0]!.key;
  specLabelA = catalog.find(e => e.key === specKeyA)!.label;
  specLabelB = catalog.find(e => e.key === specKeyB)!.label;

  // Глобальная персона для диплинка #/personas/{id} — из данных стенда, не засеваем:
  // ручек создания в seed нет, а проверяем навигацию, а не CRUD.
  const personas = await client.get<Array<{ id: string; name: string; scope: string }>>('/api/personas');
  const g = personas.find(p => p.name === 'Ассистент' && p.scope === 'global')
    ?? personas.find(p => p.scope === 'global');
  persona = g ? { id: g.id, name: g.name } : null;
});

test.afterAll(async () => {
  await seeded?.cleanup();
  await request?.dispose();
});

// Ошибки консоли. Два известных артефакта ДАННЫХ стенда (не кода и не этой фичи):
//  • 404 зонда баланса провайдера (/api/providers/{key}/balance) — в чате выбран провайдер,
//    которого нет в appsettings.Local.json;
//  • 404 дерева файлов проектов (/api/projects/{id}/files/tree) — в скопированных данных
//    остались проекты с несуществующими rootPath (/tmp/qa-probe*).
// Плюс песочница: ERR_NETWORK_CHANGED на внешних шрифтах fonts.gstatic.com (сеть стенда,
// не продукт; см. заметку «ERR_NETWORK_CHANGED на QA-стенде»).
const KNOWN_ENV_NOISE = /(\/api\/providers\/[^/\s]+\/balance|\/api\/projects\/[^/\s]+\/files\/tree|fonts\.gstatic\.com[^\s]*ERR_NETWORK_CHANGED)/;
function assertNoConsoleErrors(errors: string[]): void {
  const unexpected = errors.filter(e => !KNOWN_ENV_NOISE.test(e));
  expect(unexpected, 'консоль без ошибок (кроме известного шума данных стенда и сети)').toEqual([]);
}

async function openAs(page: Page, hash: string): Promise<string[]> {
  const errors = collectConsoleErrors(page, { withUrls: true });
  await page.addInitScript(tk => localStorage.setItem('cc_token', tk as string), token);
  // Сеть песочницы нестабильна (ERR_NETWORK_CHANGED): динамический импорт собственных
  // чанков приложения может падать («Failed to fetch dynamically imported module»),
  // и приложение не стартует вовсе — #root пуст. Переходим заново: ошибки среды
  // неудачной попытки стираем из журнала, чтобы не смешивать их с продуктом.
  for (let attempt = 1; attempt <= 3; attempt++) {
    await page.goto(hash);
    const booted = await page.waitForFunction(
      () => (document.getElementById('root')?.childElementCount ?? 0) > 0,
      undefined, { timeout: 20_000 },
    ).then(() => true).catch(() => false);
    if (booted || attempt === 3) break;
    errors.length = 0;
  }
  return errors;
}

test('диплинк: #/specialties/{key} открывает профиль роли и не схлопывает под-адрес', async ({ page }) => {
  const errors = await openAs(page, `/#/specialties/${specKeyA}`);
  await expect(page.getByTestId('role-tabs')).toBeVisible();
  await expect(page.getByRole('heading', { name: specLabelA, exact: true }).first()).toBeVisible();
  // Адрес с под-адресом не должен съехать на голый #/specialties
  await page.waitForTimeout(700);
  expect(new URL(page.url()).hash, 'под-адрес роли сохранён').toBe(`#/specialties/${specKeyA}`);
  assertNoConsoleErrors(errors);
});

test('диплинк: #/specialties открывает каталог, строки и аватарки на месте', async ({ page }) => {
  const jpg: Array<{ url: string; status: number }> = [];
  page.on('response', r => {
    if (/\/assets\/[^/]+\.jpg(\?|$)/.test(r.url())) jpg.push({ url: r.url(), status: r.status() });
  });
  const errors = await openAs(page, '/#/specialties');
  // Поиск рельса — иконка под наведением (М1), а не постоянное поле: поле
  // «Найти специальность» появляется после клика по иконке (дефект d3b858a6 —
  // тест искал постоянный placeholder). Якорь наведения — чип области: он
  // виден и в покое (фикс 61dc32b2), наведение на него включает контролы.
  await page.locator('[data-testid="studio-area-chip"]').hover();
  await page.getByRole('button', { name: 'Поиск по специальностям' }).click();
  await expect(page.getByPlaceholder('Найти специальность')).toBeVisible();
  // Окно рельса — 8 строк (М1): «Показать ещё» рисуется, только если в
  // каталоге БОЛЬШЕ 8 строк, а после раскрытия окно показывает весь каталог.
  // Тест независим от объёма данных стенда (хвост D вердикта 1e3aeb02): при
  // ≤ 8 специальностях кнопки нет, нижние границы строк и аватарок берутся
  // по отрисованному.
  const rows = page.getByTestId('specialty-row');
  await expect(rows.first(), 'каталог ролей отрисован').toBeVisible();
  const more = page.getByRole('button', { name: /Показать ещё/ });
  if (await more.isVisible().catch(() => false)) {
    await more.click();
    await expect.poll(async () => rows.count(), { message: 'после «Показать ещё» каталог раскрыт' }).toBeGreaterThan(8);
  }

  // Аватарки специальностей: ВСЕ <img> из assets/specialties в DOM загружены
  // (naturalWidth > 0) — и битых нет, и число не зависит от объёма стенда
  // (встроенные специальности идут с jpg из комплекта продукта)
  await expect.poll(async () => page.evaluate(() => {
    const jpgs = Array.from(document.images).filter(i => /\/assets\/[^/]+\.jpg/.test(i.currentSrc));
    return jpgs.length > 0 && jpgs.every(i => i.naturalWidth > 0);
  }), { message: 'все аватарки ролей загружены' }).toBe(true);

  const broken = await page.evaluate(() =>
    Array.from(document.images)
      .filter(i => /\/assets\/[^/]+\.jpg/.test(i.currentSrc) && i.complete && i.naturalWidth === 0)
      .map(i => i.currentSrc));
  expect(broken, 'битых картинок ролей нет').toEqual([]);
  // Журнал живой: хотя бы один запрос картинки ушёл — порог без привязки
  // к числу строк стенда (сильную проверку держат «все загружены» и 200)
  expect(jpg.length, 'запросы картинок ролей ушли').toBeGreaterThanOrEqual(1);
  expect(jpg.filter(j => j.status !== 200), 'все картинки ролей отданы 200').toEqual([]);
  assertNoConsoleErrors(errors);
});

test('диплинк: #/personas открывает раздел персон', async ({ page }) => {
  const errors = await openAs(page, '/#/personas');
  // Заголовка-«Персоны» с ролью heading в DOM нет: шапка хаба — span логотипа,
  // а раздел открывают рельс каталога плюс хаб глобальной области
  // (свежая страница без открытого проекта → область «Глобальные», h2 «Мои
  // помощники»). Ожидание приведено к фактическому DOM (дефект d3b858a6).
  await expect(page.getByRole('complementary', { name: 'Каталог персон' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Мои помощники', exact: true })).toBeVisible();
  assertNoConsoleErrors(errors);
});

test('диплинк: #/personas/{id} открывает визитку персоны и сохраняет id в адресе', async ({ page }) => {
  test.skip(!persona, 'на стенде нет глобальной персоны для диплинка');
  const errors = await openAs(page, `/#/personas/${persona!.id}`);
  await expect(page.getByText(persona!.name, { exact: true }).first()).toBeVisible();
  await page.waitForTimeout(700);
  expect(new URL(page.url()).hash, 'id персоны сохранён в адресе').toBe(`#/personas/${persona!.id}`);
  assertNoConsoleErrors(errors);
});

test('диплинк: #/project/{id}/chat/{chatId} открывает чат проекта', async ({ page }) => {
  const errors = await openAs(page, `/#/project/${projectId}/chat/${chatId}`);
  await expect(page.locator('textarea').first(), 'поле ввода открытого чата видно').toBeVisible();
  await expect(page.getByText(chatName, { exact: true }).first(), 'чат из адреса в списке').toBeVisible();
  expect(new URL(page.url()).hash).toContain(`/chat/${chatId}`);
  assertNoConsoleErrors(errors);
});

test('внешняя смена hash: разделы открываются, гейт обхода истории не глушит адрес', async ({ page }) => {
  const errors = await openAs(page, '/#/specialties');
  await expect(page.getByTestId('specialty-row').first()).toBeVisible();

  // 1) раздел ↔ раздел внешней сменой hash (вставка адреса): экран обязан смениться
  await page.evaluate(() => { window.location.hash = '#/personas'; });
  await expect(page.getByRole('complementary', { name: 'Каталог персон' })).toBeVisible();
  expect(new URL(page.url()).hash).toBe('#/personas');

  // 2) под-адрес внутри раздела специальностей из внешнего hash: профиль роли открывается
  await page.evaluate(k => { window.location.hash = `#/specialties/${k}`; }, specKeyA);
  await expect(page.getByRole('heading', { name: specLabelA, exact: true }).first()).toBeVisible();
  expect(new URL(page.url()).hash).toBe(`#/specialties/${specKeyA}`);

  // 3) внешняя смена между двумя под-адресами: визитка обязана переключиться
  await page.evaluate(k => { window.location.hash = `#/specialties/${k}`; }, specKeyB);
  await expect(page.getByRole('heading', { name: specLabelB, exact: true }).first()).toBeVisible();
  expect(new URL(page.url()).hash).toBe(`#/specialties/${specKeyB}`);

  // 4) хвост гейта: внешний hash на чат проекта — ветка cc-open-url должна открыть чат
  await page.evaluate(([pid, cid]) => { window.location.hash = `#/project/${pid}/chat/${cid}`; }, [projectId, chatId]);
  await expect(page.locator('textarea').first(), 'чат из внешнего hash открыт').toBeVisible();

  assertNoConsoleErrors(errors);
});

test('назад/вперёд браузера: снимок восстанавливает роль и раздел', async ({ page }) => {
  const errors = await openAs(page, '/#/specialties');
  const rows = page.getByTestId('specialty-row');
  await expect(rows.first()).toBeVisible();

  // Клик по строке — новая запись истории с под-адресом роли
  await rows.first().click();
  await expect(page.getByTestId('role-tabs')).toBeVisible();
  const roleHash = new URL(page.url()).hash;
  expect(roleHash).toMatch(/^#\/specialties\/.+/);

  // Назад — возврат к каталогу (снимок записи совпадает с адресом → маркер обхода сработал)
  await page.goBack();
  await expect.poll(() => new URL(page.url()).hash).toBe('#/specialties');
  await expect(page.getByText('Выберите специальность', { exact: true }).first()).toBeVisible();

  // Вперёд — профиль роли восстанавливается из снимка
  await page.goForward();
  await expect.poll(() => new URL(page.url()).hash).toBe(roleHash);
  await expect(page.getByTestId('role-tabs')).toBeVisible();

  // Переход в «Персоны» внешним hash и возврат назад/вперёд между разделами
  await page.evaluate(() => { window.location.hash = '#/personas'; });
  await expect(page.getByRole('complementary', { name: 'Каталог персон' })).toBeVisible();
  await page.goBack();
  await expect.poll(() => new URL(page.url()).hash).toBe(roleHash);
  await expect(page.getByTestId('role-tabs')).toBeVisible();
  await page.goForward();
  await expect(page.getByRole('complementary', { name: 'Каталог персон' })).toBeVisible();

  assertNoConsoleErrors(errors);
});

test('мобильная ширина 360: каталог специальностей и аватарки ролей видны', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 800 });
  const errors = await openAs(page, '/#/specialties');
  // Шаг H (М2): список на мобиле — выдвижной ящик из кармана; окно ящика — 8 строк,
  // раскрываем «Показать ещё», чтобы проверить полный каталог.
  // Карман и «Показать ещё» ждём появления: мгновенные isVisible без ожидания
  // ловят приложение в отрисовке и пропускают открытие ящика / догрузку строк
  // (дефект d3b858a6 — тест получал 0 строк из гонки pocket.isVisible())
  const pocket = page.getByRole('button', { name: 'Открыть каталог специальностей', exact: true });
  await pocket.waitFor({ state: 'visible', timeout: 15_000 });
  await pocket.click();
  const drawer = page.getByRole('dialog', { name: 'Каталог специальностей' });
  await expect(drawer, 'ящик специальностей не открылся из кармана').toBeVisible({ timeout: 10_000 });
  const more = page.getByRole('button', { name: /Показать ещё/ });
  await expect(more, '«Показать ещё» не появилась после загрузки строк').toBeVisible({ timeout: 15_000 });
  await more.click();
  const rows = page.getByTestId('specialty-row');
  await expect.poll(async () => rows.count(), { message: 'каталог на мобиле отрисован' }).toBeGreaterThan(9);
  await expect.poll(async () => page.evaluate(() =>
    Array.from(document.images).filter(i => /\/assets\/[^/]+\.jpg/.test(i.currentSrc) && i.naturalWidth > 0).length,
  ), { message: 'аватарки ролей загружены на 360' }).toBeGreaterThan(7);

  // Тап по строке — визитка роли с крупной аватаркой
  await rows.first().click();
  await expect(page.getByTestId('role-tabs')).toBeVisible();
  await expect.poll(async () => page.evaluate(() =>
    Array.from(document.images).some(i => /\/assets\/[^/]+\.jpg/.test(i.currentSrc) && i.naturalWidth > 0),
  ), { message: 'аватарка в визитке роли загружена' }).toBe(true);
  assertNoConsoleErrors(errors);
});
