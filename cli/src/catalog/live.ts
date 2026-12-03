// CatalogLive — автомат живого каталога (CLI-TUI-3 §5): членство в группах, REST-снимки
// своего epoch, буфер между join и снимком, сверка после reconnect.
//
// Соединение — отдельное: каталог никогда не зовёт JoinSession и ничего не несёт в
// ленту; session-соединение ленты — дело ChatSessionController. Сервер веерно шлёт
// часть кадров в обе группы (project_/user_) — в одном общем соединении эти копии
// сошлись бы в один поток, а текстовый dedup запрещён: две одинаковые реплики могут
// быть настоящими. Здесь копии не сходятся вовсе: их никто не печатает.
//
// Порядок handshake живого scope: connect → JoinUser (+JoinProject выбранного) →
// открытие буфера → REST-снимок своего epoch → разбор буфера. Late REST старого
// scope/epoch отбрасывает epoch-guard хранилища. Reconnect (и автоподъём после
// штатного закрытия сервером — hub/client.ts): rejoin текущих групп и полная сверка
// проектов, personal и текущего scope; прочие — честно stale.
//
// Выбора здесь нет: им владеет ContextStore (реестр команд), и вызывающий (index.ts,
// CLI-TUI-10) только сообщает автомату о его смене. Здесь же — единственный JoinUser
// на соединение: personal-чаты одного человека, а не каждой операции.

import type { ApiClient } from '../api/client.ts';
import type { SessionHubClient } from '../hub/client.ts';
import type { LiveMessage } from '../protocol/serverMessages.ts';
import { CatalogStore, PERSONAL_SCOPE_KEY, projectScopeKey, scopeKeyOfProjectId } from './store.ts';

/** Ровно та поверхность хаба, которой пользуется каталог: членство и события, без JoinSession. */
export type CatalogHub = Pick<
  SessionHubClient,
  | 'connect' | 'stop'
  | 'joinUser' | 'leaveUser' | 'joinProject' | 'leaveProject'
  | 'onMessage' | 'onReconnecting' | 'onReconnected' | 'onClose'
>;

/** Ровно те REST-ручки, которых хватает каталогу. */
export type CatalogApi = Pick<ApiClient, 'me' | 'projects' | 'chats' | 'projectSessions'>;

/** Параллельность догрузки scope для глобального поиска (разрез §5): не веер на 69 запросов. */
export const GLOBAL_LOAD_CONCURRENCY = 4;

/** Окно debounce после archive/visibility: пачка таких событий даёт одну сверку. */
const RECONCILE_DEBOUNCE_MS = 300;

export type CatalogLiveOptions = {
  api: CatalogApi;
  hub: CatalogHub;
  store: CatalogStore;
  token: string;
  /** userId профиля — из MeResponse; JoinUser принимает только своего. */
  userId: string;
};

function projectIdOfScope(scopeKey: string): string {
  return scopeKey.slice('project:'.length);
}

/** Unknown-кадр sessionId не несёт (он один в union без него): для него id — пустой. */
function sessionIdOf(message: LiveMessage): string {
  return message.type === 'unknown' ? '' : message.sessionId;
}

export class CatalogLive {
  readonly #api: CatalogApi;
  readonly #hub: CatalogHub;
  readonly #store: CatalogStore;
  readonly #token: string;
  readonly #userId: string;

  /** Последний запрошенный проект (ContextStore владеет выбором; здесь только его значение). */
  #requestedProjectId: string | null = null;
  /** Членство в project-группе, реально установленное на текущем соединении. */
  #joinedProjectId: string | null = null;
  /**
   * Переход чьего выбора сейчас в полёте (Leave прежней группы и/или Join этого).
   * Повторный выбор того же проекта переход не дублирует; отказ Join сюда не заходит
   * (finally снимает) — повторный выбор входит заново.
   */
  #pendingProjectId: string | null = null;
  /** Поколение перехода выбора: поздняя стадия прежнего вызова учёт нового не трогает. */
  #choiceSeq = 0;
  /**
   * Leave группы, который сейчас в полёте. Повторный Join той же группы ждёт его:
   * иначе join уходил раньше leave, и после отпускания транспорта фактическое
   * членство оставалось пустым (join:p1, leave:p1, join:p1 → групп нет).
   */
  #leavingGroups = new Map<string, Promise<void>>();
  /** Scope с активным окном «join … снимок»: их события идут в буфер, не в store. */
  #buffering = new Set<string>();
  #buffer = new Map<string, LiveMessage[]>();
  #reconcileTimers = new Map<string, NodeJS.Timeout>();
  #subscribed = false;

  constructor(options: CatalogLiveOptions) {
    this.#api = options.api;
    this.#hub = options.hub;
    this.#store = options.store;
    this.#token = options.token;
    this.#userId = options.userId;
  }

  /**
   * Подписаться на события раньше handshake: кадры, пришедшие между connect и join,
   * не должны потеряться — они попадут в буфер своего scope.
   */
  async start(): Promise<void> {
    if (!this.#subscribed) {
      this.#subscribed = true;
      this.#hub.onMessage((message: LiveMessage) => {
        this.#onLive(message);
      });
      this.#hub.onReconnecting(() => {
        // Связь рвётся: достоверность данных под вопросом, пока нет rejoin и сверки.
        this.#store.invalidateAllLoaded();
      });
      this.#hub.onReconnected(() => {
        void this.#onReconnected();
      });
      this.#hub.onClose(() => {
        // Соединение закрыто окончательно: членство на нём больше не действует.
        this.#joinedProjectId = null;
      });
    }
    await this.#handshake();
  }

  /**
   * Смена выбранного проекта: Leave прежнего (или отменяемого), Join нового, REST-сверка
   * нового scope по новому epoch. ОтказLeave не блокирует вход в новый проект: чужая
   * группа на чужом соединении не причина не показывать выбранный.
   *
   * Одна очередь на все пути выбора (диалог /projects и явная /use идут через этот
   * метод). Последний запрос фиксируется ДО ожидания транспорта: пока Leave прежней
   * группы висит, выбор может вернуться к ней же (/projects → p2, затем явная /use p1) —
   * и такой повтор не пропускается как «уже применённый». Переходы нумеруются: прежний
   * вызов, переживший смену выбора, учёт не трогает (позднее подтверждение не перетирает
   * подписку и не перечитывает свой scope), а свою уже посланную группу опускает сам.
   *
   * Повторный выбор того же проекта после отказа Join входит заново: «применён» только
   * подтверждённый вход (или тот, чей переход ещё в полёте), — #pendingProjectId после
   * отказа не залипает.
   */
  async setProject(projectId: string | null): Promise<void> {
    // Уже применённый выбор: подписка подтверждена или переход в полёте. Отказанный
    // вход сюда не попадает — он обязан повториться на повторный выбор.
    if (
      projectId === this.#requestedProjectId &&
      (this.#joinedProjectId === projectId || this.#pendingProjectId === projectId)
    ) {
      return;
    }

    const generation = ++this.#choiceSeq;
    // Запрос фиксируется до первого await: иначе повторный выбор того же проекта,
    // пришедший пока висит Leave прежнего, пропустился бы как «уже применённый».
    this.#requestedProjectId = projectId;
    // Переход в полёте: повтор того же выбора второй транспорт не запускает.
    this.#pendingProjectId = projectId;

    // Владение прежней подтверждённой группой снимается до ожидания: следующая смена
    // не повторит её leave, а отказ leave всё равно не отменяет новый выбор.
    const previous = this.#joinedProjectId;
    this.#joinedProjectId = null;
    if (previous !== null) await this.#leaveGroup(previous);

    if (generation !== this.#choiceSeq) {
      // Пока отпускали прежнюю группу, выбор сменился — учёт ведёт более поздний вызов.
      return;
    }

    if (projectId === null) {
      this.#pendingProjectId = null;
      await this.#loadScope(PERSONAL_SCOPE_KEY);
      return;
    }

    // Операции одной группы сериализуются: Join не уходит раньше ожидающего Leave
    // этой же группы — иначе подтверждённый вход снимается отпусканием транспорта
    // после него, и фактическое членство пусто при выбранном проекте.
    const leaving = this.#leavingGroups.get(projectId);
    if (leaving !== undefined) {
      await leaving;
      if (generation !== this.#choiceSeq) return; // пока ждали, выбор сменился
    }

    try {
      // Отказ join — прежний наружу: вызывающий пишет его существующим
      // reportCommandError; группа при этом не считается подписанной, а повторный
      // выбор повторит вход.
      await this.#hub.joinProject(projectId);
    } finally {
      // Снятие защиты — только своим поколением: отказ старшего не должен разрешить
      // третий join, пока младшее подтверждение той же группы ещё ждёт ответа.
      if (generation === this.#choiceSeq && this.#pendingProjectId === projectId) {
        this.#pendingProjectId = null;
      }
    }
    if (generation !== this.#choiceSeq) {
      // Подтверждение прежнего поколения: учёт нового не трогает. Свою уже посланную
      // группу опускает сам — но только если новый выбор хочет другую: ту же группу
      // подтвердит своим join младшее поколение.
      if (this.#requestedProjectId !== projectId) await this.#leaveGroup(projectId);
      return;
    }
    this.#joinedProjectId = projectId;
    await this.#loadScope(projectScopeKey(projectId));
  }

  /** Явный refresh: новая загрузка своего epoch + пересчёт порядка. */
  async refresh(scopeKey: string): Promise<boolean> {
    const ok = await this.#loadScope(scopeKey);
    if (ok) this.#store.recomputeOrder(scopeKey);
    return ok;
  }

  /**
   * Догрузка всех известных scope для глобального поиска: не больше четырёх
   * одновременных запросов; уже загруженные не перечитываются. Запуск отменяет
   * прежний (его ответы не нужны). Частичный результат остаётся частичным —
   * честные счётчики «загружено X из Y» считаются на store.
   */
  async loadMissingScopes(): Promise<void> {
    const epoch = this.#store.beginGlobalLoad();
    const missing = this.#store.scopeKeys().filter((key) => !this.#store.scopeState(key)?.loaded);
    let cursor = 0;
    const worker = async (): Promise<void> => {
      for (;;) {
        if (!this.#store.isGlobalLoadCurrent(epoch)) return;
        const index = cursor;
        cursor += 1;
        if (index >= missing.length) return;
        await this.#loadScope(missing[index]!);
      }
    };
    const lanes = Math.min(GLOBAL_LOAD_CONCURRENCY, missing.length);
    await Promise.all(Array.from({ length: lanes }, () => worker()));
  }

  /** Закрыть автомат: отменить отложенные сверки и опустить соединение. */
  async dispose(): Promise<void> {
    for (const timer of this.#reconcileTimers.values()) clearTimeout(timer);
    this.#reconcileTimers.clear();
    await this.#hub.stop();
  }

  // ── служебное ─────────────────────────────────────────────────────────────

  async #handshake(): Promise<void> {
    await this.#hub.connect();
    // JoinUser — один раз на соединение: personal-чаты не меняются с каждой операцией.
    await this.#hub.joinUser(this.#userId);
    if (this.#requestedProjectId !== null) {
      const joined = await this.#joinProject(this.#requestedProjectId);
      if (joined) this.#joinedProjectId = this.#requestedProjectId;
    }
    await this.#loadProjects();
    await this.#loadScope(PERSONAL_SCOPE_KEY);
    if (this.#requestedProjectId !== null) {
      await this.#loadScope(projectScopeKey(this.#requestedProjectId));
    }
  }

  async #loadProjects(): Promise<void> {
    const epoch = this.#store.beginProjectsLoad();
    try {
      const projects = await this.#api.projects(this.#token);
      this.#store.applyProjects(epoch, projects);
    } catch {
      this.#store.markProjectsStale();
    }
  }

  /**
   * Загрузка scope: буфер открыт, epoch свой, отказ — управляемый (stale/незагруженный,
   * без unhandled rejection). Буфер закрывает только та загрузка, что осталась текущей:
   * окно отменённой попытки не гасит окно той, что ещё идёт.
   */
  async #loadScope(scopeKey: string): Promise<boolean> {
    this.#buffering.add(scopeKey);
    const epoch = this.#store.beginScopeLoad(scopeKey);
    const wasLoaded = this.#store.scopeState(scopeKey)?.loaded === true;
    try {
      const sessions = scopeKey === PERSONAL_SCOPE_KEY
        ? await this.#api.chats(this.#token)
        : await this.#api.projectSessions(this.#token, projectIdOfScope(scopeKey));
      const applied = this.#store.applyScope(scopeKey, epoch, sessions);
      if (applied) {
        this.#drainBuffer(scopeKey);
        return true;
      }
      return false; // поздний ответ прежней эпохи
    } catch {
      this.#store.markScopeStale(scopeKey, wasLoaded);
      return false;
    } finally {
      if (this.#store.isScopeLoadCurrent(scopeKey, epoch)) this.#buffering.delete(scopeKey);
    }
  }

  /**
   * Разбор буфера после принятого снимка: события окна применяются поверх снимка.
   * Dedup здесь — сам порядок: снимок уже несёт состояние после события, повторная
   * in-place-правка тем же id ничего не меняет, а удалённый чат не возвращается.
   */
  #drainBuffer(scopeKey: string): void {
    const events = this.#buffer.get(scopeKey);
    if (!events) return;
    this.#buffer.delete(scopeKey);
    for (const message of events) this.#applyEvent(message, scopeKey);
  }

  #onLive(message: LiveMessage): void {
    const scopeKey = this.#scopeOfEvent(message);
    if (this.#buffering.has(scopeKey)) {
      const list = this.#buffer.get(scopeKey) ?? [];
      list.push(message);
      this.#buffer.set(scopeKey, list);
      return;
    }
    this.#applyEvent(message, scopeKey);
  }

  /**
   * Отнесение кадра: известный id — по своему чату (row.projectId), незнакомый —
   * к текущей подписке (личное или выбранный проект). Другого способа отнести
   * невиданную строку нет, и она до ближайшего снимка дорисованной и остаётся.
   */
  #scopeOfEvent(message: LiveMessage): string {
    const sessionId = sessionIdOf(message);
    const known = sessionId.length > 0 ? this.#store.chat(sessionId) : undefined;
    if (known) return scopeKeyOfProjectId(known.projectId);
    return this.#requestedProjectId === null ? PERSONAL_SCOPE_KEY : projectScopeKey(this.#requestedProjectId);
  }

  #applyEvent(message: LiveMessage, scopeKey: string): void {
    if (message.type === 'unknown') {
      // Неизвестный кадр: что изменилось вне наблюдаемых строк — неизвестно,
      // поэтому все загруженные scope честно помечаются stale и видимый сверяется.
      this.#store.invalidateAllLoaded();
      this.#scheduleReconcile(this.#currentScopeKey());
      return;
    }
    if (message.sessionId.length === 0) return; // групповая рассылка без id чата — не строка каталога
    const sessionId = message.sessionId;
    switch (message.type) {
      case 'status_changed':
        this.#store.applyStatusChanged(scopeKey, sessionId, message.status);
        return;
      case 'chat_renamed':
        this.#store.applyRenamed(scopeKey, sessionId, message.name);
        return;
      case 'chat_deleted':
        this.#store.applyDeleted(sessionId);
        return;
      case 'chat_archived':
      case 'chat_visibility_changed':
        // Архив и приватность локально не угадываются: затронутый scope — stale,
        // и за ним идёт debounced REST (пачка событий → одна сверка).
        this.#store.applyVisibilityChanged(sessionId, scopeKey);
        this.#scheduleReconcile(this.#reconcileScopeOf(sessionId, scopeKey));
        return;
      default:
        // Известный тип, не касающийся каталога (кадры ленты в группе): он не
        // меняет списки — молча проходит мимо.
    }
  }

  #reconcileScopeOf(sessionId: string, fallbackScopeKey: string): string {
    const known = this.#store.chat(sessionId);
    return known ? scopeKeyOfProjectId(known.projectId) : fallbackScopeKey;
  }

  #currentScopeKey(): string {
    return this.#requestedProjectId === null ? PERSONAL_SCOPE_KEY : projectScopeKey(this.#requestedProjectId);
  }

  /** Join группы: подтверждение — true, отказ — false (отказанная группа не считается подписанной). */
  async #joinProject(projectId: string): Promise<boolean> {
    try {
      await this.#hub.joinProject(projectId);
      return true;
    } catch {
      return false;
    }
  }

  /** Leave группы: отказ чужой группы не меняет учёт — группа не считается подписанной. */
  async #leaveProject(projectId: string): Promise<void> {
    try {
      await this.#hub.leaveProject(projectId);
    } catch {
      // Отказ не отменяет новый выбор.
    }
  }

  /**
   * Leave группы без дублей: пока снятие в полёте, второй вызов ждёт то же самое.
   * Через этот шов идут и ожидание прежней группы, и повторный выбор той же группы:
   * его Join обязан дождаться именно этого Leave.
   */
  #leaveGroup(projectId: string): Promise<void> {
    const existing = this.#leavingGroups.get(projectId);
    if (existing !== undefined) return existing;
    const promise = this.#leaveProject(projectId).finally(() => {
      if (this.#leavingGroups.get(projectId) === promise) this.#leavingGroups.delete(projectId);
    });
    this.#leavingGroups.set(projectId, promise);
    return promise;
  }

  #scheduleReconcile(scopeKey: string): void {
    const existing = this.#reconcileTimers.get(scopeKey);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(() => {
      this.#reconcileTimers.delete(scopeKey);
      void this.#loadScope(scopeKey);
    }, RECONCILE_DEBOUNCE_MS);
    // CLI живёт без таймеров: отложенная сверка не должна держать процесс.
    timer.unref();
    this.#reconcileTimers.set(scopeKey, timer);
  }

  async #onReconnected(): Promise<void> {
    // Новое соединение не знает членства: rejoin, затем полная сверка — список
    // проектов, текущий scope и personal; прочие scope — честно stale (их событий
    // мы не видели).
    try {
      await this.#hub.joinUser(this.#userId);
      if (this.#requestedProjectId !== null) {
        const joined = await this.#joinProject(this.#requestedProjectId);
        this.#joinedProjectId = joined ? this.#requestedProjectId : null;
      }
    } catch {
      this.#store.invalidateAllLoaded();
      return;
    }
    await this.#loadProjects();
    await this.#loadScope(PERSONAL_SCOPE_KEY);
    if (this.#requestedProjectId !== null) {
      await this.#loadScope(projectScopeKey(this.#requestedProjectId));
    }
    for (const scopeKey of this.#store.scopeKeys()) {
      const state = this.#store.scopeState(scopeKey);
      if (state?.loaded && scopeKey !== PERSONAL_SCOPE_KEY && scopeKey !== this.#currentScopeKey()) {
        this.#store.markScopeStale(scopeKey, true);
      }
    }
  }
}
