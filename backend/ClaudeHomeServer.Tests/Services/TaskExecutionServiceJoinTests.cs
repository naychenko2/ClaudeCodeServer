using Microsoft.Extensions.DependencyInjection;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Protocol;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.Composition;
using ClaudeHomeServer.Services.Skills;
using ClaudeHomeServer.Services.Tasks;
using ClaudeHomeServer.Services.Knowledge;
using ClaudeHomeServer.Services.Llm;
using ClaudeHomeServer.Services.Memory;
using ClaudeHomeServer.Services.Notes;
using ClaudeHomeServer.Tests.Helpers;
using FluentAssertions;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;
using Moq;

namespace ClaudeHomeServer.Tests.Services;

// CT-8: доклад делегированной задачи (L0-тост + модель Z) должен доставляться РОВНО один раз,
// в любом порядке прихода двух независимых сигналов — R (конец хода, ClaudeResult) и D
// (Status=Done, из tasks_complete/PUT/UI). До фикса единственной точкой была ветка ResultMessage,
// проверяющая Status==Done в момент R — если D ещё не долетел, доклад терялся навсегда.
//
// Сценарии здесь без персоны-исполнителя/постановщика: TryDeliverCompletionAsync с такой задачей
// ограничивается L0-уведомлением через NotificationService (файловый сторадж) — ReportToDelegatorAsync
// и NotifyDelegatorAsync короткозамыкаются до обращения к SessionManager. Полный пайплайн модели Z
// (реальный ход постановщика) требует claude.exe и здесь, как и в TaskExecutionServiceTests, не гоняется.
//
// Здесь же — дедупликация уведомлений о судьбе задачи (та же точка доставки): о факте завершения
// приходит РОВНО одно уведомление, делегирование лишь меняет его лицо и ссылку.
public class TaskExecutionServiceJoinTests : IDisposable
{
    private readonly string _dir;
    private readonly TaskManager _tasks;
    private readonly PersonaManager _personas;
    private readonly NotificationStore _notifStore;
    private readonly TaskExecutionService _sut;
    private readonly SessionManager _sessions;
    private readonly ProjectManager _projects;
    private readonly UserStore _userStore;
    private readonly TestSessionBroadcaster _broadcaster;
    private readonly ClaudeHomeServer.Services.Llm.Claude.SubagentRunLog _subagentRuns = new();
    private readonly ReviewTreePool _reviewPool;
    private readonly string _slotBase;
    // Шовные крючки: вклиниваются между шагами запуска исполнителя (см. тесты выхода аренды)
    private Func<ServerMessage, Task>? _onOwnerBroadcast;
    private Action? _onSlotCwd;

    // Обёртка над тестовым рассыльщиком: даёт крючок на рассылку владельцу
    private sealed class HookedBroadcaster(TestSessionBroadcaster inner, TaskExecutionServiceJoinTests t) : ISessionBroadcaster
    {
        public Task ToSession(string sessionId, ServerMessage message) => inner.ToSession(sessionId, message);
        public Task ToSessionExcept(string sessionId, string c, ServerMessage message) => inner.ToSessionExcept(sessionId, c, message);
        public Task ToProject(string projectId, ServerMessage message) => inner.ToProject(projectId, message);
        public Task ToPreviewLog(string projectId, string serviceId, ServerMessage message) => inner.ToPreviewLog(projectId, serviceId, message);
        public async Task ToOwner(string ownerId, ServerMessage message)
        {
            await inner.ToOwner(ownerId, message);
            if (t._onOwnerBroadcast is { } hook) await hook(message);
        }
    }

    public TaskExecutionServiceJoinTests()
    {
        _dir = Path.Combine(Path.GetTempPath(), "task_exec_join_tests_" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(_dir);
        var config = new ConfigurationBuilder()
            .AddInMemoryCollection(new Dictionary<string, string?>
            {
                ["DataPath"] = Path.Combine(_dir, "projects.json"),
                ["DefaultProjectsPath"] = Path.Combine(_dir, "homes"),
            })
            .Build();

        var userStore = new UserStore(config, new ClaudeHomeServer.Tests.Helpers.FakeHostEnvironment(), NullLogger<UserStore>.Instance);
        _userStore = userStore;
        var appSettings = new AppSettingsService(config);
        var projectManager = new ProjectManager(config, userStore, appSettings);
        var personas = new PersonaManager(config);
        _personas = personas;
        _tasks = new TaskManager(config, personas: personas);

        var broadcaster = _broadcaster = new TestSessionBroadcaster();

        var pushStore = new PushSubscriptionStore(config);
        var jwt = new JwtService(config, userStore, NullLogger<JwtService>.Instance);
        var push = new PushService(config, pushStore, jwt, NullLogger<PushService>.Instance);
        _notifStore = new NotificationStore(config, NullLogger<NotificationStore>.Instance);
        var notif = new NotificationService(_notifStore, broadcaster, push, personas, projectManager, NullLogger<NotificationService>.Instance);

        var wkStore = new WorkspaceKnowledgeStore(config);
        var knowledge = new KnowledgeService(new Mock<IHttpClientFactory>().Object,
            Microsoft.Extensions.Options.Options.Create(new DifyOptions()), wkStore);
        var notesSvc = new NotesService(projectManager, config, NullLogger<NotesService>.Instance);
        var notesKb = new NotesKnowledgeService(knowledge, notesSvc, userStore, config,
            NullLogger<NotesKnowledgeService>.Instance);

        var sessions = _sessions = CreateSessionManager(config, projectManager, userStore, appSettings, personas, knowledge, notesKb, broadcaster);
        _projects = projectManager;

        _slotBase = Path.Combine(_dir, "slots");
        _reviewPool = new ReviewTreePool(new ClaudeHomeServer.Services.Git.GitService(TestLauncherFactory.Instance),
            (_, _) => _slotBase, (_, p) => { _onSlotCwd?.Invoke(); return p; }, NullLogger<ReviewTreePool>.Instance);
        _sut = new TaskExecutionService(_tasks, sessions, personas, new HookedBroadcaster(broadcaster, this), push, notif,
            NullLogger<TaskExecutionService>.Instance, config, subagentRuns: _subagentRuns, kb: notesKb,
            projects: projectManager, reviewTrees: _reviewPool);
    }

    public void Dispose()
    {
        Helpers.TestFs.DeleteDirectoryResilient(_dir);
    }

    // Построение SessionManager нужно только затем, что конструктор TaskExecutionService
    // подписывается на его событие (sessions.OnSessionMessage +=) — без живого экземпляра
    // упадёт с NRE. Сами сценарии ниже (без персоны-делегата) до SessionManager не достают.
    private static SessionManager CreateSessionManager(IConfiguration config, ProjectManager projectManager,
        UserStore userStore, AppSettingsService appSettings, PersonaManager personas,
        KnowledgeService knowledge, NotesKnowledgeService notesKb, TestSessionBroadcaster broadcaster)
    {
        var llmProviders = new ClaudeHomeServer.Services.Llm.LlmProviderRegistry(config);
        var subPool = new ClaudeSubscriptionPool(config);
        var adapters = new ClaudeHomeServer.Services.Llm.LlmSessionAdapterFactory(
            config, new AgentPromptSourceAdapter(new SkillsService()), new WorkspaceDatasetLookup(new WorkspaceKnowledgeStore(config)), llmProviders, subPool);
        var falCost = new FalCostService(new Mock<IHttpClientFactory>().Object, config);
        var usage = new UsageService(config);
        var jwt = new JwtService(config, userStore, NullLogger<JwtService>.Instance);
        var server = new Mock<Microsoft.AspNetCore.Hosting.Server.IServer>();
        server.Setup(s => s.Features).Returns(new Microsoft.AspNetCore.Http.Features.FeatureCollection());
        var flags = new FeatureFlagService(userStore);
        var notesSvc = new NotesService(projectManager, config, NullLogger<NotesService>.Instance);
        var bindings = new PersonaBindingsService(personas, projectManager, new WorkspaceKnowledgeStore(config),
            knowledge, new SkillsService(), userStore, config, NullLogger<PersonaBindingsService>.Instance, notes: notesSvc, notesKb: notesKb);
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
            s.AddSingleton<global::ClaudeHomeServer.Services.Git.GitService>(new ClaudeHomeServer.Services.Git.GitService(TestLauncherFactory.Instance));
        }).Manager;
    }

    private TaskItem CreateTrackedTask(string ownerId = "user-1")
    {
        var task = _tasks.Create(null, ownerId, new CreateTaskRequest("Проверка join-а"));
        _tasks.MarkClaudeStarted(task.Id, "sess-1", DateTime.UtcNow);
        return _tasks.GetById(task.Id)!;
    }

    // ─── (е) волна 6: гонка двух конкурентных ExecuteAsync одной задачи ─────

    // Guard «одна живая сессия на задачу» в ExecuteAsync читает LinkedSessionId ДО того, как
    // CreateAsync/MarkClaudeStarted успеют его выставить — окно в секунды на подъём CLI-процесса.
    // Живая приёмка волны 5: первый вызов tasks_run_executor иногда «падал», координатор
    // ретраил — и раньше второй конкурентный вызов проскакивал мимо гарда в это окно, поднимая
    // ВТОРОГО исполнителя на ту же задачу (следствие — задвоенный доклад TryDeliverCompletionAsync,
    // т.к. оба исполнителя её закрывают). In-memory claim (_launching) закрывает окно на входе
    // метода: второй конкурентный вызов получает явный отказ вместо гонки.
    [Fact]
    public async Task ExecuteAsync_ДваКонкурентныхВызоваОднойЗадачи_ЗапускаетРовноОдногоИсполнителя()
    {
        var user = _userStore.Add("race-owner", "password123", "user");
        var task = _tasks.Create(null, user.Id, new CreateTaskRequest("Гонка запуска исполнителя"));

        var call1 = InvokeExecuteAsyncSafe(task);
        var call2 = InvokeExecuteAsyncSafe(task);
        var results = await Task.WhenAll(call1, call2);

        results.Count(r => r.Ok).Should().Be(1, "исполнитель должен запуститься ровно один раз");
        var failure = results.SingleOrDefault(r => !r.Ok);
        failure.Error.Should().NotBeNull("второй конкурентный вызов обязан получить явный отказ");
        failure.Error.Should().ContainAny("уже запускается", "уже работает сессия");
    }

    // ─── Актор хода исполнителя (S2a-1, критерий c1) ─────

    [Fact]
    public async Task ExecuteAsync_ЗапущенВладельцем_АкторомХодаИсполнителяСтановитсяВладелец()
    {
        var user = _userStore.Add("actor-owner", "password123", "user");
        var task = _tasks.Create(null, user.Id, new CreateTaskRequest("Актор исполнителя"));

        await _sut.ExecuteAsync(task, auto: false, null, actorUserId: user.Id);

        var sessionId = _tasks.GetById(task.Id)!.LinkedSessionId!;
        _sessions.GetTurnActor(sessionId, user.Id).Should().Be(user.Id);
    }

    [Fact]
    public async Task ExecuteAsync_АвтозапускБезИнициатора_АкторНеизвестен()
    {
        var user = _userStore.Add("actor-auto", "password123", "user");
        var task = _tasks.Create(null, user.Id, new CreateTaskRequest("Автозапуск"));

        await _sut.ExecuteAsync(task, auto: true);

        var sessionId = _tasks.GetById(task.Id)!.LinkedSessionId!;
        _sessions.GetTurnActor(sessionId, user.Id).Should().BeNull("инициатор неизвестен — fail-closed");
    }

    // ─── Запустивший записывается только после принятого запуска ─────

    [Fact]
    public async Task ExecuteAsync_ОтказПоУжеРаботающейСессии_ЗапустившийОстаётсяПрежним()
    {
        var user = _userStore.Add("launcher-owner", "password123", "user");
        var task = _tasks.Create(null, user.Id, new CreateTaskRequest("Запуск из чата A"));
        await _sut.ExecuteAsync(task, auto: false, new ExecutorLauncher("chat-a", "persona-a"));

        var fromB = async () => await _sut.ExecuteAsync(_tasks.GetById(task.Id)!, auto: false,
            new ExecutorLauncher("chat-b", "persona-b"));
        var fromUi = async () => await _sut.ExecuteAsync(_tasks.GetById(task.Id)!, auto: false,
            new ExecutorLauncher(null, null));

        await fromB.Should().ThrowAsync<InvalidOperationException>().WithMessage("*уже работает сессия*");
        await fromUi.Should().ThrowAsync<InvalidOperationException>();
        var after = _tasks.GetById(task.Id)!;
        after.ExecutorLaunchedBySessionId.Should().Be("chat-a", "отказ не перехватывает доклад, кнопка UI поле не затирает");
        after.ExecutorLaunchedByPersonaId.Should().Be("persona-a");
    }

    [Fact]
    public async Task ExecuteAsync_УспешныйПовторныйЗапуск_ОбновляетЗапустившего_КнопкаUIСбрасывает()
    {
        var user = _userStore.Add("relaunch-owner", "password123", "user");
        var task = _tasks.Create(null, user.Id, new CreateTaskRequest("Перезапуск"));
        _tasks.Update(task.Id, new UpdateTaskRequest(ExecutorLaunchedBySessionId: "chat-a",
            ExecutorLaunchedByPersonaId: "persona-a"));

        await _sut.ExecuteAsync(_tasks.GetById(task.Id)!, auto: false, new ExecutorLauncher("chat-c", "persona-c"));
        _tasks.GetById(task.Id)!.ExecutorLaunchedBySessionId.Should().Be("chat-c");

        var second = _tasks.Create(null, user.Id, new CreateTaskRequest("Запуск человеком"));
        _tasks.Update(second.Id, new UpdateTaskRequest(ExecutorLaunchedBySessionId: "chat-a"));
        await _sut.ExecuteAsync(_tasks.GetById(second.Id)!, auto: false, new ExecutorLauncher(null, null));
        _tasks.GetById(second.Id)!.ExecutorLaunchedBySessionId.Should().BeNullOrEmpty("человек без чата — адресат прежний, поле пусто");
    }

    private async Task<(bool Ok, string? Error)> InvokeExecuteAsyncSafe(TaskItem task)
    {
        try
        {
            await _sut.ExecuteAsync(task, auto: false);
            return (true, null);
        }
        catch (InvalidOperationException ex)
        {
            return (false, ex.Message);
        }
    }

    private async Task<int> CountNotificationsAsync(string ownerId) =>
        (await _notifStore.GetListAsync(ownerId)).Count;

    // ─── Остановка исполнителя: терминальный отказ хода не должен молчать ──────

    // Прод-инцидент 04.08.2026: ходы исполнителя падали с 401, задача осталась «в работе»,
    // уведомлений — ноль. CLI отдаёт такой отказ формально успешным ходом (subtype=success,
    // api_error_status пуст), а текст приезжает отдельным ErrorMessage перед result.
    [Fact]
    public async Task OnSessionMessage_ХодУпалНаАвторизации_СтавитПометкуИУведомляет()
    {
        var task = CreateTrackedTask();
        var session = new Session { Id = "sess-1" };

        await _sut.OnSessionMessageAsync(session, new ErrorMessage(
            "Failed to authenticate. API Error: 401 invalid access token or token expired",
            ExpectResultFollows: true));
        await _sut.OnSessionMessageAsync(session, Result("success"));

        var after = _tasks.GetById(task.Id)!;
        after.ExecutorStopReason.Should().Be(ExecutorStopClassifier.AuthFailedReason);
        after.ExecutorStoppedAt.Should().NotBeNull();
        after.ClaudeResult.Should().Be("error", "формально успешный ход исполнителя на самом деле не состоялся");
        (await CountNotificationsAsync(task.OwnerId!)).Should()
            .Be(1, "владелец обязан узнать об остановке ровно одним уведомлением");
    }

    // Рабочая ошибка хода — прежнее поведение: пометки «исполнитель встал» нет,
    // уведомление обычное («Не смог выполнить задачу»)
    [Fact]
    public async Task OnSessionMessage_ОбычныйПровалХода_БезПометкиОстановки()
    {
        var task = CreateTrackedTask();
        var session = new Session { Id = "sess-1" };

        await _sut.OnSessionMessageAsync(session, new ErrorMessage("Bash command failed with exit code 1"));
        await _sut.OnSessionMessageAsync(session, Result("error"));

        var after = _tasks.GetById(task.Id)!;
        after.ExecutorStopReason.Should().BeNull();
        after.ExecutorStoppedAt.Should().BeNull();
        after.ClaudeResult.Should().Be("error");
        (await CountNotificationsAsync(task.OwnerId!)).Should().Be(1);
    }

    // Человек починил доступ и перезапустил исполнителя — пометка обязана сняться,
    // иначе задача навсегда «остановлена» даже после успешного перезапуска
    [Fact]
    public async Task OnSessionMessage_ПовторныйЗапускПослеОстановки_СниметПометку()
    {
        var task = CreateTrackedTask();
        var session = new Session { Id = "sess-1" };
        await _sut.OnSessionMessageAsync(session, new ErrorMessage("API Error: 401 Unauthorized"));
        await _sut.OnSessionMessageAsync(session, Result("success"));
        _tasks.GetById(task.Id)!.ExecutorStopReason.Should().NotBeNull();

        _tasks.MarkClaudeStarted(task.Id, "sess-2", DateTime.UtcNow);

        var after = _tasks.GetById(task.Id)!;
        after.ExecutorStopReason.Should().BeNull();
        after.ExecutorStoppedAt.Should().BeNull();
    }

    // Текст ошибки относится к ЗАВЕРШИВШЕМУСЯ ходу: следующий ход той же сессии не должен
    // унаследовать чужие маркеры (иначе один 401 помечал бы остановкой все дальнейшие ходы)
    [Fact]
    public async Task OnSessionMessage_СледующийХодПослеОшибки_НеНаследуетЕёТекст()
    {
        var task = CreateTrackedTask();
        var session = new Session { Id = "sess-1" };
        await _sut.OnSessionMessageAsync(session, new ErrorMessage("API Error: 401 Unauthorized"));
        await _sut.OnSessionMessageAsync(session, Result("success"));

        // Перезапуск: задача снова ждёт result, ход прошёл чисто
        _tasks.MarkClaudeStarted(task.Id, "sess-1", DateTime.UtcNow);
        await _sut.OnSessionMessageAsync(session, Result("success"));

        var after = _tasks.GetById(task.Id)!;
        after.ExecutorStopReason.Should().BeNull();
        after.ClaudeResult.Should().Be("success");
    }

    private static ResultMessage Result(string subtype) =>
        new(subtype, DurationMs: 10, NumTurns: 1, Usage: null, TotalCostUsd: null);

    // ─── (а) порядок R → D ────────────────────────────────────────────────────

    [Fact]
    public async Task TryDeliverCompletionAsync_RПотомD_ДоставляетТолькоПослеD()
    {
        var task = CreateTrackedTask();

        // R: ход завершился успешно
        _tasks.MarkClaudeResult(task.Id, "success");
        await _sut.TryDeliverCompletionAsync(_tasks.GetById(task.Id)!);

        _tasks.GetById(task.Id)!.CompletionDelivered.Should().BeFalse("D ещё не пришёл — доставка не должна произойти");
        (await CountNotificationsAsync(task.OwnerId!)).Should().Be(0);

        // D: tasks_complete перевёл статус в Done (напрямую полем — событийный путь
        // TaskManager.TaskCompleted проверяется отдельно в TaskManagerTests)
        task.Status = TaskItemStatus.Done;
        await _sut.TryDeliverCompletionAsync(task);

        task.CompletionDelivered.Should().BeTrue();
        (await CountNotificationsAsync(task.OwnerId!)).Should().Be(1);
    }

    // ─── гашение процесса исполнителя закрытой задачи (инцидент 13.10) ───────

    private async Task<(TaskItem Task, Mock<ClaudeHomeServer.Services.Llm.ILlmSessionAdapter> Adapter)>
        CreateExecutorWithBgProcessAsync(SessionStatus status)
    {
        var user = _userStore.Add("exec-" + Guid.NewGuid().ToString("N")[..6], "password123", "user");
        var dir = Path.Combine(_dir, "proj_" + Guid.NewGuid().ToString("N")[..6]);
        Directory.CreateDirectory(dir);
        var project = _projects.Create("P", dir, user.Id, user.Username);
        var session = await _sessions.CreateAsync(project.Id, ClaudeMode.Auto);
        session.TaskExecution = true;
        session.Status = status;
        var task = _tasks.Create(null, user.Id, new CreateTaskRequest("Исполнитель с фоном"));
        _tasks.MarkClaudeStarted(task.Id, session.Id, DateTime.UtcNow);
        session.TaskId = task.Id;

        var adapter = new Mock<ClaudeHomeServer.Services.Llm.ILlmSessionAdapter>();
        adapter.SetupGet(a => a.Info).Returns(session);
        adapter.SetupGet(a => a.HasLiveTurn).Returns(true);
        adapter.SetupGet(a => a.HasPendingBg).Returns(true); // фоновая команда ещё жива
        adapter.Setup(a => a.DisposeAsync()).Returns(ValueTask.CompletedTask);
        var sessionsField = typeof(SessionManager).GetProperty("_sessions",
            System.Reflection.BindingFlags.NonPublic | System.Reflection.BindingFlags.Instance)!;
        var entry = ((System.Collections.IDictionary)sessionsField.GetValue(_sessions)!)[session.Id]!;
        entry.GetType().GetField("Process")!.SetValue(entry, adapter.Object);
        return (_tasks.GetById(task.Id)!, adapter);
    }

    [Fact]
    public async Task TryDeliverCompletionAsync_RИD_ГасидПроцессИсполнителяСФоном()
    {
        var (task, adapter) = await CreateExecutorWithBgProcessAsync(SessionStatus.Active);
        _tasks.MarkClaudeResult(task.Id, "success");
        task = _tasks.GetById(task.Id)!;
        task.Status = TaskItemStatus.Done;

        await _sut.TryDeliverCompletionAsync(task);

        adapter.Verify(a => a.DisposeAsync(), Times.Once);
        task.ExecutorStoppedAt.Should().BeNull("задача закрыта штатно — это не «остановлен»");
    }

    [Fact]
    public async Task TryDeliverCompletionAsync_DБезR_ПроцессНеГасится()
    {
        // Done пришёл раньше конца хода: сигнала R нет — доставки нет, процесс жив
        var (task, adapter) = await CreateExecutorWithBgProcessAsync(SessionStatus.Working);
        task.Status = TaskItemStatus.Done;

        await _sut.TryDeliverCompletionAsync(task);

        adapter.Verify(a => a.DisposeAsync(), Times.Never);
    }

    // ─── (б) порядок D → R ────────────────────────────────────────────────────

    [Fact]
    public async Task TryDeliverCompletionAsync_DПотомR_ДоставляетТолькоПослеR()
    {
        var task = CreateTrackedTask();

        // D: статус переведён в Done раньше, чем пришёл result хода
        task.Status = TaskItemStatus.Done;
        await _sut.TryDeliverCompletionAsync(task);

        task.CompletionDelivered.Should().BeFalse("R ещё не пришёл — доставка не должна произойти");
        (await CountNotificationsAsync(task.OwnerId!)).Should().Be(0);

        // R: ход завершился успешно
        _tasks.MarkClaudeResult(task.Id, "success");
        await _sut.TryDeliverCompletionAsync(_tasks.GetById(task.Id)!);

        _tasks.GetById(task.Id)!.CompletionDelivered.Should().BeTrue();
        (await CountNotificationsAsync(task.OwnerId!)).Should().Be(1);
    }

    // ─── (в) идемпотентность: двойной триггер → один доклад ─────────────────

    [Fact]
    public async Task TryDeliverCompletionAsync_ДвойнойТриггерПриОбоихСигналах_ОдинДоклад()
    {
        var task = CreateTrackedTask();
        _tasks.MarkClaudeResult(task.Id, "success");
        task.Status = TaskItemStatus.Done;
        task = _tasks.GetById(task.Id)!;

        // Оба сигнала уже на месте — гонка R и D сходится к двум почти одновременным
        // вызовам одного и того же join-метода
        await Task.WhenAll(
            _sut.TryDeliverCompletionAsync(task),
            _sut.TryDeliverCompletionAsync(task));

        task.CompletionDelivered.Should().BeTrue();
        (await CountNotificationsAsync(task.OwnerId!)).Should().Be(1, "CAS должен пропустить второй вызов");
    }

    [Fact]
    public async Task TryDeliverCompletionAsync_ПовторныйВызовПослеДоставки_НеШлётПовторно()
    {
        var task = CreateTrackedTask();
        _tasks.MarkClaudeResult(task.Id, "success");
        task.Status = TaskItemStatus.Done;

        await _sut.TryDeliverCompletionAsync(task);
        await _sut.TryDeliverCompletionAsync(task); // напр. повторный ResultMessage/PUT

        (await CountNotificationsAsync(task.OwnerId!)).Should().Be(1);
    }

    // Блокер финального ревью a0514eeeb: в многоходовой задаче ClaudeResult не сбрасывается.
    // Ход 1 кончается без закрытия (R → ClaudeResult="success"), ход 2 (напоминание/chats_send)
    // зовёт tasks_complete посреди хода (D, статус Working): доставка проходит, но
    // StopClosedExecutorProcess отказывает по Working. Повторный R хода 2 раньше уходил в
    // «уже доставлено» и процесс не гасил — инцидент 13.10 для задач с напоминанием/доработкой.
    [Fact]
    public async Task OnSessionMessageAsync_ПовторныйRПослеДоставкиПоD_ГаситПроцессРовноОдинРаз()
    {
        // Ход 2 идёт (статус Working), фоновая работа жива
        var (task, adapter) = await CreateExecutorWithBgProcessAsync(SessionStatus.Working);

        // Ход 1: R пришёл, задача ещё не Done — ClaudeResult="success", доставки не было
        _tasks.MarkClaudeResult(task.Id, "success");
        var afterTurn1 = _tasks.GetById(task.Id)!;
        afterTurn1.CompletionDelivered.Should().BeFalse("ход 1 не закрыл задачу — доставки ещё не было");
        adapter.Verify(a => a.DisposeAsync(), Times.Never, "ход 1 не гасит: задача не Done");

        // Ход 2: D посреди хода (статус Working) — доставка прошла, процесс не снят (Working)
        afterTurn1.Status = TaskItemStatus.Done;
        await _sut.TryDeliverCompletionAsync(afterTurn1);
        _tasks.GetById(task.Id)!.CompletionDelivered.Should().BeTrue("D + R из прошлого хода — доставка прошла");
        adapter.Verify(a => a.DisposeAsync(), Times.Never, "статус Working — StopClosedExecutorProcess отказал, процесс ещё жив");

        // Ход 2 кончается: повторный R. Статус уже не Working (конец хода) — процесс гасит.
        // ClaudeResult сбрасываем: ход 2 — новый запуск (MarkClaudeStarted), ждём его R;
        // сессия — та же, что в SessionManager (GetById возвращает ту же ссылку, entry.Info).
        _tasks.MarkClaudeResult(task.Id, null!);
        var session = _sessions.GetById(task.LinkedSessionId!)!;
        session.Status = SessionStatus.Active;
        await _sut.OnSessionMessageAsync(session, Result("success"));

        adapter.Verify(a => a.DisposeAsync(), Times.Once, "повторный R конца хода 2 гасит процесс ровно один раз");
        _tasks.GetById(task.Id)!.CompletionDelivered.Should().BeTrue();
    }

    // ─── (г) провал хода: L0 «не выполнена», доклад Z не шлётся ─────────────

    [Fact]
    public async Task OnSessionMessageAsync_ПровалХода_ШлётL0НоНеЗапускаетJoin()
    {
        var task = CreateTrackedTask();
        var session = new Session { Id = "sess-1", OwnerId = task.OwnerId };

        await _sut.OnSessionMessageAsync(session, new ResultMessage("error", DurationMs: 100, NumTurns: 1, Usage: null, TotalCostUsd: null));

        var updated = _tasks.GetById(task.Id)!;
        updated.ClaudeResult.Should().Be("error");
        updated.CompletionDelivered.Should().BeFalse("провал хода не должен запускать join/доклад Z");

        var items = await _notifStore.GetListAsync(task.OwnerId!);
        items.Should().ContainSingle();
        items[0].Title.Should().Be("Не смог выполнить задачу");
    }

    [Fact]
    public async Task OnSessionMessageAsync_УспешныйХодНоЕщёНеDone_НичегоНеШлёт()
    {
        // Промежуточный успешный ход многошаговой задачи — Status ещё InProgress,
        // D не пришёл: join гейтит доставку, спама «завершил работу» быть не должно
        var task = CreateTrackedTask();
        var session = new Session { Id = "sess-1", OwnerId = task.OwnerId };

        await _sut.OnSessionMessageAsync(session, new ResultMessage("success", DurationMs: 100, NumTurns: 1, Usage: null, TotalCostUsd: null));

        _tasks.GetById(task.Id)!.CompletionDelivered.Should().BeFalse();
        (await CountNotificationsAsync(task.OwnerId!)).Should().Be(0);
    }

    // ─── «Стоп» оборвал сабагентов: отметка не переживает прерванный ход ──────
    // Случай 2026-10-01: «Стоп» оборвал двух scout'ов (паспорта Truncated, FinishedBy =
    // interrupted), прерванный ход result не дал, и отметка «сабагент оборван» съела итог
    // следующего успешного хода — ClaudeResult не встал, доклад постановщику не ушёл никогда.
    [Fact]
    public async Task OnSessionMessageAsync_ОбрывСабагентовСтопомВПрошломХоде_ДокладУходит()
    {
        var task = CreateTrackedTask();
        var session = new Session { Id = "sess-1", OwnerId = task.OwnerId };

        // Ход 1: «Стоп» — паспорта оборванных агентов пришли, result нет
        _subagentRuns.Record(InterruptedPassport("scout-1"));
        _subagentRuns.Record(InterruptedPassport("scout-2"));
        await _sut.MarkStoppedByUserAsync("sess-1");

        // Ход 2: исполнитель доделал и закрыл задачу (D), затем штатный result (R)
        await _sut.ResumeAfterUserStopAsync("sess-1");
        var tracked = _tasks.GetById(task.Id)!;
        tracked.Status = TaskItemStatus.Done;
        await _sut.OnSessionMessageAsync(session, Result("success"));

        var after = _tasks.GetById(task.Id)!;
        after.ClaudeResult.Should().Be("success", "обрыв «Стопом» прошлого хода не делает этот ход оборванным");
        after.CompletionDelivered.Should().BeTrue();
        (await CountNotificationsAsync(task.OwnerId!)).Should().Be(1);
    }

    private static SubagentRunPassport InterruptedPassport(string agentId) =>
        new(AgentId: agentId, AgentType: "scout", Description: "Разведка", SessionId: "sess-1",
            ToolUseId: "toolu_" + agentId, StartedAt: DateTime.UtcNow.AddSeconds(-60),
            LastActivityAt: DateTime.UtcNow, DurationSeconds: 60, ToolUses: 3,
            AssistantMessages: 4, Prompts: 1, ContextTokens: 20_000, OutputTokens: 500,
            LastStopReason: "tool_use", Truncated: true, LastTool: "Grep", Model: "claude-opus-5",
            TranscriptBytes: 1024, NudgeAttempts: 0, Partial: false, FinishedBy: "interrupted",
            RecordedAt: DateTime.UtcNow);

    // ─── (д) дедупликация: о факте завершения — ровно одно уведомление ──────
    // Постановщик-персона и владелец задачи — всегда один человек (персоны per-owner,
    // обе отправки идут в task.OwnerId), поэтому «Завершил работу над задачей» +
    // «Делегированная задача выполнена» были двумя тостами об одном факте.

    private Persona CreatePersona(string ownerId, string name) =>
        _personas.Create(ownerId, name, role: "Тимлид", description: null, systemPrompt: null,
            model: null, effort: null, scope: PersonaScope.Global, projectId: null,
            color: null, greeting: null, memoryEnabled: false);

    [Fact]
    public async Task TryDeliverCompletionAsync_ДелегированнаяЗадача_ОдноУведомлениеПостановщика()
    {
        // SourceSessionId не задаём: доклад модели Z тут неприменим (ShouldReportToDelegator),
        // проверяем именно состав тостов
        var task = CreateTrackedTask();
        var delegator = CreatePersona(task.OwnerId!, "Постановщик");
        task.CreatedByPersonaId = delegator.Id;
        _tasks.MarkClaudeResult(task.Id, "success");
        task.Status = TaskItemStatus.Done;

        await _sut.TryDeliverCompletionAsync(task);

        var items = await _notifStore.GetListAsync(task.OwnerId!);
        items.Should().ContainSingle("о факте завершения приходит одно уведомление");
        items[0].Title.Should().Be("Делегированная задача выполнена");
        items[0].Tag.Should().Be("Постановщик");
    }

    [Fact]
    public async Task TryDeliverCompletionAsync_ПостановщикСовпадаетСИсполнителем_ОбычноеУведомление()
    {
        // Персона поставила задачу сама себе — делегирования нет, работает обычный тост
        var task = CreateTrackedTask();
        var persona = CreatePersona(task.OwnerId!, "Исполнитель");
        task.CreatedByPersonaId = persona.Id;
        task.PersonaId = persona.Id;
        _tasks.MarkClaudeResult(task.Id, "success");
        task.Status = TaskItemStatus.Done;

        await _sut.TryDeliverCompletionAsync(task);

        var items = await _notifStore.GetListAsync(task.OwnerId!);
        items.Should().ContainSingle();
        items[0].Title.Should().Be("Завершил работу над задачей");
    }

    [Fact]
    public async Task TryDeliverCompletionAsync_ПостановщикУдалён_ФолбэкНаОбычноеУведомление()
    {
        // Персона-постановщик удалена (или чужая) — без фолбэка юзер не узнал бы о завершении
        var task = CreateTrackedTask();
        task.CreatedByPersonaId = Guid.NewGuid().ToString();
        _tasks.MarkClaudeResult(task.Id, "success");
        task.Status = TaskItemStatus.Done;

        await _sut.TryDeliverCompletionAsync(task);

        var items = await _notifStore.GetListAsync(task.OwnerId!);
        items.Should().ContainSingle();
        items[0].Title.Should().Be("Завершил работу над задачей");
    }

    [Fact]
    public async Task OnSessionMessageAsync_ПровалДелегированной_ОдноУведомлениеСоСсылкойНаЗадачу()
    {
        var task = CreateTrackedTask();
        var delegator = CreatePersona(task.OwnerId!, "Постановщик");
        task.CreatedByPersonaId = delegator.Id;
        var session = new Session { Id = "sess-1", OwnerId = task.OwnerId };

        await _sut.OnSessionMessageAsync(session, new ResultMessage("error", DurationMs: 100, NumTurns: 1, Usage: null, TotalCostUsd: null));

        var items = await _notifStore.GetListAsync(task.OwnerId!);
        items.Should().ContainSingle("уведомление о провале тоже одно");
        items[0].Title.Should().Be("Делегированная задача не выполнена");
        items[0].Url.Should().Be(TaskUrl.Of(_tasks.GetById(task.Id)!),
            "доклада в исходном чате нет — разбираться идём в карточку задачи");
    }

    // ─── (е2) прод 2026-08-02 (находка Веры): дубль доклада после перезапуска исполнения ──
    // Координатор перезапустил уже доставленную под-задачу в ответ на разблокировку карточки
    // остановки — запуски разнесены во времени, _launching (TOCTOU-гард гонки) тут ни при чём.

    [Fact]
    public async Task ExecuteAsync_ДокладУжеДоставлен_ОтказДажеЕслиСтатусПереоткрыт()
    {
        var user = _userStore.Add("relaunch-owner", "password123", "user");
        var task = _tasks.Create(null, user.Id, new CreateTaskRequest("Перезапуск после доклада"));
        _tasks.MarkClaudeStarted(task.Id, "sess-1", DateTime.UtcNow);
        _tasks.MarkClaudeResult(task.Id, "success");
        var tracked = _tasks.GetById(task.Id)!;
        tracked.Status = TaskItemStatus.Done;
        await _sut.TryDeliverCompletionAsync(tracked);
        tracked.CompletionDelivered.Should().BeTrue();

        // Гипотетический путь реопена (Status переведён обратно) — гард по CompletionDelivered
        // обязан блокировать перезапуск независимо от Status, а не только пока он Done
        tracked.Status = TaskItemStatus.InProgress;

        var act = async () => await _sut.ExecuteAsync(tracked, auto: true);
        await act.Should().ThrowAsync<InvalidOperationException>()
            .WithMessage("*доклад*доставлен*");
    }

    // Расследование 88444536: штатное переоткрытие через Update снимает флаг вместе со
    // статусом — доработка принятой карточки получает новый цикл. Гард выше держит только
    // переоткрытие «в обход» Update (прямая смена Status, тест рядом), а не штатное.
    [Fact]
    public async Task ExecuteAsync_ПереоткрытаяЧерезUpdateЗадача_ПерезапускРазрешён()
    {
        var user = _userStore.Add("reopen-owner", "password123", "user");
        var task = _tasks.Create(null, user.Id, new CreateTaskRequest("Доработка после переоткрытия"));
        _tasks.MarkClaudeStarted(task.Id, "sess-1", DateTime.UtcNow);
        _tasks.MarkClaudeResult(task.Id, "success");
        var tracked = _tasks.GetById(task.Id)!;
        tracked.Status = TaskItemStatus.Done;
        await _sut.TryDeliverCompletionAsync(tracked);
        tracked.CompletionDelivered.Should().BeTrue();

        _tasks.Update(task.Id, new UpdateTaskRequest(Status: TaskItemStatus.InProgress));
        var act = async () => await _sut.ExecuteAsync(_tasks.GetById(task.Id)!, auto: false);
        await act.Should().NotThrowAsync("доклад закрытого цикла снят вместе со статусом — карточка исполняется снова");
    }

    // Ф2 (c4): отложенная реакция — атрибут закрытого цикла, как CompletionDelivered:
    // штатное переоткрытие из Done снимает пометку вместе с ней.
    [Fact]
    public void Update_ПереоткрытиеDone_СнимаетПометкуОтложеннойРеакции()
    {
        var user = _userStore.Add("reopen-pending-owner", "password123", "user");
        var task = _tasks.Create(null, user.Id, new CreateTaskRequest("Доклад за паузу"));
        _tasks.MarkReportReactionPending(task.Id, "feature_paused");
        task.Status = TaskItemStatus.Done;
        _tasks.GetById(task.Id)!.ReportReactionPendingAt.Should().NotBeNull("предусловие: пометка стоит");

        _tasks.Update(task.Id, new UpdateTaskRequest(Status: TaskItemStatus.InProgress));

        var reopened = _tasks.GetById(task.Id)!;
        reopened.ReportReactionPendingAt.Should().BeNull("пометка снята вместе с закрытым циклом");
        reopened.ReportReactionPendingReason.Should().BeNull();
    }

    [Fact]
    public async Task TryDeliverCompletionAsync_ПерезапускПослеДоставки_НеШлётВторойДоклад()
    {
        var task = CreateTrackedTask();
        _tasks.MarkClaudeResult(task.Id, "success");
        task.Status = TaskItemStatus.Done;
        await _sut.TryDeliverCompletionAsync(task);
        task.CompletionDelivered.Should().BeTrue();

        // Перезапуск исполнения той же задачи (новая сессия): MarkClaudeStarted сбрасывает
        // ClaudeResult (новая попытка), но CompletionDelivered трогать не должен
        _tasks.MarkClaudeStarted(task.Id, "sess-2", DateTime.UtcNow);
        var relaunched = _tasks.GetById(task.Id)!;
        relaunched.ClaudeResult.Should().BeNull();
        relaunched.CompletionDelivered.Should().BeTrue("доклад уже доставлен — перезапуск не должен это забыть");

        // Запоздавшие R/D-сигналы (исходной или новой попытки) не должны породить второй доклад
        _tasks.MarkClaudeResult(relaunched.Id, "success");
        relaunched.Status = TaskItemStatus.Done;
        await _sut.TryDeliverCompletionAsync(relaunched);

        (await CountNotificationsAsync(task.OwnerId!)).Should().Be(1,
            "доклад по задаче — один раз, даже после перезапуска исполнения");
    }

    [Fact]
    public async Task OnSessionMessageAsync_УспешныйХодИУжеDone_ДоставляетСразу()
    {
        // D пришёл раньше R (tasks_complete отработал внутри хода до его физического конца).
        // Статус выставлен напрямую полем — TaskManager.Update поднял бы TaskCompleted и
        // спровоцировал фоновую доставку (Task.Run) параллельно этому тесту, что сделало бы
        // проверку count==1 недетерминированной (событийный путь — отдельно в TaskManagerTests).
        var task = CreateTrackedTask();
        task.Status = TaskItemStatus.Done;
        var session = new Session { Id = "sess-1", OwnerId = task.OwnerId };

        await _sut.OnSessionMessageAsync(session, new ResultMessage("success", DurationMs: 100, NumTurns: 1, Usage: null, TotalCostUsd: null));

        _tasks.GetById(task.Id)!.CompletionDelivered.Should().BeTrue();
        (await CountNotificationsAsync(task.OwnerId!)).Should().Be(1);
    }

    // Д3 регресса 2026-09-27: «Стоп» у исполнителя задачи — прерванный ход result не шлёт,
    // ClaudeResult не вставал, и задача висела «в работе» (плашка «Агент собирает» вечно running).
    [Fact]
    public async Task СтопЧеловека_ПомечаетОстановкуИсполнителя_БезУведомления()
    {
        var task = CreateTrackedTask();

        var stopped = await _sut.MarkStoppedByUserAsync("sess-1");

        stopped.Should().NotBeNull();
        var fresh = _tasks.GetById(task.Id)!;
        fresh.ExecutorStoppedAt.Should().NotBeNull();
        fresh.ExecutorStopReason.Should().Be(ExecutorStopClassifier.InterruptedByUserReason);
        fresh.Status.Should().NotBe(TaskItemStatus.Done, "статус пометка не трогает");
        _broadcaster.Owner.Select(m => m.Message).OfType<TaskChangedMessage>().Should().Contain(tc => tc.Task.Id == task.Id,
            "стор задач на фронте живёт по task_changed");
        (await CountNotificationsAsync(task.OwnerId!)).Should().Be(0, "остановил сам человек — он в курсе");
    }

    [Fact]
    public async Task СтопЧеловека_ВЧужойСессии_ЗадачуНеТрогает()
    {
        var task = CreateTrackedTask();

        (await _sut.MarkStoppedByUserAsync("sess-other")).Should().BeNull();
        _tasks.GetById(task.Id)!.ExecutorStoppedAt.Should().BeNull();
    }

    // Продолжение в чате исполнителя после «Стоп»: новый ход снимает пометку interrupted_by_user,
    // иначе задача не считалась бы живой (HasLiveDelegatedTask) при идущей работе.
    [Fact]
    public async Task СтартХодаПослеСтопа_СнимаетПометкуОстановки()
    {
        var task = CreateTrackedTask();
        await _sut.MarkStoppedByUserAsync("sess-1");

        await _sut.ResumeAfterUserStopAsync("sess-1");

        var fresh = _tasks.GetById(task.Id)!;
        fresh.ExecutorStoppedAt.Should().BeNull();
        fresh.ExecutorStopReason.Should().BeNull();
        _broadcaster.Owner.Select(m => m.Message).OfType<TaskChangedMessage>()
            .Count(tc => tc.Task.Id == task.Id).Should().Be(2, "и остановка, и продолжение уходят task_changed");
    }

    [Fact]
    public async Task СтартХода_ТерминальнуюОстановкуНеСнимает()
    {
        var task = CreateTrackedTask();
        _tasks.MarkExecutorStopped(task.Id, DateTime.UtcNow, ExecutorStopClassifier.AuthFailedReason);

        await _sut.ResumeAfterUserStopAsync("sess-1");

        var fresh = _tasks.GetById(task.Id)!;
        fresh.ExecutorStoppedAt.Should().NotBeNull("401 снимает только перезапуск исполнителя");
        fresh.ExecutorStopReason.Should().Be(ExecutorStopClassifier.AuthFailedReason);
    }

    // ─── Слот ревью: аренда освобождается на каждом пути выхода ─────

    // ─── Дерево задачи не подключилось: абзац в постановке, а не молчание ─────

    [Fact]
    public void ДеревоНеПодключилось_НоЧислитсяВСписке_АбзацПроTree()
    {
        var text = TaskExecutionService.BuildDetachedTreeSection("/srv/wt/task-1", listed: true);

        text.Should().Contain("Дерево задачи `/srv/wt/task-1` не подключилось, чат стоит в корне проекта")
            .And.Contain("Свои правки делай в `/srv/wt/task-1`")
            .And.Contain("tree=`/srv/wt/task-1`");
    }

    [Fact]
    public void ДеревоНеНайдено_АбзацБезПодсказкиTreeНаНего()
    {
        var text = TaskExecutionService.BuildDetachedTreeSection("/srv/wt/gone", listed: false);

        text.Should().Contain("не найдено").And.Contain("git worktree list");
        text.Should().NotContain("tree=`/srv/wt/gone`");
    }

    private static string BuildSection(int dirty) => TaskExecutionService.BuildReviewTreeSection(
        new ReviewTreeLease("/slot", "abc1234", Enumerable.Range(1, dirty).Select(i => $"f{i}.cs").ToList()));

    [Fact]
    public void ReviewTreeSection_ЧистоеДерево_НесётКоммитИПравила_БезСпискаПутей()
    {
        var text = BuildSection(0);

        text.Should().Contain("Дерево ревью на коммите `abc1234`");
        text.Should().Contain("не коммить").And.Contain("без `no_build`").And.Contain("на паузе фичи оно остаётся за тобой");
        text.Should().NotContain("не вошли");
    }

    [Fact]
    public void ReviewTreeSection_ПредупреждаетЧтоПриПовторномЗапускеДеревоСбрасывается()
    {
        var text = BuildSection(0);

        text.Should().Contain("берётся свободный слот волны (не обязательно тот же)").And.Contain("незакоммиченные правки прошлых ходов").And.Contain("задача стартует в дереве волны");
    }

    [Fact]
    public void ReviewTreeSection_ГрязныхРовноТридцать_БезХвостаЕщё()
    {
        var text = BuildSection(30);

        text.Should().Contain("- f30.cs").And.Contain("не вошли").And.NotContain("…ещё");
    }

    [Fact]
    public void ReviewTreeSection_ГрязныхТридцатьОдин_ОбрезаетсяДоТридцатиСХвостомЕщёОдин()
    {
        var text = BuildSection(31);

        text.Should().Contain("- f30.cs").And.NotContain("f31.cs").And.Contain("…ещё 1");
    }

    private async Task<(string Wave, Project Project)> MkRepoWithWaveAsync()
    {
        var repo = Path.Combine(_dir, "repo");
        var wave = Path.Combine(_dir, "wave");
        Directory.CreateDirectory(repo);
        var git = new ClaudeHomeServer.Services.Git.GitService(TestLauncherFactory.Instance);
        await git.InitAsync(null, repo);
        await RawGit(repo, "config", "user.email", "test@test");
        await RawGit(repo, "config", "user.name", "Тест");
        await File.WriteAllTextAsync(Path.Combine(repo, "a.txt"), "один\n");
        await git.StageAllAsync(null, repo);
        await git.CommitAsync(null, repo, "начальный коммит");
        await git.WorktreeAddAsync(null, repo, wave, "feat/wave");
        return (wave, new Project { Name = "Demo", RootPath = repo });
    }

    private static async Task RawGit(string root, params string[] args)
    {
        var psi = new System.Diagnostics.ProcessStartInfo("git")
        {
            WorkingDirectory = root, UseShellExecute = false,
            RedirectStandardOutput = true, RedirectStandardError = true,
        };
        foreach (var a in args) psi.ArgumentList.Add(a);
        using var proc = System.Diagnostics.Process.Start(psi)!;
        await proc.WaitForExitAsync();
    }

    // Занимает оба слота волны двумя задачами и проверяет, что третья не получает слот
    private async Task<(string A, string B, Func<Task<ReviewTreeLease?>> TryThird)> FillSlotsAsync()
    {
        var (wave, project) = await MkRepoWithWaveAsync();
        var user = _userStore.Add("rv-owner-" + Guid.NewGuid().ToString("N")[..6], "password123", "user");
        var a = _tasks.Create(null, user.Id, new CreateTaskRequest("Ревью A"));
        var b = _tasks.Create(null, user.Id, new CreateTaskRequest("Ревью B"));
        (await _reviewPool.TryAcquireAsync(user.Id, project, wave, a.Id)).Should().NotBeNull();
        (await _reviewPool.TryAcquireAsync(user.Id, project, wave, b.Id)).Should().NotBeNull();
        (await _reviewPool.TryAcquireAsync(user.Id, project, wave, "третья")).Should().BeNull();
        return (a.Id, b.Id, () => _reviewPool.TryAcquireAsync(user.Id, project, wave, "третья"));
    }

    [Fact]
    [Trait("Category", "Slow")]
    public async Task ReviewTree_УдалениеЗадачи_ОсвобождаетСлот()
    {
        var (a, _, tryThird) = await FillSlotsAsync();

        _tasks.Delete(a);

        (await tryThird()).Should().NotBeNull();
    }

    [Fact]
    [Trait("Category", "Slow")]
    public async Task ReviewTree_ЗавершениеЗадачи_ОсвобождаетСлотНезависимоОтДоставки()
    {
        var (a, _, tryThird) = await FillSlotsAsync();
        // «Уже доставлено»: доставка завершится на CAS, слот к этому моменту обязан быть свободен
        _tasks.TryMarkCompletionDelivered(a);

        _tasks.Update(a, new UpdateTaskRequest(Status: TaskItemStatus.Done));

        (await tryThird()).Should().NotBeNull();
    }

    [Fact]
    [Trait("Category", "Slow")]
    public async Task ReviewTree_СтопЧеловека_ОсвобождаетСлот()
    {
        var (a, _, tryThird) = await FillSlotsAsync();
        _tasks.MarkClaudeStarted(a, "sess-rv", DateTime.UtcNow);

        await _sut.MarkStoppedByUserAsync("sess-rv");

        (await tryThird()).Should().NotBeNull();
    }

    // ─── Слот ревью: запуск исполнителя ─────

    private async Task<(TaskItem Task, Project Project, string Wave, string Sha)> ArrangeReviewLaunchAsync(
        string role, bool withWorktree = true, string? deviceId = null)
    {
        var (wave, project) = await MkRepoWithWaveAsync();
        var user = _userStore.Add("rv-run-" + Guid.NewGuid().ToString("N")[..6], "password123", "user");
        if (deviceId is null) project = _projects.Create("Demo", project.RootPath, user.Id, user.Username);
        else project = _projects.CreateLocal("Demo", project.RootPath, user.Id, deviceId);
        var git = new ClaudeHomeServer.Services.Git.GitService(TestLauncherFactory.Instance);
        var sha = (await git.LocalTipAsync(null, wave, "HEAD"))!;
        var task = _tasks.Create(project.Id, user.Id, new CreateTaskRequest("Ревью волны",
            WorktreePath: withWorktree ? wave : null));
        var epic = _tasks.Create(project.Id, user.Id, new CreateTaskRequest("Эпик фичи"));
        _tasks.Update(epic.Id, new UpdateTaskRequest(Role: TaskRoles.Feature));
        _tasks.Update(task.Id, new UpdateTaskRequest(Role: role, FeatureId: epic.Id));
        return (_tasks.GetById(task.Id)!, project, wave, sha);
    }

    private async Task<string> PromptOfAsync(TaskItem started)
    {
        var history = await _sessions.GetHistoryAsync(_tasks.GetById(started.Id)!.LinkedSessionId!);
        return string.Join("\n", history.OfType<StoredUserMessage>().Select(m => m.Text));
    }

    [Fact]
    [Trait("Category", "Slow")]
    public async Task ReviewTree_ЗапускРевью_ЧатВСлотеАбзацСShaВПостановке()
    {
        var (task, _, wave, sha) = await ArrangeReviewLaunchAsync(TaskRoles.Review);

        await _sut.ExecuteAsync(task, auto: false);

        var session = _sessions.GetById(_tasks.GetById(task.Id)!.LinkedSessionId!)!;
        session.WorktreePath.Should().Be(Path.Combine(_slotBase, "feat~wave-review-1"));
        session.WorktreePath.Should().NotBe(wave);
        var prompt = await PromptOfAsync(task);
        prompt.Should().Contain(sha).And.Contain("не коммить").And.NotContain("не вошли");
    }

    [Fact]
    [Trait("Category", "Slow")]
    public async Task ReviewTree_ГрязнаяВолна_ПутьФайлаВПостановкеСПометкой()
    {
        var (task, _, wave, _) = await ArrangeReviewLaunchAsync(TaskRoles.Review);
        await File.WriteAllTextAsync(Path.Combine(wave, "dirty.txt"), "грязное\n");

        await _sut.ExecuteAsync(task, auto: false);

        var prompt = await PromptOfAsync(task);
        prompt.Should().Contain("- dirty.txt").And.Contain("в проверяемый коммит не вошли");
    }

    [Fact]
    [Trait("Category", "Slow")]
    public async Task ReviewTree_РольStep_ПулНеВызывается_ЧатВДереве_Волны()
    {
        var (task, _, wave, _) = await ArrangeReviewLaunchAsync(TaskRoles.Step);

        await _sut.ExecuteAsync(task, auto: false);

        var session = _sessions.GetById(_tasks.GetById(task.Id)!.LinkedSessionId!)!;
        session.WorktreePath.Should().Be(Path.GetFullPath(wave));
        Directory.Exists(_slotBase).Should().BeFalse("слоты создаёт только пул");
    }

    [Fact]
    [Trait("Category", "Slow")]
    public async Task ReviewTree_РевьюБезДерева_ПулНеВызывается()
    {
        var (task, _, _, _) = await ArrangeReviewLaunchAsync(TaskRoles.Review, withWorktree: false);

        await _sut.ExecuteAsync(task, auto: false);

        _sessions.GetById(_tasks.GetById(task.Id)!.LinkedSessionId!)!.WorktreePath.Should().BeNull();
        Directory.Exists(_slotBase).Should().BeFalse();
    }

    [Fact]
    [Trait("Category", "Slow")]
    public async Task ReviewTree_ЛокальныйПроект_ПулНеВызывается()
    {
        var (task, _, _, _) = await ArrangeReviewLaunchAsync(TaskRoles.Review, deviceId: "dev-1");

        try { await _sut.ExecuteAsync(task, auto: false); }
        catch (Exception) { /* исполнение на устройстве в тесте недоступно — важно лишь, что слот не заведён */ }

        Directory.Exists(_slotBase).Should().BeFalse();
    }

    [Fact]
    [Trait("Category", "Slow")]
    public async Task ReviewTree_ПовторныйЗапуск_ВозвращаетЗадачеЕёСлот()
    {
        var (task, project, wave, _) = await ArrangeReviewLaunchAsync(TaskRoles.Review);
        // review-1 занят чужой задачей на время первого запуска: задача уходит в review-2
        (await _reviewPool.TryAcquireAsync(task.OwnerId, project, wave, "чужая")).Should().NotBeNull();
        await _sut.ExecuteAsync(task, auto: false);
        var slot2 = Path.Combine(_slotBase, "feat~wave-review-2");
        _sessions.GetById(_tasks.GetById(task.Id)!.LinkedSessionId!)!.WorktreePath.Should().Be(slot2);
        _reviewPool.Release("чужая");
        await _sessions.DeleteAsync(_tasks.GetById(task.Id)!.LinkedSessionId!); // прежний чат отработал и ушёл

        await _sut.ExecuteAsync(_tasks.GetById(task.Id)!, auto: false);

        _sessions.GetById(_tasks.GetById(task.Id)!.LinkedSessionId!)!.WorktreePath.Should().Be(slot2,
            "повторный запуск получает свой же слот, а не освободившийся соседний");
    }

    [Fact]
    [Trait("Category", "Slow")]
    public async Task ReviewTree_ТерминальнаяОстановкаИсполнителя_ОсвобождаетСлот()
    {
        var (task, project, wave, _) = await ArrangeReviewLaunchAsync(TaskRoles.Review);
        // ExecuteAsync ставит в чат настоящий ход: без claude он за ~0,5 с кончается своим
        // result «error» и закрывает запуск раньше синтетического (FindTracked → null, причина
        // остановки не ставится). Ждём конец реального хода по событию и заново открываем запуск.
        var realTurnEnded = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        _onOwnerBroadcast = msg =>
        {
            if (msg is TaskChangedMessage { Task: { Id: var id, ClaudeResult: not null } } && id == task.Id)
                realTurnEnded.TrySetResult();
            return Task.CompletedTask;
        };
        await _sut.ExecuteAsync(task, auto: false);
        try { await realTurnEnded.Task.WaitAsync(TimeSpan.FromSeconds(30)); }
        finally { _onOwnerBroadcast = null; }
        var session = _sessions.GetById(_tasks.GetById(task.Id)!.LinkedSessionId!)!;
        _tasks.MarkClaudeStarted(task.Id, session.Id, DateTime.UtcNow);
        // настоящий ход мог кончиться и терминальной остановкой (на машине с claude — отказ входа)
        // и снять аренду: возвращаем слот задаче (повторная аренда той же задачи идемпотентна)
        (await _reviewPool.TryAcquireAsync(task.OwnerId, project, wave, task.Id)).Should().NotBeNull();
        (await _reviewPool.TryAcquireAsync(task.OwnerId, project, wave, "вторая")).Should().NotBeNull();
        (await _reviewPool.TryAcquireAsync(task.OwnerId, project, wave, "третья")).Should().BeNull();

        await _sut.OnSessionMessageAsync(session, new ErrorMessage(
            "Failed to authenticate. API Error: 401 invalid access token or token expired",
            ExpectResultFollows: true));
        await _sut.OnSessionMessageAsync(session, Result("success"));

        _tasks.GetById(task.Id)!.ExecutorStopReason.Should().Be(ExecutorStopClassifier.AuthFailedReason);
        (await _reviewPool.TryAcquireAsync(task.OwnerId, project, wave, "третья")).Should().NotBeNull();
    }

    [Fact]
    [Trait("Category", "Slow")]
    public async Task ReviewTree_ФичаНаПаузе_ДержитСлот_ПотомExpiredОсвобождает()
    {
        var (task, project, wave, _) = await ArrangeReviewLaunchAsync(TaskRoles.Review);
        await _sut.ExecuteAsync(task, auto: false);
        var started = _tasks.GetById(task.Id)!;
        (await _reviewPool.TryAcquireAsync(task.OwnerId, project, wave, "вторая")).Should().NotBeNull();
        (await _reviewPool.TryAcquireAsync(task.OwnerId, project, wave, "третья")).Should().BeNull();
        // пауза помечает шаг, но слот не отпускает
        _tasks.MarkExecutorStopped(task.Id, DateTime.UtcNow, ExecutorStopClassifier.FeatureHeldReason);
        (await _reviewPool.TryAcquireAsync(task.OwnerId, project, wave, "третья")).Should().BeNull();

        // чат исполнителя за паузу удалён — продолжения не будет
        await _sessions.DeleteAsync(started.LinkedSessionId!);
        await _sut.ResumeFeatureTurnsAfterHold(started.FeatureId!, started.OwnerId!, FeatureHoldReasons.Manual);

        _tasks.GetById(task.Id)!.ExecutorStopReason.Should().Be(ExecutorStopClassifier.FeatureHeldExpiredReason);
        (await _reviewPool.TryAcquireAsync(task.OwnerId, project, wave, "третья")).Should().NotBeNull();
    }

    // ─── Слот ревью: четыре пути выхода аренды (хвосты RV6) ─────
    // Утечка аренды здесь = слот занят навсегда, ёмкость волны падает молча, поэтому каждый путь
    // доказан одним и тем же: после выхода ОБА слота волны отдаются двум чужим задачам.

    private async Task AssertBothSlotsFreeAsync(TaskItem task, Project project, string wave)
    {
        (await _reviewPool.TryAcquireAsync(task.OwnerId, project, wave, "чужая-1")).Should().NotBeNull();
        (await _reviewPool.TryAcquireAsync(task.OwnerId, project, wave, "чужая-2")).Should().NotBeNull(
            "аренда задачи должна быть снята, иначе слот занят навсегда");
    }

    [Fact]
    [Trait("Category", "Slow")]
    public async Task ReviewTree_ПовторныйЗапускБезДерева_ОсвобождаетПрежнийСлот()
    {
        var (task, project, wave, _) = await ArrangeReviewLaunchAsync(TaskRoles.Review);
        await _sut.ExecuteAsync(task, auto: false);
        await _sessions.DeleteAsync(_tasks.GetById(task.Id)!.LinkedSessionId!);
        // дерево задачи сняли: повторный запуск идёт без него и прежняя аренда не нужна
        _tasks.Update(task.Id, new UpdateTaskRequest(WorktreePath: ""));

        await _sut.ExecuteAsync(_tasks.GetById(task.Id)!, auto: false);

        (await PromptOfAsync(task)).Should().NotContain("ДЕРЕВО РЕВЬЮ", "слота у задачи больше нет — абзаца про него быть не должно");
        await AssertBothSlotsFreeAsync(task, project, wave);
    }

    [Fact]
    [Trait("Category", "Slow")]
    public async Task ReviewTree_СбойПостановки_ОсвобождаетСлотИПомечаетОшибку()
    {
        var (task, project, wave, _) = await ArrangeReviewLaunchAsync(TaskRoles.Review);
        // между отметкой запуска и постановкой чат исчезает — SendMessageAsync бросает «Сессия не найдена»
        _onOwnerBroadcast = async msg =>
        {
            if (msg is TaskChangedMessage { Task.LinkedSessionId: { } sid })
            {
                _onOwnerBroadcast = null;
                await _sessions.DeleteAsync(sid);
            }
        };

        var act = () => _sut.ExecuteAsync(task, auto: false);

        await act.Should().ThrowAsync<InvalidOperationException>();
        _tasks.GetById(task.Id)!.ClaudeResult.Should().Be("error");
        await AssertBothSlotsFreeAsync(task, project, wave);
    }

    [Fact]
    [Trait("Category", "Slow")]
    public async Task ReviewTree_СлотНеПривязалсяКЧату_ОсвобождаетСлот()
    {
        var (task, project, wave, _) = await ArrangeReviewLaunchAsync(TaskRoles.Review);
        // проект исчезает посреди заведения слота: пул доводит слот до конца, а привязка к чату
        // (она перечитывает проект) отказывает
        _onSlotCwd = () => { _onSlotCwd = null; _projects.Delete(project.Id); };

        try { await _sut.ExecuteAsync(task, auto: false); }
        catch (Exception) { /* дальнейший ход без проекта не важен — важна судьба аренды */ }

        await AssertBothSlotsFreeAsync(task, project, wave);
    }
}
