// Мок-движок для QA-7 (детский режим, kids-w4): Anthropic-совместимый /v1/messages на :18111,
// нужен одной успешной веткой сценария «отказ → успешный ход → новый сбой» (К9g-д2, обратная
// сторона инварианта): успешный ход разрывает блок отказа, и сбой следующего хода получает
// общую плашку. Настоящий движок (:18021) в момент приёмки опущен, поднимать прод-движок —
// не решение QA. Управление: POST /mock/off | /mock/on — после /off мок отвечает на
// /v1/messages HTTP 400 (CLI не ретраит 4xx — ход падает сразу, это и есть «любой сбой»).
// Скрипт служебный (для прогона), в продукт не идёт; лежит рядом со спеком.
//
// Г35 (Вера): адрес движка проверяется ИЗ ПЕСОЧНИЦЫ — ход ребёнка-`container` идёт внутри
// cc-sandbox, где 127.0.0.1 — сам контейнер. Поэтому мок слушает 0.0.0.0, а журнал запросов
// помнит адрес источника: по нему видно, что ход пришёл из контейнера (172.17.0.x), а не с
// хоста (127.0.0.1). Управление моком с ХОСТА (127.0.0.1:18111) и адрес провайдера для CLI
// (172.17.0.1:18111) — разные вещи, их не смешивают.
//
// Управление (всё на хосте, адрес мока — 127.0.0.1:18111):
//   POST /mock/off | /mock/on        — мок отвечает 400 / отвечает нормально;
//   POST /mock/delay {ms}             — задержать ответ /v1/messages на ms;
//   POST /mock/hold {on:true}         — ответ /v1/messages УДЕРЖИВАЕТСЯ до отпускания;
//   POST /mock/release                — отпустить удержанные ответы;
//   POST /mock/text {text}            — задать фразу ответа (для отрицательной пробы М35);
//   GET  /mock/state                  — off/delayMs/hold/text;
//   GET  /mock/log                    — журнал запросов (путь, модель, адрес источника).

import http from 'node:http';

const PORT = Number(process.env.QA7_MOCK_PORT || 18111);
let off = false;
// Задержка ответа (QA-Г32: смена маршрута ПЕРЕД концом хода — нужен измеримый идущий ход).
// POST /mock/delay {ms} — задержать ответ /v1/messages на ms; по умолчанию 0.
let delayMs = 0;
// Удержание ответа (QA-Г35): ответ /v1/messages не уходит, пока hold включён. Отпускается
// POST /mock/release. Это «окно под идущим ходом» без гонки с паузой.
let hold = false;
// Фраза ответа: по умолчанию как раньше; POST /mock/text меняет её (отрицательная проба М35).
let replyText = 'Считаем вместе. 2+2=4.';
// Журнал запросов: видно, кто и когда стучался (адрес источника отличает песочницу от хоста).
const requests = [];
// Удержанные ответы: ждут отпускания.
let pending = [];

function sse(res, model, text) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    'Transfer-Encoding': 'chunked',
  });
  const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  const id = `mock-${Date.now()}`;
  send('message_start', {
    type: 'message_start',
    message: { id, type: 'message', role: 'assistant', model, usage: { input_tokens: 120, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 12 } },
  });
  send('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
  send('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } });
  send('content_block_stop', { type: 'content_block_stop', index: 0 });
  send('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 12 } });
  send('message_stop', { type: 'message_stop' });
  res.end();
}

// Ответить (или удержать) одним вызовом: текст ответа — текущий replyText.
function respond(res, model) {
  const text = replyText;
  if (hold) { pending.push(() => sse(res, model, text)); return; }
  if (delayMs > 0) { setTimeout(() => sse(res, model, text), delayMs); return; }
  sse(res, model, text);
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${PORT}`);
  const path = url.pathname;
  const remote = req.socket.remoteAddress ?? '';
  console.log(`QA7-MOCK ${req.method} ${req.url} from ${remote}`);

  if (req.method === 'POST' && (path === '/mock/off' || path === '/mock/on')) {
    off = path === '/mock/off';
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ off }));
    return;
  }
  if (req.method === 'GET' && path === '/mock/state') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ off, delayMs, hold, text: replyText, pending: pending.length }));
    return;
  }
  if (req.method === 'GET' && path === '/mock/log') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ requests }));
    return;
  }
  if (req.method === 'POST' && path === '/mock/release') {
    const ready = pending;
    pending = [];
    for (const flush of ready) flush();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ released: ready.length }));
    return;
  }
  if (req.method === 'POST' && path === '/mock/delay') {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      try { delayMs = Math.max(0, Number(JSON.parse(body || '{}').ms) || 0); } catch { /* не важно */ }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ delayMs }));
    });
    return;
  }
  if (req.method === 'POST' && path === '/mock/hold') {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      let on = true;
      try { on = JSON.parse(body || '{}').on !== false; } catch { /* не важно */ }
      hold = on;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ hold, pending: pending.length }));
    });
    return;
  }
  if (req.method === 'POST' && path === '/mock/text') {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      try {
        const parsed = JSON.parse(body || '{}');
        if (typeof parsed.text === 'string') replyText = parsed.text;
      } catch { /* не важно */ }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ text: replyText }));
    });
    return;
  }

  if (req.method === 'POST' && path === '/v1/messages/count_tokens') {
    requests.push({ path, method: req.method, model: null, remote, at: Date.now() });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ input_tokens: 120 }));
    return;
  }

  if (req.method === 'POST' && path === '/v1/messages') {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      let model = 'kids-cloud-1';
      try { model = JSON.parse(body || '{}').model || model; } catch { /* тело не важно для мока */ }
      requests.push({ path, method: req.method, model, remote, at: Date.now() });
      if (off) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'mock engine is down (QA-7 switch)' } }));
        return;
      }
      respond(res, model);
    });
    return;
  }

  if (req.method === 'GET' && path === '/v1/models') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ data: [{ id: 'kids-cloud-1', display_name: 'Мок QA-7', type: 'model' }] }));
    return;
  }

  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: 'not found' }));
});

// 0.0.0.0: ход ребёнка живёт в песочнице (cc-sandbox, bridge) — 127.0.0.1 контейнера это сам
// контейнер; достать мока CLI может только по адресу хоста (172.17.0.1 или host.docker.internal).
server.listen(PORT, '0.0.0.0', () => console.log(`QA7-MOCK up on :${PORT}`));
process.on('SIGTERM', () => { server.close(); process.exit(0); });
