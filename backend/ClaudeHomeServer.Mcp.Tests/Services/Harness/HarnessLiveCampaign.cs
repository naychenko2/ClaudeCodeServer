using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using ClaudeHomeServer.Services.Execution;
using FluentAssertions;
using Xunit;

namespace ClaudeHomeServer.Tests.Services.Harness;

// H6P: живая кампания замеров — пять серий протокола H6S по 40 измеренных прогонов
// (20 сценариев × 2 режима кэша) плюс прогревы. Драйвер плана (HarnessRunPlan) и живая
// поверхность реальных движков (HarnessCcsRealSurface) уже есть; здесь — исполнение
// кампании по частям (чтобы укладываться в окно прогона инструмента), публикация только
// валидных строк в docs/research/harness-runs.jsonl и журнал хода.
//
// Гейт — только явный допуск: CCS_HARNESS_CAMPAIGN=1 (в CI не выполняется никогда).
// Переменные:
//   CCS_HARNESS_CAMPAIGN_SERIES  — метки серий через запятую (обязательно);
//   CCS_HARNESS_CAMPAIGN_CASES   — сценарии через запятую (часть плана; по умолчанию все);
//   CCS_HARNESS_CAMPAIGN_VERSION — версия прогона (одна на серию и на все её части);
//   CCS_HARNESS_CAMPAIGN_OUT     — файл публикации (по умолчанию docs/research/harness-runs.jsonl);
//   CCS_HARNESS_CAMPAIGN_LOG     — журнал хода кампании (одна строка на прогон);
//   CCS_HARNESS_CAMPAIGN_WARMUPS — "1" (по умолчанию) исполнять прогревы выбранных серий.
public static class HarnessLiveCampaign
{
    public sealed record Outcome(
        int Planned, int Written, int Success, int Failed, int Invalid, int Rejected,
        int NotPublished, int Reruns, IReadOnlyList<string> Series, IReadOnlyList<string> Problems);

    /// <summary>Прошёл ли эталон пару «сценарий × режим кэша» (для повтора §5). Читает
    /// опубликованные строки серии эталона из файла замера и берёт **последнюю версию
    /// прогона эталона** (по возрастанию `runVersion`), а не порядок записи: строки разных
    /// версий не смешиваются, и зачёт повтора не зависит от того, куда дописана новая версия
    /// (C10). Пустой файл/нет строк — пустая карта (повторы не выполняются).</summary>
    public static IReadOnlyDictionary<(string CaseId, string CacheMode), bool> LoadBaselinePassed(
        string rowsPath, string baselineSeries)
    {
        var map = new Dictionary<(string, string), bool>();
        if (!File.Exists(rowsPath)) return map;

        var rows = new List<(string Version, string CaseId, string Mode, bool Passed)>();
        string? latest = null;
        foreach (var line in File.ReadLines(rowsPath))
        {
            if (string.IsNullOrWhiteSpace(line)) continue;
            JsonObject? o;
            try { o = JsonNode.Parse(line) as JsonObject; }
            catch (JsonException) { continue; }
            if (o is null) continue;
            var version = o["runVersion"]?.GetValue<string>();
            if (version is null) continue;
            if (o["series"]?.GetValue<string>() != baselineSeries) continue;
            if ((o["attempt"]?.GetValue<int>() ?? 1) != 1) continue;
            if (o["phase"]?.GetValue<string>() != "measured") continue;
            var caseId = o["caseId"]?.GetValue<string>();
            var mode = o["cacheMode"]?.GetValue<string>();
            if (caseId is null || mode is null) continue;
            rows.Add((version, caseId, mode, o["verdict"]?.GetValue<string>() == "Success"));
            if (latest is null || string.CompareOrdinal(version, latest) > 0) latest = version;
        }

        foreach (var r in rows)
            if (r.Version == latest)
                map[(r.CaseId, r.Mode)] = r.Passed;
        return map;
    }

    /// <summary>Файл публикации по умолчанию — от корня дерева, а не от CWD тестового хоста:
    /// иначе повтор кампании пишет jsonl в каталог сборки (C10).</summary>
    public static string DefaultOutputPath() =>
        HarnessCaseSet.RepoFile("docs/research/harness-runs.jsonl");

    /// <summary>Повтор §5 — только расхождение «кандидат Failed, эталон Success»; Invalid,
    /// Rejected и Success повтора не получают (C9).</summary>
    public static bool ShouldRerun(HarnessRunVerdict verdict, bool baselinePassed) =>
        verdict == HarnessRunVerdict.Failed && baselinePassed;

    /// <summary>Серии кампании: сначала переменная окружения, затем ключ `series` секции
    /// допуска. Пусто — не ошибка: кампания-тест пропускается, а не бросает исключение (C7).</summary>
    public static string[] ResolveSeries(string? envValue, JsonObject? section)
    {
        static string[] Split(string? value) => (value ?? "")
            .Split(',', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries);
        var fromEnv = Split(envValue);
        return fromEnv.Length > 0 ? fromEnv : HarnessLiveGate.Strings(section, "series");
    }

    public static async Task<Outcome> RunAsync(
        HarnessCcsRealSurface surface, HarnessCaseSet set, IReadOnlyList<string> series,
        IReadOnlySet<string>? cases, string outputPath, string logPath, string runVersion,
        bool warmups, Action<string>? log = null,
        IReadOnlyDictionary<(string CaseId, string CacheMode), bool>? baselinePassed = null)
    {
        if (series.Count == 0) throw new ArgumentException("пустой набор серий", nameof(series));
        foreach (var label in series) _ = HarnessEngineSeries.Of(label); // неизвестная серия — ошибка

        var seeds = HarnessSeedSet.LoadAll();
        var seedErrors = seeds.ValidateAgainst(set);
        if (seedErrors.Count > 0)
            throw new InvalidOperationException("сиды не сверились с cases.json: "
                + string.Join("; ", seedErrors));
        var seedsByName = seeds.Seeds.ToDictionary(s => s.Name, StringComparer.Ordinal);
        var casesById = set.Cases.ToDictionary(c => c.Id, StringComparer.Ordinal);

        var selectedLabels = series.ToHashSet(StringComparer.Ordinal);
        var plan = HarnessRunPlan.BuildMeasured(set)
            .Where(i => selectedLabels.Contains(i.Series))
            .Where(i => cases is null || cases.Contains(i.CaseId))
            .ToList();
        var warmupPlan = HarnessRunPlan.BuildWarmups()
            .Where(i => selectedLabels.Contains(i.Series))
            .ToList();

        Directory.CreateDirectory(Path.GetDirectoryName(Path.GetFullPath(outputPath))!);
        if (logPath.Length > 0)
            Directory.CreateDirectory(Path.GetDirectoryName(Path.GetFullPath(logPath))!);

        void Emit(string line)
        {
            log?.Invoke(line);
            if (logPath.Length > 0) File.AppendAllText(logPath, line + "\n", Encoding.UTF8);
        }

        Emit($"# кампания {runVersion}: серии [{string.Join(", ", series)}], "
            + $"сценарии [{(cases is null ? "все" : string.Join(", ", cases))}], "
            + $"плановых прогонов {plan.Count}, прогревов {warmupPlan.Count}");

        // Прогрев — по одному на серию, не считается (§5). При повторном запуске части
        // серии прогревы выключаются (CCS_HARNESS_CAMPAIGN_WARMUPS=0).
        if (warmups)
            foreach (var w in warmupPlan)
            {
                var start = surface.SeriesStartArbiter(w.Series);
                Emit($"WARMUP {w.Series} arbiter-before={HarnessGpuArbiter.Describe(start)}");
                await surface.WarmupAsync(w.Series, runVersion);
                Emit($"WARMUP-OK {w.Series}");
            }

        var ledger = new HarnessRunLedger();
        // Возобновление после обрыва: ключи, уже записанные в файл замера, не бронируются
        // заново и не исполняются повторно — иначе повторный запуск дописывал бы дубли (C8).
        ledger.SeedFromFile(outputPath);
        int written = 0, success = 0, failed = 0, invalid = 0, rejected = 0, notPublished = 0;
        int reruns = 0;
        var problems = new List<string>();
        var seenSeries = new HashSet<string>(StringComparer.Ordinal);
        var _seriesLogged = new HashSet<string>(StringComparer.Ordinal);

        foreach (var item in plan)
        {
            var c = casesById[item.CaseId];
            var seed = seedsByName[c.StartSnapshot];
            var key = HarnessRunLedger.KeyOf(runVersion, item.Series, item.CaseId, item.CacheMode, 1);
            if (!ledger.TryReserve(key, out _))
            {
                notPublished++;
                Emit($"REFUSED {item.Series} | {item.CaseId} | {item.CacheMode} | пересечение ключей");
                continue;
            }

            if (seenSeries.Add(item.Series))
                Emit($"SERIES-START {item.Series}");

            var started = DateTime.UtcNow;
            var row = await surface.RunCaseAsync(c, seed, item.Series, item.CacheMode, runVersion);
            if (seenSeries.Contains(item.Series) && surface.SeriesStartArbiter(item.Series) is { } seriesState
                && !_seriesLogged.Contains(item.Series))
            {
                _seriesLogged.Add(item.Series);
                Emit($"SERIES-ARBITER-START {item.Series} arbiter={HarnessGpuArbiter.Describe(seriesState)}");
            }
            ledger.Record(row);
            var elapsed = (int)(DateTime.UtcNow - started).TotalSeconds;
            var art = surface.ArtifactsOf(key);

            switch (row.Verdict)
            {
                case HarnessRunVerdict.Success: success++; break;
                case HarnessRunVerdict.Failed: failed++; break;
                case HarnessRunVerdict.Invalid: invalid++; break;
                default: rejected++; break;
            }

            var published = false;
            if (HarnessRunDriver.ShouldPublish(row))
            {
                var json = HarnessRunMeasureContract.ToJson(row, LimitsJson(c));
                var errors = HarnessMeasureContract.ValidateRow(json);
                if (errors.Count == 0)
                {
                    File.AppendAllText(outputPath, json.ToJsonString() + "\n", Encoding.UTF8);
                    written++;
                    published = true;
                }
                else
                {
                    notPublished++;
                    problems.Add($"{item.Series} × {item.CaseId} × {item.CacheMode}: схема строки — "
                        + string.Join("; ", errors));
                }
            }
            else
            {
                notPublished++;
            }

            var gwErrors = string.Join(",", surface.JournalEvents(key)
                .Where(e => e.Kind == "error")
                .Select(e => e.Detail));
            var cause = art is null ? "нет артефактов"
                : string.Join(" | ", new[]
                {
                    art.FailureReason, art.VerifyReason,
                    art.LimitViolations.Count > 0 ? "лимиты: " + string.Join(",", art.LimitViolations) : null,
                    art.ErrorMessages.Count > 0 ? "ошибки: " + string.Join(" / ", art.ErrorMessages.Take(2)) : null,
                }.Where(s => !string.IsNullOrWhiteSpace(s)));
            Emit($"RUN {item.Series} | {item.CaseId} | {item.CacheMode} | {row.Verdict} | "
                + $"published={published} | {elapsed}s | sharedBusy={row.Metrics["sharedBusy"]?.ToJsonString() ?? "null"} "
                + $"| req={row.Metrics["requests"]?.ToJsonString() ?? "null"} "
                + $"| tools={row.Metrics["toolCalls"]?.ToJsonString() ?? "null"} "
                + $"| perm={art?.PermissionRequests.Count ?? 0}/{art?.DeniedPermissions.Count ?? 0} "
                + $"| gwErrors={(gwErrors.Length > 0 ? gwErrors : "-")} "
                + $"| {Truncate(cause, 300)}");
            if (row.Verdict != HarnessRunVerdict.Success && problems.Count < 200)
                problems.Add($"{item.Series} × {item.CaseId} × {item.CacheMode}: {row.Verdict} — {Truncate(cause, 200)}");

            // Повтор §5: только расхождение с эталоном (кандидат Failed, эталон Success),
            // ровно один раз, засчитывается худший результат, публикуются оба (попытка 2).
            // Invalid/Rejected/Success повтора не получают (C9).
            if (baselinePassed is not null
                && baselinePassed.TryGetValue((item.CaseId, item.CacheMode), out var baselineOk)
                && ShouldRerun(row.Verdict, baselineOk))
            {
                var rerunKey = HarnessRunLedger.KeyOf(
                    runVersion, item.Series, item.CaseId, item.CacheMode, 2);
                if (ledger.TryReserve(rerunKey, out _))
                {
                    var rerunStarted = DateTime.UtcNow;
                    var rerun = await surface.RunCaseAsync(
                        c, seed, item.Series, item.CacheMode, runVersion, attempt: 2);
                    ledger.Record(rerun);
                    reruns++;
                    switch (rerun.Verdict)
                    {
                        case HarnessRunVerdict.Success: success++; break;
                        case HarnessRunVerdict.Failed: failed++; break;
                        case HarnessRunVerdict.Invalid: invalid++; break;
                        default: rejected++; break;
                    }
                    var rerunPublished = false;
                    if (HarnessRunDriver.ShouldPublish(rerun))
                    {
                        var rerunJson = HarnessRunMeasureContract.ToJson(rerun, LimitsJson(c));
                        var rerunErrors = HarnessMeasureContract.ValidateRow(rerunJson);
                        if (rerunErrors.Count == 0)
                        {
                            File.AppendAllText(outputPath, rerunJson.ToJsonString() + "\n", Encoding.UTF8);
                            written++;
                            rerunPublished = true;
                        }
                        else
                        {
                            notPublished++;
                            problems.Add($"{item.Series} × {item.CaseId} × {item.CacheMode} × повтор: "
                                + "схема строки — " + string.Join("; ", rerunErrors));
                        }
                    }
                    else
                    {
                        notPublished++;
                    }
                    var rerunElapsed = (int)(DateTime.UtcNow - rerunStarted).TotalSeconds;
                    var rerunArt = surface.ArtifactsOf(rerunKey);
                    Emit($"RERUN {item.Series} | {item.CaseId} | {item.CacheMode} | {rerun.Verdict} | "
                        + $"published={rerunPublished} | {rerunElapsed}s | "
                        + Truncate(rerunArt?.FailureReason ?? rerunArt?.VerifyReason ?? "", 200));
                }
            }
        }

        ledger.CloseRun(runVersion);
        Emit($"# ИТОГ {runVersion}: план {plan.Count}, опубликовано {written}, "
            + $"Success {success}, Failed {failed}, Invalid {invalid}, Rejected {rejected}, "
            + $"повторов §5 {reruns}, не опубликовано {notPublished}");
        foreach (var s in series)
            Emit($"SERIES-END {s} arbiter=" + HarnessGpuArbiter.Describe(surface.SeriesStartArbiter(s)));

        return new Outcome(plan.Count, written, success, failed, invalid, rejected, notPublished,
            reruns, series, problems);
    }

    private static JsonObject LimitsJson(HarnessCase c) => new()
    {
        ["turns"] = c.Limit.Turns,
        ["inputTokens"] = c.Limit.InputTokens,
        ["outputTokens"] = c.Limit.OutputTokens,
        ["toolCalls"] = c.Limit.ToolCalls,
        ["seconds"] = c.Limit.Seconds,
    };

    private static string Truncate(string text, int max) =>
        text.Length <= max ? text : text[..max] + "…";
}

/// <summary>Явный допуск живых прогонов H6P — **по тестам**. Допуск даёт переменная
/// окружения своего теста (CCS_HARNESS_CAMPAIGN=1, CCS_HARNESS_REAL_STAND=1,
/// CCS_HARNESS_CODEMODE_CALIBRATION=1) ИЛИ секция этого теста в локальном файле
/// `.cc-attachments/h6p/live.json` (`campaign`, `calibration`, `codemodeCalibration`):
/// в окружениях, где переменные не доезжают до тестового хоста (прогон через инструмент
/// очереди), параметры едут тем же файлом. Ключ одной секции открывает только свой тест;
/// файл без нужного ключа тест не включает, а отсутствие `series` у кампании — Skip, а не
/// исключение. Файл скрыт и вне git — в CI его нет, поэтому живые прогоны в CI не
/// выполняются ни при каких условиях.</summary>
public static class HarnessLiveGate
{
    public const string RelativePath = ".cc-attachments/h6p/live.json";
    public const string CampaignKey = "campaign";
    public const string CalibrationKey = "calibration";
    public const string CodeModeKey = "codemodeCalibration";

    public static JsonObject? Config(DirectoryInfo? start = null)
    {
        var dir = start ?? new DirectoryInfo(AppContext.BaseDirectory);
        for (var i = 0; i < 12 && dir is not null; i++, dir = dir.Parent)
        {
            var path = Path.Combine(dir.FullName, ".cc-attachments", "h6p", "live.json");
            if (File.Exists(path)) return JsonNode.Parse(File.ReadAllText(path)) as JsonObject;
        }
        return null;
    }

    /// <summary>Секция допуска одного теста: объект с параметрами; `true` — параметры в корне
    /// файла (совместимость с плоским форматом); нет ключа/`false` — допуск не дан.</summary>
    public static JsonObject? Section(JsonObject? cfg, string key)
    {
        if (cfg is null || !cfg.TryGetPropertyValue(key, out var node) || node is null) return null;
        return node switch
        {
            JsonObject section => section,
            JsonValue v when v.TryGetValue<bool>(out var enabled) && enabled => cfg,
            _ => null,
        };
    }

    /// <summary>Допуск теста: env=«1» ИЛИ в live.json есть ключ этого теста. Файл без нужного
    /// ключа и отсутствие файла тест не включают.</summary>
    public static bool Allowed(string envName, string configKey) =>
        Enabled(Environment.GetEnvironmentVariable(envName), Config(), configKey);

    /// <summary>Чистая проверка допуска (для тестов): env=«1» ИЛИ ключ секции в конфиге.</summary>
    public static bool Enabled(string? envValue, JsonObject? cfg, string configKey) =>
        envValue == "1" || Section(cfg, configKey) is not null;

    public static string[] Strings(JsonObject? cfg, string key) =>
        cfg?[key] is JsonArray arr
            ? arr.Select(n => n?.GetValue<string>() ?? "").Where(s => s.Length > 0).ToArray()
            : [];

    public static bool? Bool(JsonObject? cfg, string key) =>
        cfg?[key] is JsonValue v && v.TryGetValue<bool>(out var b) ? b : null;

    public static string? String(JsonObject? cfg, string key) =>
        cfg?[key] is JsonValue v && v.TryGetValue<string>(out var s) && s.Length > 0 ? s : null;
}

/// <summary>Живой прогон кампании по явному допуску (CCS_HARNESS_CAMPAIGN=1), не в CI.</summary>
public sealed class HarnessLiveCampaignTests
{
    [SkippableFact]
    [Trait("Category", "Host")]
    public async Task HarnessCcsRealSurface_ЖивойПрогонКампании()
    {
        Skip.If(!HarnessLiveGate.Allowed("CCS_HARNESS_CAMPAIGN", HarnessLiveGate.CampaignKey),
            "допуск не дан (CCS_HARNESS_CAMPAIGN!=1 и в " + HarnessLiveGate.RelativePath
            + " нет секции campaign) — живая кампания замеров не выполняется");

        var cfg = HarnessLiveGate.Section(
            HarnessLiveGate.Config(), HarnessLiveGate.CampaignKey);
        var series = HarnessLiveCampaign.ResolveSeries(
            Environment.GetEnvironmentVariable("CCS_HARNESS_CAMPAIGN_SERIES"), cfg);
        // Нет series — Skip, а не исключение: остаточный допуск без параметров не должен
        // ронять локальный прогон (C7).
        Skip.If(series.Length == 0,
            "допуск кампании есть, но серии не заданы (CCS_HARNESS_CAMPAIGN_SERIES или "
            + "ключ series секции campaign live.json) — кампания не выполняется");
        static string[] Split(string? value) => (value ?? "")
            .Split(',', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries);
        var cases = Split(Environment.GetEnvironmentVariable("CCS_HARNESS_CAMPAIGN_CASES"));
        if (cases.Length == 0) cases = HarnessLiveGate.Strings(cfg, "cases");
        var caseFilter = cases.Length == 0 ? null : cases.ToHashSet(StringComparer.Ordinal);
        var output = Environment.GetEnvironmentVariable("CCS_HARNESS_CAMPAIGN_OUT")
            ?? HarnessLiveGate.String(cfg, "output")
            ?? HarnessLiveCampaign.DefaultOutputPath();
        var logPath = Environment.GetEnvironmentVariable("CCS_HARNESS_CAMPAIGN_LOG")
            ?? HarnessLiveGate.String(cfg, "log") ?? "";
        var version = Environment.GetEnvironmentVariable("CCS_HARNESS_CAMPAIGN_VERSION")
            ?? HarnessLiveGate.String(cfg, "version");
        if (string.IsNullOrWhiteSpace(version))
            version = "h6p-live-" + DateTimeOffset.UtcNow.ToString("yyyyMMddTHHmmssZ");
        var warmups = Environment.GetEnvironmentVariable("CCS_HARNESS_CAMPAIGN_WARMUPS") is { } w
            ? w != "0"
            : HarnessLiveGate.Bool(cfg, "warmups") ?? true;

        var set = HarnessCaseSet.Load();
        await using var surface = new HarnessCcsRealSurface(new HarnessRealStandOptions
        {
            LeaseBook = new StandLeaseBook(),
            RootDirectory = HarnessLiveGate.String(cfg, "rootDirectory"),
            KeepRoot = Environment.GetEnvironmentVariable("CCS_HARNESS_KEEP_ROOT") == "1"
                || HarnessLiveGate.Bool(cfg, "keepRoot") == true,
        });

        // Повтор §5 против эталона: карта «сценарий × режим → эталон прошёл» из строк
        // claude-code, уже опубликованных в файле замера. Нет базовых строк — повторов нет.
        var rerunBaseline = Environment.GetEnvironmentVariable("CCS_HARNESS_CAMPAIGN_RERUN_BASELINE") is { } rb
            ? rb != "0"
            : HarnessLiveGate.Bool(cfg, "rerunBaseline") ?? true;
        var baseline = rerunBaseline ? HarnessLiveCampaign.LoadBaselinePassed(output, "claude-code") : null;

        var outcome = await HarnessLiveCampaign.RunAsync(
            surface, set, series, caseFilter, output, logPath, version!, warmups,
            line => Console.WriteLine(line), baseline);

        outcome.Planned.Should().BeGreaterThan(0, "план кампании не пуст");
        outcome.Series.Should().Equal(series);
        // Провалы движков — измерение, а не падение кампании: тест падает только если ни одна
        // строка не опубликована (инфраструктура стенда), а не из-за Failed конкретного сценария.
        outcome.Written.Should().BeGreaterThan(0,
            "кампания должна опубликовать хотя бы одну валидную строку: " + string.Join("; ", outcome.Problems.Take(5)));
    }
}

/// <summary>Допуск живых тестов по секциям live.json и чистые правила кампании (C7–C10):
/// ключ одной секции открывает только свой тест, файл без ключа тест не включает, серии
/// кампании берутся из env или секции, повтор §5 — только Failed, база эталона — последняя
/// версия прогона. Без сети и живых движков.</summary>
public sealed class HarnessLiveCampaignGateTests
{
    private static JsonObject Json(string text) => JsonNode.Parse(text)!.AsObject();

    [Fact]
    public void ДопускLiveJson_СекцияОткрываетТолькоСвойТест()
    {
        var cfg = Json("""
            {
              "campaign": { "series": ["claude-code"] },
              "codemodeCalibration": true
            }
            """);

        HarnessLiveGate.Enabled("", cfg, HarnessLiveGate.CampaignKey).Should().BeTrue(
            "секция campaign даёт допуск кампании");
        HarnessLiveGate.Enabled("", cfg, HarnessLiveGate.CalibrationKey).Should().BeFalse(
            "секция campaign не открывает калибровку пяти серий");
        HarnessLiveGate.Enabled("", cfg, HarnessLiveGate.CodeModeKey).Should().BeTrue(
            "ключ codemodeCalibration открывает только калибровку Code Mode (плоский формат true)");
    }

    [Fact]
    public void ДопускLiveJson_ФайлБезКлючаНеВключаетТесты()
    {
        // Плоский файл старого формата (series и т.п. в корне, без ключей тестов) больше
        // не открывает ни один живой тест: иначе остаточный файл запускал бы все три.
        var cfg = Json("""
            { "series": ["claude-code"], "output": "docs/research/harness-runs.jsonl" }
            """);
        foreach (var key in new[]
                 {
                     HarnessLiveGate.CampaignKey, HarnessLiveGate.CalibrationKey,
                     HarnessLiveGate.CodeModeKey,
                 })
            HarnessLiveGate.Enabled("", cfg, key).Should().BeFalse(
                $"файл без ключа {key} не включает соответствующий тест");

        HarnessLiveGate.Enabled("", Json("{}"), HarnessLiveGate.CampaignKey).Should().BeFalse(
            "пустой файл допуска ничего не открывает");
        HarnessLiveGate.Enabled("", Json("""{ "campaign": false }"""), HarnessLiveGate.CampaignKey)
            .Should().BeFalse("ключ false — допуск не дан");
    }

    [Fact]
    public void ДопускLiveJson_EnvОткрываетТолькоТестСвоейПеременной()
    {
        HarnessLiveGate.Enabled("1", null, HarnessLiveGate.CalibrationKey).Should().BeTrue(
            "переменная окружения без файла тоже даёт допуск");
        HarnessLiveGate.Enabled("0", null, HarnessLiveGate.CalibrationKey).Should().BeFalse(
            "переменная != 1 допуска не даёт");
        HarnessLiveGate.Enabled(null, null, HarnessLiveGate.CampaignKey).Should().BeFalse(
            "ни переменной, ни файла — нет допуска");
    }

    [Fact]
    public void ДопускLiveJson_ФайлИщетсяПодъемомИОткрываетТолькоСвойКлюч()
    {
        var root = Path.Combine(Path.GetTempPath(), "h6p-gate-" + Guid.NewGuid().ToString("N"));
        var nested = Path.Combine(root, "a", "b");
        try
        {
            Directory.CreateDirectory(Path.Combine(root, ".cc-attachments", "h6p"));
            File.WriteAllText(
                Path.Combine(root, ".cc-attachments", "h6p", "live.json"),
                """{ "calibration": { "calibrationSeries": ["qwen-code/tools.eager"] } }""");

            var cfg = HarnessLiveGate.Config(new DirectoryInfo(nested));
            cfg.Should().NotBeNull("допуск ищется подъёмом от каталога теста");
            HarnessLiveGate.Enabled("", cfg, HarnessLiveGate.CalibrationKey).Should().BeTrue();
            HarnessLiveGate.Enabled("", cfg, HarnessLiveGate.CampaignKey).Should().BeFalse(
                "секция calibration не открывает кампанию");
            HarnessLiveGate.Strings(
                    HarnessLiveGate.Section(cfg, HarnessLiveGate.CalibrationKey), "calibrationSeries")
                .Should().Equal("qwen-code/tools.eager");
        }
        finally
        {
            if (Directory.Exists(root)) Directory.Delete(root, recursive: true);
        }
    }

    [Fact]
    public void СерииКампании_EnvПриоритетнееСекции_ПустоятоБезИсключения()
    {
        var section = Json("""{ "series": ["qwen-code/tools.eager"] }""");
        HarnessLiveCampaign.ResolveSeries(null, section)
            .Should().Equal(new[] { "qwen-code/tools.eager" }, "серия берётся из секции campaign");
        HarnessLiveCampaign.ResolveSeries("opencode-v2/code-mode,claude-code", section)
            .Should().Equal(new[] { "opencode-v2/code-mode", "claude-code" },
                "переменная окружения приоритетнее секции");
        HarnessLiveCampaign.ResolveSeries(null, Json("{}"))
            .Should().BeEmpty("нет series — пусто, а вызывающий тест делает Skip, не исключение");
    }

    [Fact]
    public void ПовторS5_ТолькоПровалКандидатаПриПройденномЭталое()
    {
        HarnessLiveCampaign.ShouldRerun(HarnessRunVerdict.Failed, baselinePassed: true)
            .Should().BeTrue("расхождение «кандидат Failed, эталон Success»");
        HarnessLiveCampaign.ShouldRerun(HarnessRunVerdict.Failed, baselinePassed: false)
            .Should().BeFalse("эталон сам провалил — не расхождение");
        HarnessLiveCampaign.ShouldRerun(HarnessRunVerdict.Success, baselinePassed: true)
            .Should().BeFalse("успех повтора не требует");
        HarnessLiveCampaign.ShouldRerun(HarnessRunVerdict.Invalid, baselinePassed: true)
            .Should().BeFalse("Invalid — не провал движка, повтор не положен");
        HarnessLiveCampaign.ShouldRerun(HarnessRunVerdict.Rejected, baselinePassed: true)
            .Should().BeFalse("Rejected — не провал движка, повтор не положен");
    }

    [Fact]
    public void БазаЭталона_БерётПоследнююВерсиюНезависимоОтПорядкаЗаписи()
    {
        var path = Path.Combine(Path.GetTempPath(), "h6p-base-" + Guid.NewGuid().ToString("N") + ".jsonl");
        try
        {
            static string Row(string version, string caseId, string mode, string verdict,
                int attempt = 1, string series = "claude-code") =>
                new JsonObject
                {
                    ["runVersion"] = version,
                    ["series"] = series,
                    ["caseId"] = caseId,
                    ["cacheMode"] = mode,
                    ["attempt"] = attempt,
                    ["phase"] = "measured",
                    ["verdict"] = verdict,
                }.ToJsonString();

            // Новая версия записана раньше старой: зачёт должен идти по версии, а не по
            // порядку строк (C10).
            File.WriteAllLines(path,
            [
                Row("h6p-20261215T0900Z", "definition", "cold", "Failed"),
                Row("h6p-20261215T0900Z", "definition", "warm", "Success"),
                Row("h6p-20261215T0148Z", "definition", "cold", "Success"),
                Row("h6p-20261215T0148Z", "definition", "warm", "Success"),
                Row("h6p-20261215T0148Z", "note-update", "cold", "Success", attempt: 2),
                Row("h6p-20261215T0148Z", "note-update", "warm", "Success",
                    series: "qwen-code/tools.eager"),
            ]);

            var map = HarnessLiveCampaign.LoadBaselinePassed(path, "claude-code");
            map[("definition", "cold")].Should().BeFalse(
                "побеждает последняя версия эталона, даже если записана первой");
            map[("definition", "warm")].Should().BeTrue();
            map.Should().NotContainKey(("note-update", "cold"),
                "строка попытки 2 базой повтора не считается");
            map.Should().NotContainKey(("note-update", "warm"),
                "строка другой серии в базу эталона не входит");
        }
        finally
        {
            if (File.Exists(path)) File.Delete(path);
        }
    }

    [Fact]
    public void ФайлПубликацииПоУмолчанию_ПривязанККорнюДерева()
    {
        var path = HarnessLiveCampaign.DefaultOutputPath();
        Path.IsPathRooted(path).Should().BeTrue(
            "дефолтный output не зависит от CWD тестового хоста (C10)");
        path.Replace('\\', '/').Should().EndWith("docs/research/harness-runs.jsonl");
        File.Exists(path).Should().BeTrue("файл замера лежит в дереве репозитория");
    }

    [Fact]
    public void РеестрКлючей_ВозобновлениеНеПовторяетЗаписанныеСтроки()
    {
        var path = Path.Combine(Path.GetTempPath(), "h6p-ledger-" + Guid.NewGuid().ToString("N") + ".jsonl");
        try
        {
            var recorded = HarnessRunLedger.KeyOf(
                "h6p-20261215T0715Z", "qwen-code/tools.eager", "definition", "cold", 1);
            File.WriteAllText(path, new JsonObject
            {
                ["runVersion"] = "h6p-20261215T0715Z",
                ["series"] = "qwen-code/tools.eager",
                ["caseId"] = "definition",
                ["cacheMode"] = "cold",
                ["attempt"] = 1,
                ["verdict"] = "Failed",
            }.ToJsonString() + "\n");

            var ledger = new HarnessRunLedger();
            ledger.SeedFromFile(path).Should().Be(1, "один ключ прочитан из файла замера");
            ledger.TryReserve(recorded, out var reason).Should().BeFalse(
                "записанная строка при возобновлении не бронируется заново (C8)");
            reason.Should().Contain("уже записан в файл замера");

            ledger.TryReserve(
                    HarnessRunLedger.KeyOf("h6p-20261215T0715Z", "qwen-code/tools.eager", "edit-small", "cold", 1),
                    out _)
                .Should().BeTrue("новый ключ бронируется как обычно");
        }
        finally
        {
            if (File.Exists(path)) File.Delete(path);
        }
    }
}
