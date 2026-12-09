import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import { api, login, seed, type Api } from './helpers';
import { writeFileSync } from 'node:fs';

// Р-3 · доработка (дефект 98c35769): шапка файла не вылезает за экран на 360/390.
//
// Трейлинг шапки (лупа + «Скопировать путь» + главное действие) раньше стоял отдельными
// flex-детьми и в бюджет useToolbarOverflow не входил — хук показывал лишние кнопки, и
// правый хвост уезжал за край: на 360 «···» вставала на 374.7, поиск 382.7–422.7,
// «копировать путь» 430.7–470.7. Тест держит инвариант карточки: КАЖДЫЙ элемент шапки
// в пределах экрана на 360 и 390 при длинном имени файла; лупа и «Скопировать путь»
// видны и нажимаются; не влезшие действия доступны из «···».
//
// Мутация «вернуть все кнопки в трейлинг» (rightWidth: blockWidths.right — хвост снова
// вне бюджета) обязана краснить проверку p4_all_within_360_390.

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
  writeFileSync(`${rootPath}/${LONG_FILE}`, Array.from({ length: 60 }, (_, i) => `line ${i + 1}`).join('\n'));
});

test.afterAll(async () => {
  await seeded?.cleanup();
  await request?.dispose();
});

async function openFile(page: Page, token: string, vp: { width: number; height: number }) {
  await page.setViewportSize(vp);
  await page.addInitScript(tk => localStorage.setItem('cc_token', tk as string), token);
  await page.goto(`/?qa=${Date.now()}/#/project/${projectId}/file/${encodeURIComponent(LONG_FILE)}`);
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
