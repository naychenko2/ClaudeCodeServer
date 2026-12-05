import { test, expect } from '@playwright/test';
import { mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { cases, comparisons, featureStates, alerts } from './scenarios.mjs';

const directory = new URL('./frames/', import.meta.url);
await mkdir(directory, { recursive: true });
const path = name => fileURLToPath(new URL(`${name}.png`, directory));
const frames = page => page.getByTestId('frames');
const variant = (page, id = 'c') => page.locator(`[data-variant="${id}"]`);
const open = async (page, width, params) => {
  await page.setViewportSize({ width, height: 844 });
  const url = new URL('./chat-header.html', import.meta.url);
  url.search = new URLSearchParams({ ...params, w: String(width) });
  await page.goto(url.href);
  await expect(frames(page)).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
};

let faults;
test.beforeEach(async ({ page, context }) => {
  faults = [];
  page.on('pageerror', error => faults.push(error.message));
  page.on('console', log => { if (log.type() === 'error') faults.push(log.text()); });
  page.on('request', request => { if (/^https?:/.test(request.url())) faults.push(request.url()); });
  await context.setOffline(true);
});
test.afterEach(() => expect(faults).toEqual([]));

async function geometry(page, width) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
  for (const header of await page.getByTestId('chat-header').all()) {
    const issues = await header.evaluate((root, min) => {
      const result = [], box = root.getBoundingClientRect();
      const tolerance = 1;
      for (const row of root.querySelectorAll('.toolbar, .meta, .feature-line, .alarm-line')) {
        const rect = row.getBoundingClientRect();
        if (row.scrollWidth > row.clientWidth + tolerance || rect.left < box.left - tolerance || rect.right > box.right + tolerance) {
          result.push(`Переполнение строки ${row.className}: ${row.scrollWidth}/${row.clientWidth}`);
        }
      }
      for (const button of root.querySelectorAll('button')) {
        const rect = button.getBoundingClientRect();
        if (rect.width < min || rect.height < min) result.push(`Размер цели «${button.ariaLabel || button.textContent}»: ${rect.width}×${rect.height}`);
        if (!button.textContent.trim() && !button.ariaLabel) result.push('Иконка без имени');
      }
      for (const label of root.querySelectorAll('.chat-title, .feature-note, .alarm-label, .turn')) {
        if (getComputedStyle(label).whiteSpace !== 'nowrap') result.push(`Перенос: ${label.textContent}`);
      }
      return result;
    }, width === 390 ? 40 : 0);
    expect(issues).toEqual([]);
  }
}

for (const width of [1280, 390]) for (const theme of ['light', 'dark']) {
  test(`Матрица и варианты: ${width}, ${theme}`, async ({ page }) => {
    for (const scene of cases) {
      await test.step(scene.label, async () => {
        await open(page, width, { scene: scene.id, theme });
        await expect(frames(page).locator('.frame-index')).toContainText(scene.label);
        await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
        await geometry(page, width);
        const header = variant(page);
        if (scene.feature) {
          const state = featureStates[scene.feature];
          await expect(header.getByTestId('feature-tag')).toHaveText(state.word);
          await expect(header.getByTestId('ordinary-meta')).toHaveCount(0);
          await expect(header.getByTestId('feature-edge')).toHaveCount(state.progress == null ? 0 : 1);
          if (state.progress != null) expect(await header.getByTestId('feature-edge').evaluate(el => ({ height: el.offsetHeight, afterContext: el.previousElementSibling?.getAttribute('data-testid') }))).toEqual({ height: 2, afterContext: 'context-line' });
          if (state.action) await expect(header.getByRole('button', { name: state.action, exact: true })).toHaveCount(width === 390 ? 0 : 1);
        }
        if (scene.speaker) await expect(header.getByTestId('ordinary-meta')).toContainText(`${scene.speaker} говорит`);
        if (scene.origin) await expect(header.getByTestId('ordinary-meta')).toContainText(scene.origin);
        if (scene.alert) await expect(header.getByTestId('visible-alert')).toContainText(alerts[scene.alert].label);
        if (scene.id === 'turn-running') await expect(header.getByTestId('turn-signal')).toHaveText(width === 390 ? 'идёт' : 'идёт · 47 с · 3 действия');
        if (scene.id === 'long-title') expect(await header.locator('.chat-title').evaluate(el => el.scrollWidth > el.clientWidth)).toBe(true);
        await frames(page).screenshot({ path: path(`${scene.id}-${width}-${theme}`) });
      });
    }
    for (const comparison of comparisons) {
      await open(page, width, { compare: comparison.id, theme });
      await geometry(page, width);
      await expect(variant(page, 'a').getByRole('button', { name: 'Технические детали' })).toBeVisible();
      for (const id of ['a', 'b', 'c']) {
        const header = variant(page, id);
        const alarm = header.getByTestId('visible-alert');
        if (comparison.id === 'calm') await expect(alarm).toHaveCount(0);
        else await expect(alarm).toHaveText(alerts[comparison.id].label);
        if (id !== 'a') await expect(header.getByRole('button', { name: 'Технические детали' })).toHaveCount(0);
      }
      await frames(page).screenshot({ path: path(`compare-${comparison.id}-${width}-${theme}`) });
    }
  });
}

async function openFromKeyboard(page, button) {
  // После клика браузер может остаться в режиме мыши, даже при программном фокусе.
  await page.keyboard.press('Tab');
  await button.focus();
  expect(await button.evaluate(el => el.matches(':focus-visible') && getComputedStyle(el).boxShadow !== 'none')).toBe(true);
  await page.keyboard.press('Enter');
}
async function targets(dialog) {
  for (const control of await dialog.getByRole('button').all()) {
    const box = await control.boundingBox();
    expect(box.width).toBeGreaterThanOrEqual(40);
    expect(box.height).toBeGreaterThanOrEqual(40);
  }
}

test('Телефон: шторки, счёт хода, детали, фокус', async ({ page }) => {
  await open(page, 390, { scene: 'turn-running', theme: 'dark' });
  const title = variant(page).getByRole('button', { name: /^Чаты:/ });
  await openFromKeyboard(page, title);
  const sheet = page.getByRole('dialog', { name: 'Чаты', exact: true });
  await expect(sheet.getByTestId('turn-details')).toContainText('47 с · 3 действия');
  await targets(sheet);
  await page.screenshot({ path: path('sheet-turn-390-dark') });
  await page.keyboard.press('Escape');
  await expect(sheet).toHaveCount(0);
  await expect(title).toBeFocused();

  await open(page, 390, { scene: 'feature-waiting', theme: 'light' });
  const link = variant(page).getByRole('button', { name: /^К фиче:/ });
  await openFromKeyboard(page, link);
  const feature = page.getByTestId('feature-page');
  await expect(feature.getByRole('button', { name: 'Ответить', exact: true })).toBeVisible();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await page.screenshot({ path: path('feature-page-390-light') });
  await feature.getByRole('button', { name: 'Назад к чату' }).click();
  await expect(link).toBeFocused();

  await open(page, 390, { compare: 'quota', theme: 'dark' });
  const menu = variant(page, 'b').getByRole('button', { name: 'Ещё действия' });
  await menu.click();
  await expect(menu).toHaveAttribute('aria-expanded', 'true');
  await page.getByRole('button', { name: 'Технические детали', exact: true }).last().click();
  const tech = page.getByRole('dialog', { name: 'Технические детали' });
  for (const text of ['Кэш контекста', 'Квоты', 'Расход у поставщика', 'Локальная модель', 'Цикл работы', 'сброс в 18:00']) await expect(tech).toContainText(text);
  await targets(tech);
  await page.screenshot({ path: path('sheet-tech-390-dark') });
  await page.keyboard.press('Escape');
  await expect(menu).toBeFocused();

  await open(page, 390, { scene: 'team-8', theme: 'dark' });
  await variant(page).getByRole('button', { name: 'Участники группы: 8' }).click();
  const roster = page.getByRole('dialog', { name: 'Участники чата' });
  await expect(roster.getByRole('listitem')).toHaveCount(8);
  await expect(roster.getByRole('listitem').last()).toContainText('Полинаговорит');
});

test('Планшет: действие фичи и полные подробности хода', async ({ page }) => {
  for (const theme of ['light', 'dark']) {
    await open(page, 800, { scene: 'feature-waiting', theme });
    await expect(variant(page).getByRole('button', { name: 'Ответить', exact: true })).toBeVisible();
    await frames(page).screenshot({ path: path(`feature-waiting-800-${theme}`) });
    await open(page, 800, { scene: 'turn-running', theme });
    await expect(variant(page).getByTestId('turn-signal')).toHaveText('идёт · 47 с · 3 действия');
    await expect(variant(page).getByTestId('ordinary-meta')).toContainText('Рабочая среда');
    await frames(page).screenshot({ path: path(`turn-running-800-${theme}`) });
  }
  await open(page, 1280, { compare: 'calm', theme: 'light' });
  await variant(page, 'a').getByRole('button', { name: 'Технические детали' }).click();
  await expect(page.getByText('Кэш контекста', { exact: true })).toBeVisible();
  await page.screenshot({ path: path('popover-tech-1280-light') });
});

test('Переключатели и чувствительность проверки к переполнению', async ({ page }) => {
  await open(page, 390, { scene: 'ordinary', theme: 'light' });
  await page.getByRole('combobox', { name: 'Состояние шапки' }).selectOption('feature-closed');
  await expect(variant(page).getByTestId('feature-tag')).toHaveText('закрыта');
  await page.getByRole('combobox', { name: 'Тема', exact: true }).selectOption('dark');
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  const toolbar = variant(page).locator('.toolbar');
  await toolbar.evaluate(el => el.style.width = '900px');
  await expect(geometry(page, 390)).rejects.toThrow();
  await toolbar.evaluate(el => el.style.removeProperty('width'));
  await geometry(page, 390);
});

async function composerGeometry(sample, width) {
  const composer = sample.getByTestId('composer');
  const geometry = await composer.evaluate((root, min) => {
    const bounds = root.getBoundingClientRect();
    const field = root.querySelector('[data-testid="composer-field"]').getBoundingClientRect();
    const context = root.querySelector('[data-testid="composer-context"]').getBoundingClientRect();
    const alert = root.querySelector('[data-testid="visible-alert"]')?.getBoundingClientRect();
    const issues = [];
    if (root.scrollWidth > root.clientWidth) issues.push('Переполнение композера');
    if (context.bottom > (alert?.top ?? field.top) || (alert && alert.bottom > field.top)) issues.push('Строки перекрывают друг друга');
    for (const control of root.querySelectorAll('button, textarea')) {
      const rect = control.getBoundingClientRect();
      if (rect.width < min || rect.height < min || rect.left < bounds.left || rect.right > bounds.right) issues.push(`Размер или положение «${control.ariaLabel}»: ${rect.width}×${rect.height}`);
    }
    return { issues, height: bounds.height, contextHeight: context.height, fieldHeight: field.height, alertHeight: alert?.height ?? 0 };
  }, width === 390 ? 40 : 0);
  expect(geometry.issues).toEqual([]);
  for (const control of [...await composer.getByRole('button').all(), ...await composer.getByRole('textbox').all()]) {
    await expect(control).toHaveAccessibleName(/\S/);
  }
  return geometry;
}

for (const width of [1280, 390]) for (const theme of ['light', 'dark']) {
  test(`Сравнение C и D: ${width}, ${theme}`, async ({ page }) => {
    const d = variant(page, 'd');
    const c = variant(page);
    const tech = d.getByRole('button', { name: 'Технические детали', exact: true });
    let restingHeight;
    for (const { id } of comparisons) {
      const alarm = alerts[id];
      await open(page, width, { 'compare-cd': id, theme });
      await geometry(page, width);
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
      await expect(d.getByTestId('chat-header')).not.toContainText(/Расход|Кэш|Квоты|Локальная модель|Цикл работы|Ошибка хода|Лимит исчерпан|Устройство офлайн/);
      await expect(d.getByRole('button', { name: /^К фиче: Новая шапка чата/ })).toBeVisible();
      await expect(d.getByTestId('feature-tag')).toHaveText('идёт');
      expect(await d.getByTestId('feature-edge').evaluate(el => [el.offsetHeight, el.previousElementSibling?.tagName])).toEqual([2, 'HEADER']);
      await expect(d.getByTestId('composer-context').getByRole('button')).toHaveCount(5);
      for (const label of ['Где', 'С чем', 'Чем', 'Плюс']) await expect(d.getByTestId('composer-context').getByRole('button', { name: new RegExp(`^${label}:`) })).toBeVisible();
      await expect(d.getByTestId('composer-context').getByRole('button', { name: 'Технические детали' })).toBeVisible();
      for (const sample of [c, d]) await expect(sample.locator('.readings')).toHaveCount(0);
      const baseline = await composerGeometry(c, width);
      const current = await composerGeometry(d, width);
      expect(current.contextHeight).toBe(baseline.contextHeight);
      expect(current.fieldHeight).toBe(baseline.fieldHeight);
      if (alarm) {
        await expect(c.getByTestId('chat-header').getByRole('button', { name: alarm.label })).toBeVisible();
        await expect(d.getByTestId('composer').getByTestId('visible-alert')).toContainText(alarm.reason);
        await expect(d.getByTestId('composer').getByRole('button', { name: alarm.action })).toBeVisible();
        expect(current.height - restingHeight).toBe(current.alertHeight + 4);
      } else {
        restingHeight = current.height;
        expect(current.height).toBe(baseline.height);
        await expect(frames(page).getByTestId('visible-alert')).toHaveCount(0);
        console.log(`Покой, ${width} / ${theme}: оба композера ${restingHeight} px`);
      }
      await frames(page).screenshot({ path: path(`compare-cd-${id}-${width}-${theme}`) });
      await openFromKeyboard(page, tech);
      const values = page.locator('.readings');
      const sharedReadings = await values.evaluate(el => el.textContent);
      for (const reading of ['Расход у поставщика', '0,08 $', '12 400', '62%', '31% за неделю', '28 токенов/с', 'Цикл работы']) await expect(values).toContainText(reading);
      await expect(values.locator('.quota-rings svg')).toHaveCount(2);
      if (id === 'quota') await expect(values).toContainText('100% за 5 ч');
      if (width === 390) await targets(page.getByRole('dialog', { name: 'Технические детали' }));
      if (id === (width === 390 ? 'calm' : 'quota')) await page.screenshot({ path: path(`cd-details-d-${width}-${theme}`) });
      await page.keyboard.press('Escape');
      await expect(tech).toBeFocused();
      await c.getByRole('button', { name: 'Ещё действия' }).click();
      await page.getByRole('button', { name: 'Технические детали', exact: true }).last().click();
      await expect(values).toHaveText(sharedReadings);
      await page.keyboard.press('Escape');
      if (alarm) {
        await c.getByTestId('visible-alert').getByRole('button', { name: alarm.label }).click();
        await expect(page.locator('.alert-detail').getByRole('button', { name: alarm.action })).toBeVisible();
        await page.keyboard.press('Escape');
        await d.getByRole('button', { name: alarm.action }).click();
        await expect(d.locator('.notice')).toContainText(alarm.action.toLowerCase());
      }
    }
    await open(page, width, { 'compare-cd': 'feature-links', theme });
    await geometry(page, width);
    await frames(page).screenshot({ path: path(`compare-cd-feature-links-${width}-${theme}`) });
    for (const sample of [c, d]) {
      const link = sample.getByRole('button', { name: /^К фиче: Новая шапка чата/ });
      const answer = sample.getByTestId('feature-line').getByRole('button', { name: 'Ответить', exact: true });
      await expect(answer).toHaveCount(width === 390 ? 0 : 1);
      await openFromKeyboard(page, link);
      await expect(page).toHaveURL(/#feature\/header\/waiting$/);
      const featurePage = page.getByTestId('feature-page');
      await expect(featurePage.getByRole('heading', { name: 'Новая шапка чата' })).toBeFocused();
      await expect(featurePage.getByRole('button', { name: 'Ответить' })).toBeVisible();
      if (width === 390) await targets(featurePage);
      await expect(page.getByRole('dialog')).toHaveCount(0);
      await featurePage.getByRole('button', { name: 'Назад к чату' }).click();
      await expect(link).toBeFocused();
      const selector = sample.getByRole('button', { name: 'Выбрать фичу (2)' });
      await openFromKeyboard(page, selector);
      const otherFeature = page.getByRole('button', { name: 'Квоты и расход', exact: true });
      await expect(otherFeature).toBeVisible();
      await otherFeature.click();
      await expect(featurePage).toHaveCount(0);
      await expect(selector).toBeFocused();
      await sample.getByRole('button', { name: /^К фиче: Квоты и расход/ }).click();
      await expect(page).toHaveURL(/#feature\/quotas\/running$/);
      await expect(featurePage.getByRole('heading', { name: 'Квоты и расход' })).toBeVisible();
      await featurePage.getByRole('button', { name: 'Назад к чату' }).click();
    }
    if (width === 390) {
      const icon = d.getByTestId('composer-context').getByRole('button', { name: 'Технические детали' });
      const oldStyle = await icon.getAttribute('style');
      await icon.evaluate(el => { el.style.height = '24px'; el.style.minHeight = '0'; });
      await expect(composerGeometry(d, width)).rejects.toThrow();
      await icon.evaluate((el, style) => el.setAttribute('style', style), oldStyle);
      await composerGeometry(d, width);
    }
  });
}
