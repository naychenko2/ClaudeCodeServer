using ClaudeHomeServer.Models;

namespace ClaudeHomeServer.Services;

// Разбор строки specialty персоны — ЕДИНСТВЕННАЯ точка (B1b): и REST-путь
// (PersonasCrudService), и MCP-тулсет (PersonasToolset) разбирают вход здесь.
//
// Правила:
//   пусто/не задано → None;
//   ключ реестра специальностей-данных → SpecialtyKey (а Specialty = None — инвариант Д1);
//   встроенный ключ каталога → PersonaSpecialty, SpecialtyKey = null (встроенный ключ в
//   SpecialtyKey не хранится);
//   иначе — отказ со списком известных ключей (встроенные + реестр).
// Реестр сильнее каталога — тем же порядком, что ISpecialtyRegistry.Resolve.
public static class SpecialtyRefParser
{
    // Итог разбора. Key — канонический ключ (встроенный или реестра; для пустого входа «none»),
    // им сравнивают «сменилась ли специальность». Error непуст — Speciality/SpecialtyKey
    // недостоверны, вызывающий отдаёт 400 с текстом.
    public sealed record Result(PersonaSpecialty Specialty, string? SpecialtyKey, string Key, string? Error)
    {
        public bool IsError => Error is not null;
    }

    public static Result Parse(string? raw, ISpecialtyRegistry? registry = null)
    {
        var value = raw?.Trim() ?? "";
        if (value.Length == 0)
            return new Result(PersonaSpecialty.None, null, SpecialtyCatalog.KeyOf(PersonaSpecialty.None), null);

        if (registry?.TryGetByKey(value, out var definition) == true)
            return new Result(PersonaSpecialty.None, definition.Key, definition.Key, null);

        if (SpecialtyCatalog.TryGetByKey(value, out var entry))
            return new Result(entry.Specialty, null, entry.Key, null);

        return new Result(PersonaSpecialty.None, null, value, UnknownError(value, registry));
    }

    // Текст отказа: «неизвестная специальность» плюс перечень известных ключей (встроенные
    // без «Не задана» и записи реестра), отсортированный и без дублей.
    public static string UnknownError(string raw, ISpecialtyRegistry? registry)
    {
        var keys = SpecialtyCatalog.All
            .Where(e => e.Specialty != PersonaSpecialty.None)
            .Select(e => e.Key)
            .Concat(registry?.All() is { } custom ? custom.Select(d => d.Key) : [])
            .Distinct(StringComparer.OrdinalIgnoreCase)
            .OrderBy(k => k, StringComparer.Ordinal);
        return $"Неизвестная специальность: {raw}. Известные ключи: {string.Join(", ", keys)}";
    }

    // Эффективный ключ персоны: SpecialtyKey ?? ключ встроенной специальности.
    // Им сравниваются «та же специальность / смена» на всех путях записи.
    public static string EffectiveKey(Persona persona) =>
        string.IsNullOrWhiteSpace(persona.SpecialtyKey)
            ? SpecialtyCatalog.KeyOf(persona.Specialty)
            : persona.SpecialtyKey.Trim();
}
