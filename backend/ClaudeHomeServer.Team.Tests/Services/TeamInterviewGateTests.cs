using Microsoft.Extensions.DependencyInjection;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Protocol;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.Access;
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
using System.Threading;

namespace ClaudeHomeServer.Tests.Services;

// P2-2 (разрез d605d245 §1.1): гард интервью в штабе и включение режима.
//
// I1 — Presence=on: маркер <team:work> до единого раунда отклоняется (планировщик не
// зовётся, бриф не пишется), после раунда — бриф записан (held) и этап Done. Мутация
// «разрешить маркер без раунда» красит первый ассерт.
// I2 (штабный уровень) — маркер пропуска <team:interview-skip>: optional — бриф skipped
// с причиной; on — пропуск отклоняется (карточка цела).
// I3 — Presence=off: фаза None при включении, интервью-задачи нет, первая вводная
// сразу в планирование (гард молчит).
// ВключениеШтаба — маршрут подтверждается штатным путём (onlyIfUnconfirmed, source
// "default"): маршрут, подтверждённый человеком, не затирается; два параллельных
// включения — один эпик и один маршрут (замок старта по чату + замок interview-задачи).
//
// Фикстура — образцовая (TeamPlanOnceTests): настоящий SessionManager со всеми швами,
// планировщик — CountingPlanner (счётчик вызовов). FeatureStartService зарегистрирован:
// включение режима стартует фичу в текущем чате штатным путём (B1, ADR-043 §3).
public class TeamInterviewGateTests : IDisposable
{
    private readonly string _dir;
    private readonly TaskManager _tasks;
    private readonly ProjectManager _projects;
    private readonly PersonaManager _personas;
    private readonly SessionManager _sessions;
    private readonly CountingPlanner _planner;

    private const string UserId = "user-1";
    private const string Username = "tester";

    // Валидный ответ планировщика (образец — TeamPlanOnceTests).
    private const string PlanAnswer = """
        {"summary":"Тестовый план","subtasks":[
          {"title":"Шаг","goal":"Цель шага","doneCriteria":"тесты зелёные"}]}
        """;

    public TeamInterviewGateTests()
    {
        _dir = Path.Combine(Path.GetTempPath(), "team_interview_" + Guid.NewGuid().ToString("N"));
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
            // P2-2: старт фичи при включении режима — FeatureStartService с тестовым стором.
            // IProjectAccess в тестовом контейнере нет (его регистрирует AddCore, не
            // AddSessionCore): старт в текущем чате его не читает (проверка владения —
            // по проекту), поэтому шов — заглушка «доступа нет» (fail-closed).
            s.AddSingleton(sp => new FeatureStartStore(Path.Combine(_dir, "feature-starts.json")));
            s.AddSingleton<FeatureStartService>(sp => new FeatureStartService(
                sp.GetRequiredService<FeatureStartStore>(),
                sp.GetRequiredService<global::ClaudeHomeServer.Services.ProjectManager>(),
                sp.GetRequiredService<global::ClaudeHomeServer.Services.PersonaManager>(),
                sp.GetRequiredService<SessionManager>(),
                sp.GetRequiredService<global::ClaudeHomeServer.Services.PersonaBindingsService>(),
                sp.GetRequiredService<global::ClaudeHomeServer.Services.UserStore>(),
                new NullProjectAccess(),
                sp.GetRequiredService<global::ClaudeHomeServer.Services.Composition.ISessionBroadcaster>(),
                sp.GetRequiredService<global::ClaudeHomeServer.Services.Tasks.TaskManager>()));
        }).Manager;
    }

    // Тестовый шаблон маршрута с interview-этапом заданного Presence (on/optional/off).
    // Resolve убирает off-этапы из маршрута — «этапа нет» и есть off (P2-2 пункт 5).
    private static WorkflowTemplate Tpl(string presence) => new()
    {
        Id = "test-" + presence,
        Name = "Тестовый маршрут",
        Version = 1,
        Stages =
        [
            new WorkflowStage { Id = "interview", Role = TaskRoles.Interview, Presence = presence },
            new WorkflowStage { Id = "plan", Role = TaskRoles.Plan },
            new WorkflowStage { Id = "step", Role = TaskRoles.Step },
        ],
    };

    // Чат-штаб с включённым режимом и фичей: включение штатно стартует эпик в текущем
    // чате (FeatureStartService), маршрут подтверждается переданным шаблоном, фаза и
    // interview-задача — по Presence этапа (P2-2 пункты 1 и 5).
    private async Task<(Session Session, TaskItem Epic)> MakeStabAsync(string name, string presence)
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
        await _sessions.SetTeamImplementAsync(session.Id, enabled: true,
            coordinatorPersonaId: coordinator.Id, userId: UserId, routeTemplate: Tpl(presence));

        var epic = _tasks.GetByProject(project.Id)
            .Single(t => t.Role == TaskRoles.Feature && t.SourceSessionId == session.Id);
        return (_sessions.GetById(session.Id)!, epic);
    }

    private TaskItem InterviewTask(string epicId) =>
        _tasks.GetAll().Single(t => t.Role == TaskRoles.Interview && t.FeatureId == epicId);

    // === I1: Presence=on — маркер до раунда отклоняется, после раунда бриф записан ===
    //
    // Мутация «разрешить маркер без раунда» (убрать проверку InterviewRounds == 0 в
    // гарде StartTeamWorkAsync) → красный: первый вызов доходит до планировщика.
    [Fact]
    public async Task PresenceOn_МаркерДоРаунда_Отказ_ПослеРаунда_БрифЗаписан()
    {
        var (session, epic) = await MakeStabAsync("i1-on", WorkflowStagePresence.On);
        session.TeamImplement!.Phase.Should().Be(TeamImplementPhase.Interview,
            "arrange: этап interview есть (on) — включение открывает фазу Interview");
        var interview = InterviewTask(epic.Id);
        interview.Status.Should().Be(TaskItemStatus.InProgress);
        _planner.Answer = PlanAnswer;

        // Маркер до раунда — отказ: планировщик не зовётся, бриф не пишется.
        await _sessions.StartTeamWorkAsync(session.Id, "вводная");
        _planner.Calls.Should().Be(0,
            "Presence=on: интервью обязательно, раундов ещё не было — маркер отклонён");
        _tasks.GetById(interview.Id)!.Status.Should().Be(TaskItemStatus.InProgress,
            "отказ не записывает бриф: этап не закрыт");

        // После раунда — бриф записан (held), планирование пошло.
        ((ITeamRunState)_sessions).WithTeamState(session.Id, t =>
        {
            t.InterviewRounds = 1;
            return true;
        });
        await _sessions.StartTeamWorkAsync(session.Id, "вводная с ответами");
        _planner.Calls.Should().Be(1, "после раунда маркер проходит: планирование запущено");
        var done = _tasks.GetById(interview.Id)!;
        done.Status.Should().Be(TaskItemStatus.Done, "бриф закрывает этап интервью");
        done.ResultMarkdown.Should().Be("вводная с ответами");
        done.ResultVersion.Should().Be(1);
    }

    // === I2 (штабный уровень): пропуск optional-интервью маркером ===

    [Fact]
    public async Task Optional_ПропускМаркером_БрифSkipped()
    {
        var (session, epic) = await MakeStabAsync("i2-skip", WorkflowStagePresence.Optional);
        var interview = InterviewTask(epic.Id);
        _planner.Answer = PlanAnswer;

        await _sessions.HandleTeamTurnEndAsync(session.Id,
            "<team:interview-skip>вопросов не было — постановка ясна</team>", failed: false);

        var done = _tasks.GetById(interview.Id)!;
        done.Status.Should().Be(TaskItemStatus.Done);
        done.ResultMarkdown.Should().Contain(FeatureInterviewBrief.SkippedMarker);
        done.ResultMarkdown.Should().Contain("Причина пропуска: вопросов не было — постановка ясна");
        _planner.Calls.Should().Be(0,
            "пропуск не запускает планирование: координатор продолжит маркером работы");
    }

    [Fact]
    public async Task On_ПропускМаркером_Отказан()
    {
        var (session, epic) = await MakeStabAsync("i2-on-skip", WorkflowStagePresence.On);
        var interview = InterviewTask(epic.Id);

        await _sessions.HandleTeamTurnEndAsync(session.Id, "<team:interview-skip>причина</team>",
            failed: false);

        _tasks.GetById(interview.Id)!.Status.Should().Be(TaskItemStatus.InProgress,
            "Presence=on: пропуск отклоняется — артефакт не записан, карточка цела");
    }

    // === I3: Presence=off — фаза None, первой вводной сразу в планирование ===

    [Fact]
    public async Task Off_ФазаNone_ПерваяВводнаяСразуВПлан()
    {
        var (session, epic) = await MakeStabAsync("i3-off", WorkflowStagePresence.Off);
        session.TeamImplement!.Phase.Should().Be(TeamImplementPhase.None,
            "off: interview-этапа в маршруте нет — первая вводная сразу в планирование");
        _tasks.GetAll().Any(t => t.Role == TaskRoles.Interview && t.FeatureId == epic.Id)
            .Should().BeFalse("off: этап не входит в работу — артефакт не создаётся");
        _planner.Answer = PlanAnswer;

        await _sessions.StartTeamWorkAsync(session.Id, "вводная");
        _planner.Calls.Should().Be(1, "off: гард молчит, вводная уходит в планирование");
    }

    // === Включение штаба: маршрут штатным путём, человек не затирается ===

    [Fact]
    public async Task ВключениеШтаба_МаршрутЧеловекаНеЗатирается()
    {
        var dir = Path.Combine(_dir, "human-route");
        Directory.CreateDirectory(dir);
        var project = _projects.Create("human-route", dir, UserId, Username);
        var coordinator = _personas.Create(UserId, "Алекс", "Тимлид",
            null, null, null, null, PersonaScope.Project, project.Id, null, null, memoryEnabled: false);
        _personas.Create(UserId, "Денис", "Backend-разработчик",
            null, null, null, null, PersonaScope.Project, project.Id, null, null, memoryEnabled: false);
        var session = await _sessions.CreateAsync(project.Id, ClaudeMode.Auto,
            personaId: coordinator.Id);

        // Эпик чата с маршрутом, подтверждённым ЧЕЛОВЕКОМ (до включения режима).
        var epic = _tasks.Create(project.Id, UserId, new CreateTaskRequest(
            Title: "Человеческая фича", Role: TaskRoles.Feature,
            SourceSessionId: session.Id, CreatedByHuman: false));
        _tasks.ConfirmWorkflow(epic.Id, new FeatureWorkflow
        {
            TemplateId = "human-route",
            Scope = "global",
            Stages = [new RouteStage { Id = "plan", Role = TaskRoles.Plan }],
            ConfirmedVersion = 1,
            ConfirmedAt = DateTime.UtcNow,
        }, onlyIfUnconfirmed: false, source: WorkflowConfirmationSources.Human);

        await _sessions.SetTeamImplementAsync(session.Id, enabled: true,
            coordinatorPersonaId: coordinator.Id, userId: UserId);

        var after = _tasks.GetById(epic.Id)!;
        after.Workflow!.TemplateId.Should().Be("human-route",
            "маршрут, подтверждённый человеком, не затирается включением режима (onlyIfUnconfirmed)");
        after.Workflow.ConfirmationSource.Should().Be(WorkflowConfirmationSources.Human);
    }

    [Fact]
    public async Task ВключениеШтаба_ДваПараллельных_ОдинЭпикОдинМаршрут()
    {
        var dir = Path.Combine(_dir, "parallel");
        Directory.CreateDirectory(dir);
        var project = _projects.Create("parallel", dir, UserId, Username);
        var coordinator = _personas.Create(UserId, "Алекс", "Тимлид",
            null, null, null, null, PersonaScope.Project, project.Id, null, null, memoryEnabled: false);
        _personas.Create(UserId, "Денис", "Backend-разработчик",
            null, null, null, null, PersonaScope.Project, project.Id, null, null, memoryEnabled: false);
        var session = await _sessions.CreateAsync(project.Id, ClaudeMode.Auto,
            personaId: coordinator.Id);

        // Два одновременных включения: замок старта по чату даёт один эпик,
        // onlyIfUnconfirmed — один маршрут, маркер+замок — одну interview-задачу.
        var first = _sessions.SetTeamImplementAsync(session.Id, enabled: true,
            coordinatorPersonaId: coordinator.Id, userId: UserId);
        var second = _sessions.SetTeamImplementAsync(session.Id, enabled: true,
            coordinatorPersonaId: coordinator.Id, userId: UserId);
        await Task.WhenAll(first, second);

        var epics = _tasks.GetByProject(project.Id)
            .Where(t => t.Role == TaskRoles.Feature && t.SourceSessionId == session.Id).ToList();
        epics.Should().HaveCount(1, "два параллельных включения — один эпик (замок старта по чату)");
        epics[0].Workflow.Should().NotBeNull("маршрут подтверждён ровно один раз (onlyIfUnconfirmed)");
        _tasks.GetAll().Count(t => t.Role == TaskRoles.Interview && t.FeatureId == epics[0].Id)
            .Should().Be(1, "interview-задача одна: ключ идемпотентности — маркер эпика+этапа");
    }

    // Заглушка шва доступа (AddCore в тестовом контейнере не регистрируется): старт
    // фичи в текущем чате его не читает — проверка владения идёт по проекту.
    private sealed class NullProjectAccess : IProjectAccess
    {
        public RequestScope? Resolve(string? callerUserId, string? projectId,
            ProjectRight right = ProjectRight.Read) => null;
        public RequestScope? ResolveSession(string? callerUserId, string? sessionId,
            ProjectRight right = ProjectRight.Read) => null;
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