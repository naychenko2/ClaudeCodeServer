using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services.Tasks.Projector;

namespace ClaudeHomeServer.Tasks.Tests;

// Золотые тесты FeatureCoverage (разрез «требования фичи и сходимость» §2.3, шаг 3A):
// вычитание объединения Covers из требований эпика. Эталон — контракт карточки 3A:
// «без R поля нет; R1,R2,R3 при Covers=[R2] дважды → [R1,R3]; при полном покрытии → [];
// автокритерии final, чужая фича и ревью не закрывают R». Порядок результата — по эпику.
public class FeatureCoverageTests
{
    // Эпик с требованиями R1…Rn (Acceptance — требования фичи, разрез §1).
    private static TaskItem Epic(params string[] requirements) => new()
    {
        Id = "epic-1",
        Role = TaskRoles.Feature,
        Acceptance = requirements.Select(r => new AcceptanceCriterion(r, "текст " + r)).ToList(),
    };

    // Задача фичи с критериями приёмки (критерий: id, список Covers).
    private static TaskItem TaskOf(string id, string role, string? featureId,
        params (string CriterionId, List<string>? Covers)[] criteria) => new()
    {
        Id = id,
        Role = role,
        FeatureId = featureId,
        Acceptance = criteria
            .Select(c => new AcceptanceCriterion(c.CriterionId, "критерий", c.Covers))
            .ToList(),
    };

    // Контракт: без требований (R) расчёт пропускается — поля нет (null), что бы ни
    // лежало в шагах/под-задачах.
    [Fact]
    public void Of_БезТребованийEPика_ПоляНет()
    {
        var epic = Epic();
        var step = TaskOf("s1", TaskRoles.Step, "epic-1", ("c1", ["R1"]));

        FeatureCoverage.Of(epic, [step]).Should().BeNull(
            "без R расчёт пропущен — поля нет (контракт 3A)");
        FeatureCoverage.OfPlan(epic, [new TeamImplementSubtask { Acceptance = ["R1"] }])
            .Should().BeNull("без R у эпика карточка тоже не считается");
    }

    // R1,R2,R3 при Covers=[R2] дважды → [R1,R3]: объединение Covers вычитается из
    // требований, порядок — по эпику.
    [Fact]
    public void Of_CoversДважды_НепокрытыеВПорядкеЭпика()
    {
        var epic = Epic("R1", "R2", "R3");
        var s1 = TaskOf("s1", TaskRoles.Step, "epic-1", ("c1", ["R2"]));
        var s2 = TaskOf("s2", TaskRoles.Step, "epic-1", ("c1", ["R2"]));

        FeatureCoverage.Of(epic, [s1, s2]).Should().Equal("R1", "R3");
    }

    // Полное покрытие → [] (пустой список, а не поле-отсутствие).
    [Fact]
    public void Of_ПолноеПокрытие_ПустойСписок()
    {
        var epic = Epic("R1", "R2", "R3");
        var s1 = TaskOf("s1", TaskRoles.Step, "epic-1", ("c1", ["R1", "R3"]));
        var s2 = TaskOf("s2", TaskRoles.Step, "epic-1", ("c1", ["R2"]));

        FeatureCoverage.Of(epic, [s1, s2]).Should().BeEmpty("полное покрытие — []");
    }

    // Контракт c1: автокритерии final (Covers=[свой id]), ревью и чужая фича R НЕ закрывают.
    [Fact]
    public void Of_АвтокритерииFinalЧужаяФичаИРевью_НеЗакрываютR()
    {
        var epic = Epic("R1", "R2", "R3");
        // Финал с автокритериями: копия требований эпика (Covers=[свой id]) — трассировка
        // финала к покрытию шагами не относится (разрез §1: это сходимость, не analyze).
        var final = TaskOf("f1", TaskRoles.Final, "epic-1",
            ("R1", ["R1"]), ("R2", ["R2"]), ("R3", ["R3"]));
        var review = TaskOf("r1", TaskRoles.Review, "epic-1", ("c1", ["R1"]));
        var qa = TaskOf("q1", TaskRoles.Qa, "epic-1", ("c1", ["R2"]));
        // Шаг ДРУГОЙ фичи с теми же Covers — чужая трассировка.
        var foreign = TaskOf("x1", TaskRoles.Step, "epic-other", ("c1", ["R3"]));

        FeatureCoverage.Of(epic, [final, review, qa, foreign])
            .Should().Equal(new[] { "R1", "R2", "R3" },
                "автокритерии final, ревью, проверка и чужая фича R не закрывают");
    }

    // Доработка (rework, тот же stepRef) закрывает R как шаг своего цепочки.
    [Fact]
    public void Of_РоработЗакрываетКакШаг()
    {
        var epic = Epic("R1", "R2");
        var rework = TaskOf("s1-r1", TaskRoles.Rework, "epic-1", ("c1", ["R1"]));

        FeatureCoverage.Of(epic, [rework]).Should().Equal("R2");
    }

    // Карточка плана (до создания задач): объединение ссылок под-задач (TeamImplementSubtask.
    // Acceptance — связи шага 2B), тот же контракт и порядок по эпику.
    [Fact]
    public void OfPlan_ПоПодзадачамПлана()
    {
        var epic = Epic("R1", "R2", "R3");
        var partial = new List<TeamImplementSubtask>
        {
            new() { Id = "S1", Acceptance = ["R1"] },
            new() { Id = "S2", Acceptance = null },
            new() { Id = "S3" },
        };
        FeatureCoverage.OfPlan(epic, partial).Should().Equal("R2", "R3");

        var full = new List<TeamImplementSubtask>
        {
            new() { Id = "S1", Acceptance = ["R1", "R3"] },
            new() { Id = "S2", Acceptance = ["R2"] },
        };
        FeatureCoverage.OfPlan(epic, full).Should().BeEmpty();
    }

    // Пустые/белые ссылки в Covers игнорируются (нормализация стора их отсекает, но
    // чистая функция не обязана поверить в идеальный стор).
    [Fact]
    public void Of_ПустыеСсылкиНеЛгут()
    {
        var epic = Epic("R1", "R2");
        var step = TaskOf("s1", TaskRoles.Step, "epic-1", ("c1", ["", "  "]));

        FeatureCoverage.Of(epic, [step]).Should().Equal("R1", "R2");
    }

    // Пустой/белый id среди требований эпика в результат не попадает — то же правило,
    // что у Covers (AddCovers): пустая строка в uncoveredRequirementIds — дефект
    // (минор R-3A, хвост фичи 9f8995fe).
    [Fact]
    public void Of_ПустойIdТребованияНеПопадаетВРезультат()
    {
        var epic = Epic("R1");
        epic.Acceptance.Add(new AcceptanceCriterion(" ", "пустой"));
        var step = TaskOf("s1", TaskRoles.Step, "epic-1", ("c1", ["R1"]));

        FeatureCoverage.Of(epic, [step]).Should().BeEmpty(
            "R1 закрыт, белый id отсеян — в результате []");
    }
}
