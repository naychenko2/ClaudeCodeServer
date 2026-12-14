using ClaudeHomeServer.Models;

namespace ClaudeHomeServer.Services;

// Шов реестра специальностей-данных (B1a): пользовательские специальности поверх
// встроенного каталога. Читатели (резолв модели, настройки, планировщик команды) не знают,
// где лежит реестр, — они спрашивают его только через этот интерфейс.
//
// Правила резолва (единые для всех путей чтения):
//   Key = persona.SpecialtyKey ?? SpecialtyCatalog.KeyOf(persona.Specialty);
//   ключ найден в реестре → IsCustom=true, Behaviour=entry.Base, Label из записи;
//   иначе встроенный ключ каталога → Behaviour специальности каталога;
//   иначе — Behaviour=None (fail-closed), подпись равна ключу.
// Ключи сравниваются без учёта регистра (OrdinalIgnoreCase).
public interface ISpecialtyRegistry
{
    // Все записи реестра (копия — читатель не видит полумутированного состояния).
    IReadOnlyList<SpecialtyDefinition> All();

    // Запись по ключу; false — ключа в реестре нет (встроенные сюда не входят).
    bool TryGetByKey(string? key, out SpecialtyDefinition definition);

    // Разрешить специальность персоны по правилам выше.
    ResolvedSpecialty Resolve(Persona persona);
}
