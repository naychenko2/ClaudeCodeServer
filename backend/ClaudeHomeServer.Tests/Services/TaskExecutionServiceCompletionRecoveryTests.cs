using Microsoft.Extensions.DependencyInjection;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Protocol;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.Composition;
using ClaudeHomeServer.Services.Skills;
using ClaudeHomeServer.Services.Notes;
using ClaudeHomeServer.Services.Tasks;
using ClaudeHomeServer.Services.Tasks.Journal;
using ClaudeHomeServer.Services.Knowledge;
using ClaudeHomeServer.Services.Llm;
using ClaudeHomeServer.Tests.Helpers;
using FluentAssertions;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;
using Moq;

namespace ClaudeHomeServer.Tests.Services;

// S2: сверка карточек сдачи step/rework (шов IKeyChatCardSender.TryRecoverCompletionReportAsync)
// на БОЕВОМ TaskExecutionService: решение по задаче (резолвер адресата, пересчёт причин гашения,
// карточка через AppendStoredOnceAsync с предикатом цикла, CAS с persistNow, реакция по условиям,
// ветки Hold/AwaitingHuman). Уровень сторожа (префильтр, вызовы на старте/тике) —
// ClaudeHomeServer.Tasks.Tests/CompletionReportReconcileTests.
//
// Обвязка — та же, что у TaskExecutionServiceDelegationReportTests: реальный SessionManager,
// процесс чата подмешан моком адаптера (CLI не поднимается).
//
// Мутации (вывод — в отчёте):
//  • «снять CAS перед реакцией в сверке» — тест гонки красный (2 реакции);
//  • «CAS без persistNow (без Flush)» — тест замка на диске красный (после рестарта
//    сверка повторила бы реакцию);
//  • «убрать ветку AwaitingHuman» — тест служебной строки красный (пометка не ставится).
public class TaskExecutionServiceCompletionRecoveryTests : IDisposable
{
    private readonly string _dir;
    private readonly IConfiguration _config;
    private readonly TaskManager _tasks;
    private readonly PersonaManager _personas;
    private readonly UserStore _userStore;
    private readonly SessionManager _sessions;
    private readonly TaskExecutionService _sut;
    private readonly TestSessionBroadcaster _broadcaster;
    private readonly FeatureJournalStore _journal;

    public TaskExecutionServiceCompletionRecoveryTests()
    {
        _dir = Path.Combine(Path.GetTempPath(), "task_recovery_tests_" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(_dir);
        _config = new ConfigurationBuilder()
            .AddInMemoryCollection(new Dictionary<string, string?>
            {
                ["DataPath"] = Path.Combine(_dir, "projects.json"),
                ["DefaultProjectsPath"] = Path.Combine(_dir, "homes"),
                ["ClaudeUserProfileDir"] = Path.Combine(_dir, "claude-profile"),
            })
            .Build();

        _userStore = new UserStore(_config, new ClaudeHomeServer.Tests.Helpers.FakeHostEnvironment(),
            NullLogger<UserStore>.Instance);
        var appSettings = new AppSettingsService(_config);
        var projectManager = new ProjectManager(_config, _userStore, appSettings);
        _personas = new PersonaManager(_config);
        _journal = new FeatureJournalStore(Path.Combine(_dir, "feature-journal"));
        _tasks = new TaskManager(_config, personas: _personas, journal: _journal);

        var broadcaster = new TestSessionBroadcaster();

        var pushStore = new PushSubscriptionStore(_config);
        var jwt = new JwtService(_config, _userStore, NullLogger<JwtService>.Instance);
        var push = new PushService(_config, pushStore, jwt, NullLogger<PushService>.Instance);
        var notifStore = new NotificationStore(_config, NullLogger<NotificationStore>.Instance);
        var notif = new NotificationService(notifStore, broadcaster, push, _personas, projectManager,
            NullLogger<NotificationService>.Instance);

        var wkStore = new WorkspaceKnowledgeStore(_config);
        var knowledge = new KnowledgeService(new Mock<IHttpClientFactory>().Object,
            Microsoft.Extensions.Options.Options.Create(new DifyOptions()), wkStore);
        var notesSvc = new NotesService(projectManager, _config, NullLogger<NotesService>.Instance);
        var notesKb = new NotesKnowledgeService(knowledge, notesSvc, _userStore, _config,
            NullLogger<NotesKnowledgeService>.Instance);

        var llmProviders = new LlmProviderRegistry(_config);
        var subPool = new ClaudeSubscriptionPool(_config);
        var adapters = new LlmSessionAdapterFactory(_config, new AgentPromptSourceAdapter(new SkillsService()),
            new WorkspaceDatasetLookup(wkStore), llmProviders, subPool);
        var falCost = new FalCostService(new Mock<IHttpClientFactory>().Object, _config);
        var usage = new UsageService(_config);
        var server = new Mock<Microsoft.AspNetCore.Hosting.Server.IServer>();
        server.Setup(s => s.Features).Returns(new Microsoft.AspNetCore.Http.Features.FeatureCollection());
        var flags = new FeatureFlagService(_userStore);
        var bindings = new PersonaBindingsService(_personas, projectManager, wkStore,
            knowledge, new SkillsService(), _userStore, _config, NullLogger<PersonaBindingsService>.Instance,
            notes: notesSvc, notesKb: notesKb);
        var sandbox = new ClaudeHomeServer.Services.Execution.SandboxManager(_config,
            NullLogger<ClaudeHomeServer.Services.Execution.SandboxManager>.Instance);
        var host = SessionCoreTestHost.Build(_dir, s =>
        {
            s.AddSingleton<global::ClaudeHomeServer.Services.ProjectManager>(projectManager);
            s.AddSingleton<global::ClaudeHomeServer.Services.ChatHistoryService>(new ChatHistoryService(_config));
            s.AddSingleton<global::Microsoft.Extensions.Configuration.IConfiguration>(_config);
            s.AddSingleton<global::ClaudeHomeServer.Services.Llm.ILlmSessionAdapterFactory>(adapters);
            s.AddSingleton<global::ClaudeHomeServer.Services.FalCostService>(falCost);
            s.AddSingleton<global::ClaudeHomeServer.Services.Llm.UsageService>(usage);
            s.AddSingleton<global::ClaudeHomeServer.Services.AppSettingsService>(appSettings);
            s.AddSingleton<global::ClaudeHomeServer.Services.UserStore>(_userStore);
            s.AddSingleton<global::Microsoft.AspNetCore.Hosting.Server.IServer>(server.Object);
            s.AddSingleton<global::ClaudeHomeServer.Services.Llm.LlmProviderRegistry>(llmProviders);
            s.AddSingleton<global::ClaudeHomeServer.Services.FeatureFlagService>(flags);
            s.AddSingleton<global::ClaudeHomeServer.Services.PersonaManager>(_personas);
            s.AddSingleton<global::ClaudeHomeServer.Services.PersonaBindingsService>(bindings);
            s.AddSingleton<global::ClaudeHomeServer.Services.Llm.ClaudeSubscriptionPool>(subPool);
            s.AddSingleton<global::Microsoft.Extensions.Logging.ILogger<ClaudeHomeServer.Services.SessionManager>>(
                NullLogger<SessionManager>.Instance);
            s.AddSingleton<global::ClaudeHomeServer.Services.Execution.ILauncherFactory>(TestLauncherFactory.Instance);
            s.AddSingleton<global::ClaudeHomeServer.Services.Execution.SandboxManager>(sandbox);
            s.AddSingleton<global::ClaudeHomeServer.Services.Composition.ISessionBroadcaster>(broadcaster);
        });
        _sessions = host.Manager;
        _broadcaster = broadcaster;

        _sut = new TaskExecutionService(_tasks, _sessions, _personas, broadcaster, push, notif,
            NullLogger<TaskExecutionService>.Instance, _config, kb: notesKb);
    }

    public void Dispose()
    {
        GC.SuppressFinalize(this);
        Helpers.TestFs.DeleteDirectoryResilient(_dir);
    }

    // --- Обвязка сценария ---

    private Persona CreatePersona(string ownerId, string name) =>
        _personas.Create(ownerId, name, role: "Разработчик", description: null, systemPrompt: null,
            model: null, effort: null, scope: PersonaScope.Global, projectId: null,
            color: null, greeting: null, memoryEnabled: false);

    // Подставной процесс чата: без него SendDirectAsync поднял бы настоящий CLI.
    private void StubProcess(Session session)
    {
        var field = typeof(SessionManager).GetProperty("_sessions",
            System.Reflection.BindingFlags.NonPublic | System.Reflection.BindingFlags.Instance)!;
        var entry = ((System.Collections.IDictionary)field.GetValue(_sessions)!)[session.Id]!;
        var adapter = new Mock<ILlmSessionAdapter>();
        adapter.SetupGet(a => a.Info).Returns(session);
        adapter.Setup(a => a.SendMessageAsync(It.IsAny<string>(), It.IsAny<IReadOnlyList<string>>(),
            It.IsAny<int>(), It.IsAny<bool>())).Returns(Task.CompletedTask);
        entry.GetType().GetField("Process")!.SetValue(entry, adapter.Object);
    }

    // Фича с ключевым чатом (эпик.SourceSessionId) и сдачей шага: Done, исполнитель
    // запускался, итог хода есть, CompletedAt свежий. Поля ставятся напрямую — без событий
    // TaskManager (живую доставку тест зовёт сам).
    private async Task<(TaskItem Task, Session Parent, TaskItem Epic)> ArrangeRecoveryFeatureAsync()
    {
        var user = _userStore.Add("recovery-owner", "password123", "user");
        var delegator = CreatePersona(user.Id, "Постановщик");
        var executor = CreatePersona(user.Id, "Исполнитель");

        var parent = await _sessions.CreatePersonaChatAsync(user.Id, delegator.Id, ClaudeMode.AcceptEdits,
            name: "Ключевой чат фичи");
        StubProcess(parent);
        parent.Status = SessionStatus.Active;

        var epic = _tasks.Create(null, user.Id, new CreateTaskRequest("Фича сверки", Role: TaskRoles.Feature));
        epic.SourceSessionId = parent.Id;

        var step = _tasks.Create(null, user.Id, new CreateTaskRequest("Шаг S1"));
        step.FeatureId = epic.Id;
        step.Role = TaskRoles.Step;
        step.StepRef = "S1";
        _tasks.MarkClaudeStarted(step.Id, "executor-session", DateTime.UtcNow.AddHours(-1));
        _tasks.MarkClaudeResult(step.Id, "success");
        step.PersonaId = executor.Id;
        step.CreatedByPersonaId = delegator.Id;
        step.SourceSessionId = parent.Id;
        step.Status = TaskItemStatus.Done;
        step.CompletedAt = DateTime.UtcNow.AddMinutes(-5);
        return (step, parent, epic);
    }

    private Task<CompletionRecoveryResult> RecoverAsync(TaskItem task) =>
        ((IKeyChatCardSender)_sut).TryRecoverCompletionReportAsync(task);

    private async Task<(int Cards, int Reactions)> CountAsync(string sessionId)
    {
        var history = await _sessions.GetHistoryAsync(sessionId);
        return (history.OfType<StoredTextMessage>().Count(m => m.DelegationTaskId is not null),
            history.OfType<StoredUserMessage>().Count(m => m.StaffNote == TaskExecutionService.DelegatorReactionStaffNote));
    }

    private List<FeatureJournalEntry> SuppressedOf(string ownerId, string featureId) =>
        _journal.Read(ownerId, featureId).Entries
            .Where(e => e.Kind == "report_suppressed").ToList();

    // --- Базовый сценарий: потерянная карточка восстанавливается ---

    [Fact]
    public async Task Сверка_ПотеряннаяКарточка_ОднаКарточкаОднаРеакцияПовторДупликат()
    {
        var (task, parent, _) = await ArrangeRecoveryFeatureAsync();

        var result = await RecoverAsync(task);

        result.Should().Be(CompletionRecoveryResult.Restored);
        (await CountAsync(parent.Id)).Should().Be((1, 1), "карточка доклада и реакция постановщика");
        _tasks.GetById(task.Id)!.CompletionDelivered.Should().BeTrue("CAS занят");

        // Повторный вызов шва: карточка и замок на месте — Duplicate, дублей нет.
        var again = await RecoverAsync(_tasks.GetById(task.Id)!);
        again.Should().Be(CompletionRecoveryResult.Duplicate);
        (await CountAsync(parent.Id)).Should().Be((1, 1));
    }

    // --- W1: замок стоит, карточки в истории нет (доработка 6b5da341) ---

    // Окно W1: CompletionDelivered=true, а карточки в истории нет (история потеряна после
    // записи). Сверка пишет карточку (CAS не нужен — замок уже занят), реакция по тем же
    // условиям. Мутация «вернуть раний выход Duplicate при стоящем флаге» — этот тест
    // красный (первый вызов вернёт Duplicate, карточки нет).
    [Fact]
    public async Task Сверка_СтоящийФлагКарточкиНет_КарточкаВосстанавливаетсяПовторДупликат()
    {
        var (task, parent, _) = await ArrangeRecoveryFeatureAsync();
        // W1: живой путь занят замок, но карточка в историю не попала.
        _tasks.GetById(task.Id)!.CompletionDelivered = true;

        var result = await RecoverAsync(task);

        result.Should().Be(CompletionRecoveryResult.Restored);
        (await CountAsync(parent.Id)).Should().Be((1, 1),
            "карточка восстановлена, реакция по тем же условиям");

        // Повтор: карточка на месте и замок занят — Duplicate, без второй карточки и реакции.
        var again = await RecoverAsync(_tasks.GetById(task.Id)!);
        again.Should().Be(CompletionRecoveryResult.Duplicate);
        (await CountAsync(parent.Id)).Should().Be((1, 1));
    }

    // --- Гонка живой доставки (S1) и сверки по одной задаче ---

    // Барьер: сверка прошла входную проверку (карточки нет, замок свободен), дальше идёт
    // живая доставка ЦЕЛИКОМ (карточка + CAS + реакция), затем сверка продолжает: запись
    // карточки даёт Duplicate (дедуп цикла), CAS проигран — реакция одна (живая).
    // Мутация «снять CAS перед реакцией в сверке» — тест красный (2 реакции).
    [Fact]
    public async Task Сверка_ГонкаСЖивойДоставкой_ОднаКарточкаОднаРеакция()
    {
        var (task, parent, _) = await ArrangeRecoveryFeatureAsync();
        var seamAtWrite = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var liveDone = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        _sut.CompletionRecoveryInterleaveHook = async () =>
        {
            seamAtWrite.TrySetResult();
            await liveDone.Task;
        };

        var seamTask = Task.Run(() => RecoverAsync(task));
        await seamAtWrite.Task.WaitAsync(TimeSpan.FromSeconds(5));
        await _sut.TryDeliverCompletionAsync(_tasks.GetById(task.Id)!);
        liveDone.TrySetResult();

        var result = await seamTask;
        _sut.CompletionRecoveryInterleaveHook = null;

        result.Should().Be(CompletionRecoveryResult.Duplicate,
            "живая доставка записала карточку и заняла замок — сверка ничего не дублирует");
        (await CountAsync(parent.Id)).Should().Be((1, 1), "ровно одна карточка и одна реакция");
    }

    // CAS сверки сохраняется на диск ДО реакции (persistNow): после «рестарта» (новый
    // TaskManager читает tasks.json) замок на месте — повторная сверка реакцию не повторит.
    // Мутация «CAS без persistNow» — тест красный (флага на диске нет).
    [Fact]
    public async Task Сверка_CasPersistNow_ЗамокНаДикеДоРеакции()
    {
        var (task, _, _) = await ArrangeRecoveryFeatureAsync();

        var result = await RecoverAsync(task);

        result.Should().Be(CompletionRecoveryResult.Restored);
        var tasks2 = new TaskManager(_config, personas: _personas, journal: _journal);
        var reloaded = tasks2.GetById(task.Id);
        reloaded.Should().NotBeNull("стор сохранён — задача читается после «рестарта»");
        reloaded!.CompletionDelivered.Should().BeTrue(
            "CAS сохраниён на диск до реакции (persistNow) — рестарт не повторит реакцию");
    }

    // --- Ветки Hold и AwaitingHuman ---

    [Fact]
    public async Task Сверка_Hold_КарточкаИПометкаFeaturePausedБезРеакции()
    {
        var (task, parent, epic) = await ArrangeRecoveryFeatureAsync();
        _tasks.SetHold(epic.Id, FeatureHoldReasons.Manual);

        var result = await RecoverAsync(task);

        result.Should().Be(CompletionRecoveryResult.Deferred);
        (await CountAsync(parent.Id)).Should().Be((1, 0), "карточка положена, реакция не ушла");
        var t = _tasks.GetById(task.Id)!;
        t.ReportReactionPendingAt.Should().NotBeNull("реакция отложена до снятия паузы");
        t.ReportReactionPendingReason.Should().Be("feature_paused");
        SuppressedOf(task.OwnerId!, epic.Id).Should().ContainSingle(e => e.Reason == "feature_paused");
    }

    [Fact]
    public async Task Сверка_AwaitingHuman_КарточкаСоСлужебнойСтрокойИПометкаAwaitingHuman()
    {
        var (task, parent, epic) = await ArrangeRecoveryFeatureAsync();
        _tasks.SetAwaitingHuman(epic.Id, "нужно решение человека");

        var result = await RecoverAsync(task);

        result.Should().Be(CompletionRecoveryResult.Deferred);
        var history = await _sessions.GetHistoryAsync(parent.Id);
        var card = history.OfType<StoredTextMessage>().Should().ContainSingle().Subject;
        card.Text.Should().Contain("Снимите ожидание решения — оркестратор примет сдачу автоматически",
            "служебная строка под докладом — только в ветке AwaitingHuman");
        history.OfType<StoredUserMessage>().Should().BeEmpty("при AwaitingHuman реакции нет");
        var t = _tasks.GetById(task.Id)!;
        t.ReportReactionPendingAt.Should().NotBeNull();
        t.ReportReactionPendingReason.Should().Be("awaiting_human");
        SuppressedOf(task.OwnerId!, epic.Id).Should().ContainSingle(e => e.Reason == "awaiting_human");
    }

    // Снятие паузы при ещё стоящем AwaitingHuman НЕ забирает пометку awaiting_human:
    // Take берёт только feature_paused, сдача ждёт снятия именно ожидания человека.
    [Fact]
    public async Task СнятиеПаузыПриСтоящемAwaitingHuman_НеЗабираетПометку()
    {
        var (task, _, epic) = await ArrangeRecoveryFeatureAsync();
        _tasks.SetAwaitingHuman(epic.Id, "нужно решение человека");
        await RecoverAsync(task);
        _tasks.GetById(task.Id)!.ReportReactionPendingReason.Should().Be("awaiting_human");

        _tasks.SetHold(epic.Id, FeatureHoldReasons.Manual);
        _tasks.ClearHold(epic.Id);
        await _sut.ResumeFeatureTurnsAfterHold(epic.Id, task.OwnerId!, FeatureHoldReasons.Manual);

        var t = _tasks.GetById(task.Id)!;
        t.ReportReactionPendingAt.Should().NotBeNull(
            "снятие паузы не будит оркестратора по сдачам, ждущим человека");
        t.ReportReactionPendingReason.Should().Be("awaiting_human");
    }

    // --- Границы решения по задаче ---

    [Fact]
    public async Task Сверка_РевьюУжеСоздано_КарточкаБезРеакции()
    {
        var (task, parent, epic) = await ArrangeRecoveryFeatureAsync();
        var review = _tasks.Create(null, task.OwnerId!, new CreateTaskRequest("Ревью S1"));
        review.FeatureId = epic.Id;
        review.Role = TaskRoles.Review;
        review.ReviewOf = [task.Id]; // CreatedAt (сейчас) > CompletedAt (5 мин назад)

        var result = await RecoverAsync(task);

        result.Should().Be(CompletionRecoveryResult.Restored);
        (await CountAsync(parent.Id)).Should().Be((1, 0), "ревью уже начато — реакцию не дублируем");
    }

    [Fact]
    public async Task Сверка_ПереоткрытиеИПовторнаяСдача_ДвеКарточки()
    {
        var (task, parent, _) = await ArrangeRecoveryFeatureAsync();
        await RecoverAsync(task);

        // Переоткрытие из Done сбрасывает CompletedAt и замок — новый цикл сдачи разрешает
        // новую карточку (предикат цикла: карточка старше нового CompletedAt — не дедуп).
        var t = _tasks.GetById(task.Id)!;
        t.Status = TaskItemStatus.InProgress;
        t.CompletedAt = null;
        t.CompletionDelivered = false;
        t.Status = TaskItemStatus.Done;
        t.CompletedAt = DateTime.UtcNow.AddSeconds(1);

        await RecoverAsync(_tasks.GetById(task.Id)!);

        var history = await _sessions.GetHistoryAsync(parent.Id);
        history.OfType<StoredTextMessage>().Count(m => m.DelegationTaskId == task.Id)
            .Should().Be(2, "переоткрытие начинает новый цикл — карточка разрешена");
    }

    [Fact]
    public async Task Сверка_NotDelegated_КарточкиНет()
    {
        var (task, parent, _) = await ArrangeRecoveryFeatureAsync();
        task.SourceSessionId = null; // задача не делегирована из чата

        var result = await RecoverAsync(task);

        result.Should().Be(CompletionRecoveryResult.Suppressed);
        (await CountAsync(parent.Id)).Should().Be((0, 0),
            "законно подавленная карточка не воскресает (ранний выход до записи)");
    }

    [Fact]
    public async Task Сверка_CompletedAtСтарше24Ч_КарточкиНет()
    {
        var (task, parent, _) = await ArrangeRecoveryFeatureAsync();
        var t = _tasks.GetById(task.Id)!;
        t.CompletedAt = DateTime.UtcNow.AddHours(-25);

        var result = await RecoverAsync(t);

        result.Should().Be(CompletionRecoveryResult.Skipped);
        (await CountAsync(parent.Id)).Should().Be((0, 0));
    }

    // ─── Фича 446f75cc: подсказка приходит сама через общий метод реакции ───────
    // Сверка не трогает гарды (ReviewAlreadyStarted, pending по ReportTaskId, CAS
    // CompletionDelivered): подсказку несёт SendDelegatorReactionAsync — тот же метод,
    // что и у прямой сдачи (разрез §2.2, c2–c4).

    [Fact]
    public async Task Сверка_ТумблерВкл_РеакцияSTекстомПодсказки()
    {
        var (task, parent, epic) = await ArrangeRecoveryFeatureAsync();
        epic.Workflow = new FeatureWorkflow
        {
            TemplateId = "tpl", Scope = "global", ConfirmedVersion = 1, ConfirmedAt = DateTime.UtcNow,
            Stages = [new RouteStage { Id = "step-1", Role = TaskRoles.Step }],
        };
        task.Stage = new StageSnapshot
        {
            Role = TaskRoles.Step, StageId = "step-1", OnReportPrompt = "текст этапа",
        };
        _sut.ReportHintsEnabled = true;

        var result = await RecoverAsync(task);

        result.Should().Be(CompletionRecoveryResult.Restored);
        var history = await _sessions.GetHistoryAsync(parent.Id);
        history.OfType<StoredUserMessage>()
            .Should().ContainSingle(m => m.StaffNote == TaskExecutionService.DelegatorReactionStaffNote
                && m.Text.Contains(OrchestratorReportHint.Header)
                && m.Text.Contains("текст этапа"),
                "подсказка едет хвостом реакции сверки — общий метод, гарды не тронуты");
        _journal.Read(task.OwnerId!, epic.Id).Entries
            .Should().ContainSingle(e => e.Kind == "report_hint", "след пилота пишется и на пути сверки");
    }

    // B2b (контракт v1 §3, §7, c2): сверка доставляет ВЫБОР ВАРИАНТА под исход — ровно
    // один блок и ровно выбранный маркер; запись report_hint несёт замороженный при
    // сборке исход и источник доставленного блока. Мутация «всегда брать общий текст»
    // красит этот тест.
    [Fact]
    public async Task Сверка_ТумблерВкл_ВариантПодИсход_ОдинБлокСВыбраннымМаркером()
    {
        var (task, parent, epic) = await ArrangeRecoveryFeatureAsync();
        epic.Workflow = new FeatureWorkflow
        {
            TemplateId = "tpl", Scope = "global", ConfirmedVersion = 1, ConfirmedAt = DateTime.UtcNow,
            Stages = [new RouteStage { Id = "step-1", Role = TaskRoles.Step }],
        };
        task.Stage = new StageSnapshot
        {
            Role = TaskRoles.Step, StageId = "step-1", OnReportPrompt = "общий текст",
            OnReportPromptsByOutcome = new Dictionary<string, string>
            {
                [WorkflowRules.OutcomeDone] = "маркер-А-прямой",
                [WorkflowRules.OutcomeReworkDone] = "маркер-Б-доработка",
            },
        };
        _sut.ReportHintsEnabled = true;

        var result = await RecoverAsync(task);

        result.Should().Be(CompletionRecoveryResult.Restored);
        var history = await _sessions.GetHistoryAsync(parent.Id);
        var reaction = history.OfType<StoredUserMessage>()
            .Single(m => m.StaffNote == TaskExecutionService.DelegatorReactionStaffNote);
        reaction.Text.Split(OrchestratorReportHint.Header).Should().HaveCount(2,
            "ровно один блок подсказки — второй доставки нет");
        reaction.Text.Should().Contain("маркер-А-прямой",
            "задача step — исход done: взят ровно этот вариант");
        reaction.Text.Should().NotContain("маркер-Б-доработка").And.NotContain("общий текст",
            "точный ключ приоритетнее прочих вариантов и общего текста");
        _journal.Read(task.OwnerId!, epic.Id).Entries
            .Should().ContainSingle(e => e.Kind == "report_hint"
                && e.Reason == OrchestratorReportHint.SourceOutcome
                && e.HintOutcome == WorkflowRules.OutcomeDone,
                "след пилота на пути сверки несёт исход и источник доставленного блока");
    }
}