using ClaudeHomeServer.Models;
using ClaudeHomeServer.Protocol;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.Access;
using ClaudeHomeServer.Services.ChatSearch;
using Microsoft.Extensions.Logging.Abstractions;

namespace ClaudeHomeServer.Tests.Services;

// Честность ответа CS-4 (доработка R-CS-4): полнота content-ветки при усечении страницей,
// contentSearched как факт применения ветки и postfilter поверх live-видимости. Сервис
// собирается напрямую на живом ChatSearchIndex и стабах каталога/доступа — хост не нужен,
// гонка видимости управляется точно (второй ResolveSession = постфильтр).
public class ChatSearchServiceTests : IDisposable
{
    private const string UserId = "owner-1";

    private readonly string _dir;

    public ChatSearchServiceTests()
    {
        _dir = Path.Combine(Path.GetTempPath(), "chatsearch-service-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(_dir);
    }

    public void Dispose()
    {
        try { Directory.Delete(_dir, true); } catch (IOException) { /* уже чисто */ }
    }

    private ChatSearchIndex NewIndex() => new(new ConfigurationBuilder()
        .AddInMemoryCollection(new Dictionary<string, string?> { ["DataPath"] = Path.Combine(_dir, "projects.json") })
        .Build());

    // Индексер нужен сервису только ради IndexReady: hosted-цикл здесь не поднимается.
    // Шов «первичный reconcile завершён» отделяет догнанный индекс от недогнанного (M2).
    private static ChatSearchIndexer NewIndexer(ChatSearchIndex index, bool ready)
    {
        var indexer = new ChatSearchIndexer(
            new EmptySource(),
            index,
            new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>()).Build(),
            NullLogger<ChatSearchIndexer>.Instance);
        if (ready) indexer.MarkInitialReconcileDoneForTests();
        return indexer;
    }

    private static ChatSearchService NewService(
        ChatSearchIndex index, ChatSearchIndexer indexer, ISessionDirectory sessions, IProjectAccess access) =>
        new(sessions, new NoProjects(), access, index, indexer);

    private static Session Chat(string id, string name) =>
        new() { Id = id, Name = name, OwnerId = UserId };

    // Личный чат: owner-hint индекса — арендатор (та же ветка, что у сервиса при personal scope).
    private static void Seed(ChatSearchIndex index, Session chat, string body) =>
        index.UpsertChat(chat.Id, chat.Id, UserId, null, [new StoredUserMessage(body)]);

    private static ChatSearchRequest Request(string q, int limit = ChatSearchQuery.DefaultLimit, string? cursor = null) =>
        new(q, ProjectId: null, Global: false, Archived: "exclude", Limit: limit, Cursor: cursor);

    // ───── M1: хвост content-выдачи не теряется молча ─────

    [Fact]
    public void Content_хвост_достаётся_курсором_при_taken_меньше_candidates()
    {
        using var index = NewIndex();
        var chats = new[]
        {
            Chat("s1", "Чат без маркера 1"),
            Chat("s2", "Чат без маркера 2"),
            Chat("s3", "Чат без маркера 3"),
        };
        foreach (var c in chats) Seed(index, c, "общее слово корпуса");
        var service = NewService(index, NewIndexer(index, ready: true), new SessionCatalog(chats), new VisibleAccess());

        var seen = new List<string>();
        string? cursor = null;
        for (var page = 0; page < chats.Length; page++)
        {
            var res = service.Search(UserId, Request("корпуса", limit: 1, cursor));

            res.Items.Should().HaveCount(1, "страница limit=1");
            res.ContentSearched.Should().BeTrue();
            seen.Add(res.Items[0].Chat.Id);

            if (page < chats.Length - 1)
            {
                res.Complete.Should().BeFalse("кандидатов (3) больше, чем выдано (1) — дальше есть ещё");
                res.NextCursor.Should().NotBeNull("продолжение обязано быть достижимо");
                cursor = res.NextCursor;
            }
            else
            {
                res.Complete.Should().BeTrue("последняя страница отдала остаток");
                res.NextCursor.Should().BeNull();
            }
        }

        seen.Should().OnlyHaveUniqueItems("страницы не пересекаются");
        seen.Should().BeEquivalentTo(chats.Select(c => c.Id), "все три чата достижимы");
    }

    // ───── M2: недогнанный корпус не обещает полноту ─────

    [Fact]
    public void Недогнанный_индекс_не_обещает_полноту()
    {
        using var index = NewIndex();
        var chat = Chat("s1", "Чат без маркера");
        Seed(index, chat, "общее слово корпуса");
        // Первичный reconcile не отмечался: hosted-цикл в этом наборе не поднимается.
        var service = NewService(index, NewIndexer(index, ready: false), new SessionCatalog(chat), new VisibleAccess());

        var res = service.Search(UserId, Request("корпуса"));

        res.IndexState.Should().Be("indexing");
        res.IndexState.Should().NotBe("ready");
        res.Complete.Should().BeFalse("корпус не догнан — полноту не обещаем");
        res.Items.Should().HaveCount(1, "частичная выдача при этом отдаётся");
    }

    // ───── M4: postfilter — свежая проверка, а не снимок visible-set ─────

    [Fact]
    public void Postfilter_перепроверяет_доступ_свежим_ResolveSession_а_не_снимком()
    {
        using var index = NewIndex();
        var chat = Chat("s1", "Чат без маркера");
        Seed(index, chat, "общее слово корпуса");
        var access = new RevokingAccess(chat.Id);
        var service = NewService(index, NewIndexer(index, ready: true), new SessionCatalog(chat), access);

        var res = service.Search(UserId, Request("корпуса"));

        // Первый ответ ResolveSession построил visible-set, второй — постфильтр content-hit'а.
        // Доступ «отозван» ровно между ними: снимок ещё содержит чат, свежая проверка — нет.
        // Снять постфильтр (строку access.ResolveSession в цикле) — Items станет 1, тест красный.
        access.SessionChecks.Should().Be(2, "visible-set и постфильтр спрашивают доступ по разу");
        res.Items.Should().BeEmpty("доступ отозван до сериализации — hit не отдаётся");
        res.ContentSearched.Should().BeTrue("content-ветка применилась, hit отсеян постфильтром");
    }

    // ───── стабы ─────

    private sealed class SessionCatalog(params Session[] sessions) : ISessionDirectory
    {
        public Session? GetById(string id) => sessions.FirstOrDefault(s => s.Id == id);
        public IReadOnlyCollection<Session> GetAll() => sessions;
        public string? ResolveOwnerId(Session s) => s.OwnerId;
        public Task<IReadOnlyList<StoredMessage>> GetHistoryAsync(string sessionId) =>
            Task.FromResult<IReadOnlyList<StoredMessage>>([]);
        public bool SetWikiMark(string sessionId, string? mark) => false;
    }

    private sealed class NoProjects : IProjectManager
    {
        public Project? GetById(string id) => null;
        public IReadOnlyCollection<Project> GetByOwner(string userId) => [];
        public IReadOnlyCollection<Project> GetAll() => [];
        public IReadOnlyCollection<Project> GetByRootPath(string rootPath) => [];
    }

    private sealed class EmptySource : IChatSearchSource
    {
        public IReadOnlyList<ChatSearchSessionEntry> ListAll() => [];
        public ChatHistoryStamp? Stamp(string historyKey) => null;
        public IReadOnlyList<StoredMessage> ReadTolerant(string historyKey) => [];
    }

    // Все чаты видны: для сценариев M1/M2 нужна только честная полнота.
    private sealed class VisibleAccess : IProjectAccess
    {
        public RequestScope? Resolve(string? callerUserId, string? projectId, ProjectRight right = ProjectRight.Read) =>
            null;

        public RequestScope? ResolveSession(string? callerUserId, string? sessionId, ProjectRight right = ProjectRight.Read) =>
            string.IsNullOrEmpty(callerUserId) || string.IsNullOrEmpty(sessionId)
                ? null
                : new RequestScope(callerUserId, callerUserId, ProjectRole.Owner);
    }

    // Гонка отзыва: первый вопрос о сессии (visible-set) — доступ есть, дальше (постфильтр) — нет.
    private sealed class RevokingAccess(string sessionId) : IProjectAccess
    {
        private int _sessionChecks;

        public int SessionChecks => Volatile.Read(ref _sessionChecks);

        public RequestScope? Resolve(string? callerUserId, string? projectId, ProjectRight right = ProjectRight.Read) =>
            null;

        public RequestScope? ResolveSession(string? callerUserId, string? sessionId2, ProjectRight right = ProjectRight.Read)
        {
            if (!string.Equals(sessionId2, sessionId, StringComparison.Ordinal)) return null;
            return Interlocked.Increment(ref _sessionChecks) == 1
                ? new RequestScope(callerUserId ?? string.Empty, callerUserId ?? string.Empty, ProjectRole.Owner)
                : null;
        }
    }
}
