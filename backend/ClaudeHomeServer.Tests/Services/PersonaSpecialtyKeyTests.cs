using System.Text.Json.Nodes;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.Llm;
using ClaudeHomeServer.Services.Mcp.Http;
using FluentAssertions;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;

namespace ClaudeHomeServer.Tests.Services;

// B1b: единственный разбор строки specialty, инвариант Д1 на записи персоны, сброс слоя
// секций по смене ключа и пропуск персон с ключом миграцией наследования прав.
public class PersonaSpecialtyKeyTests : IDisposable
{
    private const string Owner = "owner-1";
    private const string CustomKey = "localCorrectnessReviewer";

    private readonly string _dir;
    private readonly IConfiguration _config;
    private readonly SpecialtyRegistryStore _registry;
    private readonly PersonaManager _personas;

    public PersonaSpecialtyKeyTests()
    {
        _dir = Path.Combine(Path.GetTempPath(), "ccs_specialty_key_" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(_dir);
        _config = new ConfigurationBuilder()
            .AddInMemoryCollection(new Dictionary<string, string?>
            {
                ["DataPath"] = Path.Combine(_dir, "projects.json"),
                ["PersonasPath"] = Path.Combine(_dir, "personas.json"),
            }).Build();
        _registry = new SpecialtyRegistryStore(_config, NullLogger<SpecialtyRegistryStore>.Instance);
        _personas = new PersonaManager(_config);
    }

    public void Dispose()
    {
        if (Directory.Exists(_dir)) Directory.Delete(_dir, recursive: true);
    }

    // Запись реестра с базой Reviewer — минимальный валидный набор полей
    private void SeedCustom() =>
        _registry.Upsert(CustomKey, new SpecialtyDefinition
        {
            Key = CustomKey,
            Label = "Локальный ревьюер корректности",
            Description = "Пилот",
            Base = PersonaSpecialty.Reviewer,
            Icon = "shield",
            Color = "red",
        }).Should().BeNull();

    // --- Разборщик ---

    [Fact]
    public void Парсер_ВстроенныйКлюч_ДаётEnumБезКлюча()
    {
        var parsed = SpecialtyRefParser.Parse("reviewer");

        parsed.IsError.Should().BeFalse();
        parsed.Specialty.Should().Be(PersonaSpecialty.Reviewer);
        parsed.SpecialtyKey.Should().BeNull("встроенный ключ в SpecialtyKey не хранится (Д1)");
        parsed.Key.Should().Be("reviewer");
    }

    [Fact]
    public void Парсер_КлючРеестра_ДаётКлючИNone()
    {
        SeedCustom();

        var parsed = SpecialtyRefParser.Parse(CustomKey, _registry);

        parsed.IsError.Should().BeFalse();
        parsed.Specialty.Should().Be(PersonaSpecialty.None, "Д1: ключ ⇒ Specialty = None");
        parsed.SpecialtyKey.Should().Be(CustomKey);
        parsed.Key.Should().Be(CustomKey);
    }

    [Fact]
    public void Парсер_Неизвестный_ОтказСоСпискомИзвестных()
    {
        SeedCustom();

        var parsed = SpecialtyRefParser.Parse("ghost", _registry);

        parsed.IsError.Should().BeTrue();
        parsed.Error.Should().Contain("Неизвестная специальность: ghost");
        parsed.Error.Should().Contain("reviewer", "встроенные ключи перечислены");
        parsed.Error.Should().Contain(CustomKey, "ключи реестра перечислены");
    }

    [Theory]
    [InlineData(null)]
    [InlineData("")]
    [InlineData("none")]
    public void Парсер_ПустойИлиNone_ДаётNone(string? raw)
    {
        var parsed = SpecialtyRefParser.Parse(raw);

        parsed.IsError.Should().BeFalse();
        parsed.Specialty.Should().Be(PersonaSpecialty.None);
        parsed.SpecialtyKey.Should().BeNull();
        parsed.Key.Should().Be("none");
    }

    // --- Д1 на записи персоны ---

    [Fact]
    public void Create_СКлючомРеестра_ПишетКлючИОставляетEnumNone()
    {
        var persona = CreatePersona(PersonaSpecialty.Reviewer, specialtyKey: CustomKey);

        persona.Specialty.Should().Be(PersonaSpecialty.None, "Д1: SpecialtyKey != null ⇒ Specialty = None");
        persona.SpecialtyKey.Should().Be(CustomKey);
    }

    [Fact]
    public void Create_ВстроенныйКлючВSpecialtyKey_НеХранится()
    {
        var persona = CreatePersona(PersonaSpecialty.None, specialtyKey: "reviewer");

        persona.Specialty.Should().Be(PersonaSpecialty.Reviewer);
        persona.SpecialtyKey.Should().BeNull("встроенный ключ нормализуется в enum");
    }

    [Fact]
    public void Update_СменаНаКлючРеестраИОбратно_ДержитД1()
    {
        var persona = CreatePersona(PersonaSpecialty.Executor);

        var keyed = _personas.Update(persona.Id, Owner, name: null, role: null, description: null,
            systemPrompt: null, model: null, effort: null, scope: null, projectId: null,
            color: null, greeting: null, memoryEnabled: null, specialtyKey: CustomKey);
        keyed.Specialty.Should().Be(PersonaSpecialty.None);
        keyed.SpecialtyKey.Should().Be(CustomKey);

        var back = _personas.Update(persona.Id, Owner, name: null, role: null, description: null,
            systemPrompt: null, model: null, effort: null, scope: null, projectId: null,
            color: null, greeting: null, memoryEnabled: null, specialty: PersonaSpecialty.Reviewer);
        back.Specialty.Should().Be(PersonaSpecialty.Reviewer);
        back.SpecialtyKey.Should().BeNull("встроенная специальность ключ не держит");
    }

    [Fact]
    public void Update_СменаКлюча_СбрасываетСвоиСекции()
    {
        var persona = CreatePersona(PersonaSpecialty.Reviewer,
            promptSections: [new PromptSectionOverride("roleRules", null, "свой текст")]);
        persona.PromptSections.Should().NotBeNull();

        var updated = _personas.Update(persona.Id, Owner, name: null, role: null, description: null,
            systemPrompt: null, model: null, effort: null, scope: null, projectId: null,
            color: null, greeting: null, memoryEnabled: null, specialtyKey: CustomKey);

        updated.SpecialtyKey.Should().Be(CustomKey);
        updated.PromptSections.Should().BeNull("тексты секций ролевые — при смене ключа сбрасываются");
    }

    [Fact]
    public void ResetsPromptSections_СравниваетЭффективныеКлючи()    {
        var keyed = new Persona
        {
            Specialty = PersonaSpecialty.None,
            SpecialtyKey = CustomKey,
            PromptSections = [new PromptSectionOverride("roleRules", null, "текст")],
        };

        PersonaManager.ResetsPromptSections(keyed, CustomKey).Should().BeFalse("та же специальность");
        PersonaManager.ResetsPromptSections(keyed, "reviewer").Should().BeTrue("смена ключа");

        var builtIn = new Persona
        {
            Specialty = PersonaSpecialty.Reviewer,
            PromptSections = [new PromptSectionOverride("roleRules", null, "текст")],
        };
        PersonaManager.ResetsPromptSections(builtIn, "reviewer").Should().BeFalse();
        PersonaManager.ResetsPromptSections(builtIn, "planner").Should().BeTrue();
    }

    // --- MCP ---

    [Fact]
    public void McpUpdate_ПрокидываетСтрокуСпециальностиКакЕсть()
    {
        var args = new JsonObject { ["id"] = "p1", ["specialty"] = CustomKey };

        var request = PersonasToolset.BuildUpdateRequest(args, sessionProjectId: null);

        request.Should().NotBeNull();
        request!.Specialty.Should().Be(CustomKey,
            "MCP не разбирает ключ у себя — строка идёт в общий SpecialtyRefParser CRUD-сервиса");
    }

    // --- Миграция ---

    [Fact]
    public void Миграция_ПропускаетПерсонуСКлючом()
    {
        SeedCustom();
        var keyed = CreatePersona(PersonaSpecialty.None, specialtyKey: CustomKey);

        var plan = PersonaSpecialtyMigration.Build(
            _personas.GetAllInternal(),
            (_, _) => null);

        plan.Decisions.Should().NotContain(d => d.PersonaId == keyed.Id,
            "персону с ключом специальности-данных миграция не пересматривает");
    }

    // --- Помощники ---

    private Persona CreatePersona(PersonaSpecialty specialty, string? specialtyKey = null,
        List<PromptSectionOverride>? promptSections = null) =>
        _personas.Create(Owner, "Тест " + Guid.NewGuid().ToString("N")[..6], null, null, null,
            null, null, PersonaScope.Global, null, null, null, memoryEnabled: true,
            specialty: specialty, promptSections: promptSections, specialtyKey: specialtyKey);
}
