// Тестовый harness экрана B (CLI-TUI-17). Реального TTY нет: экран поднимается headless
// (createApplication без run(), кадры читаются через app.loop.renderRoot.buffer()).
// Адаптеры — настоящие: живой CatalogStore, настоящий CommandRegistry (тот же реестр,
// что читает REPL), FeedBackedRenderer → presentExternal живой сессии. Подставы — только
// живая сессия (FakeLive из tui-harness) и fake-fetch.

import { resolveCapabilities } from '@jsvision/core';
import type { ScreenBuffer } from '@jsvision/core';

import { ApiClient, type FetchImpl } from '../../src/api/client.ts';
import { PERSONAL_SCOPE_KEY, projectScopeKey, CatalogStore } from '../../src/catalog/store.ts';
import { createCommandRegistry, ContextStore, type CommandContext } from '../../src/terminal/commands.ts';
import { FeedBackedRenderer } from '../../src/terminal/feed-renderer.ts';
import { JvApp } from '../../src/tui/jsvision/app.ts';
import type { CatalogLoader } from '../../src/tui/contracts.ts';
import { FakeLive, FakeRecent, type CallLog } from './tui-harness.ts';

export const JV_NOW = new Date('2026-11-30T12:00:00.000Z');
export const JV_PROFILE = { serverUrl: 'http://srv.test', userId: 'u1' };

/** Живой стор: personal + p1 + p2 загружены; тот же набор, что в старом tui-harness. */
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

  const fetchImpl: FetchImpl = (url: RequestInfo | URL) => {
    const target = String(url);
    // c2: «чат, которого сервер не отдаёт» — путь отказа открытия (404 → строка ленты).
    if (/\/api\/chats\/c2$/.test(target)) {
      return Promise.resolve({
        ok: false,
        status: 404,
        text: () => Promise.resolve('{}'),
        headers: new Headers(),
      } as Response);
    }
    return Promise.resolve({
      ok: true,
      status: 200,
      text: () => Promise.resolve(JSON.stringify(bodyOf(target))),
      headers: new Headers(),
    } as Response);
  };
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
