using System.Text.Json;
using System.Text.Json.Serialization;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.Llm;
using FluentAssertions;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;

namespace ClaudeHomeServer.Tests.Services;

// Реестр специальностей-данных (B1a): хранение data/specialties.json, терпимая загрузка,
// валидация записи, резолв ключа (реестр → каталог → None), конкурентная запись под
// экземплярным write-локом и неизменность уже выданного читателю снимка.
public class SpecialtyRegistryStoreTests : IDisposable
{
    private readonly string _dir;

    public SpecialtyRegistryStoreTests()
    {
        _dir = Path.Combine(Path.GetTempPath(), "ccs_specialty_registry_" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(_dir);
    }

    public void Dispose()
    {
        if (Directory.Exists(_dir)) Directory.Delete(_dir, recursive: true);
    }

    private IConfiguration Config(string? dataDir = null) => new ConfigurationBuilder()
        .AddInMemoryCollection(new Dictionary<string, string?>
        {
            ["DataPath"] = Path.Combine(dataDir ?? _dir, "projects.json"),
        }).Build();

    private SpecialtyRegistryStore NewStore(string? dataDir = null) =>
        new(Config(dataDir), NullLogger<SpecialtyRegistryStore>.Instance);

    private static SpecialtyDefinition Def(string key, string label,
        PersonaSpecialty @base = PersonaSpecialty.Reviewer) => new()
    {
        Key = key,
        Label = label,
        Base = @base,
        Icon = "shield",
        Color = "red",
    };

    // --- Хранение и перезапуск ---

    [Fact]
    public void Upsert_ДвеЗаписи_ПереживаютПерезапуск_ФайлВерсия1()
    {
        var store = NewStore();
        store.Upsert("reviewPro", Def("reviewPro", "Ревьюер Pro")).Should().BeNull();
        store.Upsert("execPlus", Def("execPlus", "Исполнитель Plus", PersonaSpecialty.BackendExecutor)).Should().BeNull();

        store.All().Should().HaveCount(2);

        // Новый экземпляр на том же пути читает тот же файл — записи переживают рестарт
        var restarted = NewStore();
        restarted.All().Should().HaveCount(2);
        restarted.TryGetByKey("reviewPro", out var entry).Should().BeTrue();
        entry.Label.Should().Be("Ревьюер Pro");
        entry.Base.Should().Be(PersonaSpecialty.Reviewer);

        var file = JsonDocument.Parse(File.ReadAllText(Path.Combine(_dir, "specialties.json")));
        file.RootElement.GetProperty("Version").GetInt32().Should().Be(SpecialtyRegistryStore.FormatVersion);
        file.RootElement.GetProperty("Specialties").GetArrayLength().Should().Be(2);
    }

    [Fact]
    public void БитыйJson_ПустойРеестр_БезИсключения()
    {
        File.WriteAllText(Path.Combine(_dir, "specialties.json"), "{ это не json");

        var store = NewStore();

        store.All().Should().BeEmpty();
        store.Upsert("reviewPro", Def("reviewPro", "Ревьюер Pro")).Should().BeNull("стор после сбоя жив и снова пишет");
    }

    [Fact]
    public void НеизвестнаяВерсия_ПустойРеестр()
    {
        File.WriteAllText(Path.Combine(_dir, "specialties.json"),
            """{"Version":99,"Specialties":[{"Key":"reviewPro","Label":"X","Base":"reviewer","Icon":"shield","Color":"red"}]}""");

        NewStore().All().Should().BeEmpty("незнакомый формат не применяем — пустой реестр безопаснее");
    }

    // --- Резолв ключа ---

    [Fact]
    public void Resolve_РеестровыйКлюч_IsCustom_BehaviourBase_LabelИзЗаписи()
    {
        var store = NewStore();
        store.Upsert("localCorrectnessReviewer", Def("localCorrectnessReviewer", "Локальный ревьюер корректности")).Should().BeNull();

        var resolved = store.Resolve(new Persona
        {
            Specialty = PersonaSpecialty.None,
            SpecialtyKey = "localCorrectnessReviewer",
        });

        resolved.IsCustom.Should().BeTrue();
        resolved.Key.Should().Be("localCorrectnessReviewer");
        resolved.Behaviour.Should().Be(PersonaSpecialty.Reviewer);
        resolved.Label.Should().Be("Локальный ревьюер корректности");
        resolved.Entry.Should().NotBeNull();
    }

    [Fact]
    public void Resolve_НеизвестныйКлюч_BehaviourNone_FailClosed()
    {
        var resolved = NewStore().Resolve(new Persona
        {
            Specialty = PersonaSpecialty.None,
            SpecialtyKey = "noSuchSpecialty",
        });

        resolved.IsCustom.Should().BeFalse();
        resolved.Behaviour.Should().Be(PersonaSpecialty.None);
        resolved.Contract.Should().BeNull();
        resolved.Entry.Should().BeNull();
    }

    [Fact]
    public void Resolve_ВстроенныйКлюч_БезSpecialtyKey_ИзКаталога()
    {
        var resolved = NewStore().Resolve(new Persona { Specialty = PersonaSpecialty.BackendExecutor });

        resolved.IsCustom.Should().BeFalse();
        resolved.Key.Should().Be("backendExecutor");
        resolved.Behaviour.Should().Be(PersonaSpecialty.BackendExecutor);
        resolved.Label.Should().Be(SpecialtyCatalog.Label(PersonaSpecialty.BackendExecutor));
    }

    // --- Валидация записи ---

    [Theory]
    [InlineData("Bad-Key")]
    [InlineData("ab")]
    [InlineData("1start")]
    [InlineData("with space")]
    public void Upsert_КривойКлюч_Отказ(string key)
        => NewStore().Upsert(key, Def(key, "Подпись")).Should().NotBeNull();

    [Fact]
    public void Upsert_ПодписьПовторяетсяБезУчётаРегистра_Отказ()
    {
        var store = NewStore();
        store.Upsert("reviewPro", Def("reviewPro", "Ревьюер Pro")).Should().BeNull();

        store.Upsert("reviewTwo", Def("reviewTwo", "ревьюер pro")).Should().Be("Подпись уже занята: ревьюер pro");
        store.All().Should().ContainSingle("вторая запись не легла");
    }

    [Fact]
    public void Upsert_BaseNoneИлиНеВстроенный_Отказ()
    {
        var store = NewStore();
        store.Upsert("reviewPro", Def("reviewPro", "Ревьюер Pro", PersonaSpecialty.None)).Should().Contain("База специальности");
    }

    [Fact]
    public void Upsert_ЗначокИЦветВнеБелыхСписков_Отказ()
    {
        var store = NewStore();
        var badIcon = Def("reviewPro", "Ревьюер Pro");
        badIcon.Icon = "no-such-icon";
        store.Upsert("reviewPro", badIcon).Should().Contain("Неизвестный значок");

        var badColor = Def("reviewPro", "Ревьюер Pro");
        badColor.Color = "chartreuse";
        store.Upsert("reviewPro", badColor).Should().Contain("Неизвестный цвет");
    }

    // --- Seed-набор специальностей пилотов (ревью 625080ee, major 1) ---

    // Каждая запись seed-набора (реальный JSON, а не значения из кода) обязана проходить
    // валидацию того же стора: иначе данные, которыми фича заводит специальности, не
    // подходят собственному валидатору — правка записи через Upsert вернула бы 400.
    public static TheoryData<string> SeedKeys()
    {
        var keys = new TheoryData<string>();
        foreach (var entry in ReadSeed().Specialties) keys.Add(entry.Key);
        return keys;
    }

    [Theory]
    [MemberData(nameof(SeedKeys))]
    public void Upsert_ЗаписьSeedНабора_Принимается(string key)
    {
        var definition = ReadSeed().Specialties.Single(e => e.Key == key);
        var store = NewStore();

        store.Upsert(key, definition).Should().BeNull(
            $"запись seed-набора «{key}» обязана проходить валидацию стора");
        store.TryGetByKey(key, out var saved).Should().BeTrue();
        saved.Icon.Should().Be(definition.Icon);
        saved.Base.Should().Be(definition.Base);
        saved.Contract.Should().NotBeNull("контракт seed-записи читается целиком");
    }

    private static SpecialtyRegistryFile ReadSeed()
    {
        var path = Path.Combine(AppContext.BaseDirectory, "Fixtures", "specialties-seed.json");
        File.Exists(path).Should().BeTrue($"seed-файл обязан лежать рядом с тестовой сборкой: {path}");
        return JsonSerializer.Deserialize<SpecialtyRegistryFile>(File.ReadAllText(path),
            new JsonSerializerOptions
            {
                PropertyNameCaseInsensitive = true,
                Converters = { new JsonStringEnumConverter(JsonNamingPolicy.CamelCase) },
            })!;
    }

    [Fact]
    public void Upsert_СменаКлючаСуществующейЗаписи_Отказ()
    {
        var store = NewStore();
        store.Upsert("reviewPro", Def("reviewPro", "Ревьюер Pro")).Should().BeNull();

        var renamed = Def("otherKey", "Ревьюер Pro");
        store.Upsert("reviewPro", renamed).Should().Be("Ключ специальности изменить нельзя");
    }

    // --- Конкурентность: замок на экземпляр стора, а не на запрос ---

    [Fact]
    public async Task Upsert_ДваПараллельныхРазныхКлючей_ОбаВФайле()
    {
        var store = NewStore();

        // Повторяем раунды: без write-лока оба потока читают один снимок и одна запись
        // затирает другую. Барьер гарантирует одновременный старт каждого раунда.
        for (var round = 0; round < 20; round++)
        {
            var keyA = $"round{round}a";
            var keyB = $"round{round}b";
            using var barrier = new Barrier(2);
            var first = Task.Run(() =>
            {
                barrier.SignalAndWait();
                return store.Upsert(keyA, Def(keyA, $"Подпись A{round}"));
            });
            var second = Task.Run(() =>
            {
                barrier.SignalAndWait();
                return store.Upsert(keyB, Def(keyB, $"Подпись B{round}"));
            });
            var results = await Task.WhenAll(first, second);

            results[0].Should().BeNull();
            results[1].Should().BeNull();

            var restarted = NewStore();
            restarted.TryGetByKey(keyA, out _).Should().BeTrue($"ключ {keyA} не должен теряться");
            restarted.TryGetByKey(keyB, out _).Should().BeTrue($"ключ {keyB} не должен теряться");
        }

        NewStore().All().Should().HaveCount(40);
    }

    // --- Устаревший снимок: чтение отдаёт копию ---

    [Fact]
    public void Upsert_НеМеняетУжеВыданныйЧитателюСнимок()
    {
        var store = NewStore();
        store.Upsert("reviewPro", Def("reviewPro", "Старое имя")).Should().BeNull();

        var snapshot = store.All();
        var handed = snapshot.Single();
        store.TryGetByKey("reviewPro", out var earlier).Should().BeTrue();

        store.Upsert("reviewPro", Def("reviewPro", "Новое имя")).Should().BeNull();

        handed.Label.Should().Be("Старое имя", "уже выданный снимок не мутируется");
        earlier.Label.Should().Be("Старое имя");
        snapshot.Single().Label.Should().Be("Старое имя");
        store.TryGetByKey("reviewPro", out var fresh).Should().BeTrue();
        fresh.Label.Should().Be("Новое имя");
    }

    // --- Отказ записи не бросает исключение наружу ---

    [Fact]
    public void ОтказЗаписи_НеБросаетИсключение_СостояниеВПамятиОстаётся()
    {
        // Родитель DataPath — обычный файл: Directory.CreateDirectory на нём падает,
        // и JsonFileStore.Save не может записать стор. Это отказ диска/прав по сути.
        var blocker = Path.Combine(_dir, "blocker");
        File.WriteAllText(blocker, "not a directory");
        var store = new SpecialtyRegistryStore(
            Config(dataDir: blocker), NullLogger<SpecialtyRegistryStore>.Instance);

        var act = () => store.Upsert("reviewPro", Def("reviewPro", "Ревьюер Pro"));

        act.Should().NotThrow("отказ персистентности не должен ронять ход");
        store.All().Should().ContainSingle("состояние в памяти уже применено");
    }

    [Fact]
    public void Delete_УдаляетЗапись()
    {
        var store = NewStore();
        store.Upsert("reviewPro", Def("reviewPro", "Ревьюер Pro")).Should().BeNull();

        store.Delete("reviewPro").Should().BeNull();
        store.All().Should().BeEmpty();
        store.Delete("reviewPro").Should().Contain("не найдена");
    }
}
