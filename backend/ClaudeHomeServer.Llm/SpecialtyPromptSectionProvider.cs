using ClaudeHomeServer.Models;

namespace ClaudeHomeServer.Services.Llm;

// Адаптер Core-интерфейса `IPromptSectionProvider` на живой `SpecialtySettingsStore`
// (этап 5, шаг 4, разрыв цикла Turn → Llm). Регистрация — в `LlmSubsystem.Register`
// рядом с `SpecialtySettingsStore`, DI подтянет его по конструктору автоматически.
//
// Вся логика — форвард двух методов. Наследование секций (посекочное от слоя + дефолт
// кода) живёт в `SpecialtySettingsStore` и выполняется ДО отдачи наружу — наружу
// поступает уже развёрнутое состояние ПОЛНОСТЬЮ, со включёнными и выключенными: срез по
// Enabled делает потребитель (контрибьютор), ему нужно и состояние для наложения/выдачи.
public sealed class SpecialtyPromptSectionProvider(SpecialtySettingsStore inner) : IPromptSectionProvider
{
    public IReadOnlyList<EffectivePromptSection> EffectivePromptSectionStates(
        string ownerId, PersonaSpecialty specialty)
        => inner.EffectivePromptSectionStates(ownerId, specialty);

    // B1a: специальность-данные опознаётся ключом-строкой; enum-путь оставлен для прежних
    // потребителей и делегирует в стор ту же точку через SpecialtyCatalog.KeyOf.
    public IReadOnlyList<EffectivePromptSection> EffectivePromptSectionStates(
        string ownerId, string specialtyKey)
        => inner.EffectivePromptSectionStates(ownerId, specialtyKey);
}
