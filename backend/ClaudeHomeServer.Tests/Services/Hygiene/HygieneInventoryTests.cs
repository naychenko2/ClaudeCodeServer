using System.Diagnostics;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.Execution;
using ClaudeHomeServer.Services.Git;
using ClaudeHomeServer.Services.Hygiene;
using ClaudeHomeServer.Tests.Helpers;
using FluentAssertions;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;

namespace ClaudeHomeServer.Tests.Services.Hygiene;

// Инвентарь хвостов (S2): снимок покрывает все 14 категорий разреза b3d57fd5 §2
// (число, объём, режим); размеры не пересчитываются без изменений (кэш по пути+mtime);
// размер основного дерева считается без вложенных деревьев; ошибка проекта не роняет скан;
// два параллельных скана не портят inventory.json (атомарная запись).
public class HygieneInventoryTests : IAsyncLifetime
{
    private readonly string _root = Path.Combine(Path.GetTempPath(), "hygiene_inv_" + Guid.NewGuid().ToString("N"));
    private HygieneSizeCache _sizes = null!;
    private HygieneInventoryStore _store = null!;
    private string _dataDir = null!;
    private string _tmpDir = null!;
    private string _mutRoot = null!;
    private string _wtBase = null!;

    public Task InitializeAsync()
    {
        Directory.CreateDirectory(_root);
        _sizes = new HygieneSizeCache();
        _store = new HygieneInventoryStore();
        _dataDir = Path.Combine(_root, "data");
        _tmpDir = Path.Combine(_root, "tmp");
        _mutRoot = Path.Combine(_root, "mut");
        _wtBase = Path.Combine(_root, "wtbase");
        foreach (var dir in new[] { _dataDir, _tmpDir, _mutRoot, _wtBase }) Directory.CreateDirectory(dir);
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

    private static void Age(string path, TimeSpan ago) =>
        Directory.SetLastWriteTimeUtc(path, DateTime.UtcNow - ago);

    // Щуп «занят процессом» для одного пути (S25: блокировка категории 1)
    private sealed class BusyOnProc : IWorktreeProcessProbe
    {
        private readonly string _path;
        public BusyOnProc(string path) => _path = path;
        public bool Available => true;
        public bool IsBusy(string worktreePath) => worktreePath == _path;
    }

    private HygieneInventory MakeInventory(Project project, IReadOnlyList<GitWorktreeInfo> trees,
        Func<HygieneFacts, HygieneFacts>? expand = null, IWorktreeProcessProbe? probe = null,
        string? auditProjectId = null)
    {
        var config = new ConfigurationBuilder()
            .AddInMemoryCollection([new KeyValuePair<string, string?>("DataPath", Path.Combine(_dataDir, "projects.json")),
                new KeyValuePair<string, string?>("WorktreeCleanup:AuditProjectId", auditProjectId)])
            .Build();
        var inv = new HygieneInventory(null!, null!, null, null, null, new LocalOnlyFactory(), _sizes, config,
            NullLogger<HygieneInventory>.Instance, null);
        inv.ProjectsProvider = () => [project];
        inv.TreesProvider = (_, _) => Task.FromResult<IReadOnlyList<GitWorktreeInfo>>(trees);
        inv.ProcessProbeFactory = () => probe ?? new FakeProc();
        inv.DockerProbeFactory = () => new FakeDocker();
        inv.ExpandFactsAsync = (_, _, _, facts, _) => Task.FromResult(expand?.Invoke(facts) ?? facts);
        inv.TmpDirProvider = () => _tmpDir;
        inv.MutationRootProvider = () => _mutRoot;
        inv.WorktreesBaseProvider = _ => _wtBase;
        inv.DataDirProvider = () => _dataDir;
        return inv;
    }

    private static HygieneOptions Options(IReadOnlyList<HygieneObservePath>? observe = null) => new()
    {
        Mode = HygieneMode.DryRun,
        IdleHours = 24,
        TmpMaxAgeHours = 2,
        ObservePaths = observe,
    };

    [Fact]
    public async Task ВложенныеВыходы_ТолькоРучнойОтчёт_РешениеИКатегорииНеМеняются()
    {
        if (!OperatingSystem.IsLinux()) return;
        var wt = Path.Combine(_root, "audit-tree");
        var module = Path.Combine(wt, "backend", "src", "nested", "app");
        Directory.CreateDirectory(Path.Combine(module, "bin"));
        File.WriteAllText(Path.Combine(wt, ".git"), "gitdir: unavailable");
        File.WriteAllText(Path.Combine(module, "app.csproj"), "");
        var file = Path.Combine(module, "bin", "data");
        File.WriteAllText(file, "abc");
        var project = new Project { Id = "p1", Name = "Тест", RootPath = _root };
        GitWorktreeInfo[] trees = [new(_root, "main", "main", false, false), new(wt, "sha", "wt", false, false)];
        var inv = MakeInventory(project, trees, auditProjectId: project.Id);
        var regular = await inv.ScanAsync(Options(), "startup", CancellationToken.None);
        var manual = await inv.ScanAsync(Options(), "manual", CancellationToken.None);
        manual.Projects.Single().Trees.Single(t => t.IsPrimary).BuildAudit.Should().BeNull();
        var row = manual.Projects.Single().Trees.Single(t => !t.IsPrimary);
        var baseline = regular.Projects.Single().Trees.Single(t => !t.IsPrimary);
        baseline.BuildAudit.Should().BeNull();
        row.Decision.Should().Be(baseline.Decision).And.Be("Skip");
        row.BuildAudit!.Error.Should().BeNull();
        row.BuildAudit.Outputs.Single().LogicalBytes.Should().Be(3);
        Cat(manual, HygieneCategory.TreeArtifacts).Count.Should().Be(0);
        File.ReadAllText(file).Should().Be("abc");
    }

    private InventoryCategoryEntry Cat(InventorySnapshot snapshot, HygieneCategory category) =>
        snapshot.Categories.First(c => c.Id == (int)category);

    // c1: снимок несёт запись на КАЖДУЮ из категорий реестра (15 с S25) — число,
    // объём, режим (авто/по кнопке/наблюдаем/не наша). Мутация «убрать категорию
    // из реестра» → красный.
    [Fact]
    public async Task СнимокПокрываетВсеКатегорииРеестра()
    {
        var proj = Path.Combine(_root, "proj");
        Directory.CreateDirectory(proj);
        File.WriteAllText(Path.Combine(proj, "main.txt"), new string('a', 10));

        // Дерево с артефактами (категория 1). Простой меряется по сигналам дерева
        // (S11), включая mtime каталогов артефактов — старим и их, иначе дерево
        // считается «правка моложе порога» и уходит в блокировку (S25)
        var wtArt = Path.Combine(_root, "wt-art");
        Directory.CreateDirectory(Path.Combine(wtArt, "backend", "p", "bin"));
        File.WriteAllText(Path.Combine(wtArt, "backend", "p", "bin", "x.dll"), new string('b', 50));
        Age(wtArt, TimeSpan.FromDays(2));
        Age(Path.Combine(wtArt, "backend", "p", "bin"), TimeSpan.FromDays(2));

        // Дерево с артефактами, но заблокированное (S25, категория 15): каталоги
        // артефактов свежие — правки моложе порога, решение Skip, план его не берёт
        var wtBlocked = Path.Combine(_root, "wt-blocked");
        Directory.CreateDirectory(Path.Combine(wtBlocked, "backend", "p", "bin"));
        File.WriteAllText(Path.Combine(wtBlocked, "backend", "p", "bin", "y.dll"), new string('c', 40));
        Age(wtBlocked, TimeSpan.FromHours(1));

        // Влитое чистое дерево (категория 2)
        var wtMerged = Path.Combine(_root, "wt-merged");
        Directory.CreateDirectory(wtMerged);
        File.WriteAllText(Path.Combine(wtMerged, "f.txt"), "x");
        Age(wtMerged, TimeSpan.FromDays(2));

        // Невлитое заброшенное (категория 9): простой > 30 дн., чистое
        var wtAbandon = Path.Combine(_root, "wt-abandon");
        Directory.CreateDirectory(wtAbandon);
        File.WriteAllText(Path.Combine(wtAbandon, "f.txt"), "x");
        Age(wtAbandon, TimeSpan.FromDays(40));

        // Висячая запись (категория 4): каталога нет
        var dangling = Path.Combine(_root, "wt-dangling");

        // Вложенное дерево внутри основного каталога (категория 3)
        var nested = Path.Combine(proj, "wt-nested");
        Directory.CreateDirectory(nested);

        // /tmp по префиксу (категория 5)
        Directory.CreateDirectory(Path.Combine(_tmpDir, "smgr_test1"));

        // Копия мутации старше 24 ч (категория 8)
        var mutCopy = Path.Combine(_mutRoot, "copy-1");
        Directory.CreateDirectory(mutCopy);
        Age(mutCopy, TimeSpan.FromHours(30));

        // Пустой скелет (6), каталог-сирота (10), слот ревью без аренды (7)
        Directory.CreateDirectory(Path.Combine(_wtBase, "empty-skeleton"));
        var orphan = Path.Combine(_wtBase, "orphan");
        Directory.CreateDirectory(orphan);
        File.WriteAllText(Path.Combine(orphan, "f.txt"), "x");
        var slot = Path.Combine(_wtBase, "feat-review-1");
        Directory.CreateDirectory(slot);
        File.WriteAllText(slot + ReviewTreePool.MarkerSuffix, "");

        // .cc-attachments старше 30 дн. (категория 11)
        var att = Path.Combine(proj, ".cc-attachments");
        Directory.CreateDirectory(att);
        var oldAtt = Path.Combine(att, "old.png");
        File.WriteAllText(oldAtt, "img");
        File.SetLastWriteTimeUtc(oldAtt, DateTime.UtcNow.AddDays(-40));

        // Наблюдаемые пути (категории 12, 13)
        var obs12 = Path.Combine(_root, "observe12");
        var obs13 = Path.Combine(_root, "observe13");
        Directory.CreateDirectory(obs12);
        Directory.CreateDirectory(obs13);
        File.WriteAllText(Path.Combine(obs12, "cache.bin"), new string('c', 20));
        File.WriteAllText(Path.Combine(obs13, "foreign.bin"), new string('d', 30));

        var project = new Project { Id = "p1", Name = "Тест", RootPath = proj };
        var trees = new GitWorktreeInfo[]
        {
            new(proj, "head1", "main", false, false),
            new(wtArt, "head2", "wt/art", false, false),
            new(wtBlocked, "head8", "wt/blocked", false, false),
            new(wtMerged, "head3", "wt/merged", false, false),
            new(wtAbandon, "head4", "wt/abandon", false, false),
            new(dangling, "head5", "wt/dangling", false, false),
            new(nested, "head6", "wt/nested", false, false),
            // Слот ревью — зарегистрированный worktree (в бою попадает в git worktree list):
            // категория 7 считается по нему, а в скелеты/сироты он не попадает
            new(slot, "head7", "feat-review-1", false, false),
        };
        var inv = MakeInventory(project, trees, facts => facts.Path switch
        {
            // Шов заменяет git-этап: как и продовый DefaultExpandAsync, обязан нести
            // результат проверки ignored — null («не проверены») снос запрещает (fail-closed)
            var p when p.EndsWith("wt-merged", StringComparison.Ordinal) =>
                facts with { IsMerged = true, IsClean = true, IgnoredFiles = [] },
            var p when p.EndsWith("wt-abandon", StringComparison.Ordinal) => facts with { IsMerged = false, IsClean = true },
            var p when p.EndsWith("wt-art", StringComparison.Ordinal) => facts with { IsMerged = false, IsClean = true },
            _ => facts,
        });

        var observe = new List<HygieneObservePath>
        {
            new(obs12, (int)HygieneCategory.ToolCaches),
            new(obs13, (int)HygieneCategory.ForeignCatalogs),
        };
        var snapshot = await inv.ScanAsync(Options(observe), "test", CancellationToken.None);

        // Все 15 категорий — без пропусков
        snapshot.Categories.Should().HaveCount(15);
        snapshot.Categories.Select(c => c.Id).Should().BeEquivalentTo(Enumerable.Range(1, 15));
        // Режимы по разрезу: 1–8 авто, 9–11 по кнопке, 12–13 и 15 (S25) наблюдаем, 14 не наша
        for (var id = 1; id <= 8; id++)
            Cat(snapshot, (HygieneCategory)id).Mode.Should().Be(nameof(HygieneCategoryMode.Auto), $"категория {id}");
        for (var id = 9; id <= 11; id++)
            Cat(snapshot, (HygieneCategory)id).Mode.Should().Be(nameof(HygieneCategoryMode.ByButton), $"категория {id}");
        Cat(snapshot, HygieneCategory.ToolCaches).Mode.Should().Be(nameof(HygieneCategoryMode.Observe));
        Cat(snapshot, HygieneCategory.ForeignCatalogs).Mode.Should().Be(nameof(HygieneCategoryMode.Observe));
        Cat(snapshot, HygieneCategory.TreeArtifactsBlocked).Mode.Should().Be(nameof(HygieneCategoryMode.Observe),
            "S25: заблокированные артефакты кнопка не берёт — режим «наблюдаем»");
        Cat(snapshot, HygieneCategory.ProductData).Mode.Should().Be(nameof(HygieneCategoryMode.NotOurs));

        // Находки по категориям
        Cat(snapshot, HygieneCategory.TreeArtifacts).Count.Should().Be(1);
        Cat(snapshot, HygieneCategory.TreeArtifactsBlocked).Count.Should().Be(1,
            "S25: дерево с артефактами и решением Skip — в категории 15, не в 1");
        Cat(snapshot, HygieneCategory.MergedCleanTree).Count.Should().Be(1);
        Cat(snapshot, HygieneCategory.TreesInsideProject).Count.Should().Be(1);
        Cat(snapshot, HygieneCategory.DanglingEntries).Count.Should().Be(1);
        Cat(snapshot, HygieneCategory.TmpDirs).Count.Should().Be(1);
        Cat(snapshot, HygieneCategory.EmptySkeletons).Count.Should().Be(1);
        Cat(snapshot, HygieneCategory.ReviewSlots).Count.Should().Be(1);
        Cat(snapshot, HygieneCategory.MutationCopies).Count.Should().Be(1);
        Cat(snapshot, HygieneCategory.AbandonedUnmerged).Count.Should().Be(1);
        Cat(snapshot, HygieneCategory.OrphanCatalogs).Count.Should().Be(1);
        Cat(snapshot, HygieneCategory.OldAttachments).Count.Should().Be(1);
        Cat(snapshot, HygieneCategory.ToolCaches).Count.Should().Be(1);
        Cat(snapshot, HygieneCategory.ForeignCatalogs).Count.Should().Be(1);
        Cat(snapshot, HygieneCategory.ProductData).Count.Should().Be(1);

        // Снимок читается из файла тем же набором категорий
        var path = Path.Combine(_root, "inventory.json");
        _store.Save(snapshot, path).Should().BeTrue();
        var loaded = _store.Load(path);
        loaded.Should().NotBeNull();
        loaded!.Categories.Should().HaveCount(15);
    }

    // S25 (c1): категория 1 считается только по деревьям без решения Skip;
    // заблокированные (держит процесс) — категория 15. Мутация «всегда в категорию 1»
    // или «всегда в 15» → краснеет.
    [Fact]
    public async Task Категория1ТолькоДеревьяБезSkipЗаблокированныеОтдельно()
    {
        var proj = Path.Combine(_root, "proj-s25");
        Directory.CreateDirectory(proj);
        File.WriteAllText(Path.Combine(proj, "main.txt"), new string('a', 10));

        // Свободное дерево с артефактами: план берёт (CleanArtifacts). Простой
        // меряется по сигналам дерева, включая mtime каталогов артефактов (S11)
        var wtFree = Path.Combine(_root, "wt-s25-free");
        Directory.CreateDirectory(Path.Combine(wtFree, "backend", "p", "bin"));
        File.WriteAllText(Path.Combine(wtFree, "backend", "p", "bin", "x.dll"), new string('b', 50));
        Age(wtFree, TimeSpan.FromDays(2));
        Age(Path.Combine(wtFree, "backend", "p", "bin"), TimeSpan.FromDays(2));

        // То же, но занято процессом: решение Skip → категория 15
        var wtBusy = Path.Combine(_root, "wt-s25-busy");
        Directory.CreateDirectory(Path.Combine(wtBusy, "backend", "p", "bin"));
        File.WriteAllText(Path.Combine(wtBusy, "backend", "p", "bin", "x.dll"), new string('b', 60));
        Age(wtBusy, TimeSpan.FromDays(2));
        Age(Path.Combine(wtBusy, "backend", "p", "bin"), TimeSpan.FromDays(2));

        var project = new Project { Id = "p1", Name = "Тест", RootPath = proj };
        var trees = new GitWorktreeInfo[]
        {
            new(proj, "head1", "main", false, false),
            new(wtFree, "head2", "wt/free", false, false),
            new(wtBusy, "head3", "wt/busy", false, false),
        };
        var inv = MakeInventory(project, trees,
            facts => facts with { IsMerged = false, IsClean = true },
            probe: new BusyOnProc(wtBusy));

        var snapshot = await inv.ScanAsync(Options(), "test", CancellationToken.None);

        Cat(snapshot, HygieneCategory.TreeArtifacts).Count.Should().Be(1,
            "свободное дерево с артефактами — категория 1");
        Cat(snapshot, HygieneCategory.TreeArtifactsBlocked).Count.Should().Be(1,
            "дерево, занятое процессом, — категория 15");
        Cat(snapshot, HygieneCategory.TreeArtifacts).Bytes.Should().Be(50,
            "в категорию 1 попадают только артефакты свободного дерева");
        Cat(snapshot, HygieneCategory.TreeArtifactsBlocked).Bytes.Should().Be(60);
    }

    // c2: повторный скан без правок не пересчитывает размеры — кэш по пути+mtime.
    // Мутация «не брать кэш по пути+mtime» → второй скан красен.
    [Fact]
    public async Task ПовторныйСканБезПравокНеПересчитываетРазмеры()
    {
        var proj = Path.Combine(_root, "proj");
        Directory.CreateDirectory(proj);
        File.WriteAllText(Path.Combine(proj, "main.txt"), new string('a', 10));
        var wt = Path.Combine(_root, "wt");
        Directory.CreateDirectory(wt);
        File.WriteAllText(Path.Combine(wt, "f.txt"), "x");
        Age(wt, TimeSpan.FromDays(2));

        var project = new Project { Id = "p1", Name = "Тест", RootPath = proj };
        var trees = new GitWorktreeInfo[]
        {
            new(proj, "head1", "main", false, false),
            new(wt, "head2", "wt/x", false, false),
        };
        var inv = MakeInventory(project, trees);

        var first = await inv.ScanAsync(Options(), "test", CancellationToken.None);
        var afterFirst = _sizes.Recomputations;
        afterFirst.Should().BeGreaterThan(0, "первый скан обязан что-то посчитать");

        var second = await inv.ScanAsync(Options(), "test", CancellationToken.None);
        _sizes.Recomputations.Should().Be(afterFirst, "второй скан без правок берёт размеры из кэша");

        // Числа снимков совпадают: ни один хвост не «исчез» между сканами
        first.Categories.Select(c => c.Count).Should().Equal(second.Categories.Select(c => c.Count));
    }

    // c3: размер основного дерева считается БЕЗ вложенных деревьев; категория 3
    // (деревья внутри каталога проекта) — отдельной строкой.
    [Fact]
    public async Task РазмерОсновногоДереваБезВложенных()
    {
        var proj = Path.Combine(_root, "proj");
        Directory.CreateDirectory(proj);
        File.WriteAllText(Path.Combine(proj, "main.txt"), new string('a', 100));
        var nested = Path.Combine(proj, "wt-nested");
        Directory.CreateDirectory(nested);
        File.WriteAllText(Path.Combine(nested, "b.txt"), new string('b', 200));

        var project = new Project { Id = "p1", Name = "Тест", RootPath = proj };
        var trees = new GitWorktreeInfo[]
        {
            new(proj, "head1", "main", false, false),
            new(nested, "head2", "wt/nested", false, false),
        };
        var inv = MakeInventory(project, trees);

        var snapshot = await inv.ScanAsync(Options(), "test", CancellationToken.None);
        var entry = snapshot.Projects[0].Trees;
        var main = entry.Single(t => t.IsPrimary);
        var child = entry.Single(t => t.Nested);

        main.SizeBytes.Should().Be(100, "основное дерево не включает вложенное");
        child.SizeBytes.Should().Be(200);
        main.SizeBytes.Should().BeLessThan(main.SizeBytes + child.SizeBytes);
        main.SizeBytes.Should().NotBe(main.SizeBytes + child.SizeBytes);
        // Категория 3 — отдельная строка снимка
        Cat(snapshot, HygieneCategory.TreesInsideProject).Count.Should().Be(1);
        Cat(snapshot, HygieneCategory.TreesInsideProject).Bytes.Should().Be(200);
    }

    // c5: ошибка проекта не роняет скан — проект уходит в снимок с текстом ошибки.
    [Fact]
    public async Task ОшибкаПроектаНеРоняетСкан()
    {
        var config = new ConfigurationBuilder()
            .AddInMemoryCollection([new KeyValuePair<string, string?>("DataPath", Path.Combine(_dataDir, "projects.json"))])
            .Build();
        var inv = new HygieneInventory(null!, null!, null, null, null, new LocalOnlyFactory(), _sizes, config,
            NullLogger<HygieneInventory>.Instance, null);
        inv.ProjectsProvider = () => [new Project { Id = "p1", Name = "Тест", RootPath = _root }];
        inv.TreesProvider = (_, _) => throw new InvalidOperationException("список не получен");
        inv.ProcessProbeFactory = () => new FakeProc();
        inv.DockerProbeFactory = () => new FakeDocker();
        inv.TmpDirProvider = () => _tmpDir;
        inv.MutationRootProvider = () => _mutRoot;
        inv.WorktreesBaseProvider = _ => _wtBase;
        inv.DataDirProvider = () => _dataDir;

        var snapshot = await inv.ScanAsync(Options(), "test", CancellationToken.None);

        snapshot.Projects.Should().HaveCount(1);
        snapshot.Projects[0].Error.Should().Be("список не получен");
        snapshot.Projects[0].Trees.Should().BeEmpty();
        // Скан не упал: категории на месте
        snapshot.Categories.Should().HaveCount(15);
    }

    // Дефект 3f488c8e: файл в /tmp исчез между перечислением и чтением — скан обязан
    // пропустить исчезнувший элемент и не упасть (иначе: FileNotFoundException из
    // f.Length → RunInventorySafeAsync → null → scan_failed → POST /scan 503).
    // Гонка воспроизводится детерминированно: шов перечисления (TmpEntriesProvider)
    // возвращает FileInfo/DirectoryInfo на файл и каталог, удалённые после создания —
    // ровно то состояние, в котором список MatchesIn держит устаревшую запись.
    // Файл: f.Length бросает FileNotFoundException → поэлементный catch пропускает.
    // Каталог: SizeOf на исчезнувший вернул бы (0, true) и завысил число → пропуск по
    // Directory.Exists. Мутация «убрать catch» или «убрать проверку Exists» → красен.
    [Fact]
    public async Task ИсчезнувшийФайлВTmpПропускаетсяСканНеРоняет()
    {
        var proj = Path.Combine(_root, "proj-vanish");
        Directory.CreateDirectory(proj);

        var vanish = Path.Combine(_tmpDir, "smgr_vanish.txt");
        File.WriteAllText(vanish, "x");
        var staleFile = new FileInfo(vanish);
        File.Delete(vanish);

        var vanishDir = Path.Combine(_tmpDir, "smgr_vanish_dir");
        Directory.CreateDirectory(vanishDir);
        var staleDir = new DirectoryInfo(vanishDir);
        Directory.Delete(vanishDir);

        var project = new Project { Id = "p1", Name = "Тест", RootPath = proj };
        var inv = MakeInventory(project, [new GitWorktreeInfo(proj, "head1", "main", false, false)]);
        inv.TmpEntriesProvider = _ => [staleFile, staleDir];

        var snapshot = await inv.ScanAsync(Options(), "test", CancellationToken.None);

        snapshot.ScanState.Should().Be(InventorySnapshot.StateDone, "скан не упал");
        Cat(snapshot, HygieneCategory.TmpDirs).Count.Should().Be(0, "исчезнувшие элементы пропущены и не посчитаны");
    }

    // c5 (гонка): параллельные сканы не портят inventory.json — читатель во время записей
    // ВСЕГДА видит целый JSON. Мутация «писать напрямую в inventory.json без temp+rename»
    // краснит: параллельная запись напрямую рвёт файл на части, читатель ловит JsonException.
    [Fact]
    public async Task ДваПараллельныхСканаНеПортятСнимок()
    {
        var proj = Path.Combine(_root, "proj");
        Directory.CreateDirectory(proj);
        File.WriteAllText(Path.Combine(proj, "main.txt"), "x");
        var project = new Project { Id = "p1", Name = "Тест", RootPath = proj };
        // Много записей деревьев (один и тот же путь) — снимок достаточно крупный,
        // чтобы окно «direct write» поймал читатель
        var one = new GitWorktreeInfo(proj, "head1", "main", false, false);
        var trees = Enumerable.Repeat(one, 100).ToList();
        var inv = MakeInventory(project, trees);
        var path = Path.Combine(_root, "inventory.json");

        var stop = new CancellationTokenSource();
        var readerErrors = 0;
        var reader = Task.Run(() =>
        {
            while (!stop.IsCancellationRequested)
            {
                try
                {
                    if (File.Exists(path))
                        System.Text.Json.JsonSerializer.Deserialize<InventorySnapshot>(File.ReadAllText(path));
                }
                catch (System.Text.Json.JsonException) { Interlocked.Increment(ref readerErrors); }
            }
        });

        var saves = Enumerable.Range(0, 8).Select(_ => Task.Run(async () =>
        {
            var snapshot = await inv.ScanAsync(Options(), "test", CancellationToken.None);
            _store.Save(snapshot, path);
        })).ToList();
        await Task.WhenAll(saves);
        stop.Cancel();
        await reader;

        // Читатель не видел ни одного полуписанного файла
        readerErrors.Should().Be(0, "temp+rename: читатель всегда видит целый JSON");
        // Итог — один целый снимок
        var loaded = _store.Load(path);
        loaded.Should().NotBeNull();
        loaded!.Projects.Should().HaveCount(1);
        loaded.Projects[0].Trees.Should().HaveCount(100);
    }

    // Устаревший снимок не затирает свежий (сравнение по scannedAt)
    [Fact]
    public void УстаревшийСнимокНеЗатираетСвежий()
    {
        var path = Path.Combine(_root, "inventory.json");
        var fresh = new InventorySnapshot(DateTime.UtcNow, InventorySnapshot.StateDone, "test", [], []);
        var stale = fresh with { ScannedAt = DateTime.UtcNow.AddHours(-1) };

        _store.Save(fresh, path).Should().BeTrue();
        _store.Save(stale, path).Should().BeFalse("снимок старше уже лежащего на диске");
        _store.Load(path)!.ScannedAt.Should().Be(fresh.ScannedAt);
    }

    // S9: снимок несёт имя владельца проекта во ВСЕХ трёх возвратах ScanProjectAsync:
    // обычный (деревья есть), ошибка (список не получен), пустой список деревьев.
    // Мутация «не заполнять OwnerName в одном из возвратов» → краснеет соответствующий шаг.
    [Fact]
    public async Task СнимокНесётИмяВладельцаВоВсеВозвратах()
    {
        var proj = Path.Combine(_root, "proj-owner");
        Directory.CreateDirectory(proj);
        var project = new Project { Id = "p1", Name = "Тест", RootPath = proj, OwnerId = "u1" };
        var inv = MakeInventory(project, [new GitWorktreeInfo(proj, "head1", "main", false, false)]);
        inv.OwnerNameProvider = _ => "Андрей";

        // 1) Обычный возврат: деревья есть
        var snapshot = await inv.ScanAsync(Options(), "test", CancellationToken.None);
        snapshot.Projects.Should().HaveCount(1);
        snapshot.Projects[0].OwnerName.Should().Be("Андрей");
        snapshot.Projects[0].Trees.Should().NotBeEmpty();

        // 2) Возврат с ошибкой: список деревьев не получен
        inv.TreesProvider = (_, _) => throw new InvalidOperationException("список не получен");
        snapshot = await inv.ScanAsync(Options(), "test", CancellationToken.None);
        snapshot.Projects[0].Error.Should().Be("список не получен");
        snapshot.Projects[0].Trees.Should().BeEmpty();
        snapshot.Projects[0].OwnerName.Should().Be("Андрей");

        // 3) Возврат с пустым списком деревьев
        inv.TreesProvider = (_, _) => Task.FromResult<IReadOnlyList<GitWorktreeInfo>>([]);
        snapshot = await inv.ScanAsync(Options(), "test", CancellationToken.None);
        snapshot.Projects[0].Error.Should().BeNull();
        snapshot.Projects[0].Trees.Should().BeEmpty();
        snapshot.Projects[0].OwnerName.Should().Be("Андрей");
    }

    // S11: простой дерева в снимке — LastActivityUtc (сигналы самого дерева), ровно та
    // величина, по которой гейт SkipReason меряет простой; у несуществующего дерева
    // (висячая запис) — null. Мутация «брать mtime(logs/HEAD)» или «не null у висячей»
    // → краснеет соответствующий шаг.
    [Fact]
    public async Task ПростойДереваПоАктивностиДерева()
    {
        var proj = Path.Combine(_root, "proj-idle");
        Directory.CreateDirectory(proj);
        var wt = Path.Combine(_root, "wt-idle");
        Directory.CreateDirectory(wt);
        File.WriteAllText(Path.Combine(wt, "f.txt"), "x");
        var dangling = Path.Combine(_root, "wt-idle-dangling");

        var activity = DateTime.UtcNow.AddDays(-2);
        Directory.SetLastWriteTimeUtc(proj, activity);
        Directory.SetLastWriteTimeUtc(wt, activity);

        // Шов заменяет git-этап: активность у деревьев разная — у wt СВЕЖЕ, у proj — СТАРАЯ
        var activityFresh = DateTime.UtcNow.AddHours(-1);
        var project = new Project { Id = "p1", Name = "Тест", RootPath = proj };
        var trees = new GitWorktreeInfo[]
        {
            new(proj, "head1", "main", false, false),
            new(wt, "head2", "wt/idle", false, false),
            new(dangling, "head3", "wt/dangling", false, false),
        };
        var inv = MakeInventory(project, trees, facts => facts.Path == wt
            ? facts with { LastActivityUtc = activityFresh }
            : facts);

        var snapshot = await inv.ScanAsync(Options(), "test", CancellationToken.None);
        var entries = snapshot.Projects[0].Trees;

        // Основное дерево: простой = активность (mtime каталога)
        entries.Single(t => t.IsPrimary).LastActivityUtc.Should()
            .BeCloseTo(activity, TimeSpan.FromSeconds(2));
        // Дерево со свежей активностью: в снимке ровно она
        entries.Single(t => t.Path == wt).LastActivityUtc.Should().Be(activityFresh);
        // Висячая запис (каталога нет) — null, а не MinValue
        entries.Single(t => t.Path == dangling).LastActivityUtc.Should().BeNull();
    }

    // S11 (c3): свежий коммит в основном checkout не должен держать влитое чистое
    // простаивающее дерево. Старая формула брала максимум активности дерева и времени
    // коммита основного checkout: свежий коммит в main держал ВСЕ деревья репозитория
    // (факт A разреза 17c307d3). Мутация «вернуть max(активность, коммит)» → решение
    // Skip «правки моложе порога» → тест краснеет.
    [Fact]
    public async Task СвежийКоммитMaster_НеДержитВлитоеЧистоеДерево()
    {
        var repo = Path.Combine(_root, "repo-fresh-master");
        Directory.CreateDirectory(repo);
        var git = new GitService(new LocalOnlyFactory());
        await git.InitAsync(null, repo);
        var old = DateTime.UtcNow.AddDays(-40).ToString("yyyy-MM-ddTHH:mm:ssZ");
        Commit(repo, "base.txt", "a", old);
        // Ветка по умолчанию явно названа main: кончик обязан найтись, иначе IsMerged == null
        Git(repo, "branch", "-M", "main");
        var wt = Path.Combine(_root, "wt-fresh-master");
        await git.WorktreeAddAsync(null, repo, wt, "feat/merged");
        Commit(repo, "later.txt", "b", old); // main шагнула вперёд: ветка — строгий предок
        Commit(repo, "fresh.txt", "c");      // свежий коммит в main (текущее время)
        AgeTree(wt, TimeSpan.FromDays(40));

        var project = new Project { Id = "p1", Name = "Тест", RootPath = repo };
        var inv = MakeGitInventory(git, project);
        var snapshot = await inv.ScanAsync(Options(), "test", CancellationToken.None);

        var wtHead = await git.LocalTipAsync(null, wt, "HEAD");
        var entry = snapshot.Projects[0].Trees.Single(t => t.Head == wtHead);
        entry.Decision.Should().Be(nameof(HygieneAction.RemoveWorktree),
            "свежий коммит в main не держит влитое чистое простаивающее дерево (S11)");
        Cat(snapshot, HygieneCategory.MergedCleanTree).Count.Should().Be(1,
            "категория «Влитое чистое дерево» — дерево в плане");
    }

    // S9 (c1): продовый резолв имени владельца через UserStore (не шов): непустой
    // DisplayName, иначе Username; неизвестный id — null.
    // Мутация «вернуть null вместо имени» → этот тест красен.
    [Fact]
    public async Task ИмяВладельцаРезолвитсяЧерезUserStore()
    {
        var proj = Path.Combine(_root, "proj-resolve");
        Directory.CreateDirectory(proj);

        // users.json записан ДО конструирования UserStore: u1 — DisplayName, u2 — пустой
        var usersDir = Path.Combine(_root, "users-resolve");
        Directory.CreateDirectory(usersDir);
        var u1 = new User { Id = "u1", Username = "andrey", DisplayName = "Андрей" };
        var u2 = new User { Id = "u2", Username = "ivan" };
        File.WriteAllText(Path.Combine(usersDir, "users.json"),
            System.Text.Json.JsonSerializer.Serialize(new { version = 1, users = new[] { u1, u2 } }));
        var usersConfig = new ConfigurationBuilder()
            .AddInMemoryCollection([new KeyValuePair<string, string?>("DataPath", Path.Combine(usersDir, "projects.json"))])
            .Build();
        var users = new UserStore(usersConfig, new FakeHostEnvironment(), NullLogger<UserStore>.Instance);

        var config = new ConfigurationBuilder()
            .AddInMemoryCollection([new KeyValuePair<string, string?>("DataPath", Path.Combine(_dataDir, "projects.json"))])
            .Build();
        var inv = new HygieneInventory(null!, null!, null, null, null, new LocalOnlyFactory(), _sizes, config,
            NullLogger<HygieneInventory>.Instance, users);
        var projects = new[]
        {
            new Project { Id = "p1", Name = "Один", RootPath = proj, OwnerId = "u1" },
            new Project { Id = "p2", Name = "Два", RootPath = proj, OwnerId = "u2" },
            new Project { Id = "p3", Name = "Три", RootPath = proj, OwnerId = "unknown" },
        };
        inv.ProjectsProvider = () => projects;
        inv.TreesProvider = (p, _) => Task.FromResult<IReadOnlyList<GitWorktreeInfo>>(
            [new GitWorktreeInfo(p.RootPath, "head", "main", false, false)]);
        inv.ProcessProbeFactory = () => new FakeProc();
        inv.DockerProbeFactory = () => new FakeDocker();
        inv.TmpDirProvider = () => _tmpDir;
        inv.MutationRootProvider = () => _mutRoot;
        inv.WorktreesBaseProvider = _ => _wtBase;
        inv.DataDirProvider = () => _dataDir;

        var snapshot = await inv.ScanAsync(Options(), "test", CancellationToken.None);

        snapshot.Projects.Single(p => p.ProjectId == "p1").OwnerName.Should().Be("Андрей", "непустой DisplayName");
        snapshot.Projects.Single(p => p.ProjectId == "p2").OwnerName.Should().Be("ivan", "пустой DisplayName — Username");
        snapshot.Projects.Single(p => p.ProjectId == "p3").OwnerName.Should().BeNull("неизвестный id — null");
    }

    // c4: старый inventory.json (снимок до S9: без OwnerName и LastActivityUtc) читается
    // без миграции — новые поля получают null (STJ: нет поля — значение по умолчанию).
    // Имена свойств — PascalCase: стор пишет своим JsonOptions без camelCase-политики.
    [Fact]
    public void СтарыйСнимокБезНовыхПолейЧитаетсяБезМиграции()
    {
        var path = Path.Combine(_root, "inventory-old.json");
        File.WriteAllText(path, """
        {
          "ScannedAt": "2026-12-01T00:00:00Z",
          "ScanState": "done",
          "Trigger": "night",
          "Categories": [],
          "Projects": [
            {
              "ProjectId": "p1",
              "ProjectName": "Старый проект",
              "Error": null,
              "Trees": [
                { "Path": "/t", "Head": "h", "Decision": "Skip", "Reason": "r",
                  "SizeBytes": 1, "SizePrecision": "точно", "IsPrimary": true, "Nested": false }
              ]
            }
          ]
        }
        """);

        var loaded = _store.Load(path);
        loaded.Should().NotBeNull("старый файл читается без миграции");
        loaded!.Projects[0].OwnerName.Should().BeNull("поля нет в файле — значение по умолчанию");
        loaded.Projects[0].Trees[0].LastActivityUtc.Should().BeNull("поля нет в файле — значение по умолчанию");
    }

    // === Проверка на реальном git-репозитории, продовый путь (доработка S2-д по ревью R-S2) ===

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
        File.WriteAllText(Path.Combine(repo, file), content);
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

    // Инвентарь на реальном git: продовый путь DefaultExpandAsync и настоящий кончик ветки
    // (шива ExpandFactsAsync нет — доработка требует продовый путь)
    private HygieneInventory MakeGitInventory(GitService git, Project project)
    {
        var config = new ConfigurationBuilder()
            .AddInMemoryCollection([new KeyValuePair<string, string?>("DataPath", Path.Combine(_dataDir, "projects.json"))])
            .Build();
        var inv = new HygieneInventory(git, null!, null, null, null, new LocalOnlyFactory(), _sizes, config,
            NullLogger<HygieneInventory>.Instance, null);
        inv.ProjectsProvider = () => [project];
        inv.ProcessProbeFactory = () => new FakeProc();
        inv.DockerProbeFactory = () => new FakeDocker();
        inv.TmpDirProvider = () => _tmpDir;
        inv.MutationRootProvider = () => _mutRoot;
        inv.WorktreesBaseProvider = _ => _wtBase;
        inv.DataDirProvider = () => _dataDir;
        return inv;
    }

    private static HygieneService MakeService(GitService git) =>
        new(new ConfigurationBuilder().Build(), null!, git, null, null!, null!, null!, null!, null!, null!, null!,
            null!, null!, new HygieneRuntimeSettings(), new HygieneQueue(), NullLogger<HygieneService>.Instance);

    // c1 (S2-д, major 1): категория 9 через продовый DefaultExpandAsync на реальном git-
    // репозитории — не через шов ExpandFactsAsync. Дерево не влито (ветка отошла от main),
    // чистое, простой 40 дней → категория 9 = 1.
    // Мутация «считать чистоту только при merged» → IsClean остаётся null, гейт
    // IsMerged==false && IsClean==true недостижим → краснеет ровно этот тест.
    [Fact]
    public async Task НеВлитоеЧистоеЗаброшенноеДерево_Категория9ЧерезПродовыйПуть()
    {
        var repo = Path.Combine(_root, "repo9");
        Directory.CreateDirectory(repo);
        var git = new GitService(new LocalOnlyFactory());
        await git.InitAsync(null, repo);
        var old = DateTime.UtcNow.AddDays(-40).ToString("yyyy-MM-ddTHH:mm:ssZ");
        Commit(repo, "base.txt", "a", old);
        // Ветка по умолчанию явно названа main: кончик обязан найтись, иначе IsMerged == null
        // и категория 9 становится недостижима по другой причине
        Git(repo, "branch", "-M", "main");
        var wt = Path.Combine(_root, "wt-abandon");
        await git.WorktreeAddAsync(null, repo, wt, "feat/abandon");
        Commit(wt, "unique.txt", "правка, которой нет в main");
        AgeTree(wt, TimeSpan.FromDays(40));

        var project = new Project { Id = "p1", Name = "Тест", RootPath = repo };
        var inv = MakeGitInventory(git, project);
        var snapshot = await inv.ScanAsync(Options(), "test", CancellationToken.None);

        Cat(snapshot, HygieneCategory.AbandonedUnmerged).Count.Should().Be(1,
            "не влито, чисто, простой 40 дней — категория 9 через DefaultExpandAsync");
        var wtHead = await git.LocalTipAsync(null, wt, "HEAD");
        var entry = snapshot.Projects[0].Trees.Single(t => t.Head == wtHead);
        entry.Decision.Should().NotBe(nameof(HygieneAction.RemoveWorktree),
            "ветка не влита — снос не обещаем");
    }

    // c2 (S2-д, major 2): инвентарь и ночной проход дают одно решение на одном наборе фактов.
    // Ловушка: локальных main/master нет, а ветка worktree — строгий предок HEAD основного
    // дерева. Старый фолбэк инвентаря (return mainHead) назвал бы это «влито» и пообещал бы
    // снос; проход (HygieneService.ResolveBranchTipAsync → null) ничего не сносит.
    // Мутация «вернуть mainHead в инвентаре» → решения расходятся → краснеет этот тест.
    [Fact]
    public async Task НетЛокальныхMainMaster_ИнвентарьИПланировщикОдноРешение()
    {
        var repo = Path.Combine(_root, "repo-tip");
        Directory.CreateDirectory(repo);
        var git = new GitService(new LocalOnlyFactory());
        await git.InitAsync(null, repo);
        var old = DateTime.UtcNow.AddDays(-40).ToString("yyyy-MM-ddTHH:mm:ssZ");
        Commit(repo, "base.txt", "a", old);
        var wt = Path.Combine(_root, "wt-behind");
        await git.WorktreeAddAsync(null, repo, wt, "feat/behind");
        // Основное дерево шагнуло вперёд: ветка worktree стала строгим предком HEAD основного
        Commit(repo, "later.txt", "b", old);
        // Переименовываем ветку по умолчанию: локальных main/master нет — кончик «не знаем»
        Git(repo, "branch", "-M", "trunk");
        AgeTree(wt, TimeSpan.FromDays(40));

        var project = new Project { Id = "p1", Name = "Тест", RootPath = repo };
        var inv = MakeGitInventory(git, project);
        var snapshot = await inv.ScanAsync(Options(), "test", CancellationToken.None);
        var wtHead = await git.LocalTipAsync(null, wt, "HEAD");
        var entry = snapshot.Projects[0].Trees.Single(t => t.Head == wtHead);

        // Решение планировщика на тех же фактах: блоки ночного прохода
        // (HygieneService.RunPassAsync: ResolveBranchTipAsync → IsMergedAsync → IsCleanAsync → Decide)
        var svc = MakeService(git);
        var tip = await svc.ResolveBranchTipAsync(project, CancellationToken.None);
        tip.Should().BeNull("нет локальной main/master — кончик неизвестен, а не HEAD основного дерева");
        var tree = new GitWorktreeInfo(wt, wtHead, "feat/behind", false, false);
        var merged = await svc.IsMergedAsync(project, tree, tip, CancellationToken.None);
        var clean = merged == true ? await svc.IsCleanAsync(project, tree, CancellationToken.None) : null;
        var ignored = await git.IgnoredFilePathsAsync(null, wt, CancellationToken.None);
        var facts = new HygieneFacts(wt, false, true, false, false,
            HygieneService.LastActivityUtc(wt), false, merged, clean, false, ignored ?? []);
        var planner = HygienePlanner.Decide(facts, DateTime.UtcNow, TimeSpan.FromHours(24), true);

        entry.Decision.Should().Be(planner.Action.ToString(),
            "инвентарь и планировщик читают влитость одинаково: нет локальных main/master — не кандидат на снос");
        entry.Decision.Should().NotBe(nameof(HygieneAction.RemoveWorktree));
    }
}