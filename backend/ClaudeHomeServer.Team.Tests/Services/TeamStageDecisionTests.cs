using Microsoft.Extensions.DependencyInjection;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Protocol;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.Composition;
using ClaudeHomeServer.Services.Notes;
using ClaudeHomeServer.Services.Skills;
using ClaudeHomeServer.Services.Tasks;
using ClaudeHomeServer.Services.Knowledge;
using ClaudeHomeServer.Services.Llm;
using ClaudeHomeServer.Services.Team;
using ClaudeHomeServer.Tests.Helpers;
using FluentAssertions;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;
using Moq;

namespace ClaudeHomeServer.Tests.Services;

// S-AP (пункты 5-6): «Запустить»/«Изменить план» карточки плана штаба пишут решение
// через DecideStageResult; добавочный план при AutoWaves авто-утверждается только на
// СТАРОМ маршруте (поле Approval отсутствует), новый маршрут с ЯВНЫМ Approval ждёт.
//
// Пути, которые тесты закрывают поимённо:
// - PlanRun_ПишетApproved: «Запустить» согласовывает plan-артефакт (approved);
// - PlanEdit_ПишетReturned: «Изменить план» возвращает артефакт на доработку (returned,
//   задача в работе) и перепланирует версией vN+1;
// - AddWaves_СтарыйМаршрут_Авто: старый маршрут (поля нет) — добавочный план
//   авто-утверждён (прежнее поведение);
// - AddWaves_НовыйМаршрут_Ждёт: новый маршрут (явный Approval=true) — добавочный план
//   ждёт явного решения (Phase=Confirming, карточка не разрешена). Мутация «читать
//   резолвер вместо сырого поля» красит этот тест и СтарыйМаршрут_Авто (дефолт
//   резолвера staff+plan=true запер бы добавочные планы старого маршрута);
// - СтарыйМаршрут_ПоведениеИWireПрежние: старый маршрут — wire-снимок карточки
//   (Resolved/Approved) прежний, поведение прежнее.
//
// Фикстура — образцовая (TeamPlanOnceTests): настоящий SessionManager со всеми швами,
// планировщик — CountingPlanner. TeamWaveService в тест-хосте не регистрируется →
// WaveStarter не привязан: волна не стартует, plan-артефакт создаётся тестом напрямую
// (RecordStaffPlan), а решение по нему ставит RespondTeamPlanAsync.
public class TeamStageDecisionTests : IDisposable
{
    private readonly string _dir;
    private readonly TaskManager _tasks;
    private readonly ProjectManager _projects;
    private readonly PersonaManager _personas;
    private readonly SessionManager _sessions;
    private readonly CountingPlanner _planner;
    private readonly TestSessionBroadcaster _broadcaster = new();

    private const string UserId = "user-1";
    private const string Username = "tester";

    private const string PlanAnswer = """
        {"summary":"Тестовый план","subtasks":[
          {"title":"Шаг","goal":"Цель шага","doneCriteria":"тесты зелёные"}]}
        """;

    public TeamStageDecisionTests()
    {
        _dir = Path.Combine(Path.GetTempPath(), "team_stage_decision_" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(_dir);
        var config = new ConfigurationBuilder()
            .AddInMemoryCollection(new Dictionary<string, string?>
            {
                ["DataPath"] = Path.Combine(_dir, "projects.json"),
            })
            .Build();

        var userStore = new UserStore(config, new Helpers.FakeHostEnvironment(), NullLogger<UserStore>.Instance);
        var appSettings = new AppSettingsService(config);
        _projects = new ProjectManager(config, userStore, appSettings);
        _personas = new PersonaManager(config);
        _tasks = new TaskManager(config, personas: _personas);
        _planner = new CountingPlanner();
        _sessions = CreateSessionManager(config, userStore, appSettings);
    }

    public void Dispose()
    {
        _sessions.KillAllProcesses();
        Helpers.TestFs.DeleteDirectoryResilient(_dir);
        GC.SuppressFinalize(this);
    }

    private SessionManager CreateSessionManager(IConfiguration config, UserStore userStore,
        AppSettingsService appSettings)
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
        var notesSvc = new NotesService(_projects, config, NullLogger<NotesService>.Instance);
        var notesKb = new NotesKnowledgeService(knowledge, notesSvc, userStore, config,
            NullLogger<NotesKnowledgeService>.Instance);
        var bindings = new PersonaBindingsService(_personas, _projects, wkStore,
            knowledge, new SkillsService(),
            userStore, config, NullLogger<PersonaBindingsService>.Instance,
            notes: notesSvc, notesKb: notesKb);
        var sandbox = new ClaudeHomeServer.Services.Execution.SandboxManager(config,
            NullLogger<ClaudeHomeServer.Services.Execution.SandboxManager>.Instance);
        var history = new ChatHistoryService(config);
        var planning = new TeamPlanningService(_personas, _planner);
        return SessionCoreTestHost.Build(_dir, s =>
        {
            s.AddSingleton<global::ClaudeHomeServer.Services.ProjectManager>(_projects);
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
            s.AddSingleton<global::ClaudeHomeServer.Services.PersonaManager>(_personas);
            s.AddSingleton<global::ClaudeHomeServer.Services.PersonaBindingsService>(bindings);
            s.AddSingleton<global::ClaudeHomeServer.Services.Llm.ClaudeSubscriptionPool>(subPool);
            s.AddSingleton<global::Microsoft.Extensions.Logging.ILogger<ClaudeHomeServer.Services.SessionManager>>(NullLogger<SessionManager>.Instance);
            s.AddSingleton<global::ClaudeHomeServer.Services.Execution.ILauncherFactory>(TestLauncherFactory.Instance);
            s.AddSingleton<global::ClaudeHomeServer.Services.Execution.SandboxManager>(sandbox);
            s.AddSingleton<global::ClaudeHomeServer.Services.Team.TeamPlanningService>(planning);
            s.AddSingleton<global::ClaudeHomeServer.Services.Tasks.TaskManager>(_tasks);
            s.AddSingleton<global::ClaudeHomeServer.Services.Composition.ISessionBroadcaster>(_broadcaster);
        }).Manager;
    }

    // Чат-штаб с включённым режимом, фичей и подтверждённым маршрутом. approval — явное
    // значение Approval этапа plan (true — новый маршрут с согласованием; null — старый
    // маршрут без поля). autoWaves — авто-волны режима (по умолчанию включены).
    private async Task<(Session Session, TaskItem Epic)> MakeStabAsync(string name,
        bool? approval, bool autoWaves = true)
    {
        var dir = Path.Combine(_dir, name);
        Directory.CreateDirectory(dir);
        var project = _projects.Create(name, dir, UserId, Username);

        var coordinator = _personas.Create(UserId, "Алекс", "Тимлид",
            null, null, null, null, PersonaScope.Project, project.Id, null, null, memoryEnabled: false);
        _personas.Create(UserId, "Денис", "Backend-разработчик",
            null, null, null, null, PersonaScope.Project, project.Id, null, null, memoryEnabled: false);

        var session = await _sessions.CreateAsync(project.Id, ClaudeMode.Auto,
            personaId: coordinator.Id);
        await _sessions.SetTeamImplementAsync(session.Id, enabled: true, autoWaves: autoWaves,
            coordinatorPersonaId: coordinator.Id, userId: UserId);
        ((ITeamRunState)_sessions).WithTeamState(session.Id, t =>
        {
            t.Phase = TeamImplementPhase.None;
            return true;
        });

        var epic = _tasks.Create(null, UserId, new CreateTaskRequest(
            Title: "Фича штаба " + name, Role: TaskRoles.Feature, SourceSessionId: session.Id,
            CreatedByHuman: false));
        _tasks.ConfirmWorkflow(epic.Id, new FeatureWorkflow
        {
            TemplateId = "test-stage-decision",
            Scope = "global",
            Stages =
            [
                new RouteStage { Id = "plan", Role = TaskRoles.Plan, Title = "План", Approval = approval },
                new RouteStage { Id = "step", Role = TaskRoles.Step, Title = "Шаги", After = ["plan"] },
            ],
            ConfirmedVersion = 1,
            ConfirmedAt = DateTime.UtcNow,
        }, onlyIfUnconfirmed: false, source: WorkflowConfirmationSources.Human);
        ((ITeamRunState)_sessions).WithTeamState(session.Id, t => { t.FeatureId = epic.Id; return true; });
        return (_sessions.GetById(session.Id)!, epic);
    }

    private SessionTeamImplement Team(string sessionId) =>
        _sessions.GetById(sessionId)!.TeamImplement!;

    private List<T> Sent<T>() where T : ServerMessage =>
        _broadcaster.Session.Select(t => t.Message).OfType<T>().ToList();

    // plan-артефакт версии плана (как его пишет волна — RecordStaffPlan). Штабной артефакт
    // рождается УЖЕ approved (уточнение по блокеру 10.12): «Запустить» на карточке — решение
    // человека по версии, волна зовётся после клика. approvedBy — автор решения.
    private TaskItem PlanArtifact(TaskItem epic, TeamImplementPlan plan, string approvedBy = "auto") =>
        _tasks.RecordStaffPlan(epic.Id, plan.Id, plan.Version,
            [new PlannedStep { StepRef = "S1", Title = "Шаг 1" }],
            sourceSessionId: epic.SourceSessionId, approvedBy: approvedBy)!;

    // === PlanRun: «Запустить» согласовывает plan-артефакт ===
    // Механизм: RecordStaffPlan с автором-человеком рождает approved. Полный путь
    // «Запустить» → волна → RecordStaffPlan(approved) покрыт в TeamWaveServiceTests
    // (ШтабнойПлан_АртефактApproved_ШагиСозданы): в этом тест-хосте TeamWaveService не
    // регистрируется → WaveStarter не привязан → волна не стартует, поэтому артефакт
    // создаётся напрямую так, как это делает волна после клика «Запустить».
    [Fact]
    public async Task PlanRun_ПишетApproved()
    {
        var (session, epic) = await MakeStabAsync("run-approved", approval: true);
        _planner.Answer = PlanAnswer;
        var (plan, reason) = await _sessions.CreateTeamPlanAsync(session.Id, "Экспорт", UserId);
        reason.Should().BeNull();
        plan!.Version.Should().Be(1);

        // «Запустить» — решение человека по версии: волна пишет артефакт уже approved,
        // автор — человек (актор клика).
        var artifact = PlanArtifact(epic, plan, approvedBy: UserId);

        artifact.StageDecision!.State.Should().Be(StageDecisionStates.Approved,
            "«Запустить» = plan-артефакт согласован при рождении");
        artifact.StageDecision.Version.Should().Be(1);
        artifact.StageDecision.By.Should().Be(UserId, "автор решения — человек");
        artifact.AwaitingHumanSince.Should().BeNull("у штабного артефакта ожидания нет");

        // Повторный «Запустить» по той же версии не ломает запуск (карточка уже разрешена,
        // DecideStageResult по approved-артефакту не вызывается — решение рождается вместе
        // с артефактом). Проверяем, что RespondTeamPlanAsync(Run) идемпотентен и не роняет.
        await _sessions.RespondTeamPlanAsync(session.Id, plan!.Id,
            TeamPlanDecision.Run, userId: UserId);
        _tasks.GetById(artifact.Id)!.StageDecision!.State.Should().Be(StageDecisionStates.Approved);
    }

    // === PlanEdit: «Изменить план» возвращает артефакт на доработку ===
    // Edit-ветка ищет штабной артефакт по маркеру версии (FindStaffPlanArtifact) и возвращает
    // его на доработку, если он pending. Штабной артефакт (RecordStaffPlan) рождается
    // approved, поэтому pending здесь — искусственное состояние для проверки механизма
    // возврата (сам механизм DecideStageResult(returned) подробно покрыт в Tasks.Tests A7).
    [Fact]
    public async Task PlanEdit_ПишетReturned()
    {
        var (session, epic) = await MakeStabAsync("edit-returned", approval: true);
        _planner.Answer = PlanAnswer;
        var (plan, reason) = await _sessions.CreateTeamPlanAsync(session.Id, "Экспорт", UserId);
        reason.Should().BeNull();

        // arrange: штабной артефакт версии плана (с маркером — его находит FindStaffPlanArtifact),
        // переведён в pending — состояние «артефакт завершён до решения, ждёт согласования».
        var artifact = PlanArtifact(epic, plan!);
        artifact.StageDecision = new StageDecision
        {
            Version = 1,
            State = StageDecisionStates.Pending,
            At = DateTime.UtcNow,
        };
        artifact.StageDecision.State.Should().Be(StageDecisionStates.Pending);

        await _sessions.RespondTeamPlanAsync(session.Id, plan!.Id,
            TeamPlanDecision.Edit, feedback: "убери ревью", userId: UserId);

        var after = _tasks.GetById(artifact.Id)!;
        after.StageDecision!.State.Should().Be(StageDecisionStates.Returned,
            "«Изменить план» = возврат на доработку");
        after.StageDecision.Comment.Should().Be("убери ревью");
        after.Status.Should().Be(TaskItemStatus.InProgress, "возврат открывает задачу");
        // Перепланирование: новая версия карточки v2 (Replanning снят публикацией).
        Team(session.Id).PlanVersion.Should().Be(2);
    }

    // === AddWaves: старый маршрут — добавочный план авто-утверждён ===
    [Fact]
    public async Task AddWaves_СтарыйМаршрут_Авто()
    {
        var (session, _) = await MakeStabAsync("addwaves-old", approval: null);
        _planner.Answer = PlanAnswer;
        // Первый план — не добавочный (PlanCardId ещё не было): ждёт подтверждения.
        var (first, _) = await _sessions.CreateTeamPlanAsync(session.Id, "Экспорт", UserId);
        first!.Approved.Should().NotBeTrue("первый план ждёт «Запустить»");
        Team(session.Id).Phase.Should().Be(TeamImplementPhase.Confirming);

        // Второй план при AutoWaves — добавочный. Старый маршрут (поля Approval нет):
        // авто-утверждение прежнее поведение.
        var (second, _) = await _sessions.CreateTeamPlanAsync(session.Id, "добавка", UserId);
        second!.Approved.Should().BeTrue("старый маршрут: добавочный план авто-утверждён");
        Team(session.Id).Phase.Should().NotBe(TeamImplementPhase.Confirming,
            "авто-утверждение не оставляет карточку на подтверждении");
        Team(session.Id).ApprovedPlanVersion.Should().Be(second!.Version);
    }

    // === AddWaves: новый маршрут с явным Approval — добавочный план ждёт ===
    [Fact]
    public async Task AddWaves_НовыйМаршрут_Ждёт()
    {
        var (session, _) = await MakeStabAsync("addwaves-new", approval: true);
        _planner.Answer = PlanAnswer;
        var (first, _) = await _sessions.CreateTeamPlanAsync(session.Id, "Экспорт", UserId);
        first!.Approved.Should().NotBeTrue();

        // Второй план при AutoWaves — добавочный. Новый маршрут (явный Approval=true):
        // НЕ авто-утверждается, ждёт явного решения. Мутация «читать резолвер вместо
        // сырого поля» красит тест: дефолт резолвера staff+plan=true совпал бы с явным,
        // но на СТАРОМ маршруте (approval: null) запер бы авто-утверждение — там тест
        // AddWaves_СтарыйМаршрут_Авто покраснел бы.
        var (second, _) = await _sessions.CreateTeamPlanAsync(session.Id, "добавка", UserId);
        second!.Approved.Should().NotBeTrue("новый маршрут: добавочный план ждёт явного решения");
        Team(session.Id).Phase.Should().Be(TeamImplementPhase.Confirming,
            "карточка добавочного плана ждёт «Запустить»/«Изменить план»");
    }

    // === A10: старый маршрут — поведение и wire-снимок прежние ===
    [Fact]
    public async Task СтарыйМаршрут_ПоведениеИWireПрежние()
    {
        var (session, _) = await MakeStabAsync("old-route-wire", approval: null);
        _planner.Answer = PlanAnswer;
        await _sessions.CreateTeamPlanAsync(session.Id, "Экспорт", UserId);
        var (second, _) = await _sessions.CreateTeamPlanAsync(session.Id, "добавка", UserId);

        // Wire-снимок карточки добавочного плана при авто-утверждении — прежний формат:
        // Resolved=true, Approved=true (поле SupersededBy не появляется).
        var card = Sent<TeamPlanMessage>().Last(m => m.PlanId == second!.Id);
        card.Resolved.Should().BeTrue("авто-утверждение закрывает карточку");
        card.Approved.Should().BeTrue("wire: Approved=true при авто-утверждении");
        card.SupersededBy.Should().BeNull("wire: SupersededBy не появляется у авто-утверждения");
        // Поведение прежнее: работа пошла (фаза не Confirming, версия подтверждена).
        Team(session.Id).ApprovedPlanVersion.Should().Be(second!.Version);
    }

    // Планировщик с счётчиком вызовов (образец — TeamPlanOnceTests.CountingPlanner).
    private sealed class CountingPlanner : ICheapTextRunner
    {
        private int _calls;
        public int Calls => Volatile.Read(ref _calls);
        public string Answer = "{}";

        public bool UsesLocal(string actionKey) => false;
        public bool HasFreeRoute(string actionKey) => false;
        public bool HasRoute(string actionKey) => true;
        public string DescribeRoute(string actionKey, string? fallbackModel) => "claude";

        public Task<string> RunAsync(string actionKey, string prompt, string? fallbackModel = null,
            string? ownerId = null, object? jsonFormat = null, CancellationToken ct = default)
        {
            Interlocked.Increment(ref _calls);
            return Task.FromResult(Answer);
        }

        public Task<string?> RunLocalOrChosenAsync(string actionKey, string prompt, string? ownerId = null,
            object? jsonFormat = null, CancellationToken ct = default) => Task.FromResult<string?>(Answer);

        public Task<OneShotResult> RunDetailedAsync(string actionKey, string prompt,
            string? fallbackModel = null, string? ownerId = null, TimeSpan? timeout = null,
            int? maxTokens = null, object? jsonFormat = null, CancellationToken ct = default) =>
            throw new NotSupportedException();
    }
}