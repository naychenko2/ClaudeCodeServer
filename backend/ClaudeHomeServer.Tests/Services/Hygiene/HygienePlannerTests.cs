using System.Diagnostics;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.Execution;
using ClaudeHomeServer.Services.Git;
using ClaudeHomeServer.Services.Hygiene;
using FluentAssertions;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;

namespace ClaudeHomeServer.Tests.Services.Hygiene;

// Выбор кандидатов уборки: чистая логика + git-этап на настоящем репозитории.
// Цена ошибки несимметрична — лишний пропуск стоит гигабайты на диске, лишняя чистка
// живого дерева стоит работающей сборки или потерянных правок.
public class HygienePlannerTests
{
    private static readonly DateTime Now = new(2026, 10, 26, 3, 0, 0, DateTimeKind.Utc);
    private static readonly TimeSpan Idle = TimeSpan.FromHours(24);

    private static HygieneFacts Idle25h(Func<HygieneFacts, HygieneFacts>? tweak = null)
    {
        var f = new HygieneFacts("/w/a", IsPrimary: false, Exists: true, Locked: false, Busy: false,
            LastActivityUtc: Now.AddHours(-25), HasArtifacts: true);
        return tweak?.Invoke(f) ?? f;
    }

    [Fact]
    public void ОсновноеДерево_ПропускаетсяДажеЕслиПростаивает()
    {
        var d = HygienePlanner.Decide(Idle25h(f => f with { IsPrimary = true }), Now, Idle, true);
        d.Action.Should().Be(HygieneAction.Skip);
    }

    [Fact]
    public void ДеревоСПроцессом_Пропускается()
    {
        var d = HygienePlanner.Decide(Idle25h(f => f with { Busy = true }), Now, Idle, true);
        d.Action.Should().Be(HygieneAction.Skip);
        d.Reason.Should().Contain("процесс");
    }

    [Fact]
    public void НедавноПравленноеДерево_Пропускается()
    {
        var d = HygienePlanner.Decide(
            Idle25h(f => f with { LastActivityUtc = Now.AddHours(-23) }), Now, Idle, true);
        d.Action.Should().Be(HygieneAction.Skip);
    }

    [Fact]
    public void ПростаивающееДерево_ЧиститАртефакты()
    {
        var d = HygienePlanner.Decide(Idle25h(), Now, Idle, true);
        d.Action.Should().Be(HygieneAction.CleanArtifacts);
    }

    [Fact]
    public void ПростаивающееБезАртефактов_Пропускается()
    {
        var d = HygienePlanner.Decide(Idle25h(f => f with { HasArtifacts = false }), Now, Idle, true);
        d.Action.Should().Be(HygieneAction.Skip);
    }

    [Fact]
    public void ВлитоеЧистоеПростаивающее_Снимается()
    {
        var d = HygienePlanner.Decide(
            Idle25h(f => f with { IsMerged = true, IsClean = true }), Now, Idle, true);
        d.Action.Should().Be(HygieneAction.RemoveWorktree);
    }

    [Theory]
    [InlineData(null, true)]
    [InlineData(true, null)]
    [InlineData(true, false)]
    [InlineData(false, true)]
    public void НеПодтверждённоВлитоеИлиГрязное_НеСнимается(bool? merged, bool? clean)
    {
        var d = HygienePlanner.Decide(
            Idle25h(f => f with { IsMerged = merged, IsClean = clean }), Now, Idle, true);
        d.Action.Should().Be(HygieneAction.CleanArtifacts);
    }

    [Fact]
    public void ЗаблокированноеИлиСОткрытойЗадачей_НеСнимается()
    {
        var merged = Idle25h(f => f with { IsMerged = true, IsClean = true });
        HygienePlanner.Decide(merged with { Locked = true }, Now, Idle, true)
            .Action.Should().Be(HygieneAction.CleanArtifacts);
        HygienePlanner.Decide(merged with { HasOpenTask = true }, Now, Idle, true)
            .Action.Should().Be(HygieneAction.CleanArtifacts);
    }

    [Fact]
    public void СнятиеВыключено_ВлитоеТолькоЧистится()
    {
        var d = HygienePlanner.Decide(
            Idle25h(f => f with { IsMerged = true, IsClean = true }), Now, Idle, removeMerged: false);
        d.Action.Should().Be(HygieneAction.CleanArtifacts);
    }

    [Theory]
    [InlineData(2, 6, 3, true)]
    [InlineData(2, 6, 6, false)]
    [InlineData(22, 4, 23, true)]
    [InlineData(22, 4, 1, true)]
    [InlineData(22, 4, 12, false)]
    public void НочноеОкно_УчитываетПереходЧерезПолночь(int from, int to, int hour, bool expected)
    {
        var o = new HygieneOptions { NightFromHour = from, NightToHour = to };
        o.IsNight(new DateTime(2026, 10, 26, hour, 0, 0)).Should().Be(expected);
    }

    [Fact]
    public void Проба_СовпадаетПоГраницеКомпонентаПути()
    {
        var procs = new List<(string?, string)>
        {
            ("/w/ClaudeCodeServer-ab/backend", ""),
            (null, "dotnet /w/ClaudeCodeServer-x/backend/A/bin/Debug/net10.0/A.dll"),
        };
        ProcWorktreeProcessProbe.Matches(procs, "/w/ClaudeCodeServer-a").Should().BeFalse();
        ProcWorktreeProcessProbe.Matches(procs, "/w/ClaudeCodeServer-ab").Should().BeTrue();
        ProcWorktreeProcessProbe.Matches(procs, "/w/ClaudeCodeServer-x").Should().BeTrue();
    }

    // === Игнорируемый гейт (c3-а): git status ignored не видит, а снос уносит их молча ===

    [Fact]
    public void ДереСIgnoredВнеБелогоСписка_НеКандидат()
    {
        var d = HygienePlanner.Decide(
            Idle25h(f => f with { IsMerged = true, IsClean = true, IgnoredFiles = ["appsettings.Local.json"] }),
            Now, Idle, true);
        d.Action.Should().Be(HygieneAction.Skip);
        d.Reason.Should().Be("есть ignored: appsettings.Local.json");
    }

    [Fact]
    public void IgnoredВБеломСписке_НеМешаетСносу()
    {
        var d = HygienePlanner.Decide(
            Idle25h(f => f with
            {
                IsMerged = true, IsClean = true,
                IgnoredFiles = ["backend/Proj/bin/Debug/net10.0/a.dll", "frontend/node_modules/x/index.js"],
            }),
            Now, Idle, true);
        d.Action.Should().Be(HygieneAction.RemoveWorktree);
    }

    [Fact]
    public void БелымСписком_ТолькоКаталогиАртефактов()
    {
        HygienePlanner.IsIgnoredWhitelisted("backend/Proj/obj/x.g.cs").Should().BeTrue();
        HygienePlanner.IsIgnoredWhitelisted("frontend/dist/bundle.js").Should().BeTrue();
        HygienePlanner.IsIgnoredWhitelisted("appsettings.Local.json").Should().BeFalse();
        HygienePlanner.IsIgnoredWhitelisted(".cc-attachments/img.png").Should().BeFalse();
        HygienePlanner.IsIgnoredWhitelisted("qa/data.json").Should().BeFalse();
    }

    // === Простой по времени последнего коммита (c3-г): копия с сохранёнными mtime ===

    [Fact]
    public void СвежийКоммитРепозитория_ОпровергаетСтарыйMtime()
    {
        // Копия с сохранёнными mtime выглядит забытой (25 ч), но последний коммит — час назад
        var f = Idle25h(f => f with { LastCommitUtc = Now.AddHours(-1) });
        HygienePlanner.SkipReason(f, Now, Idle).Should().Be("правки моложе порога");
    }

    [Fact]
    public void СтарыйКоммитИСтарыйMtime_Кандидат()
    {
        var f = Idle25h(f => f with { LastCommitUtc = Now.AddHours(-30) });
        HygienePlanner.SkipReason(f, Now, Idle).Should().BeNull();
    }

    // === Git-этап на настоящем репозитории ===

    private sealed class LocalOnlyFactory : ILauncherFactory
    {
        public IProcessLauncher Local => LocalProcessRunner.Instance;
        public IProcessLauncher ForOwner(string? ownerId) => Local;
        public IProcessLauncher ForProject(Project project) => Local;
    }

    private static void Git(string repo, params string[] args)
    {
        var psi = new ProcessStartInfo("git", args)
        {
            WorkingDirectory = repo,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
        };
        using var p = Process.Start(psi)!;
        var err = p.StandardError.ReadToEnd();
        p.WaitForExit();
        p.ExitCode.Should().Be(0, $"git {string.Join(' ', args)}: {err}");
    }

    private static void Commit(string repo, string file, string content, string? date = null)
    {
        File.WriteAllText(System.IO.Path.Combine(repo, file), content);
        foreach (var args in new[] { "add -A", $"-c user.name=test -c user.email=test@test commit -m \"t {file}\"" })
        {
            var psi = new ProcessStartInfo("git", args) { WorkingDirectory = repo };
            if (date is not null)
            {
                psi.Environment["GIT_COMMITTER_DATE"] = date;
                psi.Environment["GIT_AUTHOR_DATE"] = date;
            }
            using var p = Process.Start(psi)!;
            p.WaitForExit();
            p.ExitCode.Should().Be(0, $"git {args}");
        }
    }

    private static HygieneService MakeService(GitService git) =>
        new(new ConfigurationBuilder().Build(), null!, git, null, null!, null!, null!, null!, null!, null!, null!,
            null!, null!, new HygieneRuntimeSettings(), new HygieneQueue(), NullLogger<HygieneService>.Instance);

    [Fact]
    public async Task ВлитаВMain_НоHEADОсновногоДереваДругой_КандидатНаСнос()
    {
        using var repo = new TempRepo();
        var git = new GitService(new LocalOnlyFactory());
        await git.InitAsync(null, repo.Path);
        Commit(repo.Path, "base.txt", "a");
        var wt = Path.Combine(repo.Root, "wt-merged");
        await git.WorktreeAddAsync(null, repo.Path, wt, "feat/merged");
        Commit(wt, "feature.txt", "b");
        // Ветка влита в main (fast-forward), затем основное дерево переведено на старый коммит
        Git(repo.Path, "merge", "feat/merged");
        Git(repo.Path, "checkout", "-b", "old-view", "HEAD~1");

        var svc = MakeService(git);
        var project = new Project { Id = "p1", RootPath = repo.Path };
        var mainHead = await git.LocalTipAsync(null, repo.Path, "HEAD");
        // Кончик main — не то, что чекаут основного дерева
        var tip = await svc.ResolveBranchTipAsync(project, CancellationToken.None);
        tip.Should().NotBe(mainHead);
        tip.Should().Be(await git.LocalTipAsync(null, repo.Path, "refs/heads/main"));

        var treeHead = await git.LocalTipAsync(null, wt, "HEAD");
        (await svc.IsMergedAsync(project, new GitWorktreeInfo(wt, treeHead, "feat/merged", false, false), tip,
            CancellationToken.None)).Should().BeTrue();
    }

    [Fact]
    public async Task ВеткаНеВлита_ПропускСПричиной()
    {
        using var repo = new TempRepo();
        var git = new GitService(new LocalOnlyFactory());
        await git.InitAsync(null, repo.Path);
        Commit(repo.Path, "base.txt", "a");
        var wt = Path.Combine(repo.Root, "wt-unmerged");
        await git.WorktreeAddAsync(null, repo.Path, wt, "feat/unmerged");
        Commit(wt, "unique.txt", "уникальная правка, которой нет в main");

        var svc = MakeService(git);
        var project = new Project { Id = "p1", RootPath = repo.Path };
        var tip = await svc.ResolveBranchTipAsync(project, CancellationToken.None);
        var treeHead = await git.LocalTipAsync(null, wt, "HEAD");
        (await svc.IsMergedAsync(project, new GitWorktreeInfo(wt, treeHead, "feat/unmerged", false, false), tip,
            CancellationToken.None)).Should().BeFalse();

        var facts = Idle25h(f => f with { IsMerged = false, HasArtifacts = false });
        var d = HygienePlanner.Decide(facts, Now, Idle, true);
        d.Action.Should().Be(HygieneAction.Skip);
        d.Reason.Should().Be("ветка не влита");
    }

    [Fact]
    public async Task НетЛокальныхMainMaster_КончикВеткиНеизвестен_НеHeadОсновногоДерева()
    {
        using var repo = new TempRepo();
        var git = new GitService(new LocalOnlyFactory());
        await git.InitAsync(null, repo.Path);
        Commit(repo.Path, "base.txt", "a");
        // Ветка по умолчанию переименована: локальных main/master нет — кончик «не знаем».
        // Фолбэк на HEAD основного дерева (старое поведение) здесь ровно та ловушка, ради
        // которой шаг делался: в HEAD может быть чекаут фичи (ревью R-S1, major 2).
        Git(repo.Path, "branch", "-M", "trunk");

        var svc = MakeService(git);
        var project = new Project { Id = "p1", RootPath = repo.Path };
        var mainHead = await git.LocalTipAsync(null, repo.Path, "HEAD");
        mainHead.Should().NotBeNull("основное дерево зачекаучено — старое сравнение дало бы именно его");

        var tip = await svc.ResolveBranchTipAsync(project, CancellationToken.None);
        tip.Should().BeNull("нет локальной main/master — «не знаем», а не HEAD основного дерева");

        // «Не знаем» → IsMerged == null → Decide не даёт RemoveWorktree
        var wt = Path.Combine(repo.Root, "wt-x");
        await git.WorktreeAddAsync(null, repo.Path, wt, "feat/x");
        var treeHead = await git.LocalTipAsync(null, wt, "HEAD");
        (await svc.IsMergedAsync(project, new GitWorktreeInfo(wt, treeHead, "feat/x", false, false), tip,
            CancellationToken.None)).Should().BeNull();
    }

    [Fact]
    public async Task LastCommitTimeAsync_ЧитаетВремяКоммита()
    {
        using var repo = new TempRepo();
        var git = new GitService(new LocalOnlyFactory());
        await git.InitAsync(null, repo.Path);
        var old = DateTime.UtcNow.AddHours(-30);
        Commit(repo.Path, "old.txt", "a", old.ToString("yyyy-MM-ddTHH:mm:ssZ"));

        var when = await git.LastCommitTimeAsync(null, repo.Path, CancellationToken.None);
        when.Should().NotBeNull();
        (when!.Value - old.ToUniversalTime()).Duration().Should().BeLessThan(TimeSpan.FromMinutes(2));
    }

    // Временный репозиторий с удалением
    private sealed class TempRepo : IDisposable
    {
        public string Root { get; } =
            System.IO.Path.Combine(System.IO.Path.GetTempPath(), "hygiene_planner_" + Guid.NewGuid().ToString("N"));
        public string Path => System.IO.Path.Combine(Root, "repo");

        public TempRepo() => Directory.CreateDirectory(Path);

        public void Dispose()
        {
            try { Directory.Delete(Root, true); } catch (IOException) { }
        }
    }
}