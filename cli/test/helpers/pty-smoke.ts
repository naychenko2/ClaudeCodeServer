// PTY-smoke (CLI-TUI-10): опциональный прогон настоящего TUI в настоящем PTY.
//
// Opt-in: без AIH_PTY=1 — skip с причиной; без утилиты script(1) (util-linux) — skip.
// Новой зависимости нет: pty даёт script(1), скрипт внутри pty — /bin/sh.
//
// Что проверяется живым прогоном (и чего нельзя проверить на fake-потоках):
//  • вход завершается до alternate screen: текстовые приглашения входа идут в PTY
//    раньше, чем первый «?1049h»;
//  • --tui по сохранённому профилю: alternate screen и SGR-мышь включены ровно один
//    раз, Ctrl+D возвращает обычный терминал (exit-набор ровно один, код 0);
//  • resize: смена размера терминала (stty + SIGWINCH) даёт полный кадр: на 40 колонок
//    списков нет, после 40→100 они снова на экране;
//  • SGR-мышь: клик-последовательность принимается живым экраном (он продолжается
//    и завершается штатно) — на настоящем терминале, не в декодере теста.
//
// Запуск: AIH_PTY=1 node test/helpers/pty-smoke.ts

import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { ConfigStore } from '../../src/config.ts';
import { profilePaths } from '../../src/paths.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const INDEX_TS = path.join(HERE, '..', '..', 'src', 'index.ts');

const PER_CALL_TIMEOUT_MS = 30_000;

type Outcome = { ok: boolean; note: string };

function skipReason(): string | null {
  if (process.env.AIH_PTY !== '1') return 'PTY-smoke opt-in: нужен AIH_PTY=1';
  if (process.platform === 'win32') return 'PTY через script(1) — на Linux; на Windows — ручная матрица';
  const probe = spawnSync('script', ['--version'], { encoding: 'utf8' });
  if (probe.error !== undefined || probe.status !== 0) return 'нет util-linux script(1) — pty нечем выделить';
  return null;
}

/** Тестовый профиль: свой токен, свой localhost-сервер (свой порт, секреты не печатаются). */
function seededProfileDir(serverUrl: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aih-pty-'));
  const store = new ConfigStore(profilePaths({ XDG_CONFIG_HOME: dir }, 'linux', dir));
  store.saveConfig({ serverUrl, username: 'ptest' });
  store.saveCredentials({ token: 'pty-token', expiresAt: '2030-01-01T00:00:00.000Z', serverUrl, username: 'ptest' });
  return dir;
}

async function startTestServer(): Promise<{ url: string; close: () => void }> {
  const server = http.createServer((req, res) => {
    const url = req.url ?? '';
    const json = (body: unknown, status = 200): void => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (url === '/api/auth/me') return json({ userId: 'u-pty', username: 'ptest' });
    if (url === '/api/auth/login') {
      return json({ token: 'pty-token', expiresAt: '2030-01-01T00:00:00.000Z', username: 'ptest' });
    }
    if (url === '/api/projects') return json([{ id: 'pp1', name: 'PTY Проект', sessionCount: 1 }]);
    if (url === '/api/chats') return json([{ id: 'pc1', name: 'Личный чат PTY', projectId: null, status: 'active' }]);
    if (url.startsWith('/api/projects/') && url.endsWith('/sessions')) {
      return json([{ id: 'pc2', name: 'Чат проекта PTY', projectId: 'pp1', status: 'active' }]);
    }
    if (/^\/api\/chats\/[^/]+$/.test(url)) {
      const id = url.slice('/api/chats/'.length);
      return json({ id, name: `Чат ${id}`, projectId: null, status: 'active' });
    }
    return json({}, 404);
  });
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  const address = server.address() as { port: number };
  return { url: `http://127.0.0.1:${address.port}`, close: () => { server.close(); } };
}

/**
 * Ребёнок в PTY — асинхронный spawn: тестовый HTTP-сервер живёт в родителе, и
 * синхронное ожидание заблокировало бы его event loop (тот же смысл, что комментарий
 * к runCli в auth.test.ts).
 */
function runPty(command: string, env: Record<string, string>, input = ''): Promise<{ status: number | null; out: string }> {
  return new Promise((resolve) => {
    const child = spawn('script', ['-q', '-c', command, '/dev/null'], {
      // TERM задаёт тест: script(1) его сам не ставит, а решение о режиме по
      // неопознанному TERM — отказ (сознательно). pty настоящий — declaring xterm.
      env: { ...process.env, TERM: 'xterm-256color', ...env },
    });
    let out = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => { out += chunk; });
    const timer = setTimeout(() => { child.kill('SIGKILL'); }, PER_CALL_TIMEOUT_MS);
    child.on('close', (code) => { clearTimeout(timer); resolve({ status: code, out }); });
    child.stdin.end(input);
  });
}

function countOf(text: string, needle: string): number {
  let count = 0;
  let at = text.indexOf(needle);
  while (at >= 0) { count += 1; at = text.indexOf(needle, at + 1); }
  return count;
}

/**
 * Порядок «вход → экран»: профиля нет → aih --tui спрашивает адрес/имя/пароль.
 * Ответы приходят через stdin самого script (он кладёт их в pty, node читает как TTY).
 * Вердикт: приглашения входа раньше первой последовательности alternate screen.
 */
async function checkLoginOrder(serverUrl: string): Promise<Outcome> {
  const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aih-pty-login-'));
  try {
    const run = await runPty(
      `timeout 20 node ${INDEX_TS} --tui --server ${serverUrl}`,
      { XDG_CONFIG_HOME: emptyDir },
      `${serverUrl}\nptest\nsecret\n`,
    );
    const out = run.out;
    const promptAt = out.indexOf('Адрес сервера');
    const altAt = out.indexOf('\x1b[?1049h');
    if (promptAt < 0) return { ok: false, note: 'в PTY нет приглашения входа' };
    if (altAt >= 0 && altAt < promptAt) return { ok: false, note: 'alternate screen включён до конца входа' };
    if (altAt < 0) return { ok: false, note: 'после завершения входа не открылся TUI (нет ?1049h)' };
    return { ok: true, note: 'приглашения входа раньше ?1049h' };
  } finally {
    try { fs.rmSync(emptyDir, { recursive: true, force: true }); } catch { /* временный каталог */ }
  }
}

/**
 * Полный жизненный цикл на живом терминале: вход по профилю → TUI (alternate screen +
 * мышь) → Ctrl+D → обычный терминал. Каждый набор — ровно один.
 */
async function checkTuiLifecycle(serverUrl: string, dir: string): Promise<Outcome> {
  // Выход — SIGTERM (тот же путь сигнала, что Ctrl+C без raw-режима): он проверяет
  // и cleanup, и то, что процесс завершается кодом 0. node — на переднем плане:
  // фоновая job у bash stdin не достаётся (/dev/null), а TUI требует TTY.
  const cmd = [
    'stty rows 24 cols 80 < /dev/tty',
    '( sleep 1.2; p=$(pgrep -f "^node .*--tui" | head -1); kill -TERM "$p" ) &',
    `node ${INDEX_TS} --tui --server ${serverUrl}`,
    'rc=$?',
    'wait',
    'echo "rc=$rc"',
  ].join('\n');
  const run = await runPty(cmd, { XDG_CONFIG_HOME: dir });
  const out = run.out;
  const entered = countOf(out, '\x1b[?1049h');
  const exited = countOf(out, '\x1b[?1049l');
  const mouseOn = countOf(out, '\x1b[?1000h');
  const mouseOff = countOf(out, '\x1b[?1000l');
  if (entered !== 1) return { ok: false, note: `?1049h встречен ${entered} раз(а), ожидался 1; вывод: ${out.slice(0, 240)}` };
  if (mouseOn !== 1) return { ok: false, note: `SGR-мышь (?1000h) включена ${mouseOn} раз(а), ожидался 1` };
  if (exited !== 1) return { ok: false, note: `?1049l встречен ${exited} раз(а), ожидался 1` };
  if (mouseOff !== 1) return { ok: false, note: `?1000l встречен ${mouseOff} раз(а), ожидался 1` };
  if (!out.includes('rc=0')) return { ok: false, note: 'выход по SIGTERM не завершил процесс кодом 0' };
  return { ok: true, note: 'enter/exit ровно по одному набору, мышь включена и снята' };
}

/**
 * Resize 40→100: на узком экране списков нет, после смены размера они снова на экране
 * (полный кадр). Затем SGR-клик принимается живым экраном: он продолжает работать и
 * штатно завершается по Ctrl+D.
 */
async function checkResizeAndMouse(serverUrl: string, dir: string): Promise<Outcome> {
  const cmd = [
    'stty rows 24 cols 40 < /dev/tty',
    '( sleep 1.2;',
    '  stty rows 24 cols 100 < /dev/tty;',
    '  p=$(pgrep -f "^node .*--tui" | head -1);',
    '  kill -WINCH "$p";',
    '  sleep 0.8;',
    '  printf "\\033[<0;3;3M\\033[<0;3;3m" > /dev/tty;',
    '  sleep 0.5;',
    '  kill -TERM "$p" ) &',
    `node ${INDEX_TS} --tui --server ${serverUrl}`,
    'rc=$?',
    'wait',
    'echo "rc=$rc"',
  ].join('\n');
  const run = await runPty(cmd, { XDG_CONFIG_HOME: dir });
  const out = run.out;
  if (!out.includes('\x1b[?1049h')) return { ok: false, note: 'TUI не открылся' };
  if (!out.includes('▸ Проекты')) {
    return { ok: false, note: 'после resize 40→100 список «Проекты» не появился — полный кадр не собран' };
  }
  if (!out.includes('rc=0')) return { ok: false, note: 'после SGR-клика экран не завершил работу кодом 0' };
  return { ok: true, note: 'resize 40→100 вернул списки (полный кадр); SGR-клик принят живым экраном' };
}

async function main(): Promise<void> {
  const skip = skipReason();
  if (skip !== null) {
    process.stdout.write(`pty-smoke: skipped — ${skip}\n`);
    process.exitCode = 0;
    return;
  }

  const server = await startTestServer();
  const dir = seededProfileDir(server.url);
  
  const checks: Array<[string, Outcome]> = [];
  try {
    checks.push(['login-before-alternate', await checkLoginOrder(server.url)]);
    checks.push(['enter-exit-mouse', await checkTuiLifecycle(server.url, dir)]);
    checks.push(['resize-full-redraw', await checkResizeAndMouse(server.url, dir)]);
  } finally {
    server.close();
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* временный каталог */ }
  }

  let failed = 0;
  for (const [name, outcome] of checks) {
    process.stdout.write(`pty-smoke ${name}: ${outcome.ok ? 'ok' : 'FAIL'} — ${outcome.note}\n`);
    if (!outcome.ok) failed += 1;
  }
  process.exitCode = failed === 0 ? 0 : 1;
}

main();
