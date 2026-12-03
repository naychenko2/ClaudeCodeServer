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
// Смена области — ОДНА очередь согласования (разрез e39de7b6):
//
//  • Намерение. setProject(projectId) — единственный внешний вход. Цель принимается до
//    первого ожидания; неотправленная прежняя цель схлопывается (её вызывающий получает
//    «superseded»), отправленный вызов сменой цели не отменяется, а повтор той же цели
//    в полёте присоединяется к её результату.
//  • Факт по эпохе. На эпоху соединения — одно состояние членства: none / joined(id) /
//    unknown. Подтверждение своего вызова на живой эпохе всегда меняет факт, даже если
//    цель инициатора уже вытеснена; позднее подтверждение другой эпохи не меняет ничего.
//  • Переход. После каждого подтверждения очередь заново сверяет последнюю цель с фактом:
//    подтверждена другая группа — Leave и его подтверждение, затем цель читается снова;
//    групп нет и цель проектная — один Join; факт совпал — транспорта нет. REST-снимок
//    в очередь не ставится: его задержка не блокирует следующий переход, а поздний
//    ответ гасит epoch-guard своего scope.
//  • Отказ. Публикуется только подтверждённая область: результат очереди несёт фактическую
//    область (после снятого Leave это «Личное», после отказа Leave — прежний проект), и
//    вызывающий (команда) применяет контекст из результата, а не оптимистично.
//  • Неопределённый исход. Отказ, не доказывающий отсутствие эффекта, отмечает соединение
//    недостоверным; очередь опускает каталоговое соединение существующим stop, и только
//    после подтверждённого закрытия начинает новую эпоху (JoinUser перед проектом). Одна
//    переподписка на новой эпохе — восстановление после одиночного сбоя; повторный
//    недоказанный исход завершает намерение недоступностью, и автоматических повторов
//    больше нет: новое явное действие — новая цель.
//
// Выбора здесь нет: им владеет ContextStore (реестр команд), и вызывающий сообщает
// автомату о смене, а экранный контекст применяет из результата этой очереди. Здесь же —
// единственный JoinUser на соединение: personal-чаты одного человека, а не каждой операции.

import type { ApiClient } from '../api/client.ts';
import { HubRejected, type SessionHubClient } from '../hub/client.ts';
import type { LiveMessage } from '../protocol/serverMessages.ts';
import { CatalogStore, PERSONAL_SCOPE_KEY, scopeKeyOfProjectId } from './store.ts';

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

/**
 * Предел автоматических переподписок цели после недоказанного исхода (разрез: автоматических
 * повторов нет). Одна — восстановление после одиночного сбоя; дальше намерение завершается
 * `unavailable`, а новую попытку даёт только новое явное действие.
 */
const MAX_GOAL_RECOVERIES = 1;

export type CatalogLiveOptions = {
  api: CatalogApi;
  hub: CatalogHub;
  store: CatalogStore;
  token: string;
  /** userId профиля — из MeResponse; JoinUser принимает только своего. */
  userId: string;
};

/**
 * Исход одного принятого действия смены области.
 * applied/unchanged — контекст этой области можно применять; superseded — действие
 * вытеснено более поздним (своего сообщения и контекста у него нет); refused — сервер
 * отказал, публикуется фактическая `area` (может быть «Личное», если Leave уже снял
 * прежнюю группу); unavailable — исход недоказан, область не публикуется, намерение
 * завершено (автоматического повтора больше нет).
 */
export type ProjectTransitionResult = (
  | { outcome: 'applied'; projectId: string | null }
  | { outcome: 'unchanged'; projectId: string | null }
  | { outcome: 'superseded'; projectId: string | null }
  | { outcome: 'refused'; projectId: string | null; area: string | null; error: Error }
  | { outcome: 'unavailable'; projectId: string | null; area: string | null; error: Error }
) & {
  /**
   * true — этот вызов присоединился к уже принятой чужой цели той же области и
   * получил её исход как наблюдатель. Итог и строку ошибки публикует владелец цели;
   * присоединившийся их не повторяет (иначе одно действие даёт две строки).
   */
  joined?: true;
};

/** Фактическое членство на текущей эпохе соединения. `unknown` — исход недоказан. */
type Membership =
  | { kind: 'none' }
  | { kind: 'joined'; projectId: string }
  | { kind: 'unknown' };

/** Шаг перехода: ровно один вызов транспорта. */
type Step = { kind: 'join' | 'leave'; projectId: string };

/** Принятое намерение и ожидающий его вызывающий (или восстановление без вызывающего). */
type Goal = {
  projectId: string | null;
  /**
   * Сколько раз цель уже переиздавалась на новой эпохе после недоказанного исхода.
   * Считается на цель, а не на соединение: стойкий сбой не крутит автоповтор, а новое
   * явное действие заводит новую цель со своим бюджетом.
   */
  recoveries: number;
  /**
   * У цели есть вызывающий-владелец: он публикует итог и ошибку. Восстановительная
   * цель после reconnect вызывающего не имеет; первый явный вызов, присоединившийся
   * к ней, становится владельцем.
   */
  owner: boolean;
  done: { promise: Promise<ProjectTransitionResult>; resolve: (value: ProjectTransitionResult) => void };
};

function deferredGoal(projectId: string | null, owner: boolean): Goal {
  let resolve!: (value: ProjectTransitionResult) => void;
  const promise = new Promise<ProjectTransitionResult>((res) => { resolve = res; });
  return { projectId, recoveries: 0, owner, done: { promise, resolve } };
}

function asError(err: unknown): Error {
  return err instanceof Error ? err : new Error(String(err));
}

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

  /** Эпоха каталогового соединения: растёт на каждом обрыве/новом соединении. */
  #epoch = 0;
  /** Факт членства на текущей эпохе; `unknown` — исход вызова недоказан. */
  #membership: Membership = { kind: 'none' };
  /**
   * Подъём текущей эпохи (connect + JoinUser). Один промис на эпоху: очередь и
   * восстановление делят его, а не поднимают соединение дважды. Сбрасывается на
   * обрыве эпохи и при отказе подъёма.
   */
  #ready: Promise<void> | null = null;
  #readyEpoch = -1;
  /** Последняя принятая цель; `null` — очередь свободна. */
  #goal: Goal | null = null;
  #pumping = false;
  /**
   * Вызов членства в полёте. Факт `#membership` в это время — ещё прежний (Leave не
   * подтверждён, Join не подтверждён), поэтому быстрый путь setProject на нём молчит:
   * иначе повторный выбор той же группы вернул бы «unchanged», а Leave через миг снял бы
   * группу — контекст разошёлся бы с фактом.
   */
  #inFlight = false;
  /** Идущее опускание недостоверного соединения (общее для всех ожидающих). */
  #recovering: Promise<void> | null = null;
  /** Последняя подтверждённая (опубликованная) область; null — «Личное». */
  #confirmedProjectId: string | null = null;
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
        // Связь рвётся: членство эпохи больше не достоверно, данные под вопросом.
        this.#breakEpoch();
        this.#store.invalidateAllLoaded();
      });
      this.#hub.onReconnected(() => {
        void this.#onReconnected();
      });
      this.#hub.onClose(() => {
        // Соединение закрыто: членство на нём не действует. Транспорт сам поднимет
        // новое (hub/client.ts) — восстановление доведёт та же очередь.
        this.#breakEpoch();
      });
    }
    await this.#handshake();
  }

  /**
   * Единственный вход смены области. Цель фиксируется до первого ожидания; повтор той
   * же цели в полёте присоединяется к его результату; неотправленная прежняя цель
   * схлопывается (её вызывающий получает «superseded»). Возвращает, что делать
   * контексту: применить подтверждённую область (applied/unchanged), молчать
   * (superseded) или показать одну ошибку (refused/unavailable).
   */
  async setProject(projectId: string | null): Promise<ProjectTransitionResult> {
    const pending = this.#goal;
    if (pending !== null) {
      if (pending.projectId === projectId) {
        // Та же цель в полёте: присоединяемся к её исходу. Владелец публикует итог и
        // ошибку один раз; присоединившийся вызывающий получает их как наблюдатель.
        // Цель восстановления вызывающего не имеет — первый присоединившийся и есть владелец.
        if (!pending.owner) {
          pending.owner = true;
          return pending.done.promise;
        }
        return pending.done.promise.then((result) => ({ ...result, joined: true as const }));
      }
      // Неподтверждённая прежняя цель вытеснена: её транспорт (если уже послан) не
      // отменяется — факт из него очередь учтёт при следующей сверке.
      this.#goal = null;
      pending.done.resolve({ outcome: 'superseded', projectId: pending.projectId });
    }
    // Факт уже соответствует цели (эпоха достоверна, вызова в полёте нет): транспорта нет.
    if (!this.#inFlight && this.#matches(projectId)) {
      this.#confirmedProjectId = projectId;
      this.#ensureScopeLoaded(projectId);
      return { outcome: 'unchanged', projectId };
    }
    const goal = deferredGoal(projectId, true);
    this.#goal = goal;
    void this.#pump();
    return goal.done.promise;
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

  // ── очередь согласования ─────────────────────────────────────────────────

  /**
   * Один исполнитель переходов. Пока цель не подтверждена, он повторяет сверку:
   * факт совпал — публикация; иначе ровно один транспортный шаг за итерацию.
   * Отправленный вызов не отменяется — следующая итерация начнётся после его ответа.
   */
  async #pump(): Promise<void> {
    if (this.#pumping) return;
    this.#pumping = true;
    try {
      while (this.#goal !== null) {
        // Недостоверная эпоха: новый Join не шлём, пока восстановление не даст новую.
        // При обрыве связи восстановление ведёт onReconnected (транспорт сам поднимает
        // соединение); здесь очередь просто ждёт его и закончится.
        if (this.#membership.kind === 'unknown') return;
        const goal = this.#goal;
        if (this.#matches(goal.projectId)) {
          this.#applyGoal(goal);
          continue; // goal снят; возможно, уже пришла следующая цель
        }
        await this.#step(goal);
      }
    } catch (err) {
      const goal = this.#goal;
      if (goal !== null) {
        this.#goal = null;
        goal.done.resolve({
          outcome: 'unavailable',
          projectId: goal.projectId,
          area: this.#confirmedProjectId,
          error: asError(err),
        });
      }
    } finally {
      this.#pumping = false;
    }
  }

  /** Факт соответствует цели на достоверной эпохе. */
  #matches(projectId: string | null): boolean {
    const membership = this.#membership;
    if (membership.kind === 'unknown') return false;
    if (membership.kind === 'none') return projectId === null;
    return membership.projectId === projectId;
  }

  /**
   * Публикация подтверждённой области: очередь уже свободна, а снимок идёт своим путём.
   * Исход отдан сразу по подтверждённому факту членства: задержанный или поздний
   * REST-снимок не откладывает публикацию и не может вернуть прежнюю область после
   * более нового выбора (откат контекста снимком — ровно этот дефект).
   */
  #applyGoal(goal: Goal): void {
    if (this.#goal === goal) this.#goal = null;
    this.#confirmedProjectId = goal.projectId;
    void this.#loadScope(scopeKeyOfProjectId(goal.projectId));
    goal.done.resolve({ outcome: 'applied', projectId: goal.projectId });
  }

  /** Ровно один транспортный шаг к цели: Leave лишней группы или Join нужной. */
  async #step(goal: Goal): Promise<void> {
    try {
      await this.#ensureReady();
    } catch (err) {
      // Соединение не поднялось — вызов не отправлен, эффекта нет: одна ошибка наружу.
      if (this.#goal === goal) {
        this.#goal = null;
        goal.done.resolve({
          outcome: 'unavailable',
          projectId: goal.projectId,
          area: this.#confirmedProjectId,
          error: asError(err),
        });
      }
      return;
    }
    if (this.#ready === null || this.#readyEpoch !== this.#epoch) return; // эпоха сменилась
    if (this.#goal !== goal) return; // цель вытеснена, пока поднимали соединение
    const step = this.#nextStep(goal.projectId);
    if (step === null) return; // факт совпал (сверка выше) — сюда не попадаем

    const epoch = this.#epoch;
    this.#inFlight = true;
    try {
      if (step.kind === 'join') await this.#hub.joinProject(step.projectId);
      else await this.#hub.leaveProject(step.projectId);
      if (epoch !== this.#epoch) return; // позднее подтверждение другой эпохи
      this.#membership = step.kind === 'join'
        ? { kind: 'joined', projectId: step.projectId }
        : { kind: 'none' };
    } catch (err) {
      if (epoch !== this.#epoch) return; // поздний отказ другой эпохи ничего не меняет
      if (err instanceof HubRejected) {
        // Сервер отказал без изменения групп: факт прежний, повтор — только новым
        // явным действием. Публикуется фактическая область (после снятого Leave — «Личное»).
        if (this.#goal === goal) this.#refuseGoal(goal, err);
        return;
      }
      // Исход недоказан (потеря подтверждения, ошибка после возможного эффекта):
      // соединение недостоверно — опускаем канал и начинаем новую эпоху после закрытия.
      this.#membership = { kind: 'unknown' };
      if (goal.recoveries >= MAX_GOAL_RECOVERIES) {
        // Стойкий недоказанный исход: намерение завершается недоступностью, а
        // автоматического повтора больше нет — новую попытку даёт только новое явное
        // действие. Без этого промис намерения не резолвился ни одним путём и команда
        // висела вечно, а повтор Join крутился без границы.
        if (this.#goal === goal) {
          this.#goal = null;
          goal.done.resolve({
            outcome: 'unavailable',
            projectId: goal.projectId,
            area: this.#confirmedProjectId,
            error: asError(err),
          });
        }
      } else {
        goal.recoveries += 1;
      }
      await this.#resetEpoch(goal);
    } finally {
      this.#inFlight = false;
    }
  }

  #nextStep(projectId: string | null): Step | null {
    const membership = this.#membership;
    if (membership.kind === 'unknown') return null;
    if (membership.kind === 'joined') {
      if (membership.projectId === projectId) return null;
      return { kind: 'leave', projectId: membership.projectId };
    }
    return projectId === null ? null : { kind: 'join', projectId };
  }

  /** Достоверный отказ: публикуется фактическая область, ошибка — одна строка вызывающему. */
  #refuseGoal(goal: Goal, error: Error): void {
    this.#goal = null;
    const area = this.#factArea();
    this.#confirmedProjectId = area;
    this.#ensureScopeLoaded(area);
    goal.done.resolve({ outcome: 'refused', projectId: goal.projectId, area, error });
  }

  /** Фактическая область членства: joined — проект, none — «Личное», unknown — прежняя. */
  #factArea(): string | null {
    const membership = this.#membership;
    if (membership.kind === 'joined') return membership.projectId;
    if (membership.kind === 'none') return null;
    return this.#confirmedProjectId;
  }

  /**
   * Неопределённый исход: опустить только каталоговое соединение (существующим stop).
   * Новый Join не уходит до подтверждённого закрытия; после него — новая эпоха, а
   * JoinUser перед проектом сделает очередь. Закрытие не подтвердилось — область не
   * публикуется, вызывающий получает недоступность.
   */
  async #resetEpoch(goal: Goal): Promise<void> {
    if (this.#recovering !== null) {
      await this.#recovering;
      return;
    }
    const run = (async () => {
      try {
        await this.#hub.stop();
      } catch (err) {
        if (this.#goal === goal) {
          this.#goal = null;
          goal.done.resolve({
            outcome: 'unavailable',
            projectId: goal.projectId,
            area: this.#confirmedProjectId,
            error: asError(err),
          });
        }
        return;
      }
      this.#bumpEpoch();
      this.#membership = { kind: 'none' };
    })();
    this.#recovering = run;
    try {
      await run;
    } finally {
      if (this.#recovering === run) this.#recovering = null;
    }
  }

  // ── служебное ─────────────────────────────────────────────────────────────

  /** Обрыв/закрытие: факт эпохи недостоверен, подъём нужно пройти заново. */
  #breakEpoch(): void {
    this.#bumpEpoch();
    this.#membership = { kind: 'unknown' };
  }

  #bumpEpoch(): void {
    this.#epoch += 1;
    this.#ready = null;
    this.#readyEpoch = -1;
  }

  /** Поднять текущую эпоху один раз: connect + JoinUser перед любым проектным вызовом. */
  #ensureReady(): Promise<void> {
    if (this.#ready !== null && this.#readyEpoch === this.#epoch) return this.#ready;
    const epoch = this.#epoch;
    const promise = (async () => {
      await this.#hub.connect();
      await this.#hub.joinUser(this.#userId);
    })();
    this.#ready = promise;
    this.#readyEpoch = epoch;
    // Отказ сбрасывает подъём: следующая попытка (только по новому явному действию)
    // пройдёт connect заново, а не воспользуется отвергнутым обещанием.
    void promise.catch(() => {
      if (this.#ready === promise) {
        this.#ready = null;
        this.#readyEpoch = -1;
      }
    });
    return promise;
  }

  async #handshake(): Promise<void> {
    await this.#ensureReady();
    await this.#loadProjects();
    await this.#loadScope(PERSONAL_SCOPE_KEY);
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

  /** Загрузка scope, если его ещё нет или он устарел (свой путь — #loadScope). */
  #ensureScopeLoaded(projectId: string | null): void {
    const scopeKey = scopeKeyOfProjectId(projectId);
    const state = this.#store.scopeState(scopeKey);
    if (state?.loaded === true && state.stale !== true) return;
    void this.#loadScope(scopeKey);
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
   * Отнесение кадра: известный id — по своему чату (row.projectId); незнакомый — к
   * фактической подписке (состояние членства, а не желаемая цель: кадры приходят только
   * из групп, в которых мы состоим). Недостоверная эпоха — к последней подтверждённой
   * области; желаемому проекту незнакомый кадр не приписывается.
   */
  #scopeOfEvent(message: LiveMessage): string {
    const sessionId = sessionIdOf(message);
    const known = sessionId.length > 0 ? this.#store.chat(sessionId) : undefined;
    if (known) return scopeKeyOfProjectId(known.projectId);
    return scopeKeyOfProjectId(this.#visibleArea());
  }

  /** Видимая фактическая область: подписка, а при недостоверной эпохе — подтверждённая. */
  #visibleArea(): string | null {
    return this.#membership.kind === 'joined'
      ? this.#membership.projectId
      : this.#confirmedProjectId;
  }

  #applyEvent(message: LiveMessage, scopeKey: string): void {
    if (message.type === 'unknown') {
      // Неизвестный кадр: что изменилось вне наблюдаемых строк — неизвестно,
      // поэтому все загруженные scope честно помечаются stale и видимый сверяется.
      this.#store.invalidateAllLoaded();
      this.#scheduleReconcile(scopeKeyOfProjectId(this.#visibleArea()));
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
    // Новое соединение не знает членства: новая эпоха, rejoin пользователя, затем
    // очередь доводит фактическую область до последней подтверждённой (или цели в полёте).
    this.#bumpEpoch();
    this.#membership = { kind: 'none' };
    try {
      await this.#ensureReady();
    } catch {
      this.#store.invalidateAllLoaded();
      return;
    }
    await this.#loadProjects();
    await this.#loadScope(PERSONAL_SCOPE_KEY);
    for (const scopeKey of this.#store.scopeKeys()) {
      const state = this.#store.scopeState(scopeKey);
      if (state?.loaded && scopeKey !== PERSONAL_SCOPE_KEY && scopeKey !== scopeKeyOfProjectId(this.#confirmedProjectId)) {
        this.#store.markScopeStale(scopeKey, true);
      }
    }
    if (this.#goal === null) {
      const target = this.#confirmedProjectId;
      if (!this.#matches(target)) this.#goal = deferredGoal(target, false); // восстановление без вызывающего
    }
    void this.#pump();
  }
}
