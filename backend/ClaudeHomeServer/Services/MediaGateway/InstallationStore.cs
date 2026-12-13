using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using ClaudeHomeServer.Services.Media;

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
/// Отзыв — надгробие, а не удаление: хеш стирается, RevokedAt остаётся. Надгробие можно
/// снять админ-ручкой DELETE installations/{id} (удаляются только отозванные записи —
/// чистка временных заглушек без правки файла и рестарта); архив, снятый до отзыва,
/// вернул бы запись живой в любом случае.
/// </summary>
public sealed class Installation
{
    public string Id { get; set; } = Guid.NewGuid().ToString("N");

    /// <summary>Человеческое имя инсталляции («стенд РР», «домашний узл»).</summary>
    public string Name { get; set; } = "";

    /// <summary>
    /// Метка ключа "mgw_&lt;id8&gt;" (без секрета) — единственное, что видно в списке и на диске
    /// рядом с хешем. null — ключ старого формата (выдан до §Д2, метки не было).
    /// </summary>
    public string? Prefix { get; set; }

    /// <summary>
    /// SHA-256 (hex, нижний регистр) секрета ключа нового формата, а у ключа старого формата —
    /// всего ключа. После отзыва пуст.
    /// </summary>
    public string KeyHash { get; set; } = "";

    public DateTime CreatedAt { get; set; } = DateTime.UtcNow;

    public DateTime? RevokedAt { get; set; }

    public InstallationLimits Limits { get; set; } = new();

    public bool Revoked => RevokedAt is not null;
}

/// <summary>Лимиты инсталляции: enforcement живёт в ручках шлюза (К3), здесь — только хранение.</summary>
public sealed class InstallationLimits
{
    // Разрешённые типы моделей на ключ (§Д2): изображения (v1) и видео (v2) — свои ручки,
    // звук ждёт М5. Значения — wire-типы протокола.
    public const string KindImage = MediaGatewayProtocol.MediaTypeImage;
    public const string KindVideo = MediaGatewayProtocol.MediaTypeVideo;
    public const string KindAudio = MediaGatewayProtocol.MediaTypeAudio;

    /// <summary>Все известные типы: остальное в AllowedKinds не принимается (400).</summary>
    public static readonly IReadOnlyList<string> KnownKinds = [KindImage, KindVideo, KindAudio];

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

    /// <summary>
    /// Потолок активных задач ключа (ожидающих + идущих): per-key потолок очереди (§Д2).
    /// Enforcement — в постановке задачи шлюза; площадка делит GPU с нашими пользователями,
    /// вытеснить их очередями RR не должно. Общий потолок очереди ComfyUI (MaxComfyQueue)
    /// живёт в LocalMediaOptions и контролируется швом при постановке.
    /// </summary>
    public const int DefaultMaxConcurrentRequests = 4;

    public int MaxConcurrentRequests { get; set; } = DefaultMaxConcurrentRequests;

    /// <summary>
    /// Типы моделей, доступные ключу (§Д2). Дефолт — только изображения: старые записи
    /// media-gateway.json без поля читаются именно так (инициализатор переживает
    /// десериализацию отсутствующего свойства). Пустой набор — ключ не может ничего:
    /// обратимое «закрыть все типы» без отзыва.
    /// </summary>
    public List<string> AllowedKinds { get; set; } = [KindImage];

    // null в файле (явный null вместо отсутствующего поля) — fail-closed: тип не разрешён
    public bool Allows(string kind) => AllowedKinds?.Contains(kind) == true;
}

/// <summary>
/// Реестр ключей инсталляции медиа-шлюза — data/media-gateway.json. Единственный писатель
/// файла: выпуск, отзыв, удаление и правка лимитов идут под замком, читатель берёт
/// неизменяемый снимок (копии записей — живые объекты стора наружу не утекают).
///
/// Аутентификация: SHA-256 ключа на КАЖДОМ запросе, кеш найденных записей — не дольше 30 с;
/// очищается при выпуске, отзыве и удалении, UpdateLimits его не трогает — кеш держит ссылку
/// на живую запись, поэтому правка лимитов видна сразу. Признак отзыва проверяется в момент
/// решения, поэтому протухшая запись кеша не пропустит отозванный ключ.
/// </summary>
public sealed class InstallationStore
{
    public const string FileName = "media-gateway.json";

    /// <summary>Длина секрета ключа — 256 бит (как у device-токена).</summary>
    public const int KeySecretBytes = 32;

    /// <summary>
    /// Формат нового ключа (§Д2): mgw_&lt;id8&gt;_&lt;секрет&gt;. Метка mgw_&lt;id8&gt; видна
    /// в списке и на диске, секрет — только в ответе на выпуск; секрет в список не утекает (id — 32 бита, не секрет). Ключи старого формата — чистый base64url, у них метки нет.
    /// </summary>
    public const string KeyPrefixMarker = "mgw_";

    /// <summary>Длина id-части метки — 8 hex-символов id инсталляции.</summary>
    private const int KeyIdLength = 8;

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
    // промаха только линейный скан короткого списка. Очищается при выпуске, отзыве и удалении;
    // UpdateLimits не очищает — кеш держит ссылку на живую запись, правка лимитов видна
    // сразу. Решение всё равно проверяет Revoked на живой записи под замком.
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
    private readonly TimeProvider _time;

    public InstallationStore(IConfiguration config, ILogger<InstallationStore>? logger = null)
        : this(DataDirOf(config), logger)
    {
    }

    // Отдельный конструктор по каталогу: юнит-тесты не поднимают конфигурацию
    public InstallationStore(string dataDir, ILogger<InstallationStore>? logger = null)
        : this(dataDir, TimeProvider.System, logger)
    {
    }

    // Шов времени для тестов TTL кеша (DI internal-конструктор не видит)
    internal InstallationStore(string dataDir, TimeProvider time, ILogger<InstallationStore>? logger = null)
    {
        _time = time;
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
    /// maxRequestsPerMinute задаёт лимит частоты атомарно с выпуском (§Д3); null — дефолт.
    /// Нарушение имени — InvalidOperationException с текстом для 400.
    /// </summary>
    public (Installation Installation, string Key) Issue(string? name, int? maxRequestsPerMinute = null)
    {
        var normalized = (name ?? "").Trim();
        if (normalized.Length == 0) throw new InvalidOperationException("Имя инсталляции не может быть пустым");
        if (normalized.Length > 64) throw new InvalidOperationException("Имя инсталляции длиннее 64 символов");

        var secret = Base64UrlEncode(RandomNumberGenerator.GetBytes(KeySecretBytes));

        lock (_lock)
        {
            // Id известен до ключа: метка — префикс секрета, id — из самой записи
            var installation = new Installation { Name = normalized };
            // Лимит частоты применяется при выпуске, а не отдельным PUT (§Д3): заданный
            // приходит уже проверенным контроллером, null оставляет дефолт Limits
            if (maxRequestsPerMinute is { } limit)
                installation.Limits.MaxRequestsPerMinute = limit;
            var prefix = KeyPrefixMarker + installation.Id[..KeyIdLength];
            installation.Prefix = prefix;
            installation.KeyHash = HashKey(secret);
            _installations.Add(installation);
            _authCache.Clear();
            Save();
            // Ключ целиком — только здесь; на диске хеш секрета и метка
            return (installation, prefix + "_" + secret);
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

    /// <summary>Итог удаления записи инсталляции: не найдена, ещё живая или удалена.</summary>
    public enum InstallationDeletion
    {
        /// <summary>Инсталляции с таким id нет.</summary>
        NotFound,

        /// <summary>Инсталляция ещё живая: удаляется только отозванная (сначала отзыв).</summary>
        NotRevoked,

        /// <summary>Запись удалена.</summary>
        Deleted,
    }

    /// <summary>
    /// Удаляет ОТОВАННУЮ запись инсталляции (снятие надгробия — чистка временных заглушек
    /// без правки файла и рестарта). Живую не удаляет: NotRevoked. Живой ключ сначала
    /// отзывается — удаление живого ключа лишило бы админа надгробия с RevokedAt.
    /// </summary>
    public InstallationDeletion Delete(string id)
    {
        lock (_lock)
        {
            var installation = _installations.FirstOrDefault(i => i.Id == id);
            if (installation is null) return InstallationDeletion.NotFound;
            if (!installation.Revoked) return InstallationDeletion.NotRevoked;

            _installations.Remove(installation);
            // Записи больше нет — кеш не должен держать на неё ссылку, даже если
            // попадание в нём ещё не истекло
            _authCache.Clear();
            Save();
            return InstallationDeletion.Deleted;
        }
    }

    /// <summary>Запись по id (включая отозванные надгробия) или null; копия, как у снимка.</summary>
    public Installation? Find(string id)
    {
        lock (_lock)
        {
            var installation = _installations.FirstOrDefault(i => i.Id == id);
            return installation is null ? null : Clone(installation);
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
            // Сброс кеша не нужен: он держит ссылку на ту же живую запись из _installations,
            // поэтому Authenticate (копия через Clone) сразу видит новые лимиты и отзыв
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
        var raw = rawKey.Trim();
        // Кеш — по хешу СЫРОГО ключа: формат (новый/старый) на ключ кеша не влияет
        var cacheKey = HashKey(raw);

        lock (_lock)
        {
            if (_authCache.TryGetValue(cacheKey, out var cached) && cached.ExpiresAt > _time.GetUtcNow().UtcDateTime)
                return cached.Installation.Revoked ? null : Clone(cached.Installation);

            _authScans++;
            Installation? match = null;
            // Новый формат: ищем по метке и хешу секрета; старая запись без метки не совпадёт
            if (TrySplitPrefixedKey(raw, out var prefix, out var secret))
            {
                var secretHash = HashKey(secret);
                match = _installations.FirstOrDefault(
                    i => !i.Revoked && i.Prefix == prefix && FixedTimeEquals(i.KeyHash, secretHash));
            }
            // Старый формат (или «новый-looking» ключ, который на деле старый): хеш всего ключа,
            // только записи без метки. Второй скан — лишь на промахе/старом ключе
            match ??= _installations.FirstOrDefault(
                i => !i.Revoked && i.Prefix is null && FixedTimeEquals(i.KeyHash, cacheKey));

            // Промах в кеш не идёт: перебор случайных ключей растит словарь без предела,
            // а экономия — только линейный скан короткого списка инсталляций
            if (match is not null)
                _authCache[cacheKey] = new AuthCacheEntry(match, _time.GetUtcNow().UtcDateTime + AuthCacheTtl);
            return match is null ? null : Clone(match);
        }
    }

    // Разбор mgw_<8 hex>_<секрет>: строгая структура; не подошло — ключ старого формата
    private static bool TrySplitPrefixedKey(string raw, out string prefix, out string secret)
    {
        prefix = "";
        secret = "";
        const int bodyLength = 4 + KeyIdLength; // "mgw_" + id8
        if (raw.Length <= bodyLength + 1) return false;
        if (!raw.StartsWith(KeyPrefixMarker, StringComparison.Ordinal)) return false;
        if (raw[bodyLength] != '_') return false;
        for (var i = KeyPrefixMarker.Length; i < bodyLength; i++)
            if (!char.IsAsciiHexDigit(raw[i])) return false;
        prefix = raw[..bodyLength];
        secret = raw[(bodyLength + 1)..];
        return true;
    }

    private readonly record struct AuthCacheEntry(Installation Installation, DateTime ExpiresAt);

    // Копия записи: стор — единственный писатель, наружу уезжает снимок
    private static Installation Clone(Installation i) => new()
    {
        Id = i.Id,
        Name = i.Name,
        Prefix = i.Prefix,
        KeyHash = i.KeyHash,
        CreatedAt = i.CreatedAt,
        RevokedAt = i.RevokedAt,
        Limits = new InstallationLimits
        {
            MaxRequestsPerMinute = i.Limits.MaxRequestsPerMinute,
            MaxConcurrentRequests = i.Limits.MaxConcurrentRequests,
            // Копия списка: живой список стора наружу не утекает (мутация снимка не меняет запись)
            AllowedKinds = i.Limits.AllowedKinds is { } allowed ? [.. allowed] : [],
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