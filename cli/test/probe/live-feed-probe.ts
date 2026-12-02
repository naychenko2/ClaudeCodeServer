// Живая проба рендера живой ленты (диагностика блокёра CLI-TUI-18).
//
// Настоящий JvApp.runLive() в настоящем PTY (script(1)), настоящий ChatSessionController
// с фейковым хабом: после SendMessage он даёт text_delta и result — тот же порядок
// живых событий, что на стенде. Цель — воспроизвести на живом пути то, что не видит
// headless-сборка: ответ и «Итог:» не входят в ленту.
//
// Запуск: node test/probe/live-feed-probe.ts   (сам поднимает себя в pty)

import http from 'node:http';
import path from 'node:path';

import type { LiveMessage } from '../../src/protocol/serverMessages.ts';
import type { FeedLine } from '../../src/session/snapshot.ts';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PROBE_TS = path.join(HERE, 'live-feed-probe.ts');

const CHAT = { id: 'pc1', name: 'Пробный чат', projectId: null as string | null, status: 'active' };

async function startTestServer(): Promise<{ url: string; close: () => void }> {
  const server = http.createServer((req, res) => {
    const url = req.url ?? '';
    const json = (body: unknown, status = 200): void => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (url === '/api/auth/me') return json({ userId: 'u-probe', username: 'probe' });
    if (url === '/api/auth/login') return json({ token: 'probe-token', expiresAt: '2030-01-01T00:00:00.000Z', username: 'probe' });
    if (url === '/api/projects') return json([]);
    if (url === '/api/chats') return json([CHAT]);
    if (/^\/api\/chats\/[^/]+$/.test(url)) return json(CHAT);
    if (/^\/api\/chats\/[^/]+\/history$/.test(url)) return json([]);
    return json({}, 404);
  });
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  const address = server.address() as { port: number };
  return { url: `http://127.0.0.1:${address.port}`, close: () => { server.close(); } };
}

/**
 * Накопленный экран по сырому потоку PTY: минимальный эмулятор терминала (CUP, ED, EC,
 * печать) — тот же метод, что pty-smoke: библиотека рисует посимвольно и лениво, строка
 * в потоке разделена позиционированием курсора. Строки возвращаются без пробелов.
 */
function screenRows(text: string, rows = 24, cols = 80): string[] {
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
            for (let c = params === '1' ? 0 : col; c < cols; c += 1) grid[row]![c] = ' ';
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
  return grid.map((line) => line.join('').replace(/\s+/g, ' ').trim());
}

/**
 * Драйвер: поднимает пробу в PTY, даёт ввод по времени, читает накопленный экран.
 * Вердикт — по строкам ответа и итога в выводе (тот же метод, что pty-smoke).
 */
/**
 * Длительный ход (30 дельт за 31 с) — исходная проба диагностики; короткий — для
 * набора test:pty (тот же живой путь, меньше ожидания).
 */
const FAST = process.argv.includes('--fast');
const LAST_CHUNK = FAST ? 2 : 29;

async function drive(): Promise<void> {
  const server = await startTestServer();
  const child = spawn('script', ['-q', '-c', `stty rows 24 cols 80 < /dev/tty\nnode ${PROBE_TS} ${server.url}`, '/dev/null'], {
    cwd: path.join(HERE, '..', '..'),
    env: { ...process.env, TERM: 'xterm-256color', AIH_PROBE_CHILD: '1', AIH_PROBE_FAST: FAST ? '1' : '' },
  });
  let out = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => { out += chunk; });
  const altAt = FAST ? 12000 : 40000;
  const actions: Array<[number, string]> = [
    [2500, '/open pc1\r'],
    [4500, 'привет\r'],
    [altAt, '\x1bx'],
  ];
  const timers = actions.map(([at, bytes]) => setTimeout(() => { child.stdin.write(bytes); }, at));
  const endTimer = setTimeout(() => { child.stdin.end(); }, altAt + 2000);
  const kill = setTimeout(() => { child.kill('SIGKILL'); }, altAt + 15000);
  const code = await new Promise<number | null>((resolve) => { child.on('close', resolve); });
  clearTimeout(kill); clearTimeout(endTimer);
  for (const t of timers) clearTimeout(t);
  server.close();

  const screen = screenRows(out);
  const hasAnswer = screen.some((r) => r.includes(`часть${LAST_CHUNK}`));
  const hasResult = screen.some((r) => r.includes('Итог:'));
  const hasUser = screen.some((r) => r.includes('Вы:'));
  process.stdout.write(`screen:\n${screen.join('\n')}\n`);
  process.stdout.write(
    `probe: exit=${code} user=${hasUser ? 'ok' : 'НЕТ'} answer=${hasAnswer ? 'ok' : 'НЕТ'} итог=${hasResult ? 'ok' : 'НЕТ'}\n`,
  );
  process.exitCode = hasAnswer && hasResult ? 0 : 1;
}

async function runApp(serverUrl: string): Promise<void> {
  const { ApiClient } = await import('../../src/api/client.ts');
  const { ContextStore, createCommandRegistry } = await import('../../src/terminal/commands.ts');
  const { FeedBackedRenderer } = await import('../../src/terminal/feed-renderer.ts');
  const { ChatSessionController } = await import('../../src/session/controller.ts');
  const { CatalogStore } = await import('../../src/catalog/store.ts');
  const { JvApp } = await import('../../src/tui/jsvision/app.ts');
  const { resolveCapabilities } = await import('@jsvision/core');
  const { signal } = await import('@jsvision/ui');

  const api = new ApiClient(serverUrl);
  const token = 'probe-token';
  const ctx = new ContextStore();
  const registry = createCommandRegistry();

  // Фейковый хаб: та же поверхность SessionHub. После SendMessage — живой поток хода.
  const handlers = new Set<(message: LiveMessage) => void>();
  const hub = {
    joinSession: async (_id: string) => {},
    leaveSession: async (_id: string) => {},
    interrupt: async (_id: string) => {},
    respondPermission: async (_id: string, _rid: string, _b: 'allow' | 'deny') => {},
    stop: async () => {},
    onMessage: (h: (message: LiveMessage) => void) => { handlers.add(h); return () => { handlers.delete(h); }; },
    onReconnecting: (_h: (e?: Error) => void) => () => {},
    onReconnected: (_h: (c?: string) => void) => () => {},
    onClose: (_h: (e?: Error) => void) => () => {},
    sendMessage: async (sessionId: string, _text: string) => {
      // Фейк даёт ровно те поля, которые читает контроллер; полная форма LiveMessage
      // здесь не нужна — приведение на доставке.
      const emit = (payload: unknown): void => { for (const h of [...handlers]) h(payload as LiveMessage); };
      // Длинный ход: 30 дельт за ~30 с, между ними — статусный шум и инструмент.
      setTimeout(() => { emit({ type: 'turn_start_phase', sessionId, phase: 'starting' }); }, 100);
      setTimeout(() => { emit({ type: 'session_started', sessionId, model: 'probe-model', mode: 'default' }); }, 150);
      const chunks = process.env.AIH_PROBE_FAST === '1' ? 3 : 30;
      for (let i = 0; i < chunks; i += 1) {
        const at = 500 + i * (chunks === 3 ? 400 : 1000);
        setTimeout(() => {
          if (chunks > 3 && i % 5 === 2) { emit({ type: 'thinking_delta', sessionId, text: 'думаю…' }); return; }
          if (chunks > 3 && i % 7 === 3) { emit({ type: 'tool_use', sessionId, id: `t${i}`, name: 'Read', input: {}, parentToolUseId: null, startedAt: null }); return; }
          if (chunks > 3 && i % 7 === 4) { emit({ type: 'tool_result', sessionId, toolUseId: `t${i}`, content: '', isError: false }); return; }
          emit({ type: 'text_delta', sessionId, text: `часть${i} ` });
        }, at);
      }
      const resultAt = chunks === 3 ? 2200 : 31500;
      setTimeout(() => { emit({ type: 'result', sessionId, subtype: 'success', durationMs: resultAt }); }, resultAt);
      return 'started' as const;
    },
  };

  let feedSink: { presentExternal: (line: FeedLine) => void } | null = null;
  const renderer = new FeedBackedRenderer((line) => { feedSink?.presentExternal(line); });
  const controller = new ChatSessionController({
    api, token, hub, renderer, feedBackedOutput: true,
    contextSource: () => {
      const current = ctx.current;
      return { projectId: current.projectId, projectName: current.projectName, chatName: current.chat?.name ?? null };
    },
  });
  feedSink = controller;

  const store = new CatalogStore();
  store.beginProjectsLoad();
  store.applyProjects(1, []);
  store.beginScopeLoad('personal');
  store.applyScope('personal', 1, [{ id: CHAT.id, name: CHAT.name, projectId: null, updatedAt: '2026-12-01T10:00:00.000Z' }]);

  const commandContext = { api, token, ctx, renderer, session: controller };
  const app = new JvApp({
    live: controller as never,
    registry,
    commandContext,
    loader: { setProject: async () => {} },
    catalog: store,
    recent: { forProfile: () => [], record: () => {} } as never,
    profile: { serverUrl, userId: 'u-probe' },
    viewport: { width: process.stdout.columns ?? 80, height: process.stdout.rows ?? 24 },
    caps: resolveCapabilities().profile,
  });
  void signal;
  const code = await app.runLive();
  process.exitCode = code;
}

if (process.env.AIH_PROBE_CHILD === '1') {
  await runApp(process.argv[2] ?? '');
} else {
  await drive();
}
