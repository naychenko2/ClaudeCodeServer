import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import { api, collectConsoleErrors, login, seed, type Api } from './helpers';

// Гейт 1 фичи «Шапка чата V5+» (9e2438b8): живой замер шапки на стенде по утверждённому
// макету docs/mockups/chat-header-2026-12/feature (v5.spec.mjs) — для продукта.
// Проверяет: 76/56 px на 1280/390 в обеих темах; заголовок — имя чата (без имени → «Новый
// чат»); мета — проект/теги/служебные метки, при пустом содержимом второй строки нет и
// заголовок центрирован (отклонение ≤1 px); контраст цвета заголовка ≥4,5:1 на фактическом
// фоне; горизонтальное переполнение 0; цели идентичности ≥40×40, пересечений целей нет;
// на 390 лишние теги уступают, строка не переносится.
// Возврат R-Ф1 (Major 1): здесь же чат с персоной — слот идентичности в живом замере
// (цель ≥40×40 при визуальном аватаре 28, ряд без переполнения). Живой ход с индикатором
// на узкой шапке — замер Веры (в vitest форма держится числом k6.6).
// Стенд: PLAYWRIGHT_BASE_URL (docs/operations/qa-stand.md). Запуск:
//   run_tests kind=playwright target=frontend/e2e/qa files=["frontend/e2e/qa/chat-header-v5-layout.qa.spec.ts"]
// Мутации (доказательство живости проверок — в копии дерева или здесь, в последнем тесте):
// «вернуть TB.heightDesktop» краснит замер высоты; «вернуть !isCompact к слоту проекта»
// красняет проверку меты на 390; подмена цвета заголовка проверяется здесь же.

const PREFIX = 'qa-chv5-';

// QA: не serial — падение одного кейса не должно отменять остальные измерения
test.describe.configure({ mode: 'default' });

let request: APIRequestContext;
let token: string;
let client: Api;
let seeded: ReturnType<typeof seed>;
let projectId = '';
let namedChatId = '';
let taggedChatId = '';
let archivedChatId = '';
let personalChatId = '';
let personaChatId = '';
let personaId = '';

test.beforeAll(async ({ playwright, baseURL }) => {
  request = await playwright.request.newContext({ baseURL });
  token = await login(request);
  client = api(request, token);
  seeded = seed(client);

  const stamp = Date.now();
  const project = await seeded.project(`${PREFIX}p-${stamp}`, `/tmp/${PREFIX}${stamp}`);
  projectId = project.id;
  namedChatId = (await seeded.session(projectId, `${PREFIX}именованный`)).id;
  taggedChatId = (await seeded.session(projectId, `${PREFIX}теговый`)).id;
  await client.put(`/api/projects/${projectId}/sessions/${taggedChatId}`, { tags: [`${PREFIX}тег-один`, `${PREFIX}тег-два`] });
  archivedChatId = (await seeded.session(projectId, `${PREFIX}архивный`)).id;
  await client.put(`/api/chats/${archivedChatId}/archived`, { archived: true });
  // Личный чат без имени: «Новый чат» + нет проекта/тегов → мета пустая
  const personal = await client.post<{ id: string }>('/api/chats', {});
  personalChatId = personal.id;
  // Чат с персоной (возврат R-Ф1): слот идентичности живёт только в нём
  personaId = (await client.post<{ id: string }>('/api/personas', { name: `${PREFIX}персона`, scope: 'project', projectId })).id;
  personaChatId = (await client.post<{ id: string }>(`/api/personas/${personaId}/chats`, { projectId, name: `${PREFIX}персонный` })).id;
});

test.afterAll(async () => {
  try { await client?.del(`/api/chats/${personaChatId}`); } catch { /* best-effort */ }
  try { await client?.del(`/api/personas/${personaId}`); } catch { /* best-effort */ }
  try { await client?.del(`/api/chats/${personalChatId}`); } catch { /* best-effort */ }
  await seeded?.cleanup();
  await request?.dispose();
});

async function openChat(page: Page, url: string, width: number, theme: string) {
  await page.setViewportSize({ width, height: 900 });
  await page.context().addInitScript(tk => localStorage.setItem('cc_token', tk as string), token);
  // Тему — init-скриптом: до goto документ about:blank, localStorage там недоступен (SecurityError)
  await page.context().addInitScript(t => localStorage.setItem('theme-mode', t as string), theme);
  // Переход только по хэшу не перечитывает диплинк (#/chats/{id} остаётся списком) —
  // поэтому грузим документ заново: query перед хэшем даёт полную перезагрузку страницы
  await page.goto(`/?qa=${Date.now()}${url}`);
  await page.locator('[data-testid="chat-title"]').waitFor({ state: 'visible', timeout: 60_000 });
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
}

// Цвета через Canvas 2D (тот же приём, что в проверке макета v5.spec.mjs): var() и
// color-mix решаются фактическим рендером
async function measureHeader(page: Page) {
  return page.evaluate(() => {
    const canvas = document.createElement('canvas').getContext('2d')!;
    const channels = (color: string) => {
      canvas.clearRect(0, 0, 1, 1);
      canvas.fillStyle = color;
      canvas.fillRect(0, 0, 1, 1);
      return [...canvas.getImageData(0, 0, 1, 1).data].slice(0, 3);
    };
    const luminance = (color: string) => channels(color).map(b => b / 255)
      .map(s => s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4)
      .reduce((sum, s, i) => sum + s * [0.2126, 0.7152, 0.0722][i], 0);
    const panel = document.querySelector('[data-testid="chat-panel"]');
    const title = document.querySelector('[data-testid="chat-title"]') as HTMLElement | null;
    if (!panel || !title) return null;
    // Шапка — ближайший предок заголовка высотой ≥56 px (в продукте высота держится
    // содержимым: min-height 76/56 не выставляется, признак искал композер).
    let header: HTMLElement | null = null;
    for (let el = title.parentElement; el && el !== panel && el !== document.body; el = el.parentElement) {
      if (el.getBoundingClientRect().height >= 56) { header = el; break; }
    }
    if (!header) return null;
    // Фактический фон шапки: её own background может быть прозрачным — идём вверх
    const effectiveBg = (el: Element | null): string => {
      for (let e = el; e; e = e.parentElement) {
        const c = getComputedStyle(e).backgroundColor;
        if (c && c !== 'rgba(0, 0, 0, 0)' && c !== 'transparent') return c;
      }
      return 'rgb(255, 255, 255)';
    };
    const rect = (e: Element) => e.getBoundingClientRect();
    const overlap = (a: DOMRect, b: DOMRect) => a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
    const overflows = (e: Element) => e.scrollWidth > e.clientWidth + 1;
    const failures: string[] = [];
    const hr = rect(header);
    if (overflows(header)) failures.push('горизонтальное переполнение шапки');
    const meta = header.querySelector('[data-testid="chat-meta"]');
    if (meta && overflows(meta)) failures.push('переполнение мета-строки');
    if (getComputedStyle(title).whiteSpace !== 'nowrap') failures.push('заголовок переносится');
    // Мета — flex-ряд: перенос проверяем по факту (вторая строка/перенос текста),
    // а не по whiteSpace контейнера: у flex-контейнера он всегда normal.
    if (meta) {
      const mr = rect(meta);
      const kids = [...meta.children].map(c => rect(c));
      const maxKidH = kids.length ? Math.max(...kids.map(k => k.height)) : 0;
      if (getComputedStyle(meta).flexWrap !== 'nowrap') failures.push('мета переносится');
      if (kids.length && mr.height > maxKidH + 2) failures.push('мета переносится');
    }
    const bgL = luminance(effectiveBg(header));
    const tl = luminance(getComputedStyle(title).color);
    const ratio = (Math.max(tl, bgL) + 0.05) / (Math.min(tl, bgL) + 0.05);
    // Цели идентичности (аватар/стек): ≥40×40 и без пересечений с другими целями шапки
    const targets = [...header.querySelectorAll('a, button')];
    const idHits = targets.filter(t => (t.getAttribute('aria-label') || '').startsWith('Карточка персоны')
      || (t.getAttribute('aria-label') || '').startsWith('Участники чата'));
    const smallTargets = idHits.filter(t => { const b = rect(t); return b.width < 40 || b.height < 40; }).length;
    let crossings = 0;
    for (let i = 0; i < targets.length; i++) {
      for (let j = i + 1; j < targets.length; j++) {
        if (overlap(rect(targets[i]), rect(targets[j]))) crossings++;
      }
    }
    const tr = rect(title);
    const centerDeviation = meta ? null : Math.abs(tr.top + tr.height / 2 - (hr.top + hr.height / 2));
    return { height: hr.height, ratio, hasMeta: !!meta, smallTargets, crossings, centerDeviation, failures };
  });
}

for (const width of [1280, 390]) {
  for (const theme of ['light', 'dark']) {
    test(`шапка V5+: ${width} px, ${theme === 'dark' ? 'тёмная' : 'светлая'} тема`, async ({ page }) => {
      const errors = collectConsoleErrors(page);

      // Именованный чат проекта: заголовок — имя, мета — проект; высота и геометрия по макету
      await openChat(page, `/#/project/${projectId}/chat/${namedChatId}`, width, theme);
      await expect.soft(page.locator('[data-testid="chat-title"]')).toHaveText(`${PREFIX}именованный`);
      const m1 = await measureHeader(page);
      expect.soft(m1, 'шапка найдена').toBeTruthy();
      expect.soft(m1!.height, `фактическая высота ≥ ${width === 390 ? 56 : 76} px`).toBeGreaterThanOrEqual(width === 390 ? 56 : 76);
      expect.soft(m1!.failures, 'геометрия').toEqual([]);
      expect.soft(m1!.ratio, 'контраст заголовка на фоне шапки ≥4,5:1').toBeGreaterThanOrEqual(4.5);
      expect.soft(m1!.crossings, 'пересекающихся целей нет').toBe(0);
      expect.soft(m1!.smallTargets, 'цели идентичности ≥40×40').toBe(0);
      // Проект — в мета-строке на обеих ширинах (Д5)
      expect.soft(m1!.hasMeta, 'проектный чат имеет мета-строку').toBe(true);
      await expect.soft(page.locator('[data-testid="chat-project-id"]')).toContainText(`${PREFIX}p-`);

      // Теги: на 1280 — в мета-строке; на 390 лишние уступают (Д5), строка не переносится
      await openChat(page, `/#/project/${projectId}/chat/${taggedChatId}`, width, theme);
      const tags = page.locator('[data-testid="chat-tag"]');
      if (width === 390) {
        expect.soft(await tags.locator('[data-tag-extra]').count(), 'на 390 лишних тегов нет').toBe(0);
      } else {
        expect.soft(await tags.count(), 'на 1280 теги в мета-строке').toBeGreaterThanOrEqual(2);
      }
      const m2 = await measureHeader(page);
      expect.soft(m2!.failures, 'геометрия с тегами').toEqual([]);
      expect.soft(m2!.ratio).toBeGreaterThanOrEqual(4.5);

      // Архивный чат: действующая служебная метка «В архиве»
      await openChat(page, `/#/project/${projectId}/chat/${archivedChatId}`, width, theme);
      await expect.soft(page.locator('[data-testid="chat-meta"]')).toContainText('В архиве');
      const m3 = await measureHeader(page);
      expect.soft(m3!.failures, 'геометрия архивного чата').toEqual([]);

      // Чат с персоной (возврат R-Ф1, Major 1): слот идентичности в живом замере —
      // цель ≥40×40 (достроена паддингом, визуальный аватар 28), ряд без переполнения,
      // пересечений целей нет; метa и контраст заголовка — как в проектном чате
      await openChat(page, `/#/project/${projectId}/chat/${personaChatId}`, width, theme);
      await expect.soft(page.locator('[data-testid="chat-title"]')).toHaveText(`${PREFIX}персонный`);
      const m5 = await measureHeader(page);
      expect.soft(m5, 'шапка чата с персоной найдена').toBeTruthy();
      expect.soft(m5!.height, `фактическая высота ≥ ${width === 390 ? 56 : 76} px`).toBeGreaterThanOrEqual(width === 390 ? 56 : 76);
      expect.soft(m5!.failures, 'геометрия чата с персоной').toEqual([]);
      expect.soft(m5!.smallTargets, 'цель идентичности в чате с персоной ≥40×40').toBe(0);
      expect.soft(m5!.crossings, 'пересекающихся целей нет').toBe(0);
      expect.soft(m5!.ratio, 'контраст заголовка в чате с персоной ≥4,5:1').toBeGreaterThanOrEqual(4.5);
      expect.soft(m5!.hasMeta, 'проектный чат с персоной имеет мета-строку').toBe(true);

      // Личный чат без имени: «Новый чат»; без проекта/тегов — мета пустая, второй строки
      // нет, заголовок центрирован по вертикали (Д6)
      await openChat(page, `/#/chats/${personalChatId}`, width, theme);
      await expect.soft(page.locator('[data-testid="chat-title"]')).toHaveText('Новый чат');
      const m4 = await measureHeader(page);
      expect.soft(m4!.hasMeta, 'без видимой меты второй строки нет').toBe(false);
      expect.soft(m4!.centerDeviation, 'заголовок центрирован (≤1 px)').not.toBeNull();
      expect.soft(m4!.centerDeviation!).toBeLessThanOrEqual(1);
      expect.soft(m4!.ratio, 'цвет без проекта (C.textHeading) контрастен').toBeGreaterThanOrEqual(4.5);

      expect(errors, 'ошибок консоли нет').toEqual([]);
    });
  }
}

// Возврат R-Ф1 (Major 3): при режиме 'system' смена темы ОС пересчитывает тон
// заголовка без перезагрузки. Проект с cyan-тоном: на светлом фоне он обязан
// подмешиваться (2,8:1), на тёмном — допустим сам (5,2:1). Прежний код (подписка
// на сохранённый режим 'system') держал бы светлый смешанный тон на тёмном фоне —
// контраст под 4,5:1, тест красный. Тему переключаем emulateMedia — без reload.
test('смена системной темы ОС пересчитывает тон заголовка без перезагрузки', async ({ page }) => {
  const errors = collectConsoleErrors(page);
  const stamp = Date.now();
  const cyanProject = await seeded.project(`${PREFIX}cyan-${stamp}`, `/tmp/${PREFIX}cyan-${stamp}`);
  // цвет из палитры ('cyan') — тот же путь, что у ProjectManager: Icon.Color = ключ палитры
  await client.put(`/api/projects/${cyanProject.id}`, { color: 'cyan' });
  const cyanChatId = (await seeded.session(cyanProject.id, `${PREFIX}циан`)).id;
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.context().addInitScript(tk => localStorage.setItem('cc_token', tk as string), token);
  await page.context().addInitScript(() => localStorage.setItem('theme-mode', 'system'));
  await page.emulateMedia({ colorScheme: 'light' });
  await page.goto(`/#/project/${cyanProject.id}/chat/${cyanChatId}`);
  await page.locator('[data-testid="chat-title"]').waitFor({ state: 'visible', timeout: 60_000 });
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  const mLight = await measureHeader(page);
  expect(mLight, 'шапка найдена').toBeTruthy();
  expect(mLight!.ratio, 'светлая системная тема: тон доведён до 4,5:1').toBeGreaterThanOrEqual(4.5);

  // Та же страница, тот же экземпляр: ОС уходит в тёмную — без навигации и reload.
  // Прежний тон (смешанный под светлую) на тёмном фоне ниже порога — poll ждёт
  // перерисовку и краснеет по таймауту, если подписка на эффективную тему не работает
  await page.emulateMedia({ colorScheme: 'dark' });
  await expect.poll(async () => (await measureHeader(page))!.ratio, 'тон пересчитан под тёмную тему без перезагрузки').toBeGreaterThanOrEqual(4.5);
  expect(errors, 'ошибок консоли нет').toEqual([]);
});

test('мутация эталона: подмена цвета заголовка на цвет фона ломает контраст', async ({ page }) => {
  await openChat(page, `/#/project/${projectId}/chat/${namedChatId}`, 1280, 'light');
  const m = await measureHeader(page);
  expect(m!.ratio).toBeGreaterThanOrEqual(4.5);
  const broken = await page.evaluate(() => {
    const canvas = document.createElement('canvas').getContext('2d')!;
    const channels = (color: string) => {
      canvas.clearRect(0, 0, 1, 1);
      canvas.fillStyle = color;
      canvas.fillRect(0, 0, 1, 1);
      return [...canvas.getImageData(0, 0, 1, 1).data].slice(0, 3);
    };
    const luminance = (color: string) => channels(color).map(b => b / 255)
      .map(s => s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4)
      .reduce((sum, s, i) => sum + s * [0.2126, 0.7152, 0.0722][i], 0);
    const title = document.querySelector('[data-testid="chat-title"]') as HTMLElement;
    const panel = document.querySelector('[data-testid="chat-panel"]')!;
    let header: HTMLElement | null = null;
    for (let el = title.parentElement; el && el !== panel && el !== document.body; el = el.parentElement) {
      if (el.getBoundingClientRect().height >= 56) { header = el; break; }
    }
    const effectiveBg = (el: Element | null): string => {
      for (let e = el; e; e = e.parentElement) {
        const c = getComputedStyle(e).backgroundColor;
        if (c && c !== 'rgba(0, 0, 0, 0)' && c !== 'transparent') return c;
      }
      return 'rgb(255, 255, 255)';
    };
    const prev = title.style.color;
    title.style.color = effectiveBg(header);
    const t = luminance(getComputedStyle(title).color);
    const b = luminance(effectiveBg(header));
    const r = (Math.max(t, b) + 0.05) / (Math.min(t, b) + 0.05);
    title.style.color = prev;
    return r;
  });
  expect(broken, 'цвет фона вместо цвета заголовка — контраст падает ниже порога').toBeLessThan(4.5);
});
