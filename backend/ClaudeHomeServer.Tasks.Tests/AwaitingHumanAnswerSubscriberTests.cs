using ClaudeHomeServer.Models;
using ClaudeHomeServer.Protocol;
using ClaudeHomeServer.Services.Composition;
using ClaudeHomeServer.Services.Execution;
using ClaudeHomeServer.Services.Turn;
using ClaudeHomeServer.Services.Tasks;
using ClaudeHomeServer.Services.Tasks.Journal;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;

namespace ClaudeHomeServer.Tests.Services;

// Тесты снятия ожидания человека ответом в чате задачи (FS-E3b).
// Подписчик AwaitingHumanAnswerSubscriber по HumanMessageAccepted (издатель — приём хода
// TurnIntake, FS-E3a) находит задачу по LinkedSessionId и снимает ожидание через
// TaskManager.ClearAwaitingHuman(id, answeredAt). Платформонезависимые: пути от
// Path.GetTempPath(), ожидание — await PublishAsync (подписчик синхронный).
//
// Мутации (что тест проверяет):
// • убрать подписку bus.OnNotification в конструкторе — краснеет «ОтветВЧатеЗадачи»;
// • снять проверку владельца (task.OwnerId != ownerId) — краснеет «ЧужойВладелец»;
// • снять сравнение «AwaitingHumanSince > answeredAt» в перегрузке — краснеет ровно
//   «ОтветСтарше_НовоеОжиданиеНеСнимается» (и «ГраницаОтвета» остаётся зелёным);
// • снять try/catch обработчика — краснеет «ИсключениеTaskManager»: исключение ушло бы
//   в шину (та гасит чужие падения, TurnEventBus.cs:59–68), и собственный логгер
//   подписчика ничего не записал бы → проверка «исключение логируется собой» краснеет;
// • убрать строку AddGatedHostedService из TasksSubsystem.Register — краснеет
//   «TasksSubsystem_Register» (дескриптора IHostedService нет);
// • убрать вещание ToTaskBoard в обработчике — краснеет ровно
//   «ОтветВЧатеЗадачи_ВещаетTaskChangedОдинРаз» (отрицательные тесты «вызовов нет»
//   остаются зелёными: без события их и так нет);
// • убрать фолбэк FindEpicInFeatureKeyChat (возврат null из HandleHumanMessage) —
//   краснеют «КлючевойЧатФичи_*» (ожидание эпика без привязки к сессиям ответом
//   в ключевом чате не снимается — прод-дефект a8c8ac5d);
// • убрать проверку цепочки FeatureKeyChain.Of (условие Contains(sessionId) в
//   фолбэке) — краснеет ровно «ОтветВнеЦепочки_ОжиданийДвухФичНеТрогает»
//   (инвариант «ответ вне цепочки не снимает ожидание», ревью d1fe55e5);
// • убрать детерминированную сортировку выбора (OrderBy AwaitingHumanSince) —
//   краснеют «ОбщийЧатДвухФич_*»: без правила выбор цели снова зависит от
//   порядка обхода стора.
//
// Фолбэк (эпохи без привязки сессии): ответ человека в ключевом чате фичи
// (звено FeatureKeyChain) снимает AwaitingHumanSince ЭПИКА — тот же клир
// ClearAwaitingHuman(id, answeredAt) со сторожем Since <= answeredAt. Отрицательные
// тесты фолбэка: чужой владелец, ожидание новее ответа, ожидание на ДРУГОЙ задаче
// фичи (шаг), чат вне цепочки.
public class AwaitingHumanAnswerSubscriberTests : IDisposable
{
    private readonly string _dir;
    private readonly TaskManager _tasks;
    private readonly FeatureJournalStore _journal;
    private readonly TurnEventBus _bus;
    private readonly BoardCapture _board = new();
    private readonly AwaitingHumanAnswerSubscriber _subscriber;

    public AwaitingHumanAnswerSubscriberTests()
    {
        _dir = Path.Combine(Path.GetTempPath(), "aha_" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(_dir);
        var config = new ConfigurationBuilder()
            .AddInMemoryCollection(new Dictionary<string, string?>
            {
                ["DataPath"] = Path.Combine(_dir, "projects.json"),
            })
            .Build();
        _journal = new FeatureJournalStore(Path.Combine(_dir, "feature-journal"));
        _tasks = new TaskManager(config, journal: _journal);
        _bus = new TurnEventBus();
        // Подписчик сам подписывается на шину в конструкторе; шов рассылки — мок-доска
        // (в проде — SessionHubBroadcaster через CoreSeamsGlue).
        _subscriber = new AwaitingHumanAnswerSubscriber(_tasks, _bus, broadcaster: _board);
    }

    public void Dispose()
    {
        _tasks.Dispose();
        if (Directory.Exists(_dir)) Directory.Delete(_dir, recursive: true);
    }

    // Шаг фичи, привязанный к сессии и ждущий человека (ожидание поставлено ПОСЛЕ
    // MarkClaudeStarted: старт исполнителя сам снимает ожидание).
    private (TaskItem Epic, TaskItem Step) CreateAwaitingStep(string sessionId, string owner = "u")
    {
        var epic = _tasks.Create(null, owner, new CreateTaskRequest("эпик", Role: TaskRoles.Feature));
        var step = _tasks.Create(null, owner, new CreateTaskRequest("шаг",
            FeatureId: epic.Id, Role: TaskRoles.Step, StepRef: "E1", Lane: "бэк"));
        _tasks.MarkClaudeStarted(step.Id, sessionId, DateTime.UtcNow);
        _tasks.SetAwaitingHuman(step.Id, "ждём ответа");
        return (epic, step);
    }

    private static HumanMessageAccepted Answer(string sessionId, string? owner = "u") =>
        new(new TurnContext(sessionId, owner, 1, 0));

    // ─── Ответ в чате задачи → ожидание снято, в журнале waiting_cleared ────────────

    [Fact]
    public async Task ОтветВЧатеЗадачи_СнимаетОжидание()
    {
        var (epic, step) = CreateAwaitingStep("sess-1");
        _tasks.GetById(step.Id)!.AwaitingHumanSince.Should().NotBeNull("исходное состояние: задача ждёт человека");

        await _bus.PublishAsync(Answer("sess-1"));

        var after = _tasks.GetById(step.Id)!;
        after.AwaitingHumanSince.Should().BeNull("ответ человека в привязанном чате снимает ожидание");
        after.AwaitingHumanReason.Should().BeNull("пара снимается целиком");
        // Тот же журнал, что у существующего клира (контракт соседей).
        _journal.Read("u", epic.Id).Entries.Should().Contain(e => e.Kind == "waiting_cleared" && e.TaskId == step.Id,
            "снятие ответом пишет waiting_cleared, как ClearAwaitingHuman(id)");
    }

    // ─── Снятие удалось → ровно одно событие доски task_changed("updated") ───────────
    // Ревью FS-E3b (Major): клир в TaskManager пишет только журнал (waiting_cleared), а
    // доска и страница фичи живут только по task_changed (lib/tasks.ts, lib/featurePage.ts)
    // — без события на снятом ожидании остаётся «ждёт вас». Тот же путь, что FS-E2
    // (SessionMessagingService) и TasksToolset: ToTaskBoard(TaskChangedMessage("updated"))
    // после успешного клира. Мутация «убрать вещание в обработчике» красит ровно этот тест.

    [Fact]
    public async Task ОтветВЧатеЗадачи_ВещаетTaskChangedОдинРаз()
    {
        var (_, step) = CreateAwaitingStep("sess-1");

        await _bus.PublishAsync(Answer("sess-1"));

        // Задача вне проекта: ToTaskBoard зовёт только ToOwner (группы проекта нет).
        _board.OwnerCalls.Should().HaveCount(1, "снятие ожидания — ровно одно событие доски владельцу");
        _board.ProjectCalls.Should().BeEmpty("задача вне проекта: в группу проекта ничего не идёт");

        var (ownerId, message) = _board.OwnerCalls[0];
        ownerId.Should().Be("u", "адресат — владелец задачи");
        var msg = message.Should().BeAssignableTo<TaskChangedMessage>().Subject;
        msg.Action.Should().Be("updated");
        msg.Task.Id.Should().Be(step.Id);
        msg.Task.AwaitingHumanSince.Should().BeNull(
            "payload — обновлённая задача после клира, а не состояние до ответа");
        msg.Task.AwaitingHumanReason.Should().BeNull("пара снята целиком");
    }

    // ─── Фолбэк: ожидание на ЭПИКЕ фичи, эпик не привязан ни к одной сессии ─────────
    // Прод-сценарий (дефект a8c8ac5d): tasks_update awaitingHuman поставил ожидание на
    // эпик (LinkedSessionId == null, задач с ключевым чатом в сторе ноль). Человек
    // отвечает в ключевой чат фичи (эпик.SourceSessionId — звено FeatureKeyChain) —
    // GetBySession не находит задачу, фолбэк ищет эпики владельца с ожиданием, у
    // которых sessionId входит в цепочку ключевого чата.

    // Фича с ожиданием на ЭПИКЕ: ключевой чат — epic.SourceSessionId; шаг исполняется
    // в отдельном чате "orch" (его LinkedSessionId = "orch", в цепочку не входит).
    private (TaskItem Epic, TaskItem Step) CreateAwaitingEpic(string keySession, string owner = "u")
    {
        var epic = _tasks.Create(null, owner, new CreateTaskRequest("эпик",
            Role: TaskRoles.Feature, SourceSessionId: keySession));
        var step = _tasks.Create(null, owner, new CreateTaskRequest("шаг",
            FeatureId: epic.Id, Role: TaskRoles.Step, StepRef: "E1", Lane: "бэк"));
        _tasks.MarkClaudeStarted(step.Id, "orch", DateTime.UtcNow);
        _tasks.SetAwaitingHuman(epic.Id, "ждём ответа в ключевом чате");
        return (epic, step);
    }

    [Fact]
    public async Task КлючевойЧатФичи_СнимаетОжиданиеЭпика()
    {
        var (epic, step) = CreateAwaitingEpic("key-chat");
        // Прод-условие: ни одной задачи, привязанной к ключевому чату, нет — снятие
        // возможно только фолбэком по цепочке FeatureKeyChain.
        _tasks.GetBySession("key-chat").Should().BeNull("эпик без привязки к сессиям — сценарий a8c8ac5d");
        _tasks.GetById(epic.Id)!.AwaitingHumanSince.Should().NotBeNull("исходное состояние: эпик ждёт человека");

        await _bus.PublishAsync(Answer("key-chat"));

        var afterEpic = _tasks.GetById(epic.Id)!;
        afterEpic.AwaitingHumanSince.Should().BeNull("ответ в ключевой чат снимает ожидание эпика");
        afterEpic.AwaitingHumanReason.Should().BeNull("пара снимается целиком");
        _tasks.GetById(step.Id)!.AwaitingHumanSince.Should().BeNull("шаг и до ответа не ждал");
        // Тот же журнал, что у основного клира: waiting_cleared на фиче эпика.
        _journal.Read("u", epic.Id).Entries.Should().Contain(e => e.Kind == "waiting_cleared" && e.TaskId == epic.Id,
            "снятие ответом пишет waiting_cleared, как ClearAwaitingHuman(id)");
        // Доска: ровно одно событие «updated» владельцу с обновлённым эпиком.
        var (ownerId, message) = _board.OwnerCalls.Single();
        ownerId.Should().Be("u");
        var msg = message.Should().BeAssignableTo<TaskChangedMessage>().Subject;
        msg.Action.Should().Be("updated");
        msg.Task.Id.Should().Be(epic.Id);
        msg.Task.AwaitingHumanSince.Should().BeNull("payload — задача после клира");
    }

    [Fact]
    public async Task КлючевойЧатФичи_ЗвеноЗапускающегоЧатаТожеСнимает()
    {
        // Первое звено цепочки — ExecutorLaunchedBySessionId дочерней задачи (most
        // frequent): epic.SourceSessionId не задан, ключевой чат — там, откуда
        // запускатели шагов.
        var epic = _tasks.Create(null, "u", new CreateTaskRequest("эпик", Role: TaskRoles.Feature));
        var step = _tasks.Create(null, "u", new CreateTaskRequest("шаг",
            FeatureId: epic.Id, Role: TaskRoles.Step, StepRef: "E1", Lane: "бэк"));
        _tasks.Update(step.Id, new UpdateTaskRequest(ExecutorLaunchedBySessionId: "key-chat"));
        _tasks.SetAwaitingHuman(epic.Id, "ждём ответа");
        _tasks.GetBySession("key-chat").Should().BeNull();

        await _bus.PublishAsync(Answer("key-chat"));

        _tasks.GetById(epic.Id)!.AwaitingHumanSince.Should().BeNull(
            "чат-запускающий исполнителей — звено FeatureKeyChain, ожидание эпика снято");
        _board.OwnerCalls.Should().HaveCount(1);
    }

    [Fact]
    public async Task КлючевойЧатФичи_ЧужойВладелецНеТрогает()
    {
        var (epic, _) = CreateAwaitingEpic("key-chat");

        // Тот же SessionId, но ход чужого владельца: скоуп фолбэка — OwnerId события.
        await _bus.PublishAsync(Answer("key-chat", owner: "other"));

        _tasks.GetById(epic.Id)!.AwaitingHumanSince.Should().NotBeNull(
            "эпик чужого владельца не снимается чужим ответом");
        _board.OwnerCalls.Should().BeEmpty("чужой владелец — события доски нет");
    }

    [Fact]
    public async Task КлючевойЧатФичи_ОжиданиеНовееОтветанеСнимается()
    {
        var (epic, _) = CreateAwaitingEpic("key-chat");
        // «Ответ» случился РАНЬШЕ, чем человек снова поставил ожидание на эпике
        // (гонка с report_up): Since в будущем относительно момента ответа.
        _tasks.GetById(epic.Id)!.AwaitingHumanSince = DateTime.UtcNow.AddMinutes(5);

        await _bus.PublishAsync(Answer("key-chat"));

        _tasks.GetById(epic.Id)!.AwaitingHumanSince.Should().NotBeNull(
            "фолбэк держит тот же сторож Since <= answeredAt, что и основной клир");
        _board.OwnerCalls.Should().BeEmpty("клир вернул null — «updated» без изменения не шлётся");
    }

    [Fact]
    public async Task КлючевойЧатФичи_ОжиданиеНаШагеФичиНеСнимается()
    {
        var (epic, step) = CreateAwaitingEpic("key-chat");
        // Ожидание перенесено с эпика на шаг фичи: эпик не ждёт, ждёт шаг (его чат —
        // "orch", не ключевой). Фолбэк смотрит только на ЭПИКИ с ожиданием.
        _tasks.ClearAwaitingHuman(epic.Id);
        _tasks.SetAwaitingHuman(step.Id, "шаг ждёт ответа");

        await _bus.PublishAsync(Answer("key-chat"));

        _tasks.GetById(step.Id)!.AwaitingHumanSince.Should().NotBeNull(
            "ожидание на другой задаче фичи ответом в ключевой чат не снимается");
        _tasks.GetById(epic.Id)!.AwaitingHumanSince.Should().BeNull("эпик и не ждал");
        _board.OwnerCalls.Should().BeEmpty("нет снятого ожидания — нет события доски");
    }

    // ─── Две фичи, один оркестраторский чат → побеждает самое давнее ожидание ───────
    // Ревью d1fe55e5 (Major): оркестраторский чат — most-frequent звено
    // (ExecutorLaunchedBySessionId) шагов НЕСКОЛЬКИХ фич сразу, поэтому ответ в него
    // «попадает» в цепочки нескольких ждущих эпиков. Прежний фолбэк брал ПЕРВЫЙ
    // эпик из порядка GetAll(), порядок не гарантирован — выбор цели был
    // недетерминирован. Правило: самый ранний AwaitingHumanSince; при равенстве —
    // лексикографически меньший Id (ordinal).

    // Фича с ожиданием на ЭПИКЕ, у которой шаги запущены из оркестраторского чата
    // (его ExecutorLaunchedBySessionId — most-frequent звено цепочки; LinkedSessionId
    // шага к оркестраторскому чату не привязан).
    private (TaskItem Epic, TaskItem Step) CreateAwaitingEpicWithOrchSteps(string orchSession)
    {
        var epic = _tasks.Create(null, "u", new CreateTaskRequest("эпик", Role: TaskRoles.Feature));
        var step = _tasks.Create(null, "u", new CreateTaskRequest("шаг",
            FeatureId: epic.Id, Role: TaskRoles.Step, StepRef: "E1", Lane: "бэк"));
        _tasks.Update(step.Id, new UpdateTaskRequest(ExecutorLaunchedBySessionId: orchSession));
        _tasks.SetAwaitingHuman(epic.Id, "ждём ответа в оркестраторском чате");
        return (epic, step);
    }

    [Fact]
    public async Task ОбщийЧатДвухФич_СнимаетсяСамоеРаннееОжидание()
    {
        var (epic1, _) = CreateAwaitingEpicWithOrchSteps("orch");
        var (epic2, _) = CreateAwaitingEpicWithOrchSteps("orch");
        // Разносим ожидания: epic2 ждёт ДАЛЬШЕ epic1.
        _tasks.GetById(epic2.Id)!.AwaitingHumanSince = DateTime.UtcNow.AddMinutes(-10);
        _tasks.GetById(epic1.Id)!.AwaitingHumanSince = DateTime.UtcNow.AddMinutes(-1);
        // Прод-условие: ни одной задачи, привязанной к оркестраторскому чату, нет —
        // работает только фолбэк по цепочкам.
        _tasks.GetBySession("orch").Should().BeNull();

        await _bus.PublishAsync(Answer("orch"));

        _tasks.GetById(epic2.Id)!.AwaitingHumanSince.Should().BeNull(
            "самый давний эпик — цель ответа: побеждает самый ранний AwaitingHumanSince");
        _tasks.GetById(epic1.Id)!.AwaitingHumanSince.Should().NotBeNull(
            "позднее ожидание осталось: выбор не зависит от порядка обхода стора");
    }

    [Fact]
    public async Task ОбщийЧатДвухФич_РавныеОжидания_ПобеждаетМеньшийId()
    {
        var (a, _) = CreateAwaitingEpicWithOrchSteps("orch");
        var (b, _) = CreateAwaitingEpicWithOrchSteps("orch");
        var moment = DateTime.UtcNow.AddMinutes(-5);
        _tasks.GetById(a.Id)!.AwaitingHumanSince = moment;
        _tasks.GetById(b.Id)!.AwaitingHumanSince = moment;

        await _bus.PublishAsync(Answer("orch"));

        var winner = string.CompareOrdinal(a.Id, b.Id) <= 0 ? a : b;
        var loser = ReferenceEquals(winner, a) ? b : a;
        _tasks.GetById(winner.Id)!.AwaitingHumanSince.Should().BeNull(
            "равные ожидания: побеждает лексикографически меньший Id — правило детерминировано");
        _tasks.GetById(loser.Id)!.AwaitingHumanSince.Should().NotBeNull(
            "проигравший эпик не тронут: снимается РОВНО ОДНО ожидание");
    }

    // ─── Ответ вне цепочки → ожидание ни одной фичи не снимается ─────────────────────
    // Ревью d1fe55e5 (Major): инвариант не был покрыт — мутация «убрать проверку
    // FeatureKeyChain.Of» проходила 14/14. Две НЕЗАВИСИМЫЕ фичи: у F1 ждёт эпик
    // (ключевой чат — "key-X"), у F2 — свой ("key-Y"). Ответ в чат "Y" не входит ни
    // в одну цепочку (звено F2 — "key-Y", а не "Y"). Мутация «убрать проверку
    // цепочки» красит ровно этот тест.

    [Fact]
    public async Task ОтветВнеЦепочки_ОжиданийДвухФичНеТрогает()
    {
        var (epic1, _) = CreateAwaitingEpic("key-X");
        var (epic2, _) = CreateAwaitingEpic("key-Y");

        await _bus.PublishAsync(Answer("Y"));

        _tasks.GetById(epic1.Id)!.AwaitingHumanSince.Should().NotBeNull(
            "чат вне цепочек: ожидание F1 не снимается");
        _tasks.GetById(epic2.Id)!.AwaitingHumanSince.Should().NotBeNull(
            "чат вне цепочек: ожидание F2 не снимается");
        _board.OwnerCalls.Should().BeEmpty("ничего не снято — событий доски нет");
    }

    // ─── Привязанная задача ждёт И эпик ждёт → ответ снимает ТОЛЬКО привязанную ───────
    // Решение по ревью d1fe55e5 (п. 4): один ответ снимает ровно одно ожидание.
    // Фолбэк не запускается (привязанная задача — цель ответа), ожидание ЭПИКА не
    // снимается: вопрос эпика — отдельный, и снятие без ответа увело бы фичу в
    // работу с неотвеченным вопросом. Поведение закреплено этим тестом.

    [Fact]
    public async Task ПривязаннаяЗадачаЖдёт_ОтветСнимаетТолькоЕё_ОжиданиеЭпикаНеСнимает()
    {
        var (epic, step) = CreateAwaitingStep("sess-1");
        _tasks.SetAwaitingHuman(epic.Id, "эпик тоже ждёт ответа");

        await _bus.PublishAsync(Answer("sess-1"));

        _tasks.GetById(step.Id)!.AwaitingHumanSince.Should().BeNull(
            "привязанная задача — цель ответа: её ожидание снято");
        _tasks.GetById(epic.Id)!.AwaitingHumanSince.Should().NotBeNull(
            "ожидание эпика осталось: один ответ снимает ровно одно ожидание");
    }

    // ─── Чат без задачи → ничего не делать ──────────────────────────────────────────

    [Fact]
    public async Task ЧатБезЗадачи_НичегоНеМеняет()
    {
        var (_, step) = CreateAwaitingStep("sess-1");

        // Сессия, к которой не привязана ни одна задача (общий/ключевой/куратор-чат).
        await _bus.PublishAsync(Answer("sess-orphan"));

        _tasks.GetById(step.Id)!.AwaitingHumanSince.Should().NotBeNull(
            "чат без привязанной задачи не снимает ожидание другой задачи");
        _board.OwnerCalls.Should().BeEmpty("нет задачи — события доски нет");
        _board.ProjectCalls.Should().BeEmpty();
    }

    // ─── Чужой владелец → не трогать даже при совпадении SessionId ──────────────────

    [Fact]
    public async Task ЧужойВладелец_НеТрогает()
    {
        var (_, step) = CreateAwaitingStep("sess-1", owner: "u");

        // Тот же SessionId, другой владелец хода: per-owner ключ — из события.
        await _bus.PublishAsync(Answer("sess-1", owner: "other"));

        _tasks.GetById(step.Id)!.AwaitingHumanSince.Should().NotBeNull(
            "задача чужого владельца не снимается чужим ответом");
        _board.OwnerCalls.Should().BeEmpty("чужой владелец — события доски нет");
        _board.ProjectCalls.Should().BeEmpty();
    }

    // ─── Ожидания нет → ничего не делать (ни мутации, ни журнала) ────────────────────

    [Fact]
    public async Task ОжиданияНет_НичегоНеДелает()
    {
        var epic = _tasks.Create(null, "u", new CreateTaskRequest("эпик", Role: TaskRoles.Feature));
        var step = _tasks.Create(null, "u", new CreateTaskRequest("шаг",
            FeatureId: epic.Id, Role: TaskRoles.Step, StepRef: "E1", Lane: "бэк"));
        _tasks.MarkClaudeStarted(step.Id, "sess-1", DateTime.UtcNow);
        // Ожидания нет (старт исполнителя его и снял).

        await _bus.PublishAsync(Answer("sess-1"));

        _tasks.GetById(step.Id)!.AwaitingHumanSince.Should().BeNull();
        _journal.Read("u", epic.Id).Entries.Should().NotContain(e => e.Kind == "waiting_cleared",
            "нет ожидания — нет мутации и нет записи журнала");
        _board.OwnerCalls.Should().BeEmpty("клир вернул null — «updated» без изменения не шлётся");
        _board.ProjectCalls.Should().BeEmpty();
    }

    // ─── Гонка с report_up: ответ старше ожидания → свежее ожидание не снимается ─────
    // Тот же контракт, что решает подписчик: сравнение Since с временем ответа делает
    // стор под _awaitLock. Здесь — прямой вызов перегрузки: через подписчик момент ответа
    // всегда не раньше момента постановки (отметки времени в событии нет), поэтому гонка
    // проверяется на самом решении.
    // Мутация «снять сравнение AwaitingHumanSince > answeredAt» красит ровно этот тест.

    [Fact]
    public void ОтветСтарше_НовоеОжиданиеНеСнимается()
    {
        var (_, step) = CreateAwaitingStep("sess-1");
        var since = _tasks.GetById(step.Id)!.AwaitingHumanSince!.Value;

        // «Ответ» случился РАНЬШЕ, чем человек снова поставил ожидание (report_up):
        // устаревшее событие его не снимает.
        var cleared = _tasks.ClearAwaitingHuman(step.Id, since.AddSeconds(-10));

        cleared.Should().BeNull("ответ старше ожидания — снятие не по этому ответу");
        _tasks.GetById(step.Id)!.AwaitingHumanSince.Should().Be(since, "ожидание, поставленное после ответа, осталось");
    }

    // Граница: ответ ровно в момент постановки (Since == answeredAt) — снимает
    // (условие AwaitingHumanSince <= answeredAt, closed по Since).

    [Fact]
    public void ГраницаОтветаРавнаSince_Снимает()
    {
        var (_, step) = CreateAwaitingStep("sess-1");
        var since = _tasks.GetById(step.Id)!.AwaitingHumanSince!.Value;

        var cleared = _tasks.ClearAwaitingHuman(step.Id, since);

        cleared.Should().NotBeNull("ответ ровно в момент постановки — ожидание снято");
        _tasks.GetById(step.Id)!.AwaitingHumanSince.Should().BeNull();
    }

    // ─── Исключение TaskManager: обработчик ловит его сам и логирует (шина и хост живы) ─
    // Проверяется собственный try/catch, а не только страховка шины: без него исключение
    // ушёл бы в шину (та гасит чужие падения и своим логгером), и собственный логгер
    // подписчика остался бы пустым → краснеет проверка «исключение логируется собой».

    [Fact]
    public async Task ИсключениеTaskManager_ОбработчикНеБросает()
    {
        // Стор с синхронной записью (Tasks:SaveDebounceMs=0): мутация пишет сразу, поэтому
        // «отравленный» путь стора даёт живое исключение прямо из ClearAwaitingHuman.
        var poisonDir = Path.Combine(_dir, "poison");
        var poisonConfig = new ConfigurationBuilder()
            .AddInMemoryCollection(new Dictionary<string, string?>
            {
                ["DataPath"] = Path.Combine(poisonDir, "projects.json"),
                ["Tasks:SaveDebounceMs"] = "0",
            })
            .Build();
        var poisonTasks = new TaskManager(poisonConfig);
        var task = poisonTasks.Create(null, "u", new CreateTaskRequest("шаг"));
        poisonTasks.MarkClaudeStarted(task.Id, "sess-1", DateTime.UtcNow);
        poisonTasks.SetAwaitingHuman(task.Id, "ждём ответа");

        // Отравить путь стора: каталог стора становится обычным файлом — следующая запись
        // (Directory.CreateDirectory в JsonFileStore.Save) бросает.
        Directory.Delete(poisonDir, recursive: true);
        File.WriteAllText(poisonDir, "x");

        var log = new CapturingLogger<AwaitingHumanAnswerSubscriber>();
        var poisonBus = new TurnEventBus();
        new AwaitingHumanAnswerSubscriber(poisonTasks, poisonBus, log);

        var ex = await Record.ExceptionAsync(() => poisonBus.PublishAsync(Answer("sess-1")));
        ex.Should().BeNull("сбой хранилища не роняет шину и хост");
        log.Failures.Should().NotBeEmpty("исключение гасится и логируется самим обработчиком");

        // Ожидание в памяти снято до неудачной записи — состояние задачи не испорчено.
        poisonTasks.GetById(task.Id)!.AwaitingHumanSince.Should().BeNull();
        poisonTasks.Dispose();
    }

    // Логгер, который собирает записи с исключением: доказательство, что падение
    // обработчик обработал сам (свой catch), а не передал шине.
    private sealed class CapturingLogger<T> : ILogger<T>
    {
        public List<string> Failures { get; } = new();
        public IDisposable? BeginScope<TState>(TState state) where TState : notnull => null;
        public bool IsEnabled(LogLevel logLevel) => true;
        public void Log<TState>(LogLevel logLevel, EventId eventId, TState state,
            Exception? exception, Func<TState, Exception?, string> formatter)
        {
            if (exception is not null) Failures.Add(formatter(state, exception));
        }
    }

    // Мок-доски: собирает, что ушло адресатам. ToTaskBoard — расширение над интерфейсом
    // (SessionBroadcasterExtensions): для задачи вне проекта оно зовёт только ToOwner,
    // для проектной добавил бы ещё ToProject; здесь задачи без проекта.
    private sealed class BoardCapture : ISessionBroadcaster
    {
        public List<(string OwnerId, ServerMessage Message)> OwnerCalls { get; } = new();
        public List<(string ProjectId, ServerMessage Message)> ProjectCalls { get; } = new();
        public Task ToSession(string sessionId, ServerMessage message) => Task.CompletedTask;
        public Task ToSessionExcept(string sessionId, string exceptConnectionId, ServerMessage message) => Task.CompletedTask;
        public Task ToOwner(string ownerId, ServerMessage message) { OwnerCalls.Add((ownerId, message)); return Task.CompletedTask; }
        public Task ToProject(string projectId, ServerMessage message) { ProjectCalls.Add((projectId, message)); return Task.CompletedTask; }
        public Task ToPreviewLog(string projectId, string serviceId, ServerMessage message) => Task.CompletedTask;
    }

    // ─── Реальная регистрация: TasksSubsystem.Register (не ручной AddSingleton) ──────

    [Fact]
    public async Task TasksSubsystem_Register_ПодписчикЗарегистрирован_ИСнимаетОжидание()
    {
        var services = new ServiceCollection();
        var config = new ConfigurationBuilder()
            .AddInMemoryCollection(new Dictionary<string, string?>
            {
                ["DataPath"] = Path.Combine(_dir, "projects.json"),
                // Гейт AddGatedHostedService: в Testing hosted регистрируется только с этим флагом.
                ["Testing:EnableHostedServices"] = "true",
            })
            .Build();
        services.AddSingleton<IConfiguration>(config);
        // Main-зависимость (в проде — Program.cs): шина ходов.
        services.AddSingleton<ITurnEventBus, TurnEventBus>();
        // Main-зависимость GitWorktreeHeadReader (в проде — Program.cs): фабрика запускателей.
        services.AddSingleton(new Moq.Mock<ILauncherFactory>().Object);
        // Штатная регистрация подсистемы: TaskManager, …, AwaitingHumanAnswerSubscriber
        // (AddGatedHostedService).
        new TasksSubsystem().Register(services, config);

        // Доказательство регистрации (ядро теста): дескриптор IHostedService →
        // AwaitingHumanAnswerSubscriber. Убрать строку AddGatedHostedService — его нет.
        services.Should().Contain(s =>
            s.ServiceType == typeof(IHostedService)
            && s.ImplementationType == typeof(AwaitingHumanAnswerSubscriber),
            "Register регистрирует подписчик через AddGatedHostedService");

        var sp = services.BuildServiceProvider();
        // Зависимый сервис — из РЕАЛЬНОГО контейнера (Register его зарегистрировал).
        var tasks = sp.GetRequiredService<TaskManager>();

        var step = tasks.Create(null, "u", new CreateTaskRequest("шаг"));
        tasks.MarkClaudeStarted(step.Id, "sess-1", DateTime.UtcNow);
        tasks.SetAwaitingHuman(step.Id, "ждём ответа");

        // Собственная шина (не контейнерная): подписчик подписывается на неё, и мы
        // публикуем в неё (доказательство регистрации — дескрипторная проверка выше).
        var bus = new TurnEventBus();
        new AwaitingHumanAnswerSubscriber(tasks, bus);
        await bus.PublishAsync(Answer("sess-1"));

        tasks.GetById(step.Id)!.AwaitingHumanSince.Should().BeNull(
            "реальная регистрация TasksSubsystem.Register: подписчик на шине, ожидание снято");
    }
}
