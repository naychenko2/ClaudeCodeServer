using ClaudeHomeServer.Protocol;
using ClaudeHomeServer.Services.ChatSearch;
using Microsoft.Data.Sqlite;
using Microsoft.Extensions.Logging.Abstractions;

namespace ClaudeHomeServer.Tests.Services;

// Reconcile индексера (CS-3): стартовый догон, периодический проход, сироты, защита от
// битого/пустого чтения, порции с yield, IndexReady. Тот же direct-конструктор, что в
// ChatSearchIndexerTests: хост не нужен.
public class ChatSearchReconcileTests : IDisposable
{
    private readonly string _dir;

    public ChatSearchReconcileTests()
    {
        _dir = Path.Combine(Path.GetTempPath(), "chatsearch-reconcile-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(_dir);
    }

    public void Dispose()
    {
        try { Directory.Delete(_dir, true); } catch (IOException) { /* уже чисто */ }
    }

    private ChatSearchIndex NewIndex() => new(new ConfigurationBuilder()
        .AddInMemoryCollection(new Dictionary<string, string?> { ["DataPath"] = Path.Combine(_dir, "projects.json") })
        .Build());

    private static ChatSearchIndexer NewIndexer(
        IChatSearchSource source, ChatSearchIndex index, int tickMs = 100, int reconcileMs = 200, int batch = 10) =>
        new(source, index, new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
        {
            ["ChatSearch:IndexerTickMs"] = tickMs.ToString(),
            ["ChatSearch:ReconcileIntervalMs"] = reconcileMs.ToString(),
            ["ChatSearch:ReconcileBatchChats"] = batch.ToString(),
        }).Build(), NullLogger<ChatSearchIndexer>.Instance);

    // Файл «на диске» — с живой версией (mtime+length): правка при неизменном числе
    // записей двигает length, как настоящий whole-file Save.
    private sealed class FakeSource : IChatSearchSource
    {
        internal readonly Dictionary<string, List<StoredMessage>> Files = new(StringComparer.Ordinal);
        internal readonly List<ChatSearchSessionEntry> Entries = [];
        internal readonly Dictionary<string, (DateTimeOffset Mtime, long Len)> Stamps = new(StringComparer.Ordinal);
        internal readonly Dictionary<string, int> ReadCounts = new(StringComparer.Ordinal);

        public IReadOnlyList<ChatSearchSessionEntry> ListAll() => Entries;

        public ChatHistoryStamp? Stamp(string historyKey) =>
            Stamps.TryGetValue(historyKey, out var s) ? new ChatHistoryStamp(s.Mtime, s.Len) : null;

        public IReadOnlyList<StoredMessage> ReadTolerant(string historyKey)
        {
            ReadCounts[historyKey] = ReadCounts.GetValueOrDefault(historyKey) + 1;
            return Files.TryGetValue(historyKey, out var f) ? f : [];
        }
    }

    private static void AddSession(FakeSource src, string sessionId, string historyKey) =>
        src.Entries.Add(new ChatSearchSessionEntry(sessionId, historyKey, "owner-1", "proj-1"));

    private static void SetFile(FakeSource src, string historyKey, int version, params StoredMessage[] messages)
    {
        src.Files[historyKey] = [.. messages];
        src.Stamps[historyKey] = (new DateTimeOffset(2026, 12, 1, 0, 0, version, TimeSpan.Zero), 100 + version);
    }

    private static bool WaitUntil(Func<bool> cond, int ms = 10000)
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

    // Прямой доступ к файлу БД: проверка состава строк минуя API.
    private object? Scalar(string sql)
    {
        using var c = new SqliteConnection($"Data Source={Path.Combine(_dir, "chat-search", "index.db")}");
        c.Open();
        using var cmd = c.CreateCommand();
        cmd.CommandText = sql;
        return cmd.ExecuteScalar();
    }

    // ---------- стартовый догон и периодический проход ----------

    [Fact]
    public async Task СтартовыйReconcile_ИндексируетВсёЖивое_ЧтоНеТронутSink()
    {
        using var index = NewIndex();
        var src = new FakeSource();
        var indexer = NewIndexer(src, index);
        try
        {
            // Чаты и файлы есть ДО старта: ни одно событие sink'а им не предшествовало —
            // полноту закрывает стартовый reconcile (И2).
            for (var i = 0; i < 3; i++)
            {
                AddSession(src, $"s{i}", $"k{i}");
                SetFile(src, $"k{i}", 1, new StoredUserMessage($"содержание чата {i}"));
            }

            await indexer.StartAsync(default);

            WaitUntil(() => Search(index, "содержание").Count == 3).Should().BeTrue();
            indexer.IndexReady.Should().BeTrue();
        }
        finally
        {
            await indexer.StopAsync(default);
        }
    }

    [Fact]
    public async Task ПериодическийReconcile_ДогоняетИзменённое_ИНеТрогаетСовпавшийШтамп()
    {
        using var index = NewIndex();
        var src = new FakeSource();
        var indexer = NewIndexer(src, index);
        await indexer.StartAsync(default);
        try
        {
            AddSession(src, "s1", "k1");
            SetFile(src, "k1", 1, new StoredUserMessage("старое значение"));
            AddSession(src, "s2", "k2");
            SetFile(src, "k2", 1, new StoredUserMessage("неизменный чат"));

            WaitUntil(() => Search(index, "старое").Count > 0).Should().BeTrue();
            var readsK2AfterInit = src.ReadCounts.GetValueOrDefault("k2");

            // Конец окна без sink (уронился хост, потерялось событие): файл изменён —
            // следующий периодический проход обязан догнать по штампу.
            SetFile(src, "k1", 2, new StoredUserMessage("новое значение"));

            WaitUntil(() => Search(index, "новое").Count > 0).Should().BeTrue();
            Search(index, "старое").Should().BeEmpty();

            // Неизменный чат за следующие проходы не перечитывается: штамп совпал —
            // дешёвый skip. (Снятие проверки превращает reconcile в тик-перечитывание
            // всего корпуса.)
            await Task.Delay(2500); // ≥2 reconcile-цикла (дефолт теста — 1 с)
            src.ReadCounts.GetValueOrDefault("k2").Should().Be(readsK2AfterInit);
        }
        finally
        {
            await indexer.StopAsync(default);
        }
    }

    [Fact]
    public async Task ПоздняяПравкаПриНеизменномЧислеЗаписей_DogonяетсяПоШтампУ_ИПерезаписывается()
    {
        using var index = NewIndex();
        var src = new FakeSource();
        var indexer = NewIndexer(src, index);
        await indexer.StartAsync(default);
        try
        {
            AddSession(src, "s1", "k1");
            SetFile(src, "k1", 1, new StoredUserMessage("текст до правки"));
            WaitUntil(() => Search(index, "до").Count > 0).Should().BeTrue();

            // Та же одна запись, другой текст: count не меняется, per-message hash —
            // другой. Догон различает это по штампу файла (whole-file Save двигает mtime/length)
            // и перезаписывает строку.
            SetFile(src, "k1", 2, new StoredUserMessage("текст после правки"));

            WaitUntil(() => Search(index, "после").Count > 0).Should().BeTrue();
            Search(index, "до").Should().BeEmpty();
        }
        finally
        {
            await indexer.StopAsync(default);
        }
    }

    [Fact]
    public async Task СиротыReconcile_СтрокиУдалённыхСессийСносятсяБезЯвногоУдаления()
    {
        using var index = NewIndex();
        var src = new FakeSource();
        var indexer = NewIndexer(src, index);
        await indexer.StartAsync(default);
        try
        {
            AddSession(src, "s1", "k1");
            SetFile(src, "k1", 1, new StoredUserMessage("осиротевшая строка"));
            WaitUntil(() => Search(index, "осиротевшая").Count > 0).Should().BeTrue();

            // Событие удаления потеряно (путь без шины/сироты после всех удалений):
            // живой сессии нет, строка в индексе — её сносит reconcile (И2).
            src.Entries.RemoveAll(e => e.SessionId == "s1");

            WaitUntil(() => Search(index, "осиротевшая").Count == 0).Should().BeTrue();
            index.ChatStates().Should().NotContainKey("s1");
        }
        finally
        {
            await indexer.StopAsync(default);
        }
    }

    [Fact]
    public async Task СменаHistoryKey_ИндексЖивётПодНовымКлючом_ИФиксируетНовыйКлюч()
    {
        using var index = NewIndex();
        var src = new FakeSource();
        var indexer = NewIndexer(src, index);
        await indexer.StartAsync(default);
        try
        {
            // Локальный чат до первого CLI-ответа: история под Id; следующий ответ
            // переводит разговор на ClaudeSessionId (смена ключа, Арх-1 §3 «Смена history key»).
            AddSession(src, "s1", "k1");
            SetFile(src, "k1", 1, new StoredUserMessage("первая половина"));
            WaitUntil(() => Search(index, "первая").Count > 0).Should().BeTrue();

            src.Entries[0] = src.Entries[0] with { HistoryKey = "k2" };
            SetFile(src, "k2", 1, new StoredUserMessage("первая половина")); // тот же разговор под новым ключом
            indexer.OnHistorySaved("k2");

            WaitUntil(() => index.ChatStates().TryGetValue("s1", out var st) && st.HistoryKey == "k2")
                .Should().BeTrue();
            // Строки чата ключированы sessionId, а не historyKey: переезд ключа не удваивает
            // содержимое и не роняет выдачу.
            Search(index, "первая").Should().ContainSingle().Which.SessionId.Should().Be("s1");
            Convert.ToInt64(Scalar("SELECT COUNT(*) FROM messages_meta;")).Should().Be(1);
        }
        finally
        {
            await indexer.StopAsync(default);
        }
    }

    // ---------- битое/пустое чтение и пустой чат ----------

    [Fact]
    public async Task БитоеЧтениеПриНепустомФайле_СтарыйИндексЖивёт_ЧатDegraded_ИсключениеНаружуНеВыходит()
    {
        using var index = NewIndex();
        var src = new FakeSource();
        var indexer = NewIndexer(src, index);
        await indexer.StartAsync(default);
        try
        {
            AddSession(src, "s1", "k1");
            SetFile(src, "k1", 1, new StoredUserMessage("прежнее содержание"));
            WaitUntil(() => Search(index, "прежнее").Count > 0).Should().BeTrue();

            // Файл изменён и непуст (length>0), а разбор даёт пусто — «неожиданно пустое
            // чтение» (Арх-1 §3.5): старый индекс не сносим, чат в отказе (last_error),
            // IndexReady=false. Никакого исключения наружу — цикл жив.
            SetFile(src, "k1", 2); // пустой разбор при непустом штампе

            WaitUntil(() => index.ChatStates()["s1"].LastError is not null).Should().BeTrue();
            Search(index, "прежнее").Should().ContainSingle();
            index.HasIndexErrors().Should().BeTrue();
            indexer.IndexReady.Should().BeFalse();

            // Следующие проходы перечитывают и продолжают держать отказ, а не сносят строки.
            await Task.Delay(2500); // ≥2 reconcile-цикла (дефолт теста — 1 с)
            Search(index, "прежнее").Should().ContainSingle();
            index.ChatStates()["s1"].IndexedCount.Should().Be(1);
        }
        finally
        {
            await indexer.StopAsync(default);
        }
    }

    [Fact]
    public async Task ФайлаИсторииНет_ПустойЧатВычищается_ИФиксируетсяДляДешногоПропуска()
    {
        using var index = NewIndex();
        var src = new FakeSource();
        var indexer = NewIndexer(src, index);
        await indexer.StartAsync(default);
        try
        {
            AddSession(src, "s1", "k1");
            SetFile(src, "k1", 1, new StoredUserMessage("было содержание"));
            WaitUntil(() => Search(index, "было").Count > 0).Should().BeTrue();

            // Файл удалён (не «битый», а «нет»): это отдельная ветка — пустой чат,
            // строки вычищаются, состояние фиксируется пустым (mtime=null, count=0).
            src.Files.Remove("k1");
            src.Stamps.Remove("k1");

            WaitUntil(() => Search(index, "было").Count == 0).Should().BeTrue();
            var st = index.ChatStates()["s1"];
            st.MtimeMs.Should().BeNull();
            st.IndexedCount.Should().Be(0);

            // Дальнейшие проходы — дешёвый skip: пустой чат без файла не перечитывается.
            var reads = src.ReadCounts.GetValueOrDefault("k1");
            await Task.Delay(2500); // ≥2 reconcile-цикла (дефолт теста — 1 с)
            src.ReadCounts.GetValueOrDefault("k1").Should().Be(reads);
        }
        finally
        {
            await indexer.StopAsync(default);
        }
    }

    // ---------- порции reconcile ----------

    [Fact]
    public async Task ReconcileПорциями_НеБолееBatchЗаТик_ИДогонЗавершаетсяПолностью()
    {
        using var index = NewIndex();
        var src = new FakeSource();
        // batch=3, reconcile раз в секунду: первая порция — ровно 3, следующие — позже,
        // замер «не более batch» не зависит от скорости машины.
        var indexer = NewIndexer(src, index, reconcileMs: 1000, batch: 3);
        try
        {
            for (var i = 0; i < 7; i++)
            {
                AddSession(src, $"s{i}", $"k{i}");
                SetFile(src, $"k{i}", 1, new StoredUserMessage($"корпус догона {i}"));
            }

            await indexer.StartAsync(default);

            // Первый тик: не более batch=3 (замеряется по первому появившемуся состоянию).
            WaitUntil(() => index.ChatStates().Count >= 1).Should().BeTrue();
            index.ChatStates().Count.Should().BeLessThanOrEqualTo(3);

            // Полный догон завершается за следующие тики — порция не обрезает полноту.
            WaitUntil(() => Search(index, "корпус").Count == 7, 20000).Should().BeTrue();
        }
        finally
        {
            await indexer.StopAsync(default);
        }
    }
}
