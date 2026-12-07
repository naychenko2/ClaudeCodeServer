using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.Execution;
using ClaudeHomeServer.Services.Git;
using ClaudeHomeServer.Services.Hygiene;
using FluentAssertions;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;

namespace ClaudeHomeServer.Tests.Services.Hygiene;

// Единственная точка удаления: потолки, бюджет, пауза, курсор, перепроверка гейтов
// и сторожа инварианта «гигиена не сносит с force:true» (грязное, заблокированное,
// слот ревью — выживают). На настоящем git и настоящих worktree.
public class HygieneExecutorTests : IAsyncLifetime
{
    private readonly string _root = Path.Combine(Path.GetTempPath(), "hygiene_exec_" + Guid.NewGuid().ToString("N"));
    private string _repo = null!;
    private GitService _git = null!;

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

    public async Task InitializeAsync()
    {
        Directory.CreateDirectory(_root);
        _repo = Path.Combine(_root, "repo");
        Directory.CreateDirectory(_repo);
        _git = new GitService(new LocalOnlyFactory());
        await _git.InitAsync(null, _repo);
        File.WriteAllText(Path.Combine(_repo, "base.txt"), "a");
        await _git.StageAllAsync(null, _repo);
        await _git.CommitAsync(null, _repo, "начальный коммит");
    }

    public Task DisposeAsync()
    {
        try { Directory.Delete(_root, true); } catch (IOException) { }
        return Task.CompletedTask;
    }

    private async Task<string> AddTree(string name)
    {
        var path = Path.Combine(_root, name);
        await _git.WorktreeAddAsync(null, _repo, path, $"feat/{name}");
        return path;
    }

    private HygieneExecutor MakeExecutor() => new(_git, NullLogger<HygieneExecutor>.Instance);

    private static HygieneOptions Options(int maxRemovals = 50, int budgetMinutes = 45) => new()
    {
        Mode = HygieneMode.On,
        MaxRemovalsPerPass = maxRemovals,
        PassBudgetMinutes = budgetMinutes,
        NightFromHour = 23,
        NightToHour = 23,
    };

    private static HygieneCandidate Cand(string projectId, string root, string tree, HygieneAction action = HygieneAction.RemoveWorktree) =>
        new(projectId, null, root, tree, "sha", action, "тест");

    private static Task<string?> NoRecheck(HygieneCandidate c, CancellationToken ct) => Task.FromResult<string?>(null);

    [Fact]
    public async Task ПотолокСносов_ДваИзТрёх_КурсорПродолжаетСледующимПроходом()
    {
        var a = await AddTree("wt-a");
        var b = await AddTree("wt-b");
        var c = await AddTree("wt-c");
        var exec = MakeExecutor();
        var candidates = new[] { Cand("p1", _repo, a), Cand("p1", _repo, b), Cand("p1", _repo, c) };

        var first = await exec.ExecuteAsync(candidates, Options(maxRemovals: 2), null, NoRecheck, CancellationToken.None);
        first.Removed.Should().Be(2);
        first.Aborted.Should().NotBeNull();
        first.Cursor.Should().NotBeNull();
        Directory.Exists(a).Should().BeFalse();
        Directory.Exists(b).Should().BeFalse();
        Directory.Exists(c).Should().BeTrue("третий кандидат остаётся до следующего прохода");

        // Второй проход с курсором продолжает с wt-c: снятые деревья отсортированы до курсора
        // и курсором отсекаются — до них дело не доходит (иначе они попали бы в перепроверку/снос)
        var second = await exec.ExecuteAsync(candidates, Options(maxRemovals: 2), first.Cursor,
            NoRecheck, CancellationToken.None);
        second.Removed.Should().Be(1);
        second.Skipped.Should().Be(0, "кандидаты до курсора отсеяны курсором, а не пропущены сносом");
        second.Aborted.Should().BeNull("проход прошёл до конца");
        second.Cursor.Should().BeNull("полный проход очищает курсор");
        Directory.Exists(c).Should().BeFalse();
    }

    [Fact]
    public async Task БюджетПрохода_Исчерпан_ПроходПрерванСПричиной()
    {
        var a = await AddTree("wt-a");
        var b = await AddTree("wt-b");
        var exec = MakeExecutor();
        var start = new DateTime(2026, 12, 7, 2, 0, 0, DateTimeKind.Utc);
        // Часы-счётчик: первые три отсчёта (пауза, старт, проверка перед первым кандидатом) —
        // начало прохода, дальше время перешагнуло бюджет
        var n = 0;
        exec.UtcNow = () => ++n <= 3 ? start : start.AddMinutes(2);

        var outcome = await exec.ExecuteAsync(
            [Cand("p1", _repo, a), Cand("p1", _repo, b)], Options(budgetMinutes: 1), null, NoRecheck, CancellationToken.None);

        outcome.Removed.Should().Be(1, "первый снос успел до исчерпания бюджета");
        outcome.Aborted.Should().Be("бюджет прохода исчерпан (1 мин)");
        outcome.Cursor.Should().NotBeNull("следующий проход продолжает с wt-b");
        Directory.Exists(a).Should().BeFalse();
        Directory.Exists(b).Should().BeTrue();
    }

    [Fact]
    public async Task ПаузаДоБудущего_НеУдаляетНичего()
    {
        var a = await AddTree("wt-a");
        var exec = MakeExecutor();
        var options = new HygieneOptions
        {
            Mode = HygieneMode.On,
            PauseUntil = DateTime.UtcNow.AddHours(1),
            NightFromHour = 23,
            NightToHour = 23,
        };

        var outcome = await exec.ExecuteAsync([Cand("p1", _repo, a)], options, null, NoRecheck, CancellationToken.None);
        outcome.Removed.Should().Be(0);
        outcome.Cleaned.Should().Be(0);
        outcome.Aborted.Should().StartWith("пауза до");
        Directory.Exists(a).Should().BeTrue();
    }

    [Fact]
    public async Task РежимНеOn_ТочкаУдаленияНеСноситДажеЕслиПозвалиНапрямую()
    {
        var a = await AddTree("wt-dryrun");
        var exec = MakeExecutor();
        // S3/S4 по контракту зовут исполнитель напрямую; боевой конфиг по умолчанию DryRun —
        // гейт режима стоит в самой точке удаления, а не только в вызывающем (ревью R-S1)
        var options = new HygieneOptions
        {
            Mode = HygieneMode.DryRun,
            NightFromHour = 23,
            NightToHour = 23,
        };

        var outcome = await exec.ExecuteAsync([Cand("p1", _repo, a)], options, null, NoRecheck, CancellationToken.None);

        outcome.Removed.Should().Be(0);
        outcome.Cleaned.Should().Be(0);
        outcome.Aborted.Should().StartWith("режим не On");
        Directory.Exists(a).Should().BeTrue("в DryRun точка удаления не сносит — даже при прямом вызове");
    }

    [Fact]
    public async Task ПерепроверкаОтказала_КандидатПропускается()
    {
        var a = await AddTree("wt-a");
        var b = await AddTree("wt-b");
        var exec = MakeExecutor();

        var outcome = await exec.ExecuteAsync(
            [Cand("p1", _repo, a), Cand("p1", _repo, b)], Options(), null,
            (c, ct) => Task.FromResult<string?>(c.TreePath == a ? "держит задача" : null),
            CancellationToken.None);

        outcome.Skipped.Should().Be(1);
        outcome.Removed.Should().Be(1);
        Directory.Exists(a).Should().BeTrue("отказ перепроверки — дерево не сносим");
        Directory.Exists(b).Should().BeFalse();
    }

    // === Сторожа инварианта: гигиена зовёт WorktreeRemoveAsync только с force:false ===

    [Fact]
    public async Task Сторож_ГрязноеДеревоНеСносится()
    {
        var dirty = await AddTree("wt-dirty");
        File.WriteAllText(Path.Combine(dirty, "правки.txt"), "не закоммичено");
        var exec = MakeExecutor();

        var outcome = await exec.ExecuteAsync([Cand("p1", _repo, dirty)], Options(), null, NoRecheck, CancellationToken.None);

        outcome.Removed.Should().Be(0);
        outcome.Skipped.Should().Be(1);
        Directory.Exists(dirty).Should().BeTrue("force:false — git сам отказывает грязному дереву");
    }

    private static void Git(string repo, params string[] args)
    {
        var psi = new System.Diagnostics.ProcessStartInfo("git", args)
        {
            WorkingDirectory = repo,
            RedirectStandardError = true,
        };
        using var p = System.Diagnostics.Process.Start(psi)!;
        var err = p.StandardError.ReadToEnd();
        p.WaitForExit();
        p.ExitCode.Should().Be(0, $"git {string.Join(' ', args)}: {err}");
    }

    [Fact]
    public async Task Сторож_ЗаблокированноеДеревоНеСносится()
    {
        var locked = await AddTree("wt-locked");
        Git(_repo, "worktree", "lock", locked);
        var exec = MakeExecutor();

        var outcome = await exec.ExecuteAsync([Cand("p1", _repo, locked)], Options(), null, NoRecheck, CancellationToken.None);

        outcome.Removed.Should().Be(0);
        Directory.Exists(locked).Should().BeTrue();
    }

    [Fact]
    public async Task Сторож_СлотРевьюСноситТолькоПул()
    {
        var slot = Path.Combine(_root, "wt-slot");
        Directory.CreateDirectory(slot);
        File.WriteAllText(slot + ReviewTreePool.MarkerSuffix, "маркер слота");
        var exec = MakeExecutor();

        var outcome = await exec.ExecuteAsync([Cand("p1", _repo, slot)], Options(), null, NoRecheck, CancellationToken.None);

        outcome.Removed.Should().Be(0);
        outcome.Skipped.Should().Be(1);
        Directory.Exists(slot).Should().BeTrue("слот ревью — только через RemoveSlotsOfWaveAsync");
    }

    // === Ошибка проекта — не тихий continue, а запись в отчёте прохода ===

    [Fact]
    public async Task ОшибкаСпискаПроекта_ПроходНеПадает_ПроектВОтчёте()
    {
        var goodRepo = Path.Combine(_root, "good-repo");
        Directory.CreateDirectory(goodRepo);
        await _git.InitAsync(null, goodRepo);
        File.WriteAllText(Path.Combine(goodRepo, "base.txt"), "a");
        await _git.StageAllAsync(null, goodRepo);
        await _git.CommitAsync(null, goodRepo, "начальный коммит");
        var goodHead = await _git.LocalTipAsync(null, goodRepo, "HEAD");

        var config = new ConfigurationBuilder()
            .AddInMemoryCollection([new KeyValuePair<string, string?>("DataPath", Path.Combine(_root, "data", "projects.json"))])
            .Build();
        var svc = new HygieneService(config, null!, _git, null, null!, null!, null!, null!, null!,
            MakeExecutor(), null!, null!, null!, new HygieneRuntimeSettings(), NullLogger<HygieneService>.Instance);
        var bad = new Project { Id = "bad", Name = "Битый", RootPath = Path.Combine(_root, "bad") };
        var good = new Project { Id = "good", Name = "Целый", RootPath = goodRepo };
        svc.ProjectsProvider = () => [bad, good];
        svc.TreesProvider = (p, ct) => p.Id == "bad"
            ? throw new InvalidOperationException("список не получен")
            : Task.FromResult<IReadOnlyList<GitWorktreeInfo>>([new GitWorktreeInfo(goodRepo, goodHead, "main", false, false)]);
        svc.ProcessProbeFactory = () => new FakeProc();
        svc.DockerProbeFactory = () => new FakeDocker();

        var report = await svc.RunPassAsync(Options(), CancellationToken.None);

        report.Errors.Should().ContainSingle(e => e.ProjectId == "bad" && e.Message.Contains("список не получен"));
        report.Scanned.Should().Be(1, "основное дерево целого проекта просмотрено");
    }
}