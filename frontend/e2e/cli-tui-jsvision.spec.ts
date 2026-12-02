import { test, expect, type Page } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(testDir, '../..');

function themeTokens(theme: 'light' | 'dark') {
  const source = fs.readFileSync(path.join(repoRoot, 'frontend/src/lib/theme.css'), 'utf8');
  const start = theme === 'dark' ? source.indexOf(':root[data-theme="dark"] {') : source.indexOf(':root {');
  const end = source.indexOf('\n}', start);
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

// Шаг CLI-TUI-4: выбран вариант B; A и C остаются архивными черновиками.
for (const variant of ['b'] as const) {
  test.describe(`JSVision ${variant.toUpperCase()}`, () => {
    let errors: string[];
    let requests: string[];

    test.beforeEach(async ({ page }) => {
      errors = [];
      requests = [];
      page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
      page.on('pageerror', error => errors.push(error.message));
      page.on('request', request => { if (/^https?:\/\//.test(request.url())) requests.push(request.url()); });
      await page.setViewportSize({ width: 1400, height: 1050 });
      await page.emulateMedia({ reducedMotion: 'reduce' });
      await page.goto(pathToFileURL(path.join(repoRoot, `docs/mockups/cli-tui-proto/ide-jv-${variant}.html`)).href);
      await expect(page.locator('#projectList .list-item').first()).toBeVisible();
    });

    test.afterEach(() => {
      expect(errors, 'ошибки JavaScript и консоли').toEqual([]);
      expect(requests, 'автономные макеты без сети').toEqual([]);
    });

    test('структура соответствует JSVision, каталог имеет реальные объёмы', async ({ page }) => {
      await expect(page.locator('#menuBar [data-menu]')).toHaveCount(3);
      await expect(page.locator('[data-project-count]')).toHaveText('69');
      await expect(page.locator('[data-chat-count]')).toHaveText('671');
      expect(await page.evaluate(() => (window as unknown as { JV_DATA: { allChats: unknown[] } }).JV_DATA.allChats.length)).toBe(2071);
      await expect(page.locator('#projectList')).toHaveAttribute('role', 'listbox');
      await expect(page.locator('#feed')).toHaveAttribute('aria-label', 'Лента разговора');
      await expect(page.locator('#composerInput')).toBeFocused();
      if (variant === 'a') {
        await expect(page.locator('#navWindow')).toBeVisible();
        await expect(page.locator('#chatWindow')).toBeVisible();
        await expect(page.locator('.splitter')).toBeVisible();
      } else if (variant === 'b') {
        await expect(page.locator('#mainWindow')).toBeVisible();
        await expect(page.locator('.jv-window[data-window]')).toHaveCount(1);
        await expect(page.locator('.tab')).toHaveCount(3);
      } else {
        await expect(page.locator('.desktop-c .jv-window')).toHaveCount(3);
        await expect(page.locator('#chatWindow')).toHaveClass(/is-active/);
        await expect(page.locator('.desktop-pattern')).toBeVisible();
      }
    });

    test('фокус не равен выбору; поиск открывает чат другого проекта мышью и клавишами', async ({ page }) => {
      await page.locator('#filterInput').fill('KaraokeBattle');
      await expect(page.locator('#projectList .list-item')).toHaveCount(1);
      await page.locator('#projectList .list-item').click();
      await expect(page.locator('#projectList .list-item')).toHaveClass(/is-focused/);
      await expect(page.locator('#headerContext')).toContainText('AI Home');
      await page.keyboard.press('Enter');
      await expect(page.locator('#headerContext')).toContainText('KaraokeBattle');
      await expect(page.locator('[data-chat-count]')).toHaveText('29');
      await expect(page.locator('#projectList .list-item')).toHaveAttribute('aria-selected', 'true');

      await page.keyboard.press('Control+k');
      await expect(page.locator('#searchAllHint')).toContainText('40 из 2071');
      await page.locator('#searchAllInput').fill('Раскладка встреч');
      await expect(page.locator('#searchAllList .list-item')).toHaveCount(1);
      await page.keyboard.press('Enter');
      await expect(page.locator('#headerContext')).toContainText('Личное / Личный помощник: Раскладка встреч по проектам');
      await expect(page.locator('#composerInput')).toBeFocused();
      await expect(page.locator('[data-chat-count]')).toHaveText('484');
    });

    test('меню с акселераторами и контекстный статус выполняют одни команды', async ({ page }) => {
      await expect(page.locator('#statusBar')).toContainText('Enter Отправить');
      await expect(page.locator('#statusBar')).toContainText('Ctrl+K Поиск');
      await page.keyboard.press('F10');
      await expect(page.locator('.menu-popup')).toBeVisible();
      await expect(page.locator('.menu-popup')).toContainText('Ctrl+N');
      await expect(page.locator('.menu-popup')).toContainText('Alt+X');
      await page.locator('.menu-popup [data-command="new"]').click();
      await expect(page.locator('#headerContext')).toContainText('Новый чат');
      await expect(page.locator('#feedContent')).toContainText('Напишите первое сообщение');

      await page.locator('#projectList').focus();
      await expect(page.locator('#statusBar')).toContainText('Enter Открыть');
      await scenario(page, 'stream');
      await expect(page.locator('#statusBar')).toContainText('Enter В очередь');
      await page.locator('#composerInput').fill('Реплика после текущего хода');
      await page.locator('#composerInput').press('Enter');
      await expect(page.locator('#statusText')).toContainText('в очереди 3');
      await page.keyboard.press('Control+u');
      if (variant === 'b') await expect(page.locator('[data-page="1"]')).toBeVisible();
      else await expect(page.locator('[data-modal="queue"]')).toBeVisible();
      await expect(page.locator('[data-queue-items]')).toContainText('Реплика после текущего хода');
      await page.locator('[data-queue-restore="2"]').click();
      await expect(page.locator('#composerInput')).toHaveValue('Реплика после текущего хода');
      if (variant === 'b') await expect(page.locator('[data-tab-queue]')).toHaveText('(2)');
    });

    test('permission, пустое состояние, загрузка и ошибка остаются управляемыми', async ({ page }) => {
      await scenario(page, 'permission');
      await expect(page.locator('[data-modal="permission"]')).toBeVisible();
      await expect(page.locator('#denyButton')).toBeFocused();
      await page.keyboard.press('Enter');
      await expect(page.locator('[data-modal="permission"]')).toHaveCount(0);
      await expect(page.locator('#feedContent')).toContainText('Команда не запускалась');
      await scenario(page, 'permission');
      await page.keyboard.press('y');
      await expect(page.locator('#feedContent')).toContainText('Разрешено один раз');
      await expect(page.locator('#feedContent')).toContainText('постоянное правило не создано');

      await scenario(page, 'empty');
      await expect(page.locator('[data-action="focus-composer"]')).toBeVisible();
      await scenario(page, 'loading');
      await expect(page.locator('#feedContent')).toContainText('Читаю снимок разговора');
      await scenario(page, 'error');
      await expect(page.locator('#feedContent')).toContainText('Соединение потеряно');
      await page.locator('[data-command="repeat"]').click();
      await expect(page.locator('#scenarioSelect')).toHaveValue('stream');
      await expect(page.locator('#feedContent')).toContainText('Сейчас пересобираю статус-строку');
    });

    test('специфика варианта: SplitView, TabView или Desktop работают мышью и клавишами', async ({ page }) => {
      if (variant === 'a' || variant === 'b') {
        const splitter = page.locator('.splitter');
        const initial = await page.locator('body').evaluate(node => node.style.getPropertyValue('--nav-w'));
        await splitter.focus();
        await page.keyboard.press('ArrowRight');
        expect(await page.locator('body').evaluate(node => node.style.getPropertyValue('--nav-w'))).not.toBe(initial);
        const beforeDrag = await page.locator('body').evaluate(node => node.style.getPropertyValue('--nav-w'));
        const box = await splitter.boundingBox();
        await page.mouse.move(box!.x + box!.width / 2, box!.y + 100);
        await page.mouse.down();
        await page.mouse.move(box!.x + box!.width / 2 + 40, box!.y + 100, { steps: 4 });
        await page.mouse.up();
        expect(await page.locator('body').evaluate(node => node.style.getPropertyValue('--nav-w'))).not.toBe(beforeDrag);
      }
      if (variant === 'b') {
        await page.locator('#composerInput').fill('Черновик не должен потеряться');
        await page.locator('[data-tab="1"]').click();
        await expect(page.locator('[data-page="1"]')).toBeVisible();
        await page.locator('.tab-strip').focus();
        await page.keyboard.press('ArrowRight');
        await expect(page.locator('[data-page="2"]')).toBeVisible();
        await page.locator('[data-tab="0"]').click();
        await expect(page.locator('#composerInput')).toHaveValue('Черновик не должен потеряться');
      }
      if (variant === 'c') {
        const before = await page.locator('#chatWindow').evaluate(node => node.style.getPropertyValue('--x'));
        const title = await page.locator('#chatWindow .window-title').boundingBox();
        await page.mouse.move(title!.x + 30, title!.y + 10);
        await page.mouse.down();
        await page.mouse.move(title!.x + 80, title!.y + 50, { steps: 5 });
        await page.mouse.up();
        expect(await page.locator('#chatWindow').evaluate(node => node.style.getPropertyValue('--x'))).not.toBe(before);
        await page.keyboard.press('F5');
        await expect(page.locator('#chatWindow')).toHaveClass(/is-zoomed/);
        await page.keyboard.press('F5');
        await expect(page.locator('#chatWindow')).not.toHaveClass(/is-zoomed/);
        await page.keyboard.press('Alt+1');
        await expect(page.locator('#navWindow')).toHaveClass(/is-active/);
        await page.keyboard.press('Alt+2');
        await expect(page.locator('#chatWindow')).toHaveClass(/is-active/);
        await page.keyboard.press('Control+F5');
        expect(await page.locator('#navWindow').evaluate(node => node.style.getPropertyValue('--x'))).toBe('0');
        await page.keyboard.press('Control+F6');
        expect(await page.locator('#navWindow').evaluate(node => node.style.getPropertyValue('--x'))).toBe('2');
      }
    });

    test('120×40, 80×24, 50×24 точные; узкая навигация не теряется', async ({ page }, testInfo) => {
      for (const size of ['120', '80', '50'] as const) {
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
        expect(geometry.columns, `${size}: колонки`).toBeCloseTo(Number(size), 0);
        expect(geometry.rows, `${size}: строки`).toBe(size === '120' ? 40 : 24);
        await expect(page.locator('[data-size-label]')).toHaveText(`${size}×${size === '120' ? '40' : '24'}`);
        await assertNoOverflow(page);
        await page.screenshot({ path: testInfo.outputPath(`ide-jv-${variant}-${size}.png`) });
        for (const palette of ['classic', 'warm', 'contrast']) {
          await page.locator('#paletteSelect').selectOption(palette);
          await assertNoOverflow(page);
          await expect(page.locator('#paletteSelect')).toHaveValue(palette);
        }
        await page.locator('#paletteSelect').selectOption('classic');
        if (size === '50') {
          if (variant === 'c') {
            await expect(page.locator('.desktop-c .jv-window:visible')).toHaveCount(1);
            await page.keyboard.press('Alt+1');
            await expect(page.locator('#navWindow')).toBeVisible();
            await page.keyboard.press('Alt+2');
            await expect(page.locator('#chatWindow')).toBeVisible();
          } else {
            await expect(page.locator('#navPanel')).toBeHidden();
            await page.keyboard.press('Alt+1');
            await expect(page.locator('[data-modal="navigator"]')).toBeVisible();
            await expect(page.locator('#navPanel')).toBeVisible();
            await page.keyboard.press('Escape');
            await expect(page.locator('[data-modal="navigator"]')).toHaveCount(0);
          }
        }
      }
      await page.setViewportSize({ width: 360, height: 900 });
      await assertNoOverflow(page);
    });

    test('обе темы берут токены theme.css и держат текстовый контраст', async ({ page }) => {
      const pairs = [['c-plan-text', 'c-plan-light'], ['c-text-primary', 'c-plan-light'], ['c-text-heading', 'c-info-bg'], ['c-on-warning', 'c-warning']];
      // Статусные тексты CLI-темы (CLI-W2-4) — фактические пары карты theme.ts:
      // красный/зелёный светлой темы взяты из той же семантической пары «минус/плюс»
      // (--c-diff-*-text), что даёт ≥5,2 на карточном фоне; янтарный светлой темы —
      // зафиксированное исключение (самое тёмное янтарное значение палитры, AA).
      const statusPairs: Record<'light' | 'dark', Array<[string, string, number]>> = {
        light: [['c-diff-rem-text', 'c-bg-card', 5.2], ['c-diff-add-text', 'c-bg-card', 5.2], ['c-plan-text', 'c-bg-card', 5.2], ['c-warning-text', 'c-bg-card', 4.5]],
        dark: [['c-danger-text', 'c-bg-card', 5.2], ['c-success-text', 'c-bg-card', 5.2], ['c-warning-text', 'c-bg-card', 5.2], ['c-plan-text', 'c-bg-card', 5.2]],
      };
      for (const theme of ['dark', 'light'] as const) {
        if (await page.locator('html').getAttribute('data-theme') !== theme) await page.locator('#themeButton').click();
        await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
        const expected = themeTokens(theme);
        for (const [foreground, background] of pairs) {
          expect(contrast(expected.get(foreground)!, expected.get(background)!), `${variant}/${theme}: ${foreground} на ${background}`).toBeGreaterThanOrEqual(5.2);
        }
        for (const [foreground, background, min] of statusPairs[theme]) {
          expect(contrast(expected.get(foreground)!, expected.get(background)!), `${variant}/${theme}: статусный текст`).toBeGreaterThanOrEqual(min);
        }
        const expectedMenu = ['c-plan-light', 'c-plan-text'];
        const actualMenu = await page.locator('#menuBar').evaluate(node => ({ background: getComputedStyle(node).backgroundColor, foreground: getComputedStyle(node).color, token: getComputedStyle(document.documentElement).getPropertyValue('--c-nav-ink'), theme: document.documentElement.dataset.theme }));
        const rgb = (hex: string) => `rgb(${[1, 3, 5].map(offset => Number.parseInt(hex.slice(offset, offset + 2), 16)).join(', ')})`;
        expect(actualMenu.background, JSON.stringify(actualMenu)).toBe(rgb(expected.get(expectedMenu[0])!));
        expect(actualMenu.foreground).toBe(rgb(expected.get(expectedMenu[1])!));
      }
      const cells = await page.locator('#terminal, #terminal *').evaluateAll(elements => elements.map(element => {
        const style = getComputedStyle(element);
        return { fontSize: style.fontSize, borderWidth: style.borderTopWidth, radius: style.borderTopLeftRadius };
      }));
      for (const cell of cells) {
        expect(cell.fontSize, 'единый кегль terminal cells').toBe('14px');
        expect(cell.borderWidth, 'рамки рисуются символами').toBe('0px');
        expect(cell.radius, 'без CSS-скруглений').toBe('0px');
      }
    });
  });
}

test.describe('JSVision B — схемы и состояния контролов', () => {
  let errors: string[];
  test.beforeEach(async ({ page }) => {
    errors = [];
    page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
    page.on('pageerror', error => errors.push(error.message));
    await page.setViewportSize({ width: 1400, height: 1050 });
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.goto(pathToFileURL(path.join(repoRoot, 'docs/mockups/cli-tui-proto/ide-jv-b.html')).href);
    await expect(page.locator('#projectList .list-item').first()).toBeVisible();
  });
  test.afterEach(() => expect(errors, 'ошибки JavaScript').toEqual([]));

  test('3 схемы × 2 темы: реальные цвета и контраст выбора и кнопок', async ({ page }, testInfo) => {
    const schemes = {
      classic: { selected: ['c-on-accent', 'c-plan'], normal: ['c-text-heading', 'c-bg-selected'], main: ['c-on-accent', 'c-plan'] },
      warm: { selected: ['c-on-warning', 'c-accent'], normal: ['c-text-heading', 'c-bg-selected'], main: ['c-on-warning', 'c-accent'] },
      contrast: { selected: ['c-on-nav-ink', 'c-nav-ink'], normal: ['c-on-nav-ink', 'c-nav-ink'], main: ['c-on-accent', 'c-plan'] },
    } as const;
    const rgb = (hex: string) => `rgb(${[1, 3, 5].map(offset => Number.parseInt(hex.slice(offset, offset + 2), 16)).join(', ')})`;
    const evidence: object[] = [];
    for (const [palette, roles] of Object.entries(schemes)) {
      await page.locator('#paletteSelect').selectOption(palette);
      for (const theme of ['dark', 'light'] as const) {
        if (await page.locator('html').getAttribute('data-theme') !== theme) await page.locator('#themeButton').click();
        const expected = themeTokens(theme);
        await page.locator('#composerInput').fill('Тестовый черновик');
        await page.locator('#composerInput').focus();
        const selected = await page.locator('#projectList .is-selected').evaluate(node => ({ fg: getComputedStyle(node).color, bg: getComputedStyle(node).backgroundColor }));
        const normal = await page.locator('#interruptButton').evaluate(node => ({ fg: getComputedStyle(node).color, bg: getComputedStyle(node).backgroundColor, disabled: (node as HTMLButtonElement).disabled }));
        const main = await page.locator('#sendButton').evaluate(node => ({ fg: getComputedStyle(node).color, bg: getComputedStyle(node).backgroundColor }));
        expect(selected.fg).toBe(rgb(expected.get(roles.selected[0])!));
        expect(selected.bg).toBe(rgb(expected.get(roles.selected[1])!));
        expect(normal.disabled).toBe(true);
        expect(main.fg).toBe(rgb(expected.get(roles.main[0])!));
        expect(main.bg).toBe(rgb(expected.get(roles.main[1])!));
        await page.locator('#sendButton').focus();
        const focused = await page.locator('#sendButton').evaluate(node => ({ fg: getComputedStyle(node).color, bg: getComputedStyle(node).backgroundColor }));
        expect(focused.fg).toBe(rgb(expected.get('c-on-warning')!));
        expect(focused.bg).toBe(rgb(expected.get('c-warning')!));
        const ratios = {
          selected: contrast(expected.get(roles.selected[0])!, expected.get(roles.selected[1])!),
          normal: contrast(expected.get(roles.normal[0])!, expected.get(roles.normal[1])!),
          main: contrast(expected.get(roles.main[0])!, expected.get(roles.main[1])!),
          focus: contrast(expected.get('c-on-warning')!, expected.get('c-warning')!),
        };
        // Порог CLI-W2-4: 5,2:1 для каждой используемой текстовой пары обеих тем.
        for (const [role, ratio] of Object.entries(ratios)) expect(ratio, `${palette}/${theme}/${role}`).toBeGreaterThanOrEqual(5.2);
        evidence.push({ palette, theme, ...ratios });
        await page.screenshot({ path: testInfo.outputPath(`ide-jv-b-${palette}-${theme}.png`) });
      }
    }
    await testInfo.attach('contrast-evidence.json', { body: JSON.stringify(evidence, null, 2), contentType: 'application/json' });
  });

  test('обычная кнопка, hover, focus, active, disabled и списки визуально различимы', async ({ page }) => {
    await scenario(page, 'stream');
    const button = page.locator('#interruptButton');
    await expect(button).toBeEnabled();
    const read = () => button.evaluate(node => ({ bg: getComputedStyle(node).backgroundColor, fg: getComputedStyle(node).color, outline: getComputedStyle(node).outlineWidth }));
    await page.locator('#composerInput').focus();
    const normal = await read();
    await button.hover();
    const hover = await read();
    const box = await button.boundingBox();
    await page.mouse.move(box!.x + box!.width / 2, box!.y + box!.height / 2);
    await page.mouse.down();
    const active = await read();
    await page.mouse.up();
    await expect(button).toBeDisabled();
    const disabled = await read();
    await scenario(page, 'stream');
    await button.focus();
    const focused = await read();
    expect(new Set([normal.bg, hover.bg, active.bg, disabled.bg, focused.bg]).size, `пять состояний кнопки: ${JSON.stringify({ normal, hover, active, disabled, focused })}`).toBe(5);
    expect(focused.outline).not.toBe(normal.outline);

    const selected = await page.locator('#projectList .is-selected').evaluate(node => getComputedStyle(node).backgroundColor);
    const hoveredRow = page.locator('#projectList .list-item').nth(1);
    await hoveredRow.hover();
    const hovered = await hoveredRow.evaluate(node => getComputedStyle(node).backgroundColor);
    const focusedRow = await page.locator('#projectList .is-focused').evaluate(node => getComputedStyle(node).backgroundColor);
    expect(new Set([selected, hovered, focusedRow]).size, 'выбор, hover и фокус строки различны').toBe(3);
    await expect(page.locator('#projectList .is-focused .item-glyph')).toHaveText('>');
    await expect(page.locator('#projectList .is-selected .item-glyph')).toHaveText('●');

    await page.locator('#filterInput').focus();
    const input = await page.locator('#filterInput').evaluate(node => ({ outline: getComputedStyle(node).outlineWidth, shadow: getComputedStyle(node).boxShadow }));
    expect(input.outline).toBe('2px');
    expect(input.shadow).not.toBe('none');
    const thumb = page.locator('[data-scroll="projects"] .scroll-thumb');
    await expect(thumb).toBeVisible();
    await expect(thumb).toBeEnabled();
    expect(await thumb.evaluate(node => getComputedStyle(node).backgroundColor)).not.toBe(await page.locator('[data-scroll="projects"] .scroll-track').evaluate(node => getComputedStyle(node).backgroundColor));

    await page.keyboard.press('F10');
    await expect(page.locator('.menu-popup')).toBeVisible();
    const accelerator = page.locator('.menu-popup .accelerator').first();
    expect(await accelerator.evaluate(node => getComputedStyle(node).textDecorationLine)).toContain('underline');
    await expect(page.locator('.menu-popup [data-command="new"]')).toHaveClass(/is-focused/);
  });
});

// Архивные A и C не дорабатываются, но обязаны открываться одним файлом без ошибок.
for (const variant of ['a', 'c'] as const) {
  test(`JSVision ${variant.toUpperCase()}: архивный черновик открывается автономно`, async ({ page }) => {
    const errors: string[] = [];
    const requests: string[] = [];
    page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
    page.on('pageerror', error => errors.push(error.message));
    page.on('request', request => { if (/^https?:\/\//.test(request.url())) requests.push(request.url()); });
    await page.goto(pathToFileURL(path.join(repoRoot, `docs/mockups/cli-tui-proto/ide-jv-${variant}.html`)).href);
    await expect(page.locator('#projectList .list-item').first()).toBeVisible();
    await expect(page.locator('#menuBar [data-menu]')).toHaveCount(3);
    await expect(page.locator('#statusBar')).toContainText('Ctrl+K');
    await page.keyboard.press('F10');
    await expect(page.locator('.menu-popup')).toBeVisible();
    await page.keyboard.press('Escape');
    expect(errors, 'ошибки JavaScript').toEqual([]);
    expect(requests, 'без сети').toEqual([]);
  });
}

test('JSVision: в исходниках вариантов нет сырого hex и внешних ресурсов', () => {
  for (const file of ['ide-jv-a.html', 'ide-jv-b.html', 'ide-jv-c.html', 'ide-jv.css', 'ide-jv-data.js', 'ide-jv-core.js']) {
    const source = fs.readFileSync(path.join(repoRoot, 'docs/mockups/cli-tui-proto', file), 'utf8');
    expect(source.match(/#[\dA-Fa-f]{6}(?:[\dA-Fa-f]{2})?\b/), `${file}: цвет задаётся только токенами`).toBeNull();
    expect(source.match(/(?:src|href)=["']https?:\/\//), `${file}: внешний ресурс`).toBeNull();
  }
});
