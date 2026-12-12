namespace ClaudeHomeServer.Services.Hygiene;

// Режим гигиены: Off — только тревога о диске; DryRun — проход без удаления (решения в журнал);
// On — удаление через HygieneExecutor. Совместимость со старым полем Enabled:
// Enabled=false → Off (боевой конфиг не правится), Enabled=true без Mode → DryRun (fail-safe).
public enum HygieneMode { Off, DryRun, On }

// Настройки уборки worktree и /tmp — секция «WorktreeCleanup» (машинные значения — в
// appsettings.Local.json). Уборка стирает только воспроизводимое (bin/obj/dist/node_modules,
// временные каталоги тестов); снос самого worktree ограничен «влит + чисто + простаивает».
//
// "WorktreeCleanup": {
//   "Enabled": true,               // false → Mode=Off независимо от Mode
//   "Mode": "DryRun",              // Off | DryRun | On; без Mode при Enabled=true → DryRun
//   "IdleHours": 24,               // worktree без процессов и правок столько часов — чистим
//   "NightFromHour": 2,            // ночное окно полного прохода (локальное время)
//   "NightToHour": 6,
//   "RemoveMergedWorktrees": true, // снимать worktree, чья ветка влита и дерево чистое
//   "CleanNodeModules": true,
//   "TmpMaxAgeHours": 2,
//   "MinFreeGb": 100,              // свободно на корне меньше — уведомление админам
//   "AlertCooldownHours": 12,
//   "MaxRemovalsPerPass": 50,      // потолок сносов за проход (курсор продолжает следующей ночью)
//   "PassBudgetMinutes": 45,       // бюджет времени прохода
//   "DayPassEnabled": true,        // дневной лёгкий проход (S7): только Mode On, раз в час
//   "DayFromHour": 9,              // дневное окно (рабочие часы, локальное время)
//   "DayToHour": 22,
//   "IdleDayHours": 2,             // порог простоя деревьев дневного прохода (часы)
//   "MaxLightTreesPerPass": 20,    // потолок деревьев дневного прохода (курсор продолжает)
//   "LightBudgetMinutes": 5,       // бюджет времени дневного прохода
//   "CollectParallelism": 4,       // потолок одновременных git-проверок при сборе кандидатов
//                                  // (/plan, /scan, ночной проход); 1 — последовательно
//   "PauseUntil": null,            // «не удалять до …» (после миграции/восстановления)
//   "OnlyProjects": null,          // белый список Id проектов; null/пусто — все серверные.
//                                  // S17: при Mode=On пустой список блокирует ночной, дисковый
//                                  // и дневной лёгкий проходы (гейт в HygieneService.TickAsync)
//                                  // и PUT /settings mode=on (409 only_projects_required в
//                                  // HygieneController, независимо от Enabled);
//                                  // S23: и событийные проходы (гейт в RunScopedPassAsync)
//   "AllowAllProjects": false,     // S26: осознанное разрешение уборки по ВСЕМ серверным
//                                  // проектам при пустом OnlyProjects: гейт белого списка
//                                  // (ночной, дисковый, дневной, событийный) не срабатывает,
//                                  // PUT /settings mode=on разрешён с пустым списком.
//                                  // По умолчанию false — защита по умолчанию (S17)
//   "ObservePaths": null           // пути наблюдения (категории 12–13 инвентаря):
//                                  // [{"Path": "...", "Category": 12}] — только объём, без действий
// }

// Путь наблюдения для инвентаря: Category — номер категории (12 — кэши инструментов,
// 13 — чужие каталоги); прочие значения игнорируются.
public sealed record HygieneObservePath(string Path, int Category);

public class HygieneOptions
{
    public HygieneMode Mode { get; init; } = HygieneMode.DryRun;
    public bool Enabled { get; init; } = true;
    public int IdleHours { get; init; } = 24;
    public int NightFromHour { get; init; } = 2;
    public int NightToHour { get; init; } = 6;
    public bool RemoveMergedWorktrees { get; init; } = true;
    public bool CleanNodeModules { get; init; } = true;
    public int TmpMaxAgeHours { get; init; } = 2;
    public int MinFreeGb { get; init; } = 100;
    public int AlertCooldownHours { get; init; } = 12;
    public int MaxRemovalsPerPass { get; init; } = 50;
    public int PassBudgetMinutes { get; init; } = 45;
    // Дневной лёгкий проход (S7): раз в час в дневном окне, только Mode On (Off/DryRun —
    // без работы), только очистка артефактов деревьев, простаивающих ≥ IdleDayHours.
    public bool DayPassEnabled { get; init; } = true;
    public int DayFromHour { get; init; } = 9;
    public int DayToHour { get; init; } = 22;
    public int IdleDayHours { get; init; } = 2;
    public int MaxLightTreesPerPass { get; init; } = 20;
    public int LightBudgetMinutes { get; init; } = 5;
    // Потолок одновременных git-проверок при сборе кандидатов (дефект 627d7933): дорогой
    // этап (/plan, /scan, ночной проход) независим по деревьям, но N одновременных git —
    // компромисс между скоростью и нагрузкой на диск/CPU. 1 — прежнее последовательное.
    public int CollectParallelism { get; init; } = 4;
    public DateTime? PauseUntil { get; init; }
    public IReadOnlyList<string>? OnlyProjects { get; init; }
    // S26: осознанное разрешение (решение Андрея: уборка должна работать по всем
    // проектам — явный флаг в конфиге, а не снятие белого списка) уборки по ВСЕМ
    // серверным проектам при пустом OnlyProjects. По умолчанию false: гейт S17
    // (BlockedByEmptyWhitelist) и 409 PUT /settings mode=on продолжают работать.
    // Гейты на объект (влито, чисто, не занято, ignored) флагом НЕ снимаются.
    public bool AllowAllProjects { get; init; }
    public IReadOnlyList<HygieneObservePath>? ObservePaths { get; init; }

    public static HygieneOptions From(IConfiguration config)
    {
        const string s = "WorktreeCleanup:";
        var enabled = config.GetValue<bool?>(s + "Enabled") ?? true;
        var pauseRaw = config.GetValue<string?>(s + "PauseUntil");
        DateTime? pause = null;
        if (!string.IsNullOrWhiteSpace(pauseRaw) && DateTime.TryParse(pauseRaw, null, System.Globalization.DateTimeStyles.RoundtripKind, out var parsed))
            pause = parsed.ToUniversalTime();
        var only = config.GetSection(s + "OnlyProjects").Get<string[]>();
        // Пути наблюдения: только категории 12–13 и непустые пути, остальное отбрасываем
        var observe = config.GetSection(s + "ObservePaths").Get<HygieneObservePath[]>()
            ?.Where(o => !string.IsNullOrWhiteSpace(o.Path)
                         && o.Category is (int)HygieneCategory.ToolCaches or (int)HygieneCategory.ForeignCatalogs)
            .ToList();
        return new HygieneOptions
        {
            Enabled = enabled,
            Mode = ResolveMode(enabled, config.GetValue<string?>(s + "Mode")),
            IdleHours = Clamp(config.GetValue<int?>(s + "IdleHours"), 1, 24 * 30, 24),
            NightFromHour = Clamp(config.GetValue<int?>(s + "NightFromHour"), 0, 23, 2),
            NightToHour = Clamp(config.GetValue<int?>(s + "NightToHour"), 0, 23, 6),
            RemoveMergedWorktrees = config.GetValue<bool?>(s + "RemoveMergedWorktrees") ?? true,
            CleanNodeModules = config.GetValue<bool?>(s + "CleanNodeModules") ?? true,
            TmpMaxAgeHours = Clamp(config.GetValue<int?>(s + "TmpMaxAgeHours"), 1, 24 * 7, 2),
            MinFreeGb = Clamp(config.GetValue<int?>(s + "MinFreeGb"), 1, 100_000, 100),
            AlertCooldownHours = Clamp(config.GetValue<int?>(s + "AlertCooldownHours"), 1, 24 * 7, 12),
            MaxRemovalsPerPass = Clamp(config.GetValue<int?>(s + "MaxRemovalsPerPass"), 1, 1000, 50),
            PassBudgetMinutes = Clamp(config.GetValue<int?>(s + "PassBudgetMinutes"), 1, 480, 45),
            DayPassEnabled = config.GetValue<bool?>(s + "DayPassEnabled") ?? true,
            DayFromHour = Clamp(config.GetValue<int?>(s + "DayFromHour"), 0, 23, 9),
            DayToHour = Clamp(config.GetValue<int?>(s + "DayToHour"), 0, 23, 22),
            IdleDayHours = Clamp(config.GetValue<int?>(s + "IdleDayHours"), 1, 24 * 7, 2),
            MaxLightTreesPerPass = Clamp(config.GetValue<int?>(s + "MaxLightTreesPerPass"), 1, 1000, 20),
            LightBudgetMinutes = Clamp(config.GetValue<int?>(s + "LightBudgetMinutes"), 1, 480, 5),
            // Потолок параллельного сбора зажат до границ (Clamp, не fallback-дефолт):
            // 0 → 1, 9999 → 64 — опечатка в конфиге сдвигает скорость, а не молча
            // возвращает 4. Нижняя граница дополнительно страхуется в рантайме
            // (Math.Max(1, …) в HygieneFanout.MapAsync)
            CollectParallelism = Math.Clamp(config.GetValue<int?>(s + "CollectParallelism") ?? 4, 1, 64),
            PauseUntil = pause,
            OnlyProjects = only is { Length: > 0 } ? only : null,
            AllowAllProjects = config.GetValue<bool?>(s + "AllowAllProjects") ?? false,
            ObservePaths = observe is { Count: > 0 } ? observe : null,
        };
    }

    // Enabled=false побеждает Mode (боевой конфиг с Enabled:false остаётся Off без правки);
    // Enabled=true без Mode или с нераспознанным значением → DryRun (fail-safe: сначала посмотреть).
    public static HygieneMode ResolveMode(bool enabled, string? mode)
    {
        if (!enabled) return HygieneMode.Off;
        return mode?.Trim().ToLowerInvariant() switch
        {
            "off" => HygieneMode.Off,
            "on" => HygieneMode.On,
            "dryrun" or "dry-run" or "dry_run" => HygieneMode.DryRun,
            _ => HygieneMode.DryRun,
        };
    }

    private static int Clamp(int? value, int min, int max, int fallback) =>
        value is { } v && v >= min && v <= max ? v : fallback;

    /// <summary>Ночное окно (может переходить через полночь).</summary>
    public bool IsNight(DateTime local) =>
        NightFromHour <= NightToHour
            ? local.Hour >= NightFromHour && local.Hour < NightToHour
            : local.Hour >= NightFromHour || local.Hour < NightToHour;

    /// <summary>Дневное окно (рабочие часы, полуоткрытое [from, to); может переходить через полночь).</summary>
    public bool IsDay(DateTime local) =>
        DayFromHour <= DayToHour
            ? local.Hour >= DayFromHour && local.Hour < DayToHour
            : local.Hour >= DayFromHour || local.Hour < DayToHour;

    /// <summary>Пауза на время доверия (после миграции/восстановления): удаление не идёт.</summary>
    public bool IsPaused(DateTime nowUtc) => PauseUntil is { } until && nowUtc < until;

    // Копия с лимитами дневного лёгкого прохода (S7): бюджет времени — LightBudgetMinutes.
    // Потолок объектов (MaxLightTreesPerPass) режет список кандидатов в сервисе: потолок
    // MaxRemovalsPerPass у исполнителя считает только сносы, а дневной проход деревья не сносит.
    public HygieneOptions WithLightBudget() => new()
    {
        Enabled = Enabled,
        Mode = Mode,
        IdleHours = IdleHours,
        NightFromHour = NightFromHour,
        NightToHour = NightToHour,
        RemoveMergedWorktrees = RemoveMergedWorktrees,
        CleanNodeModules = CleanNodeModules,
        TmpMaxAgeHours = TmpMaxAgeHours,
        MinFreeGb = MinFreeGb,
        AlertCooldownHours = AlertCooldownHours,
        MaxRemovalsPerPass = MaxRemovalsPerPass,
        PassBudgetMinutes = LightBudgetMinutes,
        DayPassEnabled = DayPassEnabled,
        DayFromHour = DayFromHour,
        DayToHour = DayToHour,
        IdleDayHours = IdleDayHours,
        MaxLightTreesPerPass = MaxLightTreesPerPass,
        LightBudgetMinutes = LightBudgetMinutes,
        CollectParallelism = CollectParallelism,
        PauseUntil = PauseUntil,
        OnlyProjects = OnlyProjects,
        AllowAllProjects = AllowAllProjects,
        ObservePaths = ObservePaths,
    };
}

// Оверрайд запроса PUT /settings: различает «поле не прислано» и «явное значение»
// (в том числе явный null паузы) — как SettingsRequest, но уже разобранный.
public sealed record HygieneSettingsUpdate(
    bool ModeSpecified,
    HygieneMode? Mode,
    bool PauseSpecified,
    DateTime? PauseUntil,
    string? UpdatedBy);

// Runtime-оверрайды секции WorktreeCleanup, которые меняет REST-админка гигиены (S4,
// персистентность — S12): режим и «не удалять до» (PauseUntil). С S12 переживают
// рестарт: PUT сначала атомарно пишет data/hygiene/settings.json (JsonFileStore:
// tmp + File.Move с заменой, под одним lock), и только потом обновляет снимок в памяти;
// сбой записи — 500 settings_not_saved, память не меняется. Файл читается один раз
// при создании синглтона: нет файла / битый файл / неизвестный mode / version > 1 —
// действует конфиг (Warning в лог, файл уходит в .corrupt-*.bak, старт не падает).
// Пауза: берётся БОЛЬШАЯ (более поздняя) из config.PauseUntil и файловой — панель может
// продлить, но не отменить паузу из конфига (PUT pauseUntil:null и DELETE убирают
// только файловую паузу). Enabled=false → Off всегда (правило Apply сохраняется).
public sealed class HygieneRuntimeSettings
{
    private readonly object _lock = new();
    private readonly HygieneSettingsStore? _store;
    private readonly string? _path;
    private readonly ILogger? _log;
    private HygieneMode? _fileMode;
    private DateTime? _filePauseUntil;
    private DateTime? _fileUpdatedAt;
    private string? _fileUpdatedBy;

    // Экземпляр без файла (тесты, сборка вне хоста): оверрайды живут только в памяти.
    public HygieneRuntimeSettings() { }

    public HygieneRuntimeSettings(HygieneSettingsStore store, string path, ILogger? log)
    {
        _store = store;
        _path = path;
        _log = log;
        // Чтение один раз при создании синглтона: файла нет → null (действует конфиг);
        // битый файл / неизвестный mode / version > 1 → Warning и .corrupt-*.bak,
        // исключения наружу нет.
        var file = store.Load(path, log);
        if (file is not null)
        {
            _fileMode = file.Mode is null ? null : HygieneSettingsStore.ParseMode(file.Mode);
            _filePauseUntil = file.PauseUntil;
            _fileUpdatedAt = file.UpdatedAt;
            _fileUpdatedBy = file.UpdatedBy;
        }
    }

    /// <summary>Оверрайд режима из файла: null — действует значение конфига.</summary>
    public HygieneMode? FileMode { get { lock (_lock) return _fileMode; } }

    /// <summary>Пауза из файла: null — в файле паузы нет.</summary>
    public DateTime? FilePauseUntil { get { lock (_lock) return _filePauseUntil; } }

    public DateTime? FileUpdatedAt { get { lock (_lock) return _fileUpdatedAt; } }

    public string? FileUpdatedBy { get { lock (_lock) return _fileUpdatedBy; } }

    /// <summary>
    /// PUT: сначала файл атомарно (tmp + File.Move с заменой, под одним lock — второй
    /// писатель ждёт, а не пишет поверх), потом память. Сбой записи — false, память
    /// не меняется (контроллер отдаёт 500 settings_not_saved).
    /// </summary>
    public bool TryUpdate(HygieneSettingsUpdate update)
    {
        lock (_lock)
        {
            var newMode = update.ModeSpecified ? update.Mode : _fileMode;
            var newPause = update.PauseSpecified ? update.PauseUntil : _filePauseUntil;
            if (_store is not null && _path is not null)
            {
                var file = new HygieneSettingsFile(
                    HygieneSettingsStore.CurrentVersion,
                    newMode?.ToString(),
                    newPause,
                    DateTime.UtcNow,
                    update.UpdatedBy);
                try
                {
                    _store.Save(_path, file);
                }
                catch (Exception ex)
                {
                    _log?.LogWarning(ex, "Гигиена: файл настроек не записан — память не изменена");
                    return false;
                }
                _fileUpdatedAt = file.UpdatedAt;
                _fileUpdatedBy = update.UpdatedBy;
            }
            _fileMode = newMode;
            _filePauseUntil = newPause;
            return true;
        }
    }

    /// <summary>
    /// DELETE: удалить файл и оверрайд — снова действует конфиг. Сбой удаления —
    /// false, память не меняется (контроллер отдаёт 500 settings_not_saved).
    /// </summary>
    public bool Reset()
    {
        lock (_lock)
        {
            if (_store is not null && _path is not null)
            {
                try
                {
                    _store.Delete(_path);
                }
                catch (Exception ex)
                {
                    _log?.LogWarning(ex, "Гигиена: файл настроек не удалён — оверрайд сохранён");
                    return false;
                }
            }
            _fileMode = null;
            _filePauseUntil = null;
            _fileUpdatedAt = null;
            _fileUpdatedBy = null;
            return true;
        }
    }

    public HygieneMode ModeEffective(HygieneMode fromConfig)
    {
        lock (_lock) { return _fileMode ?? fromConfig; }
    }

    // Пауза: БОЛЬШАЯ (более поздняя) из конфиг- и файловой — панель может продлить,
    // но не отменить паузу из конфига.
    public DateTime? PauseUntilEffective(DateTime? fromConfig)
    {
        lock (_lock)
        {
            if (_filePauseUntil is null) return fromConfig;
            if (fromConfig is null) return _filePauseUntil;
            return _filePauseUntil > fromConfig ? _filePauseUntil : fromConfig;
        }
    }

    // Копия опций с применёнными оверрайдами: проход и clean получают единый снимок опций
    // на всю работу, смена режима посреди прохода не «дёргает» уже начатое. HygieneOptions —
    // класс с init, поэтому полная копия полей.
    public HygieneOptions Apply(HygieneOptions options) => new()
    {
        Enabled = options.Enabled,
        // Инвариант «Enabled=false побеждает Mode» (ResolveMode) распространяется и на
        // runtime-оверрайд: выключенная в конфиге уборка не поднимается PUT /settings.
        Mode = options.Enabled ? ModeEffective(options.Mode) : HygieneMode.Off,
        IdleHours = options.IdleHours,
        NightFromHour = options.NightFromHour,
        NightToHour = options.NightToHour,
        RemoveMergedWorktrees = options.RemoveMergedWorktrees,
        CleanNodeModules = options.CleanNodeModules,
        TmpMaxAgeHours = options.TmpMaxAgeHours,
        MinFreeGb = options.MinFreeGb,
        AlertCooldownHours = options.AlertCooldownHours,
        MaxRemovalsPerPass = options.MaxRemovalsPerPass,
        PassBudgetMinutes = options.PassBudgetMinutes,
        DayPassEnabled = options.DayPassEnabled,
        DayFromHour = options.DayFromHour,
        DayToHour = options.DayToHour,
        IdleDayHours = options.IdleDayHours,
        MaxLightTreesPerPass = options.MaxLightTreesPerPass,
        LightBudgetMinutes = options.LightBudgetMinutes,
        CollectParallelism = options.CollectParallelism,
        PauseUntil = PauseUntilEffective(options.PauseUntil),
        OnlyProjects = options.OnlyProjects,
        // S26: флаг копируется в каждый снимок опций — без копии гейт белого списка
        // молча оставался бы заблокированным при включённом AllowAllProjects
        AllowAllProjects = options.AllowAllProjects,
        ObservePaths = options.ObservePaths,
    };
}