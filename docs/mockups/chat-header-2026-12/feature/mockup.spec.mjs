import { expect, test } from '@playwright/test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const html = new URL('feature.html', import.meta.url);
const variants = ['v1', 'v2', 'v3'];
const wording = { running: 'идёт', waiting: 'ждёт тебя', paused: 'пауза', merged: 'смержена', closed: 'закрыта' };
const specimen = (page, variant) => page.locator(`[data-variant=${variant}]`);

async function open(page, width, theme, state, long = false) {
  await page.setViewportSize({ width, height: 1000 });
  await page.context().setOffline(true);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
  const url = `${pathToFileURL(fileURLToPath(html))}?s=${state}&theme=${theme}&w=${width}&long=${long ? 1 : 0}`;
  await page.goto(url);
  await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  return errors;
}

async function assertGeometry(page, width) {
  const result = await page.evaluate(() => {
    const rect = e => e.getBoundingClientRect();
    const frames = document.querySelector('[data-testid=frames]');
    const base = frames.querySelector('[data-variant=base] [data-testid=chat-header]');
    const relative = (nested, container) => Math.round(rect(nested).left - rect(container).left);
    const failures = [];
    for (const frame of frames.querySelectorAll('[data-variant]:not([data-variant=before])')) {
      const header = frame.querySelector('[data-testid=chat-header]');
      const name = frame.dataset.variant;
      const outer = rect(header);
      if (outer.height !== rect(base).height) failures.push(`${name}: другая высота шапки`);
      for (const row of header.querySelectorAll('[data-test-row]')) {
        if (row.scrollWidth > row.clientWidth + 1 || getComputedStyle(row).flexWrap !== 'nowrap') failures.push(`${name}: перенос или переполнение`);
      }
      const technical = header.querySelector('[data-testid=technical]');
      const original = base.querySelector('[data-testid=technical]');
      if (technical.innerHTML !== original.innerHTML || relative(technical, header) !== relative(original, base)) failures.push(`${name}: сдвиг правого кластера`);
      const targets = [...header.querySelectorAll('a[href], button')];
      for (const [index, target] of targets.entries()) {
        const box = rect(target);
        if (box.width < 40 || box.height < 40 || !target.getAttribute('aria-label')) failures.push(`${name}: малая или неназванная цель`);
        if (box.left < outer.left || box.right > outer.right || box.top < outer.top || box.bottom > outer.bottom) failures.push(`${name}: цель вышла за шапку`);
        if (targets.slice(index + 1).map(rect).some(other => box.left < other.right && box.right > other.left && box.top < other.bottom && box.bottom > other.top)) failures.push(`${name}: цели перекрылись`);
      }
      const title = header.querySelector('[data-testid=chat-title]');
      if (title.firstElementChild.scrollWidth > title.firstElementChild.clientWidth) failures.push(`${name}: обрезалось имя чата`);
      const link = header.querySelector('[data-testid=feature-link]');
      if (link) {
        const bottom = header.querySelector('.ordinary-meta');
        const text = link.querySelector('[data-testid=state]');
        const state = rect(text);
        const linkBox = rect(link);
        if (state.width <= 0 || state.right > linkBox.right + 1) failures.push(`${name}: не видна подпись состояния`);
        const middle = box => (box.top + box.bottom) / 2;
        if ((name === 'v2' && middle(state) >= middle(rect(bottom))) || (name !== 'v2' && middle(state) <= middle(rect(title)))) failures.push(`${name}: неверная строка`);
        if (matchMedia('(max-width: 600px)').matches && linkBox.left < rect(title).right) failures.push(`${name}: цель фичи зашла на заголовок`);
      }
    }
    return { failures, height: rect(base).height, width: rect(frames).width, overflow: document.documentElement.scrollWidth > innerWidth };
  });
  expect(result.failures).toEqual([]);
  expect(result.width).toBe(width);
  expect(result.height).toBe(width === 390 ? 56 : 76);
  expect(result.overflow).toBe(false);
}

for (const width of [1280, 390]) for (const theme of ['light', 'dark']) {
  for (const [state, long] of [...Object.keys(wording).map(state => [state, false]), ['waiting', true]]) {
    const suffix = long ? 'long' : state;
    test(`Кадр ${suffix}, ${width}, ${theme}`, async ({ page }) => {
      const errors = await open(page, width, theme, state, long);
      await assertGeometry(page, width);
      for (const id of variants) {
        const frame = specimen(page, id);
        await expect(frame.getByTestId('state')).toHaveText(id === 'v1' && state === 'running' ? '6/44' : wording[state]);
        await expect(frame.getByTestId('alarm')).toHaveCount(width === 1280 && state === 'waiting' ? 1 : 0);
        const hasEdge = id === 'v3' && !['merged', 'closed'].includes(state);
        const edge = frame.getByTestId('edge');
        await expect(edge).toHaveCount(hasEdge ? 1 : 0);
        if (hasEdge) expect((await edge.boundingBox()).height).toBe(2);
        const name = frame.getByTestId('feature-name');
        if (id === 'v3') await expect(name).toHaveCount(0);
        else if (long) expect(await name.evaluate(e => e.clientWidth > 0 && e.scrollWidth > e.clientWidth && getComputedStyle(e).textOverflow === 'ellipsis')).toBe(true);
      }
      expect(errors).toEqual([]);
      await page.getByTestId('frames').screenshot({ path: fileURLToPath(new URL(`frames/${suffix}-${width}-${theme}.png`, import.meta.url)) });
    });
  }
}

for (const width of [1280, 390]) test(`Переход, тревога и переключатель, ${width}`, async ({ page }) => {
  const errors = await open(page, width, 'light', 'waiting');
  await page.getByLabel('Тема').selectOption('dark');
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await page.getByRole('button', { name: 'Длинное название' }).click();
  await page.getByRole('button', { name: 'Несколько фич' }).click();
  await assertGeometry(page, width);
  for (const id of variants) {
    const frame = specimen(page, id);
    const link = frame.getByTestId('feature-link');
    const next = frame.getByTestId('feature-next');
    await next.click();
    await expect(page).not.toHaveURL(/#feature/);
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(link).toHaveAccessibleName(/Квоты, пауза/);
    await link.press('Enter');
    await expect(page).toHaveURL(/#feature\/quotas\/paused$/);
    await expect(page.getByRole('heading', { name: 'Квоты', level: 1 })).toBeFocused();
    await page.goBack();
    await expect(link).toBeFocused();
    await next.press('Space');
    await expect(link).toHaveAccessibleName(/видимость технических значков.*ждёт тебя/);
    if (width === 1280) {
      await frame.getByTestId('alarm').click();
      await expect(page).not.toHaveURL(/#feature/);
      await expect(frame.getByRole('textbox', { name: 'Ответ в чате' })).toBeFocused();
    }
    await link.click();
    await expect(page).toHaveURL(/#feature\/header-long\/waiting$/);
    await expect(page.getByRole('dialog')).toHaveCount(0);
    const featurePage = page.getByTestId('feature-page');
    await expect(featurePage.getByRole('heading', { level: 1 })).toHaveText(/представление связанных фич перед выпуском/);
    await featurePage.getByTestId('page-alarm').click();
    await expect(featurePage.getByRole('status')).toHaveText(/откроет чат/);
    await page.getByRole('button', { name: 'Назад к сравнению' }).click();
    await expect(link).toBeFocused();
  }
  expect(errors).toEqual([]);
});

test('Замер ловит лишние 2 px: временная мутация в браузере', async ({ page }) => {
  await open(page, 390, 'dark', 'waiting');
  const edge = specimen(page, 'v3').getByTestId('edge');
  await edge.evaluate(e => e.style.position = 'static');
  await expect(assertGeometry(page, 390)).rejects.toThrow(/другая высота шапки/);
  await edge.evaluate(e => e.style.removeProperty('position'));
  await assertGeometry(page, 390);
});
