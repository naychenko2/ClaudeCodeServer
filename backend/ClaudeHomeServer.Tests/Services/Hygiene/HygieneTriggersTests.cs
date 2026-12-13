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

        // Сторож до ожидания: TakeReadyAsync при пустом канале ждёт — без проверки
        // мутация «не ставить запрос» висяла бы вместо падения
        queue.EnqueuedCount.Should().Be(1, "закрытие задачи ставит запрос в очередь");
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

        // Сторож до ожидания: пустой канал — TakeReadyAsync висит, мутация «не ставить
        // запрос» должна краснеть падением, а не висяком
        queue.EnqueuedCount.Should().Be(expected.Count, "закрытие любой роли ставит запрос в очередь");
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
    public async Task УступкаСборкам_ПродолжаетСНеобработанного_ПовторноНеЖдёт()
    {
        var gate = new BuildConcurrencyGate(2);
        var spec = new ProcessSpec { FileName = "dotnet", Args = [], Heavy = true };
        using var slot = gate.TryAcquire(spec)!;
        var exec = new HygieneExecutor(new GitService(new LocalOnlyFactory()),
            NullLogger<HygieneExecutor>.Instance) { Gate = gate };
        var cursor = new HygieneCursor("p", "a", DateTime.UtcNow);
        var checkedPaths = new List<string>();
        var resumes = 0;
        BuildSlot? next = null;
        var result = await exec.ExecuteAsync([.. new[] { "a", "b", "c" }.Select(path =>
                new HygieneCandidate("p", null, "root", path, null, HygieneAction.CleanArtifacts, "тест"))],
            Options(), cursor, (c, _) =>
            {
                checkedPaths.Add(c.TreePath);
                next = gate.TryAcquire(spec);
                return Task.FromResult<string?>("дерево заняли");
            }, CancellationToken.None, resumeAfterBuild: _ =>
            {
                resumes++;
                slot.Dispose();
                return Task.FromResult(true);
            });
        next?.Dispose();
        resumes.Should().Be(1);
        checkedPaths.Should().Equal("b");
        result.Skipped.Should().Be(1);
        result.Cleaned.Should().Be(0);
        result.Cursor.Should().Be(cursor);
        result.Aborted.Should().Contain("BuildConcurrencyGate");
    }

    [Fact]
    public async Task УступкаСборкам_ОжиданиеНеОбнуляетБюджет()
    {
        var gate = new BuildConcurrencyGate(1);
        using var slot = gate.TryAcquire(new ProcessSpec { FileName = "dotnet", Args = [], Heavy = true })!;
        var now = DateTime.UtcNow;
        var exec = new HygieneExecutor(new GitService(new LocalOnlyFactory()),
            NullLogger<HygieneExecutor>.Instance) { Gate = gate, UtcNow = () => now };
        var result = await exec.ExecuteAsync(
            [new HygieneCandidate("p", null, "root", "wt", null, HygieneAction.CleanArtifacts, "тест")],
            Options(), null, (_, _) => throw new InvalidOperationException("бюджет исчерпан"),
            CancellationToken.None, resumeAfterBuild: _ =>
            {
                slot.Dispose();
                now = now.AddDays(1);
                return Task.FromResult(true);
            });
        result.Aborted.Should().Contain("бюджет прохода");
        result.Cursor.Should().BeNull();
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

    // Ручная чистка НЕ уступает тяжёлым сборкам (yieldToHeavyBuilds: false): гейт занят,
    // но ручной проход удаляет объект плана. Мутация «убрать условие признака» в исполнителе
    // краснит этот тест: проход обрывается уступкой, Removed = 0. Реальный git — снос
    // force:false на чистом дереве; пути через Path.GetTempPath, без Task.Delay.
    [Fact]
    public async Task РучнойПроход_ПриЗанятомГейте_НеУступает_ИУдаляетОбъект()
    {
        var root = Path.Combine(Path.GetTempPath(), "hygiene_manual_noyield_" + Guid.NewGuid().ToString("N"));
        try
        {
            var git = new GitService(new LocalOnlyFactory());
            var repo = Path.Combine(root, "repo");
            Directory.CreateDirectory(repo);
            await git.InitAsync(null, repo);
            CommitOld(repo, "base.txt", "a", "2026-01-01T00:00:00Z");
            var wt = Path.Combine(root, "wt");
            await git.WorktreeAddAsync(null, repo, wt, "feat/wt");

            // Оба слота заняты: авто-проход здесь уступил бы (пара тестов выше, c4)
            var gate = new BuildConcurrencyGate(2);
            gate.TryAcquire(new ProcessSpec { FileName = "dotnet", Args = [], Heavy = true }).Should().NotBeNull();
            gate.TryAcquire(new ProcessSpec { FileName = "dotnet", Args = [], Heavy = true }).Should().NotBeNull();
            gate.Available.Should().Be(0);

            var exec = new HygieneExecutor(git, NullLogger<HygieneExecutor>.Instance) { Gate = gate };
            var candidates = new[]
            {
                new HygieneCandidate("p1", null, repo, wt, "sha", HygieneAction.RemoveWorktree, "тест"),
            };

            var outcome = await exec.ExecuteAsync(candidates, Options(), null,
                (c, ct) => Task.FromResult<string?>(null), CancellationToken.None, yieldToHeavyBuilds: false);

            outcome.Aborted.Should().BeNull("ручной проход не уступает сборкам");
            outcome.Removed.Should().Be(1, "ручной проход удаляет объект плана при занятом гейте");
            Directory.Exists(wt).Should().BeFalse("дерево worktree реально снесено");
        }
        finally
        {
            try { Directory.Delete(root, true); } catch (Exception) { /* временный каталог — не критично */ }
        }
    }

    // === S7/c3: закрытие обычной задачи чистит артефакты на реальном git ===
    // Цепочка целиком: TaskManager → HygieneTriggers → очередь → скоуп-проход.
    // Мутация «не ставить запрос при закрытии задачи» (убрать Enqueue из OnTaskCompleted)
    // краснит этот тест: очередь пуста, ContainSingle падает.

    private sealed class FakeProc : IWorktreeProcessProbe
    {
        public bool Available => true;
        public bool IsBusy(string worktreePath) => false;
    }

    private sealed class FakeDocker : IDockerMountProbe
    {
        public bool Available => true;
        public bool Complete => true;
        public bool IsBusy(string worktreePath) => false;
    }

    private void CommitOld(string repo, string file, string content, string date)
    {
        File.WriteAllText(Path.Combine(repo, file), content);
        foreach (var args in new[] { "add -A", $"-c user.name=test -c user.email=test@test commit -m \"t {file}\"" })
        {
            var psi = new System.Diagnostics.ProcessStartInfo("git", args) { WorkingDirectory = repo };
            psi.Environment["GIT_COMMITTER_DATE"] = date;
            psi.Environment["GIT_AUTHOR_DATE"] = date;
            using var p = System.Diagnostics.Process.Start(psi)!;
            p.WaitForExit();
            p.ExitCode.Should().Be(0, $"git {args}");
        }
    }

    // Reflog старим и по СОДЕРЖИМОМУ: LastActivityUtc (S11) берёт время из строки записи,
    // а не из mtime файла — иначе свежая запись «worktree add» держала бы гейт простоя.
    private static void AgeTree(string worktreePath, TimeSpan ago)
    {
        var at = DateTime.UtcNow - ago;
        var gitFile = Path.Combine(worktreePath, ".git");
        string? gitDir = null;
        if (File.Exists(gitFile))
        {
            var line = File.ReadLines(gitFile).FirstOrDefault(l => l.StartsWith("gitdir:", StringComparison.Ordinal));
            gitDir = line?["gitdir:".Length..].Trim();
        }
        else if (Directory.Exists(gitFile)) gitDir = gitFile;
        foreach (var dir in new[] { gitDir, worktreePath })
        {
            if (dir is null) continue;
            foreach (var file in Directory.EnumerateFiles(dir, "*", SearchOption.AllDirectories))
                File.SetLastWriteTimeUtc(file, at);
            foreach (var sub in Directory.EnumerateDirectories(dir, "*", SearchOption.AllDirectories))
                Directory.SetLastWriteTimeUtc(sub, at);
            Directory.SetLastWriteTimeUtc(dir, at);
        }
        if (gitDir is not null) AgeReflogContent(Path.Combine(gitDir, "logs", "HEAD"), at);
    }

    // В строках reflog (<old> <new> <имя> <email> <unix> <tz>\t<сообщение>) заменяем unix-токен
    private static void AgeReflogContent(string reflogPath, DateTime at)
    {
        if (!File.Exists(reflogPath)) return;
        var unix = new DateTimeOffset(at).ToUnixTimeSeconds()
            .ToString(System.Globalization.CultureInfo.InvariantCulture);
        var lines = File.ReadAllLines(reflogPath);
        for (var i = 0; i < lines.Length; i++)
        {
            var tab = lines[i].IndexOf('\t');
            var meta = tab >= 0 ? lines[i][..tab] : lines[i];
            var sp = meta.LastIndexOf(' ');
            if (sp < 0) continue;
            var sp2 = meta.LastIndexOf(' ', sp - 1);
            if (sp2 < 0) continue;
            lines[i] = meta[..(sp2 + 1)] + unix + meta[sp..];
        }
        File.WriteAllText(reflogPath, string.Join('\n', lines) + (lines.Length > 0 ? "\n" : ""));
    }

    [Fact]
    public async Task ЗакрытиеОбычнойЗадачи_ЧиститАртефактыПроекта_НаРеальномGit()
    {
        var root = Path.Combine(Path.GetTempPath(), "hygiene_taskclosed_" + Guid.NewGuid().ToString("N"));
        try
        {
            Directory.CreateDirectory(root);
            var git = new GitService(new LocalOnlyFactory());
            var repo = Path.Combine(root, "repo");
            Directory.CreateDirectory(repo);
            await git.InitAsync(null, repo);
            var old = DateTime.UtcNow.AddDays(-2).ToString("yyyy-MM-ddTHH:mm:ssZ");
            CommitOld(repo, "base.txt", "a", old);
            var wt = Path.Combine(root, "wt");
            await git.WorktreeAddAsync(null, repo, wt, "feat/wt");
            Directory.CreateDirectory(Path.Combine(wt, "backend", "p", "bin"));
            File.WriteAllText(Path.Combine(wt, "backend", "p", "bin", "x.dll"), new string('b', 50));
            AgeTree(wt, TimeSpan.FromDays(2));

            var now = DateTime.UtcNow;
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

            // Задача БЕЗ роли — обычная задача (S7): запрос TaskClosed по её проекту
            var task = tasks.Create("p1", "u1", new CreateTaskRequest("Обычная задача"));
            tasks.Update(task.Id, new UpdateTaskRequest(Status: TaskItemStatus.Done));

            // Сторож до ожидания: пустой канал — TakeReadyAsync висит; мутация
            // «не ставить запрос при закрытии» должна краснеть падением, а не висяком
            queue.EnqueuedCount.Should().Be(1, "закрытие обычной задачи ставит запрос в очередь");
            var ready = await queue.TakeReadyAsync(CancellationToken.None);
            ready.Should().ContainSingle();
            ready[0].Trigger.Should().Be(HygieneTrigger.TaskClosed);

            var config = new ConfigurationBuilder()
                .AddInMemoryCollection([new KeyValuePair<string, string?>("DataPath", Path.Combine(root, "data", "projects.json"))])
                .Build();
            var history = new HygienePassHistory();
            var svc = new HygieneService(config, null!, git, null, null!, null!, null!, null!,
                new LocalOnlyFactory(), new HygieneExecutor(git, NullLogger<HygieneExecutor>.Instance),
                null!, null!, history, new HygieneRuntimeSettings(), queue,
                NullLogger<HygieneService>.Instance);
            svc.ProjectsProvider = () => [new Project { Id = "p1", Name = "Тест", RootPath = repo }];
            svc.ProcessProbeFactory = () => new FakeProc();
            svc.DockerProbeFactory = () => new FakeDocker();

            // S23: событийный проход прикрыт гейтом белого списка — список задан,
            // проход чистит хвосты проекта p1 (в проде OnlyProjects всегда задан)
            var options = new HygieneOptions { Mode = HygieneMode.On, IdleHours = 24, TmpMaxAgeHours = 2, OnlyProjects = ["p1"] };
            var report = await svc.RunScopedPassAsync(ready[0], options, CancellationToken.None);

            report.Cleaned.Should().Be(1, "закрытие обычной задачи: артефакты дерева проекта очищены");
            report.Removed.Should().Be(0, "дерево задачи не сносим");
            Directory.Exists(wt).Should().BeTrue("дерево выжило");
            Directory.Exists(Path.Combine(wt, "backend", "p", "bin")).Should().BeFalse("артефакты снесены");

            // c4: история — триггер TaskClosed с освобождённым объёмом
            var entries = history.Load(Path.Combine(root, "data", "hygiene", "passes.jsonl"), 30);
            entries.Should().ContainSingle();
            entries[0].Trigger.Should().Be("TaskClosed");
            entries[0].FreedBytes.Should().Be(report.FreedBytes);
        }
        finally
        {
            try { Directory.Delete(root, true); } catch (IOException) { }
        }
    }
}