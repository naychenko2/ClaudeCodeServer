using System.Net;
using System.Text;
using ClaudeHomeServer.Services.ImageEditor;
using ClaudeHomeServer.Services.Images.LocalMedia;
using ClaudeHomeServer.Services.Media;
using ClaudeHomeServer.Tests.Helpers;
using FluentAssertions;
using Microsoft.Extensions.Logging.Abstractions;

namespace ClaudeHomeServer.Tests.Services;

// R-Р47, замечание 3: лимит частоты медиа-шлюза (429 rate_limited) несёт Retry-After, и адаптер
// шва отдаёт его наверх в LocalImagePoll — цикл опроса ждёт срок, а не долбит раз в 2 с.
// Отказ постановки того же рода — busy (транзиентный), а не ошибка запроса.
public class RemoteImageMediaAdapterRateLimitTests : IDisposable
{
    private readonly string _dir = Path.Combine(Path.GetTempPath(), "ccs_media_gw_limit_" + Guid.NewGuid().ToString("N"));

    public void Dispose()
    {
        if (Directory.Exists(_dir)) Directory.Delete(_dir, recursive: true);
        GC.SuppressFinalize(this);
    }

    // Фейковый шлюз: любой запрос — 429 rate_limited с Retry-After 42 с
    private sealed class RateLimitedGateway : HttpMessageHandler
    {
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
        {
            var response = new HttpResponseMessage((HttpStatusCode)429)
            {
                Content = new StringContent("""{"code":"rate_limited","message":"лимит"}""",
                    Encoding.UTF8, "application/json"),
            };
            response.Headers.RetryAfter =
                new System.Net.Http.Headers.RetryConditionHeaderValue(TimeSpan.FromSeconds(42));
            return Task.FromResult(response);
        }
    }

    private RemoteImageMediaAdapter Adapter()
    {
        Directory.CreateDirectory(_dir);
        var store = new LocalMediaProviderSettingsStore(_dir);
        store.Save(new LocalMediaProviderSettings(LocalMediaProviderSettings.ModeGateway, "https://gw.test"));
        return new RemoteImageMediaAdapter(
            new MediaGatewayClient(new FakeComfyFactory(new RateLimitedGateway()), store),
            store, log: NullLogger<RemoteImageMediaAdapter>.Instance);
    }

    [Fact]
    public async Task ОпросПриЛимитеЧастоты_ЗадачаЖиваИНесущийRetryAfter()
    {
        var poll = await Adapter().PollAsync("gw-1", CancellationToken.None);

        // Задача не провалена: временный отказ опроса, панель повторит после срока
        poll.State.Should().Be(LocalImageState.Running);
        poll.Error.Should().BeNull();
        poll.RetryAfterSeconds.Should().Be(42);
        poll.Warning.Should().Contain("Лимит частоты шлюза");
    }

    [Fact]
    public async Task ПостановкаПриЛимитеЧастоты_BusyНеОшибкаЗапроса()
    {
        var submitted = await Adapter().SubmitAsync(
            new LocalImageRequest(LocalImageOp.Generate, "кот", [], "1:1", 1), CancellationToken.None);

        submitted.Ticket.Should().BeNull();
        submitted.Busy.Should().BeTrue("лимит частоты транзиентен — «попробуйте позже», не отказ запроса");
        submitted.Error.Should().Contain("Попробуйте позже");
    }
}
