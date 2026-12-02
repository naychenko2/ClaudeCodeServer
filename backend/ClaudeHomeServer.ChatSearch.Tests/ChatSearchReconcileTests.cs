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

        // Гейт: чтение указанного ключа держится тестом (снимает сам) — пока держится,
        // полный догон не может завершиться и признак полноты не ставится.
        internal string? GateKey;
        private readonly ManualResetEventSlim _gate = new(false);
        internal void ReleaseGate() => _gate.Set();

        public IReadOnlyList<ChatSearchSessionEntry> ListAll() => Entries;

        public ChatHistoryStamp? Stamp(string historyKey) =>
            Stamps.TryGetValue(historyKey, out var s) ? new ChatHistoryStamp(s.Mtime, s.Len) : null;

        public IReadOnlyList<StoredMessage> ReadTolerant(string historyKey)
        {
            ReadCounts[historyKey] = ReadCounts.GetValueOrDefault(historyKey) + 1;
            if (historyKey == GateKey) _gate.Wait(TimeSpan.FromSeconds(30)); // страховка: тест выпускает сам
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

    // Выдача с потолком страницы: в тестах полного догона default limit (20) резал бы
    // выдачу раньше, чем заканчивается догон.
    private static List<ChatSearchHit> SearchAll(ChatSearchIndex idx, string q) =>
        idx.Search(new ChatSearchQuery { Q = q, Limit = ChatSearchQuery.MaxLimit }).Hits.ToList();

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
        // batch=3: первая порция — ровно 3. Мерка — гейтом на чтении k3 (первого ключа
        // второй порции): пока он держится, дальше первой порции догон не идёт, и замер
        // «не более batch» не зависит от скорости машины. Раньше окно держал интервал
        // reconcile (1 с); с догоном по тикам (R-CS-3 major) следующий батч идёт следующим
        // тиком — интервальная мерка стала бы машинозависимой.
        var indexer = NewIndexer(src, index, reconcileMs: 1000, batch: 3);
        try
        {
            for (var i = 0; i < 7; i++)
            {
                AddSession(src, $"s{i}", $"k{i}");
                SetFile(src, $"k{i}", 1, new StoredUserMessage($"корпус догона {i}"));
            }

            src.GateKey = "k3";

            await indexer.StartAsync(default);

            // Первый тик: не более batch=3 — к началу чтения четвёртого ключа в индексе
            // ровно первая порция.
            WaitUntil(() => src.ReadCounts.GetValueOrDefault("k3") > 0, 20000).Should().BeTrue(
                "догон дошёл до первого ключа второй порции");
            index.ChatStates().Count.Should().BeLessThanOrEqualTo(3);

            src.ReleaseGate();

            // Полный догон завершается за следующие тики — порция не обрезает полноту.
            WaitUntil(() => Search(index, "корпус").Count == 7, 20000).Should().BeTrue();
        }
        finally
        {
            src.GateKey = null;
            src.ReleaseGate(); // страховка: недержанный гейт не вешает раннер
            await indexer.StopAsync(default);
        }
    }

    [Fact]
    public async Task ПервичныйДогон_СледующаяПорцияНаОбычномТике_БезЖданияReconcileИнтервала()
    {
        using var index = NewIndex();
        var src = new FakeSource();
        // Reconcile-интервал заведомо длиннее теста (60 с): при прежнем коде («порция
        // раз в период») дошёл бы только первый батч — остальные ждали бы следующий
        // периодический проход. Новый код: следующая порция обычным тиком, пока хвост
        // не исчерпан (R-CS-3 major).
        var indexer = NewIndexer(src, index, tickMs: 100, reconcileMs: 60_000, batch: 3);
        try
        {
            for (var i = 0; i < 7; i++)
            {
                AddSession(src, $"s{i}", $"k{i}");
                SetFile(src, $"k{i}", 1, new StoredUserMessage($"догон по тику {i}"));
            }

            // Гейт на чтении последнего ключа: пока тест не выпустил, полный догон не
            // может завершиться — промежуточная «не готов» не зависит от загрузки машины.
            src.GateKey = "k6";

            await indexer.StartAsync(default);

            // Середина догона: первая порция в индексе, признак полноты — честный false.
            WaitUntil(() => SearchAll(index, "догон").Count >= 3, 15000).Should().BeTrue();
            indexer.IndexReady.Should().BeFalse("первичный догон не завершён: хвост ещё в очереди");

            // Конец догона без ожидания полного reconcile-интервала: весь корпус и
            // признак true за следующие тики, а не через 60 с.
            src.ReleaseGate();
            WaitUntil(() => SearchAll(index, "догон").Count == 7, 15000).Should().BeTrue(
                "следующие порции вышли обычными тиками, а не по истечении reconcile-периода");
            WaitUntil(() => indexer.IndexReady, 15000).Should().BeTrue();
        }
        finally
        {
            src.GateKey = null;
            src.ReleaseGate(); // страховка: недержанный гейт не вешает раннер
            await indexer.StopAsync(default);
        }
    }

    [Fact]
    public async Task ПервичныйДогон_40ЧатовБатч10_IndexReadyFalseПокаДогонНеЗавершён()
    {
        using var index = NewIndex();
        var src = new FakeSource();
        var indexer = NewIndexer(src, index, tickMs: 100, reconcileMs: 300, batch: 10);
        try
        {
            for (var i = 0; i < 40; i++)
            {
                AddSession(src, $"s{i}", $"k{i}");
                SetFile(src, $"k{i}", 1, new StoredUserMessage($"корпус первичного догона {i}"));
            }

            // Гейт на чтении последнего ключа последней порции: пока тест не выпустил,
            // полный догон не может завершиться — промежуточная «не готов» не зависит
            // от загрузки машины.
            src.GateKey = "k39";

            await indexer.StartAsync(default);

            // Дошёл первый батч из 40: признак полноты обязан быть false — прежний код
            // ставил его после первого тика независимо от хвоста, и CS-4 отдал бы
            // «индекс полный» при 10 из 40 (R-CS-3 minor 2).
            WaitUntil(() => SearchAll(index, "корпус").Count >= 10, 30000).Should().BeTrue();
            indexer.IndexReady.Should().BeFalse("первичный догон не завершён: дошла часть корпуса");

            // Фактический конец догона — признак true, и весь корпус в индексе.
            src.ReleaseGate();
            WaitUntil(() => indexer.IndexReady, 30000).Should().BeTrue();
            SearchAll(index, "корпус").Count.Should().Be(40);
        }
        finally
        {
            await indexer.StopAsync(default);
        }
    }

    [Fact]
    public async Task ReconcileПорциями_БатчМеритсяВУникальныхHistoryKey_ДвойникиНеЕдятПорцию()
    {
        using var index = NewIndex();
        var src = new FakeSource();
        // 12 resume-двойников (общий ключ на пару) = 12 уникальных чатов / 24 сессии.
        // batch=5: при мерке порции в уникальных ключах первый тик — ровно k0..k4, а k5
        // (шестой уникальный ключ) — первый ключ второго тика (R-CS-3 minor 5).
        // Машинонезависимость — гейтом на чтении k5: пока он держится, processing FIFO
        // остановлен ровно на k5, и тест измеряет состав порции состоянием, а не временем
        // (окна времени из теста убраны).
        var indexer = NewIndexer(src, index, tickMs: 300, reconcileMs: 1000, batch: 5);
        try
        {
            for (var i = 0; i < 12; i++)
            {
                AddSession(src, $"t{i}a", $"k{i}");
                AddSession(src, $"t{i}b", $"k{i}");
                SetFile(src, $"k{i}", 1, new StoredUserMessage($"двойники догона {i}"));
            }

            src.GateKey = "k5";

            await indexer.StartAsync(default);

            // Первая мерка — верхняя граница порции: к началу чтения шестого ключа (k5)
            // прочитан ровно batch=5 других (k0..k4), ни один не перечитан. Порядок чтения
            // при мере в сессиях тот же (очередь FIFO по ключам), поэтому различает
            // меры не она, а вторая мерка — состав порции ниже.
            WaitUntil(() => src.ReadCounts.GetValueOrDefault("k5") > 0, 20000).Should().BeTrue(
                "догон дошёл до шестого уникального ключа");
            src.ReadCounts.Keys.Count.Should().Be(6,
                "k5 начат, и к его началу прочитан ровно batch=5 других ключей (k0..k4) — "
                + "никакой ключ не попал в порцию раньше времени");
            src.ReadCounts.Values.Should().OnlyContain(c => c == 1,
                "дубликаты (общий ключ пары) не съедают порцию: к k5 ни один ключ не перечитан");

            // Состав порции — порядок её processing. Пока k5 держится, меняем уже
            // обработанный k0: он обязан встать в очередь только следующим тиком — ПОСЛЕ
            // остатка второй порции (k6..k9), который при мерке в ключах enqueue'ится
            // тем же тиком, что и k5.
            SetFile(src, "k0", 2, new StoredUserMessage("двойники догона 0 изменённый"));
            src.GateKey = null;
            src.ReleaseGate();

            // Момент повторного чтения k0: весь остаток второй порции (k6..k9) уже прочитан.
            // Мера в сессиях (take по candidates) не добирает k6..k9 вторым тиком — они
            // едут за k0 или позже → красный. take=batch-1 — то же: хвоста k8,k9 нет.
            WaitUntil(() => src.ReadCounts.GetValueOrDefault("k0") >= 2, 20000).Should().BeTrue(
                "изменённый k0 догоняется периодическим проходом");
            for (var i = 6; i <= 9; i++)
                src.ReadCounts.GetValueOrDefault($"k{i}").Should().Be(1,
                    $"k{i} — остаток второй порции (enqueue того же тика, что k5): "
                    + "обработан до перечитывания изменённого k0");

            // Полный догон завершается: обе половинки каждой пары индексируются
            // per session_id, полнота порцией не обрезана; изменённый k0 перезаписан.
            WaitUntil(() => index.ChatStates().Count == 24, 20000).Should().BeTrue();
            index.ChatStates().Should().ContainKey("t0a").And.ContainKey("t0b");
            WaitUntil(() => SearchAll(index, "двойники").Count == 24, 20000).Should().BeTrue();
            SearchAll(index, "изменённый").Count.Should().Be(2);
        }
        finally
        {
            src.GateKey = null;
            src.ReleaseGate(); // страховка: недержанный гейт не вешает раннер (StopAsync ждёт 5 с)
            await indexer.StopAsync(default);
        }
    }
}
