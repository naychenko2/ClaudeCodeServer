using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services.Tasks;
using FluentAssertions;
using Xunit;

namespace ClaudeHomeServer.Tasks.Tests;

// M2 (разрез 6fa30f10 §1, §4): чистые правила агентской смены маршрута — отпечаток, запреты
// и покрытие мандатом. Без стенда и TaskManager: всё детерминировано.
public class WorkflowChangeRulesTests
{
    private static RouteStage Stage(string role, bool? show = null, bool? approval = null, string? executor = null) =>
        new() { Id = role, Role = role, After = [], Show = show, Approval = approval, Executor = executor };

    // Маршрут «роль + final + merge»: правила final/merge не срабатывают, если их не ловит сам тест.
    private static FeatureWorkflow Route(string templateId, params RouteStage[] middle) => new()
    {
        TemplateId = templateId,
        Scope = "global",
        Stages = [.. middle, Stage(TaskRoles.Final), Stage(TaskRoles.Merge)],
        Skipped = [],
        ConfirmedVersion = 1,
        ConfirmedAt = DateTime.UtcNow,
    };

    // ─── Fingerprint ────────────────────────────────────────────────────────────────

    [Fact]
    public void Fingerprint_ОдинаковыйМаршрут_ОдинОтпечаток()
    {
        var a = Route("t", Stage(TaskRoles.Plan));
        var b = Route("t", Stage(TaskRoles.Plan));

        WorkflowChangeRules.Fingerprint(a).Should().Be(WorkflowChangeRules.Fingerprint(b));
    }

    [Fact]
    public void Fingerprint_ЛюбаяПравкаМаршрута_МеняетОтпечаток()
    {
        var basis = Route("t", Stage(TaskRoles.Plan));
        var fp = WorkflowChangeRules.Fingerprint(basis);

        var showChanged = Route("t", Stage(TaskRoles.Plan, show: false));
        var approvalChanged = Route("t", Stage(TaskRoles.Plan, approval: true));
        var executorChanged = Route("t", Stage(TaskRoles.Plan, executor: WorkflowStageExecutors.Staff));
        var templateChanged = Route("t2", Stage(TaskRoles.Plan));
        var skippedChanged = Route("t", Stage(TaskRoles.Plan));
        skippedChanged.Skipped = ["qa"];

        WorkflowChangeRules.Fingerprint(showChanged).Should().NotBe(fp);
        WorkflowChangeRules.Fingerprint(approvalChanged).Should().NotBe(fp);
        WorkflowChangeRules.Fingerprint(executorChanged).Should().NotBe(fp);
        WorkflowChangeRules.Fingerprint(templateChanged).Should().NotBe(fp);
        WorkflowChangeRules.Fingerprint(skippedChanged).Should().NotBe(fp);
    }

    [Fact]
    public void Fingerprint_GatesVhodyatVOtpechatok_PoryadokKlyuchejNeVazhen()
    {
        var gatesA = Route("t", Stage(TaskRoles.Plan, show: false));
        gatesA.Gates = new() { ["plan"] = new StageGateOverride(false, null) };
        var gatesB = Route("t", Stage(TaskRoles.Plan, show: false));
        gatesB.Gates = new() { ["plan"] = new StageGateOverride(false, null) };

        WorkflowChangeRules.Fingerprint(gatesA).Should().NotBe(WorkflowChangeRules.Fingerprint(Route("t", Stage(TaskRoles.Plan))));
        // Порядок вставки ключей в словарь не должен менять отпечаток (сериализация JSON не гарантирует порядок).
        WorkflowChangeRules.Fingerprint(gatesA).Should().Be(WorkflowChangeRules.Fingerprint(gatesB));
    }

    // ─── B1b (фича 446f75cc): отпечаток не сдвинулся после правок шага ────────────────

    // Контрольная строка: вычислена ДО правок B1b (NoVerdict в CloneRoute, словарь
    // исходов в снимке) по коду до правок. Отпечаток маршрута обязан равняться ей:
    // правки шага не трогают WorkflowChangeRules.Fingerprint.
    private const string KontrolFingerprint = "b9990b24dec8f4e91089a4b7d9ce4aed1c847f75d1256713f494e2a1f6b3c0d2";

    private static FeatureWorkflow Kontrol() => new()
    {
        TemplateId = "fp-kontrol",
        Scope = "global",
        ConfirmedVersion = 3,
        Stages =
        [
            new RouteStage { Id = "plan", Role = TaskRoles.Plan, After = [],
                Show = true, Approval = true, Executor = WorkflowStageExecutors.Staff },
            new RouteStage { Id = "search", Role = TaskRoles.Review, After = ["plan"],
                NoVerdict = true, Title = "поиск" },
        ],
        Skipped = ["qa"],
    };

    [Fact]
    public void Fingerprint_КонтрольнаяСтрока_ПравкиB1bNeIzmenili()
    {
        WorkflowChangeRules.Fingerprint(Kontrol()).Should().Be(KontrolFingerprint,
            "контрольная строка вычислена до правок B1b: NoVerdict в CloneRoute и словарь исходов в снимке не должны сдвигать отпечаток маршрута");
        // NoVerdict и Title в состав отпечатка не входят: их изменение не двигает отпечаток.
        var noFlag = Kontrol();
        noFlag.Stages[1].NoVerdict = null;
        noFlag.Stages[1].Title = null;
        WorkflowChangeRules.Fingerprint(noFlag).Should().Be(KontrolFingerprint);
    }

    // Правка текстов и словаря шаблона не меняет отпечаток маршрута: словарь в RouteStage
    // не переносится вовсе (контракт v1 §1), а имя этапа (Title) в отпечаток не входит.
    // Мандат с тем же BaseFingerprint остаётся действующим.
    [Fact]
    public void Covers_ПравкаТекстовШаблона_НеСдвигаетМандат()
    {
        var before = Kontrol();
        var after = Kontrol();
        after.Stages[1].Title = "поиск (уточнённый)";

        WorkflowChangeRules.Fingerprint(after).Should().Be(WorkflowChangeRules.Fingerprint(before),
            "имя не входит в отпечаток: правка текстов шаблона не меняет маршрут");
        WorkflowChangeRules.Covers(Mandate(before), before, after, delegated: false, DateTime.UtcNow)
            .Should().BeTrue("мандат с тем же BaseFingerprint покрывает: маршрут не сдвинулся");
    }

    // ─── Check: запреты §4 ──────────────────────────────────────────────────────────

    [Fact]
    public void Check_ChistoyePravilo_Pusto()
    {
        var route = Route("t", Stage(TaskRoles.Plan), Stage(TaskRoles.Step));

        WorkflowChangeRules.Check(route, Route("t2", Stage(TaskRoles.Plan), Stage(TaskRoles.Step)), [])
            .Should().BeEmpty();
    }

    // Дыра 1 (разрез §0): шаблон БЕЗ final валиден — смена шаблона не должна убирать финал молча.
    [Fact]
    public void Check_TselBezFinalITogoBezMerge_OtkazPoOboeImRodiley()
    {
        var current = Route("t", Stage(TaskRoles.Plan));
        var target = new FeatureWorkflow
        {
            TemplateId = "t2", Scope = "global",
            Stages = [Stage(TaskRoles.Plan)],
            ConfirmedVersion = 1, ConfirmedAt = DateTime.UtcNow,
        };

        var errors = WorkflowChangeRules.Check(current, target, []);
        errors.Should().HaveCount(2);
        errors[0].Should().Contain(TaskRoles.Final);
        errors[1].Should().Contain(TaskRoles.Merge);
    }

    // Снижение гейта (c2, мутация «сравнение гейтов выключено» красит): builtin-team
    // (plan Approval=true) → builtin-full-cycle (plan Approval=false).
    [Fact]
    public void Check_SnizhenieApproval_Otkaz()
    {
        var current = Route("builtin-team", Stage(TaskRoles.Plan, approval: true));
        var target = Route("builtin-full-cycle", Stage(TaskRoles.Plan, approval: false));

        var errors = WorkflowChangeRules.Check(current, target, []);
        errors.Should().Contain(e => e.Contains(TaskRoles.Plan) && e.Contains("Approval"));
    }

    [Fact]
    public void Check_SnizhenieShow_Otkaz()
    {
        var current = Route("t", Stage(TaskRoles.Plan, show: true));
        var target = Route("t2", Stage(TaskRoles.Plan, show: false));

        var errors = WorkflowChangeRules.Check(current, target, []);
        errors.Should().Contain(e => e.Contains(TaskRoles.Plan) && e.Contains("Show"));
    }

    // Этап с ЯВНЫМ Approval=true нельзя снять или потерять — отдельный запрет поверх сравнения max.
    [Fact]
    public void Check_EtalSYavnymApproval_SnyatieOtkaz()
    {
        var current = Route("t", Stage(TaskRoles.Plan, approval: true));
        var target = Route("t2");

        var errors = WorkflowChangeRules.Check(current, target, []);
        errors.Should().Contain(e => e.Contains("plan") && e.Contains("снять или потерять нельзя"));
    }

    [Fact]
    public void Check_ExecutorNeMenyaetsya_Otkaz()
    {
        var current = Route("t", Stage(TaskRoles.Plan, executor: WorkflowStageExecutors.Staff));
        var target = Route("t2", Stage(TaskRoles.Plan, executor: WorkflowStageExecutors.Task));

        var errors = WorkflowChangeRules.Check(current, target, []);
        errors.Should().ContainSingle().Which.Should().Contain("Executor");
    }

    [Fact]
    public void Check_InterviewDobavlyaetsya_Otkaz()
    {
        var current = Route("t", Stage(TaskRoles.Plan));
        var target = Route("t2", Stage(TaskRoles.Interview), Stage(TaskRoles.Plan));

        var errors = WorkflowChangeRules.Check(current, target, []);
        errors.Should().ContainSingle().Which.Should().Contain(TaskRoles.Interview);
    }

    [Fact]
    public void Check_EtapSZadachamiSNyatieIOtkazIRolSovpadaetNeVsegda()
    {
        var current = Route("t", Stage(TaskRoles.Plan), Stage(TaskRoles.Qa));
        var target = Route("t2", Stage(TaskRoles.Plan));
        var task = new TaskItem
        {
            Id = "t1", FeatureId = "e1", Title = "проверка",
            Stage = new StageSnapshot { TemplateId = "t", StageId = TaskRoles.Qa, Role = TaskRoles.Qa },
        };

        var removed = WorkflowChangeRules.Check(current, target, [task]);
        removed.Should().ContainSingle().Which.Should().Contain(TaskRoles.Qa).And.Contain("задача");

        // Тот же id, но роль в цели другая — роль этапа не меняется.
        var roleChanged = Route("t2", Stage(TaskRoles.Plan), new RouteStage { Id = TaskRoles.Qa, Role = TaskRoles.Review, After = [] });
        var roleError = WorkflowChangeRules.Check(current, roleChanged, [task]);
        roleError.Should().ContainSingle().Which.Should().Contain("роль");
    }

    [Fact]
    public void Check_SirotaSlepkovIsklyuchenya_PustyjStageIdNeMeshaet()
    {
        var current = Route("t", Stage(TaskRoles.Qa));
        var target = Route("t2", Stage(TaskRoles.Qa));
        // Слепок до графа (StageId пуст) — не привязка к этапу.
        var legacy = new TaskItem { Id = "t1", FeatureId = "e1", Stage = new StageSnapshot { Role = TaskRoles.Qa } };

        WorkflowChangeRules.Check(current, target, [legacy]).Should().BeEmpty();
    }

    // ─── Covers ─────────────────────────────────────────────────────────────────────

    private static FeatureWorkflowMandate Mandate(FeatureWorkflow current, string? targetTemplateId = null,
        string[]? allowedSkips = null, DateTime? expires = null, string? requestFingerprint = null) => new()
        {
            IssuedAt = DateTime.UtcNow,
            IssuedByUserId = "u",
            ExpiresAt = expires ?? DateTime.UtcNow.AddHours(24),
            BaseFingerprint = WorkflowChangeRules.Fingerprint(current),
            TargetTemplateId = targetTemplateId,
            AllowedSkips = allowedSkips?.ToList() ?? [],
            RequestFingerprint = requestFingerprint,
        };

    [Fact]
    public void Covers_VseUsloviyaOtpravo_True()
    {
        var current = Route("t", Stage(TaskRoles.Plan), Stage(TaskRoles.Qa));
        var target = Route("t", Stage(TaskRoles.Plan));

        WorkflowChangeRules.Covers(Mandate(current), current, target, delegated: false, DateTime.UtcNow)
            .Should().BeTrue();
    }

    // Мутация «Covers всегда true» красит именно этот тест: без мандата покрытие не появляется.
    [Fact]
    public void Covers_BezMandata_Lozh()
    {
        var current = Route("t");
        WorkflowChangeRules.Covers(null, current, Route("t"), delegated: false, DateTime.UtcNow).Should().BeFalse();
    }

    [Fact]
    public void Covers_ProstrokesiyaIStatiyaOtkaz()
    {
        var current = Route("t", Stage(TaskRoles.Plan), Stage(TaskRoles.Qa));
        var target = Route("t", Stage(TaskRoles.Plan));
        var now = DateTime.UtcNow;

        WorkflowChangeRules.Covers(Mandate(current, expires: now.AddSeconds(-1)), current, target, false, now)
            .Should().BeFalse("протухший мандат (expired — производный от ExpiresAt)");
        var used = Mandate(current);
        used.State = FeatureWorkflowMandateStates.Used;
        WorkflowChangeRules.Covers(used, current, target, false, now).Should().BeFalse();
        var revoked = Mandate(current);
        revoked.State = FeatureWorkflowMandateStates.Revoked;
        WorkflowChangeRules.Covers(revoked, current, target, false, now).Should().BeFalse();
    }

    [Fact]
    public void Covers_ChuzhayaBazaICheltTarget_Otkaz()
    {
        var current = Route("t", Stage(TaskRoles.Plan), Stage(TaskRoles.Qa));
        var target = Route("t", Stage(TaskRoles.Plan));

        var stale = Mandate(current);
        stale.BaseFingerprint = "отпечаток-древнего-маршрута";
        WorkflowChangeRules.Covers(stale, current, target, false, DateTime.UtcNow).Should().BeFalse();

        WorkflowChangeRules.Covers(Mandate(current, targetTemplateId: "drugoy-shablon"), current, target, false, DateTime.UtcNow)
            .Should().BeFalse("цель не совпадает с TargetTemplateId");
    }

    [Fact]
    public void Covers_PropuskiVnedopuska_Otkaz_VNutriDopuska_True()
    {
        var current = Route("t", Stage(TaskRoles.Plan), Stage(TaskRoles.Qa));
        var target = Route("t", Stage(TaskRoles.Plan));
        target.Skipped = [TaskRoles.Qa];

        WorkflowChangeRules.Covers(Mandate(current), current, target, false, DateTime.UtcNow)
            .Should().BeFalse("пропуск qa не разрешён мандатом");
        WorkflowChangeRules.Covers(Mandate(current, allowedSkips: new[] { TaskRoles.Qa }), current, target, false, DateTime.UtcNow)
            .Should().BeTrue();
        // Пропуск, уже стоявший в текущем маршруте, разрешён всегда (наследуется целью).
        var inherited = Route("t", Stage(TaskRoles.Plan));
        inherited.Skipped = [TaskRoles.Qa];
        var targetInherited = Route("t", Stage(TaskRoles.Plan));
        targetInherited.Skipped = [TaskRoles.Qa];
        WorkflowChangeRules.Covers(Mandate(inherited), inherited, targetInherited, false, DateTime.UtcNow)
            .Should().BeTrue();
    }

    [Fact]
    public void Covers_DelegirovanniyHodOtkaz()
    {
        var current = Route("t");
        WorkflowChangeRules.Covers(Mandate(current), current, Route("t"), delegated: true, DateTime.UtcNow)
            .Should().BeFalse("исполнитель шага применяет только по своей линии — не применяет ничего");
    }

    [Fact]
    public void Covers_RequestFingerprintTochnoeSovpadenie()
    {
        // TargetTemplateId=null → цель обязана быть тем же шаблоном, что и текущий.
        var current = Route("t", Stage(TaskRoles.Plan));
        var target = Route("t", Stage(TaskRoles.Plan));
        var fp = WorkflowChangeRules.Fingerprint(target);

        WorkflowChangeRules.Covers(Mandate(current, requestFingerprint: fp), current, target, false, DateTime.UtcNow)
            .Should().BeTrue();
        WorkflowChangeRules.Covers(Mandate(current, requestFingerprint: "drugoy"), current, target, false, DateTime.UtcNow)
            .Should().BeFalse("мандат под заявку: применить можно ровно её");
    }
}