using System.Collections.Concurrent;
using System.Text.Json;
using System.Text.Json.Nodes;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.Access;
using ClaudeHomeServer.Services.Composition;
using ClaudeHomeServer.Services.Knowledge;
using ClaudeHomeServer.Services.Llm;
using ClaudeHomeServer.Services.Mcp.Http;
using ClaudeHomeServer.Services.Notes;
using ClaudeHomeServer.Services.Skills;
using ClaudeHomeServer.Tests.Helpers;
using FluentAssertions;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Logging.Abstractions;
using Moq;
using Xunit;

namespace ClaudeHomeServer.Tests.Services;

/// <summary>
/// MCP chats_create с ЯВНЫМ personaId: модель и усилие чата берутся из штатного маршрута персоны
/// (ModelAssignmentResolver.PersonaRoute — та же единая точка, что у чата от лица персоны
/// (ChatCreation.CreatePersonaChatAsync) и смены собеседника (ChatSettings.SwitchSpeaker)).
/// Дефект: chats_create не передавал ни модель персоны, ни effort — чат с персоной создавался
/// с дефолтом места «чат с персоной» и Session.Effort=null, Session.Model/Effort расходился
/// с фактическим маршрутом персоны.
/// Проверяется без хоста (образец — McpChatsPrivateVisibilityTests): тулсет собран с живыми
/// сервисами, резолвер — один экземпляр в контейнере и в тулсете. Границы применимости:
/// без явного personaId (руководитель проекта, провижн ассистента) поведение прежнее —
/// маршрут персоны туда не применяется; явный аргумент model (выбор человека) не затирается;
/// последующая реакция (chats_update-переименование, повторное назначение той же персоны)
/// сырое усилие и модель не теряют (PATCH-семантика UpdateAsync и ?? в SwitchSpeaker).
/// Дефект beed4992 (после сведения с master f0723cefd): маршрутная модель НЕ должна проходить
/// через параметр явного выбора model — иначе гейты допуска B3 (EnsureExplicitModelAllowed/
/// EnsureProjectAdmission в ChatCreation.CreateAsync) ловят её как явный выбор человека и
/// отклоняют MCP-чат с персоной в локальном проекте («Провайдер запрещён в локальных
/// проектах»), хотя чат из UI (CreatePersonaChatAsync, гейтов не спрашивает) создаётся.
/// Маршрут едет отдельным признаком personaRouteModel; здесь же — контроль, что явный выбор
/// человека по-прежнему спрашивает гейт, и маршрутизация проектной персоны из мастер-ветки
/// (И-6 в CreateChatAsync) несёт маршрут через рекурсию в её проект.
/// </summary>
public sealed class McpChatsCreatePersonaRouteTests : IDisposable
{
    private const string CallerChatId = "caller-ccp";
    // Дефолт места «чат с персоной» (ModelTierStrong — Tier у ChatPersona в каталоге Strong)
    private const string SlotModel = "glm-5.2";
    private const string PersonaModel = "persona-model";
    private const string ExplicitModel = "explicit-model";
    private const string PersonaEffort = "high";
    // Модель запрещённого в локальных проектах провайдера (acme, HiddenInLocalProjects):
    // маршрутная модель персоны с ней проверяет, что гейт B3 НЕ ловит неявный маршрут
    private const string ForbiddenModel = "acme-model";

    private readonly string _tempDir;
    private readonly IConfiguration _config;
    private readonly UserStore _users;
    private readonly ProjectManager _projects;
    private readonly PersonaManager _personas;
    private readonly AppSettingsService _appSettings;
    private readonly SessionManager _sessions;
    private readonly SessionCoreTestHost _host;
    private readonly WorkspaceToolset _toolset;
    private readonly Actors _actors = new();
    private readonly string _ownerId;
    private readonly string _projectId;
    private readonly string _callerPersonaId;
    // Дефолтный ассистент владельца: личная ветка chats_create без personaId идёт через
    // ранний возврат EnsureAsync и не создаёт новых персон
    private readonly string _assistantId;

    public McpChatsCreatePersonaRouteTests()
    {
        _tempDir = Path.Combine(Path.GetTempPath(), "mcp_ccp_" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(_tempDir);

        _config = new ConfigurationBuilder()
            .AddInMemoryCollection(new Dictionary<string, string?>
            {
                ["DataPath"] = Path.Combine(_tempDir, "projects.json"),
                // Личная ветка chats_create: корень чатов вне проекта — {дом}/Chats,
                // домашняя папка обязана резолвиться (UserHomeResolver)
                ["DefaultProjectsPath"] = Path.Combine(_tempDir, "homes"),
                // acme — запрещён в локальных проектах (B1-флаг, образец ProjectAdmissionWritePathsTests):
                // для тестов маршрута персоны в локальном проекте (дефект beed4992)
                ["LlmProviders:acme:DisplayName"] = "Acme",
                ["LlmProviders:acme:ApiKey"] = "acme-key",
                ["LlmProviders:acme:AnthropicBaseUrl"] = "https://acme.example.com/anthropic",
                ["LlmProviders:acme:HiddenInLocalProjects"] = "true",
                ["LlmProviders:acme:Models:0:Id"] = "acme-model",
            })
            .Build();

        _users = new UserStore(_config, new FakeHostEnvironment(), NullLogger<UserStore>.Instance);
        _ownerId = _users.GetFirst()!.Id;
        _appSettings = new AppSettingsService(_config);
        _appSettings.Save(new AppSettings { ModelTierStrong = SlotModel });
        _projects = new ProjectManager(_config, _users, _appSettings);
        var projectRoot = Directory.CreateDirectory(Path.Combine(_tempDir, "project")).FullName;
        _projectId = _projects.Create("Маршрут персоны", projectRoot, _ownerId, _users.GetFirst()!.Username).Id;

        _personas = new PersonaManager(_config);
        // Персона чата-вызывателя: проектная персона того же проекта — секция «chats» в плане
        // монтируется (образец McpChatsPrivateVisibilityTests), чат-вызыватель принадлежит владельцу
        _callerPersonaId = CreateProjectPersona("Персона-вызыватель", null, null).Id;

        WriteSessions(Path.Combine(_tempDir, "sessions.json"),
        [
            new Session { Id = CallerChatId, ProjectId = _projectId, PersonaId = _callerPersonaId,
                Status = SessionStatus.Finished },
        ]);

        // Резолвер — один экземпляр для контейнера и тулсета: личные слоты тиров владельца
        // разворачиваются, как в проде (регистрацию даёт LlmSubsystem)
        var assignments = new ModelAssignmentResolver(_appSettings,
            new LocalActionOverridesStore(_config),
            new UserModelTierResolver(_users, _appSettings));

        // Привязки и провижн — настоящие: личная ветка без personaId зовёт EnsureAsync.
        // У владельца заранее выставлен дефолт-ассистент, поэтому EnsureAsync уходит ранним
        // возвратом (создание персоны и досев привязок в этих тестах не происходит).
        var assistant = _personas.Create(_ownerId, "Личный ассистент", null, null, null, null, null,
            PersonaScope.Global, null, null, null, false);
        _assistantId = assistant.Id;
        _users.SetDefaultPersona(_ownerId, _assistantId);

        var wkStore = new WorkspaceKnowledgeStore(_config);
        var knowledge = new KnowledgeService(new Mock<IHttpClientFactory>().Object,
            Microsoft.Extensions.Options.Options.Create(new DifyOptions()), wkStore);
        var notesSvc = new NotesService(_projects, _config, NullLogger<NotesService>.Instance);
        var notesKb = new NotesKnowledgeService(knowledge, notesSvc, _users, _config,
            NullLogger<NotesKnowledgeService>.Instance);
        var bindings = new PersonaBindingsService(_personas, _projects, wkStore, knowledge,
            new SkillsService(), _users, _config, NullLogger<PersonaBindingsService>.Instance,
            notes: notesSvc, notesKb: notesKb);
        var provisioner = new DefaultAssistantProvisioner(_users, _personas, bindings,
            new TestSessionBroadcaster(), NullLogger<DefaultAssistantProvisioner>.Instance);

        var llmProviders = new LlmProviderRegistry(_config);
        var subPool = new ClaudeSubscriptionPool(_config);
        var adapters = new LlmSessionAdapterFactory(_config,
            new AgentPromptSourceAdapter(new SkillsService()),
            new WorkspaceDatasetLookup(wkStore), llmProviders, subPool);
        var jwt = new JwtService(_config, _users, NullLogger<JwtService>.Instance);
        var server = new Mock<Microsoft.AspNetCore.Hosting.Server.IServer>();
        server.Setup(s => s.Features).Returns(new Microsoft.AspNetCore.Http.Features.FeatureCollection());
        var sandbox = new ClaudeHomeServer.Services.Execution.SandboxManager(_config,
            NullLogger<ClaudeHomeServer.Services.Execution.SandboxManager>.Instance);
        _host = SessionCoreTestHost.Build(_tempDir, s =>
        {
            s.AddSingleton<ProjectManager>(_projects);
            s.AddSingleton<ChatHistoryService>(new ChatHistoryService(_config));
            s.AddSingleton<IConfiguration>(_config);
            s.AddSingleton<ILlmSessionAdapterFactory>(adapters);
            s.AddSingleton<FalCostService>(new FalCostService(new Mock<IHttpClientFactory>().Object, _config));
            s.AddSingleton(new UsageService(_config));
            s.AddSingleton<AppSettingsService>(_appSettings);
            s.AddSingleton<UserStore>(_users);
            s.AddSingleton<JwtService>(jwt);
            s.AddSingleton<Microsoft.AspNetCore.Hosting.Server.IServer>(server.Object);
            s.AddSingleton<LlmProviderRegistry>(llmProviders);
            s.AddSingleton<FeatureFlagService>(new FeatureFlagService(_users));
            s.AddSingleton<PersonaManager>(_personas);
            s.AddSingleton<PersonaBindingsService>(bindings);
            s.AddSingleton<ClaudeSubscriptionPool>(subPool);
            s.AddSingleton<ILogger<SessionManager>>(NullLogger<SessionManager>.Instance);
            s.AddSingleton<ClaudeHomeServer.Services.Execution.ILauncherFactory>(TestLauncherFactory.Instance);
            s.AddSingleton<ClaudeHomeServer.Services.Execution.SandboxManager>(sandbox);
            s.AddSingleton<ISessionBroadcaster>(new TestSessionBroadcaster());
            // Перекрытие дефолта SessionCoreTestHost: тот же экземпляр, что стоит в тулсете
            s.AddSingleton(assignments);
            // Единый предикат B1 (LlmProviderAvailability.IsAllowedInProject): боевая
            // регистрация — в слое Llm (LlmSubsystem), тестовый контейнер её не поднимает.
            // Без неё гейт CreateAsync — no-op (availability == null), и тесты локального
            // проекта (дефект beed4992) теряют смысл
            s.AddSingleton(sp => new LlmProviderAvailability(
                sp.GetRequiredService<LlmProviderRegistry>(),
                sp.GetRequiredService<ClaudeSubscriptionPool>(),
                sp.GetRequiredService<IConfiguration>()));
        });
        _sessions = _host.Manager;

        // access и гейт актора — настоящие: chats_create OwnerOnly, у владельца права есть
        // (образец McpChatsPrivateVisibilityTests); рамка Wide — сужение зоны не мешает
        var access = new ProjectAccessService(_projects, _sessions, null);
        var frames = new WideFrame();
        _toolset = new WorkspaceToolset(
            _projects, null!, _sessions, _personas, null!, null!, null!, null!, null!, null!,
            null!, null!, _users, null!, null!,
            null!, provisioner, null!, null!, null!,
            access, frames, _actors, new ActorRightGate(_actors, access, frames),
            assignments: assignments);
    }

    public void Dispose()
    {
        _host.Dispose();
        Helpers.TestFs.DeleteDirectoryResilient(_tempDir);
    }

    private static void WriteSessions(string path, IEnumerable<Session> sessions) =>
        File.WriteAllText(path, JsonSerializer.Serialize(sessions.ToList()));

    private Persona CreateProjectPersona(string name, string? model, string? effort) =>
        _personas.Create(_ownerId, name, null, null, null, model, effort,
            PersonaScope.Project, _projectId, null, null, false);

    private Persona CreateGlobalPersona(string name, string? model, string? effort) =>
        _personas.Create(_ownerId, name, null, null, null, model, effort,
            PersonaScope.Global, null, null, null, false);

    // Рамка Wide — широкая рамка хода: зона плана не сужается до проекта чата-вызывателя
    private sealed class WideFrame : ITurnFrameSource
    {
        public TurnFrameKind Frame(string? sessionId, string ownerId) => TurnFrameKind.Wide;
    }

    // Реестр актора — подмена живого ядра: ход владельца (chats_create — OwnerOnly)
    private sealed class Actors : ITurnActorRegistry
    {
        public ConcurrentDictionary<string, string?> Map { get; } = new();
        public string? Actor(string sessionId, string ownerId) => Map.GetValueOrDefault(sessionId);
    }

    private async Task<McpToolCallResult> CallCreateAsync(JsonObject args)
    {
        _actors.Map[CallerChatId] = _ownerId;
        return await _toolset.CallAsync("chats_create", args,
            new McpToolCallContext(_ownerId, CallerChatId, CallerChatId), CancellationToken.None);
    }

    private async Task<McpToolCallResult> CallUpdateAsync(string sessionId, string name)
    {
        _actors.Map[CallerChatId] = _ownerId;
        return await _toolset.CallAsync("chats_update",
            new JsonObject { ["sessionId"] = sessionId, ["name"] = name },
            new McpToolCallContext(_ownerId, CallerChatId, CallerChatId), CancellationToken.None);
    }

    // Созданный чат — из стора, а не из ответа тулсета: проверяется состояние хранилища
    private Session CreatedChat(McpToolCallResult result)
    {
        result.IsError.Should().BeFalse("вызов: {0}", result.Text);
        var id = JsonSerializer.Deserialize<JsonElement>(result.Text).GetProperty("id").GetString()!;
        return _sessions.GetById(id)!;
    }

    // ── явный personaId: модель и усилие из штатного маршрута ────────────────────────────

    [Fact]
    public async Task ПроектныйЧатСЯвнойПерсоной_МодельИУсилиеИзЕёМаршрута()
    {
        var target = CreateProjectPersona("Маршрутная-проектная", PersonaModel, PersonaEffort);

        var chat = CreatedChat(await CallCreateAsync(new JsonObject
            { ["projectId"] = _projectId, ["personaId"] = target.Id }));

        chat.PersonaId.Should().Be(target.Id);
        chat.ProjectId.Should().Be(_projectId);
        chat.Model.Should().Be(PersonaModel,
            "модель персоны сильнее дефолта места (до правки здесь был glm-5.2)");
        chat.Effort.Should().Be(PersonaEffort,
            "сырое усилие маршрута персоны едет в Session.Effort (до правки — null)");
        chat.Mode.Should().Be(ClaudeMode.AcceptEdits, "режим чата прежний");
    }

    [Fact]
    public async Task ЧатВнеПроектаСЯвнойПерсоной_МодельИУсилиеИзЕёМаршрута()
    {
        var target = CreateGlobalPersona("Маршрутная-личная", PersonaModel, PersonaEffort);

        var chat = CreatedChat(await CallCreateAsync(new JsonObject { ["personaId"] = target.Id }));

        chat.PersonaId.Should().Be(target.Id);
        chat.ProjectId.Should().BeNull("личная ветка — чат вне проекта");
        chat.Model.Should().Be(PersonaModel, "модель персоны вместо дефолта места");
        chat.Effort.Should().Be(PersonaEffort, "сырое усилие персоны (до правки — null)");
        chat.Mode.Should().Be(ClaudeMode.AcceptEdits, "режим чата прежний");
    }

    [Fact]
    public async Task ЯвнаяМодельСЯвнойПерсоной_НеЗатираетсяМаршрутом()
    {
        var target = CreateProjectPersona("Маршрутная-с-выбором", PersonaModel, PersonaEffort);

        var chat = CreatedChat(await CallCreateAsync(new JsonObject
            { ["projectId"] = _projectId, ["personaId"] = target.Id, ["model"] = ExplicitModel }));

        chat.Model.Should().Be(ExplicitModel, "явный выбор человека сильнее модели персоны");
        chat.Effort.Should().Be(PersonaEffort, "усилие всё равно из маршрута персоны");
    }

    // ── без явной персоны поведение прежнее (граница применимости патча) ─────────────────

    [Fact]
    public async Task БезПерсоныПроектныйЧат_РуководительЕгоМаршрутНеПрименяется()
    {
        // Граница патча: маршрут применяется только к ЯВНОМУ personaId. Руководитель проекта
        // (fallback) и провижн ассистента остаются на дефолте места — поведение прежнее.
        var lead = CreateProjectPersona("Руководитель-маршрут", "lead-model", "medium");
        _projects.SetDefaultPersona(_projectId, lead.Id);

        var chat = CreatedChat(await CallCreateAsync(new JsonObject { ["projectId"] = _projectId }));

        chat.PersonaId.Should().Be(lead.Id, "руководитель резолвится как прежде");
        chat.Model.Should().Be(SlotModel, "без явной персоны действует дефолт места");
        chat.Effort.Should().BeNull("маршрут руководителя в эту ветку не применяется");
    }

    [Fact]
    public async Task БезПерсоныЛичныйЧат_ПровижнАссистентаПрежний()
    {
        var chat = CreatedChat(await CallCreateAsync(new JsonObject()));

        chat.PersonaId.Should().Be(_assistantId, "провижн возвращает дефолтного ассистента");
        chat.ProjectId.Should().BeNull();
        chat.Model.Should().Be(SlotModel, "дефолт места — как прежде");
        chat.Effort.Should().BeNull();
    }

    // ── сохранение усилия и модели при последующей реакции ───────────────────────────────

    [Fact]
    public async Task ПоследующаяРеакция_ПереименованиеИПовторноеНазначение_НеТеряютМодельИУсилие()
    {
        var target = CreateProjectPersona("Маршрутная-после", PersonaModel, PersonaEffort);
        var chat = CreatedChat(await CallCreateAsync(new JsonObject
            { ["projectId"] = _projectId, ["personaId"] = target.Id }));

        // Последующая MCP-операция — переименование (chats_update → UpdateAsync с model:null,
        // effort:null): PATCH-семантика — незаданные поля не трогает
        var upd = await CallUpdateAsync(chat.Id, "Новое имя");
        upd.IsError.Should().BeFalse("вызов: {0}", upd.Text);
        var renamed = _sessions.GetById(chat.Id)!;
        renamed.Name.Should().Be("Новое имя");
        renamed.Model.Should().Be(PersonaModel, "модель не передавалась — не тронута");
        renamed.Effort.Should().Be(PersonaEffort, "усилие не передавалось — не тронуто");

        // Последующее назначение той же персоны (SwitchSpeaker): ячейка маршрута не пуста —
        // ?? оставляет то же значение, чат не теряет ни модель, ни усилие
        var switched = _sessions.SetPersona(chat.Id, _ownerId, target.Id);
        switched!.Model.Should().Be(PersonaModel);
        switched.Effort.Should().Be(PersonaEffort, "сырое усилие сохраняется при повторном назначении");
    }

    // ── локальный проект: маршрут персоны — НЕявный выбор (дефект beed4992) ────────────────

    private Project MkLocalProject(string suffix) =>
        _projects.CreateLocal("LOC-" + suffix, "/home/dev/ccs-local-" + suffix, _ownerId, "dev-1");

    private (Project Project, Persona Persona) MkLocalProjectWithPersona(string suffix, string model)
    {
        var project = MkLocalProject(suffix);
        var persona = _personas.Create(_ownerId, "Маршрутная-" + suffix, null, null, null,
            model, PersonaEffort, PersonaScope.Project, project.Id, null, null, false);
        return (project, persona);
    }

    [Fact]
    public async Task ЛокальныйПроект_МСПЧатСПерсонойЗапрещённогоПровайдера_НеОтклоняетсяИРавенUI()
    {
        // Маршрутная модель персоны — запрещённый провайдер локального проекта. Модель персоны
        // НЕявная (комментарий гейта в CreateAsync: «назначение места и модель персоны —
        // неявные»): маршрут едет отдельным признаком personaRouteModel, B3-гейт его не видит.
        // До правки (fd557bea2 → сведение с f0723cefd) маршрут подмешивался в `model` —
        // chats_create отвечал «Провайдер запрещён в локальных проектах», а чат из UI
        // (CreatePersonaChatAsync, гейтов не спрашивает) создавался — расхождение UI/MCP
        var (project, target) = MkLocalProjectWithPersona("запрещённый", ForbiddenModel);

        var chat = CreatedChat(await CallCreateAsync(new JsonObject
            { ["projectId"] = project.Id, ["personaId"] = target.Id }));

        chat.ProjectId.Should().Be(project.Id);
        chat.Model.Should().Be(ForbiddenModel, "маршрутная модель — неявная, гейт B3 её не ловит");
        chat.Effort.Should().Be(PersonaEffort, "усилие маршрута едет прежним путём (параметр effort)");

        // Паритет UI: фабрика чата от лица персоны даёт ту же пару — без отказа
        var uiChat = await _sessions.CreatePersonaChatAsync(_ownerId, target.Id, ClaudeMode.AcceptEdits);
        uiChat.Model.Should().Be(chat.Model, "UI и MCP ведут себя одинаково");
        uiChat.Effort.Should().Be(chat.Effort, "усилие одинаково");
    }

    [Fact]
    public async Task ЛокальныйПроект_ЯвнаяЗапрещённаяМодельВсёЕщёОтклоняетсяГейтом()
    {
        // Контроль обратного: отдельный признак не отключил B3 — ЯВНЫЙ выбор человека
        // (аргумент model) на запрещённую модель в локальном проекте отклоняется, как и было
        // в мастер-ветке (ProjectAdmissionWritePathsTests)
        var (project, target) = MkLocalProjectWithPersona("явная-запрещённая", PersonaModel);

        var result = await CallCreateAsync(new JsonObject
            { ["projectId"] = project.Id, ["personaId"] = target.Id, ["model"] = ForbiddenModel });

        result.IsError.Should().BeTrue("явный выбор — гейт B3 спрашивается");
        result.Text.Should().Contain("запрещён", "отказ — текстом мастер-ветки");
    }

    [Fact]
    public async Task ЛичнаяВеткаПроектнойПерсоной_ЧатЕдетВСвойПроектСМаршрутом()
    {
        // Маршрутизация И-6 из мастер-ветки (CreateChatAsync → рекурсия в проект персоны):
        // личная ветка chats_create с ПРОЕКТНОЙ персоной ведёт чат в её проект, а маршрут
        // персоны доезжает туда через personaRouteModel (неявный — гейт рекурсии не ловит)
        var target = CreateProjectPersona("Маршрутная-в-свой-проект", PersonaModel, PersonaEffort);

        var chat = CreatedChat(await CallCreateAsync(new JsonObject { ["personaId"] = target.Id }));

        chat.ProjectId.Should().Be(_projectId, "проектная персона не создаёт чат вне своего проекта (И-6)");
        chat.Model.Should().Be(PersonaModel, "маршрут доехал через рекурсию отдельным признаком");
        chat.Effort.Should().Be(PersonaEffort, "усилие маршрута не потеряно в рекурсии");
    }
}