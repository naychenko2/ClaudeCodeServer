// DTO REST-ответов, нужные CLI (образец формы — frontend/src/features/account/types.ts,
// но не импорт: здесь только поля S1–S2). Имена полей — camelCase JSON сервера
// (AuthController.Login / AuthController.Me, ProjectsController.WithCount,
// SessionsController, ChatsController, PersonasController).
//
// Типы намеренно неполные: в них входят ровно поля, которые читает клиент.
// Полные модели сервера (Models/Session.cs, Models/Project.cs, Models/Persona.cs) шире —
// лишние поля ответа просто не описаны здесь.

export type LoginResponse = {
  token: string;
  /** ISO-строка срока жизни JWT (сервер выдаёт 30 дней, refresh endpoint нет). */
  expiresAt: string;
  username: string;
  displayName?: string | null;
};

export type MeResponse = {
  userId: string;
  username: string;
  displayName?: string | null;
  role?: string;
};

/** GET /api/projects (ProjectsController.WithCount): id, имя и счётчик чатов. */
export type ProjectDto = {
  id: string;
  name: string;
  /** Чатов проекта в списке (SessionCount из WithCount); может не прийти на других руках. */
  sessionCount?: number;
};

/**
 * Состояние чата — строковое имя enum SessionStatus (Starting|Working|Active|Waiting|
 * Finished|Error|Orphaned): именованные enum в System.Text.Json сериализуются строкой.
 * Неизвестное значение — «неизвестное», не падение REPL.
 *
 * Список единственный: тип выводится из него, рантайм-проверка (живой status_changed,
 * о котором пишет каталог) читает его же — новый статус появляется здесь, а не в двух местах.
 */
export const SESSION_STATUSES = ['starting', 'working', 'active', 'waiting', 'finished', 'error', 'orphaned'] as const;
export type SessionStatusDto = (typeof SESSION_STATUSES)[number];

/** Неизвестное значение статуса — «неизвестное» (null), а не падение разбора. */
export function isSessionStatus(value: unknown): value is SessionStatusDto {
  return typeof value === 'string' && (SESSION_STATUSES as readonly string[]).includes(value);
}

/**
 * Режимы прав чата — ровно wire-токены сервера (ClaudeMode.ToWireToken и
 * JsonStringEnumConverter(CamelCase) дают одно и то же). Список единственный:
 * новый режим появляется здесь, а не в двух местах; другого набора CLI не знает.
 */
export const SESSION_MODES = ['default', 'acceptEdits', 'plan', 'auto', 'dontAsk', 'bypass'] as const;
export type SessionModeDto = (typeof SESSION_MODES)[number];

/** Неизвестное значение режима — «неизвестное» (null), а не падение разбора. */
export function isSessionMode(value: unknown): value is SessionModeDto {
  return typeof value === 'string' && (SESSION_MODES as readonly string[]).includes(value);
}

/** Session на границе сериализации (SessionJsonConverter): поля, которые читает CLI. */
export type SessionDto = {
  id: string;
  name?: string | null;
  /** null — чат вне проекта (личное пространство). */
  projectId?: string | null;
  status?: SessionStatusDto;
  updatedAt?: string;
  /**
   * Закреплённая модель чата (ADR-007 §9.1): null/отсутствует — её решает сервер
   * по месту хода, и «текущей модели чата» у клиента нет до первого session_started.
   */
  model?: string | null;
  /** Режим прав чата — wire-токен из SESSION_MODES. */
  mode?: string | null;
  /** Собеседник чата; null/отсутствует — не назначен. */
  personaId?: string | null;
};

/** Persona (PersonasController.List): id, имя и handle для строки списка. */
export type PersonaDto = {
  id: string;
  name: string;
  handle?: string;
  /** null/отсутствует — глобальная персона; иначе — персона проекта. */
  projectId?: string | null;
};

// ── поиск по чатам (CS-4, ChatSearchContracts.cs) ───────────────────────────
// Сервер отдаёт snippet уже разобранным на части: сырой markup FTS-функции
// (`<mark>`/`<b>`) клиенту не приходит никогда, клиент рисует текст и флаг.

/** Непрерывный отрезок фрагмента: match=true — совпавшая часть запроса. */
export type SearchPartDto = {
  text: string;
  match: boolean;
};

/** Content-совпадение: роль записки индекса, её номер в истории, время и части. */
export type ChatSearchMatchDto = {
  kind: string;
  messageIndex: number;
  /** null — порядок внутри истории задаёт messageIndex. */
  timestamp: number | null;
  parts: SearchPartDto[];
};

/** Одна строка выдачи — один чат. match=null — совпадение только по названию. */
export type ChatSearchItemDto = {
  chat: SessionDto;
  /** Имя проекта; null — чат вне проекта («Личное»). */
  projectName?: string | null;
  match?: ChatSearchMatchDto | null;
};

/** GET /api/chats/search: честные признаки полноты и состояния индекса. */
export type ChatSearchResponseDto = {
  items: ChatSearchItemDto[];
  nextCursor?: string | null;
  complete: boolean;
  /** ready | indexing | degraded — состояние индекса, а не результата. */
  indexState: string;
  /** false — content-ветка не применялась (пустой q или один символ): ответ title-only. */
  contentSearched: boolean;
};

/** Охват поиска: текущий контекст (проект или «Личное») либо все доступные проекты. */
export type ChatSearchScope = 'current' | 'global';

/** Архив в выдаче: exclude (по умолчанию) | include | only. */
export type ChatSearchArchived = 'exclude' | 'include' | 'only';

/** Параметры запроса поиска; пустые поля в URL не попадают. */
export type ChatSearchParams = {
  q: string;
  /** Текущий проект; вместе с global=true взаимоисключающи. */
  projectId?: string | null;
  global?: boolean;
  archived?: ChatSearchArchived;
  limit?: number;
  cursor?: string | null;
};

/**
 * Пункт каталога моделей (ModelsController.Get → GET /api/models): только то, чем
 * вариант называют. providers/assignments на wire есть, но к строке выбора CLI не
 * обращается — их резолв делает сервер на запуске хода.
 */
export type ModelOptionDto = {
  value: string;
  displayName?: string | null;
};
