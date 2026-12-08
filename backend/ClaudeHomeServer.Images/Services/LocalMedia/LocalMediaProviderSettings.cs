using System.Net;
using System.Text.Json;

namespace ClaudeHomeServer.Services.Images.LocalMedia;

// Режим поставщика картинок инсталляции-площадки (ADR-043): data/local-media-provider.json.
// Mode (off|comfy|gateway, дефолт comfy) и адрес медиа-шлюза. Ключа здесь НЕТ: он живёт
// в отдельном секретном файле data/local-media-provider-secret.json (только на площадке;
// имя в InstanceSecretFiles.Names — в основной бэкап не уезжает).
//
// Снимок неизменяемый, запись под локом, чтение живьём (Read() перечитывает файл на каждый
// вызов): смена режима не требует рестарта. Образец — ImageGenerationSettingsStore.
public sealed record LocalMediaProviderSettings(string Mode, string GatewayUrl)
{
    public const string ModeOff = "off";
    public const string ModeComfy = "comfy";
    public const string ModeGateway = "gateway";

    // Дефолт — comfy: инстанс без своего файла работает по-прежнему, через локальный ComfyUI
    public static LocalMediaProviderSettings Default => new(ModeComfy, "");

    public bool IsGateway => Mode == ModeGateway;

    // Нормализация режима: пустое — дефолт comfy; незнакомое значение — отказ, а не
    // молчаливое умолчание (опечатка в файле не должна незаметно переключать поставщика)
    public static string NormalizeMode(string? mode)
    {
        var value = (mode ?? "").Trim().ToLowerInvariant();
        return value switch
        {
            "" => ModeComfy,
            ModeOff or ModeComfy or ModeGateway => value,
            _ => throw new InvalidOperationException(
                $"Режим поставщика должен быть одним из «off», «comfy», «gateway» (получено «{mode}»)"),
        };
    }

    // Адрес шлюза: https разрешён всегда; http — только loopback (тесты и локальный стенд).
    // Пустой адрес допустим в режимах off/comfy; для gateway — обязателен.
    public static void ValidateGatewayUrl(string? url, string mode)
    {
        var value = (url ?? "").Trim();
        if (value.Length == 0)
        {
            if (mode == ModeGateway)
                throw new InvalidOperationException("Для режима «gateway» нужен адрес шлюза (GatewayUrl).");
            return;
        }
        if (!IsAllowedGatewayUrl(value))
            throw new InvalidOperationException(
                "Адрес шлюза должен быть https (http допустим только для loopback — тесты и локальный стенд).");
    }

    // Тот же допуск, что у ValidateGatewayUrl, но без исключения: клиент гоняет его на
    // живом чтении файла, который руками могли править в обход валидации Save
    public static bool IsAllowedGatewayUrl(string url)
    {
        if (!Uri.TryCreate(url.Trim(), UriKind.Absolute, out var uri)) return false;
        return uri.Scheme == Uri.UriSchemeHttps
               || (uri.Scheme == Uri.UriSchemeHttp
                   && (string.Equals(uri.Host, "localhost", StringComparison.OrdinalIgnoreCase)
                       || IPAddress.TryParse(uri.Host, out var ip) && IPAddress.IsLoopback(ip)));
    }
}

// Режим поставщика и адрес шлюза инсталляции-площадки: data/local-media-provider.json.
// Единственный писатель — Save (под локом, с валидацией); читатель берёт неизменяемый
// снимок, перечитывая файл на каждый вызов — смена режима не требует рестарта.
public sealed class LocalMediaProviderSettingsStore
{
    public const string FileName = "local-media-provider.json";

    // Секретный файл ключа инсталляции: имя в InstanceSecretFiles.Names — в основной
    // бэкап не попадает. Пиется только руками на площадке; стор его лишь читает
    public const string SecretFileName = "local-media-provider-secret.json";

    // Чтение устойчиво к регистру имён свойств: файл руками правят в camelCase
    private static readonly JsonSerializerOptions LoadOptions = new() { PropertyNameCaseInsensitive = true };

    private readonly string _dir;
    private readonly Lock _writeLock = new();

    public LocalMediaProviderSettingsStore(IConfiguration config)
        : this(DataDirOf(config))
    {
    }

    // Отдельный конструктор по каталогу: юнит-тесты не поднимают конфигурацию
    public LocalMediaProviderSettingsStore(string dataDir) => _dir = dataDir;

    private static string DataDirOf(IConfiguration config) =>
        Path.GetDirectoryName(config["DataPath"]
            ?? Path.Combine(AppContext.BaseDirectory, "data", "projects.json"))!;

    // Живое чтение: файл перечитывается на каждый вызов. Файла нет или в нём мусор —
    // дефолт comfy: площадка стартует в безопасном режиме, а не падает на каждом вызове
    public LocalMediaProviderSettings Read()
    {
        var file = JsonFileStore.Load<ProviderSettingsFile>(Path.Combine(_dir, FileName), LoadOptions);
        var mode = file is null ? LocalMediaProviderSettings.ModeComfy : file.Mode;
        try
        {
            mode = LocalMediaProviderSettings.NormalizeMode(mode);
        }
        catch (InvalidOperationException)
        {
            // Незнакомый режим в файле — не переключаем поставщика молча: остаёмся на comfy
            mode = LocalMediaProviderSettings.ModeComfy;
        }
        return new LocalMediaProviderSettings(mode, (file?.GatewayUrl ?? "").Trim());
    }

    // Запись под локом: валидация до персистентности — невалидный режим или адрес
    // на диск не ложится (InvalidOperationException с текстом для 400)
    public void Save(LocalMediaProviderSettings settings)
    {
        var mode = LocalMediaProviderSettings.NormalizeMode(settings.Mode);
        var url = (settings.GatewayUrl ?? "").Trim();
        LocalMediaProviderSettings.ValidateGatewayUrl(url, mode);

        lock (_writeLock)
        {
            JsonFileStore.Save(Path.Combine(_dir, FileName),
                new ProviderSettingsFile { Mode = mode, GatewayUrl = url }, LoadOptions);
        }
    }

    // Ключ инсталляции из секретного файла; null — не задан (файла нет или ключ пуст).
    // Секрет наружу не отдаётся: контроллер показывает только маску
    public string? ReadKey()
    {
        var secret = JsonFileStore.Load<ProviderSecretFile>(Path.Combine(_dir, SecretFileName), LoadOptions);
        var key = (secret?.Key ?? "").Trim();
        return key.Length == 0 ? null : key;
    }

    // ─── Ключ инсталляции: запись и сброс из админки (К11) ──────────────────────────

    // Запись ключа: атомарно через JsonFileStore с правами 600 при создании inode tmp —
    // секрет площадки не должен читаться группой/другими НИ В ОДНОМ окне записи (крэш
    // посреди записи оставил бы tmp с ключом в umask-правах). Переименование права
    // сохраняет, поэтому chmod после записи не нужен. Пустой ключ — отказ: по контракту
    // PUT пустая строка означает «не менять», сброс идёт отдельным полем ClearKey
    public void SaveKey(string key)
    {
        var value = (key ?? "").Trim();
        if (value.Length == 0)
            throw new ArgumentException("Ключ не должен быть пустым: пустая строка означает «не менять», сброс — поле clearKey.", nameof(key));

        var path = Path.Combine(_dir, SecretFileName);
        lock (_writeLock)
        {
            // Windows — права нет, umask/NTFS ACL; UnixCreateMode на ней игнорируется
            JsonFileStore.Save(path, new ProviderSecretFile { Key = value }, LoadOptions,
                UnixFileMode.UserRead | UnixFileMode.UserWrite);
        }
    }

    // Сброс ключа из админки: файл удаляется вместе с резервными копиями JsonFileStore
    // (.corrupt-*/.partial-* — в них те же байты ключа), ReadKey снова null. Файл в реестре
    // InstanceSecretFiles — в основной бэкап не едет, удаление безопасно. Guard: сброс
    // без файла (и без каталога data) — no-op, не ошибка
    public void ClearKey()
    {
        lock (_writeLock)
        {
            var path = Path.Combine(_dir, SecretFileName);
            if (File.Exists(path)) File.Delete(path);

            // .corrupt-*.bak и .partial-*.bak стора — тот же секрет, сброс сносит их тоже
            var dir = Path.GetDirectoryName(Path.GetFullPath(path));
            var name = Path.GetFileName(path);
            if (string.IsNullOrEmpty(dir) || !Directory.Exists(dir)) return;
            foreach (var bak in new DirectoryInfo(dir).GetFiles($"{name}.*.bak"))
                File.Delete(bak.FullName);
        }
    }

    private sealed class ProviderSettingsFile
    {
        public string? Mode { get; set; }
        public string? GatewayUrl { get; set; }
    }

    private sealed class ProviderSecretFile
    {
        public string? Key { get; set; }
    }
}