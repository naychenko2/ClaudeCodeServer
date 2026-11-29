// CP2-00: мок-движок замера записи — Anthropic-совместимый /v1/messages на :18150.
// Отвечает фиксированной пачкой tool_use (TodoWrite, дельты без пауз): CLI исполняет
// инструмент, шлёт tool_result, цикл повторяется до финального end_turn — управляемая
// пачка tool_result в ходe. env: MOCK_PORT (18150), MOCK_TOOLUSES (10).
import http from 'node:http';

const PORT = Number(process.env.MOCK_PORT || 18150);
let toolUsesPerTurn = Number(process.env.MOCK_TOOLUSES || 10);
let cycles = 0;
const requestsLog = [];

// SSE-ответ: tool_use-блок TodoWrite. CLI исполняет его и шлёт следующий запрос с
// tool_result — счётчик циклов у мока считает каждый такой повтор.
function sseToolUse(res, model) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', 'Transfer-Encoding': 'chunked' });
  const send = (ev, data) => res.write(`event: ${ev}\ndata: ${JSON.stringify(data)}\n\n`);
  send('message_start', { type: 'message_start', message: { id: `mock-${Date.now()}`, type: 'message', role: 'assistant', model, usage: { input_tokens: 100, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 40 } } });
  send('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: `toolu_perf_${cycles}`, name: 'TodoWrite', input: { todos: [{ content: 'CP2-00 пачка', status: 'in_progress', activeForm: 'CP2-00 пачка' }] } } });
  send('content_block_stop', { type: 'content_block_stop', index: 0 });
  send('message_delta', { type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 40 } });
  send('message_stop', { type: 'message_stop' });
  res.end();
}

// Финальный текст: конец пачки, ход завершается.
function sseFinal(res, model) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', 'Transfer-Encoding': 'chunked' });
  const send = (ev, data) => res.write(`event: ${ev}\ndata: ${JSON.stringify(data)}\n\n`);
  send('message_start', { type: 'message_start', message: { id: `mock-${Date.now()}`, type: 'message', role: 'assistant', model, usage: { input_tokens: 100, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 40 } } });
  send('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
  send('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'CP2-00 пачка завершена.' } });
  send('content_block_stop', { type: 'content_block_stop', index: 0 });
  send('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 40 } });
  send('message_stop', { type: 'message_stop' });
  res.end();
}

// HTTP-сервер: /v1/messages — цикл tool_use; /mock/reset — обнулить счётчик; /mock/log — журнал.
const server = http.createServer((req, res) => {
  if (req.url.startsWith('/v1/messages')) {
    requestsLog.push(Date.now());
    cycles += 1;
    // Каждый (toolUsesPerTurn+1)-й вызов — финал хода: N tool_use = N tool_result.
    if (cycles % (toolUsesPerTurn + 1) === 0) { sseFinal(res, 'perf-mock'); return; }
    sseToolUse(res, 'perf-mock');
    return;
  }
  if (req.url.startsWith('/mock/reset')) {
    cycles = 0;
    requestsLog.length = 0;
    res.writeHead(200, { 'Content-Type': 'application/json' }).end('{}');
    return;
  }
  if (req.url.startsWith('/mock/log')) {
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ cycles, requests: requestsLog.length }));
    return;
  }
  res.writeHead(404).end();
});

server.listen(PORT, '127.0.0.1', () => console.log(`perf-mock на 127.0.0.1:${PORT}, toolUses/ход=${toolUsesPerTurn}`));