using System.Diagnostics;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using ClaudeHomeServer.Services.Execution;

namespace ClaudeHomeServer.Services.TestRuns;

// Движок прогона тестов (run_tests). Запуск только через среду проекта
// (ILauncherFactory.ForProject): local — scope в ccs-agents.slice, container — docker-песочница.
//
// Три вида прогона (TestRunKind):
//  • dotnet: `dotnet build` → `dotnet test --list-tests --no-build` (общее число тестов для
//    честного процента) → `dotnet test --no-build` с логгерами console;normal и TRX;
//  • vitest: `vitest list --filesOnly` (общее число файлов, ~1 с) → `vitest run` с репортерами
//    default (строка на файл — прогресс) и json (итог);
//  • Playwright: проверка, что стенд отвечает (только local и только без webServer в конфиге —
//    с ним стенд поднимает сам Playwright) → `playwright test` с репортерами list (число тестов
//    первой строкой — процент сразу) и json (итог).
// node-инструменты запускаются `node <bin пакета>` из ближайшего node_modules от каталога
// прогона вверх до корня дерева (FindNodeBin: монорепа поднимает пакеты в корень), а НЕ через
// npx: на Windows npx — это npx.cmd, то есть cmd.exe /c, и аргумент с «&» стал бы второй
// командой. Весь вывод всех фаз пишется в .cc-attachments/test-runs/{runId}/console.log, отчёты
// (TRX, report.json) — туда же; модели уходит сводка под потолком MaxResultBytes.
//
// Инварианты:
//  • dotnet: все spec Heavy, и прогон держит ОДИН слот BuildConcurrencyGate на весь конвейер:
//    отдать слот между фазами — значит пустить чужую сборку в середину прогона. Монолит без
//    filter идёт фазой прогона N процессами (TestShards, TestRuns:MonolithShards) под ТЕМ ЖЕ
//    слотом: второго семафора нет, классы шардов — из того же --list-tests. vitest встаёт в
//    гейт только прогоном и только когда файлов много (VitestHeavyFiles): воркеров у него по
//    числу файлов, до ядер−1. Playwright вне гейта (workers: 1, один браузер);
//  • свой TurnId на каждый процесс из единственного генератора (ProcessTurnIds): без метки
//    kill docker-клиента не трогает процесс в контейнере;
//  • отмена (обрыв HTTP-вызова = «Стоп» или таймаут CLI) и серверный потолок гасят ДЕРЕВО
//    процесса текущей фазы через launcher.Kill; потолок общий на конвейер вместе с очередью;
//  • одно рабочее дерево — один прогон: два dotnet test подерутся за obj/bin;
//  • ни один аргумент, пришедший от модели, не начинается с «-» или «@»: позиционный аргумент
//    с «-» стал бы опцией, а «@файл» dotnet раскрывает в опции из файла (response-файл).
public sealed partial class TestRunService
{
    // Подкаталог артефактов внутри .cc-attachments рабочего дерева
    public const string ArtifactsSubdir = "test-runs";

    // Сколько имён упавших по консоли держать на случай обрыва (отчёта тогда нет)
    private const int MaxConsoleFailures = 50;

    // Потолок кандидатов в ошибки сборки: точный разбор берёт первые 20 без повторов, а лог
    // сборки с тысячами ошибок не должен копиться в памяти целиком (L-c)
    internal const int MaxBuildErrorCandidates = 2000;

    // Отчёт больше этого сервер в память не читает — модель дочитает файл сама (L-c)
    public const long MaxReportBytes = 32L * 1024 * 1024;

    // С какого числа файлов прогон vitest тяжёлый. Замер 2026-10-02 (vitest 4.1.9, 16 ядер):
    // два файла — пик 407 МБ на четыре процесса node (npx, главный, два воркера); воркер
    // поднимается на файл, до ядра−1, так что полный прогон — это уже гигабайты
    public const int VitestHeavyFiles = 4;

    // Исполняемые скрипты пакетов относительно каталога прогона
    public const string VitestBin = "node_modules/vitest/vitest.mjs";
    public const string PlaywrightBin = "node_modules/@playwright/test/cli.js";

    // Имя JSON-отчёта vitest/Playwright в папке артефактов
    public const string JsonReportName = "report.json";

    // Переменные окружения, которые модель может передать Playwright. Учётка e2e и адрес
    // стенда; адрес — только loopback (проверяет TestsToolset): сервер стучится по нему сам
    public static readonly IReadOnlySet<string> PlaywrightEnvKeys =
        new HashSet<string>(StringComparer.Ordinal) { "PLAYWRIGHT_BASE_URL", "E2E_USER", "E2E_PASS" };

    private readonly ILauncherFactory _launchers;
    private readonly TestRunsOptions _options;
    // Общий конвейер фаз: блокировка дерева, гейт, потолок, процесс фазы
    private readonly PhasePipeline _pipeline;
    private readonly TimeSpan _progressInterval;
    private readonly Func<Uri, CancellationToken, Task<bool>> _standProbe;
    // Снимок машины для числа шардов (AdaptiveShards); тесты подменяют чтение /proc
    private readonly Func<MachineSnapshot?> _machine;
    // Журнал полных прогонов до L2 (В2-G1); тесты подставляют свой
    private readonly FullRunLedger _fullRuns;

    public TestRunService(ILauncherFactory launchers, TestRunsOptions options)
        : this(launchers, options, new PhasePipeline()) { }

    // DI: конвейер — синглтон подсистемы, блокировка дерева общая с другими его движками
    public TestRunService(ILauncherFactory launchers, TestRunsOptions options, PhasePipeline pipeline)
        : this(launchers, options, pipeline, progressInterval: null, standProbe: null) { }

    // Для тестов: свой экземпляр гейта вместо процесс-глобального, короткая пауза на выход,
    // свой шаг прогресса (по умолчанию — не чаще раза в секунду) и своя проверка стенда
    internal TestRunService(ILauncherFactory launchers, TestRunsOptions options,
        BuildConcurrencyGate? gate, TimeSpan exitGrace, TimeSpan? progressInterval = null,
        Func<Uri, CancellationToken, Task<bool>>? standProbe = null, Func<MachineSnapshot?>? machine = null,
        FullRunLedger? fullRuns = null)
        : this(launchers, options, new PhasePipeline(gate, exitGrace), progressInterval, standProbe, machine, fullRuns) { }

    // Для тестов: общий конвейер с движком сборки (отпечатки сборок — его) и свой снимок машины
    internal TestRunService(ILauncherFactory launchers, TestRunsOptions options, PhasePipeline pipeline,
        TimeSpan? progressInterval, Func<Uri, CancellationToken, Task<bool>>? standProbe,
        Func<MachineSnapshot?>? machine = null, FullRunLedger? fullRuns = null)
    {
        _launchers = launchers;
        _options = options;
        _pipeline = pipeline;
        _progressInterval = progressInterval ?? TimeSpan.FromSeconds(1);
        _standProbe = standProbe ?? ProbeStandAsync;
        // Шарды идут в scope под Execution:Isolation:Slice — его запас памяти и меряем, а не только хост
        _machine = machine ?? (() => AdaptiveShards.Read(slice: IsolationOptions.Instance.Enabled
            ? IsolationOptions.Instance.Slice : null));
        // Журнал полных прогонов: свой на экземпляр (локи у ledger статические — на путь файла)
        _fullRuns = fullRuns ?? new FullRunLedger(launchers);
    }

    // Число шардов монолита: по нагрузке машины под потолком MonolithShards или само MonolithShards
    internal (int Shards, string? Reason) ShardCount()
    {
        if (!_options.AdaptiveShards) return (_options.MonolithShards, null);
        var (n, reason) = AdaptiveShards.Choose(_machine(), _options.MonolithShards,
            ShardPeakMemory.Load(_options.MemoryDirectory));
        return (n, reason);
    }

    // Потолок шардов полосы A — свой (TestRuns:SolutionLaneShards, 8): решение полосы (23,5k
    // быстрых тестов) втрое больше монолита, потолок монолита 5 оставлял шарду ~550 с работы
    // (разбор В2-P2 2026-12-07). Формула AdaptiveShards та же, но снимок машины с ПОПРАВКОЙ:
    // рядом идут полосы H и N — по одному процессу, каждый держит бюджет одного шарда
    // (CoresPerShard ядер и ShardMem памяти), и формула не должна считать их ядра и память
    // свободными (разбор R-В2-P2 2026-12-07: без поправки суммарно N×12 потоков + host-сборки + N)
    internal (int Shards, string? Reason) ShardCountForLanes()
    {
        if (!_options.AdaptiveShards) return (_options.SolutionLaneShards, null);
        var peak = ShardPeakMemory.Load(_options.MemoryDirectory);
        var (n, reason) = AdaptiveShards.Choose(MachineForLanes(peak), _options.SolutionLaneShards, peak);
        return (n, reason);
    }

    // Снимок машины для полос: из доступных ядер и памяти вычтен бюджет соседних полос H и N.
    // Валюта бюджета — шард: H (один testhost, 12 потоков xunit) и N (один node vitest) по
    // фактуре сопоставимы с шардом полосы A, измерений по ним нет — берём те же CoresPerShard
    // и ShardMem. После -m:1 в H это честно: там ровно один testhost, его память в бюджете
    private MachineSnapshot? MachineForLanes(long? peakPerShard)
    {
        if (_machine() is not { } s) return null;
        var cores = 2 * AdaptiveShards.CoresPerShard; // H + N
        var mem = 2 * AdaptiveShards.ShardMem(peakPerShard); // H + N
        return s with
        {
            Cpus = Math.Max(1, s.Cpus - cores),
            MemAvailableBytes = Math.Max(0, s.MemAvailableBytes - mem),
            CgroupFreeBytes = s.CgroupFreeBytes is { } cg ? Math.Max(0, cg - mem) : null,
        };
    }

    public TestRunsOptions Options => _options;

    // Конвейер этого движка — для проверки, что он общий со сборкой
    internal PhasePipeline Pipeline => _pipeline;

    // Потолок длины фильтра: он едет одним аргументом ArgumentList, без shell, но бесконечная
    // строка — это мусор, а не выражение фильтра
    public const int MaxFilterLength = 2048;

    // Аргумент от модели, который процесс прочёл бы как опцию или response-файл
    public static bool LooksLikeOption(string? value) =>
        value is not null && value.TrimStart() is { Length: > 0 } trimmed && (trimmed[0] == '-' || trimmed[0] == '@');

    public static string KindName(TestRunKind kind) => kind switch
    {
        TestRunKind.Vitest => "vitest",
        TestRunKind.Playwright => "Playwright",
        _ => "dotnet",
    };

    // Каталог процесса: корень дерева для dotnet (цель — аргументом), каталог-цель для node.
    // Буква диска — заглавная: vite/vitest на Windows с cwd «c:\…» грузят модуль vitest дважды
    // (c:/… и C:/… — разные id модуля), и КАЖДЫЙ файл падает «Cannot read properties of
    // undefined (reading 'config')» / «Vitest failed to find the runner» (бой 2026-10-02: корень
    // проекта записан как «c:\GIT\…»). Маппер путей песочницы префикс хоста сравнивает без
    // учёта регистра — для container это безразлично
    internal static string ProcessDirectory(TestRunRequest request) => UpperDriveLetter(
        request.Kind == TestRunKind.Dotnet || string.IsNullOrEmpty(request.Target)
            ? request.WorkingDirectory
            : Path.Combine(request.WorkingDirectory, request.Target));

    internal static string UpperDriveLetter(string path) =>
        path.Length >= 2 && path[1] == ':' && char.IsAsciiLetterLower(path[0])
            ? char.ToUpperInvariant(path[0]) + path[1..]
            : path;

    // spec фазы конвейера. Аргументы — отдельными элементами Args (ArgumentList): ни shell, ни
    // склейки строки нет. Папка результатов — ОТНОСИТЕЛЬНО каталога процесса: путь одинаково
    // верен на хосте и в песочнице (без маппинга путей)
    internal static ProcessSpec BuildSpec(TestRunPhase phase, TestRunRequest request, string turnId,
        string resultsDirectory, bool heavy = true, string trxPrefix = "results",
        string? maxCpuCount = null) => request.Kind switch
    {
        TestRunKind.Vitest => VitestSpec(phase, request, turnId, resultsDirectory, heavy),
        TestRunKind.Playwright => PlaywrightSpec(request, turnId, resultsDirectory),
        _ => DotnetSpec(phase, request, turnId, resultsDirectory, trxPrefix, maxCpuCount),
    };

    // Потолок параллельных проектов MSBuild — а значит, и одновременных testhost при прогоне
    // решения. Лимит из backend/Directory.Build.rsp (-maxcpucount:6) здесь НЕ работает: dotnet
    // test/build сам передаёт MSBuild голый `-maxcpucount` (= все ядра), и он перебивает файл.
    // Явный ключ в командной строке перебивает уже его (замер 2026-10-19: без ключа 24 testhost
    // и ~5,8 GB пика, с ключом — 6 и ~3,6 GB). Число держим равным значению в .rsp.
    internal const string MaxCpuCountArg = "-m:6";

    // Строго одна xunit-сборка за раз в полосе H: Host/Integration поднимают стенд на общих
    // портах и redis — параллельные host-сборки дают ровно тот класс флаков, от которого
    // защищает «по одному testhost» (замер 2026-12-07: -m:6 давал 6 одновременных vstest из 40
    // сборок, лог .cc-attachments/test-runs/20261207-163359-8afbd7)
    internal const string LaneMaxCpuCountArg = "-m:1";

    private static ProcessSpec DotnetSpec(TestRunPhase phase, TestRunRequest request, string turnId,
        string resultsDirectory, string trxPrefix, string? maxCpuCount = null)
    {
        var args = new List<string> { phase == TestRunPhase.Build ? "build" : "test" };
        if (!string.IsNullOrWhiteSpace(request.Target)) args.Add(request.Target);
        args.Add(maxCpuCount ?? MaxCpuCountArg);
        if (phase != TestRunPhase.Build)
        {
            args.Add("--no-build");
            if (phase == TestRunPhase.List) args.Add("--list-tests");
            // --list-tests учитывает --filter (проверено на vstest .NET 10): процент честный
            if (!string.IsNullOrWhiteSpace(request.Filter))
            {
                args.Add("--filter");
                args.Add(request.Filter);
            }
        }
        if (phase == TestRunPhase.Test)
        {
            args.AddRange(["--logger", "console;verbosity=normal",
                // Префикс, а не LogFileName: у решения с несколькими тестовыми проектами одно
                // имя файла перезаписалось бы, префикс даёт по файлу на сборку
                // Шарды пишут одновременно: у каждого свой префикс, иначе имена по секундам совпали бы
                "--logger", $"trx;LogFilePrefix={trxPrefix}",
                "--results-directory", resultsDirectory]);
        }
        return Spec("dotnet", args, request, turnId, heavy: true, new Dictionary<string, string>
        {
            // Разборщикам вывода нужен английский: локализованный «Пройден» не разобрать
            ["DOTNET_CLI_UI_LANGUAGE"] = "en",
            ["DOTNET_NOLOGO"] = "1",
        }) with
        {
            // Узлы MSBuild и компилятор — только свои (ProcessSpec.PrivateBuildNodes); фазы
            // list/test идут с --no-build, так что реюз между фазами ничего не давал
            PrivateBuildNodes = true,
        };
    }

    // vitest без TTY: CI=1 — строка на файл, без перерисовки; NO_COLOR — без ANSI
    private static ProcessSpec VitestSpec(TestRunPhase phase, TestRunRequest request, string turnId,
        string resultsDirectory, bool heavy)
    {
        var args = new List<string> { request.NodeBin ?? VitestBin };
        if (phase == TestRunPhase.List)
        {
            args.AddRange(["list", "--filesOnly"]);
            args.AddRange(request.Files);
        }
        else
        {
            args.Add("run");
            args.AddRange(request.Files);
            if (!string.IsNullOrWhiteSpace(request.Filter))
            {
                args.Add("-t");
                args.Add(request.Filter);
            }
            args.AddRange(["--reporter=default", "--reporter=json",
                $"--outputFile.json={resultsDirectory}/{JsonReportName}"]);
        }
        return Spec("node", args, request, turnId, heavy && phase == TestRunPhase.Test,
            new Dictionary<string, string> { ["CI"] = "1", ["NO_COLOR"] = "1" });
    }

    // Playwright: list — число тестов первой строкой и строка на тест; json — итог.
    // FORCE_COLOR=0 без NO_COLOR: вместе они дают предупреждение node на каждый процесс
    private static ProcessSpec PlaywrightSpec(TestRunRequest request, string turnId, string resultsDirectory)
    {
        var args = new List<string> { request.NodeBin ?? PlaywrightBin, "test" };
        args.AddRange(request.Files);
        if (!string.IsNullOrWhiteSpace(request.Filter))
        {
            args.Add("--grep");
            args.Add(request.Filter);
        }
        args.Add("--reporter=list,json");
        var env = new Dictionary<string, string>
        {
            ["FORCE_COLOR"] = "0",
            ["PLAYWRIGHT_JSON_OUTPUT_NAME"] = $"{resultsDirectory}/{JsonReportName}",
        };
        foreach (var (key, value) in request.Env)
            if (PlaywrightEnvKeys.Contains(key)) env[key] = value;
        return Spec("node", args, request, turnId, heavy: false, env);
    }

    private static ProcessSpec Spec(string fileName, List<string> args, TestRunRequest request, string turnId,
        bool heavy, Dictionary<string, string> env) => new()
    {
        FileName = fileName,
        Args = args,
        WorkingDirectory = ProcessDirectory(request),
        Env = env,
        StdioEncoding = new UTF8Encoding(false),
        RedirectStdin = false,
        Heavy = heavy,
        Track = true,
        TurnId = turnId,
        SessionId = request.SessionId,
    };

    // Прогон dotnet test (совместимость: вид берётся из запроса)
    public Task<TestRunResult> RunDotnetAsync(TestRunRequest request, Action<TestRunProgress>? progress,
        CancellationToken ct) => RunAsync(request with { Kind = TestRunKind.Dotnet }, progress, ct);

    public Task<TestRunResult> RunVitestAsync(TestRunRequest request, Action<TestRunProgress>? progress,
        CancellationToken ct) => RunAsync(request with { Kind = TestRunKind.Vitest }, progress, ct);

    public Task<TestRunResult> RunPlaywrightAsync(TestRunRequest request, Action<TestRunProgress>? progress,
        CancellationToken ct) => RunAsync(request with { Kind = TestRunKind.Playwright }, progress, ct);

    // Точка входа: полный прогон решения (В2-G1) — строка в data/test-runs/full-runs.jsonl
    // и флаг «отклонение от процесса» на результате. Учтён любой исход, включая ранний
    // отказ (refused): попытка полного прогона — тоже данные для метрики. Сбой записи
    // прогон не роняет (глотается в ledger), флаг ставится независимо от неё
    public async Task<TestRunResult> RunAsync(TestRunRequest request, Action<TestRunProgress>? progress,
        CancellationToken ct)
    {
        var result = await RunCoreAsync(request, progress, ct);
        if (!FullSolutionRun.IsFull(request)) return result;
        _fullRuns.Append(_options.FullRunsDirectory, request.SessionId, request.WorkingDirectory,
            request.Target!, result);
        return result with { FullSolutionRun = true };
    }

    // Прогон конвейером. progress — живые фазы для карточки инструмента
    // (queued / build / list / running); исключения из колбэка не глотаются молча —
    // вызывающий обязан сделать его безопасным (тулсет шлёт fire-and-forget).
    private async Task<TestRunResult> RunCoreAsync(TestRunRequest request, Action<TestRunProgress>? progress,
        CancellationToken ct)
    {
        if (Validate(request) is { } refusal) return Refused(request, refusal);

        using var treeLock = _pipeline.TryLockTree(request.WorkingDirectory, Family(request.Kind));
        if (treeLock is null)
            return Refused(request, "В этом дереве уже идёт прогон тестов или сборка того же рантайма — "
                + "дождись его конца: два процесса подерутся за общие артефакты (obj/bin у dotnet, "
                + "node_modules и dist у node)." + PhasePipeline.BusyWaitHint);

        var launcher = _launchers.ForProject(request.Project);
        // Стенд из webServer конфига Playwright поднимает сам — проверять заранее нечего
        if (request.Kind == TestRunKind.Playwright && !launcher.IsSandboxed && !ConfigStartsWebServer(request)
            && await StandRefusalAsync(request, ct) is { } down)
            return Refused(request, down);

        // Папка за ссылкой (InTree=false): процесс пишет результаты своими правами, как и без
        // нас, а хост туда не пишет лог и не читает отчёты — сводка только по выводу
        var artifacts = PhasePipeline.CreateArtifacts(request.WorkingDirectory, ArtifactsSubdir);
        // Аргумент папки результатов — относительно каталога процесса (у node — каталог цели)
        var results = Path.GetRelativePath(ProcessDirectory(request), artifacts.Full).Replace('\\', '/');
        using var run = new RunState(this, request.Kind, PhasePipeline.OpenLog(request.WorkingDirectory, artifacts),
            progress, artifacts.InTree ? artifacts.Relative : null, results);
        return request.Kind switch
        {
            TestRunKind.Vitest => await RunVitestPipelineAsync(launcher, request, run, artifacts, ct),
            TestRunKind.Playwright => await RunPlaywrightPipelineAsync(launcher, request, run, artifacts, ct),
            _ => await RunDotnetPipelineAsync(launcher, request, run, artifacts, ct),
        };
    }

    private static TestRunResult Refused(TestRunRequest request, string reason) =>
        TestRunResult.Refused(reason) with { Kind = request.Kind };

    // Семейство замка дерева по виду прогона: dotnet и vitest/Playwright не дерутся за общие
    // артефакты (obj/bin против node_modules и dist) и в одном дереве идут одновременно
    internal static string Family(TestRunKind kind) => kind switch
    {
        TestRunKind.Dotnet => PhasePipeline.DotnetFamily,
        _ => PhasePipeline.NodeFamily,
    };

    // Второй рубеж к проверкам тулсета: ни одного аргумента-опции и response-файла в процесс
    internal static string? Validate(TestRunRequest request)
    {
        var tool = KindName(request.Kind);
        if (LooksLikeOption(request.Target))
            return $"target не может начинаться с «-» или «@»: это была бы опция {tool} (или response-файл).";
        if (request.Filter is { Length: > MaxFilterLength })
            return $"Фильтр длиннее {MaxFilterLength} символов — сократи выражение.";
        if (LooksLikeOption(request.Filter))
            return $"filter не может начинаться с «-» или «@»: это была бы опция {tool} (или response-файл).";
        if (request.Kind == TestRunKind.Dotnet && request.Files.Count > 0)
            return "files — только для vitest и Playwright; у dotnet выбирай тесты аргументом filter.";
        if (request.Files.FirstOrDefault(f => string.IsNullOrWhiteSpace(f) || LooksLikeOption(f)) is { } bad)
            return $"Путь «{bad}» в files не может быть пустым или начинаться с «-» или «@».";
        if (request.Env.Keys.FirstOrDefault(k => request.Kind != TestRunKind.Playwright || !PlaywrightEnvKeys.Contains(k)) is { } env)
            return $"Переменная окружения {env} не из белого списка ({string.Join(", ", PlaywrightEnvKeys)}; только Playwright).";
        if (request.NodeBin is { } nodeBin && !IsNodeBinShape(nodeBin, request.Kind))
            return "Путь скрипта тестового раннера — только «../»… и путь пакета в node_modules.";
        return null;
    }

    // Скрипт пакета вида прогона относительно каталога пакета-владельца node_modules
    public static string? NodeBinOf(TestRunKind kind) => kind switch
    {
        TestRunKind.Vitest => VitestBin,
        TestRunKind.Playwright => PlaywrightBin,
        _ => null,
    };

    // Форма NodeBin: ноль и больше «../» и константа пакета — ни опции, ни абсолютного пути,
    // ни чужого скрипта: бинарь выбирает сервер, а не модель
    internal static bool IsNodeBinShape(string nodeBin, TestRunKind kind)
    {
        if (NodeBinOf(kind) is not { } bin) return false;
        var rest = nodeBin;
        while (rest.StartsWith("../", StringComparison.Ordinal)) rest = rest[3..];
        return rest == bin;
    }

    // Потолок переходов по ссылкам при проверке пути пакета: цикл ссылок не повесит вызов
    private const int MaxLinkHops = 40;

    // Ищет скрипт пакета по правилам разрешения Node: node_modules цели, затем родителей —
    // но НЕ выше корня рабочего дерева (монорепа npm/yarn/pnpm workspaces поднимает пакеты в
    // корень). Найденный путь обязан и ПОСЛЕ раскрытия ссылок лежать в дереве: pnpm кладёт пакеты
    // ссылками в node_modules/.pnpm — это легально, а ссылка наружу дерева — отказ (node исполнил
    // бы чужой код хоста). Первая найденная копия — ровно та, что взял бы сам node: дальше вверх
    // не идём и при отказе. Возвращает путь ОТНОСИТЕЛЬНО цели через «/» или null с error.
    public static string? FindNodeBin(string root, string target, TestRunKind kind, out string error)
    {
        error = "";
        if (NodeBinOf(kind) is not { } bin)
        {
            error = "Скрипт пакета есть только у vitest и Playwright.";
            return null;
        }
        var rootFull = Path.GetFullPath(root).TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
        string targetFull;
        try { targetFull = SafePath.Join(rootFull, target); }
        catch (Exception e) when (e is UnauthorizedAccessException or ArgumentException or NotSupportedException)
        {
            error = "target выходит за пределы проекта — вызов отклонён.";
            return null;
        }
        targetFull = targetFull.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);

        for (var dir = targetFull; ; dir = Path.GetDirectoryName(dir)!)
        {
            var candidate = Path.Combine(dir, bin);
            if (File.Exists(candidate))
            {
                // Worktree: node_modules — ссылка на зависимости основного дерева того же репозитория (как у FindPackageDir)
                if (!ResolvesInside(rootFull, candidate))
                {
                    var modules = Path.Combine(dir, "node_modules");
                    if (ResolvesInside(rootFull, modules))
                    {
                        error = $"{Relative(rootFull, candidate)} ведёт символической ссылкой за пределы проекта — "
                            + "такой пакет не запускаем.";
                        return null;
                    }
                    if (!LinkedModulesInRepository(rootFull, modules, bin["node_modules/".Length..]))
                    {
                        error = $"{Relative(rootFull, modules)} ведёт символической ссылкой за пределы проекта не на "
                            + "node_modules с package.json рядом в основном дереве того же репозитория, либо бинарь внутри "
                            + "неё ссылается наружу — такой пакет не запускаем.";
                        return null;
                    }
                }
                return Path.GetRelativePath(targetFull, candidate).Replace('\\', '/');
            }
            // Корень дерева — последний каталог поиска: выше лежит чужое
            if (PathComparer.Equals(dir, rootFull) || !IsInside(rootFull, dir)) break;
        }
        var shown = Relative(rootFull, targetFull);
        error = $"Ни в «{(shown.Length == 0 ? "." : shown)}», ни выше до корня проекта нет {bin} — зависимости "
            + "не установлены (npm ci / pnpm install) или это не тот каталог.";
        return null;
    }

    // Каталог node_modules с одним из пакетов (ui_probe: скрипту нужен только require('playwright'), без CLI тест-раннера).
    // Идём от цели вверх до корня дерева по правилам Node. Мягче FindNodeBin ровно в одном: сам
    // node_modules может быть ссылкой на node_modules другого каталога с package.json (так
    // scripts/worktree-setup.sh подключает зависимости основного дерева к worktree). Всё внутри
    // этого node_modules обязано в нём и оставаться. Возвращает каталог node_modules с пакетом или null
    public static string? FindPackageDir(string root, string target, IReadOnlyList<string> packages, out string error)
    {
        error = "";
        var rootFull = Path.GetFullPath(root).TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
        string targetFull;
        try { targetFull = SafePath.Join(rootFull, target); }
        catch (Exception e) when (e is UnauthorizedAccessException or ArgumentException or NotSupportedException)
        {
            error = "target выходит за пределы проекта — вызов отклонён.";
            return null;
        }
        targetFull = targetFull.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);

        for (var dir = targetFull; ; dir = Path.GetDirectoryName(dir)!)
        {
            var modules = Path.Combine(dir, "node_modules");
            var package = packages.FirstOrDefault(p => File.Exists(Path.Combine(modules, p, "package.json")));
            if (package is not null)
            {
                // Сам пакет проверяется в обеих ветках: node_modules/playwright → ссылка наружу исполнила бы чужой код
                var packagePath = Path.Combine(modules, package);
                if (ResolvesInside(rootFull, modules))
                {
                    if (ResolvesInside(rootFull, packagePath)) return modules;
                    error = $"{Relative(rootFull, packagePath)} ведёт символической ссылкой за пределы проекта — "
                        + "такой пакет не запускаем.";
                    return null;
                }
                if (LinkedModulesInRepository(rootFull, modules, package)) return modules;
                error = $"{Relative(rootFull, modules)} ведёт символической ссылкой за пределы проекта не на "
                    + "node_modules с package.json рядом в основном дереве того же репозитория — такой пакет не запускаем.";
                return null;
            }
            if (PathComparer.Equals(dir, rootFull) || !IsInside(rootFull, dir)) break;
        }
        var shown = Relative(rootFull, targetFull);
        error = $"Ни в «{(shown.Length == 0 ? "." : shown)}», ни выше до корня проекта нет пакета {string.Join(" / ", packages)} — зависимости "
            + "не установлены (npm ci / pnpm install или scripts/worktree-setup.sh) или это не тот каталог.";
        return null;
    }

    // node_modules — ссылка на каталог ТАКОГО ЖЕ имени, рядом с которым лежит package.json, внутри дерева
    // того же репозитория (основной checkout или любой его worktree), а путь внутри него (пакет или бинарь) ссылками из него не выходит
    internal static bool LinkedModulesInRepository(string rootFull, string modules, string package)
    {
        FileSystemInfo? resolved;
        try { resolved = new DirectoryInfo(modules).ResolveLinkTarget(returnFinalTarget: true); }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException) { return false; }
        if (resolved is not DirectoryInfo { Name: "node_modules", Parent: { } owner } real || !real.Exists) return false;
        var realFull = real.FullName.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
        return File.Exists(Path.Combine(owner.FullName, "package.json"))
            && RepositoryTrees(rootFull).Any(tree => IsInside(tree, RealPath(realFull)))
            && ResolvesInside(realFull, Path.Combine(real.FullName, package));
    }

    // Деревья репозитория корня (как `git worktree list`, но без запуска git): основной checkout и worktree'ы
    // из <общий .git>/worktrees/*/gitdir. .git ищется от корня вверх: корень проекта — подкаталог репозитория.
    // Нет .git ни в корне, ни выше — пусто (сам по себе корень не «репозиторий»)
    private static IEnumerable<string> RepositoryTrees(string rootFull)
    {
        try
        {
            string? commonDir = null;
            for (var dir = rootFull; dir is { Length: > 0 }; dir = Path.GetDirectoryName(dir))
            {
                var dotGit = Path.Combine(dir, ".git");
                if (Directory.Exists(dotGit)) { commonDir = dotGit; break; }
                if (File.Exists(dotGit))
                {
                    if (File.ReadAllText(dotGit).Trim() is var line && line.StartsWith("gitdir:", StringComparison.Ordinal))
                    {
                        // gitdir: <общий .git>/worktrees/<имя>
                        var gitDir = Path.GetFullPath(line["gitdir:".Length..].Trim(), dir);
                        commonDir = Path.GetDirectoryName(Path.GetDirectoryName(gitDir));
                    }
                    break;
                }
            }
            if (commonDir is null || Path.GetDirectoryName(commonDir) is not { } primary) return [];
            var trees = new List<string> { primary };
            var worktrees = Path.Combine(commonDir, "worktrees");
            if (Directory.Exists(worktrees))
                foreach (var entry in Directory.EnumerateDirectories(worktrees))
                    if (File.Exists(Path.Combine(entry, "gitdir"))
                        && Path.GetDirectoryName(File.ReadAllText(Path.Combine(entry, "gitdir")).Trim()) is { Length: > 0 } tree)
                        trees.Add(tree);
            // Реальные пути: сравнение с целью ссылки идёт по раскрытым ссылкам, а не по тому, как записан путь
            return trees.Select(t => RealPath(t.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar)));
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException or ArgumentException) { return []; }
    }

    // Путь с раскрытыми ссылками на каждом сегменте; сегмент, который не удалось раскрыть, остаётся как есть
    private static string RealPath(string path)
    {
        var full = Path.GetFullPath(path);
        var root = Path.GetPathRoot(full) ?? "";
        var current = root;
        foreach (var segment in full[root.Length..].Split(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar,
                     StringSplitOptions.RemoveEmptyEntries))
        {
            current = Path.Combine(current, segment);
            try
            {
                if (new DirectoryInfo(current).ResolveLinkTarget(returnFinalTarget: true) is { } target)
                    current = target.FullName.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
            }
            catch (Exception e) when (e is IOException or UnauthorizedAccessException) { /* не раскрылся */ }
        }
        return current;
    }

    private static readonly StringComparer PathComparer =
        OperatingSystem.IsWindows() ? StringComparer.OrdinalIgnoreCase : StringComparer.Ordinal;

    private static string Relative(string rootFull, string path) =>
        Path.GetRelativePath(rootFull, path).Replace('\\', '/') is var relative && relative == "." ? "" : relative;

    // Путь лежит в корне ЛЕКСИЧЕСКИ (корень сам себе — тоже)
    private static bool IsInside(string rootFull, string path)
    {
        var full = Path.GetFullPath(path).TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
        if (PathComparer.Equals(full, rootFull)) return true;
        var prefix = rootFull + Path.DirectorySeparatorChar;
        return full.StartsWith(prefix, OperatingSystem.IsWindows() ? StringComparison.OrdinalIgnoreCase : StringComparison.Ordinal);
    }

    // Раскрывает ссылки (symlink, на Windows и junction pnpm) на каждом сегменте ниже корня и
    // проверяет, что каждая цель — в дереве. Сам корень не раскрывается: проект вправе лежать
    // под ссылкой (как в ProjectLinkGuard). Не смогли раскрыть — считаем, что наружу
    internal static bool ResolvesInside(string rootFull, string path)
    {
        var current = Path.GetFullPath(path);
        for (var hops = 0; hops <= MaxLinkHops; hops++)
        {
            if (!IsInside(rootFull, current)) return false;
            var rest = Path.GetRelativePath(rootFull, current);
            if (rest == ".") return true;
            var segments = rest.Split(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar,
                StringSplitOptions.RemoveEmptyEntries);
            var walked = rootFull;
            string? relinked = null;
            for (var i = 0; i < segments.Length; i++)
            {
                walked = Path.Combine(walked, segments[i]);
                FileSystemInfo info = Directory.Exists(walked) ? new DirectoryInfo(walked) : new FileInfo(walked);
                if (info.LinkTarget is null) continue;
                FileSystemInfo? resolved;
                try { resolved = info.ResolveLinkTarget(returnFinalTarget: true); }
                catch (Exception e) when (e is IOException or UnauthorizedAccessException) { return false; }
                if (resolved is null) return false;
                // Остаток пути — от цели ссылки; цель могла сама лежать под ссылкой — круг заново
                relinked = Path.Combine([resolved.FullName, .. segments[(i + 1)..]]);
                break;
            }
            if (relinked is null) return true;
            current = Path.GetFullPath(relinked);
        }
        return false;
    }

    // Захват слота гейта с подписью очереди; Aborted — оборвано в очереди, процесс не запускался
    private async Task<(IDisposable? Slot, TestRunResult? Aborted)> AcquireAsync(ProcessSpec spec,
        TestRunPhase phase, RunState run, CancellationToken limit, CancellationToken callerCt)
    {
        var slot = await _pipeline.AcquireAsync(spec,
            busy => run.Report(new TestRunProgress("queued", $"ждёт очереди сборок (занято {busy})")), limit,
            spec.FileName == "dotnet" ? "dotnet-test" : "node-test");
        if (slot is not null) return (slot, null);
        // «Погашен» здесь было бы враньём: процесса не было
        return (null, run.Result(null, phase) with
        {
            Cancelled = callerCt.IsCancellationRequested,
            TimedOut = !callerCt.IsCancellationRequested,
            NeverStarted = true,
        });
    }

    private CancellationTokenSource Ceiling(CancellationToken ct) => PhasePipeline.Ceiling(_options.CeilingSeconds, ct);

    private async Task<TestRunResult> RunDotnetPipelineAsync(IProcessLauncher launcher, TestRunRequest request,
        RunState run, PhaseArtifacts artifacts, CancellationToken ct)
    {
        using var limit = Ceiling(ct);
        var timings = new PhaseTimings();
        TestRunResult Done(TestRunResult result) => result with { Timings = timings };

        // Явный no_build — пропуск без проверки; иначе сверяем отпечаток исходников дерева с тем,
        // что был при последней успешной сборке: совпал — сборка была бы холостой
        // Отпечатки общие с инструментом build (PhasePipeline.Fingerprints): «build → run_tests»
        // без правок не собирает дважды, сборка решения .slnx покрывает его проекты
        var fingerprints = _pipeline.Fingerprints;
        var tree = BuildFingerprintStore.TreeKey(request.WorkingDirectory);
        string? fingerprint = null;
        var skipBuild = request.NoBuild;
        var skippedByFingerprint = false;
        if (request.NoBuild) timings.BuildSkipped = "no_build";
        else
        {
            fingerprint = BuildFingerprint.Compute(tree);
            if (fingerprints.Covers(tree, request.Target, fingerprint) is { } reason)
            {
                skipBuild = skippedByFingerprint = true;
                timings.BuildSkipped = reason;
            }
        }
        // Подсчёт нужен ради процента всего прогона; при filter тестов единицы — лишний запуск хоста
        var skipList = !string.IsNullOrWhiteSpace(request.Filter);
        if (skipList) timings.ListSkipped = "задан filter";
        // Полосы прогона решения (.slnx без filter, TestRuns:SolutionLanes): A — быстрые тесты
        // шардами по классам всего решения (тот же TestShards), H — Host/Integration одним
        // процессом (по одному testhost — до аудита изоляции хостов), N — Node другим рантаймом.
        // Полосы и шарды монолита взаимоисключающи: цель-решение монолитом не бывает
        var lanes = !skipList && _options.SolutionLanes && TestShards.IsSolution(request.Target);
        // Монолит без filter идёт шардами: их классы берутся из этого же подсчёта, второго нет
        var shardable = !skipList && _options.MonolithShards > 1 && !lanes
            && TestShards.IsMonolith(request.Target, _options.MonolithTarget);
        if (shardable || lanes) run.CollectListedNames();
        IReadOnlyList<string>? shardFilters = null;
        // Шарды полосы A — те же TestShards по классам всего решения; планируются после подсчёта
        IReadOnlyList<string>? laneShards = null;

        var firstPhase = skipBuild ? (skipList ? TestRunPhase.Test : TestRunPhase.List) : TestRunPhase.Build;
        var (slot, queued) = await AcquireAsync(BuildSpec(firstPhase, request, "", run.Results), firstPhase, run,
            limit.Token, ct);
        if (queued is not null) return queued;

        using (slot)
        {
            if (!skipBuild)
            {
                var failed = await BuildAsync();
                if (failed is not null) return failed;
            }

            if (!skipList)
            {
                run.Report(new TestRunProgress("list", "подсчёт тестов"));
                var listWatch = Stopwatch.StartNew();
                var list = await RunPhaseAsync(launcher, TestRunPhase.List, request, run, limit.Token);
                timings.List = listWatch.Elapsed;
                if (list.Aborted) return Done(Aborted(run, list, TestRunPhase.List, ct));
                // Подсчёт не удался — прогон всё равно идёт, просто без процента
                run.Total = list.ExitCode == 0 ? run.ListedCount : null;
                // Самопроверка не сошлась или список пуст — одним процессом, как раньше
                if (shardable && list.ExitCode == 0)
                {
                    var (n, why) = ShardCount();
                    shardFilters = TestShards.Plan(run.ListedNames(), n);
                    timings.ShardsReason = why;
                }
                // Шарды полосы A: те же TestShards по классам всего решения — фильтр полосы A
                // отсеет Host/Node-классы из шарда (класс целиком одной категории — [Trait] на классе);
                // список пуст или не сошлась самопроверка — полоса A одним процессом с одним фильтром
                if (lanes && list.ExitCode == 0)
                {
                    var (n, why) = ShardCountForLanes();
                    laneShards = TestShards.Plan(run.ListedNames(), n);
                    timings.Shards = laneShards?.Count ?? 1;
                    timings.ShardsReason = why;
                }
            }

            var (test, lanesInfo) = await TestAsync();
            // Сборку пропустили по отпечатку, а раннер её не нашёл или не загрузил — отпечаток соврал
            // (файл вне перечня расширений, сборка удалена): один повтор со сборкой
            if (!test.Aborted && test.ExitCode != 0 && skippedByFingerprint && run.TakeStaleBuildSignal())
            {
                fingerprints.Forget(tree, request.Target);
                fingerprint = BuildFingerprint.Compute(tree);
                timings.BuildSkipped = null;
                skippedByFingerprint = false;
                var failed = await BuildAsync();
                if (failed is not null) return failed;
                (test, lanesInfo) = await TestAsync();
            }
            // Полосы и при обрыве: сводка обязана назвать незаконченные
            timings.Lanes = lanesInfo;
            if (test.Aborted) return Done(Aborted(run, test, TestRunPhase.Test, ct));
            var (reports, oversized) = ReadTrxReports(request.WorkingDirectory, artifacts);
            return Done(run.Result(test.ExitCode, TestRunPhase.Test) with { Reports = reports, OversizedReports = oversized });
        }

        // Сборка; не null — прогон на этом кончился (ошибка сборки или обрыв)
        async Task<TestRunResult?> BuildAsync()
        {
            run.Report(new TestRunProgress("build", "сборка"));
            var buildWatch = Stopwatch.StartNew();
            var build = await RunPhaseAsync(launcher, TestRunPhase.Build, request, run, limit.Token);
            timings.Build = buildWatch.Elapsed;
            if (build.Aborted) return Done(Aborted(run, build, TestRunPhase.Build, ct));
            if (build.ExitCode != 0)
                return Done(run.Result(build.ExitCode, TestRunPhase.Build) with
                {
                    BuildErrors = VsTestConsoleParser.BuildErrors(run.BuildErrorCandidates()),
                });
            // Отпечаток снят ДО сборки: правка во время неё не должна сойти за собранную
            fingerprints.Remember(tree, request.Target, fingerprint!);
            return null;
        }

        async Task<(PhaseOutcome Outcome, List<TestLaneOutcome>? Lanes)> TestAsync()
        {
            run.StartTesting();
            var testWatch = Stopwatch.StartNew();
            PhaseOutcome outcome;
            List<TestLaneOutcome>? lanesInfo = null;
            if (lanes)
                (outcome, lanesInfo) = await RunLanesAsync(launcher, request, run, limit.Token, laneShards);
            else if (shardFilters is null)
                outcome = await RunPhaseAsync(launcher, TestRunPhase.Test, request, run, limit.Token);
            else
            {
                // Шарды — параллельно под уже взятым слотом; у каждого свой TurnId и свой TRX
                timings.Shards = shardFilters.Count;
                // Пик RSS дерева шардов — для оценки памяти на шард следующего выбора N (AdaptiveShards).
                // В песочнице PID — docker-клиента, дерево в контейнере отсюда не видно: не меряем
                var pids = new System.Collections.Concurrent.ConcurrentBag<int>();
                using var sampling = new CancellationTokenSource();
                var sampler = launcher.IsSandboxed ? Task.FromResult(0L) : SamplePeakAsync(pids, sampling.Token);
                var outcomes = await Task.WhenAll(shardFilters.Select((filter, i) =>
                    RunPhaseAsync(launcher, TestRunPhase.Test, request with { Filter = filter }, run, limit.Token,
                        trxPrefix: $"results-shard{i + 1}", started: p => pids.Add(p.Id))));
                await sampling.CancelAsync();
                var peak = await sampler;
                outcome = CombineShards(outcomes);
                if (!outcome.Aborted) ShardPeakMemory.Save(_options.MemoryDirectory, peak, shardFilters.Count);
            }
            timings.Test += testWatch.Elapsed;
            return (outcome, lanesInfo);
        }
    }

    private async Task<TestRunResult> RunVitestPipelineAsync(IProcessLauncher launcher, TestRunRequest request,
        RunState run, PhaseArtifacts artifacts, CancellationToken ct)
    {
        using var limit = Ceiling(ct);
        run.Report(new TestRunProgress("list", "подсчёт файлов"));
        var list = await RunPhaseAsync(launcher, TestRunPhase.List, request, run, limit.Token);
        if (list.Aborted) return Aborted(run, list, TestRunPhase.List, ct);
        run.Total = list.ExitCode == 0 ? run.ListedCount : null;

        // Тяжесть — по числу файлов; не удалось посчитать — считаем тяжёлым
        var heavy = run.Total is not { } files || files >= VitestHeavyFiles;
        var spec = BuildSpec(TestRunPhase.Test, request, "", run.Results, heavy);
        var (slot, queued) = await AcquireAsync(spec, TestRunPhase.Test, run, limit.Token, ct);
        if (queued is not null) return queued;
        using (slot)
        {
            run.StartTesting();
            var test = await RunPhaseAsync(launcher, TestRunPhase.Test, request, run, limit.Token, heavy);
            if (test.Aborted) return Aborted(run, test, TestRunPhase.Test, ct);
            var (reports, oversized) = ReadJsonReport(request.WorkingDirectory, artifacts,
                text => VitestJsonReader.Read(text, ProcessDirectory(request)));
            return run.Result(test.ExitCode, TestRunPhase.Test) with { Reports = reports, OversizedReports = oversized };
        }
    }

    private async Task<TestRunResult> RunPlaywrightPipelineAsync(IProcessLauncher launcher, TestRunRequest request,
        RunState run, PhaseArtifacts artifacts, CancellationToken ct)
    {
        // Потолок общий и для подъёма стенда из webServer: он идёт внутри того же процесса.
        // «Стоп» и потолок гасят ДЕРЕВО процесса по ppid. Стенд — потомок Playwright'а, но на
        // не-Windows он detached: своя группа и сессия, сигнал группе хода его не задевает.
        // Local гасит по ppid сам (Kill(entireProcessTree)), песочница — обходом /proc от группы
        // хода (DockerProcessRunner.KillTurnScript)
        using var limit = Ceiling(ct);
        var startsStand = ConfigStartsWebServer(request);
        // Пока стенд поднимается, «0 из ?» врал бы: этап «запуск стенда» до строки
        // «Running N tests» (она сразу шлёт «0 из N»)
        if (startsStand) run.Report(new TestRunProgress("stand", "запуск стенда"));
        run.StartTesting(announce: !startsStand);
        var test = await RunPhaseAsync(launcher, TestRunPhase.Test, request, run, limit.Token);
        if (test.Aborted) return Aborted(run, test, TestRunPhase.Test, ct);
        var (reports, oversized) = ReadJsonReport(request.WorkingDirectory, artifacts, PlaywrightJsonReader.Read);
        return run.Result(test.ExitCode, TestRunPhase.Test) with { Reports = reports, OversizedReports = oversized };
    }

    // Итог шардов: оборван любой — оборван прогон; код — первый ненулевой (неизвестный — null)
    internal static PhaseOutcome CombineShards(IReadOnlyList<PhaseOutcome> outcomes)
    {
        var aborted = outcomes.Any(o => o.Aborted);
        int? exit = outcomes.Any(o => o.ExitCode is null) ? null
            : outcomes.Select(o => o.ExitCode!.Value).FirstOrDefault(c => c != 0);
        return new PhaseOutcome(exit, aborted);
    }

    // --- Полосы прогона решения (.slnx без filter) ---

    // Фильтры полос — разбиение набора тестов решения БЕЗ пересечений и БЕЗ дыр: тест, упавший
    // на границе полос, не потеряется и не задвоится в сводке. Класс целиком одной категории
    // по конвенции ([Trait] на классе), поэтому шард полосы A с Host-классом просто не найдёт
    // под combined-фильтр ни одного теста. [Host]+[Node] на границе H/N закрывает ограда полосы N.
    internal const string LaneFilterA = "Category!=Host&Category!=Integration&Category!=Node";
    internal const string LaneFilterH = "Category=Host|Category=Integration";
    internal const string LaneFilterN = "Category=Node&Category!=Host&Category!=Integration";

    // Фильтр шарда полосы A: категория И классы шарда. Скобки нужны: & связывает теснее |
    internal static string CombinedLaneFilter(string shardFilter) => $"({LaneFilterA})&({shardFilter})";

    // Полосы одной фазы Test: A — шарды по классам всего решения (TestShards по списку из
    // подсчёта), H — Host/Integration одним процессом с -m:1 (строго по одному testhost:
    // Host/Integration поднимают стенд на общих портах и redis — параллельные host-сборки
    // дают тот класс флаков, от которого инвариант и защищает), N — Node другим рантаймом.
    // Всё под ОДНИМ слотом гейта (второго семафора нет) и
    // под общим потолком прогона: полоса, не уложившаяся в потолок, гасится вместе с остальными,
    // а сводка называет незаконченные полосы. Падение полосы (OOM-kill, упавший testhost,
    // сбой запуска) — красная полоса с текстом, остальные доходят, исключения наружу нет.
    private async Task<(PhaseOutcome Outcome, List<TestLaneOutcome> Lanes)> RunLanesAsync(
        IProcessLauncher launcher, TestRunRequest request, RunState run, CancellationToken limit,
        IReadOnlyList<string>? laneShards)
    {
        var laneA = new LaneRun("A");
        var laneH = new LaneRun("H");
        var laneN = new LaneRun("N");

        // Пик RSS деревьев шардов полосы A — для оценки памяти на шард следующего выбора N
        // (AdaptiveShards). H и N — по одному процессу, их деревья в пик не пишутся
        var pids = new System.Collections.Concurrent.ConcurrentBag<int>();
        using var sampling = new CancellationTokenSource();
        var sampler = launcher.IsSandboxed ? Task.FromResult(0L) : SamplePeakAsync(pids, sampling.Token);

        async Task RunLaneAsync(LaneRun lane, Func<Task<PhaseOutcome>> body)
        {
            var watch = Stopwatch.StartNew();
            try
            {
                var outcome = await body();
                lane.ExitCode = outcome.ExitCode;
                lane.Aborted = outcome.Aborted;
            }
            catch (Exception e) when (e is not OperationCanceledException)
            {
                // Сбой полосы (нет dotnet, отказ среды запуска) — красная полоса, а не крушение
                // прогона: остальные полосы обязаны дойти до своего результата
                lane.Error = e.Message;
            }
            lane.Elapsed = watch.Elapsed;
        }

        // Полоса A: шарды по классам всего решения под combined-фильтром; не сошлась раскладка
        // или шард один — одним процессом с одним фильтром полосы
        var laneATask = RunLaneAsync(laneA, async () =>
        {
            if (laneShards is null)
            {
                laneA.Processes = 1;
                return await RunPhaseAsync(launcher, TestRunPhase.Test, request with { Filter = LaneFilterA },
                    run, limit, trxPrefix: "results-laneA", lane: laneA.Name, started: p => pids.Add(p.Id));
            }
            laneA.Processes = laneShards.Count;
            var outcomes = await Task.WhenAll(laneShards.Select((filter, i) =>
                RunPhaseAsync(launcher, TestRunPhase.Test, request with { Filter = CombinedLaneFilter(filter) },
                    run, limit, trxPrefix: $"results-laneA-shard{i + 1}", lane: laneA.Name,
                    started: p => pids.Add(p.Id))));
            return CombineShards(outcomes);
        });

        // Полоса H — один процесс со СТРОГО одной xunit-сборкой за раз (-m:1): Host/Integration
        // поднимают стенд на общих портах и redis. Полоса N — один процесс другим рантаймом
        var laneHTask = RunLaneAsync(laneH, () => RunPhaseAsync(launcher, TestRunPhase.Test,
            request with { Filter = LaneFilterH }, run, limit, trxPrefix: "results-laneH", lane: laneH.Name,
            maxCpuCount: LaneMaxCpuCountArg));
        var laneNTask = RunLaneAsync(laneN, () => RunPhaseAsync(launcher, TestRunPhase.Test,
            request with { Filter = LaneFilterN }, run, limit, trxPrefix: "results-laneN", lane: laneN.Name));

        await Task.WhenAll(laneATask, laneHTask, laneNTask);
        await sampling.CancelAsync();
        var peak = await sampler;
        if (laneShards is not null && !laneA.Aborted && laneA.Error is null)
            ShardPeakMemory.Save(_options.MemoryDirectory, peak, laneShards.Count);

        var lanes = new List<TestLaneOutcome>
        {
            laneA.ToOutcome(), laneH.ToOutcome(), laneN.ToOutcome(),
        };
        return (CombineLanes(lanes), lanes);
    }

    // Итог полос: оборвана любая — оборван прогон; код — первый ненулевой, все нули — 0,
    // неизвестный (сбой запуска полосы) — null
    internal static PhaseOutcome CombineLanes(IReadOnlyList<TestLaneOutcome> lanes)
    {
        var aborted = lanes.Any(l => l.Aborted);
        int? exit = lanes.Any(l => l.ExitCode is null) ? null
            : lanes.Select(l => l.ExitCode!.Value).FirstOrDefault(c => c != 0);
        return new PhaseOutcome(exit, aborted);
    }

    // Изменяемое состояние полосы во время прогона; итог — TestLaneOutcome
    private sealed class LaneRun(string name)
    {
        public string Name { get; } = name;
        public int Processes { get; set; } = 1;
        public int? ExitCode { get; set; }
        public bool Aborted { get; set; }
        public string? Error { get; set; }
        public TimeSpan Elapsed { get; set; }

        public TestLaneOutcome ToOutcome() => new(Name, Processes, ExitCode, Aborted, Error, Elapsed);
    }

    private static TestRunResult Aborted(RunState run, PhaseOutcome phase, TestRunPhase where, CancellationToken callerCt)
    {
        var cancelled = callerCt.IsCancellationRequested;
        return run.Result(phase.ExitCode, where) with { Cancelled = cancelled, TimedOut = !cancelled };
    }

    // Один процесс фазы со своим TurnId (из единственного генератора ProcessTurnIds); старт,
    // вычитка и гашение — в конвейере. Сбой Start уходит наверх: слот освободит using,
    // блокировку дерева — using в RunAsync. lane — имя полосы для префиксов упавших (null вне полос)
    private Task<PhaseOutcome> RunPhaseAsync(IProcessLauncher launcher, TestRunPhase phase,
        TestRunRequest request, RunState run, CancellationToken limit, bool heavy = true, string trxPrefix = "results",
        Action<Process>? started = null, string? lane = null, string? maxCpuCount = null)
    {
        var turnId = ProcessTurnIds.New();
        var spec = BuildSpec(phase, request, turnId, run.Results, heavy, trxPrefix, maxCpuCount);
        run.BeginPhase(phase, spec, turnId);
        return _pipeline.RunProcessAsync(launcher, spec, line => run.OnLine(line, lane), limit, started);
    }

    // Пик суммы RSS деревьев шардов раз в полсекунды до отмены; тесты подменяют чтение /proc
    internal Func<IReadOnlyCollection<int>, long> TreeRss { get; init; } = roots => ProcessTreeRss.SumBytes(roots);

    private async Task<long> SamplePeakAsync(System.Collections.Concurrent.ConcurrentBag<int> pids, CancellationToken ct)
    {
        long peak = 0;
        while (true)
        {
            if (!pids.IsEmpty) peak = Math.Max(peak, TreeRss([.. pids]));
            try { await Task.Delay(TimeSpan.FromMilliseconds(500), ct); }
            catch (OperationCanceledException) { break; }
        }
        // Замыкающий замер: у настоящих шардов дерево уже пусто и пика он не поднимет, а подменённое
        // чтение в тестах иначе не застало бы ни одного PID
        if (!pids.IsEmpty) peak = Math.Max(peak, TreeRss([.. pids]));
        return peak;
    }

    // Сводки всех TRX прогона; битый файл пропускается — остальные сборки важнее, огромный —
    // не читается в память вовсе. Отчёты пишет процесс агента: читаем по дескриптору под
    // потолком (TreeFiles), папку за ссылкой — не читаем вовсе. Полоса (A/H/N) для упавших —
    // по префиксу имени TRX: у каждой полосы свой LogFilePrefix
    private static (IReadOnlyList<TestReport>, IReadOnlyList<string>) ReadTrxReports(string workingDirectory,
        PhaseArtifacts artifacts)
    {
        var reports = new List<TestReport>();
        var oversized = new List<string>();
        if (!artifacts.InTree || !Directory.Exists(artifacts.Full)) return (reports, oversized);
        foreach (var file in Directory.EnumerateFiles(artifacts.Full, "*.trx").Order(StringComparer.Ordinal))
        {
            if (new FileInfo(file).Length > MaxReportBytes)
            {
                oversized.Add(Path.GetFileName(file));
                continue;
            }
            if (TreeFiles.ReadTextInTree(workingDirectory, file, (int)MaxReportBytes) is not { } text) continue;
            try
            {
                var report = TrxSummaryReader.Read(text);
                if (TrxLane(file) is { } lane)
                    report = report with
                    {
                        Failures = [.. report.Failures.Select(f => f with { Name = $"[{lane}] {f.Name}" })],
                    };
                reports.Add(report);
            }
            catch (Exception e) when (e is IOException or System.Xml.XmlException or FormatException) { }
        }
        return (reports, oversized);
    }

    // Полоса по префиксу имени TRX-файла: у каждой полосы свой LogFilePrefix (шарды полосы A —
    // results-laneA-shardN, целиком полоса A — results-laneA, H и N — results-laneH/laneN).
    // Шарды монолита (results-shardN) — БЕЗ полосы: ложный [A] у не-полосного прогона
    // (минор из R-В2-P2 2026-12-07)
    internal static string? TrxLane(string fileName)
    {
        var name = Path.GetFileName(fileName);
        return name.StartsWith("results-laneA", StringComparison.Ordinal) ? "A"
            : name.StartsWith("results-laneH", StringComparison.Ordinal) ? "H"
            : name.StartsWith("results-laneN", StringComparison.Ordinal) ? "N"
            : null;
    }

    // JSON-отчёт vitest/Playwright; нет файла (обрыв, падение до отчёта) или он битый — пусто
    private static (IReadOnlyList<TestReport>, IReadOnlyList<string>) ReadJsonReport(string workingDirectory,
        PhaseArtifacts artifacts, Func<string, TestReport> read)
    {
        var file = Path.Combine(artifacts.Full, JsonReportName);
        if (!artifacts.InTree || !File.Exists(file)) return ([], []);
        if (new FileInfo(file).Length > MaxReportBytes) return ([], [JsonReportName]);
        if (TreeFiles.ReadTextInTree(workingDirectory, file, (int)MaxReportBytes) is not { } text) return ([], []);
        try { return ([read(text)], []); }
        catch (Exception e) when (e is IOException or JsonException or InvalidOperationException or FormatException)
        {
            return ([], []);
        }
    }

    // --- Проверка стенда Playwright (только local) ---

    // Адрес стенда по умолчанию — первый loopback-URL в конфиге (у нас «http://localhost:5000»);
    // env.PLAYWRIGHT_BASE_URL его переопределяет. Адреса в конфиге нет — проверять нечего
    [GeneratedRegex(@"https?://(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?", RegexOptions.IgnoreCase)]
    private static partial Regex LoopbackUrl();

    private static readonly string[] PlaywrightConfigs =
        ["playwright.config.ts", "playwright.config.mts", "playwright.config.js", "playwright.config.mjs"];

    internal static Uri? StandUrl(TestRunRequest request)
    {
        if (request.Env.TryGetValue("PLAYWRIGHT_BASE_URL", out var fromEnv))
            return Uri.TryCreate(fromEnv, UriKind.Absolute, out var u) ? u : null;
        if (PlaywrightConfigText(request) is not { } text) return null;
        var match = LoopbackUrl().Match(text);
        return match.Success && Uri.TryCreate(match.Value, UriKind.Absolute, out var url) ? url : null;
    }

    [GeneratedRegex(@"\bwebServer\b")]
    private static partial Regex WebServerKey();

    // Поднимает ли Playwright стенд сам (webServer в конфиге). Честная оговорка: конфиг — код
    // на TS/JS, сервер его НЕ исполняет, это грубая проверка текста — ключ webServer где-то в
    // файле. Ложное «да» (ключ в комментарии) лишь снимает предварительную проверку стенда:
    // тесты упадут по своим таймаутам; ложное «нет» (webServer собран в другом модуле) —
    // прежний отказ с подсказкой про env.PLAYWRIGHT_BASE_URL
    internal static bool ConfigStartsWebServer(TestRunRequest request) =>
        request.Kind == TestRunKind.Playwright && PlaywrightConfigText(request) is { } text && WebServerKey().IsMatch(text);

    // Текст первого найденного конфига Playwright в каталоге прогона; огромный не читаем
    private static string? PlaywrightConfigText(TestRunRequest request)
    {
        var dir = ProcessDirectory(request);
        foreach (var name in PlaywrightConfigs)
        {
            var path = Path.Combine(dir, name);
            if (!File.Exists(path) || new FileInfo(path).Length > 256 * 1024) continue;
            try { return File.ReadAllText(path); }
            catch (Exception e) when (e is IOException or UnauthorizedAccessException) { return null; }
        }
        return null;
    }

    private async Task<string?> StandRefusalAsync(TestRunRequest request, CancellationToken ct)
    {
        if (StandUrl(request) is not { } url) return null;
        if (await _standProbe(url, ct)) return null;
        return $"Стенд {url} не отвечает — e2e гоняются против уже запущенного приложения, сами его не "
            + "поднимают. Подними стенд (dotnet run, docs/operations/dev-stand-host.md) или передай адрес "
            + "живого в env.PLAYWRIGHT_BASE_URL (или опиши webServer в конфиге — тогда стенд поднимет сам "
            + "Playwright); иначе каждый тест упал бы по таймауту.";
    }

    // Любой HTTP-ответ — стенд жив (401/404 тоже); отказ соединения или тайм-аут — лежит.
    // Без прокси: локальный адрес не должен уехать в системный прокси машины
    private static readonly HttpClient StandClient = new(new SocketsHttpHandler { UseProxy = false })
    {
        Timeout = TimeSpan.FromSeconds(5),
    };

    private static async Task<bool> ProbeStandAsync(Uri url, CancellationToken ct)
    {
        try
        {
            using var response = await StandClient.GetAsync(url, HttpCompletionOption.ResponseHeadersRead, ct);
            return true;
        }
        catch (Exception e) when ((e is HttpRequestException or TaskCanceledException) && !ct.IsCancellationRequested)
        {
            return false;
        }
    }

    // Итог для модели: сводка под потолком MaxResultBytes
    public string FormatResult(TestRunResult result) =>
        TestRunSummaryFormatter.Format(result, _options.MaxResultBytes, _options.CeilingSeconds);

    // Строки vstest, по которым пропущенная по отпечатку сборка считается устаревшей.
    // Набор общий (internal, не копия): предгейт (PregateService.RunProcessAsync) по тем же
    // строкам повторяет dotnet test --no-build один раз без флага
    internal static readonly string[] StaleBuildMarkers =
        ["No test is available", "Could not find", "could not be loaded"];

    // Состояние одного прогона: хвост вывода, полный лог в файл, разбор строк фаз под вид
    // прогона и живой счётчик. Строки приходят из двух потоков сразу — всё под одним замком
    private sealed class RunState : IDisposable
    {
        private readonly TestRunService _owner;
        private readonly TestRunKind _kind;
        private readonly Action<TestRunProgress>? _progress;
        private readonly Stopwatch _watch = Stopwatch.StartNew();
        private readonly Queue<string> _tail = new();
        private readonly TextWriter _log;
        private readonly List<string> _buildErrors = [];
        private readonly VsTestConsoleParser.ListCounter _listCounter = new();
        // Имена из --list-tests — только когда прогон пойдёт шардами (null — не копим)
        private List<string>? _listedNames;
        private bool _seenListHeader;
        private readonly List<string> _failedNames = [];
        // Playwright: исход по названию теста — повтор (retry) перезаписывает, а не добавляет
        private readonly Dictionary<string, TestLineOutcome> _byTitle = new(StringComparer.Ordinal);
        private readonly object _gate = new();
        private bool _staleBuild;
        private int _listedFiles;
        private int _filesDone;
        private TestRunPhase _phase;
        private TestCounts _counts;
        private TimeSpan _lastProgress = TimeSpan.MinValue;
        private string? _turnId;
        private string? _lastLabel;
        private int? _total;

        // log null — лог не пишется (папка за ссылкой или файл подложен), прогон идёт
        public RunState(TestRunService owner, TestRunKind kind, StreamWriter? log, Action<TestRunProgress>? progress,
            string? artifacts, string results)
        {
            _owner = owner;
            _kind = kind;
            _progress = progress;
            Artifacts = artifacts;
            Results = results;
            _log = log ?? TextWriter.Null;
        }

        // Папка артефактов относительно рабочего дерева — для модели; null — хост её не вёл
        public string? Artifacts { get; }

        // Та же папка относительно каталога процесса — аргумент результатов
        public string Results { get; }

        public int? Total
        {
            get { lock (_gate) return _total; }
            set { lock (_gate) _total = value; }
        }

        // Итог подсчёта: тесты dotnet или файлы vitest
        public int? ListedCount
        {
            get { lock (_gate) return _kind == TestRunKind.Vitest ? _listedFiles : _listCounter.Count; }
        }

        public void Report(TestRunProgress progress) => _progress?.Invoke(progress);

        public void CollectListedNames()
        {
            lock (_gate) _listedNames ??= [];
        }

        public IReadOnlyList<string> ListedNames()
        {
            lock (_gate) return [.. _listedNames ?? []];
        }

        // Та же форма, что у ListCounter: строки с отступом в 4 пробела после шапки
        private void CollectName(string raw)
        {
            var line = raw.TrimEnd('\r');
            if (line.Trim() == VsTestConsoleParser.ListHeader)
            {
                _seenListHeader = true;
                return;
            }
            if (_seenListHeader && line.StartsWith("    ", StringComparison.Ordinal) && line.Trim().Length > 0
                && _listedNames!.Count < TestShards.MaxListedTests)
                _listedNames.Add(line.Trim());
        }

        public void BeginPhase(TestRunPhase phase, ProcessSpec spec, string turnId)
        {
            lock (_gate)
            {
                _phase = phase;
                _turnId = turnId;
                _log.WriteLine($"=== {spec.FileName} {string.Join(' ', spec.Args)}");
            }
        }

        // Начало фазы прогона: нулевой счётчик сразу (announce), дальше — по шагу прогресса
        public void StartTesting(bool announce = true)
        {
            TestRunProgress first;
            lock (_gate)
            {
                _phase = TestRunPhase.Test;
                _lastProgress = _watch.Elapsed;
                first = ProgressNow();
            }
            if (announce) Report(first);
        }

        // Итог разбора строки регулярками под вид прогона: считается ВНЕ замка (фаза в этот миг
        // ещё не известна — разбираются все разборы вида, а нужный выбирает фаза под замком)
        private readonly record struct ParsedLine(bool ListedFile, VitestFileLine? VitestFile, int? PlaywrightTotal,
            PlaywrightOutcomeLine? PlaywrightOutcome, TestOutcomeLine? DotnetOutcome);

        private ParsedLine Parse(string line) => _kind switch
        {
            TestRunKind.Vitest => new(VitestReporterParser.IsListedFile(line), VitestReporterParser.ParseFileLine(line),
                null, null, null),
            TestRunKind.Playwright => new(false, null, PlaywrightListParser.ParseTotal(line),
                PlaywrightListParser.ParseOutcome(line), null),
            _ => new(false, null, null, null, VsTestConsoleParser.ParseOutcome(line)),
        };

        // Разбор строки (регулярки) — до замка: строку печатает код агента, и медленный разбор не
        // должен держать замок, в который упрётся Result после «Стоп»; под замком — только счётчики.
        // lane — имя полосы (A/H/N) прогона решения: упавшие уходят в корзину своей полосы
        public void OnLine(string line, string? lane = null)
        {
            var parsed = Parse(line);
            TestRunProgress? toSend = null;
            lock (_gate)
            {
                _log.WriteLine(line);
                _tail.Enqueue(line);
                while (_tail.Count > _owner._options.TailLines) _tail.Dequeue();

                var (counted, force) = (false, false);
                switch (_phase)
                {
                    case TestRunPhase.Build:
                        // Кандидаты в ошибки — дёшево, точный разбор в BuildErrors
                        if (_buildErrors.Count < MaxBuildErrorCandidates
                            && (line.Contains(" error ", StringComparison.Ordinal) || line.Contains(":error ", StringComparison.Ordinal)))
                            _buildErrors.Add(line);
                        break;
                    case TestRunPhase.List when _kind == TestRunKind.Vitest:
                        if (parsed.ListedFile) _listedFiles++;
                        break;
                    case TestRunPhase.List:
                        _listCounter.Feed(line);
                        if (_listedNames is not null) CollectName(line);
                        break;
                    case TestRunPhase.Test:
                        if (_kind == TestRunKind.Dotnet && StaleBuildMarkers.Any(m => line.Contains(m, StringComparison.OrdinalIgnoreCase)))
                            _staleBuild = true;
                        (counted, force) = _kind switch
                        {
                            TestRunKind.Vitest => OnVitestLine(parsed.VitestFile),
                            TestRunKind.Playwright => OnPlaywrightLine(parsed.PlaywrightTotal, parsed.PlaywrightOutcome),
                            _ => OnDotnetLine(parsed.DotnetOutcome, lane),
                        };
                        break;
                }
                // Не чаще шага прогресса: тысячи строк в секунду не должны стать тысячами
                // событий в ленту; первое общее число (Playwright) — сразу
                if (counted || force)
                {
                    var now = _watch.Elapsed;
                    if (force || now - _lastProgress >= _owner._progressInterval)
                    {
                        _lastProgress = now;
                        toSend = ProgressNow();
                    }
                }
            }
            if (toSend is not null) Report(toSend);
        }

        // Упавшие по полосам: ключ — имя полосы ("" — вне полос), значения — имена тестов.
        // Потолок MaxConsoleFailures на полосу: сводка под байтовым бюджетом, а упавшие из TRX
        // и так приезжают в AddFailures
        private readonly Dictionary<string, List<string>> _laneFailures = new(StringComparer.Ordinal);

        private (bool Counted, bool Force) OnDotnetLine(TestOutcomeLine? parsed, string? lane)
        {
            if (parsed is not { } outcome) return (false, false);
            _counts = Add(_counts, outcome.Outcome, +1);
            if (outcome.Outcome == TestLineOutcome.Failed)
            {
                var bucket = _laneFailures.TryGetValue(lane ?? "", out var names) ? names : _laneFailures[lane ?? ""] = [];
                if (bucket.Count < MaxConsoleFailures) bucket.Add(outcome.Name);
            }
            return (true, false);
        }

        private (bool Counted, bool Force) OnVitestLine(VitestFileLine? parsed)
        {
            if (parsed is not { } file) return (false, false);
            _filesDone++;
            var passed = Math.Max(0, file.Tests - file.Failed - file.Skipped);
            // Не загрузившийся файл — одно падение: тестов в нём нет, а прогон красный
            var failed = file.Tests == 0 && file.FileFailed ? 1 : file.Failed;
            _counts = new TestCounts(_counts.Passed + passed, _counts.Failed + failed, _counts.Skipped + file.Skipped);
            if (file.FileFailed && _failedNames.Count < MaxConsoleFailures)
                _failedNames.Add(file.Tests > 0 ? $"{file.File} (упало {failed})" : $"{file.File} (файл не загрузился)");
            return (true, false);
        }

        private (bool Counted, bool Force) OnPlaywrightLine(int? parsedTotal, PlaywrightOutcomeLine? parsed)
        {
            if (_total is null && parsedTotal is { } total)
            {
                _total = total;
                return (false, true);
            }
            if (parsed is not { } outcome) return (false, false);
            if (_byTitle.TryGetValue(outcome.Title, out var previous)) _counts = Add(_counts, previous, -1);
            _byTitle[outcome.Title] = outcome.Outcome;
            _counts = Add(_counts, outcome.Outcome, +1);
            return (true, false);
        }

        private static TestCounts Add(TestCounts c, TestLineOutcome outcome, int delta) => outcome switch
        {
            TestLineOutcome.Passed => c with { Passed = c.Passed + delta },
            TestLineOutcome.Failed => c with { Failed = c.Failed + delta },
            _ => c with { Skipped = c.Skipped + delta },
        };

        // Прогресс сейчас (под замком): vitest — по файлам, остальные — по тестам
        private TestRunProgress ProgressNow()
        {
            var vitest = _kind == TestRunKind.Vitest;
            var done = vitest ? _filesDone : _counts.Done;
            var label = vitest
                ? TestRunSummaryFormatter.FilesProgressLabel(_filesDone, _counts.Failed, _total)
                : TestRunSummaryFormatter.ProgressLabel(_counts, _total);
            _lastLabel = label;
            var percent = TestRunSummaryFormatter.ProgressPercent(done, _total);
            return new TestRunProgress("running", label, percent, percent is null ? null : true);
        }

        // Упавшие с полосами: префикс [A]/[H]/[N]; без полос — как раньше, без префиксов.
        // Ключи сортируются Ordinal: "" вне полос идёт первым, затем A, H, N
        private List<string> FlattenLaneFailures()
        {
            if (_laneFailures.Count == 0) return [];
            if (_laneFailures.Count == 1 && _laneFailures.ContainsKey("")) return [.. _laneFailures[""]];
            return [.. _laneFailures
                .OrderBy(p => p.Key, StringComparer.Ordinal)
                .SelectMany(p => p.Value.Select(name => p.Key.Length == 0 ? name : $"[{p.Key}] {name}"))];
        }

        // Признаки «сборки нет / тест не найден / не загрузился» в выводе фазы Test; читается один раз
        public bool TakeStaleBuildSignal()
        {
            lock (_gate)
            {
                var seen = _staleBuild;
                _staleBuild = false;
                return seen;
            }
        }

        public IEnumerable<string> BuildErrorCandidates()
        {
            lock (_gate) return [.. _buildErrors];
        }

        public TestRunResult Result(int? exitCode, TestRunPhase phase)
        {
            lock (_gate)
            {
                _log.Flush();
                List<string> failedNames = _kind == TestRunKind.Playwright
                    ? [.. _byTitle.Where(p => p.Value == TestLineOutcome.Failed).Select(p => p.Key).Take(MaxConsoleFailures)]
                    : FlattenLaneFailures();
                return new TestRunResult(null, exitCode, false, false, _watch.Elapsed, [.. _tail], _turnId)
                {
                    Kind = _kind,
                    Phase = phase,
                    Total = _total,
                    Counts = _counts,
                    ProgressLabel = _lastLabel,
                    FailedFromConsole = failedNames,
                    ArtifactsPath = Artifacts,
                };
            }
        }

        public void Dispose()
        {
            lock (_gate) _log.Dispose();
        }
    }
}
