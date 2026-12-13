// M2-E1 · сторожа мобильного хоста ЛИЧНОГО чата (разрез 63897123 §2, пути 6,8,9,10):
//
// 1) hubGate по каждому входу шторки: при 0 и ≥1 сообщениях — один вход «Панели»
//    и один слой; состав набора = K1 (личный резолвер: files/chatContext, без
//    проектных ключей); запрет (ключ вне набора) даёт 0 открытий и 0 запросов тел;
//    неразрешённый проект личным чатом не считается (кнопки и шторки нет).
//    Мутация: снять проверку ключа события в копии → кейсы запрета краснеют.
// 2) возврат (K5): уход личного чата к списку выдаёт ОДИН билет — id, источник
//    hub, область personal (из сессии), фильтр списка, якорь и смещение; текст
//    только в drafts.ts; плашка — показ чужого билета 0, потребление однократное.
// 3) hubRace: двойной тап — один переход по ключу чата и один билет; позднее
//    измерение A после ухода за B не текущее (сверка поколения); отказ списка —
//    ошибка показана, ввод сохранён, необработанного отказа нет.
//    Мутация: снять сверку поколения в копии chatReturn → кейс «поздний A» красный.
// 4) десктоп 1280: prop onOpenPanels не передаётся, шторки нет, REVEAL идёт
//    прежним десктопным путём — состав правой зоны не двигается.
//
// Тела панелей — ТЕСТОВЫЕ стабы (задача E1: «с тестовыми телами, без ожидания
// W1»): фиксируется проводка хоста (какие тела запрошены, какие ключи допущены),
// живые тела — W1L/W1C и сквозная приёмка Q0. Гарнизон — как у ChatsPage.hubScope.

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import type { Session } from '../types';
import type { MobilePanelEntry } from './workspace/mobilePanels';

// ── localStorage / sessionStorage: их читают модули при импорте (drafts,
//    chatFilters, chatReadState), до кода теста — как в sheetNav ──
const { store, sstore } = vi.hoisted(() => {
  const store = new Map<string, string>();
  const sstore = new Map<string, string>();
  (globalThis as unknown as { localStorage: Storage }).localStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => { store.set(k, String(v)); },
    removeItem: (k: string) => { store.delete(k); },
    clear: () => store.clear(),
    key: () => null,
    get length() { return store.size; },
  } as Storage;
  (globalThis as unknown as { sessionStorage: Storage }).sessionStorage = {
    getItem: (k: string) => sstore.get(k) ?? null,
    setItem: (k: string, v: string) => { sstore.set(k, String(v)); },
    removeItem: (k: string) => { sstore.delete(k); },
    clear: () => sstore.clear(),
    key: () => null,
    get length() { return sstore.size; },
  } as Storage;
  return { store, sstore };
});

// ── управляемая раскладка и счётчики nav ──
const m = vi.hoisted(() => {
  const listChats = vi.fn(async () => [] as unknown[]);
  const navPush = vi.fn();
  const navReplace = vi.fn();
  return { listChats, navPush, navReplace, mobile: { value: true } };
});

// ── тестовые тела (K2 «с тестовыми телами»): ChatPanel-стаб пишет props хоста
//    и рисует ленту с якорями и кнопки «Панели»/«назад»; тела личных панелей
//    пишут факт запроса (сколько раз тело запрошено — «запросы панели») ──
const stubs = vi.hoisted(() => ({
  chatPanel: null as Record<string, unknown> | null,
  files: 0,
  context: 0,
}));
vi.mock('../components/ChatPanel', async () => {
  const React = await import('react');
  return {
    __esModule: true,
    ChatPanel: (p: Record<string, any>) => {
      stubs.chatPanel = p;
      return React.createElement('div', { 'data-testid': 'chat-panel-stub', 'data-session': p.session?.id ?? null }, [
        // Лента-обманка: скролл-контейнер и записи с data-feed-index — замер
        // билета (якорь/смещение) работает по тому же контракту DOM, что у ChatPanel
        React.createElement('div', { key: 'feed', 'data-selection-scope': 'chat' }, [
          React.createElement('div', { key: '0', 'data-feed-index': '0' }, 'реплика 1'),
          React.createElement('div', { key: '1', 'data-feed-index': '1' }, 'реплика 2'),
        ]),
        React.createElement('button', { key: 'back', 'data-testid': 'chat-back', onClick: () => p.onBack?.() }, 'Назад'),
        p.onOpenPanels
          ? React.createElement('button', { key: 'panels', 'data-testid': 'chat-panels', 'aria-label': 'Панели', onClick: () => p.onOpenPanels() }, 'Панели')
          : null,
      ]);
    },
  };
});
vi.mock('../features/files/PersonalFilesPanel', async () => {
  const React = await import('react');
  return {
    __esModule: true,
    PersonalFilesPanel: (p: { sessionId: string }) => {
      stubs.files++;
      return React.createElement('div', { 'data-testid': 'files-stub', 'data-session': p.sessionId });
    },
  };
});
vi.mock('../components/generation/ContextPanelHost', async () => {
  const React = await import('react');
  return {
    __esModule: true,
    ContextPanelHost: () => {
      stubs.context++;
      return React.createElement('div', { 'data-testid': 'context-stub' });
    },
  };
});

vi.mock('../lib/signalr', () => {
  const sub = () => () => { };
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

vi.mock('../lib/breakpoints', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/breakpoints')>();
  return {
    ...actual,
    useIsMobile: () => m.mobile.value,
    useWindowWidth: () => (m.mobile.value ? 360 : 1280),
  };
});

vi.mock('../lib/nav', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../lib/nav')>();
  return {
    ...orig,
    getNav: () => ({ screen: 'chats', chatId: null }),
    navPush: m.navPush,
    navReplace: m.navReplace,
  };
});

// api: сторожится список чатов; tasks.featuresIndex — правильная пустая форма
// (ChatCard читает index.chats; [] ронял бы featureOf на строках списка)
function makeApiProxy(): unknown {
  const target = function () { return Promise.resolve([]); };
  return new Proxy(target, {
    get: (_t, prop) => {
      if (prop === Symbol.toPrimitive) return () => '';
      if (prop === 'then') return undefined;
      if (prop === 'chats') {
        return new Proxy({}, { get: (_c, p) => (p === 'list' ? m.listChats : makeApiProxy()) });
      }
      if (prop === 'tasks') {
        return new Proxy({}, {
          get: (_c, p) => {
            if (p === 'featuresIndex') return () => Promise.resolve({ features: [], chats: {} });
            if (p === 'listAll') return () => Promise.resolve([]);
            if (p === 'boardColumns') return () => Promise.resolve(null);
            return makeApiProxy();
          },
        });
      }
      return makeApiProxy();
    },
    apply: () => Promise.resolve([]),
  });
}
vi.mock('../lib/api', () => ({ api: makeApiProxy() }));

// Слот workspace-panel-def: вклад «Локальные модели» задаётся тестом (K1:
// доступность вклада входит в состав набора)
const slotDefs = vi.hoisted(() => ({ v: [] as unknown[] }));
vi.mock('../lib/subsystems/registry', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../lib/subsystems/registry')>();
  return { ...orig, useSlot: () => slotDefs.v };
});

vi.mock('../features/localModel/useLocalModelWatcher', () => ({ useLocalModelWatcher: () => { } }));

const { installFakeDom, mount, uninstallFakeDom, findNodeByAttr, reactProps, textNodes } = await import(
  '../components/chat/__tests__/fakeDom'
);
const { ChatsPage } = await import('./ChatsPage');
const { REVEAL_PANEL_EVENT } = await import('../lib/subsystems/registry');
const { resolveMobilePanels, mobileRailKeys, mobileSheetHostActive } = await import(
  './workspace/mobilePanels'
);
const { __test: sheetStore } = await import('../lib/panelSheetState');
const { __test: returnStore, findReturnTicket, isTicketCurrent, consumeReturnTicket, listReturnTickets } = await import(
  '../lib/chatReturn'
);
const drafts = await import('../lib/drafts');
const chipMod = await import('../components/chat/ReturnToChatChip');

// ── фикстуры ──
const chatA = {
  id: 'chatA', name: 'Личный А', mode: 'default', status: 'finished', messageCount: 0,
  createdByUserId: 'u1', createdAt: '2026-12-01T10:00:00Z', updatedAt: '2026-12-01T10:00:00Z', origin: 'manual',
} as unknown as Session;
const chatB = {
  id: 'chatB', name: 'Личный Б', mode: 'default', status: 'finished', messageCount: 2,
  createdByUserId: 'u1', createdAt: '2026-12-01T11:00:00Z', updatedAt: '2026-12-01T11:00:00Z', origin: 'manual',
} as unknown as Session;
const chatC = {
  id: 'chatC', name: 'Личный В', mode: 'default', status: 'finished', messageCount: 1,
  createdByUserId: 'u1', createdAt: '2026-12-01T12:00:00Z', updatedAt: '2026-12-01T12:00:00Z', origin: 'manual',
} as unknown as Session;
// Чат с проектом: неразрешённый проект личным чатом не считается (E2 — маршрут)
const chatP = {
  id: 'chatP', name: 'Проектный Г', projectId: 'p1', projectName: 'Проект', mode: 'auto',
  status: 'finished', messageCount: 1, createdByUserId: 'u1',
  createdAt: '2026-12-01T13:00:00Z', updatedAt: '2026-12-01T13:00:00Z', origin: 'manual',
} as unknown as Session;

const AUTH_USER = { id: 'u1', role: 'user', name: 'user' } as never;
const AUTH_ADMIN = { id: 'u1', role: 'admin', name: 'admin' } as never;

// ── хелперы DOM (узлы — FNode фейкового DOM; типы any, как у соседних тестов) ──
/* eslint-disable @typescript-eslint/no-explicit-any */
async function flush(): Promise<void> {
  await act(async () => { await new Promise(r => setTimeout(r, 0)); });
}
function doc(): any { return (globalThis as any).document; }
function win(): any { return (globalThis as any).window; }
// Агрегированный текст узла: у FNode textContent — только собственное значение,
// текст детей не поднимается, поэтому собираем текстовые листья сами
function textOf(x: any): string {
  if (x.nodeType === 3) return x.nodeValue ?? '';
  let out = '';
  for (const c of x.childNodes ?? []) out += textOf(c);
  return out;
}

// Кликабельный узел: reactProps.onClick и текст, содержащий подстроку
function clickByContain(container: any, part: string): boolean {
  let done = false;
  const walk = (x: any): void => {
    if (done) return;
    if (x.nodeType === 1) {
      const rp = reactProps(x);
      const t = textOf(x);
      if (rp?.onClick && t.includes(part)) {
        act(() => { (rp.onClick as (e?: unknown) => void)({ currentTarget: x, preventDefault() { }, stopPropagation() { } }); });
        done = true;
        return;
      }
    }
    for (const c of x.childNodes) walk(c);
  };
  walk(container);
  return done;
}
function clickByTestId(container: any, testId: string): boolean {
  const n = findNodeByAttr(container, 'data-testid', testId);
  if (!n) return false;
  const rp = reactProps(n);
  act(() => { (rp?.onClick as ((e?: unknown) => void) | undefined)?.({ currentTarget: n }); });
  return true;
}
function dialogsInBody(): any[] {
  const out: any[] = [];
  const walk = (x: any): void => {
    if (x.nodeType === 1 && x.getAttribute('role') === 'dialog') out.push(x);
    for (const c of x.childNodes) walk(c);
  };
  walk(doc().body);
  return out;
}
function reveal(key: string, sessionId?: string): void {
  act(() => {
    win().dispatchEvent(new CustomEvent(REVEAL_PANEL_EVENT, { detail: { key, sessionId } }));
  });
}
// Все заголовки строк каталога «Все панели»: PressableArea — div role="button"
// с onClick и inline-style (мин height 48)
function collectRows(body: any): Array<{ text: string; style?: Record<string, string> }> {
  const out: Array<{ text: string; style?: Record<string, string> }> = [];
  const walk = (x: any): void => {
    if (x.nodeType === 1 && x.getAttribute('role') === 'button' && reactProps(x)?.onClick) {
      const t = textOf(x).trim();
      if (t) out.push({ text: t, style: x.style });
    }
    for (const c of (x.childNodes ?? [])) walk(c);
  };
  walk(body);
  return out;
}
function catalogTitles(body: any): string[] {
  return collectRows(body).map(r => r.text);
}

let liveRoot: { unmount: () => void } | null = null;

async function mountChats(openId: string | null, auth: never = AUTH_USER, list?: unknown[] | Error) {
  // Предыдущий монтаж снимаем: два живых хоста давали бы два слоя и две подписки
  act(() => { liveRoot?.unmount(); });
  liveRoot = null;
  if (openId) store.set('cc_open_chat', openId);
  else store.delete('cc_open_chat');
  m.listChats.mockImplementation(async () => {
    const v = list ?? [chatA, chatB, chatC, chatP];
    // Отказ списка: тест передаёт Error — первичная загрузка падает
    if (v instanceof Error) throw v;
    return v;
  });
  const { root, container } = mount(
    createElement(ChatsPage, { auth, onLogout: () => { }, onHubTab: () => { } }),
  );
  liveRoot = root;
  await flush();
  return { root, container };
}

beforeEach(() => {
  installFakeDom();
  // Десктопная ветка (IslandScaffold/PanelZone/centerOffset) заводит
  // ResizeObserver/IntersectionObserver/rAF — в node их нет
  vi.stubGlobal('ResizeObserver', class { observe() { } unobserve() { } disconnect() { } });
  vi.stubGlobal('IntersectionObserver', class { observe() { } unobserve() { } disconnect() { } });
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => setTimeout(() => cb(0), 0) as unknown as number);
  vi.stubGlobal('cancelAnimationFrame', (id: number) => clearTimeout(id as unknown as ReturnType<typeof setTimeout>));
  store.clear();
  sstore.clear();
  stubs.chatPanel = null;
  stubs.files = 0;
  stubs.context = 0;
  slotDefs.v = [];
  returnStore.clearAll();
  sheetStore.store.clear();
  drafts.setDraft('chatA', '');
  drafts.setDraft('chatB', '');
  m.navPush.mockClear();
  m.navReplace.mockClear();
  m.mobile.value = true;
  // documentElement пишет десктопный PanelZone (CSS-переменные FAB): в фейковом
  // DOM поле не инициализировано — создаём, иначе effect правит null.style
  const d = doc();
  if (!d.documentElement) d.documentElement = d.createElement('html');
  const b = d.body;
  while (b.firstChild) b.removeChild(b.firstChild);
});

afterEach(() => {
  act(() => { liveRoot?.unmount(); });
  liveRoot = null;
  vi.unstubAllGlobals();
});
afterAll(() => { uninstallFakeDom(); });
// ── 1. hubGate: входы шторки, состав = K1, запрет ──
describe('M2-E1 · hubGate мобильной шторки личного чата', () => {
  it('пустой личный чат (0 сообщений): один вход «Панели» и один слой, состав = K1', async () => {
    const { container } = await mountChats('chatA');
    // Вход есть даже до первой отправки: гейта по messageCount у мобильной
    // шторки нет (пустой чат — путь 8 разреза, E1)
    expect(stubs.chatPanel, 'ChatPanel смонтирован').not.toBeNull();
    expect(typeof stubs.chatPanel!.onOpenPanels, 'проп onOpenPanels передан — кнопка «Панели» в шапке').toBe('function');
    // Ровно одна кнопка входа
    expect(findNodeByAttr(container, 'data-testid', 'chat-panels')).not.toBeNull();
    expect(clickByTestId(container, 'chat-panels'), 'тап по «Панели»').toBe(true);
    await flush();
    // ОДИН слой: шторка — единственный диалог в дереве
    expect(dialogsInBody()).toHaveLength(1);
    // Состав набора = K1: дефолтная панель «Файлы» (тело запрошено один раз)
    expect(stubs.files).toBe(1);
    expect(findNodeByAttr(doc().body, 'data-testid', 'files-stub')).not.toBeNull();
    // Рельса личная: Файлы, Контекст + каталог; проектных мест нет
    const railKeys = mobileRailKeys({ kind: 'personal', session: chatA, isAdmin: false }, [
      { key: 'files' }, { key: 'chatContext' },
    ] as MobilePanelEntry[]);
    expect(railKeys).toEqual(['files', 'chatContext']);
    expect(findNodeByAttr(doc().body, 'aria-label', 'Файлы')).not.toBeNull();
    expect(findNodeByAttr(doc().body, 'aria-label', 'Контекст')).not.toBeNull();
    expect(findNodeByAttr(doc().body, 'aria-label', 'Все панели')).not.toBeNull();
    // Цель рельсы ≥40 на 360 (каркас Г: IconButton isMobile)
    const railBtn = findNodeByAttr(doc().body, 'aria-label', 'Файлы')!;
    expect(parseFloat(String((railBtn.style as Record<string, string>).width ?? '0'))).toBeGreaterThanOrEqual(40);
  });

  it('личный чат с сообщениями (≥1): тот же один вход и один слой', async () => {
    const { container } = await mountChats('chatB');
    expect(typeof stubs.chatPanel!.onOpenPanels, 'вход есть и после первого ответа').toBe('function');
    expect(clickByTestId(container, 'chat-panels')).toBe(true);
    await flush();
    expect(dialogsInBody()).toHaveLength(1);
    expect(stubs.files).toBe(1);
  });

  it('каталог «Все панели»: только личные ключи, проектных записей 0; строки ≥48', async () => {
    const { container } = await mountChats('chatA');
    expect(clickByTestId(container, 'chat-panels')).toBe(true);
    await flush();
    // Пятая кнопка рельса — каталог
    const allBtn = findNodeByAttr(doc().body, 'aria-label', 'Все панели');
    expect(allBtn).not.toBeNull();
    act(() => {
      (reactProps(allBtn!)?.onClick as ((e?: unknown) => void) | undefined)?.({ currentTarget: allBtn });
    });
    await flush();
    const titles = catalogTitles(doc().body);
    // Группы каталога — заголовки групп тоже проходят; ключевое: личные панели есть
    expect(titles.some(t => t.includes('Файлы'))).toBe(true);
    expect(titles.some(t => t.includes('Контекст'))).toBe(true);
    // Проектных записей в личном каталоге 0
    for (const forbidden of ['Задачи', 'Изменения', 'Команда', 'Заметки', 'Документы']) {
      expect(titles.some(t => t.includes(forbidden)), `ключ «${forbidden}» — проектный, в личном каталоге не появится`).toBe(false);
    }
    // Строки каталога — не ниже 48 (цель тапа на 360)
    const rows = collectRows(doc().body);
    expect(rows.length, 'строки каталога найдены').toBeGreaterThan(0);
    for (const r of rows) {
      expect(parseFloat(String(r.style?.minHeight ?? '0')), `строка «${r.text}» ≥48`).toBeGreaterThanOrEqual(48);
    }
  });

  it('запрет: ключ вне набора (REVEAL tasks/notes/team) — 0 открытий и 0 запросов тел', async () => {
    await mountChats('chatA');
    for (const key of ['tasks', 'notes', 'team', 'changes', 'knowledge']) {
      reveal(key);
      await flush();
      expect(dialogsInBody(), `ключ ${key} — слой не открыт`).toHaveLength(0);
    }
    // 0 запросов панели: ни одно тело не смонтировано
    expect(stubs.files).toBe(0);
    expect(stubs.context).toBe(0);
  });

  it('запрошенная разрешённая панель появляется по событию (путь 9/10): chatContext — один слой', async () => {
    await mountChats('chatA');
    reveal('chatContext');
    await flush();
    expect(dialogsInBody()).toHaveLength(1);
    expect(stubs.context).toBe(1);
    expect(stubs.files).toBe(0);
  });

  it('REVEAL с сессией другого чата — слой не поднимается (запрос чужого чата)', async () => {
    await mountChats('chatA');
    reveal('chatContext', 'chatB');
    await flush();
    expect(dialogsInBody()).toHaveLength(0);
    expect(stubs.context).toBe(0);
  });

  it('неразрешённый проект личным чатом не считается: у чата с projectId нет входа и шторки', async () => {
    const { container } = await mountChats('chatP');
    // Кнопка «Панели» не передаётся (маршрут проектного чата из хаба — E2)
    expect(stubs.chatPanel!.onOpenPanels, 'onOpenPanels не передан').toBeUndefined();
    expect(findNodeByAttr(container, 'data-testid', 'chat-panels')).toBeNull();
    // REVEAL той же панелью личную шторку не открывает
    reveal('chatContext');
    reveal('files');
    await flush();
    expect(dialogsInBody()).toHaveLength(0);
    expect(stubs.files).toBe(0);
    expect(stubs.context).toBe(0);
  });

  it('K6: пока мобильный хост смонтирован, показ ведёт его шторка (флаг хоста)', async () => {
    await mountChats('chatA');
    expect(mobileSheetHostActive(), 'флаг поднят на.mobile').toBe(true);
    act(() => { liveRoot?.unmount(); });
    liveRoot = null;
    expect(mobileSheetHostActive(), 'флаг снят после размонтирования').toBe(false);
  });

  it('состав набора: localModel входит админу при доступном вкладе, у пользователя — нет', async () => {
    const deps = { isSubsystemEnabled: () => true, defAvailable: () => true };
    const adminKeys = resolveMobilePanels({ kind: 'personal', session: chatA, isAdmin: true }, deps).map(e => e.key);
    const userKeys = resolveMobilePanels({ kind: 'personal', session: chatA, isAdmin: false }, deps).map(e => e.key);
    expect(adminKeys).toContain('localModel');
    expect(userKeys).not.toContain('localModel');
    // Проектных ключей нет ни у кого
    for (const k of [...adminKeys, ...userKeys]) {
      expect(['files', 'chatContext', 'plan', 'agents', 'context', 'localModel', 'personal-sound']).toContain(k);
    }
    // Хост: админ со доступным вкладом видит «Локальные модели» в каталоге
    slotDefs.v = [{ name: 'localModel', render: null, action: { isAvailable: () => true } }];
    const { container } = await mountChats('chatA', AUTH_ADMIN);
    expect(clickByTestId(container, 'chat-panels')).toBe(true);
    await flush();
    const allBtn = findNodeByAttr(doc().body, 'aria-label', 'Все панели')!;
    act(() => {
      (reactProps(allBtn)?.onClick as ((e?: unknown) => void) | undefined)?.({ currentTarget: allBtn });
    });
    await flush();
    // Заголовок вклада — «Ферма» (panelCatalog: localModel.title)
    expect(catalogTitles(doc().body).some(t => t.includes('Ферма'))).toBe(true);
    // Тот же слот у пользователя: вклада нет в наборе (chatPanelDefAllowed)
    slotDefs.v = [{ name: 'localModel', render: null, action: { isAvailable: () => true } }];
    const userKeysHost = resolveMobilePanels(
      { kind: 'personal', session: chatA, isAdmin: false },
      { isSubsystemEnabled: () => true, defAvailable: () => true },
    ).map(e => e.key);
    expect(userKeysHost).not.toContain('localModel');
  });
});

// ── 2. возврат (K5): билет ухода, плашка, однократное потребление ──
describe('M2-E1 · возврат в личный чат (K5)', () => {
  // Лента-обманка стаба: скролл-контейнер с заданным смещением
  function setFeedScroll(container: unknown, top: number): void {
    const scroller = findNodeByAttr(container as never, 'data-selection-scope', 'chat');
    expect(scroller, 'лента-обманка в DOM').not.toBeNull();
    (scroller as unknown as Record<string, unknown>).scrollTop = top;
  }

  it('уход к списку: один билет — id, источник hub, область personal, фильтр, якорь и смещение; текст только в drafts.ts', async () => {
    store.set('cc_chat_filters:global', JSON.stringify({ search: 'маршрут' }));
    drafts.setDraft('chatA', 'А если пойдём от причала?');
    const { container } = await mountChats('chatA');
    setFeedScroll(container, 120);
    expect(clickByTestId(container, 'chat-back'), 'тап «назад»').toBe(true);
    await flush();
    const t = findReturnTicket('chatA');
    expect(t, 'билет выдан').not.toBeNull();
    expect(t!.sessionId).toBe('chatA');
    expect(t!.scope, 'область из сессии: personal').toBe('personal');
    expect(t!.source, 'источник сохранён: hub').toBe('hub');
    expect(t!.listFilter, 'фильтр списка-источника').toBe('маршрут');
    // Якорь — верхний видимый [data-feed-index] (в фейковом DOM геометрия нулевая —
    // первая запись), смещение — scrollTop ленты
    expect(t!.anchorMessageId).toMatch(/^\d+$/);
    expect(t!.scrollOffset).toBe(120);
    // Текст черновика в билете НЕ хранится — только в drafts.ts
    expect(JSON.stringify(t)).not.toContain('причал');
    expect(drafts.getDraft('chatA'), 'черновик не потерян').toBe('А если пойдём от причала?');
  });

  it('уход к списку и вход другим чатом: билет один — прежнему чату', async () => {
    const { container } = await mountChats('chatA');
    expect(clickByTestId(container, 'chat-back'), 'уход к списку').toBe(true);
    await flush();
    // Из списка — одиночный тап по строке chatB: билет уходит ПРИ УХОДЕ (уже
    // записан), сам выбор чата нового билета не создаёт (activeId к моменту
    // selectChat пуст)
    expect(clickByContain(container, 'Личный Б')).toBe(true);
    await flush();
    expect(listReturnTickets(), 'один билет на уход').toHaveLength(1);
    expect(listReturnTickets()[0].sessionId).toBe('chatA');
    expect((stubs.chatPanel as unknown as { session: Session }).session.id, 'открыт chatB').toBe('chatB');
  });

  it('возврат в чат и плашка: тот же id; потребление однократное; чужая плашка — 0', async () => {
    drafts.setDraft('chatA', 'А если пойдём от причала?');
    const { container } = await mountChats('chatA');
    expect(clickByTestId(container, 'chat-back')).toBe(true);
    await flush();
    const t = findReturnTicket('chatA')!;
    // Хозяин-хост билет не гасит: гасит потребитель (useChatScroll, K5/S1)
    await mountChats('chatA');
    expect(findReturnTicket('chatA'), 'билет жив до потребления').not.toBeNull();

    // Плашка по живому билету: тап-цель ≥40, подпись про недописанную реплику
    const chipHost = doc().createElement('div');
    doc().body.appendChild(chipHost);
    const chipRoot = (await import('react-dom/client')).createRoot(chipHost);
    await act(async () => {
      chipRoot.render(createElement(chipMod.ReturnToChatChip, { sessionId: 'chatA', onReturn: () => { } }));
    });
    const chip = findNodeByAttr(chipHost, 'data-testid', 'return-to-chat-chip');
    expect(chip, 'плашка показана при живом билете').not.toBeNull();
    expect(parseFloat(String((chip as unknown as { style: Record<string, string> }).style.minHeight)))
      .toBeGreaterThanOrEqual(40);
    // Чужая плашка: билет чужой сессии не показывается
    const otherHost = doc().createElement('div');
    doc().body.appendChild(otherHost);
    const otherRoot = (await import('react-dom/client')).createRoot(otherHost);
    await act(async () => {
      otherRoot.render(createElement(chipMod.ReturnToChatChip, { sessionId: 'chatOTHER', onReturn: () => { } }));
    });
    expect(findNodeByAttr(otherHost, 'data-testid', 'return-to-chat-chip'), 'чужой плашки нет').toBeNull();

    // Потребление однократное: первое — true, второе — false; после — плашки нет
    expect(consumeReturnTicket(t)).toBe(true);
    expect(consumeReturnTicket(t), 'повторное потребление — 0').toBe(false);
    expect(findReturnTicket('chatA'), 'билет погашен').toBeNull();
    await act(async () => { chipRoot.render(createElement(chipMod.ReturnToChatChip, { sessionId: 'chatA', onReturn: () => { } })); });
    expect(findNodeByAttr(chipHost, 'data-testid', 'return-to-chat-chip'), 'без билета нет плашки').toBeNull();
    act(() => { chipRoot.unmount(); otherRoot.unmount(); });
  });

  it('K4: сохранённая сессионная панель не переносится в другой чат', async () => {
    const { container } = await mountChats('chatA');
    // Открываем chatContext (сессионный ключ — пишется с чатом)
    reveal('chatContext');
    await flush();
    expect(stubs.context).toBe(1);
    // Уход к списку и вход другим чатом: сохранённый ключ chatContext(с chatA)
    // в чате chatB не разрешён — откат на первый разрешённый («Файлы»)
    expect(clickByTestId(container, 'chat-back')).toBe(true);
    await flush();
    const second = await mountChats('chatB');
    expect(clickByTestId(second.container, 'chat-panels')).toBe(true);
    await flush();
    expect(stubs.files, 'откат на первый разрешённый').toBe(1);
    expect(stubs.context, 'чужая сессионная панель не восстановлена').toBe(1);
  });
});

// ── 3. hubRace: двойной тап, позднее измерение, отказ ──
describe('M2-E1 · hubRace', () => {
  it('двойной канал по чату: один переход по ключу чата, без второго билета', async () => {
    await mountChats('chatA');
    const w = win();
    // Двойной диспатч канала открытия (уведомление + проактивная персона):
    // первый — переход с билетом ухода, второй — no-op по ключу чата
    act(() => {
      w.dispatchEvent(new CustomEvent('cc-open-chat', { detail: { chatId: 'chatB' } }));
    });
    await flush();
    expect(m.navPush, 'переход один').toHaveBeenCalledTimes(1);
    expect(listReturnTickets(), 'билет один — от ухода из chatA').toHaveLength(1);
    expect(listReturnTickets()[0].sessionId).toBe('chatA');
    m.navPush.mockClear();
    act(() => {
      w.dispatchEvent(new CustomEvent('cc-open-chat', { detail: { chatId: 'chatB' } }));
      w.dispatchEvent(new CustomEvent('cc-open-chat', { detail: { chatId: 'chatB' } }));
    });
    await flush();
    expect(m.navPush, 'повторный канал по тому же чату — без перехода').toHaveBeenCalledTimes(0);
    expect(listReturnTickets(), 'билетов не добавилось').toHaveLength(1);
  });

  it('поздний A не меняет B: старое измерение после нового ухода не текущее', async () => {
    const { container } = await mountChats('chatA');
    // Уход A → билет tA; вход в B; уход B → билет tB (тот же ключ personal)
    expect(clickByTestId(container, 'chat-back')).toBe(true);
    await flush();
    const tA = findReturnTicket('chatA')!;
    expect(clickByContain(container, 'Личный Б'), 'строка chatB в списке').toBe(true);
    await flush();
    expect(clickByTestId(container, 'chat-back'), 'уход из B').toBe(true);
    await flush();
    // Позднее применение tA отбрасывается поколением: current — только tB
    expect(isTicketCurrent(tA), 'старое измерение A не текущее').toBe(false);
    const all = listReturnTickets();
    expect(all).toHaveLength(1);
    expect(isTicketCurrent(all[0])).toBe(true);
    expect(all[0].sessionId, 'побеждает последний уход').toBe('chatB');
    expect(findReturnTicket('chatA'), 'билет A перезаписан уходом B').toBeNull();
  });

  it('отказ списка: ошибка показана, ввод сохранён, необработанного отказа нет', async () => {
    drafts.setDraft('chatA', 'А если пойдём от причала?');
    const { container } = await mountChats(null, AUTH_USER, new Error('сеть'));
    await flush();
    // Плитка ошибки — ошибка показана, а не глотается
    expect(textNodes(container).some(t => (t ?? '').includes('Список чатов не загрузился')),
      'плитка ошибки показана').toBe(true);
    expect(textNodes(container).some(t => (t ?? '').includes('овторить')),
      'с путём повторить').toBe(true);
    // Ввод (черновик) при отказе не потерян
    expect(drafts.getDraft('chatA')).toBe('А если пойдём от причала?');
    // Повтор: список восстанавливается
    m.listChats.mockImplementation(async () => [chatA, chatB, chatC, chatP]);
    expect(clickByContain(container, 'овторить'), 'тап «Повторить»').toBe(true);
    await flush();
    expect(textNodes(container).some(t => (t ?? '').includes('Список чатов не загрузился')),
      'после повтора ошибка снята').toBe(false);
    // Необработанного отказа нет: прогон теста = доказательство (vitest роняет ход)
  });
});

// ── 4. десктоп 1280: зоны не двигаются ──
describe('M2-E1 · десктоп 1280 без изменений', () => {
  it('onOpenPanels не передаётся, шторки нет, REVEAL идёт прежним путём', async () => {
    m.mobile.value = false;
    await mountChats('chatB');
    // Десктопная ветка: мобильной кнопки у ChatPanel нет
    expect(stubs.chatPanel!.onOpenPanels, 'десктоп: onOpenPanels не передан').toBeUndefined();
    // REVEAL на десктопе не поднимает мобильную шторку и не падает
    reveal('chatContext');
    reveal('tasks');
    await flush();
    expect(dialogsInBody()).toHaveLength(0);
    // Состава правой зоны не трогаем: десктопная ветка рендерится прежней
    expect(findNodeByAttr(doc().body, 'role', 'dialog')).toBeNull();
  });
});