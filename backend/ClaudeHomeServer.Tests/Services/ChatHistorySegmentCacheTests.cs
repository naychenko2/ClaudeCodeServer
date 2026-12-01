using System.Text.Json;
using ClaudeHomeServer.Protocol;
using ClaudeHomeServer.Services;
using FluentAssertions;
using Microsoft.Extensions.Configuration;

namespace ClaudeHomeServer.Tests.Services;

// C1 волны 3 «Быстродействие чатов»: поколения производного read-cache больших историй.
// Контракт проверяется на малых байтах (порог 1 КБ, сегмент 1,5 КБ) — разбиение, манифест
// и фазы сбоя видны на них же, что и на 20 МиБ; прод-порог и ~4 МиБ сегменты проверяются
// отдельным тестом на настоящих числах.
public class ChatHistorySegmentCacheTests : IDisposable
{
    private readonly string _tempDir;
    private readonly ChatHistoryService _history;
    private readonly ChatHistorySegmentCache _sut;

    private const long MinFileBytes = 1_000;
    private const int SegmentBytes = 1_500;

    public ChatHistorySegmentCacheTests()
    {
        _tempDir = Path.Combine(Path.GetTempPath(), "segcache_tests_" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(_tempDir);
        _history = new ChatHistoryService(Config());
        _sut = new ChatHistorySegmentCache(_history, minFileBytes: MinFileBytes, segmentBytes: SegmentBytes);
    }

    public void Dispose()
    {
        try { Directory.Delete(_tempDir, recursive: true); } catch (IOException) { }
    }

    private IConfiguration Config() => new ConfigurationBuilder()
        .AddInMemoryCollection(new Dictionary<string, string?>
        {
            ["DataPath"] = Path.Combine(_tempDir, "projects.json"),
        }).Build();

    // Завершённый ход ~0,8 КБ (реплики по 150 символов): при пороге 1 КБ и сегменте 1,5 КБ
    // шестиходная история даёт несколько сегментов — разбиение наблюдаемо.
    private static List<StoredMessage> History(int turns) =>
        [.. Enumerable.Range(0, turns).SelectMany(i => new StoredMessage[]
        {
            new StoredUserMessage(new string('в', 150) + i),
            new StoredTextMessage(new string('о', 150) + i),
            new StoredResultMessage("success", 10, i),
        })];

    private async Task<string> SaveHistoryAsync(int turns)
    {
        var csid = Guid.NewGuid().ToString("N");
        await _history.SaveAsync(csid, History(turns));
        return csid;
    }

    private string CacheDirOf(string csid) => Path.Combine(_tempDir, "sessions", csid, "history-cache");

    private static ChatHistorySegmentCache.Manifest ReadManifest(string path) =>
        JsonSerializer.Deserialize<ChatHistorySegmentCache.Manifest>(
            File.ReadAllBytes(path), new JsonSerializerOptions(JsonSerializerDefaults.Web))!;

    // ——— c1: сборка создаёт указатель, манифест и сегменты по контракту ———

    [Fact]
    public async Task СобираетПоколение_УказательМанифесИСегменты_ПоКонтракту()
    {
        var csid = await SaveHistoryAsync(6);
        var version = HistoryFileVersion.Of(_history.HistoryPath(csid))!;

        var generation = await _sut.BuildAsync(csid);
        generation.Should().NotBeNull();

        var cacheDir = CacheDirOf(csid);
        File.Exists(Path.Combine(cacheDir, "current.json")).Should().BeTrue();
        var genDir = Path.Combine(cacheDir, generation!);

        var manifest = ReadManifest(Path.Combine(genDir, "manifest.json"));
        manifest.Schema.Should().Be(ChatHistorySegmentCache.SchemaVersion);
        // Версия источника, по которой собрано, — в манифесте: по ней вызывающий
        // проверяет актуальность поколения
        manifest.HistoryFileVersion.Should().Be(version);
        manifest.Total.Should().Be(18);
        // Якорь — последняя завершающая запись последнего хода
        manifest.AnchorIndex.Should().Be(17);
        manifest.AnchorFp.Should().NotBeNullOrEmpty();
        manifest.PrefixFps.Should().HaveCount(18);
        manifest.PrefixFps[17].Should().Be(manifest.AnchorFp);

        // Сегменты: имена по порядку индексов, описание в манифесте совпадает с диском,
        // ни один не больше бюджета (записи здесь меньше бюджета — резки по границам)
        manifest.Segments.Length.Should().BeGreaterThan(1);
        var start = 0;
        for (var i = 0; i < manifest.Segments.Length; i++)
        {
            var seg = manifest.Segments[i];
            seg.File.Should().Be($"{i:D8}.json");
            var bytes = File.ReadAllBytes(Path.Combine(genDir, seg.File));
            bytes.LongLength.Should().Be(seg.Bytes);
            bytes.LongLength.Should().BeLessThanOrEqualTo(SegmentBytes);
            seg.Count.Should().BeGreaterThan(0);
            seg.Start.Should().Be(start);
            start += seg.Count;
        }
        start.Should().Be(18);

        // Полное чтение поколения даёт ровно исходную историю, по порядку
        var read = await _sut.ReadAllAsync(csid);
        read.Should().NotBeNull();
        read!.Messages.Count.Should().Be(18);
        read.Messages[0].Should().BeOfType<StoredUserMessage>()
            .Which.Text.Should().Be(new string('в', 150) + "0");
        read.Messages[17].Should().BeOfType<StoredResultMessage>();
    }

    [Fact]
    public async Task ФайлНижеПорога_НичегоНеПубликуется()
    {
        var csid = Guid.NewGuid().ToString("N");
        await _history.SaveAsync(csid, [new StoredUserMessage("короткая")]); // десятки байт < порога 1 КБ
        File.ReadAllBytes(_history.HistoryPath(csid)).Length.Should().BeLessThan((int)MinFileBytes);
        (await _sut.BuildAsync(csid)).Should().BeNull();
        _sut.ObservedGenerations(csid).Should().BeEmpty();
        (await _sut.ReadAllAsync(csid)).Should().BeNull();
    }

    [Fact]
    public async Task НетИстории_НичегоНеПубликуется()
    {
        var csid = Guid.NewGuid().ToString("N");
        (await _sut.BuildAsync(csid)).Should().BeNull();
        _sut.ObservedGenerations(csid).Should().BeEmpty();
    }

    // ——— c2: гонка сборки против мутации источника ———

    [Fact]
    public async Task ГонкаСМутациейИсточника_НичегоНеПубликуется_ИсточникНетронут()
    {
        var csid = Guid.NewGuid().ToString("N");
        var fake = new ЗадержаннаяИстория(Config());
        await fake.SaveAsync(csid, History(6));
        var path = fake.HistoryPath(csid);
        var sut = new ChatHistorySegmentCache(fake, minFileBytes: MinFileBytes, segmentBytes: SegmentBytes);

        var task = sut.BuildAsync(csid); // построка: версия снята, чтение стоит на gate
        await fake.Entered;

        // Мутация источника ПОСРЕДИ чтения: файл дописан, пока снимок уже снимался
        await fake.SaveAsync(csid, History(8));
        var afterMutation = File.ReadAllBytes(path);
        fake.Release();

        (await task).Should().BeNull();
        sut.ObservedGenerations(csid).Should().BeEmpty();
        File.Exists(Path.Combine(CacheDirOf(csid), "current.json")).Should().BeFalse();
        // Источник нетронут сборкой: он ровно тот, что записал вызывающий
        File.ReadAllBytes(path).Should().Equal(afterMutation);
    }

    // ——— c3: single-flight — одна задача сборки на файл ———

    [Fact]
    public async Task ДвеКонкурентныеСборки_ОднаЗадачаОдноПоколение()
    {
        var csid = await SaveHistoryAsync(6);

        var first = _sut.BuildAsync(csid);
        var second = _sut.BuildAsync(csid); // тот же файл строится — присоединяемся, не вторая задача
        second.Should().BeSameAs(first);

        var r1 = await first;
        var r2 = await second;
        r1.Should().NotBeNull();
        r2.Should().Be(r1);

        _sut.ObservedBuildTasks.Should().Be(1);
        _sut.ObservedGenerations(csid).Should().HaveCount(1);
    }

    // ——— c4: фазы сбоя — источник и прежнее чтение не тронуты, исключение не выходит ———

    [Fact]
    public async Task БитыйУказатель_КэшНеЧитается_ИсточникЖивой()
    {
        var csid = await SaveHistoryAsync(6);
        (await _sut.BuildAsync(csid)).Should().NotBeNull();

        File.WriteAllText(Path.Combine(CacheDirOf(csid), "current.json"), "{ не json");
        (await _sut.ReadCurrentAsync(csid)).Should().BeNull();
        (await _sut.ReadAllAsync(csid)).Should().BeNull();
        (await _history.LoadAsync(csid)).Should().HaveCount(18);
    }

    [Fact]
    public async Task БитыйМанифест_КэшНеЧитается_ИсточникЖивой()
    {
        var csid = await SaveHistoryAsync(6);
        var generation = await _sut.BuildAsync(csid);
        generation.Should().NotBeNull();

        File.WriteAllText(Path.Combine(CacheDirOf(csid), generation!, "manifest.json"), "{ не json");
        (await _sut.ReadCurrentAsync(csid)).Should().BeNull();
        (await _sut.ReadAllAsync(csid)).Should().BeNull();
        (await _history.LoadAsync(csid)).Should().HaveCount(18);
    }

    [Fact]
    public async Task МанифестНеСходитсяССобой_КэшНеЧитается()
    {
        var csid = await SaveHistoryAsync(6);
        var generation = await _sut.BuildAsync(csid);
        generation.Should().NotBeNull();

        var manifestPath = Path.Combine(CacheDirOf(csid), generation!, "manifest.json");
        var manifest = ReadManifest(manifestPath);
        // JSON-валидный манифест, который сам себе противоречит: префиксов меньше, чем total
        var broken = manifest with
        {
            PrefixFps = [.. manifest.PrefixFps[..^1]],
            Segments = [.. manifest.Segments[..^1], manifest.Segments[^1] with { Count = 1 }],
        };
        File.WriteAllText(manifestPath, JsonSerializer.Serialize(broken, new JsonSerializerOptions(JsonSerializerDefaults.Web)));

        (await _sut.ReadAllAsync(csid)).Should().BeNull();
    }

    [Fact]
    public async Task СегментаНет_КэшНеЧитается_ИсточникЖивой()
    {
        var csid = await SaveHistoryAsync(6);
        var generation = await _sut.BuildAsync(csid);
        generation.Should().NotBeNull();

        File.Delete(Path.Combine(CacheDirOf(csid), generation!, "00000000.json"));
        (await _sut.ReadAllAsync(csid)).Should().BeNull();
        (await _history.LoadAsync(csid)).Should().HaveCount(18);
    }

    [Fact]
    public async Task СегментОбрезан_КэшНеЧитается_ИсточникЖивой()
    {
        var csid = await SaveHistoryAsync(6);
        var generation = await _sut.BuildAsync(csid);
        generation.Should().NotBeNull();

        var segmentPath = Path.Combine(CacheDirOf(csid), generation!, "00000000.json");
        var bytes = File.ReadAllBytes(segmentPath);
        File.WriteAllBytes(segmentPath, bytes[..(bytes.Length / 2)]); // оборвано посреди записей
        (await _sut.ReadAllAsync(csid)).Should().BeNull();
        (await _history.LoadAsync(csid)).Should().HaveCount(18);
    }

    [Fact]
    public async Task ИсключениеСборкиНеВыходитНаружу_ФоноваяЗадачаТерпит()
    {
        var csid = await SaveHistoryAsync(6);
        // history-cache занят НЕ-папкой: Directory.CreateDirectory бросит внутри сборки —
        // фоновая задача обязана это стерпеть, а не выбросить наружу
        File.WriteAllText(CacheDirOf(csid), "не папка");

        var act = async () => await _sut.BuildAsync(csid);
        await act.Should().NotThrowAsync();
        (await act()).Should().BeNull();
        // Источник не тронут и читается как обычно
        (await _history.LoadAsync(csid)).Should().HaveCount(18);
    }

    // ——— c5: читатель старого поколения дочитывает его при публикации нового ———

    [Fact]
    public async Task ЧитательСтарогоПоколенияДочитываетЕго_ПубликацияНовогоНеПересекает()
    {
        var csid = await SaveHistoryAsync(6);
        var gen1 = await _sut.BuildAsync(csid);
        gen1.Should().NotBeNull();

        // Читатель закрепился за gen1 (тот был указателем в момент начала) и держит его
        // первый сегмент открытым по handle — пока он в чтении, публикация нового
        // поколения его не пересекает
        var current = await _sut.ReadCurrentAsync(csid);
        current!.Generation.Should().Be(gen1);
        var segmentPath = Path.Combine(CacheDirOf(csid), gen1!, "00000000.json");
        var firstSegmentBytes = File.ReadAllBytes(segmentPath);

        string? gen2;
        using (var held = new FileStream(segmentPath, FileMode.Open, FileAccess.Read,
                   FileShare.ReadWrite | FileShare.Delete))
        {
            // Пока он читает — источник мутирован и опубликовано новое поколение
            await _history.SaveAsync(csid, History(10));
            gen2 = await _sut.BuildAsync(csid);
            gen2.Should().NotBeNull();
            gen2.Should().NotBe(gen1);

            // Файлы gen1 не снесены (он — самый свежий снятый) и не перезаписаны
            // (поколения не перезаписываются никогда)
            File.Exists(segmentPath).Should().BeTrue();
            File.ReadAllBytes(segmentPath).Should().Equal(firstSegmentBytes);

            // Читатель дочитывает gen1 целиком — ровно прежнюю историю
            var read = await _sut.ReadAsync(csid, gen1!);
            read.Should().NotBeNull();
            read!.Messages.Count.Should().Be(18);
        }

        // Наружу уже читается новое поколение
        var fresh = await _sut.ReadAllAsync(csid);
        fresh!.Manifest.Total.Should().Be(30);

        // Удаление отложенное: gen1 сносится следующей сборкой, а не этой
        var gen3 = await _sut.BuildAsync(csid);
        gen3.Should().NotBeNull();
        Directory.Exists(Path.Combine(CacheDirOf(csid), gen1!)).Should().BeFalse();
        Directory.Exists(Path.Combine(CacheDirOf(csid), gen2!)).Should().BeTrue();
    }

    // ——— прод-порог и ~4 МиБ сегменты: настоящие числа решения владельца ———

    [Fact]
    public async Task ПродПорог20МиБ_СегментыПо4МиБ_НаНастоящихРазмерах()
    {
        var csid = Guid.NewGuid().ToString("N");
        // ~22 МиБ истории записями по ~10 КБ: ровно то, что не помещается в монолитный
        // предел 20 МиБ и должно разбиться сегментами
        var messages = new List<StoredMessage>();
        for (var i = 0; i < 2_200; i++) messages.Add(new StoredUserMessage(new string('a', 10_000) + i));
        await _history.SaveAsync(csid, messages);
        File.ReadAllText(_history.HistoryPath(csid)).Length.Should().BeGreaterThan(20 * 1024 * 1024);

        var prod = new ChatHistorySegmentCache(_history); // дефолты: порог 20 МиБ, сегмент 4 МиБ
        var generation = await prod.BuildAsync(csid);
        generation.Should().NotBeNull();

        var genDir = Path.Combine(CacheDirOf(csid), generation!);
        var manifest = ReadManifest(Path.Combine(genDir, "manifest.json"));
        manifest.Total.Should().Be(2_200);

        // ~4 МиБ: каждый сегмент в бюджете (с запасом на перенос), и их не один
        manifest.Segments.Length.Should().BeGreaterThan(1);
        foreach (var seg in manifest.Segments)
            File.ReadAllBytes(Path.Combine(genDir, seg.File)).LongLength
                .Should().BeLessThanOrEqualTo(ChatHistorySegmentCache.DefaultSegmentBytes);
        manifest.Segments.Sum(s => s.Bytes).Should().BeGreaterThan(20L * 1024 * 1024);

        // Файл ниже порога дефолтным конструктором не собирается вовсе
        var small = await SaveHistoryAsync(6);
        (await prod.BuildAsync(small)).Should().BeNull();
    }

    // История, чьё чтение стоит на gate: тест управляет моментом «снимок снят, файл
    // ещё читается» — ровно тем окном, в котором мутация источника и проверяется.
    private sealed class ЗадержаннаяИстория : ChatHistoryService
    {
        private readonly TaskCompletionSource _entered = new();
        private readonly TaskCompletionSource _release = new();

        public ЗадержаннаяИстория(IConfiguration config) : base(config) { }

        public Task Entered => _entered.Task;
        public void Release() => _release.TrySetResult();

        public override async Task<List<StoredMessage>> LoadAsync(string claudeSessionId)
        {
            _entered.TrySetResult();
            await _release.Task;
            return await base.LoadAsync(claudeSessionId);
        }
    }
}
