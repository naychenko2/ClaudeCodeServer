using System.Collections.Concurrent;
using System.Diagnostics;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.Composition;
using ClaudeHomeServer.Services.Execution;
using ClaudeHomeServer.Services.TestRuns;
using FluentAssertions;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;

namespace ClaudeHomeServer.Tests.Services.TestRuns;

/// <summary>
/// Предгейт шага (ITaskPregate): проверки идут только из конфига Pregate:*, красная — по коду
/// выхода с текстом предупреждения компилятора, пропуск по WhenChanged, занятое дерево, шов
/// не регистрируется у выключенной подсистемы. Процесс подменяет лаунчер-заглушка: её вывод и
/// код выхода решает функция от spec (в частности — от наличия -warnaserror в аргументах).
/// </summary>
public class PregateServiceTests : IDisposable
{
    private readonly string _root = Path.Combine(Path.GetTempPath(), "ccs-pregate-" + Guid.NewGuid().ToString("N"));
    private readonly List<Process> _processes = [];

    public PregateServiceTests() => Directory.CreateDirectory(_root);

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

    private sealed class FakeLauncher(List<Process> processes, string root, Func<ProcessSpec, (string Output, int Exit)> behave)
        : IProcessLauncher, ILauncherFactory
    {
        public ConcurrentQueue<ProcessSpec> Specs { get; } = new();

        public bool IsSandboxed => false;
        public bool TargetIsWindows => OperatingSystem.IsWindows();
        public IPathMapper Paths => IdentityPathMapper.Instance;
        public string ClaudeCliCommand => "claude";
        public string HostTempDir => Path.GetTempPath();
        public string? McpApiUrlOverride => null;

        public IProcessLauncher Local => this;
        public IProcessLauncher ForOwner(string? ownerId) => this;
        public IProcessLauncher ForProject(Project project) => this;

        public Process Start(ProcessSpec spec)
        {
            Specs.Enqueue(spec);
            var (output, exit) = behave(spec);
            var file = Path.Combine(root, Guid.NewGuid().ToString("N") + ".out");
            File.WriteAllText(file, output);
            var win = OperatingSystem.IsWindows();
            var command = win ? $"type \"{file}\" & exit {exit}" : $"cat '{file}'; exit {exit}";
            var process = LocalProcessRunner.Instance.Start(new ProcessSpec
            {
                FileName = win ? "cmd.exe" : "/bin/sh",
                Args = win ? ["/c", command] : ["-c", command],
                WorkingDirectory = root,
                StdioEncoding = spec.StdioEncoding,
                RedirectStdin = false,
                Track = false,
            });
            lock (processes) processes.Add(process);
            return process;
        }

        public void Kill(Process process, string? turnId = null)
        {
            try { process.Kill(entireProcessTree: true); } catch { /* уже мёртв */ }
        }

        public int EstimateCommandLineLength(ProcessSpec spec) => 0;
    }

    private Project NewProject() => new() { Id = "p1", OwnerId = "u1", Name = "Предгейт", RootPath = _root };

    // Лаунчер тестов полос: старт проверки задерживается на delayMs (длительность проверке задаёт
    // пауза старта, сам процесс мгновенный — «cat файл; exit»), одновременные запуски считает счётчик
    // с максимумом; счётчик ведёт всю фазу работы проверки — от входа в Start до запуска процесса.
    // Сигналы «стартовала» — TCS по имени команды: ожидание — await TCS, без Task.Delay
    private sealed class LaneLauncher(List<Process> processes, string root, int delayMs,
        Func<ProcessSpec, (string Output, int Exit)>? behave = null) : IProcessLauncher, ILauncherFactory
    {
        private readonly object _gate = new();
        private int _running, _max;

        // Максимум одновременно идущих проверок (наблюдаемая параллельность)
        public int MaxRunning { get { lock (_gate) return _max; } }
        public ConcurrentQueue<ProcessSpec> Specs { get; } = new();

        // Старт проверки с этим именем команды завершает её TCS
        public Dictionary<string, TaskCompletionSource> Started { get; } = new(StringComparer.Ordinal);

        // Конец фазы работы проверки (по нему ловится последовательность внутри полосы)
        public Dictionary<string, TaskCompletionSource> Finished { get; } = new(StringComparer.Ordinal);

        public bool IsSandboxed => false;
        public bool TargetIsWindows => OperatingSystem.IsWindows();
        public IPathMapper Paths => IdentityPathMapper.Instance;
        public string ClaudeCliCommand => "claude";
        public string HostTempDir => Path.GetTempPath();
        public string? McpApiUrlOverride => null;

        public IProcessLauncher Local => this;
        public IProcessLauncher ForOwner(string? ownerId) => this;
        public IProcessLauncher ForProject(Project project) => this;

        public Process Start(ProcessSpec spec)
        {
            Specs.Enqueue(spec);
            lock (_gate)
            {
                if (Started.TryGetValue(spec.FileName, out var started)) started.TrySetResult();
                _running++;
                if (_running > _max) _max = _running;
            }
            // «Работа» проверки — пауза старта; процесс запускается после неё и мгновенно выходит
            Thread.Sleep(delayMs);
            var (output, exit) = behave?.Invoke(spec) ?? ("ok", 0);
            var file = Path.Combine(root, Guid.NewGuid().ToString("N") + ".out");
            File.WriteAllText(file, output);
            var win = OperatingSystem.IsWindows();
            var command = win ? $"type \"{file}\" & exit {exit}" : $"cat '{file}'; exit {exit}";
            var process = LocalProcessRunner.Instance.Start(new ProcessSpec
            {
                FileName = win ? "cmd.exe" : "/bin/sh",
                Args = win ? ["/c", command] : ["-c", command],
                WorkingDirectory = root,
                StdioEncoding = spec.StdioEncoding,
                RedirectStdin = false,
                Track = false,
            });
            lock (processes) processes.Add(process);
            // Фаза работы проверки закончена (сам процесс мгновенный): счётчик можно гасить сразу,
            // не дожидаясь выхода процесса — обратно в Start другой проверки мы всё равно не
            // попали бы раньше его слота в гейте
            lock (_gate)
            {
                _running--;
                if (Finished.TryGetValue(spec.FileName, out var finished)) finished.TrySetResult();
            }
            return process;
        }

        public void Kill(Process process, string? turnId = null)
        {
            try { process.Kill(entireProcessTree: true); } catch { /* уже мёртв */ }
        }

        public int EstimateCommandLineLength(ProcessSpec spec) => 0;
    }

    private PregateRequest Request(IReadOnlyCollection<string>? changed = null) =>
        new(NewProject(), _root, "sess-1", changed);

    private static PregateCheckOptions Check(string name, string command = "dotnet", string[]? args = null,
        string[]? whenChanged = null, string workingDirectory = ".", string lane = "") =>
        new()
        {
            Name = name,
            Command = command,
            Args = [.. args ?? []],
            WhenChanged = [.. whenChanged ?? []],
            WorkingDirectory = workingDirectory,
            Lane = lane,
        };

    private PregateService Service(FakeLauncher launcher, params PregateCheckOptions[] checks) =>
        Service(launcher, new PhasePipeline(new BuildConcurrencyGate(2), TimeSpan.FromSeconds(5)), checks);

    // Оверлоад с видимым конвейером: тесты отпечатка читают Fingerprints после прогона
    private PregateService Service(FakeLauncher launcher, PhasePipeline pipeline, params PregateCheckOptions[] checks) =>
        new(launcher, new TestRunsOptions(), new PregateOptions { Checks = [.. checks] }, pipeline);

    private FakeLauncher Launcher(Func<ProcessSpec, (string, int)> behave) => new(_processes, _root, behave);

    // Env проверки доезжает до процесса; служебные ключи разбора вывода конфиг не перебивает
    [Fact]
    public async Task Env_ИзКонфигаВПроцесс_СлужебныеКлючиПоверх()
    {
        var launcher = Launcher(_ => ("ok", 0));
        var check = Check("быстрые тесты") with
        {
            Env = new() { ["CCS_TEST_SHARDS_ADAPTIVE"] = "backend/ClaudeHomeServer.Tests=4", ["DOTNET_CLI_UI_LANGUAGE"] = "ru" },
        };

        var verdict = await Service(launcher, check).RunAsync(Request(), CancellationToken.None);

        verdict.IsGreen.Should().BeTrue();
        var env = launcher.Specs.Single().Env!;
        env["CCS_TEST_SHARDS_ADAPTIVE"].Should().Be("backend/ClaudeHomeServer.Tests=4");
        env["DOTNET_CLI_UI_LANGUAGE"].Should().Be("en", "разбор «error CS…» держится на английском выводе");
        env["DOTNET_NOLOGO"].Should().Be("1");
        PregateService.ProcessEnv(Check("build")).Keys.Should().BeEquivalentTo(["DOTNET_CLI_UI_LANGUAGE", "DOTNET_NOLOGO"]);
    }

    [Fact]
    public async Task AllChecksExitZero_VerdictGreen()
    {
        var launcher = Launcher(_ => ("всё хорошо", 0));
        var service = Service(launcher, Check("tsc", "npx", ["tsc", "-b"]), Check("build"));

        var verdict = await service.RunAsync(Request(), CancellationToken.None);

        verdict.IsGreen.Should().BeTrue();
        verdict.Checks.Select(c => c.Status).Should().OnlyContain(s => s == PregateStatus.Green);
        launcher.Specs.Select(s => s.FileName).Should().Equal("npx", "dotnet");
        launcher.Specs.Should().OnlyContain(s => s.Heavy, "проверки идут слотом очереди сборок");
    }

    [Fact]
    public async Task BuildWithWarning_VerdictRedWithCompilerWarningText()
    {
        // Сборка падает на предупреждении только при -warnaserror: без флага вердикт был бы зелёным
        const string warning = "Foo.cs(12,9): warning CS8618: Non-nullable property 'Bar' must contain a non-null value";
        var launcher = Launcher(spec => spec.Args.Contains("-warnaserror") ? (warning + "\nBuild FAILED.", 1) : ("Build succeeded.", 0));
        var service = Service(launcher, Check("build -warnaserror", args: ["build", "-warnaserror"]));

        var verdict = await service.RunAsync(Request(), CancellationToken.None);

        verdict.IsGreen.Should().BeFalse();
        var check = verdict.Checks.Should().ContainSingle().Subject;
        check.Status.Should().Be(PregateStatus.Red);
        check.Detail.Should().Contain("warning CS8618").And.Contain("код выхода 1");
    }

    [Fact]
    public async Task WhenChangedDoesNotMatch_CheckSkippedAndNotStarted()
    {
        var launcher = Launcher(_ => ("", 1));
        var service = Service(launcher, Check("tsc", whenChanged: ["frontend/"]));

        var verdict = await service.RunAsync(Request(["backend/ClaudeHomeServer/Program.cs"]), CancellationToken.None);

        verdict.IsGreen.Should().BeTrue();
        verdict.Checks.Should().ContainSingle().Which.Status.Should().Be(PregateStatus.Skipped);
        launcher.Specs.Should().BeEmpty();
    }

    [Fact]
    public async Task ВыполненнаяПроверка_СДлительностью_ПропущеннаяБезНеё()
    {
        // Базовая линия скорости гейта меряется по ElapsedSeconds: у зелёной и красной — число, у пропущенной — null
        var launcher = Launcher(spec => spec.FileName == "npx" ? ("ok", 0) : ("error CS1002", 1));
        var service = Service(launcher, Check("tsc", "npx", ["tsc", "-b"]), Check("build"),
            Check("lint", whenChanged: ["frontend/"]));

        var verdict = await service.RunAsync(Request(["backend/X.cs"]), CancellationToken.None);

        verdict.Checks.Select(c => c.Status).Should().Equal(PregateStatus.Green, PregateStatus.Red, PregateStatus.Skipped);
        verdict.Checks[0].ElapsedSeconds.Should().BeGreaterThan(0);
        verdict.Checks[1].ElapsedSeconds.Should().BeGreaterThan(0);
        verdict.Checks[2].ElapsedSeconds.Should().BeNull();
    }

    [Fact]
    public async Task WhenChangedMatches_CheckRuns()
    {
        var launcher = Launcher(_ => ("", 0));
        var service = Service(launcher, Check("tsc", whenChanged: ["frontend/"]));

        var verdict = await service.RunAsync(Request(["frontend\\src\\App.tsx"]), CancellationToken.None);

        verdict.Checks.Should().ContainSingle().Which.Status.Should().Be(PregateStatus.Green);
        launcher.Specs.Should().ContainSingle();
    }

    [Fact]
    public async Task ProcessCheckScriptMissingInTree_NotRunWithoutLaunching_AndVerdictIsUnmeasured()
    {
        var launcher = Launcher(_ => ("can't open file", 2));
        var service = Service(launcher, Check("быстрые тесты", "python3", ["-I", "scripts/test-shards.py", "--run-fast"]));

        var verdict = await service.RunAsync(Request(), CancellationToken.None);

        var check = verdict.Checks.Should().ContainSingle().Subject;
        check.Status.Should().Be(PregateStatus.NotRun);
        check.Detail.Should().Be("нет файла scripts/test-shards.py в этом дереве");
        launcher.Specs.Should().BeEmpty("процесс не стартует, красного нет");
        verdict.IsGreen.Should().BeTrue();
        verdict.Unmeasured.Should().NotBeNull("вердикт не записывается ни зелёным, ни красным — серия не растёт");
    }

    [Fact]
    public async Task ProcessCheckScriptPresentInTree_Runs()
    {
        Directory.CreateDirectory(Path.Combine(_root, "scripts"));
        File.WriteAllText(Path.Combine(_root, "scripts", "test-shards.py"), "");
        var launcher = Launcher(_ => ("", 0));
        var service = Service(launcher, Check("быстрые тесты", "python3", ["-I", "scripts/test-shards.py"]));

        var verdict = await service.RunAsync(Request(), CancellationToken.None);

        verdict.Checks.Should().ContainSingle().Which.Status.Should().Be(PregateStatus.Green);
        launcher.Specs.Should().ContainSingle();
    }

    [Theory]
    [InlineData("https://example.com/lint")]
    [InlineData("/opt/ci/lint.sh")]
    [InlineData("echo a/b c")]
    public async Task ProcessCheckArgIsNotRelativePath_Runs(string arg)
    {
        var launcher = Launcher(_ => ("", 0));
        var service = Service(launcher, Check("проверка", "python3", [arg]));

        var verdict = await service.RunAsync(Request(), CancellationToken.None);

        verdict.Checks.Should().ContainSingle().Which.Status.Should().NotBe(PregateStatus.NotRun);
        launcher.Specs.Should().ContainSingle();
    }

    [Fact]
    public async Task ProcessCheckArgIsExistingDirectory_Runs()
    {
        Directory.CreateDirectory(Path.Combine(_root, "scripts", "sub"));
        var launcher = Launcher(_ => ("", 0));
        var service = Service(launcher, Check("проверка", "python3", ["scripts/sub"]));

        var verdict = await service.RunAsync(Request(), CancellationToken.None);

        verdict.Checks.Should().ContainSingle().Which.Status.Should().Be(PregateStatus.Green);
        launcher.Specs.Should().ContainSingle();
    }

    [Fact]
    public async Task NoChecksConfigured_GreenWithoutLaunching()
    {
        var launcher = Launcher(_ => ("", 1));

        var verdict = await Service(launcher).RunAsync(Request(), CancellationToken.None);

        verdict.IsGreen.Should().BeTrue();
        verdict.Checks.Should().BeEmpty();
        launcher.Specs.Should().BeEmpty();
    }

    [Fact]
    public async Task WorkingDirectoryEscapesTree_CheckRedWithoutLaunching()
    {
        var launcher = Launcher(_ => ("", 0));
        var service = Service(launcher, Check("evil", workingDirectory: "../outside"));

        var verdict = await service.RunAsync(Request(), CancellationToken.None);

        verdict.IsGreen.Should().BeFalse();
        launcher.Specs.Should().BeEmpty();
    }

    [Fact]
    [Trait("Category", "Slow")]
    public async Task СуммаПроверокДлиннееПотолка_ОдинПотолокНаПрогон_RefusedСВыполненными()
    {
        // Потолок 4 с, каждая проверка 1,5 с: первая укладывается с запасом 2,5 с даже под нагрузкой, а четыре вместе
        // (6 с) не помещаются с запасом 2 с — потолок обязан быть общим. Пропущенная проверка выполненной не считается
        var launcher = Launcher(_ => { Thread.Sleep(1500); return ("ok", 0); });
        var service = new PregateService(launcher, new TestRunsOptions { CeilingSeconds = 4 },
            new PregateOptions { Checks = [Check("skip", whenChanged: ["nope/"]), Check("c1"), Check("c2"), Check("c3"), Check("c4")] },
            new PhasePipeline(new BuildConcurrencyGate(2), TimeSpan.FromSeconds(5)));

        var verdict = await service.RunAsync(Request(["src/a.cs"]), CancellationToken.None);

        verdict.IsGreen.Should().BeFalse();
        verdict.Refusal.Should().Contain("общий потолок").And.Contain("Уже выполнено").And.Contain("c1");
        verdict.Refusal.Should().NotContain("skip — Skipped", "пропущенная проверка не выполнялась").And.Contain("Пропущено");
        verdict.Checks.Should().NotBeEmpty().And.HaveCountLessThan(5);
        verdict.Checks.Select(c => c.Name).Should().StartWith(["skip", "c1"]);
    }

    [Fact]
    public async Task TreeBusy_RefusedAndRed()
    {
        var launcher = Launcher(_ => ("", 0));
        var pipeline = new PhasePipeline(new BuildConcurrencyGate(2), TimeSpan.FromSeconds(5));
        var service = new PregateService(launcher, new TestRunsOptions(),
            new PregateOptions { Checks = [Check("build")] }, pipeline);

        using (pipeline.TryLockTree(_root, PhasePipeline.DotnetFamily))
        {
            var verdict = await service.RunAsync(Request(), CancellationToken.None);

            verdict.IsGreen.Should().BeFalse();
            verdict.Refusal.Should().Contain("уже идёт сборка");
            launcher.Specs.Should().BeEmpty();
        }
    }

    [Fact]
    public async Task ChangedFilesOutsideEveryZone_AllSkipped_NothingApplicable()
    {
        var launcher = Launcher(_ => ("", 0));
        var service = Service(launcher, Check("tsc", whenChanged: ["frontend/"]), Check("build", whenChanged: ["backend/"]));

        var verdict = await service.RunAsync(Request(["docs/заметка.md"]), CancellationToken.None);

        verdict.Checks.Should().OnlyContain(c => c.Status == PregateStatus.Skipped);
        verdict.NothingApplicable.Should().BeTrue();
        verdict.Unmeasured.Should().BeNull();
        launcher.Specs.Should().BeEmpty();
    }

    [Fact]
    public async Task OneZoneHit_VerdictConclusive()
    {
        var service = Service(Launcher(_ => ("", 0)), Check("tsc", whenChanged: ["frontend/"]), Check("build", whenChanged: ["backend/"]));

        var verdict = await service.RunAsync(Request(["backend/x.cs"]), CancellationToken.None);

        verdict.NothingApplicable.Should().BeFalse();
        verdict.Unmeasured.Should().BeNull();
        verdict.IsGreen.Should().BeTrue();
    }

    [Fact]
    public async Task UiProbeWithoutMeasurement_IsNotRun_AndMakesVerdictUnmeasured()
    {
        var service = Service(Launcher(_ => ("", 0)),
            Check("tsc"), new PregateCheckOptions { Name = "ui", Kind = PregateCheckOptions.KindUiProbe });

        var verdict = await service.RunAsync(Request(["frontend/a.tsx"]), CancellationToken.None);

        verdict.Checks.Single(c => c.Name == "ui").Status.Should().Be(PregateStatus.NotRun);
        verdict.Unmeasured.Should().Contain("ui").And.Contain("маршрут не задан");
        verdict.NothingApplicable.Should().BeFalse();
    }

    [Fact]
    public async Task UiProbeWithRoutesButNoProbeService_IsNotRun()
    {
        var service = Service(Launcher(_ => ("", 0)), new PregateCheckOptions { Name = "ui", Kind = PregateCheckOptions.KindUiProbe });

        var verdict = await service.RunAsync(Request(["frontend/a.tsx"]) with { UiRoutes = ["/#/ui-kit"] }, CancellationToken.None);

        verdict.Checks.Single().Should().Match<PregateCheckResult>(c => c.Status == PregateStatus.NotRun && c.Detail.Contains("недоступен"));
    }

    [Fact]
    public void Verdict_RedWinsOverNotRun_AndEmptySetStaysConclusive()
    {
        new PregateVerdict([new("a", PregateStatus.Red, "x"), new("b", PregateStatus.NotRun, "y")]).Unmeasured.Should().BeNull();
        new PregateVerdict([]).Unmeasured.Should().BeNull();
        new PregateVerdict([]).NothingApplicable.Should().BeFalse();
    }

    [Fact]
    public void Options_ReadOnlyFromPregateSection_NoBuiltInChecks()
    {
        PregateOptions.From(new ConfigurationBuilder().Build()).Checks.Should().BeEmpty("в коде зашитых проверок нет");

        var config = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
        {
            // Набор проверок — объект по имени проверки: имя = ключ (не индекс!)
            ["Pregate:Checks:tsc:Command"] = "npx",
            ["Pregate:Checks:tsc:Args:0"] = "tsc",
            ["Pregate:Checks:tsc:Args:1"] = "-b",
            ["Pregate:Checks:tsc:WorkingDirectory"] = "frontend",
            ["Pregate:Checks:tsc:WhenChanged:0"] = "frontend/",
            ["Pregate:Checks:tsc:Lane"] = "front",
            ["Pregate:Checks:ui:Kind"] = "ui-probe",
            ["Pregate:Checks:ui:Origin"] = "http://127.0.0.1:5555",
            ["Pregate:Checks:ui:Viewports:0"] = "360",
            ["Pregate:Checks:ui:Viewports:1"] = "1280",
        }).Build();

        var options = PregateOptions.From(config);

        options.Problem.Should().BeNull();
        options.Checks.Should().HaveCount(2);
        options.Checks[0].Should().BeEquivalentTo(new PregateCheckOptions
        {
            Name = "tsc", Command = "npx", Args = ["tsc", "-b"], WorkingDirectory = "frontend", WhenChanged = ["frontend/"], Lane = "front",
        });
        options.Checks[1].Kind.Should().Be(PregateCheckOptions.KindUiProbe);
        options.Checks[1].Viewports.Should().Equal(360, 1280);
    }

    // === Полосы (В2-B): фронтовые и бэковые проверки идут одновременно под общим гейтом ===

    // Потолок очереди сборок общий на обе полосы: при лимите 1 полосы выполняются строго по одной —
    // наблюдаемый максимум одновременных проверок 1, второго семафора быть не должно (мутация
    // «локальный SemaphoreSlim(2) вместо AcquireAsync» краснит именно этот тест)
    [Fact]
    public async Task Полосы_ЛимитГейта1_МаксимумОдновременныхРовно1()
    {
        var launcher = new LaneLauncher(_processes, _root, delayMs: 400);
        launcher.Started["cmd-front"] = new(TaskCreationOptions.RunContinuationsAsynchronously);
        launcher.Started["cmd-back"] = new(TaskCreationOptions.RunContinuationsAsynchronously);
        var service = new PregateService(launcher, new TestRunsOptions(),
            new PregateOptions { Checks = [
                Check("tsc", "cmd-front") with { Order = 10, Lane = "front" },
                Check("build", "cmd-back") with { Order = 20 }] },
            new PhasePipeline(new BuildConcurrencyGate(1), TimeSpan.FromSeconds(5)));

        var run = service.RunAsync(Request(), CancellationToken.None);
        await launcher.Started["cmd-front"].Task;
        await launcher.Started["cmd-back"].Task; // придёт только после выхода front: слот гейта один
        launcher.MaxRunning.Should().Be(1, "общий потолок тяжёлых — единственный BuildConcurrencyGate");

        var verdict = await run;
        verdict.IsGreen.Should().BeTrue();
        // Порядок старта между полосами не контракт: полосы идут параллельно и делят один
        // слот гейта, кто первым возьмёт — гонка (результаты собираются по индексам Order)
        launcher.Specs.Select(s => s.FileName).Should().BeEquivalentTo("cmd-front", "cmd-back");
    }

    // При лимите 2 полосы пересекаются: обе проверки в работе одновременно
    [Fact]
    public async Task Полосы_ЛимитГейта2_ПолосыПересекаются()
    {
        var launcher = new LaneLauncher(_processes, _root, delayMs: 400);
        launcher.Started["cmd-front"] = new(TaskCreationOptions.RunContinuationsAsynchronously);
        launcher.Started["cmd-back"] = new(TaskCreationOptions.RunContinuationsAsynchronously);
        var service = new PregateService(launcher, new TestRunsOptions(),
            new PregateOptions { Checks = [
                Check("tsc", "cmd-front") with { Order = 10, Lane = "front" },
                Check("build", "cmd-back") with { Order = 20 }] },
            new PhasePipeline(new BuildConcurrencyGate(2), TimeSpan.FromSeconds(5)));

        var run = service.RunAsync(Request(), CancellationToken.None);
        await launcher.Started["cmd-front"].Task;
        await launcher.Started["cmd-back"].Task;
        launcher.MaxRunning.Should().Be(2, "общий потолок 2 — полосы идут одновременно");

        var verdict = await run;
        verdict.IsGreen.Should().BeTrue();
    }

    // Список результатов пишут две полосы — сбор по индексам: ровно N результатов в порядке Order,
    // результат не теряется при любом чередовании полос (50 повторов)
    [Fact]
    public async Task Полосы_ИтогВПорядкеOrder_ГонкаНеТеряетРезультаты()
    {
        for (var repeat = 0; repeat < 50; repeat++)
        {
            var launcher = Launcher(_ => ("ok", 0));
            var service = Service(launcher,
                Check("f1", "cmd1", lane: "front") with { Order = 10 },
                Check("f2", "cmd2", lane: "front") with { Order = 11 },
                Check("f3", "cmd3", lane: "front") with { Order = 12 },
                Check("b1", "cmd4", lane: "back") with { Order = 20 },
                Check("b2", "cmd5", lane: "back") with { Order = 21 },
                Check("b3", "cmd6", lane: "back") with { Order = 22 });

            var verdict = await service.RunAsync(Request(), CancellationToken.None);

            verdict.IsGreen.Should().BeTrue();
            verdict.Checks.Select(c => c.Name).Should().Equal("f1", "f2", "f3", "b1", "b2", "b3");
        }
    }

    // Замок дерева — по ПУТИ, не по экземпляру сервиса: два одновременных предгейта в одном дереве —
    // второй получает отказ «уже идёт сборка»
    [Fact]
    public async Task Полосы_ВТомЖеДеревеВторойПредгейтRefused()
    {
        var launcher = Launcher(_ => ("", 0));
        var pipeline = new PhasePipeline(new BuildConcurrencyGate(2), TimeSpan.FromSeconds(5));
        var options = new PregateOptions { Checks = [Check("build")] };
        var first = new PregateService(launcher, new TestRunsOptions(), options, pipeline);
        var second = new PregateService(launcher, new TestRunsOptions(), options, pipeline);

        using (pipeline.TryLockTree(_root, PhasePipeline.DotnetFamily))
        {
            var verdict = await second.RunAsync(Request(), CancellationToken.None);

            verdict.IsGreen.Should().BeFalse();
            verdict.Refusal.Should().Contain("уже идёт сборка");
            launcher.Specs.Should().BeEmpty("второй предгейт не начал ни одной проверки");
        }
    }

    // Сбой старта проверки в одной полосе (бросающий лаунчер) — Red с текстом, соседняя полоса
    // доходит до результата, исключение из RunAsync наружу не выходит
    [Fact]
    public async Task Полосы_ИсключениеВОднойПолосе_RedВтораяПолосаДоходить()
    {
        var launcher = Launcher(spec => spec.FileName == "cmd-fail"
            ? throw new InvalidOperationException("среда запуска сломалась")
            : ("ok", 0));
        var service = Service(launcher,
            Check("front-лом", "cmd-fail", lane: "front") with { Order = 10 },
            Check("back-ок", "cmd-ok", lane: "back") with { Order = 20 });

        var verdict = await service.RunAsync(Request(), CancellationToken.None);

        verdict.IsGreen.Should().BeFalse();
        var broken = verdict.Checks.Single(c => c.Name == "front-лом");
        broken.Status.Should().Be(PregateStatus.Red);
        broken.Detail.Should().Contain("среда запуска сломалась");
        verdict.Checks.Single(c => c.Name == "back-ок").Status.Should().Be(PregateStatus.Green);
        verdict.Checks.Select(c => c.Name).Should().Equal("front-лом", "back-ок");
    }

    // Внутри полосы проверки строго по Order: идущие --no-build тесты не стартуют, пока идёт
    // сборка (те же bin/obj). Инвариант детерминированный: к моменту старта tests фаза работы
    // build обязана быть закончена — в правильном коде tests стартует только после выхода build,
    // в мутации «полоса без последовательности» tests стартует параллельно с 400-миллисекундной
    // работой build, и инвариант краснеет
    [Fact]
    public async Task Полосы_ВнутриПолосы_BuildЗавершаетсяДоТестов()
    {
        var launcher = new LaneLauncher(_processes, _root, delayMs: 400);
        launcher.Started["cmd-build"] = new(TaskCreationOptions.RunContinuationsAsynchronously);
        launcher.Started["cmd-tests"] = new(TaskCreationOptions.RunContinuationsAsynchronously);
        launcher.Finished["cmd-build"] = new(TaskCreationOptions.RunContinuationsAsynchronously);
        var service = new PregateService(launcher, new TestRunsOptions(),
            new PregateOptions { Checks = [
                Check("build", "cmd-build") with { Order = 30 },
                Check("быстрые тесты", "cmd-tests") with { Order = 35 }] },
            new PhasePipeline(new BuildConcurrencyGate(2), TimeSpan.FromSeconds(5)));

        var run = service.RunAsync(Request(), CancellationToken.None);
        await launcher.Started["cmd-tests"].Task;
        launcher.Finished["cmd-build"].Task.IsCompleted.Should().BeTrue(
            "внутри полосы build обязан закончиться до старта идущих --no-build тестов");

        var verdict = await run;
        verdict.IsGreen.Should().BeTrue();
        launcher.Specs.Select(s => s.FileName).Should().Equal("cmd-build", "cmd-tests");
    }

    // --- Отпечаток успешной проверки-сборки: run_tests после предгейта пропускает сборку ---

    private void Source(string relative, string content = "class A {}")
    {
        var path = Path.Combine(_root, relative);
        Directory.CreateDirectory(Path.GetDirectoryName(path)!);
        File.WriteAllText(path, content);
    }

    // affected.slnx в дереве: пути проектов — относительно его каталога (.cc-attachments/pregate/)
    private void AffectedSolution(params string[] projects)
    {
        var dir = Path.Combine(_root, ".cc-attachments", "pregate");
        Directory.CreateDirectory(dir);
        var items = string.Concat(projects.Select(p => $"<Project Path=\"../../{p}\" />"));
        File.WriteAllText(Path.Combine(dir, "affected.slnx"), $"<Solution>{items}</Solution>");
    }

    [Fact]
    public async Task Предгейт_ЗелёнаяСборкаAffected_РегистрируетОтпечатокПокрытияSlnx()
    {
        Source("backend/A/A.cs");
        Source("backend/A/A.csproj", "<Project/>");
        Source("backend/B/B.csproj", "<Project/>");
        AffectedSolution("backend/A/A.csproj");
        var pipeline = new PhasePipeline(new BuildConcurrencyGate(2), TimeSpan.FromSeconds(5));
        var launcher = Launcher(_ => ($"{PregateService.BuiltSlnxMarker}.cc-attachments/pregate/affected.slnx\nok", 0));

        var verdict = await Service(launcher, pipeline, Check("build", "python3", ["build"]))
            .RunAsync(Request(), CancellationToken.None);

        verdict.IsGreen.Should().BeTrue();
        var tree = BuildFingerprintStore.TreeKey(_root);
        var fp = BuildFingerprint.Compute(tree);
        pipeline.Fingerprints.Covers(tree, "backend/A", fp).Should().NotBeNull("проект есть в affected.slnx");
        pipeline.Fingerprints.Covers(tree, "backend/B", fp).Should().BeNull("проекта нет в affected.slnx — он соберётся");
    }

    [Fact]
    public async Task Предгейт_КраснаяСборка_ОтпечатокНеПишется()
    {
        Source("backend/A/A.cs");
        Source("backend/A/A.csproj", "<Project/>");
        AffectedSolution("backend/A/A.csproj");
        var pipeline = new PhasePipeline(new BuildConcurrencyGate(2), TimeSpan.FromSeconds(5));
        var launcher = Launcher(_ => ($"{PregateService.BuiltSlnxMarker}.cc-attachments/pregate/affected.slnx\nerror CS0000", 1));

        var verdict = await Service(launcher, pipeline, Check("build")).RunAsync(Request(), CancellationToken.None);

        verdict.IsGreen.Should().BeFalse();
        var tree = BuildFingerprintStore.TreeKey(_root);
        pipeline.Fingerprints.Covers(tree, "backend/A", BuildFingerprint.Compute(tree))
            .Should().BeNull("упавшая сборка отпечатка не пишет");
    }

    [Fact]
    public async Task Предгейт_ПравкаВоВремяСборки_ОтпечатокНеСовпадает()
    {
        Source("backend/A/A.cs");
        Source("backend/A/A.csproj", "<Project/>");
        AffectedSolution("backend/A/A.csproj");
        var pipeline = new PhasePipeline(new BuildConcurrencyGate(2), TimeSpan.FromSeconds(5));
        // Правка во время сборки: отпечаток снят до старта процесса (behave зовётся внутри Start)
        var launcher = Launcher(_ =>
        {
            File.SetLastWriteTimeUtc(Path.Combine(_root, "backend/A/A.cs"), DateTime.UtcNow.AddHours(1));
            return ($"{PregateService.BuiltSlnxMarker}.cc-attachments/pregate/affected.slnx", 0);
        });

        var verdict = await Service(launcher, pipeline, Check("build")).RunAsync(Request(), CancellationToken.None);

        verdict.IsGreen.Should().BeTrue();
        var tree = BuildFingerprintStore.TreeKey(_root);
        pipeline.Fingerprints.Covers(tree, "backend/A", BuildFingerprint.Compute(tree))
            .Should().BeNull("зарегистрирован отпечаток до правки, текущий — другой");
    }

    [Fact]
    public async Task Предгейт_МаркерСЧужимПутём_НеРегистрируетИНеРоняетПроверку()
    {
        Source("backend/A/A.cs");
        var pipeline = new PhasePipeline(new BuildConcurrencyGate(2), TimeSpan.FromSeconds(5));

        // rooted-маркер: регистрация отклоняется, проверка не падает
        var rooted = await Service(Launcher(_ => ($"{PregateService.BuiltSlnxMarker}/etc/shadow", 0)),
                pipeline, Check("build"))
            .RunAsync(Request(), CancellationToken.None);
        rooted.IsGreen.Should().BeTrue(" rooted-путь маркера — отказ регистрации, а не красная проверка");

        // маркер с уводом «..»: та же ветка IsTreeRelative, регистрация тоже отклоняется
        var dotdot = await Service(Launcher(_ => ($"{PregateService.BuiltSlnxMarker}../x", 0)),
                pipeline, Check("build"))
            .RunAsync(Request(), CancellationToken.None);
        dotdot.IsGreen.Should().BeTrue(" путь маркера с «..» — отказ регистрации, а не красная проверка");

        var tree = BuildFingerprintStore.TreeKey(_root);
        var fp = BuildFingerprint.Compute(tree);
        pipeline.Fingerprints.Covers(tree, "backend/A", fp).Should().BeNull();
        // Точные ключи не зарегистрированы: если проверка IsTreeRelative снята, Remember пишет
        // (tree, "/etc/shadow") и (tree, "../x"), Covers находит точное совпадение — тест краснеет
        pipeline.Fingerprints.Covers(tree, "/etc/shadow", fp).Should().BeNull("rooted-маркер не зарегистрирован");
        pipeline.Fingerprints.Covers(tree, "../x", fp).Should().BeNull("маркер с «..» не зарегистрирован");
    }

    // === W3-P: реюз сборки инвариантов (ReuseBuildOf) — --no-build только при доказанной свежести ===

    // Проверка «dotnet test <проект>» с ReuseBuildOf: реюз задан на свой проект, порядок 40+
    private PregateCheckOptions Invariant(string name, string project, string lane = "") =>
        Check(name, "dotnet", ["test", project], lane: lane) with
        {
            Order = 40,
            ReuseBuildOf = project,
        };

    // Проверка-сборка через скрипт (как в конфиге): вывод и код выхода решает лаунчер
    private PregateCheckOptions BuildWithMarker() =>
        Check("build", "python3", ["build"]) with { Order = 30 };

    // Готовая сборка проекта: DLL в bin/** — «чем --no-build запускать»
    private void Built(string projectDir)
    {
        var bin = Path.Combine(_root, projectDir, "bin", "Debug");
        Directory.CreateDirectory(bin);
        var name = projectDir[(projectDir.LastIndexOf('/') + 1)..];
        File.WriteAllText(Path.Combine(bin, name + ".dll"), "");
    }

    // Полное решение backend/ClaudeHomeServer.slnx: пути проектов относительно его каталога
    private void FullSolution(params string[] projects)
    {
        var dir = Path.Combine(_root, "backend");
        Directory.CreateDirectory(dir);
        var items = string.Concat(projects.Select(p => $"<Project Path=\"{p}\" />"));
        File.WriteAllText(Path.Combine(dir, "ClaudeHomeServer.slnx"), $"<Solution>{items}</Solution>");
    }

    // Деревья инвариантов: оба тест-проекта с csproj, каталогами и готовыми DLL
    private void InvariantTrees()
    {
        Source("backend/ClaudeHomeServer.Guards.Tests/G.csproj", "<Project/>");
        Source("backend/ClaudeHomeServer.Personas.Tests/P.csproj", "<Project/>");
        Directory.CreateDirectory(Path.Combine(_root, "backend", "ClaudeHomeServer.Guards.Tests"));
        Directory.CreateDirectory(Path.Combine(_root, "backend", "ClaudeHomeServer.Personas.Tests"));
        Built("backend/ClaudeHomeServer.Guards.Tests");
        Built("backend/ClaudeHomeServer.Personas.Tests");
    }

    private const string Guards = "backend/ClaudeHomeServer.Guards.Tests";
    private const string Personas = "backend/ClaudeHomeServer.Personas.Tests";

    private IReadOnlyList<ProcessSpec> DotnetStartsFor(FakeLauncher launcher, string project) =>
        [.. launcher.Specs.Where(s => s.Args.Contains(project))];

    // Свежее покрытие только Guards (affected.slnx с Guards): --no-build ровно у Guards,
    // у Personas — запуск со сборкой. Глобальная регистрация сохранена: run_tests после
    // предгейта всё ещё пропускает сборку
    [Fact]
    public async Task Инварианты_ПокрытиеТолькоGuards_НоБилдТолькоУGuards()
    {
        InvariantTrees();
        AffectedSolution(Guards + "/G.csproj");
        var pipeline = new PhasePipeline(new BuildConcurrencyGate(2), TimeSpan.FromSeconds(5));
        var launcher = Launcher(spec => spec.FileName == "python3"
            ? ($"{PregateService.BuiltSlnxMarker}.cc-attachments/pregate/affected.slnx", 0)
            : ("ok", 0));

        var verdict = await Service(launcher, pipeline,
            BuildWithMarker(),
            Invariant("инварианты", Guards),
            Invariant("инварианты personas", Personas) with { Order = 41 })
            .RunAsync(Request(), CancellationToken.None);

        verdict.IsGreen.Should().BeTrue();
        DotnetStartsFor(launcher, Guards).Single().Args.Should().Contain("--no-build",
            "affected покрывает Guards свежей сборкой");
        DotnetStartsFor(launcher, Personas).Single().Args.Should().NotContain("--no-build",
            "проекта нет в affected.slnx — запуск со сборкой");
        var tree = BuildFingerprintStore.TreeKey(_root);
        pipeline.Fingerprints.Covers(tree, Guards, BuildFingerprint.Compute(tree))
            .Should().NotBeNull("глобальная регистрация отпечатка сохранена");
    }

    // Полное покрытие (собран полный slnx, обе DLL в bin): --no-build у обеих проверок
    [Fact]
    public async Task Инварианты_ПолноеПокрытиеSlnx_НоБилдУОбеих()
    {
        InvariantTrees();
        FullSolution("ClaudeHomeServer.Guards.Tests/G.csproj", "ClaudeHomeServer.Personas.Tests/P.csproj");
        var pipeline = new PhasePipeline(new BuildConcurrencyGate(2), TimeSpan.FromSeconds(5));
        var launcher = Launcher(spec => spec.FileName == "python3"
            ? ($"{PregateService.BuiltSlnxMarker}backend/ClaudeHomeServer.slnx", 0)
            : ("ok", 0));

        var verdict = await Service(launcher, pipeline,
            BuildWithMarker(),
            Invariant("инварианты", Guards),
            Invariant("инварианты personas", Personas) with { Order = 41 })
            .RunAsync(Request(), CancellationToken.None);

        verdict.IsGreen.Should().BeTrue();
        DotnetStartsFor(launcher, Guards).Single().Args.Should().Contain("--no-build");
        DotnetStartsFor(launcher, Personas).Single().Args.Should().Contain("--no-build");
    }

    // Чисто фронтовая правка: сборка пропущена по WhenChanged — локального доказательства нет,
    // ОБЕ инварианта запущены (без --no-build, dotnet test соберёт сам)
    [Fact]
    public async Task Инварианты_ЧистоФронтоваяПравка_ОбеЗапущеныБезНоБилд()
    {
        InvariantTrees();
        AffectedSolution(Guards + "/G.csproj");
        var launcher = Launcher(_ => ("ok", 0));
        var build = BuildWithMarker() with { WhenChanged = ["backend/"] };

        var verdict = await Service(launcher, build,
            Invariant("инварианты", Guards),
            Invariant("инварианты personas", Personas) with { Order = 41 })
            .RunAsync(Request(["frontend/src/a.tsx"]), CancellationToken.None);

        verdict.Checks.Single(c => c.Name == "build").Status.Should().Be(PregateStatus.Skipped);
        var starts = DotnetStartsFor(launcher, Guards);
        var personasStarts = DotnetStartsFor(launcher, Personas);
        starts.Should().ContainSingle().Which.Args.Should().NotContain("--no-build");
        personasStarts.Should().ContainSingle().Which.Args.Should().NotContain("--no-build");
    }

    // Провал доказательства → запуск со сборкой: красная сборка отпечаток не пишет
    [Fact]
    public async Task Инварианты_КраснаяСборка_ОбеБезНоБилд()
    {
        InvariantTrees();
        AffectedSolution(Guards + "/G.csproj");
        var launcher = Launcher(spec => spec.FileName == "python3"
            ? ($"{PregateService.BuiltSlnxMarker}.cc-attachments/pregate/affected.slnx\nerror CS0000", 1)
            : ("ok", 0));

        var verdict = await Service(launcher,
            BuildWithMarker(),
            Invariant("инварианты", Guards),
            Invariant("инварианты personas", Personas) with { Order = 41 })
            .RunAsync(Request(), CancellationToken.None);

        verdict.IsGreen.Should().BeFalse("сборка красная");
        DotnetStartsFor(launcher, Guards).Single().Args.Should().NotContain("--no-build");
        DotnetStartsFor(launcher, Personas).Single().Args.Should().NotContain("--no-build");
    }

    // Изменение после F0: правка во время сборки — записан отпечаток до правки, у инварианта
    // отпечаток уже другой → реюза нет, запуск со сборкой
    [Fact]
    public async Task Инварианты_ИзменениеПослеF0_НоБилдНет()
    {
        InvariantTrees();
        AffectedSolution(Guards + "/G.csproj");
        var launcher = Launcher(spec =>
        {
            if (spec.FileName == "python3")
            {
                // Правка во время сборки: F0 проверки-сборки снят до её старта
                File.SetLastWriteTimeUtc(Path.Combine(_root, "backend/ClaudeHomeServer.Guards.Tests/G.csproj"),
                    DateTime.UtcNow.AddHours(1));
                return ($"{PregateService.BuiltSlnxMarker}.cc-attachments/pregate/affected.slnx", 0);
            }
            return ("ok", 0);
        });

        var verdict = await Service(launcher,
            BuildWithMarker(),
            Invariant("инварианты", Guards))
            .RunAsync(Request(), CancellationToken.None);

        verdict.IsGreen.Should().BeTrue();
        DotnetStartsFor(launcher, Guards).Single().Args.Should().NotContain("--no-build",
            "отпечаток записан до правки, текущий — другой");
    }

    // Нет DLL проекта в bin/** — запускать с --no-build нечего: покрытие есть, реюза нет
    [Fact]
    public async Task Инварианты_НетDllВбине_НоБилдНет()
    {
        Source("backend/ClaudeHomeServer.Guards.Tests/G.csproj", "<Project/>");
        Directory.CreateDirectory(Path.Combine(_root, "backend", "ClaudeHomeServer.Guards.Tests"));
        AffectedSolution(Guards + "/G.csproj");
        var launcher = Launcher(spec => spec.FileName == "python3"
            ? ($"{PregateService.BuiltSlnxMarker}.cc-attachments/pregate/affected.slnx", 0)
            : ("ok", 0));

        var verdict = await Service(launcher,
            BuildWithMarker(),
            Invariant("инварианты", Guards))
            .RunAsync(Request(), CancellationToken.None);

        verdict.IsGreen.Should().BeTrue();
        DotnetStartsFor(launcher, Guards).Single().Args.Should().NotContain("--no-build");
    }

    // Проблемный маркер (нет/абсолютный путь/«..») — регистрации нет, реюза нет
    [Theory]
    [InlineData("")]
    [InlineData("/etc/passwd")]
    [InlineData("../x")]
    public async Task Инварианты_ПроблемныйМаркер_НоБилдНет(string marker)
    {
        InvariantTrees();
        AffectedSolution(Guards + "/G.csproj");
        var launcher = Launcher(spec => spec.FileName == "python3"
            ? (marker.Length == 0 ? "ok" : $"{PregateService.BuiltSlnxMarker}{marker}\nok", 0)
            : ("ok", 0));

        var verdict = await Service(launcher,
            BuildWithMarker(),
            Invariant("инварианты", Guards))
            .RunAsync(Request(), CancellationToken.None);

        verdict.IsGreen.Should().BeTrue("проблемный маркер — отказ регистрации, не красная проверка");
        DotnetStartsFor(launcher, Guards).Single().Args.Should().NotContain("--no-build");
    }

    // Только глобальная запись (например, от инструмента build прошлого прогона) доказательством
    // этого прогона не служит: запуск со сборкой. Здесь же — сторож мутации «подмена локального
    // стора глобальным»
    [Fact]
    public async Task Инварианты_ТолькоГлобальнаяЗапись_НеДаётНоБилд()
    {
        InvariantTrees();
        AffectedSolution(Guards + "/G.csproj");
        var pipeline = new PhasePipeline(new BuildConcurrencyGate(2), TimeSpan.FromSeconds(5));
        var tree = BuildFingerprintStore.TreeKey(_root);
        var fingerprint = BuildFingerprint.Compute(tree);
        pipeline.Fingerprints.Remember(tree, ".cc-attachments/pregate/affected.slnx", fingerprint);
        // Проверка-сборка зелёная, но БЕЗ маркера: локальная запись не случается
        var launcher = Launcher(_ => ("ok", 0));

        var verdict = await Service(launcher, pipeline,
            BuildWithMarker(),
            Invariant("инварианты", Guards))
            .RunAsync(Request(), CancellationToken.None);

        verdict.IsGreen.Should().BeTrue();
        DotnetStartsFor(launcher, Guards).Single().Args.Should().NotContain("--no-build",
            "только глобальная запись не годится: доказательство — локальное, этого прогона");
    }

    // Запись другой полосы не годится даже после её завершения: green-прогон 50 раз — у
    // проверки front-полосы --no-build не появляется НИКОГДА (фильтр полосы). Мутация «снятие
    // ограничения полосы» краснёт на прогоне, где build полосы back успел записать запись до
    // сверки инварианта
    [Fact]
    public async Task Инварианты_ЗаписьДругойПолосы_НеГодитсяДажеПослеЗавершения()
    {
        for (var repeat = 0; repeat < 50; repeat++)
        {
            InvariantTrees();
            AffectedSolution(Guards + "/G.csproj");
            var pipeline = new PhasePipeline(new BuildConcurrencyGate(1), TimeSpan.FromSeconds(5));
            var launcher = Launcher(spec => spec.FileName == "python3"
                ? ($"{PregateService.BuiltSlnxMarker}.cc-attachments/pregate/affected.slnx", 0)
                : ("ok", 0));

            var verdict = await Service(launcher, pipeline,
                BuildWithMarker(),
                Invariant("инварианты", Guards, lane: "front"))
                .RunAsync(Request(), CancellationToken.None);

            verdict.IsGreen.Should().BeTrue();
            DotnetStartsFor(launcher, Guards).Single().Args.Should().NotContain("--no-build",
                "front-полоса не потребляет запись сборки back-полосы");
            // Чистим деревья повтора: те же файлы под тем же корнем
            Directory.Delete(Path.Combine(_root, "backend"), recursive: true);
            Directory.Delete(Path.Combine(_root, ".cc-attachments"), recursive: true);
        }
    }

    // Изоляция двух RunAsync: разные деревья, один конвейер (глобальный стор общий). Пересечение
    // — build-проверки обоих прогонов идут одновременно (барьер на двух TCS, без задержек).
    // Покрытие у прогонов разное: --no-build каждого идёт только по своему дереву
    [Fact]
    public async Task RunIsolation_ДваПересекающихсяПрогона_РазноеПокрытие()
    {
        var root2 = Path.Combine(Path.GetTempPath(), "ccs-pregate-" + Guid.NewGuid().ToString("N"));
        try
        {
            Directory.CreateDirectory(root2);
            PrepareIsolationTree(_root, Guards + "/G.csproj");
            PrepareIsolationTree(root2, Personas + "/P.csproj");

            var own1 = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            var own2 = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            Func<ProcessSpec, (string, int)> Barrier(TaskCompletionSource own, TaskCompletionSource other) => _ =>
            {
                own.TrySetResult();
                other.Task.Wait(TimeSpan.FromSeconds(10));
                return ($"{PregateService.BuiltSlnxMarker}.cc-attachments/pregate/affected.slnx", 0);
            };
            var launcher1 = Launcher(Barrier(own1, own2));
            var launcher2 = Launcher(Barrier(own2, own1));
            var pipeline = new PhasePipeline(new BuildConcurrencyGate(2), TimeSpan.FromSeconds(5));
            var checks = new PregateCheckOptions[]
            {
                BuildWithMarker(),
                Invariant("инварианты", Guards),
                Invariant("инварианты personas", Personas) with { Order = 41 },
            };
            var project2 = new Project { Id = "p2", OwnerId = "u1", Name = "Предгейт-2", RootPath = root2 };
            var service1 = Service(launcher1, pipeline, checks);
            var service2 = Service(launcher2, pipeline, checks);

            var run1 = service1.RunAsync(new PregateRequest(NewProject(), _root, "sess-1", null), CancellationToken.None);
            var run2 = service2.RunAsync(new PregateRequest(project2, root2, "sess-1", null), CancellationToken.None);
            var verdict1 = await run1;
            var verdict2 = await run2;

            verdict1.IsGreen.Should().BeTrue();
            verdict2.IsGreen.Should().BeTrue();
            DotnetStartsFor(launcher1, Guards).Single().Args.Should().Contain("--no-build",
                "покрытие прогона 1 — только Guards");
            DotnetStartsFor(launcher1, Personas).Single().Args.Should().NotContain("--no-build");
            DotnetStartsFor(launcher2, Personas).Single().Args.Should().Contain("--no-build",
                "покрытие прогона 2 — только Personas");
            DotnetStartsFor(launcher2, Guards).Single().Args.Should().NotContain("--no-build");
        }
        finally
        {
            try { Directory.Delete(root2, recursive: true); } catch { /* занят */ }
        }
    }

    // Дерево изоляции: оба тест-проекта с csproj, каталогами и DLL; affected.slnx — с одним проектом
    private static void PrepareIsolationTree(string root, string coveredProject)
    {
        foreach (var (dir, proj) in new[]
                 {
                     ("backend/ClaudeHomeServer.Guards.Tests", "G.csproj"),
                     ("backend/ClaudeHomeServer.Personas.Tests", "P.csproj"),
                 })
        {
            var full = Path.Combine(root, dir);
            Directory.CreateDirectory(full);
            File.WriteAllText(Path.Combine(full, proj), "<Project/>");
            var bin = Path.Combine(full, "bin", "Debug");
            Directory.CreateDirectory(bin);
            var name = dir[(dir.LastIndexOf('/') + 1)..];
            File.WriteAllText(Path.Combine(bin, name + ".dll"), "");
        }
        var aff = Path.Combine(root, ".cc-attachments", "pregate");
        Directory.CreateDirectory(aff);
        File.WriteAllText(Path.Combine(aff, "affected.slnx"),
            $"<Solution><Project Path=\"../../{coveredProject}\" /></Solution>");
    }

    // Маркер устаревания при --no-build: ровно два старта, второй без флага, итог — у второго
    // (прогон dotnet test пересобрался и позеленел)
    [Theory]
    [InlineData("No test is available in /tmp/x.dll.")]
    [InlineData("Could not find one or more test sources.")]
    [InlineData("Testhost process could not be loaded.")]
    public async Task ИнвариантСНоБилд_МаркерУстаревания_ОдинПовторБезФлагаИИтогВторого(string marker)
    {
        InvariantTrees();
        AffectedSolution(Guards + "/G.csproj");
        var launcher = Launcher(spec => spec.FileName == "python3"
            ? ($"{PregateService.BuiltSlnxMarker}.cc-attachments/pregate/affected.slnx", 0)
            : spec.Args.Contains("--no-build")
                ? (marker + "\nTest Run Failed.", 1)
                : ("Passed!", 0));

        var verdict = await Service(launcher,
            BuildWithMarker(),
            Invariant("инварианты", Guards))
            .RunAsync(Request(), CancellationToken.None);

        var starts = DotnetStartsFor(launcher, Guards);
        starts.Should().HaveCount(2, "маркер устаревания — один повтор под тем же слотом");
        starts[0].Args.Should().Contain("--no-build");
        starts[1].Args.Should().NotContain("--no-build", "второй запуск — без флага, dotnet test соберёт сам");
        var check = verdict.Checks.Single(c => c.Name == "инварианты");
        check.Status.Should().Be(PregateStatus.Green, "итог — у второго запуска");
        verdict.IsGreen.Should().BeTrue();
    }

    // Обычная ошибка под --no-build (без маркеров) повтором не наказывается: один старт, красная
    [Fact]
    public async Task ИнвариантСНоБилд_ОбычнаяОшибка_БезПовтора()
    {
        InvariantTrees();
        AffectedSolution(Guards + "/G.csproj");
        var launcher = Launcher(spec => spec.FileName == "python3"
            ? ($"{PregateService.BuiltSlnxMarker}.cc-attachments/pregate/affected.slnx", 0)
            : ("Test Run Failed.\nerror CS0000: что-то сломалось", 1));

        var verdict = await Service(launcher,
            BuildWithMarker(),
            Invariant("инварианты", Guards))
            .RunAsync(Request(), CancellationToken.None);

        DotnetStartsFor(launcher, Guards).Should().ContainSingle("обычная ошибка повтором не покрыта");
        var check = verdict.Checks.Single(c => c.Name == "инварианты");
        check.Status.Should().Be(PregateStatus.Red);
        check.Detail.Should().Contain("error CS0000");
    }

    // Исходный запуск без флага (реюза не доказано): маркер устаревания повтор не запускает
    [Fact]
    public async Task ИнвариантБезФлага_МаркерУстаревания_БезПовтора()
    {
        InvariantTrees();
        // Проверки-сборки нет: локального доказательства нет, --no-build не добавлен
        var launcher = Launcher(_ => ("No test is available in /tmp/x.dll.", 1));

        var verdict = await Service(launcher, Invariant("инварианты", Guards))
            .RunAsync(Request(), CancellationToken.None);

        DotnetStartsFor(launcher, Guards).Should().ContainSingle("без флага повтор не нужен");
        verdict.Checks.Single().Status.Should().Be(PregateStatus.Red);
    }

    // Отмену не повторяем: потолок оборвал прогон под --no-build — отказ, ровно один старт
    [Fact]
    public async Task ИнвариантСНоБилд_ОтменаПотолком_БезПовтора()
    {
        InvariantTrees();
        AffectedSolution(Guards + "/G.csproj");
        var launcher = Launcher(spec =>
        {
            if (spec.FileName == "python3") return ($"{PregateService.BuiltSlnxMarker}.cc-attachments/pregate/affected.slnx", 0);
            // Потолок 1 с истечёт, пока лаунчер занят стартом; WaitForExitAsync уже с погашенным токеном
            Thread.Sleep(1500);
            return ("No test is available.", 1);
        });
        var service = new PregateService(launcher, new TestRunsOptions { CeilingSeconds = 1 },
            new PregateOptions { Checks = [BuildWithMarker(), Invariant("инварианты", Guards)] },
            new PhasePipeline(new BuildConcurrencyGate(2), TimeSpan.FromSeconds(5)));

        var verdict = await service.RunAsync(Request(), CancellationToken.None);

        verdict.IsGreen.Should().BeFalse("потолок оборвал прогон");
        var starts = DotnetStartsFor(launcher, Guards);
        starts.Should().ContainSingle("отмена повтором не покрыта");
        starts.Single().Args.Should().Contain("--no-build");
    }

    private static ServiceCollection Services(IConfiguration config)
    {
        var services = new ServiceCollection();
        services.AddSingleton(config);
        services.AddSubsystems(config, new TestRunsSubsystem());
        return services;
    }

    [Fact]
    public async Task DefaultSet_FrontendStep_ClosesAfterGreenTscAndLintDesign()
    {
        var dir = new DirectoryInfo(AppContext.BaseDirectory);
        while (dir is not null && !File.Exists(Path.Combine(dir.FullName, "ClaudeHomeServer", "appsettings.json")))
            dir = dir.Parent;
        dir.Should().NotBeNull("appsettings.json основного проекта ищем вверх от каталога тестов");
        var config = new ConfigurationBuilder().AddJsonFile(Path.Combine(dir!.FullName, "ClaudeHomeServer", "appsettings.json")).Build();
        var options = PregateOptions.From(config);
        options.Checks.Should().NotContain(c => c.Kind == PregateCheckOptions.KindUiProbe, "ui_probe мерит стенд чужого checkout и не входит в набор по умолчанию");

        // В2-E (5ec89535e): «инварианты» идут ВСЕГДА (WhenChanged пусто), а проверка пути
        // (PregateService.RunProcessAsync) не находит каталог тест-проекта в фиктивном дереве → NotRun.
        // Создаём каталоги тест-проектов: фиктивный лаунчер вернёт exit 0 — проверки зелёные, замер состоялся.
        Directory.CreateDirectory(Path.Combine(_root, "backend", "ClaudeHomeServer.Guards.Tests"));
        Directory.CreateDirectory(Path.Combine(_root, "backend", "ClaudeHomeServer.Personas.Tests"));

        var launcher = Launcher(_ => ("", 0));
        var service = new PregateService(launcher, new TestRunsOptions(), options,
            new PhasePipeline(new BuildConcurrencyGate(2), TimeSpan.FromSeconds(5)));

        var verdict = await service.RunAsync(Request(["frontend/src/a.tsx"]), CancellationToken.None);

        verdict.IsGreen.Should().BeTrue();
        verdict.Unmeasured.Should().BeNull();
        verdict.Checks.Where(c => c.Status == PregateStatus.Green).Select(c => c.Name)
            .Should().Equal("tsc", "lint:design", "инварианты", "инварианты personas");
    }

    [Fact]
    public void SubsystemEnabled_RegistersPregateSeam()
    {
        var services = Services(new ConfigurationBuilder().Build());

        services.Should().Contain(s => s.ServiceType == typeof(ITaskPregate) && s.ImplementationType == typeof(PregateService));
    }

    [Fact]
    public void SubsystemDisabled_PregateSeamNotRegistered()
    {
        var config = new ConfigurationBuilder().AddInMemoryCollection(
            new Dictionary<string, string?> { [$"Subsystems:{TestRunsSubsystem.SubsystemKey}:Enabled"] = "false" }).Build();

        var services = Services(config);

        services.Should().NotContain(s => s.ServiceType == typeof(ITaskPregate));
        services.Should().NotContain(s => s.ServiceType == typeof(PregateOptions));
    }

    // Потолок прогона — одно число на продукт (Core, RunBudget.MaxSeconds): вертикаль TestRuns
    // берёт его оттуда же. Иначе «540» жил бы в двух сборках и разошёлся бы молча.
    [Fact]
    public void ПотолокПрогона_СовпадаетСПотолкомШваПредгейта()
    {
        TestRunsOptions.DefaultCeilingSeconds.Should().Be(PregateCeiling.MaxSeconds,
            "потолок вертикали TestRuns и потолок шва предгейта — одно число (Core, RunBudget)");
        PregateCeiling.MaxSeconds.Should().Be(540,
            "общий потолок прогона изменился: он обязан быть меньше MCP_TOOL_TIMEOUT хода (600 с) — "
            + "иначе ответ модели не успеет уйти; обнови описание инструмента и этот тест");
    }

    // Отказ по потолку печатает ПРИМЕНЁННЫЙ потолок, а не сырое число из TestRunsOptions:
    // фактический потолок задаёт Sanitize шва (потребитель ставит его в CancelAfter), и печать
    // сырого числа разошлась бы с фактом при смене любого из них.
    [Theory]
    [InlineData(0, PregateCeiling.MaxSeconds)]
    [InlineData(-5, PregateCeiling.MaxSeconds)]
    [InlineData(PregateCeiling.MaxSeconds + 1, PregateCeiling.MaxSeconds)]
    [InlineData(120, 120)]
    public void ОтказПоПотолкуПечатаетПрименённоеЗначение(int configured, int expected)
    {
        var service = new PregateService(Launcher(_ => ("", 0)), new TestRunsOptions { CeilingSeconds = configured },
            new PregateOptions { Checks = [Check("tsc")] },
            new PhasePipeline(new BuildConcurrencyGate(2), TimeSpan.FromSeconds(5)));

        service.CeilingSeconds.Should().Be(expected, "применённый потолок — очищенное значение шва");
        var refusal = service.CeilingRefusal("tsc");
        refusal.Should().Contain($"потолок предгейта {expected} с",
            "текст отказа обязан называть фактически применённый потолок");
        if (configured != expected)
            refusal.Should().NotContain($"потолок предгейта {configured} с",
                "печатать сырое значение конфигурации — значит солгать о применённом потолке");
    }

    // Отказ «предгейт остановлен» тоже называет ПРИМЕНЁННЫЙ потолок. Потолок потребителя
    // (TaskPregateService) ставится ДО git-проверок дерева, поэтому истекает он раньше
    // потолка вертикали — в боевом пути в отказ уходит именно этот текст, и без числа
    // исполнитель не отличил бы исчерпание бюджета от ошибки проверки.
    [Theory]
    [InlineData(0, PregateCeiling.MaxSeconds)]
    [InlineData(-5, PregateCeiling.MaxSeconds)]
    [InlineData(PregateCeiling.MaxSeconds + 1, PregateCeiling.MaxSeconds)]
    [InlineData(120, 120)]
    public void ОтказОстановленПечатаетПрименённыйПотолок(int configured, int expected)
    {
        var service = new PregateService(Launcher(_ => ("", 0)), new TestRunsOptions { CeilingSeconds = configured },
            new PregateOptions { Checks = [Check("tsc")] },
            new PhasePipeline(new BuildConcurrencyGate(2), TimeSpan.FromSeconds(5)));

        service.StoppedRefusal().Should().Contain($"потолок предгейта — {expected} с",
            "видимый отказ обязан называть фактически применённый потолок");
    }

    // Флаки зелёного прогона (блок test-shards.py «Флаки (прошли со второго раза)») не прощаются молча:
    // статус зелёный, деталь — заголовок и FQN (не больше DetailLines), в сводке записи — «⚠ … флаки N» и FQN;
    // красная серия на зелёном не растёт
    [Fact]
    public async Task ЗелёныйСФлаками_ДетальИСводкаСFqn_СерияНеРастёт()
    {
        var fqns = Enumerable.Range(1, 12).Select(i => $"ClaudeHomeServer.Tests.Foo.Тест{i}").ToList();
        var output = "Шард 1: зелёный\nПерезапуск упавших: 12 (по одному разу, последовательно)\n"
            + "Перезапуск: стена 3.1 с, запусков 1; TRX и логи — /tmp/rerun\n"
            + "Флаки (прошли со второго раза): 12\n" + string.Join("\n", fqns.Select(f => "  " + f))
            + "\nВсего: 12 шардов, стена 40 с\n";
        var launcher = Launcher(_ => (output, 0));

        var verdict = await Service(launcher, Check("быстрые тесты")).RunAsync(Request(), CancellationToken.None);

        verdict.IsGreen.Should().BeTrue();
        var check = verdict.Checks.Single();
        check.Status.Should().Be(PregateStatus.Green, "флаки не краснят и не делают NotRun");
        var detail = check.Detail.Split('\n');
        detail[0].Should().Be("Флаки (прошли со второго раза): 12");
        detail[1..].Should().Equal(fqns.Take(10), "FQN — не больше DetailLines, строка «Всего» в блок не попадает");

        var summary = PregateRules.Summary(verdict);
        summary.Should().StartWith("⚠ быстрые тесты: флаки 12\n");
        summary.Should().Contain(fqns[0]).And.Contain(fqns[9]).And.NotContain(fqns[10]);

        var red = new PregateRecord("aaa", false, "✗ build: x", DateTime.UtcNow, 1, "build");
        var next = PregateRules.Next(red, "bbb", verdict.IsGreen, summary, null, DateTime.UtcNow);
        next.Green.Should().BeTrue();
        next.RedStreak.Should().Be(0, "зелёный с флаками обнуляет серию, а не наращивает её");
    }

    [Fact]
    public async Task ЗелёныйБезФлаков_ДетальИСводкаПустые()
    {
        var launcher = Launcher(_ => ("Шард 1: зелёный\nВсего: 1 шард\n", 0));

        var verdict = await Service(launcher, Check("быстрые тесты")).RunAsync(Request(), CancellationToken.None);

        verdict.Checks.Single().Should().BeEquivalentTo(new PregateCheckResult("быстрые тесты", PregateStatus.Green),
            o => o.Excluding(c => c.ElapsedSeconds));
        PregateRules.Summary(verdict).Should().BeEmpty();
    }

    // Замок дерева по семействам (В2-P2): предгейт ведёт обе полосы рантайма и занимает ОБА
    // семейства. Занятый node (vitest/npm) — отказ, и dotnet-замок после отказа СВОБОДЕН:
    // следующий dotnet-прогон в этом дереве проходит
    [Fact]
    public async Task Предгейт_ЗанятNode_ОтказИDotnetЗамокСвободен()
    {
        var launcher = Launcher(_ => ("ok", 0));
        var pipeline = new PhasePipeline(new BuildConcurrencyGate(2), TimeSpan.FromSeconds(5));
        var service = new PregateService(launcher, new TestRunsOptions(),
            new PregateOptions { Checks = [Check("build")] }, pipeline);

        using (pipeline.TryLockTree(_root, PhasePipeline.NodeFamily))
        {
            var verdict = await service.RunAsync(Request(), CancellationToken.None);

            verdict.IsGreen.Should().BeFalse();
            verdict.Refusal.Should().Contain("(node").And.Contain("предгейт не начат");
            launcher.Specs.Should().BeEmpty("ни одной проверки не начато");
        }

        // dotnet-семейство не утекло вместе с отказом: следующий dotnet-прогон проходит
        var dotnetFree = await new TestRunService(launcher, new TestRunsOptions(), pipeline,
            TimeSpan.FromSeconds(5), null)
            .RunDotnetAsync(new TestRunRequest(new Project(), _root, "sess-1", Target: "App.Tests"),
                null, CancellationToken.None).WaitAsync(TimeSpan.FromSeconds(20));
        dotnetFree.Refusal.Should().BeNull("dotnet-замок свободен после отказа предгейта");
    }

    // Занятый dotnet — предгейт не начат: отказ на первом семействе, node-замок не тронут
    [Fact]
    public async Task Предгейт_ЗанятDotnet_ОтказНаПервомСемействе()
    {
        var launcher = Launcher(_ => ("ok", 0));
        var pipeline = new PhasePipeline(new BuildConcurrencyGate(2), TimeSpan.FromSeconds(5));
        var service = new PregateService(launcher, new TestRunsOptions(),
            new PregateOptions { Checks = [Check("build")] }, pipeline);

        using (pipeline.TryLockTree(_root, PhasePipeline.DotnetFamily))
        {
            var verdict = await service.RunAsync(Request(), CancellationToken.None);

            verdict.Refusal.Should().Contain("(dotnet");
            launcher.Specs.Should().BeEmpty();
        }
    }
}
