import { expect, test } from '@playwright/test';

const html = new URL('v4.html', import.meta.url);
const states = { running: 'идёт', waiting: 'ждёт тебя', paused: 'на паузе', merged: 'смержена', closed: 'закрыта без мержа' };
const tones = { running: '--c-info', waiting: '--c-warning', paused: '--c-plan', merged: '--c-success', closed: '--c-text-muted' };
const card = (page, kind) => page.locator(`[data-kind=${kind}]`);
const link = (page, kind) => card(page, kind).getByRole('link');

async function open(page, width, theme, state, options = {}) {
  await page.setViewportSize({ width, height: 1050 });
  await page.context().setOffline(true);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
  const query = new URLSearchParams({ w: width, theme, s: state, ...options });
  await page.goto(`${html}?${query}`);
  await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  return errors;
}

async function assertGeometry(page, width) {
  const result = await page.evaluate(() => {
    const rect = e => e.getBoundingClientRect();
    const overflows = e => e.scrollWidth > e.clientWidth + 1;
    const headers = [...document.querySelectorAll('[data-testid=chat-header]')];
    const base = rect(headers[0]);
    const baseTech = headers[0].querySelector('[data-testid=technical]');
    const anchor = (element, outer) => {
      const { left, top, width } = rect(element);
      return [left - outer.left, top - outer.top, width].join(',');
    };
    const failures = [];
    for (const [i, header] of headers.entries()) {
      const outer = rect(header);
      const tech = header.querySelector('[data-testid=technical]');
      const bar = header.querySelector('[data-testid=edge]');
      const title = header.querySelector('[data-testid=chat-title]');
      const meta = header.querySelector('[data-testid=feature-meta]');
      if (outer.height !== base.height) failures.push('выросла высота шапки');
      if (overflows(header) || overflows(header.firstElementChild)) failures.push('переполнение шапки');
      if (tech.innerHTML !== baseTech.innerHTML || anchor(tech, outer) !== anchor(baseTech, base)) failures.push('изменился правый кластер');
      if (i > 0 && (!bar || rect(bar).height !== 2 || rect(bar).bottom !== outer.bottom || rect(bar).width !== outer.width)) failures.push('кромка не лежит в нижних двух пикселях');
      if (meta && innerWidth === 390) {
        const mid = element => (rect(element).top + rect(element).bottom) / 2;
        if (Math.abs(mid(meta) - mid(title)) > 1 || rect(title).right > rect(meta).left) failures.push('мета не на одной линии с заголовком');
      }
      const boxes = [...header.querySelectorAll('a, button')].map(rect);
      for (const [index, box] of boxes.entries()) {
        if (box.width < 40 || box.height < 40) failures.push('интерактивная цель меньше 40 × 40');
        if (box.left < outer.left || box.right > rect(tech).left || box.top < outer.top || box.bottom > outer.bottom) failures.push('цель вышла за свой участок');
        if (boxes.slice(index + 1).some(other => box.left < other.right && box.right > other.left && box.top < other.bottom && box.bottom > other.top)) failures.push('цели пересеклись');
      }
    }
    return { height: base.height, frame: rect(document.querySelector('[data-testid=frames]')).width, failures, overflow: overflows(document.documentElement) };
  });
  expect(result).toEqual({ height: width === 390 ? 56 : 76, frame: width, failures: [], overflow: false });
}

for (const width of [1280, 390]) for (const theme of ['light', 'dark']) {
  for (const [state, word] of Object.entries(states)) {
    test(`Шапки, кромка и переход: ${word}, ${width}, ${theme}`, async ({ page }) => {
      const errors = await open(page, width, theme, state);
      await assertGeometry(page, width);
      const key = card(page, 'key');
      const header = key.getByTestId('chat-header');
      const featureLink = header.getByRole('link');
      await expect(key.getByTestId('chat-title').getByRole('link')).toHaveCount(1);
      await expect(header.getByTestId('feature-meta')).toHaveCount(0);
      await expect(header.getByRole('img')).toHaveCount(0);
      await expect(header).not.toContainText(word);
      await expect(header).not.toContainText(/(?:6|44)\s*[\/из]+\s*44/);
      await expect(featureLink).toHaveText('Шапка чата');
      const accepted = state === 'merged' ? 44 : 6;
      await expect(featureLink).toHaveAccessibleName(`Шапка чата — открыть фичу. Состояние: ${word}. Принято ${accepted} из 44 шагов.`);
      const segment = header.getByTestId('feature-bar-accepted');
      await expect(segment).toHaveCSS('background-color', await page.evaluate(token => {
        const probe = document.createElement('span');
        probe.style.color = `var(${token})`;
        document.body.append(probe);
        const color = getComputedStyle(probe).color;
        probe.remove();
        return color;
      }, tones[state]));
      const part = (await segment.boundingBox()).width / (await header.getByTestId('edge').boundingBox()).width;
      expect(part).toBeCloseTo(accepted / 44, 2);
      await expect(card(page, 'step').getByTestId('chat-title')).toHaveText('Кира · Ш1 · Сверка');
      await expect(card(page, 'executor').getByTestId('chat-title')).toHaveText('Егор · Ш2 · План');
      for (const kind of ['step', 'executor']) await expect(card(page, kind).getByTestId('feature-meta').getByRole('link')).toHaveText('Шапка чата');
      await featureLink.press('Enter');
      await expect(page).toHaveURL(/#feature\/header$/);
      await expect(page.getByRole('heading', { name: 'Шапка чата', level: 1 })).toBeFocused();
      await expect(page.getByTestId('feature-page')).toContainText(`Состояние: ${word}`);
      await expect(page.getByTestId('feature-page')).toContainText(`Принято ${accepted} из 44 шагов.`);
      await expect(page.getByRole('dialog')).toHaveCount(0);
      await page.goBack();
      await expect(featureLink).toBeFocused();
      expect(errors).toEqual([]);
    });
  }

  test(`Длинное имя и несколько фич: ${width}, ${theme}`, async ({ page }, testInfo) => {
    const errors = await open(page, width, theme, 'waiting', { long: '1', many: '1' });
    await assertGeometry(page, width);
    const fullName = await link(page, 'key').textContent();
    expect(fullName).toContain('перед выпуском');
    for (const kind of ['key', 'step', 'executor']) {
      const featureLink = link(page, kind);
      await expect(featureLink).toHaveAccessibleName(`${fullName} — открыть фичу. Состояние: ждёт тебя. Принято 6 из 44 шагов.`);
      const name = featureLink.locator('.truncate');
      expect(await name.evaluate(e => e.clientWidth > 0 && e.scrollWidth > e.clientWidth && getComputedStyle(e).textOverflow === 'ellipsis')).toBe(true);
    }
    await page.getByTestId('frames').screenshot({ path: testInfo.outputPath('длинное-имя.png') });
    await expect(card(page, 'key').getByTestId('feature-next')).toHaveCount(0);
    for (const kind of ['step', 'executor']) {
      const next = card(page, kind).getByTestId('feature-next');
      await next.press('Space');
      await expect(page).not.toHaveURL(/#feature/);
      await expect(link(page, kind)).toHaveAccessibleName(/^Квоты .*на паузе/);
      await expect(link(page, 'key')).toHaveText(fullName);
      await assertGeometry(page, width);
      await link(page, kind).click();
      await expect(page).toHaveURL(/#feature\/quotas$/);
      await expect(page.getByRole('heading', { name: 'Квоты' })).toBeFocused();
      await expect(page.getByRole('dialog')).toHaveCount(0);
      await page.getByRole('button', { name: 'Назад к макету' }).click();
      await expect(link(page, kind)).toBeFocused();
      await next.click();
      await expect(link(page, kind)).toHaveText(fullName);
    }
    expect(errors).toEqual([]);
  });
}

test('Имя при запуске и при переименовании с обеих поверхностей', async ({ page }) => {
  await open(page, 390, 'light', 'running');
  for (const [button, name, notice] of [
    ['Запустить фичу', 'Новая шапка', 'Фича запущена'],
    ['Сохранить на странице фичи', 'Шапка и переходы', 'Имя изменено на странице фичи'],
    ['Переименовать фичу из чата', 'Шапка чатов', 'Переименование из чата подтверждено для всей фичи'],
  ]) {
    const oldName = await link(page, 'key').textContent();
    await page.getByRole('textbox', { name: 'Название фичи' }).fill(name);
    await expect(link(page, 'key')).toHaveText(oldName);
    await page.getByRole('button', { name: button }).click();
    await expect(page.getByRole('status')).toContainText(notice);
    await expect(card(page, 'key').getByTestId('chat-title')).toHaveText(name);
    await expect(card(page, 'step').getByTestId('chat-title')).toHaveText('Кира · Ш1 · Сверка');
    await expect(card(page, 'executor').getByTestId('chat-title')).toHaveText('Егор · Ш2 · План');
    await expect(link(page, 'step')).toHaveText(name);
    await link(page, 'executor').click();
    await expect(page.getByRole('heading', { name, level: 1 })).toBeFocused();
    await page.goBack();
    await expect(link(page, 'executor')).toBeFocused();
  }
});

test('Мутация: замер ловит кромку, добавившую шапке 2 пикселя', async ({ page }) => {
  await open(page, 390, 'dark', 'waiting');
  const edge = card(page, 'key').locator('.v4-edge');
  await edge.evaluate(e => { e.style.position = 'static'; });
  await expect(assertGeometry(page, 390)).rejects.toThrow(/выросла высота шапки/);
  await edge.evaluate(e => e.style.removeProperty('position'));
  await assertGeometry(page, 390);
});
