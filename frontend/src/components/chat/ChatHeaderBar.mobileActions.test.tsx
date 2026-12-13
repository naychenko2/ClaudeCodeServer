// M2-B3 · Действия чата: подробности статуса, режимы «⋯», удаление с именем,
// обратимый архив, права читателя и «тема из шапки».
//
// Что здесь проверяется (карточка 358bd424, критерии c1/c3):
//  • 360: короткий статус — вход в подробности. Тап по «думает · 0:00» открывает
//    шторку «Контекст и расход» — строки расхода, кнопка сжатия и строка очереди
//    локальной модели (у чатов вне локальной модели строки нет);
//  • 601–999: «⋯» на планшете — шторка (MobileSheet, role=dialog): компактный
//    режим (MenuModeContext) сохраняется; 1280 — прежнее меню (role=menu);
//  • удаление: подтверждение вводом имени — до совпадения 0 вызовов delete,
//    после — ровно один;
//  • архив обратим: «В архив» → setArchived(id, true), «Вернуть из архива» → false;
//  • читатель: запрещённые действия в меню отсутствуют вовсе — вызвать их нельзя,
//    0 запросов;
//  • тема из шапки: «⋯» → «Тема» → «Без темы» — один moveSession(projectId,
//    sessionId, { subjectId: null }); подпуть пункта виден до открытия выбора.
//
// Окружение — node + fakeDom (тот же harness, что ChatHeaderBar.turnStatus.test.tsx):
// порталы (шторки, меню, модалки) живут в document.body, поэтому поиск идёт от body.
// Мутации (проверяются в копии дерева scripts/mutation-copy.sh, в рабочем не остаются):
//  • «статус не кнопка» — вернуть span вместо button с onClick → s1 красный;
//  • «очередь без гейта» — рендерить строку без live?.seen → s1b красный;
//  • «⋯ всегда шторка» — isMobile вместо isCompact в ToolbarOverflowMenu → s3 красный;
//  • «удаление без имени» — canConfirmChatDelete → true → s4 красный.

import { act, createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Сеть в тесте — журнал вызовов: каждый путь логируется, поведение задаёт apiImpl
// (по умолчанию — null). Так «0 вызовов» и «ровно один» — счёт по журналу, а не
// надежда на моки конкретного модуля
const { apiCalls, apiImpl, archiveFx, liveFx } = vi.hoisted(() => ({
  apiCalls: [] as { path: string; args: unknown[] }[],
  apiImpl: new Map<string, (...a: any[]) => unknown>(),
  // Возврат archiveApi.setArchived: чат с флагом isArchived (признак производный)
  archiveFx: { session: null as unknown },
  // Живое состояние локальной модели для шторки (null — чат вне локальной модели)
  liveFx: { state: null as unknown },
}));

vi.mock('../../lib/api', () => {
  const make = (path: string[]): unknown => {
    const fn = (...args: unknown[]) => {
      const p = path.join('.');
      apiCalls.push({ path: p, args });
      const impl = apiImpl.get(p) as ((...a: unknown[]) => unknown) | undefined;
      return Promise.resolve(impl ? impl(...args) : null);
    };
    return new Proxy(fn, {
      get: (_t, prop) => {
        if (prop === 'then' || prop === Symbol.toPrimitive || prop === Symbol.iterator) return undefined;
        return make([...path, String(prop)]);
      },
    });
  };
  return { api: make([]), setGitSessionContext: () => {} };
});
// Архивный PUT (lib/chatUpdate → api/chats.archiveApi) — журнал вместо сети
vi.mock('../../api/chats', () => ({
  archiveApi: {
    setArchived: (id: string, archived: boolean) => {
      apiCalls.push({ path: 'archiveApi.setArchived', args: [id, archived] });
      const s = archiveFx.session as Record<string, unknown>;
      return Promise.resolve({
        ...s,
        isArchived: archived,
        archivedAt: archived ? '2026-12-12T00:00:00Z' : null,
      });
    },
  },
  saveArchiveSessionAsNote: () => Promise.resolve(null),
  archiveRuleApi: {},
}));
// Очередь локальной модели: шторка берёт её через хук; подмена — состояние чата
vi.mock('../../features/localModel/useLocalModelLive', () => ({
  useLocalModelLive: (id: string | null) => (id ? liveFx.state : null),
}));
// Стор аккаунта провайдера — не предмет теста (как в turnStatus)
vi.mock('../../lib/accountUsage', () => ({
  useAccountUsage: () => null,
  accountSnapshotsFor: () => [],
}));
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
// Офлайн-слой: readStoredUserId — id текущего человека для ролевого гейта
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
vi.mock('../../features/home/useHomeSummary', () => ({ useHomeSummary: () => ({ data: null, failed: false }) }));
vi.mock('../../features/projects/useAllProjects', () => ({ useAllProjects: () => [], onProjectIconBackfilled: () => () => {} }));
vi.mock('../../lib/projectActivity', () => ({
  STATUS_COLOR: {}, STATUS_PULSE: {}, foldChatActivity: () => undefined, useChatActivity: () => new Map(), useRootChatActivity: () => new Map(),
}));

import { findNodeByAttr, installFakeDom, mount, reactProps, textNodes, uninstallFakeDom } from './__tests__/fakeDom';
import { ChatHeaderBar, type CostStats, type FalCostStats } from './ChatHeaderBar';
import { __test as chatSubjectsTest } from '../../lib/chatSubjects';
import type { GlifGenStats } from './glifStats';
import type { ChatItem, Project, Session } from '../../types';
import { TB } from '../../lib/design';

const session = {
  id: 's-h', mode: 'default', status: 'active', messageCount: 0,
  createdAt: '2026-11-01T00:00:00Z', updatedAt: '2026-11-01T00:00:00Z',
} as Session;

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

// Элементы ленты — минимальные, какие нужны активному ходу (как в turnStatus)
const userMsg = { kind: 'user_message', text: 'вопрос' } as ChatItem;
const toolUse = (id: string): ChatItem => ({ kind: 'tool_use', id, name: 'Bash', input: {} });

// Счётчик ошибок stderr — как в turnStatus: act-шум глушим, настоящие ошибки краснят
let consoleErrors: string[] = [];
let realError: (...a: unknown[]) => void;

beforeEach(() => {
  vi.useFakeTimers();
  installFakeDom();
  // Очередь реестра — модульное состояние: ответ кейса не становится базой кейсу
  // того же проекта (M2-B3д-5)
  chatSubjectsTest.resetSubjectQueue();
  // Ширина окна читается при монтировании: 1280 — десктоп (переопределяется в тестах)
  (globalThis as { window?: { innerWidth?: number } }).window!.innerWidth = 1280;
  // Меню «⋯» при открытии читает overflowY предков (ToolbarOverflowMenu:144) —
  // в fakeDom его нет: заглушка «переполнения нет», предок-скролл не нужен
  if (typeof (globalThis as { getComputedStyle?: unknown }).getComputedStyle === 'undefined') {
    (globalThis as { getComputedStyle?: unknown }).getComputedStyle = () => ({ overflowY: 'visible', getPropertyValue: () => '' });
  }
  // Тосты шапки — window CustomEvent; в node-среде класса может не быть
  if (typeof (globalThis as { CustomEvent?: unknown }).CustomEvent === 'undefined') {
    (globalThis as { CustomEvent?: unknown }).CustomEvent = class {
      type: string; detail: unknown;
      constructor(t: string, init?: { detail?: unknown }) { this.type = t; this.detail = init?.detail; }
    };
  }
  realError = console.error;
  consoleErrors = [];
  console.error = (...a: unknown[]) => {
    const msg = String(a[0] ?? '');
    if (!msg.includes('was not wrapped in act')) consoleErrors.push(msg);
  };
});

afterEach(() => {
  expect(consoleErrors.join('\n')).toBe('');
  console.error = realError;
  vi.useRealTimers();
  vi.restoreAllMocks();
  uninstallFakeDom();
  apiCalls.length = 0;
  apiImpl.clear();
  archiveFx.session = null;
  liveFx.state = null;
});

const body = () => (globalThis as { document: any }).document.body;

// Обход дерева: все узлы, удовлетворяющие предикату
function walk(root: unknown, pred: (n: any) => boolean, out: any[] = []): any[] {
  const n = root as any;
  if (n && n.nodeType === 1 && pred(n)) out.push(n);
  for (const c of n?.childNodes ?? []) walk(c, pred, out);
  return out;
}
const byRole = (root: unknown, role: string) => walk(root, n => n.getAttribute('role') === role);
const buttonsUnder = (root: unknown) => walk(root, n => n.nodeName === 'BUTTON');
// Кнопка по подстроке текста (в шапке и меню текст — из textNodes)
function buttonWithText(root: unknown, label: string): any {
  return buttonsUnder(root).find(b => textNodes(b).join('').includes(label));
}
function clickNode(n: any, e: unknown = {}): void {
  const p = reactProps(n) as Record<string, unknown> | null;
  expect(p?.onClick, 'обработчик нажатия на месте').toBeTypeOf('function');
  act(() => { (p!.onClick as (ev: unknown) => void)(e); });
}
// Триггер «⋯» (aria-label у иконочной кнопки — явный, svg у lucide aria-hidden)
function openOverflow(container: any): void {
  const t = findNodeByAttr(container, 'aria-label', 'Ещё действия');
  expect(t, 'триггер «⋯» в шапке').toBeTruthy();
  clickNode(t, { stopPropagation: () => {} });
}
function callsOf(path: string) {
  return apiCalls.filter(c => c.path === path);
}

describe('M2-B3: подробности статуса и режимы «⋯»', () => {
  it('360: тап по короткому статусу открывает «Контекст и расход» — расход, сжатие, очередь локальной модели', () => {
    (globalThis as { window?: { innerWidth?: number } }).window!.innerWidth = 360;
    // Чат на локальной модели: живая фаза queued, third в очереди
    liveFx.state = { seen: true, phase: 'queued', genTps: null, waitingTotal: 3, lastTurn: null, lastActivityAt: 1 };
    const { root, container } = mount(createElement(ChatHeaderBar, {
      ...base, isMobile: true, isWaiting: true, items: [userMsg, toolUse('t1')],
    } as never));
    const turn = findNodeByAttr(container, 'data-testid', 'chat-mobile-turn');
    expect(turn, 'короткий статус в подзаголовке').toBeTruthy();
    const t = turn!;
    expect(t.getAttribute('aria-label'), 'статус — вход в подробности').toContain('Подробности статуса');
    // M2-B3д (блокер 3): тач-цель ≥ 40 — высота из шкалы проекта (TB.iconHitMobile),
    // не сырые px; видимая строка (~16 px) достраивается minHeight с отрицательным маргином
    const minH = Number.parseFloat(((t as unknown as { style?: Record<string, string> }).style?.minHeight) ?? '0');
    expect(minH, 'тач-цель статуса ниже 40 (TB.iconHitMobile)').toBeGreaterThanOrEqual(TB.iconHitMobile);
    clickNode(t, { stopPropagation: () => {} });
    const text = textNodes(body()).join('');
    expect(text, 'шторка «Контекст и расход» открыта').toContain('Контекст и расход');
    expect(text, 'расход чата — в шторке').toContain('Стоимость чата');
    expect(buttonWithText(body(), 'Сжать контекст'), 'кнопка сжатия — в шторке').toBeTruthy();
    expect(text, 'живая очередь — строка «Ожидание» с позицией').toContain('Ожидание');
    expect(text).toContain('ждёт · 3-я в очереди');
    act(() => { root.unmount(); });
  });

  it('360: чат вне локальной модели — строки очереди нет (гейт live.seen)', () => {
    (globalThis as { window?: { innerWidth?: number } }).window!.innerWidth = 360;
    // liveFx.state — null (сброс afterEach): хук шторки молчит
    const { root, container } = mount(createElement(ChatHeaderBar, {
      ...base, isMobile: true, isWaiting: true, items: [userMsg, toolUse('t1')],
    } as never));
    clickNode(findNodeByAttr(container, 'data-testid', 'chat-mobile-turn')!, { stopPropagation: () => {} });
    const text = textNodes(body()).join('');
    expect(text, 'шторка открыта').toContain('Контекст и расход');
    expect(text, 'без живой очереди строки «Ожидание»/«Ждал» нет').not.toContain('Ожидание');
    expect(text).not.toContain('Ждал в очереди');
    act(() => { root.unmount(); });
  });

  it('800 (601–999): «⋯» открывает шторку — компактный режим (MenuModeContext) сохранён', () => {
    (globalThis as { window?: { innerWidth?: number } }).window!.innerWidth = 800;
    const { root, container } = mount(createElement(ChatHeaderBar, { ...base } as never));
    openOverflow(container);
    // Планшет — мобильная механика: портал-шторка (MobileSheet несёт role=dialog)
    expect(byRole(body(), 'dialog').length, 'шторка «⋯» на планшете').toBe(1);
    act(() => { root.unmount(); });
  });

  it('1280: «⋯» — прежнее меню (role=menu), шторки нет', () => {
    const { root, container } = mount(createElement(ChatHeaderBar, { ...base } as never));
    openOverflow(container);
    expect(byRole(body(), 'menu').length, 'десктопный дропдаун на месте').toBe(1);
    expect(byRole(body(), 'dialog').length, 'шторки у десктопа нет').toBe(0);
    act(() => { root.unmount(); });
  });
});

describe('M2-B3: удаление с подтверждением именем', () => {
  it('до совпадения имени — 0 вызовов delete и алерт; после — ровно один и выход из чата', async () => {
    const deleted: string[] = [];
    const del = { id: 's-del', projectId: 'p-del', name: 'Дочерний проект' } as Session;
    const { root, container } = mount(createElement(ChatHeaderBar, {
      ...base, session: del, onChatDeleted: (id: string) => deleted.push(id),
    } as never));
    openOverflow(container);
    const delBtn = buttonWithText(body(), 'Удалить чат');
    expect(delBtn, 'пункт «Удалить чат» в меню').toBeTruthy();
    clickNode(delBtn, { stopPropagation: () => {} });
    // Диалог открыт: поле ввода есть, кнопка заблокирована, запросов нет
    const input = walk(body(), n => n.nodeName === 'INPUT')[0];
    expect(input, 'поле ввода имени в диалоге').toBeTruthy();
    const confirm = () => buttonsUnder(body()).find(b => textNodes(b).join('') === 'Удалить');
    expect((reactProps(confirm()!) as Record<string, unknown>).disabled, 'до ввода кнопка заблокирована').toBe(true);
    expect(callsOf('sessions.delete').length, 'без подтверждения запрос не уходит').toBe(0);
    // Несовпадение — алерт и та же блокировка
    const typeInto = (v: string) => act(() => {
      (reactProps(input) as Record<string, (e: { target: { value: string } }) => void>).onChange({ target: { value: v } });
    });
    typeInto('Другой чат');
    expect(findNodeByAttr(body(), 'data-testid', 'chat-delete-mismatch'), 'несовпадение имени показано').toBeTruthy();
    expect((reactProps(confirm()!) as Record<string, unknown>).disabled, 'и с несовпадением кнопка заблокирована').toBe(true);
    expect(callsOf('sessions.delete').length).toBe(0);
    // Точное имя — подтверждение доступно; двойной тап «Удалить» — один запрос
    typeInto('Дочерний проект');
    expect(findNodeByAttr(body(), 'data-testid', 'chat-delete-mismatch'), 'после совпадения алерт снят').toBeNull();
    expect((reactProps(confirm()!) as Record<string, unknown>).disabled, 'после совпадения кнопка активна').toBe(false);
    clickNode(confirm()!, { stopPropagation: () => {} });
    clickNode(confirm()!, { stopPropagation: () => {} });
    // Цепочка then→finally промиса — два такта микроочереди
    await act(async () => {});
    await act(async () => {});
    const calls = callsOf('sessions.delete');
    expect(calls.length, 'даже двойной тап — один запрос').toBe(1);
    expect(calls[0].args, 'проект и чат').toEqual(['p-del', 's-del']);
    expect(deleted, 'владелец экрана получил выход из чата').toEqual(['s-del']);
    act(() => { root.unmount(); });
  });
});

describe('M2-B3: архив обратим', () => {
  it('«В архив» → setArchived(id, true); «Вернуть из архива» → setArchived(id, false)', async () => {
    archiveFx.session = { ...session };
    const updated: Session[] = [];
    const { root, container } = mount(createElement(ChatHeaderBar, {
      ...base, onSessionUpdated: (s: Session) => updated.push(s),
    } as never));
    openOverflow(container);
    const toArchive = buttonWithText(body(), 'В архив');
    expect(toArchive, 'у живого чата пункт «В архив»').toBeTruthy();
    clickNode(toArchive, { stopPropagation: () => {} });
    // Архивный PUT: направление true
    const archived = callsOf('archiveApi.setArchived');
    expect(archived.length, 'архивация — один запрос').toBe(1);
    expect(archived[0].args).toEqual(['s-h', true]);
    // Ответ применён: владелец экрана получил чат с признаком архива
    await act(async () => {});
    expect((updated.at(-1) as Record<string, unknown> | undefined)?.isArchived, 'onSessionUpdated — архивный чат').toBe(true);
    // Тот же чат архивный — направление переключилось на возврат
    act(() => {
      root.render(createElement(ChatHeaderBar, {
        ...base, session: { ...session, isArchived: true, archivedAt: '2026-12-12T00:00:00Z' },
        onSessionUpdated: (s: Session) => updated.push(s),
      } as never));
    });
    openOverflow(container);
    const restore = buttonWithText(body(), 'Вернуть из архива');
    expect(restore, 'у архивного чата пункт «Вернуть из архива»').toBeTruthy();
    clickNode(restore, { stopPropagation: () => {} });
    const calls = callsOf('archiveApi.setArchived');
    expect(calls.length, 'возврат — второй и последний запрос').toBe(2);
    expect(calls[1].args, 'направление — из архива').toEqual(['s-h', false]);
    await act(async () => {});
    expect((updated.at(-1) as Record<string, unknown> | undefined)?.isArchived, 'onSessionUpdated — чат снова живой').toBe(false);
    act(() => { root.unmount(); });
  });
});

describe('M2-B3: права читателя', () => {
  it('читатель общего проекта: записывающих действий в меню нет вовсе — 0 запросов', () => {
    const project = { id: 'p-read', name: 'Общий проект', myRole: 'reader' } as Project;
    const { root, container } = mount(createElement(ChatHeaderBar, {
      ...base, project, session: { ...session, projectId: 'p-read' }, onChatDeleted: () => {},
    } as never));
    openOverflow(container);
    const text = textNodes(body()).join('');
    // Запись (переименование/архив/теги) и удаление — вне набора читателя целиком:
    // в меню их нет, поэтому и вызвать запрещённое действие нельзя
    expect(text, 'архивация читателю не предложена').not.toContain('В архив');
    expect(text).not.toContain('Удалить чат');
    expect(text).not.toContain('Переименовать');
    expect(callsOf('archiveApi.setArchived').length, 'архивных запросов нет').toBe(0);
    expect(callsOf('sessions.delete').length, 'запросов удаления нет').toBe(0);
    // Не-записывающие действия остаются (закрепление — личная отметка)
    expect(buttonWithText(body(), 'Закрепить'), 'закрепление читателю доступно').toBeTruthy();
    act(() => { root.unmount(); });
  });
});

describe('M2-B3: тема из шапки', () => {
  it('«⋯» → Тема → «Без темы»: один moveSession с { subjectId: null }, подпуть виден до выбора', async () => {
    const project = {
      id: 'p-sub', name: 'Проект тем',
      subjectRegistry: [{ id: 'subj-work', name: 'Работа' }, { id: 'subj-home', name: 'Дом' }],
    } as unknown as Project;
    const subjSession = { ...session, projectId: 'p-sub', subjectId: 'subj-work', subjectSource: 'human' } as Session;
    const updated: Session[] = [];
    const { root, container } = mount(createElement(ChatHeaderBar, {
      ...base, project, session: subjSession, onSessionUpdated: (s: Session) => updated.push(s),
    } as never));
    apiImpl.set('projects.subjects.moveSession', ((_pid: string, _sid: string, bodyArg: unknown) => {
      const b = bodyArg as { subjectId?: string | null };
      return { ...subjSession, subjectId: b.subjectId ?? null, subjectSource: 'human' };
    }) as never);
    openOverflow(container);
    // Пункт «Тема» несёт текущее состояние выбора (подпуть — путь виден до открытия)
    const themeBtn = buttonWithText(body(), 'Тема');
    expect(themeBtn, 'пункт «Тема» в меню').toBeTruthy();
    expect(textNodes(themeBtn).join(''), 'подпуть — текущая тема').toContain('Работа · закреплена');
    clickNode(themeBtn, { stopPropagation: () => {} });
    // Выбор темы: «Без темы» в portal-меню
    const noTheme = buttonWithText(body(), 'Без темы');
    expect(noTheme, 'выбор темы открыт').toBeTruthy();
    clickNode(noTheme, { stopPropagation: () => {} });
    // Запрос ушёл один, с телом «без темы»; оптимистично чат обновлён сразу
    const calls = callsOf('projects.subjects.moveSession');
    expect(calls.length, 'перенос — ровно один запрос').toBe(1);
    expect(calls[0].args, 'проект, чат и тело «Без темы»').toEqual(['p-sub', 's-h', { subjectId: null }]);
    expect(updated[0]?.subjectId, 'оптимистичное обновление — без темы').toBeNull();
    // Ответ сервера — следующий такт микроочереди
    await act(async () => {});
    expect(updated.at(-1)?.subjectId, 'ответ сервера закреплён').toBeNull();
    act(() => { root.unmount(); });
  });

  // M2-B3д (блокер 2): PUT реестра раньше гасил отказ (.catch(() => {})) — меню
  // закрывалось, введённое имя пропадало. Теперь промис уходит телу выбора
  it('отказ создания темы: тост с серверным текстом, выбор открыт и ввод сохранён', async () => {
    const project = { id: 'p-sub', name: 'Проект тем', subjectRegistry: [] } as unknown as Project;
    // Тост шапки — окно-событие 'cc-local-toast' (lib/toast): ловим сами
    const toasts: { title?: string; body?: string; kind?: string }[] = [];
    const onToast = (e: unknown) => {
      toasts.push(((e as { detail?: { title?: string; body?: string; kind?: string } }).detail) ?? {});
    };
    const win = (globalThis as { window?: { addEventListener(t: string, f: unknown): void; removeEventListener(t: string, f: unknown): void } }).window!;
    win.addEventListener('cc-local-toast', onToast);
    const { root, container } = mount(createElement(ChatHeaderBar, {
      ...base, project, session: { ...session, projectId: 'p-sub' },
    } as never));
    // PUT реестра отвечает 400: санитайзер отклонил имя (текст приходит в e.message)
    apiImpl.set('projects.subjects.replace', () => Promise.reject(new Error('Имя содержит ссылку')));
    openOverflow(container);
    clickNode(buttonWithText(body(), 'Тема')!, { stopPropagation: () => {} });
    // Ввод в поле выбора и «Создать»
    const input = walk(body(), n => n.nodeName === 'INPUT')[0];
    expect(input, 'поле новой темы в выборе').toBeTruthy();
    act(() => {
      (reactProps(input) as Record<string, (e: { target: { value: string } }) => void>)
        .onChange({ target: { value: 'Тема со ссылкой' } });
    });
    const createBtn = buttonsUnder(body()).find(b => textNodes(b).join('') === 'Создать');
    expect(createBtn, 'кнопка «Создать» в выборе').toBeTruthy();
    clickNode(createBtn!, { stopPropagation: () => {} });
    // Цепочка then→finally промиса — два такта микроочереди
    await act(async () => {});
    await act(async () => {});
    expect(callsOf('projects.subjects.replace').length, 'PUT реестра не отправлен').toBe(1);
    expect(toasts, 'отказ создания не показал тост').toContainEqual(
      expect.objectContaining({ title: 'Тема чата', body: 'Имя содержит ссылку', kind: 'info' }),
    );
    // Выбор не закрыт, ввод на месте, причина видна под полем
    const input2 = walk(body(), n => n.nodeName === 'INPUT')[0];
    expect(input2, 'выбор темы закрылся после отказа').toBeTruthy();
    expect((reactProps(input2) as Record<string, { value?: string }>).value, 'введённое имя потеряно').toBe('Тема со ссылкой');
    expect(textNodes(body()).join(''), 'причина отказа не показана под полем').toContain('Имя содержит ссылку');
    win.removeEventListener('cc-local-toast', onToast);
    act(() => { root.unmount(); });
  });

  // M2-B3д-3 (блокер К4): серверный санитайзер перерисовывает имя («Работа!» →
  // «Работа»), дословный find в результате replace даёт undefined: чат не переносится,
  // а меню закрывается «успехом». Соответствие берётся из результата replace по id
  it('создание с очищенным сервером именем: чат перенесён в созданную тему, меню закрыто', async () => {
    const project = {
      id: 'p-sub', name: 'Проект тем',
      subjectRegistry: [{ id: 'subj-work', name: 'Первая' }],
    } as unknown as Project;
    // ответ PUT: реестр с очищенным именем и новым id (SanitizeName сервера)
    apiImpl.set('projects.subjects.replace', () => [
      { id: 'subj-work', name: 'Первая', order: 0 },
      { id: 'subj-new', name: 'Работа', order: 1 },
    ]);
    apiImpl.set('projects.subjects.moveSession', (_pid: string, _sid: string, bodyArg: unknown) => {
      const b = bodyArg as { subjectId?: string | null };
      return { ...session, projectId: 'p-sub', subjectId: b.subjectId ?? null, subjectSource: 'human' };
    });
    const { root, container } = mount(createElement(ChatHeaderBar, {
      ...base, project, session: { ...session, projectId: 'p-sub' } as Session,
    } as never));
    openOverflow(container);
    clickNode(buttonWithText(body(), 'Тема')!, { stopPropagation: () => {} });
    const input = walk(body(), n => n.nodeName === 'INPUT')[0];
    expect(input, 'поле новой темы в выборе').toBeTruthy();
    act(() => {
      (reactProps(input) as Record<string, (e: { target: { value: string } }) => void>)
        .onChange({ target: { value: 'Работа!' } });
    });
    const createBtn = buttonsUnder(body()).find(b => textNodes(b).join('') === 'Создать');
    expect(createBtn, 'кнопка «Создать» в выборе').toBeTruthy();
    clickNode(createBtn!, { stopPropagation: () => {} });
    // цепочка промисов: replace → moveSession → закрытие меню, такты микроочереди
    for (let i = 0; i < 3; i++) await act(async () => {});
    const replaceCalls = callsOf('projects.subjects.replace');
    expect(replaceCalls.length, 'PUT реестра не отправлен').toBe(1);
    const edits = replaceCalls[0].args[1] as { name?: string }[];
    expect(edits.at(-1)?.name, 'PUT должен был отправить ввод как есть').toBe('Работа!');
    const moveCalls = callsOf('projects.subjects.moveSession');
    expect(moveCalls.length, 'чат не перенесён в созданную тему').toBe(1);
    expect(moveCalls[0].args).toEqual(['p-sub', 's-h', { subjectId: 'subj-new' }]);
    // успех: меню закрыто — кнопки выбора в DOM больше нет
    expect(buttonWithText(body(), 'Создать'), 'меню не закрылось после успеха').toBeUndefined();
    act(() => { root.unmount(); });
  });
});

// M2-B3д-4 · блокер К3: базой PUT был prop project.subjectRegistry — после replace
// он владельцем НЕ обновляется (шапка зовёт только локальный setSubjectReg).
// Два создания подряд: отправка из устаревшего prop заставляла сервер перестраивать
// реестр из запроса и молча выбрасывать ранее созданную тему
describe('M2-B3д-4 · К3: два создания подряд не теряют первое', () => {
  it('создать A, затем B — обе в реестре, чат перенесён в B', async () => {
    const project = { id: 'p-sub', name: 'Проект тем', subjectRegistry: [] } as unknown as Project;
    // Семантика сервера ReplaceSubjects: реестр перестраивается из запроса, записи
    // с неизвестным/отсутствующим id получают новый Guid, ответ — по возрастанию Order
    let serverReg: { id: string; name: string; order: number }[] = [];
    let guid = 0;
    apiImpl.set('projects.subjects.replace', ((_pid: string,
      edits: { id?: string; name?: string; order?: number }[]) => {
      serverReg = edits.map(e => {
        const old = e.id ? serverReg.find(s => s.id === e.id) : undefined;
        return old
          ? { ...old, name: e.name ?? old.name, order: e.order ?? old.order }
          : { id: `srv-${++guid}`, name: e.name ?? '', order: e.order ?? 0 };
      });
      return [...serverReg].sort((a, b) => a.order - b.order);
    }));
    apiImpl.set('projects.subjects.moveSession', (_pid: string, _sid: string, bodyArg: unknown) => {
      const b = bodyArg as { subjectId?: string | null };
      return { ...session, projectId: 'p-sub', subjectId: b.subjectId ?? null, subjectSource: 'human' };
    });
    const { root, container } = mount(createElement(ChatHeaderBar, {
      ...base, project, session: { ...session, projectId: 'p-sub' } as Session,
    } as never));
    // два создания подряд: «Работа», затем «Семья»
    for (const name of ['Работа', 'Семья']) {
      openOverflow(container);
      clickNode(buttonWithText(body(), 'Тема')!, { stopPropagation: () => {} });
      const input = walk(body(), n => n.nodeName === 'INPUT')[0];
      expect(input, 'поле новой темы в выборе').toBeTruthy();
      act(() => {
        (reactProps(input) as Record<string, (e: { target: { value: string } }) => void>)
          .onChange({ target: { value: name } });
      });
      const createBtn = buttonsUnder(body()).find(b => textNodes(b).join('') === 'Создать');
      expect(createBtn, 'кнопка «Создать» в выборе').toBeTruthy();
      clickNode(createBtn!, { stopPropagation: () => {} });
      // цепочка промисов: replace → moveSession → закрытие меню
      for (let i = 0; i < 4; i++) await act(async () => {});
    }
    const replaceCalls = callsOf('projects.subjects.replace');
    expect(replaceCalls.length, 'PUT реестра не отправлен дважды').toBe(2);
    const secondEdits = replaceCalls[1].args[1] as { id?: string; name?: string }[];
    expect(secondEdits.map(e => e.name), 'второй PUT ушёл от устаревшей базы и выбросил первую тему').toContain('Работа');
    expect(secondEdits.at(-1)?.name, 'второй PUT без новой темы').toBe('Семья');
    expect(serverReg.map(s => s.name), 'серверный реестр потерял первую тему').toContain('Работа');
    const moveCalls = callsOf('projects.subjects.moveSession');
    expect(moveCalls.length, 'чат перенесён дважды').toBe(2);
    // id на сервере: первое создание — srv-1 («Работа»), второе — srv-2 («Семья»)
    expect(moveCalls[0].args, 'первое создание не перенесло чат в свою тему').toEqual(['p-sub', 's-h', { subjectId: 'srv-1' }]);
    expect(moveCalls[1].args, 'чат не перенесён во вторую тему').toEqual(['p-sub', 's-h', { subjectId: 'srv-2' }]);
    act(() => { root.unmount(); });
  });

  it('M2-B3д-4 · К3: ответ replace уходит владельцу (onSubjectsChanged)', async () => {
    const project = { id: 'p-sub', name: 'Проект тем', subjectRegistry: [] } as unknown as Project;
    apiImpl.set('projects.subjects.replace', () => [{ id: 'srv-1', name: 'Работа', order: 0 }]);
    apiImpl.set('projects.subjects.moveSession', (_pid: string, _sid: string, bodyArg: unknown) => {
      const b = bodyArg as { subjectId?: string | null };
      return { ...session, projectId: 'p-sub', subjectId: b.subjectId ?? null, subjectSource: 'human' };
    });
    const changed: { id: string }[][] = [];
    const { root, container } = mount(createElement(ChatHeaderBar, {
      ...base, project, session: { ...session, projectId: 'p-sub' } as Session,
      onSubjectsChanged: (fresh: { id: string }[]) => changed.push(fresh),
    } as never));
    openOverflow(container);
    clickNode(buttonWithText(body(), 'Тема')!, { stopPropagation: () => {} });
    const input = walk(body(), n => n.nodeName === 'INPUT')[0];
    expect(input, 'поле новой темы в выборе').toBeTruthy();
    act(() => {
      (reactProps(input) as Record<string, (e: { target: { value: string } }) => void>)
        .onChange({ target: { value: 'Работа' } });
    });
    const createBtn = buttonsUnder(body()).find(b => textNodes(b).join('') === 'Создать');
    expect(createBtn, 'кнопка «Создать» в выборе').toBeTruthy();
    clickNode(createBtn!, { stopPropagation: () => {} });
    for (let i = 0; i < 4; i++) await act(async () => {});
    expect(changed.length, 'ответ replace не передан владельцу').toBe(1);
    expect(changed[0].map(s => s.id), 'владельцу ушёл не серверный реестр').toEqual(['srv-1']);
    act(() => { root.unmount(); });
  });
});
