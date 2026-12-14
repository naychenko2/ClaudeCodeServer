using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services.Tasks;
using FluentAssertions;
using Xunit;

namespace ClaudeHomeServer.Tasks.Tests;

// B08: мета списка шаблонов — отличие встроенного от пресета, колонки параллели, число этапов.
public class WorkflowTemplateMetaTests : IDisposable
{
    private readonly string _dir = Path.Combine(Path.GetTempPath(), $"wtm-{Guid.NewGuid():N}");

    public WorkflowTemplateMetaTests() => Directory.CreateDirectory(_dir);

    public void Dispose()
    {
        try { Directory.Delete(_dir, recursive: true); } catch { /* уборка best-effort */ }
    }

    private WorkflowTemplate Builtin(string key = WorkflowTemplateStore.FullCycleKey) =>
        new WorkflowTemplateStore(Path.Combine(_dir, "t.json")).Get($"builtin-{key}", WorkflowTemplateScope.Global)!;

    [Fact]
    public void ВстроенныйБезПравок_Diff0()
    {
        foreach (var key in WorkflowTemplateStore.BuiltInKeys)
            WorkflowTemplateMeta.DiffFromPreset(Builtin(key)).Should().Be(0, key);
    }

    [Fact]
    public void ВстроенныйСПравкойДвухЭтапов_Diff2()
    {
        var t = Builtin();
        t.Stages.First(s => s.Role == TaskRoles.Qa).Presence = WorkflowStagePresence.Off;
        t.Stages.First(s => s.Role == TaskRoles.Design).Prompt = "правка";
        WorkflowTemplateMeta.DiffFromPreset(t).Should().Be(2);
    }

    [Fact]
    public void ЛишнийЭтап_СчитаетсяОтличием_НевстроенныйДаётNull()
    {
        var t = Builtin();
        t.Stages.Add(new WorkflowStage { Role = TaskRoles.Qa, Id = "qa-2", Title = "Ещё" });
        WorkflowTemplateMeta.DiffFromPreset(t).Should().Be(1);

        t.BuiltInKey = null;
        WorkflowTemplateMeta.DiffFromPreset(t).Should().BeNull();
    }

    [Fact]
    public void ПараллельныеКолонки_ЛинейныйШаблон0_ПараллельныйЦикл_Колонки()
    {
        WorkflowTemplateMeta.ParallelColumns(Builtin()).Should().Be(0);
        var parallel = Builtin(WorkflowTemplateStore.ParallelCycleKey);
        // step-back/step-front делят колонку; qa-plan стоит после design — рядом с plan
        WorkflowTemplateMeta.ParallelColumns(parallel).Should().Be(2);
        WorkflowTemplateMeta.StageCount(parallel).Should().Be(parallel.Stages.Count);
    }

    // ─── B03 и сравнение копий (разрез d605d245 §1.7) ──────────────────────────

    // Маршрут живой фичи v1: без interview-этапа, поля RouteStage пусты (как замораживал старый код).
    private static List<RouteStage> FrozenV1Route() =>
    [
        new() { Id = "cut", Role = TaskRoles.Cut },
        new() { Id = "design", Role = TaskRoles.Design, After = ["cut"] },
        new() { Id = "plan", Role = TaskRoles.Plan, After = ["design"] },
        new() { Id = "step", Role = TaskRoles.Step, After = ["plan"] },
        new() { Id = "review", Role = TaskRoles.Review, After = ["step"] },
        new() { Id = "qa", Role = TaskRoles.Qa, After = ["review"] },
        new() { Id = "final", Role = TaskRoles.Final, After = ["qa"] },
        new() { Id = "merge", Role = TaskRoles.Merge, After = ["final"] },
    ];

    // Добавлен только interview-этап — B03 подавляется (состав остальных этапов не менялся).
    [Fact]
    public void OnlyInterviewAdded_ТолькоИнтервью_Подавляет()
    {
        var current = WorkflowTemplateStore.BuiltInPreset(WorkflowTemplateStore.FullCycleKey); // v2

        WorkflowTemplateMeta.OnlyInterviewAdded(FrozenV1Route(), current, []).Should().BeTrue();
        // Снятие interview маршрутом (skipped): состав не меняется вовсе — added пуст,
        // false; эту ветку контроллер закрывает раньше сравнением наборов id (SetEquals).
        WorkflowTemplateMeta.OnlyInterviewAdded(FrozenV1Route(), current, ["interview"]).Should().BeFalse();
    }

    // Добавлен не-interview этап — не подавляет: B03 работает как прежде.
    [Fact]
    public void OnlyInterviewAdded_ДругойЭтап_НеПодавляет()
    {
        var current = WorkflowTemplateStore.BuiltInPreset(WorkflowTemplateStore.FullCycleKey);
        current.Stages.Add(new WorkflowStage { Role = TaskRoles.Qa, Id = "qa-2", Title = "Ещё", After = ["review"] });

        WorkflowTemplateMeta.OnlyInterviewAdded(FrozenV1Route(), current, []).Should().BeFalse();
    }

    // Этап маршрута пропал из шаблона (переименован/удалён) — не подавляет.
    [Fact]
    public void OnlyInterviewAdded_ПропалЭтап_НеПодавляет()
    {
        var current = WorkflowTemplateStore.BuiltInPreset(WorkflowTemplateStore.FullCycleKey);
        var frozen = FrozenV1Route();
        frozen.RemoveAll(s => s.Id == "qa");
        frozen.Add(new RouteStage { Id = "qa-old", Role = TaskRoles.Qa, After = ["review"] });

        WorkflowTemplateMeta.OnlyInterviewAdded(frozen, current, []).Should().BeFalse();
    }

    // SameStages (сверка стора при обновлении v1→v2): запись «id = роль» и явный id равны;
    // v1 и v2 — разные наборы.
    [Fact]
    public void SameStages_ЯвныйIdРавенРоли_АВерсииРазличаются()
    {
        var v1 = new WorkflowTemplate
        {
            Name = "т",
            Stages = [new WorkflowStage { Role = TaskRoles.Plan }, new WorkflowStage { Role = TaskRoles.Step }],
        };
        var sameWithExplicitId = new WorkflowTemplate
        {
            Name = "т",
            Stages =
            [
                new WorkflowStage { Role = TaskRoles.Plan, Id = "plan" },
                new WorkflowStage { Role = TaskRoles.Step, Id = "step", After = ["plan"] },
            ],
        };

        WorkflowTemplateMeta.SameStages(v1, sameWithExplicitId).Should().BeTrue();
        WorkflowTemplateMeta.SameStages(v1, WorkflowTemplateStore.BuiltInPreset(WorkflowTemplateStore.FullCycleKey))
            .Should().BeFalse("v2 содержит interview-этап и атрибуты");
    }

    // SameContent (сверка стора при обновлении v1→v2, доработка P2-1 пункт 3): имя и описание —
    // часть содержимого; совпали только этапы — содержимое всё равно Разное. Мутация «вернуть
    // стор на сравнение одних этапов» краснит тесты стора EnsureBuiltIns_КопияСПравкойИмени…
    [Fact]
    public void SameContent_ИмяИлиОписаниеОтличаются_СодержимоеРазное()
    {
        var v1 = new WorkflowTemplate
        {
            Name = "Полный цикл",
            Description = "описание",
            Stages = [new WorkflowStage { Role = TaskRoles.Plan }],
        };
        var renamed = new WorkflowTemplate
        {
            Name = "Наш цикл", Description = "описание",
            Stages = [new WorkflowStage { Role = TaskRoles.Plan }],
        };
        var redescription = new WorkflowTemplate
        {
            Name = "Полный цикл", Description = "другое",
            Stages = [new WorkflowStage { Role = TaskRoles.Plan }],
        };

        WorkflowTemplateMeta.SameContent(v1, renamed).Should().BeFalse("имя — часть содержимого");
        WorkflowTemplateMeta.SameContent(v1, redescription).Should().BeFalse("описание — часть содержимого");
        WorkflowTemplateMeta.SameContent(v1, new WorkflowTemplate
        {
            Name = "Полный цикл", Description = "описание",
            Stages = [new WorkflowStage { Role = TaskRoles.Plan }],
        }).Should().BeTrue();
        // Этапы при этом совпадают — SameStages слепое к имени: именно поэтому стор сверяет
        // полное содержимое, а не этапы.
        WorkflowTemplateMeta.SameStages(v1, renamed).Should().BeTrue();
    }

    // ─── OnReportPrompt в сравнении (фича 446f75cc, разрез f7f0b82b §2.1) ───────

    // Правка только нового поля даёт «отличие от пресета»: поле вошло в Canonical — иначе
    // правка текста не давала бы «Доступно обновление», а копия v1 молча теряла бы его.
    [Fact]
    public void ПравкаOnReportPrompt_ОтличиеОтПресета()
    {
        var t = Builtin();
        t.Stages.First(s => s.Role == TaskRoles.Step).OnReportPrompt = "текст";

        WorkflowTemplateMeta.DiffFromPreset(t).Should().Be(1);
    }

    // ─── Варианты по исходам и NoVerdict в сравнении (продолжение фичи 446f75cc, контракт v1 §1) ───

    // Правка только словаря вариантов даёт «отличие от пресета»: словарь вошёл в Canonical.
    [Fact]
    public void ПравкаВариантовИсходов_ОтличиеОтПресета()
    {
        var t = Builtin();
        t.Stages.First(s => s.Role == TaskRoles.Step).OnReportPromptsByOutcome =
            new() { [WorkflowRules.OutcomeDone] = "текст" };

        WorkflowTemplateMeta.DiffFromPreset(t).Should().Be(1);
    }

    // Порядок ключей в JSON не значим (контракт v1 §1): сравнение — по отсортированным
    // ключам, тот же контент в разном порядке клиента — не отличие. Мутация «сериализовать
    // словарь в порядке вставки» красит этот тест.
    [Fact]
    public void ВариантыИсходов_ПорядокКлючейВСравненииНеЗначим()
    {
        WorkflowStage InOrderOne() => new()
        {
            Role = TaskRoles.Review, Id = "rv",
            OnReportPromptsByOutcome = new()
                { [WorkflowRules.OutcomeAccepted] = "а", [WorkflowRules.OutcomeReturned] = "б" },
        };
        WorkflowStage InOrderOther() => new()
        {
            Role = TaskRoles.Review, Id = "rv",
            OnReportPromptsByOutcome = new()
                { [WorkflowRules.OutcomeReturned] = "б", [WorkflowRules.OutcomeAccepted] = "а" },
        };

        WorkflowTemplateMeta.SameStages(
            new WorkflowTemplate { Name = "т", Stages = [InOrderOne()] },
            new WorkflowTemplate { Name = "т", Stages = [InOrderOther()] }).Should().BeTrue(
                "словарь сравнивается по отсортированным ключам — порядок клиента не значим");
    }

    // NoVerdict вошёл в Canonical (этап поиска, 61b051c8): правка флага у встроенного —
    // отличие от пресета, а не «как исходный».
    [Fact]
    public void ПравкаNoVerdict_ОтличиеОтПресета()
    {
        var t = Builtin();
        t.Stages.First(s => s.Role == TaskRoles.Review).NoVerdict = true;

        WorkflowTemplateMeta.DiffFromPreset(t).Should().Be(1);
    }
}
