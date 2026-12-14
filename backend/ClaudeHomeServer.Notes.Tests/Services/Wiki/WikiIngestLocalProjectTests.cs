using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.Llm;
using ClaudeHomeServer.Services.Notes;
using ClaudeHomeServer.Services.Notes.Wiki;
using ClaudeHomeServer.Services.Spheres;
using ClaudeHomeServer.Tests.Helpers;
using Microsoft.Extensions.Configuration;
using Xunit;

namespace ClaudeHomeServer.Tests.Services;

// Хвосты финала B5 (путь 3): WikiIngestService не получал признак локального проекта —
// разбор вики из карточки локального проекта звал запрещённого провайдера. После проброса
// (public ctor + IProjectManager, Home «projects/{id}» → ProjectCapabilities.IsDeviceBound)
// фейк раннера фиксирует localProject каждого вызова модели: локальный проект — флаг true
// доезжает до раннера (сам пропуск шага делает настоящий CheapTextRunner), серверный —
// поведение прежнее. Плановый исход применяет настоящий WikiApplyService — на диске.
public class WikiIngestLocalProjectTests : IDisposable
{
    private const string User = "u1";
    private const string Section = "projects/p1";
    private const string CardTitle = "Карточка чата";
    private const string CardPath = "Проекты/p1/Источники/Карточка-чата.md";
    private const string PageTitle = "Сущность";
    private const string PagePath = "Проекты/p1/Сущность.md";
    private const string SourceText =
        "Решение: перенести сборку на Linux. Прежний план был остаться на Windows. Контенер собран на второй машине.";
    private const string ClaimText = "Сборку решено перенести на Linux";
    private const string ClaimQuote = "Решение: перенести сборку на Linux";

    private static readonly string SynthJson = WikiSynthJson.Append(PageTitle, ClaimText, ClaimQuote);

    private readonly string _dir;
    private readonly IConfiguration _config;
    private readonly WikiKeeper _keeper;
    private readonly WikiApplyService _apply;

    public WikiIngestLocalProjectTests()
    {
        _dir = Path.Combine(Path.GetTempPath(), "wiki_ingest_lp_" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(_dir);
        _config = new ConfigurationBuilder()
            .AddInMemoryCollection(new Dictionary<string, string?> { ["DataPath"] = Path.Combine(_dir, "projects.json") })
            .Build();
        var users = new UserStore(_config, new FakeHostEnvironment(), NullLogger<UserStore>.Instance);
        var projects = new ProjectManager(_config, users, new AppSettingsService(_config));
        var notes = new NotesService(projects, _config, NullLogger<NotesService>.Instance, null, flags: new WikiFlagOn());
        _keeper = new WikiKeeper(notes, _config);
        _apply = new WikiApplyService(notes, _keeper, new NoSpheres(), _config);
        _keeper.EnsureInitializedAsync(User).GetAwaiter().GetResult();
        Write(User, Section, CardPath, CardFile);
        Write(User, Section, PagePath, PageBase);
    }

    public void Dispose()
    {
        if (Directory.Exists(_dir)) Directory.Delete(_dir, recursive: true);
    }

    private void Write(string owner, string sectionKey, string pageKey, string content)
    {
        var r = _keeper.WritePageAsync(owner, sectionKey, pageKey, content).GetAwaiter().GetResult();
        r.Status.Should().Be(WikiOpStatus.Applied, r.Reason);
    }

    private WikiIngestService.Request Req(string home = "projects/p1", string? target = null) =>
        new("session", "session:s1#m1-9", CardPath, SourceText, home, target);

    // Проектный реестр — узкий шов IProjectManager (4 члена), без Moq: GetById отдаёт проект.
    private sealed class TestProjects(Project? project) : IProjectManager
    {
        public Project? GetById(string id) => project;
        public IReadOnlyCollection<Project> GetByOwner(string userId) => [];
        public IReadOnlyCollection<Project> GetAll() => [];
        public IReadOnlyCollection<Project> GetByRootPath(string rootPath) => [];
    }

    private static Project LocalProject() => new() { DeviceId = "device-1" };

    private static Project ServerProject() => new() { DeviceId = null };

    // Шаблоны базового состояния раздела — тот же shape, что в WikiIngestTests.
    private static readonly string CardFile = $$"""
        ---
        type: source
        origin: session
        ref: session:s1#m1-9
        hash: 0123456789012345678901234567890123456789012345678901234567890123
        captured: 2026-10-29
        aliases: []
        owns: []
        sources: []
        status: active
        ---

        # {{CardTitle}}
        """;

    private static readonly string PageBase = $$"""
        ---
        type: topic
        aliases: []
        owns: []
        sources: []
        status: active
        ---

        # {{PageTitle}}

        ## Сводка
        Прежний план был остаться на Windows [^s1]

        ## Хронология

        ## Противоречия

        ## История

        [^s1]: [[{{CardTitle}}]] — «Прежний план был остаться на Windows»
        """;

    private WikiIngestService Sut(FlagCapturingLlm llm, Project? project) =>
        new(llm, new NoSpheres(), _apply, _config, (TimeProvider?)null, (WikiJudgeSweep?)null,
            new TestProjects(project));

    // --- тесты проброса признака ---

    [Fact]
    public async Task IngestAsync_ЛокальныйПроект_ФлагДоезжаетДоВызоваМодели()
    {
        var llm = new FlagCapturingLlm();
        var res = await Sut(llm, LocalProject()).IngestAsync(User, Req());

        res.Outcome.Should().Be(WikiIngestService.OutcomeApplied, res.Reason);
        llm.LocalProjects.Should().NotBeEmpty("разбор звал модель хотя бы раз");
        llm.LocalProjects.Should().OnlyContain(f => f, "признак локального проекта — в каждом вызове");
    }

    [Fact]
    public async Task IngestAsync_СерверныйПроект_ПоведениеКакПрежде()
    {
        var llm = new FlagCapturingLlm();
        var res = await Sut(llm, ServerProject()).IngestAsync(User, Req());

        res.Outcome.Should().Be(WikiIngestService.OutcomeApplied, res.Reason);
        llm.LocalProjects.Should().OnlyContain(f => !f, "без признака — false в каждом вызове");
    }

    // --- фейк раннера: фиксирует localProject каждого вызова, отвечает планом append ---

    private sealed class FlagCapturingLlm : ICheapTextRunner
    {
        public List<bool> LocalProjects { get; } = [];

        public bool UsesLocal(string actionKey) => false; // облачная ветка CallModelAsync
        public bool HasFreeRoute(string actionKey) => true;
        public bool HasRoute(string actionKey) => true;
        public string DescribeRoute(string actionKey, string? fallbackModel) => "fake";

        private OneShotResult Plan() =>
            new(SynthJson, new OneShotUsage(10, 0, 0, 5, 0.0, "fake"), 1);

        public Task<string> RunAsync(string actionKey, string prompt, string? fallbackModel = null,
            string? ownerId = null, object? jsonFormat = null, CancellationToken ct = default) =>
            RunAsync(actionKey, prompt, fallbackModel, ownerId, jsonFormat, false, ct);

        public Task<string> RunAsync(string actionKey, string prompt, string? fallbackModel,
            string? ownerId, object? jsonFormat, bool localProject, CancellationToken ct)
        {
            LocalProjects.Add(localProject);
            return Task.FromResult(SynthJson);
        }

        public Task<string?> RunLocalOrChosenAsync(string actionKey, string prompt, string? ownerId = null,
            object? jsonFormat = null, CancellationToken ct = default) =>
            RunLocalOrChosenAsync(actionKey, prompt, ownerId, jsonFormat, false, ct);

        public Task<string?> RunLocalOrChosenAsync(string actionKey, string prompt, string? ownerId,
            object? jsonFormat, bool localProject, CancellationToken ct)
        {
            LocalProjects.Add(localProject);
            return Task.FromResult<string?>(SynthJson);
        }

        public Task<OneShotResult> RunDetailedAsync(string actionKey, string prompt,
            string? fallbackModel = null, string? ownerId = null, TimeSpan? timeout = null,
            int? maxTokens = null, object? jsonFormat = null, CancellationToken ct = default) =>
            RunDetailedAsync(actionKey, prompt, fallbackModel, ownerId, timeout, maxTokens, jsonFormat, false, ct);

        public Task<OneShotResult> RunDetailedAsync(string actionKey, string prompt,
            string? fallbackModel, string? ownerId, TimeSpan? timeout, int? maxTokens,
            object? jsonFormat, bool localProject, CancellationToken ct)
        {
            LocalProjects.Add(localProject);
            return Task.FromResult(Plan());
        }

        public Task<OneShotResult?> RunLocalOrChosenDetailedAsync(string actionKey, string prompt,
            string? ownerId = null, object? jsonFormat = null, bool localProject = false, CancellationToken ct = default)
        {
            LocalProjects.Add(localProject);
            return Task.FromResult<OneShotResult?>(Plan());
        }
    }

    private sealed class WikiFlagOn : ClaudeHomeServer.Services.Composition.IFeatureFlagGate
    {
        public bool IsEnabled(string userId, string key) => key == ClaudeHomeServer.Models.FeatureFlagKeys.LlmWiki;
    }

    private sealed class NoSpheres : ISphereDirectory
    {
        public string? SphereOf(string ownerId, string projectId) => null;
        public IReadOnlyList<string> ProjectsOf(string ownerId, string sphereId) => [];
        public bool Enabled(string ownerId) => false;
        public string? SphereName(string ownerId, string sphereId) => null;
        public string? CharterOf(string ownerId, string sphereId) => null;
    }
}
