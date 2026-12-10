using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.Execution;
using ClaudeHomeServer.Services.Git;
using ClaudeHomeServer.Services.Hygiene;
using FluentAssertions;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;

namespace ClaudeHomeServer.Tests.Services.Hygiene;

// История проходов (S2): data/hygiene/passes.jsonl — по одной структурной записи на проход
// (триггер, режим, разбивка по проектам и категориям, освобождено, прерван/нет, ошибки
// проектов); записи старше 180 дней не отдаются в истории.
public class HygienePassHistoryTests : IAsyncLifetime
{
    private readonly string _root = Path.Combine(Path.GetTempPath(), "hygiene_hist_" + Guid.NewGuid().ToString("N"));
    private readonly HygienePassHistory _history = new();

    public Task InitializeAsync()
    {
        Directory.CreateDirectory(_root);
        return Task.CompletedTask;
    }

    public Task DisposeAsync()
    {
        try { Directory.Delete(_root, true); } catch (IOException) { }
        return Task.CompletedTask;
    }

    private string Path0 => Path.Combine(_root, "passes.jsonl");

    private static HygienePassRecord Record(DateTime at, string trigger = "night", string? aborted = null,
        string? errorMessage = null) => new(
        at, trigger, "DryRun",
        Scanned: 3, Cleaned: 1, Removed: 2, Skipped: 4, FreedBytes: 1024,
        TmpRemoved: 1, TmpFailed: 0, Aborted: aborted,
        Errors: errorMessage is null ? null : [new HygienePassError("p1", "Тест", errorMessage)],
        Categories: [new HygienePassCategoryCount(1, "Артефакты", 2, 512)],
        Projects: [new HygienePassProjectCount("p1", "Тест", 3, errorMessage)]);

    // c4: после прохода в файле ровно одна структурная запись со всеми полями
    [Fact]
    public void ПослеПроходаРовноОднаСтруктурнаяЗапись()
    {
        var record = Record(DateTime.UtcNow);
        _history.Append(record, Path0);

        var entries = _history.Load(Path0, 30);
        entries.Should().HaveCount(1);
        var e = entries[0];
        e.Trigger.Should().Be("night");
        e.Mode.Should().Be("DryRun");
        e.Scanned.Should().Be(3);
        e.FreedBytes.Should().Be(1024);
        e.Aborted.Should().BeNull();
        e.Categories!.Single().Id.Should().Be(1);
        e.Projects!.Single().ProjectId.Should().Be("p1");

        // Формат — jsonl: по одной строке на запись
        File.ReadLines(Path0).Count(l => !string.IsNullOrWhiteSpace(l)).Should().Be(1);
    }

    // Ошибки проекта и прерванный проход — в записи
    [Fact]
    public void ЗаписьНесётОшибкиПроектовИПризнакПрерывания()
    {
        _history.Append(Record(DateTime.UtcNow, aborted: "бюджет исчерпан", errorMessage: "список не получен"), Path0);

        var e = _history.Load(Path0, 30).Single();
        e.Aborted.Should().Be("бюджет исчерпан");
        e.Errors!.Single().Message.Should().Be("список не получен");
        e.Projects!.Single().Error.Should().Be("список не получен");
    }

    // c4: записи старше 180 дней не отдаются в истории и вытесняются при append
    [Fact]
    public void ЗаписиСтарше180ДнейНеОтдаются()
    {
        var old = Record(DateTime.UtcNow.AddDays(-181));
        var fresh = Record(DateTime.UtcNow);
        _history.Append(old, Path0);
        _history.Append(fresh, Path0);

        _history.Load(Path0, 180).Should().HaveCount(1, "старая запись вытеснена при append");
        _history.Load(Path0, 180).Single().AtUtc.Should().Be(fresh.AtUtc);
        // Старая запись не отдаётся и при прямом запросе окна
        _history.Load(Path0, 1).Should().HaveCount(1);
        // И её нет в самом файле: append вытесняет записи старше 180 дней
        File.ReadLines(Path0).Count(l => !string.IsNullOrWhiteSpace(l))
            .Should().Be(1, "запись старше 180 дней вытеснена из файла");
    }

    // S14: 50 параллельных Append с швом между чтением и записью — выживают ВСЕ 50 записей:
    // лок по полному пути файла защищает read-modify-write (ночной проход + ручная чистка
    // из REST-потока). Мутация «убрать лок» → записи теряются, тест краснеет.
    [Fact]
    public void ПараллельныйAppend50_ВыживаютВсеЗаписи()
    {
        _history.BeforeWriteHook = () => Thread.Sleep(2);
        Parallel.For(0, 50, i => _history.Append(Record(DateTime.UtcNow), Path0));

        _history.Load(Path0, 30).Should().HaveCount(50,
            "лок по пути файла не даёт параллельным Append затерять друг друга");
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

    // c4 (сквозной): проход через HygieneService оставляет в passes.jsonl ровно одну
    // структурную запись — с разбивкой по проектам и категориям из последнего снимка.
    [Fact]
    public async Task ПослеПроходаСервисаВЖурналеОднаЗапись()
    {
        var git = new GitService(new LocalOnlyFactory());
        var repo = Path.Combine(_root, "repo");
        Directory.CreateDirectory(repo);
        await git.InitAsync(null, repo);
        File.WriteAllText(Path.Combine(repo, "base.txt"), "a");
        await git.StageAllAsync(null, repo);
        await git.CommitAsync(null, repo, "начальный коммит");
        var head = await git.LocalTipAsync(null, repo, "HEAD");

        var config = new ConfigurationBuilder()
            .AddInMemoryCollection([new KeyValuePair<string, string?>("DataPath", Path.Combine(_root, "data", "projects.json"))])
            .Build();
        var project = new Project { Id = "p1", Name = "Тест", RootPath = repo };
        var tree = new GitWorktreeInfo(repo, head, "main", false, false);

        var sizes = new HygieneSizeCache();
        var store = new HygieneInventoryStore();
        var inventory = new HygieneInventory(git, null!, null, null, null, new LocalOnlyFactory(), sizes, config,
            NullLogger<HygieneInventory>.Instance, null);
        inventory.ProjectsProvider = () => [project];
        inventory.TreesProvider = (_, _) => Task.FromResult<IReadOnlyList<GitWorktreeInfo>>([tree]);
        inventory.ProcessProbeFactory = () => new FakeProc();
        inventory.DockerProbeFactory = () => new FakeDocker();
        inventory.TmpDirProvider = () => Path.Combine(_root, "tmp");
        inventory.MutationRootProvider = () => Path.Combine(_root, "mut");
        inventory.WorktreesBaseProvider = _ => Path.Combine(_root, "wtbase");
        inventory.DataDirProvider = () => Path.Combine(_root, "data");

        var executor = new HygieneExecutor(git, NullLogger<HygieneExecutor>.Instance);
        var svc = new HygieneService(config, null!, git, null, null!, null!, null!, null!,
            new LocalOnlyFactory(), executor, inventory, store, _history, new HygieneRuntimeSettings(),
            new HygieneQueue(), NullLogger<HygieneService>.Instance);
        svc.ProjectsProvider = () => [project];
        svc.TreesProvider = (_, _) => Task.FromResult<IReadOnlyList<GitWorktreeInfo>>([tree]);
        svc.ProcessProbeFactory = () => new FakeProc();
        svc.DockerProbeFactory = () => new FakeDocker();

        var options = new HygieneOptions { Mode = HygieneMode.DryRun, IdleHours = 24, TmpMaxAgeHours = 2 };

        // Инвентарь до прохода: категории для записи берутся из последнего снимка
        await svc.RunInventorySafeAsync(options, "test", CancellationToken.None);
        await svc.RunPassAsync(options, CancellationToken.None, "test");

        var passesPath = Path.Combine(_root, "data", "hygiene", "passes.jsonl");
        var entries = _history.Load(passesPath, 30);
        entries.Should().HaveCount(1, "ровно одна структурная запись на проход");
        var e = entries[0];
        e.Trigger.Should().Be("test");
        e.Mode.Should().Be("DryRun");
        e.Scanned.Should().Be(1);
        e.Projects!.Single().ProjectId.Should().Be("p1");
        e.Categories.Should().HaveCount(15, "разбивка по всем категориям снимка (S25: реестр из 15)");
    }
}