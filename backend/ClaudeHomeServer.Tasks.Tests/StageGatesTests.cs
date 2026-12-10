using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services.Tasks;
using FluentAssertions;
using Xunit;

namespace ClaudeHomeServer.Tasks.Tests;

// StageGates (разрез d605d245 §1.7): единственный резолвер дефолтов Presence/Show/Approval/
// Executor. Старый маршрут (записи до v2, поля RouteStage пусты) разворачивается в
// сегодняшнее поведение: plan штаб-фичи — Show+Approval, прочие — Show без Approval,
// Executor — staff у штаб-фичи, task у прочих. Штабность передаёт вызывающий параметром `staff`
// (доработка P2-1, пункт 1): id шаблона признаком штаба не является — маршрут штаб-фичи мог
// быть подтверждён из builtin-full-cycle или проектного форка builtin-team.
public class StageGatesTests
{
    // Маршрут «как сегодня»: RouteStage без новых полей (Presence/Show/Approval/Executor = null).
    private static FeatureWorkflow OldRoute(string templateId, params (string Id, string Role)[] stages) => new()
    {
        TemplateId = templateId,
        Stages = stages.Select(s => new RouteStage { Id = s.Id, Role = s.Role }).ToList(),
    };

    [Fact]
    public void Маршрут_БезПолей_СтарогоШаблона_РезолвитсяКакСегодня()
    {
        // Штаб-фича: план — Show+Approval, Executor=staff; прочие этапы — Show без Approval,
        // Executor=staff (штаб ведёт всё сам).
        var staff = OldRoute("builtin-team", ("plan", TaskRoles.Plan), ("step", TaskRoles.Step), ("final", TaskRoles.Final));

        var plan = StageGates.For(staff, "plan", staff: true)!;
        plan.Show.Should().BeTrue();
        plan.Approval.Should().BeTrue("plan штаб-фичи — согласование по умолчанию (как «Запустить» сегодня)");
        plan.Executor.Should().Be(WorkflowStageExecutors.Staff);
        plan.Presence.Should().Be(WorkflowStagePresence.On);

        var step = StageGates.For(staff, "step", staff: true)!;
        step.Show.Should().BeTrue();
        step.Approval.Should().BeFalse();
        step.Executor.Should().Be(WorkflowStageExecutors.Staff);

        // Нештабная фича: plan — Show без Approval, Executor=task; прочие — так же.
        var full = OldRoute("builtin-full-cycle", ("plan", TaskRoles.Plan), ("step", TaskRoles.Step));

        var fullPlan = StageGates.For(full, "plan", staff: false)!;
        fullPlan.Show.Should().BeTrue();
        fullPlan.Approval.Should().BeFalse();
        fullPlan.Executor.Should().Be(WorkflowStageExecutors.Task);

        var fullStep = StageGates.For(full, "step", staff: false)!;
        fullStep.Show.Should().BeTrue();
        fullStep.Approval.Should().BeFalse();
        fullStep.Executor.Should().Be(WorkflowStageExecutors.Task);
    }

    // Доработка P2-1, пункт 1 (находка R-P2-1 M1): штаб-фича с маршрутом, подтверждённым заранее
    // из ДРУГОГО шаблона (builtin-full-cycle или проектный форк builtin-team), сохраняет режим
    // штаба — plan ждёт согласования, Executor=staff. Штабность приходит параметром от вызывающего
    // (фактическая привязка — сессия TeamImplement), а не из id шаблона. Мутация «вернуть вывод
    // штабности из TemplateId» краснит этот тест.
    [Fact]
    public void ШтабнаяФича_СМаршрутомДругогоШаблона_СохраняетРежимШтаба()
    {
        // Старый штаб: маршрут подтверждён из builtin-full-cycle до включения штаба.
        var fullCycle = OldRoute("builtin-full-cycle",
            ("plan", TaskRoles.Plan), ("step", TaskRoles.Step), ("final", TaskRoles.Final));
        var plan = StageGates.For(fullCycle, "plan", staff: true)!;
        plan.Approval.Should().BeTrue("план штаб-фичи ждёт согласования независимо от id шаблона");
        plan.Executor.Should().Be(WorkflowStageExecutors.Staff);
        StageGates.For(fullCycle, "step", staff: true)!.Executor.Should().Be(WorkflowStageExecutors.Staff);

        // Проектный форк builtin-team: TemplateId ≠ builtin-team, фича всё равно штабная.
        var fork = OldRoute("my-team-fork", ("plan", TaskRoles.Plan), ("step", TaskRoles.Step));
        var forkPlan = StageGates.For(fork, "plan", staff: true)!;
        forkPlan.Approval.Should().BeTrue();
        forkPlan.Executor.Should().Be(WorkflowStageExecutors.Staff);

        // Обычная фича на том же шаблоне не меняется: staff=false — дефолты нештабной.
        var ordinary = StageGates.For(fullCycle, "plan", staff: false)!;
        ordinary.Approval.Should().BeFalse();
        ordinary.Executor.Should().Be(WorkflowStageExecutors.Task);

        // Явный выбор маршрута имеет приоритет над дефолтами штаба.
        var explicitOff = OldRoute("builtin-full-cycle", ("plan", TaskRoles.Plan));
        explicitOff.Stages[0].Approval = false;
        StageGates.For(explicitOff, "plan", staff: true)!.Approval.Should().BeFalse(
            "явный Approval=false этапа важнее дефолта штаба");
        var explicitTask = OldRoute("builtin-full-cycle", ("plan", TaskRoles.Plan));
        explicitTask.Stages[0].Executor = WorkflowStageExecutors.Task;
        StageGates.For(explicitTask, "plan", staff: true)!.Executor.Should().Be(WorkflowStageExecutors.Task,
            "явный Executor этапа важнее дефолта штаба");
    }

    [Fact]
    public void Маршрут_ЯвныйApproval_ОтличаетсяОтДефолта()
    {
        // Явный признак «Approval задан ЯВНО» читается из сырого RouteStage.Approval
        // (нужен S-AP для правила добавочного плана), а не из резолвера.
        StageGates.IsApprovalExplicit(new RouteStage { Role = TaskRoles.Plan }).Should().BeFalse("null — не явно");
        StageGates.IsApprovalExplicit(new RouteStage { Role = TaskRoles.Plan, Approval = false }).Should().BeFalse(
            "явный false — тоже не «включено явно»");
        StageGates.IsApprovalExplicit(new RouteStage { Role = TaskRoles.Plan, Approval = true }).Should().BeTrue();
        StageGates.IsApprovalExplicit(null).Should().BeFalse();

        // Явный Approval=false на plan штаб-фичи ПЕРЕКРЫВАЕТ дефолт true (резолвер отдаёт false).
        var route = OldRoute("builtin-team", ("plan", TaskRoles.Plan));
        route.Stages[0].Approval = false;
        StageGates.For(route, "plan", staff: true)!.Approval.Should().BeFalse(
            "явное значение этапа важнее дефолта резолвера");

        // Явный Show=false перекрывает дефолт true.
        var hidden = OldRoute("builtin-full-cycle", ("plan", TaskRoles.Plan));
        hidden.Stages[0].Show = false;
        var gates = StageGates.For(hidden, "plan", staff: false)!;
        gates.Show.Should().BeFalse();
        gates.Approval.Should().BeFalse();
    }

    [Fact]
    public void For_ЗамороженныеПоля_v2_ЧитаютсяБезДефолтов()
    {
        // Маршрут v2: поля заморожены при подтверждении — резолвер их не подменяет.
        var route = new FeatureWorkflow
        {
            TemplateId = "builtin-full-cycle",
            Stages =
            [
                new RouteStage { Id = "interview", Role = TaskRoles.Interview, Presence = WorkflowStagePresence.Optional, Show = true, Approval = false },
                new RouteStage { Id = "plan", Role = TaskRoles.Plan, Presence = WorkflowStagePresence.On, Show = true, Approval = false, Executor = WorkflowStageExecutors.Task },
            ],
        };

        var interview = StageGates.For(route, "interview", staff: false)!;
        interview.Presence.Should().Be(WorkflowStagePresence.Optional);
        interview.Show.Should().BeTrue();
        interview.Approval.Should().BeFalse();
        interview.Executor.Should().Be(WorkflowStageExecutors.Task, "у нештабной фичи дефолт — task");

        // Этап вне маршрута — null (вызывающий решает сам).
        StageGates.For(route, "нет-такого", staff: false).Should().BeNull();
    }
}