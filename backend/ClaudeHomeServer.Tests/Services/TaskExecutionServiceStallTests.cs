using Microsoft.Extensions.DependencyInjection;
using System.Reflection;
using ClaudeHomeServer.Controllers;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Protocol;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.Composition;
using ClaudeHomeServer.Services.Skills;
using ClaudeHomeServer.Services.Notes;
using ClaudeHomeServer.Services.Tasks;
using ClaudeHomeServer.Services.Memory;
using ClaudeHomeServer.Services.Knowledge;
using ClaudeHomeServer.Services.Llm;
using ClaudeHomeServer.Tests.Helpers;
using FluentAssertions;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;
using Moq;

namespace ClaudeHomeServer.Tests.Services;

// Страховка «ход исполнителя закончился успешно, а задачу он не закрыл». До неё такой ход
// молча пропускался гейтом join-а (TryDeliverCompletionAsync: «статус не Done»), и задача
// висела в «В работе» вечно — нового хода могло не быть никогда, а человеку никто не говорил.
//
// Здесь три ветки решения (ClassifyStall) и их эффекты: промежуточный ход многошаговой задачи
// не должен получать ничего (регрессия на спам), брошенная задача — ровно один оклик исполнителю
// и ровно одно уведомление человеку. CLI не поднимается: процесс чата подставляется моком
// адаптера (тот же приём, что в TaskExecutionServiceDelegationReportTests).
public class TaskExecutionServiceStallTests : IDisposable
{
    private static readonly TimeSpan Stale = TimeSpan.FromMinutes(15);
    private static readonly DateTime Now = new(2026, 8, 22, 12, 0, 0, DateTimeKind.Utc);

    private readonly string _dir;
    private readonly TaskManager _tasks;
    private readonly PersonaManager _personas;
    private readonly UserStore _userStore;
    private readonly SessionManager _sessions;
    private readonly NotificationStore _notifStore;
    private readonly TaskExecutionService _sut;
    private readonly TestSessionBroadcaster _broadcaster;

    // Захват только session-канала (см. TaskExecutionServiceDelegationReportTests).
    private List<T> Sent<T>() => _broadcaster.Session.Select(t => t.Message)
        .OfType<T>()
        .ToList();

    public TaskExecutionServiceStallTests()
    {
        _dir = Path.Combine(Path.GetTempPath(), "task_stall_tests_" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(_dir);
        var config = new ConfigurationBuilder()
            .AddInMemoryCollection(new Dictionary<string, string?>
            {
                ["DataPath"] = Path.Combine(_dir, "projects.json"),
                ["DefaultProjectsPath"] = Path.Combine(_dir, "homes"),
                ["ClaudeUserProfileDir"] = Path.Combine(_dir, "claude-profile"),
                ["Tasks:ExecutorStaleMinutes"] = ((int)Stale.TotalMinutes).ToString(),
            })
            .Build();

        _userStore = new UserStore(config, new ClaudeHomeServer.Tests.Helpers.FakeHostEnvironment(),
            NullLogger<UserStore>.Instance);
        var appSettings = new AppSettingsService(config);
        var projectManager = new ProjectManager(config, _userStore, appSettings);
        _personas = new PersonaManager(config);
        _tasks = new TaskManager(config, personas: _personas);

        var broadcaster = new TestSessionBroadcaster();

        var pushStore = new PushSubscriptionStore(config);
        var jwt = new JwtService(config, _userStore, NullLogger<JwtService>.Instance);
        var push = new PushService(config, pushStore, jwt, NullLogger<PushService>.Instance);
        _notifStore = new NotificationStore(config, NullLogger<NotificationStore>.Instance);
        var notif = new NotificationService(_notifStore, broadcaster, push, _personas, projectManager,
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
        _sessions = SessionCoreTestHost.Build(_dir, s =>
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
        }).Manager;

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

    // --- Предикат: три ветки решения ------------------------------------------

    // Задача после успешного хода исполнителя, который её не закрыл
    private static TaskItem StaleTask(DateTime? nudgedAt = null, DateTime? alertedAt = null) => new()
    {
        Title = "Починить билд",
        OwnerId = "user-1",
        Status = TaskItemStatus.InProgress,
        LinkedSessionId = "sess-1",
        ClaudeStartedAt = Now.AddHours(-1),
        ClaudeResult = "success",
        ExecutorNudgedAt = nudgedAt,
        ExecutorStaleAlertedAt = alertedAt,
        UpdatedAt = Now.AddHours(-1),
    };

    private static Session Chat(SessionStatus status, DateTime updatedAt) =>
        new() { Id = "sess-1", OwnerId = "user-1", Status = status, UpdatedAt = updatedAt };

    [Fact]
    public void ClassifyStall_ИдётСледующийХод_НичегоНеДелаем()
    {
        // Многошаговая задача: исполнитель работает дальше — оклик был бы спамом
        var action = TaskExecutionService.ClassifyStall(StaleTask(),
            Chat(SessionStatus.Working, Now.AddHours(-1)), Now, Stale);

        action.Should().Be(TaskExecutionService.ExecutorStallAction.None);
    }

    [Fact]
    public void ClassifyStall_ХодЖдётРазрешения_НичегоНеДелаем()
    {
        // Waiting — permission_request: о нём человека уже уведомили (BuildWaitingNotification)
        var action = TaskExecutionService.ClassifyStall(StaleTask(),
            Chat(SessionStatus.Waiting, Now.AddHours(-1)), Now, Stale);

        action.Should().Be(TaskExecutionService.ExecutorStallAction.None);
    }

    [Fact]
    public void ClassifyStall_ТишинаКорочеПорога_НичегоНеДелаем()
    {
        var action = TaskExecutionService.ClassifyStall(StaleTask(),
            Chat(SessionStatus.Active, Now.AddMinutes(-5)), Now, Stale);

        action.Should().Be(TaskExecutionService.ExecutorStallAction.None);
    }

    [Fact]
    public void ClassifyStall_ЧатМолчитДольшеПорога_ОкликаемИсполнителя()
    {
        var action = TaskExecutionService.ClassifyStall(StaleTask(),
            Chat(SessionStatus.Active, Now.AddMinutes(-16)), Now, Stale);

        action.Should().Be(TaskExecutionService.ExecutorStallAction.Nudge);
    }

    // --- Порог и политика простоя из слепка этапа (B3, И3) ---

    private static TaskItem StageTask(int? minutes, string? policy)
    {
        var task = StaleTask();
        task.Stage = new StageSnapshot { Role = TaskRoles.Step, StallMinutes = minutes, StallPolicy = policy };
        return task;
    }

    [Fact]
    public void ClassifyStall_ПорогЭтапа_ЗаменяетПорогКонфига()
    {
        // Чат молчит 20 мин: порог конфига 15 → оклик, порог этапа 30 → ещё рано
        var chat = Chat(SessionStatus.Active, Now.AddMinutes(-20));

        TaskExecutionService.ClassifyStall(StageTask(30, null), chat, Now, Stale)
            .Should().Be(TaskExecutionService.ExecutorStallAction.None);
        TaskExecutionService.ClassifyStall(StageTask(10, null), chat, Now, Stale)
            .Should().Be(TaskExecutionService.ExecutorStallAction.Nudge);
        // Без слепка — порог конфига, как раньше
        TaskExecutionService.ClassifyStall(StaleTask(), chat, Now, Stale)
            .Should().Be(TaskExecutionService.ExecutorStallAction.Nudge);
    }

    [Fact]
    public void ClassifyStall_ПолитикаNudgeAlert_ОкликКакСейчас()
    {
        TaskExecutionService.ClassifyStall(StageTask(null, WorkflowStallPolicies.NudgeAlert),
                Chat(SessionStatus.Active, Now.AddMinutes(-16)), Now, Stale)
            .Should().Be(TaskExecutionService.ExecutorStallAction.Nudge);
    }

    [Fact]
    public void ClassifyStall_ПолитикаAlert_БезАвтохода_СразуЧеловек()
    {
        TaskExecutionService.ClassifyStall(StageTask(null, WorkflowStallPolicies.Alert),
                Chat(SessionStatus.Active, Now.AddMinutes(-16)), Now, Stale)
            .Should().Be(TaskExecutionService.ExecutorStallAction.Alert);
    }

    [Fact]
    public void ClassifyStall_ПолитикаStopAlert_ОстановкаИсполнителя()
    {
        TaskExecutionService.ClassifyStall(StageTask(null, WorkflowStallPolicies.StopAlert),
                Chat(SessionStatus.Active, Now.AddMinutes(-16)), Now, Stale)
            .Should().Be(TaskExecutionService.ExecutorStallAction.StopAlert);
    }

    [Fact]
    public void ClassifyStall_ПолитикаStopAlert_ЧатУдалён_ТожеОстановка()
    {
        TaskExecutionService.ClassifyStall(StageTask(null, WorkflowStallPolicies.StopAlert), null, Now, Stale)
            .Should().Be(TaskExecutionService.ExecutorStallAction.StopAlert);
    }

    [Fact]
    public void ClassifyStall_ПолитикаAlert_ОткрытыйБлокер_ОсталсяТекстБлокера()
    {
        TaskExecutionService.ClassifyStall(StageTask(null, WorkflowStallPolicies.Alert),
                Chat(SessionStatus.Active, Now.AddMinutes(-16)), Now, Stale, hasOpenBlocker: true)
            .Should().Be(TaskExecutionService.ExecutorStallAction.AlertWaitingForBlocker);
    }

    [Fact]
    public void ClassifyStall_УзелСлиянияСНезавершённымПредшественником_НаджНеБлокируется()
    {
        // Гейт слияния стоит только на ЗАПУСКЕ (ExecuteAsync): толкач простоя продолжает уже
        // запущенного исполнителя узла слияния, даже если ветка предшественника ещё не закрыта
        var task = StageTask(null, null);
        task.Stage!.StageId = "final";
        task.Stage.After = ["step-back", "step-front"];

        TaskExecutionService.ClassifyStall(task, Chat(SessionStatus.Active, Now.AddMinutes(-16)), Now, Stale)
            .Should().Be(TaskExecutionService.ExecutorStallAction.Nudge);
    }

    [Fact]
    public void ClassifyStall_ПоНеизвестнойПолитике_Оклик()
    {
        // Слепок написал более новый код: незнакомую строку читаем как nudge-alert, не роняя страховку
        TaskExecutionService.ClassifyStall(StageTask(null, "бог-знает-что"),
                Chat(SessionStatus.Active, Now.AddMinutes(-16)), Now, Stale)
            .Should().Be(TaskExecutionService.ExecutorStallAction.Nudge);
    }

    [Fact]
    public void ClassifyStall_ЧатМолчитДольшеОкнаСвежести_СразуЗовёмЧеловека()
    {
        // Задача висит со вчера: платный оклик в позавчерашний разговор бесполезен, а на
        // первом тике после обновления такие ходы ушли бы во все старые задачи разом
        var task = StaleTask();
        task.UpdatedAt = Now - TaskExecutionService.NudgeWindow.Add(TimeSpan.FromHours(1));

        var action = TaskExecutionService.ClassifyStall(task,
            Chat(SessionStatus.Active, task.UpdatedAt), Now, Stale);

        action.Should().Be(TaskExecutionService.ExecutorStallAction.Alert);
    }

    [Fact]
    public void ClassifyStall_ЧатаИсполнителяНет_СразуЗовёмЧеловека()
    {
        // Чат удалён или протух по TTL — окликать некого, отсчёт от самой задачи
        var action = TaskExecutionService.ClassifyStall(StaleTask(), null, Now, Stale);

        action.Should().Be(TaskExecutionService.ExecutorStallAction.Alert);
    }

    [Fact]
    public void ClassifyStall_ОкликСвежий_ЖдёмОтвета()
    {
        var action = TaskExecutionService.ClassifyStall(StaleTask(nudgedAt: Now.AddMinutes(-5)),
            Chat(SessionStatus.Active, Now.AddMinutes(-30)), Now, Stale);

        action.Should().Be(TaskExecutionService.ExecutorStallAction.None);
    }

    [Fact]
    public void ClassifyStall_ОкликНеПомог_ЗовёмЧеловека()
    {
        var action = TaskExecutionService.ClassifyStall(StaleTask(nudgedAt: Now.AddMinutes(-16)),
            Chat(SessionStatus.Active, Now.AddMinutes(-30)), Now, Stale);

        action.Should().Be(TaskExecutionService.ExecutorStallAction.Alert);
    }

    [Fact]
    public void ClassifyStall_ЧеловекаУжеПозвали_БольшеНичего()
    {
        var task = StaleTask(nudgedAt: Now.AddHours(-2), alertedAt: Now.AddHours(-1));

        TaskExecutionService.ClassifyStall(task, Chat(SessionStatus.Active, Now.AddHours(-2)), Now, Stale)
            .Should().Be(TaskExecutionService.ExecutorStallAction.None);
    }

    [Fact]
    public void ClassifyStall_ЗадачаЗакрыта_НичегоНеДелаем()
    {
        var task = StaleTask();
        task.Status = TaskItemStatus.Done;
        // S1 (окно W2): Done + успешный итог при СВОБОДНОМ замке доставки — это уже не
        // «ничего не делаем», а случай доставки страховкой (см. ниже). Молчание — только
        // когда доставка уже случилась.
        task.CompletionDelivered = true;

        TaskExecutionService.ClassifyStall(task, Chat(SessionStatus.Active, Now.AddHours(-2)), Now, Stale)
            .Should().Be(TaskExecutionService.ExecutorStallAction.None);
    }

    // Расследование 88444536: переоткрытая через Update карточка не «мёртвая» — флаг доставки
    // снят вместе со статусом, и после нового успешного хода к ней обычная ветка тишины.
    // До правки первый же гард ClassifyStall возвращал None навсегда (карточка открыта,
    // но не исполняется и не окликается).
    [Fact]
    public void ClassifyStall_ПереоткрытаяПослеДоставкиЗадача_СноваПодСторожем()
    {
        var task = _tasks.Create(null, "user-1", new CreateTaskRequest("Починить билд"));
        _tasks.MarkClaudeStarted(task.Id, "sess-1", Now.AddHours(-2));
        _tasks.MarkClaudeResult(task.Id, "success");
        // Флаг занимаем ДО перехода в Done: фон-доставка от TaskCompleted не должна
        // разыграться с тестом (CAS уже занят — второй доставки не будет).
        _tasks.TryMarkCompletionDelivered(task.Id).Should().BeTrue();
        _tasks.Update(task.Id, new UpdateTaskRequest(Status: TaskItemStatus.Done));

        // Оркестратор переоткрывает карточку для доработки — штатный путь через Update
        _tasks.Update(task.Id, new UpdateTaskRequest(Status: TaskItemStatus.InProgress));
        var tracked = _tasks.GetById(task.Id)!;
        tracked.CompletionDelivered.Should().BeFalse();

        // Отказ ревью b6c2bca9 (major 1): пара запуска сбрасывается целиком — переоткрытая карточка
        // не «ждёт результата идущего хода» (IsAwaitingResult), а честно «не запущена»
        tracked.ClaudeStartedAt.Should().BeNull();
        TaskExecutionService.IsAwaitingResult(tracked).Should().BeFalse();

        // Новая попытка: обычный старт + успешный ход, задача не закрыта, чат молчит дольше порога
        // → обычная ветка. До правки здесь хватало MarkClaudeResult без старта — он был живым
        // только потому, что отметка запуска ошибочно не сбрасывалась.
        _tasks.MarkClaudeStarted(task.Id, "sess-1", Now.AddHours(-2));
        _tasks.MarkClaudeResult(task.Id, "success");
        tracked = _tasks.GetById(task.Id)!;
        tracked.UpdatedAt = Now.AddHours(-1);
        TaskExecutionService.ClassifyStall(tracked, null, Now, Stale)
            .Should().Be(TaskExecutionService.ExecutorStallAction.Alert);
    }

    [Fact]
    public void ClassifyStall_ХодПровалился_НичегоНеДелаем()
    {
        // Провал уведомляет сам («Не смог выполнить задачу») — дубля быть не должно
        var task = StaleTask();
        task.ClaudeResult = "error";

        TaskExecutionService.ClassifyStall(task, Chat(SessionStatus.Active, Now.AddHours(-2)), Now, Stale)
            .Should().Be(TaskExecutionService.ExecutorStallAction.None);
    }

    [Fact]
    public void ClassifyStall_ИсполнительОстановленТерминально_НичегоНеДелаем()
    {
        // У остановки своё уведомление с причиной (HandleExecutorStoppedAsync)
        var task = StaleTask();
        task.ExecutorStoppedAt = Now.AddMinutes(-30);
        task.ExecutorStopReason = ExecutorStopClassifier.AuthFailedReason;

        TaskExecutionService.ClassifyStall(task, Chat(SessionStatus.Active, Now.AddHours(-2)), Now, Stale)
            .Should().Be(TaskExecutionService.ExecutorStallAction.None);
    }

    [Fact]
    public void ClassifyStall_ХодЕщёИдёт_НичегоНеДелаем()
    {
        // ClaudeResult пуст — result первого хода ещё не пришёл
        var task = StaleTask();
        task.ClaudeResult = null;

        TaskExecutionService.ClassifyStall(task, Chat(SessionStatus.Active, Now.AddHours(-2)), Now, Stale)
            .Should().Be(TaskExecutionService.ExecutorStallAction.None);
    }

    // --- Волна 2 team-blocker-honest: «ждёт ответа по блокеру» vs «молчит» ----------

    // Час молчания + открытый блокер: НЕ обычный Alert, а AlertWaitingForBlocker. Nudge
    // не отправляем: исполнитель уже ждёт ответа, ещё один «закрой или эскалируй» только
    // заставит его повторно эскалировать (прод 2026-09: блокер «снят правкой критерия», а
    // Вере никто не написал — сторож закрыл задачу как зависшую).
    [Fact]
    public void ClassifyStall_ОткрытБлокер_ТишинаЗаПорогом_СразуЗовёмЧеловекаСДругимТекстом()
    {
        var action = TaskExecutionService.ClassifyStall(StaleTask(),
            Chat(SessionStatus.Active, Now.AddMinutes(-16)), Now, Stale,
            hasOpenBlocker: true);

        action.Should().Be(TaskExecutionService.ExecutorStallAction.AlertWaitingForBlocker,
            "открытый блокер меняет причину тишины — окликать исполнителя бесполезно, идём сразу к человеку");
    }

    [Fact]
    public void ClassifyStall_ОткрытБлокер_ЧатаИсполнителяНет_ТожеЖдётЧеловека()
    {
        // Чат удалён/протух, окликать некого — при открытом блокере это всё равно
        // «ждёт ответа», а не «молчит молча».
        var action = TaskExecutionService.ClassifyStall(StaleTask(), null, Now, Stale,
            hasOpenBlocker: true);

        action.Should().Be(TaskExecutionService.ExecutorStallAction.AlertWaitingForBlocker);
    }

    [Fact]
    public void ClassifyStall_ОткрытБлокер_ОкликНеПомог_ЖдёмЧеловека()
    {
        // Прежний путь «nudge → alert» при открытом блокере тоже превращается в
        // AlertWaitingForBlocker: на втором шаге координатор уже знает, что блокер висит,
        // и формулировка должна отражать это, а не маскировать «общим» молчанием.
        var action = TaskExecutionService.ClassifyStall(
            StaleTask(nudgedAt: Now.AddMinutes(-16)),
            Chat(SessionStatus.Active, Now.AddMinutes(-30)), Now, Stale,
            hasOpenBlocker: true);

        action.Should().Be(TaskExecutionService.ExecutorStallAction.AlertWaitingForBlocker);
    }

    [Fact]
    public void ClassifyStall_ОткрытБлокер_ТишинаНеДошлаДоПорога_НичегоНеДелаем()
    {
        // Запас до порога — даже при открытом блокере рано будить координатора.
        var action = TaskExecutionService.ClassifyStall(StaleTask(),
            Chat(SessionStatus.Active, Now.AddMinutes(-5)), Now, Stale,
            hasOpenBlocker: true);

        action.Should().Be(TaskExecutionService.ExecutorStallAction.None);
    }

    [Fact]
    public void ClassifyStall_БезБлокера_ПоведениеПрежнее()
    {
        // Регрессия: без открытого блокера ветка Nudge/Alert работает как раньше,
        // новый enum-значение не подменяет старое.
        var action = TaskExecutionService.ClassifyStall(StaleTask(),
            Chat(SessionStatus.Active, Now.AddMinutes(-16)), Now, Stale,
            hasOpenBlocker: false);

        action.Should().Be(TaskExecutionService.ExecutorStallAction.Nudge);
    }

    [Fact]
    public void ClassifyStall_DefaultБезБлокера_ПоведениеПрежнее()
    {
        // Старая сигнатура без параметра (hasOpenBlocker по умолчанию = false) сохранена:
        // существующие вызовы и тесты продолжают работать без правок.
        var action = TaskExecutionService.ClassifyStall(StaleTask(),
            Chat(SessionStatus.Active, Now.AddMinutes(-16)), Now, Stale);

        action.Should().Be(TaskExecutionService.ExecutorStallAction.Nudge);
    }

    // W4-HOLD-I (контракт §1 :179): задач удержанной фичи сторож не окликает и человека
    // не зовёт — причина тишины сама пауза, а не брошенная работа. Мутация: убрать
    // проверку featurePaused в ClassifyStall — оба абзаца краснеют.
    [Fact]
    public void ClassifyStall_ФичаНаПаузе_НиОкликаНиЗоваЧеловека()
    {
        var action = TaskExecutionService.ClassifyStall(StaleTask(),
            Chat(SessionStatus.Active, Now.AddHours(-2)), Now, Stale, featurePaused: true);
        action.Should().Be(TaskExecutionService.ExecutorStallAction.None,
            "фича на паузе: исполнителя не окликаем");

        // Второй шаг — зов человека — гасится тем же guard'ом
        var alert = TaskExecutionService.ClassifyStall(StaleTask(nudgedAt: Now.AddMinutes(-20)),
            Chat(SessionStatus.Active, Now.AddHours(-2)), Now, Stale, featurePaused: true);
        alert.Should().Be(TaskExecutionService.ExecutorStallAction.None,
            "фича на паузе: человека во время остановки не зовём");
    }

    // Тексты уведомления и подписи плашки разные — иначе координатор не отличит «ждёт»
    // от «молчит» ни по ленте, ни по пушу.
    [Fact]
    public void BuildStaleNotification_ЖдётОтветаПоБлокеру_ОтличаетсяТекстомИЗаголовком()
    {
        var task = StaleTask();
        var plain = TaskExecutionService.BuildStaleNotification(task, persona: null, waitingForBlocker: false);
        var waiting = TaskExecutionService.BuildStaleNotification(task, persona: null, waitingForBlocker: true);

        plain.Title.Should().Be("Задача осталась в работе");
        waiting.Title.Should().Be("Исполнитель ждёт ответа по блокеру");
        waiting.Body.Should().Contain("ждёт ответа");
        plain.Body.Should().NotContain("ждёт ответа",
            "без открытого блокера формулировка должна остаться прежней");
    }

    [Fact]
    public void StaleAlertStaffNote_ОтличаетсяУОжиданияБлокера()
    {
        // Плашка в ленте — единственное, что человек видит от служебного окрика координатора.
        // Две разные подписи нужны, чтобы по ленте было видно, что это «ждёт», а не «молчит».
        TaskExecutionService.StaleAlertStaffNote.Should().NotBe(
            TaskExecutionService.StaleAlertWaitingForBlockerStaffNote);
        TaskExecutionService.StaleAlertWaitingForBlockerStaffNote.Should().Contain("ждёт");
    }

    // --- Эффекты: оклик исполнителю и уведомление человеку --------------------

    // Живой чат-исполнитель с подставным процессом (иначе SendOrEnqueueAsync поднял бы CLI)
    private async Task<(TaskItem Task, Session Chat)> ArrangeExecutorChatAsync(TimeSpan silence)
    {
        var user = _userStore.Add("stall-owner", "password123", "user");
        var chat = await _sessions.CreateChatAsync(user.Id, ClaudeMode.AcceptEdits, name: "Задача: билд");
        StubProcess(chat);
        chat.Status = SessionStatus.Active;
        chat.UpdatedAt = Now - silence;

        var created = _tasks.Create(null, user.Id, new CreateTaskRequest("Починить билд"));
        _tasks.MarkClaudeStarted(created.Id, chat.Id, Now.AddHours(-2));
        _tasks.MarkClaudeResult(created.Id, "success");
        return (_tasks.GetById(created.Id)!, chat);
    }

    // Подставной процесс чата: реестр сессий приватный — тот же white-box приём, что в
    // SessionManagerTests и TaskExecutionServiceDelegationReportTests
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

    private async Task<int> CountNotificationsAsync(string ownerId) =>
        (await _notifStore.GetListAsync(ownerId)).Count;

    // Карточки доклада и реакции постановщика в истории чата — как в
    // TaskExecutionServiceDelegationReportTests.
    private async Task<(int Cards, int Reactions)> CountReportAsync(string sessionId)
    {
        var history = await _sessions.GetHistoryAsync(sessionId);
        return (history.OfType<StoredTextMessage>().Count(m => m.DelegationTaskId is not null),
            history.OfType<StoredUserMessage>().Count(m => m.StaffNote == TaskExecutionService.DelegatorReactionStaffNote));
    }

    // Делегированная задача в Done с успешным итогом хода, но со СВОБОДНЫМ замком доставки
    // (W2): карточки и реакции ещё не было. Адресат — чат постановщика-персоны, чат-исполнителя
    // в менеджере нет (исполнитель закрыл задачу и пропал).
    private async Task<(TaskItem Task, Session Parent)> ArrangeUndeliveredDoneAsync()
    {
        var user = _userStore.Add("stall-deleg", "password123", "user");
        var delegator = _personas.Create(user.Id, "Постановщик", role: "Координатор", description: null,
            systemPrompt: null, model: null, effort: null, scope: PersonaScope.Global, projectId: null,
            color: null, greeting: null, memoryEnabled: false);
        var executor = _personas.Create(user.Id, "Исполнитель", role: "Разработчик", description: null,
            systemPrompt: null, model: null, effort: null, scope: PersonaScope.Global, projectId: null,
            color: null, greeting: null, memoryEnabled: false);
        var parent = await _sessions.CreatePersonaChatAsync(user.Id, delegator.Id, ClaudeMode.AcceptEdits,
            name: "Чат постановщика");
        StubProcess(parent);

        var created = _tasks.Create(null, user.Id, new CreateTaskRequest("Сдать шаг"));
        _tasks.MarkClaudeStarted(created.Id, "executor-session", Now.AddHours(-2));
        _tasks.MarkClaudeResult(created.Id, "success");
        var task = _tasks.GetById(created.Id)!;
        task.CreatedByPersonaId = delegator.Id;
        task.PersonaId = executor.Id;
        task.SourceSessionId = parent.Id;
        task.ResultMarkdown = "Шаг готов, тесты зелёные.";
        task.Status = TaskItemStatus.Done;
        task.CompletedAt = Now.AddMinutes(-30);
        task.UpdatedAt = Now.AddHours(-1);
        return (task, parent);
    }

    [Fact]
    public async Task CheckStalledExecutorAsync_МногошаговаяЗадачаМеждуХодами_НиОкликаНиУведомления()
    {
        // Ход закончился минуту назад — следующий вполне может начаться сам
        var (task, _) = await ArrangeExecutorChatAsync(silence: TimeSpan.FromMinutes(1));

        await _sut.CheckStalledExecutorAsync(task, Now);

        var after = _tasks.GetById(task.Id)!;
        after.ExecutorNudgedAt.Should().BeNull();
        after.ExecutorStaleAlertedAt.Should().BeNull();
        Sent<UserMessageMessage>().Should().BeEmpty("между ходами исполнителя дёргать нельзя");
        (await CountNotificationsAsync(task.OwnerId!)).Should().Be(0);
    }

    [Fact]
    public async Task CheckStalledExecutorAsync_ЧатМолчит_ОкликаетИсполнителяРовноОдин()
    {
        var (task, chat) = await ArrangeExecutorChatAsync(silence: TimeSpan.FromMinutes(20));

        await _sut.CheckStalledExecutorAsync(task, Now);
        // Второй тик планировщика через полминуты — оклик не должен повториться
        await _sut.CheckStalledExecutorAsync(_tasks.GetById(task.Id)!, Now.AddSeconds(30));

        var after = _tasks.GetById(task.Id)!;
        after.ExecutorNudgedAt.Should().Be(Now);
        after.ExecutorStaleAlertedAt.Should().BeNull("человека зовём только если оклик не помог");
        var nudge = Sent<UserMessageMessage>().Should().ContainSingle("оклик ровно один").Subject;
        nudge.StaffNote.Should().Be(TaskExecutionService.StaleNudgeStaffNote,
            "в ленте это плашка-разделитель, а не пузырь с сырым служебным промптом");
        nudge.Text.Should().Contain("tasks_complete").And.Contain("chats_report_up");
        (await CountNotificationsAsync(task.OwnerId!)).Should().Be(0,
            "человека на этом шаге ещё не трогаем");
        chat.Id.Should().Be(task.LinkedSessionId, "оклик уходит в чат самого исполнителя");
    }

    [Fact]
    public async Task CheckStalledExecutorAsync_ОкликНеПомог_РовноОдноУведомлениеЧеловеку()
    {
        var (task, _) = await ArrangeExecutorChatAsync(silence: TimeSpan.FromMinutes(40));
        _tasks.MarkExecutorNudged(task.Id, Now.AddMinutes(-20));

        await _sut.CheckStalledExecutorAsync(_tasks.GetById(task.Id)!, Now);
        await _sut.CheckStalledExecutorAsync(_tasks.GetById(task.Id)!, Now.AddSeconds(30));

        var after = _tasks.GetById(task.Id)!;
        after.ExecutorStaleAlertedAt.Should().Be(Now);
        var items = await _notifStore.GetListAsync(task.OwnerId!);
        items.Should().ContainSingle("о брошенной задаче человека зовут один раз");
        items[0].Title.Should().Be("Задача осталась в работе");
        Sent<UserMessageMessage>().Should().BeEmpty("второго оклика исполнителю быть не должно");
    }

    [Fact]
    public async Task CheckStalledExecutorAsync_ПерезапускИсполнителя_СбрасываетОтметкиСтраховки()
    {
        // Человек перезапустил исполнителя — новая попытка получает и свой оклик, и своё
        // уведомление, иначе страховка молчала бы навсегда
        var (task, chat) = await ArrangeExecutorChatAsync(silence: TimeSpan.FromMinutes(40));
        _tasks.MarkExecutorNudged(task.Id, Now.AddMinutes(-20));
        await _sut.CheckStalledExecutorAsync(_tasks.GetById(task.Id)!, Now);
        _tasks.GetById(task.Id)!.ExecutorStaleAlertedAt.Should().NotBeNull();

        _tasks.MarkClaudeStarted(task.Id, chat.Id, Now);

        var after = _tasks.GetById(task.Id)!;
        after.ExecutorNudgedAt.Should().BeNull();
        after.ExecutorStaleAlertedAt.Should().BeNull();
    }

    // W4-HOLD-I (контракт §1 :179): резолв паузы — на стороне вызывающего (CheckStalledExecutorAsync),
    // предикат остаётся чистым. Шаг удержанной фичи, чей чат молчит больше порога, не получает
    // ничего: ни оклика, ни уведомления. Мутация: убрать FeatureIsPaused в CheckStalledExecutorAsync
    // — первый оклик краснеет.
    [Fact]
    public async Task CheckStalledExecutorAsync_HoldFeature_СтраховкаМолчит()
    {
        var user = _userStore.Add("stall-hold", "password123", "user");
        var epic = _tasks.Create(null, user.Id, new CreateTaskRequest("Фича на паузе", Role: "feature"));
        _tasks.SetHold(epic.Id, "manual");
        var created = _tasks.Create(null, user.Id, new CreateTaskRequest("Шаг удержанной фичи",
            Role: "step", FeatureId: epic.Id, Status: TaskItemStatus.InProgress));
        var chat = await _sessions.CreateChatAsync(user.Id, ClaudeMode.AcceptEdits, name: "exec");
        StubProcess(chat);
        chat.Status = SessionStatus.Active;
        chat.UpdatedAt = Now - TimeSpan.FromMinutes(20);
        _tasks.MarkClaudeStarted(created.Id, chat.Id, Now.AddHours(-2));
        _tasks.MarkClaudeResult(created.Id, "success");

        await _sut.CheckStalledExecutorAsync(_tasks.GetById(created.Id)!, Now);

        var after = _tasks.GetById(created.Id)!;
        after.ExecutorNudgedAt.Should().BeNull("задач удержанной фичи сторож не окликает");
        after.ExecutorStaleAlertedAt.Should().BeNull();
        Sent<UserMessageMessage>().Should().BeEmpty("оклика в чат исполнителя нет");
        (await CountNotificationsAsync(user.Id)).Should().Be(0, "человека во время паузы не зовём");
    }

    // --- Ленивый резолв блокера (дефект 7f403c13) -----------------------------------
    // Крючок OpenBlockerLookup читает history.json чата-постановщика целиком. До правки
    // его звали для КАЖДОЙ незакрытой задачи на каждом тике (прод 2026-11-05: ~1100 загрузок
    // раз в 30 с). Признак нужен только исходам Nudge/Alert — для остальных крючок не зовём.
    // Мутация: вернуть безусловный вызов крючка — первый тест краснеет.

    [Fact]
    public async Task CheckStalledExecutorAsync_ЗадачаНеЗапускалась_КрючокБлокераНеЗовётся()
    {
        var calls = 0;
        _sut.OpenBlockerLookup = _ => { calls++; return Task.FromResult(true); };
        var todo = _tasks.Create(null, "user-1", new CreateTaskRequest("Ещё не начата"));
        todo.Status.Should().Be(TaskItemStatus.Todo);
        todo.ClaudeStartedAt.Should().BeNull();

        await _sut.CheckStalledExecutorAsync(todo, Now);
        // Исполнитель между ходами (тишина короче порога) — признак тоже не нужен
        var (fresh, _) = await ArrangeExecutorChatAsync(silence: TimeSpan.FromMinutes(1));
        await _sut.CheckStalledExecutorAsync(fresh, Now);

        calls.Should().Be(0, "признак блокера не влияет на решение — историю постановщика не читаем");
        Sent<UserMessageMessage>().Should().BeEmpty();
    }

    [Fact]
    public async Task CheckStalledExecutorAsync_ЗастрялСОткрытымБлокером_ЖдётОтветаКакРаньше()
    {
        var calls = 0;
        _sut.OpenBlockerLookup = _ => { calls++; return Task.FromResult(true); };
        // Чат молчит дольше порога — без блокера был бы Nudge, с блокером сразу зов человека
        var (task, _) = await ArrangeExecutorChatAsync(silence: TimeSpan.FromMinutes(20));

        await _sut.CheckStalledExecutorAsync(task, Now);

        calls.Should().Be(1);
        var after = _tasks.GetById(task.Id)!;
        after.ExecutorNudgedAt.Should().BeNull("при открытом блокере исполнителя не окликаем");
        after.ExecutorStaleAlertedAt.Should().Be(Now);
        var items = await _notifStore.GetListAsync(task.OwnerId!);
        items.Should().ContainSingle().Which.Title.Should().Be("Исполнитель ждёт ответа по блокеру");
        Sent<UserMessageMessage>().Should().BeEmpty("оклика в чат исполнителя нет");
    }

    // --- Закрытая задача без итога хода: доклад по одному сигналу D --------------
    // Случай 2026-10-01: итог успешного хода отбросили, задача в Done, доклад не ушёл
    // никогда, а страховка молчала — для Done она не срабатывала вовсе.

    private static TaskItem DoneWithoutResult()
    {
        var task = StaleTask();
        task.Status = TaskItemStatus.Done;
        task.ClaudeResult = null;
        return task;
    }

    [Fact]
    public void ClassifyStall_ЗакрытаБезИтогаХодаИЧатМолчит_ДоставляемДоклад()
    {
        var action = TaskExecutionService.ClassifyStall(DoneWithoutResult(),
            Chat(SessionStatus.Active, Now.AddMinutes(-16)), Now, Stale);

        action.Should().Be(TaskExecutionService.ExecutorStallAction.DeliverCompletion);
    }

    [Fact]
    public void ClassifyStall_ЗакрытаБезИтогаНоХодИдёт_Ждём()
    {
        // tasks_complete пришёл посреди хода — R вот-вот приедет штатно
        var action = TaskExecutionService.ClassifyStall(DoneWithoutResult(),
            Chat(SessionStatus.Working, Now.AddHours(-1)), Now, Stale);

        action.Should().Be(TaskExecutionService.ExecutorStallAction.None);
    }

    [Fact]
    public void ClassifyStall_ЗакрытаБезИтогаДавно_НеРассылаемЛавиной()
    {
        var task = DoneWithoutResult();
        task.UpdatedAt = Now - TaskExecutionService.NudgeWindow.Add(TimeSpan.FromHours(1));

        var action = TaskExecutionService.ClassifyStall(task,
            Chat(SessionStatus.Active, task.UpdatedAt), Now, Stale);

        action.Should().Be(TaskExecutionService.ExecutorStallAction.None);
    }

    [Fact]
    public void ClassifyStall_ЗакрытаСИтогомХодаИДоставлено_НичегоНеДелаем()
    {
        var task = StaleTask();
        task.Status = TaskItemStatus.Done;
        task.CompletionDelivered = true;

        var action = TaskExecutionService.ClassifyStall(task,
            Chat(SessionStatus.Active, Now.AddHours(-1)), Now, Stale);

        action.Should().Be(TaskExecutionService.ExecutorStallAction.None);
    }

    // S1, окно W2: Done и R=success сохранены, а замок доставки свободен — доставка не
    // случилась (старый порядок успевал занять флаг раньше карточки, либо процесс упал между
    // ними). Раньше такая задача не доставлялась никогда. Теперь — доставка страховкой.
    [Fact]
    public void ClassifyStall_ЗакрытаСИтогомХодаБезДоставки_Доставляем()
    {
        var task = StaleTask();
        task.Status = TaskItemStatus.Done;

        var action = TaskExecutionService.ClassifyStall(task,
            Chat(SessionStatus.Active, Now.AddHours(-1)), Now, Stale);

        action.Should().Be(TaskExecutionService.ExecutorStallAction.DeliverCompletion);
    }

    // S1, окно W2 целиком: страховка доставляет ровно одну карточку и одну реакцию, повторный
    // тик ничего не добавляет (замок доставки занят, ClassifyStall → None).
    [Fact]
    public async Task CheckStalledExecutorAsync_ЗакрытаСИтогомХодаБезДоставки_ОднаКарточкаИОднаРеакция()
    {
        var (task, parent) = await ArrangeUndeliveredDoneAsync();

        TaskExecutionService.ClassifyStall(task, null, Now, Stale)
            .Should().Be(TaskExecutionService.ExecutorStallAction.DeliverCompletion);

        await _sut.CheckStalledExecutorAsync(_tasks.GetById(task.Id)!, Now);

        _tasks.GetById(task.Id)!.CompletionDelivered.Should().BeTrue();
        (await CountReportAsync(parent.Id)).Should().Be((1, 1));

        // Повторный тик: замок занят — ни карточки, ни реакции.
        TaskExecutionService.ClassifyStall(_tasks.GetById(task.Id)!, null, Now, Stale)
            .Should().Be(TaskExecutionService.ExecutorStallAction.None);
        await _sut.CheckStalledExecutorAsync(_tasks.GetById(task.Id)!, Now.AddSeconds(30));
        (await CountReportAsync(parent.Id)).Should().Be((1, 1));
    }

    [Fact]
    public async Task CheckStalledExecutorAsync_ЗакрытаБезИтогаХода_ОдинДоклад()
    {
        var (task, _) = await ArrangeExecutorChatAsync(silence: TimeSpan.FromMinutes(20));
        var tracked = _tasks.GetById(task.Id)!;
        tracked.ClaudeResult = null;
        tracked.Status = TaskItemStatus.Done;

        await _sut.CheckStalledExecutorAsync(tracked, Now);
        await _sut.CheckStalledExecutorAsync(_tasks.GetById(task.Id)!, Now.AddSeconds(30));

        var after = _tasks.GetById(task.Id)!;
        after.CompletionDelivered.Should().BeTrue();
        after.ClaudeResult.Should().Be("success");
        (await CountNotificationsAsync(task.OwnerId!)).Should().Be(1, "доклад уходит ровно один раз");
        Sent<UserMessageMessage>().Should().BeEmpty("закрытую задачу исполнителю не окликают");
    }
}
