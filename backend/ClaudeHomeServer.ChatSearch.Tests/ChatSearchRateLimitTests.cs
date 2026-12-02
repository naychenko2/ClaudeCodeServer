using System.Net;
using ClaudeHomeServer.Tests.Helpers;

namespace ClaudeHomeServer.Tests.Services;

// Квоты REST-поиска (CS-4, разрез §4): политика `chat-search` — 120/мин и ≤2 одновременно
// на sub, отказ 429 + Retry-After. Хост свой на класс: лимит окна в тесте понижен до 1,
// иначе 121 запрос на общем хосте класса загрязнял бы соседние тесты.
[Trait("Category", "Host")]
public sealed class ChatSearchRateLimitTests : IClassFixture<ChatSearchRateLimitTests.Hosts>
{
    public sealed class Hosts : IDisposable
    {
        public TestWebApplicationFactory Factory { get; }

        public Hosts()
        {
            Factory = new TestWebApplicationFactory();
            Factory.ExtraConfig["ChatSearch:RateLimit"] = "1";
            Factory.ExtraConfig["ChatSearch:ConcurrencyLimit"] = "2";
        }

        public void Dispose() => Factory.Dispose();
    }

    private readonly TestWebApplicationFactory _factory;

    public ChatSearchRateLimitTests(Hosts hosts) => _factory = hosts.Factory;

    [Fact]
    public async Task Превышение_окна_даёт_429_с_RetryAfter()
    {
        var client = _factory.CreateAuthenticatedClient();

        var first = await client.GetAsync("/api/chats/search?q=аб");
        first.StatusCode.Should().NotBe(HttpStatusCode.TooManyRequests,
            "первый запрос окна проходит (иначе тест вакуумный)");

        var second = await client.GetAsync("/api/chats/search?q=аб");

        second.StatusCode.Should().Be(HttpStatusCode.TooManyRequests);
        second.Headers.RetryAfter.Should().NotBeNull("контракт 429 — с подсказкой паузы");
    }
}
