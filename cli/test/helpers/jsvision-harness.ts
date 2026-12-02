// Тестовый harness экрана B (CLI-TUI-17). Реального TTY нет: экран поднимается headless
// (createApplication без run(), кадры читаются через app.loop.renderRoot.buffer()).
// Адаптеры — настоящие: живой CatalogStore, настоящий CommandRegistry (тот же реестр,
// что читает REPL), FeedBackedRenderer → presentExternal живой сессии. Подставы —
// живая сессия (FakeLive), каталог (FakeCatalog), «Недавние» (FakeRecent) и fake-fetch:
// они перенесены из прежнего tui-harness (CLI-TUI-19) без изменения поведения.

import { resolveCapabilities } from '@jsvision/core';
import type { ScreenBuffer } from '@jsvision/core';

import { ApiClient, type FetchImpl } from '../../src/api/client.ts';
import type { SessionDto } from '../../src/api/types.ts';
import {
  PERSONAL_SCOPE_KEY, projectScopeKey, CatalogStore,
  type CatalogChat, type Unsubscribe,
} from '../../src/catalog/store.ts';
import type { RecentOpenRecord } from '../../src/config.ts';
import type { FeedLine, SessionSnapshot } from '../../src/session/snapshot.ts';
import { createCommandRegistry, ContextStore, type CommandContext } from '../../src/terminal/commands.ts';
import { FeedBackedRenderer } from '../../src/terminal/feed-renderer.ts';
import { TerminalRenderer } from '../../src/terminal/renderer.ts';
import { JvApp } from '../../src/tui/jsvision/app.ts';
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

  async open(session: SessionDto): Promise<{ history: never[]; sameChat: boolean } | null> {
    this.log.opened.push(session.id);
    // То же правило, что у настоящего контроллера: повторное открытие того же чата
    // ленту не трогает — вызывающий по sameChat не печатает историю заново.
    const sameChat = this.current.sessionId === session.id;
    this.current = { ...this.current, sessionId: session.id, revision: this.current.revision + 1 };
    this.publish();
    return { history: [], sameChat };
  }

  flushBuffered(): void {}

  contextChanged(): void {}

  async send(text: string): Promise<void> {
    this.log.sends.push(text);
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
  };
}

/** Каталог-подстава: та же форма getters, что у CatalogStore, без его мутаций. */
export class FakeCatalog {
  private projects: Array<{ id: string; name: string; count: number }> = [];
  private chats = new Map<string, CatalogChat>();
  private idsByScope = new Map<string, string[]>();

  constructor() {
    this.idsByScope.set(PERSONAL_SCOPE_KEY, []);
  }

  /** Подписка на изменение снимка: подстава ни о чём не извещает — тест зовет app напрямую. */
  subscribe(_listener: () => void): Unsubscribe {
    return () => {};
  }

  setProjects(items: Array<{ id: string; name: string; count: number }>): void {
    this.projects = items;
    for (const item of items) {
      if (!this.idsByScope.has(projectScopeKey(item.id))) this.idsByScope.set(projectScopeKey(item.id), []);
    }
  }

  setChats(scopeKey: string, chats: Array<Partial<CatalogChat> & { id: string }>): void {
    const ids: string[] = [];
    for (const chat of chats) {
      const full: CatalogChat = {
        id: chat.id,
        name: chat.name ?? null,
        projectId: chat.projectId !== undefined ? chat.projectId : scopeKey === PERSONAL_SCOPE_KEY ? null : scopeKey.slice('project:'.length),
        status: chat.status ?? null,
        updatedAt: chat.updatedAt ?? null,
      };
      this.chats.set(full.id, full);
      ids.push(full.id);
    }
    this.idsByScope.set(scopeKey, ids);
  }

  scopeKeys(): string[] {
    return [PERSONAL_SCOPE_KEY, ...this.projects.map((project) => projectScopeKey(project.id))];
  }

  project(id: string) {
    const found = this.projects.find((project) => project.id === id);
    return found ? { id: found.id, name: found.name, sessionCount: found.count } : undefined;
  }

  projectChatCount(projectId: string): number {
    if (projectId === '') return this.idsByScope.get(PERSONAL_SCOPE_KEY)?.length ?? 0;
    const scope = this.idsByScope.get(projectScopeKey(projectId));
    if (scope !== undefined) return scope.length;
    return this.projects.find((project) => project.id === projectId)?.count ?? 0;
  }

  chatsOf(scopeKey: string): string[] {
    return [...(this.idsByScope.get(scopeKey) ?? [])];
  }

  chat(id: string): Readonly<CatalogChat> | undefined {
    return this.chats.get(id);
  }

  recentView(records: readonly RecentOpenRecord[]): RecentOpenRecord[] {
    return records.filter((record) => this.chats.has(record.chatId)).slice(0, 6);
  }

  filterScope(scopeKey: string, filter: string): string[] {
    const q = filter.trim().toLowerCase();
    return this.chatsOf(scopeKey).filter((id) => (this.chats.get(id)?.name ?? '').toLowerCase().includes(q));
  }

  searchChats(query: string) {
    const q = query.trim().toLowerCase();
    const chatIds: string[] = [];
    let scopesLoaded = 0;
    const scopeKeys = this.scopeKeys();
    for (const scopeKey of scopeKeys) {
      scopesLoaded += 1;
      for (const id of this.chatsOf(scopeKey)) {
        const chat = this.chats.get(id);
        if (chat && (chat.name ?? '').toLowerCase().includes(q)) chatIds.push(id);
      }
    }
    return { chatIds, complete: scopesLoaded === scopeKeys.length, scopesLoaded, scopesTotal: scopeKeys.length };
  }
}

/** «Недавние»-подстава: тот же срез, что читает экран. */
export class FakeRecent {
  records: RecentOpenRecord[] = [];
  recorded: Array<{ chatId: string; projectId: string | null }> = [];

  forProfile(): RecentOpenRecord[] {
    return [...this.records];
  }

  record(chatId: string, projectId: string | null): void {
    this.recorded.push({ chatId, projectId });
  }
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
  return store;
}

const CHATS_BY_ID: Record<string, { id: string; name: string; projectId: string | null; status: string }> = {
  c1: { id: 'c1', name: 'Личный чат', projectId: null, status: 'active' },
  c2: { id: 'c2', name: 'Другой личный', projectId: null, status: 'active' },
  c10: { id: 'c10', name: 'Проектный чат', projectId: 'p1', status: 'active' },
  c11: { id: 'c11', name: 'Второй проектный', projectId: 'p1', status: 'active' },
  c20: { id: 'c20', name: 'Чат мастерской', projectId: 'p2', status: 'active' },
};

/** Ответы fake-fetch: те же данные, что у стора (реальный реестр ходит по ним). */
const bodyOf = (url: string): unknown => {
  const chatMatch = /\/api\/chats\/([^/]+)$/.exec(url);
  if (chatMatch !== null) {
    const id = chatMatch[1] ?? '';
    return CHATS_BY_ID[id] ?? { id, name: 'Чат по id', projectId: null, status: 'active' };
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
};

export type JvHarness = {
  app: JvApp;
  live: FakeLive;
  store: CatalogStore;
  recent: FakeRecent;
  context: ContextStore;
  log: CallLog;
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

  const recent = new FakeRecent();
  recent.records = [
    { serverUrl: JV_PROFILE.serverUrl, userId: JV_PROFILE.userId, chatId: 'c20', projectId: 'p2', openedAt: '2026-11-29T12:00:00.000Z' },
    { serverUrl: JV_PROFILE.serverUrl, userId: JV_PROFILE.userId, chatId: 'c1', projectId: null, openedAt: '2026-11-28T12:00:00.000Z' },
  ];

  const log: CallLog = {
    commands: [], sends: [], interrupts: 0, permissionAnswers: [], opened: [], sent: [],
    deniedOnEof: 0, closed: 0, setProject: [],
  };
  // Писатель — FeedBackedRenderer: строки команд входят в ленту live (тот же путь, что
  // ставит runTui), и их рисует кадр. Прямых записей в out/err нет.
  let liveRef: FakeLive | null = null;
  const commandRenderer = new FeedBackedRenderer((line) => { liveRef?.presentExternal(line); });
  const live = new FakeLive(log, commandRenderer);
  liveRef = live;

  const fetchImpl: FetchImpl = options.fetchImpl ?? (async (url: RequestInfo | URL) => {
    const target = String(url);
    // c2: «чат, которого сервер не отдаёт» — путь отказа открытия (404 → строка ленты).
    if (/\/api\/chats\/c2$/.test(target)) {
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
      text: () => Promise.resolve(JSON.stringify(bodyOf(target))),
      headers: new Headers(),
    } as Response;
  });
  const api = new ApiClient(JV_PROFILE.serverUrl, fetchImpl);

  const context = new ContextStore();
  const commandContext: CommandContext = { api, token: 'Т', ctx: context, renderer: commandRenderer, session: live };
  // Настоящий реестр: тот же путь /use и /open, что читает REPL.
  const registry = createCommandRegistry();
  const loader: CatalogLoader = {
    setProject: async (projectId: string | null) => { log.setProject.push(projectId); },
  };

  const app = new JvApp({
    live,
    registry,
    commandContext,
    loader,
    catalog: store,
    recent,
    profile: JV_PROFILE,
    viewport: { width: options.width, height: options.height },
    caps,
    clock: () => JV_NOW,
    searchDebounceMs: options.searchDebounceMs,
    theme: options.theme,
    startupNotice: options.startupNotice,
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
    recent,
    context,
    log,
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
