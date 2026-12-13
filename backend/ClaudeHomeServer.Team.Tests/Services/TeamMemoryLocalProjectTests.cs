using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.Llm;
using ClaudeHomeServer.Services.Memory;
using FluentAssertions;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;
using Moq;

namespace ClaudeHomeServer.Tests.Services;

// B5 (фича «Запрещённые провайдеры в локальных проектах»): путь 1 хвостов финала —
// сжатие авто-записи командной памяти. Фасад TeamMemoryService вычисляет признак
// локального проекта по скоупу записи (ProjectCapabilities.IsDeviceBound) и передаёт
// его в полку, полка — в раннер: шаг места «Сжатие авто-записи» на модели запрещённого
// провайдера не вызывается. Стенд — по образцу TeamPlanningServiceLocalProjectTests:
// реальный CheapTextRunner, оверрайд места «team-memory-compress» на модель запрещённого
// провайдера; RecordingOneShot записывает модель каждого вызова — по ней видно, достиг
// ли шаг запрещённого провайдера. Маршрут места по умолчанию — локаль (DefaultLocal),
// поэтому после пропуска запрещённого шага цепочка без облака: сжатие вернёт несжатый
// текст (полка жива), модель не звалась.
public class TeamMemoryLocalProjectTests : IDisposable
{
    private const string HiddenModel = "glm-5.2";
    private const string PlainModel = "other-model";
    private const string OwnerId = "user-1";
    private const string ProjectId = "project-1";

    private readonly string _tempDir;

    public TeamMemoryLocalProjectTests()
    {
        _tempDir = Path.Combine(Path.GetTempPath(), "teammem_local_" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(_tempDir);
    }

    public void Dispose()
    {
        if (Directory.Exists(_tempDir)) Directory.Delete(_tempDir, recursive: true);
    }

    // Конфиг с двумя CLI-провайдерами (образец TeamPlanningServiceLocalProjectTests):
    // glm — запрещён в локальных проектах, other — как у всех.
    private static Dictionary<string, string?> ProviderConfigDict() => new()
    {
        ["LlmProviders:glm:DisplayName"] = "GLM",
        ["LlmProviders:glm:ApiKey"] = "glm-key",
        ["LlmProviders:glm:AnthropicBaseUrl"] = "https://glm.example.com/anthropic",
        ["LlmProviders:glm:HiddenInLocalProjects"] = "true",
        ["LlmProviders:glm:Models:0:Id"] = HiddenModel,
        ["LlmProviders:other:DisplayName"] = "Other",
        ["LlmProviders:other:ApiKey"] = "other-key",
        ["LlmProviders:other:AnthropicBaseUrl"] = "https://other.example.com/anthropic",
        ["LlmProviders:other:Models:0:Id"] = PlainModel,
    };

    private static IConfiguration ConfigWithProviders()
    {
        var dir = Path.Combine(Path.GetTempPath(), "cc-tests", Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);
        var d = ProviderConfigDict();
        d["DataPath"] = Path.Combine(dir, "projects.json");
        return new ConfigurationBuilder().AddInMemoryCollection(d).Build();
    }

    private sealed class NullHttpFactory : IHttpClientFactory
    {
        public HttpClient CreateClient(string name) => new();
    }

    // Фейк one-shot-раннера: записывает модель каждого вызова — по ней видно, достиг
    // ли шаг запрещённого провайдера. Сжатие не парсит ответ: на все модели отвечает
    // коротким текстом.
    private sealed class RecordingOneShot : IOneShotRunner
    {
        public List<string?> Models { get; } = [];

        public string? NormalizeModel(string? model) => model;

        public Task<string> RunAsync(string prompt, string? model = null, TimeSpan? timeout = null,
            CancellationToken ct = default, string? ownerId = null, string? effort = null, string? label = null)
        {
            Models.Add(model);
            return Task.FromResult("короткий текст");
        }

        public Task<OneShotResult> RunDetailedAsync(string prompt, string? model = null,
            TimeSpan? timeout = null, CancellationToken ct = default, string? ownerId = null,
            string? effort = null, string? label = null)
        {
            Models.Add(model);
            return Task.FromResult(new OneShotResult("короткий текст", null, 0));
        }
    }

    // Проект через шов IProjectManager: GetById возвращает его для любого id.
    private static IProjectManager ProjectsOf(Project? project)
    {
        var mock = new Mock<IProjectManager>();
        mock.Setup(m => m.GetById(It.IsAny<string>())).Returns(project);
        return mock.Object;
    }

    private static Project LocalProject() => new() { DeviceId = "device-1" };

    private static Project ServerProject() => new() { DeviceId = null };

    // Стенд: реальный CheapTextRunner, оверрайд места «Сжатие авто-записи» на модель
    // запрещённого провайдера. routeModel null — оверрайд не ставим (не нужен в тестах).
    private (TeamMemoryService Memory, RecordingOneShot OneShot) Stand(string? routeModel, Project? project)
    {
        var config = ConfigWithProviders();
        var registry = new LlmProviderRegistry(config);
        var store = new LocalActionOverridesStore(config, NullLogger<LocalActionOverridesStore>.Instance);
        if (routeModel is not null) store.Set(LocalActionCatalog.TeamMemoryCompress, routeModel);
        var ollama = new OllamaClient(new NullHttpFactory(), config, NullLogger<OllamaClient>.Instance);
        var cloud = new CloudCheapClient(new NullHttpFactory(), config, registry,
            NullLogger<CloudCheapClient>.Instance);
        var router = new LocalActionRouter(ollama, store, config, NullLogger<LocalActionRouter>.Instance);
        var oneShot = new RecordingOneShot();
        var availability = new LlmProviderAvailability(registry, new ClaudeSubscriptionPool(config), config);
        var cheap = new CheapTextRunner(router, ollama, cloud, oneShot,
            NullLogger<CheapTextRunner>.Instance, providers: registry, availability: availability);
        var memory = new TeamMemoryService(config, projects: ProjectsOf(project), cheap: cheap);
        return (memory, oneShot);
    }

    // --- маршрут места «Сжатие авто-записи» на запрещённой модели ---

    // Длинный авто-текст (>700 симв. — AutoCompressThreshold) с source AutoTurn:
    // полка зовёт сжатие, фасад передаёт признак локального проекта, шаг запрещённого
    // провайдера пропускается — модель не ушла ни в один вызов, запись сохранилась.
    [Fact]
    public async Task AddAsync_ЛокальныйПроект_ЗапрещённыйМаршрутНеВызывается()
    {
        var (memory, oneShot) = Stand(HiddenModel, LocalProject());
        var longText = new string('х', 800) + " — факт для сжатия";

        var entry = await memory.AddAsync(OwnerId, ProjectId, longText, source: TeamMemorySource.AutoTurn);

        oneShot.Models.Should().NotContain(HiddenModel);
        entry.Text.Should().NotBeNullOrWhiteSpace("полка жива: запись сохранилась после пропуска шага");
    }

    [Fact]
    public async Task AddAsync_СерверныйПроект_МаршрутИдётКакРаньше()
    {
        var (memory, oneShot) = Stand(HiddenModel, ServerProject());
        var longText = new string('х', 800) + " — факт для сжатия";

        await memory.AddAsync(OwnerId, ProjectId, longText, source: TeamMemorySource.AutoTurn);

        // Без признака (серверный проект) шаг маршрута идёт как раньше — модель вызвана
        oneShot.Models.Should().Contain(HiddenModel);
    }

    // --- регресс-контроль запрета ---

    // Флаг запрещает только HiddenInLocalProjects: провайдер без флага в том же
    // локальном проекте ходит как прежде.
    [Fact]
    public async Task AddAsync_ЛокальныйПроект_РазрешённыйПровайдерИдётКакРаньше()
    {
        var (memory, oneShot) = Stand(PlainModel, LocalProject());
        var longText = new string('х', 800) + " — факт для сжатия";

        await memory.AddAsync(OwnerId, ProjectId, longText, source: TeamMemorySource.AutoTurn);

        oneShot.Models.Should().Contain(PlainModel);
    }
}
