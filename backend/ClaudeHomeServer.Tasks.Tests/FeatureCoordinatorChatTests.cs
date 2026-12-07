using ClaudeHomeServer.Models;
using ClaudeHomeServer.Protocol;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.Tasks;
using FluentAssertions;
using Microsoft.Extensions.Configuration;

namespace ClaudeHomeServer.Tasks.Tests;

// Ф3 (гейт координатора фичи): шов IFeatureChatLinks.IsFeatureCoordinatorChat —
// «чат есть ключевой чат фичи» (первое живое звено цепочки FeatureKeyChain хотя бы
// одного открытого эпика владельца). Правило то же, что у докладов
// (TaskExecutionService.ResolveFeatureKeyChat), а не KeyChatOf для имени (Б1):
// гейту не нужна однозначность чата, ему достаточно «эту цепочку ведёт этот чат».
public class FeatureCoordinatorChatTests : IDisposable
{
    private const string Owner = "owner-1";
    private const string Other = "owner-2";

    private readonly string _tempDir =
        Path.Combine(Path.GetTempPath(), "ccs-feature-links-" + Guid.NewGuid().ToString("N"));
    private readonly FakeSessions _sessions = new();

    public FeatureCoordinatorChatTests() => Directory.CreateDirectory(_tempDir);

    public void Dispose()
    {
        try { Directory.Delete(_tempDir, recursive: true); } catch { /* уже удалена */ }
    }

    private TaskManager NewTasks() => new(new ConfigurationBuilder()
        .AddInMemoryCollection(new Dictionary<string, string?>
        {
            ["DataPath"] = Path.Combine(_tempDir, "projects.json"),
        }).Build());

    private TaskItem Epic(TaskManager tasks, string owner, string? sourceChat,
        TaskItemStatus status = TaskItemStatus.Todo) =>
        tasks.Create(null, owner, new CreateTaskRequest(
            "Эпик", Role: TaskRoles.Feature, Status: status, SourceSessionId: sourceChat));

    private FeatureChatLinks Links(TaskManager tasks) => new(_sessions, tasks);

    [Fact]
    public void КлючевойЧатОткрытогоЭпика_True()
    {
        var tasks = NewTasks();
        _sessions.Add("chat-a", Owner);
        Epic(tasks, Owner, "chat-a");

        Links(tasks).IsFeatureCoordinatorChat(Owner, "chat-a").Should().BeTrue();
    }

    [Fact]
    public void ЧатВнеЦепочки_False()
    {
        var tasks = NewTasks();
        _sessions.Add("chat-a", Owner);
        _sessions.Add("chat-b", Owner);
        Epic(tasks, Owner, "chat-a");

        Links(tasks).IsFeatureCoordinatorChat(Owner, "chat-b").Should().BeFalse();
    }

    [Fact]
    public void ЭпикЗакрыт_False()
    {
        var tasks = NewTasks();
        _sessions.Add("chat-a", Owner);
        Epic(tasks, Owner, "chat-a", TaskItemStatus.Done);

        Links(tasks).IsFeatureCoordinatorChat(Owner, "chat-a").Should().BeFalse(
            "закрытая фича не ведёт координатора — гейт снят");
    }

    [Fact]
    public void МёртвоеЗвеноЦепочки_False()
    {
        var tasks = NewTasks();
        // chat-a в справочнике нет: звено мёртвое, цепочка пустая
        Epic(tasks, Owner, "chat-a");

        Links(tasks).IsFeatureCoordinatorChat(Owner, "chat-a").Should().BeFalse();
    }

    [Fact]
    public void ЧужаяСессия_False()
    {
        var tasks = NewTasks();
        _sessions.Add("chat-a", Other);
        Epic(tasks, Owner, "chat-a");

        Links(tasks).IsFeatureCoordinatorChat(Owner, "chat-a").Should().BeFalse(
            "звено не принадлежит владельцу — пропускается как мёртвое");
    }

    [Fact]
    public void ЭпикДругогоВладельца_False()
    {
        var tasks = NewTasks();
        _sessions.Add("chat-a", Other);
        Epic(tasks, Other, "chat-a");

        Links(tasks).IsFeatureCoordinatorChat(Owner, "chat-a").Should().BeFalse(
            "эпики чужого владельца в выборке владельца нет");
    }

    [Fact]
    public void БезЗадач_False()
    {
        var tasks = NewTasks();
        _sessions.Add("chat-a", Owner);

        Links(tasks).IsFeatureCoordinatorChat(Owner, "chat-a").Should().BeFalse();
    }

    // Исполнитель шага (чат, к которому привязана step-задача) гейтом НЕ покрыт: исполнители
    // пишут код легально, запрет действует только на чат, ведущий цепочку (запускающий шаги).
    [Fact]
    public void ИсполнительШага_False()
    {
        var tasks = NewTasks();
        _sessions.Add("chat-a", Owner);
        _sessions.Add("chat-exec", Owner);
        var epic = Epic(tasks, Owner, "chat-a");
        tasks.Create(null, Owner, new CreateTaskRequest(
            "Шаг", Role: TaskRoles.Step, FeatureId: epic.Id, LinkedSessionId: "chat-exec"));

        Links(tasks).IsFeatureCoordinatorChat(Owner, "chat-exec").Should().BeFalse(
            "исполнитель шага не ключевой чат фичи");
        // Сам ключевой чат при этом остаётся координатором
        Links(tasks).IsFeatureCoordinatorChat(Owner, "chat-a").Should().BeTrue();
    }

    // Ф3: заглушка шва при выключенной подсистеме задач (NoFeatureChatLinks) — гейт не действует.
    [Fact]
    public void ЗаглушкаБезПодсистемыЗадач_False()
    {
        var stub = new NoFeatureChatLinks();

        stub.IsFeatureCoordinatorChat(Owner, "chat-a").Should().BeFalse();
    }

    private sealed class FakeSessions : ISessionDirectory
    {
        private readonly Dictionary<string, Session> _byId = new(StringComparer.Ordinal);

        public void Add(string id, string ownerId) => _byId[id] = new Session { Id = id, OwnerId = ownerId };

        public Session? GetById(string id) => _byId.GetValueOrDefault(id);

        public IReadOnlyCollection<Session> GetAll() => _byId.Values.ToList();

        public string? ResolveOwnerId(Session s) => s.OwnerId;

        public Task<IReadOnlyList<StoredMessage>> GetHistoryAsync(string sessionId) =>
            Task.FromResult<IReadOnlyList<StoredMessage>>([]);

        public bool SetWikiMark(string sessionId, string? mark) => false;
        public bool HasPendingMessage(string sessionId) => false;
    }
}