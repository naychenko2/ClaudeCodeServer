using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services.Prompts;
using ClaudeHomeServer.Services.Turn;
using FluentAssertions;

namespace ClaudeHomeServer.Tests.Services.Turn;

// Паритет директивы и гейта (ADR-043 §3, инвариант I4): гейт секции orchestrator-directive
// читает РОВНО перенесённый флаг PromptSessionContext.OrchestratorRole (единственный расчёт
// — в TurnLaunchContextFactory) и не пересчитывает роль из Session. Мутация «второй расчёт
// OrchestratorRole в контрибьюторе» (IsEnabled из Session.PersonaId/TeamImplement) обязана
// покраснить первые два теста: флаг и Session в них разведены намеренно.
public class OrchestratorDirectiveParityTests
{
    private readonly OrchestratorDirectiveContributor _contributor = new();

    private static PromptSessionContext Ctx(Session session, bool orchestratorRole, bool isChild = false) =>
        new(session, "owner-1", null, "/root", OrchestratorRole: orchestratorRole, IsChild: isChild);

    [Fact]
    public void Гейт_ФлагИстина_СекцияЕсть_ДажеЕслиSessionПустой()
    {
        // Флаг истинна, а Session — пустой (ни PersonaId, ни TeamImplement): пересчёт из
        // Session дал бы false. Тест ловит мутацию «второй расчёт в контрибьюторе».
        var ctx = Ctx(new Session(), orchestratorRole: true);

        _contributor.IsEnabled(ctx).Should().BeTrue(
            "гейт читает перенесённый флаг OrchestratorRole, а не пересчитывает роль из Session");
    }

    [Fact]
    public void Гейт_ФлагЛожь_СекцииНет_ДажеЕслиУSessionЕстьПерсонаИШтаб()
    {
        // Флаг ложен, а Session выглядит как штаб с персоной: пересчёт из Session дал бы
        // true. Зеркальная мутация — гейт включил бы директиву обычному чату.
        var session = new Session { PersonaId = "p1", TeamImplement = new SessionTeamImplement() };
        var ctx = Ctx(session, orchestratorRole: false);

        _contributor.IsEnabled(ctx).Should().BeFalse(
            "гейт читает перенесённый флаг OrchestratorRole, а не пересчитывает роль из Session");
    }

    [Fact]
    public void Гейт_ДетскийХод_СекцииНет_ДажеЕслиФлагИстина()
    {
        // M2 (ADR-041 §4): директива оркестратора детскому ходу не нужна — гейт fail-closed
        // по IsChild; тип стоит в списке ClosedForChild сторожа PromptSectionContributorsChildGuardTests.
        var ctx = Ctx(new Session(), orchestratorRole: true, isChild: true);

        _contributor.IsEnabled(ctx).Should().BeFalse(
            "директива оркестратора детскому ходу не нужна (IsEnabled при IsChild=true == false)");
    }

    [Fact]
    public async Task Секция_КлючИТекст_ИзОднойТочки()
    {
        var ctx = Ctx(new Session { PersonaId = "p1" }, orchestratorRole: true);

        var contribution = (await _contributor.BuildAsync(ctx, "привет"))!;

        var section = contribution.Sections.Single();
        section.Key.Should().Be("orchestrator-directive");
        section.Text.Should().Be(OrchestratorDirective.SectionText,
            "текст директивы — одна точка (OrchestratorDirective.SectionText), без копий");
        section.InTurnTail.Should().BeFalse(
            "секция едет в системном блоке, не хвостом хода (ADR-043 §3)");
    }

    [Fact]
    public void Текст_СодержитЧетыреПравилаИЧтоВместо()
    {
        // Четыре правила + «что делать вместо» (ADR-043 §3): работа — задачей, поручения
        // только через трекер (не через Agent/Task/Workflow), проект не меняешь, при запрете
        // запуска — не обходить; вместо — задача/разведка/ASK-эскалация.
        OrchestratorDirective.SectionText.Should().Contain("Четыре правила");
        OrchestratorDirective.SectionText.Should().Contain("tasks_create");
        OrchestratorDirective.SectionText.Should().Contain("не меняешь ни одним путём");
        OrchestratorDirective.SectionText.Should().Contain("мимо трекера");
        OrchestratorDirective.SectionText.Should().Contain("Что делать вместо");
    }

    [Fact]
    public void Текст_ОркестраторНеИсполняетПорученияТолькоЧерезЗадачи()
    {
        // Усиление делегирования через трекер (задача «Закрепить делегирование через трекер…»):
        // оркестратор не исполняет даже мелкую работу и разведку; поручения — только через
        // tasks_create + tasks_run_executor, не через Agent/Task/Workflow; при запрете запуска
        // — сообщить о препятствии, не обходить.
        var text = OrchestratorDirective.SectionText;
        text.Should().Contain("не исполняешь",
            "оркестратор координирует, а не исполняет даже мелкую работу и разведку");
        text.Should().Contain("только через задачи",
            "поручения — только через задачи трекера");
        text.Should().Contain("tasks_run_executor",
            "запуск исполнителя — штатная дверь tasks_run_executor");
        text.Should().Contain("Agent, Task и Workflow",
            "имена агентских каналов прямо названы не-каналом поручений");
        text.Should().Contain("не обходи запрет",
            "при запрете запуска — сообщить о препятствии, не обходить");
        // Взаимоисключающих указаний нет: текст нигде не приглашает к самоисполнению
        // или к делегированию субагентом.
        text.Should().NotContain("делай сам");
        text.Should().NotContain("можешь сам");
        text.Should().NotContain("вызови Task");
        text.Should().NotContain("используй Agent");
    }
}