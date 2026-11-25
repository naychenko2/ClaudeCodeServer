#!/usr/bin/env node
// Очистка outDir перед сборкой (доработка R-S5): осиротевшие файлы прежней раскладки
// остаются в dist, и npm pack тащит их в tarball (allow-list — весь dist). Кроссплатформенно:
// fs.rm, не shell-овский rm -rf. outDir берётся из tsconfig.json — чтобы очистка и сборка
// не разъехались, если выходной каталог сменят. Каталог пакета — по месту самого скрипта,
// а не по cwd: из какого бы каталога скрипт ни позвали, чистится ровно свой пакет.

import process from 'node:process';
import path from 'node:path';
import { readFileSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// Каталог пакета — родитель scripts/; в нём же лежит tsconfig.json.
const packageDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

let outDir;
try {
  const cfg = JSON.parse(readFileSync(path.join(packageDir, 'tsconfig.json'), 'utf8'));
  outDir = cfg.compilerOptions?.outDir;
} catch (err) {
  console.error(`FAIL tsconfig.json не читается: ${err.message}`);
  process.exit(1);
}
if (typeof outDir !== 'string' || outDir === '') {
  console.error('FAIL в tsconfig.json нет compilerOptions.outDir');
  process.exit(1);
}

// Guard: удалять можно только каталог строго внутри пакета. outDir "." снёс бы сам пакет,
// ".." — родительский каталог со всем содержимым (проверено мутацией: ENOTEMPTY rmdir '..').
const target = path.resolve(packageDir, outDir);
const relative = path.relative(packageDir, target);
const outside =
  relative === '' || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative);
if (outside) {
  console.error(`FAIL outDir «${outDir}» не внутри каталога пакета (${packageDir}) — ничего не удалено`);
  process.exit(1);
}

rmSync(target, { recursive: true, force: true });
