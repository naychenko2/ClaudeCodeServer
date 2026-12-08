import { test, expect, type Page } from '@playwright/test';
import { newWorld, openChat } from '../contextRowMock';
import { collectConsoleErrors } from './helpers';

// QA-3 (задача e26e99e5): живой замер мобильной пилюли «Ctx» после фикса М-5 (e95afed21).
// На мобиле подпись «Ctx» убрана с лица пилюли; ревьюер посчитал геометрию и предупредил,
// что центр тапа выходит из зоны «Соседние чаты» с тонким запасом, а левая кромка пилюли
// может остаться под зоной. Проверяем живо: elementsFromPoint в центре и у левой кромки
// (лево+4 px), тапы в обе точки, сохранность лица и aria-label.
// Мир — мок ленты (frontend/e2e/contextRowMock.ts), как требует рецепт сценариев с ходом
// агента: оценка контекста живёт в result с contextTokens (src/lib/context.ts).

// Селектор пилюли: aria-label = title = «Контекст 42% · … — нажмите для деталей».
const PILL_SEL = 'button[aria-label^="Контекст 42%"]';
const SWITCH_SEL = '.cc-chat-switch';
const USAGE_ARIA = 'Контекст и расход сессии';
const POCKET_ARIA = 'Чаты проекта';

// Лента с завершённым ходом: session_started задаёт модель haiku (окно 200000),
// result с contextTokens 84000 → ровно 42% — те же числа, что в юнит-тесте RingPillBadge.
const FEED = [
  { kind: 'session_started', model: 'claude-haiku-5-5', timestamp: Date.parse('2026-10-03T09:55:00Z') },
  { kind: 'result', contextTokens: 84000, timestamp: Date.parse('2026-10-03T10:00:00Z') },
];

test.describe.configure({ mode: 'serial' });
test.use({ hasTouch: true });

interface PointReport {
  x: number; y: number;
  // Верхние элементы (спереди назад), первые 5
  stack: { tag: string; cls: string; isPill: boolean; isSwitch: boolean }[];
  // Флаги по ближайшему предку: пилюля-кнопка / зона имени
  hasPill: boolean; hasSwitch: boolean;
}

interface Probe {
  pill: { x: number; y: number; width: number; height: number };
  zone: { x: number; y: number; width: number; height: number } | null;
  faceText: string;
  aria: string;
  center: PointReport;
  left4: PointReport;
}

// Живой замер пилюли на текущем viewport: геометрия, элементыFromPoint в двух точках.
async function probePill(page: Page): Promise<Probe> {
  const pillBtn = page.locator(PILL_SEL);
  await expect(pillBtn, 'пилюля с процентом видна после хода').toBeVisible();
  const pillBox = await pillBtn.boundingBox();
  expect(pillBox, 'bounding box пилюли').toBeTruthy();
  const zoneBox = await page.locator(SWITCH_SEL).boundingBox().catch(() => null);
  const faceText = (await pillBtn.innerText()).replace(/\s+/g, ' ').trim();
  const aria = await pillBtn.getAttribute('aria-label') ?? '';
  return page.evaluate(({ pillBox, zoneBox, faceText, aria }) => {
    const cx = pillBox!.x + pillBox!.width / 2;
    const cy = pillBox!.y + pillBox!.height / 2;
    const read = (x: number, y: number): PointReport => {
      const stack = (document.elementsFromPoint(x, y) as Element[]).slice(0, 5).map(e => ({
        tag: e.tagName.toLowerCase(),
        cls: typeof e.className === 'string' ? e.className.split(' ').slice(0, 2).join('.') : '',
        isPill: !!e.closest('button[aria-label^="Контекст 42%"]'),
        isSwitch: !!e.closest('.cc-chat-switch'),
      }));
      return {
        x, y, stack,
        hasPill: stack.some(s => s.isPill),
        hasSwitch: stack.some(s => s.isSwitch),
      };
    };
    return {
      pill: pillBox!, zone: zoneBox, faceText, aria,
      center: read(cx, cy),
      left4: read(pillBox!.x + 4, cy),
    };
  }, { pillBox: pillBox!, zoneBox, faceText, aria });
}

// Тап по координате через тач-событие (hasTouch: true): React синтезирует click,
// срабатывает и onClick кнопки пилюли, и onClick PressableArea зоны имени.
async function tapAt(page: Page, x: number, y: number) {
  await page.touchscreen.tap(x, y);
}

test.beforeAll(() => {
  newWorld({ feed: FEED });
});

test('360: геометрия пилюли, элементыFromPoint в центре и у левой кромки', async ({ page }) => {
  const errors = collectConsoleErrors(page);
  await openChat(page, { vp: { width: 360, height: 780 } });
  const p = await probePill(page);

  // М-5: подпись «Ctx» с лица мобилы убрана, процент и кольцо остались
  expect(p.faceText, 'лицо мобилы без подписи «Ctx»').not.toContain('Ctx');
  expect(p.faceText, 'процент на лице').toContain('42%');
  // Полная подпись — в aria-label (доступность не пострадала)
  expect(p.aria, 'aria-label с полным контекстом').toContain('Контекст 42%');

  const overlap = p.zone ? (p.zone.x + p.zone.width) - p.pill.x : null;
  console.log('[QA3-360] pill', JSON.stringify(p.pill), 'zone', JSON.stringify(p.zone),
    'face', p.faceText, 'aria', p.aria,
    'zone.right', p.zone ? p.zone.x + p.zone.width : null, 'pill.left', p.pill.x,
    'overlap(зона заходит под пилюлю на px)', overlap);

  expect(p.center.hasPill, 'центр пилюли — элемент кнопки').toBeTruthy();
  expect(p.center.hasSwitch, 'центр пилюли не в зоне «Соседние чаты»').toBeFalsy();
  // Критерий c1: левая кромка (+4 px) тоже кнопка, а не зона имени
  expect(p.left4.hasPill, 'левая кромка (+4 px) — элемент кнопки').toBeTruthy();
  expect(p.left4.hasSwitch, 'левая кромка не в зоне «Соседние чаты»').toBeFalsy();
  console.log('[QA3-360] center stack', JSON.stringify(p.center.stack), 'left4 stack', JSON.stringify(p.left4.stack));

  expect(errors, 'консоль чиста').toEqual([]);
});

test('360: тап в центр пилюли открывает «Контекст и расход», тап у левой кромки — тоже', async ({ page }) => {
  const errors = collectConsoleErrors(page);
  await openChat(page, { vp: { width: 360, height: 780 } });
  await expect(page.locator(PILL_SEL)).toBeVisible();
  const box = await page.locator(PILL_SEL).boundingBox();
  const cx = box!.x + box!.width / 2, cy = box!.y + box!.height / 2;

  // Тап в центр → шторка «Контекст и расход» (критерий c2)
  await tapAt(page, cx, cy);
  const usage = page.locator(`[aria-label="${USAGE_ARIA}"]`);
  await expect(usage, 'тап в центр открыл шторку «Контекст и расход»').toBeVisible();
  await page.keyboard.press('Escape');
  await expect(usage).toHaveCount(0);

  // Тап у левой кромки (+4 px) → та же шторка, а не карман «Чаты проекта»
  await tapAt(page, box!.x + 4, cy);
  const pocket = page.locator(`[role="dialog"][aria-label="${POCKET_ARIA}"]`);
  const pocketOpen = await pocket.isVisible().catch(() => false);
  if (pocketOpen) {
    const dialogs = await page.evaluate(() =>
      Array.from(document.querySelectorAll('[role="dialog"]')).map(d => d.getAttribute('aria-label')).filter(Boolean));
    // У Playwright'овского expect нет статического fail (в отличие от Jest) — бросаем явно
    throw new Error(`тап у левой кромки пилюли открыл не «Контекст и расход»: видимые диалоги ${JSON.stringify(dialogs)} — фикс неполный`);
  }
  await expect(usage, 'тап у левой кромки открыл шторку «Контекст и расход»').toBeVisible();

  expect(errors, 'консоль чиста').toEqual([]);
});

test('390: геометрия и тапы — поведение прежнее (c3)', async ({ page }) => {
  const errors = collectConsoleErrors(page);
  await openChat(page, { vp: { width: 390, height: 820 } });
  const p = await probePill(page);

  expect(p.faceText, 'лицо мобилы без «Ctx», процент на месте').toContain('42%');
  expect(p.faceText).not.toContain('Ctx');
  expect(p.center.hasPill, 'центр — кнопка').toBeTruthy();
  expect(p.center.hasSwitch, 'центр не в зоне имени').toBeFalsy();
  expect(p.left4.hasPill, 'левая кромка (+4 px) — кнопка').toBeTruthy();
  expect(p.left4.hasSwitch, 'левая кромка не в зоне имени').toBeFalsy();
  console.log('[QA3-390] pill', JSON.stringify(p.pill), 'zone', JSON.stringify(p.zone),
    'face', p.faceText,
    'zone.right', p.zone ? p.zone.x + p.zone.width : null, 'pill.left', p.pill.x,
    'center stack', JSON.stringify(p.center.stack), 'left4 stack', JSON.stringify(p.left4.stack));

  // Тапы: центр и левая кромка — обе открывают шторку
  const usage = page.locator(`[aria-label="${USAGE_ARIA}"]`);
  await tapAt(page, p.center.x, p.center.y);
  await expect(usage, 'тап в центр открыл шторку').toBeVisible();
  await page.keyboard.press('Escape');
  await expect(usage).toHaveCount(0);
  await tapAt(page, p.pill.x + 4, p.center.y);
  const pocketOpen = await page.locator(`[role="dialog"][aria-label="${POCKET_ARIA}"]`).isVisible().catch(() => false);
  expect(pocketOpen, 'левый тап не открыл карман «Чаты проекта»').toBeFalsy();
  await expect(usage, 'тап у левой кромки открыл шторку').toBeVisible();

  expect(errors, 'консоль чиста').toEqual([]);
});

test('1280 (десктоп): подпись «Ctx» на лице сохранена (c4)', async ({ page }) => {
  const errors = collectConsoleErrors(page);
  await openChat(page, { vp: { width: 1280, height: 800 } });
  const pillBtn = page.locator(PILL_SEL);
  await expect(pillBtn, 'пилюля с процентом видна').toBeVisible();
  const faceText = (await pillBtn.innerText()).replace(/\s+/g, ' ').trim();
  expect(faceText, 'десктоп: лицо «Ctx 42%» — подпись на месте').toContain('Ctx');
  expect(faceText, 'десктоп: процент на месте').toContain('42%');
  console.log('[QA3-1280] face', faceText);
  expect(errors, 'консоль чиста').toEqual([]);
});
