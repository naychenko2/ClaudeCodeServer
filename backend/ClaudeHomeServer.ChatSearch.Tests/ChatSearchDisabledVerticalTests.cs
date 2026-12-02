using System.Net;
using System.Text.Json;
using ClaudeHomeServer.Tests.Helpers;

namespace ClaudeHomeServer.Tests.Services;

// Выключенная подсистема `chat-search` (CS-4, ADR-014): контроллер остаётся в MVC
// (ApplicationPart), но сервиса в DI нет — гейт отвечает честным 503 search_unavailable,
// а не случайным 404. Хост свой на класс: конфигурация подсистемы задаётся до Build.
[Trait("Category", "Host")]
public sealed class ChatSearchDisabledVerticalTests
    : IClassFixture<ChatSearchDisabledVerticalTests.Hosts>
{
    public sealed class Hosts : IDisposable
    {
        public TestWebApplicationFactory Factory { get; }

        public Hosts()
        {
            Factory = new TestWebApplicationFactory();
            Factory.ExtraConfig["Subsystems:chat-search:Enabled"] = "false";
        }

        public void Dispose() => Factory.Dispose();
    }

    private readonly TestWebApplicationFactory _factory;

    public ChatSearchDisabledVerticalTests(Hosts hosts) => _factory = hosts.Factory;

    [Fact]
    public async Task Выключенная_подсистема_отвечает_503_search_unavailable()
    {
        var client = _factory.CreateAuthenticatedClient();

        var response = await client.GetAsync("/api/chats/search?q=аб");

        response.StatusCode.Should().Be(HttpStatusCode.ServiceUnavailable);
        var body = JsonSerializer.Deserialize<JsonElement>(await response.Content.ReadAsStringAsync());
        body.GetProperty("code").GetString().Should().Be("search_unavailable");
    }
}
