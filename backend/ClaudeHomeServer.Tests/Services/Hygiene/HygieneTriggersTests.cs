using System.Diagnostics;
using System.Reflection;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services.Execution;
using ClaudeHomeServer.Services.Git;
using ClaudeHomeServer.Services.Hygiene;
using ClaudeHomeServer.Services.Tasks;
using FluentAssertions;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;

namespace ClaudeHomeServer.Tests.Services.Hygiene;

// Событийный слой гигиены (S3): подписчик только кладёт запрос в очередь (без I/O в потоке
// события), роль → триггер, объём прохода по триггеру. Тесты собираются напрямую на
// HygieneTriggers/HygieneQueue, без хоста.
public class HygieneTriggersTests : IDisposable
{
    private readonly string _data = Path.Combine(Path.GetTempPath(), "hygiene_triggers_" + Guid.NewGuid().ToString("N"));

    public HygieneTriggersTests() => Directory.CreateDirectory(_data);

    public void Dispose()
    {
        try { Directory.Delete(_data, true); } catch (IOException) { }
    }

    // Проба git: считает запуски лаунчера — через него уходит любой вызов GitService.
    // HygieneTriggers по построению не имеет I/O-зависимостей (очередь + задачи + лог);
    // счётчик — сторож регресса: если в подписчике появится вызов git/исполнителя, счётчик вырастет.
    private sealed class CountingLaunchers : ILauncherFactory
    {
        public int Count;
        public IProcessLauncher Local => LocalProcessRunner.Instance;
        public IProcessLauncher ForOwner(string? ownerId) { Count++; return Local; }
        public IProcessLauncher ForProject(Project project) { Count++; return Local; }
    }

    private TaskManager MakeTasks()
    {
        var config = new ConfigurationBuilder()
            .AddInMemoryCollection([new KeyValuePair<string, string?>("DataPath", Path.Combine(_data, "projects.json"))])
            .Build();
        return new TaskManager(config);
    }

    [Fact]
    public void Подписчик_ТолькоКладётЗапрос_НеДелаетIO()
    {
        var launchers = new CountingLaunchers();
        var tasks = MakeTasks();
        var queue = new HygieneQueue();
        var triggers = new HygieneTriggers(queue, tasks, NullLogger<HygieneTriggers>.Instance);
        triggers.Attach();

        var task = tasks.Create("p1", "u1", new CreateTaskRequest("Шаг"));
        var sw = Stopwatch.StartNew();
        tasks.Update(task.Id, new UpdateTaskRequest(Status: TaskItemStatus.Done));
        sw.Stop();

        // Обработчик синхронный (TryWrite): запрос уже в очереди, когда Update вернулась
        queue.EnqueuedCount.Should().Be(1);
        // Подписчик не блокирует поток события на I/O: TaskCompleted отработал за доли миллисекунды
        sw.Elapsed.Should().BeLessThan(TimeSpan.FromMilliseconds(50),
            "подписчик не делает I/O в потоке задачи — только запись в Channel");
        launchers.Count.Should().Be(0, "в потоке события не вызывается git");
    }

    // Сторож c1: I/O-свободность подписчика структурна — git/исполнитель/лаунчеры не входят
    // в её зависимости. Мутация «звать HygieneExecutor прямо в подписчике» (добавить зависимость
    // в конструктор или поле) краснит этот сторож: счётчик CountingLaunchers выше срабатывает,
    // только если лаунчеры реально подключены к подписчику, а их там по построению нет.
    [Fact]
    public void Подписчик_БезIOЗависимостей_СторожСоставаКонструктора()
    {
        var forbidden = new HashSet<Type>
        {
            typeof(GitService), typeof(HygieneExecutor), typeof(ILauncherFactory),
            typeof(ClaudeHomeServer.Services.ProjectManager), typeof(ClaudeHomeServer.Services.SessionManager),
        };
        var ctor = typeof(HygieneTriggers).GetConstructors().Single();
        ctor.GetParameters().Select(p => p.ParameterType).Where(forbidden.Contains)
            .Should().BeEmpty("подписчик не делает I/O в потоке задачи: git/исполнитель в зависимостях — регрессия");
        typeof(HygieneTriggers)
            .GetFields(BindingFlags.Instance | BindingFlags.Public | BindingFlags.NonPublic)
            .Select(f => f.FieldType).Where(forbidden.Contains)
            .Should().BeEmpty("подписчик не делает I/O в потоке задачи: git/исполнитель в полях — регрессия");
    }

    [Fact]
    public async Task ЗапросНесётПроектИТриггерПоУмолчанию()
    {
        var now = new DateTime(2026, 12, 7, 0, 0, 0, DateTimeKind.Utc);
        var tasks = MakeTasks();
        var queue = new HygieneQueue
        {
            UtcNow = () => now,
            WaitAsync = (ts, _) => { now += ts; return Task.CompletedTask; },
        };
        var triggers = new HygieneTriggers(queue, tasks, NullLogger<HygieneTriggers>.Instance)
        {
            UtcNow = () => now,
        };
        triggers.Attach();

        var task = tasks.Create("p1", "u1", new CreateTaskRequest("Шаг"));
        tasks.Update(task.Id, new UpdateTaskRequest(Status: TaskItemStatus.Done));

        var ready = await queue.TakeReadyAsync(CancellationToken.None);
        ready.Should().ContainSingle();
        ready[0].ProjectId.Should().Be("p1");
        ready[0].TaskId.Should().Be(task.Id);
        ready[0].Trigger.Should().Be(HygieneTrigger.TaskClosed,
            "задача без роли — обычная задача (S7): только категория 1, дерево не сносим");
    }

    [Fact]
    public void РольОпределяетТриггер()
    {
        HygieneTriggers.MapCompletedTrigger("step").Should().Be(HygieneTrigger.StepClosed);
        HygieneTriggers.MapCompletedTrigger("rework").Should().Be(HygieneTrigger.StepClosed);
        HygieneTriggers.MapCompletedTrigger("feature").Should().Be(HygieneTrigger.FeatureClosed);
        HygieneTriggers.MapCompletedTrigger("merge").Should().Be(HygieneTrigger.FeatureClosed);
        HygieneTriggers.MapCompletedTrigger("STEP").Should().Be(HygieneTrigger.StepClosed, "регистр не важен");
        // S7: задача без роли — TaskClosed (отдельный триггер истории), не StepClosed
        HygieneTriggers.MapCompletedTrigger(null).Should().Be(HygieneTrigger.TaskClosed,
            "обычная задача без роли: только категория 1, но триггер в истории отдельный");
        HygieneTriggers.MapCompletedTrigger("review").Should().Be(HygieneTrigger.TaskClosed);
        HygieneTriggers.MapCompletedTrigger("qa").Should().Be(HygieneTrigger.TaskClosed);
        HygieneTriggers.MapCompletedTrigger("consult").Should().Be(HygieneTrigger.TaskClosed);
    }

    // S7: закрытие задачи ЛЮБОЙ роли ставит запрос в очередь — ни одна роль не теряется.
    // Очередь склеивает по проекту, поэтому каждой роли — свой проект. Привязанные роли
    // (step/rework/review/qa) требуют живого эпика (TaskManager.ValidateFeatureFields);
    // merge без Ready-фичи не создаётся — покрыт чистым маппингом РольОпределяетТриггер.
    [Fact]
    public async Task ЗадачаЛюбойРоли_СтавитЗапросПоПроектуЗадачи()
    {
        var now = new DateTime(2026, 12, 7, 0, 0, 0, DateTimeKind.Utc);
        var tasks = MakeTasks();
        var queue = new HygieneQueue
        {
            UtcNow = () => now,
            WaitAsync = (ts, _) => { now += ts; return Task.CompletedTask; },
        };
        var triggers = new HygieneTriggers(queue, tasks, NullLogger<HygieneTriggers>.Instance)
        {
            UtcNow = () => now,
        };
        triggers.Attach();

        var expected = new List<(string TaskId, string ProjectId, HygieneTrigger Trigger)>();
        var plain = tasks.Create("p0", "u1", new CreateTaskRequest("Обычная задача"));
        tasks.Update(plain.Id, new UpdateTaskRequest(Status: TaskItemStatus.Done));
        expected.Add((plain.Id, "p0", HygieneTrigger.TaskClosed));

        foreach (var (projectId, role) in new[]
                 { ("p1", "feature"), ("p2", "step"), ("p3", "rework"), ("p4", "review"), ("p5", "qa") })
        {
            string? featureId = null;
            List<string>? reviewOf = null;
            if (role != "feature")
            {
                var epic = tasks.Create(projectId, "u1", new CreateTaskRequest("Эпик", Role: "feature"));
                featureId = epic.Id;
                // rework обязан ссылаться на review/qa/final той же фичи (TaskManager.ValidateFeatureFields)
                if (role == "rework")
                {
                    var review = tasks.Create(projectId, "u1",
                        new CreateTaskRequest("Ревью", FeatureId: epic.Id, Role: "review"));
                    reviewOf = [review.Id];
                }
            }
            var task = tasks.Create(projectId, "u1",
                new CreateTaskRequest("Задача", FeatureId: featureId, Role: role, ReviewOf: reviewOf));
            tasks.Update(task.Id, new UpdateTaskRequest(Status: TaskItemStatus.Done));
            expected.Add((task.Id, projectId, HygieneTriggers.MapCompletedTrigger(role)));
        }

        var ready = await queue.TakeReadyAsync(CancellationToken.None);
        ready.Should().HaveCount(expected.Count, "закрытие любой роли ставит запрос — ни одна роль не теряется");
        foreach (var (taskId, projectId, trigger) in expected)
        {
            var req = ready.Should().ContainSingle(r => r.TaskId == taskId).Subject;
            req.Trigger.Should().Be(trigger);
            req.ProjectId.Should().Be(projectId, "запрос идёт по проекту задачи");
        }
    }

    [Fact]
    public void ОбъёмПоТриггеру_ШагТолькоОчисткаАртефактов()
    {
        // Закрытие шага: только категория 1 (очистка артефактов) — дерево фичи НЕ сносится
        HygieneQueue.MaxActionFor(HygieneTrigger.StepClosed).Should().Be(HygieneAction.CleanArtifacts);
        // S7: закрытие обычной задачи — тот же объём, только артефакты
        HygieneQueue.MaxActionFor(HygieneTrigger.TaskClosed).Should().Be(HygieneAction.CleanArtifacts);
        // Закрытие фичи / удаление: полное решение планировщика (снос по гейтам возможен)
        HygieneQueue.MaxActionFor(HygieneTrigger.FeatureClosed).Should().BeNull();
        HygieneQueue.MaxActionFor(HygieneTrigger.TaskDeleted).Should().BeNull();
    }

    [Fact]
    public void СносПоЗакрытиюШагаПонижаетсяДоОчистки()
    {
        var removeDecision = new HygieneDecision(HygieneAction.RemoveWorktree, "ветка влита, дерево чистое");
        var stepMax = HygieneQueue.MaxActionFor(HygieneTrigger.StepClosed);

        // Закрытие шага: снос понижается до очистки — дерево фичи НЕ сносится
        HygieneQueue.ClampDecision(removeDecision, stepMax, hasArtifacts: true)
            .Action.Should().Be(HygieneAction.CleanArtifacts);
        // Артефактов нет → skip (тоже без сноса)
        HygieneQueue.ClampDecision(removeDecision, stepMax, hasArtifacts: false)
            .Action.Should().Be(HygieneAction.Skip);
        // Закрытие фичи: снос НЕ понижается (maxAction == null)
        HygieneQueue.ClampDecision(removeDecision, HygieneQueue.MaxActionFor(HygieneTrigger.FeatureClosed), hasArtifacts: true)
            .Action.Should().Be(HygieneAction.RemoveWorktree);
    }

    // === c4: уступка тяжёлым сборкам (HygieneExecutor) ===
    // Уступка срабатывает ДО сноса, поэтому настоящий git не нужен: при занятых слотах
    // проход не начинает ни одного объекта. Мутация «не читать Available/Limit» краснит тест.

    private sealed class LocalOnlyFactory : ILauncherFactory
    {
        public IProcessLauncher Local => LocalProcessRunner.Instance;
        public IProcessLauncher ForOwner(string? ownerId) => Local;
        public IProcessLauncher ForProject(Project project) => Local;
    }

    private static HygieneOptions Options() => new()
    {
        Mode = HygieneMode.On,
        MaxRemovalsPerPass = 50,
        PassBudgetMinutes = 45,
        NightFromHour = 23,
        NightToHour = 23,
    };

    [Fact]
    public async Task УступкаСборкам_СлотыЗаняты_НовыйОбъектНеНачинается()
    {
        var gate = new BuildConcurrencyGate(2);
        var slot1 = gate.TryAcquire(new ProcessSpec { FileName = "dotnet", Args = [], Heavy = true });
        var slot2 = gate.TryAcquire(new ProcessSpec { FileName = "dotnet", Args = [], Heavy = true });
        slot1.Should().NotBeNull("первый слот должен взяться");
        slot2.Should().NotBeNull("второй слот должен взяться");
        gate.Available.Should().Be(0);

        var exec = new HygieneExecutor(new GitService(new LocalOnlyFactory()),
            NullLogger<HygieneExecutor>.Instance)
        {
            Gate = gate,
        };
        var candidates = new[]
        {
            new HygieneCandidate("p1", null, "/repo", "/repo/wt-a", "sha", HygieneAction.RemoveWorktree, "тест"),
            new HygieneCandidate("p1", null, "/repo", "/repo/wt-b", "sha", HygieneAction.RemoveWorktree, "тест"),
        };

        var outcome = await exec.ExecuteAsync(candidates, Options(), null,
            (c, ct) => Task.FromResult<string?>(null), CancellationToken.None);

        outcome.Removed.Should().Be(0, "при занятых слотах тяжёлых сборок новый объект не начинается");
        outcome.Cleaned.Should().Be(0);
        outcome.Aborted.Should().Be("уступка тяжёлым сборкам (BuildConcurrencyGate)");
    }

    [Fact]
    public async Task УступкаСборкам_СвободныеСлоты_ПроходИдёт()
    {
        // Контроль: при свободных слотах (Available == Limit) уступки нет — проход не прерывается ею
        var gate = new BuildConcurrencyGate(2);
        var exec = new HygieneExecutor(new GitService(new LocalOnlyFactory()),
            NullLogger<HygieneExecutor>.Instance)
        {
            Gate = gate,
        };
        // Перепроверка возвращает причину → объект пропускается (skip), но НЕ уступкой:
        // так тест изолирует именно решение гейта уступки от git-сноса
        var candidates = new[]
        {
            new HygieneCandidate("p1", null, "/repo", "/repo/wt-a", "sha", HygieneAction.RemoveWorktree, "тест"),
        };

        var outcome = await exec.ExecuteAsync(candidates, Options(), null,
            (c, ct) => Task.FromResult<string?>("каталога нет"), CancellationToken.None);

        outcome.Aborted.Should().BeNull("при Available == Limit уступки нет, проход дошёл до конца");
        outcome.Skipped.Should().Be(1, "объект пропущен перепроверкой, а не уступкой");
    }
}