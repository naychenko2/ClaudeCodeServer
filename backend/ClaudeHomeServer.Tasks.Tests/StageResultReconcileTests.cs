using ClaudeHomeServer.Models;
using ClaudeHomeServer.Protocol;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.Composition;
using ClaudeHomeServer.Services.Tasks;
using ClaudeHomeServer.Services.Tasks.Journal;
using ClaudeHomeServer.Services.Tasks.Projector;
using FluentAssertions;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging.Abstractions;

namespace ClaudeHomeServer.Tasks.Tests;

// S-DL: сверка карточек результата этапа (FeatureWatchService, пункт 4 разреза).
// Падение между Done и публикацией ловится на старте сервиса и на тике будильника фичи:
// Done-артефакт с Show=on, карточки (taskId, vN) в ключевом чате нет → публикация.
// Идемпотентность — по Id карточки (stage-result:{taskId}:v{N}): две доставки одного Done
// (событие + тик) дают одну карточку. Решение, принятое до рестарта, не теряется: карточка —
// снимок, а решение живёт в TaskItem.StageDecision (стор задач).
//
// Мутации (вывод — в отчёте):
//  • «убрать детерминированный id» (случайный id в сверке) — А2 красный: повторный тик
//    не видит карточку в истории и публикует вторую;
//  • «публиковать при Show=off» — ShowOff красный: карточка появляется;
//  • «снимать ожидание/стартовать зависимый шаг при публикации» — А2 красный: AwaitingHuman
//    снят либо шаг не в todo.
public class StageResultReconcileTests : IDisposable
{
    private static readonly DateTime T0 = new(2026, 12, 10, 12, 0, 0, DateTimeKind.Utc);
    private const string Owner = "u-sdl";
    private const string KeyChat = "chat-key";

    private readonly string _dir = Path.Combine(Path.GetTempPath(), "sdl_" + Guid.NewGuid().ToString("N"));
    private readonly TaskManager _tasks;
    private readonly FeatureJournalStore _journal;
    private readonly string _stateDir;
    private readonly FakeHub _hub = new();

    public StageResultReconcileTests()
    {
        Directory.CreateDirectory(_dir);
        var config = new ConfigurationBuilder()
            .AddInMemoryCollection(new Dictionary<string, string?>
            {
                ["DataPath"] = Path.Combine(_dir, "projects.json"),
            })
            .Build();
        _tasks = new TaskManager(config);
        _journal = new FeatureJournalStore(Path.Combine(_dir, "feature-journal"));
        _stateDir = Path.Combine(_dir, "feature-watch");
        _hub.Add(KeyChat, SessionStatus.Active);
    }

    public void Dispose() => Directory.Delete(_dir, true);

    // Новый экземпляр сторожа — как после рестарта: состояние с диска, швы подставлены.
    private FeatureWatchService Sut() => new(_tasks, _journal,
        new ServiceCollection().BuildServiceProvider(),
        new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>()).Build(),
        NullLogger<FeatureWatchService>.Instance)
    {
        Sender = _hub,
        Sessions = _hub,
        States = new FeatureWatchStateStore(_stateDir),
    };

    // Фича с маршрутом plan (Show/Approval — параметры) → step; ключевой чат — KeyChat.
    private TaskItem Arrange(bool show = true, bool approval = true)
    {
        var epic = _tasks.Create(null, Owner, new CreateTaskRequest(
            Title: "Фича S-DL", Role: TaskRoles.Feature, CreatedByHuman: false));
        _tasks.ConfirmWorkflow(epic.Id, new FeatureWorkflow
        {
            TemplateId = "test-sdl",
            Scope = "global",
            Stages =
            [
                new RouteStage { Id = "plan", Role = TaskRoles.Plan, Title = "План", Show = show, Approval = approval },
                new RouteStage { Id = "step", Role = TaskRoles.Step, Title = "Шаги", After = ["plan"] },
            ],
            ConfirmedVersion = 1,
            ConfirmedAt = T0,
        }, onlyIfUnconfirmed: false, source: WorkflowConfirmationSources.Human);
        epic.SourceSessionId = KeyChat;
        return epic;
    }

    // Done-артефакт этапа: plan-задача, доведённая до Done (ApplyStageResultVersion ставит
    // ResultVersion=1 и решение: pending при явном Approval, approved/auto при off).
    private TaskItem DonePlanArtifact(TaskItem epic)
    {
        var task = _tasks.Create(null, Owner, new CreateTaskRequest(
            Title: "План фичи", Role: TaskRoles.Plan, FeatureId: epic.Id, StageId: "plan",
            ResultMarkdown: "План собран: первый абзац."));
        _tasks.Update(task.Id, new UpdateTaskRequest { Status = TaskItemStatus.Done });
        return _tasks.GetById(task.Id)!;
    }

    // A2: рестарт между Done и публикацией — ровно одна карточка, решение не потеряно,
    // ожидание не снято, автохода нет, зависимый шаг не запущен.
    [Fact]
    public async Task РестартМеждуDoneИПубликацией_ОднаКарточка()
    {
        var epic = Arrange();
        var plan = DonePlanArtifact(epic);
        var step = _tasks.Create(null, Owner, new CreateTaskRequest(
            Title: "Шаг S1", Role: TaskRoles.Step, FeatureId: epic.Id, StageId: "step"));
        // Исходное состояние: карточки в ключевом чате нет.
        _hub.History.Should().NotContainKey(KeyChat);

        // «Рестарт»: новый экземпляр сторожа и повторный тик будильника фичи.
        await Sut().TickAsync(T0);
        await Sut().TickAsync(T0.AddMinutes(5));

        var cards = _hub.History.GetValueOrDefault(KeyChat)
            ?.OfType<StoredStageResultMessage>().ToList();
        cards.Should().HaveCount(1, "две доставки одного Done дают одну карточку");
        cards![0].Id.Should().Be($"stage-result:{plan.Id}:v1");
        cards[0].TaskId.Should().Be(plan.Id);
        cards[0].Version.Should().Be(1);

        // Решение, принятое до рестарта, не теряется: состояние остаётся pending.
        _tasks.GetById(plan.Id)!.StageDecision!.State.Should().Be(StageDecisionStates.Pending);
        // Ожидание «согласование v1» не снято публикацией.
        _tasks.GetById(plan.Id)!.AwaitingHumanSince.Should().NotBeNull();
        // Автохода нет: сторож не шлёт текстовых карточек (публикация карточки — без хода).
        _hub.SentTexts.Should().BeEmpty();
        // Зависимый шаг не запущен: остаётся в todo.
        _tasks.GetById(step.Id)!.Status.Should().Be(TaskItemStatus.Todo);
        _tasks.GetById(step.Id)!.ClaudeStartedAt.Should().BeNull();
    }

    // Доработка S-DL (R-P2C): легаси-фича без маршрута — Show считается включённым
    // (то же правило, что у событийной доставки TaskExecutionService.StageShowOf):
    // рестарт между Done и публикацией восстанавливает ровно одну карточку.
    // Мутация: вернуть ранний отказ для Workflow=null в ReconcileStageResultsAsync —
    // тест краснеет (карточка не публикуется).
    [Fact]
    public async Task ЛегасиФичаБезМаршрута_РестаркВосстанавливаетОднуКарточку()
    {
        // Эпик без ConfirmWorkflow: у задач нет слепка этапа (ApplyWorkflowStage
        // пропускает route=null), у артефакта нет решения (StageApprovalOf → null).
        var epic = _tasks.Create(null, Owner, new CreateTaskRequest(
            Title: "Легаси-фича", Role: TaskRoles.Feature, CreatedByHuman: false));
        epic.SourceSessionId = KeyChat;
        var plan = DonePlanArtifact(epic);
        var step = _tasks.Create(null, Owner, new CreateTaskRequest(
            Title: "Шаг S1", Role: TaskRoles.Step, FeatureId: epic.Id));
        // Исходное состояние: карточки в ключевом чате нет; состояние результата и
        // ожидание — снимок до сверки.
        _hub.History.Should().NotContainKey(KeyChat);
        var stateBefore = _tasks.GetById(plan.Id)!.StageDecision;
        var awaitingBefore = _tasks.GetById(plan.Id)!.AwaitingHumanSince;

        // «Рестарт»: новый экземпляр сторожа и повторный тик будильника фичи.
        await Sut().TickAsync(T0);
        await Sut().TickAsync(T0.AddMinutes(5));

        var cards = _hub.History.GetValueOrDefault(KeyChat)
            ?.OfType<StoredStageResultMessage>().ToList();
        cards.Should().HaveCount(1, "две доставки одного Done дают одну карточку");
        cards![0].Id.Should().Be($"stage-result:{plan.Id}:v1");
        cards[0].TaskId.Should().Be(plan.Id);
        cards[0].Version.Should().Be(1);

        // Состояние результата и ожидание публикацией не меняются.
        _tasks.GetById(plan.Id)!.StageDecision.Should().Be(stateBefore);
        _tasks.GetById(plan.Id)!.AwaitingHumanSince.Should().Be(awaitingBefore);
        // Автохода нет: сторож не шлёт текстовых карточек.
        _hub.SentTexts.Should().BeEmpty();
        // Зависимый шаг не запущен: остаётся в todo.
        _tasks.GetById(step.Id)!.Status.Should().Be(TaskItemStatus.Todo);
        _tasks.GetById(step.Id)!.ClaudeStartedAt.Should().BeNull();
    }

    // A4: Show=off — карточки нет (страница фичи результат показывает — см. проектор-тест).
    [Fact]
    public async Task ShowOff_КарточкиНет()
    {
        var epic = Arrange(show: false, approval: false);
        DonePlanArtifact(epic);

        await Sut().TickAsync(T0);

        _hub.Published.Should().BeEmpty("Show=off не публикует карточку результата этапа");
        _hub.History.Should().NotContainKey(KeyChat);
    }

    // A4 (вторая половина): Show=off — карточки нет, но страница фичи результат показывает:
    // BuildPlans несёт версию и содержимое с задачи-артефакта (от Show не зависит).
    [Fact]
    public void ShowOff_СтраницаПоказываетРезультат()
    {
        var epic = Arrange(show: false, approval: false);
        var plan = DonePlanArtifact(epic);

        var all = new List<TaskItem> { epic };
        all.AddRange(_tasks.GetByOwner(Owner).Where(t => t.FeatureId == epic.Id));
        var plans = FeatureProjector.BuildPlans(FeatureProjector.BuildCore(epic, all));

        var shown = plans.Should().ContainSingle(p => p.TaskId == plan.Id).Subject;
        shown.HasText.Should().BeTrue("результат доступен всегда, даже если карточка выключена");
        shown.Version.Should().Be(1);
    }

    // Show=on, Approval=off: карточка публикуется со состоянием approved (кнопок нет).
    [Fact]
    public async Task ApprovalOff_КарточкаБезКнопок()
    {
        var epic = Arrange(show: true, approval: false);
        var plan = DonePlanArtifact(epic);

        await Sut().TickAsync(T0);

        var cards = _hub.History.GetValueOrDefault(KeyChat)?
            .OfType<StoredStageResultMessage>().ToList() ?? [];
        cards.Should().HaveCount(1);
        cards[0].State.Should().Be(StageDecisionStates.Approved,
            "Approval=off — решение approved/auto, кнопок у карточки нет");
        _tasks.GetById(plan.Id)!.StageDecision!.By.Should().Be("auto");
    }

    // Обвязка: справочник сессий с историей чатов + подставная доставка карточек.
    // Текстовые карточки копятся отдельно (признак «автоход отправлен»); карточки результата
    // этапа пишутся в историю с дедупом по Id — тот же ключ, что у AppendStoredOnceAsync.
    public sealed class FakeHub : ISessionDirectory, IKeyChatCardSender
    {
        private readonly Dictionary<string, Session> _byId = new();
        public Dictionary<string, List<StoredMessage>> History { get; } = new();
        public List<(string SessionId, string Text)> SentTexts { get; } = [];
        public List<(string SessionId, string Id)> Published { get; } = [];

        public Session Add(string id, SessionStatus status) =>
            _byId[id] = new Session { Id = id, Status = status };
        public Session? GetById(string id) => _byId.GetValueOrDefault(id);
        public IReadOnlyCollection<Session> GetAll() => _byId.Values;
        public string? ResolveOwnerId(Session s) => Owner;
        public Task<IReadOnlyList<StoredMessage>> GetHistoryAsync(string sessionId) =>
            Task.FromResult<IReadOnlyList<StoredMessage>>(History.GetValueOrDefault(sessionId) ?? []);
        public bool SetWikiMark(string sessionId, string? mark) => false;
        public bool HasPendingMessage(string sessionId) => false;

        public Task<bool> TrySendAsync(string sessionId, string text)
        {
            SentTexts.Add((sessionId, text));
            return Task.FromResult(true);
        }

        public Task<bool> TryPublishStageResultAsync(string sessionId, TaskItem task)
        {
            var id = $"stage-result:{task.Id}:v{task.ResultVersion}";
            Published.Add((sessionId, id));
            var list = History.GetValueOrDefault(sessionId) ?? [];
            // Дедуп по Id — как у AppendStoredOnceAsync: повтор той же версии не удваивает.
            if (!list.OfType<StoredStageResultMessage>().Any(m => m.Id == id))
            {
                list.Add(new StoredStageResultMessage
                {
                    Id = id,
                    TaskId = task.Id,
                    StageId = task.Stage?.StageId ?? "",
                    Role = task.Role ?? "",
                    Version = task.ResultVersion ?? 0,
                    State = task.StageDecision?.State ?? "",
                });
                History[sessionId] = list;
            }
            return Task.FromResult(true);
        }
    }
}