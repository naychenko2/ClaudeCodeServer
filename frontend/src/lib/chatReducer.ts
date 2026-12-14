// Чистый редьюсер ленты чата: применяет входящее ServerMessage к состоянию сессии.
// Извлечён из useSession.ts, чтобы логику обработки сообщений можно было
// тестировать без рендера React. Побочные эффекты (загрузка истории, SignalR)
// остаются в хуке; редьюсер только считает следующее состояние.

import type { ChatItem, ServerMessage, RateLimitInfo, WorkLoopState, TeamImplementState, TeamWavePulse, SessionTeamImplement } from '../types';
import type { StartPhase } from '../features/chat/types';
import { canApplyStageState, STAGE_SUPERSEDED } from './stageDecision';
import { handsStatusFeedLine } from './localHands';
import { isBgLaunchResult } from './agentTail';
import { RUN_TESTS_TOOL, testRunKindLabel } from './toolLabels';
import { isFinalStages } from './toolTiming';

// Live-состояние режима «Командная реализация» из REST-гидратации (Session.teamImplement):
// та же нормализация полей, что у события team_implement в редьюсере. Освежение по REST
// (переподключение, вход в чат) подменяет live-объект, не ломая держащийся за него UI.
// null — режим выключен: возвращаем неактивный снимок, а не undefined, чтобы перекрыть
// устаревший live-объект (undefined означало бы «событий не было» и отдало бы слово
// живущему в сторе stale-состоянию)
export function teamImplementSnapshot(ti: SessionTeamImplement | null): TeamImplementState {
  return {
    active: ti !== null,
    stage: ti?.stage ?? 'idle',
    waveNumber: ti?.waveNumber ?? 0,
    plannedWaves: ti?.plannedWaves ?? 0,
    autoWaves: ti?.autoWaves ?? true,
    coordinatorPersonaId: ti?.coordinatorPersonaId ?? null,
    plannerPersonaId: ti?.plannerPersonaId ?? null,
    executorPersonaIds: ti?.executorPersonaIds ?? [],
    coordinatorNoCode: ti?.coordinatorNoCode ?? true,
    stopped: ti?.stopped ?? false,
    planCardId: ti?.planCardId ?? null,
    // У live-события modeLocked приходит посчитанным; на REST считаем из savedMode —
    // то же правило, что у teamImplementModeLocked для гидратации до первого события
    modeLocked: ti?.modeLocked ?? (ti?.savedMode != null),
    planVersion: ti?.planVersion ?? 0,
    savedMode: ti?.savedMode ?? null,
  };
}

// Часть состояния сессии, которой управляет редьюсер
export interface ChatState {
  items: ChatItem[];
  isWaiting: boolean;
  // Лимиты подписки по окнам (five_hour/seven_day/…) — последнее значение, обновляется каждый ход
  rateLimits: Record<string, RateLimitInfo>;
  // Идёт сворачивание контекста (system/status: compacting → compact_result)
  isCompacting: boolean;
  // Мягкое уведомление о последнем компакте (например «нечего сжимать») — не ошибка
  compactNote?: string;
  // Живое заполнение контекста посреди хода (событие context_usage после каждого ответа
  // модели): кольцо контекста в шапке двигается по ходу, а не раз в конце. Сбрасывается
  // на result (итог хода — в result.contextTokens) и на compact_boundary (после сжатия
  // прежняя цифра неверна). Транзитное — в историю не персистится.
  liveContextTokens?: number;
  // Live-состояние цикла «до готово» (событие work_loop, флаг work-loop).
  // undefined — событий ещё не было (UI берёт значение из Session.workLoop)
  workLoop?: WorkLoopState;
  // Live-состояние режима «Командная реализация» (событие team_implement).
  // undefined — событий ещё не было (UI берёт значение из Session.teamImplement)
  teamImplement?: TeamImplementState;
  // Живое состояние вызова планировщика (событие team_planning, транзитное — не персистится).
  // undefined — событий не было в этой сессии (плашка ориентируется только на стадию режима,
  // как раньше — актуально сразу после REST-гидратации/входа в чат посреди планирования);
  // { startedAt } — планировщик запущен, момент получения события клиентом (переживает
  // ремонт плашки, честнее отсчёта от Date.now() при монтировании); null — планировщик уже
  // закончил (событие приходит раньше, чем стадия team_implement — та ждёт запись файла
  // плана на диск, и без этого поля плашка «работает» ещё висела бы после готового результата)
  teamPlanning?: { startedAt: number; personaId?: string | null } | null;
  // Пульс волны командной реализации (Э2). Эфемерный — в ленту и историю не попадает;
  // бейдж показывает активность, поповер — список задач. undefined — пульсов ещё не было
  // (бэкенд старый или чат открыт до первой минуты волны); бейдж в этом случае выводит
  // прежний вид, без ложных тревог
  teamWavePulse?: TeamWavePulse;
  // Подсказка следующего сообщения — чип в композере.
  // Эфемерная: в историю не пишется, сбрасывается при отправке хода (в хуке).
  promptSuggestion: string | null;
  // Сообщения агентов, ждущие конца текущего хода. Держим отдельно от items: сервер шлёт
  // очередь полным снимком, и подмешивать её в ленту пришлось бы вставками-удалениями.
  // Рендерятся «призраками» после ленты; в историю не попадают.
  pending: PendingChatMessage[];
  // Мгновенный показ ручной отправки (LS-1): записи «Отправляется…» — слой рендерится после
  // ленты и очереди (ChatPanel → LocalSendList). Запись создаёт только send(auto=false),
  // синхронно с isWaiting, до joinTracked; исход хаба заменяет показ — started тем же setState
  // превращает запись в user_message в хвосте items, остальные (queued, queued-preempted,
  // refused, отказ хаба/упавший join) запись просто снимают. Отказ соединения при
  // sendMessage — исход неизвестен: запись становится 'unconfirmed' и гасится сверкой
  // с сервером или кнопкой (LS-2). Вне items и PERSISTED_KINDS: не персистится,
  // вкладку не покидает. См. LocalSend.
  outbox: LocalSend[];
  // Разовая команда композеру вернуть прерванное сообщение (composer_restore). null —
  // команды не было (или она уже отработана); хранится в состоянии, чтобы Composer отработал
  // его эффектом по seq, и гасится сразу после применения — см. consumeComposerRestore.
  composerRestore: ComposerRestore | null;
}

// Ожидающее доставки сообщение (снимок очереди сессии)
export interface PendingChatMessage {
  id: string;
  text: string;
  senderPersonaId?: string;
  // Источник, если сообщение пришло из другого проекта / вне проектов — чип в карточке
  senderOrigin?: string;
  // Имя чата-отправителя — подпись, когда персоны у него нет
  senderChatName?: string;
  enqueuedAt: string;
  // 'user' — сообщение человека из «честной очереди» (карточка «Вы», без персоны);
  // 'agent' (дефолт) — chats_send. Необязательное поле — совместимость со старым снимком
  kind?: 'user' | 'agent';
  // Только у пользовательских: превратить в чипы при отрисовке и вернуть в композер по «Стоп»
  attachedPaths?: string[];
  mode?: string | null;
  // Ждёт устройство локального проекта (ADR-016): лежит отдельно от обычной очереди и уйдёт
  // в работу, когда устройство выйдет на связь, а не по концу текущего хода
  waitingForDevice?: boolean;
  // Допуск записи к перебою по id («Прервать и отправить»): приходит с сервера (B3) —
  // кнопку клиент не вычисляет сам, чтобы она не появлялась там, где сервер откажет
  // (служебное восстановление steer, скрытые записи, ожидание устройства)
  preemptable?: boolean;
  // Кто поставил сообщение человека в очередь общего проекта; нет у агентских и старых
  senderUserId?: string;
}

// Запись мгновенного показа ручной отправки (LS-1): реплика, отправленная человеком,
// ещё не получившая исход хаба. Живёт вне items (ChatState.outbox): показ снимается
// исход-результатом — started становится user_message в хвосте items тем же setState,
// queued / queued-preempted / refused / транспортная ошибка — запись просто снимается.
// Переход — по localId, не по тексту: две отправки одного текста в полёте — разные
// записи, и ответ снимает свою. Не персистится: в PERSISTED_KINDS и историю не входит,
// вкладку не покидает (перезагрузка страницы теряет слой — как всё живое состояние).
export interface LocalSend {
  // Клиентский id записи (счётчик модуля useSession): под ним исход снимает запись
  localId: string;
  text: string;
  attachedPaths: string[];
  mode: string | null;
  // Счёт «моих» реплик с этим текстом на момент отправки (лента + очередь): сверка
  // гасит 'unconfirmed', когда таких реплик стало БОЛЬШЕ seen — реплика дошла до
  // сервера. Считает send (useSession) через countMyWithText
  seen: number;
  // 'sending' — исход хаба ещё не пришёл (LS-1). 'unconfirmed' (LS-2): sendMessage
  // отклонён ошибкой соединения/таймаута — исход неизвестен, сервер мог принять
  // реплику до обрыва; своей error-карточки нет, запись гасит сверка с сервером
  // (reconcileLocalSends) или кнопка «Убрать»
  state: 'sending' | 'unconfirmed';
}

// Команда композеру подставить прерванное сообщение (событие composer_restore).
// seq монотонно растёт — два подряд одинаковых payload тоже должны срабатывать в эффекте.
export interface ComposerRestore {
  text: string | null;
  attachedPaths: string[] | null;
  mode: string | null;
  // Дописать в КОНЕЦ черновика, а не подменить поле (LS-2): потоки отказа возвращают
  // текст ручной реплики в композер, и набранный пока человек черновик не должен
  // затираться (инвариант «текст ручной реплики не теряется»). Гейт «черновик важнее»
  // и разделитель — по правилу Composer.tsx:930 (префилл «Спросить Claude про это»)
  append?: boolean;
  seq: number;
}

export function initialChatState(): ChatState {
  return { items: [], isWaiting: false, rateLimits: {}, isCompacting: false, promptSuggestion: null, pending: [], outbox: [], composerRestore: null };
}

// Гасит разовую команду composer_restore после того, как её отработали Composer (текст,
// вложения) и ChatPanel (режим). Без гашения команда живёт в per-session состоянии стора
// сколько угодно долго и применяется заново при каждом возврате в чат — уже отправленный
// текст «воскресал» в поле ввода. Возвращает prev той же ссылкой, если гасить нечего.
export function consumeComposerRestore<S extends ChatState>(prev: S): S {
  return prev.composerRestore === null ? prev : { ...prev, composerRestore: null };
}

// === LS-2: сверка записей 'unconfirmed' с сервером ===
// Отправка упела ошибкой соединения (sendMessage отклонён НЕ отказом хаба): исход
// неизвестен — сервер мог принять реплику до обрыва. Запись получает state
// 'unconfirmed'; ни один путь не переотправляет реплику сам (инвариант), поэтому
// факт «реплика дошла» извлекается из применённых событий и снимков: в ленте
// (items) или в очереди (pending_messages) появляется «моя» реплика с тем же
// текстом — запись гаснет. Чистая функция: вызывается после каждого применённого
// события (onMessage) и применённого снимка (reloadHistory, реконнект,
// joinAndLoadHistory — см. useSession).

// «Моя ручная реплика» в ленте: ввод человека, а не автоматика, агент (chats_send),
// персона, доклад из другого чата или служебная заметка. Пустой senderUserId тоже
// «мой»: реплики этого устройства и история до поля senderUserId авторства не несут.
export function isMyManualMessage(item: ChatItem, myUserId: string | null): boolean {
  if (item.kind !== 'user_message') return false;
  if (item.auto || item.viaAgent || item.systemDirective) return false;
  if (item.senderPersonaId || item.senderOrigin || item.staffNote) return false;
  return !item.senderUserId || item.senderUserId === myUserId;
}

// «Моя» запись снимка очереди: kind 'user' — человек (агентские chats_send не наши);
// правило senderUserId то же, что у ленты
export function isMyPendingMessage(p: PendingChatMessage, myUserId: string | null): boolean {
  if (p.kind !== 'user') return false;
  return !p.senderUserId || p.senderUserId === myUserId;
}

// Число «моих» реплик с этим текстом: лента + очередь. Ровно та же мера, чем seen
// записи на момент отправки, — иначе сверка сравнивал бы несравнимое. Считаем по
// всему массиву. Про окно честно: снимок сервера — окно ~100 записей, живая
// лента дописывается в хвост. Обычно доставленная реплика в окно попадает —
// сверка срабатывает на событиях и снимках сразу после доставки; но между
// отправкой и снимком в ленту могло встать много нового, и реплика из окна
// выпадает — сверка роста не увидит, 'unconfirmed' не погасится, запись
// разрешит человек («Повторить»/«Убрать»).
export function countMyWithText(state: ChatState, text: string, myUserId: string | null): number {
  let n = 0;
  for (const it of state.items)
    if (it.kind === 'user_message' && it.text === text && isMyManualMessage(it, myUserId)) n++;
  for (const p of state.pending)
    if (p.text === text && isMyPendingMessage(p, myUserId)) n++;
  return n;
}

// Гасит 'unconfirmed'-записи, чья реплика дошла до сервера: «моих» реплик с текстом
// записи стало больше seen (число на момент отправки). Несколько записей с одним
// текстом гасятся СТАРЕЙШИМИ первыми, каждая потребляет одну найденную реплику
// (одна доставка — одна карточка: остальные ждут следующего события/снимка — гасить
// обе по одной доставке было бы догадкой, какая из двух отправок дошла). Без
// 'unconfirmed'-записей или без роста счётчика возвращает prev той же ссылкой —
// подписчиков не будим.
export function reconcileLocalSends<S extends ChatState>(prev: S, myUserId: string | null): S {
  if (!prev.outbox.some(o => o.state === 'unconfirmed')) return prev;
  const outbox: (LocalSend | null)[] = prev.outbox.slice();
  let changed = false;
  // Счётчик найденных «моих» реплик по каждому тексту: гашение уменьшает его на 1
  const availByText = new Map<string, number>();
  for (let i = 0; i < outbox.length; i++) {
    const rec = outbox[i];
    if (!rec || rec.state !== 'unconfirmed') continue;
    let avail = availByText.get(rec.text);
    if (avail === undefined) {
      avail = countMyWithText(prev, rec.text, myUserId);
      availByText.set(rec.text, avail);
    }
    if (avail > rec.seen) {
      outbox[i] = null;
      changed = true;
      availByText.set(rec.text, avail - 1);
    }
  }
  if (!changed) return prev;
  return { ...prev, outbox: outbox.filter((o): o is LocalSend => o !== null) };
}

// Сообщение истории с сервера: сериализованный ChatItem без клиентских UI-полей
// (expanded/canRetry живут только в памяти вкладки и в историю не пишутся).
// kind — string: история несёт и не-ChatItem записи (workflow_progress, legacy, будущие)
interface StoredHistoryMessage {
  kind: string;
  [field: string]: unknown;
}

// Записи снесённых механик в истории старых чатов: рендера для них больше нет —
// молча пропускаем, чтобы старые чаты открывались без ошибок и мусорных элементов
const LEGACY_KINDS = new Set(['meeting', 'meeting_phase', 'pipeline', 'pipeline_phase']);

type ModelSwitchedItem = Extract<ChatItem, { kind: 'model_switched' }>;

// Сколько элементов хвоста ленты просматриваем в поисках ошибки, которую погасила подмена
// модели. Между ошибкой попытки и маркером подмены бывает только служебное (session_started
// новой попытки, resumed) — окна в три элемента хватает с запасом.
const SWITCH_COLLAPSE_WINDOW = 3;

// Добавляет маркер подмены модели, схлопывая с ним промежуточную ошибку провайдера (529 и
// т.п.), если она стоит прямо перед ним: ход состоялся на другой модели, красная карточка —
// ложная тревога. Сырой текст не теряем — он уезжает в «Подробности» самого маркера.
// Бэкенд такие ошибки гасит сам (FallbackLlmSessionAdapter), так что это страховка: история
// старых чатов пару уже хранит, да и непогашенная ошибка не должна пугать зря.
// Всё, кроме служебных элементов хода, обрывает поиск: текст/ответ или сообщение
// пользователя между ошибкой и подменой означают, что ошибка была не от этой попытки.
function appendModelSwitched(items: ChatItem[], pill: ModelSwitchedItem): void {
  const from = Math.max(0, items.length - SWITCH_COLLAPSE_WINDOW);
  for (let i = items.length - 1; i >= from; i--) {
    const it = items[i];
    if (it.kind === 'session_started' || it.kind === 'resumed') continue;
    if (it.kind !== 'error') break;
    items.splice(i, 1);
    items.push({ ...pill, details: pill.details ?? it.details ?? it.text });
    return;
  }
  items.push(pill);
}

// Состояние нормализатора истории: уже построенные элементы + перенос, нужный для
// продолжения хвоста: lastPersonaId/sawText — derive-разделитель на границе префикса и
// хвоста, lastTs — фолбэк даты для ошибок без своей. С W3 A2 курсор (lib/historyTail)
// снимков нормализатора не хранит: он держит сырое окно, а его проекция — полный проход
// normalizeHistory по окну (левый свёртка: префикс окна даёт те же элементы, что полная
// нормализация на тех же индексах).
export interface HistoryNormState {
  items: ChatItem[];
  lastPersonaId?: string;
  sawText: boolean;
  lastTs?: number;
}

// Нормализатор истории с состоянием: feed() применяет по одной сырой записи,
// snapshot() снимает текущее состояние (копию items и перенос) — это снимок курсора
// на якоре, seed() восстанавливает по нему состояние и продолжает с того же места.
// Нормализация — левый свёртка по записям: состояние полностью определяет продолжение,
// поэтому «продолжить от снимка» структурно равно «пройти историю заново целиком».
// normalizeHistory ниже — тот же проход одним вызовом: внести всё, снять результат.
export function createHistoryNormalizer(opts?: { deriveSpeakers?: boolean }): {
  seed(state: HistoryNormState): void;
  feed(msg: unknown): void;
  snapshot(): HistoryNormState;
  result(): ChatItem[];
} {
  const items: ChatItem[] = [];
  // Автор последней виденной text-реплики (undefined — реплик ещё не было)
  let lastPersonaId: string | undefined;
  let sawText = false;
  // Дата последнего сообщения, у которого она вообще была (user_message/text/error).
  // Нужна ошибкам: StoredErrorMessage.Timestamp появился поздно, и в историях до него
  // у error нет даты вовсе — тогда берём дату хода, к которому ошибка относится
  // (сообщение пользователя стоит прямо перед ней). Без этого фронт считает такую
  // ошибку сегодняшней и рисует красный баннер вместо кат-группы прошлых дней.
  let lastTs: number | undefined;

  return {
    // Продолжить от чужого снимка: элементы копируются (хвост дописывается в копию,
    // исходный массив курсора не мутируется), перенос берётся как есть
    seed(state: HistoryNormState) {
      for (const it of state.items) items.push(it);
      lastPersonaId = state.lastPersonaId;
      sawText = state.sawText;
      lastTs = state.lastTs;
    },

    feed(msg: unknown): void {
      const m = msg as StoredHistoryMessage;

      if (LEGACY_KINDS.has(m.kind as string)) return;

      const ownTs = (m as unknown as { timestamp?: number }).timestamp;
      if (typeof ownTs === 'number') lastTs = ownTs;

      if (m.kind === 'workflow_progress') {
        // Снапшот прогресса workflow из истории → в карточку tool_use (bgDone у tool_use
        // приходит собственным полем и переносится насквозь спредом ниже)
        const wp = m as unknown as { toolUseId?: string; isDone?: boolean; aborted?: boolean; agents?: unknown };
        const idx = items.findIndex(it => it.kind === 'tool_use' && it.id === wp.toolUseId);
        if (idx >= 0) {
          const ex = items[idx] as Extract<ChatItem, { kind: 'tool_use' }>;
          items[idx] = {
            ...ex,
            workflowAgents: (wp.agents ?? []) as Extract<ChatItem, { kind: 'tool_use' }>['workflowAgents'],
            workflowDone: wp.isDone === true,
            ...(wp.aborted === true ? { workflowAborted: true } : {}),
          };
        }
        return; // карточки без пары молча пропускаем (tool_use потерян — рендерить нечего)
      }

      if (opts?.deriveSpeakers && m.kind === 'text' && !(m as { parentToolUseId?: string }).parentToolUseId) {
        const pid = (m as { personaId?: string }).personaId;
        if (sawText && pid && pid !== lastPersonaId)
          items.push({ kind: 'companion_switched', label: '', personaId: pid });
        if (pid !== undefined) lastPersonaId = pid;
        sawText = true;
      }

      if (m.kind === 'thinking') items.push({ ...m, expanded: false } as unknown as ChatItem);
      // В истории дата называется timestamp, в ленте — ts (как у text/user_message ниже).
      // Фолбэк на дату хода — для историй до StoredErrorMessage.Timestamp
      else if (m.kind === 'error') {
        const { timestamp, ...rest } = m as unknown as Record<string, unknown> & { timestamp?: number };
        const ts = timestamp ?? lastTs;
        items.push({ ...rest, canRetry: false, ...(ts !== undefined ? { ts } : {}) } as unknown as ChatItem);
      }
      // Поля маркера подмены (model/previousModel/reason/details) переносятся как есть,
      // но пару «ошибка + подмена» из истории старых чатов схлопываем — см. appendModelSwitched
      else if (m.kind === 'model_switched') appendModelSwitched(items, m as unknown as ModelSwitchedItem);
      else if (m.kind === 'text' || m.kind === 'user_message' || m.kind === 'interrupted') {
        // В истории поле называется timestamp (StoredMessage.Timestamp), в ленте — ts:
        // без перекладывания панель поста осталась бы без времени после перезагрузки
        const { timestamp, ...rest } = m as unknown as Record<string, unknown> & { timestamp?: number };
        items.push({ ...rest, ...(timestamp !== undefined ? { ts: timestamp } : {}) } as unknown as ChatItem);
      }
      // У незавершённого вызова сервер пишет "result": null (и null-отметки времени), а лента
      // считает «нет результата» отсутствием поля: null-поля карточки отбрасываем, иначе после
      // F5 идущий или прерванный инструмент читался бы завершённым («готово» без времени)
      else if (m.kind === 'tool_use') {
        const entries = Object.entries(m as unknown as Record<string, unknown>).filter(([, v]) => v !== null);
        items.push(Object.fromEntries(entries) as unknown as ChatItem);
      }
      else if (m.kind === 'branched_from') {
        // Плашка «Ветка от …» (фича chat-branch): запись истории с sourceSessionId/sourceName,
        // ts перекладываем так же, как у text/user_message — без этого дата в ленте потеряется
        const { timestamp, ...rest } = m as unknown as Record<string, unknown> & { timestamp?: number };
        items.push({ ...rest, ...(timestamp !== undefined ? { ts: timestamp } : {}) } as unknown as ChatItem);
      }
      else if (m.kind === 'stage_result') {
        // Карточка результата этапа (S-DL): upsert по id — та же запись не дублирует карточку
        // (сверка история+live); версии задачи старше текущей помечаются superseded — бэк
        // старую карточку не переиздаёт, пометка клиентская (то же правило, что в редьюсере)
        const sr = m as unknown as Extract<ChatItem, { kind: 'stage_result' }>;
        const idx = items.findIndex(it => it.kind === 'stage_result' && it.id === sr.id);
        for (let i = items.length - 1; i >= 0; i--) {
          const it = items[i];
          if (it.kind === 'stage_result' && it.taskId === sr.taskId && it.version < sr.version && it.state !== STAGE_SUPERSEDED)
            items[i] = { ...it, state: STAGE_SUPERSEDED, supersededBy: sr.version };
        }
        if (idx >= 0) { items[idx] = sr; return; }
        // Запоздалая запись (в ленте уже есть версия новее) — карточка сразу superseded
        let newer = 0;
        for (const it of items)
          if (it.kind === 'stage_result' && it.taskId === sr.taskId && it.version > sr.version && it.version > newer)
            newer = it.version;
        items.push(newer > 0 ? { ...sr, state: STAGE_SUPERSEDED, supersededBy: newer } : sr);
      }
      else items.push(m as unknown as ChatItem);
    },

    // Снимок для курсора: копия built-элементов и перенос. Копия — чтобы следующая
    // догрузка (append/merge в хвосте) не мутировала префикс уже применённой ленты
    snapshot(): HistoryNormState {
      return { items: [...items], lastPersonaId, sawText, lastTs };
    },

    // Готовая лента: сам массив built (не копия — вызывающему нужен полный результат)
    result(): ChatItem[] {
      return items;
    },
  };
}

// Приводит сырую историю к ChatItem[]: проставляет UI-поля дефолтами —
// thinking свёрнут, error без кнопки повтора (повторять исторические ошибки нельзя).
// deriveSpeakers (групповой чат): между соседними text-сообщениями с разным personaId
// вставляется разделитель «Теперь отвечает: …» (label резолвится по personaId при рендере).
// Запись workflow_progress не рендерится отдельным элементом — вмерживается в свой
// tool_use (по toolUseId), ровно как live-событие workflow_progress в редьюсере.
// Неизвестные kind проходят насквозь — ChatItemView игнорирует их в default-ветке.
export function normalizeHistory(raw: unknown[], opts?: { deriveSpeakers?: boolean }): ChatItem[] {
  const norm = createHistoryNormalizer(opts);
  for (const msg of raw) norm.feed(msg);
  return norm.result();
}

// Виды элементов, которые бэкенд пишет в history.json — дискриминаторы StoredMessage
// (Protocol/StoredMessage.cs; workflow_progress персистится, но своим элементом ленты
// не становится — normalizeHistory вливает его в карточку tool_use). Всё остальное живёт
// только в ленте вкладки и при сверке «история сервера новее?» не считается: иначе
// live-only элемент завышает длину клиента, серверная история навсегда признаётся
// не новее, и оборванный посреди хода ответ залипает до перезагрузки страницы.
// Список белый, а не чёрный, намеренно: новый вид элемента ленты по умолчанию
// считается live-only и сверку не ломает.
// Сторож — `lib/chatReducer.test.ts`, describe «PERSISTED_KINDS ↔ StoredMessage.cs»: он
// ЧИТАЕТ StoredMessage.cs, вынимает дискриминаторы [JsonDerivedType] и сверяет с этим
// списком в обе стороны. Расхождение = красный тест; обе законные асимметрии (хранимый вид
// без своей строки ленты — workflow_progress; вид ленты без C#-типа — сейчас таких нет)
// перечислены там же поимённо, с объяснением каждой записи.
export const PERSISTED_KINDS = new Set<ChatItem['kind']>([
  'user_message', 'session_started', 'text', 'thinking', 'tool_use',
  'ask_question', 'plan_review', 'team_plan', 'team_escalation',
  'file_changed', 'result', 'fal_cost', 'glif_cost', 'compact_boundary', 'context_pruned', 'error',
  'work_loop_stopped', 'model_switched', 'branched_from', 'interrupted',
  'image_launch', 'image_file_moved', 'module_record', 'feature_workflow_confirmed',
  'stage_result',
]);

// Стоит ли заменить живую ленту историей с сервера: сравнение длин БЕЗ live-only
// элементов (фильтруются с обеих сторон: derive-разделители группового чата попадают
// и в нормализованную историю). При равной длине сервер новее, если последний
// text-элемент у него длиннее (дозаписанный хвост после флаша буфера).
// После замены items той же историей проверка даёт false — цикла перезагрузок нет.
export function serverHistoryNewer(serverItems: ChatItem[], prevItems: ChatItem[]): boolean {
  const countable = (items: ChatItem[]) => items.filter(i => PERSISTED_KINDS.has(i.kind));
  const server = countable(serverItems);
  const prev = countable(prevItems);
  if (server.length !== prev.length) return server.length > prev.length;

  const lastText = (items: ChatItem[]): string | null => {
    for (let i = items.length - 1; i >= 0; i--) {
      const it = items[i];
      if (it.kind === 'text') return it.text;
    }
    return null;
  };
  const s = lastText(server);
  if (s === null) return false;
  const p = lastText(prev);
  return p === null ? s.length > 0 : s.length > p.length;
}

// Погасить карточки, на которые ответили с ДРУГОГО устройства, пока событие
// interaction_resolved шло мимо нас (разрыв WS ровно в момент ответа). Точечная правка
// элементов, а НЕ подмена ленты историей — по двум причинам, каждая из которых сама по
// себе решающая:
//  • ответ длину ленты не меняет (он дописывает решение в существующий элемент), поэтому
//    сверка serverHistoryNewer его не видит в принципе — ни при равной длине, ни когда
//    живая лента успела уйти вперёд по дельтам ещё не сохранённого снимка;
//  • подмена унесла бы с экрана live-only элементы, которых в истории нет: permission_request
//    там не персистится вовсе, и живая карточка разрешения пропала бы вместе с кнопками —
//    отвечать было бы нечем, а CLI ждал бы до таймаута.
// Возвращает новый массив items или null, если гасить нечего (вызывающий оставит prev).
export function resolveCardsFromHistory(serverItems: ChatItem[], prevItems: ChatItem[]): ChatItem[] | null {
  const questions = new Map<string, Extract<ChatItem, { kind: 'ask_question' }>>();
  const plans = new Map<string, Extract<ChatItem, { kind: 'plan_review' }>>();
  for (const it of serverItems) {
    if (it.kind === 'ask_question' && it.resolved) questions.set(it.toolUseId, it);
    else if (it.kind === 'plan_review' && it.resolved) plans.set(it.requestId, it);
  }
  if (questions.size === 0 && plans.size === 0) return null;

  let changed = false;
  const next = prevItems.map(it => {
    if (it.kind === 'ask_question' && !it.resolved) {
      const src = questions.get(it.toolUseId);
      if (!src) return it;
      changed = true;
      return { ...it, resolved: true, answers: src.answers };
    }
    if (it.kind === 'plan_review' && !it.resolved) {
      const src = plans.get(it.requestId);
      if (!src) return it;
      changed = true;
      return { ...it, resolved: true, approved: src.approved, feedback: src.feedback };
    }
    return it;
  });
  return changed ? next : null;
}

// Завершён ли ход: последний содержательный элемент серверной истории — result или error.
// fal_cost дописывается асинхронно уже после конца хода, на признак не влияет. Пока ход
// идёт, хвостом истории всегда что-то из хода (user_message пишется в аккумулятор сразу
// при отправке) — ложного «завершён» это не даёт. Служит только лечению залипшего isWaiting
// (useSession): подмена ленты (adoptServerHistory ниже) держится более полного
// turnAlreadyEnded — у прерванного «Стопом» хода result нет, а лечение здесь вне его.
export function historyTurnFinished(items: ChatItem[]): boolean {
  for (let i = items.length - 1; i >= 0; i--) {
    const kind = items[i].kind;
    if (kind === 'fal_cost') continue;
    return kind === 'result' || kind === 'error';
  }
  return false;
}

// Подмена ленты серверной историей: сохранить в новой ленте нерешённые карточки
// permission_request из прежней, для которых в истории нет пары по requestId.
// Хаб реплеит их при JoinSession (SessionHub), но в history.json не пишет (их нет в
// PERSISTED_KINDS) — без переноса первая же подмена уносит карточку с кнопками, а CLI
// ждёт ответа до таймаута (дефект «карточка разрешения пропадает после F5»).
// Перенос только пока ход в истории не кончен; конец хода — те же маркеры, что у
// turnAlreadyEnded (result / error / interrupted / session_ended): один общий предикат,
// третьей копии нет. Прерванный «Стопом» или аварийный ход ответа уже не ждёт: выжившая
// карточка — зомби, сервер его ответ проигнорирует (IsStaleInteractionAnswer), а клиент
// оптимистично покрасит «разрешено». Решённые не переносим: вердикт живёт только в живой
// ленте, пары в истории нет — «решённая» карточка без ответа показала бы ложное «отвечено».
// Остаточный риск прежний: середина хода, ответ пришёл с другого устройства,
// interaction_resolved прошёл мимо — карточка висит до конца хода.
export function adoptServerHistory(
  serverItems: ChatItem[], prevItems: ChatItem[],
  // serverItems — вся история чата, а не окно последних записей (W3 A2: начальный кадр и
  // хвостовая склейка держат сырое окно, его проекция и приходит сюда). Только по полной
  // истории отсутствие карточки в serverItems означает устаревший снимок; в оконной
  // выборке отсутствие СТАРОЙ карточки — норма (она в ранней части, догрузится «Показать
  // ранее»), и перенос её в конец ленты плодил бы фантомную копию при каждой подмене —
  // дефект «карточка маршрута появляется снова после каждого доклада исполнителя».
  serverHistoryComplete = false,
): ChatItem[] {
  // Карточка авто-выбора маршрута (B2): бэкенд пишет её в историю ДО рассылки live-события
  // (AppendStoredOnceAsync), поэтому live-карточка в ленте означает, что запись там уже есть.
  // Снимок, снятый до записи, устаревший — без переноса подмена снесла бы карточку до
  // следующей загрузки. Это не интерактивная карточка: «конец хода» не делает её зомби,
  // поэтому её перенос не зависит от turnAlreadyEnded (в отличие от permission_request).
  const wfCarry: ChatItem[] = [];
  if (serverHistoryComplete) {
    const wfKnown = new Set<string>();
    for (const it of serverItems) if (it.kind === 'feature_workflow_confirmed') wfKnown.add(it.featureId);
    for (const it of prevItems)
      if (it.kind === 'feature_workflow_confirmed' && !wfKnown.has(it.featureId)) wfCarry.push(it);
  }
  if (turnAlreadyEnded(serverItems))
    return wfCarry.length ? [...serverItems, ...wfCarry] : serverItems;
  const known = new Set<string>();
  for (const it of serverItems) if (it.kind === 'permission_request') known.add(it.requestId);
  const carry = prevItems.filter(it =>
    (it.kind === 'permission_request' && !it.resolved && !known.has(it.requestId))
    || wfCarry.includes(it));
  return carry.length ? [...serverItems, ...carry] : serverItems;
}

// Модель последнего session_started этого чата — точка сравнения для пометки «Ответила …»
// (провалившаяся попытка перед фолбэк-подменой всегда успевает прислать свой session_started)
function lastKnownModel(items: ChatItem[]): string | null {
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i];
    if (it.kind === 'session_started' && it.model) return it.model;
  }
  return null;
}

// Вид прогона последнего вызова run_tests внутри сабагента agentId; вызова нет — undefined
function lastRunTestsKind(items: ChatItem[], agentId: string): string | undefined {
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i];
    if (it.kind === 'tool_use' && it.parentToolUseId === agentId && it.name === RUN_TESTS_TOOL)
      return testRunKindLabel(it.input);
  }
  return undefined;
}

// Вид прогона в подписи сабагента — производное от его детей, а не снимок на момент
// tool_progress: CLI шлёт прогресс «сейчас тесты» РАНЬШЕ, чем вызов run_tests с аргументами
// доезжает в ленту (FAIL Киры: при одном вызове вид не появлялся весь прогон). Поэтому вид
// пересчитывается и при приходе прогресса, и при приходе вызова run_tests внутри сабагента
function withRunTestsKind(items: ChatItem[], agentId: string): ChatItem[] {
  const idx = items.findIndex(it => it.kind === 'tool_use' && it.id === agentId);
  const agent = idx >= 0 ? items[idx] as Extract<ChatItem, { kind: 'tool_use' }> : undefined;
  if (!agent?.progress || agent.result != null || agent.progress.lastTool !== RUN_TESTS_TOOL) return items;
  const kind = lastRunTestsKind(items, agentId);
  if (kind === (agent.progress.lastToolKind ?? undefined)) return items;
  const next = [...items];
  next[idx] = { ...agent, progress: { ...agent.progress, lastToolKind: kind } };
  return next;
}

// Внеходовая вставка — строка, попавшая в ленту НЕ из потока текущего хода: правка файла,
// сделанная не этим чатом (человек, форматтер, соседний чат, фоновый агент — признак external
// ставит TurnFileWatcher). Такие строки прилетают асинхронно, в любой момент чужого ответа,
// и разрезать ими пост нельзя: ответ распадался бы на два блока со строкой посередине.
// Поэтому для склейки дельт они «прозрачны» — текст продолжает свой блок, а строка остаётся
// под ним. Симметрично серверу: TurnAccumulator.OnFileChanged откладывает такую запись, НЕ
// сбрасывая текстовый буфер, иначе история после перезагрузки разъехалась бы с живой лентой.
function isOutOfTurnInsert(item: ChatItem): boolean {
  return item.kind === 'file_changed' && item.external === true;
}

// Индекс открытого блока основного агента (текст/размышление), к которому клеится следующая
// дельта, или -1 (нужно начинать новый). Хвост внеходовых вставок пропускаем; всё остальное —
// вызов инструмента, карточка, правка файла этого же чата — законный разрез, как и раньше.
function openBlockIndex(items: ChatItem[], kind: 'text' | 'thinking'): number {
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i];
    if (isOutOfTurnInsert(it)) continue;
    // К блоку сабагента (parentToolUseId) дельту основного агента не приклеиваем —
    // начинаем новый элемент (тот же «разрез», что делает FlushBuffers в истории)
    if (it.kind === 'text' || it.kind === 'thinking')
      return it.kind === kind && !it.parentToolUseId ? i : -1;
    return -1;
  }
  return -1;
}

// Последний блок сабагента данного вида у данного родителя — для дедупа эха
// «история + live» при reconnect (см. case agent_text/agent_thinking)
function lastAgentBlock(items: ChatItem[], kind: 'text' | 'thinking', parentToolUseId: string) {
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i];
    if (it.kind === kind && it.parentToolUseId === parentToolUseId) return it;
  }
  return null;
}

// Хвостовой дедуп «докладов» (guest_text, user_message-доклад без персоны): сервер
// рассылает такие события ДВАЖДЫ — в session-группу SignalR и в project_/user_-группу
// (BroadcastSessionMessageAsync, SessionManager.cs) — клиент открытого чата состоит в обеих
// и получает одно и то же событие дважды, пока история не перезагрузится. Для этих событий
// сервер намеренно ставит один и тот же timestamp в обе рассылки (см. reportTs в
// SessionManager.ReportUpAsync и TaskExecutionService.ReportToDelegatorAsync) — совпадение
// timestamp + текста надёжно отличает призрачный повтор от двух легитимных сообщений подряд.
// Смотрим только хвост ленты — полный проход по items не нужен.
const DEDUP_TAIL_WINDOW = 5;

function hasTailDuplicate(items: ChatItem[], match: (item: ChatItem) => boolean): boolean {
  const from = Math.max(0, items.length - DEDUP_TAIL_WINDOW);
  for (let i = items.length - 1; i >= from; i--) {
    if (match(items[i])) return true;
  }
  return false;
}

// Помечен ли ТЕКУЩИЙ ход как законченный (result / «Стоп» / ошибка / прошлый аварийный
// выход). Идём с конца мимо содержимого хода (текст, размышления, вызовы, правки файлов) и
// останавливаемся на первом маркере конца либо на начале хода (сообщение пользователя).
//
// Смотреть только на последний элемент нельзя: после kill долетают дельты, бывшие в полёте,
// и хвостом снова становится текст — тогда `exited` убитого хода читался бы как авария и
// рисовал «AI завершился неожиданно» поверх честной отметки «Прервано».
export function turnAlreadyEnded(items: ChatItem[]): boolean {
  for (let i = items.length - 1; i >= 0; i--) {
    const kind = items[i].kind;
    if (kind === 'interrupted' || kind === 'error' || kind === 'session_ended' || kind === 'result') return true;
    if (kind === 'user_message') return false; // дошли до начала хода — маркера не было
  }
  return false;
}

// Индекс отметки «Ход остановлен пользователем», у которой кнопка «Повторить» ещё
// осмысленна (или -1). Кнопка перезапускает последний запрос, поэтому живёт только пока
// разговор не продолжился: первое же сообщение пользователя ниже отметки её гасит.
// Хвост самого прерванного хода (долетевшие дельты, result, exited) продолжением не
// считается — идём с конца и останавливаемся на первом из двух маркеров.
export function retryableInterruptedIndex(items: ChatItem[]): number {
  for (let i = items.length - 1; i >= 0; i--) {
    const kind = items[i].kind;
    if (kind === 'user_message') return -1;
    if (kind === 'interrupted') return i;
  }
  return -1;
}

// Снимает строку «ход ждёт слот локальной модели». Обычно её снимает само событие
// (position=0 при допуске/отказе/остановке), но строка принадлежит только своему ходу:
// оборванный WS или потерянное событие не должны оставлять её в закончившемся ходе —
// конец хода (result/error/exited) снимает её как failsafe. Без строки возвращает
// тот же массив (подписчиков не будит лишний раз).
// keepQueued: фаза «queued» принадлежит СЛЕДУЮЩЕМУ ходу — TurnIntake шлёт её, пока
// предыдущий ход ещё идёт. На result/exited такая строка обязана пережить конец
// чужого хода: снести её — значит лишить следующий хода его статуса старта.
// На error — как раньше, снимается всё: отказ закрывает всю цепочку.
function dropLocalTurnQueue(items: ChatItem[], keepQueued = false): ChatItem[] {
  const live = (it: ChatItem) =>
    it.kind === 'local_turn_queue' ||
    (it.kind === 'turn_start_phase' && (!keepQueued || it.phase !== 'queued'));
  return items.some(live) ? items.filter(it => !live(it)) : items;
}

// Известные фазы старта хода (StartPhase, без «done» — он снимает строку отдельно).
// Неизвестная фаза от сервера (например, новая добавлена на бэке раньше фронта)
// игнорируется: строка не меняется и не добавляется — иначе лента показала бы
// точку с пустой подписью.
// Единый источник списка: Record<StartPhase, true> — добавление фазы в union без
// ключа здесь даёт ошибку компиляции, копия списка руками не ведётся.
export const PHASE_KEYS: Record<StartPhase, true> = { queued: true, context: true, launching: true, waiting: true };
const KNOWN_START_PHASES: ReadonlySet<string> = new Set(Object.keys(PHASE_KEYS));

// Применяет сообщение сервера к состоянию. Возвращает prev той же ссылкой,
// если сообщение состояние не меняет (подписчиков можно не будить).
// Generic: работает и с ChatState, и с расширяющим его SessionState хука.
export function applyServerMessage<S extends ChatState>(prev: S, msg: ServerMessage): S {
  const withItems = (items: ChatItem[]): S => ({ ...prev, items });

  switch (msg.type) {
    case 'session_started':
      if (msg.isResume)
        return prev.items.some(i => i.kind === 'resumed')
          ? prev
          : withItems([...prev.items, { kind: 'resumed' }]);
      // Факты движка (H5B/H5F): ключ харнесса, версия контракта и поставщик старта —
      // хвостовой optional-контракт ServerMessage. Прямая передача: отсутствие поля
      // остаётся undefined (старые события и эталон), выдуманного дефолта нет.
      return withItems([...prev.items, { kind: 'session_started', model: msg.model, mode: msg.mode, cwd: msg.cwd, toolCount: msg.toolCount, mcpServers: msg.mcpServers, turnWorktree: msg.turnWorktree, provider: msg.provider, harnessKey: msg.harnessKey, contractVersion: msg.contractVersion }]);

    case 'text_delta': {
      // spread сохраняет прочие поля реплики (personaId — авторство). Блок ищем через
      // openBlockIndex: он не обязан быть последним — под ним могли осесть внеходовые строки.
      const at = openBlockIndex(prev.items, 'text');
      if (at >= 0) {
        const block = prev.items[at] as Extract<ChatItem, { kind: 'text' }>;
        const items = prev.items.slice();
        items[at] = { ...block, text: block.text + msg.text };
        return withItems(items);
      }
      // ts ставим на ПЕРВОЙ дельте поста — это момент, когда ассистент начал его писать
      // (тот же смысл, что у _textBufStartedAt в TurnAccumulator). Модели тут ещё нет:
      // её принесёт result в конце хода (case 'result' ниже)
      return withItems([...prev.items, { kind: 'text', text: msg.text, ts: Date.now() }]);
    }

    case 'user_message': {
      // Сервер-инициированная отправка (автоматизация/задача) и ввод пользователя
      // с ДРУГОГО устройства: их клиент не добавлял реплику оптимистично, поэтому
      // они приходят живьём. Соединение-отправитель сервер исключает (GroupExcept),
      // так что дублей у инициатора нет и дедуп его не касается.
      // «Доклад» без персоны (senderChatName) сервер иногда шлёт эхом дважды — см.
      // hasTailDuplicate. Дедуп только когда сервер прислал timestamp явно (общий
      // reportTs для обоих проходов) — на fallback Date.now() полагаться нельзя.
      // Имя чата-отправителя в сравнение не входит: явную метку несёт и реплика REST-канала
      // без имени (сторож, авто-сообщение) — без такой защиты её живой кадр и снимок
      // истории печатились бы дважды. Реплика самого пользователя без метки (opt-ввод)
      // под дедуп не попадает: у неё нет общей метки с эхом, и два повтора подряд легитимны.
      const ts = msg.timestamp ?? Date.now();
      if (msg.timestamp !== undefined
        && hasTailDuplicate(prev.items, it =>
          it.kind === 'user_message' && it.ts === ts && it.text === msg.text))
        return prev;
      return withItems([...prev.items, {
        kind: 'user_message', text: msg.text,
        ts,
        ...(msg.attachedPaths ? { attachedPaths: msg.attachedPaths } : {}),
        ...(msg.senderPersonaId ? { senderPersonaId: msg.senderPersonaId } : {}),
        ...(msg.senderOrigin ? { senderOrigin: msg.senderOrigin } : {}),
        ...(msg.senderChatName ? { senderChatName: msg.senderChatName } : {}),
        ...(msg.staffNote ? { staffNote: msg.staffNote } : {}),
        ...(msg.auto ? { auto: true } : {}),
        ...(msg.delegationTaskId ? { delegationTaskId: msg.delegationTaskId } : {}),
        ...(msg.imageSnapshot ? { imageSnapshot: msg.imageSnapshot } : {}),
        ...(msg.senderUserId ? { senderUserId: msg.senderUserId } : {}),
      }]);
    }

    case 'pending_messages':
      // Полный снимок очереди — заменяем целиком. Доставленное сообщение исчезает отсюда
      // и приходит обратной стороной как обычный user_message.
      return { ...prev, pending: msg.items };

    case 'composer_restore':
      // «Стоп» вернул прерванное пользовательское сообщение в композер. seq растёт всегда —
      // даже при пустом payload (чтобы эффект в Composer сработал и отметил заморозку),
      // и даже если два restore подряд несут одинаковый текст (повторный «Стоп»).
      return {
        ...prev,
        composerRestore: {
          text: msg.text ?? null,
          attachedPaths: msg.attachedPaths ?? null,
          mode: msg.mode ?? null,
          seq: (prev.composerRestore?.seq ?? 0) + 1,
        },
      };

    case 'guest_text': {
      // Модель Z: гостевая реплика исполнителя-персоны, вставленная без агентского хода.
      // Рендерится как обычная text-реплика с её личностью (personaId) — маркер доклада
      // распознаётся в ChatItemView (parseDelegationReport), не здесь. Сервер шлёт такой
      // «доклад» эхом дважды — см. hasTailDuplicate; дедуп только при явном timestamp.
      const ts = msg.timestamp ?? Date.now();
      if (msg.timestamp !== undefined
        && hasTailDuplicate(prev.items, it =>
          it.kind === 'text' && it.ts === ts && it.text === msg.text && it.personaId === msg.personaId))
        return prev;
      return withItems([...prev.items, {
        kind: 'text', text: msg.text, personaId: msg.personaId, ts,
        ...(msg.delegationTaskId ? { delegationTaskId: msg.delegationTaskId } : {}),
      }]);
    }

    case 'thinking_delta': {
      const at = openBlockIndex(prev.items, 'thinking');
      if (at >= 0) {
        const block = prev.items[at] as Extract<ChatItem, { kind: 'thinking' }>;
        const items = prev.items.slice();
        items[at] = { ...block, text: block.text + msg.text };
        return withItems(items);
      }
      return withItems([...prev.items, { kind: 'thinking', text: msg.text, expanded: false }]);
    }

    // Текст/thinking сабагента: приходят целыми блоками, каждый — отдельным элементом ленты
    // (рендерится внутри карточки родительского tool_use). Мягкий дедуп закрывает гонку
    // «история уже загружена + live-событие догнало» при reconnect: дублем считается
    // только совпадение с ПОСЛЕДНИМ блоком того же вида у того же родителя — более
    // ранние совпадения легитимны (агент повторил ту же реплику позже).
    case 'agent_text':
      return lastAgentBlock(prev.items, 'text', msg.parentToolUseId)?.text === msg.text
        ? prev
        : withItems([...prev.items, { kind: 'text', text: msg.text, parentToolUseId: msg.parentToolUseId }]);

    case 'agent_thinking':
      return lastAgentBlock(prev.items, 'thinking', msg.parentToolUseId)?.text === msg.text
        ? prev
        : withItems([...prev.items, { kind: 'thinking', text: msg.text, expanded: false, parentToolUseId: msg.parentToolUseId }]);

    case 'tool_use': {
      // Дедуп по id: ранняя карточка из стрима + финальный assistant с тем же id → обновляем
      const idx = prev.items.findIndex(it => it.kind === 'tool_use' && it.id === msg.id);
      if (idx >= 0) {
        const next = [...prev.items];
        const ex = next[idx] as Extract<ChatItem, { kind: 'tool_use' }>;
        // Старт сдвигается на финальный tool_use — так же делает история (TurnAccumulator.OnToolUse).
        // Фактический старт (tool_started) не трогаем: MCP-вызов может стартовать раньше, чем
        // финальный tool_use дойдёт до ленты
        next[idx] = { ...ex, name: msg.name, input: msg.input, streamingArg: undefined, parentToolUseId: msg.parentToolUseId ?? ex.parentToolUseId, startedAt: ex.started ? ex.startedAt : msg.startedAt ?? ex.startedAt };
        const parent = msg.parentToolUseId ?? ex.parentToolUseId;
        return withItems(msg.name === RUN_TESTS_TOOL && parent ? withRunTestsKind(next, parent) : next);
      }
      const added: ChatItem[] = [...prev.items, { kind: 'tool_use', id: msg.id, name: msg.name, input: msg.input, parentToolUseId: msg.parentToolUseId, ...(msg.startedAt !== undefined ? { startedAt: msg.startedAt } : {}) }];
      return withItems(msg.name === RUN_TESTS_TOOL && msg.parentToolUseId ? withRunTestsKind(added, msg.parentToolUseId) : added);
    }

    case 'tool_input_delta':
      return withItems(prev.items.map(it =>
        it.kind === 'tool_use' && it.id === msg.toolUseId ? { ...it, streamingArg: msg.partialJson } : it
      ));

    // Фактический старт (task_started): результат уже есть — старт опоздал, не трогаем
    case 'tool_started': {
      // typeof, а не === undefined: старт null не должен затирать уже известный
      const startedAt = msg.startedAt;
      if (typeof startedAt !== 'number') return prev;
      // appearedAt — момент появления вызова (прежний startedAt, первый из всех стартов): от
      // него индикатор считает порог показа, чтобы подпись не мигала глаголами на старте
      return withItems(prev.items.map(it =>
        it.kind === 'tool_use' && it.id === msg.toolUseId && it.result == null
          ? { ...it, startedAt, started: true, appearedAt: it.appearedAt ?? it.startedAt }
          : it
      ));
    }

    // Живой прогресс (сабагент, локальная генерация): только идущей карточке — опоздавший
    // после результата снимок «готово» не перебивает
    case 'tool_progress': {
      const { type: _t, toolUseId, sessionId: _s, stages, totals, ...rest } = msg;
      // Последнее событие прогона тестов (этапы закрыты, итог) — без stage: подпись прогресса
      // оно не трогает. Этапы и итог принимаются и после результата (событие идёт мимо CLI и
      // может его обогнать или отстать), но снимок без итога итог не стирает
      const final = stages != null && rest.stage == null;
      // Сабагент гоняет тесты: CLI присылает только имя инструмента, вид прогона берём из
      // аргумента kind его последнего вызова run_tests — подпись «сейчас «тесты · vitest»».
      // Вызова ещё нет в ленте — вид дорисует его приход (withRunTestsKind в tool_use)
      return withItems(withRunTestsKind(prev.items.map(it => {
        if (it.kind !== 'tool_use' || it.id !== toolUseId) return it;
        let next = it;
        // Финальный снимок (итог есть либо последний этап закрыт) поздним живым не
        // перетирается: иначе «✕ сборка» оборванного прогона вернулась бы в «✓ сборка»
        if (stages != null && !(isFinalStages(it.stages, it.totals) && !isFinalStages(stages, totals)))
          next = { ...next, stages, ...(totals != null ? { totals } : {}) };
        if (it.result == null && !final) {
          // Метка последнего события, сдвинувшего прогресс: от неё отсчитывается «осталось» —
          // оценка фиксируется на момент события и честно тает, а не пересчитывается вечно.
          // Повтор того же снимка метку не двигает (иначе новый ETA вычитался бы дважды)
          const moved = it.progress?.percent !== rest.percent || it.progress?.label !== rest.label
            || it.progress?.etaSeconds !== rest.etaSeconds;
          next = { ...next, progress: rest, ...(moved ? { progressAt: Date.now() } : {}) };
        }
        return next;
      }), toolUseId));
    }

    case 'tool_result':
      // streamingArg сбрасываем и здесь: результат пришёл — стрим аргументов точно кончился.
      // Страховка от пропуска финального tool_use (реконнект/гонка) — иначе карточка,
      // рендерящая по streamingArg (WidgetView), навсегда зависает в состоянии «готовлю».
      // Если input так и остался пустым (ранняя карточка), достраиваем его из накопленного
      // стрима: streamingArg к этому моменту обычно содержит полный JSON аргументов.
      return withItems(prev.items.map(item => {
        if (!(item.kind === 'tool_use' && item.id === msg.toolUseId)) return item;
        let input = item.input;
        const inputEmpty = input == null
          || (typeof input === 'object' && Object.keys(input as object).length === 0);
        if (item.streamingArg !== undefined && inputEmpty) {
          try { input = JSON.parse(item.streamingArg); }
          catch { /* неполный json — оставляем как было */ }
        }
        return { ...item, input, result: msg.content, isError: msg.isError, streamingArg: undefined, ...(msg.finishedAt !== undefined ? { finishedAt: msg.finishedAt } : {}) };
      }));

    // Ожидающие карточки сервер РЕПЛЕИТ при JoinSession (реконнект, пока CLI ждёт ответа) —
    // обработка идемпотентна: дубль по requestId/toolUseId не добавляется повторно.
    case 'permission_request':
      if (prev.items.some(it => it.kind === 'permission_request' && it.requestId === msg.requestId))
        return prev.isWaiting ? prev : { ...prev, isWaiting: true };
      return {
        ...prev,
        isWaiting: true,
        items: [...prev.items, {
          kind: 'permission_request',
          requestId: msg.requestId,
          toolName: msg.toolName,
          toolInput: msg.toolInput,
          resolved: false,
        }],
      };

    case 'ask_question':
      if (prev.items.some(it => it.kind === 'ask_question' && it.toolUseId === msg.toolUseId))
        return prev.isWaiting ? prev : { ...prev, isWaiting: true };
      return {
        ...prev,
        isWaiting: true,
        items: [...prev.items, {
          kind: 'ask_question',
          toolUseId: msg.toolUseId,
          input: msg.input,
          resolved: false,
        }],
      };

    case 'plan_review':
      if (prev.items.some(it => it.kind === 'plan_review' && it.requestId === msg.requestId))
        return prev.isWaiting ? prev : { ...prev, isWaiting: true };
      return {
        ...prev,
        isWaiting: true,
        items: [...prev.items, {
          kind: 'plan_review',
          requestId: msg.requestId,
          plan: msg.plan,
          resolved: false,
        }],
      };

    // Ответ с другого устройства: гасим свою копию карточки и показываем принятое решение.
    // На устройстве отвечавшего карточка уже resolved — тогда возвращаем prev, чтобы не
    // дёргать лишний рендер. isWaiting не трогаем: ход продолжается, статус приедет
    // отдельным status_changed (как и у отвечавшего клиента).
    case 'interaction_resolved': {
      let changed = false;
      const items = prev.items.map(it => {
        if (it.kind === 'ask_question' && msg.kind === 'question'
          && it.toolUseId === msg.id && !it.resolved) {
          changed = true;
          return { ...it, resolved: true, answers: msg.answers };
        }
        if (it.kind === 'permission_request' && msg.kind === 'permission'
          && it.requestId === msg.id && !it.resolved) {
          changed = true;
          return { ...it, resolved: true, decision: msg.decision };
        }
        if (it.kind === 'plan_review' && msg.kind === 'plan'
          && it.requestId === msg.id && !it.resolved) {
          changed = true;
          return { ...it, resolved: true, approved: msg.approved, feedback: msg.feedback };
        }
        return it;
      });
      return changed ? { ...prev, items } : prev;
    }

    case 'file_changed': {
      // Дедуп за ход: повторная правка того же файла обновляет существующую строку
      // (дельты суммируем), а не плодит новую. Граница хода — последний 'result'
      // (симметрично серверному TurnAccumulator.OnFileChanged).
      for (let i = prev.items.length - 1; i >= 0; i--) {
        const it = prev.items[i];
        if (it.kind === 'result') break;
        if (it.kind === 'file_changed' && it.path === msg.path) {
          const items = prev.items.slice();
          // external — по И: если хоть один вклад был от модели этого чата, строка в целом не «чужая»
          items[i] = {
            ...it, added: it.added + msg.added, removed: it.removed + msg.removed,
            external: (it.external ?? false) && (msg.external ?? false),
          };
          return withItems(items);
        }
      }
      return withItems([...prev.items, { kind: 'file_changed', path: msg.path, added: msg.added, removed: msg.removed, external: msg.external }]);
    }

    case 'result': {
      // Модель хода известна только сейчас — проставляем её постам ЭТОГО хода задним
      // числом (тот же backfill, что делает TurnAccumulator.OnResultAsync для истории,
      // иначе живая лента и перезагрузка расходились бы). Границей хода назад служит
      // предыдущий result; сабагентские тексты (parentToolUseId) пропускаем — они
      // могли идти другой моделью.
      // Строка ожидания слота относится только к этому ходу: position=0 снимает её обычно
      // раньше, но до конца хода она точно не переживёт (failsafe, см. dropLocalTurnQueue).
      // «queued» следующего хода — не трогать: result хода A не должен сносить очередь хода B
      const items = dropLocalTurnQueue(prev.items.slice(), true);
      if (msg.usageModel) {
        for (let i = items.length - 1; i >= 0; i--) {
          const it = items[i];
          if (it.kind === 'result') break;
          if (it.kind === 'text' && !it.parentToolUseId && !it.model)
            items[i] = { ...it, model: msg.usageModel };
        }
      }
      // Факты движка результата (H5B): те же хвостовые optional, что у session_started —
      // прямая передача, без дефолтов (см. комментарий там же)
      items.push({ kind: 'result', subtype: msg.subtype, durationMs: msg.durationMs, numTurns: msg.numTurns, usage: msg.usage, totalCostUsd: msg.totalCostUsd, apiErrorStatus: msg.apiErrorStatus, permissionDenials: msg.permissionDenials, contextTokens: msg.contextTokens, durationApiMs: msg.durationApiMs, promptCache: msg.promptCache, harnessKey: msg.harnessKey, contractVersion: msg.contractVersion });
      return { ...prev, isWaiting: false, items, liveContextTokens: undefined };
    }

    case 'fal_cost':
      // Стоимость генерации fal.ai приходит асинхронно. Дедуп по requestId
      // (run_model + get_job_result несут один id; возможен повтор из истории).
      return prev.items.some(it => it.kind === 'fal_cost' && it.requestId === msg.requestId)
        ? prev
        : withItems([...prev.items, { kind: 'fal_cost', requestId: msg.requestId, endpointId: msg.endpointId, costUsd: msg.costUsd, outputUnits: msg.outputUnits, unitPrice: msg.unitPrice }]);

    case 'glif_cost':
      // Завершённая генерация glif (compose_project + get_job_status несут один jobId).
      return prev.items.some(it => it.kind === 'glif_cost' && it.jobId === msg.jobId)
        ? prev
        : withItems([...prev.items, { kind: 'glif_cost', jobId: msg.jobId, outputType: msg.outputType, mediaCount: msg.mediaCount, credits: msg.credits, model: msg.model }]);

    case 'truncated':
      return withItems([...prev.items, { kind: 'truncated' }]);

    case 'redacted_thinking':
      return withItems([...prev.items, { kind: 'redacted_thinking' }]);

    case 'rate_limit':
      // Телеметрия использования подписки (приходит каждый ход). Храним последнее значение
      // по каждому окну; индикатор/строку рисует ChatPanel из этого состояния (не в ленте).
      return {
        ...prev,
        rateLimits: {
          ...prev.rateLimits,
          [msg.limitType]: {
            limitType: msg.limitType,
            utilization: msg.utilization,
            resetsAt: msg.resetsAt,
            status: msg.status,
            isUsingOverage: msg.isUsingOverage,
            overageStatus: msg.overageStatus,
            overageResetsAt: msg.overageResetsAt,
          },
        },
      };

    case 'context_usage':
      return msg.contextTokens > 0 ? { ...prev, liveContextTokens: msg.contextTokens } : prev;

    case 'compact_boundary':
      // Успешное сжатие — сбрасываем note о «нечего сжимать» и живую цифру контекста
      return {
        ...prev,
        isCompacting: false,
        compactNote: undefined,
        liveContextTokens: undefined,
        items: [...prev.items, { kind: 'compact_boundary', trigger: msg.trigger, preTokens: msg.preTokens, postTokens: msg.postTokens }],
      };

    case 'context_pruned':
      // Прокси локальной модели сдвинул контекст. Вид сдвига переименовываем kind → pruneKind:
      // у элемента ленты kind занят дискриминатором (см. тип ChatItem). Состояние компакции
      // не трогаем: сжатие в облаке ведёт прокси, индикатор «Сжимаю…» на него не заводился.
      //
      // Дедуп по eventId — как у fal_cost по requestId и по той же причине: внеходовая
      // рассылка веерная (BroadcastSessionMessageAsync → session-группа И project-группа), а
      // вкладка открытого чата состоит в обеих, поэтому ОДНО событие приезжает сюда дважды.
      // Дедупим по личности, а не по числам: два разных сдвига вправе совпасть числами, и
      // показать надо оба. Личности нет (карточка из старой истории) — просто дописываем.
      if (msg.eventId !== undefined
        && prev.items.some(it => it.kind === 'context_pruned' && it.eventId === msg.eventId))
        return prev;
      return withItems([...prev.items, {
        kind: 'context_pruned', pruneKind: msg.kind,
        ...(msg.eventId !== undefined ? { eventId: msg.eventId } : {}),
        tokensBefore: msg.tokensBefore, tokensAfter: msg.tokensAfter,
        blocks: msg.blocks, resultBlocks: msg.resultBlocks,
        inputBlocks: msg.inputBlocks, thinkingBlocks: msg.thinkingBlocks,
        ...(msg.prefillSeconds !== undefined ? { prefillSeconds: msg.prefillSeconds } : {}),
        ...(msg.cacheReadTokens !== undefined ? { cacheReadTokens: msg.cacheReadTokens } : {}),
        ...(msg.promptTokens !== undefined ? { promptTokens: msg.promptTokens } : {}),
        // Картинки — только когда их вырезали: у прочих карточек полей нет вовсе
        ...(msg.imageBlocks ? { imageBlocks: msg.imageBlocks, imageTokens: msg.imageTokens ?? 0 } : {}),
      }]);

    case 'image_launch': {
      // Тихая строка ручного запуска в чате картинки. Одна задача — одна строка: повторная
      // доставка того же события (веерная рассылка) ленту не удваивает
      if (prev.items.some(it => it.kind === 'image_launch' && it.jobId === msg.jobId)) return prev;
      return withItems([...prev.items, {
        kind: 'image_launch', by: msg.by, prompt: msg.prompt, provider: msg.provider, model: msg.model,
        count: msg.count, estimate: msg.estimate, jobId: msg.jobId, timestamp: msg.timestamp,
      }]);
    }

    case 'image_file_moved':
      if (prev.items.some(it => it.kind === 'image_file_moved' && it.to === msg.to && it.timestamp === msg.timestamp)) return prev;
      return withItems([...prev.items, { kind: 'image_file_moved', from: msg.from, to: msg.to, timestamp: msg.timestamp }]);

    case 'module_record':
      // Повторная доставка той же записи (веерная рассылка) ленту не удваивает
      if (prev.items.some(it => it.kind === 'module_record' && it.module === msg.module && it.recordType === msg.recordType
        && it.timestamp === msg.timestamp && JSON.stringify(it.data) === JSON.stringify(msg.data))) return prev;
      return withItems([...prev.items, {
        kind: 'module_record', module: msg.module, recordType: msg.recordType, data: msg.data,
        fallback: msg.fallback, timestamp: msg.timestamp,
      }]);

    case 'compact_status':
      // Ход компакции: compacting → началась; compact_result — завершилась.
      // «Not enough messages» — не ошибка, а «сжимать пока нечего»: показываем мягко (note), без красной плашки.
      if (msg.status === 'compacting') {
        return { ...prev, isCompacting: true };
      } else if (msg.compactResult) {
        const soft = msg.compactResult === 'failed' && /not enough/i.test(msg.compactError ?? '');
        return {
          ...prev,
          isCompacting: false,
          compactNote: soft ? 'Пока нечего сжимать — слишком мало сообщений.' : undefined,
          items: (msg.compactResult === 'failed' && !soft)
            ? [...prev.items, { kind: 'error', text: `Не удалось сжать контекст: ${msg.compactError ?? 'неизвестная ошибка'}`, canRetry: false }]
            : prev.items,
        };
      }
      return prev;

    case 'error':
      return {
        ...prev,
        isWaiting: false,
        // Компакция могла оборваться этой же ошибкой: её индикатор гасит только
        // compact_status с результатом, и без сброса «Сжимаю…» висело бы до перезагрузки
        isCompacting: false,
        // details — сырой технический текст за человекочитаемым msg.text; если следом
        // придёт подмена модели, элемент схлопнется в её маркер (appendModelSwitched).
        // action — признак предлагаемого действия под карточкой (window-1m-drop): проброс
        // без сравнения с текстом, чтобы смена формулировки на бэке не сломала UI молча
        // canRetry — серверный признак «этот текст можно отправить снова». Отказ ДО приёма
        // реплики (исход хаба refused) несёт false: своего баллона в ленте нет, и «Повторить»
        // отправил бы предыдущую реплику (ChatPanel.tsx:1375) вместо отклонённой. Без поля —
        // прежнее поведение (true): обычные сбои провайдера на новый контракт не переводим.
        // С false live-карточка совпадает с историей после F5 (normalizeHistory даёт false);
        // без поля — как до правки.
        // Отказ после ожидания (в т.ч. «движок не отвечает») — финальная красная карточка;
        // её собственный индикатор ожидания (если был) снят: красный исход его перебивает
        items: [...dropLocalTurnQueue(prev.items), { kind: 'error', text: msg.text, canRetry: msg.canRetry ?? true, ...(msg.details ? { details: msg.details } : {}), ...(msg.action ? { action: msg.action } : {}) }],
      };

    case 'exited': {
      // Процесс claude завершился. Если ждали ответ и не было result/прерывания/ошибки — это аварийный выход.
      const abnormal = prev.isWaiting && !turnAlreadyEnded(prev.items);
      // Fail-safe: ещё открытые карточки фоновых агентов закрываем «прервано» — после exited
      // финальное bg_agent_done уже не доедет, иначе спиннер висит навсегда. Уже пришедшие
      // терминальные статусы не перетираем: bgDone (успех/ошибка по bg_agent_done) и
      // workflowDone (успех по вотчеру workflow_progress — у workflow это независимый
      // канал завершения, он может прийти раньше структурного bg_agent_done).
      let bgClosed = false;
      const items = prev.items.map(item => {
        if (item.kind !== 'tool_use' || item.bgDone === true || item.workflowDone === true || !isBgLaunchResult(item.result)) return item;
        bgClosed = true;
        return { ...item, bgDone: true, bgAborted: true };
      });
      // «queued» следующего хода сохраняем и здесь: ExitedMessage приходит в окне ожидания
      // смерти прогона, когда следующий ход уже поставлен в очередь — снести её сейчас
      // значит оставить следующий ход без статуса старта
      const base = dropLocalTurnQueue(bgClosed ? items : prev.items, true);
      // Компакция, оборванная смертью процесса, результата уже не пришлёт — иначе «Сжимаю…»
      // и заблокированная кнопка висели бы до перезагрузки страницы
      return { ...prev, isWaiting: false, isCompacting: false, items: abnormal ? [...base, { kind: 'session_ended' }] : base };
    }

    case 'workflow_progress':
      return withItems(prev.items.map(item =>
        item.kind === 'tool_use' && item.id === msg.toolUseId
          ? { ...item, workflowAgents: msg.agents, workflowDone: msg.isDone }
          : item
      ));

    case 'bg_agent_done': {
      // Фоновые агенты завершились: помечаем их карточки — единственный достоверный
      // признак «ответ готов» для tool_use с квитанцией фонового запуска
      const ids = new Set(msg.toolUseIds);
      let changed = false;
      const next = prev.items.map(item => {
        if (item.kind !== 'tool_use' || !ids.has(item.id) || item.bgDone === true) return item;
        changed = true;
        return { ...item, bgDone: true, ...(msg.aborted ? { bgAborted: true } : {}) };
      });
      return changed ? withItems(next) : prev;
    }

    case 'speaker_changed':
      // Групповой чат: сервер переключил активного спикера по @упоминанию —
      // локальный разделитель тем же рендером, что и смена собеседника вручную
      return withItems([...prev.items, { kind: 'companion_switched', label: msg.label, personaId: msg.personaId }]);

    case 'provider_switched': {
      // Смена аккаунта/провайдера: висящие карточки-предложения гасим (миграция состоялась
      // или чат тихо переехал внутри пула); явная миграция добавляет разделитель
      const items = prev.items.map(it =>
        it.kind === 'provider_limit' && !it.resolved ? { ...it, resolved: true } : it);

      // Автофолбэк сменил МОДЕЛЬ (уровень 2 цепочки — другой провайдер с моделью-эквивалентом):
      // отдельная пометка «Ответила …», а не пилюля provider_switched. Ротация подписок того
      // же провайдера (уровень 1) модель не трогает и msg.model не несёт — своей пометки не
      // получает, остаётся на существующей логике ниже (блок G model-providers-rework.md).
      // Сверяем с моделью последнего session_started этого чата — она гарантированно есть
      // к этому моменту (провалившаяся попытка перед подменой уже её прислала)
      if (msg.auto && msg.model) {
        const prevModel = lastKnownModel(prev.items);
        if (prevModel && prevModel !== msg.model) {
          // errorDetails — сырой текст погашенной ошибки попытки: карточки в ленте нет,
          // текст раскрывается «Подробностями» маркера. Если ошибка всё же доехала
          // элементом ленты (старый бэкенд, неклассифицированный сбой) — appendModelSwitched
          // схлопнёт её с маркером
          const next = [...items];
          appendModelSwitched(next, {
            kind: 'model_switched', model: msg.model, previousModel: prevModel,
            reason: msg.reason, rawLabel: msg.label, details: msg.errorDetails,
          });
          return withItems(next);
        }
      }

      return withItems(msg.auto || !msg.label
        ? items
        : [...items, { kind: 'provider_switched', label: msg.label }]);
    }

    case 'provider_limit':
      // Лимит исчерпан, пул не помог — карточка «Продолжить на …».
      // Дедуп: пока висит неиспользованная карточка, вторую не плодим
      return prev.items.some(it => it.kind === 'provider_limit' && !it.resolved)
        ? prev
        : withItems([...prev.items, { kind: 'provider_limit', resetsAt: msg.resetsAt, providers: msg.providers }]);

    case 'git_turn_commit':
      // Документный режим: ход зафиксирован авто-коммитом — плашка со ссылкой на просмотр
      return withItems([...prev.items, { kind: 'git_turn_commit', projectId: msg.projectId, sha: msg.sha, subject: msg.subject }]);

    case 'work_loop':
      // Цикл «до готово»: приходит при каждом изменении состояния (вкл/итерация/верификация/стоп).
      // WaitingReason и WaitingTicks заполнены только при ожидании по маркеру `<waiting>`
      // (не по живой задаче): пробрасываем наверх, чтобы WaitingIndicator показал причину
      // и счётчик тиков рядом с печатной машинкой.
      return {
        ...prev,
        workLoop: {
          active: msg.active,
          iteration: msg.iteration,
          maxIterations: msg.maxIterations,
          phase: msg.phase,
          waitingReason: msg.waitingReason ?? null,
          waitingTicks: msg.waitingTicks ?? 0,
        },
      };

    case 'work_loop_stopped':
      // Явная остановка цикла «до готово» (лимит/ошибка/ручной стоп) — системная строка
      // в ленту, текст готов с сервера. Персистится в историю (см. PERSISTED_KINDS)
      return withItems([...prev.items, { kind: 'work_loop_stopped', reason: msg.reason, text: msg.text }]);

    case 'feature_workflow_confirmed': {
      // Карточка «маршрут фичи выбран автоматически» (B2, разрез 6c51a42a §4): снимок
      // авто-выбора при создании фичи. Ничего не запускает и не просит — только лента.
      // Дедуп по featureId, а не по хвосту ленты: веерная рассылка (session- и project-
      // группа) приносит одно событие дважды, и та же запись могла прийти раньше из
      // истории — карточка на фичу ровно одна. Разные фичи — свои карточки.
      if (prev.items.some(it => it.kind === 'feature_workflow_confirmed' && it.featureId === msg.featureId))
        return prev;
      return withItems([...prev.items, {
        kind: 'feature_workflow_confirmed',
        featureId: msg.featureId, projectId: msg.projectId, featureTitle: msg.featureTitle,
        templateId: msg.templateId, templateName: msg.templateName,
        skipped: msg.skipped, confirmationSource: msg.confirmationSource, timestamp: msg.timestamp,
      }]);
    }

    case 'team_implement':
      // Режим «Командная реализация»: приходит при каждом изменении (вкл/стадия/волна/авто/стоп).
      // При выключении (active=false) поля состояния приходят пустыми — нормализуем в дефолты,
      // чтобы UI, держащийся за live-объект, не развалился на null
      return {
        ...prev,
        teamImplement: {
          active: msg.active,
          stage: msg.stage ?? 'idle',
          waveNumber: msg.waveNumber,
          plannedWaves: msg.plannedWaves ?? 0,
          autoWaves: msg.autoWaves,
          coordinatorPersonaId: msg.coordinatorPersonaId,
          plannerPersonaId: msg.plannerPersonaId,
          executorPersonaIds: msg.executorPersonaIds ?? [],
          coordinatorNoCode: msg.coordinatorNoCode ?? true,
          stopped: msg.stopped ?? false,
          planCardId: msg.planCardId,
          modeLocked: msg.modeLocked ?? false,
          planVersion: msg.planVersion ?? 0,
        },
      };

    case 'team_plan': {
      // Карточка плана переиздаётся при каждой правке (смена исполнителя, решение
      // человека) с тем же planId — обновляем существующую, а не добавляем вторую.
      const idx = prev.items.findIndex(it => it.kind === 'team_plan' && it.planId === msg.planId);
      const card: ChatItem = {
        kind: 'team_plan', planId: msg.planId, plan: msg.plan,
        resolved: msg.resolved, approved: msg.approved,
        ...(msg.supersededBy != null ? { supersededBy: msg.supersededBy } : {}),
      };
      if (idx < 0) return withItems([...prev.items, card]);
      const items = prev.items.slice();
      items[idx] = card;
      return withItems(items);
    }

    case 'stage_result': {
      // Карточка результата этапа (S-DL): upsert по id (stage-result:{taskId}:v{N}) — две
      // доставки одного Done (событие + тик будильника фичи, история + live) дают одну
      // карточку. Гард: карточка той же версии обновляется, только пока она pending —
      // запоздалое событие не откатывает решение, принятое другой поверхностью.
      const idx = prev.items.findIndex(it => it.kind === 'stage_result' && it.id === msg.id);
      if (idx >= 0) {
        const ex = prev.items[idx] as Extract<ChatItem, { kind: 'stage_result' }>;
        if (!canApplyStageState(ex.version, ex.state, msg.version)) return prev;
        if (ex.state === msg.state && (ex.decidedBy ?? null) === msg.decidedBy && (ex.comment ?? null) === msg.comment)
          return prev;
        const items = prev.items.slice();
        items[idx] = { ...ex, state: msg.state, decidedBy: msg.decidedBy, comment: msg.comment };
        return withItems(items);
      }
      // Новая карточка: если в ленте уже есть версия задачи новее — карточка сразу
      // superseded (запоздалое событие vN после vN+1); карточки старее помечаются
      // superseded (бэк старую карточку не переиздаёт — пометка клиентская).
      let newer = 0;
      for (const it of prev.items)
        if (it.kind === 'stage_result' && it.taskId === msg.taskId && it.version > msg.version && it.version > newer)
          newer = it.version;
      const card: ChatItem = {
        kind: 'stage_result', id: msg.id, taskId: msg.taskId, stageId: msg.stageId, role: msg.role,
        version: msg.version, state: newer > 0 ? STAGE_SUPERSEDED : msg.state,
        summary: msg.summary, mockupPaths: msg.mockupPaths,
        decidedBy: msg.decidedBy, comment: msg.comment,
        ...(newer > 0 ? { supersededBy: newer } : {}),
      };
      const items = prev.items.map(it =>
        it.kind === 'stage_result' && it.taskId === msg.taskId && it.version < msg.version && it.state !== STAGE_SUPERSEDED
          ? { ...it, state: STAGE_SUPERSEDED, supersededBy: msg.version }
          : it);
      return withItems([...items, card]);
    }

    case 'team_escalation': {
      // Карточка остановки переиздаётся при ответе человека (resolved + выбранное
      // действие) с тем же escalationId — обновляем существующую, а не добавляем вторую.
      // Событие плоское, история хранит вложенный escalation — приводим к форме истории
      const idx = prev.items.findIndex(it => it.kind === 'team_escalation' && it.escalationId === msg.escalationId);
      const prevCard = idx >= 0 ? (prev.items[idx] as Extract<ChatItem, { kind: 'team_escalation' }>) : null;
      const card: ChatItem = {
        kind: 'team_escalation',
        escalationId: msg.escalationId,
        escalation: {
          id: msg.escalationId,
          kind: msg.kind,
          title: msg.title,
          details: msg.details,
          actions: msg.actions ?? [],
          taskId: msg.taskId,
          // Название задачи (волна 1 team-blocker-honest, дефект 1430b732): если живое
          // событие пришло без него (старый бэкенд), держим ранее известное — переиздание
          // не должно «обнулять» подпись диалога снятия
          taskTitle: msg.taskTitle ?? prevCard?.escalation.taskTitle,
          wave: msg.wave,
          // Время живёт только в истории — при переиздании сохраняем уже известное
          createdAt: prevCard?.escalation.createdAt,
          resolved: msg.resolved,
          chosenActionId: msg.chosenActionId,
          // Автор (Э8) фиксируется в момент публикации — если переиздание вдруг придёт без
          // него, не даём авторству карточки «мигать» на пустое
          personaId: msg.personaId ?? prevCard?.escalation.personaId,
          // Примечание от штаба (chosenActionId="resolvedByStaff"): одно переиздание
          // может его принести, следующее — нет; как с автором, держим последнее
          // известное, чтобы при пересборке при рестарте не терять уже показанное
          resolutionNote: msg.resolutionNote ?? prevCard?.escalation.resolutionNote,
        },
      };
      if (idx < 0) return withItems([...prev.items, card]);
      const items = prev.items.slice();
      items[idx] = card;
      return withItems(items);
    }

    case 'team_planning':
      // Жизненный цикл вызова планировщика (транзитное событие, в историю не пишется).
      // teamPlanning — источник правды для плашки «идёт», НЕ дожидающийся стадии режима
      // (та переключается отдельным событием team_implement и может отстать на запись
      // файла плана на диск). success=false — отказ: карточка team_escalation с тем же
      // текстом причины уже в пути, вторую строку с ним же не добавляем — просто гасим плашку
      if (msg.start) return { ...prev, teamPlanning: { startedAt: Date.now(), personaId: msg.personaId ?? null } };
      if (!msg.success) return { ...prev, teamPlanning: null };
      return {
        ...prev,
        teamPlanning: null,
        items: [...prev.items, {
          kind: 'team_planning_done',
          subtaskCount: msg.subtaskCount,
          waveCount: msg.waveCount,
          elapsedMs: msg.elapsedMs,
        }],
      };

    case 'team_wave_pulse':
      // Пульс волны — эфемерное состояние бейджа/поповера. В ленту и историю НЕ
      // пишем: это оперативный «дышит ли штаб», а не содержательный элемент чата.
      // Просто заменяем последний пульс на свежий — задачи подтягиваются отдельным
      // REST-запросом при открытии поповера. stage приходит с бэка: пульс шлётся
      // и в финальной проверке (Э2 — финальная проверка тоже работа команды)
      return {
        ...prev,
        teamWavePulse: {
          stage: msg.stage,
          waveNumber: msg.waveNumber,
          plannedWaves: msg.plannedWaves,
          tasksActive: msg.tasksActive,
          tasksTotal: msg.tasksTotal,
          lastActivityAt: msg.lastActivityAt,
          quietSeconds: msg.quietSeconds,
          liveness: msg.liveness,
        },
      };

    case 'hands_notice':
      // Строка о руках от сервера (понижение «Без ограничений» и подобное) — live-only:
      // событие эфемерное, после перезагрузки его нет и в истории
      return withItems([...prev.items, { kind: 'hands_notice', text: msg.text, tone: 'neutral' }]);

    case 'hands_status': {
      // Состояние рук показывает приложение агента устройства; в ленту идёт
      // только остановка на устройстве — она объясняет, почему ход оборвался
      const line = handsStatusFeedLine(msg);
      return line ? withItems([...prev.items, { kind: 'hands_notice', text: line, tone: 'warning' }]) : prev;
    }

    case 'local_turn_queue': {
      // Ход ждёт свободный слот локальной модели (гейт допуска). Строка live-only и единственная
      // на ход: сдвиг позиции обновит стоящую строку (второй под тем же смыслом не плодится),
      // position=0 снимает её (допущен/отказан/остановлен).
      // Человек обязан видеть ожидание, а не «виснет молча».
      if (msg.position <= 0) {
        return prev.items.some(it => it.kind === 'local_turn_queue')
          ? withItems(prev.items.filter(it => it.kind !== 'local_turn_queue'))
          : prev;
      }
      const at = prev.items.findLastIndex(it => it.kind === 'local_turn_queue');
      if (at >= 0) {
        const items = prev.items.slice();
        items[at] = { kind: 'local_turn_queue', position: msg.position, active: msg.active, limit: msg.limit };
        return withItems(items);
      }
      return withItems([...prev.items, { kind: 'local_turn_queue', position: msg.position, active: msg.active, limit: msg.limit }]);
    }

    case 'turn_start_phase': {
      // Статус старта хода: живёт, пока от хода нет событий ответа. Смена фазы обновляет
      // стоящую ЖИВУЮ строку, а не плодит новую. «done» (первое событие ответа) НЕ снимает
      // строку, а превращает её в невидимую заглушку (retired, visibility:hidden): место в
      // ленте зарезервировано, высота на переходе «статус → текст» не меняется — лента не
      // дёргается (дефект 6bf8053c). Настоящее удаление — конец хода (dropLocalTurnQueue)
      // или смена чата.
      //
      // Заглушка — НЕ объект оживления: фаза после done принадлежит СЛЕДУЮЩЕМУ ходу
      // (порядок context → done → queued легитимен: пока A стримит, B уже запаркован,
      // а первое событие A послало done и вернуло «очередь» B — ClaudeSession.cs:7448-7450),
      // поэтому новая фаза получает строку в хвосте. Иначе «В очереди…» хода B вставала
      // бы посреди ответа A (вердикт 54525802, блокер 1).
      //
      // done по ещё не начатому (queued) ходу снимает строку ЦЕЛИКОМ, а не прячет: ход,
      // отменённый до старта, получает прямой done мимо гейта — ни result, ни exited, ни
      // error за ним не придёт (ClaudeSession.cs:3166-3168), и спрятанная заглушка висела
      // бы невидимым пиксельным хвостом до смены чата (вердикт 54525802, блокер 2).
      const at = prev.items.findLastIndex(it => it.kind === 'turn_start_phase');
      if (msg.phase === 'done') {
        const it = at >= 0 ? prev.items[at] : null;
        if (!it || it.kind !== 'turn_start_phase') return prev;
        // Заглушка уже стоит: повторный done не будит подписчиков и ничего не меняет
        if (it.retired === true) return prev;
        const items = prev.items.slice();
        if (it.phase === 'queued') {
          // Ход отменён до старта: строка уходит из ленты вовсе — конца хода у него не будет
          items.splice(at, 1);
          return withItems(items);
        }
        items[at] = { ...it, retired: true };
        return withItems(items);
      }
      if (!KNOWN_START_PHASES.has(msg.phase)) return prev; // неизвестная фаза — лента остаётся как есть
      const phase = msg.phase as StartPhase;
      // Стоящая живая строка обновляется на месте (queued → context и т.п.); чужую
      // заглушку не оживляем — новая фаза получает строку в хвосте (см. комментарий выше)
      if (at >= 0 && prev.items[at].kind === 'turn_start_phase' && prev.items[at].retired !== true) {
        const items = prev.items.slice();
        items[at] = { kind: 'turn_start_phase', phase };
        return withItems(items);
      }
      return withItems([...prev.items, { kind: 'turn_start_phase', phase }]);
    }

    case 'prompt_suggestion':
      // Подсказка следующего сообщения — приходит после result хода; в ленту не попадает
      return { ...prev, promptSuggestion: msg.text };

    case 'prompt_snapshot': {
      // Снимок промпта записан — цепляем его id к сообщению, которым начался ход:
      // под ним живёт кнопка «какой промпт ушёл». Сообщение человека клиент добавляет
      // оптимистично, поэтому событие догоняет уже готовый пузырь.
      // Нет ни одного user_message (ход-продолжение цикла «до готово», делегированный
      // ход без live-пузыря) — вешать не на что, лента остаётся как есть.
      const idx = prev.items.findLastIndex(i => i.kind === 'user_message');
      const target = idx >= 0 ? prev.items[idx] : null;
      if (target?.kind !== 'user_message') return prev;
      const items = prev.items.slice();
      items[idx] = { ...target, promptSnapshotId: msg.snapshotId };
      return withItems(items);
    }

    case 'status_changed':
      // Синхронизируем isWaiting по статусу — работает для всех открытых вкладок/браузеров.
      // Перезагрузка истории при переходе в active — побочный эффект, остаётся в хуке.
      if (msg.status === 'working' || msg.status === 'waiting') {
        return { ...prev, isWaiting: true };
      } else if (msg.status === 'active' || msg.status === 'error' || msg.status === 'finished' || msg.status === 'orphaned') {
        return { ...prev, isWaiting: false };
      }
      return prev;

    default:
      // task_changed, notification, неизвестные/устаревшие типы — на состояние чата не влияют
      return prev;
  }
}
