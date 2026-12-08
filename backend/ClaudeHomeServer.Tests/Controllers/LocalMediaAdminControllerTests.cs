using System.Net;
using System.Net.Http.Json;
using System.Text;
using System.Text.Json;
using ClaudeHomeServer.Services.Images.LocalMedia;
using ClaudeHomeServer.Tests.Helpers;
using FluentAssertions;
using Microsoft.Extensions.DependencyInjection;

namespace ClaudeHomeServer.Tests.Controllers;

/// <summary>
/// Проверка связи с медиа-шлюзом кнопкой админа (К4): POST api/admin/local-media/check
/// отвечает ok:true со списком моделей и операций либо ok:false с причиной по-русски;
/// GET settings отдаёт маску ключа, не сам ключ. Шлюз — фейковый handler именованного
/// клиента local-media-gateway (живой шлюз тесты не дёргают).
/// </summary>
[Trait("Category", "Host")]
public class LocalMediaAdminControllerTests : IClassFixture<LocalMediaAdminControllerTests.Hosts>
{
    public class Hosts : TestWebApplicationFactory
    {
        public StubGateway Gateway { get; } = new();

        public Hosts()
        {
            // TempDir фабрика создаёт лениво (в ConfigureWebHost) — каталог нужен сейчас:
            // файлы настроек пишем до старта хоста
            Directory.CreateDirectory(TempDir);

            // Режим шлюза и ключ площадки — файлами в data-каталоге хоста:
            // стор читает их живьём, рестарт не нужен
            File.WriteAllText(Path.Combine(TempDir, LocalMediaProviderSettingsStore.FileName),
                """{"Mode":"gateway","GatewayUrl":"https://gw.test"}""");
            File.WriteAllText(Path.Combine(TempDir, LocalMediaProviderSettingsStore.SecretFileName),
                """{"Key":"super-secret-key-7890"}""");

            ExtraServices = services => services
                .AddHttpClient(MediaGatewayClient.HttpClientName)
                .ConfigurePrimaryHttpMessageHandler(() => Gateway);
        }
    }

    // Фейковый шлюз: health + capabilities; Fail — отказ 500 для проверки причины
    public sealed class StubGateway : HttpMessageHandler
    {
        public bool Fail { get; set; }

        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
        {
            if (Fail) return Task.FromResult(new HttpResponseMessage(HttpStatusCode.InternalServerError));
            var path = request.RequestUri!.AbsolutePath;
            var json = path.EndsWith("/capabilities", StringComparison.Ordinal)
                ? """{"version":"1","models":["qwen-image-2.1","flux3-klein"],"ops":["generate","edit"],"eta":[]}"""
                : """{"status":"ok","version":"1"}""";
            return Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK)
                { Content = new StringContent(json, Encoding.UTF8, "application/json") });
        }
    }

    private readonly Hosts _factory;

    public LocalMediaAdminControllerTests(Hosts factory) => _factory = factory;

    [Fact]
    public async Task ПроверкаСвязи_Успех_СписокМоделейИОпераций()
    {
        _factory.Gateway.Fail = false;
        var admin = _factory.CreateAuthenticatedClient();

        var response = await admin.PostAsync("/api/admin/local-media/check", null);
        response.StatusCode.Should().Be(HttpStatusCode.OK);

        var body = await response.Content.ReadFromJsonAsync<JsonElement>();
        body.GetProperty("ok").GetBoolean().Should().BeTrue();
        body.GetProperty("mode").GetString().Should().Be("gateway");
        body.GetProperty("models").EnumerateArray().Select(m => m.GetString())
            .Should().Contain(["qwen-image-2.1", "flux3-klein"]);
        body.GetProperty("ops").EnumerateArray().Select(o => o.GetString())
            .Should().Contain(["generate", "edit"]);
    }

    [Fact]
    public async Task ПроверкаСвязи_Сбой_ПричинаПоРусски()
    {
        _factory.Gateway.Fail = true;
        try
        {
            var admin = _factory.CreateAuthenticatedClient();

            var response = await admin.PostAsync("/api/admin/local-media/check", null);
            response.StatusCode.Should().Be(HttpStatusCode.OK);

            var body = await response.Content.ReadFromJsonAsync<JsonElement>();
            body.GetProperty("ok").GetBoolean().Should().BeFalse();
            body.GetProperty("reason").GetString().Should().Be("Медиа-сервер недоступен");
        }
        finally
        {
            _factory.Gateway.Fail = false;
        }
    }

    [Fact]
    public async Task Настройки_КлючТолькоМаской()
    {
        var admin = _factory.CreateAuthenticatedClient();

        var response = await admin.GetAsync("/api/admin/local-media/settings");
        response.StatusCode.Should().Be(HttpStatusCode.OK);

        var text = await response.Content.ReadAsStringAsync();
        var body = JsonDocument.Parse(text).RootElement;
        body.GetProperty("mode").GetString().Should().Be("gateway");
        body.GetProperty("gatewayUrl").GetString().Should().Be("https://gw.test");
        body.GetProperty("keyMasked").GetString().Should().Be("••••7890");

        // Сам ключ наружу не выезжает
        text.Should().NotContain("super-secret-key-7890");
    }

    [Fact]
    public async Task НеАдмин_ПроверкаЗапрещена()
    {
        var user = _factory.CreateAuthenticatedClient(TestWebApplicationFactory.SecondUsername,
            TestWebApplicationFactory.SecondPassword);

        var response = await user.PostAsync("/api/admin/local-media/check", null);
        response.StatusCode.Should().Be(HttpStatusCode.Forbidden);
    }
}