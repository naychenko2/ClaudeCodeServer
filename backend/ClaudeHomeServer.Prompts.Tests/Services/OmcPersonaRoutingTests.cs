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

    // --- И1: специальность-ключ реестра НЕ попадает в автоназначение штатного ревью ---
    // Guard SpecialtyKey != null → None стоит ДО RoleFallback: иначе роль «Ревьюер
    // корректности» подхватила бы штатные ревьюерские типы у пилота.

    [Fact]
    public void EffectiveSpecialty_КлючРеестра_NoneДоРолиРевьюера()
    {
        var ilya = new Persona
        {
            Name = "Илья", Role = "Ревьюер корректности",
            Specialty = PersonaSpecialty.None,
            SpecialtyKey = "localCorrectnessReviewer",
        };

        OmcPersonaRouting.EffectiveSpecialty(ilya)
            .Should().Be(PersonaSpecialty.None, "ключ реестра не угадывается по роли");
        OmcPersonaRouting.AgentTypesFor(OmcPersonaRouting.EffectiveSpecialty(ilya))
            .Should().BeEmpty("без специальности замещать нечего");
        OmcPersonaRouting.AgentTypesFor(
                OmcPersonaRouting.EffectiveSpecialty(ilya), executorCapable: true)
            .Should().BeEmpty();

        // Прежний RoleFallback по роли живёт только при пустом ключе (мутационная пара к guard'у)
        var legacy = new Persona { Name = "Кто-то", Role = "Ревьюер корректности" };
        OmcPersonaRouting.EffectiveSpecialty(legacy)
            .Should().Be(PersonaSpecialty.Reviewer, "угадывание по роли работает только при пустом ключе");
    }

    [Fact]
    public void BuildHint_КлючРеестра_ВТаблицуНеПопадает()
    {
        // Штатный ревьюер забирает critic/code-reviewer/security-reviewer; пилот с ключом
        // в таблицу не попадает вовсе — ни с ролью «Ревьюер корректности», ни сам по себе
        var gleb = new Persona
        {
            Name = "Глеб", Handle = "gleb", Role = "Код-ревьюер",
            Specialty = PersonaSpecialty.Reviewer,
        };
        var ilya = new Persona
        {
            Name = "Илья", Handle = "ilya", Role = "Ревьюер корректности",
            Specialty = PersonaSpecialty.None,
            SpecialtyKey = "localCorrectnessReviewer",
        };

        var hint = OmcPersonaRouting.BuildHint([gleb, ilya]);

        hint.Should().NotBeNull();
        hint.Should().Contain("oh-my-claudecode:critic");
        hint.Should().Contain("oh-my-claudecode:code-reviewer");
        hint.Should().Contain("oh-my-claudecode:security-reviewer");
        hint.Should().Contain("\"gleb\"", "типы закреплены за штатным ревьюером");
        hint.Should().NotContain("ilya", "специальность-ключ не участвует в замещении");
    }
}
