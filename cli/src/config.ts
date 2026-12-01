// ConfigStore — единственный читатель и писатель файлов профиля (§6 разреза).
//
// Запись атомарная: уникальный temp-файл + fsync + rename, поэтому читатель никогда не
// видит частичный JSON. Блокировка и «версия записи» привязаны к пути профиля
// (lock-каталог рядом с файлом, fsync самого каталога), а не к экземпляру стора:
// два процесса одного профиля сериализуются, даже не зная друг о друге.
// Права (каталог 0700, credentials 0600) выставляются и при перезаписи существующего файла.
// Отказ чтения/записи — управляемый ConfigError, без unhandled rejection.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { profilePaths, type ProfilePaths } from './paths.ts';

const DIR_MODE = 0o700;
// 0o600 = S_IRUSR|IWUSR. fs.chmodSync на Windows mode игнорирует (всегда 0o666/0o444):
// там права файла наследуют ACL каталога LocalAppData текущего пользователя.
const FILE_MODE = 0o600;
const LOCK_TIMEOUT_MS = 5_000;
// lock старше этого срока оставил умерший процесс — снимаем его, а не ждём до дедлайна.
const STALE_LOCK_MS = 30_000;
const LOCK_SLEEP_MS = 20;

export class ConfigError extends Error {}

export type StoredConfig = { serverUrl: string; username: string };
export type StoredCredentials = { token: string; expiresAt: string; serverUrl: string; username: string };

/**
 * Запись «Недавних» (CLI-TUI-3 §5): ровно {serverUrl,userId,chatId,projectId,openedAt}.
 * Привязка к профилю в самих записях: файл один на каталог профиля, а «Недавние» —
 * по человеку и серверу, чьим открытием они появились. openedAt — момент успешного
 * открытия, не активность чата: порядок «Недавних» строит он.
 */
export type RecentOpenRecord = {
  serverUrl: string;
  userId: string;
  chatId: string;
  /** null — чат вне проекта («личное пространство»). */
  projectId: string | null;
  openedAt: string;
};

/** Формат файла UI-prefs профиля; ломающее изменение формата — следующий номер. */
export const UI_PREFS_VERSION = 1;

/**
 * Настройка режима интерфейса в UI-prefs (CLI-TUI-10, разрез §4): опциональное поле —
 * старый файл без него читается как раньше (default решает mode.ts, не отсутствие поля),
 * поэтому номер формата не меняется. Незначение — управляемый ConfigError, не «не заметили».
 */
export const UI_MODES = ['tui', 'repl', 'auto'] as const;
export type UiModeSetting = (typeof UI_MODES)[number];

export type StoredUiPrefs = { version: number; recent: RecentOpenRecord[]; mode?: UiModeSetting };

// Синхронное ожидание без busy-wait (главный поток): Atomics.wait по общему SLAB.
const SLEEP_SLAB = new Int32Array(new SharedArrayBuffer(4));

function codeOf(err: unknown): string | undefined {
  return (err as NodeJS.ErrnoException | undefined)?.code;
}

function fail(action: string, target: string, cause: unknown): never {
  const detail = cause instanceof Error ? cause.message : String(cause);
  throw new ConfigError(`${action} ${target}: ${detail}`);
}

function readJsonOrNull(target: string): unknown {
  let raw: string;
  try {
    raw = fs.readFileSync(target, 'utf8');
  } catch (err) {
    if (codeOf(err) === 'ENOENT') return null;
    fail('чтение', target, err);
  }
  try {
    return JSON.parse(raw);
  } catch {
    throw new ConfigError(`чтение ${target}: повреждённый JSON`);
  }
}

function fsyncDir(dir: string): void {
  // «Версия» записи остаётся на самом каталоге профиля — она переживает процесс и стор.
  // На Windows каталог как файл на чтение не открывается; там порядок держит NTFS rename.
  if (process.platform === 'win32') return;
  let fd: number | undefined;
  try {
    fd = fs.openSync(dir, 'r');
    fs.fsyncSync(fd);
  } catch {
    // fsync каталога не обязателен для корректности самого JSON — только для переживаемости
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* уже закрыт */ }
    }
  }
}

function writeAtomic(target: string, data: string): void {
  const dir = path.dirname(target);
  // temp уникален на каждую запись: две записи одного профиля не пишут в один и тот же
  // временный файл и не затирают друг друга до rename.
  const tmp = `${target}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  try {
    fs.mkdirSync(dir, { recursive: true, mode: DIR_MODE });
    fs.chmodSync(dir, DIR_MODE); // права каталога выставляем и когда он уже существовал
    const fd = fs.openSync(tmp, 'wx', FILE_MODE);
    try {
      fs.writeFileSync(fd, data);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, target); // атомарная замена: читатель видит старый или новый файл целиком
    // Права приходят с open('wx', mode) нового temp и переходят с ним при rename;
    // этот вызов — страховка: цель остаётся 0600 независимо от того, чей inode пришёл.
    fs.chmodSync(target, FILE_MODE);
    fsyncDir(dir);
  } catch (err) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* temp не создан или уже снят */ }
    fail('запись', target, err);
  }
}

// Блокировка привязана к пути файла, не к экземпляру стора: любой процесс, знающий путь,
// спорится за тот же lock-каталог `${target}.lock`.
function withPathLock<T>(target: string, fn: () => T): T {
  const dir = path.dirname(target);
  const lockDir = `${target}.lock`;
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  for (;;) {
    try {
      fs.mkdirSync(dir, { recursive: true, mode: DIR_MODE });
      // lock — обычный mkdir без recursive: EEXIST и есть занятая блокировка.
      fs.mkdirSync(lockDir, { mode: DIR_MODE });
      break;
    } catch (err) {
      const code = codeOf(err);
      if (code !== 'EEXIST') fail('блокировка', lockDir, err);
      try {
        const st = fs.statSync(lockDir);
        if (Date.now() - st.mtimeMs > STALE_LOCK_MS) {
          fs.rmSync(lockDir, { recursive: true, force: true });
          continue; // свежий чужой lock ждём до дедлайна, висящий мёртвый — снимаем
        }
      } catch { /* его только что сняли — пробуем занять снова */ }
      if (Date.now() >= deadline) {
        fail('блокировка', lockDir, new Error(`профиль занят другой операцией (${LOCK_TIMEOUT_MS} мс)`));
      }
      Atomics.wait(SLEEP_SLAB, 0, 0, LOCK_SLEEP_MS);
    }
  }
  try {
    return fn();
  } finally {
    try { fs.rmSync(lockDir, { recursive: true, force: true }); } catch { /* уже снят */ }
  }
}

function asString(v: unknown): string | null {
  return typeof v === 'string' && v.length > 0 ? v : null;
}

function readStoredConfig(target: string): StoredConfig | null {
  const raw = readJsonOrNull(target);
  if (raw === null) return null;
  const o = raw as Record<string, unknown>;
  const serverUrl = asString(o.serverUrl);
  const username = asString(o.username);
  if (!serverUrl || !username) throw new ConfigError(`чтение ${target}: нет serverUrl/username`);
  return { serverUrl, username };
}

function recentRecordOf(raw: unknown): RecentOpenRecord | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  const serverUrl = asString(o.serverUrl);
  const userId = asString(o.userId);
  const chatId = asString(o.chatId);
  const openedAt = asString(o.openedAt);
  if (!serverUrl || !userId || !chatId || !openedAt) return null;
  // projectId: null — личное пространство; строка — проект. Всё остальное — не запись.
  const projectId = o.projectId === null ? null : asString(o.projectId);
  if (projectId === null && o.projectId !== null) return null;
  return { serverUrl, userId, chatId, projectId, openedAt };
}

function readStoredUiPrefs(target: string): StoredUiPrefs | null {
  const raw = readJsonOrNull(target);
  if (raw === null) return null;
  const o = raw as Record<string, unknown>;
  // Версия формата обязательна: без неё файл не опознан, а «почитали как умеют»
  // вернуло бы чужой формат за свой. Ломающее изменение формата — следующий номер.
  if (o.version !== UI_PREFS_VERSION) {
    throw new ConfigError(`чтение ${target}: незнакомая версия формата UI-prefs`);
  }
  if (!Array.isArray(o.recent)) {
    throw new ConfigError(`чтение ${target}: нет списка recent`);
  }
  const recent: RecentOpenRecord[] = [];
  for (const item of o.recent) {
    const record = recentRecordOf(item);
    if (record === null) throw new ConfigError(`чтение ${target}: неполная запись recent`);
    recent.push(record);
  }
  const prefs: StoredUiPrefs = { version: UI_PREFS_VERSION, recent };
  // mode опционален: отсутствие — «настройки нет» (default REPL), не ошибка. Но если
  // поле есть — оно из списка: опечатка в профиле видна как управляемый отказ, а не
  // как молчаливый режим.
  if (o.mode !== undefined) {
    if (typeof o.mode !== 'string' || !(UI_MODES as readonly string[]).includes(o.mode)) {
      throw new ConfigError(`чтение ${target}: незнакомое значение ui.mode`);
    }
    prefs.mode = o.mode as UiModeSetting;
  }
  return prefs;
}

function readStoredCredentials(target: string): StoredCredentials | null {
  const raw = readJsonOrNull(target);
  if (raw === null) return null;
  const o = raw as Record<string, unknown>;
  const token = asString(o.token);
  const expiresAt = asString(o.expiresAt);
  const serverUrl = asString(o.serverUrl);
  const username = asString(o.username);
  if (!token || !expiresAt || !serverUrl || !username) {
    throw new ConfigError(`чтение ${target}: неполный профиль входа`);
  }
  return { token, expiresAt, serverUrl, username };
}

export class ConfigStore {
  private readonly paths: ProfilePaths;

  constructor(paths: ProfilePaths = profilePaths()) {
    this.paths = paths;
  }

  get credentialsFile(): string {
    return this.paths.credentialsPath;
  }

  loadConfig(): StoredConfig | null {
    return withPathLock(this.paths.configPath, () => readStoredConfig(this.paths.configPath));
  }

  saveConfig(cfg: StoredConfig): void {
    withPathLock(this.paths.configPath, () => {
      writeAtomic(this.paths.configPath, JSON.stringify(cfg, null, 2) + '\n');
    });
  }

  loadCredentials(): StoredCredentials | null {
    return withPathLock(this.paths.credentialsPath, () => readStoredCredentials(this.paths.credentialsPath));
  }

  saveCredentials(creds: StoredCredentials): void {
    withPathLock(this.paths.credentialsPath, () => {
      writeAtomic(this.paths.credentialsPath, JSON.stringify(creds, null, 2) + '\n');
    });
  }

  /** Токен отдаётся только по совпадающей паре serverUrl + username (§6): чужой профиль — null. */
  getCredentialsFor(serverUrl: string, username: string): StoredCredentials | null {
    const creds = this.loadCredentials();
    if (!creds) return null;
    return creds.serverUrl === serverUrl && creds.username === username ? creds : null;
  }

  /**
   * Удалить credentials только если на диске всё ещё тот же token.
   * Поздний 401 по старому токену не должен удалить более свежий профиль входа.
   */
  removeCredentialsIfToken(serverUrl: string, username: string, token: string): boolean {
    return withPathLock(this.paths.credentialsPath, () => {
      const creds = readStoredCredentials(this.paths.credentialsPath);
      if (!creds) return false;
      if (creds.serverUrl !== serverUrl || creds.username !== username || creds.token !== token) {
        return false; // на диске уже другой профиль или другой token — не трогаем
      }
      fs.rmSync(this.paths.credentialsPath, { force: true });
      return true;
    });
  }

  get uiPrefsFile(): string {
    return this.paths.uiPrefsPath;
  }

  /**
   * UI-prefs профиля: null — файла нет (первый запуск). Незнакомая версия формата и
   * неполная запись — управляемый ConfigError, не молчаливый «пустой профиль»:
   * чужой формат не должен читаться как свой.
   */
  loadUiPrefs(): StoredUiPrefs | null {
    return withPathLock(this.paths.uiPrefsPath, () => readStoredUiPrefs(this.paths.uiPrefsPath));
  }

  /** Атомарная замена файла целиком под той же блокировкой пути, что и у остальных файлов профиля. */
  saveUiPrefs(prefs: StoredUiPrefs): void {
    withPathLock(this.paths.uiPrefsPath, () => {
      writeAtomic(this.paths.uiPrefsPath, JSON.stringify(prefs, null, 2) + '\n');
    });
  }

  /**
   * Read-merge-write под одним сдержанием lock: transform получает состояние файла
   * ровно под блокировкой пути (null — файла ещё нет) и возвращает замену целиком.
   * Раздельные lock на чтении и записи (loadUiPrefs + saveUiPrefs) дают межпроцессный
   * interleaving A.read → B.read → A.write → B.write: B, чей merge построен на
   * устаревшем чтении, затирает запись A. Здесь такого окна нет: чужой процесс либо
   * пишет до нашего чтения, либо ждёт нашего whole-владения. Форма — та же, что у
   * removeCredentialsIfToken/clearCredentials: read+write внутри одного withPathLock.
   */
  updateUiPrefs(transform: (current: StoredUiPrefs | null) => StoredUiPrefs): StoredUiPrefs {
    return withPathLock(this.paths.uiPrefsPath, () => {
      const updated = transform(readStoredUiPrefs(this.paths.uiPrefsPath));
      writeAtomic(this.paths.uiPrefsPath, JSON.stringify(updated, null, 2) + '\n');
      return updated;
    });
  }

  /** logout: удалить credentials своего профиля; чужой профиль не трогает. */
  clearCredentials(serverUrl: string, username: string): boolean {
    return withPathLock(this.paths.credentialsPath, () => {
      const creds = readStoredCredentials(this.paths.credentialsPath);
      if (!creds) return false;
      if (creds.serverUrl !== serverUrl || creds.username !== username) return false;
      fs.rmSync(this.paths.credentialsPath, { force: true });
      return true;
    });
  }
}
