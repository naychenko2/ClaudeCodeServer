// ApiClient — закрытый набор REST-методов MVP (§4.3 разреза): вход, профиль, каталоги
// проектов/чатов/персон, создание чата и история. Не универсальный fetch для команд:
// пути зафиксированы, другого none нет. 400/401/429 разбираются в типизированные ошибки;
// в текстах ошибок fetch нет ни пароля, ни токена.
//
// Создание чата (§4.4): {mode, name?, personaId?, model?} — без private/resumeSessionId/
// agentName/effort: их значения выбирает сервер. mode по умолчанию — прежний acceptEdits;
// свой режим и собеседник даёт человек явно (CLI-W2-2). После неизвестного исхода POST не
// повторяется: idempotency key у этих ручек нет (автоповтор дал бы второй чат).
//
// Смена настроек открытого чата (CLI-W2-2): правки чата вне проекта живут на /chats/{id},
// проектной сессии — на её проектной ручке (ChatsController.OwnedChat требует ProjectId
// is null — на проектном чате она ответила бы 404). Режим прав — единственный общий путь:
// ChatsController.SetMode резолвит владельца через проект (DenyOwnerTurn), своей ручки
// mode у SessionsController нет. Ответ каждой смены — обновлённый Session: его применяет
// вызывающий, повторного open не нужно.

import type { StoredMessage } from '../protocol/storedMessages.ts';
import type {
  ChatSearchParams,
  ChatSearchResponseDto,
  LoginResponse,
  MeResponse,
  ModelOptionDto,
  PersonaDto,
  ProjectDto,
  SessionDto,
} from './types.ts';

export class ApiError extends Error {
  status: number;
  /** Значение заголовка Retry-After как прислано (секунды или HTTP-date), иначе null. */
  retryAfter: string | null;

  constructor(status: number, message: string, retryAfter: string | null = null) {
    super(message);
    this.status = status;
    this.retryAfter = retryAfter;
  }
}

export class BadRequestError extends ApiError {}
export class UnauthorizedError extends ApiError {}
export class RateLimitedError extends ApiError {}
export class ConnectionError extends ApiError {
  constructor(message: string) {
    super(0, message);
  }
}

/**
 * Ответ сервера пришёл, но не той формы (например, у поиска нет items/complete).
 * Отдельный вид, хотя status тоже 0: «нет связи» и «сервер ответил не то» — разные
 * отказы, и футер не должен называть второй первым (R-CS-6).
 */
export class InvalidResponseError extends ApiError {
  constructor(message: string) {
    super(0, message);
  }
}

export type FetchImpl = typeof fetch;

/** mode нового чата по умолчанию — прежний §4.3; свой режим даёт человек явно. */
const NEW_CHAT_MODE = 'acceptEdits';

/**
 * Настройки нового чата, о которых просит человек: имя, собеседник, модель, режим прав.
 * Остальные (§4.4) — private/resumeSessionId/agentName/effort — здесь не появляются:
 * их значения выбирает сервер.
 */
export type CreateChatOptions = { name?: string; personaId?: string; model?: string; mode?: string };

/** Тело POST создания; undefined выпадает из JSON — отсутствующее поле не отправляется. */
type CreateChatBody = { mode: string; name?: string; projectId?: string; personaId?: string; model?: string };

export class ApiClient {
  private serverUrl: string;
  private fetchImpl: FetchImpl;

  constructor(serverUrl: string, fetchImpl: FetchImpl = fetch) {
    this.serverUrl = serverUrl;
    this.fetchImpl = fetchImpl;
  }

  async login(username: string, password: string): Promise<LoginResponse> {
    const data = await this.request<LoginResponse>('POST', '/auth/login', { username, password });
    if (typeof data.token !== 'string' || typeof data.expiresAt !== 'string' || typeof data.username !== 'string') {
      throw new ApiError(0, 'Сервер вернул неполный ответ входа.');
    }
    return data;
  }

  async me(token: string): Promise<MeResponse> {
    const data = await this.request<MeResponse>('GET', '/auth/me', undefined, token);
    if (typeof data.userId !== 'string' || typeof data.username !== 'string') {
      throw new ApiError(0, 'Сервер вернул неполный ответ профиля.');
    }
    return data;
  }

  /** GET /api/projects — список доступных проектов (счётчик чатов берётся из ответа). */
  async projects(token: string): Promise<ProjectDto[]> {
    return await this.request<ProjectDto[]>('GET', '/projects', undefined, token);
  }

  /** GET /api/projects/{id}/sessions — чаты выбранного проекта (видимость — на сервере). */
  async projectSessions(token: string, projectId: string): Promise<SessionDto[]> {
    return await this.request<SessionDto[]>('GET', `/projects/${enc(projectId)}/sessions`, undefined, token);
  }

  /** POST /api/projects/{id}/sessions — /new в проекте; не названное выбирает сервер. */
  async createProjectSession(token: string, projectId: string, options: CreateChatOptions = {}): Promise<SessionDto> {
    return await this.request<SessionDto>('POST', `/projects/${enc(projectId)}/sessions`, chatBody(options), token);
  }

  /** GET /api/projects/{id}/sessions/{sid}/history — полный снимок истории проектного чата. */
  async projectSessionHistory(token: string, projectId: string, sessionId: string): Promise<StoredMessage[]> {
    return await this.readHistory('GET', `/projects/${enc(projectId)}/sessions/${enc(sessionId)}/history`, token);
  }

  /** GET /api/chats — чаты вне проекта («личное пространство»). */
  async chats(token: string): Promise<SessionDto[]> {
    return await this.request<SessionDto[]>('GET', '/chats', undefined, token);
  }

  /** POST /api/chats — /new вне проекта; не названного (кроме mode) выбирает сервер. */
  async createChat(token: string, options: CreateChatOptions = {}): Promise<SessionDto> {
    return await this.request<SessionDto>('POST', '/chats', chatBody(options), token);
  }

  /** GET /api/chats/{id} — прямой --chat: чат любого типа; чужой/удалённый — 404 от сервера. */
  async chat(token: string, id: string): Promise<SessionDto> {
    return await this.request<SessionDto>('GET', `/chats/${enc(id)}`, undefined, token);
  }

  /** GET /api/chats/{id}/history — полный снимок истории чата вне проекта. */
  async chatHistory(token: string, id: string): Promise<StoredMessage[]> {
    return await this.readHistory('GET', `/chats/${enc(id)}/history`, token);
  }

  /**
   * GET /api/chats/search — поиск по названиям и сообщениям (CS-4). Abort доходит до
   * сети: его сигнал уходит в fetch, а отмена не превращается в ConnectionError —
   * вызывающий различает «отменили» и «нет связи».
   */
  async searchChats(token: string, params: ChatSearchParams, signal?: AbortSignal): Promise<ChatSearchResponseDto> {
    const query = new URLSearchParams();
    query.set('q', params.q);
    if (typeof params.projectId === 'string' && params.projectId.length > 0) query.set('projectId', params.projectId);
    if (params.global === true) query.set('global', 'true');
    if (params.archived !== undefined) query.set('archived', params.archived);
    if (params.limit !== undefined) query.set('limit', String(params.limit));
    if (typeof params.cursor === 'string' && params.cursor.length > 0) query.set('cursor', params.cursor);
    const data = await this.request<ChatSearchResponseDto>('GET', `/chats/search?${query.toString()}`, undefined, token, signal);
    if (!Array.isArray(data?.items) || typeof data.complete !== 'boolean') {
      throw new InvalidResponseError('Сервер вернул неполный ответ поиска.');
    }
    return data;
  }

  /** GET /api/personas?scope=context[&projectId=…] — персоны текущего контекста. */
  async personas(token: string, projectId?: string): Promise<PersonaDto[]> {
    const query = projectId !== undefined ? `?scope=context&projectId=${enc(projectId)}` : '?scope=context';
    return await this.request<PersonaDto[]>('GET', `/personas${query}`, undefined, token);
  }

  /** POST /api/personas/{id}/chats — /talk; проектную/глобальную рамку решает сервер. */
  async createPersonaChat(token: string, personaId: string, projectId?: string, options: CreateChatOptions = {}): Promise<SessionDto> {
    const body: CreateChatBody = chatBody(options);
    if (projectId !== undefined) body.projectId = projectId;
    return await this.request<SessionDto>('POST', `/personas/${enc(personaId)}/chats`, body, token);
  }

  /**
   * GET /api/models — каталог моделей для строки вариантов (/model без аргумента).
   * Читается ровно список выбора: не-список или элемент без value — не «пустой каталог»,
   * а отказ формы (тот же приём, что у readHistory).
   */
  async models(token: string): Promise<ModelOptionDto[]> {
    const payload = await this.request<unknown>('GET', '/models', undefined, token);
    const items = payload !== null && typeof payload === 'object' ? (payload as Record<string, unknown>).models : undefined;
    if (!Array.isArray(items)) {
      throw new ApiError(0, 'Сервер вернул каталог моделей не списком.');
    }
    const options: ModelOptionDto[] = [];
    for (const item of items) {
      if (item === null || typeof item !== 'object') continue;
      const value = (item as Record<string, unknown>).value;
      if (typeof value !== 'string' || value === '') continue;
      const name = (item as Record<string, unknown>).displayName;
      options.push({ value, displayName: typeof name === 'string' ? name : null });
    }
    return options;
  }

  /**
   * Сменить модель открытого чата: PUT /chats/{id} или его проектной ручки — по типу чата
   * (тот же history-роутинг, что у readHistoryOf). Тело — только model: имя и прочие
   * правки к этой команде отношения не имеют.
   */
  async setSessionModel(token: string, session: SessionDto, model: string): Promise<SessionDto> {
    return session.projectId
      ? await this.request<SessionDto>('PUT', `/projects/${enc(session.projectId)}/sessions/${enc(session.id)}`, { model }, token)
      : await this.request<SessionDto>('PUT', `/chats/${enc(session.id)}`, { model }, token);
  }

  /**
   * Назначить собеседника открытого чата: POST …/persona, той же ручкой, что и правка
   * имени (тот же history-роутинг). agentName:null — «не .md-агент» (явный ответ на
   * взаимоисключающее поле сервера), не «снять собеседника»: эта команда только назначает.
   */
  async setSessionPersona(token: string, session: SessionDto, personaId: string): Promise<SessionDto> {
    const body = { personaId, agentName: null };
    return session.projectId
      ? await this.request<SessionDto>('POST', `/projects/${enc(session.projectId)}/sessions/${enc(session.id)}/persona`, body, token)
      : await this.request<SessionDto>('POST', `/chats/${enc(session.id)}/persona`, body, token);
  }

  /**
   * Сменить режим прав: PUT /chats/{id}/mode — общий путь для чата вне проекта и проектной
   * сессии (ChatsController.SetMode резолвит владельца через проект; у SessionsController
   * своей ручки режима нет). Отказ права (403 owner_settings) несёт текст сервера.
   */
  async setSessionMode(token: string, session: SessionDto, mode: string): Promise<SessionDto> {
    return await this.request<SessionDto>('PUT', `/chats/${enc(session.id)}/mode`, { mode }, token);
  }

  /** История: без параметров пагинации сервер отдаёт полный плоский массив. */
  private async readHistory(method: 'GET', path: string, token: string): Promise<StoredMessage[]> {
    const payload = await this.request<unknown>(method, path, undefined, token);
    if (!Array.isArray(payload)) {
      // Не плоский массив — сервер ответил страницу или что-то иное: полный снимок не читается.
      throw new ApiError(0, 'Сервер вернул историю не списком записей.');
    }
    return payload as StoredMessage[];
  }

  private async request<T>(method: string, path: string, body?: unknown, token?: string, signal?: AbortSignal): Promise<T> {
    const headers: Record<string, string> = { accept: 'application/json' };
    if (body !== undefined) headers['content-type'] = 'application/json';
    if (token !== undefined) headers.authorization = `Bearer ${token}`;

    let response: Response;
    try {
      response = await this.fetchImpl(`${this.serverUrl}/api${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        ...(signal !== undefined ? { signal } : {}),
      });
    } catch (err) {
      // Отмена — не сетевая ошибка: её видит вызывающий, а не текст «нет связи».
      if (signal?.aborted === true) throw err;
      // Текст сетевой ошибки fetch не содержит тела запроса — ни пароля, ни токена.
      // «Исход неизвестен» — часть смысла: после обрыва непонятно, дошёл ли запрос,
      // и сам он не повторяется (§4.4).
      throw new ConnectionError(`Нет связи с сервером ${this.serverUrl}: исход неизвестен.`);
    }

    const status = response.status;
    if (status === 204) return undefined as T;

    let payload: unknown = null;
    try {
      const text = await response.text();
      payload = text.length > 0 ? JSON.parse(text) : null;
    } catch {
      // Ответ без читаемого JSON — разберём по статусу ниже.
    }
    const serverError = serverMessage(payload);

    if (status === 400) {
      throw new BadRequestError(400, serverError ?? 'Сервер отклонил запрос (400).');
    }
    if (status === 401) {
      throw new UnauthorizedError(401, serverError ?? 'Токен истёк или был отозван.');
    }
    if (status === 429) {
      const retryAfter = response.headers.get('retry-after');
      throw new RateLimitedError(429, serverError ?? 'Слишком много попыток входа.', retryAfter);
    }
    if (status >= 400) {
      // 403/404/409 — отказ права или «нет такого»: текст берётся у сервера, локального обхода нет.
      throw new ApiError(status, serverError ?? `Сервер ответил ${status}.`);
    }
    if (payload === null) {
      throw new ApiError(status, 'Сервер вернул пустой или нечитаемый ответ.');
    }
    return payload as T;
  }
}

function enc(id: string): string {
  return encodeURIComponent(id);
}

function chatBody(options: CreateChatOptions): CreateChatBody {
  const body: CreateChatBody = { mode: options.mode ?? NEW_CHAT_MODE };
  if (options.name !== undefined) body.name = options.name;
  if (options.personaId !== undefined) body.personaId = options.personaId;
  if (options.model !== undefined) body.model = options.model;
  return body;
}

function serverMessage(payload: unknown): string | null {
  if (payload && typeof payload === 'object') {
    const error = (payload as Record<string, unknown>).error;
    if (typeof error === 'string' && error.length > 0) return error;
  }
  return null;
}
