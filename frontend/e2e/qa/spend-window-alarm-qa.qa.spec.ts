// QA · Вера · тревожное состояние прогноза окна: цвет бегунка и строки по level,
// черта «сейчас» в доле прошедшего окна, короткая строка в краткой карточке.
//
// Пять состояний окна (ответ Андрея 07.12 важнее макета):
//   ok    — в норме: строка нейтральная, заливка по расходу (зелёная);
//   warn  — впритык: жёлтый (порог 80 % — серверный WindowPace.WarnPct);
//   risk  — кончится раньше сброса: красный;
//   over  — исчерпанное: красный, строка «Окно исчерпано — сброс через …»;
//   none  — без прогноза: черты нет, строки прогноза в краткой карточке нет.
//
// Мир окон подставлен МОКОМ ответа /api/providers/{key}/usage — окна и прогноз считает
// сервер (WindowPace), а нам нужен детерминированный мир с пятью уровнями сразу.
// Список провайдеров тоже подменён (/api/models), чтобы карточки не зависели от
// конфигурации стенда.
//
// Стенд: worktree фичи, admin/12345 (Development → Auth:DevPassword).

import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import { collectConsoleErrors } from './helpers';
import fs from 'node:fs';
import path from 'node:path';

const BASE = process.env.PLAYWRIGHT_BASE_URL || 'http://127.0.0.1:5500';
const SHOTS = path.join('.cc-attachments', 'qa-spend-window-alarm', 'shots');
fs.mkdirSync(SHOTS, { recursive: true });

const USER = process.env.E2E_USER || 'admin';
const PASS = process.env.E2E_PASS || '12345';

const NBSP = String.fromCharCode(0xA0);

// Известный стендовой шум: внешние сервисы без ключей, прерванный запрос часовой зоны,
// remoteEntry динамических модулей (в dev-сборке их нет).
const KNOWN_CONSOLE = [
  /\/api\/yandex\/account/,
  /ERR_ABORTED/,
  /Failed to load resource.*(404|500|502|503)/,
  /ERR_NETWORK_CHANGED/,
  // Aborted dynamic import: страница перезагружается, пока модуль ещё грузится
  // (чанк hostInit на диске есть) — стендовой шум, не ошибка приложения.
  /Failed to fetch dynamically imported module/,
];

let request: APIRequestContext;
let token: string;

test.setTimeout(300_000);
test.describe.configure({ mode: 'serial' });

function isoIn(hours: number): string {
  return new Date(Date.now() + hours * 3600_000).toISOString();
}

// Пять провайдеров — по одному окну на состояние. Имена карточек — метки состояний.
const STATES = [
  {
    key: 'qa-ok', name: 'QA в норме', label: 'В норме',
    // израсходовано 40 % — темп средний, окно успевает: строка нейтральная
    value: '60', resetsAt: isoIn(2),
    forecast: { usedPct: 40, elapsedPct: 60, projectedPct: 66.7, pacePct: 320, crossingAt: null, minutesToReset: 120, level: 'ok' },
  },
  {
    key: 'qa-warn', name: 'QA впритык', label: 'Впритык',
    // израсходовано 50 %, проекция 83 % — жёлтый уровень, пересечения нет
    value: '50', resetsAt: isoIn(4),
    forecast: { usedPct: 50, elapsedPct: 60, projectedPct: 83.3, pacePct: 200, crossingAt: null, minutesToReset: 240, level: 'warn' },
  },
  {
    key: 'qa-risk', name: 'QA раньше сброса', label: 'Раньше сброса',
    // израсходовано 90 %, проекция 157 % — пересечение 100 % до сброса: красный
    value: '10', resetsAt: isoIn(72),
    forecast: { usedPct: 90, elapsedPct: 57, projectedPct: 157, pacePct: 379, crossingAt: isoIn(7), minutesToReset: 4320, level: 'risk' },
  },
  {
    key: 'qa-over', name: 'QA исчерпано', label: 'Исчерпано',
    // израсходовано 100 % — исчерпанное окно: красный, «Окно исчерпано — сброс через …»
    value: '0', resetsAt: isoIn(4),
    forecast: { usedPct: 100, elapsedPct: 80, projectedPct: 125, pacePct: 300, crossingAt: null, minutesToReset: 240, level: 'over' },
  },
  {
    key: 'qa-none', name: 'QA без прогноза', label: 'Без прогноза',
    // прогноза нет: черты нет, строки прогноза в краткой карточке нет
    value: '70', resetsAt: isoIn(10),
    forecast: null,
  },
] as const;

async function loginAs(page: Page, theme: 'light' | 'dark' = 'light') {
  const t = token;
  await page.goto(`${BASE}/#/home`);
  await page.evaluate(async ({ t, theme }) => {
    localStorage.setItem('cc_token', t);
    const me = await fetch('/api/auth/me', { headers: { Authorization: `Bearer ${t}` } });
    const m = await me.json() as { userId?: string; role?: string };
    localStorage.setItem('cc_user_id', m.userId || '');
    if (m.role) localStorage.setItem('cc_role', m.role);
    localStorage.setItem('theme-mode', theme);
  }, { t, theme });
  await page.reload();
  await expect(page.locator('#root')).not.toBeEmpty({ timeout: 60_000 });
}

// Список провайдеров — с карточкой баланса; окна и прогноз — подставлены моком.
async function mockWorld(page: Page) {
  // Лог ответов по провайдерам: без него не отличить «карточка не поднялась» от
  // «поднялась, но без окон»
  page.on('response', r => {
    const u = r.url();
    if (u.includes('/api/providers/')) console.log('ОТВЕТ ПРОВАЙДЕРА:', r.status(), u.replace(BASE, ''));
  });
  // Список провайдеров: приложение берёт его из /api/models и из /api/models/claude-cli
  // (обновление кэша) — подменяем оба, иначе подставленные провайдеры не доезжают.
  const addProviders = async (route: import('@playwright/test').Route) => {
    const res = await route.fetch();
    const body = await res.json() as { providers?: Record<string, unknown> };
    const claude = (body.providers?.claude ?? {}) as Record<string, unknown>;
    const added: Record<string, unknown> = {};
    for (const s of STATES) {
      added[s.key] = {
        ...claude,
        provider: s.key,
        displayName: s.name,
        hasBalance: true,
        configured: true,
        isLocal: false,
        costTier: 'cheap',
      };
    }
    body.providers = { ...(body.providers ?? {}), ...added };
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
  };
  await page.route(/\/api\/models/, addProviders);
  for (const s of STATES) {
    await page.route(new RegExp(`/api/providers/${s.key}/usage`), async route => {
      await route.fulfill({
        status: 200, contentType: 'application/json',
        body: JSON.stringify({
          balance: {
            available: true, currency: '%', totalBalance: '30', asOf: new Date().toISOString(),
            windows: [{
              label: s.label, value: s.value, resetsAt: s.resetsAt, unit: 'percent',
              forecast: s.forecast,
            }],
          },
          snapshots: [],
        }),
      });
    });
  }
}

// Разведка карточки: цвета и тексты
interface Probe {
  borderColor: string; borderWidth: string;
  fillColor: string | null; fillWidth: string | null;
  tickLeft: string | null; tickColor: string | null;
  lineText: string | null; lineColor: string | null; lineTitle: string | null;
  valueText: string | null; valueColor: string | null;
  labelFound: boolean; cardText: string; barLabel: string | null;
  tokens: Record<string, string>;
}

// Ждём, пока карточки провайдеров поднимут окна (данные баланса приезжают позже
// списка провайдеров — по одному запросу на провайдера).
async function waitForWindows(page: Page) {
  const labels = STATES.map(s => s.label);
  for (let i = 0; i < 120; i++) {
    const missing = await page.evaluate(ls => ls.filter(l =>
      !Array.from(document.querySelectorAll('*')).some(e => (e.textContent ?? '').trim() === l)), labels);
    if (missing.length === 0) return true;
    if (i % 20 === 19) console.log('НЕ ДОЖДАЛИСЬ ОКОН:', JSON.stringify(missing));
    await page.waitForTimeout(500);
  }
  return false;
}

// Разведка одной карточки провайдера: цвет заливки, цвет строки прогноза, положение
// черты, тексты. Всё читается из разметки и вычисленных стилей — без правок кода.
async function probeCard(page: Page, name: string, label: string, key: string) {
  return page.evaluate(({ name, label, key }) => {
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
    const all = Array.from(document.querySelectorAll('*'));
    const nameEl = all.find(e => (e.textContent ?? '').trim() === name);
    if (!nameEl) return null;
    // Подписи окон встречаются и в других карточках (карточка подписки) — берём ту,
    // чья карточка провайдера содержит это имя и не содержит чужих имён.
    // Подпись окна уникальна для состояния — по ней и находим карточку: ряд окна
    // (ближайший предок с заливкой), затем карточка (ближайший предок с рамкой).
    const candidates = all.filter(e => (e.textContent ?? '').trim() === label);
    let card: HTMLElement | null = null;
    let labelEl: Element | null = null;
    for (const cand of candidates) {
      let row: HTMLElement | null = null;
      let a: HTMLElement | null = cand.parentElement;
      while (a) {
        if (Array.from(a.querySelectorAll('span')).some(e => /^\d+(\.\d+)?%$/.test(e.style.width) && e.style.background)) { row = a; break; }
        a = a.parentElement;
      }
      if (!row) continue;
      let c: HTMLElement | null = row.parentElement;
      while (c && getComputedStyle(c).borderTopWidth === '0px') c = c.parentElement;
      if (!c) continue;
      card = c; labelEl = cand;
      break;
    }
    if (!card) return null;
    card.setAttribute('data-qa-card', key);
    const spans = Array.from(card.querySelectorAll('span'));
    // Заливка — span с inline-шириной в процентах (внутри дорожки)
    const fill = spans.find(e => /^\d+(\.\d+)?%$/.test(e.style.width) && e.style.background);
    // Черта «сейчас» — абсолютно позиционированная, с left: calc(N% - 1px)
    const tick = spans.find(e => e.style.left.includes('calc('));
    // Строка прогноза — span с inline-цветом и текстом прогноза
    const line = spans.find(e => {
      const t = (e.textContent ?? '').trim();
      return e.style.color !== ''
        && (t.startsWith('≈') && t.includes('к сбросу')
          || t.startsWith('Кончится')
          || t.startsWith('Окно исчерпано — сброс')
          || t.startsWith('Прогноза пока нет')
          || t.startsWith('темп'));
    });
    const value = spans.find(e => /^\d+%$/.test((e.textContent ?? '').trim()) && e.style.fontFamily);
    // aria-label полоски краткой карточки: «…, прошло N % окна»
    const bar = spans.find(e => e.getAttribute('role') === 'progressbar');
    return {
      borderColor: getComputedStyle(card).borderTopColor,
      borderWidth: getComputedStyle(card).borderTopWidth,
      fillColor: fill ? getComputedStyle(fill).backgroundColor : null,
      fillWidth: fill?.style.width ?? null,
      tickLeft: tick?.style.left ?? null,
      tickColor: tick ? getComputedStyle(tick).backgroundColor : null,
      lineText: line ? (line.textContent ?? '').trim() : null,
      lineColor: line ? getComputedStyle(line).color : null,
      lineTitle: line?.getAttribute('title') ?? null,
      barLabel: bar ? (bar.getAttribute('aria-label') ?? '') : null,
      valueText: value ? (value.textContent ?? '').trim() : null,
      labelFound: !!labelEl,
      valueColor: value ? getComputedStyle(value).color : null,
      cardText: (card.textContent ?? '').trim(),
      tokens: {
        success: cssVar('--c-success', card), warning: cssVar('--c-warning', card),
        danger: cssVar('--c-danger', card), warningText: cssVar('--c-warning-text', card),
        dangerText: cssVar('--c-danger-text', card), muted: cssVar('--c-text-muted', card),
        heading: cssVar('--c-text-heading', card), border: cssVar('--c-border', card),
      },
    };
  }, { name, label, key });
}

async function openSpendTab(page: Page) {
  await page.goto(`${BASE}/#/models`);
  const tabBtn = page.getByRole('button', { name: 'Расход', exact: true }).first();
  await expect(tabBtn).toBeVisible({ timeout: 30_000 });
  await tabBtn.click();
  await expect(page.getByText('Квоты подписок · израсходовано', { exact: true })).toBeVisible({ timeout: 30_000 });
}

// Скриншот каждой карточки провайдера (пять состояний) — метка на карточке ставит
// разведка probeCard.
async function shotCards(page: Page, prefix: string) {
  for (const s of STATES) {
    // Метка на карточке могла слететь (перерисовка при смене ширины) — помечаем заново
    await probeCard(page, s.name, s.label, s.key);
    const el = page.locator(`[data-qa-card="${s.key}"]`).first();
    if (await el.count() === 0) { console.log('КАРТОЧКА НЕ НАЙДЕНА:', s.key); continue; }
    try {
      await el.screenshot({ path: path.join(SHOTS, `${prefix}-${s.key}.png`), timeout: 20_000, animations: 'disabled' });
    } catch (e) {
      console.log('СКРИНШОТ КАРТОЧКИ НЕ СДЕЛАН:', s.key, String(e).slice(0, 120));
    }
  }
}

async function shot(page: Page, name: string) {
  try {
    await page.screenshot({ path: path.join(SHOTS, name), fullPage: false, timeout: 20_000, animations: 'disabled' });
  } catch (e) {
    console.log('СКРИНШОТ НЕ СДЕЛАН:', name, String(e).slice(0, 120));
  }
}

// Модалка «Модели и расход»
async function modal(page: Page) {
  const m = page.locator('.cc-modal-card, .cc-sheet-card').last();
  await expect(m).toBeVisible({ timeout: 30_000 });
  return m;
}

test.beforeAll(async ({ playwright, baseURL }) => {
  request = await playwright.request.newContext({ baseURL });
  token = await (async () => {
    const r = await request.post('/api/auth/login', { data: { username: USER, password: PASS } });
    expect(r.ok(), `вход ${USER} (${r.status()})`).toBeTruthy();
    return (await r.json()).token as string;
  })();
});

test.afterAll(async () => {
  await request?.dispose();
});

test('1. Пять состояний: цвет бегунка и строки по level, черта в доле прошедшего окна', async ({ page }) => {
  const errors = collectConsoleErrors(page);
  await page.setViewportSize({ width: 1280, height: 900 });
  // Моки — до первого входа: приложение берёт список провайдеров при загрузке
  // страницы, и подмена после входа не попадает в кэш списка.
  await mockWorld(page);
  await loginAs(page, 'light');
  await openSpendTab(page);
  await page.getByRole('button', { name: 'Развёрнуто', exact: true }).click();
  await modal(page);

  expect(await waitForWindows(page), 'окна провайдеров поднялись').toBe(true);

  const probes: Record<string, Probe | null> = {};
  for (const s of STATES) {
    const p = await probeCard(page, s.name, s.label, s.key);
    console.log(`СОСТОЯНИЕ ${s.key}:`, JSON.stringify(p));
    probes[s.key] = p;
  }
  await shotCards(page, 'expanded-1280-light');
  const t = probes['qa-ok']!.tokens;

  // Норма: строка нейтральная (muted), заливка — по расходу (успех)
  expect(probes['qa-ok']!.lineColor, 'строка «в норме» — нейтральный тон').toBe(t.muted);
  expect(probes['qa-ok']!.fillColor, 'заливка «в норме» — зелёная (по расходу)').toBe(t.success);
  expect(probes['qa-ok']!.tickLeft, 'черта «в норме» — в доле прошедшего окна (60 %)').toContain('60%');

  // Впритык: жёлтый — и строка, и бегунок
  expect(probes['qa-warn']!.lineColor, 'строка «впритык» — жёлтая').toBe(t.warningText);
  expect(probes['qa-warn']!.fillColor, 'бегунок «впритык» — жёлтый').toBe(t.warning);

  // Раньше сброса: красный — и строка, и бегунок
  expect(probes['qa-risk']!.lineColor, 'строка «раньше сброса» — красная').toBe(t.dangerText);
  expect(probes['qa-risk']!.fillColor, 'бегунок «раньше сброса» — красный').toBe(t.danger);

  // Исчерпано: красный
  expect(probes['qa-over']!.lineColor, 'строка «исчерпано» — красная').toBe(t.dangerText);
  expect(probes['qa-over']!.fillColor, 'бегунок «исчерпано» — красный').toBe(t.danger);

  // Без прогноза: черты нет; в развёрнутом виде — «Прогноза пока нет» (макет, none)
  expect(probes['qa-none']!.tickLeft, 'у окна без прогноза черты нет').toBeNull();
  expect(probes['qa-none']!.lineText, 'у окна без прогноза — «Прогноза пока нет»').toContain('Прогноза пока нет');

  // Рамка карточки под тревогу не красится (у risk — обычная рамка)
  expect(probes['qa-risk']!.borderColor, 'рамка карточки с тревожным окном не красная').not.toBe(t.danger);
  expect(probes['qa-risk']!.borderColor, 'рамка карточки с тревожным окном не жёлтая').not.toBe(t.warning);
  expect(probes['qa-risk']!.borderColor, 'рамка карточки с тревожным окном — обычная').toBe(t.border);

  const real = errors.filter(e => !KNOWN_CONSOLE.some(re => re.test(e)));
  expect(real, 'консоль без неизвестных ошибок').toEqual([]);
});

test('2. Короткая строка в краткой карточке на 360 и 1280, полная — в развёрнутом окне и в подсказке', async ({ page }) => {
  const errors = collectConsoleErrors(page);
  await page.setViewportSize({ width: 1280, height: 900 });
  // Моки — до первого входа: приложение берёт список провайдеров при загрузке
  // страницы, и подмена после входа не попадает в кэш списка.
  await mockWorld(page);
  await loginAs(page, 'light');
  await openSpendTab(page);

  // Развёрнутый вид: полная строка прогноза под окном
  await page.getByRole('button', { name: 'Развёрнуто', exact: true }).click();
  await modal(page);
  const riskFull = new RegExp(`^Кончится ≈ .+ — за .+ до сброса · темп ≈ \\d+${NBSP}% окна$`);
  const m = page.locator('.cc-modal-card, .cc-sheet-card').last();
  await expect(m.getByText(riskFull).first()).toBeVisible({ timeout: 30_000 });
  console.log('ПОЛНАЯ СТРОКА:', await m.getByText(riskFull).first().innerText());

  // Краткая карточка: короткая строка (на любой ширине) + полная в подсказке
  await page.getByRole('button', { name: 'Компактно', exact: true }).click();
  await page.waitForTimeout(800);
  const riskShort = /^Кончится ≈ .+ — на .+ раньше сброса$/;
  const shortLine = page.getByText(riskShort).first();
  await expect(shortLine).toBeVisible({ timeout: 30_000 });
  console.log('КОРОТКАЯ СТРОКА (1280):', await shortLine.innerText());
  const title = await shortLine.evaluate(el => (el.closest('[title]') as HTMLElement | null)?.getAttribute('title') ?? '');
  console.log('ПОДСКАЗКА:', title);
  expect(title ?? '', 'в подсказке — полная строка').toMatch(riskFull);

  await shot(page, '02-compact-1280-light.png');

  // В краткой карточке у окна без прогноза строки прогноза нет (макет, none)
  await expect(page.getByText('Прогноза пока нет', { exact: false })).toHaveCount(0);

  // Черта «сейчас» в краткой карточке: перенос elapsedPct из окна в полоску, без
  // пересчёта на фронте (компактная карточка берёт долю из forecast).
  const compactOk = await probeCard(page, 'QA в норме', 'В норме', 'qa-ok');
  const compactNone = await probeCard(page, 'QA без прогноза', 'Без прогноза', 'qa-none');
  console.log('КРАТКАЯ (ok):', JSON.stringify(compactOk));
  console.log('КРАТКАЯ (none):', JSON.stringify(compactNone));
  expect(compactOk!.tickLeft, 'в краткой карточке черта стоит в доле прошедшего окна').toContain('60%');
  expect(compactOk!.barLabel ?? '', 'aria-label полоски называет долю прошедшего окна').toContain('прошло 60');
  expect(compactNone!.tickLeft, 'в краткой карточке у окна без прогноза черты нет').toBeNull();

  // Тот же короткий текст на 360
  await page.setViewportSize({ width: 360, height: 800 });
  await page.waitForTimeout(800);
  await expect(shortLine).toBeVisible({ timeout: 20_000 });
  console.log('КОРОТКАЯ СТРОКА (360):', await shortLine.innerText());
  await shot(page, '03-compact-360-light.png');
  await shotCards(page, 'compact-360-light');

  // Развёрнутый вид на 360 — полная строка
  await page.getByRole('button', { name: 'Развёрнуто', exact: true }).click();
  await page.waitForTimeout(800);
  await expect(page.locator('.cc-modal-card, .cc-sheet-card').last().getByText(riskFull).first()).toBeVisible({ timeout: 20_000 });
  await shot(page, '04-expanded-360-light.png');
  await shotCards(page, 'expanded-360-light');

  const real = errors.filter(e => !KNOWN_CONSOLE.some(re => re.test(e)));
  expect(real, 'консоль без неизвестных ошибок').toEqual([]);
});

test('3. Исчерпанное окно: «Окно исчерпано — сброс через …», нигде нет «Кончится ≈ скоро»', async ({ page }) => {
  const errors = collectConsoleErrors(page);
  await page.setViewportSize({ width: 1280, height: 900 });
  // Моки — до первого входа: приложение берёт список провайдеров при загрузке
  // страницы, и подмена после входа не попадает в кэш списка.
  await mockWorld(page);
  await loginAs(page, 'light');
  await openSpendTab(page);
  await page.getByRole('button', { name: 'Развёрнуто', exact: true }).click();
  const m = await modal(page);

  const over = new RegExp(`^Окно исчерпано — сброс через .+$`);
  await expect(m.getByText(over).first()).toBeVisible({ timeout: 30_000 });
  console.log('СТРОКА ИСЧЕРПАННОГО:', await m.getByText(over).first().innerText());

  // Нигде в модалке нет «Кончится ≈ скоро» (известный хвост прошлой приёмки)
  const body = await m.innerText();
  expect(body, 'нет «Кончится ≈ скоро»').not.toContain('Кончится ≈ скоро');
  await expect(m.getByText(/Кончится ≈ скоро/)).toHaveCount(0);

  const real = errors.filter(e => !KNOWN_CONSOLE.some(re => re.test(e)));
  expect(real, 'консоль без неизвестных ошибок').toEqual([]);
});

test('4. Сброс ↻, без переключателя оплаты, денежный прогноз — без регрессий', async ({ page }) => {
  const errors = collectConsoleErrors(page);
  await page.setViewportSize({ width: 1280, height: 900 });
  // Моки — до первого входа: приложение берёт список провайдеров при загрузке
  // страницы, и подмена после входа не попадает в кэш списка.
  await mockWorld(page);
  await loginAs(page, 'light');
  await openSpendTab(page);
  await page.getByRole('button', { name: 'Развёрнуто', exact: true }).click();
  const m = await modal(page);

  // Сброс ↻ у окон со временем сброса (развёрнутый вид)
  await expect(m.getByText(/↻/).first()).toBeVisible({ timeout: 30_000 });

  // Переключателя оплаты Claude нет
  await expect(m.getByText('Оплата Claude', { exact: false })).toHaveCount(0);
  await expect(m.getByRole('radio', { name: /API-ключ/ })).toHaveCount(0);
  await expect(m.getByRole('button', { name: 'Подписка', exact: true })).toHaveCount(0);

  const real = errors.filter(e => !KNOWN_CONSOLE.some(re => re.test(e)));
  expect(real, 'консоль без неизвестных ошибок').toEqual([]);
});

test('5. Тёмная тема: те же состояния и цвета', async ({ page }) => {
  const errors = collectConsoleErrors(page);
  await page.setViewportSize({ width: 1280, height: 900 });
  // Моки — до первого входа: приложение берёт список провайдеров при загрузке
  // страницы, и подмена после входа не попадает в кэш списка.
  await mockWorld(page);
  await loginAs(page, 'dark');
  await openSpendTab(page);
  await page.getByRole('button', { name: 'Развёрнуто', exact: true }).click();
  await modal(page);

  expect(await waitForWindows(page), 'окна провайдеров поднялись').toBe(true);

  const probes: Record<string, Probe | null> = {};
  for (const s of STATES) {
    const p = await probeCard(page, s.name, s.label, s.key);
    console.log(`ТЁМНАЯ ${s.key}:`, JSON.stringify(p));
    probes[s.key] = p;
  }
  const t = probes['qa-ok']!.tokens;
  expect(probes['qa-warn']!.fillColor, 'тёмная: бегунок «впритык» — жёлтый').toBe(t.warning);
  expect(probes['qa-warn']!.lineColor, 'тёмная: строка «впритык» — жёлтая').toBe(t.warningText);
  expect(probes['qa-risk']!.fillColor, 'тёмная: бегунок «раньше сброса» — красный').toBe(t.danger);
  expect(probes['qa-risk']!.lineColor, 'тёмная: строка «раньше сброса» — красная').toBe(t.dangerText);
  expect(probes['qa-over']!.lineColor, 'тёмная: строка «исчерпано» — красная').toBe(t.dangerText);
  expect(probes['qa-none']!.tickLeft, 'тёмная: у окна без прогноза черты нет').toBeNull();

  await shot(page, '05-expanded-1280-dark.png');
  await shotCards(page, 'expanded-1280-dark');
  await page.getByRole('button', { name: 'Компактно', exact: true }).click();
  await page.waitForTimeout(800);
  await shot(page, '06-compact-1280-dark.png');
  await shotCards(page, 'compact-1280-dark');
  await page.setViewportSize({ width: 360, height: 800 });
  await page.waitForTimeout(800);
  await shot(page, '07-compact-360-dark.png');
  await shotCards(page, 'compact-360-dark');
  await page.getByRole('button', { name: 'Развёрнуто', exact: true }).click();
  await page.waitForTimeout(800);
  await shotCards(page, 'expanded-360-dark');

  const real = errors.filter(e => !KNOWN_CONSOLE.some(re => re.test(e)));
  expect(real, 'консоль без неизвестных ошибок').toEqual([]);
});
