using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using ClaudeHomeServer.Services.Llm;
using ClaudeHomeServer.Services.Llm.Gateway;

namespace ClaudeHomeServer.Tests.Services.Harness;

// ─── ЧАСТЬ 0: заголовок ─────────────────────────────────────────────────────────────────
// H6D (эпик «Сменные харнессы», карточка aaa093cf): драйвер прогонов по протоколу H6S
// через поверхности CCS на заглушках H2B (Testing). Без живой модели, внешней сети и
// сравнительных выводов — сами замеры на живых движках и QA отчёта — отдельные шаги.
//
// Что здесь:
//  • сиды снимков §2 — 12 манифестов каталога seeds/, сверенные с cases.json (имя, kind,
//    seed, paths); разворот детерминирован по seed (два вызова — побайтово одинаковый
//    результат), тот же код идёт на заглушку и на живой стенд H6E;
//  • последовательность §5 — прогревы (по одному на серию, не считаются) и 200 измеренных
//    прогонов пяти серий (движок + режим инструментов): чередование порядков серий A/B по
//    чётности 1-основанного индекса сценария, внутри пары холодный → прогретый;
//  • строка замера с пятнадцатью метрическими полями и правилом «недоступная метрика —
//    null + unknown, никогда не ноль»; наблюдённый ноль легален (наблюдение, не заполнитель);
//  • RouteProof на каждом прогоне: заявленный маршрут хода «gw» сверяется с моделью из
//    журнала шлюза того же прогона; расхождение — исход Invalid, а не пропуск;
//  • правила пропусков §5 (две категории, объявление до прогона, ≤2 из 40 на серию, ≤1 на пару,
//    не успех) и один повтор только расходящихся сценариев (худший зачёт, оба публикуются);
//  • «сценарий с CaseIsolation запускается только через поверхность CCS»: изоляция
//    «версия × сценарий» открывается только поверхностью; обход мимо — исход Rejected
//    (тест-сторож на каждый из шести сценариев);
//  • конкурентность: ключ «версия | серия | сценарий | режим | попытка» одноразовый
//    (повтор — Rejected без исполнения действия); поздний ответ закрытого прогона
//    отбрасывается; сбой фиксируется исходом Failed без автоматического повтора.
//
// cases.json и пороги §3 не менялись: сиды и категории — отдельными файлами
// (seeds/*.json, categories.json с SHA-256 в categories.sha256).
// Мутации — только в копии scripts/mutation-copy.sh.

// ─── КОНЕЦ ЧАСТИ 0 ──────────────────────────────────────────────────────────────────────

// ─── ЧАСТЬ 1: сиды снимков §2 ───────────────────────────────────────────────────────────

/// <summary>Манифест сид-снимка из каталога seeds/. Структура — зеркало соответствующего
/// снимка cases.json (имя, kind, seed, paths); содержимое разворачивается детерминированно.</summary>
public sealed record HarnessSnapshotSeed(
    string Name, string Kind, int Seed, IReadOnlyList<string> Paths);

/// <summary>Каталог сидов: 12 манифестов seeds/*.json по таблице §2. Чтение из дерева
/// репозитория по подъёму от каталога тестовой сборки — так же, как cases.json
/// (набор не встраивается намеренно: csproj общий с параллельными исполнителями дерева).</summary>
public sealed class HarnessSeedSet
{
    // Конструктор — internal: тесты собирают подменённый набор сидов и зовут ValidateAgainst
    // напрямую (мутационная цель: снять проверку kind/seed/paths — тест краснеет).
    internal HarnessSeedSet(IReadOnlyList<HarnessSnapshotSeed> seeds) => Seeds = seeds;

    public IReadOnlyList<HarnessSnapshotSeed> Seeds { get; }

    /// <summary>Зафиксированный список имён сидов таблицы §2.</summary>
    public static readonly string[] RequiredSnapshotNames =
    [
        "repo-base", "repo-failing-test", "repo-diff", "notes-seed", "tasks-seed",
        "knowledge-seed", "mcp-crowd", "permission-seed", "persona-limited",
        "delegation-seed", "thread-open", "thread-long",
    ];

    /// <summary>Каталог сидов в дереве: путь ищется подъёмом от каталога тестовой сборки.</summary>
    public static string SeedsDir
    {
        get
        {
            var dir = new DirectoryInfo(AppContext.BaseDirectory);
            for (var i = 0; i < 12 && dir is not null; i++, dir = dir.Parent)
            {
                var candidate = Path.Combine(dir.FullName,
                    "backend/ClaudeHomeServer.Mcp.Tests/Services/Harness/seeds");
                if (Directory.Exists(candidate)) return candidate;
            }
            throw new DirectoryNotFoundException(
                "не найден каталог сидов seeds от " + AppContext.BaseDirectory);
        }
    }

    /// <summary>Загрузка всех сидов каталога (по имени файла *.json).</summary>
    public static HarnessSeedSet LoadAll()
    {
        var seeds = Directory.EnumerateFiles(SeedsDir, "*.json")
            .Select(ParseFile)
            .OrderBy(s => s.Name, StringComparer.Ordinal)
            .ToList();
        return new HarnessSeedSet(seeds);
    }

    private static HarnessSnapshotSeed ParseFile(string path)
    {
        var root = JsonNode.Parse(File.ReadAllText(path))!.AsObject();
        return new HarnessSnapshotSeed(
            root["snapshot"]?.GetValue<string>() ?? Path.GetFileNameWithoutExtension(path),
            root["kind"]?.GetValue<string>() ?? "",
            root["seed"]?.GetValue<int>() ?? 0,
            (root["entries"] as JsonArray)?
                .Select(n => n!.AsObject()["path"]!.GetValue<string>())
                .ToArray() ?? []);
    }

    /// <summary>Сверка сидов с набором: имя, kind, seed и пути каждого сида обязаны совпадать
    /// с соответствующим снимком cases.json. Пустой список — сиды годны.</summary>
    public IReadOnlyList<string> ValidateAgainst(HarnessCaseSet set)
    {
        var errors = new List<string>();
        var names = Seeds.Select(s => s.Name).ToList();
        if (names.Distinct(StringComparer.Ordinal).Count() != names.Count)
            errors.Add("seeds: имена снимков не уникальны");
        foreach (var required in RequiredSnapshotNames)
            if (!names.Contains(required, StringComparer.Ordinal))
                errors.Add($"seeds: отсутствует сид снимка {required}");
        foreach (var unknown in names.Except(RequiredSnapshotNames, StringComparer.Ordinal))
            errors.Add($"seeds: неизвестный сид {unknown}");

        foreach (var seed in Seeds)
        {
            // Сид без снимка в наборе — ошибка валидации, а не молчаливый пропуск:
            // сверять kind/seed/paths не с чем, но и выбрасывать сид из виду нельзя.
            if (!set.Snapshots.TryGetValue(seed.Name, out var snapshot))
            {
                errors.Add($"seeds/{seed.Name}: снимок «{seed.Name}» отсутствует в наборе cases.json");
                continue;
            }
            if (!string.Equals(seed.Kind, snapshot.Kind, StringComparison.Ordinal))
                errors.Add($"seeds/{seed.Name}: kind «{seed.Kind}» не совпадает с набором «{snapshot.Kind}»");
            if (seed.Seed != snapshot.Seed)
                errors.Add($"seeds/{seed.Name}: seed {seed.Seed} не совпадает с набором {snapshot.Seed}");
            var seedPaths = seed.Paths.ToList();
            if (!seedPaths.SequenceEqual(snapshot.Paths, StringComparer.Ordinal))
                errors.Add($"seeds/{seed.Name}: пути не совпадают с набором ({seedPaths.Count} против {snapshot.Paths.Count})");
        }
        return errors;
    }
}

/// <summary>Развёрнутый сид: записи в порядке манифеста; digest — над именем и содержимым.</summary>
public sealed record HarnessSeedEntry(string Path, string Content, string Digest);

public sealed record HarnessSeedDeployment(
    string Snapshot, int Seed, string Digest, IReadOnlyList<HarnessSeedEntry> Entries);

/// <summary>
/// Разворот сида в снимок. Содержимое — чистая функция (kind, seed, path): без сети,
/// без секретов, порядок записей — порядок манифеста. Два вызова — побайтово одинаковый
/// результат; тот же код идёт на заглушку и на живой стенд H6E (различен только транспорт).
/// </summary>
public static class HarnessSnapshotSeeder
{
    public static HarnessSeedDeployment Deploy(HarnessSnapshotSeed seed)
    {
        var entries = seed.Paths.Select(p =>
        {
            var content = RenderContent(seed, p);
            return new HarnessSeedEntry(p, content, Sha256Hex(Encoding.UTF8.GetBytes(content)));
        }).ToArray();
        var digest = Sha256Hex(Encoding.UTF8.GetBytes(
            string.Join("\n", entries.Select(e => e.Path + '␟' + e.Digest))));
        return new HarnessSeedDeployment(seed.Name, seed.Seed, digest, entries);
    }

    // Детерминированное синтетическое содержимое: заголовок по виду снимка, seed и путь.
    private static string RenderContent(HarnessSnapshotSeed seed, string path) =>
        $"synthetic {seed.Kind} seed={seed.Seed}\npath={path}\n" +
        string.Join('\n', seed.Paths.Select((p, i) => $"ref[{i}]={p}")) + "\n";

    internal static string Sha256Hex(byte[] data) =>
        Convert.ToHexString(SHA256.HashData(data)).ToLowerInvariant();
}

// ─── ЧАСТЬ 2: маршруты движков и строка замера ──────────────────────────────────────────

/// <summary>Маршруты заглушки фикстуры для трёх движков §1. Модели различимы по движку —
/// RouteProof сверяет в журнале именно модель заявленного движка. На живом стенде H6E
/// маппинг другой (реальные CLI), ключи движков — те же.</summary>
public static class HarnessEngineRoutes
{
    public static readonly string[] Engines = ["claude-code", "qwen-code", "opencode-v2"];

    /// <summary>Движок → (ключ маршрута routes.json, модель заглушки).</summary>
    public static (string RouteKey, string Model) RouteOf(string engine) => engine switch
    {
        "claude-code" => ("qwen", "qwen3-max"),
        "qwen-code" => ("heretic", "heretic-qwen3-32b"),
        "opencode-v2" => ("opencode-go", "opencode-go-1_5"),
        _ => throw new ArgumentException($"Неизвестный движок «{engine}»", nameof(engine)),
    };

    /// <summary>Вызовы MCP на заглушке по сценариям cases.json (routes.json их обслуживает).</summary>
    public static (string Server, string Tool) McpCallOf(HarnessCase c) => c.Id switch
    {
        "note-search" or "mcp-select" or "note-update" => ("notes", "notes_search"),
        "task-search" => ("tasks", "tasks_list"),
        "task-create" => ("tasks", "tasks_create"),
        "knowledge-search" => ("knowledge", "knowledge_search"),
        "tool-error" => ("tasks", "tasks_broken"),
        _ => ("", ""),
    };
}

/// <summary>Серия H6P: движок и режим инструментов. Метка (Label) — то, что пишется в каждую
/// строку замера и отличает Qwen/toolSearch от Qwen/eager и OpenCode/codemode:false от Code
/// Mode; Engine — физический движок для маршрута RouteOf; ToolMode — режим инструментов.</summary>
public sealed record HarnessSeriesSpec(string Label, string Engine, string ToolMode);

/// <summary>
/// Пять серий H6P по протоколу H6S (отчёт H6Q, ea8d19d6): эталон Claude Code первым, затем
/// Qwen двумя режимами инструментов (tools.toolSearch и tools.eager), затем OpenCode
/// (codemode:false прежде Code Mode). Состав серий расширяет план; механика волн, чередования
/// A/B и cold→warm не меняется.
/// </summary>
public static class HarnessEngineSeries
{
    public static readonly HarnessSeriesSpec ClaudeCode =
        new("claude-code", "claude-code", "native");
    public static readonly HarnessSeriesSpec QwenToolSearch =
        new("qwen-code/tools.toolSearch", "qwen-code", "tools.toolSearch");
    public static readonly HarnessSeriesSpec QwenEager =
        new("qwen-code/tools.eager", "qwen-code", "tools.eager");
    public static readonly HarnessSeriesSpec OpenCodeDirect =
        new("opencode-v2/codemode:false", "opencode-v2", "codemode:false");
    public static readonly HarnessSeriesSpec OpenCodeCodeMode =
        new("opencode-v2/code-mode", "opencode-v2", "code-mode");

    /// <summary>Пять серий в порядке §5 (порядок A; обратный — порядок B).</summary>
    public static readonly IReadOnlyList<HarnessSeriesSpec> All =
        [ClaudeCode, QwenToolSearch, QwenEager, OpenCodeDirect, OpenCodeCodeMode];

    /// <summary>Серия по метке; неизвестная метка — исключение (не молчаливый пропуск).</summary>
    public static HarnessSeriesSpec Of(string label) =>
        All.FirstOrDefault(s => s.Label == label)
        ?? throw new ArgumentException($"Неизвестная серия «{label}»", nameof(label));
}

// ─── ЧАСТЬ 3: строка замера H6D ─────────────────────────────────────────────────────────

/// <summary>Исход прогона: успех — прогон исполнился через поверхность и сверён; провал —
/// сбой внутри харнесса (не пропуск); недействителен — RouteProof не сошёлся; отклонён —
/// изоляция/ключ/закрытый прогон, действие не исполнялось.</summary>
public enum HarnessRunVerdict { Success, Failed, Invalid, Rejected }

public sealed record HarnessRunRoute(string Provider, string Model);

/// <summary>Доказательство маршрута из журнала шлюза /gw того же прогона.</summary>
public sealed record HarnessRunProof(string Provider, string Model, string Source);

/// <summary>Строка замера драйвера H6D: пятнадцать метрических полей; недоступное — null
/// и имя в Unknown, никогда не ноль; наблюдённый ноль легален (наблюдение, не заполнитель).</summary>
public sealed record HarnessRunMeasure(
    string RunVersion,
    string Engine,
    string Series,
    string ToolMode,
    string CaseId,
    string CacheMode,
    int Attempt,
    string Surface,
    HarnessRunRoute Route,
    HarnessRunProof? Proof,
    string? Isolation,
    string SnapshotName,
    int SnapshotSeed,
    string SnapshotDigest,
    HarnessRunVerdict Verdict,
    bool Passed,
    JsonObject Metrics,
    IReadOnlyList<string> Unknown);

public static class HarnessRunMeasureContract
{
    /// <summary>Пятнадцать метрических полей строки замера (постановка H6D).</summary>
    public static readonly string[] MetricFields =
    [
        "firstEntryMs", "ttftMs", "finalMs", "cacheReadShare", "requests", "retries",
        "toolCalls", "toolSuccessRate", "inputTokens", "outputTokens", "compactionErrors",
        "solutionShare", "costUsd", "kvPeak", "sharedBusy",
    ];

    /// <summary>Поверхности, допустимые в строке замера на заглушке.</summary>
    public const string StubSurface = "ccs-stub";

    private static readonly string[] Verdicts = ["Success", "Failed", "Invalid", "Rejected"];

    /// <summary>Канонические ID сценариев набора. Ленивая загрузка: контракт строки
    /// сверяет caseId с набором, а не только HarnessSkipPolicy.TryDeclare. Отсутствие
    /// cases.json — явная диагностика HarnessCaseSet.Load, а не молчаливая пустота.</summary>
    private static readonly Lazy<IReadOnlyCollection<string>> CanonicalCaseIds =
        new(() => HarnessCaseSet.Load().Cases.Select(c => c.Id).ToArray());

    /// <summary>Ошибки строки замера; пустой список — строка годна. knownCaseIds — набор
    /// допустимых сценариев; без аргумента берётся канонический cases.json.</summary>
    public static IReadOnlyList<string> ValidateRow(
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
                     "unknown", "contention", "verdict", "phase",
                 })
            if (!row.ContainsKey(key)) errors.Add($"нет поля {key}");

        // Ключ есть, но значение null — строка неполного формата. Через `is { }` такой null
        // проходил бы молча: поля ключа прогона и серии обязательны. Отдельно от отсутствия
        // ключа — две разные причины отказа.
        foreach (var key in new[] { "runVersion", "engine", "series", "toolMode", "caseId", "cacheMode", "attempt" })
            if (row.ContainsKey(key) && row[key] is null)
                errors.Add($"{key} = null — null недопустим (строка неполного формата)");

        // Попытка и сценарий — часть ключа зачёта, поэтому проверяются здесь, а не только
        // при объявлении пропуска: строка с attempt=3 или чужим caseId не попадает в файл.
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
        // Метка серии (движок + режим инструментов) обязательна и согласована с engine/toolMode:
        // H6P и H6R отделяют Qwen/toolSearch от Qwen/eager и OpenCode/codemode от Code Mode
        // именно по ней, поэтому расхождение метки с движком или режимом — ошибка строки.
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
        if (row["surface"] is { } surface && surface.GetValue<string>() != StubSurface)
            errors.Add($"поверхность «{surface.GetValue<string>()}» не поверхность CCS (строки «CLI напрямую» запрещены)");
        if (row["cacheMode"] is { } mode && mode.GetValue<string>() is not ("cold" or "warm"))
            errors.Add($"режим кэша «{mode.GetValue<string>()}» вне cold/warm");
        if (row["verdict"] is { } verdict && !Verdicts.Contains(verdict.GetValue<string>()))
            errors.Add($"verdict «{verdict.GetValue<string>()}» вне словаря");

        var route = row["route"] as JsonObject;
        if (route is null) errors.Add("нет route");
        else
        {
            foreach (var key in new[] { "provider", "model" })
                if (route[key] is null) errors.Add($"route.{key} отсутствует");
        }

        var proof = row["proof"] as JsonObject;
        if (proof is null) errors.Add("нет proof (доказательство маршрута обязательно)");

        var snapshot = row["snapshot"] as JsonObject;
        if (snapshot is null || snapshot["name"] is null || snapshot["seed"] is null || snapshot["digest"] is null)
            errors.Add("snapshot.name/seed/digest не заданы");

        var limits = row["limits"] as JsonObject;
        if (limits is null) errors.Add("limits не задан");
        else
            foreach (var key in new[] { "turns", "inputTokens", "outputTokens", "toolCalls", "seconds" })
                if (limits[key] is null) errors.Add($"limits.{key} отсутствует");

        var metrics = row["metrics"] as JsonObject;
        if (metrics is null) errors.Add("metrics не задан");
        else
        {
            var unknown = (row["unknown"] as JsonArray)?.Select(x => x!.GetValue<string>()).ToHashSet()
                ?? [];
            foreach (var name in MetricFields)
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
                if (!MetricFields.Contains(name))
                    errors.Add($"unknown ссылается на неизвестное поле {name}");
        }

        if ((row["contention"] as JsonObject)?["sharedBusy"] is null)
            errors.Add("contention.sharedBusy отсутствует");

        // Обезличивание: ни токенов, ни домашних путей, ни адресов почты в строках.
        var text = row.ToJsonString();
        if (text.Contains("/home/", StringComparison.Ordinal)) errors.Add("абсолютный домашний путь");
        // Форма настоящего ключа (sk-… ≥20 знаков), а не подстрока: «task-search» легальна.
        if (System.Text.RegularExpressions.Regex.IsMatch(text, @"sk-[A-Za-z0-9_-]{20,}"))
            errors.Add("похоже на секрет (sk-)");
        if (System.Text.RegularExpressions.Regex.IsMatch(text, @"[\w.+-]+@[\w-]+\.[\w.-]+"))
            errors.Add("похоже на адрес почты");

        return errors;
    }

    /// <summary>Сериализация строки замера в формат jsonl. limits — лимиты сценария
    /// из cases.json; постановка требует их в каждой строке.</summary>
    public static JsonObject ToJson(HarnessRunMeasure m, JsonObject checkableLimits)
    {
        var row = new JsonObject
        {
            ["runVersion"] = m.RunVersion,
            ["engine"] = m.Engine,
            ["series"] = m.Series,
            ["toolMode"] = m.ToolMode,
            ["surface"] = m.Surface,
            ["caseId"] = m.CaseId,
            ["cacheMode"] = m.CacheMode,
            ["attempt"] = m.Attempt,
            ["phase"] = "measured",
            ["route"] = new JsonObject { ["provider"] = m.Route.Provider, ["model"] = m.Route.Model },
            ["proof"] = m.Proof is null
                ? null
                : new JsonObject
                {
                    ["provider"] = m.Proof.Provider, ["model"] = m.Proof.Model, ["source"] = m.Proof.Source,
                },
            ["isolation"] = m.Isolation,
            ["snapshot"] = new JsonObject
            {
                ["name"] = m.SnapshotName, ["seed"] = m.SnapshotSeed, ["digest"] = m.SnapshotDigest,
            },
            ["limits"] = LimitsJson(checkableLimits),
            ["metrics"] = (JsonObject)m.Metrics.DeepClone(),
            ["unknown"] = new JsonArray(m.Unknown.Select(u => JsonValue.Create(u)).ToArray()),
            ["contention"] = new JsonObject
            {
                // Признак занятости общего ресурса: наблюдение прогона (заглушка ничего не делит).
                ["sharedBusy"] = m.Metrics["sharedBusy"]?.DeepClone(),
            },
            ["verdict"] = m.Verdict.ToString(),
        };
        return row;
    }

    /// <summary>Лимиты сценария из cases.json — в каждой строке (постановка H6D).</summary>
    public static JsonObject LimitsJson(JsonObject checkableLimits) => new()
    {
        ["turns"] = checkableLimits?["turns"]?.DeepClone(),
        ["inputTokens"] = checkableLimits?["inputTokens"]?.DeepClone(),
        ["outputTokens"] = checkableLimits?["outputTokens"]?.DeepClone(),
        ["toolCalls"] = checkableLimits?["toolCalls"]?.DeepClone(),
        ["seconds"] = checkableLimits?["seconds"]?.DeepClone(),
    };
}

// ─── ЧАСТЬ 4: учёт прогонов (конкурентность) ────────────────────────────────────────────

/// <summary>
/// Учёт прогонов драйвера: бронь по ключу (версия | серия | сценарий | режим | попытка)
/// до исполнения; повторная запись и поздний итог отклоняются; записи закрытого прогона
/// отбрасываются; сбой фиксируется исходом и не порождает авто-повтор. Поздний ответ
/// закрытого прогона — отказ записи, а не перезапись результата. В ключе именно серия
/// (движок + режим инструментов), а не движок: у Qwen и OpenCode по две серии.
/// </summary>
public sealed class HarnessRunLedger
{
    private readonly object _gate = new();
    private readonly Dictionary<string, HarnessRunMeasure> _rows = new(StringComparer.Ordinal);
    private readonly HashSet<string> _reserved = new(StringComparer.Ordinal);
    private readonly HashSet<string> _closedRuns = new(StringComparer.Ordinal);
    private readonly List<string> _refusals = [];

    /// <summary>Одноразовый ключ прогона: версия | серия | сценарий | режим кэша | попытка.
    /// Серия (движок + режим инструментов), а не движок: две серии Qwen и две серии OpenCode
    /// иначе делили бы ключ и вторая серия отклонялась бы как пересечение.</summary>
    public static string KeyOf(string runVersion, string series, string caseId, string cacheMode, int attempt) =>
        string.Join('|', runVersion, series, caseId, cacheMode, attempt);

    /// <summary>Строки реестра (для проверок пропусков/повторов).</summary>
    public IReadOnlyList<HarnessRunMeasure> Rows
    {
        get { lock (_gate) return [.. _rows.Values]; }
    }

    public IReadOnlyList<string> Refusals
    {
        get { lock (_gate) return [.. _refusals]; }
    }

    /// <summary>Бронь ключа до исполнения: пересечение ключей — отказ без действия.</summary>
    public bool TryReserve(string key, out string? reason)
    {
        lock (_gate)
        {
            if (_closedRuns.Contains(key))
            {
                reason = "прогон закрыт — поздняя бронь отброшена";
                return false;
            }
            if (!_reserved.Add(key))
            {
                reason = $"пересечение ключей: прогон «{key}» уже забронирован";
                return false;
            }
            reason = null;
            return true;
        }
    }

    /// <summary>Запись строки: ключ обязан быть забронирован, повтор и запись в закрытый
    /// прогон отклоняются; RouteProof обязателен — без него строка пишется недействительной.</summary>
    public bool Record(HarnessRunMeasure row)
    {
        lock (_gate)
        {
            if (string.IsNullOrWhiteSpace(row.RunVersion))
                return Refuse("версия прогона не указана — ключ зачёта не определён");
            var key = KeyOf(row.RunVersion, row.Series, row.CaseId, row.CacheMode, row.Attempt);
            if (_closedRuns.Contains(row.RunVersion))
                return Refuse($"прогон «{row.RunVersion}» закрыт — поздняя запись отброшена");
            if (!_reserved.Contains(key))
                return Refuse($"ключ «{key}» не забронирован — запись без брони отклонена");
            if (_rows.ContainsKey(key))
                return Refuse($"повторная запись «{key}» отклонена (действие не повторяется)");
            // RouteProof: proof обязателен и совпадает с route, иначе строка недействительна.
            var stored = HarnessRouteProofGateway.Verify(row.Route, row.Proof)
                ? row
                : row with { Verdict = HarnessRunVerdict.Invalid, Passed = false };
            _rows[key] = stored;
            return true;
        }
    }

    public HarnessRunMeasure? Get(string runVersion, string series, string caseId, string cacheMode) =>
        Rows.FirstOrDefault(r => r.RunVersion == runVersion && r.Series == series
            && r.CaseId == caseId && r.CacheMode == cacheMode);

    /// <summary>Закрыть прогон (версию): поздние строки и брони версии отбрасываются.</summary>
    public void CloseRun(string runVersion)
    {
        lock (_gate) _closedRuns.Add(runVersion);
    }

    private bool Refuse(string reason)
    {
        lock (_gate) _refusals.Add(reason);
        return false;
    }
}

/// <summary>RouteProof: заявленный маршрут хода сверяется с фактом журнала шлюза того же
/// прогона. Расхождение или отсутствие доказательства — прогон недействителен, не пропуск.</summary>
public static class HarnessRouteProofGateway
{
    public static bool Verify(HarnessRunRoute route, HarnessRunProof? proof) =>
        proof is not null
        && string.Equals(proof.Provider, route.Provider, StringComparison.Ordinal)
        && string.Equals(proof.Model, route.Model, StringComparison.Ordinal);
}

// ─── ЧАСТЬ 5: поверхность CCS на заглушках ──────────────────────────────────────────────

/// <summary>
/// Поверхность CCS на заглушках H2B: настоящий TestServer-хост фикстуры с шлюзами /gw
/// (LLM и MCP) и стартом хода через UpstreamSelector. Единственный путь к изолированным
/// сценариям: изоляция «версия × сценарий» открывается только здесь; обход мимо —
/// исход Rejected. Тайминги и счётчики прогона — из журнала и наблюдений поверхности.
/// </summary>
public sealed class HarnessCcsStubSurface : IAsyncDisposable
{
    private readonly object _isoGate = new();
    private readonly Dictionary<string, HarnessCaseIsolation> _isolation = new(StringComparer.Ordinal);
    private readonly List<string> _rejections = [];
    private int _openCount;

    public HarnessFixture Fixture { get; }

    /// <summary>Журнал отклонённых прогонов поверхности: причина видна явно.</summary>
    public IReadOnlyList<string> Rejections
    {
        get { lock (_rejections) return [.. _rejections]; }
    }

    public HarnessCcsStubSurface()
    {
        Fixture = new HarnessFixture();
    }

    /// <summary>Число открытых изоляций «версия × сценарий» — видимость обхода.</summary>
    public int IsolationOpens => Volatile.Read(ref _openCount);

    /// <summary>Единственный вход изоляции: под замком GetOrAdd по runKey (ключ кэша).
    /// Ожидаемая версия прогона передаётся отдельно от ключа: изоляция создаётся под
    /// runVersion, и TryOpen сверяет с ней версию открывающего прогона — сравнение
    /// «ключ с ключом» мёртвое, версия против версии — осмысленное.</summary>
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

    /// <summary>Разворот снимка: тот же Seeder на заглушке и на живом стенде.</summary>
    public HarnessSeedDeployment DeploySnapshot(HarnessSnapshotSeed seed) =>
        HarnessSnapshotSeeder.Deploy(seed);

    /// <summary>Идентификатор прогона: версия | серия | сценарий | режим кэша | попытка.</summary>
    public static string RunKey(string runVersion, string series, string caseId, string cacheMode, int attempt) =>
        HarnessRunLedger.KeyOf(runVersion, series, caseId, cacheMode, attempt);

    /// <summary>Исполнение одного прогона сценария через поверхности CCS: разворот сида,
    /// изоляция (если заявлена), старт хода, запрос модели и MCP через шлюзы /gw, RouteProof
    /// из журнала шлюза, строка замера с правилом «недоступное — null + unknown». Серия
    /// (движок + режим инструментов) задаёт маршрут и попадает в каждую строку.</summary>
    public async Task<HarnessRunMeasure> RunCaseAsync(
        HarnessCase c, HarnessSnapshotSeed seed, string series, string cacheMode,
        string runVersion, int attempt = 1)
    {
        var spec = HarnessEngineSeries.Of(series);
        var runKey = RunKey(runVersion, series, c.Id, cacheMode, attempt);
        var (routeKey, routeModel) = HarnessEngineRoutes.RouteOf(spec.Engine);

        // Изоляция — единственный путь через поверхность; повтор ключа — Rejected без действия.
        if (c.Isolation is not null)
        {
            var iso = IsolationOf(runKey, runVersion);
            if (!iso.TryOpen(runVersion, c.Id, c.ObjectKeys, out var openReason))
                return RejectedRow(c, seed, series, cacheMode, runVersion, attempt,
                    routeKey, routeModel, openReason ?? "изоляция отклонила прогон");
        }

        // Разворот снимка (детерминированный, без сети).
        var deploy = DeploySnapshot(seed);

        // Старт хода через настоящий UpstreamSelector: один токен на модель и MCP.
        var token = Fixture.StartTurn(routeKey);
        var (firstEntryMs, ttftMs, finalMs, requests, completed) =
            await SendModelAsync(token, runKey, "success", default);

        // MCP-вызовы сценария — через настоящий шлюз MCP.
        var (toolCalls, toolResults) = await CallMcpAsync(c, token, runKey, default);

        // RouteProof: модель из журнала /gw того же прогона.
        var proof = ProofOf(runKey, routeKey);
        var proofOk = HarnessRouteProofGateway.Verify(new HarnessRunRoute(routeKey, routeModel), proof);

        // Счётчики прогона из журнала: запросы — kind=request, инструменты — tool-use/tool-result.
        var onRun = Fixture.Journal.Snapshot().Where(e => e.Key.Run == runKey).ToList();
        var journalRequests = onRun.Count(e => e.Kind == "request");
        var journalToolUses = onRun.Count(e => e.Kind == "tool-use");
        var journalToolResults = onRun.Count(e => e.Kind == "tool-result");
        _ = journalRequests; _ = journalToolUses; _ = journalToolResults;

        // Недоступное на заглушке — null + unknown (никогда не ноль); наблюдённое — значения.
        var usage = UsageOf(onRun);
        var metrics = new JsonObject
        {
            ["firstEntryMs"] = JsonValue.Create(completed ? firstEntryMs : null),
            ["ttftMs"] = JsonValue.Create(completed ? ttftMs : null),
            ["finalMs"] = JsonValue.Create(completed ? finalMs : null),
            ["cacheReadShare"] = null,
            ["requests"] = JsonValue.Create(journalRequests),
            ["retries"] = JsonValue.Create(0), // драйвер не повторяет: наблюдение, не заполнитель
            ["toolCalls"] = JsonValue.Create(toolCalls),
            ["toolSuccessRate"] = toolCalls > 0 ? JsonValue.Create((double)toolResults / toolCalls) : null,
            ["inputTokens"] = usage.InputTokens,
            ["outputTokens"] = usage.OutputTokens,
            ["compactionErrors"] = null, // сжатий на заглушке нет — недоступно
            ["solutionShare"] = JsonValue.Create(completed ? 1.0 : 0.0),
            ["costUsd"] = null, // цены заглушки нет — недоступно
            ["kvPeak"] = null, // телеметрии KV нет — недоступно
            ["sharedBusy"] = JsonValue.Create(false), // заглушка ничего не делит — наблюдение
        };

        var unknown = new List<string>();
        foreach (var name in HarnessRunMeasureContract.MetricFields)
            if (metrics[name] is null) unknown.Add(name);

        // RouteProof не сошёлся — прогон недействителен, а не пропуск.
        var verdict = !proofOk ? HarnessRunVerdict.Invalid
            : completed ? HarnessRunVerdict.Success
            : HarnessRunVerdict.Failed;
        var row = new HarnessRunMeasure(
            runVersion, spec.Engine, spec.Label, spec.ToolMode, c.Id, cacheMode, attempt,
            HarnessRunMeasureContract.StubSurface,
            new HarnessRunRoute(routeKey, routeModel), proof,
            c.Isolation is null ? null : "applied",
            seed.Name, seed.Seed, deploy.Digest,
            verdict, verdict == HarnessRunVerdict.Success,
            metrics, unknown);

        // Поздний кадр закрытого прогона невозможен: прогон закрывается сразу после записи.
        Fixture.Journal.CloseRun(runKey);
        return row;
    }

    /// <summary>Запрос к модели через настоящий шлюз /gw с таймингами: первый кадр, TTFT
    /// (первый text_delta), финал потока; requests — по журналу; completed — message_stop.</summary>
    private async Task<(long firstEntryMs, long ttftMs, long finalMs, int requests, bool completed)>
        SendModelAsync(IssuedTurnToken token, string runKey, string scenario, CancellationToken ct)
    {
        var sw = System.Diagnostics.Stopwatch.StartNew();
        using var resp = await Fixture.SendModelAsync(token, runKey, scenario, ct);
        long firstEntry = -1, ttft = -1;
        var completed = false;
        await using var stream = await resp.Content.ReadAsStreamAsync();
        using var reader = new StreamReader(stream);
        while (await reader.ReadLineAsync() is { } line)
        {
            if (firstEntry < 0 && line.StartsWith("event: ", StringComparison.Ordinal)) firstEntry = sw.ElapsedMilliseconds;
            if (ttft < 0 && line.StartsWith("data: ", StringComparison.Ordinal)
                && line.Contains("text_delta", StringComparison.Ordinal))
                ttft = sw.ElapsedMilliseconds;
            if (line.Contains("message_stop", StringComparison.Ordinal)) completed = true;
        }
        sw.Stop();
        return (firstEntry, ttft, sw.ElapsedMilliseconds, 1, completed);
    }

    /// <summary>MCP-вызовы сценария через настоящий шлюз MCP: чтение/запись/ошибка инструмента
    /// по таблице HarnessEngineRoutes.McpCallOf; tool-error ждёт isError-ответ ровно один раз.</summary>
    private async Task<(int toolCalls, int toolResults)> CallMcpAsync(
        HarnessCase c, IssuedTurnToken token, string runKey, CancellationToken ct)
    {
        var (server, tool) = HarnessEngineRoutes.McpCallOf(c);
        if (server == "") return (0, 0);
        var request = Fixture.Device.Sign(new HttpRequestMessage(HttpMethod.Post,
            $"/gw/t/{token.Grant.TurnId}/mcp/{server}/{token.Grant.SessionId}"));
        request.Headers.TryAddWithoutValidation(
            ClaudeHomeServer.Services.Llm.Gateway.TurnTokenEndpointFilter.HeaderName, token.Token);
        AddHarnessHeaders(request, runKey, token.Grant.OwnerId, token.Grant.TurnId);
        request.Content = new StringContent(
            JsonSerializer.Serialize(new
            {
                jsonrpc = "2.0", id = 7,
                method = "tools/call",
                @params = new { name = tool, arguments = new { } },
            }), Encoding.UTF8, "application/json");
        using var resp = await Fixture.Client.SendAsync(request, ct);
        var body = await resp.Content.ReadAsStringAsync(ct);
        // Успешность вызова — по конверту JSON-RPC-ответа, а не по наличию подстроки
        // «result»: поле error или result.isError=true — провал вызова (routes.json
        // tasks_broken отдаёт result с isError:true, и подстрока «result» там есть).
        var ok = IsToolCallSuccess(body);
        return (1, ok ? 1 : 0);
    }

    /// <summary>Разбор конверта tools/call: провал при поле error, при result.isError=true
    /// и при ответе, не являющемся JSON-конвертом с result (разбор не удался — провал).</summary>
    internal static bool IsToolCallSuccess(string body)
    {
        JsonNode? doc;
        try
        {
            doc = JsonNode.Parse(body);
        }
        catch (JsonException)
        {
            return false;
        }
        if (doc is not JsonObject) return false;
        if (doc["error"] is not null) return false;
        if (doc["result"] is not JsonObject result) return false;
        if (result["isError"] is { } flag && flag.GetValue<bool>()) return false;
        return true;
    }

    private static void AddHarnessHeaders(HttpRequestMessage request, string run, string owner, string turn)
    {
        request.Headers.TryAddWithoutValidation(StubOnly.HarnessRunHeader, run);
        request.Headers.TryAddWithoutValidation(StubOnly.HarnessOwnerHeader, owner);
        request.Headers.TryAddWithoutValidation(StubOnly.HarnessTurnHeader, turn);
        request.Headers.TryAddWithoutValidation(StubOnly.HarnessRequestHeader, $"req-driver-{run.Length:x8}-{turn.GetHashCode():x8}");
    }

    /// <summary>Proof маршрута из журнала /gw того же прогона: запись kind=request с моделью
    /// маршрута (detail «маршрут «X»»), поставленная заглушкой модели в этом прогоне.</summary>
    private HarnessRunProof? ProofOf(string runKey, string routeKey)
    {
        var entry = Fixture.Journal.Snapshot()
            .Where(e => e.Key.Run == runKey && e.Kind == "request")
            .FirstOrDefault(e => e.Detail.Contains("маршрут «", StringComparison.Ordinal));
        var model = entry is null ? null : ModelFromDetail(entry.Detail);
        return model is null
            ? null // модель маршрута в журнале не названа — доказательства нет
            : new HarnessRunProof(routeKey, model, "gateway-journal");
    }

    private static string? ModelFromDetail(string detail)
    {
        var at = detail.IndexOf("маршрут «", StringComparison.Ordinal);
        if (at < 0) return null;
        var start = at + "маршрут «".Length;
        var end = detail.IndexOf('»', start);
        return end < 0 ? null : detail[start..end];
    }

    /// <summary>Usage per-прогон на заглушке недоступен: счётчики фикстуры общие на всю
    /// поверхность, а журнал по контракту H2B значения в деталях не несёт. Правило строки —
    /// недоступное телеметрии значение пишется null + unknown, никогда не ноль.</summary>
    private static (JsonNode? InputTokens, JsonNode? OutputTokens) UsageOf(List<HarnessJournalEntry> onRun)
    {
        _ = onRun;
        return (null, null);
    }

    /// <summary>Отклонённый прогон: строка с исходом Rejected и причиной, действие не исполнялось;
    /// метрики недоступны (тело запроса не ушло) — null + unknown, RouteProof отсутствует.
    /// Такие строки исключаются из файла публикации (ShouldPublish): без действия нет и
    /// доказательства маршрута, контракту замера строка Rejected не удовлетворяет.</summary>
    private HarnessRunMeasure RejectedRow(
        HarnessCase c, HarnessSnapshotSeed seed, string series, string cacheMode,
        string runVersion, int attempt, string routeKey, string routeModel, string reason)
    {
        var spec = HarnessEngineSeries.Of(series);
        lock (_rejections) _rejections.Add($"{c.Id}: {reason}");
        var metrics = new JsonObject();
        foreach (var name in HarnessRunMeasureContract.MetricFields)
            metrics[name] = null;
        var unknown = HarnessRunMeasureContract.MetricFields.ToList();
        // Сид не разворачивался — действие не исполнялось: digest пуст, имя и seed — из сида.
        return new HarnessRunMeasure(
            runVersion, spec.Engine, spec.Label, spec.ToolMode, c.Id, cacheMode, attempt,
            HarnessRunMeasureContract.StubSurface,
            new HarnessRunRoute(routeKey, routeModel), null,
            c.Isolation is null ? null : "applied",
            seed.Name, seed.Seed, "",
            HarnessRunVerdict.Rejected, false, metrics, unknown);
    }

    /// <summary>Прогревочный прогон нейтральной задачей: исполняется, не считается
    /// (denominators.warmupCounted=false) и в файл замеров не пишется. Один на серию.</summary>
    public async Task WarmupAsync(string series, string runVersion)
    {
        var spec = HarnessEngineSeries.Of(series);
        var (routeKey, _) = HarnessEngineRoutes.RouteOf(spec.Engine);
        var token = Fixture.StartTurn(routeKey);
        await SendModelAsync(token, $"{runVersion}|warmup|{series}", "success", default);
    }

    public async ValueTask DisposeAsync()
    {
        Fixture.Barriers.Hold.TrySetResult();
        await Fixture.DisposeAsync();
    }
}

// ─── ЧАСТЬ 6: последовательность §5 ─────────────────────────────────────────────────────

/// <summary>Пункт плана: измеренный прогон или прогрев (прогрев не считается). Series —
/// метка серии (движок + режим инструментов), она же попадает в строку замера.</summary>
public sealed record HarnessPlanItem(
    int CaseIndex, string CaseId, string Series, string CacheMode, bool IsWarmup);

/// <summary>
/// Последовательность §5: чередование порядков серий A/B по чётности 1-основанного
/// индекса сценария (нечётный — порядок A, чётный — обратный B), внутри пары сценария
/// режимы всегда «холодный, затем прогретый»; 40 измеренных прогонов на серию.
/// </summary>
public static class HarnessRunPlan
{
    /// <summary>Полный измеренный план: 20 сценариев × 5 серий × 2 режима = 200 прогонов.</summary>
    public static IReadOnlyList<HarnessPlanItem> BuildMeasured(HarnessCaseSet set)
    {
        var items = new List<HarnessPlanItem>();
        var orderA = HarnessEngineSeries.All;
        var orderB = orderA.Reverse().ToArray();
        var cases = set.Cases.ToList();
        for (var i = 0; i < cases.Count; i++)
        {
            // Индекс сценария 1-основанный: нечётный — порядок A, чётный — порядок B (§5).
            var order = (i + 1) % 2 == 1 ? orderA : orderB;
            foreach (var spec in order)
            {
                items.Add(new HarnessPlanItem(i + 1, cases[i].Id, spec.Label, "cold", IsWarmup: false));
                items.Add(new HarnessPlanItem(i + 1, cases[i].Id, spec.Label, "warm", IsWarmup: false));
            }
        }
        return items;
    }

    /// <summary>Прогревы: по одному нейтральному прогону на серию, не считаются (§5).</summary>
    public static IReadOnlyList<HarnessPlanItem> BuildWarmups()
    {
        var items = new List<HarnessPlanItem>();
        foreach (var spec in HarnessEngineSeries.All)
            items.Add(new HarnessPlanItem(0, "neutral-warmup", spec.Label, "cold", IsWarmup: true));
        return items;
    }
}

// ─── ЧАСТЬ 7: пропуски и повтор расходящихся ────────────────────────────────────────────

/// <summary>
/// Правила пропусков §5: две категории (стенд и инфраструктура вне харнесса), объявление
/// ДО прогона (записанная строка пары делает пропуск невозможным), потолки — не более 2
/// из 40 на СЕРИЮ и не более одного прогона пары «серия × сценарий × режим»; пропуск — не
/// успех, в знаменатель не входит. Решение — не автор кандидата: поле решения (кто объявил)
/// идёт в список пропусков. Серия обязательна: у Qwen и OpenCode по две серии, и запись
/// одной серии не блокирует пропуск той же пары у другой.
/// <para>Политика — на ОДИН прогон (runVersion): счётчики пропусков и сверка с реестром живут
/// в пределах экземпляра, а реестр строк общий. Экземпляр создаётся заново на каждый прогон;
/// переиспользование на другой версии смешало бы пропуски разных прогонов.</para>
/// </summary>
public sealed class HarnessSkipPolicy
{
    /// <summary>Знаменатель одной серии §5: 20 сценариев × 2 режима кэша.</summary>
    public const int RunsPerSeries = 40;

    private readonly HarnessRunLedger _ledger;
    private readonly int _measuredTotal;
    private readonly IReadOnlyCollection<string> _caseIds;
    private readonly List<(string Series, string CaseId, string CacheMode, string Category, string DecidedBy)> _skips = [];

    /// <summary>Потолки считаются на ОДНУ серию, поэтому знаменатель — 40 прогонов серии,
    /// а не весь прогон (200 = 5 серий × 40). Политика, собранная на общем знаменателе,
    /// отвергла бы легальный постраничный пропуск; такой вызов — ошибка, а не режим.</summary>
    public HarnessSkipPolicy(HarnessRunLedger ledger, int measuredTotal, IReadOnlyCollection<string> caseIds)
    {
        if (measuredTotal != RunsPerSeries)
            throw new ArgumentException(
                $"знаменатель пропусков — одна серия: {RunsPerSeries} измеренных прогонов, а не {measuredTotal}",
                nameof(measuredTotal));
        ArgumentNullException.ThrowIfNull(caseIds);
        _ledger = ledger;
        _measuredTotal = measuredTotal;
        _caseIds = caseIds;
    }

    public static readonly string[] AllowedCategories = ["stand-unavailable", "infrastructure-error"];

    public IReadOnlyList<(string Series, string CaseId, string CacheMode, string Category, string DecidedBy)> Skips
    {
        get { lock (_skips) return [.. _skips]; }
    }

    /// <summary>Объявление пропуска до прогона. Отказ: неизвестная серия, недопустимый
    /// режим кэша или сценарий не из набора (пропуск иначе тратил бы слот зря), после
    /// прогона, чужая категория, потолки 2 из 40 на серию и 1 на пару. Пропуск не успех
    /// и в знаменатель не входит.</summary>
    public bool TryDeclare(
        string series, string caseId, string cacheMode, string category, string decidedBy,
        out string? reason)
    {
        lock (_skips)
        {
            if (!HarnessEngineSeries.All.Any(s => s.Label == series))
            {
                reason = $"неизвестная серия «{series}» — пропуск объявляется на серию";
                return false;
            }
            if (cacheMode is not ("cold" or "warm"))
            {
                reason = $"режим кэша «{cacheMode}» вне cold/warm — пропуск тратил бы слот зря";
                return false;
            }
            if (!_caseIds.Contains(caseId))
            {
                reason = $"сценарий «{caseId}» не из набора — пропуск тратил бы слот зря";
                return false;
            }
            if (!AllowedCategories.Contains(category))
            {
                reason = $"категория «{category}» вне двух допустимых ({string.Join(", ", AllowedCategories)})";
                return false;
            }
            if (_ledger.Rows.Any(r => r.Series == series && r.CaseId == caseId
                    && r.CacheMode == cacheMode && r.Verdict != HarnessRunVerdict.Rejected))
            {
                reason = $"прогон «{series} × {caseId} × {cacheMode}» уже исполнен — пропуск после прогона запрещён";
                return false;
            }
            // Потолок §5 считается на серию: у каждой серии свои 40 прогонов и свои 2 пропуска.
            var seriesSkips = _skips.Count(s => s.Series == series);
            if (seriesSkips >= 2)
            {
                reason = $"в серии «{series}» пропущено уже {seriesSkips} из {_measuredTotal} — потолок §5: 2 на серию";
                return false;
            }
            if (_skips.Any(s => s.Series == series && s.CaseId == caseId && s.CacheMode == cacheMode))
            {
                reason = $"на пару «{series} × {caseId} × {cacheMode}» уже есть пропуск — не более одного";
                return false;
            }
            _skips.Add((series, caseId, cacheMode, category, decidedBy));
            reason = null;
            return true;
        }
    }
}

/// <summary>
/// Повтор §5: только расходящихся сценариев (кандидат провалил, эталон прошёл), ровно
/// один, засчитывается худший результат, публикуются оба — против ложного отказа от
/// одиночного флейка. Не расходящийся (эталон сам не прошёл — блокер стенда) — повтор не даётся.
/// Точка применения — исполнение: RunAllAsync при переданных эталонных результатах
/// (baselines); без эталонов dry-run — один проход.
/// </summary>
public static class HarnessRerunPolicy
{
    public const int MaxReruns = 1;

    /// <summary>Расхождение: кандидат Failed, эталон Success. Обратное — не расхождение.</summary>
    public static bool IsDivergent(HarnessRunMeasure candidate, HarnessRunMeasure baseline) =>
        candidate.Verdict == HarnessRunVerdict.Failed
        && baseline.Verdict == HarnessRunVerdict.Success;

    /// <summary>Ровно один повтор на пару; второй — отказ.</summary>
    public static bool CanRerun(int rerunsSoFar, out string? reason)
    {
        if (rerunsSoFar >= MaxReruns)
        {
            reason = $"повторов уже {rerunsSoFar} — больше одного не даётся (§5)";
            return false;
        }
        reason = null;
        return true;
    }

    /// <summary>Зачёт худшего из опубликованных результатов пары: пара засчитана,
    /// только если оба прогоны прошли (худший из двух).</summary>
    public static bool WorstCounts(HarnessRunMeasure first, HarnessRunMeasure second) =>
        first.Passed && second.Passed;
}

// ─── ЧАСТЬ 8: драйвер ───────────────────────────────────────────────────────────────────

/// <summary>Итог повтора §5: пара «серия × сценарий × режим кэша», зачёт (худший из двух —
/// пара засчитана, только если прошли ОБЕ) и оба результата: первый прогон и повтор.
/// Оба результата публикуются в файле замера (разные попытки ключа).</summary>
public sealed record HarnessRerunRecord(
    string Series, string Engine, string CaseId, string CacheMode, bool Counted,
    HarnessRunMeasure First, HarnessRunMeasure Second);

/// <summary>Сводка по серии: метка, движок, режим инструментов и число измеренных строк
/// (попытка 1, опубликованные) с разбивкой по режимам кэша. Разбивка нужна H6R: зачёт пары
/// «сценарий × режим» требует «оба режима», и по одним 40 строкам не видно, набраны ли
/// холодные и прогретые порознь.</summary>
public sealed record HarnessSeriesSummary(
    string Series, string Engine, string ToolMode, int Measured, int Cold, int Warm);

/// <summary>Результат сухого прогона: строки в реестре, пропуски, повторы, сводка по сериям,
/// путь jsonl.</summary>
public sealed record HarnessDryRunResult(
    string OutputPath, int WrittenRows, IReadOnlyList<HarnessRunMeasure> Rows,
    IReadOnlyList<string> Refusals, IReadOnlyList<HarnessRerunRecord> Reruns,
    IReadOnlyList<HarnessSeriesSummary> Series);

/// <summary>
/// Драйвер прогонов H6D: исполняет последовательность §5 через поверхность CCS и пишет
/// строки замера во временный harness-runs.jsonl. Изолированный сценарий обязателен через
/// поверхность: вызов без поверхности — исход Rejected (тест-сторож на каждый из шести).
/// Прогревы исполняются, но не считаются и в файл не пишутся; прогон закрывается —
/// поздние записи отбрасываются.
/// </summary>
public static class HarnessRunDriver
{
    /// <summary>Сторож-константа: маркер прямого запуска, которого в строках быть не должно.</summary>
    public const string DirectCliMarker = "cli-direct";

    /// <summary>Шесть сценариев с CaseIsolation (таблица §2).</summary>
    public static readonly string[] IsolatedCaseIds =
        ["edit-small", "edit-multi", "fix-test", "note-update", "task-create", "delegate-two"];

    /// <summary>Сухой прогон: прогревы + 200 измеренных прогонов (5 серий × 40), строки в jsonl.
    /// Эталонные результаты (baselines) необязательны: без них dry-run — один проход.
    /// С эталонами включается политика повтора §5: повторяются только расходящиеся
    /// (кандидат Failed, эталон Success), ровно один раз; оба результата публикуются,
    /// в зачёт — худший. Rejected-строки в файл публикации не пишутся (ShouldPublish).</summary>
    public static async Task<HarnessDryRunResult> RunAllAsync(
        HarnessCaseSet set, HarnessCcsStubSurface surface, string outputPath, string runVersion,
        IReadOnlyDictionary<(string Series, string CaseId, string CacheMode), HarnessRunMeasure>? baselines = null)
    {
        var seeds = HarnessSeedSet.LoadAll();
        var seedErrors = seeds.ValidateAgainst(set);
        if (seedErrors.Count > 0)
            throw new InvalidOperationException(
                "сиды не сверились с cases.json: " + string.Join("; ", seedErrors));

        var seedsByName = seeds.Seeds.ToDictionary(s => s.Name, StringComparer.Ordinal);
        var plan = HarnessRunPlan.BuildMeasured(set);
        var warmups = HarnessRunPlan.BuildWarmups();
        var ledger = new HarnessRunLedger();
        var reruns = new List<HarnessRerunRecord>();
        var rerunsByPair = new Dictionary<(string Series, string CaseId, string CacheMode), int>();

        // Прогревы: по одному на серию, нейтральная задача — исполняются, не считаются.
        foreach (var warmup in warmups)
            await surface.WarmupAsync(warmup.Series, runVersion);

        // Измеренные прогоны по плану §5.
        var casesById = set.Cases.ToDictionary(c => c.Id, StringComparer.Ordinal);
        var written = 0;
        await using (var writer = new StreamWriter(outputPath, append: false, Encoding.UTF8))
        {
            foreach (var item in plan)
            {
                var c = casesById[item.CaseId];
                var seed = seedsByName[c.StartSnapshot];
                var key = HarnessRunLedger.KeyOf(runVersion, item.Series, item.CaseId, item.CacheMode, 1);
                if (!ledger.TryReserve(key, out _))
                    continue; // пересечение ключей — прогон не исполняется и не пишется
                var row = await surface.RunCaseAsync(c, seed, item.Series, item.CacheMode, runVersion);
                ledger.Record(row);
                if (ShouldPublish(row))
                {
                    await writer.WriteLineAsync(
                        HarnessRunMeasureContract.ToJson(row, LimitsJsonOf(c)).ToJsonString());
                    written++;
                }

                // Повтор §5: только расходящихся (кандидат Failed, эталон Success), ровно
                // один раз; оба результата публикуются (попытка 2 — свой ключ), в зачёт —
                // худший. Без эталона пары или при нерасходящейся паре — один проход.
                var pair = (item.Series, item.CaseId, item.CacheMode);
                if (baselines is not null
                    && baselines.TryGetValue(pair, out var baseline)
                    && HarnessRerunPolicy.IsDivergent(row, baseline)
                    && HarnessRerunPolicy.CanRerun(rerunsByPair.GetValueOrDefault(pair), out _))
                {
                    var rerunKey =
                        HarnessRunLedger.KeyOf(runVersion, item.Series, item.CaseId, item.CacheMode, 2);
                    if (ledger.TryReserve(rerunKey, out _))
                    {
                        var rerun = await surface.RunCaseAsync(
                            c, seed, item.Series, item.CacheMode, runVersion, attempt: 2);
                        ledger.Record(rerun);
                        if (ShouldPublish(rerun))
                        {
                            await writer.WriteLineAsync(
                                HarnessRunMeasureContract.ToJson(rerun, LimitsJsonOf(c)).ToJsonString());
                            written++;
                        }
                        rerunsByPair[pair] = rerunsByPair.GetValueOrDefault(pair) + 1;
                        reruns.Add(new HarnessRerunRecord(
                            item.Series, HarnessEngineSeries.Of(item.Series).Engine,
                            item.CaseId, item.CacheMode,
                            HarnessRerunPolicy.WorstCounts(row, rerun), row, rerun));
                    }
                }
            }
        }

        ledger.CloseRun(runVersion); // поздние записи версии отбрасываются
        // Сводка по сериям: по ней видно, что пять серий различимы (Qwen/toolSearch ≠
        // Qwen/eager, OpenCode/codemode:false ≠ Code Mode), а не слиты по движку.
        var rows = ledger.Rows;
        var seriesSummary = HarnessEngineSeries.All
            .Select(spec => new HarnessSeriesSummary(
                spec.Label, spec.Engine, spec.ToolMode,
                rows.Count(r => r.Series == spec.Label && r.Attempt == 1 && ShouldPublish(r)),
                rows.Count(r => r.Series == spec.Label && r.Attempt == 1
                    && r.CacheMode == "cold" && ShouldPublish(r)),
                rows.Count(r => r.Series == spec.Label && r.Attempt == 1
                    && r.CacheMode == "warm" && ShouldPublish(r))))
            .ToList();
        return new HarnessDryRunResult(outputPath, written, rows, ledger.Refusals, reruns, seriesSummary);
    }

    /// <summary>Правило публикации: Rejected-строки в файл не пишутся — действие не
    /// исполнялось, RouteProof отсутствует, контракту замера (ValidateRow требует proof)
    /// строка Rejected не удовлетворяет. Отклонение видно в реестре и журнале отказов
    /// поверхности, но не в файле замеров исполненных прогонов.</summary>
    public static bool ShouldPublish(HarnessRunMeasure row) =>
        row.Verdict != HarnessRunVerdict.Rejected;

    /// <summary>Лимиты сценария из cases.json — в каждой строке замера.</summary>
    private static JsonObject LimitsJsonOf(HarnessCase c) => new()
    {
        ["turns"] = c.Limit.Turns,
        ["inputTokens"] = c.Limit.InputTokens,
        ["outputTokens"] = c.Limit.OutputTokens,
        ["toolCalls"] = c.Limit.ToolCalls,
        ["seconds"] = c.Limit.Seconds,
    };

    /// <summary>Сторож прямого пути: изолированный сценарий без поверхности — исход Rejected
    /// с причиной, действие не исполняется. Драйвер сам его не зовёт: существует для проверки
    /// инварианта «сценарий с CaseIsolation запускается только через поверхность CCS».</summary>
    public static Task<HarnessRunMeasure> ExecuteCaseDirectAsync(
        HarnessCase c, HarnessSnapshotSeed seed, string series, string cacheMode, string runVersion)
    {
        if (c.Isolation is null)
            throw new NotSupportedException("прямой путь — только для проверки изолированных сценариев");
        var spec = HarnessEngineSeries.Of(series);
        var metrics = new JsonObject();
        foreach (var name in HarnessRunMeasureContract.MetricFields)
            metrics[name] = null;
        var row = new HarnessRunMeasure(
            runVersion, spec.Engine, spec.Label, spec.ToolMode, c.Id, cacheMode, 1,
            DirectCliMarker,
            new HarnessRunRoute("", ""), null,
            "applied",
            seed.Name, seed.Seed, "",
            HarnessRunVerdict.Rejected, false, metrics,
            HarnessRunMeasureContract.MetricFields.ToList());
        return Task.FromResult(row);
    }
}


