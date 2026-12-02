using System.Diagnostics;
using ClaudeHomeServer.Protocol;
using ClaudeHomeServer.Services.ChatSearch;
using ClaudeHomeServer.Services.Turn;
using Microsoft.Extensions.Logging.Abstractions;

namespace ClaudeHomeServer.Tests.Services;

// Индексер (CS-3): очередь latest-wins, запись по живым сессиям historyKey, удаление по
// sessionId. Тестовый хост не нужен (метки Host нет): индексер собирается напрямую на
// fake-источнике и живом ChatSearchIndex — как драйвер в ChatSearchIndexTests.
public class ChatSearchIndexerTests : IDisposable
{
    private readonly string _dir;

    public ChatSearchIndexerTests()
    {
        _dir = Path.Combine(Path.GetTempPath(), "chatsearch-indexer-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(_dir);
    }

    public void Dispose()
    {
        try { Directory.Delete(_dir, true); } catch (IOException) { /* уже чисто */ }
    }

    private ChatSearchIndex NewIndex() => new(new ConfigurationBuilder()
        .AddInMemoryCollection(new Dictionary<string, string?> { ["DataPath"] = Path.Combine(_dir, "projects.json") })
        .Build());

    // Тайминги с запасом под загруженную машину: смысл проверок — порядок событий,
    // а не абсолютное время; тик 500 мс оставался бы «2 с» для снапшотов аккумулятора.
    private static ChatSearchIndexer NewIndexer(
        IChatSearchSource source, ChatSearchIndex index, int tickMs = 500, int reconcileMs = 1000, int batch = 10,
        ITurnEventBus? bus = null) =>
        new(source, index, new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
        {
            ["ChatSearch:IndexerTickMs"] = tickMs.ToString(),
            ["ChatSearch:ReconcileIntervalMs"] = reconcileMs.ToString(),
            ["ChatSearch:ReconcileBatchChats"] = batch.ToString(),
        }).Build(), NullLogger<ChatSearchIndexer>.Instance, bus);

    // Источник истины тестов: живой перечень сессий, файлы «на диске» и счётчик чтений
    // по ключу — доказательство coalescing'а и отказа, а не косвенной выдачи.
    private sealed class FakeSource : IChatSearchSource
    {
        internal readonly Dictionary<string, List<StoredMessage>> Files = new(StringComparer.Ordinal);
        internal readonly List<ChatSearchSessionEntry> Entries = [];
        internal readonly Dictionary<string, int> ReadCounts = new(StringComparer.Ordinal);

        // Gate: чтение указанного ключа держится тестом (середина пачки — управляемая).
        internal string? GateKey;
        internal string? ReadStartedKey;
        private readonly ManualResetEventSlim _gate = new(false);

        internal void ReleaseGate() => _gate.Set();

        public IReadOnlyList<ChatSearchSessionEntry> ListAll() => Entries;

        public ChatHistoryStamp? Stamp(string historyKey) =>
            Files.TryGetValue(historyKey, out var f)
                ? new ChatHistoryStamp(new DateTimeOffset(2026, 12, 1, 0, 0, 0, TimeSpan.Zero), 100 + f.Count)
                : null;

        public IReadOnlyList<StoredMessage> ReadTolerant(string historyKey)
        {
            ReadCounts[historyKey] = ReadCounts.GetValueOrDefault(historyKey) + 1;
            if (historyKey == GateKey)
            {
                ReadStartedKey = historyKey;
                _gate.Wait(TimeSpan.FromSeconds(5)); // страховка: тест выпускает сам
            }
            return Files.TryGetValue(historyKey, out var f) ? f : [];
        }
    }

    private static void AddSession(FakeSource src, string sessionId, string historyKey) =>
        src.Entries.Add(new ChatSearchSessionEntry(sessionId, historyKey, "owner-1", "proj-1"));

    private static void SetFile(FakeSource src, string historyKey, params StoredMessage[] messages) =>
        src.Files[historyKey] = [.. messages];

    private static bool WaitUntil(Func<bool> cond, int ms = 20000)
    {
        var deadline = Environment.TickCount64 + ms;
        while (Environment.TickCount64 < deadline)
        {
            if (cond()) return true;
            Thread.Sleep(25);
        }
        return cond();
    }

    private static List<ChatSearchHit> Search(ChatSearchIndex idx, string q) =>
        idx.Search(new ChatSearchQuery { Q = q }).Hits.ToList();

    // ---------- Save-sink → очередь → индекс ----------

    [Fact]
    public async Task SaveSink_СтавитHistoryKey_ИндексерИндексируетЖивуюСессию()
    {
        using var index = NewIndex();
        var src = new FakeSource();
        // reconcile — редкий: единственный стартовый прошёл до появления чата, дальше
        // путь к индексу один — sink. Иначе тест прошёл бы и без sink'а.
        var indexer = NewIndexer(src, index, reconcileMs: 60000);
        await indexer.StartAsync(default);
        try
        {
            WaitUntil(() => indexer.IndexReady).Should().BeTrue("стартовый reconcile по пустому источнику завершён");

            // Чат появился ПОСЛЕ первого reconcile: его нет в списке и нет в состоянии.
            AddSession(src, "s1", "k1");
            SetFile(src, "k1", new StoredUserMessage("настройка поиска"));

            indexer.OnHistorySaved("k1");

            WaitUntil(() => Search(index, "настройка").Count > 0).Should().BeTrue();
            Search(index, "настройка").Single().SessionId.Should().Be("s1");
            index.ChatStates().Should().ContainKey("s1");
        }
        finally
        {
            await indexer.StopAsync(default);
        }
    }

    [Fact]
    public async Task ДваEnqueueОдногоКлюча_ОставляютНовейшийЗапрос_ОдноФизическоеЧтение()
    {
        using var index = NewIndex();
        var src = new FakeSource();
        var indexer = NewIndexer(src, index);
        await indexer.StartAsync(default);
        try
        {
            AddSession(src, "s1", "k1");
            SetFile(src, "k1", new StoredUserMessage("общая история"));

            // Снапшоты аккумулятора идут каждые ~2 с: 50 enqueue одного ключа — это одна
            // потребность в снимке, а не пять. Без latest-wins здесь 50 физических чтений.
            for (var i = 0; i < 50; i++) indexer.OnHistorySaved("k1");

            WaitUntil(() => Search(index, "история").Count > 0).Should().BeTrue();
            src.ReadCounts["k1"].Should().Be(1);

            // Следующий enqueue после обработки — новая потребность (дедуп не вечен).
            indexer.OnHistorySaved("k1");
            WaitUntil(() => src.ReadCounts.GetValueOrDefault("k1") >= 2).Should().BeTrue();
        }
        finally
        {
            await indexer.StopAsync(default);
        }
    }

    [Fact]
    public async Task ReconcileVsSink_LatestWins_ОбрабатываетсяСостояниеПоследнегоЗапроса()
    {
        using var index = NewIndex();
        var src = new FakeSource();
        var indexer = NewIndexer(src, index, tickMs: 300, reconcileMs: 5000);
        await indexer.StartAsync(default);
        try
        {
            AddSession(src, "s1", "k1");
            SetFile(src, "k1", new StoredUserMessage("состояние А"));

            // Три запроса до обработки + смена файла сразу после постановки: обработанный
            // запрос читает состояние момента обработки — последнее (Б), а не А.
            indexer.OnHistorySaved("k1");
            indexer.OnHistorySaved("k1");
            indexer.OnHistorySaved("k1");
            SetFile(src, "k1", new StoredUserMessage("состояние Б"));

            WaitUntil(() => Search(index, "состояние").Count > 0).Should().BeTrue();
            Search(index, "Б").Should().ContainSingle();
            Search(index, "А").Should().BeEmpty();
            src.ReadCounts["k1"].Should().Be(1);
        }
        finally
        {
            await indexer.StopAsync(default);
        }
    }

    // Имя — по постановке задачи (CS-3 «Конкурентность»): «удалённая сессия перед записью
    // перепроверяется». Сценарий управляемый: индексер стоит на чтении истории s2 (источник
    // держит чтение), в это окно сессия удалена (событие потеряно; orphan-чистка следующих
    // reconcile — вне окна теста, reconcile редкий). Запись этой пачки идёт ПОСЛЕ чтения:
    // с перечитыванием живого статуса она не происходит вовсе. Мутации «снять перечитывание
    // перед записью» и «взять список сессий с начала обработки» пишут строку — обе краснят.
    [Fact]
    public async Task DeleteDuringReconcile_НеВоскресает()
    {
        using var index = NewIndex();
        var src = new FakeSource();
        // Reconcile редкий: ни orphan-чистки, ни новой пачки внутри окна теста —
        // итог определяется одной проверяемой записью.
        var indexer = NewIndexer(src, index, reconcileMs: 60000);
        await indexer.StartAsync(default);
        try
        {
            AddSession(src, "s2", "k2");
            SetFile(src, "k2", new StoredUserMessage("медленный чат"));
            src.GateKey = "k2";

            indexer.OnHistorySaved("k2"); // живой статус прочитан ДО удаления
            WaitUntil(() => src.ReadStartedKey is not null).Should().BeTrue();

            src.Entries.RemoveAll(e => e.SessionId == "s2"); // удаление посреди чтения
            src.ReleaseGate();

            await Task.Delay(500); // несколько тиков: обработка пачки дошла до конца
            Search(index, "медленный").Should().BeEmpty();
            index.ChatStates().Should().NotContainKey("s2");
        }
        finally
        {
            await indexer.StopAsync(default);
        }
    }

    [Fact]
    public async Task ЗаписьПоКлючу_КасаетсяВсехЖивыхСессийResumeДвойников()
    {
        using var index = NewIndex();
        var src = new FakeSource();
        var indexer = NewIndexer(src, index);
        await indexer.StartAsync(default);
        try
        {
            // resume-двойники: общий historyKey «k1», разные sessionId — записываются оба
            // (per session_id, по Арх-1 §2), одним чтением файла.
            AddSession(src, "s1", "k1");
            AddSession(src, "s2", "k1");
            SetFile(src, "k1", new StoredUserMessage("общая история двойников"));

            indexer.OnHistorySaved("k1");

            WaitUntil(() => Search(index, "двойников").Count == 2).Should().BeTrue();
            Search(index, "двойников").Select(h => h.SessionId).Should().BeEquivalentTo("s1", "s2");
            src.ReadCounts["k1"].Should().Be(1);
        }
        finally
        {
            await indexer.StopAsync(default);
        }
    }

    [Fact]
    public async Task ОтказОдногоЧата_СоседиПродолжаются_ИBackoffНеДержитХвостБезОчереди()
    {
        using var index = NewIndex();
        var src = new FakeSource();
        var indexer = NewIndexer(src, index, batch: 10);
        await indexer.StartAsync(default);
        try
        {
            // s-bad: непустой файл, разбор которого даёт пусто (битое чтение) — вечный отказ.
            AddSession(src, "s-bad", "k-bad");
            src.Files["k-bad"] = []; // файл «есть» (Stamp: length>0), ReadTolerant — пусто
            // 12 живых чатов с содержимым: больше batch=10 — хвост не должен остаться
            // starvation'ом за вечным отказчиком.
            for (var i = 0; i < 12; i++)
            {
                AddSession(src, $"s{i}", $"k{i}");
                SetFile(src, $"k{i}", new StoredUserMessage($"содержание чата {i}"));
            }

            // Первый reconcile ставит в очередь batch (10), отказанный/хвост — следующих
            // тиков. К концу проверки записаны ВСЕ 12, включая s11 (после отказчика).
            WaitUntil(() => Search(index, "содержание").Count == 12, 20000).Should().BeTrue(
                "отказ s-bad не останавливает очередь: соседи продолжаются");

            index.ChatStates()["s-bad"].LastError.Should().NotBeNull();
            index.HasIndexErrors().Should().BeTrue();
        }
        finally
        {
            await indexer.StopAsync(default);
        }
    }

    [Fact]
    public void OnHistorySaved_ТолькоПостановкаВОчередь_БезИсточникаБезSQLiteБезОжидания()
    {
        using var index = NewIndex();
        var src = new FakeSource();
        AddSession(src, "s1", "k1");
        SetFile(src, "k1", new StoredUserMessage("содержание"));
        var indexer = NewIndexer(src, index); // цикл НЕ запущен: обработанного быть не должно

        var sw = Stopwatch.StartNew();
        for (var i = 0; i < 1000; i++) indexer.OnHistorySaved("k1");
        indexer.OnSessionDeleted("s1");
        sw.Stop();

        // Hot path записи (контракт шва): ни чтения источника, ни SQLite, ни await —
        // только операции очереди. 1000 вызовов на словах стоят микросекунды; 200 мс —
        // порог, под которым любая работа с диском/файлом уже попалась бы (запас на
        // вытеснение потока загруженной машиной).
        sw.ElapsedMilliseconds.Should().BeLessThan(200);
        src.ReadCounts.Should().BeEmpty();
        Search(index, "содержание").Should().BeEmpty();
        index.ChatStates().Should().BeEmpty();
    }

    // ---------- IndexReady ----------

    [Fact]
    public async Task IndexReady_FalseДоПервогоReconcile_TrueПослеБезОтказов_FalseПриОтказеЧата()
    {
        using var index = NewIndex();
        var src = new FakeSource();
        var indexer = NewIndexer(src, index);
        await indexer.StartAsync(default);
        try
        {
            AddSession(src, "s1", "k1");
            SetFile(src, "k1", new StoredUserMessage("содержание"));

            // До первого reconcile — не готов (первичный догон не закончен).
            indexer.IndexReady.Should().BeFalse();

            WaitUntil(() => indexer.IndexReady && Search(index, "содержание").Count > 0).Should().BeTrue();
            indexer.IndexReady.Should().BeTrue();

            // Незакрытый отказ чата — снова не готов (degraded для CS-4).
            src.Files["k-bad"] = [];
            AddSession(src, "s-bad", "k-bad");
            WaitUntil(() => index.ChatStates().ContainsKey("s-bad")).Should().BeTrue();
            WaitUntil(() => !indexer.IndexReady).Should().BeTrue();
        }
        finally
        {
            await indexer.StopAsync(default);
        }
    }

    // ---------- session/branched на шине ----------

    [Fact]
    public async Task SessionBranched_НеПлодитЗаписей_ИИндексируетВеткуПоЕёHistoryKey()
    {
        using var index = NewIndex();
        var src = new FakeSource();
        var bus = new FakeBus();
        // reconcile — редкий: единственный стартовый прошёл до появления ветки, путь к
        // индексу один — событие шины. Иначе тест прошёл бы и без события.
        var indexer = NewIndexer(src, index, reconcileMs: 60000, bus: bus);
        await indexer.StartAsync(default);
        try
        {
            WaitUntil(() => indexer.IndexReady).Should().BeTrue("стартовый reconcile по пустому источнику завершён");

            // Форма 1 — боевая форма ветки: история под своим ключом, а не под id ветки
            // (ChatCreation.cs:160,272: newCsid ≠ id).
            AddSession(src, "s1", "k1");
            SetFile(src, "k1", new StoredUserMessage("оригинал ветвления"));
            indexer.OnHistorySaved("k1");
            WaitUntil(() => Search(index, "оригинал").Count == 1).Should().BeTrue();

            AddSession(src, "branch-1", "cs-branch");
            SetFile(src, "cs-branch", new StoredUserMessage("унаследованный префикс ветки"));
            await bus.PublishAsync(new SessionBranched(new TurnContext("branch-1", "owner-1", 0, 0, "proj-1"), "s1"));

            // Запись идёт по ключу, под которым история ветки реально лежит (R-CS-3 minor 3:
            // enqueue по sessionId для общего ключа был no-op — ветка вообще не индексируется
            // до периодического reconcile). Ничего лишнего событие не плодит: состояния под
            // чужим ключом нет.
            WaitUntil(() => Search(index, "унаследованный").Count == 1).Should().BeTrue();
            Search(index, "унаследованный").Single().SessionId.Should().Be("branch-1");
            index.ChatStates()["branch-1"].HistoryKey.Should().Be("cs-branch");
            index.ChatStates().Should().NotContainKey("cs-branch");

            // Форма 2 — локальный чат (HistoryKey == Id): поведение прежнее.
            AddSession(src, "s2", "s2");
            SetFile(src, "s2", new StoredUserMessage("локальная ветка"));
            await bus.PublishAsync(new SessionBranched(new TurnContext("s2", "owner-1", 0, 0, "proj-1"), "s1"));
            WaitUntil(() => Search(index, "локальная").Count == 1).Should().BeTrue();
        }
        finally
        {
            await indexer.StopAsync(default);
        }
    }

    private sealed class FakeBus : ITurnEventBus
    {
        private readonly List<(Type Type, Func<object, Task> Handler)> _handlers = [];

        public void OnNotification<T>(Func<T, Task> handler, string? name = null) where T : ITurnNotification =>
            _handlers.Add((typeof(T), e => handler((T)e)));

        public void OnFilter<T>(int order, TurnFilterHandler<T> handler, string? name = null) where T : ITurnFilter =>
            throw new NotSupportedException();

        public async Task PublishAsync<T>(T e) where T : ITurnNotification
        {
            foreach (var (type, handler) in _handlers.Where(h => h.Type == typeof(T)).ToList())
                await handler(e!);
        }

        public Task<T> ApplyAsync<T>(T e) where T : ITurnFilter => throw new NotSupportedException();
    }
}
