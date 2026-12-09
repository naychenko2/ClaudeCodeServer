using System.Collections.Concurrent;
using System.Globalization;
using System.Net;
using System.Net.Http.Json;
using System.Net.Sockets;
using System.Text;
using System.Text.Json;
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

    // Тело запроса и ответ движка фиксированы: резерв = 37/4 = 9, списание оценки = 9 + 21/4 = 14.
    internal const string PlainBody = """{"model":"test-model","messages":[]}""";
    private const string PlainResponse = """{"ok":"движок"}""";
    private const int ReserveTokens = 9;      // PlainBody bytes / 4
    private const int SettleTokens = 14;      // 9 + PlainResponse bytes (21) / 4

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
        // 10 ключей × 5 одновременных запросов, суточный лимит каждого — 10 токенов:
        // влезает ровно один резерв на ключ (9 ≤ 10, второй: 9+9 > 10).
        var keys = new List<(string Key, string Id)>();
        for (var i = 0; i < 10; i++)
            keys.Add(await IssueKeyAsync($"гонка-{i}", dailyTokenLimit: 10));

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
        var (key, _) = await IssueKeyAsync("заголовки", dailyTokenLimit: 10, monthlyTokenLimit: 1000);

        var ok = await _client.SendAsync(FacadeRequest(key, PlainBody));
        ok.StatusCode.Should().Be(HttpStatusCode.OK);
        ok.Headers.GetValues("x-ratelimit-limit-tokens-day").Single().Should().Be("10");
        ok.Headers.GetValues("x-ratelimit-remaining-tokens-day").Single().Should().Be("10");
        ParseIso(ok.Headers.GetValues("x-ratelimit-reset-tokens-day").Single());
        ok.Headers.GetValues("x-ratelimit-limit-tokens-month").Single().Should().Be("1000");
        ok.Headers.GetValues("x-ratelimit-remaining-tokens-month").Single().Should().Be("1000");

        // Списание первого запроса (14) перекрыло суточный лимит: следующий — 429.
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

    // ─── c5: обрыв SSE без usage списывает оценку ───────────────────────────────────

    [Fact]
    public async Task ОбрывSSEБезUsage_ДваСписанияОценкиТретий429()
    {
        _host.Upstream.Reset();
        // Тело 70 байт → резерв 17; поток обрыва 21 байт → оценка выхода 5; списание 22.
        // Лимит подобран так, чтобы влезли ровно два списания: 22 + 17 ≤ 41, третье:
        // 44 + 17 > 41. Квота через обрывы не обходится.
        var (key, id) = await IssueKeyAsync("обрыв", dailyTokenLimit: 41);
        var body = """{"model":"test-model","messages":[],"stream":true,"probe":"sse-abort"}""";

        var first = await FacadeSendAsync(key, body, "/ext/llm/v1/chat/completions");
        first.StatusCode.Should().Be(HttpStatusCode.OK);
        var second = await FacadeSendAsync(key, body, "/ext/llm/v1/chat/completions");
        second.StatusCode.Should().Be(HttpStatusCode.OK);

        var third = await FacadeSendAsync(key, body, "/ext/llm/v1/chat/completions");
        third.StatusCode.Should().Be(HttpStatusCode.TooManyRequests);

        var file = ReadUsageFile();
        var entry = file!.Keys[id];
        entry.EstimatedTokens.Should().Be(44, "два списания оценки по 22");
        entry.MonthTokens.Should().Be(44);
    }

    // ─── c4: слот движка — 503 «Модель занята» ──────────────────────────────────────

    [Fact]
    public async Task СлотЗанят_503ИActiveНеРастёт()
    {
        using var slotHost = new SlotHost();
        using var client = slotHost.CreateClient();
        slotHost.Upstream.Reset();
        var (key, _) = await IssueKeyAsync("слот", host: slotHost);

        var activeBefore = LocalEngineBusyTracker.Instance.Active;
        // Слот движка занят «нашим» ходом: внешний запрос слота не получает.
        using var occupied = LocalEngineBusyTracker.Instance
            .TryEnter("quota-slot-busy", 1, raiseBusy: false);
        occupied.Should().NotBeNull();

        var resp = await client.SendAsync(FacadeRequest(key, PlainBody));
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
        long? monthlyTokenLimit = null, TestWebApplicationFactory? host = null)
    {
        var admin = (host ?? _host).CreateAuthenticatedClient();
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
                context.Response.StatusCode = 200;
                context.Response.ContentType = "application/json";
                // usage в Anthropic-формате: тест шлёт на /v1/messages.
                var payload = body.Contains("usage-marker")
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

    // Фейковое время леджера (c3): GetUtcNow под тестом.
    public sealed class FakeTimeProvider(DateTimeOffset now) : TimeProvider
    {
        public DateTimeOffset Now { get; set; } = now;
        public override DateTimeOffset GetUtcNow() => Now;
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
        // Лимит = списание одного запроса (14): влезает ровно один.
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