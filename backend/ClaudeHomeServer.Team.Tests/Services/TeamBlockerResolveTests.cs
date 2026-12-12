using Microsoft.Extensions.DependencyInjection;
﻿using ClaudeHomeServer.Models;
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

// Волна 1 задачи team-blocker-honest: карточка блокера гаснет по факту снятия штабом.
// Проверяет шесть сигналов единой точки TryResolveBlockerByFactAsync:
// 1) tasks_update задачи-блокера,
// 2) tasks_complete той же задачи,
// 3) tasks_run_executor после успешного ExecuteAsync,
// 4) SubtaskDropHandler (drop по кнопке «Снять»),
// 5) chats_send в дочерний чат задачи,
// 6) маркер <team:resolved>суть</team> в ходе координатора.
//
// Плюс три инварианта: «две открытые карточки — стадия держится до снятия второй»,
// «блокер в последней волне при волнах 4/4 будит координатора» (квота TryConsumeTeamWakeup),
// «ответ сообщением гасит карточку» (ResumeTeamFromDecisionOnUserInput).
//
// Парсер маркера разрезает маркер в код-блоке как цитату (команда Киры, волна 1 —
// содержимое НЕ идёт в reason), и принимает его вне код-блока как активный вызов.
public class TeamBlockerResolveTests : IDisposable
{
    private readonly string _dir;
    private readonly TaskManager _tasks;
    private readonly ProjectManager _projects;
    private readonly PersonaManager _personas;
    private readonly SessionManager _sessions;
    private readonly TestSessionBroadcaster _broadcaster = new();
    // R-Ф-2.48 (минор 2): обёртка с гейтом на рассылке закрытой карточки — единственном
    // живом await гашения активного чата (см. GatedSessionBroadcaster и тест
    // «ОжиданиеПоднятоеВоВремяГашенияОстаётся»).
    // Для остальных тестов класса — прозрачная передача внутреннему коллекктору.
    private readonly GatedSessionBroadcaster _gated;

    private const string UserId = "user-1";
    private const string Username = "tester";

    public TeamBlockerResolveTests()
    {
        _gated = new(_broadcaster);
        _dir = Path.Combine(Path.GetTempPath(), "team_blocker_resolve_" + Guid.NewGuid().ToString("N"));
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
        _sessions = CreateSessionManager(config, userStore, appSettings);
        // Резолв названия задачи по id (волна 1 team-blocker-honest, дефект 1430b732):
        // нужен тесту публикации эскалации — карточка блокера должна принести Title
        // задачи, чтобы подпись диалога снятия могла показать «Задача «X»…», а не
        // заголовок карточки «Исполнитель застрял: …».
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
        // Реестр задач подключён (W4-HOLD-I): ReportBlockerAsync читает паузу фичи задачи
        // докладчика — без реестра пробуждения шли бы как раньше.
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

    // Хелпер для тестов: достать словарь _sessions у SessionManager (нужен доступ к
    // SessionEntry.Info — у публичного типа Session такого свойства нет).
    private System.Collections.IDictionary MakeSessionEntryDict()
    {
        var entryField = typeof(SessionManager).GetProperty("_sessions",
            System.Reflection.BindingFlags.NonPublic | System.Reflection.BindingFlags.Instance)!;
        return (System.Collections.IDictionary)entryField.GetValue(_sessions)!;
    }

    // ClaudeSessionId у SessionEntry — через прямой reflection (SessionEntry приватный,
    // dynamic не работает). Возвращает ключ истории для чата.
    private string GetClaudeSessionId(string sessionId)
    {
        var dict = MakeSessionEntryDict();
        var entry = dict[sessionId]!;
        var infoField = entry.GetType().GetField("Info",
            System.Reflection.BindingFlags.Public | System.Reflection.BindingFlags.Instance)!;
        var info = infoField!.GetValue(entry);
        // ClaudeSessionId у SessionInfo — это СВОЙСТВО (record), не поле
        var claudeSidProp = info!.GetType().GetProperty("ClaudeSessionId",
            System.Reflection.BindingFlags.Public | System.Reflection.BindingFlags.Instance)!;
        return (string)claudeSidProp!.GetValue(info)!;
    }

    // И служба окончания хода штаба (TeamTurnCompletionService.HandleTeamTurnEndAsync —
    // единственный способ прогнать ветку разрешения маркеров без шины turn/completed)
    private ClaudeHomeServer.Services.Team.TeamTurnCompletionService TurnCompletion =>
        (ClaudeHomeServer.Services.Team.TeamTurnCompletionService)
            typeof(SessionManager).GetField("_teamTurnCompletion",
                System.Reflection.BindingFlags.NonPublic | System.Reflection.BindingFlags.Instance)!
            .GetValue(_sessions)!;

    // ChatHistoryService у ядра — нужен для прямого чтения истории в тестах M3
    private ChatHistoryService History =>
        (ChatHistoryService)typeof(SessionManager).GetField("_history",
            System.Reflection.BindingFlags.NonPublic | System.Reflection.BindingFlags.Instance)!
        .GetValue(_sessions)!;

    // Штаб-фича с включённым режимом — для тестов триггера блокера достаточно одного
    // чата-штаба, без плана и волны. C1c (I5): стадия вычисляется проекцией, и легаси-штаб
    // (FeatureId == null) для неё всегда Idle — правила 1–7 по фичевым фактам не считаются.
    // Поэтому штаб здесь привязан к эпiku-фиче (как в проде: FeatureStartService ставит
    // FeatureId при включении): карточки и фазы дают стадии, а гарды (ResumeTeamFromDecision,
    // TryAutoResolveTeamBlocker, TryConsumeTeamImplementRun) читают стадию через читателя.
    private async Task<(Session Session, Persona Backend)> MakeStabAsync(string name)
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
        await _sessions.SetTeamImplementAsync(session.Id, enabled: true,
            coordinatorPersonaId: coordinator.Id, userId: UserId);
        // Привязка к фиче: epic-фича + FeatureId на состоянии (шаг-задач нет — волна не
        // вычисляется, ReadWave даёт нули; нужны именно карточки и фаза).
        var epic = _tasks.Create(session.ProjectId!, UserId, new CreateTaskRequest(
            Title: "Фича штаба", Role: TaskRoles.Feature, SourceSessionId: session.Id,
            CreatedByHuman: false));
        ((ITeamRunState)_sessions).WithTeamState(session.Id, t => { t.FeatureId = epic.Id; return true; });
        return (_sessions.GetById(session.Id)!, backend);
    }

    // C1c (I5): стадия не хранится — читается через единый читатель (проекция от фазы,
    // открытых карточек, планирования и задач фичи). Швы — настоящие (конвенция вертикали).
    private TeamImplementStage ReadStage(Session stab) =>
        TeamStageReader.Read(stab.Id, stab.TeamImplement!, (ITeamHistoryStore)_sessions,
            (ITeamRunState)_sessions, _tasks, NullLogger.Instance);

    // Прямой путь публикации карточки — через каст ITeamHistoryStore, как в TeamWaveServiceTests.
    // Без EscalationRaiser: тест не зависит от нотификаций, проверяем только гашение.
    private async Task<TeamEscalation> PublishBlockerAsync(Session stabSession, string taskId, int wave = 1)
    {
        var card = new TeamEscalation
        {
            Kind = TeamEscalationKind.Blocker,
            Title = "Исполнитель застрял",
            Details = "нужна помощь",
            TaskId = taskId,
            Wave = wave,
            Actions = TeamEscalationActions.For(TeamEscalationKind.Blocker),
        };
        var stab = _sessions.GetById(stabSession.Id)!;
        await ((ITeamHistoryStore)_sessions).PublishTeamEscalationAsync(stab.Id, card);
        return card;
    }

    [Fact]
    public async Task TryResolveBlockerByFact_ГаситКарточкуБлокера()
    {
        var (stab, _) = await MakeStabAsync("resolve-basic");
        // Создаём задачу в штабе
        var task = _tasks.Create(stab.ProjectId, UserId, new CreateTaskRequest(
            Title: "Тест", Description: "", Assignee: TaskItemAssignee.Claude), null);
        // Имитация источника из штаба — без этого погашение не найдёт чат-штаб
        _tasks.Update(task.Id, new UpdateTaskRequest());

        // Публикуем открытую блокер-карточку
        await PublishBlockerAsync(stab, task.Id);
        ReadStage(stab).Should().Be(TeamImplementStage.AwaitingDecision);

        // Сигнал: имитация того, что штаб переписал задачу. Напрямую зовём единую точку
        var ok = await _sessions.TryResolveBlockerByFactAsync(stab.Id, task.Id, "штаб переписал задачу");
        ok.Should().BeTrue("открытая блокер-карточка должна быть погашена");

        var open = await _sessions.ListOpenEscalationsAsync(stab.Id);
        open.Should().BeEmpty("единственная открытая карточка — блокер — должна быть снята");
        ReadStage(stab).Should().NotBe(TeamImplementStage.AwaitingDecision);
    }

    // Ф-2.48: карточка блокера и плашка «ждёт вас» — один факт с двумя читателями. Гашение
    // карточки по факту оставляло ожидание задачи стоять: человек видел «ждёт вас» на странице
    // фичи при уже снятом блокере (тот же живой случай, что вне штаба).
    // Мутации: убрать ClearAwaitingHumanByFactAsync в цикле гашения — краснеет этот тест
    // (ожидание стоит); убрать в нём вещание ToTaskBoard — краснеет проверка события.
    [Fact]
    public async Task TryResolveBlockerByFact_ГаситКарточкуИОжиданиеЗадачи()
    {
        var (stab, _) = await MakeStabAsync("resolve-awaiting");
        var task = _tasks.Create(stab.ProjectId, UserId, new CreateTaskRequest(
            Title: "Тест", Description: "", Assignee: TaskItemAssignee.Claude), null);
        _tasks.Update(task.Id, new UpdateTaskRequest());
        await PublishBlockerAsync(stab, task.Id);

        // Ожидание стоит — тот же продюсер, что в бою: доклад-блокер (SetAwaitingHuman)
        _tasks.SetAwaitingHuman(task.Id, "Нужен доступ к репозиторию");
        _tasks.GetById(task.Id)!.AwaitingHumanSince.Should().NotBeNull("сценарий без ожидания проверку не проверяет");

        var before = _broadcaster.Owner.Count;
        var ok = await _sessions.TryResolveBlockerByFactAsync(stab.Id, task.Id, "штаб ответил исполнителю");
        ok.Should().BeTrue("открытая блокер-карточка должна быть погашена");

        var stored = _tasks.GetById(task.Id)!;
        stored.AwaitingHumanSince.Should().BeNull("снятие карточки по факту снимает и ожидание той же задачи");
        stored.AwaitingHumanReason.Should().BeNull("пара Since/Reason снимается целиком");

        // (predicate в expression tree — «is» с объявлением переменной в нём недопустим (CS8122),
        // поэтому приведение до Where)
        _broadcaster.Owner.Skip(before)
            .Select(m => m.Message as TaskChangedMessage)
            .Where(t => t != null && t.Action == "updated" && t.Task.Id == task.Id)
            .Should().HaveCount(1,
                "доска и страница фичи живут только по task_changed: молчаливое снятие оставило бы «ждёт вас»");
    }

    // R-Ф-2.48 (минор 2): окно «ожидание поднято во время гашения». Граница стора «Since <= at»
    // берётся в начале гашения (resolvedAt, TeamDecisionService.cs:825), а не в момент клира:
    // новый доклад, поднявший ожидание ПОКА гашение в пути, этим действием не снимается.
    // Окно держит гейт на рассылке закрытой карточки — единственном живом await гашения
    // активного чата (чтение и гашение карточки в аккумуляторе синхронны, SessionManager.cs:1842,
    // 1948; рассылка — TeamDecisionService.cs:848 → SessionStore.cs:907 → ISessionBroadcaster.ToSession):
    // метод уже прошёл resolvedAt и стоит до ClearAwaitingHumanByFactAsync; тест ставит
    // ожидание и отпускает гейт. Since > resolvedAt детерминирован.
    // Мутация: взять «at» в момент клира (DateTime.UtcNow в клире) — сторож снимет новое
    // ожидание, тест краснеет.
    [Fact]
    public async Task TryResolveBlockerByFact_ОжиданиеПоднятоеВоВремяГашенияОстаётся()
    {
        var (stab, _) = await MakeStabAsync("resolve-awaiting-during");
        var task = _tasks.Create(stab.ProjectId, UserId, new CreateTaskRequest(
            Title: "Тест", Description: "", Assignee: TaskItemAssignee.Claude), null);
        _tasks.Update(task.Id, new UpdateTaskRequest());
        await PublishBlockerAsync(stab, task.Id);

        // Сценарий именно про поднятие ВО время гашения: до вызова ожидания нет
        // (ожидание, стоящее до вызова, — случай теста выше).
        _tasks.GetById(task.Id)!.AwaitingHumanSince.Should().BeNull("тест про новое ожидание внутри гашения");

        _gated.ArmGate();
        var resolving = _sessions.TryResolveBlockerByFactAsync(stab.Id, task.Id, "штаб ответил исполнителю");
        // Синхронная часть (включая resolvedAt) уже отработала: гашение стоит на гейту
        // рассылки закрытой карточки — до ClearAwaitingHumanByFactAsync.
        resolving.IsCompleted.Should().BeFalse("гашение должно быть в окне: на рассылке закрытой карточки");

        // Тот самый новый доклад: ожидание поднимается, пока гашение в пути.
        _tasks.SetAwaitingHuman(task.Id, "исполник доложил снова во время гашения");
        var afterSet = _broadcaster.Owner.Count;

        _gated.ReleaseGate();
        var ok = await resolving;
        ok.Should().BeTrue("карточка всё равно должна быть погашена");

        var open = await _sessions.ListOpenEscalationsAsync(stab.Id);
        open.Should().BeEmpty("главный эффект вызова — карточка блокера — достигнут");

        var stored = _tasks.GetById(task.Id)!;
        stored.AwaitingHumanSince.Should().NotBeNull(
            "ожидание, поднятое во время гашения, этим действием не снимается: граница — resolvedAt, не момент клира");
        stored.AwaitingHumanReason.Should().Be("исполник доложил снова во время гашения");

        // Снятия не было — доска не должна получить ложного «updated» (переменные лямбды
        // не конфликтуют с outer-именами, см. комментарий про expression tree выше).
        _broadcaster.Owner.Skip(afterSet)
            .Select(m => m.Message as TaskChangedMessage)
            .Where(t => t != null && t.Action == "updated" && t.Task.Id == task.Id)
            .Should().BeEmpty("неснятое ожидание не объявляется снятым на доске");
    }

    [Fact]
    public async Task TryResolveBlockerByFact_ДвеОткрытыеКарточки_СтадияДержитсяДоСнятияВторой()
    {
        var (stab, _) = await MakeStabAsync("resolve-multi");
        var task1 = _tasks.Create(stab.ProjectId, UserId, new CreateTaskRequest(
            Title: "Тест1", Description: "", Assignee: TaskItemAssignee.Claude), null);
        _tasks.Update(task1.Id, new UpdateTaskRequest());
        var task2 = _tasks.Create(stab.ProjectId, UserId, new CreateTaskRequest(
            Title: "Тест2", Description: "", Assignee: TaskItemAssignee.Claude), null);
        _tasks.Update(task2.Id, new UpdateTaskRequest());

        // Две открытые блокер-карточки на РАЗНЫЕ задачи: стадия держится в AwaitingDecision,
        // пока обе решающие открыты
        await PublishBlockerAsync(stab, task1.Id);
        await PublishBlockerAsync(stab, task2.Id);

        // Первое гашение — есть ещё одна открытая блокер-карточка, стадия держится
        await _sessions.TryResolveBlockerByFactAsync(stab.Id, task1.Id, "первое");
        var openAfterFirst = await _sessions.ListOpenEscalationsAsync(stab.Id);
        openAfterFirst.Should().HaveCount(1, "вторая карточка блокера по task2 ещё открыта");
        ReadStage(stab).Should().Be(TeamImplementStage.AwaitingDecision);

        // Второе гашение — открытых решающих карточек больше нет, стадия возвращается
        await _sessions.TryResolveBlockerByFactAsync(stab.Id, task2.Id, "второе");
        var openAfterSecond = await _sessions.ListOpenEscalationsAsync(stab.Id);
        openAfterSecond.Should().BeEmpty();
        ReadStage(stab).Should().NotBe(TeamImplementStage.AwaitingDecision);
    }

    // Smoke L3: без открытой блокер-карточки TryAutoResolveTeamBlockerInternalAsync
    // выходит раньше — на `SessionManager.cs:6410` `if (openBlocker is null) return false;`.
    // Эта строка в фикс-коммите 02e375aa не менялась; и старый, и новый код возвращают
    // false. Тест НЕ покрывает фикс строки `:6427` (возврат реального результата гашения):
    // сценарий «карточка блокера в аккумуляторе есть, но _teamDecision.TryResolveBlockerByFactAsync
    // возвращает false» стабильным юнит-тестом не воспроизводится — подменить _teamDecision
    // без правок продакшн-кода нельзя (метод не virtual, нет ITeamDecisionService, Moq и
    // Castle DynamicProxy перехватывают только virtual). Сценарий практически достижим
    // только гонкой, и для неё тест-страж не нужен.
    [Fact]
    public async Task TryAutoResolveTeamBlocker_НетОткрытогоБлокера_ВозвращаетFalse()
    {
        var (stab, _) = await MakeStabAsync("auto-resolve-empty");
        // C1c (I5): стадия вычисляется — AwaitingDecision даёт открытая РЕШАЮЩАЯ карточка
        // (правило 1 проекции). Публикуем не-блокерную решающую карточку (ProductDecision):
        // гард стадии в TryAutoResolve… проходит, а блокера нет — гасить нечего.
        await ((ITeamHistoryStore)_sessions).PublishTeamEscalationAsync(stab.Id,
            new TeamEscalation
            {
                Kind = TeamEscalationKind.ProductDecision,
                Title = "Нужно продуктовое решение",
                Details = "два варианта",
                Actions = TeamEscalationActions.For(TeamEscalationKind.ProductDecision),
            });
        ReadStage(stab).Should().Be(TeamImplementStage.AwaitingDecision,
            "сценарий именно про гард блокера, а не гард стадии");

        // Никаких открытых блокер-карточек нет → метод должен вернуть false.
        var result = await _sessions.TryAutoResolveTeamBlockerAsync(stab.Id,
            "координатор шлёт <team:work>…</team>");
        result.Should().BeFalse("без открытой блокер-карточки гасить нечего");
    }

    // Smoke L3 (контр-кейс): после успешного гашения блокера второй вызов выходит на ту
    // же `SessionManager.cs:6410` — открытых блокеров больше нет. И старый, и новый код
    // возвращают false здесь. Тест фикс строки `:6427` так же не покрывает, как и первый
    // (см. комментарий выше). Оставляем как сторожа того, что повторный ход не навешивает
    // лишний `team:resolved`.
    [Fact]
    public async Task TryAutoResolveTeamBlocker_ПовторныйВызовПослеГашения_ВозвращаетFalse()
    {
        var (stab, _) = await MakeStabAsync("auto-resolve-second");
        var task = _tasks.Create(stab.ProjectId, UserId, new CreateTaskRequest(
            Title: "Тест", Description: "", Assignee: TaskItemAssignee.Claude), null);
        _tasks.Update(task.Id, new UpdateTaskRequest());

        await PublishBlockerAsync(stab, task.Id);
        ReadStage(stab).Should().Be(TeamImplementStage.AwaitingDecision);

        // Первый вызов: блокер есть, метод гасит и возвращает true
        var first = await _sessions.TryAutoResolveTeamBlockerAsync(stab.Id,
            "<team:work>продолжаем</team>");
        first.Should().BeTrue("блокер-карточка была открыта и должна быть снята");

        // Второй вызов: открытых блокеров больше нет
        var second = await _sessions.TryAutoResolveTeamBlockerAsync(stab.Id,
            "<team:work>продолжаем</team>");
        second.Should().BeFalse("открытых блокеров больше нет — повторного гашения не требуется");
    }

    [Fact]
    public async Task TryConsumeTeamWakeup_БлокерВПоследнейВолне4из4_БудитКоординатора()
    {
        // Квота пробуждений не должна отбивать блокер из-за исчерпания волн. Проверяем
        // отдельный счётчик WakeupsUsed — он у нас отдельный от лимита волн.
        // C1c (I5): номера волн не хранятся — факт «волны исчерпаны» выражается только
        // Budget.WavesUsed (счётчик бюджетной итерации), волновые поля удалены.
        var (stab, _) = await MakeStabAsync("wakeup-last-wave");
        ((ITeamRunState)_sessions).WithTeamState(stab.Id, t =>
        {
            t.Budget.WavesUsed = t.Budget.MaxWaves; // лимит волн выбран
            return true;
        });

        // Без срабатывания квоты пробуждений
        var result = _sessions.TryConsumeTeamWakeup(stab.Id);
        result.Allowed.Should().BeTrue("блокер должен доходить до координатора и при исчерпанных волнах");
        result.Reason.Should().BeNull();
    }

    [Fact]
    public async Task TryConsumeTeamWakeup_ОтбиваетПоWakeupsMaxed_ТекстПроПробуждения()
    {
        var (stab, _) = await MakeStabAsync("wakeup-stop");
        ((ITeamRunState)_sessions).WithTeamState(stab.Id, t =>
        {
            t.Budget.WakeupsUsed = t.Budget.MaxWakeups; // лимит пробуждений выбран
            return true;
        });

        var stopped = _sessions.TryConsumeTeamWakeup(stab.Id);
        stopped.Allowed.Should().BeFalse("пробуждения выбраны — отказ");
        stopped.Reason.Should().NotBeNull();

        // Проверка: текст причины — про пробуждения, а не про общий бюджет
        stopped.Reason.Should().Contain("срочных вызовов");
    }

    [Fact]
    public async Task TryConsumeTeamImplementRun_ОтказПоAwaitingDecisionТолькоЕслиЕстьНеблокер()
    {
        var (stab, _) = await MakeStabAsync("run-awaiting");
        var task = _tasks.Create(stab.ProjectId, UserId, new CreateTaskRequest(
            Title: "Тест", Description: "", Assignee: TaskItemAssignee.Claude), null);
        _tasks.Update(task.Id, new UpdateTaskRequest());

        // Только блокер — координатор сам снимает, гейт не должен отбивать
        await PublishBlockerAsync(stab, task.Id);

        var (verdict, reason) = _sessions.TryConsumeTeamImplementRun(stab.Id, UserId);
        // Cast через (int): два enum'а с одинаковыми значениями, см. комментарий ядра
        ((SessionManager.TeamRunQuota)(int)verdict).Should().Be(SessionManager.TeamRunQuota.Allowed,
            "в стадии AwaitingDecision с одним блокером координатор сам разбирается — запуск разрешён");
        reason.Should().BeNull();
    }

    [Fact]
    public async Task TryConsumeTeamImplementRun_ОтказПоНеблокеру_ТекстЧестный()
    {
        var (stab, _) = await MakeStabAsync("run-awaiting-nonblocker");
        // Не-блокер карточка — Stopped: кнопка «Остановить»
        var card = new TeamEscalation
        {
            Kind = TeamEscalationKind.Stopped,
            Title = "Практика остановлена",
            Details = "",
            Actions = TeamEscalationActions.For(TeamEscalationKind.Stopped),
        };
        await ((ITeamHistoryStore)_sessions).PublishTeamEscalationAsync(stab.Id, card);

        var (verdict, reason) = _sessions.TryConsumeTeamImplementRun(stab.Id, UserId);
        ((SessionManager.TeamRunQuota)(int)verdict).Should().Be(SessionManager.TeamRunQuota.Exhausted,
            "есть открытая не-блокер карточка — отказ");
        reason.Should().NotBeNull();
    }

    // S6 (фикс-волна): гейт запуска в стадии AwaitingDecision с ЕДИНСТВЕННОЙ открытой
    // карточкой-блокером отбивать не должен — координатор сам снимает блокер (см. контракт
    // выше «TryConsumeTeamImplementRun_ОтказПоAwaitingDecisionТолькоЕслиЕстьНеблокер»).
    // Раньше кейс прикрывался тем же тестом, что и не-блокер; в ревью `d9d95d53` Глеб
    // попросил отдельный кейс ради читаемости. Сторож sync-over-async (deadlock на
    // запросном потоке в xunit): в xunit нет SynchronizationContext — deadlock'а не будет
    // ни с прежним .GetAwaiter().GetResult(), ни с нынешним sync-швом
    // _history.GetOpenTeamEscalationsSync; покрывать тут нечего. Полезное в тесте —
    // ассерт «открытый блокер → Allowed».
    [Fact]
    public async Task TryConsumeTeamImplementRun_ОткрытыйБлокер_ЧестныйAllowed()
    {
        var (stab, _) = await MakeStabAsync("sync-over-async-blocker");
        var task = _tasks.Create(stab.ProjectId, UserId, new CreateTaskRequest(
            Title: "Тест", Description: "", Assignee: TaskItemAssignee.Claude), null);
        _tasks.Update(task.Id, new UpdateTaskRequest());

        await PublishBlockerAsync(stab, task.Id);
        ReadStage(stab).Should().Be(TeamImplementStage.AwaitingDecision);

        var (verdict, reason) = _sessions.TryConsumeTeamImplementRun(stab.Id, UserId);
        verdict.Should().Be(SessionManager.TeamRunQuota.Allowed,
            "блокер — единственная открытая карточка, координатор сам разбирается, запуск разрешён");
        reason.Should().BeNull();
    }

    [Fact]
    public async Task ОтветСообщением_ГаситОткрытуюКарточкуБлокера()
    {
        var (stab, _) = await MakeStabAsync("message-resolves");
        var task = _tasks.Create(stab.ProjectId, UserId, new CreateTaskRequest(
            Title: "Тест", Description: "", Assignee: TaskItemAssignee.Claude), null);
        _tasks.Update(task.Id, new UpdateTaskRequest());

        await PublishBlockerAsync(stab, task.Id);

        // Ответ человека сообщением (ResumeTeamFromDecisionOnUserInput) — приватный
        // метод ядра, проверяем через рефлексию — единственный путь, раз он private
        var method = typeof(SessionManager).GetMethod("ResumeTeamFromDecisionOnUserInput",
            System.Reflection.BindingFlags.NonPublic | System.Reflection.BindingFlags.Instance)!;
        var entryField = typeof(SessionManager).GetProperty("_sessions",
            System.Reflection.BindingFlags.NonPublic | System.Reflection.BindingFlags.Instance)!;
        var entryDict = (System.Collections.IDictionary)entryField.GetValue(_sessions)!;
        var sessionEntry = entryDict[stab.Id]!;
        var resumeResult = method.Invoke(_sessions, [stab.Id, sessionEntry]);
        if (resumeResult is not Task resumeTask)
            throw new InvalidOperationException(
                $"ResumeTeamFromDecisionOnUserInput вернул {resumeResult?.GetType().Name ?? "null"}, ожидался Task");
        await resumeTask;

        var open = await _sessions.ListOpenEscalationsAsync(stab.Id);
        open.Should().BeEmpty("ответ сообщением гасит открытую карточку блокера");
        ReadStage(stab).Should().NotBe(TeamImplementStage.AwaitingDecision);
    }

    // Парсер маркера: вне код-блока маркер активен, внутри — нет (это цитата)
    [Fact]
    public void ParseResolvedMarker_ВнеКодБлока_ВозвращаетСуть()
    {
        var text = "Координатор снял блокер. <team:resolved>задача переписана</team>";
        var note = TeamProtocolMarkers.ParseResolvedMarker(text);
        note.Should().Be("задача переписана");
    }

    [Fact]
    public void ParseResolvedMarker_ВКодБлоке_ЦитатаНеСрабатывает()
    {
        var text = "Для справки: `<team:resolved>пример</team>` — синтаксис маркера.";
        var note = TeamProtocolMarkers.ParseResolvedMarker(text);
        note.Should().BeNull("маркер внутри кода — это цитата протокола, а не активный вызов");
    }

    [Fact]
    public void ParseResolvedMarker_ЗакрытиеПоИмениТерпится()
    {
        // XML-привычка модели — закрывает тег по имени вместо </team:resolved>
        var text = "Готово. <team:resolved>блокер снят</team:resolved>";
        var note = TeamProtocolMarkers.ParseResolvedMarker(text);
        note.Should().Be("блокер снят");
    }

    [Fact]
    public void StripTeamProtocolMarkers_ВырезаетResolvedКакИПрочие()
    {
        var text = "Текст. <team:resolved>суть</team> Хвост.";
        var stripped = TeamProtocolMarkers.StripTeamProtocolMarkers(text);
        stripped.Should().NotContain("team:resolved");
        stripped.Should().NotContain("суть");
        stripped.Should().Contain("Текст.");
        stripped.Should().Contain("Хвост.");
    }

    // === Волна 1 team-blocker-honest: тесты S3 (проводка сигналов через настоящие точки входа) ===

    // M1 (фикс-волна): бюджет ВСЕГДА проверяется в гейте запуска — даже в стадии
    // AwaitingDecision. Раньше ветка `else if (Stage == AwaitingDecision) reason = null;`
    // съедала следующий `else` с Budget.ExceededReason() и RunsUsed уходил за MaxRuns
    // без отказа. Закрепляем: принудительно выставляем исчерпанный бюджет в стадии
    // AwaitingDecision — гейт должен дать Exhausted с reason про бюджет, а не про
    // «ждёт решения».
    [Fact]
    public async Task TryConsumeTeamImplementRun_БюджетИсчерпанВAwaitingDecision_Отбивает()
    {
        var (stab, _) = await MakeStabAsync("m1-budget-awaiting");
        // C1c (I5): стадия вычисляется — AwaitingDecision даёт открытая решающая карточка.
        // Бюджет исчерпан в стадии «ждёт решения» — тот же сценарий, что и раньше.
        var task = _tasks.Create(stab.ProjectId, UserId, new CreateTaskRequest(
            Title: "Тест", Description: "", Assignee: TaskItemAssignee.Claude), null);
        _tasks.Update(task.Id, new UpdateTaskRequest());
        await PublishBlockerAsync(stab, task.Id);
        ReadStage(stab).Should().Be(TeamImplementStage.AwaitingDecision,
            "сценарий именно про стадию «ждёт решения», а не про любую стадию");
        ((ITeamRunState)_sessions).WithTeamState(stab.Id, t =>
        {
            t.Budget.MaxRuns = 3;
            t.Budget.RunsUsed = 3; // уже на потолке
            return true;
        });

        var (verdict, reason) = _sessions.TryConsumeTeamImplementRun(stab.Id, UserId);
        ((SessionManager.TeamRunQuota)(int)verdict).Should()
            .Be(SessionManager.TeamRunQuota.Exhausted,
                "бюджет проверяется всегда — даже в стадии «ждёт решения»");
        reason.Should().NotBeNull();
        reason.Should().Contain("запуск", "текст отказа говорит про исчерпание запусков");
    }

    // M2 (фикс-волна): отказ гейта не должен двигать счётчики бюджета. Раньше
    // RunsUsed/TasksUsed инкрементировались ДО проверки открытых карточек, и пять
    // отказов подряд жгли пять единиц впустую. Закрепляем: после Stopped-отказа
    // счётчики остаются как есть.
    [Fact]
    public async Task TryConsumeTeamImplementRun_ОтказНеДвигаетСчётчики_ВозвратКвотыНеНужен()
    {
        var (stab, _) = await MakeStabAsync("m2-no-burn");
        ((ITeamRunState)_sessions).WithTeamState(stab.Id, t =>
        {
            t.Stopped = true;
            t.Budget.RunsUsed = 5;
            t.Budget.TasksUsed = 7;
            return true;
        });

        // Отказ по «практика остановлена» — гейт НЕ должен списать счётчики.
        // Гоняем пять отказов подряд: бюджет не должен «сгореть» впустую.
        for (var i = 0; i < 5; i++)
        {
            var (verdict, _) = _sessions.TryConsumeTeamImplementRun(stab.Id, UserId);
            ((SessionManager.TeamRunQuota)(int)verdict).Should()
                .Be(SessionManager.TeamRunQuota.Exhausted);
        }
        var after = _sessions.GetById(stab.Id)!.TeamImplement!.Budget;
        after.RunsUsed.Should().Be(5, "отказы по Stopped не списывают RunsUsed");
        after.TasksUsed.Should().Be(7, "отказы по Stopped не списывают TasksUsed");
    }

    // M3 (фикс-волна, ветка resolvedByStaff): ResolutionNote, записанный в
    // TryResolveBlockerByFactAsync, должен пережить перечитывание истории после F5
    // (или рестарта). Раньше запись шла отдельным MutateCardAsync у активного чата,
    // который ходил через диск и затирался ближайшим снимком Accumulator-а. Теперь
    // Set+ChosenActionId+ResolutionNote идут одним вызовом ResolveEscalationAsync,
    // и снимок консистентно заливает их на диск.
    [Fact]
    public async Task TryResolveBlockerByFact_ResolutionNoteПереживаетПеречитываниеИзИстории()
    {
        var (stab, _) = await MakeStabAsync("m3-staff");
        var task = _tasks.Create(stab.ProjectId, UserId, new CreateTaskRequest(
            Title: "Блокер-задача", Description: "", Assignee: TaskItemAssignee.Claude), null);
        // Update нужен, чтобы SourceSessionId инициализировался текущей сессией
        _tasks.Update(task.Id, new UpdateTaskRequest());
        var blocker = await PublishBlockerAsync(stab, task.Id);
        ReadStage(stab).Should().Be(TeamImplementStage.AwaitingDecision);

        // Сигнал: прямая ветка resolvedByStaff (та, что ходят tasks_update/tasks_complete/
        // tasks_run_executor через FireResolveBlockerByTask). Сейчас зовём единую точку.
        var ok = await _sessions.TryResolveBlockerByFactAsync(
            stab.Id, task.Id, "штаб переписал задачу — подпись должна остаться");
        ok.Should().BeTrue();

        // Сейчас карточка погашена и её нет в OpenEscalationsAsync — перечитываем
        // непосредственно из истории.
        var fromHistory = await _sessions.ListOpenEscalationsAsync(stab.Id);
        fromHistory.Should().BeEmpty("карточка погашена");

        // Прямой путь: у активного чата карточки живут в Accumulator, не на диске —
// ClaudeSessionId у только что созданного чата ещё null. Accumulator — публичное поле.
        var dict = MakeSessionEntryDict();
        var entry0 = dict[stab.Id]!;
        var accField = entry0.GetType().GetField("Accumulator",
            System.Reflection.BindingFlags.Public | System.Reflection.BindingFlags.Instance)!;
        var acc = accField!.GetValue(entry0)!;
        var storedAll = (System.Collections.Generic.List<StoredMessage>)acc.GetType()
            .GetMethod("GetAll")!.Invoke(acc, null)!;
        var entry = storedAll.OfType<StoredTeamEscalationMessage>()
            .FirstOrDefault(m => m.EscalationId == blocker.Id);
        entry.Should().NotBeNull("карточка осталась в истории с подписью");
        entry!.Escalation.Resolved.Should().BeTrue();
        entry.Escalation.ChosenActionId.Should().Be("resolvedByStaff");
        entry.Escalation.ResolutionNote.Should().Be("штаб переписал задачу — подпись должна остаться");
    }

    // M3 (фикс-волна, ветка message): тот же контракт для пути «Ответ сообщением» —
    // текст человека из «ждёт решения» тоже должен оставить ResolutionNote в истории.
    // ResumeTeamFromDecisionOnUserInput приватный — идём через reflection, чтобы
    // проверить проводку сигнала, а не только прямую точку гашения.
    [Fact]
    public async Task ОтветСообщением_ResolutionNoteТожеПереживаетПеречитываниеИзИстории()
    {
        var (stab, _) = await MakeStabAsync("m3-message");
        var task = _tasks.Create(stab.ProjectId, UserId, new CreateTaskRequest(
            Title: "Блокер-msg", Description: "", Assignee: TaskItemAssignee.Claude), null);
        _tasks.Update(task.Id, new UpdateTaskRequest());
        var blocker = await PublishBlockerAsync(stab, task.Id);
        ReadStage(stab).Should().Be(TeamImplementStage.AwaitingDecision);

        // Приватный метод SessionManager.ResumeTeamFromDecisionOnUserInput через reflection
        var method = typeof(SessionManager).GetMethod("ResumeTeamFromDecisionOnUserInput",
            System.Reflection.BindingFlags.NonPublic | System.Reflection.BindingFlags.Instance)!;
        var entryDict = MakeSessionEntryDict();
        var sessionEntryObj = entryDict[stab.Id]!;
        var resumeResult = method.Invoke(_sessions, [stab.Id, sessionEntryObj]);
        if (resumeResult is not Task resumeTask)
            throw new InvalidOperationException(
                $"ResumeTeamFromDecisionOnUserInput вернул {resumeResult?.GetType().Name ?? "null"}, ожидался Task");
        await resumeTask;

        // Карточка блокера погашена, ResolutionNote == "Ответ сообщением"
        var dict2 = MakeSessionEntryDict();
        var entry2 = dict2[stab.Id]!;
        var accField2 = entry2.GetType().GetField("Accumulator",
            System.Reflection.BindingFlags.Public | System.Reflection.BindingFlags.Instance)!;
        var acc2 = accField2!.GetValue(entry2)!;
        var storedAll2 = (System.Collections.Generic.List<StoredMessage>)acc2.GetType()
            .GetMethod("GetAll")!.Invoke(acc2, null)!;
        var entry = storedAll2.OfType<StoredTeamEscalationMessage>()
            .FirstOrDefault(m => m.EscalationId == blocker.Id);
        entry.Should().NotBeNull();
        entry!.Escalation.Resolved.Should().BeTrue();
        entry.Escalation.ChosenActionId.Should().Be("message");
        entry.Escalation.ResolutionNote.Should().Be("Ответ сообщением");
    }

    // S5 (фикс-волна): ответ сообщением гасит только карточки, чьё решение по сути
    // есть текст (Blocker/TaskFailed/PlanDeviation/CheckFailed/ProductDecision). НЕ
    // гасит BudgetExhausted/WaveGate/Stopped — их кнопка делает серверное действие
    // (поднять потолки, раздать волну, снять Стоп), которого текст не заменит. Без
    // этой проверки у человека терялась кнопка «Добавить бюджет» карточки BudgetExhausted.
    [Fact]
    public async Task ОтветСообщением_ГаситТолькоТекстовыеКарточки_BudgetExhaustedОстаётся()
    {
        var (stab, _) = await MakeStabAsync("s5-message-extinguish");
        var task = _tasks.Create(stab.ProjectId, UserId, new CreateTaskRequest(
            Title: "Блокер-s5", Description: "", Assignee: TaskItemAssignee.Claude), null);
        _tasks.Update(task.Id, new UpdateTaskRequest());

        // Открываем две решающие карточки разом: текстовую (Blocker) и нетекстовую (BudgetExhausted)
        await PublishBlockerAsync(stab, task.Id);
        var budgetCard = new TeamEscalation
        {
            Kind = TeamEscalationKind.BudgetExhausted,
            Title = "Бюджет исчерпан",
            Details = "запусков не осталось",
            Actions = TeamEscalationActions.For(TeamEscalationKind.BudgetExhausted),
        };
        await ((ITeamHistoryStore)_sessions).PublishTeamEscalationAsync(stab.Id, budgetCard);

        // Сообщение из AwaitingDecision
        var method = typeof(SessionManager).GetMethod("ResumeTeamFromDecisionOnUserInput",
            System.Reflection.BindingFlags.NonPublic | System.Reflection.BindingFlags.Instance)!;
        var entryDict = MakeSessionEntryDict();
        var sessionEntryObj = entryDict[stab.Id]!;
        var resumeResult = method.Invoke(_sessions, [stab.Id, sessionEntryObj]);
        if (resumeResult is not Task resumeTask)
            throw new InvalidOperationException(
                $"ResumeTeamFromDecisionOnUserInput вернул {resumeResult?.GetType().Name ?? "null"}, ожидался Task");
        await resumeTask;

        var open = await _sessions.ListOpenEscalationsAsync(stab.Id);
        // BudgetExhausted остаётся открытой — её кнопка «Добавить бюджет» единственный
        // способ поднять потолки, поэтому сообщение её НЕ гасит
        open.Should().Contain(c => c.Id == budgetCard.Id);
        // Текстовые карточки (Blocker) по тексту человека гасятся
        open.Should().NotContain(c => c.Kind == TeamEscalationKind.Blocker);
    }

    // M4 (фикс-волна): маркер <team:resolved> НЕ ДОЛЖЕН прерывать разбор других маркеров.
    // В одном ходу координатор может снять блокер И попросить решение — карточка
    // развилки должна тоже появиться. Раньше return под resolved глотал всё, что после
    // него в turnText. Закрепляем: комбинации (resolved + escalate) и (resolved + work)
    // оба обрабатываются, блокер-карточка гасится.
    [Fact]
    public async Task HandleTeamTurnEnd_ResolvedИEscalate_ОбаОбрабатываются()
    {
        var (stab, _) = await MakeStabAsync("m4-resolved-escalate");
        // Реальная задача (taskId not null) — блокер-карточка погасится маркером resolved
        var task = _tasks.Create(stab.ProjectId, UserId, new CreateTaskRequest(
            Title: "Блокер-m4", Description: "", Assignee: TaskItemAssignee.Claude), null);
        _tasks.Update(task.Id, new UpdateTaskRequest());
        var blocker = await PublishBlockerAsync(stab, task.Id);
        ReadStage(stab).Should().Be(TeamImplementStage.AwaitingDecision);

        var coord = (ClaudeHomeServer.Services.Team.TeamTurnCompletionService)
            typeof(SessionManager).GetField("_teamTurnCompletion",
                System.Reflection.BindingFlags.NonPublic | System.Reflection.BindingFlags.Instance)!
                .GetValue(_sessions)!;
        var text = "Снял блокер. <team:resolved>задача решена</team> Нужно решение по другой теме. " +
                   "<escalate:deviation>тест отклонения</escalate>";
        await coord.HandleTeamTurnEndAsync(stab.Id, text, failed: false);

        // Карточка блокера должна быть погашена по resolved-маркеру
        var openBlockers = await _sessions.ListOpenEscalationsAsync(stab.Id);
        openBlockers.Should().NotContain(c => c.Id == blocker.Id && c.Kind == TeamEscalationKind.Blocker,
            "resolved-маркер должен погасить блокер до того, как escalate опубликует своё");
        // И новая карточка эскалации появилась
        var openAll = await _sessions.ListOpenEscalationsAsync(stab.Id);
        openAll.Should().Contain(c => c.Kind == TeamEscalationKind.PlanDeviation,
            "и escalate-маркер отработал — карточка опубликована");
    }

    [Fact]
    public async Task HandleTeamTurnEnd_ResolvedИWork_ОбаОбрабатываются()
    {
        var (stab, _) = await MakeStabAsync("m4-resolved-work");
        // Реальная задача — блокер-карточка погасится маркером resolved
        var task = _tasks.Create(stab.ProjectId, UserId, new CreateTaskRequest(
            Title: "Блокер-m4w", Description: "", Assignee: TaskItemAssignee.Claude), null);
        _tasks.Update(task.Id, new UpdateTaskRequest());
        var blocker = await PublishBlockerAsync(stab, task.Id);
        ReadStage(stab).Should().Be(TeamImplementStage.AwaitingDecision);

        var coord = (ClaudeHomeServer.Services.Team.TeamTurnCompletionService)
            typeof(SessionManager).GetField("_teamTurnCompletion",
                System.Reflection.BindingFlags.NonPublic | System.Reflection.BindingFlags.Instance)!
                .GetValue(_sessions)!;
        var text = "Снял блокер. <team:resolved>переписал задачу</team> А вот новая вводная: " +
                   "<team:work>доделать форму поиска</team>";
        // Plan-режим обязателен для StartTeamWorkAsync — иначе вызов уйдёт в тишину
        await coord.HandleTeamTurnEndAsync(stab.Id, text, failed: false);

        var openBlockers = await _sessions.ListOpenEscalationsAsync(stab.Id);
        openBlockers.Should().NotContain(c => c.Id == blocker.Id && c.Kind == TeamEscalationKind.Blocker,
            "resolved-маркер снимает блокер ДО того, как team:work попытается стартовать");
    }

    // S2 (фикс-волна): сигнал «штаб переписал задачу» гасит блокер ТОЛЬКО когда
    // вызывающая сессия сама — штаб (caller == task.SourceSessionId). Из чата исполнителя
    // правка задачи не должна гасить карточку человека. Проверяем чистую функцию —
    // отдельно от FireResolveBlockerByTask, чтобы не поднимать TasksToolset с его
    // девятью DI-зависимостями только ради проверки контракта (TasksToolset вызывает
    // этот helper из обоих мест: tasks_update/tasks_complete/tasks_run_executor).
    [Fact]
    public void ShouldExtinguishBlocker_CallerРавенSource_Гасит()
    {
        var task = new TaskItem
        {
            Id = "t1",
            OwnerId = UserId,
            SourceSessionId = "stab-1",
            Title = "T",
            Status = TaskItemStatus.InProgress,
            Priority = TaskItemPriority.Medium,
        };
        TasksToolset.ShouldExtinguishBlocker(task, "stab-1").Should().BeTrue(
            "штаб-сессия как caller гасит блокер по своей задаче");
    }

    [Fact]
    public void ShouldExtinguishBlocker_CallerНеРавенSource_НеГасит()
    {
        var task = new TaskItem
        {
            Id = "t1",
            OwnerId = UserId,
            SourceSessionId = "stab-1",
            Title = "T",
            Status = TaskItemStatus.InProgress,
            Priority = TaskItemPriority.Medium,
        };
        // caller = executor session — не должен гасить карточку штаба
        TasksToolset.ShouldExtinguishBlocker(task, "executor-2").Should().BeFalse(
            "правка задачи из чата исполнителя НЕ гасит блокер-карточку штаба");
        TasksToolset.ShouldExtinguishBlocker(task, "").Should().BeFalse("пустой caller — защита");
    }

    // ─── PublishTeamEscalationAsync → TaskTitle (волна 1 team-blocker-honest, дефект 1430b732) ───
    // Карточка блокера едет в WS-событии team_escalation (и в историю) с плоским полем
    // taskTitle. Подпись диалога снятия «Задача «X» будет закрыта как снятая» опирается
    // на taskTitle — иначе подставляется заголовок карточки («Исполнитель застрял: …»),
    // и человек не видит, какую задачу закрывает. Мутация для проверки: убрать резолв
    // _sessions.GetTaskTitle?.Invoke(tid) в PublishTeamEscalationAsync — тест сразу
    // падает на null в задаче и в broadcast'е.

    [Fact]
    public async Task PublishTeamEscalation_ПодтягиваетTaskTitleИзСтораЗадач()
    {
        var (stab, _) = await MakeStabAsync("task-title");
        var task = _tasks.Create(stab.ProjectId, UserId,
            new CreateTaskRequest(Title: "Подготовить отчёт о шабаше"));
        _tasks.Update(task.Id, new UpdateTaskRequest());  // привязка SourceSessionId

        var blocker = await PublishBlockerAsync(stab, task.Id);

        blocker.TaskTitle.Should().Be("Подготовить отчёт о шабаше",
            "штаб обязан подтянуть название задачи — иначе подпись диалога снятия врёт");

        // Проверка wire-сообщения: фронт получит TaskTitle и подставит в подпись.
        // В Session два сообщения: TeamEscalationMessage и TeamImplementMessage
        // (PublishTeamEscalationAsync после смены стадии транслирует снимок режима).
        _broadcaster.Clear();
        await ((ITeamHistoryStore)_sessions).PublishTeamEscalationAsync(stab.Id, new TeamEscalation
        {
            Kind = TeamEscalationKind.Blocker,
            Title = "Застрял",
            Details = "нужна помощь",
            TaskId = task.Id,
            Wave = 1,
            Actions = TeamEscalationActions.For(TeamEscalationKind.Blocker),
        });
        var msg = _broadcaster.Session
            .Select(t => t.Message).OfType<TeamEscalationMessage>().Single();
        msg.TaskTitle.Should().Be("Подготовить отчёт о шабаше");
    }

    [Fact]
    public async Task PublishTeamEscalation_ЗадачаУдаленаTaskTitleОстаётсяNull()
    {
        // null для удалённой задачи — фронт падает обратно на заголовок карточки,
        // не падает. Проверяем деградацию, а не молчаливое враньё.
        var (stab, _) = await MakeStabAsync("task-title-deleted");
        var blocker = await PublishBlockerAsync(stab, "missing-task-id");

        blocker.TaskTitle.Should().BeNull("удалённая задача — null, не пустой title");
    }

    // W4-HOLD-I (контракт §1 :183): блокер по задаче удержанной фичи — карточка в штабе
    // остаётся, координатор не будится: пробуждение во время паузы пустое, квота не
    // расходуется. Мутация: убрать paused-ветку в ReportBlockerAsync — первое утверждение
    // краснеет (квота будет списана).
    [Fact]
    public async Task ReportBlocker_HoldFeature_КоординаторНеПробуждается()
    {
        var (stab, _) = await MakeStabAsync("blocker-hold");
        var epic = _tasks.Create(stab.ProjectId, UserId,
            new CreateTaskRequest("Фича на паузе", Role: TaskRoles.Feature));
        var step = _tasks.Create(stab.ProjectId, UserId,
            new CreateTaskRequest("Шаг удержанной фичи", Role: TaskRoles.Step, FeatureId: epic.Id));
        _tasks.SetHold(epic.Id, FeatureHoldReasons.Manual);

        var child = await _sessions.CreateAsync(stab.ProjectId!, ClaudeMode.Auto,
            name: "Задача: шаг", taskId: step.Id);
        _sessions.SetParent(child.Id, stab.Id, UserId);

        var r = await _sessions.ReportBlockerAsync(child.Id, "застрял на паузе", UserId);

        r.Should().BeOneOf(ReportUpResult.Delivered, ReportUpResult.Queued);
        _sessions.GetById(stab.Id)!.TeamImplement!.Budget.WakeupsUsed.Should().Be(0,
            "фича на паузе — координатор не будится, платное пробуждение не расходуется");
        (await _sessions.GetHistoryAsync(stab.Id)).OfType<Protocol.StoredUserMessage>().Should()
            .Contain(m => m.Text.Contains("застрял на паузе"), "сам доклад терять нельзя");
        // R-HOLD-I (мейор): «карточка Blocker при паузе доходит до штаба» — assert на саму
        // карточку, а не только на текст в ленте: человек видит причину молчания карточкой.
        // Мутация: убрать публикацию карточки в paused-ветке ReportBlockerAsync — краснеет.
        var open = await _sessions.ListOpenEscalationsAsync(stab.Id);
        open.Should().Contain(c => c.Kind == TeamEscalationKind.Blocker && c.TaskId == step.Id,
            "доклад при паузе становится карточкой Blocker в штабе с TaskId шага");
    }

    // R-HOLD-I (минор): «пауза ≠ черновик». IsPaused — только manual/queue (FeatureProjector),
    // hold с причиной вне словаря — черновик, не пауза: доклад идёт обычным путём и будит
    // координатора. Мутация: IsPaused → «любой hold» — тест краснеет (wakeups 0).
    [Fact]
    public async Task ReportBlocker_HoldСПричинойВнеСловаря_НеПауза_КоординаторПробуждается()
    {
        var (stab, _) = await MakeStabAsync("blocker-unknown-reason");
        var epic = _tasks.Create(stab.ProjectId, UserId,
            new CreateTaskRequest("Фича с hold вне словаря", Role: TaskRoles.Feature));
        var step = _tasks.Create(stab.ProjectId, UserId,
            new CreateTaskRequest("Шаг черновика", Role: TaskRoles.Step, FeatureId: epic.Id));
        // SetHold причину не фильтрует (валидация — на стороне REST): «stale» вне словаря
        // FeatureHoldReasons → черновик, не пауза.
        _tasks.SetHold(epic.Id, "stale");
        _tasks.FeatureIsPaused(step).Should().BeFalse("hold с причиной вне словаря — не пауза");

        var child = await _sessions.CreateAsync(stab.ProjectId!, ClaudeMode.Auto,
            name: "Задача: шаг", taskId: step.Id);
        _sessions.SetParent(child.Id, stab.Id, UserId);

        var r = await _sessions.ReportBlockerAsync(child.Id, "застрял на черновике", UserId);
        r.Should().BeOneOf(ReportUpResult.Delivered, ReportUpResult.Queued);
        _sessions.GetById(stab.Id)!.TeamImplement!.Budget.WakeupsUsed.Should().Be(1,
            "черновик — не пауза: доклад идёт обычным путём пробуждения, квота расходуется");
    }

    // R-HOLD-I (минор): реестр задач — обязательная зависимость разбора хода. Без него
    // гейт паузы не «молча выключается», а падает сразу: молчание докладчика при живой
    // паузе выглядит как зависание, тихая деградация опаснее явного отказа.
    [Fact]
    public async Task ReportBlocker_БезРеестраЗадач_FailFast()
    {
        var decision = typeof(SessionManager).GetField("_teamDecision",
            System.Reflection.BindingFlags.NonPublic | System.Reflection.BindingFlags.Instance)!
            .GetValue(_sessions)!;
        var bare = new ClaudeHomeServer.Services.Team.TeamTurnCompletionService(
            _sessions, _sessions, _sessions, _sessions,
            (ClaudeHomeServer.Services.Team.TeamDecisionService)decision,
            NullLogger<ClaudeHomeServer.Services.Team.TeamTurnCompletionService>.Instance, null);
        Func<Task> act = () => bare.ReportBlockerAsync("any-session", "застрял", UserId);
        await act.Should().ThrowAsync<InvalidOperationException>();
    }

    // ─── AR1 (пункт а): кнопка «Разрешить» по карточке PlanDeviation ───
    //
    // Инцидент (чат фичи 95956633): после «Разрешить» координатор доложил
    // «перепланирование запущено», а плана не было — серверного входа в перепланирование
    // нет, всё зависело от маркера <team:work> координатора. Теперь: без активной волны
    // «Разрешить» входит в перепланирование на сервере (путь editRest); при активной
    // волне — как раньше (текстовый ход). Чат держим «занятым»: служебные ходы встают
    // в очередь (GetPending), а не уходят в реальный CLI — текст читаем оттуда.

    private async Task<TeamEscalation> PublishPlanDeviationCardAsync(Session stab)
    {
        var card = new TeamEscalation
        {
            Kind = TeamEscalationKind.PlanDeviation,
            Title = "Работа выходит за план",
            Details = "исполнитель отклонился от плана",
            Actions = TeamEscalationActions.For(TeamEscalationKind.PlanDeviation),
        };
        await ((ITeamHistoryStore)_sessions).PublishTeamEscalationAsync(stab.Id, card);
        return card;
    }

    // Чат-штаб без волны и без плана: фаза сбрасывается в None (стадия Idle) — как
    // в TeamPlanOnceTests, свежий режим стартует в фазе Interview.
    private async Task<Session> MakeIdleStabAsync(string name)
    {
        var (stab, _) = await MakeStabAsync(name);
        ((ITeamRunState)_sessions).WithTeamState(stab.Id, t =>
        {
            t.Phase = TeamImplementPhase.None;
            return true;
        });
        _sessions.GetById(stab.Id)!.Status = SessionStatus.Working;
        return stab;
    }

    // I1: «Разрешить» без активной волны (рознанных незакрытых step-задач — 0)
    // входит в перепланирование на сервере — путь editRest: фаза Interview,
    // карточка NeedsClarification, ход координатору с просьбой задать вопросы.
    // Мутация «убрать ветку allow» → красный: карточка не поднята, фазы нет,
    // в очереди ход «Продолжай с этого места» вместо интервью.
    [Fact]
    public async Task Разрешить_БезАктивнойВолны_ВходитВПерепланирование()
    {
        var stab = await MakeIdleStabAsync("allow-replan");
        ReadStage(stab).Should().Be(TeamImplementStage.Idle, "arrange: волны нет, фаза сброшена");
        var card = await PublishPlanDeviationCardAsync(stab);

        var ok = await _sessions.RespondTeamEscalationAsync(stab.Id, card.Id, "allow", userId: UserId);

        ok.Should().BeTrue();
        (await _sessions.ListOpenEscalationsAsync(stab.Id))
            .Should().ContainSingle(c => c.Kind == TeamEscalationKind.NeedsClarification,
                "серверный вход в перепланирование поднимает карточку уточнений сам");
        _sessions.GetById(stab.Id)!.TeamImplement!.Phase
            .Should().Be(TeamImplementPhase.Interview, "перепланирование начинается с интервью");
        var turns = _sessions.GetPending(stab.Id).Select(m => m.Text).ToList();
        turns.Should().Contain(t => t.Contains("человек разрешил выход за план"),
            "координатору уходит ход с причиной возврата в интервью");
        turns.Should().NotContain(t => t.Contains("Продолжай с этого места"),
            "перепланирование заменяет общий ход-решение, а не дублирует его");
    }

    // Активная волна (рознанная незакрытая step-задача): «Разрешить» ведёт себя как
    // раньше — текстовый ход в общем хвосте, перепланирование не начинается.
    // Мутация «снять проверку HasOpenWave» → красный: вместо «Продолжай»
    // появляется вход в интервью.
    [Fact]
    public async Task Разрешить_ПриАктивнойВолнеКакРаьше_ТекстовыйХод()
    {
        var stab = await MakeIdleStabAsync("allow-active-wave");
        var epic = _tasks.GetById(stab.TeamImplement!.FeatureId!)!;
        // Незакрытая step-задача фичи, привязанная к штабу — активная волна
        // (единый читатель: ReadWave видит её как открытый уровень).
        var step = _tasks.Create(stab.ProjectId, UserId, new CreateTaskRequest(
            Title: "Шаг волны", Role: TaskRoles.Step, FeatureId: epic.Id,
            SourceSessionId: stab.Id, CreatedByHuman: false));
        TeamStageReader.ReadWave(stab.Id, stab.TeamImplement, _tasks)
            .HasOpenWave.Should().BeTrue("arrange: волна активна");
        var card = await PublishPlanDeviationCardAsync(stab);

        var ok = await _sessions.RespondTeamEscalationAsync(stab.Id, card.Id, "allow", userId: UserId);

        ok.Should().BeTrue();
        _sessions.GetById(stab.Id)!.TeamImplement!.Phase.Should().NotBe(TeamImplementPhase.Interview,
            "в волне перепланирование не начинается — исполнитель разрешён выйти за план");
        (await _sessions.ListOpenEscalationsAsync(stab.Id))
            .Should().BeEmpty("карточка погашена, ничего нового не поднято");
        _sessions.GetPending(stab.Id).Select(m => m.Text)
            .Should().Contain(t => t.Contains("Продолжай с этого места"),
                "общий хвост: координатор получает текстовый ход-решение, как и раньше");
    }

    // I2/c3: два ОДНОВРЕМЕННЫХ allow по одной карточке — CAS ResolveEscalationAsync
    // пропускает один: ровно один true, один false; EnterInterviewAsync (его видимые
    // следствия — карточка уточнений и ход) отработан ровно один раз.
    // Мутация «пропускать повтор по карточке» → красный: два входа, два хода.
    [Fact]
    public async Task Разрешить_ПараллельныеВызовы_ОдинВходОдинОтказ()
    {
        var stab = await MakeIdleStabAsync("allow-race");
        var card = await PublishPlanDeviationCardAsync(stab);

        var results = await Task.WhenAll(
            _sessions.RespondTeamEscalationAsync(stab.Id, card.Id, "allow", userId: UserId),
            _sessions.RespondTeamEscalationAsync(stab.Id, card.Id, "allow", userId: UserId));

        results.Should().BeEquivalentTo(new[] { true, false },
            "CAS по карточке: один вызов выиграл, второй отклонён");
        (await _sessions.ListOpenEscalationsAsync(stab.Id))
            .Should().ContainSingle(c => c.Kind == TeamEscalationKind.NeedsClarification,
                "вход в перепланирование ровно один");
        _sessions.GetPending(stab.Id).Select(m => m.Text)
            .Should().ContainSingle(t => t.Contains("человек разрешил выход за план"),
                "ход координатору один: повторного входа нет");
    }

    // I2: карточку погасило сообщение человека (ExtinguishedByMessage) — клик по ней
    // после гашения отклоняется, вход в перепланирование не выполняется.
    [Fact]
    public async Task Разрешить_ПослеГашенияКарточкиСообщением_Отклонён()
    {
        var stab = await MakeIdleStabAsync("allow-extinguished");
        var card = await PublishPlanDeviationCardAsync(stab);

        // Сообщение человека гасит текстовую карточку штатным путём (S5).
        var method = typeof(SessionManager).GetMethod("ResumeTeamFromDecisionOnUserInput",
            System.Reflection.BindingFlags.NonPublic | System.Reflection.BindingFlags.Instance)!;
        var entryDict = MakeSessionEntryDict();
        var resume = method.Invoke(_sessions, [stab.Id, entryDict[stab.Id]!]);
        await (resume as Task ?? throw new InvalidOperationException("ожидался Task"));

        var ok = await _sessions.RespondTeamEscalationAsync(stab.Id, card.Id, "allow", userId: UserId);

        ok.Should().BeFalse("карточку уже погасило сообщение — решение не записывается");
        (await _sessions.ListOpenEscalationsAsync(stab.Id)).Should().BeEmpty(
            "устаревший клик не поднимает перепланирование");
        _sessions.GetPending(stab.Id).Should().BeEmpty("ни одного хода координатору");
    }

    // I1: остановленный штаб — входа в перепланирование нет (гард маркера всё равно
    // не принял бы), но и тишина недопустима: видимая причина тем же служебным ходом.
    // Мутация «вход не блокировать по Stopped» → красный: фаза уйдёт в Interview.
    [Fact]
    public async Task Разрешить_ПриОстановленномШтабе_ВидимаяПричинаБезВхода()
    {
        var stab = await MakeIdleStabAsync("allow-stopped");
        ((ITeamRunState)_sessions).WithTeamState(stab.Id, t => { t.Stopped = true; return true; });
        var card = await PublishPlanDeviationCardAsync(stab);

        var ok = await _sessions.RespondTeamEscalationAsync(stab.Id, card.Id, "allow", userId: UserId);

        ok.Should().BeTrue("решение по карточке записано");
        _sessions.GetById(stab.Id)!.TeamImplement!.Phase.Should().NotBe(TeamImplementPhase.Interview,
            "остановленный штаб в перепланирование не входим");
        var turns = _sessions.GetPending(stab.Id).Select(m => m.Text).ToList();
        turns.Should().Contain(t => t.Contains("штаб остановлен") && t.Contains("Перепланирование не начато"),
            "человек видит причину, а не тишину");
    }

    // I1: исчерпанный бюджет не блокирует вход в интервью (если дальше бюджет режет —
    // штатная карточка BudgetExhausted, здесь её нет и подавлять нечего).
    [Fact]
    public async Task Разрешить_ПриИсчерпанномБюджете_ВходРазрешён()
    {
        var stab = await MakeIdleStabAsync("allow-budget");
        ((ITeamRunState)_sessions).WithTeamState(stab.Id, t =>
        {
            t.Budget.MaxRuns = 0;
            return true;
        });
        var card = await PublishPlanDeviationCardAsync(stab);

        var ok = await _sessions.RespondTeamEscalationAsync(stab.Id, card.Id, "allow", userId: UserId);

        ok.Should().BeTrue();
        _sessions.GetById(stab.Id)!.TeamImplement!.Phase
            .Should().Be(TeamImplementPhase.Interview, "бюджет не препятствует входу в интервью");
    }

    // c4: сценарий инцидента — бюджет задач исчерпан, все шаги старой волны сняты
    // (закрыты, как их закрывает drop): «Разрешить» обязан дать РОВНО ОДИН из трёх
    // исходов (интервью / карточка BudgetExhausted / служебный ход с причиной), не ноль.
    // Мутация «убрать ветку allow» → красный: исход ноль — тишина инцидента.
    [Fact]
    public async Task СценарийИнцидента_БюджетИсчерпан_ВолнаСнята_Allow_РовноОдинИзТрёх()
    {
        var stab = await MakeIdleStabAsync("incident-scenario");
        // Шаг старой волны снят (drop закрывает задачу тем же Done) — волна закрыта,
        // читатель волн (ReadWave) не видит открытых step-задач.
        var step = _tasks.Create(stab.ProjectId, UserId, new CreateTaskRequest(
            Title: "Шаг старой волны", Role: TaskRoles.Step, FeatureId: stab.TeamImplement!.FeatureId,
            SourceSessionId: stab.Id, CreatedByHuman: false));
        _tasks.Update(step.Id, new UpdateTaskRequest(Status: TaskItemStatus.Done));
        TeamStageReader.ReadWave(stab.Id, stab.TeamImplement, _tasks)
            .HasOpenWave.Should().BeFalse("arrange: волна снята и закрыта");
        // Бюджет задач исчерпан
        ((ITeamRunState)_sessions).WithTeamState(stab.Id, t =>
        {
            t.Budget.TasksUsed = t.Budget.MaxTasks;
            return true;
        });
        var card = await PublishPlanDeviationCardAsync(stab);

        var ok = await _sessions.RespondTeamEscalationAsync(stab.Id, card.Id, "allow", userId: UserId);

        ok.Should().BeTrue();
        var interview = ReadStage(stab) == TeamImplementStage.Interview;
        var budgetCard = (await _sessions.ListOpenEscalationsAsync(stab.Id))
            .Any(c => c.Kind == TeamEscalationKind.BudgetExhausted);
        var reasonTurn = _sessions.GetPending(stab.Id)
            .Any(m => m.Text.Contains("Перепланирование не начато"));
        var outcomes = (int)(interview ? 1 : 0) + (budgetCard ? 1 : 0) + (reasonTurn ? 1 : 0);
        outcomes.Should().Be(1,
            "ровно одно из трёх (интервью / карточка бюджета / ход с причиной), не ноль: " +
            $"интервью={interview}, карточкаБюджета={budgetCard}, ходСПричиной={reasonTurn}");
    }

    // I1 (обязательный пункт R-AR1): закрытая волна + нерозданный остаток плана
    // (под-задача без TaskId) — «Разрешить» НЕ входит в перепланирование: эту форму
    // (закрытая волна + остаток) обслуживают раздача и гейт, предикат у них общий —
    // WaveStartPendingAfterDecision. Иначе текущий план погасился бы как заменённый,
    // а остаток потерялся. Первый вызов штатной кнопки: решение записано (true),
    // фаза НЕ Interview, карточки NeedsClarification нет.
    // Мутация «restPending = false» (TeamDecisionService.cs:1081-1082) → красный:
    // ветка уходит в перепланирование, фаза становится Interview.
    [Fact]
    public async Task Разрешить_ЗакрытаяВолнаСНерозданнымОстатком_НеВходитВПерепланирование()
    {
        var stab = await MakeIdleStabAsync("allow-rest-pending");
        var epic = _tasks.GetById(stab.TeamImplement!.FeatureId!)!;
        // Закрытая волна: единственная step-задача Done (так её закрывает drop) —
        // ReadWave даёт WaveNumber=1, HasOpenWave=false.
        var step = _tasks.Create(stab.ProjectId, UserId, new CreateTaskRequest(
            Title: "Шаг закрытой волны", Role: TaskRoles.Step, FeatureId: epic.Id,
            SourceSessionId: stab.Id, CreatedByHuman: false));
        _tasks.Update(step.Id, new UpdateTaskRequest(Status: TaskItemStatus.Done));
        // План с нерозданным остатком: первая под-задача роздана (та самая закрытая
        // задача), вторая ещё не создана (TaskId == null).
        var plan = new TeamImplementPlan
        {
            Request = "Тест нерозданного остатка",
            Subtasks =
            [
                new TeamImplementSubtask { Title = "Первый шаг", Wave = 1, TaskId = step.Id },
                new TeamImplementSubtask { Title = "Второй шаг", Wave = 2 },
            ],
        };
        await ((ITeamHistoryStore)_sessions).SavePlanCardAsync(stab.Id,
            new PlanCardWriteRequest(plan, Resolved: false, Approved: null, SupersededBy: null));
        ((ITeamRunState)_sessions).WithTeamState(stab.Id, t => { t.PlanCardId = plan.Id; return true; });

        // Arrange: форма предиката, на котором стоит проверяемая ветка
        var waveNow = TeamStageReader.ReadWave(stab.Id, stab.TeamImplement, _tasks);
        waveNow.HasOpenWave.Should().BeFalse("arrange: волна закрыта");
        waveNow.WaveNumber.Should().Be(1, "arrange: одна закрытая step-задача");
        (await ((ITeamHistoryStore)_sessions).GetTeamPlanAsync(stab.Id, plan.Id))
            .Should().NotBeNull("план сохранён в истории и перечитывается по PlanCardId");
        TeamDecisionService.WaveStartPendingAfterDecision(plan, waveNow)
            .Should().BeTrue("arrange: форма проверяемой ветки собрана");

        var card = await PublishPlanDeviationCardAsync(stab);

        var ok = await _sessions.RespondTeamEscalationAsync(stab.Id, card.Id, "allow", userId: UserId);

        ok.Should().BeTrue("решение по карточке записано (CAS)");
        _sessions.GetById(stab.Id)!.TeamImplement!.Phase.Should().NotBe(TeamImplementPhase.Interview,
            "закрытая волна с нерозданным остатком — форма раздачи и гейта, не перепланирование: " +
            "вход здесь погасил бы текущий план как заменённый и потерял остаток");
        (await _sessions.ListOpenEscalationsAsync(stab.Id))
            .Should().NotContain(c => c.Kind == TeamEscalationKind.NeedsClarification,
            "вход в перепланирование поднял бы карточку уточнений, а форма не под него");
    }

    // I2: интервью уже идёт — повторный вход не поднимает вторую карточку и второй ход
    // (идемпотентность alreadyInterview в EnterInterviewAsync).
    [Fact]
    public async Task Разрешить_ВУжеИдущемИнтервью_ВторогоВходаНет()
    {
        var (stab, _) = await MakeStabAsync("allow-interview-running");
        // Фаза не сбрасываем: свежий режим стартует в Interview — интервью уже идёт.
        _sessions.GetById(stab.Id)!.Status = SessionStatus.Working;
        var card = await PublishPlanDeviationCardAsync(stab);

        var ok = await _sessions.RespondTeamEscalationAsync(stab.Id, card.Id, "allow", userId: UserId);

        ok.Should().BeTrue();
        (await _sessions.ListOpenEscalationsAsync(stab.Id)).Should().BeEmpty(
            "уже в интервью: ни второй карточки уточнений, ни карточки от клика");
        _sessions.GetPending(stab.Id).Should().BeEmpty(
            "уже в интервью: координатор не получает второй ход");
    }

    // I2: планирование уже идёт (planningInFlight) — «Разрешить» не входит в
    // перепланирование поверх планировщика: общий хвост с текстовым ходом.
    [Fact]
    public async Task Разрешить_ВИдущемПланировании_ОбычныйХвост()
    {
        var stab = await MakeIdleStabAsync("allow-planning");
        ((ITeamRunState)_sessions).SetPlanningInFlight(stab.Id, true);
        var card = await PublishPlanDeviationCardAsync(stab);

        var ok = await _sessions.RespondTeamEscalationAsync(stab.Id, card.Id, "allow", userId: UserId);

        ok.Should().BeTrue();
        _sessions.GetById(stab.Id)!.TeamImplement!.Phase.Should().NotBe(TeamImplementPhase.Interview,
            "вход в интервью поверх идущего планирования — дубль");
        _sessions.GetPending(stab.Id).Select(m => m.Text)
            .Should().Contain(t => t.Contains("Продолжай с этого места"),
                "общий хвост: координатору уходит обычный ход-решение");
        ((ITeamRunState)_sessions).SetPlanningInFlight(stab.Id, false);
    }

    // R-Ф-2.48 (минор 2): гейт на рассылке закрытой карточки — единственном живом await
    // TryResolveBlockerByFactAsync для активного чата (TeamDecisionService.cs:848 →
    // SessionStore.cs:907 → ToSession).
    // Когда гейт взведён, ToSession пропускает сообщение (тесты читают его как обычно), но не
    // возвращается до отпускания: гашение держится в окне «после resolvedAt, до
    // ClearAwaitingHumanByFactAsync». Без взведённого гейта — прозрачная передача внутреннему
    // коллекктору, остальные тесты класса обёртки не замечают.
    private sealed class GatedSessionBroadcaster(TestSessionBroadcaster inner) : ISessionBroadcaster
    {
        private TaskCompletionSource? _gate;

        public void ArmGate() => _gate = new TaskCompletionSource(
            TaskCreationOptions.RunContinuationsAsynchronously);

        public void ReleaseGate()
        {
            var gate = _gate;
            _gate = null;
            gate?.TrySetResult();
        }

        public async Task ToSession(string sessionId, ServerMessage message)
        {
            await inner.ToSession(sessionId, message);
            var gate = _gate;
            if (gate is not null) await gate.Task;
        }

        public Task ToSessionExcept(string sessionId, string exceptConnectionId, ServerMessage message) =>
            inner.ToSessionExcept(sessionId, exceptConnectionId, message);

        public Task ToOwner(string ownerId, ServerMessage message) => inner.ToOwner(ownerId, message);

        public Task ToProject(string projectId, ServerMessage message) => inner.ToProject(projectId, message);

        public Task ToPreviewLog(string projectId, string serviceId, ServerMessage message) =>
            inner.ToPreviewLog(projectId, serviceId, message);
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
}