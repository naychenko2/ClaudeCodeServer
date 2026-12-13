using System.Text.Json;
using System.Text.Json.Serialization;
using ClaudeHomeServer.Models;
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

    // ——— доработка финала W3: жизненный цикл поколений — на чат, уникальные имена, сироты ———

    // Вердикт финала (returned, robustness): учёт снятых был глобальным на процесс.
    // Сценарий вердикта — циклы «две сборки A → две сборки B»: глобальный _current/_retired
    // путал чаты (имена по секундам совпадали), снос B удалял каталог A в чужом каталоге
    // вслепую, и в каталоге A после циклов оставалось 2–3 поколения вместо одного.
    // Инвариант починки: живое (указатель) поколение — ровно одно на чат; лишний каталог
    // — ровно один и это снятый (отложенный снос следующей сборки своего ключа, policy
    // «keep под активным читателем» — та же, что у ЧитательСтарогоПоколения...). Чужие
    // сборки не роняют учёт ключа и не сносят его снятый. Мутация «вернуть глобальные
    // _current/_retired» краснит это: после цикла B в каталоге A остаётся лишнее живое
    // поколение (счёт растёт: 2,3,4…).
    [Fact]
    public async Task ПерекрёстныеСборкиДвухЧатов_ЖивоеПоколениеОдно_СнятоеСноситсяСвоимКлючом()
    {
        var csidA = await SaveHistoryAsync(6);
        var csidB = await SaveHistoryAsync(6);

        for (var cycle = 0; cycle < 4; cycle++)
        {
            // Две сборки каждого чата: вторая роняет предыдущее в очередь этого же
            // ключа; сборки чужого чата не трогает ни очередь, ни каталоги.
            (await _sut.BuildAsync(csidA)).Should().NotBeNull();
            (await _sut.BuildAsync(csidA)).Should().NotBeNull();
            (await _sut.BuildAsync(csidB)).Should().NotBeNull();
            (await _sut.BuildAsync(csidB)).Should().NotBeNull();

            var genA = await _sut.ReadCurrentAsync(csidA);
            var genB = await _sut.ReadCurrentAsync(csidB);
            genA.Should().NotBeNull();
            genB.Should().NotBeNull();

            // Ровно одно живое (указатель) плюс ровно один отложенный снос — и это не живое
            _sut.ObservedGenerations(csidA).Should().HaveCount(2, $"цикл {cycle}: чужие сборки не роняют и не множат учёт A");
            _sut.ObservedGenerations(csidA).Should().ContainSingle(g => g == genA!.Generation);
            _sut.ObservedGenerations(csidA).Should().NotContain(genB!.Generation);
            _sut.ObservedGenerations(csidB).Should().HaveCount(2, $"цикл {cycle}: свой снос не откладывается за чужими сборками");
            _sut.ObservedGenerations(csidB).Should().ContainSingle(g => g == genB!.Generation);
            _sut.ObservedGenerations(csidB).Should().NotContain(genA!.Generation);
        }

        // Снятое сносится своим ключом при следующем цикле: не выпавшее, не потерянное
        var currentA = await _sut.ReadCurrentAsync(csidA);
        var retiredA = _sut.ObservedGenerations(csidA).Except([currentA!.Generation]).Single();
        (await _sut.BuildAsync(csidA)).Should().NotBeNull();
        Directory.Exists(Path.Combine(CacheDirOf(csidA), retiredA)).Should().BeFalse();

        // Указатели живы: оба чата читаются кэшем, оба — своим содержимым
        var readA = await _sut.ReadAllAsync(csidA);
        readA.Should().NotBeNull();
        readA!.Manifest.Total.Should().Be(18);
        var readB = await _sut.ReadAllAsync(csidB);
        readB.Should().NotBeNull();
        readB!.Manifest.Total.Should().Be(18);
    }

    // Имена поколений — уникальны в каталоге независимо от часов: две сборки подряд
    // (одна секунда гарантированно) дают разные имена, указатель — на свежем.
    // Мутация «вернуть счётку по секундам» краснит имена (стем один и тот же),
    // а краснение указателя требует ещё и возврата глобального _current (тот же
    // блок вердикта): при нём предыдущее поколение B, а не A.
    [Fact]
    public async Task ДвеСборкиВОднуСекунду_ИменаРазные_УказательНаСвоемСвежем()
    {
        var csid = await SaveHistoryAsync(6);
        var first = await _sut.BuildAsync(csid);
        var second = await _sut.BuildAsync(csid);
        first.Should().NotBeNull();
        second.Should().NotBeNull();
        second.Should().NotBe(first);

        var current = await _sut.ReadCurrentAsync(csid);
        current.Should().NotBeNull();
        current!.Generation.Should().Be(second, "указатель — на последнем опубликованном, имена не решают порядок");
    }

    // Сироты — каталоги вне текущего учёта: неопубликованные (обрыв прежней сборки:
    // без манифеста) и прежнего формата (имена-счётки по секундам). Сносятся при первой
    // сборке ключа: на старте процесса их не сносил никто, а для чата >20 МиБ сирота —
    // десятки МиБ. Живой указатель при этом не сносится: он не сирота.
    [Fact]
    public async Task СиротыСносятсяПриПервойСборке_ЖивойУказательНеТронут()
    {
        var csid = await SaveHistoryAsync(6);
        var gen = await _sut.BuildAsync(csid);
        gen.Should().NotBeNull();
        var cacheDir = CacheDirOf(csid);

        // Сирота-неопубликованная: каталог с сегментом, но без манифеста (обрыв сборки)
        var orphanDir = Path.Combine(cacheDir, "orphan-unpublished");
        Directory.CreateDirectory(orphanDir);
        File.WriteAllText(Path.Combine(orphanDir, "00000000.json"), "[]");
        // Сирота прежнего формата: каталог с манифестом, имени которого нет ни в указателе,
        // ни в очереди этого процесса (после перезапуска)
        var legacyDir = Path.Combine(cacheDir, "20261202000000");
        Directory.CreateDirectory(legacyDir);
        File.WriteAllText(Path.Combine(legacyDir, "manifest.json"), "{}");

        // Первая сборка ключа с сиротами на диске
        var next = await _sut.BuildAsync(csid);
        next.Should().NotBeNull();

        Directory.Exists(orphanDir).Should().BeFalse("неопубликованное поколение больше никем не читается");
        Directory.Exists(legacyDir).Should().BeFalse("каталог прежнего формата выпал из учёта — сносится при первой сборке");
        // Живой указатель (снятый этой сборкой) — не сирота: его снос отложен, как всегда
        Directory.Exists(Path.Combine(cacheDir, gen!)).Should().BeTrue();
        _sut.ObservedGenerations(csid).Should().BeEquivalentTo(new[] { gen, next });

        // Указатель жив: чтение — новым поколением
        var current = await _sut.ReadCurrentAsync(csid);
        current!.Generation.Should().Be(next);
    }

    // Single-flight держит в полёте только живую задачу: синхронно завершившаяся
    // (сборка ниже порога — без единого await) не остаётся в _inFlight как ожидающая —
    // иначе следующий вызов после записи источника присоединился бы к завершённой
    // навсегда и пересборки не было бы вовсе. Мутация «присоединяться к любой записи
    // полёта» (вернуть прежний `if (_inFlight.TryGetValue(...)) return existing;`)
    // краснит её: BuildTasks остаётся 1, а окно — null навсегда.
    [Fact]
    public async Task СинхронноЗавершившаясяСборкаНеДержитсяВПолёте_ПослеЗаписиПересборкаЖивая()
    {
        var csid = Guid.NewGuid().ToString("N");
        await _history.SaveAsync(csid, [new StoredUserMessage("короткая")]); // ниже порога: сборка завершается синхронно

        var first = await _sut.BuildAsync(csid);
        first.Should().BeNull();
        _sut.ObservedBuildTasks.Should().Be(1);

        // Источник записан поверх порога: следующая сборка обязана начаться, а не
        // присоединиться к завершившейся
        await _history.SaveAsync(csid, History(6));
        var second = await _sut.BuildAsync(csid);
        second.Should().NotBeNull("завершившаяся задача не держится в полёте как ожидающая");
        _sut.ObservedBuildTasks.Should().Be(2);

        var window = await _sut.ReadWindowAsync(csid, null, null, 3, null);
        window.Should().NotBeNull();
        window!.Total.Should().Be(18);
    }

    // Регрессия на дыру финального ревью (хвост W3): «ПерекрёстныеСборкиДвухЧатов» не ловит
    // возврат глобального учёта при живом SweepOrphans — чужой снос пытается удалить A-ное
    // поколение в чужом каталоге (no-op), а свой снос его не видит: счёт по каталогу
    // остаётся прежним. Дыра — снятое под активным читателем: при глобальном учёте чужая
    // сборка роняет его в общий конец очереди, и следующая своя сборка A видит в keep только
    // чужой конец — своё снятое сносится СВОИМ TrimRetired ДО следующей-за-следующей своей
    // сборки. (Механизм включается, когда между двумя своими сборками ровно одна чужая:
    // при двух и более чужих TrimRetired выталкивает A-ное из общей очереди без сноса —
    // выживает сиротой, и дыра маскируется. Здесь — ровно та одна.) Жертва — читатель,
    // закреплённый за снятым: его дочитывание не находится. Сценарий: gen1(A) под активным
    // читателем → сборка B → сборка A (gen1 — снятый): gen1 переживает чужую сборку и свой
    // снос, читатель дочитывает его ровно прежней историей (18), страница A на кэше — без
    // 500. Обратная мутация: константный ключ учёта вместо csid (при живом SweepOrphans)
    // краснит её: global keep — чужой последний, gen1(A) сносится своей сборкой A2, и
    // дочитывание отвечает null.
    [Fact]
    public async Task СнятоеПодЧитателемA_ЧужаяСборкаИЕгоЖеСборкаЕгоНеСносят_ДочитываетБез500()
    {
        var csidA = await SaveHistoryAsync(6);
        var csidB = await SaveHistoryAsync(6);

        var genA1 = await _sut.BuildAsync(csidA);
        genA1.Should().NotBeNull();

        // Активный читатель A закрепился за gen1(A) — он указатель в момент начала
        var current1 = await _sut.ReadCurrentAsync(csidA);
        current1!.Generation.Should().Be(genA1);
        var held1 = Path.Combine(CacheDirOf(csidA), genA1!, "00000000.json");
        using var handle1 = new FileStream(held1, FileMode.Open, FileAccess.Read,
            FileShare.ReadWrite | FileShare.Delete);

        // Чужая сборка: ни учёт A, ни его каталоги не тронуты
        (await _sut.BuildAsync(csidB)).Should().NotBeNull();
        _sut.ObservedGenerations(csidA).Should().Equal([genA1],
            "чужая сборка не роняет учёт A и не сносит его живое поколение");

        // Сборка A (источник мутирован): gen1(A) — самый свежий снятый СВОЕГО ключа,
        // его храним под активным читателем
        await _history.SaveAsync(csidA, History(10));
        var genA2 = await _sut.BuildAsync(csidA);
        genA2.Should().NotBeNull();
        Directory.Exists(Path.Combine(CacheDirOf(csidA), genA1!)).Should().BeTrue(
            "keep — самый свежий снятый своего ключа: снос отложен следующей своей сборкой");

        // Читатель дочитывает gen1(A) целиком — ровно прежняя история (18 записей)
        var read = await _sut.ReadAsync(csidA, genA1!);
        read.Should().NotBeNull("снятое под активным читателем не сносится ни чужими, ни своими сборками");
        read!.Messages.Count.Should().Be(18);
        read.Messages[0].Should().BeOfType<StoredUserMessage>()
            .Which.Text.Should().Be(new string('в', 150) + "0");

        // Страница A остаётся на кэше: полное reset-окно материализовано и равно новой
        // истории (полный путь без 500 — забота вызывающего при отказе кэша, не этого
        // контракта)
        var window = await _sut.ReadWindowAsync(csidA, after: -1, fp: null, limit: null, before: null);
        window.Should().NotBeNull("кэш A жив: его текущее поколение — указатель");
        window!.Reset.Should().BeTrue();
        window.Messages.Count.Should().Be(30);
        window.Messages[0].Should().BeOfType<StoredUserMessage>()
            .Which.Text.Should().Be(new string('в', 150) + "0");
    }

    // ——— C2: чтение окна страницы через сегменты ———

    // Ожидаемые чтения диска для окна [start,endExclusive): сегменты пересечения плюс
    // сегмент последней записи — обратный проход якоря в Compute останавливается на
    // ней сразу (последняя запись нашего History — result).
    private static int SegmentIndexFor(ChatHistorySegmentCache.Manifest m, int index)
    {
        for (var i = 0; i < m.Segments.Length; i++)
            if (index >= m.Segments[i].Start && index < m.Segments[i].Start + m.Segments[i].Count) return i;
        throw new InvalidOperationException($"индекс {index} вне сегментов манифеста");
    }

    private static int ExpectedReads(ChatHistorySegmentCache.Manifest m, params (int Start, int End)[] ranges)
    {
        var s = new HashSet<int>();
        foreach (var (a, b) in ranges)
            for (var i = a; i < b; i++) s.Add(SegmentIndexFor(m, i));
        s.Add(SegmentIndexFor(m, m.Total - 1));
        return s.Count;
    }

    [Fact]
    public async Task ОкноХвоста_ЧитаетТолькоСегментыПересечения_НеВесьФайл()
    {
        var csid = await SaveHistoryAsync(6);
        var generation = await _sut.BuildAsync(csid);
        generation.Should().NotBeNull();
        var manifest = ReadManifest(Path.Combine(CacheDirOf(csid), generation!, "manifest.json"));
        manifest.Segments.Length.Should().BeGreaterThan(2, "есть сегменты, которых это чтение не касается");

        // Первый кадр: хвост из 3 записей [15..18)
        var window = await _sut.ReadWindowAsync(csid, after: null, fp: null, limit: 3, before: null);
        window.Should().NotBeNull();
        window!.Total.Should().Be(18);
        window.Start.Should().Be(15);
        window.Messages.Count.Should().Be(3);
        window.HasMore.Should().BeTrue();
        window.Cursor.Should().Be(15);
        window.Reset.Should().BeFalse();
        // Якорь и его отпечаток — из манифеста (тот же Compute-контракт, что у полной ветки)
        window.AnchorIndex.Should().Be(17);
        window.AnchorFp.Should().Be(manifest.AnchorFp);

        _sut.ObservedSegmentReads.Should().Be(ExpectedReads(manifest, (15, 18)),
            "страница читает ровно сегменты пересечения диапазона");
        _sut.ObservedSegmentReads.Should().BeLessThan(manifest.Segments.Length, "не весь файл");
    }

    [Fact]
    public async Task РанняяСтраницаПоКурсору_ТолькоПересечение_ИТотЖеКонтрактЧтоУПолнойВетки()
    {
        var csid = await SaveHistoryAsync(6);
        var generation = await _sut.BuildAsync(csid);
        var manifest = ReadManifest(Path.Combine(CacheDirOf(csid), generation!, "manifest.json"));

        var window = await _sut.ReadWindowAsync(csid, after: null, fp: null, limit: 3, before: 6);
        window.Should().NotBeNull();
        window!.Start.Should().Be(3);
        window.Messages.Count.Should().Be(3);
        window.HasMore.Should().BeTrue();
        window.Cursor.Should().Be(3);
        // Тот же Compute и тот же список, что у полной ветки: окно идентично по построению
        // (проверяется на уровне контроллеров — ChatsWindowParityTests), здесь — границы
        // чтений: только сегменты окна плюс сегмент якоря (обратный проход).
        _sut.ObservedSegmentReads.Should().Be(ExpectedReads(manifest, (3, 6)));
        _sut.ObservedSegmentReads.Should().BeLessThan(manifest.Segments.Length, "не весь файл");
    }

    [Fact]
    public async Task ПустаяИсторияЗаКурсоромAfter_ТотЖеХвостовойКонверт_БезЧтенияСегментов()
    {
        var csid = await SaveHistoryAsync(6);
        var generation = await _sut.BuildAsync(csid);
        var manifest = ReadManifest(Path.Combine(CacheDirOf(csid), generation!, "manifest.json"));
        var anchorFp = manifest.PrefixFps[17];

        // after=17, а после 17-й записи ничего нет: пустой хвост, reset=false —
        // тот же ответ, что даёт полная ветка (тест GetHistory_WithAfterCursor_PустойХвост на ней)
        var window = await _sut.ReadWindowAsync(csid, after: 17, fp: anchorFp, limit: null, before: null);
        window.Should().NotBeNull();
        window!.Reset.Should().BeFalse();
        window.Messages.Should().BeEmpty();
        window.AnchorIndex.Should().Be(17);
        // Хвоста нет: из записей трогается только якорь (обратный проход), т.е. ровно его сегмент
        _sut.ObservedSegmentReads.Should().Be(ExpectedReads(manifest, (18, 18)));
    }

    [Fact]
    public async Task НесшедшийFpПриРаннейСтранице_ResetХвостовойСтраницей_КакПолнаяВетка()
    {
        var csid = await SaveHistoryAsync(6);
        var generation = await _sut.BuildAsync(csid);
        var manifest = ReadManifest(Path.Combine(CacheDirOf(csid), generation!, "manifest.json"));

        var window = await _sut.ReadWindowAsync(csid, after: null, fp: "0000000000000000", limit: 3, before: 6);
        window.Should().NotBeNull();
        window!.Reset.Should().BeTrue();
        window.Start.Should().Be(15);
        window.Messages.Count.Should().Be(3);
        _sut.ObservedSegmentReads.Should().Be(ExpectedReads(manifest, (3, 6), (15, 18)),
            "reset читает и раннее окно (Slice до проверки fp), и хвостовую страницу");
    }

    // Доработка B1-2 (вердикт 36eacca2, канд.3, blocker): оконный путь сегментного кэша
    // отдавал легаси-открытые карточки BudgetExhausted из поколений, собранных ДО коммита
    // нормализации (9cf5dd77e), открытыми — нормализация жила только в LoadAsync/LoadSync,
    // а фронт зовёт page-окно курсорной пагинацией. Фикстура моделирует поколения,
    // собранные до апгрейда: fake-история читает файл как есть (семантика LoadAsync до
    // нормализации) — сегменты несут открытую карточку. Оконный путь (ParseSegment) обязан
    // отдать её погашенной, семантика та же, что у LoadAsync/LoadSync: Stopped и чужие
    // решения не трогаются. Мутация «убрать NormalizeColdCards из ParseSegment» краснит
    // этот тест: open-budget вернётся Resolved=false.
    [Fact]
    public async Task ОконныйПутьСтарогоПоколения_ОткрытаяКарточкаБюджетаОтдаётсяПогашенной()
    {
        var fake = new ДоАпгрейдаИстория(Config());
        var sut = new ChatHistorySegmentCache(fake, minFileBytes: MinFileBytes, segmentBytes: SegmentBytes);
        var csid = Guid.NewGuid().ToString("N");

        // История выше порога сегментного кэша; карточки — в хвосте (индексы 15-17):
        // их накрывают обе ветки окна (первый кадр и докачка хвоста по курсору)
        var messages = History(5);
#pragma warning disable CS0618 // легаси-вид в фикстуре — это и есть предмет теста
        var openBudget = new StoredTeamEscalationMessage
        {
            EscalationId = "open-budget",
            Escalation = new TeamEscalation { Kind = TeamEscalationKind.BudgetExhausted, Title = "Бюджет исчерпан" },
        };
#pragma warning restore CS0618
        var stopped = new StoredTeamEscalationMessage
        {
            EscalationId = "stopped",
            Escalation = new TeamEscalation { Kind = TeamEscalationKind.Stopped, Title = "Практика остановлена" },
        };
        var otherResolved = new StoredTeamEscalationMessage
        {
            EscalationId = "wave-gate",
            Escalation = new TeamEscalation
            {
                Kind = TeamEscalationKind.WaveGate, Title = "Волна закрыта",
                Resolved = true, ChosenActionId = "launch-next",
            },
        };
        messages.AddRange([openBudget, stopped, otherResolved]);
        await fake.SaveAsync(csid, messages);

        // Поколение собрано из LoadAsync БЕЗ нормализации — сегменты несут открытую карточку
        var generation = await sut.BuildAsync(csid);
        generation.Should().NotBeNull();
        var genDir = Path.Combine(CacheDirOf(csid), generation!);
        var manifest = ReadManifest(Path.Combine(genDir, "manifest.json"));
        // Предусловие: поколение действительно собрано до апгрейда — в сегментах живёт
        // открытая карточка и нет гасящей пометки нормализации
        var segmentsRaw = string.Concat(manifest.Segments.Select(s => File.ReadAllText(Path.Combine(genDir, s.File))));
        segmentsRaw.Should().Contain("\"budgetExhausted\"", "поколение собрано до введения нормализации");
        segmentsRaw.Should().NotContain("закрыта автоматически");

        // Первый кадр (путь фронтального sync.ts): after=-1 с limit — хвостовая страница
        var firstFrame = await sut.ReadWindowAsync(csid, after: -1, fp: null, limit: 3, before: null);
        firstFrame.Should().NotBeNull();
        firstFrame!.Reset.Should().BeTrue("первый кадр — штатный reset хвостовой страницей");
        firstFrame.Messages.OfType<StoredTeamEscalationMessage>()
            .Select(m => m.EscalationId).Should().Equal("open-budget", "stopped", "wave-gate");
        var byId = firstFrame.Messages.OfType<StoredTeamEscalationMessage>()
            .ToDictionary(m => m.EscalationId);
        byId["open-budget"].Escalation.Resolved.Should().BeTrue(
            "оконный путь нормализует холодные карточки так же, как LoadAsync/LoadSync");
        byId["open-budget"].Escalation.ResolutionNote.Should().Contain("бюджет");
        byId["stopped"].Escalation.Resolved.Should().BeFalse("Stopped не трогаем");
        byId["wave-gate"].Escalation.ChosenActionId.Should().Be("launch-next", "чужое решение не перезаписано");

        // Докачка хвоста по курсору (тот же путь, что зовёт api.ts с fp из предыдущего ответа)
        var byCursor = await sut.ReadWindowAsync(csid, after: 14, fp: manifest.PrefixFps[14], limit: null, before: null);
        byCursor.Should().NotBeNull();
        byCursor!.Reset.Should().BeFalse("отпечаток из манифеста сходится — пагинация, не reset");
        byCursor.Messages.OfType<StoredTeamEscalationMessage>()
            .Single(m => m.EscalationId == "open-budget").Escalation.Resolved.Should().BeTrue();

        // Повторное чтение — сегменты уже в общем LRU: отдаётся тот же погашенный снимок
        var again = await sut.ReadWindowAsync(csid, after: -1, fp: null, limit: 3, before: null);
        again!.Messages.OfType<StoredTeamEscalationMessage>()
            .Single(m => m.EscalationId == "open-budget").Escalation.Resolved.Should().BeTrue(
            "идемпотентно: кэш отдаёт погашенный снимок");

        // Полное чтение поколения (второй вызов ParseSegment) — тоже погашено
        var full = await sut.ReadAllAsync(csid);
        full!.Messages.OfType<StoredTeamEscalationMessage>()
            .Single(m => m.EscalationId == "open-budget").Escalation.Resolved.Should().BeTrue();
    }

    // Инвариант доработки C2 (вердикт R-2, реальный 500): страница никогда не отдаёт 500
    // из-за гонки с пересборкой. Окно не несёт ленивого читателя в сериализацию: снос
    // поколения читателя между построением окна и перебором Messages (тем, что делает
    // конвейер ответа) не должен дать IOException. Общий LRU выключён (бюджет 0):
    // снесённый сегмент не может быть отдан из памяти — иначе гонка маскировалась бы
    // кэшем, а не проверялась. Мутация «вернуть ленивый читатель» (убрать материализацию
    // в ReadWindowAsync) краснит его: перебор после сноса читает снесённые сегменты.
    [Fact]
    public async Task СносПоколенияМеждуОкномИСериализацией_СтраницаНеДаёт500_ОбаПолныхРесетаМатериализованы()
    {
        var shared = new ChatHistoryService(new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
        {
            ["DataPath"] = Path.Combine(_tempDir, "projects.json"),
            ["History:ReadCacheBudgetMiB"] = "0",
        }).Build());
        var sut = new ChatHistorySegmentCache(shared, minFileBytes: MinFileBytes, segmentBytes: SegmentBytes);

        var csid = Guid.NewGuid().ToString("N");
        await shared.SaveAsync(csid, History(6));
        var generation = await sut.BuildAsync(csid);
        generation.Should().NotBeNull();
        var manifest = ReadManifest(Path.Combine(CacheDirOf(csid), generation!, "manifest.json"));
        manifest.Segments.Length.Should().BeGreaterThan(2, "есть сегменты, которых построение окна не касается");

        // Обе полные reset-ветки Compute: after=-1 без limit и after>=0 с несшедшимся fp —
        // в них ленивый читатель уходил в ответ целиком (тот самый 500 из вердикта)
        var firstFrame = await sut.ReadWindowAsync(csid, after: -1, fp: null, limit: null, before: null);
        firstFrame.Should().NotBeNull();
        firstFrame!.Reset.Should().BeTrue();
        firstFrame.Messages.Count.Should().Be(18);

        var mismatched = await sut.ReadWindowAsync(csid, after: 17, fp: "0000000000000000", limit: null, before: null);
        mismatched.Should().NotBeNull();
        mismatched!.Reset.Should().BeTrue();
        mismatched.Messages.Count.Should().Be(18);

        // Сама гонка: TrimRetired следующей сборки сносит поколение читателя между
        // построением окна и сериализацией ответа
        Directory.Delete(Path.Combine(CacheDirOf(csid), generation!), recursive: true);

        Func<List<StoredMessage>> serialize = () => [.. firstFrame.Messages, .. mismatched.Messages];
        serialize.Should().NotThrow("окно материализовано до возврата: сериализация не читает снесённые сегменты");
        serialize().Should().HaveCount(36);
        serialize()[0].Should().BeOfType<StoredUserMessage>().Which.Text.Should().Be(new string('в', 150) + "0");
        serialize()[18].Should().BeOfType<StoredUserMessage>().Which.Text.Should().Be(new string('в', 150) + "0");
        serialize()[21].Should().BeOfType<StoredUserMessage>().Which.Text.Should().Be(new string('в', 150) + "1");
    }

    [Fact]
    public async Task МалыйФайл_OкнаЧерезКэшНет_LayoutНеСоздаётся()
    {
        var csid = Guid.NewGuid().ToString("N");
        await _history.SaveAsync(csid, [new StoredUserMessage("короткая")]); // ниже порога 1 КБ

        (await _sut.ReadWindowAsync(csid, null, null, 3, null)).Should().BeNull(
            "малые истории — территория монолитного LRU, сегментного пути для них нет");
        _sut.ObservedGenerations(csid).Should().BeEmpty("layout для них не создаётся");
    }

    [Fact]
    public async Task ВерсияМанифестаНеТекущая_НикакогоЧастичногоОтвет_ПересборкаОднойЗадачей()
    {
        var csid = Guid.NewGuid().ToString("N");
        // Первая сборка — свободным чтением, вторая (пересборка) стоит на gate: тест
        // держит момент «пересборка идёт» и проверяет присоединение к ней, а не гонку
        var fake = new ВтораяЗадержкаИстории(Config());
        var sut = new ChatHistorySegmentCache(fake, minFileBytes: MinFileBytes, segmentBytes: SegmentBytes);
        await fake.SaveAsync(csid, History(6));
        (await sut.BuildAsync(csid)).Should().NotBeNull();

        // Источник переписан: и метка снята, и версия манифеста больше не текущая
        await fake.SaveAsync(csid, History(8));

        var w1 = sut.ReadWindowAsync(csid, null, null, 3, null);
        var w2 = sut.ReadWindowAsync(csid, null, null, 3, null);
        (await w1).Should().BeNull("нет частичного ответа из stale-кэша — вызывающий идёт полным путём");
        (await w2).Should().BeNull();

        await fake.Entered; // пересборка идёт: её чтение источника стоит на gate
        sut.ObservedBuildTasks.Should().Be(2, "ровно одна пересборка на две конкурентные попытки");

        var joined = sut.BuildAsync(csid); // присоединение к идущей — не третья задача
        fake.Release();
        await joined;
        sut.ObservedBuildTasks.Should().Be(2, "присоединение не начало новой задачи (single-flight)");

        // После пересборки окно снова читается кэшем — и уже новым содержимым источника
        var after = await sut.ReadWindowAsync(csid, null, null, 3, null);
        after.Should().NotBeNull();
        after!.Total.Should().Be(24, "новое поколение собрано из переписанного источника");
    }

    // Отдельно про самой проверке версии (не метке инвалидации): внешняя запись мимо
    // сервиса метку не поднимает — defence остаётся только сверка версии манифеста.
    // Мутация «отдать страницу из stale-кэша» (убрать отказ при несовпадении версий)
    // краснит её.
    [Fact]
    public async Task ВнешняяМутацияИсточника_СтароеПоколениеНеОтвечает_ПересборкаОднойЗадачей()
    {
        var csid = await SaveHistoryAsync(6);
        (await _sut.BuildAsync(csid)).Should().NotBeNull();

        var path = _history.HistoryPath(csid);
        var raw = File.ReadAllText(path);
        File.WriteAllText(path, raw[..^1] + ",{\"kind\":\"text\",\"text\":\"added\"}]");

        (await _sut.ReadWindowAsync(csid, null, null, 3, null)).Should().BeNull(
            "версия манифеста != текущей версии источника: никакого частичного ответа из stale-кэша");
        _sut.ObservedBuildTasks.Should().Be(2, "чтение подняло ровно одну single-flight пересборку");
    }

    // Тест на гонку read↔invalidate (c3): та же фактура, что у монолитного
    // ReadCache_SaveSameLengthSameMtime_InvalidateWins, на сегментном пути.
    // Мутация «снять инвалидацию» (history.OnKeyInvalidated из конструктора кэша)
    // краснит её дважды: страница вернулась бы из stale-сегментов (версия-то та же),
    // и монолитный снимок ответил бы stale-хитом.
    [Fact]
    public async Task ЗаписьТойЖеВерсииПослеЧтения_НиМонолитныйСнимокНиСегментыНеОтвечаютСтарым()
    {
        var csid = await SaveHistoryAsync(6); // выше порога сегментов (1 КБ) и ниже монолитного (20 МиБ)
        var path = _history.HistoryPath(csid);
        var generation = await _sut.BuildAsync(csid);
        generation.Should().NotBeNull();
        var manifest = ReadManifest(Path.Combine(CacheDirOf(csid), generation!, "manifest.json"));

        // Прогрев обоих кэшей: монолитный снимок и разобранные сегменты
        var monolith = await _history.LoadReadOnlyAsync(csid);
        var first = await _sut.ReadWindowAsync(csid, null, null, 3, null);
        first.Should().NotBeNull();
        var hitsBefore = _sut.ObservedSegmentCacheHits;
        var readsBefore = _sut.ObservedSegmentReads;
        var second = await _sut.ReadWindowAsync(csid, null, null, 3, null);
        second.Should().NotBeNull();
        _sut.ObservedSegmentCacheHits.Should().Be(hitsBefore + ExpectedReads(manifest, (15, 18)),
            "тот же диапазон отдаётся in-memory LRU разобраных сегментов");
        _sut.ObservedSegmentReads.Should().Be(readsBefore, "повторного чтения диска нет");

        // Запись той же длины с возвратом mtime: версия файла не изменилась, содержимое — да
        var mtime = File.GetLastWriteTimeUtc(path);
        await _history.SaveAsync(csid, HistorySameLen(6));
        File.SetLastWriteTimeUtc(path, mtime);

        // Монолитный ключ инвалидирован явно: старым снимком не отвечает
        var afterMonolith = await _history.LoadReadOnlyAsync(csid);
        afterMonolith.Should().NotBeSameAs(monolith);

        // Сегментный путь: текущее поколение снято меткой — окна из него нет,
        // и никакого чтения старых сегментов
        (await _sut.ReadWindowAsync(csid, null, null, 3, null)).Should().BeNull(
            "версия та же — только явная инвалидация не даёт старому поколению ответить");
        _sut.ObservedSegmentReads.Should().Be(readsBefore, "старые сегменты не перечитываются");
    }

    // Та же длина записей байт-в-байт, другое содержимое: 150 кирилличных + один ASCII
    // вместо цифры в конце (тот же приём, что у монолитного теста).
    private static List<StoredMessage> HistorySameLen(int turns) =>
        [.. Enumerable.Range(0, turns).SelectMany(i => new StoredMessage[]
        {
            new StoredUserMessage(new string('в', 150) + "x"),
            new StoredTextMessage(new string('о', 150) + "x"),
            new StoredResultMessage("success", 10, i),
        })];

    // C5: сегментный LRU живёт в том же бюджете, что и монолитные снимки (общий
    // ChatHistoryReadCache, без второго независимого потолка). Масштаб: бюджет 3 МиБ,
    // порог сегментов 2 МиБ, сегменты ~1 МиБ. Монолитный снимок (2,5 МиБ) вытесняется
    // не другим монолитным снимком, а чтениями сегментов — это и есть общий учёт.
    [Fact]
    public async Task СегментыИМонолитныйСнимокВОдномБюджете_ПереполнениеВытесняетПоLRU()
    {
        var shared = new ChatHistoryService(new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
        {
            ["DataPath"] = Path.Combine(_tempDir, "projects.json"),
            ["History:ReadCacheBudgetMiB"] = "3",
            ["History:ReadCacheMaxFileMiB"] = "20",
        }).Build());
        var sut = new ChatHistorySegmentCache(shared, minFileBytes: 2L * 1024 * 1024, segmentBytes: 1024 * 1024);

        // Файл ниже порога сегментов, но заметный для бюджета: его территория — монолитный LRU
        var smallCsid = Guid.NewGuid().ToString("N");
        await shared.SaveAsync(smallCsid, BigHistory(1_800)); // ~1,85 МиБ
        var snapshot = await shared.LoadReadOnlyAsync(smallCsid);
        snapshot.Should().HaveCount(1_800);

        // Файл выше порога: ранняя страница читается сегментами (первый сегмент +
        // сегмент якоря обратного прохода ≈ 1,6 МиБ)
        var bigCsid = Guid.NewGuid().ToString("N");
        await shared.SaveAsync(bigCsid, BigHistory(3_500)); // ~3,6 МиБ
        (await sut.BuildAsync(bigCsid)).Should().NotBeNull();
        var window = await sut.ReadWindowAsync(bigCsid, null, null, 500, 500);
        window.Should().NotBeNull();
        window!.Start.Should().Be(0);
        window.Total.Should().Be(3_500);

        // 1,85 МиБ снимка + ~1,6 МиБ сегментов > 3 МиБ бюджета: старый снимок вытеснен
        // сегментными записями — тот же счётчик и та же гистерезис-trim, один на всех
        var again = await shared.LoadReadOnlyAsync(smallCsid);
        again.Should().NotBeSameAs(snapshot,
            "сегментные записи живут в том же бюджете: переполнение вытесняет по LRU без второго потолка");

        static List<StoredMessage> BigHistory(int n) =>
            [.. Enumerable.Range(0, n).Select(i => (StoredMessage)new StoredTextMessage("r" + i + "-" + new string('x', 1_000)))];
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

    // История с gate на втором чтении: первая (свободная) — сборка начального поколения,
    // вторая — пересборка после записи источника. Тест держит момент «пересборка идёт»
    // и проверяет присоединение к ней, а не гонку.
    private sealed class ВтораяЗадержкаИстории : ChatHistoryService
    {
        private readonly TaskCompletionSource _entered = new(TaskCreationOptions.RunContinuationsAsynchronously);
        private readonly TaskCompletionSource _release = new(TaskCreationOptions.RunContinuationsAsynchronously);
        private int _loadCount;

        public ВтораяЗадержкаИстории(IConfiguration config) : base(config) { }

        public Task Entered => _entered.Task;
        public void Release() => _release.TrySetResult();

        public override async Task<List<StoredMessage>> LoadAsync(string claudeSessionId)
        {
            if (System.Threading.Interlocked.Increment(ref _loadCount) == 2)
            {
                _entered.TrySetResult();
                await _release.Task;
            }
            return await base.LoadAsync(claudeSessionId);
        }
    }

    // История с семантикой LoadAsync ДО коммита нормализации (9cf5dd77e): читает файл
    // как есть, карточки не трогает. Так моделируется поколение, собранное старым
    // сервером и пережившее апгрейд (файл не менялся — версия поколения текущая).
    private sealed class ДоАпгрейдаИстория : ChatHistoryService
    {
        // Разбор без нормализации: те же naming/enum-настройки, что у приватного _opts сервиса
        private static readonly JsonSerializerOptions RawOpts = new(JsonSerializerDefaults.Web)
        {
            Converters = { new JsonStringEnumConverter(JsonNamingPolicy.CamelCase) },
        };

        public ДоАпгрейдаИстория(IConfiguration config) : base(config) { }

        public override async Task<List<StoredMessage>> LoadAsync(string claudeSessionId) =>
            JsonSerializer.Deserialize<List<StoredMessage>>(
                await File.ReadAllTextAsync(HistoryPath(claudeSessionId)), RawOpts)!;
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
