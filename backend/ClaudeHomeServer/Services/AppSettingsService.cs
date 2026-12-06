using System.Text.Json;
using ClaudeHomeServer.Models;

namespace ClaudeHomeServer.Services;

// `ModelTiers.TryParse/IsValidWireValue/WireError` (Этап 5, вынос Tasks) и
// `ModelTier` enum (Core, прежний переезд) живут в Core-сборке; этот файл
// держит только сам `AppSettingsService` + его персистенцию.
public class AppSettingsService : ITierModelResolver
{
    private readonly string _storePath;
    // Источник истины для DefaultProjectsPath — ТОЛЬКО конфиг (appsettings.Local.json).
    // В рантайм-файле этот путь НЕ хранится: он не редактируется через UI, а лишь протекал бы
    // туда как побочный эффект сохранения других настроек (Save берёт весь AppSettings).
    // Осевшее устаревшее значение после смены окружения (напр. докеровский /projects при
    // переезде на хост) тихо затеняло бы конфиг и ломало резолв домашних папок — поэтому
    // читаем путь всегда из конфига, а в файл пишем лишь ClaudeBilling.
    private readonly string _configDefault;
    private AppSettings _settings = new();
    private readonly object _lock = new();

    // Сведение родного Claude к семейству на записи; без реестра (юнит-тесты) — по форме id
    private readonly Llm.LlmProviderRegistry? _providers;

    public AppSettingsService(IConfiguration config, ILogger<AppSettingsService>? log = null,
        Llm.LlmProviderRegistry? providers = null)
    {
        _providers = providers;
        var projectsPath = config["DataPath"] ?? Path.Combine(AppContext.BaseDirectory, "data", "projects.json");
        _storePath = Path.Combine(Path.GetDirectoryName(projectsPath)!, "app-settings.json");
        _configDefault = config["DefaultProjectsPath"] ?? "";
        Load();
        log?.LogInformation(
            "AppSettings: DefaultProjectsPath = «{Path}» (источник: конфиг DefaultProjectsPath)",
            string.IsNullOrWhiteSpace(_configDefault) ? "<не задан>" : _configDefault);
    }

    public AppSettings Get()
    {
        lock (_lock)
        {
            return new AppSettings
            {
                DefaultProjectsPath = _configDefault,
                // Режим оплаты снят с интерфейса: отдаём "subscription" безусловно,
                // старое "api" в файле недостижимо (см. комментарий к AppSettings.ClaudeBilling).
                ClaudeBilling = "subscription",
                DailyBriefingEnabled = _settings.DailyBriefingEnabled ?? true,
                ModelTierStrong = _settings.ModelTierStrong,
                ModelTierMedium = _settings.ModelTierMedium,
                ModelTierWeak = _settings.ModelTierWeak,
            };
        }
    }

    // Модель слота. Пустой слот → null: место, ссылающееся на него, уходит на дефолт CLI.
    public string? TierModel(ModelTier tier)
    {
        lock (_lock)
        {
            var v = tier switch
            {
                ModelTier.Strong => _settings.ModelTierStrong,
                ModelTier.Weak => _settings.ModelTierWeak,
                _ => _settings.ModelTierMedium,
            };
            return string.IsNullOrWhiteSpace(v) ? null : v;
        }
    }

    public AppSettings Save(AppSettings settings)
    {
        lock (_lock)
        {
            // Персистим только редактируемые поля; DefaultProjectsPath намеренно НЕ сохраняем
            // (иначе резолвнутое значение осело бы в файле и затенило конфиг после смены среды).
            // Патч-семантика: null = «поле не прислали, оставить прежним» (см. комментарий
            // к AppSettings) — экран правит свою настройку, не зная про остальные.
            _settings = new AppSettings
            {
                // Присланное значение игнорируем: сервер всегда сохраняет "subscription".
                ClaudeBilling = "subscription",
                DailyBriefingEnabled = settings.DailyBriefingEnabled ?? _settings.DailyBriefingEnabled,
                // null = не прислали (оставить прежним), "" = сознательная очистка слота
                ModelTierStrong = CanonSlot(settings.ModelTierStrong) ?? _settings.ModelTierStrong,
                ModelTierMedium = CanonSlot(settings.ModelTierMedium) ?? _settings.ModelTierMedium,
                ModelTierWeak = CanonSlot(settings.ModelTierWeak) ?? _settings.ModelTierWeak,
            };
            // Запись через JsonFileStore: атомарна (tmp + move), крэш посреди сохранения
            // не оставляет обрезанный app-settings.json — раньше был голый WriteAllText
            JsonFileStore.Save(_storePath, _settings);
        }
        return Get();
    }

    // Слот родного Claude храним семейством (opus/fable…): версию выбирает CLI, окно — сервер.
    // null и "" (очистка слота) проходят как есть.
    private string? CanonSlot(string? model) =>
        string.IsNullOrWhiteSpace(model) ? model
        : _providers is not null ? _providers.CanonicalizeModel(model.Trim())
        : Llm.ClaudeModelFamily.Canonicalize(model.Trim());

    // Разовая миграция (ClaudeModelFamilyMigration): слоты через map (null — не менять).
    // Возвращает число изменённых слотов; 0 — файл не переписывается.
    public int RemapModels(Func<string, string?> map)
    {
        lock (_lock)
        {
            var changed = 0;
            string? Remap(string? v)
            {
                if (string.IsNullOrWhiteSpace(v) || map(v.Trim()) is not { } next || next == v) return v;
                changed++;
                return next;
            }
            _settings.ModelTierStrong = Remap(_settings.ModelTierStrong);
            _settings.ModelTierMedium = Remap(_settings.ModelTierMedium);
            _settings.ModelTierWeak = Remap(_settings.ModelTierWeak);
            if (changed > 0) JsonFileStore.Save(_storePath, _settings);
            return changed;
        }
    }

    private void Load()
    {
        if (!File.Exists(_storePath)) return;
        try
        {
            var json = File.ReadAllText(_storePath);
            _settings = JsonSerializer.Deserialize<AppSettings>(json) ?? new();
            // Гигиена: устаревший DefaultProjectsPath мог осесть здесь раньше — обнуляем, чтобы
            // он не читался и не сериализовался обратно (Get всё равно берёт путь из конфига).
            _settings.DefaultProjectsPath = "";
            // Миграция v1→v2: одиночная DefaultChatModel переезжает в слот «средняя»
            // (не перетирая уже заданный) и очищается; персистим сразу, чтобы миграция
            // была одноразовой, а не повторялась на каждом старте.
            if (!string.IsNullOrWhiteSpace(_settings.DefaultChatModel))
            {
                if (string.IsNullOrWhiteSpace(_settings.ModelTierMedium))
                    _settings.ModelTierMedium = _settings.DefaultChatModel;
                _settings.DefaultChatModel = null;
                JsonFileStore.Save(_storePath, _settings);
            }
        }
        catch { /* первый запуск или повреждённый файл */ }
    }
}
