using ClaudeHomeServer.Protocol;
using ClaudeHomeServer.Services;
using FluentAssertions;
using Microsoft.Extensions.Configuration;

namespace ClaudeHomeServer.Tests.Services;

/// <summary>
/// Очередь горячих снимков истории (H1, волна 2 chat-perf-w2). Тест очереди без хоста:
/// вызывающий — тот же порядок, что кейсы TurnCompletion (tool_use → tool_result →
/// горячий снимок), канал записи — фейк ChatHistoryService с гейтом/счётчиками:
/// «запись заблокирована», «кто пишет» и «сколько писателей сразу» наблюдаемы прямо,
/// без таймеров-догадок (conventions.md: время — через TCS, не через паузы).
/// </summary>
public class SessionHistoryWriteQueueTests : IDisposable
{
    private readonly string _tempDir;

    public SessionHistoryWriteQueueTests()
    {
        _tempDir = Path.Combine(Path.GetTempPath(), "histq_tests_" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(_tempDir);
    }

    public void Dispose()
    {
        try { Directory.Delete(_tempDir, recursive: true); } catch (IOException) { }
    }

    private static IConfiguration Cfg(string dataDir) => new ConfigurationBuilder()
        .AddInMemoryCollection(new Dictionary<string, string?>
        {
            ["DataPath"] = Path.Combine(dataDir, "projects.json"),
        }).Build();

    private string HistoryPath(string key) => Path.Combine(_tempDir, "sessions", key, "history.json");

    // Ждём завершения всех запросов с потолком: WhenAll победил — ок, Delay — провал с
    // явной причиной (тест не висит до таймаута прогона).
    private static async Task WhenAllWithCap(List<Task> tasks, string why, int capMs = 15_000)
    {
        var all = Task.WhenAll(tasks);
        var done = await Task.WhenAny(all, Task.Delay(capMs));
        done.Should().BeSameAs(all, why);
    }

    // Фейк канала записи: вход в SaveAsync сигналит WriteStarted (consumer реально на
    // диске), сама запись стоит на внешнем гейте до Release().
    private sealed class GatedHistoryService : ChatHistoryService
    {
        private readonly TaskCompletionSource<bool> _gate = new(TaskCreationOptions.RunContinuationsAsynchronously);
        private readonly TaskCompletionSource<bool> _started = new(TaskCreationOptions.RunContinuationsAsynchronously);
        private int _saves;

        internal GatedHistoryService(string dataDir) : base(Cfg(dataDir)) { }
        internal void Release() => _gate.TrySetResult(true);
        internal Task WriteStarted => _started.Task;
        internal int SaveCalls => Volatile.Read(ref _saves);

        public override async Task SaveAsync(string claudeSessionId, List<StoredMessage> messages)
        {
            Interlocked.Increment(ref _saves);
            _started.TrySetResult(true);
            await _gate.Task;
            await base.SaveAsync(claudeSessionId, messages);
        }
    }

    // Фейк без гейта: считает вызовы и поток, на котором реально писал — для «через
    // consumer'а, а не на потоке вызывающего».
    private sealed class CountingHistoryService : ChatHistoryService
    {
        private int _saves;
        private int _writerThread = -1;

        internal CountingHistoryService(string dataDir) : base(Cfg(dataDir)) { }
        internal int SaveCalls => Volatile.Read(ref _saves);
        internal int WriterThreadId => Volatile.Read(ref _writerThread);

        public override Task SaveAsync(string claudeSessionId, List<StoredMessage> messages)
        {
            Interlocked.Increment(ref _saves);
            Volatile.Write(ref _writerThread, Environment.CurrentManagedThreadId);
            return base.SaveAsync(claudeSessionId, messages);
        }
    }

    // Фейк «медленного диска»: каждая запись длится measurementMs и считает пик
    // одновременных писателей — на нём проверяется сериализация consumer'а.
    private sealed class SlowDiskHistoryService : ChatHistoryService
    {
        private readonly int _measurementMs;
        private readonly TaskCompletionSource<bool> _started = new(TaskCreationOptions.RunContinuationsAsynchronously);
        private int _inFlight;
        private int _maxInFlight;
        private int _saves;

        internal SlowDiskHistoryService(string dataDir, int measurementMs) : base(Cfg(dataDir))
        {
            _measurementMs = measurementMs;
        }

        internal Task FirstWriteStarted => _started.Task;
        internal int MaxConcurrentWriters => Volatile.Read(ref _maxInFlight);

        public override async Task SaveAsync(string claudeSessionId, List<StoredMessage> messages)
        {
            Interlocked.Increment(ref _saves);
            _started.TrySetResult(true);
            var now = Interlocked.Increment(ref _inFlight);
            for (;;)
            {
                var seen = Volatile.Read(ref _maxInFlight);
                if (seen >= now || Interlocked.CompareExchange(ref _maxInFlight, now, seen) == seen) break;
            }
            try
            {
                await Task.Delay(_measurementMs);
                await base.SaveAsync(claudeSessionId, messages);
            }
            finally { Interlocked.Decrement(ref _inFlight); }
        }
    }

    private sealed class FailingHistoryService : ChatHistoryService
    {
        internal FailingHistoryService(string dataDir) : base(Cfg(dataDir)) { }
        public override Task SaveAsync(string claudeSessionId, List<StoredMessage> messages) =>
            throw new IOException("диск отказался писать");
    }

    // c1 (постановка H1): при заблокированной записи 10/10 tool_result обработаны до её
    // освобождения; после освобождения файл содержит последнее состояние.
    [Fact]
    public async Task ReadLoop_DoesNotWaitSlowStore()
    {
        var key = "h1-readloop-" + Guid.NewGuid().ToString("N");
        var svc = new GatedHistoryService(_tempDir);
        var acc = new TurnAccumulator([], key); // окно дефолтное: consumer'а ловим по сигналу фейка, не по паузе

        var pending = new List<Task>();
        for (var i = 0; i < 10; i++)
        {
            // Порядок боевого кейса ToolResultMessage: карточка → результат → горячий снимок.
            // Ждал бы ScheduleSnapshot диск — цикл не дошёл бы до следующей итерации,
            // и тест упал бы по таймауту прогона, а не по утверждениям ниже.
            acc.OnToolUse($"t{i}", "Bash", new { });
            acc.OnToolResult($"t{i}", $"результат {i}", isError: false);
            pending.Add(acc.ScheduleSnapshot(svc));
        }

        // Все 10 обработаны на памяти: состояние целиком в аккумуляторе, на диске — ничего
        acc.GetAll().OfType<StoredToolUseMessage>().Should().HaveCount(10,
            "все tool_result обработаны в памяти, не дожидаясь диска");
        File.Exists(HistoryPath(key)).Should().BeFalse("до освобождения ни одна запись не дошла до диска");

        // consumer вошёл в первую запись и стоит на гейте
        var started = await Task.WhenAny(svc.WriteStarted, Task.Delay(15_000));
        started.Should().BeSameAs(svc.WriteStarted, "consumer не начал запись за окно с запасом");
        pending.Should().OnlyContain(t => !t.IsCompleted, "записи стоят на гейте — запросы их не дождались");

        // Освобождаем диск: единственная для этого окна запись берёт свежий GetAll() —
        // последнее состояние со всеми 10 результатами
        svc.Release();
        await WhenAllWithCap(pending, "запросы не резолвились после освобождения диска");

        var loaded = await svc.LoadAsync(key);
        var tools = loaded.OfType<StoredToolUseMessage>().ToList();
        tools.Should().HaveCount(10, "файл содержит последнее состояние: все 10 tool_result");
        tools.Select(m => m.Result).Should().Equal(Enumerable.Range(0, 10).Select(i => $"результат {i}").ToArray());
        svc.SaveCalls.Should().Be(1, "одно окно — одна физическая запись");
    }

    // c2 (постановка H1): 50 ScheduleSnapshot в одном окне дают одну физическую запись.
    [Fact]
    public async Task Coalesce_FiftyRequestsInOneWindow_GiveOnePhysicalWrite()
    {
        var key = "h1-coalesce-" + Guid.NewGuid().ToString("N");
        var svc = new CountingHistoryService(_tempDir);
        var acc = new TurnAccumulator([], key); // окно дефолтное: 50 запросов ставятся за миллисекунды, все попадают в первое окно

        var pending = new List<Task>();
        for (var i = 0; i < 50; i++)
        {
            acc.OnTextDelta($"строка {i}");
            pending.Add(acc.ScheduleSnapshot(svc));
        }

        await WhenAllWithCap(pending, "запросы окна не резолвились");

        svc.SaveCalls.Should().Be(1, "несколько запросов окна дают одну запись последнего состояния");
        var loaded = await svc.LoadAsync(key);
        string.Concat(loaded.OfType<StoredTextMessage>().Select(m => m.Text))
            .Should().Contain("строка 49", "запись несёт последнее состояние, а не первое");
    }

    // c2 (постановка H1): при History:SnapshotCoalesceMs=0 запросы всё равно проходят
    // consumer'а: ни один не пишется на потоке вызывающего, ни один не теряется.
    [Fact]
    public async Task CoalesceZero_Requests_StillGoThroughConsumer()
    {
        var key = "h1-zero-" + Guid.NewGuid().ToString("N");
        var svc = new CountingHistoryService(_tempDir);
        var acc = new TurnAccumulator([], key, snapshotCoalesceMs: 0);

        var callerThread = Environment.CurrentManagedThreadId;
        var pending = new List<Task>();
        for (var i = 0; i < 50; i++)
        {
            acc.OnTextDelta($"строка {i}");
            pending.Add(acc.ScheduleSnapshot(svc));
        }

        await WhenAllWithCap(pending, "запросы при окне 0 не прошли consumer'а");

        svc.SaveCalls.Should().BeGreaterThanOrEqualTo(1);
        svc.WriterThreadId.Should().NotBe(callerThread,
            "при окне 0 запись идёт через consumer'а (thread pool), а не на потоке вызывающего");
        var loaded = await svc.LoadAsync(key);
        string.Concat(loaded.OfType<StoredTextMessage>().Select(m => m.Text))
            .Should().Contain("строка 49", "потребность последнего запроса удовлетворена, коалесцирование ничего не теряет");
    }

    // c3 (постановка H1): вызовы сериализуются consumer'ом по history-key.
    // Мутация «снять сериализацию consumer» (не брать _saveLock в WriteBatchAsync) —
    // перекрывающиеся окна пишут один файл одновременно, MaxConcurrentWriters > 1,
    // тест краснеет; вывод прогона — в отчёте задачи.
    [Fact]
    public async Task ConcurrentSchedule_SerializesByHistoryKey()
    {
        var key = "h1-serial-" + Guid.NewGuid().ToString("N");
        var svc = new SlowDiskHistoryService(_tempDir, measurementMs: 80);
        var acc = new TurnAccumulator([], key, snapshotCoalesceMs: 0);

        // Первая запись уже на «медленном диске» (80 мс) — следующие запросы ставят окна
        // ПОСреди неё: без сериализации их consumer'ы вошли бы в файл одновременно
        var first = acc.ScheduleSnapshot(svc);
        var started = await Task.WhenAny(svc.FirstWriteStarted, Task.Delay(15_000));
        started.Should().BeSameAs(svc.FirstWriteStarted, "первая запись не началась");

        var rest = new List<Task>();
        for (var i = 0; i < 20; i++)
        {
            acc.OnTextDelta($"строка {i}");
            rest.Add(acc.ScheduleSnapshot(svc));
        }

        await WhenAllWithCap([first, .. rest], "перекрывающиеся окна не завершились", capMs: 30_000);

        svc.MaxConcurrentWriters.Should().Be(1,
            "один consumer на аккумулятор: два писателя одного history.json не пишутся одновременно");
    }

    // Ошибка записи fault'ит ожидающий Task каждого запроса и не становится
    // необработанным фоновым исключением (наблюдатель в ScheduleSnapshot).
    [Fact]
    public async Task WriteFailure_FaultsWaitingTasksNotBackgroundException()
    {
        var key = "h1-fault-" + Guid.NewGuid().ToString("N");
        var svc = new FailingHistoryService(_tempDir);
        var acc = new TurnAccumulator([], key, snapshotCoalesceMs: 0);

        var t1 = acc.ScheduleSnapshot(svc);
        var t2 = acc.ScheduleSnapshot(svc);

        await WhenAllWithCap([t1, t2], "сбой записи не дошёл до ожидающих Task");

        // Оба запроса резолвились тем же исключением — ни один не утонул молча
        await Assert.ThrowsAsync<IOException>(() => t1);
        await Assert.ThrowsAsync<IOException>(() => t2);
    }
}
