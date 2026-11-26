// Allow-list состава tarball (c3): проверяется НАСТОЯЩИЙ скрипт — `node scripts/pack-smoke.mjs
// --mode pack`, а не копия регулярки в тесте. Под dist лежит дерево вывода tsc КАК ЕСТЬ:
// src раскладывается по подкаталогам (dist/api/client.js, dist/terminal/repl.js), поэтому
// вложенность законна. Скрытые сегменты пути tsc не порождает — они в пакет попадать не должны.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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
