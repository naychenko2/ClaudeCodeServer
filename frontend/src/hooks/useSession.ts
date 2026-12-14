import { useEffect, useState, useCallback, useRef } from 'react';
import type { ChatItem, Session, ServerMessage, RateLimitInfo, WorkLoopState, TeamImplementState, TeamPlanDecision, TeamWavePulse } from '../types';
import { joinSession, leaveSession, onMessage, onReconnected, sendMessage, respondPermission, interruptSession, compactSession, answerQuestion as sendAnswer, respondPlan as sendPlanDecision, respondTeamPlan as sendTeamPlanDecision, respondTeamEscalation as sendTeamEscalationDecision, setMode as sendSetMode } from '../lib/signalr';
import { setRecallManifest } from '../lib/recallManifest';
import { requestWakeLock, releaseWakeLock } from '../lib/wakeLock';
import { api } from '../lib/api';
import { applyHistoryReply, applyRenormalize, cursorQuery, earlierQuery, type HistoryCursor } from '../lib/historyTail';
import { denialCodeOf, denialTextOf } from '../features/projects/members/participantGate';
import { showToast } from '../lib/toast';
import { getMeSnapshot } from '../lib/defaultPersona';
import { applyServerMessage, serverHistoryNewer, resolveCardsFromHistory, adoptServerHistory, historyTurnFinished, initialChatState, consumeComposerRestore, reconcileLocalSends, countMyWithText, teamImplementSnapshot, turnAlreadyEnded, type ChatState, type PendingChatMessage, type ComposerRestore, type LocalSend } from '../lib/chatReducer';
import { readStoredUserId } from '../lib/offline';

// --- Модульный персистентный стор ---
// Состояние живёт на уровне модуля и переживает переключение между сессиями.
// Компоненты подписываются на обновления своей сессии, но при анмаунте
// не отписываются от SignalR — сессия продолжает получать сообщения в фоне.

// ChatState (items/isWaiting/rateLimits/компакция) — в lib/chatReducer.ts,
// здесь добавляются только поля жизненного цикла подключения
interface SessionState extends ChatState {
  isJoined: boolean;
  projectId?: string;
  isHistoryLoading: boolean;
  // Идёт запрос ранней страницы (W3 A3): видимый признак для ChatPanel (кнопка «Показать
  // предыдущие» в состоянии загрузки, повторный вход блокируется). Живёт ровно время
  // полёта: ставится перед запросом, снимается его концом (успех или ошибка).
  isEarlierLoading?: boolean;
  // Групповой чат (participants > 1): в normalizeHistory включается derive
  // разделителей «Теперь отвечает…» по смене personaId между репликами
  isGroup?: boolean;
  // Верхняя оценка веса ленты чата в сторе, байты: накопленный receivedBytes курсора
  // последней загрузки (lib/historyTail). Это НЕ точный вес items: байты отброшенного
  // при склейке хвоста остаются в счётчике. Живёт ровно вместе с лентой: пишется в
  // loadHistory, уходит с состоянием при выселении (инвариант «вес ⇔ лента»). У «оболочки»
  // (isShell ниже) — 0: ленты нет, считать нечего.
  historyBytes: number;
  // «Оболочка» ленты, оставленной без зрителя посреди идущего хода (F3-S3b, см. evictColdSessions):
  // запись в сторе остаётся (группа SignalR живёт, ход продолжается), но items, курсор,
  // отметка прогрева и вес сняты; СТАТУСНЫЕ поля (isWaiting, isJoined, статус хода) живые.
  // Пока зрителя нет, items по live-событиям не растут — дельты не копятся и не теряются:
  // сервер — источник истины, полная лента придёт при возврате (курсора нет → after=-1).
  isShell?: boolean;
  // Ход этой записи оборвался аварийно ('exited'), а отметить его в ленте нечем (F3-S3d,
  // дефект 3e22fbeb): у «оболочки» items пусты по построению, а сервер свой маркер в
  // историю не пишет ('session_ended' не персистится — см. PERSISTED_KINDS). Факт держится
  // здесь; маркер допишется в хвост восстановленной ленты при возврате (см.
  // withPendingEndMarker) и будет снят ровно один раз.
  pendingEndMarker?: boolean;
}

const _store = new Map<string, SessionState>();
const _listeners = new Map<string, Set<() => void>>();
const _joining = new Map<string, Promise<void>>();
// LRU: sid → порядковый номер последнего действия зрителя (не wall-clock, см. markSeen)
const _lastSeen = new Map<string, number>();
// Монотонный счётчик меток LRU: две действия в одну миллисекунду получают разные метки,
// а порядок выселения задаётся фактическим порядком действий, а не порядком вставки в _store
let _lruSeq = 0;

// Потолок LRU-кэша холодных сессий (см. evictColdSessions). Открытые/активные не считаются.
const MAX_CACHED_SESSIONS = 8;

// Бюджет веса холодных лент, байты: сумма historyBytes холодных сессий в сторе (см.
// evictColdSessions). historyBytes — ВЕРХНЯЯ ОЦЕНКА сырой истории сервера (байты
// отброшенного при склейке хвоста остаются в счётчике), поэтому бюджет считает ту же
// оценку, а не точный вес лент: фактическая память холодных не больше оценённой, а переход
// бюджета возможен только весом «последней покинутой». Число меняется одной строкой.
const COLD_BUDGET_BYTES = 24 * 1024 * 1024;

// Курсоры окна истории (перф-2 B5 + W3 A2): sid → сырое окно ленты + якорь сервера.
// Со вторым открытием чата просим у сервера только то, чего в окне нет (хвост после
// якоря), а не всю историю целиком (до 2,5 МБ); первый кадр — лимит окна
// (INITIAL_FRAME_LIMIT). items стора — нормализованная проекция ровно окна: второго
// полного экземпляра записей в памяти нет. Склейка и перенормировка — lib/historyTail.
// Инвариант «курсор ⇔ лента»: курсор существует ровно пока в сторе есть лента этого чата —
// отдельного штучного потолка у курсоров нет. Выселили сессию (evictColdSessions) — курсор
// уходит вместе с ней; осиротевших курсоров (без ленты) быть не может.
const _cursors = new Map<string, HistoryCursor>();

// Результат применённой загрузки истории: items — нормализованная проекция окна
// (равная normalizeHistory по его сырым записям); authoritative — ленту надо заменить
// БЕЗ сверки «новее?»: начальный кадр/reset (окно заменено страницей сервера — он
// источник истины, а сверкой по длине окно проигрывает длинной живой ленте) и локальная
// перенормировка при смене deriveSpeakers (старая проекция заведомо неверна и длиной
// не ловится). Тёплый хвост — как раньше: подмена только если серверная лента новее.
interface LoadResult { items: ChatItem[]; authoritative: boolean; complete: boolean }

// Покрывает ли выдача ВСЮ историю чата (а не окно последних записей, W3 A2): start=0 и
// до начала не осталось (hasMore=false), либо выдача плоская — курсора нет вовсе (старый
// сервер, офлайн-кэш): она и так вся история. Потребитель — adoptServerHistory: перенос
// карточки маршрута в конец ленты имеет смысл только когда её отсутствие в выдаче
// означает устаревший снимок; в оконной выборке отсутствие старой карточки — норма.
const coversStart = (c: HistoryCursor | undefined): boolean => !c || (c.start === 0 && !c.hasMore);

// История чата: у проектной сессии — через /projects/{id}/sessions, у чата вне проекта — через /chats.
// Возвращает НОРМАЛИЗОВАННУЮ ПРОЕКЦИЮ окна (для корректного ответа — равную полной
// нормализации на индексах окна), поэтому serverHistoryNewer и adoptServerHistory
// работают с ней так же, как с загруженной целиком.
async function loadHistory(sid: string, projectId?: string): Promise<LoadResult> {
  // Гонка двух загрузок подряд (hover-warm → открытие, конец хода): если для этого sid уже
  // летит запрос, ждём его — курсор из его ответа свежее, и наш уйдёт хвостом, а не полным
  // after=-1. Self-цикла нет: свой promise в _historyInFlight ставит loadHistoryOnce ПОСЛЕ
  // этого await, поэтому здесь виден только ЧУЖОЙ (предыдущий) полёт.
  const inFlight = _historyInFlight.get(sid);
  if (inFlight) { try { await inFlight; } catch { /* чужой полёт упал — снимаем свой снимок заново */ } }

  const prev = _cursors.get(sid);
  // Флаг нормализации текущей сессии. Окно нормализовано с другим флагом
  // (HistoryCursor.deriveSpeakers): сырых записей достаточно для перенормировки локально —
  // сервера не спрашиваем (W3 A2). Авторитетно без сверки: старая проекция неверна и
  // длиной не ловится (derive-разделители не в PERSISTED_KINDS)
  const derive = getState(sid).isGroup === true;
  if (prev && prev.deriveSpeakers !== derive) {
    const r = applyRenormalize(prev, derive);
    _cursors.set(sid, r.cursor);
    return { items: r.items, authoritative: true, complete: coversStart(r.cursor) };
  }
  const q = cursorQuery(prev);
  // Вес ответа мерит api по телу ответа (та же мера, что у офлайн-кэша, F3-S1a) —
  // обязательный аргумент applyHistoryReply с F3-S2a
  let replyBytes = 0;
  const onBytes = (n: number) => { replyBytes = n; };
  // Ребёнку проектная ручка /projects/.../history запрещена (403, дефект 30a7ded3):
  // разрешённая — /chats/{id}/history (ChatsController.GetHistory, [ChildAllowed],
  // тот же контракт хвоста after/fp). Ручка выбирается по снимку «я», а не пропом —
  // тот же образец, что lib/chatContext.ts:53. Взрослый путь (с projectId → sessions,
  // без него → chats) не меняется.
  const reply = await (projectId && !getMeSnapshot().isChild
    ? api.sessions.getHistoryTail(projectId, sid, q, onBytes)
    : api.chats.getHistoryTail(sid, q, onBytes));
  // Проверка поколения (H4): пока запрос был в полёте, по этому sid уже применён ответ
  // НОВОЕЙ загрузки (курсор заменён другой загрузкой) — наш снимок поздний: не обязан
  // править ленту и не обязан откатывать курсор к старому якорю. Снятый курсор (сброс
  // до «оболочки») — не «новее»: такой ответ применяется как есть (F3-S3b: лента
  // завершённого хода возвращается вместе со снятием оболочки)
  const now = _cursors.get(sid);
  if (now && now !== prev) {
    const cur = _store.get(sid);
    return { items: cur?.items ?? [], authoritative: false, complete: coversStart(now) };
  }
  const applied = applyHistoryReply(prev, q, reply, replyBytes, derive);
  if (applied.cursor) _cursors.set(sid, applied.cursor);
  else _cursors.delete(sid);
  // Вес ленты в сторе: счётчик полученного из курсора (верхняя оценка — байты отброшенного
  // при склейке хвоста в нём остаются). Живёт вместе с состоянием: при выселении сессии
  // уходит с ним — инвариант «вес ⇔ лента» держится той же точкой, что и «курсор ⇔ лента».
  // Писание без уведомления подписчиков: поле служебное (учёт OOM), лента при этом та же.
  // Дозагрузка, летевшая ДО сброса до «оболочки» (F3-S3b) и вернувшаяся после него:
  // снимок в руках и вызывающий выпишет из него ленту — оболочка снимается, запись живёт
  // полной. Оставить оболочку с курсором и весом нельзя: «курсор ⇔ лента» и «вес оболочки
  // = 0» (п.2) тогда разъехались бы; следующая вычистка возьмёт её по новому кругу.
  let st = getState(sid);
  if (st.isShell) { st = { ...st, isShell: false }; touch(sid, st); }
  if (st.historyBytes !== applied.receivedBytes) touch(sid, { ...st, historyBytes: applied.receivedBytes });
  // Начальный кадр и reset авторитетны (W3 A2): окно заменено страницей сервера — он
  // источник истины, и сверка по длине сравнивала бы окно с живой лентой (окно короче).
  // Тёплый хвост — как раньше: подмена только при serverHistoryNewer
  const authoritative = !Array.isArray(reply) && (reply.reset || q.after < 0);
  return { items: applied.items, authoritative, complete: coversStart(applied.cursor) };
}

// Общий in-flight promise истории на sid: параллельные запросы одного чата
// (joinAndLoadHistory + reloadHistory при монтировании, hover-warm, reconnect)
// сливаются в один fetch. HAR: 28 вызова history за 1,5 мин навигации — дубли.
const _historyInFlight = new Map<string, Promise<LoadResult>>();
// fresh=true — нужен снимок НЕ СТАРШЕ момента вызова (конец хода, вход в группу): запрос,
// уже летящий, мог стартовать раньше и снимок не покрыть, поэтому ждём его и берём
// следующий. Параллельные fresh-вызовы схлопываются во ВТОРОЙ общий запрос.
function loadHistoryOnce(sid: string, projectId?: string, fresh = false): Promise<LoadResult> {
  const existing = _historyInFlight.get(sid);
  if (existing) {
    if (!fresh) return existing;
    const next = () => loadHistoryOnce(sid, projectId);
    return existing.then(next, next);
  }
  const p = loadHistory(sid, projectId).finally(() => {
    if (_historyInFlight.get(sid) === p) _historyInFlight.delete(sid);
  });
  _historyInFlight.set(sid, p);
  return p;
}

// Перезагрузка истории с сервера с применением, если она новее живой ленты
// (сервер — источник истины, сверка — serverHistoryNewer). Заодно лечит залипший
// isWaiting: у завершённого хвоста ход точно кончился, даже если событие result
// прошло мимо клиента, пока он был вне SignalR-группы.
async function reloadHistory(sid: string, projectId?: string, fresh = false) {
  try {
    const { items, authoritative, complete } = await loadHistoryOnce(sid, projectId, fresh);
    setState(sid, prev => {
      // Приход истории — конец и «возврата из оболочки»: здесь гасится isHistoryLoading,
      // поставленный при её снятии (F3-S3d, дефект dd0c5df3), и дописывается маркер
      // аварийного конца хода, снятого вместе с лентой (withPendingEndMarker). Флаг гасим
      // только если он был: фоновые перезагрузки не должны будить подписчиков без изменения
      const settled = (next: SessionState) => withPendingEndMarker(
        prev.isHistoryLoading ? { ...next, isHistoryLoading: false } : next);
      // authoritative — пере-нормализация при смене deriveSpeakers: старая лента
      // нормализована по неверному правилу, сверка по длине её не ловит — правим без сверки
      if (authoritative || serverHistoryNewer(items, prev.items))
        // Карточки разрешения, реплеянные хабом, в истории нет — переносим (adoptServerHistory)
        return settled({ ...prev, items: adoptServerHistory(items, prev.items, complete), isWaiting: historyTurnFinished(items) ? false : prev.isWaiting });
      // Ленту сервер не обгоняет, но в его истории может быть карточка, погашенная
      // ответом с другого устройства: событие interaction_resolved могло пройти мимо
      // (разрыв WS в момент ответа), а сверка длин такой ответ не видит — он элемента
      // не добавляет. Гасим точечно; подменять ленту нельзя, она несёт live-only
      // элементы, которых в истории нет (permission_request не персистится).
      const patched = resolveCardsFromHistory(items, prev.items);
      return settled(patched ? { ...prev, items: patched } : prev);
    });
    // LS-2: применённый снимок — повод сверить 'unconfirmed'-записи (реплика могла
    // дойти до сервера, пока связь была оборвана)
    reconcileOutbox(sid);
    // Фоновая перезагрузка кладёт сессию в стор: если холодных стало больше потолка,
    // выселяем старейшие (иначе куча растёт на каждый фоновый ход)
    evictColdSessions();
  } catch {
    // История недоступна — не блокируем; но спиннер возврата из оболочки обязан погаситься
    // и здесь, иначе висел бы до следующей удачной загрузки (F3-S3d)
    if (getState(sid).isHistoryLoading) setState(sid, prev => ({ ...prev, isHistoryLoading: false }));
  }
}

// Докачка ранней страницы (W3 A3): DOM-окно ChatPanel раскрыто до конца (hidden==0), но
// окно не у начала истории — ранняя страница запрашивается у сервера (before=pageCursor&
// limit&fp=эхо своего якоря — lib/historyTail.earlierQuery). Ответ расширяет окно назад
// (historyTail: склейка earlier + окно) и лента подменяется проекцией расширенного окна.
// single-flight: повторный вызов в полёте возвращает тот же promise (isEarlierLoading —
// видимый признак, кнопка в состоянии загрузки). Параллельная хвостовая докачка не
// блокируется: её ответ заменяет окно, а эта страница отбрасывается проверкой поколения
// ниже (тот же H4, что у loadHistory).
const _earlierInFlight = new Map<string, Promise<void>>();

function loadEarlierOnce(sid: string, projectId?: string): Promise<void> {
  const existing = _earlierInFlight.get(sid);
  if (existing) return existing;
  const p = loadEarlierInner(sid, projectId).finally(() => {
    if (_earlierInFlight.get(sid) === p) _earlierInFlight.delete(sid);
  });
  _earlierInFlight.set(sid, p);
  return p;
}

async function loadEarlierInner(sid: string, projectId?: string): Promise<void> {
  const cur = _cursors.get(sid);
  // Нечего просить: нет окна/курсора (новый чат обслуживает начальный кадр, не ранняя
  // страница), нет якоря (абсолютные индексы нечем сверить) или до начала уже дошли
  const q = earlierQuery(cur);
  if (!q) return;
  const derive = getState(sid).isGroup === true;
  if (cur!.deriveSpeakers !== derive) {
    // Окно нормализовано с другим флагом: сначала локальная перенормировка (A2) —
    // склейка требует того же флага; ранняя страница запросится следующим вызовом
    const r = applyRenormalize(cur!, derive);
    _cursors.set(sid, r.cursor);
    setState(sid, prev => ({ ...prev, items: adoptServerHistory(r.items, prev.items, coversStart(r.cursor)) }));
    return;
  }
  setState(sid, s => s.isEarlierLoading ? s : { ...s, isEarlierLoading: true });
  // Флаг обязан погаситься на любом исходе полёта — включая отброшенный поздний ответ:
  // иначе кнопка осталась бы в состоянии загрузки до следующего запроса
  const clearEarlier = () => {
    if (getState(sid).isEarlierLoading) setState(sid, s => ({ ...s, isEarlierLoading: false }));
  };
  let replyBytes = 0;
  const onBytes = (n: number) => { replyBytes = n; };
  try {
    // Ручка выбирается тем же снимком «я», что у loadHistory (К9a): ребёнку проектная
    // /projects/.../history запрещена, разрешённая — /chats
    const reply = await (projectId && !getMeSnapshot().isChild
      ? api.sessions.getHistoryTail(projectId, sid, q, onBytes)
      : api.chats.getHistoryTail(sid, q, onBytes));
    // Проверка поколения (H4): пока запрос был в полёте, курсор заменён (хвостовая
    // докачка или reset) или снят (выселение/оболочка) — страница просилась к другому
    // окну, её абсолютные индексы его больше не описывают: не применяется
    if (_cursors.get(sid) !== cur) { clearEarlier(); return; }
    const applied = applyHistoryReply(cur, q, reply, replyBytes, derive);
    if (!applied.cursor) { clearEarlier(); return; } // плоский ответ (старый сервер): окно снято, ранняя страница не к чему
    _cursors.set(sid, applied.cursor);
    // Вес ленты: счётчик полученного из курсора (та же запись без уведомления
    // подписчиков, что у loadHistory — поле служебное, лента при этом та же)
    const st = getState(sid);
    if (st.historyBytes !== applied.receivedBytes) touch(sid, { ...st, historyBytes: applied.receivedBytes });
    // Лента подменяется проекцией расширенного окна: авторитетно без сверки «новее?» —
    // префикс подтверждён отпечатком, состав окна целиком серверный (сверка по длине
    // здесь и не нужна: старая проекция — строгий префикс новой; и не безопасна: живая
    // лента может быть длиннее окна). Нерешённые live-only карточки переносятся
    // adoptServerHistory, как при начальном кадре
    setState(sid, s => ({ ...s, items: adoptServerHistory(applied.items, s.items, coversStart(applied.cursor)), isEarlierLoading: false }));
  } catch {
    // Запрос не удался: флаг гасится, окно не тронуто — следующий вызов спросит заново
    clearEarlier();
  }
}

// Авторитетное состояние режима «Командная реализация» с сервера (M10/M12).
// JoinSession реплеит статус, но НЕ снапшот team_implement, а live-объект в сторе
// «прилипает» после первого события навсегда: всё, что случилось за разрыв (смена
// стадии, лок селектора, выключение режима), врало бы до F5. Перечитываем сессию
// и подменяем live-снимок — включая выключенный режим (неактивный снимок, не undefined).
async function refreshTeamImplement(sid: string) {
  try {
    const s = await api.chats.get(sid);
    setState(sid, prev => ({ ...prev, teamImplement: teamImplementSnapshot(s.teamImplement ?? null) }));
  } catch { /* сеть — живём на живых событиях, следующее освежение поправит */ }
}

function getState(sid: string): SessionState {
  if (!_store.has(sid)) _store.set(sid, { ...initialChatState(), isJoined: false, isHistoryLoading: true, historyBytes: 0 });
  return _store.get(sid)!;
}

// Метка LRU: монотонный порядковый номер действия (см. _lruSeq), не wall-clock:
// метки уникальны, порядок выселения при «одновременных» закрытиях детерминирован
function markSeen(sid: string) {
  _lastSeen.set(sid, ++_lruSeq);
}

// Единственная точка мутации _store. LRU-метку двигает только действие в ленте СО ЗРИТЕЛЕМ
// (isWatched): фоновое событие у ленты, которую никто не смотрит (сброс isWaiting при
// реконнекте, status_changed, дельты от project-групп), обновляет состояние, но не метку —
// иначе «последняя покинутая» доставалась бы ленте, получившей событие, а не той,
// которую зритель реально оставил последней. Уход зрителя метку ставит явно (markSeen
// в cleanup): к тому моменту подписчиков уже нет. getState при lazy-init метку НЕ ставит
// намеренно — LRU считаем по действиям зрителя, не по чтениям и не по фоновым мутациям.
function touch(sid: string, next: SessionState) {
  _store.set(sid, next);
  if (isWatched(sid)) markSeen(sid);
  // Poll реконсиляции живёт ровно пока есть занятый открытый чат (см. syncWaitPoll)
  syncWaitPoll();
}

function setState(sid: string, updater: (prev: SessionState) => SessionState) {
  touch(sid, updater(getState(sid)));
  _listeners.get(sid)?.forEach(fn => fn());
}

// LRU-потолок: держим холодные ленты в двух пределах — не более MAX_CACHED_SESSIONS
// штук с лентой и суммой не более COLD_BUDGET_BYTES по весу. Холодная = никто не смотрит
// (нет подписчиков). Открытые/активные (есть зрители) не считаем и не трогаем (их вес в
// бюджет не входит). Лента с идущим ходом (isWaiting/isJoined) без зрителя НЕ исключается
// из рассмотрения (F3-S3b): сервер держит её группу, пока ход идёт, лента по live-событиям
// растёт сколько угодно — такая запись сбрасывается до «оболочки» (isShell): items, курсор,
// отметка прогрева и вес сняты, статусные поля живые, группа не покидается, ход продолжается.
// Мёртвая оболочка (ход кончился) — пустая холодная запись: выметается на общих основаниях.
// Ленты выселенных освобождаются; история восстановится через loadHistory при повторном
// открытии. Зовётся из cleanup при закрытии последнего зрителя сессии.
function evictColdSessions() {
  // Вес берём из стора (s.historyBytes): его пишет loadHistory через touch БЕЗ
  // уведомления подписчиков (R-F3-S2a, п.4) — из рендера хука он не виден.
  const cold: Array<[string, number, number]> = []; // sid, _lastSeen, вес ленты
  let coldBytes = 0;
  let coldTapes = 0; // штучный предел считает записи с лентой: оболочка — не лента
  for (const [sid, s] of _store) {
    const watched = (_listeners.get(sid)?.size ?? 0) > 0;
    if (watched) continue;
    cold.push([sid, _lastSeen.get(sid) ?? 0, s.historyBytes]);
    coldBytes += s.historyBytes; // оболочка весит 0: в сумму она не входит
    if (!s.isShell) coldTapes++;
  }
  if (cold.length === 0) return;
  cold.sort((a, b) => a[1] - b[1]); // старые первыми

  // Обработка: старейшие первыми, пока хоть один предел переходён (штучный —
  // MAX_CACHED_SESSIONS лент, весовой — сумма coldBytes > COLD_BUDGET_BYTES).
  // «Последняя покинутая» (самая свежая по _lastSeen, последняя в сортировке) не
  // трогается ни одним пределом, даже если одна тяжелее бюджета: возврат «назад»
  // в только что закрытый чат остаётся мгновенным.
  // Курсор снимается вместе с лентой (инвариант «курсор ⇔ лента», см. _cursors):
  // осиротевших курсоров после обработки не остаётся.
  // Защита «последней покинутой» — по позиции последней в сортировке (она не меняется
  // при обработке), а не по последней из оставшихся: иначе вычистка веса доедала бы
  // ленту перед ней и берегла бы её вместо самой свежей.
  let keep = coldTapes;
  for (let i = 0; i < cold.length - 1 && (keep > MAX_CACHED_SESSIONS || coldBytes > COLD_BUDGET_BYTES); i++) {
    const [sid, , bytes] = cold[i];
    const s = _store.get(sid)!;
    // Лента с летящим запросом ранней страницы не берется: ответ проверяет курсор по
    // ссылке и после снятия отбрасывается (инвариант «курсор ⇔ лента» разъехался бы на
    // время полёта). Следующая вычистка возьмёт её по новому кругу
    if (_earlierInFlight.has(sid)) continue;
    // Лента с незавершённой отправкой (LS-1) не выселяется и не сбрасывается до «оболочки»:
    // запись «Отправляется…» ещё не получила исход хаба, а выселение потеряло бы мгновенный
    // показ без результата. Следующая вычистка возьмёт её, когда запись снимут: у 'sending'
    // это приход исхода, у 'unconfirmed' (LS-2 — исхода не бывает) — сверка с сервером
    // или клик человека («Повторить»/«Убрать»).
    if (s.outbox.length > 0) continue;
    const live = s.isWaiting || s.isJoined;
    if (live && s.isShell) continue; // живая оболочка брать нечего: вес уже 0, лента уже снята
    if (live) {
      // Сброс до «оболочки» (F3-S3b): запись остаётся в сторе и в группе SignalR — ход
      // продолжает идти и капать в фоне; сняты только лента и всё, что с ней живёт
      // (items, курсор, вес, отметка прогрева). Статусные поля (isWaiting, isJoined,
      // статус хода, название) не трогаем.
      touch(sid, { ...s, items: [], isShell: true, historyBytes: 0 });
      _cursors.delete(sid); // сырое окно курсора живёт вместе с лентой: без ленты оно осиротело
      _warmed.delete(sid); // греть оболочку нечем: при возврате лента придёт полной, after=-1
      coldBytes -= bytes; // вес оболочки 0 — из суммы она выпадает
      keep--;
      continue;
    }
    _store.delete(sid);
    _lastSeen.delete(sid);
    _cursors.delete(sid); // сырое окно курсора живёт вместе с лентой: держать его без ленты незачем
    // Выселенную сессию разрешаем греть заново: её ленты в сторе больше нет
    _warmed.delete(sid);
    coldBytes -= bytes;
    if (!s.isShell) keep--; // мёртвая оболочка в штучный предел не входила — и не снимает его
  }
}

function updateItems(sid: string, fn: (items: ChatItem[]) => ChatItem[]) {
  setState(sid, prev => ({ ...prev, items: fn(prev.items) }));
}

// Карта переноса вложений (S2d-6b-4): бэк при смене видимости чата переносит его файлы и
// возвращает {старый путь: новый путь}. Здесь — замена пути из карты, остальные как есть,
// порядок тот же. Идемпотентна: повторный вызов с той же картой ничего не меняет (новые
// пути в карте не встречаются). Позже пришедший loadHistory заменит items — это нормально:
// бэк уже переписал history.json, повторный перенос на фронте не нужен.
export function remapPaths(paths: string[], moves: Record<string, string>): string[] {
  return paths.map(p => moves[p] ?? p);
}

// Применить карту переноса к ленте ОДНОЙ сессии: attachedPaths у user_message (единственный
// элемент ленты, несущий пути). Нет сессии в сторе — ничего не делать: запись не заводим
// (getState её бы завёл), LRU не трогаем. Чужие сессии не затрагиваем.
export function remapSessionAttachedPaths(sid: string, moves: Record<string, string>) {
  if (!_store.has(sid)) return;
  setState(sid, prev => ({
    ...prev,
    items: prev.items.map(it =>
      it.kind === 'user_message' && it.attachedPaths
        ? { ...it, attachedPaths: remapPaths(it.attachedPaths, moves) }
        : it
    ),
  }));
}

// --- Реконсиляция isWaiting с серверным статусом ---
// Клиентский флаг чисто событийный: любое пропущенное событие (разрыв сети, вкладка вне
// группы, гонка) оставляет его врущим до следующего события. Лечение — повторный
// joinSession: хаб идемпотентен и на КАЖДЫЙ вызов шлёт вызвавшему авторитетный
// status_changed, который редьюсер применяет к isWaiting. Бэкенд менять не нужно.

// Потолок ожидания входа в группу перед снятием истории (см. joinAndLoadHistory).
// На живом соединении join укладывается в десятки миллисекунд, поэтому окно короткое:
// когда хаб висит в Reconnecting, история должна читаться практически сразу, а дыру
// в этом случае закрывает повторный снимок после входа.
const JOIN_WAIT_MS = 400;

const RECONCILE_POLL_MS = 25_000;   // как часто переспрашиваем статус занятого открытого чата
const RECONCILE_WINDOW_MS = 10_000; // сколько ждём replay, чтобы засчитать его как ответ на запрос

// Сессии, ждущие replay-статуса: sid → ts запроса
const _reconciling = new Map<string, number>();

// Счётчик расхождений клиентского флага с серверным статусом — чтобы понять, какой класс
// рассинхрона доминирует. Из консоли доступен как window.__ccWaitDiag.
export const waitDiag = {
  mismatches: 0,
  last: null as { sid: string; client: boolean; server: string; at: string } | null,
};
if (typeof window !== 'undefined')
  (window as unknown as Record<string, unknown>).__ccWaitDiag = waitDiag;

const isWatched = (sid: string) => (_listeners.get(sid)?.size ?? 0) > 0;

// Статусы, означающие «ход не идёт» (редьюсер снимает по ним isWaiting)
const isIdleStatus = (status: string) =>
  status === 'active' || status === 'error' || status === 'finished' || status === 'orphaned';

// Единственная точка входа в SignalR-группу: любой успешный join отмечает членство.
// Раньше isJoined выставлял только joinAndLoadHistory, поэтому чат с упавшим первым
// join навсегда оставался «не в группе» — onReconnected его пропускал, live-события
// не доходили, и лента оживала лишь после переключения чатов.
function joinTracked(sid: string): Promise<void> {
  return joinSession(sid).then(() => {
    if (!getState(sid).isJoined) setState(sid, prev => ({ ...prev, isJoined: true }));
  });
}

// Запрос авторитетного статуса. Ошибку глотаем: офлайн вылечит reconnect-обработчик.
function reconcile(sid: string) {
  _reconciling.set(sid, Date.now());
  joinTracked(sid).catch(() => { _reconciling.delete(sid); });
}

// Окно отправки: sid здесь с начала send() до ответа хаба. Реплей статуса на JoinSession
// внутри этого окна описывает состояние ДО нашего хода, и понижающий статус (ход ещё не
// стартовал) не должен гасить оптимистичный isWaiting и дёргать reloadHistory.
// Счётчик, а не множество (LS-2-доработка): параллельные отправки одного чата раньше
// схлопывались в один ключ, и catch первой не видел, что вторая ещё летит.
const _sending = new Map<string, number>();

// Счётчик id записей мгновенного показа (LS-1): localId уникален в пределах вкладки —
// две отправки одного текста в полёте — РАЗНЫЕ записи, и исход снимает свою (переход
// по localId, не по тексту).
let _localSendSeq = 0;

// Снимает запись «Отправляется…» по localId (LS-1). Записи нет (ответ после вытеснения
// из стора) — состояние не меняется: updater возвращает prev той же ссылкой. Подписчиков
// это не будит по смыслу, но setState уведомление шлёт в любом случае — лишний перенос
// рендера на том же состоянии для него безобидны.
function dropLocalSend(sid: string, localId: string) {
  setState(sid, prev => prev.outbox.some(o => o.localId === localId)
    ? { ...prev, outbox: prev.outbox.filter(o => o.localId !== localId) }
    : prev);
}

// LS-2: сверка записей 'unconfirmed' после применённого события или снимка. Решение —
// чистая reconcileLocalSends (lib/chatReducer): нет 'unconfirmed'-записей или лента с
// очередью не выросла — состояние то же, подписчиков не будим. «Моя» — по
// readStoredUserId(): тот же признак, что у canCancelPending (ChatPanel).
function reconcileOutbox(sid: string) {
  const st = _store.get(sid); // без getState: чужую холодную запись не заводим
  if (!st || !st.outbox.some(o => o.state === 'unconfirmed')) return;
  const myId = readStoredUserId();
  const next = reconcileLocalSends(st, myId);
  if (next !== st) setState(sid, () => next);
}

// Ход прерван сервером ради очереди (кнопка «Прервать и отправить» либо исход
// 'queued-preempted'). Факт держим здесь, а НЕ только отметкой в ленте: лента переживает
// замену историей с сервера (сервер пишет маркер 'interrupted' в историю, но реконнект может
// привезти её раньше, чем он туда лёг), и после
// реконнекта посреди преемпта `exited` убитого хода снова читался бы как авария. Флаг живёт
// до ближайшего конца хода — дальше он неактуален и следующую настоящую аварию не заглушит.
const _preempted = new Set<string>();

// Замок от двойного клика «Прервать и отправить»: sid здесь от начала preemptForPending
// до ответа сервера. Модульный, а не на экземпляр компонента: хук делят несколько
// зрителей одного чата, и повторный вызов в полёте первого запроса — лишний.
const _preempting = new Set<string>();

let _pollTimer: ReturnType<typeof setInterval> | null = null;

// Тик poll: переспрашиваем статус у занятых открытых сессий
function pollWaiting() {
  for (const [sid, s] of _store) if (s.isWaiting && isWatched(sid)) reconcile(sid);
  syncWaitPoll();
}

// Ленивый poll: таймер нужен, пока есть хоть одна занятая (isWaiting) открытая (есть
// подписчики) сессия, и гаснет сразу, как такая пропала — снят флаг или ушли зрители.
// Таймер один на модуль, поэтому повторные рендеры его не плодят.
function syncWaitPoll() {
  let busy = false;
  for (const [sid, s] of _store) {
    if (s.isWaiting && isWatched(sid)) { busy = true; break; }
  }
  if (busy && _pollTimer === null) _pollTimer = setInterval(pollWaiting, RECONCILE_POLL_MS);
  else if (!busy && _pollTimer !== null) { clearInterval(_pollTimer); _pollTimer = null; }
  // Тот же признак держит экран: планшет с открытым чатом засыпал посреди ответа, и
  // человек возвращался к погасшему экрану вместо ленты. Условие ровно то же, что у
  // poll — ход идёт И чат кто-то смотрит, поэтому фоновые чаты экран не жгут. Владелец
  // отдельный: петля разговора держит блокировку своим (см. lib/wakeLock)
  if (busy) requestWakeLock('turn'); else releaseWakeLock('turn');
}

// Диагностика расхождения: сверяем клиентский флаг с replay-статусом, пришедшим в ответ
// на нашу реконсиляцию (обычная смена статуса по ходу рассинхроном не считается).
function noteReconcileResult(sid: string, clientWaiting: boolean, status: string) {
  const requestedAt = _reconciling.get(sid);
  if (requestedAt === undefined) return;
  _reconciling.delete(sid);
  if (Date.now() - requestedAt > RECONCILE_WINDOW_MS) return; // ответ уже не наш
  const serverWaiting = status === 'working' || status === 'waiting';
  const known = serverWaiting || isIdleStatus(status);
  if (!known || clientWaiting === serverWaiting) return;
  waitDiag.mismatches++;
  waitDiag.last = { sid, client: clientWaiting, server: status, at: new Date().toISOString() };
  console.warn(`[wait-sync] расхождение индикатора: ${sid} — клиент isWaiting=${clientWaiting}, сервер «${status}»`);
}

// Единственный глобальный обработчик — регистрируется один раз при загрузке модуля
let _handlerReady = false;
function ensureHandler() {
  if (_handlerReady) return;
  _handlerReady = true;

  // После переподключения: сбрасываем зависшие isWaiting, перезаходим в группы,
  // подтягиваем историю чтобы показать сообщения пропущенные во время разрыва
  onReconnected(async () => {
    // Немедленно снимаем ожидание: после разрыва клиентский флаг не заслуживает доверия
    // (сервер мог завершить ход в наше отсутствие). Авторитетный статус принесёт replay
    // повторного join ниже. Снимаем у ВСЕХ записей, включая без зрителя: запись обязана
    // знать, что её ход кончился (статусные поля живут и у холодной записи).
    for (const [sid, s] of _store) {
      if (s.isWaiting) setState(sid, prev => ({ ...prev, isWaiting: false }));
    }
    // Project-группы здесь не переподключаем: их ведёт счётчиком signalr.ts и сам
    // перезаходит в держимые после реконнекта. Здесь остаются только session-группы
    // (joinTracked ниже) — их держит этот стор.

    // Перезаходим и подтягиваем историю ТОЛЬКО у сессий, на которые сейчас смотрят
    // (видимая вкладка). Фоновому чату без зрителя история на реконнекте не нужна:
    // полная лента придёт его обычным открытием (after=-1), а мегабайты на каждый
    // реконнект — ровно то, чего аудит не разрешает («скрытые чаты не загружают историю»).
    // Ключи снимаем снимком: за время await стор может измениться (выселение, закрытие).
    for (const sid of [..._store.keys()]) {
      if (!isWatched(sid)) continue;
      const s = _store.get(sid);
      if (!s) continue;
      try {
        // Перезаходим и в сессии, которые считают себя вне группы: ровно так выглядит
        // чат с упавшим первым join — по isJoined он пропускался навсегда
        await joinTracked(sid);
        try {
          // Снимок FRESH: resync начался после разрыва, но запрос, летящий с до-разрывных
          // времён, мог быть снят раньше дыры — её закрывает только новый снимок.
          // Склейка loadHistoryOnce сохранена: летящий ждём, параллельного fetch не плодим.
          const { items, authoritative, complete } = await loadHistoryOnce(sid, s.projectId, true);
          if (items.length > 0) {
            setState(sid, prev => ({
              ...prev,
              // Разрыв — ровно тот случай, когда ответ с другого устройства прошёл мимо:
              // историей не обгоняет (ответ элемента не добавляет), поэтому гасим точечно
              items: (authoritative || serverHistoryNewer(items, prev.items))
                // Карточки разрешения, реплеянные при повторном join, в истории нет — переносим
                ? adoptServerHistory(items, prev.items, complete)
                : (resolveCardsFromHistory(items, prev.items) ?? prev.items),
            }));
          }
        } catch { /* история недоступна — не блокируем */ }
        // LS-2: реконнект снял снимок — сверяем 'unconfirmed'-записи (реплика могла
        // дойти до сервера во время разрыва; автоповтора при этом НЕТ — только сверка)
        reconcileOutbox(sid);
        // Состояние режима «Командная реализация» не реплеится — освежаем REST'ом
        await refreshTeamImplement(sid);
      } catch { /* пропускаем — не блокируем остальные */ }
    }
  });

  onMessage((msg: ServerMessage) => {
    const sid = msg.sessionId;
    if (!sid) return;

    // Понижающий реплей статуса в окне send относится к состоянию ДО отправки —
    // гасим его целиком, иначе он снимет ожидание и запустит лишнюю перезагрузку
    // истории наперегонки со стримом только что стартовавшего хода.
    if (msg.type === 'status_changed' && _sending.has(sid) && isIdleStatus(msg.status)) {
      _reconciling.delete(sid);
      return;
    }

    // Ход убит сервером ради нашего же сообщения (preempt при Waiting/цикле), но exited
    // убитого прогона обогнал ответ хаба с исходом 'queued-preempted' — они идут разными
    // каналами, порядок не гарантирован. Без отметки редьюсер счёл бы этот exited аварией и
    // нарисовал «AI завершился неожиданно». Ставим её здесь, пока окно отправки открыто.
    // Размен осознанный: настоящая смерть процесса, попавшая ровно в это окно (сотни мс),
    // покажется как «Прервано» — обмануть мягко лучше, чем пугать регулярной ложной аварией.
    if (msg.type === 'exited' && (_sending.has(sid) || _preempted.has(sid))) {
      const s = getState(sid);
      // Оболочку не размечаем: её items пустые по построению, а сервер пишет маркер
      // 'interrupted' в историю — при возврате он придёт с лентой
      if (s.isWaiting && !s.isShell && !turnAlreadyEnded(s.items))
        touch(sid, { ...s, items: [...s.items, { kind: 'interrupted', ts: Date.now() }] });
    }
    // Ход, который прерывали, закончился — флаг отработал. Гасим и на result: если перебой
    // не состоялся (409, гонка), ход дошёл до конца сам, и держать флаг дальше нельзя —
    // он заглушил бы аварию следующего хода.
    if (msg.type === 'exited' || msg.type === 'result') _preempted.delete(sid);

    // Чистая часть — в редьюсере (lib/chatReducer.ts). Если состояние не изменилось
    // (вернулась та же ссылка) — подписчиков не будим.
    const prev = getState(sid);
    const applied = applyServerMessage(prev, msg);
    // LS-2: сверка 'unconfirmed'-записей после каждого применённого события — правило
    // живого user_message (наш senderUserId с тем же текстом гасит запись, чужой — нет)
    // и правила очереди (pending_messages с kind 'user'). Дешёвый выход: без
    // 'unconfirmed'-записей applyServerMessage-результат возвращается как есть
    const next = applied.outbox.some(o => o.state === 'unconfirmed')
      ? reconcileLocalSends(applied, readStoredUserId())
      : applied;
    if (next !== prev) {
      // «Оболочка» (F3-S3b): по live-событиям items не растут — лента снята специально,
      // дельты не копятся и не теряются: полная придёт с сервера при возврате (after=-1).
      // Статусные поля (isWaiting, статус хода, rateLimits, очередь) применяются обычно:
      // запись обязана знать, что её ход кончился, — иначе живая оболочка никогда бы
      // не стала мёртвой и не выметалась
      // Аварийный конец хода у «оболочки» (F3-S3d, дефект 3e22fbeb): тот же признак, что
      // у редьюсера (ждали ответ), плюс второй его проверки здесь нет намеренно — лента
      // оболочки пуста по построению, «уже отмеченный конец» в ней быть не может.
      // Ставить маркер некуда, а сервер его в историю не пишет: факт держим полем,
      // маркер допишется при возврате (withPendingEndMarker)
      const shellAbnormalEnd = prev.isShell && msg.type === 'exited' && prev.isWaiting;
      touch(sid, prev.isShell
        ? { ...next, items: prev.items, ...(shellAbnormalEnd ? { pendingEndMarker: true } : {}) }
        : next);
      _listeners.get(sid)?.forEach(fn => fn());
    }

    // Манифест recall (F3): что персона подтянула в ход — в отдельный стор для вкладки контекста
    if (msg.type === 'recall_manifest') setRecallManifest(sid, msg.items);

    // Побочный эффект вне редьюсера: при переходе в active перезагружаем историю —
    // клиент мог пропустить text_delta/tool_use пока был оффлайн или не в группе.
    // Только для сессий СО ЗРИТЕЛЯМИ: фоновый чат без открытой вкладки не должен
    // грузить мегабайты истории в кучу (OOM) — пропущенные дельты ему не нужны
    if (msg.type === 'status_changed') {
      // Флаг сверяем ДО применения редьюсера — prev держит клиентское состояние
      noteReconcileResult(sid, prev.isWaiting, msg.status);
      // Ход только что кончился (prev.isWaiting=true) — нужен fresh-снимок: запрос,
      // летящий с момента открытия, стартовал ДО конца хода и его снимок устарел.
      // Replay active у простаивающего чата (prev.isWaiting=false) схлопывается с
      // загрузкой открытия — нового fetch не плодим.
      if (msg.status === 'active' && isWatched(sid)) reloadHistory(sid, getState(sid).projectId, prev.isWaiting);
    }
  });

  // Возврат внимания на вкладку: пока она была скрыта, события могли пройти мимо
  // (разрыв WS, троттлинг таймеров) — переспрашиваем статус у открытых чатов
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState !== 'visible') return;
      for (const sid of _listeners.keys()) if (isWatched(sid)) reconcile(sid);
    });
  }
}


// Маркер аварийного конца хода для ленты, восстановленной из «оболочки» (F3-S3d, дефект
// 3e22fbeb): при 'exited' лента была пуста и ставить маркер было некуда — факт держался
// статусным полем (SessionState.pendingEndMarker). Здесь он дописывается в хвост и флаг
// гасится в этой же точке — второго раза не будет. Не добавляем, если:
// — сервер записал конец сам: turnAlreadyEnded — общий предикат конца хода
//   (result / error / interrupted / session_ended), дубля поверх него не ставим;
// — ход продолжается (isWaiting): после обрыва начался новый, вешать старый маркер
//   поверх него нельзя;
// — лента пуста: отмечать нечего.
function withPendingEndMarker(next: SessionState): SessionState {
  if (!next.pendingEndMarker) return next;
  const cleared: SessionState = { ...next, pendingEndMarker: false };
  if (!cleared.items.length || cleared.isWaiting || turnAlreadyEnded(cleared.items)) return cleared;
  return { ...cleared, items: [...cleared.items, { kind: 'session_ended' }] };
}

// Присоединяемся к сессии один раз и остаёмся — даже при переключении между сессиями
function ensureJoined(sid: string, projectId?: string) {
  if (getState(sid).isJoined || _joining.has(sid)) return;
  const p = joinAndLoadHistory(sid, projectId)
    .finally(() => _joining.delete(sid));
  _joining.set(sid, p);
}

async function joinAndLoadHistory(sid: string, projectId?: string) {
  setState(sid, prev => ({ ...prev, projectId }));

  // Вход в группу СНАЧАЛА, но с коротким потолком ожидания: снятая после входа история
  // уже покрывает всё до него, поэтому повторный снимок (у активных чатов это мегабайты
  // JSON на каждое открытие) не нужен вовсе. На живом соединении join занимает десятки
  // миллисекунд и первый показ ленты не задерживает.
  let joinDone = false;
  const joined = joinTracked(sid).then(() => { joinDone = true; });
  // История — приоритет и грузится НЕЗАВИСИМО от SignalR. Офлайн соединение
  // может «зависнуть» в Reconnecting, поэтому join не должен блокировать историю.
  await Promise.race([
    joined.catch(() => { /* не вошли — читаем историю и лечимся снимком после join */ }),
    new Promise(r => setTimeout(r, JOIN_WAIT_MS)),
  ]);
  // Снимок на момент старта запроса истории: позже join мог доехать сам, но история
  // к тому времени уже снята — и дыру закрывать всё равно придётся снимком.
  const joinedBeforeHistory = joinDone;

  try {
    // Начальный снимок — FRESH (CP-P0): запрос, начатый ДО открытия (hover-warm), мог быть
    // снят до входа в группу — его снимок не покрывает дыру между ним и живой подпиской.
    // fresh ждёт летящий и берёт следующий; если летящего нет — это обычный одиночный запрос.
    const { items, authoritative, complete } = await loadHistoryOnce(sid, projectId, true);
    setState(sid, prev => {
      // Сервер — источник истины: используем его данные, если история новее
      // (сверка без live-only элементов — см. serverHistoryNewer). Иначе оставляем
      // живые сообщения от стриминга (race condition при активном ходе).
      // authoritative (смена deriveSpeakers) — правим без сверки: старая нормализация
      // заведомо неверна и длиной не ловится.
      // Приход истории — конец и «возврата из оболочки»: здесь гасится поставленный при
      // её снятии isHistoryLoading (F3-S3d, дефект dd0c5df3) и дописывается снятый вместе
      // с лентой маркер аварийного конца хода (withPendingEndMarker)
      const settled = (next: SessionState) => withPendingEndMarker({ ...next, isHistoryLoading: false });
      if (!authoritative && !serverHistoryNewer(items, prev.items)) return settled(prev);
      return settled({
        // Реплей permission_request из JoinSession пришёл ДО истории — без переноса
        // подмена унесла бы карточку (дефект «карточка разрешения пропадает после F5»)
        ...prev, items: adoptServerHistory(items, prev.items, complete),
        isWaiting: historyTurnFinished(items) ? false : prev.isWaiting,
      });
    });
  } catch {
    // История недоступна — не блокируем работу
    setState(sid, prev => ({ ...prev, isHistoryLoading: false }));
  }
  // LS-2: возврат в чат со снимком — повод сверить 'unconfirmed'-записи (холодный чат
  // мог накопить их за время простоя; реплики в снимке нет — запись остаётся)
  reconcileOutbox(sid);

  // Офлайн промис join не зарезолвится — это нормально, при reconnect перезайдём.
  joined
    .then(() => {
      // Снимок ПОСЛЕ входа в группу закрывает дыру «история снята — событий ещё не шлют».
      // Нужен только когда в группу мы вошли уже ПОСЛЕ снятия истории (join не уложился
      // в JOIN_WAIT_MS): иначе история и так снята из-под живой подписки.
      if (!joinedBeforeHistory) return reloadHistory(sid, projectId, true);
    })
    .then(() => refreshTeamImplement(sid))
    .catch(() => { /* офлайн — остаёмся без группы, читаем из кэша */ });
}

// --- Прогрев чата (наведение курсора на карточку в списке) ---
// История подтягивается ДО клика: пока рука доводит курсор, лента уже в сторе, и
// открытие обходится без промежуточного спиннера. Греем ТОЛЬКО историю — вход в
// SignalR-группу при наведении не делаем: подписка на каждый чат под курсором стоит
// дороже, чем экономит. Прогрев необязателен: не вышло — чат откроется штатно.
const _warmed = new Set<string>();
const _warming = new Set<string>();

export function warmSession(sid: string, projectId?: string, isGroup?: boolean) {
  if (_warming.has(sid) || _warmed.has(sid)) return;
  // Стор уже знает эту сессию (открывали, идёт ход, история пришла) — греть нечего
  const st = _store.get(sid);
  if (st && !st.isHistoryLoading) return;
  _warming.add(sid);
  // Признак группового чата ставим ДО нормализации: иначе прогретая лента осталась бы
  // без разделителей «Теперь отвечает…». Смена флага относительно курсора (H4) сама по
  // себе просит полную историю и правит ленту без сверки — но только с момента следующей
  // загрузки, поэтому флаг обязан стоять до снятия, а не приходить с ним в гонке.
  if (isGroup !== undefined && getState(sid).isGroup !== isGroup)
    setState(sid, prev => ({ ...prev, isGroup }));
  loadHistoryOnce(sid, projectId)
    .then(({ items, complete }) => {
      // Прогрев греет холодный чат: подмена без сверки «новее?» (W3 A2). У открытого
      // чата здесь бываёт только локальная перенормировка при смене deriveSpeakers
      // (loadHistory не спрашивает сервер) — она тоже правится без сверки
      setState(sid, prev => ({ ...prev, items: adoptServerHistory(items, prev.items, complete), isHistoryLoading: false }));
      _warmed.add(sid);
      // Прогрев кладёт сессию в стор: если холодных стало больше потолка, выселяем
      // старейшие (иначе наведение по списку копит кучу без ограничения)
      evictColdSessions();
    })
    .catch(() => { /* прогрев необязателен — откроется штатно, со спиннером */ })
    .finally(() => _warming.delete(sid));
}

// Прогрев чата под курсором — для списков чатов. Пауза отсекает проброс мыши через
// список: без неё один проход по колонке дёрнул бы историю у всех карточек по пути.
const HOVER_WARM_MS = 120;

export function useHoverWarm(enabled = true) {
  const timer = useRef(0);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  return useCallback((chat: Session | null) => {
    window.clearTimeout(timer.current);
    if (!chat || !enabled) return;
    timer.current = window.setTimeout(
      () => warmSession(chat.id, chat.projectId, (chat.participants?.length ?? 0) > 1),
      HOVER_WARM_MS,
    );
  }, [enabled]);
}

// Локальный разделитель «Теперь отвечает: …» при смене собеседника по ходу разговора
// (M2-W3д, пункт 3): модульная версия — хук noteCompanionSwitch обёртывает её, а хосты
// мобильных тел (WorkspacePage/ChatsPage) зовут напрямую через ctx.onCompanionSwitch
// сессионных панелей: выбор собеседника из панели ставит разделитель и «замораживает»
// автора прежних live-реплик, как ChatPanel.handleCompanionChange.
// Пустая лента — no-op: тот же страж, что у ChatPanel (items.length > 0) — смена
// собеседника в пустом чате невидима, разделителя в ней быть не должно.
export function noteCompanionSwitchIn(sessionId: string, label: string, prevPersonaId?: string | null): void {
  const st = _store.get(sessionId);
  if (!st || st.items.length === 0) return;
  setState(sessionId, prev => ({
    ...prev,
    items: [
      ...prev.items.map(it =>
        prevPersonaId && it.kind === 'text' && !it.personaId ? { ...it, personaId: prevPersonaId } : it),
      { kind: 'companion_switched', label },
    ],
  }));
}

// --- React-хук ---

export function useSession(sessionId: string | null, projectId?: string, isGroup?: boolean) {
  ensureHandler();
  const [, setTick] = useState(0);

  useEffect(() => {
    if (!sessionId) return;

    const listeners = _listeners.get(sessionId) ?? new Set<() => void>();
    _listeners.set(sessionId, listeners);
    const notify = () => setTick(n => n + 1);
    listeners.add(notify);
    // Открытие/подписка — действие зрителя: лента становится свежайшей в LRU.
    // Дальнейшие мутации этой ленты двигают метку через touch (зритель здесь есть)
    markSeen(sessionId);

    // Возврат зрителя снимает «оболочку» (F3-S3b): с этого момента items снова живут
    // (join-replay карточек разрешения, стрим идущего хода), а полную ленту принесёт
    // ensureJoined → joinAndLoadHistory: курсора нет → after=-1, сервер — источник истины.
    // Снимать оболочку без признака загрузки — значит показать пустую ленту без спиннера
    // на всё время ответа (дефект dd0c5df3): флаг ставится здесь и гасится приходом
    // истории (joinAndLoadHistory / reloadHistory), как при обычном первом открытии чата
    if (getState(sessionId).isShell)
      setState(sessionId, prev => ({ ...prev, isShell: false, isHistoryLoading: true }));

    // Признак группового чата — до загрузки истории (влияет на normalizeHistory).
    // Только от потребителя, который его знает: useSessionArtifacts зовёт хук без
    // isGroup и не должен перетирать флаг, выставленный ChatPanel.
    if (isGroup !== undefined && getState(sessionId).isGroup !== isGroup)
      setState(sessionId, prev => ({ ...prev, isGroup }));

    ensureJoined(sessionId, projectId);

    // При переключении на уже-присоединённую сессию подтягиваем историю с сервера.
    // Нужно чтобы после завершённых ходов (пока был открыт другой чат) данные были актуальны,
    // и в занятом чате тоже — сервер мог дописать историю (например карточку отчёта делегированной
    // задачи), пока по нему не пришло ни одного live-события.
    const st = getState(sessionId);
    if (st.isJoined) {
      // Повторный вход дёшев и идемпотентен, зато чинит членство в группе, если она
      // потерялась незаметно (переподключение хаба, рестарт сервера), и приносит
      // авторитетный статус реплеем — открытие чата всегда лечит рассинхрон.
      reconcile(sessionId);
      reloadHistory(sessionId, projectId);
      // Live-состояние режима могло устареть, пока чат был закрыт (события шли мимо
      // либо их реплея нет вовсе) — заход в чат подтягивает авторитетный снимок
      void refreshTeamImplement(sessionId);
    }
    // Появился зритель — у занятого чата poll без мутации состояния не завёлся бы
    syncWaitPoll();

    return () => {
      listeners.delete(notify);
      // Отпускаем сессию только когда её не смотрит больше ни один компонент: ChatPanel и
      // ArtifactsPanel (useSessionArtifacts) делят одну сессию, и уход одного не должен рвать
      // realtime другого. Последний ушедший снимает счётчик зрителей (сервер сможет слать
      // push/тост) и сбрасывает isJoined для перезахода при возврате. Из группы SignalR при
      // этом выводит СЕРВЕР и только если ход не идёт (SessionHub.LeaveSession): события
      // незавершённого хода продолжают капать сюда в фоне, иначе лента останется с обрывком.
      if ((_listeners.get(sessionId)?.size ?? 0) === 0) {
        // Уход зрителя — действие зрителя: метка этой ленты должна быть свежайшей
        // среди холодных — защита «последней покинутой» в evictColdSessions считает от неё
        markSeen(sessionId);
        leaveSession(sessionId);
        setState(sessionId, prev => ({ ...prev, isJoined: false }));
        evictColdSessions();
      }
    };
  }, [sessionId, projectId, isGroup]);

  const state = sessionId ? getState(sessionId) : { items: [] as ChatItem[], isWaiting: false, isJoined: false, isHistoryLoading: false, isEarlierLoading: false, rateLimits: {} as Record<string, RateLimitInfo>, isCompacting: false, compactNote: undefined as string | undefined, workLoop: undefined as WorkLoopState | undefined, teamImplement: undefined as TeamImplementState | undefined, teamPlanning: undefined as { startedAt: number; personaId?: string | null } | null | undefined, teamWavePulse: undefined as TeamWavePulse | undefined, promptSuggestion: null as string | null, pending: [] as PendingChatMessage[], outbox: [] as LocalSend[], composerRestore: null as ComposerRestore | null, historyBytes: 0 };
  // Ранняя страница запросима (доработка A3): тот же признак, что earlierQuery(), — окно
  // не у начала И есть якорь для сверки fp. Без якоря (первый незавершённый ход на длинной
  // истории) просить нечем: «Показать ранее» не должна быть активной — её клик был бы
  // no-op. Живёт вместе с лентой (инвариант «курсор ⇔ лента»): нет ленты — нет окна —
  // просить нечего. Якорь приходит со следующим снимком, флаг читается с каждого рендера —
  // контрол становится запросим без пересоздания ленты
  const earlierRequestable = !!sessionId && earlierQuery(_cursors.get(sessionId)) !== null;

  // Снять сообщение из очереди (крестик на карточке-призраке). Ответ сервера придёт
  // событием pending_messages — локально состояние не правим, чтобы не разъехалось.
  const cancelPending = useCallback(async (messageId: string) => {
    if (!sessionId) return;
    try { await api.sessions.cancelPending(sessionId, messageId); }
    catch (e) {
      // Отказ по коду (not_sender — чужое сообщение): поднимается выше — строка очереди
      // обязана вернуться в живое состояние и назвать причину (её отметка «отменяем» была
      // оптимистичной). Сеть и «уже доставлено» — как раньше, молча: снимок от сервера поправит.
      if (denialCodeOf(e)) throw e;
    }
  }, [sessionId]);

  // Прервать идущий ход и доставить ждущее сейчас (кнопка на карточке очереди). Элемент
  // 'interrupted' ставим оптимистично, как по «Стоп»: убитый ход пришлёт голый exited, и без
  // этой отметки редьюсер счёл бы его аварией и нарисовал «AI завершился неожиданно».
  // isWaiting не гасим — ждущее сообщение сейчас уйдёт в работу, ход продолжается.
  // messageId — перебой ради конкретной записи; без id — прежняя голова очереди.
  const preemptForPending = useCallback(async (messageId?: string) => {
    if (!sessionId) return;
    // Двойной клик: пока первый запрос в полёте, второй не отправляем — повторный перебой
    // серверу незачем, да и оптимистичная отметка удвоилась бы
    if (_preempting.has(sessionId)) return;
    _preempting.add(sessionId);
    let added = false;
    _preempted.add(sessionId);
    setState(sessionId, prev => {
      if (turnAlreadyEnded(prev.items)) return prev;
      added = true;
      return { ...prev, items: [...prev.items, { kind: 'interrupted', ts: Date.now() }] };
    });
    try { await api.sessions.preemptForPending(sessionId, messageId); }
    catch (e) {
      // Запрос не удался. 409 (любой машинный код: already_delivered, loop_active,
      // not_preemptable, nothing_to_preempt) — сервер точно НИЧЕГО не прерывал (ход
      // кончился сам, идёт цикл либо очередь пуста): снимаем и отметку, и флаг.
      // 403 (редактор — не автор идущего хода: DenyTurnAuthor режет по автору хода,
      // а не по роли в проекте) и 404 (сессия не найдена) — сервер здесь тоже ничего
      // не прерывал, флаг снимаем так же. Держать флаг при отказе нельзя: живого
      // хода нет, погаснуть ему не на чем до конца СЛЕДУЮЩЕГО хода, и его голый
      // exited (реальная авария) нарисовался бы как «Прервано». Прочие
      // ошибки (сеть, потерянный ответ при состоявшемся перебое) неотличимы от живого
      // прерывания — там флаг оставляем, иначе exited убитого хода дал бы ложную аварию;
      // он погаснет на ближайшем конце хода.
      // Отметку в ленте снимаем в обоих случаях и только если хвост всё ещё наш — за время
      // запроса лента могла уехать вперёд (устаревший 409 already_delivered: ленту не трогаем).
      const status = (e as { status?: number } | null)?.status;
      if (status === 409 || status === 403 || status === 404) _preempted.delete(sessionId);
      // 403 из ленты не виден — отметка мигнёт и исчезнет, отказ прошёл бы молча:
      // называем причину тостом (текст сервера уже человеческий — «Только автор чата»).
      if (status === 403) showToast('Прервать и отправить', (e as Error).message || 'Сервер отказал в перебое', 'error');
      if (added) setState(sessionId, prev =>
        prev.items[prev.items.length - 1]?.kind === 'interrupted'
          ? { ...prev, items: prev.items.slice(0, -1) }
          : prev);
    }
    finally { _preempting.delete(sessionId); }
  }, [sessionId]);

  // Команда composer_restore отработана (текст и вложения поставил Composer, режим — ChatPanel):
  // гасим её, чтобы возврат в чат не подставил в поле ввода уже отправленное сообщение.
  const consumeRestore = useCallback(() => {
    if (!sessionId) return;
    if (getState(sessionId).composerRestore === null) return; // гасить нечего — не будим подписчиков
    setState(sessionId, consumeComposerRestore);
  }, [sessionId]);

  // Запросить раннюю страницу ленты (A3): DOM-окно раскрыто до конца, но серверное окно
  // не у начала истории. single-flight: повторный вход в полёте возвращает тот же
  // запрос; без курсора/якоря или уже у начала — no-op (earlierQuery решает)
  const loadEarlier = useCallback((): Promise<void> => {
    if (!sessionId) return Promise.resolve();
    return loadEarlierOnce(sessionId, projectId);
  }, [sessionId, projectId]);

  const send = useCallback(async (text: string, attachedPaths: string[] = [], mode?: string, opts?: { auto?: boolean }) => {
    if (!sessionId) return;
    const auto = opts?.auto ?? false;
    // Мгновенный показ (LS-1): запись «Отправляется…» создаётся СИНХРОННО здесь — до
    // joinTracked и до ответа хаба, тем же setState, что блокирует композер. Живёт вне
    // items (ChatState.outbox): исход заменяет показ — 'started' тем же setState превращает
    // запись в баллон в хвосте items, остальные ('queued', 'queued-preempted', 'refused',
    // ошибка транспорта) запись просто снимают: 'queued' покажет карточку снимка
    // pending_messages, отказ — серверная error (контракт b49bb364). Авто-отправки записи
    // не получают: их ввод сервер сам рассылает user_message, а опережающий баллон при
    // queued дал бы зависший дубль. promptSuggestion сбрасываем: обычный ход идёт в обход
    // редьюсера. Отказ соединения (LS-2) запись не снимает: она становится
    // 'unconfirmed' — исход неизвестен, его разрешает сверка с сервером.
    const localId = auto ? '' : `ls-${++_localSendSeq}`;
    // seen (LS-2) — число «моих» реплик с этим текстом на момент отправки (лента +
    // очередь): база сверки. У авто-отправки записи нет — считать нечего
    const seen = auto ? 0 : countMyWithText(getState(sessionId), text, readStoredUserId());
    setState(sessionId, prev => ({
      ...prev,
      isWaiting: true,
      promptSuggestion: null,
      ...(localId ? { outbox: [...prev.outbox, { localId, text, attachedPaths, mode: mode ?? null, seen, state: 'sending' as const }] } : {}),
    }));
    // Возврат ручной реплики композеру (отказ и отказ хаба, LS-2): append — набранный
    // пока черновик не затирается (инвариант: текст ручной реплики не теряется).
    // НАКОПЛЕНИЕ, не подмена (LS-2-доработка): если предыдущий restore ещё не отработан
    // Composer (два отказа в одном рендере — например офлайн, где обе отправки ждут один
    // упавший старт соединения и оба catch проходят в одном macrotask), одиночный слот
    // показал бы композеру только последний, а текст предыдущей терялся молча. Тогда
    // склеиваем: текст дописывается в конец тем же разделителем, что и у композера
    // (Composer.tsx, правило затравки), вложения объединяются, режим — у свежей отправки
    // (у неё намерение новее). Серверный restore («Стоп», append не ставится) не склеиваем:
    // его семантика — подмена пустого поля, смешивать её с отказной нельзя.
    const restoreToComposer = (prev: ChatState): ComposerRestore => {
      const prevR = prev.composerRestore;
      const seq = (prevR?.seq ?? 0) + 1;
      if (!prevR || !prevR.append || prevR.text == null)
        return { text, attachedPaths, mode: mode ?? null, append: true, seq };
      const textMerged = prevR.text.trim() ? `${prevR.text}\n${text}` : text;
      const paths = [...(prevR.attachedPaths ?? []), ...attachedPaths];
      return {
        text: textMerged,
        attachedPaths: paths.length > 1 ? [...new Set(paths)] : paths,
        mode: mode ?? prevR.mode,
        append: true,
        seq,
      };
    };
    // Дошло ли дело до sendMessage: от него зависит классификация отказа в catch
    let sentToHub = false;
    try {
      // Инкремент — ПЕРВОЙ строкой в try (LS-3, кандидат 5 вердикта 4e0309ee):
      // парный ему декремент живёт в finally этой же отправки, и между ними не
      // остаётся бросаемого кода. Инкремент ДО try (у setState с мгновенным
      // показом) — структурная хрупкость: throw в этом промежутке оставил бы
      // фантомный «полёт» в счётчике, и чужой isWaiting вечно не понижался бы.
      _sending.set(sessionId, (_sending.get(sessionId) ?? 0) + 1);
      // Всегда подтверждаем членство в группе перед отправкой:
      // защита от потери группы при переподключении или переключении проекта
      await joinTracked(sessionId);
      sentToHub = true;
      const outcome = await sendMessage(sessionId, text, attachedPaths, mode, auto);
      // 'started' — ход запущен: исход заменяет слой — запись снимается по localId (не по
      // тексту: две отправки одного текста в полёте снимают каждую свою), и тем же setState
      // баллон встаёт в хвост items (как рисовалось раньше). Авто-ходы и чужой ручной ввод
      // сервер рассылает user_message в session-группу (наше соединение исключено через
      // GroupExcept), поэтому дублей здесь нет.
      if (outcome === 'started' && !auto) {
        setState(sessionId, prev => ({
          ...prev,
          outbox: prev.outbox.filter(o => o.localId !== localId),
          items: [...prev.items, { kind: 'user_message', text, attachedPaths, ts: Date.now() }],
        }));
      }
      // 'queued-preempted' — ради этого сообщения сервер прервал идущий ход (тот ждал ответа
      // человека либо шёл цикл «до готово»). Отмечаем прерывание, как по «Стоп»: убитый ход
      // пришлёт голый exited, и без отметки редьюсер счёл бы его аварией «AI завершился
      // неожиданно». isWaiting держим — ход продолжится доставленным сообщением. Запись
      // слоя снимается тем же setState (по localId).
      if (outcome === 'queued-preempted') {
        _preempted.add(sessionId);
        setState(sessionId, prev => {
          const base = { ...prev, outbox: prev.outbox.filter(o => o.localId !== localId) };
          return turnAlreadyEnded(prev.items)
            ? base
            : { ...base, items: [...prev.items, { kind: 'interrupted', ts: Date.now() }] };
        });
      } else if (!auto && outcome !== 'started') {
        // 'queued' и 'refused' — запись снимается: карточку очереди даст снимок
        // pending_messages, отказ нарисует серверная error. Своей ошибки здесь не
        // добавляем — вторая точка правды об одном отказе (контракт b49bb364).
        dropLocalSend(sessionId, localId);
        // LS-2: 'refused' — реплика отклонена ДО приёма в переписку: возвращаем её
        // в композер, человек поправит и отправит сам. 'queued' не возвращаем —
        // реплика в очереди сервера, её карточку лента покажет
        if (outcome === 'refused')
          setState(sessionId, prev => ({ ...prev, composerRestore: restoreToComposer(prev) }));
      }
      // 'refused' — реплика отклонена ДО приёма в переписку (отказ сферы персоны, ход
      // детского чата не-владельцу): своего баллона нет — такой реплики нет ни в истории,
      // ни в live (ADR-041 И9′), и своей локальной error тоже нет: карточку отказа прислал
      // уже сам сервер событием error, и редьюсер на ней же снимает isWaiting. При порядке
      // «сначала error, потом ответ хаба» флаг снят до этой строки; при обратном — снимет
      // он же.
    } catch (err) {
      // LS-2 — классификация отказа, три ветки:
      // 1) HubException: сервер обработал invoke и отклонил (чат удалён, нет доступа):
      //    исход известен — error-карточка как раньше. JoinSession упал (sendMessage
      //    не звался) — реплика точно не ушла, та же карточка. В обоих случаях
      //    запись снимается, а ручная реплика возвращается в композер.
      // 2) Иное отклонение sendMessage (обрыв соединения, таймаут хаба — 60 с):
      //    исход НЕИЗВЕСТЕН — сервер мог принять реплику до обрыва. Не угадываем
      //    и не переотправляем сами (инвариант): запись становится 'unconfirmed',
      //    своей карточки нет, isWaiting не понижаем (ход мог стартовать на сервере).
      //    Исход разрешает сверка с сервером (reconcileLocalSends — на применённых
      //    событиях и снимках) или человек кнопками «Повторить»/«Убрать».
      // 3) Сырой текст HubException («Доступ запрещён» / «Чат не найден») в ленте
      //    не помогает — переводим в понятное сообщение и снимаем canRetry: повтор
      //    той же команды к удалённому/чужому чату не вылечит.
      const raw = err instanceof Error ? err.message : String(err);
      const isGhost = raw.includes('Чат не найден');
      const isForbidden = raw.includes('Доступ запрещён');
      const errText = isGhost
        ? 'Чат не найден. Возможно, он был удалён — откройте другой чат.'
        : isForbidden
        ? 'Нет доступа к чату.'
        : `Ошибка отправки: ${raw}`;
      if (!sentToHub || raw.includes('HubException: ')) {
        // Ветки 1: обмен с хабом не состоялся или сервер отказал — показывать
        // «отправляется» больше нечего. Но isWaiting не понижаем, пока летит ДРУГАЯ
        // отправка (LS-2-доработка): её ход мог стартовать на сервере, и ложное
        // «ожидания нет» разблокирует композер посреди чужого полёта. Но гейт уже,
        // чем можно подумать: _sending считает только ЖИВЫЕ промисы send() (join или
        // sendMessage ещё не вернулись). Ход, уже стартовавший на сервере (send
        // вернул исход), и 'unconfirmed'-запись в счётчик не входят — там флаг
        // держат серверные события и сверка. Счёт снимается в finally ЭТОЙ
        // отправки — здесь она ещё в счётчике, «другая» = > 1.
        const othersInFlight = (_sending.get(sessionId) ?? 0) > 1;
        setState(sessionId, prev => ({
          ...prev,
          isWaiting: othersInFlight ? prev.isWaiting : false,
          outbox: prev.outbox.filter(o => o.localId !== localId),
          items: [...prev.items, {
            kind: 'error' as const,
            text: errText,
            canRetry: !isGhost && !isForbidden,
          }],
          // Только ручная отправка (LS-2): текст и вложения возвращаются в композер
          ...(!auto ? { composerRestore: restoreToComposer(prev) } : {}),
        }));
      } else if (!auto) {
        // Ветка 2: запись 'unconfirmed' — карточку даст слой с кнопками, своей
        // ошибки здесь нет (исход может и состояться — серверная реплика придёт)
        setState(sessionId, prev => ({
          ...prev,
          outbox: prev.outbox.map(o => o.localId === localId
            ? { ...o, state: 'unconfirmed' as const } : o),
        }));
      }
      // auto + обрыв транспорта: записи для сверки нет, а error-карточка соврала бы —
      // сервер мог принять реплику. isWaiting держим: снимет серверное событие или
      // реконнект (онReconnected гасит флаг у всех записей стора).
    } finally {
      const n = (_sending.get(sessionId) ?? 1) - 1;
      if (n <= 0) _sending.delete(sessionId);
      else _sending.set(sessionId, n);
    }
  }, [sessionId]);

  // LS-2: «Повторить» для записи 'unconfirmed' — единственная ручка переотправки
  // (инвариант: ни один путь не переотправляет реплику сам, только клик человека).
  // Страж гонки — проверка наличия записи по localId: первый вызов синхронно снимает
  // старую карточку (send заведёт на её место новую «Отправляется…» с ДРУГИМ
  // localId), параллельный второй клик уже ничего не находит — no-op. Один localId —
  // один send. Гейт состояния (LS-3, guard из 4f44d8de): переотправка только по
  // 'unconfirmed' — по 'sending' исход уже в пути, повтор был бы дублем. Гейт
  // держит инвариант в хуке, а не в разметке (слой не рисует кнопку для 'sending',
  // но вызывающий код не должен на это полагаться).
  const retryLocalSend = useCallback(async (localId: string) => {
    if (!sessionId) return;
    const rec = getState(sessionId).outbox.find(o => o.localId === localId);
    if (!rec || rec.state !== 'unconfirmed') return;
    dropLocalSend(sessionId, localId);
    await send(rec.text, rec.attachedPaths, rec.mode ?? undefined);
  }, [sessionId, send]);

  // LS-2: «Убрать» — снять запись без переотправки: реплика либо уже в ленте
  // (сверка ещё не успела), либо не нужна. Текст в композер не возвращаем —
  // карточку человек снимает осознанно.
  const removeLocalSend = useCallback((localId: string) => {
    if (!sessionId) return;
    dropLocalSend(sessionId, localId);
  }, [sessionId]);

  // Локальный разделитель «Теперь отвечает: …» при смене собеседника по ходу разговора.
  // Client-side сахар: не с сервера, не переживает перезагрузку (после неё авторство
  // реплик приходит из истории — personaId в text-сообщениях). prevPersonaId «замораживает»
  // прежнего автора у live-реплик без personaId, чтобы их аватар не сменился на нового.
  // Тело хук обёртывает в модульную версию — тот же вызов у мобильных тел через хозяина
  const noteCompanionSwitch = useCallback((label: string, prevPersonaId?: string | null) => {
    if (!sessionId) return;
    noteCompanionSwitchIn(sessionId, label, prevPersonaId);
  }, [sessionId]);

  const allowPermission = useCallback(async (requestId: string) => {
    if (!sessionId) return;
    setState(sessionId, prev => ({
      ...prev,
      isWaiting: false,
      items: prev.items.map(item =>
        item.kind === 'permission_request' && item.requestId === requestId
          ? { ...item, resolved: true, decision: 'allowed' as const } : item
      ),
    }));
    await joinTracked(sessionId); // гарантируем группу перед ответом
    await respondPermission(sessionId, requestId, 'allow');
  }, [sessionId]);

  const denyPermission = useCallback(async (requestId: string) => {
    if (!sessionId) return;
    setState(sessionId, prev => ({
      ...prev,
      isWaiting: false,
      items: prev.items.map(item =>
        item.kind === 'permission_request' && item.requestId === requestId
          ? { ...item, resolved: true, decision: 'denied' as const } : item
      ),
    }));
    await joinTracked(sessionId); // гарантируем группу перед ответом
    await respondPermission(sessionId, requestId, 'deny');
  }, [sessionId]);

  // Разрешить и больше не спрашивать про этот инструмент в текущей сессии
  const allowAlways = useCallback(async (requestId: string) => {
    if (!sessionId) return;
    setState(sessionId, prev => ({
      ...prev,
      isWaiting: false,
      items: prev.items.map(item =>
        item.kind === 'permission_request' && item.requestId === requestId
          ? { ...item, resolved: true, decision: 'always' as const } : item
      ),
    }));
    await joinTracked(sessionId); // гарантируем группу перед ответом
    await respondPermission(sessionId, requestId, 'allow_always');
  }, [sessionId]);

  // Ручное сворачивание контекста (/compact). Оптимистично ставим ожидание —
  // фактический статус придёт через status_changed и compact_status
  const compact = useCallback(async () => {
    if (!sessionId) return;
    setState(sessionId, prev => ({ ...prev, isWaiting: true, isCompacting: true, compactNote: undefined }));
    try {
      await joinTracked(sessionId); // гарантируем группу перед отправкой
      await compactSession(sessionId);
    } catch (err) {
      setState(sessionId, prev => ({
        ...prev,
        isWaiting: false,
        isCompacting: false,
        items: [...prev.items, {
          kind: 'error' as const,
          text: `Не удалось сжать контекст: ${err instanceof Error ? err.message : String(err)}`,
          canRetry: false,
        }],
      }));
    }
  }, [sessionId]);

  const interrupt = useCallback(async () => {
    if (!sessionId) return;
    // Оптимистично помечаем ход как остановленный пользователем; подсказка прерванного хода неактуальна.
    // Время пометки — момент обрыва для «прервано · M:SS» (toolLiveness.abortedAt): без него
    // длительность держалась бы только в состоянии карточки и терялась при перемонтировании
    // Закончившийся ход не помечаем: сервер пишет ту же отметку в историю только на идущем
    // ходу, и лишний персистентный элемент в ленте навсегда перевесил бы историю при сверке
    // Снимок состояния ДО запроса и время своей отметки — на случай отказа по коду:
    // сервер ход не остановил, и наше оптимистичное изменение должно вернуться целиком
    let addedTs: number | undefined;
    let endedAtRequest = false;
    let was: { isWaiting: boolean; promptSuggestion: string | null } | undefined;
    setState(sessionId, prev => {
      was = { isWaiting: prev.isWaiting, promptSuggestion: prev.promptSuggestion };
      endedAtRequest = turnAlreadyEnded(prev.items);
      const base = { ...prev, isWaiting: false, promptSuggestion: null };
      if (endedAtRequest) return base;
      addedTs = Date.now();
      return { ...base, items: [...prev.items, { kind: 'interrupted', ts: addedTs }] };
    });
    try { await interruptSession(sessionId); }
    catch (e) {
      // Отказ по коду (S2a-10c «not_chat_author: …»): сервер ход не остановил — наша отметка
      // нечестна, откатываем её ПО ИДЕНТИФИКАТОРУ (своему ts — отметка могла уехать из хвоста
      // ленты долетевшими хвостами хода) и ставим причину в ленту. Инвариант: отказ по коду
      // не меняет состояние хода — isWaiting/promptSuggestion возвращаются к снимку ДО запроса.
      // Исключение: ход за время запроса завершился сам (появился терминальный маркер) — его
      // состояние от сервера свежее снимка, возвращаем только свою ложную отметку.
      // Прочие ошибки (сеть) неотличимы от живого прерывания — как в preemptForPending:
      // отметка и молчание остаются, живой остановленный ход пришлёт свою отметку историей.
      const denial = denialTextOf(e);
      if (!denial || !was) return;
      const ts = addedTs;
      const snapshot = was;
      setState(sessionId, prev => {
        const items = prev.items.filter(i => !(ts !== undefined && i.kind === 'interrupted' && i.ts === ts));
        const reason = [...items, { kind: 'error' as const, text: denial, canRetry: false }];
        if (!endedAtRequest && turnAlreadyEnded(items)) return { ...prev, items: reason };
        return { ...prev, isWaiting: snapshot.isWaiting, promptSuggestion: snapshot.promptSuggestion, items: reason };
      });
    }
  }, [sessionId]);

  // Ответ на уточняющий вопрос Claude (AskUserQuestion)
  const answerQuestion = useCallback(async (toolUseId: string, answerText: string) => {
    if (!sessionId) return;
    // Сохраняем выбранные ответы в элемент, чтобы показать сводку даже после перезагрузки
    let answers: Record<string, string | string[]> | undefined;
    try { answers = JSON.parse(answerText)?.answers; } catch { /* оставим undefined */ }
    setState(sessionId, prev => ({
      ...prev,
      isWaiting: true,
      items: prev.items.map(item =>
        item.kind === 'ask_question' && item.toolUseId === toolUseId
          ? { ...item, resolved: true, answers } : item
      ),
    }));
    try {
      await joinTracked(sessionId); // гарантируем группу перед ответом
      await sendAnswer(sessionId, toolUseId, answerText);
    } catch (e) {
      // Отказ по коду (хаб гейтит AnswerQuestion тем же гейтом, что и Interrupt, S2a-10c):
      // сервер ответ не принял — откатываем оптимистичную отметку, карточка остаётся открытой
      // для того, кто вправе отвечать. Сетевой сбой — как прежде: отметка держится, снимок
      // сервера поправит. Ошибка уходит вызывающему, как уходила.
      if (denialCodeOf(e)) {
        setState(sessionId, prev => ({ ...prev, items: prev.items.map(item =>
          item.kind === 'ask_question' && item.toolUseId === toolUseId
            ? { kind: 'ask_question' as const, toolUseId: item.toolUseId, input: item.input, resolved: false } : item) }));
      }
      throw e;
    }
  }, [sessionId]);

  const respondPlan = useCallback(async (requestId: string, approve: boolean, feedback?: string) => {
    if (!sessionId) return;
    setState(sessionId, prev => ({
      ...prev,
      isWaiting: true,
      items: prev.items.map(item =>
        item.kind === 'plan_review' && item.requestId === requestId
          ? { ...item, resolved: true, approved: approve, feedback } : item
      ),
    }));
    try {
      await joinTracked(sessionId); // гарантируем группу перед ответом
      await sendPlanDecision(sessionId, requestId, approve, feedback);
    } catch (e) {
      // Отказ по коду (тот же гейт хаба, что у AnswerQuestion): решение не принято —
      // карточка плана остаётся открытой. Сетевой сбой — как прежде. Ошибка — вызывающему.
      if (denialCodeOf(e)) {
        setState(sessionId, prev => ({ ...prev, items: prev.items.map(item =>
          item.kind === 'plan_review' && item.requestId === requestId
            ? { kind: 'plan_review' as const, requestId: item.requestId, plan: item.plan, resolved: false } : item) }));
      }
      throw e;
    }
  }, [sessionId]);

  // Решение по карточке плана командной реализации. Оптимистично применяем видимую
  // часть (смена исполнителя / решённое состояние) — сервер переиздаст карточку
  // событием team_plan с тем же planId и приведёт её к своему состоянию (у edit —
  // резолвит с supersededBy, точный номер версии оптимистично не угадываем).
  const respondTeamPlan = useCallback(async (planId: string, decision: TeamPlanDecision,
    subtaskId?: string, executorPersonaId?: string, feedback?: string) => {
    if (!sessionId) return;
    setState(sessionId, prev => ({
      ...prev,
      items: prev.items.map(item => {
        if (item.kind !== 'team_plan' || item.planId !== planId) return item;
        if (decision === 'reassign') {
          if (!subtaskId || !executorPersonaId) return item;
          return {
            ...item,
            plan: {
              ...item.plan,
              subtasks: item.plan.subtasks.map(s =>
                s.id === subtaskId ? { ...s, executorPersonaId } : s),
            },
          };
        }
        return { ...item, resolved: true, approved: decision === 'run' };
      }),
    }));
    await joinTracked(sessionId); // гарантируем группу перед ответом
    await sendTeamPlanDecision(sessionId, planId, decision, subtaskId, executorPersonaId, feedback);
  }, [sessionId]);

  // Решение по карточке остановки. Гасим карточку оптимистично — сервер переиздаст её
  // событием team_escalation с тем же escalationId и приведёт к своему состоянию
  const respondTeamEscalation = useCallback(async (escalationId: string,
    actionId?: string, comment?: string) => {
    if (!sessionId) return;
    setState(sessionId, prev => ({
      ...prev,
      items: prev.items.map(item =>
        item.kind === 'team_escalation' && item.escalationId === escalationId
          ? { ...item, escalation: { ...item.escalation, resolved: true, chosenActionId: actionId ?? null } }
          : item
      ),
    }));
    await joinTracked(sessionId); // гарантируем группу перед ответом
    await sendTeamEscalationDecision(sessionId, escalationId, actionId, comment);
  }, [sessionId]);

  const toggleThinking = useCallback((index: number) => {
    if (!sessionId) return;
    updateItems(sessionId, items => items.map((item, i) =>
      i === index && item.kind === 'thinking' ? { ...item, expanded: !item.expanded } : item
    ));
  }, [sessionId]);

  // Смена режима прав на лету (переключатель композера) — применяется к идущему ходу,
  // не дожидаясь отправки следующего сообщения
  const changeMode = useCallback((mode: string) => {
    if (!sessionId) return;
    sendSetMode(sessionId, mode).catch(() => {});
  }, [sessionId]);

  return { items: state.items, isWaiting: state.isWaiting, isJoined: state.isJoined, isHistoryLoading: state.isHistoryLoading, isEarlierLoading: state.isEarlierLoading === true, earlierRequestable, rateLimits: state.rateLimits, isCompacting: state.isCompacting, compactNote: state.compactNote, liveContextTokens: state.liveContextTokens, workLoop: state.workLoop, teamImplement: state.teamImplement, teamPlanning: state.teamPlanning, teamWavePulse: state.teamWavePulse, promptSuggestion: state.promptSuggestion, pending: state.pending, outbox: state.outbox, composerRestore: state.composerRestore, consumeRestore, send, retryLocalSend, removeLocalSend, allowPermission, denyPermission, allowAlways, answerQuestion, respondPlan, respondTeamPlan, respondTeamEscalation, interrupt, compact, toggleThinking, noteCompanionSwitch, changeMode, cancelPending, preemptForPending, loadEarlier };
}

// Экспорт для тестов: доступ к модульному стору и константам
export const __test = { _store, _cursors, _lastSeen, _warmed, _earlierInFlight, MAX_CACHED_SESSIONS, COLD_BUDGET_BYTES };
