using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.Execution;
using ClaudeHomeServer.Services.Git;
using ClaudeHomeServer.Services.Hygiene;
using FluentAssertions;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;

namespace ClaudeHomeServer.Tests.Services.Hygiene;

// S17 (инцидент 09.12.2026): Mode=On при ПУСТОМ белом списке (OnlyProjects=null) —
// тревога диска НЕ запускает дисковый проход по всему парку (панельный On без списка
// превращал любую тревогу в снос по всем серверным проектам без ведома человека).
// С белым списком — проход запускается. Мутация «убрать гейт в TickAsync» краснит
// первый тест; мутация «гейт без учёта OnlyProjects» (всегда пропуск) — второй.
public class HygieneDiskPassGuardTests : IAsyncLifetime
{
    private readonly string _root = Path.Combine(Path.GetTempPath(), "hygiene_guard_" + Guid.NewGuid().ToString("N"));
    private GitService _git = null!;
    private readonly HygienePassHistory _history = new();
    private readonly List<(string Type, string Body)> _sent = [];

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
        // Свободно 50 ГБ при пороге 100 — тревога сработает на первом же тике
        svc.FreeBytesProvider = () => 50L * 1024 * 1024 * 1024;
        svc.AdminsProvider = () => [new User { Id = "admin-0", Role = "admin" }];
        // /tmp-уборка дискового прохода — в каталог фикстуры, не настоящий /tmp
        svc.TmpDirProvider = () => Path.Combine(_root, "tmp");
        svc.AlertSender = (userId, title, body, kind, type, url, tag, sendPush) =>
        {
            _sent.Add((type, body));
            return Task.CompletedTask;
        };
        return svc;
    }

    // Ночное окно 23–23 не совпадает ни с одним часом, дневной проход выключен: тик
    // занимается только проверкой диска и дисковым проходом
    private static HygieneOptions Options(IReadOnlyList<string>? onlyProjects) => new()
    {
        Mode = HygieneMode.On,
        MinFreeGb = 100,
        AlertCooldownHours = 12,
        NightFromHour = 23,
        NightToHour = 23,
        DayPassEnabled = false,
        OnlyProjects = onlyProjects,
        TmpMaxAgeHours = 2,
    };

    [Fact]
    public async Task ТревогаДиска_OnБезБелогоСписка_ДисковыйПроходНеЗапускается()
    {
        var repo = Path.Combine(_root, "repo");
        Directory.CreateDirectory(repo);
        await _git.InitAsync(null, repo);
        var svc = MakeService(repo);

        await svc.TickAsync(Options(onlyProjects: null), CancellationToken.None);

        _sent.Should().ContainSingle(t => t.Type == "disk_low", "тревога уходит админу независимо от гейта");
        _sent[0].Body.Should().Contain("НЕ запущена",
            "тело тревоги говорит, что уборка не началась и белый список пуст");
        (File.Exists(PassesPath) ? _history.Load(PassesPath, 30) : [])
            .Should().NotContain(p => p.Trigger == "disk",
                "Mode=On с пустым белым списком — дисковый проход по всему парку не стартует");
    }

    [Fact]
    public async Task ТревогаДиска_OnСБелымСписком_ДисковыйПроходЗапускается()
    {
        var repo = Path.Combine(_root, "repo");
        Directory.CreateDirectory(repo);
        await _git.InitAsync(null, repo);
        var svc = MakeService(repo);

        await svc.TickAsync(Options(["p1"]), CancellationToken.None);

        _sent.Should().ContainSingle(t => t.Type == "disk_low");
        _sent[0].Body.Should().NotContain("НЕ запущена",
            "белый список есть — уборка запускается, предупреждение не нужно");
        _history.Load(PassesPath, 30).Should().ContainSingle(p => p.Trigger == "disk",
            "белый список непустой — дисковый проход стартовал");
    }
}