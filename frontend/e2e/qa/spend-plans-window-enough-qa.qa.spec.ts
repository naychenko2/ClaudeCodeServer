// QA · Вера · прогноз окна квоты: две формы строки и край без времени сброса.
//
// Фича «Расход: сброс, без переключателя оплаты, прогноз окон» сняла график окна и
// «среднюю загрузку» и ввела строку прогноза под окном:
//   • «≈ N % к сбросу — в пределах окна» — темп средний, окно успевает;
//   • «Кончится ≈ в ЧЧ:ММ, за … до сброса · темп ≈ N % окна» — пересечение 100 % до сброса;
//   • у окна без времени сброса пустой строки нет.
//
// Данные окон и прогноза подставлены МОКОМ ответа /api/providers/{key}/usage: окна и
// прогноз считает сервер (WindowPace), а нам нужен детерминированный мир — ровно то же
// решение, что в spend-provider-card. Список провайдеров тоже подменён (/api/models),
// чтобы карточка не зависела от конфигурации стенда.
//
// Стенд: worktree фичи, admin/12345 (Development → Auth:DevPassword).

import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import { collectConsoleErrors } from './helpers';
import fs from 'node:fs';
import path from 'node:path';

const BASE = process.env.PLAYWRIGHT_BASE_URL || 'http://127.0.0.1:5500';
const SHOTS = path.join('.cc-attachments', 'qa-spend-plans', 'shots');
fs.mkdirSync(SHOTS, { recursive: true });

const USER = process.env.E2E_USER || 'admin';
const PASS = process.env.E2E_PASS || '12345';

// Неразрывный пробел перед «%» — форматтер печатает «65 %», обычным пробелом не поймать.
const NBSP = String.fromCharCode(0xA0);
const IN_WINDOW = new RegExp(`^≈ \\d+${NBSP}% к сбросу — в пределах окна$`);
const CROSSING = new RegExp(`^Кончится ≈ .+, за .+ до сброса · темп ≈ \\d+${NBSP}% окна$`);
// Те же строки без якорей — для подсчёта вхождений в тексте карточки (текст многострочный).
const IN_WINDOW_ANY = new RegExp(`≈ \\d+${NBSP}% к сбросу — в пределах окна`);
const CROSSING_ANY = new RegExp(`Кончится ≈ .+? до сброса · темп ≈ \\d+${NBSP}% окна`);

// Известный стендовой шум: внешние сервисы без ключей и прерванный запрос часовой зоны.
const KNOWN_CONSOLE = [
  /\/api\/yandex\/account/,
  /ERR_ABORTED/,
  /Failed to load resource.*(500|502|503)/,
  // 404 — это remoteEntry динамических модулей на стенде (architecture/audio/video),
  // их нет в dev-сборке: подтверждено ui_probe (три 404 на remoteEntry.js).
  /Failed to load resource.*404/,
  /ERR_NETWORK_CHANGED/,
];

let request: APIRequestContext;
let token: string;

test.setTimeout(240_000);
test.describe.configure({ mode: 'serial' });

function isoIn(hours: number): string {
  return new Date(Date.now() + hours * 3600_000).toISOString();
}

// Мир окон провайдера: три окна — в пределах окна, с пересечением и без времени сброса.
const WINDOWS = [
  {
    // Израсходовано 40 %, темп средний за окно — прогноз в пределах окна.
    label: '5 часов', value: '60', resetsAt: isoIn(2), unit: 'percent',
    forecast: {
      usedPct: 40, elapsedPct: 60, projectedPct: 66.7, pacePct: 320,
      crossingAt: null, minutesToReset: 120,
    },
  },
  {
    // Израсходовано 90 %, темп выше — пересечение 100 % наступает до сброса.
    label: 'Неделя', value: '10', resetsAt: isoIn(72), unit: 'percent',
    forecast: {
      usedPct: 90, elapsedPct: 57, projectedPct: 157, pacePct: 379,
      crossingAt: isoIn(7), minutesToReset: 4320,
    },
  },
  {
    // Исчерпанное окно со временем сброса: «↻» обязано быть и в краткой, и в развёрнутой
    // карточке. Прогноза нет — сервер не считает его без утилизации.
    label: 'Исчерпано', value: '0', resetsAt: isoIn(4), unit: 'percent',
    forecast: null,
  },
  {
    // Окно без времени сброса: ни «↻», ни строки прогноза.
    label: 'Месяц', value: '70', resetsAt: null, unit: 'percent',
    forecast: null,
  },
];

// Токен берём из beforeAll: вход под rate-limit, а файлы спек гоняются параллельно —
// второй POST /api/auth/login в том же прогоне может упереться в лимит.
async function loginAs(page: Page) {
  const t = token;
  await page.goto(`${BASE}/#/home`);
  await page.evaluate(async ({ t, theme }) => {
    localStorage.setItem('cc_token', t);
    const me = await fetch('/api/auth/me', { headers: { Authorization: `Bearer ${t}` } });
    const m = await me.json() as { userId?: string; role?: string };
    localStorage.setItem('cc_user_id', m.userId || '');
    if (m.role) localStorage.setItem('cc_role', m.role);
    localStorage.setItem('theme-mode', theme);
  }, { t, theme: 'light' });
  await page.reload();
  await expect(page.locator('#root')).not.toBeEmpty({ timeout: 60_000 });
}

// Список провайдеров — с карточкой баланса; окна и прогноз — подставлены моком.
async function mockWorld(page: Page) {
  await page.route(/\/api\/models(\?.*)?$/, async route => {
    const res = await route.fetch();
    const body = await res.json() as { providers?: Record<string, unknown> };
    const claude = (body.providers?.claude ?? {}) as Record<string, unknown>;
    body.providers = {
      ...(body.providers ?? {}),
      'qa-window': {
        ...claude,
        provider: 'qa-window',
        displayName: 'QA-окно',
        hasBalance: true,
        configured: true,
        isLocal: false,
        costTier: 'cheap',
      },
    };
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
  });
  await page.route(/\/api\/providers\/qa-window\/usage/, async route => {
    await route.fulfill({
      status: 200, contentType: 'application/json',
      body: JSON.stringify({
        balance: {
          available: true, currency: '%', totalBalance: '30', asOf: new Date().toISOString(),
          windows: WINDOWS,
        },
        snapshots: [],
      }),
    });
  });
}

// Текст карточки провайдера: ближайший общий предок элемента с именем «QA-окно» и
// элемента с окном (в развёрнутом виде — «5 часов», в кратком — «Исчерпано»).
async function cardTextOf(page: Page): Promise<string> {
  return page.evaluate(() => {
    const names = Array.from(document.querySelectorAll('*'))
      .filter(e => (e.textContent ?? '').trim() === 'QA-окно');
    for (const name of names) {
      let el: HTMLElement | null = name.parentElement;
      for (let i = 0; i < 12 && el; i++) {
        const txt = el.textContent ?? '';
        const hasWindow = txt.includes('5 часов') || txt.includes('Исчерпано');
        // Общий контейнер сетки не подходит: в нём есть и чужие карточки.
        if (hasWindow && !txt.includes('QA GLM')) return txt;
        el = el.parentElement;
      }
    }
    return '';
  });
}

// Скриншот — артефакт прогона, а не проверка: на стенде шрифтовая загрузка иногда
// встаёт (Playwright ждёт fonts.ready), и падать из-за этого нельзя.
async function shot(page: Page, name: string) {
  try {
    await page.screenshot({ path: path.join(SHOTS, name), fullPage: false, timeout: 15_000, animations: 'disabled' });
  } catch (e) {
    console.log('СКРИНШОТ НЕ СДЕЛАН:', name, String(e).slice(0, 120));
  }
}

async function openSpendTab(page: Page) {
  await page.goto(`${BASE}/#/models`);
  const tabBtn = page.getByRole('button', { name: 'Расход', exact: true }).first();
  await expect(tabBtn).toBeVisible({ timeout: 30_000 });
  await tabBtn.click();
  await expect(page.getByText('Квоты подписок · израсходовано', { exact: true })).toBeVisible({ timeout: 30_000 });
}

test.beforeAll(async ({ playwright, baseURL }) => {
  request = await playwright.request.newContext({ baseURL });
  token = await (async () => {
    const r = await request.post('/api/auth/login', { data: { username: USER, password: PASS } });
    expect(r.ok()).toBeTruthy();
    return (await r.json()).token as string;
  })();
});

test.afterAll(async () => {
  await request?.dispose();
});

test('прогноз окна: в пределах окна, пересечение до сброса, окно без сброса — без пустой строки', async ({ page }) => {
  const errors = collectConsoleErrors(page);
  await loginAs(page);
  await mockWorld(page);
  await openSpendTab(page);

  // Развёрнутый вид: строка прогноза печатается под окном.
  await page.getByRole('button', { name: 'Развёрнуто', exact: true }).click();

  const modal = page.locator('.cc-modal-card, .cc-sheet-card').last();
  await expect(modal).toBeVisible({ timeout: 30_000 });
  // Карточка провайдера в модалке (имя может быть обёрнуто в кнопку с иконкой).
  let cardText = '';
  for (let i = 0; i < 30 && !cardText; i++) {
    await page.waitForTimeout(1000);
    cardText = await cardTextOf(page);
  }
  if (!cardText) {
    console.log('МОДАЛКА БЕЗ КАРТОЧКИ:', (await modal.innerText()).slice(0, 1500));
    await shot(page, 'dbg-no-card.png');
  }
  expect(cardText, 'карточка провайдера QA-окно в модалке').not.toBe('');

  // Форма 1: прогноз укладывается в окно. Форма 2: пересечение 100 % строго до сброса.
  const inWindow = modal.getByText(IN_WINDOW);
  const crossing = modal.getByText(CROSSING);
  await expect(inWindow.first()).toBeVisible({ timeout: 20_000 });
  await expect(crossing.first()).toBeVisible({ timeout: 20_000 });

  // Окно без времени сброса: «↻» только у окон со сбросом, прогнозных строк — по одной
  // на окно с прогнозом. Считаем по КАРТОЧКЕ: в модалке есть и живые карточки стенда.
  console.log('КАРТОЧКА ПРОВАЙДЕРА:', JSON.stringify(cardText));
  expect((cardText.match(/↻/g) ?? []).length, '↻ у трёх окон со временем сброса').toBe(3);
  expect((cardText.match(IN_WINDOW_ANY) ?? []).length, 'строка «в пределах окна» — одна').toBe(1);
  expect((cardText.match(CROSSING_ANY) ?? []).length, 'строка «кончится» — одна').toBe(1);
  // У окна без времени сброса («Месяц») ни «↻», ни строки прогноза.
  expect(cardText).toContain('Месяц');
  expect(cardText).not.toMatch(/Месяц\n\d+%\n.*к сбросу/);

  // Горизонтальное переполнение в тронутой зоне: строки прогноза не должны выходить
  // за границы карточки. Общий список переполняющихся элементов — в лог.
  const overflow = await page.evaluate(() => {
    const scope = document.querySelector('.cc-modal-card, .cc-sheet-card');
    if (!scope) return [];
    return Array.from(scope.querySelectorAll('*'))
      .filter(e => e.scrollWidth > e.clientWidth + 1 && e.clientWidth > 0)
      .slice(0, 10)
      .map(e => ({
        tag: e.tagName,
        cls: e.className,
        over: e.scrollWidth - e.clientWidth,
        text: (e.textContent ?? '').trim().slice(0, 60),
      }));
  });
  console.log('ПЕРЕПОЛНЕНИЕ В МОДАЛКЕ:', JSON.stringify(overflow));
  const forecastOverflow = overflow.filter(o => /к сбросу|до сброса/.test(o.text));
  expect(forecastOverflow, 'строки прогноза не переполняются по ширине').toEqual([]);

  // Старый график окна и «средняя загрузка» сняты.
  await expect(modal.getByText(/^Предел ≈/)).toHaveCount(0);
  await expect(modal.getByText(/^Сброс /)).toHaveCount(0);
  await expect(modal.getByText('снимки', { exact: true })).toHaveCount(0);
  await expect(modal.getByText('оценка', { exact: true })).toHaveCount(0);
  await expect(modal.getByText('Средняя загрузка', { exact: true })).toHaveCount(0);

  await shot(page, '08-window-forecast-1280.png');

  // Краткая карточка: «↻» — только у исчерпанного окна, прогноз виден.
  await page.getByRole('button', { name: 'Компактно', exact: true }).click();
  await page.waitForTimeout(800);
  const compactText = await cardTextOf(page);
  console.log('КАРТОЧКА ПРОВАЙДЕРА (компактно):', JSON.stringify(compactText));
  expect((compactText.match(/↻/g) ?? []).length, 'в краткой карточке ↻ только у исчерпанного окна').toBe(1);
  // Крайняя карточка показывает до двух полосок — прогноз виден хотя бы в одной из форм.
  expect((compactText.match(IN_WINDOW_ANY) ?? []).length
    + (compactText.match(CROSSING_ANY) ?? []).length, 'в краткой карточке строка прогноза на месте').toBeGreaterThanOrEqual(1);
  await shot(page, '10-window-forecast-compact-1280.png');

  // Мобильный: та же карточка, ничего не переполняется.
  await page.getByRole('button', { name: 'Развёрнуто', exact: true }).click();
  await page.waitForTimeout(600);
  await page.setViewportSize({ width: 360, height: 800 });
  await page.waitForTimeout(800);
  await expect(inWindow.first()).toBeVisible();
  await expect(crossing.first()).toBeVisible();
  await shot(page, '09-window-forecast-360.png');

  // Тёмная тема на 1280 в кратком виде.
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.evaluate(() => localStorage.setItem('theme-mode', 'dark'));
  await page.reload();
  await page.waitForTimeout(2500);
  await page.goto(`${BASE}/#/models`);
  await page.getByRole('button', { name: 'Расход', exact: true }).first().click({ timeout: 15_000 });
  await page.waitForTimeout(2500);
  await shot(page, '11-window-forecast-1280-dark-compact.png');

  const real = errors.filter(e => !KNOWN_CONSOLE.some(re => re.test(e)));
  expect(real, 'консоль без неизвестных ошибок').toEqual([]);
});
