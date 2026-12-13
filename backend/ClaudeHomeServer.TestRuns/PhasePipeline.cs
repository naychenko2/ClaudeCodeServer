using System.Collections.Concurrent;
using System.Diagnostics;
using ClaudeHomeServer.Services.Execution;

namespace ClaudeHomeServer.Services.TestRuns;

// Конвейер фаз: общая часть движков, запускающих тяжёлые процессы агента в среде проекта, —
// прогона тестов (TestRunService) и сборки/стенда инструментов `dev`
// (docs/research/build-stand-progress-2026-10.md, раздел «Движок»). Что умеет сам конвейер:
//  • блокировка «одно дерево — один тяжёлый прогон ВНУТРИ семейства рантайма»: dotnet-прогоны
//    (dotnet build/test, бэковая полоса предгейта) дерутся за obj/bin, node-прогоны (npm build,
//    vitest, Playwright, фронтовая полоса предгейта) — за node_modules и выходные каталоги;
//    между семействами общих артефактов нет, поэтому dotnet и node в одном дереве идут
//    одновременно. Экземпляр конвейера обязан быть один на процесс (DI-синглтон);
//  • папка артефактов `.cc-attachments/{подкаталог}/{runId}`;
//  • серверный потолок, общий на весь конвейер вместе с ожиданием очереди;
//  • захват слота BuildConcurrencyGate с сигналом «встал в очередь»;
//  • фаза-процесс: старт через лаунчер, вычитка обоих потоков построчно, гашение ДЕРЕВА по
//    отмене или потолку (в песочнице — по TurnId из spec).
// Разбор строк, этапы и форма итога — у вызывающего движка: конвейер о видах прогонов не знает.
public sealed class PhasePipeline
{
    private readonly BuildConcurrencyGate? _gate;
    private readonly TimeSpan _exitGrace;

    // Семейства замка дерева: dotnet (dotnet build/test, бэковая полоса предгейта) и node
    // (npm build, vitest, Playwright, фронтовая полоса предгейта). Одно дерево + одно семейство —
    // отказ («подерутся за obj/bin»); разные семейства одного дерева — оба идут.
    public const string DotnetFamily = "dotnet";
    public const string NodeFamily = "node";

    // Идущие прогоны: ключ «семейство + нормализованный полный путь дерева»
    private readonly ConcurrentDictionary<string, byte> _running =
        new(OperatingSystem.IsWindows() ? StringComparer.OrdinalIgnoreCase : StringComparer.Ordinal);

    // Сколько семейств держат дерево прямо сейчас (для маркера «дерево занято»): маркер один
    // на дерево — сторож агента ждёт его исчезновения, значит сносить его вправе последний
    private readonly ConcurrentDictionary<string, int> _markerOwners =
        new(OperatingSystem.IsWindows() ? StringComparer.OrdinalIgnoreCase : StringComparer.Ordinal);

    // Порядок захвата маркера и записи в оба словаря: TryLockTree/TreeLock.Dispose читают и
    // пишут их вместе; без него гонка двух TryLockTree одного дерева из двух семейств могла
    // бы снять маркер в окне между проверкой счётчика и записью
    private readonly object _sync = new();

    private readonly ILogger<PhasePipeline>? _logger;

    public PhasePipeline(ILogger<PhasePipeline>? logger = null) : this(null, TimeSpan.FromSeconds(10), logger) { }

    // Для тестов: свой экземпляр гейта вместо процесс-глобального и короткая пауза на выход
    internal PhasePipeline(BuildConcurrencyGate? gate, TimeSpan exitGrace, ILogger<PhasePipeline>? logger = null)
    {
        _gate = gate;
        _exitGrace = exitGrace;
        _logger = logger;
    }

    // Отпечатки успешных сборок — один набор на процесс, как и блокировка дерева: их пишут и
    // прогон тестов, и инструмент build, читает прогон тестов
    public BuildFingerprintStore Fingerprints { get; } = new();

    // Гейт читается на каждый прогон: Configure со старта хоста подменяет Instance
    public BuildConcurrencyGate Gate => _gate ?? BuildConcurrencyGate.Instance;

    // Занять дерево под прогон СВОЕГО семейства; null — семейство уже занято другим прогоном.
    // Освобождение — Dispose
    public IDisposable? TryLockTree(string workingDirectory, string family)
    {
        var tree = Path.GetFullPath(workingDirectory)
            .TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
        var key = family + "\x1f" + tree;
        lock (_sync)
        {
            if (_running.ContainsKey(key)) return null;
            _running.TryAdd(key, 0);
            // Маркер ставит первый захвативший дерево, снимает последний освободивший: на время
            // одного node-прогона маркер живёт и в окне идущего рядом dotnet-прогона
            var owners = _markerOwners.AddOrUpdate(tree, 1, (_, count) => count + 1);
            if (owners == 1)
            {
                var marker = Path.Combine(tree, BusyMarker);
                PutBusyMarker(tree, marker);
                return new TreeLock(this, key, tree, marker);
            }
        }
        return new TreeLock(this, key, tree, Path.Combine(tree, BusyMarker));
    }

    // Файл-маркер «дерево занято»: блокировка живёт в памяти, а ждать её конца агенту нужно
    // серверным сторожем (watch_start), которому видна только файловая система
    public const string BusyMarker = TreeExcludes.AttachmentsDir + "/tree-busy";

    // Хвост отказа «дерево занято»: ждать петлёй в ходе нельзя — ход кончается, а ожившие
    // после него вызовы гасит предохранитель ClaudeSession (инцидент 10.10.2026)
    public const string BusyWaitHint =
        " Не жди петлёй и паузами: поставь сторожа watch_start, который дождётся исчезновения файла "
        + BusyMarker + " в корне этого рабочего дерева (сторож опрашивает из корня проекта — путь пиши полный), "
        + "timeout_minutes 15, и закончи ход; по будильнику повтори вызов. Пример poll_command: "
        + "cmd — if exist <полный путь> (exit 1) else (exit 0); bash — test ! -e <полный путь>.";

    // Маркер — best effort: не вышло (ссылка по пути, диск) — прогон идёт без него. Оставшийся
    // от упавшего хоста маркер ложный (блокировка уже наша), поэтому сносится перед записью
    private static void PutBusyMarker(string root, string marker)
    {
        try
        {
            var dir = Path.GetDirectoryName(marker)!;
            if (!TreeFiles.NoLinksUnder(root, dir)) return;
            Directory.CreateDirectory(dir);
            if (TreeFiles.NoLinksUnder(root, marker) && File.Exists(marker)) File.Delete(marker);
            TreeFiles.CreateNewInTree(root, marker)?.Dispose();
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException) { }
    }

    // Замок одного семейства одного дерева: снимает запись в словаре и (последний) — маркер
    private sealed class TreeLock(PhasePipeline owner, string key, string tree, string marker) : IDisposable
    {
        public void Dispose()
        {
            lock (owner._sync)
            {
                owner._running.TryRemove(key, out _);
                var owners = owner._markerOwners.AddOrUpdate(tree, 0, (_, count) => Math.Max(0, count - 1));
                if (owners == 0)
                {
                    owner._markerOwners.TryRemove(tree, out _);
                    try
                    {
                        if (TreeFiles.NoLinksUnder(tree, marker)) File.Delete(marker);
                    }
                    catch (Exception e) when (e is IOException or UnauthorizedAccessException) { }
                }
            }
        }
    }

    public const string LogName = "console.log";

    // Папка артефактов прогона: Relative — относительно рабочего дерева (для модели),
    // Full — полный путь хоста. Каталог создаёт бэкенд на ХОСТЕ в дереве, которое пишет агент:
    // ни один каталог от корня до неё не должен быть ссылкой (проверка до создания и после),
    // иначе хост создавал бы каталоги и писал лог за деревом. Ссылка по пути — InTree=false:
    // прогон идёт как обычно, но хост в эту папку не пишет и отчёты из неё не читает
    public static PhaseArtifacts CreateArtifacts(string workingDirectory, string subdir)
    {
        var runId = $"{DateTime.UtcNow:yyyyMMdd-HHmmss}-{Guid.NewGuid().ToString("N")[..6]}";
        var relative = $"{TreeExcludes.AttachmentsDir}/{subdir}/{runId}";
        var full = Path.Combine(workingDirectory, TreeExcludes.AttachmentsDir, subdir, runId);
        var inTree = TreeFiles.NoLinksUnder(workingDirectory, full);
        if (inTree)
        {
            try
            {
                Directory.CreateDirectory(full);
                inTree = TreeFiles.NoLinksUnder(workingDirectory, full);
            }
            catch (Exception e) when (e is IOException or UnauthorizedAccessException)
            {
                inTree = false;
            }
        }
        return new PhaseArtifacts(runId, relative, full, inTree);
    }

    // Полный лог прогона — НОВЫЙ файл console.log в папке артефактов (подложенная ссылка или
    // файл на его месте — отказ, а не запись сквозь). null — лог не пишется, прогон идёт
    public static StreamWriter? OpenLog(string workingDirectory, PhaseArtifacts artifacts) =>
        artifacts.InTree && TreeFiles.CreateNewInTree(workingDirectory, Path.Combine(artifacts.Full, LogName)) is { } stream
            ? new StreamWriter(stream, new System.Text.UTF8Encoding(false))
            : null;

    // Потолок создания папки артефактов и лога (CreateArtifactsAsync)
    public static readonly TimeSpan ArtifactsTimeout = TimeSpan.FromSeconds(5);

    // Папка артефактов и лог — синхронная работа с диском дерева агента, а зовут её под
    // блокировкой дерева: поэтому в пуле под потолком и токеном. Не уложились или отменено —
    // прогон идёт без лога (InTree=false, Log=null); опоздавший лог закроется, когда доедет.
    // Брать их ДО блокировки нельзя без мусора: отказ «дерево занято» оставлял бы пустые папки
    public static async Task<(PhaseArtifacts Artifacts, StreamWriter? Log)> CreateArtifactsAsync(
        string workingDirectory, string subdir, TimeSpan timeout, CancellationToken ct)
    {
        var work = Task.Run(() =>
        {
            var artifacts = CreateArtifacts(workingDirectory, subdir);
            return (artifacts, OpenLog(workingDirectory, artifacts));
        }, CancellationToken.None);
        try
        {
            return await work.WaitAsync(timeout, ct);
        }
        catch (Exception e) when (e is TimeoutException or OperationCanceledException)
        {
            _ = work.ContinueWith(t => { if (t.IsCompletedSuccessfully) t.Result.Item2?.Dispose(); },
                CancellationToken.None, TaskContinuationOptions.None, TaskScheduler.Default);
            return (new PhaseArtifacts("", "", "", InTree: false), null);
        }
    }

    // Серверный потолок включает ожидание очереди: иначе долгая очередь съела бы запас до
    // обрыва вызова CLI
    public static CancellationTokenSource Ceiling(int seconds, CancellationToken ct)
    {
        var limit = CancellationTokenSource.CreateLinkedTokenSource(ct);
        limit.CancelAfter(TimeSpan.FromSeconds(seconds));
        return limit;
    }

    // Захват слота гейта. Свободно — сразу; иначе onQueued(лимит гейта) и ожидание. null —
    // оборвано в очереди (отмена или потолок): процесс не запускался
    public async Task<IDisposable?> AcquireAsync(ProcessSpec spec, Action<int> onQueued, CancellationToken limit,
        string operation = "other")
    {
        var gate = Gate;
        var slot = gate.TryAcquire(spec);
        var queued = slot is null;
        var start = Stopwatch.GetTimestamp();
        if (slot is null)
        {
            onQueued(gate.Limit);
            try
            {
                slot = await gate.AcquireAsync(spec, limit);
            }
            catch (OperationCanceledException)
            {
                _logger?.LogInformation("BuildQueue operation={Operation} limit={Limit} status=cancelled waitMs={WaitMs} heldMs=0",
                    operation, gate.Limit, (long)Stopwatch.GetElapsedTime(start).TotalMilliseconds);
                return null;
            }
        }
        if (_logger is null || !spec.Heavy || gate.Limit == 0) return slot;
        var acquired = Stopwatch.GetTimestamp();
        return new MeasuredSlot(slot, _logger, operation, gate.Limit, acquired,
            queued ? (long)Stopwatch.GetElapsedTime(start, acquired).TotalMilliseconds : 0);
    }

    // Один замер на занятие слота, даже если под ним несколько фаз и шардов.
    private sealed class MeasuredSlot(IDisposable slot, ILogger logger, string operation, int limit,
        long acquired, long waitMs) : IDisposable
    {
        private int _released;

        public void Dispose()
        {
            if (Interlocked.Exchange(ref _released, 1) != 0) return;
            var heldMs = (long)Stopwatch.GetElapsedTime(acquired).TotalMilliseconds;
            slot.Dispose();
            logger.LogInformation("BuildQueue operation={Operation} limit={Limit} status=released waitMs={WaitMs} heldMs={HeldMs}",
                operation, limit, waitMs, heldMs);
        }
    }

    // Один процесс фазы: старт, вычитка обоих потоков (onLine зовётся из двух потоков сразу —
    // синхронизация на вызывающем), гашение дерева по отмене/потолку. TurnId берётся из spec:
    // без метки kill docker-клиента не трогает процесс в контейнере. Сбой Start (нет
    // dotnet/node, отказ среды) уходит наверх: слот и блокировку освобождают using вызывающего
    // started — сразу после старта (замер RSS дерева шардов по PID); его сбой фазу не роняет
    public async Task<PhaseOutcome> RunProcessAsync(IProcessLauncher launcher, ProcessSpec spec,
        Action<string> onLine, CancellationToken limit, Action<Process>? started = null)
    {
        using var process = launcher.Start(spec);
        try { started?.Invoke(process); }
        catch (Exception e) when (e is InvalidOperationException or System.ComponentModel.Win32Exception) { }
        var readers = Task.WhenAll(
            PumpAsync(process.StandardOutput, onLine),
            PumpAsync(process.StandardError, onLine));

        var aborted = false;
        try
        {
            await process.WaitForExitAsync(limit);
        }
        catch (OperationCanceledException)
        {
            aborted = true;
            // Гасим ДЕРЕВО: testhost, воркеры vitest, браузер, узлы MSBuild — потомки; в песочнице — по TurnId
            launcher.Kill(process, spec.TurnId);
            try { await process.WaitForExitAsync().WaitAsync(_exitGrace); }
            catch (TimeoutException) { /* процесс не умер за паузу — итог всё равно отдаём */ }
        }

        // Потоки закрываются с выходом процесса; внук, державший пайп, не должен задержать
        // ответ навсегда
        try { await readers.WaitAsync(_exitGrace); }
        catch (TimeoutException) { }

        int? exit = process.HasExited ? SafeExitCode(process) : null;
        return new PhaseOutcome(exit, aborted);
    }

    private static int? SafeExitCode(Process process)
    {
        try { return process.ExitCode; }
        catch (InvalidOperationException) { return null; }
    }

    private static async Task PumpAsync(StreamReader reader, Action<string> onLine)
    {
        try
        {
            while (await reader.ReadLineAsync() is { } line) onLine(line);
        }
        catch (Exception e) when (e is IOException or ObjectDisposedException)
        {
            // Поток закрыт гашением процесса — вывод до этого места уже учтён
        }
    }
}

// Папка артефактов одного прогона (см. PhasePipeline.CreateArtifacts); InTree=false — по пути
// ссылка, хост туда не пишет и оттуда не читает
public sealed record PhaseArtifacts(string RunId, string Relative, string Full, bool InTree);

// Итог процесса фазы: код выхода (null — процесс не завершился) и признак гашения
public readonly record struct PhaseOutcome(int? ExitCode, bool Aborted);
