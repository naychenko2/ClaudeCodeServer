using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.Composition;
using ClaudeHomeServer.Services.Llm;
using ClaudeHomeServer.Services.Turn;
using FluentAssertions;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;
using Moq;

namespace ClaudeHomeServer.Tests.Services.Turn;

// B1a2: специальность-ключ реестра тоже даёт секции промпта. Дефолты секций берутся из
// записи реестра (promptSections), незаданное — от базы записи (Reviewer). Для ключа
// пилота-ревьюера включена только навигация по коду: codeGraph=on, history/processes/roleRules=off.
public class PromptSectionsKeyTests
{
    private const string Owner = "owner-1";
    private const string Key = "localCorrectnessReviewer";

    private static SpecialtyDefinition Entry() => new()
    {
        Key = Key,
        Label = "Локальный ревьюер корректности",
        Base = PersonaSpecialty.Reviewer,
        Icon = "shield",
        Color = "red",
        PromptSections =
        [
            new SpecialtyPromptSection { Id = "history", Enabled = false },
            new SpecialtyPromptSection { Id = "codeGraph", Enabled = true },
            new SpecialtyPromptSection { Id = "processes", Enabled = false },
            new SpecialtyPromptSection { Id = "roleRules", Enabled = false },
        ],
    };

    private static (PromptSectionsContributor Sut, ISpecialtyRegistry Registry) Build()
    {
        var dir = Path.Combine(Path.GetTempPath(), "ccs_key_sections_" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);
        var registry = new RegistryStub(Entry());
        var config = new ConfigurationBuilder()
            .AddInMemoryCollection(new Dictionary<string, string?>
            {
                ["DataPath"] = Path.Combine(dir, "projects.json"),
            }).Build();
        var store = new SpecialtySettingsStore(config, new Mock<IUserStore>().Object,
            NullLogger<SpecialtySettingsStore>.Instance, registry: registry);
        return (new PromptSectionsContributor(new SpecialtyPromptSectionProvider(store), registry),
            registry);
    }

    private static Persona KeyPersona() => new()
    {
        Id = "p1",
        Specialty = PersonaSpecialty.None,
        SpecialtyKey = Key,
    };

    private static PromptSessionContext Ctx(Persona persona) =>
        new(new Session(), Owner, persona, null, HasMemoryMcp: true);

    [Fact]
    public void КлючРеестра_ДаётСекции_CodeGraphВключён_ОстальныеВыключены()
    {
        var (sut, _) = Build();
        var persona = KeyPersona();

        sut.IsEnabled(Ctx(persona)).Should().BeTrue("ключ реестра — такая же специальность");

        var states = sut.EffectiveSectionsFor(Owner, persona);
        states.Should().HaveCount(4);

        states.Single(s => s.Id == "codeGraph").Enabled.Should().BeTrue(
            "дефолт записи: навигация по коду включена");
        states.Single(s => s.Id == "history").Enabled.Should().BeFalse("дефолт записи: история выключена");
        states.Single(s => s.Id == "processes").Enabled.Should().BeFalse("дефолт записи: процессы выключены");
        states.Single(s => s.Id == "roleRules").Enabled.Should().BeFalse("дефолт записи: правила роли выключены");

        // Текст незадан записью — берётся у базы (Reviewer), без дублей в коде
        states.Single(s => s.Id == "codeGraph").Text.Should().Be(
            SpecialtyPromptPresets.DefaultText("codeGraph", PersonaSpecialty.Reviewer));
    }

    [Fact]
    public async Task КлючРеестра_ВТекстХодаИдётТолькоВключённаяСекция()
    {
        var (sut, _) = Build();
        var persona = KeyPersona();

        var result = await sut.BuildAsync(Ctx(persona), null);

        var text = result!.Sections.Single(s => s.Key == "prompt-sections").Text;
        text.Should().Contain("codegraph_");
        text.Should().NotContain("dossier_lookup", "секция истории выключена записью");
        text.Should().NotContain("Спорь с решением", "правила роли выключены записью");
    }

    private sealed class RegistryStub(params SpecialtyDefinition[] entries) : ISpecialtyRegistry
    {
        private readonly Dictionary<string, SpecialtyDefinition> _byKey =
            entries.ToDictionary(e => e.Key, StringComparer.OrdinalIgnoreCase);

        public IReadOnlyList<SpecialtyDefinition> All() => _byKey.Values.ToList();

        public bool TryGetByKey(string? key, out SpecialtyDefinition definition)
        {
            definition = null!;
            return !string.IsNullOrWhiteSpace(key) && _byKey.TryGetValue(key.Trim(), out definition!);
        }

        public ResolvedSpecialty Resolve(Persona persona)
        {
            var key = string.IsNullOrWhiteSpace(persona.SpecialtyKey)
                ? SpecialtyCatalog.KeyOf(persona.Specialty)
                : persona.SpecialtyKey.Trim();
            if (TryGetByKey(key, out var definition))
                return new ResolvedSpecialty(definition.Key, definition.Label, true,
                    definition.Base, definition.Contract, definition);
            if (SpecialtyCatalog.TryGetByKey(key, out var entry))
                return new ResolvedSpecialty(entry.Key, entry.Label, false, entry.Specialty);
            return new ResolvedSpecialty(key, key, false, PersonaSpecialty.None);
        }
    }
}
