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
}

// Обвязка тестов сторожа фичи: TaskManager на временном каталоге, справочник сессий
// с очередью, подставной швы Core и журнал/состояние на диске.
internal sealed class FeatureWatchKit : IDisposable
{
    private readonly string _dir = Path.Combine(Path.GetTempPath(), "fw_" + Guid.NewGuid().ToString("N"));
    public TaskManager Tasks { get; }
    public FakeSessions Sessions { get; } = new();
    public FakeSender Sender { get; } = new();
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