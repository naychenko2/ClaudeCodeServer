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
        issued.Key.Prefix.Should().HaveLength(ExternalKeyStore.PrefixChars);
        issued.Key.Hash.Should().HaveLength(64); // SHA-256 hex
        issued.Key.MonthlyTokenLimit.Should().Be(1_000_000);
        issued.Key.DailyTokenLimit.Should().Be(50_000);
        issued.Key.AllowedModels.Should().Equal("qwen3.8-27b");

        // Секрет в файле не живёт: ни целиком, ни по частям — только хеш и префикс.
        var json = File.ReadAllText(KeysPath);
        json.Should().Contain(issued.Key.Hash);
        json.Should().NotContain(issued.FullKey);
        json.Should().NotContain(issued.FullKey.Split('_', 3)[2]);
        json.Should().NotContain("ccsk_");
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

    // ─── Правка лимитов ─────────────────────────────────────────────────────────────

    [Fact]
    public void UpdateLimits_ChangesAndClearsLimits()
    {
        var store = CreateStore();
        var issued = store.Issue("лимиты", null, null, 100, 10, null);

        store.UpdateLimits(issued.Key.Id, 200, null).Should().BeTrue();
        var record = store.List().Single();
        record.MonthlyTokenLimit.Should().Be(200);
        record.DailyTokenLimit.Should().BeNull(); // null — снять потолок

        store.UpdateLimits("нет-такого", 1, 1).Should().BeFalse();
        var act = () => store.UpdateLimits(issued.Key.Id, -5, null);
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
    public async Task Revoke_and_Issue_Parallel_16_16_FileValid_RevokedDead_IssuedAlive()
    {
        var store = CreateStore();
        var firstWave = Enumerable.Range(0, 16)
            .Select(i => store.Issue($"первая-{i}", null, null, null, null, null)).ToList();

        // 16 отзывов и 16 выдач одновременно (критерий c3).
        var revoked = new bool[16];
        var secondWave = new ExternalKeyStore.IssueResult[16];
        var tasks = new Task[32];
        for (var i = 0; i < 16; i++)
        {
            // idx — снимок i для лямбд: переменная цикла for ОБЩА между итерациями,
            // и отложенная лямбда увидела бы уже 16 (IndexOutOfRange).
            var idx = i;
            var key = firstWave[idx];
            tasks[idx] = Task.Run(() => { revoked[idx] = store.Revoke(key.Key.Id, "admin"); });
            tasks[16 + idx] = Task.Run(() => { secondWave[idx] = store.Issue($"вторая-{idx}", null, null, null, null, null); });
        }
        await Task.WhenAll(tasks);
        revoked.Should().OnlyContain(r => r);
        secondWave.Should().OnlyContain(k => k != null);

        // Файл валиден: 32 записи, 16 отозваны, 16 живы.
        var file = JsonSerializer.Deserialize<List<ExternalApiKey>>(File.ReadAllText(KeysPath), ReadOpts);
        file!.Count.Should().Be(32);
        file.Count(k => k.Revoked).Should().Be(16);

        // Отозванные проверяются как revoked, выданные второй волны — как валидные
        // (секреты второй волны берём из ответов Issue — других источников у них нет).
        foreach (var k in firstWave)
            store.Authenticate(k.FullKey).Should().BeNull();
        foreach (var issued in secondWave)
            store.Authenticate(issued.FullKey).Should().NotBeNull();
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
                },
            },
        };
        File.WriteAllText(Path.Combine(dir, $"usage-{today[..7]}.json"), JsonSerializer.Serialize(file));

        var usage = store.GetUsage();
        usage.Should().ContainSingle(u => u.KeyId == "abc12345" && u.MonthTokens == 100 && u.DailyTokens == 40);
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