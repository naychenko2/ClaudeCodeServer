using System.Net;
using System.Text;
using ClaudeHomeServer.Services.Images.LocalMedia;
using ClaudeHomeServer.Services.Media;
using ClaudeHomeServer.Tests.Helpers;
using FluentAssertions;
using Microsoft.Extensions.Logging.Abstractions;

namespace ClaudeHomeServer.Tests.Services;

// М4: удалённый адаптер видео (шов ILocalVideoMedia поверх медиа-шлюза v2): постановка,
// опрос, результат, отмена. Ответ шлюза НЕДОВЕРЕННЫЙ: битый JSON, лишние файлы, результат
// выше потолка, неизвестное состояние — отказ задачи с текстом, не исключение наружу.
// Фейковый обработчик — как у MediaGatewayClientTests: живой шлюз тесты не дёргают.
public class RemoteVideoMediaAdapterTests : IDisposable
{
    private readonly string _dir = Path.Combine(Path.GetTempPath(), "ccs_media_gw_video_" + Guid.NewGuid().ToString("N"));

    public void Dispose()
    {
        if (Directory.Exists(_dir)) Directory.Delete(_dir, recursive: true);
        GC.SuppressFinalize(this);
    }

    // Фейковый шлюз: ответы настраиваются тестом, запросы копятся для проверок
    private sealed class StubGateway : HttpMessageHandler
    {
        public List<string> Requests { get; } = [];
        public Func<HttpRequestMessage, HttpResponseMessage> Respond { get; set; } = _ => Json("{}");
        public Exception? Throw { get; set; }

        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
        {
            Requests.Add($"{request.Method} {request.RequestUri!.PathAndQuery}");
            if (Throw is not null) throw Throw;
            return Task.FromResult(Respond(request));
        }
    }

    private static HttpResponseMessage Json(string body, HttpStatusCode status = HttpStatusCode.OK) =>
        new(status) { Content = new StringContent(body, Encoding.UTF8, "application/json") };

    private RemoteVideoMediaAdapter Adapter(StubGateway gateway,
        string mode = LocalMediaProviderSettings.ModeGateway)
    {
        Directory.CreateDirectory(_dir);
        var store = new LocalMediaProviderSettingsStore(_dir);
        store.Save(new LocalMediaProviderSettings(mode,
            mode == LocalMediaProviderSettings.ModeGateway ? "https://gw.test" : ""));
        return new RemoteVideoMediaAdapter(
            new MediaGatewayClient(new FakeComfyFactory(gateway), store),
            store, log: NullLogger<RemoteVideoMediaAdapter>.Instance);
    }

    private static LocalVideoRequest Scene(int seconds = 5, string size = "full", bool? fast = null) =>
        new("идёт снег", LocalMediaTestImages.Png(1344, 768), null, seconds, size, fast, Seed: 7);

    private static string B64(byte[] bytes) => Convert.ToBase64String(bytes);

    // ─── постановка → опрос → результат ────────────────────────────────────────

    [Fact]
    public async Task Постановка_Опрос_РоликИзОтветаШлюза()
    {
        var mp4 = new byte[] { 1, 2, 3, 4 };
        var gateway = new StubGateway { Respond = request =>
        {
            var path = request.RequestUri!.AbsolutePath;
            return request.Method == HttpMethod.Post && path == "/v1/video/jobs"
                ? Json("""{"id":"gw-v1"}""")
                : Json($$"""{"id":"gw-v1","state":"completed","files":[{"contentType":"video/mp4","bytes":"{{B64(mp4)}}","hasSound":true,"width":1344,"height":768}]}""");
        }};
        var adapter = Adapter(gateway);

        var submitted = await adapter.SubmitAsync(Scene(), default);
        submitted.Ticket.Should().Be("gw-v1", "тикет — id задачи ШЛЮЗА");

        var poll = await adapter.PollAsync("gw-v1", default);
        poll.State.Should().Be(LocalVideoState.Completed);
        poll.File!.Bytes.Should().Equal(mp4);
        poll.File.ContentType.Should().Be("video/mp4");
        poll.File.Extension.Should().Be(".mp4");
        poll.File.HasSound.Should().BeTrue("HasSound берётся из ответа шлюза");
        poll.File.Width.Should().Be(1344);
        poll.File.Height.Should().Be(768);
    }

    [Fact]
    public async Task Опрос_Running_ПрогрессИПозицияОчереди()
    {
        var gateway = new StubGateway
        {
            Respond = _ => Json("""{"id":"gw-v1","state":"running","queuePosition":2,"percent":0.5}"""),
        };
        var adapter = Adapter(gateway);

        var poll = await adapter.PollAsync("gw-v1", default);

        poll.State.Should().Be(LocalVideoState.Running);
        poll.QueuePosition.Should().Be(2);
        poll.Percent.Should().Be(0.5);
        poll.Error.Should().BeNull();
    }

    // ─── отмена и запоздавший ответ ───────────────────────────────────────────

    [Fact]
    public async Task Отмена_ЗатемОпрос_ОтменённаяЗадачаНеОживаетЗапоздавшимОтветом()
    {
        var mp4 = new byte[] { 9 };
        // Шлюз «завершил» задачу: запоздавший ответ не должен оживлять отменённую
        var gateway = new StubGateway { Respond = request =>
        {
            var path = request.RequestUri!.AbsolutePath;
            return request.Method == HttpMethod.Delete
                ? new HttpResponseMessage(HttpStatusCode.NoContent)
                : Json($$"""{"id":"gw-v1","state":"completed","files":[{"contentType":"video/mp4","bytes":"{{B64(mp4)}}"}]}""");
        }};
        var adapter = Adapter(gateway);

        (await adapter.CancelAsync("gw-v1", default)).Should().BeTrue();
        var poll = await adapter.PollAsync("gw-v1", default);

        poll.State.Should().Be(LocalVideoState.Failed, "отменённая задача не становится «готовой»");
        poll.Error.Should().Contain("отменена");
        gateway.Requests.Should().NotContain(r => r.StartsWith("GET", StringComparison.Ordinal),
            "после отмены шлюз не опрашиваем: состояние берётся из памяти адаптера");
    }

    // ─── недоверенный ответ: отказ текстом, без исключений ────────────────────

    [Fact]
    public async Task БитыйJson_Опрос_ОтказТекстомБезИсключения()
    {
        var gateway = new StubGateway
        {
            Respond = _ => new HttpResponseMessage(HttpStatusCode.OK)
                { Content = new StringContent("не json {{{", Encoding.UTF8, "application/json") },
        };
        var adapter = Adapter(gateway);

        var poll = await adapter.PollAsync("gw-v1", default);

        poll.State.Should().Be(LocalVideoState.Failed, "битый JSON — отказ задачи с текстом, не исключение");
        poll.Error.Should().NotBeNullOrEmpty();
    }

    [Fact]
    public async Task РезультатСвышеПотолка_502ResultTooLarge_ПонятныйОтказ()
    {
        // Шлюз (М3) на ролик больше 64 МиБ отвечает 502 result_too_large — не «недоступен»
        var gateway = new StubGateway
        {
            Respond = _ => Json("""{"code":"result_too_large","message":"ролик 80 МиБ"}""",
                HttpStatusCode.BadGateway),
        };
        var adapter = Adapter(gateway);

        var poll = await adapter.PollAsync("gw-v1", default);

        poll.State.Should().Be(LocalVideoState.Failed);
        poll.Error.Should().Contain("64 МиБ");
    }

    [Fact]
    public async Task НеизвестноеСостояние_ОтказТекстомБезИсключения()
    {
        var gateway = new StubGateway { Respond = _ => Json("""{"id":"gw-v1","state":"взрыв"}""") };
        var adapter = Adapter(gateway);

        var poll = await adapter.PollAsync("gw-v1", default);

        poll.State.Should().Be(LocalVideoState.Failed, "протокол v2 закрыт: чужое состояние — сбой контракта");
        poll.Error.Should().Contain("неожиданное состояние");
    }

    [Fact]
    public async Task ЛишниеФайлы_ОтказТекстом()
    {
        var gateway = new StubGateway
        {
            Respond = _ => Json("""{"id":"gw-v1","state":"completed","files":[{"contentType":"video/mp4","bytes":"AA=="},{"contentType":"video/mp4","bytes":"Bg=="}]}"""),
        };
        var adapter = Adapter(gateway);

        var poll = await adapter.PollAsync("gw-v1", default);

        poll.State.Should().Be(LocalVideoState.Failed, "у видео по контракту ровно один ролик");
        poll.Error.Should().Contain("вместо одного");
    }

    [Fact]
    public async Task ПустойРезультат_ОтказТекстом()
    {
        var gateway = new StubGateway { Respond = _ => Json("""{"id":"gw-v1","state":"completed"}""") };
        var adapter = Adapter(gateway);

        var poll = await adapter.PollAsync("gw-v1", default);

        poll.State.Should().Be(LocalVideoState.Failed);
        poll.Error.Should().Contain("не вернул ролик");
    }

    // ─── режим, сеть, лимиты ──────────────────────────────────────────────────

    [Fact]
    public async Task НеВРежимеШлюза_ПостановкаОтказБезЗапросов()
    {
        var gateway = new StubGateway();
        var adapter = Adapter(gateway, LocalMediaProviderSettings.ModeComfy);

        var submitted = await adapter.SubmitAsync(Scene(), default);

        submitted.Ticket.Should().BeNull();
        submitted.Error.Should().Contain("не в режиме шлюза");
        gateway.Requests.Should().BeEmpty();
    }

    [Fact]
    public async Task СетевойСбой_Постановка_BusyБезИсключения()
    {
        var gateway = new StubGateway { Throw = new HttpRequestException("соединение сброшено") };
        var adapter = Adapter(gateway);

        var submitted = await adapter.SubmitAsync(Scene(), default);

        submitted.Ticket.Should().BeNull();
        submitted.Busy.Should().BeTrue("сетевой отказ транзиентен — «попробуйте позже»");
        submitted.Error.Should().Contain("Попробуйте позже");
    }

    [Fact]
    public async Task ЛимитЧастоты_Опрос_ЗадачаЖиваWarning()
    {
        var gateway = new StubGateway { Respond = _ => Json("""{"code":"rate_limited"}""", (HttpStatusCode)429) };
        var adapter = Adapter(gateway);

        var poll = await adapter.PollAsync("gw-v1", default);

        poll.State.Should().Be(LocalVideoState.Running, "лимит частоты транзиентен, задача жива");
        poll.Warning.Should().Contain("Лимит частоты");
    }

    [Fact]
    public async Task Fast_ВнеПротокола_ОтказБезЗапросовВШлюз()
    {
        var gateway = new StubGateway();
        var adapter = Adapter(gateway);

        var submitted = await adapter.SubmitAsync(Scene(fast: true), default);

        submitted.Ticket.Should().BeNull();
        submitted.Error.Should().NotBeNull("«быстрый режим» вне протокола v2 — отказываем честно");
        gateway.Requests.Should().BeEmpty();
    }

    [Fact]
    public async Task FastFalse_ОбычныйРежим_ПостановкаУходитВШлюз()
    {
        // Контракт шва: fast=false — обычный режим (тело v2 поля fast не несёт),
        // null — умолчание настройки; отвергать нужно только fast=true
        var gateway = new StubGateway { Respond = request =>
        {
            var path = request.RequestUri!.AbsolutePath;
            return request.Method == HttpMethod.Post && path == "/v1/video/jobs"
                ? Json("""{"id":"gw-v1"}""")
                : Json("{}");
        }};
        var adapter = Adapter(gateway);

        var submitted = await adapter.SubmitAsync(Scene(fast: false), default);

        submitted.Ticket.Should().Be("gw-v1", "fast=false — обычный режим, заявка уходит шлюзу");
        gateway.Requests.Should().Contain("POST /v1/video/jobs");
    }

    [Fact]
    public async Task АпскейлИУлучшение_ВнеВерсии_ЧестныйОтказШва()
    {
        var gateway = new StubGateway();
        var adapter = Adapter(gateway);

        // Апскейл не переопределён: зовём через шов — работают умолчания интерфейса
        var seam = (ILocalVideoMedia)adapter;
        var upscale = await seam.SubmitUpscaleAsync("gw-v1", "1440p", default);
        upscale.Error.Should().NotBeNull("апскейл через шлюз — вне версии: отказ по умолчанию шва");
        seam.CanUpscale("gw-v1").Should().BeFalse();
        gateway.Requests.Should().BeEmpty();
    }

    // ─── живость и ETA ────────────────────────────────────────────────────────

    [Fact]
    public void ПервыйВызовAvailable_ПустойКеш_ЖдётПробу_НеДаётЛожногоОтказа()
    {
        // Ревью eb1ac391: первый вызов при пустом кеше отвечал умолчанием _alive=false —
        // ложный 409 «шлюз лежит» на первой проверке после рестарта. Ждём первую пробу
        // (потолок короткого таймаута) и отдаём настоящий вердикт живого шлюза v2
        var gateway = new StubGateway { Respond = request =>
        {
            var path = request.RequestUri!.AbsolutePath;
            return path switch
            {
                "/v1/health" => Json("""{"status":"ok","version":"2"}"""),
                _ => Json("{}"),
            };
        }};
        var adapter = Adapter(gateway);

        adapter.Available.Should().BeTrue("живой шлюз v2: первый вызов ждёт пробу, а не отвечает умолчанием");
    }

    [Fact]
    public async Task EtaSeconds_ИзСекцииVideoCapabilities()
    {
        var gateway = new StubGateway { Respond = request =>
        {
            var path = request.RequestUri!.PathAndQuery;
            return path switch
            {
                "/v1/health" => Json("""{"status":"ok","version":"2"}"""),
                "/v1/capabilities" => Json("""{"version":"2","models":[],"ops":[],"eta":[],"video":{"models":[],"eta":[{"model":"minimax-h3","seconds":5,"size":"full","etaSeconds":120}]}}"""),
                _ => Json("{}"),
            };
        }};
        var adapter = Adapter(gateway);

        _ = adapter.Available;
        if (adapter.Probing is { } probe) await probe.WaitAsync(TimeSpan.FromSeconds(10));

        adapter.Available.Should().BeTrue("шлюз v2 с секцией video: съёмка доступна");
        adapter.EtaSeconds(Scene()).Should().Be(120, "ETA — из таблицы шлюза по (модель, длительность, размер)");
        adapter.EtaSeconds(Scene(seconds: 7)).Should().BeNull("длительность не замерена");
    }

    [Fact]
    public async Task ШлюзV1_ВидеоНеДоступно()
    {
        // Окно перехода (ADR-044 §9): шлюз v1 жив и принимает health, но секции video
        // в capabilities нет — «живая» кнопка вела бы к 404 на /v1/video/jobs
        var gateway = new StubGateway { Respond = request =>
        {
            var path = request.RequestUri!.AbsolutePath;
            return path switch
            {
                "/v1/health" => Json("""{"status":"ok","version":"1"}"""),
                "/v1/capabilities" => Json("""{"version":"1","models":[],"ops":[],"eta":[]}"""),
                _ => Json("{}"),
            };
        }};
        var adapter = Adapter(gateway);

        _ = adapter.Available;
        if (adapter.Probing is { } probe) await probe.WaitAsync(TimeSpan.FromSeconds(10));

        adapter.Available.Should().BeFalse("шлюз v1 не умеет видео: ложная доступность — дефект R-М4");
        adapter.Configured.Should().BeTrue("поставщик заведён (режим gateway), даже если видео не умеет");
    }

    [Fact]
    public async Task ПостановкаПротивШлюзаV1_ОтказПротоколаV1БезЗапросовВШлюз()
    {
        var gateway = new StubGateway { Respond = request =>
        {
            var path = request.RequestUri!.AbsolutePath;
            return path switch
            {
                "/v1/health" => Json("""{"status":"ok","version":"1"}"""),
                "/v1/capabilities" => Json("""{"version":"1","models":[],"ops":[],"eta":[]}"""),
                _ => Json("{}"),
            };
        }};
        var adapter = Adapter(gateway);

        // Проба живости: версия «1» запоминается адаптером
        _ = adapter.Available;
        if (adapter.Probing is { } probe) await probe.WaitAsync(TimeSpan.FromSeconds(10));

        var submitted = await adapter.SubmitAsync(Scene(), default);

        submitted.Ticket.Should().BeNull();
        submitted.Error.Should().Contain("не поддерживает видео");
        submitted.Error.Should().Contain("протокол v1", "отказ честный, а не 404 «попробуйте позже»");
        gateway.Requests.Should().NotContain(r => r.StartsWith("POST", StringComparison.Ordinal),
            "против шлюза v1 в /v1/video/jobs не ходим: отказ до постановки");
    }

    [Fact]
    public async Task ЖивостьПоHealth_ШлюзЛег_НедоступенНоЗаведён()
    {
        var gateway = new StubGateway { Respond = _ => Json("", HttpStatusCode.InternalServerError) };
        var adapter = Adapter(gateway);

        _ = adapter.Available;
        if (adapter.Probing is { } probe) await probe.WaitAsync(TimeSpan.FromSeconds(10));

        adapter.Available.Should().BeFalse();
        adapter.Configured.Should().BeTrue("поставщик заведён (режим gateway), даже если шлюз лежит");
    }
}