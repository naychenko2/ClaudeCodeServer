// Ч1: мобильная шапка чата (screens-chat.md `chat`/`pocket`/`menu`/`usage`/`delchat`/`running`).
// Проверяются: гонка ходов (события SignalR сверяются с id сессии — к1), второй вход
// (тап по названию открывает карман ChatPocket, а не ChatSwitcherSheet; «назад» зовёт
// стек таба — к2), «Панели» с бейджем (к3), шторка «Контекст и расход» с замком
// «Сжать контекст» (к4), «Удалить чат» — двойной тап «Удалить» шлёт один запрос (к5).
// Мутации: «без сверки id» → к1 краснеет; «без замка deleteBusyRef» → к5 краснеет;
// «без замка busy шторки» → к4 краснеет.
//
// Окружение — node + fakeDom (тот же harness, что ChatHeaderBar.turnStatus.test.tsx),
// часы — vi.useFakeTimers.
import { act, createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// ToolbarOverflowMenu (шторка «⋯», рендерится в к5) читает getComputedStyle предков —
// в node-окружении fakeDom его не даёт, без стаба тест падает ReferenceError. Паттерн
// как у соседних тестов (ComposerMobile, Composer.history): overflowY visible — прокрутки нет
vi.stubGlobal('getComputedStyle', () => ({ overflowY: 'visible', lineHeight: '', font: '', paddingLeft: '0px', paddingRight: '0px', getPropertyValue: () => '' }));

const h = vi.hoisted(() => ({
  deleteChat: vi.fn(() => Promise.resolve(null)),
  updateChat: vi.fn(() => Promise.resolve(null)),
}));
vi.mock('../../../lib/api', () => {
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
    get: (_t, prop) => {
      if (prop === 'then' || prop === Symbol.toPrimitive) return undefined;
      const impl = deep();
      return (..._a: unknown[]) => impl(..._a);
    },
  });
  const api: any = new Proxy({}, {
    get: (_t, group) => {
      if (group === 'then' || group === Symbol.toPrimitive) return undefined;
      if (group === 'chats') {
        // Группа chats: delete перехвачен spy'ом (к5), остальные — глубокая заглушка
        return new Proxy({}, {
          get: (_t, prop) => {
            if (prop === 'then' || prop === Symbol.toPrimitive) return undefined;
            if (prop === 'delete') return h.deleteChat;
            // update перехвачен spy'ом (к7: выбор срока из меню «Срок хранения»)
            if (prop === 'update') return h.updateChat;
            const impl = deep();
            return (..._a: unknown[]) => impl(..._a);
          },
        });
      }
      return ns();
    },
  });
  return { api, setGitSessionContext: () => {} };
});
// Стор аккаунта провайдера — не предмет теста (useSyncExternalStore без server snapshot)
vi.mock('../../../lib/accountUsage', () => ({
  useAccountUsage: () => null,
  accountSnapshotsFor: () => [],
}));
// Живые подписки: onMessage — КОЛЛЕКТОР слушателей, чтобы тест разыграл события хода (к1)
const sig = vi.hoisted(() => ({ listeners: [] as ((m: unknown) => void)[] }));
vi.mock('../../../lib/signalr', () => {
  const sub = () => () => {};
  const act2 = () => Promise.resolve();
  return {
    __esModule: true,
    onMessage: (cb: (m: unknown) => void) => {
      sig.listeners.push(cb);
      return () => { sig.listeners = sig.listeners.filter(l => l !== cb); };
    },
    onReconnected: sub, onFilesChanged: sub, onPreviewMessage: sub,
    onLocalModelMessage: sub, onGitStatusChanged: sub, onAgentHubMessage: sub,
    joinProject: act2, leaveProject: act2, joinSession: act2, leaveSession: act2,
    joinUser: act2, leaveUser: act2, sendMessage: act2, respondPermission: act2,
    interruptSession: act2, compactSession: act2, answerQuestion: act2, respondPlan: act2,
    respondTeamPlan: act2, respondTeamEscalation: act2, setMode: act2, resetConnection: act2,
    joinPreviewLog: act2, leavePreviewLog: act2,
  };
});
// Офлайн-слой (readStoredUserId для owner-гейта, request для живых хуков) — без хранилища
vi.mock('../../../lib/offline', () => ({
  __esModule: true,
  request: () => Promise.resolve(null),
  readStoredToken: () => 'tok',
  cachedToken: () => 'tok',
  invalidateTokenCache: () => {},
  onPassiveEvict: () => () => {},
  parseFileContentCacheKey: () => null,
  readStoredUserId: () => 'u1',
}));
// Хуки данных шторки/кармана — подменные (живой опрос в тесте вернул бы пусто)
vi.mock('../../../features/home/useHomeSummary', () => ({ useHomeSummary: () => ({ data: null, failed: false }) }));
vi.mock('../../../features/projects/useAllProjects', () => ({ useAllProjects: () => [], onProjectIconBackfilled: () => () => {} }));
vi.mock('../../../lib/projectActivity', () => ({
  STATUS_COLOR: {}, STATUS_PULSE: {}, foldChatActivity: () => undefined, useChatActivity: () => new Map(), useRootChatActivity: () => new Map(),
}));
import { installFakeDom, findNodeByAttr, mount, reactProps, textNodes, uninstallFakeDom } from './fakeDom';
import { ChatHeaderBar, type CostStats, type FalCostStats, type ChatPocketData } from '../ChatHeaderBar';
import type { GlifGenStats } from '../glifStats';
import type { ChatItem, Persona, Project, Session } from '../../../types';

const session = {
  id: 's-mob', mode: 'default', status: 'active', messageCount: 0,
  // Автор — текущий человек из мока offline (u1): иначе гейт «Удалить чат»
  // выкидывает действие из шторки «⋯» ещё до рендера
  createdByUserId: 'u1',
  createdAt: '2026-11-01T00:00:00Z', updatedAt: '2026-11-01T00:00:00Z',
} as Session;
const project = { id: 'p-turn', name: 'Проект-Тест' } as Project;
const globalPersona = { id: 'per-global', name: 'Глобальная', scope: 'global' } as Persona;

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

const pocketData: ChatPocketData = {
  projectName: 'Проект-Тест',
  projectId: 'p-turn',
  sessions: [session],
  features: [],
  onSelectChat: () => {},
  onNewChat: () => {},
  onAllChats: () => {},
};

const userMsg = { kind: 'user_message', text: 'вопрос' } as ChatItem;
const toolUse = (id: string): ChatItem => ({ kind: 'tool_use', id, name: 'Bash', input: {} });
const resultItem = { kind: 'result', subtype: 'success', durationMs: 1000, numTurns: 1 } as ChatItem;

// Все узлы с data-testid
function findAll(container: any, testid: string): any[] {
  const out: any[] = [];
  const walk = (x: any): void => {
    if (x.nodeType === 1 && x.getAttribute('data-testid') === testid) out.push(x);
    for (const c of x.childNodes) walk(c);
  };
  walk(container);
  return out;
}
// Поиск по document.body (шторки и карман — порталы)
function findAllBody(testid: string): any[] {
  return findAll((globalThis as any).document.body, testid);
}
function bodyText(): string {
  return textNodes((globalThis as any).document.body).join('');
}
// Узел по подстроке aria-label (пилюля строит длинную доступную подпись)
function findByAriaIncludes(root: any, part: string): any {
  let hit: any = null;
  const walk = (x: any): void => {
    if (hit) return;
    const a = x.attributes?.['aria-label'];
    if (typeof a === 'string' && a.includes(part)) { hit = x; return; }
    for (const c of x.childNodes) walk(c);
  };
  walk(root);
  return hit;
}
// Узел-кнопка по точному/подстрочному тексту (строки шторки и диалога): совпадение
// только на интерактивном узле — с живым onClick (в кнопке текстовые спаны-дети,
// и плоский поиск по тексту может попасть не в кнопку)
function findByText(root: any, part: string, exact = false): any {
  let hit: any = null;
  const walk = (x: any): void => {
    if (hit) return;
    if (x.nodeType === 1) {
      const t = textNodes(x).join('');
      const clickable = typeof reactProps(x)?.onClick === 'function';
      if (clickable && (exact ? t === part : t.includes(part))) { hit = x; return; }
    }
    for (const c of x.childNodes) walk(c);
  };
  walk(root);
  return hit;
}
// Дать обещаниям сесть (микротаски мока без реальных таймеров)
async function flush(): Promise<void> {
  for (let i = 0; i < 8; i++) await Promise.resolve();
}
let consoleErrors: string[] = [];
let realError: (...a: unknown[]) => void;

beforeEach(() => {
  vi.useFakeTimers();
  installFakeDom();
  (globalThis as { window?: { innerWidth?: number } }).window!.innerWidth = 360;
  realError = console.error;
  consoleErrors = [];
  console.error = (...a: unknown[]) => {
    const msg = String(a[0] ?? '');
    if (!msg.startsWith('Warning: An update to')) consoleErrors.push(msg);
  };
});

afterEach(() => {
  expect(consoleErrors.join('\n')).toBe('');
  console.error = realError;
  vi.useRealTimers();
  vi.restoreAllMocks();
  sig.listeners = [];
  h.deleteChat.mockReset();
  h.deleteChat.mockImplementation(() => Promise.resolve(null));
  h.updateChat.mockReset();
  h.updateChat.mockImplementation(() => Promise.resolve(null));
  uninstallFakeDom();
});

function mountHeader(over: Record<string, unknown>) {
  const { root, container } = mount(createElement(ChatHeaderBar, { ...base, ...over } as never));
  return { root, container };
}
// Нажатие на узел: reactProps отдаёт Record|null, обработчик — unknown — сужается один раз
function clickOn(n: any, e: unknown = {}): void {
  const p = reactProps(n) as Record<string, unknown> | null;
  expect(p?.onClick, `обработчик нажатия на месте: ${String((n as any)?.getAttribute?.('data-testid'))}`).toBeTypeOf('function');
  act(() => { (p!.onClick as (ev: unknown) => void)(e); });
}
// Разыграть событие хода SignalR по всем слушателям onMessage
function emit(msg: Record<string, unknown>): void {
  for (const l of [...sig.listeners]) l(msg);
}
describe('Ч1: мобильная шапка чата', () => {
  it('к1 · событие хода чужой сессии игнорируется: не поднимает секундомер и не гасит свой ход', () => {
    const { root, container } = mountHeader({ isMobile: true, project, persona: globalPersona });
    // Чужое событие ПЕРВЫМ: без сверки id оно подняло бы секундомер в этой шапке
    act(() => { emit({ type: 'status_changed', sessionId: 'other-chat', status: 'active' }); });
    expect(findAll(container, 'chat-mobile-turn').length, 'чужое событие не поднимает статус').toBe(0);
    // Своё — поднимает: подзаголовок «думает · 0:00»
    act(() => { emit({ type: 'status_changed', sessionId: 's-mob', status: 'active' }); });
    const sub = findAll(container, 'chat-mobile-turn');
    expect(sub.length, 'своё с события SignalR — статус в подзаголовке').toBe(1);
    expect(textNodes(sub[0]).join(''), 'формат статуса').toBe('думает · 0:00');
    // Чужой финал не гасит свой ход: статус на месте
    expect(findAll(container, 'chat-mobile-turn').length, 'чужой финал не гасит свой ход').toBe(1);
    // 42 секунды — формат mm:ss из макета
    act(() => { vi.advanceTimersByTime(42000); });
    const sub2 = findAll(container, 'chat-mobile-turn');
    expect(sub2.length).toBe(1);
    expect(textNodes(sub2[0]).join(''), 'секундомер идёт').toBe('думает · 0:42');
    // Своё событие финала гасит статус: мета возвращается
    act(() => { emit({ type: 'result', sessionId: 's-mob' }); });
    expect(findAll(container, 'chat-mobile-turn').length, 'финал своего хода гасит статус').toBe(0);
    expect(textNodes(container).join(''), 'мета возвращается после финала').toContain('Проект-Тест');
    act(() => { root.unmount(); });
  });
  it('к2 · 360: тап по названию открывает карман, а не ChatSwitcherSheet; «назад» зовёт стек таба', () => {
    const onBack = vi.fn();
    const onSelectChat = vi.fn();
    const { root, container } = mountHeader({
      isMobile: true, onBack, project, persona: null,
      pocket: { ...pocketData, onSelectChat },
    });
    // Тач-зона названия: минимум ширины ряда ≥ 100 — правый кластер не вправе её ужать
    const zone = findNodeByAttr(container, 'aria-label', 'Соседние чаты');
    expect(zone, 'тач-зона названия в шапке').toBeTruthy();
    const titleRow = zone!.parentElement;
    expect(titleRow, 'ряд «назад» + название — общий родитель').toBeTruthy();
    expect(Number(String(titleRow!.style.minWidth).replace('px', '')), 'ширина названия ≥ 100').toBeGreaterThanOrEqual(100);
    // «назад» — отдельная цель, зовёт стек таба владельца
    const back = findNodeByAttr(container, 'title', 'Назад к списку');
    expect(back, 'кнопка «назад» на месте').toBeTruthy();
    clickOn(back);
    expect(onBack, '«назад» зовёт стек таба').toHaveBeenCalledTimes(1);
    // Тап по названию — карман, а не шторка «Недавние»
    clickOn(zone);
    expect(findAllBody('pocket').length, 'карман ChatPocket открыт').toBe(1);
    expect(findAllBody('pocket-all-chats').length, 'строка «Все чаты» в кармане').toBe(1);
    // Переключатель чатов не открылся: секций «Недавние» в DOM нет
    expect(bodyText(), 'ChatSwitcherSheet не открывается').not.toContain('Недавние');
    // Выбор чата в кармане зовёт владельца и закрывает карман
    const row = findNodeByAttr((globalThis as any).document.body, 'data-testid', `pocket-chat-${session.id}`);
    expect(row, 'строка чата в кармане').toBeTruthy();
    clickOn(row);
    expect(onSelectChat, 'выбор чата зовёт владельца').toHaveBeenCalledTimes(1);
    expect(findAllBody('pocket').length, 'карман закрылся выбором').toBe(0);
    act(() => { root.unmount(); });
  });
  it('к3 · «Панели» с бейджем изменений: тап зовёт владельца; без владельца кнопки нет', () => {
    const onOpenPanels = vi.fn();
    const { root, container } = mountHeader({
      isMobile: true, project, persona: null, pocket: pocketData,
      onOpenPanels, panelsBadge: 3,
    });
    const btn = findNodeByAttr(container, 'aria-label', 'Панели');
    expect(btn, 'кнопка «Панели» на месте').toBeTruthy();
    clickOn(btn);
    expect(onOpenPanels, 'тап зовёт шторку панелей владельца').toHaveBeenCalledTimes(1);
    // Бейдж — число незафиксированных изменений
    expect(textNodes(container).join(''), 'бейдж с числом изменений').toContain('3');
    act(() => { root.unmount(); });
    // Без владельца — кнопки в шапке нет
    const m2 = mountHeader({ isMobile: true, project, persona: null, pocket: pocketData });
    expect(findNodeByAttr(m2.container, 'aria-label', 'Панели'), 'нет кнопки без владельца').toBeNull();
    act(() => { m2.root.unmount(); });
  });
  it('к4 · тап по чипу открывает шторку «Контекст и расход»; «Сжать контекст» дважды — один вызов', () => {
    const onCompact = vi.fn();
    const { root, container } = mountHeader({
      isMobile: true, project, persona: null, pocket: pocketData,
      ctxEstimate: { window: 200000, pct: 42, fresh: false, level: 'normal' as const },
      canCompact: true, onCompact,
    });
    // Чип контекста в шапке: пилюля с процентом
    const chip = findByAriaIncludes(container, 'Контекст 42%');
    expect(chip, 'объединённый чип контекста в шапке').toBeTruthy();
    clickOn(chip);
    // Шторка открылась: кольцо 96, строки, кнопка сжатия
    expect(findAllBody('chat-usage-compact').length, 'шторка «Контекст и расход» открыта').toBe(1);
    expect(bodyText(), 'процент в кольце').toContain('42%');
    // Двойной тап «Сжать контекст» — один вызов (замок busy шторки)
    const btn = findAllBody('chat-usage-compact')[0];
    clickOn(btn);
    clickOn(btn);
    expect(onCompact, 'двойной тап — один вызов').toHaveBeenCalledTimes(1);
    act(() => { root.unmount(); });
  });
  // ДР-2 (К2, дизайн-сверка 87845a16): справа в мобильной шапке ровно один чип.
  // Прежде третьим значком стояли отдельные песочные часы срока, а второй плашкой —
  // бейдж «Аналитики токенов»; вместе они отнимали у имени ~40 px и на 360 чип
  // обрезался. Срок теперь строкой «⋯» и в шторке чипа, расход — в шторке.
  it('к6 · телефон: часов срока в ряду нет; срок — строкой «⋯» и в шторке чипа', () => {
    const soon = new Date(Date.now() + 45 * 60_000).toISOString();
    const { root, container } = mountHeader({
      isMobile: true, project, persona: null, pocket: pocketData,
      // Временный чат: остаток меньше часа — точка-предупреждение на «⋯»
      session: { ...session, expiresAfterMinutes: 60, expiryAnchor: soon } as Session,
      ctxEstimate: { window: 200000, pct: 42, fresh: false, level: 'normal' as const },
    });
    // Часов срока в ряду нет: у кнопки срока свой title (бессрочный/временный чат)
    const titles: string[] = [];
    const walk = (x: any): void => {
      if (x.nodeType === 1) {
        const t = x.getAttribute?.('title');
        if (typeof t === 'string') titles.push(t);
      }
      for (const c of x.childNodes) walk(c);
    };
    walk(container);
    expect(titles.some(t => t.includes('бессрочно') || t.includes('Временный чат')),
      'часы срока ушли из ряда шапки').toBe(false);
    // Но срок не потерян: первой строкой шторки «⋯» — «Срок чата»
    const menu = findNodeByAttr(container, 'aria-label', 'Ещё действия');
    expect(menu, 'кнопка «⋯»').toBeTruthy();
    clickOn(menu);
    const row = findByText((globalThis as any).document.body, 'Срок чата');
    expect(row, 'строка «Срок чата» в шторке «⋯»').toBeTruthy();
    act(() => { root.unmount(); });
    // В шторке чипа — та же строка срока (цифры ушли из шапки в шторку)
    const m2 = mountHeader({
      isMobile: true, project, persona: null, pocket: pocketData,
      session: { ...session, expiresAfterMinutes: 60, expiryAnchor: soon } as Session,
      ctxEstimate: { window: 200000, pct: 42, fresh: false, level: 'normal' as const },
    });
    clickOn(findByAriaIncludes(m2.container, 'Контекст 42%'));
    expect(bodyText(), 'срок в шторке «Контекст и расход»').toContain('Срок чата');
    act(() => { m2.root.unmount(); });
  });
  // 926cfaf9: «Срок хранения» из шторки «⋯» на телефоне. Меню срока рисовалось
  // только под !isCompact — на 360 тап по строке не открывал ничего. <Menu> на
  // мобиле сам рендерит шторку (useIsMobile внутри), гард снят. Мутация (вывод —
  // в отчёте задачи): вернуть !isCompact в гард ctxExpiryMenuEl → «меню срока
  // открыто» краснеет.
  it('к7 · «Срок хранения» из шторки «⋯»: открывает меню срока и применяет выбор', async () => {
    const { root, container } = mountHeader({ isMobile: true, project, persona: null, pocket: pocketData });
    const menu = findNodeByAttr(container, 'aria-label', 'Ещё действия');
    expect(menu, 'кнопка «⋯»').toBeTruthy();
    clickOn(menu);
    const row = findByText((globalThis as any).document.body, 'Срок хранения');
    expect(row, 'строка «Срок хранения» в шторке «⋯»').toBeTruthy();
    clickOn(row);
    // Меню срока открыто шторкой: пресеты на месте
    const text = bodyText();
    expect(text, 'меню срока открыто').toContain('Бессрочно');
    expect(text, 'пресет «1 час»').toContain('1 час');
    // Выбор «1 час» — уходит как expiresAfterMinutes (тот же путь, что на десктопе)
    const preset = findByText((globalThis as any).document.body, '1 час', true);
    expect(preset, 'сегмент «1 час»').toBeTruthy();
    clickOn(preset);
    await act(async () => { await flush(); });
    expect(h.updateChat, 'выбор срока применён').toHaveBeenCalledWith('s-mob', { expiresAfterMinutes: 60 });
    act(() => { root.unmount(); });
  });
  // R-МОБ-6: планшет 768 (isMobile=false, isCompact=true). «⋯» открывается шторкой
  // (isMobile={isCompact}), и меню срока обязано быть шторкой по тому же правилу, а не
  // карточкой по порогу Menu ≤600. Мутация: убрать isMobile={isCompact} у Menu срока →
  // «меню срока — шторка» краснеет.
  it('к8 · планшет 768: «Срок хранения» из шторки «⋯» открывается шторкой, как и сама «⋯»', () => {
    (globalThis as { window?: { innerWidth?: number } }).window!.innerWidth = 768;
    const { root, container } = mountHeader({ isMobile: false, project, persona: null, pocket: pocketData });
    clickOn(findNodeByAttr(container, 'aria-label', 'Ещё действия'));
    expect(bodyText(), '«⋯» на планшете открыта').toContain('Срок хранения');
    const dialogs = (): number => { let n = 0; const w = (x: any): void => { if (x.nodeType === 1 && x.attributes?.role === 'dialog') n++; for (const c of x.childNodes) w(c); }; w((globalThis as any).document.body); return n; };
    const before = dialogs();
    clickOn(findByText((globalThis as any).document.body, 'Срок хранения'));
    expect(bodyText(), 'меню срока открыто').toContain('Бессрочно');
    expect(before, '«⋯» — шторка').toBeGreaterThan(0);
    expect(dialogs(), 'меню срока — шторка (role=dialog), а не карточка у строки').toBeGreaterThan(0);
    act(() => { root.unmount(); });
  });
  // R-МОБ-6-д: «Приватный чат» на планшете — третий Menu того же шаблона; без isMobile
  // он рисовался карточкой по порогу Menu ≤600, рядом со шторками «⋯» и срока.
  // Мутация: убрать isMobile={isMobile} у Menu в PrivateChatToggle → тест краснеет.
  it('к9 · планшет 768: «Приватный чат» открывается шторкой (role=dialog)', () => {
    (globalThis as { window?: { innerWidth?: number } }).window!.innerWidth = 768;
    const sharedProject = { id: 'p-turn', name: 'Проект-Тест', myRole: 'owner' } as Project;
    const { root, container } = mountHeader({ isMobile: false, project: sharedProject, persona: null, pocket: pocketData });
    const btn = findNodeByAttr(container, 'title', 'Сделать этот чат видимым только вам');
    expect(btn, 'кнопка «Приватный чат» в ряду планшета').toBeTruthy();
    clickOn(btn, { currentTarget: { getBoundingClientRect: () => ({ left: 600, right: 640, top: 10, bottom: 50, width: 40, height: 40, x: 600, y: 10 }) } });
    let n = 0; const w = (x: any): void => { if (x.nodeType === 1 && x.attributes?.role === 'dialog') n++; for (const c of x.childNodes) w(c); }; w((globalThis as any).document.body);
    expect(n, 'шторка (role=dialog), а не карточка у кнопки').toBeGreaterThan(0);
    act(() => { root.unmount(); });
  });
  it('к10 · планшет 768: «Теги чата» из шторки «⋯» открываются шторкой (role=dialog) с содержимым меню тегов', () => {
    (globalThis as { window?: { innerWidth?: number } }).window!.innerWidth = 768;
    const { root, container } = mountHeader({ isMobile: false, project, persona: null, pocket: pocketData });
    clickOn(findNodeByAttr(container, 'aria-label', 'Ещё действия'));
    expect(bodyText(), '«⋯» на планшете открыта').toContain('Теги чата');
    const body = (globalThis as any).document.body;
    clickOn(findByText(body, 'Теги чата'));
    const tagDialog = (x: any): boolean => {
      if (x.nodeType === 1 && x.attributes?.role === 'dialog') {
        let hit = false; const f = (y: any): void => { if (y.nodeType === 3 && String(y.textContent).includes('Тегов пока нет')) hit = true; for (const c of y.childNodes ?? []) f(c); }; f(x);
        if (hit) return true;
      }
      return Array.from(x.childNodes ?? []).some((c: any) => tagDialog(c));
    };
    expect(bodyText(), 'меню тегов открыто').toContain('Тегов пока нет');
    expect(tagDialog(body), 'меню тегов — шторка (role=dialog) с содержимым тегов, а не карточка у строки').toBe(true);
    act(() => { root.unmount(); });
  });
  it('к5 · «Удалить чат» из шторки «⋯»: двойной тап «Удалить» в диалоге — один запрос', async () => {
    // onChatDeleted обязателен: без него гейт headerActionAvailable.delete
    // выкидывает действие из шторки ещё до рендера
    const { root, container } = mountHeader({ isMobile: true, project, persona: null, pocket: pocketData, onChatDeleted: () => {} });
    // «⋯» — постоянная кнопка ряда (шапка монтируется в контейнер, не в body)
    const menu = findNodeByAttr(container, 'aria-label', 'Ещё действия');
    expect(menu, 'кнопка «⋯» в шапке').toBeTruthy();
    clickOn(menu);
    // Шторка «⋯» открылась: строка «Удалить чат» в ней (строки меню — текст, без aria-label)
    const del = findByText((globalThis as any).document.body, 'Удалить чат', true);
    expect(del, 'строка «Удалить чат» в шторке').toBeTruthy();
    clickOn(del);
    // Диалог подтверждения открыт
    expect(bodyText(), 'диалог «Удалить чат?» открыт').toContain('Удалить чат?');
    // M2-B3: подтверждение — вводом имени. У чата без имени набравшее имя — «Новый чат»
    // (заглушка displayName); без ввода кнопка «Удалить» заблокирована
    let inp: any = null;
    const findInput = (x: any): void => {
      if (inp) return;
      if (x.nodeType === 1 && x.nodeName === 'INPUT') { inp = x; return; }
      for (const c of x.childNodes ?? []) findInput(c);
    };
    findInput((globalThis as any).document.body);
    expect(inp, 'поле ввода имени в диалоге удаления').toBeTruthy();
    act(() => { (reactProps(inp) as Record<string, (e: unknown) => void>).onChange({ target: { value: 'Новый чат' } }); });
    // Двойной тап «Удалить» — один DELETE (замок шапки держится до ответа)
    const confirm = findByText((globalThis as any).document.body, 'Удалить', true);
    expect(confirm, 'кнопка «Удалить» в диалоге').toBeTruthy();
    clickOn(confirm);
    clickOn(confirm);
    // Оседание промиса удаления — внутри act: ответ .then(setDeleteAsk(false))
    // прилетает асинхронно, и без act это «update outside a test»
    await act(async () => { await flush(); });
    expect(h.deleteChat, 'двойной тап — один запрос').toHaveBeenCalledTimes(1);
    act(() => { root.unmount(); });
  });
});
