import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import { api, login, seed, type Api } from './helpers';
import { mkdirSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';

// Р-3 · доработка (дефект 98c35769): шапка файла не вылезает за экран на 360/390.
//
// Два сценария:
//  • tracked-файл в настоящем git-репозитории (чип «Вкладка: Файл» виден — есть история
//    и blame) — реальный сценарий дефекта: на нём шапка не влезала при HEAD d2908849
//    (360 right 374.7, 390 right 422.7). Обязательная проба карточки;
//  • файл без истории (проект-каталог без git) — прошлый сценарий, оставлен вторым кейсом.
//
// Трейлинг шапки (лупа + «Скопировать путь» + главное действие) — один несжимаемый
// блок, его ширина уходит в бюджет useToolbarOverflow как rightWidth. Бюджет обязан
// учитывать чип «Вкладка: …», зазоры и ширину «···»: иначе хук показывает лишние
// вторичные кнопки, и хвост уезжает за край.
//
// Мутации, которые обязаны краснить проверки:
//  • «не учитывать чип вкладки» (не обновлять замер бейджей после их появления / снять
//    кнопку вкладок из бюджета) → переполнение на 390;
//  • «вернуть хвост в трейлинг вне бюджета» (rightWidth: blockWidths.right) → 360/390.

const PREFIX = 'qa-filehdr-';
const LONG_FILE = 'qa-very-long-file-name-for-header-check-on-mobile-single-line-20261209-abcd.txt';

const VPS = [
  { width: 360, height: 780, tag: '360' },
  { width: 390, height: 844, tag: '390' },
];

test.describe.configure({ mode: 'serial' });

let request: APIRequestContext;
let token: string;
let client: Api;
let seeded: ReturnType<typeof seed>;
let projectId = '';
let rootPath = '';
// tracked-сценарий: файл в git-репозитории — у него есть история/blame, поэтому в шапке
// появляется чип «Вкладка: Файл» (на файле без истории его нет — прошлый фикс проверял не тот сценарий).
let trackedProjectId = '';
let trackedRootPath = '';

const fileBody = () => Array.from({ length: 60 }, (_, i) => `line ${i + 1}`).join('\n') + '\n';

test.beforeAll(async ({ playwright, baseURL }) => {
  request = await playwright.request.newContext({ baseURL });
  token = await login(request);
  client = api(request, token);
  seeded = seed(client);

  const stamp = Date.now();
  rootPath = `/tmp/${PREFIX}${stamp}`;
  const project = await seeded.project(`${PREFIX}p-${stamp}`, rootPath);
  projectId = project.id;
  // Длинное имя — предмет проверки: имя упирается в пол, а многоточие работает.
  writeFileSync(`${rootPath}/${LONG_FILE}`, fileBody());

  // tracked-репозиторий: коммит даёт файлу историю и blame → вкладка «Файл» с меню.
  trackedRootPath = `/tmp/${PREFIX}git-${stamp}`;
  mkdirSync(trackedRootPath, { recursive: true });
  writeFileSync(`${trackedRootPath}/${LONG_FILE}`, fileBody());
  const git = (...args: string[]) => execFileSync('git', args, { cwd: trackedRootPath, stdio: 'pipe' });
  git('init', '-q');
  git('add', '-A');
  git('-c', 'user.name=QA', '-c', 'user.email=qa@example.com', 'commit', '-q', '-m', 'seed');
  const tracked = await seeded.project(`${PREFIX}git-p-${stamp}`, trackedRootPath);
  trackedProjectId = tracked.id;
});

test.afterAll(async () => {
  await seeded?.cleanup();
  await request?.dispose();
});

async function openFile(page: Page, token: string, vp: { width: number; height: number }, project = projectId) {
  await page.setViewportSize(vp);
  await page.addInitScript(tk => localStorage.setItem('cc_token', tk as string), token);
  await page.goto(`/?qa=${Date.now()}/#/project/${project}/file/${encodeURIComponent(LONG_FILE)}`);
  await page.locator('[data-testid="file-name"]').waitFor({ state: 'visible', timeout: 30_000 });
  await page.waitForTimeout(900);
}

// Кнопки верхней полосы (y < 70): title/aria-label есть у всех контролов шапки.
async function headerButtons(page: Page) {
  return page.evaluate(() => {
    return Array.from(document.querySelectorAll('button[title], button[aria-label], [role="button"][title], [role="button"][aria-label]'))
      .map(e => e as HTMLElement)
      .filter(e => {
        const b = e.getBoundingClientRect();
        return b.y >= 0 && b.y < 70 && b.width > 0 && b.height > 0;
      })
      .map(e => {
        const b = e.getBoundingClientRect();
        return {
          label: (e.getAttribute('title') || e.getAttribute('aria-label') || '').slice(0, 40),
          left: Math.round(b.left * 10) / 10,
          right: Math.round((b.left + b.width) * 10) / 10,
          width: Math.round(b.width * 10) / 10,
        };
      })
      .sort((a, b) => a.left - b.left);
  });
}

for (const vp of VPS) {
  test(`шапка файла на ${vp.tag}: все элементы в пределах экрана, хвост нажимается`, async ({ page }) => {
    await openFile(page, token, vp);

    const name = page.locator('[data-testid="file-name"]');
    const nameBox = await name.boundingBox();
    expect(nameBox, 'имя файла отрисовалось').toBeTruthy();
    expect(nameBox!.width, `имя файла не уже пола 96 px (${nameBox!.width})`).toBeGreaterThanOrEqual(96);

    const buttons = await headerButtons(page);
    console.log(`p4_buttons_${vp.tag}`, JSON.stringify(buttons));
    expect(buttons.length, 'в шапке есть кнопки').toBeGreaterThan(0);

    // Инвариант карточки: правый край КАЖДОГО элемента шапки внутри экрана.
    const over = buttons.filter(b => b.right > vp.width + 0.5);
    console.log(`p4_over_edge_${vp.tag}`, JSON.stringify(over));
    expect(over, `элементы шапки за правым краем ${vp.width}px: ${JSON.stringify(over)}`).toEqual([]);

    // Лупа на месте и работает: тап открывает поле поиска под шапкой.
    const search = page.getByTitle('Поиск по файлу');
    await expect(search, 'лупа «Поиск по файлу» видна').toBeVisible();
    await search.click();
    await expect(page.getByPlaceholder('Поиск по файлу'), 'поле поиска открылось по тапу лупы').toBeVisible();
    await search.click();

    // «Скопировать путь» на мобиле остаётся в шапке и видна.
    await expect(page.getByTitle('Скопировать путь'), '«Скопировать путь» видна').toBeVisible();

    // Спрятанные вторичные действия доступны из «···» (на 360 их прячется больше, чем на 390).
    const more = page.getByTitle('Ещё').first();
    await expect(more, 'кнопка «···» видна').toBeVisible();
    const moreBox = await more.boundingBox();
    expect(moreBox!.width, 'тап-зона «···» ≥ 36 px').toBeGreaterThanOrEqual(36);
    await more.click();
    await expect(page.locator('[role="dialog"], [role="menu"]').first(), 'меню «···» открылось').toBeVisible();
  });
}

// Обязательная проба карточки: tracked-файл (есть история/blame → чип «Вкладка: …»).
// Именно на нём дефект и жил: без истории кнопка вкладок не рисуется, шапка влезает.
for (const vp of VPS) {
  test(`шапка tracked-файла (чип вкладки) на ${vp.tag}: всё в пределах экрана`, async ({ page }) => {
    await openFile(page, token, vp, trackedProjectId);
    // Git-статус приезжает отдельным запросом и рисует кнопку вкладок — даём ему дойти.
    await page.waitForTimeout(1500);

    const name = page.locator('[data-testid="file-name"]');
    const nameBox = await name.boundingBox();
    expect(nameBox, 'имя файла отрисовалось').toBeTruthy();
    expect(nameBox!.width, `имя файла не уже пола 96 px (${nameBox!.width})`).toBeGreaterThanOrEqual(96);

    const buttons = await headerButtons(page);
    console.log(`p4_tracked_buttons_${vp.tag}`, JSON.stringify(buttons));
    const over = buttons.filter(b => b.right > vp.width + 0.5);
    console.log(`p4_tracked_over_${vp.tag}`, JSON.stringify(over));
    expect(over, `tracked: элементы шапки за правым краем ${vp.width}px: ${JSON.stringify(over)}`).toEqual([]);

    // Лупа и «Скопировать путь» обязаны работать и на tracked-файле.
    const search = page.getByTitle('Поиск по файлу');
    await expect(search, 'tracked: лупа видна').toBeVisible();
    await search.click();
    await expect(page.getByPlaceholder('Поиск по файлу'), 'tracked: поле поиска открылось').toBeVisible();
    await search.click();
    await expect(page.getByTitle('Скопировать путь'), 'tracked: «Скопировать путь» видна').toBeVisible();

    // Переключение вкладок достижимо: чип «Вкладка: …» виден, либо его пункты — в «···»
    // (на 360 чип не помещается вместе с «···» и хвостом, на 390 помещается).
    const tabChip = page.getByTitle(/^Вкладка:/);
    const chipVisible = (await tabChip.count()) > 0 && await tabChip.first().isVisible();
    const more = page.getByTitle('Ещё').first();
    await expect(more, 'tracked: кнопка «···» видна').toBeVisible();
    if (!chipVisible) {
      await more.click();
      await expect(page.locator('[role="dialog"], [role="menu"]').first(), 'tracked: меню «···» открылось').toBeVisible();
      const tabItem = page.locator('[role="dialog"], [role="menu"]').first()
        .getByText(/История|Кто менял/).first();
      await expect(tabItem, 'tracked: вкладки доступны из «···», раз чип не влез').toBeVisible();
    }
  });
}
