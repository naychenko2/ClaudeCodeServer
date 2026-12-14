using ClaudeHomeServer.Models;
using ClaudeHomeServer.Protocol;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.Composition;
using ClaudeHomeServer.Services.Tasks;
using ClaudeHomeServer.Services.Tasks.Journal;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging.Abstractions;

namespace ClaudeHomeServer.Tasks.Tests;

// Сторож фичи (В2-W1): напоминание оркестратору при простое фичи.
// Мутации (вывод — в отчёте):
//  • снять замок тика (Interlocked) — тест «ПовисшийТик» красный;
//  • не сохранять состояние на диск — тест «Рестарт» красный;
//  • убрать проверку Hold — тест «ПаузаФичи» красный; AwaitingHumanSince — «ЖдётЧеловека»;
//  • убрать проверку живого InProgress (поправка 7ee1aaa4) — «ЖивойInProgress» красный;
//  • убрать проверку merge — «МержНеDone» красный;
//  • не проверять очередь ключевого чата — «КлючевойЧатСОчередью» красный;
//  • не проверять кулдаун — «Кулдаун» красный; потолок — «Потолок» красный.
public class FeatureWatchServiceTests : IDisposable
{
    private static readonly DateTime T0 = new(2026, 11, 2, 12, 0, 0, DateTimeKind.Utc);
    private readonly FeatureWatchKit _kit = new();
    private Dictionary<string, string?> _cfg = new();

    public void Dispose() => _kit.Dispose();

    private FeatureWatchService Sut() => new(_kit.Tasks, _kit.Journal,
        new ServiceCollection().BuildServiceProvider(),
        new ConfigurationBuilder().AddInMemoryCollection(_cfg).Build(),
        NullLogger<FeatureWatchService>.Instance)
    {
        Sender = _kit.Sender,
        Channel = _kit.Channel,
        Sessions = _kit.Sessions,
        States = new FeatureWatchStateStore(_kit.StateDir),
    };

    // Открытая фича с ключевым чатом, простаивающим на idleMinutes (по умолчанию 60).
    private TaskItem Arrange(int idleMinutes = 60)
    {
        var epic = _kit.NewFeature("X");
        _kit.Sessions.GetById(LocalExecutorFlowKit.KeyChat)!.UpdatedAt = T0.AddMinutes(-idleMinutes);
        _kit.NewStep(epic, "S1", order: 1);
        _kit.NewStep(epic, "S2", order: 2);
        return epic;
    }

    [Fact]
    public async Task ПростойФичи_КарточкаWKлючевомуЧату()
    {
        Arrange();
        var sut = Sut();
        await sut.TickAsync(T0);

        var card = _kit.Sender.Sent.Should().ContainSingle().Subject;
        card.SessionId.Should().Be(LocalExecutorFlowKit.KeyChat);
        card.Text.Should().Contain("Фича «X» простаивает: без активности 60 мин");
        card.Text.Should().Contain("Шаги в todo: S1 — Шаг S1; S2 — Шаг S2");
        card.Text.Should().Contain("Следующий: следующий шаг не определён");
        card.Text.Should().Contain("tasks_run_executor");
        card.Text.Should().Contain("awaitingHuman");
    }

    // Поправка плана (задача 7ee1aaa4): InProgress с завершённым ходом и свободным чатом —
    // reported_open; сторож не глушит такую фичу, называет находку в карточке.
    [Fact]
    public async Task InProgressСЗавершённымХодом_НеГлушит_КарточкаСReportedOpen()
    {
        var epic = Arrange();
        var step = _kit.NewStep(epic, "S3", order: 3);
        step.Status = TaskItemStatus.InProgress;
        step.ClaudeResult = "success";
        step.LinkedSessionId = "exec-S3";
        step.UpdatedAt = T0.AddMinutes(-60);
        _kit.Sessions.Add("exec-S3", SessionStatus.Active);
        var sut = Sut();

        await sut.TickAsync(T0);

        var card = _kit.Sender.Sent.Should().ContainSingle().Subject;
        card.Text.Should().Contain("reported_open");
    }

    // S3: подсказка «коммит есть, сдачи нет» — у находки reported_open в дереве задачи есть
    // коммит с трейлером CCS-Task: карточка называет sha и предлагает закрыть вручную.
    // Мутация «не звать git / не дописывать подсказку» → этот тест красный.
    [Fact]
    public async Task ReportedOpenСКоммитомВДереве_КарточкаСПодсказкой()
    {
        var epic = Arrange();
        var step = ReportedOpenStep(epic, "S3", order: 3);
        step.WorktreePath = "/wt/S3";
        var git = new FakeCommitReader();
        git.Commits.Add(new WorktreeCommit(new string('a', 40), "фикс", T0, []));
        var sut = Sut();
        sut.Git = git;

        await sut.TickAsync(T0);

        var card = _kit.Sender.Sent.Should().ContainSingle().Subject;
        card.Text.Should().Contain("reported_open");
        card.Text.Should().Contain("есть коммит aaaaaaa с CCS-Task этой задачи");
        card.Text.Should().Contain("перезапусти исполнителя");
        git.Requests.Should().ContainSingle(r => r.Path == "/wt/S3" && r.TaskId == step.Id && r.Limit == 1);
    }

    // S3: без коммита в дереве — текст находки прежний, подсказки нет.
    [Fact]
    public async Task ReportedOpenБезКоммита_ТекстПрежний()
    {
        var epic = Arrange();
        var step = ReportedOpenStep(epic, "S3", order: 3);
        step.WorktreePath = "/wt/S3";
        var git = new FakeCommitReader(); // Commits пуст
        var sut = Sut();
        sut.Git = git;

        await sut.TickAsync(T0);

        var card = _kit.Sender.Sent.Should().ContainSingle().Subject;
        card.Text.Should().Contain("reported_open");
        card.Text.Should().NotContain("есть коммит");
        git.Requests.Should().ContainSingle(); // шов всё же зван — ответ пуст, подсказки нет
    }

    // S3: шов вернул null (не удалось прочитать) — подсказки нет, тик без исключения.
    [Fact]
    public async Task ReportedOpenШовВернулNull_ПодсказкиНет()
    {
        var epic = Arrange();
        var step = ReportedOpenStep(epic, "S3", order: 3);
        step.WorktreePath = "/wt/S3";
        var git = new FakeCommitReader { Null = true };
        var sut = Sut();
        sut.Git = git;

        await sut.TickAsync(T0);

        var card = _kit.Sender.Sent.Should().ContainSingle("шов вернул null — тик жив").Subject;
        card.Text.Should().NotContain("есть коммит");
    }

    // S3 (c2): чат исполнителя занят — находки reported_open нет, шов не зовётся,
    // статус задачи после тика не изменился.
    [Fact]
    public async Task ЧатЗанят_GitНеЗовётся_СтатусНеИзменился()
    {
        var epic = Arrange();
        var step = _kit.NewStep(epic, "S3", order: 3);
        step.Status = TaskItemStatus.InProgress;
        step.ClaudeResult = "success";
        step.LinkedSessionId = "exec-S3";
        step.UpdatedAt = T0.AddMinutes(-60);
        _kit.Sessions.Add("exec-S3", SessionStatus.Working); // чат занят — находки reported_open нет
        var git = new FakeCommitReader();
        var sut = Sut();
        sut.Git = git;

        await sut.TickAsync(T0);

        git.Requests.Should().BeEmpty("без находки reported_open шов не зовётся");
        step.Status.Should().Be(TaskItemStatus.InProgress, "сторож статусы не меняет");
    }

    // S3 (конкурентность): шов бросил (git недоступен) — подсказки нет, тик не падает,
    // карточка уходит прежней.
    [Fact]
    public async Task ReportedOpenШовБросает_ТикНеПадает()
    {
        var epic = Arrange();
        var step = ReportedOpenStep(epic, "S3", order: 3);
        step.WorktreePath = "/wt/S3";
        var git = new FakeCommitReader { Throw = new IOException("git недоступен") };
        var sut = Sut();
        sut.Git = git;

        await sut.TickAsync(T0);

        var card = _kit.Sender.Sent.Should().ContainSingle("сбой шва не валит тик").Subject;
        card.Text.Should().Contain("reported_open");
        card.Text.Should().NotContain("есть коммит");
    }

    // S3: без находки reported_open шов не зовётся вовсе (вызов git — только для reported_open).
    [Fact]
    public async Task БезReportedOpen_GitНеЗовётся()
    {
        Arrange(); // только todo-шаги, находок нет
        var git = new FakeCommitReader();
        var sut = Sut();
        sut.Git = git;

        await sut.TickAsync(T0);

        _kit.Sender.Sent.Should().ContainSingle();
        git.Requests.Should().BeEmpty("git зовётся только при находке reported_open");
    }

    // Заготовка reported_open: ход завершён, чат свободен, тишина больше порога.
    private TaskItem ReportedOpenStep(TaskItem epic, string stepRef, int order)
    {
        var step = _kit.NewStep(epic, stepRef, order: order);
        step.Status = TaskItemStatus.InProgress;
        step.ClaudeResult = "success";
        step.LinkedSessionId = "exec-" + stepRef;
        step.UpdatedAt = T0.AddMinutes(-60);
        _kit.Sessions.Add("exec-" + stepRef, SessionStatus.Active);
        return step;
    }

    [Fact]
    public async Task ЖивойInProgress_НеПинаем()
    {
        var epic = Arrange();
        var step = _kit.NewStep(epic, "S3", order: 3);
        step.Status = TaskItemStatus.InProgress; // ход не завершён: ClaudeResult == null
        var sut = Sut();

        await sut.TickAsync(T0);
        await sut.TickAsync(T0.AddMinutes(15));

        _kit.Sender.Sent.Should().BeEmpty();
    }

    // R-C2C3 (в): не штаб-фича с ClaudeResult==null — гард «живая работа» срабатывает и тик
    // не доходит до шага 2: шов движка не зовётся (движок — зона штаб-фич, сюда не доходим).
    [Fact]
    public async Task ЖивойInProgressНеШтаб_ГардСрабатывает_ДвижокНеЗовётся()
    {
        var epic = Arrange();
        var step = _kit.NewStep(epic, "S3", order: 3);
        step.Status = TaskItemStatus.InProgress; // ход не завершён: ClaudeResult == null
        var wake = new FakeWake(FeatureWakeVerdict.Mine);
        var sut = Sut();
        sut.Wake = wake;

        await sut.TickAsync(T0);

        wake.Calls.Should().Be(0, "гард «живая работа» отсекает тик до шага 2");
        _kit.Sender.Sent.Should().BeEmpty();
    }

    // R-C2C3 (major 1, штаб-фича): гард «живая работа» НЕ применяется к штаб-фиче на стадии Wave —
    // тик проходит к шагу 2, движок зовётся (решает сам, идемпотентен). Пара к (в): там не штаб —
    // гард срабатывает. Мутация «вернуть гард как был» (снять !IsHeadquartersWave) → красный.
    [Fact]
    public async Task ШтабФичаСЖивымInProgress_ГардНеМешает_ДвижокЗовётся()
    {
        var epic = Arrange();
        var step = _kit.NewStep(epic, "S3", order: 3);
        step.Status = TaskItemStatus.InProgress; // ход не завершён: ClaudeResult == null
        // Штаб-фича: ключевой чат — чат-штаб с привязкой к эпику (TeamImplement.FeatureId).
        _kit.Sessions.GetById(LocalExecutorFlowKit.KeyChat)!.TeamImplement =
            new SessionTeamImplement { FeatureId = epic.Id };
        var wake = new FakeWake(FeatureWakeVerdict.Mine);
        var sut = Sut();
        sut.Wake = wake;

        await sut.TickAsync(T0);

        wake.Calls.Should().Be(1, "штаб-фича на стадии Wave: гард пропускает тик к движку");
    }

    // Ход завершён, но чат исполнителя занят (Starting/Working/Waiting — формула Busy): живая работа.
    [Fact]
    public async Task InProgressХодЗавершёнЧатЗанят_НеПинаем()
    {
        var epic = Arrange();
        var step = _kit.NewStep(epic, "S3", order: 3);
        step.Status = TaskItemStatus.InProgress;
        step.ClaudeResult = "success";
        step.LinkedSessionId = "exec-S3";
        _kit.Sessions.Add("exec-S3", SessionStatus.Working);
        var sut = Sut();

        await sut.TickAsync(T0);

        _kit.Sender.Sent.Should().BeEmpty();
    }

    [Theory]
    [InlineData(FeatureHoldReasons.Draft)]
    [InlineData(FeatureHoldReasons.Manual)]
    [InlineData(FeatureHoldReasons.Queue)]
    public async Task ПаузаФичи_НеПинаем(string reason)
    {
        var epic = Arrange();
        epic.Hold = new FeatureHold(reason, T0, null, true);
        var sut = Sut();

        await sut.TickAsync(T0);

        _kit.Sender.Sent.Should().BeEmpty();
    }

    [Fact]
    public async Task ЖдётЧеловека_НеПинаем()
    {
        var epic = Arrange();
        epic.AwaitingHumanSince = T0.AddMinutes(-40);
        var sut = Sut();

        await sut.TickAsync(T0);

        _kit.Sender.Sent.Should().BeEmpty();
    }

    [Fact]
    public async Task ФичаЗакрыта_НеПинаем()
    {
        Arrange().Status = TaskItemStatus.Done;
        var sut = Sut();

        await sut.TickAsync(T0);

        _kit.Sender.Sent.Should().BeEmpty();
    }

    [Fact]
    public async Task МержНеDone_НеПинаем()
    {
        var epic = Arrange();
        // Роль merge через Create не ставится (гейт «финал не принят») — задача создаётся
        // обычной, роль и featureId проставляются на объекте: сторож читает живой стор.
        var merge = _kit.Tasks.Create(null, LocalExecutorFlowKit.Owner,
            new CreateTaskRequest("Мерж"));
        merge.FeatureId = epic.Id;
        merge.Role = TaskRoles.Merge;
        var sut = Sut();

        await sut.TickAsync(T0);

        _kit.Sender.Sent.Should().BeEmpty();
    }

    [Theory]
    [InlineData(SessionStatus.Working)]
    [InlineData(SessionStatus.Waiting)]
    public async Task КлючевойЧатВедётХод_НеПинаем(SessionStatus status)
    {
        Arrange();
        _kit.Sessions.GetById(LocalExecutorFlowKit.KeyChat)!.Status = status;
        var sut = Sut();

        await sut.TickAsync(T0);

        _kit.Sender.Sent.Should().BeEmpty();
    }

    [Fact]
    public async Task КлючевойЧатСОчередью_НеПинаем()
    {
        Arrange();
        _kit.Sessions.Pending.Add(LocalExecutorFlowKit.KeyChat);
        var sut = Sut();

        await sut.TickAsync(T0);

        _kit.Sender.Sent.Should().BeEmpty();
    }

    [Fact]
    public async Task КлючевогоЧатаНет_НеПинаем()
    {
        // Эпик без сессий в цепочке: ключевой чат не найден.
        var epic = _kit.Tasks.Create(null, LocalExecutorFlowKit.Owner,
            new CreateTaskRequest("X", Role: TaskRoles.Feature));
        _kit.Sessions.GetById(LocalExecutorFlowKit.KeyChat)!.UpdatedAt = T0.AddMinutes(-60);
        _kit.NewStep(epic, "S1", order: 1);
        var sut = Sut();

        await sut.TickAsync(T0);

        _kit.Sender.Sent.Should().BeEmpty();
    }

    [Fact]
    public async Task ПростойРаньшеСрока_НеПинаем()
    {
        Arrange(idleMinutes: 29);
        var sut = Sut();

        await sut.TickAsync(T0);

        _kit.Sender.Sent.Should().BeEmpty();
    }

    [Fact]
    public async Task Кулдаун_ДваТикаПодряд_ОднаКарточка()
    {
        Arrange();
        var sut = Sut();
        await sut.TickAsync(T0);
        _kit.Sender.Sent.Should().HaveCount(1);

        await sut.TickAsync(T0.AddMinutes(30));
        _kit.Sender.Sent.Should().HaveCount(1, "кулдаун 60 мин ещё не вышел");

        await sut.TickAsync(T0.AddMinutes(60));
        _kit.Sender.Sent.Should().HaveCount(2, "ровно через 60 мин напоминание разрешено");
    }

    // Конкурентность: тик с повисшим Sender (барьер) + второй тик → 1 карточка.
    [Fact]
    public async Task ПовисшийТик_ВторойТикНеСтартует_ОднаКарточка()
    {
        Arrange();
        var gate = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        _kit.Sender.Gate = gate;
        var sut = Sut();

        var tick1 = sut.TickAsync(T0); // зависнет внутри TrySendAsync на барьере
        // Второй тик не стартует (замок): завершается сразу, не виснет на барьере.
        // Сторож через WhenAny: без замка tick2 завис бы и тест упал утверждением, а не дедлоком.
        var tick2 = sut.TickAsync(T0);
        var finished = await Task.WhenAny(tick2, Task.Delay(2000));
        finished.Should().BeSameAs(tick2, "второй тик не стартует, пока идёт первый");
        gate.SetResult();
        await tick1;
        await tick2;

        _kit.Sender.Sent.Should().HaveCount(1);
    }

    [Fact]
    public async Task НеДоставлено_КулдаунНеЗапускаетсяСчётчикНеРастёт()
    {
        Arrange();
        _kit.Sender.Succeed = false;
        var sut = Sut();
        await sut.TickAsync(T0);
        _kit.Sender.Sent.Should().BeEmpty();

        // Отправка не удалась: кулдаун не взведён — следующий тик шлёт снова.
        _kit.Sender.Succeed = true;
        await sut.TickAsync(T0.AddMinutes(1));
        _kit.Sender.Sent.Should().HaveCount(1);

        // Состояние: последнее напоминание — только успешная отправка.
        var state = new FeatureWatchStateStore(_kit.StateDir).Load(LocalExecutorFlowKit.Owner);
        state.LastNudged.Values.Should().ContainSingle();
        state.Unproductive.Values.Should().BeEmpty("первое напоминание — счётчик не растёт");
    }

    [Fact]
    public async Task ОтказИсключением_НеРоняем()
    {
        Arrange();
        _kit.Sender.Throw = true;
        var sut = Sut();

        await sut.TickAsync(T0); // исключения наружу нет
        _kit.Sender.Sent.Should().BeEmpty();

        _kit.Sender.Throw = false;
        await sut.TickAsync(T0.AddMinutes(1));
        _kit.Sender.Sent.Should().HaveCount(1, "отказ не взвёл кулдаун");
    }

    // Потолок на владельца: 6 простаивающих фич одного владельца, MaxPerHour=4 → 4 карточки за час.
    [Fact]
    public async Task ПотолокMaxPerHour_ШестьФич_ЧетыреКарточкиЗаЧас()
    {
        for (var i = 0; i < 6; i++)
        {
            var epic = _kit.NewFeature("F" + i);
            _kit.Sessions.GetById(LocalExecutorFlowKit.KeyChat)!.UpdatedAt = T0.AddMinutes(-60);
            _kit.NewStep(epic, "S" + i, order: 1);
        }
        var sut = Sut();

        await sut.TickAsync(T0);

        _kit.Sender.Sent.Should().HaveCount(4, "потолок 4 на владельца, скользящее окно 60 мин");
    }

    // Счётчик безрезультатных: растёт между напоминаниями без изменений задач фичи
    // (правило Ф1: записи журнала created/status/waiting/verdict), сбрасывается при изменении.
    [Fact]
    public async Task СчётчикБезрезультатных_РастётИСбрасывается()
    {
        var epic = Arrange();
        var sut = Sut();
        var store = new FeatureWatchStateStore(_kit.StateDir);
        await sut.TickAsync(T0);                          // 1-е: счётчик не растёт
        store.Load(LocalExecutorFlowKit.Owner).Unproductive.Should().BeEmpty();
        await sut.TickAsync(T0.AddMinutes(60));           // 2-е: без изменений → 1
        store.Load(LocalExecutorFlowKit.Owner).Unproductive[epic.Id].Should().Be(1);
        await sut.TickAsync(T0.AddMinutes(120));          // 3-е: без изменений → 2
        store.Load(LocalExecutorFlowKit.Owner).Unproductive[epic.Id].Should().Be(2);

        // Изменение задач фичи по правилу Ф1 в окне между напоминаниями → сброс.
        _kit.Journal.Append(LocalExecutorFlowKit.Owner, epic.Id, new FeatureJournalEntry
        {
            At = T0.AddMinutes(121),
            Kind = "status",
            TaskId = epic.Id,
            From = "todo",
            To = "inProgress",
        });
        await sut.TickAsync(T0.AddMinutes(180));          // 4-е: изменение было → 0
        store.Load(LocalExecutorFlowKit.Owner).Unproductive[epic.Id].Should().Be(0);
    }

    // Состояние на диске: после рестарта (новый экземпляр сервиса) кулдаун и счётчик
    // безрезультатных продолжают действовать.
    [Fact]
    public async Task Рестарт_КулдаунПродолжаетДействовать()
    {
        var epic = Arrange();
        var sut = Sut();
        await sut.TickAsync(T0);                          // 1-я карточка
        await sut.TickAsync(T0.AddMinutes(60));           // 2-я карточка, счётчик → 1
        _kit.Sender.Sent.Should().HaveCount(2);
        var store = new FeatureWatchStateStore(_kit.StateDir);
        store.Load(LocalExecutorFlowKit.Owner).Unproductive[epic.Id].Should().Be(1);

        // «Рестарт»: новый экземпляр, то же состояние на диске.
        var sut2 = Sut();
        await sut2.TickAsync(T0.AddMinutes(90));          // кулдаун от T0+60: 30 < 60 → тихо
        _kit.Sender.Sent.Should().HaveCount(2, "кулдаун пережил рестарт");
        store.Load(LocalExecutorFlowKit.Owner).Unproductive[epic.Id].Should().Be(1,
            "счётчик безрезультатных тот же после рестарта");

        await sut2.TickAsync(T0.AddMinutes(120));         // кулдаун вышел → 3-я карточка
        _kit.Sender.Sent.Should().HaveCount(3);
    }

    [Fact]
    public async Task БитыйФайлСостояния_СтартСПустогоБезИсключения()
    {
        Arrange();
        Directory.CreateDirectory(_kit.StateDir);
        await File.WriteAllTextAsync(Path.Combine(_kit.StateDir, "u.json"), "{битый json");
        var sut = Sut();

        await sut.TickAsync(T0);

        _kit.Sender.Sent.Should().ContainSingle("битый файл — старт с пустого состояния");
    }

    // Оборванная запись (шов Move бросает): прежний файл цел, следующий тик работает.
    [Fact]
    public async Task ОборваннаяЗаписьMove_ПрежнийФайлЦелСледующийТикРаботает()
    {
        Arrange();
        var store = new FeatureWatchStateStore(_kit.StateDir);
        var sut = Sut();
        await sut.TickAsync(T0);
        var path = Path.Combine(_kit.StateDir, "u.json");
        File.Exists(path).Should().BeTrue("первое состояние сохранено");

        // Вторая отправка: запись обрывается на Move — прежний файл не тронут.
        store.MoveFile = (_, _) => throw new IOException("обрыв записи");
        sut.States = store;
        await sut.TickAsync(T0.AddMinutes(60));
        _kit.Sender.Sent.Should().HaveCount(2, "отправка не зависит от записи состояния");

        var state = new FeatureWatchStateStore(_kit.StateDir).Load(LocalExecutorFlowKit.Owner);
        state.LastNudged.Values.Should().ContainSingle("в файле осталось только первое напоминание");

        // Следующий тик работает: состояние читается, кулдаун от прежней записи.
        store.MoveFile = null;
        await sut.TickAsync(T0.AddMinutes(61));
        _kit.Sender.Sent.Should().HaveCount(3);
    }

    [Fact]
    public async Task ВыключательEnabled_False_НеПинаем()
    {
        Arrange();
        _cfg["Orchestration:FeatureWatch:Enabled"] = "false";
        var sut = Sut();

        await sut.TickAsync(T0);

        _kit.Sender.Sent.Should().BeEmpty();
    }

    [Fact]
    public async Task Настройки_ИзКонфига_ПорогИКулдаун()
    {
        Arrange(idleMinutes: 10);
        _cfg["Orchestration:FeatureWatch:IdleMinutes"] = "10";
        _cfg["Orchestration:FeatureWatch:CooldownMinutes"] = "5";
        var sut = Sut();

        await sut.TickAsync(T0);
        _kit.Sender.Sent.Should().HaveCount(1);
        await sut.TickAsync(T0.AddMinutes(4));
        _kit.Sender.Sent.Should().HaveCount(1, "кулдаун 5 мин ещё не вышел");
        await sut.TickAsync(T0.AddMinutes(5));
        _kit.Sender.Sent.Should().HaveCount(2);
    }

    // Следующий шаг: первый todo-шаг по порядку, у которого все шаги строки «После:»
    // ЕГО СОБСТВЕННОГО описания приняты (вердикт R-В2-W1, Major 2: источник — описание шага,
    // не эпика). S1 принят (сдан + ревью-виток accepted) → следующий S2.
    [Fact]
    public async Task СледующийШаг_ПервыйTodoСПринятымиПосле()
    {
        var epic = _kit.NewFeature("X", "Дальше — по плану.");
        _kit.Sessions.GetById(LocalExecutorFlowKit.KeyChat)!.UpdatedAt = T0.AddMinutes(-60);

        var s1 = _kit.NewStep(epic, "S1", order: 1);
        s1.Status = TaskItemStatus.Done;
        s1.CompletedAt = T0.AddMinutes(-50);
        var review = _kit.Tasks.Create(null, LocalExecutorFlowKit.Owner,
            new CreateTaskRequest("Ревью S1"));
        review.FeatureId = epic.Id;
        review.Role = TaskRoles.Review;
        review.ReviewOf = [s1.Id];
        review.Status = TaskItemStatus.Done;
        review.CompletedAt = T0.AddMinutes(-45);
        review.Verification = new TaskVerification { Verdict = TaskVerdicts.Accepted };

        var s2 = _kit.NewStep(epic, "S2", order: 2);
        s2.Description = "После: S1";
        var sut = Sut();

        await sut.TickAsync(T0);

        var card = _kit.Sender.Sent.Should().ContainSingle().Subject;
        card.Text.Should().Contain("Следующий: S2 — Шаг S2");
    }

    // Проба вердикта R-В2-W1 (Major 2): два todo-шага — S2 «После: S1» (S1 принят) и
    // S3 «После: S2» (S2 ещё не принят) → «Следующий: S2»; при принятом S2 → «Следующий: S3».
    [Fact]
    public async Task СледующийШаг_ЦепочкаПоСтрокамПослеШагов()
    {
        var epic = _kit.NewFeature("X");
        _kit.Sessions.GetById(LocalExecutorFlowKit.KeyChat)!.UpdatedAt = T0.AddMinutes(-60);

        var s1 = _kit.NewStep(epic, "S1", order: 1);
        s1.Status = TaskItemStatus.Done;
        s1.CompletedAt = T0.AddMinutes(-50);
        var review1 = _kit.Tasks.Create(null, LocalExecutorFlowKit.Owner,
            new CreateTaskRequest("Ревью S1"));
        review1.FeatureId = epic.Id;
        review1.Role = TaskRoles.Review;
        review1.ReviewOf = [s1.Id];
        review1.Status = TaskItemStatus.Done;
        review1.CompletedAt = T0.AddMinutes(-45);
        review1.Verification = new TaskVerification { Verdict = TaskVerdicts.Accepted };

        var s2 = _kit.NewStep(epic, "S2", order: 2);
        s2.Description = "После: S1";
        var s3 = _kit.NewStep(epic, "S3", order: 3);
        s3.Description = "После: S2";
        var sut = Sut();

        await sut.TickAsync(T0);
        var card1 = _kit.Sender.Sent.Should().ContainSingle().Subject;
        card1.Text.Should().Contain("Следующий: S2 — Шаг S2",
            "S1 принят, S2 — первый todo со своей принятой строкой «После:»");

        // S2 принят: сдан + ревью-виток accepted. Кулдаун 60 мин — следующий тик через 60 мин.
        s2.Status = TaskItemStatus.Done;
        s2.CompletedAt = T0.AddMinutes(-10);
        var review2 = _kit.Tasks.Create(null, LocalExecutorFlowKit.Owner,
            new CreateTaskRequest("Ревью S2"));
        review2.FeatureId = epic.Id;
        review2.Role = TaskRoles.Review;
        review2.ReviewOf = [s2.Id];
        review2.Status = TaskItemStatus.Done;
        review2.CompletedAt = T0.AddMinutes(-5);
        review2.Verification = new TaskVerification { Verdict = TaskVerdicts.Accepted };

        await sut.TickAsync(T0.AddMinutes(60));
        _kit.Sender.Sent.Should().HaveCount(2);
        _kit.Sender.Sent.Last().Text.Should().Contain("Следующий: S3 — Шаг S3",
            "S2 принят → следующий S3");
    }

    // Вердикт R-В2-W1 (Major 2): описание ЭПИКА — не источник «После:». В описании эпика
    // есть «После: S1» (S1 принят), но у todo-шага S2 своей строки нет → «не определён».
    // На старом коде (источник — epic.Description, предикат не зависит от кандидата) этот
    // тест красен: он звал бы S2.
    [Fact]
    public async Task СледующийШаг_ОписаниеЭпикаНеИсточник()
    {
        var epic = _kit.NewFeature("X", "После: S1");
        _kit.Sessions.GetById(LocalExecutorFlowKit.KeyChat)!.UpdatedAt = T0.AddMinutes(-60);

        var s1 = _kit.NewStep(epic, "S1", order: 1);
        s1.Status = TaskItemStatus.Done;
        s1.CompletedAt = T0.AddMinutes(-50);
        var review = _kit.Tasks.Create(null, LocalExecutorFlowKit.Owner,
            new CreateTaskRequest("Ревью S1"));
        review.FeatureId = epic.Id;
        review.Role = TaskRoles.Review;
        review.ReviewOf = [s1.Id];
        review.Status = TaskItemStatus.Done;
        review.CompletedAt = T0.AddMinutes(-45);
        review.Verification = new TaskVerification { Verdict = TaskVerdicts.Accepted };

        _kit.NewStep(epic, "S2", order: 2); // без строки «После:»
        var sut = Sut();

        await sut.TickAsync(T0);

        var card = _kit.Sender.Sent.Should().ContainSingle().Subject;
        card.Text.Should().Contain("Следующий: следующий шаг не определён");
    }

    // Строка «После:» не разобрана (нет строки) — «следующий шаг не определён».
    [Fact]
    public async Task СледующийШаг_БезСтрокиПосле_НеОпределён()
    {
        Arrange(); // описание без «После:»
        var sut = Sut();

        await sut.TickAsync(T0);

        var card = _kit.Sender.Sent.Should().ContainSingle().Subject;
        card.Text.Should().Contain("Следующий: следующий шаг не определён");
    }

    [Theory]
    [InlineData(null, 0)]
    [InlineData("", 0)]
    [InlineData("Просто текст без строки", 0)]
    [InlineData("После:", 0)]
    [InlineData("После: S1, S2", 2)]
    [InlineData("какой-то текст\nПосле: S1; S2, S3", 3)]
    [InlineData("После: S1, S1, S2", 2)] // дубли stepRef схлопываются
    public void РазборСтрокиПосле(string? description, int expected)
    {
        var refs = FeatureWatchService.ParseAfterLine(description);
        if (expected == 0) refs.Should().BeNull();
        else refs.Should().HaveCount(expected);
    }

    // === В2-W2: эскалация карточкой FeatureStalled после EscalateAfter безрезультатных ===

    // Доводит фичу до порога: тики 1-4 — четыре напоминания, счётчик безрезультатных = 3
    // (= EscalateAfter по умолчанию). Кулдаун 60 мин: тики каждые 60 минут.
    private async Task<(TaskItem epic, FeatureWatchService sut)> EscalatedAsync()
    {
        var epic = Arrange();
        var sut = Sut();
        await sut.TickAsync(T0);                    // напоминание 1 (счётчик не растёт)
        await sut.TickAsync(T0.AddMinutes(60));     // 2 (счётчик 1)
        await sut.TickAsync(T0.AddMinutes(120));    // 3 (счётчик 2)
        await sut.TickAsync(T0.AddMinutes(180));    // 4 (счётчик 3 = порог)
        return (epic, sut);
    }

    // c1: счётчик достиг порога → эскалация вместо очередного напоминания: одна карточка
    // FeatureStalled, напоминаний на этом тике 0, признак с id карточки на диске.
    [Fact]
    public async Task ЭскалацияПослеТрёхБезрезультатных_ОднаКарточкаНольНапоминаний()
    {
        var (epic, sut) = await EscalatedAsync();

        await sut.TickAsync(T0.AddMinutes(240));

        var published = _kit.Channel.Published.Should().ContainSingle().Subject;
        var card = published.Card;
        card.Kind.Should().Be(TeamEscalationKind.FeatureStalled);
        card.Title.Should().Be("Фича «X» стоит");
        card.Details.Should().Contain("напоминаний без ответа: 3");
        card.TaskId.Should().Be(epic.Id);
        card.Actions.Select(a => a.Id).Should().Equal("continue", "pause", "take_manual");
        _kit.Sender.Sent.Should().HaveCount(4, "эскалация вместо напоминания — напоминаний в этом тике 0");
        new FeatureWatchStateStore(_kit.StateDir).Load(LocalExecutorFlowKit.Owner)
            .Escalated[epic.Id].EscalationId.Should().Be(card.Id);
    }

    // Инвариант «после эскалации — ни одного напоминания и ни одной второй эскалации»:
    // признак глушит 10 тиков с истёкшим кулдауном.
    [Fact]
    public async Task ПризнакЭскалировано_Глушит10Тиков()
    {
        var (epic, sut) = await EscalatedAsync();
        await sut.TickAsync(T0.AddMinutes(240));

        for (var i = 1; i <= 10; i++)
            await sut.TickAsync(T0.AddMinutes(240 + i * 60));

        _kit.Channel.Published.Should().HaveCount(1);
        _kit.Sender.Sent.Should().HaveCount(4);
    }

    // Признак живёт на диске: рестарт (новый экземпляр сервиса, тот же StateDir) глушит дальше.
    [Fact]
    public async Task Рестарт_ПризнакПродолжаетГлушить()
    {
        var (epic, sut) = await EscalatedAsync();
        await sut.TickAsync(T0.AddMinutes(240));

        var sut2 = Sut();
        for (var i = 1; i <= 10; i++)
            await sut2.TickAsync(T0.AddMinutes(240 + i * 60));

        _kit.Channel.Published.Should().HaveCount(1);
        _kit.Sender.Sent.Should().HaveCount(4);
    }

    // Гашение по факту (c1): изменение задач фичи по правилу Ф1 после эскалации —
    // открытая карточка гасится тем же ядром CAS (через шов), признак снят, счётчик 0.
    [Fact]
    public async Task ГашениеПоФакту_КарточкаResolvedИПризнакСнят()
    {
        var (epic, sut) = await EscalatedAsync();
        await sut.TickAsync(T0.AddMinutes(240));

        // Изменение задач фичи (правило Ф1: created/status/waiting/verdict) после эскалации.
        _kit.Journal.Append(LocalExecutorFlowKit.Owner, epic.Id, new FeatureJournalEntry
        {
            At = T0.AddMinutes(250),
            Kind = "status",
            TaskId = epic.Id,
            From = "todo",
            To = "inProgress",
        });

        await sut.TickAsync(T0.AddMinutes(300));

        var resolved = _kit.Channel.Resolved.Should().ContainSingle().Subject;
        resolved.EscalationId.Should().Be(_kit.Channel.Published[0].Card.Id);
        resolved.SessionId.Should().Be(LocalExecutorFlowKit.KeyChat);
        resolved.Note.Should().Be("Фича сдвинулась: задачи фичи изменились");
        _kit.Sender.Sent.Should().HaveCount(4, "гашение по факту не отправляет напоминаний");

        var state = new FeatureWatchStateStore(_kit.StateDir).Load(LocalExecutorFlowKit.Owner);
        state.Escalated.Should().BeEmpty();
        state.Unproductive[epic.Id].Should().Be(0);
    }

    // Отказ публикации (false или исключение): признак «эскалировано» не ставится, на
    // следующем тике попытка повторяется; исключение из ExecuteAsync не выходит.
    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task ОтказПубликации_ПризнакНеСтавится_ПовторНаСледующемТике(bool throwMode)
    {
        var (epic, sut) = await EscalatedAsync();

        _kit.Channel.PublishOk = false;
        _kit.Channel.PublishThrow = throwMode;
        await sut.TickAsync(T0.AddMinutes(240));

        _kit.Channel.Published.Should().BeEmpty("отказ — карточка не считается доставленной");
        var state = new FeatureWatchStateStore(_kit.StateDir).Load(LocalExecutorFlowKit.Owner);
        state.Escalated.Should().BeEmpty("признак при отказе не ставится");
        state.LastNudged[epic.Id].Should().Be(T0.AddMinutes(180),
            "отказ не взвёл кулдаун — попытка повторится на следующем тике");

        _kit.Channel.PublishOk = true;
        _kit.Channel.PublishThrow = false;
        await sut.TickAsync(T0.AddMinutes(240 + 1));

        _kit.Channel.Published.Should().HaveCount(1, "повторная попытка на следующем тике");
        _kit.Sender.Sent.Should().HaveCount(4);
        new FeatureWatchStateStore(_kit.StateDir).Load(LocalExecutorFlowKit.Owner)
            .Escalated.Should().ContainKey(epic.Id);
    }

    // Конкурентность: тик во время ответа «Продолжить» — не больше одного напоминания.
    [Fact]
    public async Task ТикВоВремяОтвета_Продолжить_ОдноНапоминание()
    {
        var (epic, sut) = await EscalatedAsync();
        await sut.TickAsync(T0.AddMinutes(240)); // эскалация

        // Тик и «Продолжить» одновременно: общий замок сериализует. Порядок не важен:
        // тик при признаке молчит, а после сброса отсечён кулдауном от пинка.
        var tick = sut.TickAsync(T0.AddMinutes(300));
        var handle = sut.HandleAsync(LocalExecutorFlowKit.Owner, epic.Id, "esc", "continue");
        await Task.WhenAll(tick, handle);

        _kit.Sender.Sent.Should().HaveCount(5, "тик молчит, пинок «Продолжить» — ровно один");
        _kit.Channel.Published.Should().HaveCount(1);
    }

    // c2: «Продолжить» — сброс счётчика и признака, одно напоминание оркестратору сразу.
    [Fact]
    public async Task Продолжить_СбросСчётчикаИПризнакаОдинПинок()
    {
        var (epic, sut) = await EscalatedAsync();
        await sut.TickAsync(T0.AddMinutes(240));

        await sut.HandleAsync(LocalExecutorFlowKit.Owner, epic.Id, "esc", "continue");

        var state = new FeatureWatchStateStore(_kit.StateDir).Load(LocalExecutorFlowKit.Owner);
        state.Escalated.Should().BeEmpty();
        state.Unproductive[epic.Id].Should().Be(0);
        _kit.Sender.Sent.Should().HaveCount(5, "одно напоминание оркестратору сразу");
    }

    // c2: «Пауза» — Hold { reason: manual } тем же методом TaskManager.SetHold, каким ставит
    // паузу человек; признак снят.
    [Fact]
    public async Task Пауза_ДержитФичуManual()
    {
        var (epic, sut) = await EscalatedAsync();
        await sut.TickAsync(T0.AddMinutes(240));

        await sut.HandleAsync(LocalExecutorFlowKit.Owner, epic.Id, "esc", "pause");

        epic.Hold.Should().NotBeNull();
        epic.Hold!.Reason.Should().Be(FeatureHoldReasons.Manual);
        new FeatureWatchStateStore(_kit.StateDir).Load(LocalExecutorFlowKit.Owner)
            .Escalated.Should().BeEmpty();
    }

    // c2: «Взять вручную» — «ждёт человека» на эпике через TaskManager.SetAwaitingHuman.
    [Fact]
    public async Task ВзятьВручную_СтавитЖдётЧеловека()
    {
        var (epic, sut) = await EscalatedAsync();
        await sut.TickAsync(T0.AddMinutes(240));

        await sut.HandleAsync(LocalExecutorFlowKit.Owner, epic.Id, "esc", "take_manual");

        epic.AwaitingHumanSince.Should().NotBeNull();
        epic.AwaitingHumanReason.Should().Contain("Взято вручную");
        new FeatureWatchStateStore(_kit.StateDir).Load(LocalExecutorFlowKit.Owner)
            .Escalated.Should().BeEmpty();
    }

    // === ExecuteAsync: живой фоновый цикл (Major вердикта R-В2-W2, 0a874f68) ===

    // Обёртка отправителя с сигналом «отправлено» — поверх китовского FakeSender: тест ждёт
    // событие через TaskCompletionSource, не опросом.
    private sealed class SignalingSender(IKeyChatCardSender inner) : IKeyChatCardSender
    {
        public TaskCompletionSource Sent { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);

        public async Task<bool> TrySendAsync(string sessionId, string text)
        {
            var ok = await inner.TrySendAsync(sessionId, text);
            Sent.TrySetResult();
            return ok;
        }
    }

    // Тело тика стояло ПОСЛЕ цикла while с точкой с запятой — TickAsync из фонового цикла
    // не вызывался никогда, прегейт оставался зелёным: все тесты звали TickAsync напрямую.
    // Тест тикает через ExecuteAsync (запуск через IHostedService.StartAsync — тот же путь,
    // что у хоста) на крошечном таймере; наблюдаемый эффект — напоминание на фейках; остановка
    // без исключения наружу (OCE глотается внутри, StopAsync завершается).
    [Fact]
    public async Task ExecuteAsync_ТикаетЧерезФоновыйЦиклИОстанавливается()
    {
        Arrange();
        var signal = new SignalingSender(_kit.Sender);
        var sut = Sut();
        sut.Sender = signal;
        sut.TimerFactory = () => new PeriodicTimer(TimeSpan.FromMilliseconds(50));
        using var cts = new CancellationTokenSource();
        var hosted = (IHostedService)sut;
        await hosted.StartAsync(CancellationToken.None);
        try
        {
            await Task.WhenAny(signal.Sent.Task, Task.Delay(TimeSpan.FromSeconds(10)));
            Assert.True(signal.Sent.Task.IsCompleted,
                "TickAsync из ExecuteAsync не вызван — напоминания нет");
            _kit.Sender.Sent.Should().ContainSingle();
        }
        finally
        {
            // Если ExecuteAsync отдаст исключение наружу — StopAsync бросит, тест красный.
            await hosted.StopAsync(CancellationToken.None).WaitAsync(TimeSpan.FromSeconds(10));
        }
    }

    // === ADR-043 §4 (шаг A3): бюджет пробуждений WakesUsed ===

    // Старый файл состояния без поля wakesUsed (формат до A3) читается пустым: инициализатор
    // свойства работает. Мутация «убрать инициализацию WakesUsed» → этот тест красный
    // (поле десериализуется в null).
    [Fact]
    public async Task СтароеСостояниеБезWakesUsed_ЧитаетсяПустым()
    {
        var epic = Arrange();
        Directory.CreateDirectory(_kit.StateDir);
        await File.WriteAllTextAsync(Path.Combine(_kit.StateDir, "u.json"),
            """{"lastNudged":{},"unproductive":{},"escalated":{},"sentAt":[]}""");
        var store = new FeatureWatchStateStore(_kit.StateDir);

        store.Load(LocalExecutorFlowKit.Owner).WakesUsed
            .Should().BeEmpty("старый JSON без поля читается пустым");

        // Тик растит счётчик с пустого: одно доставленное напоминание → WakesUsed = 1.
        var sut = Sut();
        await sut.TickAsync(T0);
        _kit.Sender.Sent.Should().ContainSingle();
        store.Load(LocalExecutorFlowKit.Owner).WakesUsed[epic.Id].Should().Be(1);
    }

    // Конкурентность (блок «Конкурентность» карточки): два одновременных вызова — тик сторожа
    // один на владельца (замок), WakesUsed растёт под ним: одновременные тики считают одно
    // пробуждение (не дублируют), последовательные после кулдауна — ровно по одному на тик.
    [Fact]
    public async Task ДваТикаНеДублируютWakes()
    {
        var epic = Arrange();
        var gate = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        _kit.Sender.Gate = gate;
        var sut = Sut();

        var tick1 = sut.TickAsync(T0); // зависнет внутри TrySendAsync на барьере
        var tick2 = sut.TickAsync(T0);
        var finished = await Task.WhenAny(tick2, Task.Delay(2000));
        finished.Should().BeSameAs(tick2, "второй тик не стартует, пока идёт первый");
        gate.SetResult();
        await tick1;
        await tick2;

        var store = new FeatureWatchStateStore(_kit.StateDir);
        store.Load(LocalExecutorFlowKit.Owner).WakesUsed[epic.Id].Should().Be(1,
            "два одновременных тика — одно пробуждение, без дублирования");

        // Последовательный тик после кулдауна: счётчик растёт ровно на единицу.
        _kit.Sender.Gate = null;
        await sut.TickAsync(T0.AddMinutes(60));
        store.Load(LocalExecutorFlowKit.Owner).WakesUsed[epic.Id].Should().Be(2);
    }

    // === C2C3: единый будильник — реакция → движок → напоминание ===

    // I1/c2: пауза снялась, доставка карточки снятия потерялась — живые пометки остались.
    // Будильник забирает их CAS (TakeReportReactionsPending) и называет доклады той же
    // формулировкой, что карточка снятия паузы, ровно в одной карточке; повторный тик
    // после кулдауна идёт обычным напоминанием БЕЗ строки про доклады (названы один раз).
    [Fact]
    public async Task ПаузаСнята_ДоставкаПотеряна_ОднаКарточкаСДокладами()
    {
        var epic = Arrange();
        var step = _kit.NewStep(epic, "S1", order: 1);
        step.ReportReactionPendingAt = T0.AddMinutes(-30);
        step.ReportReactionPendingReason = "feature_paused";
        var sut = Sut();

        await sut.TickAsync(T0);

        var card = _kit.Sender.Sent.Should().ContainSingle().Subject;
        card.Text.Should().Contain("Доклады за паузу без реакции: «Шаг S1» (id: " + step.Id + ")");
        card.Text.Should().Contain("awaitingHuman");
        var store = new FeatureWatchStateStore(_kit.StateDir);
        store.Load(LocalExecutorFlowKit.Owner).WakesUsed[epic.Id].Should().Be(1,
            "реакция — пробуждение фичи: бюджет растёт");

        // Повторный тик после кулдауна: доклады уже названы — дублей называния нет.
        _kit.Sender.Sent.Clear();
        await sut.TickAsync(T0.AddMinutes(61));
        var reminder = _kit.Sender.Sent.Should().ContainSingle().Subject;
        reminder.Text.Should().NotContain("Доклады за паузу без реакции");
    }

    // Отказ доставки карточки реакции: пометки возвращаются (Restore), счётчик бюджета
    // не растёт — следующий тик или повторное снятие паузы назовут доклады снова.
    [Fact]
    public async Task ПаузаСнята_ДоставкаСорвалась_ПометкиВозвращены()
    {
        var epic = Arrange();
        var step = _kit.NewStep(epic, "S1", order: 1);
        step.ReportReactionPendingAt = T0.AddMinutes(-30);
        step.ReportReactionPendingReason = "feature_paused";
        _kit.Sender.Succeed = false;
        var sut = Sut();

        await sut.TickAsync(T0);

        _kit.Sender.Sent.Should().BeEmpty();
        step.ReportReactionPendingAt.Should().NotBeNull("карточка не ушла — пометки возвращены");
        new FeatureWatchStateStore(_kit.StateDir).Load(LocalExecutorFlowKit.Owner)
            .WakesUsed.GetValueOrDefault(epic.Id).Should().Be(0, "доставленных будильников не было");
    }

    // S2: сдачи, ждавшие решения человека (пометка awaiting_human — поставлена сверкой
    // карточек сдачи), шаг 0 называет ОТДЕЛЬНОЙ строкой; текст про паузу («Доклады за
    // паузу без реакции») остаётся только для feature_paused.
    [Fact]
    public async Task СнятиеОжидания_Шаг0НазываетСдачиЖдавшиеРешенияЧеловека()
    {
        var epic = Arrange();
        var step = _kit.NewStep(epic, "S3", order: 3);
        step.ReportReactionPendingAt = T0.AddMinutes(-30);
        step.ReportReactionPendingReason = "awaiting_human";
        var sut = Sut();

        await sut.TickAsync(T0);

        var card = _kit.Sender.Sent.Should().ContainSingle().Subject;
        card.Text.Should().Contain("Сдачи, ждавшие решения человека: «Шаг S3» (id: " + step.Id + ")");
        card.Text.Should().NotContain("Доклады за паузу без реакции",
            "текст про паузу — только для feature_paused");
        step.ReportReactionPendingAt.Should().BeNull("пометка забрана карточкой");
    }

    // S2: сбой карточки шага 0 — пометка возвращается С ИСХОДНОЙ ПРИЧИНОЙ (возврат по
    // группам, а не FirstOrDefault): иначе awaiting_human превратится в feature_paused.
    [Fact]
    public async Task СбойКарточкиШага0AwaitingHuman_ПометкаВозвращенаСПричиной()
    {
        var epic = Arrange();
        var step = _kit.NewStep(epic, "S3", order: 3);
        step.ReportReactionPendingAt = T0.AddMinutes(-30);
        step.ReportReactionPendingReason = "awaiting_human";
        _kit.Sender.Succeed = false;
        var sut = Sut();

        await sut.TickAsync(T0);

        _kit.Sender.Sent.Should().BeEmpty();
        step.ReportReactionPendingAt.Should().NotBeNull("карточка не ушла — пометка возвращена");
        step.ReportReactionPendingReason.Should().Be("awaiting_human",
            "возврат по группам исходной причины");
    }

    // S2: сбой карточки шага 0 при ДВУХ причинах пометок — возврат по группам исходной
    // причины: мутация «Restore одной причиной (FirstOrDefault)» краснит этот тест
    // (awaiting_human превратился бы в feature_paused).
    [Fact]
    public async Task СбойКарточкиШага0_ДвеПричины_ВозвратПоГруппам()
    {
        var epic = Arrange();
        var paused = _kit.NewStep(epic, "S3", order: 3);
        paused.ReportReactionPendingAt = T0.AddMinutes(-30);
        paused.ReportReactionPendingReason = "feature_paused";
        var human = _kit.NewStep(epic, "S4", order: 4);
        human.ReportReactionPendingAt = T0.AddMinutes(-30);
        human.ReportReactionPendingReason = "awaiting_human";
        _kit.Sender.Succeed = false;
        var sut = Sut();

        await sut.TickAsync(T0);

        _kit.Sender.Sent.Should().BeEmpty();
        paused.ReportReactionPendingReason.Should().Be("feature_paused");
        human.ReportReactionPendingReason.Should().Be("awaiting_human",
            "возврат по группам исходной причины, а не FirstOrDefault");
    }

    // S2: две причины пометок в одной фиче — обе строки в ОДНОЙ карточке шага 0
    // (пауза и ожидание человека названы раздельно).
    [Fact]
    public async Task ДвеПричиныПометки_ДвеСтрокиОднойКарточки()
    {
        var epic = Arrange();
        var paused = _kit.NewStep(epic, "S3", order: 3);
        paused.ReportReactionPendingAt = T0.AddMinutes(-30);
        paused.ReportReactionPendingReason = "feature_paused";
        var human = _kit.NewStep(epic, "S4", order: 4);
        human.ReportReactionPendingAt = T0.AddMinutes(-30);
        human.ReportReactionPendingReason = "awaiting_human";
        var sut = Sut();

        await sut.TickAsync(T0);

        var card = _kit.Sender.Sent.Should().ContainSingle().Subject;
        card.Text.Should().Contain("Доклады за паузу без реакции: «Шаг S3»");
        card.Text.Should().Contain("Сдачи, ждавшие решения человека: «Шаг S4»");
    }

    // c3: бюджет исчерпан → карточка FeatureStalled человеку (одна — Escalated глушит повтор),
    // WakesUsed у потолка не растёт, пробуждений нет.
    [Fact]
    public async Task БюджетИсчерпан_FeatureStalledБезРостаСчётчика()
    {
        var epic = Arrange();
        _cfg["Orchestration:FeatureWatch:MaxWakesPerIteration"] = "2";
        new FeatureWatchStateStore(_kit.StateDir).Save(LocalExecutorFlowKit.Owner,
            new FeatureWatchOwnerState
            {
                WakesUsed = { [epic.Id] = 2 },
            });
        var sut = Sut();

        await sut.TickAsync(T0);

        var published = _kit.Channel.Published.Should().ContainSingle().Subject;
        published.Card.Kind.Should().Be(TeamEscalationKind.FeatureStalled);
        published.Card.Details.Should().Contain("Бюджет пробуждений исчерпан: 2 из 2");
        _kit.Sender.Sent.Should().BeEmpty("пробуждений нет — только карточка человеку");
        var store = new FeatureWatchStateStore(_kit.StateDir);
        store.Load(LocalExecutorFlowKit.Owner).WakesUsed[epic.Id].Should().Be(2,
            "у потолка счётчик не растёт");

        // Повторный тик: карточка висит (Escalated) — дублей нет.
        _kit.Channel.Published.Clear();
        await sut.TickAsync(T0.AddMinutes(5));
        _kit.Channel.Published.Should().BeEmpty();
    }

    // c3: сброс бюджета — только кнопкой «Продолжить» (HandleAsync), автосбросов нет.
    [Fact]
    public async Task Продолжить_СбрасываетБюджет()
    {
        var epic = Arrange();
        _cfg["Orchestration:FeatureWatch:MaxWakesPerIteration"] = "2";
        new FeatureWatchStateStore(_kit.StateDir).Save(LocalExecutorFlowKit.Owner,
            new FeatureWatchOwnerState { WakesUsed = { [epic.Id] = 2 } });
        var sut = Sut();
        await sut.TickAsync(T0);
        var esc = _kit.Channel.Published.Single().Card;

        await sut.HandleAsync(LocalExecutorFlowKit.Owner, epic.Id, esc.Id, "continue");

        new FeatureWatchStateStore(_kit.StateDir).Load(LocalExecutorFlowKit.Owner)
            .WakesUsed[epic.Id].Should().Be(0, "сброс только кнопкой «Продолжить»");
        _kit.Sender.Sent.Should().ContainSingle("пинок оркестратору уходит сразу");
    }

    // Доработка B2 (ревью 0c86cb0d, пункт 1): сброс бюджета при переключении режима штаба.
    // Накопительный счётчик, накопленный за штабную жизнь (продвижением не сбрасывался),
    // не должен становиться порогом бывшей штабной фичи: выключение режима (TeamEnableService
    // зовёт IFeatureWakeBudget.ResetAsync) обнуляет счётчик и серию — немедленной карточки
    // «исчерпано» нет, пробуждение доставляется.
    // Мутация «не обнулять WakesUsed в ResetAsync» → тест красный на карточке
    // «Бюджет пробуждений исчерпан» после тика.
    [Fact]
    public async Task СбросБюджетаПриСменеРежима_БывшаяШтабнаяФичаБезКарточкиИсчерпано()
    {
        var epic = Arrange();
        _cfg["Orchestration:FeatureWatch:MaxWakesPerIteration"] = "2";
        // Состояние как после штабной жизни: накопительный счётчик за потолком, серия ненулевая.
        new FeatureWatchStateStore(_kit.StateDir).Save(LocalExecutorFlowKit.Owner,
            new FeatureWatchOwnerState
            {
                WakesUsed = { [epic.Id] = 5 },
                WakesSinceProgress = { [epic.Id] = 2 },
            });
        var sut = Sut();

        // Тело сброса при выключении режима (TeamEnableService → ResetAsync).
        await sut.ResetAsync(LocalExecutorFlowKit.Owner, epic.Id);

        var store = new FeatureWatchStateStore(_kit.StateDir);
        store.Load(LocalExecutorFlowKit.Owner).WakesUsed[epic.Id]
            .Should().Be(0, "переключение режима — действие человека, сбрасывает бюджет");
        store.Load(LocalExecutorFlowKit.Owner).WakesSinceProgress[epic.Id]
            .Should().Be(0, "серию без продвижения — той же семантикой, что у «Продолжить»");

        // Тик по бывшей штабной фиче: карточки «исчерпано» нет — пробуждение доставляется.
        await sut.TickAsync(T0);

        var card = _kit.Sender.Sent.Should().ContainSingle().Subject;
        card.Text.Should().NotContain("Бюджет пробуждений");
        _kit.Channel.Published.Should().BeEmpty("карточка эскалации не появлялась");
        store.Load(LocalExecutorFlowKit.Owner).WakesUsed[epic.Id]
            .Should().Be(1, "доставленное пробуждение растит свежий счётчик");
    }

    // === ADR-043 §4 (поправка 2026-12-12, решение 12.12): штабная фича — серия без
    // продвижения вместо накопительного предела ===

    // Штаб-фича по контракту шага: штаб определяется по TeamImplement.FeatureId чата
    // (не по стадии волны). Ключевой чат — KeyChat из Arrange.
    private TaskItem ArrangeHQ()
    {
        var epic = Arrange();
        var hq = _kit.Sessions.Add("hq-" + epic.Id, SessionStatus.Active);
        hq.TeamImplement = new SessionTeamImplement { FeatureId = epic.Id };
        return epic;
    }

    private int штабСерия(TaskItem epic) => new FeatureWatchStateStore(_kit.StateDir)
        .Load(LocalExecutorFlowKit.Owner).WakesSinceProgress.GetValueOrDefault(epic.Id);

    // c1: при MaxWakesPerIteration=2 будильник штаба проводит 5 доставок с продвижением
    // без бюджетной паузы: смена статуса шага, принятие (verdict accepted) и возврат
    // (verdict returned) по отдельности сбрасывают серию; смена заметки эпика
    // (estimate_set — не вид активности, правил Ф1) серию НЕ сбрасывает.
    // Мутация «отключить сброс серии перед порогом» → на тике 3 (принятие) серия не
    // сбрасывается, гейт даёт эскалацию: тест красный («принятие сбрасывает серию»,
    // found 2) — проверено в копии.
    [Fact]
    public async Task ШтабнаяФича_ПродвижениеСбрасываетСериюБезБюджетнойПаузы()
    {
        var epic = ArrangeHQ();
        _cfg["Orchestration:FeatureWatch:MaxWakesPerIteration"] = "2";
        var step = _kit.Tasks.GetAll().Single(t => t.StepRef == "S1");
        var sut = Sut();

        // Тик 1: смена статуса шага (Todo→InProgress) — доставка, серия = 1.
        _kit.Journal.Append(LocalExecutorFlowKit.Owner, epic.Id, new FeatureJournalEntry
        {
            At = T0.AddMinutes(-45), Kind = "status", TaskId = step.Id,
            From = "Todo", To = "InProgress",
        });
        await sut.TickAsync(T0);
        штабСерия(epic).Should().Be(1);

        // Тик 2: только смена заметки эпика — серия НЕ сброшена (предел 2, доставка ещё проходит).
        _kit.Journal.Append(LocalExecutorFlowKit.Owner, epic.Id, new FeatureJournalEntry
        { At = T0.AddMinutes(15), Kind = "estimate_set", TaskId = epic.Id });
        await sut.TickAsync(T0.AddMinutes(60));
        штабСерия(epic).Should().Be(2, "смена заметки эпика серию не сбрасывает");

        // Тик 3: принятие (verdict accepted) — серия сброшена, доставка продолжается.
        _kit.Journal.Append(LocalExecutorFlowKit.Owner, epic.Id, new FeatureJournalEntry
        { At = T0.AddMinutes(75), Kind = "verdict", TaskId = step.Id, Verdict = "accepted" });
        await sut.TickAsync(T0.AddMinutes(120));
        штабСерия(epic).Should().Be(1, "принятие сбрасывает серию");

        // Тик 4: возврат (verdict returned) — сбрасывает так же.
        _kit.Journal.Append(LocalExecutorFlowKit.Owner, epic.Id, new FeatureJournalEntry
        { At = T0.AddMinutes(135), Kind = "verdict", TaskId = step.Id, Verdict = "returned" });
        await sut.TickAsync(T0.AddMinutes(180));
        штабСерия(epic).Should().Be(1, "возврат тоже сбрасывает серию");

        // Тик 5: смена статуса — сбрасывает так же.
        _kit.Journal.Append(LocalExecutorFlowKit.Owner, epic.Id, new FeatureJournalEntry
        {
            At = T0.AddMinutes(195), Kind = "status", TaskId = step.Id,
            From = "InProgress", To = "Done",
        });
        await sut.TickAsync(T0.AddMinutes(240));
        штабСерия(epic).Should().Be(1);

        _kit.Sender.Sent.Should().HaveCount(5,
            "продвижение задач держит серию короткой — бюджетной паузы нет");
        _kit.Channel.Published.Should().BeEmpty("карточка эскалации не появлялась");
        new FeatureWatchStateStore(_kit.StateDir).Load(LocalExecutorFlowKit.Owner)
            .WakesUsed[epic.Id].Should().Be(5, "накопительный учёт пробуждений продолжил расти как раньше");
    }

    // c2: после 2 доставок без прогресса следующий тик даёт ОДНУ FeatureStalled с причиной
    // «координатор крутится без прогресса» — без Stopped и без требования пополнения;
    // повторный тик карточку не дублирует, «Продолжить» разрешает следующую доставку.
    // Отказ доставки серию не расходует (не роняет цикл).
    [Fact]
    public async Task ШтабнаяФича_СерияБезПрогресса_КарточкаИПродолжить()
    {
        var epic = ArrangeHQ();
        _cfg["Orchestration:FeatureWatch:MaxWakesPerIteration"] = "2";
        var sut = Sut();

        // Отказ доставки на первом тике: серия не растёт, цикл не падает.
        _kit.Sender.Succeed = false;
        await sut.TickAsync(T0);
        _kit.Sender.Sent.Should().BeEmpty();
        штабСерия(epic).Should().Be(0, "отказ доставки не расходует вызов");

        // Две доставки без прогресса (журнал пуст — задач фичи не двигали).
        _kit.Sender.Succeed = true;
        await sut.TickAsync(T0.AddMinutes(60));
        await sut.TickAsync(T0.AddMinutes(120));
        _kit.Sender.Sent.Should().HaveCount(2);

        // Третий тик: серия дошла до предела — одна FeatureStalled с причиной крутения.
        await sut.TickAsync(T0.AddMinutes(180));
        var published = _kit.Channel.Published.Should().ContainSingle().Subject;
        published.Card.Kind.Should().Be(TeamEscalationKind.FeatureStalled);
        // Причина в карточке — предложение с заглавной: «Координатор крутится без прогресса».
        published.Card.Details.Should().Contain("Координатор крутится без прогресса");
        published.Card.Details.Should().NotContain("Бюджет пробуждений",
            "требования пополнения нет");
        published.Card.Actions.Select(a => a.Id).Should().NotContain("stop",
            "действия Stopped в карточке нет");
        _kit.Sender.Sent.Should().HaveCount(2, "эскалация — не пробуждение, доставку не трогала");

        // Повторный тик: карточка висит (Escalated) — дублей нет.
        _kit.Channel.Published.Clear();
        await sut.TickAsync(T0.AddMinutes(185));
        _kit.Channel.Published.Should().BeEmpty();

        // «Продолжить»: серия сброшена, следующая доставка разрешена.
        await sut.HandleAsync(LocalExecutorFlowKit.Owner, epic.Id, published.Card.Id, "continue");
        _kit.Sender.Sent.Should().HaveCount(3, "пинок оркестратору уходит сразу");
        await sut.TickAsync(DateTime.UtcNow.AddMinutes(61));
        _kit.Sender.Sent.Should().HaveCount(4, "«Продолжить» разрешает следующую доставку");
    }

    // c3: старое состояние не блокирует старт новой серии штаба: файл без wakesUsed
    // и без серии читается пустым; исчерпанный накопительный счётчик (WakesUsed)
    // штабной фиче не мешает — серия у неё отдельная; сохранённая серия переживает
    // рестарт (свежий экземпляр хранилища читает её обратно).
    [Fact]
    public async Task ШтабнаяФича_СтароеСостояниеНеБлокируетНовуюСерию()
    {
        var epic = ArrangeHQ();
        _cfg["Orchestration:FeatureWatch:MaxWakesPerIteration"] = "2";

        // а) Файл без wakesUsed и без серии — серия стартует с нуля, доставка идёт.
        Directory.CreateDirectory(_kit.StateDir);
        await File.WriteAllTextAsync(Path.Combine(_kit.StateDir, "u.json"),
            """{"lastNudged":{},"unproductive":{},"escalated":{},"sentAt":[]}""");
        var sut = Sut();
        await sut.TickAsync(T0);
        _kit.Sender.Sent.Should().ContainSingle("старый файл не блокирует старт серии");
        штабСерия(epic).Should().Be(1);

        // б) Исчерпанный накопительный счётчик: штабная фича просыпается как раньше —
        // накопительный потолок её с поправкой 12.12 больше не гейтит.
        new FeatureWatchStateStore(_kit.StateDir).Save(LocalExecutorFlowKit.Owner,
            new FeatureWatchOwnerState { WakesUsed = { [epic.Id] = 7 } });
        _kit.Sender.Sent.Clear();
        await sut.TickAsync(T0.AddMinutes(60));
        _kit.Sender.Sent.Should().ContainSingle("накопительный счётчик не блокирует серию штаба");
        штабСерия(epic).Should().Be(1);

        // в) Рестарт: свежий экземпляр хранилища читает сохранённую серию как есть.
        штабСерия(epic).Should().Be(1, "сохранённая серия переживает рестарт");
    }

    // Шаг 2 тика: движок Mine — напоминание молчит, бюджет растёт (MarkWoken).
    [Fact]
    public async Task ДвижокMine_НапоминаниеМолчит()
    {
        Arrange();
        var wake = new FakeWake(FeatureWakeVerdict.Mine);
        var sut = Sut();
        sut.Wake = wake;

        await sut.TickAsync(T0);

        wake.Calls.Should().Be(1);
        _kit.Sender.Sent.Should().BeEmpty("будильник этого тика — движок");
        new FeatureWatchStateStore(_kit.StateDir).Load(LocalExecutorFlowKit.Owner)
            .WakesUsed.GetValueOrDefault(
                _kit.Tasks.GetAll().First(t => t.Role == TaskRoles.Feature).Id).Should().Be(1);
    }

    // NotMine — будильник доходит до общего напоминания (как раньше).
    [Fact]
    public async Task ДвижокNotMine_НапоминаниеИдёт()
    {
        Arrange();
        var wake = new FakeWake(FeatureWakeVerdict.NotMine);
        var sut = Sut();
        sut.Wake = wake;

        await sut.TickAsync(T0);

        wake.Calls.Should().Be(1);
        var card = _kit.Sender.Sent.Should().ContainSingle().Subject;
        card.Text.Should().Contain("простаивает");
        var epicId = _kit.Tasks.GetAll().First(t => t.Role == TaskRoles.Feature).Id;
        new FeatureWatchStateStore(_kit.StateDir).Load(LocalExecutorFlowKit.Owner)
            .WakesUsed.GetValueOrDefault(epicId).Should().Be(1);
    }

    // Сбой шва движка — напоминание как раньше (сбой шва не валит тик).
    [Fact]
    public async Task ДвижокБросает_НапоминаниеИдёт()
    {
        Arrange();
        var wake = new FakeWake(FeatureWakeVerdict.NotMine) { Throw = new IOException("шов упал") };
        var sut = Sut();
        sut.Wake = wake;

        await sut.TickAsync(T0);

        _kit.Sender.Sent.Should().ContainSingle("напоминание идёт при сбое шва");
    }

    // Срок от <waiting> (минимум сроков): чат ждёт по маркеру дольше Loop:WaitingTickSeconds —
    // будильник будит раньше порога простоя; в карточке названа причина ожидания.
    [Fact]
    public async Task ОжиданиеMarkerаПоСроку_Будит()
    {
        Arrange(idleMinutes: 0); // простой ещё не дошёл до порога — будит только срок <waiting>
        _kit.Sessions.GetById(LocalExecutorFlowKit.KeyChat)!.WorkLoop = new SessionWorkLoop
        {
            Phase = "waiting",
            WaitingReason = "ответа с чужой сессии",
            WaitingSince = T0.AddMinutes(-10),
        };
        var sut = Sut();

        await sut.TickAsync(T0);

        var card = _kit.Sender.Sent.Should().ContainSingle().Subject;
        card.Text.Should().Contain("ждёт по маркеру");
        card.Text.Should().Contain("ответа с чужой сессии");
    }

    // Свежий срок (< Loop:WaitingTickSeconds) и свежая активность — будильник молчит.
    [Fact]
    public async Task ОжиданиеMarkerаНеПоСроку_Молчит()
    {
        Arrange(idleMinutes: 0);
        _kit.Sessions.GetById(LocalExecutorFlowKit.KeyChat)!.WorkLoop = new SessionWorkLoop
        {
            Phase = "waiting",
            WaitingReason = "ответа с чужой сессии",
            WaitingSince = T0,
        };
        var sut = Sut();

        await sut.TickAsync(T0);

        _kit.Sender.Sent.Should().BeEmpty();
    }

    // ADR-043 §4: потолок бюджета читается из Orchestration:FeatureWatch:MaxWakesPerIteration
    // (применение потолка и сброс — C2C3; здесь проверяется чтение конфига).
    [Fact]
    public void БюджетПробуждений_ЧитаетсяИзКонфига()
    {
        Sut().MaxWakesPerIteration.Should().Be(10, "потолок по умолчанию");
        _cfg["Orchestration:FeatureWatch:MaxWakesPerIteration"] = "3";
        Sut().MaxWakesPerIteration.Should().Be(3);
        _cfg["Orchestration:FeatureWatch:MaxWakesPerIteration"] = "0";
        Sut().MaxWakesPerIteration.Should().Be(1, "Math.Max(1, …) — потолок не меньше единицы");
    }

    // ─── Фича 446f75cc: шаг 0 с включённым тумблером — групповые строки ─────────

    // Тот же единственный сборщик, что и у карточки снятия паузы
    // (OrchestratorReportHint.BuildGroupLines): id+факты+правило, потолок строк,
    // текст этапа в группу не попадает (c4). При выключенном тумблере — прежний ReportLines
    // (покрыт тестами выше: ПаузаСнята_ДоставкаПотеряна_ОднаКарточкаСДокладами и др.).
    [Fact]
    public async Task ПаузаСнята_ТумблерВкл_КарточкаСГрупповымиСтроками()
    {
        _cfg[OrchestratorReportHint.EnabledConfigKey] = "true";
        var epic = Arrange();
        var step = _kit.NewStep(epic, "S1", order: 1);
        step.ReportReactionPendingAt = T0.AddMinutes(-30);
        step.ReportReactionPendingReason = "feature_paused";
        var sut = Sut();

        await sut.TickAsync(T0);

        var card = _kit.Sender.Sent.Should().ContainSingle().Subject;
        card.Text.Should().Contain("Доклады за паузу без реакции (на момент доклада");
        card.Text.Should().Contain("• «Шаг S1» (id: " + step.Id + ")");
        card.Text.Should().Contain("назови существующую карточку");
    }

    [Fact]
    public async Task ПаузаСнята_ТумблерВкл_СемьДокладовПятьСтрокIOстальное()
    {
        _cfg[OrchestratorReportHint.EnabledConfigKey] = "true";
        var epic = Arrange();
        var ids = new List<string>();
        for (var i = 1; i <= 7; i++)
        {
            var s = _kit.NewStep(epic, "T" + i, order: i + 10);
            ids.Add(s.Id);
            s.ReportReactionPendingAt = T0.AddMinutes(-30);
            s.ReportReactionPendingReason = "feature_paused";
        }
        var sut = Sut();

        await sut.TickAsync(T0);

        // Порядок takes при равном времени не детерминирован — проверяем свойства строк,
        // а не конкретных задач: ровно 5 построчно, id — подмножество созданных, без дублей.
        var card = _kit.Sender.Sent.Should().ContainSingle().Subject;
        var bullets = card.Text.Split('\n').Where(l => l.StartsWith('•')).ToList();
        bullets.Should().HaveCount(OrchestratorReportHint.MaxGroupLines, "не больше 5 докладов на группу");
        var bulletIds = bullets.Select(l => l.Split("(id: ")[1].Split(')')[0]).ToList();
        bulletIds.Should().OnlyContain(id => ids.Contains(id), "в строках — только id созданных докладов");
        bulletIds.Distinct().Count().Should().Be(bullets.Count, "каждый доклад — одна строка, без дублей");
        card.Text.Should().Contain("И ещё 2 — все в карточке эпика.");
    }
}

// Подставной шов движка (шаг 2 тика): вердикт задаёт тест, Throw имитирует сбой шва.
internal sealed class FakeWake(FeatureWakeVerdict verdict) : IFeatureEngineWake
{
    public int Calls { get; private set; }
    public Exception? Throw;

    public Task<FeatureWakeVerdict> WakeAsync(string ownerId, string featureId,
        string keySessionId, DateTime nowUtc)
    {
        Calls++;
        if (Throw is not null) throw Throw;
        return Task.FromResult(verdict);
    }
}

// S3: подставной шов «коммиты с трейлером CCS-Task» — тест задаёт ответ, Throw имитирует
// сбой шва (git недоступен), Requests фиксирует вызовы (путь, id задачи, limit).
internal sealed class FakeCommitReader : IWorktreeCommitReader
{
    public List<WorktreeCommit> Commits { get; } = [];
    public List<(string Path, string TaskId, int Limit)> Requests { get; } = [];
    public Exception? Throw;
    public bool Null; // шов не смог прочитать — null

    public IReadOnlyList<WorktreeCommit>? CommitsWithTaskTrailer(string worktreePath, string taskId, int limit)
    {
        Requests.Add((worktreePath, taskId, limit));
        if (Throw is not null) throw Throw;
        return Null ? null : Commits;
    }

    public WorktreeDiff? CommitDiff(string worktreePath, string fullSha, int maxChars) => null;

    public WorktreeDiff? FileDiff(string worktreePath, string fromRef, string toRef, string file, int maxChars) => null;
}

// Обвязка тестов сторожа фичи: TaskManager на временном каталоге, справочник сессий
// с очередью, подставные швы Core и журнал/состояние на диске.
internal sealed class FeatureWatchKit : IDisposable
{
    private readonly string _dir = Path.Combine(Path.GetTempPath(), "fw_" + Guid.NewGuid().ToString("N"));
    public TaskManager Tasks { get; }
    public FakeSessions Sessions { get; } = new();
    public FakeSender Sender { get; } = new();
    public FakeChannel Channel { get; } = new();
    public FeatureJournalStore Journal { get; }
    public string StateDir { get; }

    public FeatureWatchKit()
    {
        Directory.CreateDirectory(_dir);
        var config = new ConfigurationBuilder()
            .AddInMemoryCollection(new Dictionary<string, string?>
                { ["DataPath"] = Path.Combine(_dir, "projects.json") })
            .Build();
        Tasks = new TaskManager(config);
        Journal = new FeatureJournalStore(Path.Combine(_dir, "feature-journal"));
        StateDir = Path.Combine(_dir, "feature-watch");
        Sessions.Add(LocalExecutorFlowKit.KeyChat, SessionStatus.Active);
    }

    public void Dispose() => Directory.Delete(_dir, true);

    public TaskItem NewFeature(string title, string? description = null)
    {
        var epic = Tasks.Create(null, LocalExecutorFlowKit.Owner,
            new CreateTaskRequest(title, Description: description, Role: TaskRoles.Feature));
        epic.ExecutorLaunchedBySessionId = LocalExecutorFlowKit.KeyChat;
        return epic;
    }

    public TaskItem NewStep(TaskItem epic, string stepRef, double order = 0)
    {
        var t = Tasks.Create(null, LocalExecutorFlowKit.Owner,
            new CreateTaskRequest("Шаг " + stepRef));
        t.FeatureId = epic.Id;
        t.Role = TaskRoles.Step;
        t.StepRef = stepRef;
        t.Order = order;
        return t;
    }

    public sealed class FakeSessions : ISessionDirectory
    {
        private readonly Dictionary<string, Session> _byId = new();
        // Чаты с ожидающим в очереди сообщением (шов HasPendingMessage).
        public HashSet<string> Pending { get; } = [];

        public Session Add(string id, SessionStatus status) =>
            _byId[id] = new Session { Id = id, Status = status };
        public Session? GetById(string id) => _byId.GetValueOrDefault(id);
        public IReadOnlyCollection<Session> GetAll() => _byId.Values;
        public string? ResolveOwnerId(Session s) => LocalExecutorFlowKit.Owner;
        public Task<IReadOnlyList<StoredMessage>> GetHistoryAsync(string sessionId) =>
            Task.FromResult<IReadOnlyList<StoredMessage>>([]);
        public bool SetWikiMark(string sessionId, string? mark) => false;
        public bool HasPendingMessage(string sessionId) => Pending.Contains(sessionId);
    }

    // Подставной канал эскалаций (В2-W2): собирает публикации карточек FeatureStalled и гашения
    // по факту; PublishOk/PublishThrow — режимы отказа публикации (признак «эскалировано»
    // не ставится, попытка повторяется на следующем тике).
    public sealed class FakeChannel : IFeatureEscalationChannel
    {
        public List<(string SessionId, TeamEscalation Card)> Published { get; } = [];
        public List<(string SessionId, string EscalationId, string Note)> Resolved { get; } = [];
        public bool PublishOk { get; set; } = true;
        public bool PublishThrow;

        public Task<bool> PublishAsync(string sessionId, TeamEscalation card)
        {
            if (PublishThrow) throw new IOException("публикация не удалась");
            if (PublishOk) Published.Add((sessionId, card));
            return Task.FromResult(PublishOk);
        }

        public Task<bool> ResolveByIdAsync(string sessionId, string escalationId, string note)
        {
            Resolved.Add((sessionId, escalationId, note));
            return Task.FromResult(true);
        }
    }

    public sealed class FakeSender : IKeyChatCardSender
    {
        public List<(string SessionId, string Text)> Sent { get; } = [];
        public bool Succeed { get; set; } = true;
        public bool Throw;
        // Барьер «повисшей» отправки: TrySendAsync ждёт его завершения.
        public TaskCompletionSource? Gate;

        public async Task<bool> TrySendAsync(string sessionId, string text)
        {
            if (Gate is not null) await Gate.Task;
            if (Throw) throw new IOException("доставка не удалась");
            if (Succeed) Sent.Add((sessionId, text));
            return Succeed;
        }
    }
}