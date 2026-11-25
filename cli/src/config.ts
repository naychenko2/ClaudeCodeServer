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
