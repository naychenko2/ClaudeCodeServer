namespace ClaudeHomeServer.Models;

// Константы разметки фичи (режим «Исполнение фичи»,
// docs/research/turn-plan-feature-mode-cut-2026-10.md).
// Строки, а не enum: откат кода ломает чтение enum'а (урок mcp-servers.json, ушедшего в
// .corrupt), а незнакомые строки старый код при чтении просто игнорирует.

// Роль задачи в фиче.
public static class TaskRoles
{
    public const string Feature = "feature";
    public const string Cut = "cut";
    // Дизайн (W4-DES-B): задача дизайнера в фиче. Стадия «Дизайн» необязательна: её нет —
    // этап skipped, на готовность фичи не влияет. featureId обязателен (привязанная роль).
    public const string Design = "design";
    // Интервью (разрез d605d245 §1.1): этап маршрута «Бриф интервью». Роль требует featureId
    // (в FeatureIdOptional НЕ входит) и в MCP enum tasks_create не добавляется: задачу interview
    // создаёт только сервер (RecordInterviewStart, P2-2). В TaskRoles.All роли нет — внешние
    // двери (MCP/REST Create, Update) её отклоняют; внутренний серверный путь принимает её через
    // ServerOnly/AllInternal (TaskManager allowServerRoles, доработка P2-1 пункт 4).
    public const string Interview = "interview";
    public const string Plan = "plan";
    public const string Step = "step";
    public const string Rework = "rework";
    public const string Review = "review";
    public const string Qa = "qa";
    public const string Final = "final";
    public const string Merge = "merge";
    public const string Consult = "consult";

    public static readonly IReadOnlyList<string> All =
        [Feature, Cut, Design, Plan, Step, Rework, Review, Qa, Final, Merge, Consult];

    // Серверные роли (доработка P2-1 пункт 4): во внешний допустимый набор (All) НЕ входят —
    // enum MCP tasks_create производен от All и не расширяется; внешние MCP/REST Create и смена
    // роли через Update их отклоняют. Сервер создаёт такие задачи сам (interview —
    // RecordInterviewStart, P2-2), передавая TaskManager allowServerRoles: внутренний путь
    // при этом по-прежнему валидируемый (ValidateFeatureFields с расширенным набором) —
    // не обход валидатора и не скрытый писатель.
    public static readonly IReadOnlyList<string> ServerOnly = [Interview];

    // Полный набор для внутреннего валидатора: внешний (All) + серверные роли.
    public static readonly IReadOnlyList<string> AllInternal = [.. All, Interview];

    // Роли, которым featureId НЕ обязателен: эпик фичи (сам эпик — FeatureId=null, он и
    // есть фича) и cut/plan (семантика без привязки к эпика). Прочие роли (step/rework/
    // design/review/qa/final/merge/consult) — «висяк» без эпика, fail-closed требует featureId.
    public static readonly IReadOnlyList<string> FeatureIdOptional = [Feature, Cut, Plan];
}

// Причина удержания фичи (TaskItem.Hold.Reason, волна 4 §1): draft — начальная стадия (фичу готовят,
// шаги не запускать), manual — пауза человека, queue — задел под очередь (поведение паузы, сейчас
// не ставится). Строки, а не enum — тот же урок, что у TaskRoles.
public static class FeatureHoldReasons
{
    public const string Draft = "draft";
    public const string Manual = "manual";
    public const string Queue = "queue";
}

// Кто снял удержание фичи (поле by записи hold_cleared журнала): ручное снятие поля не пишет,
// автоснятие очереди фич — Queue.
public static class FeatureHoldBy
{
    public const string Queue = "queue";
}

// Исход витка (вердикт) ревью/проверки/финала.
public static class TaskVerdicts
{
    public const string Accepted = "accepted";
    public const string AcceptedWithRemarks = "accepted_with_remarks";
    public const string Returned = "returned";
    public const string Withdrawn = "withdrawn";

    public static readonly IReadOnlyList<string> All =
        [Accepted, AcceptedWithRemarks, Returned, Withdrawn];
}

// Закрытый список причин возврата (вердикт returned): по нему считается метрика «доля возвратов
// по причине», поэтому свободной строкой причина быть не может. Пусто = «причина не указана»
// (старые данные и возврат без причины). Единственная константа списка — для MCP-схемы и REST.
public static class TaskReturnReasons
{
    public const string Size = "size";               // размер тач-цели / переполнение
    public const string SideEffect = "side-effect";  // скрытый побочный эффект
    public const string Contract = "contract";       // невидимый контракт соседнего слоя
    public const string Robustness = "robustness";   // необработанный вход/ошибка
    public const string Quality = "quality";         // качество кода, стиль, отсутствие тестов
    public const string Other = "other";             // только с текстом в Notes

    public static readonly IReadOnlyList<string> All =
        [Size, SideEffect, Contract, Robustness, Quality, Other];

    // Правило вердикта: причина допустима только при returned, из списка; other требует Notes.
    // Бросает InvalidOperationException (400 на REST, отказ на MCP). Пустая причина — норма.
    public static void Validate(string? verdict, string? reason, string? notes)
    {
        if (string.IsNullOrWhiteSpace(reason)) return;
        if (verdict != TaskVerdicts.Returned)
            throw new InvalidOperationException(
                $"Причина возврата (returnReason) задаётся только при вердикте «{TaskVerdicts.Returned}».");
        if (!All.Contains(reason))
            throw new InvalidOperationException(
                $"Недопустимая причина возврата «{reason}». Допустимые: {string.Join(", ", All)}.");
        if (reason == Other && string.IsNullOrWhiteSpace(notes))
            throw new InvalidOperationException(
                "Причина возврата «other» требует пояснения в verification.notes.");
    }
}

// Признак происхождения вердикта (TaskVerification.Origin): пусто — обычный путь (ревью/проверка/
// финала через MCP или REST). merge_tail — снятие закрытого непринятого шага при мерже (разрез
// Александра 10.11, §8.3): его ставит только серверный метод снятия хвоста, MCP и REST его не
// принимают. По нему считается доля «смержено без ревью» отдельно от снятых по существу, поэтому
// свободной строкой он быть не может.
public static class TaskVerificationOrigins
{
    public const string MergeTail = "merge_tail";
}

// Мягкое предупреждение «ревью/проверку/финал фичи закрыли без вердикта» (разрез §5):
// карточка фичи вердикт не покажет, а блокировать закрытие ради UI нельзя. Единая строка
// и условие — для MCP (TasksToolset.CompleteResponse) и REST (TasksController.Update):
// мироринг поведения, одна точка правды. null — предупреждения нет.
public static class FeatureVerdict
{
    public const string WarningText =
        "У ревью/проверки/финала фичи нет вердикта — карточка его не покажет. "
        + "Задайте verification.verdict (accepted · accepted_with_remarks · returned · withdrawn).";

    // Условие: задача фичи (featureId != null) с ролью review/qa/final, закрытая без вердикта.
    // B1: этап поиска (явный флаг NoVerdict в слепке, SearchReviewPair) закрывается без
    // вердикта намеренно — совет «задайте verification.verdict» был бы ложной подсказкой
    // против инварианта. Единственная точка для всех дверей (REST PUT, MCP update/complete).
    public static string? Warning(TaskItem task) =>
        task.FeatureId is not null
            && task.Role is TaskRoles.Review or TaskRoles.Qa or TaskRoles.Final
            && string.IsNullOrEmpty(task.Verification?.Verdict)
            && task.Stage?.NoVerdict != true
            ? WarningText
            : null;
}
