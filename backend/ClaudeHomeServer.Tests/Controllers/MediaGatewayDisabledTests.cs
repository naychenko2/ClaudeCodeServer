using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Text;
using System.Text.Json;
using ClaudeHomeServer.Tests.Helpers;
using FluentAssertions;

namespace ClaudeHomeServer.Tests.Controllers;

/// <summary>
/// Рубильник MediaGateway:Enabled выключен (по умолчанию): ручки шлюза отвечают 404, как
/// будто их нет; схема MediaGatewayKey при этом ничего не аутентифицирует (К3, ADR-043 §1).
/// Отдельный класс: хосту нужен другой конфиг, чем основному классу тестов шлюза.
/// </summary>
[Trait("Category", "Host")]
public class MediaGatewayDisabledTests : IClassFixture<MediaGatewayDisabledTests.DisabledHosts>
{
    public class DisabledHosts : TestWebApplicationFactory
    {
    }

    private readonly DisabledHosts _factory;

    public MediaGatewayDisabledTests(DisabledHosts factory) => _factory = factory;

    // ── Рубильник выключен → 404, как будто ручек нет ──────────────────────────

    [Fact]
    public async Task RubilnikVyklyuchen_Ruchki404()
    {
        var admin = _factory.CreateAuthenticatedClient();
        var response = await admin.PostAsJsonAsync("/api/admin/media-gateway/installations",
            new { Name = "k3-" + Guid.NewGuid().ToString("N")[..8] });
        response.EnsureSuccessStatusCode();
        var key = (await response.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("key").GetString()!;

        using var client = _factory.CreateClient();
        client.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("MediaKey", key);

        var health = await client.GetAsync("/api/media-gw/v1/health");
        health.StatusCode.Should().Be(HttpStatusCode.NotFound);

        var jobs = await client.PostAsync("/api/media-gw/v1/jobs",
            new StringContent(JsonSerializer.Serialize(new { op = "generate", prompt = "лес", count = 1 }),
                Encoding.UTF8, "application/json"));
        jobs.StatusCode.Should().Be(HttpStatusCode.NotFound);
    }

    // Замечание QA d4f2f1ec: рубильник выключен и БЕЗ ключа — тоже 404 «как будто ручек нет»,
    // а не 401 challenge от схемы MediaGatewayKey до входа в ручку (проверка рубильника в
    // handler'е раньше разбора заголовка)
    [Fact]
    public async Task RubilnikVyklyuchen_BezKlyucha404()
    {
        using var client = _factory.CreateClient();

        var health = await client.GetAsync("/api/media-gw/v1/health");
        health.StatusCode.Should().Be(HttpStatusCode.NotFound);

        var jobs = await client.PostAsync("/api/media-gw/v1/jobs",
            new StringContent(JsonSerializer.Serialize(new { op = "generate", prompt = "лес", count = 1 }),
                Encoding.UTF8, "application/json"));
        jobs.StatusCode.Should().Be(HttpStatusCode.NotFound);
    }
}
