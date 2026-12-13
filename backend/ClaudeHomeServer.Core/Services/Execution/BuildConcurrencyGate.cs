using System.Diagnostics;
using Microsoft.Extensions.Configuration;

namespace ClaudeHomeServer.Services.Execution;

// Ограничитель одновременных ТЯЖЁЛЫХ запусков local-среды (инцидент 2026-09-21: systemd-oomd
// третий раз за три дня убил прод, ccs-agents.slice держал 18,1 GB в четырёх параллельных
// прогонах). Изоляция в scope (IsolationOptions) лечит, КУДА бьёт oomd, — пределы там заданы
// per-scope, а число одновременных scope не ограничено ничем: три заведённые подряд задачи с
// worktree = три `dotnet build -m:4` разом.
//
// ЕДИНСТВЕННЫЙ счётчик на процесс (Instance): второй семафор где-то ещё — вторая точка правды,
// и общий потолок перестаёт быть потолком. Статика, а не DI, — симметрично IsolationOptions и
// LocalProcessRunner: они тоже процесс-глобальны, а WorktreeBuildWarmup создаётся руками.
//
// ЧТО ПОД ГЕЙТОМ. Только spec с явной меткой Heavy (см. ProcessSpec.Heavy). Лёгкие запуски —
// git status/diff, которых сотни, проба MCP, one-shot claude — проходят насквозь БЕЗ ожидания:
// очередь из них парализовала бы git-бар.
//
// ЧЕГО ГЕЙТ НЕ ВИДИТ (осознанно). Сборку, которую агент запускает ВНУТРИ хода своим Bash, —
// она не отдельный spec, а потомок процесса claude CLI. Ход слот не занимает и не ждёт его
// никогда, поэтому дедлок «ход ждёт слот, занятый прогревом того же дерева» невозможен по
// конструкции, а не по договорённости.
//
// Учёт занятий слота («BuildQueue …») живёт В ГЕЙТЕ — один на всех держателей слота:
// конвейер прогонов/сборок (PhasePipeline), прогрев worktree, сборка фильмов. Запись несёт
// только словарь полей BuildQueueRecord: произвольные строки вызывающих (имена операций,
// полосы, пути из spec) в лог не попадают — неизвестное сворачивается в "other".
public sealed class BuildConcurrencyGate
{
    // Потолок по умолчанию: два тяжёлых прогона рядом с ходами агентов машина переживает,
    // четыре (замер инцидента) — нет. Откат без пересборки — явный 0 в конфиге, как у
    // BuildNodeReuse.
    public const int DefaultLimit = 2;

    public static BuildConcurrencyGate Instance { get; private set; } = new(DefaultLimit);

    // Приёмник записей учёта: гейт сам пишет занятие слота — ожидание, занятие, исход.
    // Ставится на старте хоста рядом с Configure. Статик: Configure может подменить Instance,
    // а приёмник переживает подмену — это факт процесса, как и сам потолок. Читается в момент
    // записи, не при захвате: порядок «Configure → SetObserver» на старте хоста не важен.
    private static ILogger? _hostObserver;

    public static void SetObserver(ILogger? observer) => _hostObserver = observer;

    // Установка потолка со старта хоста. Не сеттер: гейт — объект СО СОСТОЯНИЕМ (занятые слоты),
    // и подмена на ходу отдала бы новому гейту полный потолок поверх уже идущих сборок, а
    // освобождение старых слотов ушло бы в никуда. В бою хост один, но WebApplicationFactory
    // поднимает его десятками за тестовый прогон — прежний потолок с тем же значением сохраняем.
    public static void Configure(int limit)
    {
        if (Instance.Limit == (limit > 0 ? limit : 0)) return;
        Instance = new BuildConcurrencyGate(limit);
    }

    // 0 — без ограничения (сквозной проход); отрицательное значение из конфига читается так же
    private readonly SemaphoreSlim? _slots;

    // Личный приёмник (тесты подсовывают свой); без него — процессный (см. _hostObserver).
    // Читается при КАЖДОЙ записи: до первого захвата мог отработать SetObserver (порядок
    // старта хоста), и захват не должен терять приёмник
    private readonly ILogger? _observer;
    private ILogger? Observer => _observer ?? _hostObserver;

    public BuildConcurrencyGate(int limit, ILogger? observer = null)
    {
        Limit = limit > 0 ? limit : 0;
        _slots = Limit > 0 ? new SemaphoreSlim(Limit, Limit) : null;
        _observer = observer;
    }

    public int Limit { get; }

    // Свободных слотов; без ограничения — int.MaxValue (для диагностики и тестов)
    public int Available => _slots?.CurrentCount ?? int.MaxValue;

    // Признак «тяжёлого» запуска — ОДНА формула на весь продукт. Читает явную метку spec, а не
    // угадывает по имени команды: `dotnet` — это и `build`, и `dotnet --version`, и запуск
    // dev-сервера проекта, и эвристика по имени ловила бы их все.
    public static bool IsHeavy(ProcessSpec spec) => spec.Heavy;

    // Слот под запуск spec. Лёгкий spec и выключенный потолок возвращают пустой токен (None) —
    // вызывающий не платит ни переключением контекста, ни ожиданием, и учёта не делает.
    // Возвращённый токен обязан быть освобождён по выходу процесса (using/finally), иначе слот
    // утекает до рестарта. operation — ключ конкретного захвата из словаря учёта, lane —
    // полоса «back»/«front»: произвольные значения (в том числе с путями и полосами внутри)
    // сворачиваются в "other" и в запись не утекают.
    public Task<BuildSlot> AcquireAsync(ProcessSpec spec, CancellationToken ct = default,
        string operation = "other", string lane = "other") =>
        _slots is null || !IsHeavy(spec) ? Task.FromResult(BuildSlot.None) : AcquireSlotAsync(ct, operation, lane);

    // Слот без ожидания: взят — токен, занято — null. Нужен вызывающему, который обязан решить
    // «стартовать сейчас или уйти ждать в фон», не заблокировав свой поток (WorktreeBuildWarmup,
    // ожидание ffmpeg-сборки). Неудача пробы записи не делает.
    public BuildSlot? TryAcquire(ProcessSpec spec, string operation = "other", string lane = "other")
    {
        if (_slots is null || !IsHeavy(spec)) return BuildSlot.None;
        return _slots.Wait(0) ? NewSlot(operation, lane, 0) : null;
    }

    private async Task<BuildSlot> AcquireSlotAsync(CancellationToken ct, string operation, string lane)
    {
        var start = Stopwatch.GetTimestamp();
        try
        {
            await _slots!.WaitAsync(ct);
        }
        catch (OperationCanceledException)
        {
            // Оборот в очереди — исход пишется РОВНО один раз и исключение пробрасывается
            // наверх: вызывающий отслеживает отмену именно исключением. Повтора записи нет:
            // слот не возвращён, Dispose у отменённого ожидания не зовётся
            Report(new BuildQueueRecord(NormalizeOperation(operation), NormalizeLane(lane), Limit,
                "cancelled", (long)Stopwatch.GetElapsedTime(start).TotalMilliseconds, 0, Started: false));
            throw;
        }
        return NewSlot(operation, lane, (long)Stopwatch.GetElapsedTime(start).TotalMilliseconds);
    }

    private BuildSlot NewSlot(string operation, string lane, long waitMs) =>
        new(this, _slots!, NormalizeOperation(operation), NormalizeLane(lane), Limit,
            Stopwatch.GetTimestamp(), waitMs);

    // Словарь операций учёта: в запись идут только известные значения. Всё остальное
    // (включая префикс предгейта «pregate-<полоса>» и любые случайные строки) сворачивается —
    // в лог не утекает ни FileName, ни Args, ни WorkingDirectory вызывающего
    private static string NormalizeOperation(string operation) =>
        operation.StartsWith("pregate", StringComparison.Ordinal) ? "pregate"
        : operation is "dotnet-build" or "dotnet-test" or "node-test" or "npm-build"
            or "ui-probe" or "warmup" or "ffmpeg-assemble" ? operation : "other";

    // Полоса: в учёт идут только «back» и «front», любое неизвестное (в том числе произвольное
    // значение из чужого конфига) сворачивается в "other" — чужая полоса в лог не утекает
    private static string NormalizeLane(string lane) => lane is "back" or "front" ? lane : "other";

    // Единственная точка записей учёта. Сбой приёмника не удерживает слот (возврат сделан
    // ДО вызова) и не меняет результат (сломанный лог не роняет сборку). internal — зовёт
    // BuildSlot из Dispose
    internal void Report(BuildQueueRecord record)
    {
        var observer = Observer;
        if (observer is null) return;
        try
        {
            observer.LogInformation(
                "BuildQueue operation={Operation} lane={Lane} limit={Limit} status={Status} waitMs={WaitMs} heldMs={HeldMs} started={Started}",
                record.Operation, record.Lane, record.Limit, record.Status,
                record.WaitMs, record.HeldMs, record.Started);
        }
        catch
        {
            // приёмник учёта — диагностика, его отказ не меняет исход захвата
        }
    }

    // Потолок читается НЕЗАВИСИМО от Isolation:Enabled: он про то, сколько сборок идёт разом,
    // а не в каком cgroup они живут, и нужен даже там, где обёртки systemd-run нет
    // (Windows, dev-контейнер). Снимается только своим ключом — 0.
    public static int LimitFromConfig(IConfiguration config) =>
        config.GetValue("Execution:Isolation:MaxConcurrentBuilds", DefaultLimit);

    public static BuildConcurrencyGate FromConfig(IConfiguration config) => new(LimitFromConfig(config));
}

// Запись учёта одного занятия слота: набор полей ЗАКРЫТ — только операция, полоса, лимит,
// статус, времена и признак старта. Никаких строк вызывающего (имена файлов, аргументы, пути,
// произвольные полосы) сюда не кладётся: запись проверяется рефлексией в BuildConcurrencyGateTests
internal sealed record BuildQueueRecord(string Operation, string Lane, int Limit, string Status,
    long WaitMs, long HeldMs, bool Started);

// Токен занятого слота: освобождение ровно ОДИН раз — один Interlocked и на возврат
// семафора, и на запись учёта. Лёгкие запуски и выключенный потолок получают пустой None:
// ни возврата, ни записей.
public sealed class BuildSlot : IDisposable
{
    internal static readonly BuildSlot None = new();

    private BuildSlot()
    {
        _operation = "";
        _lane = "";
    }

    internal BuildSlot(BuildConcurrencyGate gate, SemaphoreSlim slots, string operation, string lane,
        int limit, long acquired, long waitMs)
    {
        _gate = gate;
        _slots = slots;
        _operation = operation;
        _lane = lane;
        _limit = limit;
        _acquired = acquired;
        _waitMs = waitMs;
    }

    private readonly BuildConcurrencyGate? _gate;
    private readonly SemaphoreSlim? _slots;
    private readonly string _operation;
    private readonly string _lane;
    private readonly int _limit;
    private readonly long _acquired;
    private readonly long _waitMs;
    private int _released;
    private int _started;

    // Признак «процесс под слотом запущен»: держатель помечает его после удачного старта.
    // В запись уходит полем started: уступка в очереди и оборванное ожидание остаются false
    public void MarkStarted() => Volatile.Write(ref _started, 1);

    public void Dispose()
    {
        // Пустой токен (лёгкий spec / нулевой потолок) — возвращать и записывать нечего
        if (_slots is null || _gate is null) return;
        // Повторный Dispose (двойной using на одном токене) слот поднимает выше потолка —
        // тихо и навсегда; запись тоже срабатывает один раз
        if (Interlocked.Exchange(ref _released, 1) != 0) return;
        // Слот возвращаем ПЕРВЫМ: сбой приёмника не держит живой слот
        _slots.Release();
        _gate.Report(new BuildQueueRecord(_operation, _lane, _limit, "released", _waitMs,
            (long)Stopwatch.GetElapsedTime(_acquired).TotalMilliseconds, Volatile.Read(ref _started) != 0));
    }
}