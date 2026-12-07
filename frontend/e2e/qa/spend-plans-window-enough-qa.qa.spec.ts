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
const CROSSING = new RegExp(`^Кончится ≈ .+ — за .+ до сброса · темп ≈ \\d+${NBSP}% окна$`);
// Уровень warn — жёлтый: «≈ N % к сбросу — впритык, запаса почти нет»
const WARN = new RegExp(`^≈ \\d+${NBSP}% к сбросу — впритык, запаса почти нет$`);
// Уровень over — исчерпанное окно: печатаем сброс, а не «Кончится ≈ скоро»
const OVER = /^Окно исчерпано — сброс через .+$/;
// Те же строки без якорей — для подсчёта вхождений в тексте карточки (текст многострочный).
const IN_WINDOW_ANY = new RegExp(`≈ \\d+${NBSP}% к сбросу — в пределах окна`);
const CROSSING_ANY = new RegExp(`Кончится ≈ .+? до сброса · темп ≈ \\d+${NBSP}% окна`);
const WARN_ANY = new RegExp(`≈ \\d+${NBSP}% к сбросу — впритык`);
// Текст карточки — одна строка, поэтому ищем без якорей строк
const OVER_ANY = /Окно исчерпано — сброс через [^]{0,40}/;

// Известный стендовой шум: внешние сервисы без ключей и прерванный запрос часовой зоны.
const KNOWN_CONSOLE = [
  /\/api\/yandex\/account/,
  /ERR_ABORTED/,
  /Failed to load resource.*(500|502|503)/,
  // 404 — это remoteEntry динамических модулей на стенде (architecture/audio/video),
  // их нет в dev-сборке: подтверждено ui_probe (три 404 на remoteEntry.js).
  /Failed to load resource.*404/,
  /ERR_NETWORK_CHANGED/,
  // Aborted dynamic import: страница перезагружается, пока модуль ещё грузится
  // (чанк hostInit на диске есть) — стендовой шум, не ошибка приложения.
  /Failed to fetch dynamically imported module/,
];

let request: APIRequestContext;
let token: string;

test.setTimeout(240_000);
test.describe.configure({ mode: 'serial' });

function isoIn(hours: number): string {
  return new Date(Date.now() + hours * 3600_000).toISOString();
}

// Мир окон провайдера: пять окон — в норме, впритык, с пересечением, исчерпанное и без
// времени сброса. У каждого окна прогноза — серверный level (WindowPace.LevelOf): фронт
// пороги не считает, только печатает тон по level.
const WINDOWS = [
  {
    // Израсходовано 40 %, темп средний за окно — прогноз в пределах окна (level ok).
    label: 'Окно в норме', value: '60', resetsAt: isoIn(2), unit: 'percent',
    forecast: {
      usedPct: 40, elapsedPct: 60, projectedPct: 66.7, pacePct: 320,
      crossingAt: null, minutesToReset: 120, level: 'ok',
    },
  },
  {
    // Израсходовано 50 %, проекция 83 % — «впритык» (level warn), пересечения нет.
    label: 'Окно впритык', value: '50', resetsAt: isoIn(4), unit: 'percent',
    forecast: {
      usedPct: 50, elapsedPct: 60, projectedPct: 83.3, pacePct: 200,
      crossingAt: null, minutesToReset: 240, level: 'warn',
    },
  },
  {
    // Израсходовано 90 %, темп выше — пересечение 100 % наступает до сброса (level risk).
    label: 'Окно недели', value: '10', resetsAt: isoIn(72), unit: 'percent',
    forecast: {
      usedPct: 90, elapsedPct: 57, projectedPct: 157, pacePct: 379,
      crossingAt: isoIn(7), minutesToReset: 4320, level: 'risk',
    },
  },
  {
    // Исчерпанное окно со временем сброса: сервер отдаёт level over, строка прогноза
    // печатает сброс («Окно исчерпано — сброс через …»). Второй строкой значения «↻»
    // у такого окна больше нет — сброс уже назван в строке.
    label: 'Окно исчерпано', value: '0', resetsAt: isoIn(4), unit: 'percent',
    forecast: {
      usedPct: 100, elapsedPct: 80, projectedPct: 125, pacePct: 300,
      crossingAt: null, minutesToReset: 240, level: 'over',
    },
  },
  {
    // Окно без времени сброса: прогноза нет — сервер не считает его без сброса.
    label: 'Окно без сброса', value: '70', resetsAt: null, unit: 'percent',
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
        const hasWindow = txt.includes('Окно в норме') || txt.includes('Окно исчерпано');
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


// Цвета бегунка и строки прогноза по окну: серверный level задаёт тон, фронт только
// печатает. Возвращаем вычисленные цвета и токены темы для сравнения.
async function probeWindowColors(page: Page, label: string) {
  return page.evaluate(label => {
    // Токен темы читаем В ОБЛАСТИ карточки: у приложения несколько областей темы,
    // и токен из другой области даёт ложное сравнение.
    const cssVar = (v: string, host: HTMLElement) => {
      const probe = document.createElement('span');
      probe.style.color = `var(${v})`;
      probe.style.position = 'absolute';
      probe.style.visibility = 'hidden';
      host.appendChild(probe);
      const c = getComputedStyle(probe).color;
      probe.remove();
      return c;
    };
    const els = Array.from(document.querySelectorAll('*')).filter(e => (e.textContent ?? '').trim() === label);
    const el = els[0];
    if (!el) return null;
    let row: HTMLElement | null = null;
    let a: HTMLElement | null = el.parentElement;
    while (a) {
      if (Array.from(a.querySelectorAll('span')).some(e => /^\d+(\.\d+)?%$/.test(e.style.width) && e.style.background)) { row = a; break; }
      a = a.parentElement;
    }
    if (!row) return null;
    const container = row.parentElement!;
    const spans = Array.from(container.querySelectorAll('span'));
    const fill = spans.find(e => /^\d+(\.\d+)?%$/.test(e.style.width) && e.style.background);
    const line = spans.find(e => {
      const t = (e.textContent ?? '').trim();
      return e.style.color !== ''
        && (t.startsWith('≈') && t.includes('к сбросу')
          || t.startsWith('Кончится')
          || t.startsWith('Окно исчерпано — сброс'));
    });
    return {
      fillColor: fill ? getComputedStyle(fill).backgroundColor : null,
      lineColor: line ? getComputedStyle(line).color : null,
      tokens: {
        success: cssVar('--c-success', container), warning: cssVar('--c-warning', container),
        danger: cssVar('--c-danger', container), warningText: cssVar('--c-warning-text', container),
        dangerText: cssVar('--c-danger-text', container), muted: cssVar('--c-text-muted', container),
      },
    };
  }, label);
}

test('прогноз окна: в пределах окна, пересечение до сброса, окно без сброса — без пустой строки', async ({ page }) => {
  const errors = collectConsoleErrors(page);
  // Моки — до первого входа: приложение берёт список провайдеров при загрузке
  // страницы, и подмена после входа не попадает в кэш списка.
  await mockWorld(page);
  await loginAs(page);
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
  // Форма 3: «впритык» (level warn). Форма 4: исчерпанное окно (level over).
  const inWindow = modal.getByText(IN_WINDOW);
  const crossing = modal.getByText(CROSSING);
  const warn = modal.getByText(WARN);
  const over = modal.getByText(OVER);
  await expect(inWindow.first()).toBeVisible({ timeout: 20_000 });
  await expect(crossing.first()).toBeVisible({ timeout: 20_000 });
  await expect(warn.first()).toBeVisible({ timeout: 20_000 });
  await expect(over.first()).toBeVisible({ timeout: 20_000 });
  // У исчерпанного окна «Кончится ≈ скоро» нет нигде — печатается сброс.
  await expect(modal.getByText(/Кончится ≈ скоро/)).toHaveCount(0);

  // Окно без времени сброса: «↻» только у окон со сбросом, прогнозных строк — по одной
  // на окно с прогнозом. Считаем по КАРТОЧКЕ: в модалке есть и живые карточки стенда.
  console.log('КАРТОЧКА ПРОВАЙДЕРА:', JSON.stringify(cardText));
  expect((cardText.match(/↻/g) ?? []).length, '↻ у четырёх окон со временем сброса').toBe(4);
  expect((cardText.match(IN_WINDOW_ANY) ?? []).length, 'строка «в пределах окна» — одна').toBe(1);
  expect((cardText.match(CROSSING_ANY) ?? []).length, 'строка «кончится» — одна').toBe(1);
  expect((cardText.match(WARN_ANY) ?? []).length, 'строка «впритык» — одна').toBe(1);
  expect((cardText.match(OVER_ANY) ?? []).length, 'строка «окно исчерпано» — одна').toBe(1);
  // У окна без времени сброса («Окно без сброса») ни «↻», ни строки прогноза;
  // «Прогноза пока нет» — нейтральное, без хвоста «окно только началось»
  // (хвост вводил бы в заблуждение: у окна нет не «начало», а сброса — дефект c0b257bd).
  expect(cardText).toContain('Окно без сброса');
  expect(cardText).not.toMatch(/Окно без сброса\n\d+%\n.*к сбросу/);
  expect(cardText).toContain('Прогноза пока нет');
  expect(cardText).not.toContain('окно только началось');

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

  // Цвета по level: норма — зелёный бегунок и нейтральная строка, впритык — жёлтый,
  // раньше сброса и исчерпано — красный.
  const okColors = await probeWindowColors(page, 'Окно в норме');
  const warnColors = await probeWindowColors(page, 'Окно впритык');
  const riskColors = await probeWindowColors(page, 'Окно недели');
  const overColors = await probeWindowColors(page, 'Окно исчерпано');
  console.log('ЦВЕТА ОКОН:', JSON.stringify({ okColors, warnColors, riskColors, overColors }));
  expect(okColors!.fillColor, 'бегунок «в норме» — зелёный').toBe(okColors!.tokens.success);
  expect(okColors!.lineColor, 'строка «в норме» — нейтральная').toBe(okColors!.tokens.muted);
  expect(warnColors!.fillColor, 'бегунок «впритык» — жёлтый').toBe(warnColors!.tokens.warning);
  expect(warnColors!.lineColor, 'строка «впритык» — жёлтая').toBe(warnColors!.tokens.warningText);
  expect(riskColors!.fillColor, 'бегунок «раньше сброса» — красный').toBe(riskColors!.tokens.danger);
  expect(riskColors!.lineColor, 'строка «раньше сброса» — красная').toBe(riskColors!.tokens.dangerText);
  expect(overColors!.fillColor, 'бегунок «исчерпано» — красный').toBe(overColors!.tokens.danger);
  expect(overColors!.lineColor, 'строка «исчерпано» — красная').toBe(overColors!.tokens.dangerText);

  // Старый график окна и «средняя загрузка» сняты.
  await expect(modal.getByText(/^Предел ≈/)).toHaveCount(0);
  await expect(modal.getByText(/^Сброс /)).toHaveCount(0);
  await expect(modal.getByText('снимки', { exact: true })).toHaveCount(0);
  await expect(modal.getByText('оценка', { exact: true })).toHaveCount(0);
  await expect(modal.getByText('Средняя загрузка', { exact: true })).toHaveCount(0);

  await shot(page, '08-window-forecast-1280.png');

  // Краткая карточка: у исчерпанного окна сброс назван в строке «Окно исчерпано — сброс
  // через …», второй строкой значения «↻» больше нет (макет §«Раскладка»). Полоски
  // краткой карточки — до двух самых загруженных окон: исчерпанное (100 %) и «Неделя» (90 %).
  await page.getByRole('button', { name: 'Компактно', exact: true }).click();
  await page.waitForTimeout(800);
  const compactText = await cardTextOf(page);
  console.log('КАРТОЧКА ПРОВАЙДЕРА (компактно):', JSON.stringify(compactText));
  expect((compactText.match(/↻/g) ?? []).length, 'в краткой карточке «↻» не рисуется — сброс назван в строке').toBe(0);
  expect((compactText.match(OVER_ANY) ?? []).length, 'в краткой карточке строка «окно исчерпано» — одна').toBe(1);
  // Крайняя карточка показывает до двух полосок — прогноз виден хотя бы в одной из форм.
  expect((compactText.match(IN_WINDOW_ANY) ?? []).length
    + (compactText.match(CROSSING_ANY) ?? []).length
    + (compactText.match(WARN_ANY) ?? []).length
    + (compactText.match(OVER_ANY) ?? []).length, 'в краткой карточке строка прогноза на месте').toBeGreaterThanOrEqual(1);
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
