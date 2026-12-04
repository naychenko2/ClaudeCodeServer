import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import { api, collectConsoleErrors, login, type Api } from './helpers';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// Вера · QA-3 «Шапка чата V5+» (задача 65e5f182) — адресный повтор QA-2 3a536185 на итоговой сборке.
// Кандидат: 5b3a2734d (HEAD feat/chat-header-v5), включает f7314d496 (дефекты 1c63b3de, c0dd443f)
// и 5b3a2734d (дефект 43063f0a).
//
// Этот спек мерит ТОЛЬКО три отклонения и два риска из ревью Ф1:
//   q1 · 1c63b3de — связанный чат на 1280 (обе темы): высота блока + построчная разбивка —
//        что держит лишние px (гипотеза правки «lineHeight 1» проверяется замером, не кодом);
//   q2 · 43063f0a — 390/360, обе темы: группа и активный ход — 56 px; метрика мета-строки
//        с индикатором фиксируется (хвост «причина не названа»);
//   q3 · c0dd443f — переключатель «1/N ›» на 390: цель ≥40×40, соседняя ссылка не уменьшена
//        и не пересечена; высота шапки в этом чате зафиксирована;
//   q4 · риск Ф1-1: тач-цель стека группы не сдвинута правкой 5b3a2734d и остаётся ≥40×40;
//   q5 · риск Ф1-2: при активном ходе содержимое не выходит за 56 (бокс индикатора внутри
//        мета-строки, строка одна);
//   q6 · регресс e20cf9d5: «Назад» и аватар 40×40, пересечение 0.
// Регресс прочего (состояния кромки, переименование, ключевой чат) — прогон
// chat-header-v5-qa2.qa.spec.ts отдельным прогоном, здесь не переоткрывается.
//
// Фикстура — та же, что у QA-2 (.qa/chat-header-v5-qa2-fixture.py → .json), не ослаблена;
// живой ход — мок-движок audit-mock-engine.mjs (:18111), провайдер «qam», модель qa-mock-model.
// Видимость = ненулевой бокс и elementFromPoint по центру (кромка pointer-events:none — по боксу).

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, '../../..');
const OUT = resolve(REPO, '.cc-attachments/qa-chat-header-v5-qa3');
const FIXTURE_PATH = resolve(HERE, '../../../.qa/chat-header-v5-qa2-fixture.json');
if (!existsSync(FIXTURE_PATH)) {
  throw new Error(`Нет фикстуры ${FIXTURE_PATH}: python3 .qa/chat-header-v5-qa2-fixture.py create|patch …`);
}
const FIXTURE = JSON.parse(readFileSync(FIXTURE_PATH, 'utf8'));
const MOCK = 'http://127.0.0.1:18111';
const MOCK_MODEL = 'qa-mock-model';

const DESKTOP = { width: 1280, height: 900 };
const W390 = { width: 390, height: 844 };
const W360 = { width: 360, height: 780 };

const measurements: Record<string, unknown> = {};
const record = (key: string, value: unknown) => { measurements[key] = value; console.log(key, JSON.stringify(value)); };

let request: APIRequestContext;
let mockApi: APIRequestContext;
let token: string;
let client: Api;
let created: Array<() => Promise<unknown>> = [];

// mode default: падение одного сценария не должно прятать замеры остальных
test.describe.configure({ mode: 'default' });

test.beforeAll(async ({ playwright, baseURL }) => {
  request = await playwright.request.newContext({ baseURL });
  mockApi = await playwright.request.newContext({ baseURL: MOCK });
  token = await login(request);
  client = api(request, token);
  mkdirSync(OUT, { recursive: true });
});

test.afterAll(async () => {
  try { await mockApi?.post('/mock/hold', { data: { on: false } }); await mockApi?.post('/mock/release', {}); } catch { /* мок мог быть остановлен */ }
  try { writeFileSync(resolve(OUT, 'measurements.json'), JSON.stringify(measurements, null, 2)); } catch { /* протокол не критерий */ }
  for (const undo of created.reverse()) { try { await undo(); } catch { /* best-effort */ } }
  await request?.dispose();
  await mockApi?.dispose();
});

async function openChat(page: Page, chatId: string, vp: { width: number; height: number }, theme: 'light' | 'dark', personal = false) {
  await page.setViewportSize(vp);
  await page.addInitScript(t => localStorage.setItem('cc_token', t as string), token);
  await page.addInitScript(t => localStorage.setItem('theme-mode', t as string), theme);
  // переход только по хэшу не перечитывает диплинк — грузим документ заново
  await page.goto(`/?qa=${Date.now()}/${personal ? '#/chats/' : `#/project/${FIXTURE.projectId}/chat/`}${chatId}`);
  await page.locator('[data-testid="chat-title"]').waitFor({ state: 'visible', timeout: 60_000 });
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  for (const btn of await page.locator('[data-testid="toast"] button[title="Закрыть"]').all()) {
    await btn.click().catch(() => undefined);
  }
}

type Box = { x: number; y: number; w: number; h: number };
const boxOf = (r: { x: number; y: number; width: number; height: number }): Box =>
  ({ x: Math.round(r.x * 10) / 10, y: Math.round(r.y * 10) / 10, w: Math.round(r.width * 10) / 10, h: Math.round(r.height * 10) / 10 });
const overlap2 = (a: Box, b: Box): { ox: number; oy: number } => ({
  ox: Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)),
  oy: Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y)),
});

// Замер шапки + построчная разбивка: сам шапка и все её потомки с ненулевым боксом —
// бокс и computed-стили, чтобы видеть, ЧТО держит высоту (для 1c63b3de гипотеза правки
// «lineHeight 1» проверяется фактом раскладки, а не наличием стиля).
async function headerTree(page: Page) {
  return page.evaluate(() => {
    const panel = document.querySelector('[data-testid="chat-panel"]');
    const title = document.querySelector('[data-testid="chat-title"]') as HTMLElement | null;
    if (!panel || !title) return null;
    let header: HTMLElement | null = null;
    for (let el = title.parentElement; el && el !== panel && el !== document.body; el = el.parentElement) {
      const h = el.getBoundingClientRect().height;
      if (h <= 200 && (!header || h > header.getBoundingClientRect().height)) header = el;
    }
    if (!header) return null;
    const rect = (e: Element) => e.getBoundingClientRect();
    const boxOf = (r: { x: number; y: number; width: number; height: number }) =>
      ({ x: Math.round(r.x * 10) / 10, y: Math.round(r.y * 10) / 10, w: Math.round(r.width * 10) / 10, h: Math.round(r.height * 10) / 10 });
    const rows: Array<Box & { tag: string; testid: string; label: string; text: string; style: Record<string, string> }> = [];
    for (const el of Array.from(header.querySelectorAll<HTMLElement>('*'))) {
      const r = rect(el);
      // держатели высоты: всё в поддереве шапки с боксом выше текстовой строки (14.5 px);
      // по цепочке контейнеров видно, какой из них реально держит строку
      if (r.width < 1 || r.height < 14.5) continue;
      const cs = getComputedStyle(el);
      rows.push({
        ...boxOf(r),
        tag: el.tagName.toLowerCase(),
        testid: el.getAttribute('data-testid') ?? '',
        label: (el.getAttribute('aria-label') ?? el.getAttribute('title') ?? '').slice(0, 40),
        text: (el.textContent ?? '').trim().slice(0, 40),
        style: {
          height: cs.height, minH: cs.minHeight, pad: cs.padding, margin: cs.margin,
          lh: cs.lineHeight, fs: cs.fontSize, display: cs.display, align: cs.alignItems,
        },
      });
    }
    const pick = (sel: string) => {
      const el = header!.querySelector(sel) as HTMLElement | null;
      if (!el) return null;
      const cs = getComputedStyle(el);
      return { ...boxOf(rect(el)), style: { height: cs.height, minH: cs.minHeight, pad: cs.padding, margin: cs.margin, lh: cs.lineHeight, fs: cs.fontSize } };
    };
    return {
      height: Math.round(rect(header).height * 10) / 10,
      width: Math.round(rect(header).width * 10) / 10,
      headerStyle: { height: getComputedStyle(header).height, minH: getComputedStyle(header).minHeight, pad: getComputedStyle(header).padding },
      meta: pick('[data-testid="chat-meta"]'),
      link: pick('[data-testid="feature-chat-link"]'),
      cycle: pick('[data-testid="feature-chat-cycle"]'),
      linkSlot: pick('[data-testid="feature-chat-link-slot"]'),
      edge: pick('[data-testid="chat-feature-edge"]'),
      title: pick('[data-testid="chat-title"]'),
      rows,
    };
  });
}

// Интерактивные цели шапки (тот же селектор, что QA-2) — для пересечений и «<40 нет».
async function controls(page: Page) {
  return page.evaluate(() => {
    const boxOf = (r: { x: number; y: number; width: number; height: number }) =>
      ({ x: Math.round(r.x * 10) / 10, y: Math.round(r.y * 10) / 10, w: Math.round(r.width * 10) / 10, h: Math.round(r.height * 10) / 10 });
    const visible = (el: Element) => {
      const r = el.getBoundingClientRect();
      if (r.width < 1 || r.height < 1) return false;
      const s = getComputedStyle(el);
      return s.display !== 'none' && s.visibility !== 'hidden' && Number(s.opacity) > 0;
    };
    return Array.from(document.querySelectorAll<HTMLElement>(
      '[data-testid="chat-panel"] header button, [data-testid="chat-panel"] [role="button"], [data-testid="chat-panel"] a'))
      .filter(visible)
      .map(el => ({
        ...boxOf(el.getBoundingClientRect()),
        label: el.getAttribute('aria-label') ?? el.getAttribute('title') ?? (el.textContent ?? '').trim().slice(0, 40),
      }));
  });
}

const realErrors = (e: string[]) => e.filter(x =>
  !/net::ERR_(NETWORK_CHANGED|ABORTED|FAILED)/.test(x) && !/Failed to load resource/.test(x));

const crossedPairs = (cs: Array<Box & { label: string }>) => {
  const crossed: string[] = [];
  for (let i = 0; i < cs.length; i++) {
    for (let j = i + 1; j < cs.length; j++) {
      const { ox, oy } = overlap2(cs[i], cs[j]);
      if (ox > 0 && oy > 0) crossed.push(`${cs[i].label} × ${cs[j].label} (${Math.round(ox * 10) / 10}×${Math.round(oy * 10) / 10})`);
    }
  }
  return crossed;
};

// ── q1 · 1c63b3de: связанный чат на 1280 — 76 или нет; что держит лишнее ──────────────────

test('q1 · 1280, обе темы: блок связанного и ключевого чата 76 + построчная разбивка связанного', async ({ page }) => {
  const errors = collectConsoleErrors(page);
  for (const theme of ['light', 'dark'] as const) {
    {
      const t = 'связанный';
      await openChat(page, FIXTURE.relChatId, DESKTOP, theme);
      const m = (await headerTree(page))!;
      record(`q1.1280.${theme}.${t}`, { шапка: m.height, headerStyle: m.headerStyle, мета: m.meta, link: m.link, linkSlot: m.linkSlot, кромка: m.edge, заголовок: m.title });
      expect.soft(m.height, `блок шапки ${t} чата 1280/${theme} = 76 px (дефект 1c63b3de)`).toBe(76);
      expect.soft(m.edge?.h, `кромка ровно 2 px (${t}, 1280/${theme})`).toBe(2);
      if (m.height !== 76) {
        // лишнее ищем по цепочке держателей: каждый бокс ≥14.5 px с его стилями
        record(`q1.1280.${theme}.${t}.разбивка`, m.rows.map(o => `${o.tag}[${o.testid || o.label || o.text}] ${o.w}×${o.h} y=${o.y} lh=${o.style.lh} fs=${o.style.fs} pad=${o.style.pad} margin=${o.style.margin}`));
      }
    }
    {
      const t = 'ключевой';
      await openChat(page, FIXTURE.keyChats.run, DESKTOP, theme);
      const m = (await headerTree(page))!;
      record(`q1.1280.${theme}.${t}`, { шапка: m.height, мета: m.meta, кромка: m.edge });
      expect.soft(m.height, `блок шапки ${t} чата 1280/${theme} = 76 px (регресс 04277468)`).toBe(76);
      expect.soft(m.edge?.h, `кромка ровно 2 px (${t}, 1280/${theme})`).toBe(2);
    }
  }
  expect(realErrors(errors), 'ошибок консоли нет').toEqual([]);
});

test('q1 · 390, обе темы: ключевой и связанный — 56', async ({ page }) => {
  const errors = collectConsoleErrors(page);
  for (const theme of ['light', 'dark'] as const) {
    for (const [kind, chatId] of [['ключевой', FIXTURE.keyChats.run], ['связанный', FIXTURE.relChatId]] as const) {
      await openChat(page, chatId, W390, theme);
      const m = (await headerTree(page))!;
      record(`q1.390.${theme}.${kind}`, { шапка: m.height, кромка: m.edge?.h });
      expect.soft(m.height, `${kind} чат 390/${theme} = 56 px`).toBe(56);
    }
  }
  expect(realErrors(errors), 'ошибок консоли нет').toEqual([]);
});

// ── q2 · 43063f0a: группа и активный ход на 390/360, обе темы — 56 ───────────────────────

test('q2 · группа 390 и 360, обе темы: шапка 56; риск Ф1: цель стека ≥40×40 и не сдвинута', async ({ page }) => {
  const errors = collectConsoleErrors(page);
  for (const vp of [W390, W360]) {
    for (const theme of ['light', 'dark'] as const) {
      await openChat(page, FIXTURE.groupChatId, vp, theme, true);
      const m = (await headerTree(page))!;
      const stack = page.locator('button[aria-label^="Участники чата"]');
      await expect.soft(stack, `стек группы есть (${vp.width}/${theme})`).toBeVisible();
      const sb = (await stack.boundingBox())!;
      const cs = await controls(page);
      const small = cs.filter(c => c.w < 40 || c.h < 40);
      const crossed = crossedPairs(cs);
      // сдвиг цели: бокс кнопки целиком внутри шапки и вертикально в еёcontent-полосе (56 px)
      const inside = sb.y >= 0 && sb.y + sb.height <= m.height + 0.5;
      record(`q2.${vp.width}.${theme}.группа`, { шапка: m.height, стек: boxOf(sb), внутриШапки: inside, целейМеньше40: small.map(c => `${c.label} ${c.w}×${c.h}`), пересечения: crossed });
      expect.soft(m.height, `шапка группы ${vp.width}/${theme} = 56 px (дефект 43063f0a)`).toBe(56);
      expect.soft(sb.width >= 40 && sb.height >= 40, `тач-цель стека ≥40×40 (${sb.width}×${sb.height})`).toBe(true);
      expect.soft(inside, `цель стека не вылезает за шапку (${vp.width}/${theme})`).toBe(true);
      expect.soft(small.map(c => `${c.label} ${c.w}×${c.h}`), 'целей <40×40 нет').toEqual([]);
      expect.soft(crossed, 'пересекающихся целей нет').toEqual([]);
    }
  }
  expect(realErrors(errors), 'ошибок консоли нет').toEqual([]);
});

test('q2 · активный ход 390 и 360, обе темы: шапка 56; риск Ф1: содержимое не выходит за 56; мета-строка зафиксирована', async ({ page }) => {
  const errors = collectConsoleErrors(page);
  const chat = await client.post<{ id: string }>(`/api/projects/${FIXTURE.projectId}/sessions`, {
    name: 'qa-chv5q3-ход для метрики', model: MOCK_MODEL, personaId: FIXTURE.personaIds[0],
  });
  created.push(() => client.del(`/api/projects/${FIXTURE.projectId}/sessions/${chat.id}`));
  await mockApi.post('/mock/hold', { data: { on: true } });
  try {
    for (const vp of [W390, W360]) {
      // один удержанный ход на ширину: light — с сообщением; dark — тот же активный ход
      // после перечитывания чата (состояние хода восстанавливается при открытии)
      await openChat(page, chat.id, vp, 'light');
      const composer = page.locator('textarea').first();
      await composer.waitFor({ state: 'visible', timeout: 60_000 });
      await composer.fill('Замер метрики при активном ходе');
      await page.locator('[data-composer-send]').click();
      for (const theme of ['light', 'dark'] as const) {
        if (theme === 'dark') await openChat(page, chat.id, vp, 'dark');
        const status = page.locator('[data-testid="chat-turn-status"]');
        await expect.soft(status, `индикатор хода появился (${vp.width}/${theme})`).toBeVisible({ timeout: 30_000 });
        const m = (await headerTree(page))!;
        const sb = await status.boundingBox();
        const meta = m.meta;
        const visible = !!sb && sb.width >= 10 && sb.height >= 10 &&
          await page.evaluate(([x, y]: number[]) => {
            const at = document.elementFromPoint(x, y);
            const el = document.querySelector('[data-testid="chat-turn-status"]');
            return !!at && !!el && (el === at || el.contains(at) || at.contains(el));
          }, [sb!.x + sb!.width / 2, sb!.y + sb!.height / 2]);
        // «не выходит за 56»: бокс индикатора внутри мета-строки, а строка — одна (индикатор не переносится)
        const inMeta = !!sb && !!meta && sb.y >= meta.y - 0.5 && sb.y + sb.height <= meta.y + meta.h + 0.5 && sb.x >= meta.x - 0.5 && sb.x + sb.width <= meta.x + meta.w + 0.5;
        const singleLine = !!sb && !!meta && sb.height <= meta.h + 0.5;
        record(`q2.${vp.width}.${theme}.ход`, { шапка: m.height, индикатор: sb && boxOf(sb), видим: visible, метаСтрока: meta, индикаторВМете: inMeta, строкаОдна: singleLine });
        expect.soft(m.height, `шапка при активном ходе ${vp.width}/${theme} = 56 px (дефект 43063f0a)`).toBe(56);
        expect.soft(visible, `индикатор реально виден (${vp.width}/${theme})`).toBe(true);
        expect.soft(inMeta, `индикатор внутри мета-строки, не обрезан (${vp.width}/${theme})`).toBe(true);
        expect.soft(singleLine, `нет переноса: индикатор не выше строки (${vp.width}/${theme})`).toBe(true);
        // индикатор не наезжает на имя чата (двумерное пересечение)
        const title = m.title;
        if (sb && title) {
          const { ox, oy } = overlap2(boxOf(sb), title);
          expect.soft(ox > 0 && oy > 0, `индикатор не перекрывает имя (${vp.width}/${theme}): ${ox}×${oy}`).toBe(false);
        }
        if (theme === 'dark') {
          // отпускаем ход до следующей ширины: индикатор обязан уйти
          await mockApi.post('/mock/release', {});
          await page.locator('[data-testid="chat-turn-status"]').waitFor({ state: 'detached', timeout: 60_000 }).catch(() => undefined);
          await mockApi.post('/mock/hold', { data: { on: true } });
        }
      }
    }
  } finally {
    await mockApi.post('/mock/hold', { data: { on: false } });
    await mockApi.post('/mock/release', {});
  }
  expect(realErrors(errors), 'ошибок консоли нет').toEqual([]);
});

// ── q3 · c0dd443f: переключатель «1/N ›» на 390 ───────────────────────────────────────────

test('q3 · 390: цель переключателя ≥40×40, соседняя ссылка не уменьшена и не пересечена; высота шапки зафиксирована', async ({ page }) => {
  const errors = collectConsoleErrors(page);
  await openChat(page, FIXTURE.switchChatId, W390, 'light');
  const m = (await headerTree(page))!;
  const link = page.locator('[data-testid="feature-chat-link"]');
  const cycle = page.locator('[data-testid="feature-chat-cycle"]');
  await expect.soft(link, 'тихая ссылка есть').toBeVisible();
  await expect.soft(cycle, 'переключатель есть').toBeVisible();
  const lb = (await link.boundingBox())!;
  const cb = (await cycle.boundingBox())!;
  const { ox, oy } = overlap2(boxOf(lb), boxOf(cb));
  const cs = await controls(page);
  const crossed = crossedPairs(cs);
  record('q3.390', { шапка: m.height, ссылка: boxOf(lb), переключатель: boxOf(cb), пересечениеСсылки: { ox, oy }, целейМеньше40: cs.filter(c => c.w < 40 || c.h < 40).map(c => `${c.label} ${c.w}×${c.h}`), пересеченияРяда: crossed });
  expect.soft(cb.width >= 40 && cb.height >= 40, `тач-цель переключателя ≥40×40 (${cb.width}×${cb.height}) — дефект c0dd443f`).toBe(true);
  // соседняя ссылка не уменьшена: её тач-зона тоже ≥40 по высоте и не схлопнута по ширине
  expect.soft(lb.height >= 40, `тач-зона ссылки не уменьшена (${lb.width}×${lb.height})`).toBe(true);
  expect.soft(lb.width >= 40, `ссылка не схлопнута по ширине (${lb.width})`).toBe(true);
  expect.soft(ox, `переключатель не заходит на ссылку по x: ${ox} px`).toBe(0);
  expect.soft(crossed, 'пересекающихся целей ряда нет').toEqual([]);
  expect.soft(m.height, 'высота шапки в чате двух фичей на 390').toBe(56);
  // переключатель меняет фичу без перехода
  const before = await link.getAttribute('aria-label');
  const urlBefore = page.url();
  await cycle.click();
  const after = await link.getAttribute('aria-label');
  record('q3.переключение', { до: before, после: after });
  expect.soft(after, 'переключатель меняет выбранную фичу').not.toBe(before);
  expect.soft(page.url(), 'страница не меняется').toBe(urlBefore);
  expect(realErrors(errors), 'ошибок консоли нет').toEqual([]);
});

// ── q6 · регресс e20cf9d5: «Назад» и аватар 40×40, пересечение 0 ──────────────────────────

test('q6 · 390: «Назад» и аватар персоны 40×40, пересечение 0 (регресс e20cf9d5)', async ({ page }) => {
  const errors = collectConsoleErrors(page);
  await openChat(page, FIXTURE.personaChatId, W390, 'light');
  const back = page.locator('button[title="Назад к списку"]');
  const avatar = page.locator('button[aria-label^="Карточка персоны"]');
  await expect.soft(back, 'кнопка «Назад к списку» есть').toBeVisible();
  await expect.soft(avatar, 'тач-цель аватара есть').toBeVisible();
  const bb = (await back.boundingBox())!;
  const ab = (await avatar.boundingBox())!;
  const { ox, oy } = overlap2(boxOf(bb), boxOf(ab));
  record('q6.390.цели', { back: boxOf(bb), avatar: boxOf(ab), пересечение: { ox, oy } });
  expect.soft(bb.width >= 40 && bb.height >= 40, `«Назад» ≥40×40 (${bb.width}×${bb.height})`).toBe(true);
  expect.soft(ab.width >= 40 && ab.height >= 40, `аватар ≥40×40 (${ab.width}×${ab.height})`).toBe(true);
  expect.soft(ox > 0 && oy > 0, `пересечение целей (дефект e20cf9d5): ${ox}×${oy}`).toBe(false);
  expect(realErrors(errors), 'ошибок консоли нет').toEqual([]);
});
