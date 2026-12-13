using ClaudeHomeServer.Core.Telemetry;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Protocol;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.Composition;
using ClaudeHomeServer.Services.Knowledge;
using ClaudeHomeServer.Services.Llm;
using ClaudeHomeServer.Services.Memory;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;
using Moq;

namespace ClaudeHomeServer.Tests.Services.Memory;

// B5 (фича «Запрещённые провайдеры в локальных проектах»): ResolveAsync зовёт раннер
// с признаком localProject — по нему CheapTextRunner пропускает шаг запрещённого
// провайдера в цепочке. Фейк реализует 7-арговый RunAsync сам: дефолтное делегирование
// интерфейса ушло бы в 6-арговый без признака, и флаг потерялся бы по дороге.
// Ответы маршрутизируются по действию: извлечение памяти (persona-memory-autolearn) →
// валидный items-JSON, резолвер записи (memory-write-resolve) → ADD.
internal sealed class CapturingRunner : ICheapTextRunner
{
    // Валидный ответ извлечения (формат {items, focus}): один semantic-факт —
    // RememberWithResolutionAsync пойдёт по резолверному пути.
    public const string ExtractResponse =
        """{"items":[{"type":"semantic","text":"новый факт","salience":0.7}],"focus":null}""";

    public sealed record Call(string ActionKey, bool LocalProject);

    public List<Call> Calls { get; } = [];

    // Сигнал резолверного вызова: продолжение теста не должно выполняться на треде сервиса
    public readonly TaskCompletionSource ResolveDone =
        new(TaskCreationOptions.RunContinuationsAsynchronously);

    public bool UsesLocal(string actionKey) => false;
    public bool HasFreeRoute(string actionKey) => true;
    public bool HasRoute(string actionKey) => true;
    public string DescribeRoute(string actionKey, string? fallbackModel) => "fake";

    public Task<string> RunAsync(string actionKey, string prompt, string? fallbackModel = null,
        string? ownerId = null, object? jsonFormat = null, CancellationToken ct = default) =>
        RunAsync(actionKey, prompt, fallbackModel, ownerId, jsonFormat, false, ct);

    public Task<string> RunAsync(string actionKey, string prompt, string? fallbackModel, string? ownerId,
        object? jsonFormat, bool localProject, CancellationToken ct)
    {
        Calls.Add(new Call(actionKey, localProject));
        var isResolve = actionKey == LocalActionCatalog.MemoryWriteResolve;
        if (isResolve) ResolveDone.TrySetResult();
        return Task.FromResult(isResolve ? "{\"op\":\"ADD\"}" : ExtractResponse);
    }

    public Task<string?> RunLocalOrChosenAsync(string actionKey, string prompt, string? ownerId = null,
        object? jsonFormat = null, CancellationToken ct = default) => Task.FromResult<string?>(null);

    // Не зовётся в этих тестах — реализован, чтобы класс компилировался: абстрактный член интерфейса.
    public Task<OneShotResult> RunDetailedAsync(string actionKey, string prompt,
        string? fallbackModel, string? ownerId, TimeSpan? timeout, int? maxTokens,
        object? jsonFormat, CancellationToken ct) => Task.FromResult<OneShotResult>(null!);
}

public class MemoryWriteResolverLocalProjectTests
{
    private const string NewFact = "новый факт";
    private const string CandidateText = "соседний факт";

    private static IReadOnlyList<MemoryWriteCandidate> Candidates() =>
    [
        new MemoryWriteCandidate("c1", CandidateText),
    ];

    private static (MemoryWriteResolver Resolver, CapturingRunner Runner) Stand()
    {
        var runner = new CapturingRunner();
        var resolver = new MemoryWriteResolver(runner, new ConfigurationBuilder().Build(),
            NullLogger<MemoryWriteResolver>.Instance);
        return (resolver, runner);
    }

    // Тексты с общим словом «факт»: keyword-пре-фильтр (порог 0.15) обязан пропустить
    // вызов к модели — иначе тест проверял бы путь до пре-фильтра, а не до раннера.
    [Fact]
    public async Task ResolveAsync_ЛокальныйПроект_ПризнакДоезжаетДоРаннера()
    {
        var (resolver, runner) = Stand();

        var decision = await resolver.ResolveAsync("u1", NewFact, "semantic", Candidates(),
            localProject: true);

        decision.Op.Should().Be(MemoryWriteOp.Add);
        runner.Calls.Should().ContainSingle().Which.LocalProject.Should().BeTrue();
    }

    // Путь без признака (вызывающий не передал — персональная/сферная память): как до фичи.
    [Fact]
    public async Task ResolveAsync_БезПризнака_ПоведениеКакПрежде()
    {
        var (resolver, runner) = Stand();

        await resolver.ResolveAsync("u1", NewFact, "semantic", Candidates());

        runner.Calls.Should().ContainSingle().Which.LocalProject.Should().BeFalse();
    }
}

// B5 (фича «Запрещённые провайдеры в локальных проектах»): признак localProject через
// полный путь «автообучение → RememberWithResolutionAsync → LLM-резолвер → раннер».
// Субъект проверки — сам тип персоны: у проектной персоны на ЛОКАЛЬНОМ проекте (DeviceId
// задан) признак доезжает до раннера, у глобальной — false (поведение как до фичи).
//
// Резолверный вызов (memory-write-resolve) происходит только при живом пайплайне: датасет
// есть, retrieve вернул запись того же типа в зоне конфликта [0.6, 0.85), keyword-пре-фильтр
// (общее слово «факт») пропустил вызов к модели. Без этого цепочка до резолвера не доходит —
// нули/одиночки в Calls не тривиальны.
public sealed class PersonaMemoryLocalProjectTests : IDisposable
{
    private const string Owner = "owner-1";
    private const string ProjectId = "p-local";
    private const string PersonaId = "persona-1";

    private static readonly ResultMessage Result = new("success", 100, 1, null, null);
    private static readonly TimeSpan Wait = TimeSpan.FromSeconds(5);

    private readonly string _dir = Path.Combine(Path.GetTempPath(),
        "persona-memory-local-" + Guid.NewGuid().ToString("N"));
    private readonly FakeKnowledge _knowledge = new();
    private readonly CapturingRunner _runner = new();
    private readonly CapturingObserver _observer = new();
    private readonly StubSessions _sessions = new();

    public void Dispose()
    {
        try { Directory.Delete(_dir, recursive: true); } catch (IOException) { /* чужой держатель */ }
    }

    // Локальная проектная персона: чат локального (DeviceId) проекта. Признак вычислен
    // автообучением (IsPersonaProjectLocal), едет через RememberWithResolutionAsync в
    // резолвер и в раннер — шаг запрещённого провайдера в цепочке пропускается. Сигнал —
    // событие журнала MemoryLearned: сервис отдаёт его только после УСПЕШНОЙ записи памяти
    // (PersonaMemoryAutolearnService:186-193), значит резолверный вызов и ADD уже случились.
    [Fact]
    public async Task Автообучение_ЛокальнаяПроектнаяПерсона_ПризнакДоезжаетДоРаннера()
    {
        var events = new SignalledEventLog();
        var (memory, autolearn) = BuildStack(MakePersona(local: true), events, projectIsLocal: true);
        try
        {
            await autolearn.StartAsync(CancellationToken.None);

            // Пред-посев кандидата зоны конфликта: датасет + запись semantic (тот же тип,
            // что у извлечённого факта) + синк записи в датасет (Docs[entryId] → doc-факт-{id})
            await memory.SyncAsync(Owner, PersonaId);
            var seed = memory.Remember(Owner, PersonaId, PersonaMemoryType.Semantic,
                "соседний факт", null, null);
            await memory.SyncAsync(Owner, PersonaId);
            _knowledge.EntryId = seed!.Id;

            var session = new Session { Id = "s-local", ProjectId = ProjectId, PersonaId = PersonaId };
            _sessions.History =
            [
                new StoredUserMessage(new string('а', 450)),
                new StoredTextMessage(new string('б', 300)),
            ];

            await _observer.Handler(session, Result);

            await events.MemoryLearned.Task.WaitAsync(Wait);

            _runner.Calls.Should().HaveCount(2);
            _runner.Calls[0].ActionKey.Should().Be(LocalActionCatalog.PersonaMemoryAutolearn);
            _runner.Calls[0].LocalProject.Should().BeTrue(
                "реплики чата локального проекта не должны уходить на запрещённого провайдера");
            _runner.Calls[1].ActionKey.Should().Be(LocalActionCatalog.MemoryWriteResolve);
            _runner.Calls[1].LocalProject.Should().BeTrue(
                "факты, извлечённые из чата локального проекта, тоже под запретом");

            // non-triviality: резолвер вернул ADD, запись добавлена в память
            memory.List(Owner, PersonaId, null)
                .Should().Contain(e => e.Text == "новый факт");
        }
        finally
        {
            memory.Dispose();
        }
    }

    // Глобальная персона (вне проектов): признак false — путь как до фичи. Сессия без
    // ProjectId: глобальная персона не может быть собеседником общего проектного чата,
    // её чаты живут вне проектов. Контроль симметрии: не красная только при честном
    // вычислении признака у источника, «всегда true» здесь красит.
    [Fact]
    public async Task Автообучение_ГлобальнаяПерсона_ПризнакFalse()
    {
        var (memory, autolearn) = BuildStack(MakePersona(local: false), null, projectIsLocal: false);
        try
        {
            await autolearn.StartAsync(CancellationToken.None);

            await memory.SyncAsync(Owner, PersonaId);
            var seed = memory.Remember(Owner, PersonaId, PersonaMemoryType.Semantic,
                "соседний факт", null, null);
            await memory.SyncAsync(Owner, PersonaId);
            _knowledge.EntryId = seed!.Id;

            var session = new Session { Id = "s-global", PersonaId = PersonaId };
            _sessions.History =
            [
                new StoredUserMessage(new string('а', 450)),
                new StoredTextMessage(new string('б', 300)),
            ];

            await _observer.Handler(session, Result);

            // Для глобальной персоны MemoryLearned не отдаётся — сигнал резолверного вызова
            await _runner.ResolveDone.Task.WaitAsync(Wait);

            _runner.Calls.Should().HaveCount(2);
            _runner.Calls[1].ActionKey.Should().Be(LocalActionCatalog.MemoryWriteResolve);
            _runner.Calls[1].LocalProject.Should().BeFalse(
                "глобальная память per-owner: проектного скоупа у записи нет");
        }
        finally
        {
            memory.Dispose();
        }
    }

    private static Persona MakePersona(bool local) => new()
    {
        Id = PersonaId, OwnerId = Owner, Name = "Тест",
        Scope = local ? PersonaScope.Project : PersonaScope.Global,
        ProjectId = local ? ProjectId : null,
    };

    private (PersonaMemoryService Memory, PersonaMemoryAutolearnService Autolearn) BuildStack(
        Persona persona, IProjectEventLogService? events, bool projectIsLocal)
    {
        Directory.CreateDirectory(_dir);
        var config = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
        {
            ["DataPath"] = Path.Combine(_dir, "projects.json"),
        }).Build();

        var lookup = new Mock<IPersonaLookup>();
        lookup.Setup(l => l.GetByIdInternal(PersonaId)).Returns(persona);
        var resolver = new Mock<IPersonaResolver>();
        resolver.Setup(r => r.Get(PersonaId, Owner)).Returns(persona);

        // Локальный проект — DeviceId задан: ровно его проверяет ProjectCapabilities.IsDeviceBound.
        // Для глобальной персоны OwnProjectId вернёт null и GetById не зовётся вовсе.
        var projects = new Mock<IProjectManager>();
        if (projectIsLocal)
            projects.Setup(p => p.GetById(ProjectId))
                .Returns(new Project { Id = ProjectId, Name = "Локальный", DeviceId = "dev-1" });

        var memory = new PersonaMemoryService(
            _knowledge, resolver.Object, lookup.Object,
            new Mock<IPersonaDirectory>().Object, new Mock<IPersonaEvents>().Object,
            new Mock<IDifyMetrics>().Object, new Mock<IUserStore>().Object, config,
            NullLogger<PersonaMemoryService>.Instance,
            teamMemory: null,
            resolver: new MemoryWriteResolver(_runner, config,
                NullLogger<MemoryWriteResolver>.Instance));

        var consolidation = new PersonaMemoryConsolidationService(
            memory, resolver.Object, lookup.Object, _runner, config,
            NullLogger<PersonaMemoryConsolidationService>.Instance);

        var autolearn = new PersonaMemoryAutolearnService(
            _sessions, _observer, lookup.Object, memory, consolidation, _runner, config,
            NullLogger<PersonaMemoryAutolearnService>.Instance, events, projects.Object);

        return (memory, autolearn);
    }
}

// --- Стабы (файловый уровень, общие для PersonaMemoryLocalProjectTests) ---

// Пустой проектный журнал: в стеке autolearn нужен, чтобы проектная персона могла
// отдать MemoryLearned — на нём стоит сигнал положительного теста.
internal sealed class SignalledEventLog : IProjectEventLogService
{
    public readonly TaskCompletionSource MemoryLearned =
        new(TaskCreationOptions.RunContinuationsAsynchronously);

    public ProjectEvent? Append(string projectId, string ownerId, string type, string actor,
        string summary, string? entityRef = null, string? actorUserId = null)
    {
        if (type == ProjectEventTypes.MemoryLearned) MemoryLearned.TrySetResult();
        return null;
    }
}

// Наблюдатель хода: Attach сохраняет хендлер — триггер теста Handler(session, Result)
internal sealed class CapturingObserver : ISessionMessageObserver
{
    public Func<Session, ServerMessage, Task> Handler = (_, _) => Task.CompletedTask;
    public void Attach(Func<Session, ServerMessage, Task> handler) => Handler = handler;
    public void Detach(Func<Session, ServerMessage, Task> handler) { }
}

// История сессии по требованию теста (гейт содержательности 400 пройден: 450 + 300)
internal sealed class StubSessions : ISessionDirectory
{
    public IReadOnlyList<StoredMessage> History = [];
    public Session? GetById(string id) => null;
    public IReadOnlyCollection<Session> GetAll() => [];
    public string? ResolveOwnerId(Session s) => "owner-1";
    public Task<IReadOnlyList<StoredMessage>> GetHistoryAsync(string sessionId) =>
        Task.FromResult(History);
    public bool SetWikiMark(string sessionId, string? mark) => false;
    public bool HasPendingMessage(string sessionId) => false;
}

// Dify-дублёр: датасет создаётся, индексация строит doc-факт-{entryId} (DocName —
// "{TypeLabel}-{entryId}" у MemoryDify), retrieve отдаёт чанк кандидата с Score 0.7 —
// зона конфликта [0.6, 0.85), не дубль
internal sealed class FakeKnowledge : IKnowledgeIndex
{
    // entryId записи-кандидата: задан — retrieve вернёт чанк, null — пусто
    public string? EntryId;

    public bool IsConfigured => true;

    public Task<string> CreateDatasetAsync(string name, string permission = "only_me",
        string? description = null, string? indexingTechnique = null) => Task.FromResult("ds-" + name);

    public Task DeleteDocumentAsync(string datasetId, string documentId) => Task.CompletedTask;
    public Task DeleteDatasetAsync(string datasetId) => Task.CompletedTask;
    public Task RenameDatasetAsync(string datasetId, string newName) => Task.CompletedTask;

    public Task<DifyDocumentInfo> IndexFileByTextAsync(string datasetId, string fileName, string content,
        List<string>? tags = null, IReadOnlyDictionary<string, string>? metadata = null) =>
        Task.FromResult(new DifyDocumentInfo("doc-" + fileName, fileName, "completed"));

    public Task<IReadOnlyList<DifyRetrieveChunk>> RetrieveAsync(string datasetId, string query, int topK = 8,
        IReadOnlyList<KnowledgeMetadataFilter>? filters = null, string logic = "and")
    {
        IReadOnlyList<DifyRetrieveChunk> chunks = EntryId is null
            ? []
            : [new DifyRetrieveChunk("текст записи", 0.7, "doc-факт-" + EntryId, "факт-" + EntryId)];
        return Task.FromResult(chunks);
    }
}
