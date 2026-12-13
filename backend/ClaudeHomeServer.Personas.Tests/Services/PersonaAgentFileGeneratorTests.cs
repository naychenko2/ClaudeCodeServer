using ClaudeHomeServer.Tests.Helpers;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.Llm;
using FluentAssertions;
using Microsoft.Extensions.Configuration;

namespace ClaudeHomeServer.Tests.Services;

// Генерация .md-файла сабагента из персоны: frontmatter по фактической схеме CLI + тело
public class PersonaAgentFileGeneratorTests
{
    private static PersonaAgentFileGenerator MakeGenerator(ISpecialtyRegistry? registry = null)
    {
        var config = TestConfig.Build();
        return new PersonaAgentFileGenerator(
            new PersonaPromptBuilder(new LlmProviderRegistry(config), registry), registry);
    }

    // Контекст генерации: дефолт — web/codegraph выключены, tasks/notes включены,
    // без привязок и пина. Effort — усилие из пина PersonaSubagentPin (фича tier-effort):
    // в прод-коде его кладёт PersonaAgentFileSync, здесь тест задаёт его явно
    private static PersonaAgentFileContext Ctx(bool web = false, bool tasks = true,
        bool notes = true, bool codegraph = false, string? bindings = null, string? alias = null,
        string? effort = null) =>
        new(web, tasks, notes, codegraph, bindings, alias, effort);

    private static Persona MakePersona(string? model = null, bool memory = true,
        string? color = "purple", string? effort = null) => new()
        {
            Name = "Гефест",
            Role = "Мастер",
            Handle = "gefest",
            Description = "Кузнец и реализатор",
            Contract = new PersonaContract { Character = "Ты — мастер-кузнец.", Tone = "сухо и по делу" },
            Model = model,
            Effort = effort,
            MemoryEnabled = memory,
            Avatar = new PersonaAvatar { Color = color },
        };

    [Fact]
    public void Frontmatter_СодержитОбязательныеПоля()
    {
        var text = MakeGenerator().Generate(MakePersona(), Ctx());

        text.Should().StartWith("---");
        text.Should().Contain("name: gefest");
        text.Should().Contain("description: \"Мастер (Гефест) — Кузнец и реализатор");
        text.Should().Contain("tools: Read, Grep, Glob");
        text.Should().Contain("maxTurns: 25");
        text.Should().Contain("color: purple");
    }

    [Fact]
    public void Model_ПинитсяТолькоАлиасТиромИзКонтекста()
    {
        // Конкретный ID не пинится никогда (сабагент бежит на модели сессии);
        // из контекста приходит максимум алиас-тир (PersonaAgentFileSync.ModelAliasFor)
        MakeGenerator().Generate(MakePersona(model: "opus"), Ctx())
            .Should().NotContain("\nmodel:");
        MakeGenerator().Generate(MakePersona(model: "opus"), Ctx(alias: "opus"))
            .Should().Contain("\nmodel: opus");
    }

    [Fact]
    public void ModelAliasFor_ТолькоТирClaudeМоделей()
    {
        var config = TestConfig.Build(new Dictionary<string, string?>
        {
            ["LlmProviders:deepseek:DisplayName"] = "DeepSeek",
            ["LlmProviders:deepseek:AnthropicBaseUrl"] = "https://api.deepseek.com/anthropic",
            ["LlmProviders:deepseek:ApiKey"] = "sk-test",
            ["LlmProviders:deepseek:Models:0:Id"] = "deepseek-chat",
            ["LlmProviders:deepseek:Models:1:Id"] = "deepseek-sonnet-x",
        });
        var providers = new LlmProviderRegistry(config);

        PersonaAgentFileSync.ModelAliasFor(providers, "opus").Should().Be("opus");
        PersonaAgentFileSync.ModelAliasFor(providers, "claude-sonnet-5").Should().Be("sonnet");
        PersonaAgentFileSync.ModelAliasFor(providers, "claude-haiku-4-5-20251001").Should().Be("haiku");
        PersonaAgentFileSync.ModelAliasFor(providers, null).Should().BeNull();
        // Fable — такое же семейство: алиас fable CLI знает, сторонним его маппит BuildCliEnv
        PersonaAgentFileSync.ModelAliasFor(providers, "claude-fable-5").Should().Be("fable");
        // Незнакомое семейство Claude — не рискуем несуществующим алиасом
        PersonaAgentFileSync.ModelAliasFor(providers, "claude-mythos-5").Should().BeNull();
        PersonaAgentFileSync.ModelAliasFor(providers, "deepseek-chat").Should().BeNull();
        // Сторонняя модель с «sonnet» в имени — гейт по провайдеру, а не по подстроке
        PersonaAgentFileSync.ModelAliasFor(providers, "deepseek-sonnet-x").Should().BeNull();
    }

    [Fact]
    public void Effort_ТолькоПриЯвном()
    {
        // Усилие берётся из контекста (пин персоны), а не из persona.Effort напрямую:
        // путь запуска передаёт усилие выигравшей ячейки (фича tier-effort)
        MakeGenerator().Generate(MakePersona(), Ctx())
            .Should().NotContain("\neffort:");
        MakeGenerator().Generate(MakePersona(), Ctx(effort: "high"))
            .Should().Contain("effort: high");
        // persona.Effort без ячейки в контексте сам по себе в файл не попадает
        MakeGenerator().Generate(MakePersona(effort: "high"), Ctx())
            .Should().NotContain("\neffort:");
    }

    [Fact]
    public void McpServers_ТолькоПриПамяти()
    {
        MakeGenerator().Generate(MakePersona(memory: false), Ctx())
            .Should().NotContain("mcpServers");
        MakeGenerator().Generate(MakePersona(), Ctx())
            .Should().Contain("mcpServers: [pmem_gefest]");
    }

    [Fact]
    public void ГрафКода_ИнструментыИСервер_ТолькоПоФлагуКонтекста()
    {
        var with = MakeGenerator().Generate(MakePersona(), Ctx(codegraph: true));
        with.Should().Contain("mcp__codegraph__codegraph_find")
            .And.Contain("mcp__codegraph__codegraph_neighbors")
            .And.Contain("mcp__codegraph__codegraph_hubs");
        with.Should().Contain("mcpServers: [pmem_gefest, codegraph]");

        // Без памяти mcpServers не пропадает: codegraph объявляется сам по себе
        MakeGenerator().Generate(MakePersona(memory: false), Ctx(codegraph: true))
            .Should().Contain("mcpServers: [codegraph]");

        var without = MakeGenerator().Generate(MakePersona(), Ctx());
        without.Should().NotContain("mcp__codegraph__");
        without.Should().Contain("mcpServers: [pmem_gefest]");
    }

    [Fact]
    public void Цвет_МапитсяВДопустимыеCli()
    {
        // brown нет в палитре CLI — ближний orange
        MakeGenerator().Generate(MakePersona(color: "brown"), Ctx())
            .Should().Contain("color: orange");
        // неизвестный цвет — поле опускается
        MakeGenerator().Generate(MakePersona(color: "magenta"), Ctx())
            .Should().NotContain("\ncolor:");
    }

    [Fact]
    public void Description_ОднострочныйИЭкранированный()
    {
        var persona = MakePersona();
        persona.Description = "Стро\"ка с кавычками\nи переносом";

        var text = MakeGenerator().Generate(persona, Ctx());

        var descLine = text.Split('\n').First(l => l.StartsWith("description:"));
        descLine.Should().Contain("\\\"").And.NotContain("Стро\"ка с кавычками\nи");
    }

    [Fact]
    public void Тело_СодержитХарактерРамкуИПамять()
    {
        var text = MakeGenerator().Generate(MakePersona(), Ctx());
        var body = text[(text.IndexOf("---", 3, StringComparison.Ordinal) + 3)..];

        body.Should().Contain("Ты — Мастер по имени Гефест");        // идентичность из PersonaPromptBuilder
        body.Should().Contain("мастер-кузнец");                       // контракт
        body.Should().Contain("## Ты — консультант");                 // рамка
        body.Should().Contain("сам разговор ты не видишь");
        body.Should().Contain("mcp__pmem_gefest__memory_search");     // память
        body.Should().Contain("No such tool available");              // retry-hint
        body.Should().Contain("## Границы консультанта");
    }

    [Fact]
    public void Тело_СодержитИдентификаторПерсоны()
    {
        var persona = MakePersona();
        var text = MakeGenerator().Generate(persona, Ctx());

        text.Should().Contain("идентификатор персоны (personaId)")
            .And.Contain(persona.Id)
            .And.Contain("не разыскивая себя через personas_list");
    }

    [Fact]
    public void БезПамяти_НетСекцииПамяти()
    {
        var text = MakeGenerator().Generate(MakePersona(memory: false), Ctx());
        text.Should().NotContain("## Твоя память").And.NotContain("pmem_gefest");
    }

    [Fact]
    public void Память_НачинаетсяСRecall()
    {
        var text = MakeGenerator().Generate(MakePersona(), Ctx());
        text.Should().Contain("mcp__pmem_gefest__memory_recall");
        text.Should().Contain("tools:").And.Match(t => t.Contains("memory_recall"));
    }

    [Fact]
    public void ГейтыTasksNotes_РежутИнструменты()
    {
        var text = MakeGenerator().Generate(MakePersona(), Ctx(tasks: false, notes: false));
        text.Should().NotContain("mcp__tasks__").And.NotContain("mcp__notes__");

        var full = MakeGenerator().Generate(MakePersona(), Ctx());
        full.Should().Contain("mcp__tasks__tasks_list").And.Contain("mcp__notes__notes_read");
    }

    [Fact]
    public void БлокПривязок_ПопадаетВТело()
    {
        var block = "## Привязанные знания и правила\n- [проект] Когда: вопросы по коду → mcp__wsp__files_read";
        var text = MakeGenerator().Generate(MakePersona(), Ctx(bindings: block));
        text.Should().Contain("## Привязанные знания и правила")
            .And.Contain("Когда: вопросы по коду");

        MakeGenerator().Generate(MakePersona(), Ctx())
            .Should().NotContain("## Привязанные знания и правила");
    }

    [Fact]
    public void MaxTurns_И_РабочийДоступ_ТолькоПриFullИSpecialtyExecutorИлиTester()
    {
        var executorFull = MakePersona();
        executorFull.Access = PersonaAccess.Full;
        executorFull.Specialty = PersonaSpecialty.Executor;
        var executorText = MakeGenerator().Generate(executorFull, Ctx());
        executorText.Should().Contain("maxTurns: 50");
        executorText.Should().Contain("tools: Read, Grep, Glob, Write, Edit, Bash");
        executorText.Should().Contain("## Рабочий доступ исполнителя");

        var executorReadOnly = MakePersona();
        executorReadOnly.Access = PersonaAccess.ReadOnly;
        executorReadOnly.Specialty = PersonaSpecialty.Executor;
        var readOnlyText = MakeGenerator().Generate(executorReadOnly, Ctx());
        readOnlyText.Should().Contain("maxTurns: 25");
        readOnlyText.Should().NotContain("Write").And.NotContain("Edit").And.NotContain("Bash");
        readOnlyText.Should().NotContain("## Рабочий доступ исполнителя");

        var testerFull = MakePersona();
        testerFull.Access = PersonaAccess.Full;
        testerFull.Specialty = PersonaSpecialty.Tester;
        var testerText = MakeGenerator().Generate(testerFull, Ctx());
        testerText.Should().Contain("maxTurns: 50");
        testerText.Should().Contain("tools: Read, Grep, Glob, Write, Edit, Bash");
        testerText.Should().Contain("## Рабочий доступ исполнителя");

        var testerReadOnly = MakePersona();
        testerReadOnly.Access = PersonaAccess.ReadOnly;
        testerReadOnly.Specialty = PersonaSpecialty.Tester;
        var testerReadOnlyText = MakeGenerator().Generate(testerReadOnly, Ctx());
        testerReadOnlyText.Should().Contain("maxTurns: 25");
        testerReadOnlyText.Should().NotContain("Write").And.NotContain("Edit").And.NotContain("Bash");
        testerReadOnlyText.Should().NotContain("## Рабочий доступ исполнителя");

        var reviewerFull = MakePersona();
        reviewerFull.Access = PersonaAccess.Full;
        reviewerFull.Specialty = PersonaSpecialty.Reviewer;
        var reviewerText = MakeGenerator().Generate(reviewerFull, Ctx());
        reviewerText.Should().Contain("maxTurns: 25");
        reviewerText.Should().NotContain("Write").And.NotContain("Edit").And.NotContain("Bash");
        reviewerText.Should().NotContain("## Рабочий доступ исполнителя");
    }

    [Fact]
    public void Дисциплина_НейтральнаяДляСабагента()
    {
        // Дисциплина не зависит от модели персоны: файл общий для всех провайдеров
        var claude = MakeGenerator().Generate(MakePersona(model: "opus"), Ctx());
        var deepseek = MakeGenerator().Generate(MakePersona(model: "deepseek-chat"), Ctx());

        var claudeBody = claude[claude.IndexOf("## Ты — консультант", StringComparison.Ordinal)..];
        var deepseekBody = deepseek[deepseek.IndexOf("## Ты — консультант", StringComparison.Ordinal)..];
        claudeBody.Should().Be(deepseekBody);
        claude.Should().Contain("## Границы");   // NeverRules из универсального набора
        claude.Should().Contain("## Прагматизм"); // LeastChange
    }

    // И1: специальность-ключ реестра не замещает типы oh-my-claudecode (guard стоит до
    // RoleFallback) и не получает write-доступ — поведение берётся у Base (Reviewer).
    // Контракт записи доезжает до .md-файла (BuildForSubagent → BuildCore).
    [Fact]
    public void КлючРеестра_БезЗамещенияТиповITолькоЧтение()
    {
        var registry = new RegistryStub(new SpecialtyDefinition
        {
            Key = "localCorrectnessReviewer",
            Label = "Локальный ревьюер корректности",
            Base = PersonaSpecialty.Reviewer,
            Icon = "shield",
            Color = "red",
            Contract = new PersonaContract { Character = "Свой характер пилота." },
        });
        var persona = MakePersona();
        persona.Specialty = PersonaSpecialty.None;
        persona.SpecialtyKey = "localCorrectnessReviewer";
        persona.Contract = null; // слоты пусты — контракт берётся из записи реестра

        var text = MakeGenerator(registry).Generate(persona, Ctx());

        text.Should().NotContain("Замещает типы субагентов",
            "специальность-ключ не участвует в автоназначении — маршрутная строка не появляется");
        text.Should().Contain("maxTurns: 25");
        text.Should().NotContain("Write").And.NotContain("Edit").And.NotContain("Bash");
        text.Should().NotContain("## Рабочий доступ исполнителя");
        text.Should().Contain("Свой характер пилота.");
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
