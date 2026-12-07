// Мок-движок для приёмки знакомства (онбординга): Anthropic-совместимый /v1/messages.
// Нужен, чтобы прогнать интервью до конца без OAuth CLI: мок сам «ведёт интервью» и
// просит CLI вызвать продуктовые MCP-инструменты персон (personas_update /
// personas_create / personas_set_default) — их исполняет настоящий бэкенд-стенд,
// поэтому правка персоны, назначение дефолта и событие onboarding_completed
// происходят по-настоящему.
//
// КАК ПРИХОДИТ ТЕЛО (проверено на стенде 07.12.2026):
//   • CLI (--resume) шлёт ВСЮ историю одним user-сообщением, текст разбит на блоки:
//     служебные вставки сервера (system-reminder, выдержка CLAUDE.md) и реплики человека
//     идут в одном списке блоков; ответы собеседника и результаты инструментов в теле
//     НЕ приходят;
//   • промпт сценария (мастера настройки / оверлей знакомства с проектом) приезжает
//     отдельным system-блоком.
// Поэтому шаг интервью считаем по ЧИСЛУ РЕПЛИК ЧЕЛОВЕКА в теле, а не по истории диалога.
//
// Управление:
//   POST /mock/text {text}        — финальный текст ответа (для обычных ходов);
//   POST /mock/interview {mode}    — 'user' | 'project' | 'project-nomarker' | 'auto'
//                                    (по умолчанию auto);
//   'project-nomarker' (волна 1, сценарий 4): как 'project', но на шаге каркаса маркер
//   <project-preset> НЕ выдаётся — модель «промолчала» маркером, фронт не показывает
//   карточку «Создать / Не нужно», знакомство доходит до финала без выбора каркаса.
//   GET  /mock/log                 — журнал запросов;
//   GET  /mock/state               — текущее состояние.

import http from 'node:http';

const PORT = Number(process.env.ONBOARDING_MOCK_PORT || 18199);
let finalText = 'Готово.';
let interviewMode = 'auto'; // auto | user | project
const requests = [];

function send(res, event, data) {
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

function sseStart(res, model) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    'Transfer-Encoding': 'chunked',
  });
  send(res, 'message_start', {
    type: 'message_start',
    message: {
      id: `mock-${Date.now()}`,
      type: 'message',
      role: 'assistant',
      model,
      usage: { input_tokens: 100, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 40 },
    },
  });
}

function textBlock(res, text) {
  send(res, 'content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
  for (const p of (text.match(/.{1,24}/gs) || [text])) {
    send(res, 'content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: p } });
  }
  send(res, 'content_block_stop', { type: 'content_block_stop', index: 0 });
}

function toolBlock(res, index, id, name, input) {
  send(res, 'content_block_start', {
    type: 'content_block_start',
    index,
    content_block: { type: 'tool_use', id, name, input: {} },
  });
  send(res, 'content_block_delta', {
    type: 'content_block_delta',
    index,
    delta: { type: 'input_json_delta', partial_json: JSON.stringify(input) },
  });
  send(res, 'content_block_stop', { type: 'content_block_stop', index });
}

function sseEnd(res, stopReason) {
  send(res, 'message_delta', { type: 'message_delta', delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: 40 } });
  send(res, 'message_stop', { type: 'message_stop' });
  res.end();
}

// ── разбор тела запроса ────────────────────────────────────────────────────────

// Все текстовые куски запроса: system-блоки + текстовые блоки сообщений.
function allText(body) {
  const parts = [];
  const sys = body?.system;
  if (typeof sys === 'string') parts.push(sys);
  else if (Array.isArray(sys)) for (const s of sys) {
    if (typeof s === 'string') parts.push(s);
    else if (s?.text) parts.push(s.text);
  }
  for (const m of body?.messages ?? []) {
    const c = m.content;
    if (typeof c === 'string') parts.push(c);
    else if (Array.isArray(c)) for (const x of c) {
      if (x?.type === 'text' && x.text) parts.push(x.text);
    }
  }
  return parts.join('\n');
}

// Служебные вставки сервера в user-сообщении: system-reminder'ы и выдержка CLAUDE.md.
// Маркер `<!-- ccs:human-text ... -->` — ОБОЛОЧКА человеческой реплики (анти-инъекция):
// реплика, запаркованная в CLI-очередь в окно Working, едет с ним; срезаем маркер,
// текст считаем репликой человека.
function isServiceBlock(t) {
  if (!t) return true;
  const s = t.trimStart();
  if (s.startsWith('<!-- ccs:human-text')) return false;
  return s.startsWith('<') || s.startsWith('## ') || s.includes('[Системный старт онбординга]');
}

// Реплики человека: текстовые блоки user-сообщений, из которых убраны служебные
// вставки сервера. Каждая реплика — отдельный блок.
function userReplies(body) {
  const out = [];
  for (const m of body?.messages ?? []) {
    if (m.role !== 'user') continue;
    const c = m.content;
    if (typeof c === 'string') {
      if (!isServiceBlock(c)) out.push(c);
      continue;
    }
    if (!Array.isArray(c)) continue;
    for (const x of c) {
      if (x?.type !== 'text' || !x.text) continue;
      if (isServiceBlock(x.text)) continue;
      out.push(x.text);
    }
  }
  return out;
}

// Вызовы инструментов, уже совершённые в этой сессии (по истории тела) и результаты.
function toolResults(body) {
  const names = [];
  for (const m of body?.messages ?? []) {
    const c = m.content;
    if (!Array.isArray(c)) continue;
    for (const x of c) {
      if (x?.type === 'tool_result') names.push('tool_result');
      if (x?.type === 'tool_use') names.push(x.name);
    }
  }
  return names;
}

// id заготовки-ассистента из промпта мастера настройки.
function assistantPersonaId(text) {
  const m = /«Ассистент»\s*\(personaId:\s*([0-9a-fA-F-]{8,})\)/.exec(text);
  return m ? m[1] : null;
}

// ── сценарии ───────────────────────────────────────────────────────────────────
function respondUser(res, body, model) {
  const text = allText(body);
  const replies = userReplies(body);
  const used = toolResults(body);
  const aid = assistantPersonaId(text);
  const n = replies.length;

  sseStart(res, model);

  const updated = used.includes('mcp__personas__personas_update');
  const finalized = used.includes('mcp__personas__personas_set_default');

  // Финал уже случился — только текст, иначе CLI крутит инструмент по кругу.
  if (finalized) {
    textBlock(res, 'Всё готово — теперь этот ассистент ваш.');
    sseEnd(res, 'end_turn');
    return;
  }
  // Персону обновили — сразу финализируем: CLI сам приносит tool_result следующим
  // запросом, и ждать ещё одной реплики человека нельзя (знакомство обязано
  // завершиться финалом personas_set_default).
  if (updated && aid) {
    toolBlock(res, 0, 'toolu_onb_setdefault', 'mcp__personas__personas_set_default', { personaId: aid });
    textBlock(res, 'Всё готово — теперь этот ассистент ваш.');
    sseEnd(res, 'tool_use');
    return;
  }
  if (n >= 2 && aid) {
    // Два ответа получено — дорабатываем заготовку.
    toolBlock(res, 0, 'toolu_onb_update', 'mcp__personas__personas_update', {
      id: aid,
      name: 'Анна',
      role: 'Личный ассистент',
      description: 'Личный ассистент Анны — по делам и по разработке.',
      character: 'Ты — личный ассистент Анны. Говоришь тепло и по делу, коротко, без воды.',
      tone: 'тепло и по делу',
      mustDo: ['Помнить контекст по проектам', 'Отвечать по сути'],
      mustNot: ['Не лить воду', 'Не переспрашивать одно и то же'],
      outputFormat: 'Коротко, по делу, списком — если нужно.',
      speechExamples: ['Разберём задачу по шагам.', 'Смотрю, что с этим проектом.'],
      greeting: 'Привет! Я твой личный ассистент — говори, чем займёмся.',
      color: 'blue',
    });
    textBlock(res, 'Вот что получилось: Анна, личный ассистент, по делу и без воды. Всё верно?');
    sseEnd(res, 'tool_use');
    return;
  }
  if (n >= 3) {
    // Подтверждение получено — обязательный финал знакомства.
    if (aid) {
      toolBlock(res, 0, 'toolu_onb_setdefault', 'mcp__personas__personas_set_default', { personaId: aid });
      textBlock(res, 'Всё готово — теперь этот ассистент ваш.');
      sseEnd(res, 'tool_use');
      return;
    }
  }
  if (n === 1) {
    textBlock(res, 'Понял. Какой стиль общения вам ближе — тепло и подробно или сухо и по делу?');
    sseEnd(res, 'end_turn');
    return;
  }
  textBlock(res, 'Привет! Давайте познакомимся: как к вам обращаться и чем вы занимаетесь?');
  sseEnd(res, 'end_turn');
}

// Тип проекта — по ПЕРВОЙ содержательной реплике человека (он называет тип проекта
// именно в ней). По всем репликам определять нельзя: служебные сообщения приложения
// («Готово: создала каркас…», «Каркас не нужен…») уводили бы тип в сторону.
function projectKind(replies) {
  const t = (replies[0] ?? '').toLowerCase();
  if (/документ|договор|регламент|протокол|концепц/.test(t)) return 'docs';
  if (/личн|здоровье|поезд|финанс|отпуск|бюджет/.test(t)) return 'personal';
  return 'dev';
}

const PRESET_OFFER = {
  dev: 'Создам папки под разработку: `docs` для документации проекта, внутри `docs/adr` — записи принятых решений, и `notes` для рабочих заметок. Плюс `Статус.md` — короткая сводка проекта. `CLAUDE.md` трогать не буду.',
  docs: 'Создам папки под документы: `Исходники`, `Входящие`, `Встречи`, `Рабочие документы` и `Архив`. Плюс `CLAUDE.md` и `Статус.md` с правилами конвейера.',
  personal: 'Создам три папки: `Материалы`, `Заметки` и `Архив`. Плюс `Статус.md` — короткая сводка по делу.',
};

function respondProject(res, body, model, noMarker = false) {
  const text = allText(body);
  const replies = userReplies(body);
  const used = toolResults(body);
  const n = replies.length;
  const kind = projectKind(replies);

  sseStart(res, model);

  const created = used.includes('mcp__personas__personas_create');
  const finalized = used.includes('mcp__personas__personas_set_default');

  // Финал уже случился — только текст.
  if (finalized) {
    textBlock(res, 'Проект готов: каркас разложен, команда собрана, ведёт проект Тимур.');
    sseEnd(res, 'end_turn');
    return;
  }
  // Персону создали — назначаем её руководителем проекта.
  if (created) {
    const pid = createdPersonaId(body);
    if (pid) {
      toolBlock(res, 0, 'toolu_proj_setdefault', 'mcp__personas__personas_set_default', { personaId: pid });
      textBlock(res, 'Проект готов: каркас разложен, команда собрана, ведёт проект Тимур.');
      sseEnd(res, 'tool_use');
      return;
    }
  }
  if (n === 0) {
    textBlock(res, 'Привет! Знакомимся с проектом. Чтобы предложить подходящий порядок, скажите: этот проект больше про документы — договоры, регламенты, концепции, протоколы встреч? Про разработку? Или это личное дело — здоровье, поездки, финансы?');
    sseEnd(res, 'end_turn');
    return;
  }
  if (n === 1) {
    textBlock(res, kind === 'dev'
      ? 'Понял: про разработку. Что вы хотите в нём делать и что считается готовым результатом?'
      : kind === 'docs'
        ? 'Понял: про документы. Какие документы заводим и что считается готовым результатом?'
        : 'Понял: это личное дело. Что хотите уладить и что будет считаться итогом?');
    sseEnd(res, 'end_turn');
    return;
  }
  if (n === 2) {
    // Шаг каркаса: предлагаем пресет маркером — фронт покажет карточку «Создать / Не нужно».
    // В режиме noMarker маркер НЕ выдаётся: модель «промолчала» маркером, фронт карточку
    // не показывает, знакомство идёт дальше без выбора каркаса (волна 1, сценарий 4).
    textBlock(res, noMarker
      ? PRESET_OFFER[kind]
      : `${PRESET_OFFER[kind]}\n<project-preset key="${kind}"/>`);
    sseEnd(res, 'end_turn');
    return;
  }
  if (n === 3) {
    // Шаг команды: предлагаем состав и ждём согласия словами.
    textBlock(res, 'Под такой проект я бы позвал Тимур — он поведёт команду и держит план. Собираем?');
    sseEnd(res, 'end_turn');
    return;
  }
  // Согласие получено — создаём персону-руководителя (создание последним из персон сессии).
  if (!created) {
    toolBlock(res, 0, 'toolu_proj_create', 'mcp__personas__personas_create', {
      name: 'Тимур',
      role: 'Руководитель проекта',
      scope: 'project',
      description: 'Руководитель проекта: держит план и команду.',
      character: 'Ты — руководитель проекта. Спокойно и по делу, держишь план и команду в тонусе.',
      tone: 'спокойно и по делу',
      mustDo: ['Держать план проекта', 'Помогать команде'],
      mustNot: ['Не уходить от плана', 'Не распыляться'],
      outputFormat: 'Коротко, по пунктам.',
      speechExamples: ['Смотрю план на неделю.', 'Команде — задачу, следующую беру на себя.'],
      greeting: 'Здравствуйте! Я Тимур, веду проект.',
      color: 'green',
    });
    textBlock(res, 'Создаю Тимура — он станет руководителем проекта.');
    sseEnd(res, 'tool_use');
    return;
  }
  textBlock(res, 'Понял.');
  sseEnd(res, 'end_turn');
}

// id созданной персоны: ищу прямо в телах tool_result (в allText они не попадают).
function createdPersonaId(body) {
  for (const m of body?.messages ?? []) {
    if (!Array.isArray(m.content)) continue;
    for (const x of m.content) {
      if (x?.type !== 'tool_result') continue;
      const s = typeof x.content === 'string' ? x.content
        : (Array.isArray(x.content) ? x.content.map(b => b?.text ?? '').join(' ') : '');
      const m2 = /"id"\s*:\s*"([0-9a-fA-F-]{8,})"/.exec(s);
      if (m2) return m2[1];
    }
  }
  return null;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  const path = url.pathname;

  if (req.method === 'GET' && path === '/mock/log') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(requests));
    return;
  }
  if (req.method === 'GET' && path === '/mock/state') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ finalText, interviewMode, count: requests.length }));
    return;
  }
  if (req.method === 'POST' && (path === '/mock/text' || path === '/mock/interview')) {
    let raw = '';
    for await (const c of req) raw += c;
    let body = {};
    try { body = JSON.parse(raw || '{}'); } catch { /* пусто */ }
    if (path === '/mock/text') finalText = body.text ?? finalText;
    else interviewMode = body.mode ?? interviewMode;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ finalText, interviewMode }));
    return;
  }
  if (path.endsWith('/count_tokens')) {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ input_tokens: 100 }));
    return;
  }
  if (req.method === 'POST' && path.endsWith('/messages')) {
    let raw = '';
    for await (const c of req) raw += c;
    let body = {};
    try { body = JSON.parse(raw || '{}'); } catch { /* пустое тело */ }
    const model = body.model ?? 'mock-model';
    try {
      const { appendFileSync } = await import('node:fs');
      appendFileSync('/tmp/mock-raw.log', `\n===== ${new Date().toISOString()} =====\n${raw}\n`);
    } catch { /* диагностика */ }
    const text = allText(body);
    const replies = userReplies(body);
    requests.push({
      path, model, at: new Date().toISOString(),
      snapshot: {
        master: text.includes('Мастер настройки'),
        project: text.includes('Знакомство с проектом'),
        replies: replies.map(r => r.slice(0, 60)),
        tools: toolResults(body),
      },
    });
    const project = ['project', 'project-nomarker'].includes(interviewMode) || (interviewMode === 'auto' && text.includes('Знакомство с проектом'));
    const user = interviewMode === 'user' || (interviewMode === 'auto' && text.includes('Мастер настройки'));
    if (project) return respondProject(res, body, model, interviewMode === 'project-nomarker');
    if (user) return respondUser(res, body, model);
    sseStart(res, model);
    textBlock(res, finalText);
    sseEnd(res, 'end_turn');
    return;
  }
  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: 'not found' }));
});

server.listen(PORT, '0.0.0.0', () => console.log(`onboarding mock engine on :${PORT}`));
