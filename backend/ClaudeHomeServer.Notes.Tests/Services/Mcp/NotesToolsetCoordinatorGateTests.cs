using System.Text.Json.Nodes;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Protocol;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.Knowledge;
using ClaudeHomeServer.Services.Llm;
using ClaudeHomeServer.Services.Mcp.Http;
using ClaudeHomeServer.Services.Notes;
using ClaudeHomeServer.Tests.Helpers;
using FluentAssertions;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;
using Xunit;

namespace ClaudeHomeServer.Tests.Services;

/// <summary>
/// Ф4 (гейт координатора фичи, П6 инварианта I3 «координатор фичи не меняет файлы проекта
/// ни одним путём»): координатор фичи не пишет в заметки ПРОЕКТА — личные заметки ему нужны
/// (брифы, конспекты), а --disallowedTools не различает источник заметки, поэтому отказ
/// живёт здесь, на вызове. Состав tools/list от признака НЕ зависит (McpToolsetStabilityTests).
///
/// Проверяются:
/// — отказ notes_create/notes_update/notes_move/notes_delete с источником-проектом (дословно);
/// — R-Ф4: тот же гейт у notes_annotate/notes_reply/notes_set_status (привязка
///   tool:notes-annotations открывала бы обход П6);
/// — personal-источник и чаты без признака/без персоны/без шва — как раньше;
/// — сбой шва при чтении — разрешить (fail-open: основной замок — --disallowedTools);
/// — состав tools/list не меняется от признака координатора.
/// </summary>
public class NotesToolsetCoordinatorGateTests : IDisposable
{
    private const string User = "u1";
    // Источник заметки проекта — id проекта (ResolveRoot NotesService), не ключ секции вики
    private const string Own = "p1";
    private const string ChatId = "s-call";

    // Дословно из NotesToolset.FeatureCoordinatorText — отказ проверяется точным совпадением
    private const string Denied =
        "Координатор фичи не пишет в заметки проекта: оформи это задачей исполнителю " +
        "или запиши в личные заметки (source=\"personal\").";

    private readonly string _dir;
    private readonly IConfiguration _config;
    private readonly FakeProjects _projects = new();
    private readonly NotesService _notes;
    private readonly NotesKnowledgeService _kb;
    private readonly NotesAiService _ai;
    private readonly NoteTaskSyncService _noteTasks;

    public NotesToolsetCoordinatorGateTests()
    {
        _dir = Path.Combine(Path.GetTempPath(), "notes_coord_gate_" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(_dir);
        _config = new ConfigurationBuilder()
            .AddInMemoryCollection(new Dictionary<string, string?> { ["DataPath"] = Path.Combine(_dir, "projects.json") })
            .Build();

        // Проект с notes/-корнем: заметка проекта обязана иметь свой каталог
        var root = Path.Combine(_dir, "projects", "p1");
        Directory.CreateDirectory(Path.Combine(root, "notes"));
        _projects.Items["p1"] = new Project { Id = "p1", OwnerId = User, Name = "Проект p1", RootPath = root };

        var users = new UserStore(_config, new FakeHostEnvironment(), NullLogger<UserStore>.Instance);
        _notes = new NotesService(_projects, _config, NullLogger<NotesService>.Instance, flags: new WikiFlagOn());
        _kb = new NotesKnowledgeService(new NoopKnowledgeIndex(), _notes, users, _config,
            NullLogger<NotesKnowledgeService>.Instance);
        _ai = new NotesAiService(_notes, _config, new NoopCheapRunner());
        _noteTasks = new NoteTaskSyncService(_notes, new NoopNoteTaskBridge(), _projects, _kb,
            new NotesNoopHubNotifier(), NullLogger<NoteTaskSyncService>.Instance);
    }

    public void Dispose()
    {
        if (Directory.Exists(_dir)) Directory.Delete(_dir, recursive: true);
    }

    // ── обвязка вызова ──

    private (NotesToolset Toolset, McpToolCallContext Ctx) McpEnv(IFeatureChatLinks? featureLinks,
        bool persona = true, string? projectId = Own)
    {
        var session = new Session { Id = ChatId, OwnerId = User, ProjectId = projectId, Name = "Чат вызова",
            PersonaId = persona ? "p-coord" : null };
        var personas = new FakePersonas();
        if (persona)
            personas.Items["p-coord"] = new Persona { Id = "p-coord", OwnerId = User, Name = "Координатор" };
        var toolset = new NotesToolset(personas, new SelectiveBindings(), new OwnSession(session),
            new NotesNoopHubNotifier(), new NotesWideTurnFrame(), new NotesNoActorDenials(),
            _notes, _kb, _ai, _noteTasks, _config,
            featureLinks: featureLinks);
        return (toolset, new McpToolCallContext(User, ChatId, ChatId));
    }

    private static McpToolCallResult Call(NotesToolset toolset, McpToolCallContext ctx, string tool, JsonObject args) =>
        toolset.CallAsync(tool, args, ctx, CancellationToken.None).GetAwaiter().GetResult();

    private static JsonObject Args(params (string Key, string Value)[] pairs)
    {
        var obj = new JsonObject();
        foreach (var (k, v) in pairs) obj[k] = v;
        return obj;
    }

    /// <summary>Отказ проверяется дословно (Be, а не Contain) — по образцу NotesToolsetWikiTests.</summary>
    private static void AssertDenied(McpToolCallResult res, string because)
    {
        res.IsError.Should().BeTrue($"отказ обязан быть отказом: {res.Text}");
        res.Text.Should().Be(because, $"причина отказа: {res.Text}");
    }

    private string CreateNote(string source, string title = "Заметка") =>
        _notes.Create(User, new CreateNoteRequest(Title: title, Content: "содержимое", Source: source)).Id;

    // ── П6: запись в источник-проект — отказ ──

    [Fact]
    public void КоординаторФичи_СозданиеВПроект_Отказ()
    {
        // Без аргумента source источник — проект чата (defaultSource = projectId)
        var (toolset, ctx) = McpEnv(new FakeFeatureLinks(coordinator: true));

        AssertDenied(Call(toolset, ctx, "notes_create", Args(("title", "Заметка"))), Denied);
        AssertDenied(Call(toolset, ctx, "notes_create", Args(("title", "Заметка"), ("source", Own))), Denied);
        // Файл в notes/ проекта не создан: отказ обязан быть отказом ДО записи
        Directory.GetFiles(Path.Combine(_dir, "projects", "p1", "notes")).Should().BeEmpty(
            "отказ не должен оставлять файл в проекте");
    }

    [Fact]
    public void КоординаторФичи_ОбновлениеИУдалениеЗаметкиПроекта_Отказ()
    {
        var id = CreateNote(Own);
        var (toolset, ctx) = McpEnv(new FakeFeatureLinks(coordinator: true));

        AssertDenied(Call(toolset, ctx, "notes_update", Args(("id", id), ("title", "Новое"))), Denied);
        AssertDenied(Call(toolset, ctx, "notes_delete", Args(("id", id))), Denied);
        // Заметка на месте: ни обновление, ни удаление не прошли
        _notes.GetDetail(User, id).Should().NotBeNull("отказ обязан быть отказом ДО записи");
    }

    [Fact]
    public void КоординаторФичи_ПереносЗаметки_ОтказСторонИсточникаИПриёмника()
    {
        var personal = CreateNote("personal");
        var project = CreateNote(Own);
        var (toolset, ctx) = McpEnv(new FakeFeatureLinks(coordinator: true));

        // Личная → проект: запись в проект
        AssertDenied(Call(toolset, ctx, "notes_move", Args(("id", personal), ("targetSource", Own))), Denied);
        // Проект → личное: перенос заметки проекта — тоже мутация проекта
        AssertDenied(Call(toolset, ctx, "notes_move", Args(("id", project), ("targetSource", "personal"))), Denied);
    }

    // ── R-Ф4: модуль комментариев — тот же гейт (annotate/reply/set_status) ──

    private const string DocContent = "Первый абзац.\nВторой абзац.\n";
    private const string Anchor = "Второй абзац.";

    private void WriteProjectDoc(string relPath, string content)
    {
        var full = Path.Combine(_dir, "projects", "p1", relPath);
        Directory.CreateDirectory(Path.GetDirectoryName(full)!);
        File.WriteAllText(full, content);
    }

    private void WritePersonalDoc(string name, string content)
    {
        var vault = Path.Combine(_dir, "notes", User);
        Directory.CreateDirectory(vault);
        File.WriteAllText(Path.Combine(vault, name), content);
    }

    private string AnnotateProjectDoc() => _notes.Annotate(User, new AnnotateRequest(
        new AnnotateDocRef(Own, "docs/doc.md"),
        new AnnotateSelection(0, Anchor.Length, Anchor),
        Comment: "Комментарий", Tags: [])).Id;

    [Fact]
    public void КоординаторФичи_АннотацияВПроект_Отказ()
    {
        WriteProjectDoc("docs/doc.md", DocContent);
        var (toolset, ctx) = McpEnv(new FakeFeatureLinks(coordinator: true));

        // Без scope источник — проект чата (формула обработчика: scope ?? projectId ?? personal)
        AssertDenied(Call(toolset, ctx, "notes_annotate", Args(
            ("path", "docs/doc.md"), ("anchorText", Anchor), ("comment", "Комментарий"))), Denied);
        // Явный scope-проект — тот же отказ
        AssertDenied(Call(toolset, ctx, "notes_annotate", Args(
            ("path", "docs/doc.md"), ("anchorText", Anchor), ("comment", "Комментарий"), ("scope", Own))), Denied);
        // Файлов комментариев в notes/ проекта нет: отказ обязан быть отказом ДО записи
        Directory.GetFiles(Path.Combine(_dir, "projects", "p1", "notes"), "*", SearchOption.AllDirectories)
            .Should().BeEmpty("отказ не должен оставлять комментарий в проекте");
    }

    [Fact]
    public void КоординаторФичи_ОтветИСтатусКомментарияПроекта_Отказ()
    {
        WriteProjectDoc("docs/doc.md", DocContent);
        var commentId = AnnotateProjectDoc();
        var (toolset, ctx) = McpEnv(new FakeFeatureLinks(coordinator: true));

        AssertDenied(Call(toolset, ctx, "notes_reply", Args(("id", commentId), ("comment", "Ответ"))), Denied);
        AssertDenied(Call(toolset, ctx, "notes_set_status", Args(("id", commentId), ("status", "resolved"))), Denied);
        // Статус не изменён и файл ответа не создан: отказ обязан быть отказом ДО записи
        _notes.GetDetail(User, commentId)!.Annotation!.Status.Should().Be("open",
            "отказ не должен менять статус комментария проекта");
    }

    // ── личное и отсутствие признака — как раньше ──

    [Fact]
    public void КоординаторФичи_ЛичныеЗаметки_КакОбычно()
    {
        var (toolset, ctx) = McpEnv(new FakeFeatureLinks(coordinator: true));

        var created = Call(toolset, ctx, "notes_create", Args(("title", "Бриф"), ("source", "personal")));
        created.IsError.Should().BeFalse($"личные заметки координатору нужны: {created.Text}");

        var id = CreateNote("personal");
        var updated = Call(toolset, ctx, "notes_update", Args(("id", id), ("title", "Бриф 2")));
        updated.IsError.Should().BeFalse($"правка личной заметки разрешена: {updated.Text}");
    }

    [Fact]
    public void КоординаторФичи_ЛичныеКомментарии_КакОбычно()
    {
        // R-Ф4: гейт различает источник — личные комментарии координатору нужны (разбор, ответы)
        WritePersonalDoc("личный-док.md", DocContent);
        var commentId = _notes.Annotate(User, new AnnotateRequest(
            new AnnotateDocRef("personal", "личный-док.md"),
            new AnnotateSelection(0, Anchor.Length, Anchor),
            Comment: "Комментарий", Tags: [])).Id;
        var (toolset, ctx) = McpEnv(new FakeFeatureLinks(coordinator: true));

        var annotated = Call(toolset, ctx, "notes_annotate", Args(
            ("path", "личный-док.md"), ("anchorText", Anchor), ("comment", "Комментарий 2"), ("scope", "personal")));
        annotated.IsError.Should().BeFalse($"личные комментарии координатору нужны: {annotated.Text}");

        var replied = Call(toolset, ctx, "notes_reply", Args(("id", commentId), ("comment", "Ответ")));
        replied.IsError.Should().BeFalse($"ответ на личный комментарий разрешён: {replied.Text}");

        var status = Call(toolset, ctx, "notes_set_status", Args(("id", commentId), ("status", "resolved")));
        status.IsError.Should().BeFalse($"статус личного комментария разрешён: {status.Text}");
    }

    [Fact]
    public void НеКоординатор_ПишетВПроектКакОбычно()
    {
        var (toolset, ctx) = McpEnv(new FakeFeatureLinks(coordinator: false));

        var res = Call(toolset, ctx, "notes_create", Args(("title", "Заметка проекта")));
        res.IsError.Should().BeFalse($"без признака координатора гейт не действует: {res.Text}");
    }

    [Fact]
    public void КоординаторФичи_БезПерсоны_ПроверокНет()
    {
        // Как у Ф3: ключевой чат без персоны фичу ведёт человек, а не координатор
        var (toolset, ctx) = McpEnv(new FakeFeatureLinks(coordinator: true), persona: false);

        var res = Call(toolset, ctx, "notes_create", Args(("title", "Заметка проекта")));
        res.IsError.Should().BeFalse($"без персоны гейт не действует: {res.Text}");
    }

    [Fact]
    public void КоординаторФичи_БезШва_ПроверокНет()
    {
        // Подсистема задач выключена — шва нет, проверки нет (правило отключаемости подсистем)
        var (toolset, ctx) = McpEnv(featureLinks: null);

        var res = Call(toolset, ctx, "notes_create", Args(("title", "Заметка проекта")));
        res.IsError.Should().BeFalse($"без шва гейт не действует: {res.Text}");
    }

    [Fact]
    public void КоординаторФичи_БросающийШов_Разрешено()
    {
        // Сбой шва при чтении — fail-open: основной замок — запрет MCP-записи в
        // --disallowedTools (FeatureCoordinatorExtraDisallowed), заметки — второй рубеж
        var (toolset, ctx) = McpEnv(new ThrowingFeatureLinks());

        var res = Call(toolset, ctx, "notes_create", Args(("title", "Заметка проекта")));
        res.IsError.Should().BeFalse($"сбой шва не должен ронять вызов: {res.Text}");
    }

    // ── состав tools/list не зависит от признака ──

    [Fact]
    public void СоставТулсета_НеЗависитОтПризнакаКоординатора()
    {
        var (coord, ctx) = McpEnv(new FakeFeatureLinks(coordinator: true));
        var (plain, _) = McpEnv(new FakeFeatureLinks(coordinator: false));

        coord.ToolsFor(ctx).Select(t => t.Name).Should()
            .BeEquivalentTo(plain.ToolsFor(ctx).Select(t => t.Name),
                "отказ только на вызове: состав tools/list не меняется (McpToolsetStabilityTests)");
    }

    // ── фейки ──

    private sealed class FakeFeatureLinks(bool coordinator) : IFeatureChatLinks
    {
        public bool IsBoundToFeature(string ownerId, string chatId) => false;
        public string? KeyFeatureIdOf(string ownerId, string chatId) => null;
        public bool IsFeatureCoordinatorChat(string ownerId, string chatId) => coordinator;
    }

    private sealed class ThrowingFeatureLinks : IFeatureChatLinks
    {
        public bool IsBoundToFeature(string ownerId, string chatId) =>
            throw new InvalidOperationException("шов задач бросил");
        public string? KeyFeatureIdOf(string ownerId, string chatId) =>
            throw new InvalidOperationException("шов задач бросил");
        public bool IsFeatureCoordinatorChat(string ownerId, string chatId) =>
            throw new InvalidOperationException("шов задач бросил");
    }

    private sealed class OwnSession(Session session) : IMcpSessionAccessor
    {
        public Session? GetOwned(string sessionId, string ownerId) =>
            sessionId == session.Id && ownerId == session.OwnerId ? session : null;
    }

    private sealed class NoopKnowledgeIndex : IKnowledgeIndex
    {
        // Dify не настроен — как в бою: все методы бросают, потребители гейтятся Available
        public bool IsConfigured => false;
        public Task<string> CreateDatasetAsync(string name, string permission = "only_me",
            string? description = null, string? indexingTechnique = null) => No<string>();
        public Task DeleteDocumentAsync(string datasetId, string documentId) => No();
        public Task DeleteDatasetAsync(string datasetId) => No();
        public Task RenameDatasetAsync(string datasetId, string newName) => No();
        public Task<DifyDocumentInfo> IndexFileByTextAsync(string datasetId, string fileName,
            string content, List<string>? tags = null,
            IReadOnlyDictionary<string, string>? metadata = null) => No<DifyDocumentInfo>();
        public Task<IReadOnlyList<DifyRetrieveChunk>> RetrieveAsync(string datasetId, string query,
            int topK = 8, IReadOnlyList<KnowledgeMetadataFilter>? filters = null, string logic = "and") =>
            No<IReadOnlyList<DifyRetrieveChunk>>();
        private static Exception Error() => new InvalidOperationException("Dify не настроен");
        private static Task No() => Task.FromException(Error());
        private static Task<T> No<T>() => Task.FromException<T>(Error());
    }

    private sealed class NoopCheapRunner : ICheapTextRunner
    {
        // ИИ-действия в этих тестах не зовутся; если что-то позвал — пусть будет видно
        public bool UsesLocal(string actionKey) => false;
        public bool HasFreeRoute(string actionKey) => false;
        public bool HasRoute(string actionKey) => false;
        public string DescribeRoute(string actionKey, string? fallbackModel) => "none";
        public Task<string> RunAsync(string actionKey, string prompt, string? fallbackModel = null,
            string? ownerId = null, object? jsonFormat = null, CancellationToken ct = default) =>
            Throw<string>(actionKey);
        public Task<string?> RunLocalOrChosenAsync(string actionKey, string prompt, string? ownerId = null,
            object? jsonFormat = null, CancellationToken ct = default) => Throw<string?>(actionKey);
        public Task<OneShotResult> RunDetailedAsync(string actionKey, string prompt,
            string? fallbackModel = null, string? ownerId = null, TimeSpan? timeout = null,
            int? maxTokens = null, object? jsonFormat = null, CancellationToken ct = default) =>
            Throw<OneShotResult>(actionKey);
        private static Task<T> Throw<T>(string actionKey) =>
            Task.FromException<T>(new InvalidOperationException(
                $"ИИ-действие {actionKey} не должно вызываться в этом тесте"));
    }

    private sealed class NoopNoteTaskBridge : INoteTaskBridge
    {
        public IReadOnlyList<NoteTaskRef> GetBySourceNote(string ownerId, string noteId) => [];
        public NoteTaskRef Create(string? projectId, string ownerId, NoteTaskCreateRequest req) =>
            throw new InvalidOperationException("создание задачи в этом тесте не ожидается");
        public NoteTaskRef? Update(string ownerId, string taskId, NoteTaskUpdateRequest req) => null;
        public NoteTaskRef? SpawnNextOccurrence(string ownerId, string completedTaskId) => null;
    }
}