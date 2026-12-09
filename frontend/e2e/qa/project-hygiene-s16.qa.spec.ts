// QA-приёмка S16: прогресс скана переживает сворачивание рельса (задача a0848581).
// Живой POST /scan на стенде идёт минуты, поэтому ответ скана удерживается
// route-моком до сигнала: панель успевает размонтироваться (рельс свёрнут) и
// смонтироваться заново, пока скан «идёт». Ассерты: строка «Идёт скан, начат
// в HH:MM · прошло N с» при повторном открытии и завершение после ответа.
//
// Два состояния панели (хвост R-S16-м):
//  1. загруженная панель — живой GET /api/admin/hygiene (стенд с реальным диском);
//  2. EmptyState — «Пока нет данных» живым GET НЕДОСТИЖИМО: бэк всегда отдаёт
//     тело (HygieneController.GetStatus — Ok с категориями реестра), поэтому
//     состояние воспроизводится роут-моком GET → null (образец v2-спека, E4).
//
// Завершение скана ждётся по признаку, НЕ зависящему от приоритета строки
// статуса: статусная строка перестаёт показывать «Идёт скан». Сама строка
// «Скан завершён» видна только когда над ней нет предупреждений и режимных
// строк (format.ts statusLine, хвосты R-S16-м): в обоих тестах снимок
// нормализуется роут-моком GET перед ответом скана (без паузы, без порога,
// режим On), поэтому ожидание завершения безусловное и не зависит от состояния
// стенда в момент сценария. Спек запускается исполнителем шага и ревьюером
// на дев-стенде; в приёмке прогоняет Вера.
import { expect, test, type APIRequestContext, type BrowserContext, type Page } from '@playwright/test';
import { api, collectConsoleErrors, login, type Api } from './helpers';

const BASE = process.env.PLAYWRIGHT_BASE_URL || 'http://127.0.0.1:5642';

// Сетевой шум стенда, не относящийся к панели (тот же фильтр, что в v2-спеке):
// 503 от ручек без локальной инфраструктуры, сбои внешних ресурсов (QUIC, смена
// сети, таймауты) и разрывы SignalR при перезагрузках страницы. 503 панельных
// ручек (/api/admin/hygiene*) НЕ глушится (хвост R-S16-м-2): сбой панельной
// ручки — дефект, который должны поймать ассерты, а не фильтр. Проверка по
// пути работает только пока строка несёт URL ресурса: collectConsoleErrors
// с withUrls дописывает location().url — в тексте «Failed to load resource
// … 503» его нет (хвост R-S16-хв-д)
const uiErrs = (errs: string[]): string[] =>
  errs.filter(e => !(e.includes('503') && !e.includes('/api/admin/hygiene'))
    && !/net::ERR_(QUIC_|NETWORK_CHANGED|TIMED_OUT|CONNECTION_RESET|INTERNET_DISCONNECTED)/.test(e)
    && !e.includes('Failed to complete negotiation with the server')
    && !e.includes('Failed to start the connection'));

let token = '';
let raw: APIRequestContext | null = null;
let client: Api;
let ctx: BrowserContext;
let shared: Page;
let demoId = '';
// freeBytes из перехваченного GET-ответа снимка — так его видела панель
let seenFreeBytes: number | null = null;

// Тело ответа POST /scan: скан «завершён», инвентарь пуст (реальный обход дискам
// не нужен — проверяется переживание перемонтирования, не обход)
function scanDoneBody(): string {
  return JSON.stringify({
    scannedAt: new Date().toISOString(), state: 'done', trigger: 'manual',
    categories: [], projects: [],
  });
}

// Вход через форму — один на прогон (rate-limit на /api/auth/login)
async function uiLogin(page: Page, user: string, pass: string): Promise<void> {
  await page.goto('/#/home');
  await page.waitForTimeout(1500);
  await page.evaluate(() => { localStorage.clear(); sessionStorage.clear(); });
  await page.reload();
  await page.waitForTimeout(2500);
  const userInput = page.locator('input[placeholder="Имя пользователя"]').first();
  await expect(userInput, 'форма входа видна').toBeVisible({ timeout: 20000 });
  for (let attempt = 1; attempt <= 4; attempt++) {
    await userInput.fill(user);
    await page.locator('input[placeholder="Пароль"]').first().fill(pass);
    const clicked = await page.getByRole('button', { name: /Войти|Вхожу/ }).first()
      .click({ force: true, timeout: 8000 }).then(() => true).catch(() => false);
    if (!clicked) { await page.reload(); await page.waitForTimeout(2500); continue; }
    await page.waitForTimeout(6000);
    if (await page.locator('input[placeholder="Имя пользователя"]').count() === 0) return;
    await page.waitForTimeout(15000);
  }
  throw new Error('вход не удался');
}

// Клик по пункту рельса «Гигиена» БЕЗ мыши: флаут-плашка перехватывает
// физический клик; DOM-click проходит чисто (образец v2-спека)
async function clickRailHygiene(page: Page): Promise<void> {
  await page.evaluate(() => {
    (document.querySelector('[data-rail-item="hygiene"] button') as HTMLElement | null)?.click();
  });
  await page.waitForTimeout(1500);
}

test.describe.configure({ mode: 'serial' });

test.beforeAll(async ({ request, playwright, browser }) => {
  test.setTimeout(300_000);
  token = await login(request);
  raw = await playwright.request.newContext({ baseURL: BASE });
  client = api(raw, token);

  // Проект-фикстура: любой существующий проект стенда годится — скан удержан моком
  const list = await client.get<Array<{ id: string; rootPath: string }>>('/api/projects');
  demoId = list[0]?.id ?? '';
  expect(demoId, 'на стенде есть проект').toBeTruthy();

  ctx = await browser.newContext({ viewport: { width: 1280, height: 1200 }, baseURL: BASE });
  shared = await ctx.newPage();
  await uiLogin(shared, 'admin', 'qa-hygiene');
});

test.afterAll(async () => {
  await ctx?.close();
  await raw?.dispose();
});

test('S16: загруженная панель — прогресс скана переживает сворачивание рельса; после ответа — строка завершения', async () => {
  const page = shared;
  const errs = collectConsoleErrors(page, { withUrls: true });

  // Ответ POST /scan удерживается до сигнала: скан «идёт» все нужные секунды
  let releaseScan!: () => void;
  const gate = new Promise<void>(res => { releaseScan = res; });
  await page.route('**/api/admin/hygiene/scan', async route => {
    await gate;
    await route.fulfill({ status: 200, contentType: 'application/json', body: scanDoneBody() });
  });

  await page.goto(`/#/project/${demoId}`);
  await page.reload();
  // Загрузка ждётся по знаку рельса, а не фиксированной паузой: на медленном
  // стенде 4000 мс может не хватить (хвост R-S16-хв-д)
  await page.locator('[data-rail-item="hygiene"]').first().waitFor({ state: 'visible', timeout: 20000 });
  if (!(await page.getByTestId('hygiene-panel').isVisible())) await clickRailHygiene(page);
  await expect(page.getByTestId('hygiene-panel'), 'панель открыта').toBeVisible({ timeout: 15000 });

  // Панель загрузилась: видны либо числа (hygiene-nums), либо кнопка EmptyState.
  // .first() обязателен (хвост R-S16-м): на загруженной панели ОБЕ ветки or
  // совпадают (числа + кнопка) — без .first() strict mode violation; в
  // EmptyState совпадает только кнопка по роли (у кнопки EmptyState нет
  // testid — HygienePanel.tsx:398). Кнопка по роли есть в обоих состояниях.
  const scanBtn = page.getByTestId('hygiene-scan-btn');
  await expect(
    page.getByTestId('hygiene-nums').or(page.getByRole('button', { name: 'Сканировать' })).first(),
    'панель загрузилась (числа или пустое состояние)',
  ).toBeVisible({ timeout: 15000 });
  if (await scanBtn.count() === 0) {
    await page.getByRole('button', { name: 'Сканировать' }).first().click();
  } else {
    await scanBtn.click();
  }
  await expect(page.getByTestId('hygiene-status'), 'скан идёт').toContainText(/Идёт скан, начат в \d{2}:\d{2}/, { timeout: 10000 });

  // Рельс свёрнут: панель размонтирована, скан всё ещё «идёт»
  await clickRailHygiene(page);
  await expect(page.getByTestId('hygiene-panel')).toBeHidden({ timeout: 15000 });
  // Размонтирование ждётся по признаку (строка статуса исчезает), а не паузой
  await expect(page.getByTestId('hygiene-status')).toHaveCount(0, { timeout: 10000 });

  // Повторное открытие: прогресс не сброшен — часы и длительность на месте
  await clickRailHygiene(page);
  await expect(page.getByTestId('hygiene-panel'), 'панель снова открыта').toBeVisible({ timeout: 15000 });
  const status = page.getByTestId('hygiene-status');
  await expect(status, 'после перемонтирования скан ещё «идёт»').toContainText(/Идёт скан, начат в \d{2}:\d{2} · прошло \d+ (с|мин)/, { timeout: 10000 });
  // Путь относительный: абсолютный каталог чужого worktree на стенде Веры может отсутствовать
  await page.screenshot({ path: 'test-results/qa-hygiene/s16-remount-running.png' });

  // До ответа скана GET переключён на нормализованное живое тело: без паузы,
  // без порога, режим On (хвост R-S16-м-1: предупреждения и режимные строки
  // важнее «Скан завершён»). Панель после завершения перечитывает снимок
  // (fetchSnapshot в сторе), поэтому ожидание безусловное: чтение состояния
  // стенда до сценария флак — пауза могла истечь или диск пересечь порог
  // между чтением и завершением (хвост R-S16-м-3)
  await page.route('**/api/admin/hygiene', async route => {
    const resp = await route.fetch();
    const body = await resp.json() as Record<string, unknown>;
    const disk = body.disk as Record<string, unknown> | null;
    if (disk) disk.belowThreshold = false;
    body.pauseUntil = null;
    body.mode = 'On';
    // freeBytes так, как его видела панель (хвост R-S16-хв-д): чтение через
    // client.get после ожиданий могло пересечь границу Math.round
    seenFreeBytes = typeof disk?.freeBytes === 'number' ? disk.freeBytes : null;
    await route.fulfill({ response: resp, body: JSON.stringify(body) });
  });

  // Сервер ответил: стор в done. Завершение ждётся по признаку, НЕ зависящему
  // от приоритета: строка статуса больше не показывает «Идёт скан»
  releaseScan();
  await expect(status, 'скан больше не идёт').not.toContainText('Идёт скан', { timeout: 30000 });
  await expect(status, 'скан завершён').toContainText(/Скан завершён в \d{2}:\d{2}/, { timeout: 30000 });
  await expect(page.getByTestId('hygiene-nums'), 'свежий снимок показан').toBeVisible();
  // Ошибки консоли — до сверки «Свободно»: 503 на best-effort-ручке (refresh
  // после завершения) не ломает ассерты выше, и этот ассерт — единственный
  // сторож для неё (хвост R-S16-хв-д)
  expect(uiErrs(errs).filter(e => !e.includes('409')), 'нет ошибок консоли').toEqual([]);
  await page.screenshot({ path: 'test-results/qa-hygiene/s16-done.png' });
  // «Свободно» сверено с перехваченным GET-ответом, который видела панель
  // (хвосты R-S16-м-4, R-S16-хв-д): client.get после ожиданий мог пересечь
  // границу Math.round между запросом панели и проверкой
  expect(seenFreeBytes, 'панель видела GET-ответ снимка').not.toBeNull();
  const freeGb = Math.round((seenFreeBytes ?? 0) / 1024 ** 3);
  await expect(page.getByTestId('hygiene-free-value'), '«Свободно» совпадает с API').toHaveText(`${freeGb} ГБ`);

  await page.unroute('**/api/admin/hygiene');
  await page.unroute('**/api/admin/hygiene/scan');
});

test('S16: EmptyState — скан из пустого состояния переживает сворачивание рельса', async () => {
  const page = shared;
  const errs = collectConsoleErrors(page, { withUrls: true });

  // EmptyState живым GET недостижим (бэк всегда отдаёт тело) — снимок
  // подменяется нулём роут-моком (образец v2-спека, E4)
  await page.unroute('**/api/admin/hygiene');
  await page.route('**/api/admin/hygiene', route =>
    route.fulfill({ status: 200, contentType: 'application/json', body: 'null' }));

  // Ответ POST /scan удерживается до сигнала (тот же gate, что в тесте 1)
  let releaseScan!: () => void;
  const gate = new Promise<void>(res => { releaseScan = res; });
  await page.route('**/api/admin/hygiene/scan', async route => {
    await gate;
    await route.fulfill({ status: 200, contentType: 'application/json', body: scanDoneBody() });
  });

  await page.goto(`/#/project/${demoId}`);
  await page.reload();
  // Загрузка ждётся по знаку рельса, а не фиксированной паузой: на медленном
  // стенде 4000 мс может не хватить (хвост R-S16-хв-д)
  await page.locator('[data-rail-item="hygiene"]').first().waitFor({ state: 'visible', timeout: 20000 });
  if (!(await page.getByTestId('hygiene-panel').isVisible())) await clickRailHygiene(page);
  await expect(page.getByTestId('hygiene-panel'), 'панель открыта').toBeVisible({ timeout: 15000 });

  // EmptyState: ни чисел, ни hygiene-scan-btn — «Сканировать» ищется по роли
  // (у кнопки EmptyState нет testid — HygienePanel.tsx:398)
  const scanBtnEmpty = page.getByRole('button', { name: 'Сканировать' }).first();
  await expect(scanBtnEmpty, 'EmptyState: кнопка «Сканировать» видна').toBeVisible({ timeout: 15000 });
  await expect(page.getByTestId('hygiene-nums'), 'в EmptyState чисел нет').toHaveCount(0);
  await scanBtnEmpty.click();
  await expect(page.getByTestId('hygiene-status'), 'скан идёт').toContainText(/Идёт скан, начат в \d{2}:\d{2}/, { timeout: 10000 });

  // Рельс свёрнут → панель размонтирована; повторное открытие: стор скана
  // модульный, прогресс на месте (в EmptyState строка «Идёт скан» видна —
  // ветка scanning в statusLine старше ветки «нет снимка»)
  await clickRailHygiene(page);
  await expect(page.getByTestId('hygiene-panel')).toBeHidden({ timeout: 15000 });
  // Размонтирование ждётся по признаку (строка статуса исчезает), а не паузой
  await expect(page.getByTestId('hygiene-status')).toHaveCount(0, { timeout: 10000 });
  await clickRailHygiene(page);
  await expect(page.getByTestId('hygiene-panel'), 'панель снова открыта').toBeVisible({ timeout: 15000 });
  const status = page.getByTestId('hygiene-status');
  await expect(status, 'после перемонтирования скан ещё «идёт»').toContainText(/Идёт скан, начат в \d{2}:\d{2} · прошло \d+ (с|мин)/, { timeout: 10000 });

  // GET переключён на нормализованное живое тело: без порога, без паузы,
  // режим On (хвост R-S16-м-1: предупреждения и режимные строки важнее
  // «Скан завершён»). После завершения скана панель перечитывает снимок
  // (fetchSnapshot в сторе), и строка «Скан завершён» детерминированна.
  // До переключения моком остаётся null: перемонтирование выше шло с ним.
  await page.unroute('**/api/admin/hygiene');
  await page.route('**/api/admin/hygiene', async route => {
    const resp = await route.fetch();
    const body = await resp.json() as Record<string, unknown>;
    const disk = body.disk as Record<string, unknown> | null;
    if (disk) disk.belowThreshold = false;
    body.pauseUntil = null;
    body.mode = 'On';
    // freeBytes так, как его видела панель (хвост R-S16-хв-д): чтение через
    // client.get после ожиданий могло пересечь границу Math.round
    seenFreeBytes = typeof disk?.freeBytes === 'number' ? disk.freeBytes : null;
    await route.fulfill({ response: resp, body: JSON.stringify(body) });
  });

  releaseScan();
  await expect(status, 'скан больше не идёт').not.toContainText('Идёт скан', { timeout: 30000 });
  await expect(status, 'скан завершён').toContainText(/Скан завершён в \d{2}:\d{2}/, { timeout: 30000 });
  await expect(page.getByTestId('hygiene-nums'), 'свежий снимок показан').toBeVisible();
  // Ошибки консоли — до сверки «Свободно» (хвост R-S16-хв-д): 503 на
  // best-effort-ручке не ломает ассерты выше
  expect(uiErrs(errs).filter(e => !e.includes('409')), 'нет ошибок консоли').toEqual([]);
  // «Свободно» сверено с перехваченным GET-ответом, который видела панель
  // (хвосты R-S16-м-4, R-S16-хв-д)
  expect(seenFreeBytes, 'панель видела GET-ответ снимка').not.toBeNull();
  const freeGb = Math.round((seenFreeBytes ?? 0) / 1024 ** 3);
  await expect(page.getByTestId('hygiene-free-value'), '«Свободно» совпадает с API').toHaveText(`${freeGb} ГБ`);

  await page.unroute('**/api/admin/hygiene');
  await page.unroute('**/api/admin/hygiene/scan');
});
