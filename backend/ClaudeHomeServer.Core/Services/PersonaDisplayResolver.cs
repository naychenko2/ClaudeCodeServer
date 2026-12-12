using ClaudeHomeServer.Models;

namespace ClaudeHomeServer.Services;

// Отображаемые роль и аватар персоны — ЕДИНАЯ точка расчёта для всех каналов
// (эпик 95956633 «Персоны проекта: роль и аватар от специальности», шаг 2 плана):
// REST, SignalR-хаб (атрибуция уведомлений) и MCP-сервер персон отдают одинаковые
// значения. Модель источников и правила записи — PersonaInheritance (шаг 1); сюда
// въезжает только ЧТЕНИЕ и подстановка в ответ.
//
// Правила разрешения:
//   • Persona.Inheritance == null (запись без признака) — собственные значения;
//   • InheritsRole → название роли берётся у записи специальности (реестр → каталог),
//     InheritsAvatar → картинка у специальности;
//   • ключ специальности — по задокументированному правилу ISpecialtyRegistry:
//     SpecialtyKey ?? SpecialtyCatalog.KeyOf(Specialty);
//   • источника нет (Specialty=None либо неизвестный ключ) — fail-safe на собственное
//     значение персоны: называть «Не задана» вместо роли человека — хуже, чем прежнее
//     поведение;
//   • картинка специальности: шов specialtyAvatar (волна 2 кладёт хранилище отдельно);
//     до него — штатный фолбэк «без картинки»: круг инициалов в цвете специальности
//     (эпик: «стандартные картинки, а при их отсутствии штатный значок»).
//
// name НЕ разрешается здесь: поле name остаётся исходным именем персоны, строка
// «Роль (Имя)» — дело потребителя (решение разреза 7c75c982: не менять семантику
// существующего name в REST/MCP на готовую строку).
//
// Унаследованные значения в хранилище НЕ материализуются: ApplyToCopy подставляет
// их в КОПИЮ ответа (Persona.ShallowCopy — тот же приём, что у Hydrate прав персоны);
// запись кэша и personas.json не мутируются, форма старых записей не меняется.
public static class PersonaDisplayResolver
{
    // Отображаемые значения персоны. Avatar при наследовании — новый объект (не делит
    // экземпляр PersonaAvatar с записью кэша); флаги говорят, какие из двух источников
    // применены (канал может показать «как у специальности»).
    public sealed record PersonaDisplay(
        string? Role,
        PersonaAvatar Avatar,
        bool RoleInherited,
        bool AvatarInherited);

    // Расчёт без копирования: только значения и флаги. registry/specialtyAvatar —
    // optional-шов: без реестра известны только встроенные ключи каталога; без
    // specialtyAvatar унаследованная картинка получает штатный фолбэк. Шов
    // возвращает PersonaAvatar?: null — «источника нет» (нет записи в сторе),
    // применяется штатный фолбэк (дефект fd0a06fb: шов стора картинок специальностей).
    public static PersonaDisplay Resolve(Persona persona, ISpecialtyRegistry? registry = null,
        Func<string, PersonaAvatar?>? specialtyAvatar = null)
    {
        var inheritsRole = persona.Inheritance?.InheritsRole == true;
        var inheritsAvatar = persona.Inheritance?.InheritsAvatar == true;
        if (!inheritsRole && !inheritsAvatar)
            return new PersonaDisplay(persona.Role, persona.Avatar, false, false);

        var key = PersonaSpecialtyKey(persona);
        var (label, color) = SpecialtySource(key, registry);

        // Роль: источник найден — его подпись; источника нет — own (fail-safe)
        var role = inheritsRole && label is not null ? label : persona.Role;

        // Картинка: шов специальности → штатный фолбэк; own-режим не тронут
        var avatar = persona.Avatar;
        if (inheritsAvatar)
            avatar = specialtyAvatar?.Invoke(key)
                ?? new PersonaAvatar { Kind = PersonaAvatarKind.Initials, Color = color };

        return new PersonaDisplay(role, avatar, inheritsRole, inheritsAvatar);
    }

    // Проекция В ОТВЕТ: запись без признака (и запись с явными «своими» значениями)
    // возвращается как есть — копия не создаётся, поведение старых персон не меняется.
    // Унаследованная запись — поверхностная копия с подстановленными Role/Avatar;
    // Inheritance, Name и остальные поля копия сохраняет как у оригинала.
    public static Persona ApplyToCopy(Persona persona, ISpecialtyRegistry? registry = null,
        Func<string, PersonaAvatar?>? specialtyAvatar = null)
    {
        if (persona.Inheritance is null) return persona;
        var display = Resolve(persona, registry, specialtyAvatar);
        if (!display.RoleInherited && !display.AvatarInherited) return persona;
        var copy = persona.ShallowCopy();
        if (display.RoleInherited) copy.Role = display.Role;
        if (display.AvatarInherited) copy.Avatar = display.Avatar;
        return copy;
    }

    // Проекция списка для ответа (те же правила, что у одиночной записи)
    public static IReadOnlyList<Persona> ApplyToCopy(IEnumerable<Persona> personas,
        ISpecialtyRegistry? registry = null, Func<string, PersonaAvatar?>? specialtyAvatar = null) =>
        personas.Select(p => ApplyToCopy(p, registry, specialtyAvatar)).ToList();

    // Ключ специальности по правилу ISpecialtyRegistry (тот же, что у
    // PersonaManager.PersonaSpecialtyKey): SpecialtyKey ?? KeyOf(Specialty)
    public static string PersonaSpecialtyKey(Persona persona) =>
        persona.SpecialtyKey ?? SpecialtyCatalog.KeyOf(persona.Specialty);

    // Источник отображаемых значений специальности: реестр данных → встроенный каталог;
    // None/неизвестный ключ — источника нет (null, null).
    private static (string? Label, string? Color) SpecialtySource(string key, ISpecialtyRegistry? registry)
    {
        if (registry?.TryGetByKey(key, out var definition) == true)
            return (Blank(definition.Label) ? null : definition.Label, Blank(definition.Color) ? null : definition.Color);
        if (SpecialtyCatalog.TryGetByKey(key, out var entry) && entry.Specialty != PersonaSpecialty.None)
            return (Blank(entry.Label) ? null : entry.Label, Blank(entry.Color) ? null : entry.Color);
        return (null, null);
    }

    private static bool Blank(string? value) => string.IsNullOrWhiteSpace(value);
}