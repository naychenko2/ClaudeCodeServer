using System.Net;
using System.Net.Http.Json;
using System.Net.Sockets;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using ClaudeHomeServer.Tests.Helpers;
using FluentAssertions;

namespace ClaudeHomeServer.Tests.Http;

// S4 фичи «локальные модели как внешний LLM-провайдер»: нормализация размышления
// в путь ОТВЕТА OpenAI-протокола (ExternalLlmEndpoints.ProxyAsync). Движок (vLLM 0.34)
// отдаёт размышление delta.reasoning / message.reasoning, клиенты (AI SDK
// openai-compatible, OpenCode) читают reasoning_content — фасад дублирует значение.
// Стенд — TestWebApplicationFactory: маршруты заведены боевым Program.cs. Апстрим —
// HttpListener, отдающий фикстуры S3 (Http/Fixtures, копия External/Fixtures из
// ClaudeHomeServer.Llm.Tests, сняты живьём с боевого движка 09.12.2026) и
// синтетические потоки с маркером запроса (параллельный тест c3).
[Trait("Category", "Host")]
public sealed class ExternalLlmReasoningTests : IClassFixture<ExternalLlmReasoningTests.ReasoningHost>
{
    private const string Model = "test-model";

    // Тело «движкового» отказа не-JSON: доезжает клиенту байт в байт (c4).
    private const string PlainTextBody = "не-JSON ✓ <b>raw</b>\nстрока два";

    private readonly ReasoningHost _host;
    private readonly HttpClient _client;

    public ExternalLlmReasoningTests(ReasoningHost host)
    {
        _host = host;
        _client = host.CreateClient();
    }

    // ─── c1: SSE-фикстура — reasoning_content рядом с reasoning, порядок сохранён ────

    [Fact]
    public async Task Sse_ФикстураS3_ReasoningContentРядомСReasoning_ПорядокСохранён()
    {
        _host.Upstream.Reset();
        var (key, _, _) = await IssueKeyAsync("sse-reasoning");

        var resp = await _client.SendAsync(
            FacadeRequest("/ext/llm/v1/chat/completions", key,
                new { model = Model, messages = Array.Empty<object>(), stream = true }),
            HttpCompletionOption.ResponseHeadersRead);
        resp.StatusCode.Should().Be(HttpStatusCode.OK);
        resp.Content.Headers.ContentType!.MediaType.Should().Be("text/event-stream");

        var fixture = ParseDataPayloads(FixtureText("chat-completions-reasoning-stream.sse"));
        var client = ParseDataPayloads(await resp.Content.ReadAsStringAsync());

        // Финальный чанк с usage (choices: []) попросил сам фасад (stream_options.
        // include_usage) — он служебный, клиенту не пробрасывается. Остальные события
        // фикстуры доезжают все, в исходном порядке.
        var expected = fixture.Where(p => !IsFinalUsageChunk(p)).ToList();
        client.Should().HaveCount(expected.Count,
            "клиент видит все события фикстуры, кроме финального usage-чанка");

        var reasoningSeen = 0;
        for (var i = 0; i < expected.Count; i++)
        {
            if (expected[i] == "[DONE]")
            {
                client[i].Should().Be("[DONE]");
                continue;
            }
            var f = JsonNode.Parse(expected[i])!;
            var c = JsonNode.Parse(client[i])!;
            var fDelta = FirstDelta(f, "choices");
            var cDelta = FirstDelta(c, "choices");
            if (fDelta?["reasoning"] is JsonValue rv && rv.GetValueKind() == JsonValueKind.String)
            {
                reasoningSeen++;
                cDelta!["reasoning_content"]!.GetValue<string>().Should().Be(rv.GetValue<string>(),
                    "событие {0}: reasoning_content дублирует reasoning", i);
                cDelta["reasoning"]!.GetValue<string>().Should().Be(rv.GetValue<string>(),
                    "событие {0}: исходный reasoning не перетёрт", i);
            }
            else
            {
                // Событие без reasoning пробрасывается байт в байт — JSON не пересобирался.
                client[i].Should().Be(expected[i], "событие {0} без reasoning не пересобиралось", i);
            }
        }
        reasoningSeen.Should().BeGreaterThan(0, "в фикстуре есть reasoning-дельты — без них тест пуст");
    }

    // ─── c2: нестрим-фикстура — message.reasoning_content, остальные поля равны ──────

    [Fact]
    public async Task Нестрим_ФикстураS3_MessageReasoningContentРядомСReasoning()
    {
        _host.Upstream.Reset();
        var (key, _, _) = await IssueKeyAsync("нестрим-reasoning");

        var resp = await _client.SendAsync(
            FacadeRequest("/ext/llm/v1/chat/completions", key,
                new { model = Model, messages = Array.Empty<object>() }));
        resp.StatusCode.Should().Be(HttpStatusCode.OK);

        var fixture = JsonNode.Parse(FixtureText("chat-completions-reasoning.json"))!.AsObject();
        var bodyBytes = await resp.Content.ReadAsByteArrayAsync();
        var body = JsonNode.Parse(Encoding.UTF8.GetString(bodyBytes))!.AsObject();

        // Доработка S4: апстрим объявил ContentLength64 (длину фикстуры), тело переписано
        // и стало длиннее — Content-Length фасада обязан совпадать с фактической длиной
        // тела (длину апстрима не пробрасываем, иначе контракт заголовок/тело нарушен:
        // проба ревью — заголовок 1253 против 1694 байт тела).
        resp.Content.Headers.ContentLength.Should().Be((long)bodyBytes.Length,
            "Content-Length совпадает с фактической длиной тела");

        var fMessage = fixture["choices"]![0]!["message"]!.AsObject();
        var message = body["choices"]![0]!["message"]!.AsObject();
        message["reasoning_content"]!.GetValue<string>().Should().Be(fMessage["reasoning"]!.GetValue<string>(),
            "reasoning_content дублирует message.reasoning");
        message["reasoning"]!.GetValue<string>().Should().Be(fMessage["reasoning"]!.GetValue<string>(),
            "исходный reasoning не перетёрт");

        // Остальные поля ответа равны исходным: нормализация тронула только message.
        // JSON-null (refusal, audio, logprobs…) — C# null у JsonNode: сравнение через
        // ToJsonStringOrHash, иначе NRE на null-узле.
        foreach (var (name, value) in fixture)
        {
            if (name == "choices") continue;
            JsonStringOf(body[name]).Should().Be(JsonStringOf(value),
                "поле {0} нормализацией не тронуто", name);
        }
        var fChoice = fixture["choices"]![0]!.AsObject();
        var choice = body["choices"]![0]!.AsObject();
        foreach (var (name, value) in fChoice)
        {
            if (name == "message") continue;
            JsonStringOf(choice[name]).Should().Be(JsonStringOf(value),
                "поле choice {0} нормализацией не тронуто", name);
        }
        foreach (var (name, value) in fMessage)
        {
            JsonStringOf(message[name]).Should().Be(JsonStringOf(value),
                "поле message {0} нормализацией не тронуто", name);
        }
    }

    // Узел → строка сравнения: JSON-null (C# null) — константа «null».
    private static string JsonStringOf(JsonNode? node) => node?.ToJsonString() ?? "null";

    // ─── c3: два одновременных SSE-запроса — фильтры не склеиваются ──────────────────
    //
    // Рандеву апстрима: обе сессии начинают писать только когда пришли ОБА запроса —
    // куски двух потоков гарантированно перемешиваются во времени. Мутация «фильтр в
    // static-поле, общий на все запросы» склеивает буфер двух соединений: клиент
    // увидит дельты чужого потока — тест краснеет.

    [Fact]
    public async Task ДваОдновременныхSseЗапроса_КаждыйПолучаетТолькоСвоиДельты_Оба200()
    {
        _host.Upstream.Reset();
        _host.Upstream.ArmRendezvous(2);
        var (key, _, _) = await IssueKeyAsync("параллель-sse");

        var taskA = SendMarkerStreamAsync(key, "A");
        var taskB = SendMarkerStreamAsync(key, "B");
        var (respA, textA) = await taskA;
        var (respB, textB) = await taskB;

        respA.StatusCode.Should().Be(HttpStatusCode.OK);
        respB.StatusCode.Should().Be(HttpStatusCode.OK);
        textA.Should().NotContain("думает B").And.NotContain("ответ B",
            "фильтр и буфер — на запрос: дельты чужого потока клиенту не попадают");
        textB.Should().NotContain("думает A").And.NotContain("ответ A");
        textA.Should().Contain("думает A шаг 0").And.Contain("думает A шаг 2");
        textB.Should().Contain("думает B шаг 0").And.Contain("думает B шаг 2");
    }

    // ─── c4: не-JSON тело движка — байт в байт ──────────────────────────────────────

    [Fact]
    public async Task ТелоДвижкаНеJson_ДоезжаетКлиентуБайтВБайт()
    {
        _host.Upstream.Reset();
        var (key, _, _) = await IssueKeyAsync("не-json");

        var resp = await _client.SendAsync(
            FacadeRequest("/ext/llm/v1/chat/completions", key,
                new { model = Model, messages = Array.Empty<object>(), probe = "text-plain-marker" }));
        resp.StatusCode.Should().Be(HttpStatusCode.OK);
        resp.Content.Headers.ContentType!.MediaType.Should().Be("text/plain");
        (await resp.Content.ReadAsStringAsync()).Should().Be(PlainTextBody,
            "неразбираемое тело уходит как есть — отказ операции без исключения наружу");
        // Доработка S4 (инвариант, не-JSON путь): Content-Length совпадает с фактической
        // длиной тела — заголовок выставляется по собранному телу, а не пробрасывается.
        resp.Content.Headers.ContentLength.Should().Be((long)Encoding.UTF8.GetByteCount(PlainTextBody),
            "Content-Length совпадает с фактической длиной тела");
    }

    // ─── Вспомогательное ─────────────────────────────────────────────────────────────

    private HttpRequestMessage FacadeRequest(string path, string key, object body)
    {
        var req = new HttpRequestMessage(HttpMethod.Post, path) { Content = JsonContent.Create(body) };
        req.Headers.TryAddWithoutValidation("x-api-key", key);
        return req;
    }

    private async Task<(HttpResponseMessage Resp, string Text)> SendMarkerStreamAsync(string key, string marker)
    {
        var resp = await _client.SendAsync(
            FacadeRequest("/ext/llm/v1/chat/completions", key,
                new { model = Model, messages = Array.Empty<object>(), stream = true, marker }),
            HttpCompletionOption.ResponseHeadersRead);
        var text = await resp.Content.ReadAsStringAsync();
        return (resp, text);
    }

    // Ключ площадки через боевой админ-REST (образец ExternalLlmEndpointsTests).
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

    // Payload'ы data:-строк SSE-текста в исходном порядке (CRLF-фрейминг не ломает).
    private static List<string> ParseDataPayloads(string sseText)
    {
        var payloads = new List<string>();
        foreach (var rawLine in sseText.Split('\n'))
        {
            var line = rawLine.TrimEnd('\r');
            if (!line.StartsWith("data:", StringComparison.Ordinal)) continue;
            payloads.Add(line["data:".Length..].TrimStart());
        }
        return payloads;
    }

    // Финальный чанк: JSON-объект с пустым массивом choices (образец
    // OpenAiUsageChunkFilter.IsFinalUsageChunk — та же эвристика на стороне теста).
    private static bool IsFinalUsageChunk(string payload)
    {
        if (payload.Length == 0 || payload == "[DONE]") return false;
        try
        {
            using var doc = JsonDocument.Parse(payload);
            return doc.RootElement.ValueKind == JsonValueKind.Object
                && doc.RootElement.TryGetProperty("choices", out var choices)
                && choices.ValueKind == JsonValueKind.Array
                && choices.GetArrayLength() == 0;
        }
        catch (JsonException)
        {
            return false;
        }
    }

    // choices[0].delta первого события (null — нет choices или delta).
    private static JsonObject? FirstDelta(JsonNode node, string arrayName)
    {
        if (node[arrayName] is not JsonArray arr || arr.Count == 0) return null;
        return arr[0]?["delta"] as JsonObject;
    }

    private static string FixtureText(string name) =>
        File.ReadAllText(Path.Combine(AppContext.BaseDirectory, "Http", "Fixtures", name));

    private static byte[] FixtureBytes(string name) =>
        File.ReadAllBytes(Path.Combine(AppContext.BaseDirectory, "Http", "Fixtures", name));

    // ─── Хост класса ─────────────────────────────────────────────────────────────────

    public sealed class ReasoningHost : TestWebApplicationFactory
    {
        public ReasoningUpstream Upstream { get; } = new();

        public ReasoningHost()
        {
            // Фасад включён, один движок «test-model» за подменой. Upstream поднимается
            // в конструкторе фабрики, до сборки хоста: адрес движка уходит в конфиг.
            // Свой BusyKey: LocalEngineBusyTracker.Instance — синглтон на процесс, и
            // классы фасада (xunit гоняет их параллельно) делят слоты общего ключа ""
            // (MaxConcurrent=2). Свой ключ изолирует этот класс от соседей; без него
            // параллельные классы ловят 503 «Модель занята» (проверено прогоном).
            ExtraConfig["ExternalLlm:Enabled"] = "true";
            ExtraConfig["ExternalLlm:Engines:0:Model"] = Model;
            ExtraConfig["ExternalLlm:Engines:0:UpstreamBaseUrl"] = Upstream.BaseUrl;
            ExtraConfig["ExternalLlm:Engines:0:MaxOutputTokens"] = "1000";
            ExtraConfig["ExternalLlm:Engines:0:BusyKey"] = "ext-llm-reasoning-tests";
        }
    }

    // ─── Подменный upstream: фикстуры S3 и синтетические потоки с маркером ──────────

    public sealed class ReasoningUpstream : IDisposable
    {
        private readonly HttpListener _listener = new();
        private readonly CancellationTokenSource _cts = new();
        private readonly Task _loop;

        // Рандеву параллельного теста (c3): обе SSE-сессии начинают писать, только
        // когда пришли оба запроса — куски двух потоков гарантированно накладываются.
        private int _arrived;
        private int _rendezvousCount;
        private TaskCompletionSource<bool>? _rendezvous;

        public string BaseUrl { get; }
        public int RequestCount;

        public ReasoningUpstream()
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
            _arrived = 0;
            _rendezvousCount = 0;
            _rendezvous = null;
        }

        public void ArmRendezvous(int count)
        {
            _rendezvousCount = count;
            _rendezvous = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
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

            try
            {
                if (path == "/v1/chat/completions")
                {
                    if (body.Contains("text-plain-marker"))
                    {
                        // Не-JSON тело движка (c4): доезжает байт в байт.
                        context.Response.StatusCode = 200;
                        context.Response.ContentType = "text/plain";
                        await context.Response.OutputStream.WriteAsync(Encoding.UTF8.GetBytes(PlainTextBody));
                        return;
                    }
                    if (body.Contains("\"stream\":true"))
                    {
                        await WriteSseAsync(context, body);
                        return;
                    }
                    // Нестрим (c2): фикстура S3 с message.reasoning. ContentLength64 — как у
                    // живого vLLM: движок честно объявляет длину фикстуры. Фасад переписывает
                    // тело (reasoning_content) и обязан выставить свой Content-Length — c2
                    // сверяет заголовок с фактической длиной тела.
                    var fixture = FixtureBytes("chat-completions-reasoning.json");
                    context.Response.StatusCode = 200;
                    context.Response.ContentType = "application/json";
                    context.Response.ContentLength64 = fixture.Length;
                    await context.Response.OutputStream.WriteAsync(fixture);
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

        private async Task WriteSseAsync(HttpListenerContext context, string body)
        {
            context.Response.StatusCode = 200;
            context.Response.ContentType = "text/event-stream";

            // Рандеву (c3): обе сессии стартуют одновременно. Дедлайн 10 с — защита
            // от зависания, если второй запрос не пришёл (тест в этом случае
            // покраснеет по таймауту, а не зависнет).
            if (_rendezvous is not null)
            {
                if (Interlocked.Increment(ref _arrived) >= _rendezvousCount)
                    _rendezvous.TrySetResult(true);
                await _rendezvous.Task.WaitAsync(TimeSpan.FromSeconds(10), _cts.Token);
            }

            var marker = ExtractMarker(body);
            if (marker is not null)
            {
                // Синтетический поток с маркером запроса (c3): reasoning-дельты,
                // контент-дельта, [DONE]. Каждое reasoning-событие пишется ДВУМЯ
                // частями с задержкой между ними: в буфере фильтра фасада гарантированно
                // есть незавершённое событие, пока второй поток кормит свой. Общий
                // фильтр (мутация: static-поле на все запросы) смешал бы два потока —
                // клиент увидел бы чужие дельты, тест покраснел бы. С фильтром на
                // запрос части склеиваются в полное событие — клиент видит свои дельты.
                for (var i = 0; i < 3; i++)
                {
                    // Полное событие с фреймингом; режем за 6 символов до конца
                    // (хвост «}}]}\n\n»): первая часть — незавершённый JSON, вторая
                    // достраивает событие. Склейка двух записей = исходное событие.
                    var full = $"data: {{\"id\":\"chatcmpl-par\",\"object\":\"chat.completion.chunk\",\"choices\":[{{\"index\":0,\"delta\":{{\"reasoning\":\"думает {marker} шаг {i}\"}}}}]}}\n\n";
                    var cut = full.Length - 6;
                    await WriteRawAsync(context, full[..cut]);
                    await Task.Delay(20, _cts.Token);
                    await WriteRawAsync(context, full[cut..]);
                    await Task.Delay(5, _cts.Token);
                }
                await WriteEventAsync(context,
                    $"data: {{\"id\":\"chatcmpl-par\",\"object\":\"chat.completion.chunk\",\"choices\":[{{\"index\":0,\"delta\":{{\"content\":\"ответ {marker}\"}}}}]}}");
                await WriteEventAsync(context, "data: [DONE]");
                return;
            }

            // Фикстура S3 (c1): пишется двумя кусками — граница события попадает
            // внутрь куска, фильтр обязан пережить произвольные границы.
            var fixture = FixtureBytes("chat-completions-reasoning-stream.sse");
            var split = fixture.Length / 2;
            await context.Response.OutputStream.WriteAsync(fixture.AsMemory(0, split));
            await context.Response.OutputStream.FlushAsync();
            await Task.Delay(5, _cts.Token);
            await context.Response.OutputStream.WriteAsync(fixture.AsMemory(split));
            await context.Response.OutputStream.FlushAsync();
        }

        private static string? ExtractMarker(string body)
        {
            const string prefix = "\"marker\":\"";
            var idx = body.IndexOf(prefix, StringComparison.Ordinal);
            if (idx < 0) return null;
            var start = idx + prefix.Length;
            var end = body.IndexOf('"', start);
            return end > start ? body[start..end] : null;
        }

        private static async Task WriteRawAsync(HttpListenerContext context, string text)
        {
            await context.Response.OutputStream.WriteAsync(Encoding.UTF8.GetBytes(text));
            await context.Response.OutputStream.FlushAsync();
        }

        private static Task WriteEventAsync(HttpListenerContext context, string dataLine) =>
            WriteRawAsync(context, dataLine + "\n\n");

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
}