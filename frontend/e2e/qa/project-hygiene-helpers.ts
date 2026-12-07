// Общие помощники QA-спеков «Гигиены диска» (задача cdc044c3).
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { expect, type APIRequestContext, type Page } from '@playwright/test';
import { api, login, type Api } from './helpers';

export const D = '/tmp/ccs-hygiene-qa-fixture';
export const SHOTS = '/home/an/Sources/ClaudeCodeServer-project-hygiene/.cc-attachments/qa-hygiene';

export let busyProc: ChildProcess | null = null;

// Процесс с cwd внутри дерева busy: проба /proc считает дерево занятым,
// recheck чистки вернёт skip «занят процессом».
export function makeBusy(): void {
  // Абсолютный путь: spawn без shell не ищет по PATH (в окружении сборки PATH урезан)
  busyProc = spawn('/bin/sleep', ['900'], { cwd: `${D}/qa-trees/busy`, detached: true, stdio: 'ignore' });
}

export function killBusy(): void {
  if (busyProc?.pid) { try { process.kill(-busyProc.pid); } catch { /* уже умер */ } }
  busyProc = null;
}

// Дайджест дерева: relpath|size|mtime всех файлов. Каталоги .git ИСКЛЮЧАЮТСЯ:
// это служебные записи git (worktree prune чистит висячие записи), а не данные
// пользователя. «План ничего не удаляет» проверяется по рабочим файлам.
export function treeDigest(root: string): string {
  const h = createHash('sha256');
  walk(root, root, h);
  return h.digest('hex');
}

function walk(dir: string, root: string, h: import('node:crypto').Hash): void {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name));
  } catch { return; }
  for (const e of entries) {
    if (e.name === '.git') continue;
    const p = path.join(dir, e.name);
    const rel = path.relative(root, p);
    try {
      if (e.isDirectory()) { h.update(`d ${rel}\n`); walk(p, root, h); }
      else {
        const st = fs.statSync(p);
        h.update(`f ${rel} ${st.size} ${st.mtimeMs}\n`);
      }
    } catch { /* исчез — зафиксируется отличием дайджеста */ }
  }
}
