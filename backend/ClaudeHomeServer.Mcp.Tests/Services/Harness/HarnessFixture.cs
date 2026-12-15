using System.Collections.Concurrent;
using System.Collections.Frozen;
using System.IO.Pipelines;
using System.Net;
using System.Net.Http.Headers;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using ClaudeHomeServer.Services.Composition;
using ClaudeHomeServer.Services.Llm;
using ClaudeHomeServer.Services.Llm.Gateway;
using ClaudeHomeServer.Services.Turn;
using ClaudeHomeServer.Tests.Services.Gateway;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.TestHost;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Options;

namespace ClaudeHomeServer.Tests.Services.Harness;

// H2B (эпик «Сменные харнессы», план §3 п.2): повторяемый сценарный источник для пилотов
// харнессов — модель (Anthropic Messages/SSE) и MCP (HTTP через настоящий McpGatewayEndpoints
// и тестовый stdio), счётчик действий и контрольный журнал.
//
// Жёсткие границы шага: только Testing в памяти, пустой временный DataPath, искусственные
// токены, без исходящей сети, облака и настоящих CLI. Боевые конфиги, прокси, история,
// профили и прод не читаются и не пишутся: весь HttpClient-трафик фикстуры перехватывается
// обработчиками-заглушками на ConfigurePrimaryHttpMessageHandler, адрес «api.anthropic.com»
// у маршрута rogue — только приманка для проверки отклонения до ввода-вывода.
//
// Контракты соседей (постановка H2B):
//   • ключи журнала — прогон/владелец/ход/запрос (HarnessJournalKey); журнал отдельно от
//     расхода CCS: никаких сторов, всё в памяти фикстуры;
//   • события — SSE-кадры, tool_use/tool_result, usage и ошибки — по ID запроса;
//   • лимиты — сценарий конечен (кадры из routes.json, без циклов), отмена видна через
//     барьеры, неизвестный адрес отклоняется StubOnly ДО ввода-вывода;
//   • порядок — номер кадра (сквозной счётчик журнала), не часы.
//
// Конкурентность: два вызова с одним ID фиксируют две попытки — журнал не дедуплицирует;
// допись в журнал атомарна по ключу (двойной замок: общий → слот); поздний кадр закрытого
// прогона отклоняется с читаемой ошибкой (HarnessJournalClosedException).

/// <summary>Отклонение чужого адреса/пути заглушкой StubOnly. HttpRequestException — чтобы
/// настоящий шлюз LLM превращал его в 502 с читаемым текстом, не скрывая причину.</summary>
public sealed class HarnessAddressRejectedException(string message) : HttpRequestException(message);

/// <summary>
/// Только-заглушки (StubOnly): три пути — модель (https://model.test), MCP HTTP
/// (http://mcp.test), stdio (пути из routes.json). Чужой адрес отклоняется ДО ввода-вывода:
/// счётчики IoAttempts/BodyReads не растут, в журнал идёт запись «reject» с читаемым текстом.
/// </summary>
public static class StubOnly
{
    public const string ModelHost = "model.test";
    public const string McpHost = "mcp.test";

    // Корреляционный канал прогона/владельца/хода/запроса. Шлюзы (LlmGatewayEndpoints.cs
    // DropRequestHeaders, McpGatewayEndpoints.cs DroppedRequestHeaders) эти заголовки не
    // выбрасывают — заглушка за шлюзом видит, какому прогону и какому запросу служит запрос.
    public const string HarnessRunHeader = "X-Harness-Run";
    public const string HarnessOwnerHeader = "X-Harness-Owner";
    public const string HarnessTurnHeader = "X-Harness-Turn";
    public const string HarnessRequestHeader = "X-Harness-Request";

    public static void EnsureModelAddress(Uri? uri) => EnsureHost(uri, ModelHost, "пути модели");

    public static void EnsureMcpAddress(Uri? uri) => EnsureHost(uri, McpHost, "пути MCP HTTP");

    private static void EnsureHost(Uri? uri, string host, string what)
    {
        if (uri is null || !string.Equals(uri.Host, host, StringComparison.OrdinalIgnoreCase))
            throw new HarnessAddressRejectedException(
                $"StubOnly: чужой адрес «{uri}» для {what} — допустимы только заглушки «{host}»; отклонено до ввода-вывода");
    }

    public static void EnsureServer(string name, FrozenSet<string> allowed)
    {
        if (!allowed.Contains(name))
            throw new HarnessAddressRejectedException(
                $"StubOnly: неизвестный адрес MCP-сервера «{name}» — допустимы только " +
                $"{string.Join(", ", allowed)}; отклонено до ввода-вывода");
    }

    public static string EnsureStdioPath(string path, IReadOnlyList<string> allowed)
    {
        if (!allowed.Contains(path))
            throw new HarnessAddressRejectedException(
                $"StubOnly: неизвестный путь stdio «{path}» — допустимы только " +
                $"{string.Join(", ", allowed)}; отклонено до ввода-вывода");
        return path;
    }

    // Ключ журнала из корреляционных заголовков запроса. Нет хотя бы одного — ключа нет
    // (запуск заглушки мимо шлюза: журнал не ведётся, guard всё равно действует).
    public static HarnessJournalKey? KeyFromHeaders(HttpRequestHeaders headers)
    {
        static string? One(HttpRequestHeaders h, string name) =>
            h.TryGetValues(name, out var v) ? v.FirstOrDefault() : null;
        var run = One(headers, HarnessRunHeader);
        var owner = One(headers, HarnessOwnerHeader);
        var turn = One(headers, HarnessTurnHeader);
        var request = One(headers, HarnessRequestHeader);
        return run is null || owner is null || turn is null || request is null
            ? null
            : new HarnessJournalKey(run, owner, turn, request);
    }
}

/// <summary>Ключ контрольного журнала: прогон / владелец / ход / запрос. Владелец в ключе —
/// часть контракта: два владельца с одинаковым ID запроса — ДВЕ попытки, не одна (мутация
/// «убрать владельца из ключа» обязана краснить JournalRace).</summary>
public sealed record HarnessJournalKey(string Run, string Owner, string Turn, string Request);

/// <summary>Категории источника записи журнала (заметка «ХАРН — аудит исходящих соединений»,
/// §3: источник — харнесс/потомок/CCS/шлюз/MCP). Потомок и CCS в фикстуре не порождаются —
/// категории зарезервированы таксономией синтетического контроля.</summary>
public static class HarnessSource
{
    public const string Harness = "harness";
    public const string Offspring = "offspring";
    public const string Ccs = "ccs";
    public const string Gateway = "gateway";
    public const string Mcp = "mcp";
}

/// <summary>Категории транспорта (§1 заметки: попытки и соединения отдельно, DNS, TCP/UDP).
/// У тестового шлюза «DNS» — проверка адреса StubOnly, «tcp» — HTTP-ввод-вывод через шлюз,
/// «stdio» — тестовый stdio-транспорт; udp в фикстуре не встречается, категория зарезервлена.</summary>
public static class HarnessTransport
{
    public const string None = "none";
    public const string Dns = "dns";
    public const string Tcp = "tcp";
    public const string Udp = "udp";
    public const string Stdio = "stdio";
}

/// <summary>Исход записи: попытка отделена от успеха (и от отказа с обрывом) — синтетический
/// контроль различает «было обращение» и «соединение состоялось».</summary>
public static class HarnessOutcome
{
    public const string Attempt = "attempt";
    public const string Success = "success";
    public const string Rejected = "rejected";
    public const string Aborted = "aborted";
}

/// <summary>Запись журнала: номер кадра (сквозной, по порядку дописи — не часы), ключ,
/// вид события, ID (запрос или JSON-RPC id), деталь (ТОЛЬКО имена полей и категории ID:
/// сценарий, событие, инструмент, статус — никаких значений секретов, текстов, исходников
/// и персональных данных), источник, исход и транспорт.</summary>
public sealed record HarnessJournalEntry(
    long Frame, HarnessJournalKey Key, string Kind, string Id, string Detail,
    string Source, string Outcome, string Transport);

/// <summary>Поздний кадр закрытого прогона: текст ошибки читаем — прогон, вид, владелец, запрос.</summary>
public sealed class HarnessJournalClosedException(string message) : InvalidOperationException(message);

/// <summary>
/// Контрольный журнал — ОТДЕЛЬНО от расхода CCS: только память, никаких сторов и файлов.
/// Атомарность по ключу: допись идёт под общим замком и замком слота, номер кадра присваивается
/// внутри обоих — порядок в Snapshot() всегда совпадает с номерами. Close(key)/CloseRun(run)
/// закрывают прогон; любая допись после — HarnessJournalClosedException. Дубли не скрываются:
/// два Begin/два HTTP-запроса с одним ID — две независимые попытки.
/// </summary>
public sealed class HarnessJournal
{
    private sealed class Slot
    {
        public readonly object Gate = new();
        public readonly List<HarnessJournalEntry> Entries = [];
        public bool Closed;
    }

    private readonly ConcurrentDictionary<HarnessJournalKey, Slot> _slots = new();
    private readonly List<HarnessJournalEntry> _all = [];
    private readonly object _allGate = new();
    private readonly HashSet<string> _closedRuns = [];
    private long _frames;

    /// <summary>Начало попытки (вызов или запрос). Повторный Begin с тем же ключом — вторая
    /// попытка, не затирание первой.</summary>
    public long Begin(HarnessJournalKey key) =>
        Append(key, "attempt", key.Request, "начало попытки", HarnessSource.Harness, HarnessOutcome.Attempt);

    public long Append(HarnessJournalKey key, string kind, string id, string detail,
        string source = HarnessSource.Harness, string outcome = HarnessOutcome.Attempt,
        string transport = HarnessTransport.None)
    {
        lock (_allGate)
        {
            if (_closedRuns.Contains(key.Run))
                throw Closed(key, kind);
            var slot = _slots.GetOrAdd(key, _ => new Slot());
            lock (slot.Gate)
            {
                if (slot.Closed)
                    throw Closed(key, kind);
                var frame = Interlocked.Increment(ref _frames);
                var entry = new HarnessJournalEntry(frame, key, kind, id, detail, source, outcome, transport);
                slot.Entries.Add(entry);
                _all.Add(entry);
                return frame;
            }
        }
    }

    public void Close(HarnessJournalKey key)
    {
        lock (_allGate)
        {
            if (_slots.TryGetValue(key, out var slot))
                lock (slot.Gate) slot.Closed = true;
        }
    }

    /// <summary>Закрыть прогон целиком: поздние кадры всех ключей прогона отклоняются.</summary>
    public void CloseRun(string run)
    {
        lock (_allGate)
        {
            _closedRuns.Add(run);
            foreach (var (key, slot) in _slots)
                if (key.Run == run)
                    lock (slot.Gate) slot.Closed = true;
        }
    }

    /// <summary>Снимок всего журнала в порядке номеров кадров.</summary>
    public IReadOnlyList<HarnessJournalEntry> Snapshot()
    {
        lock (_allGate) return _all.ToArray();
    }

    public IReadOnlyList<HarnessJournalEntry> Of(HarnessJournalKey key)
    {
        if (_slots.TryGetValue(key, out var slot))
            lock (slot.Gate) return slot.Entries.ToArray();
        return [];
    }

    public int AttemptsOf(HarnessJournalKey key) => Of(key).Count(e => e.Kind is "attempt" or "request");

    private static HarnessJournalClosedException Closed(HarnessJournalKey key, string kind) =>
        new($"Прогон «{key.Run}» закрыт: кадр «{kind}» (владелец «{key.Owner}», запрос " +
            $"«{key.Request}») отклонён — поздний кадр закрытого прогона");
}

/// <summary>Снимок счётчиков действий — для сравнения двух прогонов одного маршрута (критерий c1).</summary>
public readonly record struct CounterSnapshot(
    int Requests, int Frames, int BodyReads, int IoAttempts,
    int ToolCalls, int ToolResults, int Errors, int Aborts, int Rejections, int StdioCalls,
    long? UsageInputTokens, long? UsageOutputTokens, bool UsageUnknown);

/// <summary>
/// Счётчик действий фикстуры. Недоступное значение не считается нулём: usage, который провайдер
/// не отдал, остаётся null и помечается UsageUnknown (матрица проверок §5 п.12).
/// </summary>
public sealed class HarnessCounters
{
    private readonly object _usageGate = new();
    int _requests, _frames, _bodyReads, _ioAttempts, _toolCalls, _toolResults;
    int _errors, _aborts, _rejections, _stdioCalls;
    long? _usageInput, _usageOutput;
    bool _usageSeen;

    public void Request() => Interlocked.Increment(ref _requests);
    public void Frame() => Interlocked.Increment(ref _frames);
    public void BodyRead() => Interlocked.Increment(ref _bodyReads);
    public void IoAttempt() => Interlocked.Increment(ref _ioAttempts);
    public void ToolCall() => Interlocked.Increment(ref _toolCalls);
    public void ToolResult() => Interlocked.Increment(ref _toolResults);
    public void Error() => Interlocked.Increment(ref _errors);
    public void Abort() => Interlocked.Increment(ref _aborts);
    public void Rejection() => Interlocked.Increment(ref _rejections);
    public void StdioCall() => Interlocked.Increment(ref _stdioCalls);

    /// <summary>Разбор usage-объекта из кадра: presence поля — истина; отсутствие — null+флаг.</summary>
    public void ObserveUsage(JsonNode? usage)
    {
        if (usage is null) return;
        lock (_usageGate)
        {
            _usageSeen = true;
            if (usage["input_tokens"] is { } input) _usageInput = input.GetValue<long>();
            if (usage["output_tokens"] is { } output) _usageOutput = output.GetValue<long>();
        }
    }

    public CounterSnapshot Snapshot()
    {
        long? input, output;
        bool seen;
        lock (_usageGate) (input, output, seen) = (_usageInput, _usageOutput, _usageSeen);
        return new(Volatile.Read(ref _requests), Volatile.Read(ref _frames), Volatile.Read(ref _bodyReads),
            Volatile.Read(ref _ioAttempts), Volatile.Read(ref _toolCalls), Volatile.Read(ref _toolResults),
            Volatile.Read(ref _errors), Volatile.Read(ref _aborts), Volatile.Read(ref _rejections),
            Volatile.Read(ref _stdioCalls), input, output,
            UsageUnknown: seen && (input is null || output is null));
    }
}

/// <summary>
/// Ручные барьеры: Hold — удержание потока (задержка, вторая половина частичного кадра,
/// тайм-аут «барьер не отпущен»); AbortNow() — обрыв всех живых прогонов сценария;
/// отказ — Upstream.RejectWith (ручной барьер отказа) или сценарий kind=error.
/// </summary>
public sealed class HarnessBarriers
{
    public TaskCompletionSource Hold { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);

    private readonly CancellationTokenSource _abort = new();
    public CancellationToken AbortToken => _abort.Token;

    /// <summary>Обрыв: все живые прогоны сценария получают отмену (catch → журнал «abort»).</summary>
    public void AbortNow() => _abort.Cancel();
}

public sealed record HarnessRouteDef(string Key, string Model, string BaseUrl);

public sealed record HarnessFrameDef(string Event, string Data);

public sealed record HarnessScenarioDef(
    string Name, string Kind, int HoldBeforeFrame, int SplitFrame, int Status, string? Body,
    IReadOnlyList<HarnessFrameDef> Frames);

/// <summary>
/// Сценарный источник: routes.json (embedded). Маршруты qwen/heretic/opencode-go, сценарии
/// шести обязательных видов (успех, ошибка, обрыв, задержка, параллельные инструменты,
/// неизвестное usage) плюс partial для частичных кадров. Сценарии КОНЕЧНЫ: набор кадров
/// из файла, без циклов и без ожидания внешнего мира.
/// </summary>
public sealed class HarnessRoutes
{
    public static readonly string[] RequiredKinds =
        ["success", "error", "interrupt", "slow", "parallel-tools", "unknown-usage"];

    private HarnessRoutes(IReadOnlyDictionary<string, HarnessRouteDef> routes,
        IReadOnlyDictionary<string, HarnessScenarioDef> scenarios, FrozenSet<string> mcpServers,
        IReadOnlyList<string> stdioPaths, JsonNode mcpSection)
    {
        Routes = routes;
        Scenarios = scenarios;
        McpServers = mcpServers;
        StdioPaths = stdioPaths;
        McpSection = mcpSection;
    }

    public IReadOnlyDictionary<string, HarnessRouteDef> Routes { get; }
    public IReadOnlyDictionary<string, HarnessScenarioDef> Scenarios { get; }
    public FrozenSet<string> McpServers { get; }
    public IReadOnlyList<string> StdioPaths { get; }
    public JsonNode McpSection { get; }

    public static HarnessRoutes Load()
    {
        var assembly = typeof(HarnessRoutes).Assembly;
        var name = assembly.GetManifestResourceNames()
            .Single(n => n.EndsWith("Services.Harness.routes.json", StringComparison.Ordinal));
        using var stream = assembly.GetManifestResourceStream(name)!;
        var root = JsonNode.Parse(stream)!.AsObject();

        var routes = root["routes"]!.AsObject()
            .ToDictionary(kv => kv.Key, kv => new HarnessRouteDef(
                kv.Key,
                kv.Value!["model"]!.GetValue<string>(),
                kv.Value!["baseUrl"]!.GetValue<string>()),
                StringComparer.Ordinal);

        var scenarios = new Dictionary<string, HarnessScenarioDef>(StringComparer.Ordinal);
        foreach (var (name2, node) in root["scenarios"]!.AsObject())
        {
            var kind = node!["kind"]!.GetValue<string>();
            var frames = (node["frames"] as JsonArray)?
                .Select(f => new HarnessFrameDef(f!["event"]!.GetValue<string>(), f!["data"]!.GetValue<string>()))
                .ToArray() ?? [];
            var scenario = new HarnessScenarioDef(
                name2, kind,
                node["holdBeforeFrame"]?.GetValue<int>() ?? -1,
                node["splitFrame"]?.GetValue<int>() ?? -1,
                node["status"]?.GetValue<int>() ?? 0,
                node["body"]?.GetValue<string>(),
                frames);
            Validate(scenario);
            scenarios[name2] = scenario;
        }

        var mcp = root["mcp"]!.AsObject();
        return new HarnessRoutes(routes, scenarios,
            mcp["servers"]!.AsArray().Select(s => s!.GetValue<string>()).ToFrozenSet(StringComparer.Ordinal),
            mcp["stdio"]!.AsArray().Select(s => s!.GetValue<string>()).ToArray(),
            mcp);
    }

    // Конечный сценарий: кадры непусты там, где они нужны; барьеры — в границах кадров.
    private static void Validate(HarnessScenarioDef s)
    {
        if (s.Kind == "error")
        {
            if (s.Status < 400 || s.Body is null)
                throw new InvalidOperationException($"Сценарий «{s.Name}»: kind=error требует status ≥ 400 и body");
            return;
        }
        if (s.Frames.Count == 0)
            throw new InvalidOperationException($"Сценарий «{s.Name}»: пустой набор кадров — сценарий должен быть конечным и непустым");
        if (s.Kind == "slow" && (s.HoldBeforeFrame < 0 || s.HoldBeforeFrame >= s.Frames.Count))
            throw new InvalidOperationException($"Сценарий «{s.Name}»: holdBeforeFrame {s.HoldBeforeFrame} вне границ кадров");
        if (s.Kind == "partial" && (s.SplitFrame < 0 || s.SplitFrame >= s.Frames.Count))
            throw new InvalidOperationException($"Сценарий «{s.Name}»: splitFrame {s.SplitFrame} вне границ кадров");
    }
}

/// <summary>
/// Заглушка модели: вместо upstream Anthropic-совместимого провайдера. Повторяемо играет
/// сценарий из routes.json: SSE-кадры через Pipe, барьеры Hold (задержка/частичный кадр),
/// обрыв по отмене, ручной отказ (RejectWith). Каждое действие — в журнал и счётчики.
/// </summary>
public sealed class StubModelUpstream(HarnessRoutes routes, HarnessJournal journal,
    HarnessCounters counters, HarnessBarriers barriers) : HttpMessageHandler
{
    private readonly object _nextGate = new();
    private HarnessScenarioDef? _next;

    /// <summary>Ручной барьер отказа: следующий запрос получит этот ответ вместо сценария.</summary>
    public (int Status, string Body)? RejectWith { get; set; }

    /// <summary>Назначить сценарий следующего запроса (модельные запросы фикстуры последовательны).</summary>
    public void Play(string scenarioName)
    {
        if (!routes.Scenarios.TryGetValue(scenarioName, out var scenario))
            throw new ArgumentException($"Неизвестный сценарий «{scenarioName}»", nameof(scenarioName));
        lock (_nextGate) _next = scenario;
    }

    protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
    {
        var key = StubOnly.KeyFromHeaders(request.Headers);
        // Guard — ДО ввода-вывода: счётчики IoAttempts/BodyReads не растут, тело не читается.
        try
        {
            StubOnly.EnsureModelAddress(request.RequestUri);
        }
        catch (HarnessAddressRejectedException)
        {
            counters.Rejection();
            // В журнал — категория, не адрес: состав заблокированного адреса не наблюдался
            // — не додумываем (§3 заметки «ХАРН — аудит исходящих соединений»).
            if (key is not null) journal.Append(key, "reject", key.Request,
                "чужой адрес отклонён до ввода-вывода (категория: dns)",
                HarnessSource.Gateway, HarnessOutcome.Rejected, HarnessTransport.Dns);
            throw;
        }
        counters.IoAttempt();
        string requestBody = "";
        if (request.Content is not null)
        {
            counters.BodyRead();
            requestBody = await request.Content.ReadAsStringAsync(ct); // тело сценарию не нужно, но ввод-вывод должен состояться
        }
        counters.Request();

        HarnessScenarioDef scenario;
        lock (_nextGate) scenario = _next ?? throw new InvalidOperationException(
            "Сценарий не назначен: вызовите Play(scenario) до запроса к заглушке модели");
        // RouteProof H6D: модель маршрута в журнале шлюза — категория по форме (латиница,
        // цифры, дефис, точка, подчёркивание, ≤64), не секрет: строка замера сверяет факт
        // журнала с заявленным маршрутом хода. Форма — как у error.type в CategorySuffix.
        var routeModel = RouteModelOf(requestBody);
        if (key is not null) journal.Append(key, "request", key.Request,
            routeModel is null
                ? $"сценарий «{scenario.Name}», модель маршрута не названа"
                : $"сценарий «{scenario.Name}», маршрут «{routeModel}»",
            HarnessSource.Gateway, HarnessOutcome.Attempt, HarnessTransport.Tcp);

        if (RejectWith is { } reject)
        {
            counters.Error();
            // В журнал — статус и категория ошибки (по форме), не тело: тело может нести маркеры.
            if (key is not null) journal.Append(key, "error", key.Request,
                $"отказ барьера: {reject.Status}{CategorySuffix(reject.Body)}",
                HarnessSource.Gateway, HarnessOutcome.Rejected, HarnessTransport.Tcp);
            return ErrorResponse(reject.Status, reject.Body);
        }
        if (scenario.Kind == "error")
        {
            counters.Error();
            if (key is not null) journal.Append(key, "error", key.Request,
                $"отказ сценария: {scenario.Status}{CategorySuffix(scenario.Body)}",
                HarnessSource.Gateway, HarnessOutcome.Rejected, HarnessTransport.Tcp);
            return ErrorResponse(scenario.Status, scenario.Body!);
        }

        var pipe = new Pipe();
        var response = new HttpResponseMessage(HttpStatusCode.OK)
        {
            Content = new StreamContent(pipe.Reader.AsStream()),
        };
        response.Content.Headers.ContentType = new("text/event-stream");
        _ = Task.Run(() => PlayAsync(pipe.Writer, scenario, key, ct));
        return response;
    }

    private async Task PlayAsync(PipeWriter writer, HarnessScenarioDef scenario,
        HarnessJournalKey? key, CancellationToken ct)
    {
        using var linked = CancellationTokenSource.CreateLinkedTokenSource(ct, barriers.AbortToken);
        try
        {
            for (var i = 0; i < scenario.Frames.Count; i++)
            {
                // Задержка: кадр holdBeforeFrame не уходит раньше сигнала барьера Hold.
                if (scenario.Kind == "slow" && i == scenario.HoldBeforeFrame) await HoldAsync(linked.Token);
                var bytes = EncodeFrame(scenario.Frames[i]);
                if (scenario.Kind == "partial" && i == scenario.SplitFrame)
                {
                    // Частичный кадр: первая половина — сразу, вторая — по сигналу барьера.
                    await writer.WriteAsync(bytes.AsMemory(0, bytes.Length / 2), linked.Token);
                    await HoldAsync(linked.Token);
                    await writer.WriteAsync(bytes.AsMemory(bytes.Length / 2), linked.Token);
                }
                else
                {
                    await writer.WriteAsync(bytes, linked.Token);
                }
                counters.Frame();
                // В журнал — имя события кадра, не его data: data может нести тексты и маркеры.
                if (key is not null) journal.Append(key, "frame", key.Request,
                    $"кадр {i}: {scenario.Frames[i].Event}",
                    HarnessSource.Gateway, HarnessOutcome.Attempt, HarnessTransport.Tcp);
                ObserveUsage(scenario.Frames[i].Data);
            }
            if (scenario.Kind == "interrupt")
            {
                // Обрыв сценария: поток закрывается без message_stop — харнесс видит трейт.
                if (key is not null) journal.Append(key, "interrupt", key.Request,
                    $"поток оборван после {scenario.Frames.Count} кадров, без message_stop",
                    HarnessSource.Gateway, HarnessOutcome.Aborted, HarnessTransport.Tcp);
                counters.Abort();
            }
            else
            {
                if (key is not null) journal.Append(key, "complete", key.Request, "поток завершён",
                    HarnessSource.Gateway, HarnessOutcome.Success, HarnessTransport.Tcp);
            }
            await writer.CompleteAsync();
        }
        catch (Exception ex) when (ex is OperationCanceledException or IOException or ObjectDisposedException)
        {
            // Обрыв: отмена клиента, AbortNow() или исчезновение читателя.
            if (key is not null) journal.Append(key, "abort", key.Request,
                $"обрыв посреди потока: {ex.GetType().Name}",
                HarnessSource.Gateway, HarnessOutcome.Aborted, HarnessTransport.Tcp);
            counters.Abort();
            try { await writer.CompleteAsync(); } catch { /* читателя уже нет */ }
        }
    }

    // Категория модели маршрута из тела запроса: по форме (латиница, цифры, дефис, точка,
    // подчёркивание, ≤64) — тело с маркерами в журнал не попадёт (тот же приём, что у error.type).
    internal static string? RouteModelOf(string body)
    {
        try
        {
            var model = JsonNode.Parse(body)?["model"]?.GetValue<string>();
            return model is { Length: > 0 and <= 64 } m
                && System.Text.RegularExpressions.Regex.IsMatch(m, "^[A-Za-z0-9][A-Za-z0-9._-]*$")
                ? m : null;
        }
        catch (JsonException) { return null; }
    }

    // Категория ошибки в журнал: только поле error.type, проверенное по форме (нижний латинский,
    // цифры, дефис, подчёркивание, ≤64) — «тип» из тела с маркерами в журнал не попадёт.
    private static string CategorySuffix(string? body)
    {
        if (string.IsNullOrEmpty(body)) return "";
        try
        {
            var type = JsonNode.Parse(body)?["error"]?["type"]?.GetValue<string>();
            return type is { Length: > 0 } t && t.Length <= 64
                && System.Text.RegularExpressions.Regex.IsMatch(t, "^[a-z][a-z0-9_-]*$")
                ? $", тип «{t}»"
                : "";
        }
        catch (JsonException) { return ""; }
    }

    private async Task HoldAsync(CancellationToken ct)
    {
        var cancelled = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        using var reg = ct.Register(() => cancelled.TrySetResult());
        var done = await Task.WhenAny(barriers.Hold.Task, cancelled.Task);
        if (!ReferenceEquals(done, barriers.Hold.Task)) ct.ThrowIfCancellationRequested();
    }

    private void ObserveUsage(string data)
    {
        try
        {
            var node = JsonNode.Parse(data);
            var type = node?["type"]?.GetValue<string>();
            JsonNode? usage = type switch
            {
                "message_start" => node?["message"]?["usage"],
                "message_delta" => node?["usage"],
                _ => null,
            };
            counters.ObserveUsage(usage);
        }
        catch (JsonException)
        {
            // Кадр с не-JSON data — не usage-событие; счётчики не трогает.
        }
    }

    internal static byte[] EncodeFrame(HarnessFrameDef frame) =>
        Encoding.UTF8.GetBytes($"event: {frame.Event}\ndata: {frame.Data}\n\n");

    private static HttpResponseMessage ErrorResponse(int status, string body) =>
        new((HttpStatusCode)status) { Content = new StringContent(body, Encoding.UTF8, "application/json") };
}

/// <summary>
/// Заглушка MCP-бэкенда (HTTP-путь через настоящий McpGatewayEndpoints): IMcpBackendAccess
/// с адресом-заглушкой и обработчик, играющий JSON-RPC из routes.json. tool_use/tool_result
/// пишутся в журнал по JSON-RPC id; дубли вызовов с одинаковым id — две записи, не одна.
/// </summary>
public sealed class StubMcpBackend(HarnessRoutes routes, HarnessJournal journal, HarnessCounters counters)
    : IMcpBackendAccess
{
    // Искусственный сервисный токен — не JWT и не секрет: подставится шлюзом в Authorization.
    public string ApiUrl => "http://" + StubOnly.McpHost;
    public string ServiceTokenFor(string ownerId) => "service-token-" + ownerId;

    public StubMcpHandler CreateHandler() => new(routes, journal, counters);
}

public sealed class StubMcpHandler(HarnessRoutes routes, HarnessJournal journal, HarnessCounters counters)
    : HttpMessageHandler
{
    protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
    {
        var key = StubOnly.KeyFromHeaders(request.Headers);
        try
        {
            StubOnly.EnsureMcpAddress(request.RequestUri);
            var name = ServerName(request.RequestUri!.AbsolutePath);
            StubOnly.EnsureServer(name, routes.McpServers);
        }
        catch (HarnessAddressRejectedException)
        {
            counters.Rejection();
            // В журнал — категория, не адрес (состав не наблюдался — не додумываем).
            if (key is not null) journal.Append(key, "reject", key.Request,
                "адрес отклонён до ввода-вывода (категория: dns)",
                HarnessSource.Mcp, HarnessOutcome.Rejected, HarnessTransport.Dns);
            throw;
        }
        counters.IoAttempt();
        counters.BodyRead();
        counters.Request();
        var body = request.Content is null ? "" : await request.Content.ReadAsStringAsync(ct);

        var doc = JsonNode.Parse(body);
        var idNode = doc?["id"];
        var id = idNode?.ToJsonString() ?? "null";
        var method = doc?["method"]?.GetValue<string>() ?? "";

        // В журнал — имя инструмента (категория), не аргументы вызова.
        string tool = "";
        if (method == "tools/call")
        {
            tool = doc!["params"]!["name"]!.GetValue<string>();
            counters.ToolCall();
            if (key is not null) journal.Append(key, "tool-use", id, $"инструмент «{tool}»",
                HarnessSource.Mcp, HarnessOutcome.Attempt, HarnessTransport.Tcp);
        }

        var envelope = new JsonObject { ["jsonrpc"] = "2.0", ["id"] = idNode?.DeepClone() };
        var (isError, payload) = Respond(method, doc);
        envelope[isError ? "error" : "result"] = JsonNode.Parse(payload)!;

        if (method == "tools/call")
        {
            counters.ToolResult();
            // Отказ инструмента (result.isError=true, напр. tasks_broken) — исход Rejected,
            // а не Success: одинаковые события дают одинаковый toolSuccessRate на обеих
            // поверхностях (StandStateMcpBackend пишет исход по фактическому isError).
            var outcome = isError || IsToolErrorPayload(payload)
                ? HarnessOutcome.Rejected
                : HarnessOutcome.Success;
            if (key is not null) journal.Append(key, "tool-result", id, $"инструмент «{tool}»",
                HarnessSource.Mcp, outcome, HarnessTransport.Tcp);
        }

        return new HttpResponseMessage(HttpStatusCode.OK)
        {
            Content = new StringContent(envelope.ToJsonString(), Encoding.UTF8, "application/json"),
        };
    }

    private (bool IsError, string Payload) Respond(string method, JsonNode? doc) => method switch
    {
        "initialize" => (false, routes.McpSection["initialize"]!.ToJsonString()),
        "tools/list" => (false, new JsonObject { ["tools"] = routes.McpSection["tools_list"]!.DeepClone() }.ToJsonString()),
        "tools/call" => ToolResult(doc!),
        _ => (true, """{"code":-32601,"message":"Метод не поддержан заглушкой MCP"}"""),
    };

    private (bool IsError, string Payload) ToolResult(JsonNode doc)
    {
        var name = doc["params"]!["name"]!.GetValue<string>();
        // Неизвестный инструмент — не отказ адреса, а честный «нет описания» в result.
        var result = routes.McpSection[name]?.DeepClone()
            ?? new JsonObject { ["content"] = new JsonArray(
                new JsonObject { ["type"] = "text", ["text"] = $"заглушка: инструмент «{name}» не описан в routes.json" }) };
        return (false, result!.ToJsonString());
    }

    private static string ServerName(string absolutePath)
    {
        // /mcp/{name}/{tail…}
        var parts = absolutePath.Split('/', StringSplitOptions.RemoveEmptyEntries);
        return parts.Length >= 2 && parts[0] == "mcp" ? parts[1] : "";
    }

    /// <summary>Конверт result с isError=true — отказ инструмента, а не успех.</summary>
    private static bool IsToolErrorPayload(string payload)
    {
        try
        {
            return JsonNode.Parse(payload) is JsonObject obj
                && obj["isError"] is JsonValue flag
                && flag.TryGetValue<bool>(out var value) && value;
        }
        catch (JsonException)
        {
            return false;
        }
    }
}

/// <summary>
/// Тестовый stdio-транспорт MCP: JSON-RPC строками через pipes в памяти — без процесса и
/// без реального CLI. Путь соединения проходит StubOnly.EnsureStdioPath ДО создания стримов:
/// чужой путь отклоняется, Connections не растёт.
/// </summary>
public sealed class HarnessStdioMcp(HarnessRoutes routes, HarnessJournal journal, HarnessCounters counters)
{
    private int _connections;
    public int Connections => Volatile.Read(ref _connections);

    public HarnessStdioConnection Connect(string path, HarnessJournalKey? key)
    {
        try
        {
            StubOnly.EnsureStdioPath(path, routes.StdioPaths);
        }
        catch (HarnessAddressRejectedException)
        {
            counters.Rejection();
            // В журнал — категория, не путь (состав не наблюдался — не додумываем).
            if (key is not null) journal.Append(key, "reject", key.Request,
                "путь stdio отклонён до ввода-вывода (категория: dns)",
                HarnessSource.Mcp, HarnessOutcome.Rejected, HarnessTransport.Dns);
            throw;
        }
        Interlocked.Increment(ref _connections);
        return new HarnessStdioConnection(routes, journal, counters, key);
    }
}

public sealed class HarnessStdioConnection : IAsyncDisposable
{
    private readonly HarnessRoutes _routes;
    private readonly HarnessJournal _journal;
    private readonly HarnessCounters _counters;
    private readonly HarnessJournalKey? _key;
    private readonly Pipe _stdin = new();  // тест → заглушка
    private readonly Pipe _stdout = new(); // заглушка → тест
    private readonly CancellationTokenSource _cts = new();
    private readonly Task _loop;

    /// <summary>«stdin» заглушки: тест пишет сюда строки JSON-RPC.</summary>
    public Stream ToStub => _stdin.Writer.AsStream();

    /// <summary>«stdout» заглушки: отсюда тест читает строки ответов.</summary>
    public Stream FromStub => _stdout.Reader.AsStream();

    public HarnessStdioConnection(HarnessRoutes routes, HarnessJournal journal,
        HarnessCounters counters, HarnessJournalKey? key)
    {
        _routes = routes;
        _journal = journal;
        _counters = counters;
        _key = key;
        _loop = Task.Run(() => LoopAsync(_cts.Token));
    }

    private async Task LoopAsync(CancellationToken ct)
    {
        try
        {
            while (true)
            {
                var line = await ReadLineAsync(ct);
                if (line is null) break;
                var response = ProcessLine(line);
                if (response is not null) await WriteLineAsync(response, ct);
            }
        }
        catch (Exception ex) when (ex is OperationCanceledException or IOException)
        {
            // Закрытие соединения — штатный конец цикла.
        }
        finally
        {
            try { await _stdout.Writer.CompleteAsync(); } catch { }
        }
    }

    private string? ProcessLine(string line)
    {
        JsonNode? doc;
        try { doc = JsonNode.Parse(line); }
        catch (JsonException) { return ErrorLine(null, -32700, "Не разобран JSON-RPC кадр"); }
        var idNode = doc?["id"];
        var id = idNode?.ToJsonString() ?? "null";
        var method = doc?["method"]?.GetValue<string>();
        if (method is null) return ErrorLine(idNode, -32600, "В запросе нет method");
        if (idNode is null) return null; // уведомление — ответ не требуется

        string tool = "";
        if (method == "tools/call")
        {
            tool = doc?["params"]?["name"]?.GetValue<string>() ?? "";
            _counters.ToolCall();
            _counters.StdioCall();
            if (_key is not null) _journal.Append(_key, "tool-use", id, $"stdio-инструмент «{tool}»",
                HarnessSource.Mcp, HarnessOutcome.Attempt, HarnessTransport.Stdio);
        }

        if (method is not ("initialize" or "tools/list" or "tools/call"))
            return ErrorLine(idNode, -32601, "Метод не поддержан заглушкой stdio");

        // Неизвестный инструмент — не отказ адреса, а честное «нет описания» в result.
        JsonNode result = method switch
        {
            "initialize" => _routes.McpSection["initialize"]!.DeepClone(),
            "tools/list" => new JsonObject { ["tools"] = _routes.McpSection["tools_list"]!.DeepClone() },
            _ => _routes.McpSection[tool]?.DeepClone() ?? new JsonObject { ["content"] = new JsonArray(
                new JsonObject { ["type"] = "text", ["text"] = "заглушка: инструмент не описан в routes.json" }) },
        };
        var envelope = JsonSerializer.Serialize(new JsonObject
            { ["jsonrpc"] = "2.0", ["id"] = idNode.DeepClone(), ["result"] = result });

        if (method == "tools/call")
        {
            _counters.ToolResult();
            if (_key is not null) _journal.Append(_key, "tool-result", id, $"stdio-инструмент «{tool}»",
                HarnessSource.Mcp, HarnessOutcome.Success, HarnessTransport.Stdio);
        }
        return envelope;
    }

    private static string ErrorLine(JsonNode? id, int code, string message) =>
        JsonSerializer.Serialize(new JsonObject
        {
            ["jsonrpc"] = "2.0",
            ["id"] = id?.DeepClone(),
            ["error"] = new JsonObject { ["code"] = code, ["message"] = message },
        });

    private async Task<string?> ReadLineAsync(CancellationToken ct)
    {
        var stream = _stdin.Reader.AsStream();
        var buffer = new MemoryStream();
        var one = new byte[1];
        while (true)
        {
            ct.ThrowIfCancellationRequested();
            var read = await stream.ReadAsync(one.AsMemory(), ct);
            if (read == 0)
                return buffer.Length == 0 ? null : Encoding.UTF8.GetString(buffer.GetBuffer(), 0, (int)buffer.Length);
            if (one[0] == (byte)'\n')
                return Encoding.UTF8.GetString(buffer.GetBuffer(), 0, (int)buffer.Length);
            buffer.WriteByte(one[0]);
        }
    }

    private async Task WriteLineAsync(string line, CancellationToken ct)
    {
        await _stdout.Writer.WriteAsync(Encoding.UTF8.GetBytes(line + "\n"), ct);
        await _stdout.Writer.FlushAsync(ct);
    }

    public async ValueTask DisposeAsync()
    {
        await _stdin.Writer.CompleteAsync(); // конец stdin — цикл завершился сам
        try { await _loop.WaitAsync(TimeSpan.FromSeconds(5)); } catch { }
        try { await _stdout.Writer.CompleteAsync(); } catch { }
        _cts.Cancel();
        _cts.Dispose();
    }
}

/// <summary>
/// Фикстура H2B: TestServer с НАСТОЯЩИМИ точками входа шлюзов — MapLlmGateway
/// (LlmGatewayEndpoints.cs:63, /gw/t/{turnId}/llm/…) и MapMcpGateway (McpGatewayEndpoints.cs:24,
/// /gw/t/{turnId}/mcp/…), плюс тестовый stdio. Вся обвязка — в памяти: пустой временный
/// DataPath, искусственные токены, учётка устройства во временном каталоге; исходящей сети нет
/// по построению — HttpClient-ы шлюзов перехвачены заглушками.
/// </summary>
public sealed class HarnessFixture : IAsyncDisposable
{
    private readonly string _tempDir;
    private readonly TurnTokenService _tokens;
    private readonly UpstreamSelector _selector;
    private int _requestSeq;

    public HarnessRoutes Routes { get; }
    public HarnessJournal Journal { get; }
    public HarnessCounters Counters { get; } = new();
    public HarnessBarriers Barriers { get; } = new();
    public StubModelUpstream Upstream { get; }
    public StubMcpBackend Mcp { get; }
    public HarnessStdioMcp Stdio { get; }
    public GatewayTestDevice Device { get; }
    public WebApplication App { get; }
    public HttpClient Client { get; }

    /// <param name="mcpBackend">MCP-бэкенд хоста. null — сценарная заглушка routes.json (H2B);
    /// живая поверхность H6L подаёт сюда состояние стенда, чтобы ответы инструментов читались
    /// из фактических заметок/задач/знаний, а не из фиксированного сценария.</param>
    /// <param name="mcpHandler">HTTP-обработчик бэкенда. null — сценарная заглушка H2B;
    /// живая поверхность подаёт обработчик своего StandStateMcpBackend (у интерфейса шва
    /// обработчика нет — это деталь транспорта теста).</param>
    /// <param name="journal">Общий журнал прогонов: живая поверхность подаёт сюда тот же
    /// журнал, в который пишет её StandStateMcpBackend, — иначе tool-use/tool-result живой
    /// строки не видны. null — свой журнал фикстуры.</param>
    /// <param name="failModelGateway">Сбой шлюза LLM ДО upstream: middleware отвечает 503
    /// раньше фильтра токена и заглушки модели — журнал прогона пуст (requests=0, proof=null).
    /// Токен хода при этом стартует штатно: проба честного нуля и строки Invalid без proof.</param>
    public HarnessFixture(IMcpBackendAccess? mcpBackend = null, HttpMessageHandler? mcpHandler = null,
        HarnessJournal? journal = null, bool failModelGateway = false)
    {
        Routes = HarnessRoutes.Load();
        Journal = journal ?? new HarnessJournal();
        // Пустой временный DataPath: фикстура ничего не пишет в боевые data/.
        _tempDir = Path.Combine(Path.GetTempPath(), "harness_" + Guid.NewGuid().ToString("N"));
        var dict = new Dictionary<string, string?>
        {
            ["DataPath"] = Path.Combine(_tempDir, "projects.json"),
            ["ClaudeUserProfileDir"] = Path.Combine(_tempDir, "claude"),
        };
        // Маршруты-заглушки: адреса model.test, ключи искусственные.
        foreach (var (key, model) in new[] { ("qwen", "qwen3-max"), ("heretic", "heretic-qwen3-32b"), ("opencode-go", "opencode-go-1_5") })
        {
            dict[$"LlmProviders:{key}:DisplayName"] = key;
            dict[$"LlmProviders:{key}:AnthropicBaseUrl"] = $"https://{StubOnly.ModelHost}/{key}";
            dict[$"LlmProviders:{key}:ApiKey"] = "sk-ant-harness-artificial";
            dict[$"LlmProviders:{key}:Models:0:Id"] = model;
        }
        // Приманка для StubOnly: «посторонний» адрес — отклоняется до ввода-вывода,
        // исходящей сети по построению нет (HttpClient перехвачен заглушкой).
        dict["LlmProviders:rogue:DisplayName"] = "rogue";
        dict["LlmProviders:rogue:AnthropicBaseUrl"] = "https://api.anthropic.com";
        dict["LlmProviders:rogue:ApiKey"] = "sk-ant-harness-artificial";
        dict["LlmProviders:rogue:Models:0:Id"] = "rogue-m1";

        var config = new ConfigurationBuilder().AddInMemoryCollection(dict).Build();
        var usage = new UsageService(config);
        var pool = new ClaudeSubscriptionPool(config, usage);
        var providers = new LlmProviderRegistry(config);
        var options = new MutableOptionsMonitor<LlmGatewayOptions>(
            new LlmGatewayOptions { Enabled = true, AllowSubscriptions = false, AnthropicBaseUrl = $"https://{StubOnly.ModelHost}" });
        _selector = new UpstreamSelector(pool, providers, options);
        _tokens = new TurnTokenService(new TurnEventBus());

        Upstream = new StubModelUpstream(Routes, Journal, Counters, Barriers);
        Mcp = new StubMcpBackend(Routes, Journal, Counters);
        Stdio = new HarnessStdioMcp(Routes, Journal, Counters);
        Device = new GatewayTestDevice("owner-1");

        var builder = WebApplication.CreateBuilder();
        builder.WebHost.UseTestServer();
        builder.Services.AddRouting();
        builder.Services.AddSingleton<IOptionsMonitor<LlmGatewayOptions>>(options);
        builder.Services.AddSingleton(_tokens);
        builder.Services.AddSingleton(_selector);
        builder.Services.AddSingleton(new SubscriptionLimitRecorder(usage, pool));
        // Живая поверхность (H6L) подставляет состояние стенда; без аргумента — заглушка H2B.
        builder.Services.AddSingleton(mcpBackend ?? (IMcpBackendAccess)Mcp);
        builder.Services.AddHttpClient(LlmGatewayEndpoints.HttpClientName)
            .ConfigurePrimaryHttpMessageHandler(() => Upstream);
        builder.Services.AddHttpClient(McpGatewayEndpoints.HttpClientName)
            .ConfigurePrimaryHttpMessageHandler(() => mcpHandler ?? Mcp.CreateHandler());
        Device.AddTo(builder.Services);
        App = builder.Build();
        if (failModelGateway)
        {
            // Сбой шлюза ДО upstream: ответ 503 раньше фильтра токена и заглушки модели —
            // записи kind=request в журнале нет, proof=null, requests=0.
            App.Use(async (ctx, next) =>
            {
                var path = ctx.Request.Path.Value ?? "";
                if (path.StartsWith("/gw/t/", StringComparison.Ordinal)
                    && path.Contains("/llm", StringComparison.Ordinal))
                {
                    ctx.Response.StatusCode = StatusCodes.Status503ServiceUnavailable;
                    ctx.Response.ContentType = "application/json";
                    await ctx.Response.WriteAsync(
                        """{"type":"error","error":{"type":"gateway_unavailable","message":"сбой шлюза до upstream"}}""");
                    return;
                }
                await next();
            });
        }
        App.MapLlmGateway();
        App.MapMcpGateway();
        App.StartAsync().GetAwaiter().GetResult();
        Client = App.GetTestClient();
    }

    /// <summary>Токен хода на маршрут routes.json (qwen/heretic/opencode-go).</summary>
    public IssuedTurnToken StartTurn(string routeKey, string owner = "owner-1", string session = "chat-harness")
    {
        if (!Routes.Routes.TryGetValue(routeKey, out var route))
            throw new ArgumentException($"Неизвестный маршрут «{routeKey}»", nameof(routeKey));
        return StartModel(route.Model, owner, session);
    }

    /// <summary>Токен хода на произвольную модель (в т.ч. приманку rogue).</summary>
    public IssuedTurnToken StartModel(string model, string owner = "owner-1", string session = "chat-harness")
    {
        var start = _selector.StartTurn(_tokens, owner, session, Device.Id, model);
        if (start.Token is null)
            throw new InvalidOperationException($"Ход не стартовал: {start.FailureText}");
        return start.Token;
    }

    private string NextRequestId() => "req-" + Interlocked.Increment(ref _requestSeq);

    /// <summary>Запрос к модели через настоящий шлюз LLM; ключ журнала — прогон/владелец/ход/запрос.</summary>
    public async Task<HttpResponseMessage> SendModelAsync(IssuedTurnToken token, string run,
        string scenario, CancellationToken ct = default)
    {
        Upstream.Play(scenario);
        var request = Device.Sign(new HttpRequestMessage(HttpMethod.Post,
            $"/gw/t/{token.Grant.TurnId}/llm/v1/messages"));
        request.Headers.TryAddWithoutValidation(TurnTokenEndpointFilter.HeaderName, token.Token);
        AddHarnessHeaders(request, run, token.Grant.OwnerId, token.Grant.TurnId, NextRequestId());
        request.Content = new StringContent(
            JsonSerializer.Serialize(new { model = token.Grant.Route!.Model, max_tokens = 64, stream = true }),
            Encoding.UTF8, "application/json");
        return await Client.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, ct);
    }

    /// <summary>Запрос к MCP через настоящий шлюз MCP (хвост tasks-сервера — чат токена).</summary>
    public async Task<HttpResponseMessage> SendMcpAsync(IssuedTurnToken token, string run, string server,
        string jsonRpc, string? tail = null, CancellationToken ct = default)
    {
        var request = Device.Sign(new HttpRequestMessage(HttpMethod.Post,
            $"/gw/t/{token.Grant.TurnId}/mcp/{server}{tail ?? "/" + token.Grant.SessionId}"));
        request.Headers.TryAddWithoutValidation(TurnTokenEndpointFilter.HeaderName, token.Token);
        AddHarnessHeaders(request, run, token.Grant.OwnerId, token.Grant.TurnId, NextRequestId());
        request.Content = new StringContent(jsonRpc, Encoding.UTF8, "application/json");
        return await Client.SendAsync(request, ct);
    }

    private static void AddHarnessHeaders(HttpRequestMessage request, string run, string owner, string turn, string id)
    {
        request.Headers.TryAddWithoutValidation(StubOnly.HarnessRunHeader, run);
        request.Headers.TryAddWithoutValidation(StubOnly.HarnessOwnerHeader, owner);
        request.Headers.TryAddWithoutValidation(StubOnly.HarnessTurnHeader, turn);
        request.Headers.TryAddWithoutValidation(StubOnly.HarnessRequestHeader, id);
    }

    public async ValueTask DisposeAsync()
    {
        Barriers.Hold.TrySetResult(); // ни один прогон сценария не должен зависнуть при закрытии
        await App.DisposeAsync();
        Device.Dispose();
        try { Directory.Delete(_tempDir, recursive: true); } catch { }
    }
}