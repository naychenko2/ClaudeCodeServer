using System.Text.Json;

namespace ClaudeHomeServer.Services.Hygiene;

// Файл настроек панели гигиены (S12): data/hygiene/settings.json — режим и пауза
// переживают рестарт. Формат:
// { "version": 1, "mode": "On"|"DryRun"|"Off"|null, "pauseUntil": "ISO"|null,
//   "updatedAt": "ISO", "updatedBy": "<username>" }
// Чтение/запись — через JsonFileStore (Core): запись атомарная (tmp + File.Move с
// заменой), битый файл уходит в .corrupt-*.bak (лестница JsonFileStore), второй
// механизм не заводим.
public sealed record HygieneSettingsFile(
    int Version,
    string? Mode,
    DateTime? PauseUntil,
    DateTime UpdatedAt,
    string? UpdatedBy);

// Чтение/атомарная запись/сброс файла настроек. Валидация (version, известный mode) —
// здесь: невалидный файл — это Warning и перенос в .corrupt-*.bak, дальше действует
// конфиг (старт не падает).
public sealed class HygieneSettingsStore
{
    public const int CurrentVersion = 1;

    private static readonly JsonSerializerOptions JsonOptions = new()
    {
        WriteIndented = true,
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
    };

    // Чтение один раз при создании синглтона. Файла нет → null (действует конфиг).
    // Битый файл / неизвестный mode / version > 1 → Warning, файл уходит в .corrupt-*.bak,
    // возвращается null — исключения наружу нет.
    public HygieneSettingsFile? Load(string path, ILogger? log)
    {
        HygieneSettingsFile? file;
        try
        {
            file = JsonFileStore.Load<HygieneSettingsFile>(path, JsonOptions, log);
        }
        catch (Exception ex)
        {
            // JsonFileStore сам не бросает на чтении, но путь с каталогом вместо файла
            // или недоступные права доходят сюда — старт не роняем.
            log?.LogWarning(ex, "Гигиена: файл настроек {Path} не прочитан — действует конфиг", path);
            return null;
        }
        if (file is null) return null;
        if (!IsValid(file, out var reason))
        {
            log?.LogWarning("Гигиена: файл настроек {Path} невалиден ({Reason}) — перенесён в .corrupt, действует конфиг", path, reason);
            MoveCorruptAside(path, log);
            return null;
        }
        return file;
    }

    // Атомарная запись (JsonFileStore: tmp + File.Move с заменой). Сбой — исключение
    // вызывающему: порядок «сначала файл, потом память» — память не трогаем, пока
    // запись не удалась.
    public void Save(string path, HygieneSettingsFile file) =>
        JsonFileStore.Save(path, file, JsonOptions);

    // Сброс (DELETE): файла нет — успеха это не ломает.
    public void Delete(string path)
    {
        if (File.Exists(path)) File.Delete(path);
    }

    private static bool IsValid(HygieneSettingsFile file, out string reason)
    {
        if (file.Version != CurrentVersion)
        {
            reason = $"version {file.Version}";
            return false;
        }
        if (file.Mode is { } mode && ParseMode(mode) is null)
        {
            reason = $"неизвестный mode «{mode}»";
            return false;
        }
        reason = string.Empty;
        return true;
    }

    // Режим из файла: те же значения, что у ResolveMode конфига, но неизвестное —
    // не DryRun (fail-safe конфига), а невалидность файла.
    internal static HygieneMode? ParseMode(string raw) => raw.Trim().ToLowerInvariant() switch
    {
        "off" => HygieneMode.Off,
        "on" => HygieneMode.On,
        "dryrun" or "dry-run" or "dry_run" => HygieneMode.DryRun,
        _ => null,
    };

    // Перенос невалидного файла в .corrupt-*.bak — имя по лестнице JsonFileStore
    // (уникализируется в пределах секунды, чтобы не затереть прошлый снимок).
    private static void MoveCorruptAside(string path, ILogger? log)
    {
        var stem = $"{path}.corrupt-{DateTime.UtcNow:yyyyMMdd-HHmmss}";
        var backupPath = $"{stem}.bak";
        for (var i = 2; File.Exists(backupPath); i++) backupPath = $"{stem}-{i}.bak";
        try
        {
            File.Move(path, backupPath);
        }
        catch (Exception ex)
        {
            log?.LogWarning(ex, "Гигиена: невалидный файл настроек не перенесён в {BackupPath}", backupPath);
        }
    }
}