using System.Diagnostics;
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
        idx.Search(new ChatSearchQuery { Q = q }).Hits.ToList();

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

        idx.Search(new ChatSearchQuery { Q = "корпуса", Limit = 3 }).Hits.Should().HaveCount(3);
        idx.Search(new ChatSearchQuery { Q = "корпуса", Limit = 1000 }).Hits.Should().HaveCount(5);
    }

    // ---------- доработка R-CS-2: потолок кандидатов и snippet только у выдачи ----------

    [Fact]
    public void Search_SnippetСчитаетсяРовноДляВыданныхСтрок_НеДляВсехСовпадений()
    {
        using var idx = NewIndex();
        // 10 чатов × 3 совпавшие строки: 30 совпадений, 10 победителей чатов, выдача — 4.
        // До разделения этапов snippet считался все 30; теперь — ровно 4 вычисления.
        for (var i = 0; i < 10; i++)
            Upsert(idx, $"s{i}",
                new StoredTextMessage("общее слово корпуса раз"),
                new StoredTextMessage("общее слово корпуса два"),
                new StoredTextMessage("общее слово корпуса три"));

        var res = idx.Search(new ChatSearchQuery { Q = "корпуса", Limit = 4 });

        res.Hits.Should().HaveCount(4);
        idx.SnippetComputations.Should().Be(4);
        // snippet есть у каждой выданной строки — второй этап не обронил её без parts —
        // и он с подсветкой: без MATCH во втором запросе snippet() отдаёт текст без маркеров,
        // ParseSnippet разбирает его в parts с Match=false — непустые, но UI без подсветки.
        res.Hits.Should().OnlyContain(h => h.Parts.Count > 0 && h.Parts.Any(p => p.Match));
    }

    [Fact]
    public void Search_Полнота_усечена_limit_или_потолком_false_всё_влезло_true()
    {
        using var idx = NewIndex();
        for (var i = 0; i < 10; i++) Upsert(idx, $"s{i}", new StoredTextMessage("общее слово корпуса"));

        // limit=4, overfetch=0: cap=4 — упёрлись и в limit, и в потолок → усечение честное.
        idx.Search(new ChatSearchQuery { Q = "корпуса", Limit = 4, CandidateOverfetch = 0 })
            .Complete.Should().BeFalse();
        // limit=4, overfetch=6: победителей (10) больше limit (4) — страница усечена, хотя
        // потолок (10) не превышен. Здесь старая формула «count < cap» совпадала с новой
        // (count == cap == 10), поэтому различающий кейс — следующий.
        idx.Search(new ChatSearchQuery { Q = "корпуса", Limit = 4, CandidateOverfetch = 6 })
            .Complete.Should().BeFalse();
        // limit=9, overfetch=3: победителей (10) больше limit (9), но строго меньше потолка
        // (12) — страница усечена, потолок не достигнут. Именно здесь старая формула
        // «count < cap» врала true и теряла хвост под видом полного ответа (M1).
        idx.Search(new ChatSearchQuery { Q = "корпуса", Limit = 9, CandidateOverfetch = 3 })
            .Complete.Should().BeFalse();
        // limit=10, overfetch=5: все победители (10) влезли и в страницу, и под потолок (15) — полный ответ.
        idx.Search(new ChatSearchQuery { Q = "корпуса", Limit = 10, CandidateOverfetch = 5 })
            .Complete.Should().BeTrue();
    }

    [Fact]
    public void Search_КандидатовБольшеLimitНоПодПотолом_CompleteFalse_ХвостДостаётсяСледующимиСтраницами()
    {
        using var idx = NewIndex();
        // тот же порядок выдачи, что без правки: 5 чатов, limit=2, overfetch=5 → cap=7.
        for (var i = 0; i < 5; i++) Upsert(idx, $"s{i}", new StoredTextMessage("общее слово корпуса", timestamp: 1000 + i));

        // Все 5 победителей под потолком (7), но страница (2) их не вмещает: первый ответ
        // уже неполный (M1), хвост достаётся продолжением по OFFSET без пересечения.
        var page1 = idx.Search(new ChatSearchQuery { Q = "корпуса", Limit = 2, CandidateOverfetch = 5 });
        page1.Hits.Select(h => h.SessionId).Should().Equal("s4", "s3");
        page1.Complete.Should().BeFalse("за страницей есть ещё кандидаты");

        var page2 = idx.Search(new ChatSearchQuery { Q = "корпуса", Limit = 2, CandidateOverfetch = 5, Offset = 2 });
        page2.Hits.Select(h => h.SessionId).Should().Equal("s2", "s1");
        page2.Complete.Should().BeFalse();

        var page3 = idx.Search(new ChatSearchQuery { Q = "корпуса", Limit = 2, CandidateOverfetch = 5, Offset = 4 });
        page3.Hits.Select(h => h.SessionId).Should().Equal("s0");
        page3.Complete.Should().BeTrue("последняя страница отдала всё, что осталось");

        // snippet() посчитан только по выдаче трёх страниц — 2 + 2 + 1, не по всем совпадениям.
        idx.SnippetComputations.Should().Be(5);
    }

    [Fact]
    public void Search_ТриЧатаLimitОдин_СтраницыИдутДоПолнотыБезПотерь()
    {
        using var idx = NewIndex();
        for (var i = 0; i < 3; i++) Upsert(idx, $"s{i}", new StoredTextMessage("общее слово корпуса"));

        // Ровно проба M1: взято (1) меньше кандидатов (3) → не пустой курсор, Complete=false;
        // последняя страница отдаёт остаток и только она объявляет полноту.
        var first = idx.Search(new ChatSearchQuery { Q = "корпуса", Limit = 1 });
        first.Hits.Should().ContainSingle();
        first.Complete.Should().BeFalse();

        var second = idx.Search(new ChatSearchQuery { Q = "корпуса", Limit = 1, Offset = 1 });
        second.Hits.Should().ContainSingle();
        second.Complete.Should().BeFalse();

        var third = idx.Search(new ChatSearchQuery { Q = "корпуса", Limit = 1, Offset = 2 });
        third.Hits.Should().ContainSingle();
        third.Complete.Should().BeTrue();

        new[] { first, second, third }.SelectMany(r => r.Hits).Select(h => h.SessionId)
            .Should().OnlyHaveUniqueItems().And.BeEquivalentTo("s0", "s1", "s2");
    }

    // Корпус пишется прямым SQL пакетами multi-VALUES: тот же состав индекса (rowid
    // общий у meta и FTS), но на порядок дешевле — через UpsertExtracted 132 тыс.
    // записей стоят ~44 с на повторной prepare каждого оператора (замерено).
    private void LoadSyntheticCorpus(int chats, int perChat)
    {
        using var c = new SqliteConnection($"Data Source={_dbPath}");
        c.Open();
        using (var tx = c.CreateCommand()) { tx.CommandText = "BEGIN IMMEDIATE;"; tx.ExecuteNonQuery(); }
        try
        {
            const int batch = 500; // 900 параметров — под пределом SQLite (~32k)
            var total = (long)chats * perChat;
            for (long start = 1; start <= total; start += batch)
            {
                var end = Math.Min(start + batch - 1, total);
                var rows = new List<string>((int)(end - start + 1));
                var ftsRows = new List<string>(rows.Capacity);
                for (var id = start; id <= end; id++)
                {
                    var chat = (int)((id - 1) / perChat);
                    var ord = (int)((id - 1) % perChat);
                    var body = ord % 3 == 0
                        ? $"задача по чату {chat} запись {ord}: решение и разбор"
                        : $"фоновый текст чата {chat} запись {ord} без частого слова";
                    rows.Add($"({id}, 'c{chat}', 'c{chat}', {ord}, 'human', NULL, NULL, NULL, 'h{ord}')");
                    ftsRows.Add($"({id}, '{body}', NULL)");
                }
                using var ins = c.CreateCommand();
                ins.CommandText =
                    "INSERT INTO messages_meta(id, session_id, history_key, ordinal, role, ts, owner_hint, project_hint, content_hash) VALUES " +
                    string.Join(", ", rows) + ";";
                ins.ExecuteNonQuery();
                ins.CommandText = "INSERT INTO messages_fts(rowid, body, attachments) VALUES " + string.Join(", ", ftsRows) + ";";
                ins.ExecuteNonQuery();
            }
            using var cm = c.CreateCommand(); cm.CommandText = "COMMIT;"; cm.ExecuteNonQuery();
        }
        catch
        {
            using var rb = c.CreateCommand(); rb.CommandText = "ROLLBACK;"; rb.ExecuteNonQuery();
            throw;
        }
    }

    [Fact, Trait("Category", "Slow")]
    public void Search_ЧастыйТерминНаКорпусе132Тысяч_ПовторныйПоискВБюджете1500мс_SnippetНеБольшеLimit()
    {
        using var idx = NewIndex();
        // Синтетический корпус того же объёма, что реальный (I6: ~132 тыс. записей):
        // 1320 чатов × 100 записей, «задача» — в каждой третьей (~44 тыс. совпадений,
        // как в замере Глеба). Ранжирование — rank-only с потолком, snippet — по rowid.
        LoadSyntheticCorpus(1320, 100);
        Count("messages_fts").Should().Be(132_000);

        // Прогрев: первый поиск платит JIT и холодными страницами корпуса — он не мерится.
        // Мерится повторный поиск: его стоимость машинонезависима — жёсткая стена по
        // холодному первому проходу краснеет на медленном раннере CI, хотя код в бюджете.
        idx.Search(new ChatSearchQuery { Q = "задача", Limit = 20 });
        var snippetsBefore = idx.SnippetComputations;

        var sw = Stopwatch.StartNew();
        var res = idx.Search(new ChatSearchQuery { Q = "задача", Limit = 20 });
        sw.Stop();

        res.Hits.Should().HaveCount(20);
        // 1320 победителей > cap=40 — усечение честное; snippet — ровно по числу выдачи
        // повторного поиска (прогрев тоже считает свои 20 — берём разницу).
        res.Complete.Should().BeFalse();
        (idx.SnippetComputations - snippetsBefore).Should().Be(20);

        // Бюджет разреза: потолок для повторного поиска — тёплый замер на 2 ядрах 198 мс
        // (стоимость поиска однопоточная: число ядер на неё не влияет), значит он выполним
        // на 2-ядерном CI-раннере — но ловит старый порядок: snippet по всем 44 тыс.
        // совпадений стоил ~2,2 с (замер Глеба: 44 136 совпадений со snippet против 208 мс без).
        sw.ElapsedMilliseconds.Should().BeLessThanOrEqualTo(1500);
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

    // ---------- хвосты ревью CS-2 (R-CS-2): закрыты в CS-3 ----------

    [Fact]
    public void Search_ВесРоли_ЧеловекВышеАгентаИОшибки_ПриПрочихРавных()
    {
        using var idx = NewIndex();
        // Тот же текст и та же метка времени в трёх чатах: без веса роли порядок был бы
        // по chatId (s1, s2, s3). С весом — human (штраф 0) → assistant (1.0) → error (5.0).
        idx.UpsertChat("s3", "s3", null, null, [new StoredUserMessage("общие слова корпуса", timestamp: 1000)]);
        idx.UpsertChat("s1", "s1", null, null, [new StoredTextMessage("общие слова корпуса", timestamp: 1000)]);
        idx.UpsertChat("s2", "s2", null, null, [new StoredErrorMessage("общие слова корпуса") { Timestamp = 1000 }]);

        Search(idx, "корпуса").Select(h => h.SessionId).Should().Equal("s3", "s1", "s2");
    }

    [Fact]
    public void Search_HintsСужаютКандидатов_РавнымЗначениям_БезHintsВесьИндекс()
    {
        using var idx = NewIndex();
        idx.UpsertChat("s1", "s1", "owner-a", "proj-1", [new StoredTextMessage("общие слова корпуса")]);
        idx.UpsertChat("s2", "s2", "owner-b", "proj-2", [new StoredTextMessage("общие слова корпуса")]);

        // owner_hint: только строки с равным значением; project_hint — тем же параметром.
        idx.Search(new ChatSearchQuery { Q = "корпуса", OwnerHint = "owner-a" })
            .Hits.Select(h => h.SessionId).Should().Equal("s1");
        idx.Search(new ChatSearchQuery { Q = "корпуса", ProjectHint = "proj-2" })
            .Hits.Select(h => h.SessionId).Should().Equal("s2");
        // Hint без строк — пустая выдача, а не «весь индекс без фильтра».
        idx.Search(new ChatSearchQuery { Q = "корпуса", OwnerHint = "nobody" }).Hits.Should().BeEmpty();
        // Без hints — весь индекс (сокращение опционально).
        idx.Search(new ChatSearchQuery { Q = "корпуса" }).Hits.Should().HaveCount(2);
    }

    [Fact]
    public void Search_СрезКандидатовВСQL_ПервыйЭтапЧитаетНеБольшеПотолка_СниппетыРовноПоВыдаче()
    {
        using var idx = NewIndex();
        // 6 чатов одного текста; cap = limit+overfetch = 2+3 = 5. Инвариант LIMIT'а
        // меряется прямо: первый этап прочитал ровно потолок (5), а не всех победителей (6).
        // Снятие «LIMIT @cap» из SQL краснит счётчик строк ранжирования — это и есть
        // мутационное покрытие LIMIT (хвост R-CS-2 №6).
        for (var i = 0; i < 6; i++) Upsert(idx, $"s{i}", new StoredTextMessage("общие слова корпуса", timestamp: 1000 + i));

        var res = idx.Search(new ChatSearchQuery { Q = "корпуса", Limit = 2, CandidateOverfetch = 3 });

        idx.RankRowsRead.Should().Be(5);
        res.Hits.Should().HaveCount(2);
        res.Complete.Should().BeFalse("победителей (6) больше потолка (5) — усечение честное");
        idx.SnippetComputations.Should().Be(2);
    }

    [Fact]
    public async Task КонкурентныйUpsertМеждуЭтапамиПоиска_ХитыВсегдаСоСниппетами()
    {
        using var idx = NewIndex();
        // s1 — большой чат: его переспись (delete+insert 200 строк) занимает заметное
        // окно. Писатель пересписывает s1 непрерывно (варианты A/B — разный content_hash,
        // no-op никогда), читатель ищет по всему корпусу. Без общей транзакции двух чтений
        // stage 2 попадает в середину пересписи: rowid'ы выдачи уже чужие → хит с пустыми
        // Parts. С DEFERRED-транзакцией чтения видят один снимок.
        var baseHistory = new StoredMessage[200];
        for (var i = 0; i < 200; i++) baseHistory[i] = new StoredTextMessage($"запись корпуса {i} совпала");
        var variantA = (StoredMessage[])baseHistory.Clone();
        variantA[199] = new StoredTextMessage("запись корпуса 199 совпала вариант A");
        var variantB = (StoredMessage[])baseHistory.Clone();
        variantB[199] = new StoredTextMessage("запись корпуса 199 совпала вариант B");
        idx.UpsertChat("s1", "s1", null, null, baseHistory);
        for (var i = 0; i < 40; i++) Upsert(idx, $"s{i + 2}", new StoredTextMessage($"другая запись корпуса {i} совпала"));

        var stop = 0;
        var writer = Task.Run(() =>
        {
            while (Volatile.Read(ref stop) == 0)
            {
                idx.UpsertChat("s1", "s1", null, null, variantA);
                idx.UpsertChat("s1", "s1", null, null, variantB);
            }
        });

        var emptyParts = 0;
        for (var i = 0; i < 300; i++)
        {
            var res = idx.Search(new ChatSearchQuery { Q = "совпала", Limit = 10 });
            if (res.Hits.Any(h => h.Parts.Count == 0)) emptyParts++;
        }
        Volatile.Write(ref stop, 1);
        await writer;

        emptyParts.Should().Be(0);
    }

    [Fact]
    public void ДваИнстансаОдногоФайла_НеПишутОдновременно_ОдинПисательНаПути()
    {
        // Лок по полному пути (статический реестр), а не по экземпляру: два инстанса
        // на одном файле не пишут параллельно. Без реестра здесь два partial-записи
        // или SqliteException UNIQUE.
        var history = new StoredMessage[40];
        for (var i = 0; i < 40; i++) history[i] = new StoredTextMessage($"запись корпуса {i}");

        using var a = NewIndex();
        using var b = NewIndex();

        var failures = new Exception?[2];
        Parallel.Invoke(
            () => { try { a.UpsertChat("s1", "s1", null, null, history); } catch (Exception ex) { failures[0] = ex; } },
            () => { try { b.UpsertChat("s1", "s1", null, null, history); } catch (Exception ex) { failures[1] = ex; } });

        failures.Should().AllSatisfy(f => f.Should().BeNull());
        Count("messages_meta").Should().Be(40);
        Search(a, "корпус").Should().ContainSingle();
    }

    [Fact]
    public void ПустаяИсторияФиксируетСостояниеЧата_ДляДешногоПропускаReconcile()
    {
        using var idx = NewIndex();
        var stamp = new ChatHistoryStamp(new DateTimeOffset(2026, 12, 1, 0, 0, 0, TimeSpan.Zero), 512);
        idx.UpsertChat("s1", "s1", null, null, [new StoredTextMessage("было содержание")], stamp);

        // Пустой чат (файла истории нет): индексер пишет ту же пустую историю — строки
        // вычищены, состояние зафиксировано (mtime=null, count=0). По нему следующий
        // reconcile пройдёт дешёвой веткой, а не перечитает чат каждый тик.
        idx.UpsertChat("s1", "s1", null, null, []);

        var st = idx.ChatStates()["s1"];
        st.MtimeMs.Should().BeNull();
        st.LengthBytes.Should().BeNull();
        st.IndexedCount.Should().Be(0);
        st.LastError.Should().BeNull();
    }

    [Fact]
    public void MarkIndexErrorФиксируетОтказ_ИHasIndexErrorsОтвечаетЧестно()
    {
        using var idx = NewIndex();
        idx.UpsertChat("s1", "s1", null, null, [new StoredTextMessage("содержание")]);
        idx.HasIndexErrors().Should().BeFalse();

        idx.MarkIndexError("s2", "s2", "чтение истории дало пустой список при непустом файле");
        idx.HasIndexErrors().Should().BeTrue();
        idx.ChatStates()["s2"].LastError.Should().Be("чтение истории дало пустой список при непустом файле");
        idx.ChatStates()["s1"].LastError.Should().BeNull();

        // Успешная переспись снимает отказ (тот же путь UpsertChat: lastError=null).
        idx.UpsertChat("s2", "s2", null, null, [new StoredTextMessage("содержание снова")]);
        idx.ChatStates()["s2"].LastError.Should().BeNull();
        idx.HasIndexErrors().Should().BeFalse();
    }

    [Fact]
    public void MarkIndexErrorПишетДостоверныйHistoryKey_ДляНовогоИРанееЗаписанногоЧата()
    {
        using var idx = NewIndex();

        // Ранее записанный чат: отказ не трогает его настоящий ключ (ON CONFLICT правит
        // только last_error).
        idx.UpsertChat("s1", "cs1", null, null, [new StoredTextMessage("содержание")]);
        idx.MarkIndexError("s1", "cs1", "отказ чтения");
        idx.ChatStates()["s1"].HistoryKey.Should().Be("cs1");

        // Новый отказанный чат: ключ в состоянии — тот, под которым чат читали, а не
        // session_id (R-CS-3 minor 4: VALUES(@sid, @sid) писал id вместо ключа).
        idx.MarkIndexError("s2", "cs2", "чтение истории дало пустой список при непустом файле");
        var st = idx.ChatStates()["s2"];
        st.HistoryKey.Should().Be("cs2");
        st.LastError.Should().Be("чтение истории дало пустой список при непустом файле");
        idx.HasIndexErrors().Should().BeTrue();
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
