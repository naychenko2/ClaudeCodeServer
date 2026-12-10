using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using System.Text.Json.Nodes;
using ClaudeHomeServer.Tests.Helpers;
using FluentAssertions;

namespace ClaudeHomeServer.Tests.Http;

// L3: presence_penalty по умолчанию в NormalizeBody (ExternalLlmEndpoints.cs) —
// для ОБОИХ протоколов, только если клиент своего значения не задал (клиентский 0
// тоже выбор, не перетирается). Значение — ExternalLlm:LoopGuard:PresencePenalty
// (дефолт 1.5); при LoopGuard:Enabled=false поле не добавляется вовсе
// (проверяется ExternalLlmPresencePenaltyDisabledTests). Тело, доехавшее до движка,
// проверяется по FakeUpstream.Received — как в ExternalLlmThinkingTests.
[Trait("Category", "Host")]
public sealed class ExternalLlmPresencePenaltyTests : IClassFixture<ExternalLlmPresencePenaltyTests.TestHost>
{
    private const string Model = "test-model";
    private const int MaxOutputTokens = 1000;

    private readonly TestHost _host;
    private readonly HttpClient _client;

    public ExternalLlmPresencePenaltyTests(TestHost host)
    {
        _host = host;
        _client = host.CreateClient();
    }

    // c1: Anthropic-тело без presence_penalty → до апстрима доехало
    // presence_penalty=1.5 (дефолт ExternalLlm:LoopGuard:PresencePenalty).
    // Мутация: не добавлять поле → ContainsKey покраснеет.
    [Fact]
    public async Task Anthropic_БезPresencePenalty_ДвижкуЕдетДефолт15()
    {
        _host.Upstream.Reset();
        var (key, _, _) = await IssueKeyAsync("anthropic-дефолт");

        var resp = await _client.SendAsync(FacadeRequest("/ext/llm/v1/messages", key, new
        {
            model = Model,
            messages = Array.Empty<object>(),
        }));
        resp.StatusCode.Should().Be(HttpStatusCode.OK);

        var sent = SentBody();
        sent.ContainsKey("presence_penalty").Should().BeTrue(
            "сторож петли защищён presence_penalty по умолчанию");
        Penalty(sent).Should().Be(1.5,
            "значение из ExternalLlm:LoopGuard:PresencePenalty, дефолт 1.5");
    }

    // c2: OpenAI-тело без presence_penalty → 1.5.
    // Мутация: не добавлять поле в OpenAI-путь → ContainsKey покраснеет.
    [Fact]
    public async Task OpenAi_БезPresencePenalty_ДвижкуЕдетДефолт15()
    {
        _host.Upstream.Reset();
        var (key, _, _) = await IssueKeyAsync("openai-дефолт");

        var resp = await OpenAiAsync(key, new { model = Model, messages = Array.Empty<object>() });
        resp.StatusCode.Should().Be(HttpStatusCode.OK);

        Penalty(SentBody()).Should().Be(1.5);
    }

    // c2: клиентское presence_penalty=0.7 → доехало 0.7, дефолт не наложен.
    // Мутация: перетирать клиентское значение → покраснеет.
    [Fact]
    public async Task OpenAi_Клиентский07_НеПеретирается()
    {
        _host.Upstream.Reset();
        var (key, _, _) = await IssueKeyAsync("openai-клиентский");

        var resp = await OpenAiAsync(key, new
        {
            model = Model,
            messages = Array.Empty<object>(),
            presence_penalty = 0.7,
        });
        resp.StatusCode.Should().Be(HttpStatusCode.OK);

        Penalty(SentBody()).Should().Be(0.7,
            "клиентское значение — его выбор, ContainsKey не трогает поле");
    }

    // c2: клиентский presence_penalty=0 → доехало 0: ноль — тоже выбор, не
    // подменяется дефолтом. Мутация: проверять «значение > 0» вместо ContainsKey
    // → покраснеет.
    [Fact]
    public async Task OpenAi_Клиентский0_НеПеретирается()
    {
        _host.Upstream.Reset();
        var (key, _, _) = await IssueKeyAsync("openai-ноль");

        var resp = await OpenAiAsync(key, new
        {
            model = Model,
            messages = Array.Empty<object>(),
            presence_penalty = 0,
        });
        resp.StatusCode.Should().Be(HttpStatusCode.OK);

        Penalty(SentBody()).Should().Be(0,
            "клиентский 0 — тоже заданное значение, ContainsKey его не перетирает");
    }

    // Anthropic-путь: клиентский presence_penalty=0.3 сохраняется (тот же
    // ContainsKey-порядок, что и у OpenAI — но протокол отдельный).
    [Fact]
    public async Task Anthropic_Клиентский03_НеПеретирается()
    {
        _host.Upstream.Reset();
        var (key, _, _) = await IssueKeyAsync("anthropic-клиентский");

        var resp = await _client.SendAsync(FacadeRequest("/ext/llm/v1/messages", key, new
        {
            model = Model,
            messages = Array.Empty<object>(),
            presence_penalty = 0.3,
        }));
        resp.StatusCode.Should().Be(HttpStatusCode.OK);

        Penalty(SentBody()).Should().Be(0.3);
    }

    // ─── Вспомогательное ─────────────────────────────────────────────────────────────

    private JsonObject SentBody()
    {
        var seen = _host.Upstream.Received.Single();
        return JsonNode.Parse(seen.Body)!.AsObject();
    }

    private static double Penalty(JsonObject sent) =>
        sent["presence_penalty"]!.GetValue<JsonElement>().GetDouble();

    private HttpRequestMessage FacadeRequest(string path, string key, object body)
    {
        var req = new HttpRequestMessage(HttpMethod.Post, path) { Content = JsonContent.Create(body) };
        req.Headers.TryAddWithoutValidation("x-api-key", key);
        return req;
    }

    private Task<HttpResponseMessage> OpenAiAsync(string key, object body) =>
        _client.SendAsync(new HttpRequestMessage(HttpMethod.Post, "/ext/llm/v1/chat/completions")
        {
            Content = JsonContent.Create(body),
            Headers = { { "Authorization", "Bearer " + key } },
        });

    private async Task<(string Key, string Id, string Prefix)> IssueKeyAsync(string name)
    {
        var admin = _host.CreateAuthenticatedClient();
        var resp = await admin.PostAsJsonAsync("/api/admin/external-llm/keys", new
        {
            name,
            allowedModels = new[] { Model },
        });
        resp.StatusCode.Should().Be(HttpStatusCode.OK);
        var body = await resp.Content.ReadFromJsonAsync<JsonElement>();
        return (
            body.GetProperty("key").GetString()!,
            body.GetProperty("record").GetProperty("id").GetString()!,
            body.GetProperty("record").GetProperty("prefix").GetString()!);
    }

    // ─── Хост класса ─────────────────────────────────────────────────────────────────

    public sealed class TestHost : TestWebApplicationFactory
    {
        public ExternalLlmEndpointsTests.FakeUpstream Upstream { get; } = new();

        public TestHost()
        {
            ExtraConfig["ExternalLlm:Enabled"] = "true";
            ExtraConfig["ExternalLlm:Engines:0:Model"] = Model;
            ExtraConfig["ExternalLlm:Engines:0:UpstreamBaseUrl"] = Upstream.BaseUrl;
            ExtraConfig["ExternalLlm:Engines:0:MaxOutputTokens"] =
                MaxOutputTokens.ToString(System.Globalization.CultureInfo.InvariantCulture);
            ExtraConfig["ExternalLlm:MaxBodyBytes"] = (1 << 20).ToString(System.Globalization.CultureInfo.InvariantCulture);
            // LoopGuard не настраиваем: Enabled=true и PresencePenalty=1.5 — дефолты
            // опций, тест доказывает именно дефолтное значение.
            // Свой BusyKey: LocalEngineBusyTracker.Instance — синглтон на процесс,
            // без изоляции параллельные классы-хосты делят счётчик (см. образец
            // ExternalLlmThinkingTests).
            ExtraConfig["ExternalLlm:Engines:0:BusyKey"] = "ext-llm-presence-penalty-tests";
        }
    }
}

// c3: ExternalLlm:LoopGuard:Enabled=false → поля presence_penalty нет ни в
// Anthropic-, ни в OpenAI-теле.
[Trait("Category", "Host")]
public sealed class ExternalLlmPresencePenaltyDisabledTests : IClassFixture<ExternalLlmPresencePenaltyDisabledTests.DisabledHost>
{
    private const string Model = "test-model";

    private readonly DisabledHost _host;
    private readonly HttpClient _client;

    public ExternalLlmPresencePenaltyDisabledTests(DisabledHost host)
    {
        _host = host;
        _client = host.CreateClient();
    }

    // Мутация: убрать проверку loopGuard.Enabled → ContainsKey покраснеет.
    [Fact]
    public async Task ВыключенныйLoopGuard_Anthropic_ПоляНет()
    {
        _host.Upstream.Reset();
        var (key, _, _) = await IssueKeyAsync("выключен-anthropic");

        var resp = await _client.SendAsync(new HttpRequestMessage(HttpMethod.Post, "/ext/llm/v1/messages")
        {
            Content = JsonContent.Create(new { model = Model, messages = Array.Empty<object>() }),
            Headers = { { "x-api-key", key } },
        });
        resp.StatusCode.Should().Be(HttpStatusCode.OK);

        var sent = JsonNode.Parse(_host.Upstream.Received.Single().Body)!.AsObject();
        sent.ContainsKey("presence_penalty").Should().BeFalse(
            "при LoopGuard:Enabled=false поле не добавляется вовсе");
    }

    [Fact]
    public async Task ВыключенныйLoopGuard_OpenAi_ПоляНет()
    {
        _host.Upstream.Reset();
        var (key, _, _) = await IssueKeyAsync("выключен-openai");

        var resp = await _client.SendAsync(new HttpRequestMessage(HttpMethod.Post, "/ext/llm/v1/chat/completions")
        {
            Content = JsonContent.Create(new { model = Model, messages = Array.Empty<object>() }),
            Headers = { { "Authorization", "Bearer " + key } },
        });
        resp.StatusCode.Should().Be(HttpStatusCode.OK);

        var sent = JsonNode.Parse(_host.Upstream.Received.Single().Body)!.AsObject();
        sent.ContainsKey("presence_penalty").Should().BeFalse();
    }

    // ─── Вспомогательное (образец ExternalLlmPresencePenaltyTests) ───────────────────

    private async Task<(string Key, string Id, string Prefix)> IssueKeyAsync(string name)
    {
        var admin = _host.CreateAuthenticatedClient();
        var resp = await admin.PostAsJsonAsync("/api/admin/external-llm/keys", new
        {
            name,
            allowedModels = new[] { Model },
        });
        resp.StatusCode.Should().Be(HttpStatusCode.OK);
        var body = await resp.Content.ReadFromJsonAsync<JsonElement>();
        return (
            body.GetProperty("key").GetString()!,
            body.GetProperty("record").GetProperty("id").GetString()!,
            body.GetProperty("record").GetProperty("prefix").GetString()!);
    }

    public sealed class DisabledHost : TestWebApplicationFactory
    {
        public ExternalLlmEndpointsTests.FakeUpstream Upstream { get; } = new();

        public DisabledHost()
        {
            ExtraConfig["ExternalLlm:Enabled"] = "true";
            ExtraConfig["ExternalLlm:Engines:0:Model"] = Model;
            ExtraConfig["ExternalLlm:Engines:0:UpstreamBaseUrl"] = Upstream.BaseUrl;
            ExtraConfig["ExternalLlm:Engines:0:MaxOutputTokens"] = "1000";
            ExtraConfig["ExternalLlm:MaxBodyBytes"] = (1 << 20).ToString(System.Globalization.CultureInfo.InvariantCulture);
            ExtraConfig["ExternalLlm:LoopGuard:Enabled"] = "false";
            ExtraConfig["ExternalLlm:Engines:0:BusyKey"] = "ext-llm-presence-penalty-disabled-tests";
        }
    }
}