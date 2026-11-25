// Рабочий записи для тестов гонки: отдельный процесс, свой ConfigStore на тот же путь.
// Так проверяется и то, что блокировка/версия привязаны к пути профиля, а не к экземпляру
// стора: процесс не знает о сторе родителя, но спорится с ним за тот же lock-каталог.

import fs from 'node:fs';
import path from 'node:path';
import { ConfigStore, type StoredCredentials } from '../../src/config.ts';

const token = process.env.AIH_TOKEN;
if (!token) {
  process.stderr.write('нужен AIH_TOKEN\n');
  process.exit(2);
}
const delay = Number(process.env.AIH_DELAY ?? '0');
if (!Number.isFinite(delay) || delay < 0) {
  process.stderr.write('AIH_DELAY должен быть числом\n');
  process.exit(2);
}

// Настоящий конструктор: пути из environment процесса (XDG_CONFIG_HOME задаёт тест).
const store = new ConfigStore();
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
fs.writeFileSync(path.join(path.dirname(store.credentialsFile), 'written.marker'), token);
