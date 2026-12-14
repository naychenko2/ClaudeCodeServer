import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import {
  serverHistoryNewer, PERSISTED_KINDS, applyServerMessage, normalizeHistory, initialChatState,
  resolveCardsFromHistory, PHASE_KEYS, reconcileLocalSends, isMyManualMessage, isMyPendingMessage,
  countMyWithText, type ChatState, type LocalSend, type PendingChatMessage,
} from './chatReducer';
import type { ChatItem, ServerMessage } from '../types';

// Сверка «история сервера новее живой ленты?» — единственный гейт, через который
// перезагруженная история попадает в ленту. Ошибочное «не новее» означает, что
// оборванный посреди хода ответ залипает: ровно так терялись ответы, когда
// пользователь уходил в другой чат, не дождавшись конца хода.

const SID = 's1';

// Живая лента: прогоняем события через тот же редьюсер, что и в рантайме
const feed = (state: ChatState, ...msgs: Array<Partial<ServerMessage> & { type: string }>): ChatState =>
  msgs.reduce((s, m) => applyServerMessage(s, { sessionId: SID, ...m } as ServerMessage), state);

// Снимок истории с сервера: stored-сообщения, как их отдаёт GET /history
const snapshot = (...stored: unknown[]) => normalizeHistory(stored);

// Один завершённый ход в обоих представлениях — стартовая точка «лента = история»
const TURN1_STORED = [
  { kind: 'user_message', text: 'первый вопрос' },
  { kind: 'text', text: 'первый ответ' },
  { kind: 'result', subtype: 'success', durationMs: 1, numTurns: 1 },
];
const afterTurn1 = (): ChatState => feed(initialChatState(),
  { type: 'user_message', text: 'первый вопрос' },
  { type: 'text_delta', text: 'первый ответ' },
  { type: 'result', subtype: 'success', durationMs: 1, numTurns: 1 },
);

describe('возврат в чат посреди идущего хода', () => {
  // Пользователь ушёл, когда ассистент написал только начало ответа. Пока он был
  // в другом чате, события шли мимо (вне SignalR-группы). Вернулся — ход ещё идёт,
  // снимок истории обязан подтянуть накопленный текст, иначе в ответе будет дыра.
  const startSecondTurn = (state: ChatState) => feed(state,
    { type: 'user_message', text: 'второй вопрос' },
    { type: 'session_started', model: 'opus', mode: 'default' },
    { type: 'text_delta', text: 'Начало отве' },
  );

  const serverMidTurn = () => snapshot(
    ...TURN1_STORED,
    { kind: 'user_message', text: 'второй вопрос' },
    { kind: 'session_started', model: 'opus', mode: 'default' },
    { kind: 'text', text: 'Начало ответа, который дописался пока вкладка была в другом чате' },
  );

  it('обычный чат: снимок сервера новее — дописанный хвост подтянется', () => {
    const client = startSecondTurn(afterTurn1());
    expect(serverHistoryNewer(serverMidTurn(), client.items)).toBe(true);
  });

  // Регрессия. Эти события существуют только в ленте вкладки — бэкенд их в history.json
  // не пишет. Пока они учитывались в сверке длин, лента навсегда оказывалась «длиннее»
  // серверной, снимок отвергался, и текст ответа обрывался на полуслове.
  const liveOnlyEvents: Array<[string, Partial<ServerMessage> & { type: string }]> = [
    ['provider_limit', { type: 'provider_limit', providers: [] }],
    ['provider_switched', { type: 'provider_switched', label: 'GLM', auto: false }],
    ['git_turn_commit', { type: 'git_turn_commit', projectId: 'p1', sha: 'abc123', subject: 'фикс' }],
    ['permission_request', { type: 'permission_request', requestId: 'r1', toolName: 'Bash', toolInput: {} }],
    ['session_ended', { type: 'exited', code: 0 }],
    ['truncated', { type: 'truncated' }],
    ['redacted_thinking', { type: 'redacted_thinking' }],
    ['team_planning_done', {
      type: 'team_planning', start: false, success: true,
      subtaskCount: 2, waveCount: 1, elapsedMs: 1000, route: null, failure: null,
      promptChars: 0, responseChars: 0,
    }],
    ['local_turn_queue', { type: 'local_turn_queue', position: 2, active: 3, limit: 3 }],
    ['turn_start_phase', { type: 'turn_start_phase', phase: 'context' }],
  ];

  it.each(liveOnlyEvents)('%s в ленте не блокирует снимок', (_name, event) => {
    const client = startSecondTurn(feed(afterTurn1(), event));
    expect(serverHistoryNewer(serverMidTurn(), client.items)).toBe(true);
  });

  it('лента ушла вперёд дельтами — снимок не применяем, чтобы не откатить свежее', () => {
    const client = feed(startSecondTurn(afterTurn1()),
      { type: 'text_delta', text: 'та + хвост, которого в снимке ещё нет' });
    const stale = snapshot(
      ...TURN1_STORED,
      { kind: 'user_message', text: 'второй вопрос' },
      { kind: 'session_started', model: 'opus', mode: 'default' },
      { kind: 'text', text: 'Начало отве' },
    );
    expect(serverHistoryNewer(stale, client.items)).toBe(false);
  });

  it('та же история — не новее (иначе цикл перезагрузок)', () => {
    const items = snapshot(...TURN1_STORED);
    expect(serverHistoryNewer(items, items)).toBe(false);
  });
});

describe('serverHistoryNewer: базовые случаи', () => {
  const userMsg = (text: string): ChatItem => ({ kind: 'user_message', text });
  const text = (t: string): ChatItem => ({ kind: 'text', text: t });
  const result = (): ChatItem => ({ kind: 'result', subtype: 'success', durationMs: 1, numTurns: 1 });

  it('история длиннее живой ленты — новее', () => {
    expect(serverHistoryNewer(
      [userMsg('в'), text('ответ целиком'), result()],
      [userMsg('в'), text('отв')],
    )).toBe(true);
  });

  it('при равной длине новее тот, у кого последний текст длиннее', () => {
    expect(serverHistoryNewer([userMsg('в'), text('ответ целиком')], [userMsg('в'), text('отв')])).toBe(true);
  });

  it('ответа нет ни там, ни там — не новее', () => {
    expect(serverHistoryNewer([userMsg('в')], [userMsg('в')])).toBe(false);
  });
});

// Сторож: белый список персистируемых видов на фронте обязан совпадать с тем, что
// бэкенд реально пишет в history.json. Разъехались — сверка длин врёт. Источник правды
// один — дискриминаторы StoredMessage.cs, тест читает сам файл, а не копию списка.

// Путь к StoredMessage.cs ищем подъёмом вверх от файла теста до корня репозитория.
// Не `../../..`: так сторож переживает переезд самого теста внутри frontend/, а корень
// опознаётся по искомому файлу, а не по `.git` (в worktree это файл, а не папка).
// Разделители пути собирает path.join — тест одинаково работает на Windows и на Linux в CI.
const STORED_MESSAGE_REL = path.join('backend', 'ClaudeHomeServer.Core', 'Protocol', 'StoredMessage.cs');

function storedMessagePath(): string {
  const start = path.dirname(fileURLToPath(import.meta.url));
  for (let dir = start; ;) {
    const candidate = path.join(dir, STORED_MESSAGE_REL);
    if (existsSync(candidate)) return candidate;
    const parent = path.dirname(dir);
    // Дошли до корня файловой системы — падаем с диагнозом, а не проходим тихо
    if (parent === dir) throw new Error(
      `Сторож PERSISTED_KINDS: от ${start} вверх до корня не найден ${STORED_MESSAGE_REL}. ` +
      'Файл переехал или переименован — почини путь, а не выключай сторож.');
    dir = parent;
  }
}

// Исключение №1: бэкенд пишет этот вид в history.json, но СОБСТВЕННЫМ элементом ленты он
// не становится. Критерий — в normalizeHistory такой kind до items не доходит. Считать его
// в serverHistoryNewer нельзя: на клиенте его нет ни в живой ленте, ни в нормализованной
// истории, и он завысил бы длину серверного списка.
const STORED_BUT_NOT_LIVE_ITEM: Record<string, string> = {
  workflow_progress: 'снапшот прогресса Workflow: normalizeHistory вливает его в карточку ' +
    'родительского tool_use (ветка m.kind === "workflow_progress"), отдельной строки ленты нет',
};

// Исключение №2: вид ленты участвует в сверке длин, но своего C#-типа в StoredMessage.cs
// не имеет. Критерий — элемент переживает перезагрузку, но приезжает с сервера не отдельной
// записью истории (например, собирается фронтом из других записей). Сейчас таких нет, и это
// не «на всякий случай»: чисто клиентские виды (provider_limit, provider_switched,
// git_turn_commit, companion_switched…) в PERSISTED_KINDS не входят вовсе и исключения не
// требуют. Появится такой вид — вписать сюда с объяснением, иначе сторож покраснеет.
const PERSISTED_WITHOUT_STORED_TYPE: Record<string, string> = {};

describe('PERSISTED_KINDS ↔ StoredMessage.cs', () => {
  it('совпадает с дискриминаторами StoredMessage', () => {
    const src = readFileSync(storedMessagePath(), 'utf8');
    const discriminators = [...src.matchAll(/JsonDerivedType\(typeof\([^)]+\),\s*"([a-z_]+)"\)/g)]
      .map(m => m[1]);

    // Регулярка жива: файл нашёлся, но разбор дал пустоту — значит изменился синтаксис
    // атрибутов, и сравнение ниже было бы сравнением с пустым списком
    expect(discriminators.length,
      `в ${STORED_MESSAGE_REL} не разобрано ни одного [JsonDerivedType] — проверь регулярку`)
      .toBeGreaterThan(10);

    const csharp = new Set(discriminators);
    const front = new Set<string>(PERSISTED_KINDS);

    // Протухшие исключения — такая же красная лампа, как расхождение списков: молчаливого
    // «пропустим лишнее» быть не должно
    expect(Object.keys(STORED_BUT_NOT_LIVE_ITEM).filter(k => !csharp.has(k)),
      `исключение STORED_BUT_NOT_LIVE_ITEM протухло: этих видов в ${STORED_MESSAGE_REL} больше нет — убери записи`)
      .toEqual([]);
    expect(Object.keys(PERSISTED_WITHOUT_STORED_TYPE).filter(k => !front.has(k) || csharp.has(k)),
      'исключение PERSISTED_WITHOUT_STORED_TYPE протухло: вид либо исчез из PERSISTED_KINDS, либо обзавёлся C#-типом')
      .toEqual([]);

    const missingOnFront = discriminators.filter(k => !front.has(k) && !(k in STORED_BUT_NOT_LIVE_ITEM));
    expect(missingOnFront,
      'бэкенд пишет в history.json виды, которых нет в PERSISTED_KINDS (frontend/src/lib/chatReducer.ts): ' +
      `${missingOnFront.join(', ')}. Добавить их в белый список либо (если элементом ленты они не становятся) ` +
      'в STORED_BUT_NOT_LIVE_ITEM с объяснением')
      .toEqual([]);

    const missingInCSharp = [...front].filter(k => !csharp.has(k) && !(k in PERSISTED_WITHOUT_STORED_TYPE));
    expect(missingInCSharp,
      `в PERSISTED_KINDS есть виды без дискриминатора в ${STORED_MESSAGE_REL}: ${missingInCSharp.join(', ')}. ` +
      'В историю они не пишутся — убрать из белого списка либо занести в PERSISTED_WITHOUT_STORED_TYPE с объяснением')
      .toEqual([]);
  });
});

// Регрессия: BroadcastSessionMessageAsync рассылает «доклад» о делегированной задаче
// И в session-группу, И в project_/user_-группу SignalR — клиент открытого чата состоит
// в обеих и получает одно и то же событие дважды (карточка дублируется до перезагрузки
// истории). Сервер ставит один и тот же timestamp в оба прохода — applyServerMessage
// дедупит по хвосту ленты (timestamp + текст, + personaId у guest_text).
describe('applyServerMessage: дедуп эха «доклада» о делегированной задаче', () => {
  it('повторный guest_text с тем же timestamp+текстом не добавляет второй элемент', () => {
    const once = feed(initialChatState(),
      { type: 'guest_text', text: 'Отчёт готов', personaId: 'p1', timestamp: 1000 });
    expect(once.items).toHaveLength(1);

    const twice = applyServerMessage(once, { sessionId: SID, type: 'guest_text', text: 'Отчёт готов', personaId: 'p1', timestamp: 1000 } as ServerMessage);
    expect(twice.items).toHaveLength(1);
    expect(twice).toBe(once); // та же ссылка — подписчики не будятся
  });

  it('повторный user_message с viaAgent (senderChatName) не добавляет второй элемент', () => {
    const once = feed(initialChatState(),
      { type: 'user_message', text: 'Отчёт готов', senderChatName: 'Задача: починить билд', auto: true, timestamp: 2000 });
    expect(once.items).toHaveLength(1);

    const twice = applyServerMessage(once, { sessionId: SID, type: 'user_message', text: 'Отчёт готов', senderChatName: 'Задача: починить билд', auto: true, timestamp: 2000 } as ServerMessage);
    expect(twice.items).toHaveLength(1);
    expect(twice).toBe(once);
  });

  // Реплика REST-канала без имени чата-отправителя (будильник сторожа, авто-сообщение):
  // метку несёт, имени не несёт — дедуп по «метка + текст» обязан работать и без него,
  // иначе живой кадр и снимок истории печатаются дважды (хвост ревью S-SRV-7, п.3)
  it('повторный user_message с timestamp без senderChatName не добавляет второй элемент', () => {
    const once = feed(initialChatState(),
      { type: 'user_message', text: 'сторож: сборка дождана', timestamp: 2500 });
    expect(once.items).toHaveLength(1);

    const twice = applyServerMessage(once, { sessionId: SID, type: 'user_message', text: 'сторож: сборка дождана', timestamp: 2500 } as ServerMessage);
    expect(twice.items).toHaveLength(1);
    expect(twice).toBe(once); // та же ссылка — подписчики не будятся
  });

  it('два guest_text с одинаковым текстом, но разными timestamp — добавляются оба', () => {
    const state = feed(initialChatState(),
      { type: 'guest_text', text: 'Отчёт готов', personaId: 'p1', timestamp: 1000 },
      { type: 'guest_text', text: 'Отчёт готов', personaId: 'p1', timestamp: 1001 },
    );
    expect(state.items).toHaveLength(2);
  });

  it('обычные user_message пользователя (без timestamp/senderChatName) не дедупятся — два подряд легитимны', () => {
    const state = feed(initialChatState(),
      { type: 'user_message', text: 'привет' },
      { type: 'user_message', text: 'привет' },
    );
    expect(state.items).toHaveLength(2);
  });
});

// Связь доклада с задачей — структурное поле сообщения, а не id, выковыренный из текста
// маркера. Ломается в двух местах: живое событие (редьюсер) и снимок истории
// (normalizeHistory). Старые записи поля не несут — карточка обязана деградировать.
describe('доклад о задаче: delegationTaskId доезжает до ленты', () => {
  it('guest_text несёт delegationTaskId в text-элемент', () => {
    const state = feed(initialChatState(),
      { type: 'guest_text', text: 'Отчёт готов', personaId: 'p1', timestamp: 1000, delegationTaskId: 't-42' });
    expect(state.items[0]).toMatchObject({ kind: 'text', delegationTaskId: 't-42' });
  });

  it('user_message несёт delegationTaskId (доклад из чата без персоны)', () => {
    const state = feed(initialChatState(),
      { type: 'user_message', text: 'Отчёт готов', senderChatName: 'Задача: починить билд', auto: true, timestamp: 2000, delegationTaskId: 't-43' });
    expect(state.items[0]).toMatchObject({ kind: 'user_message', delegationTaskId: 't-43' });
  });

  it('история: поле переживает нормализацию для text и user_message', () => {
    const items = snapshot(
      { kind: 'text', text: 'Отчёт готов', personaId: 'p1', timestamp: 1000, delegationTaskId: 't-42' },
      { kind: 'user_message', text: 'Отчёт готов', senderChatName: 'Задача', timestamp: 2000, delegationTaskId: 't-43' },
    );
    expect(items[0]).toMatchObject({ kind: 'text', ts: 1000, delegationTaskId: 't-42' });
    expect(items[1]).toMatchObject({ kind: 'user_message', ts: 2000, delegationTaskId: 't-43' });
  });

  it('совместимость: у старых записей поля нет — undefined, а не мусор', () => {
    const items = snapshot({ kind: 'text', text: 'старая реплика', personaId: 'p1' });
    expect((items[0] as { delegationTaskId?: string }).delegationTaskId).toBeUndefined();

    const live = feed(initialChatState(), { type: 'guest_text', text: 'Отчёт готов', personaId: 'p1' });
    expect((live.items[0] as { delegationTaskId?: string }).delegationTaskId).toBeUndefined();
  });
});

// Э2 КР-наблюдаемости: событие team_wave_pulse эфемерное — пишется в ChatState.
// teamWavePulse, а НЕ в items. Регрессия: счётчик длины ленты (serverHistoryNewer)
// считает ТОЛЬКО persisted kinds, и если бы pulse стал persisted, перезагрузка истории
// навсегда признавалась бы «не новее» живой ленты, и ответ оборванного хода залипал бы
describe('team_wave_pulse: эфемерность', () => {
  const waveState = (over: Partial<Extract<ServerMessage, { type: 'team_implement' }>> = {}) =>
    ({
      type: 'team_implement', active: true, stage: 'wave', waveNumber: 1, plannedWaves: 2,
      autoWaves: true, coordinatorPersonaId: 'p-coord', plannerPersonaId: 'p-plan',
      executorPersonaIds: ['p-1'], planCardId: null, modeLocked: false,
      ...over,
    }) as unknown as ServerMessage;

  const wavePulse = (over: Partial<Extract<ServerMessage, { type: 'team_wave_pulse' }>> = {}) =>
    ({
      type: 'team_wave_pulse', stage: 'wave', waveNumber: 1, plannedWaves: 2,
      tasksActive: 2, tasksTotal: 5,
      lastActivityAt: '2026-08-23T11:00:00Z', quietSeconds: 240, liveness: 'alive',
      ...over,
    }) as unknown as ServerMessage;

  it('не добавляет элементов в items', () => {
    const before: ChatState = applyServerMessage(initialChatState(), waveState());
    const after: ChatState = applyServerMessage(before, wavePulse());
    expect(after.items).toEqual(before.items);
  });

  it('обновляет ChatState.teamWavePulse (не путать с persisted)', () => {
    let s: ChatState = applyServerMessage(initialChatState(), waveState());
    expect(s.teamWavePulse).toBeUndefined();
    s = applyServerMessage(s, wavePulse({ liveness: 'stalled', quietSeconds: 2400 }));
    expect(s.teamWavePulse?.liveness).toBe('stalled');
    expect(s.teamWavePulse?.quietSeconds).toBe(2400);
    expect(s.teamWavePulse?.waveNumber).toBe(1);
  });

  it('live-only: сверка «сервер новее?» не считает team_wave_pulse', () => {
    // Без этой проверки вышло бы: пульс удлиняет items, serverHistoryNewer возвращает
    // false (live длиннее), и перезагрузка истории не подтягивает оборванный хвост хода
    const client = feed(initialChatState(), waveState(), wavePulse(), wavePulse());
    const server = snapshot({ kind: 'text', text: 'ответ, дописанный пока вкладка была в другом чате' });
    expect(serverHistoryNewer(server, client.items)).toBe(true);
  });
});

// Ответ на карточку с ДРУГОГО устройства: своя копия формы обязана погаснуть.
// Без события interaction_resolved форма висела активной до перезагрузки страницы —
// перезагрузка истории тут не спасает, потому что ответ не добавляет элемент в ленту,
// а дописывает решение в существующий, и сверка по длине даёт «сервер не новее».
describe('interaction_resolved: ответ с другого устройства', () => {
  const askItem = (s: ChatState) =>
    s.items.find(i => i.kind === 'ask_question') as Extract<ChatItem, { kind: 'ask_question' }>;

  it('гасит карточку вопроса и сохраняет выбранные ответы', () => {
    const before = feed(initialChatState(),
      { type: 'ask_question', toolUseId: 't-1', input: { questions: [] } });
    expect(askItem(before).resolved).toBe(false);

    const after = feed(before, {
      type: 'interaction_resolved', kind: 'question', id: 't-1',
      answers: { 'Подход': 'Первый' },
    });
    expect(askItem(after).resolved).toBe(true);
    expect(askItem(after).answers).toEqual({ 'Подход': 'Первый' });
  });

  it('гасит карточку разрешения с вердиктом', () => {
    const after = feed(initialChatState(),
      { type: 'permission_request', requestId: 'r-1', toolName: 'Bash', toolInput: {} },
      { type: 'interaction_resolved', kind: 'permission', id: 'r-1', decision: 'always' });
    const item = after.items.find(i => i.kind === 'permission_request') as
      Extract<ChatItem, { kind: 'permission_request' }>;
    expect(item.resolved).toBe(true);
    expect(item.decision).toBe('always');
  });

  it('гасит карточку плана с решением и комментарием', () => {
    const after = feed(initialChatState(),
      { type: 'plan_review', requestId: 'r-2', plan: 'план' },
      { type: 'interaction_resolved', kind: 'plan', id: 'r-2', approved: false, feedback: 'доработать' });
    const item = after.items.find(i => i.kind === 'plan_review') as
      Extract<ChatItem, { kind: 'plan_review' }>;
    expect(item.resolved).toBe(true);
    expect(item.approved).toBe(false);
    expect(item.feedback).toBe('доработать');
  });

  it('чужой id и уже погашенную карточку не трогает (возвращает прежнее состояние)', () => {
    const before = feed(initialChatState(),
      { type: 'ask_question', toolUseId: 't-1', input: { questions: [] } },
      { type: 'interaction_resolved', kind: 'question', id: 't-1', answers: {} });
    // Повторное событие и событие о чужой карточке — холостые
    expect(feed(before, { type: 'interaction_resolved', kind: 'question', id: 't-1' })).toBe(before);
    expect(feed(before, { type: 'interaction_resolved', kind: 'question', id: 'другой' })).toBe(before);
  });

  it('live-only: сверка «сервер новее?» не считает interaction_resolved', () => {
    const client = feed(initialChatState(),
      { type: 'ask_question', toolUseId: 't-1', input: { questions: [] } },
      { type: 'interaction_resolved', kind: 'question', id: 't-1', answers: {} });
    const server = snapshot({ kind: 'ask_question', toolUseId: 't-1', input: { questions: [] } });
    expect(serverHistoryNewer(server, client.items)).toBe(false);
  });
});


// Разрыв связи ровно в момент ответа с другого устройства: событие interaction_resolved
// прошло мимо, остаётся перезагрузка истории. Гасим точечно, не подменяя ленту —
// подмена унесла бы live-only карточку разрешения (permission_request в history не пишется).
describe('resolveCardsFromHistory: догоняем пропущенный ответ', () => {
  const openAsk = (id = 't-1') => ({ type: 'ask_question', toolUseId: id, input: { questions: [] } });

  it('гасит вопрос и переносит выбранные ответы из истории', () => {
    const client = feed(initialChatState(), openAsk());
    const server = snapshot({
      kind: 'ask_question', toolUseId: 't-1', input: { questions: [] },
      resolved: true, answers: { 'Подход': 'Первый' },
    });
    const patched = resolveCardsFromHistory(server, client.items)!;
    const card = patched.find(i => i.kind === 'ask_question') as Extract<ChatItem, { kind: 'ask_question' }>;
    expect(card.resolved).toBe(true);
    expect(card.answers).toEqual({ 'Подход': 'Первый' });
  });

  it('гасит карточку плана с решением и комментарием', () => {
    const client = feed(initialChatState(), { type: 'plan_review', requestId: 'r-1', plan: 'план' });
    const server = snapshot({
      kind: 'plan_review', requestId: 'r-1', plan: 'план', resolved: true, approved: false, feedback: 'доработать',
    });
    const card = resolveCardsFromHistory(server, client.items)!
      .find(i => i.kind === 'plan_review') as Extract<ChatItem, { kind: 'plan_review' }>;
    expect(card.resolved).toBe(true);
    expect(card.approved).toBe(false);
    expect(card.feedback).toBe('доработать');
  });

  it('работает и когда живая лента ДЛИННЕЕ истории (снимок сервера ещё не догнал ход)', () => {
    // Сверка длин тут молчит: prev длиннее. Без точечного гашения форма висела бы до конца хода
    const client = feed(initialChatState(), openAsk(), { type: 'text_delta', text: 'продолжаю работу' });
    const server = snapshot({
      kind: 'ask_question', toolUseId: 't-1', input: { questions: [] }, resolved: true, answers: {},
    });
    expect(serverHistoryNewer(server, client.items)).toBe(false);
    const patched = resolveCardsFromHistory(server, client.items)!;
    expect((patched.find(i => i.kind === 'ask_question') as { resolved: boolean }).resolved).toBe(true);
    // Хвост живой ленты на месте — историю мы не подменяли
    expect(patched.some(i => i.kind === 'text' && i.text === 'продолжаю работу')).toBe(true);
  });

  it('живая карточка разрешения остаётся в ленте: её в истории нет вовсе', () => {
    // Регрессия, ради которой гасим точечно: подмена ленты историей унесла бы кнопки
    // permission с экрана, а отвечать было бы нечем — CLI ждёт до таймаута
    const client = feed(initialChatState(), openAsk(),
      { type: 'permission_request', requestId: 'r-1', toolName: 'Bash', toolInput: {} });
    const server = snapshot({
      kind: 'ask_question', toolUseId: 't-1', input: { questions: [] }, resolved: true, answers: {},
    });
    const patched = resolveCardsFromHistory(server, client.items)!;
    const perm = patched.find(i => i.kind === 'permission_request') as
      Extract<ChatItem, { kind: 'permission_request' }>;
    expect(perm.resolved).toBe(false);
  });

  it('гасить нечего — возвращает null (лента остаётся прежней)', () => {
    const client = feed(initialChatState(), openAsk('t-2'));
    // Ни одной погашенной карточки в истории
    expect(resolveCardsFromHistory(snapshot({ kind: 'text', text: 'ответ' }), client.items)).toBeNull();
    // Погашена ЧУЖАЯ карточка
    const foreign = snapshot({
      kind: 'ask_question', toolUseId: 't-1', input: { questions: [] }, resolved: true, answers: {},
    });
    expect(resolveCardsFromHistory(foreign, client.items)).toBeNull();
    // Наша карточка уже погашена — повтор холостой
    const resolvedClient = feed(client, { type: 'interaction_resolved', kind: 'question', id: 't-2' });
    const server = snapshot({
      kind: 'ask_question', toolUseId: 't-2', input: { questions: [] }, resolved: true, answers: {},
    });
    expect(resolveCardsFromHistory(server, resolvedClient.items)).toBeNull();
  });
});

describe('тихие строки чата картинки (ADR-018 §1, §2)', () => {
  const launch = { type: 'image_launch', by: 'human', prompt: 'вечер', provider: 'fal', model: 'auto', count: 2, jobId: 'j1', timestamp: 5 };

  it('живая строка «Вы запустили» — одна на задачу, повторная доставка не удваивает', () => {
    const s = feed(initialChatState(), launch, launch);
    expect(s.items.filter(i => i.kind === 'image_launch')).toHaveLength(1);
  });

  it('живая лента и история сверяются по длине: строки переживают перезагрузку', () => {
    const live = feed(initialChatState(), launch, { type: 'image_file_moved', from: 'a.png', to: 'a.v2.png', timestamp: 6 });
    const stored = snapshot(
      { kind: 'image_launch', by: 'human', prompt: 'вечер', provider: 'fal', model: 'auto', count: 2, jobId: 'j1', timestamp: 5 },
      { kind: 'image_file_moved', from: 'a.png', to: 'a.v2.png', timestamp: 6 },
    );
    expect(stored.map(i => i.kind)).toEqual(['image_launch', 'image_file_moved']);
    expect(serverHistoryNewer(stored, live.items)).toBe(false);
  });
});

describe('запись модуля module_record (ADR-019 §2)', () => {
  const rec = { type: 'module_record', module: 'imageeditor', recordType: 'image_thread', data: { threadId: 't1', stackId: 's1' }, fallback: 'Картинка', timestamp: 7 };

  it('живая запись ложится в ленту одной строкой, повторная доставка не удваивает', () => {
    const s = feed(initialChatState(), rec, rec);
    const items = s.items.filter(i => i.kind === 'module_record');
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ module: 'imageeditor', recordType: 'image_thread', data: { threadId: 't1', stackId: 's1' }, fallback: 'Картинка' });
  });

  it('две стопки одной нити — две записи: различаются по data', () => {
    const s = feed(initialChatState(), rec, { ...rec, data: { threadId: 't1', stackId: 's2' } });
    expect(s.items.filter(i => i.kind === 'module_record')).toHaveLength(2);
  });

  it('история и живая лента сверяются: запись переживает перезагрузку', () => {
    const live = feed(initialChatState(), rec);
    const stored = snapshot({ kind: 'module_record', module: 'imageeditor', recordType: 'image_thread', data: { threadId: 't1', stackId: 's1' }, fallback: 'Картинка', timestamp: 7 });
    expect(stored.map(i => i.kind)).toEqual(['module_record']);
    expect(serverHistoryNewer(stored, live.items)).toBe(false);
  });
});

// F-b «OOM на странице»: ход ждёт свободный слот локальной модели (гейт допуска, бэк 4683acb29).
// Бэкенд шлёт local_turn_queue при постановке в очередь и при каждом сдвиге позиции;
// position=0 снимает строку. Строка live-only и принадлежит только своему ходу.
describe('applyServerMessage: local_turn_queue — строка ожидания слота локальной модели', () => {
  it('position=2, active=3, limit=3 → в ленте строка с этими числами (c1)', () => {
    const s = feed(initialChatState(),
      { type: 'user_message', text: 'спрос' },
      { type: 'session_started', model: 'qwen', mode: 'default' },
      { type: 'local_turn_queue', position: 2, active: 3, limit: 3 },
    );
    const lines = s.items.filter(i => i.kind === 'local_turn_queue');
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ kind: 'local_turn_queue', position: 2, active: 3, limit: 3 });
  });

  it('сдвиг позиции обновляет стоящую строку, второй под той же очередью не плодится', () => {
    const s = feed(initialChatState(),
      { type: 'local_turn_queue', position: 3, active: 3, limit: 3 },
      { type: 'local_turn_queue', position: 1, active: 2, limit: 3 },
    );
    const lines = s.items.filter(i => i.kind === 'local_turn_queue');
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ position: 1, active: 2, limit: 3 });
  });

  it('position=0 снимает строку (c2)', () => {
    const queued = feed(initialChatState(), { type: 'local_turn_queue', position: 2, active: 3, limit: 3 });
    expect(queued.items.some(i => i.kind === 'local_turn_queue')).toBe(true);
    const s = applyServerMessage(queued, { sessionId: SID, type: 'local_turn_queue', position: 0, active: 0, limit: 3 } as ServerMessage);
    expect(s.items.some(i => i.kind === 'local_turn_queue')).toBe(false);
  });

  it('position=0 без строки состояние не трогает (та же ссылка)', () => {
    const s = feed(initialChatState(), { type: 'text_delta', text: 'ответ' });
    const after = applyServerMessage(s, { sessionId: SID, type: 'local_turn_queue', position: 0, active: 0, limit: 3 } as ServerMessage);
    expect(after).toBe(s);
  });

  it('строка не переживает свой ход: result/error/exited её снимают', () => {
    const base = feed(initialChatState(),
      { type: 'user_message', text: 'спрос' },
      { type: 'session_started', model: 'qwen', mode: 'default' },
      { type: 'local_turn_queue', position: 1, active: 3, limit: 3 },
    );
    for (const end of [
      { type: 'result', subtype: 'success', durationMs: 1, numTurns: 1 },
      { type: 'error', text: 'локальный движок не отвечает' },
      { type: 'exited' },
    ]) {
      const s = applyServerMessage(base, { sessionId: SID, ...end } as ServerMessage);
      expect(s.items.some(i => i.kind === 'local_turn_queue'), `конец хода ${end.type}`).toBe(false);
    }
  });
});

describe('context_usage: живое заполнение контекста посреди хода', () => {
  it('ставит liveContextTokens, result и compact_boundary его сбрасывают, ноль не пишется', () => {
    let s = feed(initialChatState(), { type: 'context_usage', contextTokens: 42_000 });
    expect(s.liveContextTokens).toBe(42_000);
    s = feed(s, { type: 'context_usage', contextTokens: 0 });
    expect(s.liveContextTokens).toBe(42_000);
    s = feed(s, { type: 'result', subtype: 'success', durationMs: 1, numTurns: 1, contextTokens: 43_000 });
    expect(s.liveContextTokens).toBeUndefined();
    s = feed(s, { type: 'context_usage', contextTokens: 50_000 }, { type: 'compact_boundary', trigger: 'auto', preTokens: 50_000, postTokens: 9_000 });
    expect(s.liveContextTokens).toBeUndefined();
    // в ленту транзитное событие не попадает
    expect(s.items.some(it => (it as { kind: string }).kind === 'context_usage')).toBe(false);
  });
});

// Строка статуса старта хода: фазы приходят событием turn_start_phase. Первое событие ответа
// (бэк шлёт done) превращает строку в невидимую заглушку (retired): место в ленте
// зарезервировано, подписание не меняется (дефект 6bf8053c — лента дёргалась, когда
// строка снималась в момент прихода текста). Снимает заглушку только конец хода.
// Заглушка не оживляется: фаза следующего хода получает строку в хвосте; done по ещё не
// начатому (queued) ходу снимает строку целиком (вердикт 54525802 — чужой ход и отмена
// до старта).
describe('applyServerMessage: turn_start_phase — статус старта хода', () => {
  const phases = (s: ChatState) => s.items.filter(i => i.kind === 'turn_start_phase');

  it('фазы идут по очереди и обновляют одну строку, а не плодят новые', () => {
    let s = feed(initialChatState(), { type: 'user_message', text: 'привет' });
    // список фаз берётся из единого источника (PHASE_KEYS), а не литералом:
    // новая фаза попадает в тест сама, как только попала в тип
    for (const phase of Object.keys(PHASE_KEYS)) {
      s = applyServerMessage(s, { sessionId: SID, type: 'turn_start_phase', phase } as ServerMessage);
      expect(phases(s)).toEqual([{ kind: 'turn_start_phase', phase }]);
    }
  });

  // Дефект 6bf8053c: раньше done снимал строку из ленты ЦЕЛИКОМ — лента теряла её высоту
  // и дёргалась в момент прихода первого текста. Теперь done ставит заглушку (retired):
  // элемент остаётся в items (высота строки в ленте сохраняется), текст фазы для человека
  // невидим (visibility:hidden в рендере). Мутация задания: вернуть filter по done —
  // кейсы краснеют.
  it('done превращает строку в заглушку: элемент остаётся, фаза сохранена, retired=true', () => {
    const shown = feed(initialChatState(), { type: 'turn_start_phase', phase: 'waiting' });
    const done = applyServerMessage(shown, { sessionId: SID, type: 'turn_start_phase', phase: 'done' } as ServerMessage);
    expect(phases(done)).toEqual([{ kind: 'turn_start_phase', phase: 'waiting', retired: true }]);
  });

  it('повторный done заглушку не будит: состояние то же по ссылке', () => {
    const shown = feed(initialChatState(), { type: 'turn_start_phase', phase: 'waiting' });
    const done = applyServerMessage(shown, { sessionId: SID, type: 'turn_start_phase', phase: 'done' } as ServerMessage);
    expect(applyServerMessage(done, { sessionId: SID, type: 'turn_start_phase', phase: 'done' } as ServerMessage)).toBe(done);
  });

  it('done без строки состояние не трогает', () => {
    const empty = initialChatState();
    expect(applyServerMessage(empty, { sessionId: SID, type: 'turn_start_phase', phase: 'done' } as ServerMessage)).toBe(empty);
  });

  it('заглушка живёт до конца хода: конец хода снимает её целиком', () => {
    const shown = feed(initialChatState(), { type: 'turn_start_phase', phase: 'waiting' });
    const done = applyServerMessage(shown, { sessionId: SID, type: 'turn_start_phase', phase: 'done' } as ServerMessage);
    for (const end of [
      { type: 'error', text: 'сбой' },
      { type: 'result', subtype: 'success', durationMs: 1, numTurns: 1 },
    ]) {
      const s = applyServerMessage(done, { sessionId: SID, ...end } as ServerMessage);
      expect(phases(s), `конец хода ${end.type} не снял заглушку`).toHaveLength(0);
    }
  });

  // Вердикт 54525802, блокер 1: фаза после done принадлежит СЛЕДУЮЩЕМУ ходу — чужую
  // заглушку она не оживляет, а получает новую строку в хвосте. Оживление на месте
  // ставило бы «В очереди…» хода B посреди ответа A.
  it('фаза после done не оживляет чужую заглушку: новая строка в хвосте, заглушка остаётся на месте', () => {
    const shown = feed(initialChatState(), { type: 'turn_start_phase', phase: 'waiting' });
    const done = applyServerMessage(shown, { sessionId: SID, type: 'turn_start_phase', phase: 'done' } as ServerMessage);
    const next = applyServerMessage(done, { sessionId: SID, type: 'turn_start_phase', phase: 'context' } as ServerMessage);
    expect(phases(next)).toEqual([
      { kind: 'turn_start_phase', phase: 'waiting', retired: true },
      { kind: 'turn_start_phase', phase: 'context' },
    ]);
  });

  // Вердикт 54525802, блокер 1, полный порядок бэка (ClaudeSessionStartPhaseTests.cs:126-143):
  // ход A стартовал и получил первое событие (done), ход B запаркован (queued) — строка B
  // обязана стоять в хвосте, у сообщения B; заглушка A — на своём месте, до ответа A.
  it('context → done → queued: строка хода B в хвосте у сообщения B, заглушка A на месте', () => {
    const s = feed(initialChatState(),
      { type: 'user_message', text: 'вопрос A' },
      { type: 'turn_start_phase', phase: 'context' },
      { type: 'turn_start_phase', phase: 'done' },
      { type: 'text_delta', text: 'ответ A' },
      { type: 'user_message', text: 'вопрос B' },
      { type: 'turn_start_phase', phase: 'queued' },
    );
    expect(phases(s)).toEqual([
      { kind: 'turn_start_phase', phase: 'context', retired: true },
      { kind: 'turn_start_phase', phase: 'queued' },
    ]);
    // Живая строка — последняя в ленте и стоит ПОСЛЕ реплики B, не над ответом A
    const idxUserB = s.items.findLastIndex(i => i.kind === 'user_message');
    const idxQueued = s.items.findLastIndex(i => i.kind === 'turn_start_phase');
    expect(idxQueued, 'строка queued не в хвосте — позиция вернулась к прежнему дефекту').toBeGreaterThan(idxUserB);
    expect(idxQueued).toBe(s.items.length - 1);
    // Заглушка A осталась до ответа A — высота на переходе «статус → текст» сохранена
    const idxTomb = s.items.findIndex(i => i.kind === 'turn_start_phase');
    const idxText = s.items.findIndex(i => i.kind === 'text');
    expect(idxTomb, 'заглушка A переехала — резерв высоты потеряна').toBeLessThan(idxText);
  });

  // Вердикт 54525802, блокер 2: ход отменён до старта — бэк слал прямой done мимо гейта
  // (ClaudeSession.cs:3166-3168), ни result, ни exited, ни error за ним не будет.
  // done по ещё не начатому (queued) ходу снимает строку ЦЕЛИКОМ: спрятанная заглушка
  // жила бы невидимым пиксельным хвостом до смены чата или перезагрузки.
  it('прямой done по queued без result/exited: строк в ленте нет вовсе (отменён до старта)', () => {
    const s = feed(initialChatState(),
      { type: 'user_message', text: 'вопрос B' },
      { type: 'turn_start_phase', phase: 'queued' },
      { type: 'turn_start_phase', phase: 'done' },
    );
    expect(phases(s), 'done по queued оставил строку — phantom до смены чата').toHaveLength(0);
  });

  // Кросс-ходовой порядок queued → done — тот же класс, что и отмена до старта.
  it('queued → done: строка снята, заглушка не осталась', () => {
    const s = feed(initialChatState(),
      { type: 'turn_start_phase', phase: 'queued' },
      { type: 'turn_start_phase', phase: 'done' },
    );
    expect(phases(s)).toHaveLength(0);
  });

  // Кросс-ходовой порядок context → queued → done: живая строка хода A заменена фазой
  // queued хода B, прямой done закрывает её снятием — заглушки на done по queued нет.
  it('context → queued → done: done снял строку очереди, заглушек не осталось', () => {
    const s = feed(initialChatState(),
      { type: 'user_message', text: 'вопрос A' },
      { type: 'turn_start_phase', phase: 'context' },
      { type: 'user_message', text: 'вопрос B' },
      { type: 'turn_start_phase', phase: 'queued' },
      { type: 'turn_start_phase', phase: 'done' },
    );
    expect(phases(s)).toHaveLength(0);
  });

  // Реальный хвост гейта: первое событие идущего хода A шлёт done (снимает строку очереди
  // B) и сразу возвращает «очередь» B (ClaudeSession.cs:7448-7450) — строка B встаёт
  // заново, в хвосте, живой.
  it('done → queued (возврат очереди за идущим ходом): строка B живая, в хвосте, без заглушки', () => {
    const s = feed(initialChatState(),
      { type: 'user_message', text: 'вопрос A' },
      { type: 'turn_start_phase', phase: 'context' },
      { type: 'user_message', text: 'вопрос B' },
      { type: 'turn_start_phase', phase: 'queued' },
      { type: 'turn_start_phase', phase: 'done' },
      { type: 'turn_start_phase', phase: 'queued' },
    );
    expect(phases(s)).toEqual([{ kind: 'turn_start_phase', phase: 'queued' }]);
    expect(s.items[s.items.length - 1].kind).toBe('turn_start_phase');
  });

  it('строка своей фазы не переживает ход: result и error её снимают', () => {
    const shown = feed(initialChatState(), { type: 'turn_start_phase', phase: 'launching' });
    for (const end of [
      { type: 'error', text: 'сбой' },
      { type: 'result', subtype: 'success', durationMs: 1, numTurns: 1 },
    ]) {
      const s = applyServerMessage(shown, { sessionId: SID, ...end } as ServerMessage);
      expect(phases(s), `конец хода ${end.type}`).toHaveLength(0);
    }
  });

  // «queued» принадлежит СЛЕДУЮЩЕМУ ходу: TurnIntake шлёт её, пока предыдущий ход ещё
  // идёт (в ленте одна строка фаз — queued хода B заменяет фазу хода A). Конец чужого
  // хода (result/exited) не должен сносить очередь следующего хода; error — снимает всё.
  const queuedBehindBusy = () => feed(initialChatState(),
    { type: 'user_message', text: 'вопрос A' },
    { type: 'turn_start_phase', phase: 'waiting' },
    { type: 'text_delta', text: 'ответ A' },
    { type: 'user_message', text: 'вопрос B' },
    { type: 'turn_start_phase', phase: 'queued' },
  );

  it('queued переживает exited предыдущего хода: строка остаётся', () => {
    const s = applyServerMessage(queuedBehindBusy(), { sessionId: SID, type: 'exited' } as ServerMessage);
    expect(phases(s)).toEqual([{ kind: 'turn_start_phase', phase: 'queued' }]);
  });

  it('queued переживает result предыдущего хода: строка остаётся', () => {
    const s = applyServerMessage(queuedBehindBusy(), {
      sessionId: SID, type: 'result', subtype: 'success', durationMs: 1, numTurns: 1,
    } as ServerMessage);
    expect(phases(s)).toEqual([{ kind: 'turn_start_phase', phase: 'queued' }]);
  });

  it('error снимает и queued: отказ закрывает всю цепочку', () => {
    const s = applyServerMessage(queuedBehindBusy(), { sessionId: SID, type: 'error', text: 'сбой' } as ServerMessage);
    expect(phases(s)).toHaveLength(0);
  });

  it('поставленная queued остаётся живой строкой: следующая фаза её заменяет, не плодит вторую', () => {
    const s = applyServerMessage(queuedBehindBusy(), { sessionId: SID, type: 'turn_start_phase', phase: 'context' } as ServerMessage);
    expect(phases(s)).toEqual([{ kind: 'turn_start_phase', phase: 'context' }]);
  });

  it('неизвестная фаза игнорируется: стоящую строку не меняет, новой не плодит', () => {
    // фаза, которой нет среди известных (например, добавлена на бэке раньше фронта)
    const shown = feed(initialChatState(), { type: 'turn_start_phase', phase: 'waiting' });
    expect(applyServerMessage(shown, { sessionId: SID, type: 'turn_start_phase', phase: 'rendering' } as ServerMessage)).toBe(shown);
    const empty = initialChatState();
    expect(applyServerMessage(empty, { sessionId: SID, type: 'turn_start_phase', phase: 'rendering' } as ServerMessage)).toBe(empty);
  });
});

// Карточка результата этапа (S-DL): upsert по детерминированному id
// (stage-result:{taskId}:v{N}) — две доставки одного Done (событие + тик будильника фичи,
// история + live) дают одну карточку. Версии старше текущей помечаются superseded (бэк
// старую карточку не переиздаёт). Гард: повтор события той же версии не откатывает
// состояние, запоздалое vN не откатывает vN+1.
describe('applyServerMessage: stage_result — карточка результата этапа', () => {
  const card = (over: Partial<{ id: string; taskId: string; version: number; state: string }> = {}) => ({
    type: 'stage_result',
    id: over.id ?? 'stage-result:t1:v1',
    taskId: over.taskId ?? 't1',
    stageId: 'design', role: 'design',
    version: over.version ?? 1,
    state: over.state ?? 'pending',
    summary: 'Итог этапа.', mockupPaths: [], decidedBy: null, comment: null,
  });
  const stored = (over: Parameters<typeof card>[0] = {}) => {
    const { type: _t, ...rest } = card(over);
    return { kind: 'stage_result', ...rest };
  };
  const cards = (s: ChatState) => s.items.filter(i => i.kind === 'stage_result') as Extract<ChatItem, { kind: 'stage_result' }>[];

  it('одна и та же stage_result из живой ленты и из истории даёт ровно 1 элемент ленты', () => {
    // История: запись нормализуется в одну карточку
    const hist = snapshot(stored());
    expect(hist.filter(i => i.kind === 'stage_result')).toHaveLength(1);
    // Живая лента: то же событие дважды (веерная доставка) — всё равно одна карточка
    let s = feed(initialChatState(), card());
    s = feed(s, card());
    expect(cards(s)).toHaveLength(1);
    // Живое событие поверх карточки из истории (тот же id) — upsert, не дубль
    const merged = applyServerMessage({ ...initialChatState(), items: hist }, card() as ServerMessage);
    expect(cards(merged)).toHaveLength(1);
  });

  it('повтор события той же версии не откатывает состояние карточки', () => {
    // Карточка pending; повтор той же версии с тем же составом — состояние не меняется
    const s = feed(initialChatState(), card());
    const again = applyServerMessage(s, card() as ServerMessage);
    expect(again).toBe(s); // та же ссылка: подписчиков не будим
    expect(cards(again)[0].state).toBe('pending');
  });

  it('приход новой версии помечает карточку старой superseded', () => {
    let s = feed(initialChatState(), card());
    s = feed(s, card({ id: 'stage-result:t1:v2', version: 2 }));
    const byVer = new Map(cards(s).map(c => [c.version, c]));
    expect(byVer.get(1)!.state).toBe('superseded');
    expect(byVer.get(1)!.supersededBy).toBe(2);
    expect(byVer.get(2)!.state).toBe('pending');
  });

  it('запоздалое событие v1 после v2 не откатывает vN+1', () => {
    let s = feed(initialChatState(), card({ id: 'stage-result:t1:v2', version: 2 }));
    s = feed(s, card()); // запоздалый v1
    const byVer = new Map(cards(s).map(c => [c.version, c]));
    expect(byVer.get(2)!.state).toBe('pending'); // v2 не тронута
    expect(byVer.get(1)!.state).toBe('superseded'); // запоздалая карточка сразу вытеснена
  });

  it('история: версия старше текущей помечается superseded при нормализации', () => {
    const items = snapshot(stored(), stored({ id: 'stage-result:t1:v2', version: 2 }));
    const sr = items.filter(i => i.kind === 'stage_result') as Extract<ChatItem, { kind: 'stage_result' }>[];
    expect(sr.find(c => c.version === 1)!.state).toBe('superseded');
    expect(sr.find(c => c.version === 2)!.state).toBe('pending');
  });
});

// === LS-2: сверка записей 'unconfirmed' ===
// Обрыв на sendMessage: исход неизвестен, запись живёт 'unconfirmed', пока
// «моя» реплика с её текстом не появится в ленте или очереди (стало БОЛЬШЕ
// seen — числа на момент отправки). Переотправки нет ни на одном пути —
// только сверка и клик человека.

const MY = 'u-me';
const userMsg = (text: string, extra: Partial<ChatItem> = {}): ChatItem =>
  ({ kind: 'user_message', text, ...extra } as ChatItem);
const lsRec = (over: Partial<LocalSend> = {}): LocalSend => ({
  localId: 'ls-1', text: 'делай', attachedPaths: [], mode: null, seen: 0, state: 'unconfirmed',
  ...over,
});
const stateWith = (outbox: LocalSend[], items: ChatItem[] = [], pending: PendingChatMessage[] = []): ChatState => ({
  ...initialChatState(), outbox, items, pending,
});
const queuedUser = (over: Partial<PendingChatMessage> = {}): PendingChatMessage => ({
  id: 'pm-1', text: 'делай', enqueuedAt: '2026-12-14T00:00:00Z', kind: 'user', ...over,
});

describe('reconcileLocalSends: предикат «моя ручная реплика»', () => {
  it('голый user_message, senderUserId мой или пустой — моя', () => {
    expect(isMyManualMessage(userMsg('делай'), MY)).toBe(true);            // поля нет — реплика этого устройства
    expect(isMyManualMessage(userMsg('делай', { senderUserId: MY }), MY)).toBe(true);
    expect(isMyManualMessage(userMsg('делай', { senderUserId: '' }), MY)).toBe(true);
  });

  it('не моя: auto, viaAgent, systemDirective, персона, доклад из другого чата, staffNote', () => {
    const extras: Array<Partial<ChatItem>> = [
      { auto: true }, { viaAgent: true }, { systemDirective: true },
      { senderPersonaId: 'p1' }, { senderOrigin: 'other-chat' }, { staffNote: 'заметка' },
    ];
    for (const extra of extras)
      expect(isMyManualMessage(userMsg('делай', { ...extra, senderUserId: MY }), MY)).toBe(false);
    // Чужой kind в ленте (текст-карточка) — тоже не реплика
    expect(isMyManualMessage({ kind: 'text', text: 'делай' } as ChatItem, MY)).toBe(false);
  });

  // Мутация «убрать фильтр автора» (считать реплику моей при любом senderUserId)
  // краснит РОВНО этот тест сверки
  it('сверка: чужой senderUserId с тем же текстом запись не гасит', () => {
    const st = stateWith([lsRec()], [userMsg('делай', { senderUserId: 'u-other' })]);
    expect(countMyWithText(st, 'делай', MY)).toBe(0);
    const next = reconcileLocalSends(st, MY);
    expect(next).toBe(st); // состояние то же — подписчиков не будим
    expect(next.outbox).toHaveLength(1);
    expect(next.outbox[0].state).toBe('unconfirmed');
  });
});

describe('reconcileLocalSends: правила гашения', () => {
  it('снимок/событие: «моих» реплик с текстом стало больше seen — запись гаснет', () => {
    // seen=0 на отправке; в ленте появилась моя реплика с тем же текстом (сервер принял)
    const st = stateWith([lsRec({ seen: 0 })], [userMsg('делай', { senderUserId: MY })]);
    const next = reconcileLocalSends(st, MY);
    expect(next.outbox).toHaveLength(0);
    expect(next.items).toHaveLength(1); // ленту сверка не трогает
  });

  it('счётчик не вырос (реплика была ещё на отправке) — запись остаётся', () => {
    // seen=1: на момент отправки в ленте уже была моя реплика с этим текстом
    const st = stateWith([lsRec({ seen: 1 })], [userMsg('делай', { senderUserId: MY })]);
    const next = reconcileLocalSends(st, MY);
    expect(next).toBe(st);
    expect(next.outbox).toHaveLength(1);
  });

  it('несколько записей с одним текстом — гаснет старейшая: одна доставка потребляет одну карточку', () => {
    const st = stateWith(
      [lsRec({ localId: 'ls-1', seen: 0 }), lsRec({ localId: 'ls-2', seen: 0 })],
      [userMsg('делай', { senderUserId: MY })],
    );
    const next = reconcileLocalSends(st, MY);
    // Одна доставшаяся реплика — гаснет только старшая; вторая ждёт следующего события/снимка
    expect(next.outbox.map(o => o.localId)).toEqual(['ls-2']);
  });

  it('две доставки гасят обе записи (каждая потребляет свою реплику)', () => {
    const st = stateWith(
      [lsRec({ localId: 'ls-1', seen: 0 }), lsRec({ localId: 'ls-2', seen: 0 })],
      [userMsg('делай', { senderUserId: MY }), userMsg('делай', { senderUserId: MY })],
    );
    const next = reconcileLocalSends(st, MY);
    expect(next.outbox).toHaveLength(0);
  });

  it('очередь: запись kind user с моим senderUserId гасит, чужая и агентская — нет', () => {
    expect(reconcileLocalSends(stateWith([lsRec()], [], [queuedUser({ senderUserId: MY })]), MY).outbox).toHaveLength(0);
    const stOther = stateWith([lsRec()], [], [queuedUser({ senderUserId: 'u-other' })]);
    expect(reconcileLocalSends(stOther, MY)).toBe(stOther);
    // kind 'agent' (chats_send из чужого чата) — не «моя» реплика при любом senderUserId
    const stAgent = stateWith([lsRec()], [], [queuedUser({ senderUserId: MY, kind: 'agent' })]);
    expect(reconcileLocalSends(stAgent, MY)).toBe(stAgent);
    expect(isMyPendingMessage(queuedUser({ senderUserId: MY }), MY)).toBe(true);
    expect(isMyPendingMessage(queuedUser({ kind: 'agent', senderUserId: MY }), MY)).toBe(false);
  });

  it('записей unconfirmed нет (только sending) — prev той же ссылкой, счётчик не считаем', () => {
    const st = stateWith([lsRec({ state: 'sending' })], [userMsg('делай', { senderUserId: MY })]);
    expect(reconcileLocalSends(st, MY)).toBe(st);
  });

  it('счётчик суммирует ленту и очередь: две «мои» реплики гасят обе записи', () => {
    // countMyWithText считает ленту и очередь одной мерой (та же, что seen на
    // отправке): 1+1=2 > seen 0 — каждая погашенная запись потребляет одну
    // найденную реплику, здесь гаснут обе
    const st = stateWith([lsRec({ localId: 'ls-1' }), lsRec({ localId: 'ls-2' })],
      [userMsg('делай')], [queuedUser()]);
    const next = reconcileLocalSends(st, MY);
    expect(next.outbox).toHaveLength(0);
  });
});
