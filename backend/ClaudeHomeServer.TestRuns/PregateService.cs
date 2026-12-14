using System.Collections.Concurrent;
using System.Text.Json.Nodes;
using ClaudeHomeServer.Services.Composition;
using ClaudeHomeServer.Services.Execution;

namespace ClaudeHomeServer.Services.TestRuns;

// Настройки предгейта (секция Pregate). Набор проверок задаётся ТОЛЬКО конфигом: в коде ни
// одной зашитой команды — пустой набор значит «провервать нечего». Дефолты проекта лежат в
// appsettings.json, машинные правки — в appsettings.Local.json.
//
// Набор проверок — ОБЪЕКТ по имени проверки (Pregate:Checks:{"tsc": {…}, …}), а НЕ массив.
// Массив в конфигурации .NET склеивается по индексу: запись из appsettings.Local.json затирает
// базовую запись с тем же индексом и наследует её свойства (например WhenChanged) — базовая
// проверка молча выпадает. Объект склеивается по ключу: базовый набор сохраняется целиком,
// своя проверка добавляется к нему и несёт только свои свойства.
public sealed class PregateOptions
{
    public const string SectionName = "Pregate";
    public const string ChecksKey = "Checks";

    // Имена свойств проверки: по ним видно, где конфигурация разъехалась по «:», а где у
    // проверки просто есть вложенный объект (свойство объектом). Список берём из типа —
    // новое свойство проверки попадёт сюда само.
    private static readonly HashSet<string> OptionPropertyNames =
        typeof(PregateCheckOptions).GetProperties().Select(p => p.Name).ToHashSet(StringComparer.OrdinalIgnoreCase);

    // Собранный набор проверок в порядке прогона
    public IReadOnlyList<PregateCheckOptions> Checks { get; init; } = [];

    // Непустая строка — набор не собран (например секция задана массивом): предгейт обязан
    // отказать с этим текстом, а не молча прогонять неполный набор
    public string? Problem { get; init; }

    public static PregateOptions From(IConfiguration config)
    {
        var section = config.GetSection(SectionName).GetSection(ChecksKey);
        var checks = new List<PregateCheckOptions>();
        var problems = new List<string>();

        foreach (var child in section.GetChildren())
        {
            // Ключ массива — индекс («0», «1»): старая форма, в которой набор склеивается по
            // индексу. Имя проверки индексом не бывает.
            if (child.Key.All(char.IsDigit))
            {
                problems.Add($"«{child.Key}» — {SectionName}:{ChecksKey} задан МАССИВОМ, а набор проверок должен быть "
                    + "объектом по имени проверки (массив склеивается с базовым по индексу: своя проверка "
                    + "затирала бы базовую и наследовала её WhenChanged)");
                continue;
            }

            // Ключ с «:» конфигурация разъехала бы по пути («lint:design» → «lint» → «design»):
            // такая проверка осталась бы без Command. Ловим это здесь, а не красным прогоном.
            //
            // Признак — именно разъезд ИМЕНИ, а не «есть вложенный объект»: у разъехавшегося
            // элемента НЕТ ни одного собственного свойства проверки, а свойства проверки
            // (Command, Args…) лежат во вложенном объекте, который сам свойством проверки
            // не является. Вложенный объект у настоящей проверки (свойство объектом, например
            // «Env») живёт рядом с её собственными свойствами — такой набор собирается.
            //
            // Ищем разъезд на ЛЮБОЙ глубине: два «:» в имени дают три уровня («a:b:c» →
            // «a» → «b» → «c» → Command), и проверка одного уровня такой набор пропускала —
            // он собирался как проверка с пустым Command, и предгейт падал красным «не задан
            // Command» вместо внятного отказа.
            var ownProperties = child.GetChildren().Where(c => OptionPropertyNames.Contains(c.Key)).ToList();
            if (ownProperties.Count == 0 && SplitNamePath(child, child.Key) is { } splitName)
            {
                problems.Add($"«{splitName}» — вложенные ключи в {SectionName}:{ChecksKey}: имя проверки не может "
                    + "содержать «:» (например, «lint:design» → ключ «lint-design», а Name: \"lint:design\")");
                continue;
            }

            var options = child.Get<PregateCheckOptions>() ?? new PregateCheckOptions();
            // Отображаемое имя: из конфига, иначе ключ
            checks.Add(options with { Name = string.IsNullOrWhiteSpace(options.Name) ? child.Key : options.Name });
        }

        if (problems.Count > 0)
            return new PregateOptions { Problem = string.Join("; ", problems) };

        // Порядок: заданный Order, затем имя. Без Order проверка уходит в конец — локальная
        // добавка не задвигает базовый набор.
        return new PregateOptions
        {
            Checks = [.. checks.OrderBy(c => c.Order).ThenBy(c => c.Name, StringComparer.Ordinal)],
        };
    }

    // Разъехавшееся по «:» имя: цепочка ключей, ни один из которых не свойство проверки, под
    // которой лежит свойство проверки (Command, Args…). null — разъезда нет.
    //
    // Ищется рекурсией: глубина вложенности не ограничена (два «:» — три уровня), а цепочка
    // ровно одного уровня пропускала имя с двумя двоеточиями.
    private static string? SplitNamePath(IConfigurationSection node, string prefix)
    {
        foreach (var child in node.GetChildren())
        {
            // Свойство проверки: вниз по нему путь разъезда не идёт
            if (OptionPropertyNames.Contains(child.Key)) continue;
            var grand = child.GetChildren().ToList();
            if (grand.Count == 0) continue;
            var path = prefix + ":" + child.Key;
            if (grand.Any(g => OptionPropertyNames.Contains(g.Key))) return path;
            var deeper = SplitNamePath(child, path);
            if (deeper is not null) return deeper;
        }
        return null;
    }
}

// Одна проверка. Kind = "process" (по умолчанию): Command + Args в WorkingDirectory (относительно
// корня дерева), красная при коде выхода ≠ 0. Kind = "ui-probe": замер интерфейса уже поднятого
// стенда Origin (UiProbeService), красная при ненулевых находках.
public sealed record PregateCheckOptions
{
    public const string KindProcess = "process";
    public const string KindUiProbe = "ui-probe";

    // Отображаемое имя проверки: в конфиге необязательно (по умолчанию — ключ секции)
    public string Name { get; init; } = "";

    // Порядок прогона; без Order — в конец
    public int Order { get; init; } = int.MaxValue;

    // Полоса параллельности: проверки одной полосы идут последовательно по Order (внутри бэковой
    // полосы build обязан закончиться до идущих --no-build тестов — те же bin/obj), разные полосы —
    // одновременно. Пусто = «back»; потолок тяжёлых у всех общий — единственный BuildConcurrencyGate
    public string Lane { get; init; } = "";

    public string Kind { get; init; } = KindProcess;

    // Префиксы путей от корня дерева (через «/»): проверка идёт, только если изменён файл под
    // одним из них. Пусто — всегда
    public List<string> WhenChanged { get; init; } = [];

    // Реюз сборки ЭТОГО проекта: относительный путь от корня дерева (каталог или .csproj) —
    // фактический проект dotnet test из Args этой проверки. --no-build добавляется, только
    // если свежесть доказана: проверка-сборка ЭТОГО прогона (та же полоса) записала сборку,
    // покрывающую проект текущим отпечатком, и DLL проекта лежит в bin. Сбой доказательства —
    // обычный запуск со сборкой
    public string ReuseBuildOf { get; init; } = "";

    public string Command { get; init; } = "";
    public List<string> Args { get; init; } = [];
    public string WorkingDirectory { get; init; } = ".";
    // Переменные окружения процесса проверки поверх служебных. Так включается то, чего скрипт старого
    // дерева не видит и на чём не падает его разбор аргументов (CCS_TEST_SHARDS_ADAPTIVE «быстрых тестов»)
    public Dictionary<string, string> Env { get; init; } = [];

    // ui-probe: адрес стенда, маршрут, ширины (пусто — 360 и 1280), каталог с node_modules playwright
    public string Origin { get; init; } = "";
    public string Path { get; init; } = "/";
    public List<int> Viewports { get; init; } = [];
    public string Directory { get; init; } = ".";
}

// Предгейт шага (шов ITaskPregate): проверки из конфига идут по очереди под одной блокировкой
// дерева, каждая со своим потолком и слотом очереди сборок (BuildConcurrencyGate), как
// `dotnet build`/`npm run` у DotnetBuildService и NpmBuildService. Модели нет: вердикт —
// код выхода и строки с предупреждением или ошибкой из вывода.
public sealed class PregateService : ITaskPregate
{
    // Сколько строк проблемы класть в Detail красной проверки и сколько символов в строке
    private const int DetailLines = 10;
    private const int LineLimit = 300;

    // Машинно-читаемая строка в выводе scripts/pregate-affected.py (подкоманда build):
    // путь собранного slnx от корня дерева. По ней успешная проверка-сборка регистрирует
    // отпечаток в общем наборе (PhasePipeline.Fingerprints) — следующий run_tests по
    // проекту из этого slnx пропустит сборку. Имя берётся из вывода, а не из конфига:
    // скрипт сам знает, собрал ли урезанный affected.slnx или (фолбэк) исходный slnx.
    // Сверка со скриптом — тест PregateScriptTests в backend/ClaudeHomeServer.TestRuns.Tests
    internal const string BuiltSlnxMarker = "CCS_BUILT_SLNX=";

    private readonly ILauncherFactory _launchers;
    private readonly TestRunsOptions _testRunsOptions;
    private readonly PregateOptions _options;
    private readonly PhasePipeline _pipeline;
    private readonly UiProbeService? _uiProbe;

    public PregateService(ILauncherFactory launchers, TestRunsOptions testRunsOptions, PregateOptions options,
        PhasePipeline pipeline, UiProbeService? uiProbe = null)
    {
        _launchers = launchers;
        _testRunsOptions = testRunsOptions;
        _options = options;
        _pipeline = pipeline;
        _uiProbe = uiProbe;
    }

    // Потолок прогона объявляем наружу: потребитель (TaskPregateService) ставит его ДО своих
    // git-проверок дерева, чтобы бюджет хода (MCP_TOOL_TIMEOUT) считался целиком.
    //
    // Значение — очищенное (PregateCeiling.Sanitize): ровно то, что применяется и внутри
    // прогона, и в потребителе, и в тексте отказа. Сырое число из TestRunsOptions в отказе
    // расходилось бы с фактически применённым потолком, если одно из них сменится.
    public int CeilingSeconds => PregateCeiling.Sanitize(_testRunsOptions.CeilingSeconds);

    public async Task<PregateVerdict> RunAsync(PregateRequest request, CancellationToken ct)
    {
        // Набор не собран (секция задана массивом) — прогонять нечего: отказ с текстом, а не
        // молчаливый зелёный вердикт по неполному набору
        if (_options.Problem is not null)
            return PregateVerdict.Refused("Набор проверок предгейта не собран: " + _options.Problem);

        if (_options.Checks.Count == 0) return new PregateVerdict([]);

        // Предгейт ведёт обе полосы рантайма (back — dotnet, front — node), поэтому занимает
        // ОБА семейства замка дерева. Неблокирующий захват по порядку dotnet → node: не вышло
        // со вторым — освободить первый и отказ (без взаимной блокировки)
        var dotnetLock = _pipeline.TryLockTree(request.WorkingDirectory, PhasePipeline.DotnetFamily);
        if (dotnetLock is null)
            return PregateVerdict.Refused("В этом дереве уже идёт сборка или прогон тестов (dotnet) — предгейт не начат."
                + PhasePipeline.BusyWaitHint);
        var nodeLock = _pipeline.TryLockTree(request.WorkingDirectory, PhasePipeline.NodeFamily);
        if (nodeLock is null)
        {
            dotnetLock.Dispose();
            return PregateVerdict.Refused("В этом дереве уже идёт сборка или прогон тестов (node — vitest, Playwright "
                + "или npm-сборка) — предгейт не начат." + PhasePipeline.BusyWaitHint);
        }
        using var treeLocks = JointLock.DotnetAndNode(dotnetLock, nodeLock);

        // Результаты — по слоту в порядке Checks (он отсортирован по Order): каждая полоса пишет только
        // в свой индекс, сбор — после WhenAll, итог в порядке Order независимо от того, какая полоса
        // закончила раньше. Красная проверка одной полосы другую не отменяет — верди́кт обязан быть полным
        var slots = new PregateCheckResult?[_options.Checks.Count];
        // Индексы оборванных (потолок/отмена) — из них отказ называет первую по Order
        var aborted = new ConcurrentBag<int>();
        // Потолок — один на весь прогон (очередь сборок входит в него, как у run_tests): сумма проверок
        // обязана укладываться в MCP_TOOL_TIMEOUT хода, иначе CLI отваливается, а прогон держит замок дерева
        using var limit = PhasePipeline.Ceiling(CeilingSeconds, ct);

        // Полосы: проверки одной полосы — последовательно по Order (внутри бэковой полосы build обязан
        // закончиться до идущих --no-build тестов: те же bin/obj), разные полосы — одновременно.
        // Потолок тяжёлых — единственный BuildConcurrencyGate через тот же _pipeline.AcquireAsync на
        // каждую проверку; второго семафора нет сознательно (CLAUDE.md: «счётчик единственный на процесс»)
        // Локальные доказательства сборок этого прогона: по одному хранилищу на полосу.
        // Глобальный PhasePipeline.Fingerprints доказательством НЕ служит — запись в нём могла
        // быть из другого прогона и даже другого дерева (инструмент build); полосы параллельны,
        // запись другой полосы не годится даже после её завершения. Пишет только успешная
        // проверка-сборка этого же прогона
        var localBuilds = new ConcurrentDictionary<string, BuildFingerprintStore>(StringComparer.Ordinal);
        var lanes = _options.Checks
            .Select((check, index) => (Index: index, Check: check))
            .GroupBy(pair => LaneKey(pair.Check.Lane), StringComparer.OrdinalIgnoreCase);
        await Task.WhenAll(lanes.Select(lane => Task.Run(() => RunLaneAsync(lane, request, slots, aborted, localBuilds, limit.Token))));

        var results = slots.Where(r => r is not null).Select(r => r!).ToList();
        if (aborted.IsEmpty) return new PregateVerdict(results);

        // Потолок/отмена оборвали полосы (общий токен гасит обе): отказ называет первую по Order из
        // оборванных, прогресс — по завершённым обеих полос
        var first = aborted.Min();
        return PregateVerdict.Refused(ct.IsCancellationRequested
            ? StoppedRefusal()
            : CeilingRefusal(_options.Checks[first].Name) + Progress(results),
            results);
    }

    // Проверки одной полосы — последовательно; полосы между собой ничего не делят, потолок и токен — общие
    private async Task RunLaneAsync(IGrouping<string, (int Index, PregateCheckOptions Check)> lane,
        PregateRequest request, PregateCheckResult?[] slots, ConcurrentBag<int> aborted,
        ConcurrentDictionary<string, BuildFingerprintStore> localBuilds, CancellationToken limit)
    {
        foreach (var (index, check) in lane)
        {
            if (!Applies(check, request.ChangedFiles))
            {
                slots[index] = new PregateCheckResult(check.Name, PregateStatus.Skipped, "изменения не касаются проверки");
                continue;
            }

            PregateCheckResult? result;
            // Одно число «от входа в проверку до результата»: очередь сборок входит в него
            var watch = System.Diagnostics.Stopwatch.StartNew();
            try
            {
                result = check.Kind == PregateCheckOptions.KindUiProbe
                    ? await RunUiProbeAsync(check, request, limit)
                    : await RunProcessAsync(check, request, localBuilds, limit);
            }
            catch (OperationCanceledException)
            {
                result = null;
            }
            catch (Exception e)
            {
                // Сбой проверки (нет команды, отказ среды запуска) — красная проверка этой полосы, а не
                // крушение предгейта: параллельная полоса обязана дойти до своего результата
                result = new PregateCheckResult(check.Name, PregateStatus.Red, e.Message);
            }
            if (result is null)
            {
                // Потолок/отмена — общий токен гасит обе полосы; свою полосу заканчиваем,
                // отказ соберётся после WhenAll по всем оборванным
                aborted.Add(index);
                return;
            }
            // Длительность — только у выполненной проверки: NotRun процесса не запускал
            if (result.Status is PregateStatus.Green or PregateStatus.Red)
                result = result with { ElapsedSeconds = watch.Elapsed.TotalSeconds };
            slots[index] = result;
        }
    }

    // Ключ полосы: пустая или пробельная Lane — «back»
    internal static string LaneKey(string? lane) =>
        string.IsNullOrWhiteSpace(lane) ? "back" : lane.Trim();

    // Отказ «предгейт остановлен»: потолок называем обязательно. Потолок потребителя
    // (TaskPregateService) ставится ДО git-проверок дерева, поэтому истекает он раньше
    // внутреннего — в боевом пути в отказ уходит именно эта ветка, и без числа исполнитель
    // не отличил бы исчерпание потолка от ошибки проверки.
    internal string StoppedRefusal() =>
        $"Предгейт остановлен (потолок предгейта — {CeilingSeconds} с).";

    // Текст отказа по потолку: печатаем ПРИМЕНЁННЫЙ потолок (CeilingSeconds), а не сырое
    // число из конфигурации. Иначе текст разошёлся бы с фактом: потолок применяется
    // очищенным, а печатался бы мусорный (или снятый потолок шва).
    internal string CeilingRefusal(string checkName) =>
        $"Проверка «{checkName}» не уложилась в общий потолок предгейта {CeilingSeconds} с (вместе с очередью сборок). ";

    // Пропущенные проверки (не касаются изменений) не выполнялись — выполненными не называются
    private static string Progress(IReadOnlyList<PregateCheckResult> results)
    {
        var done = results.Where(r => r.Status != PregateStatus.Skipped).ToList();
        var skipped = results.Count - done.Count;
        var text = done.Count == 0
            ? "Выполненных проверок нет."
            : "Уже выполнено: " + string.Join(", ", done.Select(r => $"{r.Name} — {r.Status}")) + ".";
        return skipped == 0 ? text : text + $" Пропущено как не касающихся изменений: {skipped}.";
    }

    private static bool Applies(PregateCheckOptions check, IReadOnlyCollection<string>? changed) =>
        check.WhenChanged.Count == 0 || changed is null
        || changed.Any(f => check.WhenChanged.Any(p => f.Replace('\\', '/').StartsWith(p, StringComparison.Ordinal)));

    // null — оборвано (отмена или потолок)
    private async Task<PregateCheckResult?> RunProcessAsync(PregateCheckOptions check, PregateRequest request,
        ConcurrentDictionary<string, BuildFingerprintStore> localBuilds, CancellationToken limit)
    {
        if (string.IsNullOrWhiteSpace(check.Command))
            return new PregateCheckResult(check.Name, PregateStatus.Red, "в конфиге Pregate не задан Command");
        string workDir;
        try { workDir = SafePath.Join(request.WorkingDirectory, check.WorkingDirectory); }
        catch (UnauthorizedAccessException)
        {
            return new PregateCheckResult(check.Name, PregateStatus.Red, "WorkingDirectory выходит за пределы дерева");
        }

        // Проверка берётся из серверного конфига, а дерево ветки может быть старше файла команды:
        // это неприменимость проверки, а не дефект кода шага — NotRun, процесс не стартует
        if (FirstPathArg(check.Args) is { } path && !PathExists(workDir, path))
            return new PregateCheckResult(check.Name, PregateStatus.NotRun, $"нет файла {path} в этом дереве");

        var turnId = ProcessTurnIds.New();
        var spec = new ProcessSpec
        {
            FileName = check.Command,
            Args = check.Args,
            WorkingDirectory = TestRunService.UpperDriveLetter(workDir),
            Env = ProcessEnv(check),
            RedirectStdin = false,
            Heavy = true,
            PrivateBuildNodes = true,
            Track = true,
            TurnId = turnId,
            SessionId = request.SessionId,
        };
        using var slot = await _pipeline.AcquireAsync(spec, _ => { }, limit, "pregate-" + LaneKey(check.Lane));
        if (slot is null) return null;

        // Отпечаток — ДО старта процесса (сборка внутри него) и под слотом: правка во время
        // сборки не сойдёт за собранную — следующий run_tests увидит другой отпечаток и
        // соберёт (тот же порядок, что в DotnetBuildService). Обход дерева дешёвый, делается
        // на каждую process-проверку: регистрация случится, только если вывод принёс маркер.
        // У каждой проверки отпечаток свой и свежий — доказательство реюза сверяется с
        // текущим состоянием дерева, а не с тем, что было на входе в полосу
        var tree = BuildFingerprintStore.TreeKey(request.WorkingDirectory);
        var fingerprint = BuildFingerprint.Compute(tree);

        // Реюз сборки (ReuseBuildOf): --no-build добавляется, только если свежесть доказана —
        // запись проверки-сборки ЭТОГО прогона (та же полоса) покрывает проект текущим
        // отпечатком и DLL проекта лежит в bin. Сбой доказательства — обычный запуск со сборкой
        var launchArgs = ProvesFreshBuild(check, localBuilds, tree, fingerprint, workDir)
            ? [.. check.Args, "--no-build"]
            : check.Args;

        var retried = false;
        while (true)
        {
            var problems = new List<string>();
            var tail = new Queue<string>();
            var flaky = new FlakyBlock();
            var gate = new object();
            string? builtSlnx = null;
            var sawStale = false;
            void OnLine(string line)
            {
                var cut = line.Length > LineLimit ? line[..LineLimit] : line;
                lock (gate)
                {
                    tail.Enqueue(cut);
                    while (tail.Count > DetailLines) tail.Dequeue();
                    if (problems.Count < DetailLines && IsProblem(line)) problems.Add(cut);
                    flaky.Feed(cut);
                    // Маркер собранного slnx печатается скриптом до сборки; первая строка — своя
                    if (builtSlnx is null && line.StartsWith(BuiltSlnxMarker, StringComparison.Ordinal))
                        builtSlnx = line[BuiltSlnxMarker.Length..].Trim();
                    // Маркеры устаревания — общий набор с прогоном тестов (TestRunService):
                    // те же строки vstest, по которым пропущенная по отпечатку сборка не найдена
                    if (sawStale == false && TestRunService.StaleBuildMarkers
                            .Any(m => line.Contains(m, StringComparison.OrdinalIgnoreCase)))
                        sawStale = true;
                }
            }

            var outcome = await _pipeline.RunProcessAsync(_launchers.ForProject(request.Project),
                spec with { Args = launchArgs }, OnLine, limit);
            if (outcome.Aborted) return null;
            // Флаки зелёного прогона не прощаются молча: статус зелёный, но деталь с ними едет в сводку
            if (outcome.ExitCode == 0)
                lock (gate)
                {
                    // Успешная проверка-сборка регистрирует отпечаток: run_tests по проекту из
                    // собранного slnx пропустит сборку («дерево не менялось»). Путь — от корня
                    // дерева: rooted и увод «..» не регистрируем (Remember читает slnx по нему).
                    // Пишется и в глобальный набор (как прежде), и в локальный этого прогона —
                    // доказательство реюза --no-build последующим проверкам той же полосы
                    if (builtSlnx is { } slnx && IsTreeRelative(slnx))
                    {
                        _pipeline.Fingerprints.Remember(tree, slnx, fingerprint);
                        localBuilds.GetOrAdd(LaneKey(check.Lane), _ => new BuildFingerprintStore())
                            .Remember(tree, slnx, fingerprint);
                    }
                    return new PregateCheckResult(check.Name, PregateStatus.Green, flaky.Detail ?? "");
                }
            // Доказательство соврало: dotnet test с --no-build не нашёл свежей сборки (маркеры
            // устаревания vstest). Один повтор без флага — dotnet test соберёт сам, под тем же
            // слотом: без второго слота, итог — у второго. Отмену и обычную ошибку не повторяем
            if (retried == false && sawStale && launchArgs.Contains("--no-build"))
            {
                retried = true;
                launchArgs = [.. launchArgs.Where(a => a != "--no-build")];
                continue;
            }
            lock (gate)
            {
                var lines = problems.Count > 0 ? problems : [.. tail];
                var head = outcome.ExitCode is { } code ? $"код выхода {code}" : "процесс не вернул код выхода";
                return new PregateCheckResult(check.Name, PregateStatus.Red, head + "\n" + string.Join('\n', lines));
            }
        }
    }

    // Доказательство свежей сборки для ReuseBuildOf: запись ЛОКАЛЬНОГО хранилища этого
    // прогона (та же полоса), покрывающая проект текущим отпечатком, И DLL проекта в bin.
    // Любая неудача — реюза нет: проверка запускается обычно, dotnet test соберёт сам
    private static bool ProvesFreshBuild(PregateCheckOptions check,
        ConcurrentDictionary<string, BuildFingerprintStore> localBuilds, string tree, string fingerprint, string workDir)
    {
        if (check.ReuseBuildOf.Length == 0 || !IsTreeRelative(check.ReuseBuildOf)) return false;
        var local = localBuilds.GetOrAdd(LaneKey(check.Lane), _ => new BuildFingerprintStore());
        return local.Covers(tree, check.ReuseBuildOf, fingerprint) is not null && ProjectBuilt(workDir, check.ReuseBuildOf);
    }

    // Сборка проекта в bin/**: имя сборки — последний сегмент пути (с .csproj снят). Каталог
    // берём от workDir проверки — по той же базе, что и аргумент dotnet test. Нет DLL —
    // запускать с --no-build нечего, будет сборка
    private static bool ProjectBuilt(string workDir, string project)
    {
        var rel = project.Replace('\\', '/');
        var dir = rel.EndsWith(".csproj", StringComparison.OrdinalIgnoreCase)
            ? rel.Contains('/') ? rel[..rel.LastIndexOf('/')] : ""
            : rel;
        var name = dir.Contains('/') ? dir[(dir.LastIndexOf('/') + 1)..] : dir;
        if (name.Length == 0) return false;
        try
        {
            var bin = Path.Combine(workDir, dir.Replace('/', Path.DirectorySeparatorChar), "bin");
            return Directory.EnumerateFiles(bin, name + ".dll", SearchOption.AllDirectories).Any();
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException or ArgumentException or NotSupportedException)
        {
            return false;
        }
    }

    // Окружение процесса проверки: Env из конфига, служебные ключи поверх — разбор вывода на них держится
    internal static Dictionary<string, string> ProcessEnv(PregateCheckOptions check)
    {
        var env = new Dictionary<string, string>(check.Env ?? [], StringComparer.Ordinal)
        {
            // Разбору нужен английский вывод: «error CS…», «warning CS…»
            ["DOTNET_CLI_UI_LANGUAGE"] = "en",
            ["DOTNET_NOLOGO"] = "1",
        };
        return env;
    }

    // Первый аргумент-путь: не опция и с разделителем каталога («scripts/test-shards.py»); «build», «tsc» — не пути.
    // Не-путь (URL, shell-текст, абсолютный путь) проверке не подлежит: процесс стартует как прежде
    private static string? FirstPathArg(IEnumerable<string> args)
    {
        var candidate = args.FirstOrDefault(a => !a.StartsWith('-') && (a.Contains('/') || a.Contains('\\')));
        return candidate is not null && IsPlainRelativePath(candidate) ? candidate : null;
    }

    // Однозначный относительный путь: не rooted, без «:» (диск, схема URL), пробелов и «//»
    private static bool IsPlainRelativePath(string a) =>
        !a.Contains(' ') && !a.Contains(':') && !a.Contains("//") && !a.Contains("\\\\")
        && !a.StartsWith('/') && !a.StartsWith('\\') && !Path.IsPathRooted(a);

    // Путь от корня дерева (для маркера собранного slnx): не rooted и без сегментов «..»
    private static bool IsTreeRelative(string path) =>
        !Path.IsPathRooted(path) && !path.Split('/', '\\').Contains("..");

    private static bool PathExists(string workDir, string path)
    {
        try
        {
            var full = SafePath.Join(workDir, path.Replace('\\', Path.DirectorySeparatorChar));
            return File.Exists(full) || Directory.Exists(full);
        }
        catch (Exception e) when (e is UnauthorizedAccessException or ArgumentException or IOException or NotSupportedException)
        {
            return true; // выход за дерево или негодный путь — не наш случай, пусть решает сам процесс
        }
    }

    // Оба занятых замка дерева до конца предгейта: Dispose в обратном порядке не важен —
    // каждый снимает только своё семейство и (последний) маркер «дерево занято»
    private sealed class JointLock(IDisposable dotnet, IDisposable node) : IDisposable
    {
        public static IDisposable DotnetAndNode(IDisposable dotnet, IDisposable node) => new JointLock(dotnet, node);

        public void Dispose()
        {
            dotnet.Dispose();
            node.Dispose();
        }
    }

    // Блок «Флаки (прошли со второго раза): N» из вывода scripts/test-shards.py: заголовок и следом строки
    // «  FQN» с отступом; блок кончается первой строкой без отступа. Повторный блок заменяет прежний
    private sealed class FlakyBlock
    {
        private string? _header;
        private readonly List<string> _fqns = [];
        private bool _open;

        public void Feed(string line)
        {
            if (line.StartsWith(PregateRules.FlakyHeader, StringComparison.Ordinal))
            {
                _header = line.TrimEnd();
                _fqns.Clear();
                _open = true;
                return;
            }
            if (!_open) return;
            if (line.Length > 0 && char.IsWhiteSpace(line[0]) && line.Trim().Length > 0)
            {
                if (_fqns.Count < DetailLines) _fqns.Add(line.Trim());
            }
            else _open = false;
        }

        // Заголовок блока и до DetailLines FQN; null — блока не было
        public string? Detail => _header is null ? null : string.Join('\n', [_header, .. _fqns]);
    }

    // Строка с диагностикой компилятора или линтера: «warning CS8618», «error TS2322», «: error »
    private static bool IsProblem(string line) =>
        line.Contains("warning ", StringComparison.OrdinalIgnoreCase)
        || line.Contains("error ", StringComparison.OrdinalIgnoreCase)
        || line.Contains("error:", StringComparison.OrdinalIgnoreCase);

    private async Task<PregateCheckResult?> RunUiProbeAsync(PregateCheckOptions check, PregateRequest request,
        CancellationToken limit)
    {
        if (request.UiRoutes is not { Count: > 0 } routes)
            return new PregateCheckResult(check.Name, PregateStatus.NotRun,
                "маршрут не задан: добавь в постановку задачи строку «UI-маршруты: /#/страница, …»");
        if (_uiProbe is null)
            return new PregateCheckResult(check.Name, PregateStatus.NotRun, "замер интерфейса недоступен");
        if (!Uri.TryCreate(check.Origin, UriKind.Absolute, out _))
            return new PregateCheckResult(check.Name, PregateStatus.NotRun, "адрес стенда (Origin) не задан в конфиге Pregate");
        string directory;
        try { directory = SafePath.Join(request.WorkingDirectory, check.Directory); }
        catch (UnauthorizedAccessException)
        {
            return new PregateCheckResult(check.Name, PregateStatus.Red, "Directory выходит за пределы дерева");
        }

        var viewports = check.Viewports.Count > 0 ? check.Viewports : [.. UiProbeReport.DefaultViewports];
        var found = new List<string>();
        foreach (var route in routes)
        {
            var probe = await _uiProbe.RunAsync(new UiProbeRequest(request.Project, request.WorkingDirectory, directory,
                request.SessionId, check.Origin, route, viewports, UiProbeReport.DefaultMinTargetPx, null, null, null),
                progress: null, limit);
            if (probe.Cancelled || probe.TimedOut) return null;
            // Нет стенда — причина вне кода шага: не красное, но и не замер (NotRun)
            if (probe.Refusal is { } refusal) return new PregateCheckResult(check.Name, PregateStatus.NotRun, refusal);
            if (probe.Json is not { } json)
                return new PregateCheckResult(check.Name, PregateStatus.Red, $"{route}: " + (probe.Failure ?? "замер не состоялся"));

            var totals = JsonNode.Parse(json)?["totals"] as JsonObject;
            found.AddRange(totals?.Where(kv => kv.Value is JsonValue v && v.TryGetValue<int>(out var n) && n > 0)
                .Select(kv => $"{route} {kv.Key}: {kv.Value}") ?? []);
        }
        return found.Count == 0
            ? new PregateCheckResult(check.Name, PregateStatus.Green)
            : new PregateCheckResult(check.Name, PregateStatus.Red, "находки ui_probe — " + string.Join(", ", found));
    }
}
