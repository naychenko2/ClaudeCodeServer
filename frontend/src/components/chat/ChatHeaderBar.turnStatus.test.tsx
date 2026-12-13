// Ш5: индикатор хода в шапке обычного чата + мобильные элементы шапки.
// Строка «● идёт · N с · M действий» — единственный признак нефинальной ленты в шапке:
// только в обычном чате и только при активном ходе (майская спецификация — результат
// карточки 2f814f26; основа docs/mockups/chat-feature-fit-v1-proposal.md §3 А/§5).
// Гонки (к2): идентичность хода — последний user_message; поздний финал прежнего хода
// не скрывает статус нового и не заводит второй интервал; финал в ленте и unmount
// снимают строку и гасят интервал. Мобильные элементы (к3): id проекта есть на 1280 и
// нет на 360; «Глобальный» — только у персоны вне проекта. Чат фичи (к4): строки хода
// нет вовсе, подзаголовок один — строка фичи.
//
// Окружение — node + fakeDom (тот же harness, что RingPillBadge.test.ts): интервалы
// меряются spy'ом setInterval/clearInterval (счёт активных, а не время), часы —
// vi.useFakeTimers (Date.now идёт с ними).
// Мутации (проверяются в копии дерева scripts/mutation-copy.sh, в рабочем дереве не остаются):
//  • «не убирать после завершения» — убрать ветку `if (ended)` → тест к1 красный;
//  • «не очищать» — убрать clearInterval в финале и в unmount-cleanup → тест к2 красный;
//  • «без проверки текущего хода» — убрать `st.key !== key` → тест к2 красный;
//  • «вернуть скрытие id на мобиле» — вернуть `&& !isCompact` к слоту проекта → к3 красный.

import { act, createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Сети в тесте нет: api — глубокая заглушка (все опросы отдают null), как в тестах ChatPanel
vi.mock('../../lib/api', () => {
  const deep = (): any => {
    const fn: any = () => Promise.resolve(null);
    return new Proxy(fn, {
      get: (_t, prop) => {
        if (prop === 'then' || prop === Symbol.toPrimitive || prop === Symbol.iterator) return undefined;
        if (prop === 'catch' || prop === 'finally') return () => Promise.resolve(null);
        return deep();
      },
      apply: () => Promise.resolve(null),
    });
  };
  const ns = (): any => new Proxy({}, {
    get: (_t, _prop) => {
      const impl = deep();
      return (..._a: unknown[]) => impl(..._a);
    },
  });
  const api: any = new Proxy({}, {
    get: (_t, group) => {
      if (group === 'then' || group === Symbol.toPrimitive) return undefined;
      return ns();
    },
  });
  return { api, setGitSessionContext: () => {} };
});
// Стор аккаунта провайдера — не предмет теста, а его useSyncExternalStore не отдаёт
// server snapshot (нужен для рендера). Мок — пустой ответ (тот же, что ChatHeaderBar.test.ts)
vi.mock('../../lib/accountUsage', () => ({
  useAccountUsage: () => null,
  accountSnapshotsFor: () => [],
}));
// Живые подписки (локальная модель и пр.) в node не поднимаем: хуки только подписываются
vi.mock('../../lib/signalr', () => {
  const sub = () => () => {};
  const act2 = () => Promise.resolve();
  return {
    __esModule: true,
    onMessage: sub, onReconnected: sub, onFilesChanged: sub, onPreviewMessage: sub,
    onLocalModelMessage: sub, onGitStatusChanged: sub, onAgentHubMessage: sub,
    joinProject: act2, leaveProject: act2, joinSession: act2, leaveSession: act2,
    joinUser: act2, leaveUser: act2, sendMessage: act2, respondPermission: act2,
    interruptSession: act2, compactSession: act2, answerQuestion: act2, respondPlan: act2,
    respondTeamPlan: act2, respondTeamEscalation: act2, setMode: act2, resetConnection: act2,
    joinPreviewLog: act2, leavePreviewLog: act2,
  };
});
// Офлайн-слой (readStoredUserId для owner-гейта, request для живых хуков) — без хранилища
vi.mock('../../lib/offline', () => ({
  __esModule: true,
  request: () => Promise.resolve(null),
  readStoredToken: () => 'tok',
  cachedToken: () => 'tok',
  invalidateTokenCache: () => {},
  onPassiveEvict: () => () => {},
  parseFileContentCacheKey: () => null,
  readStoredUserId: () => 'u1',
}));

// Хуки данных шторки — подменные: живой опрос в тесте вернул бы пустой список,
// а предмет здесь — строка подробностей, не загрузка списка чатов
vi.mock('../../features/home/useHomeSummary', () => ({ useHomeSummary: () => ({ data: null, failed: false }) }));
vi.mock('../../features/projects/useAllProjects', () => ({ useAllProjects: () => [], onProjectIconBackfilled: () => () => {} }));
// Стор активности чатов — подменный: триггер только подписывается на него, а живой
// стор поднял бы фоновый поллинг (интервал) в тестовой среде
vi.mock('../../lib/projectActivity', () => ({
  STATUS_COLOR: {}, STATUS_PULSE: {}, foldChatActivity: () => undefined, useChatActivity: () => new Map(), useRootChatActivity: () => new Map(),
}));

import { installFakeDom, findNodeByAttr, mount, reactProps, textNodes, uninstallFakeDom } from './__tests__/fakeDom';
import { ChatHeaderBar, type CostStats, type FalCostStats } from './ChatHeaderBar';
import { CHAT_SWITCHER_MIN_W } from '../../features/home/ChatSwitcherSheet';
import { SP, TB } from '../../lib/design';
import type { GlifGenStats } from './glifStats';
import type { ChatItem, Persona, Project, Session } from '../../types';

const session = {
  id: 's-turn', mode: 'default', status: 'active', messageCount: 0,
  createdAt: '2026-11-01T00:00:00Z', updatedAt: '2026-11-01T00:00:00Z',
} as Session;
const project = { id: 'p-turn', name: 'Проект-Тест' } as Project;
// Персона вне проекта (глобальная) — маркер «Глобальный» положен именно ей
const globalPersona = { id: 'per-global', name: 'Глобальная', scope: 'global' } as Persona;
// Персона проекта — «Глобальный» ей не положен ни при какой ширине
const projectPersona = { id: 'per-proj', name: 'Проектная', scope: 'project', projectId: 'p-turn' } as Persona;

const cost: CostStats = { cost: 0, input: 0, output: 0, cacheRead: 0, cacheCreate: 0, turns: 0, results: 0 };
const falCost: FalCostStats = { total: 0, count: 0, byModel: new Map() };
const glifCost: GlifGenStats = { count: 0, credits: 0, hasCredits: false, byType: new Map() };

const base = {
  session,
  hasMessages: false,
  online: true,
  cost, falCost, glifCost,
  rateWindows: [],
  ctxEstimate: { window: 200000, fresh: false, level: 'normal' as const },
  isWaiting: false,
  isCompacting: false,
  canCompact: false,
  onCompact: () => {},
};

// Элементы ленты — минимальные, какие нужны счёту хода
const userMsg = { kind: 'user_message', text: 'вопрос' } as ChatItem;
const toolUse = (id: string): ChatItem => ({ kind: 'tool_use', id, name: 'Bash', input: {} });
const subagentTool = (id: string): ChatItem => ({ kind: 'tool_use', id, name: 'Read', input: {}, parentToolUseId: 't-old' });
const resultItem = { kind: 'result', subtype: 'success', durationMs: 1000, numTurns: 1 } as ChatItem;

// Части фичи — маркеры (их рисует FeatureChatCard; тут важно ЧТО и ГДЕ, как в ChatHeaderBar.test.ts)
const featureParts = {
  titleFeature: null,
  metaLink: { node: createElement('span', { 'data-testid': 'feature-sub' }, 'ссылка фича'), title: 'Моя фича', hasCycle: false },
  edge: createElement('i', { 'data-testid': 'feature-edge' }),
  alarm: createElement('b', {}, 'Ответить'),
};

const TURN = 'chat-turn-status';

let setSpy: ReturnType<typeof vi.spyOn>;
let clearSpy: ReturnType<typeof vi.spyOn>;
let consoleErrors: string[] = [];
let realError: (...a: unknown[]) => void;

beforeEach(() => {
  vi.useFakeTimers();
  installFakeDom();
  // Ширина окна — та, что декларируют имена тестов: 1280 (десктоп) или 360 (мобильная
  // раскладка задаётся пропом isMobile, как это делает ChatPanel). Ставим после
  // installFakeDom: он создаёт объект window
  (globalThis as { window?: { innerWidth?: number } }).window!.innerWidth = 1280;
  // Интервалы меряются счётом: «ровно один на текущий ход» и «после финала/unmount — 0»
  setSpy = vi.spyOn(globalThis, 'setInterval');
  clearSpy = vi.spyOn(globalThis, 'clearInterval');
  // act() предупреждает о state вне act — собственные предупреждения наших interval-
  // колбэков глушим; настоящие ошибки stderr остаются и проверяются последним тестом.
  // React 19 убрал префикс «Warning: » (текст «An update to X inside a test was not
  // wrapped in act(...)») — глушим по подстроке обоих форматов, иначе любой act-шум,
  // прилетающий в afterEach под нагрузкой, краснит «случайный» тест (флак к5.2/к7.1/к7.3).
  realError = console.error;
  consoleErrors = [];
  console.error = (...a: unknown[]) => {
    const msg = String(a[0] ?? '');
    if (!msg.includes('was not wrapped in act')) consoleErrors.push(msg);
  };
});

afterEach(() => {
  // ни один тест не должен ронять React-ошибки (act-предупреждения о наших тиках глушим выше)
  expect(consoleErrors.join('\n')).toBe('');
  console.error = realError;
  vi.useRealTimers();
  vi.restoreAllMocks();
  uninstallFakeDom();
});

function mountHeader(over: Record<string, unknown>) {
  const { root, container } = mount(createElement(ChatHeaderBar, { ...base, ...over } as never));
  return { root, container };
}

// Все узлы с data-testid (findNodeByAttr даёт только первый)
function findAll(container: any, testid: string): any[] {
  const out: any[] = [];
  const walk = (x: any): void => {
    if (x.nodeType === 1 && x.getAttribute('data-testid') === testid) out.push(x);
    for (const c of x.childNodes) walk(c);
  };
  walk(container);
  return out;
}

// Сужение типа узла (возврат R-Ф1 Major 2): findNodeByAttr отдаёт null, а
// expect().toBeTruthy() типа не сужает — дальнейшие reactProps(node)/node.style
// требуют несnull-узел. Хелпер бросает с тем же текстом, что был в expect
type FoundNode = NonNullable<ReturnType<typeof findNodeByAttr>>;
function mustNode(n: FoundNode | null, why: string): FoundNode {
  if (!n) throw new Error(why);
  return n;
}
// Обработчик нажатия на узле (тот же путь, что openSheet в «Шторке»): reactProps
// отдаёт Record|null, сам обработчик — unknown — сужается один раз в вызове
function clickOn(n: FoundNode, e: unknown = {}): void {
  const p = reactProps(n) as Record<string, unknown> | null;
  expect(p?.onClick, 'обработчик нажатия на месте').toBeTypeOf('function');
  act(() => { (p!.onClick as (ev: unknown) => void)(e); });
}

const header = (over: Record<string, unknown>) => {
  const m = mountHeader(over);
  return { ...m, turn: () => findAll(m.container, TURN), projectId: () => findAll(m.container, 'chat-project-id') };
};

describe('Ш5: индикатор хода в шапке обычного чата', () => {
  it('к1 · ход идёт: ровно одна строка статуса с точкой, секундами и действиями; role/aria на месте', () => {
    const h = header({
      isWaiting: true,
      // текущий ход — после второго user_message: три верхнеуровневых tool_use
      // (сабагентский с parentToolUseId действием чата не считается)
      items: [userMsg, toolUse('t-old'), resultItem, userMsg, toolUse('t1'), toolUse('t2'), subagentTool('t-s'), toolUse('t3')],
    });
    const nodes = h.turn();
    expect(nodes.length, 'ровно один индикатор').toBe(1);
    expect(nodes[0].getAttribute('role')).toBe('status');
    expect(nodes[0].getAttribute('aria-live')).toBe('polite');
    expect(nodes[0].getAttribute('aria-atomic')).toBe('true');
    const text = textNodes(nodes[0]).join('');
    expect(text).toContain('идёт');
    expect(text).toContain('0 с');
    expect(text).toContain('3 действия');
    expect(setSpy).toHaveBeenCalledTimes(1);
    // тик ровно раз в секунду
    act(() => { vi.advanceTimersByTime(1000); });
    expect(textNodes(h.turn()[0]).join('')).toContain('1 с');
    act(() => { h.root.unmount(); });
  });

  it('к1 · после финала (result в ленте): строки нет, интервал снят; без этой ветки тест красный', () => {
    const h = header({ isWaiting: true, items: [userMsg, toolUse('t1')] });
    expect(h.turn().length).toBe(1);
    // финал хода: reducer делает result + isWaiting=false одним переходом
    act(() => {
      h.root.render(createElement(ChatHeaderBar, {
        ...base, isWaiting: false, items: [userMsg, toolUse('t1'), resultItem],
      } as never));
    });
    expect(h.turn().length, 'после финала строки нет').toBe(0);
    expect(clearSpy).toHaveBeenCalledTimes(1);
    expect(findNodeByAttr(h.container, 'data-testid', TURN)).toBeNull();
    act(() => { h.root.unmount(); });
  });

  it('к2 · два хода: у активного второго ровно один интервал; устаревший финал первого его не скрывает и не создаёт интервала', () => {
    const h = header({ isWaiting: true, items: [userMsg] });
    expect(h.turn().length).toBe(1);
    expect(setSpy).toHaveBeenCalledTimes(1);
    // второй ход начинается до финала первого: новое сообщение при активном isWaiting
    act(() => {
      vi.advanceTimersByTime(10_000);
      h.root.render(createElement(ChatHeaderBar, { ...base, isWaiting: true, items: [userMsg, userMsg] } as never));
    });
    // новый ход = новый интервал (прежний снят): ровно один, отсчёт заново
    expect(clearSpy).toHaveBeenCalledTimes(1);
    expect(setSpy).toHaveBeenCalledTimes(2);
    expect(h.turn().length).toBe(1);
    act(() => { vi.advanceTimersByTime(5_000); });
    expect(textNodes(h.turn()[0]).join('')).toContain('5 с');
    // устаревший финал первого: isWaiting=false без терминального маркера в ленте
    // (reconcile, сброс после переподключения) — статус второго хода остаётся,
    // нового интервала нет
    act(() => {
      h.root.render(createElement(ChatHeaderBar, { ...base, isWaiting: false, items: [userMsg, userMsg] } as never));
    });
    expect(h.turn().length, 'устаревший финал не скрывает статус второго хода').toBe(1);
    expect(clearSpy).toHaveBeenCalledTimes(1);
    expect(setSpy).toHaveBeenCalledTimes(2);
    // финал второго: терминальный маркер в ленте — строка снимается, интервал чистится
    act(() => {
      h.root.render(createElement(ChatHeaderBar, {
        ...base, isWaiting: false, items: [userMsg, userMsg, resultItem],
      } as never));
    });
    expect(h.turn().length).toBe(0);
    expect(clearSpy).toHaveBeenCalledTimes(2);
    // unmount после полного цикла: активных интервалов нет (мутация «не очищать»
    // без unmount-cleanup краснеет здесь)
    act(() => { h.root.unmount(); });
    expect(clearSpy).toHaveBeenCalledTimes(2);
  });

  it('unmount при активном ходе снимает интервал (он не переживает шапку)', () => {
    const h = header({ isWaiting: true, items: [userMsg] });
    expect(setSpy).toHaveBeenCalledTimes(1);
    act(() => { h.root.unmount(); });
    expect(clearSpy).toHaveBeenCalledTimes(1);
  });

  it('после финала тик не оживляет строку: интервал не переживает финал', () => {
    const h = header({ isWaiting: true, items: [userMsg, toolUse('t1')] });
    act(() => {
      h.root.render(createElement(ChatHeaderBar, { ...base, isWaiting: false, items: [userMsg, toolUse('t1'), resultItem] } as never));
    });
    const clearedBefore = clearSpy.mock.calls.length;
    act(() => { vi.advanceTimersByTime(3_000); });
    expect(clearSpy.mock.calls.length, 'после финала новых снятий не появилось').toBe(clearedBefore);
    expect(h.turn().length).toBe(0);
    act(() => { h.root.unmount(); });
  });
});

describe('Ш5: чат фичи — строки хода нет, подзаголовок один', () => {
  it('к4 · при идущем ходе [chat-turn-status] = 0 и строка фичи ровно одна', () => {
    const h = header({ isWaiting: true, items: [userMsg, toolUse('t1')], feature: featureParts });
    expect(h.turn().length, 'в чате фичи строки хода нет').toBe(0);
    expect(findAll(h.container, 'feature-sub').length, 'строка фичи одна').toBe(1);
    act(() => { h.root.unmount(); });
  });
});

// V5+ (Д5): мета-строка — проект, теги, служебные метки; имени, роли и зоны персоны
// в строке нет ни на одной ширине: имя читается в доступном имени аватара, роль и
// зона — в карточке по нажатию. Проект — в обеих ширинах (раньше на мобиле его не
// было вовсе — прежнее правило снято решением Д5).
describe('V5+: мета — проект в обеих ширинах, персоны в строке нет', () => {
  it('к3 · 1280, чат проекта: id проекта в мета-строке ровно один', () => {
    const h = header({ project });
    expect(h.projectId().length).toBe(1);
    expect(textNodes(h.container).join('')).toContain('Проект-Тест');
    act(() => { h.root.unmount(); });
  });

  it('к3 · 360 (isMobile): id проекта в мета-строке (Д5: мета — проект, теги…)', () => {
    (globalThis as { window?: { innerWidth?: number } }).window!.innerWidth = 360;
    const h = header({ project, isMobile: true });
    expect(h.projectId().length, 'на 360 проект остаётся в мета-строке').toBe(1);
    act(() => { h.root.unmount(); });
  });

  it('чата без проекта: id проекта нет ни на какой ширине', () => {
    const a = header({});
    expect(a.projectId().length).toBe(0);
    act(() => { a.root.unmount(); });
    const b = header({ isMobile: true });
    expect(b.projectId().length).toBe(0);
    act(() => { b.root.unmount(); });
  });

  it('к3 · имени, роли и зоны персоны в шапке нет ни на какой ширине; имя — в доступном имени аватара', () => {
    for (const over of [{}, { isMobile: true }] as Record<string, unknown>[]) {
      const inProjectChat = header({ project, persona: globalPersona, ...over });
      const text = textNodes(inProjectChat.container).join('');
      expect(text, 'зона «Глобальный» из строки убрана').not.toContain('Глобальный');
      expect(text, 'имя персоны строку не занимает').not.toContain('Глобальная');
      // имя и вход в карточку — на аватаре
      const avatar = findNodeByAttr(inProjectChat.container, 'aria-label', 'Карточка персоны: Глобальная');
      expect(avatar, 'доступное имя аватара несёт имя персоны').toBeTruthy();
      act(() => { inProjectChat.root.unmount(); });

      const ownProject = header({ project, persona: projectPersona, ...over });
      expect(textNodes(ownProject.container).join('')).not.toContain('Глобальный');
      expect(textNodes(ownProject.container).join('')).not.toContain('Проектная');
      act(() => { ownProject.root.unmount(); });
    }
  });

  it('360: с глобальной персоной проект остаётся (мета-строка — данные чата, не persona)', () => {
    (globalThis as { window?: { innerWidth?: number } }).window!.innerWidth = 360;
    const h = header({ project, persona: globalPersona, isMobile: true });
    expect(h.projectId().length).toBe(1);
    expect(textNodes(h.container).join('')).not.toContain('Глобальный');
    act(() => { h.root.unmount(); });
  });

  it('к1 · клик по аватару открывает карточку персоны (тот же переход, что был у блока)', () => {
    const events: { detail?: { url?: string } }[] = [];
    (globalThis as { window?: { addEventListener: Function } }).window!.addEventListener('cc-open-url', (e: { detail: { url: string } }) => { events.push(e); });
    const h = header({ project, persona: projectPersona });
    const btn = mustNode(findNodeByAttr(h.container, 'aria-label', 'Карточка персоны: Проектная'), 'аватар — кнопка с доступным именем');
    clickOn(btn, { stopPropagation: () => {} });
    expect(events.length, 'открылась карточка персоны проекта').toBe(1);
    expect(events[0].detail?.url).toContain('/project/p-turn/persona/per-proj');
    act(() => { h.root.unmount(); });
  });

  it('к1 · групповой стек: клик открывает поповер состава; тач-цель не меньше 40×40', () => {
    const p1 = { id: 'per-k', name: 'Кира', scope: 'project', projectId: 'p-turn' } as Persona;
    const p2 = { id: 'per-e', name: 'Егор', scope: 'project', projectId: 'p-turn' } as Persona;
    const h = header({ project, participants: [p1, p2] });
    const btn = mustNode(findNodeByAttr(h.container, 'aria-label', 'Участники чата: Кира, Егор'), 'стек — кнопка с перечислением участников');
    expect(btn.style.minHeight, 'тач-цель стека ≥40 px').toBe('40px');
    clickOn(btn, { stopPropagation: () => {} });
    expect(textNodes(h.container).join(''), 'поповер состава открылся').toContain('Участники ·');
    act(() => { h.root.unmount(); });
  });

  it('высота шапки группы (дефект 43063f0a): обёртка стека вносит в ряд только видимую высоту, цель остаётся 40', () => {
    (globalThis as { window?: { innerWidth?: number } }).window!.innerWidth = 390;
    const p1 = { id: 'per-k', name: 'Кира', scope: 'project', projectId: 'p-turn' } as Persona;
    const p2 = { id: 'per-e', name: 'Егор', scope: 'project', projectId: 'p-turn' } as Persona;
    const h = header({ project, participants: [p1, p2], isMobile: true });
    const btn = mustNode(findNodeByAttr(h.container, 'aria-label', 'Участники чата: Кира, Егор'), 'стек — кнопка');
    // Кнопка 40 px — тач-цель не уменьшена
    expect(btn.style.minHeight).toBe('40px');
    // Видимый стек = аватар 24 + рамка 2×2 = 28 → обёртка гасит 12 px (по 6 сверху и снизу)
    const wrap = mustNode(btn.parentNode as typeof btn | null, 'обёртка стека');
    expect(wrap.style.marginTop, 'верх: 40 − 28 пополам').toBe('-6px');
    expect(wrap.style.marginBottom, 'низ: 40 − 28 пополам').toBe('-6px');
    act(() => { h.root.unmount(); });
  });

  it('аватар персоны на мобиле: тач-цель 40×40 достроена паддингом, визуальный аватар 28 (возврат R-Ф1)', () => {
    (globalThis as { window?: { innerWidth?: number } }).window!.innerWidth = 360;
    const h = header({ project, persona: projectPersona, isMobile: true });
    const btn = mustNode(findNodeByAttr(h.container, 'aria-label', 'Карточка персоны: Проектная'), 'аватар — кнопка и на мобиле');
    // Цель 40×40 — minHeight + паддинг кнопки; отрицательный маргин возвращает
    // горизонтальный паддинг соседним зазорам: в ширину ряда слот берёт только
    // видимую ширину аватара — тот же бюджет, что считает k6.6
    expect(btn.style.minHeight, 'тач-цель 40 px').toBe('40px');
    expect(btn.style.padding, 'цель достроена паддингом').toBe('6px');
    expect(btn.style.margin, 'паддинг возвращён соседним зазорам').toBe('-6px');
    expect(btn.children[0].style.width, 'визуальный аватар 28').toBe('28px');
    act(() => { h.root.unmount(); });
  });
});

// Дефект e20cf9d5 (возврат Веры 92bb6ec7, замер 390): тач-цель «Карточка персоны» (x 40…80)
// перекрывала цель «Назад к списку» (x 6…46) на 6 px. Причина структурная: цель «Назад»
// заканчивается ровно на левом краю зоны имени, а тач-цель аватара выступает за этот край на
// IDENTITY_TARGET_PAD (отрицательный маргин, возврат R-Ф1) — пересечение равно ровно этому
// выступу при любом маргине «Назад». Исправление: ряд titleEl несёт NAME_ZONE_GAP между
// «Назад» и зоной имени — цели стоят граница к границе, пересечение 0 px; ряд растёт ровно
// на зазор, META_* и страж k6.6 не тронуты (мета-строка ограничена шириной самой зоны имени).
// Пиксели здесь не меряются (layout в jsdom нет) — проверяются прямые следы: зазор ряда между
// именно этими двумя целями и его включение в минимум ширины; сами цели 40×40 держат
// тест аватара выше и к5.x. Живой замер 390 — Вера (харнесс cf5176670, crossings=0).
// Мутации (доказаны в копии дерева, в рабочем не остаются):
//  • «вернуть ряд без зазора» (gap → 0) → тест красный: цели снова пересекаются на 6 px;
//  • «узить зазор вдвое» (NAME_ZONE_GAP → 3) → красный: половина выступа остаётся.
describe('Мобильная шапка: «Назад» и зона имени — раздельные тач-зоны (дефект e20cf9d5)', () => {
  it('ряд «Назад» ↔ зона имени: зазор = выступ аватара, минимум ширины включает его', () => {
    (globalThis as { window?: { innerWidth?: number } }).window!.innerWidth = 360;
    const h = header({ project, persona: projectPersona, isMobile: true, onBack: () => {} });
    const back = mustNode(findNodeByAttr(h.container, 'aria-label', 'Назад к списку'), 'кнопка «Назад» в мобильной шапке на месте');
    // Цель «Назад» — 40×40, её не меняем (тот же порог, что у аватара выше)
    expect(back.style.width, 'тач-цель «Назад» 40 px').toBe('40px');
    expect(back.style.height, 'тач-цель «Назад» 40 px').toBe('40px');
    const row = mustNode(back.parentElement, 'ряд «Назад» ↔ зона имени — общий родитель');
    // Зазор стоит ровно между двумя целями: следующий после «Назад» — триггер зоны имени
    expect(row.children[1].getAttribute('class') ?? '', 'ряд несёт «Назад» и зону имени').toContain('cc-chat-switch');
    // Без зазора (или с меньшим) левый выступ тач-цели аватара входит в цель «Назад»
    expect(row.style.gap, 'зазор между целями = выступ аватара (6 px) — пересечение 0').toBe('6px');
    // Минимум ряда — тач-зона имени вместе с зазором: кластер не вправе сжать его до пересечения
    expect(row.style.minWidth, 'минимум ширины ряда — зона имени с зазором').toBe(`${TB.iconHitMobile - SP.sm + 6 + CHAT_SWITCHER_MIN_W}px`);
    act(() => { h.root.unmount(); });
  });
});

// Дефект 7921835b (QA-2, замер 16-chat-turn-360.png): на 360 мета-строка ограничена
// остатком тач-зоны имени (39…76 px с персоной, 49…76 с группой — возврат R-Ф1:
// тач-цель идентичности больше не тратит ширину ряда), и несжимаемые подписи —
// имя проекта и чипы тегов — съедали его целиком: [chat-turn-status] оставался в DOM с шириной 0.
// Исправление (доработка после возврата QA-3 ae83d97f): на МОБИЛЕ (≤ MOBILE_MAX) во
// время живого хода вся мета-строка принадлежит индикатору (состав мет уступает ему
// всё и читается в title строки), а форма индикатора собирается по физической ширине
// этой строки: полная («идёт · N с · M действий», ≥160 px по той же оценке, 120.8 px
// по замеру) — только там, где строка имеет фактическую ширину (планшет, десктоп);
// на мобиле строка 39…76 px — видимая форма «идёт», секунды и действия — в title.
// Резерв «на худший случай» (160 px при
// строке 39 px) давал несжимаемый текст 120.8 px поверх Ctx и «Расхода» — это и был
// предмет возврата. Возврат e9bfbccd: ограничение бюджета ошибочно действовало и на
// планшете 601–999, где тач-зоны имени нет (имя — обычный flex:1 блок) и строка
// получает фактическую ширину шапки: мета активного чата резалась на 800 при пустом
// месте. Полоса бюджета — ровно мобил; на планшете состав прежний, слоты режет flex
// при реальной тесноте. Пиксели здесь не меряются (layout в jsdom нет) — проверяется
// форма строки, её title и состав. Живой замер 360/390/800/1280 — Вера.
// Мутации (доказаны в копии дерева, в рабочем не остаются):
//  • «вернуть прежний приоритет» (room → ∞, бюджет не действует) → к6.1 краснеет:
//    проект и теги снова стоят в строке, индикатору не остаётся места;
//  • «вернуть индикатору сжимаемый базис» (flex: '0 1 auto') → к6.2 краснеет;
//  • «вернуть планшетное ограничение» (гейт бюджета isMobile → isCompact) → к6.5
//    краснеет: на 800 мету активного чата снова режет бюджет тач-зоны;
//  • «вернуть полную форму на мобиле» (budgetW не учитывать) → к6.6 краснеет:
//    видимый текст снова шире строки и выходит поверх Ctx и «Расхода»;
//  • «вернуть резерв идентичности по тач-цели» (META_COMPACT_W_PERSONA → 49,
//    как было в V5+ до возврата) → к6.6 краснеет: несжимаемая короткая форма
//    индикатора (37 px) снова не умещается в бюджет (27) — страж Major 1.
describe('Мета-строка: бюджет тач-зоны только на мобиле — индикатор не уступает места, планшет не режется', () => {
  // Длинное имя чата живёт только в заголовке (V5+); мета — проект и теги.
  // Берём чат с именем, проектом и глобальной персоной — тот же состав, что в замере Веры
  const namedSession = { ...session, name: 'Рабочий чат перенумерации файлов проекта' } as Session;
  // Та же оценка контекста, что в замере Веры: пилюля Ctx обязана остаться в шапке
  const ctxVisible = { window: 200000, pct: 42, fresh: false, level: 'normal' as const };
  function hasCtxPill(container: any): boolean {
    let hit = false;
    const walk = (x: any): void => {
      if (hit) return;
      const a = x.attributes?.['aria-label'];
      if (typeof a === 'string' && a.includes('Контекст 42%')) { hit = true; return; }
      for (const c of x.childNodes) walk(c);
    };
    walk(container);
    return hit;
  }

  it('к6.1 · 360, идущий ход (Ч1): подзаголовок — статус «думает · 0:00», мета уступает целиком', () => {
    (globalThis as { window?: { innerWidth?: number } }).window!.innerWidth = 360;
    const taggedSession = { ...namedSession, tags: ['Поиск'] } as Session;
    const h = header({ isMobile: true, session: taggedSession, project, persona: globalPersona, ctxEstimate: ctxVisible, isWaiting: true, items: [userMsg, toolUse('t1')] });
    // Ctx не вытесняется из шапки никогда — уступает только второстепенный текст
    expect(hasCtxPill(h.container), 'пилюля Ctx остаётся в шапке').toBe(true);
    // Подзаголовок — статус: ровно один, формат «думает · м:сс» (Ч1: спиннер и часы)
    const subs = findAll(h.container, 'chat-mobile-turn');
    expect(subs.length, 'статус хода в подзаголовке').toBe(1);
    expect(textNodes(subs[0]).join(''), 'формат статуса — «думает · м:сс»').toContain('думает · 0:00');
    // Старый индикатор на мобиле больше не рисуется вовсе
    expect(h.turn().length, 'старый индикатор на мобиле отсутствует').toBe(0);
    // Мета уступает целиком — не в title, а отсутствует из DOM (спека: «вместо
    // «проект · персона» — спиннер и «думает · 0:42»»)
    expect(textNodes(h.container).join(''), 'мета не съедает место статуса').not.toContain('Проект-Тест');
    expect(findAll(h.container, 'chat-tag').length, 'тегов при ходе нет').toBe(0);
    act(() => { h.root.unmount(); });
  });

  it('к6.2 · индикатор несжимаем на десктопе: flexShrink 0, а не «0 1 auto» (на мобиле индикатора больше нет — Ч1)', () => {
    const h = header({ isWaiting: true, items: [userMsg, toolUse('t1')] });
    const el = h.turn()[0];
    expect(el.style.flexShrink, 'места в строке индикатор не уступает').toBe('0');
    expect(el.style.flex, 'сжимаемого базиса у него нет').not.toBe('0 1 auto');
    act(() => { h.root.unmount(); });
  });

  it('к6.3 · финал на 360 (Ч1): статус уходит из подзаголовка, мета возвращается', () => {
    (globalThis as { window?: { innerWidth?: number } }).window!.innerWidth = 360;
    const h = header({ isMobile: true, session: namedSession, project, persona: globalPersona, isWaiting: true, items: [userMsg, toolUse('t1')] });
    expect(findAll(h.container, 'chat-mobile-turn').length).toBe(1);
    act(() => {
      h.root.render(createElement(ChatHeaderBar, {
        ...base, session: namedSession, project, persona: globalPersona, isMobile: true,
        isWaiting: false, items: [userMsg, toolUse('t1'), resultItem],
      } as never));
    });
    expect(findAll(h.container, 'chat-mobile-turn').length, 'после финала статуса в подзаголовке нет').toBe(0);
    // без статуса его место свободно: проект снова в мета-строке
    expect(textNodes(h.container).join(''), 'без хода мета не вытесняется').toContain('Проект-Тест');
    act(() => { h.root.unmount(); });
  });

  it('к6.4 · 1280: бюджет не действует — проект и теги в строке; имя чата в шапке ровно один раз (в заголовке)', () => {
    const taggedSession = { ...namedSession, tags: ['Поиск', 'Дизайн'] } as Session;
    const h = header({ session: taggedSession, project, persona: globalPersona, isWaiting: true, items: [userMsg, toolUse('t1')] });
    const text = textNodes(h.container).join('');
    expect(text, 'проект на десктопе в мета-строке').toContain('Проект-Тест');
    expect(text, 'теги на десктопе в мета-строке').toContain('Поиск');
    expect(text, 'теги на десктопе в мета-строке').toContain('Дизайн');
    // имя чата — только в заголовке: в мета-строке оно не дублируется (Д5)
    const nameHits = text.match(/Рабочий чат перенумерации файлов проекта/g)?.length ?? 0;
    expect(nameHits, 'имя чата в шапке встречается ровно один раз').toBe(1);
    expect(h.projectId().length, 'id проекта на десктопе на месте').toBe(1);
    expect(h.turn().length).toBe(1);
    act(() => { h.root.unmount(); });
  });

  // Возврат e9bfbccd: фиксированный бюджет тач-зоны действовал на всём isCompact,
  // включая планшет 601–999, где тач-зоны имени нет и строка получает фактическую
  // ширину шапки. На 800 это резало мету активного чата при пустом месте.
  it('к6.5 · 800 (планшет, активный ход): статус в структуре строки; проект, теги и агент — в строке, не в title', () => {
    (globalThis as { window?: { innerWidth?: number } }).window!.innerWidth = 800;
    // Та же шапка, что в к6.1, но на планшете: isMobile не ставится — планшет
    // компонент выводит сам по ширине окна (isTablet), как в живой раскладке
    const taggedSession = { ...namedSession, tags: ['Поиск'] } as Session;
    const p = header({ session: taggedSession, project, persona: globalPersona, ctxEstimate: ctxVisible, isWaiting: true, items: [userMsg, toolUse('t1')] });
    // Статус виден по структуре: элемент на месте, текст читается
    expect(p.turn().length, 'индикатор хода на планшете на месте').toBe(1);
    const turnText = textNodes(p.turn()[0]).join('');
    expect(turnText).toContain('идёт');
    expect(turnText).toContain('1 действие');
    // Проект и теги — в самой строке, а не в её title: на планшете ничего не уступает места
    // (title строки появляется только когда что-то вытеснено; title заголовка с именем
    // чата — штатен на любой ширине и здесь не проверяется)
    const text = textNodes(p.container).join('');
    expect(text, 'проект на планшете в мета-строке').toContain('Проект-Тест');
    expect(text, 'тег на планшете в мета-строке').toContain('Поиск');
    expect(p.turn()[0].parentNode?.getAttribute('title'), 'мету не прячут в title строки').toBeFalsy();
    act(() => { p.root.unmount(); });

    // .md-агент — следующий после зоны слот того же ряда: он тоже остаётся в строке
    const a = header({ session: namedSession, agent: { name: 'Агент-перенумератор' }, isWaiting: true, items: [userMsg, toolUse('t1')] });
    expect(a.turn().length, 'индикатор хода с агентом на месте').toBe(1);
    expect(textNodes(a.container).join(''), 'агент на планшете в мета-строке').toContain('Агент-перенумератор');
    expect(a.turn()[0].parentNode?.getAttribute('title'), 'агента не прячут в title строки').toBeFalsy();
    act(() => { a.root.unmount(); });
  });

  // Ч1: на мобиле во время хода мета-строки нет вовсе — подзаголовок целиком отдаётся
  // статусу «думает · 0:42» (спиннер и часы). Бюджетная механика старого индикатора
  // (форма по ширине строки, детали в title) осталась только планшету и десктопу:
  // там строка имеет фактическую ширину, и полная форма («идёт · N с · M действий»)
  // живёт в ней самой, без уступаний.
  it('к6.6 · 360 (Ч1): во время хода в шапке один статус-подзаголовок, старого индикатора и меты нет', () => {
    (globalThis as { window?: { innerWidth?: number } }).window!.innerWidth = 360;
    const h = header({ isMobile: true, session: namedSession, project, persona: globalPersona, ctxEstimate: ctxVisible, isWaiting: true, items: [userMsg, toolUse('t1')] });
    // Ровно один статус-подзаголовок, без старого индикатора и без меты
    expect(findAll(h.container, 'chat-mobile-turn').length, 'статус в подзаголовке').toBe(1);
    expect(h.turn().length, 'старого индикатора на мобиле нет').toBe(0);
    const text = textNodes(h.container).join('');
    expect(text).toContain('думает · 0:00');
    expect(text, 'проекта в шапке при ходе нет').not.toContain('Проект-Тест');
    act(() => { h.root.unmount(); });
  });
});

// Дефект замера Веры (QA a2af8b4e, к2): на 360 несжимаемая пилюля Ctx входила в
// гипотетическую ширину правого кластера, и flexWrap тулбара (дефолт Toolbar'а) уводил
// весь кластер на вторую строку: 96+2=98 px вместо 56+2=58. Исправление — однорядность
// тулбара на компакте (явный nowrap) и контейник уступания бейджей для всех компактных
// раскладок. Пиксели здесь не меряются (layout в fakeDom нет) — проверяются структурные
// признаки однорядности: их прямое следствие. Живой замер 360/390/1280 — Вера.
// Мутации (в копии дерева, в рабочем не остаются):
//  • «вернуть flexWrap тулбара на компакте» (2534→null) → к5.1/к5.2 краснеют;
//  • «вернуть контейник бейджей только на isMobile && onBack» (2270) → к5.3 краснеет;
//  • «рендерить контейник независимо от бейджей» (hasCostBadges→isCompact) → к5.4 краснеет.
describe('Мобильная шапка: одна строка при видимом Ctx (дефект 98 px на 360)', () => {
  // ctxEstimate с pct — чтобы пилюля Ctx реально рендерилась (hasContextInfo),
  // как в замере Веры (чат с ходом); без неё тест проверял бы тривиально (пилюли нет)
  const ctxWithPct = { window: 200000, pct: 42, fresh: false, level: 'normal' as const };

  // Корень тулбара — первый элементный ребёнок контейнера (без строки контекста шапка —
  // ровно тулбар, кромка внутри него; тулбар всегда первый)
  function toolbarRoot(container: any): any {
    const el = container.children[0];
    expect(el?.nodeName).toBe('DIV');
    return el;
  }
  // Есть ли в дереве пилюля Ctx: её aria-label — «…Контекст 42%… — нажмите для деталей»
  function hasCtxPill(container: any): boolean {
    let hit = false;
    const walk = (x: any): void => {
      const a = x.attributes?.['aria-label'];
      if (typeof a === 'string' && a.includes('Контекст 42%')) { hit = true; return; }
      for (const c of x.childNodes) walk(c);
    };
    walk(container);
    return hit;
  }

  it('к5.1 · чат фичи, 360, Ctx видима: тулбар без переноса (одна строка), высота 56, кромка на месте', () => {
    (globalThis as { window?: { innerWidth?: number } }).window!.innerWidth = 360;
    const h = header({ isMobile: true, feature: featureParts, ctxEstimate: ctxWithPct });
    const root = toolbarRoot(h.container);
    // Одна строка: flexWrap тулбара на компакте — явный nowrap (мутация «вернуть wrap» краснеет)
    expect(root.style.flexWrap, 'тулбар компакта не переносит ряд').toBe('nowrap');
    // 56 px логика высоты живая: minHeight мобильной шапки не тронут
    expect(root.style.minHeight).toBe('56px');
    // Ctx не скрыта и не уехала в «⋯»: пилюля в дереве
    expect(hasCtxPill(h.container), 'пилюля Ctx остаётся в шапке').toBe(true);
    // Кромка-трекер — нижние 2 px шапки (дефект 04277468): не отдельная строка после
    // тулбара, а абсолютная полоса на его нижней кромке (последний ребёнок тулбара,
    // якорь — сам тулбар). Высота мобильной шапки от кромки не растёт: 56 держит тулбар.
    const edgeWrap = findAll(h.container, 'chat-feature-edge')[0];
    expect(edgeWrap, 'обёртка кромки на месте').toBeTruthy();
    expect(edgeWrap.parentNode, 'кромка внутри тулбара, а не второй строкой').toBe(root);
    expect(edgeWrap.style.position, 'кромка абсолютная').toBe('absolute');
    expect(parseFloat(edgeWrap.style.bottom), 'кромка на нижней кромке').toBe(0);
    expect(root.style.position, 'тулбар — якорь кромки').toBe('relative');
    expect(findAll(edgeWrap, 'feature-edge').length, 'строка фичи внутри кромки').toBe(1);
    act(() => { h.root.unmount(); });
  });

  it('к5.5 · телефон: высота шапки жёстко 56 при живом ходе (дефект 43063f0a), планшет — по-прежнему minHeight', () => {
    (globalThis as { window?: { innerWidth?: number } }).window!.innerWidth = 390;
    const live = header({ isMobile: true, isWaiting: true, items: [userMsg, toolUse('t1')] });
    const root = toolbarRoot(live.container);
    expect(root.style.height, 'при ходе высота 56, а не 57').toBe('56px');
    expect(root.style.minHeight, 'minHeight Toolbar\'а не тронут').toBe('56px');
    act(() => { live.root.unmount(); });
    const idle = header({ isMobile: true });
    expect(toolbarRoot(idle.container).style.height, 'и без хода 56').toBe('56px');
    act(() => { idle.root.unmount(); });
    (globalThis as { window?: { innerWidth?: number } }).window!.innerWidth = 800;
    const tablet = header({ isMobile: false });
    expect(toolbarRoot(tablet.container).style.height, 'планшет жёсткой высоты не получает').not.toBe('56px');
    act(() => { tablet.root.unmount(); });
  });

  it('к5.2 · обычный чат, 360, Ctx видима: второй строки нет; статус хода в подзаголовке (Ч1)', () => {
    (globalThis as { window?: { innerWidth?: number } }).window!.innerWidth = 360;
    const h = header({ isMobile: true, ctxEstimate: ctxWithPct, isWaiting: true, items: [userMsg, toolUse('t1')] });
    const root = toolbarRoot(h.container);
    expect(root.style.flexWrap, 'обычный мобильный чат не получает второй ряд').toBe('nowrap');
    expect(hasCtxPill(h.container), 'пилюля Ctx остаётся в шапке').toBe(true);
    // статус хода на месте (Ч1: подзаголовок — «думает · 0:00», старого индикатора нет)
    expect(findAll(h.container, 'chat-mobile-turn').length).toBe(1);
    act(() => { h.root.unmount(); });
  });

  it('к5.3 · чат фичи без onBack: бейджи в контейнике уступания (несжимаемая пилюля не распаривает ряд)', () => {
    (globalThis as { window?: { innerWidth?: number } }).window!.innerWidth = 360;
    const h = header({ isMobile: true, feature: featureParts, ctxEstimate: ctxWithPct });
    // Путь к кластеру: тулбар → блок заголовка (flex:1) → [заголовок, подзаголовок-фича];
    // кластер — следующий ребёнок тулбара после блока
    const root = toolbarRoot(h.container);
    const titleBlock = root.children[0];
    const cluster = root.children[1];
    expect(cluster.style.marginLeft, 'это правый кластер').toBe('auto');
    const badges = cluster.children.find((c: any) => c.style?.overflow === 'hidden');
    // Мутация «вернуть гейт isMobile && onBack» — контейника нет, тест красный
    expect(badges, 'контейник уступания бейжей на всех компактах').toBeTruthy();
    // React пишет 0 без единицы ('0', не '0px') — важен сам нулевой минимум
    expect(badges.style.minWidth, 'контейнер сжимается').toBe('0');
    expect(badges.style.justifyContent).toBe('flex-end');
    // имя чата — тач-зона не ужимается правым кластером
    expect(titleBlock.style.flex, 'блок заголовка остаётся flex:1').toBe('1');
    act(() => { h.root.unmount(); });
  });

  it('к5.4 · compact «Стена» без costBadges: перед действиями нет пустого flex-элемента с зазором', () => {
    (globalThis as { window?: { innerWidth?: number } }).window!.innerWidth = 360;
    const h = header({ isMobile: true, compact: true });
    const root = toolbarRoot(h.container);
    const cluster = root.children.find((c: any) => c.style?.marginLeft === 'auto');
    expect(cluster, 'правый кластер в шапке «Стены» на месте').toBeTruthy();
    // В «Стене» бейджей нет вовсе (costBadges всегда null) — контейнер уступания не нужен:
    // пустой flex-элемент со своим gap'ом стоит перед действиями (фантомные 8px,
    // замечание дельта-ревью). Мутация «рендерить контейник независимо от бейджей» краснеет здесь
    const badges = cluster.children.find((c: any) => c.style?.overflow === 'hidden');
    expect(badges, 'пустого контейника бейджей нет').toBeFalsy();
    // Общий признак: в кластере нет пустого flex-элемента с ненулевым gap'ом
    const emptyGap = cluster.children.find((c: any) =>
      c.style?.display === 'flex' && c.children.length === 0 && parseFloat(c.style?.gap || '0') > 0);
    expect(emptyGap, 'пустого элемента с зазором нет').toBeFalsy();
    act(() => { h.root.unmount(); });
  });

  it('1280: десктопный перенос кластера остаётся; высота полной шапки — 76 px по макету V4/V5', () => {
    const h = header({ feature: featureParts, ctxEstimate: ctxWithPct });
    const root = toolbarRoot(h.container);
    expect(root.style.flexWrap, 'десктопный перенос остаётся').toBe('wrap');
    // TB.heightDesktop + SP.xl = 52 + 24 = 76 — две строки с воздухом (Д5);
    // мутация «вернуть TB.heightDesktop» краснит здесь
    expect(root.style.minHeight).toBe('76px');
    act(() => { h.root.unmount(); });
  });
});

// «Шторка» (решение Андрея, уточнение Ш5): на мобиле в шапке видимый индикатор — короткий
// («идёт»), а секунды и число действий читаются в уже существующей шторке переключателя
// чатов, открываемой тапом по заголовку. Конкурентность: тот же источник состояния
// (useTurnStatus в шапке) и те же границы хода — без второго таймера и опроса; при
// открытии идущего хода отсчёт не обнуляется, при финале в открытой шторке и при смене
// чата устаревших деталей нет; тики не озвучиваются (в шторке нет aria-live).
// Смена чата (к7.3) — на ТОМ ЖЕ экземпляре шапки: remount'а нет (ChatPanel без key по id),
// поэтому идентичность хода в хуке держится вместе с id чата.
// Открытие — прямым вызовом обработчика нажатия (reactProps), как его делает тап;
// модалка шторки — портал в document.body, поэтому поиск подробностей — от body.
describe('«Шторка»: подробности хода — в существующем переключателе чатов', () => {
  // Контроллер истории шторки читает window.history/location — их нет в базовом
  // фейк-окне; здесь достаточно заглушки: предмет тестов — строка подробностей,
  // проводку записи шторки меряет ChatSwitcherSheet.test.ts
  function stubHistoryLocation() {
    const w = (globalThis as { window: { history: unknown; location: unknown } }).window;
    w.history = { state: undefined, back: () => {}, pushState: () => {} };
    w.location = { href: '#/chat' };
  }
  // Тач-зона имени (PressableArea триггера): её aria-label — подпись переключателя
  function findTrigger(container: any): any {
    let hit: any = null;
    const walk = (x: any): void => {
      if (hit) return;
      const a = x.attributes?.['aria-label'];
      if (typeof a === 'string' && a.startsWith('Переключить чат')) { hit = x; return; }
      for (const c of x.childNodes) walk(c);
    };
    walk(container);
    return hit;
  }
  const openSheet = (container: any) => {
    const t = findTrigger(container);
    expect(t, 'тач-зона имени в шапке').toBeTruthy();
    const p = reactProps(t) as Record<string, unknown> | null;
    expect(p?.onClick, 'нажатие по тач-зоне — обработчик на месте').toBeTypeOf('function');
    act(() => { (p!.onClick as (e: unknown) => void)({} as never); });
  };
  // Строка подробностей живёт в портале модалки — искать от document.body
  const turnNotes = () => findAll((globalThis as { document: any }).document.body, 'chat-switcher-turn');

  it('к7.1 · 360: тап по заголовку открывает шторку — секунды и действия в её содержимом, шапка короткая', () => {
    (globalThis as { window?: { innerWidth?: number } }).window!.innerWidth = 360;
    stubHistoryLocation();
    const h = header({ isMobile: true, onBack: () => {}, isWaiting: true, items: [userMsg, toolUse('t1')] });
    // Ч1: в шапке статус-подзаголовок «думает · 0:00», старого индикатора нет.
    // M2-B3: короткий статус стал входом в подробности — у строки есть подпись
    // «Подробности статуса» (тап открывает шторку «Контекст и расход»)
    expect(findAll(h.container, 'chat-mobile-turn').length).toBe(1);
    expect(findAll(h.container, 'chat-mobile-turn')[0].getAttribute('aria-label'),
      'короткий статус — вход в подробности статуса').toContain('Подробности статуса');
    openSheet(h.container);
    const notes = turnNotes();
    expect(notes.length, 'строка подробностей в шторке ровно одна').toBe(1);
    expect(textNodes(notes[0]).join(''), 'секунды и действия — текстом в содержимом шторки').toBe('идёт · 0 с · 1 действие');
    // тики не озвучиваются каждую секунду: в строке нет live-региона
    expect(notes[0].getAttribute('aria-live'), 'шторка не live-регион').toBeNull();
    act(() => { h.root.unmount(); });
  });

  it('к7.2 · открытие идущего хода не обнуляет отсчёт; финал в открытой шторке — деталей нет, шторка открыта', () => {
    (globalThis as { window?: { innerWidth?: number } }).window!.innerWidth = 360;
    stubHistoryLocation();
    const h = header({ isMobile: true, onBack: () => {}, isWaiting: true, items: [userMsg, toolUse('t1')] });
    act(() => { vi.advanceTimersByTime(7_000); });
    openSheet(h.container);
    expect(turnNotes()[0], 'ход уже идёт — строка в открытой шторке').toBeTruthy();
    // тот же отсчёт, что у индикатора шапки: 7 с, а не 0 с
    expect(textNodes(turnNotes()[0]).join(''), 'отсчёт не обнуляется при открытии').toContain('7 с');
    // финал хода при открытой шторке: строка снимается, сама шторка остаётся открытой
    act(() => {
      h.root.render(createElement(ChatHeaderBar, {
        ...base, isMobile: true, onBack: () => {}, isWaiting: false, items: [userMsg, toolUse('t1'), resultItem],
      } as never));
    });
    expect(turnNotes().length, 'после финала подробностей в шторке нет').toBe(0);
    expect(textNodes((globalThis as { document: any }).document.body).join('')).toContain('Чаты');
    act(() => { h.root.unmount(); });
  });

  it('к7.3 · смена чата на том же экземпляре шапки: ни индикатора, ни данных чужого хода', () => {
    (globalThis as { window?: { innerWidth?: number } }).window!.innerWidth = 360;
    stubHistoryLocation();
    const h = header({ isMobile: true, onBack: () => {}, isWaiting: true, items: [userMsg, toolUse('t1')] });
    act(() => { vi.advanceTimersByTime(5_000); });
    openSheet(h.container);
    expect(textNodes(turnNotes()[0]).join(''), 'ход идёт — детали в открытой шторке').toContain('5 с');
    // Переход — тем же root'ом, без remount'а: так же, как при выборе чата в шторке.
    // ChatPanel и его шапка рендерятся без key по id сессии (WorkspacePage.tsx:3113,
    // ChatPanel.tsx:2792) — состояние старого хода переживает смену чата как есть
    const render = (over: Record<string, unknown>) => act(() => {
      h.root.render(createElement(ChatHeaderBar, { ...base, isMobile: true, onBack: () => {}, ...over } as never));
    });
    // живой → пустой: в чате без реплик нет ни индикатора, ни подробностей прежнего хода
    render({ session: { ...session, id: 's-empty' } as Session, isWaiting: false, items: [] });
    expect(h.turn().length, 'индикатор прежнего хода в пустой чат не перешёл').toBe(0);
    expect(turnNotes().length, 'и его подробности не перешли').toBe(0);
    // живой → живой с СОВПАДАЮЩИМ индексом реплики: идентичность по одному индексу здесь
    // та же (0), поэтому без привязки к чату прежний отсчёт пережил бы переход
    render({ session: { ...session, id: 's-live' } as Session, isWaiting: true, items: [userMsg, toolUse('t2')] });
    // Ч1: идентичность держит статус-подзаголовок — прежних 5 с в нём нет
    expect(findAll(h.container, 'chat-mobile-turn').length, 'живой ход нового чата показан').toBe(1);
    const sub = textNodes(findAll(h.container, 'chat-mobile-turn')[0]).join('');
    expect(sub, 'видимая форма — «думает · 0:00»').toBe('думает · 0:00');
    act(() => { vi.advanceTimersByTime(1_000); });
    expect(textNodes(findAll(h.container, 'chat-mobile-turn')[0]).join(''), 'тик идёт от нуля нового хода, а не от 5 с').toBe('думает · 0:01');
    // шторка нового чата — со своими деталями (та же открытая шторка, что была у прежнего)
    expect(textNodes(turnNotes()[0]).join('')).toBe('идёт · 1 с · 1 действие');
    act(() => { h.root.unmount(); });
    expect(turnNotes().length, 'со снятой шапкой снята и её шторка').toBe(0);
  });

  it('к7.4 · чат фичи и чат без хода: подробностей в шторке нет', () => {
    (globalThis as { window?: { innerWidth?: number } }).window!.innerWidth = 360;
    stubHistoryLocation();
    // чат фичи с идущим ходом: индикатор не монтируется — подробностей нет ни в шапке, ни в шторке
    const f = header({ isMobile: true, onBack: () => {}, isWaiting: true, items: [userMsg, toolUse('t1')], feature: featureParts });
    expect(findAll(f.container, 'chat-turn-status').length).toBe(0);
    openSheet(f.container);
    expect(turnNotes().length, 'в чате фичи строки подробностей нет').toBe(0);
    act(() => { f.root.unmount(); });
    // обычный чат без живого хода: той же строки нет
    const c = header({ isMobile: true, onBack: () => {}, isWaiting: false, items: [userMsg, resultItem] });
    openSheet(c.container);
    expect(turnNotes().length).toBe(0);
    act(() => { c.root.unmount(); });
  });

  // Дельта R-Ч6д, ловившая «флак» к5.2/к7.1/к7.3, гоняла файл в окно, когда ассерты
  // тройки были ещё в прежней формулировке (ожидание chat-turn-status на мобиле), а
  // компонент уже нёс Ч1 (на мобиле вместо него рисуется chat-mobile-turn): старая
  // пара падает на новом компоненте каждый прогон — проверено в копии дерева, 2/2.
  // Разбор показал и настоящую дыру покрытия: к7.3 проходит смену чата через ПУСТОЙ
  // (промежуточный) чат — его ветка !isWaiting гасит затравку useMobileTurn, поэтому
  // ПРЯМОЙ переход живой → живой (isWaiting=true на обоих) тест не ловил, и сброс
  // затравки по id чата (правка Ч1д Major 2) жил без собственной проверки. Здесь он
  // проверен: ассерты не ослаблены — усилены.
  it('к7.5 · прямой переход живой → живой, без промежуточного пустого: отсчёт нового чата с нуля', () => {
    (globalThis as { window?: { innerWidth?: number } }).window!.innerWidth = 360;
    stubHistoryLocation();
    const h = header({ isMobile: true, onBack: () => {}, isWaiting: true, items: [userMsg, toolUse('t1')] });
    act(() => { vi.advanceTimersByTime(5_000); });
    openSheet(h.container);
    expect(textNodes(turnNotes()[0]).join(''), 'ход идёт — детали прежнего чата в открытой шторке').toContain('5 с');
    // Прямой переход — тем же root'ом, без remount'а и без промежуточного чата
    const render = (over: Record<string, unknown>) => act(() => {
      h.root.render(createElement(ChatHeaderBar, { ...base, isMobile: true, onBack: () => {}, ...over } as never));
    });
    render({ session: { ...session, id: 's-live' } as Session, isWaiting: true, items: [userMsg, toolUse('t2')] });
    // Затравка прошлого хода не переезжает: подзаголовок нового чата — со своего нуля
    expect(findAll(h.container, 'chat-mobile-turn').length, 'живой ход нового чата показан').toBe(1);
    expect(textNodes(findAll(h.container, 'chat-mobile-turn')[0]).join(''), 'видимая форма — «думает · 0:00»').toBe('думает · 0:00');
    act(() => { vi.advanceTimersByTime(1_000); });
    expect(textNodes(findAll(h.container, 'chat-mobile-turn')[0]).join(''), 'тик нового хода от нуля, а не от 5 с').toBe('думает · 0:01');
    // Индикатор шторки тикает от нуля нового хода: тик уже прошёл — 1 с; при переезде
    // затравки прежнего чата было бы 6 с (5 до перехода + 1 тик)
    expect(textNodes(turnNotes()[0]).join(''), 'детали шторки — нового хода с нуля').toBe('идёт · 1 с · 1 действие');
    act(() => { h.root.unmount(); });
    expect(turnNotes().length, 'со снятой шапкой снята и её шторка').toBe(0);
  });
});
