using ClaudeHomeServer.Models;
using ClaudeHomeServer.Protocol;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.Composition;
using ClaudeHomeServer.Services.Notes;
using ClaudeHomeServer.Services.Skills;
using ClaudeHomeServer.Services.Tasks;
using ClaudeHomeServer.Services.Knowledge;
using ClaudeHomeServer.Services.Llm;
using ClaudeHomeServer.Services.Team;
using ClaudeHomeServer.Tests.Helpers;
using FluentAssertions;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;
using Moq;
using ClaudeHomeServer.Services.Mcp.Http;
using ClaudeHomeServer.Services.Sessions;

namespace ClaudeHomeServer.Tests.Services;

// D1 · Исход обсуждения на сервере (ADR-043 §1.6). Обсуждающая механика (discuss, panel,
// consensus, interview, review, redteam, trace, sci) обязана кончиться исходом: фича заведена
// (`<team:outcome feature="{epicId}"/>` либо факт tasks_start_feature в ходе) или явный отказ
// (`<team:outcome declined>причина</team:outcome>`). Нет исхода — конец хода механики ставит
// карточку DiscussionOutcome («Завести фичу» / «Не пошло»); молча обсуждение не кончается.
//
// Покрыто:
//  1. разбор маркера (feature/declined), код-блок — цитата, не исход (чистые тесты парсера);
//  2. конец хода без исхода → ровно одна карточка; дублированный конец хода → 1 карточка (CAS);
//  3. факт tasks_start_feature в ходе → карточки нет;
//  4. маркер исхода в ходе → карточки нет.
public class TeamDiscussionOutcomeTests : IDisposable
{
    private readonly string _dir;
    private readonly TaskManager _tasks;
    private readonly ProjectManager _projects;
    private readonly PersonaManager _personas;
    private readonly SessionManager _sessions;
    private readonly TestSessionBroadcaster _broadcaster = new();
    // Стор persisted-операций старта фичи (D1): факт «tasks_start_feature вызван в ходе».
    // Регистрируется в DI, чтобы SessionManager передал его вертикали (иначе _featureStarts null
    // и факт не находится). Путь — во временной папке теста.
    private readonly FeatureStartStore _featureStarts;

    private const string UserId = "user-1";
    private const string Username = "tester";

    public TeamDiscussionOutcomeTests()
    {
        _dir = Path.Combine(Path.GetTempPath(), "team_discussion_outcome_" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(_dir);
        var config = new ConfigurationBuilder()
            .AddInMemoryCollection(new Dictionary<string, string?>
            {
                ["DataPath"] = Path.Combine(_dir, "projects.json"),
            })
            .Build();

        var userStore = new UserStore(config, new Helpers.FakeHostEnvironment(), NullLogger<UserStore>.Instance);
        var appSettings = new AppSettingsService(config);
        _projects = new ProjectManager(config, userStore, appSettings);
        _personas = new PersonaManager(config);
        _tasks = new TaskManager(config, personas: _personas);
        _featureStarts = new FeatureStartStore(Path.Combine(_dir, "feature-starts.json"));
        _sessions = CreateSessionManager(config, userStore, appSettings);
        _sessions.GetTaskTitle = id => _tasks.GetById(id)?.Title;
    }

    public void Dispose()
    {
        _sessions.KillAllProcesses();
        Helpers.TestFs.DeleteDirectoryResilient(_dir);
        GC.SuppressFinalize(this);
    }

    private SessionManager CreateSessionManager(IConfiguration config, UserStore userStore,
        AppSettingsService appSettings)
    {
        var llmProviders = new LlmProviderRegistry(config);
        var subPool = new ClaudeSubscriptionPool(config);
        var adapters = new LlmSessionAdapterFactory(
            config, new AgentPromptSourceAdapter(new SkillsService()),
            new WorkspaceDatasetLookup(new WorkspaceKnowledgeStore(config)), llmProviders, subPool);
        var falCost = new FalCostService(new Mock<IHttpClientFactory>().Object, config);
        var usage = new UsageService(config);
        var jwt = new JwtService(config, userStore, NullLogger<JwtService>.Instance);
        var server = new Mock<Microsoft.AspNetCore.Hosting.Server.IServer>();
        server.Setup(s => s.Features).Returns(new Microsoft.AspNetCore.Http.Features.FeatureCollection());
        var flags = new FeatureFlagService(userStore);
        var wkStore = new WorkspaceKnowledgeStore(config);
        var knowledge = new KnowledgeService(new Mock<IHttpClientFactory>().Object,
            Microsoft.Extensions.Options.Options.Create(new DifyOptions()), wkStore);
        var notesSvc = new NotesService(_projects, config, NullLogger<NotesService>.Instance);
        var notesKb = new NotesKnowledgeService(knowledge, notesSvc, userStore, config,
            NullLogger<NotesKnowledgeService>.Instance);
        var bindings = new PersonaBindingsService(_personas, _projects, wkStore,
            knowledge, new SkillsService(),
            userStore, config, NullLogger<PersonaBindingsService>.Instance,
            notes: notesSvc, notesKb: notesKb);
        var sandbox = new ClaudeHomeServer.Services.Execution.SandboxManager(config,
            NullLogger<ClaudeHomeServer.Services.Execution.SandboxManager>.Instance);
        var history = new ChatHistoryService(config);
        var planning = new TeamPlanningService(_personas, new StubPlanner(() => "{}"));
        return SessionCoreTestHost.Build(_dir, s =>
        {
            s.AddSingleton<global::ClaudeHomeServer.Services.ProjectManager>(_projects);
            s.AddSingleton<global::ClaudeHomeServer.Services.ChatHistoryService>(history);
            s.AddSingleton<global::Microsoft.Extensions.Configuration.IConfiguration>(config);
            s.AddSingleton<global::ClaudeHomeServer.Services.Llm.ILlmSessionAdapterFactory>(adapters);
            s.AddSingleton<global::ClaudeHomeServer.Services.FalCostService>(falCost);
            s.AddSingleton<global::ClaudeHomeServer.Services.Llm.UsageService>(usage);
            s.AddSingleton<global::ClaudeHomeServer.Services.AppSettingsService>(appSettings);
            s.AddSingleton<global::ClaudeHomeServer.Services.UserStore>(userStore);
            s.AddSingleton<global::ClaudeHomeServer.Services.JwtService>(jwt);
            s.AddSingleton<global::Microsoft.AspNetCore.Hosting.Server.IServer>(server.Object);
            s.AddSingleton<global::ClaudeHomeServer.Services.Llm.LlmProviderRegistry>(llmProviders);
            s.AddSingleton<global::ClaudeHomeServer.Services.FeatureFlagService>(flags);
            s.AddSingleton<global::ClaudeHomeServer.Services.PersonaManager>(_personas);
            s.AddSingleton<global::ClaudeHomeServer.Services.PersonaBindingsService>(bindings);
            s.AddSingleton<global::ClaudeHomeServer.Services.Llm.ClaudeSubscriptionPool>(subPool);
            s.AddSingleton<global::Microsoft.Extensions.Logging.ILogger<ClaudeHomeServer.Services.SessionManager>>(NullLogger<SessionManager>.Instance);
            s.AddSingleton<global::ClaudeHomeServer.Services.Execution.ILauncherFactory>(TestLauncherFactory.Instance);
            s.AddSingleton<global::ClaudeHomeServer.Services.Execution.SandboxManager>(sandbox);
            s.AddSingleton<global::ClaudeHomeServer.Services.Team.TeamPlanningService>(planning);
            s.AddSingleton<global::ClaudeHomeServer.Services.Tasks.TaskManager>(_tasks);
            s.AddSingleton<global::ClaudeHomeServer.Services.Composition.ISessionBroadcaster>(_broadcaster);
            // D1: стор старта фичи — факт tasks_start_feature для исхода обсуждения
            s.AddSingleton(_featureStarts);
        }).Manager;
    }

    // Штаб с включённым режимом в Planning — достаточно одного чата-штаба, без плана и волны
    private async Task<Session> MakeStabAsync(string name)
    {
        var dir = Path.Combine(_dir, name);
        Directory.CreateDirectory(dir);
        var project = _projects.Create(name, dir, UserId, Username);

        var coordinator = _personas.Create(UserId, "Алекс", "Тимлид",
            null, null, null, null, PersonaScope.Project, project.Id, null, null, memoryEnabled: false);
        // Исполнитель: SetTeamImplementAsync при null executorPersonaIds берёт исполнителей из
        // проекта; без второго персона «в команде проекта нет персон» (TeamEnableService)
        _personas.Create(UserId, "Денис", "Backend-разработчик",
            null, null, null, null, PersonaScope.Project, project.Id, null, null, memoryEnabled: false);

        var session = await _sessions.CreateAsync(project.Id, ClaudeMode.Auto,
            personaId: coordinator.Id);
        await _sessions.SetTeamImplementAsync(session.Id, enabled: true,
            coordinatorPersonaId: coordinator.Id, userId: UserId);
        return _sessions.GetById(session.Id)!;
    }

    private IReadOnlyList<TeamEscalation> OpenCards(Session stab) =>
        _sessions.ListOpenEscalationsAsync(stab.Id).GetAwaiter().GetResult();

    // === 1. Разбор маркера (чистые тесты парсера) ===

    [Fact]
    public void ParseDiscussionOutcome_ФичаЗаведена()
    {
        var outcome = TeamProtocolMarkers.ParseDiscussionOutcome(
            "Итог: завёл фичу. <team:outcome feature=\"epic-42\"/>");
        outcome.Should().NotBeNull();
        outcome!.Declined.Should().BeFalse();
        outcome.FeatureId.Should().Be("epic-42");
    }

    [Fact]
    public void ParseDiscussionOutcome_ЯвныйОтказ()
    {
        var outcome = TeamProtocolMarkers.ParseDiscussionOutcome(
            "Обсудили. <team:outcome declined>тема не нужна</team:outcome>");
        outcome.Should().NotBeNull();
        outcome!.Declined.Should().BeTrue();
        outcome.FeatureId.Should().BeNull();
        outcome.Text.Should().Be("тема не нужна");
    }

    [Fact]
    public void ParseDiscussionOutcome_КодБлокЭтоЦитатаНеИсход()
    {
        // Маркер внутри ```-блока — модель процитировала протокол, исход не засчитывается
        var text = "Вот так пишется маркер:\n```\n<team:outcome feature=\"epic-1\"/>\n<team:outcome declined>x</team:outcome>\n```\n";
        TeamProtocolMarkers.ParseDiscussionOutcome(text).Should().BeNull();
    }

    [Fact]
    public void ParseDiscussionOutcome_НетМаркераNull()
    {
        TeamProtocolMarkers.ParseDiscussionOutcome("Обычный итог обсуждения без маркера.").Should().BeNull();
    }

    [Theory]
    [InlineData("Обсуди со мной и командой вопрос: стоит ли", true)]
    [InlineData("/panel-of-experts {\"topic\":\"x\"}", true)]
    [InlineData("/oh-my-claudecode:ralplan \"тема\"", true)]
    [InlineData("/oh-my-claudecode:deep-interview --standard \"тема\"", true)]
    [InlineData("/review-consilium {\"target\":\"x\"}", true)]
    [InlineData("/red-team {\"target\":\"x\"}", true)]
    [InlineData("/oh-my-claudecode:trace \"тема\"", true)]
    [InlineData("/oh-my-claudecode:research \"тема\"", true)]     // sci — текущая команда
    [InlineData("/oh-my-claudecode:sciomc \"тема\"", true)]       // sci — старые ходы в истории
    [InlineData("/oh-my-claudecode:autopilot \"тема\"", false)]   // рабочая механика — не обсуждение
    [InlineData("/oh-my-claudecode:ultraqa x", false)]
    [InlineData("/oh-my-claudecode:verify тесты x", false)]       // qa — рабочая механика, не обсуждение
    [InlineData("/team-implement {\"task\":\"x\"}", false)]
    [InlineData("обычное сообщение", false)]
    public void IsDiscussionMechanic_ПрефиксыОбсуждающихМеханик(string text, bool expected) =>
        TeamProtocolMarkers.IsDiscussionMechanic(text).Should().Be(expected);

    // === 2. Конец хода без исхода → карточка; дубль → одна карточка (CAS) ===

    [Fact]
    public async Task КонецХодаБезИсхода_РовноОднаКарточка()
    {
        var stab = await MakeStabAsync("outcome-card");
        _sessions.MarkDiscussionTurn(stab.Id, turnSeq: 5, "Обсуди со мной и командой вопрос: стоит ли");

        await _sessions.HandleTeamTurnEndAsync(stab.Id, "Итог обсуждения: спорные аргументы", failed: false,
            turnSeq: 5);

        var cards = OpenCards(stab).Where(c => c.Kind == TeamEscalationKind.DiscussionOutcome).ToList();
        cards.Should().HaveCount(1, "конец хода механики без исхода ставит ровно одну карточку");
        cards[0].Actions.Select(a => a.Id).Should().Equal("startFeature", "decline");
    }

    [Fact]
    public async Task ДублированныйКонецХода_ОднаКарточка()
    {
        var stab = await MakeStabAsync("outcome-dup");
        _sessions.MarkDiscussionTurn(stab.Id, turnSeq: 7, "Обсуди со мной и командой вопрос: дубль");

        // Два вызова конца хода одного и того же хода: CAS (TryRemove по чату+ходу) пропускает
        // только первый — второй карточку не ставит. Мутация «снять CAS» (ContainsKey без
        // потребления) делает тест красным: обе публикации проходят.
        await _sessions.HandleTeamTurnEndAsync(stab.Id, "Итог обсуждения", failed: false, turnSeq: 7);
        await _sessions.HandleTeamTurnEndAsync(stab.Id, "Итог обсуждения", failed: false, turnSeq: 7);

        OpenCards(stab).Where(c => c.Kind == TeamEscalationKind.DiscussionOutcome).Should().HaveCount(1);
    }

    // === 3. Факт tasks_start_feature в ходе сильнее маркера и гасит карточку ===

    [Fact]
    public async Task ФактTasksStartFeatureВХодe_КарточкиНет()
    {
        var stab = await MakeStabAsync("outcome-fact");
        _sessions.MarkDiscussionTurn(stab.Id, turnSeq: 9, "Обсуди со мной и командой вопрос: факт");
        // Факт: persisted-операция старта фичи из этого чата, созданная не раньше начала хода
        _featureStarts.GetOrCreate("fact-key-1", UserId, () => new FeatureStartRecord
        {
            Key = "fact-key-1",
            TenantOwnerId = UserId,
            CallerSessionId = stab.Id,
            CreatedAt = DateTime.UtcNow,
        });

        await _sessions.HandleTeamTurnEndAsync(stab.Id, "Завёл фичу, но маркер не написал", failed: false,
            turnSeq: 9);

        OpenCards(stab).Where(c => c.Kind == TeamEscalationKind.DiscussionOutcome).Should().BeEmpty(
            "факт tasks_start_feature в ходе — исход достигнут, карточка не нужна");
    }

    // Заглушка планировщика: тесты не вызывают планирование, но SessionManager требует
    // ссылку на ICheapTextRunner в конструкторе
    private sealed class StubPlanner(Func<string> answer) : ICheapTextRunner
    {
        public bool UsesLocal(string actionKey) => false;
        public bool HasFreeRoute(string actionKey) => false;
        public bool HasRoute(string actionKey) => true;
        public string DescribeRoute(string actionKey, string? fallbackModel) => "claude";

        public Task<string> RunAsync(string actionKey, string prompt, string? fallbackModel = null,
            string? ownerId = null, object? jsonFormat = null, CancellationToken ct = default) =>
            Task.FromResult(answer());

        public Task<string?> RunLocalOrChosenAsync(string actionKey, string prompt, string? ownerId = null,
            object? jsonFormat = null, CancellationToken ct = default) => Task.FromResult<string?>(answer());

        public Task<OneShotResult> RunDetailedAsync(string actionKey, string prompt,
            string? fallbackModel = null, string? ownerId = null, TimeSpan? timeout = null,
            int? maxTokens = null, object? jsonFormat = null, CancellationToken ct = default) =>
            throw new NotSupportedException();
    }

    [Fact]
    public async Task ФактTasksStartFeatureПрошлыйХод_КарточкаЕсть()
    {
        var stab = await MakeStabAsync("outcome-fact-old");
        // Старая запись (фича стартовала раньше этого хода) — карточку гасить не должна
        _featureStarts.GetOrCreate("fact-key-old", UserId, () => new FeatureStartRecord
        {
            Key = "fact-key-old",
            TenantOwnerId = UserId,
            CallerSessionId = stab.Id,
            CreatedAt = DateTime.UtcNow.AddHours(-5),
        });
        _sessions.MarkDiscussionTurn(stab.Id, turnSeq: 11, "Обсуди со мной и командой вопрос: старый факт");

        await _sessions.HandleTeamTurnEndAsync(stab.Id, "Итог обсуждения", failed: false, turnSeq: 11);

        OpenCards(stab).Where(c => c.Kind == TeamEscalationKind.DiscussionOutcome).Should().HaveCount(1);
    }

    // === 4. Маркер исхода в ходе гасит карточку ===

    [Fact]
    public async Task МаркерФичаВХодe_КарточкиНет()
    {
        var stab = await MakeStabAsync("outcome-marker-feature");
        _sessions.MarkDiscussionTurn(stab.Id, turnSeq: 13, "Обсуди со мной и командой вопрос: маркер");

        await _sessions.HandleTeamTurnEndAsync(stab.Id,
            "Готово. <team:outcome feature=\"epic-77\"/>", failed: false, turnSeq: 13);

        OpenCards(stab).Where(c => c.Kind == TeamEscalationKind.DiscussionOutcome).Should().BeEmpty();
    }

    [Fact]
    public async Task МаркерОтказВХодe_КарточкиНет()
    {
        var stab = await MakeStabAsync("outcome-marker-declined");
        _sessions.MarkDiscussionTurn(stab.Id, turnSeq: 15, "Обсуди со мной и командой вопрос: отказ");

        await _sessions.HandleTeamTurnEndAsync(stab.Id,
            "<team:outcome declined>не актуально</team:outcome>", failed: false, turnSeq: 15);

        OpenCards(stab).Where(c => c.Kind == TeamEscalationKind.DiscussionOutcome).Should().BeEmpty();
    }

    // Ход не был обсуждающей механикой — конец хода без маркера карточку не ставит
    // (иначе каждая реплика штаба без маркера плодила бы карточки исхода).
    [Fact]
    public async Task НеМеханикаОбсуждения_КарточкиНет()
    {
        var stab = await MakeStabAsync("outcome-not-mechanic");
        // Метка не ставилась (ход не обсуждающей механики)

        await _sessions.HandleTeamTurnEndAsync(stab.Id, "Обычный ход координатора", failed: false,
            turnSeq: 17);

        OpenCards(stab).Where(c => c.Kind == TeamEscalationKind.DiscussionOutcome).Should().BeEmpty();
    }

    // === 5. Чат без штаба (дефект fc57b013, приёмка Веры d0ae0d07) ===
    // ADR-043 §1.6 обещает карточку в ЛЮБОМ чате, фронт (hasOpenDiscussionOutcomeCard)
    // работает вне штаба. До фикса HandleTeamTurnEndAsync отсекал чат без TeamImplement
    // до разбора исхода — обсуждение в обычном чате кончалось тихо.

    // Обычный чат без штаба: режим не включён, персон нет
    private async Task<Session> MakePlainChatAsync(string name)
    {
        var dir = Path.Combine(_dir, name);
        Directory.CreateDirectory(dir);
        var project = _projects.Create(name, dir, UserId, Username);
        var session = await _sessions.CreateAsync(project.Id, ClaudeMode.Auto);
        return _sessions.GetById(session.Id)!;
    }

    [Fact]
    public async Task ОбычныйЧатБезШтаба_КонецХодаБезИсхода_КарточкаЕсть()
    {
        var chat = await MakePlainChatAsync("outcome-plain-chat");
        _sessions.MarkDiscussionTurn(chat.Id, turnSeq: 21, "Обсуди со мной и командой вопрос: стоит ли");

        await _sessions.HandleTeamTurnEndAsync(chat.Id, "Итог обсуждения: аргументы спорные",
            failed: false, turnSeq: 21);

        var cards = OpenCards(chat).Where(c => c.Kind == TeamEscalationKind.DiscussionOutcome).ToList();
        cards.Should().HaveCount(1, "обсуждение в обычном чате не должно кончаться тихо (дефект fc57b013)");
        cards[0].Actions.Select(a => a.Id).Should().Equal("startFeature", "decline");
    }

    // Остальное поведение конца хода не-штаба не меняется: без метки обсуждения карточка
    // не ставится (ветка не-штаба в HandleTeamTurnEndAsync делает только разбор исхода).
    [Fact]
    public async Task ОбычныйЧатБезШтаба_БезМеткиОбсуждения_КарточкиНет()
    {
        var chat = await MakePlainChatAsync("outcome-plain-quiet");

        await _sessions.HandleTeamTurnEndAsync(chat.Id, "Обычный ответ чата", failed: false,
            turnSeq: 23);

        OpenCards(chat).Where(c => c.Kind == TeamEscalationKind.DiscussionOutcome).Should().BeEmpty(
            "без метки обсуждения конец хода обычного чата карточку не ставит");
    }
}