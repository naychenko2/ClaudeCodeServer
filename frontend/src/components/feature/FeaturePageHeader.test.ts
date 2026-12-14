// Единая тревога страницы фичи (Ш4): слова и тон — из alarmView (F2), «молчит/стоит/тихо» —
// из analysisLineState. Тревога — чистый рендер (renderToStaticMarkup): без DOM и сторов;
// главная кнопка шапки (FS-FKEY) — в fakeDom: клик и порядок «запись → переход».
//
// Мутации (в отчёте): (1) заменить tone на свой switch по attention.kind — краснеет тест
// «тон из alarmView»; (2) убрать ветку silent — краснеют «стоит»/«тихо»; (3) вернуть
// «ждёт вашего ответа» в head — краснеет «слова alarmView».

import { act, createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { readFileSync } from 'node:fs';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { FeaturePageAlert, FeaturePageToolbar, FeaturePageWorkflowConfirm, featurePageStatusTag } from './FeaturePageHeader';
import { alarmView } from '../chat/feature/featureTruthModel';
import { mount, installFakeDom, uninstallFakeDom, findNodeByAttr, reactProps, textNodes } from '../chat/__tests__/fakeDom';
import type { FeatureAttention, FeatureRun } from '../../types/featureRun';
import type { FeatureIndexFeature } from '../../types/featureIndex';

// Журнал PUT /tasks/{id}: тело запроса «Закрыть без проверки» проверяется по нему.
const updateTaskCalls = vi.hoisted(() => [] as { id: string; dto: Record<string, unknown> }[]);
vi.mock('../../lib/api', () => ({
  api: {
    personas: { avatarUrl: () => '' },
    tasks: {
      update: (id: string, dto: Record<string, unknown>) => {
        updateTaskCalls.push({ id, dto });
        return Promise.resolve({});
      },
    },
  },
}));
vi.mock('../../lib/signalr', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../lib/signalr')>();
  return { ...orig, onMessage: () => () => {}, onPreviewMessage: () => () => {} };
});
vi.mock('../../lib/toast', () => ({ showToast: () => {} }));
vi.mock('../../lib/personas', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../lib/personas')>();
  return {
    ...orig,
    usePersonas: () => [],
    usePersonasVersion: () => 0,
    getPersonaById: (id: string) => (id === 'p-kira' ? { id, name: 'Кира' } : undefined),
    ensurePersonasLoaded: async () => {},
  };
});
// FS-FKEY: журналы перехода и записей возврата (тесты главной кнопки шапки).
const openChatCalls = vi.hoisted(() => [] as string[]);
// Крюк момента открытия: тест снимает состояние в тот момент, когда openChatById уже
// вызван (доказательство порядка «запись → переход»).
const openChatHook = vi.hoisted(() => ({ fn: null as ((id: string) => void) | null }));
vi.mock('../../lib/openChat', () => ({ openChatById: async (id: string) => { openChatCalls.push(id); openChatHook.fn?.(id); return true; } }));
// Делегирующий обёртка recordFeatureReturn: настоящий модуль делает работу, журнал
// даёт точное число вызовов и их аргументы.
const recFeatureReturnCalls = vi.hoisted(() => [] as { featureId: string; to: { kind: string; id: string }; title: string | null }[]);
vi.mock('../../lib/featureBackNav', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../lib/featureBackNav')>();
  return {
    ...orig,
    recordFeatureReturn: (featureId: string, to: { kind: 'chat' | 'task'; id: string }, title?: string | null, ...rest: unknown[]) => {
      recFeatureReturnCalls.push({ featureId, to, title: title ?? null });
      return (orig.recordFeatureReturn as (...a: unknown[]) => void)(featureId, to, title, ...rest);
    },
  };
});

const HOUR = 3_600_000;

function mkRun(over: Partial<FeatureRun> = {}): FeatureRun {
  return {
    featureId: 'f1', state: 'running', epic: { id: 'f1', title: 'Фича' },
    steps: [], reviews: [], qa: [], final: null, merge: null,
    verdicts: { accepted: 0, acceptedWithRemarks: 0, returned: 0, withdrawn: 0, loops: 0 },
    progress: 0, ready: false,
    ...over,
  } as FeatureRun;
}

function att(kind: FeatureAttention['kind'], over: Partial<FeatureAttention> = {}): FeatureAttention {
  return {
    kind, taskId: 't1', since: new Date(Date.now() - 30 * 60000).toISOString(),
    reason: null, personaId: 'p-kira', linkedSessionId: 'chat-kira', ...over,
  };
}

const html = (run: FeatureRun, isMobile = false) =>
  renderToStaticMarkup(createElement(FeaturePageAlert, { run, feature: null, isMobile }));
const tone = (h: string) => /data-tone="([^"]*)"/.exec(h)?.[1] ?? null;
const text = (h: string) => h.replace(/<[^>]*>/g, '');

describe('FeaturePageAlert: слова и тон — alarmView', () => {
  it('тон из alarmView: wait/merge — warn, stopped — stop', () => {
    expect(tone(html(mkRun({ state: 'waiting', attention: att('wait') })))).toBe(alarmView('waiting', null, 'Кира', false).tone);
    expect(tone(html(mkRun({ state: 'merge_pending', attention: att('merge') })))).toBe(alarmView('merge_pending', null, null, false).tone);
    expect(tone(html(mkRun({ state: 'stopped', attention: att('stopped') })))).toBe(alarmView('stopped', null, 'Кира', false).tone);
    expect(tone(html(mkRun({ state: 'waiting', attention: att('wait') })))).toBe('warn');
    expect(tone(html(mkRun({ state: 'stopped', attention: att('stopped') })))).toBe('stop');
  });

  it('слова alarmView + длительность; старой фразы «ждёт вашего ответа» нет', () => {
    const t = text(html(mkRun({ state: 'waiting', attention: att('wait', { reason: 'уточни отступы' }) })));
    expect(t).toContain('Ждёт вас · уточни отступы · 30 мин');
    expect(t).not.toContain('ждёт вашего ответа');
    expect(text(html(mkRun({ state: 'stopped', attention: att('stopped') })))).toContain('Стоит · Кира · 30 мин');
    expect(text(html(mkRun({ state: 'merge_pending', attention: att('merge') })))).toContain('Ждёт согласия на мерж');
  });

  it('360: причина ждущего вопроса не во фразе (alarmView даёт имя), а второй строкой', () => {
    const t = text(html(mkRun({ state: 'waiting', attention: att('wait', { reason: 'уточни отступы' }) }), true));
    expect(t).toContain('Ждёт вас · Кира · 30 мин');
    expect(t).toContain('уточни отступы');
  });
});

describe('FeaturePageAlert: «молчит/стоит/тихо» сторожа переехали сюда', () => {
  it('stuck — «стоит 3 ч», тон stop; nudged — «молчит», warn; quiet — «тихо», warn', () => {
    const now = Date.now();
    const stuck = mkRun({
      state: 'stopped', lastActivityAt: new Date(now - 3 * HOUR).toISOString(),
      now: [{ taskId: 't-1', stage: 'prod', title: 'Шаг', stepRef: 'Ш1', staleAlertedAt: new Date(now - 24 * HOUR).toISOString() }],
    } as Partial<FeatureRun>);
    const h1 = html(stuck);
    expect(tone(h1)).toBe('stop');
    expect(text(h1)).toContain('стоит 3 ч');
    expect(text(h1)).toContain('Ш1 без движения');

    const nudged = mkRun({
      now: [{ taskId: 't-1', stage: 'prod', title: 'Шаг', stepRef: 'Ш1', nudgedAt: new Date(now - 3 * HOUR).toISOString() }],
    } as Partial<FeatureRun>);
    const h2 = html(nudged);
    expect(tone(h2)).toBe('warn');
    expect(text(h2)).toContain('молчит 3 ч');

    const quiet = mkRun({ quiet: true, lastActivityAt: new Date(now - 24 * HOUR).toISOString() });
    const h3 = html(quiet);
    expect(tone(h3)).toBe('warn');
    expect(text(h3)).toContain('тихо 24 ч');
  });

  it('attention важнее сторожа: wait + quiet → «Ждёт вас», не «тихо»', () => {
    const run = mkRun({
      state: 'waiting', quiet: true, lastActivityAt: new Date(Date.now() - 24 * HOUR).toISOString(),
      attention: att('wait', { reason: 'уточни отступы' }),
    });
    const t = text(html(run));
    expect(t).toContain('Ждёт вас');
    expect(t).not.toContain('тихо');
    expect(tone(html(run))).toBe('warn');
  });

  it('тревоги нет: идёт задача / смержена', () => {
    const now = Date.now();
    const moving = mkRun({ now: [{ taskId: 't-1', stage: 'prod', title: 'Шаг', startedAt: new Date(now - 30 * 60000).toISOString() }] } as Partial<FeatureRun>);
    expect(html(moving)).toBe('');
    expect(html(mkRun({ state: 'merged' }))).toBe('');
  });

  it('не начата — нейтральный блок, не тревога', () => {
    expect(tone(html(mkRun({ state: 'not_started' })))).toBe('neutral');
  });
});

// ── Ш9a: кнопка главного действия в тревоге на 360 читаема в обеих темах ────────────
describe('FeaturePageAlert 360: контраст кнопки главного действия', () => {
  const css = readFileSync(new URL('../../lib/theme.css', import.meta.url), 'utf8');
  const block = (head: string) => css.slice(css.indexOf(head), css.indexOf('}', css.indexOf(head)));
  const tokenOf = (b: string, name: string) => new RegExp(`--${name}:\\s*(#[0-9A-Fa-f]{6})`).exec(b)![1];
  const lum = (hex: string) => {
    const [r, g, b] = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255)
      .map(v => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const ratio = (a: string, b: string) => {
    const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p);
    return (x + 0.05) / (y + 0.05);
  };

  it('кнопка берёт пару фон/текст из токенов (не accent-фон с bgWhite-перебивкой)', () => {
    const h = html(mkRun({ state: 'waiting', attention: att('wait') }), true);
    const btn = /<button[^>]*>/.exec(h)![0];
    const style = /style="([^"]*)"/.exec(btn)![1];
    expect(style).toContain('background:var(--c-bg-white)');
    expect(style).toContain('color:var(--c-text-secondary)');
    expect(style).not.toContain('--c-on-accent');
  });

  it('пара bgWhite/textSecondary: контраст ≥ 4.5 в светлой и тёмной теме', () => {
    for (const head of [':root {', ':root[data-theme="dark"] {']) {
      const b = block(head);
      expect(ratio(tokenOf(b, 'c-bg-white'), tokenOf(b, 'c-text-secondary')), head).toBeGreaterThanOrEqual(4.5);
    }
  });
});

// ── FS-FKEY: главная кнопка шапки (1280) пишет возврат к фиче перед переходом ──────
// Тот же контракт, что у блока тревоги (:1014) и остальных мест страницы: один клик —
// ровно одна recordFeatureReturn и один openChatById, запись раньше открытия.
// Порядок и число записей проверяет снимок openChatHook: в момент вызова openChatById
// запись уже в журнале. Мутации (в отчёте): убрать запись из ветки not_started →
// красный только тест not_started; убрать из wait-ветки → красный только первый.
type AnyNode = { nodeType: number; nodeName: string; childNodes: AnyNode[] };
function firstButton(n: AnyNode): AnyNode | null {
  if (n.nodeType === 1 && n.nodeName === 'BUTTON') return n;
  for (const c of n.childNodes) {
    const hit = firstButton(c);
    if (hit) return hit;
  }
  return null;
}

describe('FeaturePageToolbar: главная кнопка — запись возврата, затем переход', () => {
  beforeEach(() => {
    openChatCalls.length = 0;
    openChatHook.fn = null;
    recFeatureReturnCalls.length = 0;
  });
  afterEach(() => {
    uninstallFakeDom();
  });

  // Меню ⋯ при закрытом слушателей не вешает, но mount не должен падать на отсутствии
  // самих методов (тот же минимум, что render() в FeaturePage.test.ts).
  function mountToolbar(run: FeatureRun, feature: FeatureIndexFeature | null) {
    installFakeDom();
    const win = globalThis as any;
    if (!win.window.addEventListener) {
      const listeners: Record<string, Set<Function>> = {};
      win.window.addEventListener = (t: string, f: Function) => { (listeners[t] ??= new Set()).add(f); };
      win.window.removeEventListener = (t: string, f: Function) => { listeners[t]?.delete(f); };
      win.window.dispatchEvent = (e: { type: string }) => { listeners[e.type]?.forEach(f => f(e)); return true; };
    }
    if (!win.document.querySelector) win.document.querySelector = () => null;
    if (!win.getComputedStyle) win.getComputedStyle = () => ({ overflowY: 'visible' });
    const { container } = mount(createElement(FeaturePageToolbar, { run, feature, isMobile: false }));
    return container;
  }

  const clickMain = async (c: ReturnType<typeof mountToolbar>) => {
    const wrap = findNodeByAttr(c, 'data-testid', 'feature-page-main-action');
    expect(wrap, 'главное действие в шапке').not.toBeNull();
    const btn = firstButton(wrap as unknown as AnyNode);
    expect(btn, 'Button внутри главного действия').not.toBeNull();
    await act(async () => { (reactProps(btn as never)!.onClick as () => void)(); });
  };

  it('wait→чат: «Ответить …» записывает возврат ровно один раз и раньше открытия чата', async () => {
    const run = mkRun({ state: 'waiting', attention: att('wait', { linkedSessionId: 'chat-kira' }) });
    const c = mountToolbar(run, null);
    // Снимок в момент openChatById: запись уже в журнале → порядок «запись → переход».
    const atOpen: { records: number } = { records: -1 };
    openChatHook.fn = () => { atOpen.records = recFeatureReturnCalls.length; };
    await clickMain(c);
    expect(openChatCalls, 'переход в чат тревоги').toEqual(['chat-kira']);
    expect(recFeatureReturnCalls.length, 'ровно одна запись возврата').toBe(1);
    expect(recFeatureReturnCalls[0], 'запись: фича → её чат, с названием из run.epic').toEqual({ featureId: 'f1', to: { kind: 'chat', id: 'chat-kira' }, title: 'Фича' });
    expect(atOpen.records, 'в момент открытия чата запись уже стоит').toBe(1);
  });

  it('«Ключевой чат» (не главное действие): возврат ровно один раз и раньше открытия', async () => {
    const run = mkRun({ state: 'not_started' });
    const feature = { featureId: 'f1', title: 'Фича', keySessionId: 'chat-key' } as FeatureIndexFeature;
    const c = mountToolbar(run, feature);
    const atOpen: { records: number } = { records: -1 };
    openChatHook.fn = () => { atOpen.records = recFeatureReturnCalls.length; };
    expect(findNodeByAttr(c, 'data-testid', 'feature-page-main-action'), 'главного действия у not_started нет').toBeNull();
    const kwrap = findNodeByAttr(c, 'data-testid', 'feature-page-key-chat-wrap');
    expect(kwrap, 'кнопка «Ключевой чат» в шапке').not.toBeNull();
    await act(async () => { (reactProps(firstButton(kwrap as unknown as AnyNode) as never)!.onClick as () => void)(); });
    expect(openChatCalls, 'переход в ключевой чат').toEqual(['chat-key']);
    expect(recFeatureReturnCalls.length, 'ровно одна запись возврата').toBe(1);
    expect(recFeatureReturnCalls[0], 'запись: фича → ключевой чат, с названием').toEqual({ featureId: 'f1', to: { kind: 'chat', id: 'chat-key' }, title: 'Фича' });
    expect(atOpen.records, 'в момент открытия чата запись уже стоит').toBe(1);
  });

  it('«Ключевой чат» в ряду: есть в каждом состоянии с ключевым чатом, клик открывает чат; без ключевого чата — кнопки нет', async () => {
    const states = ['not_started', 'running', 'waiting', 'paused', 'merge_pending', 'merged', 'closed'] as const;
    for (const state of states) {
      openChatCalls.length = 0;
      const feature = { featureId: 'f1', title: 'Фича', keySessionId: 'chat-key' } as FeatureIndexFeature;
      const c = mountToolbar(mkRun({ state }), feature);
      const wrap = findNodeByAttr(c, 'data-testid', 'feature-page-key-chat-wrap');
      expect(wrap, `кнопка в состоянии ${state}`).not.toBeNull();
      await act(async () => { (reactProps(firstButton(wrap as unknown as AnyNode) as never)!.onClick as () => void)(); });
      expect(openChatCalls, `переход (${state})`).toEqual(['chat-key']);
    }
    const none = mountToolbar(mkRun({ state: 'running' }), { featureId: 'f1', title: 'Фича', keySessionId: null } as FeatureIndexFeature);
    expect(findNodeByAttr(none, 'data-testid', 'feature-page-key-chat-wrap'), 'без ключевого чата кнопки нет').toBeNull();
  });
});

// ── Ш12: ряд тулбара — размеры, варианты, чат-действия ──────────────────────────────
// Все кнопки общего ряда — Button size="sm" (ряд одной высоты); «xs» остаётся только
// внутри ⋯ — в закрытом рендере ряда xs нет вовсе. «Пауза» — ghost: второстепенное
// действие не конкурирует с главным. По состоянию — ровно одно главное действие.
// К1: «Ключевой чат» виден всегда, когда ключевой чат есть, в том числе при тревоге
// (ряд + пункт ⋯); чат-действие без linkedSessionId — кнопки нет (мёртвых кликов нет).
// Доступное имя триггера ⋯ — «Ещё действия», ровно одно.
// Мутации (вывод — в отчёте задачи): «вернуть xs в общий ряд» и «снять aria-label» —
// красный первый тест; «все primary» и «показывать оба чат-действия при тревоге» —
// красная матрица.
describe('FeaturePageToolbar: Ш12 — размеры ряда, варианты, чат-действия', () => {
  type Node = { nodeType: number; nodeName: string; childNodes: Node[]; parentNode?: Node; attributes?: Record<string, string> };
  const txt = (n: Node) => textNodes(n as never).join('');

  function mountToolbar(run: FeatureRun, feature: FeatureIndexFeature | null, isMobile = false): Node {
    installFakeDom();
    const win = globalThis as any;
    if (!win.window.addEventListener) {
      const listeners: Record<string, Set<Function>> = {};
      win.window.addEventListener = (t: string, f: Function) => { (listeners[t] ??= new Set()).add(f); };
      win.window.removeEventListener = (t: string, f: Function) => { listeners[t]?.delete(f); };
      win.window.dispatchEvent = (e: { type: string }) => { listeners[e.type]?.forEach(f => f(e)); return true; };
    }
    if (!win.document.querySelector) win.document.querySelector = () => null;
    if (!win.getComputedStyle) win.getComputedStyle = () => ({ overflowY: 'visible' });
    const { container } = mount(createElement(FeaturePageToolbar, { run, feature, isMobile }));
    return container as unknown as Node;
  }

  afterEach(() => { uninstallFakeDom(); });

  // Корень меню ⋯: от триггера двумя уровнями вверх (button → span → root div): всё
  // ниже него — не общий ряд. Сам триггер — IconButton (не Button): в его пропах нет
  // variant, поэтому он не считается кнопкой ряда и без исключения поддерева.
  function menuRoot(c: Node): Node | null {
    const trigger = findNodeByAttr(c as never, 'aria-label', 'Ещё действия');
    const span = trigger?.parentNode ?? null;
    return span?.parentNode ?? null;
  }
  function countAttr(c: Node, attr: string, value: string): number {
    let n = 0;
    const walk = (x: Node) => {
      if (x.nodeType === 1 && x.attributes?.[attr] === value) n += 1;
      for (const ch of x.childNodes) walk(ch);
    };
    walk(c);
    return n;
  }
  // Проны Button-компонента (variant/size) не доходят до DOM-атома: поднимаемся по
  // fiber-цепочке от узла до fiber'а с типом = функция Button и читаем его props.
  // Plain-кнопки (ItemRow, IconButton) такого предка не имеют — это и есть фильтр
  // «кнопка общего ряда — это Button».
  function buttonProps(node: Node): { variant?: string; size?: string } | null {
    const key = Object.keys(node).find(k => k.startsWith('__reactFiber$'));
    let fiber = key ? (node as unknown as Record<string, unknown>)[key] as { type?: unknown; memoizedProps?: Record<string, unknown>; return?: unknown } | null : null;
    while (fiber) {
      if (typeof fiber.type === 'function' && (fiber.type as { name?: string }).name === 'Button') {
        const p = fiber.memoizedProps ?? {};
        return { variant: p.variant === undefined ? undefined : String(p.variant), size: p.size === undefined ? undefined : String(p.size) };
      }
      fiber = fiber.return as typeof fiber;
    }
    return null;
  }
  // <button> общего ряда: порождённые Button-компонентом, вне поддерева ⋯.
  // Пункты меню живут порталом (вне контейнера) и в закрытом состоянии не рендерятся.
  function rowButtons(c: Node): { text: string; variant?: string; size?: string }[] {
    const skip = menuRoot(c);
    const out: { text: string; variant?: string; size?: string }[] = [];
    const walk = (x: Node) => {
      if (skip && x === skip) return;
      if (x.nodeType === 1 && x.nodeName === 'BUTTON') {
        const p = buttonProps(x);
        if (p) out.push({ text: txt(x), variant: p.variant, size: p.size });
      }
      for (const ch of x.childNodes) walk(ch);
    };
    walk(c);
    return out;
  }

  const featWithKey = () => ({ featureId: 'f1', title: 'Фича', keySessionId: 'chat-key', branch: 'feat/x' } as FeatureIndexFeature);

  // «Пауза» в ряду — при состояниях работы (HOLD_ALLOWED): не при paused/draft/closed.
  const PAUSE_STATES = ['running', 'waiting', 'merge_pending'];

  async function clickTrigger(c: Node) {
    const trigger = findNodeByAttr(c as never, 'aria-label', 'Ещё действия');
    expect(trigger, 'триггер ⋯').not.toBeNull();
    await act(async () => { (reactProps(trigger as never)!.onClick as () => void)(); });
  }
  // Пункты открытой шторки/меню: последний портал в body (порталы предыдущих
  // открытых меню не анмонтированы — обход всего body считал бы их пункты).
  function menuLabels(): string[] {
    const body = (globalThis as any).document.body as unknown as Node;
    const root = body.childNodes[body.childNodes.length - 1];
    expect(root, 'портал меню в body').toBeDefined();
    const out: string[] = [];
    const walk = (x: Node) => {
      if (x.nodeType === 1 && x.attributes?.role === 'menuitem') out.push(txt(x));
      for (const ch of x.childNodes) walk(ch);
    };
    walk(root);
    return out;
  }

  it('общий ряд: каждый Button size=sm, xs в ряду нет; «Пауза» — ghost; имя «Ещё действия» ровно одно', () => {
    for (const state of ['running', 'waiting', 'paused', 'draft', 'merge_pending', 'closed'] as const) {
      const attention = state === 'waiting' ? att('wait') : state === 'merge_pending' ? att('merge') : null;
      const c = mountToolbar(mkRun({ state, attention }), featWithKey());
      const btns = rowButtons(c);
      expect(btns.length, `кнопки ряда (${state})`).toBeGreaterThan(0);
      for (const b of btns) expect(b.size, `size (${state}): ${b.text}`).toBe('sm');
      const pause = btns.find(b => b.text.includes('Пауза'));
      if (PAUSE_STATES.includes(state)) {
        expect(pause, `«Пауза» в ряду (${state})`).toBeDefined();
        expect(pause!.variant, `«Пауза» — ghost (${state})`).toBe('ghost');
      } else {
        expect(pause, `«Паузы» нет (${state})`).toBeUndefined();
      }
      expect(countAttr(c, 'aria-label', 'Ещё действия'), `имя ⋯ ровно одно (${state})`).toBe(1);
    }
  });

  it('матрица 11 состояний + очереди: ровно одно главное действие; ключевой чат есть всегда', () => {
    const cases: { label: string; run: FeatureRun; primary: number; keyChat: number; answer: number }[] = [
      { label: 'not_started', run: mkRun({ state: 'not_started' }), primary: 0, keyChat: 1, answer: 0 },
      { label: 'running', run: mkRun({ state: 'running' }), primary: 0, keyChat: 1, answer: 0 },
      { label: 'waiting', run: mkRun({ state: 'waiting', attention: att('wait') }), primary: 1, keyChat: 1, answer: 1 },
      { label: 'stopped', run: mkRun({ state: 'stopped', attention: att('stopped') }), primary: 1, keyChat: 1, answer: 0 },
      { label: 'merge_pending', run: mkRun({ state: 'merge_pending', attention: att('merge') }), primary: 1, keyChat: 1, answer: 0 },
      { label: 'merging', run: mkRun({ state: 'merging' }), primary: 0, keyChat: 1, answer: 0 },
      { label: 'merged', run: mkRun({ state: 'merged' }), primary: 0, keyChat: 1, answer: 0 },
      { label: 'closed', run: mkRun({ state: 'closed' }), primary: 0, keyChat: 1, answer: 0 },
      { label: 'idle', run: mkRun({ state: 'idle' }), primary: 0, keyChat: 1, answer: 0 },
      { label: 'paused', run: mkRun({ state: 'paused', hold: { reason: 'manual', since: '2026-11-30T10:00:00Z' } }), primary: 1, keyChat: 1, answer: 0 },
      { label: 'draft', run: mkRun({ state: 'draft', hold: { reason: 'draft', since: '2026-11-30T10:00:00Z' } }), primary: 1, keyChat: 1, answer: 0 },
      { label: 'paused+queue', run: mkRun({ state: 'paused', hold: { reason: 'queue', since: '2026-11-30T10:00:00Z' }, queue: { position: 2, length: 3 } }), primary: 0, keyChat: 1, answer: 0 },
    ];
    for (const t of cases) {
      const c = mountToolbar(t.run, featWithKey());
      const btns = rowButtons(c);
      const primaries = btns.filter(b => b.variant === 'primary');
      expect(primaries.length, `primary (${t.label})`).toBe(t.primary);
      const keyChat = btns.filter(b => b.text.includes('Ключевой чат')).length;
      expect(keyChat, `ключевой чат (${t.label})`).toBe(t.keyChat);
      const answer = btns.filter(b => b.text.includes('Ответить')).length;
      expect(answer, `«Ответить {имя}» (${t.label})`).toBe(t.answer);
      for (const b of btns.filter(x => x.text.includes('Пауза') && !x.text.includes('Снять'))) {
        expect(b.variant, `«Пауза» ghost (${t.label})`).toBe('ghost');
      }
    }
  });

  it('К1: при тревоге ключевой чат есть и в ряду, и в ⋯ (десктоп и мобила)', async () => {
    // Десктоп при тревоге: кнопка «Ключевой чат» в ряду — на месте (главное действие
    // тревоги ведёт в свой чат, ключевой — отдельный маршрут).
    const c1 = mountToolbar(mkRun({ state: 'waiting', attention: att('wait') }), featWithKey());
    expect(rowButtons(c1).filter(b => b.text.includes('Ключевой чат')).length, 'кнопка «Ключевой чат» при тревоге').toBe(1);
    // Мобильная шторка при тревоге: пункт «Открыть ключевой чат» на месте.
    uninstallFakeDom();
    const c2 = mountToolbar(mkRun({ state: 'waiting', attention: att('wait') }), featWithKey(), true);
    await clickTrigger(c2);
    const items = menuLabels();
    expect(items.some(l => l.includes('ключевой чат')), 'пункт «Открыть ключевой чат» при тревоге').toBe(true);
    expect(items.some(l => l.includes('Ответить')), 'пункта «Ответить» нет (главное действие — в блоке тревоги)').toBe(false);
    // Мобильная шторка без тревоги: пункт на месте (как раньше).
    uninstallFakeDom();
    const c3 = mountToolbar(mkRun({ state: 'running' }), featWithKey(), true);
    await clickTrigger(c3);
    expect(menuLabels().some(l => l.includes('Открыть ключевой чат')), 'пункт ключевого чата без тревоги').toBe(true);
  });

  it('К1: тревога без linkedSessionId — главной кнопки нет (мёртвых кликов нет)', () => {
    // wait/stopped без linkedSessionId: чат-действия нет вовсе; «Ключевой чат» — есть.
    for (const kind of ['wait', 'stopped'] as const) {
      uninstallFakeDom();
      const run = mkRun({ state: kind === 'wait' ? 'waiting' : 'stopped', attention: att(kind, { linkedSessionId: null }) });
      const c = mountToolbar(run, featWithKey());
      expect(findNodeByAttr(c as never, 'data-testid', 'feature-page-main-action'), `главной кнопки при ${kind} без linkedSessionId нет`).toBeNull();
      expect(findNodeByAttr(c as never, 'data-testid', 'feature-page-key-chat-wrap'), `ключевой чат при ${kind} без linkedSessionId на месте`).not.toBeNull();
    }
  });
});

// ── «Закрыть без проверки» (доработка 27f9e8f3): эпик с критериями без свидетельств ──
// Строгий гейт бэка такой эпик без пометки отклонит, поэтому модалка вместо обычного
// «Закрыть» предлагает явную danger-кнопку «Закрыть без проверки» → PUT
// {status:'done', outcome:'closedWithoutCheck'}. Без критериев / с полными
// свидетельствами — закрытие как раньше, outcome не шлётся.
// Мутации (вывод — в отчёте): убрать outcome из запроса кнопки — краснеет первый тест.
describe('FeaturePageToolbar: «Закрыть без проверки» на эпике с критериями без свидетельств', () => {
  type Node = { nodeType: number; nodeName: string; childNodes: Node[]; parentNode?: Node; attributes?: Record<string, string> };
  const txt = (n: Node) => textNodes(n as never).join('');

  function mountToolbar(run: FeatureRun, canClose: boolean): Node {
    installFakeDom();
    const win = globalThis as any;
    if (!win.window.addEventListener) {
      const listeners: Record<string, Set<Function>> = {};
      win.window.addEventListener = (t: string, f: Function) => { (listeners[t] ??= new Set()).add(f); };
      win.window.removeEventListener = (t: string, f: Function) => { listeners[t]?.delete(f); };
      win.window.dispatchEvent = (e: { type: string }) => { listeners[e.type]?.forEach(f => f(e)); return true; };
    }
    if (!win.document.querySelector) win.document.querySelector = () => null;
    if (!win.getComputedStyle) win.getComputedStyle = () => ({ overflowY: 'visible' });
    const { container } = mount(createElement(FeaturePageToolbar, { run, feature: null, isMobile: false, canClose }));
    return container as unknown as Node;
  }

  afterEach(() => { uninstallFakeDom(); });

  // Модалка — портал в body: ищем по всему body (там же порталы меню).
  function findInBody(testId: string): Node | null {
    const body = (globalThis as any).document.body as unknown as Node;
    let found: Node | null = null;
    const walk = (x: Node) => {
      if (found) return;
      if (x.nodeType === 1 && x.attributes?.['data-testid'] === testId) { found = x; return; }
      for (const ch of x.childNodes) walk(ch);
    };
    walk(body);
    return found;
  }

  // Открыть меню ⋯ и кликнуть пункт «Закрыть фичу…».
  async function openCloseMenu(c: Node) {
    const trigger = findNodeByAttr(c as never, 'aria-label', 'Ещё действия');
    expect(trigger, 'триггер ⋯').not.toBeNull();
    await act(async () => { (reactProps(trigger as never)!.onClick as () => void)(); });
    const body = (globalThis as any).document.body as unknown as Node;
    const root = body.childNodes[body.childNodes.length - 1];
    let item: Node | null = null;
    const walk = (x: Node) => {
      if (item) return;
      if (x.nodeType === 1 && x.attributes?.role === 'menuitem' && txt(x).includes('Закрыть фичу')) { item = x; return; }
      for (const ch of x.childNodes) walk(ch);
    };
    walk(root);
    expect(item, 'пункт «Закрыть фичу…»').not.toBeNull();
    await act(async () => { (reactProps(item as never)!.onClick as () => void)(); });
  }

  const epicWith = (over: Record<string, unknown> = {}) =>
    ({ id: 'f1', title: 'Фича', role: 'feature', status: 'inProgress', ...over }) as FeatureRun['epic'];

  it('эпик с критериями без свидетельств: модалка предлагает «Закрыть без проверки» и шлёт outcome=closedWithoutCheck', async () => {
    updateTaskCalls.length = 0;
    const run = mkRun({ state: 'running', epic: epicWith({ acceptance: [{ id: 'c1', text: 'критерий' }], evidence: [] }) });
    const c = mountToolbar(run, true);
    await openCloseMenu(c);
    const btn = findInBody('feature-page-close-unchecked-confirm');
    expect(btn, 'кнопка «Закрыть без проверки» на месте').not.toBeNull();
    expect(txt(btn as Node), 'подпись danger-кнопки').toContain('Закрыть без проверки');
    expect(findInBody('feature-page-close-confirm'), 'обычный «Закрыть» заменён (гейт его отклонил бы)').toBeNull();
    expect(findInBody('feature-page-close-unchecked-note'), 'пояснение про отсутствие свидетельств').not.toBeNull();
    await act(async () => { (reactProps(btn as never)!.onClick as () => void)(); });
    expect(updateTaskCalls, 'тело PUT: status+outcome').toEqual([{ id: 'f1', dto: { status: 'done', outcome: 'closedWithoutCheck' } }]);
  });

  it('эпик без критериев: закрытие как раньше, без outcome', async () => {
    updateTaskCalls.length = 0;
    const run = mkRun({ state: 'running', epic: epicWith() });
    const c = mountToolbar(run, true);
    await openCloseMenu(c);
    expect(findInBody('feature-page-close-unchecked-confirm'), 'кнопки «Закрыть без проверки» нет').toBeNull();
    const btn = findInBody('feature-page-close-confirm');
    expect(btn, 'обычный «Закрыть» на месте').not.toBeNull();
    await act(async () => { (reactProps(btn as never)!.onClick as () => void)(); });
    expect(updateTaskCalls, 'тело PUT: без outcome').toEqual([{ id: 'f1', dto: { status: 'done' } }]);
  });

  it('эпик с полными свидетельствами: закрытие как раньше, без outcome', async () => {
    updateTaskCalls.length = 0;
    const run = mkRun({ state: 'running', epic: epicWith({ acceptance: [{ id: 'c1', text: 'критерий' }], evidence: [{ criterionId: 'c1', how: 'прогнал тесты', result: 'зелёные' }] }) });
    const c = mountToolbar(run, true);
    await openCloseMenu(c);
    expect(findInBody('feature-page-close-unchecked-confirm'), 'кнопки «Закрыть без проверки» нет').toBeNull();
    const btn = findInBody('feature-page-close-confirm');
    expect(btn, 'обычный «Закрыть» на месте').not.toBeNull();
    await act(async () => { (reactProps(btn as never)!.onClick as () => void)(); });
    expect(updateTaskCalls, 'тело PUT: без outcome').toEqual([{ id: 'f1', dto: { status: 'done' } }]);
  });
});

// М6: метка агентской смены в строке «Маршрут» шапки (макет route-change-mandate):
// pending-заявка → «· заявка агента» (важнее); последняя смена от агента → «· изменил агент».
// Данные — из агрегата эпика; каталог шаблонов — заглушка (useTemplateName его зовёт).
vi.mock('../../features/workflowTemplates/api', () => ({
  workflowTemplatesApi: {
    listTemplates: () => Promise.resolve([]),
    getWorkflowState: () => Promise.resolve({}),
  },
}));

describe('FeaturePageWorkflowConfirm: строка «Маршрут» с меткой агента (M6)', () => {
  const CONFIRMED = {
    templateId: 'parallel', scope: 'global', stages: [], skipped: [], confirmedVersion: 2,
  };

  const runWith = (epicOver: Record<string, unknown>) => mkRun({
    state: 'running',
    epic: { id: 'f1', title: 'Фича', role: 'feature', status: 'inProgress', routeRequired: true, workflow: CONFIRMED, ...epicOver },
  });

  const rowText = async (epicOver: Record<string, unknown>) => {
    const run = runWith(epicOver);
    const { container } = mount(createElement(FeaturePageWorkflowConfirm, {
      run, featureId: 'f1', isMobile: false,
    }));
    await act(async () => { await new Promise(r => setTimeout(r, 0)); });
    const row = findNodeByAttr(container, 'data-testid', 'feature-route-row');
    expect(row, 'строка «Маршрут» на месте').not.toBeNull();
    return textNodes(row!).join('');
  };

  it('последняя смена от агента → «изменил агент»', async () => {
    const t = await rowText({
      // Журнал эпика — в порядке стора: старые в начале.
      workflowHistory: [
        { id: 'c1', at: '2026-12-12T10:00:00Z', source: 'human', previous: { templateId: 'parallel' }, kind: 'change' },
        { id: 'c2', at: '2026-12-12T12:15:00Z', source: 'agent', previous: { templateId: 'parallel' }, kind: 'change' },
      ],
    });
    expect(t).toContain('изменил агент');
    expect(t).toContain('Маршрут:');
  });

  it('pending-заявка → «заявка агента», важнее метки смены', async () => {
    const t = await rowText({
      workflowChangeRequest: { id: 'r1', requestedAt: '2026-12-12T12:15:00Z', templateId: 'parallel', scope: 'global', skipped: [], reason: '', baseFingerprint: '', fingerprint: '', state: 'pending' },
      workflowHistory: [
        { id: 'c2', at: '2026-12-12T12:15:00Z', source: 'agent', previous: { templateId: 'parallel' }, kind: 'change' },
      ],
    });
    expect(t).toContain('заявка агента');
    expect(t).not.toContain('изменил агент');
  });

  it('ручная смена или чистый журнал → метки агента нет', async () => {
    const t = await rowText({
      workflowHistory: [
        { id: 'c1', at: '2026-12-12T10:00:00Z', source: 'human', previous: { templateId: 'parallel' }, kind: 'change' },
      ],
    });
    expect(t).not.toContain('агент');
    expect(t).toContain('Маршрут:');
  });

  it('решённая заявка (не pending) метки не даёт', async () => {
    const t = await rowText({
      workflowChangeRequest: { id: 'r1', requestedAt: '2026-12-12T12:15:00Z', templateId: 'parallel', scope: 'global', skipped: [], reason: '', baseFingerprint: '', fingerprint: '', state: 'rejected' },
    });
    expect(t).not.toContain('агент');
  });
});

// ── b8e4874c, шаг 3: «Финал устарел» — тег страницы и отсутствие «Мерж…» ──────────
// Тег страницы (featurePageStatusTag — модуль тега, шапка его реэкспортирует; страница
// зовёт отсюда) при непустом run.finalStaleRequirements говорит «финал устарел»
// вместо «не начата» (тон wait с точкой — ждём решения человека). Кнопки мержа в этом
// состоянии нет: устаревший финал не merge_pending (ready = принят И снимок актуален).
// Мутации (в отчёте): убрать ветку finalStale из featurePageStatusTag → красный тест
// тега; убрать подмену у idle в FeaturePage → красный тест страницы (FeaturePage.test.ts).
describe('b8e4874c: тег «финал устарел» и мерж при устаревшем финале', () => {
  afterEach(() => {
    uninstallFakeDom();
  });

  function mountToolbar(run: FeatureRun) {
    installFakeDom();
    const win = globalThis as any;
    if (!win.window.addEventListener) {
      const listeners: Record<string, Set<Function>> = {};
      win.window.addEventListener = (t: string, f: Function) => { (listeners[t] ??= new Set()).add(f); };
      win.window.removeEventListener = (t: string, f: Function) => { listeners[t]?.delete(f); };
      win.window.dispatchEvent = (e: { type: string }) => { listeners[e.type]?.forEach(f => f(e)); return true; };
    }
    if (!win.document.querySelector) win.document.querySelector = () => null;
    if (!win.getComputedStyle) win.getComputedStyle = () => ({ overflowY: 'visible' });
    const { container } = mount(createElement(FeaturePageToolbar, { run, feature: null, isMobile: false }));
    return container;
  }

  const staleReq = { id: 'R1', text: 'Один новый', change: 'added' as const };

  it('тег страницы: непустой список — «финал устарел» вместо «не начата»; пустой — прежний', () => {
    expect(featurePageStatusTag('idle', undefined, true)).toEqual({ label: 'финал устарел', tone: 'wait', dot: true });
    expect(featurePageStatusTag('not_started', undefined, true)).toEqual({ label: 'финал устарел', tone: 'wait', dot: true });
    // Без признака и с false — тег прежний, побайтно.
    expect(featurePageStatusTag('idle')).toEqual({ label: 'не начата', tone: 'notStarted' });
    expect(featurePageStatusTag('idle', undefined, false)).toEqual({ label: 'не начата', tone: 'notStarted' });
    // Подмена не задевает остальные состояния: у каждого своё слово, об устаревании
    // говорит плашка (FeatureFinalStaleNotice).
    expect(featurePageStatusTag('running', undefined, true)).toEqual({ label: 'идёт', tone: 'run' });
    expect(featurePageStatusTag('merge_pending', undefined, true)).toEqual({ label: 'ждёт согласия на мерж', tone: 'merge', dot: true });
  });

  it('тулбар: state=idle и непустой список — «Мерж…» нет (мерж закрыт до повторной приёмки)', () => {
    const c = mountToolbar(mkRun({ state: 'idle', finalStaleRequirements: [staleReq] }));
    expect(findNodeByAttr(c, 'data-testid', 'feature-page-main-action'), 'главного действия нет').toBeNull();
    expect(textNodes(c).join(' '), '«Мерж…» нет нигде в тулбаре').not.toContain('Мерж…');
  });

  it('тулбар: state=idle без списка — как раньше (главного действия нет, следов устаревания нет)', () => {
    const c = mountToolbar(mkRun({ state: 'idle' }));
    expect(findNodeByAttr(c, 'data-testid', 'feature-page-main-action'), 'главного действия нет').toBeNull();
    expect(textNodes(c).join(' ')).not.toContain('Мерж…');
    expect(textNodes(c).join(' ')).not.toContain('финал устарел');
  });
});
