using System.Reflection;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services.Tasks;
using FluentAssertions;
using Microsoft.Extensions.Configuration;
using Xunit;

namespace ClaudeHomeServer.Tasks.Tests;

// S-AP: решение по результату этапа — единственный писатель TaskManager.DecideStageResult,
// гейт согласования при ЛЮБОМ числе родителей и общий переход артефакта в Done.
//
// Инвариант: решение по результату этапа пишет только человек через DecideStageResult.
// Два жизненных цикла артефакта (уточнение по блокеру 10.12):
// - ШТАБНОЙ план (RecordStaffPlan) рождается УЖЕ approved — «Запустить» на карточке есть
//   решение человека по версии, волна зовётся после клика. pending у штабного артефакта не
//   ставится никогда (тест ШтабнойПлан_РождаетсяApproved).
// - pending — только там, где артефакт завершается ДО решения: interview/design и plan-
//   задача в режиме task. Общий переход в Done (ApplyStageResultVersion) ставит pending при
//   явном Approval=on, approved/auto при Approval=off, не синтезирует решения при отсутствии
//   поля (старый маршрут). Тесты DecideStageResult/гейта строятся на таком артефакте
//   (хелпер DoneArtifact — plan-задача режима task, доведённая до Done).
//
// Пути, которые тесты закрывают поимённо:
// - A3: устаревшая версия → Stale, состояние не меняется (мутация «убрать проверку версии»
//   красит СтараяВерсия_Stale);
// - A5: два параллельных решения одной версии (approve ∥ return) — ровно одно применено,
//   второе Stale; ключ — задача+версия, не экземпляр (барьер/событие, без Task.Delay;
//   мутация «убрать лок» красит ДваПараллельных);
// - A7: возврат без комментария — отказ (400-семантика); с комментарием — вторая версия
//   после следующего Done;
// - A8: правка ResultMarkdown/PlanSteps у pending-артефакта отклоняется;
// - A6: гейт с ОДНИМ родителем блокирует запуск на plan-задаче режима task (мутация
//   «гейт только при ≥2 родителях» красит ГейтСОднимРодителем);
// - Approval=off → approved/auto внутри перехода в Done; старый маршрут (поля нет) →
//   решения нет (легаси);
// - повтор того же решения той же версии идемпотентен;
// - новая версия plan-артефакта помечает старую карточку superseded;
// - штабной артефакт (RecordStaffPlan) рождается approved с автором по умолчанию "auto";
// - решение переживает рестарт (стор), при импорте не синтезируется;
// - MCP/REST-запросы (CreateTaskRequest/UpdateTaskRequest) полей решения не несут.
public class StageDecisionTests : IDisposable
{
    private readonly string _dir = Path.Combine(Path.GetTempPath(), $"stagedec_{Guid.NewGuid():N}");
    private readonly TaskManager _tasks;
    private const string Owner = "u";

    public StageDecisionTests()
    {
        Directory.CreateDirectory(_dir);
        _tasks = new TaskManager(BuildConfig());
    }

    public void Dispose()
    {
        _tasks.Dispose();
        try { Directory.Delete(_dir, recursive: true); } catch { /* уборка best-effort */ }
    }

    private IConfiguration BuildConfig() => new ConfigurationBuilder()
        .AddInMemoryCollection(new Dictionary<string, string?>
        {
            ["DataPath"] = Path.Combine(_dir, "projects.json"),
            ["Tasks:SaveDebounceMs"] = "0",
        })
        .Build();

    // Эпик с подтверждённым маршрутом: plan (Approval задан ЯВНО) → step (один родитель).
    // approval: true — явное согласование; false — явный отказ; null — поле отсутствует
    // (старый маршрут: решения не синтезируется, гейт не срабатывает).
    private TaskItem MkEpic(bool? approval)
    {
        var epic = _tasks.Create(null, Owner, new CreateTaskRequest(
            Title: "Фича " + Guid.NewGuid().ToString("N")[..8],
            Role: TaskRoles.Feature, CreatedByHuman: false));
        _tasks.ConfirmWorkflow(epic.Id, new FeatureWorkflow
        {
            TemplateId = "test-stage-decision",
            Scope = "global",
            Stages =
            [
                new RouteStage
                {
                    Id = "plan", Role = TaskRoles.Plan, Title = "План",
                    Approval = approval,
                },
                new RouteStage { Id = "step", Role = TaskRoles.Step, Title = "Шаги", After = ["plan"] },
            ],
            ConfirmedVersion = 1,
            ConfirmedAt = DateTime.UtcNow,
        }, onlyIfUnconfirmed: false, source: WorkflowConfirmationSources.Human);
        return epic;
    }

    // Артефакт, завершающийся ДО решения (plan-задача режима task, P2-6): создаётся обычной
    // задачей этапа plan и доводится до Done — общий переход (ApplyStageResultVersion) ставит
    // ResultVersion=1 и решение по СЫРОМУ полю маршрута: pending (Approval=on), approved/auto
    // (Approval=off), решения нет (поля нет). Именно такой артефакт — объект DecideStageResult
    // и гейта с одним родителем (A6). ШТАБНОЙ артефакт (RecordStaffPlan) рождается approved —
    // см. ШтабнойПлан_РождаетсяApproved.
    private TaskItem DoneArtifact(TaskItem epic)
    {
        var task = _tasks.Create(null, Owner, new CreateTaskRequest(
            Title: "План фичи", Role: TaskRoles.Plan, FeatureId: epic.Id, StageId: "plan"));
        _tasks.Update(task.Id, new UpdateTaskRequest { Status = TaskItemStatus.Done });
        return _tasks.GetById(task.Id)!;
    }

    // Штабной артефакт плана (RecordStaffPlan) — рождается approved.
    private TaskItem PlanArtifact(TaskItem epic, string planId = "plan-1", int version = 1) =>
        _tasks.RecordStaffPlan(epic.Id, planId, version,
        [new PlannedStep { StepRef = "S1", Title = "Шаг 1" }], sourceSessionId: "chat-staff")!;

    // === A3: устаревшая версия — Stale, состояние не меняется ===
    [Fact]
    public void DecideStage_СтараяВерсия_Stale_СостояниеНеИзменилось()
    {
        var epic = MkEpic(approval: true);
        var artifact = DoneArtifact(epic);
        artifact.StageDecision!.State.Should().Be(StageDecisionStates.Pending,
            "arrange: Approval=on — артефакт ждёт решения");

        // Версия не совпадает с ResultVersion — Stale, решение не меняется.
        var stale = _tasks.DecideStageResult(artifact.Id, 999, StageDecisionStates.Approved, null, Owner);
        stale!.Outcome.Should().Be(TaskManager.StageDecisionOutcomes.Stale);
        _tasks.GetById(artifact.Id)!.StageDecision!.State.Should().Be(StageDecisionStates.Pending,
            "устаревшая версия не меняет состояние");
        _tasks.GetById(artifact.Id)!.StageDecision!.Version.Should().Be(1);

        // Текущая версия — применяется.
        var ok = _tasks.DecideStageResult(artifact.Id, 1, StageDecisionStates.Approved, null, Owner);
        ok!.Outcome.Should().Be(TaskManager.StageDecisionOutcomes.Applied);
        _tasks.GetById(artifact.Id)!.StageDecision!.State.Should().Be(StageDecisionStates.Approved);
    }

    // === A5: два параллельных решения одной версии — ровно одно применено ===
    [Fact]
    public async Task DecideStage_ДваПараллельных_ОдноПрименено()
    {
        var epic = MkEpic(approval: true);
        var artifact = DoneArtifact(epic);

        // Детерминированная гонка (образец — RecordStaffPlan_ДвеПараллельных): первый вызов
        // входит в лок задачи и висит на шве ДО чтения решения; второй ждёт тот же лок.
        // После освобождения первый применяет approved, второй видит State != pending → Stale.
        // Мутация «убрать лок» красит тест: оба прочитают pending и применят оба решения.
#pragma warning disable xUnit1031
        var entered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        _tasks.StageDecisionInterleaveHook = () =>
        {
            entered.TrySetResult();
            release.Task.GetAwaiter().GetResult();
        };
        try
        {
            var approve = Task.Run(() =>
                _tasks.DecideStageResult(artifact.Id, 1, StageDecisionStates.Approved, null, Owner));
            await entered.Task.WaitAsync(TimeSpan.FromSeconds(30));
            var ret = Task.Run(() =>
                _tasks.DecideStageResult(artifact.Id, 1, StageDecisionStates.Returned, "доработать", Owner));
            release.TrySetResult();
            var results = await Task.WhenAll(approve, ret);

            results.Count(r => r!.Outcome == TaskManager.StageDecisionOutcomes.Applied)
                .Should().Be(1, "ровно одно решение применено");
            results.Count(r => r!.Outcome == TaskManager.StageDecisionOutcomes.Stale)
                .Should().Be(1, "второе получает Stale (на двери — 409)");
            var final = _tasks.GetById(artifact.Id)!;
            final.StageDecision!.Version.Should().Be(1);
            final.StageDecision.State.Should().BeOneOf(
                StageDecisionStates.Approved, StageDecisionStates.Returned);
        }
        finally
        {
            _tasks.StageDecisionInterleaveHook = null;
        }
#pragma warning restore xUnit1031
    }

    // === A7: возврат без комментария — отказ; с комментарием — вторая версия ===
    [Fact]
    public void DecideStage_ВозвратБезКомментария_Отказ_СКомментарием_ВтораяВерсия()
    {
        var epic = MkEpic(approval: true);
        var artifact = DoneArtifact(epic);

        // Возврат без комментария — отказ (400-семантика), состояние не меняется.
        Action withoutComment = () =>
            _tasks.DecideStageResult(artifact.Id, 1, StageDecisionStates.Returned, null, Owner);
        withoutComment.Should().Throw<InvalidOperationException>();
        _tasks.GetById(artifact.Id)!.StageDecision!.State.Should().Be(StageDecisionStates.Pending);

        // С комментарием — применено, задача в работе (доработка).
        var returned = _tasks.DecideStageResult(artifact.Id, 1,
            StageDecisionStates.Returned, "переделать план", Owner);
        returned!.Outcome.Should().Be(TaskManager.StageDecisionOutcomes.Applied);
        var afterReturn = _tasks.GetById(artifact.Id)!;
        afterReturn.Status.Should().Be(TaskItemStatus.InProgress,
            "возврат переводит задачу в работу");
        afterReturn.StageDecision!.State.Should().Be(StageDecisionStates.Returned);
        afterReturn.StageDecision.Comment.Should().Be("переделать план");
        afterReturn.AwaitingHumanSince.Should().BeNull("ожидание снято решением");

        // Следующий Done даёт версию 2 и новое pending-решение.
        _tasks.Update(artifact.Id, new UpdateTaskRequest { Status = TaskItemStatus.Done });
        var second = _tasks.GetById(artifact.Id)!;
        second.ResultVersion.Should().Be(2, "следующий Done инкрементирует версию");
        second.StageDecision!.Version.Should().Be(2);
        second.StageDecision.State.Should().Be(StageDecisionStates.Pending,
            "новая версия снова ждёт решения");
    }

    // === A8: правка результата при pending отклоняется ===
    [Fact]
    public void ПравкаРезультатаПриPending_Отказ()
    {
        var epic = MkEpic(approval: true);
        var artifact = DoneArtifact(epic);

        Action editResult = () =>
            _tasks.Update(artifact.Id, new UpdateTaskRequest { ResultMarkdown = "правка" });
        Action editSteps = () =>
            _tasks.Update(artifact.Id, new UpdateTaskRequest
            {
                PlanSteps = [new PlannedStep { StepRef = "S9", Title = "Шаг 9" }],
            });
        editResult.Should().Throw<InvalidOperationException>()
            .WithMessage("*ждёт согласования*");
        editSteps.Should().Throw<InvalidOperationException>();

        // После согласования правка разрешена.
        _tasks.DecideStageResult(artifact.Id, 1, StageDecisionStates.Approved, null, Owner);
        editResult.Should().NotThrow();
    }

    // === A6: гейт с ОДНИМ родителем блокирует запуск (plan-задача режима task, pending) ===
    [Fact]
    public void ГейтСОднимРодителем_БлокируетЗапускПокаНеСогласовано()
    {
        var epic = MkEpic(approval: true);
        // Артефакт, завершающийся ДО решения (plan-задача режима task) — ждёт согласования.
        var artifact = DoneArtifact(epic);
        artifact.StageDecision!.State.Should().Be(StageDecisionStates.Pending);
        var step = _tasks.Create(null, Owner, new CreateTaskRequest(
            Title: "Шаг фичи", Role: TaskRoles.Step, FeatureId: epic.Id, StageId: "step"));

        // Артефакт plan не согласован — запуск шага (его единственный родитель — plan)
        // блокируется. Мутация «гейт только при ≥2 родителях» красит тест: step.After.Count==1.
        var refusal = _tasks.FeatureRouteLaunchRefusal(step);
        refusal.Should().NotBeNull("этап plan ждёт согласования человеком");
        refusal.Should().Contain("ждёт согласования");
        refusal.Should().Contain("v1");

        // После согласования гейт открыт.
        _tasks.DecideStageResult(artifact.Id, 1, StageDecisionStates.Approved, null, Owner);
        _tasks.FeatureRouteLaunchRefusal(step).Should().BeNull();
    }

    // === Approval=off → approved/auto внутри перехода в Done ===
    [Fact]
    public void ApprovalOff_АвтоСогласовано()
    {
        var epic = MkEpic(approval: false);
        var artifact = DoneArtifact(epic);

        artifact.Status.Should().Be(TaskItemStatus.Done);
        artifact.ResultVersion.Should().Be(1);
        artifact.StageDecision!.State.Should().Be(StageDecisionStates.Approved,
            "Approval=off — решение approved/auto без ожидания");
        artifact.StageDecision.By.Should().Be("auto");
        artifact.AwaitingHumanSince.Should().BeNull("ожидания нет");
        // Гейт открыт: артефакт уже согласован.
        var step = _tasks.Create(null, Owner, new CreateTaskRequest(
            Title: "Шаг", Role: TaskRoles.Step, FeatureId: epic.Id, StageId: "step"));
        _tasks.FeatureRouteLaunchRefusal(step).Should().BeNull();
    }

    // === Старый маршрут (поля Approval нет): решения нет, гейт не срабатывает ===
    [Fact]
    public void СтарыйМаршрут_РешенияНет_ГейтМолчит()
    {
        var epic = MkEpic(approval: null);
        var artifact = DoneArtifact(epic);

        artifact.StageDecision.Should().BeNull("старый маршрут не синтезирует решение");
        artifact.AwaitingHumanSince.Should().BeNull();
        var step = _tasks.Create(null, Owner, new CreateTaskRequest(
            Title: "Шаг", Role: TaskRoles.Step, FeatureId: epic.Id, StageId: "step"));
        _tasks.FeatureRouteLaunchRefusal(step).Should().BeNull(
            "старый маршрут: гейт согласования не срабатывает (легаси-поведение)");
    }

    // === Повтор того же решения той же версии идемпотентен ===
    [Fact]
    public void DecideStage_ПовторТогоЖеРешения_Идемпотентен()
    {
        var epic = MkEpic(approval: true);
        var artifact = DoneArtifact(epic);

        var first = _tasks.DecideStageResult(artifact.Id, 1, StageDecisionStates.Approved, null, Owner);
        first!.Outcome.Should().Be(TaskManager.StageDecisionOutcomes.Applied);
        var repeat = _tasks.DecideStageResult(artifact.Id, 1, StageDecisionStates.Approved, null, Owner);
        repeat!.Outcome.Should().Be(TaskManager.StageDecisionOutcomes.Unchanged,
            "повтор того же решения той же версии — 200 без изменений");
        _tasks.GetById(artifact.Id)!.StageDecision!.State.Should().Be(StageDecisionStates.Approved);
    }

    // === Штабной план (RecordStaffPlan) рождается УЖЕ approved — pending не ставится ===
    [Fact]
    public void ШтабнойПлан_РождаетсяApproved()
    {
        var epic = MkEpic(approval: true);
        var artifact = PlanArtifact(epic);

        // Уточнение по блокеру: «Запустить» на карточке — решение человека по версии, волна
        // зовётся после клика. Артефакт рождается approved (версия 1), pending — никогда,
        // ожидания нет. Мутация «штабной артефакт pending» (вернуть ApplyStageResultVersion
        // в RecordStaffPlan) красит этот тест.
        artifact.Status.Should().Be(TaskItemStatus.Done);
        artifact.ResultVersion.Should().Be(1);
        artifact.StageDecision!.State.Should().Be(StageDecisionStates.Approved,
            "штабной артефакт рождается согласованным");
        artifact.StageDecision.Version.Should().Be(1);
        artifact.StageDecision.By.Should().Be("auto", "автор по умолчанию — auto");
        artifact.AwaitingHumanSince.Should().BeNull("ожидания у штабного артефакта нет");

        // Гейт не запирает свою же волну: артефакт уже approved.
        var step = _tasks.Create(null, Owner, new CreateTaskRequest(
            Title: "Шаг", Role: TaskRoles.Step, FeatureId: epic.Id, StageId: "step"));
        _tasks.FeatureRouteLaunchRefusal(step).Should().BeNull(
            "штабной артефакт approved — гейт не запирает шаги волны");
    }

    // === Новая версия plan-артефакта помечает старую карточку superseded ===
    [Fact]
    public void RecordStaffPlan_НоваяВерсия_СтараяКарточкаSuperseded()
    {
        var epic = MkEpic(approval: true);
        var v1 = PlanArtifact(epic, "plan-1", 1);
        v1.StageDecision!.State.Should().Be(StageDecisionStates.Approved,
            "штабной артефакт рождается approved");

        var v2 = _tasks.RecordStaffPlan(epic.Id, "plan-1", 2,
            [new PlannedStep { StepRef = "S1", Title = "Шаг 1" }], sourceSessionId: "chat-staff")!;

        _tasks.GetById(v1.Id)!.StageDecision!.State.Should().Be(StageDecisionStates.Superseded,
            "карточка старой версии помечена superseded");
        _tasks.GetById(v2.Id)!.StageDecision!.State.Should().Be(StageDecisionStates.Approved,
            "новая версия рождается approved");
    }

    // === Решение переживает рестарт; при импорте не синтезируется ===
    [Fact]
    public void Restore_РешенияКакЕсть()
    {
        var epic = MkEpic(approval: true);
        var artifact = DoneArtifact(epic);
        _tasks.DecideStageResult(artifact.Id, 1, StageDecisionStates.Approved, null, Owner);

        // Новый экземпляр TaskManager читает тот же стор: принятое решение на месте.
        using var reopened = new TaskManager(BuildConfig());
        var loaded = reopened.GetById(artifact.Id)!;
        loaded.StageDecision!.State.Should().Be(StageDecisionStates.Approved,
            "решение переживает рестарт");
        loaded.StageDecision.Version.Should().Be(1);
        loaded.StageDecision.By.Should().Be(Owner);

        // Задача без решения (создана до фичи) — решение не синтезируется.
        var plain = reopened.Create(null, Owner, new CreateTaskRequest(
            Title: "Обычная задача", CreatedByHuman: false));
        reopened.GetById(plain.Id)!.StageDecision.Should().BeNull();
    }

    // === MCP/REST-запросы полей решения не несут ===
    [Fact]
    public void ЗапросыНеНесутПоляРешения()
    {
        // Единственный писатель решения — DecideStageResult. Внешние двери (MCP
        // tasks_create/tasks_update/tasks_complete, REST PUT/POST) несут CreateTaskRequest
        // и UpdateTaskRequest — в них поля решения нет, иначе агент обошёл бы инвариант.
        foreach (var type in new[] { typeof(CreateTaskRequest), typeof(UpdateTaskRequest) })
        {
            type.GetProperties(BindingFlags.Public | BindingFlags.Instance)
                .Select(p => p.Name)
                .Should().NotContain("StageDecision", $"{type.Name} не несёт решение");
            type.GetProperties(BindingFlags.Public | BindingFlags.Instance)
                .Select(p => p.Name)
                .Where(n => n.Contains("Decision", StringComparison.Ordinal))
                .Should().BeEmpty($"{type.Name} не несёт полей решения");
        }
    }
}