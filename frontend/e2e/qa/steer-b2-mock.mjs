// Мок Anthropic-совместимого движка для приёмки QA-B2 (уточнение в идущий ход).
// Стенд ходит в него провайдером qa-mock (appsettings.Local.json ветки), поэтому ход —
// настоящий claude CLI, а ответ модели — этот мок. Скрипт служебный, в продукт не идёт;
// лежит рядом со спеком, как и прочие QA-моки.
//
// Зачем именно так: окно «идёт ход» нужно детерминированное. Мок держит ровно N следующих
// ответов /v1/messages (POST /mock/hold {next:N}) до POST /mock/release; журнал запросов
// помнит тексты user-сообщений каждого запроса — по нему видно, что уточнение ушло в
// СЛЕДУЮЩИЙ запрос того же хода (а не стало новым).
//
// Управление (с хоста, 127.0.0.1:18131):
//   POST /mock/hold {next:N}  — удержать следующие N ответов (по умолчанию 1);
//   POST /mock/release        — отпустить удержанные ответы;
//   POST /mock/text {text}    — текст ответа модели по умолчанию;
//   POST /mock/tool {name}    — следующий неудержанный ответ вернёт tool_use с этим именем
//                               (карточка разрешения CLI: ExitPlanMode и т.п.);
//   GET  /mock/state          — holdRemaining/pending/text/tool;
//   GET  /mock/log            — журнал: {requests:[{path, model, held, texts, at}]}.

import http from 'node:http';

const PORT = Number(process.env.STEER_B2_MOCK_PORT || 18131);
// Правила удержания: [{contains, remaining}]. Удержание привязано к содержимому, потому что
// фоновые one-shot ходы стенда (сводки, теги) тоже ходят в этот движок: счётчик «следующие N»
// они бы съели. Правил может быть несколько одновременно — в сценарии два-три живых хода
// (адресат и чат-отправитель) держатся в одном окне.
let holdRules = [];
let pending = [];
let replyText = 'Готово: считаю чётные числа.';
let toolName = null;
const requests = [];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function sseHead(res) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    'Transfer-Encoding': 'chunked',
  });
}

function openMessage(res, model) {
  const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  send('message_start', {
    type: 'message_start',
    message: {
      id: `mock-${Date.now()}`,
      type: 'message',
      role: 'assistant',
      model,
      usage: { input_tokens: 120, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 16 },
    },
  });
  return send;
}

async function sseText(res, model, text) {
  sseHead(res);
  const send = openMessage(res, model);
  send('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
  for (const part of text.match(/.{1,16}/gs) || []) {
    send('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: part } });
    await sleep(60);
  }
  send('content_block_stop', { type: 'content_block_stop', index: 0 });
  send('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 16 } });
  send('message_stop', { type: 'message_stop' });
  res.end();
}

function sseTool(res, model, name) {
  sseHead(res);
  const send = openMessage(res, model);
  send('content_block_start', {
    type: 'content_block_start', index: 0,
    content_block: { type: 'tool_use', id: `toolu_mock_${Date.now()}`, name, input: {} },
  });
  send('content_block_delta', {
    type: 'content_block_delta', index: 0,
    delta: { type: 'input_json_delta', partial_json: JSON.stringify({ plan: 'QA-B2 план проверки' }) },
  });
  send('content_block_stop', { type: 'content_block_stop', index: 0 });
  send('message_delta', { type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 16 } });
  send('message_stop', { type: 'message_stop' });
  res.end();
}

// Тексты пользовательских сообщений запроса: по ним проверяется, что уточнение доехало
// до модели в том же ходе. Тело Anthropic /v1/messages: {messages:[{role,content}]}.
function collectUserTexts(body) {
  const out = [];
  try {
    const parsed = JSON.parse(body || '{}');
    for (const m of parsed.messages || []) {
      if (!m || m.role !== 'user') continue;
      if (typeof m.content === 'string') out.push(m.content);
      else if (Array.isArray(m.content))
        for (const b of m.content) if (b && b.type === 'text' && typeof b.text === 'string') out.push(b.text);
    }
  } catch { /* тело не JSON — журналу достаточно пустого списка */ }
  return out;
}

function respond(res, model, held) {
  const tool = toolName;
  toolName = null;
  const send = () => (tool ? sseTool(res, model, tool) : sseText(res, model, replyText));
  if (held) pending.push(send);
  else send();
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${PORT}`);
  const path = url.pathname;

  if (req.method === 'POST' && path === '/mock/hold') {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      let next = 1;
      let on = true;
      let contains = null;
      try {
        const parsed = JSON.parse(body || '{}');
        if (typeof parsed.next === 'number') next = Math.max(0, parsed.next);
        if (parsed.on === false) on = false;
        if (typeof parsed.contains === 'string' && parsed.contains) contains = parsed.contains;
      } catch { /* дефолт */ }
      if (!on) holdRules = [];
      else if (next > 0) holdRules.push({ contains, remaining: next });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ holdRules, pending: pending.length }));
    });
    return;
  }
  if (req.method === 'POST' && path === '/mock/release') {
    const ready = pending;
    pending = [];
    for (const flush of ready) flush();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ released: ready.length, holdRules }));
    return;
  }
  if (req.method === 'POST' && path === '/mock/text') {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      try { const p = JSON.parse(body || '{}'); if (typeof p.text === 'string') replyText = p.text; } catch { /* */ }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ text: replyText }));
    });
    return;
  }
  if (req.method === 'POST' && path === '/mock/tool') {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      try { const p = JSON.parse(body || '{}'); toolName = typeof p.name === 'string' && p.name ? p.name : null; } catch { toolName = null; }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ tool: toolName }));
    });
    return;
  }
  if (req.method === 'GET' && path === '/mock/state') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ holdRules, pending: pending.length, text: replyText, tool: toolName }));
    return;
  }
  if (req.method === 'GET' && path === '/mock/log') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ requests }));
    return;
  }
  if (req.method === 'POST' && path.endsWith('/count_tokens')) {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ input_tokens: 120 }));
    return;
  }
  if (req.method === 'POST' && path.endsWith('/messages')) {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      let model = 'qa-mock-model';
      try { model = JSON.parse(body || '{}').model || model; } catch { /* */ }
      const texts = collectUserTexts(body);
      // Последнее user-сообщение запроса — та реплика, которой этот запрос поднят.
      const last = texts.length > 0 ? texts[texts.length - 1] : '';
      let held = false;
      for (const rule of holdRules) {
        if (rule.remaining <= 0) continue;
        if (rule.contains && !texts.some((t) => t.includes(rule.contains))) continue;
        held = true;
        rule.remaining--;
        break;
      }
      holdRules = holdRules.filter((r) => r.remaining > 0);
      requests.push({ path, model, held, texts, last, at: Date.now() });
      respond(res, model, held);
    });
    return;
  }
  if (req.method === 'GET' && path === '/v1/models') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ data: [{ id: 'qa-mock-model', display_name: 'QA-B2 Mock', type: 'model' }] }));
    return;
  }
  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: 'not found' }));
});

server.listen(PORT, '0.0.0.0', () => console.log(`STEER-B2-MOCK on :${PORT}`));
process.on('SIGTERM', () => { server.close(); process.exit(0); });
