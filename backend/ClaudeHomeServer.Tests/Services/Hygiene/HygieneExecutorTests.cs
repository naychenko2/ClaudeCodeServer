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

    private static HygieneOptions Options(int maxRemovals = 50, int budgetMinutes = 45,
        IReadOnlyList<string>? onlyProjects = null, bool allowAll = false) => new()
    {
        Mode = HygieneMode.On,
        MaxRemovalsPerPass = maxRemovals,
        PassBudgetMinutes = budgetMinutes,
        NightFromHour = 23,
        NightToHour = 23,
        // S23: событийный проход прикрыт гейтом белого списка — скоуп-тесты передают
        // список (в проде OnlyProjects задан); пустой список — отдельный тест-сторож.
        // S26: allowAll — осознанное разрешение уборки по всем проектам (флаг конфига)
        OnlyProjects = onlyProjects,
        AllowAllProjects = allowAll,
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
            MakeExecutor(), null!, null!, null!, new HygieneRuntimeSettings(), new HygieneQueue(),
            NullLogger<HygieneService>.Instance);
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

    // === Скоуп-проход событийной очереди (S3): объём по триггеру ===
    // Закрытие шага — только очистка артефактов (ClampDecision внутри CollectCoreAsync),
    // дерево фичи НЕ сносится; закрытие фичи — снос по общим гейтам.
    // Мутация «снять клампу» (ClampDecision → пропуск) краснит первый тест: снос не понижен,
    // дерево снесено. Мутация «задержка 0» (HygieneQueue.Delay) краснит ОтложенныйЗапуск
    // в HygieneQueueTests.

    private static void CommitOld(string repo, string file, string content, string date)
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

    // Старим дерево и файлы gitdir, которые читает LastActivityUtc (HEAD, index, logs/HEAD):
    // иначе дерево выглядит «недавно правленым» и дешёвый этап пропускает его до дорогого.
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
            // Вложенные каталоги артефактов тоже старим: LastActivityUtc читает их mtime,
            // и свежий backend/p/bin иначе выдал бы «правки моложе порога»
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

    private HygieneService MakeScopedService(GitService git, params (string Id, string Repo)[] projects)
    {
        var config = new ConfigurationBuilder()
            .AddInMemoryCollection([new KeyValuePair<string, string?>("DataPath", Path.Combine(_root, "data", "projects.json"))])
            .Build();
        var svc = new HygieneService(config, null!, git, null, null!, null!, null!, null!, null!,
            MakeExecutor(), null!, null!, null!, new HygieneRuntimeSettings(), new HygieneQueue(),
            NullLogger<HygieneService>.Instance);
        svc.ProjectsProvider = () => projects
            .Select(p => new Project { Id = p.Id, Name = "Тест", RootPath = p.Repo }).ToList();
        svc.ProcessProbeFactory = () => new FakeProc();
        svc.DockerProbeFactory = () => new FakeDocker();
        return svc;
    }

    [Fact]
    public async Task СкоупПроход_ЗакрытиеШага_ТолькоОчисткаАртефактов_ДеревоНеСносится()
    {
        var old = DateTime.UtcNow.AddDays(-40).ToString("yyyy-MM-ddTHH:mm:ssZ");
        var repo = Path.Combine(_root, "repo-step");
        Directory.CreateDirectory(repo);
        var git = new GitService(new LocalOnlyFactory());
        await git.InitAsync(null, repo);
        CommitOld(repo, "base.txt", "a", old);
        // backend/ в игноре: артефакты дерева не видны git status (дерево «чистое»),
        // а ls-files --ignored возвращает их белым списком (сегмент bin)
        CommitOld(repo, ".gitignore", "backend/\n", old);
        var wt = Path.Combine(_root, "wt-step");
        await git.WorktreeAddAsync(null, repo, wt, "feat/step");
        CommitOld(repo, "later.txt", "b", old); // main шагнула вперёд: ветка — строгий предок
        Directory.CreateDirectory(Path.Combine(wt, "backend", "p", "bin"));
        File.WriteAllText(Path.Combine(wt, "backend", "p", "bin", "x.dll"), new string('b', 50));
        AgeTree(wt, TimeSpan.FromDays(40));

        var svc = MakeScopedService(git, ("p1", repo));
        var report = await svc.RunScopedPassAsync(
            new HygieneRequest("p1", "t1", HygieneTrigger.StepClosed, DateTime.UtcNow),
            Options(onlyProjects: ["p1"]), CancellationToken.None);

        report.Cleaned.Should().Be(1, "закрытие шага: артефакты очищены (категория 1)");
        report.Removed.Should().Be(0, "дерево фичи общее для шагов — не сносим");
        Directory.Exists(wt).Should().BeTrue("дерево выжило после закрытия шага");
    }

    [Fact]
    public async Task СкоупПроход_ЗакрытиеФичи_СносПоОбщимГейтам()
    {
        var old = DateTime.UtcNow.AddDays(-40).ToString("yyyy-MM-ddTHH:mm:ssZ");
        var repo = Path.Combine(_root, "repo-feature");
        Directory.CreateDirectory(repo);
        var git = new GitService(new LocalOnlyFactory());
        await git.InitAsync(null, repo);
        CommitOld(repo, "base.txt", "a", old);
        var wt = Path.Combine(_root, "wt-feature");
        await git.WorktreeAddAsync(null, repo, wt, "feat/feature");
        CommitOld(repo, "later.txt", "b", old); // main шагнула вперёд: ветка — строгий предок
        AgeTree(wt, TimeSpan.FromDays(40));

        var svc = MakeScopedService(git, ("p1", repo));
        var report = await svc.RunScopedPassAsync(
            new HygieneRequest("p1", "t1", HygieneTrigger.FeatureClosed, DateTime.UtcNow),
            Options(onlyProjects: ["p1"]), CancellationToken.None);

        report.Removed.Should().Be(1, "закрытие фичи: снос по общим гейтам (влито, чисто, простаивает)");
        Directory.Exists(wt).Should().BeFalse();
    }

    // S23: событийный проход прикрыт тем же гейтом белого списка, что автоматические
    // (ночной, дисковый, дневной лёгкий). Mode=On при пустом OnlyProjects — событие
    // НЕ сносит: инвариант «автоматический снос не выходит за белый список» без
    // исключений; при заданном списке событие по-прежнему чистит хвосты своего
    // проекта (критерий c2). Мутация «снять гейт» (проверка BlockedByEmptyWhitelist
    // в RunScopedPassAsync) краснит первую половину: Removed == 1, дерево снесено.
    [Fact]
    public async Task СкоупПроход_ГейтБелогоСписка_ПустойСписокНеСносит_ЗаданСносит()
    {
        var old = DateTime.UtcNow.AddDays(-40).ToString("yyyy-MM-ddTHH:mm:ssZ");
        var repo = Path.Combine(_root, "repo-gate");
        Directory.CreateDirectory(repo);
        var git = new GitService(new LocalOnlyFactory());
        await git.InitAsync(null, repo);
        CommitOld(repo, "base.txt", "a", old);
        var wt = Path.Combine(_root, "wt-gate");
        await git.WorktreeAddAsync(null, repo, wt, "feat/gate");
        CommitOld(repo, "later.txt", "b", old); // main шагнула вперёд: ветка — строгий предок
        AgeTree(wt, TimeSpan.FromDays(40));

        // Пустой белый список: Mode=On — событийный проход заблокирован, дерево живо
        var svc = MakeScopedService(git, ("p1", repo));
        var blocked = await svc.RunScopedPassAsync(
            new HygieneRequest("p1", "t1", HygieneTrigger.FeatureClosed, DateTime.UtcNow),
            Options(), CancellationToken.None);
        blocked.Removed.Should().Be(0, "Mode=On при пустом белом списке: событийный проход не сносит (S23)");
        // Отчёт заблокированного прохода — нули: ничто не просмотрено, не очищено, не освобождено
        blocked.Scanned.Should().Be(0, "гейт блокирует проход до сбора кандидатов");
        blocked.Cleaned.Should().Be(0);
        blocked.FreedBytes.Should().Be(0);
        blocked.Aborted.Should().NotBeNull("причина блокировки доходит до отчёта, а не только в лог");
        Directory.Exists(wt).Should().BeTrue("дерево выжило — гейт заблокировал проход");

        // Белый список задан: то же событие сносит дерево своего проекта
        var allowed = await svc.RunScopedPassAsync(
            new HygieneRequest("p1", "t1", HygieneTrigger.FeatureClosed, DateTime.UtcNow),
            Options(onlyProjects: ["p1"]), CancellationToken.None);
        allowed.Removed.Should().Be(1, "белый список задан — событийный проход чистит хвосты своего проекта");
        Directory.Exists(wt).Should().BeFalse();
    }

    // === S26: флаг AllowAllProjects — три состояния гейта белого списка ===
    // (a) флаг true + пустой список — проход идёт; (b) флаг true + список задан —
    // только список; (c) флаг false + пустой список — заблокировано (S17).
    // Мутация «выключить учёт флага в BlockedByEmptyWhitelist» краснит тест (a):
    // Removed == 0, дерево живо.

    private async Task<(string Repo, string Wt)> MakeMergedCleanTreeAsync(string name)
    {
        var old = DateTime.UtcNow.AddDays(-40).ToString("yyyy-MM-ddTHH:mm:ssZ");
        var repo = Path.Combine(_root, "repo-" + name);
        Directory.CreateDirectory(repo);
        await _git.InitAsync(null, repo);
        CommitOld(repo, "base.txt", "a", old);
        var wt = Path.Combine(_root, "wt-" + name);
        await _git.WorktreeAddAsync(null, repo, wt, "feat/" + name);
        CommitOld(repo, "later.txt", "b", old); // main шагнула вперёд: ветка — строгий предок
        AgeTree(wt, TimeSpan.FromDays(40));
        return (repo, wt);
    }

    [Fact]
    public async Task СкоупПроход_ФлагAllowAll_ПустойСписокСносит()
    {
        var (repo, wt) = await MakeMergedCleanTreeAsync("s26-allow-all");

        var svc = MakeScopedService(_git, ("p1", repo));
        var report = await svc.RunScopedPassAsync(
            new HygieneRequest("p1", "t1", HygieneTrigger.FeatureClosed, DateTime.UtcNow),
            Options(onlyProjects: null, allowAll: true), CancellationToken.None);

        report.Removed.Should().Be(1,
            "AllowAllProjects: true — осознанное разрешение уборки при пустом списке (S26)");
        Directory.Exists(wt).Should().BeFalse("дерево снесено общими гейтами (влито, чисто, простаивает)");
    }

    [Fact]
    public async Task СкоупПроход_ФлагAllowAll_СписокЗадан_ЧиститсяТолькоСписок()
    {
        var (repoP1, wtP1) = await MakeMergedCleanTreeAsync("s26-p1");
        var (repoP2, wtP2) = await MakeMergedCleanTreeAsync("s26-p2");
        var svc = MakeScopedService(_git, ("p1", repoP1), ("p2", repoP2));

        // p1 ВНЕ белого списка: флаг не расширяет охват — событие по p1 ничего не сносит
        var outside = await svc.RunScopedPassAsync(
            new HygieneRequest("p1", "t1", HygieneTrigger.FeatureClosed, DateTime.UtcNow),
            Options(onlyProjects: ["p2"], allowAll: true), CancellationToken.None);
        outside.Removed.Should().Be(0, "проект вне белого списка не чистится даже с AllowAllProjects");
        Directory.Exists(wtP1).Should().BeTrue();

        // p2 В белом списке: его событие сносит дерево
        var inside = await svc.RunScopedPassAsync(
            new HygieneRequest("p2", "t2", HygieneTrigger.FeatureClosed, DateTime.UtcNow),
            Options(onlyProjects: ["p2"], allowAll: true), CancellationToken.None);
        inside.Removed.Should().Be(1, "флаг true + заданный список: чистится участник списка");
        Directory.Exists(wtP2).Should().BeFalse();
    }

    [Fact]
    public async Task СкоупПроход_ФлагAllowAllВыключен_ПустойСписокНеСносит()
    {
        var (repo, wt) = await MakeMergedCleanTreeAsync("s26-flag-off");

        var svc = MakeScopedService(_git, ("p1", repo));
        var report = await svc.RunScopedPassAsync(
            new HygieneRequest("p1", "t1", HygieneTrigger.FeatureClosed, DateTime.UtcNow),
            Options(), CancellationToken.None); // allowAll по умолчанию false

        report.Removed.Should().Be(0, "флаг false + пустой список — блокировка S17 (S26 состояние (c))");
        report.Aborted.Should().NotBeNull("подсказка про флаг доходит до отчёта прохода");
        Directory.Exists(wt).Should().BeTrue("дерево выжило — гейт заблокировал проход");
    }

    // S11 (c3): свежий коммит в основном checkout не держит влитое чистое простаивающее
    // дерево — скоуп-проход его сносит. Старая формула брала максимум активности дерева
    // и времени коммита основного checkout: свежий коммит в main держал ВСЕ деревья
    // репозитория (факт A разреза 17c307d3). Мутация «вернуть max(активность, коммит)» →
    // гейт «правки моложе порога» → Removed == 0 → тест краснеет.
    [Fact]
    public async Task СкоупПроход_СвежийКоммитMaster_ВлитоеЧистоеДеревоСносится()
    {
        var old = DateTime.UtcNow.AddDays(-40).ToString("yyyy-MM-ddTHH:mm:ssZ");
        var repo = Path.Combine(_root, "repo-fresh-master");
        Directory.CreateDirectory(repo);
        var git = new GitService(new LocalOnlyFactory());
        await git.InitAsync(null, repo);
        CommitOld(repo, "base.txt", "a", old);
        Git(repo, "branch", "-M", "main");
        var wt = Path.Combine(_root, "wt-fresh-master");
        await git.WorktreeAddAsync(null, repo, wt, "feat/merged");
        CommitOld(repo, "later.txt", "b", old); // main шагнула вперёд: ветка — строгий предок
        // Свежий коммит в main (текущее время): старая формула держала бы им все деревья
        CommitOld(repo, "fresh.txt", "c", DateTime.UtcNow.ToString("yyyy-MM-ddTHH:mm:ssZ"));
        AgeTree(wt, TimeSpan.FromDays(40));

        var svc = MakeScopedService(git, ("p1", repo));
        var report = await svc.RunScopedPassAsync(
            new HygieneRequest("p1", "t1", HygieneTrigger.FeatureClosed, DateTime.UtcNow),
            Options(onlyProjects: ["p1"]), CancellationToken.None);

        report.Removed.Should().Be(1, "свежий коммит в main не держит влитое чистое простаивающее дерево (S11)");
        Directory.Exists(wt).Should().BeFalse();
    }

    // Инвариант S11: свои git-вызовы гигиены не двигают сигналы дерева. IsCleanAsync
    // (status через RunReadAsync, GIT_OPTIONAL_LOCKS=0) на дереве с устаревшим stat-cache
    // не переписывает индекс — иначе гигиена сама «освежала» бы простой дерева.
    // Мутация «убрать GIT_OPTIONAL_LOCKS в RunReadAsync» → status обновит stat-cache,
    // mtime индекса изменится → тест краснеет.
    [Fact]
    public async Task IsCleanAsync_УстаревшийStatCache_НеДвигаетMtimeIndex()
    {
        var wt = await AddTree("wt-statcache");
        // Устаревший stat-cache: содержимое то же, mtime другой
        File.SetLastWriteTimeUtc(Path.Combine(wt, "base.txt"), new DateTime(2030, 1, 1, 0, 0, 0, DateTimeKind.Utc));
        var gitFile = Path.Combine(wt, ".git");
        var line = File.ReadLines(gitFile).First(l => l.StartsWith("gitdir:", StringComparison.Ordinal));
        var indexPath = Path.Combine(line["gitdir:".Length..].Trim(), "index");
        var oldMtime = new DateTime(2020, 1, 1, 0, 0, 0, DateTimeKind.Utc);
        File.SetLastWriteTimeUtc(indexPath, oldMtime);

        var svc = MakeScopedService(_git, ("p1", _repo));
        var project = new Project { Id = "p1", Name = "Тест", RootPath = _repo };
        var head = await _git.LocalTipAsync(null, wt, "HEAD");
        var tree = new GitWorktreeInfo(wt, head, "feat/wt-statcache", false, false);

        (await svc.IsCleanAsync(project, tree, CancellationToken.None)).Should().BeTrue();
        File.GetLastWriteTimeUtc(indexPath).Should().Be(oldMtime,
            "read-only статус (GIT_OPTIONAL_LOCKS=0) не переписывает индекс");
    }

    [Fact]
    public async Task СкоупПроход_ФильтрПроекта_ЧужоеДеревоНеТрогается()
    {
        // Два проекта с ОДИНАКОВЫМ кандидатом на снос (влито, чисто, простаивает):
        // запрос по p1 — сносится только его дерево. Безопасность скоупа: событийный проход
        // одного проекта не должен задевать деревья чужого проекта.
        // Белый список содержит ОБА проекта (p1 и p2): p2 отсекается НЕ белым списком,
        // а фильтром проекта (projectFilter) — единственная защита чужого дерева здесь.
        // Мутация «снять фильтр проекта» (continue по projectFilter) → краснеет этот тест.
        var old = DateTime.UtcNow.AddDays(-40).ToString("yyyy-MM-ddTHH:mm:ssZ");
        var git = new GitService(new LocalOnlyFactory());
        var repoA = Path.Combine(_root, "repo-a");
        var repoB = Path.Combine(_root, "repo-b");
        Directory.CreateDirectory(repoA);
        Directory.CreateDirectory(repoB);
        await git.InitAsync(null, repoA);
        await git.InitAsync(null, repoB);
        CommitOld(repoA, "base.txt", "a", old);
        CommitOld(repoB, "base.txt", "a", old);
        var wtA = Path.Combine(_root, "wt-a");
        var wtB = Path.Combine(_root, "wt-b");
        await git.WorktreeAddAsync(null, repoA, wtA, "feat/a");
        await git.WorktreeAddAsync(null, repoB, wtB, "feat/b");
        CommitOld(repoA, "later.txt", "b", old); // main шагнула вперёд: ветка — строгий предок
        CommitOld(repoB, "later.txt", "b", old);
        AgeTree(wtA, TimeSpan.FromDays(40));
        AgeTree(wtB, TimeSpan.FromDays(40));

        var svc = MakeScopedService(git, ("p1", repoA), ("p2", repoB));
        var report = await svc.RunScopedPassAsync(
            new HygieneRequest("p1", "t1", HygieneTrigger.FeatureClosed, DateTime.UtcNow),
            Options(onlyProjects: ["p1", "p2"]), CancellationToken.None);

        report.Removed.Should().Be(1, "запрос по p1 — сносится только его дерево");
        Directory.Exists(wtA).Should().BeFalse();
        Directory.Exists(wtB).Should().BeTrue("дерево p2 — вне скоупа запроса, не трогаем");
    }

    // S3-д (ревью 10c3e306, major 2): скоуп-проход и ночной проход НЕ делят один cursor.json.
    // Ночь упёрлась в потолок с курсором p9 (p1 < p9 по Ordinal): глобальный фильтр AfterCursor
    // отбросил бы всех кандидатов p1, а завершившийся без прерывания проход затёр бы ночной
    // курсор (SaveCursor(null) удаляет файл). Скоуп-проход читает свой файл cursor-{projectId}.json.
    // Мутация «скоуп-проход зовёт глобальный CursorPath» краснит этот тест: Removed == 0
    // и ночной курсор удалён.
    [Fact]
    public async Task СкоупПроход_ЧужойНочнойКурсор_ЧиститСвоёИНеПортитКурсорНочи()
    {
        var old = DateTime.UtcNow.AddDays(-40).ToString("yyyy-MM-ddTHH:mm:ssZ");
        var repo = Path.Combine(_root, "repo-cursor");
        Directory.CreateDirectory(repo);
        var git = new GitService(new LocalOnlyFactory());
        await git.InitAsync(null, repo);
        CommitOld(repo, "base.txt", "a", old);
        var wt = Path.Combine(_root, "wt-cursor");
        await git.WorktreeAddAsync(null, repo, wt, "feat/cursor");
        CommitOld(repo, "later.txt", "b", old); // main шагнула вперёд: ветка — строгий предок
        AgeTree(wt, TimeSpan.FromDays(40));

        var svc = MakeScopedService(git, ("p1", repo));
        // Ночной проход прерван потолком с курсором по проекту, КОТОРОМУ p1 по Ordinal меньше
        var nightCursorPath = Path.Combine(svc.HygieneDir(), "cursor.json");
        var nightCursor = new HygieneCursor("p9", "wt-night", DateTime.UtcNow);
        nightCursor.Save(nightCursorPath);

        var report = await svc.RunScopedPassAsync(
            new HygieneRequest("p1", "t1", HygieneTrigger.FeatureClosed, DateTime.UtcNow),
            Options(onlyProjects: ["p1"]), CancellationToken.None);

        report.Removed.Should().Be(1, "скоуп-проход по p1 не отбрасывается чужим ночным курсором");
        Directory.Exists(wt).Should().BeFalse();
        var after = HygieneCursor.Load(nightCursorPath);
        after.Should().NotBeNull("ночной курсор не удалён скоуп-проходом");
        after!.ProjectId.Should().Be("p9");
        after.TreePath.Should().Be("wt-night");
    }

    // S4-д major 3: инвариант «removed[] — только реально снесённые деревья». CleanArtifacts
    // сносит только мусор (bin/obj), дерево живо — путь в отдельном cleaned[], НЕ в removed[].
    // Мутация «CleanArtifacts → removedPaths» краснит этот тест.
    [Fact]
    public async Task CleanArtifacts_путьВCleanedPaths_неВRemovedPaths()
    {
        var a = await AddTree("wt-a");
        Directory.CreateDirectory(Path.Combine(a, "src", "bin"));
        Directory.CreateDirectory(Path.Combine(a, "src", "obj"));
        File.WriteAllText(Path.Combine(a, "src", "bin", "a.dll"), "x");
        File.WriteAllText(Path.Combine(a, "src", "obj", "a.cache"), "x");

        var outcome = await MakeExecutor().ExecuteAsync(
            new[] { Cand("p1", _repo, a, HygieneAction.CleanArtifacts) },
            Options(), null, NoRecheck, CancellationToken.None);

        outcome.Cleaned.Should().Be(1);
        outcome.CleanedPaths.Should().BeEquivalentTo([a]);
        outcome.RemovedPaths.Should().BeEmpty("дерево не снесено — в removed[] не попадает");
        Directory.Exists(a).Should().BeTrue("CleanArtifacts сносит только мусор, дерево живо");
    }
}