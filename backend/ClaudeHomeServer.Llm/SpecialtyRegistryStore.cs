using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.Json.Serialization;
using System.Text.RegularExpressions;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services;

namespace ClaudeHomeServer.Services.Llm;

// Файл реестра на диске (data/specialties.json). Version — формат записи; список записей
// упорядочен порядком создания и переживает запись целиком.
public class SpecialtyRegistryFile
{
    public int Version { get; set; } = SpecialtyRegistryStore.FormatVersion;
    public List<SpecialtyDefinition> Specialties { get; set; } = [];
}

// Стор реестра специальностей-данных (B1a): реализация Core-шва ISpecialtyRegistry и
// хранение data/specialties.json. Запись — атомарная через JsonFileStore.Save под
// экземплярным write-локом (файл один); чтение отдаёт копию, поэтому уже выданный
// читателю снимок не меняется последующими Upsert.
//
// Загрузка терпима: битый JSON или неизвестная версия формата → пустой реестр с warning,
// исключения наружу нет (как у SpecialtySettingsStore.Load: старт с дефолтами безопаснее
// молчаливой каши). Отказ записи (диск/права) тоже не бросается — состояние в памяти уже
// применено, теряется только персистентность до рестарта.
public sealed class SpecialtyRegistryStore : ISpecialtyRegistry
{
    public const int FormatVersion = 1;
    // Потолки записи: реестр — пользовательские данные, а не бездонный справочник.
    public const int MaxEntries = 50;
    public const int MaxFileBytes = 1024 * 1024;
    public static readonly Regex KeyPattern =
        new("^[a-z][a-zA-Z0-9]{2,47}$", RegexOptions.Compiled | RegexOptions.CultureInvariant);

    private static readonly JsonSerializerOptions JsonOpts = new()
    {
        PropertyNameCaseInsensitive = true,
        WriteIndented = true,
        Converters = { new JsonStringEnumConverter(JsonNamingPolicy.CamelCase) },
    };

    private readonly string _storePath;
    private readonly ILogger<SpecialtyRegistryStore>? _log;
    private readonly object _writeLock = new();
    private volatile SpecialtyRegistryFile _file = new();

    public SpecialtyRegistryStore(IConfiguration config, ILogger<SpecialtyRegistryStore>? log = null)
    {
        _log = log;
        // Путь — ТОЛЬКО от DataPath (как SpecialtySettingsStore): иначе стор лёг бы рядом
        // с исполняемым файлом и терялся при деплое.
        var dataPath = config["DataPath"] ?? Path.Combine(AppContext.BaseDirectory, "data", "projects.json");
        _storePath = Path.Combine(Path.GetDirectoryName(dataPath)!, "specialties.json");
        Load();
    }

    // --- Чтение (всегда копия: снимок, выданный читателю, не меняется) ---

    public IReadOnlyList<SpecialtyDefinition> All() =>
        _file.Specialties.Select(Clone).ToList();

    public bool TryGetByKey(string? key, out SpecialtyDefinition definition)
    {
        definition = null!;
        if (string.IsNullOrWhiteSpace(key)) return false;
        var found = _file.Specialties.FirstOrDefault(
            e => string.Equals(e.Key, key.Trim(), StringComparison.OrdinalIgnoreCase));
        if (found is null) return false;
        definition = Clone(found);
        return true;
    }

    // Резолв специальности персоны (см. ISpecialtyRegistry): реестр сильнее каталога,
    // неизвестный ключ — None (fail-closed), а не молчаливое «как получится».
    public ResolvedSpecialty Resolve(Persona persona)
    {
        var key = !string.IsNullOrWhiteSpace(persona.SpecialtyKey)
            ? persona.SpecialtyKey.Trim()
            : SpecialtyCatalog.KeyOf(persona.Specialty);

        if (TryGetByKey(key, out var definition))
            return new ResolvedSpecialty(definition.Key, definition.Label, true,
                definition.Base, definition.Contract, definition);

        if (SpecialtyCatalog.TryGetByKey(key, out var entry))
            return new ResolvedSpecialty(entry.Key, entry.Label, false, entry.Specialty);

        return new ResolvedSpecialty(key, key, false, PersonaSpecialty.None);
    }

    // --- Запись ---

    // Создать или обновить запись. key — идентичность записи; переданный в definition.Key
    // обязан совпасть с ним (переименование запрещено). null — запись принята; иначе текст
    // ошибки (B1b отдаст его как 400).
    public string? Upsert(string key, SpecialtyDefinition definition, string? updatedBy = null)
    {
        if (definition is null) return "Запись специальности не задана";
        var normalizedKey = key?.Trim() ?? "";
        if (!KeyPattern.IsMatch(normalizedKey))
            return "Ключ специальности: 3–48 символов, начинается со строчной латинской буквы, " +
                   "дальше латинские буквы и цифры";
        if (!string.IsNullOrWhiteSpace(definition.Key)
            && !string.Equals(definition.Key.Trim(), normalizedKey, StringComparison.OrdinalIgnoreCase))
            return "Ключ специальности изменить нельзя";

        lock (_writeLock)
        {
            var next = Clone(_file);
            var index = next.Specialties.FindIndex(
                e => string.Equals(e.Key, normalizedKey, StringComparison.OrdinalIgnoreCase));
            if (index < 0 && next.Specialties.Count >= MaxEntries)
                return $"Специальностей в реестре не больше {MaxEntries}";

            var entry = Clone(definition);
            entry.Key = index >= 0 ? next.Specialties[index].Key : normalizedKey;
            entry.CreatedAt = index >= 0
                ? next.Specialties[index].CreatedAt
                : (definition.CreatedAt == default ? DateTime.UtcNow : definition.CreatedAt);
            entry.UpdatedAt = DateTime.UtcNow;
            entry.UpdatedBy = string.IsNullOrWhiteSpace(updatedBy) ? null : updatedBy.Trim();

            var error = ValidateEntry(entry, next.Specialties, index);
            if (error is not null) return error;

            if (index >= 0) next.Specialties[index] = entry;
            else next.Specialties.Add(entry);
            next.Version = FormatVersion;
            return Persist(next);
        }
    }

    // Удалить запись по ключу. null — удалено; иначе текст ошибки.
    public string? Delete(string key)
    {
        var normalizedKey = key?.Trim() ?? "";
        if (normalizedKey.Length == 0) return "Не указан ключ специальности";
        lock (_writeLock)
        {
            var next = Clone(_file);
            var removed = next.Specialties.RemoveAll(
                e => string.Equals(e.Key, normalizedKey, StringComparison.OrdinalIgnoreCase));
            if (removed == 0) return $"Специальность не найдена: {normalizedKey}";
            next.Version = FormatVersion;
            return Persist(next);
        }
    }

    // Валидация записи перед сохранением. exceptIndex — индекс обновляемой записи (её
    // подпись не конфликтует сама с собой), -1 при создании.
    private static string? ValidateEntry(SpecialtyDefinition entry,
        IReadOnlyList<SpecialtyDefinition> existing, int exceptIndex)
    {
        if (string.IsNullOrWhiteSpace(entry.Label))
            return "У специальности пустая подпись";
        for (var i = 0; i < existing.Count; i++)
        {
            if (i == exceptIndex) continue;
            if (string.Equals((existing[i].Label ?? "").Trim(), entry.Label.Trim(),
                    StringComparison.OrdinalIgnoreCase))
                return $"Подпись уже занята: {entry.Label}";
        }

        if (entry.Base == PersonaSpecialty.None || !Enum.IsDefined(entry.Base)
            || !SpecialtyCatalog.TryGetByKey(SpecialtyCatalog.KeyOf(entry.Base), out _))
            return "База специальности — встроенная специальность, кроме «Не задана»";

        if (!SpecialtyCatalog.AllowedIcons.Contains(entry.Icon ?? ""))
            return $"Неизвестный значок специальности: {entry.Icon}";
        if (!SpecialtyCatalog.AllowedColors.Contains(entry.Color ?? ""))
            return $"Неизвестный цвет специальности: {entry.Color}";

        return null;
    }

    private string? Persist(SpecialtyRegistryFile next)
    {
        // Лимит размера считаем ДО замены снимка: слишком большой файл не должен менять
        // состояние в памяти, иначе рестарт вернёт другое (несохранённое) содержимое.
        byte[] bytes;
        try
        {
            bytes = JsonSerializer.SerializeToUtf8Bytes(next, JsonOpts);
        }
        catch (Exception ex)
        {
            _log?.LogError(ex, "specialties.json: не удалось сериализовать состояние");
            return "Не удалось сохранить специальности";
        }
        if (bytes.Length > MaxFileBytes)
            return $"Реестр специальностей больше {MaxFileBytes / 1024} КБ";

        _file = next;
        try
        {
            JsonFileStore.Save(_storePath, next, JsonOpts);
        }
        catch (Exception ex)
        {
            // Настройка уже применена в памяти — теряем только персистентность до рестарта
            _log?.LogError(ex, "Не удалось записать {Path}", _storePath);
        }
        return null;
    }

    // --- Загрузка ---

    private void Load()
    {
        if (!File.Exists(_storePath)) return;
        JsonNode? root;
        try
        {
            root = JsonNode.Parse(File.ReadAllText(_storePath));
        }
        catch (Exception ex)
        {
            _log?.LogWarning(ex, "Не удалось прочитать {Path}, стартую с пустым реестром", _storePath);
            return;
        }
        if (root is not JsonObject obj) return;

        var version = ReadVersion(obj);
        if (version != FormatVersion)
        {
            _log?.LogWarning(
                "specialties.json имеет неизвестный формат {FileVersion} (поддерживается {Version}) — стартую с пустым реестром",
                version, FormatVersion);
            return;
        }

        try
        {
            _file = obj.Deserialize<SpecialtyRegistryFile>(JsonOpts) ?? new SpecialtyRegistryFile();
        }
        catch (Exception ex)
        {
            _log?.LogWarning(ex, "specialties.json: не удалось разобрать, стартую с пустым реестром");
        }
    }

    private static int ReadVersion(JsonObject root)
    {
        foreach (var (name, node) in root)
            if (string.Equals(name, "version", StringComparison.OrdinalIgnoreCase)
                && node is JsonValue value && value.TryGetValue<int>(out var version))
                return version;
        return 0;
    }

    private static SpecialtyRegistryFile Clone(SpecialtyRegistryFile file) =>
        JsonSerializer.Deserialize<SpecialtyRegistryFile>(
            JsonSerializer.Serialize(file, JsonOpts), JsonOpts)!;

    private static SpecialtyDefinition Clone(SpecialtyDefinition entry) =>
        JsonSerializer.Deserialize<SpecialtyDefinition>(
            JsonSerializer.Serialize(entry, JsonOpts), JsonOpts)!;
}
