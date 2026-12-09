// Мобильная страница фичи (П3 · screens-project.md §«Фича · сводка»): чипы вкладок,
// сводка (состояние, срок, прогресс, «Сейчас / Дальше»), «Ждёт вас» (конкурентность
// двойного тапа), шаги, решения, макеты, события и состояния страницы.
//
// Окружение node (без jsdom): fakeDom (mount) + управляемый openChatById (журнал
// решений «Ждёт вас») + стаб sessionStorage (стек таба — критерий «смена вкладки не
// растит стек»). Данные страницы подаются пропами (стор не сеется: компонент читает
// только проп page).

import { act, createElement } from 'react';
import type { CSSProperties } from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { FeaturePageMobile } from '../FeaturePageMobile';
import { readTabStack, writeTabStack } from '../../../lib/tabStack';
import { mount, installFakeDom, uninstallFakeDom, findNodeByAttr, textNodes, reactProps } from '../../chat/__tests__/fakeDom';
import type { FeaturePageState, FeatureBrief } from '../../../lib/featurePage';
import type { FeatureHeaderModel } from '../FeaturePageHeroModel';
import type { FeatureRunTag } from '../FeatureStatusTag';
import type { FeatureRun } from '../../../types/featureRun';
import type { FeaturePage as FeaturePageData } from '../../../types/featureIndex';

// Настоящий тип узла fakeDom (класс в файле не экспортируется — берём из возврата mount).
type C = ReturnType<typeof mount>['container'];

// Журнал решений «Ждёт вас»: openChatById — переход в чат тревоги (source 'wait').
// pending — запрос в полёте: блокировка не снимается, второй тап обязан отклоняться.
const mockOpenChat = vi.hoisted(() => ({ calls: [] as string[], pending: false }));
vi.mock('../../../lib/openChat', () => ({
  openChatById: (id: string) => {
    mockOpenChat.calls.push(id);
    return mockOpenChat.pending ? new Promise<boolean>(() => {}) : Promise.resolve(true);
  },
}));

// Персоны: стор не сеется. Без этого мока ensurePersonasLoaded дёргает signalr
// (wireRealtime → getConnection) и в node-окружении первый же тест падает на
// «Cannot resolve '/hubs/session'» (как в FeaturePage.test.ts — там тот же мок).
const personaNames = vi.hoisted(() => new Map([['p1', 'Кира'], ['p2', 'Тимур']]));
vi.mock('../../../lib/personas', () => ({
  ensurePersonasLoaded: () => Promise.resolve(),
  getPersonaById: (id: string) => (personaNames.has(id) ? { id, name: personaNames.get(id)! } : undefined),
  usePersonasVersion: () => 0,
  // PersonaAvatar (лента событий) берёт из стора персон инициалы и шаг аватара.
  personaInitials: (name: string) => name.trim().slice(0, 2).toUpperCase() || '?',
  avatarThumbStep: (cssSize: number) => (cssSize > 0 ? 1 : 0),
}));

// Стек таба (sessionStorage `cc_tabstack`): в node хранилища нет — стаб на время теста.
let ssStore: Map<string, string>;

const nowIso = new Date(Date.now() - 60 * 60 * 1000).toISOString();

function makeRun(): FeatureRun {
  return {
    featureId: 'f1',
    state: 'running',
    epic: { id: 'f1', title: 'Мобильный UI', projectId: 'p1' },
    steps: [
      { id: 't3', title: 'Каркас в коде', stepRef: 'К1', status: 'done', personaId: 'p1', projectId: 'p1' },
      { id: 't1', title: 'Экраны проекта', stepRef: 'Г1', status: 'inProgress', personaId: 'p1', projectId: 'p1' },
      { id: 't2', title: 'Композер', stepRef: 'Г2', status: 'todo', personaId: null, projectId: 'p1' },
    ],
  } as unknown as FeatureRun;
}

function makeBrief(over: Partial<FeatureBrief> = {}): FeatureBrief {
  return {
    kind: 'running',
    now: { stage: 'prod', taskId: 't1', personaId: 'p1', stepRef: 'Г1', lane: 'front', since: nowIso },
    reason: null,
    done: { stepsAccepted: 3, stepsTotal: 8, loops: 0, planState: 'partial' },
    next: [{ stage: 'review', personaId: 'p2' }],
    elapsedMinutes: 120,
    estimate: null,
    queue: null,
    note: null,
    computedAt: new Date().toISOString(),
    ...over,
  } as FeatureBrief;
}

const WAITING_BRIEF = makeBrief({
  kind: 'waiting_you',
  reason: 'согласовать волну 3',
  ask: { text: 'Согласовать волну 3', source: 'wait', sessionId: 'chat-ask', personaId: 'p1', since: nowIso },
});

const MERGE_BRIEF = makeBrief({
  kind: 'waiting_you',
  reason: 'мерж',
  ask: { text: 'Мерж готов', source: 'merge', sessionId: null, personaId: null },
});

const EVENTS = [
  { at: nowIso, kind: 'accepted', taskId: 't3', stepRef: 'К1', personaId: 'p1', role: 'step', reason: null },
  { at: nowIso, kind: 'waiting', taskId: 't1', stepRef: 'Г1', personaId: 'p2', role: 'step', reason: null },
];

const headerModel: FeatureHeaderModel = {
  stepsLine: '3 из 8', stagesLine: null, activeStageLine: null,
  progressPct: 38, etaText: '≈ 2 дня',
  closedStateLine: null, countersLine: null, followUpLine: null,
};
const tag: FeatureRunTag = { label: 'идёт', tone: 'run' };

function okPage(over: Partial<FeaturePageData> = {}): FeaturePageState {
  return { status: 'ok', page: { run: makeRun(), events: EVENTS, eventsTotal: EVENTS.length, brief: makeBrief(), ...over } };
}

interface RenderProps {
  featureId?: string;
  onRetry?: () => void;
  onOpenFile?: (path: string, opts?: { taskId?: string; branch?: string }) => void;
  onAnswerAsk?: () => void;
}

function element(page: FeaturePageState, props: RenderProps = {}) {
  return createElement(FeaturePageMobile, {
    featureId: props.featureId ?? 'f1', title: 'Мобильный UI', page,
    headerModel, tag,
    onOpenKeyChat: () => {},
    onRetry: props.onRetry ?? (() => {}),
    onOpenFile: props.onOpenFile,
    onAnswerAsk: props.onAnswerAsk,
  });
}

async function render(page: FeaturePageState, props: RenderProps = {}): Promise<C> {
  const { container } = mount(element(page, props));
  await act(async () => { await new Promise(r => setTimeout(r, 0)); });
  return container;
}

// Все узлы по data-атрибуту (findNodeByAttr находит только первый).
function collectByAttr(root: C, attr: string, value: string): C[] {
  const out: C[] = [];
  const walk = (x: C) => {
    if (x.nodeType === 1 && x.getAttribute(attr) === value) out.push(x);
    for (const c of x.childNodes) walk(c);
  };
  walk(root);
  return out;
}

// Кнопка по видимой подписи (чипы несут только текст).
function findButtonByText(root: C, label: string): C {
  let hit: C | null = null;
  const walk = (x: C) => {
    if (hit) return;
    if (x.nodeType === 1 && x.nodeName === 'BUTTON' && textNodes(x).join(' ').includes(label)) { hit = x; return; }
    for (const c of x.childNodes) walk(c);
  };
  walk(root);
  if (!hit) throw new Error(`Кнопка не найдена: ${label}`);
  return hit;
}

async function click(node: C) {
  await act(async () => { (reactProps(node)!.onClick as () => void)(); });
}

async function openTab(c: C, label: string) {
  const chips = findNodeByAttr(c, 'data-testid', 'feature-mobile-chips')!;
  await click(findButtonByText(chips, label));
}

describe('FeaturePageMobile (П3)', () => {
  beforeEach(() => {
    installFakeDom();
    mockOpenChat.calls = [];
    mockOpenChat.pending = false;
    ssStore = new Map();
    (globalThis as unknown as { sessionStorage: unknown }).sessionStorage = {
      getItem: (k: string) => ssStore.get(k) ?? null,
      setItem: (k: string, v: string) => { ssStore.set(k, v); },
      removeItem: (k: string) => { ssStore.delete(k); },
      clear: () => { ssStore.clear(); },
    };
  });
  afterEach(() => { uninstallFakeDom(); });

  // === Критерий c1: двойной тап — одно решение ===
  it('двойной тап решения — один вызов', async () => {
    mockOpenChat.pending = true;
    const c = await render(okPage({ brief: WAITING_BRIEF }));
    const btn = findNodeByAttr(c, 'data-testid', 'feature-mobile-ask-primary')!;
    await click(btn);
    await click(btn);
    // Блокировка: второй тап в полёте первого запроса отклонён — один вызов.
    expect(mockOpenChat.calls).toEqual(['chat-ask']);
  });

  it('смена фичи не наследует блокировку старого решения (сверка featureId)', async () => {
    mockOpenChat.pending = true;
    const { root, container } = mount(element(okPage({ brief: WAITING_BRIEF })));
    await act(async () => { await new Promise(r => setTimeout(r, 0)); });
    const c = container;
    await click(findNodeByAttr(c, 'data-testid', 'feature-mobile-ask-primary')!);
    expect(mockOpenChat.calls).toEqual(['chat-ask']);
    // Та же страница получает другую фичу (WorkspacePage переиспользует экземпляр).
    await act(async () => { root.render(element(okPage({ brief: WAITING_BRIEF }), { featureId: 'f2' })); });
    // Тап новой фичи не заблокирован висящим решением старой.
    await click(findNodeByAttr(c, 'data-testid', 'feature-mobile-ask-primary')!);
    expect(mockOpenChat.calls).toEqual(['chat-ask', 'chat-ask']);
  });

  // === Критерий c2: смена вкладки не растит стек ===
  it('смена вкладки не добавляет запись в стек', async () => {
    writeTabStack('projects', ['#/projects/p1', '#/projects/p1/feature/f1']);
    const before = readTabStack('projects');
    const c = await render(okPage());
    await openTab(c, 'Шаги');
    expect(readTabStack('projects')).toEqual(before);
    // Вкладка действительно сменилась: содержимое «Шагов» на месте.
    expect(findNodeByAttr(c, 'data-testid', 'feature-mobile-steps')).not.toBeNull();
  });

  // === Чипы: порядок спеки, цели ≥40, прокрутка внутри ряда ===
  it('пять чипов в порядке спеки, цели ≥40, ряд прокручивается внутри себя', async () => {
    const c = await render(okPage());
    const chips = findNodeByAttr(c, 'data-testid', 'feature-mobile-chips')!;
    const order = ['Сводка', 'Шаги', 'Решения', 'Макеты', 'События'];
    const btns: C[] = [];
    const walk = (x: C) => {
      if (x.nodeType === 1 && x.nodeName === 'BUTTON') btns.push(x);
      for (const ch of x.childNodes) walk(ch);
    };
    walk(chips);
    expect(btns.map(b => textNodes(b).join(' ').trim())).toEqual(order);
    for (const b of btns) {
      const style = (reactProps(b)!.style ?? {}) as CSSProperties;
      expect(Number(style.minHeight)).toBeGreaterThanOrEqual(40);
      expect(Number(style.minWidth)).toBeGreaterThanOrEqual(40);
    }
    const rowStyle = (reactProps(chips)!.style ?? {}) as CSSProperties;
    expect(rowStyle.overflowX).toBe('auto');
  });

  // === Сводка: состояние, срок, прогресс, «Сейчас / Дальше» ===
  it('сводка: карточка с состоянием, сроком, прогрессом и «Сейчас / Дальше»', async () => {
    const c = await render(okPage());
    const card = findNodeByAttr(c, 'data-testid', 'feature-mobile-summary-card')!;
    const t = textNodes(card).join(' ');
    expect(t).toContain('идёт');
    expect(t).toContain('осталось ≈ 2 дня');
    expect(t).toContain('3 из 8');
    expect(t).toContain('Сейчас:');
    expect(t).toContain('Производство шага Г1');
    expect(t).toContain('Дальше:');
    expect(t).toContain('Ревью');
    const bar = findNodeByAttr(c, 'data-testid', 'feature-mobile-progress')!;
    expect(bar.getAttribute('aria-valuenow')).toBe('38');
  });

  // === «Ждёт вас»: две кнопки во всю ширину, цели 40 ===
  it('«Ждёт вас»: плашка с двумя кнопками во всю ширину (цель 40)', async () => {
    const c = await render(okPage({ brief: WAITING_BRIEF }));
    const plate = findNodeByAttr(c, 'data-testid', 'feature-mobile-ask')!;
    const t = textNodes(plate).join(' ');
    expect(t).toContain('Ждёт вас');
    expect(t).toContain('Согласовать волну 3');
    const primary = findNodeByAttr(c, 'data-testid', 'feature-mobile-ask-primary')!;
    const secondary = findNodeByAttr(c, 'data-testid', 'feature-mobile-ask-secondary')!;
    for (const b of [primary, secondary]) {
      const style = (reactProps(b)!.style ?? {}) as CSSProperties;
      expect(Number(style.minHeight)).toBeGreaterThanOrEqual(40);
      expect(style.width).toBe('100%');
    }
    expect(textNodes(primary).join(' ')).toContain('Ответить');
    expect(textNodes(secondary).join(' ')).toContain('Открыть чат');
  });

  // П3д (Major 2): мёртвая кнопка — ask без мержа и без sessionId: onDecide не
  // имеет куда вести (ни диалог мержа, ни чат тревоги) и молча ничего не делал.
  // Как у десктопного FeatureAskBlock: кнопки нет, если действия нет. Плашка и
  // «Открыть чат» остаются. Мутация: вернуть unconditional рендер primary → тест краснеет.
  it('ask без merge и без sessionId — primary-кнопки нет (мёртвая кнопка не рисуется)', async () => {
    const c = await render(okPage({ brief: makeBrief({
      kind: 'waiting_you',
      ask: { text: 'Согласовать волну 3', source: 'wait', sessionId: null, personaId: 'p1', since: nowIso },
    }) }));
    expect(findNodeByAttr(c, 'data-testid', 'feature-mobile-ask'), 'плашка есть').not.toBeNull();
    expect(findNodeByAttr(c, 'data-testid', 'feature-mobile-ask-primary'), 'мёртвая primary нарисована').toBeNull();
    expect(findNodeByAttr(c, 'data-testid', 'feature-mobile-ask-secondary'), '«Открыть чат» на месте').not.toBeNull();
  });

  it('«Мерж…» — то же решение, что десктоп: диалог мержа, не чат', async () => {
    let merged = 0;
    const c = await render(okPage({ brief: MERGE_BRIEF }), { onAnswerAsk: () => { merged++; } });
    const primary = findNodeByAttr(c, 'data-testid', 'feature-mobile-ask-primary')!;
    expect(textNodes(primary).join(' ')).toContain('Мерж');
    await click(primary);
    expect(merged).toBe(1);
    expect(mockOpenChat.calls).toEqual([]);
  });

  // === Состояния: загрузка и ошибка — вкладки видны ===
  it('загрузка: скелеты карточек, чипы на месте', async () => {
    const c = await render({ status: 'loading' });
    expect(findNodeByAttr(c, 'data-testid', 'feature-mobile-skeleton')).not.toBeNull();
    expect(findNodeByAttr(c, 'data-testid', 'feature-mobile-chips')).not.toBeNull();
  });

  it('ошибка: «Повторить» перезапрашивает, чипы на месте', async () => {
    let retried = 0;
    const c = await render({ status: 'error' }, { onRetry: () => { retried++; } });
    expect(textNodes(c).join(' ')).toContain('Повторить');
    expect(findNodeByAttr(c, 'data-testid', 'feature-mobile-chips')).not.toBeNull();
    await click(findNodeByAttr(c, 'data-testid', 'feature-mobile-retry')!);
    expect(retried).toBe(1);
  });

  // === Шаги: строки с меткой, названием, исполнителем и словом состояния ===
  it('шаги: строки с меткой шага, названием, исполнителем и состоянием', async () => {
    const c = await render(okPage());
    await openTab(c, 'Шаги');
    const rows = collectByAttr(c, 'data-testid', 'feature-mobile-step-row');
    expect(rows).toHaveLength(3);
    const t = textNodes(c).join(' ');
    expect(t).toContain('Г1');
    expect(t).toContain('Экраны проекта');
    expect(t).toContain('в работе');
    expect(t).toContain('принято');
    expect(t).toContain('без исполнителя');
  });

  // === Решения: карточки вердиктов ===
  it('решения: карточка принятого шага', async () => {
    const c = await render(okPage());
    await openTab(c, 'Решения');
    const cards = collectByAttr(c, 'data-testid', 'feature-mobile-decision-card');
    expect(cards).toHaveLength(1);
    expect(textNodes(cards[0]).join(' ')).toContain('принято К1');
  });

  it('решения: пусто — «Решений пока нет»', async () => {
    const c = await render(okPage({ events: [EVENTS[1]], eventsTotal: 1 }));
    await openTab(c, 'Решения');
    expect(textNodes(c).join(' ')).toContain('Решений пока нет');
  });

  // === Макеты: строки 56, тап открывает файл ===
  it('макеты: строка со статусом, тап открывает главный html', async () => {
    const opened: string[] = [];
    const c = await render(okPage({
      mockups: [{
        path: 'docs/mockups/project.html', title: 'Проект Г', status: 'approved',
        files: [{ path: 'docs/mockups/project.html', exists: true }],
        source: 'header', taskId: null, authorPersonaId: null, modifiedAt: null,
      }],
    }), { onOpenFile: (p) => { opened.push(p); } });
    await openTab(c, 'Макеты');
    const row = findNodeByAttr(c, 'data-testid', 'feature-mobile-mockup-row')!;
    expect(textNodes(row).join(' ')).toContain('Проект Г');
    expect(textNodes(row).join(' ')).toContain('утверждён');
    await click(row);
    expect(opened).toEqual(['docs/mockups/project.html']);
  });

  // === События: лента ===
  it('события: лента с формулировками', async () => {
    const c = await render(okPage());
    await openTab(c, 'События');
    const t = textNodes(c).join(' ');
    expect(t).toContain('ждёт вашего ответа');
    expect(t).toContain('принято К1');
  });

  // === Пусто: фича без плана ===
  it('пусто: фича только заведена', async () => {
    const c = await render(okPage({
      run: { featureId: 'f1', state: 'not_started' } as unknown as FeatureRun,
      events: [], eventsTotal: 0, brief: undefined,
    }));
    expect(textNodes(c).join(' ')).toContain('Фича только заведена');
    expect(findNodeByAttr(c, 'data-testid', 'feature-mobile-chips')).not.toBeNull();
  });
});