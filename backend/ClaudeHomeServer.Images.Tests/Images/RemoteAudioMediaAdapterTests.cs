using System.Net;
using System.Text;
using System.Text.Json.Nodes;
using ClaudeHomeServer.Services.Images.LocalMedia;
using ClaudeHomeServer.Services.Media;
using ClaudeHomeServer.Tests.Helpers;
using FluentAssertions;
using Microsoft.Extensions.Logging.Abstractions;

namespace ClaudeHomeServer.Tests.Services;

// М6: удалённый адаптер звука (шов ILocalAudioMedia поверх медиа-шлюза v2): постановка,
// опрос, результат отдельной ручкой, отмена. Ответ шлюза НЕДОВЕРЕННЫЙ: битый JSON,
// неизвестное состояние, чужая роль файла — отказ задачи с текстом, не исключение наружу.
// Фейковый обработчик — как у RemoteVideoMediaAdapterTests: живой шлюз тесты не дёргают.
public class RemoteAudioMediaAdapterTests : IDisposable
{
    private readonly string _dir = Path.Combine(Path.GetTempPath(), "ccs_media_gw_audio_" + Guid.NewGuid().ToString("N"));

    public void Dispose()
    {
        if (Directory.Exists(_dir)) Directory.Delete(_dir, recursive: true);
        GC.SuppressFinalize(this);
    }

    // Фейковый шлюз: ответы настраиваются тестом, запросы копятся для проверок
    private sealed class StubGateway : HttpMessageHandler
    {
        private readonly object _gate = new();
        public List<string> Requests { get; } = [];
        public List<string> Bodies { get; } = [];
        public Func<HttpRequestMessage, HttpResponseMessage> Respond { get; set; } = _ => Json("{}");
        public Exception? Throw { get; set; }

        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
        {
            // Гонка двух постановок: список запросов копится под локом
            lock (_gate)
            {
                Requests.Add($"{request.Method} {request.RequestUri!.PathAndQuery}");
                if (request.Content is not null) Bodies.Add(request.Content.ReadAsStringAsync(ct).GetAwaiter().GetResult());
            }
            if (Throw is not null) throw Throw;
            return Task.FromResult(Respond(request));
        }

        public static HttpResponseMessage Json(string body, HttpStatusCode status = HttpStatusCode.OK) =>
            new(status) { Content = new StringContent(body, Encoding.UTF8, "application/json") };
    }

    private static HttpResponseMessage Json(string body, HttpStatusCode status = HttpStatusCode.OK) =>
        StubGateway.Json(body, status);

    private RemoteAudioMediaAdapter Adapter(StubGateway gateway,
        string mode = LocalMediaProviderSettings.ModeGateway)
    {
        Directory.CreateDirectory(_dir);
        var store = new LocalMediaProviderSettingsStore(_dir);
        store.Save(new LocalMediaProviderSettings(mode,
            mode == LocalMediaProviderSettings.ModeGateway ? "https://gw.test" : ""));
        return new RemoteAudioMediaAdapter(
            new MediaGatewayClient(new FakeComfyFactory(gateway), store),
            store, log: NullLogger<RemoteAudioMediaAdapter>.Instance);
    }

    private static LocalAudioRequest Speech(string text) =>
        new(LocalAudioOp.Speech, Args: new JsonObject { ["text"] = text });

    private static LocalAudioRequest Song() =>
        new(LocalAudioOp.MusicGenerate, "летний дождь", Args: new JsonObject { ["engine"] = "ace" });

    private static string B64(byte[] bytes) => Convert.ToBase64String(bytes);

    // ─── постановка → опрос → результат (отдельная ручка, файлов несколько) ────

    [Fact]
    public async Task Постановка_Опрос_ФайлыСРолямиИзРучкиРезультата()
    {
        var main = new byte[] { 1, 2, 3 };
        var stem = new byte[] { 4, 5 };
        var subs = Encoding.UTF8.GetBytes("00:00:01,000 --> 00:00:04,000\nпривет");
        var gateway = new StubGateway { Respond = request =>
        {
            var path = request.RequestUri!.AbsolutePath;
            return request.Method == HttpMethod.Post && path == "/v1/audio/jobs"
                ? Json("""{"id":"gw-a1"}""")
                : path == "/v1/audio/jobs/gw-a1"
                    ? Json("""{"id":"gw-a1","state":"completed"}""")
                    : path == "/v1/audio/jobs/gw-a1/result"
                        ? Json($$"""{"id":"gw-a1","files":[{"contentType":"audio/mpeg","bytes":"{{B64(main)}}","role":"main"},{"contentType":"audio/wav","bytes":"{{B64(stem)}}","role":"stem:bass"},{"contentType":"text/plain","bytes":"{{B64(subs)}}","role":"subtitles"}]}""")
                        : Json("{}");
        }};
        var adapter = Adapter(gateway);

        var submitted = await adapter.SubmitAsync(Song(), default);
        submitted.Ticket.Should().Be("gw-a1", "тикет — id задачи ШЛЮЗА");

        var poll = await adapter.PollAsync("gw-a1", default);
        poll.State.Should().Be(LocalAudioState.Completed);
        poll.Files.Should().HaveCount(3);
        poll.Files[0].Role.Should().Be(LocalAudioRoles.Main);
        poll.Files[0].Bytes.Should().Equal(main);
        poll.Files[0].Extension.Should().Be(".mp3");
        poll.Files[1].Role.Should().Be("stem:bass");
        poll.Files[1].Bytes.Should().Equal(stem);
        poll.Files[1].Extension.Should().Be(".wav");
        poll.Files[2].Role.Should().Be(LocalAudioRoles.Subtitles);
        poll.Files[2].Extension.Should().Be(".srt", "у text/plain расширение берётся по роли");
    }

    [Fact]
    public async Task Постановка_ТелоЗаявки_ОперацияWireИArgsБезСсылокВходов()
    {
        // Ключи-ссылки на входы в Args шлюз не принимает (белый список MediaGatewayAudioOps):
        // адаптер чистит их сам, как локальный адаптер
        var gateway = new StubGateway { Respond = request =>
        {
            var path = request.RequestUri!.AbsolutePath;
            return request.Method == HttpMethod.Post && path == "/v1/audio/jobs"
                ? Json("""{"id":"gw-a1"}""")
                : Json("{}");
        }};
        var adapter = Adapter(gateway);
        var request = new LocalAudioRequest(LocalAudioOp.Speech,
            Args: new JsonObject { ["text"] = "привет", ["reference"] = "мусор", ["audio"] = "мусор" });

        var submitted = await adapter.SubmitAsync(request, default);

        submitted.Ticket.Should().Be("gw-a1");
        var body = JsonNode.Parse(gateway.Bodies.Single())!.AsObject();
        body["op"]!.GetValue<string>().Should().Be(MediaGatewayAudioOps.Speech, "операция — wire-имя протокола");
        body["args"]!["text"]!.GetValue<string>().Should().Be("привет");
        body["args"]!.AsObject().ContainsKey("reference").Should().BeFalse("ключи-ссылки на входы чистятся");
        body["args"]!.AsObject().ContainsKey("audio").Should().BeFalse();
    }

    [Fact]
    public async Task Опрос_Queued_ПозицияОчереди()
    {
        var gateway = new StubGateway
        {
            Respond = _ => Json("""{"id":"gw-a1","state":"queued","queuePosition":3}"""),
        };
        var adapter = Adapter(gateway);

        var poll = await adapter.PollAsync("gw-a1", default);

        poll.State.Should().Be(LocalAudioState.Queued);
        poll.QueuePosition.Should().Be(3);
    }

    // ─── конкурентность: состояние по тикету, не в поле адаптера ───────────────

    [Fact]
    public async Task ГонкаДвухПостановок_ДваТикета_РезультатыНеСмешиваются()
    {
        var mainA = new byte[] { 1 };
        var gateway = new StubGateway();
        var n = 0;
        gateway.Respond = request =>
        {
            var path = request.RequestUri!.AbsolutePath;
            if (request.Method == HttpMethod.Post && path == "/v1/audio/jobs")
                return StubGateway.Json($$"""{"id":"gw-{{Interlocked.Increment(ref n)}}"}""");
            return path switch
            {
                "/v1/audio/jobs/gw-1" => StubGateway.Json("""{"id":"gw-1","state":"completed"}"""),
                "/v1/audio/jobs/gw-1/result" => StubGateway.Json(
                    $$"""{"id":"gw-1","files":[{"contentType":"audio/mpeg","bytes":"{{B64(mainA)}}","role":"main"}]}"""),
                "/v1/audio/jobs/gw-2" => StubGateway.Json("""{"id":"gw-2","state":"running","queuePosition":1}"""),
                _ => StubGateway.Json("{}"),
            };
        };
        var adapter = Adapter(gateway);

        // Песня и озвучка ставятся ОДНОВРЕМЕННО: две независимые заявки, тикеты не смешиваются
        var results = await Task.WhenAll(adapter.SubmitAsync(Song(), default), adapter.SubmitAsync(Speech("озвучка"), default));
        var a = results[0];
        var b = results[1];

        var tickets = new[] { a.Ticket, b.Ticket };
        tickets.Should().OnlyHaveUniqueItems("две постановки — две независимые заявки");
        tickets.Should().Contain("gw-1").And.Contain("gw-2");

        // Опрос каждого тикета возвращает его собственное состояние
        var pollA = await adapter.PollAsync(a.Ticket!, default);
        var pollB = await adapter.PollAsync(b.Ticket!, default);
        pollA.State.Should().Be(LocalAudioState.Completed);
        pollA.Files[0].Bytes.Should().Equal(mainA, "результат gw-1 — песня");
        pollB.State.Should().Be(LocalAudioState.Running);

        // Отмена одной задачи не задевает другую: gw-2 отменён, gw-1 по-прежнему готов
        (await adapter.CancelAsync(b.Ticket!, default)).Should().BeTrue();
        var pollB2 = await adapter.PollAsync(b.Ticket!, default);
        pollB2.State.Should().Be(LocalAudioState.Failed);
        pollB2.Error.Should().Contain("отменена");
        var pollA2 = await adapter.PollAsync(a.Ticket!, default);
        pollA2.State.Should().Be(LocalAudioState.Completed, "отмена gw-2 не трогает результат gw-1");
        pollA2.Files[0].Bytes.Should().Equal(mainA);
    }

    [Fact]
    public async Task ОтменаДвухТикетов_ОпросКаждогоОтменённыйНеОживаетЗапоздавшимОтветом()
    {
        // Мутация «один тикет в поле адаптера» краснит этот тест: после отмены ДВУХ задач
        // память о первой теряется, и запоздавший «completed» оживляет отменённую задачу
        var gateway = new StubGateway { Respond = request =>
        {
            var path = request.RequestUri!.AbsolutePath;
            return request.Method == HttpMethod.Delete
                ? new HttpResponseMessage(HttpStatusCode.NoContent)
                : path.EndsWith("/result", StringComparison.Ordinal)
                    ? Json("""{"id":"x","files":[{"contentType":"audio/mpeg","bytes":"AA==","role":"main"}]}""")
                    : Json("""{"id":"x","state":"completed"}""");
        }};
        var adapter = Adapter(gateway);

        (await adapter.CancelAsync("gw-1", default)).Should().BeTrue();
        (await adapter.CancelAsync("gw-2", default)).Should().BeTrue();

        var poll1 = await adapter.PollAsync("gw-1", default);
        var poll2 = await adapter.PollAsync("gw-2", default);

        poll1.State.Should().Be(LocalAudioState.Failed, "обе задачи отменены: запоздавший ответ их не оживляет");
        poll1.Error.Should().Contain("отменена");
        poll2.State.Should().Be(LocalAudioState.Failed);
        poll2.Error.Should().Contain("отменена");
        gateway.Requests.Should().NotContain(r => r.StartsWith("GET", StringComparison.Ordinal),
            "после отмены шлюз не опрашиваем: состояние берётся из памяти адаптера");
    }

    [Fact]
    public async Task Отмена_ЗатемОпрос_ОтменённаяЗадачаНеОживаетЗапоздавшимОтветом()
    {
        var gateway = new StubGateway { Respond = request =>
        {
            var path = request.RequestUri!.AbsolutePath;
            return request.Method == HttpMethod.Delete
                ? new HttpResponseMessage(HttpStatusCode.NoContent)
                : Json($$"""{"id":"gw-a1","state":"completed"}""");
        }};
        var adapter = Adapter(gateway);

        (await adapter.CancelAsync("gw-a1", default)).Should().BeTrue();
        var poll = await adapter.PollAsync("gw-a1", default);

        poll.State.Should().Be(LocalAudioState.Failed, "отменённая задача не становится «готовой»");
        poll.Error.Should().Contain("отменена");
        gateway.Requests.Should().NotContain(r => r.StartsWith("GET", StringComparison.Ordinal),
            "после отмены шлюз не опрашиваем: состояние берётся из памяти адаптера");
    }

    // ─── белый список v2: отказ САИМ, без запросов в сеть ─────────────────────

    [Theory]
    [InlineData(LocalAudioOp.VoiceTrain)]
    [InlineData(LocalAudioOp.VoiceConvert)]
    public async Task КлонИсменаГолоса_ОтказБезЗапросовВШлюз(LocalAudioOp op)
    {
        var gateway = new StubGateway();
        var adapter = Adapter(gateway);

        var submitted = await adapter.SubmitAsync(new LocalAudioRequest(op), default);

        submitted.Ticket.Should().BeNull();
        submitted.Error.Should().Be("Операция недоступна через шлюз медиа");
        submitted.Busy.Should().BeFalse("отказ белого списка — не «очередь занята»");
        gateway.Requests.Should().BeEmpty("операции вне v2 отклоняются САИМ, в сеть не ходим");
    }

    [Fact]
    public async Task SpeechСReference_ОтказБезЗапросовВШлюз()
    {
        // Образец голоса (Reference) в v2 не объявлен: клон и озвучка образцом ждут решения
        var gateway = new StubGateway();
        var adapter = Adapter(gateway);

        var submitted = await adapter.SubmitAsync(
            new LocalAudioRequest(LocalAudioOp.Speech, Args: new JsonObject { ["text"] = "привет" },
                Reference: new byte[] { 1, 2 }), default);

        submitted.Ticket.Should().BeNull();
        submitted.Error.Should().Be("Операция недоступна через шлюз медиа");
        gateway.Requests.Should().BeEmpty();
    }

    // ─── недоверенный ответ: отказ текстом, без исключений ────────────────────

    [Fact]
    public async Task НедовереннаяРоль_ФайлОтбрасываетсяОстальныеЦелы()
    {
        var gateway = new StubGateway { Respond = request =>
        {
            var path = request.RequestUri!.AbsolutePath;
            return path.EndsWith("/result", StringComparison.Ordinal)
                ? Json($$"""{"id":"gw-a1","files":[{"contentType":"audio/mpeg","bytes":"AA==","role":"../x"},{"contentType":"audio/mpeg","bytes":"Bg==","role":"main"}]}""")
                : path == "/v1/audio/jobs/gw-a1"
                    ? Json("""{"id":"gw-a1","state":"completed"}""")
                    : Json("{}");
        }};
        var adapter = Adapter(gateway);

        var poll = await adapter.PollAsync("gw-a1", default);

        poll.State.Should().Be(LocalAudioState.Completed);
        poll.Files.Should().HaveCount(1, "файл с чужой ролью отброшен, остальной — цел");
        poll.Files[0].Role.Should().Be(LocalAudioRoles.Main);
        poll.Files.Should().NotContain(f => f.Role.Contains('/', StringComparison.Ordinal),
            "роль «../x» — путь, наружу не уходит");
    }

    [Fact]
    public async Task ВсеФайлыСНедовереннойРолью_ОтказТекстомБезИсключений()
    {
        var gateway = new StubGateway { Respond = request =>
        {
            var path = request.RequestUri!.AbsolutePath;
            return path.EndsWith("/result", StringComparison.Ordinal)
                ? Json("""{"id":"gw-a1","files":[{"contentType":"audio/mpeg","bytes":"AA==","role":"../x"}]}""")
                : Json("""{"id":"gw-a1","state":"completed"}""");
        }};
        var adapter = Adapter(gateway);

        var poll = await adapter.PollAsync("gw-a1", default);

        poll.State.Should().Be(LocalAudioState.Failed, "не остался ни одного доверенного файла — отказ текстом");
        poll.Error.Should().NotBeNullOrEmpty();
    }

    [Fact]
    public async Task БитыйJson_ОпросИРезультат_ОтказТекстомБезИсключений()
    {
        // Битый JSON на опросе и на ручке результата — отказ задачи с текстом,
        // исключение наружу не выходит
        var broken = new StubGateway
        {
            Respond = _ => new HttpResponseMessage(HttpStatusCode.OK)
                { Content = new StringContent("не json {{{", Encoding.UTF8, "application/json") },
        };
        var adapter = Adapter(broken);

        var poll = await adapter.PollAsync("gw-a1", default);
        poll.State.Should().Be(LocalAudioState.Failed);
        poll.Error.Should().NotBeNullOrEmpty();

        var resultBroken = new StubGateway { Respond = request =>
        {
            var path = request.RequestUri!.AbsolutePath;
            return path.EndsWith("/result", StringComparison.Ordinal)
                ? new HttpResponseMessage(HttpStatusCode.OK)
                    { Content = new StringContent("мусор ]]]", Encoding.UTF8, "application/json") }
                : StubGateway.Json("""{"id":"gw-a1","state":"completed"}""");
        }};
        var adapter2 = Adapter(resultBroken);

        var poll2 = await adapter2.PollAsync("gw-a1", default);
        poll2.State.Should().Be(LocalAudioState.Failed);
        poll2.Error.Should().NotBeNullOrEmpty();
    }

    [Fact]
    public async Task НеизвестноеСостояние_ОтказТекстомБезИсключения()
    {
        var gateway = new StubGateway { Respond = _ => Json("""{"id":"gw-a1","state":"взрыв"}""") };
        var adapter = Adapter(gateway);

        var poll = await adapter.PollAsync("gw-a1", default);

        poll.State.Should().Be(LocalAudioState.Failed, "протокол v2 закрыт: чужое состояние — сбой контракта");
        poll.Error.Should().Contain("неожиданное состояние");
    }

    // ─── режим, сеть, лимиты ──────────────────────────────────────────────────

    [Fact]
    public async Task НеВРежимеШлюза_ПостановкаОтказБезЗапросов()
    {
        var gateway = new StubGateway();
        var adapter = Adapter(gateway, LocalMediaProviderSettings.ModeComfy);

        var submitted = await adapter.SubmitAsync(Speech("привет"), default);

        submitted.Ticket.Should().BeNull();
        submitted.Error.Should().Contain("не в режиме шлюза");
        gateway.Requests.Should().BeEmpty();
    }

    [Fact]
    public async Task СетевойСбой_Постановка_BusyБезИсключения()
    {
        var gateway = new StubGateway { Throw = new HttpRequestException("соединение сброшено") };
        var adapter = Adapter(gateway);

        var submitted = await adapter.SubmitAsync(Speech("привет"), default);

        submitted.Ticket.Should().BeNull();
        submitted.Busy.Should().BeTrue("сетевой отказ транзиентен — «попробуйте позже»");
        submitted.Error.Should().Contain("Попробуйте позже");
    }

    [Fact]
    public async Task ЛимитЧастоты_Опрос_ЗадачаЖиваWarning()
    {
        var gateway = new StubGateway { Respond = _ => Json("""{"code":"rate_limited"}""", (HttpStatusCode)429) };
        var adapter = Adapter(gateway);

        var poll = await adapter.PollAsync("gw-a1", default);

        poll.State.Should().Be(LocalAudioState.Running, "лимит частоты транзиентен, задача жива");
        poll.Warning.Should().Contain("Лимит частоты");
    }

    // ─── живость и версия протокола ───────────────────────────────────────────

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
    public async Task ШлюзV1_ЗвукНеДоступно()
    {
        // Окно перехода (ADR-044 §9): шлюз v1 жив и принимает health, но секции audio
        // в capabilities нет — «живая» кнопка вела бы к 404 на /v1/audio/jobs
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

        adapter.Available.Should().BeFalse("шлюз v1 не умеет звук: ложная доступность — дефект");
        adapter.Configured.Should().BeTrue("поставщик заведён (режим gateway), даже если звук не умеет");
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

        var submitted = await adapter.SubmitAsync(Speech("привет"), default);

        submitted.Ticket.Should().BeNull();
        submitted.Error.Should().Contain("не поддерживает звук");
        submitted.Error.Should().Contain("протокол v1", "отказ честный, а не 404 «попробуйте позже»");
        gateway.Requests.Should().NotContain(r => r.StartsWith("POST", StringComparison.Ordinal),
            "против шлюза v1 в /v1/audio/jobs не ходим: отказ до постановки");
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