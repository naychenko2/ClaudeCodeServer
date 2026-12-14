using Microsoft.Extensions.DependencyInjection;
using System.Reflection;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.Composition;
using ClaudeHomeServer.Services.Tasks;
using ClaudeHomeServer.Services.Tasks.Journal;
using ClaudeHomeServer.Services.Llm;
using ClaudeHomeServer.Services.Notes;
using ClaudeHomeServer.Services.Knowledge;
using ClaudeHomeServer.Services.Skills;
using ClaudeHomeServer.Tests.Helpers;
using FluentAssertions;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;
using Moq;

namespace ClaudeHomeServer.Tests.Services;

// Гейт запуска мержа (фича «История решений», шаг 2; инвариант И-М: ни один путь не запускает
// мерж, пока финал не принят по текущим требованиям). Формула — TaskManager.FeatureMergeLaunchRefusal
// (FeatureProjector.IsReadyToMerge: финал принят И снимок R-копий актуален); вызовы в
// TaskExecutionService сразу после InterviewLaunchRefusal на обеих дверях: ExecuteAsync (до
// claim'а) и ExecuteClaimedAsync (повтор после claim'а — гонка «правка требований между гейтом
// и claim»). Фикстура и приём двух дверей — по образцу TaskExecutionServiceHoldTests.
public class TaskExecutionServiceMergeGateTests : IDisposable
{
    private readonly string _dir;
    private readonly UserStore _userStore;
    private readonly TaskManager _tasks;
    private readonly TaskExecutionService _sut;
    private readonly SessionManager _sessions;

    public TaskExecutionServiceMergeGateTests()
    {
        _dir = Path.Combine(Path.GetTempPath(), "task_exec_merge_gate_tests_" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(_dir);
        var config = new ConfigurationBuilder()
            .AddInMemoryCollection(new Dictionary<string, string?>
            {
                ["DataPath"] = Path.Combine(_dir, "projects.json"),
                ["DefaultProjectsPath"] = Path.Combine(_dir, "homes"),
            })
            .Build();

        _userStore = new UserStore(config, new ClaudeHomeServer.Tests.Helpers.FakeHostEnvironment(),
            NullLogger<UserStore>.Instance);
        var appSettings = new AppSettingsService(config);
        var projectManager = new ProjectManager(config, _userStore, appSettings);
        var personas = new PersonaManager(config);
        var journal = new FeatureJournalStore(Path.Combine(_dir, "feature-journal"));
        _tasks = new TaskManager(config, personas: personas, journal: journal);

        var broadcaster = new TestSessionBroadcaster();
        var pushStore = new PushSubscriptionStore(config);
        var jwt = new JwtService(config, _userStore, NullLogger<JwtService>.Instance);
        var push = new PushService(config, pushStore, jwt, NullLogger<PushService>.Instance);
        var notifStore = new NotificationStore(config, NullLogger<NotificationStore>.Instance);
        var notif = new NotificationService(notifStore, broadcaster, push, personas, projectManager,
            NullLogger<NotificationService>.Instance);

        var wkStore = new WorkspaceKnowledgeStore(config);
        var knowledge = new KnowledgeService(new Mock<IHttpClientFactory>().Object,
            Microsoft.Extensions.Options.Options.Create(new DifyOptions()), wkStore);
        var notesSvc = new NotesService(projectManager, config, NullLogger<NotesService>.Instance);
        var notesKb = new NotesKnowledgeService(knowledge, notesSvc, _userStore, config,
            NullLogger<NotesKnowledgeService>.Instance);

        _sessions = CreateSessionManager(config, projectManager, _userStore, appSettings,
            personas, knowledge, notesKb, broadcaster);
        _sut = new TaskExecutionService(_tasks, _sessions, personas, broadcaster, push, notif,
            NullLogger<TaskExecutionService>.Instance, config, kb: notesKb);
    }

    public void Dispose()
    {
        Helpers.TestFs.DeleteDirectoryResilient(_dir);
    }

    private static SessionManager CreateSessionManager(IConfiguration config, ProjectManager projectManager,
        UserStore userStore, AppSettingsService appSettings, PersonaManager personas,
        KnowledgeService knowledge, NotesKnowledgeService notesKb, TestSessionBroadcaster broadcaster)
    {
        var llmProviders = new ClaudeHomeServer.Services.Llm.LlmProviderRegistry(config);
        var subPool = new ClaudeHomeServer.Services.Llm.ClaudeSubscriptionPool(config);
        var adapters = new ClaudeHomeServer.Services.Llm.LlmSessionAdapterFactory(
            config, new AgentPromptSourceAdapter(new SkillsService()),
            new WorkspaceDatasetLookup(new WorkspaceKnowledgeStore(config)), llmProviders, subPool);
        var falCost = new ClaudeHomeServer.Services.FalCostService(new Mock<IHttpClientFactory>().Object, config);
        var usage = new ClaudeHomeServer.Services.Llm.UsageService(config);
        var jwt = new JwtService(config, userStore, NullLogger<JwtService>.Instance);
        var server = new Mock<Microsoft.AspNetCore.Hosting.Server.IServer>();
        server.Setup(s => s.Features).Returns(new Microsoft.AspNetCore.Http.Features.FeatureCollection());
        var flags = new FeatureFlagService(userStore);
        var notesSvc = new NotesService(projectManager, config, NullLogger<NotesService>.Instance);
        var bindings = new PersonaBindingsService(personas, projectManager, new WorkspaceKnowledgeStore(config),
            knowledge, new SkillsService(), userStore, config, NullLogger<PersonaBindingsService>.Instance,
            notes: notesSvc, notesKb: notesKb);
        var sandbox = new ClaudeHomeServer.Services.Execution.SandboxManager(config,
            NullLogger<ClaudeHomeServer.Services.Execution.SandboxManager>.Instance);
        var historyService = new ChatHistoryService(config);
        return SessionCoreTestHost.Build(Path.GetDirectoryName(config["DataPath"])!, s =>
        {
            s.AddSingleton<global::ClaudeHomeServer.Services.ProjectManager>(projectManager);
            s.AddSingleton<global::ClaudeHomeServer.Services.ChatHistoryService>(historyService);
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
            s.AddSingleton<global::ClaudeHomeServer.Services.PersonaManager>(personas);
            s.AddSingleton<global::ClaudeHomeServer.Services.PersonaBindingsService>(bindings);
            s.AddSingleton<global::ClaudeHomeServer.Services.Llm.ClaudeSubscriptionPool>(subPool);
            s.AddSingleton<global::Microsoft.Extensions.Logging.ILogger<ClaudeHomeServer.Services.SessionManager>>(NullLogger<SessionManager>.Instance);
            s.AddSingleton<global::ClaudeHomeServer.Services.Execution.ILauncherFactory>(TestLauncherFactory.Instance);
            s.AddSingleton<global::ClaudeHomeServer.Services.Execution.SandboxManager>(sandbox);
            s.AddSingleton<global::ClaudeHomeServer.Services.Composition.ISessionBroadcaster>(broadcaster);
        }).Manager;
    }

    // Живые сессии SessionManager — как в TaskExecutionServiceHoldTests: нужны для утверждения
    // «чат задачи не создан вовсе» (ClaudeStartedAt == null само по себе не доказательство —
    // ExecuteClaimedAsync создаёт чат раньше MarkClaudeStarted).
    private int LiveSessionCount()
    {
        var field = typeof(SessionManager).GetProperty("_sessions",
            BindingFlags.NonPublic | BindingFlags.Instance)!;
        return ((System.Collections.IDictionary)field.GetValue(_sessions)!).Count;
    }

    // Прямой вызов claimed-пути (тот же приём, что у Hold_RecheckAfterClaim_RefusesBeforeFirstTurn
    // и ExecuteClaimed_МаршрутПредложенПослеПервогоГейта): claim уже взят, первый гейт пройден.
    private Task<TaskItem> ExecuteClaimed(TaskItem task)
    {
        var claimed = typeof(TaskExecutionService).GetMethod("ExecuteClaimedAsync",
            BindingFlags.NonPublic | BindingFlags.Instance)!;
        return (Task<TaskItem>)claimed.Invoke(_sut, new object?[] { task, false, null, null })!;
    }

    // Хелпер: эпик (R1, R2) + закрытый принятый финал (снимок R1, R2) + merge-задача (Todo).
    // Финал закрывается через Update: Done + вердикт accepted + свидетельства по каждому R
    // (гейт EnsureClosable; Create критерии с доп. свидетельством не принимает). На этом шаге
    // финал актуален — merge-задача создалась законно, гард её пропускает.
    private (TaskItem Epic, TaskItem Merge) CreateAcceptedFinalWithMerge(string userId)
    {
        var epic = _tasks.Create(null, userId, new CreateTaskRequest("Фича", Role: TaskRoles.Feature,
            Acceptance: [new AcceptanceCriterion("R1", "первое"), new AcceptanceCriterion("R2", "второе")]));
        var final = _tasks.Create(null, userId, new CreateTaskRequest("Финал",
            FeatureId: epic.Id, Role: TaskRoles.Final));
        _tasks.Update(final.Id, new UpdateTaskRequest(Status: TaskItemStatus.Done,
            Verification: new TaskVerification { Verdict = TaskVerdicts.Accepted },
            Evidence: [new AcceptanceEvidence("R1", "прогон", "ок"),
                       new AcceptanceEvidence("R2", "прогон", "ок")]));
        var merge = _tasks.Create(null, userId, new CreateTaskRequest("Мерж",
            FeatureId: epic.Id, Role: TaskRoles.Merge));
        return (epic, merge);
    }

    // R3 добавлен в эпик после приёмки: закрытый финал не синхронизируется
    // (SyncOpenFinalRequirements ведёт только открытые) — финал устарел (R3 «added»).
    private void MakeEpicStale(TaskItem epic) =>
        _tasks.Update(epic.Id, new UpdateTaskRequest(Acceptance:
            [new AcceptanceCriterion("R1", "первое"), new AcceptanceCriterion("R2", "второе"),
             new AcceptanceCriterion("R3", "третье")]));

    // Критерий c2 (дверь до claim'а): ExecuteAsync по Todo merge-задаче при устаревшем финале
    // отказывает до claim'а и до подъёма процесса — ни следа запуска, ни чата задачи. Мутация
    // М1 (убрать вызов до claim'а в ExecuteAsync) красит этот тест: отказ приходит из гейта
    // маршрута (FeatureRouteLaunchException, иной текст) — гейт мержа стоит ПЕРЕД гейтом
    // маршрута (сразу после interview-гейта), и ответ обязан быть конкретным («финал устарел»,
    // FinalStaleText), а не общим («маршрут не подтверждён»); без М1-различения тест не
    // различал бы дверей. Второй абзац — тот же вызов в форме двери tasks_run_executor
    // (ExecutorLauncher + актор), отказ на ней — тот же текст.
    [Fact]
    public async Task MergeLaunch_ОтказДоСозданияЧата()
    {
        var user = _userStore.Add("merge-gate", "password123", "user");
        var (epic, merge) = CreateAcceptedFinalWithMerge(user.Id);
        MakeEpicStale(epic);
        // Маршрут эпика не подтверждён (маркер RouteRequired без Workflow): на этот запуск
        // отказал бы и гейт маршрута — мерж-гейт обязан ответить первым (см. комментарий выше).
        epic.RouteRequired = true;

        var start = async () => await _sut.ExecuteAsync(merge, auto: false);
        await start.Should().ThrowAsync<InvalidOperationException>()
            .WithMessage("*Финал устарел*", "устаревший финал не запускает мерж");
        merge.ClaudeStartedAt.Should().BeNull("отказ не оставляет следов запуска");
        LiveSessionCount().Should().Be(0, "отказ до claim'а: чат задачи не создан вовсе");

        // Второй абзац — форма двери tasks_run_executor (MCP: ExecutorLauncher + актор хода).
        var chat = await _sessions.CreateChatAsync(user.Id, ClaudeMode.AcceptEdits, name: "штаб");
        var startMcp = async () => await _sut.ExecuteAsync(merge, auto: false,
            new ExecutorLauncher(chat.Id, null), user.Id);
        await startMcp.Should().ThrowAsync<InvalidOperationException>()
            .WithMessage("*Финал устарел*");
        LiveSessionCount().Should().Be(1,
            "единственная живая сессия — чат вызывающей стороны «штаб»: мерж сессии не создал");
    }

    // Критерий c2 (гонка «правка требований между гейтом и claim»): claim уже взят, первый
    // гейт пройден (устаревание появится позже — утверждаем это явно), правка требований между
    // проверками. Повторный гейт в ExecuteClaimedAsync перечитывает стор: отказывает до
    // создания чата. Мутация М2 (убрать повтор в ExecuteClaimedAsync) красит этот тест: чат
    // поднимется и отказа не придёт. М1 этот тест не трогает: вызов до claim'а он не использует
    // (ExecuteClaimedAsync зовётся напрямую).
    [Fact]
    public async Task MergeLaunch_ПовторПослеClaim()
    {
        var user = _userStore.Add("merge-race", "password123", "user");
        var (epic, merge) = CreateAcceptedFinalWithMerge(user.Id);
        _tasks.FeatureMergeLaunchRefusal(merge).Should()
            .BeNull("первый гейт пройден: финал принят, снимок актуален");

        // Между первой проверкой и стартом: R3 добавлен в эпик — финал устарел.
        MakeEpicStale(epic);

        var act = async () => await ExecuteClaimed(merge);
        await act.Should().ThrowAsync<InvalidOperationException>()
            .WithMessage("*Финал устарел*", "повторный гейт после claim'а перечитывает стор");
        LiveSessionCount().Should().Be(0, "повторный гейт до CreateAsync: чат задачи не создан вовсе");
        merge.ClaudeStartedAt.Should().BeNull("отказ не оставляет следов запуска");
    }
}