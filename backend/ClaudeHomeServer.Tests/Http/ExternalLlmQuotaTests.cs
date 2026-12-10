using System.Collections.Concurrent;
using System.Globalization;
using System.Net;
using System.Net.Http.Json;
using System.Net.Sockets;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using ClaudeHomeServer.Services.Llm;
using ClaudeHomeServer.Services.Llm.External;
using ClaudeHomeServer.Tests.Helpers;
using FluentAssertions;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;

namespace ClaudeHomeServer.Tests.Http;

// Квота, слот движка и учёт расхода фасада /ext/llm (карточка Ф5, разрез a705a20b §2, §3, §5):
// резерв до апстрима не даёт параллельным запросам перебежать лимит, 429 несёт Retry-After
// и остатки лимитов, границы суток/месяца — Europe/Moscow под фейковым TimeProvider, слот
// берётся из ЕДИНСТВЕННОГО LocalEngineBusyTracker, обрыв SSE без usage списывает оценку.
// Стенд — TestWebApplicationFactory (маршруты боевого Program.cs); подменный upstream —
// HttpListener с режимами: обычный JSON, JSON с usage и SSE-обрыв без usage.
[Trait("Category", "Host")]
public sealed class ExternalLlmQuotaTests : IClassFixture<ExternalLlmQuotaTests.QuotaHost>
{
    private const string Model = "test-model";

    // Тело запроса и ответ движка фиксированы: после нормализации тело 59 байт
    // (фасад добавил presence_penalty), резерв = 59/4 = 14, списание оценки = 14 + 21/4 = 19.
    internal const string PlainBody = """{"model":"test-model","messages":[]}""";
    private const string PlainResponse = """{"ok":"движок"}""";
    private const int ReserveTokens = 14;     // нормализованное тело (59 байт) / 4
    private const int SettleTokens = 19;      // 14 + PlainResponse bytes (21) / 4

    private readonly QuotaHost _host;
    private readonly HttpClient _client;

    public ExternalLlmQuotaTests(QuotaHost host)
    {
        _host = host;
        _client = host.CreateClient();
    }

    // ─── c1: параллельные запросы не перебегают лимит ───────────────────────────────

    [Fact]
    public async Task ПараллельныеЗапросыНеПеребегаютЛимит()
    {
        _host.Upstream.Reset();
        // 10 ключей × 5 одновременных запросов, суточный лимит каждого — 15 токенов:
        // влезает ровно один резерв на ключ (14 ≤ 15, второй: 14+14 > 15).
        var keys = new List<(string Key, string Id)>();
        for (var i = 0; i < 10; i++)
            keys.Add(await IssueKeyAsync($"гонка-{i}", dailyTokenLimit: 15));

        var requests = keys
            .SelectMany(k => Enumerable.Range(0, 5)
                .Select(_ => _client.SendAsync(FacadeRequest(k.Key, PlainBody))))
            .ToArray();
        var responses = await Task.WhenAll(requests);

        responses.Count(r => r.StatusCode == HttpStatusCode.OK).Should().Be(10);
        responses.Count(r => r.StatusCode == HttpStatusCode.TooManyRequests).Should().Be(40);

        // Ровно 10 списаний в файле расхода: по одному на каждый ключ гонки. Хост класса
        // общий с другими тестами, поэтому считаем по своим id, а не по всему файлу.
        var file = ReadUsageFile();
        var ids = keys.Select(k => k.Id).ToHashSet();
        var mine = file!.Keys.Where(kv => ids.Contains(kv.Key)).ToList();
        mine.Should().HaveCount(10, "ровно 10 списаний: по одному на влезевший запрос каждого ключа");
        foreach (var (_, entry) in mine)
            entry.MonthTokens.Should().Be(SettleTokens);
    }

    // ─── c2: заголовки остатков на 429 и на успехе ──────────────────────────────────

    [Fact]
    public async Task Отказ429_СRetryAfterИОстатками_УспехСОстаткамиДняИМесяца()
    {
        _host.Upstream.Reset();
        var (key, _) = await IssueKeyAsync("заголовки", dailyTokenLimit: 15, monthlyTokenLimit: 1000);

        var ok = await _client.SendAsync(FacadeRequest(key, PlainBody));
        ok.StatusCode.Should().Be(HttpStatusCode.OK);
        ok.Headers.GetValues("x-ratelimit-limit-tokens-day").Single().Should().Be("15");
        ok.Headers.GetValues("x-ratelimit-remaining-tokens-day").Single().Should().Be("15");
        ParseIso(ok.Headers.GetValues("x-ratelimit-reset-tokens-day").Single());
        ok.Headers.GetValues("x-ratelimit-limit-tokens-month").Single().Should().Be("1000");
        ok.Headers.GetValues("x-ratelimit-remaining-tokens-month").Single().Should().Be("1000");

        // Списание первого запроса (19) перекрыло суточный лимит (15): следующий — 429.
        var refused = await _client.SendAsync(FacadeRequest(key, PlainBody));
        refused.StatusCode.Should().Be(HttpStatusCode.TooManyRequests);
        refused.Headers.GetValues("Retry-After").Single().Should().MatchRegex("^[1-9][0-9]*$");
        refused.Headers.GetValues("x-ratelimit-remaining-tokens-day").Single().Should().Be("0");
        ParseIso(refused.Headers.GetValues("x-ratelimit-reset-tokens-day").Single());

        var err = await refused.Content.ReadFromJsonAsync<JsonElement>();
        err.GetProperty("error").GetProperty("type").GetString().Should().Be("rate_limit_error");
        err.GetProperty("error").GetProperty("message").GetString()
            .Should().Be("Исчерпана суточная квота ключа, сброс в 00:00 МСК.");
    }

    // ─── списание по usage (нестрим) ────────────────────────────────────────────────

    [Fact]
    public async Task НестримСUsage_СписываетсяФактНеОценка()
    {
        _host.Upstream.Reset();
        var (key, id) = await IssueKeyAsync("usage-факт", dailyTokenLimit: 1000);

        var resp = await _client.SendAsync(FacadeRequest(key,
            """{"model":"test-model","messages":[],"probe":"usage-marker"}"""));
        resp.StatusCode.Should().Be(HttpStatusCode.OK);

        var file = ReadUsageFile();
        var entry = file!.Keys[id];
        entry.MonthTokens.Should().Be(12, "usage движка: prompt_tokens 5 + completion_tokens 7");
        entry.EstimatedTokens.Should().Be(0);
    }

    // ─── Р49: кэш-токены Anthropic входят в расход ключа ──────────────────────────
    // Anthropic-usage отдаёт input_tokens БЕЗ кэша: основная часть промпта едет в
    // cache_creation_input_tokens/cache_read_input_tokens. Леджер обязан списывать сумму
    // четырёх составляющих, иначе квота ключа площадки занижается на порядки
    // (в проверке Р49: 1,15K вместо ≈57,7K при промпте ≈57,7K).

    [Fact]
    public async Task НестримСКэшПолями_РасходРавенСуммеЧетырёхСоставляющих()
    {
        _host.Upstream.Reset();
        var (key, id) = await IssueKeyAsync("usage-кэш-json", dailyTokenLimit: 1000);

        var resp = await _client.SendAsync(FacadeRequest(key,
            """{"model":"test-model","messages":[],"probe":"usage-cache-marker"}"""));
        resp.StatusCode.Should().Be(HttpStatusCode.OK);

        var file = ReadUsageFile();
        var entry = file!.Keys[id];
        entry.MonthTokens.Should().Be(1112,
            "input 5 + cache_creation 100 + cache_read 1000 + output 7");
        entry.EstimatedTokens.Should().Be(0);
    }

    [Fact]
    public async Task СтримAnthropic_СКэшПолями_РасходРавенСуммеЧетырёхСоставляющих()
    {
        _host.Upstream.Reset();
        var (key, id) = await IssueKeyAsync("usage-кэш-sse", dailyTokenLimit: 1000);
        var body = """{"model":"test-model","messages":[],"stream":true,"probe":"sse-anth-cache"}""";

        var resp = await FacadeSendAsync(key, body, "/ext/llm/v1/messages");
        resp.StatusCode.Should().Be(HttpStatusCode.OK);

        var file = ReadUsageFile();
        var entry = file!.Keys[id];
        entry.MonthTokens.Should().Be(1112,
            "message_delta: input 5 + cache_creation 100 + cache_read 1000 + output 7");
        entry.EstimatedTokens.Should().Be(0);
    }

    [Fact]
    public async Task СтримAnthropic_БезКэшПолей_РасходПрежний()
    {
        _host.Upstream.Reset();
        var (key, id) = await IssueKeyAsync("usage-sse-plain", dailyTokenLimit: 1000);
        var body = """{"model":"test-model","messages":[],"stream":true,"probe":"sse-anth-plain"}""";

        var resp = await FacadeSendAsync(key, body, "/ext/llm/v1/messages");
        resp.StatusCode.Should().Be(HttpStatusCode.OK);

        var file = ReadUsageFile();
        var entry = file!.Keys[id];
        entry.MonthTokens.Should().Be(12, "без cache-полей: input 5 + output 7 — как раньше");
        entry.EstimatedTokens.Should().Be(0);
    }

    // ─── c5: обрыв SSE без usage списывает оценку ───────────────────────────────────

    [Fact]
    public async Task ОбрывSSEБезUsage_ДваСписанияОценкиТретий429()
    {
        _host.Upstream.Reset();
        // Тело 133 байта (фасад добавил stream_options.include_usage и presence_penalty)
        // → резерв 33; поток обрыва 21 байт → оценка выхода 5; списание 38. Лимит
        // подобран так, чтобы влезли ровно два списания: 38 + 33 ≤ 76, третье:
        // 76 + 33 > 76. Квота через обрывы не обходится.
        var (key, id) = await IssueKeyAsync("обрыв", dailyTokenLimit: 76);
        var body = """{"model":"test-model","messages":[],"stream":true,"probe":"sse-abort"}""";

        var first = await FacadeSendAsync(key, body, "/ext/llm/v1/chat/completions");
        first.StatusCode.Should().Be(HttpStatusCode.OK);
        var second = await FacadeSendAsync(key, body, "/ext/llm/v1/chat/completions");
        second.StatusCode.Should().Be(HttpStatusCode.OK);

        var third = await FacadeSendAsync(key, body, "/ext/llm/v1/chat/completions");
        third.StatusCode.Should().Be(HttpStatusCode.TooManyRequests);

        var file = ReadUsageFile();
        var entry = file!.Keys[id];
        entry.EstimatedTokens.Should().Be(76, "два списания оценки по 38");
        entry.MonthTokens.Should().Be(76);
    }

    // ─── R-Ф5, п.2: оценка обрывов доходит до admin-REST (разрез §6, «≈» в UI) ──────

    [Fact]
    public async Task ОбрывSSE_UsageREST_ОтдаётEstimatedTokens()
    {
        _host.Upstream.Reset();
        var (key, id) = await IssueKeyAsync("оценка-в-rest", dailyTokenLimit: 1000);
        var body = """{"model":"test-model","messages":[],"stream":true,"probe":"sse-abort"}""";

        var resp = await FacadeSendAsync(key, body, "/ext/llm/v1/chat/completions");
        resp.StatusCode.Should().Be(HttpStatusCode.OK);

        // Леджер пишет файл расхода фоновым тактом: до GET — синхронный Flush, иначе
        // контроллер прочитает ещё не записанный файл (тонкость не продукта, а теста).
        _host.Services.GetRequiredService<ExternalQuotaLedger>().Flush();

        var admin = _host.CreateAuthenticatedClient();
        var usageResp = await admin.GetAsync("/api/admin/external-llm/usage");
        usageResp.StatusCode.Should().Be(HttpStatusCode.OK);
        var usage = await usageResp.Content.ReadFromJsonAsync<JsonElement>();
        var row = usage.EnumerateArray().Single(u => u.GetProperty("keyId").GetString() == id);
        // Сценарий c5: тело 133 байта (фасад добавил stream_options.include_usage
        // и presence_penalty) → резерв 33; поток обрыва 21 байт → оценка 33 + 5 = 38.
        row.GetProperty("estimatedTokens").GetInt64().Should().Be(38,
            "обрыв SSE без usage списывает оценку — она видна админу отдельным полем");
        row.GetProperty("monthTokens").GetInt64().Should().Be(38);
    }

    // ─── Хвост Ф8: stream_options.include_usage и служебный финальный чанк ──────────
    // Фасад сам добавляет stream_options.include_usage=true (клиент не просил), движок
    // отдаёт точный usage в финальном чанке с choices: [] — клиенту чанк не едет, леджер
    // получает факт, не оценку. Мутация «не добавлять параметр» → фильтр не включается,
    // чанк доезжает клиенту — тест краснеет.
    [Fact]
    public async Task СтримOpenAI_БезСвоегоIncludeUsage_ФинальныйЧанкНеКлиенту_ЛеджерФакт()
    {
        _host.Upstream.Reset();
        var (key, id) = await IssueKeyAsync("стрим-usage", dailyTokenLimit: 1000);
        var body = """{"model":"test-model","messages":[],"stream":true,"probe":"sse-usage"}""";

        var resp = await FacadeSendAsync(key, body, "/ext/llm/v1/chat/completions");
        resp.StatusCode.Should().Be(HttpStatusCode.OK);
        var sse = await resp.Content.ReadAsStringAsync();

        sse.Should().Contain("привет", "дельта доходит до клиента");
        sse.Should().Contain("[DONE]");
        sse.Should().NotContain("\"choices\":[]", "служебный финальный чанк клиенту не пробрасывается");
        sse.Should().NotContain("prompt_tokens");

        // Фасад добавил stream_options.include_usage=true в тело запроса движку.
        var sent = JsonNode.Parse(_host.Upstream.Received.Single())!.AsObject();
        sent["stream_options"]!["include_usage"]!.GetValue<bool>().Should().BeTrue(
            "фасад просит у движка точный usage сам");

        // Леджер получает точный usage, не оценку.
        var file = ReadUsageFile();
        var entry = file!.Keys[id];
        entry.MonthTokens.Should().Be(24, "usage финального чанка: prompt_tokens 11 + completion_tokens 13");
        entry.EstimatedTokens.Should().Be(0);
    }

    // Свой stream_options.include_usage клиента не трогаем: финальный чанк едет клиенту.
    [Fact]
    public async Task СтримOpenAI_СвойIncludeUsage_ФинальныйЧанкДоезжает()
    {
        _host.Upstream.Reset();
        var (key, _) = await IssueKeyAsync("стрим-свой-usage", dailyTokenLimit: 1000);
        var body = """{"model":"test-model","messages":[],"stream":true,"probe":"sse-usage","stream_options":{"include_usage":true}}""";

        var resp = await FacadeSendAsync(key, body, "/ext/llm/v1/chat/completions");
        resp.StatusCode.Should().Be(HttpStatusCode.OK);
        var sse = await resp.Content.ReadAsStringAsync();
        sse.Should().Contain("prompt_tokens", "клиент сам попросил usage — чанк проброшен");

        var sent = JsonNode.Parse(_host.Upstream.Received.Single())!.AsObject();
        sent["stream_options"]!["include_usage"]!.GetValue<bool>().Should().BeTrue(
            "свой stream_options клиента не изменён");
    }

    // c4 (слот движка — 503) живёт отдельным классом ExternalLlmSlotBusyTests ниже:
    // его хост SlotHost создаётся xunit через IClassFixture, `new` в теле теста
    // запрещён сторожем HostPerClassRatchet.

    // ─── Вспомогательное ─────────────────────────────────────────────────────────────

    private static void ParseIso(string value) =>
        DateTimeOffset.ParseExact(value, "yyyy-MM-ddTHH:mm:sszzz", CultureInfo.InvariantCulture);

    private HttpRequestMessage FacadeRequest(string key, string body) =>
        FacadeMessage(key, body);

    private Task<HttpResponseMessage> FacadeSendAsync(string key, string body, string path) =>
        _client.SendAsync(FacadeMessage(key, body, path));

    private HttpRequestMessage FacadeMessage(string key, string body,
        string path = "/ext/llm/v1/messages")
    {
        var req = new HttpRequestMessage(HttpMethod.Post, path)
        {
            Content = new StringContent(body, Encoding.UTF8, "application/json"),
        };
        req.Headers.TryAddWithoutValidation("x-api-key", key);
        return req;
    }

    private ExternalUsageFile? ReadUsageFile()
    {
        _host.Services.GetRequiredService<ExternalQuotaLedger>().Flush();
        var month = TimeZoneInfo.ConvertTime(DateTimeOffset.UtcNow,
                TimeZoneInfo.FindSystemTimeZoneById("Europe/Moscow")).ToString("yyyy-MM");
        var path = Path.Combine(_host.TempDir, ExternalKeyStore.DirName, $"usage-{month}.json");
        // Файл пишется camelCase (опции леджера) — читаем регистронезависимо, как стор.
        return File.Exists(path)
            ? JsonSerializer.Deserialize<ExternalUsageFile>(File.ReadAllText(path),
                new JsonSerializerOptions { PropertyNameCaseInsensitive = true })
            : null;
    }

    private async Task<(string Key, string Id)> IssueKeyAsync(string name, long? dailyTokenLimit = null,
        long? monthlyTokenLimit = null)
    {
        var admin = _host.CreateAuthenticatedClient();
        var resp = await admin.PostAsJsonAsync("/api/admin/external-llm/keys", new
        {
            name,
            allowedModels = new[] { Model },
            dailyTokenLimit,
            monthlyTokenLimit,
        });
        resp.StatusCode.Should().Be(HttpStatusCode.OK);
        var body = await resp.Content.ReadFromJsonAsync<JsonElement>();
        return (body.GetProperty("key").GetString()!,
            body.GetProperty("record").GetProperty("id").GetString()!);
    }

    // ─── Хост класса ─────────────────────────────────────────────────────────────────

    public sealed class QuotaHost : TestWebApplicationFactory
    {
        public FakeUpstream Upstream { get; } = new();

        public QuotaHost()
        {
            ExtraConfig["ExternalLlm:Enabled"] = "true";
            ExtraConfig["ExternalLlm:Engines:0:Model"] = Model;
            ExtraConfig["ExternalLlm:Engines:0:UpstreamBaseUrl"] = Upstream.BaseUrl;
            ExtraConfig["ExternalLlm:Engines:0:MaxOutputTokens"] = "1000";
            ExtraConfig["ExternalLlm:Engines:0:BusyKey"] = "quota-busy";
            // Слот в тестах квоты не мешает: потолок выше числа одновременных запросов.
            ExtraConfig["ExternalLlm:Engines:0:MaxConcurrent"] = "60";
            ExtraConfig["ExternalLlm:MaxBodyBytes"] = (1 << 20).ToString(CultureInfo.InvariantCulture);
        }
    }

    // Хост c4: слот движка — один, BusyKey свой (не пересекается с ключами других тестов).
    public sealed class SlotHost : TestWebApplicationFactory
    {
        public FakeUpstream Upstream { get; } = new();

        public SlotHost()
        {
            ExtraConfig["ExternalLlm:Enabled"] = "true";
            ExtraConfig["ExternalLlm:Engines:0:Model"] = Model;
            ExtraConfig["ExternalLlm:Engines:0:UpstreamBaseUrl"] = Upstream.BaseUrl;
            ExtraConfig["ExternalLlm:Engines:0:MaxOutputTokens"] = "1000";
            ExtraConfig["ExternalLlm:Engines:0:BusyKey"] = "quota-slot-busy";
            ExtraConfig["ExternalLlm:Engines:0:MaxConcurrent"] = "1";
            ExtraConfig["ExternalLlm:MaxBodyBytes"] = (1 << 20).ToString(CultureInfo.InvariantCulture);
        }
    }

    // Хост c3: время леджера — фейковое, подменяется через ExtraServices (регистрация
    // позже боевой — побеждает).
    public sealed class TimeHost : TestWebApplicationFactory
    {
        public FakeTimeProvider Time { get; } = new(new DateTimeOffset(2026, 12, 9, 20, 59, 59, 800, TimeSpan.Zero));
        public FakeUpstream Upstream { get; } = new();

        public TimeHost()
        {
            ExtraConfig["ExternalLlm:Enabled"] = "true";
            ExtraConfig["ExternalLlm:Engines:0:Model"] = Model;
            ExtraConfig["ExternalLlm:Engines:0:UpstreamBaseUrl"] = Upstream.BaseUrl;
            ExtraConfig["ExternalLlm:Engines:0:MaxOutputTokens"] = "1000";
            ExtraConfig["ExternalLlm:Engines:0:BusyKey"] = "quota-time-busy";
            ExtraConfig["ExternalLlm:Engines:0:MaxConcurrent"] = "60";
            ExtraConfig["ExternalLlm:MaxBodyBytes"] = (1 << 20).ToString(CultureInfo.InvariantCulture);
            ExtraServices = services => services.AddSingleton(sp =>
                new ExternalQuotaLedger(sp.GetRequiredService<IConfiguration>(), null, Time));
        }
    }

    // ─── Подменный upstream: JSON, JSON с usage, SSE-обрыв ──────────────────────────

    public sealed class FakeUpstream : IDisposable
    {
        private readonly HttpListener _listener = new();
        private readonly CancellationTokenSource _cts = new();
        private readonly Task _loop;

        public string BaseUrl { get; }
        public int RequestCount;
        public ConcurrentQueue<string> Received { get; } = new();

        public FakeUpstream()
        {
            var port = FreePort();
            BaseUrl = $"http://127.0.0.1:{port}";
            _listener.Prefixes.Add(BaseUrl + "/");
            _listener.Start();
            _loop = Task.Run(AcceptLoopAsync);
        }

        public void Reset()
        {
            Interlocked.Exchange(ref RequestCount, 0);
            Received.Clear();
        }

        private async Task AcceptLoopAsync()
        {
            while (!_cts.IsCancellationRequested)
            {
                HttpListenerContext context;
                try { context = await _listener.GetContextAsync().WaitAsync(_cts.Token); }
                catch { return; }
                _ = Task.Run(() => HandleAsync(context));
            }
        }

        private async Task HandleAsync(HttpListenerContext context)
        {
            Interlocked.Increment(ref RequestCount);
            string body;
            using (var reader = new StreamReader(context.Request.InputStream))
                body = await reader.ReadToEndAsync();
            Received.Enqueue(body);

            try
            {
                if (body.Contains("sse-abort"))
                {
                    // SSE-обрыв: одна дельта и закрытие без [DONE] и без usage.
                    context.Response.StatusCode = 200;
                    context.Response.ContentType = "text/event-stream";
                    await context.Response.OutputStream.WriteAsync(
                        Encoding.UTF8.GetBytes("""data: {"delta":"x"}""" + "\n\n"));
                    await context.Response.OutputStream.FlushAsync();
                    return;
                }
                if (body.Contains("sse-anth-"))
                {
                    // Anthropic-стрим: message_start с input (и кэшем), дельта, message_delta
                    // с итоговым usage. Режим sse-anth-plain — без cache-полей.
                    var withCache = body.Contains("sse-anth-cache");
                    var startUsage = withCache
                        ? """{"input_tokens":5,"cache_creation_input_tokens":100,"cache_read_input_tokens":1000}"""
                        : """{"input_tokens":5}""";
                    var deltaUsage = withCache
                        ? """{"input_tokens":5,"output_tokens":7,"cache_creation_input_tokens":100,"cache_read_input_tokens":1000}"""
                        : """{"input_tokens":5,"output_tokens":7}""";
                    var sse = "event: message_start\n"
                        + "data: {\"type\":\"message_start\",\"message\":{\"usage\":" + startUsage + "}}\n\n"
                        + "event: content_block_delta\n"
                        + "data: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"привет\"}}\n\n"
                        + "event: message_delta\n"
                        + "data: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"end_turn\"},\"usage\":" + deltaUsage + "}\n\n"
                        + "event: message_stop\n"
                        + "data: {\"type\":\"message_stop\"}\n\n";
                    context.Response.StatusCode = 200;
                    context.Response.ContentType = "text/event-stream";
                    await context.Response.OutputStream.WriteAsync(Encoding.UTF8.GetBytes(sse));
                    await context.Response.OutputStream.FlushAsync();
                    return;
                }
                if (body.Contains("sse-usage"))
                {
                    // OpenAI-стрим с финальным чанком: дельта, служебный чанк с usage
                    // (choices: []), [DONE]. Фасад просит usage сам (stream_options
                    // добавляет он) — служебный чанк клиенту не пробрасывает.
                    context.Response.StatusCode = 200;
                    context.Response.ContentType = "text/event-stream";
                    await context.Response.OutputStream.WriteAsync(Encoding.UTF8.GetBytes(
                        """data: {"choices":[{"delta":{"content":"привет"}}]}""" + "\n\n"));
                    await context.Response.OutputStream.FlushAsync();
                    await context.Response.OutputStream.WriteAsync(Encoding.UTF8.GetBytes(
                        """data: {"choices":[],"usage":{"prompt_tokens":11,"completion_tokens":13}}""" + "\n\n"));
                    await context.Response.OutputStream.WriteAsync(Encoding.UTF8.GetBytes(
                        "data: [DONE]" + "\n\n"));
                    await context.Response.OutputStream.FlushAsync();
                    return;
                }
                context.Response.StatusCode = 200;
                context.Response.ContentType = "application/json";
                // usage в Anthropic-формате: тест шлёт на /v1/messages.
                var payload = body.Contains("usage-cache-marker")
                    ? """{"ok":1,"usage":{"input_tokens":5,"output_tokens":7,"cache_creation_input_tokens":100,"cache_read_input_tokens":1000}}"""
                    : body.Contains("usage-marker")
                        ? """{"ok":1,"usage":{"input_tokens":5,"output_tokens":7}}"""
                        : PlainResponse;
                await context.Response.OutputStream.WriteAsync(Encoding.UTF8.GetBytes(payload));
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

    // ─── Подменный upstream режима «движок умер посреди потока» (R-Ф5) ──────────────
    // HttpListener закрывает ответ корректно, и ReadAsync фасада видит конец потока,
    // а не обрыв (списалась бы оценка — не то, что проверяет проба ревью). Обрыв
    // моделируется на сыром сокете: chunked-ответ, первый кусок дослан, соединение
    // закрыто БЕЗ терминального нуле-чунка — ReadAsync фасада падает IOException,
    // как у живого движка, умершего посреди генерации. Transfer-Encoding фасад
    // снимает (DroppedResponseHeaders), поэтому клиенту уходит чистый ответ.
    // (SO_LINGER(0) и Content-Length-ловушка не подошли: первое даёт graceful FIN —
    // фасад видит обычный конец потока (проверено экспериментом), второе фасад
    // пробрасывает клиенту и рвёт уже соединение теста.)

    public sealed class BrokenEngineUpstream : IDisposable
    {
        private readonly TcpListener _listener;
        private readonly CancellationTokenSource _cts = new();
        private readonly Task _loop;

        public string BaseUrl { get; }

        public BrokenEngineUpstream()
        {
            _listener = new TcpListener(IPAddress.Loopback, 0);
            _listener.Start();
            BaseUrl = $"http://127.0.0.1:{((IPEndPoint)_listener.LocalEndpoint).Port}";
            _loop = Task.Run(AcceptLoopAsync);
        }

        private async Task AcceptLoopAsync()
        {
            while (!_cts.IsCancellationRequested)
            {
                TcpClient client;
                try { client = await _listener.AcceptTcpClientAsync(_cts.Token); }
                catch { return; }
                _ = Task.Run(() => HandleAsync(client));
            }
        }

        private static async Task HandleAsync(TcpClient client)
        {
            try
            {
                using (client)
                {
                    var stream = client.GetStream();
                    // Запрос фасада (малое тело) умещается в буфер сокета — читать его
                    // до конца движку не обязательно: главное — ответить.
                    // Chunked: размер куска `data: {"delta":"x"}\n\n` — 21 байт = 0x15.
                    var head = Encoding.UTF8.GetBytes(
                        "HTTP/1.1 200 OK\r\n" +
                        "Content-Type: text/event-stream\r\n" +
                        "Cache-Control: no-cache\r\n" +
                        "Transfer-Encoding: chunked\r\n" +
                        "\r\n" +
                        "15\r\n" +
                        """data: {"delta":"x"}""" + "\n\n" + "\r\n");
                    await stream.WriteAsync(head);
                    await stream.FlushAsync();
                    // Даём фасаду получить заголовки, записать клиенту первый кусок и
                    // войти в ожидание продолжения — обрыв пришёлся на ReadAsync.
                    await Task.Delay(250);
                    // Закрытие БЕЗ терминального «0\\r\n\r\n»: поток фасада обрывается.
                    client.Close();
                }
            }
            catch (Exception ex) when (ex is IOException or SocketException or OperationCanceledException)
            {
                // Соединение разорвано — штатный исход режима.
            }
        }

        public void Dispose()
        {
            _cts.Cancel();
            try { _listener.Stop(); } catch (Exception ex) when (ex is ObjectDisposedException or SocketException) { }
            try { _loop.Wait(TimeSpan.FromSeconds(2)); } catch (Exception ex) when (ex is AggregateException or TimeoutException) { }
            _cts.Dispose();
        }
    }

    // ─── Подменный upstream режима «движок держит заголовки» (дельта R-Ф5) ──────────
    // Первое подключение принимается и БОЛЬШЕ НЕ ОТВЕЧАЕТ: фасад оказывается в фазе
    // SendAsync (резерв квоты уже сделан), клиент отменяет запрос — отмена бросает
    // TaskCanceledException до заголовков ответа движка. Последующие подключения
    // получают обычный JSON-ответ: следующий запрос ключа проверяется на 429 от
    // утечки резерва.

    public sealed class HoldingUpstream : IDisposable
    {
        private readonly TcpListener _listener;
        private readonly CancellationTokenSource _cts = new();
        private readonly Task _loop;
        private readonly TaskCompletionSource _firstReached = new(TaskCreationOptions.RunContinuationsAsynchronously);
        private int _seen;

        public string BaseUrl { get; }

        /// <summary>Фасад уже в фазе SendAsync: первое соединение принято и держится.</summary>
        public Task FirstRequestReached => _firstReached.Task;

        public HoldingUpstream()
        {
            _listener = new TcpListener(IPAddress.Loopback, 0);
            _listener.Start();
            BaseUrl = $"http://127.0.0.1:{((IPEndPoint)_listener.LocalEndpoint).Port}";
            _loop = Task.Run(AcceptLoopAsync);
        }

        private async Task AcceptLoopAsync()
        {
            while (!_cts.IsCancellationRequested)
            {
                TcpClient client;
                try { client = await _listener.AcceptTcpClientAsync(_cts.Token); }
                catch { return; }
                _ = Task.Run(() => HandleAsync(client));
            }
        }

        private async Task HandleAsync(TcpClient client)
        {
            try
            {
                using (client)
                {
                    var stream = client.GetStream();
                    if (Interlocked.Increment(ref _seen) == 1)
                    {
                        // Сигнал тесту: фасад в фазе SendAsync. Дальше — тишина:
                        // заголовки не придут, отмена клиента бросит исключение
                        // в SendAsync фасада. Держим соединение до Dispose хоста.
                        _firstReached.TrySetResult();
                        await Task.Delay(Timeout.Infinite, _cts.Token);
                        return;
                    }
                    var payload = Encoding.UTF8.GetBytes("""{"ok":"движок"}""");
                    var head = Encoding.UTF8.GetBytes(
                        "HTTP/1.1 200 OK\r\n" +
                        "Content-Type: application/json\r\n" +
                        "Content-Length: " + payload.Length + "\r\n" +
                        "Connection: close\r\n\r\n");
                    await stream.WriteAsync(head);
                    await stream.WriteAsync(payload);
                }
            }
            catch (Exception ex) when (ex is IOException or SocketException or OperationCanceledException)
            {
                // Соединение разорвано (отмена клиента / остановка хоста) — штатный исход.
            }
        }

        public void Dispose()
        {
            _cts.Cancel();
            try { _listener.Stop(); } catch (Exception ex) when (ex is ObjectDisposedException or SocketException) { }
            try { _loop.Wait(TimeSpan.FromSeconds(2)); } catch (Exception ex) when (ex is AggregateException or TimeoutException) { }
            _cts.Dispose();
        }
    }

    // Фейковое время леджера (c3): GetUtcNow под тестом.
    public sealed class FakeTimeProvider(DateTimeOffset now) : TimeProvider
    {
        public DateTimeOffset Now { get; set; } = now;
        public override DateTimeOffset GetUtcNow() => Now;
    }
}

// c4 живёт отдельным классом: хост SlotHost (один слот движка, свой BusyKey)
// создаётся xunit через IClassFixture — `new` в теле теста запрещён сторожем
// HostPerClassRatchet. Хост живёт в классе квоты рядом с QuotaHost.
[Trait("Category", "Host")]
public sealed class ExternalLlmSlotBusyTests : IClassFixture<ExternalLlmQuotaTests.SlotHost>
{
    private readonly ExternalLlmQuotaTests.SlotHost _host;
    private readonly HttpClient _client;

    public ExternalLlmSlotBusyTests(ExternalLlmQuotaTests.SlotHost host)
    {
        _host = host;
        _client = host.CreateClient();
    }

    [Fact]
    public async Task СлотЗанят_503ИActiveНеРастёт()
    {
        _host.Upstream.Reset();
        var (key, _) = await IssueKeyAsync("слот");

        var activeBefore = LocalEngineBusyTracker.Instance.Active;
        // Слот движка занят «нашим» ходом: внешний запрос слота не получает.
        using var occupied = LocalEngineBusyTracker.Instance
            .TryEnter("quota-slot-busy", 1, raiseBusy: false);
        occupied.Should().NotBeNull();

        var resp = await _client.SendAsync(Request(key, ExternalLlmQuotaTests.PlainBody));
        resp.StatusCode.Should().Be(HttpStatusCode.ServiceUnavailable);
        resp.Headers.GetValues("Retry-After").Single().Should().Be("5");
        var err = await resp.Content.ReadFromJsonAsync<JsonElement>();
        err.GetProperty("error").GetProperty("type").GetString().Should().Be("overloaded_error");
        err.GetProperty("error").GetProperty("message").GetString()
            .Should().Be("Модель занята, повторите через несколько секунд.");

        LocalEngineBusyTracker.Instance.Active.Should().Be(activeBefore,
            "raiseBusy:false не взводит признак «идёт ход»");
        LocalEngineBusyTracker.Instance.ActiveFor("quota-slot-busy").Should().Be(1);
    }

    private static HttpRequestMessage Request(string key, string body)
    {
        var req = new HttpRequestMessage(HttpMethod.Post, "/ext/llm/v1/messages")
        {
            Content = new StringContent(body, Encoding.UTF8, "application/json"),
        };
        req.Headers.TryAddWithoutValidation("x-api-key", key);
        return req;
    }

    private async Task<(string Key, string Id)> IssueKeyAsync(string name, long? dailyTokenLimit = null)
    {
        var admin = _host.CreateAuthenticatedClient();
        var resp = await admin.PostAsJsonAsync("/api/admin/external-llm/keys", new
        {
            name,
            allowedModels = new[] { "test-model" },
            dailyTokenLimit,
        });
        resp.StatusCode.Should().Be(HttpStatusCode.OK);
        var body = await resp.Content.ReadFromJsonAsync<JsonElement>();
        return (body.GetProperty("key").GetString()!,
            body.GetProperty("record").GetProperty("id").GetString()!);
    }
}

// c3 живёт отдельным классом: свой хост с фейковым временем леджера.
[Trait("Category", "Host")]
public sealed class ExternalLlmQuotaMoscowBoundaryTests : IClassFixture<ExternalLlmQuotaTests.TimeHost>
{
    private readonly ExternalLlmQuotaTests.TimeHost _host;
    private readonly HttpClient _client;

    public ExternalLlmQuotaMoscowBoundaryTests(ExternalLlmQuotaTests.TimeHost host)
    {
        _host = host;
        _client = host.CreateClient();
    }

    [Fact]
    public async Task ГраницаСутковМСК_2359_Отказ_0000_УспехIOстатокРавенЛимиту()
    {
        _host.Upstream.Reset();
        // Лимит 14 = резерв запроса (59/4): влезает ровно один; списание 19 лимит
        // перекрывает — второй запрос в тех же сутках получает 429.
        var (key, _) = await IssueKeyAsync("граница", dailyTokenLimit: 14);

        // 23:59:59.8 МСК 9 декабря: первый запрос списывает сутки полностью.
        var first = await _client.SendAsync(Request(key));
        first.StatusCode.Should().Be(HttpStatusCode.OK);

        // 23:59:59.9 МСК: сутки ещё те же — отказ.
        _host.Time.Now = new DateTimeOffset(2026, 12, 9, 20, 59, 59, 900, TimeSpan.Zero);
        var late = await _client.SendAsync(Request(key));
        late.StatusCode.Should().Be(HttpStatusCode.TooManyRequests);

        // 00:00:00.1 МСК 10 декабря: сутки сменились — успех, остаток равен лимиту.
        _host.Time.Now = new DateTimeOffset(2026, 12, 9, 21, 0, 0, 100, TimeSpan.Zero);
        var fresh = await _client.SendAsync(Request(key));
        fresh.StatusCode.Should().Be(HttpStatusCode.OK);
        fresh.Headers.GetValues("x-ratelimit-remaining-tokens-day").Single().Should().Be("14");
    }

    private static HttpRequestMessage Request(string key)
    {
        var req = new HttpRequestMessage(HttpMethod.Post, "/ext/llm/v1/messages")
        {
            Content = new StringContent(ExternalLlmQuotaTests.PlainBody, Encoding.UTF8, "application/json"),
        };
        req.Headers.TryAddWithoutValidation("x-api-key", key);
        return req;
    }

    private async Task<(string Key, string Id)> IssueKeyAsync(string name, long? dailyTokenLimit)
    {
        var admin = _host.CreateAuthenticatedClient();
        var resp = await admin.PostAsJsonAsync("/api/admin/external-llm/keys", new
        {
            name,
            allowedModels = new[] { "test-model" },
            dailyTokenLimit,
        });
        resp.StatusCode.Should().Be(HttpStatusCode.OK);
        var body = await resp.Content.ReadFromJsonAsync<JsonElement>();
        return (body.GetProperty("key").GetString()!,
            body.GetProperty("record").GetProperty("id").GetString()!);
    }
}

// ─── R-Ф5, п.1: движок рвёт TCP посреди SSE — резерв возвращается (ревью 0fb50092) ────
// Отдельный класс с фикстурой класса: хост со своим upstream (сырой сокет, обрыв
// посреди chunked-потока) создаётся самим xunit — `new` в теле теста запрещён
// сторожем HostPerClassRatchet. Upstream (BrokenEngineUpstream) живёт в классе
// квоты рядом с FakeUpstream.
[Trait("Category", "Host")]
public sealed class ExternalLlmBrokenEngineTests : IClassFixture<ExternalLlmBrokenEngineTests.BrokenEngineHost>
{
    private readonly BrokenEngineHost _host;
    private readonly HttpClient _client;

    public ExternalLlmBrokenEngineTests(BrokenEngineHost host)
    {
        _host = host;
        _client = host.CreateClient();
    }

    [Fact]
    public async Task РазрывTCPДвижкаПосредиSSE_РезервВозвращёнИ429НеДушит()
    {
        // Тело 50 байт → фасад нормализует в 113 (добавил stream_options.include_usage
        // и presence_penalty, 19010d6fd) → резерв 28; суточный лимит 30. До правки
        // каждый разрыв оставлял резерв в памяти навсегда: второй запрос (28+28 > 30)
        // получил бы 429 до рестарта. После правки резерв возвращается на ЛЮБОЙ исход
        // — все три проходят.
        var (key, _) = await IssueKeyAsync("разрыв-tcp", dailyTokenLimit: 30);

        for (var i = 1; i <= 3; i++)
        {
            using var resp = await _client.SendAsync(
                FacadeMessage(key, """{"model":"test-model","messages":[],"stream":true}""",
                    "/ext/llm/v1/chat/completions"),
                HttpCompletionOption.ResponseHeadersRead);
            resp.StatusCode.Should().Be(HttpStatusCode.OK,
                $"разрыв №{i}: ответ движка уже начат, разрыв посреди потока резерв не списывает");
            // Тело дочитывается до конца: разрыв движка соединение клиента не рвёт —
            // фасад завершает ответ сам. Заодно соединение живо до самого разрыва:
            // раньше dispose рвал RequestAborted, и фасад списывал оценку как при
            // обрыве КЛИЕНТА, а не при разрыве движка.
            var bytes = await resp.Content.ReadAsByteArrayAsync();
            bytes.Should().NotBeEmpty("первый кусок SSE фасад успел записать клиенту");
        }

        // Usage не изменился: ни одного списания — резерв возвращён, не списан.
        ReadUsageFile().Should().BeNull("разрыв движка не списывает: резерв возвращается");
    }

    // Хост: свой BusyKey (не пересекается с другими хостами), upstream — обрыв движка.
    public sealed class BrokenEngineHost : TestWebApplicationFactory
    {
        public ExternalLlmQuotaTests.BrokenEngineUpstream Upstream { get; } = new();

        public BrokenEngineHost()
        {
            ExtraConfig["ExternalLlm:Enabled"] = "true";
            ExtraConfig["ExternalLlm:Engines:0:Model"] = "test-model";
            ExtraConfig["ExternalLlm:Engines:0:UpstreamBaseUrl"] = Upstream.BaseUrl;
            ExtraConfig["ExternalLlm:Engines:0:MaxOutputTokens"] = "1000";
            ExtraConfig["ExternalLlm:Engines:0:BusyKey"] = "quota-broken-busy";
            ExtraConfig["ExternalLlm:Engines:0:MaxConcurrent"] = "60";
            ExtraConfig["ExternalLlm:MaxBodyBytes"] = (1 << 20).ToString(CultureInfo.InvariantCulture);
        }
    }

    private HttpRequestMessage FacadeMessage(string key, string body, string path)
    {
        var req = new HttpRequestMessage(HttpMethod.Post, path)
        {
            Content = new StringContent(body, Encoding.UTF8, "application/json"),
        };
        req.Headers.TryAddWithoutValidation("x-api-key", key);
        return req;
    }

    private ExternalUsageFile? ReadUsageFile()
    {
        _host.Services.GetRequiredService<ExternalQuotaLedger>().Flush();
        var month = TimeZoneInfo.ConvertTime(DateTimeOffset.UtcNow,
                TimeZoneInfo.FindSystemTimeZoneById("Europe/Moscow")).ToString("yyyy-MM");
        var path = Path.Combine(_host.TempDir, ExternalKeyStore.DirName, $"usage-{month}.json");
        // Файл пишется camelCase (опции леджера) — читаем регистронезависимо, как стор.
        return File.Exists(path)
            ? JsonSerializer.Deserialize<ExternalUsageFile>(File.ReadAllText(path),
                new JsonSerializerOptions { PropertyNameCaseInsensitive = true })
            : null;
    }

    private async Task<(string Key, string Id)> IssueKeyAsync(string name, long? dailyTokenLimit)
    {
        var admin = _host.CreateAuthenticatedClient();
        var resp = await admin.PostAsJsonAsync("/api/admin/external-llm/keys", new
        {
            name,
            allowedModels = new[] { "test-model" },
            dailyTokenLimit,
        });
        resp.StatusCode.Should().Be(HttpStatusCode.OK);
        var body = await resp.Content.ReadFromJsonAsync<JsonElement>();
        return (body.GetProperty("key").GetString()!,
            body.GetProperty("record").GetProperty("id").GetString()!);
    }
}

// ─── Дельта R-Ф5: отмена клиента ДО заголовков движка — резерв возвращается ─────────
// Отмена на фазе SendAsync (до заголовков ответа движка) бросает
// TaskCanceledException, которая не покрывалась catch фасада: резерв квоты
// оставался в леджере навсегда, и повторные отмены душили ключ 429 до рестарта.
// Хост — настоящий Kestrel: обрыв TCP клиента отменяет RequestAborted фасада,
// как в проде (образец CancelHost в ExternalLlmEndpointsTests).
[Trait("Category", "Host")]
public sealed class ExternalLlmClientAbortTests : IClassFixture<ExternalLlmClientAbortTests.AbortHost>
{
    private readonly AbortHost _host;
    private readonly HttpClient _client;

    public ExternalLlmClientAbortTests(AbortHost host)
    {
        _host = host;
        _client = host.CreateClient();
    }

    [Fact]
    public async Task ОтменаКлиентаДоЗаголовковДвижка_РезервВозвращён_СледующийЗапросНе429()
    {
        // Тело 59 байт → резерв 14; суточный лимит 15: влезает ровно один резерв.
        // При утечке резерва следующий запрос (14 + 14 > 15) получил бы 429.
        var (key, _) = await IssueKeyAsync("отмена-до-заголовков", dailyTokenLimit: 15);

        using var cts = new CancellationTokenSource();
        var first = _client.SendAsync(
            FacadeMessage(key, ExternalLlmQuotaTests.PlainBody),
            HttpCompletionOption.ResponseHeadersRead, cts.Token);

        // Фасад уже в фазе SendAsync: движок принял соединение и держит заголовки.
        await _host.Upstream.FirstRequestReached.WaitAsync(TimeSpan.FromSeconds(10));
        cts.Cancel();
        await first.Awaiting(t => t).Should().ThrowAsync<OperationCanceledException>();

        // Обработка отмены на стороне фасада асинхронна: ждём снятия резерва до
        // дедлина. При утечке резерва все попытки получат 429 — тест покраснеет.
        HttpResponseMessage? second = null;
        var deadline = DateTime.UtcNow.AddSeconds(5);
        while (DateTime.UtcNow < deadline)
        {
            second = await _client.SendAsync(FacadeMessage(key, ExternalLlmQuotaTests.PlainBody));
            if (second.StatusCode != HttpStatusCode.TooManyRequests) break;
            second.Dispose();
            await Task.Delay(50);
        }
        second!.StatusCode.Should().Be(HttpStatusCode.OK,
            "резерв отменённого запроса возвращён: следующий запрос ключа не задут 429");
    }

    // Хост: свой BusyKey (не пересекается с другими хостами), upstream держит заголовки.
    public sealed class AbortHost : TestWebApplicationFactory
    {
        public ExternalLlmQuotaTests.HoldingUpstream Upstream { get; } = new();

        public AbortHost()
        {
            // Настоящий Kestrel на динамическом порту loopback: клиент отменяет
            // запрос → обрыв TCP → Kestrel отменяет RequestAborted фасада.
            UseKestrel(k => k.Listen(IPAddress.Loopback, 0));
            ExtraConfig["ExternalLlm:Enabled"] = "true";
            ExtraConfig["ExternalLlm:Engines:0:Model"] = "test-model";
            ExtraConfig["ExternalLlm:Engines:0:UpstreamBaseUrl"] = Upstream.BaseUrl;
            ExtraConfig["ExternalLlm:Engines:0:MaxOutputTokens"] = "1000";
            ExtraConfig["ExternalLlm:Engines:0:BusyKey"] = "quota-abort-busy";
            ExtraConfig["ExternalLlm:Engines:0:MaxConcurrent"] = "60";
            ExtraConfig["ExternalLlm:MaxBodyBytes"] = (1 << 20).ToString(CultureInfo.InvariantCulture);
        }
    }

    private HttpRequestMessage FacadeMessage(string key, string body)
    {
        var req = new HttpRequestMessage(HttpMethod.Post, "/ext/llm/v1/messages")
        {
            Content = new StringContent(body, Encoding.UTF8, "application/json"),
        };
        req.Headers.TryAddWithoutValidation("x-api-key", key);
        return req;
    }

    private async Task<(string Key, string Id)> IssueKeyAsync(string name, long? dailyTokenLimit)
    {
        var admin = _host.CreateAuthenticatedClient();
        var resp = await admin.PostAsJsonAsync("/api/admin/external-llm/keys", new
        {
            name,
            allowedModels = new[] { "test-model" },
            dailyTokenLimit,
        });
        resp.StatusCode.Should().Be(HttpStatusCode.OK);
        var body = await resp.Content.ReadFromJsonAsync<JsonElement>();
        return (body.GetProperty("key").GetString()!,
            body.GetProperty("record").GetProperty("id").GetString()!);
    }
}