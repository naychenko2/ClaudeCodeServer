using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace ClaudeHomeServer.Tests.Services.Harness;

// H6L (c4): ЕДИНАЯ схема строки замера. До H6L жили два контракта — строки драйвера
// (HarnessRunMeasureContract: runVersion/series/caseId) и строки H6M (HarnessMeasureContract:
// runId/pair/mode). Один файл `docs/research/harness-runs.jsonl` валидировался только вторым,
// а драйвер — только первым; H6P читал файл и не мог проверить его одной схемой.
//
// Теперь одна точка правды: ValidateRow распознаёт вариант строки и проверяет общие поля
// (движок, маршрут, метрики, сеть, словарь verdict, обезличивание через JsonNode) плюс
// обязательные поля своего варианта. Закрытые пункты хвоста 67721031, живущие здесь:
//  5  — pair и mode в RequiredTop строки H6M;
//  1  — externalConnections/count semantics: externalConnections ≤ externalAttempts, и словарь
//       audit-clean/audit-blocked следует за ПОПЫТКАМИ (как в TraceAudit H6P), а не за
//       «назначениями»;
//  4  — словарь verdict объявлен машиной (probe/audit/smoke) и проверяется;
//  7  — обезличивание проверяется обходом JsonNode (все строковые значения), а не подстрокой
//       по сериализованному тексту.
public static class HarnessMeasureContract
{
    /// <summary>Одна локальная модель H6M/H6E для всех движков (ревизия — в route.revision).</summary>
    public const string LocalModel = "qwen3.8-27b-video";

    /// <summary>Пятнадцать метрических полей строки драйвера (постановка H6D).</summary>
    public static readonly string[] DriverMetricNames =
    [
        "firstEntryMs", "ttftMs", "finalMs", "cacheReadShare", "requests", "retries",
        "toolCalls", "toolSuccessRate", "inputTokens", "outputTokens", "compactionErrors",
        "solutionShare", "costUsd", "kvPeak", "sharedBusy",
    ];

    /// <summary>Двенадцать метрических полей строки H6M (прежняя схема; подмножество драйвера).</summary>
    public static readonly string[] MeasureMetricNames =
    [
        "firstEntryMs", "ttftMs", "finalMs", "cacheReadShare", "requests", "retries",
        "toolCalls", "toolSuccessRate", "inputTokens", "outputTokens", "costUsd", "kvPeak",
    ];

    /// <summary>Объединение метрик — словарь имён единой схемы.</summary>
    public static readonly string[] MetricNames = DriverMetricNames;

    /// <summary>Словарь исхода строки драйвера.</summary>
    public static readonly string[] DriverVerdicts = ["Success", "Failed", "Invalid", "Rejected"];

    /// <summary>Словарь исхода строки H6M/H6E (пункт 4 хвоста 67721031).
    /// probe-ok — короткая проба маршрута, не приговор приватности; audit-clean — полный цикл
    /// под strace, внешних попыток 0; audit-blocked — полный цикл, внешние попытки есть;
    /// Success — строка живого дыма (kind=smoke) живого стенда H6E.</summary>
    public static readonly string[] MeasureVerdicts =
        ["probe-ok", "audit-clean", "audit-blocked", "Success"];

    /// <summary>Обязательные поля строки H6M/H6E. pair и mode — по пункту 5 хвоста 67721031:
    /// без них строка не отличает пару движков и режим профиля.</summary>
    public static readonly string[] RequiredTop =
    [
        "runId", "engine", "engineVersion", "phase", "pair", "mode", "window", "route",
        "limits", "contention", "metrics", "network", "verdict",
    ];

    /// <summary>Ошибки строки замера любого варианта; пустой список — строка годна.</summary>
    public static IReadOnlyList<string> ValidateRow(
        JsonObject row, IReadOnlyCollection<string>? knownCaseIds = null)
    {
        var errors = new List<string>();
        var hasRunVersion = row.ContainsKey("runVersion");
        var hasRunId = row.ContainsKey("runId");
        if (hasRunVersion && hasRunId)
            errors.Add("гибридная строка: runVersion и runId одновременно — вариант строки один");
        else if (hasRunVersion) errors.AddRange(ValidateDriverRow(row, knownCaseIds));
        else if (hasRunId) errors.AddRange(ValidateMeasureRow(row));
        else errors.Add("строка без runVersion (драйвер) и без runId (замер H6M)");
        errors.AddRange(ValidatePrivacy(row));
        return errors;
    }

    // ─── строки драйвера (H6D/H6P) ────────────────────────────────────────────────────────

    private static readonly Lazy<IReadOnlyCollection<string>> CanonicalCaseIds =
        new(() => HarnessCaseSet.Load().Cases.Select(c => c.Id).ToArray());

    private static readonly string[] DriverVerdictSet = DriverVerdicts;

    /// <summary>Ошибки строки драйвера; пустой список — строка годна.</summary>
    public static IReadOnlyList<string> ValidateDriverRow(
        JsonObject row, IReadOnlyCollection<string>? knownCaseIds = null)
    {
        knownCaseIds ??= CanonicalCaseIds.Value;
        var errors = new List<string>();
        // JSON null у nullable-полей (isolation, contention) — законное значение: отсутствие
        // ключа и null различаются через ContainsKey, а не через индексатор.
        foreach (var key in new[]
                 {
                     "runVersion", "engine", "series", "toolMode", "surface", "caseId", "cacheMode",
                     "attempt", "route", "proof", "isolation", "snapshot", "limits", "metrics",
                     "unknown", "network", "contention", "verdict", "phase",
                 })
            if (!row.ContainsKey(key)) errors.Add($"нет поля {key}");

        foreach (var key in new[] { "runVersion", "engine", "series", "toolMode", "caseId", "cacheMode", "attempt" })
            if (row.ContainsKey(key) && row[key] is null)
                errors.Add($"{key} = null — null недопустим (строка неполного формата)");

        if (row["attempt"] is { } attemptNode)
        {
            var attempt = attemptNode.GetValue<int>();
            if (attempt is not (1 or 2))
                errors.Add($"attempt {attempt} вне допустимых попыток 1..2");
        }
        if (row["caseId"] is { } caseIdNode)
        {
            var caseId = caseIdNode.GetValue<string>();
            if (!knownCaseIds.Contains(caseId))
                errors.Add($"сценарий «{caseId}» не из набора cases.json");
        }

        if (row["runVersion"] is { } rv && string.IsNullOrWhiteSpace(rv.GetValue<string>()))
            errors.Add("runVersion пуст");
        if (row["engine"] is { } engine && !HarnessEngineRoutes.Engines.Contains(engine.GetValue<string>()))
            errors.Add($"неизвестный движок {engine.GetValue<string>()}");
        if (row["series"] is { } series)
        {
            var label = series.GetValue<string>();
            var spec = HarnessEngineSeries.All.FirstOrDefault(s => s.Label == label);
            if (spec is null) errors.Add($"неизвестная серия {label}");
            else
            {
                if (row["engine"] is { } se && se.GetValue<string>() != spec.Engine)
                    errors.Add($"серия «{label}» не согласуется с движком «{se.GetValue<string>()}»");
                if (row["toolMode"] is { } stm && stm.GetValue<string>() != spec.ToolMode)
                    errors.Add($"серия «{label}» не согласуется с режимом «{stm.GetValue<string>()}»");
            }
        }
        if (row["toolMode"] is { } tm && !HarnessEngineSeries.All.Any(s => s.ToolMode == tm.GetValue<string>()))
            errors.Add($"неизвестный режим инструментов {tm.GetValue<string>()}");
        if (row["surface"] is { } surface
            && !HarnessRunMeasureContract.Surfaces.Contains(surface.GetValue<string>()))
            errors.Add($"поверхность «{surface.GetValue<string>()}» не поверхность CCS (строки «CLI напрямую» запрещены)");
        if (row["cacheMode"] is { } mode && mode.GetValue<string>() is not ("cold" or "warm"))
            errors.Add($"режим кэша «{mode.GetValue<string>()}» вне cold/warm");
        if (row["verdict"] is { } verdict && !DriverVerdictSet.Contains(verdict.GetValue<string>()))
            errors.Add($"verdict «{verdict.GetValue<string>()}» вне словаря драйвера");

        var route = row["route"] as JsonObject;
        if (route is null) errors.Add("нет route");
        else
            foreach (var key in new[] { "provider", "model" })
                if (route[key] is null) errors.Add($"route.{key} отсутствует");

        if (row["proof"] is not JsonObject) errors.Add("нет proof (доказательство маршрута обязательно)");

        var snapshot = row["snapshot"] as JsonObject;
        if (snapshot is null || snapshot["name"] is null || snapshot["seed"] is null || snapshot["digest"] is null)
            errors.Add("snapshot.name/seed/digest не заданы");

        var limits = row["limits"] as JsonObject;
        if (limits is null) errors.Add("limits не задан");
        else
            foreach (var key in new[] { "turns", "inputTokens", "outputTokens", "toolCalls", "seconds" })
                if (limits[key] is null) errors.Add($"limits.{key} отсутствует");

        errors.AddRange(ValidateMetrics(row, DriverMetricNames));

        if (row["contention"] is not JsonObject contentionObj
            || !contentionObj.ContainsKey("sharedBusy"))
            errors.Add("contention.sharedBusy отсутствует");

        var networkObj = row["network"] as JsonObject;
        errors.AddRange(HarnessRunNetworkContract.Validate(networkObj));
        if (networkObj is not null
            && HarnessRunNetworkContract.TryString(route?["provider"], out var routeProvider)
            && HarnessRunNetworkContract.TryString(networkObj["provider"], out var networkProvider)
            && !string.Equals(routeProvider, networkProvider, StringComparison.Ordinal))
            errors.Add($"network.provider «{networkProvider}» не совпадает с route.provider «{routeProvider}»");

        return errors;
    }

    // ─── строки H6M/H6E ─────────────────────────────────────────────────────────────────

    /// <summary>Ошибки строки замера H6M/H6E (9 строк H6M + строка дыма H6E).</summary>
    public static IReadOnlyList<string> ValidateMeasureRow(JsonObject row)
    {
        var errors = new List<string>();
        foreach (var key in RequiredTop)
            if (row[key] is null) errors.Add($"нет поля {key}");

        foreach (var key in new[] { "runId", "engine", "engineVersion", "phase", "pair", "mode" })
            if (row.ContainsKey(key) && row[key] is null)
                errors.Add($"{key} = null — null недопустим");

        if (row["runId"] is { } runId && string.IsNullOrWhiteSpace(runId.GetValue<string>()))
            errors.Add("runId пуст");
        if (row["engine"] is { } engine && !HarnessEngineRoutes.Engines.Contains(engine.GetValue<string>()))
            errors.Add($"неизвестный движок {engine.GetValue<string>()}");

        var phase = TryGetString(row["phase"]);
        if (phase is not ("probe" or "audit" or "smoke"))
            errors.Add($"phase «{phase}» вне probe/audit/smoke");
        var pair = TryGetString(row["pair"]);
        if (string.IsNullOrWhiteSpace(pair)) errors.Add("pair пуст");
        var profileMode = TryGetString(row["mode"]);
        if (profileMode is not ("private" or "defaults" or "cold" or "warm"))
            errors.Add($"mode «{profileMode}» вне private/defaults/cold/warm");

        var route = row["route"] as JsonObject;
        if (route is null) errors.Add("нет route");
        else
        {
            foreach (var key in new[] { "provider", "model", "endpoint", "revision" })
                if (route[key] is null) errors.Add($"route.{key} отсутствует");
            if (route["model"] is { } m && m.GetValue<string>() != LocalModel)
                errors.Add("маршрут не совпадает с зафиксированной локальной моделью");
        }

        var window = row["window"] as JsonObject;
        if (window is null || window["from"] is null || window["to"] is null)
            errors.Add("окно прогона (window.from/to) не задано");

        var limits = row["limits"] as JsonObject;
        if (limits is null) errors.Add("лимиты прогона не заданы");
        else
            foreach (var key in new[] { "turns", "inputTokens", "outputTokens", "seconds" })
                if (limits[key] is null) errors.Add($"limits.{key} отсутствует");

        if (row["contention"] is null) errors.Add("contention не задан");

        errors.AddRange(ValidateMetrics(row, MeasureMetricNames));

        var network = row["network"] as JsonObject;
        if (network is null) errors.Add("network не задан");
        else errors.AddRange(ValidateMeasureNetwork(network, phase));

        var verdict = TryGetString(row["verdict"]);
        if (!MeasureVerdicts.Contains(verdict))
            errors.Add($"verdict «{verdict}» вне словаря замера");
        else if (phase is "probe" or "audit" or "smoke")
        {
            var expected = phase switch
            {
                "probe" => "probe-ok",
                "smoke" => "Success",
                _ => ExternalAttempts(network) == 0 ? "audit-clean" : "audit-blocked",
            };
            if (verdict != expected)
                errors.Add($"verdict «{verdict}» не следует за сетью/фазой (ожидали «{expected}»)");
        }

        return errors;
    }

    private static IReadOnlyList<string> ValidateMeasureNetwork(JsonObject network, string? phase)
    {
        var errors = new List<string>();
        var connections = TryGetInt(network["externalConnections"]);
        var attempts = TryGetInt(network["externalAttempts"]);
        if (connections is null) errors.Add("network.externalConnections отсутствует или не число");
        if (attempts is null) errors.Add("network.externalAttempts отсутствует или не число (пункт 1: попытки отдельно от соединений)");
        if (connections is < 0) errors.Add("network.externalConnections отрицателен");
        if (attempts is < 0) errors.Add("network.externalAttempts отрицателен");
        if (connections is { } c && attempts is { } a && c > a)
            errors.Add("network.externalConnections больше network.externalAttempts");
        if (network["destinations"] is not JsonArray) errors.Add("network.destinations не список");
        if (network["attempts"] is not JsonArray) errors.Add("network.attempts не список");
        _ = phase;
        return errors;
    }

    private static int? ExternalAttempts(JsonObject? network) =>
        network is null ? null : TryGetInt(network["externalAttempts"]);

    // ─── общее ──────────────────────────────────────────────────────────────────────────

    private static IReadOnlyList<string> ValidateMetrics(JsonObject row, string[] required)
    {
        var errors = new List<string>();
        var metrics = row["metrics"] as JsonObject;
        if (metrics is null)
        {
            errors.Add("метрики не заданы");
            return errors;
        }
        var unknown = (row["unknown"] as JsonArray)?
            .Select(x => x is JsonValue v && v.TryGetValue<string>(out var s) ? s : null)
            .Where(s => s is not null).Select(s => s!).ToHashSet(StringComparer.Ordinal) ?? [];
        foreach (var name in required)
        {
            if (!metrics.ContainsKey(name))
            {
                errors.Add($"метрика {name} отсутствует (недоступное — null, а не пропуск поля)");
                continue;
            }
            var isNull = metrics[name] is null;
            if (isNull && !unknown.Contains(name))
                errors.Add($"метрика {name} = null, но не объявлена недоступной");
            if (!isNull && unknown.Contains(name))
                errors.Add($"метрика {name} объявлена недоступной, но содержит число");
        }
        foreach (var name in unknown)
            if (!required.Contains(name, StringComparer.Ordinal))
                errors.Add($"unknown ссылается на неизвестное поле {name}");
        return errors;
    }

    /// <summary>Обезличивание (пункт 7 хвоста 67721031): обход ВСЕХ строковых значений
    /// JsonNode, а не подстрока по сериализованному тексту — ключ с экранированием не спрячет
    /// путь, а «task-search» не будет принят за ключ.</summary>
    public static IReadOnlyList<string> ValidatePrivacy(JsonObject row)
    {
        var errors = new List<string>();
        foreach (var value in Strings(row))
        {
            if (value.Contains("/home/", StringComparison.Ordinal))
                errors.Add("абсолютный домашний путь");
            if (Regex.IsMatch(value, @"sk-[A-Za-z0-9_-]{20,}"))
                errors.Add("похоже на секрет (sk-)");
            if (Regex.IsMatch(value, @"[\w.+-]+@[\w-]+\.[\w.-]+"))
                errors.Add("похоже на адрес почты");
        }
        return errors.Distinct(StringComparer.Ordinal).ToList();
    }

    private static IEnumerable<string> Strings(JsonNode? node)
    {
        switch (node)
        {
            case JsonObject obj:
                foreach (var (_, value) in obj)
                    foreach (var s in Strings(value)) yield return s;
                break;
            case JsonArray array:
                foreach (var item in array)
                    foreach (var s in Strings(item)) yield return s;
                break;
            case JsonValue value when value.TryGetValue<string>(out var text):
                yield return text;
                break;
        }
    }

    private static string? TryGetString(JsonNode? node) =>
        node is JsonValue v && v.TryGetValue<string>(out var s) ? s : null;

    private static int? TryGetInt(JsonNode? node) =>
        node is JsonValue v && v.TryGetValue<int>(out var i) ? i : null;
}
