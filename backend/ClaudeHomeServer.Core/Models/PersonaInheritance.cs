using System.Text.Json.Serialization;

namespace ClaudeHomeServer.Models;

// Два независимых источника наследования проектной персоны (эпик 95956633
// «Персоны проекта: роль и аватар от специальности»): название роли и картинка
// аватара — каждое либо «как у специальности» (наследуемое значение), либо «своё»
// (переопределение). Источники НЕЗАВИСИМЫ: переопределение одного не трогает
// другое, и вернуть каждое можно отдельно («роль и аватар можно переопределить
// независимо и вернуть к „Как у специальности“»).
//
// Хранится на персоне (Persona.Inheritance) как аддитивное nullable-поле:
// null — признак никогда не выставлялся. Записи personas.json без поля ЧИТАЮТСЯ
// как собственные значения — миграция данных не делается и BackupSchema.Version
// не растёт (прецедент: PromptSections/Voice/Bindings — аддитивные nullable-поля).
//
// Разрешение отображаемых значений (подстановка названия и картинки специальности)
// живёт в точке отображения (шаг 2 плана эпика) — эта модель хранит только
// признаки-источники и правила их записи; сюда разрешение не влезает: у модели
// нет ни реестра специальностей, ни стора картинок.
public sealed class PersonaInheritance
{
    // Название роли: true — «как у специальности» (название берётся у записи
    // специальности), false — собственный Role персоны; null — решение ещё не
    // принято (читается как собственное значение).
    public bool? Role { get; set; }

    // Картинка аватара: true — «как у специальности», false — собственный Avatar
    // персоны; null — читается как собственное значение.
    public bool? Avatar { get; set; }

    // Чтение: отсутствие признака = собственное значение (null читается как
    // false — тот же приём, что у PersonaGender.Unspecified и LightContext)
    [JsonIgnore]
    public bool InheritsRole => Role == true;

    [JsonIgnore]
    public bool InheritsAvatar => Avatar == true;

    // Умолчание при СОЗДАнии персоны (разрез 7c75c982: «новые проектные получают
    // наследование по умолчанию»): проектная персона — оба источника «как у
    // специальности». Личные (глобальные) и сферные персоны остаются со своими
    // значениями: флаг НЕ пишется (null) — их умолчания не меняются, и форма
    // старых записей в сторе не меняется. Зона сравнивается через единую точку
    // правды PersonaZone (сторож зоны персоны не пускает прямых сравнений).
    public static PersonaInheritance? DefaultFor(PersonaScope scope) =>
        PersonaZone.IsProjectScope(scope) ? new() { Role = true, Avatar = true } : null;

    // Запись через модель (Update): мерж пофлагово — null-слот патча «не менять»
    // (тот же приём, что у частичных правок остальных полей персоны);
    // независимые источники не трогают друг друга. Если ни в текущем значении,
    // ни в патче нет ни одного признака — результата нет (в сторе не остаётся
    // пустой модели).
    public static PersonaInheritance? Merge(PersonaInheritance? current, PersonaInheritance? patch)
    {
        if (patch is null) return Normalize(current);
        var merged = new PersonaInheritance
        {
            Role = patch.Role ?? current?.Role,
            Avatar = patch.Avatar ?? current?.Avatar,
        };
        return Normalize(merged);
    }

    // В обоих признаках нет значения — модели в сторе нет (форма старых записей
    // не меняется). Публичный: нормализацией пользуются менеджер и CRUD-сервис.
    public static PersonaInheritance? Normalize(PersonaInheritance? inheritance) =>
        inheritance is { Role: not null } or { Avatar: not null } ? inheritance : null;
}