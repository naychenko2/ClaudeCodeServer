import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { ConfigError, ConfigStore, UI_MODES, UI_PREFS_VERSION, type StoredCredentials } from '../src/config.ts';
import { ConfigPathError, profilePaths } from '../src/paths.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SAVE_WORKER = path.join(HERE, 'helpers', 'save-worker.ts');
const REMOVE_WORKER = path.join(HERE, 'helpers', 'remove-worker.ts');

function tempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

// Профиль в временном каталоге через XDG: тот же путь-механизм, что в реальном запуске.
function storeIn(dir: string): ConfigStore {
  return new ConfigStore(profilePaths({ XDG_CONFIG_HOME: dir }, 'linux', dir));
}

// Настоящий конструктор ConfigStore: пути из environment процесса, как в реальном запуске.
// Обе переменные ведут во временный каталог: XDG на POSIX, LOCALAPPDATA на Windows.
function realStoreIn(dir: string): ConfigStore {
  return new ConfigStore(profilePaths({ ...process.env, XDG_CONFIG_HOME: dir, LOCALAPPDATA: dir }));
}

function credsOf(token: string, expiresAt = '2030-01-01T00:00:00.000Z'): StoredCredentials {
  return { token, expiresAt, serverUrl: 'http://srv.test', username: 'andrey' };
}

function modeOf(target: string): number {
  return fs.statSync(target).mode & 0o777;
}

// Асинхронный запуск рабочего процесса: spawn, не spawnSync — spawnSync блокирует
// родителя до выхода ребёнка, и межпроцессной гонки не выходит вовсе. Тот же приём,
// что в auth.test.ts:286-301: ребёнок живёт, пока родитель ждёт его событий.
function runWorker(worker: string, env: Record<string, string>): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [worker], { env: {
      ...process.env,
      ...(env.XDG_CONFIG_HOME ? { LOCALAPPDATA: env.XDG_CONFIG_HOME } : {}),
      ...env,
    } });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => { stdout += chunk; });
    child.stderr.on('data', (chunk: string) => { stderr += chunk; });
    const timer = setTimeout(() => { child.kill('SIGKILL'); }, 20_000);
    child.on('close', (code) => { clearTimeout(timer); resolve({ status: code, stdout, stderr }); });
  });
}

// Чтение без исключения: 'busy' — профиль занят чужой операцией (ConfigError по
// дедлайну блокировки), это штатный исход живой гонки, а не сбой читателя.
function tryLoad(s: ConfigStore): StoredCredentials | null | 'busy' {
  try {
    return s.loadCredentials();
  } catch (err) {
    if (err instanceof ConfigError) return 'busy';
    throw err;
  }
}

// Ждать, пока чужой процесс занял lock-каталог профиля: сам факт его существования.
async function waitLockHeld(lockDir: string, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(lockDir)) return true;
    await new Promise((r) => setTimeout(r, 10));
  }
  return false;
}

test('Config: каталог 0700 и credentials 0600 после создания и после перезаписи', {
  skip: process.platform === 'win32' ? 'На Windows права задаёт ACL профиля, а не POSIX mode bits' : false,
}, () => {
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

test('Config: при занятом чужим процессом lock запись не оставляет временных файлов', async () => {
  // Поведение, а не сторож по строке исходника: пока чужой процесс держит lock,
  // попытка записи доходит до управляемого ConfigError по дедлайну — и не оставляет
  // после себя *.tmp.
  const dir = tempDir('aih-cfg-busy-');
  const store = realStoreIn(dir);
  store.saveCredentials(credsOf('old-token'));

  // Ребёнок держит lock дольше дедлайна блокировки родителя (6 с > LOCK_TIMEOUT_MS):
  // его задержка — внутри removeCredentialsIfToken, т.е. внутри владения lock.
  const child = runWorker(REMOVE_WORKER, { XDG_CONFIG_HOME: dir, AIH_DELAY: '6000' });
  assert.ok(await waitLockHeld(`${store.credentialsFile}.lock`, 20_000), 'чужой процесс не занял lock-каталог');

  assert.throws(() => store.saveCredentials(credsOf('local-token')), ConfigError);
  const leftovers = fs.readdirSync(path.join(dir, 'aih')).filter((name) => name.endsWith('.tmp'));
  assert.deepEqual(leftovers, [], 'неудачная запись оставила временный файл');

  const result = await child;
  assert.equal(result.status, 0, result.stderr);
});

test('Config: висящий lock мёртвого процесса снимается, запись проходит сразу', () => {
  // lock старше STALE_LOCK_MS (config.ts:21,116-118) оставил умерший процесс — его
  // снимаем, а не ждём до дедлайна блокировки (5 с).
  const dir = tempDir('aih-cfg-stale-');
  const store = storeIn(dir);
  const lockDir = `${store.credentialsFile}.lock`;
  fs.mkdirSync(path.dirname(store.credentialsFile), { mode: 0o700 });
  fs.mkdirSync(lockDir, { mode: 0o700 });
  const stale = (Date.now() - 40_000) / 1000;
  fs.utimesSync(lockDir, stale, stale);

  // Сам факт успешной записи — доказательство: с неразобранным висящим lock запись
  // упёрлась бы в дедлайн блокировки (5 с) и дала ConfigError. Значит stale-снятие
  // сработало и не ждало дедлайна.
  store.saveCredentials(credsOf('token-1'));

  const after = store.loadCredentials();
  assert.ok(after !== null);
  assert.equal(after.token, 'token-1');
  const leftovers = fs.readdirSync(path.join(dir, 'aih')).filter((name) => name.endsWith('.tmp') || name.endsWith('.lock'));
  assert.deepEqual(leftovers, []);
});

test('Config: межпроцессная гонка — поздний 401 по старому токену не сносит свежий профиль', async () => {
  // Реальный межпроцессный порядок: ребёнок внутри removeCredentialsIfToken держит
  // lock-каталог профиля и задерживается ровно между чтением и удалением; родитель
  // в это время пишет новый токен. Без withPathLock (снимаем блокировку в config.ts)
  // ребёнок прочитал бы old-token, родитель записал бы new-token, и ребёнок удалил
  // бы уже свежий профиль — тест краснеет (проверено мутацией).
  const dir = tempDir('aih-cfg-lock-');
  const store = realStoreIn(dir);
  store.saveConfig({ serverUrl: 'http://srv.test', username: 'andrey' });
  store.saveCredentials(credsOf('old-token'));

  const readMarker = path.join(path.dirname(store.credentialsFile), 'read.marker');
  const child = runWorker(REMOVE_WORKER, { XDG_CONFIG_HOME: dir, AIH_DELAY: '4000' });
  // Сигнал ребёнка: «прочитал old-token, ещё не удалил» — окно [чтение..удаление] открыто.
  assert.ok(await waitLockHeld(readMarker, 20_000), 'ребёнок не вошёл в окно между чтением и удалением');

  // Запись родителя попадает ровно в это окно. Её исход — только один из двух, и оба
  // означают живую блокировку: либо она ждала чужой lock и прошла после снятия, либо
  // не прошла за дедлайн (5 с). Без withPathLock ни того, ни другого нет: запись
  // прошла бы мгновенно (несколько мс), а ребёнок затем удалил бы уже свежий профиль.
  let waitedMs: number;
  let blockedByDeadline = false;
  const started = Date.now();
  try {
    store.saveCredentials(credsOf('new-token'));
    waitedMs = Date.now() - started;
    assert.ok(waitedMs >= 300, `запись родителя не ждала чужой lock (${waitedMs} мс)`);
  } catch (err) {
    assert.ok(err instanceof ConfigError, `запись родителя дала не ConfigError: ${err}`);
    waitedMs = Date.now() - started;
    assert.ok(waitedMs >= 5_000, `ConfigError раньше дедлайна блокировки (${waitedMs} мс)`);
    blockedByDeadline = true;
  }

  const result = await child;
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), 'removed', 'ребёнок не удалил свой old-token');

  // Инвариант: поздний 401 по старому токену оставил свежий профиль.
  const after = store.loadCredentials();
  if (blockedByDeadline) {
    // Родительское login не прошло из-за занятого профиля (диск был занят поздним 401
    // дольше дедлайна) — в этом исходе ребёнок удалил ровно свой old-token, и это тоже
    // соблюдение инварианта: чужой записи не стало.
    assert.ok(after === null, 'при дедлайне блокировки профиль не должен был остаться');
  } else {
    assert.ok(after !== null, 'свежий профиль был удалён поздним 401');
    assert.equal(after.token, 'new-token');
  }

  // После гонки lock снят, временных файлов и маркеров не остаётся: ребёнок снимает
  // свой read.marker в конце работы (remove-worker.ts) — чужой след не должен
  // доживать до следующего теста, ждущий маркер.
  const leftovers = fs.readdirSync(path.join(dir, 'aih')).filter((name) => name.endsWith('.tmp') || name.endsWith('.lock') || name.endsWith('.marker'));
  assert.deepEqual(leftovers, []);
});

test('Config: чтение во время живой записи видит старый или новый файл целиком', async () => {
  const dir = tempDir('aih-cfg-read-');
  const store = realStoreIn(dir);
  store.saveConfig({ serverUrl: 'http://srv.test', username: 'andrey' });
  store.saveCredentials(credsOf('first-token'));

  const marker = path.join(path.dirname(store.credentialsFile), 'written.marker');
  const child = runWorker(SAVE_WORKER, { XDG_CONFIG_HOME: dir, AIH_TOKEN: 'second-token', AIH_DELAY: '150' });

  // Читатель идёт всё время, пока ребёнок пишет: ни одного частичного/битого JSON.
  // Первое чтение — до lock ребёнка (виден старый файл); дальше чтения сериализуются
  // за withPathLock: либо целый старый/новый файл, либо «профиль занят» — и то и другое
  // допустимо, частичного JSON быть не может.
  const started = Date.now();
  let reads = 0;
  let sawFirst = false;
  let sawSecond = false;
  // Окно живой гонки ловим, пока новый файл не увиден: дальше ловить нечего.
  // Привязка к close ребёнка здесь не нужна: «виден новый файл» засвидетельствован
  // чтением после выхода ребёнка ниже, а не этим окном (см. конец теста).
  while (!sawSecond && Date.now() - started < 30_000) {
    for (let i = 0; i < 10; i++) {
      const value = tryLoad(store);
      if (value === 'busy') break; // профиль занят писателем — штатный исход блокировки
      if (value !== null) {
        if (value.token === 'first-token') sawFirst = true;
        if (value.token === 'second-token') sawSecond = true;
        assert.ok(['first-token', 'second-token'].includes(value.token));
        assert.equal(value.serverUrl, 'http://srv.test');
        assert.equal(value.username, 'andrey');
        assert.equal(typeof value.expiresAt, 'string');
      }
      reads++;
    }
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.ok(reads > 10, `читатель не сделал несколько целых чтений (${reads})`);

  // Запись действительно случилась в ребёнке: маркер written.marker — его сигнал
  // сразу после rename (save-worker.ts), и он же подтверждает итог на диске.
  const result = await child;
  assert.equal(result.status, 0, result.stderr);
  assert.ok(fs.existsSync(marker), 'писатель не оставил сигнал записи');
  assert.equal(fs.readFileSync(marker, 'utf8'), 'second-token');
  // «Виден новый файл» — это чтение после выхода ребёнка, а не окно цикла: ребёнок
  // снимает lock до своего маркера и выхода, и если close попал в паузу читателя
  // между итерациями, цикл мог его не успеть — на правильном коде.
  const after = store.loadCredentials();
  assert.ok(after !== null);
  assert.equal(after.token, 'second-token');

  // Окно живой гонки зафиксировано: в цикле виден старый файл, а новый — целый,
  // засвидетельствованный чтением после записи выше.
  assert.ok(sawFirst, 'читатель не видел старый файл до конца записи');

  // Маркер — сигнал живой записи; после подтверждения он лишнее: его чужой след
  // увидел бы следующий тест, ждущий маркер.
  fs.rmSync(marker, { force: true });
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

test('Config: UI-prefs — round-trip с версией формата; отсутствующий файл — null', () => {
  const dir = tempDir('aih-uiprefs-');
  const store = storeIn(dir);
  assert.equal(store.loadUiPrefs(), null, 'файла нет — пустой профиль, не ошибка');

  const prefs = { version: UI_PREFS_VERSION };
  store.saveUiPrefs(prefs);
  const loaded = store.loadUiPrefs();
  assert.ok(loaded !== null);
  assert.deepEqual(loaded, prefs);
  // Права 0600 держит общий writeAtomic — они уже проверены на credentials выше.
});

test('Config: старый UI-prefs с recent+mode читается; при записи mode сохраняется, recent исчезает', () => {
  // «Недавние» убраны из возможности (CLI-W2-3), не из файла-чтения: профиль,
  // написанный прежним писателем, читается как есть — содержимое recent не проверяется
  // и не читается, mode читается как раньше. Полный цикл read→write: настройка
  // человека доезжает до нового файла, recent больше не пишется, version тот же.
  const dir = tempDir('aih-uiprefs-legacy-');
  const store = storeIn(dir);
  fs.mkdirSync(path.dirname(store.uiPrefsFile), { recursive: true, mode: 0o700 });

  const legacy = {
    version: UI_PREFS_VERSION,
    recent: [
      { serverUrl: 'http://srv.test', userId: 'u-1', chatId: 'c-1', projectId: null, openedAt: '2026-11-30T10:00:00.000Z' },
      { serverUrl: 'http://srv.test', userId: 'u-1', chatId: 'c-2', projectId: 'p-1', openedAt: '2026-11-29T10:00:00.000Z' },
    ],
    mode: 'tui',
  };
  fs.writeFileSync(store.uiPrefsFile, JSON.stringify(legacy, null, 2) + '\n');
  const loaded = store.loadUiPrefs();
  assert.ok(loaded !== null, 'старый файл с recent не читается');
  assert.equal(loaded.version, UI_PREFS_VERSION);
  assert.equal(loaded.mode, 'tui', 'настройка режима не прочиталась из старого файла');
  assert.equal('recent' in loaded, false, 'recent прочитался в StoredUiPrefs');

  // Неполная и мусорная запись recent больше не отказ: поле не проверяется вовсе.
  fs.writeFileSync(store.uiPrefsFile, JSON.stringify({ version: UI_PREFS_VERSION, recent: [{ chatId: 'c-1' }] }));
  assert.ok(store.loadUiPrefs() !== null, 'неполная запись recent стала отказом');

  // Запись писателя по прочитанному режиму: mode на диске остаётся, recent — нет.
  store.saveUiPrefs({ version: UI_PREFS_VERSION, mode: 'tui' });
  const onDisk = JSON.parse(fs.readFileSync(store.uiPrefsFile, 'utf8')) as Record<string, unknown>;
  assert.equal(onDisk.version, UI_PREFS_VERSION, 'номер формата повышен при правке без изменения формата');
  assert.equal(onDisk.mode, 'tui', 'режим потерян при перезаписи');
  assert.equal('recent' in onDisk, false, 'писатель снова записал recent');
});

test('Config: UI-prefs с незнакомой версией — управляемая ошибка', () => {
  const dir = tempDir('aih-uiprefs-bad-');
  const store = storeIn(dir);
  fs.mkdirSync(path.dirname(store.uiPrefsFile), { recursive: true, mode: 0o700 });

  // Незнакомая версия — не «пустой профиль»: чужой формат не читается как свой.
  fs.writeFileSync(store.uiPrefsFile, JSON.stringify({ version: UI_PREFS_VERSION + 1 }));
  assert.throws(() => store.loadUiPrefs(), ConfigError);
});

test('Config: UI-prefs — ui.mode читается только из списка значений; опечатка в профиле — управляемая ошибка', () => {
  const dir = tempDir('aih-uiprefs-mode-');
  const store = storeIn(dir);
  fs.mkdirSync(path.dirname(store.uiPrefsFile), { recursive: true, mode: 0o700 });

  // Каждое значение из списка читается как своё.
  for (const mode of UI_MODES) {
    fs.writeFileSync(store.uiPrefsFile, JSON.stringify({ version: UI_PREFS_VERSION, mode }));
    const loaded = store.loadUiPrefs();
    assert.ok(loaded !== null);
    assert.equal(loaded.mode, mode);
  }

  // Запись писателем (не только ручная строка на диске): режим доезжает до чтения.
  store.saveUiPrefs({ version: UI_PREFS_VERSION, mode: 'auto' });
  const saved = store.loadUiPrefs();
  assert.ok(saved !== null);
  assert.equal(saved.mode, 'auto');

  // Опечатка в профиле — управляемый отказ, а не молчаливый режим: чужое значение
  // не читается как своё.
  fs.writeFileSync(store.uiPrefsFile, JSON.stringify({ version: UI_PREFS_VERSION, mode: 'TUI' }));
  assert.throws(() => store.loadUiPrefs(), ConfigError);

  // Нечитаемое значение того же поля — тот же отказ.
  fs.writeFileSync(store.uiPrefsFile, JSON.stringify({ version: UI_PREFS_VERSION, mode: 1 }));
  assert.throws(() => store.loadUiPrefs(), ConfigError);

  // Файл без поля читается как раньше: mode отсутствует — это «настройки нет», не ошибка.
  fs.writeFileSync(store.uiPrefsFile, JSON.stringify({ version: UI_PREFS_VERSION }));
  const bare = store.loadUiPrefs();
  assert.ok(bare !== null);
  assert.equal(bare.mode, undefined);
});


test('Config: запись UI-prefs при занятом чужим lock — ConfigError по дедлайну, без временных файлов', () => {
  // Тот же механизм блокировки пути, что у credentials: без withPathLock в saveUiPrefs
  // (мутация «снять lock») запись прошла бы мгновенно поверх чужого lock — тест красный.
  const dir = tempDir('aih-uiprefs-lock-');
  const store = storeIn(dir);
  fs.mkdirSync(path.dirname(store.uiPrefsFile), { recursive: true, mode: 0o700 });
  const lockDir = `${store.uiPrefsFile}.lock`;
  fs.mkdirSync(lockDir, { mode: 0o700 });

  assert.throws(() => store.saveUiPrefs({ version: UI_PREFS_VERSION }), ConfigError);

  const leftovers = fs.readdirSync(path.join(dir, 'aih')).filter((name) => name.endsWith('.tmp'));
  assert.deepEqual(leftovers, [], 'неудачная запись не оставила временный файл');
  fs.rmSync(lockDir, { recursive: true, force: true });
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
