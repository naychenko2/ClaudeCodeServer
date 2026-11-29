import { test, expect, type Page } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(testDir, '../..');
// ide-minimal проверяется отдельным блоком на реальных объёмах (шаг CLI-TUI-2).
const variants = ['panels', 'tabs'] as const;
// Константы окна пейджинга из ide-minimal.html и цели из снимка ide-minimal-data.js.
const PAGE_CHATS = 12;
const DEEP_INDEX = 599; // позиция 600 в AI Home по активности: «Исполнитель застрял»
const DEEP_PAGE = Math.floor(DEEP_INDEX / PAGE_CHATS); // 0-based страница
const DEEP_WINDOW = `${DEEP_PAGE * PAGE_CHATS + 1}–${DEEP_PAGE * PAGE_CHATS + PAGE_CHATS} из 671`;
const tokenNames = [
  'c-bg-main', 'c-bg-panel', 'c-bg-card', 'c-bg-white', 'c-bg-selected', 'c-bg-inset',
  'c-text-heading', 'c-text-primary', 'c-text-secondary', 'c-text-muted',
  'c-accent', 'c-accent-light', 'c-accent-muted', 'c-accent-soft',
  'c-border', 'c-border-light', 'c-divider', 'c-success', 'c-success-bg', 'c-success-text',
  'c-warning', 'c-warning-bg', 'c-warning-text', 'c-danger', 'c-danger-bg', 'c-danger-text', 'c-danger-border',
];

function tokens(theme: 'light' | 'dark') {
  const source = fs.readFileSync(path.join(repoRoot, 'docs/mockups/cli-terminal-v1.html'), 'utf8');
  const start = theme === 'light' ? source.indexOf(':root[data-theme="light"]') : source.indexOf(':root {');
  const end = theme === 'light' ? source.indexOf(':root {', start + 10) : source.indexOf(':root[data-theme="light"]');
  return new Map([...source.slice(start, end).matchAll(/--(c-[\w-]+):\s*(#[\dA-Fa-f]{6});/g)].map(match => [match[1], match[2]]));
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

async function scenario(page: Page, name: string) {
  await page.locator('#scenarioSelect').selectOption(name);
}

async function assertNoOverflow(page: Page) {
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(overflow, 'страница без горизонтального переполнения').toBeLessThanOrEqual(0);
}

for (const variant of variants) {
  test.describe(`CLI-TUI ${variant}`, () => {
    let errors: string[];
    let requests: string[];

    test.beforeEach(async ({ page }) => {
      errors = [];
      requests = [];
      page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
      page.on('pageerror', error => errors.push(error.message));
      page.on('request', request => { if (/^https?:\/\//.test(request.url())) requests.push(request.url()); });
      await page.setViewportSize({ width: 1400, height: 1000 });
      await page.emulateMedia({ reducedMotion: 'reduce' });
      await page.goto(pathToFileURL(path.join(repoRoot, `docs/mockups/cli-tui-proto/ide-${variant}.html`)).href);
    });

    test.afterEach(() => {
      expect(errors, 'ошибки JavaScript и консоли').toEqual([]);
      expect(requests, 'автономный файл без сетевых запросов').toEqual([]);
    });

    test('палитра совпадает с исходным макетом, обе темы держат контраст', async ({ page }) => {
      await expect(page.locator('#scenarioSelect')).toHaveValue('chat');
      await expect(page.locator('#chatTitle')).toContainText('Терминальный клиент');
      await expect(page.locator('#projectList [data-id="ai-home"]')).toHaveAttribute('aria-selected', 'true');
      const textCells = await page.locator('#terminal, #terminal *').evaluateAll(elements => elements.map(element => {
        const style = getComputedStyle(element);
        return { fontSize: style.fontSize, borderWidth: style.borderTopWidth, radius: style.borderTopLeftRadius };
      }));
      for (const cell of textCells) {
        expect(cell.fontSize, 'фиксированный кегль терминала').toBe('14px');
        expect(cell.borderWidth, 'без CSS-рамок').toBe('0px');
        expect(cell.radius, 'без скруглений').toBe('0px');
      }
      for (const theme of ['dark', 'light'] as const) {
        if (await page.locator('html').getAttribute('data-theme') !== theme) await page.locator('#themeButton').click();
        const actual = await page.evaluate(names => Object.fromEntries(names.map(name => [name, getComputedStyle(document.documentElement).getPropertyValue(`--${name}`).trim()])), tokenNames);
        const expected = tokens(theme);
        for (const name of tokenNames) expect(actual[name], `${theme}: --${name}`).toBe(expected.get(name));
        for (const background of ['c-bg-white', 'c-bg-main', 'c-bg-card']) {
          for (const foreground of ['c-text-primary', 'c-text-secondary', 'c-text-heading']) {
            expect(contrast(expected.get(foreground)!, expected.get(background)!), `${theme}: ${foreground} / ${background}`).toBeGreaterThanOrEqual(4.5);
          }
        }
        for (const background of ['c-bg-white', 'c-bg-card']) {
          for (const foreground of ['c-success-text', 'c-warning-text', 'c-danger-text']) {
            expect(contrast(expected.get(foreground)!, expected.get(background)!), `${theme}: ${foreground} / ${background}`).toBeGreaterThanOrEqual(4.5);
          }
        }
        expect(contrast(expected.get('c-text-heading')!, expected.get('c-accent-light')!), `${theme}: выбранный пункт`).toBeGreaterThanOrEqual(4.5);
      }
    });

    test('мышь проходит проект → чат, стрелки и Enter повторяют путь', async ({ page }) => {
      await page.locator('#projectList [data-id="home-infra"]').click();
      await expect(page.locator('#headerContext')).toHaveText('Домашняя инфраструктура');
      const chatSelector = variant === 'tabs' ? '#tabList [data-id="gpu"]' : '#chatList [data-id="gpu"]';
      await page.locator(chatSelector).click();
      await expect(page.locator('#chatTitle')).toContainText('Очередь GPU и локальные модели');
      await expect(page.locator('#composerInput')).toBeFocused();

      await page.locator('#projectList button').first().focus();
      await page.keyboard.press('End');
      await page.keyboard.press('Enter');
      await expect(page.locator('#headerContext')).toHaveText('Личное');
      await page.keyboard.press('ArrowRight');
      await page.keyboard.press('Enter');
      await expect(page.locator('#chatTitle')).toContainText('Планы на неделю');
    });

    test('палитра, справка и меню выполняют реальные действия', async ({ page }) => {
      await page.keyboard.press('Control+k');
      await expect(page.locator('#commandModal')).toBeVisible();
      await page.locator('#commandInput').fill('/que');
      await expect(page.locator('#commandList [role="option"]')).toHaveCount(1);
      await page.locator('#commandInput').press('Enter');
      await expect(page.locator('#queueModal')).toBeVisible();
      await expect(page.locator('#queueItems')).toContainText('Очередь пуста');
      await page.keyboard.press('Escape');
      await expect(page.locator('#queueModal')).toBeHidden();
      await page.locator('#composerInput').focus();
      await page.keyboard.press('?');
      await expect(page.locator('#helpModal')).toBeVisible();
      await expect(page.locator('#helpContent')).toContainText('Ctrl+K');
      await page.keyboard.press('Escape');
      if (variant === 'panels') {
        await page.locator('[data-menu="chat"]').click();
        await expect(page.locator('#menuPopup')).toBeVisible();
        await page.locator('[data-menu-action="new"]').click();
        await expect(page.locator('#chatTitle')).toContainText('Новый чат');
      }
    });

    test('поток принимает следующую реплику в очередь, очередь возвращает её в ввод', async ({ page }) => {
      await scenario(page, 'stream');
      await expect(page.locator('#statusBar')).toHaveAttribute('data-kind', 'working');
      await page.locator('#composerInput').fill('Следующая реплика после потока');
      await page.locator('#composerInput').press('Enter');
      await expect(page.locator('#composerInput')).toHaveValue('');
      await expect(page.locator('#statusText')).toContainText('не выполняется');
      await expect(page.locator('#feedContent')).toContainText('Предлагаю оставить основной текст в ленте');
      await expect(page.locator('#statusText')).toContainText('в очереди 1');
      await page.locator('#composerInput').fill('/queue');
      await page.locator('#composerInput').press('Enter');
      await expect(page.locator('#queueItems')).toContainText('Следующая реплика после потока');
      await page.locator('[data-queue-restore="0"]').click();
      await expect(page.locator('#composerInput')).toHaveValue('Следующая реплика после потока');
      await expect(page.locator('[data-queue-count]').first()).toHaveText('0');
    });

    test('разрешение: y разрешает один раз, n и Enter отклоняют', async ({ page }) => {
      await scenario(page, 'permission');
      await expect(page.locator('#permissionPanel')).toBeVisible();
      await expect(page.locator('#denyButton')).toBeFocused();
      await page.keyboard.press('Enter');
      await expect(page.locator('#permissionPanel')).toBeHidden();
      await expect(page.locator('#feedContent')).toContainText('Разрешение отклонено');
      await scenario(page, 'permission');
      await page.keyboard.press('y');
      await expect(page.locator('#feedContent')).toContainText('Разрешено один раз');
      await expect(page.locator('#statusBar')).toHaveAttribute('data-kind', 'success');
      await scenario(page, 'permission');
      await page.keyboard.press('n');
      await expect(page.locator('#statusText')).toContainText('Отклонено · ответ завершён без инструмента');
    });

    test('поиск фильтрует списки, пустой результат можно очистить', async ({ page }) => {
      await scenario(page, 'search');
      await expect(page.locator('#searchInput')).toHaveValue('терминал');
      await expect(page.locator('#projectList [role="option"]')).toHaveCount(1);
      if (variant !== 'tabs') await expect(page.locator('#chatList [role="option"]')).toHaveCount(1);
      else await expect(page.locator('#tabList [role="tab"]')).toHaveCount(1);
      await page.locator('#searchInput').fill('нет-такого');
      await expect(page.locator('#projectList')).toContainText('Ничего не найдено');
      await page.locator('#projectList [data-action="clear-filter"]').click();
      await expect(page.locator('#projectList [role="option"]')).toHaveCount(3);
    });

    test('старт, проекты, чаты и очередь — видимые состояния', async ({ page }) => {
      await scenario(page, 'start');
      await expect(page.locator('#feedContent')).toContainText('AI Home в терминале');
      await scenario(page, 'projects');
      await expect(page.locator('#feedContent h1')).toHaveText('Проекты');
      await scenario(page, 'chats');
      await expect(page.locator('#feedContent h1')).toHaveText('AI Home');
      await scenario(page, 'queue');
      await expect(page.locator('#queueItems .queue-row')).toHaveCount(2);
      await expect(page.locator('#queueItems')).toContainText('Сравни вкладки и дерево');
      await page.locator('[data-queue-remove="1"]').click();
      await expect(page.locator('#queueItems .queue-row')).toHaveCount(1);
    });

    test('120×36, 80×24 и 40×24 точные; узкий режим сворачивает панель', async ({ page }) => {
      for (const size of ['120', '80', '40'] as const) {
        await page.locator(`[data-size="${size}"]`).click();
        const geometry = await page.evaluate(() => {
          const terminal = document.querySelector<HTMLElement>('#terminal')!;
          const probe = document.createElement('span');
          probe.style.cssText = 'position:absolute;visibility:hidden;white-space:pre';
          probe.textContent = '0';
          terminal.append(probe);
          const characterWidth = probe.getBoundingClientRect().width;
          probe.remove();
          const bounds = terminal.getBoundingClientRect();
          return { columns: bounds.width / characterWidth, rows: bounds.height / 20 };
        });
        expect(geometry.columns, `${size}: число колонок`).toBeCloseTo(Number(size), 0);
        expect(geometry.rows, `${size}: число строк`).toBe(size === '120' ? 36 : 24);
        await expect(page.locator('[data-size-label]')).toHaveText(`${size}×${size === '120' ? '36' : '24'}`);
        if (size === '40') {
          await expect(page.locator('#sidebar')).toBeHidden();
          await expect(page.locator('#statusBar .status-meta').last()).toBeHidden();
          const requiredControl = variant === 'panels' ? '[data-action="context"]' : '[data-action="help"]';
          await expect(page.locator(requiredControl)).toBeVisible();
          const controlBounds = await page.evaluate(selector => ({
            controlRight: document.querySelector(selector)!.getBoundingClientRect().right,
            terminalRight: document.querySelector('#terminal')!.getBoundingClientRect().right,
          }), requiredControl);
          expect(controlBounds.controlRight, 'обязательная кнопка не обрезана на 40 колонках').toBeLessThanOrEqual(controlBounds.terminalRight + 1);
          await page.locator('[data-action="drawer"]').first().click();
          await expect(page.locator('#sidebar')).toBeVisible();
          await page.keyboard.press('Escape');
          await expect(page.locator('#sidebar')).toBeHidden();
        } else {
          await expect(page.locator('#sidebar')).toBeVisible();
          if (variant === 'panels' && size === '80') {
            const bounds = await page.evaluate(() => {
              const rules = document.querySelectorAll('#terminal > .text-rule');
              return {
                sidebarBottom: document.querySelector('#sidebar')!.getBoundingClientRect().bottom,
                statusRuleTop: rules[rules.length - 1].getBoundingClientRect().top,
              };
            });
            expect(Math.abs(bounds.sidebarBottom - bounds.statusRuleTop), 'дерево на 80×24 доходит до текстового разделителя статуса').toBeLessThan(2);
          }
        }
        await assertNoOverflow(page);
      }
      await page.setViewportSize({ width: 360, height: 900 });
      await assertNoOverflow(page);
    });

    test('колесо прокручивает ленту, Tab и Shift+Tab меняют фокус', async ({ page }) => {
      await scenario(page, 'stream');
      await expect(page.locator('#feedContent')).toContainText('Предлагаю оставить основной текст в ленте');
      await page.locator('[data-size="40"]').click();
      await page.locator('#feed').evaluate(node => { node.scrollTop = 0; });
      const dimensions = await page.locator('#feed').evaluate(node => ({
        scrollHeight: node.scrollHeight,
        clientHeight: node.clientHeight,
        terminalHeight: document.querySelector('#terminal')!.getBoundingClientRect().height,
        rows: getComputedStyle(document.querySelector('#terminal')!).getPropertyValue('--rows'),
      }));
      expect(dimensions.scrollHeight, 'лента на 40 колонках содержит прокрутку').toBeGreaterThan(dimensions.clientHeight);
      await page.locator('#feed').hover();
      await page.mouse.wheel(0, 180);
      await expect.poll(() => page.locator('#feed').evaluate(node => node.scrollTop)).toBeGreaterThan(0);
      await page.locator('#composerInput').focus();
      await page.keyboard.press('Tab');
      await expect(page.locator('#interruptButton')).toBeFocused();
      await page.keyboard.press('Shift+Tab');
      await expect(page.locator('#composerInput')).toBeFocused();
    });
  });
}

// Шаг CLI-TUI-2: минимальный макет на реальном объёме — 69 проектов, 2108 чатов,
// AI Home 671, Личное 484 (снимок generate-minimal-data.py от 2026-11-29).
test.describe('CLI-TUI minimal на реальных данных', () => {
  let errors: string[];
  let requests: string[];

  test.beforeEach(async ({ page }) => {
    errors = [];
    requests = [];
    page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
    page.on('pageerror', error => errors.push(error.message));
    page.on('request', request => { if (/^https?:\/\//.test(request.url())) requests.push(request.url()); });
    await page.setViewportSize({ width: 1400, height: 1000 });
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.goto(pathToFileURL(path.join(repoRoot, 'docs/mockups/cli-tui-proto/ide-minimal.html')).href);
  });

  test.afterEach(() => {
    expect(errors, 'ошибки JavaScript и консоли').toEqual([]);
    expect(requests, 'автономный файл без сетевых запросов').toEqual([]);
  });

  async function openProject(page: Page, name: string) {
    // Проект может быть глубже первой страницы окна: сужаем фильтром и выбираем по aria-label.
    await page.locator('#searchInput').fill(name);
    await page.locator(`#projectList button[aria-label*="${name},"]`).first().click();
    await expect(page.locator('#headerContext')).toContainText(name);
    await page.locator('#searchInput').fill('');
    await expect(page.locator('#headerContext')).toContainText(name);
    // Очистка фильтра возвращает фокус в поле — для навигации клавишами вернём его в список чатов.
    await page.locator('#chatList button').first().focus();
  }

  test('объёмы реальны: 69 проектов, Личное 484, AI Home 671 с пейджингом и недавними', async ({ page }) => {
    await expect(page.locator('[data-project-count]')).toHaveText('69');
    const firstProject = page.locator('#projectList button').first();
    await expect(firstProject).toHaveAttribute('aria-label', 'Личное, без проекта, чатов: 484');
    await expect(page.locator('[data-recent-count]')).toHaveText('6');
    await expect(page.locator('#projectIndicator')).toContainText('1–10 из 70 · стр 1/7');

    await openProject(page, 'AI Home');
    await expect(page.locator('#chatIndicator')).toContainText('1–12 из 671 · стр 1/56');
    // Прямой клик по проекту держит фокус в списке чатов — клавиатура готова без Tab.
    await page.locator('#projectList button[aria-label*="AI Home,"]').click();
    await expect(page.locator('#chatList button').first()).toBeFocused();
    await page.locator('#composerInput').focus();
    // Сортировка по последней активности: у первого чата дата не старше месяца без года.
    const firstChatMeta = await page.locator('#chatList button .item-meta').first().textContent();
    expect(firstChatMeta!, 'свежие чаты сверху').toMatch(/^(сегодня|вчера|\d{2}:\d{2}|\d{2}\.\d{2}|\d{4})$/);
    await expect(page.locator('#chatList button .item-label').first()).not.toBeEmpty();

    // «Недавние» — кросс-проектные: у пункта указан проект.
    await expect(page.locator('#recentList button').first()).toHaveAttribute('aria-label', /проект: /);
  });

  test('глобальный поиск Ctrl+K находит чат другого проекта и открывает его одним Enter', async ({ page }) => {
    await page.keyboard.press('Control+k');
    await expect(page.locator('#searchModal')).toBeVisible();
    await expect(page.locator('#searchAllHint')).toContainText('40 из 2071');

    await page.locator('#searchAllInput').fill('Раскладка встреч');
    const option = page.locator('#searchAllList button').first();
    await expect(option).toContainText('Личный помощник: Раскладка встреч по проектам');
    await expect(option).toContainText('Личное');
    await page.keyboard.press('Enter');
    await expect(page.locator('#chatTitle')).toContainText('Личный помощник: Раскладка встреч по проектам');
    await expect(page.locator('#headerContext')).toHaveText('Личное / Личный помощник: Раскладка встреч по проектам');
    await expect(page.locator('#composerInput')).toBeFocused();

    // «/» вне полей ввода открывает тот же поиск (в поле ввода — палитра команд); Esc закрывает.
    await page.keyboard.press('Escape');
    await page.locator('#feed').focus();
    await page.keyboard.press('/');
    await expect(page.locator('#searchModal')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.locator('#searchModal')).toBeHidden();
  });

  test('поиск находит конкретный чат среди 671 в AI Home за 3 действия', async ({ page }) => {
    await openProject(page, 'AI Home');
    await page.keyboard.press('Control+k');
    await page.locator('#searchAllInput').fill('Исполнитель застрял');
    await expect(page.locator('#searchAllList button')).toHaveCount(1);
    await page.keyboard.press('Enter');
    await expect(page.locator('#chatTitle')).toContainText('Исполнитель застрял');
    await expect(page.locator('#headerContext')).toHaveText('AI Home / Исполнитель застрял');
  });

  test('без поиска: PgDn доводит до чата на позиции 600 с индикатором позиции', async ({ page }) => {
    await openProject(page, 'AI Home');
    await expect(page.locator('#chatList button').first()).toBeFocused();

    // 49 страниц PgDn + 7 стрелок + Enter — так выглядит «глубокий» чат без поиска.
    for (let flipped = 0; flipped < DEEP_PAGE; flipped += 1) await page.keyboard.press('PageDown');
    await expect(page.locator('#chatIndicator')).toHaveText(`${DEEP_WINDOW} · стр ${DEEP_PAGE + 1}/56 · PgDn`);
    for (let down = 0; down < DEEP_INDEX % PAGE_CHATS; down += 1) await page.keyboard.press('ArrowDown');
    await expect(page.locator('#chatList button').nth(DEEP_INDEX % PAGE_CHATS)).toContainText('Исполнитель застрял');
    await page.keyboard.press('Enter');
    await expect(page.locator('#chatTitle')).toContainText('Исполнитель застрял');

    // Стрелка на краю окна сама перелистывает страницу; Home возвращает в начало,
    // даже если сохранённый выбор держит окно на другой странице.
    await openProject(page, 'AI Home');
    await expect(page.locator('#chatList button').first()).toBeFocused();
    await page.keyboard.press('Home');
    await expect(page.locator('#chatIndicator')).toContainText('стр 1/56');
    for (let down = 0; down < PAGE_CHATS; down += 1) await page.keyboard.press('ArrowDown');
    await expect(page.locator('#chatIndicator')).toContainText('стр 2/56');
    await page.keyboard.press('Home');
    await expect(page.locator('#chatIndicator')).toContainText('стр 1/56');
  });

  test('фильтр списка сужает проекты и чаты на каждый ввод, пустой результат очищается', async ({ page }) => {
    await page.locator('#searchInput').pressSequentially('Страт', { delay: 30 });
    await expect(page.locator('#projectList button', { hasText: 'Стратсессия' })).toHaveCount(1);
    const narrowed = await page.locator('#projectList button').count();
    expect(narrowed, 'фильтр сузил список проектов').toBeLessThan(10);
    await expect(page.locator('#projectIndicator')).toContainText(`1–${narrowed} из ${narrowed}`);

    await page.locator('#searchInput').fill('нет-такого-чата');
    await expect(page.locator('#projectList')).toContainText('Ничего не найдено');
    await expect(page.locator('#chatIndicator')).toHaveText('');
    await page.locator('#projectList [data-action="clear-filter"]').click();
    await expect(page.locator('[data-project-count]')).toHaveText('69');
    await expect(page.locator('#projectIndicator')).toContainText('1–10 из 70');
  });

  test('выбор чата сохраняется при переключении проектов', async ({ page }) => {
    await openProject(page, 'AI Home');
    await page.keyboard.press('Control+k');
    await page.locator('#searchAllInput').fill('Исполнитель застрял');
    await page.keyboard.press('Enter');
    await expect(page.locator('#chatTitle')).toContainText('Исполнитель застрял');

    // «Лиза» — два проекта с одинаковым именем: берём тот, где 51 чат.
    await page.locator('#searchInput').fill('Лиза');
    await page.locator('#projectList button[aria-label*="чатов: 51"]').click();
    await expect(page.locator('#chatIndicator')).toContainText('1–12 из 51');
    await page.locator('#searchInput').fill('');
    await openProject(page, 'AI Home');
    await expect(page.locator('#chatTitle')).toContainText('Исполнитель застрял');
    await expect(page.locator('#chatList [aria-selected="true"]')).toContainText('Исполнитель застрял');
  });

  test('крайние случаи: проект без чатов, длинное имя целиком по наведению и фокусу', async ({ page }) => {
    await openProject(page, 'Математика');
    await expect(page.locator('#chatList')).toContainText('В проекте пока нет чатов');
    await expect(page.locator('#chatList [data-action="new"]')).toBeVisible();

    await openProject(page, 'ЦФА 2.0');
    const longName = 'Задача: Схема КД ЦФА ЮЛ v0.5: привести нотацию к легенде КД ЦФА ФЛ · продолжение 2';
    const item = page.locator('#chatList button', { hasText: 'продолжение 2' }).first();
    await expect(item).toHaveAttribute('title', longName);
    const style = await item.locator('.item-label').evaluate(node => {
      const computed = getComputedStyle(node);
      return { overflow: computed.textOverflow, whiteSpace: computed.whiteSpace };
    });
    expect(style, 'длинное имя обрезается с многоточием').toEqual({ overflow: 'ellipsis', whiteSpace: 'nowrap' });
    await item.focus();
    await expect(page.locator('#statusText')).toContainText('продолжение 2');
  });

  test('сценарии реальных данных: старт, проекты, чаты, фильтр, глобальный поиск', async ({ page }) => {
    await scenario(page, 'start');
    await expect(page.locator('#feedContent')).toContainText('AI Home в терминале');
    await scenario(page, 'projects');
    await expect(page.locator('#feedContent h1')).toHaveText('Проекты');
    await scenario(page, 'chats');
    await expect(page.locator('#feedContent')).toContainText('Свежие 30 из 671');
    await scenario(page, 'filter');
    await expect(page.locator('#searchInput')).toHaveValue('стр');
    await scenario(page, 'global');
    await expect(page.locator('#searchModal')).toBeVisible();
    await expect(page.locator('#searchAllInput')).toHaveValue('раскладка');
    await page.keyboard.press('Escape');
  });

  test('120×36, 80×24 и 40×24 точные; на 40 панель свёрнута, поиск доступен', async ({ page }) => {
    for (const size of ['120', '80', '40'] as const) {
      await page.locator(`[data-size="${size}"]`).click();
      const geometry = await page.evaluate(() => {
        const terminal = document.querySelector<HTMLElement>('#terminal')!;
        const probe = document.createElement('span');
        probe.style.cssText = 'position:absolute;visibility:hidden;white-space:pre';
        probe.textContent = '0';
        terminal.append(probe);
        const characterWidth = probe.getBoundingClientRect().width;
        probe.remove();
        const bounds = terminal.getBoundingClientRect();
        return { columns: bounds.width / characterWidth, rows: bounds.height / 20 };
      });
      expect(geometry.columns, `${size}: число колонок`).toBeCloseTo(Number(size), 0);
      expect(geometry.rows, `${size}: число строк`).toBe(size === '120' ? 36 : 24);
      if (size !== '40') {
        await expect(page.locator('#sidebar')).toBeVisible();
        await expect(page.locator('#chatIndicator')).toContainText('из 671');
      } else {
        await expect(page.locator('#sidebar')).toBeHidden();
        await expect(page.locator('.narrow-note')).toBeVisible();
        // Поиск доступен и на 40 колонках — панель не обязательна.
        await page.keyboard.press('Control+k');
        await expect(page.locator('#searchModal')).toBeVisible();
        await page.keyboard.press('Escape');
        await page.locator('[data-action="drawer"]').first().click();
        await expect(page.locator('#sidebar')).toBeVisible();
        await expect(page.locator('#chatIndicator')).toContainText('из 671');
        await page.keyboard.press('Escape');
        await expect(page.locator('#sidebar')).toBeHidden();
      }
      await assertNoOverflow(page);
    }
    await page.setViewportSize({ width: 360, height: 900 });
    await assertNoOverflow(page);
  });

  test('колесо листает страницы списка, лента и Tab работают как раньше', async ({ page }) => {
    await openProject(page, 'AI Home');
    await page.locator('#chatList').hover();
    await page.mouse.wheel(0, 300);
    await expect(page.locator('#chatIndicator')).toContainText('стр 2/56');
    await page.mouse.wheel(0, -300);
    await expect(page.locator('#chatIndicator')).toContainText('стр 1/56');

    await scenario(page, 'stream');
    await expect(page.locator('#feedContent')).toContainText('Предлагаю оставить основной текст в ленте');
    // На 40 колонках лента узкая — прокрутка гарантированно появляется.
    await page.locator('[data-size="40"]').click();
    await page.locator('#feed').hover();
    await page.mouse.wheel(0, 180);
    await expect.poll(() => page.locator('#feed').evaluate(node => node.scrollTop)).toBeGreaterThan(0);
    await page.locator('#composerInput').focus();
    await page.keyboard.press('Tab');
    await expect(page.locator('#interruptButton')).toBeFocused();
    await page.keyboard.press('Shift+Tab');
    await expect(page.locator('#composerInput')).toBeFocused();
  });

  test('палитра токенов, кегль и контраст сохранены на реальных данных', async ({ page }) => {
    await expect(page.locator('#chatTitle')).not.toBeEmpty();
    const textCells = await page.locator('#terminal, #terminal *').evaluateAll(elements => elements.map(element => {
      const style = getComputedStyle(element);
      return { fontSize: style.fontSize, borderWidth: style.borderTopWidth, radius: style.borderTopLeftRadius };
    }));
    for (const cell of textCells) {
      expect(cell.fontSize, 'фиксированный кегль терминала').toBe('14px');
      expect(cell.borderWidth, 'без CSS-рамок').toBe('0px');
      expect(cell.radius, 'без скруглений').toBe('0px');
    }
    for (const theme of ['dark', 'light'] as const) {
      if (await page.locator('html').getAttribute('data-theme') !== theme) await page.locator('#themeButton').click();
      const actual = await page.evaluate(names => Object.fromEntries(names.map(name => [name, getComputedStyle(document.documentElement).getPropertyValue(`--${name}`).trim()])), tokenNames);
      const expected = tokens(theme);
      for (const name of tokenNames) expect(actual[name], `${theme}: --${name}`).toBe(expected.get(name));
      expect(contrast(expected.get('c-text-heading')!, expected.get('c-accent-light')!), `${theme}: выбранный пункт`).toBeGreaterThanOrEqual(4.5);
    }
  });
});
