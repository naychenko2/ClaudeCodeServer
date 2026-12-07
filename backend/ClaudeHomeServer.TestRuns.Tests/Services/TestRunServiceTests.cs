using System.Collections.Concurrent;
using System.Diagnostics;
using System.Text.Json;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services.Execution;
using ClaudeHomeServer.Services.TestRuns;
using FluentAssertions;

namespace ClaudeHomeServer.Tests.Services.TestRuns;

/// <summary>
/// Движок run_tests: конвейер build → --list-tests → test, гейт тяжёлых сборок на весь
/// конвейер, свой TurnId на каждый процесс, отмена и потолок с гашением дерева через
/// launcher.Kill, блокировка «одно дерево — один прогон», прогресс и итог. Процессы подменяет
/// лаунчер-заглушка: по фазе он печатает настоящий вывод dotnet из фикстуры (или спит), в
/// фазе прогона кладёт фикстурные TRX в папку результатов, а Kill отмечает событие — тест
/// ждёт именно его, без Task.Delay.
/// </summary>
public class TestRunServiceTests : IDisposable
{
    private static readonly TimeSpan Wait = TimeSpan.FromSeconds(20);

    private readonly string _root;
    private readonly List<Process> _processes = [];

    public TestRunServiceTests()
    {
        _root = Path.Combine(Path.GetTempPath(), "ccs-testruns-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(_root);
    }

    public void Dispose()
    {
        lock (_processes)
            foreach (var p in _processes)
            {
                try { if (!p.HasExited) p.Kill(entireProcessTree: true); } catch { /* уже мёртв */ }
                p.Dispose();
            }
        try { Directory.Delete(_root, recursive: true); } catch { /* занят */ }
        GC.SuppressFinalize(this);
    }

    internal static string Fixture(string name) =>
        Path.Combine(AppContext.BaseDirectory, "Services", "TestRuns", "Fixtures", name);

    // Что делает процесс фазы: печатает файл и выходит с кодом, спит или падает на старте
    private sealed record Script(string? Output = null, int Exit = 0, bool Sleep = false, bool Throw = false);

    private static Script Ok(string? output = null) => new(output);

    private static TestRunPhase PhaseOf(ProcessSpec spec) =>
        spec.Args[0] == "build" ? TestRunPhase.Build
        : spec.Args.Contains("--list-tests") || (spec.Args.Count > 1 && spec.Args[1] == "list") ? TestRunPhase.List
        : TestRunPhase.Test;

    private sealed class FakeLauncher(List<Process> processes, Func<TestRunPhase, Script> plan,
        params string[] trxToCopy) : IProcessLauncher, ILauncherFactory
    {
        // JSON-отчёт vitest/Playwright, который «процесс» кладёт туда, куда ему велели
        public string? JsonReport { get; init; }

        public TaskCompletionSource<ProcessSpec> SleepStarted { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public TaskCompletionSource<string?> Killed { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public ConcurrentQueue<ProcessSpec> Specs { get; } = new();
        // Порядок стартов и гашений: «чужая сборка — после гашения прогона» без окон ожидания.
        // Тест передаёт свою очередь, чтобы OnStart и Kill писали в одну и ту же
        public ConcurrentQueue<string> Events { get; init; } = new();
        public int Starts => Specs.Count;

        public bool IsSandboxed => false;
        public bool TargetIsWindows => OperatingSystem.IsWindows();
        public IPathMapper Paths => IdentityPathMapper.Instance;
        public string ClaudeCliCommand => "claude";
        public string HostTempDir => Path.GetTempPath();
        public string? McpApiUrlOverride => null;

        public IProcessLauncher Local => this;
        public IProcessLauncher ForOwner(string? ownerId) => this;
        public IProcessLauncher ForProject(Project project) => this;

        // Снимок на старте процесса (например, свободные слоты гейта во время фазы)
        public Action<ProcessSpec>? OnStart { get; init; }

        // Сбой Start для конкретного spec (например, только полосы H по её фильтру)
        public Func<ProcessSpec, bool>? ThrowOn { get; init; }

        // План по spec (различает полосы по фильтрам); null — план по фазе
        public Func<ProcessSpec, Script>? PlanBySpec { get; init; }

        public Process Start(ProcessSpec spec)
        {
            Specs.Enqueue(spec);
            OnStart?.Invoke(spec);
            if (ThrowOn?.Invoke(spec) == true) throw new InvalidOperationException("dotnet не найден");
            var phase = PhaseOf(spec);
            var script = PlanBySpec?.Invoke(spec) ?? plan(phase);
            if (script.Throw) throw new InvalidOperationException("dotnet не найден");
            if (phase == TestRunPhase.Test && trxToCopy.Length > 0)
            {
                // Как настоящий dotnet test: TRX в --results-directory относительно cwd.
                // Имя с номером процесса: полосы и шарды пишут одновременно в один каталог,
                // одно имя перезаписывалось бы (у настоящего dotnet — таймстамп в имени)
                var results = Path.Combine(spec.WorkingDirectory!, spec.Args[spec.Args.ToList().IndexOf("--results-directory") + 1]);
                Directory.CreateDirectory(results);
                var index = Specs.Count;
                foreach (var trx in trxToCopy) File.Copy(Fixture(trx), Path.Combine(results, $"results-{index}_{trx}"));
            }
            if (phase == TestRunPhase.Test && JsonReport is { } report)
            {
                // vitest — --outputFile.json=, Playwright — PLAYWRIGHT_JSON_OUTPUT_NAME; оба относительно cwd
                var target = spec.Args.FirstOrDefault(a => a.StartsWith("--outputFile.json=", StringComparison.Ordinal))?
                    .Split('=', 2)[1] ?? spec.Env!["PLAYWRIGHT_JSON_OUTPUT_NAME"];
                File.Copy(Fixture(report), Path.Combine(spec.WorkingDirectory!, target));
            }
            var win = OperatingSystem.IsWindows();
            var command = script.Sleep
                ? (win ? "ping -n 120 127.0.0.1 >nul" : "sleep 120")
                : script.Output is { } file
                    ? (win ? $"type {Fixture(file)} & exit {script.Exit}" : $"cat '{Fixture(file)}'; exit {script.Exit}")
                    : (win ? $"echo tail-marker-line& exit {script.Exit}" : $"echo tail-marker-line; exit {script.Exit}");
            var process = LocalProcessRunner.Instance.Start(new ProcessSpec
            {
                FileName = win ? "cmd.exe" : "/bin/sh",
                Args = win ? ["/c", command] : ["-c", command],
                WorkingDirectory = spec.WorkingDirectory,
                StdioEncoding = spec.StdioEncoding,
                RedirectStdin = false,
                Track = false,
            });
            lock (processes) processes.Add(process);
            if (script.Sleep) SleepStarted.TrySetResult(spec);
            return process;
        }

        public void Kill(Process process, string? turnId = null)
        {
            Events.Enqueue("kill");
            try { process.Kill(entireProcessTree: true); } catch { /* уже мёртв */ }
            Killed.TrySetResult(turnId);
        }

        public int EstimateCommandLineLength(ProcessSpec spec) => 0;
    }

    // Настоящий прогон из фикстур: сборка ок, 7 тестов в двух сборках, один упал, один пропущен
    private FakeLauncher RealRun(int testExit = 1) => new(_processes, phase => phase switch
    {
        TestRunPhase.Build => Ok(),
        TestRunPhase.List => Ok("list-tests.txt"),
        _ => new Script("console-normal.txt", testExit),
    }, "results-failed.trx", "results-passed.trx");

    private Project NewProject() => new() { Id = "p1", OwnerId = "u1", Name = "Тесты", RootPath = _root };

    private TestRunRequest Request(string? filter = null, bool noBuild = false, string? target = "backend/App.Tests") =>
        new(NewProject(), _root, "sess-1", Target: target, Filter: filter, NoBuild: noBuild);

    // Тихая машина: тесты не зависят от настоящей нагрузки (/proc) хоста, где их гоняют
    private static readonly MachineSnapshot Quiet = new(24, 2.0, 31 * AdaptiveShards.GiB);

    private static TestRunService Service(FakeLauncher launcher, BuildConcurrencyGate gate, int ceilingSeconds = 540,
        TimeSpan? progressInterval = null) =>
        new(launcher, new TestRunsOptions { CeilingSeconds = ceilingSeconds }, gate, exitGrace: TimeSpan.FromSeconds(5),
            progressInterval ?? TimeSpan.Zero, machine: () => Quiet);

    private sealed class ProgressLog
    {
        private readonly ConcurrentQueue<TestRunProgress> _items = new();
        public Action<TestRunProgress> Sink => _items.Enqueue;
        public IReadOnlyList<TestRunProgress> Items => [.. _items];
    }

    [Fact]
    public async Task Конвейер_СборкаПодсчётПрогон_ИтогИзTrx()
    {
        var launcher = RealRun();
        var gate = new BuildConcurrencyGate(1);
        var service = Service(launcher, gate);
        var progress = new ProgressLog();

        var result = await service.RunDotnetAsync(Request(), progress.Sink, CancellationToken.None).WaitAsync(Wait);

        launcher.Specs.Select(PhaseOf).Should().Equal(TestRunPhase.Build, TestRunPhase.List, TestRunPhase.Test);
        launcher.Specs.Select(s => s.TurnId).Should().OnlyHaveUniqueItems("свой TurnId на каждый процесс")
            .And.AllSatisfy(id => id.Should().HaveLength(12));
        launcher.Specs.Should().AllSatisfy(s => s.Heavy.Should().BeTrue());
        gate.Available.Should().Be(1, "слот освобождается по концу конвейера");

        result.Phase.Should().Be(TestRunPhase.Test);
        result.ExitCode.Should().Be(1);
        result.Total.Should().Be(7, "две сборки в --list-tests: 5 + 2");
        result.Counts.Should().Be(new TestCounts(Passed: 5, Failed: 1, Skipped: 1));
        result.FailedFromConsole.Should().Equal("A.Tests.CalcTests.Fails");
        result.Reports.Select(r => r.Assembly).Should().BeEquivalentTo("A.Tests.dll", "B.Tests.dll");

        var text = service.FormatResult(result);
        text.Should().Contain("есть упавшие тесты")
            .And.Contain("FAILED 1, passed 3, skipped 1 из 5")
            .And.Contain("OK: passed 2 из 2")
            .And.Contain("A.Tests.CalcTests.Fails")
            .And.Contain("Expected: \"ожидалось\"")
            .And.Contain(result.ArtifactsPath!);
        result.ArtifactsPath.Should().StartWith(".cc-attachments/test-runs/");

        var log = await File.ReadAllTextAsync(Path.Combine(_root, result.ArtifactsPath!, "console.log"));
        log.Should().Contain("=== dotnet build").And.Contain("--list-tests").And.Contain("Total tests: 5",
            "в console.log — полный вывод всех фаз");
    }

    [Fact]
    public async Task Артефакты_СсылкаВместоTestRuns_НаружуНичегоНеПишетсяПрогонИдёт()
    {
        var outside = TreeLinks.Outside("ccs-testruns-out-");
        try
        {
            Directory.CreateDirectory(Path.Combine(_root, ".cc-attachments"));
            if (!TreeLinks.TryLink(Path.Combine(_root, ".cc-attachments", TestRunService.ArtifactsSubdir), outside,
                    directory: true))
                return; // проверка живёт в CI на Linux
            var launcher = new FakeLauncher(_processes, phase => phase switch
            {
                TestRunPhase.List => Ok("list-tests.txt"),
                TestRunPhase.Test => new Script("console-normal.txt", 1),
                _ => Ok(),
            });

            var result = await Service(launcher, new BuildConcurrencyGate(1))
                .RunDotnetAsync(Request(), null, CancellationToken.None).WaitAsync(Wait);

            result.Phase.Should().Be(TestRunPhase.Test, "ссылка в пути артефактов — не повод валить прогон");
            result.ExitCode.Should().Be(1);
            result.Reports.Should().BeEmpty("отчёты из папки за ссылкой хост не читает — сводка по выводу");
            result.ArtifactsPath.Should().BeNull();
            Directory.EnumerateFileSystemEntries(outside, "*", SearchOption.AllDirectories).Should()
                .BeEmpty("хост не создал за деревом ни каталога, ни console.log");
        }
        finally
        {
            try { Directory.Delete(outside, recursive: true); } catch { /* занят */ }
        }
    }

    [Fact]
    public async Task Прогресс_ФазыИСчётчик_ПроцентТочныйИНеВыше99()
    {
        var launcher = RealRun();
        var progress = new ProgressLog();

        await Service(launcher, new BuildConcurrencyGate(1)).RunDotnetAsync(Request(), progress.Sink, CancellationToken.None)
            .WaitAsync(Wait);

        var items = progress.Items;
        items.Select(p => p.Stage).Distinct().Should().Equal("build", "list", "running");
        var running = items.Where(p => p.Stage == "running").ToList();
        running.Should().AllSatisfy(p => p.Exact.Should().BeTrue("процент по настоящим тестам из --list-tests"));
        running.Select(p => p.Percent!.Value).Should().BeInAscendingOrder("процент не откатывается");
        running.Max(p => p.Percent).Should().Be(TestRunSummaryFormatter.MaxProgressPercent,
            "7 из 7 — это всё ещё 99: «готово» говорит только результат вызова");
        running.Last().Label.Should().Be("7 из 7 · упало 1");
    }

    [Fact]
    public async Task Прогресс_НеЧащеШага()
    {
        var launcher = RealRun();
        var progress = new ProgressLog();

        await Service(launcher, new BuildConcurrencyGate(1), progressInterval: TimeSpan.FromHours(1))
            .RunDotnetAsync(Request(), progress.Sink, CancellationToken.None).WaitAsync(Wait);

        progress.Items.Count(p => p.Stage == "running").Should().Be(1,
            "семь строк исходов за доли секунды — одно событие (стартовое «0 из 7»), а не семь");
    }

    [Fact]
    public async Task ОшибкаСборки_ПервыеОшибки_ТестыНеЗапускаются()
    {
        var launcher = new FakeLauncher(_processes, _ => new Script("build-error.txt", 1));
        var service = Service(launcher, new BuildConcurrencyGate(1));

        var result = await service.RunDotnetAsync(Request(), null, CancellationToken.None).WaitAsync(Wait);

        launcher.Starts.Should().Be(1, "после неудачной сборки list и test не запускаются");
        result.Phase.Should().Be(TestRunPhase.Build);
        result.BuildErrors.Should().HaveCount(16, "32 строки ошибок — каждая дважды (по ходу и в сводке MSBuild)");
        var text = service.FormatResult(result);
        text.Should().StartWith("dotnet test: сборка не прошла").And.Contain("error CS0246")
            .And.NotContain("Restored", "лог MSBuild модели не нужен — только ошибки")
            .And.NotContain("*.trx", "на ошибке сборки TRX не бывает — и в итоге его нет");
    }

    [Fact]
    public async Task NoBuild_БезФазыСборки()
    {
        var launcher = RealRun();

        await Service(launcher, new BuildConcurrencyGate(1)).RunDotnetAsync(Request(noBuild: true), null,
            CancellationToken.None).WaitAsync(Wait);

        launcher.Specs.Select(PhaseOf).Should().Equal(TestRunPhase.List, TestRunPhase.Test);
    }

    [Fact]
    public async Task ПодсчётНеУдался_СчётчикБезПроцента()
    {
        var launcher = new FakeLauncher(_processes, phase => phase switch
        {
            TestRunPhase.List => new Script(Exit: 1),
            TestRunPhase.Test => new Script("console-normal.txt", 1),
            _ => Ok(),
        });
        var progress = new ProgressLog();

        var result = await Service(launcher, new BuildConcurrencyGate(1)).RunDotnetAsync(Request(), progress.Sink,
            CancellationToken.None).WaitAsync(Wait);

        result.Total.Should().BeNull();
        var running = progress.Items.Where(p => p.Stage == "running").ToList();
        running.Should().AllSatisfy(p =>
        {
            p.Percent.Should().BeNull("без общего числа процент был бы выдумкой");
            p.Exact.Should().BeNull();
        });
        running.Last().Label.Should().Be("7 · упало 1");
    }

    [Fact]
    public async Task Отмена_ГаситДеревоЧерезKill_СлотИБлокировкаСвободны()
    {
        var launcher = new FakeLauncher(_processes, phase => phase == TestRunPhase.Test ? new Script(Sleep: true) : Ok());
        var gate = new BuildConcurrencyGate(1);
        var service = Service(launcher, gate);
        using var cts = new CancellationTokenSource();

        var run = service.RunDotnetAsync(Request(), null, cts.Token);
        var spec = await launcher.SleepStarted.Task.WaitAsync(Wait);
        gate.Available.Should().Be(0, "прогон держит слот общего потолка сборок");

        cts.Cancel();
        var killedTurn = await launcher.Killed.Task.WaitAsync(Wait);
        var result = await run.WaitAsync(Wait);

        killedTurn.Should().Be(spec.TurnId, "в песочнице процесс добивается по своей метке");
        result.Cancelled.Should().BeTrue();
        result.TimedOut.Should().BeFalse();
        result.NeverStarted.Should().BeFalse();
        result.Phase.Should().Be(TestRunPhase.Test);
        gate.Available.Should().Be(1, "слот освобождается и при отмене");
        service.FormatResult(result).Should().Contain("остановлен").And.Contain("погашены");
    }

    [Fact]
    public async Task Потолок_ГаситПроцесс_ИтогСоветуетФильтр()
    {
        var launcher = new FakeLauncher(_processes, phase => phase == TestRunPhase.Test ? new Script(Sleep: true) : Ok());
        var service = Service(launcher, new BuildConcurrencyGate(1), ceilingSeconds: 1);

        var result = await service.RunDotnetAsync(Request(), null, CancellationToken.None).WaitAsync(Wait);

        launcher.Killed.Task.IsCompleted.Should().BeTrue("на потолке процесс гасится, а не бросается");
        result.TimedOut.Should().BeTrue();
        result.Cancelled.Should().BeFalse();
        service.FormatResult(result).Should().Contain("filter").And.Contain("потолком");
    }

    [Fact]
    public async Task СбойStart_СлотИБлокировкаОсвобождены()
    {
        var launcher = new FakeLauncher(_processes, _ => new Script(Throw: true));
        var gate = new BuildConcurrencyGate(1);
        var service = Service(launcher, gate);

        var first = () => service.RunDotnetAsync(Request(), null, CancellationToken.None);
        await first.Should().ThrowAsync<InvalidOperationException>();

        gate.Available.Should().Be(1, "слот не утекает при сбое запуска");
        await first.Should().ThrowAsync<InvalidOperationException>("дерево не осталось занятым — второй прогон снова дошёл до Start");
        launcher.Starts.Should().Be(2);
    }

    [Fact]
    public async Task ОдноДерево_ВторойПрогонПолучаетОтказ()
    {
        var launcher = new FakeLauncher(_processes, _ => new Script(Sleep: true));
        var service = Service(launcher, new BuildConcurrencyGate(2));
        using var cts = new CancellationTokenSource();

        var run = service.RunDotnetAsync(Request(), null, cts.Token);
        await launcher.SleepStarted.Task.WaitAsync(Wait);

        var second = await service.RunDotnetAsync(Request(), null, CancellationToken.None);

        second.Refusal.Should().Contain("уже идёт прогон");
        launcher.Starts.Should().Be(1, "второй процесс не стартует вовсе");
        cts.Cancel();
        await run.WaitAsync(Wait);
    }

    // L2 ревью этапа 1: оборвано в очереди — процесс не запускался, итог не врёт про гашение
    [Fact]
    public async Task ГейтЗанят_ОтменаВОчереди_ИтогНеГоворитПроГашение()
    {
        var launcher = RealRun();
        var gate = new BuildConcurrencyGate(1);
        using var busy = gate.TryAcquire(new ProcessSpec { FileName = "dotnet", Heavy = true });
        var service = Service(launcher, gate);
        var queued = new TaskCompletionSource<string?>(TaskCreationOptions.RunContinuationsAsynchronously);
        using var cts = new CancellationTokenSource();

        var run = service.RunDotnetAsync(Request(),
            p => { if (p.Stage == "queued") queued.TrySetResult(p.Label); }, cts.Token);
        var label = await queued.Task.WaitAsync(Wait);
        cts.Cancel();
        var result = await run.WaitAsync(Wait);

        label.Should().Contain("очереди сборок");
        result.Cancelled.Should().BeTrue();
        result.NeverStarted.Should().BeTrue();
        launcher.Starts.Should().Be(0, "без слота процесс не запускается");
        service.FormatResult(result).Should().Contain("dotnet не запускался").And.NotContain("погаш");
    }

    [Fact]
    public async Task ГейтЗанят_ПотолокВОчереди_НеДождалсяОчереди()
    {
        var launcher = RealRun();
        var gate = new BuildConcurrencyGate(1);
        using var busy = gate.TryAcquire(new ProcessSpec { FileName = "dotnet", Heavy = true });
        var service = Service(launcher, gate, ceilingSeconds: 1);

        var result = await service.RunDotnetAsync(Request(), null, CancellationToken.None).WaitAsync(Wait);

        result.TimedOut.Should().BeTrue();
        result.NeverStarted.Should().BeTrue();
        launcher.Starts.Should().Be(0);
        service.FormatResult(result).Should().Contain("не дождался очереди").And.NotContain("погаш");
    }

    [Fact]
    public void Spec_ФазыКонвейера()
    {
        var request = Request("FullyQualifiedName~X");

        var build = TestRunService.BuildSpec(TestRunPhase.Build, request, "t1", "out");
        var list = TestRunService.BuildSpec(TestRunPhase.List, request, "t2", "out");
        var test = TestRunService.BuildSpec(TestRunPhase.Test, request, "t3", "out");

        build.Args.Should().Equal("build", "backend/App.Tests", "-m:6");
        list.Args.Should().Equal("test", "backend/App.Tests", "-m:6", "--no-build", "--list-tests",
            "--filter", "FullyQualifiedName~X");
        test.Args.Should().Equal("test", "backend/App.Tests", "-m:6", "--no-build", "--filter", "FullyQualifiedName~X",
            "--logger", "console;verbosity=normal", "--logger", "trx;LogFilePrefix=results",
            "--results-directory", "out");
        foreach (var spec in new[] { build, list, test })
        {
            spec.FileName.Should().Be("dotnet");
            spec.Heavy.Should().BeTrue();
            spec.PrivateBuildNodes.Should().BeTrue("узлы MSBuild прогона не переживают его и не общие с чужими");
            spec.Track.Should().BeTrue();
            spec.RedirectStdin.Should().BeFalse();
            spec.Env.Should().Contain("DOTNET_CLI_UI_LANGUAGE", "en");
            spec.SessionId.Should().Be("sess-1");
        }
        test.TurnId.Should().Be("t3");
    }

    // Явный ключ в командной строке — единственное, что реально держит потолок testhost
    // (голый -maxcpucount от dotnet test перебивает .rsp), поэтому число обязано совпадать с .rsp
    [Fact]
    public void MaxCpuCountArg_СовпадаетСПотолкомВDirectoryBuildRsp()
    {
        var dir = new DirectoryInfo(AppContext.BaseDirectory);
        while (dir is not null && !File.Exists(Path.Combine(dir.FullName, "backend", "Directory.Build.rsp")))
            dir = dir.Parent;
        dir.Should().NotBeNull("Directory.Build.rsp лежит в backend/ репозитория");

        var rsp = File.ReadAllLines(Path.Combine(dir!.FullName, "backend", "Directory.Build.rsp"))
            .Select(l => l.Trim()).Single(l => l.StartsWith("-maxcpucount:", StringComparison.Ordinal));

        TestRunService.MaxCpuCountArg.Should().Be("-m:" + rsp["-maxcpucount:".Length..]);
    }

    // Бой 2026-10-02: корень проекта записан как «c:\GIT\…», и vitest с таким cwd грузит модуль
    // vitest дважды (c:/… и C:/…) — каждый файл «не загрузился». Каталог процесса — с заглавной
    // буквой диска у ЛЮБОГО вида прогона; строка без буквы диска (Linux, песочница) не трогается
    [Theory]
    [InlineData(TestRunKind.Vitest, @"c:\GIT\Repo", "frontend", @"C:\GIT\Repo")]
    [InlineData(TestRunKind.Playwright, @"d:\work", "e2e", @"D:\work")]
    [InlineData(TestRunKind.Dotnet, @"c:\GIT\Repo", "backend/App.Tests", @"C:\GIT\Repo")]
    [InlineData(TestRunKind.Vitest, "/home/u/repo", "frontend", "/home/u/repo")]
    public void Spec_КаталогПроцесса_ЗаглавнаяБукваДиска(TestRunKind kind, string root, string target, string expectedRoot)
    {
        var request = new TestRunRequest(NewProject(), root, "sess-1", Target: target) { Kind = kind };

        var spec = TestRunService.BuildSpec(TestRunPhase.Test, request, "t1", "out");

        spec.WorkingDirectory.Should().StartWith(expectedRoot);
        spec.WorkingDirectory.Should().NotStartWith(root[..1] + ":", "нижний регистр буквы диска ломает vitest");
    }

    [Fact]
    public async Task ДлинныйФильтр_ОтказДоЗапуска()
    {
        var launcher = RealRun();
        var service = Service(launcher, new BuildConcurrencyGate(1));

        var result = await service.RunDotnetAsync(Request(new string('x', TestRunService.MaxFilterLength + 1)),
            null, CancellationToken.None);

        result.Refusal.Should().NotBeNull();
        launcher.Starts.Should().Be(0);
    }

    [Fact]
    public async Task ЦельОпция_ОтказДвижкаДоЗапуска()
    {
        // Второй рубеж к проверке тулсета (M1): движок сам не пускает цель-опцию в dotnet
        var launcher = RealRun();
        var service = Service(launcher, new BuildConcurrencyGate(1));

        var result = await service.RunDotnetAsync(Request(target: "--diag:/tmp/x.log"), null, CancellationToken.None);

        result.Refusal.Should().Contain("«-»");
        launcher.Starts.Should().Be(0);
    }

    // M1-bis ревью этапа 2: «@файл» dotnet раскрывает в опции из response-файла — и в цели, и в
    // фильтре. Второй рубеж: движок не пускает их в процесс, даже если тулсет пропустил
    [Theory]
    [InlineData("@args", null)]
    [InlineData("  @args", null)]
    [InlineData(null, "@args2")]
    [InlineData(null, " @args2")]
    [InlineData(null, "-e:DOTNET_STARTUP_HOOKS=x")]
    public async Task ResponseФайлИлиОпция_ОтказДвижкаДоЗапуска(string? target, string? filter)
    {
        var launcher = RealRun();
        var service = Service(launcher, new BuildConcurrencyGate(1));

        var result = await service.RunDotnetAsync(Request(filter, target: target), null, CancellationToken.None);

        result.Refusal.Should().Contain("«@»");
        launcher.Starts.Should().Be(0);
    }

    [Fact]
    public async Task ВсеАргументыNode_ОпцияИлиResponseФайл_ОтказДоЗапуска()
    {
        var launcher = RealRun();
        var service = Service(launcher, new BuildConcurrencyGate(1));

        foreach (var request in new[]
                 {
                     VitestRequest(files: ["--config=/tmp/evil.ts"]),
                     VitestRequest(files: ["@args"]),
                     VitestRequest() with { Filter = "--root=/" },
                     PlaywrightRequest() with { Filter = "@x" },
                     PlaywrightRequest() with { Target = "-c" },
                     PlaywrightRequest() with { Env = new Dictionary<string, string> { ["NODE_OPTIONS"] = "--require x" } },
                 })
        {
            var result = await service.RunAsync(request, null, CancellationToken.None);
            result.Refusal.Should().NotBeNull(request.ToString());
        }
        launcher.Starts.Should().Be(0);
    }

    // --- vitest ---

    private TestRunRequest VitestRequest(IReadOnlyList<string>? files = null) =>
        new(NewProject(), _root, "sess-1", Target: "frontend") { Kind = TestRunKind.Vitest, Files = files ?? [] };

    private FakeLauncher VitestRun(string list = "vitest-list.txt") => new(_processes, phase => phase switch
    {
        TestRunPhase.List => Ok(list),
        _ => new Script("vitest-default.txt", 1),
    })
    { JsonReport = "vitest-report.json" };

    [Fact]
    public async Task Vitest_ПодсчётФайлов_ПрогонПоФайлам_ИтогИзJson()
    {
        Directory.CreateDirectory(Path.Combine(_root, "frontend"));
        var launcher = VitestRun();
        var gate = new BuildConcurrencyGate(1);
        var service = Service(launcher, gate);
        var progress = new ProgressLog();

        var result = await service.RunAsync(VitestRequest(["src/lib"]) with { Filter = "проба" }, progress.Sink,
            CancellationToken.None).WaitAsync(Wait);

        var specs = launcher.Specs.ToList();
        specs.Select(PhaseOf).Should().Equal(TestRunPhase.List, TestRunPhase.Test);
        specs.Should().AllSatisfy(s =>
        {
            s.FileName.Should().Be("node", "не npx: на Windows это cmd.exe /c, и «&» в аргументе стал бы командой");
            s.Args[0].Should().Be(TestRunService.VitestBin);
            s.WorkingDirectory.Should().Be(Path.Combine(_root, "frontend"));
            s.Track.Should().BeTrue();
            s.TurnId.Should().HaveLength(12);
            s.Env.Should().Contain("CI", "1");
        });
        specs[0].Args.Should().Equal(TestRunService.VitestBin, "list", "--filesOnly", "src/lib");
        specs[0].Heavy.Should().BeFalse("подсчёт файлов лёгкий — в гейт сборок не встаёт");
        specs[1].Args.Take(5).Should().Equal(TestRunService.VitestBin, "run", "src/lib", "-t", "проба");
        specs[1].Args.Should().Contain(a => a.StartsWith("--outputFile.json=../.cc-attachments/test-runs/"),
            "папка отчёта — относительно каталога процесса");
        specs[1].Heavy.Should().BeTrue($"12 файлов ≥ {TestRunService.VitestHeavyFiles} — воркеров много, это тяжёлый прогон");

        result.Kind.Should().Be(TestRunKind.Vitest);
        result.Total.Should().Be(12, "12 путей в выводе list --filesOnly");
        var running = progress.Items.Where(p => p.Stage == "running").ToList();
        running.Last().Label.Should().Be("2 из 12 файлов · упало 2",
            "два файла: один не загрузился (одно падение), во втором упал один тест");
        running.Last().Exact.Should().BeTrue();
        result.Reports.Should().ContainSingle().Which.Failed.Should().Be(2);

        var text = service.FormatResult(result);
        text.Should().StartWith("vitest: есть упавшие тесты")
            .And.Contain("src/__vtprobe__/fail.test.ts > проба падает")
            .And.Contain("Cannot find module")
            .And.Contain("report.json — отчёт vitest")
            .And.NotContain("*.trx");
    }

    [Fact]
    public async Task Vitest_МалоФайлов_ВнеГейтаСборок()
    {
        Directory.CreateDirectory(Path.Combine(_root, "frontend"));
        // В подсчёте два файла: воркеров два, гейт сборок не нужен — даже занятый он не держит
        var launcher = VitestRun(list: "vitest-list-two.txt");
        var gate = new BuildConcurrencyGate(1);
        using var busy = gate.TryAcquire(new ProcessSpec { FileName = "dotnet", Heavy = true });

        var result = await Service(launcher, gate).RunAsync(VitestRequest(), null, CancellationToken.None)
            .WaitAsync(Wait);

        result.NeverStarted.Should().BeFalse("лёгкий прогон не ждёт очереди сборок");
        result.Total.Should().Be(2);
        launcher.Specs.Should().HaveCount(2).And.AllSatisfy(s => s.Heavy.Should().BeFalse());
    }

    // --- Playwright ---

    private TestRunRequest PlaywrightRequest(IReadOnlyDictionary<string, string>? env = null) =>
        new(NewProject(), _root, "sess-1", Target: "frontend")
        {
            Kind = TestRunKind.Playwright,
            Env = env ?? new Dictionary<string, string>(),
        };

    private TestRunService PlaywrightService(FakeLauncher launcher, bool standUp, List<Uri>? probed = null,
        int ceilingSeconds = 540) =>
        new(launcher, new TestRunsOptions { CeilingSeconds = ceilingSeconds }, new BuildConcurrencyGate(1),
            TimeSpan.FromSeconds(5), TimeSpan.Zero,
            (url, _) =>
            {
                probed?.Add(url);
                return Task.FromResult(standUp);
            });

    [Fact]
    public async Task Playwright_СтендЛежит_ОтказДоЗапуска()
    {
        Directory.CreateDirectory(Path.Combine(_root, "frontend"));
        var launcher = new FakeLauncher(_processes, _ => Ok("playwright-list.txt"));
        var probed = new List<Uri>();

        var result = await PlaywrightService(launcher, standUp: false, probed).RunAsync(
            PlaywrightRequest(new Dictionary<string, string> { ["PLAYWRIGHT_BASE_URL"] = "http://localhost:5123" }),
            null, CancellationToken.None);

        probed.Should().Equal(new Uri("http://localhost:5123"));
        result.Refusal.Should().Contain("не отвечает").And.Contain("PLAYWRIGHT_BASE_URL");
        launcher.Starts.Should().Be(0, "74 таймаута по 90 с вместо быстрого отказа — то, от чего защищаемся");
    }

    [Fact]
    public async Task Playwright_АдресСтендаИзКонфига()
    {
        var dir = Directory.CreateDirectory(Path.Combine(_root, "frontend")).FullName;
        await File.WriteAllTextAsync(Path.Combine(dir, "playwright.config.ts"),
            "use: { baseURL: process.env.PLAYWRIGHT_BASE_URL || 'http://localhost:5000' }");

        TestRunService.StandUrl(PlaywrightRequest()).Should().Be(new Uri("http://localhost:5000"));
        TestRunService.StandUrl(PlaywrightRequest(new Dictionary<string, string> { ["PLAYWRIGHT_BASE_URL"] = "http://127.0.0.1:5600" }))
            .Should().Be(new Uri("http://127.0.0.1:5600"), "env переопределяет адрес из конфига");
    }

    [Fact]
    public async Task Playwright_ЧислоСПервойСтроки_ПрогонПоТестам_ИтогИзJson()
    {
        Directory.CreateDirectory(Path.Combine(_root, "frontend"));
        var launcher = new FakeLauncher(_processes, _ => new Script("playwright-list.txt", 1))
        {
            JsonReport = "playwright-report.json",
        };
        var progress = new ProgressLog();
        var request = PlaywrightRequest(new Dictionary<string, string> { ["E2E_USER"] = "admin" }) with
        {
            Files = ["e2e/zz-probe.spec.ts"],
            Filter = "проба",
        };

        var result = await PlaywrightService(launcher, standUp: true).RunAsync(request, progress.Sink,
            CancellationToken.None).WaitAsync(Wait);

        var spec = launcher.Specs.Should().ContainSingle("ни сборки, ни отдельного --list: число — из «Running N tests»").Subject;
        spec.FileName.Should().Be("node");
        spec.Args.Should().Equal(TestRunService.PlaywrightBin, "test", "e2e/zz-probe.spec.ts", "--grep", "проба",
            "--reporter=list,json");
        spec.Heavy.Should().BeFalse("Playwright с одним воркером — вне гейта сборок");
        spec.Env.Should().Contain("E2E_USER", "admin").And.Contain("FORCE_COLOR", "0")
            .And.ContainKey("PLAYWRIGHT_JSON_OUTPUT_NAME");

        result.Kind.Should().Be(TestRunKind.Playwright);
        result.Total.Should().Be(4);
        result.Counts.Should().Be(new TestCounts(Passed: 2, Failed: 1, Skipped: 1));
        var running = progress.Items.Where(p => p.Stage == "running").ToList();
        running.Should().Contain(p => p.Label == "0 из 4", "число тестов известно с первой строки — сразу в карточку");
        running.Last().Label.Should().Be("4 из 4 · упало 1");
        result.FailedFromConsole.Should().ContainSingle().Which.Should().Contain("проба › падает");

        var text = new TestRunService(launcher, new TestRunsOptions()).FormatResult(result);
        text.Should().StartWith("Playwright: есть упавшие тесты")
            .And.Contain("[chromium] zz-probe.spec.ts › проба › падает (строка 4)")
            .And.Contain("toEqual")
            .And.Contain("report.json — отчёт Playwright");
    }

    // webServer в конфиге: стенд поднимает сам Playwright — заранее не проверяем (иначе отказ
    // «стенд не отвечает» на том, что ещё не поднято), на карточке «запуск стенда» до числа тестов
    [Fact]
    public async Task Playwright_WebServerВКонфиге_БезПроверкиСтенда_ЭтапЗапускаСтенда()
    {
        var dir = Directory.CreateDirectory(Path.Combine(_root, "frontend")).FullName;
        await File.WriteAllTextAsync(Path.Combine(dir, "playwright.config.ts"),
            "export default { use: { baseURL: 'http://localhost:5173' }, webServer: { command: 'npm run dev' } }");
        var launcher = new FakeLauncher(_processes, _ => new Script("playwright-list.txt", 1))
        {
            JsonReport = "playwright-report.json",
        };
        var probed = new List<Uri>();
        var progress = new ProgressLog();

        var result = await PlaywrightService(launcher, standUp: false, probed).RunAsync(PlaywrightRequest(),
            progress.Sink, CancellationToken.None).WaitAsync(Wait);

        probed.Should().BeEmpty("стенд поднимет webServer — предварительная проверка не нужна");
        result.Refusal.Should().BeNull();
        launcher.Specs.Should().ContainSingle();
        progress.Items[0].Stage.Should().Be("stand");
        progress.Items[0].Label.Should().Be("запуск стенда");
        progress.Items.Skip(1).First().Label.Should().Be("0 из 4", "после «Running N tests» — сразу «0 из N»");
        progress.Items.Should().NotContain(p => p.Stage == "running" && p.Label == "0 из ?",
            "пока стенд поднимается, счётчика без общего числа не показываем");
    }

    // Без webServer — как раньше: проверка стенда по адресу из конфига, лежит — отказ
    [Fact]
    public async Task Playwright_БезWebServer_ПроверкаСтендаКакРаньше()
    {
        var dir = Directory.CreateDirectory(Path.Combine(_root, "frontend")).FullName;
        await File.WriteAllTextAsync(Path.Combine(dir, "playwright.config.ts"),
            "export default { use: { baseURL: 'http://localhost:5173' } }");
        var launcher = new FakeLauncher(_processes, _ => Ok("playwright-list.txt"));
        var probed = new List<Uri>();

        var result = await PlaywrightService(launcher, standUp: false, probed).RunAsync(PlaywrightRequest(),
            null, CancellationToken.None);

        probed.Should().Equal(new Uri("http://localhost:5173"));
        result.Refusal.Should().Contain("не отвечает");
        launcher.Starts.Should().Be(0);
    }

    // Монорепа: скрипт пакета из корня едет первым аргументом node, cwd — каталог цели
    [Fact]
    public void Playwright_NodeBinМонорепы_ВАргументахИКаталогЦели()
    {
        var request = PlaywrightRequest() with { NodeBin = "../node_modules/@playwright/test/cli.js" };

        var spec = TestRunService.BuildSpec(TestRunPhase.Test, request, "t", "r");

        spec.Args[0].Should().Be("../node_modules/@playwright/test/cli.js");
        spec.WorkingDirectory.Should().Be(TestRunService.ProcessDirectory(request));
        TestRunService.Validate(request with { NodeBin = "../../evil.js" }).Should().Contain("node_modules");
    }

    [Fact]
    public async Task Playwright_Отмена_ГаситДерево()
    {
        Directory.CreateDirectory(Path.Combine(_root, "frontend"));
        var launcher = new FakeLauncher(_processes, _ => new Script(Sleep: true));
        using var cts = new CancellationTokenSource();

        var run = PlaywrightService(launcher, standUp: true).RunAsync(PlaywrightRequest(), null, cts.Token);
        var spec = await launcher.SleepStarted.Task.WaitAsync(Wait);
        cts.Cancel();
        var killed = await launcher.Killed.Task.WaitAsync(Wait);
        var result = await run.WaitAsync(Wait);

        killed.Should().Be(spec.TurnId);
        result.Cancelled.Should().BeTrue();
    }

    // Стенд из webServer поднимается внутри процесса Playwright: и «Стоп», и потолок (он же
    // покрывает подъём стенда) обязаны гасить процесс по его метке — по ней песочница
    // добивает и стенд в его собственной группе (DockerProcessRunnerKillTests)
    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task Playwright_WebServer_СтопИПотолок_ГасятПоМеткеПроцесса(bool stop)
    {
        var dir = Directory.CreateDirectory(Path.Combine(_root, "frontend")).FullName;
        await File.WriteAllTextAsync(Path.Combine(dir, "playwright.config.ts"),
            "export default { webServer: { command: 'npm run dev', url: 'http://localhost:5173' } }");
        var launcher = new FakeLauncher(_processes, _ => new Script(Sleep: true));
        using var cts = new CancellationTokenSource();

        var run = PlaywrightService(launcher, standUp: false, ceilingSeconds: stop ? 540 : 1)
            .RunAsync(PlaywrightRequest(), null, cts.Token);
        var spec = await launcher.SleepStarted.Task.WaitAsync(Wait);
        if (stop) cts.Cancel();
        var killed = await launcher.Killed.Task.WaitAsync(Wait);
        var result = await run.WaitAsync(Wait);

        killed.Should().Be(spec.TurnId, "песочница добивает дерево хода по этой метке");
        result.Cancelled.Should().Be(stop);
        result.TimedOut.Should().Be(!stop);
    }

    // --- Отпечаток исходников: сборка пропускается, пока дерево не менялось ---

    private void Source(string relative, string content = "class A {}", int mtimeShiftSeconds = 0)
    {
        var path = Path.Combine(_root, relative);
        Directory.CreateDirectory(Path.GetDirectoryName(path)!);
        File.WriteAllText(path, content);
        File.SetLastWriteTimeUtc(path, new DateTime(2026, 10, 22, 12, 0, 0, DateTimeKind.Utc).AddSeconds(mtimeShiftSeconds));
    }

    private static List<TestRunPhase> Phases(FakeLauncher launcher) => launcher.Specs.Select(PhaseOf).ToList();

    private static async Task<TestRunResult> Run(TestRunService service, TestRunRequest request) =>
        await service.RunDotnetAsync(request, null, CancellationToken.None).WaitAsync(Wait);

    [Fact]
    public async Task Отпечаток_ДваВызоваБезИзменений_ВтораяСборкаПропущена()
    {
        Source("src/A.cs");
        var launcher = RealRun();
        var service = Service(launcher, new BuildConcurrencyGate(1));

        await Run(service, Request());
        var second = await Run(service, Request());

        Phases(launcher).Count(p => p == TestRunPhase.Build).Should().Be(1, "второй вызов — холостая сборка, её пропускаем");
        var text = service.FormatResult(second);
        text.Should().MatchRegex(@"сборка 0[.,]0 с \(пропущена: дерево не менялось\)").And.Contain("подсчёт ").And.Contain("· тесты ");
        text.Split('\n')[0].Should().StartWith("dotnet test:", "формат итога сверху не меняется");
    }

    [Fact]
    public async Task Отпечаток_ПравкаCs_СборкаИдёт()
    {
        Source("src/A.cs");
        var launcher = RealRun();
        var service = Service(launcher, new BuildConcurrencyGate(1));
        await Run(service, Request());

        Source("src/A.cs", "class A { int x; }", mtimeShiftSeconds: 10);
        await Run(service, Request());

        Phases(launcher).Count(p => p == TestRunPhase.Build).Should().Be(2);
    }

    [Fact]
    public async Task Отпечаток_ПравкаCsproj_СборкаИдёт()
    {
        Source("src/App.csproj", "<Project/>");
        var launcher = RealRun();
        var service = Service(launcher, new BuildConcurrencyGate(1));
        await Run(service, Request());

        Source("src/App.csproj", "<Project Sdk=\"X\"/>", mtimeShiftSeconds: 10);
        await Run(service, Request());

        Phases(launcher).Count(p => p == TestRunPhase.Build).Should().Be(2);
    }

    [Fact]
    public async Task Отпечаток_ТолькоBinObjNodeModules_СборкаПропущена()
    {
        Source("src/A.cs");
        var launcher = RealRun();
        var service = Service(launcher, new BuildConcurrencyGate(1));
        await Run(service, Request());

        Source("src/bin/Debug/App.deps.json", "{}");
        Source("src/obj/project.assets.json", "{}");
        Source("web/node_modules/x/package.json", "{}");
        Source(".cc-attachments/test-runs/r1/report.json", "{}");
        await Run(service, Request());

        Phases(launcher).Count(p => p == TestRunPhase.Build).Should().Be(1, "артефакты сборки не считаются правкой");
    }

    [Fact]
    public async Task Отпечаток_ПроваленнаяСборка_НеЗапоминается()
    {
        Source("src/A.cs");
        var failing = true;
        var launcher = new FakeLauncher(_processes, phase => phase switch
        {
            TestRunPhase.Build => failing ? new Script("build-error.txt", 1) : Ok(),
            TestRunPhase.List => Ok("list-tests.txt"),
            _ => new Script("console-normal.txt", 1),
        });
        var service = Service(launcher, new BuildConcurrencyGate(1));
        await Run(service, Request());

        failing = false;
        await Run(service, Request());

        Phases(launcher).Count(p => p == TestRunPhase.Build).Should().Be(2, "после упавшей сборки отпечатка нет");
    }

    [Fact]
    public async Task Отпечаток_ЯвныйNoBuild_ПропускБезПроверкиИСТочнойПометкой()
    {
        Source("src/A.cs");
        var launcher = RealRun();
        var service = Service(launcher, new BuildConcurrencyGate(1));

        var result = await Run(service, Request(noBuild: true));

        Phases(launcher).Should().NotContain(TestRunPhase.Build);
        service.FormatResult(result).Should().MatchRegex(@"сборка 0[.,]0 с \(пропущена: no_build\)");
    }

    [Fact]
    public async Task Защита_СборкаПропущенаАТестНеНайден_ОдинПовторСоСборкой()
    {
        Source("src/A.cs");
        var testCalls = 0;
        var launcher = new FakeLauncher(_processes, phase => phase switch
        {
            TestRunPhase.Build => Ok(),
            TestRunPhase.List => Ok("list-tests.txt"),
            _ => ++testCalls == 2 ? new Script("no-test-available.txt", 1) : new Script("console-normal.txt", 1),
        });
        var service = Service(launcher, new BuildConcurrencyGate(1));
        await Run(service, Request());

        var result = await Run(service, Request());

        Phases(launcher).Should().Equal(
            TestRunPhase.Build, TestRunPhase.List, TestRunPhase.Test,
            TestRunPhase.List, TestRunPhase.Test, TestRunPhase.Build, TestRunPhase.Test);
        result.Timings!.BuildSkipped.Should().BeNull("повтор прошёл со сборкой");
        result.Timings.Build.Should().NotBeNull();
    }

    [Fact]
    public async Task Защита_ПовторСоСборкой_НеЗацикливается()
    {
        Source("src/A.cs");
        var launcher = new FakeLauncher(_processes, phase => phase switch
        {
            TestRunPhase.Build => Ok(),
            TestRunPhase.List => Ok("list-tests.txt"),
            _ => new Script("no-test-available.txt", 1),
        });
        var service = Service(launcher, new BuildConcurrencyGate(1));
        await Run(service, Request());

        await Run(service, Request());

        Phases(launcher).Count(p => p == TestRunPhase.Build).Should().Be(2,
            "первая сборка и один повтор; а сборка со свежей сборкой повторно не повторяется");
    }

    [Fact]
    public async Task Подсчёт_ПриФильтре_Пропущен()
    {
        Source("src/A.cs");
        var launcher = RealRun();
        var service = Service(launcher, new BuildConcurrencyGate(1));

        var result = await Run(service, Request(filter: "FullyQualifiedName~X"));

        Phases(launcher).Should().Equal(TestRunPhase.Build, TestRunPhase.Test);
        service.FormatResult(result).Should().MatchRegex(@"подсчёт 0[.,]0 с \(пропущен: задан filter\)");
    }

    [Fact]
    public async Task Подсчёт_БезФильтра_Выполняется()
    {
        Source("src/A.cs");
        var launcher = RealRun();
        var service = Service(launcher, new BuildConcurrencyGate(1));

        var result = await Run(service, Request());

        Phases(launcher).Should().Equal(TestRunPhase.Build, TestRunPhase.List, TestRunPhase.Test);
        result.Timings!.ListSkipped.Should().BeNull();
        service.FormatResult(result).Should().NotContain("(пропущен: задан filter)");
    }

    [Fact]
    public async Task СтрокаЦены_ВторойСтрокойИтога_БезПропускаСоВременами()
    {
        Source("src/A.cs");
        var service = Service(RealRun(), new BuildConcurrencyGate(1));

        var text = service.FormatResult(await Run(service, Request()));

        text.Split('\n')[1].Should().MatchRegex(@"^сборка \S+ с · подсчёт \S+ с · тесты \S+ с$");
    }

    // --- Шарды монолита (TestShards) ---

    private TestRunRequest MonolithRequest(string? filter = null) =>
        new(NewProject(), _root, "sess-1", Target: TestRunsOptions.DefaultMonolithTarget, Filter: filter);

    private FakeLauncher ShardRun(BuildConcurrencyGate gate, ConcurrentQueue<int> freeDuringTest) => new(_processes,
        phase => phase switch
        {
            TestRunPhase.Build => Ok(),
            TestRunPhase.List => Ok("list-tests.txt"),
            _ => new Script("console-normal.txt", 0),
        })
    {
        OnStart = spec => { if (PhaseOf(spec) == TestRunPhase.Test) freeDuringTest.Enqueue(gate.Available); },
    };

    [Fact]
    public async Task Монолит_БезФильтра_ИдётШардамиПодОднимСлотом_СписокОдинРаз()
    {
        var gate = new BuildConcurrencyGate(2);
        var free = new ConcurrentQueue<int>();
        var launcher = ShardRun(gate, free);
        var service = Service(launcher, gate);

        var result = await service.RunDotnetAsync(MonolithRequest(), null, CancellationToken.None).WaitAsync(Wait);

        var phases = launcher.Specs.Select(PhaseOf).ToList();
        phases.Count(p => p == TestRunPhase.List).Should().Be(1, "классы шардов берутся из того же подсчёта");
        var tests = launcher.Specs.Where(s => PhaseOf(s) == TestRunPhase.Test).ToList();
        tests.Should().HaveCount(2, "в фикстуре два класса — два непустых шарда из трёх");
        free.Should().AllSatisfy(f => f.Should().Be(1, "весь прогон держит ровно один слот из двух"));
        tests.Should().AllSatisfy(s => s.Heavy.Should().BeTrue());
        tests.Select(s => s.TurnId).Should().OnlyHaveUniqueItems();
        var filters = tests.Select(s => s.Args[s.Args.ToList().IndexOf("--filter") + 1]).ToList();
        filters.Should().BeEquivalentTo("FullyQualifiedName~A.Tests.CalcTests.", "FullyQualifiedName~B.Tests.OtherTests.");
        tests.Select(s => s.Args.Single(a => a.StartsWith("trx;", StringComparison.Ordinal)))
            .Should().BeEquivalentTo("trx;LogFilePrefix=results-shard1", "trx;LogFilePrefix=results-shard2");
        gate.Available.Should().Be(2, "слот освобождается по концу конвейера");
        result.Timings!.Shards.Should().Be(2);
        result.Total.Should().Be(7);
        service.FormatResult(result).Should().Contain("шардов параллельно: 2");
    }

    [Fact]
    public async Task Монолит_СФильтром_ОднимПроцессом()
    {
        var gate = new BuildConcurrencyGate(2);
        var launcher = ShardRun(gate, new ConcurrentQueue<int>());

        var result = await Service(launcher, gate).RunDotnetAsync(MonolithRequest("FullyQualifiedName~X"), null,
            CancellationToken.None).WaitAsync(Wait);

        launcher.Specs.Count(s => PhaseOf(s) == TestRunPhase.Test).Should().Be(1);
        result.Timings!.Shards.Should().Be(1);
    }

    [Fact]
    public async Task Монолит_ШардыВыключены_ОднимПроцессом()
    {
        var gate = new BuildConcurrencyGate(2);
        var launcher = ShardRun(gate, new ConcurrentQueue<int>());
        var service = new TestRunService(launcher, new TestRunsOptions { MonolithShards = 1 }, gate,
            exitGrace: TimeSpan.FromSeconds(5), TimeSpan.Zero);

        await service.RunDotnetAsync(MonolithRequest(), null, CancellationToken.None).WaitAsync(Wait);

        launcher.Specs.Count(s => PhaseOf(s) == TestRunPhase.Test).Should().Be(1);
    }

    [Fact]
    public async Task НеМонолит_БезФильтра_ОднимПроцессом()
    {
        var gate = new BuildConcurrencyGate(2);
        var launcher = ShardRun(gate, new ConcurrentQueue<int>());

        await Service(launcher, gate).RunDotnetAsync(Request(), null, CancellationToken.None).WaitAsync(Wait);

        launcher.Specs.Count(s => PhaseOf(s) == TestRunPhase.Test).Should().Be(1);
    }

    [Fact]
    public async Task Монолит_АдаптивноеN_ЧислоИПричинаВСводке()
    {
        var gate = new BuildConcurrencyGate(2);
        var launcher = ShardRun(gate, new ConcurrentQueue<int>());
        var service = Service(launcher, gate);

        var result = await service.RunDotnetAsync(MonolithRequest(), null, CancellationToken.None).WaitAsync(Wait);

        service.ShardCount().Should().Be((AdaptiveShards.DefaultMax, "load1 2,0 из 24, свободно 31 ГиБ"));
        result.Timings!.ShardsReason.Should().Be("load1 2,0 из 24, свободно 31 ГиБ");
        service.FormatResult(result).Should().Contain("шардов параллельно: 2 — load1 2,0 из 24, свободно 31 ГиБ");
    }

    [Fact]
    public void Монолит_АдаптивноеN_ПодНагрузкойИПотолком()
    {
        var busy = new MachineSnapshot(24, 50, 31 * AdaptiveShards.GiB);
        new TestRunService(new FakeLauncher(_processes, _ => Ok()), new TestRunsOptions(), new BuildConcurrencyGate(1),
            TimeSpan.FromSeconds(5), TimeSpan.Zero, machine: () => busy).ShardCount().Item1.Should().Be(2);
        new TestRunService(new FakeLauncher(_processes, _ => Ok()), new TestRunsOptions { MonolithShards = 4 },
            new BuildConcurrencyGate(1), TimeSpan.FromSeconds(5), TimeSpan.Zero, machine: () => Quiet)
            .ShardCount().Item1.Should().Be(4, "MonolithShards — потолок");
        new TestRunService(new FakeLauncher(_processes, _ => Ok()), new TestRunsOptions(), new BuildConcurrencyGate(1),
            TimeSpan.FromSeconds(5), TimeSpan.Zero, machine: () => null).ShardCount()
            .Should().Be((3, "нет /proc — фиксированное значение"));
    }

    [Fact]
    public async Task Монолит_AdaptiveShardsВыключен_ФиксированноеNБезЧтенияМашины()
    {
        var gate = new BuildConcurrencyGate(2);
        var launcher = ShardRun(gate, new ConcurrentQueue<int>());
        var read = 0;
        var service = new TestRunService(launcher, new TestRunsOptions { MonolithShards = 3, AdaptiveShards = false },
            gate, TimeSpan.FromSeconds(5), TimeSpan.Zero, machine: () => { read++; return Quiet; });

        var result = await service.RunDotnetAsync(MonolithRequest(), null, CancellationToken.None).WaitAsync(Wait);

        service.ShardCount().Should().Be((3, null));
        read.Should().Be(0, "прежнее поведение: число из настроек, нагрузка не читается");
        result.Timings!.ShardsReason.Should().BeNull();
        var text = service.FormatResult(result);
        text.Should().Contain("шардов параллельно: 2)").And.NotContain("load1");
    }

    // Пик RSS дерева шардов пишется в память прогонов и задаёт память на шард следующему выбору N
    [Fact]
    public async Task Монолит_ПикШардовВПамять_СледующийВыборПоНему()
    {
        var memory = Path.Combine(_root, "build-memory");
        var gate = new BuildConcurrencyGate(2);
        var launcher = ShardRun(gate, new ConcurrentQueue<int>());
        var tight = new MachineSnapshot(24, 2.0, 31 * AdaptiveShards.GiB, 10 * AdaptiveShards.GiB);
        var service = new TestRunService(launcher, new TestRunsOptions { MemoryDirectory = memory }, gate,
            TimeSpan.FromSeconds(5), TimeSpan.Zero, machine: () => tight) { TreeRss = _ => 10 * AdaptiveShards.GiB };

        service.ShardCount().Item1.Should().Be(2, "записи нет — 3,5 ГиБ на шард: 10 / 3,5");
        var result = await service.RunDotnetAsync(MonolithRequest(), null, CancellationToken.None).WaitAsync(Wait);

        result.Timings!.Shards.Should().Be(2);
        ShardPeakMemory.Load(memory).Should().Be(5 * AdaptiveShards.GiB, "пик дерева 10 ГиБ на 2 шарда");
        service.ShardCount().Item1.Should().Be(1, "5 × 1,2 = 6 ГиБ на шард: 10 / 6");
    }

    [Fact]
    public void Опции_AdaptiveShards_ИзКонфигаИПоУмолчанию()
    {
        static TestRunsOptions From(params (string Key, string Value)[] pairs) => TestRunsOptions.From(
            new Microsoft.Extensions.Configuration.ConfigurationBuilder()
                .AddInMemoryCollection(pairs.ToDictionary(p => p.Key, p => (string?)p.Value)).Build());

        From().AdaptiveShards.Should().BeTrue();
        From().MonolithShards.Should().Be(4, "без конфига — 4; боевой потолок 5 по замеру В2-F — в appsettings.json");
        From(("TestRuns:MonolithShards", "6")).MonolithShards.Should().Be(6, "после замера поднимается конфигом");
        From(("TestRuns:AdaptiveShards", "false"), ("TestRuns:MonolithShards", "3")).Should()
            .Match<TestRunsOptions>(o => !o.AdaptiveShards && o.MonolithShards == 3);
        // Потолок полосы A — свой (развилка В2-P2): 8 без конфига, конфиг поднимает, монолитный не тронут
        From().SolutionLaneShards.Should().Be(8);
        From(("TestRuns:SolutionLaneShards", "10")).SolutionLaneShards.Should().Be(10);
        From(("TestRuns:SolutionLaneShards", "10"), ("TestRuns:MonolithShards", "5")).Should()
            .Match<TestRunsOptions>(o => o.SolutionLaneShards == 10 && o.MonolithShards == 5);
        // Clamp 1..16 с обеих сторон — мусор из конфига не снимает потолок полосы A
        From(("TestRuns:SolutionLaneShards", "0")).SolutionLaneShards.Should().Be(1);
        From(("TestRuns:SolutionLaneShards", "100")).SolutionLaneShards.Should().Be(16);
    }

    // Потолок шардов полосы A из TestRuns:SolutionLaneShards: запас памяти на 10 шардов при
    // потолке 8 → 8; запас на 3 → 3 (формула AdaptiveShards отрезает по памяти сама)
    [Fact]
    public void Полосы_ПотолокПолосыА_ИзSolutionLaneShardsИПоПамяти()
    {
        // 48 ядер, тихая машина, запас 35 ГиБ → по памяти 35/3,5 = 10, потолок 8 → 8
        var roomy = new TestRunService(new FakeLauncher(_processes, _ => Ok()),
            new TestRunsOptions { SolutionLaneShards = 8 }, new BuildConcurrencyGate(1),
            TimeSpan.FromSeconds(5), TimeSpan.Zero,
            machine: () => new MachineSnapshot(48, 1.0, 35 * AdaptiveShards.GiB, 35 * AdaptiveShards.GiB));
        roomy.ShardCountForLanes().Shards.Should().Be(8);

        // Запас 10,5 ГиБ: после вычета бюджета H+N (7 ГиБ) остаётся 3,5 → один шард
        var tight = new TestRunService(new FakeLauncher(_processes, _ => Ok()),
            new TestRunsOptions { SolutionLaneShards = 8 }, new BuildConcurrencyGate(1),
            TimeSpan.FromSeconds(5), TimeSpan.Zero,
            machine: () => new MachineSnapshot(48, 1.0, (long)(10.5 * AdaptiveShards.GiB), (long)(10.5 * AdaptiveShards.GiB)));
        tight.ShardCountForLanes().Shards.Should().Be(1, "запас после H+N (7 ГиБ) — 3,5 ГиБ на один шард");
    }

    // --- Общий отпечаток с инструментом build (PhasePipeline.Fingerprints) ---

    private void Solution(string relative, params string[] projects)
    {
        var items = string.Concat(projects.Select(p => $"<Project Path=\"{p}\" />"));
        Source(relative, $"<Solution><Folder Name=\"/t/\">{items}</Folder></Solution>");
    }

    private (DotnetBuildService Build, TestRunService Tests, FakeLauncher Launcher) SharedPipeline(Func<bool> buildFails)
    {
        var launcher = new FakeLauncher(_processes, phase => phase switch
        {
            TestRunPhase.Build => buildFails() ? new Script("build-error.txt", 1) : Ok(),
            TestRunPhase.List => Ok("list-tests.txt"),
            _ => new Script("console-normal.txt", 0),
        });
        var pipeline = new PhasePipeline(new BuildConcurrencyGate(1), TimeSpan.FromSeconds(5));
        var build = new DotnetBuildService(launcher, new TestRunsOptions(), pipeline, TimeSpan.Zero, (_, _, _) => null);
        var tests = new TestRunService(launcher, new TestRunsOptions(), pipeline, TimeSpan.Zero, null, () => Quiet);
        return (build, tests, launcher);
    }

    private async Task<BuildRunResult> Build(DotnetBuildService build, string target) =>
        await build.RunAsync(new DotnetBuildRequest(NewProject(), _root, "sess-1", target), null, CancellationToken.None)
            .WaitAsync(Wait);

    [Fact]
    public async Task ОбщийОтпечаток_СборкаSlnx_ПрогонПроектаБезСборкиСПричиной()
    {
        Source("backend/App.Tests/A.cs");
        Solution("backend/App.slnx", "App.Tests/App.Tests.csproj", "Lib/Lib.csproj");
        var (build, tests, launcher) = SharedPipeline(() => false);

        (await Build(build, "backend/App.slnx")).ExitCode.Should().Be(0);
        var result = await Run(tests, Request(target: "backend/App.Tests/App.Tests.csproj"));

        Phases(launcher).Count(p => p == TestRunPhase.Build).Should().Be(1, "build → run_tests собирает один раз");
        result.Timings!.BuildSkipped.Should().Be("дерево не менялось после сборки backend/App.slnx");
        tests.FormatResult(result).Should().Contain("(пропущена: дерево не менялось после сборки backend/App.slnx)");
    }

    [Fact]
    public async Task ОбщийОтпечаток_ПравкаПослеСборки_ПрогонСобирает()
    {
        Source("backend/App.Tests/A.cs");
        Solution("backend/App.slnx", "App.Tests/App.Tests.csproj");
        var (build, tests, launcher) = SharedPipeline(() => false);
        await Build(build, "backend/App.slnx");

        Source("backend/App.Tests/A.cs", "class A { int x; }", mtimeShiftSeconds: 10);
        var result = await Run(tests, Request(target: "backend/App.Tests"));

        Phases(launcher).Count(p => p == TestRunPhase.Build).Should().Be(2);
        result.Timings!.BuildSkipped.Should().BeNull();
    }

    [Fact]
    public async Task ОбщийОтпечаток_УпавшаяСборка_НеПишется()
    {
        Source("backend/App.Tests/A.cs");
        Solution("backend/App.slnx", "App.Tests/App.Tests.csproj");
        var fails = true;
        var (build, tests, launcher) = SharedPipeline(() => fails);
        (await Build(build, "backend/App.slnx")).ExitCode.Should().Be(1);

        fails = false;
        await Run(tests, Request(target: "backend/App.Tests"));

        Phases(launcher).Count(p => p == TestRunPhase.Build).Should().Be(2, "после упавшей сборки отпечатка нет");
    }

    [Fact]
    public async Task ОбщийОтпечаток_СборкаПроекта_НеПокрываетРешениеИЧужойПроект()
    {
        Source("backend/App.Tests/A.cs");
        Solution("backend/App.slnx", "App.Tests/App.Tests.csproj", "Lib/Lib.csproj");
        var (build, tests, launcher) = SharedPipeline(() => false);
        await Build(build, "backend/App.Tests/App.Tests.csproj");

        var same = await Run(tests, Request(target: "backend/App.Tests"));
        same.Timings!.BuildSkipped.Should().Be("дерево не менялось", "тот же проект: .csproj и его каталог — одна цель");
        await Run(tests, Request(target: "backend/Lib"));
        await Run(tests, Request(target: "backend/App.slnx"));

        Phases(launcher).Count(p => p == TestRunPhase.Build).Should().Be(3, "сборка проекта решение и соседей не покрывает");
    }

    [Fact]
    public void ИтогШардов_ПервыйНенулевойКод_ОбрывЛюбого()
    {
        TestRunService.CombineShards([new(0, false), new(1, false), new(2, false)]).Should().Be(new PhaseOutcome(1, false));
        TestRunService.CombineShards([new(0, false), new(0, false)]).Should().Be(new PhaseOutcome(0, false));
        TestRunService.CombineShards([new(0, false), new(null, true)]).Should().Be(new PhaseOutcome(null, true));
    }

    // --- Полосы прогона решения (В2-P2) ---

    private TestRunRequest SolutionRequest(string? filter = null) =>
        new(NewProject(), _root, "sess-1", Target: "backend/App.slnx", Filter: filter);

    [Fact]
    public async Task Полосы_РешениеБезФильтра_ТриПолосыПодОднимСлотом()
    {
        var gate = new BuildConcurrencyGate(2);
        var free = new ConcurrentQueue<int>();
        var launcher = new FakeLauncher(_processes, phase => phase switch
        {
            TestRunPhase.Build => Ok(),
            TestRunPhase.List => Ok("list-tests.txt"),
            _ => new Script("console-normal.txt", 0),
        })
        {
            OnStart = _ => free.Enqueue(gate.Available),
        };
        var service = Service(launcher, gate);

        var result = await service.RunDotnetAsync(SolutionRequest(), null, CancellationToken.None).WaitAsync(Wait);

        // Полосы стартуют одновременно под ОДНИМ занятым слотом: сборка+подсчёт, затем A (шарды), H и N
        launcher.Specs.Select(PhaseOf).Should().StartWith(
            [TestRunPhase.Build, TestRunPhase.List], "сборка и подсчёт — по одному разу на весь прогон");
        var tests = launcher.Specs.Where(s => PhaseOf(s) == TestRunPhase.Test).ToList();
        tests.Should().HaveCount(4, "полоса A — 2 шарда по классам решения, H и N — по одному процессу");
        free.Should().AllSatisfy(f => f.Should().Be(1, "весь прогон держит ровно один слот из двух"));
        var filters = tests.Select(s => s.Args[s.Args.ToList().IndexOf("--filter") + 1]).ToList();
        filters.Should().Contain(TestRunService.LaneFilterH, "полоса H — один процесс на всё решение")
            .And.Contain(TestRunService.LaneFilterN);
        // Раскладка могла сойтись: шардовые фильтры обязаны идти под combined-фильтром полосы A
        tests.Where(s => s.Args[s.Args.ToList().IndexOf("--filter") + 1].Contains("FullyQualifiedName~"))
            .Should().AllSatisfy(s => s.Args[s.Args.ToList().IndexOf("--filter") + 1]
                .Should().StartWith("(" + TestRunService.LaneFilterA + ")&("));
        // H — строго одна xunit-сборка за раз (-m:1), остальные — потолок решения (-m:6)
        var hSpec = tests.Single(s => s.Args.Contains(TestRunService.LaneFilterH));
        hSpec.Args.Should().Contain(TestRunService.LaneMaxCpuCountArg, "полоса H — не больше одного testhost")
            .And.NotContain(TestRunService.MaxCpuCountArg);
        tests.Where(s => s != hSpec).Should().AllSatisfy(s => s.Args.Should().Contain(TestRunService.MaxCpuCountArg));
        tests.Select(s => s.Args.Single(a => a.StartsWith("trx;", StringComparison.Ordinal))).Should()
            .BeEquivalentTo(
                ["trx;LogFilePrefix=results-laneA-shard1", "trx;LogFilePrefix=results-laneA-shard2",
                 "trx;LogFilePrefix=results-laneH", "trx;LogFilePrefix=results-laneN"],
                "у каждой полосы свой TRX-префикс — упавшие с полосой в сводке");
        // Шарды и полосы пишут в один и тот же каталог результатов (один прогон — одна папка)
        tests.Select(s => s.Args[s.Args.ToList().IndexOf("--results-directory") + 1])
            .Should().OnlyContain(dir => dir == tests[0].Args[tests[0].Args.ToList().IndexOf("--results-directory") + 1]);
        result.Timings!.Lanes.Should().NotBeNull().And.HaveCount(3);
        result.Timings.Lanes!.Select(l => l.Name).Should().Equal("A", "H", "N");
        result.Timings.Lanes.Should().OnlyContain(l => !l.Aborted && l.Error == null && l.ExitCode == 0);
        service.FormatResult(result).Should().Contain("Полосы: A — ")
            .And.Contain("H — 1 процесс").And.Contain("N — 1 процесс");
    }

    // Инвариант полосы H: строго одна xunit-сборка за раз. Механизм — ключ -m:1 в спеке H:
    // dotnet test передаёт его MSBuild, и -m:N задаёт число одновременных vstest/testhost
    // (замер 2026-10-19: -m:6 давал 6; эталон H 2026-12-07: 6 одновременных из 40 сборок).
    // Testhost внутри одного dotnet-процесса фейк-лаунчеру недостижим — контракт спека
    // здесь единственная проверяемая поверхность; живая проба — подсчёт перекрытий в логе
    [Fact]
    public async Task Полосы_H_МаксимумОдинTesthost()
    {
        var launcher = new FakeLauncher(_processes, phase => phase switch
        {
            TestRunPhase.Build => Ok(),
            TestRunPhase.List => Ok("list-tests.txt"),
            _ => new Script("console-normal.txt", 0),
        });
        var service = Service(launcher, new BuildConcurrencyGate(2));

        var result = await service.RunDotnetAsync(SolutionRequest(), null, CancellationToken.None).WaitAsync(Wait);

        result.ExitCode.Should().Be(0);
        launcher.Specs.Count(s => s.Args.Contains(TestRunService.LaneFilterH)).Should().Be(1, "H — один процесс");
        var hSpec = launcher.Specs.Single(s => s.Args.Contains(TestRunService.LaneFilterH));
        hSpec.Args.Should().Contain(TestRunService.LaneMaxCpuCountArg, "одна xunit-сборка за раз")
            .And.NotContain(TestRunService.MaxCpuCountArg, "-m:6 давал 6 одновременных vstest из 40 сборок");
    }

    // Потолок полосы A с поправкой на соседние полосы: H и N держат бюджет шарда каждый —
    // формула не должна считать их ядра и память свободными (Major 2 из R-В2-P2 2026-12-07)
    [Fact]
    public void Полосы_ПотолокПолосыА_УчитываетHиN()
    {
        // 24 ядра, тихо (load 0), запас 28 ГиБ: без поправки формула дала бы 6 шардов
        // (24/4; память 28/3,5 = 8 не режет), с поправкой H+N (8 ядер, 7 ГиБ): 16/4 = 4
        var service = new TestRunService(new FakeLauncher(_processes, _ => Ok()), new TestRunsOptions { MonolithShards = 8 },
            new BuildConcurrencyGate(1), TimeSpan.FromSeconds(5), TimeSpan.Zero,
            machine: () => new MachineSnapshot(24, 0.0, 28 * AdaptiveShards.GiB, 28 * AdaptiveShards.GiB));
        service.ShardCountForLanes().Shards.Should().Be(4, "H и N держат бюджет 2 шардов: 8 ядер и 7 ГиБ");
        service.ShardCount().Shards.Should().Be(6, "монолит смотрит на машину без поправки на полосы");

        // Снапшота нет (/proc не читается) — Fallback, поправка не падает
        var noProc = new TestRunService(new FakeLauncher(_processes, _ => Ok()), new TestRunsOptions(),
            new BuildConcurrencyGate(1), TimeSpan.FromSeconds(5), TimeSpan.Zero, machine: () => null);
        noProc.ShardCountForLanes().Shards.Should().Be(3, "нет /proc — фиксированное Fallback-значение");
    }

    // TRX-префиксы полос: у полосы A и её шардов — results-laneA*, H и N — свои; шарды
    // монолита (results-shardN) БЕЗ полосы — ложный [A] у не-полосного прогона (R-В2-P2)
    [Theory]
    [InlineData("results-laneA-shard2_net10.0_1.trx", "A")]
    [InlineData("results-laneA_net10.0_1.trx", "A")]
    [InlineData("results-laneH_net10.0_1.trx", "H")]
    [InlineData("results-laneN_net10.0_1.trx", "N")]
    [InlineData("results-shard1_net10.0_1.trx", null)]
    [InlineData("results_net10.0_1.trx", null)]
    public void TrxLane_ПрефиксыПолос(string file, string? lane) => TestRunService.TrxLane(file).Should().Be(lane);

    // Замок дерева по семействам: dotnet-прогон не мешает vitest в том же дереве (не дерутся
    // за общие артефакты). Второй dotnet — по-прежнему отказ (ОдноДерево_ВторойПрогонПолучаетОтказ)
    [Fact]
    public async Task Полосы_DotnetИVitestВДереве_ОбаИдут()
    {
        Directory.CreateDirectory(Path.Combine(_root, "frontend"));
        // Лаунчеры разные (план по фазе у лаунчера один), но конвейер общий — замок дерева общий:
        // dotnet-прогон спит в фазе Test, vitest успевает пройти целиком рядом
        var dotnetLauncher = new FakeLauncher(_processes, phase => phase == TestRunPhase.Test ? new Script(Sleep: true) : Ok());
        var vitestLauncher = new FakeLauncher(_processes, phase => phase switch
        {
            TestRunPhase.List => Ok("vitest-list-two.txt"),
            _ => new Script("vitest-default.txt", 1),
        })
        { JsonReport = "vitest-report.json" };
        var pipeline = new PhasePipeline(new BuildConcurrencyGate(2), TimeSpan.FromSeconds(5));
        var dotnetService = new TestRunService(dotnetLauncher, new TestRunsOptions(), pipeline,
            TimeSpan.FromSeconds(5), null, machine: () => Quiet);
        var vitestService = new TestRunService(vitestLauncher, new TestRunsOptions(), pipeline,
            TimeSpan.FromSeconds(5), null, machine: () => Quiet);
        using var cts = new CancellationTokenSource();

        var dotnetRun = dotnetService.RunDotnetAsync(MonolithRequest(), null, cts.Token);
        await dotnetLauncher.SleepStarted.Task.WaitAsync(Wait);

        var vitestResult = await vitestService.RunAsync(VitestRequest(), null, CancellationToken.None).WaitAsync(Wait);

        vitestResult.Refusal.Should().BeNull("vitest идёт рядом с dotnet-прогоном в том же дереве");
        vitestResult.ExitCode.Should().Be(1);

        cts.Cancel();
        await dotnetRun.WaitAsync(Wait);
    }

    // Сводка без потерь: три полосы по 50 исходов каждая — 150 в счётчике, ничего не задвоилось
    // и не потерялось. Полоса A одним процессом (n=1 — машина 4 ядра под нагрузкой)
    [Fact]
    public async Task Полосы_3ПолосыПоПолсотниРезультатов_150ВСводке()
    {
        var launcher = new FakeLauncher(_processes, phase => phase switch
        {
            TestRunPhase.Build => Ok(),
            TestRunPhase.List => Ok("list-tests.txt"),
            _ => new Script("console-lanes.txt", 0),
        });
        // 4 ядра под нагрузкой → n = min(2, max(1, 4/4)) = 1: полоса A одним процессом
        var busy4 = new MachineSnapshot(4, 100, 31 * AdaptiveShards.GiB);
        var service = new TestRunService(launcher, new TestRunsOptions(), new BuildConcurrencyGate(2),
            TimeSpan.FromSeconds(5), TimeSpan.Zero, machine: () => busy4);

        var result = await service.RunDotnetAsync(SolutionRequest(), null, CancellationToken.None).WaitAsync(Wait);

        result.ExitCode.Should().Be(0);
        result.Counts.Should().Be(new TestCounts(Passed: 150, Failed: 0, Skipped: 0), "3 полосы × 50 исходов");
        result.Total.Should().Be(7, "общее число — из подсчёта всего решения");
        result.Timings!.Lanes.Should().HaveCount(3).And.OnlyContain(l => l.ExitCode == 0 && !l.Aborted && l.Error == null);
    }

    // Падение одной полосы (красный прогон полосы) — остальные доходят, общий исход красный,
    // исключения наружу нет
    [Fact]
    public async Task Полосы_ПадениеОднойПолосы_ОстальныеДоходят()
    {
        // Полоса H — красный прогон (упавшие из console-normal), полосы A и N — зелёные
        var launcher = new FakeLauncher(_processes, phase => phase switch
        {
            TestRunPhase.Build => Ok(),
            TestRunPhase.List => Ok("list-tests.txt"),
            _ => new Script("console-normal.txt", 0),
        }, "results-failed.trx", "results-passed.trx")
        {
            PlanBySpec = spec => spec.Args.Contains(TestRunService.LaneFilterH)
                ? new Script("console-normal.txt", 1)
                : new Script("console-normal.txt", 0),
        };
        var service = Service(launcher, new BuildConcurrencyGate(2));

        var result = await service.RunDotnetAsync(SolutionRequest(), null, CancellationToken.None).WaitAsync(Wait);
        result.Counts.Failed.Should().BeGreaterThan(0);
        result.Timings!.Lanes.Should().HaveCount(3).And.OnlyContain(l => !l.Aborted && l.Error == null);
        result.Timings.Lanes!.Single(l => l.Name == "H").ExitCode.Should().Be(1);
        result.Timings.Lanes!.Where(l => l.Name != "H").Should().OnlyContain(l => l.ExitCode == 0);
    }

    // Сбой запуска одной полосы (нет dotnet / отказ среды) — красная полоса с текстом, остальные
    // доходят, исключение наружу не выходит
    [Fact]
    public async Task Полосы_СбойЗапускаПолосы_КраснаяПолосаОстальныеДоходят()
    {
        // Бросает только процесс полосы H (по её фильтру); сборка, подсчёт и полосы A, N идут
        var launcher = new FakeLauncher(_processes, phase => phase switch
        {
            TestRunPhase.Build => Ok(),
            TestRunPhase.List => Ok("list-tests.txt"),
            _ => new Script("console-normal.txt", 0),
        })
        {
            ThrowOn = spec => spec.Args.Contains(TestRunService.LaneFilterH),
        };
        var service = Service(launcher, new BuildConcurrencyGate(2));

        var result = await service.RunDotnetAsync(SolutionRequest(), null, CancellationToken.None).WaitAsync(Wait);

        result.ExitCode.Should().BeNull("полоса H не вернула код выхода — сбой запуска");
        result.Timings!.Lanes!.Single(l => l.Name == "H").Error.Should().Contain("dotnet не найден");
        result.Timings.Lanes!.Where(l => l.Name != "H").Should().OnlyContain(l => l.ExitCode == 0 && l.Error == null);
        service.FormatResult(result).Should().Contain("полоса «H» не запустилась (dotnet не найден)");
    }

    // Гашение по потолку: полосы не успели — сводка называет незаконченные полосы, исключений нет
    [Fact]
    public async Task Полосы_Потолок_НезаконченныеПолосыВСводке()
    {
        var launcher = new FakeLauncher(_processes, phase => phase == TestRunPhase.Test ? new Script(Sleep: true) : Ok());
        var service = Service(launcher, new BuildConcurrencyGate(2), ceilingSeconds: 1);

        var result = await service.RunDotnetAsync(SolutionRequest(), null, CancellationToken.None).WaitAsync(Wait);

        result.TimedOut.Should().BeTrue();
        launcher.Killed.Task.IsCompleted.Should().BeTrue("полосы гасятся по потолку");
        result.Timings!.Lanes.Should().HaveCount(3).And.OnlyContain(l => l.Aborted);
        service.FormatResult(result).Should().Contain("Не закончены: A, H, N");
    }

    // Один слот гейта на весь прогон решения: при лимите 1 чужая сборка в другом дереве ждёт
    // до конца прогона, второй слот (семафор) не заводится
    [Fact]
    public async Task Полосы_ГейтЛимит1_ЧужаяСборкаЖдётДоКонцаПрогона()
    {
        var other = Path.Combine(Path.GetTempPath(), "ccs-lanes-gate-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(other);
        File.WriteAllText(Path.Combine(other, "App.csproj"), "<Project Sdk=\"Microsoft.NET.Sdk\" />");
        var gate = new BuildConcurrencyGate(1);
        var events = new ConcurrentQueue<string>();
        var launcher = new FakeLauncher(_processes, phase => phase == TestRunPhase.Test ? new Script(Sleep: true) : Ok())
        {
            Events = events,
            OnStart = spec => events.Enqueue(spec.WorkingDirectory == other ? "start:other" : "start:run"),
        };
        var pipeline = new PhasePipeline(gate, TimeSpan.FromSeconds(5));
        var tests = new TestRunService(launcher, new TestRunsOptions(), pipeline, TimeSpan.FromSeconds(5), null,
            machine: () => Quiet);
        var build = new DotnetBuildService(launcher, new TestRunsOptions(), pipeline, TimeSpan.Zero, (_, _, _) => null);
        using var cts = new CancellationTokenSource();

        var run = tests.RunDotnetAsync(SolutionRequest(), null, cts.Token);
        await launcher.SleepStarted.Task.WaitAsync(Wait);
        gate.Available.Should().Be(0, "весь прогон держит единственный слот");

        var buildRun = build.RunAsync(new DotnetBuildRequest(NewProject(), other, "sess-2", "App.csproj"),
            _ => { }, CancellationToken.None);
        cts.Cancel();
        await run.WaitAsync(Wait);
        var buildResult = await buildRun.WaitAsync(Wait);
        buildResult.Refusal.Should().BeNull("после конца прогона слот освободился и сборка прошла");
        // «Чужая сборка ждёт слот» — порядок стартов и гашений, а не окно ожидания: сборка
        // стартует строго после гашения процессов прогона; сборка, начавшаяся при живом
        // прогоне (слот не держится), вклинилась бы раньше и последним событием стала kill
        events.Should().NotBeEmpty();
        events.Last().Should().Be("start:other", "чужая сборка — после гашения прогоона, слот держится до конца");
        events.Contains("kill").Should().BeTrue("прогон при отмене гасится через launcher.Kill");
        Directory.Delete(other, recursive: true);
    }

    // --- учёт полных прогонов до L2 (В2-G1) ---

    // Сервис с журналом: SolutionLanes=false — обычный конвейер build/list/test
    // (полосы решения — предмет тестов полос, не этого)
    private TestRunService LedgerService(FakeLauncher launcher, string dir) =>
        new(launcher, new TestRunsOptions { SolutionLanes = false, FullRunsDirectory = dir }, new BuildConcurrencyGate(1),
            TimeSpan.FromSeconds(5), TimeSpan.Zero, machine: () => Quiet,
            fullRuns: new FullRunLedger(null) { GitHead = _ => ("feat/x", "abc1234") });

    private TestRunRequest FullRequest(string? filter = null, string target = "backend/ClaudeHomeServer.slnx") =>
        new(NewProject(), _root, "sess-full", Target: target, Filter: filter);

    [Fact]
    public async Task ПолныйПрогон_СтрокаВЖурнале_ИОтклонениеВСводке()
    {
        var dir = Path.Combine(_root, "full-runs");
        var launcher = RealRun(testExit: 0);
        var service = LedgerService(launcher, dir);

        var result = await service.RunDotnetAsync(FullRequest(), null, CancellationToken.None).WaitAsync(Wait);

        result.FullSolutionRun.Should().BeTrue();
        result.ExitCode.Should().Be(0);
        var lines = File.ReadAllLines(Path.Combine(dir, FullRunLedger.FileName));
        lines.Length.Should().Be(1);
        var json = JsonDocument.Parse(lines[0]).RootElement;
        json.GetProperty("at").GetString().Should().NotBeNullOrEmpty();
        json.GetProperty("sessionId").GetString().Should().Be("sess-full");
        json.GetProperty("tree").GetString().Should().Be(_root);
        json.GetProperty("branch").GetString().Should().Be("feat/x");
        json.GetProperty("headSha").GetString().Should().Be("abc1234");
        json.GetProperty("target").GetString().Should().Be("backend/ClaudeHomeServer.slnx");
        json.GetProperty("outcome").GetString().Should().Be("success");
        service.FormatResult(result).Should().Contain(TestRunSummaryFormatter.FullRunNote,
            "сводка полного прогона называет отклонение от процесса");
    }

    [Fact]
    public async Task ПрогонПроектаИлиСФильтром_ЗаписейНет()
    {
        var dir = Path.Combine(_root, "full-runs-none");
        var launcher = RealRun(testExit: 0);
        var service = LedgerService(launcher, dir);

        await service.RunDotnetAsync(Request(), null, CancellationToken.None).WaitAsync(Wait);
        await service.RunDotnetAsync(FullRequest(filter: "FullyQualifiedName~X"), null, CancellationToken.None).WaitAsync(Wait);
        await service.RunDotnetAsync(FullRequest(target: "backend/affected.slnx"), null, CancellationToken.None).WaitAsync(Wait);

        File.Exists(Path.Combine(dir, FullRunLedger.FileName)).Should().BeFalse(
            "полный — только backend/ClaudeHomeServer.slnx без filter: affected.slnx и прогоны с filter не пишутся");
    }

    // Сбой записи в журнал (каталог недоступен, шов бросил) — прогон и сводка целы,
    // исключение наружу не выходит
    [Fact]
    public async Task СбойЗаписиЖурнала_ПрогонИСводкаЦелы()
    {
        var launcher = RealRun(testExit: 0);
        var ledger = new FullRunLedger(null)
        {
            GitHead = _ => ("feat/x", "abc1234"),
            Write = _ => throw new IOException("каталог недоступен"),
        };
        var service = new TestRunService(launcher, new TestRunsOptions { SolutionLanes = false }, new BuildConcurrencyGate(1),
            TimeSpan.FromSeconds(5), TimeSpan.Zero, machine: () => Quiet, fullRuns: ledger);

        var result = await service.RunDotnetAsync(FullRequest(), null, CancellationToken.None).WaitAsync(Wait);

        result.Refusal.Should().BeNull("сбой записи журнал не возвращает отказом");
        result.Phase.Should().Be(TestRunPhase.Test);
        result.ExitCode.Should().Be(0);
        service.FormatResult(result).Should().Contain("dotnet test: все тесты прошли")
            .And.Contain(TestRunSummaryFormatter.FullRunNote);
    }

    // --- журнал полных прогонов: параллельная запись и исходы ---
    [Fact]
    public void ИсходПрогона_Строкой()
    {
        TestRunResult Base(string? refusal, bool cancelled = false, bool timedOut = false, int? exit = null) =>
            new(refusal, exit, cancelled, timedOut, TimeSpan.Zero, []);
        FullRunLedger.OutcomeOf(Base(null, exit: 0)).Should().Be("success");
        FullRunLedger.OutcomeOf(Base(null, exit: 1)).Should().Be("failed");
        FullRunLedger.OutcomeOf(Base(null, cancelled: true, exit: null)).Should().Be("cancelled");
        FullRunLedger.OutcomeOf(Base(null, timedOut: true, exit: null)).Should().Be("timeout");
        FullRunLedger.OutcomeOf(Base("дерево занято")).Should().Be("refused");
    }

    // Два одновременных полных прогона в разных деревьях — обе строки целиком без перемешивания.
    // Все 20 задач через TCS-барьер стартуют одновременно; лок на путь файла держит строки
    [Fact]
    public async Task ДвадцатьПараллельныхЗаписей_СтрокиЦелые()
    {
        var dir = Path.Combine(_root, "full-runs-parallel");
        var ledger = new FullRunLedger(null) { GitHead = _ => (null, null) };
        var ready = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var counter = 0;
        var workers = Enumerable.Range(0, 20).Select(i => Task.Run(() =>
        {
            // Обратный барьер: последний добравшийся снимает всех — Task.Delay нет
            if (Interlocked.Increment(ref counter) == 20) ready.TrySetResult();
            ready.Task.Wait();
            ledger.Append(dir, "s" + i, _root, "backend/ClaudeHomeServer.slnx",
                new TestRunResult(null, 0, false, false, TimeSpan.Zero, []));
        })).ToArray();
        await Task.WhenAll(workers).WaitAsync(Wait);

        var lines = File.ReadAllLines(Path.Combine(dir, FullRunLedger.FileName));
        lines.Should().HaveCount(20);
        lines.Should().OnlyContain(line => JsonDocument.Parse(line).RootElement.GetProperty("sessionId").GetString()!.StartsWith("s"),
            "каждая строка — валидный JSON (без перемешивания под блокировкой)");
    }

    [Fact]
    public void КаталогNull_ЗаписиНет()
    {
        var ledger = new FullRunLedger(null) { GitHead = _ => ("b", "c") };
        FluentActions.Invoking(() => ledger.Append(null, "s", _root, "backend/ClaudeHomeServer.slnx",
            new TestRunResult(null, 0, false, false, TimeSpan.Zero, []))).Should().NotThrow();
        File.Exists(Path.Combine(_root, FullRunLedger.FileName)).Should().BeFalse();
    }
}


