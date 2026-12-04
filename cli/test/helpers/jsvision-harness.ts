// Тестовый harness экрана B (CLI-TUI-17). Реального TTY нет: экран поднимается headless
// (createApplication без run(), кадры читаются через app.loop.renderRoot.buffer()).
// Адаптеры — настоящие: живой CatalogStore, настоящий CommandRegistry (тот же реестр,
// что читает REPL), FeedBackedRenderer → presentExternal живой сессии. Подставы —
// живая сессия (FakeLive), каталог (FakeCatalog) и fake-fetch: они перенесены из
// прежнего tui-harness (CLI-TUI-19) без изменения поведения.

import { resolveCapabilities } from '@jsvision/core';
import type { ScreenBuffer } from '@jsvision/core';

import { ApiClient, type FetchImpl } from '../../src/api/client.ts';
import { isSessionMode, type SessionDto } from '../../src/api/types.ts';
import {
  PERSONAL_SCOPE_KEY, projectScopeKey, CatalogStore,
} from '../../src/catalog/store.ts';
import type { SendOutcome } from '../../src/hub/client.ts';
import type { StoredMessage } from '../../src/protocol/storedMessages.ts';
import { historyFeedLines } from '../../src/session/controller.ts';
import type { FeedLine, SessionSnapshot } from '../../src/session/snapshot.ts';
import { createCommandRegistry, ContextStore, type CommandContext } from '../../src/terminal/commands.ts';
import { FeedBackedRenderer } from '../../src/terminal/feed-renderer.ts';
import { TerminalRenderer } from '../../src/terminal/renderer.ts';
import { JvApp, type JvTimer } from '../../src/tui/jsvision/app.ts';
import type { CatalogLoader, LiveScreen } from '../../src/tui/contracts.ts';

export type CallLog = {
  commands: Array<{ name: string; args: string[] }>;
  sends: string[];
  interrupts: number;
  permissionAnswers: string[];
  opened: string[];
  sent: string[];
  deniedOnEof: number;
  closed: number;
  setProject: Array<string | null>;
  /** Каждый запрос fake-fetch: «METHOD путь» (без origin). Тест меряет им «один запрос на действие». */
  requests: string[];
};

/** Живая сессия-подстава: только фиксирует вызовы и держит снимник. */
export class FakeLive implements LiveScreen {
  private current: SessionSnapshot;
  private listeners: Array<(snapshot: SessionSnapshot) => void> = [];
  private busy = false;
  private seq = 0;

  private readonly log: CallLog;
  private readonly renderer: TerminalRenderer | undefined;

  constructor(log: CallLog, renderer?: TerminalRenderer) {
    this.log = log;
    this.renderer = renderer;
    this.current = emptySnapshot();
  }

  /**
   * Настройки открытого чата, какие видит живой канал, — тот же публичный метод и тот же
   * смысл, что у настоящего контроллера: их ставит open (mode/personaId из DTO, model —
   * null до session_started), меняет settingsChanged (ответ смены, отсутствующее поле
   * сохраняет прежнее). Чата нет — null.
   */
  private settingsView: { model: string | null; mode: string | null; personaId: string | null } | null = null;

  /**
   * Тестовый knob (CLI-W3-4): отказ отправки. Тот же путь живого контроллера, что
   * отдаёт транспорт (бросает до ответа) — его ловит TuiActions и печатает строкой ленты.
   */
  sendError: Error | null = null;

  /**
   * Тестовый knob (доработка CLI-W3-4, д1): управляемая задержка ответа хаба. Когда
   * промис стоит, send() записывает запрос (log.sends — «отправил» уже факт) и ждёт его
   * разрешения тестом — пауза «отправил → первый токен» длится ровно столько, сколько
   * нужно проверяющему. Тот же приём, что gates в fake-hub. Без gate поведение не меняется.
   */
  sendGate: Promise<void> | null = null;

  settings(): { model: string | null; mode: string | null; personaId: string | null } | null {
    return this.settingsView;
  }

  /**
   * Тестовый knob: какое «видел» живой канал. Нужен для состояния дефекта 11e26191 —
   * режим канал знает (такой его делает session_started), собеседника тот кадр на wire
   * не несёт вовсе, а DTO чата его имеет. Тот же инвариант, что у контроллера: эти же
   * поля входят в снимник и поднимают новый кадр (settings() и snapshot() не расходятся).
   */
  setSettingsForTest(settings: { model: string | null; mode: string | null; personaId: string | null } | null): void {
    this.settingsView = settings;
    this.publish(settings ?? { model: null, mode: null, personaId: null });
  }

  settingsChanged(session: SessionDto): boolean {
    if (this.current.sessionId !== session.id) return false;
    const prev = this.settingsView;
    this.settingsView = {
      model: typeof session.model === 'string' && session.model !== '' ? session.model : prev?.model ?? null,
      mode: isSessionMode(session.mode) ? session.mode : prev?.mode ?? null,
      personaId: typeof session.personaId === 'string' && session.personaId !== '' ? session.personaId : prev?.personaId ?? null,
    };
    this.publish({ ...this.settingsView });
    return true;
  }

  /**
   * Тестовый knob (репро CLI-W3-1): история, которую живой канал «прочитал» при открытии.
   * open отдаёт её так же, как настоящий контроллер (controller.ts:1036-1043: readHistory →
   * { history, sameChat }). Без него репро не может сказать «лента историю не получила»:
   * подстава всегда возвращала пустой массив и обрезку печатать было бы не из чего.
   */
  private historyForOpen: StoredMessage[] = [];

  setHistoryForTest(history: StoredMessage[]): void {
    this.historyForOpen = history;
  }

  async open(session: SessionDto): Promise<{ history: StoredMessage[]; sameChat: boolean; seeded: boolean } | null> {
    this.log.opened.push(session.id);
    // То же правило, что у настоящего контроллера: повторное открытие того же чата
    // ленту не трогает — вызывающий по sameChat не печатает историю заново.
    const sameChat = this.current.sessionId === session.id;
    // Тот же порядок, что controller.open: mode/personaId — из DTO чата, model — null до
    // session_started («текущей модели чата» до первого хода нет); активности нового
    // поколения нет — «текущего шага» вне хода не бывает.
    this.settingsView = {
      model: null,
      mode: isSessionMode(session.mode) ? session.mode : null,
      personaId: typeof session.personaId === 'string' && session.personaId !== '' ? session.personaId : null,
    };
    // Тот же закон ленты, что у контроллера (controller.ts: «previous !== null &&
    // previous !== session.id»): строки прежнего ОТКРЫТОГО чата в новый не переходят;
    // первого открытия лента не трогает (на ней эхо команд и стартовое замечание).
    // Смена чата заполняет ленту историей нового (seed, CLI-W3-2: полная история до
    // живых событий, вызывающий по seeded не печатает хвост). Пустая история не сидит:
    // empty-state печатает вызывающий.
    const changesChat = this.current.sessionId !== null && !sameChat;
    const seedFeed = !sameChat && this.historyForOpen.length > 0;
    const feed = changesChat ? [] : this.current.feed;
    this.current = {
      ...this.current,
      sessionId: session.id,
      ...this.settingsView,
      activity: null,
      feed: seedFeed ? [...feed, ...historyFeedLines(this.historyForOpen)] : feed,
      revision: this.current.revision + 1,
    };
    this.publish();
    return { history: this.historyForOpen, sameChat, seeded: seedFeed };
  }

  flushBuffered(): void {}

  contextChanged(): void {}

  async send(text: string): Promise<SendOutcome | 'unknown'> {
    if (this.sendError !== null) throw this.sendError;
    this.log.sends.push(text);
    // Запрос ушёл (log.sends — факт для теста), ответ — когда его разрешит тест.
    if (this.sendGate !== null) await this.sendGate;
    return 'started';
  }

  async interrupt(): Promise<boolean> {
    this.log.interrupts += 1;
    return true;
  }

  isBusy(): boolean {
    return this.busy;
  }

  setBusy(busy: boolean): void {
    this.busy = busy;
    if (busy) this.seq += 1;
  }

  turnSeq(): number {
    return this.seq;
  }

  hasPendingPermission(): boolean {
    return this.current.permissionCount > 0;
  }

  async answerPermission(line: string): Promise<boolean> {
    this.log.permissionAnswers.push(line);
    this.current = { ...this.current, permissionCount: 0, revision: this.current.revision + 1 };
    this.publish();
    return true;
  }

  async submitSelectedPermission(): Promise<boolean> {
    return false;
  }

  permissionSelection(): null {
    return null;
  }

  async denyPendingOnEof(): Promise<void> {
    this.log.deniedOnEof += 1;
  }

  async close(): Promise<void> {
    this.log.closed += 1;
  }

  get pendingSnapshot() {
    return [];
  }

  get canRestore(): boolean {
    return this.restoreText !== null;
  }

  restoreText: string | null = null;

  /** Тот же путь, что у настоящего контроллера: prefill зоны ввода, только пустая строка. */
  restoreComposer(): boolean {
    if (this.restoreText === null) return false;
    if (this.renderer?.inputZone?.prefill?.(this.restoreText) !== true) return false;
    this.log.sent.push(this.restoreText);
    this.restoreText = null;
    return true;
  }

  snapshot(): SessionSnapshot {
    return this.current;
  }

  subscribe(listener: (snapshot: SessionSnapshot) => void): () => void {
    this.listeners.push(listener);
    return () => {
      this.listeners = this.listeners.filter((item) => item !== listener);
    };
  }

  /** Активные подписки на снимник: тест меряет «дубля подписки нет» и «после stop отписан». */
  listenerCount(): number {
    return this.listeners.length;
  }

  /** Новый кадр вида: revision двигает вызывающий (как publishState в контроллере). */
  publish(patch: Partial<SessionSnapshot> = {}): void {
    this.current = { ...this.current, ...patch, revision: this.current.revision + 1 };
    for (const listener of [...this.listeners]) {
      listener(this.current);
    }
  }

  /**
   * Строка отчётности вне хода (тот же путь, что presentExternal контроллера): входит
   * в ленту снимника и поднимает новый кадр — её рисует экран, не stdout.
   */
  presentExternal(line: FeedLine): void {
    this.current = { ...this.current, feed: [...this.current.feed, line], revision: this.current.revision + 1 };
    this.publish();
  }

  /** Кадр с older revision и другим содержимым: на него экран обязан не перерисовываться. */
  publishStale(): void {
    const stale: SessionSnapshot = {
      ...this.current,
      sessionId: 'чужой-старый',
      revision: this.current.revision - 1,
      feed: [{ kind: 'print', text: 'СТАРЫЙ-КАДР', style: 'plain' }],
    };
    for (const listener of [...this.listeners]) {
      listener(stale);
    }
  }

  /**
   * Дать этот снимник как поздний: с revision ниже текущего. Тест сохраняет снимник
   * прежнего чата (с его активностью и настройками) и приносит его после смены чата —
   * guard обязан его отбить.
   */
  publishLate(snapshot: SessionSnapshot): void {
    const late: SessionSnapshot = { ...snapshot, revision: this.current.revision - 1 };
    for (const listener of [...this.listeners]) {
      listener(late);
    }
  }

  /**
   * Снимник прежнего чата с его номером и его содержимым, но НЕ старше текущего:
   * revision-guard его пропускает (так же, как живой — чат жил после смены), и экран
   * обязан по нему не менять состояние нового чата (CLI-W3-4: проверка sessionId).
   */
  publishLateOf(snapshot: SessionSnapshot): void {
    const late: SessionSnapshot = { ...snapshot, revision: this.current.revision + 1 };
    for (const listener of [...this.listeners]) {
      listener(late);
    }
  }
}

function emptySnapshot(): SessionSnapshot {
  return {
    sessionId: null,
    revision: 0,
    epoch: 0,
    feed: [],
    streaming: false,
    streamTail: '',
    pending: [],
    permissionCount: 0,
    permission: null,
    model: null,
    mode: null,
    personaId: null,
    activity: null,
  };
}

export const JV_NOW = new Date('2026-11-30T12:00:00.000Z');
export const JV_PROFILE = { serverUrl: 'http://srv.test', userId: 'u1' };

/** Живой стор: personal + p1 + p2 загружены. */
export function makeJvStore(): CatalogStore {
  const store = new CatalogStore();
  store.beginProjectsLoad();
  store.applyProjects(1, [
    { id: 'p1', name: 'AI Home', sessionCount: 2 },
    { id: 'p2', name: 'Мастерская', sessionCount: 1 },
  ]);
  store.beginScopeLoad(PERSONAL_SCOPE_KEY);
  store.applyScope(PERSONAL_SCOPE_KEY, 1, [
    { id: 'c1', name: 'Личный чат', projectId: null, updatedAt: '2026-11-29T10:00:00.000Z' },
    { id: 'c2', name: 'Другой личный', projectId: null, updatedAt: '2026-11-28T10:00:00.000Z' },
  ]);
  store.beginScopeLoad(projectScopeKey('p1'));
  store.applyScope(projectScopeKey('p1'), 1, [
    { id: 'c10', name: 'Проектный чат', projectId: 'p1', updatedAt: '2026-11-29T09:00:00.000Z' },
    { id: 'c11', name: 'Второй проектный', projectId: 'p1', updatedAt: '2026-11-28T09:00:00.000Z' },
  ]);
  store.beginScopeLoad(projectScopeKey('p2'));
  store.applyScope(projectScopeKey('p2'), 1, [
    { id: 'c20', name: 'Чат мастерской', projectId: 'p2', updatedAt: '2026-11-27T09:00:00.000Z' },
  ]);
  // CLI-W3-7: два фоновых хода в списке — те же условные данные, что в макете
  // (ide-jv-data.js: demoRunning у двух чатов AI Home). status — ровно тот, что
  // знает стор; экран по нему рисует ◐ и подложку строки хода.
  store.applyStatusChanged(projectScopeKey('p1'), 'c10', 'working');
  store.applyStatusChanged(projectScopeKey('p1'), 'c11', 'waiting');
  return store;
}

const CHATS_BY_ID: Record<string, { id: string; name: string; projectId: string | null; status: string; model?: string | null; mode?: string | null; personaId?: string | null }> = {
  // «Личный чат» — чат с настройками: собеседник и режим приходят из его DTO (тот же
  // порядок, что controller.open), модели до первого хода нет ни у какого чата.
  c1: { id: 'c1', name: 'Личный чат', projectId: null, status: 'active', mode: 'default', personaId: 'pers-kira' },
  c2: { id: 'c2', name: 'Другой личный', projectId: null, status: 'active' },
  c10: { id: 'c10', name: 'Проектный чат', projectId: 'p1', status: 'active' },
  c11: { id: 'c11', name: 'Второй проектный', projectId: 'p1', status: 'active' },
  c20: { id: 'c20', name: 'Чат мастерской', projectId: 'p2', status: 'active' },
};

/** Персоны контекста — та же форма ответа /api/personas, что читает реестр. */
const PERSONAS_BY_ID = [
  { id: 'pers-kira', name: 'Кира', handle: 'kira', projectId: null },
  { id: 'pers-maya', name: 'Майя', handle: 'maya', projectId: null },
  // Живая форма id персоны — 36-символьный UUID (дефект f27efd28 мерялся на нём).
  { id: '3ad87afa-4d2e-4c1b-9f8a-7e6d5c4b3a21', name: 'Лев', handle: 'lev', projectId: null },
];

/** Каталог моделей — та же форма ответа /api/models ({models:[…]}), что читает ApiClient. */
const MODEL_OPTIONS = [
  { value: 'claude-sonnet-5-5', displayName: 'Sonnet' },
  { value: 'claude-haiku-4-5', displayName: null },
];

/** Ответы fake-fetch: те же данные, что у стора (реальный реестр ходит по ним). */
const bodyOf = (url: string, method: string): unknown => {
  if (/\/api\/personas(\?|$)/.test(url)) return PERSONAS_BY_ID;
  if (/\/api\/models(\?|$)/.test(url)) return { models: MODEL_OPTIONS };
  const personaMatch = /\/api\/(?:chats|projects\/[^/]+\/sessions)\/([^/]+)\/persona$/.exec(url);
  if (personaMatch !== null && method === 'POST') {
    const id = personaMatch[1] ?? '';
    // Ответ — обновлённый Session с назначенным собеседником (тот же контракт ручки, что
    // читает реестр); значение фиксировано: тест проверяет путь смены, а не сервер.
    return { ...CHATS_BY_ID[id] ?? { id }, personaId: 'pers-maya' };
  }
  const modeMatch = /\/api\/chats\/([^/]+)\/mode$/.exec(url);
  if (modeMatch !== null && method === 'PUT') {
    const id = modeMatch[1] ?? '';
    return { ...CHATS_BY_ID[id] ?? { id }, mode: 'acceptEdits' };
  }
  const modelPut = /\/api\/chats\/([^/]+)$/.exec(url);
  if (modelPut !== null && method === 'PUT') {
    const id = modelPut[1] ?? '';
    return { ...CHATS_BY_ID[id] ?? { id }, model: 'claude-haiku-4-5' };
  }
  const chatMatch = /\/api\/chats\/([^/]+)$/.exec(url);
  if (chatMatch !== null) {
    const id = chatMatch[1] ?? '';
    return CHATS_BY_ID[id] ?? { id, name: 'Чат по id', projectId: null, status: 'active' };
  }
  if (method === 'POST' && /\/api\/chats$/.test(url)) {
    return { id: 'c-created', name: 'Новый чат', projectId: null, status: 'active' };
  }
  // Список личных чатов (GET /api/chats) — те же данные, что у стора: /chats без аргумента
  // читает ровно эту ручку (тот же путь, что REPL).
  if (method === 'GET' && /\/api\/chats$/.test(url)) {
    return [CHATS_BY_ID['c1'], CHATS_BY_ID['c2']];
  }
  if (method === 'POST' && /\/api\/projects\/[^/]+\/sessions$/.test(url)) {
    return { id: 'c-created-proj', name: 'Новый чат', projectId: 'p1', status: 'active' };
  }
  if (url.includes('/api/projects')) {
    return [
      { id: 'p1', name: 'AI Home', sessionCount: 2 },
      { id: 'p2', name: 'Мастерская', sessionCount: 1 },
    ];
  }
  if (url.includes('/api/projects/p1/sessions')) {
    return [CHATS_BY_ID['c10'], CHATS_BY_ID['c11']];
  }
  return [];
};

/**
 * Управляемые часы анимации (CLI-W3-4): setInterval регистрирует тик, но сам ничего не
 * ждёт — тики двигает тест своим advance(). Это «фейковые часы» c2: за 500 мс фиктивного
 * времени после конца хода номер кадра не растёт — потому что тест не ждёт реальных 500 мс,
 * а проверяет, что интервала больше нет.
 */
export class FakeTimer implements JvTimer {
  private next = 1;
  private readonly intervals = new Map<number, { callback: () => void; ms: number }>();

  setInterval(callback: () => void, ms: number): unknown {
    const id = this.next;
    this.next += 1;
    this.intervals.set(id, { callback, ms });
    return id;
  }

  clearInterval(handle: unknown): void {
    this.intervals.delete(Number(handle));
  }

  /** Прогнать фиктивное время ms: каждый живой интервал получает ровно свои тики. */
  advance(ms: number): void {
    for (const interval of [...this.intervals.values()]) {
      const ticks = Math.floor(ms / interval.ms);
      for (let i = 0; i < ticks; i += 1) interval.callback();
    }
  }

  /** Живые интервалы: доказательство «два Enter не дают двух таймеров». */
  activeCount(): number {
    return this.intervals.size;
  }
}

export type JvHarnessOptions = {
  width: number;
  height: number;
  theme?: 'light' | 'dark';
  startupNotice?: string | null;
  /**
   * Не поднимать экран сразу: тест сам вызывает app.start() — проверить состояние
   * ДО первого кадра (порядок «данные и замечание — до сборки», путь runTui).
   */
  lazy?: boolean;
  /**
   * Gate для fetch: для совпавшего URL ответ не вернётся, пока тест не поднимет gate —
   * «открытое в полёте» на настоящем реестре (тот же приём, что blockOpen в tui-actions).
   */
  gateFetch?: (url: string) => Promise<void> | null;
  /**
   * Свой транспорт вместо встроенной подставы: очередь ответов поиска решает сам тест
   * (поздние ответы, отказы, неполные тела). Встроенная подстава остаётся для прочих ручек.
   */
  fetchImpl?: FetchImpl;
  /** Пауза удалённого поиска; тест берёт 1 мс вместо 250, чтобы не ждать. */
  searchDebounceMs?: number;
  /**
   * Настоящий загрузчик области вместо записи в log.setProject. Нужен пробам
   * согласования выбора и подписки: журнал членства и снимки ведёт живой CatalogLive,
   * а экран остаётся настоящим (CLI-W3, доработка двойника).
   */
  realLoader?: Pick<CatalogLoader, 'setProject'>;
};

export type JvHarness = {
  app: JvApp;
  live: FakeLive;
  store: CatalogStore;
  context: ContextStore;
  log: CallLog;
  /** Управляемые часы анимации (CLI-W3-4): тест сам двигает тики и меряет их число. */
  timer: FakeTimer;
  /** Строки кадра: буфер renderRoot без zero-width-ячеек. */
  frame(): string[];
  frameText(): string;
  key(chord: string, mods?: { ctrl?: boolean; alt?: boolean; shift?: boolean }): void;
  /** Набранное в композер (черновик — состояние экрана, тест читает его как пользователь). */
  typeText(text: string): void;
  /** Физический клик: down+up по ячейке (1-based, как терминал). */
  click(x: number, y: number): void;
  /** Двойной клик: два down в окне multi-click (реальный clock цикла). */
  doubleClick(x: number, y: number): void;
  wheel(x: number, y: number, dir: 'up' | 'down'): void;
  /** Координаты строки кадра: первая строка, содержащая текст. */
  locate(text: string): { x: number; y: number } | null;
  resize(width: number, height: number): void;
};

export function makeJvHarness(options: JvHarnessOptions): JvHarness {
  const caps = resolveCapabilities({ env: {}, platform: 'linux' }).profile;
  const store = makeJvStore();

  const log: CallLog = {
    commands: [], sends: [], interrupts: 0, permissionAnswers: [], opened: [], sent: [],
    deniedOnEof: 0, closed: 0, setProject: [], requests: [],
  };
  // Писатель — FeedBackedRenderer: строки команд входят в ленту live (тот же путь, что
  // ставит runTui), и их рисует кадр. Прямых записей в out/err нет.
  let liveRef: FakeLive | null = null;
  const commandRenderer = new FeedBackedRenderer((line) => { liveRef?.presentExternal(line); });
  const live = new FakeLive(log, commandRenderer);
  liveRef = live;

  const fetchImpl: FetchImpl = options.fetchImpl ?? (async (url: RequestInfo | URL, init?: RequestInit) => {
    const target = String(url);
    const method = String(init?.method ?? 'GET').toUpperCase();
    const path = target.slice(target.indexOf('/api') >= 0 ? target.indexOf('/api') : 0);
    log.requests.push(`${method} ${path}`);
    // c2: «чат, которого сервер не отдаёт» — путь отказа открытия (404 → строка ленты).
    if (method === 'GET' && /\/api\/chats\/c2$/.test(target)) {
      return {
        ok: false,
        status: 404,
        text: () => Promise.resolve('{}'),
        headers: new Headers(),
      } as Response;
    }
    const gate = options.gateFetch?.(target);
    if (gate !== null && gate !== undefined) await gate;
    return {
      ok: true,
      status: 200,
      text: () => Promise.resolve(JSON.stringify(bodyOf(target, method))),
      headers: new Headers(),
    } as Response;
  });
  const api = new ApiClient(JV_PROFILE.serverUrl, fetchImpl);

  const context = new ContextStore();
  const commandContext: CommandContext = { api, token: 'Т', ctx: context, renderer: commandRenderer, session: live };
  // Настоящий реестр: тот же путь /use и /open, что читает REPL. Каждая выполненная
  // запись пишется в log.commands — тест измеряет «ни одной команды» фактом реестра,
  // а не только отсутствием запроса (отказ локального guard в ленте тоже виден).
  const registry = createCommandRegistry().map((spec) => ({
    ...spec,
    run: (c: CommandContext, args: string[]): Promise<void> => {
      log.commands.push({ name: spec.name, args });
      return spec.run(c, args);
    },
  }));
  const loader: CatalogLoader = {
    setProject: async (projectId: string | null) => {
      log.setProject.push(projectId);
      // Живой загрузчик (пробы согласования) отдаёт свой исход; без него область
      // считается подтверждённой: экранные пробы меряют UI, а не очередь каталога.
      if (options.realLoader !== undefined) return await options.realLoader.setProject(projectId);
      return { outcome: 'applied', projectId };
    },
  };

  // Управляемые часы — встроенные: экран получает их вместо реального setInterval,
  // тики двигает только тест своим advance().
  const timer = new FakeTimer();
  const app = new JvApp({
    live,
    registry,
    commandContext,
    loader,
    catalog: store,
    viewport: { width: options.width, height: options.height },
    caps,
    clock: () => JV_NOW,
    searchDebounceMs: options.searchDebounceMs,
    theme: options.theme,
    startupNotice: options.startupNotice,
    timer,
  });
  if (options.lazy !== true) app.start();

  const rowsOf = (buffer: ScreenBuffer): string[] =>
    buffer.rows().map((row) => {
      let s = '';
      for (const c of row) if (c.width !== 0) s += c.char;
      return s;
    });

  return {
    app,
    live,
    store,
    context,
    log,
    timer,
    frame(): string[] {
      return rowsOf(app.loop.renderRoot.buffer());
    },
    frameText(): string {
      return this.frame().join('\n');
    },
    key(chord: string, mods: { ctrl?: boolean; alt?: boolean; shift?: boolean } = {}): void {
      const printable = chord.length === 1;
      app.loop.dispatch({
        type: 'key',
        key: chord,
        ctrl: mods.ctrl === true,
        alt: mods.alt === true,
        shift: mods.shift === true,
        ...(printable ? { codepoint: chord.codePointAt(0) } : {}),
      });
    },
    typeText(text: string): void {
      for (const ch of text) this.key(ch);
    },
    click(x: number, y: number): void {
      app.loop.dispatch({ type: 'mouse', kind: 'down', button: 1, x, y });
      app.loop.dispatch({ type: 'mouse', kind: 'up', button: 1, x, y });
    },
    doubleClick(x: number, y: number): void {
      app.loop.dispatch({ type: 'mouse', kind: 'down', button: 1, x, y });
      app.loop.dispatch({ type: 'mouse', kind: 'up', button: 1, x, y });
      app.loop.dispatch({ type: 'mouse', kind: 'down', button: 1, x, y });
      app.loop.dispatch({ type: 'mouse', kind: 'up', button: 1, x, y });
    },
    wheel(x: number, y: number, dir: 'up' | 'down'): void {
      app.loop.dispatch({ type: 'wheel', dir, x, y, shift: false, alt: false, ctrl: false });
    },
    locate(text: string): { x: number; y: number } | null {
      const rows = this.frame();
      for (let r = 0; r < rows.length; r += 1) {
        const c = rows[r]!.indexOf(text);
        if (c >= 0) return { x: c + 1, y: r + 1 };
      }
      return null;
    },
    resize(width: number, height: number): void {
      app.loop.resize({ width, height });
    },
  };
}
