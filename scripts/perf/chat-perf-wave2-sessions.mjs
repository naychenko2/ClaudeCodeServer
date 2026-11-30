// M2: несколько независимых сессий (разрез §6.1: «сценарии одиночного чата,
// сабагентов и нескольких независимых сессий»).
//
// Три чата, в каждом — своя пачка tool_result через мок-движок, ходы идут
// ОДНОВРЕМЕННО (три независимых процесса CLI). Показывает, что запись истории
// разных чатов не мешает друг другу: барьеры сериализуются по history-key,
// а не по всему корпусу.
//
// Вход (env): CPW2_BASE_URL, CPW2_TOKEN, CPW2_OUT, CPW2_SESSIONS (сколько чатов,
// по умолчанию 3), CPW2_TURNS (ходов на чат, по умолчанию 4), CPW2_MOCK_PORT.
// Выход: <out>/sessions-parallel.json
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require2 = createRequire('/home/an/Sources/ClaudeCodeServer-chat-perf-w2/frontend/package.json');
const signalR = require2('@microsoft/signalr');

const BASE = process.env.CPW2_BASE_URL || 'http://127.0.0.1:5698';
const TOKEN = process.env.CPW2_TOKEN || '';
const OUT = process.env.CPW2_OUT || '.';
const SESSIONS = Number(process.env.CPW2_SESSIONS || 3);
const TURNS = Number(process.env.CPW2_TURNS || 4);
const MOCK_PORT = Number(process.env.CPW2_MOCK_PORT || 18150);
const MAX_TOOL_USES = Number(process.env.CPW2_MOCK_TOOLUSES || 10);

fs.mkdirSync(OUT, { recursive: true });

// ── мок-движок: каждый запрос /v1/messages отдаёт пачку tool_use ────────────
let cycles = 0;
function sse(res, final) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', 'Transfer-Encoding': 'chunked' });
  const send = (ev, data) => res.write(`event: ${ev}\ndata: ${JSON.stringify(data)}\n\n`);
  send('message_start', { type: 'message_start', message: { id: `mock-${Date.now()}`, type: 'message', role: 'assistant', model: 'perf-mock', usage: { input_tokens: 100, output_tokens: 40 } } });
  if (final) {
    send('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: 'M2 сессия завершена.' } });
    send('content_block_stop', { type: 'content_block_stop', index: 0 });
    send('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 40 } });
  } else {
    send('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: `toolu_par_${cycles}`, name: 'TodoWrite', input: { todos: [{ content: 'M2 параллельно', status: 'in_progress', activeForm: 'M2 параллельно' }] } } });
    send('content_block_stop', { type: 'content_block_stop', index: 0 });
    send('message_delta', { type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 40 } });
  }
  send('message_stop', { type: 'message_stop' });
  res.end();
}
const mock = http.createServer((req, res) => {
  if (req.url.startsWith('/v1/messages')) {
    cycles += 1;
    if (cycles % (MAX_TOOL_USES + 1) === 0) { sse(res, true); return; }
    sse(res, false);
    return;
  }
  res.writeHead(404).end();
});
await new Promise(r => mock.listen(MOCK_PORT, '127.0.0.1', r));

async function rest(method, p, body) {
  const r = await fetch(BASE + p, {
    method,
    headers: { Authorization: 'Bearer ' + TOKEN, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await r.text();
  try { return { status: r.status, data: text ? JSON.parse(text) : null }; } catch { return { status: r.status, data: null }; }
}

// ── клиент на чат: свой SignalR-коннект, своя пачка ходов ───────────────────
async function runChat(name) {
  const created = await rest('POST', '/api/chats', { mode: 'auto', name });
  const chatId = created.data.id;
  await rest('PUT', `/api/chats/${chatId}`, { model: 'perf-mock' });

  const conn = new signalR.HubConnectionBuilder()
    .withUrl(`${BASE}/hubs/session`, { accessTokenFactory: () => TOKEN })
    .configureLogging(signalR.LogLevel.Error)
    .build();
  const statuses = [];
  conn.on('message', m => { if (m?.type === 'status_changed' && m.sessionId === chatId) statuses.push(m.status); });
  await conn.start();
  await conn.invoke('JoinSession', chatId);

  const t0 = Date.now();
  for (let i = 0; i < TURNS; i++) {
    const before = statuses.length;
    await conn.invoke('SendMessage', chatId, `M2 параллельная сессия ${name} ход ${i + 1}`, [], null, false);
    const deadline = Date.now() + 120_000;
    while (statuses.length === before && Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 150));
    }
  }
  await conn.stop();
  return { chatId, name, wallMs: Date.now() - t0, turns: TURNS, terminalStatuses: statuses.slice(-TURNS) };
}

const t0 = Date.now();
const results = await Promise.allSettled(
  Array.from({ length: SESSIONS }, (_, i) => runChat(`M2 параллельная ${i + 1}`)),
);
const wall = Date.now() - t0;

const report = {
  base: BASE, sessions: SESSIONS, turnsPerChat: TURNS,
  wallMs: wall,
  chats: results.map((r, i) => r.status === 'fulfilled'
    ? { ok: true, ...r.value }
    : { ok: false, index: i, error: String(r.reason).slice(0, 300) }),
};
fs.writeFileSync(path.join(OUT, 'sessions-parallel.json'), JSON.stringify(report, null, 1));
console.log(JSON.stringify(report));
mock.close();
process.exit(0);
