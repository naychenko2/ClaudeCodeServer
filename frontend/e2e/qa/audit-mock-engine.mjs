// Мок-движок для аудита экрана чата: Anthropic-совместимый /v1/messages на :18111.
// Нужен, чтобы увидеть на живом стенде настоящий ход CLI: стрим текста, карточку tool_use
// (TodoWrite) и карточку завершения хода. Настоящий провайдер на стенде не отвечает
// (OAuth CLI протух), поэтому в ход идёт подставной эндпоинт.
// Управление: POST /mock/hold {on:true} — удержать ответ (окно «идущего хода»),
// POST /mock/release — отпустить, POST /mock/text {text} — задать финальный текст,
// GET /mock/log — журнал запросов.

import http from 'node:http';

const PORT = Number(process.env.AUDIT_MOCK_PORT || 18111);
let hold = false;
let pending = [];
let finalText = 'Готово: в корне проекта два файла — CLAUDE.md и README.md.';
let toolPath = '/tmp/qa-audit-readme.md';
const requests = [];

async function sseText(res, model, text) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    'Transfer-Encoding': 'chunked',
  });
  const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  const id = `mock-${Date.now()}`;
  send('message_start', {
    type: 'message_start',
    message: { id, type: 'message', role: 'assistant', model, usage: { input_tokens: 100, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 40 } },
  });
  send('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
  for (const part of text.match(/.{1,18}/gs) || []) {
    send('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: part } });
    await sleep(250);
  }
  send('content_block_stop', { type: 'content_block_stop', index: 0 });
  send('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 40 } });
  send('message_stop', { type: 'message_stop' });
  res.end();
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function sse(res, model, stopReason = 'tool_use') {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    'Transfer-Encoding': 'chunked',
  });
  const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  const id = `mock-${Date.now()}`;
  send('message_start', {
    type: 'message_start',
    message: { id, type: 'message', role: 'assistant', model, usage: { input_tokens: 100, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 40 } },
  });

  // 1) текст до инструмента — видно «стрим текста»
  send('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
  const chunks = ['Смотрю ', 'корень ', 'проекта…'];
  for (const c of chunks) {
    send('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: c } });
    await sleep(400);
  }
  send('content_block_stop', { type: 'content_block_stop', index: 0 });

  // 2) вызов инструмента Read — из него frontend рисует карточку инструмента
  send('content_block_start', { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'toolu_audit_0', name: 'Read', input: {} } });
  send('content_block_delta', { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: JSON.stringify({ file_path: toolPath }) } });
  send('content_block_stop', { type: 'content_block_stop', index: 1 });

  // 3) вызов инструмента TodoWrite — из него frontend рисует карточку плана
  send('content_block_start', { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'toolu_audit_1', name: 'TodoWrite', input: {} } });
  const todos = {
    todos: [
      { content: 'Открыть корень проекта', status: 'completed', activeForm: 'Открываю корень проекта' },
      { content: 'Выбрать два файла для перечисления', status: 'completed', activeForm: 'Выбираю два файла' },
    ],
  };
  send('content_block_delta', { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: JSON.stringify(todos) } });
  send('content_block_stop', { type: 'content_block_stop', index: 1 });

  // 3) финальный текст после инструмента
  send('content_block_start', { type: 'content_block_start', index: 2, content_block: { type: 'text', text: '' } });
  send('content_block_delta', { type: 'content_block_delta', index: 2, delta: { type: 'text_delta', text: finalText } });
  send('content_block_stop', { type: 'content_block_stop', index: 2 });

  send('message_delta', { type: 'message_delta', delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: 40 } });
  send('message_stop', { type: 'message_stop' });
  res.end();
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname === '/mock/hold') {
    let body = '';
    for await (const c of req) body += c;
    hold = JSON.parse(body || '{}').on !== false;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ hold }));
    return;
  }
  if (url.pathname === '/mock/release') {
    const waiting = pending.splice(0);
    for (const r of waiting) r();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ released: waiting.length }));
    return;
  }
  if (url.pathname === '/mock/text') {
    let body = '';
    for await (const c of req) body += c;
    finalText = JSON.parse(body || '{}').text ?? finalText;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ text: finalText }));
    return;
  }
  if (url.pathname === '/mock/path') {
    let body = '';
    for await (const c of req) body += c;
    toolPath = JSON.parse(body || '{}').path ?? toolPath;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ path: toolPath }));
    return;
  }
  if (url.pathname === '/mock/log') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(requests));
    return;
  }
  if (url.pathname.endsWith('/count_tokens')) {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ input_tokens: 100 }));
    return;
  }
  if (req.method === 'POST' && url.pathname.endsWith('/messages')) {
    let body = '';
    for await (const c of req) body += c;
    let model = 'mock-model';
    try { model = JSON.parse(body || '{}').model ?? model; } catch { /* пустое тело */ }
    requests.push({ path: url.pathname, model, at: new Date().toISOString(), withToolResult: body.includes('tool_result') });
    if (hold) {
      await new Promise(resolve => pending.push(resolve));
    }
    // Второй запрос (CLI прислал результат инструмента) — отвечаем только текстом,
    // иначе CLI зациклится на одном и том же вызове TodoWrite.
    if (body.includes('tool_result')) {
      await sseText(res, model, finalText);
      return;
    }
    await sse(res, model);
    return;
  }
  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: 'not found' }));
});

server.listen(PORT, '0.0.0.0', () => console.log(`audit mock engine on :${PORT}`));
