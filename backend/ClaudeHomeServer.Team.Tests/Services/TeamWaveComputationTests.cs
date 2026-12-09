using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services.Composition;
using ClaudeHomeServer.Services.Tasks;
using ClaudeHomeServer.Services.Team;
using FluentAssertions;
using Microsoft.Extensions.Logging.Abstractions;
using Xunit;

namespace ClaudeHomeServer.Tests.Services;

// Вычисляемые волны (B2, ADR-043): уровни графа `after`, нарезка по свободным слотам
// локального движка, закрытый уровень и гонка раздачи. Чистое вычисление (уровни, слоты,
// закрытый уровень) проверяется без стенда — SelectWave и хелперы статические. Гонка и
// проводка слотов — на графе TeamWaveServiceTests.Fixture.
//
// Теневое сравнение волновой модели (WaveModelDivergences/ComputedPlannedWaves) удалено
// в C1c (I5) вместе с хранимыми полями — тесты тени не мигрированы, а удалены.
public class TeamWaveComputationTests : IClassFixture<TeamWaveServiceTests.Fixture>
{
    private readonly TeamWaveServiceTests.Fixture _fx;
    private const string UserId = "user-1";
    private const string Username = "tester";

    public TeamWaveComputationTests(TeamWaveServiceTests.Fixture fx)
    {
        _fx = fx;
        // Явный сброс состояния между тестами — как в TeamWaveServiceTests: общий граф
        // помнит за предыдущим тестом его сессии и задачи.
        fx.ResetTestState();
    }

    // === Уровни графа after (критерий c1) ===

    [Fact]
    public void ComputeWaveLevels_ЦепочкаTриУровня()
    {
        var graph = new Dictionary<string, IReadOnlyList<string>>
        {
            ["A"] = [],
            ["B"] = ["A"],
            ["C"] = ["B"],
        };

        var levels = TeamWaveService.ComputeWaveLevels(graph);

        levels["A"].Should().Be(1);
        levels["B"].Should().Be(2);
        levels["C"].Should().Be(3);
    }

    [Fact]
    public void ComputeWaveLevels_НезависимыеШагиОдинУровень()
    {
        var graph = new Dictionary<string, IReadOnlyList<string>>
        {
            ["A"] = [],
            ["B"] = [],
            ["C"] = [],
        };

        var levels = TeamWaveService.ComputeWaveLevels(graph);

        levels.Values.Should().OnlyContain(l => l == 1, "независимые шаги — один уровень");
    }

    [Fact]
    public void ComputeWaveLevels_НеизвестнаяСсылкаУровняНеСоздаёт()
    {
        // «plan» — этап маршрута, а не step-задача: узла графа нет, уровень шага 1.
        var graph = new Dictionary<string, IReadOnlyList<string>>
        {
            ["S1"] = ["plan"],
        };

        var levels = TeamWaveService.ComputeWaveLevels(graph);

        levels["S1"].Should().Be(1);
    }

    [Fact]
    public void ComputeWaveLevels_ЦиклНеВеситВычисление()
    {
        var graph = new Dictionary<string, IReadOnlyList<string>>
        {
            ["A"] = ["B"],
            ["B"] = ["A"],
        };

        var act = () => TeamWaveService.ComputeWaveLevels(graph);

        act.Should().NotThrow("битый план не должен вешать вычисление");
    }

    // === SelectWave по графу: уровни задают порядок ===

    private static TeamImplementPlan PlanOf(params (string Id, int Wave)[] subtasks) => new()
    {
        Request = "тест",
        Summary = "тест",
        Approved = true,
        Subtasks = [.. subtasks.Select(s => new TeamImplementSubtask
        {
            Id = s.Id,
            Title = s.Id,
            Wave = s.Wave,
        })],
    };

    [Fact]
    public void SelectWave_ПоГрафуЦепочкаДаётТриВолны()
    {
        var plan = PlanOf(("A", 1), ("B", 1), ("C", 1));
        // After корня — ["plan"] (этап маршрута): граф должен быть ПОЛНЫМ (у каждой
        // под-задачи непустой After), иначе SelectWave включает легаси-ветку по Wave плана
        // (доработка по R-B2). В живом пути Stage.After корневой step-задачи содержит
        // «plan» (TeamWaveServiceTests.StartWave_ШтабНаФиче_SozdaetStepZadachiSSlotamiIKryvaetPlan).
        var graph = new Dictionary<string, IReadOnlyList<string>>
        {
            ["A"] = ["plan"],
            ["B"] = ["A"],
            ["C"] = ["B"],
        };

        var (wave1, first) = TeamWaveService.SelectWave(plan, _ => false, graph);
        wave1.Should().Be(1);
        // Уровень 1 — только A (B, C глубже в графе).
        first.Select(s => s.Id).Should().Equal("A");

        // A роздана, но не Done — B ждёт: зависимость after сильнее порядка карточек.
        plan.Subtasks[0].TaskId = "task-A";
        var (waveBlocked, blocked) = TeamWaveService.SelectWave(plan, _ => false, graph);
        waveBlocked.Should().Be(2);
        blocked.Should().BeEmpty("A не в Done — B не раздаётся");

        // A в Done — B раздаётся.
        var (wave2, second) = TeamWaveService.SelectWave(plan, id => id == "task-A", graph);
        wave2.Should().Be(2);
        second.Select(s => s.Id).Should().Equal("B");
    }

    [Fact]
    public void SelectWave_ПоГрафуНезависимыеВОднуВолну()
    {
        var plan = PlanOf(("A", 1), ("B", 1), ("C", 1));
        // Полный граф: у каждой под-задачи непустой After (["plan"] — этап маршрута),
        // иначе SelectWave ушёл бы в легаси-ветку (доработка по R-B2).
        var graph = new Dictionary<string, IReadOnlyList<string>>
        {
            ["A"] = ["plan"],
            ["B"] = ["plan"],
            ["C"] = ["plan"],
        };

        var (wave, subtasks) = TeamWaveService.SelectWave(plan, _ => false, graph);

        wave.Should().Be(1);
        subtasks.Select(s => s.Id).Should().Equal("A", "B", "C");
    }

    // C1b1 c4: сужение IsAfterGraphComplete — After с ЧУЖИМ id (под-задача другого плана)
    // или чужой ключ графа делают граф неполным: вычисляемая ветка посчитала бы уровни
    // без этой зависимости и раздала волну раньше предшественника.
    [Fact]
    public void IsAfterGraphComplete_ЧужаяAfterФalse()
    {
        var plan = PlanOf(("A", 1), ("B", 1));
        var route = new[] { "plan", "step" };

        var foreign = new Dictionary<string, IReadOnlyList<string>>
        {
            ["A"] = ["plan"],
            ["B"] = ["ghost-step"],
        };
        TeamWaveService.IsAfterGraphComplete(plan, foreign, route).Should().BeFalse(
            "After B ссылается на чужой id — граф неполон, легаси-ветка");

        var clean = new Dictionary<string, IReadOnlyList<string>>
        {
            ["A"] = ["plan"],
            ["B"] = ["A"],
        };
        TeamWaveService.IsAfterGraphComplete(plan, clean, route).Should().BeTrue(
            "After содержит id под-задачи или этап маршрута — граф полон");

        var extraKey = new Dictionary<string, IReadOnlyList<string>>(clean) { ["ghost"] = ["A"] };
        TeamWaveService.IsAfterGraphComplete(plan, extraKey, route).Should().BeFalse(
            "в графе ключ не из под-задач плана — чужая запись");
    }

    // === Слоты локального движка (критерий c2) ===

    [Fact]
    public void SelectWave_СлотыНольНеЗапускаетНичего()
    {
        var plan = PlanOf(("A", 1), ("B", 1), ("C", 1));

        var (wave, subtasks) = TeamWaveService.SelectWave(plan, _ => false, null, 0);

        wave.Should().Be(1);
        subtasks.Should().BeEmpty("Free=0 — волна не режется в запуски, отказ без исключения");
    }

    [Fact]
    public void SelectWave_СлотыДваРежутВолну()
    {
        var plan = PlanOf(("A", 1), ("B", 1), ("C", 1));

        var (wave, subtasks) = TeamWaveService.SelectWave(plan, _ => false, null, 2);

        wave.Should().Be(1);
        subtasks.Should().HaveCount(2, "Free=2 — из трёх под-задач стартуют двое");
    }

    [Fact]
    public void SelectWave_БезСлотовРежетКакРаньше()
    {
        var plan = PlanOf(("A", 1), ("B", 1), ("C", 1));

        var (_, subtasks) = TeamWaveService.SelectWave(plan, _ => false, null, null);

        subtasks.Should().HaveCount(3, "локальных исполнителей нет — нарезки нет");
    }

    // === Теневое сравнение волновой модели УДАЛЕНО в C1c (I5) ===
    // WaveModelDivergences_СовпадениеПусто, WaveModelDivergences_РасхождениеВидноПоВсемПолям
    // и ComputedPlannedWaves_ПоГрафуИПоПлану удалены: хранимых WaveNumber/PlannedWaves/
    // ClosedWave больше нет (I5), сравнивать нечего — TeamWaveService.WaveModelDivergences
    // и ComputedPlannedWaves удалены из main-кода.

    // === Закрытый уровень вычисленной модели (ComputedClosedWave → ComputedClosedLevel, C1c) ===

    [Fact]
    public void ComputedClosedLevel_ВсеDoneЗакрываетУровень()
    {
        var plan = PlanOf(("A", 1), ("B", 1));
        plan.Subtasks[0].TaskId = "tA";
        plan.Subtasks[1].TaskId = "tB";

        TeamWaveService.ComputedClosedLevel(plan, _ => true, null).Should().Be(1);
    }

    [Fact]
    public void ComputedClosedLevel_НезакрытыйНеДаётВолны()
    {
        var plan = PlanOf(("A", 1), ("B", 1));
        plan.Subtasks[0].TaskId = "tA";
        // B не роздана (TaskId null) — уровень 1 не закрыт.

        TeamWaveService.ComputedClosedLevel(plan, _ => true, null).Should().Be(0);
    }

    // C1b3 (дефект 5ebcfcdc, c3): граф стал полным посередине плана — закрытый уровень не
    // уменьшается. План трёх волн, все под-задачи розданы (граф может быть полным), первые
    // две в Done, третья — нет. After у всех = id этапа маршрута «plan» (как в проде:
    // межподзадачных связей нет). Чистый граф без флора номерами Wave плана схлопнул бы все
    // уровни в 1 и дал закрытый уровень 0 (меньше легаси-2); с флором — 2 (не убавился).
    [Fact]
    public void ComputedClosedLevel_ГрафПолонПосередине_УровеньНеУбавляется()
    {
        var plan = PlanOf(("A", 1), ("B", 2), ("C", 3));
        plan.Subtasks[0].TaskId = "tA";
        plan.Subtasks[1].TaskId = "tB";
        plan.Subtasks[2].TaskId = "tC";
        var graph = new Dictionary<string, IReadOnlyList<string>>
        {
            ["A"] = ["plan"],
            ["B"] = ["plan"],
            ["C"] = ["plan"],
        };
        var route = new[] { "plan" };
        // A, B в Done; C роздана, но не в Done — «граф полный посередине плана».
        var isDone = (string id) => id is "tA" or "tB";

        // Легаси-ветка (неполный граф): закрытый уровень 2 (A, B Done, C — нет).
        TeamWaveService.ComputedClosedLevel(plan, isDone, null).Should().Be(2);
        // Полный граф посередине: закрытый уровень не убавился — 2 (флор номерами Wave
        // плана), а не 0 (чистый граф схлопнул бы A, B, C в уровень 1).
        TeamWaveService.ComputedClosedLevel(plan, isDone, graph, route).Should().Be(2);
    }

    // === Стенд: гонка раздачи и проводка слотов ===

    private async Task<(Session Session, List<Persona> Executors)> MakeStabAsync(string name, int executors)
    {
        var dir = Path.Combine(_fx.Dir, name);
        Directory.CreateDirectory(dir);
        var project = _fx.Projects.Create(name, dir, UserId, Username);
        var personas = new List<Persona>();
        for (var i = 0; i < executors; i++)
            personas.Add(_fx.Personas.Create(UserId, $"{name}-exec-{i}", "Backend-разработчик",
                null, null, null, null, PersonaScope.Project, project.Id, null, null, memoryEnabled: false));
        var coordinator = _fx.Personas.Create(UserId, $"{name}-coord", "Тимлид",
            null, null, null, null, PersonaScope.Project, project.Id, null, null, memoryEnabled: false);
        var session = await _fx.Sessions.CreateAsync(project.Id, ClaudeMode.Auto, personaId: coordinator.Id);
        await _fx.Sessions.SetTeamImplementAsync(session.Id, enabled: true,
            coordinatorPersonaId: coordinator.Id, userId: UserId);
        // Включение режима ставит фазу Interview (TeamEnableService) — гард M2 придержал бы
        // волну. C1c (I5): стадии больше нет, гард смотрит на проекцию — сбрасываем фазу в
        // None, проекция даёт Idle, раздача идёт.
        ((ITeamRunState)_fx.Sessions).WithTeamState(session.Id, t =>
        {
            t.Phase = TeamImplementPhase.None;
            return true;
        });
        return (_fx.Sessions.GetById(session.Id)!, personas);
    }

    // Критерий c3: параллельные вызовы раздачи — под per-session локом раздаётся ОДНА волна.
    // Вызовов 8 (не 2) — для надёжного пересечения на потоках пула; мутация «снять лок»
    // (StartWaveAsync без WaitAsync/Release) → дубли задач → красный (замерено: 12 вместо 3).
    [Fact]
    public async Task ДваПараллельныхЗапускаВолны_ОднаРаздача()
    {
        var (session, personas) = await MakeStabAsync("wave-race", 3);
        // Волна 1 — три независимые под-задачи. Каждый вызов получает СВОЙ объект плана:
        // без лока раздачи пересекаются (перечитывание каждого вернуло null — до записи
        // первого) и все раздают волну, плодя дубли. С локом вызовы серилизуются: первый
        // раздаёт и сохраняет план, следующий перечитывает его с розданными TaskId и ждёт.
        var planId = Guid.NewGuid().ToString();
        TeamImplementPlan MakeRacePlan() => new()
        {
            Id = planId,
            Request = "гонка",
            Summary = "гонка",
            Approved = true,
            Subtasks = [.. personas.Select((p, i) => new TeamImplementSubtask
            {
                Title = $"Задача {i}",
                ExecutorPersonaId = p.Id,
                Wave = 1,
            })],
        };

        // Task.Run — каждый вызов на потоке пула (как в StartWave_ПараллельныеРаздачи):
        // WhenAll без Task.Run зовёт первый вызов синхронно до второго, и гонки не возникает.
        var results = await Task.WhenAll(Enumerable.Range(0, 8)
            .Select(_ => Task.Run(() => _fx.Sut.StartWaveAsync(session, MakeRacePlan(), TeamWaveTrigger.UserCommand))));

        var all = results.SelectMany(r => r).ToList();
        all.Select(t => t.Id).Distinct().Should().HaveCount(all.Count, "дублей задач нет");
        all.Should().HaveCount(3, "волна роздана один раз: следующий вызов видит розданные TaskId и ждёт");
    }

    // Проводка слотов (критерий c2 на боевом пути): SlotsFor → Free режет запуски волны.
    [Fact]
    public async Task СлотыЛокальногоДвижкаРежутЗапускиВолны()
    {
        var (session, personas) = await MakeStabAsync("wave-slots", 3);
        var plan = new TeamImplementPlan
        {
            Request = "слоты",
            Summary = "слоты",
            Approved = true,
            Subtasks = [.. personas.Select((p, i) => new TeamImplementSubtask
            {
                Title = $"Задача {i}",
                ExecutorPersonaId = p.Id,
                Wave = 1,
            })],
        };
        // Free=2 (Limit=2, Busy=0): волна из трёх режется в два запуска.
        var roster = new FakeRoster(new LocalEngineSlots(2, 0, 0));
        var sut = new TeamWaveService(_fx.Sessions, _fx.Tasks, _fx.Projects, _fx.Broadcaster,
            NullLogger<TeamWaveService>.Instance, _fx.Personas, roster: roster);

        var created = await sut.StartWaveAsync(session, plan, TeamWaveTrigger.UserCommand);

        created.Should().HaveCount(2, "Free=2 — волна из трёх под-задач стартует вдвоём");
    }

    // Доработка по R-B2 (major M): штаб-фича с планом A(1)→B(2)→C(3). После закрытия A
    // раздача 2 даёт ровно B: граф `after` ещё НЕПОЛНЫЙ (у B и C step-задач нет — пустой
    // After), поэтому вычисляемая ветка SelectWave выключена и работает легаси-ветка по
    // Wave плана. С вычисляемой веткой на неполном графе B и C свалились бы в уровень 1
    // и раздались разом (инвариант: исполнитель следующего уровня не стартует, пока
    // предшественник не Done).
    [Fact]
    public async Task РаздачаПоФиче_НеполныйГрафAfter_ВтораяВолнаТолькоB()
    {
        var (session, personas) = await MakeStabAsync("wave-incomplete-after", 3);
        var epic = _fx.Tasks.Create(session.ProjectId!, UserId, new CreateTaskRequest(
            Title: "Фича штаба", Role: TaskRoles.Feature, SourceSessionId: session.Id,
            CreatedByHuman: false));
        ((ITeamRunState)_fx.Sessions).WithTeamState(session.Id, t => { t.FeatureId = epic.Id; return true; });
        var plan = new TeamImplementPlan
        {
            Request = "цепочка A→B→C",
            Summary = "цепочка A→B→C",
            Approved = true,
            Subtasks =
            [
                new TeamImplementSubtask { Title = "A", ExecutorPersonaId = personas[0].Id, Wave = 1 },
                new TeamImplementSubtask { Title = "B", ExecutorPersonaId = personas[1].Id, Wave = 2 },
                new TeamImplementSubtask { Title = "C", ExecutorPersonaId = personas[2].Id, Wave = 3 },
            ],
        };

        var first = await _fx.Sut.StartWaveAsync(session, plan, TeamWaveTrigger.UserCommand);
        first.Should().HaveCount(1, "волна 1 — под-задача A");
        first[0].Title.Should().Be("A");

        _fx.Tasks.Update(first[0].Id, new UpdateTaskRequest(Status: TaskItemStatus.Done));
        var second = await _fx.Sut.StartWaveAsync(session, plan, TeamWaveTrigger.UserCommand);

        second.Should().HaveCount(1, "волна 2 — ровно B: C ждёт своей волны");
        second[0].Title.Should().Be("B");
        plan.Subtasks[2].TaskId.Should().BeNull("C ещё не роздана");
    }

    // Фейковый реестр локальных исполнителей: слоты задаются конструктором, For/LocalTurnOf
    // в этих тестах не нужны (нарезка идёт только через SlotsFor).
    private sealed class FakeRoster(LocalEngineSlots? slots) : ILocalExecutorRoster
    {
        public IReadOnlyList<LocalExecutor> For(string ownerId, string? projectId) => [];
        public LocalTaskTurn? LocalTurnOf(TaskItem task, string ownerId) => null;
        public LocalEngineSlots? SlotsFor(string ownerId, string? projectId) => slots;
    }
}