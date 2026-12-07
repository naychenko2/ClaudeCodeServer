using ClaudeHomeServer.Services.Composition;

namespace ClaudeHomeServer.Services.TestRuns;

// Настройки прогона (секция TestRuns). Потолок прогона обязан быть МЕНЬШЕ MCP_TOOL_TIMEOUT
// хода (600 с, ClaudeSession): ответ модели должен успеть уйти до того, как CLI оборвёт вызов.
// В потолок входит и ожидание очереди сборок.
public sealed class TestRunsOptions
{
    // Потолок прогона — тот же, что у шва предгейта: число живёт в Core (RunBudget),
    // вертикаль берёт его оттуда, чтобы два потолка не разошлись молча.
    public const int DefaultCeilingSeconds = RunBudget.MaxSeconds;
    public const int DefaultMaxResultBytes = 10240;

    public int CeilingSeconds { get; init; } = DefaultCeilingSeconds;

    // Потолок текста ответа модели (UTF-8 байты)
    public int MaxResultBytes { get; init; } = DefaultMaxResultBytes;

    // Сколько последних строк вывода отдать в черновом итоге
    public int TailLines { get; init; } = 40;

    // Монолит без filter идёт N процессами параллельно (TestShards); 1 — одним. При AdaptiveShards
    // это ПОТОЛОК: N выбирает AdaptiveShards.Choose по load1 и запасу памяти (MemAvailable и slice) на каждый прогон; без него —
    // само N, как раньше. Слот BuildConcurrencyGate у прогона всё равно один: рост N — это рост пика RSS
    public const int DefaultMonolithShards = TestRuns.AdaptiveShards.DefaultMax;
    public int MonolithShards { get; init; } = DefaultMonolithShards;

    // false — фиксированное N = MonolithShards (откат без пересборки: false и MonolithShards 3)
    public bool AdaptiveShards { get; init; } = true;

    // Полосы прогона решения (.slnx без filter): A/H/N — см. TestRunService.RunLanesAsync.
    // false — прежний путь одним процессом (откат без пересборки)
    public bool SolutionLanes { get; init; } = true;

    // Потолок шардов полосы A — свой, НЕ MonolithShards: решение полосы (23,5k быстрых тестов)
    // втрое больше монолита, потолок 5 оставлял шарду ~550 с работы. 8 — решение Егора по
    // развилке В2-P2 (2026-12-07); формула AdaptiveShards та же, потолок по памяти и ядрам
    // отрезает лишнее сам. Монолитный MonolithShards=5 (В2-F) не трогается
    public const int DefaultSolutionLaneShards = 8;
    public int SolutionLaneShards { get; init; } = DefaultSolutionLaneShards;

    // Цель монолита относительно корня дерева (каталог проекта; его .csproj — тоже он)
    public const string DefaultMonolithTarget = "backend/ClaudeHomeServer.Tests";
    public string? MonolithTarget { get; init; } = DefaultMonolithTarget;

    // Каталог памяти прошлых сборок (BuildRunMemory) — в data сервера, вне рабочих деревьев
    // агентов; null — память не ведётся (сборка идёт с оценкой по XML). Из конфига не читается
    public string? MemoryDirectory { get; init; }

    // Каталог журнала полных прогонов (FullRunLedger, В2-G1) — data/test-runs; null — учёт
    // не ведётся. Из конфига не читается, вычисляется в From как MemoryDirectory
    public string? FullRunsDirectory { get; init; }

    public static TestRunsOptions From(IConfiguration config)
    {
        var options = config.GetSection("TestRuns").Get<TestRunsOptions>() ?? new TestRunsOptions();
        var dataDir = Path.GetDirectoryName(Path.GetFullPath(
            config["DataPath"] ?? Path.Combine(AppContext.BaseDirectory, "data", "projects.json")))!;
        // Мусор из конфига не должен снять потолок: без него прогон пережил бы обрыв CLI
        return new TestRunsOptions
        {
            CeilingSeconds = options.CeilingSeconds is > 0 and <= DefaultCeilingSeconds
                ? options.CeilingSeconds : DefaultCeilingSeconds,
            MaxResultBytes = options.MaxResultBytes > 0 ? options.MaxResultBytes : DefaultMaxResultBytes,
            TailLines = options.TailLines > 0 ? options.TailLines : 40,
            MonolithShards = Math.Clamp(options.MonolithShards, 1, TestShards.MaxShards),
            AdaptiveShards = options.AdaptiveShards,
            SolutionLanes = options.SolutionLanes,
            // Потолок полосы A отдельный: TestShards.MaxShards=6 — жёсткий предел монолита
            // (пик RSS с Host-классами), fast-шарды полосы легче и живут под своим числом
            SolutionLaneShards = Math.Clamp(options.SolutionLaneShards, 1, 16),
            MonolithTarget = options.MonolithTarget,
            MemoryDirectory = Path.Combine(dataDir, BuildRunMemory.DirName),
            FullRunsDirectory = Path.Combine(dataDir, "test-runs"),
        };
    }
}
