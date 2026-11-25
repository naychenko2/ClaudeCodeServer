import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { ConfigError, ConfigStore, type StoredCredentials } from '../src/config.ts';
import { ConfigPathError, profilePaths } from '../src/paths.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WORKER = path.join(HERE, 'helpers', 'save-worker.ts');

function tempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

// Профиль в временном каталоге через XDG: тот же путь-механизм, что в реальном запуске.
function storeIn(dir: string): ConfigStore {
  return new ConfigStore(profilePaths({ XDG_CONFIG_HOME: dir }, 'linux', dir));
}

function credsOf(token: string, expiresAt = '2030-01-01T00:00:00.000Z'): StoredCredentials {
  return { token, expiresAt, serverUrl: 'http://srv.test', username: 'andrey' };
}

function modeOf(target: string): number {
  return fs.statSync(target).mode & 0o777;
}

test('Config: каталог 0700 и credentials 0600 после создания и после перезаписи', () => {
  const dir = tempDir('aih-cfg-mode-');
  const store = storeIn(dir);
  const profileDir = path.join(dir, 'aih');

  store.saveConfig({ serverUrl: 'http://srv.test', username: 'andrey' });
  store.saveCredentials(credsOf('token-1'));
  assert.equal(modeOf(profileDir), 0o700);
  assert.equal(modeOf(store.credentialsFile), 0o600);

  // Перезапись существующего файла не должна ронять права (umask/существование каталога).
  fs.chmodSync(store.credentialsFile, 0o644);
  fs.chmodSync(profileDir, 0o755);
  store.saveCredentials(credsOf('token-2'));
  assert.equal(modeOf(profileDir), 0o700);
  assert.equal(modeOf(store.credentialsFile), 0o600);
});

test('Config: путь профиля на Linux — XDG_CONFIG_HOME, без него — ~/.config', () => {
  const withXdg = profilePaths({ XDG_CONFIG_HOME: '/tmp/xdg' }, 'linux', '/home/an');
  assert.equal(withXdg.dir, path.join('/tmp/xdg', 'aih'));
  assert.equal(withXdg.credentialsPath, path.join('/tmp/xdg', 'aih', 'credentials.json'));

  const plain = profilePaths({}, 'linux', '/home/an');
  assert.equal(plain.dir, path.join('/home/an', '.config', 'aih'));

  // Относительный XDG не用作 пути: фолбэк на ~/.config.
  const relative = profilePaths({ XDG_CONFIG_HOME: 'rel/path' }, 'linux', '/home/an');
  assert.equal(relative.dir, path.join('/home/an', '.config', 'aih'));
});

test('Config: путь профиля на Windows — LOCALAPPDATA; без него — управляемая ошибка', () => {
  // Сравнение — через path.join той же платформы: на Linux join склеит через '/',
  // на Windows — через '\'; ветка win32 от этого не меняется.
  const base = 'C:\\Users\\me\\AppData\\Local';
  const win = profilePaths({ LOCALAPPDATA: base }, 'win32', '/home/an');
  assert.equal(win.dir, path.join(base, 'aih'));
  assert.equal(win.configPath, path.join(base, 'aih', 'config.json'));
  assert.ok(win.dir.startsWith(base));

  assert.throws(() => profilePaths({}, 'win32', '/home/an'), ConfigPathError);
});

test('Config: временный файл уникален на каждую запись, а не общий на файл', () => {
  // Поведение видно только вне блокировки (две записи одного пути), поэтому сторож —
  // по строке построения temp-имени: мутация «общий temp» (const tmp = target + '.tmp') краснит его.
  const source = fs.readFileSync(path.join(HERE, '..', 'src', 'config.ts'), 'utf8');
  const tmpLine = source.split('\n').find((line) => line.trim().startsWith('const tmp ='));
  assert.ok(tmpLine, 'нет строки построения temp-имени');
  assert.match(tmpLine, /randomBytes/);
});

test('Config: две одновременные записи одного профиля дают целый JSON и один итоговый токен', () => {
  const dir = tempDir('aih-cfg-race-');
  const store = storeIn(dir);
  const env = { ...process.env, AIH_PROFILE: dir, AIH_TOKEN: 'late-token', AIH_DELAY: '120' };
  const other = spawnSync(process.execPath, [WORKER], { env, encoding: 'utf8' });
  assert.equal(other.status, 0, other.stderr);

  // Параллельная запись из этого процесса — в тот же профиль, пока ребёнок в задержке.
  store.saveConfig({ serverUrl: 'http://srv.test', username: 'andrey' });
  store.saveCredentials(credsOf('local-token'));

  const raw = fs.readFileSync(store.credentialsFile, 'utf8');
  const parsed = JSON.parse(raw) as StoredCredentials;
  assert.ok(['local-token', 'late-token'].includes(parsed.token));
  assert.equal(parsed.serverUrl, 'http://srv.test');
  assert.equal(parsed.username, 'andrey');
  assert.equal(modeOf(store.credentialsFile), 0o600);

  // Частичных и временных файлов после гонки не остаётся.
  const leftovers = fs.readdirSync(path.join(dir, 'aih')).filter((name) => name.endsWith('.tmp') || name.endsWith('.lock'));
  assert.deepEqual(leftovers, []);
});

test('Config: чтение во время записи видит старый или новый файл целиком', () => {
  const dir = tempDir('aih-cfg-read-');
  const store = storeIn(dir);
  store.saveConfig({ serverUrl: 'http://srv.test', username: 'andrey' });
  store.saveCredentials(credsOf('first-token'));

  const env = { ...process.env, AIH_PROFILE: dir, AIH_TOKEN: 'second-token', AIH_DELAY: '150' };
  const writer = spawnSync(process.execPath, [WORKER], { env, encoding: 'utf8' });
  assert.equal(writer.status, 0, writer.stderr);

  // Читатель идёт всё время, пока ребёнок пишет: ни одного частичного/битого JSON.
  const started = Date.now();
  let reads = 0;
  while (Date.now() - started < 400) {
    const value = store.loadCredentials();
    if (value !== null) {
      assert.ok(['first-token', 'second-token'].includes(value.token));
      assert.equal(value.serverUrl, 'http://srv.test');
      assert.equal(value.username, 'andrey');
      assert.equal(typeof value.expiresAt, 'string');
    }
    reads++;
  }
  assert.ok(reads > 10, 'читатель не успел сделать несколько чтений во время записи');
  const after = store.loadCredentials();
  assert.ok(after !== null && ['first-token', 'second-token'].includes(after.token));
});

test('Config: поздний 401 по старому токену не удаляет более свежий профиль', () => {
  const dir = tempDir('aih-cfg-401-');
  const store = storeIn(dir);
  store.saveConfig({ serverUrl: 'http://srv.test', username: 'andrey' });
  store.saveCredentials(credsOf('old-token'));
  store.saveCredentials(credsOf('new-token')); // более свежий вход перекрал старый

  assert.equal(store.removeCredentialsIfToken('http://srv.test', 'andrey', 'old-token'), false);
  const still = store.loadCredentials();
  assert.ok(still !== null);
  assert.equal(still.token, 'new-token');

  assert.equal(store.removeCredentialsIfToken('http://srv.test', 'andrey', 'new-token'), true);
  assert.equal(store.loadCredentials(), null);
});

test('Config: токен отдаётся только своей паре serverUrl + username', () => {
  const dir = tempDir('aih-cfg-pair-');
  const store = storeIn(dir);
  store.saveCredentials(credsOf('token-1'));

  assert.equal(store.getCredentialsFor('http://other.test', 'andrey'), null);
  assert.equal(store.getCredentialsFor('http://srv.test', 'someone-else'), null);
  assert.ok(store.getCredentialsFor('http://srv.test', 'andrey'));

  // logout чужого профиля не трогает: удаляется только соответствующий credentials.
  assert.equal(store.clearCredentials('http://other.test', 'andrey'), false);
  assert.ok(store.loadCredentials());
  assert.equal(store.clearCredentials('http://srv.test', 'andrey'), true);
  assert.equal(store.loadCredentials(), null);
});

test('Config: отказ чтения и записи — управляемый ConfigError, без unhandled rejection', () => {
  const dir = tempDir('aih-cfg-fail-');
  const store = storeIn(dir);
  const profileDir = path.join(dir, 'aih');
  fs.mkdirSync(profileDir, { mode: 0o700 });

  // Повреждённый JSON — управляемая ошибка, а не SyntaxError наружу.
  fs.writeFileSync(path.join(profileDir, 'config.json'), '{ "serverUrl": ');
  assert.throws(() => store.loadConfig(), ConfigError);

  // Невозможная запись (цель — каталог) — тоже управляемая ошибка.
  fs.mkdirSync(path.join(profileDir, 'credentials.json'));
  assert.throws(() => store.saveCredentials(credsOf('token-1')), ConfigError);
});
