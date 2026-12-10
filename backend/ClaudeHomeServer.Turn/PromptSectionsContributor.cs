using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services.Composition;
using ClaudeHomeServer.Services.Llm;

namespace ClaudeHomeServer.Services.Turn;

// Секции промпта специальности персоны (план «Секции промптов» этап 3): сценарные инструкции «когда и как» по роли — история,
// граф кода, процессы, правила роли. Позиция — между recall-memory и persona-layer
// (контракт плана: «призыв и данные рядом»).
//
// IsEnabled повторяет прежний BuildPromptSectionsProvider: owner != null, есть
// IPromptSectionProvider (без DI — секция не собирается), есть персона с непустой
// специальностью, и сессия не групповая (контракт плана: секции только у персонных
// сессий — в групповом чате секции по роли одного из участников сбивают остальных).
//
// Этап 5, шаг 4: разрыв цикла Turn → Llm через Core-шов `IPromptSectionProvider`.
// Опциональность (`?`) сохранена — без DI секция не собирается, и это осознанное
// поведение, а не недосмотр (см. комментарий в `Core/Services/Llm/IPromptSectionProvider.cs`).
//
// P1c (разрез 2, Г6): EffectiveSectionsFor — единственное место, где зовётся
// IPromptSectionProvider; поверх базовых секций специальности налагается слой персоны
// (persona.PromptSections) через PromptSectionOverlay.Apply. Своего кэша нет: персона
// читается из PromptSessionContext на каждый ход (устаревшее между ходами — следующий
// BuildAsync видит новые секции).
public sealed class PromptSectionsContributor : IPromptSectionContributor
{
    private readonly IPromptSectionProvider? _sections;
    // Реестр специальностей-данных (B1a2): ключ тоже даёт секции, его поведение — Base
    // записи. null (юнит-тесты/ранние пути) — только встроенный каталог.
    private readonly ISpecialtyRegistry? _specialtyRegistry;

    public PromptSectionsContributor(IPromptSectionProvider? sections,
        ISpecialtyRegistry? specialtyRegistry = null)
    {
        _sections = sections;
        _specialtyRegistry = specialtyRegistry;
    }

    public string Key => "prompt-sections";
    public string Title => "Инструкции по специальности";
    // После recall-memory (300), до persona-bindings/code-graph (500/600) — порядок
    // проводки, фиксированный golden-фикстурой 1.
    public int Order => 400;
    public string Group => "persona";

    public bool IsEnabled(PromptSessionContext sessionContext) =>
        _sections is not null
        && sessionContext.OwnerId is not null
        && sessionContext.Persona is not null
        && Resolve(sessionContext.Persona).Behaviour != PersonaSpecialty.None
        && (sessionContext.Session.Participants is null || sessionContext.Session.Participants.Count <= 1);

    // Специальность персоны через реестр: ключ реестра даёт Base записи, встроенная —
    // себя, неизвестный ключ — None (fail-closed). Без реестра — встроенный путь.
    private ResolvedSpecialty Resolve(Persona persona) =>
        _specialtyRegistry?.Resolve(persona) ?? Fallback(persona);

    private static ResolvedSpecialty Fallback(Persona persona)
    {
        var key = string.IsNullOrWhiteSpace(persona.SpecialtyKey)
            ? SpecialtyCatalog.KeyOf(persona.Specialty)
            : persona.SpecialtyKey.Trim();
        var label = SpecialtyCatalog.TryGetByKey(key, out var entry) ? entry.Label : key;
        return new ResolvedSpecialty(key, label, false, persona.Specialty);
    }

    // Единственная точка чтения эффективных секций для персоны (Г6): базовое состояние
    // специальности через IPromptSectionProvider + наложение слоя персоны через
    // PromptSectionOverlay.Apply. Ручка выдачи P1d зовёт этот метод.
    //
    // Без провайдера — пустой список, а не NRE: опциональность шва осознанна (см. комментарий
    // в Core/Services/Llm/IPromptSectionProvider.cs), а читатель не должен получать 500 на
    // отсутствующей опции (находка R-P1c). IsEnabled тем же условием выключает секцию хода.
    //
    // База — ПОЛНОЕ состояние специальности (с Enabled), не только включённые секции: иначе
    // слой персоны был бы слабее слоя админа (стор налагает его ко всем состояниям) и в выдаче
    // не было бы «выключено специальностью» ни для показа, ни для «включить себе» (P2a/P2b).
    public IReadOnlyList<EffectivePromptSection> EffectiveSectionsFor(string ownerId, Persona persona)
    {
        if (_sections is null) return [];
        // Состояния — по ключу специальности: ключ реестра тоже даёт секции (его запись
        // задаёт promptSections, иначе — дефолты базы).
        var baseStates = _sections.EffectivePromptSectionStates(ownerId, Resolve(persona).Key);
        return PromptSectionOverlay.Apply(baseStates, persona.PromptSections, SectionSource.Persona);
    }

    public Task<PromptSectionContribution?> BuildAsync(
        PromptSessionContext sessionContext, string? turnText)
    {
        if (sessionContext.OwnerId is null || sessionContext.Persona is null || _sections is null)
            return Task.FromResult<PromptSectionContribution?>(null);

        // Срез по Enabled — здесь, а не в шве: базовые и персональные выключенные нужны для
        // выдачи состояния (P1d), в текст хода они не идут. Порядок — порядок каталога (база).
        var sections = EffectiveSectionsFor(sessionContext.OwnerId, sessionContext.Persona);
        var enabled = sections.Where(s => s.Enabled).ToList();
        var text = enabled.Count == 0 ? null : string.Join("\n\n", enabled.Select(s => s.Text));
        if (string.IsNullOrWhiteSpace(text))
            return Task.FromResult<PromptSectionContribution?>(null);

        return Task.FromResult<PromptSectionContribution?>(
            new PromptSectionContribution([new PromptSection(Key, text)]));
    }
}