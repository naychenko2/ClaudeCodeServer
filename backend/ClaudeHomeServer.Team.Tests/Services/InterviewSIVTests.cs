using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.Prompts;
using ClaudeHomeServer.Services.Tasks;
using ClaudeHomeServer.Services.Turn;
using ClaudeHomeServer.Tests.Helpers;
using FluentAssertions;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;

namespace ClaudeHomeServer.Tests.Services;

// S-IV (разрез d605d245 §1.4–§1.5): интервью в ключевом чате нештабной фичи.
//
// Инвариант: interview-задачу пишут только RecordInterviewStart/Brief; запуск исполнителя по
// ней запрещён. Пути, которые тесты закрывают поимённо:
// - прямой TaskExecutionService.ExecuteAsync по role=interview — отказ до claim'а
//   (Execute_Interview_Отказ);
// - дверь tasks_run_executor зовёт ТОТ ЖЕ ExecuteAsync (TasksToolset.cs:891) — отказ по роли
//   единственная точка в сервисе, дверь его не дублирует (RunExecutor_Interview_Отказ);
// - бриф виден исполнителю cut/design/plan по ссылке на эпик, step — нет (Бриф_ВиденИсполнителюCutPlan);
// - при skipped брифом становится вводная старта с пометкой (Бриф_Skipped_ВводнаяСтарта);
// - директива нештабной фичи получает строку про этап интервью, штаб — нет (не дублируется
//   с TeamImplementPrompts) (Директива_НештатнаяФича_СтрокаИнтервью).
//
// Мутации (вывод — в отчёте):
//  • «разрешить запуск interview» (убрать вызов InterviewLaunchRefusal) — красны оба launch-теста;
//  • «не добавлять блок брифа» (убрать AppendInterviewBriefSection) — красен Бриф_ВиденИсполнителюCutPlan;
//  • «убрать строку директивы» (не добавлять InterviewStageLine) — красна Директива_НештатнаяФича.
public class InterviewSIVTests : IClassFixture<TeamWaveServiceTests.Fixture>
{
    private readonly TeamWaveServiceTests.Fixture _fx;
    private readonly IConfiguration _config;
    private readonly TaskExecutionService _sut;

    public InterviewSIVTests(TeamWaveServiceTests.Fixture fx)
    {
        _fx = fx;
        _config = new ConfigurationBuilder()
            .AddInMemoryCollection(new Dictionary<string, string?>
            {
                ["DataPath"] = Path.Combine(fx.Dir, "projects.json"),
            })
            .Build();
        var userStore = new UserStore(_config, new FakeHostEnvironment(), NullLogger<UserStore>.Instance);
        var jwt = new JwtService(_config, userStore, NullLogger<JwtService>.Instance);
        var push = new PushService(_config, new PushSubscriptionStore(_config), jwt,
            NullLogger<PushService>.Instance);
        var notif = new NotificationService(
            new NotificationStore(_config, NullLogger<NotificationStore>.Instance),
            fx.Broadcaster, push, fx.Personas, fx.Projects, NullLogger<NotificationService>.Instance);
        _sut = new TaskExecutionService(fx.Tasks, fx.Sessions, fx.Personas, fx.Broadcaster,
            push, notif, NullLogger<TaskExecutionService>.Instance, _config, projects: fx.Projects);
    }

    private const string KeyChat = "chat-key-siv";

    // Эпик с маршрутом full-cycle (interview optional) и ключевым чатом KeyChat
    // (SourceSessionId — единственное звено цепочки FeatureKeyChain).
    private TaskItem MkEpic(string owner)
    {
        var epic = _fx.Tasks.Create(null, owner, new CreateTaskRequest(
            Title: "Фича S-IV", Role: TaskRoles.Feature, SourceSessionId: KeyChat, CreatedByHuman: false));
        _fx.Tasks.ConfirmWorkflow(epic.Id, new FeatureWorkflow
        {
            TemplateId = "test-siv",
            Scope = "global",
            Stages =
            [
                new RouteStage { Id = "interview", Role = TaskRoles.Interview, Presence = WorkflowStagePresence.Optional },
                new RouteStage { Id = "cut", Role = TaskRoles.Cut, After = ["interview"] },
                new RouteStage { Id = "design", Role = TaskRoles.Design, After = ["cut"] },
                new RouteStage { Id = "plan", Role = TaskRoles.Plan, After = ["design"] },
                new RouteStage { Id = "step", Role = TaskRoles.Step, After = ["plan"] },
            ],
            ConfirmedVersion = 1,
            ConfirmedAt = DateTime.UtcNow,
        }, onlyIfUnconfirmed: false, source: WorkflowConfirmationSources.Human);
        return _fx.Tasks.GetById(epic.Id)!;
    }

    private TaskItem MkTask(string owner, TaskItem epic, string role) =>
        _fx.Tasks.Create(null, owner, new CreateTaskRequest(
            Title: "Задача " + role, Role: role, FeatureId: epic.Id, StageId: role));

    // Стор записей старта фичи с вводной (фолбэк брифа при skipped).
    private FeatureStartStore MkStartStore(TaskItem epic, string briefText)
    {
        var starts = new FeatureStartStore(
            Path.Combine(_fx.Dir, "feature-starts-" + Guid.NewGuid().ToString("N") + ".json"));
        var ownerId = epic.OwnerId ?? "";
        var key = FeatureStartStore.ComputeKey(ownerId, epic.ProjectId ?? "", epic.Title,
            "text", briefText, null, "");
        starts.GetOrCreate(key, ownerId, () => new FeatureStartRecord
        {
            Key = key,
            TenantOwnerId = ownerId,
            ReservedEpicId = epic.Id,
            Snapshot = new FeatureStartSnapshot
            {
                Title = epic.Title,
                Brief = new FeatureStartBrief { Kind = "text", Text = briefText },
            },
        });
        return starts;
    }

    // ─── Запуск исполнителя по interview запрещён ───────────────────────────────────────────

    [Fact]
    public async Task Execute_Interview_Отказ()
    {
        // Прямой вход TaskExecutionService: interview-задача не запускается — отказ до claim'а
        // и до подъёма процесса (текст гейта — InterviewLaunchRefusal).
        var owner = "u-siv-ex-" + Guid.NewGuid().ToString("N")[..8];
        var epic = MkEpic(owner);
        var interview = _fx.Tasks.RecordInterviewStart(epic.Id, "interview");

        var act = () => _sut.ExecuteAsync(_fx.Tasks.GetById(interview.Id)!, auto: false);

        await act.Should().ThrowAsync<InvalidOperationException>()
            .WithMessage("*интервью ведёт ключевой чат фичи*");
        // Отказ до запуска: чат-исполнитель не создан, задача не сдвинута.
        _fx.Tasks.GetById(interview.Id)!.Status.Should().Be(TaskItemStatus.InProgress);
        _fx.Tasks.GetById(interview.Id)!.LinkedSessionId.Should().Be(KeyChat,
            "LinkedSessionId — ключевой чат, а не чат-исполнитель");
    }

    [Fact]
    public async Task RunExecutor_Interview_Отказ()
    {
        // Дверь tasks_run_executor зовёт ТОТ ЖЕ ExecuteAsync с тем же набором аргументов
        // (TasksToolset.cs:891: task, auto:false, ExecutorLauncher, actor) — отказ по роли
        // единственная точка в сервисе, дверь его не дублирует. Проверяем вызов двери.
        var owner = "u-siv-run-" + Guid.NewGuid().ToString("N")[..8];
        var epic = MkEpic(owner);
        var interview = _fx.Tasks.RecordInterviewStart(epic.Id, "interview");

        var act = () => _sut.ExecuteAsync(_fx.Tasks.GetById(interview.Id)!, auto: false,
            new ExecutorLauncher(KeyChat, null), owner);

        await act.Should().ThrowAsync<InvalidOperationException>()
            .WithMessage("*интервью ведёт ключевой чат фичи*");
    }

    // ─── I6: бриф виден исполнителю cut/design/plan ────────────────────────────────────────

    [Fact]
    public void Бриф_ВиденИсполнителюCutPlan()
    {
        // Интервью проведено (held): бриф читается по ссылке на эпик и виден исполнителям
        // cut/design/plan; step — вне списка, брифа не получает.
        var owner = "u-siv-cut-" + Guid.NewGuid().ToString("N")[..8];
        var epic = MkEpic(owner);
        _fx.Tasks.RecordInterviewStart(epic.Id, "interview");
        _fx.Tasks.RecordInterviewBrief(epic.Id, "БРИФ-ТЕКСТ", InterviewBriefOutcomes.Held);

        var cut = MkTask(owner, epic, TaskRoles.Cut);
        var design = MkTask(owner, epic, TaskRoles.Design);
        var plan = MkTask(owner, epic, TaskRoles.Plan);
        var step = MkTask(owner, epic, TaskRoles.Step);

        // Чтение брифа — через Tasks-реализацию Core-шва IFeatureBriefReader (S-IV
        // доработка, M2): root-шов не держит FeatureStartStore, логика та же.
        new FeatureBriefReader(_fx.Tasks).ReadBriefText(cut).Should().Be("БРИФ-ТЕКСТ");
        new FeatureBriefReader(_fx.Tasks).ReadBriefText(design).Should().Be("БРИФ-ТЕКСТ");
        new FeatureBriefReader(_fx.Tasks).ReadBriefText(plan).Should().Be("БРИФ-ТЕКСТ");
        step.Role.Should().NotBe(TaskRoles.Cut);
        new FeatureBriefReader(_fx.Tasks).ReadBriefText(step).Should().BeNull(
            "step — вне списка ролей с брифом");

        // Блок «Бриф интервью» едет в постановку — и без персоны, и с персоной.
        var prompt = TaskExecutionService.BuildPrompt(cut, interviewBrief: "БРИФ-ТЕКСТ");
        prompt.Should().Contain("## Бриф интервью").And.Contain("БРИФ-ТЕКСТ");
        var personaPrompt = TaskExecutionService.BuildPrompt(cut, new Persona { Name = "Тимур" },
            interviewBrief: "БРИФ-ТЕКСТ");
        personaPrompt.Should().Contain("## Бриф интервью").And.Contain("БРИФ-ТЕКСТ");
    }

    [Fact]
    public void Бриф_Skipped_ВводнаяСтарта()
    {
        // Интервью пропущено (skipped): брифом становится вводная старта с пометкой —
        // исполнитель cut видит её в постановке.
        var owner = "u-siv-skip-" + Guid.NewGuid().ToString("N")[..8];
        var epic = MkEpic(owner);
        _fx.Tasks.RecordInterviewStart(epic.Id, "interview");
        _fx.Tasks.RecordInterviewBrief(epic.Id, "", InterviewBriefOutcomes.Skipped, "не развилка");
        var starts = MkStartStore(epic, "ВВОДНАЯ-СТАРТА");
        var cut = MkTask(owner, epic, TaskRoles.Cut);

        var text = new FeatureBriefReader(_fx.Tasks, starts).ReadBriefText(cut);

        text.Should().NotBeNull();
        text.Should().Contain("Интервью пропущено");
        text.Should().Contain("не развилка");
        text.Should().Contain("ВВОДНАЯ-СТАРТА");

        var prompt = TaskExecutionService.BuildPrompt(cut, interviewBrief: text);
        prompt.Should().Contain("## Бриф интервью").And.Contain("ВВОДНАЯ-СТАРТА");
    }

    // ─── Директива: строка про этап интервью для нештабной фичи ───────────────────────────

    [Fact]
    public async Task Директива_НештатнаяФича_СтрокаИнтервью()
    {
        var owner = "u-siv-dir-" + Guid.NewGuid().ToString("N")[..8];
        var epic = MkEpic(owner);
        // Интервью-задача не доведена до Done и привязана к ключевому чату (KeyChat).
        _fx.Tasks.RecordInterviewStart(epic.Id, "interview");
        // Директива спрашивает этап интервью через Core-шов IFeatureInterviewStage
        // (S-IV доработка, M1): граница Prompts→Tasks закрыта, предикат тот же.
        var contributor = new OrchestratorDirectiveContributor(new FeatureInterviewStage(_fx.Tasks));

        // Нештабный чат (TeamImplement=null), этап интервью текущий — строка добавляется.
        var nonStaff = new Session { Id = KeyChat, PersonaId = "p-siv" };
        var ctx = new PromptSessionContext(nonStaff, owner, null, "/root", OrchestratorRole: true);
        var section = (await contributor.BuildAsync(ctx, "вопрос"))!.Sections.Single();
        section.Text.Should().Contain(OrchestratorDirective.InterviewStageLine,
            "нештабная фича с текущим этапом интервью получает строку директивы");
        section.Text.Should().StartWith(OrchestratorDirective.SectionText,
            "строка добавляется к секции, не заменяет её");

        // Штаб (TeamImplement != null) — строка НЕ дублируется: режим интервью в
        // TeamImplementPrompts (P2-2).
        var staff = new Session { Id = KeyChat, PersonaId = "p-siv", TeamImplement = new SessionTeamImplement() };
        var staffSection = (await contributor.BuildAsync(
            new PromptSessionContext(staff, owner, null, "/root", OrchestratorRole: true), "вопрос"))!
            .Sections.Single();
        staffSection.Text.Should().Be(OrchestratorDirective.SectionText,
            "штабу строка не дублируется");

        // Интервью закрыто (Done) — этап не текущий, строки нет.
        _fx.Tasks.RecordInterviewBrief(epic.Id, "бриф", InterviewBriefOutcomes.Held);
        var doneSection = (await contributor.BuildAsync(ctx, "вопрос"))!.Sections.Single();
        doneSection.Text.Should().Be(OrchestratorDirective.SectionText,
            "после закрытия интервью этап не текущий");
    }
}