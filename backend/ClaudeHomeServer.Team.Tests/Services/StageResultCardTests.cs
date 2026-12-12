using ClaudeHomeServer.Models;
using ClaudeHomeServer.Protocol;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.Tasks;
using ClaudeHomeServer.Tests.Helpers;
using FluentAssertions;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;

namespace ClaudeHomeServer.Tests.Services;

// S-DL: карточка результата этапа (stage_result) на РЕАЛЬНОМ сторе истории чата.
// A1: две доставки одного Done (событие TaskCompleted + прямой вызов той же точки доставки)
// дают ОДНУ карточку — ключ идемпотентности детерминированный Id
// (stage-result:{taskId}:v{N}), а не экземпляр доставщика. Тик будильника фичи (третья
// доставка) проверяется в Tasks.Tests (StageResultReconcileTests.РестартМеждуDoneИПубликацией):
// TickAsync — internal вертикали Tasks, Team.Tests его не видят.
// A4: Approval=off — карточка со состоянием approved (кнопок нет); Show=off — карточки нет,
// а страница фичи результат показывает (BuildPlans несёт версию и состояние с задачи).
//
// Мутации (вывод — в отчёте):
//  • «убрать детерминированный id/upsert» (случайный id или пустой предикат дедупа) —
//    A1 красный: в истории две карточки;
//  • «публиковать при Show=off» — ShowOff красный: карточка появляется.
public class StageResultCardTests : IClassFixture<TeamWaveServiceTests.Fixture>
{
    private readonly TeamWaveServiceTests.Fixture _fx;
    private readonly IConfiguration _config;
    private readonly TaskExecutionService _sut;
    private readonly UserStore _userStore;

    public StageResultCardTests(TeamWaveServiceTests.Fixture fx)
    {
        _fx = fx;
        _config = new ConfigurationBuilder()
            .AddInMemoryCollection(new Dictionary<string, string?>
            {
                ["DataPath"] = Path.Combine(fx.Dir, "projects.json"),
            })
            .Build();
        _userStore = new UserStore(_config, new FakeHostEnvironment(), NullLogger<UserStore>.Instance);
        var jwt = new JwtService(_config, _userStore, NullLogger<JwtService>.Instance);
        var push = new PushService(_config, new PushSubscriptionStore(_config), jwt,
            NullLogger<PushService>.Instance);
        var notif = new NotificationService(
            new NotificationStore(_config, NullLogger<NotificationStore>.Instance),
            fx.Broadcaster, push, fx.Personas, fx.Projects, NullLogger<NotificationService>.Instance);
        _sut = new TaskExecutionService(fx.Tasks, fx.Sessions, fx.Personas, fx.Broadcaster,
            push, notif, NullLogger<TaskExecutionService>.Instance, _config, projects: fx.Projects);
    }

    // Фича с маршрутом plan (Show/Approval — параметры) и ключевым чатом владельца.
    // Чат — в проекте владельца: чат вне проектов зовёт ResolveChatRoot (нужна запись
    // пользователя), а у чата с проектом владелец берётся из проекта.
    private async Task<(TaskItem Epic, Session Chat, string Owner)> ArrangeAsync(bool show, bool approval)
    {
        var owner = "u-sdl-" + Guid.NewGuid().ToString("N")[..8];
        var project = _fx.Projects.Create("sdl-" + owner,
            Path.Combine(_fx.Dir, "proj-" + owner), owner, "tester", createDirectory: true);
        var chat = await _fx.Sessions.CreateAsync(project.Id, ClaudeMode.Auto);
        var epic = _fx.Tasks.Create(null, owner, new CreateTaskRequest(
            Title: "Фича S-DL", Role: TaskRoles.Feature, CreatedByHuman: false));
        _fx.Tasks.ConfirmWorkflow(epic.Id, new FeatureWorkflow
        {
            TemplateId = "test-sdl-card",
            Scope = "global",
            Stages =
            [
                new RouteStage { Id = "plan", Role = TaskRoles.Plan, Title = "План", Show = show, Approval = approval },
                new RouteStage { Id = "step", Role = TaskRoles.Step, Title = "Шаги", After = ["plan"] },
            ],
            ConfirmedVersion = 1,
            ConfirmedAt = DateTime.UtcNow,
        }, onlyIfUnconfirmed: false, source: WorkflowConfirmationSources.Human);
        epic.SourceSessionId = chat.Id;
        return (epic, chat, owner);
    }

    private TaskItem DonePlanArtifact(TaskItem epic, string owner)
    {
        var task = _fx.Tasks.Create(null, owner, new CreateTaskRequest(
            Title: "План фичи", Role: TaskRoles.Plan, FeatureId: epic.Id, StageId: "plan",
            ResultMarkdown: "План собран: первый абзац.\n\nВторой абзац в карточку не едет."));
        _fx.Tasks.Update(task.Id, new UpdateTaskRequest { Status = TaskItemStatus.Done });
        return _fx.Tasks.GetById(task.Id)!;
    }

    // Ждём фоновую доставку события TaskCompleted (OnTaskCompleted → Task.Run).
    private async Task<List<StoredStageResultMessage>> CardsAsync(string chatId, string taskId)
    {
        for (var i = 0; i < 100; i++)
        {
            var history = await _fx.Sessions.GetHistoryAsync(chatId);
            var cards = history.OfType<StoredStageResultMessage>()
                .Where(c => c.TaskId == taskId).ToList();
            if (cards.Count > 0) return cards;
            await Task.Delay(50);
        }
        return (await _fx.Sessions.GetHistoryAsync(chatId))
            .OfType<StoredStageResultMessage>().Where(c => c.TaskId == taskId).ToList();
    }

    // A1: событие + прямой вызов той же точки доставки — одна карточка (taskId, vN).
    [Fact]
    public async Task ДвеДоставки_ОднаКарточка()
    {
        var (epic, chat, owner) = await ArrangeAsync(show: true, approval: true);
        var plan = DonePlanArtifact(epic, owner);

        // Доставка 1: событие TaskCompleted (фоновая). Ждём карточку.
        var cards = await CardsAsync(chat.Id, plan.Id);
        cards.Should().HaveCount(1);
        // Доставка 2: прямой вызов той же точки доставки (join R/D).
        await _sut.TryDeliverCompletionAsync(_fx.Tasks.GetById(plan.Id)!);

        var history = await _fx.Sessions.GetHistoryAsync(chat.Id);
        history.OfType<StoredStageResultMessage>()
            .Where(c => c.TaskId == plan.Id)
            .Should().HaveCount(1, "ключ идемпотентности — Id карточки, не экземпляр доставщика");
        var card = history.OfType<StoredStageResultMessage>().Single(c => c.TaskId == plan.Id);
        card.Id.Should().Be($"stage-result:{plan.Id}:v1");
        card.Version.Should().Be(1);
        card.Role.Should().Be(TaskRoles.Plan);
        card.StageId.Should().Be("plan");
        card.State.Should().Be(StageDecisionStates.Pending);
        card.Summary.Should().NotBeNullOrWhiteSpace();
    }

    // A4: Approval=off — карточка без кнопок (состояние approved, автор auto).
    [Fact]
    public async Task ApprovalOff_КарточкаБезКнопок()
    {
        var (epic, chat, owner) = await ArrangeAsync(show: true, approval: false);
        var plan = DonePlanArtifact(epic, owner);

        var cards = await CardsAsync(chat.Id, plan.Id);
        cards.Should().HaveCount(1);
        cards[0].State.Should().Be(StageDecisionStates.Approved,
            "Approval=off — решение approved/auto, кнопок у карточки нет");
        cards[0].DecidedBy.Should().Be("auto");
    }

    // A4: Show=off — карточки нет (страница фичи результат показывает — см.
    // StageResultReconcileTests.ShowOff_СтраницаПоказываетРезультат в Tasks.Tests:
    // BuildCore — internal вертикали Tasks, Team.Tests его не видят).
    [Fact]
    public async Task ShowOff_КарточкиНет()
    {
        var (epic, chat, owner) = await ArrangeAsync(show: false, approval: false);
        DonePlanArtifact(epic, owner);

        // Даём время фоновой доставке события: карточки нет.
        await Task.Delay(300);
        var history = await _fx.Sessions.GetHistoryAsync(chat.Id);
        history.OfType<StoredStageResultMessage>()
            .Should().BeEmpty("Show=off не публикует карточку результата этапа");
    }
}