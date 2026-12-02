// CatalogStore — единственный владелец кэша списков чатов и проектов (CLI-TUI-3 §5).
//
// Чего у него нет: выбранного контекста (им владеет ContextStore), ленты и состояния
// хода (ChatSessionController), presentation-состояния (фокус, фильтр, scroll — они
// у экрана, не у стора). Наружу — read-only снимки и счётчики; мутации делают
// только методы этого класса, и каждая из них двигает revision: подписчик (TUI)
// перечитывает снимок, а не гадаёт по событиям.
//
// Ключи: byId (chatsById/projectsById) + chatIdsByScope — список id scope в порядке
// показа. Порядок live-события не меняют: status/rename/delete правят содержимое
// строки на месте, строки ещё не видно — оно дописывается в конец. Границы пересчёта
// — ровно те, что названы разрезом §5: снимок (вход в scope), явный refresh, смена
// фильтра/запроса. Между границами порядок стоит; на входе в уже загруженный scope
// без новой загрузки он тоже не двигается.
//
// epoch — номер последней принятой загрузки: снимок с чужим epoch молча отбрасывается
// (поздний ответ старого scope не перетирает свежий). loaded/stale — честное состояние
// данных: «загружено» и «устарело» видны вызывающему и не выдаются друг за друга.
// «Личное» закреплено: personal-scope существует всегда и идёт первым в перечне.

import { isSessionStatus, type ProjectDto, type SessionDto, type SessionStatusDto } from '../api/types.ts';
import { UI_PREFS_VERSION, type ConfigStore, type RecentOpenRecord, type StoredUiPrefs } from '../config.ts';

/** «Недавние» — ровно 6 последних успешных открытий (макет ide-minimal, RECENT_LIMIT). */
export const RECENT_LIMIT = 6;

export const PERSONAL_SCOPE_KEY = 'personal';

export function projectScopeKey(projectId: string): string {
  return `project:${projectId}`;
}

/** Scope чата по его projectId: null — личное пространство. */
export function scopeKeyOfProjectId(projectId: string | null): string {
  return projectId === null ? PERSONAL_SCOPE_KEY : projectScopeKey(projectId);
}

/** Строка каталога: ровно то, что знает список чатов. Имя не выдумывается: null — нет данных. */
export type CatalogChat = {
  id: string;
  name: string | null;
  /** null — чат вне проекта. */
  projectId: string | null;
  /** null — неизвестный статус: сервер живее CLI, неизвестное не выдумывается. */
  status: SessionStatusDto | null;
  updatedAt: string | null;
};

/** Честное состояние данных одного scope. */
export type ScopeState = {
  /** Номер последней начатой загрузки; ответ с чужим epoch не принимается. */
  epoch: number;
  loaded: boolean;
  /** Данные были и перестали достоверными (archive/visibility/unknown/reconnect-чужой scope). */
  stale: boolean;
  lastSyncedAt: number | null;
};

export type SearchOutcome = {
  chatIds: string[];
  /** true — чаты всех известных scope загружены; false — результат частичный и таким остаётся. */
  complete: boolean;
  scopesLoaded: number;
  scopesTotal: number;
};

export type Unsubscribe = () => void;

function rowOf(session: SessionDto): CatalogChat {
  return {
    id: session.id,
    name: typeof session.name === 'string' && session.name.length > 0 ? session.name : null,
    projectId: typeof session.projectId === 'string' ? session.projectId : null,
    status: isSessionStatus(session.status) ? session.status : null,
    updatedAt: typeof session.updatedAt === 'string' ? session.updatedAt : null,
  };
}

/** updated_at сверху (null — в конце), дальние tie-break'ers детерминированы. */
function compareRows(a: CatalogChat, b: CatalogChat): number {
  const au = a.updatedAt ?? '';
  const bu = b.updatedAt ?? '';
  if (au !== bu) return au === '' ? 1 : bu === '' ? -1 : au < bu ? 1 : -1;
  const an = a.name ?? '';
  const bn = b.name ?? '';
  if (an !== bn) return an < bn ? -1 : 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

function matchesQuery(query: string, ...values: (string | null | undefined)[]): boolean {
  if (query.length === 0) return true;
  return values.some((value) => typeof value === 'string' && value.toLowerCase().includes(query));
}

export class CatalogStore {
  #projects = new Map<string, ProjectDto>();
  #chats = new Map<string, CatalogChat>();
  #chatIdsByScope = new Map<string, string[]>();
  #scopeStates = new Map<string, ScopeState>();
  /** Порядок появления scope: personal закреплён первым, дальше — по появлению. */
  #scopeOrder: string[] = [];
  /** Список проектов — своя загрузка со своим epoch: чужой порядок — не тот же агрегат. */
  #projectsState: ScopeState = { epoch: 0, loaded: false, stale: false, lastSyncedAt: null };
  /** Epoch глобальной загрузки: отменяет прежний запуск при повторной попытке. */
  #globalEpoch = 0;
  #revision = 0;
  #listeners = new Set<() => void>();

  constructor() {
    // «Личное» закреплено: пустой каталог уже знает свой personal-scope.
    this.#ensureScope(PERSONAL_SCOPE_KEY);
  }

  /** Подписка на изменение снимка. Слушатель не получает данных — он перечитывает getters. */
  subscribe(listener: () => void): Unsubscribe {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  get revision(): number {
    return this.#revision;
  }

  // ── загрузка списка проектов ──────────────────────────────────────────────

  beginProjectsLoad(): number {
    this.#projectsState.epoch += 1;
    return this.#projectsState.epoch;
  }

  /** Снимок проектов своего epoch. false — пришёл поздний ответ прежней загрузки. */
  applyProjects(epoch: number, projects: ProjectDto[]): boolean {
    if (epoch !== this.#projectsState.epoch) return false;
    this.#projects = new Map();
    for (const project of projects) {
      if (typeof project.id !== 'string' || project.id.length === 0) continue;
      this.#projects.set(project.id, project);
      this.#ensureScope(projectScopeKey(project.id));
    }
    this.#projectsState.loaded = true;
    this.#projectsState.stale = false;
    this.#projectsState.lastSyncedAt = Date.now();
    this.#touch();
    return true;
  }

  projectsState(): Readonly<ScopeState> {
    return { ...this.#projectsState };
  }

  /** Отказ списка проектов: прежний снимок больше не достоверен. */
  markProjectsStale(): void {
    if (this.#projectsState.loaded) this.#projectsState.stale = true;
    this.#touch();
  }

  /** Проекты по имени: порядок списка проектов — имя, не порядок ответа сервера. */
  listProjects(): ProjectDto[] {
    return [...this.#projects.values()].sort((a, b) =>
      a.name === b.name ? (a.id < b.id ? -1 : 1) : a.name < b.name ? -1 : 1,
    );
  }

  project(id: string): ProjectDto | undefined {
    return this.#projects.get(id);
  }

  // ── загрузка чатов scope ──────────────────────────────────────────────────

  /** Начать загрузку scope и получить её epoch; поздний ответ другого запуска не пройдёт. */
  beginScopeLoad(scopeKey: string): number {
    const state = this.#ensureScope(scopeKey);
    state.epoch += 1;
    return state.epoch;
  }

  isScopeLoadCurrent(scopeKey: string, epoch: number): boolean {
    return this.#scopeStates.get(scopeKey)?.epoch === epoch;
  }

  /**
   * Снимок чатов scope своего epoch: заменяет строки целиком и пересчитывает порядок.
   * false — эпоха уже двигнута (новая загрузка или stop соединения): поздний ответ
   * старого epoch молча отбрасывается.
   */
  applyScope(scopeKey: string, epoch: number, sessions: SessionDto[]): boolean {
    const state = this.#ensureScope(scopeKey);
    if (epoch !== state.epoch) return false;
    for (const id of this.#chatIdsByScope.get(scopeKey) ?? []) {
      this.#chats.delete(id);
    }
    const ids: string[] = [];
    for (const session of sessions) {
      if (typeof session.id !== 'string' || session.id.length === 0) continue;
      const row = rowOf(session);
      this.#chats.set(row.id, row);
      if (!ids.includes(row.id)) ids.push(row.id);
    }
    this.#chatIdsByScope.set(scopeKey, ids);
    this.recomputeOrder(scopeKey);
    state.loaded = true;
    state.stale = false;
    state.lastSyncedAt = Date.now();
    this.#touch();
    return true;
  }

  /**
   * Отказ загрузки: scope больше не достоверен. Явный flag — для чистого случая «никогда
   * не грузился»: он остаётся незагруженным (честное «ещё нет»), а не «было и устарело».
   */
  markScopeStale(scopeKey: string, wasLoaded: boolean): void {
    const state = this.#ensureScope(scopeKey);
    if (!state.loaded && !wasLoaded) return;
    state.stale = true;
    this.#touch();
  }

  /**
   * Границы пересчёта порядка: снимок, явный refresh, смена фильтра/запроса (§5).
   *
   * Пересчёт — часть ЧТЕНИЯ (его зовут filterScope/searchChats) и поэтому сам ничего
   * не объявляет: #touch() отсюда зацикливал читателя — подписчик на сторе строит
   * строки через filterScope, тот снова звал recomputeOrder, и рекурсия росла до
   * дна стека (RangeError гасился catch-ом в #touch, и outer-сигнал оставался со
   * прежними строками: поле фильтра отвечало только на первый символ — дефект Н1
   * приёмки CLI-TUI-18). О настоящем изменении данных объявляет тот, кто его сделал:
   * applyScope/applyStatusChanged/applyRenamed и прочие #touch-пути стора.
   */
  recomputeOrder(scopeKey: string): void {
    const ids = this.#chatIdsByScope.get(scopeKey);
    if (!ids) return;
    ids.sort((a, b) => compareRows(this.#chats.get(a)!, this.#chats.get(b)!));
  }

  scopeState(scopeKey: string): Readonly<ScopeState> | undefined {
    const state = this.#scopeStates.get(scopeKey);
    return state ? { ...state } : undefined;
  }

  scopeKeys(): string[] {
    return [...this.#scopeOrder];
  }

  /** Id чатов scope в порядке показа. */
  chatsOf(scopeKey: string): string[] {
    return [...(this.#chatIdsByScope.get(scopeKey) ?? [])];
  }

  chat(id: string): Readonly<CatalogChat> | undefined {
    const row = this.#chats.get(id);
    return row ? { ...row } : undefined;
  }

  /**
   * Счётчик чатов проекта: до загрузки — sessionCount из REST-снимка проектов,
   * после — производный длина загруженного списка. Выдуманного unreadCount нет.
   *
   * Пустой projectId — «Личное»: у личного пространства нет проекта, его чаты лежат
   * под personal-scope, а не под `project:` (дефект adb58346: прежний счётчик искал
   * `project:` и на живом каталоге давал «Личное 0» при непустом личном).
   */
  projectChatCount(projectId: string): number {
    const scopeKey = projectId.length === 0 ? PERSONAL_SCOPE_KEY : projectScopeKey(projectId);
    const state = this.#scopeStates.get(scopeKey);
    if (state?.loaded) return this.#chatIdsByScope.get(scopeKey)?.length ?? 0;
    return this.#projects.get(projectId)?.sessionCount ?? 0;
  }

  // ── живой канал: события меняют строки, не порядок ────────────────────────

  /**
   * status_changed: строка меняется на месте (без пересчёта порядка); незнакомый id
   * дописывается в конец — строка без имени и даты, до ближайшего снимка.
   * scopeKey — та группа, из которой пришёл кадр (для незнакомых id другого способа
   * отнести строку нет; известные id относятся по своему projectId).
   */
  applyStatusChanged(scopeKey: string, sessionId: string, status: string): void {
    const row = this.#chats.get(sessionId);
    if (row) {
      row.status = isSessionStatus(status) ? status : null;
      this.#touch();
      return;
    }
    this.#appendStub(scopeKey, sessionId, { status: isSessionStatus(status) ? status : null });
  }

  /** chat_renamed: строка меняется на месте; незнакомый id дорисован с этим именем. */
  applyRenamed(scopeKey: string, sessionId: string, name: string): void {
    const row = this.#chats.get(sessionId);
    if (row) {
      row.name = name;
      this.#touch();
      return;
    }
    this.#appendStub(scopeKey, sessionId, { name });
  }

  /** chat_deleted: строка убирается из byId и из всех списков; порядка это тоже не двигает. */
  applyDeleted(sessionId: string): void {
    if (!this.#chats.has(sessionId)) return;
    this.#chats.delete(sessionId);
    for (const ids of this.#chatIdsByScope.values()) {
      const index = ids.indexOf(sessionId);
      if (index >= 0) ids.splice(index, 1);
    }
    this.#touch();
  }

  /**
   * chat_archived / chat_visibility_changed: архив и приватность локально не угадываются
   * (ServerMessage.cs:451-468) — затронутый scope помечается stale, и вызывающий сверяет
   * его с REST. knownScopeKey — группа, из которой пришёл кадр о незнакомом id.
   */
  applyVisibilityChanged(sessionId: string, knownScopeKey: string): void {
    const row = this.#chats.get(sessionId);
    this.#invalidateScope(row ? scopeKeyOfProjectId(row.projectId) : knownScopeKey);
  }

  /**
   * Неизвестный тип или отказ live-канала: все загруженные scope перестают быть
   * достоверными — что именно изменилось вне наблюдаемых строк, неизвестно.
   */
  invalidateAllLoaded(): void {
    for (const state of this.#scopeStates.values()) {
      if (state.loaded) state.stale = true;
    }
    if (this.#projectsState.loaded) this.#projectsState.stale = true;
    this.#touch();
  }

  /** Снимок «Недавних»: записи своего профиля, чей чат ещё известен каталогу. */
  recentView(records: readonly RecentOpenRecord[], serverUrl: string, userId: string): RecentOpenRecord[] {
    const known: RecentOpenRecord[] = [];
    for (const record of records) {
      if (known.length >= RECENT_LIMIT) break;
      if (record.serverUrl !== serverUrl || record.userId !== userId) continue;
      if (!this.#chats.has(record.chatId)) continue; // удалённый/недоступный id не показывается
      known.push(record);
    }
    return known;
  }

  // ── поиск и фильтр ────────────────────────────────────────────────────────

  /**
   * Локальный фильтр по загруженному scope. Смена фильтра — граница пересчёта (§5):
   * список строится по порядку, только что пересчитанному по свежим данным.
   */
  filterScope(scopeKey: string, filter: string): string[] {
    this.recomputeOrder(scopeKey);
    const q = filter.trim().toLowerCase();
    const ids: string[] = [];
    for (const id of this.#chatIdsByScope.get(scopeKey) ?? []) {
      const chat = this.#chats.get(id);
      if (!chat) continue;
      const projectName = chat.projectId ? this.#projects.get(chat.projectId)?.name : undefined;
      if (matchesQuery(q, chat.name, projectName)) ids.push(id);
    }
    return ids;
  }

  /**
   * Глобальный поиск по загруженному каталогу (имя чата + имя проекта). Частичный
   * результат остаётся частичным: complete=false, пока хоть один известный scope
   * не загружен; «загружено X из Y» — здесь же, для честной строки прогресса.
   */
  searchChats(query: string): SearchOutcome {
    const q = query.trim().toLowerCase();
    const chatIds: string[] = [];
    let scopesLoaded = 0;
    const scopeKeys = this.scopeKeys();
    for (const scopeKey of scopeKeys) {
      const state = this.#scopeStates.get(scopeKey);
      if (!state?.loaded) continue;
      this.recomputeOrder(scopeKey); // смена запроса — граница пересчёта (§5)
      scopesLoaded += 1;
      for (const id of this.#chatIdsByScope.get(scopeKey) ?? []) {
        const chat = this.#chats.get(id);
        if (!chat) continue;
        const projectName = chat.projectId ? this.#projects.get(chat.projectId)?.name : undefined;
        if (matchesQuery(q, chat.name, projectName)) chatIds.push(id);
      }
    }
    return { chatIds, complete: scopesLoaded === scopeKeys.length, scopesLoaded, scopesTotal: scopeKeys.length };
  }

  /** Начало глобальной загрузки: новый запуск отменяет прежний (его ответы не нужны). */
  beginGlobalLoad(): number {
    this.#globalEpoch += 1;
    return this.#globalEpoch;
  }

  isGlobalLoadCurrent(epoch: number): boolean {
    return epoch === this.#globalEpoch;
  }

  // ── служебное ─────────────────────────────────────────────────────────────

  #ensureScope(scopeKey: string): ScopeState {
    let state = this.#scopeStates.get(scopeKey);
    if (!state) {
      state = { epoch: 0, loaded: false, stale: false, lastSyncedAt: null };
      this.#scopeStates.set(scopeKey, state);
      this.#chatIdsByScope.set(scopeKey, []);
      this.#scopeOrder.push(scopeKey);
    }
    return state;
  }

  /**
   * Дорисовка незнакомой строки в конец (до границы пересчёта): известны только то,
   * что принёс сам кадр; имя и дата без данных — null, не выдумка.
   */
  #appendStub(scopeKey: string, sessionId: string, patch: Partial<Pick<CatalogChat, 'name' | 'status'>>): void {
    const ids = this.#chatIdsByScope.get(scopeKey);
    if (!ids) return;
    this.#chats.set(sessionId, {
      id: sessionId,
      name: patch.name ?? null,
      projectId: scopeKey === PERSONAL_SCOPE_KEY ? null : scopeKey.slice('project:'.length),
      status: patch.status ?? null,
      updatedAt: null,
    });
    ids.push(sessionId);
    this.#touch();
  }

  #invalidateScope(scopeKey: string): void {
    const state = this.#scopeStates.get(scopeKey);
    if (!state) return;
    state.stale = true;
    this.#touch();
  }

  #touch(): void {
    this.#revision += 1;
    for (const listener of [...this.#listeners]) {
      try {
        listener();
      } catch {
        // Один упавший подписчик не ломает доставку остальным (тот же порядок, что в hub).
      }
    }
  }
}

/**
 * RecentStore — «Недавние» по последним УСПЕШНЫМ ОТКРЫТИЯМ пользователя, а не по
 * активности чата (CLI-TUI-3 §5; макет ide-minimal: ровно 6 строк). Хранение —
 * UI-prefs профиля через ConfigStore: под блокировкой пути читается-mergeется-
 * пишется целиком, поэтому две параллельные записи не затирают друг друга.
 *
 * Привязка к профилю — в самих записях: файл один на каталог профиля, а «Недавние»
 * принадлежат человеку и серверу, чьим открытием появились. Лимит 6 — на текущего;
 * записи чужого профиля в том же файле остаются как были.
 */
export class RecentStore {
  readonly #config: ConfigStore;
  readonly #serverUrl: string;
  readonly #userId: string;

  constructor(config: ConfigStore, profile: { serverUrl: string; userId: string }) {
    this.#config = config;
    this.#serverUrl = profile.serverUrl;
    this.#userId = profile.userId;
  }

  /** Записи текущего профиля, свежие сверху. */
  forProfile(): RecentOpenRecord[] {
    return this.#mine(this.#load()).sort((a, b) => openedMs(b) - openedMs(a));
  }

  /**
   * Записать успешное открытие: тот же chatId переезжает наверх (одна строка на чат),
   * список текущего профиля обрезается до 6. openedAt — момент открытия; невозможная
   * дата — ошибка вызывающего, а не данные: молча сортировать нечем.
   *
   * Read-merge-write — под одним сдержанием lock (ConfigStore.updateUiPrefs): merge
   * строится из состояния файла под блокировкой пути. Раздельные lock чтения и записи
   * дали бы межпроцессный interleaving A.read → B.read → A.write → B.write, и B, чей
   * merge построен на устаревшем чтении, затёр бы запись A (вердикт ревью CLI-TUI-8).
   */
  record(chatId: string, projectId: string | null, openedAt: string): void {
    const ms = Date.parse(openedAt);
    if (Number.isNaN(ms)) throw new RangeError('openedAt для «Недавних» обязан быть читаемым временем');
    const entry: RecentOpenRecord = {
      serverUrl: this.#serverUrl,
      userId: this.#userId,
      chatId,
      projectId,
      openedAt: new Date(ms).toISOString(),
    };
    this.#config.updateUiPrefs((current) => {
      const prefs = current ?? { version: UI_PREFS_VERSION, recent: [] };
      const merged = [entry, ...this.#mine(prefs).filter((r) => r.chatId !== chatId)];
      merged.sort((a, b) => openedMs(b) - openedMs(a));
      return {
        version: UI_PREFS_VERSION,
        // Настройка режима — не «недавняя»: она переживает любую запись открытия.
        ...(prefs.mode !== undefined ? { mode: prefs.mode } : {}),
        // Записи чужих профилей в том же файле не трогает: лимит — на профиль, не на файл.
        recent: [...prefs.recent.filter((r) => !this.#isMine(r)), ...merged.slice(0, RECENT_LIMIT)],
      };
    });
  }

  #load(): StoredUiPrefs {
    return this.#config.loadUiPrefs() ?? { version: UI_PREFS_VERSION, recent: [] };
  }

  #isMine(record: RecentOpenRecord): boolean {
    return record.serverUrl === this.#serverUrl && record.userId === this.#userId;
  }

  #mine(prefs: StoredUiPrefs): RecentOpenRecord[] {
    return prefs.recent.filter((record) => this.#isMine(record));
  }
}

/** Нечитаемая дата не участвует в порядке: такая строка уходит за всех читаемых. */
function openedMs(record: RecentOpenRecord): number {
  const ms = Date.parse(record.openedAt);
  return Number.isNaN(ms) ? -1 : ms;
}
