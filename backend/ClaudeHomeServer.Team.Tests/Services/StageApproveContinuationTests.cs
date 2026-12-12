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
// - NePlanZadacha/BezShtaba: none/not_plan и none/no_staff.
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
        PublishedPlanAsync(string name)
    {
        var (session, epic, _) = await MakeTaskModeStabAsync(name);
        var planTask = MakePlanTask(session, epic, Step("S1", "Шаг", "back"));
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
    private void InstallCountingWaveStarter() =>
        _sessions.TeamHandlers.WaveStarter = (_, _, _) =>
        {
            Interlocked.Increment(ref _waveCalls);
            return Task.CompletedTask;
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
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        _sessions.TeamHandlers.WaveStarter = (_, _, _) =>
        {
            var call = Interlocked.Increment(ref _waveCalls);
            if (call == 1)
            {
                entered.TrySetResult();
                return release.Task;
            }
            return Task.CompletedTask;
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
            release.SetResult();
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
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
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
            release.SetResult();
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
            return Task.CompletedTask;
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