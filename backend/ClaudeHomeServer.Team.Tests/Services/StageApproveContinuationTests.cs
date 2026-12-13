using System.Security.Claims;
using System.Text.Json;
using ClaudeHomeServer.Controllers;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Protocol;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.Composition;
using ClaudeHomeServer.Services.Knowledge;
using ClaudeHomeServer.Services.Llm;
using ClaudeHomeServer.Services.Notes;
using ClaudeHomeServer.Services.Skills;
using ClaudeHomeServer.Services.Tasks;
using ClaudeHomeServer.Services.Team;
using ClaudeHomeServer.Tests.Helpers;
using FluentAssertions;
using Microsoft.AspNetCore.Mvc;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;
using Moq;

namespace ClaudeHomeServer.Tests.Services;

// SA1 (дефект Д1): «Согласовать» по plan-задаче (REST-дверь POST api/tasks/{id}/stage-decision)
// и «Запустить» на карточке (хаб RespondTeamPlan, Run) — одно решение человека по версии
// плана: продолжение выполняет ОДНА функция TeamDecisionService.ContinueAfterPlanApprovedAsync.
//
// Пути, которые тесты закрывают поимённо:
// - RestDoor_Approved_OdnaVolnaStarted: решение approved (Applied) на plan-задаче штаб-фичи
//   режима task зовёт WaveStarter ровно 1 раз, ответ — continuation=started;
// - Gonka_HabPervyj_RestVtoroj / Gonka_RestPervyj_HabVtoroj: управляемая гонка двух дверей
//   на одну версию (стаб WaveStarter на TaskCompletionSource, без Task.Delay) — счётчик
//   раздач 1, проигравшая дверь получает already (или тихий выход хаба — карточка погашена);
// - SboidRazdachi_PovtorDozhimaet: первый WaveStarter бросает → 200 (не 500)
//   continuation=refused/failed, решение сохранено; повтор (Unchanged) раздаёт волну;
// - Ostanovka/StarayaVersioni/NeVladelts: отказы — refused/stopped при 0 вызовов раздачи
//   и записанном решении; 409 stale_version; 403 без записи решения;
// - NePlanZadacha/BezShtaba: none/not_plan и none/no_staff;
// - LegasiBezSviazi_* (доработка 0662ef4e, ревью b6b43d8a): легаси-карточка без
//   SourceTaskId — хаб и REST работают только при ОДНОЗНАЧНОЙ связи: две plan-задачи
//   одной версии → отказ (решение и волна не трогаются), единственная задача → как прежде;
// - LegasiBezSviazi_ChuzhayaVersioniPlanZadachi_HabOtkazyvaetsya (доработка SA1,
//   ревью d30629ce): план-задача ДРУГОЙ версии (NotFound) — явный отказ хаба, общий
//   путь («первая pending plan-задача») больше не источник адресации.
//
// REST-дверь дёргается НАСТОЯЩИМ TasksController.DecideStage (ручная сборка — образец
// TasksControllerTests: ai/executor/bindings/spheres в этом пути не нужны, право
// FeatureOwnerGate закрывает OwnerId==actor при access=null). Подмена WaveStarter
// счётчиком — образец SessionManagerTeamLoopTests.
// Фикстура — на каждый тест (образец TeamPlanTaskModeTests): сторы изолированы.
public class StageApproveContinuationTests : IDisposable
{
    private readonly Fixture _fx;
    private readonly TaskManager _tasks;
    private readonly ProjectManager _projects;
    private readonly PersonaManager _personas;
    private readonly SessionManager _sessions;
    private readonly TestSessionBroadcaster _broadcaster;
    private int _waveCalls;
    private const string UserId = "user-1";
    private const string Username = "tester";

    public StageApproveContinuationTests()
    {
        _fx = new Fixture();
        _tasks = _fx.Tasks;
        _projects = _fx.Projects;
        _personas = _fx.Personas;
        _sessions = _fx.Sessions;
        _broadcaster = _fx.Broadcaster;
    }

    public void Dispose()
    {
        _fx.Dispose();
        GC.SuppressFinalize(this);
    }

    // Чат-штаб с фичей режима task (Executor=task у этапа plan, Approval=true) —
    // дословно arrange TeamPlanTaskModeTests.MakeTaskModeStabAsync.
    private async Task<(Session Session, TaskItem Epic, Persona Backend)>
        MakeTaskModeStabAsync(string name)
    {
        var dir = Path.Combine(_fx.Dir, name);
        Directory.CreateDirectory(dir);
        var project = _projects.Create(name, dir, UserId, Username);

        var coordinator = _personas.Create(UserId, "Алекс", "Тимлид",
            null, null, null, null, PersonaScope.Project, project.Id, null, null, memoryEnabled: false);
        var backend = _personas.Create(UserId, "Денис", "Backend-разработчик",
            null, null, null, null, PersonaScope.Project, project.Id, null, null,
            memoryEnabled: false, specialty: PersonaSpecialty.BackendExecutor);

        var session = await _sessions.CreateAsync(project.Id, ClaudeMode.Auto,
            personaId: coordinator.Id);
        await _sessions.SetTeamImplementAsync(session.Id, enabled: true,
            coordinatorPersonaId: coordinator.Id, userId: UserId);
        ((ITeamRunState)_sessions).WithTeamState(session.Id, t =>
        {
            t.Phase = TeamImplementPhase.None;
            t.ExecutorPersonaIds = [backend.Id];
            return true;
        });

        var epic = _tasks.Create(null, UserId, new CreateTaskRequest(
            Title: "Фича штаба " + name, Role: TaskRoles.Feature, SourceSessionId: session.Id,
            CreatedByHuman: false));
        _tasks.ConfirmWorkflow(epic.Id, new FeatureWorkflow
        {
            TemplateId = "test-stage-continuation",
            Scope = "global",
            Stages =
            [
                new RouteStage { Id = "plan", Role = TaskRoles.Plan, Title = "План",
                    Approval = true, Executor = WorkflowStageExecutors.Task },
                new RouteStage { Id = "step", Role = TaskRoles.Step, Title = "Шаги", After = ["plan"] },
                new RouteStage { Id = "final", Role = TaskRoles.Final, Title = "Финал", After = ["step"] },
            ],
            ConfirmedVersion = 1,
            ConfirmedAt = DateTime.UtcNow,
        }, onlyIfUnconfirmed: false, source: WorkflowConfirmationSources.Human);
        ((ITeamRunState)_sessions).WithTeamState(session.Id, t => { t.FeatureId = epic.Id; return true; });
        return (_sessions.GetById(session.Id)!, epic, backend);
    }

    private TaskItem MakePlanTask(Session session, TaskItem epic, params PlannedStep[] steps) =>
        _tasks.Create(session.ProjectId!, UserId, new CreateTaskRequest(
            Title: "План фичи", Role: TaskRoles.Plan, FeatureId: epic.Id,
            SourceSessionId: session.Id, CreatedByHuman: false,
            PlanSteps: [.. steps]))!;

    private static PlannedStep Step(string stepRef, string title, string? lane = null) =>
        new() { StepRef = stepRef, Title = title, Lane = lane };

    private List<T> Sent<T>() where T : ServerMessage =>
        _broadcaster.Session.Select(t => t.Message).OfType<T>().ToList();

    // Arrangement: штаб режима task → plan-задача → Done (pending-решение) → адаптер
    // опубликовал карточку v1. Возвращает версию решения (ResultVersion plan-задачи).
    private async Task<(Session Session, TaskItem Epic, TaskItem PlanTask, int Version, string CardId)>
        PublishedPlanAsync(string name, params PlannedStep[] steps)
    {
        var (session, epic, _) = await MakeTaskModeStabAsync(name);
        var planTask = MakePlanTask(session, epic,
            steps.Length > 0 ? steps : [Step("S1", "Шаг", "back")]);
        _tasks.Update(planTask.Id, new UpdateTaskRequest(Status: TaskItemStatus.Done));
        await _fx.Sut.OnTeamTaskDoneAsync(_tasks.GetById(planTask.Id)!);

        var card = Sent<TeamPlanMessage>().Last(m => !m.Resolved);
        var task = _tasks.GetById(planTask.Id)!;
        task.StageDecision!.State.Should().Be(StageDecisionStates.Pending, "arrange: ждёт решения");
        // В режиме task версия решения plan-задачи и версия карточки плана — одна величина
        // (обе идут от итерации): claim ключу «чат+версия» нужны сопоставимые ключи двух дверей.
        task.ResultVersion!.Value.Should().Be(card.Plan.Version,
            "arrange: ResultVersion plan-задачи == версия карточки");
        return (session, epic, task, task.ResultVersion.Value, card.PlanId);
    }

    // Легаси-карточка (доработка 0662ef4e): пересохранить опубликованную карточку БЕЗ
    // SourceTaskId — данные до ввода связи (адаптер пишет связь при публикации,
    // TeamWaveService.BuildPlanFromPlanTask). Тот же путь записи, что и гашения
    // (ApplyPlanDecisionAsync), — карточка остаётся живой и читаемой продолжением.
    private async Task MakeLegacyCardAsync(Session session, string cardId)
    {
        var plan = Sent<TeamPlanMessage>()
            .Last(m => m.PlanId == cardId && !m.Resolved).Plan;
        var legacy = new TeamImplementPlan
        {
            Id = plan.Id,
            // SourceTaskId намеренно не задан — легаси-карточка без связи.
            Request = plan.Request,
            Summary = plan.Summary,
            Subtasks = [.. plan.Subtasks],
            PlannerPersonaId = plan.PlannerPersonaId,
            Version = plan.Version,
            Assumptions = [.. plan.Assumptions],
            Changes = [.. plan.Changes],
            Intent = plan.Intent,
            PlanFilePath = plan.PlanFilePath,
            Approved = plan.Approved,
            CreatedAt = plan.CreatedAt,
        };
        (await _sessions.ApplyPlanDecisionAsync(session.Id, legacy.Id, legacy, resolved: false))
            .Should().BeTrue("arrange: карточка должна пересохраниться без связи");
    }

    // REST-дверь ручями (образец — TasksControllerTests.BuildController): DecideStage не
    // использует ai/executor/bindings/spheres; право закрывает FeatureOwnerGate
    // (OwnerId==actor при access=null). Актор — claim "sub" (JwtRegisteredClaimNames.Sub).
    private TasksController BuildController(string actorUserId)
    {
        var controller = new TasksController(
            tasks: _tasks, broadcaster: _broadcaster, ai: null!, projects: _projects,
            personas: _personas, executor: null!, bindings: null!, sessions: _sessions,
            spheres: null!);
        controller.ControllerContext = new ControllerContext
        {
            HttpContext = new Microsoft.AspNetCore.Http.DefaultHttpContext
            {
                User = new ClaimsPrincipal(new ClaimsIdentity(
                    [new Claim("sub", actorUserId)], "test")),
            },
        };
        return controller;
    }

    // Чтение полей решения из Ok-ответа двери (wire-контракт SA1: task/outcome прежние,
    // continuation/continuationReason новые).
    private static (string Outcome, string? Continuation, string? Reason) ReadDecision(IActionResult resp)
    {
        resp.Should().BeAssignableTo<OkObjectResult>();
        var json = JsonSerializer.Serialize(((OkObjectResult)resp).Value,
            new JsonSerializerOptions(JsonSerializerDefaults.Web));
        using var doc = JsonDocument.Parse(json);
        var root = doc.RootElement;
        return (root.GetProperty("outcome").GetString()!,
            root.GetProperty("continuation").GetString(),
            root.GetProperty("continuationReason").GetString());
    }

    // Подмена WaveStarter счётчиком (образец — SessionManagerTeamLoopTests:1605-1671).
    // R-SA1 M1: стаб возвращает ФАКТИЧЕСКИ созданные задачи волны — пустой список
    // означал бы «волна ничего не раздала», и продолжение отвечает не started.
    private static TaskItem StubWaveTask() => new() { Title = "Стаб-задача волны" };

    private static IReadOnlyList<TaskItem> StubWaveCreated() => [StubWaveTask()];

    private void InstallCountingWaveStarter() =>
        _sessions.TeamHandlers.WaveStarter = (_, _, _) =>
        {
            Interlocked.Increment(ref _waveCalls);
            return Task.FromResult(StubWaveCreated());
        };

    // === c1: REST-дверь approved (Applied) — одна раздача, continuation=started ===
    //
    // Мутация «убрать вызов функции продолжения из DecideStage» → continuation=none,
    // тест красный; откат → зелёный.
    [Fact]
    public async Task RestDoor_Approved_OdnaVolnaStarted()
    {
        var (session, _, planTask, version, cardId) = await PublishedPlanAsync("c1-started");
        InstallCountingWaveStarter();

        var resp = await BuildController(UserId).DecideStage(planTask.Id,
            new TasksController.StageDecisionRequest(version, "approved", null));

        var (outcome, continuation, reason) = ReadDecision(resp);
        outcome.Should().Be("applied");
        continuation.Should().Be("started",
            "REST-дверь зовёт ту же функцию продолжения, что и хаб «Запустить»");
        reason.Should().BeNull();
        _waveCalls.Should().Be(1, "волна версии N раздаётся ровно один раз");
        _tasks.GetById(planTask.Id)!.StageDecision!.State.Should().Be(StageDecisionStates.Approved);
        _tasks.GetById(planTask.Id)!.StageDecision!.By.Should().Be(UserId, "автор решения — человек");
        _sessions.GetById(session.Id)!.TeamImplement!.ApprovedPlanVersion.Should().Be(version,
            "волна стартует по подтверждённой версии");
        Sent<TeamPlanMessage>().Last(m => m.PlanId == cardId).Resolved.Should().BeTrue(
            "карточка погашена тем же ApplyPlanDecisionAsync, что и хабом");
    }

    // === I1: гонка хаб+REST на одну версию — раздача одна, проигравший получает already ===
    //
    // Управляемая гонка: стаб WaveStarter ПЕРВЫЙ вызов входит в него и ждёт
    // TaskCompletionSource (без Task.Delay; последующие — мгновенно, чтобы мутация
    // «снять claim» дала красный счётчик, а не висение второго вызова на неразблокированном
    // стабе). Хаб входит первым (держит claim); REST-дверь приходит второй → already,
    // WaveStarter повторно не зовётся.
    // Мутация «снять claim чата+версии» → счётчик 2 и continuation=started, тест красный.
    [Fact]
    public async Task Gonka_HabPervyj_RestVtoroj_OdnaVolna()
    {
        var (session, _, planTask, version, cardId) = await PublishedPlanAsync("race-hub-first");
        var entered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var release = new TaskCompletionSource<IReadOnlyList<TaskItem>>(
            TaskCreationOptions.RunContinuationsAsynchronously);
        _sessions.TeamHandlers.WaveStarter = (_, _, _) =>
        {
            var call = Interlocked.Increment(ref _waveCalls);
            if (call == 1)
            {
                entered.TrySetResult();
                return release.Task;
            }
            return Task.FromResult(StubWaveCreated());
        };

        var hub = _sessions.RespondTeamPlanAsync(session.Id, cardId,
            TeamPlanDecision.Run, userId: UserId);
        try
        {
            // Хаб держит claim внутри раздачи — ждём его входа (таймаут вместо вечного
            // висения: если хаб до стаба не дошёл, тест падает, а не висит).
            await entered.Task.WaitAsync(TimeSpan.FromSeconds(10));

            var resp = await BuildController(UserId).DecideStage(planTask.Id,
                new TasksController.StageDecisionRequest(version, "approved", null));
            var (_, continuation, _) = ReadDecision(resp);
            continuation.Should().Be("already",
                "раздача версии N уже начата хабом — claim чат+версия занят");
            _waveCalls.Should().Be(1, "проигравший гонку WaveStarter не зовёт");
        }
        finally
        {
            release.SetResult(StubWaveCreated());
        }
        await hub;
        _waveCalls.Should().Be(1, "волна версии N раздана не больше одного раза");
    }

    // === I1: обратный порядок — REST вошёл первым, хаб второй ===
    //
    // REST-дверь держит claim внутри раздачи; хаб приходит ко второй двери: карточку уже
    // погасил первый вызов — FindActivePlanAsync её не отдаёт, хаб тихо выходит (как
    // прежде), волну повторно не раздаёт. Счётчик — 1.
    [Fact]
    public async Task Gonka_RestPervyj_HabVtoroj_OdnaVolna()
    {
        var (session, _, planTask, version, cardId) = await PublishedPlanAsync("race-rest-first");
        var entered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var release = new TaskCompletionSource<IReadOnlyList<TaskItem>>(
            TaskCreationOptions.RunContinuationsAsynchronously);
        _sessions.TeamHandlers.WaveStarter = (_, _, _) =>
        {
            Interlocked.Increment(ref _waveCalls);
            entered.TrySetResult();
            return release.Task;
        };

        var rest = BuildController(UserId).DecideStage(planTask.Id,
            new TasksController.StageDecisionRequest(version, "approved", null));
        try
        {
            await entered.Task.WaitAsync(TimeSpan.FromSeconds(10));

            // Хаб второй: карточка погашена первым вызовом — хаб выходит тихо (прежнее
            // поведение повторного клика), повторной раздачи нет.
            var hubResult = await _sessions.RespondTeamPlanAsync(session.Id, cardId,
                TeamPlanDecision.Run, userId: UserId);
            hubResult.Should().BeNull("карточка уже погашена — повторный клик хаба тих");
            _waveCalls.Should().Be(1);
        }
        finally
        {
            release.SetResult(StubWaveCreated());
        }
        var (outcome, continuation, _) = ReadDecision(await rest);
        outcome.Should().Be("applied");
        continuation.Should().Be("started", "победитель гонку раздач доводит");
    }

    // === c3: сбой раздачи — решение сохранено, 200 refused/failed, повтор дожимает ===
    //
    // Первый WaveStarter бросает: ответ 200 (не 500), continuation=refused/failed,
    // решение approved сохранено (I2). Повторный клик (Unchanged) — claim снят в finally,
    // волна раздаётся; итоговый счётчик успешных раздач — 1.
    [Fact]
    public async Task SboidRazdachi_PovtorDozhimaetVolnu()
    {
        var (session, _, planTask, version, _) = await PublishedPlanAsync("c3-retry");
        var dispatched = 0;
        _sessions.TeamHandlers.WaveStarter = (_, _, _) =>
        {
            var call = Interlocked.Increment(ref _waveCalls);
            if (call == 1) throw new InvalidOperationException("сбой раздачи волны (модельный)");
            Interlocked.Increment(ref dispatched);
            return Task.FromResult(StubWaveCreated());
        };

        var resp = await BuildController(UserId).DecideStage(planTask.Id,
            new TasksController.StageDecisionRequest(version, "approved", null));
        var (outcome, continuation, reason) = ReadDecision(resp);
        resp.Should().BeAssignableTo<OkObjectResult>(
            "сбой раздачи не откатывает решение и не превращает ответ в 500 (I2)");
        outcome.Should().Be("applied");
        continuation.Should().Be("refused");
        reason.Should().Be("failed");
        _tasks.GetById(planTask.Id)!.StageDecision!.State.Should().Be(StageDecisionStates.Approved,
            "решение пишется ДО раздачи — сбой его не теряет");

        // Повтор того же решения (Unchanged): claim снят в finally — раздача дожимается.
        var resp2 = await BuildController(UserId).DecideStage(planTask.Id,
            new TasksController.StageDecisionRequest(version, "approved", null));
        var second = ReadDecision(resp2);
        second.Outcome.Should().Be("unchanged", "повтор того же решения той же версии");
        second.Continuation.Should().Be("started",
            "Unchanged зовёт ту же идемпотентную функцию — работа не теряется");
        dispatched.Should().Be(1, "итоговый счётчик успешных раздач — 1");
    }

    // === c4: пауза — решение записано, волна не раздана, refused/stopped ===
    [Fact]
    public async Task Ostanovka_ReshenieZapisано_VolnaNet()
    {
        var (session, _, planTask, version, _) = await PublishedPlanAsync("c4-stopped");
        InstallCountingWaveStarter();
        ((ITeamRunState)_sessions).WithTeamState(session.Id, t => { t.Stopped = true; return true; });

        var resp = await BuildController(UserId).DecideStage(planTask.Id,
            new TasksController.StageDecisionRequest(version, "approved", null));
        var (outcome, continuation, reason) = ReadDecision(resp);
        outcome.Should().Be("applied");
        continuation.Should().Be("refused");
        reason.Should().Be("stopped");
        _waveCalls.Should().Be(0, "при остановленной практике WaveStarter не вызывается вовсе");
        _tasks.GetById(planTask.Id)!.StageDecision!.State.Should().Be(StageDecisionStates.Approved,
            "решение записано и на паузе");
    }

    // === c4: согласование vN при существующей vN+1 — 409 stale_version, раздачи нет ===
    [Fact]
    public async Task SoglasovanieStarojVersioni_PendingNovoy_409()
    {
        var (session, _, planTask, version, _) = await PublishedPlanAsync("c4-stale");
        InstallCountingWaveStarter();
        // Доработка v1 → задача reopened → Done снова → pending-решение vN+1.
        _tasks.DecideStageResult(planTask.Id, version, StageDecisionStates.Returned, "переделать", UserId);
        _tasks.Update(planTask.Id, new UpdateTaskRequest(Status: TaskItemStatus.Done));
        var after = _tasks.GetById(planTask.Id)!;
        after.ResultVersion.Should().Be(version + 1, "arrange: новая версия результата");
        after.StageDecision!.State.Should().Be(StageDecisionStates.Pending);

        var resp = await BuildController(UserId).DecideStage(planTask.Id,
            new TasksController.StageDecisionRequest(version, "approved", null));
        resp.Should().BeAssignableTo<ConflictObjectResult>();
        var json = JsonSerializer.Serialize(((ConflictObjectResult)resp).Value,
            new JsonSerializerOptions(JsonSerializerDefaults.Web));
        using var doc = JsonDocument.Parse(json);
        doc.RootElement.GetProperty("code").GetString().Should().Be("stale_version");
        _waveCalls.Should().Be(0, "продолжения при Stale нет");
    }

    // === c4: не-владелец — 403 до записи, решение не записано ===
    [Fact]
    public async Task NeVladelzec_403_ReshenieNeZapisano()
    {
        var (session, _, planTask, version, _) = await PublishedPlanAsync("c4-owner");
        InstallCountingWaveStarter();

        var resp = await BuildController("user-2").DecideStage(planTask.Id,
            new TasksController.StageDecisionRequest(version, "approved", null));
        resp.Should().BeAssignableTo<ObjectResult>();
        ((ObjectResult)resp).StatusCode.Should().Be(403);
        _tasks.GetById(planTask.Id)!.StageDecision!.State.Should().Be(StageDecisionStates.Pending,
            "решение чужого актора не записано");
        _waveCalls.Should().Be(0);
    }

    // === none: задача не plan-артефакт штаб-фичи ===
    [Fact]
    public async Task NePlanZadacha_ContinuationNoneNotPlan()
    {
        var (session, epic, _, _, _) = await PublishedPlanAsync("none-not-plan");
        InstallCountingWaveStarter();
        var stepTask = _tasks.Create(session.ProjectId!, UserId, new CreateTaskRequest(
            Title: "Шаг", Role: TaskRoles.Step, FeatureId: epic.Id,
            SourceSessionId: session.Id, CreatedByHuman: false));

        var cont = await _sessions.ContinueAfterPlanApprovedAsync(
            session.Id, stepTask.Id, 1, UserId);
        cont.Outcome.Should().Be("none");
        cont.Reason.Should().Be("not_plan", "обычная step-задача — не plan-артефакт штаб-фичи");
        _waveCalls.Should().Be(0);
    }

    // === none: у фичи нет штаба (один ход в ключевой чат делает SA2) ===
    [Fact]
    public async Task BezShtaba_ContinuationNoneNoStaff()
    {
        var (session, _, _) = await MakeTaskModeStabAsync("none-no-staff");
        InstallCountingWaveStarter();
        // Чат БЕЗ режима штаба: продолжение звать некуда — none/no_staff (функция
        // проверяет штаб ПЕРЕД plan-артефактом, поэтому задача может быть обычной).
        var plain = await _sessions.CreateAsync(session.ProjectId!, ClaudeMode.Auto);
        var orphan = _tasks.Create(session.ProjectId!, UserId, new CreateTaskRequest(
            Title: "Задача вне фичи", CreatedByHuman: false));

        var cont = await _sessions.ContinueAfterPlanApprovedAsync(
            plain.Id, orphan.Id, 1, UserId);
        cont.Outcome.Should().Be("none");
        cont.Reason.Should().Be("no_staff");
        _waveCalls.Should().Be(0);
    }

    // === R-SA1 B1/c1: два РАЗНЫХ плана v1 подряд в одном штабе — каждый раздаётся ===
    //
    // Итерация 1: план-задача A → карточка v1 → согласование → раздача (claim держится
    // после успеха). Новая вводная (M6-сброс) → план-задача B → карточка v1 (НОВЫЙ plan.Id).
    // Ключ claim'а — карточка+версия (R-SA1 B1): план v1 второй итерации получает started,
    // а не вечный already. Повтор той же версии той же карточки (Unchanged) — уже already,
    // раздача не дублируется. Мутация «ключ снова чат+версия» → красный: вторая итерация
    //упирается в резерв первой (already, счётчик раздач 1).
    [Fact]
    public async Task DvaRaznyhPlanaOdnoyVersioni_KazhdyyRozdanyaOdinRaz()
    {
        var (session, epic, planTaskA, versionA, cardA) = await PublishedPlanAsync("b1-two-plans");
        InstallCountingWaveStarter();

        var resp1 = await BuildController(UserId).DecideStage(planTaskA.Id,
            new TasksController.StageDecisionRequest(versionA, "approved", null));
        ReadDecision(resp1).Continuation.Should().Be("started", "arrange: итерация 1 раздана");
        _waveCalls.Should().Be(1);

        // Новая вводная в тот же чат (M6): состояние плана итерации обнуляется —
        // адаптер публикует карточку v1 НОВОЙ план-задачи.
        ((ITeamRunState)_sessions).WithTeamState(session.Id, t =>
        {
            t.PlanVersion = 0;
            t.ApprovedPlanVersion = 0;
            return true;
        });
        var planTaskB = MakePlanTask(session, epic, Step("S1", "Шаг итерации 2", "back"));
        _tasks.Update(planTaskB.Id, new UpdateTaskRequest(Status: TaskItemStatus.Done));
        await _fx.Sut.OnTeamTaskDoneAsync(_tasks.GetById(planTaskB.Id)!);
        var cardB = Sent<TeamPlanMessage>().Last(m => !m.Resolved);
        cardB.PlanId.Should().NotBe(cardA, "arrange: новая итерация — новая карточка (новый plan.Id)");
        var taskB = _tasks.GetById(planTaskB.Id)!;
        taskB.ResultVersion!.Value.Should().Be(cardB.Plan.Version,
            "arrange: версия решения plan-задачи == версия карточки");

        var resp2 = await BuildController(UserId).DecideStage(planTaskB.Id,
            new TasksController.StageDecisionRequest(taskB.ResultVersion.Value, "approved", null));
        var second = ReadDecision(resp2);
        second.Outcome.Should().Be("applied");
        second.Continuation.Should().Be("started",
            "план v1 НОВОЙ карточки не конфликтует с резервом прежней (ключ — карточка+версия)");
        _waveCalls.Should().Be(2, "каждый план раздаётся ровно один раз");

        // Повтор той же версии той же карточки (Unchanged) — уже занят: claim держится.
        var resp3 = await BuildController(UserId).DecideStage(planTaskB.Id,
            new TasksController.StageDecisionRequest(taskB.ResultVersion.Value, "approved", null));
        var third = ReadDecision(resp3);
        third.Outcome.Should().Be("unchanged");
        third.Continuation.Should().Be("already", "повтор той же версии той же карточки");
        _waveCalls.Should().Be(2, "повтор вторую волну не поднимает");
    }

    // === R-SA1 M1/c2: пустая волна — НЕ started ===
    //
    // Волна вернула пустой список (нечего раздавать / гард придержал) — continuation не
    // «started»; claim снят, повтор дожимает (снова пустая раздача, не дубль).
    [Fact]
    public async Task PustayaVolna_NeStarted()
    {
        var (session, _, planTask, version, _) = await PublishedPlanAsync("m1-empty");
        _sessions.TeamHandlers.WaveStarter = (_, _, _) =>
        {
            Interlocked.Increment(ref _waveCalls);
            return Task.FromResult<IReadOnlyList<TaskItem>>([]);
        };

        var resp = await BuildController(UserId).DecideStage(planTask.Id,
            new TasksController.StageDecisionRequest(version, "approved", null));
        var (outcome, continuation, _) = ReadDecision(resp);
        outcome.Should().Be("applied");
        continuation.Should().NotBe("started", "волна ничего не создала — started недопустим");
        continuation.Should().Be("refused");
        _waveCalls.Should().Be(1);

        // Повтор (Unchanged): claim снят в finally — раздача зовётся снова (пустая).
        var resp2 = await BuildController(UserId).DecideStage(planTask.Id,
            new TasksController.StageDecisionRequest(version, "approved", null));
        ReadDecision(resp2).Continuation.Should().NotBe("started");
        _waveCalls.Should().Be(2, "claim снят — повтор разрешён");
    }

    // === R-SA1 M1/c2: повтор уже разданной версии после пересоздания рантайма ===
    //
    // Сценарий ревью: рестарт процесса — claim (рантайм-метка) lost, повторный Unchanged
    // по уже разданной vN зовёт волну; все под-задачи имеют TaskId — волна не создаёт
    // ничего. НАСТОЯЩАЯ раздача (без стаба): started только когда задачи фактические.
    [Fact]
    public async Task PovtorRazdannoyPosleRestarta_NeStarted()
    {
        var (session, epic, planTask, version, cardId) = await PublishedPlanAsync("m1-restart");
        // Настоящая раздача: WaveStarter повешен конструктором TeamWaveService (фикстура).

        var resp = await BuildController(UserId).DecideStage(planTask.Id,
            new TasksController.StageDecisionRequest(version, "approved", null));
        ReadDecision(resp).Continuation.Should().Be("started", "arrange: реальная раздача");
        var stepTasks = () => _tasks.GetBySourceSession(session.Id)
            .Where(t => t.Role == TaskRoles.Step && t.FeatureId == epic.Id).ToList();
        stepTasks().Should().NotBeEmpty("arrange: волна создала step-задачу");
        var afterFirst = stepTasks().Count;

        // «Рестарт»: метка claim жила в памяти процесса — пересоздание рантайма её теряет.
        // Снимаем через тот же шов, что и finally.
        ((ITeamRunState)_sessions).RollbackTeamWaveClaim(session.Id, cardId, version);

        var resp2 = await BuildController(UserId).DecideStage(planTask.Id,
            new TasksController.StageDecisionRequest(version, "approved", null));
        var second = ReadDecision(resp2);
        second.Outcome.Should().Be("unchanged");
        second.Continuation.Should().NotBe("started",
            "версия уже роздана: волна вернула пусто — started недопустим");
        stepTasks().Should().HaveCount(afterFirst, "повтор не плодит step-задачи");
    }

    // === R-SA1 M2/c3: обрыв между созданием задачи и сохранением карточки ===
    //
    // Детерминированный обрыв внутри цикла раздачи (рассылка второго step-задач
    // бросает): задачи S1/S2 в сторе, карточка НЕ сохранена (ссылки — только память).
    // Повтор (Unchanged) дедуплицирует по идентичности «план+шаг» (FeatureId, StepRef):
    // S1/S2 склеиваются, S3 создаётся — ровно по одному экземпляру каждого шага.
    // Мутация «дедуп убран» → красный: повтор создаёт 5 задач (две — дубли).
    [Fact]
    public async Task ChastichnyyObriv_PovtorBezDubley()
    {
        var (session, epic, planTask, version, _) = await PublishedPlanAsync("m2-partial",
            Step("S1", "Шаг 1", "back"), Step("S2", "Шаг 2", "back"), Step("S3", "Шаг 3", "back"));
        var breaking = new BreakingBroadcastBroadcaster(_fx.Broadcaster);
        // Обрыв ставим на первую доставку S2. Счётчик шагает на КАЖДУЮ доставку:
        // ToTaskBoard шлёт вдвойне — группе проекта И владельцу (ISessionBroadcaster.cs:151,154),
        // поэтому одна рассылка «created» — два счёта. Порядок доставок: 1-2 — артефакт
        // плана (проект+владелец), 3-4 — step-задача S1, 5 — S2 (здесь обрыв).
        // В сторе на обрыв: S1+S2, карточка не сохранена (ссылки — только память).
        breaking.ThrowOnCreatedNumber = 5;
        var sut2 = new ClaudeHomeServer.Services.Team.TeamWaveService(_sessions, _tasks, _projects,
            breaking, NullLogger<ClaudeHomeServer.Services.Team.TeamWaveService>.Instance, _personas);

        var resp = await BuildController(UserId).DecideStage(planTask.Id,
            new TasksController.StageDecisionRequest(version, "approved", null));
        var (_, continuation, _) = ReadDecision(resp);
        continuation.Should().Be("refused", "обрыв раздачи — отказ, не 500");
        var stepTasks = () => _tasks.GetBySourceSession(session.Id)
            .Where(t => t.Role == TaskRoles.Step && t.FeatureId == epic.Id).ToList();
        stepTasks().Should().HaveCount(2, "обрыв на доставке S2: две задачи созданы, карточка не сохранена");

        // Повтор (Unchanged): дедуп склеивает S1/S2 и создаёт S3.
        var resp2 = await BuildController(UserId).DecideStage(planTask.Id,
            new TasksController.StageDecisionRequest(version, "approved", null));
        var second = ReadDecision(resp2);
        second.Outcome.Should().Be("unchanged");
        second.Continuation.Should().Be("started", "повтор дожимает раздачу");
        var after = stepTasks();
        after.Should().HaveCount(3, "повтор не дублирует step-задачи: S1/S2 склеены, S3 создан");
        after.Select(t => t.StepRef).Should().BeEquivalentTo(["S1", "S2", "S3"],
            "по одному экземпляру каждого шага плана");
    }

    // === R-SA1 M3/c4: хаб адресует plan-задачу НАЖАТОЙ карточки ===
    //
    // В фиче осталась approved plan-задача прошлой итерации (не снята) и текущая pending.
    // Хаб «Запустить» по карточке второй итерации пишет решение ТЕКУЩЕЙ plan-задаче
    // (связь plan.SourceTaskId), а не первой plan-задаче фичи.
    [Fact]
    public async Task StarayaPlanZadacha_HabPishetReshenieTeuscheyKarte()
    {
        var (session, epic, planTaskA, versionA, cardA) = await PublishedPlanAsync("m3-old-task");
        InstallCountingWaveStarter();

        // Итерация 1: «Запустить» по карточке A — решение уходит plan-задаче A.
        await _sessions.RespondTeamPlanAsync(session.Id, cardA,
            TeamPlanDecision.Run, userId: UserId);
        _tasks.GetById(planTaskA.Id)!.StageDecision!.State.Should().Be(StageDecisionStates.Approved,
            "arrange: итерация 1 решена по plan-задаче A");
        var aDecisionVersion = _tasks.GetById(planTaskA.Id)!.StageDecision!.Version;

        // Итерация 2: сброс состояния (M6) → plan-задача B → карточка v1 (новый plan.Id).
        // Plan-задача A НЕ снята — именно сценарий ревью.
        ((ITeamRunState)_sessions).WithTeamState(session.Id, t =>
        {
            t.PlanVersion = 0;
            t.ApprovedPlanVersion = 0;
            return true;
        });
        var planTaskB = MakePlanTask(session, epic, Step("S1", "Шаг итерации 2", "back"));
        _tasks.Update(planTaskB.Id, new UpdateTaskRequest(Status: TaskItemStatus.Done));
        await _fx.Sut.OnTeamTaskDoneAsync(_tasks.GetById(planTaskB.Id)!);
        var cardB = Sent<TeamPlanMessage>().Last(m => !m.Resolved);

        await _sessions.RespondTeamPlanAsync(session.Id, cardB.PlanId,
            TeamPlanDecision.Run, userId: UserId);

        var taskB = _tasks.GetById(planTaskB.Id)!;
        taskB.StageDecision!.State.Should().Be(StageDecisionStates.Approved,
            "решение текущей карточки записано ЕЁ plan-задаче (связь SourceTaskId)");
        var taskA = _tasks.GetById(planTaskA.Id)!;
        taskA.StageDecision!.State.Should().Be(StageDecisionStates.Approved);
        taskA.StageDecision!.Version.Should().Be(aDecisionVersion,
            "решение plan-задачи прошлой итерации не перезаписано");
        _waveCalls.Should().Be(2, "волна второй итерации роздана");
    }

    // === R-SA1 M3/c4: несовпавшая версия — ни решения, ни бюджета, ни раздачи ===
    [Fact]
    public async Task NesovpavshayaVersiya_NichegoNeMenyaet()
    {
        var (session, _, planTask, version, _) = await PublishedPlanAsync("m3-version");
        InstallCountingWaveStarter();
        var team = _sessions.GetById(session.Id)!.TeamImplement!;
        var budgetBefore = (team.Budget.MaxTasks, team.Budget.MaxWaves, team.Budget.MaxRuns,
            team.ApprovedPlanVersion);

        var cont = await _sessions.ContinueAfterPlanApprovedAsync(
            session.Id, planTask.Id, version + 1, UserId);
        cont.Outcome.Should().Be("refused");
        cont.Reason.Should().Be("failed", "версия вызова не равна версии карточки");
        _tasks.GetById(planTask.Id)!.StageDecision!.State.Should().Be(StageDecisionStates.Pending,
            "решение не записано");
        var teamAfter = _sessions.GetById(session.Id)!.TeamImplement!;
        (teamAfter.Budget.MaxTasks, teamAfter.Budget.MaxWaves, teamAfter.Budget.MaxRuns,
            teamAfter.ApprovedPlanVersion).Should().Be(budgetBefore,
            "бюджет и подтверждение не тронуты");
        _waveCalls.Should().Be(0);
    }

    // === R-SA1 M3/c4: plan-задача ЧУЖОЙ карточки — none/not_plan ===
    //
    // Карточка связана со своей plan-задачей (SourceTaskId); вызов продолжения по
    // ДРУГОЙ plan-задаче фичи (с маркером адаптера, но чужой карточке) отклоняется
    // без раздачи и без записи решения.
    [Fact]
    public async Task ChuzhayaPlanZadacha_ContinuationNoneNotPlan()
    {
        var (session, epic, planTask, version, _) = await PublishedPlanAsync("m3-owner-card");
        InstallCountingWaveStarter();
        var other = MakePlanTask(session, epic, Step("S9", "План другой карточки", "back"));
        _tasks.Update(other.Id, new UpdateTaskRequest(Description:
            "вводная\n\n" + TaskManager.PlanTaskMarker(other.Id)));

        var cont = await _sessions.ContinueAfterPlanApprovedAsync(
            session.Id, other.Id, 1, UserId);
        cont.Outcome.Should().Be("none");
        cont.Reason.Should().Be("not_plan", "задача не привязана к нажатой карточке");
        _waveCalls.Should().Be(0);
        _tasks.GetById(other.Id)!.StageDecision.Should().BeNull("решение чужой задачи не записано");
    }

    // Итерация 2 (M6-сброс состояния): plan-задача B → карточка B v1 (НОВЫЙ plan.Id) —
    // та же версия, что у plan-задачи A. Возвращает задачу B и её карточку.
    // Шаг итерации 2 — ДРУГОЙ StepRef («S9», а не «S1»): создание plan-задачи снимает
    // замещающую прежнюю plan-задачу (TaskManager.InsertWithPlanReplacement — пересечение
    // ключей шагов), а сценарию нужны ДВЕ ЖИВЫЕ задачи одной версии.
    private async Task<(TaskItem TaskB, TeamPlanMessage CardB)> PublishSecondPlanTaskAsync(
        Session session, TaskItem epic)
    {
        ((ITeamRunState)_sessions).WithTeamState(session.Id, t =>
        {
            t.PlanVersion = 0;
            t.ApprovedPlanVersion = 0;
            return true;
        });
        var planTaskB = MakePlanTask(session, epic, Step("S9", "Шаг итерации 2", "back"));
        _tasks.Update(planTaskB.Id, new UpdateTaskRequest(Status: TaskItemStatus.Done));
        await _fx.Sut.OnTeamTaskDoneAsync(_tasks.GetById(planTaskB.Id)!);
        var cardB = Sent<TeamPlanMessage>().Last(m => !m.Resolved);
        return (_tasks.GetById(planTaskB.Id)!, cardB);
    }

    // === доработка 0662ef4e/c1: легаси-карточка без SourceTaskId, ДВЕ plan-задачи
    // одной версии — хаб отказывает ===
    //
    // Ревью b6b43d8a: прежний fallback (FindTaskModePlanAny) брал ПЕРВУЮ plan-задачу
    // фичи без сверки версии с карточкой — хаб мог записать решение чужой задаче.
    // При неоднозначном сопоставлении карточка, решение на ЛЮБОЙ из двух задач и волна
    // не трогаются: связь карточки с задачей не подтверждена.
    [Fact]
    public async Task LegasiBezSviazi_DvePlanZadachiOdnoyVersioni_HabOtkazyvaetsya()
    {
        var (session, epic, planTaskA, _, cardA) = await PublishedPlanAsync("legacy-hub-ambig");
        InstallCountingWaveStarter();
        var (planTaskB, cardB) = await PublishSecondPlanTaskAsync(session, epic);
        cardB.PlanId.Should().NotBe(cardA, "arrange: итерация 2 — новая карточка");
        planTaskB.ResultVersion!.Value.Should().Be(planTaskA.ResultVersion!.Value,
            "arrange: обе задачи одной версии — сопоставление по версии неоднозначно");
        await MakeLegacyCardAsync(session, cardB.PlanId);
        _tasks.GetById(planTaskA.Id)!.Verification.Should().BeNull(
            "arrange: обе задачи живы — иначе сценарий неоднозначности не воспроизводится");

        await _sessions.RespondTeamPlanAsync(session.Id, cardB.PlanId,
            TeamPlanDecision.Run, userId: UserId);

        _waveCalls.Should().Be(0, "связь неоднозначна — волна не раздаётся");
        _tasks.GetById(planTaskA.Id)!.StageDecision!.State.Should().Be(StageDecisionStates.Pending,
            "решение чужой задачи не записано");
        _tasks.GetById(planTaskB.Id)!.StageDecision!.State.Should().Be(StageDecisionStates.Pending,
            "решение и на второй задачи не записано: связь не подтверждена");
        Sent<TeamPlanMessage>().Last(m => m.PlanId == cardB.PlanId).Resolved.Should().BeFalse(
            "карточка не погашена: запуск отклонён");
        _sessions.GetById(session.Id)!.TeamImplement!.ApprovedPlanVersion.Should().Be(0,
            "версия не подтверждена");
    }

    // === доработка 0662ef4e/c1: легаси-карточка без SourceTaskId, ДВЕ plan-задачи
    // одной версии — REST не продолжает ===
    //
    // Ревью b6b43d8a: прежний гард проверял связь карточки с задачей только при
    // непустом SourceTaskId; REST-вызов с ID старой задачи проходил сверку версии и
    // продолжал ТЕКУЩУЮ карточку. Теперь: однозначного кандидата нет — none/not_plan,
    // волны нет, вторая задача не тронута. Решение самой двери по СВОЕЙ задаче (applied)
    // — отдельный факт, остаётся.
    [Fact]
    public async Task LegasiBezSviazi_DvePlanZadachiOdnoyVersioni_RestNeProdolzhaet()
    {
        var (session, epic, planTaskA, versionA, _) = await PublishedPlanAsync("legacy-rest-ambig");
        InstallCountingWaveStarter();
        var (planTaskB, cardB) = await PublishSecondPlanTaskAsync(session, epic);
        await MakeLegacyCardAsync(session, cardB.PlanId);

        var resp = await BuildController(UserId).DecideStage(planTaskA.Id,
            new TasksController.StageDecisionRequest(versionA, "approved", null));
        var (outcome, continuation, reason) = ReadDecision(resp);
        outcome.Should().Be("applied", "решение двери по своей задаче пишется раньше и остаётся");
        continuation.Should().Be("none");
        reason.Should().Be("not_plan", "сопоставление неоднозначно — продолжение отклонено");
        _waveCalls.Should().Be(0, "чужая (неоднозначная) задача не раздаёт волну текущей карточки");
        _tasks.GetById(planTaskB.Id)!.StageDecision!.State.Should().Be(StageDecisionStates.Pending,
            "вторая задача не тронута");
        Sent<TeamPlanMessage>().Last(m => m.PlanId == cardB.PlanId).Resolved.Should().BeFalse(
            "текущая карточка не погашена");
    }

    // === доработка 0662ef4e/c1: легаси-карточка, ЕДИНСТВЕННАЯ plan-задача — работает ===
    //
    // Однозначное сопоставление по версии: хаб «Запустить» пишет решение этой задаче и
    // раздаёт волну, карточку гасит. Легаси-путь не отказывает единственному кандидату.
    [Fact]
    public async Task LegasiBezSviazi_odinnazadacha_RabotaetKakPrezhde()
    {
        var (session, _, planTask, version, cardId) = await PublishedPlanAsync("legacy-single");
        InstallCountingWaveStarter();
        await MakeLegacyCardAsync(session, cardId);

        await _sessions.RespondTeamPlanAsync(session.Id, cardId,
            TeamPlanDecision.Run, userId: UserId);

        _waveCalls.Should().Be(1, "единственный кандидат — волна раздаётся");
        _tasks.GetById(planTask.Id)!.StageDecision!.State.Should().Be(StageDecisionStates.Approved,
            "решение записано однозначно сопоставленной задаче");
        Sent<TeamPlanMessage>().Last(m => m.PlanId == cardId).Resolved.Should().BeTrue(
            "карточка погашена");
        _sessions.GetById(session.Id)!.TeamImplement!.ApprovedPlanVersion.Should().Be(version,
            "версия подтверждена");
    }

    // === доработка SA1/c1: легаси-карточка без SourceTaskId, у фичи plan-задача
    // ДРУГОЙ версии — хаб отказывает явно, общий путь не источник адресации ===
    //
    // Ревью d30629ce: до доработки NotFound (задач версии карточки нет) падал общим
    // путём: карточка гасла, волна раздавалась, а решение адресовалось ПЕРВОЙ pending
    // plan-задаче (FindTaskModePlan — без сверки версии) — чужой задаче другой
    // итерации. В режиме «план ведёт задача» отсутствие связи — явный отказ, как
    // у Ambiguous: карточка, решение и волна не трогаются.
    [Fact]
    public async Task LegasiBezSviazi_ChuzhayaVersioniPlanZadachi_HabOtkazyvaetsya()
    {
        var (session, epic, planTaskA, _, cardIdA) = await PublishedPlanAsync("legacy-mismatch-version");
        InstallCountingWaveStarter();

        // Итерация 2 (перепланирование): plan-задача B с ТЕМ ЖЕ StepRef снимает A
        // (InsertWithPlanReplacement); новая карточка — версия 2 (перепланирование:
        // PlanVersion+1), а у свежей задачи B ResultVersion 1 — версия ДРУГАЯ,
        // чем у карточки. Живых кандидатов по версии карточки нет.
        ((ITeamRunState)_sessions).WithTeamState(session.Id, t => { t.Replanning = true; return true; });
        var planTaskB = MakePlanTask(session, epic, Step("S1", "Шаг итерации 2", "back"));
        _tasks.Update(planTaskB.Id, new UpdateTaskRequest(Status: TaskItemStatus.Done));
        await _fx.Sut.OnTeamTaskDoneAsync(_tasks.GetById(planTaskB.Id)!);
        var cardB = Sent<TeamPlanMessage>().Last(m => !m.Resolved);
        var planTaskBItem = _tasks.GetById(planTaskB.Id)!;
        cardB.PlanId.Should().NotBe(cardIdA, "arrange: итерация 2 — новая карточка");
        cardB.Plan.Version.Should().Be(2, "arrange: перепланирование — версия 2");
        planTaskBItem.ResultVersion!.Value.Should().Be(1, "arrange: у свежей задачи версия 1");
        _tasks.GetById(planTaskA.Id)!.Verification?.Verdict.Should().Be(TaskVerdicts.Withdrawn,
            "arrange: A снята заменой B (тот же StepRef)");
        await MakeLegacyCardAsync(session, cardB.PlanId);

        await _sessions.RespondTeamPlanAsync(session.Id, cardB.PlanId,
            TeamPlanDecision.Run, userId: UserId);

        _waveCalls.Should().Be(0, "plan-задачи версии карточки нет — волна не раздаётся");
        planTaskBItem.StageDecision!.State.Should().Be(StageDecisionStates.Pending,
            "решение plan-задачи другой версии не записано");
        Sent<TeamPlanMessage>().Last(m => m.PlanId == cardB.PlanId).Resolved.Should().BeFalse(
            "карточка не погашена: запуск отклонён");
        _sessions.GetById(session.Id)!.TeamImplement!.ApprovedPlanVersion.Should().Be(0,
            "версия не подтверждена");
    }

    // === c5: wire-контракт продолжения не содержит route_gate ===
    //
    // Решение постановщика по R-SA1: не обещаем причину, которую ответ согласования
    // не наблюдает. Штатный отказ на карточке step-задачи (гейт ЗАПУСКА маршрута)
    // остаётся: FeatureRouteLaunchRefusal в TaskManager на месте.
    [Fact]
    public void KontraktProdolgeniya_BezRouteGate()
    {
        var reasons = typeof(PlanContinuationReasons)
            .GetFields(System.Reflection.BindingFlags.Public | System.Reflection.BindingFlags.Static)
            .Select(f => f.GetRawConstantValue() as string)
            .ToList();
        reasons.Should().NotContain("route_gate",
            "причина отказа маршрута не наблюдается ответом согласования (R-SA1)");
        typeof(TaskManager).GetMethod("FeatureRouteLaunchRefusal").Should().NotBeNull(
            "штатный отказ на карточке step-задачи сохраняется");
    }

    // Вещатель, бросвающий на N-ной рассылке TaskChangedMessage("created") —
    // детерминированный обрыв внутри цикла раздачи волны (R-SA1 M2). Обрыв ОДИНРАЗОВЫЙ:
    // после броска флаг disarm'нут, повтор проходит. Остальные рассылки — делегат
    // настоящему тестовому вещателю фикстуры (Sent<T>() работает как прежде).
    private sealed class BreakingBroadcastBroadcaster : ISessionBroadcaster
    {
        private readonly TestSessionBroadcaster _inner;

        public BreakingBroadcastBroadcaster(TestSessionBroadcaster inner) => _inner = inner;

        // Бросать на этой по счёту ДОСТАВКЕ «created» (1 — первая; ToTaskBoard шлёт
        // вдвойне: группе проекта и владельцу — см. комментарий в тесте). 0 — не бросать.
        public int ThrowOnCreatedNumber { get; set; }

        private int _delivered;

        private void ThrowIfBreak(ServerMessage message)
        {
            if (ThrowOnCreatedNumber > 0
                && message is TaskChangedMessage { Action: "created" }
                && ++_delivered >= ThrowOnCreatedNumber)
            {
                ThrowOnCreatedNumber = 0; // обрыв одноразовый
                throw new InvalidOperationException("обрыв рассылки раздачи волны (модельный)");
            }
        }

        public Task ToSession(string sessionId, ServerMessage message)
        { ThrowIfBreak(message); return _inner.ToSession(sessionId, message); }
        public Task ToSessionExcept(string sessionId, string exceptConnectionId, ServerMessage message)
        { ThrowIfBreak(message); return _inner.ToSessionExcept(sessionId, exceptConnectionId, message); }
        public Task ToOwner(string ownerId, ServerMessage message)
        { ThrowIfBreak(message); return _inner.ToOwner(ownerId, message); }
        public Task ToProject(string projectId, ServerMessage message)
        { ThrowIfBreak(message); return _inner.ToProject(projectId, message); }
        public Task ToPreviewLog(string projectId, string serviceId, ServerMessage message)
        { ThrowIfBreak(message); return _inner.ToPreviewLog(projectId, serviceId, message); }
    }

    // Фикстура — копия образцового фикстура TeamPlanTaskModeTests (настоящий SessionManager
    // со всеми швами, TeamWaveService собран вручную: подписка TaskCompleted + TeamHandlers).
    public sealed class Fixture : IDisposable
    {
        public readonly string Dir;
        public readonly TaskManager Tasks;
        public readonly ProjectManager Projects;
        public readonly PersonaManager Personas;
        public readonly SessionManager Sessions;
        public readonly ClaudeHomeServer.Services.Team.TeamWaveService Sut;
        public readonly TestSessionBroadcaster Broadcaster = new();

        public Fixture()
        {
            Dir = Path.Combine(Path.GetTempPath(),
                "stage_approve_continuation_" + Guid.NewGuid().ToString("N"));
            Directory.CreateDirectory(Dir);
            var config = new ConfigurationBuilder()
                .AddInMemoryCollection(new Dictionary<string, string?>
                {
                    ["DataPath"] = Path.Combine(Dir, "projects.json"),
                })
                .Build();

            var userStore = new UserStore(config, new Helpers.FakeHostEnvironment(),
                NullLogger<UserStore>.Instance);
            var appSettings = new AppSettingsService(config);
            Projects = new ProjectManager(config, userStore, appSettings);
            Personas = new PersonaManager(config);
            Tasks = new TaskManager(config, personas: Personas);

            var planning = new TeamPlanningService(Personas, new CountingPlanner());
            Sessions = CreateSessionManager(config, userStore, appSettings, planning);
            Sessions.SetTaskLookupForTests(new TaskLookupAdapter(Tasks));
            Sut = new ClaudeHomeServer.Services.Team.TeamWaveService(Sessions, Tasks, Projects,
                Broadcaster, NullLogger<ClaudeHomeServer.Services.Team.TeamWaveService>.Instance,
                Personas);
        }

        private SessionManager CreateSessionManager(IConfiguration config, UserStore userStore,
            AppSettingsService appSettings, TeamPlanningService planning)
        {
            var llmProviders = new LlmProviderRegistry(config);
            var subPool = new ClaudeSubscriptionPool(config);
            var adapters = new LlmSessionAdapterFactory(
                config, new AgentPromptSourceAdapter(new SkillsService()),
                new WorkspaceDatasetLookup(new WorkspaceKnowledgeStore(config)), llmProviders, subPool);
            var falCost = new FalCostService(new Mock<IHttpClientFactory>().Object, config);
            var usage = new UsageService(config);
            var jwt = new JwtService(config, userStore, NullLogger<JwtService>.Instance);
            var server = new Mock<Microsoft.AspNetCore.Hosting.Server.IServer>();
            server.Setup(s => s.Features).Returns(new Microsoft.AspNetCore.Http.Features.FeatureCollection());
            var flags = new FeatureFlagService(userStore);
            var wkStore = new WorkspaceKnowledgeStore(config);
            var knowledge = new KnowledgeService(new Mock<IHttpClientFactory>().Object,
                Microsoft.Extensions.Options.Options.Create(new DifyOptions()), wkStore);
            var notesSvc = new NotesService(Projects, config, NullLogger<NotesService>.Instance);
            var notesKb = new NotesKnowledgeService(knowledge, notesSvc, userStore, config,
                NullLogger<NotesKnowledgeService>.Instance);
            var bindings = new PersonaBindingsService(Personas, Projects, wkStore,
                knowledge, new SkillsService(),
                userStore, config, NullLogger<PersonaBindingsService>.Instance,
                notes: notesSvc, notesKb: notesKb);
            var sandbox = new ClaudeHomeServer.Services.Execution.SandboxManager(config,
                NullLogger<ClaudeHomeServer.Services.Execution.SandboxManager>.Instance);
            var history = new ChatHistoryService(config);
            return SessionCoreTestHost.Build(Dir, s =>
            {
                s.AddSingleton<global::ClaudeHomeServer.Services.ProjectManager>(Projects);
                s.AddSingleton(Tasks);
                s.AddSingleton<global::ClaudeHomeServer.Services.ChatHistoryService>(history);
                s.AddSingleton<global::Microsoft.Extensions.Configuration.IConfiguration>(config);
                s.AddSingleton<global::ClaudeHomeServer.Services.Llm.ILlmSessionAdapterFactory>(adapters);
                s.AddSingleton<global::ClaudeHomeServer.Services.FalCostService>(falCost);
                s.AddSingleton<global::ClaudeHomeServer.Services.Llm.UsageService>(usage);
                s.AddSingleton<global::ClaudeHomeServer.Services.AppSettingsService>(appSettings);
                s.AddSingleton<global::ClaudeHomeServer.Services.UserStore>(userStore);
                s.AddSingleton<global::ClaudeHomeServer.Services.JwtService>(jwt);
                s.AddSingleton<global::Microsoft.AspNetCore.Hosting.Server.IServer>(server.Object);
                s.AddSingleton<global::ClaudeHomeServer.Services.Llm.LlmProviderRegistry>(llmProviders);
                s.AddSingleton<global::ClaudeHomeServer.Services.FeatureFlagService>(flags);
                s.AddSingleton<global::ClaudeHomeServer.Services.PersonaManager>(Personas);
                s.AddSingleton<global::ClaudeHomeServer.Services.PersonaBindingsService>(bindings);
                s.AddSingleton<global::ClaudeHomeServer.Services.Llm.ClaudeSubscriptionPool>(subPool);
                s.AddSingleton<global::ClaudeHomeServer.Services.Execution.ILauncherFactory>(TestLauncherFactory.Instance);
                s.AddSingleton<global::ClaudeHomeServer.Services.Execution.SandboxManager>(sandbox);
                s.AddSingleton<global::ClaudeHomeServer.Services.Team.TeamPlanningService>(planning);
                s.AddSingleton<global::ClaudeHomeServer.Services.Composition.ISessionBroadcaster>(Broadcaster);
            }).Manager;
        }

        public void Dispose()
        {
            Sessions.KillAllProcesses();
            Helpers.TestFs.DeleteDirectoryResilient(Dir);
        }
    }

    // Планировщик-заглушка (в этих тестах не зовётся: карточку публикует адаптер).
    private sealed class CountingPlanner : ICheapTextRunner
    {
        public bool UsesLocal(string actionKey) => false;
        public bool HasFreeRoute(string actionKey) => false;
        public bool HasRoute(string actionKey) => true;
        public string DescribeRoute(string actionKey, string? fallbackModel) => "claude";

        public Task<string> RunAsync(string actionKey, string prompt, string? fallbackModel = null,
            string? ownerId = null, object? jsonFormat = null, CancellationToken ct = default) =>
            throw new NotSupportedException();

        public Task<string?> RunLocalOrChosenAsync(string actionKey, string prompt, string? ownerId = null,
            object? jsonFormat = null, CancellationToken ct = default) =>
            throw new NotSupportedException();

        public Task<OneShotResult> RunDetailedAsync(string actionKey, string prompt,
            string? fallbackModel = null, string? ownerId = null, TimeSpan? timeout = null,
            int? maxTokens = null, object? jsonFormat = null, CancellationToken ct = default) =>
            throw new NotSupportedException();
    }
}