using System.Net;
using System.Net.Http.Json;
using System.Net.Sockets;
using System.Text;
using System.Text.Json;
using ClaudeHomeServer.Services.Llm.External;
using ClaudeHomeServer.Tests.Helpers;
using FluentAssertions;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;

namespace ClaudeHomeServer.Tests.Http;

// Счётчик допущенных внешних запросов фасада /ext/llm (карточка S2-meter, разрез 29752e2a §1, §5, §6):
// токен закрывается при ЛЮБОМ исходе проксирования (штатный конец, обрыв клиента в SSE,
// обрыв потока движка, апстрим не ответил, сторож петли), отклонения ДО допуска к слоту
// (401/404/429/503 «занята») счётчика не касаются, а привязка к дорожке изолирована:
// StatsEngine=main и StatsEngine=gemma пишут только на своих дорожках, пустой StatsEngine
// — ни на одной, неизвестное имя — Warning и без приписывания.
//
// Стенд — TestWebApplicationFactory на НАСТОЯЩЕМ Kestrel (образец ExternalLlmClientCancelTests:
// обрыв клиента имитируется ДИСПОЗИЦИЕЙ ответа — на TestServer отмена до фасада не доходила).
// Апстрим — HttpListener с режимами по маркеру в теле: plain (JSON), gate (SSE с воротами
// и зондом разрыва), abort (SSE обрывается без хвоста), loop-openai (петлевая фикстура
// ExternalLlmLoopGuardTests — сторож по умолчанию включён). Свой BusyKey у каждого движка:
// LocalEngineBusyTracker.Instance — синглтон на процесс, классы фасада делят слоты.
//
// Дорожка «gemma» в каталоге поллера создаётся движком LocalEngines:gemma с MetricsUrl
// (каталог имён — ILocalEngineStatsDirectory.Names); поллер статистики выключен
// (LocalModelStats:Enabled — дефолт false): дорожки создаются конструктором, в сеть не ходят.
[Trait("Category", "Host")]
public sealed class ExternalLlmLoadMeterTests : IClassFixture<ExternalLlmLoadMeterTests.LoadMeterHost>
{
    private const string MainModel = "test-model";
    private const string GemmaModel = "gemma-model";
    private const string PlainModel = "plain-model";
    private const string UnknownModel = "unknown-model";
    private const string DeadModel = "dead-model";
    private const string UnknownTrack = "нет-такой-дорожки";

    // Маркер петлевой фикстуры ExternalLlmLoopGuardTests: после порога его в ответе
    // клиента быть НЕ должно — доказывает, что сторож сработал (а не поток доехал).
    private const string LoopMarker = "MARKER_LOOP_OPENAI_never_delivered";

    private readonly LoadMeterHost _host;
    private readonly HttpClient _client;
    private readonly ExternalLoadMeter _meter;

    public ExternalLlmLoadMeterTests(LoadMeterHost host)
    {
        _host = host;
        _client = host.CreateClient();
        _meter = host.Services.GetRequiredService<ExternalLoadMeter>();
    }

    // ─── c2: любой исход проксирования закрывает токен ───────────────────────────────

    [Fact]
    public async Task ShtatnyKonets_ActivePust()
    {
        _host.Upstream.Reset();
        var (key, _, _) = await IssueKeyAsync("штатный-конец", MainModel);

        var resp = await _client.SendAsync(FacadeRequest(key, Body(MainModel, marker: "plain")));
        resp.StatusCode.Should().Be(HttpStatusCode.OK);

        await WaitActiveEmptyAsync("main");
    }

    [Fact]
    public async Task ObryvKlientaVSse_ToktorZakryt()
    {
        _host.Upstream.Reset();
        _host.Upstream.ArmGateWithDisconnectProbe();
        var (key, _, _) = await IssueKeyAsync("обрыв-клиента", MainModel);

        var resp = await _client.SendAsync(
            FacadeRequest(key, Body(MainModel, marker: "gate", stream: true)),
            HttpCompletionOption.ResponseHeadersRead);
        resp.StatusCode.Should().Be(HttpStatusCode.OK);
        var reader = new StreamReader(await resp.Content.ReadAsStreamAsync());
        (await reader.ReadLineAsync().WaitAsync(TimeSpan.FromSeconds(10)))
            .Should().StartWith("data: ", "первая дельта дошла до клиента");

        // Отмена клиента = обрыв TCP: стрим-ответ прерывается ДИСПОЗИЦИЕЙ ответа
        // (образец ExternalLlmClientCancelTests — токен SendAsync после заголовков
        // соединение не закрывает).
        resp.Dispose();
        _host.Upstream.ReleaseGate();

        (await _host.Upstream.DisconnectObserved.Task.WaitAsync(TimeSpan.FromSeconds(10)))
            .Should().BeTrue("обрыв клиента рвёт запрос к движку: фасад закрыл соединение с upstream");
        await WaitActiveEmptyAsync("main");
    }

    [Fact]
    public async Task PotokOborvalsBezHvosta_ToktorZakryt()
    {
        _host.Upstream.Reset();
        var (key, _, _) = await IssueKeyAsync("обрыв-potoka", MainModel);

        // Апстрим пишет две дельты и закрывает соединение без хвоста (маркера и
        // finish_reason нет). HttpListener не умеет TCP RST — это ближайший исход
        // «разрыв движка»: фасад завершает поток оценкой и закрывает токен.
        var resp = await _client.SendAsync(
            FacadeRequest(key, Body(MainModel, marker: "abort", stream: true)),
            HttpCompletionOption.ResponseHeadersRead);
        resp.StatusCode.Should().Be(HttpStatusCode.OK);
        var text = await resp.Content.ReadAsStringAsync();
        text.Should().Contain("первое").And.Contain("второе", "дельты доехали");

        await WaitActiveEmptyAsync("main");
    }

    [Fact]
    public async Task ApstrimNeOtvechaet_503_ToktorZakryt()
    {
        _host.Upstream.Reset();
        var (key, _, _) = await IssueKeyAsync("apstrim-upal", DeadModel);

        var resp = await _client.SendAsync(FacadeRequest(key, Body(DeadModel, marker: "plain")));
        resp.StatusCode.Should().Be(HttpStatusCode.ServiceUnavailable,
            "движок не ответил — 503 api_error (запрос был допущен: попытка соединения считается)");

        await WaitActiveEmptyAsync("main");
    }

    [Fact]
    public async Task StorozhPetli_Srabatyvaet_ToktorZakryt()
    {
        _host.Upstream.Reset();
        var (key, _, _) = await IssueKeyAsync("storozh-petli", MainModel);

        var resp = await _client.SendAsync(
            FacadeRequest(key, Body(MainModel, marker: "loop-openai", stream: true)),
            HttpCompletionOption.ResponseHeadersRead);
        resp.StatusCode.Should().Be(HttpStatusCode.OK);
        var text = await resp.Content.ReadAsStringAsync();
        text.Should().NotContain(LoopMarker, "сторож сработал: байты после порога не отданы");
        text.Should().Contain("alpha bravo delta echo foxtrot", "поток до порога доехал");

        await WaitActiveEmptyAsync("main");
    }

    // ─── отклонения ДО допуска к слоту счётчика не касаются ──────────────────────────

    [Fact]
    public async Task OtklonennyeDoDopuskaNeSchitayutsya_401_404_429()
    {
        _host.Upstream.Reset();

        // 401: ключа нет — до тела и до слота дело не доходит.
        var noKey = await _client.SendAsync(FacadeRequest(null, Body(MainModel, marker: "plain")));
        noKey.StatusCode.Should().Be(HttpStatusCode.Unauthorized);
        _meter.Active("main").Should().BeEmpty();

        // 404: неизвестная модель — отказ до резерва квоты и слота.
        var (key, _, _) = await IssueKeyAsync("neizvestnaya-model", MainModel);
        var notFound = await _client.SendAsync(FacadeRequest(key, Body("нет-такой", marker: "plain")));
        notFound.StatusCode.Should().Be(HttpStatusCode.NotFound);
        _meter.Active("main").Should().BeEmpty();

        // 429: квота кончилась — отказ до слота. Тело с marker/stream крупнее «чистого»
        // (резерв ≈ 22 после нормализации), поэтому лимит 30: первый резерв влезает,
        // списание факта (≈24) перекрывает лимит — второй запрос получает 429.
        var (quotaKey, _, _) = await IssueKeyAsync("kvota-429", MainModel, dailyTokenLimit: 30);
        var first = await _client.SendAsync(FacadeRequest(quotaKey, Body(MainModel, marker: "plain")));
        first.StatusCode.Should().Be(HttpStatusCode.OK);
        var second = await _client.SendAsync(FacadeRequest(quotaKey, Body(MainModel, marker: "plain")));
        second.StatusCode.Should().Be(HttpStatusCode.TooManyRequests);

        await WaitActiveEmptyAsync("main");
    }

    [Fact]
    public async Task ZanyatoySlot_503Busy_ToktorNeZavoditsya()
    {
        _host.Upstream.Reset();
        _host.Upstream.ArmGate();
        var (keyA, _, nameA) = await IssueKeyAsync("занятый-A", MainModel);
        var (keyB, _, _) = await IssueKeyAsync("занятый-B", MainModel);

        // Запрос A занимает единственный слот движка (MaxConcurrent=1) и держит его на воротах.
        var respA = await _client.SendAsync(
            FacadeRequest(keyA, Body(MainModel, marker: "gate", stream: true)),
            HttpCompletionOption.ResponseHeadersRead);
        respA.StatusCode.Should().Be(HttpStatusCode.OK);
        var reader = new StreamReader(await respA.Content.ReadAsStreamAsync());
        (await reader.ReadLineAsync().WaitAsync(TimeSpan.FromSeconds(10))).Should().StartWith("data: ");

        // Запрос B упирается в занятый движок: 503 «занята» — счётчик не заводится.
        var respB = await _client.SendAsync(FacadeRequest(keyB, Body(MainModel, marker: "plain")));
        respB.StatusCode.Should().Be(HttpStatusCode.ServiceUnavailable);

        var rows = _meter.Active("main");
        rows.Should().HaveCount(1, "503-busy не создал записи счётчика");
        rows[0].Name.Should().Be(nameA);
        rows[0].Requests.Should().Be(1);

        _host.Upstream.ReleaseGate();
        (await reader.ReadToEndAsync().WaitAsync(TimeSpan.FromSeconds(10))).Should().Contain("второе");
        await WaitActiveEmptyAsync("main");
    }

    // ─── c3: изоляция привязки ───────────────────────────────────────────────────────

    [Fact]
    public async Task PrivyazkaMain_StrokiTolkoNaSweyDorozhke()
    {
        _host.Upstream.Reset();
        _host.Upstream.ArmGate();
        var (key, _, name) = await IssueKeyAsync("privyazka-main", MainModel);

        var resp = await _client.SendAsync(
            FacadeRequest(key, Body(MainModel, marker: "gate", stream: true)),
            HttpCompletionOption.ResponseHeadersRead);
        resp.StatusCode.Should().Be(HttpStatusCode.OK);
        var reader = new StreamReader(await resp.Content.ReadAsStreamAsync());
        (await reader.ReadLineAsync().WaitAsync(TimeSpan.FromSeconds(10))).Should().StartWith("data: ");

        var rows = _meter.Active("main");
        rows.Should().HaveCount(1);
        rows[0].Name.Should().Be(name);
        rows[0].Requests.Should().Be(1);
        _meter.Active("gemma").Should().BeEmpty("чужой дорожке не приписываем");

        _host.Upstream.ReleaseGate();
        (await reader.ReadToEndAsync().WaitAsync(TimeSpan.FromSeconds(10))).Should().Contain("второе");
        await WaitActiveEmptyAsync("main");
        _meter.Active("gemma").Should().BeEmpty();
    }

    [Fact]
    public async Task PrivyazkaGemma_StrokiTolkoNaSweyDorozhke()
    {
        _host.Upstream.Reset();
        _host.Upstream.ArmGate();
        var (key, _, name) = await IssueKeyAsync("privyazka-gemma", GemmaModel);

        var resp = await _client.SendAsync(
            FacadeRequest(key, Body(GemmaModel, marker: "gate", stream: true)),
            HttpCompletionOption.ResponseHeadersRead);
        resp.StatusCode.Should().Be(HttpStatusCode.OK);
        var reader = new StreamReader(await resp.Content.ReadAsStreamAsync());
        (await reader.ReadLineAsync().WaitAsync(TimeSpan.FromSeconds(10))).Should().StartWith("data: ");

        var rows = _meter.Active("gemma");
        rows.Should().HaveCount(1);
        rows[0].Name.Should().Be(name);
        rows[0].Requests.Should().Be(1);
        _meter.Active("main").Should().BeEmpty("чужой дорожке не приписываем");

        _host.Upstream.ReleaseGate();
        (await reader.ReadToEndAsync().WaitAsync(TimeSpan.FromSeconds(10))).Should().Contain("второе");
        await WaitActiveEmptyAsync("gemma");
        _meter.Active("main").Should().BeEmpty();
    }

    [Fact]
    public async Task PustoyStatsEngine_NaOdnoyDorozhkeNePrisvaivaetsya()
    {
        _host.Upstream.Reset();
        _host.Upstream.ArmGate();
        var (key, _, _) = await IssueKeyAsync("pustoy-statsengine", PlainModel);

        var resp = await _client.SendAsync(
            FacadeRequest(key, Body(PlainModel, marker: "gate", stream: true)),
            HttpCompletionOption.ResponseHeadersRead);
        resp.StatusCode.Should().Be(HttpStatusCode.OK, "движок проксируется — не приписывается только учёт");
        var reader = new StreamReader(await resp.Content.ReadAsStreamAsync());
        (await reader.ReadLineAsync().WaitAsync(TimeSpan.FromSeconds(10))).Should().StartWith("data: ");

        // Пустой StatsEngine: запрос не приписывается НИ одной дорожке (уходит в
        // «Прочие» той модели, где реально идёт).
        _meter.Active("main").Should().BeEmpty();
        _meter.Active("gemma").Should().BeEmpty();

        _host.Upstream.ReleaseGate();
        (await reader.ReadToEndAsync().WaitAsync(TimeSpan.FromSeconds(10))).Should().Contain("второе");
    }

    [Fact]
    public async Task NeizvestnayaDorozhka_NaMainNePrisvaivaetsya_IWarning()
    {
        _host.Upstream.Reset();
        _host.Upstream.ArmGate();
        var (key, _, _) = await IssueKeyAsync("neizvestnaya-dorozhka", UnknownModel);

        var resp = await _client.SendAsync(
            FacadeRequest(key, Body(UnknownModel, marker: "gate", stream: true)),
            HttpCompletionOption.ResponseHeadersRead);
        resp.StatusCode.Should().Be(HttpStatusCode.OK, "движок проксируется — неизвестна только дорожка");
        var reader = new StreamReader(await resp.Content.ReadAsStreamAsync());
        (await reader.ReadLineAsync().WaitAsync(TimeSpan.FromSeconds(10))).Should().StartWith("data: ");

        // Неизвестное имя дорожки: fail-closed — не на main и не на gemma.
        _meter.Active("main").Should().BeEmpty();
        _meter.Active("gemma").Should().BeEmpty();
        lock (_host.Logs.Entries)
            _host.Logs.Entries.Should().Contain(e =>
                e.Level == LogLevel.Warning && e.Text.Contains(UnknownTrack),
                "неизвестное имя дорожки — Warning (имя из конфига, не ввод клиента)");

        _host.Upstream.ReleaseGate();
        (await reader.ReadToEndAsync().WaitAsync(TimeSpan.FromSeconds(10))).Should().Contain("второе");
    }

    // ─── Вспомогательное ─────────────────────────────────────────────────────────────

    private object Body(string model, string marker, bool stream = false) =>
        new
        {
            model,
            messages = Array.Empty<object>(),
            marker,
            stream,
        };

    private HttpRequestMessage FacadeRequest(string? key, object body)
    {
        var req = new HttpRequestMessage(HttpMethod.Post, "/ext/llm/v1/chat/completions")
        {
            Content = JsonContent.Create(body),
        };
        if (key is not null) req.Headers.TryAddWithoutValidation("x-api-key", key);
        return req;
    }

    private async Task<(string Key, string Id, string Name)> IssueKeyAsync(string name, string model,
        long? dailyTokenLimit = null)
    {
        var admin = _host.CreateAuthenticatedClient();
        var resp = await admin.PostAsJsonAsync("/api/admin/external-llm/keys", new
        {
            name,
            allowedModels = new[] { model },
            dailyTokenLimit,
        });
        resp.StatusCode.Should().Be(HttpStatusCode.OK);
        var body = await resp.Content.ReadFromJsonAsync<JsonElement>();
        return (
            body.GetProperty("key").GetString()!,
            body.GetProperty("record").GetProperty("id").GetString()!,
            body.GetProperty("record").GetProperty("name").GetString()!);
    }

    // Ожидание опустения дорожки: токен закрывается на стороне фасада сразу после конца
    // запроса (ответ клиенту может уйти раньше). Опрос с дедлайном — сходимость, а не
    // флаящаяся проверка: если токен залип, ожидание упрётся в дедлайн и тест покраснеет.
    private async Task WaitActiveEmptyAsync(string track)
    {
        var deadline = DateTime.UtcNow + TimeSpan.FromSeconds(5);
        while (DateTime.UtcNow < deadline && _meter.Active(track).Count > 0)
            await Task.Delay(50);
        _meter.Active(track).Should().BeEmpty();
    }

    // ─── Хост класса ─────────────────────────────────────────────────────────────────

    public sealed class LoadMeterHost : TestWebApplicationFactory
    {
        public LoadUpstream Upstream { get; } = new();
        public ExternalLlmEndpointsTests.CollectingLogSink Logs { get; } = new();

        public LoadMeterHost()
        {
            // Настоящий Kestrel на динамическом порту loopback: клиент отменяет запрос
            // ДИСПОЗИЦИЕЙ ответа (образец ExternalLlmClientCancelTests).
            UseKestrel(k => k.Listen(IPAddress.Loopback, 0));

            ExtraConfig["ExternalLlm:Enabled"] = "true";
            // Дорожка main: MaxConcurrent=1 — для теста 503 «занята» (второй параллельный
            // запрос отклоняется слотом, счётчик не заводится).
            ExtraConfig["ExternalLlm:Engines:0:Model"] = MainModel;
            ExtraConfig["ExternalLlm:Engines:0:UpstreamBaseUrl"] = Upstream.BaseUrl;
            ExtraConfig["ExternalLlm:Engines:0:MaxOutputTokens"] = "1000";
            ExtraConfig["ExternalLlm:Engines:0:BusyKey"] = "ext-llm-load-meter-main";
            ExtraConfig["ExternalLlm:Engines:0:MaxConcurrent"] = "1";
            ExtraConfig["ExternalLlm:Engines:0:StatsEngine"] = "main";
            // Дорожка gemma: сама дорожка создаётся поллером из LocalEngines:gemma (MetricsUrl).
            ExtraConfig["ExternalLlm:Engines:1:Model"] = GemmaModel;
            ExtraConfig["ExternalLlm:Engines:1:UpstreamBaseUrl"] = Upstream.BaseUrl;
            ExtraConfig["ExternalLlm:Engines:1:MaxOutputTokens"] = "1000";
            ExtraConfig["ExternalLlm:Engines:1:BusyKey"] = "ext-llm-load-meter-gemma";
            ExtraConfig["ExternalLlm:Engines:1:MaxConcurrent"] = "4";
            ExtraConfig["ExternalLlm:Engines:1:StatsEngine"] = "gemma";
            // Пустой StatsEngine: запросы не приписываются ни одной дорожке.
            ExtraConfig["ExternalLlm:Engines:2:Model"] = PlainModel;
            ExtraConfig["ExternalLlm:Engines:2:UpstreamBaseUrl"] = Upstream.BaseUrl;
            ExtraConfig["ExternalLlm:Engines:2:MaxOutputTokens"] = "1000";
            ExtraConfig["ExternalLlm:Engines:2:BusyKey"] = "ext-llm-load-meter-plain";
            ExtraConfig["ExternalLlm:Engines:2:MaxConcurrent"] = "4";
            // Неизвестное имя дорожки: Warning, без приписывания.
            ExtraConfig["ExternalLlm:Engines:3:Model"] = UnknownModel;
            ExtraConfig["ExternalLlm:Engines:3:UpstreamBaseUrl"] = Upstream.BaseUrl;
            ExtraConfig["ExternalLlm:Engines:3:MaxOutputTokens"] = "1000";
            ExtraConfig["ExternalLlm:Engines:3:BusyKey"] = "ext-llm-load-meter-unknown";
            ExtraConfig["ExternalLlm:Engines:3:MaxConcurrent"] = "4";
            ExtraConfig["ExternalLlm:Engines:3:StatsEngine"] = UnknownTrack;
            // Мёртвый движок: апстрим не отвечает (503 api_error) — токен всё равно закрывается.
            ExtraConfig["ExternalLlm:Engines:4:Model"] = DeadModel;
            ExtraConfig["ExternalLlm:Engines:4:UpstreamBaseUrl"] = $"http://127.0.0.1:{LoadUpstream.FreePort()}";
            ExtraConfig["ExternalLlm:Engines:4:MaxOutputTokens"] = "1000";
            ExtraConfig["ExternalLlm:Engines:4:BusyKey"] = "ext-llm-load-meter-dead";
            ExtraConfig["ExternalLlm:Engines:4:MaxConcurrent"] = "4";
            ExtraConfig["ExternalLlm:Engines:4:StatsEngine"] = "main";

            // Дорожка gemma в каталоге поллера: движок с MetricsUrl. Поллер статистики
            // выключен (LocalModelStats:Enabled — дефолт false): дорожки создаются
            // конструктором, в сеть не ходят.
            ExtraConfig["LocalEngines:gemma:BaseUrl"] = "http://127.0.0.1:9";
            ExtraConfig["LocalEngines:gemma:Model"] = "gemma-test";
            ExtraConfig["LocalEngines:gemma:MetricsUrl"] = "http://127.0.0.1:9/metrics";

            ExtraServices = services => services.AddSingleton<ILoggerProvider>(Logs);
        }
    }

    // ─── Подменный upstream: режимы по маркеру в теле запроса ────────────────────────
    //
    // Образец — ExternalLlmEndpointsTests.FakeUpstream (ворота, зонд разрыва) и
    // ExternalLlmLoopGuardTests.LoopUpstream (потоковое письмо фикстур).

    public sealed class LoadUpstream : IDisposable
    {
        private readonly HttpListener _listener = new();
        private readonly CancellationTokenSource _cts = new();
        private readonly Task _loop;
        private ManualResetEventSlim? _gate;
        private volatile bool _probeDisconnect;

        public string BaseUrl { get; }
        public bool GateReleased => _gate?.IsSet ?? false;

        // Сигнал теста отмены: фасад оборвал соединение с движком (запись зонда упала).
        // Пересоздаётся в Reset — TCS однократен.
        public TaskCompletionSource<bool> DisconnectObserved { get; private set; } = NewTcs();
        private static TaskCompletionSource<bool> NewTcs() =>
            new(TaskCreationOptions.RunContinuationsAsynchronously);

        public LoadUpstream()
        {
            var port = FreePort();
            BaseUrl = $"http://127.0.0.1:{port}";
            _listener.Prefixes.Add(BaseUrl + "/");
            _listener.Start();
            _loop = Task.Run(AcceptLoopAsync);
        }

        // Сброс состояния между тестами: хост класса общий, тесты идут последовательно.
        public void Reset()
        {
            // Ворота предыдущего теста отпускаем: упавший тест мог оставить запрос висящим
            // (слот движка держится до конца ProxyAsync) — следующий тест получил бы 503.
            _gate?.Set();
            _gate = null;
            _probeDisconnect = false;
            DisconnectObserved = NewTcs();
        }

        public void ArmGate() => _gate = new ManualResetEventSlim(false);
        public void ReleaseGate() => _gate?.Set();

        // Ворота + зонд разрыва: после открытия ворот движок пробует писать в поток,
        // пока соединение не оборвётся или не истечёт дедлайн (образец FakeUpstream).
        public void ArmGateWithDisconnectProbe()
        {
            _gate = new ManualResetEventSlim(false);
            _probeDisconnect = true;
        }

        private async Task AcceptLoopAsync()
        {
            while (!_cts.IsCancellationRequested)
            {
                HttpListenerContext context;
                try { context = await _listener.GetContextAsync().WaitAsync(_cts.Token); }
                catch { return; } // остановка или отмена — цикл завершён
                _ = Task.Run(() => HandleAsync(context));
            }
        }

        private async Task HandleAsync(HttpListenerContext context)
        {
            string body;
            using (var reader = new StreamReader(context.Request.InputStream))
                body = await reader.ReadToEndAsync();
            var marker = ExtractMarker(body);

            try
            {
                switch (marker)
                {
                    case "plain":
                        context.Response.StatusCode = 200;
                        context.Response.ContentType = "application/json";
                        await context.Response.OutputStream.WriteAsync(
                            Encoding.UTF8.GetBytes("""{"ok":"ok"}"""));
                        return;
                    case "gate":
                        await WriteGatedSseAsync(context);
                        return;
                    case "abort":
                        // Поток обрывается без хвоста: две дельты и закрытие соединения
                        // (маркера и finish_reason нет) — ближайший к TCP RST исход.
                        context.Response.StatusCode = 200;
                        context.Response.ContentType = "text/event-stream";
                        await context.Response.OutputStream.WriteAsync(Encoding.UTF8.GetBytes(
                            Sse("первое") + "\n\n" + Sse("второе") + "\n\n"));
                        await context.Response.OutputStream.FlushAsync();
                        return;
                    case "loop-openai":
                        // Петлевая фикстура ExternalLlmLoopGuardTests (сторож включён
                        // по умолчанию): 50 разных слов × 3 — детектор срабатывает на
                        // 130-м слове, маркер после порога клиенту не достаётся.
                        await WriteSseInChunksAsync(context,
                            ExternalLlmLoopGuardTests.BuildOpenAiLoopFixture());
                        return;
                }
                context.Response.StatusCode = 404;
            }
            catch (Exception ex) when (ex is IOException or HttpListenerException or OperationCanceledException)
            {
                // Фасад оборвал соединение (петля закрыта, клиент отменил запрос) — ответ неважен.
            }
            finally
            {
                context.Response.Close();
            }
        }

        // SSE с воротами: первая дельта → ворота → вторая дельта (или зонд разрыва).
        private async Task WriteGatedSseAsync(HttpListenerContext context)
        {
            context.Response.StatusCode = 200;
            context.Response.ContentType = "text/event-stream";
            await context.Response.OutputStream.WriteAsync(Encoding.UTF8.GetBytes(Sse("первое") + "\n\n"));
            await context.Response.OutputStream.FlushAsync();

            if (_gate is { } gate)
            {
                try { gate.Wait(_cts.Token); }
                catch (Exception ex) when (ex is OperationCanceledException or ObjectDisposedException) { }
            }

            if (_probeDisconnect)
            {
                // Клиент отменён: фасад рвёт соединение с движком. Пробуем писать, пока
                // соединение не оборвётся: первая запись может «уйти в буфер» до RST —
                // ловим на последующих. Дедлайн 5 с: если соединение живо — сигнал не
                // ставится, тест покраснеет на Wait(false).
                var observed = DisconnectObserved;
                var deadline = DateTime.UtcNow + TimeSpan.FromSeconds(5);
                while (DateTime.UtcNow < deadline)
                {
                    try
                    {
                        await context.Response.OutputStream.WriteAsync(
                            Encoding.UTF8.GetBytes(Sse("проба") + "\n\n"));
                        await context.Response.OutputStream.FlushAsync();
                    }
                    catch (Exception ex) when (ex is IOException or HttpListenerException or ObjectDisposedException)
                    {
                        observed.TrySetResult(true);
                        return;
                    }
                    await Task.Delay(20);
                }
                observed.TrySetResult(false);
                return;
            }

            await context.Response.OutputStream.WriteAsync(Encoding.UTF8.GetBytes(Sse("второе") + "\n\n"));
            await context.Response.OutputStream.FlushAsync();
        }

        // Поток пишется по событиям с задержками: сторожевой фильтр переживает
        // произвольные границы чтения фасада.
        private async Task WriteSseInChunksAsync(HttpListenerContext context, string fixture)
        {
            context.Response.StatusCode = 200;
            context.Response.ContentType = "text/event-stream";
            var offset = 0;
            while (offset < fixture.Length)
            {
                var end = fixture.IndexOf("\n\n", offset, StringComparison.Ordinal);
                var len = end < 0 ? fixture.Length - offset : end + 2 - offset;
                await context.Response.OutputStream.WriteAsync(
                    Encoding.UTF8.GetBytes(fixture.Substring(offset, len)));
                await context.Response.OutputStream.FlushAsync();
                offset += len;
                await Task.Delay(3, _cts.Token);
            }
        }

        // SSE-событие в формате OpenAI: префикс «data: » обязателен — без него фильтры
        // фасада (reasoning/usage/сторож) не распознают событие, а клиент получает сырой JSON.
        private static string Sse(string delta) =>
            "data: {\"id\":\"chatcmpl-meter\",\"object\":\"chat.completion.chunk\",\"created\":1733800000,"
            + "\"model\":\"test-model\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\""
            + delta + "\"}}]}";

        private static string? ExtractMarker(string body)
        {
            const string prefix = "\"marker\":\"";
            var idx = body.IndexOf(prefix, StringComparison.Ordinal);
            if (idx < 0) return null;
            var start = idx + prefix.Length;
            var end = body.IndexOf('"', start);
            return end > start ? body[start..end] : null;
        }

        internal static int FreePort()
        {
            var probe = new TcpListener(IPAddress.Loopback, 0);
            probe.Start();
            var port = ((IPEndPoint)probe.LocalEndpoint).Port;
            probe.Stop();
            return port;
        }

        public void Dispose()
        {
            _cts.Cancel();
            try { _listener.Stop(); } catch (Exception ex) when (ex is ObjectDisposedException or HttpListenerException) { }
            try { _loop.Wait(TimeSpan.FromSeconds(2)); } catch (Exception ex) when (ex is AggregateException or TimeoutException) { }
            _cts.Dispose();
            _listener.Close();
        }
    }
}