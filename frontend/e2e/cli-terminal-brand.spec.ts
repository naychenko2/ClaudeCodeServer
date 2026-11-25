import { test, expect, type Page } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(testDir, '../..');
const mockupPath = path.join(repoRoot, 'docs/mockups/cli-terminal-v1.html');
const mockupUrl = pathToFileURL(mockupPath).href;
const themeSource = fs.readFileSync(path.join(repoRoot, 'frontend/src/lib/theme.css'), 'utf8');
const darkThemeStart = themeSource.indexOf(':root[data-theme="dark"] {');
const lightThemeStart = themeSource.indexOf(':root {');
const lightThemeSource = themeSource.slice(lightThemeStart, darkThemeStart);
const darkThemeSource = themeSource.slice(darkThemeStart);

const tokenNames = [
  'c-bg-main', 'c-bg-panel', 'c-bg-card', 'c-bg-white', 'c-bg-selected', 'c-bg-inset',
  'c-text-heading', 'c-text-primary', 'c-text-secondary', 'c-text-muted',
  'c-accent', 'c-accent-light', 'c-accent-muted', 'c-accent-soft',
  'c-border', 'c-border-light', 'c-divider',
  'c-success', 'c-success-bg', 'c-success-text',
  'c-warning', 'c-warning-bg', 'c-warning-text',
  'c-danger', 'c-danger-bg', 'c-danger-text', 'c-danger-border',
];

function tokensFrom(source: string) {
  const tokens = new Map<string, string>();
  for (const match of source.matchAll(/--(c-[\w-]+):\s*(#[\dA-Fa-f]{6});/g)) {
    tokens.set(match[1], match[2]);
  }
  return tokens;
}

const sourceTokens = {
  light: tokensFrom(lightThemeSource),
  dark: tokensFrom(darkThemeSource),
};

function rgb(hex: string) {
  const values = [1, 3, 5].map(offset => Number.parseInt(hex.slice(offset, offset + 2), 16));
  return `rgb(${values.join(', ')})`;
}

function luminance(hex: string) {
  const channels = [1, 3, 5].map(offset => Number.parseInt(hex.slice(offset, offset + 2), 16) / 255);
  const linear = channels.map(value => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
  return linear[0] * 0.2126 + linear[1] * 0.7152 + linear[2] * 0.0722;
}

function contrast(foreground: string, background: string) {
  const values = [luminance(foreground), luminance(background)].sort((a, b) => b - a);
  return (values[0] + 0.05) / (values[1] + 0.05);
}

async function assertSourceTokens(page: Page, theme: 'light' | 'dark') {
  const actual = await page.evaluate(names => {
    const style = getComputedStyle(document.documentElement);
    return Object.fromEntries(names.map(name => [name, style.getPropertyValue(`--${name}`).trim()]));
  }, tokenNames);
  for (const name of tokenNames) expect(actual[name], `--${name}`).toBe(sourceTokens[theme].get(name));
}

async function assertThemeContrast(theme: 'light' | 'dark') {
  const tokens = sourceTokens[theme];
  const background = tokens.get('c-bg-white')!;
  for (const name of ['c-text-primary', 'c-text-secondary', 'c-success-text', 'c-warning-text', 'c-danger-text']) {
    expect(contrast(tokens.get(name)!, background), `${theme}: ${name} / bgWhite`).toBeGreaterThanOrEqual(4.5);
  }
  expect(contrast(tokens.get('c-text-heading')!, tokens.get('c-accent-light')!), `${theme}: выбранный сценарий`)
    .toBeGreaterThanOrEqual(4.5);
  expect(contrast(tokens.get('c-accent')!, background), `${theme}: accent / bgWhite`).toBeGreaterThanOrEqual(3);
}

async function run(page: Page, text: string) {
  const input = page.locator('#terminalInput');
  await input.fill(text);
  await input.press('Enter');
}

async function scenario(page: Page, name: string) {
  await page.locator(`[data-scenario="${name}"]`).click();
}

async function finishLogin(page: Page) {
  const input = page.locator('#terminalInput');
  await input.press('Enter');
  await input.press('Enter');
  await input.fill('demo-secret');
  await expect(input).toHaveAttribute('type', 'password');
  await input.press('Enter');
  await expect(page.locator('#output')).toContainText('Вход выполнен');
}

let consoleErrors: string[];
let externalRequests: string[];

test.beforeEach(async ({ page }) => {
  consoleErrors = [];
  externalRequests = [];
  page.on('console', message => {
    if (message.type() === 'error') consoleErrors.push(message.text());
  });
  page.on('pageerror', error => consoleErrors.push(error.message));
  page.on('request', request => {
    if (/^https?:\/\//.test(request.url())) externalRequests.push(request.url());
  });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto(mockupUrl);
});

test.afterEach(async () => {
  expect(consoleErrors, 'ошибки консоли').toEqual([]);
  expect(externalRequests, 'внешние запросы').toEqual([]);
});

test('01 Фирменные токены тёмной темы совпадают с theme.css', async ({ page }) => {
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await assertSourceTokens(page, 'dark');
});

test('02 Фирменные токены светлой темы и переключатель', async ({ page }) => {
  const button = page.locator('#themeButton');
  await button.click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  await expect(button).toHaveAttribute('aria-pressed', 'true');
  await expect(button).toHaveText('Тёмная тема');
  await assertSourceTokens(page, 'light');
  await button.click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await assertSourceTokens(page, 'dark');
});

test('03 Контраст тёмной темы', async () => {
  await assertThemeContrast('dark');
});

test('04 Контраст светлой темы', async () => {
  await assertThemeContrast('light');
});

test('05 Акцентные роли и единый кегль терминала', async ({ page }) => {
  await run(page, '/help');
  const accent = rgb(sourceTokens.dark.get('c-accent')!);
  await expect(page.locator('.line.command').last()).toHaveCSS('color', accent);
  await expect(page.locator('#promptLabel')).toHaveCSS('color', accent);
  await expect(page.locator('.send-button')).toHaveCSS('border-color', accent);
  await expect(page.locator('h1')).toHaveCSS('color', accent);
  await expect(page.locator('[data-scenario="main"]')).toHaveCSS('border-color', accent);
  await expect(page.locator('[data-scenario="main"]')).toHaveCSS('background-color', rgb(sourceTokens.dark.get('c-accent-light')!));

  const fontSizes = await page.locator('.terminal, .terminal *').evaluateAll(elements => elements.map(element => ({
    selector: `${element.tagName}.${element.className}`,
    size: getComputedStyle(element).fontSize,
    family: getComputedStyle(element).fontFamily,
  })));
  for (const element of fontSizes) {
    expect(element.size, `${element.selector}: единый кегль`).toBe('14px');
    expect(element.family, `${element.selector}: моноширинный шрифт`).toContain('Cascadia Mono');
  }
});

test('06 Вход: значения по умолчанию и скрытый пароль', async ({ page }) => {
  await scenario(page, 'login');
  await expect(page.locator('#promptLabel')).toHaveText('Сервер ›');
  await finishLogin(page);
  await expect(page.locator('#status')).toHaveAttribute('data-kind', 'success');
  await expect(page.locator('#output')).not.toContainText('demo-secret');
  await expect(page.locator('#output')).toContainText('Пароль не сохранён');
});

test('07 Вход: ошибки адреса и пустого пароля', async ({ page }) => {
  await scenario(page, 'login');
  await run(page, 'ftp://example.test');
  await expect(page.locator('#output')).toContainText('Адрес должен начинаться с http:// или https://');
  const input = page.locator('#terminalInput');
  await input.press('Enter');
  await input.press('Enter');
  await input.press('Enter');
  await expect(page.locator('#output')).toContainText('Пароль не может быть пустым');
  await expect(page.locator('#status')).toHaveAttribute('data-kind', 'error');
});

test('08 Проекты: список, выбор и личное пространство', async ({ page }) => {
  await run(page, '/projects');
  await expect(page.locator('#output')).toContainText('AI Home · 3 чат(ов)');
  await run(page, '/use 0');
  await expect(page.locator('#terminalContext')).toContainText('Личное · без проекта');
  await run(page, '/use 1');
  await expect(page.locator('#output')).toContainText('Проект выбран: AI Home');
  await run(page, '/use 99');
  await expect(page.locator('#output')).toContainText('Проект не найден');
});

test('09 Чаты: открытие, создание и пустая история', async ({ page }) => {
  await run(page, '/chats');
  await expect(page.locator('#output')).toContainText('Макет терминального клиента');
  await run(page, '/open 2');
  await expect(page.locator('#terminalContext')).toContainText('Разбор SignalR reconnect');
  await run(page, '/new Проверка палитры');
  await expect(page.locator('#output')).toContainText('Чат создан: Проверка палитры');
  await expect(page.locator('#output')).toContainText('История пуста');
});

test('10 Персоны: список и новый разговор', async ({ page }) => {
  await run(page, '/personas');
  await expect(page.locator('#output')).toContainText('Тимур · Backend-разработчик');
  await run(page, '/talk 2');
  await expect(page.locator('#terminalContext')).toContainText('Чат с Тимур');
  await expect(page.locator('#promptLabel')).toHaveText('Тимур ›');
});

test('11 Поток: инструмент и разрешение y', async ({ page }) => {
  await run(page, 'Проверь фирменную палитру');
  await expect(page.locator('#permissionActions')).toBeVisible();
  await expect(page.locator('#output')).toContainText('Разрешение: Bash «git status --short»');
  await page.locator('#allowButton').click();
  await expect(page.locator('#output')).toContainText('Разрешено один раз: Bash');
  await expect(page.locator('#output')).toContainText('Предлагаю оставить основной текст в потоке');
  await expect(page.locator('#status')).toHaveAttribute('data-kind', 'success');
});

test('12 Поток: отклонение разрешения пустым Enter', async ({ page }) => {
  await run(page, 'Продолжи без инструмента');
  await expect(page.locator('#permissionActions')).toBeVisible();
  await page.locator('#terminalInput').press('Enter');
  await expect(page.locator('#output')).toContainText('Разрешение отклонено. Продолжаю без Bash.');
  await expect(page.locator('#output')).toContainText('Предлагаю оставить основной текст в потоке');
  await expect(page.locator('#status')).toHaveAttribute('data-kind', 'success');
});

test('13 Прерывание: частичный ответ сохраняется в истории', async ({ page }) => {
  await run(page, 'Длинный ответ для проверки прерывания');
  await expect(page.locator('#permissionActions')).toBeVisible();
  await page.locator('#interruptButton').click();
  await expect(page.locator('#output')).toContainText('Ход прерван. Напечатанная часть ответа сохранена выше.');
  await run(page, '/history 8');
  await expect(page.locator('#output')).toContainText('[ответ прерван]');
  await expect(page.locator('#status')).toHaveAttribute('data-kind', 'ready');
});

test('14 Подсказки: фильтр, стрелки, Tab и Enter', async ({ page }) => {
  const input = page.locator('#terminalInput');
  await input.fill('/');
  await expect(page.locator('#commandSuggestions [role="option"]')).toHaveCount(11);
  await input.fill('/p');
  await expect(page.locator('#commandSuggestions [role="option"]')).toHaveCount(2);
  await expect(page.locator('[role="option"][aria-selected="true"]')).toHaveAttribute('data-command-name', '/projects');
  await input.press('ArrowDown');
  await expect(page.locator('[role="option"][aria-selected="true"]')).toHaveAttribute('data-command-name', '/personas');
  await input.press('Tab');
  await expect(input).toHaveValue('/personas');
  await input.fill('/us');
  await input.press('Tab');
  await expect(input).toHaveValue('/use ');
  await input.fill('/personas');
  await input.press('Enter');
  await expect(page.locator('#output')).toContainText('Персоны · AI Home');
});

test('15 Подсказки: Esc, клик и префикс без совпадений', async ({ page }) => {
  const input = page.locator('#terminalInput');
  await input.fill('/p');
  await input.press('Escape');
  await expect(page.locator('#commandSuggestions')).toBeHidden();
  await expect(input).toHaveValue('/p');
  await input.press('Enter');
  await expect(page.locator('#output')).toContainText('Неизвестная команда: /p');
  await input.fill('/p');
  await page.locator('[data-command-name="/projects"]').click();
  await expect(input).toHaveValue('/projects');
  await input.fill('/zzz');
  await expect(page.locator('#commandSuggestions')).toBeHidden();
  await input.press('Enter');
  await expect(page.locator('#output')).toContainText('Неизвестная команда: /zzz');
});

test('16 Пустые данные: проекты, личные чаты и новый чат', async ({ page }) => {
  await scenario(page, 'empty');
  await expect(page.locator('#output')).toContainText('Проектов пока нет.');
  await run(page, '/use 0');
  await run(page, '/chats');
  await expect(page.locator('#output')).toContainText('Чатов пока нет.');
  await run(page, '/new Первый чат');
  await expect(page.locator('#output')).toContainText('История пуста. Здесь пока ничего не было.');
});

test('17 Нет связи и восстановление', async ({ page }) => {
  await scenario(page, 'offline');
  await expect(page.locator('#status')).toHaveAttribute('data-kind', 'error');
  await expect(page.locator('#output')).toContainText('Нет связи с сервером');
  await run(page, '/projects');
  await expect(page.locator('#output')).toContainText('Связь восстановлена. Команда выполнена.');
  await expect(page.locator('#output')).toContainText('Домашняя инфраструктура');
});

test('18 Истёкший токен, выход и сброс', async ({ page }) => {
  await scenario(page, 'expired');
  await expect(page.locator('#output')).toContainText('Ошибка 401: токен истёк или был отозван.');
  await finishLogin(page);
  await run(page, '/quit');
  await expect(page.locator('#output')).toContainText('Выход по /quit. Соединение закрыто.');
  await expect(page.locator('#terminalInput')).toBeDisabled();
  await page.locator('#resetButton').click();
  await expect(page.locator('#terminalInput')).toBeEnabled();
  await expect(page.locator('#output')).toContainText('Ошибка 401: токен истёк или был отозван.');
});

test('19 Геометрия 80×24, темы и мобильная раскладка', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  for (const theme of ['dark', 'light']) {
    const current = await page.locator('html').getAttribute('data-theme');
    if (current !== theme) await page.locator('#themeButton').click();
    const geometry = await page.evaluate(() => {
      const scroll = document.querySelector<HTMLElement>('#terminalScroll')!;
      const output = document.querySelector<HTMLElement>('#output')!;
      const probe = document.createElement('span');
      probe.style.whiteSpace = 'pre';
      probe.style.position = 'absolute';
      probe.style.visibility = 'hidden';
      probe.textContent = '0';
      output.appendChild(probe);
      const characterWidth = probe.getBoundingClientRect().width;
      probe.remove();
      const style = getComputedStyle(scroll);
      return {
        pageOverflow: document.documentElement.scrollWidth - window.innerWidth,
        columns: output.getBoundingClientRect().width / characterWidth,
        rows: (scroll.clientHeight - Number.parseFloat(style.paddingTop) - Number.parseFloat(style.paddingBottom)) / 21,
      };
    });
    expect(geometry.pageOverflow, `${theme}: страница без горизонтального переполнения`).toBeLessThanOrEqual(0);
    expect(geometry.columns, `${theme}: 80 колонок`).toBeCloseTo(80, 0);
    expect(geometry.rows, `${theme}: 24 строки`).toBe(24);
  }

  await page.setViewportSize({ width: 360, height: 800 });
  await page.locator('#terminalInput').fill('/');
  const bounds = await page.evaluate(() => {
    const terminal = document.querySelector('.terminal')!.getBoundingClientRect();
    const suggestions = document.querySelector('#commandSuggestions')!.getBoundingClientRect();
    return {
      pageOverflow: document.documentElement.scrollWidth - window.innerWidth,
      insideTerminal: suggestions.left >= terminal.left && suggestions.right <= terminal.right,
      columns: getComputedStyle(document.querySelector('.sidebar')!).gridTemplateColumns,
    };
  });
  expect(bounds.pageOverflow, 'мобильная страница без горизонтального переполнения').toBeLessThanOrEqual(0);
  expect(bounds.insideTerminal, 'подсказки остаются внутри терминала').toBe(true);
  expect(bounds.columns.split(' ')).toHaveLength(1);
});
