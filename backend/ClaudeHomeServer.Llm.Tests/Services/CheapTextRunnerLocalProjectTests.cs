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

    private static IConfiguration ConfigWithProviders() => Config(ProviderConfigDict());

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

    // --- ревью B5: direct-ветка шага 1 и страховка движка ---

    // Облако со счётчиком запросов: «0 вызовов» доказуемо, а не «ответ пустой»
    // (образец — CheapTextRunnerLocalEngineTests).
    private sealed class CountingHttpFactory : IHttpClientFactory
    {
        public int Requests;
        public HttpClient CreateClient(string name) => new(new CountingHandler(this));
    }

    private sealed class CountingHandler(CountingHttpFactory owner) : HttpMessageHandler
    {
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
        {
            owner.Requests++;
            return Task.FromResult(new HttpResponseMessage(System.Net.HttpStatusCode.OK)
            { Content = new StringContent("{}") });
        }
    }

    // Движок, привязанный к chat-title через Actions и НЕ отвечающий (null): страховка
    // direct:<model> — единственный облачный шаг цепочки, по нему и считаем.
    private sealed class NullEngineClient : ILocalLlmClient
    {
        public bool Enabled => true;
        public string BaseUrl => "http://engine";
        public string Model => "gemma-4-26b-a4b";
        public string TextModel => "gemma-4-26b-a4b";
        public string ProviderKey => LocalLlmOptions.LlamaServer;

        public Task<string?> ChatJsonAsync(string systemPrompt, string userPrompt, object jsonFormat,
            CancellationToken ct = default, string? model = null, int? timeoutMs = null, int? numPredict = null,
            int? numCtx = null, string? ownerId = null, string? label = null)
            => Task.FromResult<string?>(null);

        public Task<string?> GenerateTextAsync(string prompt, string? model, TimeSpan timeout, int numPredict,
            int numCtx, string? ownerId = null, string? label = null, CancellationToken ct = default)
            => Task.FromResult<string?>(null);

        public Task<ChatTurnResult> ChatTurnAsync(IReadOnlyList<ChatMsg> messages, string? model, TimeSpan timeout,
            int numPredict, int numCtx, string? ownerId, Func<string, Task>? onDelta = null,
            CancellationToken ct = default)
            => Task.FromResult(new ChatTurnResult(null, null));

        public Task WarmUpAsync(string? model, CancellationToken ct = default) => Task.CompletedTask;
    }

    // NamedEngines-стенд: движок с direct-страховкой на заданную модель.
    private static NamedLocalEngines Engines(ILocalLlmClient client, string? fallback) =>
        new([new LocalEngine(
            new LocalEngineSpec(Engine, ReadyUrl: "http://arbiter/ready", StateUrl: null,
                FallbackRoute: fallback, NumCtx: 32_768,
                Actions: new HashSet<string>([LocalActionCatalog.ChatTitle], StringComparer.OrdinalIgnoreCase)),
            client, _ => Task.FromResult(true))]);

    private const string Engine = "gemma";

    // Стенд direct-ветки шага 1: маршрут места — direct:<model>, HTTP-источник для модели
    // настроен — вызов считается. Отличия от Stand: счётная HTTP-фабрика + ApiBaseUrl у
    // провайдеров (Source.Configured иначе false — HTTP-вызова не будет вовсе).
    private static (CheapTextRunner Runner, RecordingOneShot OneShot, CountingHttpFactory Http)
        DirectStand(string routeModel)
    {
        var config = Config(new Dictionary<string, string?>(ProviderConfigDict())
        {
            ["LlmProviders:glm:ApiBaseUrl"] = "https://glm.example.com/v1",
            ["LlmProviders:other:ApiBaseUrl"] = "https://other.example.com/v1",
            ["CheapHttpSources:glm:Provider"] = "glm",
            ["CheapHttpSources:glm:Models:0:Id"] = HiddenModel,
            ["CheapHttpSources:other:Provider"] = "other",
            ["CheapHttpSources:other:Models:0:Id"] = PlainModel,
        });
        var http = new CountingHttpFactory();
        var registry = new LlmProviderRegistry(config);
        var store = new LocalActionOverridesStore(config, NullLogger<LocalActionOverridesStore>.Instance);
        store.Set(LocalActionCatalog.ChatTitle, routeModel);
        var ollama = new OllamaClient(http, config, NullLogger<OllamaClient>.Instance);
        var cloud = new CloudCheapClient(http, config, registry, NullLogger<CloudCheapClient>.Instance);
        var router = new LocalActionRouter(ollama, store, config, NullLogger<LocalActionRouter>.Instance);
        var oneShot = new RecordingOneShot();
        var availability = new LlmProviderAvailability(registry, new ClaudeSubscriptionPool(config), config);
        var runner = new CheapTextRunner(router, ollama, cloud, oneShot,
            NullLogger<CheapTextRunner>.Instance, providers: registry, availability: availability);
        return (runner, oneShot, http);
    }

    // Стенд страховки движка: движок привязан к chat-title (Actions), не отвечает —
    // страховка direct:<model> — единственный облачный шаг.
    private static (CheapTextRunner Runner, RecordingOneShot OneShot, CountingHttpFactory Http)
        EngineStand(string fallbackModel)
    {
        var config = Config(new Dictionary<string, string?>(ProviderConfigDict())
        {
            ["LlmProviders:glm:ApiBaseUrl"] = "https://glm.example.com/v1",
            ["LlmProviders:other:ApiBaseUrl"] = "https://other.example.com/v1",
            ["CheapHttpSources:glm:Provider"] = "glm",
            ["CheapHttpSources:glm:Models:0:Id"] = HiddenModel,
            ["CheapHttpSources:other:Provider"] = "other",
            ["CheapHttpSources:other:Models:0:Id"] = PlainModel,
        });
        var http = new CountingHttpFactory();
        var registry = new LlmProviderRegistry(config);
        var store = new LocalActionOverridesStore(config, NullLogger<LocalActionOverridesStore>.Instance);
        var ollama = new OllamaClient(http, config, NullLogger<OllamaClient>.Instance);
        var engines = Engines(new NullEngineClient(), fallback: $"direct:{fallbackModel}");
        var router = new LocalActionRouter(ollama, store, config, NullLogger<LocalActionRouter>.Instance,
            engines: engines);
        var cloud = new CloudCheapClient(http, config, registry, NullLogger<CloudCheapClient>.Instance);
        var oneShot = new RecordingOneShot();
        var availability = new LlmProviderAvailability(registry, new ClaudeSubscriptionPool(config), config);
        var runner = new CheapTextRunner(router, ollama, cloud, oneShot,
            NullLogger<CheapTextRunner>.Instance, providers: registry, availability: availability,
            namedEngines: engines);
        return (runner, oneShot, http);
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

    // --- ревью B5: direct-ветка шага 1 и страховка движка — тесты ---

    [Fact]
    public async Task RunAsync_ЛокальныйПроект_DirectЗапрещённогоНеЗовётся()
    {
        var (runner, oneShot, http) = DirectStand($"direct:{HiddenModel}");

        var text = await runner.RunAsync(LocalActionCatalog.ChatTitle, "привет", null, null, null,
            localProject: true, CancellationToken.None);

        // direct:модель запрещённого провайдера не делает HTTP-вызова (ревью B5, п.1)
        http.Requests.Should().Be(0);
        // и не достигает claude-шага как модель провайдера
        oneShot.Models.Should().NotContain(HiddenModel);
        text.Should().NotBeNullOrWhiteSpace();
    }

    [Fact]
    public async Task RunAsync_СерверныйПроект_DirectИдётКакРаньше()
    {
        var (runner, _, http) = DirectStand($"direct:{HiddenModel}");

        var text = await runner.RunAsync(LocalActionCatalog.ChatTitle, "привет", null, null, null,
            localProject: false, CancellationToken.None);

        // Серверный проект (без признака) — direct-ветка шага 1 идёт как раньше: HTTP-вызов есть.
        // Один вызов — «0 вызовов» в запретных тестах не вакуумный.
        http.Requests.Should().Be(1);
        text.Should().NotBeNullOrWhiteSpace();
    }

    [Fact]
    public async Task RunDetailedAsync_ЛокальныйПроект_DirectЗапрещённогоНеЗовётся()
    {
        var (runner, oneShot, http) = DirectStand($"direct:{HiddenModel}");

        var result = await runner.RunDetailedAsync(LocalActionCatalog.ChatTitle, "привет", null, null,
            null, null, null, localProject: true, CancellationToken.None);

        // direct:модель запрещённого провайдера не делает HTTP-вызова и в detailed-цепочке
        // (ревью B5, п.1)
        http.Requests.Should().Be(0);
        oneShot.Models.Should().NotContain(HiddenModel);
        result.Text.Should().NotBeNullOrWhiteSpace();
    }

    [Fact]
    public async Task RunDetailedAsync_СерверныйПроект_DirectИдётКакРаньше()
    {
        var (runner, _, http) = DirectStand($"direct:{HiddenModel}");

        var result = await runner.RunDetailedAsync(LocalActionCatalog.ChatTitle, "привет", null, null,
            null, null, null, localProject: false, CancellationToken.None);

        http.Requests.Should().Be(1);
        result.Text.Should().NotBeNullOrWhiteSpace();
    }

    [Fact]
    public async Task RunAsync_ЛокальныйПроект_СтраховкаДвижкаНаЗапрещённомНеЗовётся()
    {
        var (runner, _, http) = EngineStand(HiddenModel);

        var text = await runner.RunAsync(LocalActionCatalog.ChatTitle, "привет", null, null, null,
            localProject: true, CancellationToken.None);

        // Движок не отвечает → страховка direct:<запрещённая модель>; в локальном проекте
        // она пропускается — HTTP-вызова нет (ревью B5, п.2)
        http.Requests.Should().Be(0);
        text.Should().NotBeNullOrWhiteSpace();
    }

    [Fact]
    public async Task RunAsync_СерверныйПроект_СтраховкаЗапрещённогоИдётКакРаньше()
    {
        var (runner, _, http) = EngineStand(HiddenModel);

        var text = await runner.RunAsync(LocalActionCatalog.ChatTitle, "привет", null, null, null,
            localProject: false, CancellationToken.None);

        // Серверный проект — страховка идёт как раньше: HTTP-вызов есть (контроль счётчика)
        http.Requests.Should().Be(1);
        text.Should().NotBeNullOrWhiteSpace();
    }

    [Fact]
    public async Task RunDetailedAsync_ЛокальныйПроект_СтраховкаДвижкаНаЗапрещённомНеЗовётся()
    {
        var (runner, _, http) = EngineStand(HiddenModel);

        var result = await runner.RunDetailedAsync(LocalActionCatalog.ChatTitle, "привет", null, null,
            null, null, null, localProject: true, CancellationToken.None);

        // Движок не отвечает → страховка direct:<запрещённая модель>; в локальном проекте
        // она пропускается и в detailed-цепочке — раньше localProject тут не учитывался вовсе
        http.Requests.Should().Be(0);
        result.Text.Should().NotBeNullOrWhiteSpace();
    }

    [Fact]
    public async Task RunDetailedAsync_СерверныйПроект_СтраховкаЗапрещённогоИдётКакРаньше()
    {
        var (runner, _, http) = EngineStand(HiddenModel);

        var result = await runner.RunDetailedAsync(LocalActionCatalog.ChatTitle, "привет", null, null,
            null, null, null, localProject: false, CancellationToken.None);

        http.Requests.Should().Be(1);
        result.Text.Should().NotBeNullOrWhiteSpace();
    }

    [Fact]
    public async Task RunAsync_ЛокальныйПроект_СтраховкаНаРазрешённогоПровайдераИдёт()
    {
        var (runner, _, http) = EngineStand(PlainModel);

        var text = await runner.RunAsync(LocalActionCatalog.ChatTitle, "привет", null, null, null,
            localProject: true, CancellationToken.None);

        // Провайдер страховки без флага HiddenInLocalProjects ходит в локальном проекте
        // как прежде (регресс-контроль запрета)
        http.Requests.Should().Be(1);
        text.Should().NotBeNullOrWhiteSpace();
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