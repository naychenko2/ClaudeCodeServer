import { expect, test } from '@playwright/test';

const v5 = new URL('v5.html', import.meta.url);
const v4 = new URL('v4.html', import.meta.url);
const states = {
  running: ['идёт', '--c-info'], waiting: ['ждёт вас', '--c-warning'], paused: ['на паузе', '--c-plan'],
  merged: ['смержена', '--c-success'], closed: ['закрыта без мержа', '--c-text-muted'],
};
const kinds = {
  ordinary: 'Как устроены фоновые задачи', empty: 'Новый чат', default: 'Новый чат',
  'persona-project': 'Сверка перед выпуском', 'persona-global': 'Разобрать входящие', group: 'Согласование шапки',
  project: 'Сценарии панели поиска', key: 'Шапка чата', step: 'Ш1 · Сверка', executor: 'Ш2 · План',
  temporary: 'Черновик письма', archived: 'Итоги прошлой недели', 'device-online': 'Заметки на ноутбуке',
  'device-offline': 'Заметки на ноутбуке', 'long-title': /^Согласование очень длинного названия/,
};
const header = (page, kind) => page.locator(`[data-kind=${kind}]`).getByTestId('chat-header');
const title = (page, kind) => header(page, kind).getByTestId('chat-title');
const meta = (page, kind) => header(page, kind).getByTestId('chat-meta');
const withoutMeta = ['ordinary', 'empty', 'persona-global'];

async function open(page, width, theme, state, options = {}) {
  await page.setViewportSize({ width, height: 900 });
  await page.context().setOffline(true);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
  page.on('request', request => { if (/^https?:/i.test(request.url())) errors.push(`Сетевой запрос: ${request.url()}`); });
  await page.goto(`${v5}?${new URLSearchParams({ w: width, theme, s: state, ...options })}`);
  await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  return errors;
}

async function geometry(page, width) {
  const measured = await page.evaluate(() => {
    const failures = [];
    const rect = element => element.getBoundingClientRect();
    const overlap = (a, b) => a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
    const inside = (a, b) => a.left >= b.left && a.right <= b.right && a.top >= b.top && a.bottom <= b.bottom;
    const overflows = e => e.scrollWidth > e.clientWidth + 1;
    const headers = [...document.querySelectorAll('[data-testid=chat-header]')];
    for (const h of headers) {
      const kind = h.closest('[data-kind]').dataset.kind;
      const fail = message => failures.push(`${kind}: ${message}`);
      const outer = rect(h), tech = rect(h.querySelector('.technical'));
      const primary = h.querySelector('h3 .truncate'), meta = h.querySelector('.v5-meta');
      if (outer.height !== (innerWidth === 390 ? 56 : 76)) fail('изменилась высота');
      if (overflows(h) || overflows(h.firstElementChild) || (meta && overflows(meta))) fail('переполнение');
      if (getComputedStyle(primary).whiteSpace !== 'nowrap' || (meta && getComputedStyle(meta).whiteSpace !== 'nowrap')) fail('появился перенос');
      if (!inside(rect(primary), outer) || rect(primary).right > tech.left) fail('заголовок вышел за свою зону');
      if (meta && rect(primary).bottom > rect(meta).top) fail('заголовок зашёл на мету');
      if (!meta && Math.abs(rect(primary).top + rect(primary).height / 2 - (outer.top + outer.height / 2)) > 0.5) fail('заголовок не центрирован');
      const bar = h.querySelector('[data-testid=edge]');
      if (bar && (rect(bar).height !== 2 || rect(bar).bottom !== outer.bottom || rect(bar).width !== outer.width)) fail('кромка сместилась');
      const targets = [...h.querySelectorAll('a, button')];
      targets.forEach((target, i) => {
        const a = rect(target);
        if (!target.getAttribute('aria-label') || a.width < 40 || a.height < 40 || !inside(a, outer) || a.right > tech.left) fail('цель меньше 40 × 40, вне зоны или без имени');
        if (targets.slice(i + 1).some(other => overlap(a, rect(other)))) fail('цели пересекаются');
      });
      const avatar = h.querySelector('button.v5-avatar');
      if (avatar && rect(avatar).right > rect(primary).left) fail('аватар не слева');
      const name = meta?.querySelector('.v5-link-text');
      if (name && (rect(name).top < rect(meta).top || rect(name).bottom > rect(meta).bottom || rect(name).width < 12)) fail('имени ссылки не хватает места в мете');
    }
    return { failures, width: rect(document.querySelector('[data-testid=frames]')).width, overflow: overflows(document.documentElement) };
  });
  expect(measured).toEqual({ failures: [], width, overflow: false });
}

async function measureTitleColors(page) {
  return page.evaluate(() => {
    const canvas = document.createElement('canvas').getContext('2d');
    const channels = color => {
      canvas.clearRect(0, 0, 1, 1);
      canvas.fillStyle = color;
      canvas.fillRect(0, 0, 1, 1);
      return [...canvas.getImageData(0, 0, 1, 1).data].slice(0, 3);
    };
    const luminance = color => channels(color).map(byte => byte / 255)
      .map(s => s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4)
      .reduce((sum, s, i) => sum + s * [0.2126, 0.7152, 0.0722][i], 0);
    const gallery = getComputedStyle(document.querySelector('.gallery'));
    const background = luminance(gallery.backgroundColor);
    const neutral = channels(gallery.getPropertyValue('--c-text-heading').trim());
    const colors = Object.fromEntries([...document.querySelectorAll('[data-kind]')].map(frame => {
      const color = getComputedStyle(frame.querySelector('h3 .truncate')).color;
      const l = luminance(color);
      return [frame.dataset.kind, { rgb: channels(color), ratio: (Math.max(l, background) + 0.05) / (Math.min(l, background) + 0.05) }];
    }));
    return { colors, neutral };
  });
}

async function checkTitleColors(page, theme) {
  const { colors, neutral } = await measureTitleColors(page);
  for (const [kind, { ratio }] of Object.entries(colors)) expect(ratio, kind).toBeGreaterThanOrEqual(4.5);
  for (const kind of [...withoutMeta, 'temporary', 'archived']) expect(colors[kind].rgb, kind).toEqual(neutral);
  for (const kind of ['key', 'step', 'group', 'long-title']) expect(colors[kind].rgb, kind).toEqual(colors.project.rgb);
  // Бирюзовый ключ палитры настроек; терракотовый резерв для id «archive».
  const configured = [26, 157, 175], fallback = [180, 69, 47];
  const adjusted = theme === 'light' ? colors.project.rgb : colors['device-online'].rgb;
  const source = theme === 'light' ? configured : fallback;
  expect(adjusted).not.toEqual(source);
  expect(adjusted).not.toEqual(neutral);
  adjusted.forEach((channel, i) => {
    expect(channel).toBeGreaterThanOrEqual(Math.min(source[i], neutral[i]));
    expect(channel).toBeLessThanOrEqual(Math.max(source[i], neutral[i]));
  });
  if (theme === 'light') expect(colors['device-online'].rgb).toEqual(fallback);
  else expect(colors.project.rgb).toEqual(configured);
  return Math.min(...Object.values(colors).map(({ ratio }) => ratio));
}

async function keyHasNoDuplicate(page) {
  await expect(meta(page, 'key')).not.toContainText('Шапка чата');
  await expect(meta(page, 'key').getByRole('link')).toHaveCount(0);
}

for (const width of [1280, 390]) for (const theme of ['light', 'dark']) {
  for (const [state, [word, token]] of Object.entries(states)) {
    test(`Матрица шапок: ${word}, ${width}, ${theme}`, async ({ page }, testInfo) => {
      const errors = await open(page, width, theme, state);
      await geometry(page, width);
      await expect(page.getByTestId('chat-header')).toHaveCount(Object.keys(kinds).length);
      await expect(page.getByTestId('frames')).not.toContainText(/ветка/i);
      for (const [kind, text] of Object.entries(kinds)) {
        await expect(title(page, kind)).toHaveText(text);
        await expect(header(page, kind)).not.toContainText(/Кира|Алиса|Егор|Софья/);
      }
      for (const [kind, word] of [['temporary', 'Осталось 2 ч'], ['archived', 'В архиве'], ['device-online', 'В сети'], ['device-offline', 'Офлайн']]) {
        await expect(meta(page, kind)).toContainText(word);
      }
      await expect(meta(page, 'project')).toContainText('Рабочая среда');
      await expect(meta(page, 'project').getByText('Поиск')).toBeVisible();
      await expect(meta(page, 'project').getByText('Дизайн'))[width === 390 ? 'toBeHidden' : 'toBeVisible']();
      await keyHasNoDuplicate(page);
      const accepted = state === 'merged' ? 44 : 6;
      const color = await page.evaluate(token => {
        const probe = document.createElement('span');
        probe.style.color = `var(${token})`;
        document.body.append(probe);
        const color = getComputedStyle(probe).color;
        probe.remove();
        return color;
      }, token);
      if (state === 'waiting') {
        for (const kind of withoutMeta) await expect(meta(page, kind)).toHaveCount(0);
        for (const kind of Object.keys(kinds).filter(kind => !withoutMeta.includes(kind))) await expect(meta(page, kind)).not.toBeEmpty();
        await expect(meta(page, 'key')).toContainText('Рабочая среда');
        const minimum = await checkTitleColors(page, theme);
        console.log(`${width} px, ${theme === 'dark' ? 'тёмная' : 'светлая'} тема: минимум ${minimum.toFixed(2)}:1`);
        await page.getByTestId('frames').screenshot({ path: testInfo.outputPath(`состояния-${width}-${theme}.png`) });
      }
      for (const kind of ['key', 'step', 'executor']) {
        const source = kind === 'key' ? title(page, kind) : meta(page, kind);
        if (kind !== 'key') {
          await expect(title(page, kind).getByRole('link')).toHaveCount(0);
          await expect(source).toContainText('Рабочая среда');
          await expect(source.getByText(kind === 'step' ? 'Дизайн' : 'План')).toBeVisible();
        }
        const link = source.getByRole('link');
        await expect(link).toHaveText('Шапка чата');
        await expect(link).toHaveAccessibleName(`Шапка чата — открыть фичу. Состояние: ${word}. Принято ${accepted} из 44 шагов.`);
        const segment = header(page, kind).getByTestId('feature-bar-accepted');
        await expect(segment).toHaveCSS('background-color', color);
        const bar = header(page, kind).getByTestId('edge');
        expect((await segment.boundingBox()).width / (await bar.boundingBox()).width).toBeCloseTo(accepted / 44, 2);
        if (kind === 'key') await link.press('Enter'); else await link.click();
        await expect(page).toHaveURL(/#feature\/header$/);
        await expect(page.getByRole('heading', { name: 'Шапка чата', level: 1 })).toBeFocused();
        await expect(page.getByTestId('feature-page')).toContainText(`Состояние: ${word}`);
        await expect(page.getByRole('dialog')).toHaveCount(0);
        await page.goBack();
        await expect(link).toBeFocused();
      }
      expect(errors).toEqual([]);
    });
  }

  test(`Аватары, длинные названия и правый кластер: ${width}, ${theme}`, async ({ page, context }) => {
    const errors = await open(page, width, theme, 'waiting', { long: '1', many: '1' });
    await geometry(page, width);
    const reference = await context.newPage({ viewport: { width, height: 900 } });
    await reference.setViewportSize({ width, height: 900 });
    await reference.goto(`${v4}?w=${width}&theme=${theme}`);
    const cluster = async frame => {
      const h = frame.getByTestId('chat-header').first();
      return h.getByTestId('technical').evaluate(e => {
        const { left, top, width, height } = e.getBoundingClientRect();
        const outer = e.closest('header').getBoundingClientRect();
        return { left: left - outer.left, top: top - outer.top, width, height, html: e.innerHTML };
      });
    };
    expect(await cluster(page)).toEqual(await cluster(reference));
    await reference.close();
    const clipped = node => node.evaluate(e => e.clientWidth > 0 && e.scrollWidth > e.clientWidth && getComputedStyle(e).textOverflow === 'ellipsis');
    expect(await clipped(title(page, 'long-title').locator('.truncate'))).toBe(true);
    const longLink = title(page, 'key').getByRole('link');
    expect(await clipped(longLink.locator('.truncate'))).toBe(true);
    await expect(longLink).toHaveAccessibleName(/перед выпуском — открыть фичу/);
    const next = meta(page, 'step').getByTestId('feature-next');
    await next.press('Space');
    await expect(meta(page, 'step').getByRole('link')).toHaveText('Квоты');
    await expect(title(page, 'key')).toContainText('перед выпуском');
    await expect(page).not.toHaveURL(/#feature/);
    await geometry(page, width);
    for (const [kind, button, dialog] of [
      ['persona-project', 'Карточка персоны: Кира', 'Кира'], ['persona-global', 'Карточка персоны: Алиса', 'Алиса'],
      ['group', 'Участники чата: Кира, Егор, Софья', 'Участники чата'],
    ]) {
      const avatar = header(page, kind).getByRole('button', { name: button });
      if (kind === 'group') await expect(avatar.locator('.v5-stack-face')).toHaveCount(3);
      await avatar.press('Enter');
      await expect(page.getByRole('dialog', { name: dialog })).toBeFocused();
      if (kind === 'group') await expect(page.getByRole('dialog')).toContainText('Отвечает');
      await page.keyboard.press('Escape');
      await expect(page.getByRole('dialog')).toHaveCount(0);
      await expect(avatar).toBeFocused();
    }
    expect(errors).toEqual([]);
  });
}

test('Мутация: пустой ряд и неверный цвет ломают проверки V5+', async ({ page }) => {
  await open(page, 390, 'light', 'waiting');
  const mutation = await page.addStyleTag({ content: `
    [data-kind=ordinary] .v5-identity { grid-template-rows: var(--sp-xl) var(--sp-lg); }
    [data-kind=project] .v5-title { color: var(--c-bg-main) !important; }
  ` });
  await expect(geometry(page, 390)).rejects.toThrow('ordinary: заголовок не центрирован');
  await expect(checkTitleColors(page, 'light')).rejects.toThrow('project');
  await mutation.evaluate(style => style.remove());
  await geometry(page, 390);
  await checkTitleColors(page, 'light');
});

test('Мутация: повтор имени фичи в мете ломает проверку', async ({ page }) => {
  await open(page, 390, 'dark', 'waiting');
  const keyMeta = meta(page, 'key');
  await keyMeta.evaluate(e => e.append(Object.assign(document.createElement('span'), { textContent: 'Шапка чата', id: 'duplicate' })));
  await expect(expect(keyMeta).not.toContainText('Шапка чата', { timeout: 100 })).rejects.toThrow();
  await keyMeta.locator('#duplicate').evaluate(e => e.remove());
  await keyHasNoDuplicate(page);
});
