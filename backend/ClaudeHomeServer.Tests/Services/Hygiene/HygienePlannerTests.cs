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
        // IgnoredFiles = [] — проверено, игнорируемых нет; null («не проверены») снос запрещает
        var d = HygienePlanner.Decide(
            Idle25h(f => f with { IsMerged = true, IsClean = true, IgnoredFiles = [] }), Now, Idle, true);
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
    public void IgnoredВнеБелогоСписка_БлокируетСносНоНеОчистку()
    {
        // m1: гейт блокирует ТОЛЬКО снос — очистка артефактов ignored-файлов не касается,
        // и дерево с appsettings.Local.json должно чиститься ночью (иначе цель фичи не достигается)
        var d = HygienePlanner.Decide(
            Idle25h(f => f with { IsMerged = true, IsClean = true, IgnoredFiles = ["appsettings.Local.json"] }),
            Now, Idle, true);
        d.Action.Should().Be(HygieneAction.CleanArtifacts);
        d.Reason.Should().Be("есть ignored: appsettings.Local.json");

        // Артефактов нет — чистить нечего, остаётся Skip с той же причиной
        var noArtifacts = HygienePlanner.Decide(
            Idle25h(f => f with
            {
                IsMerged = true, IsClean = true, HasArtifacts = false,
                IgnoredFiles = ["appsettings.Local.json"],
            }),
            Now, Idle, true);
        noArtifacts.Action.Should().Be(HygieneAction.Skip);
        noArtifacts.Reason.Should().Be("есть ignored: appsettings.Local.json");
    }

    [Fact]
    public void ИгнорированныеНеПроверены_СносЗапрещён()
    {
        // M1: null — сбой git или ещё не считались. «Нет ignored-файлов» и «проверить не
        // смогли» — разные утверждения: снос запрещён (fail-closed), очистка артефактов — нет
        var d = HygienePlanner.Decide(
            Idle25h(f => f with { IsMerged = true, IsClean = true }), Now, Idle, true);
        d.Action.Should().Be(HygieneAction.CleanArtifacts);
        d.Reason.Should().Be("ignored не проверены");

        var noArtifacts = HygienePlanner.Decide(
            Idle25h(f => f with { IsMerged = true, IsClean = true, HasArtifacts = false }), Now, Idle, true);
        noArtifacts.Action.Should().Be(HygieneAction.Skip);
        noArtifacts.Reason.Should().Be("ignored не проверены");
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

    // === Простой по сигналам самого дерева (S11): время коммита основного checkout
    // в расчёт не входит — граница полуполуинтервала [idle, ∞) ===

    [Fact]
    public void АктивностьРовноНаПороге_Кандидат()
    {
        // Полуполуинтервал: активность ровно на пороге простоя — уже кандидат
        var f = Idle25h(f => f with { LastActivityUtc = Now.AddHours(-24) });
        HygienePlanner.SkipReason(f, Now, Idle).Should().BeNull();
    }

    [Fact]
    public void АктивностьМоложеПорогаНаСекунду_Пропускается()
    {
        var f = Idle25h(f => f with { LastActivityUtc = Now.AddHours(-24).AddSeconds(1) });
        HygienePlanner.SkipReason(f, Now, Idle).Should().Be("правки моложе порога");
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

    private static HygieneService MakeService(GitService git, ProjectManager? projects = null) =>
        new(new ConfigurationBuilder().Build(), projects!, git, null, null!, null!, null!, null!, null!, null!, null!,
            null!, null!, new HygieneRuntimeSettings(), new HygieneQueue(), NullLogger<HygieneService>.Instance);

    // Пробы для тестов recheck: процессом дерево не занято, docker-монтирований нет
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

    // === S11: простой по сигналам самого дерева (LastActivityUtc) на реальном git ===

    private static string ResolveGitDir(string worktreePath)
    {
        var gitFile = Path.Combine(worktreePath, ".git");
        if (Directory.Exists(gitFile)) return gitFile;
        var line = File.ReadLines(gitFile).First(l => l.StartsWith("gitdir:", StringComparison.Ordinal));
        return line["gitdir:".Length..].Trim();
    }

    // Старим сигналы дерева на заданное время: корень, HEAD/index и СОДЕРЖИМОЕ reflog —
    // LastActivityUtc берёт время из строки reflog, а не из mtime файла
    private static void AgeSignals(string worktreePath, DateTime at)
    {
        var gitDir = ResolveGitDir(worktreePath);
        Directory.SetLastWriteTimeUtc(worktreePath, at);
        foreach (var f in new[] { "HEAD", "index" })
            File.SetLastWriteTimeUtc(Path.Combine(gitDir, f), at);
        var reflog = Path.Combine(gitDir, "logs", "HEAD");
        AgeReflogContent(reflog, at);
        File.SetLastWriteTimeUtc(reflog, at);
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
    public async Task ReflogMtime_НеСигнал_TouchLogsHead_НеМеняетАктивность()
    {
        // (а) имитация gc: файл logs/HEAD перезаписан (mtime свежий), а запись reflog,
        // HEAD и index — старые. Активность не меняется: mtime файла — не сигнал.
        using var repo = new TempRepo();
        var git = new GitService(new LocalOnlyFactory());
        await git.InitAsync(null, repo.Path);
        Commit(repo.Path, "base.txt", "a");
        var wt = Path.Combine(repo.Root, "wt-touch");
        await git.WorktreeAddAsync(null, repo.Path, wt, "feat/touch");
        var old = DateTime.UtcNow.AddHours(-40);
        AgeSignals(wt, old);
        File.SetLastWriteTimeUtc(Path.Combine(ResolveGitDir(wt), "logs", "HEAD"), DateTime.UtcNow);

        var activity = HygieneService.LastActivityUtc(wt);
        activity.Should().BeCloseTo(old, TimeSpan.FromSeconds(5),
            "mtime logs/HEAD не сигнал: gc его перезаписывает и обнуляет простой всем деревьям");
    }

    [Fact]
    public async Task GcИReflogExpire_НеРаститАктивность()
    {
        // (б) ночное обслуживание git: gc + полная вычистка reflog. logs/HEAD обнуляется,
        // HEAD/index не трогаются — активность не растёт.
        using var repo = new TempRepo();
        var git = new GitService(new LocalOnlyFactory());
        await git.InitAsync(null, repo.Path);
        Commit(repo.Path, "base.txt", "a");
        var wt = Path.Combine(repo.Root, "wt-gc");
        await git.WorktreeAddAsync(null, repo.Path, wt, "feat/gc");
        var old = DateTime.UtcNow.AddHours(-40);
        AgeSignals(wt, old);

        Git(repo.Path, "gc", "--quiet");
        Git(repo.Path, "reflog", "expire", "--expire=now", "--all");

        var activity = HygieneService.LastActivityUtc(wt);
        activity.Should().BeCloseTo(old, TimeSpan.FromSeconds(5),
            "gc переписывает logs/HEAD — простой не должен обнуляться");
    }

    [Fact]
    public async Task НовыйКоммитВДереве_АктивностьРавнаВремениЗаписиReflog()
    {
        // (в) новый коммит в дереве с известным committer date: запись reflog получает
        // ровно это время. HEAD/index старим обратно — единственный новый сигнал запись reflog.
        using var repo = new TempRepo();
        var git = new GitService(new LocalOnlyFactory());
        await git.InitAsync(null, repo.Path);
        Commit(repo.Path, "base.txt", "a");
        var wt = Path.Combine(repo.Root, "wt-commit");
        await git.WorktreeAddAsync(null, repo.Path, wt, "feat/commit");
        var old = DateTime.UtcNow.AddHours(-40);
        AgeSignals(wt, old);
        var commitAt = DateTime.UtcNow.AddHours(-1);
        Commit(wt, "feature.txt", "b", commitAt.ToString("yyyy-MM-ddTHH:mm:ssZ"));
        var gitDir = ResolveGitDir(wt);
        File.SetLastWriteTimeUtc(Path.Combine(gitDir, "HEAD"), old);
        File.SetLastWriteTimeUtc(Path.Combine(gitDir, "index"), old);
        Directory.SetLastWriteTimeUtc(wt, old);

        var activity = HygieneService.LastActivityUtc(wt);
        activity.Should().BeCloseTo(commitAt, TimeSpan.FromSeconds(5),
            "Activity = время ПОСЛЕДНЕЙ записи reflog, а не первой и не mtime");
    }

    [Fact]
    public async Task БитыйИлиПустойReflog_РезультатПоHeadИIndex_БезИсключения()
    {
        // (г) пустой reflog (после reflog expire) и битый — сигнал не засчитывается,
        // простой считается по HEAD/index, исключения наружу нет
        using var repo = new TempRepo();
        var git = new GitService(new LocalOnlyFactory());
        await git.InitAsync(null, repo.Path);
        Commit(repo.Path, "base.txt", "a");
        var wt = Path.Combine(repo.Root, "wt-corrupt");
        await git.WorktreeAddAsync(null, repo.Path, wt, "feat/corrupt");
        var old = DateTime.UtcNow.AddHours(-40);
        AgeSignals(wt, old);
        var reflog = Path.Combine(ResolveGitDir(wt), "logs", "HEAD");

        File.WriteAllText(reflog, "");
        HygieneService.LastActivityUtc(wt).Should().BeCloseTo(old, TimeSpan.FromSeconds(5),
            "пустой reflog — результат по HEAD/index");

        File.WriteAllText(reflog, "мусор без разбора\n12345 abc\n");
        HygieneService.LastActivityUtc(wt).Should().BeCloseTo(old, TimeSpan.FromSeconds(5),
            "битый reflog — без исключения, результат по HEAD/index");
    }

    // M1: перепроверка перед сносом заново смотрит ignored-файлы — git status их не видит,
    // а worktree remove уносит молча. Между планом и чисткой в дерево мог приехать
    // локальный конфиг: снос отменяется, дерево остаётся.
    [Fact]
    public async Task ПерепроверкаПередСносом_ЛовитIgnoredПоявившийсяПослеПланирования()
    {
        using var repo = new TempRepo();
        var git = new GitService(new LocalOnlyFactory());
        await git.InitAsync(null, repo.Path);
        // .gitignore закоммичен в main: *.local.json игнорируется и вне белого списка
        Commit(repo.Path, ".gitignore", "*.local.json\n");
        Commit(repo.Path, "base.txt", "a");
        var wt = Path.Combine(repo.Root, "wt-recheck");
        await git.WorktreeAddAsync(null, repo.Path, wt, "feat/recheck");
        Commit(wt, "feature.txt", "b");
        // Fast-forward: кончик main == HEAD дерева, ветка влита
        Git(repo.Path, "merge", "feat/recheck");

        // Настоящий ProjectManager: recheck лениво разрешает кончик ветки по id проекта
        var config = new ConfigurationBuilder().AddInMemoryCollection([
            new KeyValuePair<string, string?>("DataPath", Path.Combine(repo.Root, "data", "projects.json"))]).Build();
        var users = new UserStore(config, new Helpers.FakeHostEnvironment(), NullLogger<UserStore>.Instance);
        var owner = users.Add("hyg-recheck", "pw-123456", "admin");
        var projects = new ProjectManager(config, users, new AppSettingsService(config));
        var project = projects.Create("Гигиена", repo.Path, owner.Id, owner.Username);
        var svc = MakeService(git, projects);
        svc.ProcessProbeFactory = () => new FakeProc();
        svc.DockerProbeFactory = () => new FakeDocker();

        var head = await git.LocalTipAsync(null, wt, "HEAD");
        var cand = new HygieneCandidate(project.Id, null, repo.Path, wt, head,
            HygieneAction.RemoveWorktree, "тест перепроверки");

        // Все гейты пройдены: влита, чисто, ignored нет — снос разрешён
        (await svc.RecheckCandidateAsync(cand, CancellationToken.None)).Should().BeNull();

        // Игнорируемый файл вне белого списка появился в дереве после планирования
        File.WriteAllText(Path.Combine(wt, "secret.local.json"), "{}");
        var reason = await svc.RecheckCandidateAsync(cand, CancellationToken.None);
        reason.Should().Be("есть ignored: secret.local.json");
    }

    // Дельта fd321d19 (major): перепроверка сверяет не только влитость старого c.Head, но и
    // ТЕКУЩИЙ HEAD дерева. Сценарий из ревью: 08:00 скан — дерево влито/чисто →
    // RemoveWorktree, Head=X. 09:00 в дерево закоммитили Y (не влит). 12:00 recheck по X:
    // «влито» (X рефлексивно предок кончика main), status чист — снос унёс бы дерево,
    // которого уже не решали. Сдвинушееся после скана дерево не сносится.
    [Fact]
    public async Task ДеревоСдвинушеесяПослеСкана_НеСносится()
    {
        using var repo = new TempRepo();
        var git = new GitService(new LocalOnlyFactory());
        await git.InitAsync(null, repo.Path);
        Commit(repo.Path, "base.txt", "a");
        var wt = Path.Combine(repo.Root, "wt-shifted");
        await git.WorktreeAddAsync(null, repo.Path, wt, "feat/shifted");
        Commit(wt, "feature.txt", "b");
        // Fast-forward: на момент планирования кончик X влит в main, дерево чисто
        Git(repo.Path, "merge", "feat/shifted");
        var headAtPlan = await git.LocalTipAsync(null, wt, "HEAD");

        // Настоящий ProjectManager: recheck лениво разрешает кончик ветки по id проекта
        var config = new ConfigurationBuilder().AddInMemoryCollection([
            new KeyValuePair<string, string?>("DataPath", Path.Combine(repo.Root, "data", "projects.json"))]).Build();
        var users = new UserStore(config, new Helpers.FakeHostEnvironment(), NullLogger<UserStore>.Instance);
        var owner = users.Add("hyg-shifted", "pw-123456", "admin");
        var projects = new ProjectManager(config, users, new AppSettingsService(config));
        var project = projects.Create("Гигиена-сдвиг", repo.Path, owner.Id, owner.Username);
        var svc = MakeService(git, projects);
        svc.ProcessProbeFactory = () => new FakeProc();
        svc.DockerProbeFactory = () => new FakeDocker();

        var cand = new HygieneCandidate(project.Id, null, repo.Path, wt, headAtPlan,
            HygieneAction.RemoveWorktree, "тест сдвига HEAD");

        // HEAD совпадает — решение всё ещё про это дерево, гейты открыты (снос разрешён)
        (await svc.RecheckCandidateAsync(cand, CancellationToken.None)).Should().BeNull();

        // После планирования в дерево закоммитили (не влит): текущий HEAD ≠ c.Head
        Commit(wt, "later.txt", "c");
        var reason = await svc.RecheckCandidateAsync(cand, CancellationToken.None);
        reason.Should().Be("дерево сдвинулось",
            "текущий HEAD дерева не тот, по которому решали — снос запрещён (дельта fd321d19)");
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