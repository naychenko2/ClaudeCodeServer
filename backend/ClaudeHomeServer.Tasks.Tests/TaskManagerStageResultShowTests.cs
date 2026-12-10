using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services.Tasks;
using FluentAssertions;

namespace ClaudeHomeServer.Tasks.Tests;

// S-BND: правило показа карточки результата этапа (TaskManager.IsStageResultShown) —
// единый резолвер StageGates. Таблица фиксирует само правило: публикация
// (TaskExecutionService.StageShowOf) и сверка (FeatureWatchService) зовут эту функцию,
// а root-сторож не пускает root-слой к StageGates/FeatureProjector напрямую.
// Мутация «при Show=false вернуть true» краснит строку Show=off таблицы.
public class TaskManagerStageResultShowTests
{
    private static FeatureWorkflow Route(bool? show) => new()
    {
        TemplateId = "test-show",
        Stages = [new RouteStage { Id = "plan", Role = TaskRoles.Plan, Title = "План", Show = show }],
    };

    [Theory]
    // Задача вне фичи: карточки нет — искать маршрут негде.
    [InlineData(false, true, null, false)]
    // Эпик без маршрута (легаси): Show считается включённым.
    [InlineData(true, false, null, true)]
    // Этап маршрута Show=false: карточки нет.
    [InlineData(true, true, false, false)]
    // Этап маршрута Show=true: карточка публикуется.
    [InlineData(true, true, true, true)]
    // Запись без поля Show (до графа): дефолт резолвера — true.
    [InlineData(true, true, null, true)]
    public void ПоказКарточки_Таблица(bool taskInFeature, bool epicHasRoute, bool? show, bool expected)
    {
        var task = new TaskItem
        {
            FeatureId = taskInFeature ? "f1" : null,
            Stage = new StageSnapshot { StageId = "plan" },
        };
        var epic = new TaskItem { Workflow = epicHasRoute ? Route(show) : null };

        TaskManager.IsStageResultShown(epic, task).Should().Be(expected);
    }
}