using Microsoft.Extensions.DependencyInjection;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.Composition;
using ClaudeHomeServer.Services.Skills;
using ClaudeHomeServer.Services.Notes;
using ClaudeHomeServer.Services.Tasks;
using ClaudeHomeServer.Services.Knowledge;
using ClaudeHomeServer.Services.Llm;
using ClaudeHomeServer.Services.Team;
using ClaudeHomeServer.Protocol;
using ClaudeHomeServer.Tests.Helpers;
using FluentAssertions;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Logging.Abstractions;
using Moq;

namespace ClaudeHomeServer.Tests.Services;

// Раздача под-задач и волны режима «Командная реализация» (Э3): по подтверждённому плану
// бэкенд создаёт задачи с правильной атрибуцией (исполнитель, чат-штаб как источник,
// координатор как постановщик) и пакетно стартует волну. Волну считает бэкенд: следующая
// ждёт, пока закроются задачи предыдущей.
// TaskExecutionService в тестах не передаём — запуск claude.exe здесь не гоняется, проверяем
// раздачу: карточки задач, состояние режима и счётчики бюджета.
public class TeamWaveServiceTests : IClassFixture<TeamWaveServiceTests.Fixture>
{
    private readonly Fixture _fx;
    private readonly string _dir;
    private readonly TaskManager _tasks;
    private readonly ProjectManager _projects;
    private readonly PersonaManager _personas;
    private readonly SessionManager _sessions;
    private readonly TeamPlanningService _teamPlanning;
    private readonly TeamWaveService _sut;
    private const string UserId = "user-1";
    private const string Username = "tester";
    // TestSessionBroadcaster разделяет по каналам: Owner — уведомления штаба,
    // Session — пульсы/прочее в группу конкретного чата-штаба
    private readonly TestSessionBroadcaster _broadcaster;
    // Лог службы копится в список: тесты снятия проверяют предупреждение о том, что
    // исполнитель не встал за отведённый срок (фикс-волна 4 team-blocker-honest)
    private readonly List<string> _logLines;

    public TeamWaveServiceTests(Fixture fx)
    {
        _fx = fx;
        // Явный сброс состояния между тестами: общий граф помнит за предыдущим тестом
        // его сессии и задачи, снимки рассылки, строки лога, ответ планировщика и тестовые
        // хуки на _sut/SessionManager (интейк, таймаут простоя, холд рестарта,
        // HasLiveDelegatedTasks). Каждый тест начинает с чистых снимков и дефолтов службы —
        // как начинал со свежего графа на тест.
        fx.ResetTestState();
        _dir = fx.Dir;
        _tasks = fx.Tasks;
        _projects = fx.Projects;
        _personas = fx.Personas;
        _sessions = fx.Sessions;
        _teamPlanning = fx.TeamPlanning;
        _sut = fx.Sut;
        _broadcaster = fx.Broadcaster;
        _logLines = fx.LogLines;
    }

    /// <summary>
    /// Граф на класс: SessionManager, TaskManager и волновая служба поднимаются один раз на
    /// весь класс, а не на экземпляр теста (~0,13–0,25 с на тест уходило на конструктор).
    /// Состояние между тестами разделяет ResetTestState (её зовёт ctor теста); сами тестовые
    /// данные — штабы, задачи, чаты — названы уникально на тест, через общий граф чужой
    /// тест в ассерты не попадает (задачи — только по GetByProject своего штаба, рассылка —
    /// по Clear()).
    /// Инвариант для новых тестов: глобальные сторожа волны (CheckStalledWaves, SendWavePulses,
    /// CheckAwaitingEscalations) обходят ВСЕ штабы стора, а не свои. Тест, публикующий
    /// «состаренную» карточку, обязан либо получить напоминание по ней сам, либо закрыть её
    /// внутри себя: незакрытая карточка живёт в сторе до следующих вызовов сторожа ЭТОГО же
    /// теста (лишний NotificationMessage ломает его ContainSingle/HaveCount), а в чужой тест
    /// она не доезжает — с W1c её сессия сносится в ResetTestState.
    /// </summary>
    public sealed class Fixture : IDisposable
    {
        public readonly string Dir;
        public readonly TaskManager Tasks;
        public readonly ProjectManager Projects;
        public readonly PersonaManager Personas;
        public readonly SessionManager Sessions;
        public readonly TeamPlanningService TeamPlanning;
        public readonly TeamWaveService Sut;
        public readonly TestSessionBroadcaster Broadcaster = new();
        public readonly List<string> LogLines = [];
        // Ответ планировщика mutable: StubPlanner читает текущий по замыканию; тест задаёт
        // его перед своим вызовом, ResetTestState возвращает к пустому плану.
        public string PlannerAnswer = "{}";
        // Дефолты снятого с freshly built службы: в них ResetTestState возвращает тестовые
        // хуки, которые тесты меняют на своих заглушках (ExecutorIdleTimeout — см.
        // тест дефолта в restart-task-hung).
        private readonly TimeSpan _defaultExecutorIdleTimeout;

        public Fixture()
        {
            Dir = Path.Combine(Path.GetTempPath(), "team_wave_tests_" + Guid.NewGuid().ToString("N"));
            Directory.CreateDirectory(Dir);
            var config = new ConfigurationBuilder()
                .AddInMemoryCollection(new Dictionary<string, string?>
                {
                    ["DataPath"] = Path.Combine(Dir, "projects.json"),
                })
                .Build();

            var userStore = new UserStore(config, new Helpers.FakeHostEnvironment(), NullLogger<UserStore>.Instance);
            var appSettings = new AppSettingsService(config);
            Projects = new ProjectManager(config, userStore, appSettings);
            Personas = new PersonaManager(config);
            Tasks = new TaskManager(config, personas: Personas);

            TeamPlanning = new TeamPlanningService(Personas, new StubPlanner(() => PlannerAnswer));
            Sessions = CreateSessionManager(config, userStore, appSettings);
            // Явный per-классный lookup задач. Раньше вычисляемый Session.ParentSessionId
            // (дерево чатов-исполнителей) закрывалась статикой Session.TaskSourceSessionResolver,
            // которую тестовый TaskManager (Tasks) ставил в ctor; теперь lookup явный. В проде
            // DI пробрасывает TaskManager в SessionManager (см. его ctor), в этом тесте SessionManager
            // создан без него → подменяем lookup, иначе родительство ребёнка-исполнителя не резолвится.
            Sessions.SetTaskLookupForTests(new TaskLookupAdapter(Tasks));
            // Реальный NotificationService с дисковым стором (паттерн TaskExecutionServiceDelegationReportTests):
            // напоминания о карточках проверяем по broadcast-снимку выше
            var notif = new NotificationService(
                new NotificationStore(config, NullLogger<NotificationStore>.Instance),
                Broadcaster,
                new PushService(config, new PushSubscriptionStore(config),
                    new JwtService(config, userStore, NullLogger<JwtService>.Instance),
                    NullLogger<PushService>.Instance),
                Personas, Projects, NullLogger<NotificationService>.Instance);
            Sut = new TeamWaveService(Sessions, Tasks, Projects, Broadcaster,
                new CollectingLogger<TeamWaveService>(LogLines), Personas, notif: notif);
            _defaultExecutorIdleTimeout = Sut.ExecutorIdleTimeout;
        }

        /// <summary>
        /// Сброс всего, что тесты меняют в общем графе: снимки рассылки, строки лога,
        /// ответ планировщика и тестовые хуки на _sut/SessionManager — к дефолтам службы.
        /// Плюс данные предыдущего теста: его сессии и задачи его проекта (W1c).
        /// </summary>
        public void ResetTestState()
        {
            // W1c: сессии и задачи предыдущего теста сносятся здесь: в сторе класса больше нет
            // чужих штабов и задач, и глобальные сторожа волны (CheckStalledWaves, SendWavePulses,
            // CheckAwaitingEscalations) не видят чужих штабов — класс перестаёт зависеть от
            // порядка тестов. Замерено (W1c): на время класса это не влияет — 11,7 с против
            // 11,9 с с закомментированными циклами (в пределах шума), и рост длительности к
            // концу класса остаётся в обоих вариантах: в сторе после этой чистки растёт только
            // Projects/Personas, а их Create пишет весь стор на каждую вставку
            // (ProjectManager.cs:205, PersonaManager.cs:422) — вот он и есть оставшийся
            // квадратичный член.
            // Порядок: сессии — ДО снимков рассылки: DeleteAsync сам вещает «чат удалён»
            // (SessionManager.cs:9844), и этот шум не должен попасть в снимки следующего теста.
            foreach (var session in Sessions.GetAll())
                Sessions.DeleteAsync(session.Id).GetAwaiter().GetResult();
            foreach (var project in Projects.GetAll())
                Tasks.DeleteByProject(project.Id);
            Broadcaster.Clear();
            // CollectingLogger пишет под тем же lock, под которым чистим
            lock (LogLines) LogLines.Clear();
            PlannerAnswer = "{}";
            Sut.IntakeForTestOverride = null;
            Sut.TestHoldRestart = null;
            // Мутация (W1b): убрать эту строку — «ПрерываетХодИЖдётПростоя» краснеет:
            // таймаут 100 мс от теста «ИсполнительНеВсталЗаТаймаут» доезжает до него,
            // и пометка снятия встает раньше простоя исполнителя.
            Sut.ExecutorIdleTimeout = _defaultExecutorIdleTimeout;
            Sessions.HasLiveDelegatedTasks = null;
        }

        public void Dispose()
        {
            Sessions.KillAllProcesses();
            // Устойчиво к гонке с фоновой записью истории чата (см. TestFs)
            Helpers.TestFs.DeleteDirectoryResilient(Dir);
        }

        private SessionManager CreateSessionManager(IConfiguration config, UserStore userStore,
            AppSettingsService appSettings)
        {
            var llmProviders = new ClaudeHomeServer.Services.Llm.LlmProviderRegistry(config);
            var subPool = new ClaudeSubscriptionPool(config);
            var adapters = new ClaudeHomeServer.Services.Llm.LlmSessionAdapterFactory(
                config, new AgentPromptSourceAdapter(new SkillsService()), new WorkspaceDatasetLookup(new WorkspaceKnowledgeStore(config)), llmProviders, subPool);
            var falCost = new FalCostService(new Mock<IHttpClientFactory>().Object, config);
            var usage = new UsageService(config);
            var jwt = new JwtService(config, userStore, NullLogger<JwtService>.Instance);
            var server = new Mock<Microsoft.AspNetCore.Hosting.Server.IServer>();
            server.Setup(s => s.Features).Returns(new Microsoft.AspNetCore.Http.Features.FeatureCollection());
            var flags = new FeatureFlagService(userStore);
            var wkStore = new WorkspaceKnowledgeStore(config);
            var knowledge = new KnowledgeService(new Mock<IHttpClientFactory>().Object,
                Microsoft.Extensions.Options.Options.Create(new DifyOptions()), wkStore);
            var notesSvc = new NotesService(Projects, config, NullLogger<NotesService>.Instance);
            var notesKb = new NotesKnowledgeService(knowledge, notesSvc, userStore, config,
                NullLogger<NotesKnowledgeService>.Instance);
            var bindings = new PersonaBindingsService(Personas, Projects, wkStore,
                knowledge, new SkillsService(), userStore, config, NullLogger<PersonaBindingsService>.Instance, notes: notesSvc, notesKb: notesKb);
            var sandbox = new ClaudeHomeServer.Services.Execution.SandboxManager(config,
                NullLogger<ClaudeHomeServer.Services.Execution.SandboxManager>.Instance);
            var history = new ChatHistoryService(config);
            return SessionCoreTestHost.Build(Dir, s =>
            {
                s.AddSingleton<global::ClaudeHomeServer.Services.ProjectManager>(Projects);
                // C1c (I5): стадия и волна вычисляются из step-задач — SessionManager обязан
                // получить ТОТ ЖЕ TaskManager, что и тест (предикат мёртвой зоны и проекция
                // стадии без него видят пустой снимок и решения человека не раздают остаток).
                s.AddSingleton(Tasks);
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
                s.AddSingleton<global::ClaudeHomeServer.Services.PersonaManager>(Personas);
                s.AddSingleton<global::ClaudeHomeServer.Services.PersonaBindingsService>(bindings);
                s.AddSingleton<global::ClaudeHomeServer.Services.Llm.ClaudeSubscriptionPool>(subPool);
                s.AddSingleton<global::Microsoft.Extensions.Logging.ILogger<ClaudeHomeServer.Services.SessionManager>>(NullLogger<SessionManager>.Instance);
                s.AddSingleton<global::ClaudeHomeServer.Services.Execution.ILauncherFactory>(TestLauncherFactory.Instance);
                s.AddSingleton<global::ClaudeHomeServer.Services.Execution.SandboxManager>(sandbox);
                s.AddSingleton<global::ClaudeHomeServer.Services.Team.TeamPlanningService>(TeamPlanning);
                s.AddSingleton<global::ClaudeHomeServer.Services.Composition.ISessionBroadcaster>(Broadcaster);
            }).Manager;
        }
    }

    // Чат-штаб с включённым режимом и командой из двух персон. resumeSessionId — задать
    // ClaudeSessionId (ключ дисковой истории), нужен тестам гонки снимков плана «после
    // рестарта сервера» (m1/m2).
    private async Task<(Session Session, Persona Backend, Persona Frontend)> MakeStabAsync(
        string name, string? resumeSessionId = null, bool onFeature = true, bool legacyRoute = false)
    {
        var dir = Path.Combine(_dir, name);
        Directory.CreateDirectory(dir);
        var project = _projects.Create(name, dir, UserId, Username);

        Persona Mk(string personaName, string role) => _personas.Create(UserId, personaName, role,
            null, null, null, null, PersonaScope.Project, project.Id, null, null, memoryEnabled: false);

        var coordinator = Mk("Алекс", "Тимлид");
        var backend = Mk("Денис", "Backend-разработчик");
        var frontend = Mk("Кира", "Frontend-разработчик");

        var session = await _sessions.CreateAsync(project.Id, ClaudeMode.Auto,
            resumeSessionId: resumeSessionId, personaId: coordinator.Id);
        await _sessions.SetTeamImplementAsync(session.Id, enabled: true, coordinatorPersonaId: coordinator.Id,
            userId: UserId);
        // Этот файл тестирует раздачу волн, а не интервью: дефолтная фаза свежего режима —
        // Interview (волна 3, спека Э8) — сюда не годится, StartWaveAsync держал бы волну (M2).
        // C1c (I5): стадия не хранится — сбрасываем фазу (в проде переход из интервью пишет
        // её в StartTeamWorkAsync), стадия дальше вычисляется из фактов.
        ((ITeamRunState)_sessions).WithTeamState(session.Id, t =>
        {
            t.Phase = TeamImplementPhase.None;
            return true;
        });
        // onFeature: штаб НА ФИЧЕ — нужен тестам вычисляемой стадии (C1c, I5: у легаси-штаба
        // без FeatureId стадия всегда Idle, волна — нули). В тестовом хосте FeatureStartService
        // не зарегистрирован, поэтому эпик заводится вручную (приём StartWave_ШтабНаФиче).
        // Эпик вне проекта штаба (projectId null, как в TeamStageReaderTests): ассерты «задач
        // проекта ровно N» считают только работу волн. По умолчанию — легаси-штаб, как до C1c:
        // механика волн (закрытие, авто-раздача по номерам плана) гоняется по нему.
        if (onFeature)
        {
            var epic = _tasks.Create(null, UserId, new CreateTaskRequest(
                Title: "Фича штаба " + name, Role: TaskRoles.Feature, SourceSessionId: session.Id,
                CreatedByHuman: false));
            // legacyRoute: старый маршрут (нет поля Approval) — добавочный план авто-утверждается.
            if (legacyRoute) ConfirmLegacyTeamRoute(epic.Id);
            ((ITeamRunState)_sessions).WithTeamState(session.Id, t => { t.FeatureId = epic.Id; return true; });
        }
        return (_sessions.GetById(session.Id)!, backend, frontend);
    }

    // C1c (I5): стадия штаба — через единый читатель (проекция из фаз, карточек, планирования
    // и задач), как её видит боевой код.
    private TeamImplementStage StageOf(string sessionId) =>
        TeamStageReader.Read(sessionId, Team(sessionId), (ITeamHistoryStore)_sessions,
            (ITeamRunState)_sessions, _tasks, null);

    // C1c (I5): снимок волны (номер, плановое число розданных уровней, открытость) — из
    // step-задач фичи, а не из полей сессии.
    private TeamStageReader.WaveRead WaveOf(string sessionId) =>
        TeamStageReader.ReadWave(sessionId, Team(sessionId), _tasks);

    // C1c (I5): «стадия AwaitingDecision» больше не пишется — это открытая решающая
    // карточка (правило 1 проекции). Arrange публикует её настоящим швом истории.
    private Task PublishDecisionCardAsync(string sessionId, string title = "Ждёт решения") =>
        ((ITeamHistoryStore)_sessions).PublishTeamEscalationAsync(sessionId,
            new TeamEscalation { Kind = TeamEscalationKind.Blocker, Title = title });

    // C1c (I5): «стадия Interview» — разговорная фаза Phase (единственное хранимое поле).
    private void SetPhase(string sessionId, TeamImplementPhase phase) =>
        ((ITeamRunState)_sessions).WithTeamState(sessionId, t => { t.Phase = phase; return true; });

    // C1c (I5): привести штаб к стадии ФАКТАМИ, из которых её вычисляет проекция
    // (TeamStageProjection.Of): Interview — фаза, Planning — планирование в полёте,
    // AwaitingDecision — решающая карточка, Checking — незакрытая final-задача фичи,
    // Wave — незакрытая step-задача фичи, Idle — фактов нет. Итог сверяется читателем:
    // arrange, не давший нужной стадии, роняет тест здесь, а не в ассерте поведения.
    private async Task ArrangeStageAsync(Session session, TeamImplementStage stage)
    {
        var featureId = Team(session.Id).FeatureId!;
        switch (stage)
        {
            case TeamImplementStage.Interview:
                SetPhase(session.Id, TeamImplementPhase.Interview);
                break;
            case TeamImplementStage.Confirming:
                SetPhase(session.Id, TeamImplementPhase.Confirming);
                break;
            case TeamImplementStage.Planning:
                ((ITeamRunState)_sessions).SetPlanningInFlight(session.Id, true);
                break;
            case TeamImplementStage.AwaitingDecision:
                await PublishDecisionCardAsync(session.Id);
                break;
            case TeamImplementStage.Checking:
                _tasks.Create(session.ProjectId!, UserId, new CreateTaskRequest(
                    Title: "Итоговая проверка", Role: TaskRoles.Final, FeatureId: featureId,
                    SourceSessionId: session.Id, CreatedByHuman: false));
                break;
            case TeamImplementStage.Wave:
                _tasks.Create(session.ProjectId!, UserId, new CreateTaskRequest(
                    Title: "Шаг волны", Role: TaskRoles.Step, FeatureId: featureId,
                    SourceSessionId: session.Id, CreatedByHuman: false));
                break;
        }
        StageOf(session.Id).Should().Be(stage, "arrange обязан дать стадию фактами");
    }

    // Доступ к приватному SessionEntry реестра _sessions в SessionManager (white-box):
    // нужен, чтобы обнулить Accumulator и получить чат «после рестарта сервера» — только в
    // этом состоянии GetTeamPlanAsync на каждое чтение десериализует НОВЫЙ объект плана
    // с диска (у живого чата план — один и тот же объект в аккумуляторе).
    private object GetEntry(string sessionId)
    {
        var field = typeof(SessionManager).GetProperty("_sessions",
            System.Reflection.BindingFlags.NonPublic | System.Reflection.BindingFlags.Instance)!;
        var entries = (System.Collections.IDictionary)field.GetValue(_sessions)!;
        return entries[sessionId]!;
    }

    private static void ClearAccumulator(object entry) =>
        entry.GetType().GetField("Accumulator")!.SetValue(entry, null);

    // Карточка из истории активного чата (Accumulator) — для проверки подписи гашения;
    // та же техника белого ящика, что у TeamBlockerResolveTests.
    private StoredTeamEscalationMessage ReadEscalation(string sessionId, string escalationId)
    {
        var entry = GetEntry(sessionId);
        var acc = entry.GetType().GetField("Accumulator",
            System.Reflection.BindingFlags.Public | System.Reflection.BindingFlags.Instance)!.GetValue(entry)!;
        var all = (List<StoredMessage>)acc.GetType().GetMethod("GetAll")!.Invoke(acc, null)!;
        return all.OfType<StoredTeamEscalationMessage>()
            .Single(m => m.EscalationId == escalationId);
    }

    // M7: ходы в тестах завершаются прямым HandleTeamTurnEndAsync, минуя запуск — флаг
    // «вводная от человека» проставляем явно, как это сделал бы запуск по сообщению человека.
    private static void SetTeamTurnFromHuman(object entry, bool value) =>
        entry.GetType().GetField("TeamTurnFromHuman")!.SetValue(entry, value);

    // Живой прогон CLI у чата (белый ящик, приём StubAdapter из SessionManagerTests): в entry
    // реестра ставим адаптер с HasLiveTurn=true — реальный claude.exe в юнит-тестах не
    // поднимается, а пульс обязан считать идущий ход активностью волны.
    private void MarkLiveTurn(string sessionId)
    {
        var entry = GetEntry(sessionId);
        var adapter = new Mock<ClaudeHomeServer.Services.Llm.ILlmSessionAdapter>();
        adapter.SetupGet(a => a.HasLiveTurn).Returns(true);
        entry.GetType().GetField("Process")!.SetValue(entry, adapter.Object);
    }

    // Штаб «после рестарта сервера» с УТВЕРЖДЁННЫМ планом на две под-задачи ОДНОЙ волны:
    // карточка плана лежит в истории на диске, аккумулятора у чата нет (оживает лениво,
    // с первым ходом). Волна ещё НЕ роздана — это делает сам тест, чтобы воспроизвести гонку
    // независимых чтений плана (m1/m2, второй проход Глеба).
    private async Task<(Session Session, TeamImplementPlan Plan)> MakeRestartedRunningStabAsync(string name)
    {
        var (session, backend, frontend) = await MakeStabAsync(name, resumeSessionId: "csid-" + name);
        _fx.PlannerAnswer = $$"""
            {"summary":"Экспорт задач в CSV","subtasks":[
              {"title":"Эндпоинт экспорта","goal":"GET /api/tasks/export",
               "executorPersonaId":"{{backend.Id}}","executorRationale":"Серверная часть — его зона",
               "files":["backend/Controllers/TasksController.cs"],"wave":1,"doneCriteria":"отдаёт CSV"},
              {"title":"Кнопка «Экспорт»","goal":"Кнопка в тулбаре",
               "executorPersonaId":"{{frontend.Id}}","executorRationale":"UI — её зона",
               "files":["frontend/src/components/Toolbar.tsx"],"wave":1,"doneCriteria":"файл скачивается"}]}
            """;
        var (plan, reason) = await _sessions.CreateTeamPlanAsync(session.Id, "Экспорт задач в CSV", UserId);
        reason.Should().BeNull();

        ClearAccumulator(GetEntry(session.Id));
        return (_sessions.GetById(session.Id)!, plan!);
    }

    // План на две волны: серверная часть первой волной, фронтовая — второй
    private static TeamImplementPlan MakePlan(Persona backend, Persona frontend) => new()
    {
        Request = "Экспорт задач в CSV",
        Summary = "Экспорт задач в CSV",
        Approved = true,
        Subtasks =
        [
            new TeamImplementSubtask
            {
                Title = "Эндпоинт экспорта",
                Goal = "GET /api/tasks/export отдаёт CSV",
                ExecutorPersonaId = backend.Id,
                ExecutorRationale = "Серверная часть — его зона",
                Files = ["backend/ClaudeHomeServer/Controllers/TasksController.cs"],
                Wave = 1,
                DoneCriteria = "dotnet build зелёный, эндпоинт отдаёт CSV",
            },
            new TeamImplementSubtask
            {
                Title = "Кнопка «Экспорт»",
                Goal = "Кнопка в тулбаре задач",
                ExecutorPersonaId = frontend.Id,
                ExecutorRationale = "UI — её зона",
                Files = ["frontend/src/components/Toolbar.tsx"],
                Wave = 2,
                DoneCriteria = "файл скачивается",
            },
        ],
    };

    [Fact]
    public async Task StartWave_СоздаётЗадачиПервойВолныСАтрибуциейИСтартуетИх()
    {
        var (session, backend, frontend) = await MakeStabAsync("wave-run");
        var plan = MakePlan(backend, frontend);

        var created = await _sut.StartWaveAsync(session, plan, TeamWaveTrigger.UserCommand);

        // Волна 1 — только серверная под-задача: фронтовая ждёт своей волны
        created.Should().HaveCount(1);
        var task = created[0];
        task.Title.Should().Be("Эндпоинт экспорта");
        task.PersonaId.Should().Be(backend.Id, "исполнитель — персона из плана");
        task.Assignee.Should().Be(TaskItemAssignee.Claude, "персона-исполнитель подразумевает Claude");
        task.SourceSessionId.Should().Be(session.Id, "чат-штаб — источник: из него вычисляется родитель чата исполнения");
        task.CreatedByPersonaId.Should().Be(session.TeamImplement!.CoordinatorPersonaId, "постановщик — координатор");
        // F-9: создатель под-задачи (актор автозапуска) — автор чата-штаба, а при его отсутствии владелец
        task.CreatedByUserId.Should().Be(session.CreatedByUserId ?? UserId, "волна несёт создателя, а не null");
        task.ProjectId.Should().Be(session.ProjectId);
        // Описание задачи несёт всё, что нужно исполнителю
        task.Description.Should().Contain("GET /api/tasks/export");
        task.Description.Should().Contain("TasksController.cs");
        task.Description.Should().Contain("dotnet build зелёный");
        // Связь под-задачи с задачей трекера
        plan.Subtasks[0].TaskId.Should().Be(task.Id);
        plan.Subtasks[1].TaskId.Should().BeNull("вторая волна ещё не роздана");

        // Состояние режима: стадия и номер волны вычисляются из step-задач (C1c, I5).
        // Бюджетных счётчиков больше нет (фича «Снять бюджетные лимиты», 12.12.2026).
        StageOf(session.Id).Should().Be(TeamImplementStage.Wave);
        WaveOf(session.Id).WaveNumber.Should().Be(1);
        // Плановое число — розданные уровни графа `after` (C1b2): вторая волна ещё не роздана
        WaveOf(session.Id).PlannedWaves.Should().Be(1);
    }

    // B1 (ADR-043 §3): штаб привязан к фиче — «Запустить» заводит step-задачи с фичей,
    // ролью, StepRef и слотом маршрута (After из подтверждённого маршрута эпика) и закрывает
    // plan-задачу фичи ПОСЛЕ создания всех step-задач волны.
    [Fact]
    public async Task StartWave_ШтабНаФиче_SozdaetStepZadachiSSlotamiIKryvaetPlan()
    {
        var (session, backend, frontend) = await MakeStabAsync("wave-feature");
        // Эпик БЕЗ маршрута (доработка B1, ревью R-B1D1 M1): маршрут builtin-team подтверждает
        // сам «Запустить» штатным механизмом (ConfirmWorkflow, пометка автоподтверждения) —
        // ручного ConfirmWorkflow в тесте больше нет, он маскировал запертый гейтом сценарий.
        var epic = _tasks.Create(session.ProjectId!, UserId, new CreateTaskRequest(
            Title: "Фича штаба", Role: TaskRoles.Feature, SourceSessionId: session.Id,
            CreatedByHuman: false));
        var planTask = _tasks.Create(session.ProjectId!, UserId, new CreateTaskRequest(
            Title: "План фичи штаба", Role: TaskRoles.Plan, FeatureId: epic.Id,
            CreatedByHuman: false));
        ((ITeamRunState)_sessions).WithTeamState(session.Id, t => { t.FeatureId = epic.Id; return true; });
        var plan = MakePlan(backend, frontend);

        var created = await _sut.StartWaveAsync(session, plan, TeamWaveTrigger.UserCommand);

        created.Should().HaveCount(1, "волна 1 — серверная под-задача");
        var task = created[0];
        task.FeatureId.Should().Be(epic.Id, "step-задача привязана к фиче штаба");
        task.Role.Should().Be(TaskRoles.Step);
        task.StepRef.Should().Be(plan.Subtasks[0].Id, "StepRef — id под-задачи плана");
        task.Stage.Should().NotBeNull("слот подставлен из маршрута эпика");
        task.Stage!.After.Should().Contain("plan", "шаг идёт после плана");
        // Доработка B1 (R-B1D1 M1): маршрут подтвердил сам «Запустить» — с пометкой
        // автоподтверждения, как у других дверей; гейт запуска step-задачу не запирает
        var route = _tasks.GetById(epic.Id)!.Workflow;
        route.Should().NotBeNull("штаб-фича получает маршрут builtin-team на «Запустить»");
        route!.TemplateId.Should().Be("builtin-team", "пресет контура штаба из кода");
        route.AutoConfirmed.Should().BeTrue("автоподтверждение — не выбор человека");
        route.ConfirmedByUser.Should().BeFalse("автоподтверждение не выдает решение человека");
        _tasks.FeatureRouteLaunchRefusal(task).Should().BeNull("гейт маршрута step-задачу не запирает");
        // P1-2 (F2+F3): чужая plan-задача (без маркера версии) волной НЕ тронута — волна
        // владеет только своим артефактом (создан Done до step-задач, см. T3–T7)
        _tasks.GetById(planTask.Id)!.Status.Should().Be(TaskItemStatus.Todo,
            "чужая plan-задача не трогается волной (P1-2 п.3)");
    }

    // S-AP (уточнение по блокеру, пункт 5 + A10): «Запустить» на карточке плана штаба —
    // это и есть решение человека по версии. Волна (повод UserCommand, зовётся ПОСЛЕ клика)
    // пишет plan-артефакт УЖЕ approved (RecordStaffPlan; pending у штабного артефакта не
    // ставится никогда) и создаёт step-задачи в той же транзакции — ДО запусков. Поэтому
    // гейт согласования не запирает свою же волну: артефакт approved ещё до step-задач.
    // Мутация «штабной артефакт pending» (вернуть ApplyStageResultVersion в RecordStaffPlan)
    // красит этот тест.
    [Fact]
    public async Task ШтабнойПлан_АртефактApproved_ШагиСозданы()
    {
        var (session, epic, plan, _, _) = await MakeFeatureStabAsync("staff-approved-steps");

        // «Запустить» = раздача волны поводом UserCommand: артефакта ещё нет до волны —
        // его пишет сама волна через RecordStaffPlan (approved, автор-человек).
        var created = await _sut.StartWaveAsync(session, plan, TeamWaveTrigger.UserCommand);

        created.Should().NotBeEmpty("волна роздана step-задачами");
        created.Should().OnlyContain(t => t.Role == TaskRoles.Step, "розданы только step-задачи");

        // Штабной артефакт плана — approved (не pending), автор — человек (повод UserCommand).
        var artifact = _tasks.FindStaffPlanArtifact(epic.Id, plan.Id, plan.Version);
        artifact.Should().NotBeNull("волна пишет plan-артефакт до step-задач");
        artifact!.StageDecision!.State.Should().Be(StageDecisionStates.Approved,
            "штабной артефакт при «Запустить» рождается approved");
        artifact.StageDecision.Version.Should().Be(1);
        artifact.StageDecision.By.Should().NotBe("auto",
            "автор решения — человек (повод UserCommand), не авто-утверждение");
        artifact.AwaitingHumanSince.Should().BeNull("у штабного артефакта ожидания нет");

        // Гейт не запирает свою же волну: step-задача (родитель — plan builtin-team с явным
        // Approval) не блокируется — артефакт уже approved.
        foreach (var step in created)
            _tasks.FeatureRouteLaunchRefusal(step).Should().BeNull(
                "штабной артефакт approved — гейт не запирает шаги своей же волны");
    }

    // S-AP (отрицательный сценарий, уточнение 10.12): после ОДНОГО «Запустить» нет второго
    // согласования. Версия плана утверждается один раз — на первой волне (факт авторизованного
    // Run по точной версии: ApprovedPlanVersion == plan.Version, автор — человек). Следующая
    // волна ТОЙ ЖЕ версии (авто-раздача после закрытия волны 1) доходит до RecordStaffPlan,
    // но находит артефакт по маркеру и НЕ переписывает решение: артефакт один, автор и время
    // решения прежние. Мутация «переписать решение при повторе» (сбросить StageDecision в
    // ветке existing) красит этот тест.
    [Fact]
    public async Task ШтабнойПлан_ПослеОдногоRunНетВторогоСогласования()
    {
        var (session, epic, plan, _, _) = await MakeFeatureStabAsync("staff-single-approval");

        // «Запустить» — первая волна: артефакт рождается approved, автор — человек.
        var first = await _sut.StartWaveAsync(session, plan, TeamWaveTrigger.UserCommand);
        first.Should().NotBeEmpty("волна 1 роздана");
        var artifact = _tasks.FindStaffPlanArtifact(epic.Id, plan.Id, plan.Version);
        artifact!.StageDecision!.State.Should().Be(StageDecisionStates.Approved);
        artifact.StageDecision.By.Should().NotBe("auto", "автор — человек: факт авторизованного Run");
        var approvedAt = artifact.StageDecision.At;

        // Закрываем волну 1: волна 2 ТОЙ ЖЕ версии раздаётся автоматически
        // (CloseWaveIfDoneAsync → StartWaveCoreAsync) и доходит до RecordStaffPlan.
        _tasks.Update(first[0].Id, new UpdateTaskRequest(Status: TaskItemStatus.Done));
        await _sut.OnTeamTaskDoneAsync(_tasks.GetById(first[0].Id)!);

        // Артефакт ОДИН (следующая волна не создала дубль), решение не переписано.
        var staffArtifacts = _tasks.GetByProject(session.ProjectId!)
            .Where(t => t.Role == TaskRoles.Plan && t.FeatureId == epic.Id
                && t.Description?.Contains(TaskManager.StaffPlanMarkerPrefix, StringComparison.Ordinal) == true)
            .ToList();
        staffArtifacts.Should().HaveCount(1, "версия плана одна — артефакт один, повтор его не дублирует");
        var same = _tasks.FindStaffPlanArtifact(epic.Id, plan.Id, plan.Version);
        same!.Id.Should().Be(artifact.Id);
        same.StageDecision!.State.Should().Be(StageDecisionStates.Approved);
        same.StageDecision.By.Should().Be(artifact.StageDecision.By,
            "автор решения человека не переписан следующей волной той же версии");
        same.StageDecision.At.Should().Be(approvedAt,
            "время решения не переписано следующей волной");
    }

    // Доработка B1 (ревью R-B1D1 M1, требование теста): повторный «Запустить» НЕ переподтверждает
    // маршрут — onlyIfUnconfirmed держит первое подтверждение (ConfirmedAt не двигается, шаблон
    // тот же). Легаси-штаб (эпик, созданный до правки, без маршрута) получает маршрут на первом
    // «Запустить» — то же единичное подтверждение, второй запуск его не повторяет.
    [Fact]
    public async Task StartWave_ШтабНаФиче_PovtorniyZapuskNePodtverzhdaetMarshrutDvaZhda()
    {
        var (session, backend, frontend) = await MakeStabAsync("wave-feature-repeat");
        // Легаси-штаб: эпик есть, маршрута нет (создан до правки R-B1D1)
        var epic = _tasks.Create(session.ProjectId!, UserId, new CreateTaskRequest(
            Title: "Фича штаба", Role: TaskRoles.Feature, SourceSessionId: session.Id,
            CreatedByHuman: false));
        ((ITeamRunState)_sessions).WithTeamState(session.Id, t => { t.FeatureId = epic.Id; return true; });
        var plan = MakePlan(backend, frontend);

        var first = await _sut.StartWaveAsync(session, plan, TeamWaveTrigger.UserCommand);
        first.Should().HaveCount(1, "волна 1 — серверная под-задача");
        var route = _tasks.GetById(epic.Id)!.Workflow;
        route.Should().NotBeNull("легаси-штаб получает маршрут на первом «Запустить»");
        var confirmedAt = route!.ConfirmedAt;

        // Инвариант R-B2: граф `after` неполон (у волны 2 step-задачи ещё нет), поэтому
        // раздача идёт по легаси-номерам Wave плана — волна 2 при незакрытой волне 1
        // отказывает. Раньше вычисляемая ветка на пустом After раздавала волну 2,
        // не дожидаясь закрытия волны 1.
        var blocked = await _sut.StartWaveAsync(session, plan, TeamWaveTrigger.UserCommand);
        blocked.Should().BeEmpty("волна 2 зависит от незакрытой волны 1");
        plan.Subtasks[1].TaskId.Should().BeNull();

        // Волна 1 закрыта — второй «Запустить» доходит до раздачи и проверяет
        // неповерхность маршрута (onlyIfUnconfirmed не переподтверждает).
        _tasks.Update(first[0].Id, new UpdateTaskRequest(Status: TaskItemStatus.Done));
        var second = await _sut.StartWaveAsync(session, plan, TeamWaveTrigger.UserCommand);
        second.Should().HaveCount(1, "волна 2 — фронтовая под-задача");
        var routeAfter = _tasks.GetById(epic.Id)!.Workflow!;
        routeAfter.ConfirmedAt.Should().Be(confirmedAt, "повторный «Запустить» не переподтверждает маршрут");
        routeAfter.TemplateId.Should().Be("builtin-team");
        routeAfter.AutoConfirmed.Should().BeTrue();
    }

    // B3 приёмки: исполнитель не стартовал (модель недоступна, лимит провайдера, задача
    // удалена) — раньше это уходило только в лог, и человек видел лишь исчезнувшую задачу.
    [Fact]
    public async Task ЗапускИсполнителяУпал_ПубликуетКарточкуВЛентуШтаба()
    {
        var (session, backend, frontend) = await MakeStabAsync("wave-launch-fail");
        var plan = MakePlan(backend, frontend);
        var created = await _sut.StartWaveAsync(session, plan, TeamWaveTrigger.UserCommand);
        var task = created[0];

        await _sut.RaiseLaunchFailedAsync(_sessions.GetById(session.Id)!, task,
            new InvalidOperationException("Задача удалена"));

        // Граница хвоста Ф-2.22: совет о провайдере остаётся за настоящими сбоями провайдера
        var card = (await ((ITeamHistoryStore)_sessions).GetOpenTeamEscalationsAsync(session.Id))
            .Should().ContainSingle(c => c.TaskId == task.Id).Which;
        card.Details.Should().Contain("Задача удалена").And.Contain("доступность провайдера");

        StageOf(session.Id).Should().Be(TeamImplementStage.AwaitingDecision,
            "карточка эскалации ставит практику на ожидание решения — молчаливых пауз не бывает");
    }

    // Хвост Ф-2.22 (B3): отказ гейта маршрута — штатный отказ правила, а не сбой провайдера.
    // Карточка несёт причину гейта дословно (что именно заблокировано) и совет про маршрут;
    // ложный «проверьте модель и доступность провайдера» в ней быть не должно.
    [Fact]
    public async Task ОтказГейтаМаршрута_КарточкаНесётСвоюПричинуАНеСоветОПровайдере()
    {
        var (session, plan) = await MakeRunningStabAsync("wave-route-refusal");
        var created = await _sut.StartWaveAsync(session, plan, TeamWaveTrigger.UserCommand);
        var task = created[0];

        await _sut.RaiseRouteRefusedAsync(_sessions.GetById(session.Id)!, task,
            new FeatureRouteLaunchException("маршрут фичи не подтверждён — подтвердите его на странице фичи"));

        var card = (await ((ITeamHistoryStore)_sessions).GetOpenTeamEscalationsAsync(session.Id))
            .Should().ContainSingle(c => c.TaskId == task.Id).Which;
        card.Kind.Should().Be(TeamEscalationKind.TaskFailed, "для человека это тот же «работа не идёт»");
        card.Details.Should()
            .Contain("маршрут фичи не подтверждён", "причина гейта доходит дословно")
            .And.Contain("гейтом маршрута", "человек видит, какой гейт закрыл запуск")
            .And.NotContain("доступность провайдера", "ложный совет о провайдере — только для сбоев провайдера");
        StageOf(session.Id).Should().Be(TeamImplementStage.AwaitingDecision);
    }

    // Хвост Ф-2.23 (тот же дефект, что у Ф-2.22, на другом типе отказа): удержание фичи —
    // пауза или черновик — штатный отказ её состояния, а не сбой провайдера. Карточка несёт
    // причину дословно (FeatureHoldRefusal уже называет, что заблокировано) и совет про фичу;
    // ложного «проверьте модель и доступность провайдера» в ней быть не должно.
    [Theory]
    [InlineData("pause", "Фича на паузе, снимите паузу на странице фичи.")]
    [InlineData("draft", "Фича — черновик, запустите её на странице фичи.")]
    public async Task ОтказПоУдержаниюФичи_КарточкаНесётСвоюПричинуАНеСоветОПровайдере(string kind, string holdReason)
    {
        // Имя штава уникально на кейз: ProjectManager держит подключённые папки между
        // тестами класса, одинаковое имя второго кейза дало бы «папка уже подключена».
        var (session, plan) = await MakeRunningStabAsync($"wave-hold-refusal-{kind}");
        var created = await _sut.StartWaveAsync(session, plan, TeamWaveTrigger.UserCommand);
        var task = created[0];

        await _sut.RaiseFeatureHoldRefusedAsync(_sessions.GetById(session.Id)!, task,
            new FeatureHoldException(holdReason));

        var card = (await ((ITeamHistoryStore)_sessions).GetOpenTeamEscalationsAsync(session.Id))
            .Should().ContainSingle(c => c.TaskId == task.Id).Which;
        card.Kind.Should().Be(TeamEscalationKind.TaskFailed, "для человека это тот же «работа не идёт»");
        card.Details.Should()
            .Contain(holdReason, "причина удержания доходит дословно")
            .And.Contain("удержанием самой фичи", "человек видит, что именно остановило запуск")
            .And.NotContain("доступность провайдера", "ложный совет о провайдере — только для сбоев провайдера")
            .And.NotContain("Проверьте модель", "и ложный совет про модель — тоже")
            .And.NotContain("..", "ex.Message уже оканчивается точкой — шаблон не удваивает её");
        StageOf(session.Id).Should().Be(TeamImplementStage.AwaitingDecision);
    }

    // ADR-016, вариант А плана §5: под-задача ждала устройство локального проекта и не
    // дождалась за потолок — карточка в ленте штаба с причиной, не тишина
    [Fact]
    public async Task ПодЗадачаНеДождаласьУстройства_КарточкаСПричинойВЛентеШтаба()
    {
        var (session, plan) = await MakeRunningStabAsync("wave-device-wait");
        var created = await _sut.StartWaveAsync(session, plan, TeamWaveTrigger.UserCommand);
        var task = created[0];

        await _sut.OnTaskNotLaunchedAsync(task, "устройство локального проекта так и не стало доступно");

        var card = (await ((ITeamHistoryStore)_sessions).GetOpenTeamEscalationsAsync(session.Id))
            .Should().ContainSingle(c => c.TaskId == task.Id).Which;
        card.Kind.Should().Be(TeamEscalationKind.TaskFailed);
        card.Details.Should().Contain("так и не стало доступно").And.Contain("устройство проекта");
        StageOf(session.Id).Should().Be(TeamImplementStage.AwaitingDecision);
    }

    [Fact]
    public async Task StartWave_ВтораяВолнаЖдётЗакрытияПервой()
    {
        var (session, backend, frontend) = await MakeStabAsync("wave-wait");
        var plan = MakePlan(backend, frontend);
        var first = await _sut.StartWaveAsync(session, plan, TeamWaveTrigger.UserCommand);

        // Задача первой волны ещё в работе — вторую не раздаём
        var blocked = await _sut.StartWaveAsync(session, plan, TeamWaveTrigger.UserCommand);
        blocked.Should().BeEmpty("волна 2 зависит от невыполненной волны 1");
        plan.Subtasks[1].TaskId.Should().BeNull();

        // Первая закрыта — вторая уходит исполнителю
        _tasks.Update(first[0].Id, new UpdateTaskRequest(Status: TaskItemStatus.Done));
        var second = await _sut.StartWaveAsync(session, plan, TeamWaveTrigger.UserCommand);

        second.Should().HaveCount(1);
        second[0].PersonaId.Should().Be(frontend.Id);
        plan.Subtasks[1].TaskId.Should().Be(second[0].Id);
        // C1c (I5): номер волны — уровень графа `after` step-задач. Связь «вторая после
        // первой» план не переносит в After (его подставляет маршрут эпика) — задаём её фактом.
        _tasks.GetById(second[0].Id)!.Stage = new StageSnapshot { After = [plan.Subtasks[0].Id] };
        WaveOf(session.Id).WaveNumber.Should().Be(2);
    }

    [Fact]
    public async Task StartWave_ПланРоздан_ПовторныйВызовНичегоНеСоздаёт()
    {
        var (session, backend, frontend) = await MakeStabAsync("wave-done");
        var plan = MakePlan(backend, frontend);
        var first = await _sut.StartWaveAsync(session, plan, TeamWaveTrigger.UserCommand);
        _tasks.Update(first[0].Id, new UpdateTaskRequest(Status: TaskItemStatus.Done));
        var second = await _sut.StartWaveAsync(session, plan, TeamWaveTrigger.UserCommand);
        _tasks.Update(second[0].Id, new UpdateTaskRequest(Status: TaskItemStatus.Done));

        var extra = await _sut.StartWaveAsync(session, plan, TeamWaveTrigger.UserCommand);

        extra.Should().BeEmpty("все под-задачи плана уже розданы");
        // P1-2: артефакт плана — не дубль волны, считаются step-задачи
        _tasks.GetByProject(session.ProjectId!).Where(t => t.Role != TaskRoles.Plan)
            .Should().HaveCount(2, "дублей задач нет");
    }

    [Fact]
    public async Task StartWave_БезРежима_НичегоНеДелает()
    {
        var (session, backend, frontend) = await MakeStabAsync("wave-nomode");
        await _sessions.SetTeamImplementAsync(session.Id, enabled: false, userId: UserId);
        var plan = MakePlan(backend, frontend);

        var created = await _sut.StartWaveAsync(_sessions.GetById(session.Id)!, plan, TeamWaveTrigger.UserCommand);

        created.Should().BeEmpty();
        _tasks.GetByProject(session.ProjectId!).Should().BeEmpty();
    }

    [Fact]
    public async Task StartWave_ШтабВWorktree_ОписаниеНазываетРабочееДерево()
    {
        var (session, backend, frontend) = await MakeStabAsync("wave-worktree");
        session.WorktreePath = Path.Combine(_dir, "wt", "feature-x");
        session.WorktreeBranch = "feature/x";
        var plan = MakePlan(backend, frontend);

        var created = await _sut.StartWaveAsync(session, plan, TeamWaveTrigger.UserCommand);

        created[0].Description.Should().Contain(session.WorktreePath,
            "исполнитель обязан знать, что работа идёт в worktree, а не в основном репо");
        created[0].Description.Should().Contain("feature/x");
    }

    [Fact]
    public async Task StartWave_ШтабВWorktree_ПодЗадачаНесётДеревоПолем()
    {
        // Источник правды — поле задачи: по нему чат-исполнитель стартует прямо в дереве
        // (TaskExecutionService → SessionManager.AttachWorktreeAsync), а не «догадывается»
        // из текста описания
        var (session, backend, frontend) = await MakeStabAsync("wave-worktree-field");
        session.WorktreePath = Path.Combine(_dir, "wt", "feature-y");
        session.WorktreeBranch = "feature/y";
        var plan = MakePlan(backend, frontend);

        var created = await _sut.StartWaveAsync(session, plan, TeamWaveTrigger.UserCommand);

        created[0].WorktreePath.Should().Be(session.WorktreePath);
        created[0].WorktreeBranch.Should().Be("feature/y");
    }

    [Fact]
    public async Task StartWave_ШтабБезWorktree_ПодЗадачаБезДерева()
    {
        var (session, backend, frontend) = await MakeStabAsync("wave-no-worktree");
        var plan = MakePlan(backend, frontend);

        var created = await _sut.StartWaveAsync(session, plan, TeamWaveTrigger.UserCommand);

        created[0].WorktreePath.Should().BeNull("исполнитель стартует в корне проекта");
    }

    // --- Выбор волны (чистая логика зависимостей) ---

    [Fact]
    public void SelectWave_ПервойИдётМинимальнаяВолна()
    {
        var plan = MakePlan(MakeStubPersona("b"), MakeStubPersona("f"));

        var (wave, subtasks) = TeamWaveService.SelectWave(plan, _ => false);

        wave.Should().Be(1);
        subtasks.Should().ContainSingle().Which.Wave.Should().Be(1);
    }

    [Fact]
    public void SelectWave_НезакрытаяПредыдущаяВолнаБлокируетСледующую()
    {
        var plan = MakePlan(MakeStubPersona("b"), MakeStubPersona("f"));
        plan.Subtasks[0].TaskId = "task-1";

        var (wave, subtasks) = TeamWaveService.SelectWave(plan, _ => false);

        wave.Should().Be(2);
        subtasks.Should().BeEmpty("задача волны 1 не в Done");
    }

    [Fact]
    public void SelectWave_ЗакрытаяПредыдущаяОткрываетСледующую()
    {
        var plan = MakePlan(MakeStubPersona("b"), MakeStubPersona("f"));
        plan.Subtasks[0].TaskId = "task-1";

        var (wave, subtasks) = TeamWaveService.SelectWave(plan, id => id == "task-1");

        wave.Should().Be(2);
        subtasks.Should().ContainSingle().Which.Wave.Should().Be(2);
    }

    [Fact]
    public void SubtaskDescription_БезWorktree_НеУпоминаетРабочееДерево()
    {
        var plan = MakePlan(MakeStubPersona("b"), MakeStubPersona("f"));

        var text = TeamImplementPrompts.SubtaskDescription(plan, plan.Subtasks[0], null, null);

        text.Should().NotContain("worktree");
        text.Should().Contain("## Что сделать");
        text.Should().Contain("## Файлы во владении");
        text.Should().Contain("## Критерий готовности");
        text.Should().Contain("волне 1 из 2");
    }

    // --- Правило «любая работа — через задачу» ---

    [Fact]
    public void CoordinatorTurn_НесётПравилоЗадачиИСтадиюВолны()
    {
        // C1c (I5): стадия и волна — вычисленные аргументы, а не поля модели
        var team = new SessionTeamImplement();

        var text = TeamImplementPrompts.CoordinatorTurn(team, TeamImplementStage.Wave, 1, 2);

        // A1 (ADR-043 §3, 669404bfb): дубль правила заменён ссылкой на директиву — ход
        // несёт правило как отсылку, а не пересказ (дефект 1753d461)
        text.Should().Contain("через задачу");
        text.Should().Contain("директиве оркестратора", "правило живёт в директиве, ход — отсылка");
        text.Should().Contain("волна 1 из 2");
        text.Should().Contain("Сам файлы не правишь", "правило включено по умолчанию");
    }

    [Fact]
    public void CoordinatorTurn_ПравилоСнято_ПроОтключённыеИнструментыМолчит()
    {
        var team = new SessionTeamImplement { CoordinatorNoCode = false };

        TeamImplementPrompts.CoordinatorTurn(team, TeamImplementStage.Idle).Should().NotContain("Сам файлы не правишь");
    }

    [Fact]
    public void CoordinatorDisallowed_ИменаИзвестныCli()
    {
        // Неизвестное имя в deny-правиле роняет запуск claude с кодом 1 — сверяемся
        // с рабочим списком профиля «Только чтение»
        TeamImplementPrompts.CoordinatorDisallowed.Should()
            .BeSubsetOf(PersonaAccessPolicy.ReadOnlyDisallowed);
    }

    private Persona MakeStubPersona(string name) => _personas.Create(UserId, name, null, null, null, null,
        null, PersonaScope.Global, null, null, null, memoryEnabled: false);

    // --- Э4: автономный цикл волн, бюджет, перевыдача, зависание ---

    // Штаб с ОПУБЛИКОВАННОЙ карточкой плана: автономный цикл ходит именно по ней
    // (team.PlanCardId → карточка в ленте), а не по объекту плана из теста.
    private async Task<(Session Session, TeamImplementPlan Plan)> MakeRunningStabAsync(string name, bool autoWaves = true,
        bool onFeature = true)
    {
        var (session, backend, frontend) = await MakeStabAsync(name, onFeature: onFeature);
        await _sessions.SetTeamImplementAutoAsync(session.Id, autoWaves, UserId);
        _fx.PlannerAnswer = $$"""
            {"summary":"Экспорт задач в CSV","subtasks":[
              {"title":"Эндпоинт экспорта","goal":"GET /api/tasks/export",
               "executorPersonaId":"{{backend.Id}}","executorRationale":"Серверная часть — его зона",
               "files":["backend/Controllers/TasksController.cs"],"wave":1,"doneCriteria":"отдаёт CSV"},
              {"title":"Кнопка «Экспорт»","goal":"Кнопка в тулбаре",
               "executorPersonaId":"{{frontend.Id}}","executorRationale":"UI — её зона",
               "files":["frontend/src/components/Toolbar.tsx"],"wave":2,"doneCriteria":"файл скачивается"}]}
            """;
        var (plan, reason) = await _sessions.CreateTeamPlanAsync(session.Id, "Экспорт задач в CSV", UserId);
        reason.Should().BeNull();

        // Держим штаб «занятым»: закрытие волны шлёт координатору сводку (summaryTurn), а у
        // свободного чата это запускает РЕАЛЬНЫЙ ход claude (TestLauncherFactory → LocalProcessRunner).
        // На CI (ubuntu без claude) такой ход падает мгновенно и асинхронно через
        // HandleTeamTurnEndAsync переводит только что выставленную стадию Checking в AwaitingDecision —
        // проверка входа в Checking гоняется с этим падением. При статусе Working сводка уходит
        // в очередь (EnqueuePending), процесс не стартует, стадия детерминирована. Ход штаба тесты
        // класса и так симулируют вручную (HandleTeamTurnEndAsync), на реальный запуск не полагаясь.
        var running = _sessions.GetById(session.Id)!;
        running.Status = SessionStatus.Working;
        return (running, plan!);
    }

    private SessionTeamImplement Team(string sessionId) => _sessions.GetById(sessionId)!.TeamImplement!;

    // Бюджетных гейтов нет (фича «Снять бюджетные лимиты», 12.12.2026): волна стартует,
    // пока не мешает Stopped, стадия-ожидание или открытая не-блокер карточка. Старые
    // фикстуры с MaxTasks/MaxWaves/MaxRuns=1 читаются и не блокируют раздачи — покрытие в
    // LegacyTeamFixturesTests (c1 приёмки).

    [Fact]
    public async Task StartWave_ПослеОстановкиЧеловеком_НовыеВолныНеСтартуют()
    {
        var (session, backend, frontend) = await MakeStabAsync("wave-stopped");
        var plan = MakePlan(backend, frontend);
        await _sessions.StopTeamImplementAsync(session.Id, UserId);

        var created = await _sut.StartWaveAsync(_sessions.GetById(session.Id)!, plan, TeamWaveTrigger.UserCommand);

        created.Should().BeEmpty();
        _tasks.GetByProject(session.ProjectId!).Should().BeEmpty();
    }

    [Fact]
    public async Task ЗакрытиеВолны_Авто_СледующаяВолнаСтартуетСама()
    {
        var (session, plan) = await MakeRunningStabAsync("wave-auto");
        var first = await _sut.StartWaveAsync(session, plan, TeamWaveTrigger.UserCommand);
        first.Should().ContainSingle();

        // Исполнитель закрыл задачу — единственный путь в Done поднимает событие
        _tasks.Update(first[0].Id, new UpdateTaskRequest(Status: TaskItemStatus.Done));
        await _sut.OnTeamTaskDoneAsync(_tasks.GetById(first[0].Id)!);

        var wave2 = _tasks.GetByProject(session.ProjectId!)
            .Where(t => t.Labels.Contains("волна 2")).ToList();
        wave2.Should().ContainSingle("при авто-волнах следующая уходит без согласования");
        // C1c (I5): номер волны — уровень графа `after`; связь «вторая после первой» задаём
        // фактом (план её в After не переносит). Закрытость первой — её step-задача Done.
        _tasks.GetById(wave2[0].Id)!.Stage = new StageSnapshot { After = [plan.Subtasks[0].Id] };
        WaveOf(session.Id).WaveNumber.Should().Be(2);
        _tasks.GetById(first[0].Id)!.Status.Should().Be(TaskItemStatus.Done, "волна 1 закрыта");
        StageOf(session.Id).Should().Be(TeamImplementStage.Wave, "карточки между волнами не появляются");
    }

    [Fact]
    public async Task ЗакрытиеВолны_АвтоСнято_СледующаяЖдётРешенияЧеловека()
    {
        var (session, plan) = await MakeRunningStabAsync("wave-manual", autoWaves: false);
        var first = await _sut.StartWaveAsync(session, plan, TeamWaveTrigger.UserCommand);

        _tasks.Update(first[0].Id, new UpdateTaskRequest(Status: TaskItemStatus.Done));
        await _sut.OnTeamTaskDoneAsync(_tasks.GetById(first[0].Id)!);

        _tasks.GetByProject(session.ProjectId!).Where(t => t.Labels.Contains("волна 2"))
            .Should().BeEmpty("без авто волна ждёт кнопки");
        StageOf(session.Id).Should().Be(TeamImplementStage.AwaitingDecision);
    }

    // C1b3 (доработка по блокеру): в интервью и на подтверждении плана человек решает план
    // сам — авто-гейт-карточка «Запустить следующую?» не поднимается поверх его решения
    // (в интервью она ещё и вторая карточка в ленте, на подтверждении — гейт мимо плана).
    [Theory]
    [InlineData(TeamImplementPhase.Interview)]
    [InlineData(TeamImplementPhase.Confirming)]
    public async Task ЗакрытиеВолны_ПокаЧеловекРешаетПлан_ГейтНеПоднимает(TeamImplementPhase phase)
    {
        var (session, plan) = await MakeRunningStabAsync($"wave-phase-{phase}", autoWaves: false);
        var first = await _sut.StartWaveAsync(session, plan, TeamWaveTrigger.UserCommand);
        SetPhase(session.Id, phase);

        _tasks.Update(first[0].Id, new UpdateTaskRequest(Status: TaskItemStatus.Done));
        await _sut.OnTeamTaskDoneAsync(_tasks.GetById(first[0].Id)!);

        var open = await _sessions.ListOpenEscalationsAsync(session.Id);
        open.Should().NotContain(c => c.Kind == TeamEscalationKind.WaveGate,
            "человек решает план сам — авто-гейт пришёл бы поверх его решения");
        _tasks.GetByProject(session.ProjectId!).Where(t => t.Labels.Contains("волна 2"))
            .Should().BeEmpty("без карточки-гейта раздачи без человека нет");
    }

    [Fact]
    public async Task ЗакрытиеВолны_ПовторныйКолбэк_ВторойРазНеЗакрывает()
    {
        var (session, plan) = await MakeRunningStabAsync("wave-twice");
        var first = await _sut.StartWaveAsync(session, plan, TeamWaveTrigger.UserCommand);
        _tasks.Update(first[0].Id, new UpdateTaskRequest(Status: TaskItemStatus.Done));

        await _sut.OnTeamTaskDoneAsync(_tasks.GetById(first[0].Id)!);
        await _sut.OnTeamTaskDoneAsync(_tasks.GetById(first[0].Id)!);

        // P1-2: артефакт плана — не дубль волны, считаются step-задачи
        _tasks.GetByProject(session.ProjectId!).Where(t => t.Role != TaskRoles.Plan)
            .Should().HaveCount(2, "дублей задач второй волны нет");
    }

    [Fact]
    public async Task ЗакрытиеПоследнейВолны_ПереводитВПроверку()
    {
        var (session, plan) = await MakeRunningStabAsync("wave-last");
        var first = await _sut.StartWaveAsync(session, plan, TeamWaveTrigger.UserCommand);
        _tasks.Update(first[0].Id, new UpdateTaskRequest(Status: TaskItemStatus.Done));
        await _sut.OnTeamTaskDoneAsync(_tasks.GetById(first[0].Id)!);

        var second = _tasks.GetByProject(session.ProjectId!).First(t => t.Labels.Contains("волна 2"));
        _tasks.Update(second.Id, new UpdateTaskRequest(Status: TaskItemStatus.Done));
        await _sut.OnTeamTaskDoneAsync(_tasks.GetById(second.Id)!);

        StageOf(session.Id).Should().Be(TeamImplementStage.Checking,
            "волны кончились — координатор проверяет результат и подводит итог");
    }

    // --- Minor (волна 3): кнопки skip/drop/editRest карточки эскалации двигают бэкенд ---

    [Fact]
    public async Task RespondEscalation_Skip_ЗакрываетПодЗадачуИЗапускаетСледующуюВолну()
    {
        // Раньше кнопка ничего не делала: под-задача оставалась незакрытой, и волна не могла
        // закрыться до ручного tasks_complete.
        var (session, plan) = await MakeRunningStabAsync("wave-skip");
        var first = await _sut.StartWaveAsync(session, plan, TeamWaveTrigger.UserCommand);
        var task = first[0];
        var escalation = new TeamEscalation
        {
            Kind = TeamEscalationKind.TaskFailed,
            Title = "Задача провалилась дважды",
            TaskId = task.Id,
            Wave = 1,
            Actions = TeamEscalationActions.For(TeamEscalationKind.TaskFailed),
        };
        await ((ITeamHistoryStore)_sessions).PublishTeamEscalationAsync(session.Id, escalation);

        var ok = await _sessions.RespondTeamEscalationAsync(session.Id, escalation.Id, "skip", userId: UserId);

        ok.Should().BeTrue();
        _tasks.GetById(task.Id)!.Status.Should().Be(TaskItemStatus.Done,
            "пропущенная под-задача не должна вечно висеть открытой — иначе волна не закроется");
        await _sut.OnTeamTaskDoneAsync(_tasks.GetById(task.Id)!);
        var wave2 = _tasks.GetByProject(session.ProjectId!).Where(t => t.Labels.Contains("волна 2")).ToList();
        wave2.Should().ContainSingle("волна 1 закрыта пропуском — авто-волны раздают следующую");
    }

    [Fact]
    public async Task RespondEscalation_Drop_ЗакрываетПодЗадачуСПояснением()
    {
        var (session, plan) = await MakeRunningStabAsync("wave-drop", autoWaves: false);
        var first = await _sut.StartWaveAsync(session, plan, TeamWaveTrigger.UserCommand);
        var task = first[0];
        var escalation = new TeamEscalation
        {
            Kind = TeamEscalationKind.Blocker,
            Title = "Исполнитель застрял",
            TaskId = task.Id,
            Wave = 1,
            Actions = TeamEscalationActions.For(TeamEscalationKind.Blocker),
        };
        await ((ITeamHistoryStore)_sessions).PublishTeamEscalationAsync(session.Id, escalation);

        var ok = await _sessions.RespondTeamEscalationAsync(session.Id, escalation.Id, "drop", userId: UserId);

        ok.Should().BeTrue();
        var dropped = _tasks.GetById(task.Id)!;
        dropped.Status.Should().Be(TaskItemStatus.Done);
        dropped.ResultMarkdown.Should().Contain("Снято", "человек должен видеть, что задачу сняли, а не забыли");
    }

    // ─── Требования фичи и Acceptance (разрез «требования фичи и сходимость», c3) ───
    // Три Update-пути TeamWaveService (снятие волной, перевыдача, маркер plan-задачи)
    // правят статус/описание и НЕ затирают Acceptance — на каждом пути свой сторож.

    [Fact]
    public async Task ФиналШтабаПолучаетАвтокритерииТребованийЭпика()
    {
        var (session, epic, plan, _, _) = await MakeFeatureStabAsync("staff-final-requirements",
            acceptance: [new("R1", "первое"), new("R2", "второе")]);
        var first = await _sut.StartWaveAsync(session, plan, TeamWaveTrigger.UserCommand);

        // Волна 2 раздаётся автоматически при закрытии волны 1; закрытие последней
        // волны заводит final (EnsureFinalTaskAsync → TaskManager.Create).
        _tasks.Update(first[0].Id, new UpdateTaskRequest(Status: TaskItemStatus.Done));
        await _sut.OnTeamTaskDoneAsync(_tasks.GetById(first[0].Id)!);
        var second = _tasks.GetByProject(session.ProjectId!).First(t => t.Labels.Contains("волна 2"));
        _tasks.Update(second.Id, new UpdateTaskRequest(Status: TaskItemStatus.Done));
        await _sut.OnTeamTaskDoneAsync(_tasks.GetById(second.Id)!);

        var final = _tasks.GetByProject(session.ProjectId!).LastOrDefault(t => t.Role == TaskRoles.Final);
        final.Should().NotBeNull("закрытие последней волны заводит финальную проверку");
        // Автокритерии финала: на каждый R — один критерий (тот же id/текст, Covers=[id]).
        final!.Acceptance.Select(c => c.Id).Should().Equal("R1", "R2");
        final.Acceptance[0].Text.Should().Be("первое");
        final.Acceptance[0].Covers.Should().Equal("R1");
        final.Acceptance[1].Covers.Should().Equal("R2");
    }

    [Fact]
    public async Task СнятиеПодЗадачиВолной_НеЗатираетAcceptance()
    {
        var (session, epic, plan, _, _) = await MakeFeatureStabAsync("staff-drop-acceptance",
            acceptance: [new("R1", "первое")]);
        var created = await _sut.StartWaveAsync(session, plan, TeamWaveTrigger.UserCommand);
        var task = created[0];
        // Постановщик выдаёт шагу критерий с трассировкой на требование эпика. Свидетельство —
        // чтобы снятие волной РЕАЛЬНО закрыло задачу (гейт критериев единый: без него
        // DropSubtaskAsync упрётся в EnsureClosable, и путь не отработает).
        _tasks.Update(task.Id, new UpdateTaskRequest(
            Acceptance: [new AcceptanceCriterion("c1", "критерий", ["R1"])]));
        _tasks.Update(task.Id, new UpdateTaskRequest(
            Evidence: [new AcceptanceEvidence("c1", "прогон", "ок")]));
        var before = _tasks.GetById(task.Id)!.Acceptance;

        var escalation = new TeamEscalation
        {
            Kind = TeamEscalationKind.Blocker,
            Title = "Исполнитель застрял",
            TaskId = task.Id,
            Wave = 1,
            Actions = TeamEscalationActions.For(TeamEscalationKind.Blocker),
        };
        await ((ITeamHistoryStore)_sessions).PublishTeamEscalationAsync(session.Id, escalation);
        var ok = await _sessions.RespondTeamEscalationAsync(session.Id, escalation.Id, "drop", userId: UserId);

        ok.Should().BeTrue();
        var after = _tasks.GetById(task.Id)!;
        after.Status.Should().Be(TaskItemStatus.Done, "путь отработал по-настоящему: задачу сняли");
        after.Acceptance.Should().Equal(before, "снятие волной правит статус/итог, Acceptance не трогает");
    }

    [Fact]
    public async Task ПеревыдачаПодЗадачи_НеЗатираетAcceptance()
    {
        var (session, epic, plan, _, _) = await MakeFeatureStabAsync("staff-retry-acceptance",
            acceptance: [new("R1", "первое")]);
        var created = await _sut.StartWaveAsync(session, plan, TeamWaveTrigger.UserCommand);
        var task = created[0];
        _tasks.Update(task.Id, new UpdateTaskRequest(
            Acceptance: [new AcceptanceCriterion("c1", "критерий", ["R1"])]));
        var before = _tasks.GetById(task.Id)!.Acceptance;

        var failed = _tasks.MarkClaudeResult(task.Id, "error")!;
        await _sut.OnTaskFailedAsync(failed);

        var after = _tasks.GetById(task.Id)!;
        after.Description.Should().Contain("Повторная попытка", "путь отработал: перевыдача дописала описание");
        after.Acceptance.Should().Equal(before, "перевыдача дописывает описание, Acceptance не трогает");
    }

    [Fact]
    public async Task МаркерПланЗадачиПриАдаптации_НеЗатираетAcceptance()
    {
        // onFeature: false — эпик с требованием R1 и маршрутом Executor=task заводим сами:
        // MakeStabAsync создал бы эпик без acceptance и без нужного маршрута.
        var (session, _, _) = await MakeStabAsync("wave-plan-marker", onFeature: false);
        // Маршрут с Executor=task на этапе plan — план ведёт задача (P2-6):
        // её закрытие превращает plan-задачу в карточку плана и дописывает маркер.
        var epic = _tasks.Create(session.ProjectId!, UserId, new CreateTaskRequest(
            Title: "Фича штаба", Role: TaskRoles.Feature, SourceSessionId: session.Id,
            CreatedByHuman: false, Acceptance: [new("R1", "первое")]));
        _tasks.ConfirmWorkflow(epic.Id, new FeatureWorkflow
        {
            TemplateId = "test-plan-marker",
            Scope = "global",
            Stages =
            [
                new RouteStage { Id = "plan", Role = TaskRoles.Plan, Title = "План",
                    Approval = true, Executor = WorkflowStageExecutors.Task },
                new RouteStage { Id = "step", Role = TaskRoles.Step, Title = "Шаги", After = ["plan"] },
                new RouteStage { Id = "final", Role = TaskRoles.Final, Title = "Финал", After = ["step"] },
            ],
            ConfirmedVersion = 1,
            ConfirmedAt = DateTime.UtcNow,
        }, onlyIfUnconfirmed: false, source: WorkflowConfirmationSources.Human);
        ((ITeamRunState)_sessions).WithTeamState(session.Id, t => { t.FeatureId = epic.Id; return true; });

        var planTask = _tasks.Create(session.ProjectId!, UserId, new CreateTaskRequest(
            Title: "План фичи", Role: TaskRoles.Plan, FeatureId: epic.Id,
            SourceSessionId: session.Id, CreatedByHuman: false,
            Acceptance: [new AcceptanceCriterion("c1", "критерий плана", ["R1"])],
            PlanSteps: [new PlannedStep { StepRef = "B1", Title = "шаг" }]));
        // Закрытие plan-задачи с критерием требует свидетельство (гейт единый) — даём его,
        // чтобы путь дошёл до маркера, а не застрял на закрытии.
        _tasks.Update(planTask.Id, new UpdateTaskRequest(
            Status: TaskItemStatus.Done, Evidence: [new AcceptanceEvidence("c1", "прогон", "ок")]));
        var before = _tasks.GetById(planTask.Id)!.Acceptance;

        await _sut.OnTeamTaskDoneAsync(_tasks.GetById(planTask.Id)!);

        var after = _tasks.GetById(planTask.Id)!;
        after.Description.Should().Contain(TaskManager.PlanTaskMarker(planTask.Id),
            "путь отработал: адаптер опубликовал карточку и дописал маркер");
        after.Acceptance.Should().Equal(before, "допись маркера правит описание, Acceptance не трогает");
    }

    // ─── Трассировка «требование → шаг» (разрез «требования фичи и сходимость» §1, шаг 2B) ───
    // Встроенный планировщик: связь под-задачи на требования эпика (acceptance в JSON плана)
    // доходит до Create step-задачи (критерии с Covers) и артефакта плана (PlannedStep.Acceptance).

    // План на две под-задачи ОДНОЙ волны с разными требованиями (встроенный планировщик).
    private const string TracePlannerAnswer = """
        {"summary":"Два шага с требованиями","subtasks":[
          {"title":"Бэкенд","goal":"г","executorPersonaId":"__BACKEND__","executorRationale":"бэк",
           "files":[],"wave":1,"doneCriteria":"д","acceptance":["R1"]},
          {"title":"Фронт","goal":"г","executorPersonaId":"__FRONTEND__","executorRationale":"фронт",
           "files":[],"wave":1,"doneCriteria":"д","acceptance":["R2"]}]}
        """;

    private string TraceAnswer(Persona backend, Persona frontend) => TracePlannerAnswer
        .Replace("__BACKEND__", backend.Id).Replace("__FRONTEND__", frontend.Id);

    [Fact]
    public async Task ВолнаНесётСвязиПланаВStepЗадачиИАртефакт()
    {
        var (session, _, plan, _, _) = await MakeFeatureStabAsync("wave-trace-embedded",
            acceptance: [new("R1", "первое"), new("R2", "второе")],
            plannerAnswer: TraceAnswer);
        var created = await _sut.StartWaveAsync(session, plan, TeamWaveTrigger.UserCommand);
        created.Should().HaveCount(2, "обе под-задачи в волне 1");

        // Step-задача несёт Covers: на каждый R — один критерий, id/текст как у эпика
        // (единый источник истины), Covers=[свой id] — маркер как у автокритериев финала.
        var first = created.Single(t => t.StepRef == plan.Subtasks[0].Id);
        first.Acceptance.Select(c => c.Id).Should().Equal("R1");
        first.Acceptance[0].Text.Should().Be("первое");
        first.Acceptance[0].Covers.Should().Equal("R1");
        var second = created.Single(t => t.StepRef == plan.Subtasks[1].Id);
        second.Acceptance.Single().Id.Should().Be("R2");
        second.Acceptance.Single().Covers.Should().Equal("R2");

        // Артефакт плана: связи сохранены (PlannedStep.Acceptance), привязка к StepRef, не к позиции
        var artifact = _tasks.GetByProject(session.ProjectId!).Single(t => t.Role == TaskRoles.Plan);
        artifact.PlanSteps!.Should().HaveCount(2);
        artifact.PlanSteps![0].StepRef.Should().Be(plan.Subtasks[0].Id);
        artifact.PlanSteps![0].Acceptance.Should().Equal("R1");
        artifact.PlanSteps![1].StepRef.Should().Be(plan.Subtasks[1].Id);
        artifact.PlanSteps![1].Acceptance.Should().Equal("R2");
    }

    [Fact]
    public async Task НевалиднаяСсылкаТрассировки_ВолнаОтклоненаБезЗаписи()
    {
        // Планировщик выдумал id требования (или R удалён из эпика после планирования):
        // сверка до первой записи — штатный отказ волны, без частичной записи.
        var (session, _, plan, _, _) = await MakeFeatureStabAsync("wave-trace-dangling",
            acceptance: [new("R1", "первое")],
            plannerAnswer: (b, f) => TraceAnswer(b, f).Replace("\"R2\"", "\"R9\""));
        var created = await _sut.StartWaveAsync(session, plan, TeamWaveTrigger.UserCommand);
        created.Should().BeEmpty("невалидная ссылка — штатный отказ волны");
        var inStore = _tasks.GetByProject(session.ProjectId!);
        inStore.Should().NotContain(t => t.Role == TaskRoles.Step,
            "step-задач нет — отказ до раздачи");
        inStore.Should().NotContain(t => t.Role == TaskRoles.Plan,
            "артефакта плана нет — отказ до любой записи");
    }

    [Fact]
    public async Task НевалиднаяСсылкаБудущейВолны_АртефактПланаНеПишется()
    {
        // M1 (ревью 037b932c, доработка 2B): артефакт плана (RecordStaffPlan) пишет
        // Acceptance ВСЕХ под-задач и идемпотентен по маркеру plan.Id:version. Сверка
        // только по текущей волне пропускала неизвестный R9 волны 2 — артефакт залипал
        // со ссылкой на несуществующее требование навсегда. Инвариант: в сторе не бывает
        // ссылки на несуществующее требование — сверка идёт по всему плану до записи.
        var (session, _, plan, _, _) = await MakeFeatureStabAsync("wave-trace-dangling-later-wave",
            acceptance: [new("R1", "первое")],
            plannerAnswer: (b, f) => $$"""
                {"summary":"Две волны, вторая ссылается на неизвестное требование","subtasks":[
                  {"title":"Бэкенд","goal":"г","executorPersonaId":"{{b.Id}}","executorRationale":"бэк",
                   "files":[],"wave":1,"doneCriteria":"д","acceptance":["R1"]},
                  {"title":"Фронт","goal":"г","executorPersonaId":"{{f.Id}}","executorRationale":"фронт",
                   "files":[],"wave":2,"doneCriteria":"д","acceptance":["R9"]}]}
                """);
        plan.Subtasks.Select(s => s.Wave).Distinct().Should().HaveCount(2,
            "план из двух волн — ровно сценарий M1");
        plan.Subtasks.Single(s => s.Wave == 2).Acceptance!
            .Should().Equal(new[] { "R9" }, "сценарий задан: в волне 2 неизвестное требование эпика");

        var created = await _sut.StartWaveAsync(session, plan, TeamWaveTrigger.UserCommand);
        created.Should().BeEmpty("неизвестный R9 в волне 2 — сверка по всему плану отклоняет раздачу");

        var inStore = _tasks.GetByProject(session.ProjectId!);
        inStore.Should().NotContain(t => t.Role == TaskRoles.Plan,
            "артефакт плана не записан — висящая ссылка не залипает");
        inStore.Should().NotContain(t => t.Role == TaskRoles.Step,
            "волна 1 не пишет частично — step-задач нет");
        inStore.Where(t => t.PlanSteps is not null)
            .Any(t => t.PlanSteps!.Any(s => s.Acceptance?.Contains("R9") == true))
            .Should().BeFalse("в сторе нет ни одной записи со ссылкой на несуществующее требование R9");
    }

    [Fact]
    public async Task ПовторныйRunIPerevychadcha_SokhranyayutIdTekstICovers()
    {
        var (session, _, plan, _, _) = await MakeFeatureStabAsync("wave-trace-reissue",
            acceptance: [new("R1", "первое"), new("R2", "второе")],
            plannerAnswer: TraceAnswer);
        var first = await _sut.StartWaveAsync(session, plan, TeamWaveTrigger.UserCommand);
        first.Should().HaveCount(2);
        static (string Ref, string Title, string Covers) Snapshot(TaskItem t) =>
            (t.StepRef!, t.Title, string.Join(",", t.Acceptance.SelectMany(c => c.Covers ?? [])));
        var before = first.ToDictionary(t => t.Id, Snapshot);

        // Повторная раздача той же версии: волна пуста (под-задачи розданы), задачи целы —
        // id (StepRef), текст и Covers сохранены, дублей нет.
        var repeat = await _sut.StartWaveAsync(session, plan, TeamWaveTrigger.UserCommand);
        repeat.Should().BeEmpty("повторный Run той же версии не создаёт дублей");
        foreach (var t in first)
        {
            var live = _tasks.GetById(t.Id)!;
            Snapshot(live).Should().Be(before[t.Id],
                "повторная раздача не пересоздаёт задачи: id, текст и Covers сохранены");
        }

        // Перевыдача после провала: Update дописывает только описание — связи нетронуты.
        var failed = _tasks.MarkClaudeResult(first[0].Id, "error")!;
        await _sut.OnTaskFailedAsync(failed);
        var after = _tasks.GetById(first[0].Id)!;
        after.Description.Should().Contain("Повторная попытка", "путь отработал: перевыдача дописала описание");
        Snapshot(after).Should().Be(before[first[0].Id],
            "перевыдача правит описание, id/текст/Covers сохранены");
    }

    // Конкурентность (разрез §Конкурентность, шаг 2B): два Run одной версии — один шаг
    // по ключу плана и stepRef; поздний СТАРЫЙ план после новой версии не меняет связи.
    // Барьер — без задержек. Мутация «снятие проверки версии» (гард plan.Version < t.PlanVersion
    // в StartWaveCoreAsync) краснит вторую часть: поздний старый план раздался бы и записал
    // свои ссылки (артефакт + step-задачи старой версии).
    [Fact]
    public async Task ParallelPlanCovers()
    {
        var (session, _, plan, backend, _) = await MakeFeatureStabAsync("parallel-covers",
            acceptance: [new("R1", "первое"), new("R2", "второе")],
            plannerAnswer: TraceAnswer);

        // Часть A: два параллельных Run одной версии. Барьер: каждый Run входит в раздачу
        // только когда второй готов — семафор волны сериализует, второй находит план розданным.
        var goA = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var goB = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        async Task<IReadOnlyList<TaskItem>> RunA()
        {
            goB.SetResult();
            await goA.Task;
            return await _sut.StartWaveAsync(session, plan, TeamWaveTrigger.UserCommand);
        }
        async Task<IReadOnlyList<TaskItem>> RunB()
        {
            goA.SetResult();
            await goB.Task;
            return await _sut.StartWaveAsync(session, plan, TeamWaveTrigger.UserCommand);
        }
        var results = await Task.WhenAll(RunA(), RunB());
        var (a, b) = (results[0], results[1]);
        var all = new List<TaskItem>([.. a, .. b]);
        all.Should().HaveCount(2, "два Run одной версии — один шаг по ключу плана и stepRef");
        all.Select(t => t.StepRef).Distinct().Should().HaveCount(2);
        all.Select(t => t.Id).Distinct().Should().HaveCount(2);
        all.Single(t => t.StepRef == plan.Subtasks[0].Id).Acceptance
            .Select(c => c.Covers!.Single()).Should().Equal("R1");
        all.Single(t => t.StepRef == plan.Subtasks[1].Id).Acceptance
            .Select(c => c.Covers!.Single()).Should().Equal("R2");

        // Часть B: новая версия v2 роздана (свои ссылки), затем поздний Run СТАРОГО плана
        // (Version=1, никогда не раздавался): волна держится гардом версий — связи не меняются.
        ((ITeamRunState)_sessions).WithTeamState(session.Id, t =>
        {
            t.PlanVersion = 2;
            t.ApprovedPlanVersion = 2;
            return true;
        });
        var planV2 = new TeamImplementPlan
        {
            Id = Guid.NewGuid().ToString(),
            Request = plan.Request,
            Summary = plan.Summary,
            Version = 2,
            Approved = true,
            Subtasks =
            [
                new TeamImplementSubtask
                {
                    Id = "V2-1", Title = "Шаг v2", Wave = 1,
                    ExecutorPersonaId = backend.Id, ExecutorRationale = "р",
                    Acceptance = ["R2"],
                },
            ],
        };
        var v2 = await _sut.StartWaveAsync(session, planV2, TeamWaveTrigger.UserCommand);
        v2.Should().HaveCount(1, "v2 подтверждён и роздан");
        var stepsBefore = _tasks.GetByProject(session.ProjectId!).Count(t => t.Role == TaskRoles.Step);

        var planOld = new TeamImplementPlan
        {
            Id = Guid.NewGuid().ToString(),
            Request = plan.Request,
            Summary = plan.Summary,
            Version = 1,
            Approved = true,
            Subtasks =
            [
                new TeamImplementSubtask
                {
                    Id = "OLD-1", Title = "Старый шаг", Wave = 1,
                    ExecutorPersonaId = backend.Id, ExecutorRationale = "р",
                    Acceptance = ["R1"],
                },
            ],
        };
        var late = await _sut.StartWaveAsync(session, planOld, TeamWaveTrigger.UserCommand);
        late.Should().BeEmpty("старая версия после новой — волна держится гардом версий");
        _tasks.GetByProject(session.ProjectId!).Count(t => t.Role == TaskRoles.Step)
            .Should().Be(stepsBefore, "поздний старый план не записал step-задач");
        _tasks.GetById(v2[0].Id)!.Acceptance.Single().Covers.Should().Equal(new[] { "R2" },
            "связи задачи новой версии не подменены");
    }

    [Fact]
    public async Task RespondEscalation_EditRest_ВозвращаетШтабВИнтервьюДляПерепланирования()
    {
        // Раньше editRest уводил стадию в Wave без восстановления сторожа (волна уже закрыта,
        // ClosedWave == WaveNumber — ветка обновления отсечек не срабатывала).
        var (session, plan) = await MakeRunningStabAsync("wave-editrest", autoWaves: false);
        // C1c (I5): «волна 1 роздана и закрыта» — фактами: step-задача волны Done
        var first = await _sut.StartWaveAsync(session, plan, TeamWaveTrigger.UserCommand);
        _tasks.Update(first[0].Id, new UpdateTaskRequest(Status: TaskItemStatus.Done));
        WaveOf(session.Id).AllClosed.Should().BeTrue("ровно ситуация карточки WaveGate");
        var escalation = new TeamEscalation
        {
            Kind = TeamEscalationKind.WaveGate,
            Title = "Волна 1 закрыта. Запустить волну 2?",
            Wave = 1,
            Actions = TeamEscalationActions.For(TeamEscalationKind.WaveGate),
        };
        await ((ITeamHistoryStore)_sessions).PublishTeamEscalationAsync(session.Id, escalation);

        var ok = await _sessions.RespondTeamEscalationAsync(session.Id, escalation.Id, "editRest", userId: UserId);

        ok.Should().BeTrue();
        var team = Team(session.Id);
        StageOf(session.Id).Should().Be(TeamImplementStage.Interview,
            "«Изменить остаток плана» — перепланирование, а не продолжение закрытой волны");
        // C1c (I5): отсечек сторожа нет — пульс/сторож молчат вне Wave/Checking по построению
        _sut.BuildWaveSnapshot(_sessions.GetById(session.Id)!).Should().BeNull(
            "сторож волны не должен тикать в интервью");
        team.Replanning.Should().BeTrue("план уже был опубликован — следующий будет новой версией");
    }

    // --- Мёртвая зона конвейера (прод 2026-08-17): решение по карточке после закрытой волны ---

    // Хвост прод-инцидента: карточка PlanDeviation висела, когда последняя задача волны
    // закрылась — авто-раздача следующей была подавлена («практика ждёт человека»), а
    // «Разрешить» в белом списке actionId отсутствовал. До фикса конвейер стоял часами,
    // пока человек не жал «Остановить → Продолжить».
    [Fact]
    public async Task RespondEscalation_AllowПослеЗакрытойВолны_РаздаётСледующуюВолну()
    {
        var (session, plan) = await MakeRunningStabAsync("wave-allow");
        var first = await _sut.StartWaveAsync(session, plan, TeamWaveTrigger.UserCommand);
        // Координатор сообщил о расхождении с планом — практика ждёт решения человека
        var escalation = new TeamEscalation
        {
            Kind = TeamEscalationKind.PlanDeviation,
            Title = "Работа выходит за план",
            Wave = 1,
            Actions = TeamEscalationActions.For(TeamEscalationKind.PlanDeviation),
        };
        await ((ITeamHistoryStore)_sessions).PublishTeamEscalationAsync(session.Id, escalation);

        // Волна закрылась, пока карточка ждала ответа: ClosedWave == WaveNumber, отсечка пуста
        _tasks.Update(first[0].Id, new UpdateTaskRequest(Status: TaskItemStatus.Done));
        await _sut.OnTeamTaskDoneAsync(_tasks.GetById(first[0].Id)!);
        // C1c (I5): мёртвая зона — розданные step-задачи все Done, следующая не роздана
        var dead = WaveOf(session.Id);
        dead.AllClosed.Should().BeTrue("воспроизвели мёртвую зону инцидента");
        dead.HasOpenWave.Should().BeFalse();

        var ok = await _sessions.RespondTeamEscalationAsync(session.Id, escalation.Id, "allow", userId: UserId);

        ok.Should().BeTrue();
        var wave2 = _tasks.GetByProject(session.ProjectId!).Where(t => t.Labels.Contains("волна 2")).ToList();
        wave2.Should().ContainSingle("«Разрешить» после закрытой волны обязан раздать следующую — иначе конвейер мёртв");
        _tasks.GetById(wave2[0].Id)!.Stage = new StageSnapshot { After = [plan.Subtasks[0].Id] };
        StageOf(session.Id).Should().Be(TeamImplementStage.Wave);
        WaveOf(session.Id).WaveNumber.Should().Be(2);
        _sut.BuildWaveSnapshot(_sessions.GetById(session.Id)!).Should().NotBeNull(
            "сторож зависших волн снова видит открытую волну");
    }

    // Раздача по решению человека теперь идёт по состоянию ИЛИ по кнопке из белого списка:
    // для runNext оба условия истинны одновременно — сработать должно ровно один раз.
    [Fact]
    public async Task RespondEscalation_RunNextПослеЗакрытойВолны_РаздаётВолнуРовноОдинРаз()
    {
        var (session, plan) = await MakeRunningStabAsync("wave-runnext", autoWaves: false);
        var first = await _sut.StartWaveAsync(session, plan, TeamWaveTrigger.UserCommand);
        _tasks.Update(first[0].Id, new UpdateTaskRequest(Status: TaskItemStatus.Done));
        await _sut.OnTeamTaskDoneAsync(_tasks.GetById(first[0].Id)!);
        var gate = (await ((ITeamHistoryStore)_sessions).GetOpenTeamEscalationsAsync(session.Id))
            .Single(c => c.Kind == TeamEscalationKind.WaveGate);

        var ok = await _sessions.RespondTeamEscalationAsync(session.Id, gate.Id, "runNext", userId: UserId);

        ok.Should().BeTrue();
        _tasks.GetByProject(session.ProjectId!).Where(t => t.Labels.Contains("волна 2"))
            .Should().ContainSingle("двойного вызова раздачи быть не должно");
    }

    // Действия, завершающие/останавливающие работу, конвейер не двигают — даже из состояния
    // «закрытая волна + нерозданные под-задачи» (стадия у них не Wave).
    [Fact]
    public async Task RespondEscalation_FinishПослеЗакрытойВолны_СледующуюВолнуНеРаздаёт()
    {
        var (session, plan) = await MakeRunningStabAsync("wave-finish", autoWaves: false);
        var first = await _sut.StartWaveAsync(session, plan, TeamWaveTrigger.UserCommand);
        _tasks.Update(first[0].Id, new UpdateTaskRequest(Status: TaskItemStatus.Done));
        await _sut.OnTeamTaskDoneAsync(_tasks.GetById(first[0].Id)!);
        var gate = (await ((ITeamHistoryStore)_sessions).GetOpenTeamEscalationsAsync(session.Id))
            .Single(c => c.Kind == TeamEscalationKind.WaveGate);

        var ok = await _sessions.RespondTeamEscalationAsync(session.Id, gate.Id, "finish", userId: UserId);

        ok.Should().BeTrue();
        _tasks.GetByProject(session.ProjectId!).Where(t => t.Labels.Contains("волна 2"))
            .Should().BeEmpty("«Завершить итерацию» новую работу не разворачивает");
        // C1c (I5): стадия — проекция; волна не последняя (остаток плана нероздан), final
        // не заведена — итоговой проверки нет, режим ждёт новой вводной.
        StageOf(session.Id).Should().Be(TeamImplementStage.Idle);
    }

    [Fact]
    public async Task RespondEscalation_Stop_НаМёртвойЗонеСостояний_ВолнуНеРаздаёт()
    {
        // «Остановить» информационной карточки добавленной волны: даже если бэкенд уже стоит
        // в форме мёртвой зоны (Wave + закрытая волна + нерозданные под-задачи), остановка
        // не должна разворачивать новую работу
        var (session, plan) = await MakeRunningStabAsync("wave-stop-dead", autoWaves: false);
        var first = await _sut.StartWaveAsync(session, plan, TeamWaveTrigger.UserCommand);
        _tasks.Update(first[0].Id, new UpdateTaskRequest(Status: TaskItemStatus.Done));
        await _sut.OnTeamTaskDoneAsync(_tasks.GetById(first[0].Id)!);
        // C1c (I5): стадию «Wave поверх закрытой волны» больше нельзя записать — она
        // вычисляется; форма мёртвой зоны здесь — закрытая волна и нерозданный остаток плана.
        var info = new TeamEscalation
        {
            Kind = TeamEscalationKind.WaveAdded,
            Title = "Новая вводная в работе",
            Wave = 2,
            Actions = TeamEscalationActions.For(TeamEscalationKind.WaveAdded),
        };
        await ((ITeamHistoryStore)_sessions).PublishTeamEscalationAsync(session.Id, info);

        var ok = await _sessions.RespondTeamEscalationAsync(session.Id, info.Id, "stop", userId: UserId);

        ok.Should().BeTrue();
        _tasks.GetByProject(session.ProjectId!).Where(t => t.Labels.Contains("волна 2"))
            .Should().BeEmpty("«Остановить» новую работу не разворачивает");
        var team = Team(session.Id);
        team.Stopped.Should().BeTrue();
        // Одна точка остановки (сбой 28.08.2026): карточный путь «Остановить» публикует
        // карточку возврата, как и кнопка режима, — практика уходит в «ждёт решения».
        // Бейдж «волна идёт» поверх остановленной практики и был половиной конфликта
        // сигналов, который читал координатор.
        StageOf(session.Id).Should().Be(TeamImplementStage.AwaitingDecision,
            "работа не возобновляется — практика ждёт решения по карточке возврата");
    }

    // Приёмка мёртвой зоны: авто-волны СНЯТЫ, а карточка, погашенная человеком, — не гейт
    // волны (PlanDeviation, «Разрешить»). Договор режима при снятых авто-волнах: следующая
    // волна идёт только по явной кнопке человека, иначе он получает гейт-карточку.
    // D1 (ревью 2026-08-17): докрут по состоянию различает повод вызова — «Разрешить» это
    // не «Запустить», волну он не раздаёт, а поднимает гейт той же сборкой, что закрытие волны.
    [Fact]
    public async Task RespondEscalation_AllowПриСнятыхАвтоволнах_НеРаздаётВолнуМимоГейта()
    {
        var (session, plan) = await MakeRunningStabAsync("wave-allow-manual", autoWaves: false);
        var first = await _sut.StartWaveAsync(session, plan, TeamWaveTrigger.UserCommand);
        var escalation = new TeamEscalation
        {
            Kind = TeamEscalationKind.PlanDeviation,
            Title = "Работа выходит за план",
            Wave = 1,
            Actions = TeamEscalationActions.For(TeamEscalationKind.PlanDeviation),
        };
        await ((ITeamHistoryStore)_sessions).PublishTeamEscalationAsync(session.Id, escalation);
        // Волна закрылась, пока карточка ждала ответа: гейт-карточку закрытие не подняло
        // (практика ждёт человека) — форма мёртвой зоны при снятых авто-волнах
        _tasks.Update(first[0].Id, new UpdateTaskRequest(Status: TaskItemStatus.Done));
        await _sut.OnTeamTaskDoneAsync(_tasks.GetById(first[0].Id)!);

        var ok = await _sessions.RespondTeamEscalationAsync(session.Id, escalation.Id, "allow", userId: UserId);

        ok.Should().BeTrue();
        _tasks.GetByProject(session.ProjectId!).Where(t => t.Labels.Contains("волна 2"))
            .Should().BeEmpty("авто-волны сняты — «Разрешить» по чужой карточке не заменяет кнопку запуска");
        var gate = (await ((ITeamHistoryStore)_sessions).GetOpenTeamEscalationsAsync(session.Id))
            .Single(c => c.Kind == TeamEscalationKind.WaveGate);
        gate.Title.Should().Be("Волна 1 закрыта. Запустить волну 2?",
            "вместо раздачи человек получает гейт-карточку");
        StageOf(session.Id).Should().Be(TeamImplementStage.AwaitingDecision,
            "гейт вернул практику в ожидание явного решения человека");
    }

    // Парный путь того же договора (D1): ответ обычным сообщением (ResumeTeamFromDecision
    // OnUserInput) — тоже докрут по состоянию, а не кнопка запуска: при снятых авто-волнах
    // гейт-карточка вместо молчаливой раздачи следующей волны.
    [Fact]
    public async Task ОтветТекстом_ПриСнятыхАвтоволнах_НеРаздаётВолнуМимоГейта()
    {
        var (session, plan) = await MakeRunningStabAsync("wave-answer-manual", autoWaves: false);
        var first = await _sut.StartWaveAsync(session, plan, TeamWaveTrigger.UserCommand);
        var escalation = new TeamEscalation
        {
            Kind = TeamEscalationKind.PlanDeviation,
            Title = "Работа выходит за план",
            Wave = 1,
            Actions = TeamEscalationActions.For(TeamEscalationKind.PlanDeviation),
        };
        await ((ITeamHistoryStore)_sessions).PublishTeamEscalationAsync(session.Id, escalation);
        _tasks.Update(first[0].Id, new UpdateTaskRequest(Status: TaskItemStatus.Done));
        await _sut.OnTeamTaskDoneAsync(_tasks.GetById(first[0].Id)!);

        await _sessions.SendMessageAsync(session.Id, "делайте по варианту 2", []);

        _tasks.GetByProject(session.ProjectId!).Where(t => t.Labels.Contains("волна 2"))
            .Should().BeEmpty("текстовый ответ — не кнопка «Запустить»: авто-волны сняты");
        (await ((ITeamHistoryStore)_sessions).GetOpenTeamEscalationsAsync(session.Id))
            .Should().ContainSingle(c => c.Kind == TeamEscalationKind.WaveGate,
                "человек получает гейт, а не молчаливую раздачу");
        StageOf(session.Id).Should().Be(TeamImplementStage.AwaitingDecision);
    }

    // Major (ревью 2026-08-17), третья дверь в мёртвую зону: clarify посреди волны → интервью;
    // волна закрылась (waitsHuman ставит ClosedWave и ничего не двигает); координатор ответил
    // маркером <team:talk/> — интервью закрыто, и раздачу следующей обязан позвать тот же
    // предикат, что у решения по карточке, иначе конвейер стоит до сторожа.
    [Fact]
    public async Task МаркерРазговора_ПослеЗакрытияВолныВИнтервью_РаздаётСледующуюВолну()
    {
        var (session, plan) = await MakeRunningStabAsync("wave-talk-deadzone");
        var first = await _sut.StartWaveAsync(session, plan, TeamWaveTrigger.UserCommand);
        // Координатор объявил тупик посреди волны — практика в интервью, волны на паузе
        await _sessions.EnterInterviewAsync(session.Id, "тест: тупик в волне", withTurn: false);
        _tasks.Update(first[0].Id, new UpdateTaskRequest(Status: TaskItemStatus.Done));
        await _sut.OnTeamTaskDoneAsync(_tasks.GetById(first[0].Id)!);
        WaveOf(session.Id).AllClosed.Should().BeTrue("волна закрыта в интервью — воспроизвели дверь");
        StageOf(session.Id).Should().Be(TeamImplementStage.Interview, "закрытие конвейер не двигает");

        await _sessions.HandleTeamTurnEndAsync(session.Id,
            "Вопросов нет, продолжаем.\n<team:talk/>", failed: false);

        var wave2 = _tasks.GetByProject(session.ProjectId!).Where(t => t.Labels.Contains("волна 2")).ToList();
        wave2.Should().ContainSingle("выход из интервью обязан раздать следующую волну — иначе мёртвая зона");
        // C1c (I5): номер волны — уровень графа `after`, связь волн задаём фактом
        _tasks.GetById(wave2[0].Id)!.Stage = new StageSnapshot { After = [plan.Subtasks[0].Id] };
        StageOf(session.Id).Should().Be(TeamImplementStage.Wave);
        WaveOf(session.Id).WaveNumber.Should().Be(2);
        _sut.BuildWaveSnapshot(_sessions.GetById(session.Id)!).Should().NotBeNull(
            "сторож зависших волн снова видит открытую волну");
    }

    // Тот же выход из интервью при снятых авто-волнах (Major + D1): не раздача, а гейт —
    // повод StateCatchUp, как у двух других точек докрута по состоянию.
    [Fact]
    public async Task МаркерРазговора_ПослеЗакрытияВолны_ПриСнятыхАвтоволнах_ПоднимаетГейт()
    {
        var (session, plan) = await MakeRunningStabAsync("wave-talk-gate", autoWaves: false);
        var first = await _sut.StartWaveAsync(session, plan, TeamWaveTrigger.UserCommand);
        await _sessions.EnterInterviewAsync(session.Id, "тест: тупик в волне", withTurn: false);
        _tasks.Update(first[0].Id, new UpdateTaskRequest(Status: TaskItemStatus.Done));
        await _sut.OnTeamTaskDoneAsync(_tasks.GetById(first[0].Id)!);

        await _sessions.HandleTeamTurnEndAsync(session.Id,
            "Вопросов нет, продолжаем.\n<team:talk/>", failed: false);

        _tasks.GetByProject(session.ProjectId!).Where(t => t.Labels.Contains("волна 2"))
            .Should().BeEmpty("авто-волны сняты — выход из интервью не заменяет кнопку запуска");
        (await ((ITeamHistoryStore)_sessions).GetOpenTeamEscalationsAsync(session.Id))
            .Should().ContainSingle(c => c.Kind == TeamEscalationKind.WaveGate);
        StageOf(session.Id).Should().Be(TeamImplementStage.AwaitingDecision);
    }

    // Действия, уводящие практику из волны, конвейер не двигают и из формы мёртвой зоны:
    // «Завершить с замечаниями» — в проверку, «Изменить остаток» — в интервью,
    // «Повторить планирование» — в планирование. Новая работа ни в одном случае не уходит.
    [Theory]
    // C1c (I5): ожидаемые стадии — то, что даёт проекция от фактов. «Завершить с
    // замечаниями» и повтор планирования не оставляют в задачах незакрытого final и
    // планирования в полёте (оба прошли синхронно), поэтому стадия — Idle; интервью держит
    // сохранённая фаза.
    [InlineData("finishWithIssues", TeamImplementStage.Idle)]
    [InlineData("editRest", TeamImplementStage.Interview)]
    [InlineData("retryPlan", TeamImplementStage.Idle)]
    public async Task RespondEscalation_ДействияВнеВолны_СледующуюВолнуНеРаздают(
        string actionId, TeamImplementStage expected)
    {
        var (session, plan) = await MakeRunningStabAsync("wave-noflow-" + actionId, autoWaves: false);
        var first = await _sut.StartWaveAsync(session, plan, TeamWaveTrigger.UserCommand);
        _tasks.Update(first[0].Id, new UpdateTaskRequest(Status: TaskItemStatus.Done));
        await _sut.OnTeamTaskDoneAsync(_tasks.GetById(first[0].Id)!);
        var gate = (await ((ITeamHistoryStore)_sessions).GetOpenTeamEscalationsAsync(session.Id))
            .Single(c => c.Kind == TeamEscalationKind.WaveGate);

        var ok = await _sessions.RespondTeamEscalationAsync(session.Id, gate.Id, actionId, userId: UserId);

        ok.Should().BeTrue();
        _tasks.GetByProject(session.ProjectId!).Where(t => t.Labels.Contains("волна 2"))
            .Should().BeEmpty($"«{actionId}» новую работу не разворачивает");
        StageOf(session.Id).Should().Be(expected);
    }

    // Повторное решение по той же карточке (двойной клик, ретрай запроса) не должно раздать
    // волну второй раз — иначе на одной под-задаче выросли бы задачи-дубли.
    [Fact]
    public async Task RespondEscalation_ПовторноеРешениеПоТойЖеКарточке_ВолнуНеРаздаётДважды()
    {
        var (session, plan) = await MakeRunningStabAsync("wave-allow-twice");
        var first = await _sut.StartWaveAsync(session, plan, TeamWaveTrigger.UserCommand);
        var escalation = new TeamEscalation
        {
            Kind = TeamEscalationKind.PlanDeviation,
            Title = "Работа выходит за план",
            Wave = 1,
            Actions = TeamEscalationActions.For(TeamEscalationKind.PlanDeviation),
        };
        await ((ITeamHistoryStore)_sessions).PublishTeamEscalationAsync(session.Id, escalation);
        _tasks.Update(first[0].Id, new UpdateTaskRequest(Status: TaskItemStatus.Done));
        await _sut.OnTeamTaskDoneAsync(_tasks.GetById(first[0].Id)!);

        var firstAnswer = await _sessions.RespondTeamEscalationAsync(session.Id, escalation.Id, "allow", userId: UserId);
        var secondAnswer = await _sessions.RespondTeamEscalationAsync(session.Id, escalation.Id, "allow", userId: UserId);

        firstAnswer.Should().BeTrue();
        secondAnswer.Should().BeFalse("карточка уже погашена — второе решение по ней не проходит");
        _tasks.GetByProject(session.ProjectId!).Where(t => t.Labels.Contains("волна 2"))
            .Should().ContainSingle("повторное решение не должно раздать ту же волну второй раз");
    }

    // Две параллельные раздачи по решению человека (клик по карточке и текстовый ответ
    // одновременно) идут через один и тот же per-session семафор волны — дублей быть не должно.
    [Fact]
    public async Task РешениеИТекстОдновременно_ВолнаРаздаётсяОдинРаз()
    {
        var (session, plan) = await MakeRunningStabAsync("wave-decision-race");
        var first = await _sut.StartWaveAsync(session, plan, TeamWaveTrigger.UserCommand);
        var escalation = new TeamEscalation
        {
            Kind = TeamEscalationKind.PlanDeviation,
            Title = "Работа выходит за план",
            Wave = 1,
            Actions = TeamEscalationActions.For(TeamEscalationKind.PlanDeviation),
        };
        await ((ITeamHistoryStore)_sessions).PublishTeamEscalationAsync(session.Id, escalation);
        _tasks.Update(first[0].Id, new UpdateTaskRequest(Status: TaskItemStatus.Done));
        await _sut.OnTeamTaskDoneAsync(_tasks.GetById(first[0].Id)!);
        _sessions.GetById(session.Id)!.Status = SessionStatus.Working;

        await Task.WhenAll(
            _sessions.RespondTeamEscalationAsync(session.Id, escalation.Id, "allow", userId: UserId),
            _sessions.SendMessageAsync(session.Id, "разрешаю, продолжай", []));

        _tasks.GetByProject(session.ProjectId!).Where(t => t.Labels.Contains("волна 2"))
            .Should().ContainSingle("две параллельные раздачи не должны создать задачи-дубли");
    }

    // P23 в форме мёртвой зоны: плановые волны кончились (ClosedWave >= PlannedWaves), а в
    // плане ещё висят нерозданные под-задачи. Раздавать нечего — практика уходит в Idle,
    // а не встаёт в вечную «волну N из N».
    [Fact]
    public async Task RespondEscalation_ВсеПлановыеВолныЗакрыты_ВIdleБезРаздачи()
    {
        var (session, plan) = await MakeRunningStabAsync("wave-allow-terminal");
        // C1c (I5): «итерация завершена на первой волне» — фактом плана, а не хранимым
        // PlannedWaves: остаток плана (волна 2) снят, других волн у итерации нет.
        plan.Subtasks.RemoveAll(s => s.Wave == 2);
        var first = await _sut.StartWaveAsync(session, plan, TeamWaveTrigger.UserCommand);
        var escalation = new TeamEscalation
        {
            Kind = TeamEscalationKind.PlanDeviation,
            Title = "Работа выходит за план",
            Wave = 1,
            Actions = TeamEscalationActions.For(TeamEscalationKind.PlanDeviation),
        };
        await ((ITeamHistoryStore)_sessions).PublishTeamEscalationAsync(session.Id, escalation);
        _tasks.Update(first[0].Id, new UpdateTaskRequest(Status: TaskItemStatus.Done));
        await _sut.OnTeamTaskDoneAsync(_tasks.GetById(first[0].Id)!);

        var ok = await _sessions.RespondTeamEscalationAsync(session.Id, escalation.Id, "allow", userId: UserId);

        ok.Should().BeTrue();
        _tasks.GetByProject(session.ProjectId!).Where(t => t.Labels.Contains("волна 2"))
            .Should().BeEmpty("плановые волны закрыты — новую работу решение не разворачивает");
        // C1c (I5): стадия — проекция; закрытие последней волны завело final (C1b1), поэтому
        // итерация в проверке, а не Idle. «Вечной волны N из N» нет: раздачи не было.
        StageOf(session.Id).Should().Be(TeamImplementStage.Checking,
            "последняя волна закрыта — идёт итоговая проверка (final заведена)");
    }

    // --- M2: волна не идёт поверх стадий, которые ждут человека ---

    [Theory]
    [InlineData(TeamImplementStage.Interview)]
    [InlineData(TeamImplementStage.AwaitingDecision)]
    public async Task StartWave_СтадияЖдётЧеловека_ВолнаНеСтартуетИСтадиюНеЗатирает(TeamImplementStage stage)
    {
        // Окно clarify→vN+1: координатор объявил тупик (версия плана ещё та же, гард версий
        // пропускает), доехавшие задачи запускали следующую волну — и стадия затиралась в Wave
        var (session, backend, frontend) = await MakeStabAsync("wave-stage-" + stage);
        var plan = MakePlan(backend, frontend);
        // C1c (I5): стадия — фактами (фаза интервью или решающая карточка)
        await ArrangeStageAsync(session, stage);

        var created = await _sut.StartWaveAsync(_sessions.GetById(session.Id)!, plan, TeamWaveTrigger.UserCommand);

        created.Should().BeEmpty("человек сейчас отвечает — конвейер ждёт его");
        _tasks.GetByProject(session.ProjectId!).Should().BeEmpty();
        StageOf(session.Id).Should().Be(stage, "стадия не подменена волной");
        WaveOf(session.Id).WaveNumber.Should().Be(0);
    }

    [Fact]
    public async Task ЗакрытиеВолны_ПрактикаВИнтервью_СледующаяНеСтартует()
    {
        var (session, plan) = await MakeRunningStabAsync("wave-close-interview");
        var first = await _sut.StartWaveAsync(session, plan, TeamWaveTrigger.UserCommand);
        // Координатор объявил тупик — волны на паузе, идёт интервью (C1c: фаза — факт)
        SetPhase(session.Id, TeamImplementPhase.Interview);

        _tasks.Update(first[0].Id, new UpdateTaskRequest(Status: TaskItemStatus.Done));
        await _sut.OnTeamTaskDoneAsync(_tasks.GetById(first[0].Id)!);

        _tasks.GetByProject(session.ProjectId!).Where(t => t.Labels.Contains("волна 2"))
            .Should().BeEmpty("волна 2 не стартует поверх интервью");
        WaveOf(session.Id).AllClosed.Should().BeTrue("работа доделана — волна закрыта честно");
        StageOf(session.Id).Should().Be(TeamImplementStage.Interview, "интервью не сбито");
    }

    [Fact]
    public async Task ЗакрытиеПоследнейВолны_ПрактикаЖдётРешения_ВПроверкуНеУводит()
    {
        var (session, plan) = await MakeRunningStabAsync("wave-close-awaiting");
        var first = await _sut.StartWaveAsync(session, plan, TeamWaveTrigger.UserCommand);
        _tasks.Update(first[0].Id, new UpdateTaskRequest(Status: TaskItemStatus.Done));
        await _sut.OnTeamTaskDoneAsync(_tasks.GetById(first[0].Id)!);
        var second = _tasks.GetByProject(session.ProjectId!).First(t => t.Labels.Contains("волна 2"));
        // По второй волне пришёл блокер — практика ждёт решения человека (C1c: карточка — факт)
        await PublishDecisionCardAsync(session.Id, "Блокер по второй волне");

        _tasks.Update(second.Id, new UpdateTaskRequest(Status: TaskItemStatus.Done));
        await _sut.OnTeamTaskDoneAsync(_tasks.GetById(second.Id)!);

        WaveOf(session.Id).AllClosed.Should().BeTrue("обе волны закрыты");
        StageOf(session.Id).Should().Be(TeamImplementStage.AwaitingDecision,
            "«проверка» не подменяет стадию, в которой человек как раз отвечает");
    }

    [Fact]
    public async Task ПровалЗадачи_ПерваяНеудача_Перевыдача()
    {
        var (session, plan) = await MakeRunningStabAsync("wave-retry");
        var first = await _sut.StartWaveAsync(session, plan, TeamWaveTrigger.UserCommand);
        var failed = _tasks.MarkClaudeResult(first[0].Id, "error")!;

        await _sut.OnTaskFailedAsync(failed);

        StageOf(session.Id).Should().Be(TeamImplementStage.Wave, "человека не зовём — справляемся сами");
        _tasks.GetById(failed.Id)!.Description.Should().Contain("Повторная попытка",
            "исполнитель должен знать причину прошлого провала");
    }

    [Fact]
    public async Task ПровалЗадачи_ВтораяНеудача_Эскалация()
    {
        var (session, plan) = await MakeRunningStabAsync("wave-retry2");
        var first = await _sut.StartWaveAsync(session, plan, TeamWaveTrigger.UserCommand);
        var failed = _tasks.MarkClaudeResult(first[0].Id, "error")!;
        await _sut.OnTaskFailedAsync(failed);

        await _sut.OnTaskFailedAsync(_tasks.GetById(failed.Id)!);

        // Потолок — на дефектном шаге (Attempts), а не суммарный по практике:
        // другой шаг из-за этой перевыдачи не блокируется.
        StageOf(session.Id).Should().Be(TeamImplementStage.AwaitingDecision,
            "провал дважды — человек решает, кому отдать");
    }

    [Fact]
    public async Task ПровалЗадачи_ПотолокAttemptsВыбран_СразуЭскалация()
    {
        var (session, plan) = await MakeRunningStabAsync("wave-retry-cap");
        var first = await _sut.StartWaveAsync(session, plan, TeamWaveTrigger.UserCommand);
        // Перевыдача на под-задаче уже была: потолок Attempts дефектного шага израсходован
        var planId = _sessions.GetById(session.Id)!.TeamImplement!.PlanCardId!;
        var stored = (await ((ITeamHistoryStore)_sessions).GetTeamPlanAsync(session.Id, planId))!;
        stored.Subtasks[0].Attempts = 2;
        await ((ITeamHistoryStore)_sessions).SavePlanCardAsync(session.Id,
            new PlanCardWriteRequest(stored, Resolved: false, Approved: null, SupersededBy: null));
        var failed = _tasks.MarkClaudeResult(first[0].Id, "error")!;

        await _sut.OnTaskFailedAsync(failed);

        StageOf(session.Id).Should().Be(TeamImplementStage.AwaitingDecision);
        _tasks.GetById(failed.Id)!.Description.Should().NotContain("Повторная попытка");
    }

    // Потолок — на дефектном шаге, а не суммарный: перевыдачи ЧУГИХ под-задач не
    // блокируют перевыдачу этой (снимает суммарный RetriesUsed/MaxRetries — критерий c2).
    [Fact]
    public async Task ПровалЗадачи_ПеревыдачиЧужихШаговНеБлокируютСвою()
    {
        var (session, plan) = await MakeRunningStabAsync("wave-retry-isolated");
        plan.Subtasks[1].Attempts = 5; // чужой шаг «проваливался» много раз
        var first = await _sut.StartWaveAsync(session, plan, TeamWaveTrigger.UserCommand);
        var failed = _tasks.MarkClaudeResult(first[0].Id, "error")!;

        await _sut.OnTaskFailedAsync(failed);

        _tasks.GetById(failed.Id)!.Description.Should().Contain("Повторная попытка",
            "свой шаг получает перевыдачу независимо от чужих провалов");
        StageOf(session.Id).Should().Be(TeamImplementStage.Wave);
    }

    // ADR-043 §4 (шаг C2C3, R-C2C3): таймаут волны штаб-фичи доставляет единый будильник
    // (AlarmTickAsync). Два тика будильника подряд: первый поднимает ОДНУ карточку
    // WaveStalled и переводит практику в «ждёт решения» (правило 1 проекции); второй видит
    // открытую карточку (стадия уже не Wave) и молчит.
    [Fact]
    public async Task AlarmTick_ВолнаМолчитДольшеТаймаута_ОднаКарточкаИЖдётРешения()
    {
        var (session, plan) = await MakeRunningStabAsync("alarm-timeout");
        var first = await _sut.StartWaveAsync(session, plan, TeamWaveTrigger.UserCommand);
        // Волна не подаёт признаков жизни четыре часа — при дефолтном таймауте это зависание.
        // Активность берётся из задач (BuildWaveSnapshot), стареем сами задачи волны.
        var aged = DateTime.UtcNow.AddHours(-4);
        foreach (var t in first) _tasks.GetById(t.Id)!.UpdatedAt = aged;
        // Сценарий зависшего хода (R-C2C3, major 1): step InProgress, ClaudeResult == null.
        _tasks.GetById(first[0].Id)!.Status = TaskItemStatus.InProgress;

        var raised = await _sut.AlarmTickAsync(_sessions.GetById(session.Id)!, DateTime.UtcNow);
        raised.Should().BeTrue("движок взял пробуждение: карточка поднята");

        StageOf(session.Id).Should().Be(TeamImplementStage.AwaitingDecision);
        var open = await ((ITeamHistoryStore)_sessions).GetOpenTeamEscalationsAsync(session.Id);
        open.Where(c => c.Kind == TeamEscalationKind.WaveStalled).Should().ContainSingle();

        // Второй тик: карточка открыта — стадия уже не Wave, движок молчит.
        var again = await _sut.AlarmTickAsync(_sessions.GetById(session.Id)!, DateTime.UtcNow);
        again.Should().BeFalse("открытая карточка — стадия уже не Wave");
        open = await ((ITeamHistoryStore)_sessions).GetOpenTeamEscalationsAsync(session.Id);
        open.Where(c => c.Kind == TeamEscalationKind.WaveStalled).Should().ContainSingle(
            "ту же волну повторно не эскалирует");
    }

    // R-C2C3 (major 2б): выпуск карточки таймаута — под per-session локом волны
    // (_waveLocks): параллельные тики будильника не должны выпустить две карточки одной
    // зависшей волны. Вызовов 8 (не 2) — для надёжного пересечения на потоках пула (приём
    // ДваПараллельныхЗапускаВолны_ОднаРаздача); мутация «снять _waveLocks» → красный
    // (несколько карточек / несколько true).
    [Fact]
    public async Task AlarmTick_ПараллельныеТики_ОднаКарточка()
    {
        var (session, plan) = await MakeRunningStabAsync("alarm-race");
        var first = await _sut.StartWaveAsync(session, plan, TeamWaveTrigger.UserCommand);
        var aged = DateTime.UtcNow.AddHours(-4);
        foreach (var t in first) _tasks.GetById(t.Id)!.UpdatedAt = aged;

        var results = await Task.WhenAll(Enumerable.Range(0, 8)
            .Select(_ => Task.Run(() => _sut.AlarmTickAsync(_sessions.GetById(session.Id)!, DateTime.UtcNow))));

        results.Count(r => r).Should().Be(1, "пробуждение движок взял ровно один раз");
        var open = await ((ITeamHistoryStore)_sessions).GetOpenTeamEscalationsAsync(session.Id);
        open.Where(c => c.Kind == TeamEscalationKind.WaveStalled).Should().ContainSingle(
            "параллельные тики не плодят дублей карточки");
    }

    // Штаб-фича для проб автозавода final-задачи (C1b1 доработка): эпик с маршрутом
    // builtin-team (маршрут подтверждается самой раздачей — ConfirmTeamRouteIfNeeded),
    // план ДВЕХ волн через CreateTeamPlanAsync (публикация ставит PlanCardId — без него
    // ResolveContextAsync не узнаёт задачи волны и OnTeamTaskDoneAsync выходит рано) и
    // «занятой» штаб: при Working сводка закрытия волны уходит в очередь, а не запускает
    // РЕАЛЬНЫЙ ход CLI (тот же приём, что у MakeRunningStabAsync).
    private async Task<(Session Session, TaskItem Epic, TeamImplementPlan Plan, Persona Backend, Persona Frontend)>
        MakeFeatureStabAsync(string name, bool legacyRoute = false, List<AcceptanceCriterion>? acceptance = null,
            Func<Persona, Persona, string>? plannerAnswer = null)
    {
        var (session, backend, frontend) = await MakeStabAsync(name);
        // acceptance — требования фичи эпика (R1…Rn, разрез «требования фичи и сходимость»):
        // штабной финал при закрытии последней волны получает их копиями (TaskManager.Create).
        var epic = _tasks.Create(session.ProjectId!, UserId, new CreateTaskRequest(
            Title: "Фича штаба", Role: TaskRoles.Feature, SourceSessionId: session.Id,
            CreatedByHuman: false, Acceptance: acceptance));
        // legacyRoute: старый маршрут (нет поля Approval) — добавочный план авто-утверждается
        // (прежнее поведение). Маршрут подтверждён ДО первой раздачи — волна не перетирает.
        if (legacyRoute) ConfirmLegacyTeamRoute(epic.Id);
        ((ITeamRunState)_sessions).WithTeamState(session.Id, t => { t.FeatureId = epic.Id; return true; });
        // plannerAnswer — ФАБРИКА ответа встроенного планировщика для тестов трассировки (2B):
        // под-задачи с полем acceptance; id персон планового ответа известны только здесь, поэтому
        // аргумент — Func(backend, frontend). По умолчанию — прежний ответ двух волн (старые тесты целы).
        _fx.PlannerAnswer = plannerAnswer?.Invoke(backend, frontend) ?? $$"""
            {"summary":"Экспорт задач в CSV","subtasks":[
              {"title":"Эндпоинт экспорта","goal":"GET /api/tasks/export",
               "executorPersonaId":"{{backend.Id}}","executorRationale":"Серверная часть — его зона",
               "files":["backend/ClaudeHomeServer/Controllers/TasksController.cs"],"wave":1,"doneCriteria":"отдаёт CSV"},
              {"title":"Кнопка «Экспорт»","goal":"Кнопка в тулбаре",
               "executorPersonaId":"{{frontend.Id}}","executorRationale":"UI — её зона",
               "files":["frontend/src/components/Toolbar.tsx"],"wave":2,"doneCriteria":"файл скачивается"}]}
            """;
        var (plan, reason) = await _sessions.CreateTeamPlanAsync(session.Id, "Экспорт задач в CSV", UserId);
        reason.Should().BeNull();
        // Фикстура эмулирует «Запустить» по плану: факт авторизованного Run по версии
        // (ApprovedPlanVersion) — гард S-AP и атрибуция решения опираются на этот факт.
        // Без него вторая волна (авто-раздача после закрытия первой, когда маршрут уже
        // подтверждён) была бы заперта гардом «версия не подтверждена человеком».
        ((ITeamRunState)_sessions).WithTeamState(session.Id, t =>
        {
            t.ApprovedPlanVersion = plan!.Version;
            return true;
        });
        var running = _sessions.GetById(session.Id)!;
        running.Status = SessionStatus.Working;
        return (running, epic, plan!, backend, frontend);
    }

    // Закрытие обеих волн плана штаб-фичи (бэк — волна 1, фронт — волна 2). C1b3 (дефект
    // 5ebcfcdc): волна 2 раздаётся АВТОМАТИЧЕСКИ при закрытии волны 1 (авто-волны по умолчанию
    // в штаб-фиче) — явный StartWave после авто-раздачи идемпотентен и дубли не создаёт (c2).
    // Возвращает задачи обеих волн.
    private async Task<(List<TaskItem> First, List<TaskItem> Second)> CloseBothWavesAsync(
        Session session, TeamImplementPlan plan)
    {
        var first = await _sut.StartWaveAsync(session, plan, TeamWaveTrigger.UserCommand);
        first.Should().NotBeEmpty("волна 1 роздана");
        _tasks.Update(first[0].Id, new UpdateTaskRequest(Status: TaskItemStatus.Done));
        await _sut.OnTeamTaskDoneAsync(_tasks.GetById(first[0].Id)!);
        // Волна 2 роздана автоматически при закрытии волны 1 — отдельная раздача не нужна.
        var second = _tasks.GetByProject(session.ProjectId!)
            .Where(t => t.Labels.Contains("волна 2")).ToList();
        second.Should().NotBeEmpty("волна 2 роздана автоматически при закрытии волны 1");
        // c2: явный StartWave после авто-раздачи идемпотентен — нерозданных под-задач нет,
        // дублей задач не появляется.
        var repeat = await _sut.StartWaveAsync(session, plan, TeamWaveTrigger.UserCommand);
        repeat.Should().BeEmpty("StartWave после авто-раздачи ничего не раздаёт");
        _tasks.Update(second[0].Id, new UpdateTaskRequest(Status: TaskItemStatus.Done));
        await _sut.OnTeamTaskDoneAsync(_tasks.GetById(second[0].Id)!);
        return (first.ToList(), second);
    }

    // СТАРЫЙ маршрут штаб-фичи (у plan-этапа НЕТ поля Approval) — добавочный план при
    // AutoWaves авто-утверждается (прежнее поведение, S-AP пункт 6): проверка идёт по СЫРОМУ
    // полю маршрута, и у старого маршрута поля нет → авто-утверждение. builtin-team (НОВЫЙ
    // маршрут, явный Approval=true) волна подтверждает сама через ConfirmTeamRouteIfNeeded —
    // здесь маршрут подтверждён ВРУЧНУЮ до раздачи, поэтому волна его не перетирает
    // (onlyIfUnconfirmed), а логика добавочного плана видит отсутствие поля.
    // Структура повторяет builtin-team, у plan-этапа нет Approval.
    private void ConfirmLegacyTeamRoute(string epicId)
    {
        _tasks.ConfirmWorkflow(epicId, new FeatureWorkflow
        {
            TemplateId = "builtin-team-legacy",
            Scope = "global",
            Stages =
            [
                new RouteStage { Id = "interview", Role = TaskRoles.Interview, Title = "Интервью",
                    Presence = WorkflowStagePresence.Optional, Approval = false },
                new RouteStage { Id = "plan", Role = TaskRoles.Plan, Title = "План",
                    Executor = WorkflowStageExecutors.Staff },
                new RouteStage { Id = "step", Role = TaskRoles.Step, Title = "Шаги", After = ["plan"] },
                new RouteStage { Id = "final", Role = TaskRoles.Final, Title = "Финал", After = ["step"] },
                new RouteStage { Id = "merge", Role = TaskRoles.Merge, Title = "Мерж", After = ["final"] },
            ],
            ConfirmedVersion = 1,
            ConfirmedAt = DateTime.UtcNow,
        }, onlyIfUnconfirmed: true, source: WorkflowConfirmationSources.Human);
    }

    private TeamImplementStage ReadStage(string sessionId) =>
        TeamStageReader.Read(sessionId, Team(sessionId)!,
            (ITeamHistoryStore)_sessions, (ITeamRunState)_sessions, _tasks,
            Microsoft.Extensions.Logging.Abstractions.NullLogger.Instance);

    // C1b1 доработка (R-C1b1 major, проба 1): закрыта ПОСЛЕДНЯЯ волна штаб-фичи — штаб сам
    // завёл final-задачу (без ручного Create(Role: Final)): role=final, featureId эпика,
    // reviewOf — все step-задачи итерации из реестра задач, исполнитель — персона стадии
    // final маршрута (не координатор, I3). Проекция (правило 6) даёт Checking.
    [Fact]
    public async Task ПослеПоследнейВолны_ПроекцияChecking()
    {
        var (session, epic, plan, _, _) = await MakeFeatureStabAsync("proj-checking");
        var (first, second) = await CloseBothWavesAsync(session, plan);

        // Маршрут подтверждается самой раздачей (ConfirmTeamRouteIfNeeded)
        var route = _tasks.GetById(epic.Id)?.Workflow;
        route.Should().NotBeNull("штаб-фича получает маршрут builtin-team");

        // Final-задача заведена автоматически — ровно одна, не в Done.
        var finals = _tasks.GetByProject(session.ProjectId!)
            .Where(t => t.Role == TaskRoles.Final && t.FeatureId == epic.Id).ToList();
        finals.Should().ContainSingle("закрытие последней волны заводит ровно одну final");
        var final = finals[0];
        final.Status.Should().NotBe(TaskItemStatus.Done);
        final.ReviewOf.Should().BeEquivalentTo([first[0].Id, second[0].Id],
            "reviewOf — все step-задачи итерации, собраны из реестра задач в момент создания");
        // Проба 6 (I3): исполнитель final — персона стадии final маршрута (слотом задачи:
        // TaskManager.ApplyWorkflowStage подставляет её из маршрута; нет персоны у стадии —
        // без personaId, в код не зашита), а не координатор.
        final.PersonaId.Should().Be(final.Stage?.PersonaId,
            "исполнитель — персона стадии final маршрута, в код не зашита");
        final.PersonaId.Should().NotBe(session.TeamImplement!.CoordinatorPersonaId,
            "I3: координатор final не исполняет");

        ReadStage(session.Id).Should().Be(TeamImplementStage.Checking,
            "после последней волны правило 6 проекции: final-задача не в Done");
    }

    // C1b1 доработка, проба 2: промежуточная волна — final НЕ создаётся, стадия Wave
    // (задача следующей волны не в Done — правило 5 проекции).
    [Fact]
    public async Task ПромежуточнаяВолна_FinalНеСоздаётся_СтадияВолна()
    {
        var (session, epic, plan, _, _) = await MakeFeatureStabAsync("proj-intermediate");
        var first = await _sut.StartWaveAsync(session, plan, TeamWaveTrigger.UserCommand);
        _tasks.Update(first[0].Id, new UpdateTaskRequest(Status: TaskItemStatus.Done));
        await _sut.OnTeamTaskDoneAsync(_tasks.GetById(first[0].Id)!);
        // C1b3 (дефект 5ebcfcdc): волна 2 роздана АВТОМАТИЧЕСКИ при закрытии волны 1 —
        // её задача ещё не в Done.
        var second = _tasks.GetByProject(session.ProjectId!)
            .Where(t => t.Labels.Contains("волна 2")).ToList();
        second.Should().NotBeEmpty();

        _tasks.GetByProject(session.ProjectId!)
            .Where(t => t.Role == TaskRoles.Final && t.FeatureId == epic.Id)
            .Should().BeEmpty("промежуточная волна final не создаёт");
        ReadStage(session.Id).Should().Be(TeamImplementStage.Wave,
            "задача следующей волны не в Done — правило 5 проекции");
    }

    // C1b1 доработка, проба 3: final в Done (принят) — новая final не создаётся (повторное
    // событие последней step-задачи), проекция даёт Idle: итерация завершена. В лексике
    // контура фичи это стадия Merge (финал принят — фича ждёт мержа); проекция штаба даёт
    // ближайшее существующее значение — новых стадий доработка не заводит (решение Александра).
    [Fact]
    public async Task FinalDone_НоваяФиналНеСоздаётся()
    {
        var (session, epic, plan, _, _) = await MakeFeatureStabAsync("proj-final-done");
        var (_, second) = await CloseBothWavesAsync(session, plan);
        var final = _tasks.GetByProject(session.ProjectId!)
            .Single(t => t.Role == TaskRoles.Final && t.FeatureId == epic.Id);
        _tasks.Update(final.Id, new UpdateTaskRequest(Status: TaskItemStatus.Done,
            Verification: new TaskVerification
            {
                VerifiedAt = DateTime.UtcNow,
                Verdict = TaskVerdicts.Accepted,
            }));

        // Повторное событие последней step-задачи — чек автозавода срабатывает снова.
        await _sut.OnTeamTaskDoneAsync(_tasks.GetById(second[0].Id)!);

        _tasks.GetByProject(session.ProjectId!)
            .Where(t => t.Role == TaskRoles.Final && t.FeatureId == epic.Id)
            .Should().HaveCount(1, "принятая final не порождает дубль");
        ReadStage(session.Id).Should().Be(TeamImplementStage.Idle,
            "финал принят — итерация завершена (в контуре фичи это стадия Merge)");
    }

    // C1b1 доработка, проба 4: final Returned — сначала следующая волна (добавочный план:
    // авто-подтверждение, ClosedWave сброшен) и стадия Wave; после её закрытия заводится
    // НОВАЯ final (reviewOf — шаги, закрытые после последней final), Returned-final
    // остаётся в истории.
    [Fact]
    public async Task FinalReturned_ПослеСледующейВолны_НоваяФинал()
    {
        // Старый маршрут (нет поля Approval): добавочный план после возврата финала
        // авто-утверждается — прежний контур жизни финала (S-AP пункт 6, разделение фикстур:
        // новый маршрут с явным Approval ждёт — покрыт в TeamStageDecisionTests).
        var (session, epic, plan, backend, _) = await MakeFeatureStabAsync("proj-final-returned",
            legacyRoute: true);
        var (_, second) = await CloseBothWavesAsync(session, plan);
        var firstFinal = _tasks.GetByProject(session.ProjectId!)
            .Single(t => t.Role == TaskRoles.Final && t.FeatureId == epic.Id);
        // Финал возвращён.
        _tasks.Update(firstFinal.Id, new UpdateTaskRequest(Status: TaskItemStatus.Done,
            Verification: new TaskVerification
            {
                VerifiedAt = DateTime.UtcNow,
                Verdict = TaskVerdicts.Returned,
            }));

        // Перепланирование: добавочный план при AutoWaves подтверждается автоматически,
        // счётчик волн итерации сбрасывается (ClosedWave = 0).
        _fx.PlannerAnswer = $$"""
            {"summary":"Правка после возврата финала","subtasks":[
              {"title":"Правка по замечаниям","goal":"Исправить замечания финала",
               "executorPersonaId":"{{backend.Id}}","executorRationale":"Серверная часть — его зона",
               "files":["backend/ClaudeHomeServer/Controllers/TasksController.cs"],"wave":1,
               "doneCriteria":"замечания исправлены"}]}
            """;
        var (plan2, reason) = await _sessions.CreateTeamPlanAsync(
            session.Id, "Правка после возврата финала", UserId);
        reason.Should().BeNull("добавочный план при авто-волнах подтверждается сам");
        // Добавочный план при авто-волнах раздаётся сам (PublishTeamPlanAsync → WaveStarter):
        // отдельный «Запустить» не нужен.
        plan2!.Subtasks[0].TaskId.Should().NotBeNull("волна новой итерации роздана раздачей плана");

        // Стадия: задача новой волны не в Done — Wave (Building).
        var newStep = _tasks.GetById(plan2.Subtasks[0].TaskId!)!;
        newStep.Status.Should().NotBe(TaskItemStatus.Done);
        ReadStage(session.Id).Should().Be(TeamImplementStage.Wave,
            "задача новой волны не в Done — стадия Wave (Building)");

        // Новая волна закрыта — временной порядок (создание последней final против самого
        // свежего закрытия step-задач) разрешает заводу новой final.
        _tasks.Update(newStep.Id, new UpdateTaskRequest(Status: TaskItemStatus.Done));
        await _sut.OnTeamTaskDoneAsync(_tasks.GetById(newStep.Id)!);

        var finals = _tasks.GetByProject(session.ProjectId!)
            .Where(t => t.Role == TaskRoles.Final && t.FeatureId == epic.Id)
            .OrderBy(t => t.CreatedAt).ToList();
        finals.Should().HaveCount(2,
            "Returned-final остаётся в истории, после следующей волны заводится новая");
        var newFinal = finals[1];
        newFinal.Status.Should().NotBe(TaskItemStatus.Done);
        newFinal.ReviewOf.Should().BeEquivalentTo([newStep.Id],
            "reviewOf — step-задачи, закрытые после последней final");
    }

    // C1b1 доработка, проба 5 / R-C1b1 c2: повторный и параллельный вызовы закрытия
    // последней волны — final ровно одна (идемпотентность под локом волны).
    [Fact]
    public async Task CloseWaveДваждыИПараллельно_ОднаФинал()
    {
        var (session, epic, plan, _, _) = await MakeFeatureStabAsync("proj-idempotent");
        var (first, second) = await CloseBothWavesAsync(session, plan);

        // Повторное событие последней step-задачи (второй вход закрытия).
        await _sut.OnTeamTaskDoneAsync(_tasks.GetById(second[0].Id)!);
        // Два параллельных закрытия той же задачи.
        await Task.WhenAll(
            _sut.OnTeamTaskDoneAsync(_tasks.GetById(second[0].Id)!),
            _sut.OnTeamTaskDoneAsync(_tasks.GetById(second[0].Id)!));

        _tasks.GetByProject(session.ProjectId!)
            .Where(t => t.Role == TaskRoles.Final && t.FeatureId == epic.Id)
            .Should().ContainSingle("повторный и параллельный CloseWave не дублируют final");
    }

    // --- C1b3 (дефект 5ebcfcdc): закрытие промежуточной волны на неполном графе ---

    // Прямой repro карточки дефекта. Штаб-фича, план из двух волн, авто-волны включены.
    // Волна 1 роздана и закрыта (OnTeamTaskDoneAsync) — волна 2 раздаётся САМА, без явного
    // StartWave. До правки CloseWaveIfDoneAsync считал закрытый уровень по НЕПОЛНОМУ графу
    // (у нерозданной под-задачи пустой After = уровень 1), закрытый уровень застревал на 0,
    // гард `!= wave` выходил раньше — волна 2 не раздавалась, гейт не поднимался.
    [Fact]
    public async Task НерозданныйОстаток_Волна1Закрывается_Волна2РаздаётсяСама()
    {
        var (session, epic, plan, _, _) = await MakeFeatureStabAsync("c1b3-auto-dispatch");
        var first = await _sut.StartWaveAsync(session, plan, TeamWaveTrigger.UserCommand);
        first.Should().ContainSingle("волна 1 — одна под-задача");

        _tasks.Update(first[0].Id, new UpdateTaskRequest(Status: TaskItemStatus.Done));
        await _sut.OnTeamTaskDoneAsync(_tasks.GetById(first[0].Id)!);

        // Волна 2 роздана автоматически — явный StartWave не вызывался.
        _tasks.GetByProject(session.ProjectId!)
            .Where(t => t.Labels.Contains("волна 2"))
            .Should().ContainSingle("волна 2 роздана сама при закрытии волны 1 (авто-волны)");
        ReadStage(session.Id).Should().Be(TeamImplementStage.Wave,
            "задача волны 2 не в Done — правило 5 проекции");
    }

    // При СНЯТЫХ авто-волнах закрытие промежуточной волны 1 поднимает гейт-карточку «запустить
    // волну 2?», а не раздачу. До правки гард закрывал уровень раньше (закрытый уровень = 0) —
    // гейт не поднимался вовсе, конвейер стопорился до явной кнопки.
    [Fact]
    public async Task НерозданныйОстаток_АвтоВолныСняты_ГейтКарточка()
    {
        var (session, epic, plan, _, _) = await MakeFeatureStabAsync("c1b3-gate");
        await _sessions.SetTeamImplementAutoAsync(session.Id, false, UserId);
        var first = await _sut.StartWaveAsync(session, plan, TeamWaveTrigger.UserCommand);
        _tasks.Update(first[0].Id, new UpdateTaskRequest(Status: TaskItemStatus.Done));
        await _sut.OnTeamTaskDoneAsync(_tasks.GetById(first[0].Id)!);

        _tasks.GetByProject(session.ProjectId!)
            .Where(t => t.Labels.Contains("волна 2"))
            .Should().BeEmpty("снятые авто-волны — волна 2 ждёт кнопки человека");
        (await ((ITeamHistoryStore)_sessions).GetOpenTeamEscalationsAsync(session.Id))
            .Should().ContainSingle(c => c.Kind == TeamEscalationKind.WaveGate,
                "закрытие промежуточной волны поднимает гейт");
        ReadStage(session.Id).Should().Be(TeamImplementStage.AwaitingDecision);
    }

    // Гонка закрытия и явной кнопки: OnTeamTaskDoneAsync (авто-раздача волны 2) и
    // StartWaveAsync (кнопка «Запустить») приходят одновременно. Идемпотентность — под тем
    // же замком _waveLocks (CloseWaveIfDoneAsync и StartWaveAsync берут его), а не
    // предпроверкой: раздача волны 2 ровно одна, дублей под-задач нет.
    [Fact]
    public async Task ПараллельноеЗакрытиеИStartWave_ОднаРаздачаВолны2()
    {
        var (session, epic, plan, _, _) = await MakeFeatureStabAsync("c1b3-race");
        var first = await _sut.StartWaveAsync(session, plan, TeamWaveTrigger.UserCommand);
        _tasks.Update(first[0].Id, new UpdateTaskRequest(Status: TaskItemStatus.Done));

        await Task.WhenAll(
            _sut.OnTeamTaskDoneAsync(_tasks.GetById(first[0].Id)!),
            Task.Run(() => _sut.StartWaveAsync(session, plan, TeamWaveTrigger.UserCommand)));

        _tasks.GetByProject(session.ProjectId!)
            .Where(t => t.Labels.Contains("волна 2"))
            .Should().ContainSingle("параллельные закрытие и StartWave — раздача волны 2 ровно одна");
    }

    // --- Пульс волны (КР-наблюдаемость, этап 1) ---

    private List<(string Group, ClaudeHomeServer.Protocol.ServerMessage Message)> HubSends() =>
        // Склейка всех каналов broadcaster'а: тест «пульс — не в user_/project_-группу»
        // превратился в «пульс ушёл через session-канал broadcaster.ToSession».
        _broadcaster.Session.Select(t => (t.SessionId, (ClaudeHomeServer.Protocol.ServerMessage)t.Message))
        .Concat(_broadcaster.Owner.Select(t => ("user_" + t.OwnerId, (ClaudeHomeServer.Protocol.ServerMessage)t.Message)))
        .Concat(_broadcaster.Project.Select(t => ("project_" + t.ProjectId, (ClaudeHomeServer.Protocol.ServerMessage)t.Message)))
        .ToList();

    // Возвращаем штабу «свободный» статус: MakeRunningStabAsync держит его Working, а
    // Working без живого прогона для пульса — мёртвый штаб (dead), что мешает проверкам
    // тихих границ liveness.
    private void FreeStab(string sessionId) =>
        _sessions.GetById(sessionId)!.Status = SessionStatus.Active;

    // Активность волны = max по UpdatedAt задач волны, дочерних чатов-исполнителей и
    // старта волны: закрытие/перевыдача двигают UpdatedAt задачи, ход исполнителя —
    // UpdatedAt его чата. Молчаливая по задачам волна жива, пока работает исполнитель.
    [Fact]
    public async Task Пульс_АктивностьСчитаетсяПоВсемТочкамВолны()
    {
        var (session, plan) = await MakeRunningStabAsync("pulse-activity");
        var created = await _sut.StartWaveAsync(session, plan, TeamWaveTrigger.UserCommand);
        var task = _tasks.GetById(created[0].Id)!;
        // Вся волна молчит 45 минут — за пределами обоих порогов
        var aged = DateTime.UtcNow.AddMinutes(-45);
        // C1c (I5): отсечек старта/активности волны в сессии нет — стареет сама задача
        task.UpdatedAt = aged;
        FreeStab(session.Id);

        _sut.BuildWaveSnapshot(_sessions.GetById(session.Id)!)!.Liveness
            .Should().Be(WaveLiveness.Stalled);

        // Дочерний чат исполнителя обновился только что — волна снова жива
        await _sessions.CreateAsync(session.ProjectId!, ClaudeMode.Auto,
            taskId: task.Id, taskExecution: true);
        var snap = _sut.BuildWaveSnapshot(_sessions.GetById(session.Id)!)!;
        snap.Liveness.Should().Be(WaveLiveness.Alive,
            "ход исполнителя двигает UpdatedAt его чата — это тоже активность волны");
        snap.LastActivityAt.Should().BeOnOrAfter(DateTime.UtcNow.AddSeconds(-5));
        snap.QuietSeconds.Should().BeLessThan(60);
        snap.TasksTotal.Should().Be(1);
        snap.TasksActive.Should().Be(1, "задача волны ещё не в Done");
    }

    [Theory]
    [InlineData(-5, "alive")]
    [InlineData(-20, "quiet")]
    [InlineData(-45, "stalled")]
    public async Task Пульс_ГраницыТишины(int ageMinutes, string expectedToken)
    {
        // Дефолтные пороги: quiet > 15 мин, stalled > 30 мин (тишина ≤ порога — прежняя
        // ступень). Сравниваем по wire-токену: он же уходит фронту.
        var (session, plan) = await MakeRunningStabAsync("pulse-boundary-" + -ageMinutes);
        var created = await _sut.StartWaveAsync(session, plan, TeamWaveTrigger.UserCommand);
        var aged = DateTime.UtcNow.AddMinutes(ageMinutes);
        // C1c (I5): активность — из UpdatedAt задачи волны, отсечек в сессии нет
        _tasks.GetById(created[0].Id)!.UpdatedAt = aged;
        FreeStab(session.Id);

        var snap = _sut.BuildWaveSnapshot(_sessions.GetById(session.Id)!)!;

        TeamWaveService.LivenessToken(snap.Liveness).Should().Be(expectedToken);
        snap.QuietSeconds.Should().BeGreaterThan(0);
    }

    [Fact]
    public async Task Пульс_МёртвыйШтаб_WorkingБезЖивогоПрогона()
    {
        // Чат заявляет работу (Working), а прогона CLI нет — ход убит сбоем и не разобран.
        // Это обвал (dead), а не тишина: приоритет выше quiet/stalled.
        var (session, plan) = await MakeRunningStabAsync("pulse-dead");
        await _sut.StartWaveAsync(session, plan, TeamWaveTrigger.UserCommand);
        var info = _sessions.GetById(session.Id)!;
        info.Status.Should().Be(SessionStatus.Working, "предпосылка: штаб числится занятым");

        var snap = _sut.BuildWaveSnapshot(info)!;
        snap.Liveness.Should().Be(WaveLiveness.Dead,
            "Working без живого прогона — мёртвый штаб, даже при свежей активности");
        snap.TasksActive.Should().Be(1);

        // Свободный штаб между ходами — норма волны, не dead
        FreeStab(session.Id);
        _sut.BuildWaveSnapshot(_sessions.GetById(session.Id)!)!.Liveness
            .Should().Be(WaveLiveness.Alive);
    }

    // C1b2 (критерий c4): номер волны читателя (TeamStageReader.ReadWave — источник номера
    // карточки эскалации) и WaveView (через BuildWaveSnapshot — номер для UI) совпадают:
    // обе арифметики — ComputeWaveLevels по графу `after` + минимальный уровень среди
    // незакрытых. Разные реализации одной формулы — расхождение было бы дефектом.
    [Fact]
    public async Task ReadWave_SovpadaetSWaveView_NomerVolny()
    {
        var (session, _, _) = await MakeStabAsync("readwave-match");
        var epic = _tasks.Create(session.ProjectId!, UserId, new CreateTaskRequest(
            Title: "Фича штаба", Role: TaskRoles.Feature, SourceSessionId: session.Id,
            CreatedByHuman: false));
        ((ITeamRunState)_sessions).WithTeamState(session.Id, t => { t.FeatureId = epic.Id; return true; });
        // Два уровня: A (уровень 1, Done), B (after=[A], уровень 2, Todo) — текущая волна = 2.
        var taskA = _tasks.Create(session.ProjectId!, UserId, new CreateTaskRequest(
            Title: "A", Role: TaskRoles.Step, FeatureId: epic.Id, SourceSessionId: session.Id,
            Status: TaskItemStatus.Done, CreatedByHuman: false));
        var taskB = _tasks.Create(session.ProjectId!, UserId, new CreateTaskRequest(
            Title: "B", Role: TaskRoles.Step, FeatureId: epic.Id, SourceSessionId: session.Id,
            CreatedByHuman: false));
        _tasks.GetById(taskB.Id)!.Stage = new StageSnapshot { After = [taskA.Id] };

        var info = _sessions.GetById(session.Id)!;
        var read = TeamStageReader.ReadWave(session.Id, info.TeamImplement!, _tasks);
        read.WaveNumber.Should().Be(2, "минимальный уровень среди незакрытых = 2 (B — уровень 2, Todo)");

        var snap = _sut.BuildWaveSnapshot(info);
        snap.Should().NotBeNull("стадия Wave — проекция правило 5 (B не Done)");
        snap!.WaveNumber.Should().Be(read.WaveNumber,
            "номер карточки (ReadWave) совпадает с номером UI (WaveView)");
    }

    // Сценарий A (major, ревью этапа 1): последняя задача волны, исполнитель честно
    // собирает проект 45 минут. Все UpdatedAt-якоря статичны (двигаются только на границах
    // ходов), но прогон CLI ребёнка жив — это активность «сейчас», а не «зависло».
    // Родительство чата-исполнителя закрепляем через SetParent, а не вычисляемым по задаче
    // путём: раньше ParentSessionId шло через статический Session.TaskSourceSessionResolver,
    // который параллельный тестовый класс (WebApplicationFactory со своей TaskManager)
    // переприсваивал себе — вычисляемый ParentSessionId флакал в null (статика теперь снята,
    // lookup пер-инстанса, но SetParent — самый явный и устойчивый способ закрепить род).
    // Для пульса оба пути — один и тот же ребёнок (ParentSessionId), авто-резолв
    // отдельно покрыт тестом активности выше.
    [Fact]
    public async Task Пульс_ЖивойХодИсполнителяСпасаетОтЛожногоЗависания()
    {
        var (session, plan) = await MakeRunningStabAsync("pulse-live-executor");
        var created = await _sut.StartWaveAsync(session, plan, TeamWaveTrigger.UserCommand);
        var task = _tasks.GetById(created[0].Id)!;
        // Волна молчит 45 минут — за пределами обоих порогов
        var aged = DateTime.UtcNow.AddMinutes(-45);
        // C1c (I5): отсечек в сессии нет — стареет сама задача волны
        task.UpdatedAt = aged;
        FreeStab(session.Id);
        // Чат-исполнитель создан давно и молчит (UpdatedAt — с начала хода), но ход идёт
        var child = await _sessions.CreateAsync(session.ProjectId!, ClaudeMode.Auto,
            taskId: task.Id, taskExecution: true);
        _sessions.SetParent(child.Id, session.Id, UserId);
        _sessions.GetById(child.Id)!.UpdatedAt = aged;
        MarkLiveTurn(child.Id);

        var snap = _sut.BuildWaveSnapshot(_sessions.GetById(session.Id)!)!;

        snap.Liveness.Should().Be(WaveLiveness.Alive,
            "живой прогон исполнителя — активность волны, даже когда все якоря UpdatedAt статичны");
        snap.QuietSeconds.Should().BeLessThan(60);
    }

    // Сценарий B (major, ревью этапа 1): стадия Checking после закрытия волны
    // (WaveStartedAt обнулён), ход финальной проверки идёт 45 минут. Прогон штаба жив —
    // не dead (прогон есть) и не stalled (проверка — тоже работа команды). Заодно фикс:
    // пульс в Checking штатен, стадия уходит в снапшот как есть.
    [Fact]
    public async Task Пульс_ЖивойХодФинальнойПроверкиСпасаетОтЛожногоЗависания()
    {
        var (session, plan) = await MakeRunningStabAsync("pulse-live-checking");
        var first = await _sut.StartWaveAsync(session, plan, TeamWaveTrigger.UserCommand);
        _tasks.Update(first[0].Id, new UpdateTaskRequest(Status: TaskItemStatus.Done));
        await _sut.OnTeamTaskDoneAsync(_tasks.GetById(first[0].Id)!);
        var second = _tasks.GetByProject(session.ProjectId!).First(t => t.Labels.Contains("волна 2"));
        _tasks.Update(second.Id, new UpdateTaskRequest(Status: TaskItemStatus.Done));
        await _sut.OnTeamTaskDoneAsync(_tasks.GetById(second.Id)!);
        StageOf(session.Id).Should().Be(TeamImplementStage.Checking,
            "предпосылка: обе волны закрыты, координатор проверяет результат");

        // Всё молчит 45 минут, детей нет — единственная активность: идущий ход проверки
        var aged = DateTime.UtcNow.AddMinutes(-45);
        // C1c (I5): активность — из задач, отсечки WaveActivityAt в сессии нет
        foreach (var t in _tasks.GetByProject(session.ProjectId!)) t.UpdatedAt = aged;
        var info = _sessions.GetById(session.Id)!;
        info.UpdatedAt = aged;
        info.Status = SessionStatus.Working; // ход финальной проверки идёт
        MarkLiveTurn(session.Id);

        var snap = _sut.BuildWaveSnapshot(info)!;

        snap.Stage.Should().Be(TeamImplementStage.Checking, "пульс в стадии проверки штатен");
        snap.Liveness.Should().Be(WaveLiveness.Alive,
            "живой ход проверки — активность: ни dead (прогон есть), ни stalled (проверка идёт)");
        snap.QuietSeconds.Should().BeLessThan(60);
    }

    // Инвариант эфемерности: пульс не пишется в history.json, не двигает MessageCount
    // и Session.UpdatedAt (по нему сортировка чатов и непрочитанность).
    [Fact]
    public async Task Пульс_НеПишетИсториюИНеДвигаетЧат()
    {
        var (session, plan) = await MakeRunningStabAsync("pulse-ephemeral");
        await _sut.StartWaveAsync(session, plan, TeamWaveTrigger.UserCommand);
        FreeStab(session.Id);
        var before = _sessions.GetById(session.Id)!;
        var updatedAtBefore = before.UpdatedAt;
        var countBefore = before.MessageCount;
        var historyBefore = await _sessions.GetHistoryAsync(session.Id);

        await _sut.SendWavePulsesAsync();

        var after = _sessions.GetById(session.Id)!;
        after.UpdatedAt.Should().Be(updatedAtBefore,
            "по UpdatedAt идут сортировка и непрочитанность — пульс их не двигает");
        after.MessageCount.Should().Be(countBefore, "пульс — не сообщение чата");
        (await _sessions.GetHistoryAsync(session.Id)).Should().HaveCount(historyBefore.Count,
            "пульс эфемерный: в history.json ничего не добавляется");
    }

    // Пульс адресуется строго в session-группу своего штаба: не owner-wide (user_*),
    // не project_*, и штаб без работающей волны пульса не получает вовсе.
    [Fact]
    public async Task Пульс_УходитТолькоВГруппуСвоегоШтаба()
    {
        var (sessionA, planA) = await MakeRunningStabAsync("pulse-hub-a");
        await _sut.StartWaveAsync(sessionA, planA, TeamWaveTrigger.UserCommand);
        var (sessionB, planB) = await MakeRunningStabAsync("pulse-hub-b");
        await _sut.StartWaveAsync(sessionB, planB, TeamWaveTrigger.UserCommand);
        // Штаб на стадии планирования: волны нет — пульса нет
        var (sessionC, _, _) = await MakeStabAsync("pulse-hub-c");
        FreeStab(sessionA.Id);
        FreeStab(sessionB.Id);

        await _sut.SendWavePulsesAsync();

        // Общий граф помнит идущие волны штабов соседних тестов — сирень пульсов покрывает
        // все штабы класса. Проверяемое свойство — адрес пульса и его отсутствие у штаба
        // без волны: считаем пульсы по своим штабам (A и B — с волной, C — без), чужие
        // карточки здесь ни при чём.
        var pulses = HubSends()
            .Where(s => s.Message is ClaudeHomeServer.Protocol.TeamWavePulseMessage pulse
                && (pulse.SessionId == sessionA.Id || pulse.SessionId == sessionB.Id
                    || pulse.SessionId == sessionC.Id))
            .ToList();
        pulses.Should().HaveCount(2, "по одному пульсу на свой штаб с идущей волной");
        pulses.Should().OnlyContain(p => p.Group == sessionA.Id || p.Group == sessionB.Id,
            "пульс — в группу сессии-штаба, не в user_/project_-группы");
        pulses.Select(p => p.Message.SessionId).Should()
            .BeEquivalentTo([sessionA.Id, sessionB.Id]);
        var a = (ClaudeHomeServer.Protocol.TeamWavePulseMessage)pulses
            .Single(p => p.Message.SessionId == sessionA.Id).Message;
        a.Stage.Should().Be("wave");
        a.WaveNumber.Should().Be(1);
        // C1c (I5): плановое число считается из снимка step-задач (её уровни), а план сюда
        // не читается — роздана одна волна, значит уровней известно один.
        a.PlannedWaves.Should().Be(1);
        a.TasksTotal.Should().Be(1);
        a.Liveness.Should().Be("alive");
    }

    // --- Приёмка, круг 2 (2026-08-17): обратная сторона гейта авто-волн ---

    // Легаси-действие «addBudget» (кнопка «Добавить бюджет» карточки BudgetExhausted
    // снята вместе с бюджетом, 12.12.2026): старый клиент получает штатный отказ
    // «неизвестное действие» — карточка НЕ гаснет, состояние и раздача не двигаются
    // (критерий c4 приёмки). Проверка живёт до ResolveEscalationAsync — до записи.
    [Fact]
    public async Task RespondEscalation_СтароеДействиеAddBudget_ОтказываетсяБезИзмененияСостояния()
    {
        var (session, plan) = await MakeRunningStabAsync("qa-addbudget-gone", autoWaves: false);
        var first = await _sut.StartWaveAsync(session, plan, TeamWaveTrigger.UserCommand);
        _tasks.Update(first[0].Id, new UpdateTaskRequest(Status: TaskItemStatus.Done));
        await _sut.OnTeamTaskDoneAsync(_tasks.GetById(first[0].Id)!);
#pragma warning disable CS0618 // легаси-вид карточки — это и есть предмет теста
        var budgetCard = new TeamEscalation
        {
            Kind = TeamEscalationKind.BudgetExhausted,
            Title = "Бюджет итерации исчерпан",
            Wave = 1,
            Actions = TeamEscalationActions.For(TeamEscalationKind.BudgetExhausted),
        };
#pragma warning restore CS0618
        await ((ITeamHistoryStore)_sessions).PublishTeamEscalationAsync(session.Id, budgetCard);

        var ok = await _sessions.RespondTeamEscalationAsync(session.Id, budgetCard.Id, "addBudget",
            userId: UserId);

        ok.Should().BeFalse("addBudget снят — неизвестное действие для вида карточки");
        var stored = ReadEscalation(session.Id, budgetCard.Id);
        stored.Escalation.Resolved.Should().BeFalse("карточку не гасит неизвестное действие");
        stored.Escalation.ChosenActionId.Should().BeNull("решение не записано");
        _tasks.GetByProject(session.ProjectId!).Where(t => t.Labels.Contains("волна 2"))
            .Should().BeEmpty("неизвестное действие не раздаёт волну");
    }

    // D1, обратная сторона: «Продолжить» после «Остановить» — тоже явная кнопка.
    [Fact]
    public async Task RespondEscalation_ResumeПриСнятыхАвтоволнах_РаздаётВолнуБезГейта()
    {
        var (session, plan) = await MakeRunningStabAsync("qa-resume-manual", autoWaves: false);
        var first = await _sut.StartWaveAsync(session, plan, TeamWaveTrigger.UserCommand);
        _tasks.Update(first[0].Id, new UpdateTaskRequest(Status: TaskItemStatus.Done));
        await _sut.OnTeamTaskDoneAsync(_tasks.GetById(first[0].Id)!);
        await _sessions.StopTeamImplementAsync(session.Id, UserId);
        // C1c (I5): карточку «Практика остановлена» публикует сама остановка; вторая такая
        // же открытая карточка осталась бы ждать человека (правило 1 проекции) и держала
        // стадию «ждёт решения» после ответа по первой.
        var stopCard = (await ((ITeamHistoryStore)_sessions).GetOpenTeamEscalationsAsync(session.Id))
            .Single(c => c.Kind == TeamEscalationKind.Stopped);

        var ok = await _sessions.RespondTeamEscalationAsync(session.Id, stopCard.Id, "resume", userId: UserId);

        ok.Should().BeTrue();
        Team(session.Id).Stopped.Should().BeFalse();
        _tasks.GetByProject(session.ProjectId!).Where(t => t.Labels.Contains("волна 2"))
            .Should().ContainSingle("«Продолжить» — кнопка человека: работа возобновляется сразу");
    }

    // D3 (приёмка круга 2, починен кругом 3): карточка таймаута волны публикуется с TaskId,
    // когда молчит ровно ОДНА под-задача — «Снять» закрывает её и волной, как заявлено.
    // При нескольких молчащих кнопки «Снять» нет вовсе (WithoutDrop): одна кнопка не может
    // выбрать, какую из них снять.
    [Fact]
    public async Task КарточкаЗависшейВолны_КнопкаСнять_ЗакрываетПодЗадачу()
    {
        // C2C3: карточку таймаута волны штаб-фичи публикует единый будильник; предмет теста —
        // путь кнопки «Снять», поэтому карточку поднимает RaiseEscalationAsync той же сборкой,
        // что и BuildWaveStalledCard будильника (одна молчащая под-задача → TaskId честен).
        var (session, plan) = await MakeRunningStabAsync("qa-stalled-drop");
        var first = await _sut.StartWaveAsync(session, plan, TeamWaveTrigger.UserCommand);
        var aged = DateTime.UtcNow.AddHours(-5);
        foreach (var t in first) _tasks.GetById(t.Id)!.UpdatedAt = aged;

        await _sut.RaiseEscalationAsync(session, new TeamEscalation
        {
            Kind = TeamEscalationKind.WaveStalled,
            Title = TeamImplementPrompts.EscalationTitle(TeamEscalationKind.WaveStalled,
                first[0].Title),
            Details = "Волна 1 молчит дольше таймаута.",
            TaskId = first[0].Id,
            Wave = 1,
            Actions = TeamEscalationActions.For(TeamEscalationKind.WaveStalled),
        });

        var card = (await ((ITeamHistoryStore)_sessions).GetOpenTeamEscalationsAsync(session.Id))
            .Single(c => c.Kind == TeamEscalationKind.WaveStalled);
        card.TaskId.Should().NotBeNull("иначе «Снять» нечего снимать — ветка drop не сработает");
        var ok = await _sessions.RespondTeamEscalationAsync(session.Id, card.Id, "drop", userId: UserId);
        ok.Should().BeTrue();
        _tasks.GetById(first[0].Id)!.Status.Should().Be(TaskItemStatus.Done,
            "«Снять» обязана закрыть под-задачу зависшей волны");
    }

    // D4 (приёмка круга 2, починен кругом 3): человек пишет в чат, пока висит гейт-карточка.
    // Каждое сообщение снимает стадию «ждёт решения» → докрут по состоянию → при снятых
    // авто-волнах поднимался ЕЩЁ ОДИН такой же гейт (с уведомлением, push и своим счётчиком
    // напоминаний), а прежняя оставалась открытой. Договор: на одну закрытую волну человеку
    // показывают ровно один открытый гейт, сколько бы сообщений он ни написал.
    [Fact]
    public async Task ГейтВолны_ОтветТекстом_НеПлодитДублейКарточек()
    {
        var (session, plan) = await MakeRunningStabAsync("qa-gate-text", autoWaves: false);
        var first = await _sut.StartWaveAsync(session, plan, TeamWaveTrigger.UserCommand);
        _tasks.Update(first[0].Id, new UpdateTaskRequest(Status: TaskItemStatus.Done));
        await _sut.OnTeamTaskDoneAsync(_tasks.GetById(first[0].Id)!);

        await _sessions.SendMessageAsync(session.Id, "да, поехали", []);
        await _sessions.SendMessageAsync(session.Id, "ну что там", []);

        (await ((ITeamHistoryStore)_sessions).GetOpenTeamEscalationsAsync(session.Id))
            .Where(c => c.Kind == TeamEscalationKind.WaveGate)
            .Should().ContainSingle("на одну закрытую волну человеку показывают один гейт, "
                + "а не по карточке на каждое его сообщение");
    }

    // Состояние режима переживает рестарт: то, что чинит фикс (стадия, ClosedWave, отсечки,
    // AutoWaves), лежит в data/sessions.json и читается обратно тем же сериализатором.
    [Fact]
    public async Task СостояниеРежима_ПослеГейта_ПереживаетРестартЧерезSessionsJson()
    {
        var (session, plan) = await MakeRunningStabAsync("qa-persist", autoWaves: false);
        var first = await _sut.StartWaveAsync(session, plan, TeamWaveTrigger.UserCommand);
        _tasks.Update(first[0].Id, new UpdateTaskRequest(Status: TaskItemStatus.Done));
        await _sut.OnTeamTaskDoneAsync(_tasks.GetById(first[0].Id)!);
        var live = Team(session.Id);

        var opts = new System.Text.Json.JsonSerializerOptions
        {
            Converters = { new System.Text.Json.Serialization.JsonStringEnumConverter() },
        };
        var onDisk = System.Text.Json.JsonSerializer.Deserialize<List<Session>>(
            await File.ReadAllTextAsync(Path.Combine(_dir, "sessions.json")), opts)!
            .Single(s => s.Id == session.Id).TeamImplement!;

        // C1c (I5): из стадии и волн хранится только фаза — стадия и номер волны после
        // рестарта вычисляются заново из задач и карточек (они в своих сторах)
        onDisk.Phase.Should().Be(live.Phase);
        onDisk.FeatureId.Should().Be(live.FeatureId, "без фичи проекция после рестарта дала бы Idle");
        onDisk.AutoWaves.Should().BeFalse("снятые авто-волны обязаны пережить рестарт — иначе гейт исчезнет");
        onDisk.PlanCardId.Should().Be(live.PlanCardId);
    }

    // Старая запись sessions.json (до ветки) читается без потерь: полей режима в ней меньше,
    // недостающие берут дефолты, чат не теряется.
    [Fact]
    public void СтараяЗаписьSessionsJson_БезНовыхПолейРежима_ЧитаетсяСДефолтами()
    {
        // Форма файла — как его пишет SessionManager.SaveSessions (PascalCase + enum строкой)
        const string legacy = """
            [{"Id":"s-old","ProjectId":"p-1","ClaudeSessionId":"c-1","Status":"Finished",
              "TeamImplement":{"Enabled":true,"Stage":"Wave","WaveNumber":2}}]
            """;
        var opts = new System.Text.Json.JsonSerializerOptions
        {
            Converters = { new System.Text.Json.Serialization.JsonStringEnumConverter() },
        };

        var loaded = System.Text.Json.JsonSerializer.Deserialize<List<Session>>(legacy, opts)!.Single();

        // C1c (I5): старые поля Stage/WaveNumber читаются без ошибки и игнорируются,
        // единственное хранимое поле фазы берёт дефолт
        loaded.TeamImplement!.Phase.Should().Be(TeamImplementPhase.None);
        loaded.TeamImplement.AutoWaves.Should().BeTrue("дефолт режима — авто-волны включены");
    }

    // Старая запись sessions.json С БЛОКОМ БЮДЖЕТА и единичными потолками (MaxTasks=1,
    // MaxWaves=1, MaxRuns=1 — фича «Снять бюджетные лимиты», 12.12.2026): блок Budget
    // в модели отсутствует, UnmappedMemberHandling.Disallow в проекте нет — поля молча
    // игнорируются, штаб читается. Критерий c3: грузится ДВАЖДЫ без исключений;
    // критерий c1: единичные потолки больше ничего не блокируют.
    [Fact]
    public void СтараяЗаписьSessionsJson_СБюджетомИЕдиничнымиПотолками_ЧитаетсяБезПотерь()
    {
        const string legacy = """
            [{"Id":"s-legacy-budget","ProjectId":"p-1","ClaudeSessionId":"c-1","Status":"Finished",
              "TeamImplement":{"Enabled":true,"Phase":"None","AutoWaves":true,
                "Budget":{"MaxTasks":1,"MaxWaves":1,"MaxRuns":1,"MaxRetries":1,"MaxWakeups":1,
                          "TasksUsed":1,"WavesUsed":1,"RunsUsed":1,"RetriesUsed":1,"WakeupsUsed":1}}}]
            """;
        var opts = new System.Text.Json.JsonSerializerOptions
        {
            Converters = { new System.Text.Json.Serialization.JsonStringEnumConverter() },
        };

        // Первое чтение
        var loaded = System.Text.Json.JsonSerializer.Deserialize<List<Session>>(legacy, opts)!.Single();
        var ti = loaded.TeamImplement!; // штаб читается — чат не теряется
        ti.AutoWaves.Should().BeTrue();
        // Потолки-легаси проигнорированы: у серии пробуждений дефолт модели
        ti.MaxWakeups.Should().Be(10, "блок Budget проигнорирован целиком");
        ti.WakeupsUsed.Should().Be(0);
        ti.WakeupGeneration.Should().Be(0);

        // Второе чтение — тот же файл, без разделяемых состояний
        var again = System.Text.Json.JsonSerializer.Deserialize<List<Session>>(legacy, opts)!.Single();
        again.TeamImplement!.MaxWakeups.Should().Be(10);
    }

    // Бюджетных гейтов раздачи нет (фича «Снять бюджетные лимиты», 12.12.2026):
    // волна либо раздаётся целиком, либо ей мешают состояния (Stopped, стадия, карточки).

    // Критерий c1: план из ТРЁХ волн завершается целиком — раньше потолки по умолчанию
    // (MaxWaves=4 и т.д.) не разрывали цикл, а старая фикстура Max*=1 оборвала бы его;
    // теперь потолок у раздачи нет вовсе, а карточек «budgetExhausted» не появляется.
    [Fact]
    public async Task ПланИзТрёхВолн_ЗакрываетсяПолностью_КарточекБюджетаНет()
    {
        var (session, backend, _) = await MakeStabAsync("wave-three-full");
        _fx.PlannerAnswer = $$"""
            {"summary":"Экспорт задач в CSV","subtasks":[
              {"title":"Шаг 1","goal":"ядро экспорта",
               "executorPersonaId":"{{backend.Id}}","executorRationale":"его зона",
               "files":["backend/Controllers/TasksController.cs"],"wave":1,"doneCriteria":"сборка"},
              {"title":"Шаг 2","goal":"эндпоинт отдаёт CSV",
               "executorPersonaId":"{{backend.Id}}","executorRationale":"его зона",
               "files":["backend/Controllers/TasksController.cs"],"wave":2,"doneCriteria":"тест"},
              {"title":"Шаг 3","goal":"e2e-сценарий проходит",
               "executorPersonaId":"{{backend.Id}}","executorRationale":"его зона",
               "files":["backend/Controllers/TasksController.cs"],"wave":3,"doneCriteria":"e2e зелёный"}]}
            """;
        var (plan, reason) = await _sessions.CreateTeamPlanAsync(session.Id, "Экспорт задач в CSV", UserId);
        reason.Should().BeNull();
        plan!.WaveCount.Should().Be(3, "предпосылка: план именно из трёх волн");

        var first = await _sut.StartWaveAsync(_sessions.GetById(session.Id)!, plan, TeamWaveTrigger.UserCommand);
        first.Should().ContainSingle("волна 1 роздана");

        for (var wave = 1; wave <= 2; wave++)
        {
            var task = _tasks.GetByProject(session.ProjectId!)
                .Single(t => t.Labels.Contains($"волна {wave}"));
            _tasks.Update(task.Id, new UpdateTaskRequest(Status: TaskItemStatus.Done));
            await _sut.OnTeamTaskDoneAsync(_tasks.GetById(task.Id)!);
            _tasks.GetByProject(session.ProjectId!)
                .Where(t => t.Labels.Contains($"волна {wave + 1}"))
                .Should().ContainSingle($"волна {wave + 1} стартует автоматически: потолок волн её не держит");
        }

        // Третья волна закрывается штатно
        var last = _tasks.GetByProject(session.ProjectId!).Single(t => t.Labels.Contains("волна 3"));
        _tasks.Update(last.Id, new UpdateTaskRequest(Status: TaskItemStatus.Done));
        await _sut.OnTeamTaskDoneAsync(_tasks.GetById(last.Id)!);

        // За весь цикл карточка «Бюджет исчерпан» не поднималась (wire-вид снят, 12.12.2026)
        _broadcaster.Session.Select(t => t.Message).OfType<Protocol.TeamEscalationMessage>()
            .Should().NotContain(m => m.Kind == "budgetExhausted",
                "раздача, REST и MCP не создают карточку бюджета — её больше не существует");
    }

    [Fact]
    public async Task StartWave_ПараллельныеРаздачиОднойВолны_НеПлодятДублей()
    {
        // Раздачу зовут три независимые точки (подтверждение плана, авто-волна, кнопка
        // карточки) — они могут прийти одновременно
        var (session, plan) = await MakeRunningStabAsync("wave-race");

        await Task.WhenAll(Enumerable.Range(0, 8)
            .Select(_ => Task.Run(() => _sut.StartWaveAsync(session, plan, TeamWaveTrigger.UserCommand))));

        // P1-2: артефакт плана — не дубль волны, считаем step-задачи
        _tasks.GetByProject(session.ProjectId!).Where(t => t.Role != TaskRoles.Plan).Should().ContainSingle(
            "волна раздаётся ровно один раз, сколько бы вызовов ни пришло разом");
        WaveOf(session.Id).WaveNumber.Should().Be(1, "восемь параллельных вызовов — одна волна");
    }

    // m1 (второй проход Глеба, e7aee793): у чата БЕЗ аккумулятора GetTeamPlanAsync каждое
    // чтение десериализует НОВЫЙ объект плана. Сценарий Глеба — две раздающие карточки
    // («Добавить бюджет» + «Продолжить») читают план ДО того, как записался снимок соседа:
    // семафор StartWaveAsync серилизует РАБОТУ, но не спасает от устаревшего АРГУМЕНТА —
    // без перечитывания под локом волна раздалась бы дважды.
    [Fact]
    public async Task StartWave_ДваНезависимыхСнимкаПланаПослеРестарта_НеПлодятДублейЗадач()
    {
        var (session, plan) = await MakeRestartedRunningStabAsync("wave-restart-race");

        // Независимые чтения — так же, как ResolveTeamEscalationAsync читает план заново
        // перед КАЖДЫМ вызовом WaveStarter на очередной клик по карточке
        var snapshot1 = (await ((ITeamHistoryStore)_sessions).GetTeamPlanAsync(session.Id, plan.Id))!;
        var snapshot2 = (await ((ITeamHistoryStore)_sessions).GetTeamPlanAsync(session.Id, plan.Id))!;
        snapshot1.Should().NotBeSameAs(snapshot2,
            "без аккумулятора план десериализуется заново на каждое чтение — предпосылка гонки");

        await Task.WhenAll(
            _sut.StartWaveAsync(session, snapshot1, TeamWaveTrigger.UserCommand),
            _sut.StartWaveAsync(session, snapshot2, TeamWaveTrigger.UserCommand));

        // P1-2: артефакт плана — не дубль волны, считаются step-задачи
        _tasks.GetByProject(session.ProjectId!).Where(t => t.Role != TaskRoles.Plan).Should().HaveCount(2,
            "волна из двух под-задач раздаётся один раз, а не дважды с двух устаревших снимков плана");
        WaveOf(session.Id).WaveNumber.Should().Be(1, "это одна и та же волна, а не две");
    }

    // m2 (второй проход Глеба): тот же корень, что m1, только для перевыдачи — два провала
    // РАЗНЫХ под-задач одной волны, каждый со своим устаревшим снимком плана, писали план
    // ЦЕЛИКОМ на диск: последняя запись затирала Attempts++ соседа, и вместо одной
    // перевыдачи каждой выходило бы (не всегда, но регулярно) две.
    [Fact]
    public async Task ПровалЗадачи_ПараллельныеПровалыРазныхПодзадачПослеРестарта_НеТеряютAttempts()
    {
        var (session, plan) = await MakeRestartedRunningStabAsync("wave-retry-race-restart");
        var created = await _sut.StartWaveAsync(session, plan, TeamWaveTrigger.UserCommand);
        created.Should().HaveCount(2, "предпосылка: обе под-задачи волны 1 розданы разом");
        var failedA = _tasks.MarkClaudeResult(created[0].Id, "error")!;
        var failedB = _tasks.MarkClaudeResult(created[1].Id, "error")!;

        // Каждый OnTaskFailedAsync сам перечитывает план (ResolveContextAsync → GetTeamPlanAsync) —
        // без аккумулятора это новый объект на каждый вызов, как и у m1
        await Task.WhenAll(
            _sut.OnTaskFailedAsync(failedA),
            _sut.OnTaskFailedAsync(failedB));

        var reloaded = (await ((ITeamHistoryStore)_sessions).GetTeamPlanAsync(session.Id, plan.Id))!;
        reloaded.Subtasks.Should().OnlyContain(s => s.Attempts == 2,
            "провал соседней под-задачи не должен затирать Attempts++ на диске (m2)");
    }

    [Fact]
    public async Task ПровалЗадачи_ПараллельныеПровалы_ДаютРовноОднуПеревыдачу()
    {
        var (session, plan) = await MakeRunningStabAsync("wave-retry-race");
        var first = await _sut.StartWaveAsync(session, plan, TeamWaveTrigger.UserCommand);
        var failed = _tasks.MarkClaudeResult(first[0].Id, "error")!;

        await Task.WhenAll(Enumerable.Range(0, 6)
            .Select(_ => Task.Run(() => _sut.OnTaskFailedAsync(_tasks.GetById(failed.Id)!))));

        plan.Subtasks[0].Attempts.Should().Be(2,
            "перевыдача одна, даже если провал обработан шесть раз одновременно");
    }

    [Fact]
    public void CoordinatorTurn_НеНесётОстаткаБюджета_НесётПротоколЭскалации()
    {
        var team = new SessionTeamImplement();

        // C1c (I5): стадия — вычисленный аргумент
        var text = TeamImplementPrompts.CoordinatorTurn(team, TeamImplementStage.Wave);

        // Бюджетный блок «задачи 3/12» и остаток сняты (12.12.2026) — критерий c1
        text.Should().NotContain("3/12");
        text.Should().NotContain("ОСТАТОК");
        text.Should().Contain("<escalate:deviation>");
        text.Should().Contain("<escalate:check>");
        // Продуктовая развилка ушла из маркеров в ASK (единый канал вопросов с интервью):
        // в живом ходу координатор спрашивает инструментом, а не публикует карточку с полем
        text.Should().NotContain("<escalate:decision>");
        text.Should().Contain("AskUserQuestion");
    }

    [Fact]
    public void CoordinatorTurn_ВОжиданииВводной_НесётПравилаКлассификации()
    {
        var team = new SessionTeamImplement();

        var text = TeamImplementPrompts.CoordinatorTurn(team, TeamImplementStage.Idle);

        text.Should().Contain("ждём следующую вводную");
        text.Should().Contain("МЕНЯТЬ ФАЙЛЫ", "границу «работа/разговор» проводит координатор");
        text.Should().Contain("<team:work>");
        text.Should().Contain("уточняющий вопрос", "спорное трактуем как разговор");
    }

    [Fact]
    public void CoordinatorTurn_ВоВремяВолны_КлассификациюНеТребует()
    {
        var team = new SessionTeamImplement();

        TeamImplementPrompts.CoordinatorTurn(team, TeamImplementStage.Wave, 1).Should().NotContain("<team:work>",
            "вторая волна поверх идущей не разворачивается");
    }

    // --- Э8: волна идёт только по подтверждённой последней версии плана ---

    [Fact]
    public async Task StartWave_ПоУстаревшейВерсииПлана_НеСтартует()
    {
        // После уточнений опубликован план v2 — доигрывать v1 нельзя, иначе авто-волна
        // обошла бы обязательное подтверждение новой версии
        var (session, backend, frontend) = await MakeStabAsync("wave-stale");
        var plan = MakePlan(backend, frontend);
        plan.Version = 1;
        ((ITeamRunState)_sessions).WithTeamState(session.Id, t =>
        {
            t.PlanVersion = 2;
            t.ApprovedPlanVersion = 1;
            return true;
        });

        var created = await _sut.StartWaveAsync(session, plan, TeamWaveTrigger.UserCommand);

        created.Should().BeEmpty("актуальна версия 2 — старый план не доигрывается");
        _tasks.GetByProject(session.ProjectId!).Should().BeEmpty("на устаревший план задачи не создаются");
    }

    [Fact]
    public async Task StartWave_ПоНеподтверждённойВерсииПлана_НеСтартует()
    {
        var (session, backend, frontend) = await MakeStabAsync("wave-unapproved");
        var plan = MakePlan(backend, frontend);
        plan.Version = 2;
        ((ITeamRunState)_sessions).WithTeamState(session.Id, t =>
        {
            t.PlanVersion = 2;
            t.ApprovedPlanVersion = 1;
            return true;
        });

        var created = await _sut.StartWaveAsync(session, plan, TeamWaveTrigger.UserCommand);

        created.Should().BeEmpty("новая версия плана ждёт кнопки «Запустить» даже при авто-волнах");
    }

    [Fact]
    public async Task StartWave_СостояниеБезВерсий_РаботаетПоСтарому()
    {
        // Обратная совместимость: у чатов, начатых до Э8, версий в состоянии нет (нули) —
        // гард выключен, иначе идущая практика встала бы прямо на апгрейде сервера
        var (session, backend, frontend) = await MakeStabAsync("wave-legacy");
        var plan = MakePlan(backend, frontend);

        var created = await _sut.StartWaveAsync(session, plan, TeamWaveTrigger.UserCommand);

        created.Should().HaveCount(1);
    }

    [Theory]
    // Уведомление и push идут от лица персоны штаба; без персоны — обезличенный фолбэк.
    // Заголовок разведён по виду карточки: в списке уведомлений видно только его, и по
    // нему должно быть понятно, горит работа или просто ждёт решения/ответов.
    // Гейт волны и информационные карточки — прежний текст «нужно ваше решение».
    [InlineData("Алекс", TeamEscalationKind.WaveGate, "Алекс: нужно ваше решение")]
    [InlineData(null, TeamEscalationKind.WaveGate, "Команда ждёт вашего решения")]
    [InlineData("Алекс", TeamEscalationKind.WaveAdded, "Алекс: нужно ваше решение")]
    // Вопросы интервью и тупик с уточнениями — ждём ответов, а не решения
    [InlineData("Алекс", TeamEscalationKind.NeedsClarification, "Алекс ждёт ответов по задаче")]
    [InlineData(null, TeamEscalationKind.NeedsClarification, "Команда ждёт ответов по задаче")]
    // Не-информационные карточки, кроме гейта и вопросов: практика реально остановлена
    [InlineData("Алекс", TeamEscalationKind.Blocker, "Алекс: практика остановлена")]
    [InlineData("Алекс", TeamEscalationKind.TaskFailed, "Алекс: практика остановлена")]
    [InlineData("Алекс", TeamEscalationKind.PlanDeviation, "Алекс: практика остановлена")]
    [InlineData("Алекс", TeamEscalationKind.CheckFailed, "Алекс: практика остановлена")]
    [InlineData("Алекс", TeamEscalationKind.ProductDecision, "Алекс: практика остановлена")]
    [InlineData("Алекс", TeamEscalationKind.WaveStalled, "Алекс: практика остановлена")]
    [InlineData("Алекс", TeamEscalationKind.Stopped, "Алекс: практика остановлена")]
    [InlineData(null, TeamEscalationKind.FeatureStalled, "Практика остановлена")]
    public void WaitingTitle_ПерсонифицированныйЗаголовок(string? persona, TeamEscalationKind kind, string expected) =>
        TeamImplementPrompts.WaitingTitle(persona, kind).Should().Be(expected);

    // --- Повторные напоминания о висящей карточке остановки (прод 15→16.08) ---

    private List<ClaudeHomeServer.Protocol.NotificationMessage> Notifications() =>
        _broadcaster.Owner.Select(t => t.Message)
            .OfType<ClaudeHomeServer.Protocol.NotificationMessage>()
            .ToList();

    // Опубликовать «состаренную» карточку остановки: порог первого напоминания считается
    // от CreatedAt, поэтому для проверки порога карточка создаётся сразу постаревшей
    // (init-свойство задаётся в инициализаторе).
    private async Task<TeamEscalation> PublishAgedCardAsync(string sessionId, TeamEscalationKind kind,
        TimeSpan age, string title)
    {
        var card = new TeamEscalation
        {
            Kind = kind,
            Title = title,
            Details = "Тестовая карточка",
            CreatedAt = DateTime.UtcNow - age,
            Actions = TeamEscalationActions.For(kind),
        };
        await ((ITeamHistoryStore)_sessions).PublishTeamEscalationAsync(sessionId, card);
        return card;
    }

    [Fact]
    public async Task Напоминание_КарточкаБезОтветаДольшеЧаса_ПовторяетУведомление()
    {
        var (session, _, _) = await MakeStabAsync("remind-first");
        var card = await PublishAgedCardAsync(session.Id, TeamEscalationKind.Stopped,
            TimeSpan.FromHours(2), "Практика остановлена");

        await _sut.CheckAwaitingEscalationsAsync();

        Notifications().Should().ContainSingle("первый оклик человек пропустил — практика не молчит");
        var n = Notifications()[0];
        n.Title.Should().Be("Алекс: практика всё ещё ждёт", "напоминание — от лица координатора штаба");
        n.Body.Should().Be("Практика остановлена · без ответа 2 ч",
            "заголовок карточки и целые часы без ответа");
        n.SessionId.Should().Be(session.Id);
        (await ((ITeamHistoryStore)_sessions).GetOpenTeamEscalationsAsync(session.Id)).Single(c => c.Id == card.Id)
            .RemindersSent.Should().Be(1, "счётчик напоминаний живёт на карточке");
    }

    [Fact]
    public async Task Напоминание_ДоИстеченияЧаса_Молчит()
    {
        var (session, _, _) = await MakeStabAsync("remind-fresh");
        await PublishAgedCardAsync(session.Id, TeamEscalationKind.Stopped,
            TimeSpan.FromMinutes(30), "Практика остановлена");

        await _sut.CheckAwaitingEscalationsAsync();

        Notifications().Should().BeEmpty("порог первого напоминания — час после публикации");
    }

    [Fact]
    public async Task Напоминание_ВтороеЧерезЧетыреЧасаПервого_ТретьегоНет()
    {
        var (session, _, _) = await MakeStabAsync("remind-second");
        var card = await PublishAgedCardAsync(session.Id, TeamEscalationKind.Stopped,
            TimeSpan.FromHours(2), "Практика остановлена");

        await _sut.CheckAwaitingEscalationsAsync();
        Notifications().Should().ContainSingle();

        // Состариваем первое напоминание на четыре часа: карточка — живой объект аккумулятора
        var open = (await ((ITeamHistoryStore)_sessions).GetOpenTeamEscalationsAsync(session.Id)).Single(c => c.Id == card.Id);
        open.RemindersSent.Should().Be(1);
        open.LastReminderAt = DateTime.UtcNow.AddHours(-4);

        await _sut.CheckAwaitingEscalationsAsync();
        Notifications().Should().HaveCount(2, "второе напоминание — через 4 часа после первого");

        // Лимит исчерпан: даже сутки молчания третьего оклика не дадут
        open.LastReminderAt = DateTime.UtcNow.AddHours(-25);
        await _sut.CheckAwaitingEscalationsAsync();
        Notifications().Should().HaveCount(2, "максимум два напоминания — навязчивость хуже пропущенного сигнала");
        (await ((ITeamHistoryStore)_sessions).GetOpenTeamEscalationsAsync(session.Id)).Single(c => c.Id == card.Id)
            .RemindersSent.Should().Be(2);
    }

    [Fact]
    public async Task Напоминание_ЧеловекВЧате_Молчит()
    {
        var (session, _, _) = await MakeStabAsync("remind-viewer");
        await PublishAgedCardAsync(session.Id, TeamEscalationKind.Stopped,
            TimeSpan.FromHours(2), "Практика остановлена");
        _sessions.AddViewer(session.Id, "conn-1");

        await _sut.CheckAwaitingEscalationsAsync();

        Notifications().Should().BeEmpty("человек и так видит карточку в открытой ленте");
    }

    [Fact]
    public async Task Напоминание_ИнформационнаяКарточка_НеНапоминает()
    {
        var (session, _, _) = await MakeStabAsync("remind-info");
        // Добавочная волна — не остановка: работа идёт, карточка клика не ждёт
        await PublishAgedCardAsync(session.Id, TeamEscalationKind.WaveAdded,
            TimeSpan.FromHours(2), "Новая вводная в работе");

        await _sut.CheckAwaitingEscalationsAsync();

        Notifications().Should().BeEmpty("информационные карточки напоминаний не порождают");
    }

    [Fact]
    public async Task НапоминаниеПослеОтветаНаКарточку_Прекращается()
    {
        var (session, _, _) = await MakeStabAsync("remind-answered");
        var card = await PublishAgedCardAsync(session.Id, TeamEscalationKind.Stopped,
            TimeSpan.FromHours(2), "Практика остановлена");
        // Занимаем штаб: ответ по карточке уходит координатору ходом (очередь, не запуск CLI)
        _sessions.GetById(session.Id)!.Status = SessionStatus.Working;
        (await _sessions.RespondTeamEscalationAsync(session.Id, card.Id, "resume", userId: UserId))
            .Should().BeTrue();

        await _sut.CheckAwaitingEscalationsAsync();

        Notifications().Should().BeEmpty("карточка закрыта решением человека — напоминать не о чем");
    }

    // Счётчик напоминаний живёт на карточке в истории и переживает рестарт: после
    // перезапуска сервера (аккумулятор чата не оживлён, карточка читается с диска) оклик
    // не начинается заново — иначе человек получил бы второе «первое» напоминание.
    [Fact]
    public async Task Напоминание_ПослеРестартаСервера_СчётчикНеНачинаетсяЗаново()
    {
        var (session, _, _) = await MakeStabAsync("remind-restart", resumeSessionId: "csid-remind-restart");
        await PublishAgedCardAsync(session.Id, TeamEscalationKind.Stopped,
            TimeSpan.FromHours(2), "Практика остановлена");

        await _sut.CheckAwaitingEscalationsAsync();
        Notifications().Should().ContainSingle("первое напоминание отправлено до рестарта");

        ClearAccumulator(GetEntry(session.Id));
        await _sut.CheckAwaitingEscalationsAsync();

        Notifications().Should().ContainSingle("после рестарта счётчик прочитан с диска, а не обнулён");
    }

    // --- Приватный штаб: адресат уведомлений — только автор (S2d-4f, дефект e127cef0) ---
    // Владелец проекта не видит чужой приватный чат: эскалация, вопрос интервью и напоминание
    // должны уходить автору (user_{author}), а не владельцу (user_{owner}) — с именем и id
    // того, кто их не увидит. При этом заголовок остаётся от имени координатора: он принадлежит
    // владельцу проекта, и в приватном штабе имя не должно пропадать (S2d-4g). Общий штаб —
    // прежний адресат: тесты ниже.

    private const string PrivateAuthor = "editor-1";

    private async Task<Session> MakePrivateStabAsync(string name)
    {
        var (session, _, _) = await MakeStabAsync(name);
        // Приватность — на живом объекте каталога (тот же приём, что PrivateChatBroadcastLeakTests)
        var live = _sessions.GetById(session.Id)!;
        live.PrivateToUserId = PrivateAuthor;
        return live;
    }

    private List<ClaudeHomeServer.Protocol.NotificationMessage> NotificationsFor(string userId) =>
        _broadcaster.Owner.Where(t => t.OwnerId == userId).Select(t => t.Message)
            .OfType<ClaudeHomeServer.Protocol.NotificationMessage>().ToList();

    [Fact]
    public async Task Эскалация_ПриватныйШтаб_УведомлениеТолькоАвтору()
    {
        var session = await MakePrivateStabAsync("priv-raise");

        await _sut.RaiseEscalationAsync(session, new TeamEscalation
        {
            Kind = TeamEscalationKind.Blocker,
            Title = "Практика остановлена тестом",
            Details = "Тестовая карточка",
            Actions = TeamEscalationActions.For(TeamEscalationKind.Blocker),
        });

        var forAuthor = NotificationsFor(PrivateAuthor);
        forAuthor.Should().ContainSingle("остановка приватного штаба — её автору");
        forAuthor[0].SessionId.Should().Be(session.Id);
        // S2d-4g: адресат — автор, но штаб говорит от лица координатора: его имя принадлежит
        // владельцу проекта и в приватном штабе не должно теряться (резолв по владельцу, не по адресату)
        forAuthor[0].Title.Should().Be("Алекс: практика остановлена",
            "имя координатора резолвится по владельцу проекта, адресат не меняется");
        NotificationsFor(UserId).Should().BeEmpty(
            "владелец проекта не получает ни имя, ни id чужого приватного чата");
    }

    [Fact]
    public async Task ВопросИнтервью_ПриватныйШтаб_УведомлениеТолькоАвтору()
    {
        var session = await MakePrivateStabAsync("priv-question");

        await _sut.OnStabQuestionAsync(session);

        var forAuthor = NotificationsFor(PrivateAuthor);
        forAuthor.Should().ContainSingle("интервью ждёт ответа автора чата");
        forAuthor[0].Title.Should().Be("Алекс ждёт ответов по задаче",
            "S2d-4g: имя координатора резолвится по владельцу проекта, адресат не меняется");
        NotificationsFor(UserId).Should().BeEmpty("владелец проекта не видит приватный штаб");
    }

    [Fact]
    public async Task Напоминание_ПриватныйШтаб_ПовторУведомленияТолькоАвтору()
    {
        var session = await MakePrivateStabAsync("priv-remind");
        await PublishAgedCardAsync(session.Id, TeamEscalationKind.Stopped,
            TimeSpan.FromHours(2), "Практика остановлена");

        await _sut.CheckAwaitingEscalationsAsync();

        var forAuthor = NotificationsFor(PrivateAuthor);
        forAuthor.Should().ContainSingle("первый оклик — автору приватного штаба");
        forAuthor[0].Title.Should().Be("Алекс: практика всё ещё ждёт",
            "S2d-4g: имя координатора резолвится по владельцу проекта, адресат не меняется");
        NotificationsFor(UserId).Should().BeEmpty("напоминание о чужом приватном чате владельцу не идёт");
    }

    // --- Общий штаб: адресат — владелец проекта (S2d-4g, дополнение к S2d-4f) ---
    // Приватность — исключение, а не новое правило: у общего штаба эскалация и вопрос
    // интервью уходят владельцу (user_{owner}), как до S2d-4f. Тесты выше это не покрывали:
    // в них не было проверки, КТО получил уведомление.

    [Fact]
    public async Task Эскалация_ОбщийШтаб_УведомлениеВладельцу()
    {
        var (session, _, _) = await MakeStabAsync("public-raise");

        await _sut.RaiseEscalationAsync(session, new TeamEscalation
        {
            Kind = TeamEscalationKind.Blocker,
            Title = "Практика остановлена тестом",
            Details = "Тестовая карточка",
            Actions = TeamEscalationActions.For(TeamEscalationKind.Blocker),
        });

        var forOwner = NotificationsFor(UserId);
        forOwner.Should().ContainSingle("общий штаб — прежний адресат: владелец проекта");
        forOwner[0].Title.Should().Be("Алекс: практика остановлена", "тот же заголовок, что до S2d-4f");
        NotificationsFor(PrivateAuthor).Should().BeEmpty("чужой автор приватного чата тут ни при чём");
    }

    [Fact]
    public async Task ВопросИнтервью_ОбщийШтаб_УведомлениеВладельцу()
    {
        var (session, _, _) = await MakeStabAsync("public-question");

        await _sut.OnStabQuestionAsync(session);

        var forOwner = NotificationsFor(UserId);
        forOwner.Should().ContainSingle("вопрос интервью общего штаба — владельцу проекта");
        forOwner[0].Title.Should().Be("Алекс ждёт ответов по задаче", "тот же заголовок, что до S2d-4f");
        NotificationsFor(PrivateAuthor).Should().BeEmpty("чужой автор приватного чата тут ни при чём");
    }

    // Пустой PrivateToUserId — «не видит никто» (fail-closed, как SessionAccess.CanSee и
    // ChatNotificationAudience.OwnerOf): ни автору, ни владельцу. Все три точки уведомлений
    // штаба (эскалация, вопрос интервью, напоминание) обязаны пропустить отправку.
    [Fact]
    public async Task Штаб_ПустойPrivateToUserId_УведомленияНикому()
    {
        var (session, _, _) = await MakeStabAsync("empty-private");
        var live = _sessions.GetById(session.Id)!;
        live.PrivateToUserId = "";
        // Стадия «ждёт решения»: иначе напоминание не попробовалось бы и при сломанном
        // гарде тест остался бы зелёным — проверяем все три точки, а не две из них
        // C1c (I5): «ждёт решения» — открытая решающая карточка
        await PublishDecisionCardAsync(session.Id);

        await _sut.RaiseEscalationAsync(session, new TeamEscalation
        {
            Kind = TeamEscalationKind.Blocker,
            Title = "Практика остановлена тестом",
            Details = "Тестовая карточка",
            Actions = TeamEscalationActions.For(TeamEscalationKind.Blocker),
        });
        await _sut.OnStabQuestionAsync(session);
        await PublishAgedCardAsync(session.Id, TeamEscalationKind.Stopped,
            TimeSpan.FromHours(2), "Практика остановлена");
        await _sut.CheckAwaitingEscalationsAsync();

        Notifications().Should().BeEmpty(
            "пустой автор приватного чата — адресата нет никому, все три точки молчат");
    }

    // --- Э5: непрерывный контур — новая вводная разворачивает волну с нуля ---

    [Fact]
    public async Task НоваяВводная_ПослеЗавершённойИтерации_РазворачиваетВолнуСНуля()
    {
        // Старый маршрут (нет поля Approval): добавочный план после новой вводной
        // авто-утверждается и разворачивает волну — прежний контур (S-AP пункт 6).
        var (session, backend, frontend) = await MakeStabAsync("continuous", legacyRoute: true);
        _fx.PlannerAnswer = $$"""
            {"summary":"Экспорт задач в CSV","subtasks":[
              {"title":"Эндпоинт экспорта","goal":"GET /api/tasks/export",
               "executorPersonaId":"{{backend.Id}}","executorRationale":"Серверная часть — его зона",
               "files":["backend/Controllers/TasksController.cs"],"wave":1,"doneCriteria":"отдаёт CSV"},
              {"title":"Кнопка «Экспорт»","goal":"Кнопка в тулбаре",
               "executorPersonaId":"{{frontend.Id}}","executorRationale":"UI — её зона",
               "files":["frontend/src/components/Toolbar.tsx"],"wave":2,"doneCriteria":"файл скачивается"}]}
            """;
        var (plan, _) = await _sessions.CreateTeamPlanAsync(session.Id, "Экспорт задач в CSV", UserId);
        await _sessions.RespondTeamPlanAsync(session.Id, plan!.Id, TeamPlanDecision.Run, userId: UserId);

        // Штаб «занят»: сводка закрытой волны уходит в очередь, а не запускает реальный ход
        // claude, который на CI без claude падает и роняет Checking → AwaitingDecision (см. подробно
        // в MakeRunningStabAsync). Ход штаба тест ниже симулирует вручную (HandleTeamTurnEndAsync).
        _sessions.GetById(session.Id)!.Status = SessionStatus.Working;

        // Итерация отработала: обе волны закрыты исполнителями, координатор подвёл итог
        foreach (var wave in (int[])[1, 2])
        {
            var task = _tasks.GetByProject(session.ProjectId!).Single(t => t.Labels.Contains($"волна {wave}"));
            _tasks.Update(task.Id, new UpdateTaskRequest(Status: TaskItemStatus.Done));
            await _sut.OnTeamTaskDoneAsync(_tasks.GetById(task.Id)!);
        }
        StageOf(session.Id).Should().Be(TeamImplementStage.Checking);
        await _sessions.HandleTeamTurnEndAsync(session.Id, "Итерация завершена: 2 задачи", failed: false);
        // C1c (I5): стадия вычисляется от фактов — закрытие последней волны завело final
        // (C1b1), а ход координатора её не закрывает: итерация в проверке, не Idle.
        StageOf(session.Id).Should().Be(TeamImplementStage.Checking,
            "финальная задача итерации ещё не закрыта — стадия проверки");
        // Финал итерации закрывает исполнитель проверки; без этого следующая вводная
        // стартовала бы поверх незакрытого финала (проекция держит Checking).
        foreach (var fin in _tasks.GetByProject(session.ProjectId!)
                     .Where(t => t.Role == TaskRoles.Final && t.Status != TaskItemStatus.Done))
            _tasks.Update(fin.Id, new UpdateTaskRequest(Status: TaskItemStatus.Done));
        StageOf(session.Id).Should().Be(TeamImplementStage.Idle, "режим не выключился вместе с планом");

        // Человек пишет следующую вводную — режим включать заново не нужно
        _sessions.GetById(session.Id)!.Status = SessionStatus.Working;
        await _sessions.SendMessageAsync(session.Id, "теперь добавь выгрузку в XLSX", []);
        SetTeamTurnFromHuman(GetEntry(session.Id), true);
        _fx.PlannerAnswer = $$"""
            {"summary":"Выгрузка в XLSX","subtasks":[
              {"title":"XLSX-выгрузка","goal":"Формат xlsx в экспорте",
               "executorPersonaId":"{{backend.Id}}","executorRationale":"Серверная часть — его зона",
               "files":["backend/Controllers/TasksController.cs"],"wave":1,"doneCriteria":"файл открывается"}]}
            """;
        await _sessions.HandleTeamTurnEndAsync(session.Id,
            "Беру в работу.\n<team:work>добавить выгрузку в XLSX</team>", failed: false);

        // Волна развернулась сама: задача создана, счёт волн — с нуля
        var added = _tasks.GetByProject(session.ProjectId!).Single(t => t.Title == "XLSX-выгрузка");
        added.PersonaId.Should().Be(backend.Id);
        added.SourceSessionId.Should().Be(session.Id);
        StageOf(session.Id).Should().Be(TeamImplementStage.Wave);
        WaveOf(session.Id).WaveNumber.Should().Be(1);
        WaveOf(session.Id).PlannedWaves.Should().Be(1);

        // Волна новой итерации закрывается штатно: старый ClosedWave её не блокирует
        _tasks.Update(added.Id, new UpdateTaskRequest(Status: TaskItemStatus.Done));
        await _sut.OnTeamTaskDoneAsync(_tasks.GetById(added.Id)!);
        StageOf(session.Id).Should().Be(TeamImplementStage.Checking);
    }

    // --- КР-наблюдаемость, этап 3: перезапуск задачи/волны человеком ---

    // Штаб с опубликованным планом из ДВУХ под-задач одной волны (обе розданы) и заглушенной
    // тишиной: всё молчит дольше StalledMinutes (45 мин при пороге 30), штаб свободен —
    // форма зависшей волны, ради которой в поповере есть кнопка перезапуска.
    private async Task<(Session Session, TaskItem A, TaskItem B)> MakeStalledWaveAsync(string name)
    {
        var (session, backend, frontend) = await MakeStabAsync(name);
        await _sessions.SetTeamImplementAutoAsync(session.Id, true, UserId);
        _fx.PlannerAnswer = $$"""
            {"summary":"Экспорт","subtasks":[
              {"title":"Эндпоинт экспорта","goal":"GET /api/tasks/export",
               "executorPersonaId":"{{backend.Id}}","executorRationale":"Серверная часть — его зона",
               "files":["backend/Controllers/TasksController.cs"],"wave":1,"doneCriteria":"отдаёт CSV"},
              {"title":"Кнопка «Экспорт»","goal":"Кнопка в тулбаре",
               "executorPersonaId":"{{frontend.Id}}","executorRationale":"UI — её зона",
               "files":["frontend/src/components/Toolbar.tsx"],"wave":1,"doneCriteria":"файл скачивается"}]}
            """;
        var (plan, reason) = await _sessions.CreateTeamPlanAsync(session.Id, "Экспорт", UserId);
        reason.Should().BeNull();
        var created = await _sut.StartWaveAsync(_sessions.GetById(session.Id)!, plan!,
            TeamWaveTrigger.UserCommand);
        created.Should().HaveCount(2, "обе под-задачи одной волны розданы разом");

        var aged = DateTime.UtcNow.AddMinutes(-45);
        // C1c (I5): отсечек в сессии нет — стареют сами задачи волны
        foreach (var t in created) _tasks.GetById(t.Id)!.UpdatedAt = aged;
        FreeStab(session.Id);
        return (session, created[0], created[1]);
    }

    // Чат-исполнитель для задачи волны: linked-сессия с отметкой запуска. liveTurn=true —
    // ещё и живой прогон (приём MarkLiveTurn): HasLiveTurnProcess — тот же предикат, которым
    // пульс волны считает идущий ход активностью. busyStatus — статус Starting/Working/
    // Waiting (занятое исполнение, как его видит перевыдача).
    private async Task<Session> AttachExecutorAsync(TaskItem task, Session stab,
        bool liveTurn = false, bool busyStatus = false)
    {
        var child = await _sessions.CreateAsync(stab.ProjectId!, ClaudeMode.Auto,
            taskId: task.Id, taskExecution: true);
        _tasks.MarkClaudeStarted(task.Id, child.Id, DateTime.UtcNow);
        if (liveTurn) MarkLiveTurn(child.Id);
        if (busyStatus) _sessions.GetById(child.Id)!.Status = SessionStatus.Working;
        return _sessions.GetById(child.Id)!;
    }

    [Fact]
    public async Task ПерезапускЗадачи_Проваленная_ПеревыдачаТемЖеПутём()
    {
        var (session, a, _) = await MakeStalledWaveAsync("restart-task-failed");
        var failed = _tasks.MarkClaudeResult(a.Id, "error")!;

        var result = await _sut.RestartWaveTaskAsync(_sessions.GetById(session.Id)!, a.Id);

        result.Outcome.Should().Be("reissued");
        _tasks.GetById(a.Id)!.Description.Should().Contain("Повторная попытка",
            "исполнителю уходит та же дописка причины, что при провале хода");
        failed.ClaudeResult.Should().Be("error");
    }

    [Fact]
    public async Task ПерезапускЗадачи_ЖивойИсполнительСНедавнейАктивностью_ОтказСОбъяснением()
    {
        var (session, a, _) = await MakeStalledWaveAsync("restart-task-live");
        await AttachExecutorAsync(a, session, liveTurn: true);
        // Прогон жив, задача обновилась только что — это работа, а не зависание
        _tasks.GetById(a.Id)!.UpdatedAt = DateTime.UtcNow;

        var act = () => _sut.RestartWaveTaskAsync(_sessions.GetById(session.Id)!, a.Id);

        await act.Should().ThrowAsync<InvalidOperationException>()
            .WithMessage("*мин назад была активность*");
        Team(session.Id).WakeupsUsed.Should().Be(0, "отказ ничего не расходует");
    }

    [Fact]
    public async Task ПерезапускЗадачи_ЖивойНоЗависшийПрогон_ТишинаДольшеПорога_Перевыдаёт()
    {
        var (session, a, _) = await MakeStalledWaveAsync("restart-task-hung");
        // Прогон формально жив, но вся активность задачи — 45 минут назад (гейт пускает)
        var child = await AttachExecutorAsync(a, session, liveTurn: true);
        _tasks.GetById(a.Id)!.UpdatedAt = DateTime.UtcNow.AddMinutes(-45);
        child.UpdatedAt = DateTime.UtcNow.AddMinutes(-45);

        // Сигнал простоя отдаёт тест: в проде статус снимает финализация остановленного
        // прогона — асинхронно, не в момент прерывания. Здесь это делает фейк-интейк с
        // задержкой 250 мс (приём ClearBusyAfter, тот же, что в DropSubtaskAsync-тестах).
        // Мгновенное снятие (вердикт R-W1) делало ожидание ненаблюдаемым:
        // WaitExecutorIdleAsync выходил true с первой проверки, и мутация «убрать await»
        // не краснила ничего. С задержкой перевыдача без ожидания случается раньше
        // простоя — ассерт порядка ниже краснеет; без сигнала тест платил бы полным
        // ExecutorIdleTimeout (10 с).
        var idleAt = new TaskCompletionSource<DateTime>(TaskCreationOptions.RunContinuationsAsynchronously);
        var intake = new FakeTurnIntake { OnInterrupt = ClearBusyAfter(TimeSpan.FromMilliseconds(250), idleAt) };
        _sut.IntakeForTestOverride = intake;

        var result = await _sut.RestartWaveTaskAsync(_sessions.GetById(session.Id)!, a.Id);

        result.Outcome.Should().Be("reissued");
        result.Message.Should().Contain("попытка 2", "повторная попытка той же под-задачи");
        _tasks.GetById(a.Id)!.Description.Should().Contain("не подавало признаков жизни",
            "зависшему исполнителю объясняем причину перезапуска, а не провала");
        // Порядок «остановить → дождаться простоя → перевыдать», тот же инвариант, что у
        // DropSubtaskAsync: перевыдача поверх занятого исполнения упёрлась бы в гейт задачи.
        // Ожидание — событие с потолком, таймаут красный (паттерн Э4).
        intake.InterruptCount(child.Id).Should().Be(1,
            "зависшее исполнение перед перевыдачей останавливается");
        var idleMoment = await idleAt.Task.WaitAsync(TimeSpan.FromSeconds(2));
        // Перевыдача не раньше простоя: UpdatedAt задачи выставляет сама перевыдача
        // (LaunchReissueAsync → Update). Мутация M1 (заменить await WaitExecutorIdleAsync
        // на Task.CompletedTask): перевыдача идёт сразу после прерывания — за 250 мс до
        // простоя, этот ассерт краснеет.
        _tasks.GetById(a.Id)!.UpdatedAt.Should().BeOnOrAfter(idleMoment,
            "перевыдача идёт после простоя исполнения, а не поверх него");
        _logLines.Should().NotContain(l => l.Contains("не встал за"),
            "исполнитель встал штатно — выхода по таймауту здесь быть не должно");
    }

    // Обратный случай к предыдущему тесту: прерывание послано, а занятость так и не
    // снялась (зависший Working без процесса, который не реанимируется). Перезапуск не
    // имеет права висеть вечно: по истечении ExecutorIdleTimeout он идёт дальше и
    // перевыдаёт — но молчать здесь не должен: без записи в логе про то, что «исполнитель
    // не встал», узнать об этом неоткуда (тот же инвариант, что у
    // DropSubtaskAsync_ИсполнительНеВсталЗаТаймаут). Таймаут — поле, а не литерал 10 с:
    // иначе кейс стоил бы десять секунд прогона. Мутация «бросать на false в
    // WaitExecutorIdleAsync» краснит весь тест: до перевыдачи дело не доходит.
    [Fact]
    public async Task ПерезапускЗадачи_ИсполнительНеВсталЗаТаймаут_ПеревыдаётСПредупреждениемВЛоге()
    {
        var (session, a, _) = await MakeStalledWaveAsync("restart-task-notidle");
        var intake = new FakeTurnIntake(); // OnInterrupt пуст — занятость не снимается никогда
        _sut.IntakeForTestOverride = intake;
        _sut.ExecutorIdleTimeout = TimeSpan.FromMilliseconds(100);
        var child = await AttachExecutorAsync(a, session, busyStatus: true);

        var result = await _sut.RestartWaveTaskAsync(_sessions.GetById(session.Id)!, a.Id);

        intake.InterruptCount(child.Id).Should().Be(1,
            "зависшее исполнение перед перевыдачей останавливается");
        _sessions.GetById(child.Id)!.Status.Should().Be(SessionStatus.Working,
            "исполнитель так и не встал — это и есть проверяемый случай");
        result.Outcome.Should().Be("reissued",
            "таймаут ожидания не отменяет перевыдачу: штаб идёт дальше, а не виснет");
        _logLines.Should().Contain(l => l.Contains("не встал за") && l.Contains(a.Id),
            "выход по таймауту обязан оставить след в логе — иначе про несостоявшейся реанимации не узнать");
    }

    // Продуктовые дефолты ожидания простоя исполнителя — те же, что до превращения их в
    // настройки (паттерн Э4): тесты меняют их только в своих кейсах, прод — нет.
    [Fact]
    public void ДефолтыОжиданияПростояИсполнителяПрежние()
    {
        _sut.ExecutorIdleTimeout.Should().Be(TimeSpan.FromSeconds(10),
            "потолок ожидания — 10 с, как был: он страхует настоящий зависший прогон");
        _sut.ExecutorIdlePollInterval.Should().Be(TimeSpan.FromMilliseconds(200),
            "интервал опроса статуса — 200 мс, как был");
    }

    [Fact]
    public async Task ПерезапускЗадачи_Завершённая_Отказ()
    {
        var (session, a, _) = await MakeStalledWaveAsync("restart-task-done");
        _tasks.Update(a.Id, new UpdateTaskRequest(Status: TaskItemStatus.Done));

        var act = () => _sut.RestartWaveTaskAsync(_sessions.GetById(session.Id)!, a.Id);

        await act.Should().ThrowAsync<InvalidOperationException>()
            .WithMessage("*уже завершена*");
    }

    [Fact]
    public async Task ПерезапускЗадачи_ПопыткиИсчерпаны_КарточкаВЛентуеСообщениеЧеловеку()
    {
        var (session, a, _) = await MakeStalledWaveAsync("restart-task-cap");
        var failed = _tasks.MarkClaudeResult(a.Id, "error")!;
        await _sut.OnTaskFailedAsync(failed); // первая перевыдача — попытка 2, дальше потолок

        var result = await _sut.RestartWaveTaskAsync(_sessions.GetById(session.Id)!, a.Id);

        result.Outcome.Should().Be("escalated", "вторая перевыдача той же под-задачи не даётся");
        result.Message.Should().Contain("перевыдача не помогла");
        (await ((ITeamHistoryStore)_sessions).GetOpenTeamEscalationsAsync(session.Id))
            .Should().ContainSingle(c => c.Kind == TeamEscalationKind.TaskFailed);
    }

    [Fact]
    public async Task ПерезапускЗадачи_ПовторныйКликПокаИдёт_Отказ()
    {
        var (session, a, _) = await MakeStalledWaveAsync("restart-task-twice");
        _tasks.MarkClaudeResult(a.Id, "error");
        var key = "task:" + a.Id;
        _sut.TestHoldRestart = new TaskCompletionSource();
        try
        {
            var first = Task.Run(() => _sut.RestartWaveTaskAsync(_sessions.GetById(session.Id)!, a.Id));
            // Детерминированно ждём, что первый вызов захватил гейт (не «маленький sleep»)
            var deadline = DateTime.UtcNow + TimeSpan.FromSeconds(5);
            while (!_sut.RestartInFlight(key) && DateTime.UtcNow < deadline)
                await Task.Delay(10);
            _sut.RestartInFlight(key).Should().BeTrue("первый вызов держит гейт перезапуска");

            Func<Task> secondCall = () => _sut.RestartWaveTaskAsync(_sessions.GetById(session.Id)!, a.Id);
            (await secondCall.Should().ThrowAsync<InvalidOperationException>())
                .WithMessage("*уже перезапускается*");

            _sut.TestHoldRestart.TrySetResult();
            (await first).Outcome.Should().Be("reissued");
        }
        finally
        {
            _sut.TestHoldRestart.TrySetResult();
            _sut.TestHoldRestart = null;
        }
    }

    // Гонка ревью этапа 3: задача закрылась, пока вызов держал гейт перезапуска — окно
    // между входной проверкой статуса и перевыдачей (остановка исполнителя ждёт до 10 с).
    // Готовую задачу не трогаем: ни «Повторная попытка» в описании, ни расход бюджета
    [Fact]
    public async Task ПерезапускЗадачи_ЗакрыласьПокаИдётВызов_ОтказБезРасходаИДописки()
    {
        var (session, a, _) = await MakeStalledWaveAsync("restart-task-race");
        _tasks.MarkClaudeResult(a.Id, "error");
        _sut.TestHoldRestart = new TaskCompletionSource();
        try
        {
            var first = Task.Run(() => _sut.RestartWaveTaskAsync(_sessions.GetById(session.Id)!, a.Id));
            // Гейт перезапуска захвачен — входная проверка статуса уже пройдена
            var deadline = DateTime.UtcNow + TimeSpan.FromSeconds(5);
            while (!_sut.RestartInFlight("task:" + a.Id) && DateTime.UtcNow < deadline)
                await Task.Delay(10);
            _sut.RestartInFlight("task:" + a.Id).Should().BeTrue("вызов внутри окна гонки");

            // Задача закрывается ровно между проверкой и перевыдачей
            _tasks.Update(a.Id, new UpdateTaskRequest(Status: TaskItemStatus.Done));
            _sut.TestHoldRestart.TrySetResult();

            var act = async () => await first;
            await act.Should().ThrowAsync<InvalidOperationException>()
                .WithMessage("*уже завершена*");
            _tasks.GetById(a.Id)!.Description.Should().NotContain("Повторная попытка",
                "описание готовой задачи не трогаем");
        }
        finally
        {
            _sut.TestHoldRestart.TrySetResult();
            _sut.TestHoldRestart = null;
        }
    }

    // NRE ревью этапа 3: задачу удалили за 10-секундное окно ожидания останова —
    // предикат занятости обязан отвечать «не занят», а не ронять перезапуск волны
    [Fact]
    public async Task ЗанятостьИсполнителя_ЗадачуУдалили_ЛожьВместоNRE()
    {
        var (session, a, _) = await MakeStalledWaveAsync("busy-deleted");
        await AttachExecutorAsync(a, session, busyStatus: true);

        _sut.ExecutorBusyById(a.Id).Should().BeTrue("занятый исполнитель виден");

        _tasks.Delete(a.Id);
        _sut.ExecutorBusyById(a.Id).Should().BeFalse(
            "удалённая задача занятым исполнителем не считается");
    }

    [Fact]
    public async Task ПерезапускВолны_ЖиваяВолна_ТребуетПодтверждения()
    {
        var (session, _, _) = await MakeStalledWaveAsync("restart-wave-confirm");
        // Оживим волну: задача только что обновилась, штаб работает — liveness alive
        foreach (var t in _tasks.GetByProject(session.ProjectId!))
            _tasks.GetById(t.Id)!.UpdatedAt = DateTime.UtcNow;

        var result = await _sut.RestartWaveAsync(_sessions.GetById(session.Id)!, confirm: false);

        result.RequiresConfirm.Should().BeTrue("перезапуск живой волны — только с подтверждения");
        result.Message.Should().Contain("выглядит живой");
    }

    [Fact]
    public async Task ПерезапускВолны_ЖивыеИсполнения_ПредупреждаетСписком()
    {
        var (session, a, b) = await MakeStalledWaveAsync("restart-wave-live-tasks");
        await AttachExecutorAsync(a, session, busyStatus: true);

        var result = await _sut.RestartWaveAsync(_sessions.GetById(session.Id)!, confirm: false);

        result.RequiresConfirm.Should().BeTrue("раздавать поверх живого исполнения молча нельзя");
        result.LiveTasks.Should().ContainSingle().Which.Should().Be(a.Title,
            "человек видит, ЧТО именно живо");
        _tasks.GetById(b.Id)!.Description.Should().NotContain("Повторная попытка",
            "без подтверждения ничего не перевыдаётся");
    }

    [Fact]
    public async Task ПерезапускВолны_Подтверждён_ОстанавливаетЗанятоеИПеревыдаётНесделанное()
    {
        var (session, a, b) = await MakeStalledWaveAsync("restart-wave-go");
        // Занятое исполнение без живого прогона (зависший статус): Interrupt реанимирует
        // его в Active — мок-адаптер настоящего прогона в юнит-тестах не изображает
        var child = await AttachExecutorAsync(a, session, busyStatus: true);

        var result = await _sut.RestartWaveAsync(_sessions.GetById(session.Id)!, confirm: true);

        result.RequiresConfirm.Should().BeFalse();
        result.Reissued.Should().Be(2, "обе незакрытые под-задачи перевыданы");
        _sessions.GetById(child.Id)!.Status.Should().NotBe(SessionStatus.Working,
            "занятое исполнение остановлено — иначе два агента правили бы одни файлы");
    }

    [Fact]
    public async Task ПерезапускВолны_ЗависшаяБезЖивых_ИдётБезПодтверждения()
    {
        var (session, a, b) = await MakeStalledWaveAsync("restart-wave-stalled");

        var result = await _sut.RestartWaveAsync(_sessions.GetById(session.Id)!, confirm: false);

        result.RequiresConfirm.Should().BeFalse("тишина дольше порога — подтверждение не нужно");
        result.Reissued.Should().Be(2, "обе незакрытые под-задачи перевыдаются");
        _tasks.GetById(a.Id)!.Description.Should().Contain("Повторная попытка");
        _tasks.GetById(b.Id)!.Description.Should().Contain("Повторная попытка");
    }

    [Fact]
    public async Task ПерезапускВолны_ЗакрытыеНеТрогаем()
    {
        var (session, a, b) = await MakeStalledWaveAsync("restart-wave-done");
        _tasks.Update(a.Id, new UpdateTaskRequest(Status: TaskItemStatus.Done));

        var result = await _sut.RestartWaveAsync(_sessions.GetById(session.Id)!, confirm: true);

        result.Reissued.Should().Be(1, "перевыдаётся только незакрытое");
        var done = _tasks.GetById(a.Id)!;
        done.Status.Should().Be(TaskItemStatus.Done);
        done.Description.Should().NotContain("Повторная попытка",
            "принятая работа неприкосновенна — ни при каких условиях");
        _tasks.GetById(b.Id)!.Description.Should().Contain("Повторная попытка");
    }

    [Fact]
    public async Task ПерезапускВолны_ВсёЗакрыто_ПерезапускатьНечего()
    {
        var (session, a, b) = await MakeStalledWaveAsync("restart-wave-empty");
        _tasks.Update(a.Id, new UpdateTaskRequest(Status: TaskItemStatus.Done));
        _tasks.Update(b.Id, new UpdateTaskRequest(Status: TaskItemStatus.Done));
        // Закрытие последней волны заводит final (C1b1) в фоновой задаче события Done —
        // дожидаемся его явным вызовом, иначе снапшот-гейт перезапуска гоняется с ним.
        await _sut.OnTeamTaskDoneAsync(_tasks.GetById(b.Id)!);

        var result = await _sut.RestartWaveAsync(_sessions.GetById(session.Id)!, confirm: true);

        result.RequiresConfirm.Should().BeFalse();
        result.Reissued.Should().Be(0);
        result.Message.Should().Contain("Незакрытых задач в волне нет");
    }

    [Fact]
    public async Task ПерезапускВолны_ПовторныйВызовПокаИдёт_Отказ()
    {
        var (session, _, _) = await MakeStalledWaveAsync("restart-wave-twice");
        var key = "wave:" + session.Id;
        _sut.TestHoldRestart = new TaskCompletionSource();
        try
        {
            var first = Task.Run(() => _sut.RestartWaveAsync(_sessions.GetById(session.Id)!, confirm: false));
            var deadline = DateTime.UtcNow + TimeSpan.FromSeconds(5);
            while (!_sut.RestartInFlight(key) && DateTime.UtcNow < deadline)
                await Task.Delay(10);
            _sut.RestartInFlight(key).Should().BeTrue();

            var act = () => _sut.RestartWaveAsync(_sessions.GetById(session.Id)!, confirm: true);

            await act.Should().ThrowAsync<InvalidOperationException>()
                .WithMessage("*уже перезапускается*");

            _sut.TestHoldRestart.TrySetResult();
            (await first).Reissued.Should().Be(2);
        }
        finally
        {
            _sut.TestHoldRestart.TrySetResult();
            _sut.TestHoldRestart = null;
        }
    }


    // ─── DropSubtaskAsync (фикс-волна 4 team-blocker-honest, доработка f3965801) ───
    // Кнопка «Снять задачу у исполнителя» на карточке эскалации должна:
    // (а) РЕАЛЬНО остановить ход исполнителя через InterruptTurn (прежняя версия звала
    // только MarkExecutorStopped, и ход CLI исполнителя жил дальше, пока HasLiveDelegatedTask
    // уже ложен — расхождение состояния в общем worktree) и ДОЖДАТЬСЯ простоя: InterruptTurn
    // асинхронен, и без ожидания пометка встаёт мгновенно, штаб идёт дальше, а исполнитель
    // ещё пишет в общее дерево — это и есть исходный дефект;
    // (б) поставить DroppedByHumanAt — маркер для защиты TaskManager.Update от позднего
    // tasks_complete (см. TaskManagerTests).
    //
    // Фейк интейка снимает занятость АСИНХРОННО (как это делает прод: статус уходит на
    // финализации прогона) — иначе ожидание простоя не сторожится ничем: со мгновенным
    // снятием мутация «убрать await WaitExecutorIdleAsync» остаётся зелёной. Мутации:
    // • убрать блок прерывания — падают InterruptCount(Times.Once) в двух тестах;
    // • убрать await WaitExecutorIdleAsync — падает ПрерываетХодИЖдётПростояПередПометкой:
    //   DroppedByHumanAt оказывается РАНЬШЕ момента, когда исполнитель перестал быть занят;
    // • переставить прерывание после Update — падает ПомечаетСнятиеПослеПрерыванияНеРаньше.
    // MakeRunningStabAsync не раздаёт под-задачи (TaskId остаётся null), поэтому задачу
    // создаём вручную — это та же ветка кода, что зовётся из раздачи в RespondTeamPlanAsync.

    // Ручной фейк шва вместо Mock<ITeamTurnIntake>: интерфейс из двух методов, а мок
    // internal-типа требовал бы открыть Castle DynamicProxy ВСЕ internal-типы главной
    // сборки через InternalsVisibleTo (коммит 08d5ba01 отменён в фикс-волне 4).
    private sealed class FakeTurnIntake : ClaudeHomeServer.Services.Team.ITeamTurnIntake
    {
        private readonly List<string> _interrupts = [];
        // Что делает «прерывание» с исполнителем: в проде статус уходит асинхронно,
        // тесты подставляют своё поведение (снять занятость с задержкой либо не снимать).
        public Action<string>? OnInterrupt { get; set; }

        public void InterruptTurn(string sessionId)
        {
            lock (_interrupts) _interrupts.Add(sessionId);
            OnInterrupt?.Invoke(sessionId);
        }

        public Task<bool> SendOrEnqueueAsync(string sessionId, string text,
            string? senderPersonaId = null, bool silent = false,
            bool suppressTasksExecute = false, string? staffNote = null, string? senderUserId = null,
            bool discussionTurn = false) => Task.FromResult(true);

        public int InterruptCount(string? sessionId = null)
        {
            lock (_interrupts)
                return sessionId is null ? _interrupts.Count : _interrupts.Count(s => s == sessionId);
        }
    }

    // Снимать занятость исполнителя не мгновенно, а через delay — как в проде, где статус
    // уходит на финализации прогона. Момент снятия отдаётся через TaskCompletionSource:
    // по нему тест сравнивает, что пометка снятия встала ПОСЛЕ простоя.
    private Action<string> ClearBusyAfter(TimeSpan delay, TaskCompletionSource<DateTime> idleAt) =>
        sid => _ = Task.Run(async () =>
        {
            await Task.Delay(delay);
            // Момент фиксируем ДО снятия статуса: пометка снятия обязана быть не раньше него
            var moment = DateTime.UtcNow;
            if (_sessions.GetById(sid) is { } s) s.Status = SessionStatus.Active;
            idleAt.TrySetResult(moment);
        });

    private TaskItem MakeSubtaskForStab(Session stab, string title = "Под-задача")
    {
        var task = _tasks.Create(stab.ProjectId, UserId,
            new CreateTaskRequest(Title: title, Description: "", Assignee: TaskItemAssignee.Claude));
        // Привязка к штабу — имитирует то, что делает раздача в волне
        _tasks.Update(task.Id, new UpdateTaskRequest());
        return _tasks.GetById(task.Id)!;
    }

    [Fact]
    public async Task DropSubtaskAsync_ПрерываетХодИЖдётПростояПередПометкой()
    {
        var (stab, _) = await MakeRunningStabAsync("drop-subtask-honest");
        var subtask = MakeSubtaskForStab(stab);
        // Фейк интейка: занятость снимается через 250 мс — как в проде, где статус уходит
        // асинхронно на финализации прогона. Мгновенное снятие сделало бы ожидание простоя
        // ненаблюдаемым (M3 фикс-волны 4: без него мутация «убрать await» зелёная).
        var idleAt = new TaskCompletionSource<DateTime>(TaskCreationOptions.RunContinuationsAsynchronously);
        var intake = new FakeTurnIntake { OnInterrupt = ClearBusyAfter(TimeSpan.FromMilliseconds(250), idleAt) };
        _sut.IntakeForTestOverride = intake;
        // Создаём реального исполнителя в Working — IsExecutorBusy читает _dir.Get(sid),
        // а тот возвращает null для несуществующей сессии. Без живой сессии прерывание
        // не зовётся (проверка IsExecutorBusy делает гард «некого прерывать»), и тест
        // ловит это как ложный зелёный — поэтому поднимаем настоящего ребёнка.
        var executor = await AttachExecutorAsync(subtask, stab, liveTurn: false, busyStatus: true);
        // HasLiveDelegatedTasks для TryResolveBlockerByFactAsync — функция из TaskExecutionService
        _sessions.HasLiveDelegatedTasks = id => _tasks.GetById(id) is { } t
            && t.SourceSessionId == stab.Id
            && t.LinkedSessionId is not null
            && t.Status != TaskItemStatus.Done
            && t.ExecutorStoppedAt is null
            && !t.CompletionDelivered;

        await _sut.DropSubtaskAsync(subtask.Id, "Снято решением человека по карточке остановки (drop).");

        // Прерывание реально вызвано (мутация: убрать блок InterruptTurn — счётчик 0)
        intake.InterruptCount(executor.Id).Should().Be(1,
            "DropSubtaskAsync обязан вызвать InterruptTurn у живого исполнителя — иначе диалог «отбой» врёт");
        var idleMoment = await idleAt.Task;
        _sessions.GetById(executor.Id)!.Status.Should().Be(SessionStatus.Active,
            "к возврату из DropSubtaskAsync исполнитель уже не занят");
        var after = _tasks.GetById(subtask.Id)!;
        after.Status.Should().Be(TaskItemStatus.Done, "штаб ставит Done через Update");
        after.Outcome.Should().Be(DefectOutcome.ClosedWithoutCheck,
            "деградация дефекта при снятии — без отдельной проверки");
        after.DroppedByHumanAt.Should().NotBeNull(
            "пометка снятия — обязательна для защиты от позднего tasks_complete");
        // ГЛАВНОЕ: пометка встала ПОСЛЕ того, как исполнитель перестал числиться занятым.
        // Мутация M3 (убрать await WaitExecutorIdleAsync) даёт пометку на 250 мс раньше
        // этого момента — ассерт краснеет.
        after.DroppedByHumanAt!.Value.Should().BeOnOrAfter(idleMoment,
            "снятие ждёт простоя исполнителя: без ожидания штаб идёт дальше, пока ход ещё правит общее дерево");
        after.ExecutorStoppedAt.Should().NotBeNull(
            "пометка «исполнитель встал» ставится ПОСЛЕ прерывания и ожидания простоя");
        after.ExecutorStopReason.Should().Contain("drop",
            "причина должна объяснять, кто снял и почему — иначе карточка задачи теряет смысл");
        _logLines.Should().NotContain(l => l.Contains("не встал за"),
            "исполнитель встал штатно — предупреждению о таймауте взяться неоткуда");
    }

    [Fact]
    public async Task DropSubtaskAsync_БезАктивногоИсполнителяНеЗовётПрерывание()
    {
        // Граница: задача создана, исполнитель не запускался. IsExecutorBusy==false,
        // InterruptTurn НЕ вызывается — помечать некого, а MarkExecutorStopped всё равно
        // поставит пометку (IsTerminal(reason)=true). Карточка задачи тогда говорит «штаб снял»
        // независимо от того, был ли запущен ход.
        var (stab, _) = await MakeRunningStabAsync("drop-subtask-noexec");
        var subtask = MakeSubtaskForStab(stab);
        var intake = new FakeTurnIntake();
        _sut.IntakeForTestOverride = intake;
        _sessions.HasLiveDelegatedTasks = _ => false;

        await _sut.DropSubtaskAsync(subtask.Id, "Снято решением человека.");

        intake.InterruptCount().Should().Be(0, "некому прерывать — InterruptTurn не должен вызываться");
        var after = _tasks.GetById(subtask.Id)!;
        after.Status.Should().Be(TaskItemStatus.Done);
        after.DroppedByHumanAt.Should().NotBeNull();
        after.ExecutorStopReason.Should().Contain("drop");
    }

    [Fact]
    public async Task DropSubtaskAsync_ПомечаетСнятиеПослеПрерыванияНеРаньше()
    {
        // Порядок «прервать → дождаться → пометить»: к моменту вызова InterruptTurn
        // DroppedByHumanAt ещё не стоит (иначе порядок сломан — пометка появилась бы
        // «раньше времени»). Счётчик прерываний тут обязателен: без него тест вакуумно
        // зелёный — при полном отсутствии прерывания droppedAtInterrupt просто некому
        // выставить, и false проходит (находка повторного ревью).
        var (stab, _) = await MakeRunningStabAsync("drop-subtask-order");
        var subtask = MakeSubtaskForStab(stab);
        bool droppedAtInterrupt = false;
        var idleAt = new TaskCompletionSource<DateTime>(TaskCreationOptions.RunContinuationsAsynchronously);
        var clearBusy = ClearBusyAfter(TimeSpan.FromMilliseconds(50), idleAt);
        var intake = new FakeTurnIntake
        {
            OnInterrupt = sid =>
            {
                droppedAtInterrupt = _tasks.GetById(subtask.Id)?.DroppedByHumanAt is not null;
                clearBusy(sid);
            },
        };
        _sut.IntakeForTestOverride = intake;
        var executor = await AttachExecutorAsync(subtask, stab, liveTurn: false, busyStatus: true);
        _sessions.HasLiveDelegatedTasks = _ => true;

        await _sut.DropSubtaskAsync(subtask.Id, "Снято.");

        intake.InterruptCount(executor.Id).Should().Be(1,
            "прерывание обязано быть вызвано ровно один раз — иначе проверка порядка ничего не значит");
        droppedAtInterrupt.Should().BeFalse(
            "к моменту прерывания пометка DroppedByHumanAt ещё не стоит — иначе порядок сломан");
        _tasks.GetById(subtask.Id)!.DroppedByHumanAt.Should().NotBeNull(
            "после возврата из DropSubtaskAsync пометка на месте");
    }

    [Fact]
    public async Task DropSubtaskAsync_ИсполнительНеВсталЗаТаймаут_ИдётДальшеИПишетПредупреждение()
    {
        // Обратный случай: прерывание послано, а статус так и не ушёл (процесс завис, стоп
        // не долетел). Штаб не имеет права висеть вечно — по истечении ExecutorIdleTimeout
        // идёт дальше и ставит пометки. Но молчать здесь нельзя: это ровно тот случай, когда
        // «исполнитель получит отбой» снова становится неправдой, и без записи в лог узнать
        // об этом неоткуда (находка повторного ревью). Таймаут — поле, а не литерал 10 с:
        // иначе кейс стоил бы десять секунд прогона.
        var (stab, _) = await MakeRunningStabAsync("drop-subtask-timeout");
        var subtask = MakeSubtaskForStab(stab);
        var intake = new FakeTurnIntake(); // OnInterrupt пуст — занятость не снимается никогда
        _sut.IntakeForTestOverride = intake;
        _sut.ExecutorIdleTimeout = TimeSpan.FromMilliseconds(100);
        var executor = await AttachExecutorAsync(subtask, stab, liveTurn: false, busyStatus: true);
        _sessions.HasLiveDelegatedTasks = _ => true;

        await _sut.DropSubtaskAsync(subtask.Id, "Снято.");

        intake.InterruptCount(executor.Id).Should().Be(1, "прерывание послано");
        _sessions.GetById(executor.Id)!.Status.Should().Be(SessionStatus.Working,
            "исполнитель так и не встал — это и есть проверяемый случай");
        var after = _tasks.GetById(subtask.Id)!;
        after.DroppedByHumanAt.Should().NotBeNull("штаб не висит вечно — по таймауту идёт дальше");
        after.Status.Should().Be(TaskItemStatus.Done);
        _logLines.Should().Contain(l => l.Contains("не встал за") && l.Contains(subtask.Id),
            "выход по таймауту обязан оставить след в логе — иначе про несостоявшийся отбой не узнать");
    }

    // --- P1-2 (F2+F3): артефакт согласованной версии плана и владение plan-задачей ---

    // Артефакты плана версии (role=plan с маркером в описании) — один на версию
    private List<TaskItem> PlanArtifacts(string projectId) =>
        _tasks.GetByProject(projectId)
            .Where(t => t.Role == TaskRoles.Plan
                && t.Description!.Contains(TaskManager.StaffPlanMarkerPrefix, StringComparison.Ordinal))
            .ToList();

    // T3: два вызова одной версии → одна plan-задача Done, PlanSteps совпадают со StepRef
    // step-задач, артефакт создан до них. Второй вызов раздаёт волну 2 — поиск маркера обязан
    // не дать второго артефакта (мутация «убрать поиск маркера» → красный).
    [Fact]
    public async Task Волна_ДваВызоваОднойВерсии_ОднаPlanЗадача()
    {
        var (session, backend, frontend) = await MakeStabAsync("plan-once");
        var plan = MakePlan(backend, frontend);

        var first = await _sut.StartWaveAsync(session, plan, TeamWaveTrigger.UserCommand);
        first.Should().HaveCount(1, "волна 1 — серверная под-задача");
        _tasks.Update(first[0].Id, new UpdateTaskRequest(Status: TaskItemStatus.Done));

        // Второй вызов той же версии: раздаётся волна 2, артефакт не дублируется
        var second = await _sut.StartWaveAsync(session, plan, TeamWaveTrigger.UserCommand);
        second.Should().HaveCount(1, "волна 2 — фронтовая под-задача");

        var artifacts = PlanArtifacts(session.ProjectId!);
        artifacts.Should().ContainSingle("один артефакт на версию");
        var artifact = artifacts[0];
        artifact.Status.Should().Be(TaskItemStatus.Done);
        artifact.FeatureId.Should().Be(Team(session.Id).FeatureId);
        artifact.Description.Should().Contain($"<!-- ccs-team-plan:{plan.Id}:v{plan.Version} -->",
            "маркер — ключ идемпотентности в сторе задач");
        // PlanSteps — из ВСЕХ под-задач версии; StepRef совпадают со StepRef step-задач
        artifact.PlanSteps!.Select(s => s.StepRef).Should().Equal(plan.Subtasks.Select(s => s.Id));
        artifact.PlanSteps!.Select(s => s.StepRef).Should().Contain([first[0].StepRef!, second[0].StepRef!]);
        // Артефакт создан ДО step-задач (порядок контракта: план → шаги). Порядок — по
        // монотонному TaskItem.Order: его выдаёт TaskManager.Create (NextOrder = max+1000,
        // TaskManager.cs:1481), он отражает порядок записи в стор — сравнение реальных
        // часов (CreatedAt) здесь недетерминировано (ревью fbc2123e, P1-2 п.1).
        artifact.Order.Should().BeLessThan(first[0].Order);
        artifact.Order.Should().BeLessThan(second[0].Order);
    }

    // Обязательный тест гонки: два параллельных вызова одной версии → ровно одна plan-задача
    // и ровно N step-задач. Ключ защиты — сессия (_waveLocks) и маркер в сторе, НЕ экземпляр
    // объекта плана. Мутация «убрать поиск маркера» → красный: вторая раздача создаёт второй
    // артефакт (волна 2 раздаётся под тем же семафором, но маркер в сторе — вторая линия).
    [Fact]
    public async Task Волна_ДвеПараллельныеРаздачи_ОднаPlanЗадача()
    {
        var (session, backend, frontend) = await MakeStabAsync("plan-race");
        var plan = MakePlan(backend, frontend);
        var first = await _sut.StartWaveAsync(session, plan, TeamWaveTrigger.UserCommand);
        first.Should().HaveCount(1);
        _tasks.Update(first[0].Id, new UpdateTaskRequest(Status: TaskItemStatus.Done));

        // Два параллельных вызова одной версии (волна 2). Task.Run — каждый на потоке пула
        // (приём StartWave_ПараллельныеРаздачиОднойВолны_НеПлодятДублейИСчитаютЧестно).
        var results = await Task.WhenAll(
            Task.Run(() => _sut.StartWaveAsync(session, plan, TeamWaveTrigger.UserCommand)),
            Task.Run(() => _sut.StartWaveAsync(session, plan, TeamWaveTrigger.UserCommand)));

        var all = results.SelectMany(r => r).ToList();
        all.Should().HaveCount(1, "волна 2 раздаётся один раз");
        all[0].StepRef.Should().Be(plan.Subtasks[1].Id);

        var artifacts = PlanArtifacts(session.ProjectId!);
        artifacts.Should().ContainSingle("один артефакт на версию: маркер в сторе, не экземпляр плана");
        artifacts[0].Status.Should().Be(TaskItemStatus.Done);
        artifacts[0].PlanSteps!.Select(s => s.StepRef).Should().Equal(plan.Subtasks.Select(s => s.Id));
        // Порядок «артефакт раньше step-задач» — по монотонному Order записи в стор
        // (TaskManager.Create), не по реальным часам (ревью fbc2123e, P1-2 п.1)
        artifacts[0].Order.Should().BeLessThan(all[0].Order);
    }

    // Устаревший ответ: версия и id артефакта берутся из ПЕРЕЧИТАННОГО канонического плана
    // (GetTeamPlanAsync в начале StartWaveCoreAsync), а не из аргумента вызова — артефакт
    // чужой версии не создаётся. Аргумент — снимок того же плана (тот же Id) ДРУГОЙ версии;
    // каноническая карточка в истории — версии 1. Мутация «брать версию из аргумента» →
    // красный: артефакт получит маркер чужой версии.
    [Fact]
    public async Task Волна_УстаревшийАргументПлана_АртефактКаноническойВерсии()
    {
        var (session, backend, frontend) = await MakeStabAsync("plan-stale-arg");
        // Канонический план в истории: Id X, Version=1 (так его сохранил бы первый запуск)
        var canonical = MakePlan(backend, frontend);
        await ((ITeamHistoryStore)_sessions).SavePlanCardAsync(session.Id,
            new PlanCardWriteRequest(canonical, Resolved: false, Approved: null, SupersededBy: null));
        // Аргумент вызова — снимок того же плана (тот же Id) ДРУГОЙ версии
        var staleArg = new TeamImplementPlan
        {
            Id = canonical.Id,
            Request = canonical.Request,
            Summary = canonical.Summary,
            Approved = true,
            Version = 2,
            Subtasks = canonical.Subtasks,
        };

        var created = await _sut.StartWaveAsync(session, staleArg, TeamWaveTrigger.UserCommand);
        created.Should().HaveCount(1, "волна раздаётся по каноническому плану");

        var artifacts = PlanArtifacts(session.ProjectId!);
        artifacts.Should().ContainSingle();
        artifacts[0].Description.Should().Contain($":v{canonical.Version} -->",
            "версия артефакта — из перечитанного канонического плана");
        artifacts[0].Description.Should().NotContain($":v{staleArg.Version} -->",
            "артефакт чужой версии (из аргумента) не создаётся");
    }

    // T4: новая версия → артефакт старой снят withdrawn с пометкой «заменено {id}», активный
    // один. Под-задачи v2 НОВЫЕ (ключи не пересекаются с v1): иначе TaskManager снял бы старый
    // артефакт сам через InsertWithPlanReplacement, и тест не проверял бы наше снятие
    // (мутация «не снимать прошлую версию» → красный).
    [Fact]
    public async Task Волна_НоваяВерсия_АртефактСтаройСнят()
    {
        var (session, backend, frontend) = await MakeStabAsync("plan-v2");
        var planV1 = MakePlan(backend, frontend);
        var first = await _sut.StartWaveAsync(session, planV1, TeamWaveTrigger.UserCommand);
        first.Should().HaveCount(1);
        var artifactV1 = PlanArtifacts(session.ProjectId!).Should().ContainSingle().Subject;

        // v2: новый план (новый Id, Version=2), под-задачи новые
        var planV2 = MakePlan(backend, frontend);
        planV2.Version = 2;
        var second = await _sut.StartWaveAsync(session, planV2, TeamWaveTrigger.UserCommand);
        second.Should().HaveCount(1, "волна 1 версии v2 раздаётся");

        var artifactV2 = PlanArtifacts(session.ProjectId!).Single(t =>
            t.Description!.Contains($":v{planV2.Version} -->", StringComparison.Ordinal));
        var old = _tasks.GetById(artifactV1.Id)!;
        old.Verification.Should().NotBeNull("артефакт старой версии снят");
        old.Verification!.Verdict.Should().Be(TaskVerdicts.Withdrawn, "вердикт снятой версии — withdrawn");
        old.Verification.Notes.Should().Contain(artifactV2.Id, "пометка «заменено {id}»");
        artifactV2.Verification.Should().BeNull("активный план один — v2");
    }

    // P2-3 (адаптация хвоста ревью P1-2, fbc2123e п.2): рассылка артефакта новой версии падает.
    // P2-3 перенесла создание и снятие прошлых в TaskManager.RecordStaffPlan — они атомарны под
    // замком задач, окна «v2 записан, v1 не снят» больше нет: сбой случается ПОСЛЕ записи
    // артефакта и снятия v1. Повтор идемпотентен: RecordStaffPlan находит v2 по маркеру,
    // снятие уже доведено (повторный вердикт тот же), волна раздаётся как обычно. Мутация
    // «не снимать прошлую версию» → красный: v1 останется активным.
    [Fact]
    public async Task Волна_СбойРассылкиПослеЗаписиВерсии_СостояниеАтомарно_ПовторИдемпотентен()
    {
        var (session, backend, frontend) = await MakeStabAsync("plan-retry-after-fail");
        var planV1 = MakePlan(backend, frontend);
        var first = await _sut.StartWaveAsync(session, planV1, TeamWaveTrigger.UserCommand);
        first.Should().HaveCount(1);
        var artifactV1 = PlanArtifacts(session.ProjectId!).Should().ContainSingle().Subject;

        // Вброс сбоя: второй экземпляр службы с тем же стором и вещателем, который один раз
        // бросает исключение. Первая рассылка после взвода — «created» артефакта v2:
        // RecordStaffPlan уже атомарно записал v2 и снял v1.
        var failing = new FailingBroadcaster(_broadcaster) { FailNext = true };
        var failingSut = new TeamWaveService(_sessions, _tasks, _projects, failing,
            NullLogger<TeamWaveService>.Instance, _personas);
        var planV2 = MakePlan(backend, frontend);
        planV2.Version = 2;
        var failed = await failingSut.StartWaveAsync(session, planV2, TeamWaveTrigger.UserCommand);
        failed.Should().BeEmpty("сбой рассылки — волна не раздаётся, исключение наружу не уходит");

        var artifactV2 = PlanArtifacts(session.ProjectId!).Single(t =>
            t.Description!.Contains($":v{planV2.Version} -->", StringComparison.Ordinal));
        // Атомарность: снятие v1 состоялось ДО сбоя рассылки — полузаписанного состояния
        // с двумя активными артефактами фичи не остаётся.
        var old = _tasks.GetById(artifactV1.Id)!;
        old.Verification.Should().NotBeNull("снятие атомарно с созданием — сбой рассылки его не отменяет");
        old.Verification!.Verdict.Should().Be(TaskVerdicts.Withdrawn, "вердикт снятой версии — withdrawn");
        old.Verification.Notes.Should().Contain(artifactV2.Id, "пометка «заменено {id}»");
        var stepBefore = _tasks.GetById(first[0].Id)!;

        // Повтор: RecordStaffPlan находит v2 по маркеру — дублей нет, снятие уже доведено
        // (идемпотентно), волна раздаётся как обычно.
        await _sut.StartWaveAsync(session, planV2, TeamWaveTrigger.UserCommand);

        PlanArtifacts(session.ProjectId!).Should().HaveCount(2, "дублей нет: по одному на версию");
        PlanArtifacts(session.ProjectId!)
            .Count(t => t.Verification?.Verdict != TaskVerdicts.Withdrawn)
            .Should().Be(1, "активный артефакт ровно один — v2");
        var oldAfter = _tasks.GetById(artifactV1.Id)!;
        oldAfter.Verification!.Verdict.Should().Be(TaskVerdicts.Withdrawn);
        oldAfter.Verification.Notes.Should().Contain(artifactV2.Id, "повтор не меняет пометку");
        var stepAfter = _tasks.GetById(first[0].Id)!;
        stepAfter.Status.Should().Be(stepBefore.Status, "чужие задачи повтором не тронуты");
        stepAfter.Verification.Should().BeNull("чужие задачи повтором не тронуты");
    }

    // T5: чужая plan-задача (координатора, без маркера) InProgress на старте волны остаётся
    // InProgress — волна владеет только своим артефактом. Мутация «закрывать любую plan-задачу
    // фичи» (прежний блок) → красный.
    [Fact]
    public async Task Волна_ЧужаяPlanЗадача_НеТронута()
    {
        var (session, backend, frontend) = await MakeStabAsync("plan-foreign");
        var epic = _tasks.Create(session.ProjectId!, UserId, new CreateTaskRequest(
            Title: "Фича штаба", Role: TaskRoles.Feature, SourceSessionId: session.Id,
            CreatedByHuman: false));
        ((ITeamRunState)_sessions).WithTeamState(session.Id, t => { t.FeatureId = epic.Id; return true; });
        var foreign = _tasks.Create(session.ProjectId!, UserId, new CreateTaskRequest(
            Title: "План координатора", Role: TaskRoles.Plan, FeatureId: epic.Id,
            Status: TaskItemStatus.InProgress, CreatedByHuman: false));
        var plan = MakePlan(backend, frontend);

        var created = await _sut.StartWaveAsync(session, plan, TeamWaveTrigger.UserCommand);
        created.Should().HaveCount(1, "волна раздаётся как обычно");

        _tasks.GetById(foreign.Id)!.Status.Should().Be(TaskItemStatus.InProgress,
            "чужая plan-задача не трогается волной (P1-2 п.3)");
        PlanArtifacts(session.ProjectId!).Should().ContainSingle("свой артефакт создан рядом");
    }

    // T6: после волны WorkflowGraph.States этапа plan = done; стадия штаба = Wave (не
    // Planning); повторный расчёт новый план не публикует (вторая раздача — тот же артефакт).
    [Fact]
    public async Task Волна_ЭтапPlanDone_СтадияНеPlanning()
    {
        var (session, backend, frontend) = await MakeStabAsync("plan-stage-done");
        var epicId = Team(session.Id).FeatureId!;
        var plan = MakePlan(backend, frontend);
        var first = await _sut.StartWaveAsync(session, plan, TeamWaveTrigger.UserCommand);
        first.Should().HaveCount(1);

        // Этап plan = done: артефакт Done и несёт слот этапа из подтверждённого маршрута
        var epic = _tasks.GetById(epicId)!;
        epic.Workflow.Should().NotBeNull();
        var featureTasks = _tasks.GetByProject(session.ProjectId!).Where(t => t.FeatureId == epicId).ToList();
        var states = WorkflowGraph.States(epic.Workflow!.Stages, featureTasks);
        states["plan"].Should().Be(WorkflowGraph.StageStates.Done);

        // Стадия штаба = Wave: открытая step-задача (правило 5 проекции); артефакт Done —
        // правило 3 (plan-задача InProgress → Planning) не срабатывает
        StageOf(session.Id).Should().Be(TeamImplementStage.Wave, "стадия Wave, не Planning");

        // Повторный расчёт новый план не публикует: после закрытия волны 1 вторая раздача
        // (волна 2) не создаёт новый артефакт — один на версию
        _tasks.Update(first[0].Id, new UpdateTaskRequest(Status: TaskItemStatus.Done));
        var second = await _sut.StartWaveAsync(session, plan, TeamWaveTrigger.UserCommand);
        second.Should().HaveCount(1);
        PlanArtifacts(session.ProjectId!).Should().ContainSingle("повторный расчёт не публикует новый план");
    }

    // T7: легаси-штаб (FeatureId=null) — прежние задачи, без артефакта. Wire-снимки —
    // WireTokenSnapshotTests (не меняются; прогон всего проекта — критерий c5).
    [Fact]
    public async Task ЛегасиШтабИОбычныйЧат_БезИзменений()
    {
        var (session, backend, frontend) = await MakeStabAsync("plan-legacy", onFeature: false);
        var plan = MakePlan(backend, frontend);

        var created = await _sut.StartWaveAsync(session, plan, TeamWaveTrigger.UserCommand);

        created.Should().HaveCount(1, "легаси-штаб раздаёт волну как прежде");
        created[0].Role.Should().BeNull("легаси: роль не ставится");
        created[0].FeatureId.Should().BeNull();
        // Артефакта нет: FeatureId null — плановый блок пропускается целиком
        _tasks.GetByProject(session.ProjectId!).Should().HaveCount(1, "без артефакта плана у легаси-штаба");
        _tasks.GetByProject(session.ProjectId!).Should().OnlyContain(t => t.Role != TaskRoles.Plan);
    }

    // Вещатель с вбросом сбоя (P1-2 ревью, п.2): делегирует вещателю класса, но один раз
    // (когда взведён FailNext) бросает исключение — сбой рассылки после записи артефакта
    // новой версии. Бросок ДО делегирования: сообщение теряется, как при реальном сбое.
    private sealed class FailingBroadcaster(ISessionBroadcaster inner) : ISessionBroadcaster
    {
        public bool FailNext;

        private void MaybeFail()
        {
            if (!FailNext) return;
            FailNext = false;
            throw new InvalidOperationException("сбой рассылки (вброс теста)");
        }

        public Task ToSession(string sessionId, ServerMessage message)
        { MaybeFail(); return inner.ToSession(sessionId, message); }

        public Task ToSessionExcept(string sessionId, string exceptConnectionId, ServerMessage message)
        { MaybeFail(); return inner.ToSessionExcept(sessionId, exceptConnectionId, message); }

        public Task ToOwner(string ownerId, ServerMessage message)
        { MaybeFail(); return inner.ToOwner(ownerId, message); }

        public Task ToProject(string projectId, ServerMessage message)
        { MaybeFail(); return inner.ToProject(projectId, message); }

        public Task ToPreviewLog(string projectId, string serviceId, ServerMessage message)
        { MaybeFail(); return inner.ToPreviewLog(projectId, serviceId, message); }
    }

    // Логгер-копилка: собирает форматированные строки лога службы (нужен тесту таймаута
    // ожидания простоя — предупреждение обязано быть записано)
    private sealed class CollectingLogger<T>(List<string> sink) : ILogger<T>
    {
        public IDisposable? BeginScope<TState>(TState state) where TState : notnull => null;
        public bool IsEnabled(LogLevel logLevel) => true;

        public void Log<TState>(LogLevel logLevel, EventId eventId, TState state, Exception? exception,
            Func<TState, Exception?, string> formatter)
        {
            lock (sink) sink.Add(formatter(state, exception));
        }
    }

    // Планировщик-заглушка: отдаёт заранее заданный JSON-план вместо вызова модели
    private sealed class StubPlanner(Func<string> answer) : ClaudeHomeServer.Services.Llm.ICheapTextRunner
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

        public Task<ClaudeHomeServer.Services.Llm.OneShotResult> RunDetailedAsync(string actionKey,
            string prompt, string? fallbackModel = null, string? ownerId = null, TimeSpan? timeout = null,
            int? maxTokens = null, object? jsonFormat = null, CancellationToken ct = default) =>
            throw new NotSupportedException();
    }
}
