// Рабочий записи для тестов гонки: отдельный процесс, свой ConfigStore на тот же путь.
// Так проверяется и то, что блокировка/версия привязаны к пути профиля, а не к экземпляру
// стора: процесс не знает о сторе родителя, но спорится с ним за тот же lock-каталог.

import fs from 'node:fs';
import path from 'node:path';
import { ConfigStore, type StoredCredentials } from '../../src/config.ts';
import { profilePaths } from '../../src/paths.ts';

const profile = process.env.AIH_PROFILE;
const token = process.env.AIH_TOKEN;
if (!profile || !token) {
  process.stderr.write('нужны AIH_PROFILE и AIH_TOKEN\n');
  process.exit(2);
}
const delay = Number(process.env.AIH_DELAY ?? '0');
if (!Number.isFinite(delay) || delay < 0) {
  process.stderr.write('AIH_DELAY должен быть числом\n');
  process.exit(2);
}

const store = new ConfigStore(profilePaths({ XDG_CONFIG_HOME: profile }, 'linux', profile));
const expiresAt = process.env.AIH_EXPIRES ?? '2030-01-01T00:00:00.000Z';
const creds: StoredCredentials = { token, expiresAt, serverUrl: 'http://srv.test', username: 'andrey' };

if (delay > 0) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delay);
}

try {
  store.saveConfig({ serverUrl: 'http://srv.test', username: 'andrey' });
  store.saveCredentials(creds);
} catch (err) {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
}

// Для теста «чтение во время записи»: оставить след сразу после rename, чтобы родитель
// знал — запись уже случилась.
fs.writeFileSync(path.join(profile, 'written.marker'), token);
