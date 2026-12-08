using ClaudeHomeServer.Models;
using ClaudeHomeServer.Protocol;
using ClaudeHomeServer.Services.Tasks;

namespace ClaudeHomeServer.Services.Composition;

// Адаптеры четырёх узких швов для вертикали Spend (Этап 5, вынос Spend в
// отдельный .csproj). Все — тонкие обёртки один-к-одному: вызов приходит
// из SpendAnalyticsService/SpendMaintenanceService, адаптер форвардит в
// корневой сервис Main. Иначе Spend упирается в `ProjectReference` на Main,
// который сторож `SubsystemBoundaryTests` ловит.
//
// Этап 5 (сцепка Memory + Dossiers): интерфейсы `ISessionDirectory` и
// `IPersonaLookup` расширены методами `GetHistoryAsync`/`GetAllInternal`
// — добавлены в адаптеры. Spend сам эти методы не зовёт, но обязан
// удовлетворять контракт интерфейса, иначе не соберётся.
//
// Соседняя линия `refactor/core-directories` готовит «директорию сессий» —
// `ISessionDirectory` подлежит слиянию с ней, когда она приедет в master
// (см. комментарий в Core/Services/ISessionDirectory.cs). До того момента
// живём с узким швом.

public sealed class SessionDirectoryAdapter(SessionManager sessions) : ISessionDirectory
{
    public Session? GetById(string id) => sessions.GetById(id);

    public IReadOnlyCollection<Session> GetAll() => sessions.GetAll();

    public string? ResolveOwnerId(Session s) => sessions.ResolveOwnerId(s);

    public Task<IReadOnlyList<StoredMessage>> GetHistoryAsync(string sessionId) =>
        sessions.GetHistoryAsync(sessionId);

    public bool SetWikiMark(string sessionId, string? mark) => sessions.SetWikiMark(sessionId, mark);

    // В2-W1 (Major 1, вердикт R-В2-W1): боевой ответ «есть ли в очереди» — через публичный
    // SessionManager.GetPending. DIM-заглушка «false» в интерфейсе удалена: сторож фичи больше
    // не получает молчаливое «очереди нет» на боевом пути.
    public bool HasPendingMessage(string sessionId) => sessions.GetPending(sessionId).Count > 0;
}

public sealed class PersonaLookupAdapter(PersonaManager personas) : IPersonaLookup
{
    public Persona? GetByIdInternal(string id) => personas.GetByIdInternal(id);

    public IReadOnlyCollection<Persona> GetAllInternal() => personas.GetAllInternal();
}

// Шов для выноса Images (Этап 5): ImageBackfillService пишет аватар персоны.
// Обёртка один-к-одному: PersonaManager уже реализует IPersonaAvatarStore.
public sealed class PersonaAvatarStoreAdapter(PersonaManager personas) : IPersonaAvatarStore
{
    public string AssetsDir => personas.AssetsDir;

    public Persona SetAvatarImage(string id, string userId, string imageFile) =>
        personas.SetAvatarImage(id, userId, imageFile);
}

public sealed class ChatHistoryLoaderAdapter(ChatHistoryService history) : IChatHistoryLoader
{
    public Task<List<StoredMessage>> LoadAsync(string claudeSessionId) =>
        history.LoadAsync(claudeSessionId);

    public DateTime? LastWriteUtc(string claudeSessionId) =>
        history.LastWriteUtc(claudeSessionId);

    public int? LastContextFromHistory(string claudeSessionId) =>
        history.LastContextFromHistory(claudeSessionId);
}

// Шов чтения ленты чата без побочек для экрана этапа (D1a): сессия → ключ истории → толерантное чтение файла
public sealed class ChatTranscriptReaderAdapter(ISessionDirectory sessions, ChatHistoryService history) : IChatTranscriptReader
{
    public Task<IReadOnlyList<StoredMessage>> ReadAsync(string sessionId)
    {
        var session = sessions.GetById(sessionId);
        if (session is null) return Task.FromResult<IReadOnlyList<StoredMessage>>([]);
        // Тот же ключ, что у SessionHistory.HistoryKeyOf
        return Task.FromResult(history.ReadTolerant(session.ClaudeSessionId ?? session.Id));
    }
}

public sealed class TaskLookupAdapter(TaskManager tasks) : ITaskLookup
{
    public TaskItem? GetById(string id) => tasks.GetById(id);
}
