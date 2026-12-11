using ClaudeHomeServer.Models;
using ClaudeHomeServer.Protocol;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.Composition;
using ClaudeHomeServer.Services.Tasks;
using ClaudeHomeServer.Services.Tasks.Journal;
using FluentAssertions;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging.Abstractions;

namespace ClaudeHomeServer.Tasks.Tests;

// S2: сверка карточек сдачи step/rework на старте и тике будильника (разрез ccd87797).
// Потерянная карточка (падение между Done и записью карточки — окна W1/W2) восстанавливается
// рядом со сверкой S-DL: префильтр по уже загруженной истории ключевого чата, шов — только
// для кандидатов без карточки. Здесь — уровень сторожа (префильтр, идемпотентность, границы
// кандидата, фильтр причин Take); решение по задаче внутри шва (адресат, CAS, реакция,
// Hold/AwaitingHuman) проверяется в ClaudeHomeServer.Tests
// (TaskExecutionServiceCompletionRecoveryTests) на боевом TaskExecutionService.
//
// Мутации (вывод — в отчёте):
//  • «не звать шов для кандидатов без карточки» (убрать префильтр) — тест рестарта красный
//    (шов зовётся на каждом тике);
//  • «Take без фильтра причин» — тест фильтра красный (снятие паузы забирает awaiting_human);
//  • «Restore одной причиной (FirstOrDefault)» — тест возврата пометки в FeatureWatchServiceTests
//    красный (awaiting_human превращается в feature_paused).
public class CompletionReportReconcileTests : IDisposable
{
    private static readonly DateTime T0 = new(2026, 12, 11, 12, 0, 0, DateTimeKind.Utc);
    private const string Owner = "u-s2";
    private const string KeyChat = "chat-key";

    private readonly string _dir = Path.Combine(Path.GetTempPath(), "s2_" + Guid.NewGuid().ToString("N"));
    private readonly IConfiguration _config;
    private readonly TaskManager _tasks;
    private readonly FeatureJournalStore _journal;
    private readonly string _stateDir;
    private readonly FakeSessions _hub = new();

    public CompletionReportReconcileTests()
    {
        Directory.CreateDirectory(_dir);
        _config = new ConfigurationBuilder()
            .AddInMemoryCollection(new Dictionary<string, string?>
            {
                ["DataPath"] = Path.Combine(_dir, "projects.json"),
            })
            .Build();
        _tasks = new TaskManager(_config);
        _journal = new FeatureJournalStore(Path.Combine(_dir, "feature-journal"));
        _stateDir = Path.Combine(_dir, "feature-watch");
        _hub.Add(KeyChat, SessionStatus.Active).UpdatedAt = T0;
    }

    public void Dispose() => Directory.Delete(_dir, true);

    // Новый экземпляр сторожа — как после рестарта: состояние с диска, швы подставлены.
    private FeatureWatchService Sut(IKeyChatCardSender sender, TaskManager? tasks = null) =>
        new(tasks ?? _tasks, _journal,
            new ServiceCollection().BuildServiceProvider(),
            new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>()).Build(),
            NullLogger<FeatureWatchService>.Instance)
        {
            Sender = sender,
            Sessions = _hub,
            States = new FeatureWatchStateStore(_stateDir),
        };

    // Фича с ключевым чатом KeyChat (эпик.SourceSessionId — звено цепочки FeatureKeyChain).
    private TaskItem ArrangeFeature()
    {
        var epic = _tasks.Create(null, Owner, new CreateTaskRequest("Фича S2", Role: TaskRoles.Feature));
        epic.SourceSessionId = KeyChat;
        return epic;
    }

    // Сданная задача шага: Done, исполнитель запускался, CompletedAt свежий (в окне 24 ч).
    private TaskItem DoneStep(TaskItem epic, string stepRef)
    {
        var t = _tasks.Create(null, Owner, new CreateTaskRequest("Шаг " + stepRef));
        t.FeatureId = epic.Id;
        t.Role = TaskRoles.Step;
        t.StepRef = stepRef;
        _tasks.MarkClaudeStarted(t.Id, "exec-" + stepRef, DateTime.UtcNow.AddHours(-1));
        t.Status = TaskItemStatus.Done;
        t.CompletedAt = DateTime.UtcNow.AddMinutes(-5);
        return t;
    }

    // c1: рестарт между Done и записью карточки (окна W1/W2) — после сверки в истории
    // ключевого чата ровно 1 карточка с DelegationTaskId задачи и ровно 1 реакция; прямой
    // повтор шва — Duplicate; второй тик префильтр гасит (шов не зовётся); WakesUsed не
    // изменился: восстановление карточки — не пробуждение.
    [Fact]
    public async Task РестаркПотеряннаяКарточкаСдачи_ОднаКарточкаОднаРеакцияПовторДупликат()
    {
        var epic = ArrangeFeature();
        var step = DoneStep(epic, "S1");
        var sender = new RecoveryFakeSender(_tasks, _hub);
        var sut = Sut(sender);

        // Тик будильника зовёт ту же сверку, что и стартовая (ReconcileCompletionReportsAsync).
        await sut.TickAsync(T0);

        var cards = _hub.History.GetValueOrDefault(KeyChat)?.OfType<StoredTextMessage>()
            .Where(m => m.DelegationTaskId == step.Id).ToList();
        cards.Should().HaveCount(1, "ровно одна карточка сдачи в ключевом чате");
        sender.Reacted.Should().ContainSingle(step.Id, "ровно одна реакция");

        // Прямой повтор шва (минуя префильтр): карточка и замок на месте — Duplicate.
        var again = await sender.TryRecoverCompletionReportAsync(_tasks.GetById(step.Id)!);
        again.Should().Be(CompletionRecoveryResult.Duplicate);

        // Второй тик: префильтр видит карточку в истории — шов не зовётся, дублей нет.
        sender.Calls.Clear();
        await sut.TickAsync(T0.AddMinutes(5));
        sender.Calls.Should().BeEmpty("префильтр: карточка в истории — шов не зовётся");
        _hub.History.GetValueOrDefault(KeyChat)!.OfType<StoredTextMessage>()
            .Count(m => m.DelegationTaskId == step.Id).Should().Be(1);
        sender.Reacted.Should().ContainSingle();

        // WakesUsed не изменился: сверка карточки — не пробуждение фичи.
        new FeatureWatchStateStore(_stateDir).Load(Owner).WakesUsed
            .Should().BeEmpty("восстановление карточки — не пробуждение");
    }

    // Префильтр: карточка этого цикла уже в истории — шов не зовётся (новых чтений
    // history.json на каждом тике нет — урок 2026-11-05).
    [Fact]
    public async Task ПрефильтрКарточкаЕстьВИстории_ШовНеЗовётся()
    {
        var epic = ArrangeFeature();
        var step = DoneStep(epic, "S1");
        _hub.History[KeyChat] =
        [
            new StoredTextMessage("отчёт", personaId: "exec",
                timestamp: new DateTimeOffset(step.CompletedAt!.Value).ToUnixTimeMilliseconds(),
                delegationTaskId: step.Id),
        ];
        var sender = new RecoveryFakeSender(_tasks, _hub);

        await Sut(sender).TickAsync(T0);

        sender.Calls.Should().BeEmpty("карточка цикла уже в истории");
    }

    // Граница кандидата: CompletedAt старше 24 ч (окно NudgeWindow) — шов не зовётся,
    // давно закрытая задача сверкой не воскрешается.
    [Fact]
    public async Task CompletedAtСтарше24Ч_ШовНеЗовётся()
    {
        var epic = ArrangeFeature();
        var step = DoneStep(epic, "S1");
        step.CompletedAt = DateTime.UtcNow.AddHours(-25);
        var sender = new RecoveryFakeSender(_tasks, _hub);

        await Sut(sender).TickAsync(T0);

        sender.Calls.Should().BeEmpty("CompletedAt старше окна восстановления");
    }

    // Граница кандидата: роль не step/rework (plan) — шов не зовётся (карточки этапа — зона S-DL).
    [Fact]
    public async Task РольНеШаг_ШовНеЗовётся()
    {
        var epic = ArrangeFeature();
        var plan = _tasks.Create(null, Owner, new CreateTaskRequest("План", Role: TaskRoles.Plan));
        plan.FeatureId = epic.Id;
        _tasks.MarkClaudeStarted(plan.Id, "exec-plan", DateTime.UtcNow.AddHours(-1));
        plan.Status = TaskItemStatus.Done;
        plan.CompletedAt = DateTime.UtcNow.AddMinutes(-5);
        var sender = new RecoveryFakeSender(_tasks, _hub);

        await Sut(sender).TickAsync(T0);

        sender.Calls.Should().BeEmpty("сверка карточек сдачи — только step/rework");
    }

    // Сериализация CompletedAt туда-обратно не ломает предикат цикла (дублей 0): после
    // перезапуска TaskManager карточка момента CompletedAt остаётся карточкой этого цикла,
    // повторная сверка дубль не пишет.
    [Fact]
    public async Task CompletedAtТудаОбратноПослеПерезапуска_ДублейНет()
    {
        var epic = ArrangeFeature();
        var step = DoneStep(epic, "S1");
        var completedAt = step.CompletedAt!.Value;
        _tasks.Flush();

        // «Рестарт»: новый TaskManager читает tasks.json.
        var tasks2 = new TaskManager(_config);
        var reloaded = tasks2.GetById(step.Id)!;
        reloaded.CompletedAt.Should().Be(completedAt, "CompletedAt переживает сериализацию точно");

        // Карточка, записанная в момент CompletedAt (округление вниз до мс), — карточка цикла.
        var card = new StoredTextMessage("отчёт", personaId: "exec",
            timestamp: new DateTimeOffset(reloaded.CompletedAt!.Value.ToUniversalTime())
                .ToUnixTimeMilliseconds(),
            delegationTaskId: step.Id);
        CompletionCardCycle.IsCardOfCycle(card, reloaded).Should().BeTrue(
            "предикат цикла не сломан сериализацией");

        // Сверка после перезапуска: шов зван один раз, карточка одна, повтор — без дублей.
        var sender = new RecoveryFakeSender(tasks2, _hub);
        var sut = Sut(sender, tasks2);
        await sut.TickAsync(T0);
        await sut.TickAsync(T0.AddMinutes(5));

        sender.Calls.Should().ContainSingle(step.Id);
        _hub.History.GetValueOrDefault(KeyChat)!.OfType<StoredTextMessage>()
            .Count(m => m.DelegationTaskId == step.Id).Should().Be(1, "дублей нет");
    }

    // Фильтр причин Take (S2): снятие паузы берёт ТОЛЬКО feature_paused — пометка
    // awaiting_human (сдача ждёт решения человека) остаётся до снятия ожидания.
    [Fact]
    public async Task ТейкПометокСФильтромПричин_БерётТолькоУказанные()
    {
        var epic = ArrangeFeature();
        var paused = DoneStep(epic, "S1");
        paused.ReportReactionPendingAt = DateTime.UtcNow;
        paused.ReportReactionPendingReason = "feature_paused";
        var human = DoneStep(epic, "S2");
        human.ReportReactionPendingAt = DateTime.UtcNow;
        human.ReportReactionPendingReason = "awaiting_human";

        var onlyPaused = await _tasks.TakeReportReactionsPending(epic.Id, Owner,
            new HashSet<string> { "feature_paused" });
        onlyPaused.Select(t => t.Task.Id).Should().BeEquivalentTo([paused.Id]);
        onlyPaused[0].Reason.Should().Be("feature_paused");
        human.ReportReactionPendingAt.Should().NotBeNull(
            "снятие паузы не забирает сдачу, ждущую решения человека");

        // Шаг 0 будильника берёт все причины.
        var all = await _tasks.TakeReportReactionsPending(epic.Id, Owner);
        all.Select(t => t.Task.Id).Should().BeEquivalentTo([human.Id]);
        all[0].Reason.Should().Be("awaiting_human");
    }

    // Исключение шва не валит тик и не выходит из BackgroundService: лог, следующий тик
    // повторит.
    [Fact]
    public async Task ИсключениеШва_ТикЖивой()
    {
        var epic = ArrangeFeature();
        DoneStep(epic, "S1");
        var sender = new RecoveryFakeSender(_tasks, _hub) { Throw = true };
        var sut = Sut(sender);

        await sut.Invoking(s => s.TickAsync(T0)).Should().NotThrowAsync();
        sender.Calls.Should().ContainSingle();
    }

    // Обвязка: справочник сессий с изменяемой историей + симуляция шва сверки поверх
    // боевого TaskManager (кандидат → флаг → карточка с дедупом по предикату цикла → CAS →
    // реакция). Логика шва-оригинала — в TaskExecutionServiceCompletionRecoveryTests.
    public sealed class RecoveryFakeSender : IKeyChatCardSender
    {
        private readonly TaskManager _tasks;
        private readonly FakeSessions _hub;
        public List<string> Calls { get; } = [];
        public List<string> Reacted { get; } = [];
        public List<(string SessionId, string Text)> SentTexts { get; } = [];
        public bool Throw;

        public RecoveryFakeSender(TaskManager tasks, FakeSessions hub)
        {
            _tasks = tasks;
            _hub = hub;
        }

        public Task<bool> TrySendAsync(string sessionId, string text)
        {
            SentTexts.Add((sessionId, text));
            return Task.FromResult(true);
        }

        public Task<CompletionRecoveryResult> TryRecoverCompletionReportAsync(TaskItem task)
        {
            Calls.Add(task.Id);
            if (Throw) throw new IOException("сверка не удалась");
            var now = DateTime.UtcNow;
            if (!CompletionCardCycle.IsRecoveryCandidate(task, now))
                return Task.FromResult(CompletionRecoveryResult.Skipped);
            if (task.CompletionDelivered)
                return Task.FromResult(CompletionRecoveryResult.Duplicate);
            var list = _hub.History.GetValueOrDefault(KeyChat) ?? [];
            if (list.Any(m => CompletionCardCycle.IsCardOfCycle(m, task)))
                return Task.FromResult(CompletionRecoveryResult.Duplicate);
            list.Add(new StoredTextMessage("отчёт", personaId: "exec",
                timestamp: DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(),
                delegationTaskId: task.Id));
            _hub.History[KeyChat] = list;
            if (!_tasks.TryMarkCompletionDelivered(task.Id, persistNow: true))
                return Task.FromResult(CompletionRecoveryResult.Duplicate);
            Reacted.Add(task.Id);
            return Task.FromResult(CompletionRecoveryResult.Restored);
        }
    }

    public sealed class FakeSessions : ISessionDirectory
    {
        private readonly Dictionary<string, Session> _byId = new();
        public Dictionary<string, List<StoredMessage>> History { get; } = new();

        public Session Add(string id, SessionStatus status) =>
            _byId[id] = new Session { Id = id, Status = status };
        public Session? GetById(string id) => _byId.GetValueOrDefault(id);
        public IReadOnlyCollection<Session> GetAll() => _byId.Values;
        public string? ResolveOwnerId(Session s) => Owner;
        public Task<IReadOnlyList<StoredMessage>> GetHistoryAsync(string sessionId) =>
            Task.FromResult<IReadOnlyList<StoredMessage>>(History.GetValueOrDefault(sessionId) ?? []);
        public bool SetWikiMark(string sessionId, string? mark) => false;
        public bool HasPendingMessage(string sessionId) => false;
    }
}