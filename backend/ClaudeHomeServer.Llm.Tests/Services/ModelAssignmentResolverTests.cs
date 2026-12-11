using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.Llm;
using ClaudeHomeServer.Tests.Helpers;
using FluentAssertions;
using Microsoft.Extensions.Logging.Abstractions;
using Xunit;

namespace ClaudeHomeServer.Tests.Services;

// Резолв модели по специальности-данным (B1a): персона с SpecialtyKey и Specialty=None
// идёт по записи ключа в слое настроек — модель и усилие выигравшей ячейки, источник
// specialty-cell. Наследования матриц от базы записи нет (только запись и DefaultSpecialty).
public class ModelAssignmentResolverTests
{
    private const string Owner = "user-1";

    private static (ModelAssignmentResolver Sut, SpecialtySettingsStore Specialty, SpecialtyRegistryStore Registry) Build()
    {
        var dir = Path.Combine(Path.GetTempPath(), "cc-tests", Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);
        var config = TestConfig.Build(new() { ["DataPath"] = Path.Combine(dir, "projects.json") });
        var app = new AppSettingsService(config);
        app.Save(new AppSettings
        {
            ModelTierStrong = "slot-strong",
            ModelTierMedium = "slot-medium",
            ModelTierWeak = "slot-weak",
        });
        var users = new UserStore(config, new FakeHostEnvironment(), NullLogger<UserStore>.Instance);
        var registry = new SpecialtyRegistryStore(config, NullLogger<SpecialtyRegistryStore>.Instance);
        var specialty = new SpecialtySettingsStore(config, users,
            NullLogger<SpecialtySettingsStore>.Instance, registry: registry);
        return (new ModelAssignmentResolver(app, userTiers: new UserModelTierResolver(users, app),
            specialty: specialty), specialty, registry);
    }

    private static SpecialtyDefinition Definition(string key) => new()
    {
        Key = key,
        Label = "Локальный ревьюер корректности",
        Base = PersonaSpecialty.Reviewer,
        Icon = "shield",
        Color = "red",
    };

    [Fact]
    public void Preview_СпециальностьДанных_МодельИУсилиеИзЗаписиКлюча()
    {
        var (sut, specialty, registry) = Build();
        registry.Upsert("localCorrectnessReviewer", Definition("localCorrectnessReviewer")).Should().BeNull();
        specialty.SetGlobal(new SpecialtySettingsLayer
        {
            Specialties =
            {
                ["localCorrectnessReviewer"] = new SpecialtyTemplateSettings
                {
                    DefaultTier = ModelTier.Strong,
                    TierStrong = "key-opus",
                    EffortStrong = "high",
                },
            },
        }).Should().BeNull();

        // Персона из приёмки B1a: ключ специальности-данных задан, enum — None.
        var persona = new Persona
        {
            Specialty = PersonaSpecialty.None,
            SpecialtyKey = "localCorrectnessReviewer",
        };

        var detail = sut.Preview("chat-persona", persona, persona.Specialty, Owner, null);

        detail.Model.Should().Be("key-opus");
        detail.Source.Should().Be(ModelAssignmentResolver.ModelSource.SpecialtyCell);
        detail.EffectiveTier.Should().Be(ModelTier.Strong);
        detail.TierOrigin.Should().Be("specialty");
        detail.Effort.Should().Be("high");
        detail.EffortSource.Should().Be(ModelAssignmentResolver.ModelSource.SpecialtyCell);
    }

    [Fact]
    public void PersonaRoute_СпециальностьДанных_ЕдетЧерезКлюч()
    {
        var (sut, specialty, registry) = Build();
        registry.Upsert("teamReviewer", Definition("teamReviewer")).Should().BeNull();
        specialty.SetGlobal(new SpecialtySettingsLayer
        {
            Specialties =
            {
                ["teamReviewer"] = new SpecialtyTemplateSettings
                {
                    DefaultTier = ModelTier.Medium,
                    TierMedium = "key-medium",
                    EffortMedium = "low",
                },
            },
        }).Should().BeNull();

        var (model, effort) = sut.PersonaRoute(new Persona
        {
            Specialty = PersonaSpecialty.None,
            SpecialtyKey = "teamReviewer",
        }, Owner);

        model.Should().Be("key-medium");
        effort.Should().Be("low");
    }
}
