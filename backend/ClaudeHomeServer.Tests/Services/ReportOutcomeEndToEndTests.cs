using System.Net;
using System.Net.Http.Json;
using System.Reflection;
using System.Text.Json;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Protocol;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.Llm;
using ClaudeHomeServer.Services.Tasks;
using ClaudeHomeServer.Tests.Helpers;
using FluentAssertions;
using Microsoft.Extensions.DependencyInjection;
using Moq;

namespace ClaudeHomeServer.Tests.Services;

// J — интеграционный шаг фичи 446f75cc «Подсказки оркестратору по исходам доклада»
// (разрез f7f0b82b §3-§4, контракт v1 §2-§3): обе линии (back 7dba52670, front 311e35b03)
// собраны в одно дерево, и ЗДЕСЬ — на собранном дереве — снимается фактически отправляемый
// текст реакции по каждому исходу таблицы контракта §2 в двух режимах тумблера.
//
// Цепочка каждого сценария — полная, через живые сервисы хоста: PUT шаблона с маркерами
// (REST, как живой клиент) → повторный GET (все тексты доехали) → эпик с подтверждённым
// маршрутом → задачи этапов step, поиска, review, final → закрытие с вердиктом →
// захваченный текст реакции (стаб адаптера чата оркестратора, образец —
// TaskExecutionServiceDelegationReportTests.cs :276 StubCapture). Факты и выбор текста —
// боевые OrchestratorReportHint.BuildWithSource и TaskExecutionService.SendDelegatorReactionAsync;
// подменён только канал отправки (CLI не поднимается — тест не зависит от claude.exe).
//
// Тумблер Tasks:ReportHints:Enabled подменяется фабрикой (контракт шага J): у хоста класса
// ВКЛЮЧЁН (ExtraConfig в конструкторе), в тесте «ноль блоков» — вторая классовая фикстура
// OffHost (конфиг по умолчанию appsettings.json: Enabled=false — доставка за тумблером).
//
// Маркеры (разрез, критерий результата): «А» — возврату, «Б» — приёмке, «В» — общему тексту,
// «И» — исполнителю. По строкам таблицы контракта §2 маркер свой у каждой строки:
// step → И (постановка и варианты), поиск → А, review → Б (вердикты) и В (общий текст —
// исход без своего варианта), qa/final → В (final закрыт без решения). В захваченном тексте
// ровно один выбранный маркер (1 вхождение), чужих 0 — единственная проверка «решает одна
// строка таблицы», а не весь набор.
[Trait("Category", "Host")]
public class ReportOutcomeEndToEndTests : IClassFixture<TestWebApplicationFactory>, IClassFixture<ReportOutcomeEndToEndTests.OffHost>
{
    // ─── Маркеры шаблона (контракт v1 §1: текст варианта ≤600 после trim — маркеры короткие) ───
    private const string MarkerIPostanovka = "маркер-И-постановка";
    private const string MarkerIStep = "маркер-И-шаг-сдан";
    private const string MarkerIRework = "маркер-И-доработка-сдана";
    private const string MarkerASearch = "маркер-А-поиск-завершён";
    private const string MarkerBReturned = "маркер-Б-возврат";
    private const string MarkerBAccepted = "маркер-Б-принято";
    private const string MarkerVReviewCommon = "маркер-В-общий-текст-ревью";
    private const string MarkerVFinalNoVerdict = "маркер-В-финал-без-решения";

    // Все маркеры шаблона — «чужие» в захваченном тексте должны давать 0 вхождений.
    private static readonly string[] AllMarkers =
    [
        MarkerIPostanovka, MarkerIStep, MarkerIRework, MarkerASearch,
        MarkerBReturned, MarkerBAccepted, MarkerVReviewCommon, MarkerVFinalNoVerdict,
    ];

    // Второй хост класса — конфиг по умолчанию (Tasks:ReportHints:Enabled=false из
    // appsettings.json). Храповик «хост на класс» (HostPerClassRatchetGuardTests): `new`
    // фабрики в теле тест-класса красное; вложенная фикстура-наследник через IClassFixture
    // — одобренный паттерн, xunit создаёт её сам.
    public sealed class OffHost : TestWebApplicationFactory
    {
    }

    private readonly TestWebApplicationFactory _factory;
    private readonly OffHost _offHost;

    public ReportOutcomeEndToEndTests(TestWebApplicationFactory factory, OffHost offHost)
    {
        _factory = factory;
        _offHost = offHost;
        // Тумблер подменяется фабрикой (контракт шага J): хост класса — режим ВКЛ.
        // Значение читается TaskExecutionService при построении (OrchestratorReportHint
        // .IsDeliveryEnabled — единственная точка чтения).
        _factory.ExtraConfig[OrchestratorReportHint.EnabledConfigKey] = "true";
    }

    // Захваченный текст реакции задачи: промпт реакции содержит «…делегированную тобой
    // задачу «заголовок» (id: …)» — по этой строке находим свою реплику в чеке адаптера.
    private static string ReactionFor(List<string> bag, TaskItem task) =>
        bag.Where(t => t.Contains($"задачу «{task.Title}» (id: {task.Id})"))
            .Should().ContainSingle("реакция на доклад задачи доставлена ровно один раз").Subject;

    private static int Count(string text, string needle)
    {
        var count = 0;
        var i = 0;
        while ((i = text.IndexOf(needle, i, StringComparison.Ordinal)) >= 0) { count++; i += needle.Length; }
        return count;
    }

    // Ровно один блок подсказки в реакции (заголовок встречается один раз) и ровно один
    // выбранный маркер (1 вхождение), чужих 0 (c2: «в захваченном тексте реакции ровно
    // один выбранный маркер (1 вхождение), чужих 0»).
    private static void AssertSingleMarker(string reaction, string chosen)
    {
        reaction.Split(OrchestratorReportHint.Header).Should().HaveCount(2,
            "ровно один блок подсказки — второй доставки нет");
        Count(reaction, chosen).Should().Be(1, "выбранный маркер — ровно 1 вхождение");
        foreach (var marker in AllMarkers.Where(m => m != chosen))
            reaction.Should().NotContain(marker, "чужих маркеров в захваченном тексте 0");
    }

    // ─── Обвязка сценария: живые сервисы хоста, шаблон через REST, эпик с маршрутом ───────────

    private sealed class Scenario
    {
        public required TestWebApplicationFactory Factory { get; init; }
        public required TaskManager Tasks { get; init; }
        public required SessionManager Sessions { get; init; }
        public required TaskExecutionService Sut { get; init; }
        public required string OwnerId { get; init; }
        public required Persona Delegator { get; init; }
        public required Persona Executor { get; init; }
        public required Session Parent { get; init; }
        public required string TemplateId { get; init; }
        public required TaskItem Epic { get; init; }
        public required List<string> Bag { get; init; }
    }

    // Стаб адаптера чата оркестратора: текст, фактически отправляемый SendOrEnqueueAsync,
    // копится в чек (тот же white-box приём, что StubCapture в TaskExecutionServiceDelegationReportTests :276).
    private static void StubCapture(SessionManager sessions, Session session, List<string> bag)
    {
        var field = typeof(SessionManager).GetProperty("_sessions",
            BindingFlags.NonPublic | BindingFlags.Instance)!;
        var entry = ((System.Collections.IDictionary)field.GetValue(sessions)!)[session.Id]!;
        var adapter = new Mock<ILlmSessionAdapter>();
        adapter.SetupGet(a => a.Info).Returns(session);
        adapter.Setup(a => a.SendMessageAsync(It.IsAny<string>(), It.IsAny<IReadOnlyList<string>>(),
                It.IsAny<int>(), It.IsAny<bool>(), It.IsAny<string?>()))
            .Callback((string text, IReadOnlyList<string> _, int _, bool _, string? _) => bag.Add(text))
            .Returns(Task.CompletedTask);
        entry.GetType().GetField("Process")!.SetValue(entry, adapter.Object);
    }

    // Шаблон J: цепочка step-back → search (review, режим поиска) → review → final.
    // Маркеры по строкам таблицы контракта §2: step — И, поиск — А, review — Б (вердикты)
    // и В (общий), final — В (закрыт без решения).
    private static object[] SkeletonStages() =>
    [
        new { id = "step-back", role = "step", lane = "back", presence = "on", prompt = "сделай работу шага" },
        new { id = "search", role = "review", title = "Поиск", noVerdict = true, presence = "on", after = new[] { "step-back" } },
        new { id = "review", role = "review", title = "Проверка", presence = "on", after = new[] { "search" } },
        new { id = "final", role = "final", presence = "on", after = new[] { "review" } },
    ];

    private static object[] MarkedStages() =>
    [
        new
        {
            id = "step-back", role = "step", lane = "back", presence = "on",
            prompt = MarkerIPostanovka + " — сделай работу шага",
            onReportPromptsByOutcome = new { done = MarkerIStep, rework_done = MarkerIRework },
        },
        new
        {
            id = "search", role = "review", title = "Поиск", noVerdict = true, presence = "on",
            after = new[] { "step-back" },
            onReportPromptsByOutcome = new { search = MarkerASearch },
        },
        new
        {
            id = "review", role = "review", title = "Проверка", presence = "on",
            after = new[] { "search" },
            onReportPrompt = MarkerVReviewCommon,
            onReportPromptsByOutcome = new { returned = MarkerBReturned, accepted = MarkerBAccepted },
        },
        new
        {
            id = "final", role = "final", presence = "on", after = new[] { "review" },
            onReportPromptsByOutcome = new { no_verdict = MarkerVFinalNoVerdict },
        },
    ];

    // Полный сценарий на указанном хосте: персоны, чат оркестратора с захватом, шаблон
    // (POST-скелет → PUT с маркерами → GET), эпик с подтверждённым маршрутом и цели с SHA.
    private async Task<Scenario> ArrangeAsync(TestWebApplicationFactory factory)
    {
        var tasks = factory.Services.GetRequiredService<TaskManager>();
        var personas = factory.Services.GetRequiredService<PersonaManager>();
        var sessions = factory.Services.GetRequiredService<SessionManager>();
        var sut = factory.Services.GetRequiredService<TaskExecutionService>();
        var ownerId = factory.Services.GetRequiredService<UserStore>()
            .FindByUsername(TestWebApplicationFactory.TestUsername)!.Id;

        var stamp = Guid.NewGuid().ToString("N")[..8];
        var delegator = personas.Create(ownerId, "Оркестратор " + stamp, role: "Оркестратор",
            description: null, systemPrompt: null, model: null, effort: null,
            scope: PersonaScope.Global, projectId: null, color: null, greeting: null, memoryEnabled: false);
        var executor = personas.Create(ownerId, "Исполнитель " + stamp, role: "Разработчик",
            description: null, systemPrompt: null, model: null, effort: null,
            scope: PersonaScope.Global, projectId: null, color: null, greeting: null, memoryEnabled: false);

        var parent = await sessions.CreatePersonaChatAsync(ownerId, delegator.Id,
            ClaudeMode.AcceptEdits, name: "Чат оркестратора " + stamp);
        parent.Status = SessionStatus.Active;
        var bag = new List<string>();
        StubCapture(sessions, parent, bag);

        // Шаблон через живой REST: POST-скелет, PUT с маркерами, повторный GET (c2: «PUT
        // шаблона с маркерами А, Б, В, И → повторный GET»).
        var admin = factory.CreateAuthenticatedClient();
        var tplId = Guid.NewGuid().ToString();
        var post = await admin.PostAsJsonAsync("/api/workflow-templates",
            new { id = tplId, name = "E2E исходы " + stamp, description = "интеграционный шаблон", stages = SkeletonStages() });
        post.StatusCode.Should().Be(HttpStatusCode.OK);
        var put = await admin.PutAsJsonAsync($"/api/workflow-templates/{tplId}",
            new { name = "E2E исходы " + stamp, stages = MarkedStages(), expectedVersion = 1 });
        put.StatusCode.Should().Be(HttpStatusCode.OK, "PUT шаблона с маркерами проходит валидацию ключей");
        var reread = await admin.GetAsync($"/api/workflow-templates/{tplId}");
        reread.StatusCode.Should().Be(HttpStatusCode.OK);
        var saved = await reread.Content.ReadFromJsonAsync<JsonElement>();

        // Эпик с подтверждённым маршрутом: id и порядок этапов — как у шаблона, флаг поиска
        // у search заморожен в маршруте (контракт v1 §1: NoVerdict не теряется).
        var epic = tasks.Create(null, ownerId,
            new CreateTaskRequest("Фича E2E исходов " + stamp, Role: TaskRoles.Feature));
        epic.SourceSessionId = parent.Id;
        var route = new FeatureWorkflow
        {
            TemplateId = tplId, Scope = "global",
            ConfirmedVersion = saved.GetProperty("version").GetInt32(),
            ConfirmedAt = DateTime.UtcNow,
            Stages =
            [
                new RouteStage { Id = "step-back", Role = TaskRoles.Step, Lane = "back" },
                new RouteStage { Id = "search", Role = TaskRoles.Review, After = ["step-back"], NoVerdict = true },
                new RouteStage { Id = "review", Role = TaskRoles.Review, After = ["search"] },
                new RouteStage { Id = "final", Role = TaskRoles.Final, After = ["review"] },
            ],
        };
        tasks.ConfirmWorkflow(epic.Id, route, source: WorkflowConfirmationSources.Human)
            .Should().NotBeNull("маршрут подтверждён");

        return new Scenario
        {
            Factory = factory, Tasks = tasks, Sessions = sessions, Sut = sut,
            OwnerId = ownerId, Delegator = delegator, Executor = executor,
            Parent = parent, TemplateId = tplId, Epic = tasks.GetById(epic.Id)!, Bag = bag,
        };
    }

    // Задача этапа фичи: делегирована из чата оркестратора (постановщик-персона и источник
    // — чат оркестратора), исполнитель — своя персона (образец ArrangeDelegatedTaskAsync).
    private TaskItem NewStageTask(Scenario sc, string title, string role,
        string? stageId = null, string? lane = null, List<string>? reviewOf = null)
    {
        var created = sc.Tasks.Create(null, sc.OwnerId, new CreateTaskRequest(title,
            FeatureId: sc.Epic.Id, Role: role, Lane: lane, StageId: stageId, ReviewOf: reviewOf));
        var task = sc.Tasks.GetById(created.Id)!;
        task.CreatedByPersonaId = sc.Delegator.Id;
        task.SourceSessionId = sc.Parent.Id;
        task.PersonaId = sc.Executor.Id;
        task.ResultMarkdown = "Работа сделана, тесты зелёные.";
        return task;
    }

    // Закрытие с исходом: сигналы конца хода (D+R на месте), закрытие через Update с
    // вердиктом (verdict == null — закрыто без решения), затем доставка доклада боевым
    // TryDeliverCompletionAsync и захваченный текст реакции этой задачи.
    private async Task<string> CloseAndDeliverAsync(Scenario sc, TaskItem task, string? verdict = null)
    {
        sc.Tasks.MarkClaudeStarted(task.Id, "exec-" + task.Id[..8], DateTime.UtcNow);
        sc.Tasks.MarkClaudeResult(task.Id, "success");
        var req = new UpdateTaskRequest { Status = TaskItemStatus.Done };
        if (verdict is not null)
            req = req with
            {
                Verification = new TaskVerification
                {
                    Verdict = verdict, VerifiedAt = DateTime.UtcNow,
                    PersonaId = sc.Tasks.GetById(task.Id)!.PersonaId,
                },
            };
        sc.Tasks.Update(task.Id, req).Should().NotBeNull();
        var current = sc.Tasks.GetById(task.Id)!;
        current.Status.Should().Be(TaskItemStatus.Done);
        // Чат оркестратора к моменту доставки свободен (образец ArrangeDelegatedTaskAsync:
        // parentStatus=Active) — реакция уходит прямым ходом в захваченный адаптер, не в очередь.
        sc.Parent.Status = SessionStatus.Active;
        await sc.Sut.TryDeliverCompletionAsync(current);
        // Реакция может уйти прямым ходом (чат свободен) либо встать в очередь сессии
        // и вывестись диспетчером асинхронно (SendOrEnqueueAsync → EnqueuePendingAsync):
        // ждём её появления в чеке адаптера. Текст в очереди заморожен при постановке —
        // блок подсказки уже внутри, ожидание его не меняет.
        var needle = $"задачу «{task.Title}» (id: {task.Id})";
        var deadline = DateTime.UtcNow.AddSeconds(5);
        while (DateTime.UtcNow < deadline && !sc.Bag.ToArray().Any(t => t.Contains(needle)))
            await Task.Delay(50);
        return ReactionFor(sc.Bag, task);
    }

    // ─── c2: PUT → повторный GET возвращает все четыре текста ────────────────────────────────

    [Fact]
    public async Task Подсказка_PUTШаблоСАМаркерами_ПовторныйGetВозвращаетВсеЧетыреТекста()
    {
        var sc = await ArrangeAsync(_factory);

        var got = await sc.Factory.CreateAuthenticatedClient()
            .GetAsync($"/api/workflow-templates/{sc.TemplateId}");
        var tpl = await got.Content.ReadFromJsonAsync<JsonElement>();
        var raw = tpl.GetRawText();

        // Все четыре текста маркеров доехали до хранилища и читаются обратно (разрез:
        // «сохраняет, открывает заново — все четыре на месте»).
        foreach (var marker in AllMarkers)
            raw.Should().Contain(marker, "маркер «{0}» пережил PUT и читается при повторном GET", marker);

        var stages = tpl.GetProperty("stages").EnumerateArray().ToList();
        var stepBack = stages.Single(s => s.GetProperty("id").GetString() == "step-back");
        stepBack.GetProperty("prompt").GetString().Should().Contain(MarkerIPostanovka);
        stepBack.GetProperty("onReportPromptsByOutcome").GetProperty(WorkflowRules.OutcomeDone)
            .GetString().Should().Be(MarkerIStep);
        stepBack.GetProperty("onReportPromptsByOutcome").GetProperty(WorkflowRules.OutcomeReworkDone)
            .GetString().Should().Be(MarkerIRework);

        var search = stages.Single(s => s.GetProperty("id").GetString() == "search");
        search.GetProperty("noVerdict").GetBoolean().Should().BeTrue("режим поиска заморожен в этапе");
        search.GetProperty("onReportPromptsByOutcome").GetProperty(WorkflowRules.OutcomeSearch)
            .GetString().Should().Be(MarkerASearch);

        var review = stages.Single(s => s.GetProperty("id").GetString() == "review");
        review.GetProperty("onReportPrompt").GetString().Should().Be(MarkerVReviewCommon);
        review.GetProperty("onReportPromptsByOutcome").GetProperty(WorkflowRules.OutcomeReturned)
            .GetString().Should().Be(MarkerBReturned);
        review.GetProperty("onReportPromptsByOutcome").GetProperty(WorkflowRules.OutcomeAccepted)
            .GetString().Should().Be(MarkerBAccepted);

        var final = stages.Single(s => s.GetProperty("id").GetString() == "final");
        final.GetProperty("onReportPromptsByOutcome").GetProperty(WorkflowRules.OutcomeNoVerdict)
            .GetString().Should().Be(MarkerVFinalNoVerdict);
    }

    // ─── Строка «step»: постановка несёт только И, реакция — ровно маркер И ─────────────────

    [Fact]
    public async Task Подсказка_СтрокаStep_ЗахваченРовноМаркерИ_ПостановкаБезЧужих()
    {
        var sc = await ArrangeAsync(_factory);
        var step = NewStageTask(sc, "E2E шаг " + sc.TemplateId[..8], TaskRoles.Step,
            lane: "back", stageId: "step-back");

        var reaction = await CloseAndDeliverAsync(sc, step);

        AssertSingleMarker(reaction, MarkerIStep);

        // Постановка исполнителя (секция ЭТАП строится из Stage.Prompt снимка): только маркер И.
        var prompt = sc.Tasks.GetById(step.Id)!.Stage!.Prompt!;
        prompt.Should().Contain(MarkerIPostanovka);
        prompt.Should().NotContain("маркер-А").And.NotContain("маркер-Б").And.NotContain("маркер-В",
            "в постановке исполнителя нет чужих маркеров исходов");
    }

    // ─── Строка «поиск»: маркер А, цели и SHA сохранены, правило — даже при пустом списке ──

    [Fact]
    public async Task Подсказка_СтрокаПоиск_ЗахваченРовноМаркерА_ЦелиИShaСохранены()
    {
        var sc = await ArrangeAsync(_factory);
        // Цели — step-задачи фичи с предгейтом (reviewOf — их SHA попадают в факты).
        var goalA = NewStageTask(sc, "E2E цель A " + sc.TemplateId[..8], TaskRoles.Step, lane: "back");
        var goalB = NewStageTask(sc, "E2E цель B " + sc.TemplateId[..8], TaskRoles.Step, lane: "back");
        sc.Tasks.GetById(goalA.Id)!.Pregate = new PregateRecord(new string('a', 40), true, "зелёно", DateTime.UtcNow);
        sc.Tasks.GetById(goalB.Id)!.Pregate = new PregateRecord(new string('b', 40), true, "зелёно", DateTime.UtcNow);

        var search = NewStageTask(sc, "E2E поиск " + sc.TemplateId[..8], TaskRoles.Review,
            stageId: "search", reviewOf: [goalA.Id, goalB.Id]);

        // Поиск закрывается БЕЗ суждения (61b051c8): вердикта нет — исход всё равно «search».
        var reaction = await CloseAndDeliverAsync(sc, search);

        AssertSingleMarker(reaction, MarkerASearch);

        // Цели и SHA сохранены (c2: «поиск с пустым списком сохраняет цели и SHA»): факты
        // несут reviewOf и по строке SHA на цель; правило — «даже при пустом списке
        // кандидатов» проверка обязательна.
        reaction.Should().Contain($"reviewOf: {goalA.Id}, {goalB.Id}");
        reaction.Should().Contain($"SHA (цель {goalA.Id}): {new string('a', 40)}");
        reaction.Should().Contain($"SHA (цель {goalB.Id}): {new string('b', 40)}");
        reaction.Should().Contain("Даже при пустом списке кандидатов");
        // И2: в поисковой подсказке нет слов суждения.
        reaction.ToLowerInvariant().Should().NotContain("вердикт").And.NotContain("returned");
    }

    // ─── Строка «review»: возврат — ровно маркер Б ───────────────────────────────────────────

    [Fact]
    public async Task Подсказка_СтрокаРевьюВозврат_ЗахваченРовноМаркерБ()
    {
        var sc = await ArrangeAsync(_factory);
        var review = NewStageTask(sc, "E2E ревью " + sc.TemplateId[..8], TaskRoles.Review, stageId: "review");

        var reaction = await CloseAndDeliverAsync(sc, review, TaskVerdicts.Returned);

        AssertSingleMarker(reaction, MarkerBReturned);
        // Общий текст В не подмешан: точный ключ приоритетнее общего (контракт v1 §3).
        reaction.Should().NotContain(MarkerVReviewCommon);
    }

    // ─── Строка «review»: замечания без своего варианта — ровно общий текст В, не Б ─────────

    [Fact]
    public async Task Подсказка_СтрокаРевьюЗамечанияБезСвоего_ЗахваченРовноМаркерВ()
    {
        var sc = await ArrangeAsync(_factory);
        var review = NewStageTask(sc, "E2E замечания " + sc.TemplateId[..8], TaskRoles.Review, stageId: "review");

        // accepted_with_remarks — своего варианта у этапа нет: выбор падает на общий текст
        // (разрез: «при приёмке с замечаниями без своей настройки — В, а не Б»).
        var reaction = await CloseAndDeliverAsync(sc, review, TaskVerdicts.AcceptedWithRemarks);

        AssertSingleMarker(reaction, MarkerVReviewCommon);
        reaction.Should().NotContain(MarkerBReturned).And.NotContain(MarkerBAccepted);
    }

    // ─── Строка «final»: закрыт без решения — ровно маркер В финала ─────────────────────────

    [Fact]
    public async Task Подсказка_СтрокаФиналБезРешения_ЗахваченРовноМаркерВ()
    {
        var sc = await ArrangeAsync(_factory);
        var final = NewStageTask(sc, "E2E финал " + sc.TemplateId[..8], TaskRoles.Final);

        // Финал закрыт без вердикта: ключ «no_verdict» — «закрыто без решения», не путать
        // с поиском (контракт v1 §2).
        var reaction = await CloseAndDeliverAsync(sc, final);

        AssertSingleMarker(reaction, MarkerVFinalNoVerdict);
        reaction.Should().Contain("принятый финал ≠ мерж", "правило final — мерж не разрешён ни при каком исходе");
    }

    // ─── Тумблер ВЫКЛ: 0 блоков по каждому исходу (фикстура OffHost, конфиг-дефолт) ──

    [Fact]
    public async Task Подсказка_ТумблерВыключен_НольБлоковПоКаждомуИсходу()
    {
        // Классовая фикстура без ExtraConfig: Tasks:ReportHints:Enabled — значение
        // appsettings.json (false, «дефолт до итога пилота»). Тумблер подменяется фабрикой,
        // не полем сервиса.
        var offFactory = _offHost;
        offFactory.Services.GetRequiredService<TaskExecutionService>().ReportHintsEnabled
            .Should().BeFalse("конфиг по умолчанию — доставка за тумблером выключена");
        var sc = await ArrangeAsync(offFactory);
        var stamp = sc.TemplateId[..8];

        var step = NewStageTask(sc, "OFF шаг " + stamp, TaskRoles.Step, lane: "back", stageId: "step-back");
        var search = NewStageTask(sc, "OFF поиск " + stamp, TaskRoles.Review,
            stageId: "search"); // ReviewOf не нужен: проверяется отсутствие блоков, а не фактов
        var review = NewStageTask(sc, "OFF ревью " + stamp, TaskRoles.Review, stageId: "review");
        var final = NewStageTask(sc, "OFF финал " + stamp, TaskRoles.Final);

        // Каждый исход закрывается и доставляется — блоки подсказки отсутствуют (c2:
        // «при выключенном тумблере блоков 0»), механизм реакции при этом жив.
        var stepReaction = await CloseAndDeliverAsync(sc, step);
        var searchReaction = await CloseAndDeliverAsync(sc, search);
        var reviewReaction = await CloseAndDeliverAsync(sc, review, TaskVerdicts.Returned);
        var finalReaction = await CloseAndDeliverAsync(sc, final);

        foreach (var reaction in new[] { stepReaction, searchReaction, reviewReaction, finalReaction })
        {
            reaction.Should().NotContain(OrchestratorReportHint.Header,
                "OFF — ноль блоков доставки (единственная точка проверки тумблера — внутри сборщика)");
            reaction.Split(OrchestratorReportHint.Header).Should().HaveCount(1);
            foreach (var marker in AllMarkers)
                reaction.Should().NotContain(marker, "маркеры уходят только внутри блоков");
        }
    }
}