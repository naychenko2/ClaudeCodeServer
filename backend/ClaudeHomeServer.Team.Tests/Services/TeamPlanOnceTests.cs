using Microsoft.Extensions.DependencyInjection;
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
using System.Text.Json;
using System.Text.Json.Serialization;
using System.Threading;

namespace ClaudeHomeServer.Tests.Services;

// P1-1 (дефект 5b72a084 — дубль планирования штаба): ОДИН вход в планирование на чат.
//
// Три гарда продукта + один захват:
// T1  — маркер работы при planningInFlight=true: стадия вычисляемая Planning (правило 3
//       проекции), StartTeamWorkAsync больше не принимает Planning — планировщик 0;
// T1b — то же через plan-задачу InProgress (второй источник стадии Planning);
// T1c — правка плана кнопкой живёт только в Confirming: в Planning — null и ничего не
//       записано (версия, Replanning, история), в Confirming — проходит;
// T1d — промпт координатора запрещает plan-задачу (во всех стадиях);
// гонка — два входа StartTeamWorkAsync: первый висит на gated-рассылке ДО
//       RunTeamPlanningAsync (окно между чтением стадии и SetPlanningInFlight), второй
//       входит в это окно — отклоняется захватом (ITeamRunState.TryClaimTeamPlanning),
//       планировщик и карточка плана — по одному на чат;
// T7-часть — легаси-штаб (FeatureId=null) и обычный чат: прежнее поведение;
// захват снимается в finally при любом исходе — и после отказа, и после успеха.
//
// Фикстура своя и минимальная (образец — TeamBlockerResolveTests): настоящий
// SessionManager со всеми швами, планировщик — CountingPlanner (счётчик вызовов),
// рассылка — GatedSessionBroadcaster (прозрачна, пока гейт не взведён).
public class TeamPlanOnceTests : IDisposable
{
    private readonly string _dir;
    private readonly TaskManager _tasks;
    private readonly ProjectManager _projects;
    private readonly PersonaManager _personas;
    private readonly SessionManager _sessions;
    private readonly CountingPlanner _planner;
    private readonly TestSessionBroadcaster _broadcaster = new();
    private readonly GatedSessionBroadcaster _gated;

    private const string UserId = "user-1";
    private const string Username = "tester";

    // Валидный ответ планировщика: исполнитель не указан — ParsePlan подставит первого
    // кандидата (страховка Э2), карточка публикуется.
    private const string PlanAnswer = """
        {"summary":"Тестовый план","subtasks":[
          {"title":"Шаг","goal":"Цель шага","doneCriteria":"тесты зелёные"}]}
        """;

    public TeamPlanOnceTests()
    {
        _gated = new(_broadcaster);
        _dir = Path.Combine(Path.GetTempPath(), "team_plan_once_" + Guid.NewGuid().ToString("N"));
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
        _planner = new CountingPlanner();
        _sessions = CreateSessionManager(config, userStore, appSettings);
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
        var planning = new TeamPlanningService(_personas, _planner);
        // Реестр задач подключён: стадия штаба — проекция от задач чата (правило 3:
        // plan-задача InProgress → Planning), без реестра проекция видела бы пустой снимок.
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
            s.AddSingleton<global::ClaudeHomeServer.Services.Composition.ISessionBroadcaster>(_gated);
        }).Manager;
    }

    // Чат-штаб с включённым режимом и командой из двух персон (образец —
    // TeamWaveServiceTests.MakeStabAsync). onFeature — эпик-фича и FeatureId на состоянии
    // (штаб-фича: стадия вычисляется проекцией; легаси-штаб без фичи — всегда Idle).
    // withTeam=false — обычный чат без режима (T7-часть).
    private async Task<(Session Session, Persona Backend)> MakeStabAsync(string name,
        bool onFeature = true, bool withTeam = true)
    {
        var dir = Path.Combine(_dir, name);
        Directory.CreateDirectory(dir);
        var project = _projects.Create(name, dir, UserId, Username);

        var coordinator = _personas.Create(UserId, "Алекс", "Тимлид",
            null, null, null, null, PersonaScope.Project, project.Id, null, null, memoryEnabled: false);
        var backend = _personas.Create(UserId, "Денис", "Backend-разработчик",
            null, null, null, null, PersonaScope.Project, project.Id, null, null, memoryEnabled: false);

        var session = await _sessions.CreateAsync(project.Id, ClaudeMode.Auto,
            personaId: coordinator.Id);
        if (withTeam)
        {
            await _sessions.SetTeamImplementAsync(session.Id, enabled: true,
                coordinatorPersonaId: coordinator.Id, userId: UserId);
            // Свежий режим стартует в фазе Interview — сбрасываем: тестам нужен чистый
            // вход в планирование по вводной (стадия вычисляется из фактов, не хранится).
            ((ITeamRunState)_sessions).WithTeamState(session.Id, t =>
            {
                t.Phase = TeamImplementPhase.None;
                return true;
            });
            if (onFeature)
            {
                var epic = _tasks.Create(null, UserId, new CreateTaskRequest(
                    Title: "Фича штаба " + name, Role: TaskRoles.Feature, SourceSessionId: session.Id,
                    CreatedByHuman: false));
                ((ITeamRunState)_sessions).WithTeamState(session.Id, t => { t.FeatureId = epic.Id; return true; });
            }
        }
        return (_sessions.GetById(session.Id)!, backend);
    }

    // Стадия штаба — через единый читатель (та же проекция, что видит боевой код).
    private TeamImplementStage StageOf(string sessionId) =>
        TeamStageReader.Read(sessionId, _sessions.GetById(sessionId)!.TeamImplement!,
            (ITeamHistoryStore)_sessions, (ITeamRunState)_sessions, _tasks, null);

    private SessionTeamImplement Team(string sessionId) =>
        _sessions.GetById(sessionId)!.TeamImplement!;

    // Снимок рассылки в группу чата по типу сообщения.
    private List<T> Sent<T>() where T : ServerMessage =>
        _broadcaster.Session.Select(t => t.Message).OfType<T>().ToList();

    // === T1: планирование в полёте (planningInFlight) — маркер отклоняется ===
    //
    // Мутация «вернуть Planning в список стадий StartTeamWorkAsync» → красный:
    // первый вызов доходит до планировщика (Calls=1 вместо 0).
    [Fact]
    public async Task StartTeamWork_ПланированиеВПолёте_ПланировщикНеЗовётся()
    {
        var (session, _) = await MakeStabAsync("t1-inflight");
        _planner.Answer = PlanAnswer;
        ((ITeamRunState)_sessions).SetPlanningInFlight(session.Id, true);
        StageOf(session.Id).Should().Be(TeamImplementStage.Planning,
            "arrange: планирование в полёте даёт вычисляемую стадию Planning (правило 3)");

        await _sessions.StartTeamWorkAsync(session.Id, "вводная");
        _planner.Calls.Should().Be(0,
            "маркер работы в уже идущем планировании — дубль (дефект 5b72a084): Planning не вход");

        // Захват снят в finally при отказе: вход снова открыт, следующий маркер планирует.
        ((ITeamRunState)_sessions).SetPlanningInFlight(session.Id, false);
        await _sessions.StartTeamWorkAsync(session.Id, "вводная");
        _planner.Calls.Should().Be(1,
            "отклонённый вход снял захват в finally — повторный вход проходит как обычно");
    }

    // === T1b: plan-задача InProgress — второй источник стадии Planning ===
    //
    // Мутация «вернуть Planning в список стадий» → красный (тот же механизм, что T1).
    [Fact]
    public async Task StartTeamWork_PlanЗадачаВРаботе_ПланировщикНеЗовётся()
    {
        var (session, _) = await MakeStabAsync("t1b-plantask");
        _planner.Answer = PlanAnswer;
        // Сценарий репро 5b72a084: координатор завёл plan-задачу фичи и запустил её —
        // InProgress-задача делает стадию Planning, и следующий <team:work> звал бы
        // планировщика повторно (вторая карточка той же версии).
        var planTask = _tasks.Create(session.ProjectId!, UserId, new CreateTaskRequest(
            Title: "План фичи", Role: TaskRoles.Plan, FeatureId: Team(session.Id).FeatureId,
            SourceSessionId: session.Id, CreatedByHuman: false));
        _tasks.Update(planTask.Id, new UpdateTaskRequest(Status: TaskItemStatus.InProgress));
        StageOf(session.Id).Should().Be(TeamImplementStage.Planning,
            "arrange: plan-задача InProgress даёт стадию Planning (правило 3)");

        await _sessions.StartTeamWorkAsync(session.Id, "вводная");
        _planner.Calls.Should().Be(0,
            "plan-задача в работе — планирование уже идёт: маркер отклоняется гардом стадии");
    }

    // === T1c: правка плана — только в Confirming ===
    //
    // В Planning: null, карточка не меняется (ни v2, ни supersede), Replanning не ставится,
    // правка не попадает в историю. В Confirming: проходит — v2 и планировщик +1.
    // Мутация «вернуть Planning в допустимые стадии Edit» → красный на части про Planning.
    [Fact]
    public async Task ПравкаПлана_ТолькоВПодтверждении_ВПланированииОтклоняется()
    {
        var (session, _) = await MakeStabAsync("t1c-edit");
        _planner.Answer = PlanAnswer;
        var (plan, reason) = await _sessions.CreateTeamPlanAsync(session.Id, "Экспорт", UserId);
        reason.Should().BeNull();
        plan.Should().NotBeNull();
        StageOf(session.Id).Should().Be(TeamImplementStage.Confirming);
        var callsAfterPlan = _planner.Calls;

        // Часть 1: правка в Planning — отклоняется, ничего не пишет.
        ((ITeamRunState)_sessions).SetPlanningInFlight(session.Id, true);
        StageOf(session.Id).Should().Be(TeamImplementStage.Planning,
            "arrange: планирование в полёте — стадия Planning");
        var rejected = await _sessions.RespondTeamPlanAsync(session.Id, plan!.Id,
            TeamPlanDecision.Edit, feedback: "убери ревью", userId: UserId);
        rejected.Should().BeNull("правка в уже идущем планировании — дубль пересборки");
        _planner.Calls.Should().Be(callsAfterPlan, "отклонённая правка планировщика не зовёт");
        var ti = Team(session.Id);
        ti.Replanning.Should().BeFalse("отклонённый вход ничего не пишет (версия, Replanning)");
        ti.PlanVersion.Should().Be(1);
        Sent<TeamPlanMessage>().Should().HaveCount(1,
            "карточка не меняется: ни новой версии, ни гашения старой");
        (await _sessions.GetHistoryAsync(session.Id)).OfType<StoredUserMessage>()
            .Should().NotContain(m => m.Text.Contains("убери ревью"),
            "правка не записана в историю — AppendAsync за гардом стадии");

        // Часть 2: та же правка в Confirming — проходит.
        ((ITeamRunState)_sessions).SetPlanningInFlight(session.Id, false);
        StageOf(session.Id).Should().Be(TeamImplementStage.Confirming);
        var updated = await _sessions.RespondTeamPlanAsync(session.Id, plan.Id,
            TeamPlanDecision.Edit, feedback: "убери ревью", userId: UserId);
        updated.Should().NotBeNull("правка на подтверждении — легальный вход в перепланирование");
        _planner.Calls.Should().Be(callsAfterPlan + 1, "перепланирование зовёт планировщик");
        var newCard = Sent<TeamPlanMessage>().Last();
        newCard.Plan.Version.Should().Be(2, "перепланирование — версия vN+1");
        newCard.Resolved.Should().BeFalse("новая версия ждёт подтверждения");
        Sent<TeamPlanMessage>().Last(m => m.PlanId == plan.Id && m.Resolved)
            .Should().NotBeNull("старая карточка погашена как заменённая");
        (await _sessions.GetHistoryAsync(session.Id)).OfType<StoredUserMessage>()
            .Should().Contain(m => m.Text.Contains("убери ревью"),
            "принятая правка видна в ленте и остаётся в истории");
    }

    // === Покрытие требованиями (разрез «требования фичи и сходимость» §2.3, шаг 3A,
    // критерий c2 — встроенный вид плана) ===
    // До создания задач (карточка Confirming, step-задач в трекере нет) карточка считается
    // по критериям под-задач именно этой опубликованной версии (acceptance планировщика,
    // связи шага 2B): R1 покрыт, R2 нет — team_plan несёт [R2]; следующая версия с обоими
    // — []. Покрытие — предупреждение: условия Run не меняются.
    [Fact]
    public async Task ВстроенныйПлан_ПокрытиеТребованийДоСозданияЗадач()
    {
        var (session, _) = await MakeStabAsync("coverage-embedded");
        var epicId = Team(session.Id).FeatureId!;
        _tasks.Update(epicId, new UpdateTaskRequest(Acceptance:
        [
            new AcceptanceCriterion("R1", "первое"),
            new AcceptanceCriterion("R2", "второе"),
        ]));

        // v1: планировщик отметил под-задачу связью на R1 — R2 не покрыт ни одной.
        _planner.Answer = """
            {"summary":"Тестовый план","subtasks":[
              {"title":"Шаг","goal":"Цель шага","doneCriteria":"тесты зелёные","acceptance":["R1"]}]}
            """;
        var (plan, reason) = await _sessions.CreateTeamPlanAsync(session.Id, "вводная", UserId);
        reason.Should().BeNull();
        plan.Should().NotBeNull();

        // «До создания задач»: step-задач фичи в трекере нет — карточка посчитана по
        // критериям под-задач плана, не по шагам трекера.
        _tasks.GetByOwner(UserId).Should().NotContain(
            t => t.FeatureId == epicId && t.Role == TaskRoles.Step,
            "arrange: волна не роздана — задач ещё нет");

        var card = Sent<TeamPlanMessage>().Last(m => m.PlanId == plan!.Id);
        card.Plan.Version.Should().Be(1);
        card.Plan.UncoveredRequirementIds.Should().Equal(new[] { "R2" },
            "требование без связи в под-задачах — непокрытое");

        // v2 через «Изменить план»: следующая версия покрывает оба требования → [].
        _planner.Answer = """
            {"summary":"Тестовый план v2","subtasks":[
              {"title":"Шаг","goal":"Цель шага","doneCriteria":"тесты зелёные","acceptance":["R1"]},
              {"title":"Шаг 2","goal":"Цель 2","doneCriteria":"тесты зелёные","acceptance":["R2"]}]}
            """;
        var edited = await _sessions.RespondTeamPlanAsync(session.Id, plan!.Id,
            TeamPlanDecision.Edit, feedback: "покрой R2", userId: UserId);
        edited.Should().NotBeNull("правка на подтверждении — легальный вход в перепланирование");
        var v2 = Sent<TeamPlanMessage>().Last(m => !m.Resolved);
        v2.Plan.Version.Should().Be(2, "перепланирование — версия vN+1");
        v2.Plan.UncoveredRequirementIds.Should().BeEmpty(
            "следующая версия с обоими требованиями отдаёт []");

        // Run не отклоняется покрытием (условия запуска не меняются).
        var ran = await _sessions.RespondTeamPlanAsync(session.Id, v2.PlanId,
            TeamPlanDecision.Run, userId: UserId);
        ran.Should().NotBeNull();
    }

    // Контракт 3A на Run: отсутствие поля (у фичи нет R — расчёт пропущен) и непокрытый R
    // Run НЕ отклоняют — покрытие только предупреждение (разрез §2.3: «блокировки нет
    // в v1, только предупреждение»).
    [Fact]
    public async Task ВстроенныйПлан_ОтсутствиеПоляИНепокрытыйR_RunНеОтклоняют()
    {
        // Фича без требований: поля у карточки нет вовсе.
        var (session, _) = await MakeStabAsync("coverage-embedded-noR");
        _planner.Answer = """
            {"summary":"Тестовый план","subtasks":[
              {"title":"Шаг","goal":"Цель шага","doneCriteria":"тесты зелёные"}]}
            """;
        var (plan, reason) = await _sessions.CreateTeamPlanAsync(session.Id, "вводная", UserId);
        reason.Should().BeNull();
        Sent<TeamPlanMessage>().Last(m => m.PlanId == plan!.Id).Plan.UncoveredRequirementIds
            .Should().BeNull("без R поля нет (контракт 3A)");
        var ran = await _sessions.RespondTeamPlanAsync(session.Id, plan!.Id,
            TeamPlanDecision.Run, userId: UserId);
        ran.Should().NotBeNull("отсутствие покрытия не отклоняет Run");

        // Фича с требованиями и непокрытым R2: [R2] — предупреждение, Run проходит.
        var (session2, _) = await MakeStabAsync("coverage-embedded-uncovered");
        var epicId = Team(session2.Id).FeatureId!;
        _tasks.Update(epicId, new UpdateTaskRequest(Acceptance:
        [
            new AcceptanceCriterion("R1", "первое"),
            new AcceptanceCriterion("R2", "второе"),
        ]));
        _planner.Answer = """
            {"summary":"Тестовый план","subtasks":[
              {"title":"Шаг","goal":"Цель шага","doneCriteria":"тесты зелёные","acceptance":["R1"]}]}
            """;
        var (plan2, reason2) = await _sessions.CreateTeamPlanAsync(session2.Id, "вводная", UserId);
        reason2.Should().BeNull();
        Sent<TeamPlanMessage>().Last(m => m.PlanId == plan2!.Id).Plan.UncoveredRequirementIds
            .Should().Equal("R2");
        var ran2 = await _sessions.RespondTeamPlanAsync(session2.Id, plan2!.Id,
            TeamPlanDecision.Run, userId: UserId);
        ran2.Should().NotBeNull("непокрытый R не отклоняет Run");
    }

    // === Конкурентность (шаг 3A, критерий c3 / ревью 04b9d872): LatePlanCoverage ===
    // Поздний вызов — тот, у которого БАЗА вызывающего (версия, которую он видел
    // в начале планирования — продуктовый путь CreateTeamPlanAsync снимает её до
    // вызова планировщика) СТАРЕ актуальной: база v1 при актуальной v2 — публикация молча
    // пропускается, состояние и лента остаются на новой версии с её списком. Гард
    // НЕЗАВИСИМ от fromHuman (ревью 04b9d872: раньше версия считалась по живому
    // состоянию, и на человеческом пути гард не срабатывал никогда). Мутация
    // «снятие гарда базы» → красный: старая карточка публикуется и откатывает
    // состояние (PlanCardId/PlanVersion на stale-card).
    [Fact]
    public async Task LatePlanCoverage_ПоздняяСтараяВерсияНеПодменяетНовую()
    {
        var (session, _) = await MakeStabAsync("late-plan-coverage-publisher");
        var epicId = Team(session.Id).FeatureId!;
        _tasks.Update(epicId, new UpdateTaskRequest(Acceptance:
        [
            new AcceptanceCriterion("R1", "первое"),
            new AcceptanceCriterion("R2", "второе"),
        ]));

        // v1: R1 покрыт, R2 нет → [R2].
        _planner.Answer = """
            {"summary":"Тестовый план","subtasks":[
              {"title":"Шаг","goal":"Цель шага","doneCriteria":"тесты зелёные","acceptance":["R1"]}]}
            """;
        var (plan, reason) = await _sessions.CreateTeamPlanAsync(session.Id, "вводная", UserId);
        reason.Should().BeNull();
        Sent<TeamPlanMessage>().Last(m => m.PlanId == plan!.Id).Plan.UncoveredRequirementIds
            .Should().Equal(new[] { "R2" });

        // v2 через «Изменить план»: покрывает оба → [].
        _planner.Answer = """
            {"summary":"Тестовый план v2","subtasks":[
              {"title":"Шаг","goal":"Цель шага","doneCriteria":"тесты зелёные","acceptance":["R1"]},
              {"title":"Шаг 2","goal":"Цель 2","doneCriteria":"тесты зелёные","acceptance":["R2"]}]}
            """;
        var edited = await _sessions.RespondTeamPlanAsync(session.Id, plan!.Id,
            TeamPlanDecision.Edit, feedback: "покрой R2", userId: UserId);
        edited.Should().NotBeNull();
        var v2 = Sent<TeamPlanMessage>().Last(m => !m.Resolved);
        v2.Plan.Version.Should().Be(2, "arrange: перепланирование — версия vN+1");
        v2.Plan.UncoveredRequirementIds.Should().BeEmpty("arrange: новая версия покрывает оба");

        // Поздний ПУБЛИКАЦИОННЫЙ вызов: база вызывающего v1 (продуктовый путь —
        // CreateTeamPlanAsync снимает её до вызова планировщика и передаёт публикации),
        // актуальная v2.
        var stale = new TeamImplementPlan
        {
            Id = "stale-card",
            Request = "старая вводная",
            Summary = "старый план",
            Subtasks = [new TeamImplementSubtask { Id = "S1", Title = "старый шаг" }],
        };
        await _sessions.PublishTeamPlanAsync(session.Id, _sessions.GetById(session.Id)!, stale,
            fromHuman: false, versionBase: 1);

        // Состояние и лента — по-прежнему новая версия с её списком.
        var team = Team(session.Id);
        team.PlanCardId.Should().Be(v2.PlanId, "поздняя старая версия не подменяет новую");
        team.PlanVersion.Should().Be(2, "версия на состоянии не откатывается");
        var visible = Sent<TeamPlanMessage>().Last(m => !m.Resolved);
        visible.PlanId.Should().Be(v2.PlanId, "в ленте видна новая версия");
        visible.Plan.UncoveredRequirementIds.Should().BeEmpty("с её списком []");
    }

    // === Свежесть (ревью f447e073, major 1 / доработка 3A): гард версии не отбрасывает
    // свежую публикацию. После публикации v2 приходит СВЕЖАЯ публикация новой вводной
    // (добавочный план Э5, staff с авто-волнами): она продолжает нумерацию итерации (v3)
    // и создаёт карточку. До правки версия считалась v1, гард молча её отбрасывал —
    // вводная терялась без карточки и без волны.
    // Мутация «вернуть v1 непубликующей публикации» (снять continuation нумерации) →
    // красный: карточки нет, PlanCardId остаётся на v2.
    [Fact]
    public async Task СвежийПланПриОпубликованнойV2_СоздаётКарточку()
    {
        var (session, backend) = await MakeStabAsync("fresh-after-v2");
        _planner.Answer = PlanAnswer;
        var (plan, reason) = await _sessions.CreateTeamPlanAsync(session.Id, "вводная", UserId);
        reason.Should().BeNull();
        plan.Should().NotBeNull();

        // v2 через «Изменить план»: перепланирование — версия vN+1.
        var edited = await _sessions.RespondTeamPlanAsync(session.Id, plan!.Id,
            TeamPlanDecision.Edit, feedback: "покрой R2", userId: UserId);
        edited.Should().NotBeNull();
        var v2 = Sent<TeamPlanMessage>().Last(m => !m.Resolved);
        v2.Plan.Version.Should().Be(2, "arrange: перепланирование — версия vN+1");
        Team(session.Id).PlanVersion.Should().Be(2, "arrange: v2 — актуальная версия");

        // Свежая публикация: добавочный план новой вводной (fromHuman). Приходит с
        // Version=1 итерации — гард не должен считать её «поздней старой».
        var fresh = new TeamImplementPlan
        {
            Id = "fresh-card",
            Request = "новая вводная",
            Summary = "свежий план",
            Subtasks =
            [
                new TeamImplementSubtask
                {
                    Id = "F1", Title = "шаг", Goal = "цель шага", ExecutorPersonaId = backend.Id,
                },
            ],
        };
        fresh.Version.Should().Be(1, "arrange: публикация приходит с v1");
        await _sessions.PublishTeamPlanAsync(session.Id, _sessions.GetById(session.Id)!, fresh,
            fromHuman: true);

        // Карточка создана: нумерация продолжается, состояние перешло на неё.
        var card = Sent<TeamPlanMessage>().LastOrDefault(m => m.PlanId == "fresh-card");
        card.Should().NotBeNull("свежая публикация не отбрасывается гардом версии");
        card!.Plan.Version.Should().Be(3, "свежая публикация продолжает нумерацию итерации");
        var team = Team(session.Id);
        team.PlanCardId.Should().Be("fresh-card");
        team.PlanVersion.Should().Be(3, "версия на состоянии не откатывается");
    }

    // === Снимок до публикации v2 (ревью f447e073, major 2 / доработка 3A / ревью
    // 04b9d872, major): гард сравнивает БАЗУ вызывающего (снимок до перечитывания) с
    // АКТУАЛЬНОЙ из стора. На продуктовом пути сессия снимается до вызова планировщика
    // (CreateTeamPlanAsync захватывает базу до планировщика), поздний публикатор несёт
    // снимок ДО публикации новой версии: база v1 при актуальной v2 → тихий выход.
    // Гард НЕЗАВИСИМ от fromHuman: прежде (8d934104d) версия считалась по живому
    // состоянию, и на человеческом пути (fromHuman=true, «Изменить план» —
    // TeamDecisionService.cs:586) гард не срабатывал никогда — поздняя старая карточка
    // подменяла новую; теория покрывает оба пути кнопки. Снимок в тесте ДЕТАЧИТ (JSON
    // round-trip, как sessions.json): живая ссылка GetById — тот же объект и дефект бы
    // маскировала.
    // Мутация «база из живого состояния» (читать callerVersion после перечитывания) →
    // красный: гард не срабатывает, "stale-card" подменяет v2.
    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task LatePlanCoverage_ПоздняяСтараяКарточкаСоСнимкомДоV2_НеПодменяетНовую(
        bool fromHuman)
    {
        var (session, _) = await MakeStabAsync("late-plan-presnapshot");
        _planner.Answer = PlanAnswer;
        var (plan, reason) = await _sessions.CreateTeamPlanAsync(session.Id, "вводная", UserId);
        reason.Should().BeNull();

        // Снимок сессии ДО публикации v2 (detached — «свежего» снимка на продуктовом
        // пути у позднего публикатора нет).
        var opts = new JsonSerializerOptions { Converters = { new JsonStringEnumConverter() } };
        var preV2 = JsonSerializer.Deserialize<Session>(
            JsonSerializer.Serialize(_sessions.GetById(session.Id)!, opts), opts)!;
        preV2.TeamImplement!.PlanVersion.Should().Be(1, "arrange: снимок до публикации v2");

        // v2 через «Изменить план».
        var edited = await _sessions.RespondTeamPlanAsync(session.Id, plan!.Id,
            TeamPlanDecision.Edit, feedback: "покрой R2", userId: UserId);
        edited.Should().NotBeNull();
        var v2 = Sent<TeamPlanMessage>().Last(m => !m.Resolved);
        v2.Plan.Version.Should().Be(2, "arrange: перепланирование — версия vN+1");

        // Поздняя публикация СТАРОЙ карточки со старым снимком: гард обязан сработать
        // на обоих путях — агентском (fromHuman=false) и человеческом («Изменить
        // план» — fromHuman=true, ревью 04b9d872).
        var stale = new TeamImplementPlan
        {
            Id = "stale-card",
            Request = "старая вводная",
            Summary = "старый план",
            Subtasks = [new TeamImplementSubtask { Id = "S1", Title = "старый шаг" }],
        };
        await _sessions.PublishTeamPlanAsync(session.Id, preV2, stale, fromHuman);

        // Состояние и лента — по-прежнему на новой версии: поздняя старая карточка не
        // подменяет PlanCardId/PlanVersion.
        var team = Team(session.Id);
        team.PlanCardId.Should().Be(v2.PlanId, "поздняя старая карточка не подменяет новую");
        team.PlanVersion.Should().Be(2, "версия на состоянии не откатывается");
        Sent<TeamPlanMessage>().Last(m => !m.Resolved).PlanId.Should().Be(v2.PlanId,
            "поздняя публикация не добавляет карточку в ленту");
    }

    // === Продуктовый путь (ревью f9648bd6, обязательный пункт): база версии ЗАХВАТЫВАЕТСЯ
    // до вызова планировщика (TeamPlanService.cs:106) и передаётся публикации (:162). Проба:
    // во время долгого вызова планировщика параллельный путь публикует v2 (поднимает
    // PlanVersion в сторе), поздний план НЕ переподписывает опубликованную версию — гард
    // сравнивает базу вызывающего (v1, снятую до планировщика) с актуальной из стора (v2).
    // Мутация «снять передачу versionBase в TeamPlanService.cs:162» → красный: база станет
    // живой (== v2), гард не сработает, поздняя карточка опубликуется (Version=3), а
    // состояние откатится на неё (PlanCardId/PlanVersion).
    [Fact]
    public async Task ПродуктовыйПуть_V2ВоВремяПланировщика_ПозднийПланНеПереподписывает()
    {
        var (session, _) = await MakeStabAsync("product-path-version-base");
        _planner.Answer = PlanAnswer;
        var (v1, reason) = await _sessions.CreateTeamPlanAsync(session.Id, "вводная", UserId);
        reason.Should().BeNull();
        v1.Should().NotBeNull();
        Team(session.Id).PlanVersion.Should().Be(1, "arrange: v1 опубликован");

        // Параллельный путь во ВРЕМЯ вызова планировщика публикует v2 (проба ревью:
        // поднять PlanVersion в сторе — здесь публикуется настоящая карточка, версия
        // поднимается вместе с ней).
        var parallel = new TeamImplementPlan
        {
            Id = "parallel-v2",
            Request = "параллельная вводная",
            Summary = "параллельный план",
            Subtasks = [new TeamImplementSubtask { Id = "P1", Title = "шаг", Goal = "цель" }],
        };
        _planner.Answer = """
            {"summary":"Поздний план","subtasks":[
              {"title":"Шаг","goal":"Цель шага","doneCriteria":"тесты зелёные"}]}
            """;
        _planner.DuringPlan = () =>
            _sessions.PublishTeamPlanAsync(session.Id, _sessions.GetById(session.Id)!, parallel,
                fromHuman: false);

        var (late, reason2) = await _sessions.CreateTeamPlanAsync(session.Id, "вторая вводная", UserId);
        reason2.Should().BeNull("планировщик ответил — поздняя карточка про публикацию, не про отказ");
        late.Should().NotBeNull("план построен: гард действует на публикации, не на постройке");

        // Поздняя карточка молча пропущена: опубликованная v2 не переподписана.
        var team = Team(session.Id);
        team.PlanVersion.Should().Be(2, "версия не откатывается на позднюю карточку");
        team.PlanCardId.Should().Be("parallel-v2", "опубликованная версия не переподписана");
        Sent<TeamPlanMessage>().Should().NotContain(m => m.PlanId == late!.Id,
            "поздняя (старая) карточка не попадает в ленту: база вызывающего v1 < актуальной v2");
        Sent<TeamPlanMessage>().Last(m => !m.Resolved).PlanId.Should().Be("parallel-v2",
            "в ленте по-прежнему опубликованная v2");
    }

    // === T1d: промпт координатора запрещает plan-задачу ===
    //
    // Мутация «удалить строку из TeamImplementPrompts» → красный.
    [Fact]
    public void ПромптКоординатора_ЗапрещаетPlanЗадачу()
    {
        // Запрет висит во ВСЕХ стадиях: координатор мог завести plan-задачу и после
        // «Запустить» (именно этот сценарий в репро 5b72a084).
        foreach (var st in new[]
                 {
                     TeamImplementStage.Interview, TeamImplementStage.Planning,
                     TeamImplementStage.Confirming, TeamImplementStage.Wave,
                 })
        {
            var turn = TeamImplementPrompts.CoordinatorTurn(new SessionTeamImplement(), st);
            turn.Should().Contain("задачу role=plan не заводи",
                "стадия {Stage}: план штаб-фичи строит сервер сам", st);
        }
    }

    // === Гонка: два входа в окно между чтением стадии и SetPlanningInFlight ===
    //
    // Первый вход висит на gated-рассылке ДО RunTeamPlanningAsync (TCS — без задержек):
    // стадия ещё не Planning (planningInFlight ставится только внутри планировщика).
    // Второй вход в этом окне отклоняется ЗАХВАТОМ (TryClaimTeamPlanning) — синхронно,
    // без исключения и карточки. Итог: планировщик 1, карточка плана 1.
    //
    // Мутация «снять захват входа, оставить только проверку стадии» → красный: второй
    // вход проходит гард (стадия всё ещё Idle), висит на том же гейте и после его
    // отпускания зовёт планировщика — 2 вызова и 2 карточки; здесь тест краснеет раньше,
    // на IsCompleted второго входа (с захватом он отклонён синхронно).
    [Fact]
    public async Task StartTeamWork_ВторойВходНаОжидании_ОдинПланировщик()
    {
        var (session, _) = await MakeStabAsync("race-two-entries");
        _planner.Answer = PlanAnswer;

        _gated.ArmGate();
        var first = _sessions.StartTeamWorkAsync(session.Id, "вводная");
        // Ждём, пока первый вход встанет на гейт (рассылка перед RunTeamPlanningAsync) —
        // это и есть окно: стадия прочитана (Idle), planningInFlight ещё не выставлен.
        await _gated.Entered.WaitAsync(TimeSpan.FromSeconds(30));
        first.IsCompleted.Should().BeFalse("первый вход висит на гейте до планировщика");
        _planner.Calls.Should().Be(0, "планировщик ещё не зван — окно открыто");

        // Второй вход в окне: с захватом отклоняется СИНХРОННО (лог + return, без
        // исключения и карточки) — до первого await он не доходит.
        var second = _sessions.StartTeamWorkAsync(session.Id, "вводная");
        second.IsCompleted.Should().BeTrue(
            "второй вход отклонён захватом входа в планирование (ключ — чат)");

        _gated.ReleaseGate();
        await first;
        await second;

        _planner.Calls.Should().Be(1, "планировщик один: второй вход отклонён захватом");
        Sent<TeamPlanMessage>().Should().HaveCount(1, "карточка плана одна");
    }

    // === T7-часть: легаси-штаб и обычный чат — прежнее поведение ===

    // Легаси-штаб (FeatureId=null): стадия всегда Idle — вход в планирование по вводной
    // работает как до P1-1. Захват не мешает: снимается в finally, повторный вход
    // (уже Confirming — легальный переплан) проходит.
    [Fact]
    public async Task ЛегасиШтаб_ВходВПланированиеПрежний()
    {
        var (session, _) = await MakeStabAsync("t7-legacy", onFeature: false);
        _planner.Answer = PlanAnswer;
        StageOf(session.Id).Should().Be(TeamImplementStage.Idle,
            "легаси-штаб без фичи — всегда Idle (TeamStageReader.cs:24)");

        await _sessions.StartTeamWorkAsync(session.Id, "вводная");
        _planner.Calls.Should().Be(1, "легаси-штаб: вход в планирование прежний");

        // Захват снят в finally после УСПЕХА: повторный вход проходит, а не вечная
        // блокировка. Стадия легаси-штаба — всегда Idle (читатель выходит на FeatureId=null,
        // TeamStageReader.cs:24), поэтому повтор идёт через ветку Idle.
        StageOf(session.Id).Should().Be(TeamImplementStage.Idle);
        await _sessions.StartTeamWorkAsync(session.Id, "вторая вводная");
        _planner.Calls.Should().Be(2,
            "захват снимается в finally при любом исходе — иначе все последующие входы заблокированы");
    }

    // Обычный чат (TeamImplement=null): вход молчит — ни планировщика, ни исключения.
    [Fact]
    public async Task ОбычныйЧат_БезШтаба_ВходМолчит()
    {
        var (session, _) = await MakeStabAsync("t7-plain", withTeam: false);
        _planner.Answer = PlanAnswer;

        await _sessions.StartTeamWorkAsync(session.Id, "вводная");
        _planner.Calls.Should().Be(0, "чат без штаба: режим не включён — входить некуда");
    }

    // === AR1 (пункт б): отказ маркера работы видим и не зацикливается ===
    //
    // Стадия отказа — вычисляемая: открытая step-задача даёт Wave (правило 5 проекции).
    // Чат держим «занятым» (как MakeRunningStabAsync в TeamWaveServiceTests): служебный
    // ход координатору встаёт в очередь (GetPending), а не уходит в реальный CLI —
    // текст отказа читаем оттуда.

    private const string RejectionMarker = "Маркер работы не принят";

    // Незакрытая step-задача фичи, привязанная к штабу — активная волна (правило 5
    // проекции: step не Done → Wave).
    private TaskItem MakeOpenStepAsync(Session session) =>
        _tasks.Create(session.ProjectId!, UserId, new CreateTaskRequest(
            Title: "Шаг волны", Role: TaskRoles.Step, FeatureId: Team(session.Id).FeatureId,
            SourceSessionId: session.Id, CreatedByHuman: false));

    private async Task<TeamEscalation> PublishDecisionCardAsync(Session session)
    {
        var card = new TeamEscalation
        {
            Kind = TeamEscalationKind.PlanDeviation,
            Title = "Работа выходит за план",
            Details = "тест AR1",
            Actions = TeamEscalationActions.For(TeamEscalationKind.PlanDeviation),
        };
        await ((ITeamHistoryStore)_sessions).PublishTeamEscalationAsync(session.Id, card);
        return card;
    }

    // Стадия Wave-отказа: маркер в идущей волне отклоняется гардом (не вход).
    // Ход уходит ОДИН на подряд идущие отказы стадии; смена стадии (Planning через
    // planningInFlight, правило 3 сильнее правила 5) восстанавливает право на ход.
    //
    // Мутация «убрать отправку хода в гарде» → красный: в очереди нет ни одного хода.
    // Мутация «снять метку чат+стадия (отправлять всегда)» → красный: после повторного
    // маркера отказных хода в очереди два.
    [Fact]
    public async Task МаркерРаботы_ОтказГарда_ВидимыйХодОдинНаПодряд()
    {
        var (session, _) = await MakeStabAsync("reject-visible");
        _planner.Answer = PlanAnswer;
        MakeOpenStepAsync(session);
        StageOf(session.Id).Should().Be(TeamImplementStage.Wave,
            "arrange: открытая step-задача — не легальная стадия маркера");
        _sessions.GetById(session.Id)!.Status = SessionStatus.Working;

        await _sessions.StartTeamWorkAsync(session.Id, "вводная");
        var refusals = _sessions.GetPending(session.Id).Where(m => m.Text.Contains(RejectionMarker)).ToList();
        refusals.Should().ContainSingle(
            "отказ гарда стадии виден координатору (образец — InterviewRequiredTurn)");
        refusals[0].Text.Should().Contain("стадия волна",
            "в тексте называется стадия");
        refusals[0].Text.Should().Contain("Перепланирование не начато");
        refusals[0].Text.Should().NotContain("штаб остановлен", "штаб не остановлен");
        _planner.Calls.Should().Be(0, "отказ — планировщик не зовётся");

        // Повторный маркер в той же стадии — тихо: защита от петли (один ход подряд).
        // Первый ход убираем из очереди: дедуп идентичного текста в постановке
        // (PendingQueueService) сам по себе скрыл бы повторную отправку от ассерта.
        foreach (var queued in _sessions.GetPending(session.Id).ToList())
            await _sessions.CancelPendingAsync(session.Id, queued.Id);
        await _sessions.StartTeamWorkAsync(session.Id, "вводная снова");
        _sessions.GetPending(session.Id).Count(m => m.Text.Contains(RejectionMarker))
            .Should().Be(0, "повторный отказ в той же стадии не плодит ходы");

        // Смена стадии сбрасывает метку: Planning — тоже отказ, но уже другой стадии
        // (правило 3 сильнее правила 5: planningInFlight побеждает открытую step-задачу).
        ((ITeamRunState)_sessions).SetPlanningInFlight(session.Id, true);
        StageOf(session.Id).Should().Be(TeamImplementStage.Planning);
        await _sessions.StartTeamWorkAsync(session.Id, "третья вводная");
        _sessions.GetPending(session.Id).Count(m => m.Text.Contains(RejectionMarker))
            .Should().Be(1, "смена стадии — право на ход восстановлено (очередь очищена выше)");
        ((ITeamRunState)_sessions).SetPlanningInFlight(session.Id, false);
    }

    // Отказ по ЗАНЯТОМУ входу (TryClaimTeamPlanning, P1-1) остаётся тихим: планирование
    // уже идёт, ход-отказ был бы ложным сигналом. Мутация «отправлять ход и на этот
    // отказ» → красный: в очереди появляется ход.
    [Fact]
    public async Task МаркерРаботы_ЗанятыйВход_ОтказТихий()
    {
        var (session, _) = await MakeStabAsync("reject-claim-busy");
        _planner.Answer = PlanAnswer;
        // Параллельный вход уже зарезервировал планирование (метка P1-1)
        ((ITeamRunState)_sessions).TryClaimTeamPlanning(session.Id)
            .Should().BeTrue("arrange: резерв ставит сам тест — вход занят");
        MakeOpenStepAsync(session);
        StageOf(session.Id).Should().Be(TeamImplementStage.Wave,
            "arrange: стадия нелегальная — но отклоняет её ЗАНЯТОСТЬ, не гард стадии");
        _sessions.GetById(session.Id)!.Status = SessionStatus.Working;

        await _sessions.StartTeamWorkAsync(session.Id, "вводная");

        _planner.Calls.Should().Be(0, "занятый вход — планировщик не зовётся");
        _sessions.GetPending(session.Id).Should().BeEmpty(
            "отказ по занятому входу тихий: планирование уже идёт, ход был бы ложным");
        ((ITeamRunState)_sessions).RollbackTeamPlanningClaim(session.Id);
    }

    // Остановленный штаб: в тексте отказа есть «штаб остановлен» — человек видит,
    // что причина именно в остановке, а не в стадии.
    [Fact]
    public async Task МаркерРаботы_ШтабОстановлен_ВОтказеНазванаОстановка()
    {
        var (session, _) = await MakeStabAsync("reject-stopped");
        _planner.Answer = PlanAnswer;
        ((ITeamRunState)_sessions).WithTeamState(session.Id, t => { t.Stopped = true; return true; });
        await PublishDecisionCardAsync(session);
        _sessions.GetById(session.Id)!.Status = SessionStatus.Working;

        await _sessions.StartTeamWorkAsync(session.Id, "вводная");
        var refusals = _sessions.GetPending(session.Id)
            .Where(m => m.Text.Contains(RejectionMarker)).ToList();
        refusals.Should().ContainSingle();
        refusals[0].Text.Should().Contain("штаб остановлен");
        _planner.Calls.Should().Be(0);
    }

    // Семантика хука CountingPlanner (минор R-3A дельта 3, 6d1390a6): DuringPlan
    // срабатывает ОДИН раз и сбрасывается — повторные вызовы планировщика идут без
    // него. Мутация — вернуть срабатывание на каждый вызов → тест красный (счётчик
    // срабатываний 3 вместо 1).
    [Fact]
    public async Task CountingPlanner_ХукDuringPlanСрабатываетОдинРазИСбрасывается()
    {
        var planner = new CountingPlanner { Answer = "ок" };
        var fired = 0;
        planner.DuringPlan = () => { fired++; return Task.CompletedTask; };

        await planner.RunAsync("plan", "промпт");
        await planner.RunAsync("plan", "промпт");
        await planner.RunAsync("plan", "промпт");

        fired.Should().Be(1, "хук срабатывает один раз и сбрасывается: повторные вызовы — без него");
        planner.Calls.Should().Be(3, "счётчик считает все вызовы, хук на него не влияет");
    }

    // Планировщик с счётчиком вызовов (образец — StubPlanner TeamBlockerResolveTests).
    // Счётчик — Interlocked: в мутированном прогоне гонки два входа доходят до
    // планировщика параллельно, потерянный инкремент скрыл бы дубль.
    private sealed class CountingPlanner : ICheapTextRunner
    {
        private int _calls;
        public int Calls => Volatile.Read(ref _calls);
        public string Answer = "{}";

        // Хук ВО ВРЕМЯ вызова планировщика: ждётся перед возвратом ответа. Сценарии
        // гонок (параллельная публикация во время долгого планирования) — окно гонки
        // строго внутри вызова, без задержек и Task.Delay.
        // Срабатывает ОДИН раз и сбрасывается: RunAsync атомарно забирает хук
        // (Interlocked.Exchange), повторные вызовы идут без него — повторный вызов
        // планировщика (фолбэк-ветка, второй прогон в том же тесте) опубликовал бы
        // лишнюю версию (минор R-3A дельта 3, 6d1390a6).
        // Запись — через Interlocked.Exchange (полный барьер): видимость записи для
        // потока, исполняющего RunAsync, формально гарантирована — RunAsync забирает хук
        // тем же Interlocked.Exchange (хвост R-2A дельта, e130ea0f).
        private Func<Task>? _duringPlan;
        public Func<Task>? DuringPlan
        {
            get => _duringPlan;
            set => Interlocked.Exchange(ref _duringPlan, value);
        }

        public bool UsesLocal(string actionKey) => false;
        public bool HasFreeRoute(string actionKey) => false;
        public bool HasRoute(string actionKey) => true;
        public string DescribeRoute(string actionKey, string? fallbackModel) => "claude";

        public async Task<string> RunAsync(string actionKey, string prompt, string? fallbackModel = null,
            string? ownerId = null, object? jsonFormat = null, CancellationToken ct = default)
        {
            Interlocked.Increment(ref _calls);
            // Взять и очистить: хук ждёт ровно один вызов — первый дошедший до него.
            var hook = Interlocked.Exchange(ref _duringPlan, null);
            if (hook is not null) await hook();
            return Answer;
        }

        public Task<string?> RunLocalOrChosenAsync(string actionKey, string prompt, string? ownerId = null,
            object? jsonFormat = null, CancellationToken ct = default) => Task.FromResult<string?>(Answer);

        public Task<OneShotResult> RunDetailedAsync(string actionKey, string prompt,
            string? fallbackModel = null, string? ownerId = null, TimeSpan? timeout = null,
            int? maxTokens = null, object? jsonFormat = null, CancellationToken ct = default) =>
            throw new NotSupportedException();
    }

    // Гейт на рассылке в группу чата (образец — GatedSessionBroadcaster
    // TeamBlockerResolveTests): прозрачная передача внутреннему коллектору, пока гейт не
    // взведён; взведённый — пропускает сообщение и висит до ReleaseGate (TCS). Entered
    // срабатывает, когда первый gated-вызов встал на гейт — по нему тест начинает второй
    // вход (окно между чтением стадии и SetPlanningInFlight).
    private sealed class GatedSessionBroadcaster(TestSessionBroadcaster inner) : ISessionBroadcaster
    {
        private TaskCompletionSource? _gate;
        private TaskCompletionSource? _entered;

        public void ArmGate()
        {
            _gate = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            _entered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        }

        public void ReleaseGate()
        {
            var gate = _gate;
            _gate = null;
            gate?.TrySetResult();
        }

        public Task Entered => _entered?.Task ?? Task.CompletedTask;

        public async Task ToSession(string sessionId, ServerMessage message)
        {
            await inner.ToSession(sessionId, message);
            var gate = _gate;
            if (gate is not null)
            {
                _entered?.TrySetResult();
                await gate.Task;
            }
        }

        public Task ToSessionExcept(string sessionId, string exceptConnectionId, ServerMessage message) =>
            inner.ToSessionExcept(sessionId, exceptConnectionId, message);

        public Task ToOwner(string ownerId, ServerMessage message) => inner.ToOwner(ownerId, message);

        public Task ToProject(string projectId, ServerMessage message) => inner.ToProject(projectId, message);

        public Task ToPreviewLog(string projectId, string serviceId, ServerMessage message) =>
            inner.ToPreviewLog(projectId, serviceId, message);
    }
}