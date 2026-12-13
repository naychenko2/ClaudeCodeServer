using ClaudeHomeServer.Services;

namespace ClaudeHomeServer.Models;

// Секция промпта в записи реестра специальностей: id из каталога SpecialtyPromptPresets,
// явная включённость и переопределение типового текста (null/пусто — текст из кода базы).
public class SpecialtyPromptSection
{
    public string Id { get; set; } = "";
    public bool Enabled { get; set; }
    public string? Text { get; set; }
}

// Запись реестра специальностей-данных (B1a): пользовательская специальность, которой нет
// среди встроенных значений PersonaSpecialty. Встроенные специальности остаются каталогом
// (SpecialtyCatalog), реестр — слой данных поверх него: ключ — строка, поведение берётся
// у встроенной базы (Base), а контракт, секции и типовые умения могут быть свои.
//
// Формат файла data/specialties.json версионирован (Version). Поля аддитивны: старый файл
// без нового поля читается без миграции. Ключ неизменяем: запись опознаётся по Key.
public class SpecialtyDefinition
{
    // Машинный ключ (wire-значение): ^[a-z][a-zA-Z0-9]{2,47}$, сравнение без учёта регистра.
    public string Key { get; set; } = "";
    // Подпись для интерфейса и карточек; уникальна среди записей реестра без учёта регистра.
    public string Label { get; set; } = "";
    public string Description { get; set; } = "";
    // Поведение записи — встроенная специальность (кроме None): секции промпта, права и
    // типовые умения наследуются от неё (B1a2 подключит поведение к промпту).
    public PersonaSpecialty Base { get; set; } = PersonaSpecialty.None;
    // Значок из белого списка SpecialtyCatalog.AllowedIcons и цвет из AllowedColors.
    public string Icon { get; set; } = "";
    public string Color { get; set; } = "";
    // Свой контракт характера; null — контракт не задан записью.
    public PersonaContract? Contract { get; set; }
    // Слой секций промпта записи; null/пусто — «как у базы».
    public List<SpecialtyPromptSection>? PromptSections { get; set; }
    // Типовые умения роли; null/пусто — «как у базы».
    public List<SpecialtyDefaultBinding>? DefaultBindings { get; set; }
    public DateTime CreatedAt { get; set; } = DateTime.UtcNow;
    public DateTime UpdatedAt { get; set; } = DateTime.UtcNow;
    public string? UpdatedBy { get; set; }
}

// Разрешённая специальность персоны: что за ключ, откуда подпись и какое поведение
// применяется. IsCustom — ключ найден в реестре данных; Entry — сама запись (null у
// встроенных/неизвестных). Behaviour — встроенное поведение: Base записи реестра либо
// специальность каталога; неизвестный ключ даёт None (fail-closed).
public sealed record ResolvedSpecialty(
    string Key,
    string Label,
    bool IsCustom,
    PersonaSpecialty Behaviour,
    PersonaContract? Contract = null,
    SpecialtyDefinition? Entry = null);
