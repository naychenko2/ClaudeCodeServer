using System.Net;
using System.Text;
using ClaudeHomeServer.Services.Images.LocalMedia;
using ClaudeHomeServer.Services.Media;
using ClaudeHomeServer.Tests.Helpers;
using FluentAssertions;

namespace ClaudeHomeServer.Tests.Services;

// Клиент медиа-шлюза (К4, ADR-044): отказы различаются по-русски, тело ограничено потолком,
// ключ едет в заголовке MediaKey, версия протокола сверяется. Фейковый handler — как у
// ComfyClientTests: живой шлюз тесты не дёргают
public class MediaGatewayClientTests : IDisposable
{
    private readonly string _dir = Path.Combine(Path.GetTempPath(), "ccs_mgw_" + Guid.NewGuid().ToString("N"));

    public void Dispose()
    {
        if (Directory.Exists(_dir)) Directory.Delete(_dir, recursive: true);
    }

    // Фейковый шлюз: ответ настраивается тестом, запросы копятся для проверок
    private sealed class StubGateway : HttpMessageHandler
    {
        public Func<HttpRequestMessage, HttpResponseMessage> Respond { get; set; } =
            _ => new HttpResponseMessage(HttpStatusCode.OK) { Content = new StringContent("{}") };

        // Сетевой отказ: handler бросает вместо ответа
        public Exception? Throw { get; set; }

        public List<HttpRequestMessage> Requests { get; } = [];

        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
        {
            Requests.Add(request);
            if (Throw is not null) throw Throw;
            return Task.FromResult(Respond(request));
        }
    }

    private MediaGatewayClient Build(StubGateway gateway, string gatewayUrl = "https://gw.test")
    {
        Directory.CreateDirectory(_dir);
        File.WriteAllText(Path.Combine(_dir, LocalMediaProviderSettingsStore.FileName),
            $$"""{"Mode":"gateway","GatewayUrl":"{{gatewayUrl}}"}""");
        File.WriteAllText(Path.Combine(_dir, LocalMediaProviderSettingsStore.SecretFileName),
            """{"Key":"test-key-1234"}""");
        return new MediaGatewayClient(new FakeComfyFactory(gateway), new LocalMediaProviderSettingsStore(_dir));
    }

    private static HttpResponseMessage Json(string body, HttpStatusCode status = HttpStatusCode.OK) =>
        new(status) { Content = new StringContent(body, Encoding.UTF8, "application/json") };

    [Fact]
    public async Task Отказ401_КлючОтозванИлиНеверен()
    {
        var gateway = new StubGateway { Respond = _ => Json("", HttpStatusCode.Unauthorized) };
        var client = Build(gateway);

        var act = () => client.GetHealthAsync(CancellationToken.None);

        (await act.Should().ThrowAsync<MediaGatewayException>())
            .Which.Message.Should().Be("Ключ отозван или неверен");
    }

    [Fact]
    public async Task Отказ403_ТотЖеТекстЧто401()
    {
        var gateway = new StubGateway { Respond = _ => Json("", HttpStatusCode.Forbidden) };
        var client = Build(gateway);

        var act = () => client.GetHealthAsync(CancellationToken.None);

        (await act.Should().ThrowAsync<MediaGatewayException>())
            .Which.Kind.Should().Be(MediaGatewayFailure.Unauthorized);
    }

    [Fact]
    public async Task Отказ500_МедиаСерверНедоступен()
    {
        var gateway = new StubGateway { Respond = _ => Json("", HttpStatusCode.InternalServerError) };
        var client = Build(gateway);

        var act = () => client.GetHealthAsync(CancellationToken.None);

        (await act.Should().ThrowAsync<MediaGatewayException>())
            .Which.Message.Should().Be("Медиа-сервер недоступен");
    }

    [Fact]
    public async Task СетевойСбой_МедиаСерверНедоступен()
    {
        var gateway = new StubGateway { Throw = new HttpRequestException("соединение сброшено") };
        var client = Build(gateway);

        var act = () => client.GetHealthAsync(CancellationToken.None);

        (await act.Should().ThrowAsync<MediaGatewayException>())
            .Which.Message.Should().Be("Медиа-сервер недоступен");
    }

    [Fact]
    public async Task Отказ429_ОчередьШлюзаЗанята()
    {
        var gateway = new StubGateway { Respond = _ => Json("""{"code":"busy"}""", (HttpStatusCode)429) };
        var client = Build(gateway);

        var act = () => client.SubmitAsync(
            new MediaGatewayJobSubmitRequest("generate", "кот", [], null, 1), CancellationToken.None);

        (await act.Should().ThrowAsync<MediaGatewayException>())
            .Which.Message.Should().Be("Очередь шлюза занята");
    }

    // Старый шлюз отвергает неизвестное поле по белому списку: null-поля (mediaType) в теле не шлём
    [Fact]
    public async Task Заявка_НеСодержитNullПолей_MediaTypeНеУходитНаШлюз()
    {
        string? body = null;
        var gateway = new StubGateway
        {
            Respond = r =>
            {
                body = r.Content!.ReadAsStringAsync().GetAwaiter().GetResult();
                return Json("""{"jobId":"j1"}""");
            },
        };
        var client = Build(gateway);

        try { await client.SubmitAsync(new MediaGatewayJobSubmitRequest("generate", "кот", [], null, 1), CancellationToken.None); }
        catch (MediaGatewayException) { /* форма ответа не важна: проверяем только тело заявки */ }

        body.Should().NotBeNull();
        body!.Should().Contain("\"op\"");
        body.Should().NotContainEquivalentOf("mediaType");
    }

    // R-Р47 замечание 3: 429 rate_limited — отдельная причина и срок повтора из Retry-After,
    // а не общее «очередь занята» (иначе проверка связи врёт при живой связи)
    [Fact]
    public async Task Отказ429RateLimited_ОтдельнаяПричинаИRetryAfter()
    {
        var gateway = new StubGateway
        {
            Respond = _ =>
            {
                var response = Json("""{"code":"rate_limited","message":"лимит"}""", (HttpStatusCode)429);
                response.Headers.RetryAfter = new System.Net.Http.Headers.RetryConditionHeaderValue(
                    TimeSpan.FromSeconds(7));
                return response;
            },
        };
        var client = Build(gateway);

        var act = () => client.GetHealthAsync(CancellationToken.None);

        var thrown = (await act.Should().ThrowAsync<MediaGatewayException>()).Which;
        thrown.Kind.Should().Be(MediaGatewayFailure.RateLimited);
        thrown.RetryAfterSeconds.Should().Be(7);
        thrown.Message.Should().Be("Лимит частоты шлюза: повторите через 7 с");
    }

    // Без заголовка Retry-After причина всё равно отдельная, срок неизвестен — не выдумываем
    [Fact]
    public async Task Отказ429RateLimited_БезЗаголовка_СрокНеизвестен()
    {
        var gateway = new StubGateway
        {
            Respond = _ => Json("""{"code":"rate_limited"}""", (HttpStatusCode)429),
        };
        var client = Build(gateway);

        var act = () => client.GetHealthAsync(CancellationToken.None);

        var thrown = (await act.Should().ThrowAsync<MediaGatewayException>()).Which;
        thrown.Kind.Should().Be(MediaGatewayFailure.RateLimited);
        thrown.RetryAfterSeconds.Should().BeNull();
        thrown.Message.Should().Be("Лимит частоты шлюза превышен — повторите позже");
    }

    [Fact]
    public async Task ТелоБольшеПотолка_ОтказБезИсключенияПарсинга()
    {
        // Тело на байт больше потолка JSON-разбора: отказ по потолку чтения,
        // до JsonNode.Parse дело не доходит — исключение парсинга наружу не выходит
        var oversized = new string('x', MediaGatewayClient.MaxJsonBodyBytes + 1);
        var gateway = new StubGateway
        {
            Respond = _ => new HttpResponseMessage(HttpStatusCode.OK)
                { Content = new StringContent(oversized, Encoding.UTF8, "application/json") },
        };
        var client = Build(gateway);

        var act = () => client.GetHealthAsync(CancellationToken.None);

        var thrown = (await act.Should().ThrowAsync<MediaGatewayException>()).Which;
        thrown.Message.Should().Contain("больше потолка");
        thrown.Kind.Should().Be(MediaGatewayFailure.Unavailable);
    }

    [Fact]
    public async Task КлючЕдетВЗаголовкеMediaKey()
    {
        var gateway = new StubGateway { Respond = _ => Json("""{"status":"ok","version":"2"}""") };
        var client = Build(gateway);

        await client.GetHealthAsync(CancellationToken.None);

        var request = gateway.Requests.Should().ContainSingle().Subject;
        request.Headers.Authorization.Should().NotBeNull();
        request.Headers.Authorization!.Scheme.Should().Be("MediaKey");
        request.Headers.Authorization.Parameter.Should().Be("test-key-1234");
    }

    // Окно перехода v1→v2 (ADR-044 §9): health и capabilities шлюза «1» обязаны быть зелёными.
    // Строгое равенство «2» гасило развёрнутого клиента площадки, и картинки на ней пропадали —
    // проба вердикта R-М1.
    [Theory]
    [InlineData("1")]
    [InlineData("2")]
    public async Task ВерсииОкнаПерехода_HealthИCapabilitiesЗелёные(string version)
    {
        var gateway = new StubGateway
        {
            Respond = _ => Json($$"""{"status":"ok","version":"{{version}}","models":[],"ops":[],"eta":[]}"""),
        };
        var client = Build(gateway);

        (await client.GetHealthAsync(CancellationToken.None)).Version.Should().Be(version);
        (await client.GetCapabilitiesAsync(CancellationToken.None)).Version.Should().Be(version);
    }

    [Fact]
    public async Task ВерсияПротоколаВнеОкнаПерехода_Отказ()
    {
        var gateway = new StubGateway { Respond = _ => Json("""{"status":"ok","version":"3"}""") };
        var client = Build(gateway);

        var act = () => client.GetHealthAsync(CancellationToken.None);

        (await act.Should().ThrowAsync<MediaGatewayException>())
            .Which.Kind.Should().Be(MediaGatewayFailure.InvalidResponse);
    }

    [Fact]
    public async Task НебезопасныйАдрес_КлиентОтказываетсяЗаранее()
    {
        // http на не-loopback адрес: отказ настройки до всякой сети (проверка живёт и в Save,
        // и в клиенте — файл руками могли править в обход валидации)
        var gateway = new StubGateway();
        var client = Build(gateway, "http://example.com");

        var act = () => client.GetHealthAsync(CancellationToken.None);

        (await act.Should().ThrowAsync<MediaGatewayException>())
            .Which.Kind.Should().Be(MediaGatewayFailure.Rejected);
        gateway.Requests.Should().BeEmpty("запрос не должен уходить на небезопасный адрес");
    }

    [Fact]
    public async Task ПовторныйPoll_ИдемпотентенТотЖеМаршрут()
    {
        var gateway = new StubGateway
        {
            Respond = _ => Json("""{"id":"j1","state":"queued"}"""),
        };
        var client = Build(gateway);

        var first = await client.PollAsync("j1", CancellationToken.None);
        var second = await client.PollAsync("j1", CancellationToken.None);

        first.Id.Should().Be(second.Id);
        gateway.Requests.Select(r => r.RequestUri!.AbsolutePath).Should().Equal("/v1/jobs/j1", "/v1/jobs/j1");
    }

    [Fact]
    public async Task РезультатБайтами_РазбираетсяИзBase64()
    {
        var bytes = Convert.ToBase64String(new byte[] { 1, 2, 3 });
        var gateway = new StubGateway
        {
            Respond = _ => Json($$"""{"id":"j1","files":[{"contentType":"image/png","bytes":"{{bytes}}"}]}"""),
        };
        var client = Build(gateway);

        var result = await client.GetResultAsync("j1", CancellationToken.None);

        result.Files.Should().ContainSingle();
        result.Files[0].Bytes.Should().Equal(new byte[] { 1, 2, 3 });
        result.Files[0].ContentType.Should().Be("image/png");
    }
}