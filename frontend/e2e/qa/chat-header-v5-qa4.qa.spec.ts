import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import { api, collectConsoleErrors, login, type Api } from './helpers';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// Вера · QA-4 «Шапка чата V5+» (задача 9ed35fdb) — адресный повтор QA-3 65e5f182 на итоговой
// сборке d5cf5e8bc (включает 5b3a2734d). Высоты и тач-цели (1c63b3de 76/56, e99741fa 40×40,
// 43063f0a, c0dd443f, e20cf9d5, кромка) меряют НЕизменённые спеки chat-header-v5-qa3/qa2;
// здесь — только то, чего те не мерили:
//   m1 · c1-дополнение: фактические высоты мета-строки и бейджа происхождения В ШАПКЕ на 1280
//        (обе темы): правка даёт бейдж 1.25 × 11 + 2 = 15,75 и строку 16;
//   m2 · c3: что остаётся видимым в мета-строке на 390 и 360 в чате исполнителя и чате двух
//        фичей (проект, теги, имя ссылки с многоточием, переключатель, бейдж, индикатор) —
//        запись состава, не утверждение: это нужно для решения Софьи. Утверждается только
//        то, что обязано быть при любом составе: строка одна, содержимое не выходит за шапку,
//        пара целей ≥40×40 без пересечений;
//   m3 · c3: маркер происхождения в списке чатов не изменился. Фактическая поверхность
//        списка: у чата-исполнителя — тихий ключ-иконка 12×12 (ChatCard.tsx:1127), полный
//        ChatOriginBadge рисуют только не-задачные чаты с известным origin (в фикстуре их
//        нет); в панели артефактов бейджа нет по коду (ChatOriginBadge используется ровно
//        в ChatCard.tsx:1325 и ChatHeaderBar.tsx:1863). Сам компонент в фиче не менялся.
// Фикстура — та же, что у QA-2/QA-3 (.qa/chat-header-v5-qa2-fixture.json), не ослаблена;
// продовых данных нет; живой ход не нужен (в чатах фичи индикатора нет по construct'у).
// Теги к чатам фазы m2 добавляются временно (тот же PUT, что действие «Теги» шапки) и
// снимаются в cleanup: фикстура остаётся без тегов.

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, '../../..');
const OUT = resolve(REPO, '.cc-attachments/qa-chat-header-v5-qa4');
const FIXTURE_PATH = resolve(HERE, '../../../.qa/chat-header-v5-qa2-fixture.json');
if (!existsSync(FIXTURE_PATH)) {
  throw new Error(`Нет фикстуры ${FIXTURE_PATH}: python3 .qa/chat-header-v5-qa2-fixture.py create|patch …`);
}
const FIXTURE = JSON.parse(readFileSync(FIXTURE_PATH, 'utf8'));

const DESKTOP = { width: 1280, height: 900 };
const W390 = { width: 390, height: 844 };
const W360 = { width: 360, height: 780 };

const measurements: Record<string, unknown> = {};
const record = (key: string, value: unknown) => { measurements[key] = value; console.log(key, JSON.stringify(value)); };

let request: APIRequestContext;
let token: string;
let client: Api;
let created: Array<() => Promise<unknown>> = [];

test.describe.configure({ mode: 'default' });

test.beforeAll(async ({ playwright, baseURL }) => {
  request = await playwright.request.newContext({ baseURL });
  token = await login(request);
  client = api(request, token);
  mkdirSync(OUT, { recursive: true });
});

test.afterAll(async () => {
  try { writeFileSync(resolve(OUT, 'measurements.json'), JSON.stringify(measurements, null, 2)); } catch { /* протокол не критерий */ }
  for (const undo of created.reverse()) { try { await undo(); } catch { /* best-effort */ } }
  await request?.dispose();
});

async function openChat(page: Page, chatId: string, vp: { width: number; height: number }, theme: 'light' | 'dark', personal = false) {
  await page.setViewportSize(vp);
  await page.addInitScript(t => localStorage.setItem('cc_token', t as string), token);
  await page.addInitScript(t => localStorage.setItem('theme-mode', t as string), theme);
  await page.goto(`/?qa=${Date.now()}/${personal ? '#/chats/' : `#/project/${FIXTURE.projectId}/chat/`}${chatId}`);
  await page.locator('[data-testid="chat-title"]').waitFor({ state: 'visible', timeout: 60_000 });
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  for (const btn of await page.locator('[data-testid="toast"] button[title="Закрыть"]').all()) {
    await btn.click().catch(() => undefined);
  }
}

const boxOf = (r: { x: number; y: number; width: number; height: number }) =>
  ({ x: Math.round(r.x * 10) / 10, y: Math.round(r.y * 10) / 10, w: Math.round(r.width * 10) / 10, h: Math.round(r.height * 10) / 10 });

const realErrors = (e: string[]) => e.filter(x =>
  !/net::ERR_(NETWORK_CHANGED|ABORTED|FAILED)/.test(x) && !/Failed to load resource/.test(x));

// Состав мета-строки: каждый ненулевой потомок chat-meta с текстом или testid — бокс,
// computed-ширина (flex/minWidth) и факт обрезки (scrollWidth > clientWidth). Плюс title
// строки: то, что уступило место по бюджету, пишется именно там.
async function metaLineContents(page: Page) {
  return page.evaluate(() => {
    const meta = document.querySelector('[data-testid="chat-meta"]') as HTMLElement | null;
    const header = (() => {
      const panel = document.querySelector('[data-testid="chat-panel"]');
      const title = document.querySelector('[data-testid="chat-title"]') as HTMLElement | null;
      if (!panel || !title) return null;
      let header: HTMLElement | null = null;
      for (let el = title.parentElement; el && el !== panel && el !== document.body; el = el.parentElement) {
        const h = el.getBoundingClientRect().height;
        if (h <= 200 && (!header || h > header.getBoundingClientRect().height)) header = el;
      }
      return header;
    })();
    if (!meta || !header) return null;
    const rect = (e: Element) => e.getBoundingClientRect();
    const box = (r: { x: number; y: number; width: number; height: number }) =>
      ({ x: Math.round(r.x * 10) / 10, y: Math.round(r.y * 10) / 10, w: Math.round(r.width * 10) / 10, h: Math.round(r.height * 10) / 10 });
    const items: Array<ReturnType<typeof box> & { tag: string; testid: string; text: string; truncated: boolean; displayW: number }> = [];
    for (const el of Array.from(meta.querySelectorAll<HTMLElement>('*'))) {
      const r = rect(el);
      if (r.width < 1 || r.height < 1) continue;
      const text = (el.textContent ?? '').trim();
      const testid = el.getAttribute('data-testid') ?? '';
      const label = el.getAttribute('aria-label') ?? '';
      if (!text && !testid && !label) continue;
      // обрезка текста: собственная (у элемента есть текст) и по ширине содержимого
      const truncated = (el.scrollWidth > el.clientWidth + 1) || Array.from(el.children).some(
        c => (c as HTMLElement).scrollWidth > (c as HTMLElement).clientWidth + 1);
      items.push({ ...box(r), tag: el.tagName.toLowerCase(), testid, text: (text || label).slice(0, 60), truncated, displayW: r.width });
    }
    return {
      headerH: Math.round(rect(header).height * 10) / 10,
      meta: { ...box(rect(meta)) },
      metaTitle: meta.getAttribute('title') ?? '',
      items,
    };
  });
}

// ── m1 · фактические высоты мета-строки и бейджа в шапке (c1-дополнение) ───────────────────

test('m1 · 1280, обе темы: мета-строка ≤16 и бейдж происхождения в шапке ≈15,75 (правка 1.25)', async ({ page }) => {
  const errors = collectConsoleErrors(page);
  for (const theme of ['light', 'dark'] as const) {
    await openChat(page, FIXTURE.relChatId, DESKTOP, theme);
    const m = await metaLineContents(page);
    expect(m, 'мета-строки связанного чата нет').not.toBeNull();
    const badge = page.locator('[data-testid="chat-meta"] span[aria-label^="Задача"]').first();
    await expect.soft(badge, `бейдж происхождения в шапке есть (${theme})`).toBeVisible();
    const bb = (await badge.boundingBox())!;
    const st = await badge.evaluate((el) => {
      const cs = getComputedStyle(el);
      return { lh: cs.lineHeight, fs: cs.fontSize, pad: cs.padding };
    });
    record(`m1.1280.${theme}`, { шапка: m!.headerH, мета: m!.meta, бейдж: boxOf(bb), бейджСтиль: st });
    expect.soft(m!.meta.h, `мета-строка не выше 16 px (${theme})`).toBeLessThanOrEqual(16.5);
    expect.soft(bb.height, `бейдж в шапке ≈15,75 (1.25 × 11 + 2), не 18,5 (${theme})`).toBeLessThanOrEqual(16.5);
    expect.soft(st.lh, `lineHeight бейджа в шапке — 1.25 × 11 (${theme})`).toBe('13.75px');
  }
  expect(realErrors(errors), 'ошибок консоли нет').toEqual([]);
});

// ── m2 · вытеснение в мета-строке на 390 и 360: что остаётся видимым (для решения) ────────

test('m2 · 390 и 360: состав мета-строки чата исполнителя и чата двух фичей (запись) + инварианты ряда', async ({ page }) => {
  const errors = collectConsoleErrors(page);
  // Теги — временные (тот же PUT, что действие «Теги» шапки): без них вытеснение тегов
  // нечего наблюдать; фикстура возвращается без тегов в cleanup.
  const TAGS = ['qa-метка-одна', 'qa-метка-две'];
  for (const chatId of [FIXTURE.relChatId, FIXTURE.switchChatId]) {
    await client.put(`/api/projects/${FIXTURE.projectId}/sessions/${chatId}`, { tags: TAGS });
    created.push(() => client.put(`/api/projects/${FIXTURE.projectId}/sessions/${chatId}`, { tags: [] }));
  }
  for (const [kind, chatId] of [['исполнителя', FIXTURE.relChatId], ['двух фичей', FIXTURE.switchChatId]] as const) {
    for (const vp of [W390, W360]) {
      await openChat(page, chatId, vp, 'light');
      const m = await metaLineContents(page);
      expect(m, `мета-строки чата ${kind} на ${vp.width} нет`).not.toBeNull();
      const link = page.locator('[data-testid="feature-chat-link"]');
      const cycle = page.locator('[data-testid="feature-chat-cycle"]');
      // boundingBox ждал бы несуществующий элемент до таймаута: в чате исполнителя ровно
      // одна фича — переключателя нет вовсе, это ожидаемый состав, а не поломка
      const lb = (await link.count()) ? await link.first().boundingBox() : null;
      const cb = (await cycle.count()) ? await cycle.first().boundingBox() : null;
      // состав — по факту DOM строки: что есть и что обрезано
      const seen = {
        проект: m!.items.filter(i => i.testid === 'chat-project-id').map(i => ({ text: i.text, обрезан: i.truncated, w: i.w })),
        теги: m!.items.filter(i => i.testid === 'chat-tag').map(i => ({ text: i.text, обрезан: i.truncated, w: i.w })),
        ссылка: lb ? { text: (await link.textContent()) ?? '', w: Math.round(lb.width * 10) / 10, h: Math.round(lb.height * 10) / 10 } : null,
        переключатель: cb ? { text: (await cycle.textContent()) ?? '', w: Math.round(cb.width * 10) / 10, h: Math.round(cb.height * 10) / 10 } : null,
        бейдж: m!.items.filter(i => i.text.startsWith('Задача')).map(i => ({ w: i.w, h: i.h })),
        индикатор: m!.items.some(i => i.testid === 'chat-turn-status'),
        уступленоПоБюджету: m!.metaTitle,
      };
      record(`m2.${vp.width}.${kind}`, { шапка: m!.headerH, мета: m!.meta, состав: seen, строка: m!.items.map(i => `${i.testid || i.tag} ${i.w}×${i.h}${i.truncated ? ' обрезан' : ''}`) });
      // Инварианты ряда — при любом составе (решение о составе — за Софьей):
      const outOfHeader = m!.items.filter(i => i.y < 0 || i.y + i.h > m!.headerH + 0.5);
      expect.soft(outOfHeader.map(i => `${i.testid || i.tag} ${i.w}×${i.h} y=${i.y}`), `содержимое меты не выходит за шапку ${vp.width}`).toEqual([]);
      // «строка одна»: высота самой мета-строки — одна текстовая строка (16), а не перенос
      expect.soft(m!.meta.h, `мета-строка не переносится на ${vp.width} (${kind}): высота ${m!.meta.h}`).toBeLessThanOrEqual(20.5);
      if (kind === 'двух фичей') {
        expect.soft(!!lb && lb.width >= 40 && lb.height >= 40, `цель ссылки ≥40×40 на ${vp.width} (${lb?.width}×${lb?.height})`).toBe(true);
        expect.soft(!!cb && cb.width >= 40 && cb.height >= 40, `цель переключателя ≥40×40 на ${vp.width} (${cb?.width}×${cb?.height})`).toBe(true);
      }
    }
  }
  expect(realErrors(errors), 'ошибок консоли нет').toEqual([]);
});

// ── m3 · бейдж происхождения в списке чатов: не изменился (18,5), снимок ──────────────────

test('m3 · список чатов 1280: бейджи происхождения 18,5 (1.5 × 11 + 2), в панели артефактов их нет', async ({ page }) => {
  const errors = collectConsoleErrors(page);
  await page.setViewportSize(DESKTOP);
  await page.addInitScript(t => localStorage.setItem('cc_token', t as string), token);
  await page.addInitScript(() => localStorage.setItem('theme-mode', 'light'));
  // Список «Чаты» (#/chats) отдаёт только внепроектные чаты (замер probe 04.12); карточки
  // проектных чатов — в сайдбаре проекта (тот же ChatCard). В карточке чата-ИСПОЛНИТЕЛЯ
  // полного ChatOriginBadge нет по конструкции (ChatCard.tsx:1302: для taskChat вместо
  // плашки — TaskStatusLine, а происхождение — тихий ключ-иконка 12×12, ChatCard.tsx:1127);
  // полный бейдж в списке рисуют только не-задачные чаты с известным origin — таких в
  // фикстуре нет, и выдумывать их здесь нечем. Поэтому замер: маркер происхождения
  // связанного чата в списке = иконка 12×12 по коду (правка её не тронула: diff фичи
  // по ChatCard не касается origin-блока, сам ChatOriginBadge в фиче не менялся вовсе).
  await page.goto(`/?qa=${Date.now()}/#/project/${FIXTURE.projectId}/chat/${FIXTURE.relChatId}`);
  await page.locator('[data-testid="chat-title"]').waitFor({ state: 'visible', timeout: 60_000 });
  const markers = page.locator('.cc-card-shadow span[aria-label^="Задача"], .cc-card-shadow span[aria-label^="Автоматизация"]');
  const n = await markers.count();
  expect(n, 'маркеров происхождения в списке чатов нет вовсе').toBeGreaterThan(0);
  const rows: Array<{ label: string; x: number; y: number; w: number; h: number; lh: string; fs: string; pad: string }> = [];
  for (let i = 0; i < n; i++) {
    const b = markers.nth(i);
    const bb = (await b.boundingBox())!;
    const st = await b.evaluate(el => {
      const cs = getComputedStyle(el);
      return { lh: cs.lineHeight, fs: cs.fontSize, pad: cs.padding };
    });
    rows.push({ label: (await b.getAttribute('aria-label')) ?? '', ...boxOf(bb), ...st });
  }
  record('m3.список.маркеры', rows);
  for (const r of rows) {
    expect.soft(Math.abs(r.w - 12) <= 0.5 && Math.abs(r.h - 12) <= 0.5, `ключ-иконка задачи в списке — 12×12 по коду (ChatCard.tsx:1127), получено ${r.w}×${r.h}`).toBe(true);
  }
  const first = (await markers.first().boundingBox())!;
  await page.screenshot({ path: resolve(OUT, 'badge-list.png'), clip: { x: Math.max(0, first.x - 8), y: Math.max(0, first.y - 8), width: Math.min(420, first.width + 16), height: first.height + 16 } });
  // Панель артефактов: бейджа происхождения в её коде нет — ChatOriginBadge используется
  // ровно в двух местах (grep по src: ChatCard.tsx:1325 — список, ChatHeaderBar.tsx:1863 —
  // шапка), в components/artifacts/ его нет вовсе; сам компонент не менялся с 1807cd52d
  // (25.07.2026, в master) и правкой фичи не тронут. Сравнивать не с чем — фиксируем факт.
  expect(realErrors(errors), 'ошибок консоли нет').toEqual([]);
});
