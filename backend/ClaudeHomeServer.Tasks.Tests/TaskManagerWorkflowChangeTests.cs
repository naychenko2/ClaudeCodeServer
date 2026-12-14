using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services.Tasks;
using FluentAssertions;
using Microsoft.Extensions.Configuration;
using Xunit;

namespace ClaudeHomeServer.Tasks.Tests;

// M2 (разрез 6fa30f10 §1–§4, §7): ядро агентской смены маршрута в TaskManager — выдача и отзыв
// мандата, заявка, применение по мандату (CAS + повторная проверка под замком), журнал с Previous,
// откат, гашение при закрытии эпика. образец атомарности — ConfirmWorkflowInterleaveHook
// (TaskManagerWorkflowTests.ConfirmWorkflow_ПодЗамком_РучнаяЗаписьНеВлезаетВЗазор).
public class TaskManagerWorkflowChangeTests : IDisposable
{
    private readonly string _dir = Path.Combine(Path.GetTempPath(), $"tmwc-{Guid.NewGuid():N}");
    private readonly WorkflowTemplateStore _store;
    private readonly TaskManager _tasks;
    // Целевой шаблон агентских смен — один на тест (store на каждый тест свой).
    private readonly WorkflowTemplate _tplB;
    private const string Owner = "u";

    public TaskManagerWorkflowChangeTests()
    {
        Directory.CreateDirectory(_dir);
        _store = new WorkflowTemplateStore(Path.Combine(_dir, "workflow-templates.json"));
        _tplB = _store.Save(TemplateB(), WorkflowTemplateScope.Global);
        var config = new ConfigurationBuilder()
            .AddInMemoryCollection(new Dictionary<string, string?>
            {
                ["DataPath"] = Path.Combine(_dir, "projects.json"),
                ["Tasks:SaveDebounceMs"] = "0",
            })
            .Build();
        _tasks = new TaskManager(config, workflows: _store);
    }

    public void Dispose()
    {
        _tasks.Dispose();
        try { Directory.Delete(_dir, recursive: true); } catch { /* уборка best-effort */ }
    }

    // TplA — текущий маршрут (qa снимается), TplB — целевой шаблон для агентской смены.
    private WorkflowTemplate TemplateA() => new()
    {
        Name = "A",
        Stages =
        [
            new() { Role = TaskRoles.Plan },
            new() { Role = TaskRoles.Step },
            new() { Role = TaskRoles.Qa, Presence = WorkflowStagePresence.Optional },
            new() { Role = TaskRoles.Final },
            new() { Role = TaskRoles.Merge },
        ],
    };

    private WorkflowTemplate TemplateB() => new()
    {
        Name = "B",
        Stages =
        [
            new() { Role = TaskRoles.Plan },
            new() { Role = TaskRoles.Step },
            new() { Role = TaskRoles.Review },
            new() { Role = TaskRoles.Final },
            new() { Role = TaskRoles.Merge },
        ],
    };

    // Цель строится тем же билдером, что и confirm (Г1): тест не изобретает второй путь построения.
    private FeatureWorkflow BuildRoute(TaskItem epic, WorkflowTemplate tpl, string[]? skipped = null)
    {
        var built = WorkflowRouteBuilder.Build(_store, epic, tpl.Id, skipped?.ToList(), null);
        built.Should().NotBeOfType<WorkflowRouteBuilder.Result.Fail>("фикстура корректна");
        var done = (WorkflowRouteBuilder.Result.Done)built;
        return new FeatureWorkflow
        {
            TemplateId = done.Entry.Template.Id,
            Scope = done.Entry.Scope == WorkflowTemplateScope.Project ? "project" : "global",
            Stages = done.Stages,
            Skipped = done.Skipped,
            Gates = done.AppliedGates,
            ConfirmedVersion = done.Entry.Template.Version,
            ConfirmedAt = DateTime.UtcNow,
        };
    }

    // Эпик с первым подтверждением маршрута из TplA. Первое подтверждение журнал не пишет
    // (прежнего маршрута не было) — в журнале остаются только смены.
    private (TaskItem Epic, WorkflowTemplate TplA, FeatureWorkflow Route) ConfirmedEpic()
    {
        var tplA = _store.Save(TemplateA(), WorkflowTemplateScope.Global);
        var epic = _tasks.Create(null, Owner, new CreateTaskRequest("фича", Role: TaskRoles.Feature));
        var route = BuildRoute(epic, tplA);
        _tasks.ConfirmWorkflow(epic.Id, route, source: WorkflowConfirmationSources.Human).Should().NotBeNull();
        return (epic, tplA, route);
    }

    private FeatureWorkflowMandate Mandate(FeatureWorkflow current, WorkflowTemplate? target,
        string[]? allowedSkips = null, DateTime? expires = null) => new()
    {
        IssuedAt = DateTime.UtcNow,
        IssuedByUserId = Owner,
        ExpiresAt = expires ?? DateTime.UtcNow.AddHours(24),
        BaseFingerprint = WorkflowChangeRules.Fingerprint(current),
        TargetTemplateId = target?.Id,
        AllowedSkips = allowedSkips?.ToList() ?? [],
        Reason = "тест",
    };

    private static WorkflowChangeContext Ctx(string expected, string mandateId) => new()
    {
        ExpectedFingerprint = expected,
        MandateId = mandateId,
        ActorUserId = "actor",
        SessionId = "session",
        Reason = "просьба агента",
    };

    // Мандат, выданный на текущий маршрут, и выдача, покрывающая цель из TplB.
    private (FeatureWorkflowMandate Mandate, WorkflowChangeResult Issue) IssueForB(TaskItem epic, FeatureWorkflow current)
    {
        var tplB = _tplB;
        var mandate = Mandate(current, tplB);
        var issue = _tasks.IssueMandate(epic.Id, BuildRoute(epic, tplB), mandate);
        issue.Applied.Should().BeTrue(issue.Error);
        return (mandate, issue);
    }

    // ─── Применение: отсутствие покрытия и отказ по правилам ─────────────────────────

    // c1 (мутация «Covers всегда true» красит): мандат на TplB, цель из TplA — покрытия нет,
    // маршрут и отпечаток не изменились.
    [Fact]
    public void ApplyWorkflowChange_BezPokrytiya_MarshrutITpechatokNeIzmenilisya()
    {
        var (epic, tplA, route) = ConfirmedEpic();
        var (mandate, _) = IssueForB(epic, route);
        var fpBefore = WorkflowChangeRules.Fingerprint(_tasks.GetById(epic.Id)!.Workflow!);

        // Цель собрана из ТЕКУЩЕГО шаблона A — мандат выдан на B, покрытия нет.
        var target = BuildRoute(epic, tplA);
        var result = _tasks.ApplyWorkflowChange(epic.Id, target, Ctx(fpBefore, mandate.Id));

        result.Applied.Should().BeFalse();
        result.Code.Should().Be(WorkflowChangeCodes.MandateInvalid);
        WorkflowChangeRules.Fingerprint(_tasks.GetById(epic.Id)!.Workflow!).Should().Be(fpBefore);
        _tasks.GetById(epic.Id)!.WorkflowMandate!.State.Should().Be(FeatureWorkflowMandateStates.Active);
    }

    [Fact]
    public void ApplyWorkflowChange_BezMandata_OTkaz()
    {
        var (epic, _, route) = ConfirmedEpic();
        var target = BuildRoute(epic, _tplB);

        var result = _tasks.ApplyWorkflowChange(epic.Id, target,
            new WorkflowChangeContext { ExpectedFingerprint = WorkflowChangeRules.Fingerprint(route) });

        result.Applied.Should().BeFalse();
        result.Code.Should().Be(WorkflowChangeCodes.MandateInvalid);
    }

    // c3 (тест на гонку): человеческий confirm встаёт МЕЖДУ preparation и записью агентской смены
    // (шов внутри _workflowLock, до CAS). Побеждает человек; агентский вызов получает route_changed,
    // мандат не израсходован. Мутация «сверка отпечатка вне замка» делает CAS прежде замка —
    // шов его уже не ловит, смена применяется: тест краснеет.
    [Fact]
    public void ApplyWorkflowChange_HumanConfirmInterleaved_RejectedByCas()
    {
        var (epic, tplA, route) = ConfirmedEpic();
        var tplB = _tplB;
        var mandate = Mandate(route, tplB);
        _tasks.IssueMandate(epic.Id, BuildRoute(epic, tplB), mandate).Applied.Should().BeTrue();
        var fpBefore = WorkflowChangeRules.Fingerprint(route);

        _tasks.ConfirmWorkflowInterleaveHook = () =>
        {
            // Внутренний confirm того же потока: замок Monitor вложенный — вызов проходит,
            // человек пишет маршрут с снятым qa, зазор закрыт до CAS внешней смены.
            _tasks.ConfirmWorkflowInterleaveHook = null;
            var humanRoute = BuildRoute(epic, tplA, [TaskRoles.Qa]);
            _tasks.ConfirmWorkflow(epic.Id, humanRoute, source: WorkflowConfirmationSources.Human).Should().NotBeNull();
        };

        var result = _tasks.ApplyWorkflowChange(epic.Id, BuildRoute(epic, tplB), Ctx(fpBefore, mandate.Id));

        _tasks.ConfirmWorkflowInterleaveHook.Should().BeNull();
        result.Applied.Should().BeFalse();
        result.Code.Should().Be(WorkflowChangeCodes.RouteChanged);
        var current = _tasks.GetById(epic.Id)!;
        current.Workflow!.Skipped.Should().Equal(new List<string> { TaskRoles.Qa }, "победил человеческий confirm, а не агентская смена");
        current.WorkflowMandate!.State.Should().Be(FeatureWorkflowMandateStates.Active, "отказ мандат не расходует");
        current.WorkflowHistory.Should().ContainSingle(e => e.Source == WorkflowConfirmationSources.Human);
    }

    // c3 (мутация «не переводить мандат в used» красит): успешное применение → used + UsedChangeId;
    // повторное применение тем же мандатом — отказ.
    [Fact]
    public void ApplyWorkflowChange_MandatoDnorazovoe_PervoeUspehVtoroeOtkaz()
    {
        var (epic, tplA, route) = ConfirmedEpic();
        var tplB = _tplB;
        var mandate = Mandate(route, tplB);
        _tasks.IssueMandate(epic.Id, BuildRoute(epic, tplB), mandate).Applied.Should().BeTrue();

        var target = BuildRoute(epic, tplB);
        var applied = _tasks.ApplyWorkflowChange(epic.Id, target,
            Ctx(WorkflowChangeRules.Fingerprint(route), mandate.Id));

        applied.Applied.Should().BeTrue(applied.Error);
        var after = _tasks.GetById(epic.Id)!;
        after.Workflow!.TemplateId.Should().Be(tplB.Id);
        after.Workflow.ConfirmationSource.Should().Be(WorkflowConfirmationSources.Agent);
        after.Workflow.ConfirmedByUser.Should().BeFalse("agent — не человек");
        after.Workflow.AutoConfirmed.Should().BeFalse("agent — НЕ автоподбор");
        after.WorkflowMandate!.State.Should().Be(FeatureWorkflowMandateStates.Used);
        after.WorkflowMandate.UsedChangeId.Should().Be(applied.ChangeId);
        after.WorkflowHistory.Should().ContainSingle();
        var entry = after.WorkflowHistory![0];
        entry.Source.Should().Be(WorkflowConfirmationSources.Agent);
        entry.MandateId.Should().Be(mandate.Id);
        entry.Previous.TemplateId.Should().Be(tplA.Id, "журнал хранит КОПИЮ прежнего маршрута");
        entry.Kind.Should().Be(FeatureWorkflowChangeKinds.Change);

        // Повторное применение: мандат израсходован — отказ.
        var repeated = _tasks.ApplyWorkflowChange(epic.Id, BuildRoute(epic, tplB),
            Ctx(WorkflowChangeRules.Fingerprint(after.Workflow), mandate.Id));
        repeated.Applied.Should().BeFalse();
        repeated.Code.Should().Be(WorkflowChangeCodes.MandateInvalid);
    }

    // c4 (протухший мандат): срок истёк — Covers не покрывает, применение отклонено.
    [Fact]
    public void ApplyWorkflowChange_ProstuhiyMandate_Otkaz()
    {
        var (epic, _, route) = ConfirmedEpic();
        var tplB = _tplB;
        var expired = Mandate(route, tplB, expires: DateTime.UtcNow.AddMinutes(-1));
        _tasks.IssueMandate(epic.Id, BuildRoute(epic, tplB), expired).Applied.Should().BeTrue();

        var result = _tasks.ApplyWorkflowChange(epic.Id, BuildRoute(epic, tplB),
            Ctx(WorkflowChangeRules.Fingerprint(route), expired.Id));

        result.Applied.Should().BeFalse();
        result.Code.Should().Be(WorkflowChangeCodes.MandateInvalid);
        _tasks.GetById(epic.Id)!.WorkflowMandate!.State.Should().Be(FeatureWorkflowMandateStates.Active,
            "отказ не переводит мандат в used — он протух, но не израсходован");
    }

    // c4 (чужая база): человек переподтвердил маршрут после выдачи — мандат погас отпечатком.
    [Fact]
    public void ApplyWorkflowChange_ChuzhayaBazaOtkaz()
    {
        var (epic, tplA, route) = ConfirmedEpic();
        var tplB = _tplB;
        var mandate = Mandate(route, tplB);
        _tasks.IssueMandate(epic.Id, BuildRoute(epic, tplB), mandate).Applied.Should().BeTrue();

        // Человек переподтвердил маршрут A с снятым qa: отпечаток сменился.
        var humanRoute = BuildRoute(epic, tplA, [TaskRoles.Qa]);
        _tasks.ConfirmWorkflow(epic.Id, humanRoute, source: WorkflowConfirmationSources.Human).Should().NotBeNull();

        // CAS проходит (ExpectedFingerprint — новый), а мандат привязан к СТАРОМУ отпечатку.
        var result = _tasks.ApplyWorkflowChange(epic.Id, BuildRoute(epic, tplB),
            Ctx(WorkflowChangeRules.Fingerprint(humanRoute), mandate.Id));

        result.Applied.Should().BeFalse();
        result.Code.Should().Be(WorkflowChangeCodes.MandateInvalid);
    }

    // c4 (этап с задачами снимается) — правила §4 на агентском пути. Порядок: мандат выдан
    // (цель — текущий маршрут, правила чисты), ЗАTEM на этапе qa появилась задача, и только потом
    // агент просит смену со снятием qa: выдача не могла предвидеть задачу — отказ при применении.
    [Fact]
    public void ApplyWorkflowChange_EtapSZadachamiSnyaetsya_OtkazPoPravilam()
    {
        var (epic, tplA, route) = ConfirmedEpic();
        var mandate = Mandate(route, tplA, new[] { TaskRoles.Qa });
        _tasks.IssueMandate(epic.Id, BuildRoute(epic, tplA), mandate).Applied.Should().BeTrue();

        _tasks.Create(null, Owner, new CreateTaskRequest("проверка", FeatureId: epic.Id,
            Role: TaskRoles.Qa, StageId: TaskRoles.Qa, StepRef: "B1"));

        var result = _tasks.ApplyWorkflowChange(epic.Id, BuildRoute(epic, tplA, [TaskRoles.Qa]),
            Ctx(WorkflowChangeRules.Fingerprint(route), mandate.Id));

        result.Applied.Should().BeFalse();
        result.Code.Should().Be(WorkflowChangeCodes.RulesDenied);
        result.Error.Should().Contain(TaskRoles.Qa).And.Contain("снять нельзя");
        WorkflowChangeRules.Fingerprint(_tasks.GetById(epic.Id)!.Workflow!)
            .Should().Be(WorkflowChangeRules.Fingerprint(route), "отказ до записи");
    }

    // c4 (interview добавляется → отказ): правило §4 срабатывает и на выдаче (цель с interview
    // не проходит Check), и на применении.
    [Fact]
    public void ApplyWorkflowChange_InterviewDobavlyaetsya_OtkazPoPravilam()
    {
        var (epic, _, route) = ConfirmedEpic();
        var withInterview = _store.Save(new WorkflowTemplate
        {
            Name = "C",
            Stages =
            [
                new() { Role = TaskRoles.Interview },
                new() { Role = TaskRoles.Plan },
                new() { Role = TaskRoles.Step },
                new() { Role = TaskRoles.Final },
                new() { Role = TaskRoles.Merge },
            ],
        }, WorkflowTemplateScope.Global);
        var mandate = Mandate(route, withInterview);

        var issue = _tasks.IssueMandate(epic.Id, BuildRoute(epic, withInterview), mandate);
        issue.Applied.Should().BeFalse("выдача тоже проверяет правила §4");
        issue.Code.Should().Be(WorkflowChangeCodes.RulesDenied);
        issue.Error.Should().Contain(TaskRoles.Interview);

        // Мандат не выдан — применение тем же контекстом отклоняется (мандата нет).
        var result = _tasks.ApplyWorkflowChange(epic.Id, BuildRoute(epic, withInterview),
            Ctx(WorkflowChangeRules.Fingerprint(route), mandate.Id));
        result.Applied.Should().BeFalse();
        result.Code.Should().Be(WorkflowChangeCodes.MandateInvalid);
    }

    // c2 (мутация «убрать проверку final/merge» красит ВТОРОЙ тест — применение после правки
    // шаблона): мандат выдан на TplB, затем шаблон B отредактирован без final — пересобранная
    // цель уже не проходит Check, применение отклонено.
    [Fact]
    public void ApplyWorkflowChange_PravkaShablonaPosleVydachi_Otkaz()
    {
        var (epic, _, route) = ConfirmedEpic();
        var tplB = _tplB;
        var mandate = Mandate(route, tplB);
        _tasks.IssueMandate(epic.Id, BuildRoute(epic, tplB), mandate).Applied.Should().BeTrue();

        // Правка шаблона: final убран (шаблон остаётся валидным — правило presence, не состава).
        var edited = _store.Get(tplB.Id, WorkflowTemplateScope.Global)!;
        edited.Stages.RemoveAll(s => s.Role == TaskRoles.Final);
        edited.Version += 1;
        _store.Save(edited, WorkflowTemplateScope.Global);

        var result = _tasks.ApplyWorkflowChange(epic.Id, BuildRoute(epic, tplB),
            Ctx(WorkflowChangeRules.Fingerprint(route), mandate.Id));

        result.Applied.Should().BeFalse();
        result.Code.Should().Be(WorkflowChangeCodes.RulesDenied);
        result.Error.Should().Contain(TaskRoles.Final);
        WorkflowChangeRules.Fingerprint(_tasks.GetById(epic.Id)!.Workflow!)
            .Should().Be(WorkflowChangeRules.Fingerprint(route));
    }

    // Делегированный ход с мандатом не применяет ничего (только заявка — решение вызывающего слоя).
    [Fact]
    public void ApplyWorkflowChange_DelegirovanniyHod_Otkaz()
    {
        var (epic, _, route) = ConfirmedEpic();
        var tplB = _tplB;
        var mandate = Mandate(route, tplB);
        _tasks.IssueMandate(epic.Id, BuildRoute(epic, tplB), mandate).Applied.Should().BeTrue();

        var result = _tasks.ApplyWorkflowChange(epic.Id, BuildRoute(epic, tplB),
            new WorkflowChangeContext
            {
                ExpectedFingerprint = WorkflowChangeRules.Fingerprint(route),
                MandateId = mandate.Id,
                Delegated = true,
            });

        result.Applied.Should().BeFalse();
        result.Code.Should().Be(WorkflowChangeCodes.MandateInvalid);
    }

    // ─── Выдача и отзыв мандата ──────────────────────────────────────────────────────

    // c2 (мутация «убрать проверку final/merge» красит ПЕРВЫЙ тест — выдача на шаблон без final).
    [Fact]
    public void IssueMandate_TselBezFinal_OtkazPoPravilam()
    {
        var (epic, _, route) = ConfirmedEpic();
        var noFinal = _store.Save(new WorkflowTemplate
        {
            Name = "Без финала",
            Stages =
            [
                new() { Role = TaskRoles.Plan },
                new() { Role = TaskRoles.Step },
                new() { Role = TaskRoles.Merge },
            ],
        }, WorkflowTemplateScope.Global);

        var result = _tasks.IssueMandate(epic.Id, BuildRoute(epic, noFinal), Mandate(route, noFinal));

        result.Applied.Should().BeFalse();
        result.Code.Should().Be(WorkflowChangeCodes.RulesDenied);
        result.Error.Should().Contain(TaskRoles.Final);
        _tasks.GetById(epic.Id)!.WorkflowMandate.Should().BeNull("отказ не оставляет мандат");
    }

    [Fact]
    public void IssueMandate_VtorayaVydachaZamenyaetPervuyu_NetRoutaOtkaz_ZakrytOtkaz()
    {
        var (epic, _, route) = ConfirmedEpic();
        var tplB = _tplB;
        var target = BuildRoute(epic, tplB);

        var first = Mandate(route, tplB);
        _tasks.IssueMandate(epic.Id, target, first).Applied.Should().BeTrue("выдача при корректной цели");
        var second = Mandate(route, tplB);
        _tasks.IssueMandate(epic.Id, target, second).Applied.Should().BeTrue("повторная выдача — новая замена прежней");

        // В поле живёт ОДИН мандат: после второй выдачи активен второй; прежний объект отозван
        // (состояние видно на самом объекте прежней выдачи — поле его больше не держит).
        var stored = _tasks.GetById(epic.Id)!.WorkflowMandate!;
        stored.Id.Should().Be(second.Id);
        stored.State.Should().Be(FeatureWorkflowMandateStates.Active);
        first.State.Should().Be(FeatureWorkflowMandateStates.Revoked, "прежний активный → revoked при выдаче нового");

        // Базовый отпечаток чужой — отказ.
        var stale = Mandate(route, tplB);
        stale.BaseFingerprint = "чужой-отпечаток";
        var staleResult = _tasks.IssueMandate(epic.Id, target, stale);
        staleResult.Code.Should().Be(WorkflowChangeCodes.RouteChanged);

        // Неподтверждённый эпик — route_not_confirmed.
        var empty = _tasks.Create(null, Owner, new CreateTaskRequest("фича2", Role: TaskRoles.Feature));
        _tasks.IssueMandate(empty.Id, BuildRoute(empty, tplB), Mandate(new FeatureWorkflow(), tplB))
            .Code.Should().Be(WorkflowChangeCodes.RouteNotConfirmed);

        // Закрытая фича — feature_closed.
        _tasks.Update(epic.Id, new UpdateTaskRequest(Status: TaskItemStatus.Done));
        _tasks.IssueMandate(epic.Id, target, Mandate(_tasks.GetById(epic.Id)!.Workflow!, tplB))
            .Code.Should().Be(WorkflowChangeCodes.FeatureClosed);
    }

    [Fact]
    public void RevokeMandate_AktivnyyStanovitsyaRevoked()
    {
        var (epic, _, route) = ConfirmedEpic();
        var tplB = _tplB;
        var mandate = Mandate(route, tplB);
        _tasks.IssueMandate(epic.Id, BuildRoute(epic, tplB), mandate).Applied.Should().BeTrue();

        _tasks.RevokeMandate(epic.Id).Should().NotBeNull();

        _tasks.GetById(epic.Id)!.WorkflowMandate!.State.Should().Be(FeatureWorkflowMandateStates.Revoked);
        // Повторный отзыв — идемпотентен (не active — не трогаем).
        _tasks.RevokeMandate(epic.Id).Should().NotBeNull();
        _tasks.GetById(epic.Id)!.WorkflowMandate!.State.Should().Be(FeatureWorkflowMandateStates.Revoked);
    }

    // ─── Заявка ─────────────────────────────────────────────────────────────────────

    [Fact]
    public void SubmitWorkflowChangeRequest_VtorayaVytesnyaetPervuyuSuperseded()
    {
        var (epic, _, route) = ConfirmedEpic();
        var tplB = _tplB;
        var fp = WorkflowChangeRules.Fingerprint(route);
        var first = new FeatureWorkflowChangeRequest
        {
            TemplateId = tplB.Id, Scope = "global", Skipped = [], Reason = "первая",
            BaseFingerprint = fp, Fingerprint = WorkflowChangeRules.Fingerprint(BuildRoute(epic, tplB)),
            ActorUserId = "actor", BySessionId = "session", PersonaId = "persona",
        };
        var second = new FeatureWorkflowChangeRequest
        {
            TemplateId = tplB.Id, Scope = "global", Skipped = [], Reason = "вторая",
            BaseFingerprint = fp, Fingerprint = WorkflowChangeRules.Fingerprint(BuildRoute(epic, tplB)),
        };

        _tasks.SubmitWorkflowChangeRequest(epic.Id, first).Applied.Should().BeTrue();
        _tasks.SubmitWorkflowChangeRequest(epic.Id, second).Applied.Should().BeTrue();

        // В поле — максимум одна заявка: стоит новая (pending); прежняя вытеснена (superseded).
        var stored = _tasks.GetById(epic.Id)!.WorkflowChangeRequest!;
        stored.Id.Should().Be(second.Id);
        stored.State.Should().Be(FeatureWorkflowChangeRequestStates.Pending);
        first.State.Should().Be(FeatureWorkflowChangeRequestStates.Superseded);

        // Отклонение действует только на pending: чужой id и повторный отказ — NotPending,
        // поле не меняют.
        _tasks.RejectRequest(epic.Id, "чужой-id").Applied.Should().BeFalse();
        _tasks.RejectRequest(epic.Id, "чужой-id").Code.Should().Be(WorkflowChangeCodes.NotPending);
        stored.State.Should().Be(FeatureWorkflowChangeRequestStates.Pending);
        _tasks.RejectRequest(epic.Id, second.Id).Applied.Should().BeTrue();
        stored.State.Should().Be(FeatureWorkflowChangeRequestStates.Rejected);
        var repeat = _tasks.RejectRequest(epic.Id, second.Id);
        repeat.Applied.Should().BeFalse("повторный отказ ничего не применяет");
        repeat.Code.Should().Be(WorkflowChangeCodes.NotPending);
        stored.State.Should().Be(FeatureWorkflowChangeRequestStates.Rejected, "повторный отказ не трогает терминальное состояние");
    }

    // Одобрение заявки: применяет ЕЁ (источник human, в журнале RequestId), заявка → approved;
    // повторное одобрение — not_pending.
    [Fact]
    public void ApproveRequest_ZayavkaPrinyataIPrimenenaZhurnalSRequestId()
    {
        var (epic, tplA, route) = ConfirmedEpic();
        var tplB = _tplB;
        var request = new FeatureWorkflowChangeRequest
        {
            TemplateId = tplB.Id, Scope = "global", Skipped = [], Reason = "прошу сменить",
            BaseFingerprint = WorkflowChangeRules.Fingerprint(route),
            Fingerprint = WorkflowChangeRules.Fingerprint(BuildRoute(epic, tplB)),
            ActorUserId = "actor", BySessionId = "session",
        };
        _tasks.SubmitWorkflowChangeRequest(epic.Id, request).Applied.Should().BeTrue();

        var result = _tasks.ApproveRequest(epic.Id, request.Id);

        result.Applied.Should().BeTrue(result.Error);
        var after = _tasks.GetById(epic.Id)!;
        after.Workflow!.TemplateId.Should().Be(tplB.Id);
        after.Workflow.ConfirmationSource.Should().Be(WorkflowConfirmationSources.Human, "одобрение — решение человека");
        after.WorkflowChangeRequest!.State.Should().Be(FeatureWorkflowChangeRequestStates.Approved);
        var entry = after.WorkflowHistory!.Single();
        entry.Source.Should().Be(WorkflowConfirmationSources.Human);
        entry.RequestId.Should().Be(request.Id);
        entry.Previous.TemplateId.Should().Be(tplA.Id);

        _tasks.ApproveRequest(epic.Id, request.Id).Code.Should().Be(WorkflowChangeCodes.NotPending);
    }

    // Финал M3 (вердикт 2408ee6c §1, проба Александра с инвертированным ожиданием): заявка
    // на TplB (с final/merge) подана и §4 прошла; ПОСЛЕ подачи шаблон переписан без final/merge
    // (новая версия). До правки ApproveRequest перестраивал цель по текущей версии шаблона и
    // применял её (Applied=true, в маршруте нет final). Теперь: отпечаток цели не совпал с
    // request.Fingerprint — отказ route_changed (409 на REST), маршрут не тронут, заявка
    // остаётся pending. Мутация «убрать сверку» (ApproveRequest) краснит именно этот тест.
    [Fact]
    public void ApproveRequest_ShablonPerepisanBezFinal_OTkazRouteChanged_MarshrutNePrimenen()
    {
        var (epic, tplA, route) = ConfirmedEpic();
        var tplB = _tplB;
        var request = new FeatureWorkflowChangeRequest
        {
            TemplateId = tplB.Id, Scope = "global", Skipped = [], Reason = "прошу сменить",
            BaseFingerprint = WorkflowChangeRules.Fingerprint(route),
            Fingerprint = WorkflowChangeRules.Fingerprint(BuildRoute(epic, tplB)),
            ActorUserId = "actor", BySessionId = "session",
        };
        _tasks.SubmitWorkflowChangeRequest(epic.Id, request).Applied.Should().BeTrue();

        // Шаблон переписан после подачи: final и merge удалены — версия bumped.
        var rewritten = _store.Save(new WorkflowTemplate
        {
            Id = tplB.Id,
            Name = "B",
            Stages =
            [
                new() { Role = TaskRoles.Plan },
                new() { Role = TaskRoles.Step },
                new() { Role = TaskRoles.Review },
            ],
        }, WorkflowTemplateScope.Global);
        rewritten.Version.Should().Be(tplB.Version + 1, "правка шаблона — новая версия");

        var result = _tasks.ApproveRequest(epic.Id, request.Id);

        result.Applied.Should().BeFalse("цель перестроена уже без final/merge — не то, что одобрил человек");
        result.Code.Should().Be(WorkflowChangeCodes.RouteChanged);
        var after = _tasks.GetById(epic.Id)!;
        after.Workflow!.TemplateId.Should().Be(tplA.Id, "маршрут не применён");
        WorkflowChangeRules.Fingerprint(after.Workflow).Should()
            .Be(WorkflowChangeRules.Fingerprint(route), "маршрут не изменился");
        after.WorkflowChangeRequest!.State.Should().Be(FeatureWorkflowChangeRequestStates.Pending,
            "отказ не переводит заявку в терминальное состояние");
    }

    // ─── Откат ───────────────────────────────────────────────────────────────────────

    // c4: Rollback восстанавливает Previous ЦЕЛИКОМ (Gates включительно): отпечаток до смены
    // равен отпечатку после отката; на непоследней записи — отказ.
    [Fact]
    public void Rollback_VosstanavlivaetPreviousSGates_PoslednyayaZapisTolko()
    {
        var (epic, tplA, route) = ConfirmedEpic();
        // Человек переподтвердил маршрут с гейтами: откат обязан вернуть их вместе с маршрутом.
        var gated = BuildRoute(epic, tplA);
        gated.Gates = new() { [TaskRoles.Plan] = new StageGateOverride(false, null) };
        var reconfirmed = _tasks.ConfirmWorkflow(epic.Id, gated, source: WorkflowConfirmationSources.Human);
        reconfirmed.Should().NotBeNull();
        var fpBefore = WorkflowChangeRules.Fingerprint(gated);

        var tplB = _tplB;
        var mandate = Mandate(gated, tplB);
        _tasks.IssueMandate(epic.Id, BuildRoute(epic, tplB), mandate).Applied.Should().BeTrue();
        var applied = _tasks.ApplyWorkflowChange(epic.Id, BuildRoute(epic, tplB),
            Ctx(WorkflowChangeRules.Fingerprint(gated), mandate.Id));
        applied.Applied.Should().BeTrue(applied.Error);

        var rolledBack = _tasks.Rollback(epic.Id, applied.ChangeId!);
        rolledBack.Applied.Should().BeTrue(rolledBack.Error);
        var after = _tasks.GetById(epic.Id)!;
        after.Workflow!.TemplateId.Should().Be(tplA.Id);
        after.Workflow.Gates![TaskRoles.Plan].Show.Should().BeFalse("Gates восстановлены вместе с маршрутом");
        WorkflowChangeRules.Fingerprint(after.Workflow).Should().Be(fpBefore,
            "откат возвращает маршрут побайчно: отпечаток до смены равен отпечатку после отката");

        // Откат — сам стал записью журнала: повторный откат прежней записи — не последний.
        var repeated = _tasks.Rollback(epic.Id, applied.ChangeId!);
        repeated.Applied.Should().BeFalse();
        repeated.Code.Should().Be(WorkflowChangeCodes.NotLastChange);
        // Записи до агентской смены тоже в журнале: откат НЕ последней (первой) — отказ.
        var firstChangeId = after.WorkflowHistory!.First(e => e.Kind == FeatureWorkflowChangeKinds.Change).Id;
        _tasks.Rollback(epic.Id, firstChangeId).Code.Should().Be(WorkflowChangeCodes.NotLastChange);
        // Последняя запись — kind=rollback, источник human (откат — решение человека).
        after.WorkflowHistory!.Last().Kind.Should().Be(FeatureWorkflowChangeKinds.Rollback);
        after.WorkflowHistory!.Last().Source.Should().Be(WorkflowConfirmationSources.Human);
        _ = route;
    }

    // B1b (фича 446f75cc): CloneRoute терял NoVerdict — признак поиска пропадал в журнале
    // (Previous) и при откате маршрута; новая задача поиска после отката уже не была
    // поиском (в снимке не было флага). Откат восстанавливает маршрут как есть.
    [Fact]
    public void Откат_Маршрута_СохраняетNoVerdictПоиска()
    {
        var tplA = _store.Save(new WorkflowTemplate
        {
            Name = "Поиск и проверка",
            Stages =
            [
                new() { Role = TaskRoles.Plan },
                new() { Id = "search", Role = TaskRoles.Review, Title = "Поиск", NoVerdict = true,
                    OnReportPrompt = "общий поиск",
                    OnReportPromptsByOutcome = new() { [WorkflowRules.OutcomeSearch] = "поиск завершён" } },
                new() { Id = "check", Role = TaskRoles.Review, Title = "Проверка" },
            ],
        }, WorkflowTemplateScope.Global);
        var epic = _tasks.Create(null, Owner, new CreateTaskRequest("фича", Role: TaskRoles.Feature));
        var routeA = BuildRoute(epic, tplA);
        routeA.Stages.Single(s => s.Id == "search").NoVerdict.Should().BeTrue("флаг заморожен при подтверждении");
        _tasks.ConfirmWorkflow(epic.Id, routeA, source: WorkflowConfirmationSources.Human).Should().NotBeNull();

        // Смена маршрута с записью истории: переподтверждение без этапа поиска.
        var routeB = new FeatureWorkflow
        {
            TemplateId = tplA.Id, Scope = "global",
            Stages =
            [
                new RouteStage { Id = "plan", Role = TaskRoles.Plan },
                new RouteStage { Id = "check", Role = TaskRoles.Review, After = ["plan"] },
            ],
            ConfirmedVersion = tplA.Version, ConfirmedAt = DateTime.UtcNow,
        };
        _tasks.ConfirmWorkflow(epic.Id, routeB, source: WorkflowConfirmationSources.Human).Should().NotBeNull();

        // Журнал сохранил прежний маршрут с флагом.
        var entry = _tasks.GetById(epic.Id)!.WorkflowHistory!.Single();
        entry.Previous.Stages.Single(s => s.Id == "search").NoVerdict.Should().BeTrue(
            "журнал (Previous) не теряет признак поиска — CloneRoute копирует NoVerdict");

        var rollback = _tasks.Rollback(epic.Id, entry.Id);
        rollback.Applied.Should().BeTrue(rollback.Error);
        var after = _tasks.GetById(epic.Id)!;
        after.Workflow!.Stages.Single(s => s.Id == "search").NoVerdict.Should().BeTrue(
            "откат не потерял признак поиска");

        // Новая задача поиска получает снимок с флагом и снова является поиском.
        var search = _tasks.Create(null, Owner, new CreateTaskRequest("поиск",
            FeatureId: epic.Id, Role: TaskRoles.Review, StageId: "search"));
        search.Stage!.NoVerdict.Should().BeTrue();
        search.Stage.OnReportPromptsByOutcome!["search"].Should().Be("поиск завершён");
        SearchReviewPair.IsSearchStage(search).Should().BeTrue();
    }

    // ─── Человеческий confirm: журнал и гашение заявки ───────────────────────────────

    [Fact]
    public void HumanConfirm_PishetZhurnalSPreviousITushitPendingZayavku()
    {
        var (epic, tplA, route) = ConfirmedEpic();
        var tplB = _tplB;
        var request = new FeatureWorkflowChangeRequest
        {
            TemplateId = tplB.Id, Scope = "global", Reason = "хочу B",
            BaseFingerprint = WorkflowChangeRules.Fingerprint(route),
        };
        _tasks.SubmitWorkflowChangeRequest(epic.Id, request).Applied.Should().BeTrue();

        // Правила §4 к человеческому confirm НЕ применяются: B не содержит review-отличий от A,
        // но даже с ними человек проходит — проверяем журнал и гашение.
        _tasks.ConfirmWorkflow(epic.Id, BuildRoute(epic, tplB), source: WorkflowConfirmationSources.Human)
            .Should().NotBeNull();

        var after = _tasks.GetById(epic.Id)!;
        after.WorkflowHistory.Should().ContainSingle();
        var entry = after.WorkflowHistory![0];
        entry.Source.Should().Be(WorkflowConfirmationSources.Human);
        entry.Kind.Should().Be(FeatureWorkflowChangeKinds.Change);
        entry.Previous.TemplateId.Should().Be(tplA.Id);
        after.WorkflowChangeRequest!.State.Should().Be(FeatureWorkflowChangeRequestStates.Superseded);
    }

    // ─── Закрытие эпика ──────────────────────────────────────────────────────────────

    // c4: закрытие эпика (Done) гасит механизм: активный мандат → revoked, pending → rejected.
    [Fact]
    public void ZakrytieEpika_MandateRevokedZayavkaRejected()
    {
        var (epic, _, route) = ConfirmedEpic();
        var tplB = _tplB;
        var mandate = Mandate(route, tplB);
        _tasks.IssueMandate(epic.Id, BuildRoute(epic, tplB), mandate).Applied.Should().BeTrue();
        _tasks.SubmitWorkflowChangeRequest(epic.Id, new FeatureWorkflowChangeRequest
        {
            TemplateId = tplB.Id, Reason = "заявка", BaseFingerprint = WorkflowChangeRules.Fingerprint(route),
        }).Applied.Should().BeTrue();

        _tasks.Update(epic.Id, new UpdateTaskRequest(Status: TaskItemStatus.Done));

        var after = _tasks.GetById(epic.Id)!;
        after.Status.Should().Be(TaskItemStatus.Done);
        after.WorkflowMandate!.State.Should().Be(FeatureWorkflowMandateStates.Revoked);
        after.WorkflowChangeRequest!.State.Should().Be(FeatureWorkflowChangeRequestStates.Rejected);
    }

    // Журнал держит не больше MaxHistoryEntries записей (FIFO): старейшие отбрасываются.
    [Fact]
    public void Zhurnal_HvostHranitsNeBolsheDesyatiZapisey()
    {
        var (epic, tplA, _) = ConfirmedEpic();
        var tplB = _tplB;
        // 12 смен поочерёдно A→B→A...: журнал не должен превысить потолок.
        for (var i = 0; i < 12; i++)
        {
            var current = _tasks.GetById(epic.Id)!.Workflow!;
            var target = current.TemplateId == tplA.Id ? BuildRoute(epic, tplB) : BuildRoute(epic, tplA);
            _tasks.ConfirmWorkflow(epic.Id, target, source: WorkflowConfirmationSources.Human).Should().NotBeNull();
        }
        var history = _tasks.GetById(epic.Id)!.WorkflowHistory!;
        history.Should().HaveCount(WorkflowChangeRules.MaxHistoryEntries);
        // FIFO: в журнале остались ПОСЛЕДНИЕ записи — последняя смена это 12-я (шаблон B, чёт).
        history.Last().Previous.TemplateId.Should().NotBeEmpty();
    }

    // ─── R-M2 §1: guard «source=agent только с контекстом смены» ──────────────────────

    // Мутация «снять guard в ConfirmCore» краснит этот тест: публичный confirm под агентом
    // записал бы маршрут без CAS/мандата/§4 и без journal-записи.
    [Fact]
    public void PublickiiConfirmSAgentom_BezKontekstaSmeny_OtkazBadSource()
    {
        var (epic, _, route) = ConfirmedEpic();
        var tplB = _tplB;
        var fpBefore = WorkflowChangeRules.Fingerprint(epic.Workflow!);

        // Оба публичных overload'а зовут ConfirmCore с change: null — agent там отказан.
        var first = _tasks.ConfirmWorkflow(epic.Id, BuildRoute(epic, tplB), source: WorkflowConfirmationSources.Agent);
        var second = _tasks.ConfirmWorkflow(epic.Id, BuildRoute(epic, tplB), true,
            WorkflowConfirmationSources.Agent, false, out _);
        first.Should().BeNull();
        second.Should().BeNull();

        // Отказ ничего не записал: маршрут тот же, отпечаток тот же, журнал пуст,
        // производные маршрута (ConfirmationSource) не тронуты.
        var after = _tasks.GetById(epic.Id)!;
        after.Workflow!.TemplateId.Should().Be(route.TemplateId);
        WorkflowChangeRules.Fingerprint(after.Workflow).Should().Be(fpBefore);
        after.Workflow.ConfirmationSource.Should().Be(WorkflowConfirmationSources.Human,
            "отказ не доходит до записи производных — источник прежний");
        after.WorkflowHistory.Should().BeNullOrEmpty("agent-без-контекста журнал не ведёт и не меняет");
    }
}