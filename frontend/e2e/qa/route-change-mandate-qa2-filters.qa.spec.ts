import { test, expect } from '@playwright/test';
import { api, login, type Api } from './helpers';

// QA-2 (57d0d126), дополнение к D2: правка добавила aria-pressed в десктопную ветку Chip.
// Проверяем, что прочие toggle-чипы (фильтры списка чатов в поповере) не изменились: у них
// атрибута aria-pressed нет (проп не передан), оформление выбранного чипа и клик работают как прежде.

test.describe.configure({ mode: 'serial' });

let token: string;
let client: Api;
let projectId: string;

test.beforeAll(async ({ playwright, baseURL }) => {
  const request = await playwright.request.newContext({ baseURL });
  token = await login(request);
  client = api(request, token);
  const stamp = Date.now();
  const project = await client.post<any>('/api/projects', {
    name: `qa-rcm2-filters-${stamp}`, rootPath: `/tmp/qa-rcm2-filters-${stamp}`, createDirectory: true,
  });
  projectId = project.id;
  // Чат в проекте: без него счётчики статусов нулевые и фильтр-чип рисуется как
  // «нулевой» (aria-disabled, клик ничего не делает) — нечего проверять.
  await client.post(`/api/projects/${projectId}/sessions`, { name: `qa-rcm2-chat-${stamp}` });
  await request.dispose();
});

test.afterAll(async () => {
  await client.del(`/api/projects/${projectId}`).catch(() => undefined);
});

test('фильтры списка чатов: toggle-чипы без aria-pressed ведут себя как прежде', async ({ browser }) => {
  test.setTimeout(120_000);
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  await ctx.addInitScript((tk: string) => {
    localStorage.setItem('cc_token', tk); localStorage.setItem('theme-mode', 'light');
  }, token);
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`/#/project/${projectId}/board`, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(5000);

  // Триггер поповера фильтров. Клик через DOM: поверх висит перетаскиваемый остров,
  // который перехватывает указатель и не даёт обычному клику дойти.
  const clicked = await page.evaluate(() => {
    const b = Array.from(document.querySelectorAll('button')).find(x => (x.getAttribute('title') || '').includes('Фильтр'));
    if (!b) return false;
    b.click();
    return true;
  });
  expect(clicked, 'триггер фильтров найден').toBe(true);
  await page.waitForTimeout(1200);

  const chip = page.getByRole('button', { name: /В работе/ }).first();
  await expect(chip).not.toHaveAttribute('aria-disabled', 'true');
  await expect(chip, 'чип статуса «В работе» найден').toBeVisible();

  const style = async () => chip.evaluate((el: Element) => ({
    pressed: el.getAttribute('aria-pressed'),
    border: getComputedStyle(el).borderTopColor,
    bg: getComputedStyle(el).backgroundColor,
  }));
  await page.mouse.move(5, 5);
  await page.waitForTimeout(300);
  const before = await style();
  console.log('фильтр чип до:', JSON.stringify(before));
  expect(before.pressed, 'у фильтра без пробы атрибута aria-pressed нет').toBeNull();

  await chip.click();
  await page.mouse.move(5, 5);
  await page.waitForTimeout(300);
  const after = await style();
  console.log('фильтр чип после:', JSON.stringify(after));
  expect(
    after.border !== before.border || after.bg !== before.bg,
    'клик по фильтру меняет оформление чипа (как прежде)',
  ).toBe(true);

  await page.screenshot({ path: '.cc-attachments/qa-route-mandate-qa2/filters-1280-light.png', fullPage: true });
  await page.close(); await ctx.close();
});
