using System.Text.Json;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services;
using FluentAssertions;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;

namespace ClaudeHomeServer.Tests.Services;

/// <summary>
/// Инварианты поля режима учёта веса токенов (User.SpendTokenMode) и сеттера UserStore.SetSpendTokenMode
/// без HTTP и хоста. Контракт: «full» и null — одно состояние (полный режим), хранится как null;
/// «effective» пишется как есть; значение переживает перезагрузку стора; старый users.json
/// без поля читается как null. Гонка: атомарная замена файла (JsonFileStore.Save) гарантирует,
/// что параллельный читатель всегда видит целый users.json — именно эту проверку мутация
/// «прямая неатомарная запись вместо JsonFileStore.Save» краснит.
/// </summary>
public class UserStoreSpendTokenModeTests : IDisposable
{
    private readonly string _tempDir = Path.Combine(Path.GetTempPath(), "ccs-userstore-spendmode_" + Guid.NewGuid().ToString("N"));

    public UserStoreSpendTokenModeTests() => Directory.CreateDirectory(_tempDir);

    public void Dispose()
    {
        if (Directory.Exists(_tempDir)) Directory.Delete(_tempDir, recursive: true);
    }

    private string UsersPath => Path.Combine(_tempDir, "users.json");

    private UserStore NewStore() => new(
        new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
        {
            ["DataPath"] = Path.Combine(_tempDir, "projects.json"),
        }).Build(),
        new Helpers.FakeHostEnvironment(),
        NullLogger<UserStore>.Instance);

    [Fact]
    public void НовоеПоле_ЧитаетсяКакNull()
    {
        var store = NewStore();
        var id = store.Add("user-null-" + Guid.NewGuid().ToString("N"), "password-1", "user").Id;

        store.GetById(id)!.SpendTokenMode.Should().BeNull("у нового пользователя режим не задан — полный по умолчанию");
    }

    [Fact]
    public void СтарыйФайлБезПоля_ЧитаетсяSPendTokenModeNull()
    {
        // users.json прежнего формата: поля spendTokenMode нет вовсе
        var legacy = """
            {"Version":1,"users":[{"Id":"legacy-user","Username":"legacy","PasswordHash":"x","Role":"user"}]}
            """;
        File.WriteAllText(UsersPath, legacy);

        var store = NewStore();

        store.GetById("legacy-user")!.SpendTokenMode.Should().BeNull("старая запись без поля читается как null");
    }

    [Fact]
    public void ЗначениеПереживаетПерезагрузку()
    {
        var store = NewStore();
        var id = store.Add("user-persist-" + Guid.NewGuid().ToString("N"), "password-1", "user").Id;

        store.SetSpendTokenMode(id, "effective").Should().BeTrue();

        var reloaded = NewStore();
        reloaded.GetById(id)!.SpendTokenMode.Should().Be("effective", "значение переживает перезагрузку стора");
    }

    [Fact]
    public void FullПишетсяКакNull_EffectiveКакЕсть()
    {
        var store = NewStore();
        var id = store.Add("user-full-" + Guid.NewGuid().ToString("N"), "password-1", "user").Id;

        store.SetSpendTokenMode(id, "effective").Should().BeTrue();
        store.GetById(id)!.SpendTokenMode.Should().Be("effective");

        store.SetSpendTokenMode(id, "full").Should().BeTrue();
        store.GetById(id)!.SpendTokenMode.Should().BeNull("«full» — дефолт, хранится как null");

        store.SetSpendTokenMode(id, null).Should().BeTrue();
        store.GetById(id)!.SpendTokenMode.Should().BeNull();
    }

    [Fact]
    public void НеКаноническийРежим_НеСохраняетсяКакЕсть()
    {
        var store = NewStore();
        var id = store.Add("user-mode-canon-" + Guid.NewGuid().ToString("N"), "password-1", "user").Id;

        // Другой регистр и неизвестное значение — не режимы: в сторе остаётся null (полный),
        // строка «Effective» как есть не сохраняется.
        store.SetSpendTokenMode(id, "Effective").Should().BeTrue();
        store.GetById(id)!.SpendTokenMode.Should().BeNull();
        store.SetSpendTokenMode(id, "bogus").Should().BeTrue();
        store.GetById(id)!.SpendTokenMode.Should().BeNull();

        using var doc = JsonDocument.Parse(File.ReadAllText(UsersPath));
        var stored = doc.RootElement.GetProperty("users").EnumerateArray()
            .Single(u => u.GetProperty("Id").GetString() == id)
            .TryGetProperty("SpendTokenMode", out var value) ? value.GetString() : null;
        stored.Should().BeNull("в файле нет неканонического значения");

        // Канонический ключ пишется как есть и читается обратно.
        store.SetSpendTokenMode(id, SpendTokenModes.Effective).Should().BeTrue();
        store.GetById(id)!.SpendTokenMode.Should().Be(SpendTokenModes.Effective);
    }

    [Fact]
    public void ПользователяНет_FalseИФайлЦел()
    {
        var store = NewStore();
        var id = store.Add("user-alive-" + Guid.NewGuid().ToString("N"), "password-1", "user").Id;

        store.SetSpendTokenMode("нет-такого", "effective").Should().BeFalse("пользователя нет — отказ без исключения");

        store.GetById(id)!.SpendTokenMode.Should().BeNull("отказ не записывает ничего");
        using var doc = JsonDocument.Parse(File.ReadAllText(UsersPath));
        UserIds(doc).Should().Contain(id, "отказ не теряет живых пользователей");
    }

    [Fact]
    public async Task ДваПараллельныхSetSpendTokenMode_ФайлЦелИВторойПользовательЖив()
    {
        var store = NewStore();
        var id1 = store.Add("user-race-one-" + Guid.NewGuid().ToString("N"), "password-1", "user").Id;
        var id2 = store.Add("user-race-two-" + Guid.NewGuid().ToString("N"), "password-1", "user").Id;

        for (var round = 0; round < 20; round++)
        {
            // Читатель гонится с двумя писателями: атомарная замена (временный файл + Move)
            // даёт ему только целый файл; неатомарная запись обрезала бы users.json
            // на середине — разбор упал бы.
            // Флаг остановки — CancellationToken: потокобезопасен, тест не может зависнуть
            // на чтении устаревшего флага.
            using var cts = new CancellationTokenSource();
            var reader = Task.Run(() =>
            {
                var reads = 0;
                while (!cts.IsCancellationRequested)
                {
                    using var doc = JsonDocument.Parse(File.ReadAllText(UsersPath));
                    var ids = UserIds(doc);
                    // Точное число пользователей не зашиваем (дефолтный admin — деталь стора):
                    // проверяем, что файл парсится и оба гонщика живы.
                    if (!ids.Contains(id1) || !ids.Contains(id2))
                        throw new InvalidOperationException(
                            $"users.json потерял пользователя: [{string.Join(", ", ids)}]");
                    reads++;
                }
                return reads;
            });

            var write1 = Task.Run(() => store.SetSpendTokenMode(id1, "effective"));
            var write2 = Task.Run(() => store.SetSpendTokenMode(id2, "effective"));
            var results = await Task.WhenAll(write1, write2);
            cts.Cancel();
            (await reader).Should().BeGreaterThan(0, "читатель успел прочитать файл хотя бы раз");

            results.Should().OnlyContain(r => r, "оба вызова нашли своих пользователей");
        }

        // После всех раундов: файл парсится, оба пользователя на месте, режим записан обоим
        using var final = JsonDocument.Parse(File.ReadAllText(UsersPath));
        UserIds(final).Should().Contain(new[] { id1, id2 }, "оба пользователя живы");
        store.GetById(id1)!.SpendTokenMode.Should().Be("effective");
        store.GetById(id2)!.SpendTokenMode.Should().Be("effective");
    }

    // Id всех пользователей файла users.json
    private static List<string?> UserIds(JsonDocument doc) =>
        doc.RootElement.GetProperty("users").EnumerateArray()
            .Select(u => u.GetProperty("Id").GetString()).ToList();
}
