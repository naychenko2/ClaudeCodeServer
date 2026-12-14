using System.Net;
using System.Text;
using ClaudeHomeServer.Services.Images.LocalMedia;
using ClaudeHomeServer.Services.Media;
using ClaudeHomeServer.Tests.Helpers;
using FluentAssertions;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;

namespace ClaudeHomeServer.Tests.Services;

// М4: маршрутизатор шва ILocalVideoMedia (по образцу LocalImageMediaRouterTests): режим
// поставщика на каждый вызов — comfy → ComfyUI, gateway → медиа-шлюз, off → недоступно.
// Тикеты двух сцен не смешиваются: опрос и отмена доигрывают на принявшей задаче реализации,
// даже если режим уже сменился. Фейковые обработчики — как у соседних тестов роутера картинок.
public class LocalVideoMediaRouterTests : IDisposable
{
    private readonly string _dir = Path.Combine(Path.GetTempPath(), "ccs_video_router_" + Guid.NewGuid().ToString("N"));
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
                "/v1/capabilities" => Json("""{"version":"2","models":[],"ops":[],"eta":[]}"""),
                "/v1/queue" => Json("""{"queueLength":1,"alive":true,"ownPositions":[]}"""),
                _ when request.Method == HttpMethod.Post && path == "/v1/video/jobs" =>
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

    private IConfiguration Config(bool sana25Enabled = false) => new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
    {
        ["DataPath"] = Path.Combine(_dir, "data", "projects.json"),
        ["LocalMedia:Enabled"] = "true",
        ["LocalMedia:ComfyUrl"] = "http://comfy.test:8188",
        ["LocalMedia:MaxVideoSeconds"] = "10",
        ["LocalMedia:Sana25Enabled"] = sana25Enabled ? "true" : "false",
    }).Build();

    private LocalMediaProviderSettingsStore Store(string mode)
    {
        Directory.CreateDirectory(_dir);
        var store = new LocalMediaProviderSettingsStore(_dir);
        store.Save(new LocalMediaProviderSettings(mode,
            mode == LocalMediaProviderSettings.ModeGateway ? "https://gw.test" : ""));
        return store;
    }

    private LocalVideoMediaAdapter LocalVideo(IConfiguration config, LocalMediaProviderSettingsStore store)
    {
        var client = new ComfyClient(new FakeComfyFactory(_comfy), config);
        var images = new LocalImageMediaAdapter(client, config, NullLogger<LocalImageMediaAdapter>.Instance,
            provider: store);
        return new LocalVideoMediaAdapter(client, config, images, NullLogger<LocalVideoMediaAdapter>.Instance);
    }

    private RemoteVideoMediaAdapter Remote(LocalMediaProviderSettingsStore store) =>
        new(new MediaGatewayClient(new FakeComfyFactory(_gateway), store), store,
            log: NullLogger<RemoteVideoMediaAdapter>.Instance);

    private static LocalVideoRequest Scene() =>
        new("идёт снег", LocalMediaTestImages.Png(1344, 768), null, 5, "full", Seed: 7);

    // ─── c3: режим gateway — доступен и ведёт в шлюз; off — отказ без исключений ───

    [Fact]
    public async Task Роутер_GatewayДоступенВедётВШлюз_OffОтказБезИсключений()
    {
        var config = Config();
        var store = Store(LocalMediaProviderSettings.ModeGateway);
        var local = LocalVideo(config, store);
        var remote = Remote(store);
        var router = new LocalVideoMediaRouter(local, remote, store);

        // gateway: проба живости завершилась, роутер доступен, постановка идёт в шлюз
        _ = router.Available;
        if (remote.Probing is { } probe) await probe.WaitAsync(TimeSpan.FromSeconds(10));
        router.Available.Should().BeTrue("шлюз жив — видео доступно через шлюз");

        var submitted = await router.SubmitAsync(Scene(), default);
        submitted.Ticket.Should().Be("gw-1");
        _gateway.Requests.Should().Contain("POST /v1/video/jobs");

        // off: недоступно, постановка отказывает текстом, запросов никуда нет
        store.Save(new LocalMediaProviderSettings(LocalMediaProviderSettings.ModeOff, ""));
        router.Available.Should().BeFalse("режим off — съёмка выключена");
        router.Configured.Should().BeFalse();
        var gatewayBefore = _gateway.Requests.Count;
        var comfyBefore = _comfy.Requests.Count;

        var off = await router.SubmitAsync(Scene(), default);
        off.Error.Should().NotBeNull("режим off — генерация недоступна");
        off.Busy.Should().BeFalse("отказ режима — не «очередь занята»");
        _gateway.Requests.Count.Should().Be(gatewayBefore, "в off в шлюз не ходим");
        _comfy.Requests.Count.Should().Be(comfyBefore, "в off в ComfyUI не ходим");
    }

    // ─── comfy: задача уходит в ComfyUI и доигрывается там ─────────────────────

    [Fact]
    public async Task Роутер_ComfyВедётВComfyUI_РоликСобирается()
    {
        var config = Config();
        var store = Store(LocalMediaProviderSettings.ModeComfy);
        var local = LocalVideo(config, store);
        var remote = Remote(store);
        var router = new LocalVideoMediaRouter(local, remote, store);

        var submitted = await router.SubmitAsync(Scene(), default);
        submitted.Ticket.Should().Be("prompt-1", "режим comfy — локальный ComfyUI");
        _comfy.Requests.Should().Contain("POST /prompt");
        _gateway.Requests.Should().BeEmpty("в режиме comfy шлюз не трогаем");

        var mp4 = LocalMediaTestImages.Mp4(1344, 768, 5.1);
        _comfy.CompleteVideo(submitted.Ticket!, "job-a", mp4);
        var poll = await router.PollAsync(submitted.Ticket!, default);

        poll.State.Should().Be(LocalVideoState.Completed);
        poll.File!.Bytes.Should().Equal(mp4);
    }

    // ─── c2: тикеты двух сцен не смешиваются при смене режима ─────────────────

    [Fact]
    public async Task ДвеСцены_ТикетыНеСмешиваются_ОпросКаждогоСвойРезультат()
    {
        var config = Config();
        var store = Store(LocalMediaProviderSettings.ModeComfy);
        var local = LocalVideo(config, store);
        var remote = Remote(store);
        var router = new LocalVideoMediaRouter(local, remote, store);

        // Сцена A поставлена в comfy: тикет prompt-1
        var a = await router.SubmitAsync(Scene(), default);
        a.Ticket.Should().Be("prompt-1");

        // Смена режима на gateway, сцена B: тикет gw-1. Обе сцены «в полёте» одновременно
        store.Save(new LocalMediaProviderSettings(LocalMediaProviderSettings.ModeGateway, "https://gw.test"));
        var mp4B = LocalMediaTestImages.Mp4(1344, 768, 5.2);
        _gateway.Respond = request =>
        {
            var path = request.RequestUri!.PathAndQuery;
            return request.Method == HttpMethod.Post && path == "/v1/video/jobs"
                ? StubGateway.Json("""{"id":"gw-1"}""")
                : path == "/v1/video/jobs/gw-1"
                    ? StubGateway.Json($$"""{"id":"gw-1","state":"completed","files":[{"contentType":"video/mp4","bytes":"{{Convert.ToBase64String(mp4B)}}"}]}""")
                    : StubGateway.Json("{}");
        };
        var b = await router.SubmitAsync(Scene(), default);
        b.Ticket.Should().Be("gw-1");

        // Каждая сцена завершается на СВОЁМ поставщике
        var mp4A = LocalMediaTestImages.Mp4(1344, 768, 5.1);
        _comfy.CompleteVideo(a.Ticket!, "job-a", mp4A);

        // Опрос A доигрывает в ComfyUI (маршрут запомнен по тикету), а не в шлюзе
        var pollA = await router.PollAsync("prompt-1", default);
        pollA.State.Should().Be(LocalVideoState.Completed,
            "сцена A поставлена в comfy — её опрос доигрывает там, даже если режим сменился");
        pollA.File!.Bytes.Should().Equal(mp4A);

        // Опрос B — в шлюз, свой результат
        var pollB = await router.PollAsync("gw-1", default);
        pollB.State.Should().Be(LocalVideoState.Completed);
        pollB.File!.Bytes.Should().Equal(mp4B);
    }

    // ─── c2: гонка двух одновременных постановок — две независимые заявки ──────

    [Fact]
    public async Task ГонкаДвухПостановок_ДваНезависимыхТикета_КаждыйОпросСвойРезультат()
    {
        var config = Config();
        var store = Store(LocalMediaProviderSettings.ModeGateway);
        var local = LocalVideo(config, store);
        var remote = Remote(store);
        var router = new LocalVideoMediaRouter(local, remote, store);

        var mp4A = new byte[] { 1 };
        var mp4B = new byte[] { 2 };
        var n = 0;
        _gateway.Respond = request =>
        {
            var path = request.RequestUri!.PathAndQuery;
            if (request.Method == HttpMethod.Post && path == "/v1/video/jobs")
                return StubGateway.Json($$"""{"id":"gw-{{Interlocked.Increment(ref n)}}"}""");
            return path switch
            {
                "/v1/video/jobs/gw-1" => StubGateway.Json(
                    $$"""{"id":"gw-1","state":"completed","files":[{"contentType":"video/mp4","bytes":"{{Convert.ToBase64String(mp4A)}}"}]}"""),
                "/v1/video/jobs/gw-2" => StubGateway.Json(
                    $$"""{"id":"gw-2","state":"completed","files":[{"contentType":"video/mp4","bytes":"{{Convert.ToBase64String(mp4B)}}"}]}"""),
                _ => StubGateway.Json("{}"),
            };
        };

        // Две сцены ставятся ОДНОВРЕМЕННО: две независимые заявки, тикеты не смешиваются
        var results = await Task.WhenAll(
            router.SubmitAsync(Scene(), default),
            router.SubmitAsync(Scene(), default));
        var a = results[0];
        var b = results[1];

        var tickets = new[] { a.Ticket, b.Ticket };
        tickets.Should().OnlyHaveUniqueItems("две сцены — две независимые заявки");
        tickets.Should().Contain("gw-1").And.Contain("gw-2");

        // Опрос каждого тикета возвращает его собственный результат
        var pollA = await router.PollAsync(a.Ticket!, default);
        var pollB = await router.PollAsync(b.Ticket!, default);
        pollA.State.Should().Be(LocalVideoState.Completed);
        pollB.State.Should().Be(LocalVideoState.Completed);
        pollA.File!.Bytes.Should().Equal(a.Ticket == "gw-1" ? mp4A : mp4B);
        pollB.File!.Bytes.Should().Equal(b.Ticket == "gw-1" ? mp4A : mp4B);
    }

    // ─── дефект 1a3d228a: Installed пробрасывается — ручные модели видны в каталоге только у comfy ───

    [Fact]
    public void Роутер_InstalledПробрасываетТумблерSana_ТолькоВComfyРежиме()
    {
        // Тумблер включён, режим comfy: модель установлена на стенде. Шов — как его отдаёт DI
        // (LocalMediaRegistration): вызов через интерфейс, это путь продакшена
        var store = Store(LocalMediaProviderSettings.ModeComfy);
        ILocalVideoMedia router = new LocalVideoMediaRouter(LocalVideo(Config(sana25Enabled: true), store), Remote(store), store);
        router.Installed(LocalVideoModels.Sana25).Should().BeTrue("тумблер включён и режим comfy — модель видна в каталоге");

        // Не comfy: площадной шлюз ручные модели не несёт — в адаптер не идём
        store.Save(new LocalMediaProviderSettings(LocalMediaProviderSettings.ModeGateway, "https://gw.test"));
        router.Installed(LocalVideoModels.Sana25).Should().BeFalse("режим gateway — Installed только у своего ComfyUI");

        // Тумблер выключен: в comfy модель тоже не установлена
        store.Save(new LocalMediaProviderSettings(LocalMediaProviderSettings.ModeComfy, ""));
        ILocalVideoMedia offRouter = new LocalVideoMediaRouter(LocalVideo(Config(), store), Remote(store), store);
        offRouter.Installed(LocalVideoModels.Sana25).Should().BeFalse("Sana25Enabled не выставлен — модели в каталоге нет");
    }
}