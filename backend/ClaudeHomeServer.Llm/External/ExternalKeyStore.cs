using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using ClaudeHomeServer.Services;

namespace ClaudeHomeServer.Services.Llm.External;

/// <summary>
/// Стор ключей площадок внешнего фасада /ext/llm (фича «Локальная модель как внешний
/// LLM-провайдер», разрез a705a20b §6). Файл data/external-llm/keys.json — массив записей
/// { id, name, prefix, hash, createdAt, createdBy, lastUsedAt, revokedAt, revokedBy,
/// allowedModels, monthlyTokenLimit, dailyTokenLimit, note }. Секрета нет ни в файле, ни в
/// логах: хранится только SHA-256-хеш (как DeviceRegistry — образец разреза §1).
///
/// Формат ключа: ccsk_&lt;id:8 base32&gt;_&lt;секрет: 32 байта base64url&gt;. Секрет показывается
/// ровно один раз — в ответе на выдачу; повторить его нечем, только перевыпустить.
///
/// Конкурентность (карточка Ф2): ОДИН замок стора на файл — вокруг выдачи, отзыва, правки
/// лимитов и отметки lastUsed. Запись атомарная (JsonFileStore: temp + fsync + File.Move),
/// читатель во время записи видит старую или новую версию, но не полуфайл. Сбой записи —
/// <see cref="ExternalKeyStoreWriteException"/> после отката памяти: память и файл не
/// расходятся, контроллер отвечает 500 без пробоя исключения наружу.
///
/// Файл ключей хранит только хеши, поэтому в InstanceSecretFiles.Names его НЕ добавляем
/// (разрез §6): он едет в основной архив бэкапа, формат новый — BackupSchema.Version не
/// меняется.
/// </summary>
public sealed class ExternalKeyStore
{
    public const string DirName = "external-llm";
    public const string KeysFileName = "keys.json";
    public const string UsageFilePrefix = "usage-";

    /// <summary>Метка ключа в формате ccsk_&lt;id&gt;_&lt;секрет&gt;.</summary>
    public const string KeyTag = "ccsk";

    /// <summary>Длина секрета — 256 бит (тот же размер, что у device-токена, ADR-008).</summary>
    public const int SecretBytes = 32;

    /// <summary>Длина id ключа в символах base32 (8 символов = 40 бит).</summary>
    public const int KeyIdChars = 8;

    /// <summary>Как часто lastUsedAt доходит до диска: внешний клиент стучится постоянно.</summary>
    public static readonly TimeSpan LastUsedPersistInterval = TimeSpan.FromMinutes(1);

    // Алфавит base32 (RFC 4648) в нижнем регистре: id ключа печатают рядом с адресом
    // подключения, верхний регистр там только мешает.
    private const string Base32Alphabet = "abcdefghijklmnopqrstuvwxyz234567";

    private static readonly JsonSerializerOptions JsonOpts = new()
    {
        // Файл пишет camelCase (как остальные сторы data/); читает любое — его правят и руками.
        PropertyNameCaseInsensitive = true,
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
        WriteIndented = true,
    };

    private readonly string _keysPath;
    private readonly string _usageDir;
    private readonly ILogger<ExternalKeyStore>? _log;
    private readonly TimeProvider _time;

    // Замок стора НА ФАЙЛ (карточка Ф2): выдача, отзыв, правка лимитов и lastUsed — всё
    // под одним замком, потому что снимок _keys один и каждый писатель пересобирает его
    // ЦЕЛИКОМ. Замок по ключу здесь не спас бы: два разных ключа писали бы в один файл.
    private readonly Lock _lock = new();

    // Снимок неизменяемый и заменяется целиком (как LocalActionExecutorsStore): читатели
    // никогда не видят полумутированного списка.
    private volatile List<ExternalApiKey> _keys = [];

    // Когда lastUsedAt ключа последний раз доехал до диска: троттл раз в минуту на ключ
    // (разрез §6). Память при этом свежая всегда — на диск копия, а не источник истины.
    private readonly Dictionary<string, DateTime> _lastUsedPersistedAt = [];

    // Счётчик фактических записей на диск — для теста троттла lastUsedAt (карточка Ф2,
    // критерий c5). Растёт в точке вызова JsonFileStore.Save, не в обход.
    internal int DiskWrites;

    public ExternalKeyStore(IConfiguration config,
        ILogger<ExternalKeyStore>? log = null,
        TimeProvider? time = null)
        : this(DataDirOf(config), log, time)
    {
    }

    // Отдельный конструктор по каталогу: юнит-тесты не поднимают конфигурацию
    // (тот же приём, что у DeviceRegistry).
    public ExternalKeyStore(string dataDir, ILogger<ExternalKeyStore>? log = null, TimeProvider? time = null)
    {
        _log = log;
        _time = time ?? TimeProvider.System;
        _usageDir = Path.Combine(dataDir, DirName);
        _keysPath = Path.Combine(_usageDir, KeysFileName);
        Load();
    }

    private static string DataDirOf(IConfiguration config) =>
        Path.GetDirectoryName(config["DataPath"]
            ?? Path.Combine(AppContext.BaseDirectory, "data", "projects.json"))!;

    /// <summary>Результат выдачи: запись и полный ключ — единственный момент, когда секрет
    /// существует в открытом виде. Повторить выдачу нельзя: в сторе только хеш.</summary>
    public sealed record IssueResult(ExternalApiKey Key, string FullKey);

    /// <summary>
    /// Выдаёт ключ площадки. Нарушение имени/лимита — InvalidOperationException с текстом
    /// для 400; сбой записи на диск — ExternalKeyStoreWriteException ПОСЛЕ отката памяти
    /// (контроллер отвечает 500).
    /// </summary>
    public IssueResult Issue(string name, string? createdBy, IReadOnlyList<string>? allowedModels,
        long? monthlyTokenLimit, long? dailyTokenLimit, string? note)
    {
        var normalized = NormalizeName(name);
        var nameError = ValidateName(normalized);
        if (nameError is not null) throw new InvalidOperationException(nameError);
        if (monthlyTokenLimit is < 0) throw new InvalidOperationException("Месячная квота не может быть отрицательной");
        if (dailyTokenLimit is < 0) throw new InvalidOperationException("Суточная квота не может быть отрицательной");

        var (id, secret) = NewKeyMaterial();
        var record = new ExternalApiKey
        {
            Id = id,
            Name = normalized,
            // Префикс — метка «ccsk_<id>», а не часть секрета (хвост ревью Ф2, п.1):
            // 8 символов секрета ≈ 48 бит из 256 уходили в открытый keys.json и DTO списка.
            Prefix = $"{KeyTag}_{id}",
            Hash = HashSecret(secret),
            CreatedAt = _time.GetUtcNow().UtcDateTime,
            CreatedBy = createdBy,
            AllowedModels = NormalizeModels(allowedModels),
            MonthlyTokenLimit = monthlyTokenLimit,
            DailyTokenLimit = dailyTokenLimit,
            Note = string.IsNullOrWhiteSpace(note) ? null : note.Trim(),
        };
        var fullKey = $"{KeyTag}_{id}_{secret}";

        lock (_lock)
        {
            var prev = _keys;
            _keys = [.. prev, record];
            try
            {
                PersistLocked();
            }
            catch
            {
                _keys = prev; // откат: память и файл не расходятся
                throw;
            }
        }
        return new IssueResult(record, fullKey);
    }

    /// <summary>Все записи, включая отозванные надгробия (снимок), новые первыми.</summary>
    public IReadOnlyList<ExternalApiKey> List()
    {
        lock (_lock)
            return [.. _keys.OrderByDescending(k => k.CreatedAt)];
    }

    /// <summary>
    /// Мягкий отзыв (разрез §6): запись остаётся ради истории, действует сразу — кэша
    /// проверки нет. Повторный отзыв идемпотентен. false — ключа нет.
    /// </summary>
    public bool Revoke(string id, string? revokedBy)
    {
        lock (_lock)
        {
            var record = _keys.FirstOrDefault(k => k.Id == id);
            if (record is null) return false;
            if (record.Revoked) return true;

            var revokedAt = _time.GetUtcNow().UtcDateTime;
            record.RevokedAt = revokedAt;
            record.RevokedBy = revokedBy;
            try
            {
                PersistLocked();
            }
            catch
            {
                record.RevokedAt = null; // откат: отзыв не применён ни в памяти, ни на диске
                record.RevokedBy = null;
                throw;
            }
            return true;
        }
    }

    /// <summary>
    /// Правка квот ключа. Поле — ТРИСОСТОЯНИЕ <see cref="QuotaPatch"/> (хвост ревью Ф2,
    /// п.5): Unspecified — поле не прислано, значение остаётся прежним; Clear — явный null,
    /// снять потолок; Set — поставить потолок. false — ключа нет; сбой записи —
    /// ExternalKeyStoreWriteException с откатом памяти.
    /// </summary>
    public bool UpdateLimits(string id, QuotaPatch monthlyTokenLimit, QuotaPatch dailyTokenLimit)
    {
        if (monthlyTokenLimit.Specified && monthlyTokenLimit.Value < 0)
            throw new InvalidOperationException("Месячная квота не может быть отрицательной");
        if (dailyTokenLimit.Specified && dailyTokenLimit.Value < 0)
            throw new InvalidOperationException("Суточная квота не может быть отрицательной");

        lock (_lock)
        {
            var record = _keys.FirstOrDefault(k => k.Id == id);
            if (record is null) return false;

            var prevMonthly = record.MonthlyTokenLimit;
            var prevDaily = record.DailyTokenLimit;
            record.MonthlyTokenLimit = monthlyTokenLimit.Specified ? monthlyTokenLimit.Value : prevMonthly;
            record.DailyTokenLimit = dailyTokenLimit.Specified ? dailyTokenLimit.Value : prevDaily;
            try
            {
                PersistLocked();
            }
            catch
            {
                record.MonthlyTokenLimit = prevMonthly;
                record.DailyTokenLimit = prevDaily;
                throw;
            }
            return true;
        }
    }

    /// <summary>
    /// Проверяет ключ площадки: разбор id из токена, поиск записи, FixedTimeEquals по хешу
    /// (образец DeviceRegistry.cs:185-200, 277-286). null — любой отказ (формат, неизвестный
    /// id, отзыв, несовпавший секрет): различать причины наружу незачем, фасад говорит
    /// «ключ не указан или неверен» / «ключ отозван» по состоянию записи.
    ///
    /// Успех двигает lastUsedAt в памяти сразу, на диск — не чаще раза в минуту на ключ.
    /// Сбой записи отметки НЕ ломает проверку: ключ валиден, потеря отметки — не его вина.
    /// </summary>
    public ExternalApiKey? Authenticate(string? rawKey)
    {
        if (!TryParseKey(rawKey, out var id, out var secret)) return null;
        var hash = HashSecret(secret);

        lock (_lock)
        {
            var record = _keys.FirstOrDefault(k => k.Id == id);
            if (record is null || record.Revoked) return null;
            if (!FixedTimeEquals(record.Hash, hash)) return null;

            record.LastUsedAt = _time.GetUtcNow().UtcDateTime;
            PersistLastUsedThrottledLocked(record);
            return record;
        }
    }

    /// <summary>
    /// Расход по ключам за текущий месяц (файл usage-YYYY-MM.json, пишет ExternalQuotaLedger
    /// — шаг Ф5; здесь только чтение, формат зафиксирован разрезом §6). Файла нет — пустой
    /// список: до первого внешнего запроса расход равен нулю.
    /// </summary>
    public IReadOnlyList<ExternalKeyUsage> GetUsage()
    {
        var today = CurrentMoscowDate();
        var month = today[..7];
        var path = Path.Combine(_usageDir, $"{UsageFilePrefix}{month}.json");
        if (!File.Exists(path)) return [];
        try
        {
            var file = JsonSerializer.Deserialize<ExternalUsageFile>(File.ReadAllText(path), JsonOpts);
            if (file?.Keys is null) return [];
            return [.. file.Keys.Select((kv) => new ExternalKeyUsage(
                kv.Key,
                kv.Value?.MonthTokens ?? 0,
                kv.Value is { Days: { } days } && days.TryGetValue(today, out var day) ? day : 0,
                kv.Value?.EstimatedTokens ?? 0))];
        }
        catch (Exception ex)
        {
            // Битый файл расхода не роняет админ-панель: нули честнее исключения.
            _log?.LogWarning(ex, "Не удалось прочитать {Path}, расход показан нулями", path);
            return [];
        }
    }

    // Отметка lastUsedAt на диск — раз в минуту на ключ (разрез §6): внешний клиент стучится
    // постоянно, перезапись стора на каждый запрос была бы шумом. Сбой записи гасим здесь:
    // проверка ключа от него не зависит.
    private void PersistLastUsedThrottledLocked(ExternalApiKey record)
    {
        var now = _time.GetUtcNow().UtcDateTime;
        if (_lastUsedPersistedAt.TryGetValue(record.Id, out var last)
            && now - last < LastUsedPersistInterval) return;
        try
        {
            PersistLocked();
            // Метка — ПОСЛЕ успешной записи (хвост ревью Ф2, п.3): сбой раньше ставил метку
            // и блокировал повтор на целый интервал — один transient-сбой замораживал
            // отметку lastUsedAt на минуту.
            _lastUsedPersistedAt[record.Id] = now;
        }
        catch (Exception ex)
        {
            _log?.LogWarning(ex, "Не удалось записать lastUsedAt ключа {Id} на диск", record.Id);
        }
    }

    // Вызов под замком стора. Сбой — ExternalKeyStoreWriteException после логирования:
    // вызывающий уже откатил память, наружу исключение не летит (контроллер → 500).
    private void PersistLocked()
    {
        try
        {
            JsonFileStore.Save(_keysPath, _keys, JsonOpts);
            DiskWrites++;
        }
        catch (Exception ex)
        {
            _log?.LogError(ex, "Не удалось записать {Path}", _keysPath);
            throw new ExternalKeyStoreWriteException(ex.Message, ex);
        }
    }

    private void Load()
    {
        if (!File.Exists(_keysPath)) return;
        // Чтение через JsonFileStore.Load (как DeviceRegistry, хвост ревью Ф2, п.2): битый
        // файл не затирается следующим Save безвозвратно — уцелевшие записи поднимаются
        // поэлементно с копией .partial-*.bak, целиком битый уносится в .corrupt-*.bak
        // с откатом на бэкап и алертом DataLossSink. Исключение наружу не летит: стор
        // читается на старте контейнера.
        var loaded = JsonFileStore.Load<List<ExternalApiKey>>(_keysPath, JsonOpts, _log);
        if (loaded is not null) _keys = loaded;
    }

    // ─── Формат ключа ────────────────────────────────────────────────────────────────

    // id — 40 случайных бит в 8 символах base32; секрет — 32 байта в base64url без выравнивания.
    private static (string Id, string Secret) NewKeyMaterial()
    {
        var idBytes = RandomNumberGenerator.GetBytes(5);
        Span<char> id = stackalloc char[KeyIdChars];
        id[0] = Base32Alphabet[idBytes[0] >> 3];
        id[1] = Base32Alphabet[((idBytes[0] & 0x07) << 2) | (idBytes[1] >> 6)];
        id[2] = Base32Alphabet[(idBytes[1] >> 1) & 0x1F];
        id[3] = Base32Alphabet[((idBytes[1] & 0x01) << 4) | (idBytes[2] >> 4)];
        id[4] = Base32Alphabet[((idBytes[2] & 0x0F) << 1) | (idBytes[3] >> 7)];
        id[5] = Base32Alphabet[(idBytes[3] >> 2) & 0x1F];
        id[6] = Base32Alphabet[((idBytes[3] & 0x03) << 3) | (idBytes[4] >> 5)];
        id[7] = Base32Alphabet[idBytes[4] & 0x1F];

        var secret = Base64UrlEncode(RandomNumberGenerator.GetBytes(SecretBytes));
        return (new string(id), secret);
    }

    // internal (не private): фасад /ext/llm (ExternalLlmEndpoints) по формату токена
    // различает «отозван» (403) и «неизвестен/неверен» (401) и по id строит партицию
    // rate-limit — та же сборка ClaudeHomeServer.Llm.
    internal static bool TryParseKey(string? raw, out string id, out string secret)
    {
        id = "";
        secret = "";
        if (string.IsNullOrWhiteSpace(raw)) return false;

        // Разбор ПОЗИЦИОННЫЙ, не по Split('_'): секрет — base64url, а подчёркивание
        // входит в его алфавит, поэтому в ключе оно встречается и Split дал бы
        // «лишние» части у валидного ключа. Формат жёсткий: ccsk_ + 8 + _ + 43.
        var trimmed = raw.Trim();
        const string separator = "_";
        if (!trimmed.StartsWith(KeyTag + separator, StringComparison.Ordinal)) return false;
        var rest = trimmed[(KeyTag.Length + separator.Length)..];
        if (rest.Length != KeyIdChars + 1 + 43) return false;

        id = rest[..KeyIdChars];
        if (rest[KeyIdChars] != '_' || !id.All(IsBase32Char)) return false;
        secret = rest[(KeyIdChars + 1)..];
        if (!secret.All(IsBase64UrlChar)) return false;
        return true;
    }

    private static bool IsBase32Char(char c) =>
        c is (>= 'a' and <= 'z') or (>= '2' and <= '7');

    private static bool IsBase64UrlChar(char c) =>
        c is (>= 'A' and <= 'Z') or (>= 'a' and <= 'z') or (>= '0' and <= '9') or '-' or '_';

    internal static string HashSecret(string secret) =>
        Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(secret))).ToLowerInvariant();

    private static string Base64UrlEncode(byte[] bytes) =>
        Convert.ToBase64String(bytes).TrimEnd('=').Replace('+', '-').Replace('/', '_');

    private static bool FixedTimeEquals(string a, string b)
    {
        if (a.Length == 0 || a.Length != b.Length) return false;
        return CryptographicOperations.FixedTimeEquals(Encoding.UTF8.GetBytes(a), Encoding.UTF8.GetBytes(b));
    }

    // ─── Нормализация ввода ──────────────────────────────────────────────────────────

    /// <summary>Нормализация имени площадки: обрезка и схлопывание пробелов.</summary>
    public static string NormalizeName(string? name) =>
        string.Join(' ', (name ?? "").Split(' ', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries));

    /// <summary>Текст ошибки либо null. Имя видит человек в списке ключей — держим коротким.</summary>
    public static string? ValidateName(string name)
    {
        if (string.IsNullOrWhiteSpace(name)) return "Имя площадки не может быть пустым";
        if (name.Length > 64) return "Имя площадки длиннее 64 символов";
        return null;
    }

    private static List<string> NormalizeModels(IReadOnlyList<string>? models)
    {
        if (models is null) return [];
        var seen = new HashSet<string>(StringComparer.Ordinal);
        var kept = new List<string>(models.Count);
        foreach (var raw in models)
        {
            var model = raw.Trim();
            if (model.Length == 0 || !seen.Add(model)) continue;
            kept.Add(model);
        }
        return kept;
    }

    // ─── Границы периодов квоты — Europe/Moscow (разрез §2) ─────────────────────────

    private string CurrentMoscowDate()
    {
        try
        {
            var moscow = TimeZoneInfo.FindSystemTimeZoneById("Europe/Moscow");
            return TimeZoneInfo.ConvertTime(_time.GetUtcNow(), moscow).ToString("yyyy-MM-dd");
        }
        catch (TimeZoneNotFoundException)
        {
            // Без tzdata (урезанные образы) граница периода не критична для чтения расхода:
            // откат на UTC-дату сдвигает только полночь по МСК. Часы — из _time, не из
            // системного DateTime.UtcNow (хвост ревью Ф2, п.4): при фейковых часах в тестах
            // файл usage читался бы по другой дате.
            return _time.GetUtcNow().UtcDateTime.ToString("yyyy-MM-dd");
        }
    }
}

/// <summary>
/// Три-состояние поля квоты в PATCH ключа (хвост ревью Ф2, п.5): «поле не прислано»
/// раньше сливалось с «явный null», и клиент, правивший только месячную квоту, молча
/// снимал суточную. Unspecified — не прислано, значение не меняется; Clear — явный null,
/// снять потолок; Set — поставить потолок.
/// </summary>
public readonly record struct QuotaPatch(bool Specified, long? Value)
{
    /// <summary>Поле не прислано — значение не меняется.</summary>
    public static readonly QuotaPatch Unspecified = new(false, null);

    /// <summary>Явный null — снять потолок.</summary>
    public static QuotaPatch Clear() => new(true, null);

    /// <summary>Поставить потолок.</summary>
    public static QuotaPatch Set(long value) => new(true, value);
}

/// <summary>Сбой записи стора ключей на диск: память уже откатана вызывающим, контроллер
/// отвечает 500. Исключение НЕ пробрасывается наружу как 500-исключение — его ловят.</summary>
public sealed class ExternalKeyStoreWriteException(string message, Exception inner)
    : IOException(message, inner);

/// <summary>Запись ключа площадки в data/external-llm/keys.json. Секрета нет ни в одной
/// строке файла: только SHA-256-хеш (hex, нижний регистр).</summary>
public sealed class ExternalApiKey
{
    public string Id { get; set; } = "";
    public string Name { get; set; } = "";

    /// <summary>Метка ключа «ccsk_&lt;id&gt;» — для узнавания в списке; часть секрета сюда
    /// не входит (хвост ревью Ф2, п.1).</summary>
    public string Prefix { get; set; } = "";

    /// <summary>SHA-256-хеш (hex) секрета.</summary>
    public string Hash { get; set; } = "";

    public DateTime CreatedAt { get; set; }
    public string? CreatedBy { get; set; }
    public DateTime? LastUsedAt { get; set; }
    public DateTime? RevokedAt { get; set; }
    public string? RevokedBy { get; set; }

    /// <summary>Модели, к которым у ключа есть доступ; пусто — все движки фасада.</summary>
    public List<string> AllowedModels { get; set; } = [];

    /// <summary>Месячной потолок в токенах; null — без потолка.</summary>
    public long? MonthlyTokenLimit { get; set; }

    /// <summary>Суточный потолок в токенах; null — без потолка.</summary>
    public long? DailyTokenLimit { get; set; }

    public string? Note { get; set; }

    public bool Revoked => RevokedAt is not null;
}

/// <summary>Файл расхода data/external-llm/usage-YYYY-MM.json (пишет ExternalQuotaLedger,
/// шаг Ф5; стор ключей только читает — формат зафиксирован здесь как контракт чтения).</summary>
public sealed class ExternalUsageFile
{
    public Dictionary<string, ExternalUsageEntry> Keys { get; set; } = [];
}

public sealed class ExternalUsageEntry
{
    public long MonthTokens { get; set; }

    /// <summary>Расход по дням, ключ — дата YYYY-MM-DD (граница — полночь Europe/Moscow).</summary>
    public Dictionary<string, long> Days { get; set; } = [];

    /// <summary>Токены месяца, списанные ОЦЕНКОЙ при обрыве потока без usage (разрез §3,
    /// «≈» в UI). Аддитивное поле: стор его не читает и не пишет, ведёт ExternalQuotaLedger.</summary>
    public long EstimatedTokens { get; set; }
}

/// <summary>Строка расхода ключа за текущий месяц — для GET api/admin/external-llm/usage.
/// EstimatedTokens — токены месяца, списанные ОЦЕНКОЙ при обрыве без usage (разрез §6,
/// «≈» в UI): админ-REST отдаёт их отдельным полем estimatedTokens.</summary>
public sealed record ExternalKeyUsage(string KeyId, long MonthTokens, long DailyTokens, long EstimatedTokens);