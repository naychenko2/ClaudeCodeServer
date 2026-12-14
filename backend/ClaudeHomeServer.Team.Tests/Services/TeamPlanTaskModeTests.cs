using Microsoft.Extensions.DependencyInjection;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Protocol;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.Composition;
using ClaudeHomeServer.Services.Skills;
using ClaudeHomeServer.Services.Notes;
using ClaudeHomeServer.Services.Tasks;
using ClaudeHomeServer.Services.Knowledge;
using ClaudeHomeServer.Services.Llm;
using ClaudeHomeServer.Services.Team;
using ClaudeHomeServer.Tests.Helpers;
using FluentAssertions;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Logging.Abstractions;
using Moq;

namespace ClaudeHomeServer.Tests.Services;

// P2-6: режим «план ведёт задача» (Executor=task у этапа plan маршрута фичи штаба).
//
// Путь, который закрывают тесты поимённо:
// - ВстроенныйПланировщикНеВызван: при Executor=task RunTeamPlanningAsync отказывает —
//   карточка «план ведёт задача планировщика», CreateTeamPlanAsync/планировщик — 0;
// - ЗакрытаяPlanЗадача_ОднаКарточкаСШагами: адаптер (OnTeamTaskDoneAsync ДО
//   ResolveContextAsync) собирает TeamImplementPlan из PlanSteps — карточка v1, под-задачи
//   по шагам, исполнители по линиям (back → BackendExecutor, front → FrontendExecutor),
//   ExecutorRationale «подобрано по линии», без вызова модели;
// - ПовторноеЗавершение_БезВторойКарточки и ДваПараллельных_ОднаКарточка: маркер
//   <!-- ccs-team-plan-task:{task.Id} --> + CAS по PlanVersion под _waveLocks — повторная
//   доставка (resume, повторный доклад, гонка) вторую карточку не публикует;
// - СтараяЗадача_Игнорируется: plan-задача чужой фичи (нет штаба) и снятая (withdrawn) —
//   игнор с логом, карточки нет;
// - ИдущаяИтерацияStaff_НеПереключается: у штаба уже есть подтверждённая карточка плана
//   итерации — режим task НЕ включается посреди итерации (план доигрывается как staff);
// - КарточкаИСтраница_ОдинВидПлана: PlannedStep → TeamImplementPlan — та же структура,
//   что у плана штаба (один read-only вид, без второго формата);
// - ЗапуститьИИзменить_ЧерезDecideStageResult: Run = approved plan-задачи,
//   Edit = returned с комментарием (S-AP), второго механизма подтверждения нет.
//
// Фикстура — образцовая (TeamWaveServiceTests): настоящий SessionManager со всеми швами,
// TeamWaveService собран вручную (подписка TaskCompleted + TeamHandlers), планировщик —
// CountingPlanner (счётчик вызовов). Завершение plan-задачи идёт через Update(Done) —
// фоновый OnTaskDone и явный вызов OnTeamTaskDoneAsync в тестах сериализуются _waveLocks,
// карточка одна при любом порядке.
// Фикстура — НА КАЖДЫЙ ТЕСТ (образец — TeamPlanOnceTests, не IClassFixture):
// рассылка TestSessionBroadcaster и стор задач/сессий изолированы, снимки не накапливаются
// между тестами (в общем фикстуре класса сообщения предыдущего теста краснят ассерты
// «карточка одна»/«карточек нет»).
public class TeamPlanTaskModeTests : IDisposable
{
    private readonly Fixture _fx;
    private readonly string _dir;
    private readonly TaskManager _tasks;
    private readonly ProjectManager _projects;
    private readonly PersonaManager _personas;
    private readonly SessionManager _sessions;
    private readonly TeamWaveService _sut;
    private readonly TestSessionBroadcaster _broadcaster;
    private const string UserId = "user-1";
    private const string Username = "tester";

    public TeamPlanTaskModeTests()
    {
        _fx = new Fixture();
        _dir = _fx.Dir;
        _tasks = _fx.Tasks;
        _projects = _fx.Projects;
        _personas = _fx.Personas;
        _sessions = _fx.Sessions;
        _sut = _fx.Sut;
        _broadcaster = _fx.Broadcaster;
    }

    public void Dispose()
    {
        _fx.Dispose();
        GC.SuppressFinalize(this);
    }

    // Чат-штаб с фичей. taskMode=true — маршрут, у этапа plan ЯВНО Executor=task
    // (режим P2-6) и Approval=true (plan-задача при Done получает StageDecision
    // pending — S-AP). taskMode=false — штаб без маршрута (эталон формы: план штаба
    // встроенного планировщика). Состав исполнителей: бэкенд и фронтенд соотв.
    // специальностей.
    private async Task<(Session Session, TaskItem Epic, Persona Backend, Persona Frontend)>
        MakeTaskModeStabAsync(string name, bool taskMode = true)
    {
        var dir = Path.Combine(_dir, name);
        Directory.CreateDirectory(dir);
        var project = _projects.Create(name, dir, UserId, Username);

        var coordinator = _personas.Create(UserId, "Алекс", "Тимлид",
            null, null, null, null, PersonaScope.Project, project.Id, null, null, memoryEnabled: false);
        var backend = _personas.Create(UserId, "Денис", "Backend-разработчик",
            null, null, null, null, PersonaScope.Project, project.Id, null, null,
            memoryEnabled: false, specialty: PersonaSpecialty.BackendExecutor);
        var frontend = _personas.Create(UserId, "Кира", "Frontend-разработчик",
            null, null, null, null, PersonaScope.Project, project.Id, null, null,
            memoryEnabled: false, specialty: PersonaSpecialty.FrontendExecutor);

        var session = await _sessions.CreateAsync(project.Id, ClaudeMode.Auto,
            personaId: coordinator.Id);
        await _sessions.SetTeamImplementAsync(session.Id, enabled: true,
            coordinatorPersonaId: coordinator.Id, userId: UserId);
        ((ITeamRunState)_sessions).WithTeamState(session.Id, t =>
        {
            t.Phase = TeamImplementPhase.None;
            t.ExecutorPersonaIds = [backend.Id, frontend.Id];
            return true;
        });

        var epic = _tasks.Create(null, UserId, new CreateTaskRequest(
            Title: "Фича штаба " + name, Role: TaskRoles.Feature, SourceSessionId: session.Id,
            CreatedByHuman: false));
        if (taskMode)
            _tasks.ConfirmWorkflow(epic.Id, new FeatureWorkflow
            {
                TemplateId = "test-plan-task-mode",
                Scope = "global",
                Stages =
                [
                    new RouteStage { Id = "plan", Role = TaskRoles.Plan, Title = "План",
                        Approval = true, Executor = WorkflowStageExecutors.Task },
                    new RouteStage { Id = "step", Role = TaskRoles.Step, Title = "Шаги", After = ["plan"] },
                    // Этап final — как в боевом маршруте builtin-team: закрытие последней
                    // волны заводит final-задачу (EnsureFinalTaskAsync), без этапа маршрут
                    // отказывает в её создании («роль final снята маршрутом»).
                    new RouteStage { Id = "final", Role = TaskRoles.Final, Title = "Финал", After = ["step"] },
                ],
                ConfirmedVersion = 1,
                ConfirmedAt = DateTime.UtcNow,
            }, onlyIfUnconfirmed: false, source: WorkflowConfirmationSources.Human);
        ((ITeamRunState)_sessions).WithTeamState(session.Id, t => { t.FeatureId = epic.Id; return true; });
        return (_sessions.GetById(session.Id)!, epic, backend, frontend);
    }

    // plan-задача режима task: role=plan, фича штаба, шаги из PlanSteps.
    private TaskItem MakePlanTask(Session session, TaskItem epic, params PlannedStep[] steps) =>
        _tasks.Create(session.ProjectId!, UserId, new CreateTaskRequest(
            Title: "План фичи", Role: TaskRoles.Plan, FeatureId: epic.Id,
            SourceSessionId: session.Id, CreatedByHuman: false,
            PlanSteps: [.. steps]))!;

    // plan-задача с чатом доработки (LinkedSessionId) — ход возврата plan-задачи уходит в него.
    private TaskItem MakePlanTaskWithLinked(Session session, TaskItem epic, string linkedSessionId,
        params PlannedStep[] steps) =>
        _tasks.Create(session.ProjectId!, UserId, new CreateTaskRequest(
            Title: "План фичи", Role: TaskRoles.Plan, FeatureId: epic.Id,
            SourceSessionId: session.Id, CreatedByHuman: false,
            LinkedSessionId: linkedSessionId,
            PlanSteps: [.. steps]))!;

    // Стадия штаба — через единый читатель (та же проекция, что видит боевой код).
    private TeamImplementStage StageOf(string sessionId) =>
        TeamStageReader.Read(sessionId, _sessions.GetById(sessionId)!.TeamImplement!,
            (ITeamHistoryStore)_sessions, (ITeamRunState)_sessions, _tasks, null);

    // Завершение plan-задачи: Update(Done) — переход в Done ставит ResultVersion и
    // StageDecision pending (Approval=true маршрута) и стреляет TaskCompleted (фоновый
    // OnTaskDone). Тесты дополнительно зовут OnTeamTaskDoneAsync явно — порядок двух
    // вызовов не важен: _waveLocks сериализует, карточка одна.
    private TaskItem CompletePlanTask(TaskItem task)
    {
        _tasks.Update(task.Id, new UpdateTaskRequest(Status: TaskItemStatus.Done));
        return _tasks.GetById(task.Id)!;
    }

    private static PlannedStep Step(string stepRef, string title, string? lane = null,
        List<string>? acceptance = null) =>
        new() { StepRef = stepRef, Title = title, Lane = lane, Acceptance = acceptance };

    private List<T> Sent<T>() where T : ServerMessage =>
        _broadcaster.Session.Select(t => t.Message).OfType<T>().ToList();

    private TeamImplementPlan? PublishedPlan(string sessionId)
    {
        var card = Sent<TeamPlanMessage>().LastOrDefault();
        return card?.Plan;
    }

    // === P2-6 пункт 1: встроенный планировщик при Executor=task не вызывается ===
    //
    // Мутация «убрать отказ PlanLedByTask в RunTeamPlanningAsync» → красный:
    // планировщик зван (Calls=1), карточки «план ведёт задача» нет.
    [Fact]
    public async Task TaskРежим_ВстроенныйПланировщикНеВызван()
    {
        var (session, _, _, _) = await MakeTaskModeStabAsync("planner-not-called");

        await _sessions.StartTeamWorkAsync(session.Id, "вводная");

        _fx.Planner.Calls.Should().Be(0,
            "режим Executor=task: план ведёт задача, встроенный планировщик не запускается");
        // Карточка отказа «план ведёт задача планировщика» — в истории чата (молчаливых
        // тупиков не бывает), карточки плана нет.
        var escalations = (await _sessions.GetHistoryAsync(session.Id))
            .OfType<StoredTeamEscalationMessage>().Select(m => m.Escalation).ToList();
        escalations.Should().Contain(e => e.Title == "План ведёт задача планировщика",
            "человек получает карточку с объяснением режима, а не тишину");
        Sent<TeamPlanMessage>().Should().BeEmpty("карточка плана не создаётся");
    }

    // === P2-6 пункт 2: адаптер «закрытая plan-задача → карточка плана» ===
    //
    // 2 шага (back/front) → карточка v1, 2 под-задачи, исполнители по линиям
    // (BackendExecutor/FrontendExecutor состава), ExecutorRationale «подобрано по линии»,
    // фаза Confirming. Мутация «исполнитель не по линии (всегда первый из состава)» →
    // красный на ассерте ExecutorPersonaId фронтенда.
    [Fact]
    public async Task TaskРежим_ЗакрытаяPlanЗадача_ОднаКарточкаСШагами()
    {
        var (session, epic, backend, frontend) = await MakeTaskModeStabAsync("one-card-steps");
        var planTask = MakePlanTask(session, epic,
            Step("S1", "Бэкенд-шаг", "back"),
            Step("S2", "Фронтенд-шаг", "front"));

        CompletePlanTask(planTask);
        await _sut.OnTeamTaskDoneAsync(_tasks.GetById(planTask.Id)!);

        var cards = Sent<TeamPlanMessage>();
        cards.Should().HaveCount(1, "карточка плана одна");
        var plan = PublishedPlan(session.Id)!;
        plan.Version.Should().Be(1, "первая версия итерации");
        plan.Subtasks.Should().HaveCount(2, "по одному на шаг плана");
        // Идентичность под-задачи — StepRef шага (StepRef step-задачи при раздаче волны).
        plan.Subtasks[0].Id.Should().Be("S1");
        plan.Subtasks[1].Id.Should().Be("S2");
        plan.Subtasks[0].Title.Should().Be("Бэкенд-шаг");
        plan.Subtasks[1].Title.Should().Be("Фронтенд-шаг");
        plan.Subtasks.Should().OnlyContain(s => s.Wave == 1, "PlanSteps без After — одна волна");
        // Исполнители по линиям: back → BackendExecutor, front → FrontendExecutor.
        plan.Subtasks[0].ExecutorPersonaId.Should().Be(backend.Id,
            "линия back — бэкенд-персона состава");
        plan.Subtasks[1].ExecutorPersonaId.Should().Be(frontend.Id,
            "линия front — фронтенд-персона состава");
        plan.Subtasks.Should().OnlyContain(s => s.ExecutorRationale == "подобрано по линии",
            "исполнитель подобран детерминированно, без вызова модели");
        // Карточка ждёт «Запустить» — фаза Confirming, версия на состоянии.
        var team = _sessions.GetById(session.Id)!.TeamImplement!;
        team.PlanCardId.Should().Be(plan.Id);
        team.PlanVersion.Should().Be(1);
        team.Phase.Should().Be(TeamImplementPhase.Confirming);
        // Маркер адаптера в описании plan-задачи — «одна карточка на задачу».
        _tasks.GetById(planTask.Id)!.Description.Should()
            .Contain(TaskManager.PlanTaskMarker(planTask.Id));
    }

    // === Трассировка шагов плана (разрез «требования фичи и сходимость» §1, шаг 2B) ===
    // Задачный план: связи шагов на требования эпика (PlannedStep.Acceptance, R1…Rn) едут
    // в карточку (под-задачи с Id=StepRef) и далее — до Create step-задач волны.
    // Привязка к StepRef, а не к позиции: перестановка шагов не меняет соответствие.

    [Fact]
    public async Task TaskРежим_ТрассировкаШаговЕдетВСвязкахПоStepRef()
    {
        var (session, epic, _, _) = await MakeTaskModeStabAsync("trace-card");
        // Шаги в plan-задаче в обратном порядке (F1 первым): соответствие R держится на StepRef.
        var planTask = MakePlanTask(session, epic,
            Step("F1", "Фронтенд-шаг", "front", ["R2"]),
            Step("S1", "Бэкенд-шаг", "back", ["R1"]));

        CompletePlanTask(planTask);
        await _sut.OnTeamTaskDoneAsync(_tasks.GetById(planTask.Id)!);

        var plan = PublishedPlan(session.Id)!;
        var byRef = plan.Subtasks.ToDictionary(s => s.Id, StringComparer.Ordinal);
        byRef.Should().HaveCount(2);
        byRef["S1"].Title.Should().Be("Бэкенд-шаг");
        byRef["S1"].Acceptance.Should().Equal(new[] { "R1" }, "перестановка шагов не меняет соответствие");
        byRef["F1"].Title.Should().Be("Фронтенд-шаг");
        byRef["F1"].Acceptance.Should().Equal("R2");
    }

    [Fact]
    public async Task TaskРежим_БезСсылокШагиКакРаньше()
    {
        // Фича без ссылок у шагов: под-задачи карточки без трассировки (Acceptance=null) —
        // «без ссылок прежний результат».
        var (session, epic, _, _) = await MakeTaskModeStabAsync("trace-none");
        var planTask = MakePlanTask(session, epic,
            Step("S1", "Бэкенд-шаг", "back"),
            Step("S2", "Фронтенд-шаг", "front"));

        CompletePlanTask(planTask);
        await _sut.OnTeamTaskDoneAsync(_tasks.GetById(planTask.Id)!);

        var plan = PublishedPlan(session.Id)!;
        plan.Subtasks.Should().OnlyContain(s => s.Acceptance == null,
            "шаг плана без acceptance — у под-задачи нет трассировки");
    }

    [Fact]
    public async Task TaskРежим_ВолнаНесётСвязиШаговПланаВStepЗадачи()
    {
        var (session, epic, _, _) = await MakeTaskModeStabAsync("trace-wave");
        // Эпик с требованиями: текст критерия step-задачи — из эпика (единый источник истины).
        _tasks.Update(epic.Id, new UpdateTaskRequest(
            Acceptance: [new AcceptanceCriterion("R1", "первое"), new AcceptanceCriterion("R2", "второе")]));
        var planTask = MakePlanTask(session, epic,
            Step("S1", "Бэкенд-шаг", "back", ["R1"]),
            Step("S2", "Фронтенд-шаг", "front", ["R2"]));
        CompletePlanTask(planTask);
        await _sut.OnTeamTaskDoneAsync(_tasks.GetById(planTask.Id)!);
        var card = Sent<TeamPlanMessage>().Last(m => !m.Resolved);

        // «Запустить» по карточке — волна раздаётся по шагам плана.
        var ran = await _sessions.RespondTeamPlanAsync(session.Id, card.PlanId,
            TeamPlanDecision.Run, userId: UserId);
        ran.Should().NotBeNull();

        var steps = _tasks.GetBySourceSession(session.Id)
            .Where(t => t.Role == TaskRoles.Step).ToList();
        steps.Should().HaveCount(2, "волна роздана по шагам плана");
        // Step-задача несёт Covers: на каждый R — критерий с id/текстом эпика и Covers=[свой id].
        var s1 = steps.Single(t => t.StepRef == "S1");
        s1.Acceptance.Select(c => c.Id).Should().Equal("R1");
        s1.Acceptance[0].Text.Should().Be("первое");
        s1.Acceptance[0].Covers.Should().Equal("R1");
        var s2 = steps.Single(t => t.StepRef == "S2");
        s2.Acceptance.Single().Id.Should().Be("R2");
        s2.Acceptance.Single().Covers.Should().Equal("R2");
    }

    // === Покрытие требованиями (разрез «требования фичи и сходимость» §2.3, шаг 3A,
    // критерий c2 — задачный вид плана) ===
    // До создания задач (карточка Confirming, Run не нажат) карточка считается по
    // критериям под-задач именно этой опубликованной версии (PlannedStep.Acceptance →
    // TeamImplementSubtask.Acceptance, связи шага 2B): R1 покрыт, R2 нет → team_plan
    // несёт [R2]; следующая версия с обоими → []. Run покрытием не отклоняется.
    [Fact]
    public async Task TaskРежим_ПокрытиеТребованийДоСозданияЗадач()
    {
        var (session, epic, _, _) = await MakeTaskModeStabAsync("coverage-task");
        _tasks.Update(epic.Id, new UpdateTaskRequest(Acceptance:
        [
            new AcceptanceCriterion("R1", "первое"),
            new AcceptanceCriterion("R2", "второе"),
        ]));

        var planTask = MakePlanTask(session, epic,
            Step("S1", "Бэкенд-шаг", "back", ["R1"]),
            Step("S2", "Фронтенд-шаг", "front"));
        CompletePlanTask(planTask);
        await _sut.OnTeamTaskDoneAsync(_tasks.GetById(planTask.Id)!);

        // «До создания задач»: волна не роздана — step-задач в трекере нет.
        _tasks.GetBySourceSession(session.Id).Should().NotContain(
            t => t.Role == TaskRoles.Step, "arrange: Run не нажимался — задач нет");
        var v1 = PublishedPlan(session.Id)!;
        v1.Version.Should().Be(1);
        v1.UncoveredRequirementIds.Should().Equal(new[] { "R2" },
            "S1 покрывает R1, S2 без связи — R2 непокрыт");

        // v2 через «Изменить план»: plan-задача доработана (шаги покрывают оба R) и
        // завершена снова — карточка считается по новым критериям под-задач.
        var card = Sent<TeamPlanMessage>().Last(m => !m.Resolved);
        await _sessions.RespondTeamPlanAsync(session.Id, card.PlanId,
            TeamPlanDecision.Edit, feedback: "покрой R2", userId: UserId);
        _tasks.Update(planTask.Id, new UpdateTaskRequest(PlanSteps:
        [
            Step("S1", "Бэкенд-шаг", "back", ["R1", "R2"]),
            Step("S2", "Фронтенд-шаг", "front", ["R2"]),
        ]));
        _tasks.Update(planTask.Id, new UpdateTaskRequest(Status: TaskItemStatus.Done));
        await _sut.OnTeamTaskDoneAsync(_tasks.GetById(planTask.Id)!);

        var v2 = Sent<TeamPlanMessage>().Last(m => !m.Resolved);
        v2.Plan.Version.Should().Be(2, "перепланирование после возврата — версия vN+1");
        v2.Plan.UncoveredRequirementIds.Should().BeEmpty("следующая версия с обоими → []");

        // Run не отклоняется покрытием (условия запуска не меняются): волна раздаётся.
        var ran = await _sessions.RespondTeamPlanAsync(session.Id, v2.PlanId,
            TeamPlanDecision.Run, userId: UserId);
        ran.Should().NotBeNull();
    }

    // === Конкурентность (шаг 3A, критерий c3): LatePlanCoverage ===
    // Снимок на версию: два публикационных вызова, обратный порядок завершения. Новая
    // plan-задача (покрывает R1+R2) завершается ПЕРВОЙ и публикует карточку ([]);
    // старая (только R1) завершается ПОЗЖЕ — не подменяет новую ни в состоянии
    // (PlanCardId), ни в ленте (гард CAS по PlanVersion в TryAdaptPlanTaskAsync +
    // снимок покрытия своей версии в PublishTeamPlanAsync).
    // Мутация «снятие проверки версии (current.PlanVersion >= 1)» → красный: старая
    // публикует вторую карточку с [R2] и подменяет состояние.
    [Fact]
    public async Task LatePlanCoverage_СтараяPlanЗадачаПозднее_НеПодменяетНовую()
    {
        var (session, epic, _, _) = await MakeTaskModeStabAsync("late-plan-coverage");
        _tasks.Update(epic.Id, new UpdateTaskRequest(Acceptance:
        [
            new AcceptanceCriterion("R1", "первое"),
            new AcceptanceCriterion("R2", "второе"),
        ]));

        // Старая plan-задача заведена ПЕРВОЙ (покрывает только R1), новая — ВТОРОЙ
        // (покрывает оба требования). Ключи шагов РАЗНЕДЫ (S1/S2): общая замена планов
        // (TaskManager.InsertWithPlanReplacement, PlanReplaces ≥ половины ключей) сняла бы
        // старую как «заменённую планом» — сценарий свёлся бы к гарду withdrawn, а не к CAS.
        var planTaskOld = MakePlanTask(session, epic, Step("S1", "Старый шаг", "back", ["R1"]));
        var planTaskNew = MakePlanTask(session, epic,
            Step("S2", "Новый шаг", "back", ["R1", "R2"]));

        // Обратный порядок завершения публикаций: новая — первой.
        CompletePlanTask(planTaskNew);
        await _sut.OnTeamTaskDoneAsync(_tasks.GetById(planTaskNew.Id)!);
        var newCard = Sent<TeamPlanMessage>().Last(m => !m.Resolved);
        newCard.Plan.Version.Should().Be(1, "arrange: первая публикация итерации — v1");
        newCard.Plan.UncoveredRequirementIds.Should().BeEmpty(
            "arrange: новая версия покрывает оба требования");

        // Поздняя старая plan-задача — не подменяет новую.
        CompletePlanTask(planTaskOld);
        await _sut.OnTeamTaskDoneAsync(_tasks.GetById(planTaskOld.Id)!);

        var team = _sessions.GetById(session.Id)!.TeamImplement!;
        team.PlanCardId.Should().Be(newCard.PlanId,
            "поздняя старая версия не подменяет новую в состоянии");
        PublishedPlan(session.Id)!.UncoveredRequirementIds.Should().BeEmpty(
            "видна новая версия с её списком");
        Sent<TeamPlanMessage>().Should().HaveCount(1,
            "старая не публикует вторую карточку (CAS по PlanVersion)");
    }

    // === P2-6 пункт 3: повторная доставка завершения — без второй карточки ===
    //
    // Мутация «убрать маркер/CAS» → красный: вторая доставка публикует вторую карточку.
    [Fact]
    public async Task TaskРежим_ПовторноеЗавершение_БезВторойКарточки()
    {
        var (session, epic, _, _) = await MakeTaskModeStabAsync("repeat-delivery");
        var planTask = MakePlanTask(session, epic, Step("S1", "Шаг", "back"));

        CompletePlanTask(planTask);
        await _sut.OnTeamTaskDoneAsync(_tasks.GetById(planTask.Id)!);
        // Повторная доставка (resume, повторный доклад) — та же задача, статус не менялся.
        await _sut.OnTeamTaskDoneAsync(_tasks.GetById(planTask.Id)!);
        await _sut.OnTeamTaskDoneAsync(_tasks.GetById(planTask.Id)!);

        Sent<TeamPlanMessage>().Should().HaveCount(1,
            "маркер задачи + CAS по PlanVersion: повторную доставку карточка не дублирует");
    }

    // === P2-6 конкурентность: два одновременных завершения — одна карточка ===
    //
    // Мутация «убрать маркер/CAS» → красный: оба прохода под семафором публикуют карточку.
    [Fact]
    public async Task TaskРежим_ДваПараллельных_ОднаКарточка()
    {
        var (session, epic, _, _) = await MakeTaskModeStabAsync("two-parallel");
        var planTask = MakePlanTask(session, epic, Step("S1", "Шаг", "back"));

        CompletePlanTask(planTask);
        var task = _tasks.GetById(planTask.Id)!;
        // Два завершения одной plan-задачи одновременно (resume/повторный доклад):
        // сериализация — _waveLocks, ключ — маркер задачи + CAS по PlanVersion.
        await Task.WhenAll(
            _sut.OnTeamTaskDoneAsync(task),
            _sut.OnTeamTaskDoneAsync(task));

        Sent<TeamPlanMessage>().Should().HaveCount(1,
            "гонка двух завершений: карточка одна (маркер + CAS под семафором волны)");
    }

    // === P2-6 конкурентность: устаревшая задача игнорируется ===
    //
    // Мутация «убрать гард чужой фичи / withdrawn» → красный: карточка публикуется.
    [Fact]
    public async Task TaskРежим_СтараяЗадача_Игнорируется()
    {
        var (session, epic, _, _) = await MakeTaskModeStabAsync("stale-task");

        // 1) plan-задача ДРУГОЙ фичи (за штабом такой фичи нет) — адаптер её не трогает.
        var otherEpic = _tasks.Create(null, UserId, new CreateTaskRequest(
            Title: "Чужая фича", Role: TaskRoles.Feature, SourceSessionId: session.Id,
            CreatedByHuman: false));
        var foreignTask = _tasks.Create(session.ProjectId!, UserId, new CreateTaskRequest(
            Title: "План чужой фичи", Role: TaskRoles.Plan, FeatureId: otherEpic.Id,
            SourceSessionId: session.Id, CreatedByHuman: false,
            PlanSteps: [Step("S1", "Шаг", "back")]))!;
        CompletePlanTask(foreignTask);
        await _sut.OnTeamTaskDoneAsync(_tasks.GetById(foreignTask.Id)!);

        // 2) plan-задача своей фичи, но УЖЕ СНЯТАЯ (withdrawn) — игнор с логом.
        var withdrawnTask = MakePlanTask(session, epic, Step("S1", "Шаг", "back"));
        _tasks.Update(withdrawnTask.Id, new UpdateTaskRequest(
            Status: TaskItemStatus.Done,
            Verification: new TaskVerification
            {
                VerifiedAt = DateTime.UtcNow,
                Verdict = TaskVerdicts.Withdrawn,
                Notes = "заменено новой plan-задачей",
            }));
        await _sut.OnTeamTaskDoneAsync(_tasks.GetById(withdrawnTask.Id)!);

        Sent<TeamPlanMessage>().Should().BeEmpty(
            "устаревшие plan-задачи (чужая фича, снятая) карточку плана не публикуют");
    }

    // === P2-6 пункт 5: идущая итерация staff не переключается на режим task ===
    //
    // Мутация «убрать гард идущей итерации» → красный: адаптер публикует карточку
    // поверх подтверждённого плана штаба.
    [Fact]
    public async Task TaskРежим_ИдущаяИтерацияStaff_НеПереключается()
    {
        var (session, epic, _, _) = await MakeTaskModeStabAsync("staff-iteration-running");
        // Arrangement: у штаба уже есть карточка плана этой итерации, подтверждённая
        // человеком (PlanCardId != null, ApprovedPlanVersion > 0) — план доигрывается
        // как staff (P1-2), режим task посреди итерации не включается.
        // PlanVersion=0 намеренно (состояние противоречивое — в проде после публикации
        // всегда >= 1): оно ИЗОЛИРУЕТ гард от CAS по PlanVersion. В реалистичном
        // состоянии (PlanVersion >= 1) повторную карточку закрыл бы и один CAS, и мутация
        // «убрать гард» не покраснела бы; здесь без гарда адаптер доходит до публикации.
        ((ITeamRunState)_sessions).WithTeamState(session.Id, t =>
        {
            t.PlanCardId = "card-staff-iteration";
            t.PlanVersion = 0;
            t.ApprovedPlanVersion = 1;
            return true;
        });

        var planTask = MakePlanTask(session, epic, Step("S1", "Шаг", "back"));
        CompletePlanTask(planTask);
        await _sut.OnTeamTaskDoneAsync(_tasks.GetById(planTask.Id)!);

        Sent<TeamPlanMessage>().Should().BeEmpty(
            "режим task не включается посреди итерации: план доигрывается как staff");
        // Маркер не писан — адаптер задачу даже не публиковал.
        _tasks.GetById(planTask.Id)!.Description.Should()
            .NotContain(TaskManager.PlanTaskMarker(planTask.Id));
    }

    // === P2-6 пункт 2 (общий вид): PlannedStep → TeamImplementPlan — та же форма, что у плана штаба ===
    //
    // Карточка в чате и страница фичи рисуют один read-only вид (TeamPlanView): адаптер
    // не вводит второй формат. Мутация «второй формат плана (своя структура/адаптер)» →
    // красный на сравнении формы.
    [Fact]
    public async Task TaskРежим_КарточкаИСтраница_ОдинВидПлана()
    {
        // Эталон формы — план штаба (встроенный планировщик). Отдельный штаб: в штабе
        // режима task план штаба не публикуется (CAS по PlanVersion развёл бы два
        // источника в один штаб — здесь сравниваются ФОРМЫ, не один чат).
        var (staffSession, _, _, _) = await MakeTaskModeStabAsync("one-view-staff", taskMode: false);
        _fx.Planner.Answer = """
            {"summary":"План штаба","subtasks":[
              {"title":"Шаг штаба","goal":"Цель","doneCriteria":"тесты зелёные"}]}
            """;
        var (staffPlan, reason) = await _sessions.CreateTeamPlanAsync(staffSession.Id, "вводная штаба", UserId);
        reason.Should().BeNull();
        staffPlan.Should().NotBeNull();
        // Утверждение до лямбд/индексов: NotBeNull не обновляет null-состояние для
        // компилятора (грабли CS8602, досье 329a82a) — дальше работаем через «!».
        var staff = staffPlan!;

        // План из plan-задачи (адаптер) — штаб режима task.
        var (session, epic, _, _) = await MakeTaskModeStabAsync("one-view-task");
        var planTask = MakePlanTask(session, epic, Step("S1", "Шаг адаптера", "back"));
        CompletePlanTask(planTask);
        await _sut.OnTeamTaskDoneAsync(_tasks.GetById(planTask.Id)!);

        var adapterPlan = PublishedPlan(session.Id)!;
        // Та же структура: TeamImplementPlan с TeamImplementSubtask — один read-only вид
        // (карточка в чате и страница фичи), без второго формата и второго адаптера.
        adapterPlan.Should().BeAssignableTo<TeamImplementPlan>();
        adapterPlan.Subtasks.Should().BeAssignableTo<List<TeamImplementSubtask>>();
        staff.Subtasks.Should().BeAssignableTo<List<TeamImplementSubtask>>();
        // Форма под-задачи совпадает: те же заполненные поля, что у плана штаба.
        var staffSub = staff.Subtasks[0];
        var adapterSub = adapterPlan.Subtasks[0];
        adapterSub.Title.Should().NotBeNullOrWhiteSpace();
        adapterSub.Wave.Should().Be(staffSub.Wave > 0 ? staffSub.Wave : 1,
            "волна под-задачи — число ≥ 1, как у плана штаба");
        adapterSub.ExecutorRationale.Should().NotBeNullOrWhiteSpace(
            "исполнитель с обоснованием — как у плана штаба");
        // Карточка в ленте несёт ту же структуру (wire — тот же TeamPlanMessage).
        var card = Sent<TeamPlanMessage>().Last(m => m.PlanId == adapterPlan.Id);
        card.Plan.Should().BeSameAs(adapterPlan);
        card.Resolved.Should().BeFalse("карточка адаптера ждёт «Запустить», как карточка штаба");
    }

    // === P2-6 пункт 4: «Запустить»/«Изменить план» — через DecideStageResult (S-AP) ===
    //
    // Run = approved plan-задачи; Edit = returned с комментарием. Мутация «второй
    // механизм подтверждения (не DecideStageResult)» → красный на StageDecision.
    [Fact]
    public async Task TaskРежим_ЗапуститьИИзменить_ЧерезDecideStageResult()
    {
        var (session, epic, _, _) = await MakeTaskModeStabAsync("run-edit-decide");
        var planTask = MakePlanTask(session, epic, Step("S1", "Шаг", "back"));
        CompletePlanTask(planTask);
        await _sut.OnTeamTaskDoneAsync(_tasks.GetById(planTask.Id)!);

        // Arrange проверен: plan-задача ждёт решения (StageDecision pending — Approval=true).
        var pending = _tasks.GetById(planTask.Id)!;
        pending.StageDecision?.State.Should().Be(StageDecisionStates.Pending,
            "arrange: plan-задача режима task при Done ждёт решения человека (S-AP)");

        // === Edit: «Изменить план» = returned с комментарием ===
        var card = Sent<TeamPlanMessage>().Last();
        var edited = await _sessions.RespondTeamPlanAsync(session.Id, card.PlanId,
            TeamPlanDecision.Edit, feedback: "убери ревью", userId: UserId);
        edited.Should().NotBeNull("правка на подтверждении — легальный вход в перепланирование");

        var afterEdit = _tasks.GetById(planTask.Id)!;
        afterEdit.StageDecision!.State.Should().Be(StageDecisionStates.Returned,
            "«Изменить план» в режиме task = возврат plan-задачи на доработку");
        afterEdit.StageDecision.Comment.Should().Be("убери ревью",
            "комментарий правки — в решении по задаче");
        afterEdit.Status.Should().Be(TaskItemStatus.InProgress,
            "возврат открывает plan-задачу: перепланирование — когда задача завершится снова");
        // Встроенный планировщик НЕ зван (режим task): правка не пересобирается сервером.
        _fx.Planner.Calls.Should().Be(0,
            "в режиме task «Изменить план» не зовёт встроенного планировщика");

        // === Перепланирование: задача завершена снова — адаптер публикует v2 ===
        _tasks.Update(planTask.Id, new UpdateTaskRequest(Status: TaskItemStatus.Done));
        await _sut.OnTeamTaskDoneAsync(_tasks.GetById(planTask.Id)!);
        var v2 = Sent<TeamPlanMessage>().Last(m => !m.Resolved);
        v2.Plan.Version.Should().Be(2, "перепланирование после возврата — версия vN+1");

        // === Run: «Запустить» = approved plan-задачи ===
        // Решаем по актуальной карточке v2 (v1 погашена правкой как заменённая).
        var ran = await _sessions.RespondTeamPlanAsync(session.Id, v2.PlanId,
            TeamPlanDecision.Run, userId: UserId);
        ran.Should().NotBeNull();

        var afterRun = _tasks.GetById(planTask.Id)!;
        afterRun.StageDecision!.State.Should().Be(StageDecisionStates.Approved,
            "«Запустить» в режиме task = approved plan-задачи (DecideStageResult)");
        afterRun.StageDecision.By.Should().Be(UserId, "автор решения — человек");
        _sessions.GetById(session.Id)!.TeamImplement!.ApprovedPlanVersion.Should().Be(2,
            "волна стартует по подтверждённой версии");
    }

    // === P2-6 доработка, пункт 1: вторая итерация публикует v1 ===
    //
    // Идемпотентность адаптера привязана к задаче (маркер) и ТЕКУЩЕЙ итерации: состояние
    // плана (PlanVersion/ApprovedPlanVersion) обнуляется на входе новой итерации — в ветке
    // Idle StartTeamWorkAsync (TeamDecisionService.cs) и в ResetTeamIterationOnUserInput
    // (SessionManager.cs). Прежний глобальный барьер PlanVersion >= 1 краснит этот тест при
    // возврате старого отбора: вторая итерация упиралась в версию первой. Штатный переход:
    // Run → волна → закрытие step-задач → final Done → Idle → новая вводная → новая
    // plan-задача → ровно одна карточка v1.
    [Fact]
    public async Task TaskРежим_ВтораяИтерация_ПубликуетV1()
    {
        var (session, epic, _, _) = await MakeTaskModeStabAsync("second-iteration-v1");

        // Итерация 1: plan-задача A → карточка v1 → «Запустить» (Run).
        var planTaskA = MakePlanTask(session, epic, Step("S1", "Шаг итерации 1", "back"));
        CompletePlanTask(planTaskA);
        await _sut.OnTeamTaskDoneAsync(_tasks.GetById(planTaskA.Id)!);
        var cardV1 = Sent<TeamPlanMessage>().Last(m => !m.Resolved);
        cardV1.Plan.Version.Should().Be(1, "arrange: первая карточка итерации — v1");

        await _sessions.RespondTeamPlanAsync(session.Id, cardV1.PlanId,
            TeamPlanDecision.Run, userId: UserId);
        _sessions.GetById(session.Id)!.TeamImplement!.ApprovedPlanVersion.Should().Be(1,
            "arrange: итерация 1 подтверждена человеком");

        // Отработанная волна: step-задачи закрыты — волна закрывается, заводится final-задача.
        var stepTasks = _tasks.GetBySourceSession(session.Id)
            .Where(t => t.Role == TaskRoles.Step).ToList();
        stepTasks.Should().NotBeEmpty("arrange: волна роздана по шагам плана");
        foreach (var st in stepTasks)
        {
            _tasks.Update(st.Id, new UpdateTaskRequest(Status: TaskItemStatus.Done));
            await _sut.OnTeamTaskDoneAsync(_tasks.GetById(st.Id)!);
        }
        var finalTask = _tasks.GetBySourceSession(session.Id)
            .FirstOrDefault(t => t.Role == TaskRoles.Final);
        finalTask.Should().NotBeNull("закрытие последней волны заводит final-задачу (C1b1)");
        // Утверждение до обращения к полю: NotBeNull не обновляет null-состояние для
        // компилятора (грабли CS8602, досье 329a82a).
        _tasks.Update(finalTask!.Id, new UpdateTaskRequest(Status: TaskItemStatus.Done));
        StageOf(session.Id).Should().Be(TeamImplementStage.Idle,
            "arrange: итерация отработана — штаб в ожидании новой вводной");

        // Новая вводная: ветка Idle StartTeamWorkAsync обнуляет состояние плана итерации.
        await _sessions.StartTeamWorkAsync(session.Id, "новая вводная");
        var team = _sessions.GetById(session.Id)!.TeamImplement!;
        team.PlanVersion.Should().Be(0, "сброс итерации: версия плана обнуляется");
        team.ApprovedPlanVersion.Should().Be(0,
            "сброс итерации: подтверждение прошлой итерации снято");

        // Новая plan-задача итерации 2 — адаптер публикует ровно одну карточку v1.
        var planTaskB = MakePlanTask(session, epic, Step("S1", "Шаг итерации 2", "back"));
        CompletePlanTask(planTaskB);
        await _sut.OnTeamTaskDoneAsync(_tasks.GetById(planTaskB.Id)!);

        var cardsB = Sent<TeamPlanMessage>()
            .Where(m => !m.Resolved && m.PlanId != cardV1.PlanId).ToList();
        cardsB.Should().HaveCount(1, "вторая итерация публикует ровно одну карточку");
        cardsB[0].Plan.Version.Should().Be(1,
            "версия — признаку итерации: новая итерация начинается с v1");
        _tasks.GetById(planTaskB.Id)!.Description.Should()
            .Contain(TaskManager.PlanTaskMarker(planTaskB.Id), "маркер адаптера записан");

        // Повторная доставка не дублирует карточку (маркер задачи + CAS текущей итерации).
        await _sut.OnTeamTaskDoneAsync(_tasks.GetById(planTaskB.Id)!);
        Sent<TeamPlanMessage>().Where(m => !m.Resolved && m.PlanId != cardV1.PlanId)
            .Should().HaveCount(1, "повтор не дублирует карточку второй итерации");
    }

    // === P2-6 доработка, пункт 2: правка шлёт ход доработки в LinkedSessionId ===
    //
    // Edit кнопкой и правка текстом: returned для нужной версии plan-задачи + ОДИН ход в её
    // LinkedSessionId (только после Applied — повтор не дублирует ход); после Done — v2 без
    // вызова встроенного планировщика. При отказе (решение уже принято) карточка НЕ гасится.
    // Мутация «пропуск отправки хода» → красный на ассертах очереди LinkedSessionId.
    [Fact]
    public async Task TaskРежим_ПравкаШлётХодДоработкиВLinkedSessionId()
    {
        var (session, epic, _, _) = await MakeTaskModeStabAsync("edit-rework-turn");
        // Чат исполнителя плана занят: ход доработки встаёт в его очередь (наблюдаемо через GetPending).
        var executorChat = await _sessions.CreateAsync(session.ProjectId!, ClaudeMode.Auto);
        _sessions.GetById(executorChat.Id)!.Status = SessionStatus.Working;

        var planTask = MakePlanTaskWithLinked(session, epic, executorChat.Id,
            Step("S1", "Шаг", "back"));
        CompletePlanTask(planTask);
        await _sut.OnTeamTaskDoneAsync(_tasks.GetById(planTask.Id)!);
        var cardV1 = Sent<TeamPlanMessage>().Last(m => !m.Resolved);

        // === Правка текстом (маркер работы на подтверждении): returned + ход в LinkedSessionId ===
        await _sessions.StartTeamWorkAsync(session.Id, "убери ревью");
        var afterText = _tasks.GetById(planTask.Id)!;
        afterText.StageDecision!.State.Should().Be(StageDecisionStates.Returned,
            "правка текстом в режиме task = возврат plan-задачи");
        afterText.StageDecision.Comment.Should().Be("убери ревью",
            "комментарий правки — текст вводной");
        afterText.Status.Should().Be(TaskItemStatus.InProgress, "возврат открывает plan-задачу");
        _sessions.GetPending(executorChat.Id).Where(m => m.Text.Contains("убери ревью"))
            .Should().HaveCount(1, "правка текстом отправляет ОДИН ход в LinkedSessionId");
        _fx.Planner.Calls.Should().Be(0,
            "в режиме task правка не зовёт встроенного планировщика");

        // Перепланирование: задача завершена снова — адаптер публикует v2 (Replanning обходит CAS).
        _tasks.Update(planTask.Id, new UpdateTaskRequest(Status: TaskItemStatus.Done));
        await _sut.OnTeamTaskDoneAsync(_tasks.GetById(planTask.Id)!);
        var v2 = Sent<TeamPlanMessage>().Last(m => !m.Resolved);
        v2.Plan.Version.Should().Be(2, "перепланирование после возврата — версия vN+1");
        _fx.Planner.Calls.Should().Be(0, "v2 опубликован адаптером, не планировщиком");

        // === Edit кнопкой на v2: returned для версии 2 + второй ход ===
        var edited = await _sessions.RespondTeamPlanAsync(session.Id, v2.PlanId,
            TeamPlanDecision.Edit, feedback: "добавь тесты", userId: UserId);
        edited.Should().NotBeNull("правка на подтверждении — легальный вход в перепланирование");
        var afterButton = _tasks.GetById(planTask.Id)!;
        afterButton.StageDecision!.State.Should().Be(StageDecisionStates.Returned);
        afterButton.StageDecision.Version.Should().Be(2, "решение записано для версии v2");
        afterButton.StageDecision.Comment.Should().Be("добавь тесты");
        _sessions.GetPending(executorChat.Id).Where(m => m.Text.Contains("добавь тесты"))
            .Should().HaveCount(1, "Edit кнопкой отправляет ОДИН ход в LinkedSessionId");
        // Карточка v2 погашена как заменённая — решение записано (Applied).
        Sent<TeamPlanMessage>().Last(m => m.PlanId == v2.PlanId && m.Resolved)
            .Should().NotBeNull("карточка v2 погашена правкой кнопкой");

        // === Повтор того же Edit не дублирует ход ===
        // (решение уже записано: StageDecision не pending — FindTaskModePlan задачу не находит)
        var repeat = await _sessions.RespondTeamPlanAsync(session.Id, v2.PlanId,
            TeamPlanDecision.Edit, feedback: "повтор", userId: UserId);
        repeat.Should().BeNull("повторная правка отклонена: решение по plan-задаче уже записано");
        _sessions.GetPending(executorChat.Id).Where(m => m.Text.Contains("повтор"))
            .Should().BeEmpty("повтор одного Edit не дублирует ход");

        // === Отказ: решение по plan-задаче уже принято — карточка НЕ гасится ===
        var (session2, epic2, _, _) = await MakeTaskModeStabAsync("edit-refused-card");
        var executorChat2 = await _sessions.CreateAsync(session2.ProjectId!, ClaudeMode.Auto);
        _sessions.GetById(executorChat2.Id)!.Status = SessionStatus.Working;
        var planTask2 = MakePlanTaskWithLinked(session2, epic2, executorChat2.Id,
            Step("S1", "Шаг", "back"));
        CompletePlanTask(planTask2);
        await _sut.OnTeamTaskDoneAsync(_tasks.GetById(planTask2.Id)!);
        var cardV1b = Sent<TeamPlanMessage>().Last(m => !m.Resolved);
        // Решение по plan-задаче принято вообще (дверь task board): pending-решения нет.
        _tasks.DecideStageResult(planTask2.Id, _tasks.GetById(planTask2.Id)!.ResultVersion!.Value,
            StageDecisionStates.Approved, null, UserId);
        var refused = await _sessions.RespondTeamPlanAsync(session2.Id, cardV1b.PlanId,
            TeamPlanDecision.Edit, feedback: "правка после approval", userId: UserId);
        refused.Should().BeNull("отказ: plan-задача без pending-решения — правка не применяется");
        Sent<TeamPlanMessage>().Last(m => m.PlanId == cardV1b.PlanId).Resolved.Should().BeFalse(
            "при отказе действующая карточка НЕ гасится");
        _sessions.GetPending(executorChat2.Id).Should().BeEmpty("при отказе ход не отправляется");
    }

    // === P2-6 доработка, пункт 3: координатор исключён из состава адаптера ===
    //
    // Фолбэк состава (пустой явный список) — вся команда проекта, НО без координатора
    // (образец — ResolveCandidates, TeamPlanningService.cs:104-106). Шаги без линии
    // (other) раскидываются по кругу — при возврате старого отбора круг задевает
    // координатора, и тест краснеет.
    [Fact]
    public async Task TaskРежим_КоординаторНеВыбираетсяИзСостава()
    {
        var (session, epic, _, _) = await MakeTaskModeStabAsync("coordinator-excluded");
        // Пустой явный список — фолбэк «вся команда проекта».
        ((ITeamRunState)_sessions).WithTeamState(session.Id, t =>
        {
            t.ExecutorPersonaIds = [];
            return true;
        });
        var coordinatorId = _sessions.GetById(session.Id)!.TeamImplement!.CoordinatorPersonaId!;

        // 3 шага без линии: круг по составу покрывает весь состав без координатора.
        var planTask = MakePlanTask(session, epic,
            Step("S1", "Шаг 1"), Step("S2", "Шаг 2"), Step("S3", "Шаг 3"));
        CompletePlanTask(planTask);
        await _sut.OnTeamTaskDoneAsync(_tasks.GetById(planTask.Id)!);

        var plan = PublishedPlan(session.Id)!;
        plan.Subtasks.Should().HaveCount(3);
        plan.Subtasks.Should().OnlyContain(s => s.ExecutorPersonaId != coordinatorId,
            "координатор не выбирается исполнителем под-задач (фолбэк состава)");
        plan.Subtasks.Should().OnlyContain(s => s.ExecutorRationale == "подобрано по линии");
    }

    public sealed class Fixture : IDisposable
    {
        public readonly string Dir;
        public readonly TaskManager Tasks;
        public readonly ProjectManager Projects;
        public readonly PersonaManager Personas;
        public readonly SessionManager Sessions;
        public readonly TeamWaveService Sut;
        public readonly TestSessionBroadcaster Broadcaster = new();
        public readonly CountingPlanner Planner = new();

        public Fixture()
        {
            Dir = Path.Combine(Path.GetTempPath(), "team_plan_task_mode_" + Guid.NewGuid().ToString("N"));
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

            var planning = new TeamPlanningService(Personas, Planner);
            Sessions = CreateSessionManager(config, userStore, appSettings, planning);
            Sessions.SetTaskLookupForTests(new TaskLookupAdapter(Tasks));
            // TeamWaveService собирается вручную (как в TeamWaveServiceTests): подписка
            // TaskCompleted + TeamHandlers (WaveStarter/EscalationRaiser) — без него
            // адаптер plan-задачи и волна по «Запустить» не работают.
            Sut = new TeamWaveService(Sessions, Tasks, Projects, Broadcaster,
                NullLogger<TeamWaveService>.Instance, Personas);
        }

        private SessionManager CreateSessionManager(IConfiguration config, UserStore userStore,
            AppSettingsService appSettings, TeamPlanningService planning)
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
            var notesSvc = new NotesService(Projects, config, NullLogger<NotesService>.Instance);
            var notesKb = new NotesKnowledgeService(knowledge, notesSvc, userStore, config,
                NullLogger<NotesKnowledgeService>.Instance);
            var bindings = new PersonaBindingsService(Personas, Projects, wkStore,
                knowledge, new SkillsService(),
                userStore, config, NullLogger<PersonaBindingsService>.Instance,
                notes: notesSvc, notesKb: notesKb);
            var sandbox = new ClaudeHomeServer.Services.Execution.SandboxManager(config,
                NullLogger<ClaudeHomeServer.Services.Execution.SandboxManager>.Instance);
            var history = new ChatHistoryService(config);
            return SessionCoreTestHost.Build(Dir, s =>
            {
                s.AddSingleton<global::ClaudeHomeServer.Services.ProjectManager>(Projects);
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
                s.AddSingleton<global::Microsoft.Extensions.Logging.ILogger<global::ClaudeHomeServer.Services.SessionManager>>(NullLogger<global::ClaudeHomeServer.Services.SessionManager>.Instance);
                s.AddSingleton<global::ClaudeHomeServer.Services.Execution.ILauncherFactory>(TestLauncherFactory.Instance);
                s.AddSingleton<global::ClaudeHomeServer.Services.Execution.SandboxManager>(sandbox);
                s.AddSingleton<global::ClaudeHomeServer.Services.Team.TeamPlanningService>(planning);
                s.AddSingleton<global::ClaudeHomeServer.Services.Composition.ISessionBroadcaster>(Broadcaster);
            }).Manager;
        }

        public void Dispose()
        {
            Sessions.KillAllProcesses();
            Helpers.TestFs.DeleteDirectoryResilient(Dir);
        }
    }

    // Планировщик со счётчиком вызовов (образец — CountingPlanner TeamPlanOnceTests):
    // тесты режима task проверяют, что встроенный планировщик НЕ зван.
    public sealed class CountingPlanner : ICheapTextRunner
    {
        private int _calls;
        public int Calls => Volatile.Read(ref _calls);
        public string Answer = "{}";

        public bool UsesLocal(string actionKey) => false;
        public bool HasFreeRoute(string actionKey) => false;
        public bool HasRoute(string actionKey) => true;
        public string DescribeRoute(string actionKey, string? fallbackModel) => "claude";

        public Task<string> RunAsync(string actionKey, string prompt, string? fallbackModel = null,
            string? ownerId = null, object? jsonFormat = null, CancellationToken ct = default)
        {
            Interlocked.Increment(ref _calls);
            return Task.FromResult(Answer);
        }

        public Task<string?> RunLocalOrChosenAsync(string actionKey, string prompt, string? ownerId = null,
            object? jsonFormat = null, CancellationToken ct = default) => Task.FromResult<string?>(Answer);

        public Task<OneShotResult> RunDetailedAsync(string actionKey, string prompt,
            string? fallbackModel = null, string? ownerId = null, TimeSpan? timeout = null,
            int? maxTokens = null, object? jsonFormat = null, CancellationToken ct = default) =>
            throw new NotSupportedException();
    }
}