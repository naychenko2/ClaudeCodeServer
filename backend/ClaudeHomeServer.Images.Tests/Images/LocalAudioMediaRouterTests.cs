using System.Net;
using System.Text;
using System.Text.Json.Nodes;
using ClaudeHomeServer.Services.Images.LocalMedia;
using ClaudeHomeServer.Services.Media;
using ClaudeHomeServer.Tests.Helpers;
using FluentAssertions;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;

namespace ClaudeHomeServer.Tests.Services;

// М6: маршрутизатор шва ILocalAudioMedia (по образцу LocalVideoMediaRouterTests): режим
// поставщика на каждый вызов — comfy → ComfyUI, gateway → медиа-шлюз, off → недоступно.
// Тикеты двух задач не смешиваются: опрос и отмена доигрывают на принявшей задаче
// реализации, даже если режим уже сменился. Фейковые обработчики — как у соседних тестов.
public class LocalAudioMediaRouterTests : IDisposable
{
    private readonly string _dir = Path.Combine(Path.GetTempPath(), "ccs_audio_router_" + Guid.NewGuid().ToString("N"));
    private readonly FakeComfy _comfy = new();
    private readonly StubGateway _gateway = new();

    public void Dispose()
    {
        if (Directory.Exists(_dir)) Directory.Delete(_dir, recursive: true);
        GC.SuppressFinalize(this);
    }

    // Фейковый медиа-шлюз v2: запросы копятся, ответы настраиваются тестом
    private sealed class StubGateway : HttpMessageHandler
    {
        private readonly object _gate = new();
        public List<string> Requests { get; } = [];

        public Func<HttpRequestMessage, HttpResponseMessage> Respond { get; set; } = request =>
        {
            var path = request.RequestUri!.PathAndQuery;
            return path switch
            {
                "/v1/health" => Json("""{"status":"ok","version":"2"}"""),
                "/v1/capabilities" => Json("""{"version":"2","models":[],"ops":[],"eta":[],"audio":{"ops":[{"op":"speech","engines":["qwen"]}]}}"""),
                "/v1/queue" => Json("""{"queueLength":1,"alive":true,"ownPositions":[]}"""),
                _ when request.Method == HttpMethod.Post && path == "/v1/audio/jobs" =>
                    Json("""{"id":"gw-1"}"""),
                _ => Json("{}"),
            };
        };

        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
        {
            // Гонка двух постановок: список запросов копится под локом
            lock (_gate) Requests.Add($"{request.Method} {request.RequestUri!.PathAndQuery}");
            return Task.FromResult(Respond(request));
        }

        public static HttpResponseMessage Json(string body, HttpStatusCode status = HttpStatusCode.OK) =>
            new(status) { Content = new StringContent(body, Encoding.UTF8, "application/json") };
    }

    private IConfiguration Config() => new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
    {
        ["DataPath"] = Path.Combine(_dir, "data", "projects.json"),
        ["LocalMedia:Enabled"] = "true",
        ["LocalMedia:AudioEnabled"] = "true",
        ["LocalMedia:ComfyUrl"] = "http://comfy.test:8188",
        ["LocalMedia:MaxComfyQueue"] = "4",
        ["LocalMedia:MaxAudioInputSeconds"] = "600",
    }).Build();

    private LocalMediaProviderSettingsStore Store(string mode)
    {
        Directory.CreateDirectory(_dir);
        var store = new LocalMediaProviderSettingsStore(_dir);
        store.Save(new LocalMediaProviderSettings(mode,
            mode == LocalMediaProviderSettings.ModeGateway ? "https://gw.test" : ""));
        return store;
    }

    private LocalAudioMediaAdapter LocalAudio(IConfiguration config, LocalMediaProviderSettingsStore store)
    {
        var client = new ComfyClient(new FakeComfyFactory(_comfy), config);
        var images = new LocalImageMediaAdapter(client, config, NullLogger<LocalImageMediaAdapter>.Instance,
            provider: store);
        return new LocalAudioMediaAdapter(client, config, images, NullLogger<LocalAudioMediaAdapter>.Instance);
    }

    private RemoteAudioMediaAdapter Remote(LocalMediaProviderSettingsStore store) =>
        new(new MediaGatewayClient(new FakeComfyFactory(_gateway), store), store,
            log: NullLogger<RemoteAudioMediaAdapter>.Instance);

    private static LocalAudioRequest Speech(string text) =>
        new(LocalAudioOp.Speech, Args: new JsonObject { ["text"] = text });

    // ─── c3: режим gateway — доступен и ведёт в шлюз; off — отказ без исключений ───

    [Fact]
    public async Task Роутер_GatewayДоступенВедётВШлюз_OffОтказБезИсключений()
    {
        var config = Config();
        var store = Store(LocalMediaProviderSettings.ModeGateway);
        var local = LocalAudio(config, store);
        var remote = Remote(store);
        var router = new LocalAudioMediaRouter(local, remote, store);

        // gateway: проба живости завершилась, роутер доступен, постановка идёт в шлюз
        _ = router.Available;
        if (remote.Probing is { } probe) await probe.WaitAsync(TimeSpan.FromSeconds(10));
        router.Available.Should().BeTrue("шлюз жив — звук доступен через шлюз");

        var submitted = await router.SubmitAsync(Speech("привет"), default);
        submitted.Ticket.Should().Be("gw-1");
        _gateway.Requests.Should().Contain("POST /v1/audio/jobs");

        // off: недоступно, постановка отказывает текстом, запросов никуда нет
        store.Save(new LocalMediaProviderSettings(LocalMediaProviderSettings.ModeOff, ""));
        router.Available.Should().BeFalse("режим off — звук выключен");
        router.Configured.Should().BeFalse();
        var gatewayBefore = _gateway.Requests.Count;
        var comfyBefore = _comfy.Requests.Count;

        var off = await router.SubmitAsync(Speech("привет"), default);
        off.Error.Should().NotBeNull("режим off — генерация недоступна");
        off.Busy.Should().BeFalse("отказ режима — не «очередь занята»");
        _gateway.Requests.Count.Should().Be(gatewayBefore, "в off в шлюз не ходим");
        _comfy.Requests.Count.Should().Be(comfyBefore, "в off в ComfyUI не ходим");
    }

    // ─── comfy: задача уходит в ComfyUI и доигрывается там ─────────────────────

    [Fact]
    public async Task Роутер_ComfyВедётВComfyUI_ФайлыСобираются()
    {
        var config = Config();
        var store = Store(LocalMediaProviderSettings.ModeComfy);
        var local = LocalAudio(config, store);
        var remote = Remote(store);
        var router = new LocalAudioMediaRouter(local, remote, store);

        var submitted = await router.SubmitAsync(Speech("лес-ме-тош-но"), default);
        submitted.Ticket.Should().Be("prompt-1", "режим comfy — локальный ComfyUI");
        _comfy.Requests.Should().Contain("POST /prompt");
        _gateway.Requests.Should().BeEmpty("в режиме comfy шлюз не трогаем");

        var mp3 = new byte[] { 7, 8, 9 };
        _comfy.CompleteAudio(submitted.Ticket!, [], ("song_00001_.mp3", mp3));
        var poll = await router.PollAsync(submitted.Ticket!, default);

        poll.State.Should().Be(LocalAudioState.Completed);
        poll.Files.Should().HaveCount(1);
        poll.Files[0].Bytes.Should().Equal(mp3);
        poll.Files[0].Role.Should().Be(LocalAudioRoles.Main);
    }

    // ─── тикеты двух задач не смешиваются при смене режима ─────────────────────

    [Fact]
    public async Task ДвеЗадачи_ТикетыНеСмешиваются_ОпросКаждогоСвойРезультат()
    {
        var config = Config();
        var store = Store(LocalMediaProviderSettings.ModeComfy);
        var local = LocalAudio(config, store);
        var remote = Remote(store);
        var router = new LocalAudioMediaRouter(local, remote, store);

        // Задача A поставлена в comfy: тикет prompt-1
        var a = await router.SubmitAsync(Speech("песня"), default);
        a.Ticket.Should().Be("prompt-1");

        // Смена режима на gateway, задача B: тикет gw-1. Обе задачи «в полёте» одновременно
        store.Save(new LocalMediaProviderSettings(LocalMediaProviderSettings.ModeGateway, "https://gw.test"));
        var mp3B = new byte[] { 4, 5 };
        _gateway.Respond = request =>
        {
            var path = request.RequestUri!.PathAndQuery;
            return request.Method == HttpMethod.Post && path == "/v1/audio/jobs"
                ? StubGateway.Json("""{"id":"gw-1"}""")
                : path == "/v1/audio/jobs/gw-1"
                    ? StubGateway.Json("""{"id":"gw-1","state":"completed"}""")
                    : path == "/v1/audio/jobs/gw-1/result"
                        ? StubGateway.Json($$"""{"id":"gw-1","files":[{"contentType":"audio/mpeg","bytes":"{{Convert.ToBase64String(mp3B)}}","role":"main"}]}""")
                        : StubGateway.Json("{}");
        };
        var b = await router.SubmitAsync(Speech("озвучка"), default);
        b.Ticket.Should().Be("gw-1");

        // Каждая задача завершается на СВОЁМ поставщике
        var mp3A = new byte[] { 1, 2 };
        _comfy.CompleteAudio(a.Ticket!, [], ("song_00001_.mp3", mp3A));

        // Опрос A доигрывает в ComfyUI (маршрут запомнен по тикету), а не в шлюзе
        var pollA = await router.PollAsync("prompt-1", default);
        pollA.State.Should().Be(LocalAudioState.Completed,
            "задача A поставлена в comfy — её опрос доигрывает там, даже если режим сменился");
        pollA.Files[0].Bytes.Should().Equal(mp3A);

        // Опрос B — в шлюз, свой результат
        var pollB = await router.PollAsync("gw-1", default);
        pollB.State.Should().Be(LocalAudioState.Completed);
        pollB.Files[0].Bytes.Should().Equal(mp3B);
    }

    // ─── гонка двух одновременных постановок — две независимые заявки ──────────

    [Fact]
    public async Task ГонкаДвухПостановок_ДваНезависимыхТикета_КаждыйОпросСвойРезультат()
    {
        var config = Config();
        var store = Store(LocalMediaProviderSettings.ModeGateway);
        var local = LocalAudio(config, store);
        var remote = Remote(store);
        var router = new LocalAudioMediaRouter(local, remote, store);

        var mp3A = new byte[] { 1 };
        var mp3B = new byte[] { 2 };
        var n = 0;
        _gateway.Respond = request =>
        {
            var path = request.RequestUri!.PathAndQuery;
            if (request.Method == HttpMethod.Post && path == "/v1/audio/jobs")
                return StubGateway.Json($$"""{"id":"gw-{{Interlocked.Increment(ref n)}}"}""");
            return path switch
            {
                "/v1/audio/jobs/gw-1" => StubGateway.Json("""{"id":"gw-1","state":"completed"}"""),
                "/v1/audio/jobs/gw-1/result" => StubGateway.Json(
                    $$"""{"id":"gw-1","files":[{"contentType":"audio/mpeg","bytes":"{{Convert.ToBase64String(mp3A)}}","role":"main"}]}"""),
                "/v1/audio/jobs/gw-2" => StubGateway.Json("""{"id":"gw-2","state":"completed"}"""),
                "/v1/audio/jobs/gw-2/result" => StubGateway.Json(
                    $$"""{"id":"gw-2","files":[{"contentType":"audio/mpeg","bytes":"{{Convert.ToBase64String(mp3B)}}","role":"main"}]}"""),
                _ => StubGateway.Json("{}"),
            };
        };

        // Песня и озвучка ставятся ОДНОВРЕМЕННО: две независимые заявки, тикеты не смешиваются
        var results = await Task.WhenAll(
            router.SubmitAsync(Speech("песня"), default),
            router.SubmitAsync(Speech("озвучка"), default));
        var a = results[0];
        var b = results[1];

        var tickets = new[] { a.Ticket, b.Ticket };
        tickets.Should().OnlyHaveUniqueItems("две задачи — две независимые заявки");
        tickets.Should().Contain("gw-1").And.Contain("gw-2");

        // Опрос каждого тикета возвращает его собственный результат
        var pollA = await router.PollAsync(a.Ticket!, default);
        var pollB = await router.PollAsync(b.Ticket!, default);
        pollA.State.Should().Be(LocalAudioState.Completed);
        pollB.State.Should().Be(LocalAudioState.Completed);
        pollA.Files[0].Bytes.Should().Equal(a.Ticket == "gw-1" ? mp3A : mp3B);
        pollB.Files[0].Bytes.Should().Equal(b.Ticket == "gw-1" ? mp3A : mp3B);
    }
}