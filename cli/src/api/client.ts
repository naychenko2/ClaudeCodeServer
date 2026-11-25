// ApiClient — закрытый набор REST-методов S1 (см. §4.3 разреза): login и me.
// Не универсальный fetch для команд: пути зафиксированы. 400/401/429 разбираются в
// типизированные ошибки; в текстах ошибок fetch нет ни пароля, ни токена.

import type { LoginResponse, MeResponse } from './types.ts';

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

export type FetchImpl = typeof fetch;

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

  private async request<T>(method: string, path: string, body?: unknown, token?: string): Promise<T> {
    const headers: Record<string, string> = { accept: 'application/json' };
    if (body !== undefined) headers['content-type'] = 'application/json';
    if (token !== undefined) headers.authorization = `Bearer ${token}`;

    let response: Response;
    try {
      response = await this.fetchImpl(`${this.serverUrl}/api${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch {
      // Текст сетевой ошибки fetch не содержит тела запроса — ни пароля, ни токена.
      throw new ConnectionError(`Нет связи с сервером ${this.serverUrl}.`);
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
      throw new ApiError(status, serverError ?? `Сервер ответил ${status}.`);
    }
    if (payload === null) {
      throw new ApiError(status, 'Сервер вернул пустой или нечитаемый ответ.');
    }
    return payload as T;
  }
}

function serverMessage(payload: unknown): string | null {
  if (payload && typeof payload === 'object') {
    const error = (payload as Record<string, unknown>).error;
    if (typeof error === 'string' && error.length > 0) return error;
  }
  return null;
}
