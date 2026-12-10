using ClaudeHomeServer.Models;

namespace ClaudeHomeServer.Services;

// Наследование контракта персоной специальности: чистая статика без DI.
// Потребители два: PersonaPromptBuilder.BuildCore (рабочий промпт всех трёх путей: чат,
// persona_ask, .md-файл сабагента) и LocalVoiceTurn (сокращённый характер разговора).
//
// Правила слияния (это и есть приоритет переопределений):
// • непустой слот персоны побеждает пресет ЦЕЛИКОМ — списки не склеиваются;
// • пустой слот (null, пустая строка, список из пустых строк) берётся от специальности;
// • legacy-персона (контракт пуст, SystemPrompt непуст) не наследует ничего: её характер
//   живёт единым текстом в SystemPrompt, и подмешанный слот перебил бы его;
// • нет пресета (specialtyPreset == null) — контракт персоны возвращается КАК ЕСТЬ, байт
//   в байт прежний вывод для всех специальностей без пресета.
//
// Ограничение (осознанное): «явно пустой список» выразить нельзя — пустой слот означает
// «наследовать». Чтобы отменить наследование слота, персоне нужен свой непустой текст.
public static class PersonaContractInheritance
{
    public static PersonaContract? Effective(PersonaContract? personaContract, string? systemPrompt,
        PersonaContract? specialtyPreset)
    {
        // Нет пресета — прежний вывод: контракт персоны как есть (та же ссылка)
        if (specialtyPreset is null) return personaContract;

        // Legacy-персона: характер в SystemPrompt, контракт пуст — не наследуем
        if ((personaContract is null || personaContract.IsEmpty)
            && !string.IsNullOrWhiteSpace(systemPrompt))
            return personaContract;

        var merged = new PersonaContract
        {
            Character = Pick(personaContract?.Character, specialtyPreset.Character),
            Tone = Pick(personaContract?.Tone, specialtyPreset.Tone),
            MustDo = PickList(personaContract?.MustDo, specialtyPreset.MustDo),
            MustNot = PickList(personaContract?.MustNot, specialtyPreset.MustNot),
            OutputFormat = Pick(personaContract?.OutputFormat, specialtyPreset.OutputFormat),
            SpeechExamples = PickList(personaContract?.SpeechExamples, specialtyPreset.SpeechExamples),
            Instructions = Pick(personaContract?.Instructions, specialtyPreset.Instructions),
        };
        return merged;
    }

    // Непустой слот персоны побеждает целиком; пустой — от специальности
    private static string? Pick(string? personaValue, string? presetValue) =>
        string.IsNullOrWhiteSpace(personaValue) ? presetValue : personaValue;

    // Список персоны непуст (есть хотя бы одна не-пустая строка) — побеждает ЦЕЛИКОМ,
    // без склейки с пресетом; иначе — КОПИЯ списка пресета (ссылка наружу не отдаётся:
    // собранный контракт не должен делить мутабельные списки с пресетом).
    private static List<string>? PickList(List<string>? personaList, List<string>? presetList) =>
        HasContent(personaList) ? personaList : presetList is null ? null : [.. presetList];

    private static bool HasContent(List<string>? list) =>
        list is { Count: > 0 } && list.Any(i => !string.IsNullOrWhiteSpace(i));
}
