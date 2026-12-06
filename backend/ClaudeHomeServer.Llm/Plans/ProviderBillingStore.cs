using System.Text.Json;

namespace ClaudeHomeServer.Services.Llm.Plans;

// Модель оплаты провайдера — как провайдер платит за модель: фиксированной подпиской или
// по расходу (фича ba1509e6, волна 2). Это отдельная ось от ProviderPlan.Kind: Kind отвечает
// «чей это план» (провайдер или подписка Claude), модель оплаты — «как провайдер платит».
// Строки на диске, не enum: неизвестное значение не должно ронять чтение файла (инвариант
// аддитивной схемы, как у ProviderPlanKinds).
public static class ProviderBillingModels
{
    public const string Subscription = "subscription";
    public const string Usage = "usage";

    // Толерантный разбор с провода: трим и регистр не важны, неизвестное значение — false
    // (запись пропускается, а не роняет стор).
    public static bool TryParse(string? value, out string model)
    {
        model = value?.Trim().ToLowerInvariant() switch
        {
            Subscription => Subscription,
            Usage => Usage,
            _ => "",
        };
        return model.Length > 0;
    }
}

// Одна настройка оплаты: ключ аккаунта (основной = ключ провайдера, остальные provider#id)
// → модель. UpdatedAt — версия записи:
// тем же клиент подтверждает, что правит актуальное состояние (та же оптимистическая
// конкуренция, что у плана). UpdatedBy — аудит админской правки (кто и когда выбрал).
public sealed class ProviderBilling
{
    public string Key { get; init; } = "";
    public string Model { get; init; } = "";
    public DateTime UpdatedAt { get; init; }
    public string? UpdatedBy { get; init; }

    // Толерантное превращение записи с диска в доменную модель: неизвестная модель — false
    // (стор пропускает такую запись с WARN, остальные читаются).
    public static bool TryFromRecord(ProviderBillingRecord record, out ProviderBilling entry)
    {
        entry = null!;
        if (record is null || string.IsNullOrWhiteSpace(record.Key)) return false;
        if (!ProviderBillingModels.TryParse(record.Model, out var model)) return false;
        entry = new ProviderBilling {
            Key = record.Key!,
            Model = model,
            UpdatedAt = record.UpdatedAt,
            UpdatedBy = record.UpdatedBy,
        };
        return true;
    }
}

// Запись provider-billing.json на диске (camelCase через опции стора). Nullable поля —
// как у ProviderPlanRecord: битая/неполная запись не должна ронять весь файл.
public sealed class ProviderBillingRecord
{
    public string? Key { get; init; }
    public string? Model { get; init; }
    public DateTime UpdatedAt { get; init; }
    public string? UpdatedBy { get; init; }

    public static ProviderBillingRecord FromEntry(ProviderBilling e) => new() {
        Key = e.Key,
        Model = e.Model,
        UpdatedAt = e.UpdatedAt,
        UpdatedBy = e.UpdatedBy,
    };
}

// Стор моделей оплаты провайдеров: data/provider-billing.json — одна запись на ключ аккаунта
// (основной = ключ провайдера, остальные provider#id; серверный, не per-owner — как планы).
// Пустой конфиг не порождает файла: стор читает при
// старте и никогда не пишет «для порядка» (пустой файл — не состояние, а мусор).
//
// Чтение — через JsonFileStore (битая запись пропускается с WARN, файл остаётся). Снимок в
// памяти — неизменяемый список, отсортированный по ключу, при записи заменяется ЦЕЛИКОМ
// (образец ProviderPlanStore): читатели никогда не видят полумутированного состояния.
//
// Запись — под ОДНИМ файловым замом по пути файла: замок покрывает ровно то, что
// перезаписывается (весь снимок). Под тем же замом читается следующий снимок
// (read-modify-write): две параллельные правки разных ключей сериализуются целиком.
//
// Версия внутри записи: PUT приносит updatedAt своей правки; расхождение — ConflictError,
// файл и опубликованный снимок не меняются. Отказ диска — SaveError: снимок в памяти
// остаётся прежним (публикация только после успеха записи).
public sealed class ProviderBillingStore
{
    public const string ConflictError = "billing_conflict";
    public const string InvalidError = "billing_invalid";
    public const string SaveError = "save_failed";

    private static readonly System.Collections.Concurrent.ConcurrentDictionary<string, SemaphoreSlim> FileGates =
        new(StringComparer.OrdinalIgnoreCase);

    private static readonly JsonSerializerOptions _opts = new() { PropertyNamingPolicy = JsonNamingPolicy.CamelCase };

    private readonly string _storePath;
    private readonly ILogger<ProviderBillingStore>? _log;
    private volatile List<ProviderBilling> _entries = [];

    public ProviderBillingStore(IConfiguration config, ILogger<ProviderBillingStore>? log = null)
    {
        _log = log;
        // Путь — как у планов: каталог из DataPath + provider-billing.json.
        var dataDir = Path.GetDirectoryName(
            config["DataPath"] ?? Path.Combine(AppContext.BaseDirectory, "data", "projects.json"))
            ?? Path.Combine(AppContext.BaseDirectory, "data");
        _storePath = Path.Combine(dataDir, "provider-billing.json");
        _entries = ReadSnapshot();
    }

    /// <summary>Опубликованный снимок — неизменяемый список по ключу.</summary>
    public IReadOnlyList<ProviderBilling> All => _entries;

    public ProviderBilling? Find(string? key) =>
        key is null ? null : _entries.FirstOrDefault(e => KeyEquals(e.Key, key));

    private static bool KeyEquals(string a, string b) => string.Equals(a, b, StringComparison.OrdinalIgnoreCase);

    /// <summary>
    /// Поставить или заменить модель оплаты ключа. expectedUpdatedAt — версия правки:
    /// не совпадает с хранимой или заявлена там, где записи нет, — ConflictError без
    /// изменения файла. Новый ключ — без версии; правка существующего — только с его версией
    /// (никто не теряет чужой выбор молча). UpdatedAt записи — тот, что принёс вызывающий:
    /// версия должна быть предсказуемой (её же читает GET).
    /// </summary>
    public bool TrySet(ProviderBilling entry, DateTime? expectedUpdatedAt, out string? error)
    {
        error = null;
        if (entry is null || string.IsNullOrWhiteSpace(entry.Key)
            || !ProviderBillingModels.TryParse(entry.Model, out var model)) {
            error = InvalidError;
            return false;
        }
        var gate = WriteGate;
        gate.Wait();
        try {
            // Снимок читается под тем же замом, под которым пишется: параллельная правка
            // другого ключа уже в нём — потеря правки невозможна при любом порядке гонки.
            var prev = ReadSnapshot();
            var existing = prev.FirstOrDefault(e => KeyEquals(e.Key, entry.Key));
            if (expectedUpdatedAt is not null && existing?.UpdatedAt != expectedUpdatedAt) {
                error = ConflictError;
                return false;
            }
            if (expectedUpdatedAt is null && existing is not null) {
                error = ConflictError;
                return false;
            }
            var next = existing is null
                ? [.. prev, new ProviderBilling {
                    Key = entry.Key, Model = model, UpdatedAt = entry.UpdatedAt, UpdatedBy = entry.UpdatedBy,
                }]
                : prev.ConvertAll(e => ReferenceEquals(e, existing) ? new ProviderBilling {
                    // Ключ остаётся хранимый (канонический ключ аккаунта): правка не должна
                    // привести регистр или опечатку в регистровом написании.
                    Key = existing.Key, Model = model, UpdatedAt = entry.UpdatedAt, UpdatedBy = entry.UpdatedBy,
                } : e);
            // Порядок — по ключу (контракт среза): ответ не зависит от порядка правок.
            next.Sort((a, b) => string.CompareOrdinal(a.Key, b.Key));
            if (!Persist(next)) {
                // Отказ диска: опубликованный снимок не меняется — читатели видят то, что
                // реально лежит на диске.
                error = SaveError;
                return false;
            }
            _entries = next;
            return true;
        } finally {
            gate.Release();
        }
    }

    // Вызывается под замком планов. TrySet берёт только замок настроек, никогда наоборот.
    internal string? WritePlanAtVersion(string key, DateTime? expected, Func<string?> persist)
    {
        var gate = WriteGate;
        gate.Wait();
        try {
            // Записать настройку мог и другой экземпляр стора того же файла.
            var version = ReadSnapshot().FirstOrDefault(e => KeyEquals(e.Key, key))?.UpdatedAt;
            return version != expected ? ConflictError : persist();
        } finally {
            gate.Release();
        }
    }

    private SemaphoreSlim WriteGate => FileGates.GetOrAdd(_storePath, static _ => new SemaphoreSlim(1, 1));

    private bool Persist(List<ProviderBilling> snapshot)
    {
        try {
            JsonFileStore.Save(_storePath, snapshot.ConvertAll(ProviderBillingRecord.FromEntry), _opts);
            return true;
        } catch (Exception ex) {
            _log?.LogError(ex, "модели оплаты провайдеров: сохранение {Path} не удалось", _storePath);
            return false;
        }
    }

    private List<ProviderBilling> ReadSnapshot()
    {
        var records = JsonFileStore.Load<List<ProviderBillingRecord>>(_storePath, _opts, _log);
        if (records is null) return [];
        var entries = new List<ProviderBilling>(records.Count);
        foreach (var r in records) {
            // Неизвестная модель не роняет чтение файла: запись пропускается с WARN
            // (инвариант аддитивной схемы).
            if (ProviderBilling.TryFromRecord(r, out var e)) entries.Add(e);
            else _log?.LogWarning("модели оплаты провайдеров: запись с неизвестной моделью пропущена (key={Key})", r.Key);
        }
        entries.Sort((a, b) => string.CompareOrdinal(a.Key, b.Key));
        return entries;
    }
}
