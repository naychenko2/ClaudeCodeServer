using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services.Llm;

namespace ClaudeHomeServer.Services;

// Применение шаблона специальности к полям персоны.
// Правило одно на создание и обновление: при выборе специальности (создание)
// или её СМЕНЕ (обновление) неуказанные в запросе access/tools/disallowedTools
// подставляются из эффективного шаблона (SpecialtySettingsStore: per-owner →
// глобальный → дефолт кода). Явные поля запроса всегда побеждают. После
// подстановки поля правятся вручную и живут своей жизнью: источник правды —
// персона, жёсткого потолка у шаблона нет.
public class SpecialtyTemplatesService(SpecialtySettingsStore settings)
{
    // Полный набор возможностей персоны: передаём его вместо null-шаблона «все», чтобы
    // PersonaManager.Update (null = «не менять») честно перезаписал Tools на «без ограничений»
    public static readonly IReadOnlyList<string> AllToolKeys = ["tasks", "notes", "web"];

    // Эффективный шаблон прав специальности одним снимком настроек: общая точка для Apply и
    // гидратации персоны (PersonaManager.Hydrate); null — шаблона нет (None, нет стора или шаблона)
    public static SpecialtyTemplate? EffectiveAccessTemplate(
        SpecialtySettingsStore? settings, string ownerId, PersonaSpecialty specialty) =>
        specialty == PersonaSpecialty.None || settings is null ? null : settings.EffectiveTemplate(ownerId, specialty);

    // То же по ключу-строке (B1b). Встроенный ключ — эффективный шаблон как у enum (запись
    // настроек поверх дефолта кода). Для ключа реестра своего DefaultTemplate НЕТ: права
    // берутся только из записи настроек этого ключа, иначе — passthrough (null). Шире базы
    // записи реестра такое правило не даёт.
    public static SpecialtyTemplate? EffectiveAccessTemplate(
        SpecialtySettingsStore? settings, string ownerId, string? specialtyKey)
    {
        if (settings is null || string.IsNullOrWhiteSpace(specialtyKey)) return null;
        var key = specialtyKey.Trim();
        if (string.Equals(key, SpecialtyCatalog.KeyOf(PersonaSpecialty.None), StringComparison.OrdinalIgnoreCase))
            return null;
        if (SpecialtyCatalog.TryGetByKey(key, out var entry))
            return settings.EffectiveTemplate(ownerId, entry.Specialty);
        return settings.TemplateSettings(ownerId, key) is { } template
            ? new SpecialtyTemplate(template.Access, template.Tools, template.DisallowedTools)
            : null;
    }

    public sealed record Applied(
        PersonaAccess? Access,
        List<string>? Tools,
        List<string>? DisallowedTools,
        bool TemplateApplied);

    // currentSpecialty: null — создание персоны; иначе — обновление (шаблон применяется
    // только при реальной смене значения).
    public Applied Apply(string ownerId, PersonaSpecialty newSpecialty,
        PersonaSpecialty? currentSpecialty,
        PersonaAccess? explicitAccess, List<string>? explicitTools, List<string>? explicitDisallowedTools) =>
        Apply(ownerId, SpecialtyCatalog.KeyOf(newSpecialty),
            currentSpecialty is { } current ? SpecialtyCatalog.KeyOf(current) : null,
            explicitAccess, explicitTools, explicitDisallowedTools);

    // То же по ключу-строке (B1b): ключ реестра или встроенный ключ. «Смена» — сравнение
    // ключей без учёта регистра; built-in → custom = passthrough, custom → built-in =
    // шаблон встроенного (EffectiveAccessTemplate по ключу).
    public Applied Apply(string ownerId, string newSpecialtyKey, string? currentSpecialtyKey,
        PersonaAccess? explicitAccess, List<string>? explicitTools, List<string>? explicitDisallowedTools)
    {
        var passthrough = new Applied(explicitAccess, explicitTools, explicitDisallowedTools, false);

        var newKey = newSpecialtyKey?.Trim() ?? "";
        if (newKey.Length == 0
            || string.Equals(newKey, SpecialtyCatalog.KeyOf(PersonaSpecialty.None), StringComparison.OrdinalIgnoreCase))
            return passthrough;
        if (!string.IsNullOrWhiteSpace(currentSpecialtyKey)
            && string.Equals(newKey, currentSpecialtyKey.Trim(), StringComparison.OrdinalIgnoreCase))
            return passthrough; // та же специальность — не «смена»

        if (EffectiveAccessTemplate(settings, ownerId, newKey) is not { } template) return passthrough;

        // Tools шаблона null = «все» — разворачиваем в полный список: PersonaManager.Update
        // трактует null как «не менять», а полный список нормализует в «без ограничений»
        return new Applied(
            Access: explicitAccess ?? template.Access,
            Tools: explicitTools ?? template.Tools?.ToList() ?? AllToolKeys.ToList(),
            DisallowedTools: explicitDisallowedTools ?? template.DisallowedTools?.ToList(),
            TemplateApplied: true);
    }
}
