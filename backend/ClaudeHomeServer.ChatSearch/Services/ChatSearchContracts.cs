using ClaudeHomeServer.Models;

namespace ClaudeHomeServer.Services.ChatSearch;

// Контракт REST-поиска (CS-4, разрез §4): запрос из контроллера и форма ответа.
// `Chat` — та же серверная проекция Session, что у существующих списков (конвертер
// SessionJsonConverter в MVC дописывает вычисленные поля), а не урезанный id+name:
// фронт и TUI рисуют строку выдачи теми же фильтрами, что и список чатов.

// Нормализованный запрос после валидации контроллера. Архив — строка exclude|include|only
// (значения проверил контроллер: 400 invalid_query), cursor — сырая opaque-строка.
public sealed record ChatSearchRequest(
    string Q,
    string? ProjectId,
    bool Global,
    string Archived,
    int Limit,
    string? Cursor);

// Одна строка выдачи — один чат. Match = null у title-совпадения (подсвечивается имя);
// у content-совпадения — лучшее сообщение чата с разобранными на сервере parts.
public sealed record ChatSearchItem(
    Session Chat,
    string? ProjectName,
    ChatSearchMatch? Match);

// Content-совпадение: role-колонка индекса (human/agent/auto/assistant/error), ordinal
// записки в истории и её время; timestamp=null — порядок внутри истории задаёт ordinal.
public sealed record ChatSearchMatch(
    string Kind,
    int MessageIndex,
    long? Timestamp,
    IReadOnlyList<SearchPart> Parts);

// Итог поиска. complete=false никогда не маскируется под полный пустой результат:
// идёт первичный догон/есть ошибки индексации, страница усечена limit (есть nextCursor)
// или достигнут потолок кандидатов. contentSearched=false — content-ветка не применялась
// (пустой q, один Unicode-символ или title-ветка заняла весь limit): ответ честно title-only.
public sealed record ChatSearchResponse(
    IReadOnlyList<ChatSearchItem> Items,
    string? NextCursor,
    bool Complete,
    string IndexState,
    bool ContentSearched);

// Отказ запроса с точным HTTP-статусом и кодом контракта (invalid_query, cursor_mismatch,
// project_not_found). Контроллер только переносит их в тело ответа.
public sealed class ChatSearchRequestException(int status, string code, string message)
    : Exception(message)
{
    public int Status { get; } = status;

    public string Code { get; } = code;
}
