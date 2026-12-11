using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using ClaudeHomeServer.Services.MediaGateway;
using ClaudeHomeServer.Tests.Helpers;
using FluentAssertions;

namespace ClaudeHomeServer.Tests.Controllers;

/// <summary>
/// Выпуск ключа с лимитом частоты атомарно (§Д3, решение 16): POST принимает
/// maxRequestsPerMinute, лимит применяется сразу — отдельный PUT не нужен; вне границ
/// 1..100000 — 400 и запись не создаётся.
/// </summary>
[Trait("Category", "Host")]
public class MediaGatewayIssueLimitsTests : IClassFixture<MediaGatewayIssueLimitsTests.Hosts>
{
    public class Hosts : TestWebApplicationFactory
    {
        public Hosts() => ExtraConfig["MediaGateway:Enabled"] = "true";
    }

    private readonly Hosts _factory;

    public MediaGatewayIssueLimitsTests(Hosts factory) => _factory = factory;

    // М2б: ответ списка — {installations, stand}; берём installations
    private static async Task<JsonElement[]> ListAsync(HttpClient admin)
    {
        var response = await admin.GetAsync("/api/admin/media-gateway/installations");
        response.EnsureSuccessStatusCode();
        var body = await response.Content.ReadFromJsonAsync<JsonElement>();
        return [.. body.GetProperty("installations").EnumerateArray()];
    }

    private static string UniqueName(string prefix) =>
        prefix + "-" + Guid.NewGuid().ToString("N")[..8];

    [Fact]
    public async Task Выпуск_СЛимитомЧастоты_ПрименяетЕгоСразу()
    {
        var admin = _factory.CreateAuthenticatedClient();
        var name = UniqueName("лимит");

        var response = await admin.PostAsJsonAsync("/api/admin/media-gateway/installations",
            new { Name = name, MaxRequestsPerMinute = 42 });
        response.EnsureSuccessStatusCode();

        var body = await response.Content.ReadFromJsonAsync<JsonElement>();
        body.GetProperty("installation").GetProperty("limits")
            .GetProperty("maxRequestsPerMinute").GetInt32().Should().Be(42);

        // И в списке — сразу 42: фронту не нужен второй PUT
        var record = (await ListAsync(admin)).Single(i => i.GetProperty("name").GetString() == name);
        record.GetProperty("limits").GetProperty("maxRequestsPerMinute").GetInt32().Should().Be(42);
    }

    [Fact]
    public async Task Выпуск_БезЛимита_БерётДефолт()
    {
        var admin = _factory.CreateAuthenticatedClient();
        var name = UniqueName("без-лимита");

        var response = await admin.PostAsJsonAsync("/api/admin/media-gateway/installations",
            new { Name = name });
        response.EnsureSuccessStatusCode();

        var record = (await ListAsync(admin)).Single(i => i.GetProperty("name").GetString() == name);
        record.GetProperty("limits").GetProperty("maxRequestsPerMinute").GetInt32()
            .Should().Be(InstallationLimits.DefaultMaxRequestsPerMinute);
    }

    [Theory]
    [InlineData(1)]
    [InlineData(100_000)]
    public async Task Выпуск_НаГраницеЛимита_Принят(int limit)
    {
        var admin = _factory.CreateAuthenticatedClient();
        var name = UniqueName("граница");

        var response = await admin.PostAsJsonAsync("/api/admin/media-gateway/installations",
            new { Name = name, MaxRequestsPerMinute = limit });
        response.EnsureSuccessStatusCode();

        var record = (await ListAsync(admin)).Single(i => i.GetProperty("name").GetString() == name);
        record.GetProperty("limits").GetProperty("maxRequestsPerMinute").GetInt32().Should().Be(limit);
    }

    [Theory]
    [InlineData(0)]
    [InlineData(-1)]
    [InlineData(100_001)]
    public async Task Выпуск_ВнеГраницЛимита_400_ИНичегоНеСоздаётся(int limit)
    {
        var admin = _factory.CreateAuthenticatedClient();
        var name = UniqueName("отказ");
        var before = (await ListAsync(admin)).Length;

        var response = await admin.PostAsJsonAsync("/api/admin/media-gateway/installations",
            new { Name = name, MaxRequestsPerMinute = limit });
        response.StatusCode.Should().Be(HttpStatusCode.BadRequest);

        // Валидация до записи: ни записи, ни ключа — список не вырос, имени нет
        var after = await ListAsync(admin);
        after.Length.Should().Be(before);
        after.Should().NotContain(i => i.GetProperty("name").GetString() == name);
    }
}
