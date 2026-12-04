// Ф2: контейнер FeatureChatCard — фича в шапке чата ссылкой (макет chat-header-2026-12/feature,
// Д4–Д6). Окружение — настоящий компонент на fakeDom с живыми сторами (featuresIndex/
// featureRuns/featureBackNav/featurePage), как раньше: «поздний индекс», «смена чата на живом
// компоненте» достижимы только так. Render-prop children(parts) здесь рисует части как шапка
// (заголовок из titleFeature, мета из metaLink.node, кромка, тревога).
//
// Что защищается: до индекса — обычная шапка (children(null)); ключевой чат — имя из keyChat
// в заголовке, тихой ссылки в мете нет; чат шага — своё имя + ссылка в мете; старый поповер не
// открывается вовсе; клик по ссылке — ровно один переход (cc-open-feature / returnToFeature по
// указателю); переключатель «1/N ›» меняет ссылку и кромку на месте без перехода; смена чата и
// поздний индекс не подменяют выбранную фичу и не плодят второй индикатор; кромка 2 px, цвет —
// состояние, смержена=100%, закрытая=фактическая доля, без данных — однотонная; действие
// тревоги — прежний маршрут; 360 — цель 40, кнопки тревоги в шапке нет.
//
// Мутации (в отчёте задачи): смена чата без сброса выбора; isKey по keySessionId.

import { act, createElement, Fragment } from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { FeatureChatCard, type FeatureHeaderParts } from './FeatureChatCard';
import { C } from '../../../lib/design';
import { refetchFeatureRuns, __test as runsStore } from '../../../lib/featureRuns';
import { __test as indexStore } from '../../../lib/featuresIndex';
import { __test as backNav } from '../../../lib/featureBackNav';
import { __test as pageStore, setFeatureMainTab, getFeatureMainTab } from '../../../lib/featurePage';
import { mount, installFakeDom, uninstallFakeDom, findNodeByAttr, textNodes, reactProps } from '../__tests__/fakeDom';
import type { FeatureIndexFeature, FeaturesIndex } from '../../../types/featureIndex';
import type { FeatureRun } from '../../../types/featureRun';

const { personaMap, data, openChatCalls } = vi.hoisted(() => ({
  personaMap: new Map<string, string>([['p-kira', 'Кира'], ['p-gleb', 'Глеб']]),
  // Ответы api для сторов, которые их читают: индекс проекта и run'ы чата. Меняются
  // в тесте — это и есть «поздний индекс» и «приход run».
  data: { index: { features: [], chats: {} } as unknown, runs: [] as unknown[] },
  openChatCalls: [] as string[],
}));
vi.mock('../../../lib/personas', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../../lib/personas')>();
  return { ...orig, getPersonaById: (id: string) => (personaMap.has(id) ? { id, name: personaMap.get(id) } : undefined) };
});
vi.mock('../../../lib/api', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../../lib/api')>();
  return { ...orig, api: { ...orig.api, tasks: { ...orig.api.tasks,
    featuresIndex: async () => data.index as FeaturesIndex,
    getFeatures: async () => data.runs as FeatureRun[],
  } } };
});
// openChatById — наблюдаемый spy: «один клик — ровно одно действие» мерится числом вызовов.
vi.mock('../../../lib/openChat', () => ({
  openChatById: (id: string) => { openChatCalls.push(id); return Promise.resolve(true); },
}));
// useFeatureRuns.wireRealtime зовёт signalr.onMessage — в node hub не построить (нет URL).
vi.mock('../../../lib/signalr', () => ({ onMessage: () => () => {}, onReconnected: () => () => {} }));

function feat(over: Partial<FeatureIndexFeature> = {}): FeatureIndexFeature {
  return {
    featureId: 'f1', title: 'Правда о прогрессе', projectId: 'p1',
    bucket: 'running', state: 'running', attention: null,
    rail: [], chips: ['open'],
    stepsAccepted: 0, stepsTotal: 0, loops: 0,
    now0: null, lastActivityAt: null, summary: null,
    keySessionId: null, keyArchived: false, keyProjectId: null, chatCount: 0,
    ...over,
  } as FeatureIndexFeature;
}

function run(over: Partial<FeatureRun> = {}): FeatureRun {
  return {
    featureId: 'f1', state: 'running',
    epic: { id: 'f1', title: 'Фича', status: 'todo' },
    steps: [], reviews: [], qa: [], final: null, merge: null,
    verdicts: { accepted: 0, acceptedWithRemarks: 0, returned: 0, withdrawn: 0, loops: 0 },
    progress: 0, ready: false, now: [], attention: null, closed: false, summary: null,
    ...over,
  } as FeatureRun;
}

const sp = (accepted: number, total: number) => ({
  planState: 'cut' as const, total, accepted, review: 0, work: 0, notCreated: 0, withdrawn: 0, unlinkedReworks: 0,
});
// Числа строки индекса (фолбэк без run): те же поля, что отдаёт бэк в features/index.
const indexProgress = { stepsAccepted: 5, stepsTotal: 30, stepsReview: 2, stepsWork: 3, stepsNotCreated: 20, planState: 'cut' as const };

let focusCount = 0;
const roots: import('react-dom/client').Root[] = [];

function seedIndex(features: FeatureIndexFeature[], chats: Record<string, { featureId: string; kind: string; taskRole: string | null; stepRef: string | null; lane: string | null }[]>): void {
  const idx = { features, chats } as FeaturesIndex;
  indexStore.reset();
  indexStore.setIndex('p1', idx);
  data.index = idx; // эффект useFeaturesIndex возвращает тот же срез — seeded не затирается
}
function seedOne(f: FeatureIndexFeature, sessionId = 's-me'): void {
  seedIndex([f], { [sessionId]: [{ featureId: f.featureId, kind: 'executor', taskRole: 'step', stepRef: 'Ш8', lane: 'front' }] });
}

// Раскладка частей как в шапке: заголовок из titleFeature (имя + клик open), мета из
// metaLink.node, кромка, тревога. titleFeature — данные (шапка рисует заголовок сама).
function layout(parts: FeatureHeaderParts | null) {
  if (!parts) return null;
  return createElement(Fragment, null,
    parts.titleFeature
      ? createElement('button', {
          key: 't', 'data-testid': 'rendered-title', 'aria-label': parts.titleFeature.ariaLabel,
          onClick: parts.titleFeature.open,
        }, parts.titleFeature.name)
      : null,
    parts.metaLink ? parts.metaLink.node : null,
    parts.edge,
    parts.alarm,
  );
}

async function renderCard(over: { isMobile?: boolean; sessionId?: string } = {}) {
  const { root, container } = mount(createElement(FeatureChatCard, {
    sessionId: over.sessionId ?? 's-me', projectId: 'p1', isMobile: over.isMobile ?? false,
    onFocusComposer: () => { focusCount++; }, children: layout,
  }));
  roots.push(root);
  // Первичные запросы сторов (effects) — промисы: ждём полный хвост микрозадач.
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
  return container;
}

// Диспатчер-журнал: пишет события и исполняет роль воркспейса (handled=true для
// cc-open-feature — как обработчик WorkspacePage), чтобы «один клик — одно действие»
// мерился длиной журнала.
function eventLog(): { type: string; detail: Record<string, unknown> }[] {
  const log: { type: string; detail: Record<string, unknown> }[] = [];
  (globalThis as { window: { dispatchEvent: (e: Event) => boolean } }).window.dispatchEvent = (e: Event) => {
    const detail = (e as CustomEvent).detail as Record<string, unknown>;
    log.push({ type: e.type, detail });
    if (e.type === 'cc-open-feature') detail.handled = true;
    return true;
  };
  return log;
}

function click(node: ReturnType<typeof findNodeByAttr>): void {
  act(() => { (reactProps(node!)!.onClick as (e?: unknown) => void)({ stopPropagation: () => {} }); });
}

type N = NonNullable<ReturnType<typeof findNodeByAttr>>;
function walk(n: N, fn: (x: N) => void): void {
  fn(n);
  for (const c of (n as unknown as { childNodes: N[] }).childNodes) walk(c, fn);
}
const doc = () => (globalThis as unknown as { document: { body: N } }).document;
const inBody = (testId: string) => findNodeByAttr(doc().body, 'data-testid', testId);
const textOf = (n: N): string => textNodes(n).join('');
function countTestId(c: N, testId: string): number {
  let k = 0;
  walk(c, (x) => { if (x.nodeType === 1 && x.getAttribute('data-testid') === testId) k++; });
  return k;
}
function styleOf(n: N): Record<string, string> {
  return (n as unknown as { style: Record<string, string> }).style;
}

const linkOf = (c: N) => findNodeByAttr(c, 'data-testid', 'feature-chat-link');
const linkName = (c: N) => textOf(findNodeByAttr(c, 'data-testid', 'feature-chat-link-name')!);
const titleOf = (c: N) => findNodeByAttr(c, 'data-testid', 'rendered-title');
const barOf = (c: N) => findNodeByAttr(c, 'data-testid', 'feature-card-bar');

beforeEach(() => {
  indexStore.reset(); runsStore.reset(); backNav.reset(); pageStore.reset();
  data.index = { features: [], chats: {} }; data.runs = [];
  openChatCalls.length = 0; focusCount = 0;
  installFakeDom();
});
afterEach(() => {
  for (const r of roots) act(() => { r.unmount(); });
  roots.length = 0;
  vi.unstubAllGlobals();
  uninstallFakeDom();
});

describe('FeatureChatCard: до индекса — обычная шапка', () => {
  it('индекса нет (срез не пришёл): children зовётся с null, ссылки и кромки нет', async () => {
    const c = await renderCard();
    expect(linkOf(c), 'ссылка до индекса').toBeNull();
    expect(barOf(c), 'кромка до индекса').toBeNull();
    expect(titleOf(c), 'заголовок-фича до индекса').toBeNull();
  });

  it('ключевой чат без keyChat (старый ответ/общий чат) — обычная шапка с тихой ссылкой, не заголовок-фича', async () => {
    seedOne(feat({ ...indexProgress, keySessionId: 's-me' }));
    const c = await renderCard();
    expect(titleOf(c), 'isKey по keySessionId — запрещённый пересчёт').toBeNull();
    expect(linkName(c), 'имя ссылки — из индекса').toBe('Правда о прогрессе');
  });
});

describe('FeatureChatCard: ключевой чат — имя фичи в заголовке', () => {
  it('keyChat на этом чате: заголовок = keyChat.title, тихой ссылки в мете нет (дубль не рисуется)', async () => {
    seedOne(feat({
      ...indexProgress, keySessionId: 's-me',
      keyChat: { chatId: 's-me', featureId: 'f1', title: 'Шапка и навигация чата', source: 'start' },
    }));
    const c = await renderCard();
    expect(textOf(titleOf(c)!)).toBe('Шапка и навигация чата');
    expect(linkOf(c), 'в ключевом чате тихая ссылка не рисуется').toBeNull();
    expect(titleOf(c)!.getAttribute('aria-label')).toContain('ключевой чат фичи');
  });

  it('тап по заголовку-ссылке: ровно один переход cc-open-feature, поповера нет', async () => {
    seedOne(feat({ keyChat: { chatId: 's-me', featureId: 'f1', title: 'Шапка', source: 'start' } }));
    const c = await renderCard();
    const log = eventLog();
    click(titleOf(c));
    expect(log.length, 'один клик — ровно одно действие').toBe(1);
    expect(log[0].type).toBe('cc-open-feature');
    expect(log[0].detail).toMatchObject({ featureId: 'f1', fromChatId: 's-me', fromChat: true });
    expect(inBody('feature-popover'), 'старый поповер фичи не открывается').toBeNull();
    expect(getFeatureMainTab(), 'без возврата всегда ведём на «Ход»').toBe('progress');
  });
});

describe('FeatureChatCard: чат шага — тихая ссылка в мете', () => {
  it('keyChat на другом чате: своего заголовка-фичи нет, ссылка с именем фичи и полным aria', async () => {
    seedOne(feat({
      ...indexProgress,
      keyChat: { chatId: 's-key', featureId: 'f1', title: 'Шапка', source: 'chain' },
    }));
    const c = await renderCard();
    expect(titleOf(c)).toBeNull();
    expect(linkName(c)).toBe('Правда о прогрессе');
    const aria = linkOf(c)!.getAttribute('aria-label')!;
    expect(aria).toContain('Фича «Правда о прогрессе»');
    expect(aria).toContain('Состояние: идёт');
    expect(aria, 'точный счёт известен — он в доступном имени').toContain('5 из 30');
  });

  it('тап по ссылке: один переход, поповера нет; с указателем — returnToFeature на записанную вкладку', async () => {
    seedOne(feat({ ...indexProgress }));
    const c1 = await renderCard();
    const log1 = eventLog();
    click(linkOf(c1));
    expect(log1.length).toBe(1);
    expect(log1[0].detail).toMatchObject({ featureId: 'f1', fromChatId: 's-me', fromChat: true });
    expect(inBody('feature-popover')).toBeNull();

    indexStore.reset(); backNav.reset();
    seedOne(feat({ ...indexProgress }));
    setFeatureMainTab('materials');
    backNav.recordFeatureReturn('f1', { kind: 'chat', id: 's-me' }, 'Правда о прогрессе');
    const c2 = await renderCard();
    const log2 = eventLog();
    click(linkOf(c2));
    expect(getFeatureMainTab(), 'вернулись не на записанную вкладку').toBe('materials');
    expect(log2[0].detail).toMatchObject({ featureId: 'f1', fromChat: false });
  });

  it('нет данных о шагах — счёт не объявляется в доступном имени', async () => {
    seedOne(feat());
    const c = await renderCard();
    expect(linkOf(c)!.getAttribute('aria-label')).not.toContain('Прогресс');
  });
});

describe('FeatureChatCard: переключатель «1/N ›»', () => {
  function seedTwo() {
    seedIndex(
      [feat({ featureId: 'f1', title: 'Первая фича', ...indexProgress }),
        feat({ featureId: 'f2', title: 'Вторая фича', state: 'paused', holdReason: 'manual', bucket: 'idle' })],
      { 's-me': [
        { featureId: 'f1', kind: 'executor', taskRole: 'step', stepRef: 'Ш8', lane: 'front' },
        { featureId: 'f2', kind: 'executor', taskRole: null, stepRef: null, lane: null },
      ] },
    );
  }

  it('показывает «1/2 ›» с целевой ≥40; клик меняет ссылку и кромку на месте, без перехода и без поповера', async () => {
    seedTwo();
    const c = await renderCard();
    const cycle = findNodeByAttr(c, 'data-testid', 'feature-chat-cycle');
    expect(cycle, 'кнопки переключателя нет').not.toBeNull();
    expect(textOf(cycle!)).toBe('1/2 ›');
    expect(parseFloat(styleOf(cycle!).minHeight), 'цель переключателя ниже 40').toBe(40);
    expect(cycle!.getAttribute('aria-label')).toContain('Следующая фича: Вторая фича');
    expect(linkName(c)).toBe('Первая фича');
    const log = eventLog();
    click(cycle);
    expect(linkName(c), 'цикл не показал вторую фичу').toBe('Вторая фича');
    expect(textOf(findNodeByAttr(c, 'data-testid', 'feature-chat-cycle')!)).toBe('2/2 ›');
    expect(log.length, 'переключатель не навигирует').toBe(0);
    expect(inBody('feature-popover'), 'переключатель не открывает поповер').toBeNull();
    // Кромка перекрашена по состоянию выбранной фичы: paused → C.plan.
    const seg = findNodeByAttr(c, 'data-testid', 'feature-bar-accepted');
    expect(styleOf(seg!).background, 'кромка не перекрашена по новой фиче').toContain('var(--c-plan)');
    expect(countTestId(c, 'feature-chat-link'), 'ссылей должна быть ровно одна').toBe(1);
  });

  // Итоговый line-height так, как его применит браузер: shorthand font выводится в
  // longhands и СБРАСЫВАЕТ line-height. В fakeDom shorthand не раскрывается, поэтому
  // итог собираем сами по порядку ключей объекта style — он же порядок присвоений.
  function cssLineHeight(style: Record<string, unknown>): string | undefined {
    let lh: string | undefined;
    for (const [k, v] of Object.entries(style)) {
      if (k === 'font') lh = undefined;
      else if (k === 'lineHeight') lh = String(v);
    }
    return lh;
  }

  it('1280: lineHeight 1 доживает до рендера — font: inherit стоит ДО него и не сбрасывает строку (78,5 → 76)', async () => {
    seedTwo();
    const c = await renderCard();
    const linkStyle = reactProps(linkOf(c)!)!.style as Record<string, unknown>;
    const cycleStyle = reactProps(findNodeByAttr(c, 'data-testid', 'feature-chat-cycle')!)!.style as Record<string, unknown>;
    // font обязателен обеим кнопкам (наследование шрифта), но shorthand не должен
    // стоять после lineHeight: именно возврат порядка и покраснит тест.
    expect(Object.keys(linkStyle), 'font ссылки потерян').toContain('font');
    expect(Object.keys(cycleStyle), 'font переключателя потерян').toContain('font');
    expect(cssLineHeight(linkStyle), 'font: inherit после lineHeight сбрасывает строку ссылки в normal').toBe('1');
    expect(cssLineHeight(cycleStyle), 'font: inherit после lineHeight сбрасывает строку переключателя в normal').toBe('1');
    expect(styleOf(linkOf(c)!).lineHeight, 'ссылка без lineHeight 1').toBe('1');
    expect(styleOf(findNodeByAttr(c, 'data-testid', 'feature-chat-cycle')!).lineHeight, 'переключатель без lineHeight 1').toBe('1');
  });

  it('390: цель переключателя ≥40×40 без компенсирующего горизонтального маргина (не заходит на ссылку)', async () => {
    seedTwo();
    const c = await renderCard({ isMobile: true });
    const st = styleOf(findNodeByAttr(c, 'data-testid', 'feature-chat-cycle')!);
    expect(parseFloat(st.minWidth), 'ширина цели ниже 40').toBeGreaterThanOrEqual(40);
    expect(parseFloat(st.minHeight), 'высота цели ниже 40').toBeGreaterThanOrEqual(40);
    expect(st.margin.split(' ')[1], 'горизонтальный маргин наложит цель на соседа').toBe('0');
    expect(st.padding.split(' ')[1], 'ширину цели нечем набрать').toBe('8px');
    // Вторая цель — ссылка — тоже не уже 40 (дефект e99741fa: 27,4), пара целиком 80:
    // слот не даёт сжать ссылку, уступает только имя (обрезается многоточием).
    expect(parseFloat(styleOf(linkOf(c)!).minWidth), 'цель ссылки ниже 40').toBeGreaterThanOrEqual(40);
    const slot = styleOf(findNodeByAttr(c, 'data-testid', 'feature-chat-link-slot')!);
    expect(parseFloat(slot.minWidth), 'слот уже пары целей — ссылка сожмётся').toBeGreaterThanOrEqual(80);
  });

  it('в ключевом чате переключателя нет: имя закреплено за фичей, вторичные связи его не подменяют', async () => {
    seedIndex(
      [feat({ featureId: 'f1', title: 'Ключевая фича', keyChat: { chatId: 's-me', featureId: 'f1', title: 'Ключевая фича', source: 'start' }, ...indexProgress }),
        feat({ featureId: 'f2', title: 'Вторая фича' })],
      { 's-me': [
        { featureId: 'f1', kind: 'curator', taskRole: null, stepRef: null, lane: null },
        { featureId: 'f2', kind: 'executor', taskRole: 'step', stepRef: 'Ш1', lane: 'front' },
      ] },
    );
    const c = await renderCard();
    expect(textOf(titleOf(c)!), 'заголовок остался именем ключевой фичи').toBe('Ключевая фича');
    expect(findNodeByAttr(c, 'data-testid', 'feature-chat-cycle'), 'переключатель в ключевом чате').toBeNull();
    expect(linkOf(c), 'тихой ссылки в ключевом чате нет').toBeNull();
  });

  it('поздний индекс (перезапрос) не подменяет выбранную фичу', async () => {
    seedTwo();
    const c = await renderCard();
    click(findNodeByAttr(c, 'data-testid', 'feature-chat-cycle'));
    expect(linkName(c)).toBe('Вторая фича');
    // task_changed → перезапрос: свежий срез с тем же составом (порядок тот же).
    const fresh = { features: [feat({ featureId: 'f1', title: 'Первая фича', ...indexProgress }), feat({ featureId: 'f2', title: 'Вторая фича', state: 'paused', holdReason: 'manual', bucket: 'idle' })], chats: { 's-me': [{ featureId: 'f1', kind: 'executor', taskRole: 'step', stepRef: 'Ш8', lane: 'front' }, { featureId: 'f2', kind: 'executor', taskRole: null, stepRef: null, lane: null }] } } as FeaturesIndex;
    data.index = fresh;
    await act(async () => { indexStore.setIndex('p1', fresh); });
    expect(linkName(c), 'поздний индекс сбросил локальный выбор').toBe('Вторая фича');
    expect(countTestId(c, 'feature-chat-link'), 'второй индикатор не смонтирован').toBe(1);
  });
});

describe('FeatureChatCard: смена чата на живом компоненте', () => {
  it('после «2/2 ›» в чате s1 шапка s2 показывает ЕГО первую фичу; второй ссылки нет', async () => {
    seedIndex(
      [feat({ featureId: 'f1', title: 'Первая s1', ...indexProgress }), feat({ featureId: 'f2', title: 'Вторая s1' }),
        feat({ featureId: 'f3', title: 'Первая s2', ...indexProgress }), feat({ featureId: 'f4', title: 'Вторая s2' })],
      {
        's1': [{ featureId: 'f1', kind: 'executor', taskRole: 'step', stepRef: 'Ш8', lane: 'front' }, { featureId: 'f2', kind: 'executor', taskRole: null, stepRef: null, lane: null }],
        's2': [{ featureId: 'f3', kind: 'executor', taskRole: 'step', stepRef: 'Ш1', lane: 'front' }, { featureId: 'f4', kind: 'executor', taskRole: null, stepRef: null, lane: null }],
      },
    );
    const props = (sessionId: string) => ({ sessionId, projectId: 'p1', isMobile: false, onFocusComposer: () => { focusCount++; }, children: layout });
    const { root, container } = mount(createElement(FeatureChatCard, props('s1')));
    roots.push(root);
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    expect(linkName(container)).toBe('Первая s1');
    click(findNodeByAttr(container, 'data-testid', 'feature-chat-cycle'));
    expect(linkName(container)).toBe('Вторая s1');
    // Воркспейс переключил чат: ТОТ ЖЕ корень, sessionId → s2. Каждый кадр смены чата
    // (до эффектов) обязан показывать первую фичу s2: выбор ключован по чату и гасится
    // в рендере, а не в эффекте (постановка: «сбросить выбор до первого кадра»).
    const names: (string | null)[] = [];
    const kids = (x: unknown): unknown[] => {
      const ch = (x as { props?: { children?: unknown } } | undefined)?.props?.children;
      return Array.isArray(ch) ? ch : ch != null ? [ch] : [];
    };
    const spy = (parts: FeatureHeaderParts | null) => {
      const link = kids(parts?.metaLink?.node)[0];
      const nameSpan = kids(link)[1]; // [Diamond, span(name)]
      names.push(nameSpan != null ? String((nameSpan as { props: { children: unknown } }).props.children) : null);
      return layout(parts);
    };
    act(() => { root.render(createElement(FeatureChatCard, { ...props('s2'), children: spy })); });
    expect(names.length, 'после смены чата не было ни одного рендера').toBeGreaterThan(0);
    expect(names.every(n => n === 'Первая s2'), `кадр смены чата показал не первую фичу s2: ${JSON.stringify(names)}`).toBe(true);
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    expect(linkName(container), 'после смены чата показана не первая фича').toBe('Первая s2');
    expect(countTestId(container, 'feature-chat-link'), 'ссылей должна быть ровно одна').toBe(1);
  });
});

describe('FeatureChatCard: кромка 2 px, цвет — состояние (Д4)', () => {
  it('кромка 2 px без зазора и скругления; заполнение — цветом состояния, остаток — дорожкой', async () => {
    seedOne(feat({ ...indexProgress }));
    const c = await renderCard();
    const bar = barOf(c);
    expect(bar, 'кромки нет').not.toBeNull();
    expect(styleOf(bar!).height).toBe('2px');
    expect(styleOf(bar!).gap, 'зазор между частями').toBe('0');
    expect(styleOf(bar!).borderRadius, 'скругление кромки').toBe('0');
    expect(findNodeByAttr(c, 'data-testid', 'feature-card-edge')!.getAttribute('aria-hidden'), 'кромка не озвучивается').toBe('true');
    expect(styleOf(findNodeByAttr(c, 'data-testid', 'feature-bar-accepted')!).background).toContain('var(--c-info)');
    expect(styleOf(findNodeByAttr(c, 'data-testid', 'feature-bar-notCreated')!).background).toContain('var(--c-progress-track)');
  });

  it('смержена — полная зелёная кромка (100%), остатка нет', async () => {
    seedOne(feat({ featureId: 'f1', title: 'Смержена', bucket: 'closed', state: 'merged', chips: ['closed'], stepsAccepted: 12, stepsTotal: 12, summary: { mergedAt: '2026-10-19T12:00:00Z', durationMinutes: 913 } }));
    data.runs = [run({ state: 'merged', summary: { mergedAt: '2026-10-19T12:00:00Z', durationMinutes: 913, tasks: 14, steps: 12, loops: 1 } })];
    const c = await renderCard();
    expect(styleOf(findNodeByAttr(c, 'data-testid', 'feature-bar-accepted')!).background).toContain('var(--c-success)');
    expect(findNodeByAttr(c, 'data-testid', 'feature-bar-notCreated'), 'остатка у смерженной нет').toBeNull();
  });

  it('закрыта без мержа — фактическая доля (5 из 30), не искусственные 100%', async () => {
    seedOne(feat({ featureId: 'f1', title: 'Закрыта', bucket: 'closed', state: 'closed', chips: ['closed'], ...indexProgress }));
    const c = await renderCard();
    const acc = findNodeByAttr(c, 'data-testid', 'feature-bar-accepted') as unknown as { style: Record<string, unknown> };
    const rest = findNodeByAttr(c, 'data-testid', 'feature-bar-notCreated') as unknown as { style: Record<string, unknown> };
    expect(rest, 'остаток у закрытой без мержа есть').not.toBeNull();
    // Flex-базисы частей = проценты бэка: 17 против 83.
    expect(Number(acc.style.flex), 'доля принятого не фактическая').toBe(17);
    expect(Number(rest.style.flex)).toBe(83);
  });

  it('закрыта без мержа с итогом бэка (summary + 1 из 2) — 50%, не сплошная кромка (R-Ф2, Major 1)', async () => {
    // Реальная фикстура терминальной фичи: бэк отдаёт closed ВСЕГДА с summary — без
    // stepProgress в run. Прежняя кодша отбрасывала числа индекса при summary →
    // однотонная полноширинная кромка («закрыта целиком») при 1 принятом из 2.
    seedOne(feat({
      featureId: 'f1', title: 'Закрыта с итогом', bucket: 'closed', state: 'closed', chips: ['closed'],
      stepsAccepted: 1, stepsTotal: 2, stepsReview: 0, stepsWork: 0, stepsNotCreated: 0, planState: 'cut',
      summary: { mergedAt: '2026-12-01T10:00:00Z', durationMinutes: 40 },
    }));
    data.runs = [run({ state: 'closed', closed: true, summary: { mergedAt: '2026-12-01T10:00:00Z', durationMinutes: 40, tasks: 3, steps: 2, loops: 0 } })];
    const c = await renderCard();
    const acc = findNodeByAttr(c, 'data-testid', 'feature-bar-accepted') as unknown as { style: Record<string, unknown> };
    const rest = findNodeByAttr(c, 'data-testid', 'feature-bar-notCreated') as unknown as { style: Record<string, unknown> };
    expect(rest, 'сплошной кромки нет: остаток обязан быть').not.toBeNull();
    expect(Number(acc.style.flex), 'доля закрытой без мержа не фактическая').toBe(50);
    expect(Number(rest.style.flex)).toBe(50);
    expect(styleOf(acc!).background, 'тон — closed').toContain('var(--c-text-muted)');
  });

  it('нет данных о шагах — однотонная кромка состояния, без выдуманного счёта', async () => {
    seedOne(feat());
    const c = await renderCard();
    expect(findNodeByAttr(c, 'data-testid', 'feature-bar-accepted'), 'однотонной кромки нет').not.toBeNull();
    expect(findNodeByAttr(c, 'data-testid', 'feature-bar-notCreated'), 'при отсутствии данных остатка не рисовать').toBeNull();
  });

  it('известная доля 0% — заполнение нулевой длины и полная дорожка (одна формула с e2e-спекой, R-Ф2, Major 2)', async () => {
    // Та же формула, что для любой известной доли: «длина = доля принятых». Сегмент
    // 0% остаётся в DOM с цветом состояния (flex-basis 0 — невидим), остаток — дорожка:
    // e2e-спека чата исполнителя (accepted 0) ждёт ровно этого: acc+rest=100, acc<100.
    // Однотонная кромка — только когда данных нет (тест выше), «нечем заполнять» и
    // «неизвестно» — разные состояния.
    seedOne(feat({ ...indexProgress, stepsAccepted: 0, stepsTotal: 10, stepsNotCreated: 10 }));
    const c = await renderCard();
    const acc = findNodeByAttr(c, 'data-testid', 'feature-bar-accepted') as unknown as { style: Record<string, unknown> };
    const rest = findNodeByAttr(c, 'data-testid', 'feature-bar-notCreated') as unknown as { style: Record<string, unknown> };
    expect(acc, 'нулевого заполнения нет').not.toBeNull();
    expect(String(acc.style.background), 'тон — состояние').toContain('var(--c-info)');
    expect(rest, 'остаток при 0% — полная дорожка').not.toBeNull();
    expect(Number(acc.style.flex), '0% не должна выглядеть заполненной').toBe(0);
    expect(Number(rest.style.flex)).toBe(100);
  });

  it('приход run дорисовывает долю (тот же узел кромки без перемонтирования)', async () => {
    seedOne(feat({ ...indexProgress }));
    const c = await renderCard();
    const acc = () => Number((findNodeByAttr(c, 'data-testid', 'feature-bar-accepted') as unknown as { style: Record<string, unknown> }).style.flex);
    expect(acc()).toBe(17);
    data.runs = [run({ stepProgress: sp(6, 44) })];
    await act(async () => { refetchFeatureRuns('s-me'); await new Promise((r) => setTimeout(r, 0)); });
    expect(acc(), 'числа run не победили').toBe(14);
  });
});

describe('FeatureChatCard: действие тревоги', () => {
  it('ждут В ЭТОМ чате: кнопка шапки (1280) → onFocusComposer по разу, openChatById ноль раз', async () => {
    seedOne(feat({
      ...indexProgress, state: 'waiting',
      attention: { kind: 'wait', since: null, reason: 'нужен ответ', personaId: 'p-kira', sessionId: 's-me', taskId: 't-1' },
    }));
    const c = await renderCard();
    const btn = findNodeByAttr(c, 'data-testid', 'feature-card-action');
    expect(btn, 'кнопки тревоги в шапке нет').not.toBeNull();
    expect(textOf(btn!)).toBe('Ответить здесь');
    const log = eventLog();
    click(btn);
    expect(focusCount, 'фокус поля').toBe(1);
    expect(openChatCalls.length, 'переход вместо фокуса').toBe(0);
    expect(log.length, 'лишнего действия нет').toBe(0);
  });

  it('тревога в ДРУГОМ чате: кнопка открывает чат тревоги, не фокусирует поле', async () => {
    seedOne(feat({
      ...indexProgress, state: 'waiting',
      attention: { kind: 'wait', since: null, reason: 'нужен ответ', personaId: 'p-kira', sessionId: 's-alex', taskId: 't-1' },
    }));
    const c = await renderCard();
    click(findNodeByAttr(c, 'data-testid', 'feature-card-action'));
    expect(openChatCalls).toEqual(['s-alex']);
    expect(focusCount).toBe(0);
  });
});

describe('FeatureChatCard: щит всплытия слота ссылки', () => {
  const slotOf = (c: N) => findNodeByAttr(c, 'data-testid', 'feature-chat-link-slot')!;
  const fire = (node: N, name: 'onClick' | 'onKeyDown', key?: string): boolean => {
    let stopped = false;
    (reactProps(node)![name] as (e: unknown) => void)({ key, stopPropagation: () => { stopped = true; } });
    return stopped;
  };

  for (const isMobile of [false, true]) {
    it(`${isMobile ? '360' : '1280'}: клик и Enter/Space гасятся (не доходят до тач-зоны имени/карточки персоны), Escape и Tab — нет`, async () => {
      seedOne(feat({ ...indexProgress }));
      const c = await renderCard({ isMobile });
      const slot = slotOf(c);
      expect(fire(slot, 'onClick'), 'клик всплывает к переключателю чатов').toBe(true);
      expect(fire(slot, 'onKeyDown', 'Enter'), 'Enter всплывает к блоку заголовка').toBe(true);
      expect(fire(slot, 'onKeyDown', ' '), 'Space всплывает к блоку заголовка').toBe(true);
      expect(fire(slot, 'onKeyDown', 'Escape'), 'Escape погашен — Modal на document').toBe(false);
      expect(fire(slot, 'onKeyDown', 'Tab'), 'Tab погашен — обход фокуса').toBe(false);
    });
  }
});

describe('FeatureChatCard: мобила 360', () => {
  it('зона цели ссылки 40 целиком внутри тулбара: в потоке 16, вниз не дальше запаса до низа тулбара', async () => {
    seedOne(feat({ ...indexProgress }));
    const c = await renderCard({ isMobile: true });
    const st = styleOf(linkOf(c)!);
    const slotH = parseFloat(styleOf(findNodeByAttr(c, 'data-testid', 'feature-chat-link-slot')!).height);
    const padTop = parseFloat(st.padding.split(' ')[0]);
    const padBottom = parseFloat(st.padding.split(' ')[2]);
    // Слот держит 16, зона = padding + строка; margin отрицательный и равен padding — раскладка не растёт.
    expect(slotH).toBe(16);
    expect(padTop + slotH + padBottom, 'зона ниже 40').toBeGreaterThanOrEqual(40);
    expect(st.margin, 'margin не компенсирует padding — тулбар раздует').toBe(`-${padTop}px 0 -${padBottom}px`);
    // Высота тулбара 56, блок заголовка ≈ 38 по центру: под строкой до низа тулбара (56 − 38) / 2 = 9 px.
    expect(padBottom, 'зона уходит ниже тулбара — под кромку и ленту').toBeLessThanOrEqual(9);
  });

  it('кнопки тревоги в шапке нет; ссылка — цель 40', async () => {
    seedOne(feat({
      ...indexProgress, state: 'waiting',
      attention: { kind: 'wait', since: null, reason: 'про отступы', personaId: 'p-kira', sessionId: 's-alex', taskId: 't-1' },
    }));
    const c = await renderCard({ isMobile: true });
    expect(findNodeByAttr(c, 'data-testid', 'feature-card-action'), 'кнопка тревоги на 360').toBeNull();
    expect(parseFloat(styleOf(linkOf(c)!).minHeight), 'цель ссылки ниже 40').toBe(40);
  });
});
