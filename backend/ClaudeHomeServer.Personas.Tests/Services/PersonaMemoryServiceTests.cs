using System.Text.Json;
using ClaudeHomeServer.Core.Telemetry;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.Composition;
using ClaudeHomeServer.Services.Dossiers;
using ClaudeHomeServer.Services.Knowledge;
using ClaudeHomeServer.Services.Memory;
using ClaudeHomeServer.Tests.Helpers;
using FluentAssertions;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;
using Moq;

namespace ClaudeHomeServer.Tests.Services;

// Долгая память персоны: salience в Remember, рабочий фокус, recall с фокусом,
// reinforcement попавших в блок записей, дедуп. Dify не настроен → полнотекст-fallback.
public class PersonaMemoryServiceTests : IDisposable
{
    private const string OwnerId = "owner-1";

    private readonly string _tempDir;
    private readonly PersonaManager _personas;
    private readonly PersonaMemoryService _sut;
    private readonly Persona _persona;

    public PersonaMemoryServiceTests()
    {
        _tempDir = Path.Combine(Path.GetTempPath(), "pmem_tests_" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(_tempDir);

        var config = new ConfigurationBuilder()
            .AddInMemoryCollection(new Dictionary<string, string?>
            {
                ["DataPath"] = Path.Combine(_tempDir, "projects.json"),
            })
            .Build();

        var userStore = new UserStore(config, new ClaudeHomeServer.Tests.Helpers.FakeHostEnvironment(), NullLogger<UserStore>.Instance);
        var wkStore = new WorkspaceKnowledgeStore(config);
        var knowledge = new KnowledgeService(new Mock<IHttpClientFactory>().Object,
            Microsoft.Extensions.Options.Options.Create(new DifyOptions()), wkStore);
        _personas = new PersonaManager(config);
        _sut = new PersonaMemoryService(knowledge, _personas, _personas,
            new PersonaDirectoryAdapter(_personas), new NoopPersonaEvents(),
            new NoopDifyMetrics(), userStore, config,
            NullLogger<PersonaMemoryService>.Instance);

        _persona = _personas.Create(OwnerId, "Ада", "Аналитик", null, null,
            null, null, PersonaScope.Global, null, null, null, memoryEnabled: true);
    }

    public void Dispose()
    {
        if (Directory.Exists(_tempDir)) Directory.Delete(_tempDir, recursive: true);
    }

    // --- Remember с salience ---

    [Fact]
    public void Remember_БезSalience_Единица()
    {
        var entry = _sut.Remember(OwnerId, _persona.Id, PersonaMemoryType.Semantic, "Факт", null, null);

        entry.Should().NotBeNull();
        entry!.Salience.Should().Be(1.0);
    }

    [Fact]
    public void Remember_SalienceКлампитсяВДиапазон()
    {
        var high = _sut.Remember(OwnerId, _persona.Id, PersonaMemoryType.Semantic, "Важное", null, null, salience: 5.0);
        var low = _sut.Remember(OwnerId, _persona.Id, PersonaMemoryType.Semantic, "Мелочь", null, null, salience: 0.001);
        var mid = _sut.Remember(OwnerId, _persona.Id, PersonaMemoryType.Semantic, "Среднее", null, null, salience: 0.7);

        high!.Salience.Should().Be(1.0);
        low!.Salience.Should().Be(0.05);
        mid!.Salience.Should().Be(0.7);
    }

    [Fact]
    public void Remember_Дедуп_ОдинаковыйТекст_Null()
    {
        _sut.Remember(OwnerId, _persona.Id, PersonaMemoryType.Semantic, "Пользователь любит кофе", null, null)
            .Should().NotBeNull();

        // Тот же тип + тот же текст (без учёта регистра) — не плодим дубликат
        _sut.Remember(OwnerId, _persona.Id, PersonaMemoryType.Semantic, "пользователь любит КОФЕ", null, null)
            .Should().BeNull();
    }

    // --- Рабочий фокус (P3) ---

    [Fact]
    public void Focus_SetGetClear()
    {
        _sut.GetFocus(OwnerId, _persona.Id).Should().BeNull();

        var focus = _sut.SetFocus(OwnerId, _persona.Id, "Ревью PR #42", "в процессе", "проверить тесты", "sess-1");
        focus.Should().NotBeNull();

        var got = _sut.GetFocus(OwnerId, _persona.Id);
        got.Should().NotBeNull();
        got!.What.Should().Be("Ревью PR #42");
        got.Status.Should().Be("в процессе");
        got.NextStep.Should().Be("проверить тесты");
        got.SourceSessionId.Should().Be("sess-1");

        _sut.ClearFocus(OwnerId, _persona.Id).Should().BeTrue();
        _sut.GetFocus(OwnerId, _persona.Id).Should().BeNull();
        _sut.ClearFocus(OwnerId, _persona.Id).Should().BeFalse();
    }

    [Fact]
    public void Focus_ПустоеWhat_НеСтавится()
    {
        _sut.SetFocus(OwnerId, _persona.Id, "  ", "статус", null, null).Should().BeNull();
        _sut.GetFocus(OwnerId, _persona.Id).Should().BeNull();
    }

    [Fact]
    public void Focus_ЧужойВладелец_Недоступен()
    {
        _sut.SetFocus(OwnerId, _persona.Id, "Дело", "в работе", null, null);

        _sut.GetFocus("другой-владелец", _persona.Id).Should().BeNull();
    }

    // --- Recall: фокус всегда первым блоком ---

    [Fact]
    public async Task Recall_СФокусомБезХитов_НеNull()
    {
        _sut.SetFocus(OwnerId, _persona.Id, "Подготовка отчёта", "в процессе", "собрать цифры", null);

        // Память пуста — хитов нет, но фокус делает recall непустым
        var recall = await _sut.BuildRecallAsync(OwnerId, _persona.Id, "совсем другой запрос", topK: 5, minScore: 0.30);

        recall.Should().NotBeNull();
        recall!.Text.Should().Contain("Твоё текущее дело (рабочая память): Подготовка отчёта.");
        recall.Text.Should().Contain("Статус: в процессе.");
        recall.Text.Should().Contain("Следующий шаг: собрать цифры.");
    }

    [Fact]
    public async Task Recall_БезФокусаИБезХитов_ПустойText()
    {
        var recall = await _sut.BuildRecallAsync(OwnerId, _persona.Id, "запрос", topK: 5, minScore: 0.30);

        recall.Should().NotBeNull();
        recall!.Text.Should().BeNull();
        recall.Hits.Should().BeEmpty();
    }

    [Fact]
    public async Task Recall_ФокусПередЗаписямиПамяти()
    {
        _sut.SetFocus(OwnerId, _persona.Id, "Ревью", "идёт", null, null);
        _sut.Remember(OwnerId, _persona.Id, PersonaMemoryType.Semantic, "Пользователь любит краткие ответы", null, null);

        var recall = await _sut.BuildRecallAsync(OwnerId, _persona.Id, "пользователь ответы краткие", topK: 5, minScore: 0.1);

        recall.Should().NotBeNull();
        recall!.Text.Should().NotBeNull();
        var focusIdx = recall.Text!.IndexOf("Твоё текущее дело", StringComparison.Ordinal);
        var memIdx = recall.Text.IndexOf("долгой памяти", StringComparison.Ordinal);
        focusIdx.Should().BeGreaterThanOrEqualTo(0);
        memIdx.Should().BeGreaterThan(focusIdx);
    }

    // --- Reinforcement: только записи, попавшие в блок ---

    [Fact]
    public async Task Recall_Reinforcement_ТолькоУПопавшихВБлок()
    {
        var hitEntry = _sut.Remember(OwnerId, _persona.Id, PersonaMemoryType.Semantic,
            "Кошка пользователя любит играть", null, null)!;
        var missEntry = _sut.Remember(OwnerId, _persona.Id, PersonaMemoryType.Semantic,
            "Собака соседа гуляет в парке", null, null)!;

        var missBefore = missEntry.LastAccessedAt;
        await Task.Delay(30);   // чтобы Touch дал заметно более позднюю метку

        var recall = await _sut.BuildRecallAsync(OwnerId, _persona.Id, "кошка любит играть", topK: 5, minScore: 0.1);
        recall!.Text.Should().Contain("Кошка");
        recall.Text.Should().NotContain("Собака");
        recall.Hits.Should().ContainSingle(h => h.Id == hitEntry.Id);

        var entries = _sut.List(OwnerId, _persona.Id, null);
        entries.Single(e => e.Id == hitEntry.Id).LastAccessedAt
            .Should().BeAfter(hitEntry.CreatedAt);
        entries.Single(e => e.Id == missEntry.Id).LastAccessedAt
            .Should().Be(missBefore);
    }

    [Fact]
    public async Task Recall_ПамятьВыключена_Null()
    {
        _personas.Update(_persona.Id, OwnerId, null, null, null, null, null, null, null, null,
            null, null, memoryEnabled: false);
        _sut.SetFocus(OwnerId, _persona.Id, "Дело", "идёт", null, null);

        var recall = await _sut.BuildRecallAsync(OwnerId, _persona.Id, "запрос", topK: 5, minScore: 0.1);

        recall.Should().BeNull();
    }

    // --- ApplyConsolidation ---

    [Fact]
    public void ApplyConsolidation_MergeИDrop()
    {
        var a = _sut.Remember(OwnerId, _persona.Id, PersonaMemoryType.Semantic, "Любит кофе", null, null)!;
        var b = _sut.Remember(OwnerId, _persona.Id, PersonaMemoryType.Semantic, "Пьёт кофе по утрам", null, null)!;
        var c = _sut.Remember(OwnerId, _persona.Id, PersonaMemoryType.Episodic, "Обсуждали погоду", null, null)!;

        var ops = new List<MemoryConsolidationOp>
        {
            new("merge", [a.Id, b.Id], null, PersonaMemoryType.Semantic, "Любит кофе, пьёт по утрам", 0.9),
            new("drop", null, c.Id, null, null, null),
        };

        var affected = _sut.ApplyConsolidation(OwnerId, _persona.Id, ops);

        affected.Should().Be(3);
        var entries = _sut.List(OwnerId, _persona.Id, null);
        entries.Should().HaveCount(1);
        entries[0].Text.Should().Be("Любит кофе, пьёт по утрам");
        entries[0].Type.Should().Be(PersonaMemoryType.Semantic);
        entries[0].Salience.Should().Be(0.9);
    }
}

// Recall полки сферы: ключ — только проект ЧАТА (не persona.SphereId), глобальные персоны тоже
// видят полку сферы проекта, вне проекта сферы полки нет.
public class PersonaMemoryServiceSphereRecallTests : IDisposable
{
    private const string OwnerId = "owner-1";

    private sealed class FakeDir : ClaudeHomeServer.Services.Spheres.ISphereDirectory
    {
        public Dictionary<string, List<string>> Spheres = new();
        public bool Enabled(string ownerId) => true;
        public string? SphereOf(string ownerId, string projectId) =>
            Spheres.FirstOrDefault(s => s.Value.Contains(projectId)).Key;
        public IReadOnlyList<string> ProjectsOf(string ownerId, string sphereId) =>
            Spheres.TryGetValue(sphereId, out var l) ? l.ToList() : [];
        public string? SphereName(string ownerId, string sphereId) => "Сфера " + sphereId;
        public string? CharterOf(string ownerId, string sphereId) => null;
    }

    private readonly string _tempDir;
    private readonly PersonaManager _personas;
    private readonly PersonaMemoryService _sut;
    private readonly SphereMemoryService _sphereMemory;
    private readonly TeamMemoryService _teamMemory;
    private readonly FakeDir _dir = new();

    public PersonaMemoryServiceSphereRecallTests()
    {
        _tempDir = Path.Combine(Path.GetTempPath(), "pmem_sphere_" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(_tempDir);
        var config = new ConfigurationBuilder()
            .AddInMemoryCollection(new Dictionary<string, string?>
            {
                ["DataPath"] = Path.Combine(_tempDir, "projects.json"),
            })
            .Build();
        var userStore = new UserStore(config, new FakeHostEnvironment(), NullLogger<UserStore>.Instance);
        var knowledge = new KnowledgeService(new Mock<IHttpClientFactory>().Object,
            Microsoft.Extensions.Options.Options.Create(new DifyOptions()), new WorkspaceKnowledgeStore(config));
        _personas = new PersonaManager(config);
        _sphereMemory = new SphereMemoryService(config);
        _teamMemory = new TeamMemoryService(config);
        _sut = new PersonaMemoryService(knowledge, _personas, _personas,
            new PersonaDirectoryAdapter(_personas), new NoopPersonaEvents(),
            new NoopDifyMetrics(), userStore, config, NullLogger<PersonaMemoryService>.Instance,
            teamMemory: _teamMemory, sphereMemory: _sphereMemory, spheres: _dir);

        _dir.Spheres["S1"] = ["p1"];
        _dir.Spheres["S2"] = ["p2"];
        _sphereMemory.Add(OwnerId, "S1", "релизы сферы первой идут по четвергам");
        _sphereMemory.Add(OwnerId, "S2", "релизы сферы второй идут по пятницам");
        _teamMemory.Add(OwnerId, "p1", "команда проекта первого катит релиз по средам");
        _teamMemory.Add(OwnerId, "p-вне-сфер", "команда внешнего проекта катит релиз по субботам");
    }

    public void Dispose()
    {
        _sphereMemory.Dispose();
        _teamMemory.Dispose();
        if (Directory.Exists(_tempDir)) Directory.Delete(_tempDir, recursive: true);
    }

    private Persona Make(PersonaScope scope, string? sphereId = null)
    {
        var p = _personas.Create(OwnerId, "Ада" + Guid.NewGuid().ToString("N")[..4], "Аналитик", null, null,
            null, null, PersonaScope.Global, null, null, null, memoryEnabled: true);
        p.Scope = scope;
        p.SphereId = sphereId;
        return p;
    }

    [Fact]
    public async Task Recall_ПерсонаСферыS1ВПроектеСферыS2_ВспоминаетТолькоS2()
    {
        var persona = Make(PersonaScope.Sphere, "S1");

        var recall = await _sut.BuildRecallAsync(OwnerId, persona.Id, "релизы идут", 5, 0.1,
            sessionProjectId: "p2");

        recall!.Text.Should().Contain("«Сфера S2»").And.Contain("по пятницам");
        recall.Text.Should().NotContain("по четвергам", "полка S1 не принадлежит проекту чата");
        recall.SphereHits.Should().ContainSingle();
    }

    [Fact]
    public async Task Recall_ПерсонаСферыВПроектеСферы_ВидитИПолкуПроекта_ИПолкуСферы()
    {
        var persona = Make(PersonaScope.Sphere, "S1");

        var recall = await _sut.BuildRecallAsync(OwnerId, persona.Id, "релиз идут катит", 5, 0.1,
            sessionProjectId: "p1");

        recall!.TeamHits.Should().ContainSingle(h => h.Text.Contains("по средам"));
        recall.SphereHits.Should().ContainSingle(h => h.Text.Contains("по четвергам"));
        recall.Text.Should().Contain("## Память команды проекта").And.Contain("## Память сферы");
    }

    [Fact]
    public async Task Recall_ПерсонаСферыВПроектеВнеСферы_НиПолкиПроекта_НиПолкиСферы()
    {
        var persona = Make(PersonaScope.Sphere, "S1");

        var recall = await _sut.BuildRecallAsync(OwnerId, persona.Id, "релиз идут катит", 5, 0.1,
            sessionProjectId: "p-вне-сфер");

        recall!.TeamHits.Should().BeEmpty("вне зоны персона сферы не работает, чужую команду не вспоминает");
        recall.SphereHits.Should().BeEmpty();
        recall.Text.Should().BeNull();
    }

    [Fact]
    public async Task Recall_ПерсонаСферыS1ВПроектеСферыS2_ПолкаПроектаНеПодмешиваетсяВнеЗоны()
    {
        var persona = Make(PersonaScope.Sphere, "S1");

        var recall = await _sut.BuildRecallAsync(OwnerId, persona.Id, "релиз идут катит", 5, 0.1,
            sessionProjectId: "p2");

        recall!.TeamHits.Should().BeEmpty("p2 не входит в зону сферы S1");
    }

    [Fact]
    public async Task Recall_ГлобальнаяПерсонаВПроектеСферы_ВидитПолкуСферы()
    {
        var persona = Make(PersonaScope.Global);

        var recall = await _sut.BuildRecallAsync(OwnerId, persona.Id, "релизы идут", 5, 0.1,
            sessionProjectId: "p1");

        recall!.Text.Should().Contain("## Память сферы «Сфера S1»").And.Contain("по четвергам");
    }

    [Fact]
    public async Task Recall_ПроектВнеСферыИЧатВнеПроекта_ПолкиСферыНет()
    {
        var persona = Make(PersonaScope.Global);

        var outside = await _sut.BuildRecallAsync(OwnerId, persona.Id, "релизы идут", 5, 0.1,
            sessionProjectId: "p-вне-сфер");
        var noProject = await _sut.BuildRecallAsync(OwnerId, persona.Id, "релизы идут", 5, 0.1);

        outside!.Text.Should().BeNull();
        noProject!.Text.Should().BeNull();
    }
}

// --- CP-RC: параллельные read-only ветки recall ---
// Личная память, память команды, память сферы и паспорта изменений должны входить в работу
// одновременно: по очереди их задержки складывались. Барьер fake-источников доказывает вход
// всех веток до release любой; разные задержки полок — что порядок склейки блока от порядка
// завершения не зависит; отказ одной ветки не теряет остальные; узкая рамка
// (personalMemory=false) читает только досье.
public class PersonaMemoryServiceRecallBranchesTests : IDisposable
{
    private const string OwnerId = "owner-branches";
    private const string ProjectId = "p1";
    private const string SphereKey = "S1";
    private const string AnchorFile = "backend/A.cs";
    private const string PersonalText = "пользователь любит краткие ответы про релиз";
    private const string TeamText = "команда проекта первого катит релиз по средам";
    private const string SphereText = "релизы сферы первой идут по четвергам";
    private const string DossierText = "## Паспорты изменений\n- паспорт aaaa1111";

    // Барьер входа: участник сообщает о входе и ждёт, пока придут все expected; release — всем
    // сразу. Собранный барьер = все ветки были в работе одновременно: последовательный
    // вызывающий завис бы на первом.
    private sealed class Rendezvous(int expected)
    {
        private readonly SemaphoreSlim _gate = new(0, expected);
        private int _arrivals;
        public void Arrive()
        {
            if (Interlocked.Increment(ref _arrivals) == expected)
                for (var i = 0; i < expected; i++) _gate.Release();
        }
        public async Task WaitAsync()
        {
            if (!await _gate.WaitAsync(TimeSpan.FromSeconds(3)))
                throw new TimeoutException($"барьер {expected}: ветки не вошли в работу одновременно");
        }
    }

    // Блокирующий fake Dify-клиента: на нём стоят все три полки recall — личная, командная и
    // сферная (MemoryShelf зовёт тот же контракт). Приход в RetrieveAsync = вход ветки в работу;
    // Delays задают порядок завершения, FailParts — отказ полки. Ответ пустой: семантического
    // сигнала нет, relevance строится keyword-сигналом (тексты записей под подобраны под запрос).
    private sealed class FakeKnowledge : IKnowledgeIndex
    {
        public Rendezvous? Barrier;
        public readonly Dictionary<string, int> Delays = new();
        public readonly HashSet<string> FailParts = new();
        public readonly Dictionary<string, int> Calls = new();

        // Какая полка обратилась — по части имени датасета («{user}:persona:…», «…:team:…», «…:sphere:…»).
        private static string Part(string datasetId) =>
            datasetId.Contains(":persona:", StringComparison.Ordinal) ? "persona"
            : datasetId.Contains(":team:", StringComparison.Ordinal) ? "team"
            : "sphere";

        public bool IsConfigured => true;
        public Task<string> CreateDatasetAsync(string name, string permission = "only_me",
            string? description = null, string? indexingTechnique = null) => Task.FromResult("ds-" + name);
        public Task DeleteDocumentAsync(string datasetId, string documentId) => Task.CompletedTask;
        public Task DeleteDatasetAsync(string datasetId) => Task.CompletedTask;
        public Task RenameDatasetAsync(string datasetId, string newName) => Task.CompletedTask;
        public Task<DifyDocumentInfo> IndexFileByTextAsync(string datasetId, string fileName, string content,
            List<string>? tags = null, IReadOnlyDictionary<string, string>? metadata = null) =>
            Task.FromResult(new DifyDocumentInfo("doc-" + fileName, fileName, "completed"));

        public async Task<IReadOnlyList<DifyRetrieveChunk>> RetrieveAsync(string datasetId, string query,
            int topK = 8, IReadOnlyList<KnowledgeMetadataFilter>? filters = null, string logic = "and")
        {
            var part = Part(datasetId);
            lock (Calls) Calls[part] = Calls.GetValueOrDefault(part) + 1;
            if (Barrier is not null) { Barrier.Arrive(); await Barrier.WaitAsync(); }
            if (FailParts.Contains(part)) throw new InvalidOperationException("отказ полки " + part);
            if (Delays.TryGetValue(part, out var ms)) await Task.Delay(ms);
            return [];
        }
    }

    // Четвёртая ветка того же recall — канал паспортов (ровно один метод шва).
    private sealed class FakeDossier : IDossierRecallSource
    {
        public Rendezvous? Barrier;
        public int DelayMs;
        public Exception? FailWith;
        public int Calls;

        public async Task<DossierRecallResult> BuildRecallBlockAsync(string ownerId, DossierRecallRequest req)
        {
            Calls++;
            if (Barrier is not null) { Barrier.Arrive(); await Barrier.WaitAsync(); }
            if (DelayMs > 0) await Task.Delay(DelayMs);
            if (FailWith is not null) throw FailWith;
            return new DossierRecallResult(DossierText, [new ChangeDossier
            {
                OwnerId = ownerId, ProjectId = req.ProjectId, CommitSha = "aaaa1111",
                CommitSubject = "subj aaaa1111", CommittedAt = DateTimeOffset.UnixEpoch,
                Why = "зачем aaaa1111", Decisions = ["решение aaaa1111"], Files = [AnchorFile],
            }]);
        }
    }

    private sealed class FakeSpheres : ClaudeHomeServer.Services.Spheres.ISphereDirectory
    {
        public readonly Dictionary<string, List<string>> Spheres = new() { [SphereKey] = [ProjectId] };
        public bool Enabled(string ownerId) => true;
        public string? SphereOf(string ownerId, string projectId) =>
            Spheres.FirstOrDefault(s => s.Value.Contains(projectId)).Key;
        public IReadOnlyList<string> ProjectsOf(string ownerId, string sphereId) =>
            Spheres.TryGetValue(sphereId, out var l) ? l.ToList() : [];
        public string? SphereName(string ownerId, string sphereId) => "Сфера " + sphereId;
        public string? CharterOf(string ownerId, string sphereId) => null;
    }

    private readonly string _dir;
    private readonly PersonaManager _personas;
    private readonly UserStore _users;
    private readonly FakeKnowledge _knowledge = new();
    private readonly FakeDossier _dossier = new();
    private readonly FakeSpheres _spheres = new();
    private readonly TeamMemoryService _team;
    private readonly SphereMemoryService _sphere;
    private readonly PersonaMemoryService _sut;
    private readonly Persona _persona;

    public PersonaMemoryServiceRecallBranchesTests()
    {
        _dir = Path.Combine(Path.GetTempPath(), "pmem_branches_" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(_dir);
        var config = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
        {
            ["DataPath"] = Path.Combine(_dir, "projects.json"),
        }).Build();

        _users = new UserStore(config, new FakeHostEnvironment(), NullLogger<UserStore>.Instance);
        _personas = new PersonaManager(config);
        // Полки команды и сферы — на том же fake-клиенте: их recall идёт семантическим путём
        // и блокируется там же, где личная память.
        _team = new TeamMemoryService(config, null, knowledge: _knowledge, users: _users);
        _sphere = new SphereMemoryService(config, null, knowledge: _knowledge, users: _users);
        _sut = new PersonaMemoryService(_knowledge, _personas, _personas,
            new PersonaDirectoryAdapter(_personas), new NoopPersonaEvents(), new NoopDifyMetrics(),
            _users, config, NullLogger<PersonaMemoryService>.Instance,
            teamMemory: _team, dossierRecall: _dossier, sphereMemory: _sphere, spheres: _spheres);

        // Персона сферы в проекте своей сферы: у неё есть и полка проекта (team), и полка сферы.
        _persona = _personas.Create(OwnerId, "Ада", "Аналитик", null, null, null, null,
            PersonaScope.Global, null, null, null, memoryEnabled: true);
        _persona.Scope = PersonaScope.Sphere;
        _persona.SphereId = SphereKey;

        _sut.Remember(OwnerId, _persona.Id, PersonaMemoryType.Semantic, PersonalText, null, null);
        _team.Add(OwnerId, ProjectId, TeamText);
        _sphere.Add(OwnerId, SphereKey, SphereText);
    }

    public void Dispose()
    {
        _sut.Dispose();
        _team.Dispose();
        _sphere.Dispose();
        try { Directory.Delete(_dir, recursive: true); } catch { /* временный каталог */ }
    }

    // Датасеты всех трёх полок: без них полки идут полнотекстовым путём и в барьер не входят.
    private async Task PrepareDatasetsAsync()
    {
        await _sut.SyncAsync(OwnerId, _persona.Id);
        await _team.SyncAsync(OwnerId, ProjectId);
        await _sphere.SyncAsync(OwnerId, SphereKey);
    }

    private static DossierRecallRequest Request() =>
        new(ProjectId, "/repo", null, [AnchorFile], "текст хода");

    private Task<PersonaMemoryService.PersonaRecallResult?> Recall() =>
        _sut.BuildRecallAsync(OwnerId, _persona.Id, "релиз катит краткие ответы", 5, 0.1,
            Request(), sessionProjectId: ProjectId);

    [Fact]
    public async Task Recall_ВсеЧетыреВеткиВходятВРаботуОдновременно()
    {
        await PrepareDatasetsAsync();
        var barrier = new Rendezvous(4);
        _knowledge.Barrier = barrier;
        _dossier.Barrier = barrier;

        var recall = await Recall();

        // Барьер собрался бы только при одновременном входе, и все четыре части должны быть
        // на месте: при последовательном прогоне первая ветка не дождётся барьера, её блок
        // (и следующие) отпадёт — этот тест на том и краснеет.
        recall!.Text.Should().NotBeNull();
        recall.Text.Should().Contain(PersonalText).And.Contain(TeamText)
            .And.Contain(SphereText).And.Contain("паспорт aaaa1111");
        _knowledge.Calls.Should().ContainKeys("persona", "team", "sphere");
        _knowledge.Calls["persona"].Should().Be(1);
        _knowledge.Calls["team"].Should().Be(1);
        _knowledge.Calls["sphere"].Should().Be(1);
        _dossier.Calls.Should().Be(1);
    }

    [Fact]
    public async Task Recall_ПорядокЗавершенияВетокНеМеняетТекстИManifest()
    {
        await PrepareDatasetsAsync();

        _knowledge.Delays["persona"] = 300; _knowledge.Delays["team"] = 50; _knowledge.Delays["sphere"] = 150;
        _dossier.DelayMs = 200;
        var first = await Recall();
        var firstOrder = SectionOrder(first!.Text!);

        // Обратные задержки — другой порядок завершения тех же веток.
        _knowledge.Delays.Clear();
        _knowledge.Delays["persona"] = 50; _knowledge.Delays["team"] = 200; _knowledge.Delays["sphere"] = 150;
        _dossier.DelayMs = 300;
        var second = await Recall();

        second!.Text.Should().Be(first.Text);
        second.Hits.Select(h => h.Id).Should().Equal(first.Hits.Select(h => h.Id));
        second.TeamHits.Select(h => h.Id).Should().Equal(first.TeamHits.Select(h => h.Id));
        second.SphereHits.Select(h => h.Id).Should().Equal(first.SphereHits.Select(h => h.Id));
        second.DossierHits.Select(h => h.CommitSha).Should().Equal(first.DossierHits.Select(h => h.CommitSha));
        SectionOrder(second.Text!).Should().Equal(firstOrder);
    }

    // Порядок секций блока — по маркерам секций (текст секций равняется целиком отдельно).
    private static List<string> SectionOrder(string text) =>
        new[] { "Твоё текущее дело (рабочая память)", "Из твоей долгой памяти", "## Память команды проекта", "## Память сферы", "## Паспорты изменений" }
            .Select(m => (marker: m, at: text.IndexOf(m, StringComparison.Ordinal)))
            .Where(x => x.at >= 0).OrderBy(x => x.at).Select(x => x.marker).ToList();

    // Порядок склейки — контракт блока, а не совпадение двух прогонов между собой: он задан
    // сборкой (фокус → личная память → команда → сфера → паспорта) и не зависит от того,
    // какая полка закончила первой. Сравнение прогона с самим собой подмену местами не
    // заметила бы — поэтому здесь ожидаемая последовательность названа прямо.
    [Fact]
    public async Task Recall_ПорядокСклейкиФиксирован_ФокусЛичнаяКомандаСфераПаспорта()
    {
        await PrepareDatasetsAsync();
        _sut.SetFocus(OwnerId, _persona.Id, "держать порядок секций", "в работе", null, null);

        // Завершение — обратным порядком: паспорта самые быстрые, личная память самая долгая.
        _dossier.DelayMs = 10;
        _knowledge.Delays["team"] = 30;
        _knowledge.Delays["sphere"] = 60;
        _knowledge.Delays["persona"] = 120;

        var recall = await Recall();

        recall!.Text.Should().Contain(PersonalText).And.Contain(TeamText)
            .And.Contain(SphereText).And.Contain("паспорт aaaa1111");
        SectionOrder(recall.Text!).Should().Equal(
            "Твоё текущее дело (рабочая память)", "Из твоей долгой памяти",
            "## Память команды проекта", "## Память сферы", "## Паспорты изменений");
    }

    [Fact]
    public async Task Recall_УзкаяРамкаНеКасаетсяЛичнойКоманднойИСфернойПамяти()
    {
        await PrepareDatasetsAsync();

        var recall = await _sut.BuildRecallAsync(OwnerId, _persona.Id, "релиз катит краткие ответы",
            5, 0.1, Request(), splitDossier: true, sessionProjectId: ProjectId, personalMemory: false);

        recall.Should().NotBeNull();
        recall!.Text.Should().BeNull("личная, командная и сферная память не читается");
        recall.DossierText.Should().Contain("паспорт aaaa1111");
        _knowledge.Calls.Should().BeEmpty("ни одна полка не спрошена");
        _dossier.Calls.Should().Be(1);
    }

    [Fact]
    public async Task Recall_ОтказЛичнойПолкиНеТеряетКомандуСферуИДосье()
    {
        await PrepareDatasetsAsync();
        _knowledge.FailParts.Add("persona");

        var recall = await Recall();

        recall!.Text.Should().NotContain("долгой памяти", "личная часть отказала");
        recall.Text.Should().Contain(TeamText).And.Contain(SphereText).And.Contain("паспорт aaaa1111");
        recall.TeamHits.Should().ContainSingle();
        recall.SphereHits.Should().ContainSingle();
        recall.DossierHits.Should().ContainSingle();
    }

    [Fact]
    public async Task Recall_ОтказДосьеНеТеряетПамятьПерсоныКомандыИСферы()
    {
        await PrepareDatasetsAsync();
        _dossier.FailWith = new InvalidOperationException("канал паспортов недоступен");

        var recall = await Recall();

        recall!.Text.Should().Contain(PersonalText).And.Contain(TeamText).And.Contain(SphereText);
        recall.DossierText.Should().BeNull();
        recall.DossierHits.Should().BeEmpty();
    }
}

// --- CP-RC: отложенная запись touch-меток ---
// Recall не пишет стор: метки LastAccessedAt ставятся в память сразу, на диск уходят одним
// flush'ом по закрытии окна. Окно one-shot — непрерывные обращения его не переводят;
// немедленная запись (Remember/Forget) пишет тот же стор и метки не откатывает; Dispose
// докатывает незакрытое окно.
public class PersonaMemoryServiceTouchTests
{
    private const string OwnerId = "owner-touch";

    // Фикстура на тест: свой временный каталог (стор не перетекает между тестами), Dify не
    // настроен (полнотекстовый путь), окно flush — из конфига (в проде — 10 минут).
    private sealed class Fixture : IDisposable
    {
        public readonly string Dir = Path.Combine(Path.GetTempPath(), "pmem_touch_" + Guid.NewGuid().ToString("N"));
        public readonly PersonaMemoryService Sut;
        public readonly Persona Persona;
        public readonly string StorePath;
        // Каталог стора — отдельным уровнем от корня фикстуры: запись ломается одним
        // файлом-перегородкой на его месте и чинится его удалением (сам каталог создаёт
        // первая успешная запись).
        public readonly string StoreDir;

        public Fixture(int touchSeconds = 600)
        {
            Directory.CreateDirectory(Dir);
            StoreDir = Path.Combine(Dir, "store");
            var config = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
            {
                ["DataPath"] = Path.Combine(StoreDir, "projects.json"),
                ["Persona:TouchFlushSeconds"] = touchSeconds.ToString(System.Globalization.CultureInfo.InvariantCulture),
            }).Build();
            var users = new UserStore(config, new FakeHostEnvironment(), NullLogger<UserStore>.Instance);
            var knowledge = new KnowledgeService(new Mock<IHttpClientFactory>().Object,
                Microsoft.Extensions.Options.Options.Create(new DifyOptions()), new WorkspaceKnowledgeStore(config));
            var personas = new PersonaManager(config);
            Sut = new PersonaMemoryService(knowledge, personas, personas, new PersonaDirectoryAdapter(personas),
                new NoopPersonaEvents(), new NoopDifyMetrics(), users, config,
                NullLogger<PersonaMemoryService>.Instance);
            Persona = personas.Create(OwnerId, "Ада", "Аналитик", null, null, null, null,
                PersonaScope.Global, null, null, null, memoryEnabled: true);
            StorePath = Path.Combine(StoreDir, "persona-memory.json");
        }

        public string StoreText() => File.ReadAllText(StorePath);

        // Перегородка на пути стора: каталог данных сдвигается в сторону (со своими соседями
        // вроде users.json), на его месте остаётся обычный файл — любая запись стора падает
        // сразу (Directory.CreateDirectory в JsonFileStore.Save бросает до попыток переноса).
        // Обратно этот каталог никому не нужен: состояние сервиса в памяти, каталог создаст
        // первая успешная запись.
        public void BlockStoreWrites()
        {
            Directory.Move(StoreDir, Path.Combine(Dir, "store-blocked"));
            File.WriteAllText(StoreDir, "перегородка");
        }

        // Путь снова свободен: каталог создаст первая же успешная запись.
        public void UnblockStoreWrites() => File.Delete(StoreDir);

        public void Dispose()
        {
            Sut.Dispose();
            try { Directory.Delete(Dir, recursive: true); } catch { /* временный каталог */ }
        }
    }

    private const string Fact = "пользователь любит краткие ответы";
    private const string Query = "пользователь краткие ответы";

    // Путь, который поднимает запись и отмечает обращение к ней (Touch).
    private static async Task RecallTouchingAsync(Fixture f)
    {
        var recall = await f.Sut.BuildRecallAsync(OwnerId, f.Persona.Id, Query, 5, 0.1);
        recall!.Hits.Should().NotBeEmpty("иначе обращения к записи не было бы");
    }

    // Максимальная touch-метка в памяти и та, что реально лежит на диске. Сравниваем даты,
    // а не подстроки: System.Text.Json пишет DateTime shortest-roundtrippable (хвостовые нули
    // дроби отбрасывает), ToString("O") печатает все семь цифр — подстрока не совпадёт.
    private static DateTime InMemoryMaxMark(Fixture f) =>
        f.Sut.List(OwnerId, f.Persona.Id, null).Max(e => e.LastAccessedAt);

    private static DateTime PersistedMaxMark(Fixture f) =>
        JsonDocument.Parse(f.StoreText()).RootElement.GetProperty(f.Persona.Id).GetProperty("Entries")
            .EnumerateArray()
            .Select(e => DateTime.Parse(e.GetProperty("LastAccessedAt").GetString()!,
                System.Globalization.CultureInfo.InvariantCulture, System.Globalization.DateTimeStyles.RoundtripKind))
            .Max();

    [Fact]
    public async Task RecallНеПишетСтор_СерияTouchДаётРовноОдинFlush()
    {
        using var f = new Fixture(touchSeconds: 1);
        var entry = f.Sut.Remember(OwnerId, f.Persona.Id, PersonaMemoryType.Semantic, Fact, null, null)!;
        var afterWrite = f.StoreText();

        for (var i = 0; i < 3; i++) await RecallTouchingAsync(f);

        // Открытое окно: ни одной записи стора, файл ровно тот, что оставила запись памяти.
        f.Sut.TestTouchFlushCount.Should().Be(0);
        f.StoreText().Should().Be(afterWrite);
        var mark = InMemoryMaxMark(f);
        mark.Should().BeAfter(entry.CreatedAt, "метка в памяти стоит сразу, не после flush");

        await Task.Delay(1600);   // окно в 1 с закрылось своим таймером

        f.Sut.TestTouchFlushCount.Should().Be(1, "серия обращений — один flush, не по записи на recall");
        PersistedMaxMark(f).Should().Be(mark, "flush дописывает ровно те метки, что стоят в памяти");
    }

    [Fact]
    public async Task ПовторныйFlushБезDirty_NoOp()
    {
        using var f = new Fixture();   // окно 10 минут: за время теста само не закроется
        f.Sut.Remember(OwnerId, f.Persona.Id, PersonaMemoryType.Semantic, Fact, null, null);
        await RecallTouchingAsync(f);

        f.Sut.Dispose();              // первое закрытие окна — запись
        f.Sut.TestTouchFlushCount.Should().Be(1);
        var written = f.StoreText();

        f.Sut.Dispose();              // повторный flush без dirty ничего не пишет
        f.Sut.TestTouchFlushCount.Should().Be(1);
        f.StoreText().Should().Be(written);
    }

    [Fact]
    public async Task НепрерывныеTouchНеОткладываютFlush_ОдноОкноOneShot()
    {
        using var f = new Fixture(touchSeconds: 1);
        f.Sut.Remember(OwnerId, f.Persona.Id, PersonaMemoryType.Semantic, Fact, null, null);

        // Обращения идут всё время (1,5 с при окне 1 с), окно при этом не скользит вперёд:
        // первое закрылось через секунду после первого touch. Перевод таймера на каждом
        // touch дал бы ноль записей — на этом мутация и краснеет.
        for (var i = 0; i < 10; i++)
        {
            await RecallTouchingAsync(f);
            await Task.Delay(150);
        }

        f.Sut.TestTouchFlushCount.Should().BeGreaterThan(0,
            "окно one-shot: непрерывные обращения не откладывают запись");
    }

    [Fact]
    public async Task ГонкаTouchИЗаписейОставляетВалидныйСторСНовымиМетками()
    {
        using var f = new Fixture(touchSeconds: 1);
        var first = f.Sut.Remember(OwnerId, f.Persona.Id, PersonaMemoryType.Semantic, Fact, null, null)!;

        var work = new List<Task>();
        for (var i = 0; i < 6; i++) work.Add(RecallTouchingAsync(f));
        var adds = new List<Task<PersonaMemoryEntry?>>();
        for (var i = 0; i < 4; i++)
        {
            var n = i;   // текст записи — по индексу этого запуска
            adds.Add(Task.Run(() => f.Sut.Remember(OwnerId, f.Persona.Id,
                PersonaMemoryType.Semantic, Fact + " " + n, null, null)));
        }
        work.AddRange(adds);
        work.Add(Task.Run(() => f.Sut.Forget(OwnerId, f.Persona.Id, first.Id)));
        await Task.WhenAll(work);
        var addedCount = (await Task.WhenAll(adds)).Count(e => e is not null);
        addedCount.Should().Be(4, "немедленная запись под конкурентными touch'ами принимается");

        // Вторая волна обращений — уже к добавленным записям: их метки тоже должны дойти до диска.
        await RecallTouchingAsync(f);
        // Окно закрывается после гонки: к моменту проверки все поднятые до неё окна закрыты,
        // на диске — итоговое состояние стора.
        await Task.Delay(1600);

        // Стор читается, в нём ровно те записи, что остались (первая вытеснена Forget'ом,
        // добавлены четыре новых), и touch-метка та же, что стоит в памяти: немедленная запись
        // и отложенный flush пишут один и тот же стор.
        var json = JsonDocument.Parse(f.StoreText());
        json.RootElement.GetProperty(f.Persona.Id).GetProperty("Entries").GetArrayLength().Should().Be(4);
        PersistedMaxMark(f).Should().Be(InMemoryMaxMark(f),
            "немедленная запись и отложенный flush пишут один стор: метки на диске — те, что в памяти");
    }

    [Fact]
    public async Task DisposeДокатываетНезакрытоеОкно()
    {
        using var f = new Fixture();   // окно 10 минут
        f.Sut.Remember(OwnerId, f.Persona.Id, PersonaMemoryType.Semantic, Fact, null, null);
        await RecallTouchingAsync(f);
        var mark = InMemoryMaxMark(f);
        PersistedMaxMark(f).Should().BeBefore(mark, "пока окно открыто, меток на диске нет");

        f.Sut.Dispose();

        f.Sut.TestTouchFlushCount.Should().Be(1);
        PersistedMaxMark(f).Should().Be(mark);
    }

    // Колбэк таймера идёт вне стека вызывающего: исключение записи наружу роняло процесс, а
    // флаг, снятый ДО записи, молча терял метки. Теперь: ошибка ловится и пишется предупреждением,
    // метки остаются в памяти, окно после неудачи взводится заново — следующая попытка дописывает
    // их сама, без нового обращения. Неудачная попытка записью не считается.
    [Fact]
    public async Task ОшибкаЗаписиИзТаймераНеРоняетПроцесс_МеткиДоходятПослеВосстановления()
    {
        using var f = new Fixture(touchSeconds: 1);
        var entry = f.Sut.Remember(OwnerId, f.Persona.Id, PersonaMemoryType.Semantic, Fact, null, null)!;
        await RecallTouchingAsync(f);
        var mark = InMemoryMaxMark(f);
        mark.Should().BeAfter(entry.CreatedAt, "метка в памяти стоит до всякой записи окна");

        // Окно закрывается на сломанном пути: на месте каталога стора — обычный файл.
        f.BlockStoreWrites();
        await Task.Delay(1500);

        // Тест-хост живой (иначе сам тест не дошёл бы до этих строк): ни одной записи,
        // на месте стора ничего нет, метки целы в памяти.
        f.Sut.TestTouchFlushCount.Should().Be(0, "неудачная попытка — не запись");
        File.Exists(f.StorePath).Should().BeFalse("сломанная попытка ничего не оставила на месте стора");
        InMemoryMaxMark(f).Should().Be(mark, "ошибка записи не снимает метки");

        // Путь свободен: взведённое после ошибки окно дописывает метки само.
        f.UnblockStoreWrites();
        await Task.Delay(1500);

        f.Sut.TestTouchFlushCount.Should().Be(1, "после ошибки окно взводится заново и метки доезжают до диска");
        PersistedMaxMark(f).Should().Be(mark, "дописаны ровно те метки, что стояли в памяти");
    }
}
