namespace ClaudeHomeServer.Services.ChatSearch;

// Опции и DTO поиска по индексу (CS-2). Потолки — I6 разреза: q≤200, limit≤50.
// Верхний вызывающий (контроллер CS-4) резолвит строки пользователя, но индекс сам
// ограничивает всё входящее — вызывающему нельзя доверять.
public sealed class ChatSearchQuery
{
    public const int MaxQueryLength = 200;
    public const int MaxLimit = 50;
    public const int DefaultLimit = 20;

    // Исходный запрос пользователя, а не FTS-выражение: MATCH строит индекс сам и
    // передаёт его в SQL только параметром (I6: q не интерполируется в SQL).
    public required string Q { get; init; }

    public int Limit { get; init; } = DefaultLimit;

    // Сколько уже выданных строк ранжирования пропустить (продолжение по cursor, CS-4).
    // Смещение применяется ПОСЛЕ выбора лучшей строки на чат и общей сортировки: страница
    // не может разрезать чат или переставить победителей. Weak consistency при живом
    // индексе — клиент дедуплицирует по chatId (контракт cursor).
    public int Offset { get; init; }

    // Потолок кандидатов = Limit + CandidateOverfetch: ранжирование берёт не больше
    // этого числа победителей чатов. За страницей есть продолжение (победителей больше
    // Limit или достигнут потолок) — Complete=false. Overfetch>0 по умолчанию: строки
    // выдачи не должны стоять ровно на границе потолка.
    public const int DefaultCandidateOverfetch = 20;
    public const int MaxCandidateOverfetch = 100;

    public int CandidateOverfetch { get; init; } = DefaultCandidateOverfetch;

    // Грубое сокращение кандидатов (I1, хвост R-CS-2): когда заданы — в отбор идут только
    // строки с равным hint'ом. Права этими полями НЕ решаются: верхний вызывающий (CS-4)
    // каждый hit перепроверяет актуальной видимостью. null — без сокращения.
    public string? OwnerHint { get; init; }
    public string? ProjectHint { get; init; }
}

// Роль индексированной записи в ленте — для веса релевантности: человеческая реплика
// весомее агентской и автоматической, ошибка — самый низкий вес (разрез Арх-1 §2).
// В БД хранится строкой того же смысла.
public enum ChatSearchRole { Human, Agent, Auto, Assistant, Error }

// Фрагмент найденного текста: непрерывные отрезки, совпавшие части помечены.
// Служебные маркеры snippet() разбираются здесь: сырой markup клиенту не уходит.
public sealed record SearchPart(string Text, bool Match);

// Строка результата поиска: одна строка на чат — лучшее сообщение в нём
// (порядок кандидатов: bm25 → recency → chatId; при timestamp=null порядок внутри
// истории определяет Ordinal).
public sealed record ChatSearchHit(
    string SessionId,
    int Ordinal,
    ChatSearchRole Role,
    long? Timestamp,
    IReadOnlyList<SearchPart> Parts);

// Итог поиска: строки выдачи + честный признак полноты. Complete=false — за страницей
// есть ещё совпадения: победителей больше Limit (страница усечена) или достигнут потолок
// кандидатов (ответ может не включать все совпадения; I6: частичность никогда не
// маскируется под полный пустой результат). Индекс знает только про усечение выдачи;
// остальные причины неполноты (догон индекса, ошибки индексации) дописывает
// верхний вызывающий — контроллер CS-4.
public sealed record ChatSearchResult(IReadOnlyList<ChatSearchHit> Hits, bool Complete);

// Итог записи чата в индекс. NoOp — содержимое не изменилось (тот же content_hash
// у всех записей и тот же их набор): повтор записи ничего не пишет.
public sealed record ChatIndexOutcome(int Indexed, bool NoOp);
