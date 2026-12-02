using ClaudeHomeServer.Protocol;
using ClaudeHomeServer.Services.Turn;
using Microsoft.Extensions.Hosting;

namespace ClaudeHomeServer.Services.ChatSearch;

// Индексер производного индекса содержимого чатов (CS-3): потребитель очереди изменений и
// reconcile, единственный писатель производной БД (I3).
//
// Путь события (И2): SaveAsync → OnHistorySaved → enqueue historyKey → общий цикл. В hot
// path записи индексер делает ровно постановку в очередь: без SQLite, без чтения файла, без
// await и без владения локом дольше операции словаря. Отказ поиска не роняет запись чата:
// вызывающий (ChatHistoryService) гасит исключение sink'а сам, здесь оно не рождается.
//
// Очередь — latest-wins по ключу (Арх-1 §3): повторный enqueue того же historyKey не
// добавляет второго запроса — оставленный обрабатывается состоянием момента обработки,
// это и есть «новейший запрос». Снапшоты аккумулятора идут каждые ~2 с (SessionHistoryWriteQueue),
// складывать событие с событием нельзя; окно коалесцирования ограниченно тиком цикла.
// Удаление — по sessionId (контракт шва: id ЧАТА, не historyKey); запись — по historyKey
// для всех живых сессий этого ключа (resume-двойники индексируются per session_id).
//
// События: Save-sink; session/deleted и session/branched — с шины Turn (TurnEvents.cs:123,
// по образцу ImageThreadLifecycle). TurnCompleted не источник полноты. ChatHistoryService.Delete
// БД не чистит: общий csid нельзя вычистить из-под двойника — сирот после всех удалений
// забирает reconcile (Арх-1 §3).
//
// Reconcile (стартовый и периодический): сравнение файлового штампа (mtime,length) — только
// дешёвый skip; на всяком читаемом проходе правку при неизменном числе записей и удалённый
// хвост ловит per-message content hash (дифф в самом индексе). Работа порциями: не более
// batch чатов за тик с yield — первичный догон не душит диск и старт.
//
// Отказы: ошибка чата пишется в chat_state.last_error и логируется; соседние чаты продолжаются.
// Backoff по ключу — экспоненциальный с потолком: отказанный ключ пропускается тиков до
// своей очереди и возвращается в неё по истечении backoff (полный сбой не превращается
// в тик-шторм). Периодический reconcile — второй страховочный круг: он не трогает чат,
// чей штамп и хеш совпали (backoff не нужен там, где работы нет).
//
// Битое или неожиданно пустое чтение старый индекс не сносит (Арх-1 §3.5): строки чата
// трогаются только по успешному чтению несуществующего... точнее — СУЩЕСТВУЮЩЕГО непустого
// файла; отсутствие файла — «пустой чат» (строки вычищаются), штатный пустой чат — no-op.
// Исключения недоверенного чтения и любой ошибки не выходят из цикла: всё гасится и пишется
// в лог.
//
// Состояние для CS-4 (IndexState/complete): первичный догон не завершён или есть
// незакрытые отказы чатов — Ready=false. Полнота отдельна: ceiling candidate cap знает
// сам Search (ChatSearchResult.Complete).
public sealed class ChatSearchIndexer : IChatSearchChangeSink, IHostedService
{
    // Минимальный интервал обработки очереди = коалесцирующее окно (ограниченное, Арх-1 §3).
    private const int DefaultTickMs = 2000;
    // Период steady-state reconcile и размер порции — предложение разреза (5 мин, ≤10 чатов/тик
    // с yield); первичный догон продолжается каждым тиком цикла, не интервалом (R-CS-3 major).
    private const int DefaultReconcileIntervalMinutes = 5;
    private const int DefaultReconcileBatchChats = 10;
    // Потолок backoff отказа: постоянно падающий чат перечитывается не чаще раза в период
    // reconcile (300 с), соседние чаты в это время продолжаются.
    private const int MaxBackoffMs = 300_000;

    private enum ReqKind { Write, Delete }
    private sealed record PendingRequest(ReqKind Kind, string Key);

    private readonly IChatSearchSource _source;
    private readonly ChatSearchIndex _index;
    private readonly ITurnEventBus? _events;
    private readonly ILogger<ChatSearchIndexer> _log;

    private readonly int _tickMs;
    private readonly int _reconcileIntervalMs;
    private readonly int _reconcileBatchChats;

    // Очередь под одним _gate: enqueue (hot path) и drain (цикл) — единственная точка.
    private readonly object _gate = new();
    private readonly Dictionary<string, int> _writeSeqByHistoryKey = new(StringComparer.Ordinal);
    private readonly Queue<PendingRequest> _queue = new();
    private int _queueSeq;

    // Backoff отказа по ключу (write — historyKey, delete — sessionId).
    private readonly Dictionary<string, long> _backoffUntilMs = new(StringComparer.Ordinal);
    private readonly Dictionary<string, int> _backoffMs = new(StringComparer.Ordinal);

    // Точка времени процесса: monotonic (TickCount64) — правка системных часов не сдвигает
    // ни период reconcile, ни backoff.
    // Старт «до начала времён»: первый тик цикла — стартовый reconcile (Арх-1 §3.1).
    private long _lastReconcileStartTicks;
    private int _initialReconcileDone;
    // Хвост последнего reconcile: сколько уникальных чатов догона не попали в этот тик.
    // -1 — ни одного reconcile ещё не было (признак полноты до него поставлен быть не может).
    private int _reconcileTail = -1;
    // Запрос, начатый, но не законченный: признак полноты не ставится, пока что-то обрабатывается.
    private int _inFlight;

    private int _subscribed;
    private CancellationTokenSource? _cts;
    private Task? _loop;

    public ChatSearchIndexer(
        IChatSearchSource source,
        ChatSearchIndex index,
        IConfiguration config,
        ILogger<ChatSearchIndexer> log,
        ITurnEventBus? events = null)
    {
        _source = source;
        _index = index;
        _log = log;
        _events = events;
        _tickMs = ConfigInt(config, "ChatSearch:IndexerTickMs", DefaultTickMs, 100, 60_000);
        // Период reconcile — в минутах (конфиг продукта); Ms-ключ — служебный оверрайд
        // для тестов и диагностики (тот же порядок, что у History:SnapshotCoalesceMs).
        var reconcileMs = ConfigInt(config, "ChatSearch:ReconcileIntervalMs", 0, 0, int.MaxValue);
        _reconcileIntervalMs = reconcileMs > 0
            ? reconcileMs
            : ConfigInt(config, "ChatSearch:ReconcileIntervalMinutes", DefaultReconcileIntervalMinutes, 1, 24 * 60) * 60_000;
        _reconcileBatchChats = ConfigInt(config, "ChatSearch:ReconcileBatchChats",
            DefaultReconcileBatchChats, 1, 100);
        _lastReconcileStartTicks = Environment.TickCount64 - _reconcileIntervalMs;
    }

    private static int ConfigInt(IConfiguration config, string key, int fallback, int min, int max) =>
        int.TryParse(config[key], out var v) ? Math.Clamp(v, min, max) : fallback;

    // ───── IChatSearchChangeSink ─────

    /// <summary>
    /// История чата записана: только enqueue historyKey. Ни SQLite, ни чтения файла, ни await
    /// (контракт шва); ключ вне SessionIdGuard неиндексируем — молча пропускаем, запись чата
    /// при этом остаётся записью.
    /// </summary>
    public void OnHistorySaved(string historyKey)
    {
        if (!SessionIdGuard.IsSafe(historyKey)) return;
        EnqueueWrite(historyKey);
    }

    /// <summary>
    /// Чат удалён: enqueue удаления по sessionId (не historyKey — у resume-двойников общий
    /// ключ истории). Pending-запись на этот ключ при этом не гасится: живый статус
    /// проверяется при обработке записи, и удалённый чат из неё не воскресает.
    /// </summary>
    public void OnSessionDeleted(string sessionId)
    {
        if (!SessionIdGuard.IsSafe(sessionId)) return;
        lock (_gate)
        {
            _queue.Enqueue(new PendingRequest(ReqKind.Delete, sessionId));
        }
    }

    private void EnqueueWrite(string historyKey)
    {
        lock (_gate)
        {
            // latest-wins: enqueue того же ключа не добавляет второго запроса — оставленный
            // обработается состоянием момента обработки (новейшим).
            if (_writeSeqByHistoryKey.ContainsKey(historyKey)) return;
            _writeSeqByHistoryKey[historyKey] = ++_queueSeq;
            _queue.Enqueue(new PendingRequest(ReqKind.Write, historyKey));
        }
    }

    // ───── IHostedService ─────

    public Task StartAsync(CancellationToken cancellationToken)
    {
        // Подписка на шину живёт с первого старта (по образцу ImageThreadLifecycle):
        // она обязана предшествовать первому удалению/ветвлению, а не первому резолву БД.
        if (_events is not null && Interlocked.Exchange(ref _subscribed, 1) == 0)
        {
            _events.OnNotification<SessionDeleted>(OnBusDeleted, "ChatSearchIndexer.Deleted");
            _events.OnNotification<SessionBranched>(OnBusBranched, "ChatSearchIndexer.Branched");
        }

        var cts = new CancellationTokenSource();
        _cts = cts;
        _loop = Task.Run(() => RunLoopAsync(cts.Token));
        return Task.CompletedTask;
    }

    public async Task StopAsync(CancellationToken cancellationToken)
    {
        var loop = _loop;
        if (loop is null) return;
        _cts?.Cancel();
        // Ожидание цикла ограничено: зависеть наStopAsync на длинном чтении — значит не дать
        // хосту закрыться. Дочитываем ровно текущий шаг; очередь и очередь reconcile
        // добираются следующим стартом (стартовый reconcile — страховка всех потерянных
        // событий, И2).
        try { await Task.WhenAny(loop, Task.Delay(5000, CancellationToken.None)); }
        catch (Exception) { /* закрытие хоста не роняется на индекере */ }
    }

    private Task OnBusDeleted(SessionDeleted e)
    {
        OnSessionDeleted(e.Turn.SessionId);
        return Task.CompletedTask;
    }

    private Task OnBusBranched(SessionBranched e)
    {
        // Ветка — новая сессия с уже лежащей на диске историей (TurnEvents.cs:135), но история
        // лежит под своим ключом: ChatCreation.cs:272 пишет её под newCsid, а не под id ветки.
        // Событие несёт только id — ключ берётся из живого перечня (событие публикуется после
        // регистрации ветки, ChatCreation.cs:296) и enqueue идёт по historyKey, как любой
        // другой запрос записи (R-CS-3 minor 3): по sessionId это было no-op для общего
        // ключа и попадало только у локального чата (HistoryKey == Id). Если ветки ещё
        // нет в перечне — enqueue нет; строки она не пишет, периодический reconcile — страховка.
        var entry = _source.ListAll().FirstOrDefault(x => x.SessionId == e.Turn.SessionId);
        if (entry is not null) OnHistorySaved(entry.HistoryKey);
        return Task.CompletedTask;
    }

    // ───── общий цикл: очередь + reconcile порциями ─────

    private async Task RunLoopAsync(CancellationToken ct)
    {
        while (!ct.IsCancellationRequested)
        {
            try
            {
                await Task.Delay(_tickMs, ct);

                // Reconcile — до очереди: он ставит в неё missing/changed и вычищает сирот.
                // Интервал — только для steady-state: пока первичный догон не исчерпан
                // (tail>0), следующая порция идёт обычным тиком цикла — порция раз в период
                // на замеренном корпусе (2203 чата) тянула бы полный индекс ~18 ч (R-CS-3 major).
                if (Volatile.Read(ref _reconcileTail) > 0
                    || Environment.TickCount64 - _lastReconcileStartTicks >= _reconcileIntervalMs)
                    await ReconcileTickAsync(ct);

                await DrainQueueAsync(ct);

                // Честная полнота (R-CS-3 minor 2): отметка первичного догона — только когда
                // последний reconcile enqueue'ил весь остаток (tail=0), очередь пуста и
                // ничего не обрабатывается: всё записанное дошло до индекса. До первого
                // reconcile tail=-1 — отметки нет ни при каких условиях.
                if (Volatile.Read(ref _reconcileTail) == 0 && Volatile.Read(ref _inFlight) == 0 && QueueEmpty())
                    Volatile.Write(ref _initialReconcileDone, 1);
            }
            catch (OperationCanceledException)
            {
                break;
            }
            catch (Exception ex)
            {
                // Catch-all внешнего цикла (Арх-1 §3.4): ничто недоверенное не выходит
                // из BackgroundService — только лог, и следующий тик продолжается.
                _log.LogWarning(ex, "Индексер поиска: тик цикла упал");
            }
        }
    }

    private async Task DrainQueueAsync(CancellationToken ct)
    {
        while (!ct.IsCancellationRequested)
        {
            PendingRequest? req = TakeDueRequest();
            if (req is null) break;
            Interlocked.Increment(ref _inFlight);
            try
            {
                if (req.Kind == ReqKind.Write) await ProcessWriteAsync(req.Key);
                else ProcessDelete(req.Key);
            }
            catch (Exception ex)
            {
                // Отказ отдельного чата не роняет цикл и не переносит очередь: соседние
                // запросы продолжаются (Арх-1 §3.4).
                _log.LogWarning(ex, "Индексер поиска: обработка {Kind} {Key} не удалась", req.Kind, req.Key);
            }
            finally
            {
                Interlocked.Decrement(ref _inFlight);
            }
        }
    }

    // Один запрос из головы очереди; запросы, чей backoff ещё не истёк, остаются в очереди
    // в том же порядке (отказанный чат не перекрывает очередь для соседей).
    private PendingRequest? TakeDueRequest()
    {
        lock (_gate)
        {
            PendingRequest? head = null;
            var deferred = new List<PendingRequest>();
            while (_queue.Count > 0)
            {
                var r = _queue.Dequeue();
                if (head is null && !IsBackedOffLocked(r.Kind, r.Key))
                {
                    if (r.Kind == ReqKind.Write) _writeSeqByHistoryKey.Remove(r.Key);
                    head = r;
                }
                else
                {
                    deferred.Add(r);
                }
            }
            foreach (var r in deferred) _queue.Enqueue(r);
            return head;
        }
    }

    private bool IsBackedOffLocked(ReqKind kind, string key) =>
        _backoffUntilMs.TryGetValue(key, out var untilMs) && Environment.TickCount64 < untilMs;

    // ───── запись по historyKey ─────

    // Живые сессии ключа: перечень — единственный источник живых; по нему же работает
    // и «удалённая сессия перепроверяется перед записью» (ниже).
    private List<ChatSearchSessionEntry> LiveEntries(string historyKey) =>
        _source.ListAll().Where(e => e.HistoryKey == historyKey).ToList();

    private async Task ProcessWriteAsync(string historyKey)
    {
        var entries = LiveEntries(historyKey);
        if (entries.Count == 0)
        {
            ClearBackoff(historyKey);
            return; // живых сессий нет — нечего писать (сирот вычистит reconcile)
        }

        var stamp = _source.Stamp(historyKey);
        IReadOnlyList<StoredMessage> history;
        if (stamp is null)
        {
            // Файла истории нет: «пустой чат» (Арх-1 §3.5 — отсутствие файла обрабатывается
            // отдельно от битого чтения). Пустая история через тот же путь индекса: строки
            // вычищаются, состояние фиксируется (следующие проходы — по дешёвой ветке).
            history = [];
        }
        else
        {
            history = _source.ReadTolerant(historyKey);
            if (history.Count == 0 && stamp.LengthBytes.GetValueOrDefault() > 0)
            {
                // Файл есть и непуст, а разбор дал пусто — это НЕ доказательство удаления
                // содержимого (Арх-1 §3.5): старый индекс не сносим, чат остаётся в отказе
                // (last_error + backoff), периодический reconcile перечитает.
                foreach (var e in entries) MarkFailure(e.SessionId, historyKey, "чтение истории дало пустой список при непустом файле");
                return;
            }
        }

        // Живой статус перепроверяется непосредственно перед записью: ожидание в очереди
        // и чтение файла — окна, в которых чат мог быть удалён; удалённая сессия не
        // воскресает ни из pending-запроса, ни из reconcile-пачки (конкурность задачи).
        entries = LiveEntries(historyKey);
        if (entries.Count == 0)
        {
            ClearBackoff(historyKey);
            return;
        }

        var failed = false;
        foreach (var e in entries)
        {
            try
            {
                _index.UpsertChat(e.SessionId, e.HistoryKey, e.OwnerHint, e.ProjectHint, history, stamp);
            }
            catch (Exception ex)
            {
                // Отказ записи этого чата — его last_error и его backoff; соседи продолжаются.
                _index.MarkIndexError(e.SessionId, e.HistoryKey, Truncate(ex.Message));
                failed = true;
                _log.LogWarning(ex, "Индексер поиска: чат {SessionId} не записан", e.SessionId);
            }
        }
        if (failed) SetBackoff(historyKey);
        else ClearBackoff(historyKey);
    }

    private void ProcessDelete(string sessionId)
    {
        DeleteRowsSafe(sessionId);
        ClearBackoff(sessionId);
    }

    private void DeleteRowsSafe(string sessionId)
    {
        try
        {
            _index.DeleteChat(sessionId);
        }
        catch (Exception ex)
        {
            _log.LogWarning(ex, "Индексер поиска: строки чата {SessionId} не удалены", sessionId);
        }
    }

    // ───── backoff отказа ─────

    private void MarkFailure(string sessionId, string historyKey, string reason)
    {
        _index.MarkIndexError(sessionId, historyKey, reason);
        SetBackoff(historyKey);
        _log.LogWarning("Индексер поиска: чат {SessionId}: {Reason}", sessionId, reason);
    }

    private void SetBackoff(string key)
    {
        lock (_gate)
        {
            var next = _backoffMs.TryGetValue(key, out var cur)
                ? Math.Min(cur * 2, MaxBackoffMs)
                : _tickMs;
            _backoffMs[key] = next;
            _backoffUntilMs[key] = Environment.TickCount64 + next;
        }
    }

    private void ClearBackoff(string key)
    {
        lock (_gate)
        {
            _backoffMs.Remove(key);
            _backoffUntilMs.Remove(key);
        }
    }

    private bool IsBackedOff(string key)
    {
        lock (_gate)
        {
            return IsBackedOffLocked(ReqKind.Write, key);
        }
    }

    private bool QueueEmpty()
    {
        lock (_gate)
        {
            return _queue.Count == 0;
        }
    }

    private static string Truncate(string s) => s.Length <= 400 ? s : s[..400];

    // ───── состояние индекса для CS-4 ─────

    /// <summary>
    /// Готовность индекса (IndexState/complete контракта CS-4): первичный догон не завершён
    /// или есть незакрытые отказы чатов. Полнота отдельна: ceiling candidate cap знает сам
    /// Search (ChatSearchResult.Complete).
    /// </summary>
    public bool IndexReady
    {
        get
        {
            if (Volatile.Read(ref _initialReconcileDone) == 0) return false;
            try
            {
                return !_index.HasIndexErrors();
            }
            catch (Exception)
            {
                return false; // сам вопрос про БД не должен бросать: нет ответа — не готов
            }
        }
    }

    // ───── reconcile: стартовый и периодический, порциями ─────

    /// <summary>
    /// Тестовый шов (InternalsVisibleTo ChatSearch.Tests): в среде Testing hosted-цикл не
    /// поднимается (AddGatedHostedFrom), поэтому первичный reconcile не отмечается сам и
    /// IndexReady навсегда остался бы «indexing». Боевой код отметку ставит только
    /// RunLoop — при пустом хвосте reconcile и пустой очереди; тест выставляет её после
    /// прямой записи в индекс.
    /// </summary>
    internal void MarkInitialReconcileDoneForTests() => Volatile.Write(ref _initialReconcileDone, 1);

    private async Task ReconcileTickAsync(CancellationToken ct)
    {
        _lastReconcileStartTicks = Environment.TickCount64;

        var entries = _source.ListAll();
        var stateById = _index.ChatStates();

        // Сироты: строки индекса без живой сессии — забирает reconcile (Арх-1 §3:
        // ChatHistoryService.Delete БД не чистит, общий csid нельзя вычистить из-под двойника).
        var liveIds = new HashSet<string>(StringComparer.Ordinal);
        foreach (var e in entries) liveIds.Add(e.SessionId);
        foreach (var sid in stateById.Keys)
        {
            if (liveIds.Contains(sid)) continue;
            if (ct.IsCancellationRequested) return;
            DeleteRowsSafe(sid);
        }

        // Кандидаты на догон: нет состояния (новый чат, потеря БД), файл истории исчез
        // (пустой чат — строки вычистятся на обработке), штамп не совпал (изменён).
        // Совпавший штамп — дешёвый skip «не изменилось с прошлого прохода»; правку при
        // неизменном числе записей и удалённый хвост ловит per-message hash на читаемом
        // проходе — сюда попадёт тот, чей штап сдвинулся (файл переписывается целиком
        // при каждой записи).
        var candidates = new List<ChatSearchSessionEntry>();
        foreach (var e in entries)
        {
            if (IsBackedOff(e.HistoryKey)) continue; // отказанный ключ дозреет свой черед;
                                                    // иначе >batch отказов starvation'ом держали бы хвост списка вне очереди
            if (!stateById.TryGetValue(e.SessionId, out var st))
            {
                candidates.Add(e);
                continue;
            }
            var stamp = _source.Stamp(e.HistoryKey);
            if (stamp is null)
            {
                if (st.IndexedCount > 0 || st.MtimeMs is not null) candidates.Add(e);
                continue;
            }
            if (st.MtimeMs == stamp.LastWriteUtc?.ToUnixTimeMilliseconds() && st.LengthBytes == stamp.LengthBytes)
                continue;
            candidates.Add(e);
        }

        // Кандидаты считаются сессиями, а порция — уникальными чатами (R-CS-3 minor 5):
        // у resume-двойников общий historyKey, очередь latest-wins схлопывает их в один
        // запрос — мерить порцию в сессиях значит «дубликаты съедают батч» (batch 10 поверх
        // 12 пар давал бы 5 реальных чатов за тик вместо 10).
        var newKeys = new List<string>();
        var seenKeys = new HashSet<string>(StringComparer.Ordinal);
        foreach (var e in candidates)
        {
            if (seenKeys.Add(e.HistoryKey)) newKeys.Add(e.HistoryKey);
        }

        // Порция не более batch за тик с yield (Арх-1 §3.3): первичный догон не душит диск
        // и старт. Остальные — следующий тик цикла (tail>0, R-CS-3 major): обработанные
        // выпадут из кандидатов по штампу, хвост поднимется к голове сам.
        var take = Math.Min(newKeys.Count, _reconcileBatchChats);
        var enqueued = 0;
        for (var i = 0; i < take; i++)
        {
            if (ct.IsCancellationRequested) break;
            EnqueueWrite(newKeys[i]);
            enqueued++;
            await Task.Yield();
        }
        var deferred = newKeys.Count - enqueued;
        if (deferred > 0)
            _log.LogDebug("Индексер поиска: догон продолжается — {Deferred} чатов на следующих тиках", deferred);

        // Хвост догона — мера честной полноты (R-CS-3 minor 2): отметку ставит RunLoop
        // только при tail=0, пустой очереди и ничего не обрабатываемом; при хвосте
        // IndexReady остаётся false — иначе CS-4 отдаёт «индекс полный», когда дошёл
        // только первый батч.
        Volatile.Write(ref _reconcileTail, deferred);
    }
}
