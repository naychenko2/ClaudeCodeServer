using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.Execution;
using ClaudeHomeServer.Services.Git;
using ClaudeHomeServer.Services.Hygiene;
using FluentAssertions;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;

namespace ClaudeHomeServer.Tests.Services.Hygiene;

// Дневной лёгкий проход (S7): раз в час в дневном окне, только Mode On (Off/DryRun — без
// работы), только очистка артефактов (категория 1) деревьев, простаивающих ≥ IdleDayHours.
// Деревья НЕ сносим, /tmp не трогаем, дорогих git-этапов нет. Потолки: MaxLightTreesPerPass
// (кандидаты, курсор продолжает) и LightBudgetMinutes (время). История — триггер "daypass".
// На настоящем git и настоящих worktree, без хоста.
public class HygieneDayPassTests : IAsyncLifetime
{
    private readonly string _root = Path.Combine(Path.GetTempPath(), "hygiene_day_" + Guid.NewGuid().ToString("N"));
    private GitService _git = null!;
    private readonly HygienePassHistory _history = new();

    public Task InitializeAsync()
    {
        Directory.CreateDirectory(_root);
        _git = new GitService(new LocalOnlyFactory());
        return Task.CompletedTask;
    }

    public Task DisposeAsync()
    {
        try { Directory.Delete(_root, true); } catch (IOException) { }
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

    // Опции дневного прохода: окно «весь день» (час 0..23 ∈ [0, 24)), пустое ночное окно —
    // тик-тесты не задевают ночь, диск щедр — тревога не мешает. S17-d: при Mode=On
    // дневной проход требует белый список (гейт в TickAsync) — фикстура со списком.
    private static HygieneOptions DayOptions(HygieneMode mode = HygieneMode.On, int maxLight = 20,
        int dayFrom = 0, int dayTo = 24, int lightBudget = 5, DateTime? pauseUntil = null) => new()
    {
        Mode = mode,
        OnlyProjects = ["p1"],
        DayPassEnabled = true,
        DayFromHour = dayFrom,
        DayToHour = dayTo,
        IdleDayHours = 2,
        MaxLightTreesPerPass = maxLight,
        LightBudgetMinutes = lightBudget,
        PauseUntil = pauseUntil,
        NightFromHour = 23,
        NightToHour = 23,
        IdleHours = 24,
        TmpMaxAgeHours = 2,
    };

    private HygieneService MakeService(string repo, HygieneExecutor? executor = null)
    {
        var config = new ConfigurationBuilder()
            .AddInMemoryCollection([new KeyValuePair<string, string?>("DataPath", Path.Combine(_root, "data", "projects.json"))])
            .Build();
        var svc = new HygieneService(config, null!, _git, null, null!, null!, null!, null!,
            new LocalOnlyFactory(), executor ?? new HygieneExecutor(_git, NullLogger<HygieneExecutor>.Instance),
            null!, null!, _history, new HygieneRuntimeSettings(), new HygieneQueue(),
            NullLogger<HygieneService>.Instance);
        svc.ProjectsProvider = () => [new Project { Id = "p1", Name = "Тест", RootPath = repo }];
        svc.ProcessProbeFactory = () => new FakeProc();
        svc.DockerProbeFactory = () => new FakeDocker();
        svc.FreeBytesProvider = () => 10_000L * 1024 * 1024 * 1024;
        return svc;
    }

    // Коммит со старой датой: с S11 время коммита репозитория — не сигнал простоя дерева,
    // но старая дата держит фикстуру детерминированной (записи reflog не «свежее» постаренного дерева)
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

    // Старим дерево и файлы gitdir, которые читает LastActivityUtc (HEAD, index, logs/HEAD).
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

    private async Task<(string Repo, string Wt)> MakeRepoWithTree(string name, bool withArtifacts,
        TimeSpan repoAge, TimeSpan treeAge)
    {
        var repo = Path.Combine(_root, "repo-" + name);
        Directory.CreateDirectory(repo);
        await _git.InitAsync(null, repo);
        var old = (DateTime.UtcNow - repoAge).ToString("yyyy-MM-ddTHH:mm:ssZ");
        CommitOld(repo, "base.txt", "a", old);
        var wt = Path.Combine(_root, "wt-" + name);
        await _git.WorktreeAddAsync(null, repo, wt, "feat/" + name);
        if (withArtifacts)
        {
            Directory.CreateDirectory(Path.Combine(wt, "backend", "p", "bin"));
            File.WriteAllText(Path.Combine(wt, "backend", "p", "bin", "x.dll"), new string('b', 50));
        }
        AgeTree(wt, treeAge);
        return (repo, wt);
    }

    // === Объём: только категория 1, дерево не сносится ===

    [Fact]
    public async Task ДневнойПроход_ТолькоАртефакты_ДеревоНеСносится()
    {
        var (repo, wt) = await MakeRepoWithTree("clean", withArtifacts: true,
            TimeSpan.FromHours(4), TimeSpan.FromHours(4));
        var svc = MakeService(repo);

        var report = await svc.RunDayPassAsync(DayOptions(), CancellationToken.None);

        report.Cleaned.Should().Be(1, "артефакты простаивающего дерева очищены (категория 1)");
        report.Removed.Should().Be(0, "дневной проход деревья не сносит");
        Directory.Exists(wt).Should().BeTrue("дерево выжило");
        Directory.Exists(Path.Combine(wt, "backend", "p", "bin")).Should().BeFalse("артефакты снесены");
    }

    [Fact]
    public async Task ДневнойПроход_ДеревоМоложеДневногоПорога_Пропускается()
    {
        // Коммит репозитория час назад, дерево простояло полчаса — моложе порога IdleDayHours=2
        var (repo, wt) = await MakeRepoWithTree("young", withArtifacts: true,
            TimeSpan.FromHours(1), TimeSpan.FromMinutes(30));
        var svc = MakeService(repo);

        var report = await svc.RunDayPassAsync(DayOptions(), CancellationToken.None);

        report.Cleaned.Should().Be(0, "простой меньше дневного порога — не чистим");
        Directory.Exists(Path.Combine(wt, "backend", "p", "bin")).Should().BeTrue("артефакты на месте");
    }

    [Fact]
    public async Task ДневнойПроход_БезАртефактов_НечегоЧистить()
    {
        var (repo, wt) = await MakeRepoWithTree("noart", withArtifacts: false,
            TimeSpan.FromHours(4), TimeSpan.FromHours(4));
        var svc = MakeService(repo);

        var report = await svc.RunDayPassAsync(DayOptions(), CancellationToken.None);

        report.Cleaned.Should().Be(0);
        report.Skipped.Should().Be(2, "основное дерево и дерево без артефактов пропущены дешёвым этапом");
        Directory.Exists(wt).Should().BeTrue();
    }

    // === Потолок кандидатов и курсор продолжения ===

    [Fact]
    public async Task ДневнойПроход_ПотолокКандидатов_КурсорПродолжает()
    {
        var repo = Path.Combine(_root, "repo-cap");
        Directory.CreateDirectory(repo);
        await _git.InitAsync(null, repo);
        var old = DateTime.UtcNow.AddHours(-4).ToString("yyyy-MM-ddTHH:mm:ssZ");
        CommitOld(repo, "base.txt", "a", old);
        var wts = new List<string>();
        foreach (var name in new[] { "wt-a", "wt-b", "wt-c" })
        {
            var wt = Path.Combine(_root, name);
            await _git.WorktreeAddAsync(null, repo, wt, "feat/" + name);
            Directory.CreateDirectory(Path.Combine(wt, "backend", "p", "bin"));
            File.WriteAllText(Path.Combine(wt, "backend", "p", "bin", "x.dll"), new string('b', 50));
            AgeTree(wt, TimeSpan.FromHours(4));
            wts.Add(wt);
        }

        var svc = MakeService(repo);
        var opts = DayOptions(maxLight: 2);

        // Обрыв на первом объекте усечённой пачки — не продвигать курсор за всю пачку.
        var interrupted = await svc.RunDayPassAsync(DayOptions(maxLight: 2, lightBudget: 0), CancellationToken.None);
        interrupted.Aborted.Should().Contain("бюджет");
        File.Exists(svc.DayPassCursorPath()).Should().BeFalse();

        var first = await svc.RunDayPassAsync(opts, CancellationToken.None);
        first.Cleaned.Should().Be(2, "потолок дневного прохода — 2 дерева за проход");
        File.Exists(svc.DayPassCursorPath()).Should().BeTrue("упор в потолок: курсор продолжает");

        var second = await svc.RunDayPassAsync(opts, CancellationToken.None);
        second.Cleaned.Should().Be(1, "второй проход продолжает с третьего дерева по курсору");
        File.Exists(svc.DayPassCursorPath()).Should().BeFalse("полный проход очищает курсор");
        wts.Should().OnlyContain(wt => Directory.Exists(wt), "деревья выжили: дневной проход не сносит");
        wts.Should().OnlyContain(wt => !Directory.Exists(Path.Combine(wt, "backend", "p", "bin")),
            "артефакты всех трёх деревьев снесены");
    }

    // === История: триггер daypass с освобождённым объёмом ===

    [Fact]
    public async Task ДневнойПроход_История_ТриггерDaypass_СОсвобождённымОбъёмом()
    {
        var (repo, _) = await MakeRepoWithTree("hist", withArtifacts: true,
            TimeSpan.FromHours(4), TimeSpan.FromHours(4));
        var svc = MakeService(repo);

        var report = await svc.RunDayPassAsync(DayOptions(), CancellationToken.None);
        report.FreedBytes.Should().BeGreaterThan(0);

        var entries = _history.Load(PassesPath, 30);
        entries.Should().ContainSingle();
        entries[0].Trigger.Should().Be("daypass");
        entries[0].FreedBytes.Should().Be(report.FreedBytes);
        entries[0].Cleaned.Should().Be(1);
    }

    // === Тик: режим, окно, частота ===

    [Fact]
    public async Task ДневнойПроход_Тик_РежимНеOn_БезРаботы()
    {
        var (repo, _) = await MakeRepoWithTree("mode", withArtifacts: true,
            TimeSpan.FromHours(4), TimeSpan.FromHours(4));
        var svc = MakeService(repo);

        await svc.TickAsync(DayOptions(HygieneMode.DryRun), CancellationToken.None);
        await svc.TickAsync(DayOptions(HygieneMode.Off), CancellationToken.None);

        (File.Exists(PassesPath) ? _history.Load(PassesPath, 30) : []).Should().BeEmpty(
            "Off/DryRun — дневной проход без работы");
    }

    [Fact]
    public async Task ДневнойПроход_Тик_ВнеДневногоОкна_НеИдёт()
    {
        var (repo, _) = await MakeRepoWithTree("window", withArtifacts: true,
            TimeSpan.FromHours(4), TimeSpan.FromHours(4));
        var svc = MakeService(repo);

        // Пустое окно: DayFromHour == DayToHour → IsDay всегда false
        await svc.TickAsync(DayOptions(dayFrom: 9, dayTo: 9), CancellationToken.None);

        (File.Exists(PassesPath) ? _history.Load(PassesPath, 30) : []).Should().BeEmpty(
            "вне дневного окна проход не запускается");
    }

    [Fact]
    public async Task ДневнойПроход_Тик_РазВЧас_ВторойТикНеПовторяет()
    {
        var (repo, _) = await MakeRepoWithTree("hour", withArtifacts: true,
            TimeSpan.FromHours(4), TimeSpan.FromHours(4));
        var svc = MakeService(repo);

        await svc.TickAsync(DayOptions(), CancellationToken.None);
        await svc.TickAsync(DayOptions(), CancellationToken.None);

        _history.Load(PassesPath, 30).Should().ContainSingle(e => e.Trigger == "daypass",
            "второй тик в пределах часа — без повторного прохода");
    }

    // === Общий флаг «проход идёт» (S7): дневной тик не пересекается с ночным ===

    [Fact]
    public async Task ОбщийФлаг_ПроходИдёт_ВторойНеСтартует()
    {
        var (repo, _) = await MakeRepoWithTree("flag", withArtifacts: true,
            TimeSpan.FromHours(4), TimeSpan.FromHours(4));
        var svc = MakeService(repo);

        svc.TryBeginPass().Should().BeTrue("первый захват флага");
        svc.TryBeginPass().Should().BeFalse("второй захват — флаг занят");
        svc.PassInProgress.Should().BeTrue();

        await svc.TickAsync(DayOptions(), CancellationToken.None);

        (File.Exists(PassesPath) ? _history.Load(PassesPath, 30) : []).Should().BeEmpty(
            "флаг «проход идёт» удержан — дневной тик не стартует");
    }

    // === Ограничители (c2): пауза и бюджет ===

    [Fact]
    public async Task ДневнойПроход_Тик_ПаузаДо_БезРаботы()
    {
        var (repo, _) = await MakeRepoWithTree("pause", withArtifacts: true,
            TimeSpan.FromHours(4), TimeSpan.FromHours(4));
        var svc = MakeService(repo);

        await svc.TickAsync(DayOptions(pauseUntil: DateTime.UtcNow.AddDays(1)), CancellationToken.None);

        (File.Exists(PassesPath) ? _history.Load(PassesPath, 30) : []).Should().BeEmpty(
            "пауза до — дневной проход без работы");
    }

    [Fact]
    public async Task ДневнойПроход_Бюджет_Исчерпан_КурсорПродолжает()
    {
        var repo = Path.Combine(_root, "repo-budget");
        Directory.CreateDirectory(repo);
        await _git.InitAsync(null, repo);
        var old = DateTime.UtcNow.AddHours(-4).ToString("yyyy-MM-ddTHH:mm:ssZ");
        CommitOld(repo, "base.txt", "a", old);
        var wts = new List<string>();
        foreach (var name in new[] { "wt-a", "wt-b", "wt-c" })
        {
            var wt = Path.Combine(_root, name + "-budget");
            await _git.WorktreeAddAsync(null, repo, wt, "feat/" + name);
            Directory.CreateDirectory(Path.Combine(wt, "backend", "p", "bin"));
            File.WriteAllText(Path.Combine(wt, "backend", "p", "bin", "x.dll"), new string('b', 50));
            AgeTree(wt, TimeSpan.FromHours(4));
            wts.Add(wt);
        }

        // Часы-счётчик исполнителя: первые три отсчёта (пауза, старт, проверка перед первым
        // кандидатом) — начало прохода, дальше время перешагнуло бюджет LightBudgetMinutes=1
        var exec = new HygieneExecutor(_git, NullLogger<HygieneExecutor>.Instance);
        var start = new DateTime(2026, 12, 7, 10, 0, 0, DateTimeKind.Utc);
        var n = 0;
        exec.UtcNow = () => ++n <= 3 ? start : start.AddMinutes(2);

        var svc = MakeService(repo, exec);
        var report = await svc.RunDayPassAsync(DayOptions(lightBudget: 1), CancellationToken.None);

        report.Cleaned.Should().Be(1, "первый объект успел до исчерпания бюджета");
        report.Aborted.Should().Be("бюджет прохода исчерпан (1 мин)");
        File.Exists(svc.DayPassCursorPath()).Should().BeTrue("курсор продолжает со второго дерева");
        Directory.Exists(Path.Combine(wts[0], "backend", "p", "bin")).Should().BeFalse("первое дерево очищено");
        Directory.Exists(Path.Combine(wts[1], "backend", "p", "bin")).Should().BeTrue("остальные не тронуты");
    }

    // === История (c4): ошибка проекта — в записи прохода ===

    [Fact]
    public async Task ДневнойПроход_ОшибкаПроекта_ВИсторииПрохода()
    {
        var (repo, _) = await MakeRepoWithTree("err", withArtifacts: false,
            TimeSpan.FromHours(4), TimeSpan.FromHours(4));
        var svc = MakeService(repo);
        svc.TreesProvider = (_, _) => throw new InvalidOperationException("список не получен");

        var report = await svc.RunDayPassAsync(DayOptions(), CancellationToken.None);

        report.Errors.Should().ContainSingle(e => e.ProjectId == "p1" && e.Message.Contains("список не получен"));
        var entries = _history.Load(PassesPath, 30);
        entries.Should().ContainSingle();
        entries[0].Trigger.Should().Be("daypass");
        entries[0].Errors!.Single().Message.Should().Be("список не получен");
    }
}