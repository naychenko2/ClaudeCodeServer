using System.Text.Json;
using System.Text.Json.Serialization;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.Llm;
using ClaudeHomeServer.Tests.Helpers;
using FluentAssertions;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;
using Xunit;

namespace ClaudeHomeServer.Tests.Services;

// Сторож живого уровня персоны (решение 09.12.2026: решение 15.08.2026 «уровень →
// TierMedium» отменено, миграция PersonaManager.MigratePersonaModelTiers удалена).
// Persona.ModelTier — поле цепочки резолва (задача/этап → персона → специальность →
// место, ModelAssignmentResolver.PersonaModelDetailed): значение переживает перезагрузку
// стора, TierMedium при загрузке не меняется.
public class PersonaModelTierMigrationTests : IDisposable
{
    private readonly string _tempDir;

    public PersonaModelTierMigrationTests()
    {
        _tempDir = Path.Combine(Path.GetTempPath(), "persona_tier_migration_" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(_tempDir);
    }

    public void Dispose()
    {
        if (Directory.Exists(_tempDir)) Directory.Delete(_tempDir, recursive: true);
    }

    private string StorePath => Path.Combine(_tempDir, "personas.json");

    // Конфиг с общим DataPath: appsettings/users/specialty-settings/personas живут
    // в одной временной папке и переживают пересоздание менеджера (рестарт).
    private IConfiguration NewConfig() => TestConfig.Build(new Dictionary<string, string?>
    {
        ["DataPath"] = Path.Combine(_tempDir, "projects.json"),
        ["Ollama:Model"] = "",
    });

    private static readonly JsonSerializerOptions JsonOpts = new()
    {
        PropertyNameCaseInsensitive = true,
        Converters = { new JsonStringEnumConverter(JsonNamingPolicy.CamelCase) },
    };

    private void WriteStore(params Persona[] personas) =>
        File.WriteAllText(StorePath, JsonSerializer.Serialize(personas.ToList(), JsonOpts));

    private static Persona Stored(string id, string ownerId, ModelTier? tier,
        PersonaSpecialty specialty = PersonaSpecialty.None, string? tierMedium = null,
        DateTime? updatedAt = null) => new()
    {
        Id = id,
        OwnerId = ownerId,
        Name = id,
        Handle = id,
        ModelTier = tier,
        Specialty = specialty,
        TierMedium = tierMedium,
        UpdatedAt = updatedAt ?? DateTime.UtcNow,
    };

    private PersonaManager NewManager(IConfiguration config, UserStore users,
        AppSettingsService app, SpecialtySettingsStore specialty) =>
        new(config, NullLogger<PersonaManager>.Instance,
            userTiers: new UserModelTierResolver(users, app), specialty: specialty);

    [Fact]
    public void ЗначениеПереживаетПерезагрузкуСтора_TierMediumНеМеняется()
    {
        var config = NewConfig();
        var app = new AppSettingsService(config);
        app.Save(new AppSettings { ModelTierWeak = "instance-haiku" });
        var users = new UserStore(config, new FakeHostEnvironment(), NullLogger<UserStore>.Instance);
        var u1 = users.Add("u1", "password123", "user");
        users.SetModelTiers(u1.Id, strong: "user-opus", null, null);
        var specialty = ClaudeHomeServer.Tests.Helpers.TestSpecialtyStore.Create(config);
        specialty.SetGlobal(new SpecialtySettingsLayer
        {
            Specialties = { ["backendExecutor"] = new SpecialtyTemplateSettings { TierStrong = "spec-opus" } },
        });

        // Виктор — strong без специальности; Вера — strong со специальностью;
        // Игорь — medium со СВОЕЙ ячейкой TierMedium (миграция 15.08.2026 перезаписала бы её).
        var stamp = new DateTime(2026, 8, 1, 12, 0, 0, DateTimeKind.Utc);
        WriteStore(
            Stored("viktor", u1.Id, ModelTier.Strong, updatedAt: stamp),
            Stored("vera", u1.Id, ModelTier.Strong, PersonaSpecialty.BackendExecutor, updatedAt: stamp),
            Stored("igor", u1.Id, ModelTier.Medium, tierMedium: "cell-sonnet", updatedAt: stamp));

        var manager = NewManager(config, users, app, specialty);

        manager.Get("viktor", u1.Id)!.ModelTier.Should().Be(ModelTier.Strong,
            "уровень — живое поле цепочки: загрузка стор не очищает (миграция снята 09.12.2026)");
        manager.Get("vera", u1.Id)!.ModelTier.Should().Be(ModelTier.Strong);
        var igor = manager.Get("igor", u1.Id)!;
        igor.ModelTier.Should().Be(ModelTier.Medium);
        igor.TierMedium.Should().Be("cell-sonnet",
            "TierMedium не трогается: миграции «уровень → средняя ячейка» больше нет");
        manager.Get("viktor", u1.Id)!.TierMedium.Should().BeNull(
            "ячейки не заполняются ни у кого — разворот уровня живёт в резолвере");

        // Рестарт на том же сторе: значение и ячейка прежние — повторная «миграция» не проходит
        var restarted = NewManager(config, users, app, specialty);
        restarted.Get("viktor", u1.Id)!.ModelTier.Should().Be(ModelTier.Strong);
        restarted.Get("viktor", u1.Id)!.TierMedium.Should().BeNull();
        restarted.Get("igor", u1.Id)!.ModelTier.Should().Be(ModelTier.Medium);
        restarted.Get("igor", u1.Id)!.TierMedium.Should().Be("cell-sonnet");
    }
}