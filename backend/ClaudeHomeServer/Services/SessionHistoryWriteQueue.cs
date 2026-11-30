using System.Diagnostics;
using System.Text.Json;
using ClaudeHomeServer.Protocol;

// Namespace — корень Services, не Services.Sessions: очередь — механизм аккумулятора,
// а root-сторож (RootSubsystemBoundaryTests) запрещает root-типам зависеть от Services.Sessions
// (ни префиксом, ни точечно). TurnAccumulator — root-тип, значит и его очередь — в корне.
namespace ClaudeHomeServer.Services;

/// <summary>
/// Очередь записи истории (H1, волна 2 chat-perf-w2, разрез §2.1): один экземпляр на
/// <see cref="TurnAccumulator"/> — не глобальный диспетчер и не очередь внутри JsonFileStore.
/// Ключ записи (_saveKey) и семафор сериализации (_saveLock) остаются у аккумулятора: очередь
/// берёт их как данные, сама она держит только окно коалесцирования и pending-запросы.
///
/// ЗАЧЕМ. Промежуточный снапшот после каждого tool_result стоял await'ом в read-loop'е CLI:
/// базовый снимок CP2-00 — 11 физических записей на ход, p50 46 мс в занятости цикла чтения.
/// Очередь переносит не застывшие списки сообщений, а запросы на снимок: consumer в момент
/// записи берёт свежий GetAll(), и несколько запросов в окне дают одну запись последнего
/// состояния. Read-loop после ScheduleSnapshot продолжается без ожидания диска.
///
/// Окно (bounded delay, не бесконечный дебаунс): первый запрос в тихой очереди взводит
/// one-shot-таймер на History:SnapshotCoalesceMs; последующие окно не продлевают. При 0 —
/// запрос уходит к consumer'у сразу, без ожидания окна, но той же дорогой (без гарантии
/// сохранения каждой промежуточной версии). Диапазон конфига 0…5000 мс.
///
/// Сериализация (H2): batch'и обслуживает ЕДИНСТВЕННЫЙ последовательный consumer — очередь
/// batch'ей + один живой ConsumerLoopAsync: каждый следующий batch пишется только после
/// полного завершения предыдущего, порядок записей одного history.json строго постановки в
/// очередь. Барьеры (SaveSnapshotAsync/FlushAsync/FlushPendingAsync аккумулятора) едут через
/// ТОГО ЖЕ consumer'а (BarrierAsync): гасят окно, поглощают pending-запросы, встают за
/// активной записью и резолвятся только после своей записи — «поздний queued snapshot не
/// может обойти барьер», а барьер остаётся немедленным (окно не ждёт).
///
/// Ошибка записи fault'ит ожидающий Task каждого запроса batch'а и логируется consumer'ом:
/// запрос, которого никто не ждёт, не становится необработанным фоновым исключением
/// (наблюдение — наблюдатель в ScheduleSnapshot). Барьер, которому есть ждущий, получает
/// исключение через свой await.
///
/// Окно потери (хвост H1, заявлено на H2): при остановке и прерывании барьеры ставит
/// вызывающий — shutdown: SessionHistory.FlushAllAccumulators внутри KillAllProcesses,
/// «Стоп»: FlushAccumulatorSnapshot (оба — H2). Самая очередь стоп-крюка не имеет:
/// жёсткое завершение процесса (без штатной остановки) оставляет не записанными
/// pending-запросы незакрытого окна — последнее состояние теряется в пределах окна.
/// Решение о значении окна (History:SnapshotCoalesceMs) — ЖДЁТ РЕШЕНИЯ АНДРЕЯ
/// (docs/research/chat-perf-wave2-results-2026-11.md §9).
/// </summary>
internal sealed class SessionHistoryWriteQueue
{
    /// <summary>Дефолт окна коалесцирования — рекомендация разреза §4, ЖДЁТ РЕШЕНИЯ АНДРЕЯ.</summary>
    internal const int DefaultCoalesceMs = 2000;
    /// <summary>Верхняя граница окна: конфиг вне 0…5000 берётся границей, а не как есть.</summary>
    internal const int MaxCoalesceMs = 5000;

    // Запрос несёт потребность снимка, а не список: время постановки нужно только для метрики
    // lag (от запроса до записи, его удовлетворившей).
    private sealed class Request(long requestedAtMs)
    {
        internal readonly TaskCompletionSource<bool> Tcs = new(TaskCreationOptions.RunContinuationsAsynchronously);
        internal readonly long RequestedAtMs = requestedAtMs;
    }

    private readonly object _gate = new();
    private readonly List<Request> _pending = [];
    private Timer? _windowTimer;
    // Канал записи — последний переданный (тот же ChatHistoryService на всю жизнь сессии);
    // window-таймер не может знать его заранее, consumer берёт его под _gate вместе с batch'ем
    // (чтение — на том же локе, что и запись: хвост H1, ревью cacccf14 п.4)
    private ChatHistoryService? _svc;
    // Очередь batch'ей и признак живого consumer'а (H2): consumer единственный и
    // последовательный — каждый следующий batch пишется только после полного завершения
    // предыдущего, включая файловый rename. Без этого два перекрывающихся окна
    // конкурировали бы на _saveLock, и порядок записей файла зависел бы от порядка взятия
    // семафора (поздний snapshot мог писать раньше раннего). Потерянное пробуждение
    // исключено локом: «пусто + consumer остановлен» и «enqueue + запуск consumer» —
    // атомарны под _gate, один из двух исходов всегда случается.
    private readonly Queue<List<Request>> _batches = new();
    private bool _consumerRunning;

    private readonly SemaphoreSlim _saveLock;
    private readonly Func<string?> _saveKey;
    private readonly Func<List<StoredMessage>> _getAll;
    private readonly Action<long> _recordWrite;
    private readonly HistoryWriteLagLog? _lagLog;
    private readonly int _coalesceMs;

    // Счётчики разреза (H1): запросы и попытки физических записей за жизнь очереди.
    // Дельту по ходам снимает аккумулятор (TakeWritePhaseDelta) — тот же порядок, что у
    // его собственных счётчиков CP2-00.
    private long _requestCount;
    private long _writeCount;

    internal SessionHistoryWriteQueue(
        Func<string?> saveKey, Func<List<StoredMessage>> getAll, SemaphoreSlim saveLock,
        Action<long> recordWrite, HistoryWriteLagLog? lagLog, int coalesceMs)
    {
        _saveKey = saveKey;
        _getAll = getAll;
        _saveLock = saveLock;
        _recordWrite = recordWrite;
        _lagLog = lagLog;
        _coalesceMs = Math.Clamp(coalesceMs, 0, MaxCoalesceMs);
    }

    /// <summary>Запросов поставлено (для дельты метрик аккумулятора).</summary>
    internal long RequestCount => Interlocked.Read(ref _requestCount);
    /// <summary>Попыток физической записи сделано (для дельты метрик аккумулятора).</summary>
    internal long WriteCount => Interlocked.Read(ref _writeCount);

    /// <summary>
    /// Отметить потребность в снимке и не ждать диска. Returned Task завершается, когда
    /// запрос реально записан (или fault'ится при сбое записи) — вызывающему горячих путей
    /// он не нужен; барьеру, который хочет дождаться, — отдаёт исход.
    /// </summary>
    internal Task ScheduleSnapshot(ChatHistoryService svc)
    {
        var req = new Request(DateTimeOffset.UtcNow.ToUnixTimeMilliseconds());
        Interlocked.Increment(ref _requestCount);
        lock (_gate)
        {
            _svc = svc;
            _pending.Add(req);
            // One-shot окна: первый запрос в тихой очереди взводит таймер, последующие
            // его не трогают — окно конечное (разрез §2.1), поток tool_result'ов не
            // сдвигает запись в бесконечность
            if (_windowTimer is null)
            {
                Timer? timer = null;
                timer = new Timer(FireWindow, this, _coalesceMs, Timeout.Infinite);
                _windowTimer = timer;
            }
        }
        // Наблюдение исключения: никто из горячих вызывающих этот Task не ждёт — без
        // наблюдателя fault'нутый утонул бы в UnobservedTaskException. Ждущему при этом
        // исключение остаётся (TrySetException в consumer'е).
        req.Tcs.Task.ContinueWith(t => _ = t.Exception, TaskContinuationOptions.OnlyOnFaulted);
        return req.Tcs.Task;
    }

    /// <summary>
    /// Барьер (H2): немедленный сброс последнего состояния через того же consumer'а. Гасит
    /// окно, поглощает все pending-запросы (после барьера запрос, поставленный до него, не
    /// записывается отдельной записью), встаёт за активной записью в цепочке и резолвится
    /// только после своей записи. Ключ читается в момент записи: запросы, вставшие до смены
    /// ключа (SetSaveKey), пишутся по актуальному. «Нечего писать» (ключ снят MarkDeleted)
    /// резолвится успехом — барьер тогда только дожидается предшествующих записей.
    /// </summary>
    internal Task BarrierAsync(ChatHistoryService svc)
    {
        var req = new Request(DateTimeOffset.UtcNow.ToUnixTimeMilliseconds());
        Interlocked.Increment(ref _requestCount);
        lock (_gate)
        {
            _svc = svc;
            var batch = TakePendingLocked();
            batch.Add(req);
            EnqueueBatchLocked(batch);
        }
        // Ждущему у барьера всегда есть (SaveSnapshotAsync/FlushPendingAsync await'ит):
        // отдельный наблюдатель исключения, как у ScheduleSnapshot, не нужен.
        return req.Tcs.Task;
    }

    /// <summary>
    /// Отменить не начатые (окно ещё не сработало) запросы и погасить окно — синхронная
    /// часть MarkDeleted: после смены ключа на null поздних записей быть не должно, поэтому
    /// запросы не резолвятся успехом (это разрешило бы запись), а отменяются. Активная запись
    /// и batch'и в цепочке не отменяются — их доигрывает потребитель, а «дождаться активной
    /// записи» даёт BarrierAsync (ключ к этому моменту null — запись не будет).
    /// </summary>
    internal void CancelPending()
    {
        lock (_gate)
        {
            CancelWindowLocked();
            foreach (var r in _pending)
                r.Tcs.TrySetCanceled();
            _pending.Clear();
        }
    }

    // Конец окна: забрать batch и поставить его в цепочку consumer'а. Срабатывает на
    // thread pool — read-loop'а здесь уже нет. Всё под _gate: enqueue в цепочку обязан
    // быть атомарен с постановкой (гонка двух enqueue от одной базы цепочки потеряла бы
    // batch — его Task не резолвился бы никогда).
    private void FireWindow(object? state)
    {
        lock (_gate)
        {
            var batch = TakePendingLocked();
            if (batch.Count == 0) return;
            EnqueueBatchLocked(batch);
        }
    }

    // Взять весь pending с гашением окна — под _gate. Пустой pending тоже гасит таймер:
    // барьер и CancelPending зовут это безусловно.
    private List<Request> TakePendingLocked()
    {
        CancelWindowLocked();
        var batch = new List<Request>(_pending);
        _pending.Clear();
        return batch;
    }

    // Погасить window-таймер: Interlocked.Exchange снимает поле безусловно (гонка с
    // callback'ом таймера не страшна — повторный Dispose и FireWindow по пустому pending
    // безвредны), сработавший one-shot освобождает себя — без Dispose он держал бы
    // регистрацию в thread pool до конца процесса.
    private void CancelWindowLocked()
    {
        var timer = Interlocked.Exchange(ref _windowTimer, null);
        timer?.Dispose();
    }

    // Поставить batch в очередь consumer'а и при необходимости запустить его — под _gate.
    // ConsumerLoopAsync читает очередь под тем же локом, поэтому потерянного пробуждения
    // нет: «пусто + остановлен» и «добавлен + старт» не могут разойтись.
    private void EnqueueBatchLocked(List<Request> batch)
    {
        _batches.Enqueue(batch);
        TryStartConsumerLocked();
    }

    private void TryStartConsumerLocked()
    {
        if (_consumerRunning) return;
        _consumerRunning = true;
        // Старт на thread pool, не прямым вызовом из потока постановки (хвост H2, ревью
        // 3add7392 п.3): прямой запуск под _gate довёл бы первую запись до конца на потоке
        // постановщика (первый await — WaitAsync — при свободном семафоре завершается сразу),
        // и горячий путь встал бы на диск, удерживая лок. Потерянного пробуждения нет:
        // consumer первым делом берёт _gate, а batch уже в очереди.
        _ = Task.Run(ConsumerLoopAsync);
    }

    // Единственный последовательный consumer (H2): берёт batch'и по одному и пишет их
    // по порядку; WriteBatchAsync не бросает, поэтому цикл не прерывается сбоем записи.
    // Останов под _gate (атомарно с enqueue) — потерянного пробуждения нет.
    private async Task ConsumerLoopAsync()
    {
        while (true)
        {
            List<Request> batch;
            ChatHistoryService svc;
            lock (_gate)
            {
                if (_batches.Count == 0)
                {
                    _consumerRunning = false;
                    return;
                }
                batch = _batches.Dequeue();
                // _svc пишется под _gate — читается на том же локе, вместе с batch'ем
                // (хвост H1, ревью cacccf14 п.4): значение — один экземпляр на жизнь сессии,
                // но чтение вне лока формально гонка.
                svc = _svc!;
            }
            await WriteBatchAsync(batch, svc);
        }
    }

    // Обёртка-страховка: исключение вне ядра записи (например, из WaitAsync) не должно
    // ронять цепочку и тонуть в UnobservedTaskException — fault'ит batch сам.
    private async Task WriteBatchAsync(List<Request> batch, ChatHistoryService svc)
    {
        try
        {
            await WriteBatchCoreAsync(batch, svc);
        }
        catch (Exception ex)
        {
            foreach (var r in batch) r.Tcs.TrySetException(ex);
        }
    }

    private async Task WriteBatchCoreAsync(List<Request> batch, ChatHistoryService svc)
    {
        // Сериализация с внеходовыми прямыми записями (fal/glif, правки карточек): два
        // писателя одного history.json не допущены
        await _saveLock.WaitAsync();
        var sw = Stopwatch.StartNew();
        var attempted = false;
        Exception? failure = null;
        try
        {
            var key = _saveKey();
            if (key is null)
            {
                // Чат удалён (MarkDeleted): снапшоты больше не пишем — запрос резолвится
                // «нечего писать», не ошибкой (та же семантика, что у SaveSnapshotAsync).
                // Резолв — единым хвостом метода: НЕ return'ом (он бы вышел мимо хвоста
                // через finally), а отсутствием attempted-ветки
            }
            else
            {
                attempted = true;
                // Свежий снимок момента записи, а не замороженный момент запроса: несколько
                // запросов окна дают одно последнее состояние
                var list = _getAll();
                await svc.SaveAsync(key, list);
                var nowMs = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
                _lagLog?.Record(key, sw.ElapsedMilliseconds, [.. batch.Select(r => nowMs - r.RequestedAtMs)]);
            }
        }
        catch (Exception ex)
        {
            // Ошибка запоминается, но резолв batch'а — после finally-учёта: await барьера
            // обязан гарантировать, что дельта метрик (TakeWritePhaseDelta) уже увидела
            // попытку записи — в том числе сбойную
            failure = ex;
            Console.Error.WriteLine($"[HistoryWriteQueue] Снимок истории не записан ({_saveKey()}): {ex.Message}");
        }
        finally
        {
            try
            {
                // Счётчик — каждая попытка записи, не только успешная (тот же учёт, что у
                // прямого пути до H1): сбой записи тоже стоит времени. Учёт ДО резолва batch'а:
                // иначе await барьера разбудил бы тест/финализацию раньше инкремента
                if (attempted)
                {
                    Interlocked.Increment(ref _writeCount);
                    _recordWrite(sw.ElapsedMilliseconds);
                }
            }
            finally
            {
                // Release — в собственном finally (хвост H2, ревью 3add7392 п.5): бросивший
                // колбэк метрик не должен оставлять семафор захваченным — иначе все
                // последующие записи этого чата встали бы навсегда.
                _saveLock.Release();
            }
        }
        // Единый резолв после finally-учёта: успех, «нечего писать» и fault — один хвост
        if (failure is not null)
            foreach (var r in batch) r.Tcs.TrySetException(failure);
        else
            foreach (var r in batch) r.Tcs.TrySetResult(true);
    }
}

/// <summary>
/// Дневной журнал lag'а очереди записи (H1, метрики разреза): data/logs/history-write-lag-YYYYMMDD.jsonl,
/// одна строка на batch consumer'а — ключ истории, длительность записи и lag каждого
/// удовлетворённого запроса. Метрики «queue lag» (n/p50/p90/max) считаются из него;
/// без журнала очередь работает так же (null — тесты и вызовы без конфига).
/// Формат и место — по конвенции файлового лога (как TurnRunLog): data/logs исключён
/// из архива (BackupPaths, корень "logs") — это диагностика, а не пользовательские данные.
/// </summary>
internal sealed class HistoryWriteLagLog
{
    private static readonly JsonSerializerOptions JsonOpts = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
        DefaultIgnoreCondition = System.Text.Json.Serialization.JsonIgnoreCondition.WhenWritingNull,
    };

    private readonly string _dir;
    private readonly int _retainDays;
    private readonly object _lock = new();

    internal HistoryWriteLagLog(string dir, int retainDays)
    {
        _dir = dir;
        _retainDays = Math.Max(1, retainDays);
    }

    /// <summary>Журнал по конфигу: data/logs рядом с журналом паспортов ходов.</summary>
    internal static HistoryWriteLagLog Create(IConfiguration config)
    {
        var dataDir = Path.GetDirectoryName(
            config["DataPath"] ?? Path.Combine(AppContext.BaseDirectory, "data", "projects.json"))
            ?? Path.Combine(AppContext.BaseDirectory, "data");
        return new HistoryWriteLagLog(
            Path.Combine(dataDir, "logs"),
            config.GetValue("Logging:File:RetainDays", 14));
    }

    /// <summary>Записать исход batch'а: writeMs — физическая запись, lagsMs — lag каждого запроса.</summary>
    internal void Record(string key, long writeMs, IReadOnlyList<long> lagsMs)
    {
        var line = JsonSerializer.Serialize(new
        {
            at = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(),
            key,
            writeMs,
            coalesced = lagsMs.Count,
            lagsMs,
        }, JsonOpts);
        try
        {
            lock (_lock)
            {
                Directory.CreateDirectory(_dir);
                var path = Path.Combine(_dir, $"history-write-lag-{DateTime.UtcNow:yyyyMMdd}.jsonl");
                File.AppendAllText(path, line + "\n");
                TrimOld();
            }
        }
        catch (Exception ex)
        {
            // Журнал метрик не роняет запись истории: сбой файла — только строка в stderr
            Console.Error.WriteLine($"[HistoryWriteQueue] Журнал lag'а не записан: {ex.Message}");
        }
    }

    private void TrimOld()
    {
        try
        {
            foreach (var f in Directory.GetFiles(_dir, "history-write-lag-*.jsonl"))
            {
                var name = Path.GetFileNameWithoutExtension(f);
                var tail = name["history-write-lag-".Length..];
                if (DateTime.TryParseExact(tail, "yyyyMMdd", null,
                        System.Globalization.DateTimeStyles.None, out var date)
                    && date < DateTime.UtcNow.AddDays(-_retainDays))
                    File.Delete(f);
            }
        }
        catch (Exception) { /* уборка журнала — best-effort */ }
    }
}
