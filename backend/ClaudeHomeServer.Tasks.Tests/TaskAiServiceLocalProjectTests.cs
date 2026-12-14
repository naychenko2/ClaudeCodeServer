using System.Net.Http;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.Llm;
using ClaudeHomeServer.Services.Tasks;
using FluentAssertions;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;
using Moq;

namespace ClaudeHomeServer.Tests.Services;

// B5 (фича «Запрещённые провайдеры в локальных проектах»): путь 4 хвостов финала —
// нормализация заголовка задачи. TaskAiService вычисляет признак локального проекта по
// projectId (ProjectCapabilities.IsDeviceBound) и передаёт его в раннер: шаг места
// «task-normalize-title» на модели запрещённого провайдера не вызывается. Стенд — по
// образцу TeamPlanningServiceLocalProjectTests: реальный CheapTextRunner, оверрайд места
// на модель запрещённого провайдера; RecordingOneShot записывает модель каждого вызова.
public class TaskAiServiceLocalProjectTests
{
    private const string HiddenModel = "glm-5.2";
    private const string PlainModel = "other-model";
    private const string OwnerId = "user-1";
    private const string ProjectId = "project-1";

    // Конфиг с двумя CLI-провайдерами: glm — запрещён в локальных проектах, other — как у всех.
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
    // ли шаг запрещённого провайдера.
    private sealed class RecordingOneShot : IOneShotRunner
    {
        public List<string?> Models { get; } = [];

        public string? NormalizeModel(string? model) => model;

        public Task<string> RunAsync(string prompt, string? model = null, TimeSpan? timeout = null,
            CancellationToken ct = default, string? ownerId = null, string? effort = null, string? label = null)
        {
            Models.Add(model);
            return Task.FromResult("""{"title":"Сделать отчёт","dueHint":null}""");
        }

        public Task<OneShotResult> RunDetailedAsync(string prompt, string? model = null,
            TimeSpan? timeout = null, CancellationToken ct = default, string? ownerId = null,
            string? effort = null, string? label = null)
        {
            Models.Add(model);
            return Task.FromResult(new OneShotResult(
                """{"title":"Сделать отчёт","dueHint":null}""", null, 0));
        }
    }

    // Проектный реестр через Moq: GetById отдаёт проект для любого id.
    private static IProjectManager ProjectsOf(Project? project)
    {
        var mock = new Mock<IProjectManager>();
        mock.Setup(m => m.GetById(It.IsAny<string>())).Returns(project);
        return mock.Object;
    }

    private static Project LocalProject() => new() { DeviceId = "device-1" };

    private static Project ServerProject() => new() { DeviceId = null };

    // Стенд: реальный CheapTextRunner, оверрайд места «Нормализация заголовка» на модель
    // запрещённого провайдера (либо разрешённую — регресс-контроль запрета).
    private (TaskAiService Ai, RecordingOneShot OneShot) Stand(string? routeModel, Project? project)
    {
        var config = ConfigWithProviders();
        var registry = new LlmProviderRegistry(config);
        var store = new LocalActionOverridesStore(config, NullLogger<LocalActionOverridesStore>.Instance);
        if (routeModel is not null) store.Set(LocalActionCatalog.TaskNormalizeTitle, routeModel);
        var ollama = new OllamaClient(new NullHttpFactory(), config, NullLogger<OllamaClient>.Instance);
        var cloud = new CloudCheapClient(new NullHttpFactory(), config, registry,
            NullLogger<CloudCheapClient>.Instance);
        var router = new LocalActionRouter(ollama, store, config, NullLogger<LocalActionRouter>.Instance);
        var oneShot = new RecordingOneShot();
        var availability = new LlmProviderAvailability(registry, new ClaudeSubscriptionPool(config), config);
        var cheap = new CheapTextRunner(router, ollama, cloud, oneShot,
            NullLogger<CheapTextRunner>.Instance, providers: registry, availability: availability);
        var ai = new TaskAiService(ProjectsOf(project), config, cheap);
        return (ai, oneShot);
    }

    [Fact]
    public async Task NormalizeTitleAsync_ЛокальныйПроект_ЗапрещённыйМаршрутНеВызывается()
    {
        var (ai, oneShot) = Stand(HiddenModel, LocalProject());

        var res = await ai.NormalizeTitleAsync(OwnerId, "сделаю отчёт завтра", CancellationToken.None, ProjectId);

        oneShot.Models.Should().NotContain(HiddenModel);
        res.Title.Should().NotBeNullOrWhiteSpace();
    }

    [Fact]
    public async Task NormalizeTitleAsync_СерверныйПроект_МаршрутИдётКакРаньше()
    {
        var (ai, oneShot) = Stand(HiddenModel, ServerProject());

        await ai.NormalizeTitleAsync(OwnerId, "сделаю отчёт завтра", CancellationToken.None, ProjectId);

        // Без признака (серверный проект) шаг маршрута идёт как раньше — модель вызвана
        oneShot.Models.Should().Contain(HiddenModel);
    }
}
