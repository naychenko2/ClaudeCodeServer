using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services.Prompts;
using FluentAssertions;

namespace ClaudeHomeServer.Tests.Services;

// Роутинг профильных исполнителей: DevOps-роль обязана резолвиться в DevopsExecutor,
// а не проваливаться в универсальный Executor (см. комментарий RoleFallback про
// порядок «профильные ДО общих»).
public class OmcPersonaRoutingTests
{
    [Theory]
    [InlineData("DevOps-инженер")]
    [InlineData("девопс")]
    [InlineData("SRE / инженер по надежности")]
    [InlineData("инфраструктурный разработчик")]
    public void EffectiveSpecialty_DevOpsРоли_НеПроваливаютсяВExecutor(string role)
    {
        var persona = new Persona { Role = role };

        OmcPersonaRouting.EffectiveSpecialty(persona)
            .Should().Be(PersonaSpecialty.DevopsExecutor,
                "профильные ключи стоят в RoleFallback раньше общих «разработчик»/«исполнитель»");
    }

    [Fact]
    public void AgentTypesFor_DevopsExecutor_НаборКакУПрофильныхИсполнителей()
    {
        OmcPersonaRouting.AgentTypesFor(PersonaSpecialty.DevopsExecutor, executorCapable: true)
            .Should().Equal("executor", "debugger", "git-master");
    }

    // --- И1: локальные пилоты-ревьюеры НЕ попадают в автоназначение штатного ревью ---
    // База (Reviewer) сохраняется для промпта и инструментов (PromptBaseOf), но в
    // SpecialtyToAgents для новых ключей строк нет — автозамещение на них не едет.

    [Theory]
    [InlineData(PersonaSpecialty.LocalCorrectnessReviewer)]
    [InlineData(PersonaSpecialty.LocalContractsReviewer)]
    public void AgentTypesFor_ЛокальныеРевьюеры_Пусто(PersonaSpecialty specialty)
    {
        OmcPersonaRouting.AgentTypesFor(specialty).Should().BeEmpty(
            $"{specialty}: в SpecialtyToAgents нет строки, база не применяется");
        OmcPersonaRouting.AgentTypesFor(specialty, executorCapable: true).Should().BeEmpty(
            $"{specialty}: executorCapable не добавляет типов без строки в ExecutorSpecialtyToAgents");
    }

    [Fact]
    public void BuildHint_ТриРевьюера_ТипыДостаютсяТолькоШтатному()
    {
        // Хинт со всеми тремя типами ревью: штатный ревьюер (Глеб) забирает critic/
        // code-reviewer/security-reviewer, локальные пилоты в таблицу не попадают вовсе
        var gleb = new Persona
        {
            Name = "Глеб", Handle = "gleb", Role = "Код-ревьюер",
            Specialty = PersonaSpecialty.Reviewer,
        };
        var ilya = new Persona
        {
            Name = "Илья", Handle = "ilya", Role = "Ревьюер корректности",
            Specialty = PersonaSpecialty.LocalCorrectnessReviewer,
        };
        var nina = new Persona
        {
            Name = "Ника", Handle = "nina", Role = "Ревьюер контрактов",
            Specialty = PersonaSpecialty.LocalContractsReviewer,
        };

        var hint = OmcPersonaRouting.BuildHint([gleb, ilya, nina]);

        hint.Should().NotBeNull();
        hint.Should().Contain("oh-my-claudecode:critic");
        hint.Should().Contain("oh-my-claudecode:code-reviewer");
        hint.Should().Contain("oh-my-claudecode:security-reviewer");
        hint.Should().Contain("\"gleb\"", "типы закреплены за штатным ревьюером");
        hint.Should().NotContain("ilya", "пилот не попадает в таблицу замещения");
        hint.Should().NotContain("nina", "пилот не попадает в таблицу замещения");
    }

    [Fact]
    public void EffectiveSpecialty_ЛокальныеРевьюеры_ЯвнаяСвоя()
    {
        // Явная специальность возвращается как есть — RoleFallback не срабатывает
        var ilya = new Persona
        {
            Name = "Илья", Role = "Ревьюер корректности",
            Specialty = PersonaSpecialty.LocalCorrectnessReviewer,
        };
        OmcPersonaRouting.EffectiveSpecialty(ilya)
            .Should().Be(PersonaSpecialty.LocalCorrectnessReviewer);

        // Fallback «ревьюер» по роли — только при Specialty=None (прежнее поведение)
        var legacy = new Persona { Name = "Кто-то", Role = "Ревьюер корректности" };
        OmcPersonaRouting.EffectiveSpecialty(legacy)
            .Should().Be(PersonaSpecialty.Reviewer, "угадывание по роли работает только при None");
    }
}
