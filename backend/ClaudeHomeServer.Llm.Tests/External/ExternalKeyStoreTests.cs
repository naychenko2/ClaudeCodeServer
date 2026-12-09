using System.Text.Json;
using ClaudeHomeServer.Services.Llm.External;
using Microsoft.Extensions.Logging.Abstractions;

namespace ClaudeHomeServer.Tests.External;

// Стор ключей площадок внешнего фасада (карточка Ф2, разрез a705a20b §6): формат ключа,
// проверка по id + FixedTimeEquals, мягкий отзыв, троттл lastUsedAt на диск (критерий c5),
// гонки выдачи/отзыва под одним замком (критерии c2/c3) и откат памяти при сбое записи.
public sealed class ExternalKeyStoreTests : IDisposable
{
    private readonly string _dir;

    // Формат ключа из карточки Ф2: ccsk_<id:8 base32>_<32 байта base64url>.
    private static readonly System.Text.RegularExpressions.Regex KeyFormat =
        new(@"^ccsk_[a-z2-7]{8}_[A-Za-z0-9_-]{43}$");

    // keys.json пишется в camelCase (JsonOpts стора) — тест читает его по тому же правилу.
    private static readonly JsonSerializerOptions ReadOpts = new() { PropertyNameCaseInsensitive = true };

    public ExternalKeyStoreTests()
    {
        _dir = Path.Combine(Path.GetTempPath(), "ext_keys_" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(_dir);
    }

    public void Dispose() => Directory.Delete(_dir, recursive: true);

    private string KeysPath => Path.Combine(_dir, "external-llm", "keys.json");

    private ExternalKeyStore CreateStore(TimeProvider? time = null) =>
        new(_dir, NullLogger<ExternalKeyStore>.Instance, time);

    // ─── Формат ключа и состав файла ────────────────────────────────────────────────

    [Fact]
    public void Issue_KeyMatchesFormat_SecretOnlyInResponse()
    {
        var store = CreateStore();
        var issued = store.Issue("Площадка А", "admin", ["qwen3.8-27b"], 1_000_000, 50_000, "заметка");

        issued.FullKey.Should().MatchRegex(KeyFormat);
        issued.Key.Id.Should().HaveLength(ExternalKeyStore.KeyIdChars);
        issued.Key.Name.Should().Be("Площадка А");
        // Префикс — метка «ccsk_<id>», а не часть секрета (хвост ревью Ф2, п.1).
        issued.Key.Prefix.Should().Be($"ccsk_{issued.Key.Id}");
        issued.Key.Hash.Should().HaveLength(64); // SHA-256 hex
        issued.Key.MonthlyTokenLimit.Should().Be(1_000_000);
        issued.Key.DailyTokenLimit.Should().Be(50_000);
        issued.Key.AllowedModels.Should().Equal("qwen3.8-27b");

        // Секрет в файле не живёт: ни целиком, ни по частям — только хеш и метка-префикс
        // «ccsk_<id>» (часть секрета в префикс больше не входит, хвост ревью Ф2, п.1).
        var json = File.ReadAllText(KeysPath);
        json.Should().Contain(issued.Key.Hash);
        json.Should().NotContain(issued.FullKey);
        json.Should().NotContain(issued.FullKey.Split('_', 3)[2]);
    }

    [Fact]
    public void Issue_EmptyNameOrNegativeLimits_Rejected()
    {
        var store = CreateStore();
        var act = () => store.Issue("  ", null, null, null, null, null);
        act.Should().Throw<InvalidOperationException>();
        act = () => store.Issue("ок", null, null, -1, null, null);
        act.Should().Throw<InvalidOperationException>();
        store.List().Should().BeEmpty();
    }

    [Fact]
    public void Store_Restart_ReadsKeysJson()
    {
        var issued = CreateStore().Issue("persist", null, null, null, null, null);
        var reopened = CreateStore();
        reopened.List().Should().ContainSingle(k => k.Id == issued.Key.Id);
        reopened.Authenticate(issued.FullKey).Should().NotBeNull();
    }

    [Fact]
    public void Load_CorruptKeysJson_MovedAsideNotOverwritten()
    {
        // Хвост ревью Ф2, п.2: чтение через JsonFileStore.Load — целиком битый файл
        // уносится в .corrupt-*.bak, а не затирается следующим Save безвозвратно.
        Directory.CreateDirectory(Path.Combine(_dir, "external-llm"));
        File.WriteAllText(KeysPath, "{ это не json");

        var store = CreateStore();
        store.List().Should().BeEmpty(); // старт без ключей, без исключения наружу

        var dir = Path.Combine(_dir, "external-llm");
        Directory.GetFiles(dir, "keys.json.corrupt-*.bak").Should().NotBeEmpty();
        File.Exists(KeysPath).Should().BeFalse();
    }

    [Fact]
    public void Load_PartiallyCorruptKeysJson_SurvivorsLoadedWithPartialBackup()
    {
        // Битая запись стоит только себя: уцелевшие поднимаются, файл остаётся на месте,
        // полный исходник копируется рядом (.partial-*.bak) — иначе первый же Save
        // затёр бы пропущенные записи безвозвратно.
        Directory.CreateDirectory(Path.Combine(_dir, "external-llm"));
        File.WriteAllText(KeysPath, """
            [ { "id": "битый", "createdAt": "не дата" }, { "id": "живой", "createdAt": "2026-01-01T00:00:00Z" } ]
            """);

        var store = CreateStore();
        store.List().Should().ContainSingle(k => k.Id == "живой");

        File.Exists(KeysPath).Should().BeTrue();
        Directory.GetFiles(Path.Combine(_dir, "external-llm"), "keys.json.partial-*.bak").Should().NotBeEmpty();
    }

    // ─── Проверка ключа ─────────────────────────────────────────────────────────────

    [Fact]
    public void Authenticate_ValidKeyPasses_UnknownIdOrWrongSecretRejected()
    {
        var store = CreateStore();
        var issued = store.Issue("площадка", null, null, null, null, null);

        store.Authenticate(issued.FullKey)!.Id.Should().Be(issued.Key.Id);

        var secret = issued.FullKey.Split('_', 3)[2];
        var wrongSecret = secret[..^1] + (secret[^1] == 'A' ? 'B' : 'A');
        store.Authenticate($"ccsk_{issued.Key.Id}_{wrongSecret}").Should().BeNull();
        store.Authenticate($"ccsk_aaaaaaaa_{secret}").Should().BeNull(); // неизвестный id
        store.Authenticate("мусор").Should().BeNull();
        store.Authenticate("ccsk_" + issued.Key.Id).Should().BeNull(); // без секрета
        store.Authenticate(null).Should().BeNull();
    }

    // ─── Мягкий отзыв ───────────────────────────────────────────────────────────────

    [Fact]
    public void Revoke_SoftTombstone_And_Idempotent()
    {
        var store = CreateStore();
        var issued = store.Issue("под отзыв", null, null, null, null, null);

        store.Revoke(issued.Key.Id, "admin").Should().BeTrue();
        store.Revoke(issued.Key.Id, "admin").Should().BeTrue(); // повтор — идемпотентен
        store.Revoke("нет-такого", null).Should().BeFalse();

        // Запись осталась (надгробие), но проверка ключом мертва — сразу, кэша нет.
        var record = store.List().Single(k => k.Id == issued.Key.Id);
        record.RevokedAt.Should().NotBeNull();
        record.RevokedBy.Should().Be("admin");
        store.Authenticate(issued.FullKey).Should().BeNull();

        // Надгробие доехало до диска.
        File.ReadAllText(KeysPath).Should().Contain(issued.Key.Id);
    }

    // ─── Троттл lastUsedAt на диск (критерий c5) ────────────────────────────────────

    [Fact]
    public void LastUsedAt_FiveChecksInTenSeconds_OneDiskWrite()
    {
        var time = new MutableTime(new DateTimeOffset(2026, 12, 9, 12, 0, 0, TimeSpan.Zero));
        var store = CreateStore(time);
        var issued = store.Issue("троттл", null, null, null, null, null);
        var writesAfterIssue = store.DiskWrites;

        // 5 проверок за 10 секунд (по 2 с между ними) — ровно одна запись на диск.
        for (var i = 0; i < 5; i++)
        {
            time.Advance(TimeSpan.FromSeconds(2));
            store.Authenticate(issued.FullKey).Should().NotBeNull();
        }
        (store.DiskWrites - writesAfterIssue).Should().Be(1);

        // В памяти lastUsedAt свежий (последняя проверка), на диске — снимок первой.
        store.List().Single().LastUsedAt.Should().Be(time.Now.UtcDateTime);

        // Минута прошла — отметка доехала снова.
        time.Advance(TimeSpan.FromSeconds(61));
        store.Authenticate(issued.FullKey);
        (store.DiskWrites - writesAfterIssue).Should().Be(2);
    }

    [Fact]
    public void LastUsedAt_WriteFailure_DoesNotBlockRetryWithinInterval()
    {
        // Хвост ревью Ф2, п.3: метка троттла ставится ПОСЛЕ успешной записи. Раньше
        // сбой записи lastUsedAt блокировал повтор на целый интервал — один
        // transient-сбой замораживал отметку на минуту.
        var time = new MutableTime(new DateTimeOffset(2026, 12, 9, 12, 0, 0, TimeSpan.Zero));
        var store = CreateStore(time);
        var issued = store.Issue("троттл-сбой", null, null, null, null, null);
        var writesAfterIssue = store.DiskWrites;

        // keys.json — КАТАЛОГ: запись на диск проваливается (File.Move поверх каталога).
        File.Delete(KeysPath);
        Directory.CreateDirectory(KeysPath);
        store.Authenticate(issued.FullKey).Should().NotBeNull(); // проверка ключа от сбоя не зависит
        (store.DiskWrites - writesAfterIssue).Should().Be(0);

        // Файл восстановлен, ТА ЖЕ минута: повтор пишется — сбой метку не поставил.
        Directory.Delete(KeysPath);
        store.Authenticate(issued.FullKey).Should().NotBeNull();
        (store.DiskWrites - writesAfterIssue).Should().Be(1);
    }

    // ─── Правка лимитов ─────────────────────────────────────────────────────────────

    [Fact]
    public void UpdateLimits_ChangesAndClearsLimits()
    {
        var store = CreateStore();
        var issued = store.Issue("лимиты", null, null, 100, 10, null);

        // Clear — явный null, снять потолок; Set(200) — поставить.
        store.UpdateLimits(issued.Key.Id, QuotaPatch.Set(200), QuotaPatch.Clear()).Should().BeTrue();
        var record = store.List().Single();
        record.MonthlyTokenLimit.Should().Be(200);
        record.DailyTokenLimit.Should().BeNull();

        // Unspecified — поле не прислано (хвост ревью Ф2, п.5): значение НЕ меняется.
        store.UpdateLimits(issued.Key.Id, QuotaPatch.Unspecified, QuotaPatch.Unspecified).Should().BeTrue();
        record = store.List().Single();
        record.MonthlyTokenLimit.Should().Be(200);
        record.DailyTokenLimit.Should().BeNull();

        // Только месячная квота — суточная (снятый потолок) остаётся снятой, а не «не менялась».
        store.UpdateLimits(issued.Key.Id, QuotaPatch.Set(300), QuotaPatch.Unspecified).Should().BeTrue();
        record = store.List().Single();
        record.MonthlyTokenLimit.Should().Be(300);
        record.DailyTokenLimit.Should().BeNull();

        // Clear в месячной + Set в суточной.
        store.UpdateLimits(issued.Key.Id, QuotaPatch.Clear(), QuotaPatch.Set(7)).Should().BeTrue();
        record = store.List().Single();
        record.MonthlyTokenLimit.Should().BeNull();
        record.DailyTokenLimit.Should().Be(7);

        store.UpdateLimits("нет-такого", QuotaPatch.Set(1), QuotaPatch.Set(1)).Should().BeFalse();
        var act = () => store.UpdateLimits(issued.Key.Id, QuotaPatch.Set(-5), QuotaPatch.Unspecified);
        act.Should().Throw<InvalidOperationException>();
        act = () => store.UpdateLimits(issued.Key.Id, QuotaPatch.Unspecified, QuotaPatch.Set(-5));
        act.Should().Throw<InvalidOperationException>();
    }

    // ─── Сбой записи: память и файл не расходятся ───────────────────────────────────

    [Fact]
    public void Issue_WriteFailure_RollsBackMemory()
    {
        // keys.json — КАТАЛОГ: File.Move поверх каталога проваливается на любой ОС,
        // сбой записи воспроизводится без платформенных хаков.
        Directory.CreateDirectory(Path.Combine(_dir, "external-llm", "keys.json"));
        var store = CreateStore();

        var act = () => store.Issue("сбой", null, null, null, null, null);
        act.Should().Throw<ExternalKeyStoreWriteException>();

        // Откат: память пуста, файл (каталог) не тронут.
        store.List().Should().BeEmpty();
        Directory.Exists(KeysPath).Should().BeTrue();
    }

    // ─── Гонки под одним замком (критерии c2/c3) ────────────────────────────────────

    [Fact]
    public async Task Issue_32Parallel_Issue_FileHas32UniqueIds()
    {
        var store = CreateStore();
        var results = await Task.WhenAll(Enumerable.Range(0, 32)
            .Select(i => Task.Run(() => store.Issue($"площадка-{i}", null, null, null, null, null))));

        // Файл парсится и содержит ровно 32 записи с уникальными id (критерий c2).
        var file = JsonSerializer.Deserialize<List<ExternalApiKey>>(File.ReadAllText(KeysPath), ReadOpts);
        file.Should().NotBeNull();
        file!.Count.Should().Be(32);
        file.Select(k => k.Id).Distinct().Should().HaveCount(32);
        results.Select(r => r.FullKey).Distinct().Should().HaveCount(32);
    }

    [Fact]
    public async Task Revoke_and_Issue_Parallel_NeverLoseRecordsOrRevocations()
    {
        // Инвариант (критерий c3): параллельный отзыв и выдача под ОДНИМ замком стора
        // не теряют ни одну запись и ни один отзыв. Без лока в Revoke/Authenticate их
        // PersistLocked может захватить устаревший снимок _keys и дописать его на диск
        // ПОСЛЕ более свежей записи — тогда из файла пропадает запись или отзыв.
        //
        // Гонка ловится так:
        // 1) предсев 200 записей прямо в keys.json — стор подхватывает его при старте;
        //    крупный файл растягивает одну запись на диск (сериализация + fsync), то есть
        //    окно гонки становится шире;
        // 2) в волне РОВНО ОДНА выдача: выдача сериализована замком стора и всегда
        //    дописывает самый свежий снимок, поэтому устаревшему писателю (захватившему
        //    _keys до присвоения выдачи) достаточно завершить запись позже этой единственной
        //    выдачи, чтобы запись исчезла из файла. Если бы выдач было много, хвост
        //    сериализованных записей всегда затирал бы устаревшие дописью последним —
        //    гонка была не видна — проба ревьюера дала 12 из 12 зелёных без lock;
        // 3) 15 раундов: файл с каждым раундом растёт, окно записи шире, а проверка после
        //    каждого раунда строгая — состав записей, хеши, кто отозван, кто жив.
        const int SeedCount = 200;
        var seed = Enumerable.Range(0, SeedCount).Select(i => new ExternalApiKey
        {
            Id = $"seed{i:04}",
            Name = $"предсев-{i}",
            Prefix = "seedseed",
            Hash = ExternalKeyStore.HashSecret($"seed-secret-{i}"),
            CreatedAt = new DateTime(2026, 1, 1, 0, 0, 0, DateTimeKind.Utc).AddMinutes(i),
        }).ToList();
        Directory.CreateDirectory(Path.Combine(_dir, "external-llm"));
        File.WriteAllText(KeysPath, JsonSerializer.Serialize(seed));

        var store = CreateStore();

        for (var round = 0; round < 15; round++)
        {
            var firstWave = Enumerable.Range(0, 16)
                .Select(i => store.Issue($"первая-{round}-{i}", null, null, null, null, null)).ToList();

            // 16 отзывов + 16 проверок + 1 выдача одновременно (критерий c3).
            var revoked = new bool[16];
            var authResults = new ExternalApiKey?[16];
            ExternalKeyStore.IssueResult? secondWave = null;
            var tasks = new Task[33];
            for (var i = 0; i < 16; i++)
            {
                // idx — снимок i для лямбд: переменная цикла for ОБЩА между итерациями,
                // и отложенная лямбда увидела бы уже 16 (IndexOutOfRange).
                var idx = i;
                var key = firstWave[idx];
                tasks[idx] = Task.Run(() => { revoked[idx] = store.Revoke(key.Key.Id, "admin"); });
                // Проверка ключа — дополнительный писатель: первая проверка ключа двигает
                // lastUsedAt и пишет файл (троттл раз в минуту), без лока она гонится
                // с выдачей/отзывом наравне с ними.
                tasks[16 + idx] = Task.Run(() => { authResults[idx] = store.Authenticate(key.FullKey); });
            }
            tasks[32] = Task.Run(() => { secondWave = store.Issue($"вторая-{round}", null, null, null, null, null); });
            await Task.WhenAll(tasks);

            // Результат каждой операции: все отзывы применены, выдача вернула ключ,
            // все проверки завершились; вернувшаяся проверка запись — ровно та, что искали
            // (null допустим: к моменту проверки ключ уже мог быть отозван — это легально).
            revoked.Should().OnlyContain(r => r);
            secondWave.Should().NotBeNull();
            var issued = secondWave!; // WhenAll гарантирует присвоение в задаче, но flow analysis его не видит
            for (var i = 0; i < 16; i++)
            {
                var auth = authResults[i];
                if (auth is not null)
                {
                    auth.Id.Should().Be(firstWave[i].Key.Id);
                    auth.Hash.Should().Be(firstWave[i].Key.Hash);
                }
            }

            // Файл после раунда: ни одна запись не потеряна устаревшей дописью, отозвана
            // ровно первая волна, хеши сходятся с выданными.
            var file = JsonSerializer.Deserialize<List<ExternalApiKey>>(File.ReadAllText(KeysPath), ReadOpts);
            var expected = SeedCount + 17 * (round + 1);
            file!.Count.Should().Be(expected, $"раунд {round}: устаревшая допись затёрла файл");
            file.Select(k => k.Id).Distinct().Should().HaveCount(expected);
            file.Count(k => k.Revoked).Should().Be(16 * (round + 1), $"раунд {round}: число отзывов в файле не сходится");
            foreach (var k in firstWave)
            {
                var rec = file.Single(f => f.Id == k.Key.Id);
                rec.Hash.Should().Be(k.Key.Hash);
                rec.RevokedBy.Should().Be("admin");
            }
            var recSecond = file.Single(f => f.Id == issued.Key.Id);
            recSecond.Hash.Should().Be(issued.Key.Hash);
            recSecond.Revoked.Should().BeFalse();

            // Итог раунда: ключи первой волны мертвы, ключ второй волны жив
            // (секрет второй волны берём из ответа Issue — других источников у него нет).
            foreach (var k in firstWave)
                store.Authenticate(k.FullKey).Should().BeNull();
            store.Authenticate(issued.FullKey).Should().NotBeNull();
        }
    }

    // ─── Расход по ключам ───────────────────────────────────────────────────────────

    [Fact]
    public void GetUsage_NoFileOrBrokenFile_Zeroes()
    {
        var store = CreateStore();
        store.GetUsage().Should().BeEmpty();

        // Битый файл расхода не роняет админ-панель.
        var dir = Path.Combine(_dir, "external-llm");
        Directory.CreateDirectory(dir);
        var today = MoscowDate();
        File.WriteAllText(Path.Combine(dir, $"usage-{today[..7]}.json"), "{ не json");
        store.GetUsage().Should().BeEmpty();
    }

    [Fact]
    public void GetUsage_ReadsCurrentMonthFile()
    {
        var store = CreateStore();
        var dir = Path.Combine(_dir, "external-llm");
        Directory.CreateDirectory(dir);
        var today = MoscowDate();
        var file = new ExternalUsageFile
        {
            Keys =
            {
                ["abc12345"] = new ExternalUsageEntry
                {
                    MonthTokens = 100,
                    Days = { [today] = 40 },
                    EstimatedTokens = 30,
                },
            },
        };
        File.WriteAllText(Path.Combine(dir, $"usage-{today[..7]}.json"), JsonSerializer.Serialize(file));

        var usage = store.GetUsage();
        usage.Should().ContainSingle(u => u.KeyId == "abc12345"
            && u.MonthTokens == 100 && u.DailyTokens == 40 && u.EstimatedTokens == 30);
    }

    private static string MoscowDate()
    {
        var moscow = TimeZoneInfo.FindSystemTimeZoneById("Europe/Moscow");
        return TimeZoneInfo.ConvertTime(DateTimeOffset.UtcNow, moscow).ToString("yyyy-MM-dd");
    }

    // Управляемые часы для троттла lastUsedAt (образец MutableTime из EngineCallLedgerTests).
    private sealed class MutableTime(DateTimeOffset start) : TimeProvider
    {
        public DateTimeOffset Now { get; set; } = start;
        public override DateTimeOffset GetUtcNow() => Now;
        public void Advance(TimeSpan delta) => Now += delta;
    }
}