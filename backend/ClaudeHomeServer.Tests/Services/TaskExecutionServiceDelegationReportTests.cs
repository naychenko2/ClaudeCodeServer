using Microsoft.Extensions.DependencyInjection;
using System.Reflection;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Protocol;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.Composition;
using ClaudeHomeServer.Services.Sessions; // ReportUpResult — исход chats_report_up
using ClaudeHomeServer.Services.Skills;
using ClaudeHomeServer.Services.Notes;
using ClaudeHomeServer.Services.Tasks;
using ClaudeHomeServer.Services.Tasks.Journal;
using ClaudeHomeServer.Services.Memory;
using ClaudeHomeServer.Services.Knowledge;
using ClaudeHomeServer.Services.Llm;
using ClaudeHomeServer.Tests.Helpers;
using FluentAssertions;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;
using Moq;

namespace ClaudeHomeServer.Tests.Services;

// B4, ВХОД хода-реакции постановщика (дыра покрытия, из-за которой баг дожил до ревью).
// TurnAccumulator гасит ВЫХОД: ответ ровно `<no-reply/>` не оставляет реплики. А вот вход —
// сам служебный промпт — уходил в ленту и в history.json пузырём «Автоматически» от лица
// постановщика с сырым текстом протокола («…ответь ровно <no-reply/>»): silent гасит только
// призрак в очереди (VisiblePending), но не доставку. Итог — снова два сообщения об одном
// факте, и второе показывает человеку внутреннюю кухню.
//
// Здесь гоняется весь путь доклада целиком: TryDeliverCompletionAsync → ReportToDelegatorAsync
// → SendOrEnqueueAsync → SendDirectAsync. CLI не поднимается — процессом чата подставляется мок
// адаптера (как в SessionManagerTests), поэтому тест остаётся юнитом и не зависит от claude.exe.
public class TaskExecutionServiceDelegationReportTests : IDisposable
{
    private readonly string _dir;
    private readonly TaskManager _tasks;
    private readonly PersonaManager _personas;
    private readonly UserStore _userStore;
    private readonly SessionManager _sessions;
    private readonly TaskExecutionService _sut;
    private readonly TestSessionBroadcaster _broadcaster;
    // Ф1: журнал фичи подключён к TaskManager — тесты причин гашения читают его напрямую.
    private readonly FeatureJournalStore _journal;
    // Ф1: шина событий хода тестового хоста — полный путь «ход-реакция → событие → журнал».
    private readonly ClaudeHomeServer.Services.Turn.ITurnEventBus _sessionBus;

    // Захват только session-канала: оригинальный mock IHubContext настраивал клиентский
    // прокси только для session-группы (не user_/project_ — иначе задвоение в снимке),
    // и TestSessionBroadcaster сохраняет это правило: ToSession — единственная запись,
    // которая когда-либо попадала в assertions этого файла.
    private List<T> Sent<T>() => _broadcaster.Session.Select(t => t.Message)
        .OfType<T>()
        .ToList();

    public TaskExecutionServiceDelegationReportTests()
    {
        _dir = Path.Combine(Path.GetTempPath(), "task_report_tests_" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(_dir);
        var config = new ConfigurationBuilder()
            .AddInMemoryCollection(new Dictionary<string, string?>
            {
                ["DataPath"] = Path.Combine(_dir, "projects.json"),
                ["DefaultProjectsPath"] = Path.Combine(_dir, "homes"),
                ["ClaudeUserProfileDir"] = Path.Combine(_dir, "claude-profile"),
            })
            .Build();

        _userStore = new UserStore(config, new ClaudeHomeServer.Tests.Helpers.FakeHostEnvironment(),
            NullLogger<UserStore>.Instance);
        var appSettings = new AppSettingsService(config);
        var projectManager = new ProjectManager(config, _userStore, appSettings);
        _personas = new PersonaManager(config);
        _journal = new FeatureJournalStore(Path.Combine(_dir, "feature-journal"));
        _tasks = new TaskManager(config, personas: _personas, journal: _journal);

        var broadcaster = new TestSessionBroadcaster();

        var pushStore = new PushSubscriptionStore(config);
        var jwt = new JwtService(config, _userStore, NullLogger<JwtService>.Instance);
        var push = new PushService(config, pushStore, jwt, NullLogger<PushService>.Instance);
        var notifStore = new NotificationStore(config, NullLogger<NotificationStore>.Instance);
        var notif = new NotificationService(notifStore, broadcaster, push, _personas, projectManager,
            NullLogger<NotificationService>.Instance);

        var wkStore = new WorkspaceKnowledgeStore(config);
        var knowledge = new KnowledgeService(new Mock<IHttpClientFactory>().Object,
            Microsoft.Extensions.Options.Options.Create(new DifyOptions()), wkStore);
        var notesSvc = new NotesService(projectManager, config, NullLogger<NotesService>.Instance);
        var notesKb = new NotesKnowledgeService(knowledge, notesSvc, _userStore, config,
            NullLogger<NotesKnowledgeService>.Instance);

        var llmProviders = new LlmProviderRegistry(config);
        var subPool = new ClaudeSubscriptionPool(config);
        var adapters = new LlmSessionAdapterFactory(config, new AgentPromptSourceAdapter(new SkillsService()), new WorkspaceDatasetLookup(wkStore), llmProviders, subPool);
        var falCost = new FalCostService(new Mock<IHttpClientFactory>().Object, config);
        var usage = new UsageService(config);
        var server = new Mock<Microsoft.AspNetCore.Hosting.Server.IServer>();
        server.Setup(s => s.Features).Returns(new Microsoft.AspNetCore.Http.Features.FeatureCollection());
        var flags = new FeatureFlagService(_userStore);
        var bindings = new PersonaBindingsService(_personas, projectManager, wkStore,
            knowledge, new SkillsService(), _userStore, config, NullLogger<PersonaBindingsService>.Instance, notes: notesSvc, notesKb: notesKb);
        var sandbox = new ClaudeHomeServer.Services.Execution.SandboxManager(config,
            NullLogger<ClaudeHomeServer.Services.Execution.SandboxManager>.Instance);
        var host = SessionCoreTestHost.Build(_dir, s =>
        {
            s.AddSingleton<global::ClaudeHomeServer.Services.ProjectManager>(projectManager);
            s.AddSingleton<global::ClaudeHomeServer.Services.ChatHistoryService>(new ChatHistoryService(config));
            s.AddSingleton<global::Microsoft.Extensions.Configuration.IConfiguration>(config);
            s.AddSingleton<global::ClaudeHomeServer.Services.Llm.ILlmSessionAdapterFactory>(adapters);
            s.AddSingleton<global::ClaudeHomeServer.Services.FalCostService>(falCost);
            s.AddSingleton<global::ClaudeHomeServer.Services.Llm.UsageService>(usage);
            s.AddSingleton<global::ClaudeHomeServer.Services.AppSettingsService>(appSettings);
            s.AddSingleton<global::ClaudeHomeServer.Services.UserStore>(_userStore);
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
            s.AddSingleton<global::ClaudeHomeServer.Services.Composition.ISessionBroadcaster>(broadcaster);
        });
        _sessions = host.Manager;
        _sessionBus = host.Services.GetRequiredService<ClaudeHomeServer.Services.Turn.ITurnEventBus>();

        _sut = new TaskExecutionService(_tasks, _sessions, _personas, broadcaster, push, notif,
            NullLogger<TaskExecutionService>.Instance, config, kb: notesKb);
        _broadcaster = broadcaster;
    }

    public void Dispose()
    {
        GC.SuppressFinalize(this);
        // История пишется из fire-and-forget обработчиков — уборка temp не предмет теста
        Helpers.TestFs.DeleteDirectoryResilient(_dir);
    }

    // --- Обвязка сценария ---

    private Persona CreatePersona(string ownerId, string name) =>
        _personas.Create(ownerId, name, role: "Разработчик", description: null, systemPrompt: null,
            model: null, effort: null, scope: PersonaScope.Global, projectId: null,
            color: null, greeting: null, memoryEnabled: false);

    // Подставной процесс чата: без него SendDirectAsync поднял бы настоящий CLI.
    // Реестр сессий приватный — тот же white-box приём, что в SessionManagerTests.
    private void StubProcess(Session session)
    {
        var field = typeof(SessionManager).GetProperty("_sessions",
            BindingFlags.NonPublic | BindingFlags.Instance)!;
        var entry = ((System.Collections.IDictionary)field.GetValue(_sessions)!)[session.Id]!;
        var adapter = new Mock<ILlmSessionAdapter>();
        adapter.SetupGet(a => a.Info).Returns(session);
        adapter.Setup(a => a.SendMessageAsync(It.IsAny<string>(), It.IsAny<IReadOnlyList<string>>(),
            It.IsAny<int>(), It.IsAny<bool>())).Returns(Task.CompletedTask);
        entry.GetType().GetField("Process")!.SetValue(entry, adapter.Object);
    }

    // Задача, делегированная персоной-постановщиком из её чата и закрытая персоной-исполнителем:
    // оба сигнала join-а (R и D) на месте, доклад готов уходить.
    private async Task<(TaskItem Task, Session Parent, Persona Executor)> ArrangeDelegatedTaskAsync(
        SessionStatus parentStatus = SessionStatus.Active)
    {
        // Уникальный username на каждый arrange: тест исключённых путей зовёт его дважды.
        var user = _userStore.Add("report-owner-" + Guid.NewGuid().ToString("N")[..8], "password123", "user");
        var delegator = CreatePersona(user.Id, "Постановщик");
        var executor = CreatePersona(user.Id, "Исполнитель");

        var parent = await _sessions.CreatePersonaChatAsync(user.Id, delegator.Id, ClaudeMode.AcceptEdits,
            name: "Чат постановщика");
        StubProcess(parent);
        parent.Status = parentStatus;

        var created = _tasks.Create(null, user.Id, new CreateTaskRequest("Пагинация истории чата"));
        // LinkedSessionId указывает на несуществующий у SessionManager чат — адресатом доклада
        // остаётся SourceSessionId (ResolveReportTarget), как у задачи, закрытой без запуска
        _tasks.MarkClaudeStarted(created.Id, "executor-session", DateTime.UtcNow);
        _tasks.MarkClaudeResult(created.Id, "success");
        var task = _tasks.GetById(created.Id)!;
        task.CreatedByPersonaId = delegator.Id;
        task.PersonaId = executor.Id;
        task.SourceSessionId = parent.Id;
        task.ResultMarkdown = "Добавил постраничную загрузку, тесты зелёные.";
        task.Status = TaskItemStatus.Done;
        return (task, parent, executor);
    }

    // --- Критерий приёмки 3: следов пустого хода в ленте нет ---

    [Fact]
    public async Task Доклад_ХодРеакции_НеОставляетПузыряСПромптомВЛенте()
    {
        var (task, _, _) = await ArrangeDelegatedTaskAsync();

        await _sut.TryDeliverCompletionAsync(task);

        // Факт «задача выполнена» несёт РОВНО одно сообщение — карточка доклада от лица исполнителя
        Sent<GuestTextMessage>().Should().ContainSingle()
            .Which.Text.Should().StartWith(TaskExecutionService.DelegationReportMarker);
        // Ход-реакция доставлен (иначе постановщик не смог бы принять решение), но в ленте он —
        // плашка-разделитель: сырой служебный промпт человеку не показывается
        var reaction = Sent<UserMessageMessage>().Should().ContainSingle().Subject;
        reaction.Text.Should().Contain(SessionManager.NoReplyMarker, "это тот самый служебный промпт");
        reaction.StaffNote.Should().Be(TaskExecutionService.DelegatorReactionStaffNote);
        Sent<UserMessageMessage>().Where(m => m.StaffNote is null).Should()
            .BeEmpty("пузырь «Автоматически» с сырым текстом протокола — это второе сообщение об одном факте");
    }

    [Fact]
    public async Task Доклад_ХодРеакции_НеОставляетПузыряСПромптомВИстории()
    {
        var (task, parent, _) = await ArrangeDelegatedTaskAsync();

        await _sut.TryDeliverCompletionAsync(task);

        var history = await _sessions.GetHistoryAsync(parent.Id);
        history.OfType<StoredTextMessage>().Should().ContainSingle("карточка доклада — одна")
            .Which.DelegationTaskId.Should().Be(task.Id);
        var stored = history.OfType<StoredUserMessage>().Should().ContainSingle().Subject;
        stored.StaffNote.Should().Be(TaskExecutionService.DelegatorReactionStaffNote,
            "после перезагрузки страницы промпт обязан остаться плашкой, а не стать пузырём");
    }

    // Занятый чат постановщика: ход встаёт в очередь, и подпись плашки обязана дожить до
    // отложенной доставки (DeliverPendingAsync) — иначе баг возвращается на втором входе
    [Fact]
    public async Task Доклад_ЗанятыйЧатПостановщика_ПодписьПлашкиЕдетВОчереди()
    {
        var (task, parent, _) = await ArrangeDelegatedTaskAsync(
            parentStatus: SessionStatus.Working);

        await _sut.TryDeliverCompletionAsync(task);

        var queued = _sessions.GetPending(parent.Id).Should().ContainSingle().Subject;
        queued.Silent.Should().BeTrue("призраком служебный промпт не показываем");
        queued.StaffNote.Should().Be(TaskExecutionService.DelegatorReactionStaffNote);
        _sessions.GetVisiblePending(parent.Id).Should().BeEmpty();
    }

    // W4-HOLD-I (контракт §1 :183): доклад о задаче удержанной фичи — карточка в чате
    // постановщика остаётся, ход-реакция не поднимается: будить оркестатора во время паузы
    // пустое. Мутация: убрать FeatureIsPaused в ReportToDelegatorAsync — последнее
    // утверждение краснеет (реакция уйдёт).
    [Fact]
    public async Task Доклад_ФичаНаПаузе_КарточкаБезХодаРеакции()
    {
        var (task, _, _) = await ArrangeDelegatedTaskAsync();
        var epic = _tasks.Create(null, task.OwnerId!, new CreateTaskRequest("Фича", Role: "feature"));
        _tasks.SetHold(epic.Id, FeatureHoldReasons.Manual);
        task.FeatureId = epic.Id;

        await _sut.TryDeliverCompletionAsync(task);

        Sent<GuestTextMessage>().Should().ContainSingle("факт завершения человек видит карточкой");
        Sent<UserMessageMessage>().Should().BeEmpty("во время паузы постановщик не будится ходом-реакцией");
    }

    // --- Ф2 orchestrator-guard: отложенная реакция на доклад за паузу ---

    // Эпик фичи на паузе, чей ключевой чат — чат постановщика (SourceSessionId эпика).
    private async Task<(TaskItem Task, Session Parent, TaskItem Epic)> ArrangePausedFeatureAsync(
        string epicTitle = "Фича Ф2")
    {
        var (task, parent, _) = await ArrangeDelegatedTaskAsync();
        var epic = _tasks.Create(null, task.OwnerId!, new CreateTaskRequest(epicTitle, Role: "feature"));
        epic.SourceSessionId = parent.Id;
        _tasks.SetHold(epic.Id, FeatureHoldReasons.Manual);
        task.FeatureId = epic.Id;
        return (task, parent, epic);
    }

    // Стаб чата с перехватом отправленных ходов/карточек (тот же white-box приём, что StubProcess).
    private void StubCapture(Session session, List<string> bag)
    {
        var field = typeof(SessionManager).GetProperty("_sessions",
            BindingFlags.NonPublic | BindingFlags.Instance)!;
        var entry = ((System.Collections.IDictionary)field.GetValue(_sessions)!)[session.Id]!;
        var adapter = new Mock<ILlmSessionAdapter>();
        adapter.SetupGet(a => a.Info).Returns(session);
        adapter.Setup(a => a.SendMessageAsync(It.IsAny<string>(), It.IsAny<IReadOnlyList<string>>(),
            It.IsAny<int>(), It.IsAny<bool>(), It.IsAny<string?>()))
            .Callback((string text, IReadOnlyList<string> _, int _, bool _, string? _) => bag.Add(text))
            .Returns(Task.CompletedTask);
        entry.GetType().GetField("Process")!.SetValue(entry, adapter.Object);
    }

    // Стаб чата, чей адаптер всегда кидает — TrySendAsync вернёт false (сбой доставки карточки).
    private void StubThrow(Session session)
    {
        var field = typeof(SessionManager).GetProperty("_sessions",
            BindingFlags.NonPublic | BindingFlags.Instance)!;
        var entry = ((System.Collections.IDictionary)field.GetValue(_sessions)!)[session.Id]!;
        var adapter = new Mock<ILlmSessionAdapter>();
        adapter.SetupGet(a => a.Info).Returns(session);
        adapter.Setup(a => a.SendMessageAsync(It.IsAny<string>(), It.IsAny<IReadOnlyList<string>>(),
            It.IsAny<int>(), It.IsAny<bool>())).ThrowsAsync(new InvalidOperationException("boom"));
        entry.GetType().GetField("Process")!.SetValue(entry, adapter.Object);
    }

    // (c1) Доклад на паузе: пометка отложенной реакции; снятие паузы называет доклад ровно
    // в одной карточке и снимает пометку; повторное снятие ничего не называет; цикл задачи
    // (Status/CompletedAt) путь не трогает.
    [Fact]
    public async Task Доклад_НаПаузеПометкаСнятиеПаузыНазываетДокладОдинРаз()
    {
        var (task, parent, epic) = await ArrangePausedFeatureAsync();

        await _sut.TryDeliverCompletionAsync(task);

        var delivered = _tasks.GetById(task.Id)!;
        delivered.CompletionDelivered.Should().BeTrue("CAS карточки не откладывается");
        delivered.ReportReactionPendingAt.Should().NotBeNull("реакция на доклад отложена");
        delivered.Status.Should().Be(TaskItemStatus.Done);
        Sent<GuestTextMessage>().Should().ContainSingle("карточка доклада одна");
        Sent<UserMessageMessage>().Should().BeEmpty("на паузе ход-реакция не поднимается");

        var cycleBefore = (delivered.Status, delivered.CompletedAt);
        _tasks.ClearHold(epic.Id);
        await _sut.ResumeFeatureTurnsAfterHold(epic.Id, task.OwnerId!, FeatureHoldReasons.Manual);

        var history = await _sessions.GetHistoryAsync(parent.Id);
        history.OfType<StoredTextMessage>().Count(m => m.DelegationTaskId == task.Id)
            .Should().Be(1, "карточка доклада не дублируется при снятии паузы");
        var named = history.OfType<StoredUserMessage>().Where(m => m.Text.Contains(task.Id)).ToList();
        named.Should().ContainSingle("доклад назван ровно в одной карточке снятия паузы");
        named[0].Text.Should().Contain("Доклады за паузу без реакции").And.Contain(task.Title);
        var after = _tasks.GetById(task.Id)!;
        after.ReportReactionPendingAt.Should().BeNull("пометка снята доставкой карточки");
        (after.Status, after.CompletedAt).Should().Be(cycleBefore, "снятие паузы цикл задачи не трогает");

        var namedBefore = named.Count;
        await _sut.ResumeFeatureTurnsAfterHold(epic.Id, task.OwnerId!, FeatureHoldReasons.Manual);
        var history2 = await _sessions.GetHistoryAsync(parent.Id);
        history2.OfType<StoredUserMessage>().Count(m => m.Text.Contains(task.Id))
            .Should().Be(namedBefore, "повторное снятие доклад не называет — пометки уже нет");
    }

    // (c2) Два параллельных снятия паузы одной фичи: атомарный Take называет доклад ровно
    // один раз суммарно. Мутация в копии «Take читает без снятия пометки» — красное.
    [Fact]
    public async Task Снятие_ДваПараллельныхВызова_ДокладНазванОдинРаз()
    {
        var (task, parent, epic) = await ArrangePausedFeatureAsync();
        await _sut.TryDeliverCompletionAsync(task);
        var bag = new List<string>();
        StubCapture(parent, bag);
        _tasks.ClearHold(epic.Id);

        // Барьер: оба потока доходят до Take, затем одновременно идут в общий лок TaskManager.
        var arrived = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
        var arrivals = 0;
        _tasks.ReportReactionTakeInterleaveHook = async () =>
        {
            if (Interlocked.Increment(ref arrivals) == 2) arrived.TrySetResult(true);
            await arrived.Task;
        };

        var r1 = _sut.ResumeFeatureTurnsAfterHold(epic.Id, task.OwnerId!, FeatureHoldReasons.Manual);
        var r2 = _sut.ResumeFeatureTurnsAfterHold(epic.Id, task.OwnerId!, FeatureHoldReasons.Manual);
        await Task.WhenAll(r1, r2);
        _tasks.ReportReactionTakeInterleaveHook = null;

        bag.Count(t => t.Contains(task.Id)).Should().Be(1,
            "доклад назван ровно в одной карточке — второй Take получил пусто");
    }

    // (c3) Доклад во время снятия паузы (окно между проверкой паузы и записью пометки):
    // перепроверка после записи забирает свою пометку — реакция уходит прямым ходом ровно
    // один раз, пометка снята. Мутация «убрать перепроверку паузы после записи» — красное.
    [Fact]
    public async Task Доклад_ПаузаСняласьПоХодДоклада_РеакцияПрямымХодомОдинРаз()
    {
        var (task, parent, epic) = await ArrangePausedFeatureAsync();
        _sut.ReportPauseInterleaveHook = async () =>
        {
            // Снятие паузы целиком внутри окна: Take пусто, карточка снятия уходит без докладов.
            _tasks.ClearHold(epic.Id);
            await _sut.ResumeFeatureTurnsAfterHold(epic.Id, task.OwnerId!, FeatureHoldReasons.Manual);
        };

        await _sut.TryDeliverCompletionAsync(task);
        _sut.ReportPauseInterleaveHook = null;

        _tasks.GetById(task.Id)!.ReportReactionPendingAt.Should().BeNull("пометка снята: реакция ушла прямым ходом");
        // Реакция «ушла» в обоих исходах доставки: доставленная (история) либо в очереди сессии —
        // ход карточки снятия держит чат Working, поэтому реакция встала в очередь сессии.
        var history = await _sessions.GetHistoryAsync(parent.Id);
        (history.OfType<StoredUserMessage>().Count(m => m.StaffNote == TaskExecutionService.DelegatorReactionStaffNote)
         + _sessions.GetPending(parent.Id).Count(q => q.StaffNote == TaskExecutionService.DelegatorReactionStaffNote))
            .Should().Be(1, "реакция ушла ровно один раз — прямым ходом");
    }

    // (c5) Окно гонки R-Ф2 «Take между записью пометки и перепроверкой»: поток снятия
    // паузы забирает пометку Take-ом и называет доклад в карточке снятия; перепроверка
    // докладного потока видит паузу снятой, Clear возвращает false — прямая реакция не
    // отправляется. Инвариант: доклад упомянут ровно один раз (назван в карточке +
    // реакция == 1). Мутация «игнорировать результат Clear» — красное.
    [Fact]
    public async Task Доклад_ТейкМеждуПометкойИПерепроверкой_РеакцияРовноОдинРаз()
    {
        var (task, parent, epic) = await ArrangePausedFeatureAsync();

        _sut.ReportPausePostMarkHook = async () =>
        {
            // Поток снятия паузы целиком внутри окна: Take забирает пометку, карточка называет доклад.
            _tasks.ClearHold(epic.Id);
            await _sut.ResumeFeatureTurnsAfterHold(epic.Id, task.OwnerId!, FeatureHoldReasons.Manual);
        };

        await _sut.TryDeliverCompletionAsync(task);
        _sut.ReportPausePostMarkHook = null;

        var history = await _sessions.GetHistoryAsync(parent.Id);
        var staffNote = TaskExecutionService.DelegatorReactionStaffNote;
        // «Назван в карточке снятия»: строка «Доклады за паузу…» с id задачи
        var named = history.OfType<StoredUserMessage>().Count(m =>
            m.Text.Contains("Доклады за паузу без реакции") && m.Text.Contains(task.Id));
        // «Реакция» — ход с плашкой: доставленный (история) либо в очереди сессии
        var reaction = history.OfType<StoredUserMessage>().Count(m => m.StaffNote == staffNote)
            + _sessions.GetPending(parent.Id).Count(q => q.StaffNote == staffNote);
        (named + reaction).Should().Be(1, "доклад упомянут ровно один раз — карточкой снятия, без прямой реакции");
        _tasks.GetById(task.Id)!.ReportReactionPendingAt.Should().BeNull("пометка снята Take-ом карточки снятия");
    }

    // (c4) Ключевого чата нет: карточка не ушла — пометка возвращена, исключение не выходит.
    [Fact]
    public async Task Снятие_НетКлючевогоЧата_ПометкаВозвращена()
    {
        var (task, parent, _) = await ArrangeDelegatedTaskAsync();
        var epic = _tasks.Create(null, task.OwnerId!,
            new CreateTaskRequest("Фича без ключевого чата", Role: "feature"));
        _tasks.SetHold(epic.Id, FeatureHoldReasons.Manual);
        task.FeatureId = epic.Id;
        await _sut.TryDeliverCompletionAsync(task);
        _tasks.GetById(task.Id)!.ReportReactionPendingAt.Should().NotBeNull("предусловие: пометка стоит");

        _tasks.ClearHold(epic.Id);
        await _sut.Invoking(s => s.ResumeFeatureTurnsAfterHold(epic.Id, task.OwnerId!, FeatureHoldReasons.Manual))
            .Should().NotThrowAsync();
        _tasks.GetById(task.Id)!.ReportReactionPendingAt.Should().NotBeNull("карточка не ушла — пометка возвращена");
    }

    // (c4) Пауза встала заново после Take: карточка противоречила бы состоянию — пометки возвращены.
    [Fact]
    public async Task Снятие_ПаузаВсталаЗановоПослеТейка_ПометкиВозвращены()
    {
        var (task, parent, epic) = await ArrangePausedFeatureAsync();
        await _sut.TryDeliverCompletionAsync(task);
        _tasks.ReportReactionTakeInterleaveHook = () =>
        {
            // В шове лок TaskManager свободен: пауза встаёт в окне между Take и проверкой HeldNow.
            _tasks.SetHold(epic.Id, FeatureHoldReasons.Manual);
            return Task.CompletedTask;
        };
        _tasks.ClearHold(epic.Id);

        await _sut.Invoking(s => s.ResumeFeatureTurnsAfterHold(epic.Id, task.OwnerId!, FeatureHoldReasons.Manual))
            .Should().NotThrowAsync();
        _tasks.ReportReactionTakeInterleaveHook = null;
        _tasks.GetById(task.Id)!.ReportReactionPendingAt.Should().NotBeNull("пауза заново — пометка возвращена");
    }

    // (c4) Сбой доставки карточки: пометка возвращена, исключение наружу не выходит.
    [Fact]
    public async Task Снятие_СбойДоставкиКарточки_ПометкаВозвращена()
    {
        var (task, parent, epic) = await ArrangePausedFeatureAsync();
        await _sut.TryDeliverCompletionAsync(task);
        StubThrow(parent);
        _tasks.ClearHold(epic.Id);

        await _sut.Invoking(s => s.ResumeFeatureTurnsAfterHold(epic.Id, task.OwnerId!, FeatureHoldReasons.Manual))
            .Should().NotThrowAsync("сбой доставки локализован в TrySendAsync");
        _tasks.GetById(task.Id)!.ReportReactionPendingAt.Should().NotBeNull("карточка не ушла — пометка возвращена");
    }

    // --- Адресат доклада — запустивший исполнителя, а не только создатель карточки ---

    private async Task<Session> LaunchChatAsync(TaskItem task, string name)
    {
        var persona = CreatePersona(task.OwnerId!, "Запускающий " + name);
        var chat = await _sessions.CreatePersonaChatAsync(task.OwnerId!, persona.Id, ClaudeMode.AcceptEdits, name: name);
        StubProcess(chat);
        return chat;
    }

    private async Task<(int Cards, int Reactions)> CountAsync(string sessionId)
    {
        var history = await _sessions.GetHistoryAsync(sessionId);
        return (history.OfType<StoredTextMessage>().Count(m => m.DelegationTaskId is not null),
            history.OfType<StoredUserMessage>().Count(m => m.StaffNote == TaskExecutionService.DelegatorReactionStaffNote));
    }

    [Fact]
    public async Task Доклад_ЗапускИзДругогоЧата_КарточкаИАвтоХодЗапустившему_СоздателюТолькоКарточка()
    {
        var (task, creatorChat, _) = await ArrangeDelegatedTaskAsync();
        var launcher = await LaunchChatAsync(task, "Чат запустившего");
        task.ExecutorLaunchedBySessionId = launcher.Id;
        task.ExecutorLaunchedByPersonaId = launcher.PersonaId;

        await _sut.TryDeliverCompletionAsync(task);

        (await CountAsync(launcher.Id)).Should().Be((1, 1), "запустивший ждёт результат: карточка и авто-ход");
        (await CountAsync(creatorChat.Id)).Should().Be((1, 0), "создателю — только карточка, без платного авто-хода");
    }

    [Fact]
    public async Task Доклад_ЗапускИзЧатаСоздателя_КакРаньше()
    {
        var (task, creatorChat, _) = await ArrangeDelegatedTaskAsync();
        task.ExecutorLaunchedBySessionId = creatorChat.Id;
        task.ExecutorLaunchedByPersonaId = creatorChat.PersonaId;

        await _sut.TryDeliverCompletionAsync(task);

        (await CountAsync(creatorChat.Id)).Should().Be((1, 1), "одна карточка и один авто-ход, без дубля");
    }

    [Fact]
    public async Task Доклад_ПовторныйЗапускИзТретьегоЧата_АдресатПоследнийЗапустивший()
    {
        var (task, creatorChat, _) = await ArrangeDelegatedTaskAsync();
        var first = await LaunchChatAsync(task, "Первый");
        var last = await LaunchChatAsync(task, "Третий");
        task.ExecutorLaunchedBySessionId = first.Id;
        task.ExecutorLaunchedByPersonaId = first.PersonaId;
        // повторный запуск перезаписывает поля — так делает tasks.Update в tasks_run_executor
        _tasks.Update(task.Id, new UpdateTaskRequest(
            ExecutorLaunchedBySessionId: last.Id, ExecutorLaunchedByPersonaId: last.PersonaId));

        await _sut.TryDeliverCompletionAsync(task);

        (await CountAsync(last.Id)).Should().Be((1, 1));
        (await CountAsync(first.Id)).Should().Be((0, 0));
        (await CountAsync(creatorChat.Id)).Should().Be((1, 0));
    }

    [Fact]
    public async Task Доклад_ЧатИсполнительВынесенВКорень_НеУходитНикомуДажеПриЖивомЗапустившем()
    {
        var (task, creatorChat, _) = await ArrangeDelegatedTaskAsync();
        var launcher = await LaunchChatAsync(task, "Чат запустившего");
        var executorChat = await LaunchChatAsync(task, "Чат исполнителя");
        executorChat.ParentDetached = true;
        task.LinkedSessionId = executorChat.Id;
        task.ExecutorLaunchedBySessionId = launcher.Id;
        task.ExecutorLaunchedByPersonaId = launcher.PersonaId;

        await _sut.TryDeliverCompletionAsync(task);

        (await CountAsync(launcher.Id)).Should().Be((0, 0));
        (await CountAsync(creatorChat.Id)).Should().Be((0, 0));
        (await CountAsync(executorChat.Id)).Should().Be((0, 0));
    }

    // --- Адресат по цепочке: планировщик/QA создают и запускают задачи, доклад идёт оркестратору ---

    private sealed record Team(string OwnerId, Session Sofya, Session Egor, Session Vera, Persona Denis);

    private async Task<Team> ArrangeTeamAsync()
    {
        var user = _userStore.Add("chain-owner", "password123", "user");
        async Task<Session> Chat(string name)
        {
            var chat = await _sessions.CreatePersonaChatAsync(user.Id,
                CreatePersona(user.Id, name).Id, ClaudeMode.AcceptEdits, name: name);
            StubProcess(chat);
            return chat;
        }
        return new Team(user.Id, await Chat("Софья"), await Chat("Егор"), await Chat("Вера"),
            CreatePersona(user.Id, "Денис"));
    }

    // Задача, которую исполняет чат executorChat (планировщик/QA), поставленная из source и запущенная launchedBy.
    // finished: true — задача координатора ЗАКРЫТА (Status = Done): подъём по цепочке с неё продолжается
    // (доклад идёт выше). finished: false — задача ещё открыта (Status = Todo): координатор ждёт доклад,
    // подъём на нём останавливается. ClaudeResult проставляется в обоих случаях, т.к. ход координатора
    // завершился — но адресат определяется по Status, а не по ClaudeResult (см. ResolveAddressee).
    private TaskItem MakeExecuting(Team team, Session executorChat, string? sourceId, string? launchedById,
        string? reportTo = null, bool finished = false)
    {
        var t = _tasks.Create(null, team.OwnerId, new CreateTaskRequest("План " + executorChat.Name,
            ReportToSessionId: reportTo));
        _tasks.MarkClaudeStarted(t.Id, executorChat.Id, DateTime.UtcNow);
        if (finished) _tasks.MarkClaudeResult(t.Id, "success");
        var task = _tasks.GetById(t.Id)!;
        task.SourceSessionId = sourceId;
        task.ExecutorLaunchedBySessionId = launchedById;
        if (finished) task.Status = TaskItemStatus.Done;
        return task;
    }

    // Лист цепочки: задачу создал чат creatorChat, исполнил Денис, доклад готов уходить
    private TaskItem MakeLeaf(Team team, Session creatorChat, string? reportTo, string? launchedById)
    {
        var t = _tasks.Create(null, team.OwnerId, new CreateTaskRequest("Лист", ReportToSessionId: reportTo));
        _tasks.MarkClaudeStarted(t.Id, "leaf-executor-session", DateTime.UtcNow);
        _tasks.MarkClaudeResult(t.Id, "success");
        var task = _tasks.GetById(t.Id)!;
        task.CreatedByPersonaId = creatorChat.PersonaId;
        task.PersonaId = team.Denis.Id;
        task.SourceSessionId = creatorChat.Id;
        task.ExecutorLaunchedBySessionId = launchedById;
        task.ResultMarkdown = "Готово.";
        task.Status = TaskItemStatus.Done;
        return task;
    }

    [Fact]
    public async Task Доклад_ПланировщикСоздалСофьяЗапустила_КарточкаИАвтоХодСофье_ПланировщикуТолькоКарточка()
    {
        var team = await ArrangeTeamAsync();
        MakeExecuting(team, team.Egor, team.Sofya.Id, team.Sofya.Id);
        var leaf = MakeLeaf(team, team.Egor, reportTo: team.Sofya.Id, launchedById: team.Sofya.Id);

        await _sut.TryDeliverCompletionAsync(leaf);

        (await CountAsync(team.Sofya.Id)).Should().Be((1, 1));
        (await CountAsync(team.Egor.Id)).Should().Be((1, 0));
    }

    [Fact]
    public async Task Доклад_ПланировщикСоздалЧеловекЗапустилИзUI_АдресатReportToSessionId()
    {
        var team = await ArrangeTeamAsync();
        var leaf = MakeLeaf(team, team.Egor, reportTo: team.Sofya.Id, launchedById: null);

        await _sut.TryDeliverCompletionAsync(leaf);

        (await CountAsync(team.Sofya.Id)).Should().Be((1, 1));
        (await CountAsync(team.Egor.Id)).Should().Be((1, 0));
    }

    [Fact]
    public async Task Доклад_ПланировщикСамЗапустилИсполнителя_ЕгоЗадачаВРаботе_ДокладПланировщику()
    {
        var team = await ArrangeTeamAsync();
        MakeExecuting(team, team.Egor, team.Sofya.Id, team.Sofya.Id);
        var leaf = MakeLeaf(team, team.Egor, reportTo: null, launchedById: team.Egor.Id);

        await _sut.TryDeliverCompletionAsync(leaf);

        (await CountAsync(team.Egor.Id)).Should().Be((1, 1), "Егор ещё исполняет свою задачу и ждёт итога — он координатор");
        (await CountAsync(team.Sofya.Id)).Should().Be((0, 0));
    }

    [Fact]
    public async Task Доклад_ПланировщикСамЗапустилИсполнителя_ЕгоЗадачаЗавершена_ПодъёмДоСофьи()
    {
        var team = await ArrangeTeamAsync();
        MakeExecuting(team, team.Egor, team.Sofya.Id, team.Sofya.Id, finished: true);
        var leaf = MakeLeaf(team, team.Egor, reportTo: null, launchedById: team.Egor.Id);

        await _sut.TryDeliverCompletionAsync(leaf);

        (await CountAsync(team.Sofya.Id)).Should().Be((1, 1));
        (await CountAsync(team.Egor.Id)).Should().Be((1, 0));
    }

    // --- Задача фичи: доклад всегда в ключевой чат фичи (оркестратору) ---

    // Эпик фичи с ключевым чатом key (SourceSessionId — первое звено цепочки); лист — шаг этой фичи
    private (TaskItem Epic, TaskItem Leaf) MakeFeatureLeaf(Team team, Session key, Session creatorChat,
        string? reportTo, string? launchedById, string role = TaskRoles.Step)
    {
        var epic = _tasks.Create(null, team.OwnerId, new CreateTaskRequest("Фича", Role: TaskRoles.Feature));
        epic.SourceSessionId = key.Id;
        var leaf = MakeLeaf(team, creatorChat, reportTo, launchedById);
        leaf.FeatureId = epic.Id;
        leaf.Role = role;
        return (epic, leaf);
    }

    [Fact]
    public async Task Доклад_ШагФичи_ЗапущенЧеловекомИзUI_УходитВКлючевойЧатАНеПланировщику()
    {
        var team = await ArrangeTeamAsync();
        var (_, leaf) = MakeFeatureLeaf(team, key: team.Sofya, creatorChat: team.Egor,
            reportTo: team.Egor.Id, launchedById: null);

        await _sut.TryDeliverCompletionAsync(leaf);

        (await CountAsync(team.Sofya.Id)).Should().Be((1, 1), "ключевой чат фичи — адресат отчёта шага");
        // Планировщик — создатель задачи: ему остаётся карточка без авто-хода (как раньше у создателя)
        (await CountAsync(team.Egor.Id)).Should().Be((1, 0));
    }

    [Fact]
    public async Task Доклад_ШагФичи_ЗапустившийКоординаторЖдёт_ДокладЕму_АнеВКлючевойЧат()
    {
        var team = await ArrangeTeamAsync();
        MakeExecuting(team, team.Egor, team.Sofya.Id, team.Sofya.Id);
        var (_, leaf) = MakeFeatureLeaf(team, key: team.Sofya, creatorChat: team.Egor,
            reportTo: null, launchedById: team.Egor.Id);

        await _sut.TryDeliverCompletionAsync(leaf);

        (await CountAsync(team.Egor.Id)).Should().Be((1, 1), "подзадачи внутри шага докладывают координатору");
        (await CountAsync(team.Sofya.Id)).Should().Be((0, 0));
    }

    [Fact]
    public async Task Доклад_ШагФичи_ВсеЗвеньяКлючевойЦепочкиМертвы_ПрежняяЦепочка()
    {
        var team = await ArrangeTeamAsync();
        var (epic, leaf) = MakeFeatureLeaf(team, key: team.Sofya, creatorChat: team.Egor,
            reportTo: team.Egor.Id, launchedById: null);
        epic.SourceSessionId = "удалённый-чат";

        await _sut.TryDeliverCompletionAsync(leaf);

        (await CountAsync(team.Egor.Id)).Should().Be((1, 1), "ключевого чата нет — адресат ReportToSessionId, как до правки");
        (await CountAsync(team.Sofya.Id)).Should().Be((0, 0));
    }

    [Fact]
    public async Task Доклад_ЭпикФичи_НеУходитВКлючевойЧат_ПрежняяЦепочка()
    {
        var team = await ArrangeTeamAsync();
        var (epic, leaf) = MakeFeatureLeaf(team, key: team.Sofya, creatorChat: team.Egor,
            reportTo: team.Egor.Id, launchedById: null, role: TaskRoles.Feature);
        leaf.FeatureId = null; // у эпика FeatureId нет

        await _sut.TryDeliverCompletionAsync(leaf);

        (await CountAsync(team.Egor.Id)).Should().Be((1, 1), "эпик — не шаг: правило ключевого чата к нему не применяется");
        (await CountAsync(team.Sofya.Id)).Should().Be((0, 0));
        epic.Should().NotBeNull();
    }

    [Fact]
    public async Task Доклад_СоздательНеИсполнитель_КакПослеЗапускаИзЧата()
    {
        var team = await ArrangeTeamAsync();
        var leaf = MakeLeaf(team, team.Sofya, reportTo: null, launchedById: null);

        await _sut.TryDeliverCompletionAsync(leaf);

        (await CountAsync(team.Sofya.Id)).Should().Be((1, 1));
        (await CountAsync(team.Egor.Id)).Should().Be((0, 0));
    }

    [Fact]
    public async Task Доклад_ЦепочкаИзДвухУровней_ДоСофьи()
    {
        var team = await ArrangeTeamAsync();
        MakeExecuting(team, team.Egor, team.Sofya.Id, team.Sofya.Id);
        MakeExecuting(team, team.Vera, team.Egor.Id, team.Egor.Id, finished: true);
        var leaf = MakeLeaf(team, team.Vera, reportTo: null, launchedById: team.Vera.Id);

        await _sut.TryDeliverCompletionAsync(leaf);

        (await CountAsync(team.Sofya.Id)).Should().Be((1, 1));
        (await CountAsync(team.Egor.Id)).Should().Be((0, 0));
        (await CountAsync(team.Vera.Id)).Should().Be((1, 0), "создателю листа — только карточка");
    }

    [Fact]
    public async Task Доклад_РодительскаяСессияМертва_ОткатНаПоследнююЖивуюБезПадения()
    {
        var team = await ArrangeTeamAsync();
        MakeExecuting(team, team.Egor, "ghost-session", "ghost-session");
        var leaf = MakeLeaf(team, team.Egor, reportTo: "ghost-session", launchedById: team.Egor.Id);

        await _sut.TryDeliverCompletionAsync(leaf);

        (await CountAsync(team.Egor.Id)).Should().Be((1, 1), "цепочка оборвалась на Егоре — он последняя живая сессия");
    }

    [Fact]
    public async Task Доклад_ReportToМёртвый_ОткатНаСоздателяКарточки()
    {
        var team = await ArrangeTeamAsync();
        var leaf = MakeLeaf(team, team.Egor, reportTo: "ghost-session", launchedById: null);

        await _sut.TryDeliverCompletionAsync(leaf);

        (await CountAsync(team.Egor.Id)).Should().Be((1, 1));
    }

    [Fact]
    public async Task Доклад_ЦиклВЦепочке_НеВисит()
    {
        var team = await ArrangeTeamAsync();
        MakeExecuting(team, team.Egor, team.Vera.Id, team.Vera.Id, finished: true);
        MakeExecuting(team, team.Vera, team.Egor.Id, team.Egor.Id);
        var leaf = MakeLeaf(team, team.Egor, reportTo: null, launchedById: team.Egor.Id);

        await _sut.TryDeliverCompletionAsync(leaf).WaitAsync(TimeSpan.FromSeconds(10));

        (await CountAsync(team.Vera.Id)).Should().Be((1, 1), "цикл Егор → Вера → Егор останавливается на Вере");
    }

    // --- Сценарий бага 17.10: доклад шага уходит координатору, а не на уровень выше ---
    // A (чат без задачи) запустил координатора S; S (своя задача ещё открыта) запускает
    // исполнителя D. Доклад D обязан остаться у S: S — координатор, и пока его задача не
    // закрыта, он сам ждёт результат. Старая эвристика (IsAwaitingResult) гасла после ПЕРВОГО
    // хода S (ClaudeResult=success) и поднимала доклад к A, минуя S.

    // sTaskDone: false — задача S ещё открыта (InProgress); true — S закрыл задачу (Done).
    private async Task<(Session A, Session S, TaskItem Leaf)> ArrangeCoordinatorChainAsync(bool sTaskDone)
    {
        var team = await ArrangeTeamAsync();
        // A — чат, из которого запущен координатор; задачи у него нет
        var a = await _sessions.CreatePersonaChatAsync(team.OwnerId,
            CreatePersona(team.OwnerId, "Оркестратор").Id, ClaudeMode.AcceptEdits, name: "Чат A");
        StubProcess(a);
        var s = team.Sofya;
        // Задача координатора S: запущена из A, первый ход завершён (ClaudeResult=success)
        var st = _tasks.Create(null, team.OwnerId, new CreateTaskRequest("Оркестровка " + s.Name));
        _tasks.MarkClaudeStarted(st.Id, s.Id, DateTime.UtcNow);
        _tasks.MarkClaudeResult(st.Id, "success");
        var sTask = _tasks.GetById(st.Id)!;
        sTask.SourceSessionId = a.Id;
        sTask.ExecutorLaunchedBySessionId = a.Id;
        sTask.Status = sTaskDone ? TaskItemStatus.Done : TaskItemStatus.InProgress;
        // Лист: шаг, который S создала и сама запустила; Денис (D) его исполнил
        var leaf = MakeLeaf(team, s, reportTo: null, launchedById: s.Id);
        return (a, s, leaf);
    }

    [Fact]
    public async Task Доклад_КоординаторСОткрытойЗадачей_АвтоХодКоординатору_НеНаУровеньВыше()
    {
        var (a, s, leaf) = await ArrangeCoordinatorChainAsync(sTaskDone: false);

        await _sut.TryDeliverCompletionAsync(leaf);

        // S — координатор с открытой задачей: доклад (карточка + авто-ход) остаётся у него
        (await CountAsync(s.Id)).Should().Be((1, 1), "координатор с открытой задачей получает карточку и авто-ход");
        // A — запустивший координатора, но не адресат: авто-хода не получает
        (await CountAsync(a.Id)).Should().Be((0, 0), "доклад не поднимается на уровень выше, минуя координатора");
    }

    [Fact]
    public async Task Доклад_КоординаторСЗакрытойЗадачей_ПодъёмКЗапустившему()
    {
        var (a, s, leaf) = await ArrangeCoordinatorChainAsync(sTaskDone: true);

        await _sut.TryDeliverCompletionAsync(leaf);

        // S закрыл задачу (Done) — подъём продолжается: авто-ход идёт A (запустившему)
        (await CountAsync(a.Id)).Should().Be((1, 1), "задача координатора закрыта — доклад поднимается к запустившему");
        // S — создатель листа, но не адресат: только карточка, сам ход-реакция — S.
        (await CountAsync(s.Id)).Should().Be((1, 0), "создателю листа — только карточка");
    }

    // --- Ф1 (orchestrator-guard): журнал причин гашения доклада задач фичи -------------------
    //
    // Каждая точка гашения ReportToDelegatorAsync пишет report_suppressed (Reason = машинный
    // код) для задачи с FeatureId; задача без фичи журнала не получает вовсе. Константы кодов —
    // DelegatorReportSuppressReasons; приёмка c1: по одному тесту на код.

    // Эпик + привязка шага к нему: журнал фичи начинает жить.
    private TaskItem WithFeature(TaskItem task)
    {
        var epic = _tasks.Create(null, task.OwnerId!, new CreateTaskRequest("Фича", Role: "feature"));
        task.FeatureId = epic.Id;
        return epic;
    }

    // Записи report_suppressed журнала фичи по эпику (весь temp-журнал у одного владельца).
    private List<FeatureJournalEntry> SuppressedOf(string ownerId, string featureId) =>
        _journal.Read(ownerId, featureId).Entries
            .Where(e => e.Kind == "report_suppressed").ToList();

    [Fact]
    public async Task Гашение_NotDelegated_ПишетКодВЖурналФичи()
    {
        var (task, _, _) = await ArrangeDelegatedTaskAsync();
        var epic = WithFeature(task);
        task.SourceSessionId = null; // задача не делегирована из чата — первая точка гашения

        await _sut.TryDeliverCompletionAsync(task);

        SuppressedOf(task.OwnerId!, epic.Id).Should().ContainSingle()
            .Which.Reason.Should().Be(TaskExecutionService.DelegatorReportSuppressReasons.NotDelegated);
    }

    [Fact]
    public async Task Гашение_ParentDetached_ПишетКодВЖурналФичи()
    {
        var (task, _, _) = await ArrangeDelegatedTaskAsync();
        var epic = WithFeature(task);
        var executorChat = await LaunchChatAsync(task, "Чат исполнителя");
        task.LinkedSessionId = executorChat.Id;
        executorChat.ParentDetached = true;

        await _sut.TryDeliverCompletionAsync(task);

        SuppressedOf(task.OwnerId!, epic.Id).Should().ContainSingle()
            .Which.Reason.Should().Be(TaskExecutionService.DelegatorReportSuppressReasons.ParentDetached);
    }

    [Fact]
    public async Task Гашение_NoTargetChat_ПишетКодВЖурналФичи()
    {
        var (task, _, _) = await ArrangeDelegatedTaskAsync();
        var epic = WithFeature(task);
        // Адресат разваливается: живой чат-исполнитель без задачи (не резолвится в родителя),
        // ключевая цепочка эпика и ReportTo — мёртвые.
        var executorChat = await LaunchChatAsync(task, "Чат исполнителя");
        task.LinkedSessionId = executorChat.Id;
        epic.SourceSessionId = "ghost-key-chat";
        task.ReportToSessionId = "ghost-report-chat";

        await _sut.TryDeliverCompletionAsync(task);

        SuppressedOf(task.OwnerId!, epic.Id).Should().ContainSingle()
            .Which.Reason.Should().Be(TaskExecutionService.DelegatorReportSuppressReasons.NoTargetChat);
    }

    [Fact]
    public async Task Гашение_NoChatNoPersona_ПишетКодВЖурналФичи()
    {
        var (task, _, _) = await ArrangeDelegatedTaskAsync();
        var epic = WithFeature(task);
        task.CreatedByPersonaId = null;          // постановщика-персоны нет
        epic.SourceSessionId = "ghost-key-chat"; // ключевая цепочка мёртвая
        task.ReportToSessionId = "ghost-report-chat";
        task.SourceSessionId = "ghost-source";   // живой родитель заменён мёртвым

        await _sut.TryDeliverCompletionAsync(task);

        SuppressedOf(task.OwnerId!, epic.Id).Should().ContainSingle()
            .Which.Reason.Should().Be(TaskExecutionService.DelegatorReportSuppressReasons.NoChatNoPersona);
    }

    [Fact]
    public async Task Гашение_FeaturePaused_ПишетКодВЖурналФичи()
    {
        var (task, _, _) = await ArrangeDelegatedTaskAsync();
        var epic = WithFeature(task);
        _tasks.SetHold(epic.Id, FeatureHoldReasons.Manual);

        await _sut.TryDeliverCompletionAsync(task);

        SuppressedOf(task.OwnerId!, epic.Id).Should().ContainSingle()
            .Which.Reason.Should().Be(TaskExecutionService.DelegatorReportSuppressReasons.FeaturePaused);
    }

    [Fact]
    public async Task Гашение_NoDelegatorPersona_ПишетКодВЖурналФичи()
    {
        var (task, parent, _) = await ArrangeDelegatedTaskAsync();
        var epic = WithFeature(task);
        task.CreatedByPersonaId = null;          // постановщика-персоны нет
        epic.SourceSessionId = "ghost-key-chat"; // ключевая цепочка мёртвая
        task.ReportToSessionId = "ghost-report-chat";

        await _sut.TryDeliverCompletionAsync(task);

        SuppressedOf(task.OwnerId!, epic.Id).Should().ContainSingle()
            .Which.Reason.Should().Be(TaskExecutionService.DelegatorReportSuppressReasons.NoDelegatorPersona);
    }

    [Fact]
    public async Task Гашение_GroupWithoutDelegator_ПишетКодВЖурналФичи()
    {
        var (task, parent, _) = await ArrangeDelegatedTaskAsync();
        var epic = WithFeature(task);
        // Чат-адресат групповой (2 участника), постановщика среди них нет.
        parent.Participants = ["другой-участник", "второй-участник"];

        await _sut.TryDeliverCompletionAsync(task);

        SuppressedOf(task.OwnerId!, epic.Id).Should().ContainSingle()
            .Which.Reason.Should().Be(TaskExecutionService.DelegatorReportSuppressReasons.GroupWithoutDelegator);
    }

    [Fact]
    public async Task Гашение_ЗадачаБезФичи_ЖурналНеПишется()
    {
        var (task, _, _) = await ArrangeDelegatedTaskAsync();
        task.SourceSessionId = null; // тот же путь гашения, что в тесте NotDelegated выше

        await _sut.TryDeliverCompletionAsync(task);

        // Задача без фичи не создаёт ни записи, ни каталога журнала.
        var journalDir = Path.Combine(_dir, "feature-journal");
        Directory.Exists(journalDir).Should().BeFalse();
    }

    // --- Ф1: фичевая ветка промпта реакции (критерий c2) --------------------------------------

    [Fact]
    public void Промпт_ЗадачаБезФичи_ТекстБайтВБайтПрежний()
    {
        var task = new TaskItem { Id = "t1", Title = "Задача", FeatureId = null };

        var expected = "Исполнитель-Claude (без персоны) завершил делегированную тобой задачу «Задача» (id: t1). " +
            "Отчёт исполнителя уже показан выше в ленте — пересказывать его не нужно.\n\n" +
            "Реши, что дальше: продолжаем работу (скажи, что делаешь), ставим новую задачу " +
            "или работа по этой линии закрыта. Пиши только решение и следующий шаг.\n\n" +
            "Решать нечего — ответь ровно <no-reply/> и больше ничем: тогда реплика в ленте не появится.";

        TaskExecutionService.BuildDelegatorReactionPrompt(task, executor: null).Should().Be(expected);
    }

    [Fact]
    public void Промпт_ЗадачаФичи_БезМаркераМолчания_СAwaitingHuman()
    {
        var task = new TaskItem { Id = "t2", Title = "Шаг фичи", FeatureId = "epic-1" };

        var prompt = TaskExecutionService.BuildDelegatorReactionPrompt(task, executor: null);

        prompt.Should().NotContain(TeamProtocolMarkers.NoReplyMarker);
        prompt.Should().Contain("awaitingHuman");
        prompt.Should().Contain("tasks_create");
        prompt.Should().Contain("tasks_run_executor");
    }

    // --- Ф1: сбой журнала не роняет доклад; CAS даёт ровно одну запись (критерий c4) ----------

    [Fact]
    public async Task Гашение_СбойЖурнала_ДокладДоставляется()
    {
        var (task, _, _) = await ArrangeDelegatedTaskAsync();
        var epic = WithFeature(task);
        _tasks.SetHold(epic.Id, FeatureHoldReasons.Manual); // сценарий feature_paused

        // Журнал бросает при записи: сбой диска не выходит наружу и не отменяет доклад.
        _journal.JournalAppending = _ => throw new IOException("сбой диска");
        try
        {
            var act = () => _sut.TryDeliverCompletionAsync(task);
            await act.Should().NotThrowAsync();

            Sent<GuestTextMessage>().Should().ContainSingle("карточка доклада доставлена");
            _tasks.GetById(task.Id)!.CompletionDelivered.Should().BeTrue("CAS доставки не откатывается сбоем журнала");
        }
        finally
        {
            _journal.JournalAppending = null;
        }
    }

    [Fact]
    public async Task Гашение_ДваПараллельныхДоклада_РовноОднаЗапись()
    {
        var (task, _, _) = await ArrangeDelegatedTaskAsync();
        var epic = WithFeature(task);
        _tasks.SetHold(epic.Id, FeatureHoldReasons.Manual); // путь до точки гашения pause

        // Оба потока дойдут до CAS и точки гашения: первый пишет журнал медленно (шов),
        // второй успевает дойти до CAS и отфильтроваться — CAS даёт ровно одну запись.
        _journal.JournalAppending = _ => Thread.Sleep(300);
        try
        {
            var t1 = Task.Run(() => _sut.TryDeliverCompletionAsync(task));
            var t2 = Task.Run(() => _sut.TryDeliverCompletionAsync(task));
            await Task.WhenAll(t1, t2);

            SuppressedOf(task.OwnerId!, epic.Id).Should().ContainSingle("CAS TryMarkCompletionDelivered защищает запись");
        }
        finally
        {
            _journal.JournalAppending = null;
        }
    }

    // --- S1: порядок и персист сдачи step/rework ----------------------------------------------

    // Окно W1: сбой записи карточки НЕ занимает замок доставки. В старом порядке CAS занимался
    // первым, и после сбоя записи страховка видела CompletionDelivered=true и молчала — карточки
    // не было никогда. Теперь замок свободен, и повторная доставка даёт ровно одну карточку.
    [Fact]
    public async Task Доклад_СбойЗаписиКарточки_ЗамокСвободен_ПовторДаётОднуКарточку()
    {
        var (task, parent, _) = await ArrangeDelegatedTaskAsync();
        var failed = false;
        _sut.ReportCardWriteHook = _ =>
        {
            if (!failed) { failed = true; throw new IOException("история недоступна"); }
            return Task.CompletedTask;
        };

        await _sut.TryDeliverCompletionAsync(task);

        _tasks.GetById(task.Id)!.CompletionDelivered.Should()
            .BeFalse("карточка не записана — замок доставки не занимается");
        (await CountAsync(parent.Id)).Should().Be((0, 0));

        // Страховка/сверка повторяет доставку — карточка записывается с этого раза.
        await _sut.TryDeliverCompletionAsync(_tasks.GetById(task.Id)!);

        _tasks.GetById(task.Id)!.CompletionDelivered.Should().BeTrue();
        (await CountAsync(parent.Id)).Should().Be((1, 1), "ровно одна карточка и одна реакция");
    }

    // Гонка двух доставок одной задачи (R из конца хода и D из Update, плюс страховка): карточка
    // пишется ДО замка, но дедуп AppendStoredOnceAsync оставляет одну, а CAS пропускает ровно
    // одну реакцию. Барьер стоит между записью карточки и занятием замка.
    [Fact]
    public async Task Доклад_ДвеОдновременныеДоставки_ОднаКарточкаИОднаРеакция()
    {
        var (task, parent, _) = await ArrangeDelegatedTaskAsync();
        var gate = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var arrived = 0;
        _sut.CompletionCardWrittenHook = async () =>
        {
            if (Interlocked.Increment(ref arrived) == 2) gate.TrySetResult();
            await gate.Task;
        };

        await Task.WhenAll(
            Task.Run(() => _sut.TryDeliverCompletionAsync(task)),
            Task.Run(() => _sut.TryDeliverCompletionAsync(task)));

        (await CountAsync(parent.Id)).Should().Be((1, 1),
            "карточка дедуплицируется по циклу сдачи, реакцию держит CAS");
    }

    // --- Ф1: полный путь «ход-реакция → событие шины → журнал» (критерий c3) ------------------
    //
    // TryDeliverCompletionAsync доставляет ход-реакцию (reportTaskId через очередь), симуляция
    // конца хода публикует turn/delegator-reaction, подписчик пишет report_silent и ставит
    // «ждёт человека» на эпике. Режимы: молчание (пустой буфер стрижки) и текст — не пишет.

    [Fact]
    public async Task ХодРеакции_МолчаниеБезДействий_ReportSilentИЭпикЖдёт()
    {
        var (task, parent, _) = await ArrangeDelegatedTaskAsync();
        var epic = WithFeature(task);
        epic.SourceSessionId = parent.Id; // ключевой чат фичи — чат постановщика
        _ = new DelegatorReactionSubscriber(_tasks, _journal, _sessionBus);

        await _sut.TryDeliverCompletionAsync(task); // ход-реакция доставлен stub-адаптеру

        // Конец хода без текста: буфер стрижки пуст → Silent=true, событие публикуется.
        await _sessions.OnMessageQueuedAsync(parent.Id, new TurnAccumulator(new List<StoredMessage>()),
            new ResultMessage("success", 1, 1, null, null)).WaitAsync(TimeSpan.FromSeconds(5));

        var silent = _journal.Read(task.OwnerId!, epic.Id).Entries
            .Should().ContainSingle(e => e.Kind == "report_silent").Which;
        silent.TaskId.Should().Be(task.Id);
        silent.SessionId.Should().Be(parent.Id);
        var epicAfter = _tasks.GetById(epic.Id)!;
        epicAfter.AwaitingHumanSince.Should().NotBeNull();
        epicAfter.AwaitingHumanReason.Should().Contain(task.Title);
    }

    [Fact]
    public async Task ХодРеакции_ТекстРешения_ReportSilentНеПишется()
    {
        var (task, parent, _) = await ArrangeDelegatedTaskAsync();
        var epic = WithFeature(task);
        epic.SourceSessionId = parent.Id;
        _ = new DelegatorReactionSubscriber(_tasks, _journal, _sessionBus);

        await _sut.TryDeliverCompletionAsync(task);

        // Ход ответил текстом («одна-две строки решения») — видимый текст → Silent=false.
        var acc = new TurnAccumulator(new List<StoredMessage>());
        await _sessions.OnMessageQueuedAsync(parent.Id, acc, new TextDeltaMessage("решение: берём следующий шаг"));
        await _sessions.OnMessageQueuedAsync(parent.Id, acc, new ResultMessage("success", 1, 1, null, null))
            .WaitAsync(TimeSpan.FromSeconds(5));

        _journal.Read(task.OwnerId!, epic.Id).Entries.Should().NotContain(e => e.Kind == "report_silent");
        _tasks.GetById(epic.Id)!.AwaitingHumanSince.Should().BeNull();
    }

    // ─── Фича 446f75cc: подсказка оркестратору после доклада (c3/c4, И1–И6) ─────

    // Фичевая задача с подтверждённым маршрутом и слепком: источник подсказки "stage"
    // (текст этапа актуален). Маршрут — один этап step-1, линия back.
    private async Task<(TaskItem Task, Session Parent, TaskItem Epic)> ArrangeFeatureReportAsync(
        string? stageText = "сверь критерии", string epicTitle = "Фича H",
        SessionStatus parentStatus = SessionStatus.Active, string role = TaskRoles.Step,
        Dictionary<string, string>? stageVariants = null)
    {
        var (task, parent, _) = await ArrangeDelegatedTaskAsync(parentStatus);
        var epic = _tasks.Create(null, task.OwnerId!, new CreateTaskRequest(epicTitle, Role: TaskRoles.Feature));
        epic.SourceSessionId = parent.Id;
        epic.Workflow = new FeatureWorkflow
        {
            TemplateId = "tpl", Scope = "global", ConfirmedVersion = 1, ConfirmedAt = DateTime.UtcNow,
            Stages = [new RouteStage { Id = "step-1", Role = role, Lane = role == TaskRoles.Step ? "back" : null }],
        };
        task.FeatureId = epic.Id;
        task.Role = role;
        task.Lane = role == TaskRoles.Step ? "back" : null;
        task.Stage = new StageSnapshot
        {
            Role = role, StageId = "step-1", Lane = task.Lane, OnReportPrompt = stageText,
            OnReportPromptsByOutcome = stageVariants,
        };
        return (task, parent, epic);
    }

    // Вторая задача ВТОРОЙ фичи — тот же чат постановщика и те же персоны (И1: два
    // эпика одного чата; подсказка берёт эпик по task.FeatureId, а не из чата).
    private TaskItem ArrangeSecondFeatureTaskInChat(
        (TaskItem Task, Session Parent, TaskItem Epic) first, string epicTitle, string stageText)
    {
        // Роль step с featureId при создании требует валидацию (ValidateFeatureFields) —
        // эпик ещё без маршрута. Берём тот же приём, что в ArrangeFeatureReportAsync:
        // связь с фичей проставляется в памяти после создания.
        var taskB = _tasks.Create(null, first.Task.OwnerId!, new CreateTaskRequest("Задача Б"));
        _tasks.MarkClaudeStarted(taskB.Id, "executor-session-b", DateTime.UtcNow);
        _tasks.MarkClaudeResult(taskB.Id, "success");
        taskB.CreatedByPersonaId = first.Task.CreatedByPersonaId;
        taskB.PersonaId = first.Task.PersonaId;
        taskB.SourceSessionId = first.Parent.Id;
        taskB.ResultMarkdown = "Итог Б.";
        taskB.Status = TaskItemStatus.Done;
        var epicB = _tasks.Create(null, taskB.OwnerId!, new CreateTaskRequest(epicTitle, Role: TaskRoles.Feature));
        epicB.SourceSessionId = first.Parent.Id;
        epicB.Workflow = new FeatureWorkflow
        {
            TemplateId = "tpl", Scope = "global", ConfirmedVersion = 1, ConfirmedAt = DateTime.UtcNow,
            Stages = [new RouteStage { Id = "step-1", Role = TaskRoles.Step, Lane = "back" }],
        };
        taskB.FeatureId = epicB.Id;
        taskB.Role = TaskRoles.Step;
        taskB.Lane = "back";
        taskB.Stage = new StageSnapshot
        {
            Role = TaskRoles.Step, StageId = "step-1", Lane = "back", OnReportPrompt = stageText,
        };
        return taskB;
    }

    // Прямая сдача при включённом тумблере: РОВНО ОДИН блок подсказки в хвосте реакции
    // и запись report_hint в журнале (TaskId, StageId, источник, длина).
    [Fact]
    public async Task Доклад_ТумблерВкл_ПрямаяСдачаОдинБлокПодсказки()
    {
        var (task, _, epic) = await ArrangeFeatureReportAsync();
        _sut.ReportHintsEnabled = true;

        await _sut.TryDeliverCompletionAsync(task);

        var reaction = Sent<UserMessageMessage>().Should().ContainSingle().Subject;
        reaction.Text.Should().Contain(OrchestratorReportHint.Header);
        reaction.Text.Split(OrchestratorReportHint.Header).Should().HaveCount(2, "один блок на доклад (И6)");
        reaction.Text.Should().Contain("сверь критерии", "текст этапа едет в хвосте реакции");
        reaction.Text.Should().Contain("на момент доклада");

        var hint = _journal.Read(task.OwnerId!, epic.Id).Entries
            .Should().ContainSingle(e => e.Kind == "report_hint").Subject;
        hint.TaskId.Should().Be(task.Id);
        hint.Stage.Should().Be("step-1");
        hint.Reason.Should().Be(OrchestratorReportHint.SourceStage);
        hint.HintLength.Should().BeGreaterThan(0, "длина текста подсказки — метрика пилота A/B");
    }

    // Врезка предиката 61b051c8: точка доставки определяет признак поиска
    // SearchReviewPair.IsSearchStage(task) (роль review + флаг NoVerdict слепка), а не
    // константой — поиск получает правило кандидатов и не читает указаний выставлять
    // вердикт. Мутация: вернуть isSearch: false — этот тест краснеет (в блоке правило
    // нейтрального ревью, а не поиска).
    [Fact]
    public async Task Доклад_ТумблерВкл_ПоискПоПредикату_ПравилоКандидатовВДоставке()
    {
        var (task, _, _) = await ArrangeFeatureReportAsync(role: TaskRoles.Review);
        task.Stage!.NoVerdict = true; // флаг поиска 61b051c8 в слепке
        _sut.ReportHintsEnabled = true;

        await _sut.TryDeliverCompletionAsync(task);

        var reaction = Sent<UserMessageMessage>().Should().ContainSingle().Subject;
        var hintBlock = reaction.Text.Split(OrchestratorReportHint.Header)[^1];
        hintBlock.Should().Contain("результат поиска — кандидаты")
            .And.Contain("Даже при пустом списке кандидатов",
                "пустой поиск требует проверку тех же reviewOf и SHA");
        hintBlock.ToLowerInvariant().Should().NotContain("вердикт").And.NotContain("returned",
            "И2 (b5504198): поиск не получает указаний выставлять вердикт");
    }

    // Отложенный путь (c3): чат постановщика занят — подсказка поиска замораживается при
    // постановке в очередь и едет в очереди с правилом кандидатов (тот же предикат,
    // повторной сборки при выдаче нет).
    [Fact]
    public async Task Доклад_ТумблерВкл_ПоискПоПредикату_ОчередьТеЖеПравилоКандидатов()
    {
        var (task, parent, _) = await ArrangeFeatureReportAsync(role: TaskRoles.Review,
            parentStatus: SessionStatus.Working);
        task.Stage!.NoVerdict = true;
        _sut.ReportHintsEnabled = true;

        await _sut.TryDeliverCompletionAsync(task);

        var queued = _sessions.GetPending(parent.Id).Should().ContainSingle().Subject;
        var hintBlock = queued.Text.Split(OrchestratorReportHint.Header)[^1];
        hintBlock.Should().Contain("результат поиска — кандидаты");
        hintBlock.ToLowerInvariant().Should().NotContain("вердикт");
    }

    // Обычная проверка (слепок до фичи флага — не поиск) с вердиктом returned сохраняет
    // ветку возврата: исход из вердикта и правило «одна доработка». Мутация: выдать
    // isSearch для всех review — этот тест краснеет (поисковое правило вместо возврата).
    [Fact]
    public async Task Доклад_ТумблерВкл_ОбычноеРевьюСВозвратом_ВеткаВозвратаСохранена()
    {
        var (task, _, _) = await ArrangeFeatureReportAsync(role: TaskRoles.Review);
        task.Verification = new TaskVerification { VerifiedAt = DateTime.UtcNow, Verdict = TaskVerdicts.Returned };
        _sut.ReportHintsEnabled = true;

        await _sut.TryDeliverCompletionAsync(task);

        var reaction = Sent<UserMessageMessage>().Should().ContainSingle().Subject;
        reaction.Text.Should().Contain("ОДНУ доработку")
            .And.Contain("исход: returned")
            .And.NotContain("результат поиска",
                "старый слепок без флага NoVerdict поиском не стал");
    }

    // Хвост вердикта 04d50901: report_hint — след ПЕРЕДАННОЙ подсказки, запись в журнал
    // идёт только после успешной отправки. Чат-адресат вынут из реестра в окне
    // CompletionCardWrittenHook (между записанной карточкой и реакцией) —
    // SendOrEnqueueAsync бросает «Сессия не найдена», а ложной записи о доставке
    // в журнале не остаётся. Мутация: вернуть запись журнала до SendOrEnqueueAsync —
    // этот тест краснеет.
    [Fact]
    public async Task Доклад_ТумблерВкл_СбойОтправки_ЖурналБезЗаписи()
    {
        var (task, parent, epic) = await ArrangeFeatureReportAsync();
        _sut.ReportHintsEnabled = true;
        // Реестр SessionManager достаётся тем же white-box-приёмом, что у StubProcess.
        // Удаление именно в шове: если вынуть чат до доставки, часть 1 доклада не найдёт
        // адресат и заведёт новый чат вместо сбоя отправки.
        var registry = (System.Collections.IDictionary)typeof(SessionManager)
            .GetProperty("_sessions", BindingFlags.NonPublic | BindingFlags.Instance)!
            .GetValue(_sessions)!;
        _sut.CompletionCardWrittenHook = () => { registry.Remove(parent.Id); return Task.CompletedTask; };

        await Assert.ThrowsAsync<InvalidOperationException>(
            () => _sut.TryDeliverCompletionAsync(task));

        Sent<GuestTextMessage>().Should().ContainSingle("карточка доклада записана — сбой именно на отправке реакции");
        _journal.Read(task.OwnerId!, epic.Id).Entries
            .Should().NotContain(e => e.Kind == "report_hint",
                "подсказка не передана — ложной записи о доставке нет");
    }

    // Доработка 52f0bb64 (вердикт 5f6615c0, пункт 1): конкурентный tasks_update падает в окно
    // «отправка состоялась — запись журнала не сделана» (FeatureId="" → Trimmed → null,
    // TaskManager.cs:2977+2263): запись берёт эпик/этап/источник, захваченные при сборке
    // блока, — доставленная подсказка не исчезает бесследно (недоучёт A/B).
    // Мутация: перечитать task.FeatureId/ResolveHintSource после await — этот тест краснеет
    // (записи в журнале эпика нет).
    [Fact]
    public async Task Доклад_ТумблерВкл_ФичуСбросилиВОкнеЖурнала_ЗаписьПоЗахваченнымДанным()
    {
        var (task, _, epic) = await ArrangeFeatureReportAsync();
        _sut.ReportHintsEnabled = true;
        _sut.ReportHintPostSendHook = () =>
        {
            task.FeatureId = null; // конкурентный update оставляет именно это после Trimmed("")
            return Task.CompletedTask;
        };

        await _sut.TryDeliverCompletionAsync(task);

        var reaction = Sent<UserMessageMessage>().Should().ContainSingle().Subject;
        reaction.Text.Should().Contain(OrchestratorReportHint.Header,
            "доставленный текст собран до окна — он в реакции");
        var hint = _journal.Read(task.OwnerId!, epic.Id).Entries
            .Should().ContainSingle(e => e.Kind == "report_hint").Subject;
        hint.TaskId.Should().Be(task.Id);
        hint.Stage.Should().Be("step-1");
        hint.Reason.Should().Be(OrchestratorReportHint.SourceStage,
            "источник — по которому собран доставленный текст, а не перечитанный после отправки");
        hint.HintLength.Should().BeGreaterThan(0, "длина текста подсказки — метрика пилота A/B");
    }

    // Доработка 52f0bb64 (вердикт 5f6615c0, пункт 2): эпик изменён в окне (поставлен на
    // паузу) — перечитывание источника после await дало бы Reason «stale», противоречащий
    // доставленному тексту, собранныму с источником «stage» (контракт
    // OrchestratorReportHint.cs:41-43).
    // Мутация: перечитать источник после await — этот тест краснеет (Reason="stale").
    [Fact]
    public async Task Доклад_ТумблерВкл_ЭпикНаПаузеВОкнеЖурнала_ИсточникКакУСобранногоБлока()
    {
        var (task, _, epic) = await ArrangeFeatureReportAsync();
        _sut.ReportHintsEnabled = true;
        _sut.ReportHintPostSendHook = () =>
        {
            epic.Hold = new FeatureHold(FeatureHoldReasons.Manual, DateTime.UtcNow, null, true);
            return Task.CompletedTask;
        };

        await _sut.TryDeliverCompletionAsync(task);

        var reaction = Sent<UserMessageMessage>().Should().ContainSingle().Subject;
        reaction.Text.Should().Contain("Текст этапа",
            "доставленный текст собран с источником stage — секция текста на месте");
        var hint = _journal.Read(task.OwnerId!, epic.Id).Entries
            .Should().ContainSingle(e => e.Kind == "report_hint").Subject;
        hint.Reason.Should().Be(OrchestratorReportHint.SourceStage,
            "источник записи — по которому собран доставленный текст, а не перечитанный после отправки");
    }

    // Тумблер выключен (дефолт конфига тестов): 0 блоков доставки — реакция прежняя,
    // журнал не пишется (c3).
    [Fact]
    public async Task Доклад_ТумблерВыкл_НольБлоковДоставки()
    {
        var (task, _, epic) = await ArrangeFeatureReportAsync();

        await _sut.TryDeliverCompletionAsync(task);

        Sent<UserMessageMessage>().Should().ContainSingle("реакция есть — без подсказки");
        Sent<UserMessageMessage>().Single().Text.Should().NotContain(OrchestratorReportHint.Header);
        _journal.Read(task.OwnerId!, epic.Id).Entries.Should().NotContain(e => e.Kind == "report_hint");
    }

    // Очередь занятого чата: текст замораживается при постановке, помечен «на момент
    // доклада», команд запуска не содержит (разрез §2.2, c4).
    [Fact]
    public async Task Доклад_ТумблерВкл_ЗанятыйЧат_ОчередьПомеченаНаМоментДоклада()
    {
        var (task, parent, _) = await ArrangeFeatureReportAsync(parentStatus: SessionStatus.Working);
        _sut.ReportHintsEnabled = true;

        await _sut.TryDeliverCompletionAsync(task);

        var queued = _sessions.GetPending(parent.Id).Should().ContainSingle().Subject;
        queued.Text.Should().Contain(OrchestratorReportHint.Header)
            .And.Contain("на момент доклада")
            .And.Contain("назови существующую карточку");
        // При выдаче из очереди повторного блока нет: текст один и тот же.
        queued.Text.Split(OrchestratorReportHint.Header).Should().HaveCount(2);
    }

    // B2b (контракт v1 §3, c2): выбор варианта под исход — прямая сдача и очередь занятого
    // чата берут РОВНО ОДИН блок и ровно выбранный маркер, второй доставки нет; тумблер
    // выключен — 0 блоков. Мутация «всегда брать общий текст» или «выдать оба текста»
    // красит этот тест.
    [Fact]
    public async Task Доклад_Вариант_ПрямоВОчередиИПриВосстановлении()
    {
        var variants = new Dictionary<string, string>
        {
            [WorkflowRules.OutcomeDone] = "маркер-А-прямой",
            [WorkflowRules.OutcomeReworkDone] = "маркер-Б-доработка",
        };

        // 1) Прямая сдача: чат свободен — реакция доставлена сразу.
        var (task, _, _) = await ArrangeFeatureReportAsync("общий текст", stageVariants: variants);
        _sut.ReportHintsEnabled = true;

        await _sut.TryDeliverCompletionAsync(task);

        var reaction = Sent<UserMessageMessage>().Should().ContainSingle().Subject;
        reaction.Text.Split(OrchestratorReportHint.Header).Should().HaveCount(2,
            "ровно один блок подсказки — второй доставки нет");
        reaction.Text.Should().Contain("маркер-А-прямой",
            "задача step — исход done: взят ровно этот вариант");
        reaction.Text.Should().NotContain("маркер-Б-доработка").And.NotContain("общий текст",
            "точный ключ приоритетнее прочих вариантов и общего текста");

        // 2) Очередь занятого чата: тот же выбор, текст заморожен при постановке.
        var (queuedTask, queuedParent, _) = await ArrangeFeatureReportAsync(
            "общий текст", parentStatus: SessionStatus.Working, stageVariants: variants);

        await _sut.TryDeliverCompletionAsync(queuedTask);

        var queued = _sessions.GetPending(queuedParent.Id).Should().ContainSingle().Subject;
        queued.Text.Should().Contain("маркер-А-прямой")
            .And.NotContain("маркер-Б-доработка").And.NotContain("общий текст");
        queued.Text.Split(OrchestratorReportHint.Header).Should().HaveCount(2);

        // 3) Тумблер выключен: 0 блоков — реакция прежняя.
        var (offTask, _, _) = await ArrangeFeatureReportAsync("общий текст", stageVariants: variants);
        _sut.ReportHintsEnabled = false;

        await _sut.TryDeliverCompletionAsync(offTask);

        Sent<UserMessageMessage>()[^1].Text.Should().NotContain(OrchestratorReportHint.Header,
            "OFF — 0 блоков доставки (единственная точка проверки тумблера — внутри сборщика)");
    }

    // B2b (контракт v1 §7, c2): запись report_hint несёт исход и источник доставленного
    // блока. Пиется только после успешной отправки: при сбое — записи нет. Мутация
    // состояния в окне отправки (шов ReportHintPostSendHook) — запись та же: исход и
    // источник заморожены при сборке и из задачи после await не перечитываются.
    // Мутация «писать журнал до отправки» красит этот тест (при сбое записи нет не будет).
    [Fact]
    public async Task Доклад_ЖурналСИсходом_ПослеУспешнойОтправки()
    {
        // 1) Успешная отправка: запись несёт исход доставленного блока (done) и его источник.
        var (task, _, epic) = await ArrangeFeatureReportAsync("общий текст", stageVariants:
            new Dictionary<string, string> { [WorkflowRules.OutcomeDone] = "маркер-А-прямой" });
        _sut.ReportHintsEnabled = true;

        await _sut.TryDeliverCompletionAsync(task);

        var hint = _journal.Read(task.OwnerId!, epic.Id).Entries
            .Should().ContainSingle(e => e.Kind == "report_hint").Subject;
        hint.Reason.Should().Be(OrchestratorReportHint.SourceOutcome,
            "доставленный блок собран из варианта под исход");
        hint.HintOutcome.Should().Be(WorkflowRules.OutcomeDone,
            "исход доставленного блока — ключ выбранного варианта (заморожен при сборке)");

        // 2) Сбой отправки: записи нет — ложного следа о переданной подсказке не остаётся.
        var (failingTask, failingParent, failingEpic) = await ArrangeFeatureReportAsync("общий текст",
            stageVariants: new Dictionary<string, string> { [WorkflowRules.OutcomeDone] = "маркер-А-прямой" });
        var registry = (System.Collections.IDictionary)typeof(SessionManager)
            .GetProperty("_sessions", BindingFlags.NonPublic | BindingFlags.Instance)!
            .GetValue(_sessions)!;
        _sut.CompletionCardWrittenHook = () => { registry.Remove(failingParent.Id); return Task.CompletedTask; };

        await Assert.ThrowsAsync<InvalidOperationException>(
            () => _sut.TryDeliverCompletionAsync(failingTask));

        _journal.Read(failingTask.OwnerId!, failingEpic.Id).Entries
            .Should().NotContain(e => e.Kind == "report_hint",
                "подсказка не передана — записи о доставке нет");
        _sut.CompletionCardWrittenHook = null;

        // 3) Окно отправки: конкурентный update снимает вердикт ревью — запись та же, что
        // у доставленного блока: исход и источник заморожены при сборке, не перечитаны.
        var (mutatedTask, _, mutatedEpic) = await ArrangeFeatureReportAsync("общий текст",
            role: TaskRoles.Review,
            stageVariants: new Dictionary<string, string> { [WorkflowRules.OutcomeReturned] = "маркер-Б-возврат" });
        mutatedTask.Verification = new TaskVerification { VerifiedAt = DateTime.UtcNow, Verdict = TaskVerdicts.Returned };
        _sut.ReportHintPostSendHook = () =>
        {
            mutatedTask.Verification = null; // конкурентный tasks_update снял вердикт в окне отправки
            return Task.CompletedTask;
        };

        await _sut.TryDeliverCompletionAsync(mutatedTask);

        var mutatedHint = _journal.Read(mutatedTask.OwnerId!, mutatedEpic.Id).Entries
            .Should().ContainSingle(e => e.Kind == "report_hint").Subject;
        mutatedHint.HintOutcome.Should().Be(WorkflowRules.OutcomeReturned,
            "исход заморожен при сборке блока — перечитывание после await дало бы no_verdict");
        mutatedHint.Reason.Should().Be(OrchestratorReportHint.SourceOutcome,
            "перечитывание после await дало бы stage — противоречие доставленному тексту");
    }

    // И1: два эпика одного чата разделены по task.FeatureId — в каждой реакции только
    // свой эпик и своя задача (c4).
    [Fact]
    public async Task Доклад_ТумблерВкл_ДвеФичиОдногоЧата_РазделеныПоFeatureId()
    {
        var first = await ArrangeFeatureReportAsync(epicTitle: "Фича А");
        var taskB = ArrangeSecondFeatureTaskInChat(first, "Фича Б", "текст этапа Б");
        _sut.ReportHintsEnabled = true;

        await _sut.TryDeliverCompletionAsync(first.Task);
        // Реакция первого доклада держит чат в Working (ход-стаб не завершается) — вторая
        // реакция встала бы в очередь вместо прямой доставки. Освобождаем чат между докладами.
        first.Parent.Status = SessionStatus.Active;
        await _sut.TryDeliverCompletionAsync(taskB);

        var reactions = Sent<UserMessageMessage>().ToList();
        reactions.Should().HaveCount(2, "по одной реакции на доклад каждого эпика");
        var fromA = reactions.Should().ContainSingle(r => r.Text.Contains("Фича А")).Subject;
        var fromB = reactions.Should().ContainSingle(r => r.Text.Contains("Фича Б")).Subject;
        fromA.Text.Should().NotContain("Фича Б").And.Contain(first.Task.Id);
        fromB.Text.Should().NotContain("Фича А").And.Contain(taskB.Id);
    }

    // Три исключённых пути подсказку НЕ получают даже при включённом тумблере (c3,
    // разрез §2.2): карточка результата интерактивного этапа, остановка исполнителя,
    // промежуточный доклад.
    [Fact]
    public async Task Доклад_ТумблерВкл_ТриИсключённыхПутиБезПодсказки()
    {
        _sut.ReportHintsEnabled = true;

        // (a) Карточка результата интерактивного этапа (plan): хода нет — подсказку
        // не обещаем, реакция не отправляется.
        var (plan, planParent, _) = await ArrangeFeatureReportAsync(epicTitle: "Фича A", role: TaskRoles.Plan);
        plan.ResultVersion = 1; // id карточки: без него — легаси-путь доклада
        await _sut.TryDeliverCompletionAsync(plan);
        Sent<UserMessageMessage>().Should().BeEmpty("у артефакта этапа нет автохода");
        Sent<GuestTextMessage>().Should().BeEmpty("артефакт — карточка, не гостевая реплика");
        var histA = await _sessions.GetHistoryAsync(planParent.Id);
        histA.OfType<StoredStageResultMessage>().Should().ContainSingle("карточка результата этапа опубликована");
        histA.OfType<StoredUserMessage>().Should().BeEmpty("служебного промпта нет — подсказки тем более");

        // (b) Остановка исполнителя: это не сдача, исход задачи не определён — текст
        // доклада постановщику подсказку не содержит.
        var stopped = new TaskItem { Id = "stopped-1", Title = "Упавший шаг" };
        TaskExecutionService.BuildExecutorStoppedReport(stopped, ExecutorStopClassifier.AuthFailedReason)
            .Should().NotContain(OrchestratorReportHint.Header);

        // (c) Промежуточный доклад (chats_report_up, без хода): карточка в родительский
        // чат — серверный текст не дополняется, новых пробуждений нет.
        var (mid, midParent, _) = await ArrangeFeatureReportAsync(epicTitle: "Фича C");
        // Чат-исполнитель — вне проекта: SetParent связывает чаты только одного скоупа
        // (проект/вне проектов), а чат постановщика — персонный, вне проекта.
        var child = await _sessions.CreatePersonaChatAsync(mid.OwnerId!, mid.PersonaId!,
            ClaudeMode.Auto, name: "Исполнительский чат");
        _sessions.SetParent(child.Id, midParent.Id, mid.OwnerId!);
        var up = await _sessions.ReportUpAsync(child.Id, "промежуточный факт", mid.OwnerId!, withTurn: false);
        up.Should().Be(ReportUpResult.Delivered);
        var histC = await _sessions.GetHistoryAsync(midParent.Id);
        // Чат-отправитель с персоной — карточка гостевая (StoredTextMessage), SessionManager.cs:1343.
        histC.OfType<StoredTextMessage>()
            .Should().ContainSingle(m => m.Text.Contains("промежуточный факт"),
                "карточка промежуточного доклада легла в чат постановщика");
        histC.OfType<StoredTextMessage>()
            .Should().OnlyContain(m => !m.Text.Contains(OrchestratorReportHint.Header),
                "исключённый путь: серверный текст доклада подсказку не получает");
    }

    // Попутная правка базового текста (разрез §1, обязательна): фичевая ветка больше
    // не предлагает «ревью шага (tasks_complete по нему с вердиктом)» — вердикт себе
    // не назначают; ревью отдельной задачей review по маршруту (c3, И4). Ветка вне
    // фичи байт-в-байт — прежний тест Промпт_ЗадачаБезФичи_ТекстБайтВБайтПрежний.
    [Fact]
    public void Промпт_ФичеваяВетка_РевьюОтдельнойЗадачей_БезВердиктаСобой()
    {
        var task = new TaskItem { Id = "t3", Title = "Шаг фичи", FeatureId = "epic-3" };

        var prompt = TaskExecutionService.BuildDelegatorReactionPrompt(task, executor: null);

        prompt.Should().Contain("ревью — отдельной задачей review по маршруту");
        prompt.Should().NotContain("tasks_complete",
            "базовый текст не предлагает tasks_complete с вердиктом (c3)");
        prompt.Should().Contain("tasks_create").And.Contain("tasks_run_executor");
    }
}
