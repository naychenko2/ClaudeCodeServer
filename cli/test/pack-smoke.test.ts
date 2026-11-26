// Allow-list состава tarball (c3): проверяется НАСТОЯЩИЙ скрипт — `node scripts/pack-smoke.mjs
// --mode pack`, а не копия регулярки в тесте. Под dist лежит дерево вывода tsc КАК ЕСТЬ:
// src раскладывается по подкаталогам (dist/api/client.js, dist/terminal/repl.js), поэтому
// вложенность законна. Скрытые сегменты пути tsc не порождает — они в пакет попадать не должны.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const CLI_ROOT = path.resolve(import.meta.dirname, '..');
const SCRIPT = path.join(CLI_ROOT, 'scripts', 'pack-smoke.mjs');

/** Гоняет настоящий pack-smoke на синтетическом выводе `npm pack --json`. */
function runPack(files: string[]): { status: number | null; stdout: string; stderr: string } {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'aih-pack-allow-'));
  try {
    const json = path.join(dir, 'pack.json');
    const info = [{ filename: 'ai-home-cli-0.1.0.tgz', files: files.map((p) => ({ path: p })) }];
    writeFileSync(json, JSON.stringify(info), 'utf8');
    const res = spawnSync(process.execPath, [SCRIPT, '--mode', 'pack', json], {
      encoding: 'utf8',
      cwd: CLI_ROOT,
    });
    return { status: res.status, stdout: res.stdout, stderr: res.stderr };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('allow-list tarball: корневой dist/*.js проходит, скрытый файл — нет', () => {
  const ok = runPack(['package.json', 'README.md', 'dist/index.js']);
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /smoke pack=ok files=3/);

  // Скрытый файл в корне dist — мусор, а не вывод сборки.
  const hidden = runPack(['package.json', 'README.md', 'dist/index.js', 'dist/.hidden.js']);
  assert.equal(hidden.status, 1);
  assert.match(hidden.stderr, /вне allow-list: dist\/\.hidden\.js/);

  // Скрытый файл на любой глубине тоже не проходит.
  const hiddenNested = runPack(['package.json', 'README.md', 'dist/index.js', 'dist/api/.hidden.js']);
  assert.equal(hiddenNested.status, 1);
  assert.match(hiddenNested.stderr, /вне allow-list: dist\/api\/\.hidden\.js/);
});

test('allow-list tarball: вложенный dist/**/*.js — штатный вывод tsc и остаётся в пакете', () => {
  // tsc с rootDir=src раскладывает модули по подкаталогам (dist/api/client.js и т.п.).
  // Запретить вложенность значит выкинуть из tarball почти все модули — пакет не заведётся.
  const nested = runPack([
    'package.json',
    'README.md',
    'dist/index.js',
    'dist/api/client.js',
    'dist/terminal/repl.js',
  ]);
  assert.equal(nested.status, 0, nested.stderr);
  assert.match(nested.stdout, /smoke pack=ok files=5/);
});

test('allow-list tarball: посторонний файл вне dist — провал', () => {
  const foreign = runPack(['package.json', 'README.md', 'dist/index.js', 'src/index.ts']);
  assert.equal(foreign.status, 1);
  assert.match(foreign.stderr, /вне allow-list: src\/index\.ts/);
});

// Windows-ветку запуска на Linux исполнить нечем, поэтому проверяется ФОРМА команды,
// которую получит cmd: `/d /s /c` снимает ПЕРВУЮ и ПОСЛЕДНЮЮ кавычки строки, и путь
// бина обязан идти двойной парой — внешнюю снимает cmd, внутренняя держит путь одним
// токеном. Одной пары хватает только при пути без пробела; с пробелом — разъезд.
type WindowsSpawnSpec = {
  command: string;
  args: string[];
  options: { windowsVerbatimArguments?: boolean };
};

test('Windows: путь бина с пробелом держится двойной парой кавычек и verbatim-флагом', async () => {
  // Спецификатор — не строковый литерал: tsc не требует декларации для .mjs, а Node
  // резолвит модуль в рантайме (скрипт при импорте не исполняется — сторож isEntryPoint).
  const moduleUrl = pathToFileURL(SCRIPT).href;
  const smoke = (await import(moduleUrl)) as {
    windowsBinSpawn: (command: string, args: string[]) => WindowsSpawnSpec;
  };

  const plain = smoke.windowsBinSpawn('C:\\tmp\\prefix\\aih.cmd', ['--help']);
  assert.equal(plain.command, process.env.ComSpec ?? 'cmd.exe');
  assert.deepEqual(plain.args, ['/d', '/s', '/c', '""C:\\tmp\\prefix\\aih.cmd" --help"']);
  assert.equal(plain.options.windowsVerbatimArguments, true);

  // Пробел в пути — штатный случай: temp-каталог пользователя Windows.
  const spaced = smoke.windowsBinSpawn('C:\\Users\\John Doe\\Temp\\prefix\\aih.cmd', ['--help']);
  assert.deepEqual(spaced.args, ['/d', '/s', '/c', '""C:\\Users\\John Doe\\Temp\\prefix\\aih.cmd" --help"']);

  // Аргумент с пробелом кавычится сам: после снятия внешней пары он иначе разъедется.
  const withArg = smoke.windowsBinSpawn('C:\\tmp\\aih.cmd', ['--project', 'my project']);
  assert.deepEqual(withArg.args, ['/d', '/s', '/c', '""C:\\tmp\\aih.cmd" --project "my project""']);
});

// npm на Windows запускается node-процессом (`node npm-cli.js …`), а не через ComSpec:
// cmd /s /c разбирает строку и ломает аргументы с метасимволами — `&`, `|`, `<`, `>`
// рвут команду, `%` раскрывается как переменная, `^` теряется внутри кавычек, которые
// Node добавляет к путям с пробелами. Значит в этой ветке аргументы обязаны дойти как есть.
type NpmSpawnSpec = { command: string; args: string[] };

/** Форма экспортов скрипта: импорт из теста, main при этом не запускается (сторож isEntryPoint). */
type SmokeApi = {
  npmSpawnSpec: (
    args: string[],
    env?: Record<string, string | undefined>,
    platform?: string,
    execPath?: string,
  ) => NpmSpawnSpec;
  resolveNpmCli: (env?: Record<string, string | undefined>, execPath?: string) => string | undefined;
};

test('Windows: npm идёт node-процессом с npm-cli.js — & и % в аргументах не меняются', async () => {
  const moduleUrl = pathToFileURL(SCRIPT).href;
  const smoke = (await import(moduleUrl)) as SmokeApi;

  const dir = mkdtempSync(path.join(os.tmpdir(), 'aih-npm-cli-'));
  try {
    // npm_execpath — так npm сам сообщает запущенному скрипту путь к своему CLI.
    const cli = path.join(dir, 'npm-cli.js');
    writeFileSync(cli, '// заглушка\n', 'utf8');
    assert.equal(smoke.resolveNpmCli({ npm_execpath: cli }), cli);

    const metaPath = 'C:\\Users\\Tom&Jerry\\100%\\prefix';
    const spec = smoke.npmSpawnSpec(['install', '-g', '--prefix', metaPath], { npm_execpath: cli }, 'win32');
    // ComSpec не участвует вовсе: команда — текущий node, а CLI npm идёт первым аргументом.
    assert.equal(spec.command, process.execPath);
    assert.deepEqual(spec.args, [cli, 'install', '-g', '--prefix', metaPath]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Windows: без npm_execpath путь к npm-cli.js берётся из установки node', async () => {
  const moduleUrl = pathToFileURL(SCRIPT).href;
  const smoke = (await import(moduleUrl)) as SmokeApi;

  const dir = mkdtempSync(path.join(os.tmpdir(), 'aih-node-'));
  try {
    // Штатное место установки npm рядом с node (Windows): <node>/node_modules/npm/bin.
    const nodeDir = path.join(dir, 'node');
    const cli = path.join(nodeDir, 'node_modules', 'npm', 'bin', 'npm-cli.js');
    mkdirSync(path.dirname(cli), { recursive: true });
    writeFileSync(cli, '// заглушка\n', 'utf8');

    const execPath = path.join(nodeDir, 'node');
    assert.equal(smoke.resolveNpmCli({}, execPath), cli);

    // npm не найден — понятная ошибка с перечнем источников, а не падение spawnSync.
    const bare = path.join(dir, 'nope', 'node');
    assert.equal(smoke.resolveNpmCli({}, bare), undefined);
    assert.throws(() => smoke.npmSpawnSpec(['--version'], {}, 'win32', bare), /не найден npm-cli\.js/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('npm: путь с & и % доходит до npm как есть (фактический прогон)', async () => {
  const moduleUrl = pathToFileURL(SCRIPT).href;
  const smoke = (await import(moduleUrl)) as SmokeApi;

  // Windows-ветку (node + npm-cli.js) исполняем и здесь: cmd в ней не участвует, зато
  // видно, что до npm аргумент доходит без искажений — на Windows его разбирал бы cmd.
  const metaPath = path.join(os.tmpdir(), 'aih & 100% meta');
  const spec = smoke.npmSpawnSpec(['config', 'get', 'prefix', '--prefix', metaPath], process.env, 'win32');
  const run = spawnSync(spec.command, spec.args, { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  // Сравниваем нормализованные пути: разделители и «..» npm может отдать в своём виде.
  assert.equal(path.resolve(run.stdout.trim()), path.resolve(metaPath));
});
