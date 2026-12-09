using System.Collections.Concurrent;
using System.Net;
using System.Net.Http.Json;
using System.Net.Sockets;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using ClaudeHomeServer.Tests.Helpers;
using FluentAssertions;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;

namespace ClaudeHomeServer.Tests.Http;

// Фасад /ext/llm (карточка Ф4, разрез a705a20b §0, §1, §4, §5): фильтр ключа ДО чтения
// тела, проверка модели, нормализация опасных параметров, прокси байт-в-байт (включая SSE
// «первая дельта до завершения движка»), отказы в родном формате протокола, гигиена лога.
// Стенд — TestWebApplicationFactory: маршруты заведены боевым Program.cs (MapExternalLlm
// рядом с MapLlmGateway), поэтому тест идёт через настоящий хост, а не через отдельную
// сборку. Подменный upstream — HttpListener: пишет, что до него доехало, считает запросы
// (c1: счётчик 0 при отказе ключа) и держит SSE-поток до сигнала теста (c3).
[Trait("Category", "Host")]
public sealed class ExternalLlmEndpointsTests : IClassFixture<ExternalLlmEndpointsTests.TestHost>
{
    private const string Model = "test-model";
    private const int MaxOutputTokens = 1000;

    private readonly TestHost _host;
    private readonly HttpClient _client;

    public ExternalLlmEndpointsTests(TestHost host)
    {
        _host = host;
        _client = host.CreateClient();
    }

    // ─── c1: фильтр ключа до чтения тела ─────────────────────────────────────────────

    [Theory]
    [InlineData(null)] // ключа нет вовсе
    [InlineData("не-ключ")] // формат не тот
    [InlineData("ccsk_abcd2345_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA")] // валидный формат, неизвестный id
    public async Task БезКлючаИлиНеверныйКлюч_401_ИБэкендНеВызван(string? key)
    {
        _host.Upstream.Reset();

        var resp = await _client.SendAsync(FacadeRequest("/ext/llm/v1/messages", key, Body()));
        resp.StatusCode.Should().Be(HttpStatusCode.Unauthorized);
        var err = await resp.Content.ReadFromJsonAsync<JsonElement>();
        err.GetProperty("type").GetString().Should().Be("error");
        err.GetProperty("error").GetProperty("type").GetString().Should().Be("authentication_error");
        err.GetProperty("error").GetProperty("message").GetString().Should().Be("Ключ доступа не указан или неверен.");

        _host.Upstream.RequestCount.Should().Be(0, "фильтр ключа стоит до чтения тела: движок не получил ни одного запроса");
    }

    [Fact]
    public async Task НеверныйКлючЧерезBearer_401_ВФорматеOpenAI()
    {
        _host.Upstream.Reset();

        var resp = await _client.SendAsync(
            FacadeRequest("/ext/llm/v1/chat/completions", "не-ключ", Body(), bearer: true));
        resp.StatusCode.Should().Be(HttpStatusCode.Unauthorized);
        var err = await resp.Content.ReadFromJsonAsync<JsonElement>();
        err.GetProperty("error").GetProperty("code").GetString().Should().Be("invalid_api_key");

        _host.Upstream.RequestCount.Should().Be(0);
    }

    // ─── c2: отозванный ключ, неизвестная модель, формат тела ────────────────────────

    [Fact]
    public async Task ОтозванныйКлюч_403_ОбаПротокола()
    {
        _host.Upstream.Reset();
        var (key, id, _) = await IssueKeyAsync("отзыв");
        var admin = _host.CreateAuthenticatedClient();
        (await admin.DeleteAsync($"/api/admin/external-llm/keys/{id}"))
            .StatusCode.Should().Be(HttpStatusCode.OK);

        var anth = await _client.SendAsync(FacadeRequest("/ext/llm/v1/messages", key, Body()));
        anth.StatusCode.Should().Be(HttpStatusCode.Forbidden);
        var aerr = await anth.Content.ReadFromJsonAsync<JsonElement>();
        aerr.GetProperty("error").GetProperty("type").GetString().Should().Be("permission_error");
        aerr.GetProperty("error").GetProperty("message").GetString().Should().Be("Ключ отозван.");

        var oai = await _client.SendAsync(FacadeRequest("/ext/llm/v1/chat/completions", key, Body()));
        oai.StatusCode.Should().Be(HttpStatusCode.Forbidden);
        var oerr = await oai.Content.ReadFromJsonAsync<JsonElement>();
        oerr.GetProperty("error").GetProperty("code").GetString().Should().Be("permission_denied");
        oerr.GetProperty("error").GetProperty("message").GetString().Should().Be("Ключ отозван.");

        _host.Upstream.RequestCount.Should().Be(0);
    }

    [Fact]
    public async Task НеизвестнаяМодель_404_ФорматОбаПротокола()
    {
        _host.Upstream.Reset();
        var (key, _, _) = await IssueKeyAsync("чужая-модель");

        var anth = await _client.SendAsync(
            FacadeRequest("/ext/llm/v1/messages", key, new { model = "нет-такой", messages = Array.Empty<object>() }));
        anth.StatusCode.Should().Be(HttpStatusCode.NotFound);
        var aerr = await anth.Content.ReadFromJsonAsync<JsonElement>();
        aerr.GetProperty("error").GetProperty("type").GetString().Should().Be("not_found_error");

        var oai = await _client.SendAsync(
            FacadeRequest("/ext/llm/v1/chat/completions", key, new { model = "нет-такой", messages = Array.Empty<object>() }));
        oai.StatusCode.Should().Be(HttpStatusCode.NotFound);
        var oerr = await oai.Content.ReadFromJsonAsync<JsonElement>();
        oerr.GetProperty("error").GetProperty("code").GetString().Should().Be("model_not_found");

        _host.Upstream.RequestCount.Should().Be(0);
    }

    [Fact]
    public async Task МодельВнеAllowedModels_404()
    {
        _host.Upstream.Reset();
        var (key, _, _) = await IssueKeyAsync("модель-вне-прав", allowedModels: ["другая-модель"]);

        var resp = await _client.SendAsync(FacadeRequest("/ext/llm/v1/messages", key, Body()));
        resp.StatusCode.Should().Be(HttpStatusCode.NotFound);
        _host.Upstream.RequestCount.Should().Be(0);
    }

    // ─── c3: прокси байт-в-байт и SSE по мере прихода ───────────────────────────────

    [Fact]
    public async Task Прокси_СтатусITелоБайтВБайт_ОбаПротокола()
    {
        _host.Upstream.Reset();
        var (key, _, _) = await IssueKeyAsync("прокси");

        // Anthropic-маршрут: статус и тело движка доезжают как есть
        var anth = await _client.SendAsync(FacadeRequest("/ext/llm/v1/messages", key, Body()));
        anth.StatusCode.Should().Be(HttpStatusCode.OK);
        (await anth.Content.ReadAsStringAsync()).Should().Be("""{"ok":"движок","байты":"юникод ✓"}""");
        anth.Content.Headers.ContentType!.MediaType.Should().Be("application/json");

        // OpenAI-маршрут — то же
        var oai = await _client.SendAsync(FacadeRequest("/ext/llm/v1/chat/completions", key, Body()));
        oai.StatusCode.Should().Be(HttpStatusCode.OK);
        (await oai.Content.ReadAsStringAsync()).Should().Be("""{"ok":"движок","байты":"юникод ✓"}""");

        // Отказ движка (400 со своим телом) доезжает без подмены фасадом
        var err = await _client.SendAsync(FacadeRequest("/ext/llm/v1/messages", key,
            new { model = Model, messages = Array.Empty<object>(), probe = "upstream-error-marker" }));
        err.StatusCode.Should().Be(HttpStatusCode.BadRequest);
        (await err.Content.ReadAsStringAsync()).Should().Be("""{"upstream":"отказ движка"}""");
    }

    [Fact]
    public async Task Sse_ПерваяДельтаКлиентуДоЗавершенияДвижка()
    {
        _host.Upstream.Reset();
        _host.Upstream.ArmGate();
        var (key, _, _) = await IssueKeyAsync("sse");

        var resp = await _client.SendAsync(
            FacadeRequest("/ext/llm/v1/chat/completions", key,
                new { model = Model, messages = Array.Empty<object>(), stream = true }),
            HttpCompletionOption.ResponseHeadersRead);
        resp.StatusCode.Should().Be(HttpStatusCode.OK);
        resp.Content.Headers.ContentType!.MediaType.Should().Be("text/event-stream");

        var stream = await resp.Content.ReadAsStreamAsync();
        var reader = new StreamReader(stream);
        var first = await reader.ReadLineAsync().WaitAsync(TimeSpan.FromSeconds(10));
        first.Should().StartWith("data: ").And.Contain("первое");
        _host.Upstream.GateReleased.Should().BeFalse(
            "первая дельта дошла до клиента, пока движок ещё держит поток на воротах");

        _host.Upstream.ReleaseGate();
        var rest = await reader.ReadToEndAsync().WaitAsync(TimeSpan.FromSeconds(10));
        rest.Should().Contain("второе");
    }

    // ─── нормализация тела и лимит ───────────────────────────────────────────────────

    [Fact]
    public async Task Нормализация_ОпасныеПараметрыНеДоходятДоДвижка()
    {
        _host.Upstream.Reset();
        var (key, _, _) = await IssueKeyAsync("нормализация");

        var resp = await _client.SendAsync(FacadeRequest("/ext/llm/v1/chat/completions", key, new
        {
            model = Model,
            messages = Array.Empty<object>(),
            n = 3,
            max_tokens = 50_000,
            max_completion_tokens = 99_999,
            best_of = 2,
            chat_template = "evil-jinja",
            chat_template_kwargs = new { enable_thinking = false },
        }));
        resp.StatusCode.Should().Be(HttpStatusCode.OK);

        var seen = _host.Upstream.Received.Single();
        var sent = JsonNode.Parse(seen.Body)!.AsObject();
        sent["n"]!.GetValue<int>().Should().Be(1, "несколько до completions — роскошь, которую GPU снаружи не выдаёт");
        // GetInt64, не GetValue<int>: кламп вернул бы число, не гарантированно влезающее в int32.
        sent["max_tokens"]!.GetValue<JsonElement>().GetInt64().Should().Be(MaxOutputTokens);
        sent["max_completion_tokens"]!.GetValue<JsonElement>().GetInt64().Should().Be(MaxOutputTokens, "второе имя того же потолка");
        sent.ContainsKey("best_of").Should().BeFalse();
        sent.ContainsKey("chat_template").Should().BeFalse("произвольный Jinja-шаблон от чужого клиента — опасный параметр");
        sent["chat_template_kwargs"].Should().NotBeNull("переключатели — не шаблон, их оставляем");
    }

    // Д-Ф4 (ревью R-Ф4, robustness): кламп — для ЛЮБОГО числового ввода. TryGetValue<int>
    // молча не срабатывает на 99999999999 (вне int32) и на дробном, а -1 проходил бы
    // дальше как есть — vLLM трактует -1 как «без лимита».
    // Мутация: вернуть старое условие (TryGetValue<int> && tokens > maxOutputTokens) →
    // -1 и 99999999999 доедут до движка как есть, тест покраснеет.
    [Fact]
    public async Task Нормализация_MaxTokensЛюбоеЧисло_КлампитсяKPotolku()
    {
        _host.Upstream.Reset();
        var (key, _, _) = await IssueKeyAsync("кламп-числа");

        var resp = await _client.SendAsync(FacadeRequest("/ext/llm/v1/chat/completions", key, new
        {
            model = Model,
            messages = Array.Empty<object>(),
            max_tokens = -1,
            max_completion_tokens = 99_999_999_999L, // вне int32
        }));
        resp.StatusCode.Should().Be(HttpStatusCode.OK);

        var seen = _host.Upstream.Received.Single();
        var sent = JsonNode.Parse(seen.Body)!.AsObject();
        sent["max_tokens"]!.GetValue<JsonElement>().GetInt64().Should().Be(MaxOutputTokens,
            "-1 клампится к потолку: vLLM трактует -1 как «без лимита»");
        sent["max_completion_tokens"]!.GetValue<JsonElement>().GetInt64().Should().Be(MaxOutputTokens,
            "число вне int32 читается как long и клампится");
    }

    // Нечисловое max_tokens ("50000" строкой) — поле удаляется (движок берёт свой дефолт),
    // дробное сверх потолка — клампится. Мутация: не удалять нечисловое поле → ContainsKey
    // вернёт true, тест покраснеет.
    [Fact]
    public async Task Нормализация_MaxTokensНечисловое_ПолеУдаленоДробноеКлампится()
    {
        _host.Upstream.Reset();
        var (key, _, _) = await IssueKeyAsync("кламп-нечисловое");

        var resp = await _client.SendAsync(FacadeRequest("/ext/llm/v1/chat/completions", key, new
        {
            model = Model,
            messages = Array.Empty<object>(),
            max_tokens = "50000",
            max_completion_tokens = 50_000.5,
        }));
        resp.StatusCode.Should().Be(HttpStatusCode.OK);

        var seen = _host.Upstream.Received.Single();
        var sent = JsonNode.Parse(seen.Body)!.AsObject();
        sent.ContainsKey("max_tokens").Should().BeFalse("строка «50000» — не число, поле удалено");
        sent["max_completion_tokens"]!.GetValue<JsonElement>().GetInt64().Should().Be(MaxOutputTokens,
            "дробное сверх потолка читается как double и клампится");
    }

    // Дельта R-Ф4 (71cdffee): дробное max_tokens в допустимом диапазоне (0, потолок]
    // доезжает до движка ЦЕЛЫМ к Ceiling — строгий валидатор движка (pydantic strict)
    // отклонило бы дробное 400. Резерв квоты считает тем же Ceiling
    // (MaxTokensRequested, ExternalLlmEndpoints.cs:225) — тело и учёт согласованы.
    // Мутация: убрать ветку else if (Ceiling) → 500.5 доедет дробным, GetInt64
    // бросит InvalidOperationException — тест покраснеет.
    [Fact]
    public async Task Нормализация_MaxTokensДробноеВДиапазоне_ДоДвижкаЦелоеCeiling()
    {
        _host.Upstream.Reset();
        var (key, _, _) = await IssueKeyAsync("кламп-дробное-в-диапазоне");

        var resp = await _client.SendAsync(FacadeRequest("/ext/llm/v1/chat/completions", key, new
        {
            model = Model,
            messages = Array.Empty<object>(),
            max_tokens = 500.5,
            max_completion_tokens = 0.4,
        }));
        resp.StatusCode.Should().Be(HttpStatusCode.OK);

        var seen = _host.Upstream.Received.Single();
        var sent = JsonNode.Parse(seen.Body)!.AsObject();
        sent["max_tokens"]!.GetValue<JsonElement>().GetInt64().Should().Be(501,
            "дробное в диапазоне округляется к Ceiling — дробное строгий валидатор движка отклонил бы");
        sent["max_completion_tokens"]!.GetValue<JsonElement>().GetInt64().Should().Be(1,
            "0.4 → 1: резерв квоты и тело запроса согласованы (тот же Ceiling)");
    }

    [Fact]
    public async Task ТелоСверхЛимита_413_ИБэкендНеВызван()
    {
        _host.Upstream.Reset();
        var (key, _, _) = await IssueKeyAsync("лимит-тела");
        // Потолок хоста — 1 МиБ (ExternalLlm:MaxBodyBytes в конфиге TestHost)
        var big = new string('x', 1_500_000);

        var resp = await _client.SendAsync(FacadeRequest("/ext/llm/v1/messages", key,
            new { model = Model, messages = new object[] { new { role = "user", content = big } } }));
        resp.StatusCode.Should().Be(HttpStatusCode.RequestEntityTooLarge);
        var err = await resp.Content.ReadFromJsonAsync<JsonElement>();
        err.GetProperty("error").GetProperty("type").GetString().Should().Be("request_too_large");

        _host.Upstream.RequestCount.Should().Be(0);
    }

    // ─── c4: catch-all нет — служебные ручки vLLM закрыты ───────────────────────────

    [Theory]
    [InlineData("GET", "/ext/llm/v1/load_lora_adapter")]
    [InlineData("GET", "/ext/llm/metrics")]
    [InlineData("POST", "/ext/llm/v1/messages/count_tokens")]
    public async Task БезCatchAll_СлужебныеРучкиVLLM_404(string method, string path)
    {
        // GET-ветки перехватывал бы SPA-фолбэк (200+index.html) — замыкание периметра
        // в Program.cs (ветка UseWhen с ExternalLlmRouteMarker) отвечает 404.
        var resp = method == "GET"
            ? await _client.GetAsync(path)
            : await _client.SendAsync(new HttpRequestMessage(HttpMethod.Post, path)
            {
                Content = JsonContent.Create(new { model = Model }),
            });
        resp.StatusCode.Should().Be(HttpStatusCode.NotFound, "у фасада нет catch-all: {0}", path);
    }

    // ─── GET /v1/models: список из конфига, отфильтрованный правами ключа ───────────

    [Fact]
    public async Task Models_СписокФильтруетсяПоAllowedModels()
    {
        var (allKey, _, _) = await IssueKeyAsync("models-все");
        var (foreignKey, _, _) = await IssueKeyAsync("models-чужие", allowedModels: ["другая-модель"]);

        var all = await GetModelsAsync(allKey);
        all.StatusCode.Should().Be(HttpStatusCode.OK);
        var allBody = await all.Content.ReadFromJsonAsync<JsonElement>();
        allBody.GetProperty("object").GetString().Should().Be("list");
        allBody.GetProperty("data").EnumerateArray()
            .Select(m => m.GetProperty("id").GetString())
            .Should().Contain(Model);

        var foreign = await GetModelsAsync(foreignKey);
        foreign.StatusCode.Should().Be(HttpStatusCode.OK);
        var foreignBody = await foreign.Content.ReadFromJsonAsync<JsonElement>();
        foreignBody.GetProperty("data").EnumerateArray()
            .Should().BeEmpty("движок фасада чужой модели не видит");
    }

    // ─── c5: гигиена лога — ни секрета, ни тела, только префикс ─────────────────────

    [Fact]
    public async Task Лог_НиСекретаНиТела_ТолькоПрефикс()
    {
        _host.Upstream.Reset();
        var (key, _, prefix) = await IssueKeyAsync("гигиена-лога");
        var marker = "body-marker-" + Guid.NewGuid().ToString("N");

        // Успешный запрос: тело с маркером — в лог не должно попасть ни следом.
        var resp = await _client.SendAsync(FacadeRequest("/ext/llm/v1/messages", key, new
        {
            model = Model,
            messages = new object[] { new { role = "user", content = marker } },
        }));
        resp.StatusCode.Should().Be(HttpStatusCode.OK);

        // Префикс проверяем по warning-пути с ТЕМ ЖЕ ключом: success-строка фасада —
        // Information, а тестовый хост фильтрует его до Warning (appsettings.Testing.json,
        // секция Logging). Warning-строка фасада ключ тоже печатает только префиксом.
        var unknown = await _client.SendAsync(FacadeRequest("/ext/llm/v1/messages", key,
            new { model = "нет-такой", messages = Array.Empty<object>() }));
        unknown.StatusCode.Should().Be(HttpStatusCode.NotFound);

        var secret = key.Split('_', 3)[2];
        lock (_host.Logs.Entries)
        {
            _host.Logs.Entries.Should().OnlyContain(e => !e.Text.Contains(secret),
                "секрет ключа в лог не пишется");
            _host.Logs.Entries.Should().OnlyContain(e => !e.Text.Contains(marker),
                "тело запроса в лог не пишется");
        }
        _host.Logs.Entries.Should().Contain(e => e.Text.Contains(prefix),
            "ключ опознаётся по префиксу — это единственная его форма в логе");
    }

    // ─── Вспомогательное ─────────────────────────────────────────────────────────────

    private static object Body() => new { model = Model, messages = Array.Empty<object>() };

    private HttpRequestMessage FacadeRequest(string path, string? key, object body, bool bearer = false)
    {
        var req = new HttpRequestMessage(HttpMethod.Post, path) { Content = JsonContent.Create(body) };
        if (key is not null)
        {
            if (bearer) req.Headers.Authorization = new System.Net.Http.Headers.AuthenticationHeaderValue("Bearer", key);
            else req.Headers.TryAddWithoutValidation("x-api-key", key);
        }
        return req;
    }

    private async Task<HttpResponseMessage> GetModelsAsync(string? key)
    {
        var req = new HttpRequestMessage(HttpMethod.Get, "/ext/llm/v1/models");
        if (key is not null) req.Headers.TryAddWithoutValidation("x-api-key", key);
        return await _client.SendAsync(req);
    }

    // Ключ площадки через боевой админ-REST (Ф2): секрет показывается один раз в ответе.
    private async Task<(string Key, string Id, string Prefix)> IssueKeyAsync(string name, string[]? allowedModels = null)
    {
        var admin = _host.CreateAuthenticatedClient();
        var resp = await admin.PostAsJsonAsync("/api/admin/external-llm/keys", new
        {
            name,
            allowedModels = allowedModels ?? new[] { Model },
        });
        resp.StatusCode.Should().Be(HttpStatusCode.OK);
        var body = await resp.Content.ReadFromJsonAsync<JsonElement>();
        return (
            body.GetProperty("key").GetString()!,
            body.GetProperty("record").GetProperty("id").GetString()!,
            body.GetProperty("record").GetProperty("prefix").GetString()!);
    }

    // ─── Хост класса ─────────────────────────────────────────────────────────────────

    public sealed class TestHost : TestWebApplicationFactory
    {
        public FakeUpstream Upstream { get; } = new();
        public CollectingLogSink Logs { get; } = new();

        public TestHost()
        {
            // Фасад включён, один движок «test-model» за подменой; потолок тела 1 МиБ —
            // тест 413 шлёт 1,5 МиБ. Upstream поднимается в конструкторе фабрики, до
            // сборки хоста: адрес движка уходит в конфиг.
            ExtraConfig["ExternalLlm:Enabled"] = "true";
            ExtraConfig["ExternalLlm:Engines:0:Model"] = Model;
            ExtraConfig["ExternalLlm:Engines:0:UpstreamBaseUrl"] = Upstream.BaseUrl;
            ExtraConfig["ExternalLlm:Engines:0:MaxOutputTokens"] =
                MaxOutputTokens.ToString(System.Globalization.CultureInfo.InvariantCulture);
            ExtraConfig["ExternalLlm:MaxBodyBytes"] = (1 << 20).ToString(System.Globalization.CultureInfo.InvariantCulture);
            ExtraServices = services => services.AddSingleton<ILoggerProvider>(Logs);
        }
    }

    // ─── Подменный upstream: считает запросы, пишет тела, держит SSE до сигнала ──────

    public sealed class FakeUpstream : IDisposable
    {
        private readonly HttpListener _listener = new();
        private readonly CancellationTokenSource _cts = new();
        private readonly Task _loop;
        private ManualResetEventSlim? _gate;
        private volatile bool _probeDisconnect;

        public string BaseUrl { get; }
        public int RequestCount;
        public ConcurrentQueue<(string Path, string Body)> Received { get; } = new();
        public bool GateReleased => _gate?.IsSet ?? false;

        // Сигнал теста отмены: фасад оборвал соединение с движком (запись в поток
        // упала). Пересоздаётся в Reset — TCS однократен.
        public TaskCompletionSource<bool> DisconnectObserved { get; private set; } = NewTcs();
        private static TaskCompletionSource<bool> NewTcs() =>
            new(TaskCreationOptions.RunContinuationsAsynchronously);

        public FakeUpstream()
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
            Interlocked.Exchange(ref RequestCount, 0);
            Received.Clear();
            _gate = null;
            _probeDisconnect = false;
            DisconnectObserved = NewTcs();
        }

        public void ArmGate() => _gate = new ManualResetEventSlim(false);
        public void ReleaseGate() => _gate?.Set();

        // Ворота + зонд разрыва (тест отмены клиента): после открытия ворот движок
        // пробует писать в поток, пока соединение не оборвётся или не истечёт дедлайн.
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
            Interlocked.Increment(ref RequestCount);
            string body;
            using (var reader = new StreamReader(context.Request.InputStream))
                body = await reader.ReadToEndAsync();
            var path = context.Request.Url?.AbsolutePath ?? "";
            Received.Enqueue((path, body));

            try
            {
                if (path == "/v1/messages" || path == "/v1/chat/completions")
                {
                    if (body.Contains("upstream-error-marker"))
                    {
                        // Статус и тело отказа движка: фасад обязан доехать без подмены
                        context.Response.StatusCode = 400;
                        context.Response.ContentType = "application/json";
                        await context.Response.OutputStream.WriteAsync(
                            Encoding.UTF8.GetBytes("""{"upstream":"отказ движка"}"""));
                        return;
                    }
                    if (body.Contains("\"stream\":true"))
                    {
                        context.Response.StatusCode = 200;
                        context.Response.ContentType = "text/event-stream";
                        await context.Response.OutputStream.WriteAsync(
                            Encoding.UTF8.GetBytes("""data: {"delta":"первое"}""" + "\n\n"));
                        await context.Response.OutputStream.FlushAsync();
                        // Ворота: поток держится открытым, пока тест не прочитает первую
                        // дельту и не отпустит движок (c3: дельта раньше завершения).
                        if (_gate is { } gate)
                        {
                            try { gate.Wait(_cts.Token); }
                            catch (Exception ex) when (ex is OperationCanceledException or ObjectDisposedException) { }
                        }
                        if (_probeDisconnect)
                        {
                            // Тест отмены: после отмены клиента фасад РВЁТ соединение с
                            // движком (ctx.RequestAborted прошит в ReadAsync потока).
                            // Пробуем писать, пока соединение не оборвётся: первая запись
                            // может «уйти в буфер» до RST — ловим на последующих. Дедлайн
                            // 5 с: если соединение живо — сигнал не ставится, тест
                            // покраснеет на Wait(false).
                            var observed = DisconnectObserved;
                            var deadline = DateTime.UtcNow + TimeSpan.FromSeconds(5);
                            while (DateTime.UtcNow < deadline)
                            {
                                try
                                {
                                    await context.Response.OutputStream.WriteAsync(
                                        Encoding.UTF8.GetBytes("""data: {"delta":"проба"}""" + "\n\n"));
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
                        await context.Response.OutputStream.WriteAsync(
                            Encoding.UTF8.GetBytes("""data: {"delta":"второе"}""" + "\n\n"));
                        await context.Response.OutputStream.FlushAsync();
                        return;
                    }
                    context.Response.StatusCode = 200;
                    context.Response.ContentType = "application/json";
                    await context.Response.OutputStream.WriteAsync(
                        Encoding.UTF8.GetBytes("""{"ok":"движок","байты":"юникод ✓"}"""));
                    return;
                }
                context.Response.StatusCode = 404;
            }
            catch (Exception ex) when (ex is IOException or HttpListenerException or OperationCanceledException)
            {
                // Клиент (фасад) оборвал соединение — ответ уже неважен.
            }
            finally
            {
                context.Response.Close();
            }
        }

        private static int FreePort()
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

    // Сборщик записей лога (образец McpHttpTransportTests.CollectingLogSink): у TestServer
    // нет консольного вывода, а c5 требует проверить сам текст, ушедший в лог.
    public sealed class CollectingLogSink : ILoggerProvider
    {
        public List<(LogLevel Level, string Text)> Entries { get; } = [];

        public ILogger CreateLogger(string categoryName) => new Logger(this);
        public void Dispose() { }

        private sealed class Logger(CollectingLogSink sink) : ILogger
        {
            public IDisposable? BeginScope<TState>(TState state) where TState : notnull => null;
            public bool IsEnabled(LogLevel logLevel) => true;

            public void Log<TState>(LogLevel logLevel, EventId eventId, TState state, Exception? exception,
                Func<TState, Exception?, string> formatter)
            {
                lock (sink.Entries) sink.Entries.Add((logLevel, formatter(state, exception)));
            }
        }
    }
}

// Фасад выключен тумблером ExternalLlm:Enabled — маршруты отвечают 404 раньше проверки
// ключа (как выключенный шлюз, LlmGatewayEndpoints.cs:65-69). Свой хост: конфиг
// ExternalLlm заводится на уровне класса (ExtraConfig живёт до сборки хоста).
[Trait("Category", "Host")]
public sealed class ExternalLlmDisabledTests : IClassFixture<ExternalLlmDisabledTests.DisabledHost>
{
    private readonly DisabledHost _host;
    private readonly HttpClient _client;

    public ExternalLlmDisabledTests(DisabledHost host)
    {
        _host = host;
        _client = host.CreateClient();
    }

    public sealed class DisabledHost : TestWebApplicationFactory
    {
        public DisabledHost() => ExtraConfig["ExternalLlm:Enabled"] = "false";
    }

    [Theory]
    [InlineData("POST", "/ext/llm/v1/messages")]
    [InlineData("POST", "/ext/llm/v1/chat/completions")]
    [InlineData("GET", "/ext/llm/v1/models")]
    public async Task ВыключенныйФасад_ВсеМаршруты_404(string method, string path)
    {
        var resp = method == "GET"
            ? await _client.GetAsync(path)
            : await _client.SendAsync(new HttpRequestMessage(HttpMethod.Post, path)
            {
                Content = JsonContent.Create(new { model = "test-model", messages = Array.Empty<object>() }),
            });
        resp.StatusCode.Should().Be(HttpStatusCode.NotFound, "ExternalLlm:Enabled=false — 404 раньше ключа: {0}", path);
    }
}

// Хвост Ф4 (ревью R-Ф4): 503-ветка HttpRequestException — движок недоступен
// (соединение отклоняется): ExternalLlmEndpoints.cs:428-435. Свой хост: адрес
// мёртвого движка (свободный порт, который НЕ слушается) заводится в конфиге
// до сборки хоста — как у основного TestHost, только UpstreamBaseUrl ведёт в никуда.
[Trait("Category", "Host")]
public sealed class ExternalLlmEngineDownTests : IClassFixture<ExternalLlmEngineDownTests.DeadEngineHost>
{
    private const string Model = "test-model";

    private readonly DeadEngineHost _host;
    private readonly HttpClient _client;

    public ExternalLlmEngineDownTests(DeadEngineHost host)
    {
        _host = host;
        _client = host.CreateClient();
    }

    // Движок не ответил: 503 «Локальная модель сейчас недоступна» + Retry-After: 30,
    // тело — родной формат протокола (api_error / service_unavailable).
    [Fact]
    public async Task ДвижокНедоступен_503_ФорматAnthropic()
    {
        var (key, _, _) = await IssueKeyAsync("движок-упал");

        var resp = await _client.SendAsync(
            FacadeRequest("/ext/llm/v1/messages", key,
                new { model = Model, messages = Array.Empty<object>() }));
        resp.StatusCode.Should().Be(HttpStatusCode.ServiceUnavailable);
        resp.Headers.TryGetValues("Retry-After", out var retry).Should().BeTrue();
        retry!.Single().Should().Be("30");
        var err = await resp.Content.ReadFromJsonAsync<JsonElement>();
        err.GetProperty("type").GetString().Should().Be("error");
        err.GetProperty("error").GetProperty("type").GetString().Should().Be("api_error");
        err.GetProperty("error").GetProperty("message").GetString()
            .Should().Be("Локальная модель сейчас недоступна.");
    }

    [Fact]
    public async Task ДвижокНедоступен_503_ФорматOpenAI()
    {
        var (key, _, _) = await IssueKeyAsync("движок-упал-oai");

        var resp = await _client.SendAsync(
            FacadeRequest("/ext/llm/v1/chat/completions", key,
                new { model = Model, messages = Array.Empty<object>() }));
        resp.StatusCode.Should().Be(HttpStatusCode.ServiceUnavailable);
        resp.Headers.TryGetValues("Retry-After", out var retry).Should().BeTrue();
        retry!.Single().Should().Be("30");
        var err = await resp.Content.ReadFromJsonAsync<JsonElement>();
        err.GetProperty("error").GetProperty("code").GetString().Should().Be("service_unavailable");
        err.GetProperty("error").GetProperty("message").GetString()
            .Should().Be("Локальная модель сейчас недоступна.");
    }

    // ─── Вспомогательное (образец ExternalLlmEndpointsTests) ────────────────────────

    private HttpRequestMessage FacadeRequest(string path, string key, object body)
    {
        var req = new HttpRequestMessage(HttpMethod.Post, path) { Content = JsonContent.Create(body) };
        req.Headers.TryAddWithoutValidation("x-api-key", key);
        return req;
    }

    private async Task<(string Key, string Id, string Prefix)> IssueKeyAsync(string name)
    {
        var admin = _host.CreateAuthenticatedClient();
        var resp = await admin.PostAsJsonAsync("/api/admin/external-llm/keys", new
        {
            name,
            allowedModels = new[] { Model },
        });
        resp.StatusCode.Should().Be(HttpStatusCode.OK);
        var body = await resp.Content.ReadFromJsonAsync<JsonElement>();
        return (
            body.GetProperty("key").GetString()!,
            body.GetProperty("record").GetProperty("id").GetString()!,
            body.GetProperty("record").GetProperty("prefix").GetString()!);
    }

    public sealed class DeadEngineHost : TestWebApplicationFactory
    {
        public DeadEngineHost()
        {
            // Порт свободен и НЕ слушается: подключение отклоняется — как упавший vLLM.
            var port = FreePort();
            ExtraConfig["ExternalLlm:Enabled"] = "true";
            ExtraConfig["ExternalLlm:Engines:0:Model"] = Model;
            ExtraConfig["ExternalLlm:Engines:0:UpstreamBaseUrl"] = $"http://127.0.0.1:{port}";
            ExtraConfig["ExternalLlm:Engines:0:MaxOutputTokens"] = "1000";
        }

        private static int FreePort()
        {
            var probe = new TcpListener(IPAddress.Loopback, 0);
            probe.Start();
            var port = ((IPEndPoint)probe.LocalEndpoint).Port;
            probe.Stop();
            return port;
        }
    }
}

// Хвост Ф4 (ревью R-Ф4, блок «Конкурентность»): отмена клиента прекращает запрос
// к движку и освобождает соединение — ctx.RequestAborted прошит в SendAsync/ReadAsync
// (ExternalLlmEndpoints.cs:426, :502).
//
// Свой хост на НАСТОЯЩЕМ Kestrel (UseKestrel): инвариант — про обрыв РЕАЛЬНОГО
// TCP-соединения, а Kestrel и есть продакшн-сервер: обрыв клиента отменяет
// RequestAborted так же, как в проде.
//
// Отмена клиента имитируется ДИСПОЗИЦИЕЙ ответа: токен, переданный в SendAsync,
// привязан к операции отправки, и его отмена после возврата заголовков соединение
// НЕ закрывает (проверено экспериментом и на TestServer, и на Kestrel — фасад
// продолжал стримить, отмена до него не доходила). Dispose закрывает сокет —
// Kestrel видит обрыв и отменяет RequestAborted.
//
// Движок — тот же FakeUpstream с воротами и зондом разрыва: после отмены фасад
// рвёт соединение с движком, зонд ловит обрыв записи.
// Мутация: заменить ctx.RequestAborted на CancellationToken.None в цикле стрима
// (ReadAsync :502 и записи клиенту :513-514) → фасад перестаёт реагировать на
// отмену, зонд доживает до дедлина, сигнал TrySetResult(false) — тест краснеет
// (проверено в копии). Убрать токен только в ОДНОМ месте мало: ReadAsync и
// WriteAsync друг друга подстрахуют — тоже проверено экспериментом.
[Trait("Category", "Host")]
public sealed class ExternalLlmClientCancelTests : IClassFixture<ExternalLlmClientCancelTests.CancelHost>
{
    private const string Model = "test-model";

    private readonly CancelHost _host;
    private readonly HttpClient _client;

    public ExternalLlmClientCancelTests(CancelHost host)
    {
        _host = host;
        _client = host.CreateClient();
    }

    [Fact]
    public async Task ОтменаКлиента_РвётUpstream_СоединениеОсвобождено()
    {
        _host.Upstream.Reset();
        _host.Upstream.ArmGateWithDisconnectProbe();
        var (key, _, _) = await IssueKeyAsync("отмена-клиента");

        var resp = await _client.SendAsync(
            FacadeRequest("/ext/llm/v1/chat/completions", key,
                new { model = Model, messages = Array.Empty<object>(), stream = true }),
            HttpCompletionOption.ResponseHeadersRead);
        resp.StatusCode.Should().Be(HttpStatusCode.OK);

        var reader = new StreamReader(await resp.Content.ReadAsStreamAsync());
        var first = await reader.ReadLineAsync().WaitAsync(TimeSpan.FromSeconds(10));
        first.Should().StartWith("data: ").And.Contain("первое");

        // Отмена клиента = обрыв TCP-соединения. В HttpClient стрим-ответ прерывается
        // ДИСПОЗИЦИЕЙ ответа: токен, переданный в SendAsync, привязан к операции
        // отправки, и его отмена после возврата заголовков соединение НЕ закрывает
        // (проверено экспериментом на TestServer и Kestrel: фасад продолжал стримить,
        // отмена до него не доходила). Dispose закрывает сокет — сервер видит обрыв.
        resp.Dispose();

        _host.Upstream.ReleaseGate();

        (await _host.Upstream.DisconnectObserved.Task.WaitAsync(TimeSpan.FromSeconds(10)))
            .Should().BeTrue("отмена клиента рвёт запрос к движку: фасад закрыл соединение с upstream");
    }

    // ─── Вспомогательное (образец ExternalLlmEndpointsTests) ────────────────────────

    private HttpRequestMessage FacadeRequest(string path, string key, object body)
    {
        var req = new HttpRequestMessage(HttpMethod.Post, path) { Content = JsonContent.Create(body) };
        req.Headers.TryAddWithoutValidation("x-api-key", key);
        return req;
    }

    private async Task<(string Key, string Id, string Prefix)> IssueKeyAsync(string name)
    {
        var admin = _host.CreateAuthenticatedClient();
        var resp = await admin.PostAsJsonAsync("/api/admin/external-llm/keys", new
        {
            name,
            allowedModels = new[] { Model },
        });
        resp.StatusCode.Should().Be(HttpStatusCode.OK);
        var body = await resp.Content.ReadFromJsonAsync<JsonElement>();
        return (
            body.GetProperty("key").GetString()!,
            body.GetProperty("record").GetProperty("id").GetString()!,
            body.GetProperty("record").GetProperty("prefix").GetString()!);
    }

    public sealed class CancelHost : TestWebApplicationFactory
    {
        public ExternalLlmEndpointsTests.FakeUpstream Upstream { get; } = new();

        public CancelHost()
        {
            // Настоящий Kestrel на динамическом порту loopback: клиент отменяет
            // запрос → обрыв TCP → Kestrel отменяет RequestAborted фасада.
            UseKestrel(k => k.Listen(IPAddress.Loopback, 0));
            ExtraConfig["ExternalLlm:Enabled"] = "true";
            ExtraConfig["ExternalLlm:Engines:0:Model"] = Model;
            ExtraConfig["ExternalLlm:Engines:0:UpstreamBaseUrl"] = Upstream.BaseUrl;
            ExtraConfig["ExternalLlm:Engines:0:MaxOutputTokens"] = "1000";
            ExtraConfig["ExternalLlm:MaxBodyBytes"] = (1 << 20).ToString(System.Globalization.CultureInfo.InvariantCulture);
        }
    }
}