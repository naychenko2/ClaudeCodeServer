using System.Diagnostics;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services.Execution;
using ClaudeHomeServer.Services.Git;
using ClaudeHomeServer.Services.Hygiene;
using FluentAssertions;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;
using Xunit.Abstractions;

namespace ClaudeHomeServer.Tests.Services.Hygiene;

// Параллельный сбор кандидатов (дефект 627d7933): дорогой git-этап (влито/чисто/ignored)
// был узким местом /plan и /scan по всему парку — сбор по ~1500 объектам не укладывался
// в 300-секундный фронтовый таймаут. Два сторожа:
//  1) потолок одновременности соблюдается — не больше CollectParallelism тел дорогого
//     этапа идут разом (шов ExpandFactsAsync, без настоящих git-процессов);
//  2) бюджет — фикстура из 60 деревьев параллельно собирается в разы быстрее
//     последовательного сбора (CollectParallelism=1 — прежнее поведение).
// На настоящем git и настоящих worktree.
public class HygieneCollectParallelismTests(ITestOutputHelper output) : IAsyncLifetime
{
    private readonly string _root = Path.Combine(Path.GetTempPath(), "hygiene_par_" + Guid.NewGuid().ToString("N"));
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
        Git(_repo, "branch", "-M", "main");
    }

    public Task DisposeAsync()
    {
        try { Directory.Delete(_root, true); } catch (IOException) { }
        return Task.CompletedTask;
    }

    private static void Git(string repo, params string[] args)
    {
        var psi = new ProcessStartInfo("git", string.Join(' ', args)) { WorkingDirectory = repo };
        using var p = Process.Start(psi)!;
        p.WaitForExit();
    }

    private static void CommitOld(string repo, string file, string content, string date)
    {
        File.WriteAllText(Path.Combine(repo, file), content);
        foreach (var args in new[] { "add -A", $"-c user.name=test -c user.email=test@test commit -m \"t {file}\"" })
        {
            var psi = new ProcessStartInfo("git", args) { WorkingDirectory = repo };
            psi.Environment["GIT_COMMITTER_DATE"] = date;
            psi.Environment["GIT_AUTHOR_DATE"] = date;
            using var p = Process.Start(psi)!;
            p.WaitForExit();
        }
    }

    // Фикстура: count влитых чистых простаивающих деревьев. Каждое дерево добавляется,
    // затем main шагает вперёд — ветка дерева остаётся строгим предком кончика main
    // (влито). Дерево старится по всем сигналам, которые читает LastActivityUtc.
    private async Task<List<string>> AddMergedTreesAsync(int count)
    {
        var old = DateTime.UtcNow.AddDays(-40).ToString("yyyy-MM-ddTHH:mm:ssZ");
        var paths = new List<string>();
        for (var i = 0; i < count; i++)
        {
            var wt = Path.Combine(_root, $"wt-{i:D2}");
            await _git.WorktreeAddAsync(null, _repo, wt, $"feat/wt-{i:D2}");
            CommitOld(_repo, $"later-{i:D2}.txt", "b", old);
            AgeTree(wt, TimeSpan.FromDays(40));
            paths.Add(wt);
        }
        return paths;
    }

    // Старим дерево и файлы gitdir, которые читает LastActivityUtc (HEAD, index, logs/HEAD):
    // иначе дерево выглядит «недавно правленым» и дешёвый этап пропускает его до дорогого.
    // Reflog старим и по СОДЕРЖИМОМУ: LastActivityUtc берёт время из строки записи.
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

    private HygieneService MakeService()
    {
        var config = new ConfigurationBuilder()
            .AddInMemoryCollection([new KeyValuePair<string, string?>("DataPath", Path.Combine(_root, "data", "projects.json"))])
            .Build();
        var svc = new HygieneService(config, null!, _git, null, null!, null!, null!, null!, null!,
            null!, null!, null!, null!, new HygieneRuntimeSettings(), new HygieneQueue(),
            NullLogger<HygieneService>.Instance);
        svc.ProjectsProvider = () => [new Project { Id = "p1", Name = "Тест", RootPath = _repo }];
        svc.ProcessProbeFactory = () => new FakeProc();
        svc.DockerProbeFactory = () => new FakeDocker();
        return svc;
    }

    private static HygieneOptions Options(int parallelism) => new()
    {
        Mode = HygieneMode.DryRun,
        CollectParallelism = parallelism,
        NightFromHour = 23,
        NightToHour = 23,
    };

    // Потолок одновременности: шов дорогого этапа считает тела, идущие разом. Мутация
    // «снять семафор» (MapAsync без ограничения) → maxInFlight > 4 → тест краснеет.
    [Fact]
    public async Task СборКандидатов_ПотолокПараллелизмаСоблюдается()
    {
        await AddMergedTreesAsync(12);
        var svc = MakeService();
        var inFlight = 0;
        var maxInFlight = 0;
        var calls = 0;
        var gate = new object();
        svc.ExpandFactsAsync = (project, tree, tip, facts, ct) =>
        {
            lock (gate) { calls++; var cur = ++inFlight; if (cur > maxInFlight) maxInFlight = cur; }
            return Task.Delay(15, ct).ContinueWith(_ =>
            {
                lock (gate) inFlight--;
                // Факты «влито, чисто, ignored нет» — решение доходит до кандидата
                return facts with { IsMerged = true, IsClean = true, IgnoredFiles = [] };
            }, TaskScheduler.Default);
        };

        var candidates = await svc.CollectCandidatesAsync(Options(parallelism: 4), null, CancellationToken.None);

        calls.Should().Be(12, "дорогой этап вызван для каждого из 12 деревьев");
        candidates.Should().HaveCount(12, "параллельный сбор не теряет решения");
        maxInFlight.Should().BeLessOrEqualTo(4, "потолок CollectParallelism=4 соблюдён");
        maxInFlight.Should().BeGreaterThan(1, "параллелизм реально работает, а не деградирует в последовательный");
    }

    // Бюджет: фикстура из 60 деревьев. Параллельный сбор (CollectParallelism=4) должен
    // быть как минимум вдвое быстрее последовательного (CollectParallelism=1 — прежнее
    // поведение). Мутация «MapAsync всегда с лимитом 1» → время не меняется → тест краснеет.
    [Fact]
    public async Task СборКандидатов_60Деревьев_ПараллельноВРазыБыстрееПоследовательно()
    {
        await AddMergedTreesAsync(60);
        var svc = MakeService();

        var serial = await MeasureAsync(svc, Options(parallelism: 1));
        var parallel = await MeasureAsync(svc, Options(parallelism: 4));
        output.WriteLine($"Замер 60 деревьев: последовательно {serial:F0} мс, параллельно (N=4) {parallel:F0} мс, ускорение ×{serial / parallel:F1}");

        parallel.Should().BeLessThan(serial / 2,
            $"60 деревьев: последовательно {serial:F0} мс, параллельно {parallel:F0} мс");
    }

    private static async Task<double> MeasureAsync(HygieneService svc, HygieneOptions options)
    {
        var sw = Stopwatch.StartNew();
        var candidates = await svc.CollectCandidatesAsync(options, null, CancellationToken.None);
        sw.Stop();
        candidates.Should().NotBeEmpty("фикстура — влитые чистые простаивающие деревья");
        return sw.Elapsed.TotalMilliseconds;
    }
}