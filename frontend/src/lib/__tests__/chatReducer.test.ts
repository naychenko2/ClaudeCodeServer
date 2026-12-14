import { describe, it, expect, vi, afterEach } from 'vitest';
import type { ChatItem, ServerMessage, TeamEscalationKind, SessionTeamImplement } from '../../types';
import { applyServerMessage, normalizeHistory, createHistoryNormalizer, serverHistoryNewer, adoptServerHistory, historyTurnFinished, initialChatState, consumeComposerRestore, teamImplementSnapshot, retryableInterruptedIndex, type ChatState } from '../chatReducer';

// --- Хелперы ---

const SID = 's1';

// Сообщение сервера с проставленным sessionId
const msg = (m: Omit<ServerMessage, 'sessionId'>): ServerMessage =>
  ({ sessionId: SID, ...m } as ServerMessage);

// Состояние с переопределениями
const state = (over: Partial<ChatState> = {}): ChatState =>
  ({ ...initialChatState(), ...over });

const toolUse = (id: string, extra: Partial<Extract<ChatItem, { kind: 'tool_use' }>> = {}): ChatItem =>
  ({ kind: 'tool_use', id, name: 'Bash', input: { command: 'ls' }, ...extra });

// Прогоняет цепочку сообщений через редьюсер
const run = (msgs: Array<Omit<ServerMessage, 'sessionId'>>, initial = state()): ChatState =>
  msgs.reduce((s, m) => applyServerMessage(s, msg(m)), initial);

// --- session_started ---

describe('applyServerMessage: session_started', () => {
  it('новая сессия → элемент session_started с параметрами', () => {
    const next = run([{ type: 'session_started', claudeSessionId: 'c1', isResume: false, model: 'claude-opus-4-8', mode: 'default', cwd: '/w', toolCount: 5 }]);
    expect(next.items).toEqual([
      { kind: 'session_started', model: 'claude-opus-4-8', mode: 'default', cwd: '/w', toolCount: 5, mcpServers: undefined },
    ]);
  });

  it('resume → элемент resumed, повторный resume не дублируется (та же ссылка)', () => {
    const first = run([{ type: 'session_started', claudeSessionId: 'c1', isResume: true, model: 'm', mode: 'default' }]);
    expect(first.items).toEqual([{ kind: 'resumed' }]);
    const second = applyServerMessage(first, msg({ type: 'session_started', claudeSessionId: 'c1', isResume: true, model: 'm', mode: 'default' }));
    expect(second).toBe(first);
  });
});

// --- Факты движка (H5B/H5F, фича «Сменные харнессы CCS») ---
// session_started/result несут хвостовой optional-контракт HarnessKey/ContractVersion
// (+Provider у старта): редьюсер передаёт их в элемент ленты прямой тропой, без дефолтов.
// Плашку фактов в ленте рисует ChatItemView (только не-эталонный ключ) — см. его тест.

describe('applyServerMessage: факты движка (H5F)', () => {
  it('session_started с фактами пилота → элемент несёт ключ, версию контракта и поставщика', () => {
    const next = run([{ type: 'session_started', claudeSessionId: 'c1', isResume: false, model: 'qwen3-max', mode: 'default', provider: 'qwen-code', harnessKey: 'qwen-code', contractVersion: '1' }]);
    expect(next.items[0]).toMatchObject({
      kind: 'session_started', model: 'qwen3-max',
      provider: 'qwen-code', harnessKey: 'qwen-code', contractVersion: '1',
    });
  });

  it('session_started без фактов (старое событие) — поля undefined, выдуманного дефолта нет', () => {
    const next = run([{ type: 'session_started', claudeSessionId: 'c1', isResume: false, model: 'm', mode: 'default' }]);
    const item = next.items[0] as { harnessKey?: unknown; contractVersion?: unknown; provider?: unknown };
    expect(item.harnessKey).toBeUndefined();
    expect(item.contractVersion).toBeUndefined();
    expect(item.provider).toBeUndefined();
  });

  it('result несёт факты движка хода (по чату/ходу)', () => {
    const next = run([{ type: 'result', subtype: 'success', durationMs: 1, numTurns: 1, harnessKey: 'opencode-v2', contractVersion: '1' }]);
    expect(next.items[0]).toMatchObject({ kind: 'result', harnessKey: 'opencode-v2', contractVersion: '1' });
  });
});

// --- text_delta / thinking_delta ---

describe('applyServerMessage: дельты текста', () => {
  it('text_delta накапливается в последний text-элемент', () => {
    const next = run([
      { type: 'text_delta', text: 'При' },
      { type: 'text_delta', text: 'вет' },
    ]);
    // ts — время начала поста, проставляется на первой дельте (подпись в панели поста)
    expect(next.items).toEqual([{ kind: 'text', text: 'Привет', ts: expect.any(Number) }]);
  });

  it('text_delta после элемента другого вида открывает новый text', () => {
    const next = run(
      [{ type: 'text_delta', text: 'после' }],
      state({ items: [{ kind: 'text', text: 'до' }, toolUse('t1')] }),
    );
    expect(next.items).toHaveLength(3);
    expect(next.items[2]).toEqual({ kind: 'text', text: 'после', ts: expect.any(Number) });
  });

  // Правка файла НЕ этим чатом (человек, форматтер, соседний чат, фоновый агент) прилетает
  // асинхронно и раньше рвала ответ надвое: обрубок, строка, продолжение отдельным пузырём
  it('строка внешней правки посреди ответа не режет пост — текст растёт над ней', () => {
    const next = run(
      [
        { type: 'text_delta', text: 'начало ' },
        { type: 'file_changed', path: 'src/other.cs', added: 4, removed: 1, external: true },
        { type: 'text_delta', text: 'и конец' },
      ],
    );
    expect(next.items).toEqual([
      { kind: 'text', text: 'начало и конец', ts: expect.any(Number) },
      { kind: 'file_changed', path: 'src/other.cs', added: 4, removed: 1, external: true },
    ]);
  });

  it('правка этого же чата пост закрывает — разрез остаётся законным', () => {
    const next = run(
      [
        { type: 'text_delta', text: 'начало ' },
        { type: 'file_changed', path: 'src/file.cs', added: 4, removed: 1 },
        { type: 'text_delta', text: 'и конец' },
      ],
    );
    expect(next.items.map(i => i.kind)).toEqual(['text', 'file_changed', 'text']);
  });

  it('thinking_delta накапливается и сохраняет expanded', () => {
    const initial = state({ items: [{ kind: 'thinking', text: 'a', expanded: true }] });
    const next = run([{ type: 'thinking_delta', text: 'b' }], initial);
    expect(next.items).toEqual([{ kind: 'thinking', text: 'ab', expanded: true }]);
  });

  it('thinking_delta с нуля создаёт свёрнутый thinking', () => {
    const next = run([{ type: 'thinking_delta', text: 'думаю' }]);
    expect(next.items).toEqual([{ kind: 'thinking', text: 'думаю', expanded: false }]);
  });

  it('text_delta не приклеивается к тексту сабагента — открывает новый элемент', () => {
    const next = run(
      [{ type: 'text_delta', text: 'основной' }],
      state({ items: [{ kind: 'text', text: 'сабагент', parentToolUseId: 'task1' }] }),
    );
    expect(next.items).toHaveLength(2);
    expect(next.items[1]).toEqual({ kind: 'text', text: 'основной', ts: expect.any(Number) });
  });

  it('thinking_delta не приклеивается к thinking сабагента', () => {
    const next = run(
      [{ type: 'thinking_delta', text: 'основной' }],
      state({ items: [{ kind: 'thinking', text: 'сабагент', expanded: false, parentToolUseId: 'task1' }] }),
    );
    expect(next.items).toHaveLength(2);
    expect(next.items[1]).toEqual({ kind: 'thinking', text: 'основной', expanded: false });
  });
});

// --- agent_text / agent_thinking (поток сабагента) ---

describe('applyServerMessage: поток сабагента', () => {
  it('agent_text добавляет text с parentToolUseId отдельным элементом', () => {
    const next = run([
      { type: 'text_delta', text: 'основной' },
      { type: 'agent_text', parentToolUseId: 'task1', text: 'реплика сабагента' },
    ]);
    expect(next.items).toEqual([
      { kind: 'text', text: 'основной', ts: expect.any(Number) },
      { kind: 'text', text: 'реплика сабагента', parentToolUseId: 'task1' },
    ]);
  });

  it('два agent_text подряд не склеиваются (хронология между инструментами)', () => {
    const next = run([
      { type: 'agent_text', parentToolUseId: 'task1', text: 'первый ход' },
      { type: 'agent_text', parentToolUseId: 'task1', text: 'второй ход' },
    ]);
    expect(next.items).toHaveLength(2);
  });

  it('agent_text дедуплицируется по совпадению с ПОСЛЕДНИМ текстом того же родителя — та же ссылка', () => {
    const first = run([{ type: 'agent_text', parentToolUseId: 'task1', text: 'реплика' }]);
    const second = applyServerMessage(first, msg({ type: 'agent_text', parentToolUseId: 'task1', text: 'реплика' }));
    expect(second).toBe(first);
    // Тот же текст у другого родителя — не дубль
    const third = applyServerMessage(second, msg({ type: 'agent_text', parentToolUseId: 'task2', text: 'реплика' }));
    expect(third.items).toHaveLength(2);
  });

  it('легитимный повтор agent_text через другой элемент НЕ схлопывается', () => {
    // Агент дважды сказал «готово» в разные моменты (между ними другая реплика) — оба остаются
    const next = run([
      { type: 'agent_text', parentToolUseId: 'task1', text: 'готово' },
      { type: 'agent_text', parentToolUseId: 'task1', text: 'проверяю ещё раз' },
      { type: 'agent_text', parentToolUseId: 'task1', text: 'готово' },
    ]);
    expect(next.items).toHaveLength(3);
    // А эхо (тот же текст сразу после последнего) — дубль
    const echoed = applyServerMessage(next, msg({ type: 'agent_text', parentToolUseId: 'task1', text: 'готово' }));
    expect(echoed).toBe(next);
  });

  it('agent_thinking добавляет свёрнутый thinking с parentToolUseId и дедуплицируется по последнему', () => {
    const first = run([{ type: 'agent_thinking', parentToolUseId: 'task1', text: 'мысль' }]);
    expect(first.items).toEqual([{ kind: 'thinking', text: 'мысль', expanded: false, parentToolUseId: 'task1' }]);
    const second = applyServerMessage(first, msg({ type: 'agent_thinking', parentToolUseId: 'task1', text: 'мысль' }));
    expect(second).toBe(first);
    // Повтор той же мысли через другую — легитимен
    const third = run([
      { type: 'agent_thinking', parentToolUseId: 'task1', text: 'другая' },
      { type: 'agent_thinking', parentToolUseId: 'task1', text: 'мысль' },
    ], second);
    expect(third.items).toHaveLength(3);
  });
});

// --- tool_use / tool_input_delta / tool_result ---

describe('applyServerMessage: инструменты', () => {
  it('tool_use добавляет карточку', () => {
    const next = run([{ type: 'tool_use', id: 't1', name: 'Read', input: { path: 'a.ts' } }]);
    expect(next.items).toEqual([{ kind: 'tool_use', id: 't1', name: 'Read', input: { path: 'a.ts' }, parentToolUseId: undefined }]);
  });

  it('повторный tool_use с тем же id обновляет карточку: input, сброс streamingArg, parentToolUseId не теряется', () => {
    const initial = state({ items: [toolUse('t1', { streamingArg: '{"par', parentToolUseId: 'p1' })] });
    const next = run([{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'ls -la' } }], initial);
    expect(next.items).toHaveLength(1);
    expect(next.items[0]).toMatchObject({ kind: 'tool_use', id: 't1', input: { command: 'ls -la' }, streamingArg: undefined, parentToolUseId: 'p1' });
  });

  it('tool_input_delta пишет streamingArg только в свою карточку', () => {
    const initial = state({ items: [toolUse('t1'), toolUse('t2')] });
    const next = run([{ type: 'tool_input_delta', toolUseId: 't2', partialJson: '{"x":' }], initial);
    expect(next.items[0]).not.toHaveProperty('streamingArg', '{"x":');
    expect(next.items[1]).toMatchObject({ id: 't2', streamingArg: '{"x":' });
  });

  it('tool_result привязывается к карточке по toolUseId', () => {
    const initial = state({ items: [toolUse('t1'), toolUse('t2')] });
    const next = run([{ type: 'tool_result', toolUseId: 't1', content: 'ok', isError: false }], initial);
    expect(next.items[0]).toMatchObject({ id: 't1', result: 'ok', isError: false });
    expect(next.items[1]).not.toHaveProperty('result', 'ok');
  });

  it('таймер: tool_use ставит старт, tool_started сдвигает его, tool_result пишет конец', () => {
    const next = run([
      { type: 'tool_use', id: 't1', name: 'Bash', input: {}, startedAt: 1000 },
      { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'sleep 20' }, startedAt: 2000 },
      { type: 'tool_started', toolUseId: 't1', startedAt: 5000 },
      { type: 'tool_result', toolUseId: 't1', content: 'ok', isError: false, finishedAt: 25000 },
      // опоздавший старт после результата длительность не портит
      { type: 'tool_started', toolUseId: 't1', startedAt: 30000 },
    ]);
    expect(next.items[0]).toMatchObject({ id: 't1', startedAt: 5000, finishedAt: 25000 });
  });

  // Старт MCP-вызова приходит из tools/call мимо stdout CLI и может обогнать финальный tool_use
  it('финальный tool_use не перетирает уже пришедший фактический старт', () => {
    const next = run([
      { type: 'tool_use', id: 't1', name: 'mcp__tests__run_tests', input: {}, startedAt: 1000 },
      { type: 'tool_started', toolUseId: 't1', startedAt: 5000 },
      { type: 'tool_use', id: 't1', name: 'mcp__tests__run_tests', input: { target: 'x' }, startedAt: 6000 },
    ]);
    expect(next.items[0]).toMatchObject({ startedAt: 5000, started: true, input: { target: 'x' } });
  });

  it('таймер переживает F5: startedAt выполняющегося инструмента приходит из истории', () => {
    const items = normalizeHistory([{ kind: 'tool_use', id: 't1', name: 'Bash', input: {}, startedAt: 5000 }]);
    expect(items[0]).toMatchObject({ kind: 'tool_use', id: 't1', startedAt: 5000 });
    expect(items[0]).not.toHaveProperty('result');
  });

  it('F5: "result": null и null-отметки из истории не становятся полями карточки', () => {
    const items = normalizeHistory([{ kind: 'tool_use', id: 't1', name: 'Bash', input: {}, result: null, isError: false, parentToolUseId: null, bgDone: null, startedAt: 5000, finishedAt: null }]);
    expect(items[0]).toMatchObject({ kind: 'tool_use', id: 't1', startedAt: 5000, isError: false });
    expect(items[0]).not.toHaveProperty('result');
    expect(items[0]).not.toHaveProperty('finishedAt');
    expect(items[0]).not.toHaveProperty('parentToolUseId');
  });

  it('tool_started помечает фактический старт (started) — живьём и из истории после F5', () => {
    const before = run([{ type: 'tool_use', id: 't1', name: 'Bash', input: {}, startedAt: 1000 }]);
    expect(before.items[0]).not.toHaveProperty('started');
    const after = run([{ type: 'tool_started', toolUseId: 't1', startedAt: 5000 }], before);
    expect(after.items[0]).toMatchObject({ startedAt: 5000, started: true, appearedAt: 1000 });
    // Повторный старт момент появления не двигает: порог индикатора один на вызов
    const again = run([{ type: 'tool_started', toolUseId: 't1', startedAt: 6000 }], after);
    expect(again.items[0]).toMatchObject({ startedAt: 6000, appearedAt: 1000 });
    const items = normalizeHistory([{ kind: 'tool_use', id: 't1', name: 'Bash', input: {}, startedAt: 5000, started: true }]);
    expect(items[0]).toMatchObject({ started: true });
  });

  it('tool_progress ложится на свою идущую карточку, а после результата — нет', () => {
    const initial = state({ items: [toolUse('t1'), toolUse('t2')] });
    const next = run([
      { type: 'tool_progress', toolUseId: 't1', stage: 'working', lastTool: 'Bash', toolUses: 3, durationMs: 12000 },
    ], initial);
    expect(next.items[0]).toMatchObject({ id: 't1', progress: { stage: 'working', lastTool: 'Bash', toolUses: 3, durationMs: 12000 } });
    expect(next.items[0]).not.toHaveProperty('progress.type');
    expect(next.items[0]).not.toHaveProperty('progress.toolUseId');
    expect(next.items[1]).not.toHaveProperty('progress');

    const late = run([
      { type: 'tool_result', toolUseId: 't1', content: 'ok', isError: false },
      { type: 'tool_progress', toolUseId: 't1', stage: 'working', toolUses: 9 },
    ], next);
    expect(late.items[0]).toMatchObject({ progress: { toolUses: 3 } });
  });

  // Этапы и итог прогона тестов: снимок этапов — на карточку и вживую, и после результата
  // (событие идёт мимо CLI и может отстать); итоговое событие без stage подпись не трогает,
  // опоздавший снимок без итога итог не стирает
  it('tool_progress с этапами: этапы и итог на карточке, итог не стирается опоздавшим снимком', () => {
    const initial = state({ items: [toolUse('rt', { name: 'mcp__tests__run_tests' })] });
    const open = [{ stage: 'build', label: 'сборка', startedAt: 0 }];
    const closed = [{ stage: 'build', label: 'сборка', startedAt: 0, endedAt: 9_000 }, { stage: 'running', label: 'тесты', startedAt: 9_000, endedAt: 20_000 }];
    const live = run([{ type: 'tool_progress', toolUseId: 'rt', stage: 'build', label: 'сборка', stages: open }], initial);
    expect(live.items[0]).toMatchObject({ stages: open, progress: { stage: 'build', label: 'сборка' } });
    expect(live.items[0]).not.toHaveProperty('progress.stages');

    const final = run([
      { type: 'tool_progress', toolUseId: 'rt', stage: 'running', label: '5 из 5', percent: 99, exact: true, stages: closed.slice(0, 1).concat({ ...closed[1], endedAt: undefined }) },
      { type: 'tool_result', toolUseId: 'rt', content: 'ok', isError: false },
      { type: 'tool_progress', toolUseId: 'rt', stages: closed, totals: { passed: 5, failed: 0, total: 5 } },
      { type: 'tool_progress', toolUseId: 'rt', stage: 'running', label: '4 из 5', stages: open },
    ], live);
    expect(final.items[0]).toMatchObject({ stages: closed, totals: { passed: 5, failed: 0, total: 5 }, progress: { label: '5 из 5' } });
  });

  // Оборвано на сборке: итога нет, но последний этап закрыт неудачей — снимок финальный,
  // опоздавший живой («сборка» открыта) не возвращает «✓ сборка» вместо «✕ сборка»
  it('tool_progress: финальный снимок без итога не перетирается опоздавшим живым', () => {
    const initial = state({ items: [toolUse('rt', { name: 'mcp__tests__run_tests' })] });
    const failed = [{ stage: 'build', label: 'сборка', startedAt: 0, endedAt: 70_000, failed: true }];
    const next = run([
      { type: 'tool_progress', toolUseId: 'rt', stages: failed },
      { type: 'tool_progress', toolUseId: 'rt', stage: 'build', label: 'сборка', stages: [{ stage: 'build', label: 'сборка', startedAt: 0 }] },
    ], initial);
    expect(next.items[0]).toMatchObject({ stages: failed });
  });

  it('tool_progress сабагента на run_tests: вид прогона из его последнего вызова run_tests', () => {
    const initial = state({ items: [
      toolUse('agent', { name: 'Task' }),
      toolUse('rt1', { name: 'mcp__tests__run_tests', input: { kind: 'playwright' }, parentToolUseId: 'agent', result: 'ok' }),
      toolUse('rt2', { name: 'mcp__tests__run_tests', input: { kind: 'vitest' }, parentToolUseId: 'agent' }),
      toolUse('other', { name: 'mcp__tests__run_tests', input: { kind: 'dotnet' }, parentToolUseId: 'другой' }),
    ] });
    const next = run([{ type: 'tool_progress', toolUseId: 'agent', stage: 'working', lastTool: 'mcp__tests__run_tests', toolUses: 1 }], initial);
    expect(next.items[0]).toMatchObject({ progress: { lastTool: 'mcp__tests__run_tests', lastToolKind: 'vitest' } });

    // Последний инструмент — не тесты: вид не ставится
    const bash = run([{ type: 'tool_progress', toolUseId: 'agent', stage: 'working', lastTool: 'Bash', toolUses: 2 }], initial);
    expect(bash.items[0]).not.toHaveProperty('progress.lastToolKind');
  });

  // FAIL Киры: при ОДНОМ вызове run_tests прогресс «сейчас тесты» приходит раньше, чем вызов
  // с аргументами доезжает в ленту, — вид не появлялся весь прогон
  it('tool_progress раньше вызова run_tests: вид дорисовывается приходом вызова', () => {
    const initial = state({ items: [toolUse('agent', { name: 'Task' })] });
    const early = run([{ type: 'tool_progress', toolUseId: 'agent', stage: 'working', lastTool: 'mcp__tests__run_tests', toolUses: 1 }], initial);
    expect(early.items[0]).not.toHaveProperty('progress.lastToolKind');

    const next = run([{ type: 'tool_use', id: 'rt1', name: 'mcp__tests__run_tests', input: { kind: 'vitest' }, parentToolUseId: 'agent' }], early);
    expect(next.items[0]).toMatchObject({ progress: { lastTool: 'mcp__tests__run_tests', lastToolKind: 'vitest', toolUses: 1 } });

    // Ранняя карточка без аргументов, затем финальный tool_use с ними — вид по финальному
    const streamed = run([
      { type: 'tool_use', id: 'rt2', name: 'mcp__tests__run_tests', input: {}, parentToolUseId: 'agent' },
      { type: 'tool_use', id: 'rt2', name: 'mcp__tests__run_tests', input: { kind: 'playwright' }, parentToolUseId: 'agent' },
    ], early);
    expect(streamed.items[0]).toMatchObject({ progress: { lastToolKind: 'Playwright' } });

    // Вызов run_tests ДРУГОГО сабагента чужую подпись не трогает
    const foreign = run([{ type: 'tool_use', id: 'rt3', name: 'mcp__tests__run_tests', input: { kind: 'vitest' }, parentToolUseId: 'другой' }], early);
    expect(foreign.items[0]).not.toHaveProperty('progress.lastToolKind');
  });

  it('tool_started со startedAt: null не затирает известный старт', () => {
    const next = run([
      { type: 'tool_use', id: 't1', name: 'Bash', input: {}, startedAt: 1000 },
      { type: 'tool_started', toolUseId: 't1', startedAt: null as unknown as number },
    ]);
    expect(next.items[0]).toMatchObject({ startedAt: 1000 });
  });

  it('workflow_progress обновляет агентов своей карточки', () => {
    const initial = state({ items: [toolUse('t1')] });
    const agents = [{ id: 'a1', prompt: 'сделай' }];
    const next = run([{ type: 'workflow_progress', toolUseId: 't1', agents, isDone: true }], initial);
    expect(next.items[0]).toMatchObject({ workflowAgents: agents, workflowDone: true });
  });

  it('tool_result без финального tool_use: сбрасывает streamingArg и достраивает input из стрима', () => {
    // Реконнект/гонка: финальный tool_use с полным input потерялся, но дельты накопили полный JSON
    const initial = state({ items: [toolUse('t1', { input: {}, streamingArg: '{"html":"<b>w</b>","title":"Т"}' })] });
    const next = run([{ type: 'tool_result', toolUseId: 't1', content: 'ok', isError: false }], initial);
    expect(next.items[0]).toMatchObject({
      result: 'ok', streamingArg: undefined, input: { html: '<b>w</b>', title: 'Т' },
    });
  });

  it('tool_result с неполным streamingArg: спиннер снят, input не трогаем', () => {
    const initial = state({ items: [toolUse('t1', { input: {}, streamingArg: '{"html":"<b' })] });
    const next = run([{ type: 'tool_result', toolUseId: 't1', content: 'ok', isError: false }], initial);
    expect(next.items[0]).toMatchObject({ result: 'ok', streamingArg: undefined, input: {} });
  });

  // Смок: widget_show — обычный generic tool_use, спец-веток в редьюсере нет и не нужно
  // (страховка от будущих спец-веток: рендер решается на уровне ChatItemView)
  it('widget_show проходит цепочку stream → final → result как обычный tool_use', () => {
    const initial = run([{ type: 'tool_use', id: 'w1', name: 'mcp__widgets__widget_show', input: {} }]);
    const streamed = run([{ type: 'tool_input_delta', toolUseId: 'w1', partialJson: '{"html":"<b>' }], initial);
    expect(streamed.items[0]).toMatchObject({ streamingArg: '{"html":"<b>' });
    const finalized = run([{ type: 'tool_use', id: 'w1', name: 'mcp__widgets__widget_show', input: { html: '<b>hi</b>', title: 'Т' } }], streamed);
    expect(finalized.items).toHaveLength(1);
    expect(finalized.items[0]).toMatchObject({ input: { html: '<b>hi</b>', title: 'Т' }, streamingArg: undefined });
    const done = run([{ type: 'tool_result', toolUseId: 'w1', content: 'Виджет показан', isError: false }], finalized);
    expect(done.items[0]).toMatchObject({ result: 'Виджет показан', isError: false });
  });
});

// --- bg_agent_done (завершение фоновых агентов) ---

// Метка последнего события прогресса: от неё карточка отсчитывает «осталось»
describe('applyServerMessage: tool_progress ставит progressAt', () => {
  afterEach(() => { vi.useRealTimers(); });
  const at = (s: ChatState) => (s.items.find(it => it.kind === 'tool_use') as Extract<ChatItem, { kind: 'tool_use' }>).progressAt;
  const progress = (p: Partial<Extract<ServerMessage, { type: 'tool_progress' }>>) =>
    ({ sessionId: 's', type: 'tool_progress', toolUseId: 't1', stage: 'running', ...p }) as ServerMessage;

  it('новый процент, подпись или ETA двигают метку; повтор того же снимка — нет', () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    let s = applyServerMessage(initialChatState(), { sessionId: 's', type: 'tool_use', id: 't1', name: 'mcp__tests__run_tests', input: {}, startedAt: 0 } as ServerMessage);
    s = applyServerMessage(s, progress({ label: '10 из 100', percent: 10, exact: true }));
    expect(at(s)).toBe(1_000);
    vi.setSystemTime(5_000);
    s = applyServerMessage(s, progress({ label: '10 из 100', percent: 10, exact: true }));
    expect(at(s)).toBe(1_000);
    s = applyServerMessage(s, progress({ label: '11 из 100', percent: 11, exact: true }));
    expect(at(s)).toBe(5_000);
    vi.setSystemTime(9_000);
    s = applyServerMessage(s, progress({ label: '11 из 100', percent: 11, exact: true, etaSeconds: 30 }));
    expect(at(s)).toBe(9_000);
  });
});

describe('applyServerMessage: bg_agent_done', () => {
  it('помечает bgDone у всех перечисленных tool_use', () => {
    const initial = state({ items: [toolUse('t1'), toolUse('t2'), toolUse('t3')] });
    const next = run([{ type: 'bg_agent_done', toolUseIds: ['t1', 't3'] }], initial);
    expect(next.items[0]).toMatchObject({ bgDone: true });
    expect(next.items[1]).not.toHaveProperty('bgDone', true);
    expect(next.items[2]).toMatchObject({ bgDone: true });
    expect(next.items[0]).not.toHaveProperty('bgAborted', true);
  });

  it('aborted=true дополнительно ставит bgAborted', () => {
    const initial = state({ items: [toolUse('t1')] });
    const next = run([{ type: 'bg_agent_done', toolUseIds: ['t1'], aborted: true }], initial);
    expect(next.items[0]).toMatchObject({ bgDone: true, bgAborted: true });
  });

  it('без совпавших карточек состояние не меняется (та же ссылка)', () => {
    const initial = state({ items: [toolUse('t1')] });
    const next = applyServerMessage(initial, msg({ type: 'bg_agent_done', toolUseIds: ['нет-такого'] }));
    expect(next).toBe(initial);
  });

  it('повторное событие по уже помеченной карточке — no-op (та же ссылка)', () => {
    const first = run([{ type: 'bg_agent_done', toolUseIds: ['t1'] }], state({ items: [toolUse('t1')] }));
    const second = applyServerMessage(first, msg({ type: 'bg_agent_done', toolUseIds: ['t1'] }));
    expect(second).toBe(first);
  });
});

// --- Запросы, требующие ответа пользователя ---

describe('applyServerMessage: ожидание ответа пользователя', () => {
  it('permission_request ставит isWaiting и добавляет нерешённый запрос', () => {
    const next = run([{ type: 'permission_request', requestId: 'r1', toolName: 'Bash', toolInput: { command: 'rm' } }]);
    expect(next.isWaiting).toBe(true);
    expect(next.items).toEqual([{ kind: 'permission_request', requestId: 'r1', toolName: 'Bash', toolInput: { command: 'rm' }, resolved: false }]);
  });

  it('ask_question ставит isWaiting и добавляет вопрос', () => {
    const next = run([{ type: 'ask_question', toolUseId: 't1', input: { q: '?' } }]);
    expect(next.isWaiting).toBe(true);
    expect(next.items).toEqual([{ kind: 'ask_question', toolUseId: 't1', input: { q: '?' }, resolved: false }]);
  });

  it('plan_review ставит isWaiting и добавляет план', () => {
    const next = run([{ type: 'plan_review', requestId: 'r1', plan: '# План' }]);
    expect(next.isWaiting).toBe(true);
    expect(next.items).toEqual([{ kind: 'plan_review', requestId: 'r1', plan: '# План', resolved: false }]);
  });

  // Сервер реплеит ожидающую карточку при JoinSession (реконнект) — обработка идемпотентна
  it('повторный permission_request с тем же requestId не дублируется, isWaiting остаётся', () => {
    const first = run([{ type: 'permission_request', requestId: 'r1', toolName: 'Bash', toolInput: {} }]);
    const second = applyServerMessage(first, msg({ type: 'permission_request', requestId: 'r1', toolName: 'Bash', toolInput: {} }));
    expect(second).toBe(first);
    // Реплей после сброса isWaiting (реконнект) — карточка не дублируется, ожидание восстанавливается
    const reset = { ...first, isWaiting: false };
    const replayed = applyServerMessage(reset, msg({ type: 'permission_request', requestId: 'r1', toolName: 'Bash', toolInput: {} }));
    expect(replayed.items).toHaveLength(1);
    expect(replayed.isWaiting).toBe(true);
  });

  it('повторный ask_question по toolUseId и plan_review по requestId не дублируются', () => {
    const q = run([{ type: 'ask_question', toolUseId: 't1', input: { q: '?' } }]);
    expect(applyServerMessage(q, msg({ type: 'ask_question', toolUseId: 't1', input: { q: '?' } }))).toBe(q);
    const p = run([{ type: 'plan_review', requestId: 'r1', plan: '# П' }]);
    expect(applyServerMessage(p, msg({ type: 'plan_review', requestId: 'r1', plan: '# П' }))).toBe(p);
  });

  // Карточка плана командной реализации переиздаётся сервером при каждой правке
  // (смена исполнителя, решение человека) с тем же planId — она обновляется на месте
  it('team_plan обновляет карточку по planId, а не плодит дубли', () => {
    const subtask = {
      id: 'st1', title: 'Эндпоинт экспорта', goal: '', executorPersonaId: 'p1',
      executorRationale: 'Бэкенд — его зона', files: ['Controllers/SpendController.cs'],
      wave: 1, doneCriteria: '',
    };
    const plan = {
      id: 'plan1', request: 'экспорт', summary: 'Экспорт трат', plannerPersonaId: 'p9',
      approved: null, createdAt: '2026-07-28T10:00:00Z', waveCount: 1, executorCount: 1,
      subtasks: [subtask],
    };
    const first = run([{ type: 'team_plan', planId: 'plan1', plan, resolved: false, approved: null }]);
    expect(first.items).toEqual([{ kind: 'team_plan', planId: 'plan1', plan, resolved: false, approved: null }]);

    // Переиздание после смены исполнителя (reassign): карточка одна, данные новые
    const reassigned = { ...plan, subtasks: [{ ...subtask, executorPersonaId: 'p2' }] };
    const second = applyServerMessage(first, msg({ type: 'team_plan', planId: 'plan1', plan: reassigned, resolved: false, approved: null }));
    expect(second.items).toHaveLength(1);
    expect(second.items[0]).toMatchObject({ kind: 'team_plan', planId: 'plan1', resolved: false });
    expect((second.items[0] as Extract<ChatItem, { kind: 'team_plan' }>).plan.subtasks[0].executorPersonaId).toBe('p2');

    // Решение «Запустить» закрывает ту же карточку
    const third = applyServerMessage(second, msg({ type: 'team_plan', planId: 'plan1', plan: { ...reassigned, approved: true }, resolved: true, approved: true }));
    expect(third.items).toHaveLength(1);
    expect(third.items[0]).toMatchObject({ resolved: true, approved: true });

    // Другой planId — отдельная карточка
    const other = applyServerMessage(third, msg({ type: 'team_plan', planId: 'plan2', plan: { ...plan, id: 'plan2' }, resolved: false, approved: null }));
    expect(other.items).toHaveLength(2);
  });

  // Карточка остановки переиздаётся сервером при ответе человека (resolved + выбранная
  // кнопка) с тем же escalationId — иначе в ленте оседали бы две карточки одной остановки
  it('team_escalation обновляет карточку по escalationId, а не плодит дубли', () => {
    const actions = [{ id: 'answer', label: 'Ответить' }, { id: 'reassign', label: 'Отдать другому' }];
    const first = run([{
      type: 'team_escalation', escalationId: 'e1', kind: 'blocker',
      title: 'Исполнитель застрял', details: 'Нет доступа к продовой базе трат',
      actions, taskId: 't1', wave: 2, resolved: false, chosenActionId: null,
    }]);
    expect(first.items).toHaveLength(1);
    expect(first.items[0]).toMatchObject({
      kind: 'team_escalation', escalationId: 'e1',
      escalation: { id: 'e1', kind: 'blocker', title: 'Исполнитель застрял', wave: 2, resolved: false },
    });

    // Ответ человека: та же карточка гаснет с отметкой выбранного действия
    const second = applyServerMessage(first, msg({
      type: 'team_escalation', escalationId: 'e1', kind: 'blocker',
      title: 'Исполнитель застрял', details: 'Нет доступа к продовой базе трат',
      actions, taskId: 't1', wave: 2, resolved: true, chosenActionId: 'reassign',
    }));
    expect(second.items).toHaveLength(1);
    expect((second.items[0] as Extract<ChatItem, { kind: 'team_escalation' }>).escalation)
      .toMatchObject({ resolved: true, chosenActionId: 'reassign' });

    // Другой escalationId — отдельная карточка
    const other = applyServerMessage(second, msg({
      type: 'team_escalation', escalationId: 'e2', kind: 'waveGate',
      title: 'Волна 2 закрыта: 3 из 3. Запустить волну 3?', details: '',
      actions: [{ id: 'runNext', label: 'Запустить' }], taskId: null, wave: 2,
      resolved: false, chosenActionId: null,
    }));
    expect(other.items).toHaveLength(2);
  });

  // Виды карточек добавляются на бэке (waveAdded в Э5), а фронт живёт своим релизом:
  // незнакомый токен обязан осесть в ленте карточкой, а не уронить её или потеряться
  it('team_escalation с незнакомым kind попадает в ленту как есть', () => {
    const state = run([{
      type: 'team_escalation', escalationId: 'e9',
      kind: 'somethingNewFromBackend' as TeamEscalationKind,
      title: 'Что-то новое', details: 'Подробности',
      actions: [{ id: 'stop', label: 'Остановить' }], taskId: null, wave: 1,
      resolved: false, chosenActionId: null,
    }]);
    expect(state.items).toHaveLength(1);
    expect(state.items[0]).toMatchObject({
      kind: 'team_escalation',
      escalation: { kind: 'somethingNewFromBackend', title: 'Что-то новое', resolved: false },
    });
  });
});

// Жизненный цикл вызова планировщика (три состояния контракта: start / success / отказ).
// Транзитное событие — карточку плана/отказа не подменяет, только ведёт живой флаг
// ChatState.teamPlanning (плашка «идёт» в ChatPanel) и добавляет строку-итог на успехе
describe('applyServerMessage: team_planning', () => {
  const planningMsg = (over: Partial<Extract<ServerMessage, { type: 'team_planning' }>> = {}) =>
    ({
      type: 'team_planning' as const, start: false, success: false,
      subtaskCount: 0, waveCount: 0, elapsedMs: 0, route: null, failure: null,
      promptChars: 0, responseChars: 0,
      ...over,
    });

  it('start=true — teamPlanning взводится, в ленту ничего не добавляется', () => {
    const next = run([planningMsg({ start: true })]);
    expect(next.items).toEqual([]);
    expect(next.teamPlanning).toEqual({ startedAt: expect.any(Number), personaId: null });
  });

  it('start=true с personaId — взводится с этой персоной для карточки планировщика', () => {
    const next = run([planningMsg({ start: true, personaId: 'p-planner' })]);
    expect(next.teamPlanning).toEqual({ startedAt: expect.any(Number), personaId: 'p-planner' });
  });

  it('success=true — teamPlanning гасится, в ленту добавляется одна строка-итог', () => {
    const running = run([planningMsg({ start: true })]);
    const next = applyServerMessage(running, msg(planningMsg({
      start: false, success: true, subtaskCount: 5, waveCount: 2, elapsedMs: 46_000,
    })));
    expect(next.teamPlanning).toBeNull();
    expect(next.items).toEqual([
      { kind: 'team_planning_done', subtaskCount: 5, waveCount: 2, elapsedMs: 46_000 },
    ]);
  });

  it('success=false (отказ) — teamPlanning гасится, лента не трогается (карточка отказа придёт своим путём)', () => {
    const running = run([planningMsg({ start: true })]);
    const next = applyServerMessage(running, msg(planningMsg({
      start: false, success: false, failure: 'Планировщик не уложился во время',
    })));
    expect(next.teamPlanning).toBeNull();
    expect(next.items).toEqual([]);
  });
});

// --- result / error / exited / file_changed ---

describe('applyServerMessage: завершение хода', () => {
  it('result снимает isWaiting и добавляет итог с usage', () => {
    const usage = { inputTokens: 10, outputTokens: 5, cacheReadTokens: 1, cacheCreationTokens: 2 };
    const next = run(
      [{ type: 'result', subtype: 'success', durationMs: 100, numTurns: 2, usage, totalCostUsd: 0.01 }],
      state({ isWaiting: true }),
    );
    expect(next.isWaiting).toBe(false);
    expect(next.items[0]).toMatchObject({ kind: 'result', subtype: 'success', usage, totalCostUsd: 0.01 });
  });

  // Индикатор prompt cache (фича «Индикатор prompt cache») читает ленту: если редьюсер
  // не положит promptCache из result-сообщения в item — циферблату нечего показывать.
  it('result пробрасывает promptCache сообщения в item ленты', () => {
    const promptCache = { readTokens: 1200, writtenTokens: 800, anchorAtMs: 1_700_000_000_000, ttl: '1h', missReason: 'none' };
    const next = run(
      [{ type: 'result', subtype: 'success', durationMs: 100, numTurns: 2, promptCache }],
      state({ isWaiting: true }),
    );
    expect(next.items[0]).toMatchObject({ kind: 'result', promptCache });
  });

  it('result без promptCache на проводе — в item ничего не подставляется', () => {
    const next = run(
      [{ type: 'result', subtype: 'success', durationMs: 100, numTurns: 1 }],
      state({ isWaiting: true }),
    );
    expect((next.items[0] as { promptCache?: unknown }).promptCache).toBeUndefined();
  });

  it('result клеит модель хода постам этого хода', () => {
    const next = run([
      { type: 'text_delta', text: 'ответ' },
      { type: 'result', subtype: 'success', durationMs: 100, numTurns: 1, usageModel: 'claude-opus-4-8' },
    ]);
    expect(next.items[0]).toMatchObject({ kind: 'text', text: 'ответ', model: 'claude-opus-4-8' });
  });

  // Смена модели по ходу разговора: у каждого поста должна остаться СВОЯ модель,
  // иначе лента задним числом переписывала бы историю под текущую
  it('result не перебивает модель постов прошлого хода', () => {
    const next = run([
      { type: 'text_delta', text: 'первый' },
      { type: 'result', subtype: 'success', durationMs: 100, numTurns: 1, usageModel: 'claude-haiku-4-5' },
      { type: 'text_delta', text: 'второй' },
      { type: 'result', subtype: 'success', durationMs: 100, numTurns: 1, usageModel: 'claude-opus-4-8' },
    ]);
    const texts = next.items.filter(i => i.kind === 'text');
    expect(texts).toHaveLength(2);
    expect(texts[0]).toMatchObject({ model: 'claude-haiku-4-5' });
    expect(texts[1]).toMatchObject({ model: 'claude-opus-4-8' });
  });

  it('result не помечает моделью текст сабагента', () => {
    const next = run([
      { type: 'agent_text', parentToolUseId: 'task1', text: 'от сабагента' },
      { type: 'result', subtype: 'success', durationMs: 100, numTurns: 1, usageModel: 'claude-opus-4-8' },
    ]);
    expect(next.items[0]).toMatchObject({ kind: 'text', parentToolUseId: 'task1' });
    expect((next.items[0] as { model?: string }).model).toBeUndefined();
  });

  it('текстовому посту проставляется время', () => {
    const next = run([{ type: 'text_delta', text: 'привет' }]);
    expect((next.items[0] as { ts?: number }).ts).toBeGreaterThan(0);
  });

  it('error снимает isWaiting, ошибка с возможностью повтора', () => {
    const next = run([{ type: 'error', text: 'упало' }], state({ isWaiting: true }));
    expect(next.isWaiting).toBe(false);
    expect(next.items).toEqual([{ kind: 'error', text: 'упало', canRetry: true }]);
  });

  // Отказ ДО приёма реплики (исход хаба refused, контракт b49bb364): своего баллона в ленте
  // нет, и «Повторить» отправил бы предыдущую реплику — сервер несёт canRetry=false, live-
  // карточка с ним сходится с историей после F5 (normalizeHistory даёт false)
  it('error с серверным canRetry=false — карточка без повтора', () => {
    const next = run([{ type: 'error', text: 'не принято', canRetry: false }], state({ isWaiting: true }));
    expect(next.isWaiting).toBe(false);
    expect(next.items).toEqual([{ kind: 'error', text: 'не принято', canRetry: false }]);
  });

  // null — сервер признак не выставил: обычные сбои провайдера на новый контракт не переводим
  it('error с canRetry=null — прежнее поведение: карточка с повтором', () => {
    const next = run([{ type: 'error', text: 'сбой', canRetry: null }]);
    expect(next.items).toEqual([{ kind: 'error', text: 'сбой', canRetry: true }]);
  });

  it('file_changed добавляется в ленту', () => {
    const next = run([{ type: 'file_changed', path: 'src/a.ts', added: 3, removed: 1 }]);
    expect(next.items).toEqual([{ kind: 'file_changed', path: 'src/a.ts', added: 3, removed: 1 }]);
  });

  it('file_changed того же файла за ход — одна строка с суммой дельт', () => {
    const next = run([
      { type: 'file_changed', path: 'src/a.ts', added: 3, removed: 1 },
      { type: 'file_changed', path: 'src/b.ts', added: 2, removed: 0 },
      { type: 'file_changed', path: 'src/a.ts', added: 5, removed: 4 },
    ]);
    expect(next.items).toEqual([
      { kind: 'file_changed', path: 'src/a.ts', added: 8, removed: 5, external: false },
      { kind: 'file_changed', path: 'src/b.ts', added: 2, removed: 0 },
    ]);
  });

  it('file_changed: внешняя правка (без заявки) помечается external', () => {
    const next = run([{ type: 'file_changed', path: 'src/a.ts', added: 3, removed: 1, external: true }]);
    expect(next.items).toEqual([{ kind: 'file_changed', path: 'src/a.ts', added: 3, removed: 1, external: true }]);
  });

  it('file_changed: если хоть один вклад от модели — итог не external', () => {
    const next = run([
      { type: 'file_changed', path: 'src/a.ts', added: 3, removed: 1, external: true },
      { type: 'file_changed', path: 'src/a.ts', added: 2, removed: 0, external: false },
    ]);
    expect(next.items).toEqual([{ kind: 'file_changed', path: 'src/a.ts', added: 5, removed: 1, external: false }]);
  });

  it('file_changed того же файла в РАЗНЫХ ходах (через result) — две строки', () => {
    const next = run([
      { type: 'file_changed', path: 'src/a.ts', added: 3, removed: 1 },
      { type: 'result', subtype: 'success', durationMs: 100, numTurns: 1, totalCostUsd: 0.01 },
      { type: 'file_changed', path: 'src/a.ts', added: 2, removed: 0 },
    ]);
    const changes = next.items.filter(it => it.kind === 'file_changed');
    expect(changes).toEqual([
      { kind: 'file_changed', path: 'src/a.ts', added: 3, removed: 1 },
      { kind: 'file_changed', path: 'src/a.ts', added: 2, removed: 0 },
    ]);
  });

  it('exited при isWaiting без завершающего элемента → аварийный session_ended', () => {
    const next = run([{ type: 'exited' }], state({ isWaiting: true, items: [{ kind: 'text', text: 'полответа' }] }));
    expect(next.isWaiting).toBe(false);
    expect(next.items[next.items.length - 1]).toEqual({ kind: 'session_ended' });
  });

  it('exited после interrupted — не аварийный, session_ended не добавляется', () => {
    const next = run([{ type: 'exited' }], state({ isWaiting: true, items: [{ kind: 'interrupted' }] }));
    expect(next.isWaiting).toBe(false);
    expect(next.items).toEqual([{ kind: 'interrupted' }]);
  });

  it('exited без ожидания — просто снимает isWaiting', () => {
    const next = run([{ type: 'exited' }], state({ items: [{ kind: 'text', text: 'готово' }] }));
    expect(next.items).toEqual([{ kind: 'text', text: 'готово' }]);
  });
});

// --- exited: fail-safe закрытие bg-карточек ---

describe('applyServerMessage: exited закрывает фоновые карточки', () => {
  // Квитанция фонового запуска — по ней UI отличает bg-карточку от обычного tool_use
  const bgToolUse = (id: string, extra: Partial<Extract<ChatItem, { kind: 'tool_use' }>> = {}): ChatItem =>
    toolUse(id, { result: 'Async agent launched successfully. agentId: a1', ...extra });

  it('открытая bg-карточка переводится в «прервано» (bgDone + bgAborted)', () => {
    const next = run([{ type: 'exited' }], state({ items: [bgToolUse('t1')] }));
    expect(next.items[0]).toMatchObject({ kind: 'tool_use', id: 't1', bgDone: true, bgAborted: true });
  });

  it('закрываются все открытые bg-карточки разом, обычный tool_use не трогается', () => {
    const next = run([{ type: 'exited' }], state({
      items: [bgToolUse('t1'), toolUse('t2', { result: 'ok' }), bgToolUse('t3')],
    }));
    expect(next.items[0]).toMatchObject({ bgDone: true, bgAborted: true });
    expect(next.items[1]).not.toHaveProperty('bgDone');
    expect(next.items[2]).toMatchObject({ bgDone: true, bgAborted: true });
  });

  it('уже завершённая bg-карточка (успех) не перетирается в «прервано»', () => {
    const initial = state({ items: [bgToolUse('t1', { bgDone: true })] });
    const next = run([{ type: 'exited' }], initial);
    expect(next.items[0]).toMatchObject({ bgDone: true });
    expect(next.items[0]).not.toHaveProperty('bgAborted', true);
    expect(next.items).toBe(initial.items);
  });

  it('bg-карточка, прерванная ранее событием, сохраняет свой терминальный статус', () => {
    const initial = state({ items: [bgToolUse('t1', { bgDone: true, bgAborted: true })] });
    const next = run([{ type: 'exited' }], initial);
    expect(next.items).toBe(initial.items);
  });

  it('bg-карточка workflow (Transcript dir) тоже закрывается', () => {
    const wf = toolUse('w1', { name: 'Workflow', result: 'Workflow launched in background. Transcript dir: /tmp/x' });
    const next = run([{ type: 'exited' }], state({ items: [wf] }));
    expect(next.items[0]).toMatchObject({ bgDone: true, bgAborted: true });
  });

  it('workflow, завершённый вотчером (workflowDone), fail-safe не трогает — успех не превращается в «прервано»', () => {
    // workflowDone — независимый канал завершения workflow (вотчер workflow_progress),
    // он может прийти раньше структурного bg_agent_done; exited не должен его перетирать
    const wf = toolUse('w1', { name: 'Workflow', result: 'Workflow launched in background. Transcript dir: /tmp/x', workflowDone: true });
    const initial = state({ items: [wf] });
    const next = run([{ type: 'exited' }], initial);
    expect(next.items).toBe(initial.items);
    expect(next.items[0]).not.toHaveProperty('bgAborted');
    // И опоздавший настоящий bg_agent_done(aborted: false) доезжает — карточка не залипла
    const done = run([{ type: 'bg_agent_done', toolUseIds: ['w1'], aborted: false }], next);
    expect(done.items[0]).toMatchObject({ bgDone: true });
    expect(done.items[0]).not.toHaveProperty('bgAborted', true);
  });

  it('tool_use без результата (ещё не bg) fail-safe не помечает', () => {
    const initial = state({ items: [toolUse('t1')] });
    const next = run([{ type: 'exited' }], initial);
    expect(next.items).toBe(initial.items);
  });

  it('повторный exited без открытых bg-карточек — no-op (items той же ссылкой)', () => {
    const initial = state({ items: [{ kind: 'text', text: 'готово' }, toolUse('t9', { result: 'ok' })] });
    const next = run([{ type: 'exited' }], initial);
    expect(next.items).toBe(initial.items);
    const again = run([{ type: 'exited' }], next);
    expect(again.items).toBe(next.items);
  });

  it('fail-safe сочетается с аварийным session_ended: карточки закрыты, разделитель добавлен', () => {
    const next = run([{ type: 'exited' }], state({ isWaiting: true, items: [bgToolUse('t1')] }));
    expect(next.items[0]).toMatchObject({ bgDone: true, bgAborted: true });
    expect(next.items[next.items.length - 1]).toEqual({ kind: 'session_ended' });
  });
});

// --- rate_limit / fal_cost / прочие ---

describe('applyServerMessage: телеметрия', () => {
  it('rate_limit хранит последнее значение по каждому окну', () => {
    const next = run([
      { type: 'rate_limit', limitType: 'five_hour', utilization: 0.3, status: 'allowed' },
      { type: 'rate_limit', limitType: 'seven_day', utilization: 0.1 },
      { type: 'rate_limit', limitType: 'five_hour', utilization: 0.5, status: 'allowed_warning' },
    ]);
    expect(Object.keys(next.rateLimits).sort()).toEqual(['five_hour', 'seven_day']);
    expect(next.rateLimits.five_hour).toMatchObject({ utilization: 0.5, status: 'allowed_warning' });
    expect(next.items).toEqual([]); // в ленту не пишется
  });

  it('fal_cost добавляется один раз, дубль по requestId игнорируется (та же ссылка)', () => {
    const first = run([{ type: 'fal_cost', requestId: 'rq1', costUsd: 0.05 }]);
    expect(first.items).toHaveLength(1);
    const second = applyServerMessage(first, msg({ type: 'fal_cost', requestId: 'rq1', costUsd: 0.05 }));
    expect(second).toBe(first);
  });

  it('truncated и redacted_thinking добавляются в ленту', () => {
    const next = run([{ type: 'truncated' }, { type: 'redacted_thinking' }]);
    expect(next.items).toEqual([{ kind: 'truncated' }, { kind: 'redacted_thinking' }]);
  });
});

// --- Компакция контекста ---

describe('applyServerMessage: компакция', () => {
  it('compact_status compacting → isCompacting', () => {
    const next = run([{ type: 'compact_status', status: 'compacting' }]);
    expect(next.isCompacting).toBe(true);
  });

  it('failed с «not enough messages» → мягкий note без ошибки в ленте', () => {
    const next = run(
      [{ type: 'compact_status', compactResult: 'failed', compactError: 'Not enough messages to compact' }],
      state({ isCompacting: true }),
    );
    expect(next.isCompacting).toBe(false);
    expect(next.compactNote).toBe('Пока нечего сжимать — слишком мало сообщений.');
    expect(next.items).toEqual([]);
  });

  it('failed с другой ошибкой → красная плашка error без повтора', () => {
    const next = run(
      [{ type: 'compact_status', compactResult: 'failed', compactError: 'boom' }],
      state({ isCompacting: true }),
    );
    expect(next.compactNote).toBeUndefined();
    expect(next.items).toEqual([{ kind: 'error', text: 'Не удалось сжать контекст: boom', canRetry: false }]);
  });

  it('compact_boundary добавляет маркер и сбрасывает isCompacting/note', () => {
    const next = run(
      [{ type: 'compact_boundary', trigger: 'manual', preTokens: 100_000, postTokens: 10_000 }],
      state({ isCompacting: true, compactNote: 'старый note' }),
    );
    expect(next.isCompacting).toBe(false);
    expect(next.compactNote).toBeUndefined();
    expect(next.items).toEqual([{ kind: 'compact_boundary', trigger: 'manual', preTokens: 100_000, postTokens: 10_000 }]);
  });
});

// --- status_changed / необрабатываемые типы ---

describe('applyServerMessage: статусы и no-op', () => {
  it.each(['working', 'waiting'] as const)('status_changed %s → isWaiting=true', (status) => {
    expect(run([{ type: 'status_changed', status }]).isWaiting).toBe(true);
  });

  it.each(['active', 'error', 'finished', 'orphaned'] as const)('status_changed %s → isWaiting=false', (status) => {
    expect(run([{ type: 'status_changed', status }], state({ isWaiting: true })).isWaiting).toBe(false);
  });

  it('status_changed starting не трогает состояние', () => {
    const initial = state({ isWaiting: true });
    expect(applyServerMessage(initial, msg({ type: 'status_changed', status: 'starting' }))).toBe(initial);
  });

  it('notification не меняет состояние (та же ссылка)', () => {
    const initial = state({ items: [{ kind: 'text', text: 'x' }] });
    const next = applyServerMessage(initial, msg({ type: 'notification', title: 't', body: 'b', kind: 'info' }));
    expect(next).toBe(initial);
  });
});

// --- composer_restore (возврат прерванного сообщения в композер) ---

describe('composer_restore', () => {
  it('событие кладёт снимок с монотонным seq', () => {
    const first = run([{ type: 'composer_restore', text: 'привет', attachedPaths: ['a.ts'], mode: 'plan' }]);
    expect(first.composerRestore).toEqual({ text: 'привет', attachedPaths: ['a.ts'], mode: 'plan', seq: 1 });
    const second = applyServerMessage(first, msg({ type: 'composer_restore', text: 'привет' }));
    expect(second.composerRestore).toEqual({ text: 'привет', attachedPaths: null, mode: null, seq: 2 });
  });

  it('consumeComposerRestore гасит применённую команду — воскресить нечего', () => {
    const withRestore = run([{ type: 'composer_restore', text: 'привет' }]);
    expect(consumeComposerRestore(withRestore).composerRestore).toBeNull();
  });

  it('consumeComposerRestore на пустой команде возвращает то же состояние', () => {
    const initial = state();
    expect(consumeComposerRestore(initial)).toBe(initial);
  });
});

// --- normalizeHistory ---

// --- work_loop_stopped: остановка цикла «до готово» ---

describe('applyServerMessage: work_loop_stopped', () => {
  it('добавляет системную строку с готовым текстом и причиной', () => {
    const next = run([{ type: 'work_loop_stopped', reason: 'limit', text: 'Цикл остановлен: исчерпан лимит в 10 ходов.' }]);
    expect(next.items).toEqual([
      { kind: 'work_loop_stopped', reason: 'limit', text: 'Цикл остановлен: исчерпан лимит в 10 ходов.' },
    ]);
  });

  it('переживает перезагрузку — persisted kind, поднимается из истории как есть', () => {
    const raw = [{ kind: 'work_loop_stopped', reason: 'manual', text: 'Цикл остановлен вами. Текущий ход продолжает работу.' }];
    expect(normalizeHistory(raw)).toEqual(raw);
  });
});

// --- feature_workflow_confirmed: карточка авто-выбора маршрута (B2, разрез 6c51a42a §4) ---
// Инвариант шага: карточка на фичу ровно одна на всех путях — первый live, повторный live
// (веерная рассылка), история+live, устаревшая история после live. Разные фичи — свои карточки.

describe('applyServerMessage: feature_workflow_confirmed', () => {
  const wf = (featureId: string, over: Partial<Record<string, unknown>> = {}): Omit<ServerMessage, 'sessionId'> =>
    ({
      type: 'feature_workflow_confirmed', featureId, projectId: 'p1',
      featureTitle: 'Фича «Тест»', templateId: 'builtin-full-cycle', templateName: 'Полный цикл',
      skipped: ['design', 'qa'], confirmationSource: 'model', timestamp: 1700000000000,
      ...over,
    }) as Omit<ServerMessage, 'sessionId'>;
  const wfId = (i: ChatItem): string => (i as Extract<ChatItem, { kind: 'feature_workflow_confirmed' }>).featureId;

  it('добавляет карточку с полным составом события', () => {
    const next = run([wf('f1')]);
    expect(next.items).toEqual([{
      kind: 'feature_workflow_confirmed', featureId: 'f1', projectId: 'p1',
      featureTitle: 'Фича «Тест»', templateId: 'builtin-full-cycle', templateName: 'Полный цикл',
      skipped: ['design', 'qa'], confirmationSource: 'model', timestamp: 1700000000000,
    }]);
  });

  it('повторный live того же featureId — одна карточка (состояние той же ссылкой)', () => {
    const first = run([wf('f1')]);
    const second = applyServerMessage(first, msg(wf('f1')));
    expect(second).toBe(first);
    expect(second.items).toHaveLength(1);
  });

  it('два разных featureId — карточка на каждую фичу', () => {
    const next = run([wf('f1'), wf('f2', { featureTitle: 'Фича «Другая»' })]);
    expect(next.items.map(wfId)).toEqual(['f1', 'f2']);
  });

  it('история + повторный live — карточка остаётся одной', () => {
    const raw = [
      { kind: 'user_message', text: 'заведи фичу', timestamp: 1 },
      { kind: 'feature_workflow_confirmed', featureId: 'f1', projectId: 'p1', featureTitle: 'Фича «Тест»',
        templateId: 'builtin-full-cycle', templateName: 'Полный цикл', skipped: [],
        confirmationSource: 'default', timestamp: 2 },
    ];
    const items = normalizeHistory(raw);
    // запись истории поднимается как есть: тот же состав, что у live-события
    expect(items[1]).toEqual(raw[1]);
    const initial = state({ items });
    const next = applyServerMessage(initial, msg(wf('f1')));
    expect(next).toBe(initial);
    expect(next.items.filter(i => i.kind === 'feature_workflow_confirmed')).toHaveLength(1);
  });

  it('карточка — stored kind: считается в сверке длин в обе стороны', () => {
    const u = (text: string): ChatItem => ({ kind: 'user_message', text });
    const card: ChatItem = {
      kind: 'feature_workflow_confirmed', featureId: 'f1', projectId: 'p1', featureTitle: 'Ф',
      templateId: 't', templateName: 'Полный цикл', skipped: [], confirmationSource: 'model', timestamp: 2,
    };
    // история с карточкой новее живой ленты без неё
    expect(serverHistoryNewer([u('в'), card], [u('в')])).toBe(true);
    // устаревшая история без карточки не новее живой ленты с ней
    expect(serverHistoryNewer([u('в')], [u('в'), card])).toBe(false);
  });
});

describe('adoptServerHistory: карточка маршрута переживает подмену', () => {
  const u = (text: string): ChatItem => ({ kind: 'user_message', text });
  const t = (text: string): ChatItem => ({ kind: 'text', text });
  const res = (): ChatItem => ({ kind: 'result', subtype: 'success', durationMs: 1, numTurns: 1 });
  const perm = (requestId: string): ChatItem =>
    ({ kind: 'permission_request', requestId, toolName: 'Bash', toolInput: { command: 'ls' }, resolved: false });
  const card = (featureId: string): ChatItem => ({
    kind: 'feature_workflow_confirmed', featureId, projectId: 'p1', featureTitle: 'Ф',
    templateId: 't', templateName: 'Полный цикл', skipped: [], confirmationSource: 'model', timestamp: 2,
  });

  it('устаревшая история (ход кончен) не удаляет уже пришедшую live-карточку: переносится в конец', () => {
    // Снимок снят до записи карточки (AppendStoredOnceAsync ещё не отработал), а live уже
    // доехал. «Конец хода» не делает карточку зомби: бэкенд пишет её в историю до рассылки,
    // поэтому следующая загрузка её принесёт — до того момента карточка живая
    const server: ChatItem[] = [u('делай'), t('готово'), res()];
    const out = adoptServerHistory(server, [u('делай'), card('f1')], true);
    expect(out.slice(0, 3)).toEqual(server);
    expect(out.at(-1)).toMatchObject({ kind: 'feature_workflow_confirmed', featureId: 'f1' });
  });

  // W3 A2: serverItems — окно последних записей, а не вся история. Отсутствие СТАРОЙ
  // карточки в окне — норма (она в ранней части, догрузится «Показать ранее»): перенос
  // её в конец ленты плодил бы фантомную копию при каждой подмене — дефект «карточка
  // маршрута появляется снова после каждого доклада исполнителя»
  it('оконная выборка (не вся история) не переносит карточку в конец ленты', () => {
    const server: ChatItem[] = [u('делай'), t('готово'), res()];
    const prev: ChatItem[] = [u('делай'), card('f1'), t('готово'), res()];
    expect(adoptServerHistory(server, prev, false)).toBe(server);
    // Та же пара с пометкой «вся история» — перенос работает (гонка снимка до записи)
    expect(adoptServerHistory(server, prev, true).at(-1))
      .toMatchObject({ kind: 'feature_workflow_confirmed', featureId: 'f1' });
  });

  it('в истории уже есть та же карточка — второй не плодим (той же ссылкой)', () => {
    const server: ChatItem[] = [u('делай'), card('f1'), res()];
    expect(adoptServerHistory(server, [u('делай'), card('f1')], true)).toBe(server);
  });

  it('идущий ход: карточка переносится вместе с нерешённым permission_request, порядок prev сохранён', () => {
    const server: ChatItem[] = [u('делай'), t('работаю…')];
    const prev: ChatItem[] = [u('делай'), card('f1'), perm('r1')];
    const out = adoptServerHistory(server, prev, true);
    expect(out.slice(2).map(i => i.kind)).toEqual(['feature_workflow_confirmed', 'permission_request']);
  });

  it('карточек в prev нет — serverItems как есть (той же ссылкой), и при конченом ходе', () => {
    const ongoing: ChatItem[] = [u('делай'), t('работаю…')];
    expect(adoptServerHistory(ongoing, [u('делай')])).toBe(ongoing);
    const ended: ChatItem[] = [u('делай'), t('готово'), res()];
    expect(adoptServerHistory(ended, [u('делай')])).toBe(ended);
  });
});

describe('normalizeHistory: interrupted', () => {
  it('отметка «Стоп» из истории — элемент interrupted со временем, «Повторить» живёт', () => {
    const items = normalizeHistory([
      { kind: 'user_message', text: 'сделай отчёт', timestamp: 1 },
      { kind: 'text', text: 'начинаю', timestamp: 2 },
      { kind: 'interrupted', timestamp: 3 },
    ]);
    expect(items[2]).toEqual({ kind: 'interrupted', ts: 3 });
    expect(retryableInterruptedIndex(items)).toBe(2);
  });

  it('отметка считается при сверке с живой лентой — перезагрузка её не дублирует', () => {
    const server = normalizeHistory([{ kind: 'user_message', text: 'в' }, { kind: 'interrupted', timestamp: 3 }]);
    const live: ChatItem[] = [{ kind: 'user_message', text: 'в' }, { kind: 'interrupted' }];
    expect(serverHistoryNewer(server, live)).toBe(false);
    expect(serverHistoryNewer(server, [{ kind: 'user_message', text: 'в' }])).toBe(true);
  });
});

describe('normalizeHistory', () => {
  it('thinking из истории свёрнут, error без повтора, остальное как есть', () => {
    const raw = [
      { kind: 'thinking', text: 'мысль', expanded: true },
      { kind: 'error', text: 'ошибка', canRetry: true },
      { kind: 'text', text: 'обычный' },
    ];
    expect(normalizeHistory(raw)).toEqual([
      { kind: 'thinking', text: 'мысль', expanded: false },
      { kind: 'error', text: 'ошибка', canRetry: false },
      { kind: 'text', text: 'обычный' },
    ]);
  });

  it('пустая история → пустой список', () => {
    expect(normalizeHistory([])).toEqual([]);
  });

  // StoredModelSwitchedMessage (model_switched) — пометка «Ответила …» переживает
  // перезагрузку страницы: поля с диска (model/previousModel/reason) переносятся как есть
  it('model_switched из истории восстанавливает пометку подмены модели', () => {
    const raw = [
      { kind: 'model_switched', model: 'deepseek-chat', previousModel: 'claude-opus-4-8', reason: 'rate_limit' },
    ];
    expect(normalizeHistory(raw)).toEqual([
      { kind: 'model_switched', model: 'deepseek-chat', previousModel: 'claude-opus-4-8', reason: 'rate_limit' },
    ]);
  });

  // Details с диска (StoredModelSwitchedMessage.Details) — «Подробности» маркера
  // переживают F5 вместе с самой пометкой
  it('model_switched из истории несёт details погашенной ошибки', () => {
    const raw = [
      { kind: 'model_switched', model: 'glm-5.2', previousModel: 'claude-opus-4-8', reason: 'provider_error', details: 'API Error: 529 Overloaded' },
    ];
    expect(normalizeHistory(raw)).toEqual([
      { kind: 'model_switched', model: 'glm-5.2', previousModel: 'claude-opus-4-8', reason: 'provider_error', details: 'API Error: 529 Overloaded' },
    ]);
  });

  // История старых чатов хранит пару «ошибка провайдера + подмена»: карточку не рисуем,
  // сырой текст уводим в «Подробности» маркера
  it('пара «ошибка + подмена» из истории схлопывается в один маркер', () => {
    const raw = [
      { kind: 'user_message', text: 'вопрос' },
      { kind: 'error', text: 'API Error: 529 Overloaded' },
      // session_started новой попытки между ошибкой и маркером окно поиска не рвёт
      { kind: 'session_started', model: 'glm-5.2', mode: 'default' },
      { kind: 'model_switched', model: 'glm-5.2', previousModel: 'claude-opus-4-8', reason: 'provider_error' },
      { kind: 'text', text: 'ответ' },
    ];
    expect(normalizeHistory(raw)).toEqual([
      { kind: 'user_message', text: 'вопрос' },
      { kind: 'session_started', model: 'glm-5.2', mode: 'default' },
      { kind: 'model_switched', model: 'glm-5.2', previousModel: 'claude-opus-4-8', reason: 'provider_error', details: 'API Error: 529 Overloaded' },
      { kind: 'text', text: 'ответ' },
    ]);
  });

  // Подмены следом не было — ход не состоялся, красная карточка из истории остаётся
  it('ошибка без подмены следом остаётся в истории карточкой', () => {
    const raw = [
      { kind: 'error', text: 'Ход прервался — что-то пошло не так на стороне сервера.' },
      { kind: 'text', text: 'ответ' },
    ];
    expect(normalizeHistory(raw)).toEqual([
      { kind: 'error', text: 'Ход прервался — что-то пошло не так на стороне сервера.', canRetry: false },
      { kind: 'text', text: 'ответ' },
    ]);
  });

  // В истории поле зовётся timestamp, в ленте — ts. Без перекладывания панель поста
  // после перезагрузки оставалась бы без времени, хотя на диске оно есть
  it('timestamp из истории становится ts, модель переносится как есть', () => {
    const raw = [
      { kind: 'user_message', text: 'вопрос', timestamp: 1785517625484 },
      { kind: 'text', text: 'ответ', timestamp: 1785517630000, model: 'claude-opus-4-8' },
    ];
    expect(normalizeHistory(raw)).toEqual([
      { kind: 'user_message', text: 'вопрос', ts: 1785517625484 },
      { kind: 'text', text: 'ответ', ts: 1785517630000, model: 'claude-opus-4-8' },
    ]);
  });

  // Старая история поля не несёт — ts просто не появляется, ничего не падает
  it('история без timestamp остаётся без ts', () => {
    expect(normalizeHistory([{ kind: 'text', text: 'старый' }]))
      .toEqual([{ kind: 'text', text: 'старый' }]);
  });

  it('bgDone из stored tool_use переносится в ChatItem', () => {
    const raw = [
      { kind: 'tool_use', id: 't1', name: 'Agent', input: { run_in_background: true }, result: 'Async agent launched successfully', bgDone: true },
    ];
    expect(normalizeHistory(raw)[0]).toMatchObject({ kind: 'tool_use', id: 't1', bgDone: true });
  });

  it('workflow_progress вмерживается в свой tool_use и не рендерится отдельным элементом', () => {
    const agents = [{ id: 'a1', prompt: 'сделай', isDone: true }];
    const raw = [
      { kind: 'tool_use', id: 'wf1', name: 'Workflow', input: {}, result: 'Transcript dir: /x' },
      { kind: 'text', text: 'после' },
      { kind: 'workflow_progress', toolUseId: 'wf1', isDone: false, agents },
    ];
    const items = normalizeHistory(raw);
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({ kind: 'tool_use', id: 'wf1', workflowAgents: agents, workflowDone: false });
    expect(items[0]).not.toHaveProperty('workflowAborted');
  });

  it('workflow_progress с aborted помечает tool_use как workflowAborted', () => {
    const raw = [
      { kind: 'tool_use', id: 'wf1', name: 'Workflow', input: {} },
      { kind: 'workflow_progress', toolUseId: 'wf1', isDone: false, aborted: true, agents: [] },
    ];
    const items = normalizeHistory(raw);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ workflowDone: false, workflowAborted: true });
  });

  it('workflow_progress без парного tool_use молча пропускается', () => {
    const raw = [
      { kind: 'text', text: 'один' },
      { kind: 'workflow_progress', toolUseId: 'нет-такого', isDone: true, agents: [] },
    ];
    expect(normalizeHistory(raw)).toEqual([{ kind: 'text', text: 'один' }]);
  });
});

// --- createHistoryNormalizer: золотые тесты H4 ---
// Инкрементальная нормализация (снимок на границе + продолжение от него) обязана
// давать ровно тот же массив, что полный normalizeHistory: нормализация — левый
// свёртка, состояние на границе — полное его продолжение. Каждая грань свёртки,
// которая видит записи ДО границы (derive-перенос, фолбэк даты, merge в чужой
// tool_use, схлопывание «ошибка+подмена»), — отдельным случаем: разрыв ровно по
// месту, где эта грань переходит границу.

describe('createHistoryNormalizer: золотые — инкремент равно сильному normalizeHistory', () => {
  const golden = (raw: unknown[], split: number, opts?: { deriveSpeakers?: boolean }) => {
    const full = normalizeHistory(raw, opts);
    const first = createHistoryNormalizer(opts);
    for (const m of raw.slice(0, split)) first.feed(m);
    const state = first.snapshot();
    const second = createHistoryNormalizer(opts);
    second.seed(state);
    for (const m of raw.slice(split)) second.feed(m);
    expect(second.result()).toEqual(full);
  };

  it('derive-разделитель на стыке префикса и хвоста', () => {
    golden([
      { kind: 'user_message', text: 'привет' },
      { kind: 'text', text: 'ответ первой', personaId: 'p1' },
      { kind: 'result', subtype: 'success' },
      { kind: 'user_message', text: 'а вторая?' },
      { kind: 'text', text: 'ответ второй', personaId: 'p2' },
      { kind: 'result', subtype: 'success' },
    ], 3, { deriveSpeakers: true });
  });

  it('фолбэк даты error без своей даты через границу', () => {
    golden([
      { kind: 'user_message', text: 'вопрос', timestamp: 100 },
      { kind: 'text', text: 'ответ', timestamp: 200 },
      { kind: 'result', subtype: 'success' },
      { kind: 'error', text: 'сорвалось на следующем ходу' },
      { kind: 'result', subtype: 'success' },
    ], 3);
  });

  it('workflow_progress из хвоста вмерживается в tool_use префикса', () => {
    golden([
      { kind: 'tool_use', id: 'wf1', name: 'Workflow', input: {}, result: 'Transcript dir: /x' },
      { kind: 'text', text: 'после' },
      { kind: 'result', subtype: 'success' },
      { kind: 'workflow_progress', toolUseId: 'wf1', isDone: true, agents: [{ id: 'a1', prompt: 'сделай', isDone: true }] },
      { kind: 'result', subtype: 'success' },
    ], 3);
  });

  it('схлопывание «ошибка + подмена» через границу: маркер в хвосте гасит ошибку префикса', () => {
    golden([
      { kind: 'user_message', text: 'вопрос' },
      { kind: 'error', text: 'API Error: 529 Overloaded' },
      { kind: 'session_started', model: 'glm-5.2', mode: 'default' },
      { kind: 'model_switched', model: 'glm-5.2', previousModel: 'claude-opus-4-8', reason: 'provider_error' },
      { kind: 'text', text: 'ответ' },
    ], 2);
  });

  it('разрыв внутри идущего хода (нестабильный хвост): частичные записи хвоста нормализуются как целиком', () => {
    golden([
      { kind: 'user_message', text: 'первый' },
      { kind: 'text', text: 'ответ 1' },
      { kind: 'result', subtype: 'success' },
      { kind: 'user_message', text: 'второй' },
      { kind: 'tool_use', id: 't2', name: 'Bash', input: {}, result: null },
      { kind: 'text', text: 'печат' },
    ], 4);
  });

  it('пустой префикс и пустой хвост: крайние границы тоже равны', () => {
    const raw = [{ kind: 'text', text: 'один' }, { kind: 'result', subtype: 'success' }];
    golden(raw, 0);
    golden(raw, raw.length);
  });

  it('снимок не мутируется продолжением: префикс курсора остаётся прежним массивом', () => {
    // В префиксе — tool_use: его карточка единственная, что нормализатор правит на
    // месте (workflow_progress перечит items[idx]); с копией ссылок ([...items])
    // такая правка осталась бы невидимой — сравнение глубоким клоном (X-3, R-L3)
    const wf = { kind: 'workflow_progress', toolUseId: 't1', isDone: true, agents: [{ id: 'a1', prompt: 'сделай', isDone: true }] };
    const raw = [{ kind: 'text', text: 'один' }, { kind: 'tool_use', id: 't1', name: 'Bash', input: {}, result: 'ok' }, { kind: 'text', text: 'два' }];
    const first = createHistoryNormalizer();
    for (const m of raw.slice(0, 2)) first.feed(m);
    const state = first.snapshot();
    const before = structuredClone(state); // глубокая копия: не только структура массива, но содержимое карточек
    const itemsBefore = state.items; // и сама идентичность массива
    const second = createHistoryNormalizer();
    second.seed(state);
    for (const m of raw.slice(2)) second.feed(m);
    // Продолжение, которое ТРОГАЕТ префикс: workflow_progress по tool_use префикса.
    // Без копирования в seed оно перечитало бы карточку снимка на месте
    second.feed(wf);
    expect(state.items).toBe(itemsBefore); // массив снимка — тот же
    expect(state).toEqual(before); // и его содержимое не изменилось — глубоко, с карточками
    // Продолжение от снимка структурно равно полной нормализации той же последовательности
    expect(second.result()).toEqual(normalizeHistory([...raw, wf]));
  });
});

// --- Фейловер провайдера: provider_limit / provider_switched ---

describe('фейловер провайдера', () => {
  const limitMsg = {
    type: 'provider_limit' as const,
    resetsAt: '2026-07-20T18:00:00Z',
    providers: [{ key: 'glm', displayName: 'GLM', model: 'glm-4.7' }],
  };

  it('provider_limit добавляет карточку-предложение', () => {
    const next = run([limitMsg]);
    expect(next.items).toEqual([
      { kind: 'provider_limit', resetsAt: '2026-07-20T18:00:00Z', providers: limitMsg.providers },
    ]);
  });

  it('повторный provider_limit при висящей карточке не плодит вторую', () => {
    const next = run([limitMsg, limitMsg]);
    expect(next.items).toHaveLength(1);
  });

  it('provider_switched гасит карточку и добавляет разделитель с label', () => {
    const next = run([
      limitMsg,
      { type: 'provider_switched', provider: 'glm', model: 'glm-4.7', label: 'Продолжено на GLM' },
    ]);
    expect(next.items).toEqual([
      { kind: 'provider_limit', resetsAt: '2026-07-20T18:00:00Z', providers: limitMsg.providers, resolved: true },
      { kind: 'provider_switched', label: 'Продолжено на GLM' },
    ]);
  });

  it('тихий фейловер пула (auto) не оставляет следов в ленте', () => {
    const next = run([{ type: 'provider_switched', provider: 'my-second', auto: true }]);
    expect(next.items).toEqual([]);
  });
});

// --- Пометка подмены модели: провалившийся ход перезапущен фолбэком на другой модели ---

describe('пометка подмены модели (провалившийся ход + фолбэк)', () => {
  const started = (model: string) =>
    ({ type: 'session_started' as const, claudeSessionId: 'c1', isResume: false, model, mode: 'default' });

  it('auto + смена модели → пометка model_switched вместо provider_switched', () => {
    const next = run([
      started('claude-opus-4-8'),
      { type: 'provider_switched', provider: 'deepseek', model: 'deepseek-chat', label: 'Автофолбэк: смена провайдера → «DeepSeek»', auto: true },
    ]);
    expect(next.items).toEqual([
      { kind: 'session_started', model: 'claude-opus-4-8', mode: 'default', cwd: undefined, toolCount: undefined, mcpServers: undefined, turnWorktree: undefined },
      { kind: 'model_switched', model: 'deepseek-chat', previousModel: 'claude-opus-4-8', reason: undefined, rawLabel: 'Автофолбэк: смена провайдера → «DeepSeek»' },
    ]);
  });

  it('auto + смена модели + reason с провода — прокидывается в пометку', () => {
    const next = run([
      started('claude-opus-4-8'),
      { type: 'provider_switched', provider: 'deepseek', model: 'deepseek-chat', label: 'Автофолбэк: смена провайдера → «DeepSeek»', auto: true, reason: 'rate_limit' },
    ]);
    expect(next.items[1]).toEqual(
      { kind: 'model_switched', model: 'deepseek-chat', previousModel: 'claude-opus-4-8', reason: 'rate_limit', rawLabel: 'Автофолбэк: смена провайдера → «DeepSeek»' },
    );
  });

  it('auto без модели (ротация подписки того же провайдера) — пометки модели нет', () => {
    const next = run([
      started('claude-opus-4-8'),
      { type: 'provider_switched', provider: 'acc-b', label: 'Автофолбэк: подписка «acc-a» → «acc-b»', auto: true },
    ]);
    expect(next.items.some(it => it.kind === 'model_switched')).toBe(false);
  });

  it('auto + та же модель (гипотетически) — пометки модели нет, разъезда с provider_switched тоже', () => {
    const next = run([
      started('claude-opus-4-8'),
      { type: 'provider_switched', provider: 'acc-b', model: 'claude-opus-4-8', auto: true },
    ]);
    expect(next.items.some(it => it.kind === 'model_switched' || it.kind === 'provider_switched')).toBe(false);
  });

  // Бэкенд гасит промежуточную ошибку сам и отдаёт её сырой текст в errorDetails —
  // он живёт под «Подробностями» маркера, красной карточки в ленте нет
  it('errorDetails с провода едет в details пометки, карточки ошибки не появляется', () => {
    const next = run([
      started('claude-opus-4-8'),
      {
        type: 'provider_switched', provider: 'glm', model: 'glm-5.2', label: 'Автофолбэк: смена провайдера → «GLM»',
        auto: true, reason: 'provider_error', errorDetails: 'API Error: 529 Overloaded',
      },
    ]);
    expect(next.items.some(it => it.kind === 'error')).toBe(false);
    expect(next.items[1]).toEqual({
      kind: 'model_switched', model: 'glm-5.2', previousModel: 'claude-opus-4-8',
      reason: 'provider_error', rawLabel: 'Автофолбэк: смена провайдера → «GLM»',
      details: 'API Error: 529 Overloaded',
    });
  });

  // Страховка для непогашенной ошибки: доехала карточкой — схлопываем в маркер подмены
  it('ошибка перед подменой схлопывается: карточки нет, текст ушёл в details', () => {
    const next = run([
      started('claude-opus-4-8'),
      { type: 'error', text: 'Модель перегружена — сервис временно не справляется.', details: 'API Error: 529 Overloaded' },
      { type: 'provider_switched', provider: 'glm', model: 'glm-5.2', label: 'Автофолбэк', auto: true, reason: 'provider_error' },
    ]);
    expect(next.items.some(it => it.kind === 'error')).toBe(false);
    expect(next.items[next.items.length - 1]).toEqual({
      kind: 'model_switched', model: 'glm-5.2', previousModel: 'claude-opus-4-8',
      reason: 'provider_error', rawLabel: 'Автофолбэк', details: 'API Error: 529 Overloaded',
    });
  });

  // Ошибка без сырых деталей: в «Подробности» уезжает её собственный текст
  it('ошибка без details схлопывается по своему тексту', () => {
    const next = run([
      started('claude-opus-4-8'),
      { type: 'error', text: 'API Error: 529 Overloaded' },
      { type: 'provider_switched', provider: 'glm', model: 'glm-5.2', label: 'Автофолбэк', auto: true },
    ]);
    expect(next.items.filter(it => it.kind === 'error')).toHaveLength(0);
    expect(next.items[1]).toMatchObject({ kind: 'model_switched', details: 'API Error: 529 Overloaded' });
  });

  // Ход реально не состоялся — подмены следом нет, красная карточка остаётся на месте
  it('ошибка без подмены остаётся красной карточкой', () => {
    const next = run([
      started('claude-opus-4-8'),
      { type: 'error', text: 'Ход прервался — что-то пошло не так на стороне сервера.' },
    ]);
    expect(next.items[1]).toEqual({
      kind: 'error', text: 'Ход прервался — что-то пошло не так на стороне сервера.', canRetry: true,
    });
  });

  // Ответ между ошибкой и подменой = ошибка была от другого хода: гасить её нельзя
  it('ошибка не схлопывается, если между ней и подменой был ответ', () => {
    const next = run([
      started('claude-opus-4-8'),
      { type: 'error', text: 'старая ошибка' },
      { type: 'text_delta', text: 'ответ' },
      { type: 'provider_switched', provider: 'glm', model: 'glm-5.2', label: 'Автофолбэк', auto: true },
    ]);
    expect(next.items.some(it => it.kind === 'error')).toBe(true);
    expect(next.items.some(it => it.kind === 'model_switched')).toBe(true);
  });
});

// --- Групповой чат: speaker_changed + derive разделителей из истории ---

describe('групповой чат', () => {
  it('speaker_changed добавляет разделитель companion_switched с label и personaId', () => {
    const next = run([{ type: 'speaker_changed', personaId: 'p2', label: 'Дизайнер (Света)' }]);
    expect(next.items).toEqual([
      { kind: 'companion_switched', label: 'Дизайнер (Света)', personaId: 'p2' },
    ]);
  });

  it('normalizeHistory с deriveSpeakers вставляет разделитель на смене personaId', () => {
    const raw = [
      { kind: 'user_message', text: 'привет' },
      { kind: 'text', text: 'ответ первой', personaId: 'p1' },
      { kind: 'user_message', text: '@vtoraya, а ты что думаешь?' },
      { kind: 'text', text: 'ответ второй', personaId: 'p2' },
      { kind: 'text', text: 'продолжение второй', personaId: 'p2' },
    ];
    const items = normalizeHistory(raw, { deriveSpeakers: true });
    expect(items).toEqual([
      { kind: 'user_message', text: 'привет' },
      { kind: 'text', text: 'ответ первой', personaId: 'p1' },
      { kind: 'user_message', text: '@vtoraya, а ты что думаешь?' },
      { kind: 'companion_switched', label: '', personaId: 'p2' },
      { kind: 'text', text: 'ответ второй', personaId: 'p2' },
      { kind: 'text', text: 'продолжение второй', personaId: 'p2' },
    ]);
  });

  it('без deriveSpeakers разделители не вставляются', () => {
    const raw = [
      { kind: 'text', text: 'a', personaId: 'p1' },
      { kind: 'text', text: 'b', personaId: 'p2' },
    ];
    expect(normalizeHistory(raw)).toHaveLength(2);
  });

  it('текст сабагента (parentToolUseId) не рождает разделитель и проходит насквозь', () => {
    const raw = [
      { kind: 'text', text: 'ответ первой', personaId: 'p1' },
      { kind: 'text', text: 'реплика сабагента', parentToolUseId: 'task1' },
      { kind: 'thinking', text: 'мысль сабагента', parentToolUseId: 'task1' },
      { kind: 'text', text: 'продолжение первой', personaId: 'p1' },
    ];
    const items = normalizeHistory(raw, { deriveSpeakers: true });
    expect(items).toEqual([
      { kind: 'text', text: 'ответ первой', personaId: 'p1' },
      { kind: 'text', text: 'реплика сабагента', parentToolUseId: 'task1' },
      { kind: 'thinking', text: 'мысль сабагента', parentToolUseId: 'task1', expanded: false },
      { kind: 'text', text: 'продолжение первой', personaId: 'p1' },
    ]);
  });
});

// --- Неизвестные/устаревшие записи истории и события ---

describe('неизвестные типы записей', () => {
  it('устаревшие записи снесённых механик (meeting/pipeline) молча выкидываются из истории', () => {
    const raw = [
      { kind: 'user_message', text: 'старт' },
      { kind: 'meeting_phase', meetingId: 'm1', phase: 'independent', question: 'в?', entries: [] },
      { kind: 'meeting', meetingId: 'm1', question: 'в?', phases: {} },
      { kind: 'pipeline_phase', pipelineId: 'pl1', phase: 'plan', task: 'т', personaId: 'p1', text: 'план' },
      { kind: 'pipeline', pipelineId: 'pl1', task: 'т', phases: [] },
      { kind: 'text', text: 'ответ' },
    ];
    const items = normalizeHistory(raw);
    expect(items).toEqual([
      { kind: 'user_message', text: 'старт' },
      { kind: 'text', text: 'ответ' },
    ]);
  });

  it('неизвестный тип stored-записи в истории игнорируется без ошибки (проходит насквозь)', () => {
    const raw = [
      { kind: 'text', text: 'до' },
      { kind: 'something_from_the_future', payload: { x: 1 } },
      { kind: 'text', text: 'после' },
    ];
    expect(() => normalizeHistory(raw)).not.toThrow();
    const items = normalizeHistory(raw);
    // Запись не теряется и не ломает соседей; рендер игнорирует её в default-ветке
    expect(items).toHaveLength(3);
    expect(items[0]).toEqual({ kind: 'text', text: 'до' });
    expect(items[2]).toEqual({ kind: 'text', text: 'после' });
  });

  it('неизвестный тип live-события не меняет состояние (та же ссылка)', () => {
    const initial = state({ items: [{ kind: 'text', text: 'x' }] });
    const next = applyServerMessage(initial, msg({ type: 'meeting_progress', meetingId: 'm1', phase: 'independent' } as unknown as Omit<ServerMessage, 'sessionId'>));
    expect(next).toBe(initial);
  });
});

// --- serverHistoryNewer (сверка «история сервера новее живой ленты?») ---

describe('serverHistoryNewer', () => {
  const u = (text: string): ChatItem => ({ kind: 'user_message', text });
  const t = (text: string): ChatItem => ({ kind: 'text', text });

  it('сервер длиннее → true', () => {
    expect(serverHistoryNewer([u('в'), t('ответ')], [u('в')])).toBe(true);
  });

  it('одинаковая история → false (после reload повторная проверка не зацикливает)', () => {
    const server = [u('в'), t('ответ')];
    expect(serverHistoryNewer(server, [...server])).toBe(false);
  });

  it('live-only элементы клиента не завышают длину: сервер с дозаписью всё равно новее', () => {
    // Клиент: вопрос + interrupted (live-only) = 2 элемента; сервер: вопрос + ответ = 2.
    // Наивное сравнение длин сочло бы их равными — хелпер видит, что stored-часть выросла.
    const prev: ChatItem[] = [u('в'), { kind: 'interrupted' }];
    const server = [u('в'), t('ответ')];
    expect(serverHistoryNewer(server, prev)).toBe(true);
  });

  it.each([
    ['permission_request', { kind: 'permission_request', requestId: 'r1', toolName: 'Bash', toolInput: {}, resolved: true }],
    ['resumed', { kind: 'resumed' }],
    ['session_ended', { kind: 'session_ended' }],
    ['companion_switched', { kind: 'companion_switched', label: 'Роль (Имя)' }],
    ['truncated', { kind: 'truncated' }],
    ['redacted_thinking', { kind: 'redacted_thinking' }],
  ] as const)('live-only %s не учитывается с обеих сторон', (_kind, liveOnly) => {
    const prev = [u('в'), liveOnly as ChatItem];
    expect(serverHistoryNewer([u('в')], prev)).toBe(false);
  });

  it('равная длина, последний text сервера длиннее (дозаписанный хвост) → true', () => {
    expect(serverHistoryNewer([u('в'), t('ответ целиком')], [u('в'), t('ответ')])).toBe(true);
  });

  it('равная длина, последний text сервера короче или равен → false', () => {
    expect(serverHistoryNewer([u('в'), t('ответ')], [u('в'), t('ответ целиком')])).toBe(false);
    expect(serverHistoryNewer([u('в'), t('ответ')], [u('в'), t('ответ')])).toBe(false);
  });

  it('derive-разделители группового чата в истории сервера не считаются новизной', () => {
    // normalizeHistory(deriveSpeakers) вставляет companion_switched — фильтруется с обеих сторон
    const server: ChatItem[] = [t('a'), { kind: 'companion_switched', label: '', personaId: 'p2' }, t('b')];
    const prev: ChatItem[] = [t('a'), { kind: 'companion_switched', label: 'Р (И)', personaId: 'p2' }, t('b')];
    expect(serverHistoryNewer(server, prev)).toBe(false);
  });

  it('клиент реально длиннее (оптимистичный ввод) → false', () => {
    expect(serverHistoryNewer([u('в')], [u('в'), u('ещё')])).toBe(false);
  });

  it('равная длина, у клиента text не доехал вовсе → сервер новее', () => {
    // Дыра «снимок снят — в группу ещё не вошли»: у клиента вместо ответа только
    // карточка инструмента, текстовой реплики нет совсем (lastText = null)
    const prev: ChatItem[] = [u('в'), { kind: 'tool_use', id: 't1', name: 'Bash', input: {} }];
    expect(serverHistoryNewer([u('в'), t('ответ')], prev)).toBe(true);
  });

  it('равная длина, у клиента text нет, а у сервера он пустой → false (пустышкой не затираем)', () => {
    const prev: ChatItem[] = [u('в'), { kind: 'tool_use', id: 't1', name: 'Bash', input: {} }];
    expect(serverHistoryNewer([u('в'), t('')], prev)).toBe(false);
  });

  it('равная длина, text нет ни у сервера, ни у клиента → false', () => {
    const server: ChatItem[] = [u('в'), { kind: 'result', subtype: 'success', durationMs: 1, numTurns: 1 }];
    const prev: ChatItem[] = [u('в'), { kind: 'tool_use', id: 't1', name: 'Bash', input: {} }];
    expect(serverHistoryNewer(server, prev)).toBe(false);
  });

  it('live-only у клиента + дозаписанный конец хода у сервера → true', () => {
    // Клиент: вопрос + прерывание (live-only) + частичный текст = 3, stored-часть 2;
    // сервер: вопрос + полный текст + result = 3 → сервер новее по длине stored-части
    const prev: ChatItem[] = [u('в'), { kind: 'interrupted' }, t('час')];
    const server: ChatItem[] = [u('в'), t('частичный ответ'), { kind: 'result', subtype: 'success', durationMs: 1, numTurns: 1 }];
    expect(serverHistoryNewer(server, prev)).toBe(true);
  });
});

// --- adoptServerHistory: карточки разрешения переживают подмену ленты (F3-S3c) ---
// permission_request хаб реплеит при JoinSession, но в history.json не пишет — без
// переноса первая же подмена уносит карточку с кнопками (дефект «карточка разрешения
// пропадает после F5»), CLI ждёт ответа до таймаута.

describe('historyTurnFinished: конец хода в серверной истории', () => {
  const u = (text: string): ChatItem => ({ kind: 'user_message', text });
  const t = (text: string): ChatItem => ({ kind: 'text', text });
  const res = (): ChatItem => ({ kind: 'result', subtype: 'success', durationMs: 1, numTurns: 1 });
  const fal = (): ChatItem => ({ kind: 'fal_cost', requestId: 'r1', costUsd: 0.01 });

  it('идущий ход (хвост — текст) → false', () => {
    expect(historyTurnFinished([u('делай'), t('работаю…')])).toBe(false);
  });

  it('result в хвосте → true; fal_cost после него — не мешает', () => {
    expect(historyTurnFinished([u('делай'), t('готово'), res()])).toBe(true);
    expect(historyTurnFinished([u('делай'), t('готово'), res(), fal()])).toBe(true);
  });

  it('error в хвосте → true; fal_cost посреди хвоста хода — не «конец»', () => {
    expect(historyTurnFinished([u('делай'), { kind: 'error', text: 'сорвалось' }])).toBe(true);
    expect(historyTurnFinished([u('делай'), t('работаю…'), fal()])).toBe(false);
  });

  it('пустая история → false', () => {
    expect(historyTurnFinished([])).toBe(false);
  });
});

describe('adoptServerHistory: перенос нерешённых карточек разрешения', () => {
  const u = (text: string): ChatItem => ({ kind: 'user_message', text });
  const t = (text: string): ChatItem => ({ kind: 'text', text });
  const res = (): ChatItem => ({ kind: 'result', subtype: 'success', durationMs: 1, numTurns: 1 });
  const perm = (requestId: string, resolved = false): ChatItem =>
    ({ kind: 'permission_request', requestId, toolName: 'Bash', toolInput: { command: 'ls' }, resolved });

  it('нерешённая карточка из prev, которой нет в server, дописана в конец результата', () => {
    const server: ChatItem[] = [u('делай'), t('работаю…')];
    const out = adoptServerHistory(server, [u('делай'), perm('r1')]);
    expect(out.slice(0, 2)).toEqual(server);
    expect(out.at(-1)).toMatchObject({ kind: 'permission_request', requestId: 'r1', resolved: false });
  });

  it('несколько карточек — переноссятся в порядке prev, чужие requestId не сливаются', () => {
    const server: ChatItem[] = [u('делай'), t('работаю…')];
    const prev: ChatItem[] = [u('делай'), perm('r1'), t('ещё'), perm('r2')];
    const out = adoptServerHistory(server, prev);
    expect(out.slice(2).map(i => (i as Extract<ChatItem, { kind: 'permission_request' }>).requestId))
      .toEqual(['r1', 'r2']);
  });

  it('решённая карточка не переносится', () => {
    const server: ChatItem[] = [u('делай'), t('работаю…')];
    expect(adoptServerHistory(server, [u('делай'), perm('r1', true)])).toEqual(server);
  });

  it('ход в истории кончен (result в хвосте) — карточку не переносим: она зомби', () => {
    const server: ChatItem[] = [u('делай'), t('готово'), res()];
    expect(adoptServerHistory(server, [u('делай'), perm('r1')])).toEqual(server);
  });

  it('error в хвосте — тоже кончен, не переносим', () => {
    const server: ChatItem[] = [u('делай'), { kind: 'error', text: 'сорвалось' }];
    expect(adoptServerHistory(server, [u('делай'), perm('r1')])).toEqual(server);
  });

  // Ревью R-F3-S3c: «Стоп» пишет в историю interrupted (StoredInterruptedMessage), а
  // предикат конца хода видел только result/error — карточка переносилась в следующую
  // подмену и воскресала зомби: сервер ответ проигнорирует (IsStaleInteractionAnswer),
  // клиент покрасит «разрешено». Маркеры конца — общие с turnAlreadyEnded.
  it('interrupted в хвосте («Стоп») — кончен, не переносим', () => {
    const server: ChatItem[] = [u('делай'), t('хвост убитого хода'), { kind: 'interrupted' }];
    expect(adoptServerHistory(server, [u('делай'), perm('r1')])).toEqual(server);
  });

  it('session_ended в хвосте (аварийный выход) — тоже кончен, не переносим', () => {
    const server: ChatItem[] = [u('делай'), { kind: 'session_ended' }];
    expect(adoptServerHistory(server, [u('делай'), perm('r1')])).toEqual(server);
  });

  it('карточка с тем же requestId уже в истории — второй не плодим', () => {
    const server: ChatItem[] = [u('делай'), perm('r1')];
    expect(adoptServerHistory(server, [u('делай'), perm('r1')])).toBe(server);
  });

  it('карточек в prev нет — возвращаем serverItems как есть (той же ссылкой)', () => {
    const server: ChatItem[] = [u('делай'), t('работаю…')];
    expect(adoptServerHistory(server, [u('делай')])).toBe(server);
  });
});

// --- teamImplementSnapshot: снимок режима из REST-гидратации (M10/M12) ---

describe('teamImplementSnapshot', () => {
  // REST-объект Session.teamImplement в минимальной форме (как приходит с бэка)
  const rest = (over: Partial<SessionTeamImplement> = {}): SessionTeamImplement => ({
    stage: 'interview', waveNumber: 0, plannedWaves: 0, autoWaves: true, stopped: false,
    executorPersonaIds: [], coordinatorNoCode: true, planVersion: 0,
    ...over,
  });

  it('null (режим выключен) → НЕАКТИВНЫЙ снимок, а не undefined: он перекрывает устаревший live-объект', () => {
    const snap = teamImplementSnapshot(null);
    expect(snap.active).toBe(false);
    expect(snap.stage).toBe('idle');
    expect(snap.modeLocked).toBe(false);
  });

  it('savedMode на REST означает навязанный план-режим — modeLocked считается из него', () => {
    const snap = teamImplementSnapshot(rest({ savedMode: 'auto' }));
    expect(snap.active).toBe(true);
    expect(snap.modeLocked).toBe(true);
    expect(snap.stage).toBe('interview');
  });

  it('план-режим не навязан (savedMode null) — селектор свободен', () => {
    const snap = teamImplementSnapshot(rest({ stage: 'wave', waveNumber: 2, savedMode: null }));
    expect(snap.modeLocked).toBe(false);
    expect(snap.waveNumber).toBe(2);
  });

  it('явный modeLocked с провода сильнее вычисленного из savedMode', () => {
    expect(teamImplementSnapshot(rest({ modeLocked: true, savedMode: null })).modeLocked).toBe(true);
    expect(teamImplementSnapshot(rest({ modeLocked: false, savedMode: 'auto' })).modeLocked).toBe(false);
  });

  // Фикс fc375297: бейдж при открытии чата показывал «ждёт задачу» вместо «интервью» —
  // REST-снимок не нёс стадию, редьюсер подставлял фолбэк 'idle'. Бэкенд теперь дописывает
  // вычисленную стадию и волну в узел teamImplement (SessionJsonConverter), снимок берёт их.
  it('гидратация: стадия и волна берутся из REST-снимка, а не из фолбэка', () => {
    const snap = teamImplementSnapshot(rest({ stage: 'interview', waveNumber: 0, plannedWaves: 0 }));
    expect(snap.active).toBe(true);
    expect(snap.stage).toBe('interview');
    const wave = teamImplementSnapshot(rest({ stage: 'wave', waveNumber: 2, plannedWaves: 3 }));
    expect(wave.stage).toBe('wave');
    expect(wave.waveNumber).toBe(2);
    expect(wave.plannedWaves).toBe(3);
  });

  it('фолбэк idle — только при отсутствии данных (старый бэкенд без стадии)', () => {
    // Форма старого бэка: в узле teamImplement нет stage/waveNumber/plannedWaves
    const { stage: _stage, waveNumber: _wave, plannedWaves: _planned, ...legacy } = rest();
    const snap = teamImplementSnapshot(legacy as SessionTeamImplement);
    expect(snap.stage).toBe('idle');
    expect(snap.waveNumber).toBe(0);
    expect(snap.plannedWaves).toBe(0);
  });

  // Бюджет итерации снят (фича «Снять бюджетные лимиты», 12.12.2026): свежий снимок
  // поля budget не несёт, а СТАРЫЕ записи sessions.json с ним читаются штатно —
  // лишнее поле просто игнорируется, в live-состояние не протекает
  it('бюджет снят: в снимке нет поля budget, старый REST с budget читается без мусора', () => {
    const snap = teamImplementSnapshot(rest());
    expect(snap).not.toHaveProperty('budget');
    const oldWithBudget = {
      ...rest({ stage: 'confirming', planVersion: 2 }),
      budget: { tasksUsed: 5, wavesUsed: 1, runsUsed: 0, retriesUsed: 0, wakeupsUsed: 0,
        maxTasks: 12, maxWaves: 4, maxRuns: 20, maxRetries: 3, maxWakeups: 10,
        maxWavesAfter: 0, maxTasksAfter: 0 },
    } as unknown as SessionTeamImplement;
    const fromOld = teamImplementSnapshot(oldWithBudget);
    expect(fromOld).not.toHaveProperty('budget');
    expect(fromOld.stage).toBe('confirming');
    expect(fromOld.planVersion).toBe(2);
  });
});

// --- prompt_snapshot ---

describe('applyServerMessage: снимок промпта хода', () => {
  it('вешает id снимка на последнее сообщение человека', () => {
    // Пузырь человека клиент добавляет оптимистично, событие догоняет его уже готовым
    const s = run([
      { type: 'user_message', text: 'почини сборку' },
      { type: 'prompt_snapshot', snapshotId: '1700000000000-abcd', applied: true },
    ]);

    const last = s.items.findLast(i => i.kind === 'user_message');
    expect(last && 'promptSnapshotId' in last ? last.promptSnapshotId : undefined)
      .toBe('1700000000000-abcd');
  });

  it('без сообщения человека ленту не трогает', () => {
    // Продолжение цикла «до готово» идёт без нового сообщения — вешать не на что
    const before = state({ items: [{ kind: 'text', text: 'ответ' }] });
    const s = applyServerMessage(before, msg({
      type: 'prompt_snapshot', snapshotId: '1700000000000-abcd', applied: true,
    }));

    expect(s.items).toEqual(before.items);
  });
});

// --- retryableInterruptedIndex: до каких пор у отметки «Стоп» жива кнопка «Повторить» ---

describe('retryableInterruptedIndex', () => {
  const u = (text: string): ChatItem => ({ kind: 'user_message', text });
  const t = (text: string): ChatItem => ({ kind: 'text', text });
  const stop: ChatItem = { kind: 'interrupted' };

  it('отметка последняя в ленте → её индекс', () => {
    expect(retryableInterruptedIndex([u('в'), t('пол'), stop])).toBe(2);
  });

  it('ниже только хвост прерванного хода (долетевшие дельты, result) → индекс остаётся', () => {
    const items: ChatItem[] = [u('в'), stop, t('час'), { kind: 'result', subtype: 'success', durationMs: 1, numTurns: 1 }];
    expect(retryableInterruptedIndex(items)).toBe(1);
  });

  it('разговор продолжился новым сообщением пользователя → -1', () => {
    expect(retryableInterruptedIndex([u('в'), stop, u('давай иначе'), t('ответ')])).toBe(-1);
  });

  it('несколько остановок → живая только последняя', () => {
    expect(retryableInterruptedIndex([u('в'), stop, u('ещё'), stop])).toBe(3);
  });

  it('остановок нет → -1', () => {
    expect(retryableInterruptedIndex([u('в'), t('ответ')])).toBe(-1);
  });
});
