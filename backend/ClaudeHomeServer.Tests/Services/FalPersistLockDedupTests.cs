using Microsoft.Extensions.DependencyInjection;
using ClaudeHomeServer.Services.Composition;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Protocol;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.Knowledge;
using ClaudeHomeServer.Services.Llm;
using ClaudeHomeServer.Services.Notes;
using ClaudeHomeServer.Services.Skills;
using ClaudeHomeServer.Services.Spend;
using ClaudeHomeServer.Services.Tasks;
using ClaudeHomeServer.Tests.Helpers;
using FluentAssertions;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;
using Moq;

namespace ClaudeHomeServer.Tests.Services;

// Тестовый дубль ChatHistoryService: вставляет await Task.Yield() между LoadAsync и
// SaveAsync. Без этого ChatHistoryService синхронен (Task.FromResult/Task.CompletedTask),
// и Task.WhenAll над несколькими публикациями выполняет их инлайн последовательно —
// тест на конкурентность видит зелёное даже при полностью снятом _falPersistLock,
// потому что гонки физически нет. Yield даёт планировщику шанс переключить потоки
// ровно в том окне, где в проде происходит переключение контекста.
internal sealed class YieldingChatHistoryService : ChatHistoryService
{
    public YieldingChatHistoryService(IConfiguration config) : base(config) { }

    public override async Task<List<StoredMessage>> LoadAsync(string claudeSessionId)
    {
        var result = await base.LoadAsync(claudeSessionId);
        await Task.Yield();
        return result;
    }
}

// Консолидация _falPersistLock (этап 4, волна 2→3): все внеходовые операции над историей
// теперь идут через WithFalPersistLockAsync, общий шов для дедупа
// AppendIfNotDuplicateStoredNoLockAsync. Тесты ниже ловят нарушение инварианта «двойной
// клик применился ровно один раз» под РЕАЛЬНОЙ конкуренцией (yield между Load/Save
// создаёт окно гонки; без него Task.WhenAll над синхронными операциями выполнит их
// инлайн и не увидит проблемы).
public class FalPersistLockDedupTests : IDisposable
{
    private readonly string _dir;
    private readonly SessionManager _sessions;
    private readonly UserStore _userStore;
    private readonly ProjectManager _projectManager;
    private readonly YieldingChatHistoryService _history;
    private readonly TestSessionBroadcaster _broadcaster = new();

    public FalPersistLockDedupTests()
    {
        _dir = Path.Combine(Path.GetTempPath(), "fal_persist_lock_" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(_dir);

        var config = new ConfigurationBuilder()
            .AddInMemoryCollection(new Dictionary<string, string?>
            {
                ["DataPath"] = Path.Combine(_dir, "projects.json"),
                ["Glif:McpToken"] = "glif-test-token",
            })
            .Build();

        _userStore = new UserStore(config, new ClaudeHomeServer.Tests.Helpers.FakeHostEnvironment(), NullLogger<UserStore>.Instance);
        var appSettings = new AppSettingsService(config);
        _projectManager = new ProjectManager(config, _userStore, appSettings);
        var personas = new PersonaManager(config);
        var tasks = new TaskManager(config, personas: personas);
        _history = new YieldingChatHistoryService(config);

        var llmProviders = new ClaudeHomeServer.Services.Llm.LlmProviderRegistry(config);
        var subPool = new ClaudeSubscriptionPool(config);
        var adapters = new ClaudeHomeServer.Services.Llm.LlmSessionAdapterFactory(
            config, new AgentPromptSourceAdapter(new SkillsService()), new WorkspaceDatasetLookup(new WorkspaceKnowledgeStore(config)), llmProviders, subPool);
        var falCost = new FalCostService(new Mock<IHttpClientFactory>().Object, config);
        var glif = new GlifAccountService(new Mock<IHttpClientFactory>().Object, config);
        var usage = new UsageService(config);
        var jwt = new JwtService(config, _userStore, NullLogger<JwtService>.Instance);
        var server = new Mock<Microsoft.AspNetCore.Hosting.Server.IServer>();
        server.Setup(s => s.Features).Returns(new Microsoft.AspNetCore.Http.Features.FeatureCollection());
        var wkStore = new WorkspaceKnowledgeStore(config);
        var knowledge = new KnowledgeService(new Mock<IHttpClientFactory>().Object,
            Microsoft.Extensions.Options.Options.Create(new DifyOptions()), wkStore);
        var flags = new FeatureFlagService(_userStore);
        var notesSvc = new NotesService(_projectManager, config, NullLogger<NotesService>.Instance);
        var notesKb = new NotesKnowledgeService(knowledge, notesSvc, _userStore, config,
            NullLogger<NotesKnowledgeService>.Instance);
        var bindings = new PersonaBindingsService(personas, _projectManager, wkStore,
            knowledge, new SkillsService(), _userStore, config, NullLogger<PersonaBindingsService>.Instance, notes: notesSvc, notesKb: notesKb);
        var sandbox = new ClaudeHomeServer.Services.Execution.SandboxManager(config,
            NullLogger<ClaudeHomeServer.Services.Execution.SandboxManager>.Instance);
        var spend = new SpendStore(Path.Combine(_dir, "spend"), detailDays: 30);

        _sessions = SessionCoreTestHost.Build(_dir, s =>
        {
            s.AddSingleton<global::ClaudeHomeServer.Services.ProjectManager>(_projectManager);
            s.AddSingleton<global::ClaudeHomeServer.Services.ChatHistoryService>(_history);
            s.AddSingleton<global::Microsoft.Extensions.Configuration.IConfiguration>(config);
            s.AddSingleton<global::ClaudeHomeServer.Services.Llm.ILlmSessionAdapterFactory>(adapters);
            s.AddSingleton<global::ClaudeHomeServer.Services.FalCostService>(falCost);
            s.AddSingleton<global::ClaudeHomeServer.Services.Llm.UsageService>(usage);
            s.AddSingleton<global::ClaudeHomeServer.Services.AppSettingsService>(appSettings);
            s.AddSingleton<global::ClaudeHomeServer.Services.UserStore>(_userStore);
            s.AddSingleton<global::ClaudeHomeServer.Services.JwtService>(jwt);
            s.AddSingleton<global::Microsoft.AspNetCore.Hosting.Server.IServer>(server.Object);
            s.AddSingleton<global::ClaudeHomeServer.Services.Llm.LlmProviderRegistry>(llmProviders);
            s.AddSingleton<global::ClaudeHomeServer.Services.FeatureFlagService>(flags);
            s.AddSingleton<global::ClaudeHomeServer.Services.PersonaManager>(personas);
            s.AddSingleton<global::ClaudeHomeServer.Services.PersonaBindingsService>(bindings);
            s.AddSingleton<global::ClaudeHomeServer.Services.Llm.ClaudeSubscriptionPool>(subPool);
            s.AddSingleton<global::Microsoft.Extensions.Logging.ILogger<ClaudeHomeServer.Services.SessionManager>>(NullLogger<SessionManager>.Instance);
            s.AddSingleton<global::ClaudeHomeServer.Services.Execution.ILauncherFactory>(TestLauncherFactory.Instance);
            s.AddSingleton<global::ClaudeHomeServer.Services.Execution.SandboxManager>(sandbox);
            s.AddSingleton<global::ClaudeHomeServer.Services.Composition.ISessionBroadcaster>(_broadcaster);
            s.AddSingleton<global::ClaudeHomeServer.Services.Spend.ISpendCollector>(spend);
            s.AddSingleton<global::ClaudeHomeServer.Services.GlifAccountService>(glif);
        }).Manager;
    }

    public void Dispose()
    {
        try { Directory.Delete(_dir, recursive: true); } catch { }
    }

    [Fact]
    public async Task PublishGlifCostAsync_ДесятьПараллельныхПубликацийОдногоJob_ДаютРовноОднуЗапись()
    {
        var user = _userStore.Add("lock-user", "pw-123456", "user");
        var projDir = Directory.CreateDirectory(Path.Combine(_dir, "proj_lock")).FullName;
        var project = _projectManager.Create("Lock", projDir, user.Id, user.Username);
        var session = await _sessions.CreateAsync(project.Id, ClaudeMode.Auto, resumeSessionId: "cs-lock-glif-1");

        // CreateAsync инициализирует Accumulator (с собственным внутренним локом), и
        // PublishGlifCostAsync предпочтёт его дисковой ветке. Сбрасываем Accumulator в null
        // через рефлексию, чтобы тест пробежал именно по дисковой ветке через WithFalPersistLockAsync
        // и AppendIfNotDuplicateStoredNoLockAsync — то есть по тому пути, который защищает _falPersistLock.
        ClearAccumulator(session.Id);

        var msg = new GlifCostMessage("job-concurrent-1", "image", 1, 1.0, "model_x");

        // Десять одновременных публикаций одного и того же job_id. Без _falPersistLock
        // yield-окно между Load и Save даёт всем десяти прочитать пустую историю: каждая
        // считает себя первой, дописывает запись и рассылает свой broadcast. В файле
        // после гонки остаётся запись последнего SaveAsync, а в эфир уходит до десяти
        // GlifCostMessage вместо одного — на этом тест и краснеет без лока.
        var tasks = Enumerable.Range(0, 10)
            .Select(_ => _sessions.PublishGlifCostAsync(session.Id, msg))
            .ToArray();
        await Task.WhenAll(tasks);

        var history = await _history.LoadAsync(session.ClaudeSessionId!);
        history.OfType<StoredGlifCostMessage>().Should().HaveCount(1);
        _broadcaster.Session.Select(t => t.Message).OfType<GlifCostMessage>().Should().HaveCount(1);
    }

    [Fact]
    public async Task AppendStoredAsync_ДесятьПараллельныхЗаписейРазныхСообщений_ДаютРовноДесять()
    {
        var user = _userStore.Add("append-user", "pw-123456", "user");
        var projDir = Directory.CreateDirectory(Path.Combine(_dir, "proj_append")).FullName;
        var project = _projectManager.Create("Append", projDir, user.Id, user.Username);
        var session = await _sessions.CreateAsync(project.Id, ClaudeMode.Auto, resumeSessionId: "cs-lock-append-1");

        // Сбрасываем Accumulator, чтобы пройти через дисковую ветку AppendStoredAsync.
        ClearAccumulator(session.Id);

        // Десять параллельных добавлений РАЗНЫХ сообщений под _falPersistLock. Без лока
        // yield-окно даёт всем десяти увидеть пустую историю в начале: каждый добавляет
        // свой текст в локальный список, и последний SaveAsync перетирает остальные — в
        // файле остаётся ровно одно сообщение, не десять. Тест ловит регрессию «лок не
        // сериализует доступ к файлу», если AppendStoredAsync когда-нибудь начнёт брать
        // лок в обход WithFalPersistLockAsync / AppendIfNotDuplicateStoredNoLockAsync.
        var tasks = Enumerable.Range(0, 10)
            .Select(i => _sessions.AppendStoredAsync(
                session.Id,
                new StoredTextMessage($"concurrent-append-payload-{i}"),
                new UserMessageMessage($"concurrent-append-payload-{i}", null, null, true, null, null)))
            .ToArray();
        await Task.WhenAll(tasks);

        var history = await _history.LoadAsync(session.ClaudeSessionId!);
        history.OfType<StoredTextMessage>().Should().HaveCount(10);
        for (var i = 0; i < 10; i++)
            history.OfType<StoredTextMessage>().Select(m => m.Text)
                .Should().Contain($"concurrent-append-payload-{i}");
    }

    // AppendStoredOnceAsync (B2, разрез 6c51a42a §4): десять параллельных записей ОДНОГО
    // featureId идут под тем же _falPersistLock — ровно одна запись и ровно одна живая
    // карточка, остальные девять получают Duplicate. Без лока yield-окно дало бы всем десяти
    // пустую историю на старте: каждая посчитала бы себя первой и послала свой broadcast —
    // в ленте было бы десять карточек одной фичи.
    [Fact]
    public async Task AppendStoredOnceAsync_ДесятьПараллельныхОдногоFeatureId_ОднаЗаписьИОдинLive()
    {
        var user = _userStore.Add("ao-conc-user", "pw-123456", "user");
        var projDir = Directory.CreateDirectory(Path.Combine(_dir, "proj_ao_conc")).FullName;
        var project = _projectManager.Create("AoConc", projDir, user.Id, user.Username);
        var session = await _sessions.CreateAsync(project.Id, ClaudeMode.Auto, resumeSessionId: "cs-ao-conc-1");
        ClearAccumulator(session.Id);

        var calls = Enumerable.Range(0, 10)
            .Select(_ => _sessions.AppendStoredOnceAsync(
                session.Id,
                new StoredFeatureWorkflowConfirmedMessage
                {
                    FeatureId = "f-conc", FeatureTitle = "Фича", TemplateId = "builtin-full-cycle",
                    TemplateName = "Полный цикл", ConfirmationSource = "model", Timestamp = 1_700_000_000_000,
                },
                new FeatureWorkflowConfirmedMessage("f-conc", null, "Фича", "builtin-full-cycle",
                    "Полный цикл", [], "model", 1_700_000_000_000),
                m => m is StoredFeatureWorkflowConfirmedMessage c && c.FeatureId == "f-conc"))
            .ToArray();
        var results = await Task.WhenAll(calls);

        results.Count(r => r == ClaudeHomeServer.Services.Sessions.AppendStoredOnceResult.Added)
            .Should().Be(1, "одна запись на фичу — дедуп и лок сериализуют ветку Load→Save");
        results.Count(r => r == ClaudeHomeServer.Services.Sessions.AppendStoredOnceResult.Duplicate)
            .Should().Be(9);
        (await _history.LoadAsync(session.ClaudeSessionId!))
            .OfType<StoredFeatureWorkflowConfirmedMessage>().Should().HaveCount(1);
        _broadcaster.Session.Select(t => t.Message).OfType<FeatureWorkflowConfirmedMessage>()
            .Should().HaveCount(1, "живая карточка — только у победителя записи");
    }

    // Ход оборван раньше конца прогона тестов: аккумулятора уже нет, а финальный снимок
    // этапов («✕ сборка») и итог дописываются в сохранённую историю по toolUseId — карточка
    // «прервано · сборка» переживает F5. Промежуточный снимок без аккумулятора не пишется
    [Fact]
    public async Task RecordToolStagesAsync_БезАккумулятора_ДописываетФинальныйСнимокВИсторию()
    {
        var user = _userStore.Add("stages-user", "pw-123456", "user");
        var projDir = Directory.CreateDirectory(Path.Combine(_dir, "proj_stages")).FullName;
        var project = _projectManager.Create("Stages", projDir, user.Id, user.Username);
        var session = await _sessions.CreateAsync(project.Id, ClaudeMode.Auto, resumeSessionId: "cs-stages-1");
        await _history.SaveAsync(session.ClaudeSessionId!,
            [new StoredToolUseMessage { Id = "t1", Name = "mcp__tests__run_tests" }]);
        ClearAccumulator(session.Id);

        await _sessions.RecordToolStagesAsync(session.Id, "t1",
            [new ToolStage("build", "сборка", 1_000)], null, persist: false);
        (await _history.LoadAsync(session.ClaudeSessionId!)).OfType<StoredToolUseMessage>().Single()
            .Stages.Should().BeNull();

        var final = new ToolStage("build", "сборка", 1_000, 71_000, Failed: true);
        await _sessions.RecordToolStagesAsync(session.Id, "t1", [final], null, persist: true);

        (await _history.LoadAsync(session.ClaudeSessionId!)).OfType<StoredToolUseMessage>().Single()
            .Stages.Should().Equal(final);
    }

    // Сбрасывает Accumulator в null у записи SessionEntry — без этого CreateAsync
    // инициализирует Accumulator и Publish*/AppendStored используют его ветку
    // (у которой собственный внутренний лок). Сбрасывая Accumulator, заставляем
    // идти через дисковую ветку — ту, что защищена нашим _falPersistLock.
    private void ClearAccumulator(string sessionId)
    {
        var entriesField = typeof(SessionManager).GetProperty("_sessions",
            System.Reflection.BindingFlags.Instance | System.Reflection.BindingFlags.NonPublic);
        var entries = (System.Collections.IDictionary)entriesField!.GetValue(_sessions)!;
        var entry = entries[sessionId]!;
        var accProp = entry.GetType().GetField("Accumulator")!;
        accProp.SetValue(entry, null);
    }
}
