// QA-регрессия фичи «Персоны проекта: роль и аватар от специальности» на SHA
// b6b695b1f3034435bcc9e40919d3902ac8e03603 (ветка feature/95956633-candidate).
//
// Фокус — маршруты, тронутые доработкой a8c5085a0 (вердикт 072bcdb3, 5 блокеров):
//   1. вход в «Специальности» из студии персон переключает раздел хаба;
//   2. «Разделы персоны» открывают вкладки студии и возвращают «К визитке»;
//   3. канал personaView/'automation' живой на всех трёх путях (диплинк, pending, popstate);
//   4. pending-канал с тем же id применяется всегда;
//   5. выбор персоны пишется в адрес (refresh сохраняет выбор).
// Плюс снимок 10 экранов студии в обеих темах на 360/1280 и проверка черновика/выхода
// мастера, привязок, аватара специальности (загрузка/сброс) и наследования роли.
//
// Шаг H (выдвижной рельс, М2): узкие ветки хелперов (setArea, personRow,
// openSpecialtiesFromStudio, openCreateWizard, openScreen) и мобильный сценарий
// переписаны под ящик-каталог: карман → ящик → запись; «Назад к списку» и
// studio-back в продукт не входят.
//
// Запуск: target=frontend/e2e/qa, env PLAYWRIGHT_BASE_URL=http://127.0.0.1:5601,
// E2E_USER=admin, E2E_PASS=12345 (docs/operations/qa-stand.md).
// Скриншоты — в .cc-attachments/qa-personas-<sha8>/ (вне git).

import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import { api, collectConsoleErrors, login, seed, type Api } from './helpers';

const PREFIX = 'qa-95956633-';
const SHA8 = 'b6b695b1';
const HERE = dirname(fileURLToPath(import.meta.url));
const SHOTS = resolve(HERE, `../../../.cc-attachments/qa-personas-${SHA8}`);

// Без serial: падение одной проверки не должно прятать остальные (workers=1 — и так по порядку).
test.describe.configure({ mode: 'default' });
let navCounter = 0;

let request: APIRequestContext;
let token: string;
let client: Api;
let seeded: ReturnType<typeof seed>;
let projectId: string;
let projectJson = '';
let globalPersonaId = '';
let projectPersonaId = '';
const consoleErrors: string[] = [];
const overflowFindings: string[] = [];

// 1×1 PNG: годится для загрузки аватара и кадрирования в canvas.
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

function watchErrors(page: Page, label: string) {
  const sink = collectConsoleErrors(page);
  page.on('close', () => {
    for (const line of sink) {
      // Песочница изредка теряет динамические чанки (ERR_NETWORK_CHANGED) — это не продукт.
      if (line.includes('ERR_NETWORK_CHANGED')) continue;
      consoleErrors.push(`${label}: ${line}`);
    }
  });
}

async function openApp(page: Page, hash: string) {
  // Внешний вход по адресу — всегда полной загрузкой документа: смена hash внутри уже
  // открытого приложения проходит через App.switchHubTab и не обязана сохранять под-адрес
  // (это отдельный, вне фокуса, сценарий). Уникальный query гарантирует новую загрузку.
  await page.goto(`/?qa=${++navCounter}${hash}`);
  await expect(page.locator('#root')).not.toBeEmpty();
  await expect(page.locator('body')).toContainText(/Персоны|Специальности|Мои помощники|Команда/);
}

async function setTheme(page: Page, theme: 'light' | 'dark') {
  await page.evaluate(t => localStorage.setItem('theme-mode', t), theme);
  await page.reload();
  await expect(page.locator('#root')).not.toBeEmpty();
  await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
}

async function personRow(page: Page, id: string) {
  // Мобильная ветка (шаг H, М2): список персон — выдвижной ящик; строки видны
  // только в открытом ящике, поэтому хелпер сначала открывает каталог из кармана.
  if (!isWide(page)) {
    const drawer = page.getByRole('dialog', { name: 'Каталог персон' });
    if (!(await drawer.isVisible())) {
      await page.getByRole('button', { name: 'Открыть каталог персон' }).click();
    }
    await expect(drawer).toBeVisible();
  }
  const row = page.locator(`[data-persona-id="${id}"]`);
  await expect(row.first()).toBeVisible();
  return row.first();
}

// Десктоп или мобильная ветка (шаг H: списки — выдвижные ящики, шире 640)
function isWide(page: Page): boolean {
  return (page.viewportSize()?.width ?? 1280) > 640;
}

// Область студии: по умолчанию при открытом проекте — «Команда», глобальные персоны
// видны только в области «Глобальные».
// Десктоп (шаг F, М1): области — SectionChip на шапке панели каталога; пункт меню
// несёт счётчик («Глобальные · N»), меню — портал в body (в DOM после #root), поэтому
// .last() — пункт меню, а не сам чип с его подписью.
// Мобильная ветка (шаг H, М2): области — сегменты ящика-каталога; карман
// «Открыть каталог персон» открывает ящик, сегмент переключает область,
// крестик «Закрыть каталог» убирает ящик.
async function setArea(page: Page, area: 'Глобальные' | 'Команда') {
  if (!isWide(page)) {
    await page.getByRole('button', { name: 'Открыть каталог персон' }).click();
    await page.getByRole('button', { name: area, exact: true }).first().click();
    await page.getByRole('button', { name: 'Закрыть каталог' }).click();
    return;
  }
  await page.locator('button[title="Область каталога"]').click();
  await page.getByRole('button', { name: new RegExp(`^${area}`) }).last().click();
}

// Переход в «Специальности» из студии: десктоп — меню чипа области (шаг F),
// мобильная ветка (шаг H, М2) — сегмент ящика: смена раздела переключает хаб,
// ящик размонтируется вместе с экраном.
async function openSpecialtiesFromStudio(page: Page) {
  if (!isWide(page)) {
    await page.getByRole('button', { name: 'Открыть каталог персон' }).click();
    await page.getByRole('button', { name: 'Специальности', exact: true }).first().click();
    return;
  }
  await page.locator('button[title="Область каталога"]').click();
  await page.getByRole('button', { name: /^Специальности/ }).last().click();
}

// Мастер создания: десктоп (шаг F) — закреплённая «+» в шапке панели каталога,
// мобильная ветка (шаг H, М2) — «+» строки-кармана; у обеих одна aria-label
// «Новая персона», на каждый вьюпорт приходится ровно одна.
async function openCreateWizard(page: Page) {
  await page.locator('button[aria-label="Новая персона"]').first().click();
}

async function openPersonaCard(page: Page, id: string, area: 'Глобальные' | 'Команда' = 'Глобальные') {
  await openApp(page, '#/personas');
  await setArea(page, area);
  await (await personRow(page, id)).click();
  await expect(page.getByText('Разделы персоны', { exact: true }).first()).toBeVisible();
}

// 10 экранов студии: открытие детерминированное, без зависимости от прошлого шага.
async function openScreen(page: Page, key: string) {
  switch (key) {
    case 'global-overview':
      await openApp(page, '#/personas');
      await setArea(page, 'Глобальные');
      if (!isWide(page)) {
        // Мобильная ветка (шаг H, М2): старт раздела — сам обзор, рейла больше нет.
        await expect(page.getByRole('heading', { name: 'Ваши персоны' })).toBeVisible();
        break;
      }
      await page.getByRole('button', { name: /^Обзор/ }).first().click();
      await expect(page.getByRole('heading', { name: 'Мои помощники' })).toBeVisible();
      break;
    case 'team-overview':
      await openApp(page, '#/personas');
      await setArea(page, 'Команда');
      if (!isWide(page)) {
        // Мобильная ветка (шаг H, М2): старт команды — обзор «Команда «…»».
        await expect(page.getByRole('heading', { name: /Команда «/ })).toBeVisible();
        break;
      }
      await page.getByRole('button', { name: /^Командный центр/ }).first().click();
      await expect(page.getByRole('heading', { name: /Команда «/ })).toBeVisible();
      break;
    case 'persona-card':
      await openPersonaCard(page, globalPersonaId);
      break;
    case 'bindings':
      await openPersonaCard(page, globalPersonaId);
      await page.getByRole('button', { name: 'Умения и привязки', exact: true }).click();
      await expect(page.getByTestId('studio-tab-bindings')).toHaveAttribute('aria-selected', 'true');
      break;
    case 'automation':
      await openApp(page, `#/personas/${globalPersonaId}/automation`);
      await expect(page.getByTestId('automation-tab')).toBeVisible();
      break;
    case 'memory':
      await openPersonaCard(page, globalPersonaId);
      await page.getByRole('button', { name: 'Личная память', exact: true }).click();
      await expect(page.getByTestId('memory-tab')).toBeVisible();
      break;
    case 'tasks':
      await openPersonaCard(page, globalPersonaId);
      await page.getByRole('button', { name: 'Задачи', exact: true }).first().click();
      await expect(page.getByTestId('tasks-tab')).toBeVisible();
      break;
    case 'specialties-catalog':
      await openApp(page, '#/specialties');
      if (!isWide(page)) {
        // Мобильная ветка (шаг H, М2): список — ящик-каталог из кармана.
        await page.getByRole('button', { name: 'Открыть каталог специальностей', exact: true }).click();
        await expect(page.getByRole('dialog', { name: /Каталог/ })).toBeVisible();
        break;
      }
      await expect(page.locator('[aria-label="Каталог специальностей"]')).toBeVisible();
      break;
    case 'specialty-profile':
      await openApp(page, '#/specialties/designer');
      await expect(page.getByRole('heading', { name: 'Дизайнер', exact: true })).toBeVisible();
      break;
    case 'wizard':
      await openApp(page, '#/personas');
      await openCreateWizard(page);
      await expect(page.getByText('С чего начнём?', { exact: true })).toBeVisible();
      break;
    default:
      throw new Error(`Неизвестный экран ${key}`);
  }
}

const SCREENS = [
  'global-overview', 'team-overview', 'persona-card', 'bindings', 'automation',
  'memory', 'tasks', 'specialties-catalog', 'specialty-profile', 'wizard',
];

test.beforeAll(async ({ playwright, baseURL }) => {
  mkdirSync(SHOTS, { recursive: true });
  request = await playwright.request.newContext({ baseURL });
  token = await login(request);
  client = api(request, token);
  seeded = seed(client);

  const stamp = Date.now();
  const project = await seeded.project(`${PREFIX}p-${stamp}`, `/tmp/${PREFIX}${stamp}`);
  projectId = project.id;
  await seeded.session(projectId, `${PREFIX}chat-${stamp}`);

  // Глобальная персона со специальностью «Дизайнер» и проектная — «Планировщик»:
  // у проектной роль и картинка наследуются от специальности (эпик 95956633).
  const globalPersona = await client.post<{ id: string }>('/api/personas', {
    name: 'Светлана', scope: 'global', specialty: 'designer', color: 'orange',
  });
  globalPersonaId = globalPersona.id;
  const projectPersona = await client.post<{ id: string }>('/api/personas', {
    name: 'Илья', scope: 'project', projectId, specialty: 'planner',
  });
  projectPersonaId = projectPersona.id;

  // Объект проекта — в localStorage cc_open_project: без него вкладка «Команда» пуста.
  const projects = await client.get<Array<{ id: string }>>('/api/projects');
  projectJson = JSON.stringify(projects.find(p => p.id === projectId)!);
});

test.afterAll(async () => {
  // Порядок: персоны → проект/сессия (seed чистит в обратном порядке).
  for (const id of [projectPersonaId, globalPersonaId].filter(Boolean)) {
    try { await client.del(`/api/personas/${id}`); } catch { /* уборка best-effort */ }
  }
  await seeded?.cleanup();
  await request?.dispose();
});

test.beforeEach(async ({ context }) => {
  await context.addInitScript(({ tk, pj }) => {
    localStorage.setItem('cc_token', tk);
    localStorage.setItem('cc_open_project', pj);
  }, { tk: token, pj: projectJson });
});

test('п.1: «Специальности» из студии переключают раздел и открывают профиль роли', async ({ page }) => {
  watchErrors(page, 'п.1');
  await openApp(page, '#/personas');
  await expect(page.locator('aside[aria-label="Каталог персон"]')).toBeVisible();

  // Чип области студии «Специальности» (шаг F) — реальный переключатель раздела хаба.
  await openSpecialtiesFromStudio(page);
  await expect(page.locator('[aria-label="Каталог специальностей"]')).toBeVisible();
  await expect(page).toHaveURL(/#\/specialties$/);
  await expect(page.locator('aside[aria-label="Каталог персон"]')).toHaveCount(0);

  // Строка каталога открывает профиль роли и пишется в адрес.
  await page.locator('[data-testid="specialty-row"][data-key="designer"]').click();
  await expect(page).toHaveURL(/#\/specialties\/designer$/);
  await expect(page.getByRole('heading', { name: 'Дизайнер', exact: true })).toBeVisible();

  // Возврат в «Персоны» — вкладкой хаба.
  await page.getByRole('button', { name: 'Персоны', exact: true }).click();
  await expect(page.locator('aside[aria-label="Каталог персон"]')).toBeVisible();
  await expect(page).toHaveURL(/#\/personas/);
});

test('п.1б: мостик «Специальность» визитки ведёт в профиль роли, как и из студии', async ({ page }) => {
  watchErrors(page, 'п.1б');
  await openPersonaCard(page, globalPersonaId);
  await page.getByTestId('profile-specialty').click();
  await expect(page.locator('[aria-label="Каталог специальностей"]')).toBeVisible();
  await expect(page).toHaveURL(/#\/specialties\/designer$/);
  await expect(page.getByRole('heading', { name: 'Дизайнер', exact: true })).toBeVisible();
});

test('п.2: «Разделы персоны» открывают вкладки студии, «К визитке» возвращает', async ({ page }) => {
  watchErrors(page, 'п.2');
  await openPersonaCard(page, globalPersonaId);
  await expect(page).toHaveURL(new RegExp(`#/personas/${globalPersonaId}$`));

  for (const [label, tabId, panel] of [
    ['Умения и привязки', 'studio-tab-bindings', null],
    ['Проактивность', 'studio-tab-automation', 'automation-tab'],
    ['Личная память', 'studio-tab-memory', 'memory-tab'],
    ['Задачи', 'studio-tab-tasks', 'tasks-tab'],
  ] as const) {
    await page.getByRole('button', { name: label, exact: true }).first().click();
    await expect(page.getByTestId(tabId), `${label}: вкладка активна`).toHaveAttribute('aria-selected', 'true');
    if (panel) await expect(page.getByTestId(panel), `${label}: панель видна`).toBeVisible();
    // «К визитке» на десктопе возвращает карточку.
    await page.getByRole('button', { name: 'К визитке персоны' }).click();
    await expect(page.getByText('Разделы персоны', { exact: true }).first()).toBeVisible();
    await expect(page.getByTestId('studio-tabs')).toHaveCount(0);
  }
});

test('п.3: /automation живёт в диплинке и переживает refresh', async ({ page }) => {
  watchErrors(page, 'п.3');
  await openApp(page, `#/personas/${globalPersonaId}/automation`);
  await expect(page.getByTestId('studio-tab-automation')).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByTestId('automation-tab')).toBeVisible();

  await page.reload();
  await expect(page.getByTestId('studio-tab-automation')).toHaveAttribute('aria-selected', 'true');
  await expect(page).toHaveURL(new RegExp(`#/personas/${globalPersonaId}/automation$`));
});

test('п.4: pending-канал с тем же id применяется всегда (вкладка меняется)', async ({ page }) => {
  watchErrors(page, 'п.4');
  await openPersonaCard(page, globalPersonaId);
  // Визитка: вкладок нет.
  await expect(page.getByTestId('studio-tabs')).toHaveCount(0);

  await page.evaluate(id => {
    sessionStorage.setItem('cc_pending_persona_id', id);
    sessionStorage.setItem('cc_pending_persona_view', 'automation');
    window.dispatchEvent(new Event('cc-open-persona'));
  }, globalPersonaId);

  await expect(page.getByTestId('studio-tab-automation')).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByTestId('automation-tab')).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`#/personas/${globalPersonaId}/automation$`));
});

test('п.5: выбор персоны пишется в адрес, refresh и «назад» его сохраняют', async ({ page }) => {
  watchErrors(page, 'п.5');
  await openApp(page, '#/personas');
  await setArea(page, 'Глобальные');

  await (await personRow(page, globalPersonaId)).click();
  await expect(page).toHaveURL(new RegExp(`#/personas/${globalPersonaId}$`));
  await page.reload();
  await expect(page.getByText('Разделы персоны', { exact: true }).first()).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`#/personas/${globalPersonaId}$`));

  // Второй выбор и «назад/вперёд» браузера восстанавливают персону из снимка.
  await setArea(page, 'Команда');
  await (await personRow(page, projectPersonaId)).click();
  await expect(page).toHaveURL(new RegExp(`#/personas/${projectPersonaId}$`));
  await expect(page.getByRole('heading', { name: 'Планировщик', exact: true })).toBeVisible();

  await page.goBack();
  await expect(page).toHaveURL(new RegExp(`#/personas/${globalPersonaId}$`));
  await expect(page.getByTestId('profile-specialty')).toContainText('Дизайнер');
  await page.goForward();
  await expect(page).toHaveURL(new RegExp(`#/personas/${projectPersonaId}$`));
  await expect(page.getByRole('heading', { name: 'Планировщик', exact: true })).toBeVisible();
});

test('мобила 390: вход в персону через ящик-каталог; возврат через строку «Обзор»', async ({ page }) => {
  watchErrors(page, 'mobile');
  await page.setViewportSize({ width: 390, height: 844 });
  await openApp(page, '#/personas');
  // Старт не пустой: обзор раздела (шаг H, М2). При открытом проекте (cc_open_project
  // в beforeAll) область по умолчанию «Команда» — стартовый экран обзора команды
  // «Команда «…»», а не «Ваши персоны» (дефект 7107c98b: ожидание поправлено
  // на фактическое поведение; «Ваши персоны» — старт области «Глобальные»).
  await expect(page.getByRole('heading', { name: /Команда «/ })).toBeVisible();

  await setArea(page, 'Глобальные');
  // Хелпер строки сам открывает ящик из кармана; тап закрывает ящик и открывает запись.
  await (await personRow(page, globalPersonaId)).click();
  await expect(page.getByText('Разделы персоны', { exact: true }).first()).toBeVisible();
  await expect(page.getByRole('dialog', { name: 'Каталог персон' })).toHaveCount(0);

  await page.getByRole('button', { name: 'Проактивность', exact: true }).click();
  await expect(page.getByTestId('automation-tab')).toBeVisible();
  // «Назад к списку» и studio-back ушли (шаг H): возврат — строка «Обзор» ящика.
  await page.getByRole('button', { name: 'Открыть каталог персон' }).click();
  await page.getByRole('button', { name: /^Обзор/ }).first().click();
  await expect(page.getByRole('heading', { name: 'Ваши персоны' })).toBeVisible();

  await openApp(page, '#/specialties/designer');
  await expect(page.getByRole('heading', { name: 'Дизайнер', exact: true })).toBeVisible();
  // Возврат к каталогу специальностей — через карман-ящик.
  await page.getByRole('button', { name: 'Открыть каталог специальностей', exact: true }).click();
  await page.getByRole('button', { name: /^Обзор/ }).first().click();
  await expect(page.getByRole('heading', { name: /Ваши специальности/ })).toBeVisible();
});

test('10 экранов × обе темы × 360/1280: нет горизонтального переполнения, скриншоты', async ({ page }) => {
  watchErrors(page, 'screens');
  for (const theme of ['light', 'dark'] as const) {
    for (const width of [360, 1280]) {
      await page.setViewportSize({ width, height: width === 360 ? 800 : 900 });
      await openApp(page, '#/personas');
      await setTheme(page, theme);
      for (const screen of SCREENS) {
        await openScreen(page, screen);
        await page.waitForTimeout(350); // догрузка панели и шрифтов
        const over = await page.evaluate(() => {
          const el = document.documentElement;
          return { scroll: el.scrollWidth, client: el.clientWidth };
        });
        if (over.scroll > over.client + 1) {
          overflowFindings.push(`${theme}/${width}/${screen}: ${over.scroll} > ${over.client}`);
        }
        await page.screenshot({
          path: resolve(SHOTS, `${width}-${theme}-${screen}.png`),
          fullPage: false,
        });
      }
    }
  }
  expect(overflowFindings, 'горизонтальное переполнение документа').toEqual([]);
});

test('мастер: черновик переживает размонтирование, выход спрашивает и очищает', async ({ page }) => {
  watchErrors(page, 'wizard');
  await openApp(page, '#/personas');
  await openCreateWizard(page);
  await expect(page.getByText('С чего начнём?', { exact: true })).toBeVisible();

  await page.getByRole('button', { name: 'Далее', exact: true }).click();
  await expect(page.getByText('Основа', { exact: true })).toBeVisible();
  const nameInput = page.getByPlaceholder('Например, Ассистент');
  await nameInput.fill('QA-черновик');
  await expect(nameInput).toHaveValue('QA-черновик');

  // Выход с правками — подтверждение; «Остаться» не выходит.
  await page.getByRole('button', { name: 'Отмена', exact: true }).click();
  await expect(page.getByText('Выйти без сохранения?')).toBeVisible();
  await page.getByRole('button', { name: 'Остаться', exact: true }).click();
  await expect(page.getByPlaceholder('Например, Ассистент')).toHaveValue('QA-черновик');

  // Перезагрузка страницы размонтирует мастер, черновик поднимается при повторном входе.
  await page.reload();
  await openApp(page, '#/personas');
  await openCreateWizard(page);
  await expect(page.getByText('Основа', { exact: true })).toBeVisible();
  await expect(page.getByPlaceholder('Например, Ассистент')).toHaveValue('QA-черновик');

  // Выход с подтверждением чистит черновик.
  await page.getByRole('button', { name: 'Отмена', exact: true }).click();
  await expect(page.getByText('Выйти без сохранения?')).toBeVisible();
  await page.getByRole('button', { name: 'Выйти', exact: true }).click();
  await expect(page.getByText('С чего начнём?', { exact: true })).toHaveCount(0);
  const draftKeys = await page.evaluate(() =>
    Object.keys(sessionStorage).filter(k => k.startsWith('cc_persona_wizard')));
  expect(draftKeys, 'черновик мастера очищен').toEqual([]);
});

test('аватар специальности: загрузка с кропом, переопределение и сброс', async ({ page }) => {
  watchErrors(page, 'avatar');
  await openApp(page, '#/specialties');
  await page.locator('[data-testid="specialty-row"][data-key="planner"]').click();
  await expect(page.getByRole('heading', { name: 'Планировщик', exact: true })).toBeVisible();
  await page.getByTestId('avatar-camera').click();

  await expect(page.getByRole('heading', { name: 'Картинка специальности' })).toBeVisible();
  await expect(page.getByTestId('avatar-file-input')).toHaveCount(1);
  await expect(page.getByTestId('avatar-generate')).toBeVisible();

  // Файл → окно кадрирования → «Применить» → своя картинка с ?v=<file>.
  await page.getByTestId('avatar-file-input').setInputFiles({
    name: 'qa-avatar.png', mimeType: 'image/png', buffer: TINY_PNG,
  });
  await expect(page.getByRole('heading', { name: 'Кадрирование новой картинки' })).toBeVisible();
  await page.getByRole('button', { name: 'Применить', exact: true }).click();
  await expect(page.getByText(/Своя картинка/).first()).toBeVisible({ timeout: 20_000 });
  await expect(page.getByTestId('avatar-reset')).toBeVisible();

  // Сброс к штатной картинке комплекта.
  await page.getByTestId('avatar-reset').click();
  await expect(page.getByText(/Штатная картинка комплекта/).first()).toBeVisible({ timeout: 20_000 });
  await page.getByTestId('avatar-close').click();
  await expect(page.getByText('Своя (админ-переопределение)')).toHaveCount(0);
});

test('наследование: проектная персона показывает роль специальности, глобальная — свою карточку', async ({ page }) => {
  watchErrors(page, 'inherit');
  // Проектная персона «Илья» без явной роли: роль пришла от специальности «Планировщик».
  await openPersonaCard(page, projectPersonaId, 'Команда');
  await expect(page.getByRole('heading', { name: 'Планировщик', exact: true })).toBeVisible();
  await expect(page.getByTestId('profile-specialty')).toContainText('Планировщик');

  // В команде проекта та же персона — с унаследованной ролью.
  await openApp(page, '#/personas');
  await setArea(page, 'Команда');
  await expect(page.getByRole('heading', { name: /Команда «/ })).toBeVisible();
  await expect(page.locator(`[data-persona-id="${projectPersonaId}"]`).first()).toContainText('Планировщик');

  // Глобальная персона роль не наследует, но специальность в карточке видна.
  await openPersonaCard(page, globalPersonaId);
  await expect(page.getByTestId('profile-specialty')).toContainText('Дизайнер');
});

test('консоль: за весь прогон нет ошибок страницы', async () => {
  expect(consoleErrors, 'ошибки консоли/страницы').toEqual([]);
});
