namespace ClaudeHomeServer.Services.ChatSearch;

// Шов «история чата изменилась» (CS-1): ChatHistoryService уведомляет поисковый индекс
// после успешной записи. Реализация принадлежит вертикали ChatSearch (очередь latest-wins);
// в ChatHistoryService шов приходит ОПЦИОНАЛЬНОЙ зависимостью (null = подсистема выключена
// или ещё не подключена — запись идёт как раньше), и сам вызов обязан быть дешёвым:
// enqueue строкового ключа, без SQLite, чтения файла и await в hot path записи.
// Подключение в ChatHistoryService — шаг индексера (CS-3), в CS-1 шов только заведён.
public interface IChatSearchChangeSink
{
    // historyKey = ClaudeSessionId ?? Id чата — тот же ключ, что и у записи history.json.
    void OnHistorySaved(string historyKey);

    // Чат удалён вместе с историей (ChatHistoryService.Delete): индексер чистит строки
    // по sessionId. Передаётся ID ЧАТА (не historyKey): у resume-двойников общий ключ
    // истории, и его нельзя вычищать из-под соседа.
    void OnSessionDeleted(string sessionId);
}
