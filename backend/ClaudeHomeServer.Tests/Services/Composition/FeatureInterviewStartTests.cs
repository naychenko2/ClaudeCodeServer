using System.Net.Http.Json;
using System.Text.Json;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Protocol;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.Composition;
using ClaudeHomeServer.Services.Tasks;
using ClaudeHomeServer.Tests.Helpers;
using FluentAssertions;
using Microsoft.Extensions.DependencyInjection;

namespace ClaudeHomeServer.Tests.Services.Composition;

/// <summary>
/// S-IVS: штатный старт interview-этапа вне штаба после ConfirmWorkflow. Обработчик сигнала
/// TaskManager.WorkflowRouteRecorded синхронно зовёт FeatureInterviewStarter.TryStart для
/// ЛЮБОГО эпика (с записью FeatureStartStore и без), TryDeliverAsync — при recovery/resume.
/// Инвариант: одна interview-задача (role=interview, Status=InProgress, LinkedSessionId =
/// живой ключевой чат), только если interview-этап есть в маршруте; два сигнала или
/// сигнал+включение штаба — тот же Id (замок RecordInterviewStart). Текст продолжения
/// решается маршрутом (исходом старта), а не наличием задачи.
/// Путь — тот же, что у продуктового вызова: HTTP MCP tasks_start_feature, затем
/// ConfirmWorkflow (REST / workflow/confirm и авто-путь WorkflowRecommender.TryAutoConfirm).
/// </summary>
[Trait("Category", "Host")]
public class FeatureInterviewStartTests : IClassFixture<TestWebApplicationFactory>
{
    private readonly TestWebApplicationFactory _factory;
    private readonly HttpClient _client;
    private readonly string _projectDir;

    public FeatureInterviewStartTests(TestWebApplicationFactory factory)
    {
        _factory = factory;
        _client = factory.CreateAuthenticatedClient();
        _projectDir = Path.Combine(factory.TempDir, "feature_ivs_" + Guid.NewGuid().ToString("N")[..8]);
        Directory.CreateDirectory(_projectDir);
    }

    private string OwnerId => _factory.Services.GetRequiredService<UserStore>()
        .FindByUsername(TestWebApplicationFactory.TestUsername)!.Id;

    private FeatureStartStore Starts => _factory.Services.GetRequiredService<FeatureStartStore>();

    private TaskManager Tasks => _factory.Services.GetRequiredService<TaskManager>();

    private SessionManager Sessions => _factory.Services.GetRequiredService<SessionManager>();

    private PersonaManager Personas => _factory.Services.GetRequiredService<PersonaManager>();

    private ProjectManager Projects => _factory.Services.GetRequiredService<ProjectManager>();

    private FeatureInterviewStarter Starter => _factory.Services.GetRequiredService<FeatureInterviewStarter>();

    // Подписка на сигнал — в конструкторе синглтона; в Testing-среде hosted не стартует,
    // поэтому синглтон достанем явно ДО подтверждения (иначе обработчик не подписан).
    private FeatureStartContinuationService Continuation =>
        _factory.Services.GetRequiredService<FeatureStartContinuationService>();

    // Проект + чат с персоной-вызывателем; руководитель проекта — Coordinator
    // (образец FeatureStartContinuationTests)
    private async Task<(string ProjectId, string SessionId)> ArrangeAsync(string sub = "")
    {
        var tag = Guid.NewGuid().ToString("N")[..8];
        var dir = string.IsNullOrEmpty(sub) ? _projectDir : Path.Combine(_projectDir, sub);
        Directory.CreateDirectory(dir);
        var lead = Personas.Create(OwnerId, "Руководитель", null, null, null, null, null,
            PersonaScope.Global, null, null, null, memoryEnabled: false,
            specialty: PersonaSpecialty.Coordinator);
        var project = await _client.PostAsJsonAsync("/api/projects",
            new { name = $"Интервью-старт-{tag}", rootPath = dir, createDirectory = true });
        project.EnsureSuccessStatusCode();
        var projectId = (await project.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetString()!;
        _factory.Services.GetRequiredService<ProjectManager>().GetById(projectId)!.DefaultPersonaId = lead.Id;

        var caller = Personas.Create(OwnerId, "Призыватель", null, null, null, null, null,
            PersonaScope.Global, null, null, null, memoryEnabled: false,
            specialty: PersonaSpecialty.Coordinator);
        var session = await _client.PostAsJsonAsync($"/api/projects/{projectId}/sessions",
            new { mode = "acceptEdits", personaId = caller.Id });
        session.EnsureSuccessStatusCode();
        var sessionId = (await session.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetString()!;
        SetStatus(Sessions, sessionId, SessionStatus.Working);
        typeof(SessionManager).GetMethod("NoteTurnActor", System.Reflection.BindingFlags.NonPublic | System.Reflection.BindingFlags.Instance)!
            .Invoke(Sessions, [EntryOf(Sessions, sessionId), OwnerId, true]);
        return (projectId, sessionId);
    }

    // Старт фичи через тот же MCP-вход, что в проде: (chatId, epicId) accepted-операции
    private async Task<(string ChatId, string EpicId)> StartFeatureAsync(string projectId, string sessionId)
    {
        var resp = await _client.PostAsync($"/mcp/tasks/{sessionId}",
            new StringContent(JsonSerializer.Serialize(new
            {
                jsonrpc = "2.0", id = 1, method = "tools/call",
                @params = new
                {
                    name = "tasks_start_feature",
                    arguments = new
                    {
                        projectId,
                        title = $"Фича интервью {Guid.NewGuid():N}"[..24],
                        briefText = "Бриф: проверить старт interview-этапа после подтверждения маршрута.",
                    },
                },
            }), System.Text.Encoding.UTF8, "application/json"));
        resp.EnsureSuccessStatusCode();
        var body = JsonSerializer.Deserialize<JsonElement>(await resp.Content.ReadAsStringAsync());
        var text = body.GetProperty("result").GetProperty("content").EnumerateArray().First()
            .GetProperty("text").GetString()!;
        text.Should().Contain("\"started\"", text);
        var json = JsonSerializer.Deserialize<JsonElement>(text);
        return (json.GetProperty("chatId").GetString()!, json.GetProperty("epicId").GetString()!);
    }

    private static object EntryOf(SessionManager sessions, string sessionId)
    {
        var dict = (System.Collections.IDictionary)typeof(SessionManager)
            .GetProperty("_sessions", System.Reflection.BindingFlags.NonPublic | System.Reflection.BindingFlags.Instance)!
            .GetValue(sessions)!;
        return dict[sessionId]!;
    }

    private static void SetStatus(SessionManager sessions, string sessionId, SessionStatus status)
    {
        var entry = EntryOf(sessions, sessionId);
        ((Session)entry.GetType().GetField("Info")!.GetValue(entry)!).Status = status;
    }

    // Маршрут full-cycle с interview-этапом (optional — в маршруте без skipped)
    private static FeatureWorkflow RouteWithInterview()
    {
        var preset = WorkflowTemplateStore.BuiltInPreset(WorkflowTemplateStore.FullCycleKey);
        return new FeatureWorkflow
        {
            TemplateId = preset.Id,
            Scope = "global",
            Stages = WorkflowGraph.Resolve(preset, []),
            ConfirmedVersion = preset.Version,
            ConfirmedAt = DateTime.UtcNow,
        };
    }

    private List<TaskItem> InterviewTasks(string epicId) =>
        Tasks.GetAll().Where(t => t.Role == TaskRoles.Interview && t.FeatureId == epicId).ToList();

    // Хелперы восстановления — образцы FeatureStartContinuationTests (SetPending, RecordOf,
    // StartRecoveryAndAwaitAsync): симуляция «прошлой жизни» и ожидание попытки по конкретному
    // эпику через тестовый шов TestAfterTryDeliver (фикстура общая на класс — шов ловит только
    // свою запись, иначе чужая попытка завершит ожидание раньше).
    private FeatureStartRecord RecordOf(string epicId) => Starts.FindByEpic(OwnerId, epicId)!;

    private void SetPending(string epicId, string reason) =>
        Starts.UpdateByKey(RecordOf(epicId).Key, OwnerId, r =>
        {
            r.RouteContinuation = FeatureStartRouteContinuation.Pending;
            r.RouteContinuationReason = reason;
        });

    private async Task StartRecoveryAndAwaitAsync(string epicId)
    {
        var tcs = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        Continuation.TestAfterTryDeliver = id => { if (id == epicId) tcs.TrySetResult(); };
        try
        {
            await Continuation.StartAsync(CancellationToken.None);
            var done = await Task.WhenAny(tcs.Task, Task.Delay(TimeSpan.FromSeconds(15)));
            done.Should().BeSameAs(tcs.Task, "startup recovery не дошёл до попытки по эпику");
        }
        finally
        {
            Continuation.TestAfterTryDeliver = null;
        }
    }

    // ─── c1: REST-подтверждение full-cycle без skipped — ровно 1 interview-задача ───

    [Fact]
    public async Task RestConfirm_FullCycle_WithRecord_OneInterviewTask()
    {
        var (projectId, sessionId) = await ArrangeAsync();
        var (chatId, epicId) = await StartFeatureAsync(projectId, sessionId);
        SetStatus(Sessions, chatId, SessionStatus.Active);
        _ = Continuation; // подписка на сигнал — до подтверждения

        var resp = await _client.PostAsJsonAsync($"/api/tasks/{epicId}/workflow/confirm",
            new { templateId = "builtin-full-cycle", scope = "global" });
        resp.EnsureSuccessStatusCode();

        var interview = InterviewTasks(epicId);
        interview.Should().ContainSingle("полный цикл без skipped — ровно одна interview-задача");
        interview[0].Status.Should().Be(TaskItemStatus.InProgress);
        interview[0].LinkedSessionId.Should().Be(chatId, "ключевой чат — живой чат фичи");
        Starts.FindByEpic(OwnerId, epicId).Should().NotBeNull("эпик с записью операции старта");
    }

    [Fact]
    public async Task AutoConfirm_FullCycle_OneInterviewTask()
    {
        var (projectId, sessionId) = await ArrangeAsync();
        var (chatId, epicId) = await StartFeatureAsync(projectId, sessionId);
        SetStatus(Sessions, chatId, SessionStatus.Active);
        _ = Continuation;

        var recommender = _factory.Services.GetRequiredService<WorkflowRecommender>();
        var written = recommender.TryAutoConfirm(epicId, new WorkflowProposal
        {
            TemplateId = "builtin-full-cycle",
            Scope = "global",
            NeedsHuman = false,
        });
        written.Should().NotBeNull("очевидный выбор авто-подтверждается");

        var interview = InterviewTasks(epicId);
        interview.Should().ContainSingle();
        interview[0].Status.Should().Be(TaskItemStatus.InProgress);
        interview[0].LinkedSessionId.Should().Be(chatId);
    }

    // Мутация «убрать TryStart из обработчика сигнала» краснит этот тест: у эпика БЕЗ записи
    // TryDeliverAsync не зовётся (продолжение не наше), задачу создаёт только обработчик.
    [Fact]
    public async Task HumanEpic_NoRecord_Confirm_OneInterviewTask()
    {
        var (projectId, sessionId) = await ArrangeAsync();
        _ = Continuation;
        var epic = Tasks.Create(projectId, OwnerId, new CreateTaskRequest(
            Title: "Фича человека", Role: TaskRoles.Feature, SourceSessionId: sessionId));

        Tasks.ConfirmWorkflow(epic.Id, RouteWithInterview());

        var interview = InterviewTasks(epic.Id);
        interview.Should().ContainSingle(
            "сигнал стартует interview для ЛЮБОГО эпика — без записи FeatureStartStore");
        interview[0].LinkedSessionId.Should().Be(sessionId);
        Starts.FindByEpic(OwnerId, epic.Id).Should().BeNull("операции старта нет");
    }

    // ─── c2: конкурентность — два сигнала, один Id ───

    [Fact]
    public async Task ConcurrentSignals_SingleTask_SameId()
    {
        var (projectId, sessionId) = await ArrangeAsync();
        var (chatId, epicId) = await StartFeatureAsync(projectId, sessionId);
        // Маршрут записан прямо в модель — без сигнала: сигнал создал бы задачу раньше гонки
        Tasks.GetById(epicId)!.Workflow = RouteWithInterview();

        // Два одновременных TryStart на барьере TCS (без Task.Delay): замок
        // RecordInterviewStart — один победитель, тот же Id у обоих.
        var gate = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var t1 = Task.Run(() => { gate.Task.Wait(); return Starter.TryStart(epicId); });
        var t2 = Task.Run(() => { gate.Task.Wait(); return Starter.TryStart(epicId); });
        gate.SetResult();
        var results = await Task.WhenAll(t1, t2);

        results.Should().OnlyContain(r => r.Outcome == FeatureInterviewStartOutcome.Started);
        results[0].TaskId.Should().Be(results[1].TaskId, "замок — тот же Id");
        InterviewTasks(epicId).Should().ContainSingle("два сигнала — одна interview-задача");
    }

    [Fact]
    public async Task ConfirmPlusSetTeamImplement_SingleTask_SameId()
    {
        var tag = Guid.NewGuid().ToString("N")[..8];
        var coordinator = Personas.Create(OwnerId, "Координатор-" + tag, null, null, null, null, null,
            PersonaScope.Global, null, null, null, memoryEnabled: false,
            specialty: PersonaSpecialty.Coordinator);
        var dir = Path.Combine(_projectDir, "team_" + tag);
        Directory.CreateDirectory(dir);
        var project = Projects.Create("Штаб-SIVS-" + tag, dir, OwnerId, TestWebApplicationFactory.TestUsername);
        var session = await Sessions.CreateAsync(project.Id, ClaudeMode.Auto, personaId: coordinator.Id);
        _ = Continuation; // подписка на сигнал: ConfirmWorkflow внутри включения его даст

        var written = await Sessions.SetTeamImplementAsync(session.Id, enabled: true,
            coordinatorPersonaId: coordinator.Id, userId: OwnerId, routeTemplate: TplWithInterview());
        written.Should().NotBeNull();

        var epic = Tasks.GetByProject(project.Id)
            .Single(t => t.Role == TaskRoles.Feature && t.SourceSessionId == session.Id);
        var interview = InterviewTasks(epic.Id);
        interview.Should().ContainSingle(
            "сигнал маршрута (внутри ConfirmWorkflow) и блок включения режима — одна задача (замок)");

        // Тот же Id из DI-стартера — путь обработчика сигнала
        Starter.TryStart(epic.Id).TaskId.Should().Be(interview[0].Id);
    }

    private static WorkflowTemplate TplWithInterview() => new()
    {
        Id = "test-sivs-interview",
        Name = "Тестовый маршрут S-IVS",
        Version = 1,
        Stages =
        [
            new WorkflowStage { Id = "interview", Role = TaskRoles.Interview, Presence = WorkflowStagePresence.Optional },
            new WorkflowStage { Id = "plan", Role = TaskRoles.Plan },
        ],
    };

    [Fact]
    public async Task SkippedInterview_NoTask()
    {
        var (projectId, sessionId) = await ArrangeAsync();
        var (chatId, epicId) = await StartFeatureAsync(projectId, sessionId);
        _ = Continuation;
        var preset = WorkflowTemplateStore.BuiltInPreset(WorkflowTemplateStore.FullCycleKey);
        Tasks.ConfirmWorkflow(epicId, new FeatureWorkflow
        {
            TemplateId = preset.Id,
            Scope = "global",
            Stages = WorkflowGraph.Resolve(preset, ["interview"]),
            Skipped = ["interview"],
            ConfirmedVersion = preset.Version,
            ConfirmedAt = DateTime.UtcNow,
        });

        InterviewTasks(epicId).Should().BeEmpty("этап снят маршрутом — interview-задача не создаётся");
        Starter.TryStart(epicId).Outcome.Should().Be(FeatureInterviewStartOutcome.NotInRoute);
    }

    [Fact]
    public async Task FastTrack_NoTask()
    {
        var (projectId, sessionId) = await ArrangeAsync();
        var (chatId, epicId) = await StartFeatureAsync(projectId, sessionId);
        _ = Continuation;
        var preset = WorkflowTemplateStore.BuiltInPreset(WorkflowTemplateStore.FastTrackKey);
        Tasks.ConfirmWorkflow(epicId, new FeatureWorkflow
        {
            TemplateId = preset.Id,
            Scope = "global",
            Stages = WorkflowGraph.Resolve(preset, []),
            ConfirmedVersion = preset.Version,
            ConfirmedAt = DateTime.UtcNow,
        });

        InterviewTasks(epicId).Should().BeEmpty("фаст-трек: interview-этапа в маршруте нет");
        Starter.TryStart(epicId).Outcome.Should().Be(FeatureInterviewStartOutcome.NotInRoute);
    }

    [Fact]
    public async Task DeadKeyChat_NoTask_NoLiveKeyChat()
    {
        var (projectId, sessionId) = await ArrangeAsync();
        var (chatId, epicId) = await StartFeatureAsync(projectId, sessionId);
        // Маршрут записан прямо в модель — без сигнала (сигнал не нужен для исхода)
        Tasks.GetById(epicId)!.Workflow = RouteWithInterview();

        await Sessions.DeleteAsync(chatId);

        var outcome = Starter.TryStart(epicId);
        outcome.Outcome.Should().Be(FeatureInterviewStartOutcome.NoLiveKeyChat,
            "живых звеньев цепочки нет — RecordInterviewStart не зван");
        InterviewTasks(epicId).Should().BeEmpty("null-ключ дал бы бесхозную задачу");
    }

    // ─── c3: BuildContinuation решается маршрутом, а не наличием задачи ───

    [Fact]
    public void BuildContinuation_WithInterview_InterviewFirst_NoCutBeforeBrief()
    {
        var text = FeatureStartContinuationService.BuildContinuation("epic-ivs-1",
            FeatureInterviewStartOutcome.Started);
        text.Should().Contain("интервью").And.Contain("interview");
        text.Should().NotContain("создай и запусти только его", "cut до брифа не создаётся");
        text.Should().Contain("epic-ivs-1");
    }

    [Fact]
    public void BuildContinuation_WithoutInterview_OldCutText()
    {
        var text = FeatureStartContinuationService.BuildContinuation("epic-ivs-2",
            FeatureInterviewStartOutcome.NotInRoute);
        text.Should().Contain("cut");
        text.Should().NotContain("интервью");
    }

    [Fact]
    public async Task BuildContinuation_TaskPresenceDoesNotChangeText()
    {
        var (projectId, sessionId) = await ArrangeAsync();
        var (chatId, epicId) = await StartFeatureAsync(projectId, sessionId);
        Tasks.GetById(epicId)!.Workflow = RouteWithInterview(); // без сигнала

        var textBefore = FeatureStartContinuationService.BuildContinuation(epicId,
            FeatureInterviewStartOutcome.Started);
        var outcome = Starter.TryStart(epicId); // задача создана
        outcome.IsStarted.Should().BeTrue();
        var textAfter = FeatureStartContinuationService.BuildContinuation(epicId, outcome.Outcome);
        textAfter.Should().Be(textBefore,
            "текст решается маршрутом (исходом), а не наличием interview-задачи");
    }

    // ─── c4: фактический путь восстановления (recovery/resume → TryDeliverAsync): маршрут
    //         с interview + запись FeatureStartStore, сигнал потерян — TryDeliverAsync сам
    //         стартует interview-этап и посылает текст «интервью сначала, cut до брифа не
    //         создавай» (хвост ревью afc4f364 к шагу 702f9a94) ───

    [Fact]
    public async Task StartupRecovery_RouteWithInterview_OneInterviewTask_InterviewFirstText()
    {
        var (projectId, sessionId) = await ArrangeAsync("ivs_recovery");
        var (chatId, epicId) = await StartFeatureAsync(projectId, sessionId);
        SetStatus(Sessions, chatId, SessionStatus.Active);

        // Состояние прошлой жизни: маршрут записан прямой записью модели — штатный сигнал
        // WorkflowRouteRecorded не срабатывает, обработчик задачу заранее не создаёт;
        // продолжение занято и не доставлено — довести может только startup recovery.
        Tasks.GetById(epicId)!.Workflow = RouteWithInterview();
        SetPending(epicId, "симулированный крах между claim и send");

        InterviewTasks(epicId).Should().BeEmpty("в исходном состоянии interview-задачи нет");

        await StartRecoveryAndAwaitAsync(epicId);

        // Фактический путь восстановления (TryDeliverAsync → FeatureInterviewStarter.TryStart)
        // создаёт ровно одну interview-задачу — активную в живом ключевом чате
        var interview = InterviewTasks(epicId);
        interview.Should().ContainSingle("recovery создаёт ровно одну interview-задачу");
        interview[0].Status.Should().Be(TaskItemStatus.InProgress);
        interview[0].LinkedSessionId.Should().Be(chatId, "активная задача в живом ключевом чате");

        // Текст продолжения — «интервью сначала»: запуск interview-задачи, cut до брифа не
        // создаётся (ветка Started, а не прежнее cut-инструктирование)
        var marker = FeatureStartContinuationService.Marker(epicId);
        var history = await Sessions.GetHistoryAsync(chatId);
        var continuation = history.OfType<StoredUserMessage>().Single(m =>
            m.Text.Contains(marker, StringComparison.Ordinal));
        continuation.Text.Should().Contain("interview-задача уже создана")
            .And.Contain("Cut до брифа не создавай");
        continuation.Text.Should().NotContain("создай и запусти только его",
            "текст решается маршрутом: interview впереди, cut-инструкцию recovery не посылает");
        RecordOf(epicId).RouteContinuation.Should().Be(FeatureStartRouteContinuation.Sent);
    }
}