// AuthService — вход/выход и их файловые последствия (§6 разреза).
// Пароль живёт только здесь: в скрытом prompt'е и в теле POST; в тексты ошибок он не попадает.
// Пара serverUrl + username — ключ профиля: токен чужого профиля не отправляется этому
// серверу, а поздний 401 снимает только тот токен, который всё ещё лежит на диске.

import { DEFAULT_SERVER_URL, normalizeServerUrl } from './args.ts';
import { ApiClient, BadRequestError, ConnectionError, RateLimitedError, UnauthorizedError } from './api/client.ts';
import { ConfigStore, type StoredConfig } from './config.ts';
import type { PromptResult } from './terminal/repl.ts';
import { TerminalRenderer } from './terminal/renderer.ts';

// Минимальный контракт источника строк: в рантайме его реализует только Prompter
// (единственный владелец stdin, §3). Тип держит границу, а не класс.
export type PromptSource = {
  line(prompt: string): Promise<PromptResult>;
  hidden(prompt: string): Promise<PromptResult>;
};

/**
 * Сессия клиента. userId — идентичность профиля для каталога и «Недавних» (ключ
 * записей serverUrl+userId): её отдаёт только me(). В resume она приходит с проверкой
 * токена (лишний вызов не нужен); сразу после login её ещё нет — тот, кому она нужна,
 * получает её одним me() (index.ts, путь TUI). В credentials.json её нет: на диске
 * ключ профиля — пара serverUrl+username, а не id.
 */
export type Session = { serverUrl: string; username: string; token: string; expiresAt: string; userId: string | null };

export type ResumeResult =
  | { kind: 'session'; session: Session }
  | { kind: 'none' }
  | { kind: 'expired'; serverUrl: string; username: string }
  | { kind: 'offline'; serverUrl: string };

function isExpired(expiresAt: string): boolean {
  const ms = Date.parse(expiresAt);
  return Number.isFinite(ms) && ms <= Date.now();
}

export class AuthService {
  private store: ConfigStore;
  private apiFactory: (serverUrl: string) => ApiClient;

  constructor(store: ConfigStore, apiFactory: (serverUrl: string) => ApiClient = (u) => new ApiClient(u)) {
    this.store = store;
    this.apiFactory = apiFactory;
  }

  /**
   * Тихий старт: существующий профиль проверяется me(). Login при каждом запуске нет.
   * 401 снимает credentials только если на диске всё ещё тот же token — поздний отказ
   * поверх более свежего входа не должен удалить новый профиль.
   */
  async resume(): Promise<ResumeResult> {
    const cfg = this.store.loadConfig();
    if (!cfg) return { kind: 'none' };
    const creds = this.store.getCredentialsFor(cfg.serverUrl, cfg.username);
    if (!creds) return { kind: 'none' };
    if (isExpired(creds.expiresAt)) {
      this.store.removeCredentialsIfToken(cfg.serverUrl, cfg.username, creds.token);
      return { kind: 'expired', serverUrl: cfg.serverUrl, username: cfg.username };
    }
    try {
      // Проверка токена уже есть (тихий старт). Её ответ несёт и идентичность профиля:
      // тот же вызов отдаёт userId, отдельного me() для него в этом пути нет.
      const me = await this.apiFactory(cfg.serverUrl).me(creds.token);
      return {
        kind: 'session',
        session: { serverUrl: cfg.serverUrl, username: cfg.username, token: creds.token, expiresAt: creds.expiresAt, userId: me.userId },
      };
    } catch (err) {
      if (err instanceof UnauthorizedError) {
        this.store.removeCredentialsIfToken(cfg.serverUrl, cfg.username, creds.token);
        return { kind: 'expired', serverUrl: cfg.serverUrl, username: cfg.username };
      }
      if (err instanceof ConnectionError) {
        // Обрыв связи не роняет локальный профиль: повтор — следующая команда (S4).
        return { kind: 'offline', serverUrl: cfg.serverUrl };
      }
      throw err;
    }
  }

  /**
   * Явный интерактивный вход: адрес → логин → скрытый пароль. Неверный пароль ничего не
   * сохраняет; 429 показывается с Retry-After; автоматических повторов пароля нет.
   */
  async loginInteractive(prompter: PromptSource, renderer: TerminalRenderer, serverFlag: string | null): Promise<Session | null> {
    const cfg = this.store.loadConfig();
    renderer.print('Войдите в AI Home. Пароль будет использован один раз и не сохранится.', 'muted');

    let serverUrl = serverFlag ?? cfg?.serverUrl ?? DEFAULT_SERVER_URL;
    if (serverFlag === null) {
      const { value, cancelled } = await prompter.line(`Адрес сервера › ${serverUrl}`);
      if (cancelled) return null;
      if (value.trim() !== '') {
        try {
          serverUrl = normalizeServerUrl(value.trim());
        } catch (err) {
          renderer.error(err instanceof Error ? err.message : 'Проверьте адрес сервера');
          return null;
        }
      }
    }

    let username = cfg?.username ?? '';
    const askedUsername = await prompter.line(`Имя пользователя › ${username}`);
    if (askedUsername.cancelled) return null;
    if (askedUsername.value.trim() !== '') username = askedUsername.value.trim();
    if (username === '') {
      renderer.error('Укажите имя пользователя.');
      return null;
    }

    let password: string;
    for (;;) {
      const { value, cancelled } = await prompter.hidden('Пароль › ');
      if (cancelled) return null;
      if (value !== '') { password = value; break; }
      renderer.error('Пароль не может быть пустым.');
    }

    try {
      const res = await this.apiFactory(serverUrl).login(username, password);
      const stored: StoredConfig = { serverUrl, username: res.username };
      this.store.saveConfig(stored);
      this.store.saveCredentials({ token: res.token, expiresAt: res.expiresAt, serverUrl, username: res.username });
      renderer.print(`Вход выполнен: ${res.username} · ${serverUrl}`, 'success');
      renderer.print(`Токен: ${this.store.credentialsFile} · права 0600. Пароль не сохранён.`, 'muted');
      // userId здесь ещё нет: /api/auth/login его не отдаёт. Тому, кому он нужен
      // (путь TUI), — один me() после входа; REPL-пути идентичность не требуется.
      return { serverUrl, username: res.username, token: res.token, expiresAt: res.expiresAt, userId: null };
    } catch (err) {
      if (err instanceof RateLimitedError) {
        const wait = err.retryAfter !== null ? ` Повторите через ${err.retryAfter} с.` : '';
        renderer.error(`Слишком много попыток входа (429).${wait}`);
        return null;
      }
      if (err instanceof UnauthorizedError || err instanceof BadRequestError) {
        // Неверный пароль: файлов входа не появляется.
        renderer.error(err.message);
        return null;
      }
      if (err instanceof ConnectionError) {
        renderer.error(err.message);
        return null;
      }
      throw err;
    }
  }

  /**
   * logout: останавливает локальную работу (процесс клиента) и удаляет credentials только
   * своего профиля. Серверного revoke этого JWT нет — logout не выдаёт себя за отзыв.
   */
  async logout(renderer: TerminalRenderer): Promise<number> {
    const cfg = this.store.loadConfig();
    if (!cfg) {
      renderer.print('Локального профиля нет.');
      return 0;
    }
    const removed = this.store.clearCredentials(cfg.serverUrl, cfg.username);
    // S3a подключит здесь остановку хаба (SessionHubClient.stop); в S1 хаба нет.
    if (removed) {
      renderer.print(`Локальные учётные данные профиля ${cfg.username} · ${cfg.serverUrl} удалены.`);
      renderer.print('Серверного отзыва этого JWT нет: токен остаётся действительным до срока.', 'muted');
    } else {
      renderer.print(`Профиля входа для ${cfg.username} · ${cfg.serverUrl} нет.`);
    }
    return 0;
  }
}
