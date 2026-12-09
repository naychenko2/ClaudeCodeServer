using System.Security.Cryptography;
using System.Text;
using System.Text.Json;

namespace ClaudeHomeServer.Services.MediaGateway;

/// <summary>
/// Инсталляция медиа-шлюза: запись в data/media-gateway.json. Секрета ключа в записи
/// нет никогда — только SHA-256 <see cref="KeyHash"/>; сам ключ показывается ровно один
/// раз, в ответе на выпуск (образец — DeviceRegistry/DesktopDevice).
///
/// Файл лежит в КОРНЕ data (не в подпапке): секретные имена BackupPaths матчит только
/// при segments.Length == 1 (BackupPaths.cs, ветка SecretFileNames) — иначе файл с хешами
/// ключей уехал бы в основной облачный архив.
///
/// Отзыв — надгробие, а не удаление: хеш стирается, RevokedAt остаётся. Удалённая запись
/// вернулась бы живой из архива, снятого до отзыва.
/// </summary>
public sealed class Installation
{
    public string Id { get; set; } = Guid.NewGuid().ToString("N");

    /// <summary>Человеческое имя инсталляции («стенд РР», «домашний узл»).</summary>
    public string Name { get; set; } = "";

    /// <summary>SHA-256 (hex, нижний регистр) от ключа инсталляции; после отзыва пуст.</summary>
    public string KeyHash { get; set; } = "";

    public DateTime CreatedAt { get; set; } = DateTime.UtcNow;

    public DateTime? RevokedAt { get; set; }

    public InstallationLimits Limits { get; set; } = new();

    public bool Revoked => RevokedAt is not null;
}

/// <summary>Лимиты инсталляции: enforcement живёт в ручках шлюза (К3), здесь — только хранение.</summary>
public sealed class InstallationLimits
{
    /// <summary>
    /// Дефолт частоты — 300 запросов/мин на ключ (5 в секунду). Прежние 60/мин упирался
    /// нормальный поллинг: клиент шлюза опрашивает задачу раз в 2 с, пакет из 4 аватаров
    /// (до 3 мин на аватар) — это ≈160 запросов одного прогона, а редактор картинок
    /// добавляет свои. Лимит остаётся защитой от перебора ключа (256-битный секрет и
    /// 300/мин — 18 тыс. попыток в час, перебор нереален) и от лавины запросов, но не
    /// тормозом штатной генерации (R-Р47, замечание 3). Потолок задаётся на инсталляцию
    /// в `PUT api/admin/media-gateway/installations/{id}/limits`.
    /// </summary>
    public const int DefaultMaxRequestsPerMinute = 300;

    public int MaxRequestsPerMinute { get; set; } = DefaultMaxRequestsPerMinute;

    public int MaxConcurrentRequests { get; set; } = 4;
}

/// <summary>
/// Реестр ключей инсталляции медиа-шлюза — data/media-gateway.json. Единственный писатель
/// файла: выпуск, отзыв и правка лимитов идут под замком, читатель берёт неизменяемый
/// снимок (копии записей — живые объекты стора наружу не утекают).
///
/// Аутентификация: SHA-256 ключа на КАЖДОМ запросе, кеш найденных записей — не дольше 30 с
/// и сбрасывается при любой записи. Признак отзыва проверяется в момент решения, поэтому
/// протухшая запись кеша не пропустит отозванный ключ.
/// </summary>
public sealed class InstallationStore
{
    public const string FileName = "media-gateway.json";

    /// <summary>Длина секрета ключа — 256 бит (как у device-токена).</summary>
    public const int KeySecretBytes = 32;

    /// <summary>Потолок кеша аутентификации: отзыв обязан действовать сразу, кеш — не дольше 30 с.</summary>
    private static readonly TimeSpan AuthCacheTtl = TimeSpan.FromSeconds(30);

    // Опции те же, что у DeviceRegistry: стор читают и BackupValidation
    internal static readonly JsonSerializerOptions JsonOptions = new()
    {
        PropertyNameCaseInsensitive = true,
        WriteIndented = true,
    };

    private readonly string _filePath;
    private readonly ILogger<InstallationStore>? _logger;
    private readonly List<Installation> _installations;
    private readonly Lock _lock = new();

    // Кеш попаданий «хеш → запись»: SHA-256 короткий, но скан инсталляций на каждом
    // запросе шлюза не нужен. Промахи НЕ кешируются: перебор случайных ключей по
    // публичной ручке растит словарь без предела (блокер боя Б2), а экономит кеш
    // промаха только линейный скан короткого списка. Инвалидируется ЛЮБОЙ записью;
    // решение всё равно проверяет Revoked на живой записи под замком.
    private readonly Dictionary<string, AuthCacheEntry> _authCache = new();

    // Шов для тестов: размер кеша и число сканов — внешне неотличимы от результата
    // (он один и тот же), а промахи/переиспользование видно только изнутри
    // (InternalsVisibleTo ClaudeHomeServer.Tests)
    internal int AuthCacheCountForTests
    {
        get { lock (_lock) return _authCache.Count; }
    }

    internal int AuthScanCountForTests
    {
        get { lock (_lock) return _authScans; }
    }

    private int _authScans;

    public InstallationStore(IConfiguration config, ILogger<InstallationStore>? logger = null)
        : this(DataDirOf(config), logger)
    {
    }

    // Отдельный конструктор по каталогу: юнит-тесты не поднимают конфигурацию
    public InstallationStore(string dataDir, ILogger<InstallationStore>? logger = null)
    {
        _logger = logger;
        _filePath = Path.Combine(dataDir, FileName);
        _installations = JsonFileStore.Load<List<Installation>>(_filePath, JsonOptions, logger) ?? [];
    }

    private static string DataDirOf(IConfiguration config) =>
        Path.GetDirectoryName(config["DataPath"]
            ?? Path.Combine(AppContext.BaseDirectory, "data", "projects.json"))!;

    /// <summary>Неизменяемый снимок всех записей (включая отозванные надгробия), старые первыми.</summary>
    public IReadOnlyList<Installation> Snapshot()
    {
        lock (_lock)
            return _installations
                .OrderBy(i => i.CreatedAt)
                .Select(Clone)
                .ToList();
    }

    /// <summary>
    /// Выпускает ключ инсталляции и возвращает его ВМЕСТЕ с записью — единственный момент,
    /// когда секрет существует в открытом виде. На диск ложится только хеш.
    /// Нарушение имени — InvalidOperationException с текстом для 400.
    /// </summary>
    public (Installation Installation, string Key) Issue(string? name)
    {
        var normalized = (name ?? "").Trim();
        if (normalized.Length == 0) throw new InvalidOperationException("Имя инсталляции не может быть пустым");
        if (normalized.Length > 64) throw new InvalidOperationException("Имя инсталляции длиннее 64 символов");

        var secret = Base64UrlEncode(RandomNumberGenerator.GetBytes(KeySecretBytes));
        var hash = HashKey(secret);

        lock (_lock)
        {
            var installation = new Installation { Name = normalized, KeyHash = hash };
            _installations.Add(installation);
            _authCache.Clear();
            Save();
            return (installation, secret);
        }
    }

    /// <summary>
    /// Отзыв: запись остаётся надгробием, хеш стирается — ключ больше ни на что не совпадает.
    /// Повторный отзыв идемпотентен. false — инсталляции нет.
    /// </summary>
    public bool Revoke(string id)
    {
        lock (_lock)
        {
            var installation = _installations.FirstOrDefault(i => i.Id == id);
            if (installation is null) return false;
            if (installation.Revoked) return true;

            installation.RevokedAt = DateTime.UtcNow;
            installation.KeyHash = "";
            _authCache.Clear();
            Save();
            return true;
        }
    }

    /// <summary>Правка лимитов. null — инсталляции нет.</summary>
    public Installation? UpdateLimits(string id, InstallationLimits limits)
    {
        lock (_lock)
        {
            var installation = _installations.FirstOrDefault(i => i.Id == id);
            if (installation is null) return null;

            installation.Limits = limits;
            Save();
            return Clone(installation);
        }
    }

    /// <summary>
    /// Проверяет ключ инсталляции. null — ключ пуст, неизвестен или отозван: различать
    /// причины наружу незачем. Возвращает копию записи (installId для принципала).
    /// </summary>
    public Installation? Authenticate(string? rawKey)
    {
        if (string.IsNullOrWhiteSpace(rawKey)) return null;
        var hash = HashKey(rawKey.Trim());

        lock (_lock)
        {
            if (_authCache.TryGetValue(hash, out var cached) && cached.ExpiresAt > DateTime.UtcNow)
                return cached.Installation is { Revoked: false } inst ? Clone(inst) : null;

            _authScans++;
            var match = _installations.FirstOrDefault(
                i => !i.Revoked && FixedTimeEquals(i.KeyHash, hash));
            // Промах в кеш не идёт: перебор случайных ключей растит словарь без предела,
            // а экономия — только линейный скан короткого списка инсталляций
            if (match is not null)
                _authCache[hash] = new AuthCacheEntry(match, DateTime.UtcNow + AuthCacheTtl);
            return match is null ? null : Clone(match);
        }
    }

    private readonly record struct AuthCacheEntry(Installation? Installation, DateTime ExpiresAt);

    // Копия записи: стор — единственный писатель, наружу уезжает снимок
    private static Installation Clone(Installation i) => new()
    {
        Id = i.Id,
        Name = i.Name,
        KeyHash = i.KeyHash,
        CreatedAt = i.CreatedAt,
        RevokedAt = i.RevokedAt,
        Limits = new InstallationLimits
        {
            MaxRequestsPerMinute = i.Limits.MaxRequestsPerMinute,
            MaxConcurrentRequests = i.Limits.MaxConcurrentRequests,
        },
    };

    internal static string HashKey(string secret) =>
        Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(secret))).ToLowerInvariant();

    private static string Base64UrlEncode(byte[] bytes) =>
        Convert.ToBase64String(bytes).TrimEnd('=').Replace('+', '-').Replace('/', '_');

    private static bool FixedTimeEquals(string a, string b)
    {
        if (a.Length == 0 || a.Length != b.Length) return false;
        return CryptographicOperations.FixedTimeEquals(Encoding.UTF8.GetBytes(a), Encoding.UTF8.GetBytes(b));
    }

    private void Save()
    {
        try
        {
            JsonFileStore.Save(_filePath, _installations, JsonOptions);
        }
        catch (Exception ex)
        {
            // Потеря записи хуже тишины: ключ выдан, но на диске его нет — после рестарта
            // инсталляция осталась бы без ключа, это должно быть видно в логе
            _logger?.LogError(ex, "Не удалось сохранить реестр ключей шлюза {Path}", _filePath);
            throw;
        }
    }
}