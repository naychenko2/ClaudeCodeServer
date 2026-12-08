using System.Net;
using System.Text;
using ClaudeHomeServer.Services.ImageEditor;
using ClaudeHomeServer.Services.Images.LocalMedia;
using ClaudeHomeServer.Services.Media;
using ClaudeHomeServer.Tests.Helpers;
using FluentAssertions;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;

namespace ClaudeHomeServer.Tests.Services;

// К5: маршрутизатор шва ILocalImageMedia выбирает реализацию по режиму поставщика на каждый
// вызов; звук и видео получают конкретный локальный адаптер и в gateway видят Available=false;
// фоновые службы ComfyUI в gateway молчат, а снимок очереди панели берётся из GET /v1/queue.
public class LocalImageMediaRouterTests : IDisposable
{
    private readonly string _dir = Path.Combine(Path.GetTempPath(), "ccs_media_router_" + Guid.NewGuid().ToString("N"));
    private readonly FakeComfy _comfy = new();
    private readonly StubGateway _gateway = new();

    public void Dispose()
    {
        if (Directory.Exists(_dir)) Directory.Delete(_dir, recursive: true);
        GC.SuppressFinalize(this);
    }

    // Фейковый медиа-шлюз: запросы копятся, ответы настраиваются тестом
    private sealed class StubGateway : HttpMessageHandler
    {
        public List<string> Requests { get; } = [];

        public Func<HttpRequestMessage, HttpResponseMessage> Respond { get; set; } = request =>
        {
            var path = request.RequestUri!.PathAndQuery;
            return path switch
            {
                "/v1/health" => Json("""{"status":"ok","version":"1"}"""),
                "/v1/capabilities" => Json("""{"version":"1","models":[],"ops":[],"eta":[]}"""),
                "/v1/queue" => Json("""{"queueLength":3,"alive":true,"ownPositions":[]}"""),
                _ when request.Method == HttpMethod.Post && path == "/v1/jobs" =>
                    Json("""{"id":"gw-1"}"""),
                _ => Json("{}"),
            };
        };

        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
        {
            Requests.Add($"{request.Method} {request.RequestUri!.PathAndQuery}");
            return Task.FromResult(Respond(request));
        }

        private static HttpResponseMessage Json(string body) =>
            new(HttpStatusCode.OK) { Content = new StringContent(body, Encoding.UTF8, "application/json") };
    }

    private IConfiguration Config() => new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
    {
        ["DataPath"] = Path.Combine(_dir, "data", "projects.json"),
        ["LocalMedia:Enabled"] = "true",
        ["LocalMedia:AudioEnabled"] = "true",
        ["LocalMedia:ComfyUrl"] = "http://comfy.test:8188",
    }).Build();

    private LocalMediaProviderSettingsStore Store(string mode)
    {
        Directory.CreateDirectory(_dir);
        var store = new LocalMediaProviderSettingsStore(_dir);
        store.Save(new LocalMediaProviderSettings(mode, mode == LocalMediaProviderSettings.ModeGateway ? "https://gw.test" : ""));
        return store;
    }

    private ComfyClient Comfy(IConfiguration config) => new(new FakeComfyFactory(_comfy), config);

    private MediaGatewayClient Gateway() =>
        new(new FakeComfyFactory(_gateway), new LocalMediaProviderSettingsStore(_dir));

    private static LocalImageRequest Generate() => new(LocalImageOp.Generate, "кот на закате", [], "1:1", 1);

    private static LocalImageMediaRouter Router(LocalImageMediaAdapter local, RemoteImageMediaAdapter remote,
        LocalMediaProviderSettingsStore store) => new(local, remote, store);

    // ─── c3: выбор реализации по режиму на каждый вызов, без рестарта ─────────

    [Fact]
    public async Task Роутер_comfy_вComfyUI_gateway_вШлюз_off_отказ_сменаБезРестарта()
    {
        var config = Config();
        var store = Store(LocalMediaProviderSettings.ModeComfy);
        var local = new LocalImageMediaAdapter(Comfy(config), config, NullLogger<LocalImageMediaAdapter>.Instance,
            provider: store);
        var remote = new RemoteImageMediaAdapter(Gateway(), store, ledger: null, log: NullLogger<RemoteImageMediaAdapter>.Instance);
        var router = Router(local, remote, store);

        // comfy: задача уходит в ComfyUI
        var comfySubmit = await router.SubmitAsync(Generate(), default);
        comfySubmit.Ticket.Should().Be("prompt-1", "режим comfy — локальный ComfyUI");
        _comfy.Requests.Should().Contain("POST /prompt");
        _gateway.Requests.Should().BeEmpty("в режиме comfy шлюз не трогаем");

        // gateway: следующая задача — уже в шлюз, без рестарта
        store.Save(new LocalMediaProviderSettings(LocalMediaProviderSettings.ModeGateway, "https://gw.test"));
        var gatewaySubmit = await router.SubmitAsync(Generate(), default);
        gatewaySubmit.Ticket.Should().Be("gw-1", "режим gateway — медиа-шлюз");
        _gateway.Requests.Should().Contain("POST /v1/jobs");

        // Задача, поставленная в ComfyUI, доигрывает у ComfyUI даже после смены режима
        var beforePoll = _gateway.Requests.Count;
        await router.PollAsync(comfySubmit.Ticket!, default);
        _comfy.Requests.Should().Contain("GET /history/prompt-1");
        _gateway.Requests.Count.Should().Be(beforePoll, "опрос тикета ComfyUI в шлюз не уходит");

        // off: недоступно, ни одного запроса
        store.Save(new LocalMediaProviderSettings(LocalMediaProviderSettings.ModeOff, ""));
        var comfyBefore = _comfy.Requests.Count;
        var gatewayBefore = _gateway.Requests.Count;
        var offSubmit = await router.SubmitAsync(Generate(), default);
        offSubmit.Error.Should().NotBeNull("режим off — генерация недоступна");
        router.Configured.Should().BeFalse("режим off — поставщик не настроен");
        _comfy.Requests.Count.Should().Be(comfyBefore);
        _gateway.Requests.Count.Should().Be(gatewayBefore);
    }

    // ─── c1: звук и видео в gateway доступности не получают ───────────────────

    [Fact]
    public async Task ЗвукИВидео_ПослеПереключенияВGateway_Гаснут_И_НеОживают()
    {
        var config = Config();
        var store = Store(LocalMediaProviderSettings.ModeComfy);
        var comfy = Comfy(config);
        var images = new LocalImageMediaAdapter(comfy, config, NullLogger<LocalImageMediaAdapter>.Instance,
            provider: store);
        var audio = new LocalAudioMediaAdapter(comfy, config, images, NullLogger<LocalAudioMediaAdapter>.Instance);
        var video = new LocalVideoMediaAdapter(comfy, config, images, NullLogger<LocalVideoMediaAdapter>.Instance);

        // В режиме comfy ComfyUI жив — проба завершилась, адаптер доступен
        _ = images.Available;
        if (images.Probing is { } probe) await probe.WaitAsync(TimeSpan.FromSeconds(10));
        images.Available.Should().BeTrue("ComfyUI отвечает — локальный поставщик доступен");
        audio.Available.Should().BeTrue();
        video.Available.Should().BeTrue();

        // Переключение в gateway без рестарта: знание живости ComfyUI не «оживляет» звук и видео
        store.Save(new LocalMediaProviderSettings(LocalMediaProviderSettings.ModeGateway, "https://gw.test"));
        images.Available.Should().BeFalse("режим gateway — локальный адаптер недоступен");
        audio.Available.Should().BeFalse("звук через шлюз не идёт");
        video.Available.Should().BeFalse("видео через шлюз не идёт");
    }

    [Fact]
    public void ЗвукИВидео_ВGateway_AvailableFalse_БезЗапросовВШлюзИComfyUI()
    {
        var config = Config();
        var store = Store(LocalMediaProviderSettings.ModeGateway);
        var comfy = Comfy(config);
        var images = new LocalImageMediaAdapter(comfy, config, NullLogger<LocalImageMediaAdapter>.Instance,
            provider: store);
        var audio = new LocalAudioMediaAdapter(comfy, config, images, NullLogger<LocalAudioMediaAdapter>.Instance);
        var video = new LocalVideoMediaAdapter(comfy, config, images, NullLogger<LocalVideoMediaAdapter>.Instance);

        audio.Available.Should().BeFalse("звук через шлюз не идёт");
        video.Available.Should().BeFalse("видео через шлюз не идёт");
        images.Available.Should().BeFalse("локальный адаптер в режиме gateway недоступен");

        _gateway.Requests.Should().BeEmpty("доступность звука и видео шлюз не опрашивает");
        _comfy.Requests.Should().BeEmpty("в режиме gateway в ComfyUI не ходим");
    }

    // ─── c2: фоновые службы ComfyUI в gateway молчат ──────────────────────────

    [Fact]
    public async Task Монитор_ВGateway_СнимокИзV1Queue_И_ComfyUINeВызывается()
    {
        var config = Config();
        var store = Store(LocalMediaProviderSettings.ModeGateway);
        var monitor = new ComfyQueueMonitor(Comfy(config), new ComfyPromptLedger(), config,
            NullLogger<ComfyQueueMonitor>.Instance, time: null, gateway: Gateway(), provider: store);

        monitor.Touch();
        await monitor.TickAsync(default);

        _comfy.Requests.Should().BeEmpty("в режиме gateway ComfyUI не опрашиваем");
        _gateway.Requests.Should().Contain("GET /v1/queue");
        monitor.Snapshot.Should().NotBeNull();
        monitor.Snapshot!.GatewayQueueLength.Should().Be(3, "длина очереди — из снимка шлюза");
        monitor.Down.Should().BeFalse();
    }

    [Fact]
    public async Task Монитор_ВOff_ComfyUINeВызывается()
    {
        var config = Config();
        var store = Store(LocalMediaProviderSettings.ModeOff);
        var monitor = new ComfyQueueMonitor(Comfy(config), new ComfyPromptLedger(), config,
            NullLogger<ComfyQueueMonitor>.Instance, time: null, gateway: Gateway(), provider: store);

        monitor.Touch();
        await monitor.TickAsync(default);

        _comfy.Requests.Should().BeEmpty("в режиме off ComfyUI не опрашиваем");
        _gateway.Requests.Should().BeEmpty("в режиме off шлюз не опрашиваем");
    }

    [Fact]
    public async Task Слушатель_ВGateway_СокетНеОткрывается()
    {
        var config = Config();
        var store = Store(LocalMediaProviderSettings.ModeGateway);
        var jobStore = new LocalMediaJobStore(config);
        // Активная задача есть — без гейта режима слушатель пошёл бы подключаться
        jobStore.Add(new LocalMediaJob
        {
            Id = "lm_" + new string('a', 32), OwnerId = "o", PromptId = "prompt-1", Status = LocalMediaStatuses.Running,
        });
        var tracker = new ComfyProgressTracker(jobStore);
        var connects = 0;
        var listener = new ComfyProgressListener(tracker, jobStore, config, NullLogger<ComfyProgressListener>.Instance,
            provider: store)
        {
            IdleDelay = TimeSpan.FromMilliseconds(20),
            Connect = (_, _) =>
            {
                Interlocked.Increment(ref connects);
                throw new InvalidOperationException("сокет в режиме gateway не открывается");
            },
        };

        await listener.StartAsync(default);
        try
        {
            await listener.FirstIdle.WaitAsync(TimeSpan.FromSeconds(15));
        }
        finally
        {
            await listener.StopAsync(default);
        }

        connects.Should().Be(0, "в режиме gateway сокета ComfyUI нет");
        _comfy.Requests.Should().BeEmpty();
    }

    [Fact]
    public async Task Коллектор_ВGateway_ComfyUINeВызывается()
    {
        var config = Config();
        var store = Store(LocalMediaProviderSettings.ModeGateway);
        var jobStore = new LocalMediaJobStore(config);
        // Активная задача есть — без гейта режима сбор пошёл бы опрашивать ComfyUI
        jobStore.Add(new LocalMediaJob
        {
            Id = "lm_" + new string('b', 32), OwnerId = "o", PromptId = "prompt-2", Status = LocalMediaStatuses.Running,
        });
        var service = new LocalMediaService(Comfy(config), jobStore, new FakeProjectAccess(), config,
            NullLogger<LocalMediaService>.Instance);
        var collector = new LocalMediaCollector(service, new LocalMediaCleanup(jobStore,
            NullLogger<LocalMediaCleanup>.Instance), NullLogger<LocalMediaCollector>.Instance, provider: store);

        await collector.StartAsync(default);
        try
        {
            await collector.FirstPass.WaitAsync(TimeSpan.FromSeconds(15));
        }
        finally
        {
            await collector.StopAsync(default);
        }

        _comfy.Requests.Should().BeEmpty("в режиме gateway цикл сбора ComfyUI не трогает");
    }

    // ─── c4: FacePose/DetectFaces в gateway — «не поддерживается» ─────────────

    [Fact]
    public async Task Лица_ВGateway_НеПоддерживается_БезЗапросов()
    {
        var config = Config();
        var store = Store(LocalMediaProviderSettings.ModeGateway);
        var local = new LocalImageMediaAdapter(Comfy(config), config, NullLogger<LocalImageMediaAdapter>.Instance,
            provider: store);
        var remote = new RemoteImageMediaAdapter(Gateway(), store, ledger: null, log: NullLogger<RemoteImageMediaAdapter>.Instance);
        var router = Router(local, remote, store);

        var pose = await router.FacePoseAsync([LocalMediaTestImages.Png(8, 8)], default);
        pose.Error.Should().NotBeNull("ракурс через шлюз не считается");
        pose.Busy.Should().BeFalse();

        var faces = await router.DetectFacesAsync(LocalMediaTestImages.Png(8, 8), default);
        faces.Error.Should().NotBeNull("детекция лиц через шлюз не считается");
        faces.Busy.Should().BeFalse();

        _comfy.Requests.Should().BeEmpty("узлы ComfyUI в gateway не вызываются");
    }
}
