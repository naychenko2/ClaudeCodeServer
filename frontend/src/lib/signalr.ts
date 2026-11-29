import * as signalR from '@microsoft/signalr';
import type { ServerMessage, TeamPlanDecision } from '../types';
import { confirmOffline, readStoredToken, readStoredUserId, setConnectionState } from './offline';
import { projectRouteOf } from './deviceAgent';
import { agentHub, agentHubIfConnected, onAgentHubMessage } from './agentHub';

let connection: signalR.HubConnection | null = null;

// Набор подписчиков на событие reconnected: поддерживает отписку (в отличие от
// прямых conn.onreconnected(), которые не имеют публичного off())
const _reconnectedCallbacks = new Set<() => void>();

// Намеренная остановка (resetConnection): onclose в этот момент не должен ронять индикатор связи
let _intentionalStop = false;
let _stopPromise: Promise<void> | null = null;
// После перезапуска хаба подписчикам нужен тот же досев, что и после реконнекта
let _resyncOnNextStart = false;

function fireReconnected(): void {
  _reconnectedCallbacks.forEach(cb => { try { cb(); } catch { /* не даём одному упавшему обработчику блокировать остальных */ } });
}

export function getConnection(): signalR.HubConnection {
  if (!connection) {
    connection = new signalR.HubConnectionBuilder()
      .withUrl('/hubs/session', {
        // JWT для WebSocket уходит как ?access_token= (заголовок задать нельзя).
        // Через readStoredToken() отсеивается мусор в storage («null»/«undefined»),
        // иначе SignalR отправил бы ?access_token=null — общая защита от той же
        // грабли, что и в REST-запросах
        accessTokenFactory: () => readStoredToken() ?? '',
      })
      // Смягчаем разрывы на дрожащем канале: клиент считает сервер живым 60 с
      // (дефолт 30 с рвал соединение при коротком отсутствии сообщений), пингует каждые 15 с.
      // Согласовано с серверными ClientTimeoutInterval=60 / KeepAliveInterval=15.
      .withServerTimeout(60_000)
      .withKeepAliveInterval(15_000)
      .withAutomaticReconnect({
        // Первая попытка — мгновенно (0мс): кратковременный блип чинится сразу,
        // UI не успевает мигнуть. Дальше — экспоненциальный откат, макс 30 сек.
        nextRetryDelayInMilliseconds: ctx =>
          ctx.previousRetryCount === 0
            ? 0
            : Math.min(1000 * Math.pow(2, ctx.previousRetryCount - 1), 30_000),
      })
      .build();
    // onreconnecting — промежуточные попытки авто-реконнекта; UI не дёргаем:
    // возврат поднимется через onreconnected, окончательный обрыв — через onclose.
    // Кратковременные разрывы сети/WS теперь не мигают индикатором.
    connection.onreconnecting(() => { /* noop */ });
    // onclose — теоретический вход в offline (реконнекты исчерпаны или явный stop).
    // Подтверждения тут сознательно НЕТ: это терминальное событие (авто-реконнект
    // сдался либо мы сами позвали stop), ложного срабатывания класса «блип» здесь не
    // бывает, а откладывать флаг на асинхронный пинг у заведомо мёртвого хаба незачем.
    // При текущем делегате ретраев (nextRetryDelayInMilliseconds всегда возвращает
    // число) onclose практически недостижим: реальный сигнал «хаб не поднялся»
    // приходит через ветки reject в ensureConnected ниже — таймаут ожидания
    // (8с) и переход в Disconnected, — где и поднимается offline.
    connection.onclose(() => { if (!_intentionalStop) setConnectionState('offline'); });
    // onreconnected — собственный реконнект SignalR: сервер забыл группы, поэтому запрос
    // здесь полный (без пробой). Сам resync однократный на уровне модуля: пачка триггеров
    // (реконнект + возврат на вкладку) даёт одну волну, а не несколько (см. resyncConnection)
    connection.onreconnected(() => { void resyncConnection(true); });
  }
  return connection;
}

let _startPromise: Promise<void> | null = null;

// Перезапуск хаба под новым токеном (смена аккаунта). Объект connection остаётся тем же:
// все подписки висят на нём, а accessTokenFactory при следующем start() возьмёт свежий JWT.
export async function resetConnection(): Promise<void> {
  if (!connection) return;
  if (_stopPromise) { await _stopPromise; return; }
  _intentionalStop = true;
  try {
    _stopPromise = connection.stop();
    await _stopPromise;
    // Инвариант: зависший старт прежнего аккаунта не должен достаться новому ensureConnected
    _startPromise = null;
    _resyncOnNextStart = true;
  } finally {
    _intentionalStop = false;
    _stopPromise = null;
  }
}

export async function ensureConnected(): Promise<signalR.HubConnection> {
  // Гонка «вышел и сразу вошёл»: старт не должен обгонять незавершённый stop
  if (_stopPromise) { try { await _stopPromise; } catch { /* исход stop разбирает resetConnection */ } }
  const conn = getConnection();
  if (conn.state === signalR.HubConnectionState.Disconnected) {
    if (!_startPromise) {
      _startPromise = conn.start()
        .then(() => {
          // Старт из Disconnected НЕ триггерит onreconnected (это не reconnect).
          // Без явного подъёма флаг останется offline при заведомо живом хабе —
          // на экране логина это и был дефект «Повторить врёт».
          setConnectionState('online');
          // группы теряются при рестарте так же, как при реконнекте — перезаходим в держимые
          // (после resetConnection токен уже новый: сервер отказывает недоступный новому
          // аккаунту проект — это нормально, намерение остаётся у счётчика)
          void rejoinProjectGroups();
          if (_resyncOnNextStart) {
            _resyncOnNextStart = false;
            fireReconnected();
          }
        })
        .finally(() => { _startPromise = null; });
    }
    await _startPromise;
  } else if (conn.state === signalR.HubConnectionState.Connecting ||
             conn.state === signalR.HubConnectionState.Reconnecting) {
    // Ждём пока не подключится; таймаут — чтобы офлайн (вечный Reconnecting) не висел бесконечно.
    // В ветках reject просим подтверждение офлайна: зонд возврата в онлайн тикает только
    // пока мы offline, и при неподнявшемся хабе UI должен видеть честный статус. Сценарий,
    // ради которого ветки заведены: Wi-Fi без интернета / captive portal / упавший бэкенд
    // за живым реверс-прокси — navigator.onLine === true, REST-запросов нет, сокет уходит
    // в бесконечный Reconnecting, индикатор врёт «Онлайн», а sendMessage повисает на 8с.
    // Он выживает: там /api/health либо не отвечает вовсе, либо отдаёт 502/503/504 от
    // прокси — оба случая для confirmOffline() провал, флаг падает как раньше.
    // Отсекается ложное срабатывание при ЖИВОМ сервере: 8с здесь легко накрывают паузу
    // экспоненциального отката авто-реконнекта (после четвёртой попытки она сама больше
    // 8с), и отправка, попавшая в эту паузу, красила интерфейс в офлайн на ровном месте.
    // confirmOffline не ждём намеренно: промис ensureConnected обязан реджектнуться сразу
    // и с тем же текстом — живой REST не делает неподнявшийся хаб успехом.
    await new Promise<void>((resolve, reject) => {
      let waited = 0;
      const timer = setInterval(() => {
        if (conn.state === signalR.HubConnectionState.Connected) {
          clearInterval(timer);
          resolve();
        } else if (conn.state === signalR.HubConnectionState.Disconnected) {
          clearInterval(timer);
          void confirmOffline();
          reject(new Error('SignalR disconnected while waiting'));
        } else if ((waited += 50) >= 8000) {
          clearInterval(timer);
          void confirmOffline();
          reject(new Error('SignalR connect timeout'));
        }
      }, 50);
    });
  }
  return conn;
}

// === Single-flight resync: возврат на вкладку, возврат сети, реконнект — одно восстановление ===
// Мобильный браузер оставляет вкладку с формально Connected-сокетом, который фактически
// мёртв: onreconnected не наступает, и лента живёт старыми данными до ручного F5 (аудит P0-4).
// Точка входа одна: visibilitychange, pageshow, window online и onreconnected SignalR зовут
// resyncConnection — повторный триггер во время первого возвращает тот же Promise: пачка
// событий даёт одну пробу, один controlled restart и одну волну подписчиков, а не несколько.
// Запрос, начатый до resync, его результатом не считается: после завершения следующий
// триггер получает новый полёт. Наружу исключение не уходит — вызывающие зовут fire-and-forget.
const RESYNC_PROBE_MS = 3_000; // grace периода join-пробы: на живом соединении join — десятки миллисекунд

// Запасной источник id владельца для join-пробы: sub из JWT, с которым хаб авторизуется
// (серверный JwtService.Issue кладёт sub = user.Id). Если cc_user_id в хранилище нет
// (сбой записи, чистка storage), проба не должна выключаться молча: sub связан с тем же
// токеном, которым открыт сокет, — это тот же владелец (per-owner изоляция сохраняется).
// Разбор без проверки подписи: нам нужен claim, а не вердикт валидности — подпись проверяет
// сервер на самом JoinUser. Всё, что не читается как {sub: string}, — null, как и мусор в storage.
function userIdFromStoredToken(): string | null {
  const token = readStoredToken();
  if (!token) return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  try {
    const b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const payload = JSON.parse(atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4)));
    const sub = payload?.sub;
    return typeof sub === 'string' && sub.trim() ? sub.trim() : null;
  } catch {
    return null;
  }
}

let _resyncPromise: Promise<void> | null = null;
// Полный запрос (собственный реконнект SignalR: сервер забыл группы), пришедший во время
// чужой пробы, не теряется: летящая волна делает полную часть вместо новой.
let _resyncFullRequested = false;

export function resyncConnection(full = false): Promise<void> {
  if (full) _resyncFullRequested = true;
  if (!_resyncPromise) {
    // Наружу resync никогда не реджектится: неудачная волна — это «пока не восстановили»,
    // а не провал вызывающего (триггеры зовут его fire-and-forget, без catch-а)
    _resyncPromise = _resyncOnce()
      .catch(() => { /* исходы start/stop разбирает ensureConnected; здесь — тишина */ })
      .finally(() => { _resyncPromise = null; _resyncFullRequested = false; });
  }
  return _resyncPromise;
}

async function _resyncOnce(): Promise<void> {
  const conn = connection;
  if (!conn) return; // хаба ещё нет — resync'ить нечего (первый запрос создаст его сам)

  if (conn.state === signalR.HubConnectionState.Connected) {
    if (_resyncFullRequested) {
      // Собственный реконнект SignalR: транспорт живой, но сервер забыл группы.
      // Restart не нужен — только досев: группы и волна подписчикам.
      await fullCatchUp();
      return;
    }
    // Join-проба: на живом соединении JoinUser идемпотентен и дёшев (сервер возвращает
    // соединение в свою же группу и отдаёт void), на мёртвом — не возвращается вовсе:
    // 3 с молчания и есть сигнал «формально Connected, фактически мёртв». Ошибку пробы
    // не поднимаем наружу: она — сигнал к restart'у ниже, не провал вызывающего.
    // Хранилище — первый источник (пара «токен+id», инвариант входа), sub JWT — запасной:
    // без него отсутствие cc_user_id молча выключало весь путь восстановления (дефект
    // приёмки CP-P0). Ни одного, ни другого — не тихий выход: это видно в консоли.
    const userId = readStoredUserId() ?? userIdFromStoredToken();
    if (!userId) {
      console.warn('[resync] id владельца не найден (ни в хранилище, ни в JWT) — проба не сделана');
      return; // пробовать нечем и доказательства смерти нет — волна не нужна
    }
    // Сигнал смерти — отсутствие ответа, а не его содержание. Отказ-ответ — только
    // серверский: метод хаба бросил, на провод пришёл Completion.error, клиент реджектит
    // Error с текстом сервера (HubConnection.js:353) — значит раунд дошёл до живого
    // транспорта, restart не нужен. Строковый отказ — транспорт не принял кадр: без
    // stateful-reconnect MessageBuffer нет и send идёт прямо в WebSocketTransport
    // («WebSocket is not in the OPEN state», WebSocketTransport.js:121). Состояние при
    // строковом отказе — не свежий факт: при обрыве за фоновой вкладкой close может не
    // прийти вовсе и хаб стоит Connected при мёртвом транспорте (лаг onclose 18+ с),
    // так что строковый отказ при любом состоянии = мёртвый транспорт — та же ветка,
    // что молчание. Error при уже не-Connected — не ответ сервера, а close-отмена
    // библиотеки (HubConnection.js:649,697: отмена предшествует смене состояния, но
    // _reconnect ставит Reconnecting синхронно, до нашего обработчика) — тоже не ответ,
    // та же ветка.
    const answered = conn.invoke('JoinUser', userId).then(
      () => true as boolean,
      (reason: unknown) =>
        reason instanceof Error && conn.state === signalR.HubConnectionState.Connected,
    );
    const timedOut = new Promise<boolean>(r => setTimeout(() => r(false), RESYNC_PROBE_MS));
    if (await Promise.race([answered, timedOut])) {
      // Сокет живой — ничего не нужно. Кроме случая, когда во время пробы пришёл полный
      // запрос (собственный реконнект SignalR: сервер забыл группы): он не теряется,
      // его досев делает эта же волна, а не новая.
      if (_resyncFullRequested) await fullCatchUp();
      return;
    }
    // Проба промолчала: сокет формально Connected, фактически мёртв. Один controlled
    // restart — stop намеренный (onclose в этот момент не роняет индикатор, та же
    // оговорка, что в resetConnection); после stop хаб Disconnected и ensureConnected
    // поднимет его заново.
    _intentionalStop = true;
    try { await conn.stop(); } catch { /* stop мёртвого сокета может бросить — важен старт ниже */ }
    finally { _intentionalStop = false; }
    // После успешного старта подписчикам нужен тот же досев, что и после реконнекта
    // (session-группы и история): отметим здесь, start внутри ensureConnected отстрелит один раз.
    _resyncOnNextStart = true;
    await ensureConnected();
    return;
  }

  if (conn.state === signalR.HubConnectionState.Disconnected) {
    _resyncOnNextStart = true;
    await ensureConnected();
    return;
  }

  // Connecting/Reconnecting: собственную попытку SignalR не обрываем — ждём её исхода
  // (тот же ожидатель, что у ensureConnected). Успешный старт/реконнект сам поднимает флаг
  // и группы (ветка start в ensureConnected / onreconnected выше) — дополнительной волны
  // здесь нет. Полный досев нужен только если он был запрошен явно (onreconnected во время
  // нашего ожидания): он пришёл в ЭТУ же волну и делается здесь, ровно один раз.
  await ensureConnected();
  if (_resyncFullRequested) await fullCatchUp();
}

// Полный досев после восстановления связи: флаг online, повторный вход в держимые
// project-группы (счётчик — здесь) и волна подписчикам (session-группы и история — их дело).
async function fullCatchUp(): Promise<void> {
  setConnectionState('online');
  await rejoinProjectGroups();
  fireReconnected();
}

// Триггеры одного resync. Возврат на вкладку (visibilitychange), возврат из bfcache
// (pageshow, iOS Safari) и весть ОС о возврате сети (online) — та же просьба, что и у
// реконнекта: проверить сокет и, если он мёртв, поднять его. Все идут через resyncConnection.
if (typeof document !== 'undefined') {
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') void resyncConnection();
  });
}
if (typeof window !== 'undefined') {
  window.addEventListener('pageshow', (e: PageTransitionEvent) => {
    if (e.persisted) void resyncConnection();
  });
  window.addEventListener('online', () => { void resyncConnection(); });
}

export async function joinSession(sessionId: string): Promise<void> {
  const conn = await ensureConnected();
  await conn.invoke('JoinSession', sessionId);
}

export async function leaveSession(sessionId: string): Promise<void> {
  const conn = getConnection();
  if (conn.state === signalR.HubConnectionState.Connected) {
    await conn.invoke('LeaveSession', sessionId);
  }
}

// Возвращает исход постановки пользовательского сообщения: 'started' — ход запущен
// (оптимистичный баллон уместен); 'queued' — чат занят, сообщение встало в серверную
// очередь (баллон НЕ рисуем: карточку даст снимок pending_messages, доставленное —
// событием user_message); 'queued-preempted' — то же, но идущий ход ради этого сообщения
// пришлось прервать (ждал ответа человека либо шёл цикл «до готово»): убитый ход пришлёт
// голый exited, и лента обязана отметить прерывание, иначе нарисует ложную аварию;
// 'refused' — реплика отклонена ДО приёма в переписку (отказ сферы персоны, не-владельцу
// детского чата): ни баллона, ни очереди нет, и своего текста ошибки здесь тоже нет —
// отказ уже несёт событие error в этой же ленте (контракт b49bb364).
// Контракт «честной очереди».
export type SendOutcome = 'started' | 'queued' | 'queued-preempted' | 'refused';

export async function sendMessage(sessionId: string, text: string, attachedPaths: string[] = [], mode?: string, auto = false): Promise<SendOutcome> {
  const conn = await ensureConnected();
  return conn.invoke<SendOutcome>('SendMessage', sessionId, text, attachedPaths, mode ?? null, auto);
}

export async function respondPermission(
  sessionId: string,
  requestId: string,
  behavior: 'allow' | 'deny' | 'allow_always',
): Promise<void> {
  const conn = await ensureConnected();
  await conn.invoke('RespondPermission', sessionId, requestId, behavior);
}

export async function interruptSession(sessionId: string): Promise<void> {
  const conn = await ensureConnected();
  await conn.invoke('Interrupt', sessionId);
}

// Смена режима прав на лету (переключатель композера) — применяется к идущему ходу
export async function setMode(sessionId: string, mode: string): Promise<void> {
  const conn = await ensureConnected();
  await conn.invoke('SetMode', sessionId, mode);
}

// Ручное сворачивание контекста сессии (/compact)
export async function compactSession(sessionId: string): Promise<void> {
  const conn = await ensureConnected();
  await conn.invoke('CompactSession', sessionId);
}

export async function answerQuestion(sessionId: string, toolUseId: string, answerText: string): Promise<void> {
  const conn = await ensureConnected();
  await conn.invoke('AnswerQuestion', sessionId, toolUseId, answerText);
}

export async function respondPlan(sessionId: string, requestId: string, approve: boolean, feedback?: string): Promise<void> {
  const conn = await ensureConnected();
  await conn.invoke('RespondPlan', sessionId, requestId, approve, feedback ?? null);
}

// Решение по карточке плана командной реализации. reassign требует subtaskId +
// executorPersonaId (карточка остаётся открытой), edit требует feedback (сервер сам
// пересобирает план), run/cancel закрывают карточку.
export async function respondTeamPlan(sessionId: string, planId: string, decision: TeamPlanDecision,
  subtaskId?: string, executorPersonaId?: string, feedback?: string): Promise<void> {
  const conn = await ensureConnected();
  await conn.invoke('RespondTeamPlan', sessionId, planId, decision, subtaskId ?? null, executorPersonaId ?? null, feedback ?? null);
}

// Решение по карточке остановки: кнопка (actionId) и/или комментарий человека.
// Карточка гаснет, решение уходит координатору отдельным ходом
export async function respondTeamEscalation(sessionId: string, escalationId: string,
  actionId?: string, comment?: string): Promise<void> {
  const conn = await ensureConnected();
  await conn.invoke('RespondTeamEscalation', sessionId, escalationId, actionId ?? null, comment ?? null);
}

export function onMessage(handler: (msg: ServerMessage) => void): () => void {
  const conn = getConnection();
  conn.on('message', handler);
  return () => conn.off('message', handler);
}

// События дев-серверов проекта (preview_status, preview_log): у локального проекта они идут из
// хаба агента устройства — подписка открывает его, иначе статусы запуска не придут.
export function onPreviewMessage(projectId: string, handler: (msg: ServerMessage) => void): () => void {
  const off = onMessage(handler);
  const offAgent = onAgentHubMessage(handler);
  if (projectRouteOf(projectId) === 'agent') void agentHub(projectId).catch(() => { /* агент не найден — состояние покажет гейт */ });
  return () => { off(); offAgent(); };
}

// Watcher: сервер сообщает об изменении файлов проекта (создание/правка/удаление).
// full=true — сигнал полной пересинхронизации (массовые изменения либо сбой watcher'а):
// paths при нём пуст, подписчик перезагружает всё, а не ждёт конкретных путей.
export function onFilesChanged(handler: (data: { projectId: string; paths: string[]; full?: boolean }) => void): () => void {
  const conn = getConnection();
  conn.on('filesChanged', handler);
  return () => conn.off('filesChanged', handler);
}

// Git-статус проекта изменился (commit/stage/checkout/…) — приходит событием
// message с type=git_status_changed в группу user_*; клиент перезапрашивает статус
export function onGitStatusChanged(handler: (data: { projectId: string }) => void): () => void {
  const conn = getConnection();
  const h = (msg: ServerMessage) => {
    if (msg.type === 'git_status_changed') handler({ projectId: msg.projectId });
  };
  conn.on('message', h);
  return () => conn.off('message', h);
}

// Состав участников проекта изменился (Add/Remove/Leave/ChangeRole): сервер шлёт событие
// project_members_changed в группу проекта (отозванный уже выведен из группы — до него
// событие не доходит). Подписчик перечитывает список участников своего projectId.
export function onProjectMembersChanged(handler: (data: { projectId: string }) => void): () => void {
  const conn = getConnection();
  conn.on('project_members_changed', handler);
  return () => conn.off('project_members_changed', handler);
}

// Доступ к проекту отозван (QA-1): после выкидывания соединения из всех групп этого
// человека сервер шлёт личное событие project_access_revoked в группу user_{id} — его
// приход для клиента есть доказательство завершённого выкидывания. ownerDisplayName может
// быть null (проект без владельца). Подписчик убирает проект из списка; если он сейчас
// открыт — сообщение и уход к списку (App).
export function onProjectAccessRevoked(handler: (data: { projectId: string; ownerDisplayName?: string | null }) => void): () => void {
  const conn = getConnection();
  conn.on('project_access_revoked', handler);
  return () => conn.off('project_access_revoked', handler);
}

// Живые метрики локальной модели: тиковый снимок состояния
// генерации (local_model_live) и итог завершённого хода (local_model_turn_stats). Оба
// эфемерные (в историю не пишутся) и приходят в группу сессии — подписчик фильтрует по
// sessionId, как и остальные события хода. Чат не на локальной модели — событий просто нет.
export type LocalModelMessage = Extract<ServerMessage, { type: 'local_model_live' | 'local_model_turn_stats' }>;
export function onLocalModelMessage(sessionId: string, handler: (msg: LocalModelMessage) => void): () => void {
  return onMessage(msg => {
    if (msg.sessionId !== sessionId) return;
    if (msg.type === 'local_model_live' || msg.type === 'local_model_turn_stats') handler(msg);
  });
}

// Членство в project-группе ведётся счётчиком: воркспейс, секция участников, стена —
// несколько мест держат один и тот же проект открытым одновременно, и выход одного
// не должен выбивать остальных из группы. Соединение состоит в группе, пока счётчик > 0;
// неудачный вход и то, что сервер забывает группу после разрыва, догоняет возврат
// (см. onreconnected и старт в ensureConnected) — вызывающим перезаходить самим
// больше не нужно.
const _projectGroups = new Map<string, number>();

async function rejoinProjectGroups(): Promise<void> {
  const conn = connection;
  if (!conn || conn.state !== signalR.HubConnectionState.Connected) return;
  for (const projectId of _projectGroups.keys()) {
    // неудачный возврат (проект стал недоступен, обрыв сети) не страшен: намерение
    // остаётся у счётчика, его догонит следующий реконнект или новый joinProject
    try { await conn.invoke('JoinProject', projectId); } catch { /* ignore */ }
  }
}

export async function joinProject(projectId: string): Promise<void> {
  const held = _projectGroups.get(projectId) ?? 0;
  _projectGroups.set(projectId, held + 1);
  if (held > 0) return; // соединение уже в группе — второй вход не нужен
  const conn = await ensureConnected();
  await conn.invoke('JoinProject', projectId);
}

export async function leaveProject(projectId: string): Promise<void> {
  const held = _projectGroups.get(projectId) ?? 0;
  if (held === 0) return; // в эту группу не входили — выходить не из чего
  if (held === 1) _projectGroups.delete(projectId);
  else _projectGroups.set(projectId, held - 1);
  if (held > 1) return; // группу держит кто-то ещё — его не выбиваем
  const conn = getConnection();
  if (conn.state === signalR.HubConnectionState.Connected)
    await conn.invoke('LeaveProject', projectId);
}

// Подписка на вывод дев-сервера (вкладка «Логи» панели «Сервисы»). Накопленный буфер
// приходит ОТВЕТОМ на этот вызов (а не сообщением — иначе при пере-монтировании вьюера
// его ловят оба инстанса и лог задваивается), дальше вывод идёт событиями preview_log.
// Дев-серверы локального проекта живут в агенте устройства — лог идёт из его хаба (событие
// то же, preview_log; слушать его — onPreviewMessage).
export async function joinPreviewLog(projectId: string, serviceId: string): Promise<string | null> {
  const conn = projectRouteOf(projectId) === 'agent' ? await agentHub(projectId) : await ensureConnected();
  return conn.invoke<string | null>('JoinPreviewLog', projectId, serviceId);
}

export async function leavePreviewLog(projectId: string, serviceId: string): Promise<void> {
  const conn = projectRouteOf(projectId) === 'agent' ? agentHubIfConnected(projectId) : getConnection();
  if (conn?.state === signalR.HubConnectionState.Connected)
    await conn.invoke('LeavePreviewLog', projectId, serviceId);
}

// Группа для realtime-обновления списка чатов вне проекта (статусы)
export async function joinUser(userId: string): Promise<void> {
  const conn = await ensureConnected();
  await conn.invoke('JoinUser', userId);
}

export async function leaveUser(userId: string): Promise<void> {
  const conn = getConnection();
  if (conn.state === signalR.HubConnectionState.Connected)
    await conn.invoke('LeaveUser', userId);
}

// Подписка на reconnected. Возвращает функцию отписки — обязательно вызывать при unmount.
export function onReconnected(callback: () => void): () => void {
  _reconnectedCallbacks.add(callback);
  return () => _reconnectedCallbacks.delete(callback);
}
