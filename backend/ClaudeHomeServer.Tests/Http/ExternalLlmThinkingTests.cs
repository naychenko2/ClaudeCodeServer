using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using System.Text.Json.Nodes;
using ClaudeHomeServer.Tests.Helpers;
using FluentAssertions;

namespace ClaudeHomeServer.Tests.Http;

// S2: Anthropic-путь фасада /ext/llm — нормализация размышления на входе
// (ExternalLlmEndpoints.NormalizeThinking): поле thinking удаляется из тела всегда
// (движок его игнорирует, а валидатор бюджета на budget_tokens<1024 отдаёт 400),
// размышление включается chat_template_kwargs.enable_thinking (клиентское значение
// не перетирается), при enable_thinking=true потолок — MaxOutputTokens с гарантией
// ответу 1024 токена за бюджетом. Тело, доехавшее до движка, проверяется по
// FakeUpstream.Received — как в ExternalLlmEndpointsTests.
[Trait("Category", "Host")]
public sealed class ExternalLlmThinkingTests : IClassFixture<ExternalLlmThinkingTests.TestHost>
{
    private const string Model = "test-model";
    private const int MaxOutputTokens = 1000;

    private readonly TestHost _host;
    private readonly HttpClient _client;

    public ExternalLlmThinkingTests(TestHost host)
    {
        _host = host;
        _client = host.CreateClient();
    }

    // c1: thinking.enabled без своих kwargs → до движка доехало
    // chat_template_kwargs.enable_thinking=true, ключа thinking в теле нет.
    // Мутация: не удалять thinking из тела → ContainsKey("thinking") покраснеет.
    [Fact]
    public async Task ThinkingEnabled_БезСвоихKwargs_ДвижкуЕдетEnableThinkingTrue()
    {
        _host.Upstream.Reset();
        var (key, _, _) = await IssueKeyAsync("включение");

        var resp = await _client.SendAsync(FacadeRequest("/ext/llm/v1/messages", key, new
        {
            model = Model,
            messages = Array.Empty<object>(),
            thinking = new { type = "enabled", budget_tokens = 2048 },
        }));
        resp.StatusCode.Should().Be(HttpStatusCode.OK);

        var sent = SentBody();
        sent.ContainsKey("thinking").Should().BeFalse(
            "движок стандартное thinking игнорирует, а валидатор бюджета рождает 400");
        sent["chat_template_kwargs"]!["enable_thinking"]!.GetValue<bool>().Should().BeTrue(
            "думать движок начинает только при chat_template_kwargs.enable_thinking=true");
    }

    // c2: budget_tokens=512, max_tokens=1024, потолок движка 1000 →
    // до движка доехало max_tokens=1000 и thinking отсутствует.
    // min(1000, max(1024, 512+1024)) = 1000. Бюджет здесь — НЕ связывающее
    // звено: при потолке 1000 бюджет+1024 ≥ 1025 всегда выше, и прежний кламп
    // в NormalizeBody (ExternalLlmEndpoints.cs, «tokens > maxOutputTokens →
    // потолок») без бюджетной ветки NormalizeThinking дал бы те же 1000 —
    // мутация «не клампить по бюджету» этот тест НЕ краснит. Он доказывает
    // удаление thinking и итог «не выше потолка». Формулу бюджета доказывает
    // ExternalLlmThinkingBudgetTests с потолком 10000: там 1536 = 512+1024,
    // и бюджет — единственная причина ожидаемого числа.
    [Fact]
    public async Task ThinkingEnabled_Бюджет512_ПотолокРежетДоДвижка()
    {
        _host.Upstream.Reset();
        var (key, _, _) = await IssueKeyAsync("бюджет-в-потолок");

        var resp = await _client.SendAsync(FacadeRequest("/ext/llm/v1/messages", key, new
        {
            model = Model,
            messages = Array.Empty<object>(),
            thinking = new { type = "enabled", budget_tokens = 512 },
            max_tokens = 1024,
        }));
        resp.StatusCode.Should().Be(HttpStatusCode.OK);

        var sent = SentBody();
        sent["max_tokens"]!.GetValue<JsonElement>().GetInt64().Should().Be(MaxOutputTokens,
            "размышление и ответ делят один max_tokens: min(потолок, max(текущий, бюджет+1024))");
        sent.ContainsKey("thinking").Should().BeFalse();
    }

    // c3: клиент задал chat_template_kwargs.enable_thinking=false и при этом
    // thinking.enabled → в теле до движка остаётся false. Клиентское значение
    // не перетирается НИКОГДА. Потолок при этом не применяется (эффективный флаг
    // не true): max_tokens не дописывается.
    // Мутация: перетирать клиентский enable_thinking → покраснеет.
    [Fact]
    public async Task КлиентскийEnableThinkingFalse_СThinkingEnabled_ОстаётсяFalse()
    {
        _host.Upstream.Reset();
        var (key, _, _) = await IssueKeyAsync("клиентский-выбор");

        var resp = await _client.SendAsync(FacadeRequest("/ext/llm/v1/messages", key, new
        {
            model = Model,
            messages = Array.Empty<object>(),
            thinking = new { type = "enabled", budget_tokens = 2048 },
            chat_template_kwargs = new { enable_thinking = false },
        }));
        resp.StatusCode.Should().Be(HttpStatusCode.OK);

        var sent = SentBody();
        sent["chat_template_kwargs"]!["enable_thinking"]!.GetValue<bool>().Should().BeFalse(
            "клиентский enable_thinking не перетирается");
        sent.ContainsKey("thinking").Should().BeFalse();
        sent.ContainsKey("max_tokens").Should().BeFalse(
            "потолок применяется только при эффективном enable_thinking=true");
    }

    // c4: thinking.enabled без max_tokens → до движка доехало
    // max_tokens=1000 (= ExternalLlm:Engines:0:MaxOutputTokens тестового хоста).
    // Мутация: не дописывать max_tokens при отсутствии → ContainsKey покраснеет.
    [Fact]
    public async Task ThinkingEnabled_БезMaxTokens_ДвижкуЕдетПотолок()
    {
        _host.Upstream.Reset();
        var (key, _, _) = await IssueKeyAsync("без-потолка");

        var resp = await _client.SendAsync(FacadeRequest("/ext/llm/v1/messages", key, new
        {
            model = Model,
            messages = Array.Empty<object>(),
            thinking = new { type = "enabled" },
        }));
        resp.StatusCode.Should().Be(HttpStatusCode.OK);

        var sent = SentBody();
        sent["max_tokens"]!.GetValue<JsonElement>().GetInt64().Should().Be(MaxOutputTokens,
            "без явного потолка движок взял бы свой дефолт — даём полный потолок");
        sent["chat_template_kwargs"]!["enable_thinking"]!.GetValue<bool>().Should().BeTrue();
    }

    // thinking.disabled → enable_thinking=false, thinking удалено, потолок не
    // применяется (максимум размышления выключен — делить нечего).
    // Мутация: выставлять true вместо false → покраснеет.
    [Fact]
    public async Task ThinkingDisabled_ВключаетсяFalse_ПотолокНеПрименяется()
    {
        _host.Upstream.Reset();
        var (key, _, _) = await IssueKeyAsync("выключенное");

        var resp = await _client.SendAsync(FacadeRequest("/ext/llm/v1/messages", key, new
        {
            model = Model,
            messages = Array.Empty<object>(),
            thinking = new { type = "disabled" },
        }));
        resp.StatusCode.Should().Be(HttpStatusCode.OK);

        var sent = SentBody();
        sent["chat_template_kwargs"]!["enable_thinking"]!.GetValue<bool>().Should().BeFalse();
        sent.ContainsKey("thinking").Should().BeFalse();
        sent.ContainsKey("max_tokens").Should().BeFalse();
    }

    // Клиентские ключи chat_template_kwargs сохраняются; при клиентском
    // enable_thinking=true потолок применяется (эффективный флаг истиннен).
    [Fact]
    public async Task КлиентскийKwargs_СДругимиключами_СохраняютсяIPотолокПрименяется()
    {
        _host.Upstream.Reset();
        var (key, _, _) = await IssueKeyAsync("свои-ключи");

        var resp = await _client.SendAsync(FacadeRequest("/ext/llm/v1/messages", key, new
        {
            model = Model,
            messages = Array.Empty<object>(),
            chat_template_kwargs = new { enable_thinking = true, other_switch = 42 },
        }));
        resp.StatusCode.Should().Be(HttpStatusCode.OK);

        var sent = SentBody();
        sent["chat_template_kwargs"]!["other_switch"]!.GetValue<int>().Should().Be(42,
            "чужие переключатели chat_template_kwargs фасад не трогает");
        sent["chat_template_kwargs"]!["enable_thinking"]!.GetValue<bool>().Should().BeTrue();
        sent["max_tokens"]!.GetValue<JsonElement>().GetInt64().Should().Be(MaxOutputTokens,
            "эффективный enable_thinking=true — потолок применяется даже без поля thinking");
    }

    // Клиентский пустой chat_template_kwargs={} без поля thinking не трогается
    // (минор R-S2): фасад создаёт kwargs только под свои правки и, создав, всегда
    // дописывает enable_thinking — опустевших после него не остаётся, а чужой {}
    // не наше дело.
    // Мутация: вернуть безусловное удаление пустого chat_template_kwargs → покраснеет.
    [Fact]
    public async Task ПустойKwargs_БезThinking_НеТрогается()
    {
        _host.Upstream.Reset();
        var (key, _, _) = await IssueKeyAsync("пустые-kwargs");

        var resp = await _client.SendAsync(FacadeRequest("/ext/llm/v1/messages", key, new
        {
            model = Model,
            messages = Array.Empty<object>(),
            chat_template_kwargs = new { },
        }));
        resp.StatusCode.Should().Be(HttpStatusCode.OK);

        var sent = SentBody();
        sent.ContainsKey("chat_template_kwargs").Should().BeTrue(
            "клиентский пустой chat_template_kwargs фасадом не удаляется");
        sent["chat_template_kwargs"]!.AsObject().Count.Should().Be(0,
            "пустой объект доезжает до движка как есть");
    }

    // ─── Вспомогательное ─────────────────────────────────────────────────────────────

    private JsonObject SentBody()
    {
        var seen = _host.Upstream.Received.Single();
        return JsonNode.Parse(seen.Body)!.AsObject();
    }

    private HttpRequestMessage FacadeRequest(string path, string key, object body)
    {
        var req = new HttpRequestMessage(HttpMethod.Post, path) { Content = JsonContent.Create(body) };
        req.Headers.TryAddWithoutValidation("x-api-key", key);
        return req;
    }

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
            // Свой BusyKey: LocalEngineBusyTracker.Instance — синглтон на процесс, и без
            // изоляции параллельные классы-хосты делят счётчик с ключом по умолчанию («»)
            // и при трёх одновременных запросах ловят 503 «движок занят».
            ExtraConfig["ExternalLlm:Engines:0:BusyKey"] = "ext-llm-thinking-tests";
        }
    }
}

// Формула min(потолок, max(текущий, бюджет+1024)) при потолке 1000 всегда даёт 1000
// (бюджет+1024 ≥ 1025 > 1000), поэтому ветка «текущий побеждает бюджет» проверяется
// отдельным хостом с потолком 10000: бюджет=512, max_tokens=200 →
// min(10000, max(200, 1536)) = 1536.
[Trait("Category", "Host")]
public sealed class ExternalLlmThinkingBudgetTests : IClassFixture<ExternalLlmThinkingBudgetTests.BigHost>
{
    private const string Model = "test-model";

    private readonly BigHost _host;
    private readonly HttpClient _client;

    public ExternalLlmThinkingBudgetTests(BigHost host)
    {
        _host = host;
        _client = host.CreateClient();
    }

    [Fact]
    public async Task Бюджет512_Потолок10000_ОтветуГарантированы1536()
    {
        _host.Upstream.Reset();
        var (key, _, _) = await IssueKeyAsync("формула-бюджета");

        var resp = await _client.SendAsync(new HttpRequestMessage(HttpMethod.Post, "/ext/llm/v1/messages")
        {
            Content = JsonContent.Create(new
            {
                model = Model,
                messages = Array.Empty<object>(),
                thinking = new { type = "enabled", budget_tokens = 512 },
                max_tokens = 200,
            }),
            Headers = { { "x-api-key", key } },
        });
        resp.StatusCode.Should().Be(HttpStatusCode.OK);

        var seen = _host.Upstream.Received.Single();
        var sent = JsonNode.Parse(seen.Body)!.AsObject();
        sent["max_tokens"]!.GetValue<JsonElement>().GetInt64().Should().Be(1536,
            "min(10000, max(200, 512+1024)) = 1536: текущий потолок поднят до бюджета+1024");
    }

    // ─── Вспомогательное (образец ExternalLlmThinkingTests) ──────────────────────────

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

    public sealed class BigHost : TestWebApplicationFactory
    {
        public ExternalLlmEndpointsTests.FakeUpstream Upstream { get; } = new();

        public BigHost()
        {
            ExtraConfig["ExternalLlm:Enabled"] = "true";
            ExtraConfig["ExternalLlm:Engines:0:Model"] = Model;
            ExtraConfig["ExternalLlm:Engines:0:UpstreamBaseUrl"] = Upstream.BaseUrl;
            ExtraConfig["ExternalLlm:Engines:0:MaxOutputTokens"] = "10000";
            ExtraConfig["ExternalLlm:MaxBodyBytes"] = (1 << 20).ToString(System.Globalization.CultureInfo.InvariantCulture);
            // Свой BusyKey — изоляция от общего счётчика слотов (см. TestHost выше).
            ExtraConfig["ExternalLlm:Engines:0:BusyKey"] = "ext-llm-thinking-budget-tests";
        }
    }
}