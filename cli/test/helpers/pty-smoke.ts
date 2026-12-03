// PTY-smoke (CLI-TUI-10, экран B — CLI-TUI-18): опциональный прогон настоящего TUI
// в настоящем PTY.
//
// Opt-in: без AIH_PTY=1 — skip с причиной; без утилиты script(1) (util-linux) — skip.
// Новой зависимости нет: pty даёт script(1), скрипт внутри pty — /bin/sh.
//
// Что проверяется живым прогоном (и чего нельзя проверить на fake-потоках и headless
// сборке JvApp):
//  • вход завершается до alternate screen: текстовые приглашения входа идут в PTY
//    раньше, чем первый «?1049h»;
//  • --tui по сохранённому профилю: alternate screen и SGR-мышь включены ровно один
//    раз (это пишет хост JSVision, не наш код); Alt+X возвращает обычный терминал
//    (exit-набор ровно один, код 0); SIGTERM во время экрана — тот же единственный
//    exit-набор и conventional-код 143 (путь хоста: restore + выход);
//  • второй Ctrl+C подряд в покое выходит кодом 0 (дефект Д1 живой приёмки: прямой
//    stop() гасил цикл, а run() резолвится только quit-синком — процесс висел);
//  • resize 50→80: на 50 колонках навигатора нет (компактная форма B с Dialog'ом),
//    после смены размера панель «Проекты» снова на экране (полный кадр библиотеки);
//  • wheel над лентой меняет прокрутку (нижние строки истории становятся видимыми);
//  • Memo принимает набранный текст (он в кадре) и Ctrl+D (EOF) выходит кодом 0;
//  • живой ход несёт в ленту ответ и «Итог: …» (probe/live-feed-probe.ts --fast:
//    runLive() в pty с настоящим контроллером и фейковым хабом) — блокёр приёмки
//    CLI-TUI-18;
//  • Ctrl+F и набор «zzzy» + Backspace в поле фильтра навигатора — в кадре ровно «zzz»,
//    Alt+X после этого выходит (дефект Н1: до правки доходил только первый символ);
//  • NO_COLOR: живой кадр собирается без краски (SGR-установок fg/bg нет), меню и вкладки
//    читаемы — состояния различимы знаками и текстом (CLI-W4).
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

// 30 проектов: /projects печатает их в ленту (FeedBackedRenderer) — содержимое,
// которое прокручивает wheel. Hub в тестовом сервере нет (404 на negotiate) — это
// ровно тот защищённый отказ, который экран обязан пережить строкой замечания;
// живых чат-команд этот прогон не делает (JoinSession требует настоящий SignalR —
// он есть в test:contract против живого сервера).
const PROJECT_ROWS = Array.from({ length: 30 }, (_unused, i) => ({ id: `pp-${i + 1}`, name: `лента-${i + 1}`, sessionCount: 0 }));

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
    if (url === '/api/projects') return json(PROJECT_ROWS);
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
 * синхронное ожидание заблокировало бы его event loop (тот же смысл, что к runCli
 * в auth.test.ts).
 *
 * Ввод — actions: [мс, байты], записываемые в stdin самого script: он кладёт их в
 * pty, приложение читает как TTY (проверено пробой V4: байты доходят, Ctrl+D — как
 * есть). `printf > /dev/tty` из subshell не работает: запись в /dev/tty уходит на
 * ВЫХОД терминала (в поток вывода мимо pty-input), и экран её не получает.
 *
 * Ограничитель времени внутри pty — только `timeout --foreground`: обычный `timeout`
 * выносит ребёнка в отдельную группу процессов, для pty он становится фоновой
 * группой, и первое же чтение терминала останавливает его (SIGTTIN) — приложение
 * висит остановленным и ввод к нему не доходит (замерено пробой V3 vs V5).
 */
function runPty(
  command: string,
  env: Record<string, string>,
  actions: Array<[number, string]> = [],
): Promise<{ status: number | null; out: string }> {
  return new Promise((resolve) => {
    const child = spawn('script', ['-q', '-c', command, '/dev/null'], {
      // TERM задаёт тест: script(1) его сам не ставит, а решение о режиме по
      // неопознанному TERM — отказ (сознательно). pty настоящий — declaring xterm.
      env: { ...process.env, TERM: 'xterm-256color', ...env },
    });
    let out = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => { out += chunk; });
    const timers = actions.map(([at, bytes]) => setTimeout(() => { child.stdin.write(bytes); }, at));
    const last = actions.length > 0 ? Math.max(...actions.map(([at]) => at)) : 0;
    const endTimer = setTimeout(() => { child.stdin.end(); }, last + 200);
    const timer = setTimeout(() => { child.kill('SIGKILL'); }, PER_CALL_TIMEOUT_MS);
    child.on('close', (code) => {
      clearTimeout(timer);
      clearTimeout(endTimer);
      for (const t of timers) clearTimeout(t);
      resolve({ status: code, out });
    });
  });
}

function countOf(text: string, needle: string): number {
  let count = 0;
  let at = text.indexOf(needle);
  while (at >= 0) { count += 1; at = text.indexOf(needle, at + 1); }
  return count;
}

/**
 * Набранный текст — в кадре. Библиотека рисует посимвольно и лениво: в сыром
 * потоке строка разделена позиционированием курсора и кадрами, а пробелы кадра —
 * вообще движения курсора без символа. Поэтому — минимальный эмулятор терминала
 * (CUP, ED, печать) по всему потоку: он даёт накопленный экран, ровно тот, что
 * был бы видим в конце работы; поиск — по непробельным символам фразы в строке.
 */
function hasTypedText(text: string, phrase: string): boolean {
  const rows = 24;
  const cols = 80;
  const grid: string[][] = Array.from({ length: rows }, () => Array.from({ length: cols }, () => ' '));
  let row = 0;
  let col = 0;
  const at = (r: number, c: number): void => { row = Math.min(rows - 1, Math.max(0, r)); col = Math.min(cols - 1, Math.max(0, c)); };
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (ch === '\x1b') {
      const next = text[i + 1];
      if (next === '[') {
        let j = i + 2;
        while (j < text.length && !/[A-Za-z]/.test(text[j]!)) j += 1;
        const params = text.slice(i + 2, j);
        const final = text[j] ?? '';
        if (final === 'H') {
          const m = /^(\d+);(\d+)$/.exec(params.replace(/^\?/, ''));
          if (m) at(Number(m[1]) - 1, Number(m[2]) - 1);
        } else if (final === 'J') {
          if (params === '' || params === '0' || params === '2') {
            for (let c = col; c < cols; c += 1) grid[row]![c] = ' ';
            for (let r = row + 1; r < rows; r += 1) grid[r]!.fill(' ');
          }
        } else if (final === 'K') {
          if (params === '' || params === '0' || params === '1') {
            const from = params === '1' ? 0 : col;
            for (let c = from; c < cols; c += 1) grid[row]![c] = ' ';
          }
        }
        i = j;
        continue;
      }
      if (next === ']') {
        let j = i + 2;
        while (j < text.length && text[j] !== '\x07' && text[j] !== '\x1b') j += 1;
        i = j;
        continue;
      }
      continue;
    }
    if (ch === '\r') { col = 0; continue; }
    if (ch === '\n') { at(row + 1, col); continue; }
    if (ch === '\b') { at(row, col - 1); continue; }
    if (ch < ' ') continue;
    if (col >= cols) { at(row + 1, 0); }
    grid[row]![col] = ch;
    col += 1;
  }
  const needle = phrase.replace(/\s+/g, '');
  return grid.some((line) => line.join('').replace(/\s+/g, '').includes(needle));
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
      `timeout --foreground 20 node ${INDEX_TS} --tui --server ${serverUrl}`,
      { XDG_CONFIG_HOME: emptyDir },
      [[300, `${serverUrl}\nptest\nsecret\n`]],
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
 * Enter/exit ровно по одному набору: Alt+X (выход командой) даёт код 0 и ровно
 * один exit-набор. Ввод — через stdin самого script (в pty-input): запись в
 * /dev/tty из subshell в pty-input не попадает (проверено пробой).
 */
async function checkExitAltX(serverUrl: string, dir: string): Promise<Outcome> {
  const cmd = [
    'stty rows 24 cols 80 < /dev/tty',
    `timeout --foreground 20 node ${INDEX_TS} --tui --server ${serverUrl}`,
    'rc=$?',
    'echo "rc=$rc"',
  ].join('\n');
  const run = await runPty(cmd, { XDG_CONFIG_HOME: dir }, [[2000, '\x1bx']]);
  const out = run.out;
  const entered = countOf(out, '\x1b[?1049h');
  const exited = countOf(out, '\x1b[?1049l');
  const mouseOn = countOf(out, '\x1b[?1000h');
  const mouseOff = countOf(out, '\x1b[?1000l');
  if (entered !== 1) return { ok: false, note: `?1049h встречен ${entered} раз(а), ожидался 1; вывод: ${out.slice(0, 240)}` };
  if (mouseOn !== 1) return { ok: false, note: `SGR-мышь (?1000h) включена ${mouseOn} раз(а), ожидался 1` };
  if (exited !== 1) return { ok: false, note: `?1049l встречен ${exited} раз(а), ожидался 1 (повторный exit-набор)` };
  if (mouseOff !== 1) return { ok: false, note: `?1000l встречен ${mouseOff} раз(а), ожидался 1` };
  if (!out.includes('rc=0')) return { ok: false, note: 'выход Alt+X не завершил процесс кодом 0' };
  return { ok: true, note: 'enter/exit ровно по одному набору; Alt+X → код 0' };
}

/**
 * SIGTERM во время экрана: терминал возвращён ровно один раз, процесс завершён
 * conventional-кодом 143 — этот путь делает хост JSVision (restore + выход,
 * core/host/signals.js), не наш код. Сигнал — из subshell команды (он не ввод).
 */
async function checkSignalTerm(serverUrl: string, dir: string): Promise<Outcome> {
  const cmd = [
    'stty rows 24 cols 80 < /dev/tty',
    '( sleep 2; p=$(pgrep -f "^node .*--tui" | head -1); kill -TERM "$p" ) &',
    `timeout --foreground 20 node ${INDEX_TS} --tui --server ${serverUrl}`,
    'rc=$?',
    'wait',
    'echo "rc=$rc"',
  ].join('\n');
  const run = await runPty(cmd, { XDG_CONFIG_HOME: dir });
  const out = run.out;
  const entered = countOf(out, '\x1b[?1049h');
  const exited = countOf(out, '\x1b[?1049l');
  if (entered !== 1) return { ok: false, note: `?1049h встречен ${entered} раз(а), ожидался 1` };
  if (exited !== 1) return { ok: false, note: `?1049l встречен ${exited} раз(а), ожидался 1` };
  if (!out.includes('rc=143')) return { ok: false, note: 'SIGTERM не завершился conventional-кодом 143 (путь хоста)' };
  return { ok: true, note: 'SIGTERM: терминал возвращён ровно один раз, код 143' };
}

/**
 * Второй Ctrl+C подряд в покое выходит (дефект Д1 живой приёмки): первый снимает
 * черновик, второй — выход кодом 0. До правки второй Ctrl+C гасил цикл (loop.dispose),
 * а run() резолвится только quit-синком: процесс висел до таймаута и не давал rc=0.
 */
async function checkCtrlCPairExit(serverUrl: string, dir: string): Promise<Outcome> {
  const cmd = [
    'stty rows 24 cols 80 < /dev/tty',
    `timeout --foreground 20 node ${INDEX_TS} --tui --server ${serverUrl}`,
    'rc=$?',
    'echo "rc=$rc"',
  ].join('\n');
  // Фокус после сборки — на композере: текст идёт в него, Ctrl+C (0x03) — цепочка.
  const run = await runPty(cmd, { XDG_CONFIG_HOME: dir }, [[2000, 'привет'], [2500, '\x03'], [3000, '\x03']]);
  const out = run.out;
  if (!out.includes('\x1b[?1049h')) return { ok: false, note: 'TUI не открылся' };
  if (!out.includes('rc=0')) return { ok: false, note: 'второй Ctrl+C не вышел кодом 0 (процесс висел до таймаута)' };
  return { ok: true, note: 'второй Ctrl+C подряд в покое — выход кодом 0' };
}

/**
 * Форма B по размеру терминала — два прогона: «нет до / есть после» в одном
 * непрерывном потоке diff'ов не измерить (панель появилась бы в выводе и без
 * resize, просто её ещё не было в кадре).
 */
async function checkCompactAt50(serverUrl: string, dir: string): Promise<Outcome> {
  const cmd = [
    'stty rows 24 cols 50 < /dev/tty',
    `timeout --foreground 20 node ${INDEX_TS} --tui --server ${serverUrl}`,
    'rc=$?',
    'echo "rc=$rc"',
  ].join('\n');
  const run = await runPty(cmd, { XDG_CONFIG_HOME: dir }, [[2000, '\x1bx']]);
  const out = run.out;
  if (!out.includes('\x1b[?1049h')) return { ok: false, note: 'TUI не открылся' };
  if (out.includes('Проекты')) return { ok: false, note: 'панель «Проекты» есть на 50 колонках — компактная форма не выбрана' };
  if (!out.includes('rc=0')) return { ok: false, note: 'на 50 колонках экран не завершил работы кодом 0' };
  return { ok: true, note: '50 колонок — компактная форма B (панели навигатора нет)' };
}

/**
 * Resize 50→80: после смены размера «Проекты» снова на экране — полный кадр делает
 * библиотека. Выход — Alt+X, код 0.
 */
async function checkResizeSplitView(serverUrl: string, dir: string): Promise<Outcome> {
  const cmd = [
    'stty rows 24 cols 50 < /dev/tty',
    // Смена размера терминала — из subshell (это не ввод, а stty живого pty).
    '( sleep 1.5; stty rows 24 cols 80 < /dev/tty ) &',
    `timeout --foreground 20 node ${INDEX_TS} --tui --server ${serverUrl}`,
    'rc=$?',
    'wait',
    'echo "rc=$rc"',
  ].join('\n');
  // Alt+X — после resize: кадр после SIGWINCH обязан быть полным.
  const run = await runPty(cmd, { XDG_CONFIG_HOME: dir }, [[3500, '\x1bx']]);
  const out = run.out;
  if (!out.includes('\x1b[?1049h')) return { ok: false, note: 'TUI не открылся' };
  if (!out.includes('Проекты')) {
    return { ok: false, note: 'после resize 50→80 список «Проекты» не появился — полный кадр не собран' };
  }
  if (!out.includes('rc=0')) return { ok: false, note: 'после resize экран не завершил работы кодом 0' };
  return { ok: true, note: 'resize 50→80 вернул SplitView с панелью «Проекты» (полный кадр)' };
}

/**
 * Живая лента и композер: /projects печатает 30 строк в ленту (тот же feed-backed
 * путь, что рисует кадр); wheel над лентой меняет прокрутку (нижняя строка списка
 * становится видимой); Memo принимает набранный текст (он в кадре); Ctrl+D (EOF)
 * выходит кодом 0. Отказ каталог-хаба (404) при этом — строка замечания, экран жив.
 */
async function checkFeedWheelMemo(serverUrl: string, dir: string): Promise<Outcome> {
  // SGR-кодирование: 64+5 = колесо вниз (65 — это левый клик, не wheel).
  const wheel = '\x1b[<69;50;10M'.repeat(20);
  const cmd = [
    'stty rows 24 cols 80 < /dev/tty',
    `timeout --foreground 25 node ${INDEX_TS} --tui --server ${serverUrl}`,
    'rc=$?',
    'echo "rc=$rc"',
  ].join('\n');
  const base: Array<[number, string]> = [[2000, '/projects\r'], [5000, 'привет из memo'], [6000, '\x04']];
  const plain = await runPty(cmd, { XDG_CONFIG_HOME: dir }, base);
  const scrolled = await runPty(cmd, { XDG_CONFIG_HOME: dir }, [...base, [3500, wheel]]);
  const out = scrolled.out;
  // «нет до / есть после» в одном непрерывном потоке кадров не измерить: строка
  // появилась бы и без wheel. Поэтому — два прогона, различающиеся только wheel,
  // и сравнение нижней видимой строки списка по ним. Шаг прокрутки — дело
  // библиотеки, поэтому порог сдвига (а не конкретная строка) и потолок кадра.
  const maxFeed = (text: string): number => {
    let max = 0;
    for (const m of text.matchAll(/лента-(\d+)/g)) max = Math.max(max, Number(m[1]));
    return max;
  };
  const plainMax = maxFeed(plain.out);
  const scrolledMax = maxFeed(out);
  if (scrolledMax === 0) return { ok: false, note: 'список /projects не в ленте (feed-backed путь не работает)' };
  if (plainMax >= PROJECT_ROWS.length) {
    return { ok: false, note: `без wheel виден весь список (до ленты-${plainMax}) — прокрутка не ограничена кадром` };
  }
  if (scrolledMax <= plainMax) {
    return { ok: false, note: `после 20 событий wheel нижняя видимая строка не изменилась (лента-${plainMax})` };
  }
  if (!hasTypedText(out, 'привет из memo')) return { ok: false, note: 'Memo не принял набранный текст (его нет в кадре)' };
  if (!out.includes('rc=0')) return { ok: false, note: 'Ctrl+D (EOF) не вышел кодом 0' };
  return { ok: true, note: `wheel сдвигает прокрутку ленты (лента-${plainMax} → лента-${scrolledMax}); Memo принял текст; Ctrl+D — выход 0` };
}

/**
 * Живой набор в поле фильтра навигатора (дефект Н1 живой приёмки CLI-TUI-18): Ctrl+F,
 * «zzzy» и Backspace — в конечном кадре ровно «zzz» (весь набор дошёл, Backspace принят),
 * Alt+X после этого выходит.
 * До правки доходил только первый символ: подписчик стора строил строки через
 * filterScope, пересчёт порядка звал подписчика снова, рекурсия доходила до дна стека,
 * и outer-signal оставался со прежними строками; дальше ввод к приложению не доходил
 * вовсе (Alt+X не выходил).
 */
async function checkFilterTyping(serverUrl: string, dir: string): Promise<Outcome> {
  const cmd = [
    'stty rows 24 cols 80 < /dev/tty',
    `timeout --foreground 20 node ${INDEX_TS} --tui --server ${serverUrl}`,
    'rc=$?',
    'echo "rc=$rc"',
  ].join('\n');
  // Набор «zzzy» и Backspace: в конечном кадре остаётся ровно «zzz» — это одновременно
  // и «весь набранный дошёл», и «Backspace принят» (один накопленный кадр, без
  // сравнения двух прогонов).
  const run = await runPty(cmd, { XDG_CONFIG_HOME: dir }, [[3000, '\x06'], [3800, 'zzzy'], [4600, '\x7f'], [5400, '\x1bx']]);
  const out = run.out;
  if (!out.includes('\x1b[?1049h')) return { ok: false, note: 'TUI не открылся' };
  if (!hasTypedText(out, 'zzz')) return { ok: false, note: 'в поле фильтра нет набранного целиком «zzz» (доходит только часть)' };
  if (hasTypedText(out, 'zzzy')) return { ok: false, note: 'Backspace не принят: в поле остался «zzzy»' };
  if (!out.includes('rc=0')) return { ok: false, note: 'Alt+X после набора и Backspace не вышел кодом 0' };
  return { ok: true, note: 'Ctrl+F + «zzzy» + Backspace — в поле ровно «zzz»; Alt+X — выход 0' };
}

/**
 * Живой ход и его итог в ленте (блокёр живой приёмки CLI-TUI-18): настоящий JvApp.runLive()
 * в настоящем PTY, настоящий ChatSessionController с фейковым хабом, дающим text_delta и
 * result. Делает это test/probe/live-feed-probe.ts — он сам поднимает себя в pty и печатает
 * вердикт; здесь участие в наборе и проверка вердикта (тот же метод, что остальные строки).
 */
async function checkLiveTurnAnswer(): Promise<Outcome> {
  const probe = path.join(HERE, '..', 'probe', 'live-feed-probe.ts');
  const child = spawn('node', [probe, '--fast'], {
    cwd: path.join(HERE, '..', '..'),
    env: { ...process.env, TERM: 'xterm-256color' },
  });
  let out = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => { out += chunk; });
  const code = await new Promise<number | null>((resolve) => { child.on('close', resolve); });
  const verdict = out.split('\n').find((line) => line.startsWith('probe: ')) ?? '';
  if (!verdict) return { ok: false, note: `проба живой ленты не дала вердикта (exit=${code})` };
  if (!/user=ok answer=ok итог=ok/.test(verdict)) return { ok: false, note: `живой ход не донёс в кадр ответ или итог: ${verdict.trim()}` };
  return { ok: true, note: `живой ход: «Вы:», ответ и «Итог:» в кадре — ${verdict.trim()}` };
}

/**
 * NO_COLOR в живом терминале (CLI-W4, c3): экран собирается и читается — рамка, меню
 * и вкладки на месте; краски (SGR-установки fg/bg) в потоке нет. Состояния при этом
 * различимы знаками и текстом — это и проверяет отсутствие краски при живом кадре.
 * Выход — Alt+X, код 0.
 */
async function checkNoColorTui(serverUrl: string, dir: string): Promise<Outcome> {
  const cmd = [
    'stty rows 24 cols 80 < /dev/tty',
    `timeout --foreground 20 node ${INDEX_TS} --tui --server ${serverUrl}`,
    'rc=$?',
    'echo "rc=$rc"',
  ].join('\n');
  const run = await runPty(cmd, { XDG_CONFIG_HOME: dir, NO_COLOR: '1' }, [[2000, '\x1bx']]);
  const out = run.out;
  if (!out.includes('\x1b[?1049h')) return { ok: false, note: 'под NO_COLOR TUI не открылся' };
  if (!out.includes('Проект') || !out.includes('Разговор')) return { ok: false, note: 'под NO_COLOR в кадре нет меню/вкладок — экран нечитаем' };
  // Краска — SGR-установки fg/bg (30–37m, 40–47m, 38;/48; extended). Атрибуты (bold,
  // underline) и декараторные сбросы (39m/49m) — не краска: знаки остаются.
  // eslint-disable-next-line no-control-regex -- управление здесь и есть предмет: ищем ESC-[ в потоке терминала.
  const paint = /\x1b\[(3[0-7]|4[0-7])m|\x1b\[3[89];[25];/.exec(out);
  if (paint !== null) return { ok: false, note: `под NO_COLOR в потоке краска: ${JSON.stringify(paint[0])}` };
  if (!out.includes('rc=0')) return { ok: false, note: 'под NO_COLOR экран не завершил работы кодом 0' };
  return { ok: true, note: 'NO_COLOR: живой кадр без краски, меню/вкладки читаемы; Alt+X → код 0' };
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
    checks.push(['exit-alt-x-once', await checkExitAltX(server.url, dir)]);
    checks.push(['sigterm-once', await checkSignalTerm(server.url, dir)]);
    checks.push(['ctrl-c-pair-exit', await checkCtrlCPairExit(server.url, dir)]);
    checks.push(['compact-at-50', await checkCompactAt50(server.url, dir)]);
    checks.push(['resize-split-50-to-80', await checkResizeSplitView(server.url, dir)]);
    checks.push(['feed-wheel-memo', await checkFeedWheelMemo(server.url, dir)]);
    checks.push(['live-turn-answer', await checkLiveTurnAnswer()]);
    checks.push(['filter-typing', await checkFilterTyping(server.url, dir)]);
    checks.push(['no-color-tui', await checkNoColorTui(server.url, dir)]);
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
