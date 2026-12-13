using System.Net;
using System.Text;
using ClaudeHomeServer.Services.Images.LocalMedia;
using ClaudeHomeServer.Tests.Helpers;
using FluentAssertions;
using Microsoft.Extensions.Logging.Abstractions;

namespace ClaudeHomeServer.Tests.Services;

// Ревью eb1ac391: первая котировка после рестарта продукта отдавала ложный 409
// provider_unavailable — Available отвечал умолчанием _alive=false при пустом кеше (проба
// живости лишь запускалась в фоне, повтор через ~3 с проходил). Исправление: первый вызов при
// пустом кеше коротко ждёт пробу (потолок FirstProbeWait), а не отвечает умолчанием.
// Фейковый обработчик — как у RemoteVideoMediaAdapterTests: живой шлюз тесты не дёргают.
public class RemoteImageMediaAdapterProbeTests : IDisposable
{
    private readonly string _dir = Path.Combine(Path.GetTempPath(), "ccs_media_gw_probe_" + Guid.NewGuid().ToString("N"));

    public void Dispose()
    {
        if (Directory.Exists(_dir)) Directory.Delete(_dir, recursive: true);
        GC.SuppressFinalize(this);
    }

    // Фейковый шлюз: живой стенд — health отдаёт версию «2» (окно перехода v1→v2)
    private sealed class StubGateway : HttpMessageHandler
    {
        public List<string> Requests { get; } = [];

        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
        {
            var path = request.RequestUri!.AbsolutePath;
            Requests.Add(path);
            var body = path switch
            {
                "/v1/health" => """{"status":"ok","version":"2"}""",
                "/v1/capabilities" => """{"version":"2","models":[],"ops":[],"eta":[]}""",
                _ => "{}",
            };
            return Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK)
                { Content = new StringContent(body, Encoding.UTF8, "application/json") });
        }
    }

    private RemoteImageMediaAdapter Adapter(StubGateway gateway)
    {
        Directory.CreateDirectory(_dir);
        var store = new LocalMediaProviderSettingsStore(_dir);
        store.Save(new LocalMediaProviderSettings(LocalMediaProviderSettings.ModeGateway, "https://gw.test"));
        return new RemoteImageMediaAdapter(
            new MediaGatewayClient(new FakeComfyFactory(gateway), store),
            store, log: NullLogger<RemoteImageMediaAdapter>.Instance);
    }

    // ─── первый вызов при пустом кеше (сразу после «рестарта») ────────────────

    [Fact]
    public void ПервыйВызовAvailable_ПустойКеш_ЖдётПробу_НеДаётЛожногоОтказа()
    {
        var gateway = new StubGateway();
        var adapter = Adapter(gateway);

        // Первый же вызов Available при пустом кеше: проба живости лишь стартовала — ответ
        // умолчанием (_alive=false) был бы ложным «шлюз лежит» (ложный 409 на первой котировке
        // после рестарта, ревью eb1ac391). Ждём первую пробу в пределах короткого таймаута
        // и отдаём настоящий вердикт живого шлюза
        adapter.Available.Should().BeTrue("живой шлюз: первый вызов ждёт пробу, а не отвечает умолчанием");
        gateway.Requests.Should().Contain("/v1/health", "проба живости ушла в шлюз при первом вызове");
    }
}