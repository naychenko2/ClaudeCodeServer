// Тестовый harness «Минимального» экрана (CLI-TUI-9). Реального TTY нет: writer —
// подставный поток, размер — заданный, таймер кадра — немедленный, live/загрузка —
// фиксируемые подставы. Буфер кадра собирается из реальных записей TuiScreen
// (курсорные последовательности + текст): тест читает экран так, как его прочитал бы
// терминал, а не внутренний кадр.

import { EventEmitter } from 'node:events';
import { Writable } from 'node:stream';

import { ApiClient, type FetchImpl } from '../../src/api/client.ts';
import { PERSONAL_SCOPE_KEY, projectScopeKey, type CatalogChat, type Unsubscribe } from '../../src/catalog/store.ts';
import type { RecentOpenRecord } from '../../src/config.ts';
import { createCommandRegistry, ContextStore, type CommandContext, type CommandRegistry } from '../../src/terminal/commands.ts';
import { FeedBackedRenderer } from '../../src/terminal/feed-renderer.ts';
import { TerminalRenderer } from '../../src/terminal/renderer.ts';
import type { SessionDto } from '../../src/api/types.ts';
import type { FeedLine, SessionSnapshot } from '../../src/session/snapshot.ts';
import { TuiApp, type CatalogLoader, type LiveScreen } from '../../src/tui/app.ts';
import { TuiInput } from '../../src/tui/input.ts';
import { TuiScreen } from '../../src/tui/screen.ts';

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

/** «Недавние»-подстава: тот же срез, что читает app. */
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

export type ScreenBuffer = { lines: string[]; find(pattern: string): { row: number; col: number } | null };

/**
 * Строки ленты из записей TuiScreen: строка кадра — текст от курсорной позиции до
 * перевода строки или конца потока. Пустых строк нет (paintText их не рисует), поэтому
 * строка с текстом — ровно строка кадра. Отличает ленту от header/status/composer по
 * колонке: на 80 колонках sidebar занимает cols 0…25 (layout.ts), лента — main правее.
 */
export function feedRowsOf(chunks: string[], width: number, height: number): string[] {
  const rows: Array<{ row: number; text: string }> = [];
  let current = '';
  let row = 0;
  let col = 0;
  const flush = (): void => {
    if (current.length > 0) rows.push({ row, text: current });
    current = '';
  };
  const stream = chunks.join('');
  let i = 0;
  while (i < stream.length) {
    const rest = stream.slice(i);
    // eslint-disable-next-line no-control-regex
    const cursor = /^\x1b\[(\d+);(\d+)H/.exec(rest);
    if (cursor !== null) {
      flush();
      row = Number(cursor[1]) - 1;
      col = Number(cursor[2]) - 1;
      i += cursor[0].length;
      continue;
    }
    // eslint-disable-next-line no-control-regex
    const other = /^\x1b\[[0-9;?]*[a-zA-Z]/.exec(rest);
    if (other !== null) {
      i += other[0].length;
      continue;
    }
    if (rest.startsWith('\x1b')) {
      i += 1;
      continue;
    }
    const ch = rest[0]!;
    if (ch === '\n') {
      flush();
      row += 1;
      col = 0;
      i += 1;
      continue;
    }
    if (row >= 0 && row < height && col >= 0 && col < width) current += ch;
    col += 1;
    i += 1;
  }
  flush();
  // Строки ленты — только в main: header (row 0), status (height−2) и composer
  // (height−1) — не лента; их проверяет parseBuffer.
  return rows
    .filter((entry) => entry.row > 0 && entry.row < height - 2 && entry.text.trim().length > 0)
    .map((entry) => entry.text);
}

/** Собрать экран из записей TuiScreen: курсорные CSI задают позицию, текст пишется. */
export function parseBuffer(chunks: string[], width: number, height: number): ScreenBuffer {
  const grid: string[][] = [];
  for (let row = 0; row < height; row += 1) {
    grid.push(new Array(width).fill(' '));
  }
  const stream = chunks.join('');
  let row = 0;
  let col = 0;
  let i = 0;
  while (i < stream.length) {
    const rest = stream.slice(i);
    // Парсер намеренно работает управляющими символами терминала: \x1b здесь — данные, не дефект.
    // eslint-disable-next-line no-control-regex
    const cursor = /^\x1b\[(\d+);(\d+)H/.exec(rest);
    if (cursor !== null) {
      row = Number(cursor[1]) - 1;
      col = Number(cursor[2]) - 1;
      i += cursor[0].length;
      continue;
    }
    if (rest.startsWith('\x1b[?2026h') || rest.startsWith('\x1b[?2026l')) {
      i += 7;
      continue;
    }
    if (rest.startsWith('\x1b[')) {
      // eslint-disable-next-line no-control-regex
      const other = /^\x1b\[[0-9;?]*[a-zA-Z]/.exec(rest);
      i += other === null ? 2 : other[0].length;
      continue;
    }
    const ch = rest[0]!;
    if (ch === '\n') {
      row += 1;
      col = 0;
      i += 1;
      continue;
    }
    if (row >= 0 && row < height && col >= 0 && col < width) {
      grid[row]![col] = ch;
    }
    col += 1;
    i += 1;
  }
  const lines = grid.map((rowCells) => rowCells.join(''));
  return {
    lines,
    find(pattern: string) {
      for (let r = 0; r < lines.length; r += 1) {
        const c = lines[r]!.indexOf(pattern);
        if (c >= 0) return { row: r, col: c };
      }
      return null;
    },
  };
}

export type HarnessOptions = {
  width: number;
  height: number;
  /** Capability цвета экрана (CLI-TUI-11): не указан — как у настоящего терминала (env). */
  color?: boolean;
  /** Ответы fake-fetch: путь URL → тело. */
  fetch?: (url: string) => unknown;
  /**
   * Полностью подставной fetch (для поиска: ответы управляются из теста и приходят
   * в обратном порядке). Сильнее `fetch`: используется вместо него.
   */
  fetchImpl?: FetchImpl;
  /** Пауза удалённого запроса поиска (в тестах — короче 250 мс). */
  searchDebounceMs?: number;
  /**
   * Настоящий реестр команд вместо отметок: тесты отчётности проверяют реальные
   * строки и реальный путь команды (тот же реестр, что читает REPL/TUI).
   */
  realRegistry?: boolean;
  /**
   * Тот же писатель, что ставит runTui: команды контекста носят FeedBackedRenderer,
   * его строки входят в ленту live (presentExternal) и рисуются кадром. Без флага —
   * прежний прямой renderer (тесты, которым важны отметки, а не лента).
   */
  feedOutput?: boolean;
};

export type Harness = {
  app: TuiApp;
  log: CallLog;
  live: FakeLive;
  catalog: FakeCatalog;
  recent: FakeRecent;
  context: ContextStore;
  registry: CommandRegistry;
  renderer: TerminalRenderer;
  api: ApiClient;
  input: TuiInput;
  /** Буфер кадра: экран, собранный из реальных записей TuiScreen. */
  buffer(): ScreenBuffer;
  /** Сырые записи потока: по ним видно, что вышло в терминал мимо кадра. */
  raw(): string[];
  feed(text: string): void;
  esc(): void;
  sgr(button: number, x: number, y: number): void;
};

const DEFAULT_FETCH = (url: string): unknown => {
  const chatMatch = /\/api\/chats\/([^/]+)$/.exec(url);
  if (chatMatch !== null) return { id: chatMatch[1], name: 'Чат по id', projectId: null, status: 'active' };
  if (url.includes('/api/projects')) {
    return [
      { id: 'p1', name: 'AI Home', sessionCount: 2 },
      { id: 'p2', name: 'Мастерская', sessionCount: 1 },
    ];
  }
  return [];
};

export function makeHarness(options: HarnessOptions): Harness {
  const log: CallLog = {
    commands: [], sends: [], interrupts: 0, permissionAnswers: [], opened: [], sent: [],
    deniedOnEof: 0, closed: 0, setProject: [],
  };
  const catalog = new FakeCatalog();
  catalog.setProjects([
    { id: 'p1', name: 'AI Home', count: 2 },
    { id: 'p2', name: 'Мастерская', count: 1 },
  ]);
  catalog.setChats(PERSONAL_SCOPE_KEY, [
    { id: 'c1', name: 'Личный чат', updatedAt: '2026-11-29T10:00:00.000Z' },
    { id: 'c2', name: 'Другой личный', updatedAt: '2026-11-28T10:00:00.000Z' },
  ]);
  catalog.setChats(projectScopeKey('p1'), [
    { id: 'c10', name: 'Проектный чат', projectId: 'p1', updatedAt: '2026-11-29T09:00:00.000Z' },
    { id: 'c11', name: 'Второй проектный', projectId: 'p1', updatedAt: '2026-11-28T09:00:00.000Z' },
  ]);
  catalog.setChats(projectScopeKey('p2'), [
    { id: 'c20', name: 'Чат мастерской', projectId: 'p2', updatedAt: '2026-11-27T09:00:00.000Z' },
  ]);

  const recent = new FakeRecent();
  recent.records = [
    { serverUrl: 'http://srv.test', userId: 'u1', chatId: 'c20', projectId: 'p2', openedAt: '2026-11-29T12:00:00.000Z' },
    { serverUrl: 'http://srv.test', userId: 'u1', chatId: 'c1', projectId: null, openedAt: '2026-11-28T12:00:00.000Z' },
  ];

  const chunks: string[] = [];
  const out = new Writable({
    write(chunk: unknown, _encoding: string, callback: () => void): void {
      chunks.push(String(chunk));
      callback();
    },
  });
  const renderer = new TerminalRenderer(out, out);
  // Тот же порядок, что в runTui→createContext: feed-backed писатель контекста, чей
  // sink — presentExternal живой сессии (лента снимника → кадр).
  let liveRef: FakeLive | null = null;
  const commandRenderer = options.feedOutput === true
    ? new FeedBackedRenderer((line) => { liveRef?.presentExternal(line); })
    : renderer;
  const live = new FakeLive(log, commandRenderer);
  liveRef = live;

  const bodyOf = options.fetch ?? DEFAULT_FETCH;
  // request() в ApiClient читает response.text(): подстава отдаёт тело как текст ответа.
  const fetchImpl: FetchImpl = options.fetchImpl ?? ((url: RequestInfo | URL) =>
    Promise.resolve({
      ok: true,
      status: 200,
      text: () => Promise.resolve(JSON.stringify(bodyOf(String(url)))),
      headers: new Headers(),
    } as Response));
  const api = new ApiClient('http://srv.test', fetchImpl);

  const context = new ContextStore();
  const commandContext: CommandContext = { api, token: 'Т', ctx: context, renderer: commandRenderer, session: live };

  const registry = options.realRegistry === true ? createCommandRegistry() : buildRegistry(log);
  const loader: CatalogLoader = {
    setProject: async (projectId: string | null) => {
      log.setProject.push(projectId);
    },
  };

  const screen = new TuiScreen({
    out,
    getSize: () => ({ columns: options.width, rows: options.height }),
    // Сигналы — отдельный emitter: тест не наращивает listeners на process.
    signalSource: new EventEmitter(),
    // Кадр в тесте пишется немедленно: порядок кадров детерминирован без реальных 16 мс.
    scheduleFn: (callback: () => void) => {
      callback();
      return null;
    },
    clearTimeoutFn: () => {},
    synchronizedOutput: false,
    color: options.color,
  });

  // Одиночный Esc опознаётся подставным таймером: тест не ждёт реальных 30 мс.
  const escapeTimers: Array<{ cb: () => void }> = [];
  const input = new TuiInput({
    // onEvent читается только после создания app (первый же ввод идёт после start()).
    onEvent: (event) => app.onEvent(event),
    setTimeoutFn: (callback: () => void) => {
      escapeTimers.push({ cb: callback });
      return 0;
    },
    clearTimeoutFn: () => {},
  });
  const app = new TuiApp({
    screen,
    input: { push: (chunk) => input.push(chunk), attach: (stream) => input.attach(stream), close: () => input.close() },
    // Фиксированные часы: относительные времена строк предсказуемы в тесте.
    clock: () => new Date('2026-11-30T12:00:00.000Z'),
    searchDebounceMs: options.searchDebounceMs,
    catalog,
    recent,
    live,
    registry,
    commandContext,
    loader,
    profile: { serverUrl: 'http://srv.test', userId: 'u1' },
  });
  app.start();

  return {
    app,
    log,
    live,
    catalog,
    recent,
    context,
    registry,
    renderer,
    api,
    input,
    buffer(): ScreenBuffer {
      return parseBuffer(chunks, options.width, options.height);
    },
    raw(): string[] {
      return [...chunks];
    },
    feed(text: string): void {
      input.push(text);
    },
    /** Одиночный Esc: байт + сработавший таймаут декодера. */
    esc(): void {
      input.push('\x1b');
      for (const timer of [...escapeTimers]) {
        timer.cb();
      }
      escapeTimers.length = 0;
    },
    /**
     * Физический клик под ?1000h — две SGR-последовательности: «…M» и «…m».
     * Колесо (коды 64/65) отпускания не имеет.
     */
    sgr(button: number, x: number, y: number): void {
      input.push(`\x1b[<${button};${x};${y}M`);
      if (button < 64) input.push(`\x1b[<${button};${x};${y}m`);
    },
  };
}

/**
 * Реестр с фиксацией вызовов: имена, доступность и run — обёрнутые записи настоящего
 * createCommandRegistry (для realRegistry) или чистые отметки (по умолчанию).
 */
function buildRegistry(log: CallLog): CommandRegistry {
  const mark = (name: string, run?: (c: CommandContext, args: string[]) => Promise<void>) => ({
    name,
    usage: name,
    description: `описание ${name}`,
    acceptsArgument: true,
    run: async (c: CommandContext, args: string[]): Promise<void> => {
      log.commands.push({ name, args });
      if (run !== undefined) await run(c, args);
    },
  });
  return [
    mark('/use', async (c, args) => {
      // Тот же выбор, что делает настоящий runUse: контекст меняется по аргументу.
      const generation = c.ctx.nextGeneration();
      if (args[0] === 'personal' || args[0] === '0') {
        c.ctx.apply(generation, { projectId: null, projectName: 'Личное · чаты без проекта', chat: null, history: [] });
      } else {
        c.ctx.apply(generation, { projectId: args[0] ?? null, projectName: `Проект ${args[0]}`, chat: null, history: [] });
      }
    }),
    mark('/open', async (c, args) => {
      const id = args[0] ?? '';
      const opened = { id, name: `Чат ${id}`, projectId: null as string | null, status: 'active' as const };
      const history = await c.api.chat(c.token, id);
      opened.projectId = typeof history.projectId === 'string' ? history.projectId : null;
      const generation = c.ctx.nextGeneration();
      await c.session!.open(opened);
      c.ctx.apply(generation, { chat: opened, history: [] });
    }),
    mark('/new'),
    mark('/queue'),
    mark('/stop'),
    mark('/restore', async (c) => {
      if (c.session?.restoreComposer()) c.renderer.print('Сохранённое сообщение возвращено в строку ввода: отредактируй и отправь.', 'muted');
    }),
    mark('/quit'),
    mark('/help'),
  ];
}

