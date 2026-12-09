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
using ClaudeHomeServer.Services.Sessions;
using ClaudeHomeServer.Tests.Helpers;
using FluentAssertions;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;
using Moq;
using ClaudeHomeServer.Services.Mcp.Http;
using System.Collections.Concurrent;

namespace ClaudeHomeServer.Tests.Services;

// В2-W2 (orchestrator-guard): эскалация сторожа фичи. Карточка FeatureStalled живёт в
// ключевом чате фичи, чат не штаб (TeamImplement не задан): координатора нет, состояние
// практики не трогается, ход-реакция EscalationResolvedTurn не публикуется — действие кнопки
// исполняет вертикаль Tasks через хук TeamCoordinator.FeatureStallHandler. CAS ядра
// (ResolveEscalationAsync) — защита от двойного нажатия: обработчик зовётся только после него.
public class TeamFeatureEscalationTests : IDisposable
{
    private readonly string _dir;
    private readonly TaskManager _tasks;
    private readonly ProjectManager _projects;
    private readonly PersonaManager _personas;
    private readonly SessionManager _sessions;
    private readonly TestSessionBroadcaster _broadcaster = new();

    private const string UserId = "user-1";
    private const string Username = "tester";

    public TeamFeatureEscalationTests()
    {
        _dir = Path.Combine(Path.GetTempPath(), "team_feature_escalation_" + Guid.NewGuid().ToString("N"));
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
        _sessions = CreateSessionManager(config, userStore, appSettings);
        _sessions.GetTaskTitle = id => _tasks.GetById(id)?.Title;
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
        var planning = new TeamPlanningService(_personas, new StubPlanner(() => "{}"));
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

    // Ключевой чат фичи: чат проекта БЕЗ TeamImplement (не штаб). Карточка публикуется
    // тем же путём, что в бою: ядро PublishTeamEscalationAsync (шов ITeamHistoryStore).
    private async Task<(Session Chat, TaskItem Epic)> MakeFeatureChatAsync(string name)
    {
        var dir = Path.Combine(_dir, name);
        Directory.CreateDirectory(dir);
        var project = _projects.Create(name, dir, UserId, Username);
        var epic = _tasks.Create(project.Id, UserId, new CreateTaskRequest(
            Title: "Фича", Description: "", Role: TaskRoles.Feature), null);
        _tasks.Update(epic.Id, new UpdateTaskRequest());
        var chat = await _sessions.CreateAsync(project.Id, ClaudeMode.Auto);
        return (_sessions.GetById(chat.Id)!, epic);
    }

    private async Task<TeamEscalation> PublishCardAsync(Session chat, TaskItem epic)
    {
        var card = new TeamEscalation
        {
            Kind = TeamEscalationKind.FeatureStalled,
            Title = "Фича «Фича» стоит",
            Details = "детали",
            TaskId = epic.Id,
            Actions = TeamEscalationActions.For(TeamEscalationKind.FeatureStalled),
        };
        var live = _sessions.GetById(chat.Id)!;
        await ((ITeamHistoryStore)_sessions).PublishTeamEscalationAsync(live.Id, card);
        return card;
    }

    // c5, контракт с фронтом (В2-W2F): токен на проводе и кнопки — ровно три, в порядке контракта.
    [Fact]
    public void Контракт_ТокенИКнопки()
    {
        TeamEscalationKind.FeatureStalled.ToWireToken().Should().Be("feature_stalled");
        TeamEscalationActions.For(TeamEscalationKind.FeatureStalled)
            .Select(a => a.Id).Should().Equal("continue", "pause", "take_manual");
    }

    // Ответ на карточку FeatureStalled в чате без TeamImplement: CAS ядра выигран один раз
    // (двойное нажатие — второй вызов получает null от ResolveEscalationAsync и в ветку не
    // дойдёт), действие исполняет обработчик Tasks ровно один раз.
    [Fact]
    public async Task FeatureStalled_ОтветОбработчикуПослеCAS_ДвойноеНажатиеОдноДействие()
    {
        var (chat, epic) = await MakeFeatureChatAsync("feature-stalled-cas");
        var card = await PublishCardAsync(chat, epic);
        chat.TeamImplement.Should().BeNull("ключевой чат фичи не штаб");

        var handler = new StallHandler
        {
            Enter = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously),
            Release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously),
        };
        _sessions.TeamHandlers.FeatureStallHandler = handler;

        var call1 = _sessions.RespondTeamEscalationAsync(chat.Id, card.Id, "pause", actorUserId: UserId);
        // Ждём входа обработчика с таймаутом: зависший вызов красит тест утверждением, а не дедлоком.
        var entered = await Task.WhenAny(handler.Enter!.Task, Task.Delay(5000));
        entered.Should().BeSameAs(handler.Enter!.Task, "первый ответ должен дойти до обработчика");

        // Второе нажатие той же кнопки, пока первое ещё в обработчике: CAS проигран.
        var call2 = _sessions.RespondTeamEscalationAsync(chat.Id, card.Id, "pause", actorUserId: UserId);
        (await call2).Should().BeFalse("CAS уже выигран первым ответом — второй получает null");

        handler.Release!.SetResult();
        (await call1).Should().BeTrue();

        handler.Calls.Should().ContainSingle();
        var call = handler.Calls.Single();
        call.FeatureId.Should().Be(epic.Id);
        call.ActionId.Should().Be("pause");
        (await _sessions.ListOpenEscalationsAsync(chat.Id)).Should().BeEmpty("карточка погашена");
    }

    // Хода-реакции EscalationResolvedTurn для FeatureStalled нет: общий хвост RespondTeamEscalationAsync
    // (ход координатору через SendOrEnqueueAsync) не достигается — ветка возвращает true раньше.
    // Наблюдение: ход бы поднял очередь чата (HasPendingMessage) или статус Working — ничего нет.
    [Fact]
    public async Task FeatureStalled_ХодаРеакцииНет()
    {
        var (chat, epic) = await MakeFeatureChatAsync("feature-stalled-no-turn");
        var card = await PublishCardAsync(chat, epic);
        var handler = new StallHandler();
        _sessions.TeamHandlers.FeatureStallHandler = handler;

        var ok = await _sessions.RespondTeamEscalationAsync(chat.Id, card.Id, "continue", actorUserId: UserId);
        ok.Should().BeTrue();
        handler.Calls.Should().ContainSingle("действие исполняется, но ход-реакции нет");

        var live = _sessions.GetById(chat.Id)!;
        live.Status.Should().NotBe(SessionStatus.Working);
        _sessions.HasPendingMessage(chat.Id).Should().BeFalse();
    }

    // Обработчик не вешан (прогрев не случился / Tasks без регистрации): карточка погашена
    // CAS'ом, ответ true, деградация только в лог — ответ человека не теряется.
    [Fact]
    public async Task FeatureStalled_БезОбработчика_КарточкаПогашенаБезДействия()
    {
        var (chat, epic) = await MakeFeatureChatAsync("feature-stalled-no-handler");
        var card = await PublishCardAsync(chat, epic);
        _sessions.TeamHandlers.FeatureStallHandler = null;

        var ok = await _sessions.RespondTeamEscalationAsync(chat.Id, card.Id, "continue", actorUserId: UserId);
        ok.Should().BeTrue();
        (await _sessions.ListOpenEscalationsAsync(chat.Id)).Should().BeEmpty();
    }

    // Регрессия (c2): штабной вид Blocker — прежнее поведение: карточка гаснет, true.
    [Fact]
    public async Task Blocker_ПрежнееПоведение()
    {
        var dir = Path.Combine(_dir, "blocker-regression");
        Directory.CreateDirectory(dir);
        var project = _projects.Create("blocker-regression", dir, UserId, Username);
        var coordinator = _personas.Create(UserId, "Алекс", "Тимлид",
            null, null, null, null, PersonaScope.Project, project.Id, null, null, memoryEnabled: false);
        var backend = _personas.Create(UserId, "Денис", "Backend-разработчик",
            null, null, null, null, PersonaScope.Project, project.Id, null, null, memoryEnabled: false);
        var stab = await _sessions.CreateAsync(project.Id, ClaudeMode.Auto, personaId: coordinator.Id);
        await _sessions.SetTeamImplementAsync(stab.Id, enabled: true,
            coordinatorPersonaId: coordinator.Id, userId: UserId);

        var task = _tasks.Create(project.Id, UserId, new CreateTaskRequest(
            Title: "Тест", Description: "", Assignee: TaskItemAssignee.Claude), null);
        _tasks.Update(task.Id, new UpdateTaskRequest());
        var card = new TeamEscalation
        {
            Kind = TeamEscalationKind.Blocker,
            Title = "Исполнитель застрял",
            Details = "нужна помощь",
            TaskId = task.Id,
            Actions = TeamEscalationActions.For(TeamEscalationKind.Blocker),
        };
        await ((ITeamHistoryStore)_sessions).PublishTeamEscalationAsync(stab.Id, card);

        // FeatureStallHandler не ставим: штабная ветка его не читает — прежнее поведение.
        _sessions.TeamHandlers.FeatureStallHandler = null;

        var ok = await _sessions.RespondTeamEscalationAsync(stab.Id, card.Id, "answer", actorUserId: UserId);
        ok.Should().BeTrue("карточка Blocker гаснет как раньше");
        (await _sessions.ListOpenEscalationsAsync(stab.Id)).Should().BeEmpty();
    }

    // Обработчик-двойник с барьером: вошедший вызов ждёт Release до завершения.
    private sealed class StallHandler : IFeatureStallActionHandler
    {
        public ConcurrentQueue<(string OwnerId, string FeatureId, string EscalationId, string ActionId)> Calls { get; } = new();
        public TaskCompletionSource? Enter;
        public TaskCompletionSource? Release;

        public async Task HandleAsync(string ownerId, string featureId, string escalationId, string actionId)
        {
            Calls.Enqueue((ownerId, featureId, escalationId, actionId));
            Enter?.SetResult();
            if (Release is not null) await Release.Task;
        }
    }

    // Планировщик-заглушка для TeamPlanningService (как в TeamBlockerResolveTests).
    private sealed class StubPlanner(Func<string> answer) : ICheapTextRunner
    {
        public bool UsesLocal(string actionKey) => false;
        public bool HasFreeRoute(string actionKey) => false;
        public bool HasRoute(string actionKey) => true;
        public string DescribeRoute(string actionKey, string? fallbackModel) => "claude";

        public Task<string> RunAsync(string actionKey, string prompt, string? fallbackModel = null,
            string? ownerId = null, object? jsonFormat = null, CancellationToken ct = default) =>
            Task.FromResult(answer());

        public Task<string?> RunLocalOrChosenAsync(string actionKey, string prompt, string? ownerId = null,
            object? jsonFormat = null, CancellationToken ct = default) => Task.FromResult<string?>(answer());

        public Task<OneShotResult> RunDetailedAsync(string actionKey, string prompt,
            string? fallbackModel = null, string? ownerId = null, TimeSpan? timeout = null,
            int? maxTokens = null, object? jsonFormat = null, CancellationToken ct = default) =>
            throw new NotSupportedException();
    }
}
