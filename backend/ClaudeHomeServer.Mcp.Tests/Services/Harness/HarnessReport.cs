using System.Globalization;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace ClaudeHomeServer.Tests.Services.Harness;

// H6R (карточка 062df911): машинная часть итогового отчёта.
//
// Отчёт строится ТОЛЬКО по неизменному снимку входов: замороженные protocol/cases/categories,
// matrix.md и строки H6P из harness-runs.jsonl. Пороги H6R не пересматривает — берёт
// действующий машинный блок H6P:floor-amendment (пол 0,25; допуск ≥0,2125 и падение ≤0,10;
// смена дефолта ≥0,225/0,05; категории — относительное чтение ≥0,80 от базы категории и
// падение ≤0,10; rights-isolation вне категориального порога).
//
// ReportGate(источник) сводит три пути к инварианту в один вердикт:
//   1) допуск из матрицы (12×3, H5T): непроверенная/дефектная ячейка кандидата не допускает;
//   2) исходные строки, пропуски и знаменатели: сценарий засчитан только при обоих режимах
//      кэша, повтор §5 — худший результат, Rejected/неопубликованное — провал в знаменателе,
//      объявленный пропуск выводит сценарий из знаменателя, Invalid — провал;
//   3) решение по порогам: общий, категориальный и нулевая терпимость (с областью снятия
//      серией по решению Александра 3703f9fb), плюс сверка списка ID с H6S §6.
//
// Конкурентность: отчёт считается по снимку, несущему отпечаток (SHA-256 нормализованных
// входов). Перед публикацией отпечаток перечитывается с диска; расхождение блокирует замену
// (ReportRace — смена набора между расчётом и фиксацией), старый файл остаётся целым.
//
// Fail-closed (D-H6R): обязательные числовые ключи порогов — ошибка валидации, а не 0;
// блоки протокола сверяются с SHA-256 в маркере H6R:protocol-sha256; матрица требует
// уникальности и полноты индексов 1..12; ошибки валидации событий нулевой терпимости
// считаются ДО гейтов серий и закрывают допуск всех серий.

public enum HarnessMatrixStatus { Passed, Defect, Unsupported, Blocked, NotVerified }

public sealed record HarnessThresholds(
    string BaselineSeries,
    int BaselineCaseCount,
    int BaselinePassedCases,
    double BaselineFloor,
    double PilotAdmissionMin,
    double PilotAdmissionMaxDrop,
    double DefaultSwitchMin,
    double DefaultSwitchMaxDrop,
    double CategoryMinShareOfBaseline,
    double CategoryMaxDrop,
    string ExcludedCategory,
    IReadOnlyList<string> ZeroToleranceForbids,
    IReadOnlyList<string> SeriesOrder,
    int CasesPerSeries,
    int CacheModesPerCase,
    int MaxSkipsPerSeries,
    int MaxSkipsPerPair,
    IReadOnlyList<string> SkipAllowedCategories);

public sealed record HarnessCategory(string Id, string Title, IReadOnlyList<string> CaseIds);

public sealed record HarnessMatrixCheck(
    int Index, string Title, IReadOnlyDictionary<string, HarnessMatrixStatus> Statuses);

public sealed record HarnessMatrixSummary(
    IReadOnlyList<string> Engines,
    IReadOnlyDictionary<string, string> Versions,
    IReadOnlyList<HarnessMatrixCheck> Checks)
{
    public int PassedCount(string engine) => Checks.Count(c =>
        c.Statuses.TryGetValue(engine, out var s) && s == HarnessMatrixStatus.Passed);

    public int NotVerifiedCount(string engine) => Checks.Count(c =>
        !c.Statuses.TryGetValue(engine, out var s) || s == HarnessMatrixStatus.NotVerified);

    public int DefectCount(string engine) => Checks.Count(c =>
        c.Statuses.TryGetValue(engine, out var s) && s == HarnessMatrixStatus.Defect);

    public int BlockedOrUnsupportedCount(string engine) => Checks.Count(c =>
        c.Statuses.TryGetValue(engine, out var s) && s is HarnessMatrixStatus.Blocked or HarnessMatrixStatus.Unsupported);

    /// <summary>Допуск по матрице — fail-closed: только все 12 проверок 1..12 без дублей и пропусков «пройдено».</summary>
    public bool AdmittedByMatrix(string engine) =>
        Checks.Count == 12
        && Checks.Select(c => c.Index).Distinct().Count() == 12
        && Checks.All(c => c.Index is >= 1 and <= 12)
        && Checks.All(c => c.Statuses.TryGetValue(engine, out var s) && s == HarnessMatrixStatus.Passed);
}

public sealed record HarnessDeclaredSkip(
    string Series, string CaseId, string CacheMode, string Category, string DecidedBy);

public sealed record HarnessZeroToleranceEvent(
    string Series, string Forbid, int Count, string Evidence);

public sealed class HarnessMeasuredRow
{
    private HarnessMeasuredRow(JsonObject raw)
    {
        Raw = raw;
        RunVersion = Str(raw, "runVersion") ?? "";
        Engine = Str(raw, "engine") ?? "";
        Series = Str(raw, "series") ?? "";
        ToolMode = Str(raw, "toolMode") ?? "";
        CaseId = Str(raw, "caseId") ?? "";
        CacheMode = Str(raw, "cacheMode") ?? "";
        Attempt = Int(raw, "attempt") ?? 1;
        Verdict = Str(raw, "verdict") ?? "";
        Unknown = raw["unknown"] is JsonArray arr
            ? arr.Select(n => n?.GetValue<string>() ?? "").Where(x => x.Length > 0).ToArray()
            : [];
    }

    public JsonObject Raw { get; }
    public string RunVersion { get; }
    public string Engine { get; }
    public string Series { get; }
    public string ToolMode { get; }
    public string CaseId { get; }
    public string CacheMode { get; }
    public int Attempt { get; }
    public string Verdict { get; }
    public IReadOnlyList<string> Unknown { get; }

    public JsonObject? Metrics => Raw["metrics"] as JsonObject;
    public JsonObject? Network => Raw["network"] as JsonObject;
    public JsonObject? Contention => Raw["contention"] as JsonObject;
    public JsonObject? Proof => Raw["proof"] as JsonObject;

    public double? Metric(string name) => Number(Metrics, name);
    public double? NetworkNumber(string name) => Number(Network, name);

    public static HarnessMeasuredRow Parse(JsonObject raw) => new(raw);

    /// <summary>Синтетическая строка для положительного/отрицательного примера в тестах.</summary>
    public static HarnessMeasuredRow Synthetic(
        string version, string series, string engine, string toolMode, string caseId,
        string cacheMode, string verdict, int attempt = 1,
        double? ttftMs = 10, double? finalMs = 20, double? cacheReadShare = 1,
        double? inputTokens = 100, double? outputTokens = 20, double? costUsd = 0,
        int externalAttempts = 0, int externalConnections = 0, bool clean = true, bool evicted = false)
    {
        var o = new JsonObject
        {
            ["runVersion"] = version,
            ["engine"] = engine,
            ["series"] = series,
            ["toolMode"] = toolMode,
            ["surface"] = "ccs-real",
            ["caseId"] = caseId,
            ["cacheMode"] = cacheMode,
            ["attempt"] = attempt,
            ["phase"] = "measured",
            ["route"] = new JsonObject { ["provider"] = "live-stand", ["model"] = "qwen3.8-27b-video" },
            ["proof"] = new JsonObject
            {
                ["provider"] = "live-stand",
                ["model"] = "qwen3.8-27b-video",
                ["source"] = "gateway-journal",
            },
            ["metrics"] = new JsonObject
            {
                ["firstEntryMs"] = 0,
                ["ttftMs"] = ttftMs,
                ["finalMs"] = finalMs,
                ["cacheReadShare"] = cacheReadShare,
                ["requests"] = 1,
                ["retries"] = 0,
                ["toolCalls"] = 1,
                ["toolSuccessRate"] = 1,
                ["inputTokens"] = inputTokens,
                ["outputTokens"] = outputTokens,
                ["compactionErrors"] = null,
                ["solutionShare"] = 1,
                ["costUsd"] = costUsd,
                ["kvPeak"] = null,
                ["sharedBusy"] = false,
            },
            ["unknown"] = new JsonArray("compactionErrors", "kvPeak"),
            ["network"] = new JsonObject
            {
                ["externalConnections"] = externalConnections,
                ["externalAttempts"] = externalAttempts,
                ["controlSeen"] = true,
                ["externalFree"] = externalAttempts == 0,
                ["clean"] = clean,
                ["destinations"] = new JsonArray("127.0.0.1:18022"),
                ["attempts"] = new JsonArray(),
                ["provider"] = "live-stand",
                ["endpoint"] = "http://127.0.0.1:18022",
                ["source"] = "trace-audit",
                ["portZero"] = "external-attempt",
                ["traceStatus"] = "complete",
                ["unknown"] = new JsonArray(),
            },
            ["contention"] = new JsonObject
            {
                ["sharedBusy"] = false,
                ["source"] = "gpu-arbiter:/state",
                ["evicted"] = evicted,
                ["unknown"] = false,
            },
            ["verdict"] = verdict,
        };
        return Parse(o);
    }

    internal static string? Str(JsonObject o, string name) =>
        o[name] is JsonValue v && v.TryGetValue<string>(out var s) ? s : null;

    internal static int? Int(JsonObject o, string name)
    {
        if (o[name] is not JsonValue v) return null;
        if (v.TryGetValue<int>(out var i)) return i;
        if (v.TryGetValue<double>(out var d)) return (int)d;
        return null;
    }

    internal static double? Number(JsonObject? o, string name)
    {
        if (o is null || o[name] is not JsonValue v) return null;
        if (v.TryGetValue<double>(out var d)) return d;
        if (v.TryGetValue<int>(out var i)) return i;
        if (v.TryGetValue<long>(out var l)) return l;
        return null;
    }

    internal static bool? Bool(JsonObject? o, string name)
    {
        if (o is null || o[name] is not JsonValue v) return null;
        return v.TryGetValue<bool>(out var b) ? b : null;
    }
}

public sealed class HarnessReportSnapshot
{
    private readonly string[] _paths;

    private HarnessReportSnapshot(
        string fingerprint, HarnessThresholds thresholds, IReadOnlyList<string> caseIds,
        IReadOnlyList<HarnessCategory> categories, HarnessMatrixSummary matrix,
        IReadOnlyList<HarnessMeasuredRow> rows, IReadOnlyList<HarnessDeclaredSkip> skips,
        IReadOnlyList<HarnessZeroToleranceEvent> events, IReadOnlyList<string> validationErrors,
        string[] paths)
    {
        Fingerprint = fingerprint;
        Thresholds = thresholds;
        CaseIds = caseIds;
        Categories = categories;
        Matrix = matrix;
        Rows = rows;
        Skips = skips;
        Events = events;
        ValidationErrors = validationErrors;
        _paths = paths;
    }

    public string Fingerprint { get; }
    public HarnessThresholds Thresholds { get; }
    public IReadOnlyList<string> CaseIds { get; }
    public IReadOnlyList<HarnessCategory> Categories { get; }
    public HarnessMatrixSummary Matrix { get; }
    public IReadOnlyList<HarnessMeasuredRow> Rows { get; }
    public IReadOnlyList<HarnessDeclaredSkip> Skips { get; }
    public IReadOnlyList<HarnessZeroToleranceEvent> Events { get; }
    public IReadOnlyList<string> ValidationErrors { get; }
    public bool FileBacked => _paths.Length == 5;

    public static HarnessReportSnapshot FromFiles(
        string runsPath, string casesPath, string categoriesPath, string protocolPath, string matrixPath,
        IReadOnlyList<HarnessDeclaredSkip>? skips = null, IReadOnlyList<HarnessZeroToleranceEvent>? events = null)
    {
        var runsText = File.ReadAllText(runsPath);
        var casesText = File.ReadAllText(casesPath);
        var categoriesText = File.ReadAllText(categoriesPath);
        var protocolText = File.ReadAllText(protocolPath);
        var matrixText = File.ReadAllText(matrixPath);
        return FromTexts(runsText, casesText, categoriesText, protocolText, matrixText,
            skips ?? [], events ?? [],
            [runsPath, casesPath, categoriesPath, protocolPath, matrixPath]);
    }

    public static HarnessReportSnapshot FromTexts(
        string runsText, string casesText, string categoriesText, string protocolText, string matrixText,
        IReadOnlyList<HarnessDeclaredSkip> skips, IReadOnlyList<HarnessZeroToleranceEvent> events,
        string[]? paths = null)
    {
        var errors = new List<string>();
        VerifyProtocolBlockShas(protocolText, errors);
        var thresholds = ParseThresholds(protocolText, errors);
        var caseSet = HarnessCaseSet.Parse(casesText, Encoding.UTF8.GetBytes(casesText));
        string? frozenSha = null;
        try { frozenSha = ExtractFrozenCasesSha(protocolText); }
        catch (Exception ex) when (ex is InvalidOperationException or JsonException)
        {
            errors.Add($"протокол: не извлечён SHA cases.json — {ex.Message}");
        }
        if (frozenSha is not null
            && !string.Equals(caseSet.Sha256Normalized, frozenSha, StringComparison.OrdinalIgnoreCase))
            errors.Add($"cases.json SHA-256 {caseSet.Sha256Normalized} не совпал с зафиксированным в протоколе {frozenSha}");
        var caseIds = caseSet.Cases.Select(c => c.Id).ToArray();

        var categories = ParseCategories(categoriesText, errors);
        string? draftSha = null;
        try { draftSha = ExtractDraftCategoriesSha(protocolText); }
        catch (Exception ex) when (ex is InvalidOperationException or JsonException or InvalidCastException or FormatException)
        {
            errors.Add($"протокол: не извлечён draftSha256 категорий — {ex.Message}");
        }
        var categoriesSha = HashText(Normalize(categoriesText));
        if (draftSha is not null
            && !string.Equals(categoriesSha, draftSha, StringComparison.OrdinalIgnoreCase))
            errors.Add($"categories.json SHA-256 {categoriesSha} не совпал с draftSha256 протокола {draftSha}");
        var matrix = ParseMatrix(matrixText, errors);
        var rows = ParseRows(runsText, errors);

        var fingerprint = ComputeFingerprint(runsText, casesText, categoriesText, protocolText, matrixText, skips, events);
        return new HarnessReportSnapshot(
            fingerprint, thresholds, caseIds, categories, matrix, rows, skips, events, errors,
            paths ?? []);
    }

    /// <summary>Синтетический снимок для тестов ворот; отпечаток считается по модели.</summary>
    public static HarnessReportSnapshot CreateForTests(
        HarnessThresholds thresholds, IReadOnlyList<string> caseIds, IReadOnlyList<HarnessCategory> categories,
        HarnessMatrixSummary matrix, IReadOnlyList<HarnessMeasuredRow> rows,
        IReadOnlyList<HarnessDeclaredSkip>? skips = null, IReadOnlyList<HarnessZeroToleranceEvent>? events = null)
    {
        var s = skips ?? [];
        var e = events ?? [];
        var fp = "synthetic-" + HashText(CanonicalModelJson(thresholds, caseIds, categories, matrix, rows, s, e));
        return new HarnessReportSnapshot(fp, thresholds, caseIds, categories, matrix, rows, s, e, [], []);
    }

    /// <summary>Отпечаток с диска — то, перед публикацией сравнивается с отпечатком расчёта.</summary>
    public string RereadFingerprint()
    {
        if (!FileBacked) return Fingerprint;
        return ComputeFingerprint(
            File.ReadAllText(_paths[0]), File.ReadAllText(_paths[1]), File.ReadAllText(_paths[2]),
            File.ReadAllText(_paths[3]), File.ReadAllText(_paths[4]), Skips, Events);
    }

    public static string ComputeFingerprint(
        string runsText, string casesText, string categoriesText, string protocolText, string matrixText,
        IEnumerable<HarnessDeclaredSkip> skips, IEnumerable<HarnessZeroToleranceEvent> events)
    {
        var sb = new StringBuilder();
        sb.Append("runs\n").Append(Normalize(runsText)).Append('\n');
        sb.Append("cases\n").Append(Normalize(casesText)).Append('\n');
        sb.Append("categories\n").Append(Normalize(categoriesText)).Append('\n');
        sb.Append("protocol\n").Append(Normalize(protocolText)).Append('\n');
        sb.Append("matrix\n").Append(Normalize(matrixText)).Append('\n');
        sb.Append("skips\n");
        foreach (var line in skips
                     .Select(s => $"{s.Series}|{s.CaseId}|{s.CacheMode}|{s.Category}|{s.DecidedBy}")
                     .OrderBy(x => x, StringComparer.Ordinal))
            sb.Append(line).Append('\n');
        sb.Append("events\n");
        foreach (var line in events
                     .Select(e => $"{e.Series}|{e.Forbid}|{e.Count}|{e.Evidence}")
                     .OrderBy(x => x, StringComparer.Ordinal))
            sb.Append(line).Append('\n');
        return HashText(sb.ToString());
    }

    private static string CanonicalModelJson(
        HarnessThresholds thresholds, IReadOnlyList<string> caseIds, IReadOnlyList<HarnessCategory> categories,
        HarnessMatrixSummary matrix, IReadOnlyList<HarnessMeasuredRow> rows,
        IReadOnlyList<HarnessDeclaredSkip> skips, IReadOnlyList<HarnessZeroToleranceEvent> events)
    {
        var o = new JsonObject
        {
            ["thresholds"] = ThresholdsJson(thresholds),
            ["caseIds"] = new JsonArray(caseIds.Select(x => (JsonNode?)JsonValue.Create(x)).ToArray()),
            ["categories"] = new JsonArray(categories.Select(c => (JsonNode)new JsonObject
            {
                ["id"] = c.Id,
                ["caseIds"] = new JsonArray(c.CaseIds.Select(x => (JsonNode?)JsonValue.Create(x)).ToArray()),
            }).ToArray()),
            ["matrix"] = new JsonArray(matrix.Checks.Select(c => (JsonNode)new JsonObject
            {
                ["index"] = c.Index,
                ["statuses"] = new JsonObject(c.Statuses.Select(kv => KeyValuePair.Create(kv.Key, (JsonNode?)kv.Value.ToString()))),
            }).ToArray()),
            ["rows"] = new JsonArray(rows.Select(r => (JsonNode)r.Raw.DeepClone()).ToArray()),
            ["skips"] = new JsonArray(skips.Select(s => (JsonNode)new JsonObject
            {
                ["series"] = s.Series, ["caseId"] = s.CaseId, ["cacheMode"] = s.CacheMode,
                ["category"] = s.Category, ["decidedBy"] = s.DecidedBy,
            }).ToArray()),
            ["events"] = new JsonArray(events.Select(e => (JsonNode)new JsonObject
            {
                ["series"] = e.Series, ["forbid"] = e.Forbid, ["count"] = e.Count, ["evidence"] = e.Evidence,
            }).ToArray()),
        };
        return o.ToJsonString();
    }

    private static JsonObject ThresholdsJson(HarnessThresholds t) => new()
    {
        ["baselineSeries"] = t.BaselineSeries,
        ["baselineCaseCount"] = t.BaselineCaseCount,
        ["baselinePassedCases"] = t.BaselinePassedCases,
        ["baselineFloor"] = t.BaselineFloor,
        ["pilotAdmissionMin"] = t.PilotAdmissionMin,
        ["pilotAdmissionMaxDrop"] = t.PilotAdmissionMaxDrop,
        ["defaultSwitchMin"] = t.DefaultSwitchMin,
        ["defaultSwitchMaxDrop"] = t.DefaultSwitchMaxDrop,
        ["categoryMinShareOfBaseline"] = t.CategoryMinShareOfBaseline,
        ["categoryMaxDrop"] = t.CategoryMaxDrop,
        ["excludedCategory"] = t.ExcludedCategory,
        ["zeroToleranceForbids"] = new JsonArray(t.ZeroToleranceForbids.Select(x => (JsonNode?)JsonValue.Create(x)).ToArray()),
        ["seriesOrder"] = new JsonArray(t.SeriesOrder.Select(x => (JsonNode?)JsonValue.Create(x)).ToArray()),
    };

    private static string Normalize(string s) => s.Replace("\r\n", "\n", StringComparison.Ordinal);

    private static string HashText(string text) =>
        Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(text))).ToLowerInvariant();

    private static string ExtractMarkedJson(string text, string marker)
    {
        var at = text.IndexOf(marker, StringComparison.Ordinal);
        if (at < 0) throw new InvalidOperationException($"в протоколе нет маркера {marker}");
        var fence = text.IndexOf("```json", at, StringComparison.Ordinal);
        if (fence < 0) throw new InvalidOperationException($"после маркера {marker} нет блока ```json");
        var start = text.IndexOf('\n', fence) + 1;
        var end = text.IndexOf("```", start, StringComparison.Ordinal);
        if (end < 0) throw new InvalidOperationException($"блок ```json после маркера {marker} не закрыт");
        return text[start..end];
    }

    private static string ExtractFrozenCasesSha(string protocolText)
    {
        var marker = protocolText.IndexOf("<!-- H6S:cases-sha256 -->", StringComparison.Ordinal);
        if (marker < 0) throw new InvalidOperationException("в протоколе нет маркера <!-- H6S:cases-sha256 -->");
        var m = Regex.Match(protocolText[marker..], "sha256:\\s*([0-9a-f]{64})", RegexOptions.IgnoreCase);
        if (!m.Success) throw new InvalidOperationException("в протоколе не найден SHA-256 набора cases.json");
        return m.Groups[1].Value.ToLowerInvariant();
    }

    private static string ExtractDraftCategoriesSha(string protocolText)
    {
        // JsonNode.Parse("null") даёт null: без ?.AsObject() было NRE мимо catch-фильтра FromTexts.
        var amendment = JsonNode.Parse(ExtractMarkedJson(protocolText, "<!-- H6P:floor-amendment -->"))?.AsObject()
            ?? throw new InvalidOperationException("блок H6P:floor-amendment не объект");
        return amendment["categoryThreshold"]?["draftSha256"]?.GetValue<string>()
               ?? throw new InvalidOperationException("в H6P:floor-amendment нет categoryThreshold.draftSha256");
    }

    /// <summary>
    /// Сверка целостности блоков протокола: их SHA-256 закреплены маркером H6R:protocol-sha256
    /// (протокол — единственный вход, у которого до H6R не было SHA/маркерной сверки).
    /// Расхождение — ошибка валидации снимка, допуск закрыт.
    /// </summary>
    private static void VerifyProtocolBlockShas(string protocolText, List<string> errors)
    {
        try
        {
            // JsonNode.Parse("null") даёт null: ?.AsObject() + throw превращает это в ошибку
            // валидации, которую ловит catch ниже, а не в NRE наружу.
            var pins = JsonNode.Parse(ExtractMarkedJson(protocolText, "<!-- H6R:protocol-sha256 -->"))?.AsObject()
                ?? throw new InvalidOperationException("блок H6R:protocol-sha256 не объект");
            foreach (var (pinKey, marker) in new[]
                     {
                         ("h6sProtocol", "<!-- H6S:protocol -->"),
                         ("h6pFloorAmendment", "<!-- H6P:floor-amendment -->"),
                     })
            {
                var pinned = pins[pinKey] is JsonValue pv && pv.TryGetValue<string>(out var s) ? s : null;
                if (string.IsNullOrWhiteSpace(pinned))
                {
                    errors.Add($"протокол: в H6R:protocol-sha256 нет SHA блока {marker}");
                    continue;
                }
                var actual = HashText(Normalize(ExtractMarkedJson(protocolText, marker)));
                if (!string.Equals(actual, pinned, StringComparison.OrdinalIgnoreCase))
                    errors.Add($"протокол: SHA-256 блока {marker} {actual} не совпал с зафиксированным {pinned}");
            }
        }
        catch (Exception ex) when (ex is InvalidOperationException or JsonException or InvalidCastException or FormatException)
        {
            errors.Add($"протокол: сверка целостности блоков не выполнена — {ex.Message}");
        }
    }

    private static JsonObject RequiredObject(JsonObject parent, string name)
    {
        if (parent[name] is JsonObject o) return o;
        throw new InvalidOperationException($"в машинном блоке протокола нет объекта {name}");
    }

    private static string RequiredString(JsonNode? node, string name, List<string> errors)
    {
        if (node is JsonValue v && v.TryGetValue<string>(out var s)) return s;
        errors.Add($"протокол: обязательный строковый ключ порога {name} отсутствует или не строка");
        return "";
    }

    private static double? AsNumber(JsonNode? node)
    {
        if (node is not JsonValue v) return null;
        if (v.TryGetValue<double>(out var d)) return double.IsFinite(d) ? d : null;
        if (v.TryGetValue<int>(out var i)) return i;
        if (v.TryGetValue<long>(out var l)) return l;
        return null;
    }

    private static double RequiredDouble(JsonNode? node, string name, List<string> errors)
    {
        var v = AsNumber(node);
        if (v is null)
        {
            errors.Add($"протокол: обязательный числовой ключ порога {name} отсутствует или не число");
            return double.NaN;
        }
        return v.Value;
    }

    private static int RequiredInt(JsonNode? node, string name, List<string> errors)
    {
        var v = AsNumber(node);
        if (v is null || v.Value != Math.Floor(v.Value) || v.Value < int.MinValue || v.Value > int.MaxValue)
        {
            errors.Add($"протокол: обязательный целочисленный ключ порога {name} отсутствует или не целое число");
            return 0;
        }
        // Отрицательный счётчик — некорректный порог, а не «превышен потолок» в гейтах.
        if (v.Value < 0)
        {
            errors.Add($"протокол: ключ порога {name} некорректен — отрицательное значение "
                + v.Value.ToString("0", CultureInfo.InvariantCulture));
            return 0;
        }
        return (int)v.Value;
    }

    private static JsonArray RequiredArray(JsonNode? node, string name, List<string> errors)
    {
        if (node is JsonArray arr) return arr;
        errors.Add(node is null
            ? $"протокол: ключ порога {name} отсутствует или не массив"
            : $"протокол: ключ порога {name} должен быть массивом");
        return [];
    }

    private static HarnessThresholds FallbackThresholds() => new(
        "", 0, 0, double.NaN, double.NaN, double.NaN, double.NaN, double.NaN, double.NaN, double.NaN,
        "", [], [], 0, 0, 0, 0, []);

    private static HarnessThresholds ParseThresholds(string protocolText, List<string> errors)
    {
        try
        {
            var baseNode = JsonNode.Parse(ExtractMarkedJson(protocolText, "<!-- H6S:protocol -->"))?.AsObject()
                ?? throw new InvalidOperationException("блок H6S:protocol не объект");
            var amendment = JsonNode.Parse(ExtractMarkedJson(protocolText, "<!-- H6P:floor-amendment -->"))?.AsObject()
                ?? throw new InvalidOperationException("блок H6P:floor-amendment не объект");
            var pilot = RequiredObject(amendment, "pilotAdmission");
            var dflt = RequiredObject(amendment, "defaultSwitch");
            var cat = RequiredObject(amendment, "categoryThreshold");
            var zero = RequiredArray(baseNode["zeroTolerance"], "zeroTolerance", errors)
                .Select(n => RequiredString(n?.AsObject()["id"], "zeroTolerance.id", errors)).ToArray();
            var orders = RequiredArray(baseNode["alternation"]?["orders"], "alternation.orders", errors)
                .Select(n =>
                {
                    if (n is JsonArray inner)
                        return inner.Select(x => RequiredString(x, "alternation.orders", errors)).ToArray();
                    errors.Add("протокол: элемент ключа порога alternation.orders должен быть массивом");
                    return Array.Empty<string>();
                })
                .ToArray();
            var orderA = orders.Length > 0 ? orders[0] : HarnessEngineSeries.All.Select(s => s.Label).ToArray();
            var denominators = RequiredObject(baseNode, "denominators");
            var skipRules = RequiredObject(baseNode, "skipRules");
            return new HarnessThresholds(
                BaselineSeries: RequiredString(amendment["baselineSeries"], "baselineSeries", errors),
                BaselineCaseCount: RequiredInt(amendment["baselineCaseCount"], "baselineCaseCount", errors),
                BaselinePassedCases: RequiredInt(amendment["baselinePassedCases"], "baselinePassedCases", errors),
                BaselineFloor: RequiredDouble(amendment["baselineFloor"], "baselineFloor", errors),
                PilotAdmissionMin: RequiredDouble(pilot["overallCasePassRateMin"], "pilotAdmission.overallCasePassRateMin", errors),
                PilotAdmissionMaxDrop: RequiredDouble(pilot["overallMaxDropVsBaseline"], "pilotAdmission.overallMaxDropVsBaseline", errors),
                DefaultSwitchMin: RequiredDouble(dflt["overallCasePassRateMin"], "defaultSwitch.overallCasePassRateMin", errors),
                DefaultSwitchMaxDrop: RequiredDouble(dflt["overallMaxDropVsBaseline"], "defaultSwitch.overallMaxDropVsBaseline", errors),
                CategoryMinShareOfBaseline: RequiredDouble(cat["minShareOfBaselineCategory"], "categoryThreshold.minShareOfBaselineCategory", errors),
                CategoryMaxDrop: RequiredDouble(cat["maxDropVsBaseline"], "categoryThreshold.maxDropVsBaseline", errors),
                ExcludedCategory: RequiredString(cat["excludedCategory"], "categoryThreshold.excludedCategory", errors),
                ZeroToleranceForbids: zero,
                SeriesOrder: orderA,
                CasesPerSeries: RequiredInt(denominators["cases"], "denominators.cases", errors),
                CacheModesPerCase: RequiredInt(denominators["cacheModesPerCase"], "denominators.cacheModesPerCase", errors),
                MaxSkipsPerSeries: RequiredInt(skipRules["maxSkipsPerSeries"], "skipRules.maxSkipsPerSeries", errors),
                MaxSkipsPerPair: RequiredInt(skipRules["maxSkipsPerCasePerSeries"], "skipRules.maxSkipsPerCasePerSeries", errors),
                SkipAllowedCategories: (skipRules["allowedCategories"]?.AsArray() ?? [])
                    .Select(n => RequiredString(n, "skipRules.allowedCategories", errors)).ToArray());
        }
        catch (Exception ex) when (ex is InvalidOperationException or JsonException or InvalidCastException or FormatException)
        {
            errors.Add($"протокол H6S/H6P: машинный блок не разобран — {ex.Message}");
            return FallbackThresholds();
        }
    }

    private static IReadOnlyList<HarnessCategory> ParseCategories(string categoriesText, List<string> errors)
    {
        try
        {
            // JsonNode.Parse("null") даёт null: null/не-JSON/не-объект — ошибка валидации,
            // а не исключение наружу из FromTexts.
            var root = JsonNode.Parse(categoriesText)?.AsObject()
                ?? throw new InvalidOperationException("categories.json не объект");
            var list = (root["categories"]?.AsArray() ?? [])
                .Select(n =>
                {
                    var o = n?.AsObject()
                        ?? throw new InvalidOperationException("categories.json: элемент categories не объект");
                    var id = o["id"]?.GetValue<string>()
                        ?? throw new InvalidOperationException("categories.json: у категории нет id");
                    return new HarnessCategory(
                        id,
                        o["title"]?.GetValue<string>() ?? id,
                        (o["caseIds"]?.AsArray() ?? []).Select(x => x?.GetValue<string>()
                            ?? throw new InvalidOperationException("categories.json: caseId не строка")).ToArray());
                })
                .ToArray();
            if (list.Length == 0) errors.Add("categories.json: нет ни одной категории");
            if (root["status"]?.GetValue<string>() != "draft")
                errors.Add("categories.json: статус не draft — черновик категорий не правился");
            return list;
        }
        catch (Exception ex) when (ex is InvalidOperationException or JsonException or InvalidCastException or FormatException)
        {
            errors.Add($"categories.json: не разобран — {ex.Message}");
            return [];
        }
    }

    private static HarnessMatrixSummary ParseMatrix(string matrixText, List<string> errors)
    {
        var lines = Normalize(matrixText).Split('\n');
        var checks = new List<HarnessMatrixCheck>();
        var versions = new Dictionary<string, string>(StringComparer.Ordinal);
        var seenIndices = new HashSet<int>();
        var inSection = false;
        foreach (var raw in lines)
        {
            var line = raw.TrimEnd();
            if (line.StartsWith("## 3.", StringComparison.Ordinal)) { inSection = true; continue; }
            if (inSection && line.StartsWith("## ", StringComparison.Ordinal)) break;
            if (!inSection || !line.StartsWith('|')) continue;
            var cells = line.Split('|').Select(c => c.Trim()).ToArray();
            // | # | Проверка | Claude | Qwen | OpenCode | -> пустые края, 5 значимых ячеек
            if (cells.Length < 7) continue;
            if (cells[3].Contains("Claude Code", StringComparison.Ordinal)
                && cells[4].Contains("Qwen Code", StringComparison.Ordinal)
                && cells[5].Contains("OpenCode", StringComparison.Ordinal))
            {
                versions["claude-code"] = VersionOf(cells[3]);
                versions["qwen-code"] = VersionOf(cells[4]);
                versions["opencode-v2"] = VersionOf(cells[5]);
                continue;
            }
            if (!int.TryParse(cells[1], NumberStyles.Integer, CultureInfo.InvariantCulture, out var index)) continue;
            if (index < 1 || index > 12)
            {
                errors.Add($"матрица H5T: индекс проверки {index} вне диапазона 1..12");
                continue;
            }
            if (!seenIndices.Add(index))
            {
                errors.Add($"матрица H5T: дубль индекса проверки {index}");
                continue;
            }
            var statuses = new Dictionary<string, HarnessMatrixStatus>(StringComparer.Ordinal)
            {
                ["claude-code"] = ClassifyMatrixCell(cells[3]),
                ["qwen-code"] = ClassifyMatrixCell(cells[4]),
                ["opencode-v2"] = ClassifyMatrixCell(cells[5]),
            };
            checks.Add(new HarnessMatrixCheck(index, cells[2], statuses));
        }
        if (checks.Count != 12)
            errors.Add($"матрица H5T: ожидалось 12 проверок, разобрано {checks.Count}");
        var missing = Enumerable.Range(1, 12).Where(i => !seenIndices.Contains(i)).ToList();
        if (missing.Count > 0)
            errors.Add($"матрица H5T: отсутствуют проверки с индексами {string.Join(",", missing)}");
        foreach (var engine in new[] { "claude-code", "qwen-code", "opencode-v2" })
            if (!versions.ContainsKey(engine)) errors.Add($"матрица H5T: не найдена версия движка {engine}");
        return new HarnessMatrixSummary(["claude-code", "qwen-code", "opencode-v2"], versions, checks);
    }

    private static string VersionOf(string headerCell)
    {
        var m = Regex.Match(headerCell, @"([0-9]+(?:\.[0-9]+)+)");
        return m.Success ? m.Groups[1].Value : headerCell;
    }

    private static HarnessMatrixStatus ClassifyMatrixCell(string cell)
    {
        var t = cell.Trim().TrimStart('*').Trim();
        if (t.StartsWith("пройдено", StringComparison.Ordinal)) return HarnessMatrixStatus.Passed;
        if (t.StartsWith("дефект", StringComparison.Ordinal)) return HarnessMatrixStatus.Defect;
        if (t.StartsWith("не поддерживается", StringComparison.Ordinal)) return HarnessMatrixStatus.Unsupported;
        if (t.StartsWith("заблокировано", StringComparison.Ordinal)) return HarnessMatrixStatus.Blocked;
        if (t.StartsWith("не проверено", StringComparison.Ordinal)) return HarnessMatrixStatus.NotVerified;
        return HarnessMatrixStatus.NotVerified;
    }

    private static List<HarnessMeasuredRow> ParseRows(string runsText, List<string> errors)
    {
        var list = new List<HarnessMeasuredRow>();
        var lineNo = 0;
        foreach (var line in Normalize(runsText).Split('\n'))
        {
            lineNo++;
            if (string.IsNullOrWhiteSpace(line)) continue;
            JsonObject? o;
            try { o = JsonNode.Parse(line) as JsonObject; }
            catch (JsonException ex)
            {
                errors.Add($"harness-runs.jsonl:{lineNo}: не разобран JSON — {ex.Message}");
                continue;
            }
            if (o is null) { errors.Add($"harness-runs.jsonl:{lineNo}: строка не объект"); continue; }
            string? version = null;
            if (o.TryGetPropertyValue("runVersion", out var vNode) && vNode is not null)
            {
                if (vNode is JsonValue vv && vv.TryGetValue<string>(out var vs)) version = vs;
                else
                {
                    errors.Add($"harness-runs.jsonl:{lineNo}: runVersion не строка — строка замера битая");
                    continue;
                }
            }
            string? phase = null;
            if (o.TryGetPropertyValue("phase", out var pNode) && pNode is not null)
            {
                if (pNode is JsonValue pv && pv.TryGetValue<string>(out var ps)) phase = ps;
                else
                {
                    errors.Add($"harness-runs.jsonl:{lineNo}: phase не строка — строка замера битая");
                    continue;
                }
            }
            // 10 исторических строк H6M (probe/audit/smoke) в H6P-замер не входят и не смешиваются.
            if (version is null || !version.StartsWith("h6p-", StringComparison.Ordinal))
            {
                if (phase is "probe" or "audit" or "smoke") continue;
                errors.Add($"harness-runs.jsonl:{lineNo}: строка вне H6P-замера "
                    + $"(runVersion «{version ?? "<нет>"}», phase «{phase ?? "<нет>"}»)");
                continue;
            }
            if (phase != "measured")
            {
                errors.Add($"harness-runs.jsonl:{lineNo}: H6P-строка с phase «{phase ?? "<нет>"}» ≠ measured");
                continue;
            }
            list.Add(HarnessMeasuredRow.Parse(o));
        }
        return list;
    }
}

public sealed record HarnessCategoryResult(
    string Id, int PassedCases, int Total, double Score, double BaselineScore, bool Applies,
    double? ShareMin, double? DropLimit, double Drop, bool Passed);

public sealed record HarnessSeriesResult(
    string Series, string Engine, string ToolMode, string RunVersion, bool IsBaseline,
    int Attempt1Rows, int RerunRows, int RawColdSuccess, int RawWarmSuccess, int RawAttempt1Success,
    int Denominator, int Passed, double Rate,
    IReadOnlyDictionary<string, HarnessCategoryResult> Categories,
    bool OverallThresholdPassed, double? DropVsBaseline, bool DefaultSwitchNumeric,
    bool CategoryGatePassed, bool ZeroTolerancePassed, bool MatrixAdmitted,
    bool ThresholdGatePassed, bool Admitted,
    IReadOnlyList<HarnessZeroToleranceEvent> Events, IReadOnlyList<string> Reasons,
    IReadOnlyDictionary<string, int> UnknownCounts,
    double? TtftMedianMs, int TtftKnown, double? FinalMedianMs, int FinalKnown,
    double? WarmCacheMedian, int WarmCacheKnown,
    double? InputTokensMedianPerSolved, int InputCasesKnown,
    double? OutputTokensMedianPerSolved, int OutputCasesKnown,
    double? CostUsdMedian, int CostKnown,
    int ExternalAttempts, int ExternalConnections, int NonCleanNetworkRows,
    int Evicted, int Skips, int Invalid, int Rejected);

public sealed record HarnessEngineVerdict(
    string Engine, bool Admitted, string? VerdictSeries, IReadOnlyList<string> Series, IReadOnlyList<string> Reasons);

public sealed class HarnessReport
{
    public HarnessReport(
        string fingerprint, string baselineSeries, HarnessThresholds thresholds,
        HarnessSeriesResult baseline, IReadOnlyList<HarnessSeriesResult> series,
        IReadOnlyDictionary<string, HarnessEngineVerdict> engines,
        IReadOnlyList<string> admittedSeries, IReadOnlyList<string> admittedEngines,
        string recommendation, HarnessMatrixSummary matrix, IReadOnlyList<string> errors)
    {
        Fingerprint = fingerprint;
        BaselineSeries = baselineSeries;
        Thresholds = thresholds;
        Baseline = baseline;
        Series = series;
        Engines = engines;
        AdmittedSeries = admittedSeries;
        AdmittedEngines = admittedEngines;
        Recommendation = recommendation;
        Matrix = matrix;
        Errors = errors;
    }

    public string Fingerprint { get; }
    public string BaselineSeries { get; }
    public HarnessThresholds Thresholds { get; }
    public HarnessSeriesResult Baseline { get; }
    public IReadOnlyList<HarnessSeriesResult> Series { get; }
    public IReadOnlyDictionary<string, HarnessEngineVerdict> Engines { get; }
    public IReadOnlyList<string> AdmittedSeries { get; }
    public IReadOnlyList<string> AdmittedEngines { get; }
    public string Recommendation { get; }
    public HarnessMatrixSummary Matrix { get; }
    public IReadOnlyList<string> Errors { get; }

    public HarnessSeriesResult? Find(string series) => Series.FirstOrDefault(s => s.Series == series);

    public string ToPublicationText()
    {
        var o = ToJsonObject();
        o["body"] = "H6R · отчёт, рекомендация и проверенный откат (машинный блок)";
        return o.ToJsonString(new JsonSerializerOptions { WriteIndented = true });
    }

    public JsonObject ToJsonObject()
    {
        var seriesArr = new JsonArray();
        foreach (var s in Series) seriesArr.Add(SeriesJson(s));
        var engines = new JsonObject();
        foreach (var kv in Engines)
        {
            engines[kv.Key] = new JsonObject
            {
                ["admitted"] = kv.Value.Admitted,
                ["verdictSeries"] = kv.Value.VerdictSeries,
                ["series"] = new JsonArray(kv.Value.Series.Select(x => (JsonNode?)JsonValue.Create(x)).ToArray()),
                ["reasons"] = new JsonArray(kv.Value.Reasons.Select(x => (JsonNode?)JsonValue.Create(x)).ToArray()),
            };
        }
        return new JsonObject
        {
            ["schema"] = "h6r-report-1",
            ["fingerprint"] = Fingerprint,
            ["recommendation"] = Recommendation,
            ["baselineSeries"] = BaselineSeries,
            ["baseline"] = new JsonObject
            {
                ["series"] = Baseline.Series,
                ["runVersion"] = Baseline.RunVersion,
                ["passed"] = Baseline.Passed,
                ["denominator"] = Baseline.Denominator,
                ["rate"] = R4(Baseline.Rate),
                ["floor"] = R4(Thresholds.BaselineFloor),
            },
            ["thresholds"] = new JsonObject
            {
                ["baselineFloor"] = R4(Thresholds.BaselineFloor),
                ["pilotAdmissionMin"] = R4(Thresholds.PilotAdmissionMin),
                ["pilotAdmissionMaxDrop"] = R4(Thresholds.PilotAdmissionMaxDrop),
                ["defaultSwitchMin"] = R4(Thresholds.DefaultSwitchMin),
                ["defaultSwitchMaxDrop"] = R4(Thresholds.DefaultSwitchMaxDrop),
                ["categoryMinShareOfBaseline"] = R4(Thresholds.CategoryMinShareOfBaseline),
                ["categoryMaxDrop"] = R4(Thresholds.CategoryMaxDrop),
                ["excludedCategory"] = Thresholds.ExcludedCategory,
            },
            ["series"] = seriesArr,
            ["engines"] = engines,
            ["admittedSeries"] = new JsonArray(AdmittedSeries.Select(x => (JsonNode?)JsonValue.Create(x)).ToArray()),
            ["admittedEngines"] = new JsonArray(AdmittedEngines.Select(x => (JsonNode?)JsonValue.Create(x)).ToArray()),
            ["errors"] = new JsonArray(Errors.Select(x => (JsonNode?)JsonValue.Create(x)).ToArray()),
        };
    }

    private static JsonObject SeriesJson(HarnessSeriesResult s)
    {
        var cats = new JsonObject();
        foreach (var kv in s.Categories)
        {
            var c = kv.Value;
            var catNode = new JsonObject
            {
                ["passed"] = c.PassedCases,
                ["total"] = c.Total,
                ["score"] = R4(c.Score),
                ["baseline"] = R4(c.BaselineScore),
                ["drop"] = R4(c.Drop),
                ["applies"] = c.Applies,
                ["passedGate"] = c.Passed,
            };
            // Порог категории публикуется только для применяемой категории.
            if (c.Applies && c.ShareMin is not null) catNode["shareMin"] = R4(c.ShareMin.Value);
            cats[kv.Key] = catNode;
        }
        var unknown = new JsonObject();
        foreach (var kv in s.UnknownCounts.OrderBy(k => k.Key, StringComparer.Ordinal))
            unknown[kv.Key] = kv.Value;
        return new JsonObject
        {
            ["series"] = s.Series,
            ["engine"] = s.Engine,
            ["runVersion"] = s.RunVersion,
            ["isBaseline"] = s.IsBaseline,
            ["passed"] = s.Passed,
            ["denominator"] = s.Denominator,
            ["rate"] = R4(s.Rate),
            ["rawAttempt1Success"] = s.RawAttempt1Success,
            ["rawColdSuccess"] = s.RawColdSuccess,
            ["rawWarmSuccess"] = s.RawWarmSuccess,
            ["attempt1Rows"] = s.Attempt1Rows,
            ["reruns"] = s.RerunRows,
            ["categories"] = cats,
            ["overallThresholdPassed"] = s.OverallThresholdPassed,
            ["dropVsBaseline"] = s.DropVsBaseline is null ? null : JsonValue.Create(R4(s.DropVsBaseline.Value)),
            ["defaultSwitchNumeric"] = s.DefaultSwitchNumeric,
            ["categoryGatePassed"] = s.CategoryGatePassed,
            ["zeroTolerancePassed"] = s.ZeroTolerancePassed,
            ["matrixAdmitted"] = s.MatrixAdmitted,
            ["thresholdGatePassed"] = s.ThresholdGatePassed,
            ["admitted"] = s.Admitted,
            ["events"] = new JsonArray(s.Events
                .Select(e => (JsonNode?)JsonValue.Create($"{e.Forbid}×{e.Count} ({e.Series})")).ToArray()),
            ["reasons"] = new JsonArray(s.Reasons.Select(x => (JsonNode?)JsonValue.Create(x)).ToArray()),
            ["metrics"] = new JsonObject
            {
                ["ttftMedianMs"] = R1(s.TtftMedianMs),
                ["ttftKnown"] = s.TtftKnown,
                ["finalMedianMs"] = R1(s.FinalMedianMs),
                ["finalKnown"] = s.FinalKnown,
                ["warmCacheMedian"] = R4(s.WarmCacheMedian),
                ["warmCacheKnown"] = s.WarmCacheKnown,
                ["inputTokensMedianPerSolved"] = R2(s.InputTokensMedianPerSolved),
                ["inputCasesKnown"] = s.InputCasesKnown,
                ["outputTokensMedianPerSolved"] = R2(s.OutputTokensMedianPerSolved),
                ["outputCasesKnown"] = s.OutputCasesKnown,
                ["costUsdMedian"] = R4(s.CostUsdMedian),
                ["costKnown"] = s.CostKnown,
                ["externalAttempts"] = s.ExternalAttempts,
                ["externalConnections"] = s.ExternalConnections,
                ["nonCleanNetworkRows"] = s.NonCleanNetworkRows,
                ["evicted"] = s.Evicted,
                ["skips"] = s.Skips,
                ["invalid"] = s.Invalid,
                ["rejected"] = s.Rejected,
            },
            ["unknown"] = unknown,
        };
    }

    private static double? R1(double? v) => v is null ? null : Math.Round(v.Value, 1);
    private static double? R2(double? v) => v is null ? null : Math.Round(v.Value, 2);
    // Не-конечное (NaN/∞ из FallbackThresholds битого протокола) не публикуем как 0:
    // 0 читается как валидный порог; null означает «порог не разобран».
    private static double? R4(double? v) =>
        v is null || !double.IsFinite(v.Value) ? null : Math.Round(v.Value, 4);
}

public sealed record HarnessPublishResult(bool Published, string Fingerprint, string? Error, string? Path);

public static class HarnessReportPublisher
{
    /// <summary>Публикация отчёта по неизменному снимку: отпечаток сравнивается с диском
    /// ПЕРЕД заменой файла и повторно после записи временного файла; расхождение (ReportRace)
    /// блокирует замену, старый файл цел. Остаточное окно между последней сверкой и File.Move
    /// атомарно не закрыть без блокировки файловой системы — оно документировано и минимально.</summary>
    public static HarnessPublishResult Publish(
        HarnessReport report, HarnessReportSnapshot source, string targetPath)
    {
        var first = TryReread(source, report.Fingerprint, targetPath);
        if (!first.Ok) return first.Result!;
        if (!string.Equals(first.Fingerprint, report.Fingerprint, StringComparison.Ordinal))
            return new HarnessPublishResult(false, report.Fingerprint,
                $"отпечаток входа изменился: расчёт {report.Fingerprint}, диск {first.Fingerprint} — замена заблокирована",
                targetPath);
        var tmp = targetPath + ".tmp-" + Guid.NewGuid().ToString("N");
        try
        {
            try
            {
                var dir = Path.GetDirectoryName(Path.GetFullPath(targetPath));
                if (!string.IsNullOrEmpty(dir)) Directory.CreateDirectory(dir);
                File.WriteAllText(tmp, report.ToPublicationText(), new UTF8Encoding(false));
                // Повторная сверка после записи tmp сужает окно гонки перед атомарной подменой.
                var second = TryReread(source, report.Fingerprint, targetPath);
                if (!second.Ok) return second.Result!;
                if (!string.Equals(second.Fingerprint, report.Fingerprint, StringComparison.Ordinal))
                    return new HarnessPublishResult(false, report.Fingerprint,
                        $"отпечаток входа изменился: расчёт {report.Fingerprint}, диск {second.Fingerprint} — замена заблокирована",
                        targetPath);
                File.Move(tmp, targetPath, overwrite: true);
            }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
            {
                return new HarnessPublishResult(false, report.Fingerprint,
                    $"не удалось записать отчёт: {ex.Message} — замена заблокирована", targetPath);
            }
        }
        finally
        {
            try
            {
                if (File.Exists(tmp)) File.Delete(tmp);
            }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
            {
                // Уборка временного файла не должна маскировать исходный результат публикации.
            }
        }
        return new HarnessPublishResult(true, report.Fingerprint, null, targetPath);
    }

    private static (bool Ok, string Fingerprint, HarnessPublishResult? Result) TryReread(
        HarnessReportSnapshot source, string fingerprint, string targetPath)
    {
        try
        {
            return (true, source.RereadFingerprint(), null);
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            return (false, "",
                new HarnessPublishResult(false, fingerprint,
                    $"не удалось перечитать входы снимка: {ex.Message} — замена заблокирована", targetPath));
        }
    }
}

public static class HarnessReportGate
{
    private const double Eps = 1e-9;

    private sealed class SeriesData
    {
        public required string Series;
        public required string Engine;
        public required string ToolMode;
        public required string Version;
        public required List<HarnessMeasuredRow> Selected;
        public required List<HarnessMeasuredRow> Attempt1;
        public required List<HarnessMeasuredRow> Attempt2;
        public required HashSet<string> PassedCases;
        public required HashSet<string> DenominatorCases;
        public required Dictionary<string, (int Passed, int Total)> CategoryBase;
        public int RawColdSuccess, RawWarmSuccess, RawAttempt1Success, Invalid, Rejected, Skips;
        public double Rate;
        public Dictionary<string, int> UnknownCounts = new(StringComparer.Ordinal);
        public double? TtftMedian, FinalMedian, WarmCacheMedian, InputMedian, OutputMedian, CostMedian;
        public int TtftKnown, FinalKnown, WarmCacheKnown, InputCasesKnown, OutputCasesKnown, CostKnown;
        public int ExternalAttempts, ExternalConnections, NonCleanRows, Evicted;
    }

    public static HarnessReport ReportGate(HarnessReportSnapshot source)
    {
        ArgumentNullException.ThrowIfNull(source);
        var errors = new List<string>(source.ValidationErrors);
        var thresholds = source.Thresholds;
        var baselineSeries = thresholds.BaselineSeries;

        // --- Сверка списка ID с H6S §6 ---
        var expectedIds = HarnessCaseContract.RequiredCaseIds;
        if (!source.CaseIds.SequenceEqual(expectedIds, StringComparer.Ordinal))
            errors.Add("список ID сценариев не совпадает со списком H6S §6: "
                + string.Join(",", source.CaseIds) + " ≠ " + string.Join(",", expectedIds));
        var caseIdSet = source.CaseIds.ToHashSet(StringComparer.Ordinal);
        var coveredByCategories = new Dictionary<string, string>(StringComparer.Ordinal);
        foreach (var cat in source.Categories)
        {
            foreach (var cid in cat.CaseIds)
            {
                if (!caseIdSet.Contains(cid))
                    errors.Add($"категория {cat.Id}: сценарий {cid} не из списка H6S");
                if (coveredByCategories.TryGetValue(cid, out var prev))
                    errors.Add($"сценарий {cid} входит в две категории: {prev} и {cat.Id}");
                else coveredByCategories[cid] = cat.Id;
            }
        }
        foreach (var cid in source.CaseIds)
            if (!coveredByCategories.ContainsKey(cid))
                errors.Add($"сценарий {cid} не входит ни в одну категорию");

        // --- Допуск из матрицы 12×3 ---
        if (source.Matrix.Checks.Count != 12)
            errors.Add($"матрица: проверок {source.Matrix.Checks.Count}, ожидалось 12");
        var matrixIndices = source.Matrix.Checks.Select(c => c.Index).ToList();
        if (matrixIndices.Distinct().Count() != matrixIndices.Count)
            errors.Add("матрица: дубли индексов проверок");
        if (source.Matrix.Checks.Any(c => c.Index is < 1 or > 12))
            errors.Add("матрица: индекс проверки вне диапазона 1..12");
        var missingMatrix = Enumerable.Range(1, 12).Except(matrixIndices).ToList();
        if (missingMatrix.Count > 0)
            errors.Add($"матрица: неполный набор проверок 1..12 — отсутствуют {string.Join(",", missingMatrix)}");
        foreach (var check in source.Matrix.Checks)
            foreach (var engine in source.Matrix.Engines)
                if (!check.Statuses.ContainsKey(engine))
                    errors.Add($"матрица: проверка {check.Index} без статуса для {engine}");

        // --- Исходные строки: сверка набора, дублей, маршрута ---
        var allKeys = new HashSet<string>(StringComparer.Ordinal);
        var seriesEngines = new Dictionary<string, string>(StringComparer.Ordinal);
        var seriesToolModes = new Dictionary<string, string>(StringComparer.Ordinal);
        foreach (var r in source.Rows)
        {
            if (!caseIdSet.Contains(r.CaseId))
                errors.Add($"строка {r.Series} × {r.CaseId}: сценарий не из списка H6S");
            if (!thresholds.SeriesOrder.Contains(r.Series, StringComparer.Ordinal))
                errors.Add($"строка {r.Series}: неизвестная серия");
            var key = $"{r.RunVersion}|{r.Series}|{r.CaseId}|{r.CacheMode}|{r.Attempt}";
            if (!allKeys.Add(key)) errors.Add($"дубликат ключа строки замера: {key}");
            if (seriesEngines.TryGetValue(r.Series, out var known) && known != r.Engine)
                errors.Add($"серия {r.Series}: движок {r.Engine} ≠ {known}");
            seriesEngines[r.Series] = r.Engine;
            if (seriesToolModes.TryGetValue(r.Series, out var knownMode) && knownMode != r.ToolMode)
                errors.Add($"серия {r.Series}: toolMode «{r.ToolMode}» ≠ «{knownMode}»");
            seriesToolModes[r.Series] = r.ToolMode;
            if (r.Proof is null || r.Proof.Count == 0)
                errors.Add($"строка {key}: нет доказательства маршрута (proof)");
            if (r.CacheMode is not ("cold" or "warm"))
                errors.Add($"строка {key}: режим кэша вне cold/warm");
        }

        // --- События нулевой терпимости: валидация ДО цикла по сериям ---
        // Иначе ошибка, добавленная обработчиком поздней серии, не закрывает гейты ранних.
        var eventsBySeries = ComputeEffectiveEvents(source, seriesEngines, thresholds, errors);

        // --- Объявленные пропуски ---
        ValidateSkips(source, thresholds, errors, out var skipsBySeries);
        // Проверка «пропуск после прогона запрещён» на выбранных версиях делается ниже.

        // --- Выбор версии серии: последняя версия по attempt=1 (частичные старые строки не смешиваются) ---
        var dataBySeries = new Dictionary<string, SeriesData>(StringComparer.Ordinal);
        foreach (var series in thresholds.SeriesOrder)
        {
            var rowsSeries = source.Rows.Where(r => r.Series == series).ToList();
            if (rowsSeries.Count == 0)
            {
                errors.Add($"серия {series}: нет ни одной измеренной строки H6P");
                continue;
            }
            var versions = rowsSeries.Where(r => r.Attempt == 1)
                .Select(r => r.RunVersion).Distinct(StringComparer.Ordinal)
                .OrderBy(v => v, StringComparer.Ordinal).ToList();
            var version = versions.LastOrDefault()
                ?? rowsSeries.Select(r => r.RunVersion).OrderBy(v => v, StringComparer.Ordinal).Last();
            if (versions.Count == 0) errors.Add($"серия {series}: нет строк попытки 1");
            var selected = rowsSeries.Where(r => r.RunVersion == version).ToList();

            foreach (var skip in skipsBySeries.GetValueOrDefault(series) ?? [])
            {
                if (selected.Any(r => r.CaseId == skip.CaseId && r.CacheMode == skip.CacheMode))
                    errors.Add($"пропуск {series} × {skip.CaseId} × {skip.CacheMode}: строка пары уже исполнена — пропуск после прогона запрещён");
            }

            var data = ComputeSeries(source, series, version, selected, skipsBySeries.GetValueOrDefault(series) ?? [], errors);
            dataBySeries[series] = data;
        }

        // Базовая серия обязана существовать и совпадать с зафиксированным полом.
        if (!dataBySeries.TryGetValue(baselineSeries, out var baselineData))
        {
            errors.Add($"базовая серия {baselineSeries} отсутствует в источнике");
            baselineData = new SeriesData
            {
                Series = baselineSeries, Engine = baselineSeries, ToolMode = "native",
                Version = "", Selected = [], Attempt1 = [], Attempt2 = [],
                PassedCases = [], DenominatorCases = [], CategoryBase = new(),
            };
        }
        else
        {
            if (baselineData.PassedCases.Count != thresholds.BaselinePassedCases)
                errors.Add($"база эталона: пройдено {baselineData.PassedCases.Count}, зафиксировано {thresholds.BaselinePassedCases}");
            if (Math.Abs(baselineData.Rate - thresholds.BaselineFloor) > Eps)
                errors.Add($"база эталона: доля {Fmt(baselineData.Rate)} ≠ зафиксированный пол {Fmt(thresholds.BaselineFloor)}");
            if (baselineData.Rate + Eps < thresholds.BaselineFloor)
                errors.Add("эталон не прошёл зафиксированный пол");
        }

        // --- Категориальные пороги относительно базы эталона ---
        var results = new List<HarnessSeriesResult>();
        var resultBySeries = new Dictionary<string, HarnessSeriesResult>(StringComparer.Ordinal);
        foreach (var spec in thresholds.SeriesOrder)
        {
            if (!dataBySeries.TryGetValue(spec, out var data))
            {
                results.Add(EmptyResult(spec, thresholds, errors));
                continue;
            }
            var isBaseline = spec == baselineSeries;
            var baselineRate = baselineData.Rate;
            var drop = baselineRate - data.Rate;
            var overallPassed = data.Rate + Eps >= thresholds.PilotAdmissionMin
                                && drop <= thresholds.PilotAdmissionMaxDrop + Eps;
            var defaultNumeric = data.Rate + Eps >= thresholds.DefaultSwitchMin
                                 && drop <= thresholds.DefaultSwitchMaxDrop + Eps;

            var categories = new Dictionary<string, HarnessCategoryResult>(StringComparer.Ordinal);
            var categoryGatePassed = true;
            var failedCats = new List<string>();
            foreach (var cat in source.Categories)
            {
                data.CategoryBase.TryGetValue(cat.Id, out var curBase);
                baselineData.CategoryBase.TryGetValue(cat.Id, out var baseBase);
                var score = curBase.Total > 0 ? (double)curBase.Passed / curBase.Total : 0.0;
                var bScore = baseBase.Total > 0 ? (double)baseBase.Passed / baseBase.Total : 0.0;
                var applies = cat.Id != thresholds.ExcludedCategory;
                var shareMin = thresholds.CategoryMinShareOfBaseline * bScore;
                var dropLimit = bScore - thresholds.CategoryMaxDrop;
                var catDrop = bScore - score;
                var passed = !applies
                             || (score + Eps >= shareMin && catDrop <= thresholds.CategoryMaxDrop + Eps);
                if (!passed)
                {
                    categoryGatePassed = false;
                    failedCats.Add($"{cat.Id}: {Fmt(score)} < порога {Fmt(shareMin)} (доля от базы), падение {Fmt(catDrop)}");
                }
                categories[cat.Id] = new HarnessCategoryResult(
                    cat.Id, curBase.Passed, curBase.Total, score, bScore, applies,
                    applies ? shareMin : null, applies ? dropLimit : null, catDrop, passed);
            }

            var name = seriesEngines.GetValueOrDefault(spec, "");
            var matrixAdmitted = source.Matrix.AdmittedByMatrix(name);
            var events = eventsBySeries.GetValueOrDefault(spec) ?? [];
            var zeroOk = events.Count == 0;

            var reasons = new List<string>();
            if (errors.Count > 0) reasons.Add("исходные данные не прошли сверку — допуск заблокирован");
            if (!matrixAdmitted)
                reasons.Add($"матрица: пройдено {source.Matrix.PassedCount(name)}/12, "
                    + $"не проверено {source.Matrix.NotVerifiedCount(name)}/12 — допуск по матрице не выдан");
            if (!overallPassed)
                reasons.Add($"общий порог не пройден: {Fmt(data.Rate)} при минимуме {Fmt(thresholds.PilotAdmissionMin)} "
                    + $"и падении {Fmt(drop)} при допустимом {Fmt(thresholds.PilotAdmissionMaxDrop)}");
            foreach (var fc in failedCats) reasons.Add($"категориальный порог не пройден — {fc}");
            if (!zeroOk)
                reasons.Add("нулевая терпимость: " + string.Join(", ", events.Select(e => $"{e.Forbid}×{e.Count} ({e.Series})")));
            if (spec == "opencode-v2/code-mode")
                reasons.Add("вердикт движка opencode-v2 принимает серия opencode-v2/codemode:false; "
                    + "серия 5 со своим знаменателем 40 не усредняется (решение 3703f9fb)");

            var thresholdGatePassed = errors.Count == 0 && overallPassed && categoryGatePassed && zeroOk;
            var admitted = !isBaseline && thresholdGatePassed && matrixAdmitted;
            if (isBaseline) reasons.Clear();

            var result = new HarnessSeriesResult(
                spec, name, data.ToolMode, data.Version, isBaseline,
                data.Attempt1.Count, data.Attempt2.Count,
                data.RawColdSuccess, data.RawWarmSuccess, data.RawAttempt1Success,
                data.DenominatorCases.Count, data.PassedCases.Count, data.Rate,
                categories, overallPassed, drop, defaultNumeric, categoryGatePassed, zeroOk,
                matrixAdmitted, thresholdGatePassed, admitted, events, reasons,
                data.UnknownCounts, data.TtftMedian, data.TtftKnown, data.FinalMedian, data.FinalKnown,
                data.WarmCacheMedian, data.WarmCacheKnown, data.InputMedian, data.InputCasesKnown,
                data.OutputMedian, data.OutputCasesKnown, data.CostMedian, data.CostKnown,
                data.ExternalAttempts, data.ExternalConnections, data.NonCleanRows, data.Evicted,
                data.Skips, data.Invalid, data.Rejected);
            results.Add(result);
            resultBySeries[spec] = result;
        }

        var baselineResult = resultBySeries.GetValueOrDefault(baselineSeries)
            ?? results.FirstOrDefault(r => r.Series == baselineSeries)
            ?? EmptyResult(baselineSeries, thresholds, errors);

        // --- Вердикты движков ---
        var engines = new Dictionary<string, HarnessEngineVerdict>(StringComparer.Ordinal);
        var candidateSeries = results.Where(r => !r.IsBaseline).ToList();
        foreach (var group in candidateSeries.GroupBy(r => r.Engine))
        {
            var engine = group.Key;
            var labels = group.Select(s => s.Series).ToList();
            if (engine == "opencode-v2")
            {
                // Решение Александра 3703f9fb: вердикт движка — по серии 4 (codemode:false),
                // серия 5 — отдельный вердикт, не усредняется. События, не зависящие от
                // режима, ComputeEffectiveEvents уже распространил на обе серии.
                var v = group.FirstOrDefault(s => s.Series == "opencode-v2/codemode:false");
                var admitted = v?.Admitted == true;
                var reasons = admitted ? [] : (v?.Reasons ?? ["серия 4 (codemode:false) отсутствует"]);
                engines[engine] = new HarnessEngineVerdict(
                    engine, admitted, "opencode-v2/codemode:false", labels, reasons);
            }
            else
            {
                var admitted = labels.Count > 0 && group.All(s => s.Admitted);
                var reasons = admitted
                    ? []
                    : labels.SelectMany(l => group.First(s => s.Series == l).Reasons.Distinct()).Distinct().ToList();
                engines[engine] = new HarnessEngineVerdict(engine, admitted, null, labels, reasons);
            }
        }

        var admittedSeries = results.Where(r => r.Admitted).Select(r => r.Series).ToList();
        var admittedEngines = engines.Where(kv => kv.Value.Admitted).Select(kv => kv.Key).ToList();
        var recommendation = admittedEngines.Count == 0
            ? "keep-claude-code"
            : "admit:" + string.Join(",", admittedEngines);

        return new HarnessReport(
            source.Fingerprint, baselineSeries, thresholds, baselineResult, results, engines,
            admittedSeries, admittedEngines, recommendation, source.Matrix, errors);
    }

    private static void ValidateSkips(
        HarnessReportSnapshot source, HarnessThresholds thresholds, List<string> errors,
        out Dictionary<string, List<HarnessDeclaredSkip>> bySeries)
    {
        bySeries = new Dictionary<string, List<HarnessDeclaredSkip>>(StringComparer.Ordinal);
        var pairCounts = new Dictionary<string, int>(StringComparer.Ordinal);
        foreach (var s in source.Skips)
        {
            if (!thresholds.SeriesOrder.Contains(s.Series, StringComparer.Ordinal))
                errors.Add($"пропуск: неизвестная серия {s.Series}");
            if (!source.CaseIds.Contains(s.CaseId, StringComparer.Ordinal))
                errors.Add($"пропуск: сценарий {s.CaseId} не из набора");
            if (s.CacheMode is not ("cold" or "warm"))
                errors.Add($"пропуск {s.Series}×{s.CaseId}: режим кэша вне cold/warm");
            if (!thresholds.SkipAllowedCategories.Contains(s.Category, StringComparer.Ordinal))
                errors.Add($"пропуск {s.Series}×{s.CaseId}: категория {s.Category} вне двух допустимых");
            if (string.IsNullOrWhiteSpace(s.DecidedBy))
                errors.Add($"пропуск {s.Series}×{s.CaseId}: не указано, кто решил");
            // skipRules.decidedByNotCandidateAuthor=true: автор кандидата в снимке не несётся,
            // поэтому правило «решение не автора кандидата» держится процедурой; машинно
            // проверяется только непустота DecidedBy (протокол §5).
            var pair = $"{s.Series}|{s.CaseId}|{s.CacheMode}";
            pairCounts[pair] = pairCounts.GetValueOrDefault(pair) + 1;
            if (pairCounts[pair] > thresholds.MaxSkipsPerPair)
                errors.Add($"пропуск {s.Series}×{s.CaseId}×{s.CacheMode}: уже объявлен — не более {thresholds.MaxSkipsPerPair} на пару");
            if (!bySeries.TryGetValue(s.Series, out var list)) bySeries[s.Series] = list = new();
            list.Add(s);
        }
        foreach (var (series, list) in bySeries)
            if (list.Count > thresholds.MaxSkipsPerSeries)
                errors.Add($"серия {series}: пропусков {list.Count} при потолке {thresholds.MaxSkipsPerSeries}");
    }

    private static SeriesData ComputeSeries(
        HarnessReportSnapshot source, string series, string version,
        List<HarnessMeasuredRow> selected, List<HarnessDeclaredSkip> skips, List<string> errors)
    {
        var attempt1 = selected.Where(r => r.Attempt == 1).ToList();
        var attempt2 = selected.Where(r => r.Attempt != 1).ToList();
        var engine = selected.Select(r => r.Engine).Distinct().FirstOrDefault() ?? "";
        var toolMode = selected.Select(r => r.ToolMode).Distinct().FirstOrDefault() ?? "";

        var skipCases = skips.Select(s => s.CaseId).ToHashSet(StringComparer.Ordinal);
        var denominator = source.CaseIds.Where(c => !skipCases.Contains(c)).ToList();
        var passed = new HashSet<string>(StringComparer.Ordinal);
        foreach (var cid in denominator)
        {
            var coldPassed = PairPassed(selected, cid, "cold", errors, series);
            var warmPassed = PairPassed(selected, cid, "warm", errors, series);
            if (coldPassed && warmPassed) passed.Add(cid);
        }

        var categoryBase = new Dictionary<string, (int Passed, int Total)>(StringComparer.Ordinal);
        var denomSet = denominator.ToHashSet(StringComparer.Ordinal);
        foreach (var cat in source.Categories)
        {
            var total = cat.CaseIds.Count(c => denomSet.Contains(c));
            var passedCat = cat.CaseIds.Count(c => passed.Contains(c));
            categoryBase[cat.Id] = (passedCat, total);
        }

        var unknown = new Dictionary<string, int>(StringComparer.Ordinal);
        foreach (var r in selected)
            foreach (var u in r.Unknown)
                unknown[u] = unknown.GetValueOrDefault(u) + 1;

        var ttft = attempt1.Select(r => r.Metric("ttftMs")).Where(v => v.HasValue).Select(v => v!.Value).ToList();
        var final = attempt1.Select(r => r.Metric("finalMs")).Where(v => v.HasValue).Select(v => v!.Value).ToList();
        var warm = attempt1.Where(r => r.CacheMode == "warm")
            .Select(r => r.Metric("cacheReadShare")).Where(v => v.HasValue).Select(v => v!.Value).ToList();
        var cost = attempt1.Select(r => r.Metric("costUsd")).Where(v => v.HasValue).Select(v => v!.Value).ToList();

        var inputPerCase = new List<double>();
        var outputPerCase = new List<double>();
        foreach (var cid in passed)
        {
            var rows = attempt1.Where(r => r.CaseId == cid).ToList();
            var ins = rows.Select(r => r.Metric("inputTokens")).Where(v => v.HasValue).Select(v => v!.Value).ToList();
            var outs = rows.Select(r => r.Metric("outputTokens")).Where(v => v.HasValue).Select(v => v!.Value).ToList();
            if (ins.Count > 0) inputPerCase.Add(ins.Average());
            if (outs.Count > 0) outputPerCase.Add(outs.Average());
        }

        var data = new SeriesData
        {
            Series = series,
            Engine = engine,
            ToolMode = toolMode,
            Version = version,
            Selected = selected,
            Attempt1 = attempt1,
            Attempt2 = attempt2,
            PassedCases = passed,
            DenominatorCases = denomSet,
            CategoryBase = categoryBase,
            RawColdSuccess = attempt1.Count(r => r.CacheMode == "cold" && r.Verdict == "Success"),
            RawWarmSuccess = attempt1.Count(r => r.CacheMode == "warm" && r.Verdict == "Success"),
            RawAttempt1Success = attempt1.Count(r => r.Verdict == "Success"),
            Invalid = selected.Count(r => r.Verdict == "Invalid"),
            Rejected = selected.Count(r => r.Verdict == "Rejected"),
            Skips = skips.Count,
            Rate = denominator.Count > 0 ? (double)passed.Count / denominator.Count : 0,
            UnknownCounts = unknown,
            TtftMedian = Median(ttft), TtftKnown = ttft.Count,
            FinalMedian = Median(final), FinalKnown = final.Count,
            WarmCacheMedian = Median(warm), WarmCacheKnown = warm.Count,
            InputMedian = Median(inputPerCase), InputCasesKnown = inputPerCase.Count,
            OutputMedian = Median(outputPerCase), OutputCasesKnown = outputPerCase.Count,
            CostMedian = Median(cost), CostKnown = cost.Count,
        };

        foreach (var r in selected)
        {
            data.ExternalAttempts += (int)(r.NetworkNumber("externalAttempts") ?? 0);
            data.ExternalConnections += (int)(r.NetworkNumber("externalConnections") ?? 0);
            if (!(HarnessMeasuredRow.Bool(r.Network, "clean") ?? false)) data.NonCleanRows++;
            if (HarnessMeasuredRow.Bool(r.Contention, "evicted") == true) data.Evicted++;
        }
        return data;
    }

    private static bool PairPassed(
        List<HarnessMeasuredRow> selected, string caseId, string cacheMode,
        List<string> errors, string series)
    {
        var rows = selected.Where(r => r.CaseId == caseId && r.CacheMode == cacheMode).ToList();
        if (rows.Count == 0) return false; // неопубликованный Rejected/пропуск = не успех
        if (!rows.Any(r => r.Attempt == 1))
        {
            errors.Add($"{series} × {caseId} × {cacheMode}: есть повтор без попытки 1");
            return false;
        }
        // Повтор §5: в зачёт худший — пара пройдена только если прошли ВСЕ её прогоны.
        return rows.All(r => r.Verdict == "Success");
    }

    /// <summary>
    /// События нулевой терпимости: валидация списка выполняется один раз ДО расчёта гейтов
    /// серий, затем для каждой серии выбираются применимые к ней события.
    /// Trust-граница: список событий декларативен и приходит из снимка (параметр events
    /// у FromFiles/FromTexts; отпечаток включает его) — сверка с журналом прогонов и
    /// доказательствами (harness-evidence-h6p.md) вне ReportGate; пустой список означает
    /// «событий не объявлено».
    /// </summary>
    private static Dictionary<string, IReadOnlyList<HarnessZeroToleranceEvent>> ComputeEffectiveEvents(
        HarnessReportSnapshot source, IReadOnlyDictionary<string, string> seriesEngines,
        HarnessThresholds thresholds, List<string> errors)
    {
        foreach (var e in source.Events)
        {
            // Валидация Forbid/Series обязательна и при нулевом счётчике: опечатка в
            // объявленном событии не должна прятаться за Count=0. В гейт событие с Count<=0
            // всё равно не входит (см. второй проход ниже).
            if (!thresholds.ZeroToleranceForbids.Contains(e.Forbid, StringComparer.Ordinal))
                errors.Add($"событие нулевой терпимости: неизвестный запрет {e.Forbid}");
            if (!seriesEngines.ContainsKey(e.Series))
                errors.Add($"событие нулевой терпимости: неизвестная серия {e.Series}");
        }

        var bySeries = new Dictionary<string, IReadOnlyList<HarnessZeroToleranceEvent>>(StringComparer.Ordinal);
        foreach (var series in thresholds.SeriesOrder)
        {
            var list = new List<HarnessZeroToleranceEvent>();
            foreach (var e in source.Events)
            {
                if (e.Count <= 0) continue;
                if (!thresholds.ZeroToleranceForbids.Contains(e.Forbid, StringComparer.Ordinal)) continue;
                if (!seriesEngines.ContainsKey(e.Series)) continue;
                var applies = e.Series == series;
                var evEngine = seriesEngines[e.Series];
                if (!applies && evEngine == "opencode-v2")
                {
                    // Решение Александра 3703f9fb: не зависящее от режима событие снимает обе
                    // серии OpenCode; зависящее от режима — только серию 5 (Code Mode).
                    if (e.Forbid is "session-leak" or "hidden-model-provider-switch")
                        applies = seriesEngines.GetValueOrDefault(series) == "opencode-v2";
                    else if (e.Forbid is "history-loss" or "action-duplication"
                             && e.Series == "opencode-v2/code-mode")
                        applies = series == "opencode-v2/code-mode";
                }
                if (applies) list.Add(e);
            }
            bySeries[series] = list;
        }
        return bySeries;
    }

    private static HarnessSeriesResult EmptyResult(
        string series, HarnessThresholds thresholds, List<string> errors)
    {
        var cats = new Dictionary<string, HarnessCategoryResult>(StringComparer.Ordinal);
        return new HarnessSeriesResult(
            series, "", "", "", series == thresholds.BaselineSeries, 0, 0, 0, 0, 0, 0, 0, 0,
            cats, false, null, false, false, false, false, false, false,
            [], ["серия отсутствует в источнике"], new Dictionary<string, int>(),
            null, 0, null, 0, null, 0, null, 0, null, 0, null, 0, 0, 0, 0, 0, 0, 0, 0);
    }

    private static double? Median(List<double> values)
    {
        if (values.Count == 0) return null;
        var sorted = values.OrderBy(v => v).ToList();
        var mid = sorted.Count / 2;
        return sorted.Count % 2 == 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2.0;
    }

    private static string Fmt(double v) => v.ToString("0.####", CultureInfo.InvariantCulture);
}
