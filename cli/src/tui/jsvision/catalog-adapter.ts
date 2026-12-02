// CatalogAdapter — тонкий адаптер к живому шву (CLI-TUI-16): read-only срез
// CatalogSource/RecentSource из tui/contracts.ts → сигналы списка для экрана @jsvision.
// Ничего из наших типов не переписывает: строки собираются ровно теми же getters,
// которые читает текущий экран (разбор jsvision-prototype README, «Стыковка с реальным
// швом»): scopeKeys + project + projectChatCount; chatsOf/filterScope + chat(id);
// recentView(records, serverUrl, userId) поверх RecentSource.forProfile(); searchChats
// с честным SearchOutcome.complete. Имена и время — из CatalogChat.updatedAt;
// sessionCount DTO — заглушка до загрузки scope, а не подмена projectChatCount.
//
// Порядок строк — порядок стора (compareRows в CatalogStore), адаптер его не пересортировывает.
// Обновление: subscribe стора → перечитать сигналы; повторный subscribe не плодит
// слушателей, dispose идемпотентен и после него signal.set не происходит.

import { signal, type Signal } from '@jsvision/ui';
import { PERSONAL_SCOPE_KEY, type SearchOutcome } from '../../catalog/store.ts';
import type { CatalogSource, RecentSource } from '../contracts.ts';

const PERSONAL_NAME = 'Личное'; // подпись личного scope в списке чатов.

/** Относительное время строки чата (тот же формат, что relTime в макете). */
export function relTimeText(iso: string | null, now: Date): string {
  if (!iso) return '';
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return '';
  const date = new Date(ms);
  const sameDay = (a: Date, b: Date) =>
    a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
  const pad = (value: number) => String(value).padStart(2, '0');
  if (sameDay(date, now)) return `${pad(date.getHours())}:${pad(date.getMinutes())}`;
  if (sameDay(date, new Date(now.getTime() - 86400000))) return 'вчера';
  if (now.getTime() - ms < 300 * 86400000) return `${pad(date.getDate())}.${pad(date.getMonth() + 1)}`;
  return String(date.getFullYear());
}

export type ScopeRow = { scopeKey: string; projectId: string; name: string; chatCount: number };
export type ChatRow = { id: string; name: string; timeText: string };
export type RecentRow = { chatId: string; projectId: string | null; chatName: string; projectName: string };
export type SearchRow = { chatId: string; name: string; scopeName: string };
export type SearchState = { query: string; outcome: SearchOutcome; rows: SearchRow[] };

export type CatalogBinding = {
  scopes: Signal<ScopeRow[]>;
  chats: Signal<ChatRow[]>;
  recent: Signal<RecentRow[]>;
  search: Signal<SearchState | null>;
  /** Текущий выбранный scope (начальный — личный, как в экране). */
  selectedScope(): string;
  selectScope(scopeKey: string): void;
  /** Подписаться на стор (один раз на binding): повторный вызов не плодит слушателя. */
  subscribe(): void;
  /** Локальный фильтр текущего scope (тот же текст, что сужает список чатов). */
  setFilter(text: string): void;
  /** Глобальный поиск: результат — честный SearchOutcome (complete остаётся). */
  runSearch(query: string): SearchOutcome;
  /** Отписаться от стора. Идемпотентен; после него сигналы больше не меняются. */
  dispose(): void;
};

export type BindCatalogOptions = {
  catalog: CatalogSource;
  recent: RecentSource;
  profile: { serverUrl: string; userId: string };
  /** Часы для relTimeText: тест подставляет фиксированные. */
  now?: () => Date;
};

export function bindCatalog(options: BindCatalogOptions): CatalogBinding {
  const { catalog, recent, profile } = options;
  const now = options.now ?? (() => new Date());

  const scopes = signal<ScopeRow[]>([]);
  const chats = signal<ChatRow[]>([]);
  const recentSignal = signal<RecentRow[]>([]);
  const search = signal<SearchState | null>(null);

  let selected = PERSONAL_SCOPE_KEY;
  let filter = '';
  let subscribed: (() => void) | null = null;
  let disposed = false;

  const scopeRows = (): ScopeRow[] => {
    const rows: ScopeRow[] = [];
    for (const scopeKey of catalog.scopeKeys()) {
      if (scopeKey === PERSONAL_SCOPE_KEY) {
        rows.push({ scopeKey, projectId: '', name: PERSONAL_NAME, chatCount: catalog.projectChatCount('') });
        continue;
      }
      const projectId = scopeKey.slice('project:'.length);
      const project = catalog.project(projectId);
      if (!project) continue; // scope без проекта в списке — строки нет (тот же путь, что в экране).
      // Счётчик — отдельный projectChatCount: до загрузки он сам опирается на sessionCount DTO.
      rows.push({ scopeKey, projectId, name: project.name, chatCount: catalog.projectChatCount(projectId) });
    }
    // «Личное» первой, дальше по имени — порядок списка чатов.
    rows.sort((a, b) =>
      a.scopeKey === PERSONAL_SCOPE_KEY ? -1 : b.scopeKey === PERSONAL_SCOPE_KEY ? 1 : a.name < b.name ? -1 : 1,
    );
    const q = filter.trim().toLowerCase();
    return q.length === 0 ? rows : rows.filter((row) => row.name.toLowerCase().includes(q));
  };

  const chatRow = (id: string, timeText: (iso: string | null) => string): ChatRow | null => {
    const chat = catalog.chat(id);
    if (!chat) return null; // строка из id-списка без данных — не строка (тот же путь, что в экране).
    return { id, name: chat.name ?? 'Без названия', timeText: timeText(chat.updatedAt) };
  };

  const chatRows = (): ChatRow[] => {
    const ids = filter.length > 0 ? catalog.filterScope(selected, filter) : catalog.chatsOf(selected);
    const rows: ChatRow[] = [];
    for (const id of ids) {
      const row = chatRow(id, (iso) => relTimeText(iso, now()));
      if (row) rows.push(row);
    }
    return rows;
  };

  const recentRows = (): RecentRow[] => {
    const records = catalog.recentView(recent.forProfile(), profile.serverUrl, profile.userId);
    const rows: RecentRow[] = [];
    // Тот же текст фильтра, что сужает проекты и чаты (доработка CLI-TUI-12 старого
    // экрана): по имени чата и имени проекта строки.
    const q = filter.trim().toLowerCase();
    for (const record of records) {
      const chat = catalog.chat(record.chatId);
      if (!chat) continue; // recentView уже отбросил неизвестный id; повтор — защита от гонки.
      const projectName = record.projectId ? catalog.project(record.projectId)?.name ?? record.projectId : PERSONAL_NAME;
      const chatName = chat.name ?? 'Без названия';
      if (q.length > 0 && !chatName.toLowerCase().includes(q) && !projectName.toLowerCase().includes(q)) continue;
      rows.push({ chatId: record.chatId, projectId: record.projectId, chatName, projectName });
    }
    return rows;
  };

  const publish = (): void => {
    if (disposed) return;
    scopes.set(scopeRows());
    chats.set(chatRows());
    recentSignal.set(recentRows());
  };

  const binding: CatalogBinding = {
    scopes,
    chats,
    recent: recentSignal,
    search,
    selectedScope: () => selected,
    // Смена scope — граница перечитывания: сигналы всегда текущего selected; поздний
    // сигнал стора перечитывает тот же selected, а не прежний scope.
    selectScope: (scopeKey) => {
      selected = scopeKey;
      publish();
    },
    setFilter: (text) => {
      filter = text;
      publish();
    },
    // Подписка одна на binding: повторный вызов не плодит второго слушателя стора.
    subscribe: () => {
      if (subscribed !== null || disposed) return;
      subscribed = catalog.subscribe(publish);
    },
    runSearch: (query) => {
      const outcome = catalog.searchChats(query);
      const rows: SearchRow[] = [];
      for (const id of outcome.chatIds) {
        const chat = catalog.chat(id);
        if (!chat) continue;
        const scopeName = chat.projectId ? catalog.project(chat.projectId)?.name ?? chat.projectId : PERSONAL_NAME;
        const row = chatRow(id, () => ''); // timeText поисковой строке не нужен — поле остаётся пустым.
        if (row) rows.push({ chatId: id, name: row.name, scopeName });
      }
      if (!disposed) search.set({ query, outcome, rows });
      return outcome;
    },
    dispose: () => {
      disposed = true;
      if (subscribed === null) return;
      const off = subscribed;
      subscribed = null;
      off();
    },
  };

  // Начальная публикация — до подписки: первый снимок читается сразу (тот же порядок,
  // что у SnapshotBinding: до первого кадра).
  publish();

  return binding;
}
