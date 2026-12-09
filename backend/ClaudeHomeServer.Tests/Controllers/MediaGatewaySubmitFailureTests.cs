using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Text;
using System.Text.Json;
using ClaudeHomeServer.Services.ImageEditor;
using ClaudeHomeServer.Services.Media;
using ClaudeHomeServer.Tests.Helpers;
using FluentAssertions;
using Microsoft.Extensions.DependencyInjection;

namespace ClaudeHomeServer.Tests.Controllers;

/// <summary>
/// К3 доработка M2 (R-К3 1261b483): исключение шва в SubmitAsync снимает запись реестра —
/// мёртвая Queued-запись без ticket не съедает слот инсталляции. Клиенту — 503 по
/// контрактной форме ошибки. Отдельный класс: хосту нужен MaxQueuedPerInstall=3, чтобы
/// после бросившего POST три постановки подряд прошли без 429 (при мёртвой записи
/// третья упёрлась бы в потолок).
/// </summary>
[Trait("Category", "Host")]
public class MediaGatewaySubmitFailureTests : IClassFixture<MediaGatewaySubmitFailureTests.Hosts>
{
    public class Hosts : TestWebApplicationFactory
    {
        public MediaGatewayControllerTests.FakeLocalImageMedia Media { get; } = new();

        public Hosts()
        {
            ExtraConfig["MediaGateway:Enabled"] = "true";
            ExtraConfig["MediaGateway:MaxQueuedPerInstall"] = "3";
            ExtraServices = services => services.AddSingleton<ILocalImageMedia>(Media);
        }
    }

    private readonly Hosts _factory;

    public MediaGatewaySubmitFailureTests(Hosts factory) => _factory = factory;

    [Fact]
    public async Task IsklyuchenieSubmitSnimaetZapis_SleduyushchiePostBez429()
    {
        _factory.Media.Reset();
        var admin = _factory.CreateAuthenticatedClient();
        var issued = await admin.PostAsJsonAsync("/api/admin/media-gateway/installations",
            new { Name = "k3-rework-" + Guid.NewGuid().ToString("N")[..8] });
        issued.EnsureSuccessStatusCode();
        var issueBody = await issued.Content.ReadFromJsonAsync<JsonElement>();
        var key = issueBody.GetProperty("key").GetString()!;

        using var client = _factory.CreateClient();
        client.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("MediaKey", key);
        var body = () => new StringContent(JsonSerializer.Serialize(new { op = "generate", prompt = "лес", count = 1 }),
            Encoding.UTF8, "application/json");

        // Шов падает при постановке: 503 «недоступен» по контрактной форме ошибки
        _factory.Media.ThrowOnSubmit = true;
        var failed = await client.PostAsync("/api/media-gw/v1/jobs", body());
        failed.StatusCode.Should().Be(HttpStatusCode.ServiceUnavailable);
        var error = await failed.Content.ReadFromJsonAsync<JsonElement>();
        error.GetProperty("code").GetString().Should().Be(MediaGatewayErrorCodes.ServiceUnavailable);

        // Запись снята — слоты свободны: три постановки подряд без 429 (потолок очереди 3)
        _factory.Media.ThrowOnSubmit = false;
        foreach (var i in Enumerable.Range(1, 3))
        {
            var ok = await client.PostAsync("/api/media-gw/v1/jobs", body());
            ok.StatusCode.Should().Be(HttpStatusCode.OK, "постановка {0} после падения: слот не съеден мёртвой записью", i);
        }
        // Четыре вызова шва: бросивший POST дошёл до него (фейк пишет до броска) плюс три успешных
        _factory.Media.Submitted.Should().HaveCount(4);
    }
}
