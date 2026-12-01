// Wire-протокол CLI: живой канал (дискриминатор type) и история (дискриминатор kind).
// Фикстуры повторяют форму backend/ClaudeHomeServer.Core/Protocol/ServerMessage.cs и
// StoredMessage.cs; проверяется и то, что неизвестное/веб-специфичное не роняет разбор,
// и то, что два union не смешиваются.

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  isUnknownLiveMessage,
  parseLiveMessage,
  type ChatArchivedLiveMessage,
  type ChatVisibilityChangedLiveMessage,
  type ComposerRestoreLiveMessage,
  type LiveMessage,
  type LiveMessageType,
  type TeamEscalationLiveMessage,
  type TeamPlanLiveMessage,
  type UserMessageLiveMessage,
} from '../src/protocol/serverMessages.ts';
import {
  isUnknownStoredMessage,
  parseStoredHistory,
  parseStoredMessage,
  ProtocolError,
} from '../src/protocol/storedMessages.ts';

type LiveFixture = { type: LiveMessageType; payload: Record<string, unknown> };

// Полный перечень событий, которые CLI обязан разбирать (§4.2 разреза).
const LIVE_FIXTURES: LiveFixture[] = [
  {
    type: 'session_started',
    payload: {
      claudeSessionId: 'cs-1',
      isResume: false,
      model: 'claude-sonnet-5-5',
      mode: 'acceptEdits',
      cwd: '/home/user/project',
      toolCount: 12,
      mcpServers: [{ name: 'tasks', status: 'connected' }],
      provider: 'claude',
      capabilities: { vision: true },
      turnWorktree: null,
    },
  },
  { type: 'turn_start_phase', payload: { phase: 'launching' } },
  { type: 'status_changed', payload: { status: 'working', lastMessage: 'Пишу ответ', messageCount: 7 } },
  { type: 'text_delta', payload: { text: 'привет' } },
  { type: 'thinking_delta', payload: { text: 'размышляю' } },
  {
    type: 'tool_use',
    payload: { id: 'tu-1', name: 'Bash', input: { command: 'ls' }, parentToolUseId: null, startedAt: 1700000000000 },
  },
  { type: 'tool_started', payload: { toolUseId: 'tu-1', startedAt: 1700000000001 } },
  {
    type: 'tool_progress',
    payload: {
      toolUseId: 'tu-1',
      stage: 'running',
      label: 'шаг 1 из 3',
      percent: 42,
      queuePosition: 1,
      etaSeconds: 5,
      lastTool: 'Bash',
      toolUses: 2,
      durationMs: 1200,
      exact: true,
      stages: [],
      totals: null,
    },
  },
  {
    type: 'tool_result',
    payload: { toolUseId: 'tu-1', content: 'ok', isError: false, finishedAt: 1700000000002 },
  },
  {
    type: 'permission_request',
    payload: { requestId: 'rq-1', toolName: 'Bash', toolInput: { command: 'rm -rf build' } },
  },
  { type: 'interaction_resolved', payload: { kind: 'permission', id: 'rq-1', decision: 'denied' } },
  {
    type: 'user_message',
    payload: {
      text: 'вопрос',
      attachedPaths: [],
      senderPersonaId: null,
      auto: false,
      senderOrigin: null,
      senderChatName: null,
      staffNote: null,
      timestamp: 1700000000003,
      delegationTaskId: null,
      senderUserId: 'u-1',
    },
  },
  { type: 'guest_text', payload: { text: 'доклад о задаче', personaId: 'p-1', timestamp: 1700000000004 } },
  {
    type: 'pending_messages',
    payload: {
      items: [
        {
          id: 'm-1',
          text: 'ждёт окончания хода',
          senderPersonaId: null,
          senderOrigin: null,
          enqueuedAt: '2026-11-25T12:00:00Z',
          senderChatName: null,
          kind: 'user',
          attachedPaths: [],
          mode: null,
          waitingForDevice: false,
          senderUserId: null,
        },
      ],
    },
  },
  {
    type: 'result',
    payload: {
      subtype: 'success',
      durationMs: 1234,
      numTurns: 3,
      usage: { inputTokens: 10, outputTokens: 20, cacheReadTokens: 0, cacheCreationTokens: 5 },
      totalCostUsd: 0.02,
      apiErrorStatus: null,
      permissionDenials: [],
      contextTokens: 5000,
      durationApiMs: 900,
      promptCache: null,
      upstreamProvider: 'claude',
      upstreamModel: null,
    },
  },
  {
    type: 'error',
    payload: { text: 'Ход сорвался', expectResultFollows: true, details: 'raw text', action: 'window-1m-drop' },
  },
  { type: 'exited', payload: {} },
  { type: 'chat_deleted', payload: {} },
  { type: 'chat_renamed', payload: { name: 'Новое имя', topic: 'MessageSquare' } },
  { type: 'chat_archived', payload: { archived: true } },
  { type: 'chat_visibility_changed', payload: { private: true } },
  { type: 'composer_restore', payload: { text: 'реплика из очереди', attachedPaths: [], mode: null } },
];

test('живой протокол: каждое событие §4.2 разбирается с типом и sessionId', () => {
  for (const fixture of LIVE_FIXTURES) {
    const message = parseLiveMessage({ type: fixture.type, sessionId: 's-1', ...fixture.payload });
    assert.equal(message.type, fixture.type, `тип ${fixture.type}`);
    assert.equal(isUnknownLiveMessage(message), false, `${fixture.type} не должен уходить в unknown`);
    assert.equal((message as { sessionId?: string }).sessionId, 's-1', `sessionId ${fixture.type}`);
  }
});

test('живой протокол: composer_restore с пустым текстом остаётся известным (нечего возвращать)', () => {
  // text=null — прерван авто/агентский ход, своих в очереди не было: кадр остаётся
  // разобранным (не unknown), но с null — клиент по нему ничего не подставляет.
  const empty = parseLiveMessage({ type: 'composer_restore', sessionId: 's-1' }) as ComposerRestoreLiveMessage;
  assert.equal(empty.type, 'composer_restore');
  assert.equal(empty.text, null);
  assert.equal(empty.attachedPaths, null);
  assert.equal(empty.mode, null);

  const withText = parseLiveMessage({ type: 'composer_restore', sessionId: 's-1', text: 'реплика' }) as ComposerRestoreLiveMessage;
  assert.equal(withText.text, 'реплика');
});

test('живой протокол: веб-специфичные типы безопасно становятся unknown без payload', () => {
  const webOnly = [
    'terminal_output',
    'preview_status',
    'local_model_live',
    'local_model_turn_stats',
    'plugin_draft_changed',
    'plugins_changed',
    'notification',
    'task_changed',
    'notes_changed',
    'knowledge_changed',
    'git_status_changed',
  ];
  for (const type of webOnly) {
    const message = parseLiveMessage({ type, sessionId: 's-1', data: 'не должно протечь' });
    assert.deepEqual(message, { type: 'unknown', originalType: type }, `веб-тип ${type}`);
  }
});

test('живой протокол: незнакомый тип и мусор не роняют разбор', () => {
  assert.deepEqual(parseLiveMessage({ type: 'future_event', text: 'x' }), {
    type: 'unknown',
    originalType: 'future_event',
  });
  // Payload незнакомого сообщения наружу не отдаётся вовсе.
  const unknown = parseLiveMessage({ type: 'future_event', secret: 'значение' });
  assert.deepEqual(Object.keys(unknown).sort(), ['originalType', 'type']);

  for (const raw of [null, undefined, 42, 'text', [], {}, { sessionId: 's', kind: 'text' }]) {
    const message: LiveMessage = parseLiveMessage(raw);
    assert.deepEqual(message, { type: 'unknown', originalType: '' }, `мусор ${String(raw)}`);
  }

  // Известный тип с кривым payload — тоже unknown, а не исключение.
  assert.deepEqual(parseLiveMessage({ type: 'text_delta', sessionId: 's' }), {
    type: 'unknown',
    originalType: 'text_delta',
  });
});

test('живой протокол: события видимости списка (каталог) разбираются с направлением', () => {
  // Каталог (CLI-TUI-8) читает ровно эти два поля: направление архива и новую приватность.
  const archived = parseLiveMessage({ type: 'chat_archived', sessionId: 's-1', archived: true }) as ChatArchivedLiveMessage;
  assert.equal(archived.archived, true);
  const unarchived = parseLiveMessage({ type: 'chat_archived', sessionId: 's-1', archived: false }) as ChatArchivedLiveMessage;
  assert.equal(unarchived.archived, false);

  const privated = parseLiveMessage({ type: 'chat_visibility_changed', sessionId: 's-1', private: true }) as ChatVisibilityChangedLiveMessage;
  assert.equal(privated.private, true);

  // Без направления кадр не разбирается: угадывать его каталог не будет.
  assert.deepEqual(parseLiveMessage({ type: 'chat_archived', sessionId: 's-1' }), {
    type: 'unknown',
    originalType: 'chat_archived',
  });
});

test('живой протокол: интерактивные типы распознаются отдельно', () => {
  const interactive = [
    { type: 'ask_question', payload: { toolUseId: 'tu-2', input: { question: 'Как?' } } },
    { type: 'plan_review', payload: { requestId: 'rq-2', plan: 'план' } },
    {
      // Форма плана — состав TeamImplementPlan (id обязателен: по нему и отвечают на карточку).
      type: 'team_plan',
      payload: { planId: 'pl-1', plan: { id: 'pl-1', subtasks: [] }, resolved: false, approved: null, supersededBy: null },
    },
    {
      type: 'team_escalation',
      payload: {
        escalationId: 'es-1',
        kind: 'blocker',
        title: 'Стоп',
        details: 'нет доступа',
        actions: [],
        taskId: null,
        wave: 1,
        resolved: false,
        chosenActionId: null,
      },
    },
    {
      type: 'provider_limit',
      payload: {
        resetsAt: '2026-11-26T00:00:00Z',
        providers: [{ key: 'glm', displayName: 'GLM', model: 'glm-5.3', kind: 'provider' }],
      },
    },
  ];
  for (const { type, payload } of interactive) {
    const message = parseLiveMessage({ type, sessionId: 's-1', ...payload });
    assert.equal(message.type, type, `интерактивный тип ${type}`);
  }
});

test('живой протокол: team_escalation даёт кнопки, team_plan — состав плана', () => {
  // С3b отвечает на карточку: по id кнопки (тот же токен, что уходит в ответ хаба) и по
  // составу плана. Поэтому обе части — типом, а не unknown.
  const escalation = parseLiveMessage({
    type: 'team_escalation',
    sessionId: 's-1',
    escalationId: 'es-1',
    kind: 'blocker',
    title: 'Исполнитель застрял',
    details: 'нет доступа',
    actions: [{ id: 'retry', label: 'Перевыдать' }, { id: 'resolvedByStaff', label: 'Снять штабом' }],
    taskId: 't-1',
    wave: 2,
    resolved: false,
    chosenActionId: null,
  }) as TeamEscalationLiveMessage;
  assert.equal(escalation.type, 'team_escalation');
  assert.deepEqual(escalation.actions, [
    { id: 'retry', label: 'Перевыдать' },
    { id: 'resolvedByStaff', label: 'Снять штабом' },
  ]);

  const plan = parseLiveMessage({
    type: 'team_plan',
    sessionId: 's-1',
    planId: 'pl-1',
    plan: {
      id: 'pl-1',
      request: 'сделать X',
      summary: 'X в две волны',
      version: 2,
      assumptions: ['путь ясен, додумали состав'],
      changes: ['добавлена волна 2'],
      intent: 'к чему идём',
      planFilePath: 'docs/plan.md',
      subtasks: [
        {
          id: 'st-1',
          title: 'часть',
          goal: 'цель',
          executorPersonaId: 'p-1',
          executorRationale: 'почему именно он',
          files: ['a.ts'],
          wave: 1,
          doneCriteria: 'готово',
        },
        // Под-задача без необязательных полей читается по умолчаниюм бэка: wave 1, пустые строки.
        { id: 'st-2' },
      ],
    },
    resolved: false,
    approved: null,
    supersededBy: null,
  }) as TeamPlanLiveMessage;
  assert.equal(plan.type, 'team_plan');
  assert.equal(plan.plan.id, 'pl-1');
  assert.equal(plan.plan.version, 2);
  assert.deepEqual(plan.plan.subtasks[0]?.files, ['a.ts']);
  assert.deepEqual(plan.plan.subtasks[1], {
    id: 'st-2',
    title: '',
    goal: '',
    executorPersonaId: null,
    executorRationale: '',
    files: [],
    wave: 1,
    doneCriteria: '',
  });

  // Кнопка без id и план без id — не то, на что можно ответить: карточка деградирует до unknown.
  assert.deepEqual(
    parseLiveMessage({
      type: 'team_escalation',
      sessionId: 's-1',
      escalationId: 'es-2',
      kind: 'blocker',
      title: 'т',
      details: 'д',
      actions: [{ label: 'без id' }],
      wave: 1,
      resolved: false,
    }),
    { type: 'unknown', originalType: 'team_escalation' },
  );
  assert.deepEqual(
    parseLiveMessage({ type: 'team_plan', sessionId: 's-1', planId: 'pl-2', plan: { subtasks: [] }, resolved: false }),
    { type: 'unknown', originalType: 'team_plan' },
  );
});

test('живой протокол: служебный маркер реплики человека снимается из текста', () => {
  // Форма маркера — формат бэкенда (ClaudeSession.HumanTextMarkerFormat): первой строкой
  // перед сырым текстом. На живом стенде такой текст приходил живым user_message (доставка из
  // очереди после упавшего хода): в ленте маркера быть не должно, а текст после него — должен.
  const marked = parseLiveMessage({
    type: 'user_message',
    sessionId: 's-1',
    text: '<!-- ccs:human-text chars=16 sha=12b1b370 -->\nдоставка после упавшего хода',
    auto: true,
    timestamp: 1700000000006,
  }) as UserMessageLiveMessage;
  assert.equal(marked.type, 'user_message');
  assert.equal(marked.text, 'доставка после упавшего хода', 'маркер остался в тексте');
  // Маркер по контракту бэкенда несёт только прозу человека: флаг auto ему противоречит.
  assert.equal(marked.auto, false, 'размеченная реплика осталась помечена авто');

  // Сообщение без маркера — без изменений: ни текст, ни флаг.
  const plain = parseLiveMessage({
    type: 'user_message', sessionId: 's-1', text: 'обычная реплика', auto: true,
  }) as UserMessageLiveMessage;
  assert.equal(plain.text, 'обычная реплика');
  assert.equal(plain.auto, true, 'флаг авто-доклада без маркера изменён');

  // Маркер не в начале строки — не служебная вставка, а текст реплики: не трогается.
  const quoted = 'смотри: <!-- ccs:human-text chars=3 sha=00000000 --> вот';
  const middle = parseLiveMessage({ type: 'user_message', sessionId: 's-1', text: quoted }) as UserMessageLiveMessage;
  assert.equal(middle.text, quoted, 'маркер внутри реплики съеден');

  // Голый маркер без текста — пустая строка: печать её пропускает.
  const only = parseLiveMessage({
    type: 'user_message', sessionId: 's-1', text: '<!-- ccs:human-text chars=0 sha=00000000 -->',
  }) as UserMessageLiveMessage;
  assert.equal(only.text, '');
});

test('история: запись с kind разбирается, контекстная карточка читает pruneKind', () => {
  const text = parseStoredMessage({ kind: 'text', text: 'ответ модели', personaId: 'p-1', timestamp: 1 });
  assert.equal(text.kind, 'text');
  assert.equal((text as { text?: string }).text, 'ответ модели');

  const user = parseStoredMessage({
    kind: 'user_message',
    text: 'вопрос',
    attachedPaths: ['a.md'],
    timestamp: 1700000000000,
    senderUserId: 'u-1',
  });
  assert.equal(user.kind, 'user_message');
  assert.deepEqual((user as { attachedPaths?: string[] | null }).attachedPaths, ['a.md']);

  const pruned = parseStoredMessage({
    kind: 'context_pruned',
    pruneKind: 'prune',
    tokensBefore: 900,
    tokensAfter: 400,
    blocks: 3,
    resultBlocks: 1,
    inputBlocks: 2,
    thinkingBlocks: 0,
  });
  assert.equal(pruned.kind, 'context_pruned');
  assert.equal((pruned as { pruneKind?: string }).pruneKind, 'prune');

  const interrupted = parseStoredMessage({ kind: 'interrupted', timestamp: 5 });
  assert.equal(interrupted.kind, 'interrupted');
});

test('история: смешение с живым type отклоняется явной ошибкой', () => {
  assert.throws(
    () => parseStoredMessage({ type: 'text_delta', sessionId: 's-1', text: 'x' }),
    (err: unknown) => err instanceof ProtocolError && /kind/.test(err.message),
  );
  assert.throws(
    () => parseStoredMessage({ kind: 'text', type: 'text_delta', text: 'x' }),
    (err: unknown) => err instanceof ProtocolError && /type/.test(err.message),
  );
  assert.throws(() => parseStoredMessage({ text: 'без дискриминатора' }), ProtocolError);
  assert.throws(() => parseStoredHistory({ kind: 'text' }), ProtocolError);
});

test('история: незнакомый kind и кривой payload деградируют в unknown, не роняя разбор', () => {
  assert.deepEqual(parseStoredMessage({ kind: 'future_record', data: 1 }), {
    kind: 'unknown',
    originalKind: 'future_record',
  });
  assert.deepEqual(parseStoredMessage({ kind: 'text' }), { kind: 'unknown', originalKind: 'text' });

  const history = parseStoredHistory([
    { kind: 'text', text: 'первая' },
    { kind: 'future_record', x: 1 },
    { kind: 'interrupted', timestamp: null },
  ]);
  assert.equal(history.length, 3);
  assert.equal(isUnknownStoredMessage(history[1]!), true);
});
