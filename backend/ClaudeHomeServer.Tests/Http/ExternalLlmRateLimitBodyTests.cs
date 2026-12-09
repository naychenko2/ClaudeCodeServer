using System.Net;
using System.Net.Http.Json;
using System.Text;
using System.Text.Json;
using ClaudeHomeServer.Tests.Helpers;
using FluentAssertions;

namespace ClaudeHomeServer.Tests.Http;

// Хвост Ф8 (разрез §5): 429 частоты фасада /ext/llm отдаёт ASP.NET rate-limiter до фасада —
// тело в родном формате протокола пишет его OnRejected-хук (Program.cs), а не WriteErrorAsync
// фасада. Стенд — отдельная фабрика с маленьким лимитом (ExternalLlm:RateLimit=2): фиксированное
// окно живёт минуту, тест не должен пересекаться с остальными на общем стенде (образец —
// LowLoginLimitFactory в Controllers/RateLimitTests.cs). Фасад выключен (дефолт): запросы в
// пределах окна получают 404, тесту важен только отказ за лимитом.
[Trait("Category", "Host")]
public sealed class ExternalLlmRateLimitBodyTests : IClassFixture<ExternalLlmRateLimitBodyTests.LowRateHost>
{
    private readonly LowRateHost _host;

    public ExternalLlmRateLimitBodyTests(LowRateHost host)
    {
        _host = host;
    }

    [Fact]
    public async Task Частотный429_ТелоВФорматеОбаПротокола()
    {
        var client = _host.CreateClient();
        // Разогрев: первые два запроса проходят окно (фасад выключен — 404, ответ не важен);
        // третий упирается в лимит.
        for (var i = 0; i < 2; i++)
            await client.PostAsync("/ext/llm/v1/messages", Body());

        var anth = await client.PostAsync("/ext/llm/v1/messages", Body());
        anth.StatusCode.Should().Be(HttpStatusCode.TooManyRequests);
        anth.Headers.Contains("Retry-After").Should().BeTrue("429 частоты — Retry-After до конца окна");
        var aerr = await anth.Content.ReadFromJsonAsync<JsonElement>();
        aerr.GetProperty("type").GetString().Should().Be("error");
        aerr.GetProperty("error").GetProperty("type").GetString().Should().Be("rate_limit_error");
        aerr.GetProperty("error").GetProperty("message").GetString()
            .Should().Be("Слишком много запросов, повторите позже.");

        // То же окно, путь OpenAI: четвёртый запрос — уже отказ, формат другой.
        var oai = await client.PostAsync("/ext/llm/v1/chat/completions", Body());
        oai.StatusCode.Should().Be(HttpStatusCode.TooManyRequests);
        var oerr = await oai.Content.ReadFromJsonAsync<JsonElement>();
        oerr.GetProperty("error").GetProperty("type").GetString().Should().Be("rate_limit_error");
        oerr.GetProperty("error").GetProperty("code").GetString().Should().Be("rate_limit_exceeded");
        oerr.GetProperty("error").GetProperty("message").GetString()
            .Should().Be("Слишком много запросов, повторите позже.");
    }

    private static HttpContent Body() => new StringContent("{}", Encoding.UTF8, "application/json");

    // Отдельный сервер с маленьким лимитом: фиксированное окно живёт минуту, тест не должен
    // пересекаться с остальными на общем стенде.
    public sealed class LowRateHost : TestWebApplicationFactory
    {
        public LowRateHost() => ExtraConfig["ExternalLlm:RateLimit"] = "2";
    }
}