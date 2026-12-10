using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services;
using FluentAssertions;

namespace ClaudeHomeServer.Tests.Services;

// И1: подсказка генератору команды (PersonasCrudService.BuildTeamPrompt) НЕ дополняется
// новыми ключами специальностей — генератор не должен предлагать локальных пилотов-ревьюеров сам
public class TeamGeneratorSpecialtyHintTests
{
    [Fact]
    public void BuildTeamPrompt_НеСодержитНовыхКлючей()
    {
        var project = new Project { Name = "Тест" };

        var prompt = PersonasCrudService.BuildTeamPrompt(project, "Собери команду");

        prompt.Should().NotContain("localCorrectnessReviewer",
            "пилоты не должны предлагаться генератором сами");
        prompt.Should().NotContain("localContractsReviewer");
        // Прежний перечень ключей сохранён без изменений
        prompt.Should().Contain(
            "analyst, planner, reviewer, executor, secretary, coordinator, mentor, designer, consultant, librarian");
    }
}