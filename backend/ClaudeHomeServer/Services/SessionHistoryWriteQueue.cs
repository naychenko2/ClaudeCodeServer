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
/// базовый снимок CP2-00 — 11 физических записей на ход, p50 46 мс на запись, и вся она —
/// внутри занятости цикла чтения. Очередь переносит не застывшие списки сообщений, а запросы
/// на снимок: consumer в момент записи берёт свежий GetAll(), и несколько запросов в окне
/// дают одну запись последнего состояния. Read-loop после ScheduleSnapshot продолжается
/// без ожидания диска.
///
/// Окно (bounded delay, не бесконечный дебаунс): первый запрос в тихой очереди взводит
/// one-shot-таймер на History:SnapshotCoalesceMs; последующие окно не продлевают. При 0 —
/// запрос уходит к consumer'у сразу, без ожидания окна, но той же дорогой (без гарантии
/// сохранения каждой промежуточной версии). Диапазон конфига 0…5000 мс.
///
/// Сериализация: consumer пишет под тем же _saveLock, что и прямой SaveSnapshotAsync
/// (барьеры compact/ask/plan/result в этой точке идут мимо очереди — переезд барьеров
/// через consumer, FlushPending при shutdown/interrupt/save-key — H2). Двух писателей
/// одного history.json очередь не допускает.
///
/// Ошибка записи fault'ит ожидающий Task каждого запроса batch'а и логируется consumer'ом:
/// запрос, которого никто не ждёт, не становится необработанным фоновым исключением
/// (наблюдение — наблюдатель в ScheduleSnapshot).
/// </summary>
internal sealed class SessionHistoryWriteQueue
{
    /// <summary>Дефолт окна коалесцирования — рекомендация разреза §4, ЖДЁТ РЕШЕНИЯ АНДРЕЯ.</summary>
    internal const int DefaultCoalesceMs = 2000;
    /// <summary>Верхняя границка окна: конфиг вне 0…5000 берётся границей, а не как есть.</summary>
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
    // window-таймер не может знать его заранее, consumer берёт его при работе
    private ChatHistoryService? _svc;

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
                timer = new Timer(_ => FireWindow(timer!), null, _coalesceMs, Timeout.Infinite);
                _windowTimer = timer;
            }
        }
        // Наблюдение исключения: никто из горячих вызывающих этот Task не ждёт — без
        // наблюдателя fault'нутый утонул бы в UnobservedTaskException. Ждущему при этом
        // исключение остаётся (TrySetException в consumer'е).
        req.Tcs.Task.ContinueWith(t => _ = t.Exception, TaskContinuationOptions.OnlyOnFaulted);
        return req.Tcs.Task;
    }

    // Конец окна: забрать batch и отдать его consumer'у. Срабатывает на thread pool —
    // read-loop'а здесь уже нет.
    private void FireWindow(Timer timer)
    {
        List<Request> batch;
        lock (_gate)
        {
            // Гасим поле только если оно указывает на ЭТОТ таймер (тот же порядок, что
            // у SessionStore.ScheduleDebouncedSave): чужой таймер не затираем
            if (ReferenceEquals(_windowTimer, timer)) _windowTimer = null;
            // Сработавший one-shot освобождает себя: без Dispose он держал бы регистрацию
            // в thread pool до конца процесса
            timer.Dispose();
            if (_pending.Count == 0) return;
            batch = [.. _pending];
            _pending.Clear();
        }
        _ = WriteBatchAsync(batch);
    }

    private async Task WriteBatchAsync(List<Request> batch)
    {
        var svc = _svc!;
        // Та же сериализация, что у прямого SaveSnapshotAsync: барьер и consumer не пишут
        // один history.json одновременно
        await _saveLock.WaitAsync();
        var sw = Stopwatch.StartNew();
        var attempted = false;
        try
        {
            var key = _saveKey();
            if (key is null)
            {
                // Чат удалён (MarkDeleted): снапшоты больше не пишем — запрос резолвится
                // «нечего писать», не ошибкой (та же семантика, что у SaveSnapshotAsync)
                foreach (var r in batch) r.Tcs.TrySetResult(true);
                return;
            }
            attempted = true;
            // Свежий снимок момента записи, а не замороженный момент запроса: несколько
            // запросов окна дают одно последнее состояние
            var list = _getAll();
            await svc.SaveAsync(key, list);
            var nowMs = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
            // Lag каждого запроса — от его постановки до конца записи, его удовлетворившей
            _lagLog?.Record(key, sw.ElapsedMilliseconds, [.. batch.Select(r => nowMs - r.RequestedAtMs)]);
            foreach (var r in batch) r.Tcs.TrySetResult(true);
        }
        catch (Exception ex)
        {
            // Ошибка fault'ит ожидающий Task каждого запроса batch'а и логируется здесь:
            // ни один запрос не тонет молча (и ни один — в UnobservedTaskException)
            Console.Error.WriteLine($"[HistoryWriteQueue] Снимок истории не записан ({_saveKey()}): {ex.Message}");
            foreach (var r in batch) r.Tcs.TrySetException(ex);
        }
        finally
        {
            // Счётчик — каждая попытка записи, не только успешная (тот же учёт, что у
            // SaveSnapshotAsync): сбой записи тоже стоит времени
            if (attempted)
            {
                Interlocked.Increment(ref _writeCount);
                _recordWrite(sw.ElapsedMilliseconds);
            }
            _saveLock.Release();
        }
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
