// ApiClient — закрытый набор REST-методов MVP (§4.3 разреза): вход, профиль, каталоги
// проектов/чатов/персон, создание чата и история. Не универсальный fetch для команд:
// пути зафиксированы, другого none нет. 400/401/429 разбираются в типизированные ошибки;
// в текстах ошибок fetch нет ни пароля, ни токена.
//
// Создание чата (§4.4): только {mode:"acceptEdits", name?} — без private/resumeSessionId/
// model/agentName/effort: их значения выбирает сервер. После неизвестного исхода POST не
// повторяется: idempotency key у этих ручек нет (автоповтор дал бы второй чат).

import type { StoredMessage } from '../protocol/storedMessages.ts';
import type {
  ChatSearchParams,
  ChatSearchResponseDto,
  LoginResponse,
  MeResponse,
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

/** mode нового чата — единственный, который просит CLI (§4.3). */
const NEW_CHAT_MODE = 'acceptEdits';

/** Тело POST создания: mode и необязательное имя; undefined выпадает из JSON. */
type CreateChatBody = { mode: string; name?: string; projectId?: string };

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

  /** POST /api/projects/{id}/sessions — /new в проекте; персону по умолчанию выбирает сервер. */
  async createProjectSession(token: string, projectId: string, name?: string): Promise<SessionDto> {
    return await this.request<SessionDto>('POST', `/projects/${enc(projectId)}/sessions`, chatBody(name), token);
  }

  /** GET /api/projects/{id}/sessions/{sid}/history — полный снимок истории проектного чата. */
  async projectSessionHistory(token: string, projectId: string, sessionId: string): Promise<StoredMessage[]> {
    return await this.readHistory('GET', `/projects/${enc(projectId)}/sessions/${enc(sessionId)}/history`, token);
  }

  /** GET /api/chats — чаты вне проекта («личное пространство»). */
  async chats(token: string): Promise<SessionDto[]> {
    return await this.request<SessionDto[]>('GET', '/chats', undefined, token);
  }

  /** POST /api/chats — /new вне проекта; собеседника провижит сервер. */
  async createChat(token: string, name?: string): Promise<SessionDto> {
    return await this.request<SessionDto>('POST', '/chats', chatBody(name), token);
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
  async createPersonaChat(token: string, personaId: string, projectId?: string, name?: string): Promise<SessionDto> {
    const body: CreateChatBody = chatBody(name);
    if (projectId !== undefined) body.projectId = projectId;
    return await this.request<SessionDto>('POST', `/personas/${enc(personaId)}/chats`, body, token);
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

function chatBody(name?: string): CreateChatBody {
  const body: CreateChatBody = { mode: NEW_CHAT_MODE };
  if (name !== undefined) body.name = name;
  return body;
}

function serverMessage(payload: unknown): string | null {
  if (payload && typeof payload === 'object') {
    const error = (payload as Record<string, unknown>).error;
    if (typeof error === 'string' && error.length > 0) return error;
  }
  return null;
}
