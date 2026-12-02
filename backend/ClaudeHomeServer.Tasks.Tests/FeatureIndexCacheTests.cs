using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services.Tasks;
using ClaudeHomeServer.Services.Tasks.Projector;
using FluentAssertions;
using Microsoft.Extensions.Configuration;

namespace ClaudeHomeServer.Tasks.Tests;

// D2: кэш байтов ответа индекса (FeatureIndexCache) и ревизия содержимого стора
// (TaskManager.ContentRevision) — чистая половина: ключ, хеш снимка, ведро времени, LRU.
// Эндпоинт-половина (visibility, гонка мутации↔публикации, 503 до кэша) — в
// ClaudeHomeServer.Tests/Controllers/FeatureIndexByteCacheTests.cs (нужен хост с сессиями).
//
// Инварианты здесь:
//  • ContentRevision поднимается на каждой мутации/загрузке и НЕ равна TaskIndexSnapshot.Revision
//    (та поднимает только своп индексного ключа): правки Title/голоса её не касаются (c1);
//  • хеш снимка чувствителен к каждому полю FeatureIndexSession и не зависит от порядка
//    перечисления (c2);
//  • ведро времени — half-open [n·60,(n+1)·60): ровно +60 с — следующее ведро (c3);
//  • LRU на зрителя: потолок 64, вытеснение наименее свежего, hit продвигает запись (c5).
public class FeatureIndexCacheTests : IDisposable
{
    private readonly List<string> _dirs = [];
    private TaskManager _sut = null!;

    public FeatureIndexCacheTests() => NewStore();

    public void Dispose()
    {
        _sut.Dispose();
        foreach (var dir in _dirs)
            if (Directory.Exists(dir)) Directory.Delete(dir, recursive: true);
    }

    // Стор во временной папке (платформонезависимо): пути через Path.GetTempPath().
    private IConfiguration Config()
    {
        var dir = Path.Combine(Path.GetTempPath(), "fic_" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);
        _dirs.Add(dir);
        return new ConfigurationBuilder()
            .AddInMemoryCollection(new Dictionary<string, string?>
            {
                ["DataPath"] = Path.Combine(dir, "projects.json"),
            })
            .Build();
    }

    private void NewStore() => _sut = new TaskManager(Config());

    private TaskItem CreateEpic(string owner = "u") =>
        _sut.Create(null, owner, new CreateTaskRequest("эпик", Role: TaskRoles.Feature));

    private static FeatureIndexSession Session(string id = "s1") =>
        new(id, "t1", "p1", false, "m1", "per1", true);

    // ─── c1: ContentRevision ≠ TaskIndexSnapshot.Revision ────────────────────────────────────

    // Правки, не касающиеся индексного ключа (Title — мутация без смены ключа; голос —
    // SetFeatureNote вообще вне своп-механизма), поднимают ContentRevision и не двигают
    // Revision снимка: кэш индекса обязан инвалидироваться первой, второй — не может.
    // Мутация «убрать Interlocked.Increment в ScheduleSave» → красный на ContentRevision.
    [Fact]
    public void ContentRevision_ПравкиTitleИГолоса_ИндекснаяРевизияНеДвижется()
    {
        var epic = CreateEpic();
        var revAfterCreate = _sut.ContentRevision;
        var indexRevAfterCreate = _sut.CurrentIndexSnapshot.Revision;
        revAfterCreate.Should().BeGreaterThan(0, "создание — мутация стора");

        _sut.Update(epic.Id, new UpdateTaskRequest(Title: "переименован")).Should().NotBeNull();
        _sut.SetFeatureNote(epic.Id, "голос оркестратора", null, false, "prod", "running").Should().NotBeNull();

        _sut.ContentRevision.Should().Be(revAfterCreate + 2, "каждая мутация поднимает ревизию");
        _sut.CurrentIndexSnapshot.Revision.Should().Be(indexRevAfterCreate,
            "Title и голос не индексные ключи: снимок их не видит — ревизии разные");
    }

    // Мутация «убрать Interlocked.Increment в ScheduleSave» → красный здесь (no-op-правка
    // тоже поднимает — лишняя инвалидация разрешена, пропуск — нет).
    [Fact]
    public void ContentRevision_NoOpПравкаТожеПоднимает_ЛишняяИнвалидацияРазрешена()
    {
        var epic = CreateEpic();
        var before = _sut.ContentRevision;

        // PUT с теми же значениями: содержимое не меняется, счётчик — да (допустимо по условию).
        _sut.Update(epic.Id, new UpdateTaskRequest(Title: epic.Title)).Should().NotBeNull();

        _sut.ContentRevision.Should().BeGreaterThan(before);
    }

    // Мутация «убрать Interlocked.Increment в Load» → красный: загруженный стор отличается
    // от пустого корпуса, с которым начал конструктор.
    [Fact]
    public void ContentRevision_ЗагрузкаСтораПоднимаетРевизию()
    {
        var config = Config();
        using (var first = new TaskManager(config))
        {
            first.Create(null, "u", new CreateTaskRequest("эпик", Role: TaskRoles.Feature));
            first.Flush();
        }

        using var second = new TaskManager(config); // тот же стор с диска
        second.ContentRevision.Should().BeGreaterThanOrEqualTo(1,
            "загрузка — смена содержимого: первый читатель не видит ревизию пустого старта");
    }

    // ─── c2: хеш видимого снимка ──────────────────────────────────────────────────────────────

    [Fact]
    public void ХешСнимка_Стабилен_ИНеЗависитОтПорядкаЗаписей()
    {
        var a = Session("a"); var b = Session("b");
        FeatureIndexCache.HashSnapshot([a]).Should().Be(FeatureIndexCache.HashSnapshot([a]));
        FeatureIndexCache.HashSnapshot([a, b]).Should().Be(FeatureIndexCache.HashSnapshot([b, a]),
            "порядок перечисления словаря сессий не входит в ключ");
    }

    // Каждое поле снимка меняет хеш: архив, Busy (в т.ч. снятие признака), Model, PersonaId,
    // TaskId, ProjectId; null и пустая строка — разные значения.
    [Fact]
    public void ХешСнимка_ЧувствителенККаждомуПолю()
    {
        var baseLine = Session();
        var h0 = FeatureIndexCache.HashSnapshot([baseLine]);
        var variants = new[]
        {
            baseLine with { Archived = true },
            baseLine with { Busy = false },
            baseLine with { Busy = null },
            baseLine with { Model = "другая" },
            baseLine with { Model = null },
            baseLine with { Model = "" },
            baseLine with { PersonaId = "другая" },
            baseLine with { TaskId = null },
            baseLine with { TaskId = "" },
            baseLine with { ProjectId = null },
        };
        foreach (var v in variants)
            FeatureIndexCache.HashSnapshot([v]).Should().NotBe(h0, $"поле изменено: {v}");
    }

    // ─── c3: ведро времени ────────────────────────────────────────────────────────────────────

    // Границы half-open: ровно +60 с — следующее ведро; +59 с — то же.
    [Fact]
    public void TimeBucket_ГраницыПолуоткрытые()
    {
        var aligned = DateTime.UnixEpoch.AddSeconds(60 * 1000); // ровно граница ведра
        var bucket = FeatureIndexCache.TimeBucket(aligned);
        FeatureIndexCache.TimeBucket(aligned.AddSeconds(59)).Should().Be(bucket);
        FeatureIndexCache.TimeBucket(aligned.AddSeconds(60)).Should().Be(bucket + 1,
            "ровно ведро — уже следующее ([from, to))");
    }

    // Ключ различает ведра: тот же контент в другом ведре — другой ключ (время — часть ключа).
    [Fact]
    public void Ключ_РазличаетВедраВремени()
    {
        var aligned = DateTime.UnixEpoch.AddSeconds(60 * 1000);
        var k1 = FeatureIndexCache.KeyOf("u", null, 1, [], aligned);
        var k2 = FeatureIndexCache.KeyOf("u", null, 1, [], aligned.AddSeconds(60));
        k1.Should().NotBe(k2);
        k1.TimeBucket.Should().NotBe(k2.TimeBucket);
    }

    // Через полное ведро смена гарантирована с любой точки внутри него: кэш ответа не может
    // отдать тело старше полного ведра — запаздывание зависящих от «сейчас» полей ≤60 с (c3).
    [Fact]
    public void Ведро_СменаГарантированаЧерезПолноеВедро()
    {
        var mid = DateTime.UnixEpoch.AddSeconds(60 * 7 + 30); // середина ведра
        FeatureIndexCache.TimeBucket(mid.AddSeconds(60)).Should().BeGreaterThan(FeatureIndexCache.TimeBucket(mid));
        FeatureIndexCache.TimeBucket(mid.AddSeconds(29)).Should().Be(FeatureIndexCache.TimeBucket(mid),
            "остаток ведра внутри него — то же ведро: пересчёт не чаще ведра");
    }

    // Пороговое поле («тихо» ≥ 24 ч) флиппает по инжекции now в BuildIndex. С предыдущим
    // тестом это и есть «запаздывание ≤60 с»: новый ключ — следующее ведро, то есть не позже
    // полного ведра после пересечения порога.
    [Fact]
    public void ПорогТихого_ФлиппаетПоИнжекцииNow_ЗначитВСледующемВедре()
    {
        var epic = CreateEpic();
        var projector = new FeatureProjector(_sut);
        bool QuietAt(DateTime now) =>
            projector.BuildIndex("u", [], null, now).Features.Single(f => f.FeatureId == epic.Id).Quiet;

        QuietAt(epic.CreatedAt).Should().BeFalse("созданная только что фича не «тихо»");
        QuietAt(epic.CreatedAt + FeatureProjector.QuietThreshold + TimeSpan.FromSeconds(1))
            .Should().BeTrue("пересечение порога видно построению с этим now");
    }

    // ─── c5: LRU на зрителя ───────────────────────────────────────────────────────────────────

    private static FeatureIndexCache.Key KeyOf(string userId, long rev) =>
        new(userId, null, rev, "h", 1, FeatureIndexCache.FormatVersion);

    // 65 ключей одного зрителя: потолок 64, вытеснен наименее свежий (первый).
    // Мутация «поднять потолок выше 64» / «не вытеснять голову» → красный.
    [Fact]
    public void LRU_Переполнение_ВытесняетНаименееСвежий_Потолок64()
    {
        FeatureIndexCache.Clear();
        var user = "lru-" + Guid.NewGuid().ToString("N");
        for (var i = 0; i < FeatureIndexCache.MaxPerViewer + 1; i++)
            FeatureIndexCache.Put(KeyOf(user, i), [(byte)i]);

        FeatureIndexCache.CountForTests(user).Should().Be(FeatureIndexCache.MaxPerViewer);
        FeatureIndexCache.TryGet(KeyOf(user, 0), out _).Should().BeFalse("первый вытеснен");
        FeatureIndexCache.TryGet(KeyOf(user, 1), out var b1).Should().BeTrue();
        b1.Should().Equal((byte)1);
        FeatureIndexCache.TryGet(KeyOf(user, 64), out var b64).Should().BeTrue();
        b64.Should().Equal((byte)64);
    }

    // Hit продвигает запись: обращённый первым не вытесняется следующим переполнением.
    [Fact]
    public void LRU_HitПродвигает_ОбращённыйПервымВыживает()
    {
        FeatureIndexCache.Clear();
        var user = "lru-" + Guid.NewGuid().ToString("N");
        for (var i = 0; i < FeatureIndexCache.MaxPerViewer; i++)
            FeatureIndexCache.Put(KeyOf(user, i), [(byte)i]);

        FeatureIndexCache.TryGet(KeyOf(user, 0), out _).Should().BeTrue(); // самый старый — стал свежим
        FeatureIndexCache.Put(KeyOf(user, 64), [(byte)64]); // переполнение

        FeatureIndexCache.TryGet(KeyOf(user, 0), out _).Should().BeTrue("hit продвинул его");
        FeatureIndexCache.TryGet(KeyOf(user, 1), out _).Should().BeFalse("вытеснен теперь он");
    }

    // Тела разных зрителей не смешиваются: ключ другого зрителя не берёт это же тело.
    [Fact]
    public void LRU_МежпользовательскогоКэшаНет()
    {
        FeatureIndexCache.Clear();
        var a = "u-" + Guid.NewGuid().ToString("N");
        var b = "u-" + Guid.NewGuid().ToString("N");
        FeatureIndexCache.Put(KeyOf(a, 1), [1]);
        FeatureIndexCache.TryGet(KeyOf(b, 1), out _).Should().BeFalse();
    }
}
