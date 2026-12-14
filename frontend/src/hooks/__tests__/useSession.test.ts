/* eslint-disable react-hooks/rules-of-hooks --
   Хук здесь гоняется вне React: модуль react замокан мини-раннером ниже, порядок
   вызова хуков и жизненный цикл эффектов держит openChat. */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { ChatItem, Me } from '../../types';

// Тесты гонки «снапшот истории → вход в SignalR-группу» и залипания isWaiting
// при переключении между чатами. Гоняется НАСТОЯЩИЙ useSession: react, lib/api и
// lib/signalr замоканы, поэтому joinAndLoadHistory/reloadHistory работают как в бою.

// --- Мини-раннер React-хуков (окружение node: ни jsdom, ни testing-library нет) ---
// Держит слоты useEffect с их deps: повторный render с теми же deps эффект не
// перезапускает — значит render() можно звать как «прочитать текущее состояние».
const rt = vi.hoisted(() => {
  interface Slot { deps?: unknown[]; cleanup?: (() => void) | void }
  interface Host { slots: Slot[]; i: number }
  const state = { current: null as Host | null };

  const sameDeps = (a?: unknown[], b?: unknown[]) =>
    !!a && !!b && a.length === b.length && a.every((d, k) => Object.is(d, b[k]));

  return {
    state,
    useEffect(effect: () => (() => void) | void, deps?: unknown[]) {
      const host = state.current;
      if (!host) return; // вызов вне render — эффектов нет
      const slot = host.slots[host.i++];
      if (slot && sameDeps(slot.deps, deps)) return;
      slot?.cleanup?.();
      host.slots[host.i - 1] = { deps, cleanup: effect() };
    },
  };
});

vi.mock('react', () => ({
  useState: (init: unknown) => [typeof init === 'function' ? (init as () => unknown)() : init, () => { }],
  useCallback: (fn: unknown) => fn,
  useMemo: (fn: () => unknown) => fn(),
  useRef: (v: unknown) => ({ current: v }),
  useEffect: rt.useEffect,
  useSyncExternalStore: (_sub: unknown, get: () => unknown) => get(),
}));

// --- Моки транспорта: история по REST и хаб SignalR ---

const m = vi.hoisted(() => ({
  getHistory: vi.fn<(sid: string) => Promise<unknown[]>>(async () => []),
  // Докачка по курсору (B5). По умолчанию сервер «старый»: отвечает плоским массивом из
  // getHistory — прежние тесты идут как раньше; тесты курсора переопределяют ответ конвертом.
  // onBytes — колбэк веса ответа (как в настоящей api): тест, проверяющий вес, сам его зовёт
  getHistoryTail: vi.fn<(sid: string, q: { after: number; fp?: string }, onBytes?: (n: number) => void) => Promise<unknown>>(async () => []),
  // Разнесение ручек хвоста (К9a, дефект 30a7ded3): ребёнок с проектным чатом обязан
  // идти в разрешённую /chats, взрослый — в проектную. Оба делегата зовут getHistoryTail —
  // ответы и счётчики существующих тестов не меняются; новые тесты считают сами ручки.
  chatsTail: vi.fn<(sid: string, q: { after: number; fp?: string }, onBytes?: (n: number) => void) => Promise<unknown>>(
    (sid: string, q: { after: number; fp?: string }, onBytes?: (n: number) => void) => m.getHistoryTail(sid, q, onBytes)),
  sessionsTail: vi.fn<(projectId: string, sid: string, q: { after: number; fp?: string }, onBytes?: (n: number) => void) => Promise<unknown>>(
    (_projectId: string, sid: string, q: { after: number; fp?: string }, onBytes?: (n: number) => void) => m.getHistoryTail(sid, q, onBytes)),
  joinSession: vi.fn<(sid: string) => Promise<void>>(async () => { }),
  leaveSession: vi.fn<(sid: string) => Promise<void>>(async () => { }),
  sendMessage: vi.fn<() => Promise<'started' | 'queued' | 'queued-preempted' | 'refused'>>(async () => 'started'),
  preemptForPending: vi.fn<(sid: string, messageId?: string) => Promise<void>>(async () => { }),
  // Обработчики сообщений хаба — через них тест играет роль сервера
  messageHandlers: [] as Array<(msg: unknown) => void>,
  // Обработчики восстановления соединения — тест играет реконнект хаба
  reconnectHandlers: [] as Array<() => Promise<void> | void>,
}));

// Стаб document: окружение node, а реконсиляция по фокусу вешается на visibilitychange.
// Ставим ДО импорта useSession — обработчик регистрируется один раз при первом вызове хука.
const visibilityHandlers: Array<() => void> = [];
(globalThis as unknown as { document: unknown }).document = {
  visibilityState: 'visible',
  addEventListener: (type: string, h: () => void) => {
    if (type === 'visibilitychange') visibilityHandlers.push(h);
  },
};

vi.mock('../../lib/api', () => ({
  api: {
    chats: {
      getHistory: (sid: string) => m.getHistory(sid),
      getHistoryTail: m.chatsTail,
    },
    sessions: {
      getHistory: (_projectId: string, sid: string) => m.getHistory(sid),
      getHistoryTail: m.sessionsTail,
      cancelPending: vi.fn(async () => { }),
      preemptForPending: (sid: string, messageId?: string) => m.preemptForPending(sid, messageId),
    },
  },
}));

// URL-тесты перебоя (F1a): настоящий sessionsApi строит путь сам, а request из
// lib/offline за stub'ан — путь ловится как есть. importOriginal сохраняет OfflineError
// и readStoredUserId для остальной обвязки (defaultPersona); сам request в этих тестах
// не зовётся: api-слой хука замоканный выше.
const { preemptUrlCalls, meUserId } = vi.hoisted(() => ({
  preemptUrlCalls: [] as Array<{ url: string; options?: Record<string, unknown> }>,
  // «Мой» владелец в хранилище (LS-2, сверка unconfirmed): по умолчанию null —
  // ровно то же, что возвращает настоящий readStoredUserId в окружении node
  // (хранилища нет), прежние тесты идут как прежде; LS-2-тесты выставляют value
  meUserId: { value: null as string | null },
}));
vi.mock('../../lib/offline', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/offline')>();
  return {
    ...actual,
    readStoredUserId: () => meUserId.value,
    request: (url: string, options?: Record<string, unknown>) => {
      preemptUrlCalls.push({ url, options });
      return Promise.resolve(undefined);
    },
  };
});

// Спай тостов (F1d): отказ 403 на «Прервать и отправить» обязан быть показан —
// тест считает вызовы; в остальных ветках тост не зовётся
const toastMock = vi.hoisted(() => vi.fn());
vi.mock('../../lib/toast', () => ({ showToast: toastMock }));

vi.mock('../../lib/signalr', () => ({
  joinSession: (sid: string) => m.joinSession(sid),
  joinProject: vi.fn(async () => { }),
  leaveSession: (sid: string) => m.leaveSession(sid),
  onMessage: (h: (msg: unknown) => void) => { m.messageHandlers.push(h); return () => { }; },
  onReconnected: (h: () => Promise<void> | void) => { m.reconnectHandlers.push(h); return () => { }; },
  sendMessage: (...args: unknown[]) => m.sendMessage(...(args as [])),
  respondPermission: vi.fn(async () => { }),
  interruptSession: vi.fn(async () => { }),
  compactSession: vi.fn(async () => { }),
  answerQuestion: vi.fn(async () => { }),
  respondPlan: vi.fn(async () => { }),
  respondTeamPlan: vi.fn(async () => { }),
  respondTeamEscalation: vi.fn(async () => { }),
  setMode: vi.fn(async () => { }),
}));

const { useSession, waitDiag, warmSession, noteCompanionSwitchIn, __test } = await import('../useSession');
// Настоящий api-слой сессий — для URL-тестов перебоя (request у него stub'ан выше)
// eslint-disable-next-line module/no-cross-feature-import -- у sessions нет публичного index.ts (баррел заведётся отдельно); тот же приём, что в lib/api.ts:37
const { sessionsApi } = await import('../../features/sessions/api');
const { toolLiveness } = await import('../../lib/toolTiming');
const { normalizeHistory, initialChatState } = await import('../../lib/chatReducer');
// Стор «я» (lib/defaultPersona) — настоящий: выбор ручки истории (К9a) читает getMeSnapshot
const { clearMe, setMeFromServer } = await import('../../lib/defaultPersona');

// Сервер шлёт статус в сессию (в т.ч. replay в ответ на JoinSession)
const emitStatus = (sid: string, status: string) =>
  m.messageHandlers.forEach(h => h({ type: 'status_changed', sessionId: sid, status }));

// --- Хелперы ---

// Стор useSession живёт на уровне модуля и переживает тесты — у каждого свой sid
let _sid = 0;
const nextSid = () => `sess_${++_sid}`;

// Открытие чата: монтируем «компонент» с хуком. render() — чтение текущего
// состояния без перезапуска эффекта, unmount() — уход в другой чат.
// isGroup — признак группового чата, как его передаёт ChatPanel (третий аргумент хука)
function openChat(sid: string, projectId?: string, isGroup?: boolean) {
  const host = { slots: [] as Array<{ deps?: unknown[]; cleanup?: (() => void) | void }>, i: 0 };
  const render = () => {
    host.i = 0;
    rt.state.current = host;
    try { return useSession(sid, projectId, isGroup); }
    finally { rt.state.current = null; }
  };
  return { first: render(), render, unmount: () => { for (const s of host.slots) s?.cleanup?.(); } };
}

// Прокрутка микро- и макрозадач: цепочка «история → join → снапшот после join»
const flush = async () => { for (let i = 0; i < 6; i++) await new Promise(r => setTimeout(r, 0)); }

// Переждать окно ожидания входа в группу (JOIN_WAIT_MS в useSession) — для случаев,
// когда join намеренно подвешен и история должна сниматься не дожидаясь его
const waitPastJoinWindow = async () => { await new Promise(r => setTimeout(r, 500)); await flush(); }

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((r, j) => { resolve = r; reject = j; });
  return { promise, resolve, reject };
}

// Сырые записи истории (как отдаёт сервер) — normalizeHistory приводит их к ChatItem
const user = (text: string) => ({ kind: 'user_message', text });
const text = (t: string) => ({ kind: 'text', text: t });
const result = () => ({ kind: 'result', subtype: 'success', durationMs: 10, numTurns: 1 });
const falCost = () => ({ kind: 'fal_cost', requestId: 'r1', costUsd: 0.01 });
const errorItem = () => ({ kind: 'error', text: 'сорвалось' });

const DONE_TURN = [user('первый'), text('ответ 1'), result()];

// Чат с завершённым ходом, из которого отправили сообщение и ушли в другой чат:
// isWaiting=true, в группе SignalR нас больше нет — ровно та ситуация, где конец
// хода пролетает мимо клиента.
async function leaveMidTurn(sid: string) {
  m.getHistory.mockResolvedValue([...DONE_TURN]);
  const chat = openChat(sid);
  await flush();
  await chat.first.send('второй');
  expect(chat.render().isWaiting).toBe(true);
  chat.unmount();
  expect(chat.render().isJoined).toBe(false);
}

beforeEach(() => {
  // Снимок «я» — модульный стор: без сброса детство протекло бы в следующий кейс
  clearMe(); // взрослый по умолчанию: прежние тесты идут взрослым путём
  meUserId.value = null; // владелец в хранилище (LS-2) — без протечки между тестами
  m.chatsTail.mockClear();
  m.sessionsTail.mockClear();
  m.getHistory.mockReset();
  m.getHistory.mockResolvedValue([]);
  m.getHistoryTail.mockReset();
  m.getHistoryTail.mockImplementation((sid: string) => m.getHistory(sid));
  m.joinSession.mockReset();
  m.joinSession.mockResolvedValue(undefined);
  m.leaveSession.mockClear();
  m.sendMessage.mockClear();
  m.sendMessage.mockResolvedValue('started');
  // Счётчик вызовов перебоя — в глобальном сбросе: тесты двойного клика считают вызовы
  m.preemptForPending.mockClear();
  toastMock.mockClear();
});

describe('useSession: реконсиляция isWaiting с серверным статусом', () => {
  // Сколько раз переспрашивали статус ИМЕННО этой сессии (чужие чаты из соседних тестов
  // могут висеть в модульном сторе — считаем адресно)
  const joinsFor = (sid: string) => m.joinSession.mock.calls.filter(c => c[0] === sid).length;

  let warn: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.useFakeTimers();
    warn = vi.spyOn(console, 'warn').mockImplementation(() => { });
  });
  afterEach(() => {
    vi.useRealTimers();
    warn.mockRestore();
  });

  // Прокрутка цепочки промисов на фейковых таймерах
  const tick = async () => { for (let i = 0; i < 6; i++) await vi.advanceTimersByTimeAsync(1); };

  it('залипший isWaiting снимается по replay-статусу, который принёс poll', async () => {
    const sid = nextSid();
    const chat = openChat(sid);
    await tick();
    await chat.first.send('привет');
    expect(chat.render().isWaiting).toBe(true);

    // Ход давно кончился, но result до клиента не доехал
    const before = joinsFor(sid);
    const mismatchesBefore = waitDiag.mismatches;
    await vi.advanceTimersByTimeAsync(25_000);
    expect(joinsFor(sid)).toBe(before + 1); // poll переспросил статус

    emitStatus(sid, 'active');              // replay от сервера
    expect(chat.render().isWaiting).toBe(false);
    expect(waitDiag.mismatches).toBe(mismatchesBefore + 1);
    expect(waitDiag.last).toMatchObject({ sid, client: true, server: 'active' });

    chat.unmount();
  });

  it('poll гаснет после снятия флага и не переспрашивает дальше', async () => {
    const sid = nextSid();
    const chat = openChat(sid);
    await tick();
    await chat.first.send('привет');

    await vi.advanceTimersByTimeAsync(25_000);
    expect(vi.getTimerCount()).toBe(1); // ход идёт — таймер один, рендеры его не плодят
    chat.render(); chat.render();
    expect(vi.getTimerCount()).toBe(1);

    emitStatus(sid, 'active');
    expect(chat.render().isWaiting).toBe(false);
    expect(vi.getTimerCount()).toBe(0); // флаг снят — таймер погашен сразу

    const after = joinsFor(sid);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(joinsFor(sid)).toBe(after); // занятых чатов не осталось — таймер погас

    chat.unmount();
  });

  it('закрытый чат не поллится, даже если у него висит isWaiting', async () => {
    const sid = nextSid();
    const chat = openChat(sid);
    await tick();
    await chat.first.send('привет');
    chat.unmount(); // ушли в другой чат, ход по данным клиента ещё идёт

    const before = joinsFor(sid);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(joinsFor(sid)).toBe(before);
  });

  it('возврат фокуса на вкладку ставит isWaiting, если ход на самом деле идёт', async () => {
    const sid = nextSid();
    const chat = openChat(sid);
    await tick();
    expect(chat.render().isWaiting).toBe(false); // событие working прошло мимо клиента

    const before = joinsFor(sid);
    const mismatchesBefore = waitDiag.mismatches;
    visibilityHandlers.forEach(h => h());
    expect(joinsFor(sid)).toBe(before + 1);

    emitStatus(sid, 'working');
    expect(chat.render().isWaiting).toBe(true);
    expect(waitDiag.mismatches).toBe(mismatchesBefore + 1);
    expect(waitDiag.last).toMatchObject({ sid, client: false, server: 'working' });

    // Совпадающий статус расхождением не считается
    visibilityHandlers.forEach(h => h());
    emitStatus(sid, 'working');
    expect(waitDiag.mismatches).toBe(mismatchesBefore + 1);

    chat.unmount();
  });
});

describe('useSession: возврат в чат после пропущенного конца хода', () => {
  it('result, пришедший пока мы были вне группы, снимает isWaiting и подтягивает ленту', async () => {
    const sid = nextSid();
    await leaveMidTurn(sid);

    // Ход завершился, пока чат был закрыт
    m.getHistory.mockResolvedValue([...DONE_TURN, user('второй'), text('ответ 2'), result()]);

    const back = openChat(sid);
    await flush();

    const st = back.render();
    expect(st.isWaiting).toBe(false);
    expect(st.items).toHaveLength(6);
    expect(st.items.at(-1)!.kind).toBe('result');
  });

  it('хвост истории не result/error (ход идёт) — isWaiting не сбрасывается', async () => {
    const sid = nextSid();
    await leaveMidTurn(sid);

    // Ход всё ещё идёт: сервер дописал реплику, но конца хода нет
    m.getHistory.mockResolvedValue([...DONE_TURN, user('второй'), text('печатаю…')]);

    const back = openChat(sid);
    await flush();

    const st = back.render();
    expect(st.isWaiting).toBe(true);
    expect(st.items).toHaveLength(5); // лента всё равно обновилась
  });

  it('error в хвосте — тоже конец хода, ожидание снимается', async () => {
    const sid = nextSid();
    await leaveMidTurn(sid);

    m.getHistory.mockResolvedValue([...DONE_TURN, user('второй'), errorItem()]);

    const back = openChat(sid);
    await flush();

    expect(back.render().isWaiting).toBe(false);
  });

  it('fal_cost, дописанный после result, не маскирует конец хода', async () => {
    const sid = nextSid();
    await leaveMidTurn(sid);

    m.getHistory.mockResolvedValue([...DONE_TURN, user('второй'), text('ответ 2'), result(), falCost()]);

    const back = openChat(sid);
    await flush();

    const st = back.render();
    expect(st.isWaiting).toBe(false);
    expect(st.items.at(-1)!.kind).toBe('fal_cost');
  });
});

describe('useSession: снапшот после входа в группу', () => {
  it('событие, попавшее в дыру «снимок снят — в группу ещё не вошли», подбирается вторым снапшотом', async () => {
    const sid = nextSid();
    await leaveMidTurn(sid);

    // Первый снапшот — ход ещё идёт (result не записан)
    const midTurn = [...DONE_TURN, user('второй'), text('печатаю…')];
    m.getHistory.mockResolvedValue(midTurn);

    // Вход в группу подвешен: пока он идёт, события сессии до клиента не доходят
    const join = deferred<void>();
    m.joinSession.mockReturnValueOnce(join.promise);

    const back = openChat(sid);
    // Ждём дольше JOIN_WAIT_MS: пока хаб не ответил, снимок берётся не дожидаясь его —
    // ровно так и возникает дыра, ради которой нужен повторный снимок после входа
    await waitPastJoinWindow();

    expect(back.render().isWaiting).toBe(true); // дыра: конец хода прошёл мимо
    // 1 — открытие чата до ухода (join успел, повторный снимок не нужен), 2 — снимок при возврате
    expect(m.getHistory).toHaveBeenCalledTimes(2);

    // Ход завершился ровно в окне между снимком и входом в группу
    m.getHistory.mockResolvedValue([...DONE_TURN, user('второй'), text('ответ 2'), result()]);
    join.resolve();
    await flush();

    const st = back.render();
    expect(m.getHistory).toHaveBeenCalledTimes(3); // 3 — снимок ПОСЛЕ входа в группу
    expect(st.isJoined).toBe(true);
    expect(st.isWaiting).toBe(false);
    expect(st.items.at(-1)!.kind).toBe('result');
  });

  it('снапшот после join не откатывает ленту назад, если сервер отстал от живой', async () => {
    const sid = nextSid();
    await leaveMidTurn(sid);

    const full = [...DONE_TURN, user('второй'), text('ответ 2'), result()];
    m.getHistory.mockResolvedValueOnce(full);      // снимок при возврате — полный
    m.getHistory.mockResolvedValue([...DONE_TURN]); // а снапшот после join отстал

    const back = openChat(sid);
    await flush();

    const st = back.render();
    expect(st.items).toHaveLength(6);
    expect(st.items.at(-1)!.kind).toBe('result');
  });
});

describe('useSession: карточка разрешения и подмена истории (F5)', () => {
  // Дефект «карточка разрешения пропадает после F5»: хаб реплеит permission_request
  // внутри JoinSession (SessionHub), карточка успевает лечь в ленту ДО снимка истории,
  // а в history.json её нет (не персистится) — подмена уносила её, и CLI ждал ответа
  // до таймаута. Ф5 (пустой стор → join → история новее) — тот же путь на master.
  it('реплеянная при join карточка переживает подмену серверной историей', async () => {
    const sid = nextSid();
    // Мок хаба реплеит карточку синхронно внутри JoinSession — ровно как SessionHub
    m.joinSession.mockImplementationOnce(async () => {
      m.messageHandlers.forEach(h => h({
        type: 'permission_request', sessionId: sid, requestId: 'perm-1', toolName: 'Bash', toolInput: { command: 'ls' },
      }));
    });
    // История: незаконченный ход (result нет) — сервер новее живой ленты, подмена происходит
    const raw = [user('делай'), text('работаю…')];
    m.getHistory.mockResolvedValue(raw);

    const chat = openChat(sid);
    await flush();

    const st = chat.render();
    // Итог — серверная история плюс перенесённая карточка с кнопками (resolved:false)
    expect(st.items).toHaveLength(raw.length + 1);
    expect(st.items.slice(0, raw.length)).toEqual(normalizeHistory(raw));
    const card = st.items.at(-1) as Extract<ChatItem, { kind: 'permission_request' }>;
    expect(card.kind).toBe('permission_request');
    expect(card.requestId).toBe('perm-1');
    expect(card.resolved).toBe(false);

    chat.unmount();
  });
});

describe('useSession: карточка переживает подмену в каждой ветке (F3-S3c)', () => {
  // Ревью R-F3-S3c: adoptServerHistory вызывается из четырёх веток подмены, а тест F5
  // покрывал только joinAndLoadHistory. Каждая ветка обязана нести карточку сама:
  // убираешь вызов в ветке — красный её собственный тест.
  const emitPerm = (sid: string) =>
    m.messageHandlers.forEach(h => h({
      type: 'permission_request', sessionId: sid, requestId: 'perm-1', toolName: 'Bash', toolInput: { command: 'ls' },
    }));
  const expectCarriedCard = (items: ChatItem[]) => {
    const card = items.at(-1);
    expect(card).toMatchObject({ kind: 'permission_request', requestId: 'perm-1', resolved: false });
  };

  it('reloadHistory (по реплею статуса «active»): карточка переживает подмену', async () => {
    const sid = nextSid();
    const chat = openChat(sid);
    await flush();

    await chat.first.send('делай'); // user_message в ленту, isWaiting=true
    emitPerm(sid); // хаб прислал карточку посреди хода (live-only, в истории её нет)
    expect(chat.render().items.some(i => i.kind === 'permission_request')).toBe(true);

    // Реплей статуса «active» при наличии зрителя зовёт перезагрузку истории
    // (useSession.ts:409); история с дозаписанным хвостом новее живой ленты → подмена
    m.getHistory.mockResolvedValue([user('делай'), text('работаю…')]);
    emitStatus(sid, 'active');
    await flush();

    expectCarriedCard(chat.render().items);
    chat.unmount();
  });

  it('реконнект: карточка переживает подмену', async () => {
    const sid = nextSid();
    const chat = openChat(sid);
    await flush();

    await chat.first.send('делай');
    emitPerm(sid);

    // Перебой связи и восстановление: ветка реконнекта перезаходит в группу и тянет
    // историю — сессия ждала на момент разрыва (wasWaiting, useSession.ts:333) → подмена
    m.getHistory.mockResolvedValue([user('делай'), text('работаю…')]);
    await m.reconnectHandlers[0]!();
    await flush();

    expectCarriedCard(chat.render().items);
    chat.unmount();
  });

  it('warmSession: карточка переживает подмену', async () => {
    const sid = nextSid();
    // Ветка пропускает чат, история которого ещё не снята (isHistoryLoading=true), —
    // с live-карточкой в ленте. Прогрев обязан пройти ту же подмену, что остальные
    // ветки (useSession.ts:508), и карточку сохранить, а не выбросить.
    __test._store.set(sid, {
      ...initialChatState(), isJoined: false, isHistoryLoading: true,
      items: [
        { kind: 'user_message', text: 'делай' },
        { kind: 'permission_request', requestId: 'perm-1', toolName: 'Bash', toolInput: { command: 'ls' }, resolved: false },
      ],
    });
    m.getHistory.mockResolvedValue([user('делай'), text('работаю…')]);

    warmSession(sid);
    await flush();

    expectCarriedCard(__test._store.get(sid)!.items);
  });
});

describe('useSession: второй наблюдатель уже присоединённого занятого чата', () => {
  it('открытие чата с isWaiting=true всё равно подтягивает историю (снята !isWaiting)', async () => {
    const sid = nextSid();
    m.getHistory.mockResolvedValue([...DONE_TURN]);
    const chat = openChat(sid);
    await flush();
    await chat.first.send('второй');
    expect(chat.render().isWaiting).toBe(true);
    expect(chat.render().isJoined).toBe(true);

    // Первый компонент (например ChatPanel) остаётся смонтированным — сессия не покидает
    // группу. Пока чат считался занятым, сервер дописал конец хода (карточка отчёта и т.п.).
    m.getHistory.mockResolvedValue([...DONE_TURN, user('второй'), text('ответ 2'), result()]);
    const before = m.getHistory.mock.calls.length;

    // Второй наблюдатель того же sessionId (ArtifactsPanel) монтируется, пока сессия уже joined.
    const second = openChat(sid);
    await flush();

    expect(m.getHistory.mock.calls.length).toBeGreaterThan(before);
    const st = second.render();
    expect(st.isWaiting).toBe(false);
    expect(st.items.at(-1)!.kind).toBe('result');

    chat.unmount();
    second.unmount();
  });
});

describe('useSession: членство в группе', () => {
  const joinsFor = (sid: string) => m.joinSession.mock.calls.filter(c => c[0] === sid).length;

  it('чат с упавшим первым join перезаходит в группу после реконнекта', async () => {
    const sid = nextSid();
    m.joinSession.mockRejectedValueOnce(new Error('офлайн'));

    const chat = openChat(sid);
    await flush();
    expect(chat.render().isJoined).toBe(false); // в группу не попали, повторов нет

    // Соединение восстановилось: сессию смотрят — перезаходим, хотя isJoined=false
    const before = joinsFor(sid);
    await m.reconnectHandlers[0]!();
    await flush();

    expect(joinsFor(sid)).toBe(before + 1);
    expect(chat.render().isJoined).toBe(true);

    chat.unmount();
  });

  it('реплей active в окне send не сбрасывает ожидание, после окна — сбрасывает', async () => {
    const sid = nextSid();
    const chat = openChat(sid);
    await flush();

    // Хаб реплеит статус на каждый JoinSession — тут «active», ход ещё не стартовал
    m.joinSession.mockImplementationOnce(async () => { emitStatus(sid, 'active'); });
    await chat.first.send('привет');
    expect(chat.render().isWaiting).toBe(true);

    // Окно отправки закрыто — статус снова управляет флагом
    emitStatus(sid, 'active');
    expect(chat.render().isWaiting).toBe(false);

    chat.unmount();
  });
});

describe('useSession: прерывание хода ради очереди', () => {
  // Сервер шлёт конец прогона (процесс убит — result по такому ходу не приходит)
  const emitExited = (sid: string) =>
    m.messageHandlers.forEach(h => h({ type: 'exited', sessionId: sid }));

  it('исход queued-preempted отмечает ход прерванным, а не аварийным', async () => {
    const sid = nextSid();
    const chat = openChat(sid);
    await flush();

    m.sendMessage.mockResolvedValueOnce('queued-preempted');
    await chat.first.send('не спрашивай, делай');

    // Отметка стоит ДО прихода exited — редьюсер не сочтёт смерть прогона аварией
    expect(chat.render().items.at(-1)).toEqual({ kind: 'interrupted', ts: expect.any(Number) });
    emitExited(sid);
    expect(chat.render().items.some(i => i.kind === 'session_ended')).toBe(false);

    chat.unmount();
  });

  it('exited, обогнавший ответ хаба, тоже не рисует ложную аварию', async () => {
    const sid = nextSid();
    const chat = openChat(sid);
    await flush();

    // Гонка: сервер убил ход и разослал exited раньше, чем вернул исход отправки
    m.sendMessage.mockImplementationOnce(async () => {
      emitExited(sid);
      return 'queued-preempted';
    });
    await chat.first.send('не спрашивай, делай');

    expect(chat.render().items.some(i => i.kind === 'session_ended')).toBe(false);
    expect(chat.render().items.filter(i => i.kind === 'interrupted')).toHaveLength(1);

    chat.unmount();
  });

  it('дельты, долетевшие после отметки, не возвращают ложную аварию', async () => {
    const sid = nextSid();
    const chat = openChat(sid);
    await flush();

    m.sendMessage.mockResolvedValueOnce('queued-preempted');
    await chat.first.send('не спрашивай, делай');

    // Текст, бывший в полёте на момент kill, долетает уже после отметки и снова
    // становится хвостом ленты — проверка «последний элемент interrupted» тут врала бы
    m.messageHandlers.forEach(h => h({ type: 'text_delta', sessionId: sid, text: 'хвост убитого хода' }));
    expect(chat.render().items.at(-1)?.kind).toBe('text');

    emitExited(sid);
    expect(chat.render().items.some(i => i.kind === 'session_ended')).toBe(false);

    chat.unmount();
  });

  it('отметка переживает замену ленты историей с сервера', async () => {
    const sid = nextSid();
    const chat = openChat(sid);
    await flush();

    m.sendMessage.mockResolvedValueOnce('queued-preempted');
    await chat.first.send('не спрашивай, делай');
    expect(chat.render().items.some(i => i.kind === 'interrupted')).toBe(true);

    // Блип связи внутри окна преемпта: история с сервера новее и заменяет ленту целиком,
    // а маркер «Прервано» live-only — в history его нет, из ленты он исчезает
    m.getHistory.mockResolvedValue([user('не спрашивай, делай'), text('хвост убитого хода')]);
    for (const h of m.reconnectHandlers) await h();
    await flush();
    expect(chat.render().items.some(i => i.kind === 'interrupted')).toBe(false);

    // Факт прерывания держится вне ленты — exited убитого хода не читается как авария
    emitExited(sid);
    expect(chat.render().items.some(i => i.kind === 'session_ended')).toBe(false);

    chat.unmount();
  });

  it('аварийный exited вне окна отправки по-прежнему виден как авария', async () => {
    const sid = nextSid();
    const chat = openChat(sid);
    await flush();

    await chat.first.send('обычное'); // 'started' по умолчанию — ход идёт
    emitExited(sid);

    expect(chat.render().items.some(i => i.kind === 'session_ended')).toBe(true);

    chat.unmount();
  });

  it('отказ перебоя снимает оптимистичную отметку', async () => {
    const sid = nextSid();
    const chat = openChat(sid);
    await flush();

    // 409: ход уже кончился сам либо чат залип без живого прогона — прерывания не было
    m.preemptForPending.mockRejectedValueOnce(new Error('409'));
    await chat.first.preemptForPending();

    expect(chat.render().items.some(i => i.kind === 'interrupted')).toBe(false);

    chat.unmount();
  });

  it('устаревший 409 already_delivered: отметка снята, флаг преемпта погашен', async () => {
    const sid = nextSid();
    const chat = openChat(sid);
    await flush();

    await chat.first.send('обычное'); // 'started' по умолчанию — ход идёт
    // 409 с машинным кодом (F1a): сервер при нём ничего не прерывал — снимаем и флаг,
    // и отметку. Лента при этом не «откатывается» вслепую: хвост мог уехать вперёд
    const conflict = Object.assign(new Error('уже доставлено'), { status: 409, body: { code: 'already_delivered' } });
    m.preemptForPending.mockRejectedValueOnce(conflict);
    await chat.first.preemptForPending('msg-1');

    expect(chat.render().items.some(i => i.kind === 'interrupted')).toBe(false);
    // Флаг погашен: голый exited больше не глушится и виден как авария
    emitExited(sid);
    expect(chat.render().items.some(i => i.kind === 'session_ended')).toBe(true);

    chat.unmount();
  });

  // F1d (Р1 сверки швов 812ee4dc): 403 — редактор, не автор идущего хода
  // (DenyTurnAuthor режет по автору хода, а не по роли в проекте): сервер ничего
  // не прерывал. Флаг обязан сняться — иначе голый exited текущего хода (реальная
  // авария) нарисовался бы как «Прервано»; отказ — показаться тостом, иначе он
  // прошёл бы молча: отметка мигнёт и исчезнет.
  it('403 перебоя: флаг снят, отказ показан тостом', async () => {
    const sid = nextSid();
    const chat = openChat(sid);
    await flush();

    await chat.first.send('обычное'); // 'started' по умолчанию — ход идёт
    const forbidden = Object.assign(new Error('Только автор чата'), { status: 403 });
    m.preemptForPending.mockRejectedValueOnce(forbidden);
    await chat.first.preemptForPending('msg-1');

    expect(chat.render().items.some(i => i.kind === 'interrupted')).toBe(false);
    expect(toastMock).toHaveBeenCalledWith('Прервать и отправить', 'Только автор чата', 'error');
    // Флаг погашен: голый exited больше не глушится и виден как авария
    emitExited(sid);
    expect(chat.render().items.some(i => i.kind === 'session_ended')).toBe(true);

    chat.unmount();
  });

  // 404 (сессия не найдена) — сервер тоже ничего не прерывал: флаг снимаем, как 409
  it('404 перебоя: флаг снят', async () => {
    const sid = nextSid();
    const chat = openChat(sid);
    await flush();

    await chat.first.send('обычное'); // 'started' по умолчанию — ход идёт
    const notFound = Object.assign(new Error('Не найдено'), { status: 404 });
    m.preemptForPending.mockRejectedValueOnce(notFound);
    await chat.first.preemptForPending('msg-1');

    expect(chat.render().items.some(i => i.kind === 'interrupted')).toBe(false);
    emitExited(sid);
    expect(chat.render().items.some(i => i.kind === 'session_ended')).toBe(true);

    chat.unmount();
  });

  // Хвост Глеба по F1a: ветка отката «хвост не interrupted» (useSession.ts, catch
  // preemptForPending) — устаревший 409, когда за время полёта запроса ход дошёл до
  // конца сам и в хвост лёг result. Срезать нужно ТОЛЬКО свою отметку: чужой хвост
  // (result) откат не трогает, оптимистичная отметка остаётся на месте.
  it('устаревший 409 при уехавшем вперёд хвосте: чужую запись откат не срезает', async () => {
    const sid = nextSid();
    const chat = openChat(sid);
    await flush();

    await chat.first.send('обычное'); // 'started' по умолчанию — ход идёт
    const gate = deferred<void>();
    m.preemptForPending.mockImplementationOnce(() => gate.promise);
    const inFlight = chat.first.preemptForPending('msg-1');
    // За время полёта ход дошёл до конца сам: result лёг в хвост ленты поверх отметки
    m.messageHandlers.forEach(h => h({ type: 'result', sessionId: sid, subtype: 'success', durationMs: 1, numTurns: 1 }));
    const conflict = Object.assign(new Error('уже доставлено'), { status: 409, body: { code: 'already_delivered' } });
    gate.reject(conflict);
    await inFlight;

    const items = chat.render().items;
    // Хвост — result: откат вслепую срезал бы его, ветка «хвост не interrupted» не покрыта
    expect(items[items.length - 1].kind).toBe('result');
    // Оптимистичная отметка на месте — она не хвост, откат её не трогает
    expect(items.filter(i => i.kind === 'interrupted')).toHaveLength(1);

    chat.unmount();
  });

  it('двойной клик: пока первый запрос в полёте, второй не отправляется', async () => {
    const sid = nextSid();
    const chat = openChat(sid);
    await flush();

    const gate = deferred<void>();
    m.preemptForPending.mockImplementationOnce(() => gate.promise);
    const first = chat.first.preemptForPending();
    // Второй вызов до ответа первого — замок по sessionId не пускает его дальше
    await chat.first.preemptForPending('msg-1');
    gate.resolve();
    await first;

    expect(m.preemptForPending).toHaveBeenCalledTimes(1);

    chat.unmount();
  });

  it('messageId доходит до вызова api; без id — как раньше', async () => {
    const sid = nextSid();
    const chat = openChat(sid);
    await flush();

    await chat.first.preemptForPending('msg 1');
    expect(m.preemptForPending).toHaveBeenCalledWith(sid, 'msg 1');

    await chat.first.preemptForPending();
    expect(m.preemptForPending).toHaveBeenLastCalledWith(sid, undefined);

    chat.unmount();
  });

  // URL-тесты на настоящем api-слое (request stub'ан): путь строит сам sessionsApi
  it('messageId доходит до URL; без messageId — URL прежний', async () => {
    preemptUrlCalls.length = 0;
    // request() получает путь без BASE ('/api' он дописывает сам) — id экранируется
    await sessionsApi.sessions.preemptForPending('s 1');
    expect(preemptUrlCalls[0].url).toBe('/sessions/s%201/pending/preempt');
    expect(preemptUrlCalls[0].options).toMatchObject({ method: 'POST' });

    await sessionsApi.sessions.preemptForPending('s1', 'msg/1');
    expect(preemptUrlCalls[1].url).toBe('/sessions/s1/pending/preempt?messageId=msg%2F1');
    expect(preemptUrlCalls[1].options).toMatchObject({ method: 'POST' });
  });
});

describe('useSession: отказ ДО приёма реплики (исход refused, контракт b49bb364)', () => {
  // Карточка отказа — то же событие error, что ляжет в историю: текст и canRetry несёт сервер
  const REFUSAL_TEXT = 'Ход детского чата запускает только его владелец-ребёнок';
  const emitRefusal = (sid: string) =>
    m.messageHandlers.forEach(h => h({ type: 'error', sessionId: sid, text: REFUSAL_TEXT, canRetry: false }));

  // Ровно одна серверная карточка и ни одного пользовательского баллона: отклонённой
  // реплики нет ни в ленте, ни в истории (ADR-041 И9′), и второй карточки об одном нет
  const expectOnlyRefusalCard = (items: ChatItem[]) => {
    expect(items.filter(i => i.kind === 'error')).toHaveLength(1);
    expect(items.at(-1)).toMatchObject({ kind: 'error', text: REFUSAL_TEXT, canRetry: false });
    expect(items.some(i => i.kind === 'user_message')).toBe(false);
  };

  it('ответ хаба раньше live-ошибки: ни баллона, ни своей ошибки — одна карточка', async () => {
    const sid = nextSid();
    const chat = openChat(sid);
    await flush();

    m.sendMessage.mockResolvedValueOnce('refused');
    await chat.first.send('пиши сюда');
    // До карточки сервера лента пуста: useSession не рисует оптимистичный баллон и не
    // добавляет локальную error поверх уже идущего отказа
    expect(chat.render().items.filter(i => i.kind === 'error' || i.kind === 'user_message')).toHaveLength(0);

    emitRefusal(sid);
    expectOnlyRefusalCard(chat.render().items);
    expect(chat.render().isWaiting).toBe(false); // флаг снимает редьюсер на этом же событии

    chat.unmount();
  });

  it('live-ошибка, обогнавшая ответ хаба: та же одна карточка, без баллона', async () => {
    const sid = nextSid();
    const chat = openChat(sid);
    await flush();

    // Гонка: сервер разослал отказ раньше, чем вернул исход отправки
    m.sendMessage.mockImplementationOnce(async () => { emitRefusal(sid); return 'refused'; });
    await chat.first.send('пиши сюда');

    expectOnlyRefusalCard(chat.render().items);
    expect(chat.render().isWaiting).toBe(false);

    chat.unmount();
  });

  it('после refused нечего повторять: баллона нет, а карточка — canRetry=false', async () => {
    const sid = nextSid();
    // Чат с завершённым ходом: в ленте ЕСТЬ предыдущая реплика. Именно её взял бы
    // «Повторить» (ChatPanel.tsx:1375 ищет последний user_message) вместо отклонённой —
    // поэтому отказ несёт canRetry=false, и кнопки под карточкой нет (см. ChatItemView.test)
    m.getHistory.mockResolvedValue([...DONE_TURN]);
    const chat = openChat(sid);
    await flush();

    m.sendMessage.mockResolvedValueOnce('refused');
    await chat.first.send('пиши сюда');
    emitRefusal(sid);

    const items = chat.render().items;
    expect(items.filter(i => i.kind === 'user_message')).toHaveLength(1); // только прежняя, из истории
    expect(items.at(-1)).toMatchObject({ kind: 'error', text: REFUSAL_TEXT, canRetry: false });
    expect(items.some(i => i.kind === 'error' && i.canRetry === true)).toBe(false);

    chat.unmount();
  });

  it('исход started по-прежнему рисует ровно один баллон (регрессия c3)', async () => {
    const sid = nextSid();
    const chat = openChat(sid);
    await flush();

    await chat.first.send('обычное'); // 'started' по умолчанию — ход идёт
    const items = chat.render().items;
    expect(items.filter(i => i.kind === 'user_message')).toHaveLength(1);
    expect(items.at(-1)).toMatchObject({ kind: 'user_message', text: 'обычное' });
    expect(chat.render().isWaiting).toBe(true);

    chat.unmount();
  });
});

describe('useSession: уточнение в идущий ход (mid-turn steering)', () => {
  it('уточнение в идущий ход не даёт pending-призрака', async () => {
    const sid = nextSid();
    // Сервер в середине хода: хвост истории — незавершённый tool_use (без result),
    // т.е. ход ещё идёт
    m.getHistory.mockResolvedValue([
      user('задание'), text('работаю…'), { kind: 'tool_use', id: 't1', name: 'Bash', input: { command: 'ls' } },
    ]);

    const chat = openChat(sid);
    await flush();

    // Статусный реплей сервера для занятой сессии — как SessionHub отвечает на Join
    emitStatus(sid, 'working');
    expect(chat.render().isWaiting).toBe(true);

    // Пользователь уточняет посреди хода. Сервер — и для steering, и для обычного
    // старта — отвечает существующим 'started' (контракт W1-FLAG); клиент рисует
    // ровно один оптимистичный баллон (useSession.send, ветка outcome === 'started').
    await chat.first.send('уточнение');

    const st = chat.render();
    // Ровно один баллон с текстом уточнения — второго с тем же текстом нет
    expect(st.items.filter(i => i.kind === 'user_message' && i.text === 'уточнение')).toHaveLength(1);
    // pending-призрака нет: 'started' не ставит сообщение в очередь
    expect(st.pending).toHaveLength(0);
    // Ход продолжается — isWaiting держится
    expect(st.isWaiting).toBe(true);

    chat.unmount();
  });
});

describe('useSession: «Стоп» на глазах', () => {
  it('живая отметка «прервано» несёт время — у оборванной карточки есть длительность', async () => {
    const sid = nextSid();
    // Ход идёт: Bash стартовал и результата не прислал
    m.getHistory.mockResolvedValue([user('в'), { kind: 'tool_use', id: 't1', name: 'Bash', input: {}, result: null }]);
    const chat = openChat(sid);
    await flush();

    const before = Date.now();
    chat.render().interrupt();
    const items = chat.render().items;

    // Без ts пометки toolLiveness не знает момента обрыва, и «прервано» до F5 шло без времени
    expect(items.at(-1)).toEqual({ kind: 'interrupted', ts: expect.any(Number) });
    const l = toolLiveness(items as Parameters<typeof toolLiveness>[0], false);
    expect(l.dead.has('t1')).toBe(true);
    expect(l.abortedAt?.get('t1')).toBeGreaterThanOrEqual(before);

    chat.unmount();
  });
});

describe('useSession: идемпотентность повторного снапшота', () => {
  it('та же история второй раз не меняет ленту и не запускает цикл перезагрузок', async () => {
    const sid = nextSid();
    const history = [...DONE_TURN];
    m.getHistory.mockResolvedValue(history);

    const chat = openChat(sid);
    await flush();

    const itemsAfterJoin: ChatItem[] = chat.render().items;
    expect(itemsAfterJoin).toHaveLength(3);
    // Один снимок: в группу вошли до его снятия, значит повторный не нужен
    expect(m.getHistory).toHaveBeenCalledTimes(1);

    // Возврат в уже присоединённый чат: второй снимок той же истории
    const again = openChat(sid);
    await flush();

    const st = again.render();
    expect(m.getHistory).toHaveBeenCalledTimes(2); // перезагрузки не размножаются
    expect(st.items).toBe(itemsAfterJoin);          // состояние не пересоздано
  });
});

describe('useSession: дедуп запросов истории (перф-2 F4)', () => {
  const historyCallsFor = () => m.getHistory.mock.calls.length;

  it('два наблюдателя одного чата при монтировании → один запрос истории', async () => {
    const sid = nextSid();
    const gate = deferred<unknown[]>();
    m.getHistory.mockReturnValue(gate.promise);

    const a = openChat(sid);
    await flush(); // join успел, история ещё летит
    const b = openChat(sid); // второй зритель (ArtifactsPanel) идёт в reloadHistory
    await flush();

    expect(historyCallsFor()).toBe(1);
    gate.resolve([...DONE_TURN]);
    await flush();
    expect(historyCallsFor()).toBe(1);
    expect(a.render().items).toHaveLength(3);

    a.unmount(); b.unmount();
  });

  it('повторное открытие чата → ровно один запрос (не ноль и не два)', async () => {
    const sid = nextSid();
    m.getHistory.mockResolvedValue([...DONE_TURN]);

    const first = openChat(sid);
    await flush();
    expect(historyCallsFor()).toBe(1);
    first.unmount();

    const again = openChat(sid);
    await flush();
    expect(historyCallsFor()).toBe(2); // первое открытие + одно повторное
    expect(again.render().items).toHaveLength(3);
    again.unmount();
  });

  it('replay active у смотримого чата подтягивает историю (лечит потерянные события)', async () => {
    const sid = nextSid();
    m.getHistory.mockResolvedValue([...DONE_TURN]);
    const chat = openChat(sid);
    await flush();
    expect(historyCallsFor()).toBe(1);

    emitStatus(sid, 'active');
    await flush();
    expect(historyCallsFor()).toBe(2);

    chat.unmount();
    emitStatus(sid, 'active'); // зрителей нет — историю не качаем
    await flush();
    expect(historyCallsFor()).toBe(2);
  });

  it('fresh-вызов во время летящего запроса → ровно два запроса, без цепочки', async () => {
    const sid = nextSid();
    // Вход в группу подвешен дольше окна ожидания: после снятия истории придёт fresh-снимок
    const join = deferred<void>();
    m.joinSession.mockReturnValueOnce(join.promise);
    m.getHistory.mockResolvedValue([...DONE_TURN]);

    const chat = openChat(sid);
    await waitPastJoinWindow();
    expect(historyCallsFor()).toBe(1); // снимок при открытии

    // Идёт обычная перезагрузка (replay active у смотримого чата) — запрос завис
    const gate = deferred<unknown[]>();
    m.getHistory.mockReturnValueOnce(gate.promise);
    emitStatus(sid, 'active');
    await flush();
    expect(historyCallsFor()).toBe(2);

    // Вход в группу состоялся: fresh-снимок не должен схлопнуться с уже летящим запросом
    join.resolve();
    await flush();
    expect(historyCallsFor()).toBe(2); // ждёт летящий, своего запроса ещё нет

    gate.resolve([...DONE_TURN]);
    await flush();
    expect(historyCallsFor()).toBe(3); // летящий + ровно один fresh после него
    await flush();
    expect(historyCallsFor()).toBe(3); // бесконечной цепочки нет

    chat.unmount();
  });

  it('конец хода (isWaiting=true) во время летящего снимка → fresh-снимок после него', async () => {
    const sid = nextSid();
    // Снимок при открытии подвешен: запрос истории летит, ход ещё не кончился
    const gate = deferred<unknown[]>();
    m.getHistory.mockReturnValue(gate.promise);

    const chat = openChat(sid);
    await flush();
    expect(historyCallsFor()).toBe(1); // снимок при открытии — в полёте

    // Ход ещё идёт: isWaiting=true, когда придёт его конец (replay active)
    await chat.first.send('в ход');
    expect(chat.render().isWaiting).toBe(true);

    // Конец хода: prev.isWaiting=true → fresh. Ждём летящий снимок, потом берём новый
    emitStatus(sid, 'active');
    await flush();
    expect(historyCallsFor()).toBe(1); // fresh ещё не стрелял — ждёт летящий

    gate.resolve([...DONE_TURN]);
    await flush();
    expect(historyCallsFor()).toBe(2); // летящий + ровно один fresh-снимок после него
    await flush();
    expect(historyCallsFor()).toBe(2); // бесконечной цепочки нет

    chat.unmount();
  });

  it('replay active у простаивающего чата (isWaiting=false) схлопывается с летящей загрузкой', async () => {
    const sid = nextSid();
    // Снимок при открытии подвешен: запрос истории летит, чат простаивает (isWaiting=false)
    const gate = deferred<unknown[]>();
    m.getHistory.mockReturnValue(gate.promise);

    const chat = openChat(sid);
    await flush();
    expect(historyCallsFor()).toBe(1); // снимок при открытии — в полёте

    // Чат простаивает: сообщения не отправляли, isWaiting=false
    expect(chat.render().isWaiting).toBe(false);

    // Replay active (открытие простаивающего чата): prev.isWaiting=false → не fresh,
    // схлопывается с уже летящей загрузкой открытия
    emitStatus(sid, 'active');
    await flush();
    expect(historyCallsFor()).toBe(1); // дополнительного fetch нет

    gate.resolve([...DONE_TURN]);
    await flush();
    expect(historyCallsFor()).toBe(1); // всё ещё один — схлопнулось
    await flush();
    expect(historyCallsFor()).toBe(1);

    chat.unmount();
  });
});

// Фейковый сервер: тот же оконный алгоритм, что ChatHistoryTail.Compute на бэке (W3 A1):
// якорь — последняя завершающая запись хода; отпечаток — слепок префикса до неё (здесь
// сам JSON префикса); start/total/cursor — окно ответа. reset с limit — хвостовая страница.
// Общий: его же использует describe про раннюю страницу (A3) ниже
type Rec = { kind: string; [k: string]: unknown };
type Q = { after: number; fp?: string; limit?: number; before?: number };
const MAX_LIMIT = 500; // backend ChatHistoryPaginator.MaxLimit
function serverTail(history: Rec[], q: Q) {
  let anchor = -1;
  history.forEach((r, i) => { if (r.kind === 'result' || r.kind === 'error' || r.kind === 'interrupted') anchor = i; });
  const fpOf = (i: number) => (i < 0 ? null : JSON.stringify(history.slice(0, i + 1)));
  const anchorFp = fpOf(anchor);
  const total = history.length;
  if (q.after < 0 || q.after >= total || fpOf(q.after) !== q.fp) {
    // Ранняя страница (A3): запрос без живого курсора. С fp — сверка текущего якоря:
    // не совпал — ниже reset; совпал или fp нет — страница [before-limit..before-1]
    if (q.before !== undefined && (q.fp === undefined || q.fp === anchorFp)) {
      const start = Math.max(0, q.before - Math.max(1, Math.min(q.limit ?? 100, MAX_LIMIT)));
      return { reset: false, messages: history.slice(start, q.before), anchorIndex: anchor, anchorFp, start, total, hasMore: start > 0, cursor: start > 0 ? start : null };
    }
    if (q.limit === undefined)
      return { reset: true, messages: [...history], anchorIndex: anchor, anchorFp, start: 0, total, hasMore: false, cursor: null as number | null };
    const start = Math.max(0, total - Math.max(1, Math.min(q.limit, MAX_LIMIT)));
    return { reset: true, messages: history.slice(start), anchorIndex: anchor, anchorFp, start, total, hasMore: start > 0, cursor: start > 0 ? start : null };
  }
  return { reset: false, messages: history.slice(q.after + 1), anchorIndex: anchor, anchorFp, start: q.after + 1, total, hasMore: q.after + 1 > 0, cursor: q.after + 1 };
}

describe('useSession: докачка истории по курсору (перф-2 B5)', () => {
  const toolRunning = (): Rec => ({ kind: 'tool_use', id: 't1', name: 'Bash', input: {}, result: null });
  const toolDone = (): Rec => ({ kind: 'tool_use', id: 't1', name: 'Bash', input: {}, result: 'ok', startedAt: 1, finishedAt: 2 });

  // Ходы чата: завершённый первый с инструментом, дальше второй — идущий и законченный
  const turn1 = (): Rec[] => [
    { kind: 'user_message', text: 'первый' }, toolDone(), { kind: 'text', text: 'ответ 1' },
    { kind: 'result', subtype: 'success', durationMs: 10, numTurns: 1 },
  ];
  const turn2Running = (): Rec[] => [{ kind: 'user_message', text: 'второй' }, { ...toolRunning(), id: 't2' }, { kind: 'text', text: 'печат' }];
  const turn2Done = (): Rec[] => [
    { kind: 'user_message', text: 'второй' }, { ...toolDone(), id: 't2' }, { kind: 'text', text: 'печатаю ответ' },
    { kind: 'result', subtype: 'success', durationMs: 20, numTurns: 2 },
  ];

  const queries = () => m.getHistoryTail.mock.calls.map(c => c[1]);

  async function reopen(prev: { unmount: () => void } | null, sid: string) {
    prev?.unmount();
    const chat = openChat(sid);
    await flush();
    return chat;
  }

  it('склеенная из хвостов лента равна полной загрузке на каждом шаге (инструменты и стрим)', async () => {
    const { normalizeHistory } = await import('../../lib/chatReducer');
    const sid = nextSid();
    let server: Rec[] = turn1();
    m.getHistoryTail.mockImplementation(async (_s, q) => serverTail(server, q));

    // 1. первая загрузка — начальный кадр after=-1&limit (W3 A2); история короче лимита —
    // окно совпадает с выдачей целиком
    let chat = await reopen(null, sid);
    expect(queries().at(-1)).toEqual({ after: -1, limit: 100 });
    expect(chat.render().items).toEqual(normalizeHistory(server));

    // 2. пришёл идущий ход: инструмент без результата и недописанный текст (хвост после якоря)
    server = [...turn1(), ...turn2Running()];
    chat = await reopen(chat, sid);
    expect(queries().at(-1)).toMatchObject({ after: 3 }); // курсор на result первого хода
    expect(chat.render().items).toEqual(normalizeHistory(server));

    // 3. ход завершился: tool_use переписан результатом, текст дописан — хвост после того же якоря
    server = [...turn1(), ...turn2Done()];
    chat = await reopen(chat, sid);
    expect(queries().at(-1)).toMatchObject({ after: 3 });
    expect(chat.render().items).toEqual(normalizeHistory(server));

    // 4. без изменений — курсор на конце, хвост пуст, лента та же
    const before = chat.render().items;
    chat = await reopen(chat, sid);
    expect(queries().at(-1)).toMatchObject({ after: 7 });
    expect(chat.render().items).toBe(before);
    chat.unmount();
  });

  it('несходящийся отпечаток → reset: лента заменяется полной историей сервера', async () => {
    const { normalizeHistory } = await import('../../lib/chatReducer');
    const sid = nextSid();
    let server: Rec[] = [...turn1(), ...turn2Done()];
    m.getHistoryTail.mockImplementation(async (_s, q) => serverTail(server, q));

    let chat = await reopen(null, sid);
    expect(chat.render().items).toEqual(normalizeHistory(server));

    // История переписана ДО курсора (правка, откат) и стала длиннее: префикс не совпадёт
    server = [{ kind: 'user_message', text: 'ПЕРЕПИСАНО' }, ...turn1().slice(1), ...turn2Done(), { kind: 'user_message', text: 'третий' }];
    chat = await reopen(chat, sid);
    expect(chat.render().items).toEqual(normalizeHistory(server));
    chat.unmount();
  });

  it('старый сервер (плоский массив) → полная загрузка, курсор не заводится', async () => {
    const sid = nextSid();
    m.getHistory.mockResolvedValue([...DONE_TURN]);

    let chat = await reopen(null, sid);
    chat = await reopen(chat, sid);

    expect(queries().every(q => q.after === -1)).toBe(true);
    expect(chat.render().items).toHaveLength(3);
    chat.unmount();
  });

  // W3 A2: смена deriveSpeakers относительно окна — сырых записей достаточно для
  // перенормировки локально, сервера не спрашиваем (хвостовой ответ префикса не несёт,
  // а просить ради этого весь файл — ровно то, что волна и убирает). Лента правится
  // без сверки «новее?»: старая проекция заведомо неверна, а по длине не отличается
  // (derive-разделители не в PERSISTED_KINDS).
  it('смена deriveSpeakers: перенормировка окна локально, без нового запроса к серверу', async () => {
    const sid = nextSid();
    // Групповая история: в обоих ходах разные говорящие
    const server: Rec[] = [
      user('привет'), { kind: 'text', text: 'ответ первой', personaId: 'p1' }, result(),
      user('а вторая?'), { kind: 'text', text: 'ответ второй', personaId: 'p2' }, result(),
    ];
    m.getHistoryTail.mockImplementation(async (_s, q) => serverTail(server, q));

    // 1. Открытие как обычный чат: нормализация без разделителей, курсор с old-флагом
    let chat = await reopen(null, sid);
    expect(chat.render().items.some(it => it.kind === 'companion_switched')).toBe(false);
    const callsBefore = m.getHistoryTail.mock.calls.length;

    // 2. Чат стал групповым (добавили участника): открытие с isGroup=true
    chat.unmount();
    chat = openChat(sid, undefined, true);
    await flush();
    expect(m.getHistoryTail.mock.calls.length).toBe(callsBefore); // ни одного нового запроса
    expect(chat.render().items).toEqual(normalizeHistory(server, { deriveSpeakers: true }));
    chat.unmount();

    // 3. Обратная смена — тоже локально: проекция без разделителей, окно цело
    chat.unmount();
    chat = openChat(sid, undefined, false);
    await flush();
    expect(m.getHistoryTail.mock.calls.length).toBe(callsBefore);
    expect(chat.render().items).toEqual(normalizeHistory(server));
    chat.unmount();
  });

  // H4: ответ применяется по поколению курсора. Модель: пока запрос в полёте, здесь уже
  // применён ответ новой загрузки (курсор и лента заменены) — поздний снимок не обязан
  // править ленту и откатывать курсор к старому якорю. Точная формулировка источника
  // «новой загрузки» (X-3, R-L3): полёты одного sid в этом экземпляре схлопываются
  // _historyInFlight (параллельного fetch нет), поэтому курсор здесь заменяет не второй
  // полёт, а применение ответа ПОСЛЕДОВАТЕЛЬНОЙ загрузки: loadHistoryOnce(fresh) цепляет
  // свой запрос после летящего (useSession.ts:150-151), и пока он летит, предыдущий
  // ответ уже применён — «новее» бывает от своего же экземпляра. Кейс моделирует
  // состояние напрямую: подменяет курсор и ленту в модульном сторе, пока gate держит
  // старый ответ.
  it('поздний ответ после более свежего: не затирает ленту и не откатывает курсор', async () => {
    const { _store, _cursors } = __test;
    const sid = nextSid();
    const server = [...turn1()];
    m.getHistoryTail.mockImplementation(async (_s, q) => serverTail(server, q));

    // 1. Открытие: полная загрузка → курсор и лента
    const chat = await reopen(null, sid);
    const stale = _cursors.get(sid)!;

    // 2. Новый снимок «в полёте» (replay active у смотримого чата)
    const gate = deferred<unknown>();
    m.getHistoryTail.mockReturnValue(gate.promise);
    emitStatus(sid, 'active');
    await flush();
    expect(queries().at(-1)).toMatchObject({ after: 3 }); // страховка: запрос — хвост от старого курсора

    // 3. Пока он летел, здесь применён ответ НОВОЙ загрузки: курсор и лента заменены
    const newerCursor = { ...stale, anchorFp: 'newer-fp' };
    _cursors.set(sid, newerCursor);
    const newerItems = normalizeHistory([...server, user('новый'), text('короткий'), result()]);
    _store.set(sid, { ..._store.get(sid)!, items: newerItems });

    // 4. Приходит поздний ответ старого запроса — с более длинным текстом: без проверки
    // поколения он winning по сверке и заменил бы свежую ленту, а курсор откатил бы к старому якорю
    gate.resolve({ reset: false, messages: [user('второй'), text('очень длинный старый хвост'), result()], anchorIndex: 7, anchorFp: 'old-fp' });
    await flush();

    expect(_store.get(sid).items).toBe(newerItems);
    expect(_cursors.get(sid)).toBe(newerCursor);
    chat.unmount();
  });

  // H4: перенос нерешённых карточек разрешения (adoptServerHistory) работает и на ленте,
  // собранной из курсора: хвостовая склейка не уносит живую карточку
  it('нерешённая карточка разрешения переживает хвостовую склейку', async () => {
    const sid = nextSid();
    let server: Rec[] = [...DONE_TURN, user('второй'), text('делаю')]; // середина хода, якорь — первый ход
    m.getHistoryTail.mockImplementation(async (_s, q) => serverTail(server, q));

    const chat = await reopen(null, sid);
    // Сервер спросил разрешение — карточка в живой ленте (live-only, в историю не пишется)
    m.messageHandlers.forEach(h => h({ type: 'permission_request', sessionId: sid, requestId: 'perm-1', toolName: 'Bash', toolInput: { command: 'ls' } }));
    expect(chat.render().items.some(it => it.kind === 'permission_request' && it.requestId === 'perm-1')).toBe(true);

    // Сервер дописал хвост (ход ещё идёт: терминальной записи нет), фоновая перезагрузка
    // подменяет ленту историей — нерешённая карточка обязана пережить adopt
    server = [...DONE_TURN, user('второй'), text('делаю'), { kind: 'tool_use', id: 't1', name: 'Bash', input: { command: 'ls' } }];
    emitStatus(sid, 'active');
    await flush();

    const cards = chat.render().items.filter(it => it.kind === 'permission_request');
    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({ requestId: 'perm-1', resolved: false });
    chat.unmount();
  });

  // W3 A2, холодный контракт: начальный кадр авторитетен — он заменяет ленту без сверки
  // «новее?». Без этого окно проигрывает сверку по длине живой ленте с дельтами и лента
  // остаётся с устаревшими (после якоря перезаписанными сервером) записями.
  it('initial без курсора (холодный кадр): подмена без сверки, окно короче живой ленты', async () => {
    const { _cursors } = __test;
    const sid = nextSid();
    const server: Rec[] = [...turn1()];
    m.getHistoryTail.mockImplementation(async (_s, q) => serverTail(server, q));

    const chat = await reopen(null, sid);
    expect(chat.render().items).toEqual(normalizeHistory(server)); // страховка: окно = вся короткая история

    // Живая лента ушла вперёд по live-дельтам (состояние посреди хода: карточки,
    // новый текстовый блок) — она длиннее серверного окна
    m.messageHandlers.forEach(h => h({ type: 'tool_use', sessionId: sid, id: 'x1', name: 'Bash', input: {} }));
    m.messageHandlers.forEach(h => h({ type: 'tool_use', sessionId: sid, id: 'x2', name: 'Read', input: {} }));
    m.messageHandlers.forEach(h => h({ type: 'text_delta', sessionId: sid, text: 'новый блок' }));
    const live = chat.render().items;
    expect(live.length).toBeGreaterThan(server.length); // страховка: живая лента длиннее окна

    // Курсор снят (так делает выселение/оболочка): следующая загрузка — начальный кадр
    _cursors.delete(sid);
    emitStatus(sid, 'active'); // фоновая перезагрузка смотримого чата
    await flush();

    // Авторитетная подмена: лента = окно, несмотря на длину живой
    expect(chat.render().items).toEqual(normalizeHistory(server));
    chat.unmount();
  });

  // W3 A2, конкурентность: live-дельты во время начального кадра. Дельты применяются к
  // ленте сразу и не делают ответ «устаревшим» (поколение мерится только курсором);
  // пришедший кадр перестраивает ленту окном (после якоря сервер — источник), а
  // live-only карточка разрешения — в середине хода — переносится adopt'ом.
  it('live text/tool во время initial: поздний кадр применён, карточка переживает подмену', async () => {
    const sid = nextSid();
    // Сервер в середине второго хода: первый завершён, второй записан частично
    const server: Rec[] = [...turn1(), user('второй'), text('печатает')];
    const gate = deferred<unknown>();
    m.getHistoryTail.mockImplementation(async (_s, q) => {
      if (q.after < 0) return gate.promise; // начальный кадр «в полёте»
      return serverTail(server, q);
    });

    const chat = openChat(sid);
    await flush();

    // Пока кадр в полёте, пришли live-дельты идущего хода: карточка инструмента и текст
    m.messageHandlers.forEach(h => h({ type: 'tool_use', sessionId: sid, id: 'x1', name: 'Bash', input: {} }));
    m.messageHandlers.forEach(h => h({ type: 'text_delta', sessionId: sid, text: 'печатает' }));
    m.messageHandlers.forEach(h => h({ type: 'permission_request', sessionId: sid, requestId: 'perm-2', toolName: 'Bash', toolInput: {} }));
    expect(chat.render().items.some(it => it.kind === 'tool_use' && it.id === 'x1')).toBe(true);

    // Приходит начальный кадр: он не отброшен из-за ушедшей вперёд живой ленты
    // (authoritative), окно — серверный состав; нерешённая карточка переносится
    gate.resolve(serverTail(server, { after: -1 }));
    await flush();

    const items = chat.render().items;
    expect(items).toEqual([...normalizeHistory(server), expect.objectContaining({ kind: 'permission_request', requestId: 'perm-2', resolved: false })]);
    chat.unmount();
  });

  // W3 A2, тёплый хвост: serverHistoryNewer сохранён. Живая лента с неперсистентной
  // карточкой и живой записью после якоря длиннее хвостового ответа — подмены нет,
  // live-only не теряются. (Мутация «сравнивать и тёплый хвост без сверки» — красный.)
  it('тёплый хвост: живая лента с live-only не подменяется более коротким ответом', async () => {
    const sid = nextSid();
    let server: Rec[] = [...DONE_TURN, user('второй'), text('делаю')]; // середина хода, якорь — первый ход
    m.getHistoryTail.mockImplementation(async (_s, q) => serverTail(server, q));

    const chat = await reopen(null, sid);
    m.messageHandlers.forEach(h => h({ type: 'permission_request', sessionId: sid, requestId: 'perm-3', toolName: 'Bash', toolInput: {} }));
    m.messageHandlers.forEach(h => h({ type: 'text_delta', sessionId: sid, text: ' и вот ещё живой хвост ответа' })); // живая дозапись после якоря
    const live = chat.render().items;
    expect(live.some(it => it.kind === 'permission_request' && it.requestId === 'perm-3')).toBe(true);

    // Сервер дописал только tool_use (без текста): его окно не новее живой ленты
    // (тот же счётный состав, живой последний текст длиннее серверного) — подмены нет,
    // live-only целы
    server = [...DONE_TURN, user('второй'), text('делаю'), { kind: 'tool_use', id: 't1', name: 'Bash', input: {} }];
    emitStatus(sid, 'active');
    await flush();

    expect(chat.render().items).toBe(live); // та же лента: сравнение не дало подмены
    expect(chat.render().items.some(it => it.kind === 'permission_request' && it.requestId === 'perm-3')).toBe(true);
    chat.unmount();
  });

  // Дефект «карточка маршрута появляется снова после каждого доклада исполнителя»: окно
  // последних записей (W3 A2) не содержит СТАРУЮ карточку закономерно — она в ранней
  // части истории. Перенос её в конец ленты при подмене (adoptServerHistory без учёта
  // оконности) возвращал фантомную копию после каждого доклада: штаб реагирует на доклад,
  // история перезагружается, подмена окном — и карточка «оживает» в конце ленты. Повтор
  // запускает плоский ответ истории (старая запись офлайн-кэша или старый сервер): курсор
  // снят, лента с карточкой живёт дальше; следующий начальный кадр — окно последних записей
  // без карточки — подменяет ленту, и перенос плодит фантом. Карточка живёт в истории один
  // раз; в ленте она появляется, только когда окно до неё доходит.
  it('оконная подмена не возвращает фантомную карточку маршрута после доклада', async () => {
    const { normalizeHistory } = await import('../../lib/chatReducer');
    const sid = nextSid();
    const wfCard: Rec = {
      kind: 'feature_workflow_confirmed', featureId: 'f1', projectId: 'p1', featureTitle: 'Ф',
      templateId: 't', templateName: 'Полный цикл', skipped: [], confirmationSource: 'model', timestamp: 2,
    };
    // Короткая история с карточкой: чат открыт в момент выбора маршрута — карточка в ленте
    let server: Rec[] = [wfCard, ...DONE_TURN];
    m.getHistoryTail.mockImplementation(async (_s, q) => serverTail(server, q));
    const chat = await reopen(null, sid);
    expect(chat.render().items.some(it => it.kind === 'feature_workflow_confirmed')).toBe(true);

    // Плоский ответ истории (запись офлайн-кэша до обновления клиента): курсор снят,
    // лента не подменена (история не новее) — живая лента с карточкой живёт дальше
    m.getHistoryTail.mockResolvedValue([wfCard, ...DONE_TURN]);
    emitStatus(sid, 'active');
    await flush();
    expect(chat.render().items.some(it => it.kind === 'feature_workflow_confirmed')).toBe(true);

    // Чат вырос за окно, сервер снова в оконном конверте: следующая загрузка — начальный
    // кадр (окно последних 100 записей), карточки в нём нет
    server = [wfCard, user('первый'), text('ответ 1'), result(),
      ...Array.from({ length: 30 }, (_, i) => doneTurn(i + 1)).flat(),
      user('второй'), text('делаю')];
    m.getHistoryTail.mockImplementation(async (_s, q) => serverTail(server, q));
    emitStatus(sid, 'active');
    await flush();

    // Подмена окном: фантомная копия карточки в конец ленты не возвращается
    const items = chat.render().items;
    expect(items.some(it => it.kind === 'feature_workflow_confirmed')).toBe(false);
    expect(items).toEqual(normalizeHistory(server.slice(26)));
    // Карточка не потеряна: она в ранней части, догрузится «Показать ранее»
    expect(chat.render().earlierRequestable).toBe(true);
    chat.unmount();
  });
});

// W3 A3: серверная докачка ранней страницы. Начальный кадр длинного чата — окно с лимитом
// (100 сырых записей), до начала истории не дошли (hasMore=true) — ранняя часть запрашивается
// через earlierQuery (before&limit&fp якоря). Конкурентность: single-flight на сторе.
const doneTurn = (i: number): Rec[] => [
  { kind: 'user_message', text: `ход ${i}` },
  { kind: 'tool_use', id: `t${i}`, name: 'Bash', input: {}, result: 'ok', startedAt: 1, finishedAt: 2 },
  { kind: 'text', text: `ответ ${i}` },
  { kind: 'result', subtype: 'success', durationMs: 10, numTurns: 1 },
];
// 25 завершённых ходов (100 записей) + идущий ход (2 записи): начальный кадр limit=100 →
// окно [2..101], ранняя часть [0..1] за окном; якорь — последний result (индекс 99)
const longHistory = (): Rec[] => [
  ...Array.from({ length: 25 }, (_, i) => doneTurn(i + 1)).flat(),
  { kind: 'user_message', text: 'живой ход' }, { kind: 'text', text: 'печатается' },
];

describe('useSession: серверная докачка ранней страницы (W3 A3)', () => {
  const earlierQueries = (sid: string) => m.getHistoryTail.mock.calls
    .filter(c => c[0] === sid && (c[1] as Q).before !== undefined).map(c => c[1]);

  async function openChat2(sid: string) { const chat = openChat(sid); await flush(); return chat; }

  it('loadEarlier: запрос before=cursor&limit=100&fp=якоря; лента расширена целиком, hasMore погас', async () => {
    const { normalizeHistory } = await import('../../lib/chatReducer');
    const { _cursors } = __test;
    const sid = nextSid();
    const server = longHistory();
    m.getHistoryTail.mockImplementation(async (_s, q) => serverTail(server, q));

    const chat = await openChat2(sid);
    // Страховка: начальный кадр — окно [2..101], ранняя часть за окном
    expect(chat.render().items).toEqual(normalizeHistory(server.slice(2)));
    expect(chat.render().earlierRequestable).toBe(true);

    await chat.render().loadEarlier();
    // c1: параметры запроса зафиксированы — before = курсор окна, limit = размер страницы,
    // fp = эхо своего якоря (сервер сверит его со своим текущим)
    expect(earlierQueries(sid)).toEqual([{ after: -1, before: 2, limit: 100, fp: expect.any(String) }]);
    // Лента = проекция расширенного окна: префикс подтверждён отпечатком, состав серверный
    expect(chat.render().items).toEqual(normalizeHistory(server));
    // Дошли до начала: hasMore и курсор ранней страницы погасились
    expect(chat.render().earlierRequestable).toBe(false);
    expect(_cursors.get(sid)!.start).toBe(0);
    expect(_cursors.get(sid)!.pageCursor).toBeNull();
    expect(_cursors.get(sid)!.hasMore).toBe(false);

    // Просить больше нечего: повторный вызов не идёт к серверу
    const calls = m.getHistoryTail.mock.calls.length;
    await chat.render().loadEarlier();
    expect(m.getHistoryTail.mock.calls.length).toBe(calls);
    chat.unmount();
  });

  it('single-flight: повторный loadEarlier в полёте — один запрос; isEarlierLoading погасается исходом', async () => {
    const { normalizeHistory } = await import('../../lib/chatReducer');
    const sid = nextSid();
    const server = longHistory();
    const gate = deferred<unknown>();
    let capturedQ: Q | null = null;
    m.getHistoryTail.mockImplementation(async (_s, q) => {
      if (q.before !== undefined && !capturedQ) { capturedQ = q; return gate.promise; } // первый — в полёте
      return serverTail(server, q);
    });

    const chat = await openChat2(sid);
    expect(chat.render().earlierRequestable).toBe(true);

    const p1 = chat.render().loadEarlier();
    const p2 = chat.render().loadEarlier();
    expect(p2).toBe(p1); // тот же promise: single-flight на сторе
    expect(capturedQ, 'страховка: запрос ушёл').not.toBeNull();
    expect(chat.render().isEarlierLoading).toBe(true); // видимый признак в полёте

    gate.resolve(serverTail(server, capturedQ!));
    await p1;
    // c2: ровно один запрос ранней страницы на два входа
    expect(earlierQueries(sid)).toHaveLength(1);
    expect(chat.render().isEarlierLoading).toBe(false);
    expect(chat.render().items).toEqual(normalizeHistory(server));
    chat.unmount();
  });

  it('поздний ответ после замены курсора: не применяется, isEarlierLoading погашен', async () => {
    const { normalizeHistory } = await import('../../lib/chatReducer');
    const { _cursors } = __test;
    const sid = nextSid();
    const server = longHistory();
    const gate = deferred<unknown>();
    m.getHistoryTail.mockImplementation(async (_s, q) => (q.before !== undefined ? gate.promise : serverTail(server, q)));

    const chat = await openChat2(sid);
    const stale = _cursors.get(sid)!;
    expect(stale.start).toBe(2); // страховка: окно не у начала

    const p = chat.render().loadEarlier();
    expect(chat.render().isEarlierLoading).toBe(true);

    // Пока он летел: хвостовая докачка (replay active у смотримого чата) заменила курсор
    emitStatus(sid, 'active');
    await flush();
    expect(_cursors.get(sid)).not.toBe(stale); // страховка: курсор заменён

    // Ранняя страница приходит поздно: она просилась к другому окну — не применяется;
    // флаг гасится на любом исходе полёта (иначе кнопка зависла бы в загрузке)
    gate.resolve(serverTail(server, { after: -1, before: stale.pageCursor!, limit: 100, fp: stale.anchorFp! }));
    await p;
    expect(chat.render().items).toEqual(normalizeHistory(server.slice(2))); // лента — хвостового окна, не расширенная
    expect(chat.render().isEarlierLoading).toBe(false);
    chat.unmount();
  });

  it('несходится якорь (история переписана): reset вместо склейки, окно заменено хвостовой страницей', async () => {
    const { normalizeHistory } = await import('../../lib/chatReducer');
    const sid = nextSid();
    let server = longHistory();
    m.getHistoryTail.mockImplementation(async (_s, q) => serverTail(server, q));

    const chat = await openChat2(sid);
    expect(chat.render().earlierRequestable).toBe(true); // страховка

    // Сервер переписал начало истории (правка/откат): отпечаток якоря другой —
    // абсолютные индексы не склеиваются, ответ — reset с хвостовой страницей
    server = [{ kind: 'user_message', text: 'ПЕРЕПИСАННЫЙ ХОД' }, ...server.slice(1)];
    await chat.render().loadEarlier();
    // Лента = окно-замена (хвостовая страница limit=100 = [2..101]), а не склейка с
    // протухшим префиксом: переписанной записи в ней нет
    expect(chat.render().items).toEqual(normalizeHistory(server.slice(2)));
    expect(chat.render().items.some(it => it.kind === 'user_message' && it.text === 'ПЕРЕПИСАННЫЙ ХОД')).toBe(false);
    chat.unmount();
  });

  it('live-only карточка разрешения переживает серверную докачку', async () => {
    const { normalizeHistory } = await import('../../lib/chatReducer');
    const sid = nextSid();
    const server = longHistory(); // идущий ход без терминальной записи: карточка не «зомби»
    m.getHistoryTail.mockImplementation(async (_s, q) => serverTail(server, q));

    const chat = await openChat2(sid);
    // Живая карточка разрешения (live-only, в историю не пишется) — в середине идущего хода
    m.messageHandlers.forEach(h => h({ type: 'permission_request', sessionId: sid, requestId: 'perm-a3', toolName: 'Bash', toolInput: {} }));
    expect(chat.render().items.some(it => it.kind === 'permission_request' && it.requestId === 'perm-a3')).toBe(true);

    await chat.render().loadEarlier();
    const cards = chat.render().items.filter(it => it.kind === 'permission_request');
    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({ requestId: 'perm-a3', resolved: false });
    // Остальное — ровно проекция расширенного окна
    expect(chat.render().items.slice(0, -1)).toEqual(normalizeHistory(server));
    chat.unmount();
  });

  it('нет курсора (короткий чат): loadEarlier не просит ничего', async () => {
    const sid = nextSid();
    m.getHistoryTail.mockImplementation(async (_s, q) => serverTail([...DONE_TURN], q));

    const chat = await openChat2(sid);
    expect(chat.render().earlierRequestable).toBe(false); // окно у начала: весь чат в ленте
    const calls = m.getHistoryTail.mock.calls.length;
    await chat.render().loadEarlier();
    expect(m.getHistoryTail.mock.calls.length).toBe(calls); // ни одного нового запроса
    chat.unmount();
  });

  it('первый незавершённый ход (якоря нет): «Показать ранее» не запросима, запроса нет; снимок с якорем делает её запросимой', async () => {
    // Доработка A3 (по ревью R-A3): первый идущий ход сам длиннее кадра — 102 записи без
    // терминальной. Начальный кадр limit=100 → окно [2..101]: до начала не дошли (hasMore),
    // но якоря нет — ранняя страница нечем запросима. Активный контрол с мёртвым кликом —
    // ровно то, что запрещает решение владельца
    const { _cursors } = __test;
    const sid = nextSid();
    let server: Rec[] = [
      { kind: 'user_message', text: 'живой ход' },
      ...Array.from({ length: 101 }, (_, i) => ({ kind: 'tool_use', id: `r${i}`, name: 'Bash', input: {} })),
    ];
    m.getHistoryTail.mockImplementation(async (_s, q) => serverTail(server, q));

    const chat = await openChat2(sid);
    // Страховки: окно не у начала, ранние записи есть, якоря нет
    const cur = _cursors.get(sid)!;
    expect(cur.start).toBe(2);
    expect(cur.hasMore).toBe(true);
    expect(cur.anchorFp).toBeNull();
    // Признак стора = признак earlierQuery: без якоря контрол неактивен
    expect(chat.render().earlierRequestable).toBe(false);

    // Нажатие всё же случилось (например, авто-догрузка сентинелом): ни запроса, ни движения
    const calls = m.getHistoryTail.mock.calls.length;
    await chat.render().loadEarlier();
    expect(m.getHistoryTail.mock.calls.length).toBe(calls);
    expect(earlierQueries(sid)).toHaveLength(0);

    // Ход завершился на сервере: реплей активного чата (тот же механизм, что в «позднем
    // ответе») приносит снимок с якорем — без пересоздания чата и без новой ленты-заново
    server = [...server, { kind: 'result', subtype: 'success', durationMs: 10, numTurns: 1 }];
    emitStatus(sid, 'active');
    await flush();
    const cur2 = _cursors.get(sid)!;
    expect(cur2.anchorFp).not.toBeNull(); // страховка: якорь есть
    expect(chat.render().earlierRequestable).toBe(true); // контрол стал активен на живом чате

    // Контрол работает: ранняя страница — со своим before и fp нового якоря
    await chat.render().loadEarlier();
    expect(earlierQueries(sid)).toEqual([{ after: -1, before: cur2.pageCursor, limit: 100, fp: expect.any(String) }]);
    chat.unmount();
  });
});

describe('useSession: реконнект и повторная загрузка (перф-3 B8)', () => {
  // Реконнект-хэндлер и итерации по _store видят ВСЕ сессии модуля (включая чужие из
  // предыдущих тестов) — считаем запросы адресно, по sid, а не глобально
  const callsFor = (sid: string) => m.getHistoryTail.mock.calls.filter(c => c[0] === sid).length;
  const queriesFor = (sid: string) => m.getHistoryTail.mock.calls.filter(c => c[0] === sid).map(c => c[1]);

  // П.3: реконнект раньше звал loadHistory напрямую — мимо склейки _historyInFlight.
  // Теперь loadHistoryOnce: если снимок уже летит, параллельного fetch не плодится.
  // Ассертция — по ДЕЛЬТЕ (реконнект не добавил запрос), а не по абсолютному счётчику:
  // в полном прогоне post-join snapshot и фоновые сессии могут добавить свои запросы.
  it('реконнект во время летящего снимка схлопывается с ним (не плодит параллельный fetch)', async () => {
    const sid = nextSid();
    m.getHistoryTail.mockResolvedValue([...DONE_TURN]);
    const chat = openChat(sid);
    await flush();
    expect(callsFor(sid)).toBe(1); // снимок при открытии

    // Новый снимок (replay active у смотримого чата) — подвешен: запрос в полёте
    const gate = deferred<unknown[]>();
    m.getHistoryTail.mockReturnValue(gate.promise);
    emitStatus(sid, 'active');
    await flush();
    expect(callsFor(sid)).toBe(2); // второй снимок — в полёте

    // Реконнект: loadHistoryOnce схлопывается с летящим — параллельного fetch нет
    const before = callsFor(sid);
    void m.reconnectHandlers[0]!();
    await flush();
    expect(callsFor(sid)).toBe(before); // реконнект не плодит новый fetch

    gate.resolve([...DONE_TURN]);
    await flush();
    chat.unmount();
  });

  // П.4: повторная загрузка, ушедшая вслед за первой. Без фикса (loadHistory напрямую,
  // не дожидаясь летящего) она шла полным after=-1, хотя курсор из первого ответа уже был.
  // Теперь loadHistory ждёт летящий запрос и берёт курсор из его ответа — второй уходит хвостом.
  it('повторная загрузка, ушедшая вслед за первой, идёт хвостом, а не полным after=-1', async () => {
    const sid = nextSid();
    const server = [...DONE_TURN];
    // Сервер: after=-1 — полная выдача + якорь; иначе — хвост после курсора (как ChatHistoryTail)
    m.getHistoryTail.mockImplementation(async (_s: string, q: { after: number; fp?: string }) => {
      if (q.after < 0) return { reset: true, messages: server, anchorIndex: 2, anchorFp: 'fp2' };
      return { reset: false, messages: server.slice(q.after + 1), anchorIndex: 2, anchorFp: 'fp2' };
    });

    const chat = openChat(sid);
    await flush();
    expect(queriesFor(sid).at(-1)).toMatchObject({ after: -1 }); // первая — полная, курсор заведён

    // Повторная загрузка, ушедшая вслед за первой (реконнект): курсор из первого ответа уже есть
    const before = callsFor(sid);
    void m.reconnectHandlers[0]!();
    await flush();
    expect(callsFor(sid)).toBeGreaterThan(before); // реконнект добавил запрос
    expect(queriesFor(sid).at(-1)).toMatchObject({ after: 2 }); // хвост, а не after=-1

    chat.unmount();
  });
});

describe('useSession: потолок памяти (OOM fix)', () => {
  const { MAX_CACHED_SESSIONS, COLD_BUDGET_BYTES, _store, _cursors, _lastSeen, _warmed } = __test;

  // Модульный стор переживает тесты: чистим перед каждым, чтобы предыдущие
  // describe-блоки не нафláсили холодные сессии в кэши
  beforeEach(() => {
    _store.clear();
    _cursors.clear();
    _lastSeen.clear();
  });

  // Сервер: after=-1 → полная выдача + якорь; иначе → хвост (пустой, история не менялась)
  const serverHistory = [...DONE_TURN];
  const mockTail = () =>
    m.getHistoryTail.mockImplementation(async (_s: string, q: { after: number; fp?: string }) => {
      if (q.after < 0) return { reset: true, messages: serverHistory, anchorIndex: 2, anchorFp: 'fp' };
      return { reset: false, messages: [], anchorIndex: 2, anchorFp: 'fp' };
    });

  // Открыть чат, дождаться загрузки, вернуться с новым серверным состоянием:
  // та же цепочка, что reopen в describe курсора (здесь она локальна)
  async function reopenLocal(prev: { unmount: () => void } | null, sid: string) {
    prev?.unmount();
    const chat = openChat(sid);
    await flush();
    return chat;
  }

  it('30 чатов подряд → лента ограничена, осиротевших курсоров нет', async () => {
    mockTail();
    let prev: { unmount: () => void } | null = null;

    for (let i = 0; i < 30; i++) {
      const sid = nextSid();
      const chat = openChat(sid);
      await flush();
      prev?.unmount();
      prev = chat;
    }

    // Ленты в сторе: не более MAX_CACHED_SESSIONS холодных + 1 открытая
    expect(_store.size).toBeLessThanOrEqual(MAX_CACHED_SESSIONS + 1);
    // Инвариант «курсор ⇔ лента» (F3-S2a): штучного потолка курсоров больше нет —
    // вместо него осиротевших курсоров: у каждого курсора лента в сторе есть
    for (const sid of _cursors.keys()) expect(_store.has(sid)).toBe(true);

    prev!.unmount();
  });

  it('выселение снимает курсор вместе с лентой → возврат after=-1', async () => {
    mockTail();
    // Открываем MAX_CACHED_SESSIONS + 2 чата: первый выселяется из стора целиком
    const firstSid = nextSid();
    const sids: string[] = [firstSid];
    let prev: { unmount: () => void } | null = null;

    for (let i = 0; i <= MAX_CACHED_SESSIONS + 1; i++) {
      if (i > 0) sids.push(nextSid());
      const chat = openChat(sids[i]);
      await flush();
      prev?.unmount();
      prev = chat;
    }

    // Первый чат выселен (он самый старый): ни ленты, ни курсора — курсор не переживает свою ленту
    expect(_store.has(firstSid)).toBe(false);
    expect(_cursors.has(firstSid)).toBe(false);

    // Возвращаемся: запрос должен быть after=-1 (полная загрузка)
    const queries: Array<{ after: number; fp?: string }> = [];
    m.getHistoryTail.mockImplementation(async (_s: string, q: { after: number; fp?: string }) => {
      queries.push(q);
      if (q.after < 0) return { reset: true, messages: serverHistory, anchorIndex: 2, anchorFp: 'fp' };
      return { reset: false, messages: [], anchorIndex: 2, anchorFp: 'fp' };
    });

    prev!.unmount();
    const back = openChat(firstSid);
    await flush();

    expect(queries.at(-1)!.after).toBe(-1);
    expect(back.render().items).toHaveLength(3);
    back.unmount();
  });

  it('курсор живёт ровно пока лента в сторе: возврат в оставшийся чат → докачка хвоста', async () => {
    mockTail();
    // Открываем MAX_CACHED_SESSIONS + 1 чат: выселения нет (холодных ровно по потолку),
    // ленты и курсоры всех чатов остаются в сторе
    const sids: string[] = [];
    let prev: { unmount: () => void } | null = null;

    for (let i = 0; i <= MAX_CACHED_SESSIONS; i++) {
      sids.push(nextSid());
      const chat = openChat(sids[i]);
      await flush();
      prev?.unmount();
      prev = chat;
    }

    // Самый старый из оставшихся: лента в сторе — курсор тоже (штучного потолка нет)
    const oldestSid = sids[0];
    expect(_store.has(oldestSid)).toBe(true);
    expect(_cursors.has(oldestSid)).toBe(true);

    // Возвращаемся: запрос хвоста (after >= 0)
    const queries: Array<{ after: number; fp?: string }> = [];
    m.getHistoryTail.mockImplementation(async (_s: string, q: { after: number; fp?: string }) => {
      queries.push(q);
      if (q.after < 0) return { reset: true, messages: serverHistory, anchorIndex: 2, anchorFp: 'fp' };
      return { reset: false, messages: [], anchorIndex: 2, anchorFp: 'fp' };
    });

    const back = openChat(oldestSid);
    await flush();

    expect(queries.at(-1)!.after).toBeGreaterThanOrEqual(0);
    expect(back.render().items).toHaveLength(3);
    back.unmount();
    prev!.unmount();
  });

  it('вес ленты в сторе: сумма весов ответов, растёт при дозагрузке хвоста', async () => {
    const sid = nextSid();
    // Тот же конверт-сервер, что mockTail, но вес ответа сообщается через onBytes —
    // как его мерит настоящая api (длина тела ответа, F3-S1a)
    let server: unknown[] = [...DONE_TURN];
    const replyOf = (q: { after: number; fp?: string }) => (q.after < 0
      ? { reset: true, messages: server, anchorIndex: 2, anchorFp: 'fp' }
      : { reset: false, messages: server.slice(q.after + 1), anchorIndex: 2, anchorFp: 'fp' });
    const weightOf = (q: { after: number; fp?: string }) => JSON.stringify(replyOf(q)).length;
    m.getHistoryTail.mockImplementation(async (_s: string, q: { after: number; fp?: string }, onBytes?: (n: number) => void) => {
      const reply = replyOf(q);
      onBytes?.(JSON.stringify(reply).length);
      return reply;
    });

    // Полная загрузка: вес ленты = вес ответа
    let chat = await reopenLocal(null, sid);
    const w1 = _store.get(sid)!.historyBytes;
    expect(w1).toBe(weightOf({ after: -1 }));

    // Сервер дописал завершённый ход → следующая загрузка идёт хвостом:
    // вес = прошлый + вес этого ответа (сумма весов ответов, а не вес склеенной ленты)
    server = [...DONE_TURN, user('второй'), text('ответ 2'), result()];
    chat = await reopenLocal(chat, sid);
    const w2 = _store.get(sid)!.historyBytes;
    expect(w2).toBe(w1 + weightOf({ after: 2, fp: 'fp' }));
    expect(w2).toBeGreaterThan(w1);

    chat.unmount();
  });

  // --- Весовой бюджет холодных лент (F3-S2b) ---

  const MB = 1024 * 1024;

  // Сервер с управляемым весом ответа: onBytes(N) — как настоящая api мерит тело
  // ответа (F3-S1a); тест задаёт вес напрямую, не раздувая JSON
  const mockWeightedTail = (weight: () => number) =>
    m.getHistoryTail.mockImplementation(async (_s: string, q: { after: number; fp?: string }, onBytes?: (n: number) => void) => {
      const reply = q.after < 0
        ? { reset: true, messages: serverHistory, anchorIndex: 2, anchorFp: 'fp' }
        : { reset: false, messages: [], anchorIndex: 2, anchorFp: 'fp' };
      onBytes?.(weight());
      return reply;
    });

  it('весовой бюджет: сумма холодных лент больше бюджета → старейшая выселена, младшие остались', async () => {
    mockWeightedTail(() => 10 * MB);
    const sids: string[] = [];
    let prev: { unmount: () => void } | null = null;

    // Четыре чата по 10 МБ: при закрытии третьего холодные {1,2,3} = 30 МБ > 24 МБ
    // при штучном порядке (3 ≤ 8) — выселение происходит только по весу
    for (let i = 0; i < 4; i++) {
      sids.push(nextSid());
      const chat = openChat(sids[i]);
      await flush();
      prev?.unmount();
      prev = chat;
    }

    // Старейшая выселена: ни ленты, ни курсора; младшие остались (их сумма в бюджете)
    expect(_store.has(sids[0])).toBe(false);
    expect(_cursors.has(sids[0])).toBe(false);
    expect(_store.has(sids[1])).toBe(true);
    expect(_store.has(sids[2])).toBe(true);

    prev!.unmount();
  });

  it('последняя покинутая: не выселяется весом, даже когда тяжелее бюджета', async () => {
    let weight = 10 * MB;
    mockWeightedTail(() => weight);
    const sids: string[] = [];
    let prev: { unmount: () => void } | null = null;

    // Четыре чата по 10 МБ, затем пятый — 30 МБ (тяжелее всего бюджета) и его закрытие:
    // холодные {3,4,5} = 50 МБ — вычистка старейшими доходит до последней покинутой
    for (let i = 0; i < 5; i++) {
      if (i === 4) weight = 30 * MB;
      sids.push(nextSid());
      const chat = openChat(sids[i]);
      await flush();
      prev?.unmount();
      prev = chat;
    }
    prev!.unmount(); // закрываем тяжёлый: он — самая свежая холодная («последняя покинутая»)

    // Всё, что старше последней покинутой, выселено; она осталась, хотя одна больше бюджета:
    // возврат «назад» в только что закрытый чат остаётся мгновенным
    expect(_store.has(sids[0])).toBe(false);
    expect(_store.has(sids[1])).toBe(false);
    expect(_store.has(sids[2])).toBe(false);
    expect(_store.has(sids[3])).toBe(false);
    expect(_store.has(sids[4])).toBe(true);
    expect(_store.get(sids[4])!.historyBytes).toBeGreaterThan(COLD_BUDGET_BYTES);
  });

  // --- Метка LRU двигается только действиями зрителя (F3-S3a) ---

  it('фоновое событие у ленты без зрителя не двигает LRU-метку', async () => {
    mockWeightedTail(() => 10 * MB);

    // A: ушёл посреди хода — isWaiting залипший, лента не холодная (защищена isWaiting),
    // метка — момент ухода
    const a = nextSid();
    const chatA = openChat(a);
    await flush();
    await chatA.first.send('иди');
    chatA.unmount();
    expect(_store.get(a)!.isWaiting).toBe(true);

    // B и C: обычные холодные, свежее A; их сумма в бюджете — выселения нет
    const b = nextSid();
    const chatB = openChat(b);
    await flush();
    chatB.unmount();
    const c = nextSid();
    const chatC = openChat(c);
    await flush();
    chatC.unmount();
    expect(_store.has(b)).toBe(true);
    expect(_store.has(c)).toBe(true);

    // Реконнект: сброс isWaiting у A без зрителя — состояние обновляется (лента стала
    // холодной), метка — нет: A не «последняя покинутая», она ушла раньше всех
    await Promise.all(m.reconnectHandlers.map(h => h()));
    expect(_store.get(a)!.isWaiting).toBe(false);

    // D: его закрытие переводит весовой бюджет (40 > 24 МБ) — выселение по фактическому
    // порядку уходов
    const d = nextSid();
    const chatD = openChat(d);
    await flush();
    chatD.unmount();

    // Выселены A и B (ушли раньше всех); C и D остались, D — защищён как последний.
    // Без этой правки реконнект сделал бы метку A свежайшей, и выселились бы B и C
    expect(_store.has(a)).toBe(false);
    expect(_store.has(b)).toBe(false);
    expect(_store.has(c)).toBe(true);
    expect(_store.has(d)).toBe(true);
  });

  it('два закрытия в одну миллисекунду: защищается закрытая последней, а не позже вставленная', async () => {
    // Замороженные часы: все действия попадают в одну миллисекунду — wall-clock не различает
    // их. Порядок обязан давать счётчик действий, а не порядок вставки в _store
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(7000);
    try {
      mockWeightedTail(() => 10 * MB);
      const a = nextSid();
      const b = nextSid();
      const chatA = openChat(a);
      await flush();
      const chatB = openChat(b);
      await flush();
      // Закрываем в обратном порядке вставки: B первой, A последней
      chatB.unmount();
      chatA.unmount();
      // C: его закрытие переводит весовой бюджет (30 > 24 МБ)
      const c = nextSid();
      const chatC = openChat(c);
      await flush();
      chatC.unmount();

      // B выселена: она покинула первой. A осталась: она покинула последней —
      // хотя в _store она вставлена позже B, и по порядку вставки выселилась бы A
      expect(_store.has(b)).toBe(false);
      expect(_store.has(a)).toBe(true);
      expect(_store.has(c)).toBe(true);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('isWaiting и isJoined: весом не выселяются, но при переходе бюджета сбрасываются до оболочки', async () => {
    mockWeightedTail(() => 10 * MB);

    // Самая старая лента — с идущим ходом (isWaiting). С F3-S3b она не пропускается
    // вычисткой, а её вес входит в сумму: при переходе бюджета первой сбрасывается именно она
    const waiting = nextSid();
    let chat = openChat(waiting);
    await flush();
    emitStatus(waiting, 'working');
    chat.unmount();

    // Следующая по старшинству — в SignalR-группе (isJoined): та же судьба.
    // Состояние ставится напрямую: штатный unmount всегда снимает isJoined,
    // а ветка «isJoined без зрителей» в evictColdSessions — защитная
    const joined = nextSid();
    chat = openChat(joined);
    await flush();
    chat.unmount();
    _store.get(joined)!.isJoined = true;

    // Три обычных холодных по 10 МБ: их сумма с двумя занятыми переводит бюджет —
    // вычистка идёт по старшинству уходов: первой занятая старейшая (до оболочки),
    // затем остальные по порядку
    const sids: string[] = [];
    let prev: { unmount: () => void } | null = null;
    for (let i = 0; i < 4; i++) {
      sids.push(nextSid());
      chat = openChat(sids[i]);
      await flush();
      prev?.unmount();
      prev = chat;
    }

    // Занятые остались записями с живыми статусами, но без лент (оболочки):
    // их ход продолжает идти, а лента к моменту вычистки уже не их главная память
    expect(_store.has(waiting)).toBe(true);
    expect(_store.get(waiting)!.isWaiting).toBe(true);
    expect(_store.get(waiting)!.isShell).toBe(true);
    expect(_store.get(waiting)!.items).toHaveLength(0);
    expect(_cursors.has(waiting)).toBe(false);
    expect(_store.has(joined)).toBe(true);
    expect(_store.get(joined)!.isJoined).toBe(true);
    expect(_store.get(joined)!.isShell).toBe(true);
    expect(_store.get(joined)!.items).toHaveLength(0);
    expect(_cursors.has(joined)).toBe(false);

    // Обычные ленты: старейшая удалена целиком вместе с записью (не оболочка), остальные
    // в бюджете — целые.
    // «Последняя покинутая» (sids[3]) защищена как всегда
    expect(_store.has(sids[0])).toBe(false);
    expect(_store.has(sids[1])).toBe(true);
    expect(_store.get(sids[1])!.isShell).toBeFalsy();
    expect(_store.get(sids[1])!.items.length).toBeGreaterThan(0);
    expect(_store.has(sids[2])).toBe(true);
    expect(_store.has(sids[3])).toBe(true);

    prev!.unmount();
  });

  // --- Сброс ленты с идущим ходом до «оболочки» (F3-S3b) ---

  // Вес зависит от типа запроса: полный (after=-1) — полный, хвост — малый.
  // Так тест держит точный вес записи и момент перехода бюджета
  const mockWeightedTailQ = (fullW: number, tailW: number) =>
    m.getHistoryTail.mockImplementation(async (_s: string, q: { after: number; fp?: string }, onBytes?: (n: number) => void) => {
      const isFull = q.after < 0;
      const reply = isFull
        ? { reset: true, messages: serverHistory, anchorIndex: 2, anchorFp: 'fp' }
        : { reset: false, messages: [], anchorIndex: 2, anchorFp: 'fp' };
      onBytes?.(isFull ? fullW : tailW);
      return reply;
    });

  // Запись, оставленная посреди хода: прогрев + открытие + сообщение + уход.
  // Вес 11 МБ (полный 10 + хвост 1), isWaiting, отметка прогрева стоит
  async function leaveMidTurnWarm(sid: string) {
    warmSession(sid);
    await flush();
    const chat = openChat(sid);
    await flush();
    await chat.first.send('иди');
    chat.unmount();
    expect(_store.get(sid)!.isWaiting).toBe(true);
  }

  // Открыть и закрыть обычный чат: его вес — сколько даёт текущий мок на полном запросе.
  // Его закрытие — запуск вычистки (evictColdSessions из cleanup последнего зрителя)
  async function openCloseCold() {
    const sid = nextSid();
    const chat = openChat(sid);
    await flush();
    chat.unmount();
    return sid;
  }

  const callsFor = (sid: string) => m.getHistoryTail.mock.calls.filter(c => c[0] === sid).length;
  const queriesFor = (sid: string) => m.getHistoryTail.mock.calls.filter(c => c[0] === sid).map(c => c[1]);

  it('лента без зрителя с идущим ходом сверх бюджета → оболочка: лента снята, статус живой', async () => {
    mockWeightedTailQ(10 * MB, 1 * MB);
    const a = nextSid();
    await leaveMidTurnWarm(a);
    expect(_warmed.has(a)).toBe(true); // отметка прогрева стоит — оболочка обязана её снять

    // Доводим сумму холодных до перехода бюджета: 11 + 10 + 10 > 24 МБ
    const b = await openCloseCold();
    const c = await openCloseCold();

    // A — старейшая без зрителя с идущим ходом: сброшена до оболочки.
    // Запись осталась (ход продолжает идти), лента/курсор/прогрев/вес — сняты;
    // статусные поля живые
    expect(_store.has(a)).toBe(true);
    expect(_store.get(a)!.isShell).toBe(true);
    expect(_store.get(a)!.items).toHaveLength(0);
    expect(_store.get(a)!.historyBytes).toBe(0);
    expect(_store.get(a)!.isWaiting).toBe(true);
    expect(_cursors.has(a)).toBe(false);
    expect(_warmed.has(a)).toBe(false);

    // B — холодная, но в бюджете после сброса A (20 ≤ 24): целая, не тронута
    expect(_store.has(b)).toBe(true);
    expect(_store.get(b)!.isShell).toBeFalsy();
    expect(_store.get(b)!.items.length).toBeGreaterThan(0);
    expect(_cursors.has(b)).toBe(true);
    // C — «последняя покинутая», защищена как всегда
    expect(_store.has(c)).toBe(true);
  });

  it('по оболочке live-дельты не копятся; исход хода её гасит, и мёртвая выметается', async () => {
    mockWeightedTailQ(10 * MB, 1 * MB);
    const a = nextSid();
    await leaveMidTurnWarm(a);
    await openCloseCold();
    await openCloseCold();
    expect(_store.get(a)!.isShell).toBe(true);

    // Ход в фоне дописывает ленту: дельты не должны возвращать ей элементы
    m.messageHandlers.forEach(h => h({ type: 'text_delta', sessionId: a, text: 'фон' }));
    expect(_store.get(a)!.items).toHaveLength(0);

    // Исход гасит статус: запись знает, что её ход кончился (иначе живая оболочка
    // никогда бы не стала мёртвой). Сам исход ленту не наполняет
    m.messageHandlers.forEach(h => h({ type: 'result', sessionId: a, subtype: 'success', durationMs: 1, numTurns: 1 }));
    expect(_store.get(a)!.isShell).toBe(true);
    expect(_store.get(a)!.isWaiting).toBe(false);
    expect(_store.get(a)!.items).toHaveLength(0);

    // Мёртвая оболочка — пустая запись: при следующей вычистке выметается на общих
    // основаниях, не занимая места зря
    await openCloseCold();
    expect(_store.has(a)).toBe(false);
  });

  it('возврат в оболочку: один запрос after=-1, лента равна серверной, дельты на месте', async () => {
    let server: unknown[] = [...DONE_TURN];
    m.getHistoryTail.mockImplementation(async (_s: string, q: { after: number; fp?: string }, onBytes?: (n: number) => void) => {
      const isFull = q.after < 0;
      const reply = isFull
        ? { reset: true, messages: server, anchorIndex: 2, anchorFp: 'fp' }
        : { reset: false, messages: server.slice(q.after + 1), anchorIndex: 2, anchorFp: 'fp' };
      onBytes?.(isFull ? 10 * MB : 1 * MB);
      return reply;
    });

    const a = nextSid();
    await leaveMidTurnWarm(a);
    await openCloseCold();
    await openCloseCold();
    expect(_store.get(a)!.isShell).toBe(true);

    // Пока A в оболочке, сервер дописал ход: эти дельты клиент не копил — они в истории
    server = [...DONE_TURN, user('второй'), text('ответ 2'), result()];

    const before = callsFor(a);
    const chat = openChat(a);
    await flush();

    // Ровно один запрос, и полный: курсора нет → after=-1, сервер — источник истины
    expect(callsFor(a)).toBe(before + 1);
    expect(queriesFor(a).at(-1)).toMatchObject({ after: -1 });

    // Лента равна серверной истории целиком, включая дельты периода оболочки
    expect(chat.render().items).toEqual(normalizeHistory(server));
    expect(_store.get(a)!.isShell).toBeFalsy();

    chat.unmount();
  });

  it('нерешённая карточка разрешения после возврата — ровно одна (реплей join, без дубля)', async () => {
    // История посреди хода: карточка разрешения в неё не пишется (live-only),
    // хаб реплеит её при JoinSession
    const midTurn = [user('иди'), text('делаю'), { kind: 'tool_use', id: 't1', name: 'Bash', input: { command: 'ls' } }];
    m.getHistoryTail.mockImplementation(async (_s: string, q: { after: number; fp?: string }, onBytes?: (n: number) => void) => {
      const isFull = q.after < 0;
      const reply = isFull
        ? { reset: true, messages: midTurn, anchorIndex: 2, anchorFp: 'fp' }
        : { reset: false, messages: [], anchorIndex: 2, anchorFp: 'fp' };
      onBytes?.(isFull ? 10 * MB : 1 * MB);
      return reply;
    });

    const a = nextSid();
    const chatA = openChat(a);
    await flush();
    // Сервер спросил разрешение — карточка в живой ленте
    m.messageHandlers.forEach(h => h({ type: 'permission_request', sessionId: a, requestId: 'perm-1', toolName: 'Bash', toolInput: { command: 'ls' } }));
    expect(chatA.render().items.some(it => it.kind === 'permission_request' && it.requestId === 'perm-1')).toBe(true);
    chatA.unmount(); // ушли посреди хода с нерешённой карточкой — она уйдёт вместе с лентой

    await openCloseCold();
    await openCloseCold();
    expect(_store.get(a)!.isShell).toBe(true);
    expect(_store.get(a)!.items).toHaveLength(0);

    // Возврат: хаб реплеит нерешённую карточку в ответ на JoinSession (как живой сервер)
    m.joinSession.mockImplementation(async (sid: string) => {
      if (sid === a) m.messageHandlers.forEach(h => h({ type: 'permission_request', sessionId: a, requestId: 'perm-1', toolName: 'Bash', toolInput: { command: 'ls' } }));
    });
    const back = openChat(a);
    await flush();

    // Ровно одна карточка с кнопками: реплей + перенос adoptServerHistory не плодят дубль
    const cards = back.render().items.filter(it => it.kind === 'permission_request');
    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({ requestId: 'perm-1', resolved: false });

    back.unmount();
  });

  it('живая оболочка: вес 0 вне суммы, не обрабатывается повторно; «последняя покинутая» защищена', async () => {
    mockWeightedTailQ(10 * MB, 1 * MB);
    const a = nextSid();
    await leaveMidTurnWarm(a);
    const b = await openCloseCold();
    const c = await openCloseCold();
    expect(_store.get(a)!.isShell).toBe(true); // вес стал 0, сумма 20 ≤ 24 — B цела
    expect(_store.has(b)).toBe(true);

    // Ещё два тяжёлых: сумма холодных 30 > 24 при каждом закрытии. Живая оболочка
    // в обработке пропускается (брать нечего), берутся старейшие обычные — B, затем C;
    // D остаётся в бюджете, E защищена как «последняя покинутая»
    const d = await openCloseCold();
    const e = await openCloseCold();

    expect(_store.has(a)).toBe(true); // живая оболочка осталась: её ход идёт, вес 0 не считался
    expect(_store.get(a)!.isShell).toBe(true);
    expect(_store.has(b)).toBe(false); // старейшая обычная выселена первой — не оболочка
    expect(_store.has(c)).toBe(false);
    expect(_store.has(d)).toBe(true);
    expect(_store.has(e)).toBe(true);
  });

  // --- Поздний loadHistory (R-F3-S3b): ответ, вернувшийся ПОСЛЕ сброса в оболочку ---

  it('поздний loadHistory: ответ хвоста после сброса — оболочка снята вместе с применённой лентой', async () => {
    const a = nextSid();
    let server: unknown[] = [...DONE_TURN];
    // Хвостовой запрос A «в полёте»: ответ отдаёт тест — уже после вычистки.
    // onBytes помним и зовём его в момент ответа, как настоящая api
    const tail = deferred<{ reset: boolean; messages: unknown[]; anchorIndex: number; anchorFp: string | null }>();
    let tailOnBytes: ((n: number) => void) | undefined;
    m.getHistoryTail.mockImplementation(async (s: string, q: { after: number; fp?: string }, onBytes?: (n: number) => void) => {
      if (s === a && q.after >= 0) { tailOnBytes = onBytes; return tail.promise; }
      const isFull = q.after < 0;
      const reply = isFull
        ? { reset: true, messages: server, anchorIndex: 2, anchorFp: 'fp' }
        : { reset: false, messages: server.slice(q.after + 1), anchorIndex: 2, anchorFp: 'fp' };
      onBytes?.(isFull ? 10 * MB : 1 * MB);
      return reply;
    });

    // Прогрев и открытие A: полный запрос (10 МБ) пришёл, хвостовой ушёл и висит
    warmSession(a);
    await flush();
    expect(_cursors.has(a)).toBe(true); // курсор есть — запрос при открытии идёт хвостом
    const chat = openChat(a);
    await flush();
    expect(callsFor(a)).toBe(2); // полный + хвостовой; хвостовой ещё не вернулся
    await chat.first.send('иди');
    chat.unmount(); // ушли посреди хода: A — холодная запись с живым статусом и лентой

    // Ещё два холодных по 10 МБ: сумма 30 > 24 → старейшая (A, ход идёт) сбрасывается
    // до оболочки: сняты лента и всё, что живёт с ней (курсор, вес), статус живой
    await openCloseCold();
    await openCloseCold();
    expect(_store.get(a)!.isShell).toBe(true);
    expect(_store.get(a)!.items).toHaveLength(0);
    expect(_store.get(a)!.historyBytes).toBe(0);
    expect(_cursors.has(a)).toBe(false);

    // Сервер дописал и завершил ход; ответ на летевший ДО сброса запрос приходит только теперь
    server = [...DONE_TURN, user('иди'), text('ответ 2'), result()];
    tailOnBytes?.(1 * MB);
    tail.resolve({ reset: false, messages: [user('иди'), text('ответ 2'), result()], anchorIndex: 5, anchorFp: 'fp2' });
    await flush();

    // Инвариант «оболочка снимается только вместе с применённой лентой»: запись стала
    // полной — лента ровно серверный ответ, включая ход, доросший за время оболочки
    expect(_store.get(a)!.isShell).toBeFalsy();
    expect(_store.get(a)!.items).toEqual(normalizeHistory(server));
    // «вес ⇔ лента»: счётчик полученного (10 + 1 МБ), а не нуль оболочки
    expect(_store.get(a)!.historyBytes).toBe(11 * MB);
    // «курсор ⇔ лента»: курсор восстановлен вместе с лентой, его счётчик равен весу стора
    expect(_cursors.get(a)!.receivedBytes).toBe(11 * MB);
  });

  // --- Возврат из «оболочки»: индикатор загрузки истории (F3-S3d, дефект dd0c5df3) ---

  it('возврат из оболочки: пока история не пришла — isHistoryLoading, пришла — снят', async () => {
    const a = nextSid();
    // Полный снимок A при возврате «в полёте»: ответ отдаёт тест — иначе состояние
    // «между появлением панели и приходом истории» не поймать
    let fullForA = 0;
    const holdReturn = deferred<void>();
    const liveTurn = [...DONE_TURN, user('иди'), text('ответ ещё идёт')]; // ход не закончен
    m.getHistoryTail.mockImplementation(async (s: string, q: { after: number; fp?: string }, onBytes?: (n: number) => void) => {
      const isFull = q.after < 0;
      onBytes?.(isFull ? 10 * MB : 1 * MB);
      if (!isFull) return { reset: false, messages: [], anchorIndex: 2, anchorFp: 'fp' };
      if (s === a && ++fullForA > 1)
        return holdReturn.promise.then(() => ({
          reset: true, messages: liveTurn, anchorIndex: liveTurn.length - 1, anchorFp: 'fp2',
        }));
      return { reset: true, messages: serverHistory, anchorIndex: 2, anchorFp: 'fp' };
    });

    await leaveMidTurnWarm(a);
    await openCloseCold();
    await openCloseCold();
    expect(_store.get(a)!.isShell).toBe(true);

    const back = openChat(a);
    // Оболочка снята, история ещё летит: панель под индикатором загрузки, а не пустая
    expect(_store.get(a)!.isShell).toBeFalsy();
    expect(back.render().isHistoryLoading).toBe(true);
    expect(back.render().items).toHaveLength(0);
    await flush();
    expect(back.render().isHistoryLoading).toBe(true); // снимок всё ещё в полёте

    holdReturn.resolve();
    await flush();
    // История пришла — индикатор снят, лента полная
    expect(back.render().isHistoryLoading).toBe(false);
    expect(back.render().items).toEqual(normalizeHistory(liveTurn));

    back.unmount();
  });

  // --- Ошибка загрузки истории после возврата из оболочки (F3-S3d, ревью R-F3-S3d) ---
  //     Инвариант: ни один исход загрузки не оставляет спиннер висеть.

  it('ошибка загрузки истории после возврата из оболочки: спиннер гасится, а не залипает', async () => {
    const a = nextSid();
    mockWeightedTailQ(10 * MB, 1 * MB);
    await leaveMidTurnWarm(a);
    await openCloseCold();
    await openCloseCold();
    expect(_store.get(a)!.isShell).toBe(true);

    // Сервер при возврате недоступен: полный снимок (after=-1) отклонён. Курсора у
    // оболочки нет — запрос только полный, поэтому отказ падает ровно в ветку возврата
    // из оболочки (catch joinAndLoadHistory)
    m.getHistoryTail.mockImplementation(async (_s: string, q: { after: number; fp?: string }) => {
      if (q.after < 0) throw new Error('история недоступна');
      return { reset: false, messages: [], anchorIndex: 2, anchorFp: 'fp' };
    });

    const back = openChat(a);
    // То же состояние, что в тесте выше: оболочка снята зрителем, история в полёте —
    // панель под индикатором загрузки
    expect(_store.get(a)!.isShell).toBeFalsy();
    expect(back.render().isHistoryLoading).toBe(true);

    await flush();
    // Загрузка не удалась — флаг обязан погаситься и здесь, иначе спиннер висел бы
    // до следующей удачной загрузки (противоположный исход теста «пришла — снят»)
    expect(back.render().isHistoryLoading).toBe(false);
    expect(_store.get(a)!.isHistoryLoading).toBe(false);

    back.unmount();
  });

  // --- Аварийный выход процесса у «оболочки»: маркер конца хода после возврата
  //     (F3-S3d, дефект 3e22fbeb) ---

  // Оболочка чата, чей процесс умер в фоне. Первый полный снимок — «до обрыва»,
  // второй (при возврате) — с оборванным ходом в хвосте
  const mockCrashedReturn = (sid: string, brokenHistory: unknown[]) => {
    let fullForSid = 0;
    return m.getHistoryTail.mockImplementation(async (s: string, q: { after: number; fp?: string }, onBytes?: (n: number) => void) => {
      const isFull = q.after < 0;
      onBytes?.(isFull ? 10 * MB : 1 * MB);
      if (!isFull) return { reset: false, messages: [], anchorIndex: 2, anchorFp: 'fp' };
      const messages = s === sid && ++fullForSid > 1 ? brokenHistory : serverHistory;
      return { reset: true, messages, anchorIndex: messages.length - 1, anchorFp: 'fp' };
    });
  };

  // A сброшен в оболочку, потом его процесс умер: 'exited' дошёл до пустой ленты
  async function shellThenCrash(sid: string) {
    await leaveMidTurnWarm(sid);
    await openCloseCold();
    await openCloseCold();
    expect(_store.get(sid)!.isShell).toBe(true);
    m.messageHandlers.forEach(h => h({ type: 'exited', sessionId: sid }));
    // Статус гасится как раньше; маркер в пустую ленту не ставится — держится признак
    expect(_store.get(sid)!.isShell).toBe(true);
    expect(_store.get(sid)!.isWaiting).toBe(false);
    expect(_store.get(sid)!.items).toHaveLength(0);
  }

  it('аварийный exited у оболочки: после возврата в ленте ровно один session_ended', async () => {
    // Сервер при аварийном выходе конец хода в историю не пишет — хвост оборван на тексте
    const brokenTurn = [...DONE_TURN, user('иди'), text('оборвалось на полуслове')];
    const a = nextSid();
    mockCrashedReturn(a, brokenTurn);

    await shellThenCrash(a);

    const back = openChat(a);
    await flush();
    const tape = back.render().items;
    // Лента = серверная история + ровно один маркер конца хода в хвосте
    expect(tape).toEqual([...normalizeHistory(brokenTurn), { kind: 'session_ended' }]);
    expect(tape.filter(i => i.kind === 'session_ended')).toHaveLength(1);

    // Повторный вход маркера не добавляет: флаг снимается той же точкой, что ставит маркер
    back.unmount();
    const again = openChat(a);
    await flush();
    expect(again.render().items.filter(i => i.kind === 'session_ended')).toHaveLength(1);
    again.unmount();
  });

  it('сервер сам записал конец хода — клиентского маркера поверх него нет', async () => {
    // Прерванный сервером ход: 'interrupted' персистится и приходит с историей сам
    const stoppedTurn = [...DONE_TURN, user('иди'), text('оборвалось'), { kind: 'interrupted', ts: 1 }];
    const a = nextSid();
    mockCrashedReturn(a, stoppedTurn);

    await shellThenCrash(a);

    const back = openChat(a);
    await flush();
    const tape = back.render().items;
    expect(tape.filter(i => i.kind === 'session_ended')).toHaveLength(0);
    expect(tape[tape.length - 1]?.kind).toBe('interrupted');

    back.unmount();
  });
});

describe('useSession: ручка истории ребёнка (дефект 30a7ded3, К9a)', () => {
  // Снимок «я» (lib/defaultPersona) — модульный стор: каждый кейс ставит свой,
  // глобальный beforeEach сбрасывает во взрослого (детство не течёт в следующий тест)
  const me = (isChild: boolean): Me => ({ userId: 'u1', username: 'test', role: 'user', isChild });
  const callsChats = (sid: string) => m.chatsTail.mock.calls.filter(c => c[0] === sid).length;
  // У проектной ручки первый аргумент — projectId, sid второй
  const callsSessions = (sid: string) => m.sessionsTail.mock.calls.filter(c => c[1] === sid).length;
  const queriesChats = (sid: string) => m.chatsTail.mock.calls.filter(c => c[0] === sid).map(c => c[1]);

  it('ребёнок с проектным чатом: лента из разрешённой /chats-ручки, проектную не зовёт', async () => {
    setMeFromServer(me(true));
    const sid = nextSid();
    m.getHistoryTail.mockResolvedValue([...DONE_TURN]);
    const chat = openChat(sid, 'proj-1');
    await flush();
    // Суть дефекта: лента урока после F5 на месте, а не пустая
    expect(chat.render().items).toHaveLength(3);
    expect(callsChats(sid)).toBe(1);
    expect(callsSessions(sid)).toBe(0);
    chat.unmount();
  });

  it('взрослый с проектным чатом: проектная ручка, разрешённая не зовётся', async () => {
    setMeFromServer(me(false));
    const sid = nextSid();
    m.getHistoryTail.mockResolvedValue([...DONE_TURN]);
    const chat = openChat(sid, 'proj-1');
    await flush();
    expect(callsSessions(sid)).toBe(1);
    expect(callsChats(sid)).toBe(0);
    chat.unmount();
  });

  it('ребёнок: две загрузки подряд (вторая стартовала до ответа первой) — обе через /chats, вторая хвостом', async () => {
    setMeFromServer(me(true));
    const sid = nextSid();
    // Полный снимок открытия «в полёте»: ответ отдаёт тест — вторая загрузка обязана
    // стартовать до него (fresh-цепочка) и взять курсор из ответа первой
    const gate = deferred<{ reset: boolean; messages: unknown[]; anchorIndex: number; anchorFp: string | null }>();
    m.getHistoryTail.mockImplementation(async (_s: string, q: { after: number; fp?: string }) =>
      q.after < 0 ? gate.promise : { reset: false, messages: [], anchorIndex: 2, anchorFp: 'fp2' });

    const chat = openChat(sid, 'proj-1');
    await flush();
    expect(callsChats(sid)).toBe(1);
    expect(queriesChats(sid).at(-1)).toMatchObject({ after: -1 }); // первая — полная

    await chat.first.send('иди'); // ход идёт: isWaiting=true
    emitStatus(sid, 'active');   // конец хода при летящем снимке → fresh-цепочка (useSession.ts:534)
    await flush();
    expect(callsChats(sid)).toBe(1); // вторая ещё не стреляла — ждёт первый полёт

    gate.resolve({ reset: true, messages: [...DONE_TURN], anchorIndex: 2, anchorFp: 'fp2' });
    await flush();
    expect(callsChats(sid)).toBe(2); // оба запроса — через разрешённую ручку
    expect(callsSessions(sid)).toBe(0);
    expect(queriesChats(sid).at(1)!.after).toBeGreaterThanOrEqual(0); // вторая — хвост по курсору первой
    expect(chat.render().items).toHaveLength(3); // и гонка, и склейка не сломаны

    chat.unmount();
  });

  it('ребёнок: отказ запроса не даёт нового необработанного исключения; цепочка продолжит с новой ручки', async () => {
    setMeFromServer(me(true));
    const unhandled: unknown[] = [];
    const onUnhandled = (e: unknown) => { unhandled.push(e); };
    process.on('unhandledRejection', onUnhandled);
    try {
      const sid = nextSid();
      const gate = deferred<unknown[]>();
      // Первый полный запрос «в полёте» и отклоняется тестом; второй (после отказа курсора
      // нет — снова полный) получает ответ: как настоящий сервер, с персистнутой
      // пользовательской «иди» (иначе serverHistoryNewer верно сочлёт сервер отстающим)
      let firstFull = true;
      m.getHistoryTail.mockImplementation(async (_s: string, q: { after: number; fp?: string }) => {
        if (q.after < 0 && firstFull) { firstFull = false; return gate.promise; }
        return { reset: true, messages: [...DONE_TURN, user('иди')], anchorIndex: 2, anchorFp: 'fp2' };
      });

      const chat = openChat(sid, 'proj-1');
      await flush();
      await chat.first.send('иди');
      emitStatus(sid, 'active'); // вторая загрузка поставлена, пока первая в полёте
      await flush();

      // Та же судьба, что у взрослого: промис loadHistory отклонён, вызывающий его глотает
      gate.reject(new Error('403'));
      await flush();
      expect(unhandled).toHaveLength(0);
      // Курсора после отказа нет → продолжение идёт полным запросом той же разрешённой ручки
      expect(callsChats(sid)).toBe(2);
      expect(callsSessions(sid)).toBe(0);
      expect(queriesChats(sid).at(1)).toMatchObject({ after: -1 });
      expect(chat.render().items).toHaveLength(4); // DONE_TURN + «иди» — отказ первой не оставил ленту пустой

      chat.unmount();
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});

// --- CP-P0: resync мобильной ленты и fresh-снимки ---
// Возврат на вкладку чинится волной signalr.resync (её тесты — в signalr.test.ts); здесь —
// то, что волна делает с лентой: история только у смотримых чатов, снимок после разрыва —
// свежее летящего с до-разрывных времён, начальный снимок открытия — свежее hover-прогрева.
//
// Мутации:
//  • снять fresh в onReconnected (loadHistoryOnce без true) → тест «летящий с до-разрыва»
//    красный (снимок схлопнулся бы с устаревшим и дыра не закрылась);
//  • вернуть условие !isJoined && !isWatched в onReconnected → тест «без зрителя» красный
//    (холодный чат без зрителя получил бы загрузку);
//  • снять fresh в joinAndLoadHistory → тест «открытие во время hover-прогрева» красный
//    (начальный снимок схлопнулся бы с прогревом, снятым до входа в группу).
describe('useSession: CP-P0 resync и fresh-снимки', () => {
  const callsFor = (sid: string) => m.getHistory.mock.calls.filter(c => c[0] === sid).length;

  it('открытие во время hover-прогрева: начальный снимок FRESH, не схлопывается с прогревом', async () => {
    const sid = nextSid();
    // Прогрев начался раньше открытия и ещё в полёте: его снимок снят ДО входа в группу —
    // дыра между ним и живой подпиской не закрыта ничем, кроме нового снимка
    const gate = deferred<unknown[]>();
    m.getHistory.mockReturnValueOnce(gate.promise);
    warmSession(sid);
    await flush();
    expect(callsFor(sid)).toBe(1); // прогрев в полёте

    m.getHistory.mockResolvedValue([...DONE_TURN]);
    const chat = openChat(sid);
    await flush();
    expect(callsFor(sid)).toBe(1); // fresh ждёт летящий, своего запроса ещё нет

    gate.resolve([...DONE_TURN]);
    await flush();
    expect(callsFor(sid)).toBe(2); // прогрева + ровно один fresh после него
    expect(chat.render().items).toHaveLength(3);
    chat.unmount();
  });

  it('реконнект не грузит историю у чата без зрителя', async () => {
    const sid = nextSid();
    m.getHistory.mockResolvedValue([...DONE_TURN]);
    const chat = openChat(sid);
    await flush();
    chat.unmount(); // ушли: запись осталась в сторе холодной, зрителя нет
    const before = callsFor(sid); // 1: при открытии

    await m.reconnectHandlers[0]!();
    await flush();

    expect(callsFor(sid)).toBe(before); // «скрытые чаты не загружают историю»: нового запроса нет
  });

  it('реконнект: летящий с до-разрыва снимок ждётся, после него берётся fresh', async () => {
    const sid = nextSid();
    m.getHistory.mockResolvedValue([...DONE_TURN]);
    const chat = openChat(sid);
    await flush();
    const before = callsFor(sid); // 1: начальный снимок

    // Запрос «с до-разрывных времён» в полёте: его ответ снят раньше дыры и её не покрывает
    const gate = deferred<unknown[]>();
    m.getHistory.mockReturnValueOnce(gate.promise);
    emitStatus(sid, 'active'); // смотримый простаивающий чат: не-fresh, обычный хвост
    await flush();
    expect(callsFor(sid)).toBe(before + 1); // летящий начался

    void m.reconnectHandlers[0]!();
    await flush();
    expect(callsFor(sid)).toBe(before + 1); // fresh ждёт летящий, параллельного не плодит

    gate.resolve([...DONE_TURN]);
    await flush();
    expect(callsFor(sid)).toBe(before + 2); // после летящего — ровно один fresh-снимок
    chat.unmount();
  });
});

// ── M2-W3д (пункт 3, вердикт 91157dee): модульная noteCompanionSwitchIn ──
// Хосты мобильных тел (WorkspacePage/ChatsPage) зовут её через ctx.onCompanionSwitch
// сессионных панелей: выбор собеседника из панели ставит разделитель смены и
// «замораживает» автора прежних live-реплик — тот же вызов, что у
// ChatPanel.handleCompanionChange. Хук noteCompanionSwitch обёртывает эту же функцию.
describe('noteCompanionSwitchIn: разделитель и заморозка автора', () => {
  it('разделитель в хвосте, live-текст без personaId заморожен прежним автором', async () => {
    const { _store } = __test;
    const sid = nextSid();
    const chat = openChat(sid);
    await flush();
    // Live-реплика прежнего собеседника: personaId нет (сервер её ещё не прислал)
    _store.set(sid, {
      ..._store.get(sid)!,
      items: [{ kind: 'text', text: 'реплика прежнего', ts: 1 } as ChatItem],
    });
    noteCompanionSwitchIn(sid, 'Новая', 'per-old');
    const items = chat.render().items;
    expect(items.at(-1)).toMatchObject({ kind: 'companion_switched', label: 'Новая' });
    // Заморозка автора: live-текст сохраняет прежний personaId — ChatItemView
    // не перерисует его аватаром новой персоны
    expect(items[0]).toMatchObject({ kind: 'text', personaId: 'per-old' });
    chat.unmount();
  });

  it('пустая лента — без разделителя (тот же страж, что у ChatPanel)', async () => {
    const sid = nextSid();
    const chat = openChat(sid);
    await flush();
    noteCompanionSwitchIn(sid, 'Новая', null);
    // Смена в пустом чате невидима: разделитель не ставится, лента пуста
    expect(chat.render().items).toHaveLength(0);
    chat.unmount();
  });
});

// ── LS-1: мгновенный показ ручной отправки — слой «Отправляется…» ──
// Ручная отправка (send, auto=false) заводит запись ChatState.outbox СИНХРОННО с isWaiting,
// до joinTracked; исход хаба заменяет показ: started — тем же setState снимает запись и
// добавляет user_message в хвост items, остальные (queued, queued-preempted, refused,
// catch) запись снимают. Переход — по localId, не по тексту. Запись не покидает вкладку
// (вне items и PERSISTED_KINDS) и защищает ленту от выселения, пока висит.
describe('useSession: мгновенный показ ручной отправки (LS-1)', () => {
  type Outcome = 'started' | 'queued' | 'queued-preempted' | 'refused';

  it('LS1-T1: запись «Отправляется…» видна до ответа sendMessage, в items реплики нет', async () => {
    const sid = nextSid();
    const chat = openChat(sid);
    await flush();

    const gate = deferred<Outcome>();
    m.sendMessage.mockReturnValueOnce(gate.promise);
    const p = chat.first.send('привет');
    // Join успел, ответ sendMessage ещё в полёте: запись видна до ответа хаба.
    // Синхронность («до joinTracked») — отдельный кейс LS1-T2
    await flush();
    const st = chat.render();
    expect(st.outbox).toHaveLength(1);
    expect(st.outbox[0]).toMatchObject({ text: 'привет', state: 'sending' });
    expect(st.items.some(i => i.kind === 'user_message')).toBe(false);
    expect(st.isWaiting).toBe(true); // композер заблокирован тем же setState

    gate.resolve('started');
    await p;
    expect(chat.render().outbox).toHaveLength(0);
    chat.unmount();
  });

  it('LS1-T2: задержка joinSession — показ до разрешения, после started один user_message и пустой слой', async () => {
    const sid = nextSid();
    const chat = openChat(sid);
    await flush();

    // Хаб подвешен: send записал слой, но до sendMessage ещё не дошёл
    const joinGate = deferred<void>();
    m.joinSession.mockReturnValueOnce(joinGate.promise);
    const p = chat.first.send('привет');
    await flush();
    expect(chat.render().outbox).toHaveLength(1);
    expect(chat.render().items.some(i => i.kind === 'user_message')).toBe(false);
    expect(m.sendMessage).not.toHaveBeenCalled(); // до ответа хаба дело не дошло

    joinGate.resolve();
    await p;
    const st = chat.render();
    expect(st.outbox).toHaveLength(0);
    expect(st.items.filter(i => i.kind === 'user_message')).toHaveLength(1);
    expect(st.items.at(-1)).toMatchObject({ kind: 'user_message', text: 'привет' });
    chat.unmount();
  });

  it('LS1-T3: started — один баллон с текстом и attachedPaths', async () => {
    const sid = nextSid();
    const chat = openChat(sid);
    await flush();

    await chat.first.send('делай', ['/p/shot.png']);
    const st = chat.render();
    expect(st.outbox).toHaveLength(0);
    const balloons = st.items.filter(i => i.kind === 'user_message');
    expect(balloons).toHaveLength(1);
    expect(balloons[0]).toMatchObject({ kind: 'user_message', text: 'делай', attachedPaths: ['/p/shot.png'] });
    chat.unmount();
  });

  it('LS1-T4: queued — pending_messages до ответа, после ответа слой пуст и одна карточка очереди', async () => {
    const sid = nextSid();
    const chat = openChat(sid);
    await flush();

    const gate = deferred<Outcome>();
    m.sendMessage.mockReturnValueOnce(gate.promise);
    const p = chat.first.send('делай');

    // Сервер уже поставил реплику в очередь и разослал снимок — ДО возврата исход-результата
    m.messageHandlers.forEach(h => h({
      type: 'pending_messages', sessionId: sid,
      items: [{ id: 'pm-1', text: 'делай', enqueuedAt: new Date().toISOString(), kind: 'user' }],
    }));
    expect(chat.render().pending).toHaveLength(1); // карточку дала очередь
    expect(chat.render().outbox).toHaveLength(1);  // слой ещё на месте: исход не пришёл

    gate.resolve('queued');
    await p;
    const st = chat.render();
    expect(st.outbox).toHaveLength(0); // исход снял запись — двойного показа нет
    expect(st.pending).toHaveLength(1); // показ реплики остаётся единственный — карточка очереди
    chat.unmount();
  });

  it('LS1-T5: queued-preempted — слой пуст, отметка «Прервано» одна', async () => {
    const sid = nextSid();
    const chat = openChat(sid);
    await flush();

    m.sendMessage.mockResolvedValueOnce('queued-preempted');
    await chat.first.send('делай, не спрашивай');
    const st = chat.render();
    expect(st.outbox).toHaveLength(0);
    expect(st.items.filter(i => i.kind === 'interrupted')).toHaveLength(1);
    chat.unmount();
  });

  it('LS1-T7: повтор одного текста — две записи в полёте, после started два баллона', async () => {
    const sid = nextSid();
    const chat = openChat(sid);
    await flush();

    const p1 = chat.first.send('делай');
    const p2 = chat.first.send('делай');
    // Две отправки — две РАЗНЫЕ записи (разные localId), даже при одинаковом тексте
    const outbox = chat.render().outbox;
    expect(outbox).toHaveLength(2);
    expect(new Set(outbox.map(o => o.localId)).size).toBe(2);

    await Promise.all([p1, p2]); // 'started' по умолчанию у обеих
    const st = chat.render();
    expect(st.outbox).toHaveLength(0);
    expect(st.items.filter(i => i.kind === 'user_message' && i.text === 'делай')).toHaveLength(2);
    chat.unmount();
  });

  it('LS1-T8: смена чата — запись не переносится в соседний, ответ приходит в свой', async () => {
    const sidA = nextSid();
    const sidB = nextSid();
    const chatA = openChat(sidA);
    await flush();

    const gate = deferred<Outcome>();
    m.sendMessage.mockReturnValueOnce(gate.promise);
    const pA = chatA.first.send('привет');
    expect(chatA.render().outbox).toHaveLength(1);

    // Открыли соседний чат: его слой пуст — запись не «переехала» вместе с вкладкой
    const chatB = openChat(sidB);
    await flush();
    expect(chatB.render().outbox).toHaveLength(0);

    // Ответ приходит в свою сессию: запись A снята, баллон — в ленте A
    gate.resolve('started');
    await pA;
    expect(chatA.render().outbox).toHaveLength(0);
    expect(chatA.render().items.filter(i => i.kind === 'user_message')).toHaveLength(1);
    expect(chatB.render().outbox).toHaveLength(0);
    expect(chatB.render().items.some(i => i.kind === 'user_message')).toBe(false);
    chatA.unmount();
    chatB.unmount();
  });

  it('LS1-T9: auto=true — записи нет (инвариант: запись создаёт только send(auto=false))', async () => {
    const sid = nextSid();
    const chat = openChat(sid);
    await flush();

    await chat.first.send('авто-вход', [], undefined, { auto: true });
    const st = chat.render();
    expect(st.outbox).toHaveLength(0);
    // И опережающего баллона по-прежнему нет: авто-ввод сервер сам рассылает user_message
    expect(st.items.filter(i => i.kind === 'user_message')).toHaveLength(0);
    chat.unmount();
  });

  it('LS1-T14: холодная лента с незавершённой отправкой не выселяется', async () => {
    const { _store } = __test;
    const sid = nextSid();
    const MB = 1024 * 1024;
    // Цель: холодная (без зрителя) живая лента с записью в outbox — send её не дождался
    _store.set(sid, {
      ...initialChatState(),
      isJoined: true, isWaiting: true,
      items: [{ kind: 'user_message', text: 'привет' }],
      outbox: [{ localId: 'ls-999', text: 'привет', attachedPaths: [], mode: null, seen: 0, state: 'sending' }],
      historyBytes: 1 * MB,
    });
    // Восемь холодных лент по 4 МиБ: весовой бюджет (24 МиБ) превышен — выселение идёт
    for (let i = 0; i < 8; i++)
      _store.set(`cold_ls1_${sid}_${i}`, { ...initialChatState(), historyBytes: 4 * MB });

    // Триггер: открыть чат и тут же уйти — cleanup последнего зрителя зовёт evictColdSessions.
    // Ушедший — «последняя покинутая» (свежайшая метка), его не трогает ни один предел
    const trig = nextSid();
    const chat = openChat(trig);
    await flush();
    chat.unmount();

    // Цель — самая старая из холодных (метка 0, вставлена первой): выселение доходит до неё
    const st = _store.get(sid);
    expect(st, 'лента с отправкой выселена вовсе').toBeTruthy();
    expect(st!.isShell, 'лента с отправкой сброшена до оболочки').toBeFalsy();
    expect(st!.outbox).toHaveLength(1);
    expect(st!.items).toHaveLength(1);

    // Уборка следов теста из модульного стора
    for (let i = 0; i < 8; i++) _store.delete(`cold_ls1_${sid}_${i}`);
    _store.delete(sid);
  });

  // c2 (гонка): две отправки ОДНОГО текста в полёте, ответы в обратном порядке. Снятие
  // записи идёт по localId — ответ снимает свою запись, чужую не трогает. Мутация «снимать
  // по тексту» делает первый ответ красным ровно здесь: снялись бы обе записи.
  it('LS1-T7R: две отправки одного текста в полёте — ответы в обратном порядке, исход по localId', async () => {
    const sid = nextSid();
    const chat = openChat(sid);
    await flush();

    const gateA = deferred<Outcome>();
    const gateB = deferred<Outcome>();
    m.sendMessage.mockImplementationOnce(() => gateA.promise).mockImplementationOnce(() => gateB.promise);
    const pA = chat.first.send('делай');
    const pB = chat.first.send('делай');
    expect(chat.render().outbox).toHaveLength(2);
    const firstId = chat.render().outbox[0]!.localId; // запись первой отправки

    // Ответ ПЕРОЙ приходит первым (обратный порядок): снимает свою запись — первая остаётся
    gateB.resolve('started');
    await pB;
    let st = chat.render();
    expect(st.outbox).toHaveLength(1);
    expect(st.outbox[0]!.localId, 'снята не своя запись').toBe(firstId);
    expect(st.items.filter(i => i.kind === 'user_message')).toHaveLength(1);

    // Ответ второй: слой пуст, в ленте два баллона
    gateA.resolve('started');
    await pA;
    st = chat.render();
    expect(st.outbox).toHaveLength(0);
    expect(st.items.filter(i => i.kind === 'user_message' && i.text === 'делай')).toHaveLength(2);
    chat.unmount();
  });
});

// Отказ и обрыв ручной отправки (LS-2): три ветки catch send (упавший join / отказ
// хаба HubException / иное отклонение sendMessage), исход 'refused' с возвратом
// текста в композер, состояние 'unconfirmed' при неизвестном исходе и его сверка
// с сервером (правило 1 — live-событие, правило 2 — очередь, правило 3 — снимок).
// Инвариант: ни один путь не переотправляет реплику сам — только клик «Повторить»;
// текст ручной реплики не теряется — composerRestore с append.
describe('useSession: отказ и обрыв ручной отправки (LS-2)', () => {
  type Outcome = 'started' | 'queued' | 'queued-preempted' | 'refused';

  // Ошибка транспорта: НЕ содержит маркер «HubException: » — исход неизвестен
  const TRANSPORT_ERROR = 'Failed to invoke. The connection state changed';

  // Отправка, упавшая на транспорте: запись остаётся 'unconfirmed'
  const droppedSend = async (chat: ReturnType<typeof openChat>, text = 'делай',
    paths: string[] = [], mode?: string) => {
    m.sendMessage.mockRejectedValueOnce(new Error(TRANSPORT_ERROR));
    await chat.first.send(text, paths, mode);
    const rec = chat.render().outbox[0];
    expect(rec, 'после обрыва запись на месте').toBeTruthy();
    expect(rec.state).toBe('unconfirmed');
    return rec!;
  };

  // --- Исход 'refused': снятие записи и composerRestore (текст, вложения, режим) ---

  it('LS2-T6a: refused — карточка ошибки ПРИШЛА ДО ответа хаба: слой пуст, одна карточка, restore', async () => {
    const sid = nextSid();
    const chat = openChat(sid);
    await flush();

    const gate = deferred<Outcome>();
    m.sendMessage.mockReturnValueOnce(gate.promise);
    const p = chat.first.send('привет', ['/p/shot.png'], 'plan');

    // Живой сервер шлёт карточку отказа ДО возврата исхода
    m.messageHandlers.forEach(h => h({ type: 'error', sessionId: sid, text: 'Реплика не принята', canRetry: false }));
    gate.resolve('refused');
    await p;

    const st = chat.render();
    expect(st.outbox).toHaveLength(0);            // слой пуст — запись снята
    expect(st.items.filter(i => i.kind === 'error')).toHaveLength(1); // карточка серверная, одна
    expect(st.items.filter(i => i.kind === 'user_message')).toHaveLength(0); // своего баллона нет
    expect(st.composerRestore).toMatchObject({
      text: 'привет', attachedPaths: ['/p/shot.png'], mode: 'plan', append: true,
    });
    chat.unmount();
  });

  it('LS2-T6b: refused — карточка ошибки ПОСЛЕ ответа хаба: та же картина', async () => {
    const sid = nextSid();
    const chat = openChat(sid);
    await flush();

    const gate = deferred<Outcome>();
    m.sendMessage.mockReturnValueOnce(gate.promise);
    const p = chat.first.send('привет', ['/p/shot.png'], 'plan');
    gate.resolve('refused');
    await p;

    // До прихода карточки: слой уже пуст, restore уже стоит
    let st = chat.render();
    expect(st.outbox).toHaveLength(0);
    expect(st.composerRestore).toMatchObject({ text: 'привет', attachedPaths: ['/p/shot.png'], mode: 'plan' });

    m.messageHandlers.forEach(h => h({ type: 'error', sessionId: sid, text: 'Реплика не принята', canRetry: false }));
    st = chat.render();
    expect(st.items.filter(i => i.kind === 'error')).toHaveLength(1);
    expect(st.outbox).toHaveLength(0);
    chat.unmount();
  });

  // --- Ветки catch: HubException и упавший join — error-карточка + restore ---

  it('LS2-T15: HubException из SendMessage — error-карточка, composerRestore, слой пуст', async () => {
    const sid = nextSid();
    const chat = openChat(sid);
    await flush();

    m.sendMessage.mockRejectedValueOnce(new Error(
      "An unexpected error occurred invoking 'SendMessage' on the server. HubException: not_chat_author: Только автор хода или владелец проекта"));
    await chat.first.send('привет', ['/p/shot.png'], 'plan');

    const st = chat.render();
    expect(st.outbox).toHaveLength(0);
    expect(st.isWaiting).toBe(false);
    const errs = st.items.filter(i => i.kind === 'error') as Extract<ChatItem, { kind: 'error' }>[];
    expect(errs).toHaveLength(1);
    expect(errs[0].text).toContain('Ошибка отправки');
    expect(st.composerRestore).toMatchObject({
      text: 'привет', attachedPaths: ['/p/shot.png'], mode: 'plan', append: true,
    });
    chat.unmount();
  });

  it('LS2-T15b: падение join до sendMessage — error-карточка, composerRestore, отправки в хаб не было', async () => {
    const sid = nextSid();
    const chat = openChat(sid);
    await flush();

    m.joinSession.mockRejectedValueOnce(new Error('Соединение потеряно'));
    await chat.first.send('привет', ['/p/shot.png'], 'plan');

    expect(m.sendMessage, 'до sendMessage дело не дошло').not.toHaveBeenCalled();
    const st = chat.render();
    expect(st.outbox).toHaveLength(0);
    expect(st.isWaiting).toBe(false);
    expect(st.items.filter(i => i.kind === 'error')).toHaveLength(1);
    expect(st.composerRestore).toMatchObject({
      text: 'привет', attachedPaths: ['/p/shot.png'], mode: 'plan', append: true,
    });
    chat.unmount();
  });

  it('LS2-T15a: send(auto=true) после падения join — composerRestore не ставится', async () => {
    const sid = nextSid();
    const chat = openChat(sid);
    await flush();

    m.joinSession.mockRejectedValueOnce(new Error('Соединение потеряно'));
    await chat.first.send('авто-вход', [], undefined, { auto: true });

    const st = chat.render();
    expect(st.composerRestore, 'авто-ввод не возвращается в композер').toBe(null);
    expect(st.items.filter(i => i.kind === 'error')).toHaveLength(1); // карточка — как и была
    expect(st.outbox).toHaveLength(0);
    chat.unmount();
  });

  // LS-3 (кандидат 9 из 4f44d8de): мутация guard'а «!auto» в ветке 'unconfirmed'
  // эквивалентна — по пустому слою auto-отправки map не находит что менять. Тест
  // фиксирует ПОВЕДЕНИЕ ветки auto+обрыв, а не мутацию: записи для сверки нет,
  // error-карточка соврала бы (сервер мог принять реплику), isWaiting держится
  // до серверного события или реконнекта.
  it('LS2-T15c: send(auto=true) с транспортной ошибкой — записи нет, error-карточки нет, isWaiting держится', async () => {
    const sid = nextSid();
    const chat = openChat(sid);
    await flush();

    // Ошибка транспорта без маркера «HubException: » — исход неизвестен
    m.sendMessage.mockRejectedValueOnce(new Error(TRANSPORT_ERROR));
    await chat.first.send('авто-вход', [], undefined, { auto: true });

    const st = chat.render();
    expect(st.outbox, 'записи для auto-отправки не создаётся').toHaveLength(0);
    expect(st.items.filter(i => i.kind === 'error'), 'error-карточка соврала бы — реплика могла дойти').toHaveLength(0);
    expect(st.isWaiting, 'isWaiting держим: ход мог стартовать на сервере').toBe(true);
    expect(st.composerRestore, 'авто-ввод не возвращается в композер').toBe(null);
    chat.unmount();
  });

  // c2 (гонка, LS-2-доработка): две параллельные отправки, обе joinTracked ждут один
  // упавший старт соединения — оба catch проходят в одном macrotask, и одиночный слот
  // composerRestore показал бы композеру только последний текст. Мутация «оставить
  // одиночный слот» краснит ровно эти тесты; «не понижать isWaiting» — T16b.
  it('LS2-T16: две параллельные отправки, отказ в один macrotask — композер копит оба текста', async () => {
    const sid = nextSid();
    const chat = openChat(sid);
    await flush();

    // Офлайн: обеим отправкам достался ОДИН уже отвергнутый промис старта соединения
    const fail = Promise.reject(new Error('Соединение потеряно'));
    m.joinSession.mockReturnValue(fail);
    const pA = chat.first.send('первый');
    const pB = chat.first.send('второй', ['/p/b.png']);
    await Promise.all([pA, pB]);

    const st = chat.render();
    // Оба текста в композере: прежний не затёрт, порядок детерминирован, дублей нет
    expect(st.composerRestore?.text).toBe('первый\nвторой');
    expect(st.composerRestore?.text?.split('\n')).toHaveLength(2);
    expect(st.composerRestore?.attachedPaths).toEqual(['/p/b.png']);
    expect(st.composerRestore?.append).toBe(true);
    // Оба отказа отмечены: по карточке на отправку, слой пуст, флаг снял последний полёт
    expect(st.items.filter(i => i.kind === 'error')).toHaveLength(2);
    expect(st.outbox).toHaveLength(0);
    expect(st.isWaiting).toBe(false);
    chat.unmount();
  });

  it('LS2-T16b: A упал, B ещё в полёте — isWaiting не понижается, restore копится', async () => {
    const sid = nextSid();
    const chat = openChat(sid);
    await flush();

    const gateB = deferred<void>();
    m.joinSession
      .mockRejectedValueOnce(new Error('Соединение потеряно'))
      .mockReturnValueOnce(gateB.promise);
    const pA = chat.first.send('первый');
    const pB = chat.first.send('второй');
    await pA;

    // A отмечен, но B ещё летит: флаг держим, restore содержит только A
    let st = chat.render();
    expect(st.isWaiting, 'isWaiting понижен при другом активном полёте').toBe(true);
    expect(st.outbox).toHaveLength(1);
    expect(st.composerRestore?.text).toBe('первый');

    gateB.reject(new Error('Соединение потеряно'));
    await pB;
    st = chat.render();
    expect(st.isWaiting).toBe(false);
    expect(st.composerRestore?.text).toBe('первый\nвторой');
    chat.unmount();
  });

  // --- Правило 3 (снимок): реконнект, возврат в чат, reloadHistory ---

  it('LS2-T10: обрыв → unconfirmed; реконнект со снимком, где реплика есть — запись снята, в ленте один экземпляр', async () => {
    const sid = nextSid();
    const chat = openChat(sid);
    await flush();

    const rec = await droppedSend(chat);
    expect(rec).toMatchObject({ text: 'делай', seen: 0, state: 'unconfirmed' });
    expect(chat.render().isWaiting, 'isWaiting не понижен: ход мог стартовать на сервере').toBe(true);

    // Реконнект: снимок с нашей репликой
    m.getHistory.mockResolvedValue([{ kind: 'user_message', text: 'делай' }]);
    await m.reconnectHandlers[0]!();
    await flush();

    const st = chat.render();
    expect(st.outbox).toHaveLength(0); // сверка сняла запись
    expect(st.items.filter(i => i.kind === 'user_message' && i.text === 'делай')).toHaveLength(1);
    chat.unmount();
  });

  it('LS2-T10b: обрыв в холодном чате, возврат через joinAndLoadHistory — реплика есть: снята; реплики нет: остаётся', async () => {
    const sid = nextSid();
    const chat = openChat(sid);
    await flush();
    await droppedSend(chat);
    chat.unmount(); // чат стал холодным: запись живёт в модульном сторе

    // Возврат с пустым снимком (реплики нет): запись остаётся
    m.getHistory.mockResolvedValue([]);
    const back1 = openChat(sid);
    await flush();
    expect(back1.render().outbox).toHaveLength(1);
    expect(back1.render().outbox[0].state).toBe('unconfirmed');
    back1.unmount();

    // Возврат со снимком, где реплика есть: запись снята
    m.getHistory.mockResolvedValue([{ kind: 'user_message', text: 'делай' }]);
    const back2 = openChat(sid);
    await flush();
    const st = back2.render();
    expect(st.outbox).toHaveLength(0);
    expect(st.items.filter(i => i.kind === 'user_message' && i.text === 'делай')).toHaveLength(1);
    back2.unmount();
  });

  it('LS2-T10c: сверка через reloadHistory (replay статуса active) — снимок с репликой гасит запись', async () => {
    const sid = nextSid();
    const chat = openChat(sid);
    await flush();
    await droppedSend(chat);

    m.getHistory.mockResolvedValue([{ kind: 'user_message', text: 'делай' }]);
    emitStatus(sid, 'active'); // конец хода — свежая перезагрузка истории
    await flush();

    const st = chat.render();
    expect(st.outbox).toHaveLength(0);
    expect(st.items.filter(i => i.kind === 'user_message' && i.text === 'делай')).toHaveLength(1);
    chat.unmount();
  });

  it('LS2-T11: unconfirmed переживает реконнект, если в снимке реплики нет', async () => {
    const sid = nextSid();
    const chat = openChat(sid);
    await flush();
    await droppedSend(chat);

    // Снимок применён (в ленте другие записи), но нашей реплики в нём нет
    m.getHistory.mockResolvedValue([{ kind: 'text', text: 'ответ агента' }]);
    await m.reconnectHandlers[0]!();
    await flush();

    const st = chat.render();
    expect(st.outbox).toHaveLength(1);
    expect(st.outbox[0]).toMatchObject({ text: 'делай', state: 'unconfirmed' });
    expect(st.items.filter(i => i.kind === 'text' && i.text === 'ответ агента')).toHaveLength(1); // снимок всё же применён
    chat.unmount();
  });

  it('LS2-T17: старая «моя» реплика с тем же текстом — обрыв новой отправки, снимок без новой: запись остаётся', async () => {
    const sid = nextSid();
    const old = [{ kind: 'user_message', text: 'делай', ts: 1 }];
    m.getHistory.mockResolvedValue(old);
    const chat = openChat(sid);
    await flush();

    m.sendMessage.mockRejectedValueOnce(new Error(TRANSPORT_ERROR));
    await chat.first.send('делай');
    expect(chat.render().outbox[0]).toMatchObject({ state: 'unconfirmed', seen: 1 });

    m.getHistory.mockResolvedValue(old);
    await m.reconnectHandlers[0]!();
    await flush();
    expect(chat.render().outbox).toHaveLength(1); // не погашена старой репликой
    chat.unmount();
  });

  // --- Правило 2 (очередь): pending_messages с kind 'user' ---

  it('LS2-T12: обрыв, затем pending_messages с kind user, тем же текстом и моим senderUserId — запись снята', async () => {
    meUserId.value = 'u-me';
    const sid = nextSid();
    const chat = openChat(sid);
    await flush();
    await droppedSend(chat);

    m.messageHandlers.forEach(h => h({
      type: 'pending_messages', sessionId: sid,
      items: [{ id: 'pm-1', text: 'делай', enqueuedAt: new Date().toISOString(), kind: 'user', senderUserId: 'u-me' }],
    }));

    const st = chat.render();
    expect(st.outbox).toHaveLength(0); // сервер реплику принял в очередь — исход известен
    expect(st.pending).toHaveLength(1); // карточка очереди остаётся единственным показом
    chat.unmount();
  });

  // --- Правило 1 (live): user_message в ленте ---

  it('LS2-T13: live user_message моей реплики с тем же текстом гасит unconfirmed, чужая — нет', async () => {
    meUserId.value = 'u-me';
    const sid = nextSid();
    const chat = openChat(sid);
    await flush();
    await droppedSend(chat);

    // Чужая (другой senderUserId) с тем же текстом — НЕ гасит
    m.messageHandlers.forEach(h => h({ type: 'user_message', sessionId: sid, text: 'делай', senderUserId: 'u-other' }));
    let st = chat.render();
    expect(st.outbox).toHaveLength(1);
    expect(st.outbox[0].state).toBe('unconfirmed');

    // Моя (senderUserId = мой) — гасит
    m.messageHandlers.forEach(h => h({ type: 'user_message', sessionId: sid, text: 'делай', senderUserId: 'u-me' }));
    st = chat.render();
    expect(st.outbox).toHaveLength(0);
    expect(st.items.filter(i => i.kind === 'user_message')).toHaveLength(2); // обе живые реплики в ленте
    chat.unmount();
  });

  // --- Действия слоя: «Повторить» / «Убрать» ---

  it('LS2-A1: «Повторить» зовёт send с тем же текстом и вложениями и ставит запись sending; «Убрать» снимает запись', async () => {
    const sid = nextSid();
    const chat = openChat(sid);
    await flush();
    const rec = await droppedSend(chat, 'делай', ['/p/shot.png'], 'plan');
    m.sendMessage.mockClear();

    // «Повторить»: send с тем же текстом, вложениями и режимом (ответ хаба в полёте —
    // записью 'sending' можно воспользоваться до исхода)
    const gate = deferred<Outcome>();
    m.sendMessage.mockReturnValueOnce(gate.promise);
    const p = chat.first.retryLocalSend(rec.localId);
    await flush(); // микро-таски join'а отработали: sendMessage уже позван, исход — в полёте
    let st = chat.render();
    expect(st.outbox, 'старая карточка снята, новая заведена').toHaveLength(1);
    expect(st.outbox[0]).toMatchObject({ text: 'делай', attachedPaths: ['/p/shot.png'], mode: 'plan', state: 'sending' });
    expect(m.sendMessage).toHaveBeenCalledWith(sid, 'делай', ['/p/shot.png'], 'plan', false);
    gate.resolve('started');
    await p;
    st = chat.render();
    expect(st.outbox).toHaveLength(0);
    expect(st.items.filter(i => i.kind === 'user_message' && i.text === 'делай')).toHaveLength(1);

    // «Убрать»: запись снимается, переотправки нет
    m.sendMessage.mockRejectedValueOnce(new Error(TRANSPORT_ERROR));
    await chat.first.send('убери меня');
    const rec2 = chat.render().outbox[0];
    expect(rec2.state).toBe('unconfirmed');
    chat.first.removeLocalSend(rec2.localId);
    st = chat.render();
    expect(st.outbox).toHaveLength(0);
    expect(m.sendMessage, '«Убрать» не отправляет').toHaveBeenCalledTimes(2); // провал + повтор
    chat.unmount();
  });

  // c2 (гонка): два параллельных «Повторить» по одному localId — один send.
  // Мутация «убрать проверку наличия записи по localId» краснит РОВНО здесь:
  // второй вызов ушёл бы в send снова (вызовов 2, записей 2).
  it('LS2-R1: гонка — два параллельных retryLocalSend с одним localId: один send, одна новая запись', async () => {
    const sid = nextSid();
    const chat = openChat(sid);
    await flush();
    const rec = await droppedSend(chat);
    m.sendMessage.mockClear();

    // Хаб в полёте: первый клик синхронно снял старую карточку — второй не находит что повторять
    const gate = deferred<Outcome>();
    m.sendMessage.mockReturnValueOnce(gate.promise);
    const p1 = chat.first.retryLocalSend(rec.localId);
    const p2 = chat.first.retryLocalSend(rec.localId);

    const stMid = chat.render();
    expect(stMid.outbox, 'новая запись одна').toHaveLength(1);
    expect(stMid.outbox[0].state).toBe('sending');

    gate.resolve('started');
    await Promise.all([p1, p2]);
    expect(m.sendMessage, 'переотправка ровно одна').toHaveBeenCalledTimes(1);
    const st = chat.render();
    expect(st.outbox).toHaveLength(0);
    expect(st.items.filter(i => i.kind === 'user_message' && i.text === 'делай')).toHaveLength(1);
    chat.unmount();
  });

  // LS-3 (guard из 4f44d8de, фиксация поведения hook'а, не разметки): повтор —
  // ручка только 'unconfirmed'. По 'sending' исход уже в пути — retryLocalSend
  // no-op: ни переотправки, ни подмены записи. Мутация «убрать проверку
  // состояния» краснит ровно этот кейс.
  it('LS2-R2: retryLocalSend по записи "sending" — no-op: переотправки нет, запись не подменена', async () => {
    const sid = nextSid();
    const chat = openChat(sid);
    await flush();

    // Запись ещё 'sending': sendMessage в полёте (исход не пришёл)
    const gate = deferred<Outcome>();
    m.sendMessage.mockReturnValueOnce(gate.promise);
    const p = chat.first.send('делай');
    await flush(); // join отработал, sendMessage позван — исход в полёте
    const rec = chat.render().outbox[0];
    expect(rec.state).toBe('sending');

    m.sendMessage.mockClear();
    await chat.first.retryLocalSend(rec.localId);
    expect(m.sendMessage, 'no-op: переотправки нет').not.toHaveBeenCalled();
    const stMid = chat.render();
    expect(stMid.outbox, 'запись не снята и не подменена').toHaveLength(1);
    expect(stMid.outbox[0].localId).toBe(rec.localId);

    gate.resolve('started');
    await p;
    expect(chat.render().outbox).toHaveLength(0); // исход первой отправки отработал штатно
    chat.unmount();
  });
});
