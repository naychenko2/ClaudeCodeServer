using ClaudeHomeServer.Protocol;
using ClaudeHomeServer.Services.ChatSearch;
using ClaudeHomeServer.Services.Sessions;

namespace ClaudeHomeServer.Services.Composition;

// Main-адаптер Core-шва IChatSearchSource (CS-1): только делегирование SessionStore и
// ChatHistoryService, без новой логики. Регистрируется в DI БЕЗУСЛОВНО (CoreSeamsGlue):
// шов IChatSearchSource живёт в DI при любом гейте `Subsystems:chat-search:Enabled`,
// потребляет его только активная вертикаль — обязательной зависимости от ChatSearch вне
// вертикали нет, и при выключенной подсистеме адаптер просто никому не нужен.
//
// Путь history.json адаптер строит по тому же правилу, что конструктор ChatHistoryService
// (DataPath → data/sessions/{key}/history.json). Это сознательное зеркалирование: правка
// ChatHistoryService вне списка файлов CS-1, а приватный GetPath наружу не отдаётся; путь
// ядра стабилен, содержимое всегда читается через ChatHistoryService, штамп — один
// stat-вызов FileInfo за одно состояние файла.
public sealed class ChatSearchSourceAdapter : IChatSearchSource
{
    private readonly SessionStore _sessions;
    private readonly ChatHistoryService _history;
    private readonly string _historyRoot;

    public ChatSearchSourceAdapter(SessionStore sessions, ChatHistoryService history, IConfiguration config)
    {
        _sessions = sessions;
        _history = history;
        var dataDir = Path.GetDirectoryName(
            config["DataPath"] ?? Path.Combine(AppContext.BaseDirectory, "data", "projects.json"))
            ?? Path.Combine(AppContext.BaseDirectory, "data");
        _historyRoot = Path.Combine(dataDir, "sessions");
    }

    // Перечень живых сессий инстанса: идентификация + hints, без названий и прав.
    public IReadOnlyList<ChatSearchSessionEntry> ListAll() =>
        _sessions.GetAll().Select(s => new ChatSearchSessionEntry(
            SessionId: s.Id,
            HistoryKey: s.ClaudeSessionId ?? s.Id,
            OwnerHint: _sessions.ResolveOwnerId(s),
            ProjectHint: s.ProjectId)).ToList();

    // Штамп одним stat-вызовом; ключ валидируется белым списком SessionIdGuard.IsSafe —
    // тот же guard, что у удаления транскрипта.
    public ChatHistoryStamp? Stamp(string historyKey)
    {
        if (!SessionIdGuard.IsSafe(historyKey)) return null;
        var fi = new FileInfo(Path.Combine(_historyRoot, historyKey, "history.json"));
        return fi.Exists ? new ChatHistoryStamp(fi.LastWriteTimeUtc, fi.Length) : null;
    }

    // Толерантное чтение через ChatHistoryService.ReadTolerant (делегирование).
    public IReadOnlyList<StoredMessage> ReadTolerant(string historyKey)
    {
        if (!SessionIdGuard.IsSafe(historyKey)) return [];
        return _history.ReadTolerant(historyKey);
    }
}
