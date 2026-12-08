using ClaudeHomeServer.Models;
using ClaudeHomeServer.Protocol;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.Access;
using ClaudeHomeServer.Services.Notes;
using FluentAssertions;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;

namespace ClaudeHomeServer.Tests.Services;

/// <summary>
/// X-1.2 (хвост ревью 0eb3f704): после индекса задач (T2) порядок GetBySourceNote — по id
/// owner-бакета, а не по созданию. NoteTaskSyncService.ListForNote при дубликатах одной строки
/// берёт последний по этому порядку — то есть задачу с максимальным id. Этот тест фиксирует
/// семантику «последний выигрывает» относительно порядка выборки; сам порядок TaskManager
/// зафиксирован тестом GetBySourceNote_ПорядокПоId_НеПоСозданию (TaskManagerReviewTailsTests).
/// Мост подменён заглушкой, отдающей заданный порядок.
/// </summary>
public class NoteTaskSyncListOrderTests : IDisposable
{
    private readonly string _dir;
    private readonly string _userId;
    private readonly NotesService _notes;
    private readonly OrderedBridge _bridge = new();
    private readonly NoteTaskSyncService _sut;

    public NoteTaskSyncListOrderTests()
    {
        _dir = Path.Combine(Path.GetTempPath(), "note_task_order_" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(_dir);
        var config = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
        {
            ["DataPath"] = Path.Combine(_dir, "projects.json"),
        }).Build();
        var users = new UserStore(config, new ClaudeHomeServer.Tests.Helpers.FakeHostEnvironment(), NullLogger<UserStore>.Instance);
        _userId = users.GetFirst()!.Id;
        var projects = new ProjectManager(config, users, new AppSettingsService(config));
        _notes = new NotesService(projects, config, NullLogger<NotesService>.Instance, null,
            new ProjectAccessService(projects, new NoSessions(),
                new SharedProjectsGate(config, new FeatureFlagService(users))));
        _sut = new NoteTaskSyncService(_notes, _bridge, projects, null!, new NoopNotifier(),
            NullLogger<NoteTaskSyncService>.Instance);

        var personal = Path.Combine(_dir, "notes", _userId);
        Directory.CreateDirectory(personal);
        File.WriteAllText(Path.Combine(personal, "Дела.md"), "# Дела\n\n- [ ] Полить цветы\n");
    }

    public void Dispose()
    {
        if (Directory.Exists(_dir)) Directory.Delete(_dir, recursive: true);
    }

    private (string NoteId, int Line) Checkbox()
    {
        var id = _notes.GetSummaries(_userId, "personal", null).Single(n => n.Title == "Дела").Id;
        return (id, _sut.ListForNote(_userId, id).Single().Line);
    }

    private static NoteTaskRef Ref(string id, NoteTaskStatus status, int line) =>
        new(id, "Полить цветы", line, null, status, null, NoteTaskKind.Task, null);

    [Fact]
    public void ListForNote_ДубликатыСтроки_ПоследнийПоПорядкуВыборкиПобеждает()
    {
        var (noteId, line) = Checkbox();

        // Порядок моста — как у прежнего стора (по созданию): «последний» — последний созданный.
        _bridge.Sequence = [Ref("task-z", NoteTaskStatus.Todo, line), Ref("task-a", NoteTaskStatus.Done, line)];
        var oldOrder = _sut.ListForNote(_userId, noteId).Single(d => d.Line == line);
        oldOrder.TaskId.Should().Be("task-a", "выигрывает последний по порядку выборки, а не максимальный id сам по себе");

        // Реальный порядок после T2 — по id бакета: «task-a» раньше «task-z», значит «последний»
        // и показываемый — «task-z». Мутация «первый вместо последнего» (byLine[ln] = t) краснеет.
        _bridge.Sequence = [Ref("task-a", NoteTaskStatus.Todo, line), Ref("task-z", NoteTaskStatus.Done, line)];
        var newOrder = _sut.ListForNote(_userId, noteId).Single(d => d.Line == line);
        newOrder.TaskId.Should().Be("task-z",
            "GetBySourceNote отдаёт по id бакета: «последний» — задача с максимальным id");
        newOrder.TaskStatus.Should().Be("done");
    }

    private sealed class OrderedBridge : INoteTaskBridge
    {
        public IReadOnlyList<NoteTaskRef> Sequence { get; set; } = [];

        public IReadOnlyList<NoteTaskRef> GetBySourceNote(string ownerId, string noteId) => Sequence;

        public NoteTaskRef Create(string? projectId, string ownerId, NoteTaskCreateRequest req) =>
            new("task-1", req.Title, req.SourceNoteLine, req.DueDate, req.Status, req.Recurrence, NoteTaskKind.Task, projectId);

        public NoteTaskRef? Update(string ownerId, string taskId, NoteTaskUpdateRequest req) => null;

        public NoteTaskRef? SpawnNextOccurrence(string ownerId, string completedTaskId) => null;
    }

    private sealed class NoopNotifier : INotesHubNotifier
    {
        public Task BroadcastNotesChangedAsync(string userId, string action, string noteId, string? projectId = null) => Task.CompletedTask;
        public Task BroadcastTaskChangedAsync(string userId, string action, string taskId, string? projectId = null) => Task.CompletedTask;
    }

    private sealed class NoSessions : ISessionDirectory
    {
        public Session? GetById(string id) => null;
        public IReadOnlyCollection<Session> GetAll() => [];
        public string? ResolveOwnerId(Session s) => null;
        public Task<IReadOnlyList<StoredMessage>> GetHistoryAsync(string sessionId) =>
            Task.FromResult<IReadOnlyList<StoredMessage>>([]);
        public bool SetWikiMark(string sessionId, string? mark) => false;
        public bool HasPendingMessage(string sessionId) => false;
    }
}
