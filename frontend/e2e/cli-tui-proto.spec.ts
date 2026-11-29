import { test, expect, type Page } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(testDir, '../..');
const variants = ['panels', 'tabs', 'minimal'] as const;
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
