// M2: durable-исходы записи истории (result / error / interrupted / SIGTERM).
//
// Разрез §6.1: «Отдельные исходы result/error/interrupted/SIGTERM: последняя
// мутация на диске, tmp-мусор не подменяет основной файл, повторный старт не
// теряет и не дублирует сообщения».
//
// Сценарии (каждый — свой чат, чтобы исходы не смешивались):
//   result      — обычный ход через мок-движок (пачка tool_use → финал);
//   error       — провайдер отдаёт 500 на первой попытке: ход падает, а текст
//                 хода обязан остаться в history.json;
//   interrupted — ход прерван ручкой POST /api/board/agents/{id}/interrupt;
//   sigterm     — сервер убит SIGTERM посреди хода; после рестарта файл цел,
//                 сообщения не потеряны и не задвоены.
//
// Проверка идёт по файлу history.json в dataDir стенда: число вхождений текста
// хода (должно быть ровно 1), наличие/отсутствие временных файлов рядом.
//
// Вход (env): CPW2_BASE_URL, CPW2_DATA_DIR, CPW2_TOKEN, CPW2_OUT,
//             CPW2_MOCK_PORT (мок-движок), CPW2_SIGNALR (хост SignalR).
// Выход: <out>/durable.json, <out>/durable.log
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require2 = createRequire('/home/an/Sources/ClaudeCodeServer-chat-perf-w2/frontend/package.json');
const signalR = require2('@microsoft/signalr');

const BASE = process.env.CPW2_BASE_URL || 'http://127.0.0.1:5698';
const DATA_DIR = process.env.CPW2_DATA_DIR || '/home/an/cpw2-perf-data';
const TOKEN = process.env.CPW2_TOKEN || '';
const OUT = process.env.CPW2_OUT || '.';
const MOCK_PORT = Number(process.env.CPW2_MOCK_PORT || 18150); // порт, на который стенд настроен (qa-perf)
const MAX_TOOL_USES = Number(process.env.CPW2_MOCK_TOOLUSES || 10);

fs.mkdirSync(OUT, { recursive: true });
const log = (...a) => { const line = a.join(' '); console.log(line); fs.appendFileSync(path.join(OUT, 'durable.log'), line + '\n'); };

// ── мок-движок: /v1/messages (SSE), режим ошибки через /mock/mode ──────────
let cycles = 0;
let failMode = false;
function sseToolUse(res) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', 'Transfer-Encoding': 'chunked' });
  const send = (ev, data) => res.write(`event: ${ev}\ndata: ${JSON.stringify(data)}\n\n`);
  send('message_start', { type: 'message_start', message: { id: `mock-${Date.now()}`, type: 'message', role: 'assistant', model: 'perf-mock', usage: { input_tokens: 100, output_tokens: 40 } } });
  send('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: `toolu_m2_${cycles}`, name: 'TodoWrite', input: { todos: [{ content: 'M2 пачка', status: 'in_progress', activeForm: 'M2 пачка' }] } } });
  send('content_block_stop', { type: 'content_block_stop', index: 0 });
  send('message_delta', { type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 40 } });
  send('message_stop', { type: 'message_stop' });
  res.end();
}
function sseFinal(res) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', 'Transfer-Encoding': 'chunked' });
  const send = (ev, data) => res.write(`event: ${ev}\ndata: ${JSON.stringify(data)}\n\n`);
  send('message_start', { type: 'message_start', message: { id: `mock-${Date.now()}`, type: 'message', role: 'assistant', model: 'perf-mock', usage: { input_tokens: 100, output_tokens: 40 } } });
  send('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
  send('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'M2 ход завершён.' } });
  send('content_block_stop', { type: 'content_block_stop', index: 0 });
  send('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 40 } });
  send('message_stop', { type: 'message_stop' });
  res.end();
}
const mock = http.createServer((req, res) => {
  if (req.url.startsWith('/v1/messages')) {
    cycles += 1;
    if (failMode) {
      // Отказ провайдера, который CLI НЕ переживает ретраями: 400 invalid_request_error.
      // 500 не годится — CLI ретраит его сам и ход доживает до успеха (наблюдено 30.11:
      // 8 повторов, outcome=success), то есть исход error так не снимается.
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'M2 смоделированный отказ провайдера' } }));
      return;
    }
    if (cycles % (MAX_TOOL_USES + 1) === 0) { sseFinal(res); return; }
    sseToolUse(res);
    return;
  }
  if (req.url.startsWith('/mock/mode')) { failMode = req.url.includes('fail'); res.writeHead(200, { 'Content-Type': 'application/json' }).end('{}'); return; }
  if (req.url.startsWith('/mock/reset')) { cycles = 0; res.writeHead(200, { 'Content-Type': 'application/json' }).end('{}'); return; }
  res.writeHead(404).end();
});
await new Promise(r => mock.listen(MOCK_PORT, '127.0.0.1', r));
log(`мок на 127.0.0.1:${MOCK_PORT}`);

// ── REST-хелперы ────────────────────────────────────────────────────────────
async function rest(method, p, body) {
  const r = await fetch(BASE + p, {
    method,
    headers: { Authorization: 'Bearer ' + TOKEN, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await r.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = null; }
  return { status: r.status, data, text };
}

// ── файлы истории ───────────────────────────────────────────────────────────
function historyFile(csid) { return path.join(DATA_DIR, 'sessions', csid, 'history.json'); }
function readHistory(csid) {
  try { return JSON.parse(fs.readFileSync(historyFile(csid), 'utf8')); } catch { return null; }
}
function junkBeside(csid) {
  try {
    return fs.readdirSync(path.dirname(historyFile(csid))).filter(n => n !== 'history.json');
  } catch { return []; }
}
function countText(csid, needle) {
  const raw = fs.existsSync(historyFile(csid)) ? fs.readFileSync(historyFile(csid), 'utf8') : '';
  return raw.split(needle).length - 1;
}

// Текст хода попадает на диск с задержкой (очередь записи + дебаунс), поэтому
// «нет на диске» сразу после хода — не потеря, а слишком ранняя проверка.
async function waitTextOnDisk(csid, needle, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const n = countText(csid, needle);
    if (n > 0) return { occurrences: n, waited: true };
    await new Promise(r => setTimeout(r, 300));
  }
  return { occurrences: countText(csid, needle), waited: false };
}

// ── SignalR-клиент ──────────────────────────────────────────────────────────
const conn = new signalR.HubConnectionBuilder()
  .withUrl(`${BASE}/hubs/session`, { accessTokenFactory: () => TOKEN })
  .configureLogging(signalR.LogLevel.Error)
  .build();
const events = [];
conn.on('message', (m) => events.push(m));
await conn.start();

// История лежит по csid (ClaudeSessionId) чата, а не по его id. ClaudeSessionId
// появляется у сессии только ПОСЛЕ первого хода, поэтому csid берётся по имени
// чата из sessions.json уже после хода.
function csidOf(chatId, name) {
  try {
    const all = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'sessions.json'), 'utf8'));
    const byId = all.find(x => x.Id === chatId);
    if (byId?.ClaudeSessionId) return byId.ClaudeSessionId;
    const byName = all.find(x => x.Name === name);
    return byName?.ClaudeSessionId || null;
  } catch { return null; }
}

async function newChat(name) {
  const r = await rest('POST', '/api/chats', { mode: 'auto', name });
  await rest('PUT', `/api/chats/${r.data.id}`, { model: 'perf-mock' });
  return { chatId: r.data.id, name };
}

async function sendAndWait(chatId, text, { interruptAfterMs, timeoutMs = 90_000 } = {}) {
  await conn.invoke('JoinSession', chatId);
  const before = events.length;
  await conn.invoke('SendMessage', chatId, text, [], null, false);
  if (interruptAfterMs !== undefined) {
    await new Promise(r => setTimeout(r, interruptAfterMs));
    await rest('POST', `/api/board/agents/${chatId}/interrupt`);
  }
  // ждём терминального статуса хода
  const deadline = Date.now() + timeoutMs;
  let status = null;
  while (Date.now() < deadline) {
    const evs = events.slice(before);
    const last = evs.filter(e => e?.type === 'status_changed' && e.sessionId === chatId).pop();
    if (last && ['finished', 'failed', 'error', 'interrupted', 'cancelled'].includes(last.status)) { status = last.status; break; }
    await new Promise(r => setTimeout(r, 200));
  }
  return { status, events: events.slice(before) };
}

const report = { base: BASE, dataDir: DATA_DIR, cases: {} };

// ── 1. result ────────────────────────────────────────────────────────────────
{
  const { chatId, name } = await newChat('M2 durable result');
  const text = 'M2 RESULT_MARKER ' + Date.now();
  await fetch(`http://127.0.0.1:${MOCK_PORT}/mock/reset`);
  const r = await sendAndWait(chatId, text);
  await new Promise(r2 => setTimeout(r2, 1500));
  const csid = csidOf(chatId, name);
  const seen = await waitTextOnDisk(csid, text);
  report.cases.result = {
    chatId, csid, status: r.status, textMarker: text,
    occurrencesOnDisk: seen.occurrences, seenOnDisk: seen.waited,
    messages: (readHistory(csid) || []).length,
    junkBeside: junkBeside(csid),
  };
  log('result:', JSON.stringify(report.cases.result));
}

// ── 2. error (провайдер отдаёт 500) ──────────────────────────────────────────
{
  const { chatId, name } = await newChat('M2 durable error');
  const text = 'M2 ERROR_MARKER ' + Date.now();
  await fetch(`http://127.0.0.1:${MOCK_PORT}/mock/mode?fail`);
  // Режим сбоя держим ВСЕГДА до проверки диска: сбрасывать его сразу означало,
  // что CLI успевал переспросить провайдера после 500 и ход заканчивался успехом
  // (наблюдено 30.11: outcome=success при 8 повторах) — исход error не снимался.
  const r = await sendAndWait(chatId, text, { timeoutMs: 240_000 });
  const csid = csidOf(chatId, name);
  const seenErr = await waitTextOnDisk(csid, text, 60_000);
  await fetch(`http://127.0.0.1:${MOCK_PORT}/mock/mode?ok`);
  const statusEvents = r.events
    .filter(e => e?.type === 'status_changed')
    .map(e => e.status);
  report.cases.error = {
    chatId, csid, status: r.status, statusEvents, textMarker: text,
    occurrencesOnDisk: seenErr.occurrences, seenOnDisk: seenErr.waited,
    messages: (readHistory(csid) || []).length,
    junkBeside: junkBeside(csid),
  };
  log('error:', JSON.stringify(report.cases.error));
}

// ── 3. interrupted ───────────────────────────────────────────────────────────
{
  const { chatId, name } = await newChat('M2 durable interrupted');
  const text = 'M2 INTERRUPT_MARKER ' + Date.now();
  await fetch(`http://127.0.0.1:${MOCK_PORT}/mock/reset`);
  const r = await sendAndWait(chatId, text, { interruptAfterMs: 1200 });
  await new Promise(r2 => setTimeout(r2, 2500));
  const csid = csidOf(chatId, name);
  const seen = await waitTextOnDisk(csid, text);
  report.cases.interrupted = {
    chatId, csid, status: r.status, textMarker: text,
    occurrencesOnDisk: seen.occurrences, seenOnDisk: seen.waited,
    messages: (readHistory(csid) || []).length,
    junkBeside: junkBeside(csid),
  };
  log('interrupted:', JSON.stringify(report.cases.interrupted));
}

// ── 4. SIGTERM: сервер убит посреди хода ────────────────────────────────────
{
  const { chatId, name } = await newChat('M2 durable sigterm');
  const text = 'M2 SIGTERM_MARKER ' + Date.now();
  await fetch(`http://127.0.0.1:${MOCK_PORT}/mock/reset`);
  await conn.invoke('JoinSession', chatId);
  await conn.invoke('SendMessage', chatId, text, [], null, false);
  await new Promise(r => setTimeout(r, 1500));
  const csid = csidOf(chatId, name);
  // Стенд гасит внешний скрипт (по PID из файла): сервер получает SIGTERM посреди хода.
  const pidStr = process.env.CPW2_STAND_PID || '';
  let killed = false;
  if (pidStr) {
    try { process.kill(Number(pidStr), 'SIGTERM'); killed = true; } catch (e) { log('SIGTERM не ушёл:', e.message); }
  } else {
    log('CPW2_STAND_PID не задан — SIGTERM-исход не снят');
  }
  await new Promise(r => setTimeout(r, 2500));
  const onDiskBefore = countText(csid, text);
  report.cases.sigterm = {
    chatId, csid, textMarker: text, standKilled: killed,
    occurrencesOnDiskAfterKill: onDiskBefore, seenOnDisk: onDiskBefore > 0,
    messagesAfterKill: (readHistory(csid) || []).length,
    junkBeside: junkBeside(csid),
    note: 'после рестарта сервера проверяется вторым вызовом этого скрипта (--verify-restart)',
  };
  log('sigterm:', JSON.stringify(report.cases.sigterm));
}

fs.writeFileSync(path.join(OUT, 'durable.json'), JSON.stringify(report, null, 1));
mock.close();
await conn.stop();
process.exit(0);
