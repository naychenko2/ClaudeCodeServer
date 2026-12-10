using System.Globalization;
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

// Сторож петли в SSE-потоке фасада /ext/llm (шаг L5, ExternalLlmEndpoints.ProxyAsync):
// при LoopGuard.Enabled поток ОБОИХ протоколов идёт через LoopGuardSseFilter; сработавший
// детектор закрывает поток штатным хвостом протокола (BuildTermination), выход из цикла
// чтения рвёт соединение с vLLM, общий SettleUsage списывает оценку РОВНО ОДИН раз.
// Стенд — TestWebApplicationFactory по образцу ExternalLlmReasoningTests: маршруты боевого
// Program.cs, апстрим — HttpListener с петлевой фикстурой (50 разных слов × 3: детектор
// с дефолтами Window=400/Ngram=10/Repeats=3/MinWords=120/Span=30 срабатывает на 130-м
// слове — 10-словная n-грамма третьего повтора, подтверждение Span=30 дословно совпадает).
// Три хоста на класс: сторож включён (дефолт), выключен (c4 — байт в байт), невалидный
// конфиг Ngram=1000 (fail-open — поток доезжает целиком). Свой BusyKey у каждого:
// LocalEngineBusyTracker.Instance — синглтон на процесс, классы фасада делят слоты.
[Trait("Category", "Host")]
public sealed class ExternalLlmLoopGuardTests : IClassFixture<ExternalLlmLoopGuardTests.LoopGuardHost>
{
    private const string Model = "test-model";

    // Маркеры фикстур: после порога их в ответе клиента быть НЕ должно (c1, c2).
    private const string MarkerOpenAi = "MARKER_LOOP_OPENAI_never_delivered";
    private const string MarkerAnthropic = "MARKER_LOOP_ANTHROPIC_never_delivered";

    // Кусок петли: 50 РАЗНЫХ слов. Разные — чтобы первая сработавшая n-грамма была
    // ровно C[20..29] третьего повтора (слово 130): при совпадающих словах более
    // короткие n-граммы добирали бы повторы раньше и точка срабатывания уехала бы.
    private static readonly string[] LoopWords =
    [
        "alpha", "bravo", "delta", "echo", "foxtrot", "golf", "hotel", "india", "juliet",
        "kilo", "lima", "mike", "november", "oscar", "papa", "quebec", "romeo", "sierra",
        "tango", "uniform", "victor", "whiskey", "xray", "yankee", "zulu", "amber", "ember",
        "cedar", "dune", "fog", "gale", "haze", "ice", "jade", "knot", "lake", "mist",
        "opal", "pearl", "quartz", "rose", "stone", "timber", "urn", "vault", "wren",
        "yarn", "axle", "birch", "cove",
    ];

    private readonly LoopGuardHost _host;
    private readonly HttpClient _client;

    public ExternalLlmLoopGuardTests(LoopGuardHost host)
    {
        _host = host;
        _client = host.CreateClient();
    }

    // ─── c1: Anthropic-поток с повтором — штатное закрытие, маркер не доезжает ───────

    [Fact]
    public async Task AnthropicПотокСПетлёй_РовноОдинMessageStop_БлокЗакрыт_МаркераНет()
    {
        _host.Upstream.Reset();
        var (key, _) = await IssueKeyAsync("петля-anthropic");

        var resp = await _client.SendAsync(
            FacadeRequest("/ext/llm/v1/messages", key,
                new { model = Model, messages = Array.Empty<object>(), stream = true, marker = "loop-anthropic" }),
            HttpCompletionOption.ResponseHeadersRead);
        resp.StatusCode.Should().Be(HttpStatusCode.OK);
        resp.Content.Headers.ContentType!.MediaType.Should().Be("text/event-stream");

        var text = await resp.Content.ReadAsStringAsync();
        text.Should().NotContain(MarkerAnthropic,
            "байты после порога клиенту не отдаются — сработавшее событие и всё после него");
        text.Should().Contain("alpha bravo delta echo foxtrot",
            "поток до порога доехал — тест не зелёный на пустоте");

        var payloads = ParseDataPayloads(text);
        CountType(payloads, "message_stop").Should().Be(1,
            "ровно один message_stop — синтетический из BuildTermination, апстримский не доехал");
        CountType(payloads, "content_block_stop").Should().Be(1,
            "открытый text-блок закрыт синтетическим content_block_stop");
        CountType(payloads, "message_delta").Should().Be(1,
            "message_delta(end_turn) — синтетический, апстримский не доехал");
        payloads.Should().Contain(p => p.Contains("\"stop_reason\":\"end_turn\""),
            "закрытие — штатный хвост end_turn");
    }

    // ─── c2: OpenAI-поток с повтором — ровно один finish_reason:stop и один [DONE] ───

    [Fact]
    public async Task OpenAiПотокСПетлёй_РовноОдинFinishReasonStop_ОдинDone_МаркераНет()
    {
        _host.Upstream.Reset();
        var (key, _) = await IssueKeyAsync("петля-openai");

        var resp = await _client.SendAsync(
            FacadeRequest("/ext/llm/v1/chat/completions", key,
                new { model = Model, messages = Array.Empty<object>(), stream = true, marker = "loop-openai" }),
            HttpCompletionOption.ResponseHeadersRead);
        resp.StatusCode.Should().Be(HttpStatusCode.OK);

        var text = await resp.Content.ReadAsStringAsync();
        text.Should().NotContain(MarkerOpenAi,
            "байты после порога клиенту не отдаются");
        text.Should().Contain("alpha bravo delta echo foxtrot",
            "поток до порога доехал");

        var payloads = ParseDataPayloads(text);
        payloads.Count(p => p.Contains("\"finish_reason\":\"stop\"")).Should().Be(1,
            "ровно один finish_reason:stop — синтетический чанк закрытия");
        payloads.Count(p => p == "[DONE]").Should().Be(1,
            "ровно один [DONE] — из BuildTermination, апстримский не доехал");
    }

    // ─── c3: квота — списание >0 ровно один раз, резерв освобождён ───────────────────
    //
    // Списание оценки доказано записью леджера (MonthTokens > 0, EstimatedTokens ==
    // MonthTokens — usage петлевого потока не пришло). Освобождение резерва — по
    // заголовку остатка СЛЕДУЮЩЕГО запроса: Before-снапшот (L - spent - reserved);
    // если бы резерв петлевого запроса завис в _reserved, остаток был бы на 34 меньше.

    [Fact]
    public async Task КвотаПослеПетли_СписаниеОценкой_РезервОсвобождён()
    {
        _host.Upstream.Reset();
        const long Limit = 100_000;
        var (key, id) = await IssueKeyAsync("петля-квота", dailyTokenLimit: Limit);

        var resp = await _client.SendAsync(
            FacadeRequest("/ext/llm/v1/chat/completions", key,
                new { model = Model, messages = Array.Empty<object>(), stream = true, marker = "loop-openai" }),
            HttpCompletionOption.ResponseHeadersRead);
        resp.StatusCode.Should().Be(HttpStatusCode.OK);
        (await resp.Content.ReadAsStringAsync()).Should().NotContain(MarkerOpenAi);

        // Списание: >0, ровно одно (TryRelease леджера одноразовое — повторный Settle
        // того же резерва no-op), оценка (usage петлевого потока не пришло).
        var file = ReadUsageFile();
        var entry = file!.Keys[id];
        entry.MonthTokens.Should().BeGreaterThan(0,
            "после петлевого запроса леджер списал — Settle вызван");
        entry.EstimatedTokens.Should().Be(entry.MonthTokens,
            "петлевой поток оборван фасадом до usage — списана оценка");

        // Резерв освобождён: остаток следующего запроса = лимит − списанное, БЕЗ
        // зависшего резерва. Списание следующего запроса заголовок Before не меняет.
        var next = await _client.SendAsync(
            FacadeRequest("/ext/llm/v1/chat/completions", key,
                new { model = Model, messages = Array.Empty<object>(), marker = "after-loop" }));
        next.StatusCode.Should().Be(HttpStatusCode.OK,
            "резерв освобождён — следующий запрос того же ключа не получает 429");
        var remaining = long.Parse(next.Headers.GetValues("x-ratelimit-remaining-tokens-day").Single(),
            CultureInfo.InvariantCulture);
        remaining.Should().Be(Limit - entry.MonthTokens,
            "остаток = лимит − списанное: резерв петлевого запроса не завис в _reserved");
    }

    // ─── Конкурентность: два запроса параллельно — петля только в своём ──────────────
    //
    // Рандеву апстрима: обе сессии начинают писать, когда пришли оба запроса. Состояние
    // сторожа — только на запрос: чистый поток доезжает целиком, петля закрывается
    // только в своём соединении, квоты списываются порознь (два ключа — две записи).

    [Fact]
    public async Task ДваЗапросаПараллельно_ПетляТолькоВСвоём_ЧистыйДоезжает_КвотыПорознь()
    {
        _host.Upstream.Reset();
        _host.Upstream.ArmRendezvous(2);
        var (keyLoop, idLoop) = await IssueKeyAsync("параллель-петля");
        var (keyClean, idClean) = await IssueKeyAsync("параллель-чистый");

        var taskLoop = SendStreamAsync(keyLoop, "loop-openai");
        var taskClean = SendStreamAsync(keyClean, "clean");
        var (respLoop, textLoop) = await taskLoop;
        var (respClean, textClean) = await taskClean;

        respLoop.StatusCode.Should().Be(HttpStatusCode.OK);
        respClean.StatusCode.Should().Be(HttpStatusCode.OK);

        // Петля закрыта только в своём соединении.
        textLoop.Should().NotContain(MarkerOpenAi, "сработавшее событие и хвост не отданы");
        ParseDataPayloads(textLoop).Count(p => p == "[DONE]").Should().Be(1,
            "один [DONE] — синтетический; апстрим петлевого потока не доехал");

        // Чистый доезжает целиком: свои дельты на месте, маркер чужого (петлевого)
        // потока не просочился, свой [DONE] на месте.
        textClean.Should().Contain("думает clean шаг 2").And.Contain("ответ clean");
        textClean.Should().NotContain(MarkerOpenAi,
            "фильтры и буферы — на запрос: байты чужого потока не смешались");
        ParseDataPayloads(textClean).Count(p => p == "[DONE]").Should().Be(1,
            "свой [DONE] апстрима — поток чистого запроса не обрывался");

        // Квоты списаны порознь: по записи на каждый ключ.
        var file = ReadUsageFile();
        file!.Keys[idLoop].MonthTokens.Should().BeGreaterThan(0, "петлевой запрос списан");
        file.Keys[idClean].MonthTokens.Should().BeGreaterThan(0, "чистый запрос списан");
    }

    // ─── Отказ во время сторожа: апстрим оборвался после срабатывания ────────────────
    //
    // Выход из цикла — штатное завершение с Settle: клиент получает полное закрытие,
    // необработанное исключение наружу не выходит, леджер списывает оценку.

    [Fact]
    public async Task АпстримОборвалсяПослеСрабатывания_ШтатноеЗавершениеСоСписанием()
    {
        _host.Upstream.Reset();
        var (key, id) = await IssueKeyAsync("петля-обрыв");

        var resp = await _client.SendAsync(
            FacadeRequest("/ext/llm/v1/chat/completions", key,
                new { model = Model, messages = Array.Empty<object>(), stream = true, marker = "loop-openai-abrupt" }),
            HttpCompletionOption.ResponseHeadersRead);
        resp.StatusCode.Should().Be(HttpStatusCode.OK);

        var text = await resp.Content.ReadAsStringAsync();
        var payloads = ParseDataPayloads(text);
        payloads.Count(p => p.Contains("\"finish_reason\":\"stop\"")).Should().Be(1,
            "закрытие доехало даже при обрыве апстрима после срабатывания");
        payloads.Count(p => p == "[DONE]").Should().Be(1);

        var file = ReadUsageFile();
        file!.Keys[id].MonthTokens.Should().BeGreaterThan(0,
            "обрыв во время сторожа не теряет списание: общий Settle отработал");
    }

    // ─── Мусорное число в чанке (доработка L5, ревью 2f88151b): fail-open ────────────
    //
    // Апстрим присылает created: 1e400 (вне int64) и index: 3000000000 (вне int32).
    // До правки GetValue<long>/<int> бросали InvalidOperationException: ProcessEvent
    // ловит лишь JsonException, внутренний catch ProxyAsync — лишь
    // OperationCanceledException, исключение шло в внешний catch — ledger.Cancel
    // (расход НЕ списан), клиент получал оборванный поток без message_stop/[DONE].
    // После правки (TryGetValue, fail-open): поток доезжает целиком, расход списан
    // (SettleUsage).

    [Fact]
    public async Task МусорноеЧислоВЧанке_ПотокДоезжаетЦеликом_РасходСписан()
    {
        _host.Upstream.Reset();
        var (keyOpenAi, idOpenAi) = await IssueKeyAsync("мусор-openai");
        var (keyAnthropic, idAnthropic) = await IssueKeyAsync("мусор-anthropic");

        // OpenAI: created: 1e400 во всех чанках — исключение пришло бы на ПЕРВОМ.
        var respOpenAi = await _client.SendAsync(
            FacadeRequest("/ext/llm/v1/chat/completions", keyOpenAi,
                new { model = Model, messages = Array.Empty<object>(), stream = true, marker = "junk-openai" }),
            HttpCompletionOption.ResponseHeadersRead);
        respOpenAi.StatusCode.Should().Be(HttpStatusCode.OK);
        var textOpenAi = await respOpenAi.Content.ReadAsStringAsync();
        textOpenAi.Should().Contain("думает junk шаг 0").And.Contain("ответ junk",
            "дельты доехали — поток не оборван на первом же чанке");
        ParseDataPayloads(textOpenAi).Count(p => p == "[DONE]").Should().Be(1,
            "[DONE] доехал — поток завершился штатно");

        // Anthropic: index: 3000000000 (вне int32) в content_block_start.
        var respAnthropic = await _client.SendAsync(
            FacadeRequest("/ext/llm/v1/messages", keyAnthropic,
                new { model = Model, messages = Array.Empty<object>(), stream = true, marker = "junk-anthropic" }),
            HttpCompletionOption.ResponseHeadersRead);
        respAnthropic.StatusCode.Should().Be(HttpStatusCode.OK);
        var textAnthropic = await respAnthropic.Content.ReadAsStringAsync();
        textAnthropic.Should().Contain("ответ junk антропик", "дельта доехала");
        ParseDataPayloads(textAnthropic).Count(p => p.Contains("\"type\":\"message_stop\"")).Should().Be(1,
            "message_stop доехал — поток завершился штатно");

        // Расход списан (SettleUsage), а не возвращён (Cancel): запись леджера на
        // каждый ключ — при Cancel записей нет вовсе.
        var file = ReadUsageFile();
        file!.Keys[idOpenAi].MonthTokens.Should().BeGreaterThan(0,
            "мусорное число не теряет списание: SettleUsage, а не Cancel");
        file.Keys[idAnthropic].MonthTokens.Should().BeGreaterThan(0,
            "мусорный индекс не теряет списание: SettleUsage, а не Cancel");
    }

    // ─── Вспомогательное ─────────────────────────────────────────────────────────────

    private HttpRequestMessage FacadeRequest(string path, string key, object body)
    {
        var req = new HttpRequestMessage(HttpMethod.Post, path) { Content = JsonContent.Create(body) };
        req.Headers.TryAddWithoutValidation("x-api-key", key);
        return req;
    }

    private async Task<(HttpResponseMessage Resp, string Text)> SendStreamAsync(string key, string marker)
    {
        var resp = await _client.SendAsync(
            FacadeRequest("/ext/llm/v1/chat/completions", key,
                new { model = Model, messages = Array.Empty<object>(), stream = true, marker }),
            HttpCompletionOption.ResponseHeadersRead);
        return (resp, await resp.Content.ReadAsStringAsync());
    }

    private async Task<(string Key, string Id)> IssueKeyAsync(string name, long? dailyTokenLimit = null)
    {
        var admin = _host.CreateAuthenticatedClient();
        var resp = await admin.PostAsJsonAsync("/api/admin/external-llm/keys", new
        {
            name,
            allowedModels = new[] { Model },
            dailyTokenLimit,
        });
        resp.StatusCode.Should().Be(HttpStatusCode.OK);
        var body = await resp.Content.ReadFromJsonAsync<JsonElement>();
        return (body.GetProperty("key").GetString()!,
            body.GetProperty("record").GetProperty("id").GetString()!);
    }

    // Payload'ы data:-строк SSE-текста в исходном порядке (образец ExternalLlmReasoningTests).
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

    // Событий Anthropic с данным type (в data:-строке).
    private static int CountType(List<string> payloads, string type) =>
        payloads.Count(p => p.Contains("\"type\":\"" + type + "\""));

    private ExternalUsageFile? ReadUsageFile()
    {
        _host.Services.GetRequiredService<ExternalQuotaLedger>().Flush();
        var month = TimeZoneInfo.ConvertTime(DateTimeOffset.UtcNow,
                TimeZoneInfo.FindSystemTimeZoneById("Europe/Moscow")).ToString("yyyy-MM");
        var path = Path.Combine(_host.TempDir, ExternalKeyStore.DirName, $"usage-{month}.json");
        return File.Exists(path)
            ? JsonSerializer.Deserialize<ExternalUsageFile>(File.ReadAllText(path),
                new JsonSerializerOptions { PropertyNameCaseInsensitive = true })
            : null;
    }

    // ─── Фикстуры петлевого потока ───────────────────────────────────────────────────
    //
    // Собираются ЦЕЛИКОМ строкой: апстрим режет их на события с задержками (фильтр
    // переживает произвольные границы — проверено в L4), а тест выключенного сторожа
    // (c4) сверяет ответ клиента с этой же строкой байт в байт.

    // 30 дельт петли: 50 слов × 3, по 5 слов в дельте, каждая кончается пробелом
    // (хвост LoopDetector не копит — слова обрабатываются сразу).
    private static IEnumerable<string> LoopDeltaTexts()
    {
        for (var c = 0; c < 3; c++)
            for (var i = 0; i < 10; i++)
                yield return string.Join(' ', LoopWords.Skip(i * 5).Take(5)) + " ";
    }

    // OpenAI-поток: 30 дельт петли, маркер, finish_reason:stop, [DONE].
    // stopAfterChunk != null — обрыв после N-й дельты (маркер и хвост не пишутся).
    // internal: фикстуру сверяют и классы выключенного сторожа / невалидного конфига.
    internal static string BuildOpenAiLoopFixture(int? stopAfterChunk = null)
    {
        var sb = new StringBuilder();
        var n = 0;
        foreach (var text in LoopDeltaTexts())
        {
            if (stopAfterChunk is int stop && n >= stop) break;
            sb.Append("data: ").Append(OpenAiChunk(text)).Append("\n\n");
            n++;
        }
        if (stopAfterChunk is not null) return sb.ToString();
        sb.Append("data: ").Append(OpenAiChunk(MarkerOpenAi + " ")).Append("\n\n");
        sb.Append("data: {\"id\":\"chatcmpl-loop\",\"object\":\"chat.completion.chunk\",\"created\":1733800000,")
          .Append("\"model\":\"test-model\",\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"stop\"}]}\n\n");
        sb.Append("data: [DONE]\n\n");
        return sb.ToString();
    }

    private static string OpenAiChunk(string content) =>
        "{\"id\":\"chatcmpl-loop\",\"object\":\"chat.completion.chunk\",\"created\":1733800000,"
        + "\"model\":\"test-model\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\""
        + content + "\"}}]}";

    // Anthropic-поток: message_start, content_block_start, 30 дельт, маркер, хвост.
    // stopAfterChunk != null — обрыв после N-й дельты.
    private static string BuildAnthropicLoopFixture(int? stopAfterChunk = null)
    {
        var sb = new StringBuilder();
        sb.Append("event: message_start\n")
          .Append("data: {\"type\":\"message_start\",\"message\":{\"id\":\"msg_loop\",\"type\":\"message\",")
          .Append("\"role\":\"assistant\",\"content\":[],\"model\":\"test-model\",")
          .Append("\"usage\":{\"input_tokens\":42}}}\n\n");
        sb.Append("event: content_block_start\n")
          .Append("data: {\"type\":\"content_block_start\",\"index\":0,")
          .Append("\"content_block\":{\"type\":\"text\",\"text\":\"\"}}\n\n");
        var n = 0;
        foreach (var text in LoopDeltaTexts())
        {
            if (stopAfterChunk is int stop && n >= stop) break;
            sb.Append("event: content_block_delta\n")
              .Append("data: {\"type\":\"content_block_delta\",\"index\":0,")
              .Append("\"delta\":{\"type\":\"text_delta\",\"text\":\"").Append(text).Append("\"}}\n\n");
            n++;
        }
        if (stopAfterChunk is not null) return sb.ToString();
        sb.Append("event: content_block_delta\n")
          .Append("data: {\"type\":\"content_block_delta\",\"index\":0,")
          .Append("\"delta\":{\"type\":\"text_delta\",\"text\":\"").Append(MarkerAnthropic).Append(" \"}}\n\n");
        sb.Append("event: content_block_stop\n")
          .Append("data: {\"type\":\"content_block_stop\",\"index\":0}\n\n");
        sb.Append("event: message_delta\n")
          .Append("data: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"end_turn\",")
          .Append("\"stop_sequence\":null},\"usage\":{\"output_tokens\":999}}\n\n");
        sb.Append("event: message_stop\n")
          .Append("data: {\"type\":\"message_stop\"}\n\n");
        return sb.ToString();
    }

    // Чистый OpenAI-поток (параллельный тест): reasoning-дельты, контент, finish, [DONE].
    private static string BuildCleanFixture()
    {
        var sb = new StringBuilder();
        for (var i = 0; i < 3; i++)
            sb.Append("data: {\"id\":\"chatcmpl-clean\",\"object\":\"chat.completion.chunk\",")
              .Append("\"created\":1733800000,\"model\":\"test-model\",\"choices\":[{\"index\":0,")
              .Append("\"delta\":{\"reasoning\":\"думает clean шаг ").Append(i).Append("\"}}]}\n\n");
        sb.Append("data: {\"id\":\"chatcmpl-clean\",\"object\":\"chat.completion.chunk\",")
          .Append("\"created\":1733800000,\"model\":\"test-model\",\"choices\":[{\"index\":0,")
          .Append("\"delta\":{\"content\":\"ответ clean\"}}]}\n\n");
        sb.Append("data: {\"id\":\"chatcmpl-clean\",\"object\":\"chat.completion.chunk\",")
          .Append("\"created\":1733800000,\"model\":\"test-model\",\"choices\":[{\"index\":0,")
          .Append("\"delta\":{},\"finish_reason\":\"stop\"}]}\n\n");
        sb.Append("data: [DONE]\n\n");
        return sb.ToString();
    }

    // Поток с мусорным числом (доработка L5): created: 1e400 — валидный JSON, но
    // вне диапазона int64. До правки GetValue<long> бросал InvalidOperationException.
    private static string BuildOpenAiJunkNumberFixture()
    {
        var sb = new StringBuilder();
        foreach (var content in new[] { "думает junk шаг 0", "ответ junk" })
            sb.Append("data: {\"id\":\"chatcmpl-junk\",\"object\":\"chat.completion.chunk\",\"created\":1e400,")
              .Append("\"model\":\"test-model\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"")
              .Append(content).Append("\"}}]}\n\n");
        sb.Append("data: {\"id\":\"chatcmpl-junk\",\"object\":\"chat.completion.chunk\",\"created\":1e400,")
          .Append("\"model\":\"test-model\",\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"stop\"}]}\n\n");
        sb.Append("data: [DONE]\n\n");
        return sb.ToString();
    }

    // Поток с мусорным индексом (доработка L5): index: 3000000000 — валидный JSON,
    // но вне диапазона int32. До правки GetValue<int> бросал InvalidOperationException.
    private static string BuildAnthropicJunkIndexFixture()
    {
        var sb = new StringBuilder();
        sb.Append("event: content_block_start\n")
          .Append("data: {\"type\":\"content_block_start\",\"index\":3000000000,")
          .Append("\"content_block\":{\"type\":\"text\",\"text\":\"\"}}\n\n");
        sb.Append("event: content_block_delta\n")
          .Append("data: {\"type\":\"content_block_delta\",\"index\":3000000000,")
          .Append("\"delta\":{\"type\":\"text_delta\",\"text\":\"ответ junk антропик\"}}\n\n");
        sb.Append("event: content_block_stop\n")
          .Append("data: {\"type\":\"content_block_stop\",\"index\":3000000000}\n\n");
        sb.Append("event: message_delta\n")
          .Append("data: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"end_turn\",")
          .Append("\"stop_sequence\":null},\"usage\":{\"output_tokens\":7}}\n\n");
        sb.Append("event: message_stop\n")
          .Append("data: {\"type\":\"message_stop\"}\n\n");
        return sb.ToString();
    }

    // ─── Хост класса ─────────────────────────────────────────────────────────────────

    public sealed class LoopGuardHost : TestWebApplicationFactory
    {
        public LoopUpstream Upstream { get; } = new();

        public LoopGuardHost()
        {
            // Фасад включён, сторож — дефолт (Enabled=true, пороги 400/10/3/120/30).
            // Свой BusyKey: классы фасада делят синглтон LocalEngineBusyTracker.
            ExtraConfig["ExternalLlm:Enabled"] = "true";
            ExtraConfig["ExternalLlm:Engines:0:Model"] = Model;
            ExtraConfig["ExternalLlm:Engines:0:UpstreamBaseUrl"] = Upstream.BaseUrl;
            ExtraConfig["ExternalLlm:Engines:0:MaxOutputTokens"] = "1000";
            ExtraConfig["ExternalLlm:Engines:0:BusyKey"] = "ext-llm-loop-guard-tests";
            ExtraConfig["ExternalLlm:Engines:0:MaxConcurrent"] = "4";
        }
    }

    // ─── Подменный upstream: петлевые и чистый потоки, рандеву ───────────────────────

    public sealed class LoopUpstream : IDisposable
    {
        private readonly HttpListener _listener = new();
        private readonly CancellationTokenSource _cts = new();
        private readonly Task _loop;

        private int _arrived;
        private int _rendezvousCount;
        private TaskCompletionSource<bool>? _rendezvous;

        public string BaseUrl { get; }

        public LoopUpstream()
        {
            var port = FreePort();
            BaseUrl = $"http://127.0.0.1:{port}";
            _listener.Prefixes.Add(BaseUrl + "/");
            _listener.Start();
            _loop = Task.Run(AcceptLoopAsync);
        }

        public void Reset()
        {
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
                catch { return; }
                _ = Task.Run(() => HandleAsync(context));
            }
        }

        private async Task HandleAsync(HttpListenerContext context)
        {
            string body;
            using (var reader = new StreamReader(context.Request.InputStream))
                body = await reader.ReadToEndAsync();
            var path = context.Request.Url?.AbsolutePath ?? "";
            var marker = ExtractMarker(body);

            try
            {
                if (path == "/v1/chat/completions")
                {
                    if (marker == "loop-openai")
                    {
                        await WriteSseInChunksAsync(context, BuildOpenAiLoopFixture());
                        return;
                    }
                    if (marker == "loop-openai-abrupt")
                    {
                        // Обрыв после срабатывания (слово 130 — 26-я дельта): пишем 28
                        // дельт и закрываем соединение без маркера и хвоста.
                        await WriteSseInChunksAsync(context, BuildOpenAiLoopFixture(stopAfterChunk: 28));
                        return;
                    }
                    if (marker == "clean")
                    {
                        await WriteSseInChunksAsync(context, BuildCleanFixture());
                        return;
                    }
                    if (marker == "junk-openai")
                    {
                        await WriteSseInChunksAsync(context, BuildOpenAiJunkNumberFixture());
                        return;
                    }
                    if (marker == "after-loop")
                    {
                        // Нестрим-ответ на следующий запрос квот-теста.
                        context.Response.StatusCode = 200;
                        context.Response.ContentType = "application/json";
                        var json = Encoding.UTF8.GetBytes("{\"ok\":\"ok\"}");
                        context.Response.ContentLength64 = json.Length;
                        await context.Response.OutputStream.WriteAsync(json);
                        return;
                    }
                }
                else if (path == "/v1/messages" && marker == "loop-anthropic")
                {
                    await WriteSseInChunksAsync(context, BuildAnthropicLoopFixture());
                    return;
                }
                else if (path == "/v1/messages" && marker == "junk-anthropic")
                {
                    await WriteSseInChunksAsync(context, BuildAnthropicJunkIndexFixture());
                    return;
                }
                context.Response.StatusCode = 404;
            }
            catch (Exception ex) when (ex is IOException or HttpListenerException or OperationCanceledException)
            {
                // Фасад оборвал соединение (петля закрыта, using (response)) — ответ неважен.
            }
            finally
            {
                context.Response.Close();
            }
        }

        // Поток пишется по событиям с задержками: граници событий апстрима соответствуют
        // границам чтения фасада с запасом, рандеву гарантированно накладывается.
        private async Task WriteSseInChunksAsync(HttpListenerContext context, string fixture)
        {
            context.Response.StatusCode = 200;
            context.Response.ContentType = "text/event-stream";

            if (_rendezvous is not null)
            {
                if (Interlocked.Increment(ref _arrived) >= _rendezvousCount)
                    _rendezvous.TrySetResult(true);
                await _rendezvous.Task.WaitAsync(TimeSpan.FromSeconds(10), _cts.Token);
            }

            // Режем по границам событий («\n\n»), каждое событие — своей записью.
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

        private static string? ExtractMarker(string body)
        {
            const string prefix = "\"marker\":\"";
            var idx = body.IndexOf(prefix, StringComparison.Ordinal);
            if (idx < 0) return null;
            var start = idx + prefix.Length;
            var end = body.IndexOf('"', start);
            return end > start ? body[start..end] : null;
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
}

// c4: сторож ВЫКЛЮЧЕН (ExternalLlm:LoopGuard:Enabled=false) — тот же петлевой поток
// доезжает байт в байт, синтетических событий нет. Свой хост-подкласс: ExtraConfig
// живёт до сборки хоста (образец ExternalLlmDisabledTests в ExternalLlmEndpointsTests).
[Trait("Category", "Host")]
public sealed class ExternalLlmLoopGuardDisabledTests : IClassFixture<ExternalLlmLoopGuardDisabledTests.DisabledHost>
{
    private const string Model = "test-model";
    private const string MarkerOpenAi = "MARKER_LOOP_OPENAI_never_delivered";

    private readonly DisabledHost _host;
    private readonly HttpClient _client;

    public ExternalLlmLoopGuardDisabledTests(DisabledHost host)
    {
        _host = host;
        _client = host.CreateClient();
    }

    [Fact]
    public async Task СторожВыключен_ПотокДоезжаетБайтВБайт_СинтетикиНет()
    {
        _host.Upstream.Reset();
        var (key, _) = await IssueKeyAsync("сторож-выключен");

        var fixture = ExternalLlmLoopGuardTests.BuildOpenAiLoopFixture();
        var resp = await _client.SendAsync(
            FacadeRequest(key, new { model = Model, messages = Array.Empty<object>(), stream = true, marker = "loop-openai" }),
            HttpCompletionOption.ResponseHeadersRead);
        resp.StatusCode.Should().Be(HttpStatusCode.OK);
        resp.Content.Headers.ContentType!.MediaType.Should().Be("text/event-stream");

        var text = await resp.Content.ReadAsStringAsync();
        text.Should().Be(fixture,
            "сторож выключен: поток доезжает байт в байт, маркер и хвост апстрима на месте");
        text.Should().Contain(MarkerOpenAi, "маркер после порога доехал — сторож не резал");
        ParseDataPayloads(text).Count(p => p == "[DONE]").Should().Be(1,
            "один [DONE] — апстримский; синтетического закрытия нет");
    }

    private HttpRequestMessage FacadeRequest(string key, object body)
    {
        var req = new HttpRequestMessage(HttpMethod.Post, "/ext/llm/v1/chat/completions")
        {
            Content = JsonContent.Create(body),
        };
        req.Headers.TryAddWithoutValidation("x-api-key", key);
        return req;
    }

    private async Task<(string Key, string Id)> IssueKeyAsync(string name)
    {
        var admin = _host.CreateAuthenticatedClient();
        var resp = await admin.PostAsJsonAsync("/api/admin/external-llm/keys", new
        {
            name,
            allowedModels = new[] { Model },
        });
        resp.StatusCode.Should().Be(HttpStatusCode.OK);
        var body = await resp.Content.ReadFromJsonAsync<JsonElement>();
        return (body.GetProperty("key").GetString()!,
            body.GetProperty("record").GetProperty("id").GetString()!);
    }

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

    public sealed class DisabledHost : TestWebApplicationFactory
    {
        public ExternalLlmLoopGuardTests.LoopUpstream Upstream { get; } = new();

        public DisabledHost()
        {
            ExtraConfig["ExternalLlm:Enabled"] = "true";
            ExtraConfig["ExternalLlm:Engines:0:Model"] = Model;
            ExtraConfig["ExternalLlm:Engines:0:UpstreamBaseUrl"] = Upstream.BaseUrl;
            ExtraConfig["ExternalLlm:Engines:0:MaxOutputTokens"] = "1000";
            ExtraConfig["ExternalLlm:Engines:0:BusyKey"] = "ext-llm-loop-guard-disabled";
            // Сторож выключен: поток идёт как без него (presence_penalty по-прежнему
            // добавляется — это L3, отдельная ветка NormalizeBody).
            ExtraConfig["ExternalLlm:LoopGuard:Enabled"] = "false";
        }
    }
}

// Невалидный конфиг сторожа (находка R-L2 п.4): Ngram=1000 > Window+Span=430 — сторож
// НЕ создаётся (fail-open), поток доезжает целиком, 200; в лог уходит одна строка о
// невалидном конфиге. LoopDetector.cs:123 (GetRange) на таком конфиге бросил бы
// ArgumentOutOfRangeException — проверка, что исключение в поток не ушло.
[Trait("Category", "Host")]
public sealed class ExternalLlmLoopGuardBadConfigTests : IClassFixture<ExternalLlmLoopGuardBadConfigTests.BadConfigHost>
{
    private const string Model = "test-model";
    private const string MarkerOpenAi = "MARKER_LOOP_OPENAI_never_delivered";

    private readonly BadConfigHost _host;
    private readonly HttpClient _client;

    public ExternalLlmLoopGuardBadConfigTests(BadConfigHost host)
    {
        _host = host;
        _client = host.CreateClient();
    }

    [Fact]
    public async Task НевалидныйКонфигNgram_ПотокДоезжаетЦеликом_200_ЛогОдин()
    {
        _host.Upstream.Reset();
        var (key, _) = await IssueKeyAsync("плохой-конфиг");

        var fixture = ExternalLlmLoopGuardTests.BuildOpenAiLoopFixture();
        var resp = await _client.SendAsync(
            FacadeRequest(key, new { model = Model, messages = Array.Empty<object>(), stream = true, marker = "loop-openai" }),
            HttpCompletionOption.ResponseHeadersRead);
        resp.StatusCode.Should().Be(HttpStatusCode.OK,
            "fail-open: неверный конфиг сторожа не ломает поток");
        resp.Content.Headers.ContentType!.MediaType.Should().Be("text/event-stream");

        var text = await resp.Content.ReadAsStringAsync();
        text.Should().Be(fixture, "поток доезжает целиком — сторож не создан");
        text.Should().Contain(MarkerOpenAi, "маркер после порога доехал — сторож не резал");

        // Одна строка лога о невалидном конфиге (на запрос — по одной).
        var invalid = _host.Logs.Entries
            .Where(e => e.Text.Contains("конфиг LoopGuard невалиден"))
            .ToList();
        invalid.Should().HaveCount(1, "сторож не создан и об этом сказано одна строкой");
        invalid[0].Level.Should().Be(LogLevel.Warning);
    }

    private HttpRequestMessage FacadeRequest(string key, object body)
    {
        var req = new HttpRequestMessage(HttpMethod.Post, "/ext/llm/v1/chat/completions")
        {
            Content = JsonContent.Create(body),
        };
        req.Headers.TryAddWithoutValidation("x-api-key", key);
        return req;
    }

    private async Task<(string Key, string Id)> IssueKeyAsync(string name)
    {
        var admin = _host.CreateAuthenticatedClient();
        var resp = await admin.PostAsJsonAsync("/api/admin/external-llm/keys", new
        {
            name,
            allowedModels = new[] { Model },
        });
        resp.StatusCode.Should().Be(HttpStatusCode.OK);
        var body = await resp.Content.ReadFromJsonAsync<JsonElement>();
        return (body.GetProperty("key").GetString()!,
            body.GetProperty("record").GetProperty("id").GetString()!);
    }

    public sealed class BadConfigHost : TestWebApplicationFactory
    {
        public ExternalLlmLoopGuardTests.LoopUpstream Upstream { get; } = new();
        public ExternalLlmEndpointsTests.CollectingLogSink Logs { get; } = new();

        public BadConfigHost()
        {
            ExtraConfig["ExternalLlm:Enabled"] = "true";
            ExtraConfig["ExternalLlm:Engines:0:Model"] = Model;
            ExtraConfig["ExternalLlm:Engines:0:UpstreamBaseUrl"] = Upstream.BaseUrl;
            ExtraConfig["ExternalLlm:Engines:0:MaxOutputTokens"] = "1000";
            ExtraConfig["ExternalLlm:Engines:0:BusyKey"] = "ext-llm-loop-guard-badconfig";
            // Ngram=1000 > Window(400)+Span(30) — конфиг невалиден, сторож не создаётся.
            ExtraConfig["ExternalLlm:LoopGuard:Ngram"] = "1000";
            ExtraServices = services => services.AddSingleton<ILoggerProvider>(Logs);
        }
    }
}