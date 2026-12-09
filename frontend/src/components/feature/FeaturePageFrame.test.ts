// Каркас страницы фичи (волна 3, Ф1):
//   • тег статуса по run.state — 9 состояний → 8 подписей макета (idle = «не начата»);
//   • вкладки: «Хронология» по умолчанию, выбор сохраняется в сторе (скрытие/возврат),
//     на 360 полоса вкладок — горизонтальная прокрутка;
//   • тревога по attention.kind: wait/stopped/merge → тон info/danger/info,
//     главное действие («Ответить {имя}» / «Чат {имя}» / «Мерж») и пара «чат · задача»;
//   • 360: тег — первым в мете, главное действие — в блоке тревоги.
//
// Окружение node (без jsdom): fakeDom (mount) + управляемые сторы (featurePage,
// featuresIndex, featureBackNav) и моки api/personas/signalr/toast/openChat/tasks.

import { act } from 'react';
import { createElement } from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { FeaturePage, type FeaturePageBackTarget } from './FeaturePage';
import { featureRunStatusTag, featurePageStatusTag, featurePrimaryAction } from './FeaturePageHeader';
import { shortRunTagLabel } from './FeatureStatusTag';
import { __test as pageTest, setFeaturePageTab, setFeatureMainTab } from '../../lib/featurePage';
import { __test as indexTest } from '../../lib/featuresIndex';
import { __test as backNavTest } from '../../lib/featureBackNav';
import { C } from '../../lib/design';
import { mount, installFakeDom, uninstallFakeDom, findNodeByAttr, textNodes, reactProps } from '../chat/__tests__/fakeDom';
import type { FeatureIndexFeature, FeaturesIndex, FeaturePage as FeaturePageData } from '../../types/featureIndex';
import type { FeatureRun, FeatureState, FeatureAttention } from '../../types/featureRun';
import type { FeatureBrief } from '../../lib/featurePage';
import type { Session, Task } from '../../types';

// ── Управляемые данные ──────────────────────────────────────────────────────────
const mockIndex = vi.hoisted(() => ({
  features: [] as FeatureIndexFeature[],
  chats: {} as Record<string, import('../../types/featureIndex').FeatureChatLink[]>,
}));
const mockChats = vi.hoisted(() => new Map<string, Session>());
const mockGetFeature = vi.hoisted(() => ({
  pending: false,
  result: null as FeaturePageData | null,
  error: null as (Error & { status?: number }) | null,
  calls: [] as { fid: string; eventsLimit?: string }[],
}));
// Персоны (имена для «Ответить {имя}»/«Чат {имя}»).
const { personaMap } = vi.hoisted(() => ({ personaMap: new Map<string, string>() }));
// Журналы действий: openChatById / openTaskInSection / showToast.
const mockOpenChat = vi.hoisted(() => ({ calls: [] as string[] }));
const mockOpenTask = vi.hoisted(() => ({ calls: [] as { id: string; projectId?: string }[] }));
const mockToast = vi.hoisted(() => ({ calls: [] as [string, string][] }));
// Мерж (Ф6): calls — журнал (двойной клик → 1), pending — запрос в полёте,
// error — 409/сбой (status + message), result — задача мержа.
const mockMerge = vi.hoisted(() => ({
  calls: [] as string[],
  pending: false,
  error: null as (Error & { status?: number }) | null,
  result: null as import('../../types').Task | null,
}));

vi.mock('../../lib/api', () => ({
  api: {
    chats: { get: async (id: string) => mockChats.get(id) ?? null },
    tasks: {
      featuresIndex: async () => mockIndex,
      getFeature: (fid: string, eventsLimit?: string) => {
        mockGetFeature.calls.push({ fid, eventsLimit });
        if (mockGetFeature.pending) return new Promise<FeaturePageData>(() => {});
        if (mockGetFeature.error) return Promise.reject(mockGetFeature.error);
        return Promise.resolve(mockGetFeature.result!);
      },
      mergeFeature: (fid: string) => {
        mockMerge.calls.push(fid);
        if (mockMerge.pending) return new Promise<import('../../types').Task>(() => {});
        if (mockMerge.error) return Promise.reject(mockMerge.error);
        return Promise.resolve(mockMerge.result!);
      },
    },
  },
}));
vi.mock('../../lib/personas', () => ({
  // ensurePersonasLoaded — no-op: в node-окружении тянет signalr/localStorage.
  ensurePersonasLoaded: () => Promise.resolve(),
  getPersonaById: (id: string) => (personaMap.has(id) ? { id, name: personaMap.get(id) } : undefined),
  usePersonasVersion: () => 0,
  usePersonas: () => [],
  personaInitials: (name: string) => (name ? name.trim().charAt(0).toUpperCase() : ''),
}));
vi.mock('../../lib/signalr', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../lib/signalr')>();
  return { ...orig, onMessage: () => () => {}, onPreviewMessage: () => () => {} };
});
vi.mock('../../lib/toast', () => ({
  showToast: (t: string, b: string) => { mockToast.calls.push([t, b]); },
}));
vi.mock('../../lib/openChat', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../lib/openChat')>();
  return { ...orig, openChatById: async (id: string) => { mockOpenChat.calls.push(id); return true; } };
});
vi.mock('../../lib/tasks', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../lib/tasks')>();
  return { ...orig, openTaskInSection: (t: { id: string; projectId?: string }) => { mockOpenTask.calls.push(t); } };
});

// ── Фиксированное «сейчас» (стабильные длительности тревоги) ───────────────────
const NOW = new Date('2026-10-19T12:00:00Z').getTime();

function feat(over: Partial<FeatureIndexFeature> = {}): FeatureIndexFeature {
  return {
    featureId: 'f1', title: 'Моя фича', projectId: 'p1',
    bucket: 'running', state: 'running', attention: null,
    rail: [
      { key: 'cut', state: 'done', tone: null },
      { key: 'plan', state: 'done', tone: null },
      { key: 'prod', state: 'active', tone: 'run' },
      { key: 'review', state: 'pending', tone: null },
      { key: 'qa', state: 'pending', tone: null },
      { key: 'final', state: 'pending', tone: null },
      { key: 'merge', state: 'pending', tone: null },
    ],
    chips: ['open'],
    stepsAccepted: 1, stepsTotal: 3, loops: 0,
    now0: null, lastActivityAt: null, summary: null,
    keySessionId: 'chat-key', keyArchived: false, keyProjectId: 'p1', chatCount: 2,
    branch: 'feat/my-feature', createdAt: '2026-10-18T06:00:00Z', taskCount: 5,
    ...over,
  } as FeatureIndexFeature;
}

function pageData(run: Partial<FeatureRun> = {}): FeaturePageData {
  return {
    run: {
      featureId: 'f1',
      state: 'running',
      epic: { id: 'f1', title: 'Моя фича' },
      steps: [], reviews: [], qa: [], final: null, merge: null,
      verdicts: { accepted: 0, acceptedWithRemarks: 0, returned: 0, withdrawn: 0, loops: 0 },
      progress: 0, ready: false,
      ...run,
    },
    events: [], eventsTotal: 0,
  };
}

// Тревога: since 30 минут назад (NOW − 30 мин) — длительность «30 мин» стабильна.
function attention(kind: FeatureAttention['kind'], over: Partial<FeatureAttention> = {}): FeatureAttention {
  return {
    kind,
    taskId: 't1',
    since: new Date(NOW - 30 * 60000).toISOString(),
    reason: null,
    personaId: 'p-kira',
    linkedSessionId: 'chat-kira',
    ...over,
  };
}

// П3: один шаг плана — мобильная страница рисует карточку сводки только при наличии
// плана (фича без плана, событий и брифа — empty-state «Фича только заведена»).
const oneStep = [{ id: 't-1', title: 'Шаг', stepRef: 'Ш1', status: 'inProgress', personaId: null, projectId: 'p1' }] as FeatureRun['steps'];

// П3: страница с брифом и ask — источник плашки «Ждёт вас» на мобильной странице
// (десктопная тревога по-прежнему читает run.attention; мобильная — brief.ask).
function askPage(runOver: Partial<FeatureRun>, ask: NonNullable<FeatureBrief['ask']>): FeaturePageData {
  return {
    ...pageData(runOver),
    brief: {
      kind: 'waiting_you', now: null, reason: null,
      done: { stepsAccepted: 1, stepsTotal: 3, loops: 0, planState: 'cut' },
      next: [], elapsedMinutes: null, estimate: null, queue: null, note: null,
      ask,
      computedAt: new Date(NOW).toISOString(),
    } as FeatureBrief,
  };
}

type AnyNode = { nodeType: number; nodeName: string; childNodes: AnyNode[] };

// Вкладка по подписи (первый текстовый узел кнопки = подпись; счётчик — отдельно).
function tabByLabel(container: AnyNode, label: string): AnyNode | null {
  let hit: AnyNode | null = null;
  const walk = (x: AnyNode) => {
    if (hit) return;
    if (x.nodeType === 1 && x.nodeName === 'BUTTON') {
      const n = x as unknown as { getAttribute: (a: string) => string | null };
      if (n.getAttribute('role') === 'tab') {
        const first = textNodes(x)[0];
        if (first === label) { hit = x; return; }
      }
    }
    for (const c of x.childNodes) walk(c);
  };
  walk(container);
  return hit;
}

// Корни всех mount'ов теста: unmount в afterEach (иначе два живых корня дёргают
// общий стор и первый рендер «зависает» в памяти).
const roots: import('react-dom/client').Root[] = [];

function render(props: { featureId?: string; projectId?: string | null; isMobile?: boolean; onBack?: (t: FeaturePageBackTarget) => void }) {
  installFakeDom();
  // fakeDom'ов window/document без addEventListener/querySelector — минимальные
  // (Esc-обработчик и меню). dispatchEvent → реальные слушатели.
  const win = globalThis as any;
  const doc = (globalThis as any).document;
  if (!win.window.addEventListener) {
    const listeners: Record<string, Set<Function>> = {};
    win.window.addEventListener = (t: string, f: Function) => { (listeners[t] ??= new Set()).add(f); };
    win.window.removeEventListener = (t: string, f: Function) => { listeners[t]?.delete(f); };
    win.window.dispatchEvent = (e: { type: string }) => { listeners[e.type]?.forEach(f => f(e)); return true; };
    win.__winListeners = listeners;
  }
  if (!doc.querySelector) doc.querySelector = () => null;
  const { root, container } = mount(createElement(FeaturePage, {
    featureId: props.featureId ?? 'f1',
    projectId: props.projectId ?? 'p1',
    isMobile: props.isMobile ?? false,
    onBack: props.onBack ?? (() => {}),
  }));
  roots.push(root);
  return container;
}

function unmountAll() {
  for (const r of roots) act(() => { r.unmount(); });
  roots.length = 0;
}

// Дождаться разрешения fetch (fake timers + microtasks) → финальное состояние.
async function settle() {
  await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
}

// ── Общий сброс ──────────────────────────────────────────────────────────────────
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  pageTest.reset();
  indexTest.reset();
  backNavTest.reset();
  personaMap.clear();
  mockIndex.features = [feat()];
  mockIndex.chats = {};
  mockChats.clear();
  mockGetFeature.pending = false;
  mockGetFeature.result = pageData();
  mockGetFeature.error = null;
  mockGetFeature.calls = [];
  mockOpenChat.calls = [];
  mockOpenTask.calls = [];
  mockToast.calls = [];
  mockMerge.calls = [];
  mockMerge.pending = false;
  mockMerge.error = null;
  mockMerge.result = null;
  indexTest.setIndex('p1', mockIndex as FeaturesIndex);
});
afterEach(() => {
  unmountAll();
  vi.useRealTimers();
  uninstallFakeDom();
  vi.restoreAllMocks();
});

// ═══ 1. Тег статуса: run.state (9 состояний) ═══════════════════════════════════
describe('Тег: run.state → подпись (макет §3)', () => {
  it('9 состояний → 8 подписей: idle показывается как «не начата»', () => {
    const cases: [FeatureState, string][] = [
      ['not_started', 'не начата'],
      ['idle', 'не начата'],
      ['running', 'идёт'],
      ['waiting', 'ждёт вас'],
      ['stopped', 'стоит'],
      ['merge_pending', 'ждёт согласия на мерж'],
      ['merging', 'мерж · идёт'],
      ['merged', 'смержена'],
      ['closed', 'закрыта без мержа'],
    ];
    for (const [state, label] of cases) {
      expect(featureRunStatusTag(state).label, `state=${state}`).toBe(label);
    }
  });

  it('running с активной стадией — «идёт · {этап}»', () => {
    expect(featureRunStatusTag('running', 'Производство').label).toBe('идёт · Производство');
    expect(featureRunStatusTag('running', null).label).toBe('идёт');
  });

  it('точка — у «ждёт вас» и «ждёт согласия на мерж»', () => {
    expect(featureRunStatusTag('waiting').dot).toBe(true);
    expect(featureRunStatusTag('merge_pending').dot).toBe(true);
    // У остальных состояний точки нет (undefined) — не false.
    expect(featureRunStatusTag('running').dot).toBeFalsy();
    expect(featureRunStatusTag('stopped').dot).toBeFalsy();
  });

  it('мутация: перепутать merge/wait → тона расходятся (red)', () => {
    // merge_pending — тон merge (не wait), waiting — тон wait (не merge).
    expect(featureRunStatusTag('merge_pending').tone).toBe('merge');
    expect(featureRunStatusTag('waiting').tone).toBe('wait');
  });

  it('страница: тег в шапке (1280) по run.state', async () => {
    mockGetFeature.result = pageData({ state: 'waiting' });
    const c = render({});
    await settle();
    const tag = findNodeByAttr(c, 'data-testid', 'feature-page-status');
    expect(tag).not.toBeNull();
    expect(textNodes(tag!).join('')).toContain('в работе');
    expect(textNodes(tag!).join('')).not.toContain('ждёт вас');
  });

  // П3: на 360 тег состояния живёт в карточке сводки (feature-mobile-status), в
  // тулбаре его нет; мета-строки по-прежнему нет.
  it('страница: 360 — тег состояния в карточке сводки, мета-строки нет', async () => {
    mockGetFeature.result = pageData({ state: 'waiting', steps: oneStep });
    const c = render({ isMobile: true });
    await settle();
    expect(findNodeByAttr(c, 'data-testid', 'feature-page-meta')).toBeNull();
    expect(findNodeByAttr(c, 'data-testid', 'feature-page-status'), 'в тулбаре тега нет').toBeNull();
    const tag = findNodeByAttr(c, 'data-testid', 'feature-mobile-status');
    expect(tag).not.toBeNull();
    expect(textNodes(tag!).join('')).toContain('в работе');
    expect(textNodes(tag!).join('')).not.toContain('ждёт вас');
  });
});

// ═══ 2. Вкладки: дефолт, сохранение, 360 ════════════════════════════════════════
describe('Вкладки (макет §4)', () => {
  it('по умолчанию «Ход»; мутация дефолта на «Разбор» → red', async () => {
    const c = render({});
    await settle();
    const tabs = findNodeByAttr(c, 'data-testid', 'feature-page-tabs');
    expect(tabs).not.toBeNull();
    const tl = tabByLabel(c, 'Ход');
    expect(tl).not.toBeNull();
    expect((tl as unknown as { getAttribute: (a: string) => string | null }).getAttribute('aria-selected')).toBe('true');
    // Мутация (в отчёте): DEFAULT_MAIN_TAB = 'review' → «Ход» не выбран → red.
  });

  it('выбор сохраняется: «Разбор» переживает размонтирование (стор, не DOM)', async () => {
    const c = render({});
    await settle();
    // Переключаем на «Разбор» (стор страницы; старое значение chats переводится в review).
    await act(async () => { setFeaturePageTab('chats'); });
    // Новый mount (страницу «скрыли и вернули»): выбор из стора.
    const c2 = render({});
    await settle();
    const chats = tabByLabel(c2, 'Разбор');
    expect(chats).not.toBeNull();
    expect((chats as unknown as { getAttribute: (a: string) => string | null }).getAttribute('aria-selected')).toBe('true');
    const tl = tabByLabel(c2, 'Ход');
    expect((tl as unknown as { getAttribute: (a: string) => string | null }).getAttribute('aria-selected')).toBe('false');
  });

  it('счётчик есть только у «Материалов»: у «Хода» и «Разбора» цифр нет', async () => {
    const c = render({});
    await settle();
    expect(textNodes(tabByLabel(c, 'Ход')!).join('')).toBe('Ход');
    expect(textNodes(tabByLabel(c, 'Разбор')!).join('')).toBe('Разбор');
  });

  // П3: на 360 вкладки — чипы в ряду с прокруткой (не сегменты: в 328 px не влезают).
  it('360: ряд чипов вкладок — горизонтальная прокрутка внутри себя', async () => {
    const c = render({ isMobile: true });
    await settle();
    const chips = findNodeByAttr(c, 'data-testid', 'feature-mobile-chips');
    expect(chips, 'ряда чипов нет').not.toBeNull();
    // Ряд прокручивается сам (overflowX auto); fakeDom держит style-объект на узле.
    const style = (chips as unknown as { style: Record<string, unknown> }).style;
    expect(style.overflowX).toBe('auto');
    // Пять вкладок в порядке спеки (screens-project.md:153).
    const labels = ['Сводка', 'Шаги', 'Решения', 'Макеты', 'События'];
    const btnTexts: string[] = [];
    const walk = (x: AnyNode) => {
      if (x.nodeType === 1 && x.nodeName === 'BUTTON') btnTexts.push(textNodes(x).join(' ').trim());
      for (const ch of x.childNodes) walk(ch);
    };
    walk(chips as unknown as AnyNode);
    expect(btnTexts).toEqual(labels);
  });
});

// ═══ 3. Тревога: attention.kind → тон + главное действие ═══════════════════════
describe('Тревога (макет §2)', () => {
  it('wait: тон warn (alarmView), «Ответить {имя}» в шапке (1280), клик → чат', async () => {
    personaMap.set('p-kira', 'Кира');
    mockGetFeature.result = pageData({ state: 'waiting', attention: attention('wait') });
    const c = render({});
    await settle();
    const alarm = findNodeByAttr(c, 'data-testid', 'feature-page-alarm');
    expect(alarm).not.toBeNull();
    expect((alarm as unknown as { getAttribute: (a: string) => string | null }).getAttribute('data-tone')).toBe('warn');
    // Главное действие — в шапке (1280), не в блоке.
    const main = findNodeByAttr(c, 'data-testid', 'feature-page-main-action');
    expect(main).not.toBeNull();
    // Имя — как в сторе персон (именительный); точный падеж (дательный) — полировка, не каркас.
    expect(textNodes(main!).join('')).toContain('Ответить Кира');
    // Клик → чат исполнителя.
    const btn = (main as unknown as { childNodes: AnyNode[] }).childNodes.find(n => n.nodeType === 1 && n.nodeName === 'BUTTON');
    const props = (btn as unknown as { __reactProps$?: string }) && null;
    // reactProps-помощник:
    const { reactProps } = await import('../chat/__tests__/fakeDom');
    const p = reactProps(btn!) as { onClick?: (e: unknown) => void } | null;
    await act(async () => { p?.onClick?.({}); });
    expect(mockOpenChat.calls).toContain('chat-kira');
  });

  it('stopped: тон stop (alarmView), «Чат {имя}»', async () => {
    personaMap.set('p-kira', 'Кира');
    mockGetFeature.result = pageData({ state: 'stopped', attention: attention('stopped') });
    const c = render({});
    await settle();
    const alarm = findNodeByAttr(c, 'data-testid', 'feature-page-alarm');
    expect(alarm).not.toBeNull();
    expect((alarm as unknown as { getAttribute: (a: string) => string | null }).getAttribute('data-tone')).toBe('stop');
    const main = findNodeByAttr(c, 'data-testid', 'feature-page-main-action');
    expect(main).not.toBeNull();
    expect(textNodes(main!).join('')).toContain('Чат Кира');
  });

  // Дефект 5519f071: причина тревоги — формулировка из executorStopVisual (как на
  // карточке и в панели деталей), а не сырой ключ бэка. Мутация: вернуть в FeaturePageAlert
  // `reason = a?.reason ?? null` без разбора stopped — оба теста ниже краснеют.
  it('stopped: причина — человеческая формулировка, не сырой ключ', async () => {
    mockGetFeature.result = pageData({ state: 'stopped', attention: attention('stopped', { reason: 'feature_held_expired' }) });
    const c = render({});
    await settle();
    const alarm = findNodeByAttr(c, 'data-testid', 'feature-page-alarm')!;
    const text = textNodes(alarm).join('');
    expect(text, 'формулировка из executorStopVisual').toContain('Чат исполнителя исчез за время паузы');
    expect(text, 'сырого ключа нет').not.toContain('feature_held_expired');
  });

  it('stopped: неизвестный ключ — нейтральная формулировка, без сырого ключа', async () => {
    mockGetFeature.result = pageData({ state: 'stopped', attention: attention('stopped', { reason: 'weird_new_key' }) });
    const c = render({});
    await settle();
    const alarm = findNodeByAttr(c, 'data-testid', 'feature-page-alarm')!;
    const text = textNodes(alarm).join('');
    expect(text, 'нейтральная форма default-ветки').toContain('Исполнение прервано');
    expect(text, 'сырого ключа нет').not.toContain('weird_new_key');
  });

  it('merge_pending: тон warn, «Мерж…» (Ф6: кнопка → общая модалка), пара «чат · задача»', async () => {
    mockGetFeature.result = pageData({ state: 'merge_pending', attention: attention('merge') });
    const c = render({});
    await settle();
    const alarm = findNodeByAttr(c, 'data-testid', 'feature-page-alarm');
    expect(alarm).not.toBeNull();
    expect((alarm as unknown as { getAttribute: (a: string) => string | null }).getAttribute('data-tone')).toBe('warn');
    const main = findNodeByAttr(c, 'data-testid', 'feature-page-main-action');
    expect(main).not.toBeNull();
    expect(textNodes(main!).join('')).toContain('Мерж…');
    // Пара «чат · задача» в блоке.
    expect(textNodes(alarm!).join('')).toContain('чат');
    expect(textNodes(alarm!).join('')).toContain('задача');
  });

  it('мутация: перепутать merge/wait в тревоге → тон wait=warn краснеет (red)', async () => {
    // wait — warn; если перепутать с merge-логикой (danger/stop) — тест выше падает.
    // Здесь фиксируем: wait ≠ stopped по тону.
    personaMap.set('p-kira', 'Кира');
    mockGetFeature.result = pageData({ state: 'waiting', attention: attention('wait') });
    const c = render({});
    await settle();
    const alarm = findNodeByAttr(c, 'data-testid', 'feature-page-alarm')!;
    expect((alarm as unknown as { getAttribute: (a: string) => string | null }).getAttribute('data-tone')).toBe('warn');
  });

  // П3: на 360 главное действие — в плашке «Ждёт вас» (brief.ask), блока тревоги
  // и 1280-слота главного действия на странице нет.
  it('360: главное действие — в плашке «Ждёт вас» (не в шапке)', async () => {
    personaMap.set('p-kira', 'Кира');
    mockGetFeature.result = askPage(
      { state: 'waiting' },
      { text: 'Согласовать волну', source: 'wait', sessionId: 'chat-kira', personaId: 'p-kira', since: new Date(NOW - 30 * 60000).toISOString() },
    );
    const c = render({ isMobile: true });
    await settle();
    const plate = findNodeByAttr(c, 'data-testid', 'feature-mobile-ask');
    expect(plate, 'плашки «Ждёт вас» нет').not.toBeNull();
    expect(textNodes(plate!).join('')).toContain('Ждёт вас');
    expect(textNodes(plate!).join('')).toContain('Ответить');
    // Блока тревоги и 1280-слота главного действия на 360 нет.
    expect(findNodeByAttr(c, 'data-testid', 'feature-page-alarm')).toBeNull();
    expect(findNodeByAttr(c, 'data-testid', 'feature-page-main-action')).toBeNull();
  });

  it('тревоги нет (running) — блока нет', async () => {
    mockGetFeature.result = pageData({ state: 'running', attention: null });
    const c = render({});
    await settle();
    expect(findNodeByAttr(c, 'data-testid', 'feature-page-alarm')).toBeNull();
  });

  it('«задача» в тревоге → openTaskInSection(id тревоги)', async () => {
    mockGetFeature.result = pageData({ state: 'waiting', attention: attention('wait', { taskId: 't-alert' }) });
    const c = render({});
    await settle();
    const alarm = findNodeByAttr(c, 'data-testid', 'feature-page-alarm')!;
    // Найти кнопку «задача» (NavTargetButton) и кликнуть.
    const btns = (function collect(x: AnyNode, out: AnyNode[] = []): AnyNode[] {
      if (x.nodeType === 1 && x.nodeName === 'BUTTON') {
        if (textNodes(x).join('').includes('задача')) out.push(x);
      }
      for (const ch of x.childNodes) collect(ch, out);
      return out;
    })(alarm);
    expect(btns.length).toBeGreaterThan(0);
    const { reactProps } = await import('../chat/__tests__/fakeDom');
    const p = reactProps(btns[0]) as { onClick?: (e: unknown) => void } | null;
    await act(async () => { p?.onClick?.({}); });
    expect(mockOpenTask.calls.some(t => t.id === 't-alert')).toBe(true);
  });
});

// ═══ 4. Чистая функция: главное действие ══════════════════════════════════════
describe('featurePrimaryAction', () => {
  it('wait → «Ответить {имя}» (chat), stopped → «Чат {имя}» (chat), merge → «Мерж…»', () => {
    const a = (kind: FeatureAttention['kind']): FeatureAttention =>
      ({ kind, taskId: 't1', since: null, reason: null, personaId: 'p1', linkedSessionId: 'c1' });
    expect(featurePrimaryAction(a('wait'), 'Кира')?.label).toBe('Ответить Кира');
    expect(featurePrimaryAction(a('stopped'), 'Кира')?.label).toBe('Чат Кира');
    expect(featurePrimaryAction(a('merge'), 'Кира')?.label).toBe('Мерж…');
    expect(featurePrimaryAction(null)).toBeNull();
  });
});

// ═══ 5. Ф6: действие «Мерж…» — гейты, диалог, POST /merge, 409/500, 360 ═══════
//
// «Мерж…» — только state=merge_pending; merging/merged/closed/running — нет (только
// пара «чат · задача»). Клик → общая модалка (портал в body) → «Мерж» → POST /merge.
// Двойной клик → 1 запрос (ref-гард); «Запускаю…» disabled; 409 — без красной ошибки
// (состояние обновляется); 500 — сообщение + «Повторить»; «Отмена» — без запроса;
// 360 — шторка.

// Первый <button> в поддереве.
function firstButton(n: AnyNode): AnyNode | null {
  if (n.nodeType === 1 && n.nodeName === 'BUTTON') return n;
  for (const c of n.childNodes) {
    const hit = firstButton(c);
    if (hit) return hit;
  }
  return null;
}

// <button> в поддереве с ТОЧНЫМ текстом (trim).
function buttonByText(n: AnyNode, text: string): AnyNode | null {
  let hit: AnyNode | null = null;
  const walk = (x: AnyNode) => {
    if (hit) return;
    if (x.nodeType === 1 && x.nodeName === 'BUTTON' && textNodes(x).join('').trim() === text) { hit = x; return; }
    for (const c of x.childNodes) walk(c);
  };
  walk(n);
  return hit;
}

// document.body как AnyNode (порталы модалки).
function bodyNode(): AnyNode {
  return (globalThis as { document: { body: unknown } }).document.body as unknown as AnyNode;
}

// Открыть диалог: клик по «Мерж…» (главное действие, 1280).
async function openMergeDialog(c: AnyNode) {
  const main = findNodeByAttr(c, 'data-testid', 'feature-page-main-action');
  expect(main, 'нет главного действия «Мерж…» (merge_pending, 1280)').not.toBeNull();
  const openBtn = firstButton(main as never)!;
  await act(async () => { (reactProps(openBtn)!.onClick as (e: unknown) => void)({}); });
}

describe('Ф6: «Мерж…» на странице фичи', () => {
  // ── Гейты: «Мерж…» только merge_pending ─────────────────────────────────────────
  it('merge_pending → «Мерж…» есть; merging/merged/closed/running → нет', async () => {
    const cases: [FeatureState, FeatureAttention | null, boolean][] = [
      ['merge_pending', attention('merge'), true],
      // merging: attention merge (пара «чат · задача»), но «Мерж…» — нет (state-гейт).
      ['merging', attention('merge'), false],
      ['merged', null, false],
      ['closed', null, false],
      ['running', null, false],
    ];
    for (const [state, att, expectMerge] of cases) {
      mockGetFeature.result = pageData({ state, attention: att });
      const c = render({});
      await settle();
      const all = textNodes(c).join('');
      // «Мерж…» (с многоточием) — только merge_pending.
      expect(all.includes('Мерж…'), `state=${state}: «Мерж…» должен быть ${expectMerge ? 'есть' : 'нет'}`).toBe(expectMerge);
    }
  });

  // ── Подтверждение → POST /merge один раз (двойной клик) ─────────────────────────
  it('«Мерж…» → диалог → «Мерж» → POST /merge (1 вызов) + тост', async () => {
    mockGetFeature.result = pageData({ state: 'merge_pending', attention: attention('merge') });
    mockMerge.result = { id: 'merge-1', title: 'Мерж · Моя фича', status: 'inProgress', description: '', priority: 'medium' } as Task;
    const c = render({});
    await settle();
    await openMergeDialog(c);
    const confirm = buttonByText(bodyNode(), 'Мерж');
    expect(confirm, 'нет кнопки «Мерж» в диалоге').not.toBeNull();
    await act(async () => { (reactProps(confirm!)!.onClick as (e: unknown) => void)({}); });
    await settle();
    expect(mockMerge.calls, 'POST /merge не вызван').toHaveLength(1);
    expect(mockToast.calls.some(([t]) => t === 'Задача мержа создана'), 'нет тоста об успехе').toBe(true);
  });

  it('двойной клик по «Мерж» → POST 1 раз (ref-гард, state батчится)', async () => {
    mockGetFeature.result = pageData({ state: 'merge_pending', attention: attention('merge') });
    mockMerge.pending = true; // запрос в полёте (не разрешается)
    const c = render({});
    await settle();
    await openMergeDialog(c);
    const confirm = buttonByText(bodyNode(), 'Мерж')!;
    // ДВА клика в ОДНОМ act (один тик): setState батчится, ref-гард — синхронный.
    await act(async () => {
      (reactProps(confirm)!.onClick as (e: unknown) => void)({});
      (reactProps(confirm)!.onClick as (e: unknown) => void)({});
    });
    expect(mockMerge.calls, 'двойной клик → >1 запроса (нет ref-гарда)').toHaveLength(1);
  });

  it('после «Мерж»: «Запускаю…» disabled (запрос в полёте)', async () => {
    mockGetFeature.result = pageData({ state: 'merge_pending', attention: attention('merge') });
    mockMerge.pending = true;
    const c = render({});
    await settle();
    await openMergeDialog(c);
    const confirm = buttonByText(bodyNode(), 'Мерж')!;
    await act(async () => { (reactProps(confirm)!.onClick as (e: unknown) => void)({}); });
    // Кнопка стала «Запускаю…» и заблокирована.
    const launching = buttonByText(bodyNode(), 'Запускаю…');
    expect(launching, 'нет «Запускаю…» после подтверждения').not.toBeNull();
    expect(reactProps(launching!)!.disabled, '«Запускаю…» не disabled').toBe(true);
  });

  // ── 409: без красной ошибки, состояние обновляется (диалог закрывается) ──────────
  it('409 «мерж уже идёт»: диалог закрывается, красной ошибки нет, POST 1 раз', async () => {
    mockGetFeature.result = pageData({ state: 'merge_pending', attention: attention('merge') });
    mockMerge.error = { name: 'HttpError', status: 409, message: 'Мерж уже идёт' } as Error & { status?: number };
    const c = render({});
    await settle();
    await openMergeDialog(c);
    const confirm = buttonByText(bodyNode(), 'Мерж')!;
    await act(async () => { (reactProps(confirm)!.onClick as (e: unknown) => void)({}); });
    await settle();
    expect(mockMerge.calls).toHaveLength(1);
    // Красной ошибки (feature-merge-error) нет; диалог закрыт (кнопки «Мерж»/«Отмена» исчезли).
    expect(buttonByText(bodyNode(), 'Запускаю…'), '409: «Запускаю…» должен исчезнуть (диалог закрыт)').toBeNull();
    const all = textNodes(bodyNode()).join('');
    expect(all.includes('Мерж'), '409: диалог не закрылся (кнопка «Мерж» на месте)').toBe(false);
  });

  // ── refetchFeaturePage: после успеха и 409 страница перезапрашивается (minor 4) ──
  it('успех мержа → refetchFeaturePage (getFeature 2-й раз)', async () => {
    mockGetFeature.result = pageData({ state: 'merge_pending', attention: attention('merge') });
    mockMerge.result = { id: 'merge-1', title: 'Мерж · Моя фича', status: 'inProgress', description: '', priority: 'medium' } as Task;
    const c = render({});
    await settle();
    expect(mockGetFeature.calls, 'первичный запрос').toHaveLength(1);
    await openMergeDialog(c);
    const confirm = buttonByText(bodyNode(), 'Мерж')!;
    await act(async () => { (reactProps(confirm)!.onClick as (e: unknown) => void)({}); });
    await settle();
    expect(mockGetFeature.calls, 'refetch после успеха (2-й запрос)').toHaveLength(2);
  });

  it('409 → refetchFeaturePage (getFeature 2-й раз)', async () => {
    mockGetFeature.result = pageData({ state: 'merge_pending', attention: attention('merge') });
    mockMerge.error = { name: 'HttpError', status: 409, message: 'Мерж уже идёт' } as Error & { status?: number };
    const c = render({});
    await settle();
    expect(mockGetFeature.calls, 'первичный запрос').toHaveLength(1);
    await openMergeDialog(c);
    const confirm = buttonByText(bodyNode(), 'Мерж')!;
    await act(async () => { (reactProps(confirm)!.onClick as (e: unknown) => void)({}); });
    await settle();
    expect(mockGetFeature.calls, 'refetch после 409 (2-й запрос)').toHaveLength(2);
  });

  // ── 500: сообщение сервера + «Повторить» (диалог остаётся) ──────────────────────
  it('500: сообщение сервера + «Повторить» (диалог открыт)', async () => {
    mockGetFeature.result = pageData({ state: 'merge_pending', attention: attention('merge') });
    mockMerge.error = { name: 'HttpError', status: 500, message: 'Worktree фичи не найден на диске' } as Error & { status?: number };
    const c = render({});
    await settle();
    await openMergeDialog(c);
    const confirm = buttonByText(bodyNode(), 'Мерж')!;
    await act(async () => { (reactProps(confirm)!.onClick as (e: unknown) => void)({}); });
    await settle();
    const all = textNodes(bodyNode()).join('');
    expect(all, 'нет сообщения сервера (500)').toContain('Worktree фичи не найден на диске');
    expect(buttonByText(bodyNode(), 'Повторить'), 'нет «Повторить» (500)').not.toBeNull();
  });

  // ── «Отмена»: без запроса, диалог закрывается ─────────────────────────────────────
  it('«Отмена» → диалог закрывается, POST /merge не шлётся', async () => {
    mockGetFeature.result = pageData({ state: 'merge_pending', attention: attention('merge') });
    const c = render({});
    await settle();
    await openMergeDialog(c);
    const cancel = buttonByText(bodyNode(), 'Отмена');
    expect(cancel, 'нет «Отмена» в диалоге').not.toBeNull();
    await act(async () => { (reactProps(cancel!)!.onClick as (e: unknown) => void)({}); });
    await settle();
    expect(mockMerge.calls, '«Отмена» послал POST /merge').toHaveLength(0);
    // Диалог закрыт: «Мерж»/«Отмена» исчезли.
    expect(buttonByText(bodyNode(), 'Отмена'), '«Отмена» на месте (диалог не закрыт)').toBeNull();
  });

  // ── 360: «Мерж…» в плашке «Ждёт вас», диалог — шторка ───────────────────────────
  // П3: на 360 решение мержа — главная кнопка плашки «Ждёт вас» (brief.ask source
  // 'merge'); клик открывает ту же модалку, на 360 — шторкой.
  it('360: «Мерж…» в плашке «Ждёт вас»; диалог — шторка (cc-sheet-card)', async () => {
    mockGetFeature.result = askPage(
      { state: 'merge_pending' },
      { text: 'Мерж готов', source: 'merge', sessionId: null, personaId: null, since: new Date(NOW - 30 * 60000).toISOString() },
    );
    const c = render({ isMobile: true });
    // useIsMobileModal читает window.matchMedia (fakeDom по умолчанию matches:false) —
    // для шторки переопределяем в matches:true (после installFakeDom, до рендера модалки).
    (globalThis as { window: Record<string, unknown> }).window.matchMedia =
      () => ({ matches: true, addEventListener: () => {}, removeEventListener: () => {} });
    await settle();
    // На 360 главное действие — в плашке «Ждёт вас» (не в шапке).
    const openBtn = findNodeByAttr(c, 'data-testid', 'feature-mobile-ask-primary');
    expect(openBtn, 'нет «Мерж…» в плашке «Ждёт вас» (360)').not.toBeNull();
    expect(textNodes(openBtn!).join('').trim()).toBe('Мерж…');
    // Клик → диалог (шторка).
    await act(async () => { (reactProps(openBtn!)!.onClick as (e: unknown) => void)({}); });
    // Шторка (cc-sheet-card) на месте; карточки (cc-modal-card) нет.
    const body = bodyNode();
    const has = (cls: string) => {
      let hit = false;
      const walk = (x: AnyNode) => {
        if (hit) return;
        if (x.nodeType === 1 && (x as unknown as { getAttribute?: (a: string) => string | null }).getAttribute?.('class')?.includes(cls)) { hit = true; return; }
        for (const ch of x.childNodes) walk(ch);
      };
      walk(body);
      return hit;
    };
    expect(has('cc-sheet-card'), '360: нет шторки (cc-sheet-card)').toBe(true);
    expect(has('cc-modal-card'), '360: карточка вместо шторки').toBe(false);
  });
});

// ═══ 6. Единая тревога (Ш4) ═══════════════════════════════════════════════════════
//
// «Молчит/стоит/тихо» из analysisLineState переехали в блок тревоги страницы: тега в
// шапке больше нет, а сама тревога стоит над вкладками и видна на всех шести. Тон —
// alarmView (F2): стоит — stop, молчит/тихо — warn.
// Мутации (в отчёте): (1) вернуть AnalysisTag в тулбар — краснеет «тега в шапке нет»;
// (2) убрать из FeaturePageAlert ветку silent — краснеют stuck/quiet; (3) тон stuck из
// 'waiting' вместо 'stopped' — краснеет тон stop.

describe('Единая тревога (Ш4)', () => {
  const OLD_TAG = 'feature-page-analysis-tag';
  const TABS = ['timeline', 'plans', 'stats'] as const;

  const attr = (n: AnyNode, a: string): string | null =>
    (n as unknown as { getAttribute: (a: string) => string | null }).getAttribute(a);
  const countAlarms = (c: AnyNode): number => {
    let n = 0;
    const walk = (x: AnyNode) => {
      if (x.nodeType === 1 && attr(x, 'data-testid') === 'feature-page-alarm') n++;
      for (const ch of x.childNodes) walk(ch);
    };
    walk(c);
    return n;
  };

  // «Зависла»: сторож позвал человека (staleAlertedAt), активности 3 часа — «стоит 3 ч».
  const stuckRun = () => pageData({
    state: 'stopped',
    steps: oneStep,
    lastActivityAt: new Date(NOW - 3 * 3_600_000).toISOString(),
    now: [{
      taskId: 't-1', stage: 'prod', title: 'Шаг', stepRef: 'Ш1',
      staleAlertedAt: new Date(NOW - 24 * 3_600_000).toISOString(),
    }],
  });
  // «Тихо»: флаг бэка quiet=true, 24 ч тишины — «тихо 24 ч».
  const quietRun = () => pageData({
    quiet: true,
    lastActivityAt: new Date(NOW - 24 * 3_600_000).toISOString(),
  });
  const nudgedRun = () => pageData({
    now: [{ taskId: 't-1', stage: 'prod', title: 'Шаг', stepRef: 'Ш1', nudgedAt: new Date(NOW - 3 * 3_600_000).toISOString() }],
  });

  it('полоса тревоги — одна и на каждой из трёх вкладок (attention)', async () => {
    mockGetFeature.result = pageData({ state: 'waiting', attention: attention('wait') });
    const c = render({});
    await settle();
    for (const tab of TABS) {
      act(() => { setFeaturePageTab(tab); });
      expect(findNodeByAttr(c, 'data-testid', 'feature-page-alarm'), `вкладка ${tab}: тревоги нет`).not.toBeNull();
      expect(countAlarms(c), `вкладка ${tab}: тревог не одна`).toBe(1);
    }
  });

  it('«стоит» сторожа — в той же полосе на всех трёх вкладках, тон stop, без второй тревоги', async () => {
    mockGetFeature.result = stuckRun();
    const c = render({});
    await settle();
    for (const tab of TABS) {
      act(() => { setFeaturePageTab(tab); });
      const alarm = findNodeByAttr(c, 'data-testid', 'feature-page-alarm');
      expect(alarm, `вкладка ${tab}: тревоги нет`).not.toBeNull();
      expect(countAlarms(c), `вкладка ${tab}: тревог не одна`).toBe(1);
      expect(attr(alarm!, 'data-tone')).toBe('stop');
      expect(textNodes(alarm!).join(''), `вкладка ${tab}`).toContain('стоит 3 ч');
      expect(textNodes(alarm!).join('')).toContain('Ш1 без движения');
    }
  });

  it('«молчит» (оклик без ответа) и «тихо» — тон warn, слова строки анализа', async () => {
    mockGetFeature.result = nudgedRun();
    let c = render({});
    await settle();
    let alarm = findNodeByAttr(c, 'data-testid', 'feature-page-alarm');
    expect(alarm).not.toBeNull();
    expect(attr(alarm!, 'data-tone')).toBe('warn');
    expect(textNodes(alarm!).join('')).toContain('молчит 3 ч');
    unmountAll();

    mockGetFeature.result = quietRun();
    pageTest.reset();
    indexTest.setIndex('p1', mockIndex as FeaturesIndex);
    c = render({});
    await settle();
    alarm = findNodeByAttr(c, 'data-testid', 'feature-page-alarm');
    expect(alarm).not.toBeNull();
    expect(attr(alarm!, 'data-tone')).toBe('warn');
    expect(textNodes(alarm!).join('')).toContain('тихо 24 ч');
  });

  // Живой путь: бэк отдаёт brief всегда (TasksController), поэтому тревога сторожа и
  // «не начата» обязаны остаться над вкладками и при непустом brief.
  const withBrief = (page: FeaturePageData): FeaturePageData => ({
    ...page,
    brief: {
      kind: 'running', now: null, reason: null,
      done: { stepsAccepted: 1, stepsTotal: 3, loops: 0, planState: 'cut' },
      next: [], elapsedMinutes: null, estimate: null, queue: null, note: null,
      ask: null, eta: null, computedAt: new Date(NOW).toISOString(),
    },
  });

  it('brief есть: «без движения» сторожа остаётся над вкладками, тон stop', async () => {
    mockGetFeature.result = withBrief(stuckRun());
    const c = render({});
    await settle();
    for (const tab of TABS) {
      act(() => { setFeaturePageTab(tab); });
      const alarm = findNodeByAttr(c, 'data-testid', 'feature-page-alarm');
      expect(alarm, `вкладка ${tab}: тревоги нет`).not.toBeNull();
      expect(countAlarms(c), `вкладка ${tab}: тревог не одна`).toBe(1);
      expect(attr(alarm!, 'data-tone')).toBe('stop');
      expect(textNodes(alarm!).join('')).toContain('без движения');
    }
  });

  it('brief есть: «Фича ещё не начата» остаётся над вкладками', async () => {
    mockGetFeature.result = withBrief(pageData({ state: 'not_started' }));
    const c = render({});
    await settle();
    const alarm = findNodeByAttr(c, 'data-testid', 'feature-page-alarm');
    expect(alarm).not.toBeNull();
    expect(textNodes(alarm!).join('')).toContain('Фича ещё не начата');
  });

  // П3д (Major 1, возврат инварианта, потерянного в П3): сигнал сторожа на 360
  // НЕ пропал — блок состояния (feature-page-alarm) монтируется на мобиле, как
  // на десктопе. Старого тега в шапке нет ни на одной ширине; состояние дублирует
  // тег карточки сводки. Мутация: убрать FeaturePageAlert из мобильной ветки
  // FeaturePage → «сигнал сторожа пропал» краснеет.
  it('тега «стоит/тихо» в шапке нет — ни на 1280, ни на 360; на 360 сигнал сторожа — блоком состояния и тегом карточки', async () => {
    mockGetFeature.result = stuckRun();
    const c = render({});
    await settle();
    expect(findNodeByAttr(c, 'data-testid', OLD_TAG), '1280: тег остался').toBeNull();
    expect(findNodeByAttr(c, 'data-testid', 'feature-page-alarm'), '1280: тревоги нет').not.toBeNull();
    unmountAll();
    pageTest.reset();
    mockGetFeature.result = stuckRun();
    const m = render({ isMobile: true });
    await settle();
    expect(findNodeByAttr(m, 'data-testid', OLD_TAG), '360: тег остался').toBeNull();
    expect(findNodeByAttr(m, 'data-testid', 'feature-page-alarm'), '360: сигнал сторожа пропал').not.toBeNull();
    const tag = findNodeByAttr(m, 'data-testid', 'feature-mobile-status');
    expect(tag, '360: тега состояния в карточке нет').not.toBeNull();
    expect(textNodes(tag!).join('')).toContain('стоит');
  });

  it('без сигнала сторожа и без attention — тревоги нет (moving, merged, draft)', async () => {
    const cases: [string, Partial<FeatureRun>][] = [
      ['moving — задача идёт', { now: [{ taskId: 't-1', stage: 'prod', title: 'Шаг', startedAt: new Date(NOW - 30 * 60000).toISOString() }] }],
      ['merged — смержена', { state: 'merged' }],
    ];
    for (const [label, runOver] of cases) {
      mockGetFeature.result = pageData(runOver);
      const c = render({});
      await settle();
      expect(findNodeByAttr(c, 'data-testid', 'feature-page-alarm'), `${label}: тревоги быть не должно`).toBeNull();
      unmountAll();
      pageTest.reset();
    }
  });

  it('wait: слова alarmView «Ждёт вас · …» и длительность; причина на 1280 — во фразе', async () => {
    mockGetFeature.result = pageData({ state: 'waiting', attention: attention('wait', { reason: 'уточни отступы' }) });
    const c = render({});
    await settle();
    expect(textNodes(findNodeByAttr(c, 'data-testid', 'feature-page-alarm')!).join('')).toContain('Ждёт вас · уточни отступы · 30 мин');
  });
});

describe('featureRunStatusTag: подпись очереди (Q5A)', () => {
  it('holdReason=queue и queue={2,3} → «в очереди · 2 из 3», тон hold', () => {
    const tag = featureRunStatusTag('paused', 'Продукт', { holdReason: 'queue', queue: { position: 2, length: 3 } });
    expect(tag).toEqual({ label: 'в очереди · 2 из 3', tone: 'hold' });
  });
  it('queue без цифр (бэк не отдал) → «в очереди» без нулей', () => {
    expect(featureRunStatusTag('paused', null, { holdReason: 'queue' }).label).toBe('в очереди');
  });
  it('holdReason=manual — прежняя подпись «на паузе»', () => {
    const tag = featureRunStatusTag('paused', null, { holdReason: 'manual', queue: { position: 2, length: 3 } });
    expect(tag).toEqual({ label: 'на паузе', tone: 'hold' });
  });
});

// ═══ Ш9a: 360 — тег не вытесняет название ═══════════════════════════════════════
describe('Ш9a: тег статуса на 360', () => {
  it('короткая подпись на каждом состоянии: одно слово («в работе»/«в очереди» — исключения), без «·»', () => {
    const states = ['not_started', 'idle', 'running', 'waiting', 'stopped', 'paused', 'draft', 'merge_pending', 'merging', 'merged', 'closed'] as const;
    // Ш4б: у тега страницы параметра stageName больше нет — он только состояние.
    const labels = states.flatMap(s => [
      featureRunStatusTag(s, 'Производство').label,
      featurePageStatusTag(s).label,
    ]);
    labels.push(featureRunStatusTag('paused', null, { holdReason: 'queue', queue: { position: 2, total: 5 } as never }).label, 'в очереди', featureRunStatusTag('bogus' as never).label);
    for (const label of labels) {
      const short = shortRunTagLabel(label);
      expect(short, label).not.toContain('·');
      if (short !== 'в работе' && short !== 'в очереди') expect(short.split(' ').length, `${label} → ${short}`).toBe(1);
    }
    expect(shortRunTagLabel('закрыта без мержа')).toBe('закрыта');
    expect(shortRunTagLabel('ждёт согласия на мерж')).toBe('ждёт');
  });

  // П3: тег живёт в теле на обеих ширинах — 1280 в шапке героя, 360 в карточке
  // сводки (героя на мобиле нет); в тулбаре тега нет ни на одной.
  it('тег живёт в теле: 1280 — в шапке героя, 360 — в карточке сводки; в тулбаре нет', async () => {
    mockGetFeature.result = pageData({ state: 'waiting', steps: oneStep });
    const c = render({});
    await settle();
    const hero = findNodeByAttr(c, 'data-testid', 'feature-page-hero');
    expect(hero, 'шапка в теле').not.toBeNull();
    expect(findNodeByAttr(hero as never, 'data-testid', 'feature-page-status'), 'тег внутри шапки в теле').not.toBeNull();
    unmountAll();
    pageTest.reset();
    mockGetFeature.result = pageData({ state: 'waiting', steps: oneStep });
    const m = render({ isMobile: true });
    await settle();
    expect(findNodeByAttr(m, 'data-testid', 'feature-page-hero'), 'на 360 героя нет').toBeNull();
    expect(findNodeByAttr(m, 'data-testid', 'feature-page-status'), 'в тулбаре на 360 тега нет').toBeNull();
    const tag = findNodeByAttr(m, 'data-testid', 'feature-mobile-status');
    expect(tag, 'тег в карточке сводки').not.toBeNull();
    expect(textNodes(tag!).join('')).toContain('в работе');
  });

  // Ш4а (аудит 2.3 п.1-3, макет 01-feature-header «стало»): одна полоса — по шагам;
  // этапы только числом; «до финала» из метастроки убран; число срока — из brief.eta.
  const countByRole = (c: ReturnType<typeof render>, role: string): number => {
    let n = 0;
    const walk = (x: unknown) => {
      const node = x as { nodeType?: number; getAttribute?: (a: string) => string | null; childNodes?: unknown[] };
      if (node.nodeType === 1 && node.getAttribute?.('role') === role) n += 1;
      for (const ch of node.childNodes ?? []) walk(ch);
    };
    walk(c as unknown);
    return n;
  };
  const stepProgress32 = { planState: 'cut', total: 32, accepted: 22, review: 3, work: 6, notCreated: 1, withdrawn: 0, unlinkedReworks: 0 };
  const briefWithEta = (page: FeaturePageData): FeaturePageData => ({
    ...page,
    brief: {
      kind: 'running', now: null, reason: null,
      done: { stepsAccepted: 22, stepsTotal: 32, loops: 0, planState: 'cut' },
      next: [], elapsedMinutes: null, estimate: null, queue: null, note: null,
      ask: null, eta: { minutes: 150, endsAt: null, source: 'history', clockStopped: null },
      computedAt: new Date(NOW).toISOString(),
    } as never,
  });

  it('шапка в теле: мета «N из M шагов · X из Y этапов» без оценки срока, одна полоса по шагам, одно число срока', async () => {
    mockGetFeature.result = briefWithEta(pageData({
      state: 'running',
      meta: { stagesDone: 4, stagesTotal: 10, parallelBranches: 2, etaMinutes: 180, progressPct: 52, approx: true },
      stepProgress: stepProgress32 as never,
    }));
    const c = render({});
    await settle();
    const meta = textNodes(findNodeByAttr(c, 'data-testid', 'feature-page-meta-line')!).join('');
    expect(meta).toContain('22 из 32 шагов');
    expect(meta).toContain('4 из 10 этапов · 2 ветки идут параллельно');
    // Мутация «вернуть etaMinutes в метастроку» краснеет на этой строке.
    expect(meta, 'оценки срока в метастроке нет').not.toContain('до финала');
    expect(meta).not.toContain('3 ч');
    // Мутация «вернуть полосу этапов» краснеет здесь: полоса одна и она по шагам (22/32 = 69).
    expect(countByRole(c, 'progressbar'), 'второй полосы нет').toBe(1);
    const bar = findNodeByAttr(c, 'data-testid', 'feature-page-progress')!;
    expect((bar as unknown as { attributes: Record<string, string> }).attributes['aria-valuenow']).toBe('69');
    // Одно крупное число срока — из brief.eta (150 мин).
    expect(textNodes(findNodeByAttr(c, 'data-testid', 'feature-page-eta')!).join('')).toContain('≈ 2 ч 30 мин');
    // Мета «эпик …» из шапки убрана (2.3 п.8).
    expect(findNodeByAttr(c, 'data-testid', 'feature-page-epic-meta')).toBeNull();
    expect(textNodes(findNodeByAttr(c, 'data-testid', 'feature-page-hero')!).join('')).not.toContain('эпик');
  });

  it('без данных шапка молчит: нет meta / stepProgress / eta — ни строк, ни полосы, ни числа', async () => {
    mockGetFeature.result = pageData({ state: 'running' });
    const c = render({});
    await settle();
    expect(findNodeByAttr(c, 'data-testid', 'feature-page-meta-line')).toBeNull();
    expect(findNodeByAttr(c, 'data-testid', 'feature-page-progress')).toBeNull();
    expect(findNodeByAttr(c, 'data-testid', 'feature-page-eta')).toBeNull();
  });

  it('мета и полоса по шагам видны на вкладках «Ход», «Материалы», «Разбор»; без stepProgress полосы нет', async () => {
    for (const tab of ['progress', 'materials', 'review'] as const) {
      setFeatureMainTab(tab);
      mockGetFeature.result = briefWithEta(pageData({
        state: 'running',
        meta: { stagesDone: 4, stagesTotal: 10, parallelBranches: 0, etaMinutes: 90, progressPct: 40, approx: true },
        stepProgress: { ...stepProgress32, total: 10, accepted: 4 } as never,
      }));
      const c = render({});
      await settle();
      expect(findNodeByAttr(c, 'data-testid', 'feature-page-meta-line'), `мета на «${tab}»`).not.toBeNull();
      const bar = findNodeByAttr(c, 'data-testid', 'feature-page-progress')!;
      expect((bar as unknown as { attributes: Record<string, string> }).attributes['aria-valuenow'], `полоса на «${tab}»`).toBe('40');
      expect(countByRole(c, 'progressbar'), `одна полоса на «${tab}»`).toBe(1);
    }
    setFeatureMainTab('progress');
    // progressPct есть (по этапам), stepProgress нет → полосы нет: старая шкала не вернулась.
    mockGetFeature.result = pageData({ state: 'running', meta: { stagesDone: 4, stagesTotal: 10, parallelBranches: 0, etaMinutes: 90, progressPct: 40, approx: true } });
    const c = render({});
    await settle();
    expect(findNodeByAttr(c, 'data-testid', 'feature-page-progress'), 'без stepProgress полосы нет').toBeNull();
  });
});

// ═══ П3д (Major 1): пауза и запуск на мобиле ═════════════════════════════════════
// Регрессия мобильной ветки П3: главное действие тулбара только десктоп
// (FeaturePageHeader.tsx, showPrimary = !isMobile && …), а кнопки «Снять паузу» /
// «Запустить фичу» жили в мобильной ветке HoldStateBlock — которая рендерилась
// только из FeaturePageAlert, а мобильная ветка тела FeaturePage его не монтировала.
// Фичу на паузе или в черновике с телефона было не снять/не запустить.
// Мутация (в отчёте): убрать `isMobile &&` из блока кнопок HoldStateBlock
// (FeaturePageHeader.tsx) → кнопки исчезают → тесты краснеют.
describe('П3д: состояние «пауза»/«черновик» на 360', () => {
  it('360: фича на паузе — блок состояния смонтирован, «Снять паузу» доступна', async () => {
    mockGetFeature.result = pageData({
      state: 'paused',
      hold: { reason: 'manual', since: new Date(NOW - 30 * 60000).toISOString() },
      steps: oneStep,
    });
    const c = render({ isMobile: true });
    await settle();
    const alarm = findNodeByAttr(c, 'data-testid', 'feature-page-alarm');
    expect(alarm, 'блок состояния не смонтирован').not.toBeNull();
    expect(textNodes(alarm!).join('')).toContain('Фича на паузе');
    const btn = findNodeByAttr(c, 'data-testid', 'feature-page-unpause');
    expect(btn, '«Снять паузу» недоступна').not.toBeNull();
    expect(textNodes(btn!).join('')).toContain('Снять паузу');
  });

  it('360: черновик — «Запустить фичу» доступна', async () => {
    mockGetFeature.result = pageData({ state: 'draft', steps: oneStep });
    const c = render({ isMobile: true });
    await settle();
    const alarm = findNodeByAttr(c, 'data-testid', 'feature-page-alarm');
    expect(alarm, 'блок состояния не смонтирован').not.toBeNull();
    expect(textNodes(alarm!).join('')).toContain('Черновик');
    const btn = findNodeByAttr(c, 'data-testid', 'feature-page-unpause');
    expect(btn, '«Запустить фичу» недоступна').not.toBeNull();
    expect(textNodes(btn!).join('')).toContain('Запустить фичу');
  });

  // Очередь — не «снять паузу» (это запуск вне очереди без предупреждения):
  // блок состояния есть, кнопки у него нет (макет feature-queue-1).
  it('360: очередь — блок состояния есть, кнопки «Снять паузу» нет', async () => {
    mockGetFeature.result = pageData({
      state: 'paused',
      hold: { reason: 'queue', since: new Date(NOW - 30 * 60000).toISOString() },
      queue: { position: 2, length: 5 },
      steps: oneStep,
    });
    const c = render({ isMobile: true });
    await settle();
    expect(findNodeByAttr(c, 'data-testid', 'feature-page-alarm'), 'блок очереди не смонтирован').not.toBeNull();
    expect(findNodeByAttr(c, 'data-testid', 'feature-page-unpause'), 'кнопки у очереди нет').toBeNull();
  });
});
