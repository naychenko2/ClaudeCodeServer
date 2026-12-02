using ClaudeHomeServer.Protocol;

namespace ClaudeHomeServer.Services.ChatSearch;

// Штамп файла истории чата: дешёвая пара (mtime, length), по которой индексер поиска
// отличает «не изменилось с прошлого прохода» от «перечитать и пересобрать». mtime один
// не ловит правку записи при неизменном времени ( MutateStoredAsync правит тело записи
// без смены mtime-семантики — на практике файл всё равно переписывается, и mtime двигается,
// но length ловит перезапись меньшим/бо́льшим объёмом), length один — не ловит правку
// «точно такой же длины». Именно ПОРА: файл переписывается целиком при каждой записи
// (ChatHistoryService.SaveAsync → JsonFileStore.Save), поэтому пара надёжнее по отдельности.
// Приоритет источника правды у индексера — per-message hash при чтении; штамп — только
// предфильтр, чтобы не открывать файлы на каждом reconcile.
public sealed record ChatHistoryStamp(DateTimeOffset? LastWriteUtc, long? LengthBytes);

// Элемент перечня живых сессий, который шов отдаёт индексеру поиска. Только идентификация
// и hints — название, статус и права читаются ЖИВЫМИ на запросе (Session/Project), в индекс
// они не едут; owner/project hint — грубое сокращение SQL-кандидатов, права ими не решаются
// (каждый hit повторно проверяется актуальной видимостью перед сериализацией).
public sealed record ChatSearchSessionEntry(
    string SessionId,   // id чата из sessions.json
    string HistoryKey,  // ClaudeSessionId ?? Id — ключ history.json (тот же, что у ChatHistoryService)
    string? OwnerHint,  // арендатор (SessionManager.ResolveOwnerId): грубое сокращение SQL, не права
    string? ProjectHint);

// Шов каркаса поиска по чатам (CS-1): источник данных индексера. Реализация — Main-адаптер
// (Services/Composition/ChatSearchSourceAdapter.cs), делегирующий фасад SessionManager
// (GetAll/ResolveOwnerId) и ChatHistoryService, лениво (разрыв DI-цикла с индексером);
// вертикаль ChatSearch берёт шов из DI. Никакой логики в шве: только идентификация, штамп и
// толерантное чтение — всё остальное (FTS, очередь, reconcile) — вертикаль.
//
// Имена клиентов контекста: список держит ВСЕ живые сессии инстанса (индексер пишет
// производную БД на весь инстанс; права решает запрос актуальной видимостью на hit).
// Тот же ключ истории, что у ChatHistoryService: ClaudeSessionId ?? Id.
public interface IChatSearchSource
{
    // Перечень живых сессий инстанса (без фильтров: индексер сам решает, что индексировать).
    IReadOnlyList<ChatSearchSessionEntry> ListAll();

    // Штамп файла истории по ключу или null, если файла нет (новый чат без ходов).
    ChatHistoryStamp? Stamp(string historyKey);

    // Толерантное чтение истории по ключу: битые/неизвестные элементы пропускаются
    // поэлементно, как при чтении ленты. Валидация ключа — SessionIdGuard.IsSafe.
    IReadOnlyList<StoredMessage> ReadTolerant(string historyKey);
}
