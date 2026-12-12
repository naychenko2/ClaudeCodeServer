using ClaudeHomeServer.Services.Llm;
using ClaudeHomeServer.Tests.Helpers;
using FluentAssertions;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;

namespace ClaudeHomeServer.Tests.Services;

// B5 (фича «Запрещённые провайдеры в локальных проектах»): обход запрета фоновыми
// one-shot-вызовами. При признаке локального проекта шаг цепочки CheapTextRunner с моделью
// запрещённого провайдера (LlmProviderConfig.HiddenInLocalProjects, предикат B1)
// пропускается так же, как недоступный — вызов уходит дальше по маршруту (локаль → claude);
// без признака поведение прежнее. OneShotClaudeRunner.DegradeHiddenProviderModel — та же
// деградация в дефолт CLI на границе прямого вызова раннера (persona_ask).
public class CheapTextRunnerLocalProjectTests
{
    private const string HiddenModel = "glm-5.2";
    private const string PlainModel = "other-model";

    private static IConfiguration Config(Dictionary<string, string?> d)
    {
        var dir = Path.Combine(Path.GetTempPath(), "cc-tests", Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);
        d["DataPath"] = Path.Combine(dir, "projects.json");
        return TestConfig.Build(d);
    }

    // Конфиг с двумя CLI-провайдерами: glm — запрещён в локальных проектах, other — как у всех.
    // Флаг заводится через реальную привязку секции LlmProviders:<key> (образец B1-тестов).
    private static IConfiguration ConfigWithProviders() => Config(new()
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
    });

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
            return Task.FromResult($"CLAUDE[{model}]:{prompt}");
        }
        public Task<OneShotResult> RunDetailedAsync(string prompt, string? model = null,
            TimeSpan? timeout = null, CancellationToken ct = default, string? ownerId = null,
            string? effort = null, string? label = null)
        {
            Models.Add(model);
            return Task.FromResult(new OneShotResult($"CLAUDE[{model}]:{prompt}", null, 0));
        }
    }

    // Маршрут места action = заданная модель (Kind=Model через админский оверрайд).
    private static (CheapTextRunner Runner, RecordingOneShot OneShot, LocalActionOverridesStore Store)
        Stand(string routeModel)
    {
        var config = ConfigWithProviders();
        var registry = new LlmProviderRegistry(config);
        var store = new LocalActionOverridesStore(config, NullLogger<LocalActionOverridesStore>.Instance);
        store.Set(LocalActionCatalog.ChatTitle, routeModel);
        var ollama = new OllamaClient(new NullHttpFactory(), config, NullLogger<OllamaClient>.Instance);
        var cloud = new CloudCheapClient(new NullHttpFactory(), config, registry,
            NullLogger<CloudCheapClient>.Instance);
        var router = new LocalActionRouter(ollama, store, config, NullLogger<LocalActionRouter>.Instance);
        var oneShot = new RecordingOneShot();
        var availability = new LlmProviderAvailability(registry, new ClaudeSubscriptionPool(config), config);
        var runner = new CheapTextRunner(router, ollama, cloud, oneShot,
            NullLogger<CheapTextRunner>.Instance, providers: registry, availability: availability);
        return (runner, oneShot, store);
    }

    [Fact]
    public async Task RunAsync_ЛокальныйПроект_ЗапрещённыйПровайдерПропускается()
    {
        var (runner, oneShot, _) = Stand(HiddenModel);

        var text = await runner.RunAsync(LocalActionCatalog.ChatTitle, "привет", null, null, null,
            localProject: true, CancellationToken.None);

        // Запрещённая модель не достигла ни одного вызова — шаг 1 пропущен
        oneShot.Models.Should().NotContain(HiddenModel);
        // Вызов дошёл дальше по маршруту (claude-шаг с дефолтной моделью)
        text.Should().NotBeNullOrWhiteSpace();
    }

    [Fact]
    public async Task RunAsync_БезПризнака_ПоведениеПрежнее()
    {
        var (runner, oneShot, _) = Stand(HiddenModel);

        var text = await runner.RunAsync(LocalActionCatalog.ChatTitle, "привет");

        // Без признака (серверный проект, дефолт) шаг идёт как раньше — на модель провайдера
        oneShot.Models.Should().Contain(HiddenModel);
        text.Should().Contain(HiddenModel);
    }

    [Fact]
    public async Task RunAsync_ЛокальныйПроект_ОбычныйПровайдерНеПропускается()
    {
        var (runner, oneShot, _) = Stand(PlainModel);

        await runner.RunAsync(LocalActionCatalog.ChatTitle, "привет", null, null, null,
            localProject: true, CancellationToken.None);

        // Флаг запрещает только HiddenInLocalProjects: провайдер без флага в том же
        // локальном проекте ходит как прежде
        oneShot.Models.Should().Contain(PlainModel);
    }

    [Fact]
    public async Task RunDetailedAsync_ЛокальныйПроект_ЗапрещённыйПровайдерПропускается()
    {
        var (runner, oneShot, _) = Stand(HiddenModel);

        var result = await runner.RunDetailedAsync(LocalActionCatalog.ChatTitle, "привет", null, null,
            null, null, null, localProject: true, CancellationToken.None);

        oneShot.Models.Should().NotContain(HiddenModel);
        result.Text.Should().NotBeNullOrWhiteSpace();
    }

    [Fact]
    public async Task RunLocalOrChosenAsync_ЛокальныйПроект_ЗапрещённыйПровайдерПропускается()
    {
        var (runner, oneShot, _) = Stand(HiddenModel);

        var text = await runner.RunLocalOrChosenAsync(LocalActionCatalog.ChatTitle, "привет", null, null,
            localProject: true, CancellationToken.None);

        oneShot.Models.Should().NotContain(HiddenModel);
        // Маршрут Kind=Model — «явный выбор модели», цепочка полная: после пропуска шага 1
        // вызов доходит до claude-шага с дефолтной моделью (запрещённой там нет)
        text.Should().NotBeNull();
    }

    // --- OneShotClaudeRunner: деградация модели запрещённого провайдера (прямой вызов, persona_ask) ---

    private static OneShotClaudeRunner MkRunner(bool hidden)
    {
        var dict = new Dictionary<string, string?>
        {
            ["LlmProviders:glm:DisplayName"] = "GLM",
            ["LlmProviders:glm:ApiKey"] = "glm-key",
            ["LlmProviders:glm:AnthropicBaseUrl"] = "https://glm.example.com/anthropic",
            ["LlmProviders:glm:Models:0:Id"] = HiddenModel,
        };
        if (hidden) dict["LlmProviders:glm:HiddenInLocalProjects"] = "true";
        var config = TestConfig.Build(dict);
        return new OneShotClaudeRunner(new LlmProviderRegistry(config), TestLauncherFactory.Instance, config);
    }

    [Fact]
    public void DegradeHiddenProviderModel_ЛокальныйПроектИФлагTrue_ДеградируетВДефолтCli()
    {
        MkRunner(hidden: true).DegradeHiddenProviderModel(HiddenModel, localProject: true)
            .Should().BeNull();
    }

    [Fact]
    public void DegradeHiddenProviderModel_СерверныйПроектИлиБезФлага_ИдётКакЕсть()
    {
        // Серверный проект (признак false) и провайдер без флага — модель не деградирует
        MkRunner(hidden: true).DegradeHiddenProviderModel(HiddenModel, localProject: false)
            .Should().Be(HiddenModel);
        MkRunner(hidden: false).DegradeHiddenProviderModel(HiddenModel, localProject: true)
            .Should().Be(HiddenModel);
        // Родная модель Claude в локальном проекте не деградирует
        MkRunner(hidden: true).DegradeHiddenProviderModel("haiku", localProject: true)
            .Should().Be("haiku");
    }
}