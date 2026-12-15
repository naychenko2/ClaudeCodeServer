using System.Globalization;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace ClaudeHomeServer.Tests.Services.Harness;

// H6P-GPU (эпик «Сменные харнессы», подзадача cd207ed3): состояние арбитра GPU перед и
// после прогона. Модель стенда — общий ресурс с Video-инстансом; перед каждой серией и в
// окне каждого прогона снимается GET /state арбитра (192.168.7.207:18031): engine, mode,
// счётчики yields/returns, leases. Вытеснение движка в окне прогона (engine не ready или
// счётчики yields/returns сдвинулись) делает строку недействительной; недоступный арбитр —
// not null, а unknown (sharedBusy = null + unknown), строка не объявляется чистой.
public sealed record HarnessGpuArbiterState(
    string? Engine,
    string? Mode,
    long? Yields,
    long? Returns,
    double? LastYieldS,
    double? LastReturnS,
    bool? ComfyAlive,
    double? QuietLeftS,
    int? LeaseCount,
    double? Ts)
{
    /// <summary>Движок отдал карту (не ready). Неизвестное состояние — не «готов».</summary>
    public bool NotReady => !string.Equals(Engine, "ready", StringComparison.Ordinal);

    public JsonObject ToJson() => new()
    {
        ["engine"] = Engine,
        ["mode"] = Mode,
        ["yields"] = Yields,
        ["returns"] = Returns,
        ["lastYieldS"] = LastYieldS,
        ["lastReturnS"] = LastReturnS,
        ["comfyAlive"] = ComfyAlive,
        ["quietLeftS"] = QuietLeftS,
        ["leases"] = LeaseCount,
        ["ts"] = Ts,
    };
}

/// <summary>Чтение и разбор состояния арбитра GPU. Сеть — только чтение /state, тайм-аут
/// короткий; любая ошибка — null (неизвестное), а не исключение, валящее прогон.</summary>
public static class HarnessGpuArbiter
{
    public const string DefaultUrl = "http://192.168.7.207:18031";

    private static readonly HttpClient Http = new() { Timeout = TimeSpan.FromSeconds(4) };

    /// <summary>Адрес арбитра: явный, затем env CCS_HARNESS_GPU_ARBITER, затем умолчание.
    /// Пустая строка — выключить опрос (двойники/офлайн).</summary>
    public static string? ResolveUrl(string? explicitUrl)
    {
        if (explicitUrl is not null) return explicitUrl.Length == 0 ? null : explicitUrl.TrimEnd('/');
        var env = Environment.GetEnvironmentVariable("CCS_HARNESS_GPU_ARBITER");
        if (!string.IsNullOrWhiteSpace(env))
            return env.Trim() == "off" ? null : env.Trim().TrimEnd('/');
        return DefaultUrl;
    }

    public static HarnessGpuArbiterState? TryRead(string? url)
    {
        if (string.IsNullOrWhiteSpace(url)) return null;
        try
        {
            using var response = Http.GetAsync(url.TrimEnd('/') + "/state").GetAwaiter().GetResult();
            if (!response.IsSuccessStatusCode) return null;
            var text = response.Content.ReadAsStringAsync().GetAwaiter().GetResult();
            return Parse(text);
        }
        catch (Exception ex) when (ex is HttpRequestException or TaskCanceledException
                                       or IOException or JsonException or InvalidOperationException)
        {
            return null;
        }
    }

    public static HarnessGpuArbiterState? Parse(string text)
    {
        if (string.IsNullOrWhiteSpace(text)) return null;
        JsonDocument doc;
        try { doc = JsonDocument.Parse(text); }
        catch (JsonException) { return null; }
        using var _ = doc;
        if (doc.RootElement.ValueKind != JsonValueKind.Object) return null;
        var root = doc.RootElement;
        string? Str(string name) =>
            root.TryGetProperty(name, out var el) && el.ValueKind == JsonValueKind.String
                ? el.GetString() : null;
        long? Long(string name) => root.TryGetProperty(name, out var el)
            && el.ValueKind == JsonValueKind.Number && el.TryGetInt64(out var v) ? v : null;
        double? Dbl(string name) => root.TryGetProperty(name, out var el)
            && el.ValueKind == JsonValueKind.Number && el.TryGetDouble(out var v) ? v : null;
        bool? Bool(string name) => root.TryGetProperty(name, out var el)
            && el.ValueKind is JsonValueKind.True or JsonValueKind.False ? el.GetBoolean() : null;
        int? leaseCount = null;
        if (root.TryGetProperty("leases", out var leases))
        {
            if (leases.ValueKind == JsonValueKind.Object) leaseCount = leases.EnumerateObject().Count();
            else if (leases.ValueKind == JsonValueKind.Array) leaseCount = leases.GetArrayLength();
        }
        var engine = Str("engine") ?? Str("bonsai");
        return new HarnessGpuArbiterState(
            engine, Str("mode"), Long("yields"), Long("returns"), Dbl("last_yield_s"),
            Dbl("last_return_s"), Bool("comfy_alive"), Dbl("quiet_left_s"), leaseCount, Dbl("ts"));
    }

    /// <summary>Вытеснение движка в окне прогона: до или после прогона движок не ready, либо
    /// счётчики yields/returns сдвинулись между снимками до/после. Неизвестный хотя бы один
    /// снимок — null (не «вытеснения нет»).</summary>
    public static bool? Evicted(HarnessGpuArbiterState? before, HarnessGpuArbiterState? after)
    {
        if (before is null || after is null) return null;
        if (before.NotReady || after.NotReady) return true;
        if (before.Yields is { } yb && after.Yields is { } ya && ya != yb) return true;
        if (before.Returns is { } rb && after.Returns is { } ra && ra != rb) return true;
        return false;
    }

    /// <summary>Занятость общего ресурса по снимку: движок не ready или есть чужие аренды —
    /// true; ready и аренд нет — false; арбитр недоступен — null (unknown).</summary>
    public static bool? Busy(HarnessGpuArbiterState? state) =>
        state is null ? null : state.NotReady || (state.LeaseCount ?? 0) > 0;

    /// <summary>Блок contention.gpuArbiter строки замера: состояние перед серией, до и после
    /// прогона, признак вытеснения и сдвиг счётчиков. Обезличен: только поля состояния.</summary>
    public static JsonObject Contention(string url, HarnessGpuArbiterState? seriesStart,
        HarnessGpuArbiterState? before, HarnessGpuArbiterState? after)
    {
        var evicted = Evicted(before, after);
        long? yDelta = before?.Yields is { } yb && after?.Yields is { } ya ? ya - yb : null;
        long? rDelta = before?.Returns is { } rb && after?.Returns is { } ra ? ra - rb : null;
        return new JsonObject
        {
            ["source"] = "gpu-arbiter:/state",
            ["url"] = url,
            ["seriesStart"] = seriesStart?.ToJson(),
            ["before"] = before?.ToJson(),
            ["after"] = after?.ToJson(),
            ["evicted"] = evicted,
            ["yieldDelta"] = yDelta,
            ["returnDelta"] = rDelta,
            ["unknown"] = seriesStart is null || before is null || after is null,
        };
    }

    /// <summary>Человекочитаемая сводка снимка для отчёта (без сырого JSON).</summary>
    public static string Describe(HarnessGpuArbiterState? state) =>
        state is null
            ? "unknown"
            : string.Create(CultureInfo.InvariantCulture,
                $"engine={state.Engine ?? "?"} mode={state.Mode ?? "?"} " +
                $"yields={state.Yields?.ToString(CultureInfo.InvariantCulture) ?? "?"} " +
                $"returns={state.Returns?.ToString(CultureInfo.InvariantCulture) ?? "?"} " +
                $"leases={state.LeaseCount?.ToString(CultureInfo.InvariantCulture) ?? "?"}");
}
