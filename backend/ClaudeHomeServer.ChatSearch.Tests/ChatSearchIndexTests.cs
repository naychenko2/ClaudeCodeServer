using System.Text.Json;
using ClaudeHomeServer.Protocol;
using ClaudeHomeServer.Services.ChatSearch;
using Microsoft.Data.Sqlite;

namespace ClaudeHomeServer.Tests.Services;

// Драйвер индекса на SQLite FTS5 (CS-2): WAL/миграции, параметризованный MATCH,
// snippet→parts, запись по content_hash и конкурентность писателя.
// Индекс — чистый сервис без хоста: TestWebApplicationFactory не нужен.
public class ChatSearchIndexTests : IDisposable
{
    private readonly string _dir;
    private readonly string _dbPath;

    public ChatSearchIndexTests()
    {
        _dir = Path.Combine(Path.GetTempPath(), "chatsearch-tests-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(_dir);
        _dbPath = Path.Combine(_dir, "chat-search", "index.db");
    }

    private ChatSearchIndex NewIndex() => new(new ConfigurationBuilder()
        .AddInMemoryCollection(new Dictionary<string, string?> { ["DataPath"] = Path.Combine(_dir, "projects.json") })
        .Build());

    public void Dispose()
    {
        try { Directory.Delete(_dir, true); } catch (IOException) { /* уже чисто */ }
    }

    private static void Upsert(ChatSearchIndex idx, string sessionId, params StoredMessage[] history) =>
        idx.UpsertChat(sessionId, sessionId, "owner-hint", null, history);

    private List<ChatSearchHit> Search(ChatSearchIndex idx, string q) =>
        idx.Search(new ChatSearchQuery { Q = q }).ToList();

    // Прямой доступ к файлу БД: проверка состояния индекса минуя API.
    private object? Scalar(string sql)
    {
        using var c = new SqliteConnection($"Data Source={_dbPath}");
        c.Open();
        using var cmd = c.CreateCommand();
        cmd.CommandText = sql;
        return cmd.ExecuteScalar();
    }

    private long Count(string table) => Convert.ToInt64(Scalar($"SELECT COUNT(*) FROM {table};")!);

    // ---------- открытие и схема ----------

    [Fact]
    public void ОткрытиеСоздаётФайлWBDDLИЛесенкуUserVersion()
    {
        using var idx = NewIndex();

        File.Exists(_dbPath).Should().BeTrue();
        Convert.ToInt32(Scalar("PRAGMA user_version;")!).Should().Be(1);
        Convert.ToInt64(Scalar(
            "SELECT COUNT(*) FROM sqlite_master WHERE name IN ('messages_meta','messages_fts','chat_state');")!)
            .Should().Be(3);
    }

    [Fact]
    public void ОткрытиеСтавитWAL_ИПовторноеОткрытиеНичегоНеМеняет()
    {
        using (var idx = NewIndex())
            Scalar("PRAGMA journal_mode;").Should().Be("wal");

        // второе открытие на живом файле: ступенька user_version не повторяется, данные не трогает
        using (var second = NewIndex())
            Upsert(second, "s1", new StoredUserMessage("первая реплика"));
        using var again = NewIndex();
        Search(again, "реплика").Should().ContainSingle();
    }

    // ---------- состав индекса: в FTS только содержимое, названий/прав нет ----------

    [Fact]
    public void ВИндексаНетНазванийИПрав_ТолькоСодержимоеИХints()
    {
        using var idx = NewIndex();
        Upsert(idx, "s1", new StoredUserMessage("видимый текст"));

        // schema FTS: ровно колонки содержимого (body, attachments) — ни title, ни прав
        var cols = new List<string>();
        using (var c = new SqliteConnection($"Data Source={_dbPath}"))
        {
            c.Open();
            using var cmd = c.CreateCommand();
            cmd.CommandText = "SELECT name FROM pragma_table_info('messages_fts');";
            using var r = cmd.ExecuteReader();
            while (r.Read()) cols.Add(r.GetString(0));
        }
        cols.Should().Equal("body", "attachments");

        // search по тексту не зависит от имени чата: здесь его вообще нет
        Search(idx, "видимый").Should().ContainSingle();
    }

    // ---------- FTS: кириллица, Unicode, префикс, операторы-разделители ----------

    [Fact]
    public void Search_КириллицаРегистронезависима_ИПрефиксПоследнегоТокенаНаходитПроизводные()
    {
        using var idx = NewIndex();
        Upsert(idx, "s1", new StoredTextMessage("Быстрый поиск настроек"));
        Upsert(idx, "s2", new StoredTextMessage("поисковая система"));

        Search(idx, "БЫСТРЫЙ").Select(h => h.SessionId).Should().Equal("s1");
        // prefix последнего токена ≥3: «поиск» находит и точную форму, и «поисковая»;
        // порядок между ними — за bm25, здесь он не проверяется (проверен в ordering-тестах)
        Search(idx, "поиск").Select(h => h.SessionId).Should().BeEquivalentTo("s1", "s2");
    }

    [Fact]
    public void Search_UnicodeAccented_ЖивётВТокене()
    {
        using var idx = NewIndex();
        Upsert(idx, "s1", new StoredTextMessage("café résumé"));

        Search(idx, "café").Should().ContainSingle();
    }

    [Fact]
    public void Search_PrefixНеРаспространяетсяНаНепоследниеТокены_ИКороткиеХвостыТочные()
    {
        using var idx = NewIndex();
        Upsert(idx, "s1", new StoredTextMessage("поиск системы"));

        // первый токен без prefix: «поисковая» не найдёт «поиск»
        Search(idx, "поисковая система").Should().BeEmpty();
        // короткий последний токен (<3) — точный, без prefix: «си» не найдёт «системы»
        Search(idx, "поиск си").Should().BeEmpty();
        Search(idx, "поиск системы").Should().ContainSingle();
    }

    [Fact]
    public void Search_ТокеныAND_ТребуютВсе()
    {
        using var idx = NewIndex();
        Upsert(idx, "s1", new StoredTextMessage("быстрый лис"));

        Search(idx, "быстрый лис").Should().ContainSingle();
        Search(idx, "быстрый кот").Should().BeEmpty();
    }

    [Theory]
    [InlineData("поиск(настроек")] // скобка — разделитель двух токенов
    [InlineData("поиск:настроек")] // двоеточие — не column-query
    [InlineData("поиск настроек")] // implicit AND
    public void Search_КавычкиСкобкиДвоеточие_КакРазделителиАНеЯзыкЗапроса(string q)
    {
        using var idx = NewIndex();
        Upsert(idx, "s1", new StoredTextMessage("поиск настроек"));

        Search(idx, q).Should().ContainSingle();
    }

    [Fact]
    public void Search_ORINEARНеСтановятсяОператорами_ТребуютСовпаденияКакСлова()
    {
        using var idx = NewIndex();
        Upsert(idx, "s1", new StoredTextMessage("поиск настроек"));

        // «OR» как оператор не работает: это токен, которого в тексте нет
        Search(idx, "поиск OR настроек").Should().BeEmpty();
        Search(idx, "NEAR поиск").Should().BeEmpty();
    }

    [Theory]
    [InlineData("")]
    [InlineData("   ")]
    [InlineData("…!?")]
    public void Search_ПустойИлиБезТокеновQ_ПустойОтвет(string q)
    {
        using var idx = NewIndex();
        Upsert(idx, "s1", new StoredTextMessage("содержание"));

        Search(idx, q).Should().BeEmpty();
    }

    [Fact]
    public void Search_ТокенИмяКолонкиFTS_НеДаётЛожныхСовпаденийПоВсемуИндексу()
    {
        using var idx = NewIndex();
        Upsert(idx, "s1", new StoredTextMessage("содержание без служебных слов"));
        Upsert(idx, "s2", new StoredTextMessage("другое содержание"));

        // без quoted-токена FTS прочитал бы «body» как column-query и дал бы все строки
        Search(idx, "body").Should().BeEmpty();
        Search(idx, "attachments").Should().BeEmpty();
    }

    [Fact]
    public void Search_ПотолокДлиныQ_ПустойОтветБезОбращения()
    {
        using var idx = NewIndex();
        Upsert(idx, "s1", new StoredTextMessage("содержание"));

        Search(idx, new string('а', ChatSearchQuery.MaxQueryLength + 1)).Should().BeEmpty();
    }

    // ---------- ranking: одна строка на чат, bm25 → recency → chatId ----------

    [Fact]
    public void Search_ОднаСтрокаНаЧат_ЛучшееСообщениеВНём()
    {
        using var idx = NewIndex();
        Upsert(idx, "s1",
            new StoredTextMessage("слово контекст"),                    // ordinal 0
            new StoredTextMessage("сабагент слова", parentToolUseId: "t"), // 1 — вне индекса
            new StoredTextMessage("слово слово слово контекст"));       // 2 — сильнее по bm25

        var hits = Search(idx, "слово");
        hits.Should().ContainSingle().Which.Ordinal.Should().Be(2);
    }

    [Fact]
    public void Search_ПриРавномBm25_СвежиеВыше_БезМеткиПослеМетких()
    {
        using var idx = NewIndex();
        Upsert(idx, "s1", new StoredTextMessage("общие слова корпуса", timestamp: 1000));
        Upsert(idx, "s2", new StoredTextMessage("общие слова корпуса", timestamp: 2000));
        Upsert(idx, "s3", new StoredTextMessage("общие слова корпуса")); // без метки — после

        Search(idx, "корпус").Select(h => h.SessionId).Should().Equal("s2", "s1", "s3");
    }

    [Fact]
    public void Search_ПриРавныхBm25ИTimestamp_ПорядокПоChatId()
    {
        using var idx = NewIndex();
        Upsert(idx, "s2", new StoredTextMessage("общие слова корпуса", timestamp: 1000));
        Upsert(idx, "s1", new StoredTextMessage("общие слова корпуса", timestamp: 1000));

        Search(idx, "корпус").Select(h => h.SessionId).Should().Equal("s1", "s2");
    }

    [Fact]
    public void Search_ПриNullTimestampЛучшейСтрокойЧатаСтановитсяМеньшийOrdinal()
    {
        using var idx = NewIndex();
        Upsert(idx, "s1",
            new StoredTextMessage("общие слова корпуса"), // ordinal 0
            new StoredTextMessage("общие слова корпуса")); // ordinal 1 — идентична по bm25

        Search(idx, "корпус").Should().ContainSingle().Which.Ordinal.Should().Be(0);
    }

    [Fact]
    public void Search_RольИзИндексаДойдётДоХита()
    {
        using var idx = NewIndex();
        Upsert(idx, "s1", new StoredUserMessage("ответ пользователя здесь"));
        Upsert(idx, "s2", new StoredErrorMessage("ошибка здесь"));

        var hits = Search(idx, "здесь");
        hits.Should().HaveCount(2);
        hits.Should().Contain(h => h.SessionId == "s1" && h.Role == ChatSearchRole.Human);
        hits.Should().Contain(h => h.SessionId == "s2" && h.Role == ChatSearchRole.Error);
    }

    [Fact]
    public void Search_SnippetРазобранВParts_БезСырыхМаркеров()
    {
        using var idx = NewIndex();
        Upsert(idx, "s1", new StoredTextMessage("контекст до поиска контекст после"));

        var parts = Search(idx, "поиска").Single().Parts;

        parts.Should().Contain(p => p.Match && p.Text.Equals("поиска", StringComparison.OrdinalIgnoreCase));
        string.Concat(parts.Select(p => p.Text)).Should().Contain("контекст");
        parts.Should().NotContain(p => p.Text.Contains('[') || p.Text.Contains(']') || p.Text.Contains('…'));
    }

    [Fact]
    public void Search_LimitОграниченПотолком50()
    {
        using var idx = NewIndex();
        for (var i = 0; i < 5; i++) Upsert(idx, $"s{i}", new StoredTextMessage("общее слово корпуса"));

        idx.Search(new ChatSearchQuery { Q = "корпуса", Limit = 3 }).Should().HaveCount(3);
        idx.Search(new ChatSearchQuery { Q = "корпуса", Limit = 1000 }).Should().HaveCount(5);
    }

    // ---------- запись: no-op по хешу, переспись по правке, diff по составу ----------

    [Fact]
    public void ПовторныйUpsert_ТотЖеСодержимое_NoOpБезПерезаписи()
    {
        using var idx = NewIndex();
        var history = new StoredMessage[] { new StoredUserMessage("реплика"), new StoredTextMessage("ответ") };

        var first = idx.UpsertChat("s1", "s1", null, null, history);
        var second = idx.UpsertChat("s1", "s1", null, null, history);

        first.NoOp.Should().BeFalse();
        first.Indexed.Should().Be(2);
        second.NoOp.Should().BeTrue();
        second.Indexed.Should().Be(0);
        Count("messages_meta").Should().Be(2);
    }

    [Fact]
    public void LateEdit_ПриНеизменномЧислеЗаписей_ПерезаписываетСтроку()
    {
        using var idx = NewIndex();
        Upsert(idx, "s1", new StoredTextMessage("текст до правки"));

        var outcome = idx.UpsertChat("s1", "s1", null, null, [new StoredTextMessage("текст после правки")]);

        // тот же count, другой content_hash — не no-op: строка пересписана
        outcome.NoOp.Should().BeFalse();
        Search(idx, "правки").Should().ContainSingle();
        Search(idx, "до").Should().BeEmpty();
        Count("messages_meta").Should().Be(1);
    }

    [Fact]
    public void ChangeOfHistory_ИсчезнувшиеЗаписиУходятИзИндекса_НовыеПриходят()
    {
        using var idx = NewIndex();
        Upsert(idx, "s1", new StoredTextMessage("старый хвост"), new StoredTextMessage("общее"));

        idx.UpsertChat("s1", "s1", null, null, [new StoredTextMessage("общее"), new StoredTextMessage("новый хвост")]);

        Search(idx, "старый").Should().BeEmpty();
        Search(idx, "новый").Should().ContainSingle();
        Count("messages_meta").Should().Be(2);
    }

    [Fact]
    public void ПустаяИстория_ВычищаетСтарыеСтрокиЧата()
    {
        using var idx = NewIndex();
        Upsert(idx, "s1", new StoredTextMessage("было содержание"));

        var outcome = idx.UpsertChat("s1", "s1", null, null, []);

        outcome.NoOp.Should().BeFalse();
        Count("messages_meta").Should().Be(0);
        Count("messages_fts").Should().Be(0);
        Search(idx, "содержание").Should().BeEmpty();
    }

    [Fact]
    public void DeleteChat_УдаляетСтрокиТолькоЭтогоSessionId_ДвойникСОбщимКлючомЖивёт()
    {
        using var idx = NewIndex();
        // resume-двойники: общий historyKey «hk», разные sessionId
        idx.UpsertChat("s1", "hk", null, null, [new StoredTextMessage("общая история")]);
        idx.UpsertChat("s2", "hk", null, null, [new StoredTextMessage("общая история")]);

        idx.DeleteChat("s1");

        Count("messages_meta").Should().Be(1);
        Search(idx, "история").Should().ContainSingle().Which.SessionId.Should().Be("s2");
        Count("chat_state").Should().Be(1);
    }

    [Fact]
    public void НебезопасныеКлючи_ОтказываютДоЗаписи()
    {
        using var idx = NewIndex();

        var act = () => idx.UpsertChat("s 1", "s 1", null, null, [new StoredTextMessage("текст")]);
        act.Should().Throw<ArgumentException>();
        var act2 = () => idx.DeleteChat("a/b");
        act2.Should().Throw<ArgumentException>();
        Count("messages_meta").Should().Be(0);
    }

    // ---------- конкурентность и атомарность ----------

    [Fact]
    public void ParallelUpsert_ОднаЦелаяВерсия()
    {
        using var idx = NewIndex();
        var history = new StoredMessage[40];
        for (var i = 0; i < 40; i++) history[i] = new StoredTextMessage($"запись корпуса {i}");

        var results = new ChatIndexOutcome[2];
        Parallel.Invoke(
            () => results[0] = idx.UpsertChat("s1", "s1", "owner", null, history),
            () => results[1] = idx.UpsertChat("s1", "s1", "owner", null, history));

        // ровно один проход записал, второй увидел тот же content_hash и ничего не тронул;
        // без лока по пути и одной транзакции здесь два partial-записи или исключение UNIQUE
        results.Count(r => !r.NoOp).Should().Be(1);
        results.Sum(r => r.Indexed).Should().Be(40);
        Count("messages_meta").Should().Be(40);
        Count("messages_fts").Should().Be(40);
        Search(idx, "корпус").Should().ContainSingle();
    }

    [Fact]
    public void СбойВТранзакции_ВозвращаетОшибку_БезЧастичнойЗаписи()
    {
        using var idx = NewIndex();
        // два ExtractedMessage с одним ordinal — UNIQUE по (session_id, ordinal) рвёт
        // транзакцию на середине: вставка второй строки падает после первой
        var broken = new[]
        {
            new ExtractedMessage(0, ChatSearchRole.Assistant, null, "первая строка", null, "h0"),
            new ExtractedMessage(0, ChatSearchRole.Assistant, null, "вторая строка", null, "h1"),
        };

        var act = () => idx.UpsertExtracted("s1", "s1", null, null, broken);

        act.Should().Throw<SqliteException>();
        Count("messages_meta").Should().Be(0);
        Count("messages_fts").Should().Be(0);
        Search(idx, "строка").Should().BeEmpty();
    }

    [Fact]
    public void ChatStateФиксируетШтампИХешСодержимого_ДляДешногоПропускаReconcile()
    {
        using var idx = NewIndex();
        var stamp = new ChatHistoryStamp(new DateTimeOffset(2026, 12, 1, 0, 0, 0, TimeSpan.Zero), 1234);

        idx.UpsertChat("s1", "s1", null, null, [new StoredTextMessage("содержание")], stamp);

        Convert.ToInt64(Scalar("SELECT mtime_ms FROM chat_state WHERE session_id='s1';")!)
            .Should().Be(stamp.LastWriteUtc!.Value.ToUnixTimeMilliseconds());
        Convert.ToInt64(Scalar("SELECT length_bytes FROM chat_state WHERE session_id='s1';")!).Should().Be(1234);
        Convert.ToInt64(Scalar("SELECT indexed_count FROM chat_state WHERE session_id='s1';")!).Should().Be(1);
    }
}
