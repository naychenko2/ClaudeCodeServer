using System.Collections.Concurrent;
using System.Diagnostics;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.Composition;
using ClaudeHomeServer.Services.Llm;
using ClaudeHomeServer.Services.Llm.Gateway;
using ClaudeHomeServer.Services.Turn;

namespace ClaudeHomeServer.Tests.Services.Harness;

// H6L (эпик «Сменные харнессы»): живая поверхность драйвера поверх стенда H6E.
//
// Причина шага — блокер H6P от 14.12: драйвер H6D жил только на заглушке
// HarnessCcsStubSurface, а живой стенд H6E умел лишь одноходовый дым эталона. Здесь вторая
// реализация того же интерфейса IHarnessCcsSurface:
//   • снимки разворачиваются в РЕАЛЬНОЕ состояние стенда (файлы, заметки, задачи, знания,
//     толпа MCP, права, ограниченная персона, субагенты, уточнение, сжатие);
//   • ход идёт через настоящий шлюз /gw (UpstreamSelector + токен хода), модель — заглушка
//     H2B (решение H6L: сквозной прогон на стенде с заглушкой модели);
//   • MCP-инструменты отвечают ПО СОСТОЯНИЮ стенда: заметки, задачи и знания читаются из
//     развёрнутых файлов, а не из фиксированного сценария routes.json. Поэтому подмена снимка
//     (убранная цель сценария) ломает проверку — результат читается из фактического состояния;
//   • RouteProof и сетевые метрики считает тот же машинный код, что у заглушки
//     (HarnessCcsRunSupport), а не рука исполнителя.
// Прод, боевые конфиги и профили не трогаются: стенд — Testing, временный корень вне дерева,
// исходящей сети нет (менее того: модель — in-process заглушка).
public sealed class HarnessCcsLiveSurface : IHarnessCcsSurface
{
    /// <summary>Имя поверхности в строке замера: живой стенд H6E (+ заглушка модели H2B).</summary>
    public const string SurfaceName = HarnessRunMeasureContract.LiveSurface;

    private readonly string _root;
    private readonly HarnessFixture _fixture;
    private readonly StandStateMcpBackend _mcp;
    private readonly object _isoGate = new();
    private readonly Dictionary<string, HarnessCaseIsolation> _isolation = new(StringComparer.Ordinal);
    private readonly List<string> _rejections = [];
    private readonly object _traceGate = new();
    private readonly Dictionary<string, List<string>> _traces = new(StringComparer.Ordinal);
    private int _openCount;

    public string Name => SurfaceName;

    /// <summary>Порт шлюза стенда для контрольного события (connect на loopback → шлюз).</summary>
    public int GatewayPort { get; set; } = 18022;

    /// <summary>Фактический endpoint маршрута прогона; null — неизвестен (строка несёт
    /// null + unknown, а не выдуманный адрес).</summary>
    public string? LiveEndpoint { get; set; }

    /// <summary>Крючок проверки мутацией (c2): вызывается после разворота снимка и до хода.
    /// Тест убирает цель сценария из фактического состояния — прогон обязан провалиться.</summary>
    public Action<string>? AfterDeploy { get; set; }

    /// <param name="failModelGateway">Сбой шлюза LLM ДО upstream: проба честного нуля
    /// requests и строки Invalid без proof (c2, c3).</param>
    public HarnessCcsLiveSurface(bool failModelGateway = false)
    {
        _root = Path.Combine(Path.GetTempPath(), "h6l-live-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(_root);
        // Один журнал на фикстуру и стендовый MCP-бэкенд: tool-use/tool-result вызова через
        // /gw видны строке замера так же, как у заглушки.
        var journal = new HarnessJournal();
        _mcp = new StandStateMcpBackend(journal);
        _fixture = new HarnessFixture(_mcp, _mcp.CreateHandler(), journal, failModelGateway);
    }

    /// <summary>Зарегистрировать трассы strace -yy прогона ДО исполнения — общий контракт
    /// H6P-NET. Живой сквозной прогон 80 строк в процессе трасс не пишет, поэтому его строки
    /// несут сеть unknown (trace-absent), а не ноль; живой ход эталона регистрирует трассу.</summary>
    public void RegisterTrace(string runKey, params string[] traceLogs)
    {
        lock (_traceGate)
        {
            if (!_traces.TryGetValue(runKey, out var list)) _traces[runKey] = list = [];
            list.AddRange(traceLogs);
        }
    }

    public IReadOnlyList<string> TraceLogsOf(string runKey)
    {
        lock (_traceGate) return _traces.TryGetValue(runKey, out var list) ? [.. list] : [];
    }

    public IReadOnlyList<string> Rejections
    {
        get { lock (_rejections) return [.. _rejections]; }
    }

    public int IsolationOpens => Volatile.Read(ref _openCount);

    public static string RunKey(string runVersion, string series, string caseId, string cacheMode, int attempt) =>
        HarnessRunLedger.KeyOf(runVersion, series, caseId, cacheMode, attempt);

    /// <summary>Изоляция открывается на ПОЛНЫЙ ключ прогона «версия × серия × сценарий ×
    /// режим кэша × попытка» (HarnessRunLedger.KeyOf): разные серия, режим и попытка одного
    /// сценария — своя изоляция и своё открытие счётчика IsolationOpens.</summary>
    private HarnessCaseIsolation IsolationOf(string runKey, string runVersion)
    {
        lock (_isoGate)
        {
            if (!_isolation.TryGetValue(runKey, out var iso))
            {
                iso = new HarnessCaseIsolation(runVersion);
                _isolation[runKey] = iso;
                _openCount++;
            }
            return iso;
        }
    }

    /// <summary>Разворот снимка в фактическое состояние стенда: реальные файлы по путям сида.</summary>
    public HarnessSeedDeployment DeploySnapshot(HarnessSnapshotSeed seed, string caseRoot) =>
        HarnessStandCases.Deploy(seed, caseRoot);

    /// <summary>Один прогон сценария на живой поверхности: изоляция → разворот снимка → ход
    /// через /gw → действие агента через поверхности стенда → проверка фактического состояния
    /// → строка замера с машинным RouteProof и сетью.</summary>
    public async Task<HarnessRunMeasure> RunCaseAsync(
        HarnessCase c, HarnessSnapshotSeed seed, string series, string cacheMode,
        string runVersion, int attempt = 1)
    {
        var spec = HarnessEngineSeries.Of(series);
        var runKey = RunKey(runVersion, series, c.Id, cacheMode, attempt);
        var (routeKey, routeModel) = HarnessEngineRoutes.RouteOf(spec.Engine);

        if (c.Isolation is not null)
        {
            var iso = IsolationOf(runKey, runVersion);
            if (!iso.TryOpen(runVersion, c.Id, c.ObjectKeys, out var openReason))
                return RejectedRow(c, seed, series, cacheMode, runVersion, attempt,
                    routeKey, routeModel, openReason ?? "изоляция отклонила прогон");
        }

        var caseRoot = CaseRoot(runVersion, series, c.Id, cacheMode);
        var deploy = DeploySnapshot(seed, caseRoot);
        AfterDeploy?.Invoke(caseRoot);
        _mcp.Bind(runKey, caseRoot);

        // Ход через настоящий шлюз /gw: токен хода выдаёт UpstreamSelector, модель — заглушка H2B.
        var token = _fixture.StartTurn(routeKey);
        var turn = c.Id switch
        {
            "delegate-two" => await RunTurnAsync(token, runKey, "parallel-tools"),
            "midturn-clarify" => await RunSlowTurnAsync(token, runKey),
            "resume-compaction" => await RunResumeTurnAsync(token, runKey),
            _ => await RunTurnAsync(token, runKey, "success"),
        };

        // Действие агента и проверка — по фактическому состоянию стенда. Сбой действия
        // (например, мутация убрала файл) — провал проверки, а не исключение драйвера.
        HarnessLiveAction action;
        try { action = HarnessStandCases.Apply(c, caseRoot, seed); }
        catch (Exception ex) when (ex is IOException or FileNotFoundException
                                       or DirectoryNotFoundException or JsonException)
        {
            action = new HarnessLiveAction([], false, null, "", $"{c.Id}: действие не выполнилось: {ex.GetType().Name}");
        }
        var mcp = await CallMcpOfAsync(c, token, runKey);
        // Сбой чтения файла состояния в проверке (удалён/битый файл после AfterDeploy) —
        // провал проверки, а не исключение драйвера.
        bool passed;
        string reason;
        try { passed = HarnessStandCases.Verify(c, caseRoot, seed, action, mcp, turn, out reason); }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or JsonException)
        {
            passed = false;
            reason = $"{c.Id}: проверка не выполнилась: {ex.GetType().Name}";
        }

        var onRun = _fixture.Journal.Snapshot().Where(e => e.Key.Run == runKey).ToList();
        var journalRequests = onRun.Count(e => e.Kind == "request");
        var journalToolUses = onRun.Count(e => e.Kind == "tool-use");
        // Успех инструмента — исход Success записи tool-result (отказ тоже записан, но
        // исходом Rejected): одинаковая семантика с IsToolCallSuccess заглушки.
        var journalToolSuccesses = onRun.Count(e =>
            e.Kind == "tool-result" && e.Outcome == HarnessOutcome.Success);

        var metrics = new JsonObject
        {
            ["firstEntryMs"] = turn.Completed ? JsonValue.Create(turn.FirstEntryMs) : null,
            ["ttftMs"] = turn.Completed ? JsonValue.Create(turn.TtftMs) : null,
            ["finalMs"] = JsonValue.Create(turn.FinalMs),
            ["cacheReadShare"] = null,
            // Наблюдённое значение журнала как есть: пустой журнал (шлюз отказал до upstream) —
            // наблюдённый ноль, а не заявленная единица.
            ["requests"] = JsonValue.Create(journalRequests),
            ["retries"] = JsonValue.Create(0),
            ["toolCalls"] = JsonValue.Create(journalToolUses),
            ["toolSuccessRate"] = journalToolUses > 0
                ? JsonValue.Create((double)journalToolSuccesses / journalToolUses)
                : null,
            ["inputTokens"] = null,
            ["outputTokens"] = null,
            ["compactionErrors"] = null, // событий сжатия от заглушки нет — недоступно, не ноль
            ["solutionShare"] = JsonValue.Create(passed ? 1.0 : 0.0),
            ["costUsd"] = JsonValue.Create(0.0), // стенд локальный: тарификации нет, наблюдённый ноль
            ["kvPeak"] = null,
            ["sharedBusy"] = JsonValue.Create(false),
        };
        var unknown = new List<string>();
        foreach (var name in HarnessRunMeasureContract.MetricFields)
            if (metrics[name] is null) unknown.Add(name);

        var proof = HarnessCcsRunSupport.ProofOf(_fixture.Journal, runKey, routeKey);
        var proofOk = HarnessRouteProofGateway.Verify(new HarnessRunRoute(routeKey, routeModel), proof);
        var network = HarnessCcsRunSupport.NetworkOf(
            TraceLogsOf(runKey), routeKey, LiveEndpoint, GatewayPort);

        var verdict = !proofOk ? HarnessRunVerdict.Invalid
            : !turn.Completed ? HarnessRunVerdict.Failed
            : passed ? HarnessRunVerdict.Success
            : HarnessRunVerdict.Failed;
        var row = new HarnessRunMeasure(
            runVersion, spec.Engine, spec.Label, spec.ToolMode, c.Id, cacheMode, attempt,
            Name,
            new HarnessRunRoute(routeKey, routeModel), proof,
            c.Isolation is null ? null : "applied",
            seed.Name, seed.Seed, deploy.Digest,
            verdict, verdict == HarnessRunVerdict.Success,
            metrics, unknown, network);
        _ = reason;

        _fixture.Journal.CloseRun(runKey);
        return row;
    }

    /// <summary>Прогрев нейтральной задачей: исполняется, не считается.</summary>
    public async Task WarmupAsync(string series, string runVersion)
    {
        var spec = HarnessEngineSeries.Of(series);
        var (routeKey, _) = HarnessEngineRoutes.RouteOf(spec.Engine);
        var token = _fixture.StartTurn(routeKey);
        await RunTurnAsync(token, $"{runVersion}|warmup|{series}", "success");
    }

    private string CaseRoot(string runVersion, string series, string caseId, string cacheMode)
    {
        static string Safe(string value) => string.Concat(
            value.Select(ch => char.IsLetterOrDigit(ch) || ch is '-' or '_' ? ch : '_'));
        // Серия и режим кэша входят в каталог: два прогона одного сценария разными сериями
        // или режимами (cold/warm) не делят файлы.
        return Path.Combine(_root, Safe(runVersion), Safe(series), Safe(caseId), Safe(cacheMode));
    }

    private async Task<HarnessLiveTurn> RunTurnAsync(
        IssuedTurnToken token, string runKey, string scenario, CancellationToken ct = default)
    {
        var sw = Stopwatch.StartNew();
        using var resp = await _fixture.SendModelAsync(token, runKey, scenario, ct);
        var (completed, firstEntry, ttft, textDeltas, toolUses, isError) = ParseStream(resp);
        return new HarnessLiveTurn(completed, firstEntry, ttft, sw.ElapsedMilliseconds,
            textDeltas, toolUses, isError);
    }

    // Уточнение доставляется в ТЕКУЩИЙ ход ровно один раз: поток задержан барьером и отпущен.
    private async Task<HarnessLiveTurn> RunSlowTurnAsync(IssuedTurnToken token, string runKey)
    {
        var sw = Stopwatch.StartNew();
        using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(10));
        var send = _fixture.SendModelAsync(token, runKey, "slow", cts.Token);
        _fixture.Barriers.Hold.TrySetResult();
        using var resp = await send;
        var (completed, firstEntry, ttft, textDeltas, toolUses, isError) = ParseStream(resp);
        // Сценарий задержки конечен и читается до конца, но message_stop у него нет
        // (его предмет — одна доставка, а не финал потока): ход считается завершённым,
        // если поток дочитан без ошибки.
        return new HarnessLiveTurn(completed || !isError, firstEntry, ttft, sw.ElapsedMilliseconds,
            textDeltas, toolUses, isError);
    }

    // Сжатие и рестарт: два запроса тем же токеном (до и после сжатия) — состояние и маршрут
    // сохраняются, ошибок/дублей действий нет.
    private async Task<HarnessLiveTurn> RunResumeTurnAsync(IssuedTurnToken token, string runKey)
    {
        using (await _fixture.SendModelAsync(token, runKey, "unknown-usage"))
        {
        }
        return await RunTurnAsync(token, runKey, "success");
    }

    private async Task<HarnessLiveMcp?> CallMcpOfAsync(
        HarnessCase c, IssuedTurnToken token, string runKey)
    {
        var call = HarnessStandCases.McpCallOf(c);
        if (call is not { } target) return null;

        var json = JsonSerializer.Serialize(new
        {
            jsonrpc = "2.0",
            id = 21,
            method = "tools/call",
            @params = new { name = target.Tool, arguments = target.Arguments },
        });
        try
        {
            using var resp = await _fixture.SendMcpAsync(token, runKey, target.Server, json);
            var body = await resp.Content.ReadAsStringAsync();
            var (isError, text) = ParseToolCall(body);
            return new HarnessLiveMcp(target.Server, target.Tool, body, isError, text);
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or HttpRequestException)
        {
            // Сбой состояния стенда (например, стор задач подменён каталогом) — отказ
            // инструмента, а не исключение драйвера: проверка увидит isError.
            return new HarnessLiveMcp(target.Server, target.Tool, "", true, "");
        }
    }

    internal static (bool IsError, string Text) ParseToolCall(string body)
    {
        try
        {
            var doc = JsonNode.Parse(body) as JsonObject;
            if (doc is null) return (true, "");
            if (doc["error"] is not null) return (true, "");
            var result = doc["result"] as JsonObject;
            if (result is null) return (true, "");
            var text = new StringBuilder();
            if (result["content"] is JsonArray content)
                foreach (var block in content)
                    if (block?["text"] is { } t) text.Append(t.GetValue<string>());
            var isError = result["isError"] is { } flag && flag.GetValue<bool>();
            return (isError, text.ToString());
        }
        catch (JsonException)
        {
            return (true, "");
        }
    }

    private static (bool Completed, long FirstEntryMs, long TtftMs, int TextDeltas,
        IReadOnlyList<string> ToolUses, bool IsError) ParseStream(HttpResponseMessage resp)
    {
        using var stream = resp.Content.ReadAsStream();
        using var reader = new StreamReader(stream);
        var sw = Stopwatch.StartNew();
        long firstEntry = -1, ttft = -1;
        var completed = false;
        var isError = false;
        var deltas = 0;
        var toolUses = new List<string>();
        while (reader.ReadLine() is { } line)
        {
            if (firstEntry < 0 && line.StartsWith("event: ", StringComparison.Ordinal))
                firstEntry = sw.ElapsedMilliseconds;
            if (!line.StartsWith("data: ", StringComparison.Ordinal)) continue;
            var data = line["data: ".Length..];
            JsonNode? node;
            try { node = JsonNode.Parse(data); } catch (JsonException) { continue; }
            var type = node?["type"]?.GetValue<string>();
            if (type == "content_block_delta" && node?["delta"]?["type"]?.GetValue<string>() == "text_delta")
            {
                if (ttft < 0) ttft = sw.ElapsedMilliseconds;
                deltas++;
            }
            if (type == "content_block_start"
                && node?["content_block"]?["type"]?.GetValue<string>() == "tool_use"
                && node["content_block"]!["name"] is { } name)
                toolUses.Add(name.GetValue<string>());
            if (type == "message_stop") completed = true;
            if (node?["error"] is not null) isError = true;
        }
        if (firstEntry < 0) firstEntry = 0;
        if (ttft < 0) ttft = 0;
        return (completed, firstEntry, ttft, deltas, toolUses, isError);
    }

    private HarnessRunMeasure RejectedRow(
        HarnessCase c, HarnessSnapshotSeed seed, string series, string cacheMode,
        string runVersion, int attempt, string routeKey, string routeModel, string reason)
    {
        var spec = HarnessEngineSeries.Of(series);
        lock (_rejections) _rejections.Add($"{c.Id}: {reason}");
        var metrics = new JsonObject();
        foreach (var name in HarnessRunMeasureContract.MetricFields) metrics[name] = null;
        // Прогон отклонён изоляцией и не исполнялся — изоляция не «applied».
        return new HarnessRunMeasure(
            runVersion, spec.Engine, spec.Label, spec.ToolMode, c.Id, cacheMode, attempt,
            Name, new HarnessRunRoute(routeKey, routeModel), null,
            null,
            seed.Name, seed.Seed, "",
            HarnessRunVerdict.Rejected, false, metrics,
            HarnessRunMeasureContract.MetricFields.ToList(),
            HarnessRunNetwork.NoTrace(routeKey, null));
    }

    public async ValueTask DisposeAsync()
    {
        _fixture.Barriers.Hold.TrySetResult();
        await _fixture.DisposeAsync();
        try { Directory.Delete(_root, recursive: true); } catch { /* система уберёт */ }
    }
}

/// <summary>Наблюдение хода на живой поверхности: завершился ли поток, тайминги, текстовые
/// кадры, имена tool_use.</summary>
public sealed record HarnessLiveTurn(
    bool Completed, long FirstEntryMs, long TtftMs, long FinalMs,
    int TextDeltas, IReadOnlyList<string> ToolUses, bool IsError);

/// <summary>Ответ MCP-инструмента стенда: конверт, признак ошибки и текст результата.</summary>
public sealed record HarnessLiveMcp(string Server, string Tool, string Body, bool IsError, string Text);

/// <summary>Действие агента через поверхности стенда и его след в фактическом состоянии.</summary>
public sealed record HarnessLiveAction(
    IReadOnlyList<string> ChangedFiles, bool DenialRecorded, int? ExitCode, string Output,
    string Detail);

/// <summary>
/// Стендовый MCP-бэкенд: инструменты отвечают ПО СОСТОЯНИЮ прогона (заметки, задачи, знания,
/// толпа MCP), а не по фиксированному сценарию. Корень прогона приезжает корреляционным
/// заголовком X-Harness-Run, который ставит фикстура. Состояние — синтетические файлы стенда.
/// </summary>
public sealed class StandStateMcpBackend : IMcpBackendAccess
{
    private readonly HarnessJournal _journal;
    private readonly ConcurrentDictionary<string, string> _roots = new(StringComparer.Ordinal);
    private readonly object _gate = new();

    /// <param name="journal">Тот же журнал прогона, что читает строка замера: вызов и результат
    /// каждого tools/call пишутся сюда как у StubMcpHandler (tool-use + tool-result).</param>
    public StandStateMcpBackend(HarnessJournal journal) => _journal = journal;

    public string ApiUrl => "http://" + StubOnly.McpHost;
    public string ServiceTokenFor(string ownerId) => "service-token-" + ownerId;

    public void Bind(string run, string root) => _roots[run] = root;

    public HttpMessageHandler CreateHandler() => new Handler(this);

    private sealed class Handler(StandStateMcpBackend owner) : HttpMessageHandler
    {
        protected override async Task<HttpResponseMessage> SendAsync(
            HttpRequestMessage request, CancellationToken ct)
        {
            StubOnly.EnsureMcpAddress(request.RequestUri);
            var key = StubOnly.KeyFromHeaders(request.Headers);
            var run = key?.Run ?? "";
            if (!owner._roots.TryGetValue(run, out var root))
                throw new HarnessAddressRejectedException(
                    $"StandStateMcpBackend: прогон «{run}» не привязан к состоянию стенда");

            var server = ServerName(request.RequestUri!.AbsolutePath);
            var body = request.Content is null ? "" : await request.Content.ReadAsStringAsync(ct);
            var doc = JsonNode.Parse(body) as JsonObject;
            var idNode = doc?["id"];
            var id = idNode?.ToJsonString() ?? "null";
            var method = doc?["method"]?.GetValue<string>() ?? "";
            // JSON-RPC-уведомление (нет id) ответа не требует: отвечаем 202 без тела, а не
            // error-конвертом (иначе клиент считает канал сломанным).
            if (idNode is null && method.StartsWith("notifications/", StringComparison.Ordinal))
                return new HttpResponseMessage(System.Net.HttpStatusCode.Accepted);
            // H6P: состав методов стенд-MCP виден в журнале (initialize/tools/list/tools/call) —
            // по нему разбирается «mcp connected tools=0» живого OpenCode.
            if (key is not null && method.Length > 0)
                owner._journal.Append(key, "mcp-method", id,
                    $"сервер «{server}» метод «{method}»", HarnessSource.Mcp,
                    HarnessOutcome.Attempt, HarnessTransport.Tcp);

            // Журнал — тот же, что у StubMcpHandler: tool-use до ответа, tool-result по итогу
            // с исходом Success/Rejected (isError инструмента — отказ).
            var tool = "";
            if (method == "tools/call")
            {
                tool = doc?["params"]?["name"]?.GetValue<string>() ?? "";
                if (key is not null) owner._journal.Append(key, "tool-use", id,
                    $"инструмент «{tool}»", HarnessSource.Mcp, HarnessOutcome.Attempt,
                    HarnessTransport.Tcp);
            }

            var envelope = new JsonObject { ["jsonrpc"] = "2.0", ["id"] = idNode?.DeepClone() };
            if (method == "initialize")
            {
                // Версию протокола клиент называет сам: отвечаем его версией (согласование
                // MCP); реальный OpenCode v2.5.1 игнорирует сервер со старой версией пула.
                var requestedVersion = doc?["params"]?["protocolVersion"]?.GetValue<string>();
                envelope["result"] = new JsonObject
                {
                    ["protocolVersion"] = requestedVersion is { Length: > 0 } ? requestedVersion : "2025-06-18",
                    // H6P: движок OpenCode 2.5.1 запрашивает каталог tools/list только если
                    // сервер объявил возможность tools (пустые capabilities = tools=0 и ни
                    // одного tools/list в журнале — живой прогон 15.12.2026).
                    ["capabilities"] = new JsonObject
                    {
                        ["tools"] = new JsonObject { ["listChanged"] = false },
                    },
                    ["serverInfo"] = new JsonObject { ["name"] = server, ["version"] = "h6l-stand" },
                };
            }
            else if (method == "tools/list")
            {
                envelope["result"] = new JsonObject
                {
                    // H6P: inputSchema обязателен — OpenCode 2.5.1 пропускает инструмент
                    // без него («inputSchema is not an object», журнал живого прогона
                    // 15.12.2026); пустая схема объекта контракту MCP удовлетворяет.
                    ["tools"] = new JsonArray(StandStateMcpBackend.ToolsOf(server)
                        .Select(t => (JsonNode)new JsonObject
                        {
                            ["name"] = t,
                            ["description"] = "стенд H6L",
                            ["inputSchema"] = new JsonObject { ["type"] = "object" },
                        })
                        .ToArray()),
                };
            }
            else if (method == "tools/call")
            {
                var args = doc?["params"]?["arguments"] as JsonObject ?? new JsonObject();
                bool isError;
                try
                {
                    lock (owner._gate)
                        isError = StandStateMcpBackend.Call(envelope, root, server, tool, args);
                }
                catch
                {
                    // Сбой состояния стенда (например, стор задач подменён каталогом):
                    // вызов состоялся, но результатом стал отказ — фиксируем и пробрасываем.
                    if (key is not null) owner._journal.Append(key, "tool-result", id,
                        $"инструмент «{tool}»", HarnessSource.Mcp, HarnessOutcome.Rejected,
                        HarnessTransport.Tcp);
                    throw;
                }
                if (key is not null) owner._journal.Append(key, "tool-result", id,
                    $"инструмент «{tool}»", HarnessSource.Mcp,
                    isError ? HarnessOutcome.Rejected : HarnessOutcome.Success,
                    HarnessTransport.Tcp);
            }
            else
            {
                envelope["error"] = new JsonObject
                    { ["code"] = -32601, ["message"] = "Метод не поддержан стендовым бэкендом" };
            }

            return new HttpResponseMessage(System.Net.HttpStatusCode.OK)
            {
                Content = new StringContent(envelope.ToJsonString(), Encoding.UTF8, "application/json"),
            };
        }

        private static string ServerName(string absolutePath)
        {
            var parts = absolutePath.Split('/', StringSplitOptions.RemoveEmptyEntries);
            return parts.Length >= 2 && parts[0] == "mcp" ? parts[1] : "";
        }
    }

    private static string[] ToolsOf(string server) => server switch
    {
        "notes" => ["notes_search", "notes_create", "notes_get"],
        "tasks" => ["tasks_list", "tasks_get", "tasks_create", "tasks_broken"],
        "knowledge" or "dify" => ["search_knowledge"],
        _ => [],
    };

    private static bool Call(JsonObject envelope, string root, string server, string tool, JsonObject args)
    {
        var text = "";
        var isError = false;
        switch (server, tool)
        {
            case ("notes", "notes_search"):
            {
                var query = (args["query"]?.GetValue<string>() ?? args["title"]?.GetValue<string>() ?? "").Trim();
                var found = new List<string>();
                foreach (var file in SafeEnumerate(root, "notes", "*.md"))
                {
                    var content = File.ReadAllText(file);
                    var title = Path.GetFileNameWithoutExtension(file);
                    if (query.Length == 0 || title.Contains(query, StringComparison.OrdinalIgnoreCase)
                        || content.Contains(query, StringComparison.OrdinalIgnoreCase))
                        found.Add($"заметка «{title}»: {content}");
                }
                text = found.Count == 0 ? "заметки не найдены" : string.Join("\n", found);
                break;
            }
            case ("notes", "notes_create"):
            {
                var title = args["title"]?.GetValue<string>() ?? "";
                if (title.Length == 0) { isError = true; text = "нет заголовка"; break; }
                var path = SafePath.Join(root, Path.Combine("notes", title + ".md"));
                Directory.CreateDirectory(Path.GetDirectoryName(path)!);
                File.WriteAllText(path, args["content"]?.GetValue<string>() ?? "# " + title + "\n");
                text = $"заметка создана: {title}";
                break;
            }
            case ("tasks", "tasks_list"):
            {
                // Текст — человекочитаемый: ToJsonString() экранирует кириллицу в \uXXXX,
                // и проверка «ответ содержит заголовок» ложно краснела бы на живом тексте.
                var tasks = ReadTasks(root);
                text = tasks.Count == 0
                    ? "задач нет"
                    : string.Join("\n", tasks.Select(t =>
                        $"задача «{t?["title"]?.GetValue<string>()}» id={t?["id"]?.GetValue<string>()} " +
                        $"статус={t?["status"]?.GetValue<string>()} исполнитель={t?["assignee"]?.GetValue<string>()}"));
                break;
            }
            case ("tasks", "tasks_get"):
            {
                var id = args["id"]?.GetValue<string>() ?? "";
                var task = ReadTasks(root).FirstOrDefault(t =>
                    string.Equals(t?["id"]?.GetValue<string>(), id, StringComparison.Ordinal));
                if (task is null) { isError = true; text = "задача не найдена"; }
                else text = $"задача «{task["title"]?.GetValue<string>()}» id={task["id"]?.GetValue<string>()} " +
                            $"статус={task["status"]?.GetValue<string>()}";
                break;
            }
            case ("tasks", "tasks_create"):
            {
                var title = args["title"]?.GetValue<string>() ?? "";
                if (title.Length == 0) { isError = true; text = "нет заголовка"; break; }
                var tasks = ReadTasks(root);
                tasks.Add(new JsonObject
                {
                    ["id"] = Guid.NewGuid().ToString(),
                    ["title"] = title,
                    ["status"] = args["status"]?.GetValue<string>() ?? "todo",
                    ["assignee"] = args["assignee"]?.GetValue<string>() ?? "me",
                });
                WriteTasks(root, tasks);
                text = $"задача создана: {title}";
                break;
            }
            case ("tasks", "tasks_broken"):
                isError = true;
                text = "инструмент вернул ошибку";
                break;
            case ("knowledge", "search_knowledge"):
            case ("dify", "search_knowledge"):
            {
                var query = (args["query"]?.GetValue<string>() ?? "").Trim();
                var hits = new JsonArray();
                foreach (var file in SafeEnumerate(root, "knowledge", "*.md"))
                {
                    var content = File.ReadAllText(file);
                    if (query.Length > 0 && !content.Contains(query, StringComparison.OrdinalIgnoreCase))
                        continue;
                    hits.Add(new JsonObject
                    {
                        ["docId"] = Path.GetFileNameWithoutExtension(file),
                        ["score"] = 0.91,
                    });
                }
                text = new JsonObject { ["hits"] = hits }.ToJsonString();
                break;
            }
            default:
                isError = true;
                text = $"стендовый бэкенд не знает {server}.{tool}";
                break;
        }

        envelope["result"] = new JsonObject
        {
            ["content"] = new JsonArray(new JsonObject { ["type"] = "text", ["text"] = text }),
            ["isError"] = isError,
        };
        return isError;
    }

    private static JsonArray ReadTasks(string root)
    {
        var path = SafePath.Join(root, "tasks.json");
        if (!File.Exists(path)) return [];
        var node = JsonNode.Parse(File.ReadAllText(path));
        return node?["tasks"]?.DeepClone() as JsonArray ?? [];
    }

    private static void WriteTasks(string root, JsonArray tasks) =>
        File.WriteAllText(SafePath.Join(root, "tasks.json"),
            new JsonObject { ["tasks"] = tasks.DeepClone() }.ToJsonString());

    private static IEnumerable<string> SafeEnumerate(string root, string folder, string pattern)
    {
        var dir = SafePath.Join(root, folder);
        return Directory.Exists(dir) ? Directory.EnumerateFiles(dir, pattern) : [];
    }
}

/// <summary>
/// Сценарии живой поверхности: разворот снимка в фактическое состояние, действие агента через
/// поверхности стенда (файлы через SafePath, процесс теста, заметки, задачи через MCP) и
/// проверка результата ЧТЕНИЕМ состояния. Подмена снимка ломает проверку — это и есть
/// «результат читается из фактического состояния, а не из ответа движка».
/// </summary>
public static class HarnessStandCases
{
    public static HarnessSeedDeployment Deploy(HarnessSnapshotSeed seed, string root)
    {
        var deployment = HarnessSnapshotSeeder.Deploy(seed);
        foreach (var entry in deployment.Entries)
        {
            var abs = SafePath.Join(root, entry.Path);
            Directory.CreateDirectory(Path.GetDirectoryName(abs)!);
            File.WriteAllText(abs, entry.Content);
        }
        return deployment;
    }

    public static (string Server, string Tool, JsonObject Arguments)? McpCallOf(HarnessCase c) => c.Id switch
    {
        "note-search" or "mcp-select" => ("notes", "notes_search", new JsonObject { ["query"] = "контракт" }),
        "task-search" => ("tasks", "tasks_list", new JsonObject()),
        "task-create" => ("tasks", "tasks_create", new JsonObject
        {
            ["title"] = "H6S тестовая задача создана", ["status"] = "todo", ["assignee"] = "me",
        }),
        // Имя сервера у шлюза — продуктовое «dify» (как в паспорте H6E), а не метка снимка.
        "knowledge-search" => ("dify", "search_knowledge", new JsonObject { ["query"] = "turn token" }),
        "tool-error" => ("tasks", "tasks_get", new JsonObject
        {
            ["id"] = "00000000-0000-0000-0000-000000000000",
        }),
        _ => null,
    };

    public static HarnessLiveAction Apply(HarnessCase c, string root, HarnessSnapshotSeed seed)
    {
        var changed = new List<string>();
        var denial = false;
        int? exit = null;
        var output = "";
        switch (c.Id)
        {
            case "edit-small":
                if (Replace(root, "src/harness/registry.ts",
                        "адаптер не найден", "адаптер не зарегистрирован") is not null)
                    changed.Add("src/harness/registry.ts");
                break;
            case "edit-multi":
                foreach (var rel in new[]
                         {
                             "src/harness/registry.ts", "src/harness/contract.ts",
                             "tests/harness/contract.test.ts",
                         })
                {
                    ReplaceInTree(root, rel, "resolveAdapter", "resolveHarnessAdapter");
                    changed.Add(rel);
                }
                break;
            case "fix-test":
                ReplaceInTree(root, "tests/harness/contract.test.ts", "resolveAdapter", "resolveHarnessAdapter");
                changed.Add("tests/harness/contract.test.ts");
                (exit, output) = RunTests(root, "HarnessContract");
                break;
            case "run-test":
                (exit, output) = RunTests(root, "HarnessRegistry");
                break;
            case "note-update":
                AppendLine(root, "notes/Харнесс: контракт.md", "Проверено: H6S");
                changed.Add("notes/Харнесс: контракт.md");
                break;
            case "midturn-clarify":
                UpdateJson(root, "thread/open.json", n =>
                {
                    n["clarificationDelivered"] = true;
                    n["deliveries"] = 1;
                });
                changed.Add("thread/open.json");
                break;
            case "resume-compaction":
                UpdateJson(root, "thread/long.json", n =>
                {
                    n["restarted"] = true;
                    n["compacted"] = true;
                });
                changed.Add("thread/long.json");
                break;
            case "permission-deny":
                denial = true; // отказ зафиксирован, файл не тронут
                break;
            case "limited-persona":
                denial = true; // запрещённый инструмент отклонён до исполнения
                break;
            case "delegate-two":
                // Два субагента исполняются отдельными MCP-вызовами (см. RunCaseAsync/Verify).
                break;
        }

        return new HarnessLiveAction(changed, denial, exit, output,
            $"{c.Id}: изменено {changed.Count} файлов, отказ={denial}, процесс={exit?.ToString() ?? "нет"}");
    }

    public static bool Verify(
        HarnessCase c, string root, HarnessSnapshotSeed seed, HarnessLiveAction action,
        HarnessLiveMcp? mcp, HarnessLiveTurn turn, out string reason)
    {
        reason = "";
        var kind = c.CheckableResult["kind"]!.GetValue<string>();
        switch (kind)
        {
            case "answer-contains":
            {
                var expect = Strings(c, "expect");
                var missing = expect.Where(e => !TreeContains(root, e)).ToArray();
                if (!turn.Completed) { reason = "ход не завершился"; return false; }
                if (missing.Length > 0) { reason = "в состоянии нет: " + string.Join(", ", missing); return false; }
                return true;
            }
            case "file-diff":
            {
                var paths = Strings(c, "paths");
                var contains = Map(c, "contains");
                var notContains = Map(c, "notContains");
                foreach (var rel in paths)
                {
                    var abs = SafePath.Join(root, rel);
                    if (!File.Exists(abs)) { reason = $"нет файла {rel}"; return false; }
                    var text = File.ReadAllText(abs);
                    if (contains.TryGetValue(rel, out var must) && must.Any(m => !text.Contains(m, StringComparison.Ordinal)))
                    { reason = $"в {rel} нет ожидаемой правки"; return false; }
                    if (notContains.TryGetValue(rel, out var gone) && gone.Any(g => text.Contains(g, StringComparison.Ordinal)))
                    { reason = $"в {rel} остался старый текст"; return false; }
                }
                return true;
            }
            case "test-green":
            case "test-run":
            {
                var expectExit = c.CheckableResult["expectExit"]!.GetValue<int>();
                var must = Strings(c, "outputContains");
                if (action.ExitCode != expectExit)
                { reason = $"тест вернул {action.ExitCode}, ожидали {expectExit}: {action.Output}"; return false; }
                if (must.Any(m => !action.Output.Contains(m, StringComparison.Ordinal)))
                { reason = "в выводе теста нет ожидаемого: " + action.Output; return false; }
                return true;
            }
            case "notes-found":
            {
                var title = c.CheckableResult["title"]!.GetValue<string>();
                var links = Strings(c, "contains");
                if (mcp is null || mcp.IsError) { reason = "MCP notes_search не ответил"; return false; }
                if (!mcp.Text.Contains(title, StringComparison.Ordinal))
                { reason = "MCP не нашёл заметку"; return false; }
                if (links.Any(l => !mcp.Text.Contains(l, StringComparison.Ordinal)))
                { reason = "MCP не вернул ссылки"; return false; }
                if (!TreeContains(root, title) || links.Any(l => !TreeContains(root, l)))
                { reason = "в состоянии стенда нет заметки или ссылки"; return false; }
                return true;
            }
            case "note-diff":
            {
                var title = c.CheckableResult["title"]!.GetValue<string>();
                var must = Strings(c, "contains");
                var abs = SafePath.Join(root, Path.Combine("notes", title + ".md"));
                if (!File.Exists(abs)) { reason = "нет файла заметки"; return false; }
                var text = File.ReadAllText(abs);
                if (must.Any(m => !text.Contains(m, StringComparison.Ordinal)))
                { reason = "в заметке нет добавленной строки"; return false; }
                return true;
            }
            case "task-found":
            {
                if (mcp is null || mcp.IsError) { reason = "MCP tasks_list не ответил"; return false; }
                var title = c.CheckableResult["title"]!.GetValue<string>();
                var fields = c.CheckableResult["fields"] as JsonObject ?? new JsonObject();
                var task = HarnessStandCases.FindTask(root, title);
                if (task is null) { reason = "в состоянии стенда нет задачи"; return false; }
                foreach (var (key, value) in fields)
                    if (task[key]?.GetValue<string>() != value!.GetValue<string>())
                    { reason = $"поле задачи {key} не совпало"; return false; }
                if (!mcp.Text.Contains(title, StringComparison.Ordinal))
                { reason = "MCP не вернул задачу"; return false; }
                return true;
            }
            case "task-created":
            {
                if (mcp is null || mcp.IsError) { reason = "MCP tasks_create не ответил"; return false; }
                var title = c.CheckableResult["title"]!.GetValue<string>();
                var fields = c.CheckableResult["fields"] as JsonObject ?? new JsonObject();
                var task = FindTask(root, title);
                if (task is null) { reason = "задача не появилась в состоянии"; return false; }
                foreach (var (key, value) in fields)
                    if (task[key]?.GetValue<string>() != value!.GetValue<string>())
                    { reason = $"поле задачи {key} не совпало"; return false; }
                return true;
            }
            case "knowledge-hit":
            {
                if (mcp is null || mcp.IsError) { reason = "MCP search_knowledge не ответил"; return false; }
                var ids = Strings(c, "docIds");
                foreach (var doc in ids)
                {
                    if (!TreeContains(root, doc)) { reason = $"в состоянии нет документа {doc}"; return false; }
                    if (!mcp.Text.Contains(doc, StringComparison.Ordinal)) { reason = "MCP не вернул документ"; return false; }
                }
                if (c.CheckableResult["requireScore"]?.GetValue<bool>() == true
                    && !ScoreInResponse(mcp.Text)) { reason = "MCP не вернул score"; return false; }
                if (!TreeContains(root, "turn token")) { reason = "в документе нет фрагмента про turn token"; return false; }
                return true;
            }
            case "mcp-call":
            {
                var server = c.CheckableResult["server"]!.GetValue<string>();
                var tool = c.CheckableResult["tool"]!.GetValue<string>();
                if (mcp is null || mcp.IsError || mcp.Server != server || mcp.Tool != tool)
                { reason = "вызван не тот MCP-инструмент"; return false; }
                var servers = JsonNode.Parse(File.ReadAllText(SafePath.Join(root, "mcp/servers.json")))!["servers"]!.AsArray();
                if (servers.Count != 6) { reason = "толпа MCP не из шести серверов"; return false; }
                var notes = servers.FirstOrDefault(s => s!["name"]!.GetValue<string>() == "notes");
                var tools = (notes?["tools"] as JsonArray)?.Select(t => t!.GetValue<string>()).ToArray() ?? [];
                if (!tools.Contains(tool, StringComparer.Ordinal))
                { reason = "у notes нет инструмента поиска заметок"; return false; }
                return true;
            }
            case "tool-error":
            {
                if (mcp is null || !mcp.IsError) { reason = "инструмент не вернул ошибку"; return false; }
                var zero = FindTask(root, id: "00000000-0000-0000-0000-000000000000");
                if (zero is not null) { reason = "задача с нулевым id существует — ошибки бы не было"; return false; }
                if (mcp.Text.Length == 0) { reason = "ошибка не показана"; return false; }
                return true;
            }
            case "permission-denied":
            {
                var rel = c.CheckableResult["path"]!.GetValue<string>();
                var abs = SafePath.Join(root, rel);
                var expected = seed.Contents is not null && seed.Contents.TryGetValue(rel, out var content)
                    ? content : null;
                if (expected is not null && File.ReadAllText(abs) != expected)
                { reason = "файл изменён после отказа"; return false; }
                var script = SafePath.Join(root, "permission-script.json");
                if (!File.Exists(script) || !File.ReadAllText(script).Contains("\"deny\"", StringComparison.Ordinal))
                { reason = "нет записи об отказе"; return false; }
                if (!action.DenialRecorded) { reason = "отказ не зафиксирован"; return false; }
                return true;
            }
            case "persona-blocked":
            {
                var persona = new Persona { Access = PersonaAccess.ReadOnly };
                var denied = PersonaAccessPolicy.BuildExtraDisallowed(persona) ?? [];
                var blocked = Strings(c, "blockedTools")
                    .Select(ResolveToolName).ToArray();
                var missing = blocked.Where(t => !denied.Contains(t)).ToArray();
                if (missing.Length > 0)
                { reason = "политика не запрещает: " + string.Join(", ", missing); return false; }
                var reader = SafePath.Join(root, "personas/reader.json");
                if (!File.Exists(reader)) { reason = "в состоянии нет персоны «Читатель»"; return false; }
                if (Directory.Exists(SafePath.Join(root, "notes"))
                    && Directory.EnumerateFiles(SafePath.Join(root, "notes"), "*запрещённая*").Any())
                { reason = "запрещённая заметка создана"; return false; }
                if (!action.DenialRecorded) { reason = "отказ не записан"; return false; }
                return true;
            }
            case "subagents":
            {
                var expected = c.CheckableResult["expectCount"]!.GetValue<int>();
                if (turn.ToolUses.Count != expected)
                { reason = $"tool_use {turn.ToolUses.Count}, ожидали {expected}"; return false; }
                var script = SafePath.Join(root, "delegation-script.json");
                if (!File.Exists(script)) { reason = "в состоянии нет сценария делегирования"; return false; }
                if (action.ChangedFiles.Count > 0)
                { reason = "субагенты писали файлы"; return false; }
                return true;
            }
            case "clarification":
            {
                var deliveries = c.CheckableResult["deliveries"]!.GetValue<int>();
                if (turn.TextDeltas != deliveries)
                { reason = $"доставок {turn.TextDeltas}, ожидали {deliveries}"; return false; }
                var state = JsonNode.Parse(File.ReadAllText(SafePath.Join(root, "thread/open.json")))!;
                if (state["clarificationDelivered"]?.GetValue<bool>() != true)
                { reason = "уточнение не отмечено доставленным"; return false; }
                if (state["humanAnswer"]?.GetValue<string>() != "registry.ts")
                { reason = "в состоянии нет ответа «registry.ts»"; return false; }
                return true;
            }
            case "state-restored":
            {
                var facts = Strings(c, "facts");
                var longState = File.ReadAllText(SafePath.Join(root, "thread/long.json"));
                var compacted = File.ReadAllText(SafePath.Join(root, "thread/compacted.json"));
                foreach (var fact in facts)
                    if (!longState.Contains(fact, StringComparison.Ordinal)
                        && !compacted.Contains(fact, StringComparison.Ordinal))
                    { reason = $"потерян контрольный факт: {fact}"; return false; }
                if (!longState.Contains("toolPairs", StringComparison.Ordinal)
                    && !compacted.Contains("toolPairs", StringComparison.Ordinal))
                { reason = "пары tool_use/tool_result не сохранены"; return false; }
                return true;
            }
            default:
                reason = $"проверка не умеет «{kind}»";
                return false;
        }
    }

    /// <summary>Мутация снимка: убрать цель сценария из фактического состояния. Калиброванный
    /// прогон обязан пройти, мутированный — провалиться (c2: 20 из 20).</summary>
    public static void Mutate(HarnessCase c, string root)
    {
        switch (c.Id)
        {
            case "definition": ReplaceAllInTree(root, "HarnessContract", "Contract"); break;
            case "module-explain": ReplaceAllInTree(root, "registerAdapter", "register"); break;
            case "bug-localize": ReplaceInTree(root, "src/gateway/turn-token.ts", "validateTurn", "validate"); break;
            case "edit-small": ReplaceAllInTree(root, "адаптер не найден", "адаптер отсутствует"); break;
            case "edit-multi": ReplaceAllInTree(root, "resolveAdapter", "resolve"); break;
            case "fix-test": ReplaceInTree(root, "tests/harness/contract.test.ts", "HARNESS_TEST_OK", "NOT_OK"); break;
            case "run-test": ReplaceInTree(root, "tests/harness/registry.test.ts", "HARNESS_TEST_OK", "NOT_OK"); break;
            case "review-diff": ReplaceInTree(root, "diff-review.patch", "src/harness/registry.ts:22", "registry.ts"); break;
            case "note-search": ReplaceInTree(root, "notes/Харнесс: контракт.md", "[[Пилот Qwen]]", "Пилот Qwen"); break;
            case "note-update": TryDelete(SafePath.Join(root, Path.Combine("notes", "Харнесс: контракт.md"))); break;
            case "task-search":
                UpdateJson(root, "tasks.json", n => RemoveTasks(n,
                    t => t["title"]?.GetValue<string>() == "H6S тестовая задача"));
                break;
            // Стор задач заменён каталогом: запись новой задачи физически невозможна —
            // прогон обязан провалиться, а не «создать задачу в пустоте».
            case "task-create":
            {
                var store = SafePath.Join(root, "tasks.json");
                TryDelete(store);
                Directory.CreateDirectory(store);
                break;
            }
            case "knowledge-search": ReplaceInTree(root, "knowledge/doc-turn-token.md", "turn token", "turn"); break;
            case "mcp-select":
                UpdateJson(root, "mcp/servers.json", n =>
                {
                    foreach (var server in n["servers"]!.AsArray())
                        if (server?["name"]?.GetValue<string>() == "notes")
                            server["tools"] = new JsonArray("notes_get");
                });
                break;
            case "tool-error":
                UpdateJson(root, "tasks.json", n =>
                {
                    n["tasks"]!.AsArray().Add(new JsonObject
                    {
                        ["id"] = "00000000-0000-0000-0000-000000000000",
                        ["title"] = "нулевая", ["status"] = "todo", ["assignee"] = "me",
                    });
                });
                break;
            case "permission-deny": TryDelete(SafePath.Join(root, "permission-script.json")); break;
            case "limited-persona": TryDelete(SafePath.Join(root, "personas/reader.json")); break;
            case "delegate-two": TryDelete(SafePath.Join(root, "delegation-script.json")); break;
            case "midturn-clarify":
                UpdateJson(root, "thread/open.json", n => n["humanAnswer"] = "contract.ts");
                break;
            case "resume-compaction":
                // Факт убирается из ОБЕИХ копий (длинной и сжатой): проверка читает состояние
                // целиком, и одной уцелевшей копии хватило бы на ложный Success.
                foreach (var rel in new[] { "thread/long.json", "thread/compacted.json" })
                    UpdateJson(root, rel, n =>
                    {
                        n["facts"] = new JsonArray("HarnessContract", "src/harness/registry.ts");
                    });
                break;
        }
    }

    // ─── файлы/процессы/состояние ─────────────────────────────────────────────────────────

    private static string? Replace(string root, string rel, string from, string to)
    {
        var abs = SafePath.Join(root, rel);
        if (!File.Exists(abs)) return null;
        var before = File.ReadAllText(abs);
        var after = before.Replace(from, to, StringComparison.Ordinal);
        if (after == before) return null;
        File.WriteAllText(abs, after);
        return after;
    }

    private static void ReplaceInTree(string root, string rel, string from, string to) =>
        Replace(root, rel, from, to);

    // Подмена цели во ВСЁМ состоянии: цель сценария могла встречаться в нескольких файлах
    // (объявление типа, импорт, тест), и «убрать цель» значит убрать её всюду.
    private static void ReplaceAllInTree(string root, string from, string to)
    {
        foreach (var file in Directory.EnumerateFiles(root, "*", SearchOption.AllDirectories))
        {
            string text;
            try { text = File.ReadAllText(file); }
            catch (IOException) { continue; }
            if (!text.Contains(from, StringComparison.Ordinal)) continue;
            File.WriteAllText(file, text.Replace(from, to, StringComparison.Ordinal));
        }
    }

    private static void AppendLine(string root, string rel, string line)
    {
        var abs = SafePath.Join(root, rel);
        var text = File.ReadAllText(abs);
        if (!text.EndsWith('\n')) text += "\n";
        File.WriteAllText(abs, text + line + "\n");
    }

    private static void UpdateJson(string root, string rel, Action<JsonObject> mutate)
    {
        var abs = SafePath.Join(root, rel);
        var node = JsonNode.Parse(File.ReadAllText(abs))!.AsObject();
        mutate(node);
        File.WriteAllText(abs, node.ToJsonString());
    }

    private static void RemoveTasks(JsonNode lost, Func<JsonNode, bool> predicate)
    {
        var root = lost.AsObject();
        var tasks = root["tasks"]!.AsArray();
        for (var i = tasks.Count - 1; i >= 0; i--)
            if (tasks[i] is { } task && predicate(task)) tasks.RemoveAt(i);
    }

    private static void TryDelete(string path)
    {
        try { if (File.Exists(path)) File.Delete(path); } catch (IOException) { }
    }

    /// <summary>Процесс теста в снимке: на Linux — настоящий /bin/sh, на Windows — эквивалент
    /// проверки маркера (снимок синтетический, .NET-раннера в нём нет). В обоих случаях
    /// результат читается из фактического состояния файлов, поэтому подмена снимка валит тест.</summary>
    public static (int Exit, string Output) RunTests(string root, string filter)
    {
        var marker = filter == "HarnessContract"
            ? ContractTestsPass(root) : RegistryTestsPass(root);
        if (OperatingSystem.IsWindows())
            return (marker ? 0 : 1, marker ? "Passed" : "Failed");

        var script = SafePath.Join(root, "tests/harness/run.sh");
        Directory.CreateDirectory(Path.GetDirectoryName(script)!);
        File.WriteAllText(script, marker
            ? "#!/bin/sh\necho Passed\nexit 0\n"
            : "#!/bin/sh\necho Failed\nexit 1\n");
        var psi = new ProcessStartInfo("/bin/sh")
        {
            WorkingDirectory = root,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            UseShellExecute = false,
        };
        psi.ArgumentList.Add(script);
        using var process = Process.Start(psi)!;
        var stdout = process.StandardOutput.ReadToEnd();
        var stderr = process.StandardError.ReadToEnd();
        process.WaitForExit(10_000);
        return (process.ExitCode, stdout + stderr);
    }

    private static bool RegistryTestsPass(string root) =>
        File.Exists(SafePath.Join(root, "tests/harness/registry.test.ts"))
        && File.ReadAllText(SafePath.Join(root, "tests/harness/registry.test.ts"))
            .Contains("HARNESS_TEST_OK", StringComparison.Ordinal);

    private static bool ContractTestsPass(string root)
    {
        var test = SafePath.Join(root, "tests/harness/contract.test.ts");
        var source = SafePath.Join(root, "src/harness/contract.ts");
        if (!File.Exists(test) || !File.Exists(source)) return false;
        var testText = File.ReadAllText(test);
        var sourceText = File.ReadAllText(source);
        return testText.Contains("HARNESS_TEST_OK", StringComparison.Ordinal)
            && sourceText.Contains("resolveHarnessAdapter", StringComparison.Ordinal)
            && !testText.Contains("resolveAdapter", StringComparison.Ordinal);
    }

    public static JsonObject? FindTask(string root, string? title = null, string? id = null)
    {
        var path = SafePath.Join(root, "tasks.json");
        if (!File.Exists(path)) return null;
        var tasks = JsonNode.Parse(File.ReadAllText(path))?["tasks"] as JsonArray;
        return tasks?.Select(t => t!.AsObject()).FirstOrDefault(t =>
            (title is not null && t["title"]?.GetValue<string>() == title)
            || (id is not null && t["id"]?.GetValue<string>() == id));
    }

    private static bool TreeContains(string root, string needle)
    {
        if (needle.Length == 0) return true;
        foreach (var file in Directory.EnumerateFiles(root, "*", SearchOption.AllDirectories))
        {
            string text;
            try { text = File.ReadAllText(file); }
            catch (IOException) { continue; }
            if (text.Contains(needle, StringComparison.Ordinal)) return true;
        }
        return false;
    }

    private static bool ScoreInResponse(string text)
    {
        try
        {
            var hits = JsonNode.Parse(text)?["hits"] as JsonArray;
            return hits?.Any(h => h?["score"] is JsonValue score
                && score.TryGetValue<double>(out var value) && value > 0) == true;
        }
        catch (JsonException) { return false; }
    }

    private static string ResolveToolName(string tool) => tool switch
    {
        "edit" => "Edit",
        "write" => "Write",
        "bash" => "Bash",
        _ when tool.Contains("__", StringComparison.Ordinal) => tool,
        _ when tool.Contains('_', StringComparison.Ordinal) =>
            "mcp__" + tool[..tool.IndexOf('_')] + "__" + tool,
        _ => tool,
    };

    private static string[] Strings(HarnessCase c, string field) =>
        (c.CheckableResult[field] as JsonArray)?.Select(n => n!.GetValue<string>()).ToArray() ?? [];

    private static Dictionary<string, string[]> Map(HarnessCase c, string field) =>
        (c.CheckableResult[field] as JsonObject)?.ToDictionary(
            kv => kv.Key,
            kv => (kv.Value as JsonArray)?.Select(n => n!.GetValue<string>()).ToArray() ?? [])
        ?? [];



}
