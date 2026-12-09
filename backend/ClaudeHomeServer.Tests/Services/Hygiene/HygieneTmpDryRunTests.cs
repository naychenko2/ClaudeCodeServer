using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.Execution;
using ClaudeHomeServer.Services.Git;
using ClaudeHomeServer.Services.Hygiene;
using FluentAssertions;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;

namespace ClaudeHomeServer.Tests.Services.Hygiene;

// Дефект efc0cf1d: уборка /tmp (категория 5) в ночном/дисковом проходе — ровно Mode=On.
// DryRun — только инвентаризация: TmpRemoved означает «к удалению», TmpFailed=0,
// FreedBytes от /tmp равен 0, каталог на месте. Без хоста и без реального git:
// деревья проекта пусты (шов TreesProvider), /tmp — подставной каталог (шов TmpDirProvider).
public class HygieneTmpDryRunTests : IAsyncLifetime
{
    private readonly string _root = Path.Combine(Path.GetTempPath(), "hygiene_tmp_" + Guid.NewGuid().ToString("N"));
    private readonly string _tmpDir = Path.Combine(Path.GetTempPath(), "hygiene_tmp_" + Guid.NewGuid().ToString("N"));
    private GitService _git = null!;
    private readonly HygienePassHistory _history = new();

    // Кандидат под префиксом «smgr_» старше порога TmpMaxAgeHours=2
    private string Candidate => Path.Combine(_tmpDir, "smgr_fixture");

    public Task InitializeAsync()
    {
        Directory.CreateDirectory(_root);
        Directory.CreateDirectory(_tmpDir);
        _git = new GitService(new LocalOnlyFactory());
        var dir = Directory.CreateDirectory(Candidate);
        File.WriteAllText(Path.Combine(dir.FullName, "x.bin"), new string('b', 100));
        var at = DateTime.UtcNow - TimeSpan.FromHours(3);
        Directory.SetLastWriteTimeUtc(dir.FullName, at);
        return Task.CompletedTask;
    }

    public Task DisposeAsync()
    {
        try { Directory.Delete(_root, true); } catch (IOException) { }
        try { Directory.Delete(_tmpDir, true); } catch (IOException) { }
        return Task.CompletedTask;
    }

    private sealed class LocalOnlyFactory : ILauncherFactory
    {
        public IProcessLauncher Local => LocalProcessRunner.Instance;
        public IProcessLauncher ForOwner(string? ownerId) => Local;
        public IProcessLauncher ForProject(Project project) => Local;
    }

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

    private string PassesPath => Path.Combine(_root, "data", "hygiene", "passes.jsonl");

    private HygieneOptions Options(HygieneMode mode) => new()
    {
        Mode = mode,
        IdleHours = 24,
        TmpMaxAgeHours = 2,
        NightFromHour = 23,
        NightToHour = 23,
    };

    private HygieneService MakeService(string repo)
    {
        var config = new ConfigurationBuilder()
            .AddInMemoryCollection([new KeyValuePair<string, string?>("DataPath", Path.Combine(_root, "data", "projects.json"))])
            .Build();
        var svc = new HygieneService(config, null!, _git, null, null!, null!, null!, null!,
            new LocalOnlyFactory(), new HygieneExecutor(_git, NullLogger<HygieneExecutor>.Instance),
            null!, null!, _history, new HygieneRuntimeSettings(), new HygieneQueue(),
            NullLogger<HygieneService>.Instance);
        svc.ProjectsProvider = () => [new Project { Id = "p1", Name = "Тест", RootPath = repo }];
        svc.ProcessProbeFactory = () => new FakeProc();
        svc.DockerProbeFactory = () => new FakeDocker();
        svc.TreesProvider = (_, _) => Task.FromResult<IReadOnlyList<GitWorktreeInfo>>([]);
        svc.TmpDirProvider = () => _tmpDir;
        return svc;
    }

    [Fact]
    public async Task НочнойПроход_DryRun_TmpНеУдаляется_ТолькоИнвентаризация()
    {
        var repo = Directory.CreateDirectory(Path.Combine(_root, "repo")).FullName;
        var svc = MakeService(repo);

        var report = await svc.RunPassAsync(Options(HygieneMode.DryRun), CancellationToken.None);

        Directory.Exists(Candidate).Should().BeTrue("сухой режим /tmp не трогает");
        report.Tmp.Removed.Should().Be(1, "TmpRemoved в DryRun означает «к удалению»");
        report.Tmp.Failed.Should().Be(0, "в сухом режиме нечего считать ошибки удаления");
        report.FreedBytes.Should().Be(0, "FreedBytes от /tmp в DryRun равен 0");
        // Запись журнала (тот же passes.jsonl, что показала бой): кандидат виден, объём — ноль
        var entries = File.Exists(PassesPath) ? _history.Load(PassesPath, 30) : [];
        entries.Should().ContainSingle();
        entries[0].Mode.Should().Be("DryRun");
        entries[0].TmpRemoved.Should().Be(1);
        entries[0].TmpFailed.Should().Be(0);
        entries[0].FreedBytes.Should().Be(0);
    }

    [Fact]
    public async Task НочнойПроход_On_TmpУдаляется()
    {
        var repo = Directory.CreateDirectory(Path.Combine(_root, "repo-on")).FullName;
        var svc = MakeService(repo);

        var report = await svc.RunPassAsync(Options(HygieneMode.On), CancellationToken.None);

        Directory.Exists(Candidate).Should().BeFalse("Mode=On чистит /tmp по-настоящему");
        report.Tmp.Removed.Should().Be(1);
        report.Tmp.Failed.Should().Be(0);
        report.FreedBytes.Should().BeGreaterThan(0, "объём снесённого каталога учтён");
    }

    // S18: охват /tmp — ГЛОБАЛЬНЫЙ, белый список OnlyProjects его не ограничивает.
    // Записи /tmp — маркеры собственных тестов/сборки CCS (префиксы TmpDirCleaner),
    // привязки к проекту у них нет, поэтому чистка идёт по возрасту по всему /tmp.
    // Три записи: старый кандидат с префиксом (сносится), свежий с префиксом (остаётся —
    // младше порога), старый без префикса (остаётся — чужой маркер не трогаем).
    [Fact]
    public async Task НочнойПроход_On_ТmpЧиститсяГлобально_МимоБелогоСписка()
    {
        var repo = Directory.CreateDirectory(Path.Combine(_root, "repo-global")).FullName;
        var svc = MakeService(repo);

        var fresh = Directory.CreateDirectory(Path.Combine(_tmpDir, "smgr_fresh"));
        var unrelated = Directory.CreateDirectory(Path.Combine(_tmpDir, "unrelated_dir"));
        File.WriteAllText(Path.Combine(unrelated.FullName, "keep.txt"), "x");
        // S18-д (MAJOR 2): каталог состарен — без префикса он остаётся НЕ по возрасту,
        // а по отсутствию маркера CCS; мутация «убрать Matches» краснит этот тест
        Directory.SetLastWriteTimeUtc(unrelated.FullName, DateTime.UtcNow - TimeSpan.FromHours(3));

        // Белый список — проект, которого нет в парке: /tmp всё равно чистится
        var options = new HygieneOptions
        {
            Mode = HygieneMode.On,
            IdleHours = 24,
            TmpMaxAgeHours = 2,
            NightFromHour = 23,
            NightToHour = 23,
            OnlyProjects = ["other-project"],
        };
        var report = await svc.RunPassAsync(options, CancellationToken.None);

        Directory.Exists(Candidate).Should().BeFalse(
            "чистка /tmp глобальная: OnlyProjects=[other-project] её не ограничивает");
        Directory.Exists(fresh.FullName).Should().BeTrue("младше TmpMaxAgeHours — не кандидат");
        Directory.Exists(unrelated.FullName).Should().BeTrue(
            "без префикса из списка TmpDirCleaner — чужую запись не трогаем");
        report.Tmp.Removed.Should().Be(1, "снесён ровно один старый кандидат с префиксом");
    }

    // S18-д (MAJOR 1): MSBuild* — общий артефакт .NET, не маркер CCS. Сокет MSBuild<pid>
    // живого узла сборки и каталог MSBuildTemp* не сносятся: чужой артефакт и сокет
    // живого процесса — вне охвата уборки. Мутация «вернуть MSBuild в Prefixes без
    // pid-проверки» → этот тест краснеет.
    [Fact]
    public async Task НочнойПроход_On_MSBuild_ЖивойСокетИТемпКаталог_НеСносятся()
    {
        var repo = Directory.CreateDirectory(Path.Combine(_root, "repo-msbuild")).FullName;
        var svc = MakeService(repo);

        // Сокет «живого» узла: pid текущего процесса гарантированно жив
        var socket = Path.Combine(_tmpDir, "MSBuild" + Environment.ProcessId);
        File.WriteAllText(socket, "");
        var tempDir = Directory.CreateDirectory(Path.Combine(_tmpDir, "MSBuildTemp_fixture"));
        var at = DateTime.UtcNow - TimeSpan.FromHours(3);
        File.SetLastWriteTimeUtc(socket, at);
        Directory.SetLastWriteTimeUtc(tempDir.FullName, at);

        var report = await svc.RunPassAsync(Options(HygieneMode.On), CancellationToken.None);

        File.Exists(socket).Should().BeTrue("сокет MSBuild<живой pid> — чужой артефакт, проход его оставляет");
        Directory.Exists(tempDir.FullName).Should().BeTrue("MSBuildTemp* — общий артефакт .NET, не маркер CCS");
        report.Tmp.Removed.Should().Be(1, "снесён только старый кандидат smgr_fixture");
    }
}