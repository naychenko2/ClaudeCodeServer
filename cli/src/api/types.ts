// DTO REST-ответов, нужные CLI (образец формы — frontend/src/features/account/types.ts,
// но не импорт: здесь только поля S1). Имена полей — camelCase JSON сервера
// (AuthController.Login / AuthController.Me).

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
