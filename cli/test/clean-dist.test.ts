import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.join(HERE, '..', 'scripts', 'clean-dist.mjs');
const PACKAGE_JSON = path.join(HERE, '..', 'package.json');

interface RunResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

// Фикстура «пакет»: копия проверяемого скрипта в scripts/ и свой tsconfig.json.
// Скрипт определяет каталог пакета по собственному месту, поэтому копия живёт в фикстуре.
function makePackage(): { root: string; pkg: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aih-clean-dist-'));
  const pkg = path.join(root, 'pkg');
  fs.mkdirSync(path.join(pkg, 'scripts'), { recursive: true });
  fs.copyFileSync(SCRIPT, path.join(pkg, 'scripts', 'clean-dist.mjs'));
  fs.writeFileSync(path.join(pkg, 'tsconfig.json'), JSON.stringify({ compilerOptions: { outDir: 'dist' } }));
  fs.writeFileSync(path.join(pkg, 'package.json'), '{"name":"fixture"}');
  return { root, pkg };
}

function setOutDir(pkg: string, outDir: string): void {
  fs.writeFileSync(path.join(pkg, 'tsconfig.json'), JSON.stringify({ compilerOptions: { outDir } }));
}

// cwd нарочно задаётся снаружи: очистка обязана считаться от каталога пакета, а не от cwd.
function run(pkg: string, cwd: string): RunResult {
  const result = spawnSync(process.execPath, [path.join(pkg, 'scripts', 'clean-dist.mjs')], {
    cwd,
    encoding: 'utf8',
  });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

test('clean-dist: outDir ".." — отказ, родительский каталог и пакет целы', () => {
  const { root, pkg } = makePackage();
  setOutDir(pkg, '..');
  const sibling = path.join(root, 'sibling.txt');
  fs.writeFileSync(sibling, 'родитель цел');
  fs.mkdirSync(path.join(pkg, 'dist'));
  fs.writeFileSync(path.join(pkg, 'dist', 'orphan.js'), 'x');

  const result = run(pkg, os.tmpdir());

  assert.notEqual(result.status, 0, `скрипт завершился успешно: ${result.stdout}`);
  assert.match(result.stderr, /не внутри каталога пакета/);
  assert.ok(fs.existsSync(sibling), 'удалён файл родительского каталога');
  assert.ok(fs.existsSync(path.join(pkg, 'package.json')), 'повреждён каталог пакета');
  assert.ok(fs.existsSync(path.join(pkg, 'dist', 'orphan.js')), 'при отказе что-то удалено');
});

test('clean-dist: outDir "." — отказ, сам пакет цел', () => {
  const { pkg } = makePackage();
  setOutDir(pkg, '.');
  fs.mkdirSync(path.join(pkg, 'dist'));
  fs.writeFileSync(path.join(pkg, 'dist', 'orphan.js'), 'x');

  const result = run(pkg, os.tmpdir());

  assert.notEqual(result.status, 0, `скрипт завершился успешно: ${result.stdout}`);
  assert.match(result.stderr, /не внутри каталога пакета/);
  assert.ok(fs.existsSync(path.join(pkg, 'package.json')), 'удалён package.json');
  assert.ok(fs.existsSync(path.join(pkg, 'tsconfig.json')), 'удалён tsconfig.json');
  assert.ok(fs.existsSync(path.join(pkg, 'dist', 'orphan.js')), 'при отказе что-то удалено');
});

test('clean-dist: абсолютный outDir вне пакета — отказ', () => {
  const { root, pkg } = makePackage();
  const outside = path.join(root, 'outside');
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'keep.txt'), 'x');
  setOutDir(pkg, outside);

  const result = run(pkg, os.tmpdir());

  assert.notEqual(result.status, 0, `скрипт завершился успешно: ${result.stdout}`);
  assert.match(result.stderr, /не внутри каталога пакета/);
  assert.ok(fs.existsSync(path.join(outside, 'keep.txt')), 'удалён каталог вне пакета');
});

test('clean-dist: outDir внутри пакета очищается, cwd не влияет', () => {
  const { root, pkg } = makePackage();
  fs.mkdirSync(path.join(pkg, 'dist'));
  fs.writeFileSync(path.join(pkg, 'dist', 'orphan.js'), 'x');
  const sibling = path.join(root, 'sibling.txt');
  fs.writeFileSync(sibling, 'x');

  // cwd — родитель пакета: очистка обязана бить в dist самого пакета, а не в cwd.
  const result = run(pkg, root);

  assert.equal(result.status, 0, `скрипт отказал: ${result.stderr}`);
  assert.equal(fs.existsSync(path.join(pkg, 'dist')), false, 'осиротевший dist не удалён');
  assert.ok(fs.existsSync(path.join(pkg, 'package.json')), 'повреждён каталог пакета');
  assert.ok(fs.existsSync(sibling), 'удалено за пределами пакета');
});

test('clean-dist: prepack чистит dist перед упаковкой, даже если сборки не было', () => {
  const manifest = JSON.parse(fs.readFileSync(PACKAGE_JSON, 'utf8')) as { scripts?: Record<string, string> };
  const scripts = manifest.scripts ?? {};

  assert.ok(scripts.prepack, 'в package.json нет scripts.prepack — ручной npm pack не почистит dist');
  assert.match(scripts.prepack, /build/, 'prepack не запускает сборку: npm pack без сборки оставит пустой dist');
  assert.match(scripts.build ?? '', /clean-dist\.mjs/, 'build не чистит outDir перед компиляцией');
});
