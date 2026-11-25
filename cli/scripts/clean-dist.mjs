#!/usr/bin/env node
// Очистка outDir перед сборкой (доработка R-S5): осиротевшие файлы прежней раскладки
// остаются в dist, и npm pack тащит их в tarball (allow-list — весь dist). Кроссплатформенно:
// fs.rm, не shell-овский rm -rf. outDir берётся из tsconfig.json — чтобы очистка и сборка
// не разъехались, если выходной каталог сменят.

import process from 'node:process';
import { readFileSync, rmSync } from 'node:fs';

let outDir;
try {
  const cfg = JSON.parse(readFileSync('tsconfig.json', 'utf8'));
  outDir = cfg.compilerOptions?.outDir;
} catch (err) {
  console.error(`FAIL tsconfig.json не читается: ${err.message}`);
  process.exit(1);
}
if (typeof outDir !== 'string' || outDir === '') {
  console.error('FAIL в tsconfig.json нет compilerOptions.outDir');
  process.exit(1);
}

rmSync(outDir, { recursive: true, force: true });
