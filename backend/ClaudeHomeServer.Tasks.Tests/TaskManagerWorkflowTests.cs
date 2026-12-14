using System.Reflection;
using System.Text.Json;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.Tasks;
using ClaudeHomeServer.Services.Tasks.Projector;
using FluentAssertions;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging;
using Xunit;

namespace ClaudeHomeServer.Tasks.Tests;

// B2: маршрут эпика, слепок этапа и TaskManager.Create (разрез workflow §1, §3, §4; И3/И4/И7).
public class TaskManagerWorkflowTests : IDisposable
{
    private readonly string _dir = Path.Combine(Path.GetTempPath(), $"tmw-{Guid.NewGuid():N}");
    private readonly WorkflowTemplateStore _store;
    private readonly IConfiguration _config;
    private readonly TaskManager _tasks;
    // Тот же состав, но с включённой осью feature-workflow-auto-confirm: тесты источника и
    // pending-отчёта (B1) живут только под ней.
    private readonly TaskManager _auto;
    private readonly WorkflowTemplateStore _autoStore;
    private const string Owner = "u";

    public TaskManagerWorkflowTests()
    {
        Directory.CreateDirectory(_dir);
        _store = new WorkflowTemplateStore(Path.Combine(_dir, "workflow-templates.json"));
        _config = new ConfigurationBuilder()
            .AddInMemoryCollection(new Dictionary<string, string?> { ["DataPath"] = Path.Combine(_dir, "projects.json") })
            .Build();
        _tasks = new TaskManager(_config, workflows: _store);
        var autoDir = Path.Combine(_dir, "auto");
        Directory.CreateDirectory(autoDir);
        _autoStore = new WorkflowTemplateStore(Path.Combine(autoDir, "workflow-templates.json"));
        _auto = new TaskManager(new ConfigurationBuilder()
            .AddInMemoryCollection(new Dictionary<string, string?>
            {
                ["DataPath"] = Path.Combine(autoDir, "tasks.json"),
                ["Tasks:SaveDebounceMs"] = "0",
            }).Build(),
            workflows: _autoStore,
            flags: new FlagOn());
    }

    public void Dispose()
    {
        _tasks.Dispose();
        _auto.Dispose();
        try { Directory.Delete(_dir, recursive: true); } catch { /* уборка best-effort */ }
    }

    // Гейт включённой оси владельца (шов IFeatureFlagGate): только свой ключ, чужие оси — false.
    private sealed class FlagOn : ClaudeHomeServer.Services.Composition.IFeatureFlagGate
    {
        public bool IsEnabled(string userId, string key) => key == FeatureFlagKeys.FeatureWorkflowAutoConfirm;
    }

    // Шаблон и эпик с чатом-источником в дереве с включённой осью: единственный состав, где
    // авто-путь (onlyIfUnconfirmed) пишет pending-отчёт.
    private (TaskItem Epic, WorkflowTemplate Tpl) AutoEpic()
    {
        var tpl = _autoStore.Save(new WorkflowTemplate
        {
            Name = "тест",
            Stages =
            [
                new() { Role = TaskRoles.Plan },
                new() { Role = TaskRoles.Step },
                new() { Role = TaskRoles.Qa, Presence = WorkflowStagePresence.Optional },
                new() { Role = TaskRoles.Final },
            ],
        }, WorkflowTemplateScope.Global);
        var epic = _auto.Create(null, Owner, new CreateTaskRequest("фича", Role: TaskRoles.Feature, SourceSessionId: "s1"));
        return (epic, tpl);
    }

    private FeatureWorkflow RouteOf(WorkflowTemplate tpl, List<string>? skipped = null) => new()
    {
        TemplateId = tpl.Id, Scope = "global", Stages = WorkflowGraph.Resolve(tpl, skipped ?? []),
        Skipped = skipped ?? [], ConfirmedVersion = tpl.Version, ConfirmedAt = DateTime.UtcNow,
    };

    // B11: Presence шаблона предложения по ключу стадии проекции: optional остаётся optional, on — on,
    // off не входит; нет предложения или шаблона — null.
    [Fact]
    public void ProposalPresence_БыстрыйТрек_OffВыпадает_OptionalОстаётся()
    {
        var fast = _store.List(null).First(e => e.Template.BuiltInKey == WorkflowTemplateStore.FastTrackKey).Template;
        var epic = new TaskItem
        {
            Id = "e", Role = TaskRoles.Feature,
            WorkflowProposal = new WorkflowProposal { TemplateId = fast.Id, Scope = "global" },
        };

        var presence = _tasks.ProposalPresence(epic);

        presence.Should().NotBeNull();
        presence!["plan"].Should().Be(WorkflowStagePresence.Optional);
        presence["prod"].Should().Be(WorkflowStagePresence.On);
        presence.Should().NotContainKey("qa").And.NotContainKey("cut").And.NotContainKey("design");
        _tasks.ProposalPresence(new TaskItem { Id = "e2", Role = TaskRoles.Feature }).Should().BeNull();
        _tasks.ProposalPresence(new TaskItem
        {
            Id = "e3", Role = TaskRoles.Feature, WorkflowProposal = new WorkflowProposal { TemplateId = "нет-такого" },
        }).Should().BeNull();
    }

    // Граф предложения: off убран, optional остался, After обходит убранный этап.
    [Fact]
    public void ProposalRoute_БыстрыйТрек_OffУбран_OptionalОстался_AfterОбходитУбранный()
    {
        var fast = _store.List(null).First(e => e.Template.BuiltInKey == WorkflowTemplateStore.FastTrackKey).Template;
        var epic = new TaskItem
        {
            Id = "r1", Role = TaskRoles.Feature,
            WorkflowProposal = new WorkflowProposal { TemplateId = fast.Id, Scope = "global" },
        };
        var route = _tasks.ProposalRoute(epic)!;
        route.Should().NotBeNull();
        route.Select(r => r.Role).Should().Equal(TaskRoles.Plan, TaskRoles.Step, TaskRoles.Review, TaskRoles.Final, TaskRoles.Merge);
        route.Select(r => r.Role).Should().NotContain([TaskRoles.Cut, TaskRoles.Design, TaskRoles.Qa]);
        // plan стоит после убранных cut/design: корень, а не ссылка на несуществующий этап.
        route.First(r => r.Role == TaskRoles.Plan).After.Should().BeEmpty();
        route.First(r => r.Role == TaskRoles.Final).After.Should().Equal(TaskRoles.Review);
    }

    [Fact]
    public void ProposalRoute_ПредложенияИлиШаблонаНет_Null()
    {
        _tasks.ProposalRoute(new TaskItem { Id = "r2", Role = TaskRoles.Feature }).Should().BeNull();
        _tasks.ProposalRoute(new TaskItem
        {
            Id = "r3", Role = TaskRoles.Feature, WorkflowProposal = new WorkflowProposal { TemplateId = "нет-такого" },
        }).Should().BeNull();
    }

    // Scope берётся из предложения: шаблон проекта находится только при scope=project и ProjectId эпика.
    [Fact]
    public void ProposalRoute_ScopeИзПредложения_ШаблонПроектаНеВидногоВГлобальном()
    {
        var saved = _store.Save(Template(), WorkflowTemplateScope.Project, "p1");
        TaskItem EpicWith(string scope) => new()
        {
            Id = "r4-" + scope, Role = TaskRoles.Feature, ProjectId = "p1",
            WorkflowProposal = new WorkflowProposal { TemplateId = saved.Id, Scope = scope },
        };

        _tasks.ProposalRoute(EpicWith("project")).Should().NotBeNull();
        _tasks.ProposalRoute(EpicWith("global")).Should().BeNull();
    }

    // Проводка tasks.ProposalRoute во все публичные пути проектора: забытый делегат в любой точке
    // возвращает предложению легаси-колонку 0 (ложное «⇉ параллельно»).
    [Fact]
    public void FeatureProjector_ПубличныеПути_ПредложениеРисуетсяПоГрафуШаблона()
    {
        var fast = _store.List(null).First(e => e.Template.BuiltInKey == WorkflowTemplateStore.FastTrackKey).Template;
        var epic = _tasks.Create(null, Owner, new CreateTaskRequest("фича", Role: TaskRoles.Feature));
        _tasks.SetWorkflowProposal(epic.Id, new WorkflowProposal { TemplateId = fast.Id, Scope = "global", ProposedAt = DateTime.UtcNow });
        var projector = new FeatureProjector(_tasks);

        var runs = new Dictionary<string, FeatureRun?>
        {
            ["Project"] = projector.Project(epic.Id, Owner),
            ["ProjectFull"] = projector.ProjectFull(epic.Id, Owner),
            ["ProjectAll"] = projector.ProjectAll(Owner).FirstOrDefault(r => r.FeatureId == epic.Id),
        };

        foreach (var (path, run) in runs)
        {
            run.Should().NotBeNull(path);
            var columns = run!.Stages.Select(x => x.Column).ToList();
            columns.Should().Equal(Enumerable.Range(0, columns.Count), path);
            columns.Count.Should().BeGreaterThan(1, path);
        }
    }

    private static WorkflowTemplate Template(string prompt = "p1") => new()
    {
        Name = "тест",
        Stages =
        [
            new() { Role = TaskRoles.Plan },
            new() { Role = TaskRoles.Step, Prompt = prompt, StallMinutes = 1, PersonaId = "persona-step", DisallowedTools = ["Bash"] },
            new() { Role = TaskRoles.Review, Specialty = PersonaSpecialty.Reviewer },
            new() { Role = TaskRoles.Qa, Presence = WorkflowStagePresence.Optional },
            new() { Role = TaskRoles.Final },
            new() { Role = TaskRoles.Merge },
        ],
    };

    // Линейный маршрут по ролям: id этапа = роль, After = предыдущий (разрез 2 §0.3).
    private static List<RouteStage> Linear(IEnumerable<string> roles)
    {
        var list = roles.ToList();
        return list.Select((r, i) => new RouteStage { Id = r, Role = r, After = i == 0 ? [] : [list[i - 1]] }).ToList();
    }

    private TaskItem Epic(WorkflowTemplate? saved = null, params string[] skipped)
    {
        var epic = _tasks.Create(null, Owner, new CreateTaskRequest("фича", Role: TaskRoles.Feature));
        if (saved is null) return epic;
        var route = saved.Stages.Select(s => s.Role).Where(r => !skipped.Contains(r)).ToList();
        _tasks.ConfirmWorkflow(epic.Id, new FeatureWorkflow
        {
            TemplateId = saved.Id, Scope = "global", Stages = Linear(route), Skipped = skipped.ToList(),
            ConfirmedVersion = saved.Version, ConfirmedAt = DateTime.UtcNow,
        });
        return epic;
    }

    private TaskItem Step(TaskItem epic, string? role = TaskRoles.Step, string? personaId = null, string? title = "шаг") =>
        _tasks.Create(null, Owner, new CreateTaskRequest(title!, FeatureId: epic.Id, Role: role, PersonaId: personaId, StepRef: "B1"));

    private TaskManager TasksWithPersonas(params Persona[] personas) =>
        new(_config, workflows: _store, personas: new FakePersonaLookup(personas));

    private sealed class FakePersonaLookup(params Persona[] items) : IPersonaLookup
    {
        public Persona? GetByIdInternal(string id) => items.FirstOrDefault(p => p.Id == id);
        public IReadOnlyCollection<Persona> GetAllInternal() => items;
    }

    // Логгер с захватом уровня/текста — тот же приём, что у RecordingLogger и CapturingLogger
    // в соседних файлах: утверждения о фактических записях лога, а не об отсутствии падения.
    private sealed class CapturingLogger<T> : ILogger<T>
    {
        public List<(LogLevel Level, string Text)> Entries { get; } = new();
        public IDisposable? BeginScope<TState>(TState state) where TState : notnull => null;
        public bool IsEnabled(LogLevel logLevel) => true;
        public void Log<TState>(LogLevel logLevel, EventId eventId, TState state,
            Exception? exception, Func<TState, Exception?, string> formatter) =>
            Entries.Add((logLevel, formatter(state, exception)));
    }

    // Эпик с подтверждённым маршрутом «все роли шаблона» в заданном менеджере.
    private TaskItem EpicIn(TaskManager tasks, WorkflowTemplate tpl, string? projectId = null)
    {
        var epic = tasks.Create(projectId, Owner, new CreateTaskRequest("фича", Role: TaskRoles.Feature));
        tasks.ConfirmWorkflow(epic.Id, new FeatureWorkflow
        {
            TemplateId = tpl.Id, Scope = "global", Stages = Linear(tpl.Stages.Select(s => s.Role)),
            Skipped = [], ConfirmedVersion = tpl.Version, ConfirmedAt = DateTime.UtcNow,
        });
        return epic;
    }

    [Fact]
    public void Create_ЭпикБезWorkflow_StageNull_Легаси()
    {
        var epic = Epic();
        Step(epic).Stage.Should().BeNull();
    }

    [Fact]
    public void Create_СлепокИзТекущейВерсии_КлампСтоллаИПерсонаИзЭтапа()
    {
        var tpl = _store.Save(Template(), WorkflowTemplateScope.Global);
        var epic = Epic(tpl);

        var step = Step(epic);

        step.Stage.Should().NotBeNull();
        step.Stage!.TemplateId.Should().Be(tpl.Id);
        step.Stage.TemplateVersion.Should().Be(1);
        step.Stage.Role.Should().Be(TaskRoles.Step);
        step.Stage.Prompt.Should().Be("p1");
        step.Stage.StallMinutes.Should().Be(5, "NormalizeStall поднимает 1 до пола 5");
        step.Stage.DisallowedTools.Should().Equal("Bash");
        step.PersonaId.Should().Be("persona-step", "personaId предзаполнен из этапа");
        step.Assignee.Should().Be(TaskItemAssignee.Claude);
    }

    // Ячейки effort этапа копируются в слепок при создании задачи (BuildStageSnapshot).
    [Fact]
    public void Create_СлепокНесётEffortЯчейкиЭтапа()
    {
        var tpl = Template();
        var stepStage = tpl.Stages.First(s => s.Role == TaskRoles.Step);
        stepStage.EffortStrong = "xhigh";
        stepStage.EffortWeak = " low ";
        var saved = _store.Save(tpl, WorkflowTemplateScope.Global);

        var step = Step(Epic(saved));

        step.Stage!.EffortStrong.Should().Be("xhigh");
        step.Stage.EffortWeak.Should().Be("low", "стор нормализует ячейку ещё до слепка");
        step.Stage.EffortMedium.Should().BeNull("ячейка не задана");
    }

    // 2A (шаг фичи «требования фичи и сходимость»): флаг требований фичи проходит цепочку
    // сохранение → подтверждение → слепок: задача этапа получает в слепок ЗАМОРОЖЕННЫЙ из
    // маршрута флаг. Правка шаблона после подтверждения не меняет слепки новых задач:
    // подтверждённый маршрут не читает свежую настройку задним числом.
    [Fact]
    public void Create_СлепокНесётФлагТребованийИзЗамороженногоМаршрута()
    {
        var tpl = _store.Save(new WorkflowTemplate
        {
            Name = "флаг-режем",
            Stages =
            [
                new() { Role = TaskRoles.Interview, Presence = WorkflowStagePresence.Optional, RequireRequirements = true },
                new() { Role = TaskRoles.Cut, RequireRequirements = true },
                new() { Role = TaskRoles.Step },
                new() { Role = TaskRoles.Final },
                new() { Role = TaskRoles.Merge },
            ],
        }, WorkflowTemplateScope.Global);
        var epic = _tasks.Create(null, Owner, new CreateTaskRequest("фича", Role: TaskRoles.Feature));
        _tasks.ConfirmWorkflow(epic.Id, RouteOf(tpl));

        var cut = _tasks.Create(null, Owner, new CreateTaskRequest("нарезка", FeatureId: epic.Id,
            Role: TaskRoles.Cut, StageId: "cut"));
        cut.Stage!.RequireRequirements.Should().BeTrue("флаг заморожен в маршруте и едет в слепок");

        // Шаблон отредактирован ПОСЛЕ подтверждения (флаг снят) — маршрут заморожен:
        // слепок новой задачи прежнего маршрута несёт прежнее значение.
        var v2 = _store.Get(tpl.Id, WorkflowTemplateScope.Global)!;
        v2.Stages.Single(s => s.Role == TaskRoles.Cut).RequireRequirements = false;
        _store.Save(v2, WorkflowTemplateScope.Global);

        var cut2 = _tasks.Create(null, Owner, new CreateTaskRequest("нарезка-2", FeatureId: epic.Id,
            Role: TaskRoles.Cut, StageId: "cut"));
        cut2.Stage!.RequireRequirements.Should().BeTrue(
            "подтверждённый маршрут не читает свежую настройку задним числом: "
            + "слепок берёт флаг из маршрута, а не из шаблона");
    }

    [Fact]
    public void Create_ПереданныйPersonaId_НеПерезаписываетсяЭтапом()
    {
        var epic = Epic(_store.Save(Template(), WorkflowTemplateScope.Global));
        Step(epic, personaId: "other").PersonaId.Should().Be("other");
    }

    // Персона этапа приходит из шаблона мимо входных врат дверей (TaskPersonaGate): при
    // подстановке проверяем существование и владельца — недоступного исполнителя не ставим.
    [Fact]
    public void Create_ПерсонаЭтапа_НеНайдена_Отказ()
    {
        var tpl = _store.Save(Template(), WorkflowTemplateScope.Global);
        var tasks = TasksWithPersonas();
        var epic = EpicIn(tasks, tpl);

        var act = () => tasks.Create(null, Owner, new CreateTaskRequest("шаг", FeatureId: epic.Id,
            Role: TaskRoles.Step, StepRef: "B1"));

        act.Should().Throw<InvalidOperationException>().Which.Message.Should().Contain("не найдена или недоступна");
    }

    [Fact]
    public void Create_ПерсонаЭтапа_ЧужогоВладельца_Отказ()
    {
        var tpl = _store.Save(Template(), WorkflowTemplateScope.Global);
        var tasks = TasksWithPersonas(new Persona { Id = "persona-step", OwnerId = "чужой", Name = "Ч" });
        var epic = EpicIn(tasks, tpl);

        var act = () => tasks.Create(null, Owner, new CreateTaskRequest("шаг", FeatureId: epic.Id,
            Role: TaskRoles.Step, StepRef: "B1"));

        act.Should().Throw<InvalidOperationException>().Which.Message.Should().Contain("не найдена или недоступна");
    }

    [Fact]
    public void Create_ПерсонаЭтапа_ПроектнаяЧужогоПроекта_Отказ()
    {
        var tpl = _store.Save(Template(), WorkflowTemplateScope.Global);
        var tasks = TasksWithPersonas(new Persona
        {
            Id = "persona-step", OwnerId = Owner, Name = "П", Scope = PersonaScope.Project, ProjectId = "p2",
        });
        var epic = EpicIn(tasks, tpl, "p1");

        var act = () => tasks.Create("p1", Owner, new CreateTaskRequest("шаг", FeatureId: epic.Id,
            Role: TaskRoles.Step, StepRef: "B1"));

        act.Should().Throw<InvalidOperationException>().Which.Message.Should().Contain("только задачи своего проекта");
    }

    [Fact]
    public void Create_ПерсонаЭтапа_СвоегоВладельца_Подставляется()
    {
        var tpl = _store.Save(Template(), WorkflowTemplateScope.Global);
        var tasks = TasksWithPersonas(new Persona { Id = "persona-step", OwnerId = Owner, Name = "С" });
        var epic = EpicIn(tasks, tpl);

        var step = tasks.Create(null, Owner, new CreateTaskRequest("шаг", FeatureId: epic.Id,
            Role: TaskRoles.Step, StepRef: "B1"));

        step.PersonaId.Should().Be("persona-step");
        step.Assignee.Should().Be(TaskItemAssignee.Claude);
    }

    // R-B2-дельта: отсутствие шва персон (поломка сборки DI, в бою шв зарегистрирован) не молчит:
    // путь подтверждённого маршрута не падает и поведение не меняется (персона подставляется),
    // но в логе — предупреждение об отсутствующем шве и пропущенной проверке.
    [Fact]
    public void Create_ПерсонаЭтапа_БезШваПерсон_НеПадает_ЛогируетПредупреждение()
    {
        var tpl = _store.Save(Template(), WorkflowTemplateScope.Global);
        var log = new CapturingLogger<TaskManager>();
        var tasks = new TaskManager(_config, workflows: _store, log: log);
        var epic = EpicIn(tasks, tpl);

        var step = tasks.Create(null, Owner, new CreateTaskRequest("шаг", FeatureId: epic.Id,
            Role: TaskRoles.Step, StepRef: "B1"));

        step.PersonaId.Should().Be("persona-step", "без шва поведение не меняется: персона подставляется");
        log.Entries.Should().Contain(e => e.Level == LogLevel.Warning
                && e.Text.Contains("IPersonaLookup")
                && e.Text.Contains("persona-step")
                && e.Text.Contains("пропущена"),
            "проверка персоны этапа без шва не должна проходить молча");
    }

    [Fact]
    public void Create_SpecialtyЭтапа_НеЗаполняетPersonaId_ПодсказкаВСлепке()
    {
        var epic = Epic(_store.Save(Template(), WorkflowTemplateScope.Global));
        var review = Step(epic, TaskRoles.Review);
        review.PersonaId.Should().BeNull();
        review.Stage!.Specialty.Should().Be(PersonaSpecialty.Reviewer);
    }

    [Fact]
    public void Create_РольСнятаМаршрутом_Отказ_СостояниеНеМеняется()
    {
        var epic = Epic(_store.Save(Template(), WorkflowTemplateScope.Global), TaskRoles.Qa);
        var before = _tasks.GetByOwner(Owner).Count;

        var act = () => Step(epic, TaskRoles.Qa);

        act.Should().Throw<InvalidOperationException>().Which.Message.Should().Contain("этап пропущен маршрутом");
        _tasks.GetByOwner(Owner).Count.Should().Be(before);
    }

    [Fact]
    public void Create_Rework_БерётЭтапStep()
    {
        var epic = Epic(_store.Save(Template("pr"), WorkflowTemplateScope.Global));
        var review = Step(epic, TaskRoles.Review);

        var rework = _tasks.Create(null, Owner, new CreateTaskRequest("доработка", FeatureId: epic.Id,
            Role: TaskRoles.Rework, StepRef: "B1", ReviewOf: [review.Id]));

        rework.Stage!.Role.Should().Be(TaskRoles.Step);
        rework.Stage.Prompt.Should().Be("pr");
    }

    [Fact]
    public void Create_ЗадачаЭпикаБезЯвнойРоли_НеПолучаетСлепка()
    {
        var epic = Epic(_store.Save(Template(), WorkflowTemplateScope.Global), TaskRoles.Qa);

        var defect = _tasks.Create(null, Owner, new CreateTaskRequest("баг", FeatureId: epic.Id,
            Kind: TaskKind.Defect, Repro: new DefectRepro { Steps = "шаги" }));

        defect.Role.Should().Be(TaskRoles.Qa, "роль дефекту ставит сервер");
        defect.Stage.Should().BeNull("автороль маршрутом не режется, дефект не теряем");
    }

    [Fact]
    public void Create_ШаблонУдалёнПослеПодтверждения_СлепокБезПолейЭтапа_НеПадает()
    {
        var tpl = _store.Save(Template(), WorkflowTemplateScope.Global);
        var epic = Epic(tpl);
        _store.Delete(tpl.Id, WorkflowTemplateScope.Global);

        var step = Step(epic);

        step.Stage.Should().NotBeNull();
        step.Stage!.TemplateId.Should().Be(tpl.Id);
        step.Stage.TemplateVersion.Should().Be(1, "версия — из подтверждения");
        step.Stage.Role.Should().Be(TaskRoles.Step);
        step.Stage.Prompt.Should().BeNull();
        step.Stage.StallMinutes.Should().BeNull();
        step.PersonaId.Should().BeNull();
    }

    [Fact]
    public void Create_ПравкаШаблона_ДаётСлепокСледующейЗадачи_СтарыйНеТронут()
    {
        var tpl = _store.Save(Template("p1"), WorkflowTemplateScope.Global);
        var epic = Epic(tpl);
        var first = Step(epic);

        var next = Template("p2"); next.Id = tpl.Id;
        _store.Save(next, WorkflowTemplateScope.Global);
        var second = Step(epic);

        first.Stage!.Prompt.Should().Be("p1");
        first.Stage.TemplateVersion.Should().Be(1);
        second.Stage!.Prompt.Should().Be("p2");
        second.Stage.TemplateVersion.Should().Be(2);
    }

    [Fact]
    public void PlanSteps_КиндQaУСнятойРоли_Отказ_НаCreateИНаUpdate()
    {
        var epic = Epic(_store.Save(Template(), WorkflowTemplateScope.Global), TaskRoles.Qa);
        List<PlannedStep> Steps(string kind) =>
            [new() { StepRef = "B1", Title = "шаг" }, new() { StepRef = "QA1", Title = "проверка", Kind = kind }];

        var create = () => _tasks.Create(null, Owner, new CreateTaskRequest("план", FeatureId: epic.Id,
            Role: TaskRoles.Plan, PlanSteps: Steps(PlannedStep.KindQa)));
        create.Should().Throw<InvalidOperationException>().Which.Message.Should().Contain("этап пропущен маршрутом");

        var ok = _tasks.Create(null, Owner, new CreateTaskRequest("план", FeatureId: epic.Id,
            Role: TaskRoles.Plan, PlanSteps: Steps(PlannedStep.KindReview)));
        var update = () => _tasks.Update(ok.Id, new UpdateTaskRequest(PlanSteps: Steps(PlannedStep.KindQa)));
        update.Should().Throw<InvalidOperationException>().Which.Message.Should().Contain("этап пропущен маршрутом");
        _tasks.GetById(ok.Id)!.PlanSteps!.Select(s => s.Kind).Should().Contain(PlannedStep.KindReview);
    }

    [Fact]
    public void PlanSteps_ЭпикБезWorkflow_КиндQaПроходит()
    {
        var epic = Epic();
        var plan = _tasks.Create(null, Owner, new CreateTaskRequest("план", FeatureId: epic.Id, Role: TaskRoles.Plan,
            PlanSteps: [new() { StepRef = "B1", Title = "шаг" }, new() { StepRef = "QA1", Title = "п", Kind = PlannedStep.KindQa }]));
        plan.PlanSteps.Should().HaveCount(2);
    }

    // Смена роли после создания проходит проверку маршрута, как и Create: роль этапа,
    // снятая маршрутом эпика, → отказ; Stage при этом не переписывается (И3/И4).
    [Fact]
    public void Update_СменаРолиНаСнятуюМаршрутом_Отказ()
    {
        var epic = Epic(_store.Save(Template(), WorkflowTemplateScope.Global), TaskRoles.Qa);
        var task = _tasks.Create(null, Owner, new CreateTaskRequest("задача", FeatureId: epic.Id));

        var act = () => _tasks.Update(task.Id, new UpdateTaskRequest(Role: TaskRoles.Qa));

        act.Should().Throw<InvalidOperationException>().Which.Message.Should().Contain("этап пропущен маршрутом");
        var stored = _tasks.GetById(task.Id)!;
        stored.Role.Should().BeNull("отказ до мутации");
        stored.Stage.Should().BeNull();
    }

    // Правка задачи, у которой роль не менялась (дефект с авто-qa при снятом qa), не отказывает.
    [Fact]
    public void Update_ПравкаБезСменыРоли_ДефектСАвтоQa_Проходит()
    {
        var epic = Epic(_store.Save(Template(), WorkflowTemplateScope.Global), TaskRoles.Qa);
        var defect = _tasks.Create(null, Owner, new CreateTaskRequest("баг", FeatureId: epic.Id,
            Kind: TaskKind.Defect, Repro: new DefectRepro { Steps = "шаги" }));

        _tasks.Update(defect.Id, new UpdateTaskRequest(Title: "новое имя"));

        var stored = _tasks.GetById(defect.Id)!;
        stored.Title.Should().Be("новое имя");
        stored.Role.Should().Be(TaskRoles.Qa);
        stored.Stage.Should().BeNull();
    }

    // Легаси-эпик без Workflow: маршрута нет — смена роли проходит, Stage остаётся null.
    [Fact]
    public void Update_СменаРоли_ЛегасиЭпикБезWorkflow_Проходит()
    {
        var epic = Epic();
        var task = _tasks.Create(null, Owner, new CreateTaskRequest("задача", FeatureId: epic.Id));

        _tasks.Update(task.Id, new UpdateTaskRequest(Role: TaskRoles.Qa));

        var stored = _tasks.GetById(task.Id)!;
        stored.Role.Should().Be(TaskRoles.Qa);
        stored.Stage.Should().BeNull();
    }

    // И3/И4: Stage пишет только Create — ни один путь обновления его не меняет.
    [Fact]
    public void Stage_НеизменнаНаПутяхОбновления()
    {
        var tpl = _store.Save(Template("p1"), WorkflowTemplateScope.Global);
        var epic = Epic(tpl);
        var step = Step(epic);
        var snapshot = System.Text.Json.JsonSerializer.Serialize(step.Stage);

        var next = Template("p2"); next.Id = tpl.Id;
        _store.Save(next, WorkflowTemplateScope.Global);

        _tasks.Update(step.Id, new UpdateTaskRequest(Title: "новое имя", Description: "описание", Priority: TaskItemPriority.High));
        _tasks.Update(step.Id, new UpdateTaskRequest(PersonaId: "другая"));
        _tasks.Update(step.Id, new UpdateTaskRequest(ColumnId: "col-review"), effectiveColumn: null);
        _tasks.Update(step.Id, new UpdateTaskRequest(Status: TaskItemStatus.Done));
        // Смена роли в пределах маршрута (step → review) проходит, но слепок прежнего этапа не переписывает.
        _tasks.Update(step.Id, new UpdateTaskRequest(Role: TaskRoles.Review));
        _tasks.GetById(step.Id)!.Role.Should().Be(TaskRoles.Review);

        System.Text.Json.JsonSerializer.Serialize(_tasks.GetById(step.Id)!.Stage).Should().Be(snapshot);
    }

    // И7: Workflow/Proposal пишут только ConfirmWorkflow/SetWorkflowProposal.
    [Fact]
    public void Workflow_НеизменнаНаПутяхОбновленияЭпика()
    {
        var tpl = _store.Save(Template(), WorkflowTemplateScope.Global);
        var epic = Epic(tpl, TaskRoles.Qa);
        _tasks.SetWorkflowProposal(epic.Id, new WorkflowProposal { TemplateId = tpl.Id, Skipped = [TaskRoles.Qa], ProposedAt = DateTime.UtcNow });
        var wf = System.Text.Json.JsonSerializer.Serialize(_tasks.GetById(epic.Id)!.Workflow);
        var pr = System.Text.Json.JsonSerializer.Serialize(_tasks.GetById(epic.Id)!.WorkflowProposal);

        _tasks.Update(epic.Id, new UpdateTaskRequest(Title: "переименовал", Description: "д"));
        _tasks.Update(epic.Id, new UpdateTaskRequest(ColumnId: "col-x"), effectiveColumn: null);
        _tasks.Update(epic.Id, new UpdateTaskRequest(Priority: TaskItemPriority.Urgent));

        System.Text.Json.JsonSerializer.Serialize(_tasks.GetById(epic.Id)!.Workflow).Should().Be(wf);
        System.Text.Json.JsonSerializer.Serialize(_tasks.GetById(epic.Id)!.WorkflowProposal).Should().Be(pr);
    }

    // G7 (a5d0c76e) + И7: имя этапа заморожено в маршруте при подтверждении. Правка Title в
    // шаблоне после подтверждения не меняет подтверждённый маршрут: из шаблона на лету имя не
    // берётся — иначе получилась бы вторая точка правды.
    [Fact]
    public void ConfirmWorkflow_TitleЗаморожен_ПравкаШаблонаПослеПодтвержденияНеМенитМаршрут()
    {
        var tpl = _store.Save(new WorkflowTemplate
        {
            Name = "две проверки",
            Stages =
            [
                new() { Role = TaskRoles.Plan },
                new() { Role = TaskRoles.Qa, Id = "qa1", Title = "Проверка" },
                new() { Role = TaskRoles.Qa, Id = "qa2", After = ["qa1"], Title = "Проверка кода" },
                new() { Role = TaskRoles.Final, After = ["qa2"] },
                new() { Role = TaskRoles.Merge },
            ],
        }, WorkflowTemplateScope.Global);

        var epic = _tasks.Create(null, Owner, new CreateTaskRequest("фича", Role: TaskRoles.Feature));
        _tasks.ConfirmWorkflow(epic.Id, new FeatureWorkflow
        {
            TemplateId = tpl.Id, Scope = "global", Stages = WorkflowGraph.Resolve(tpl, []),
            Skipped = [], ConfirmedVersion = tpl.Version, ConfirmedAt = DateTime.UtcNow,
        });

        // Правка шаблона: имена переписаны (снятие Title здесь же сделало бы шаблон
        // невалидным — у группы обязателен у каждого, это правило, а не проверка заморозки).
        var edited = _store.Get(tpl.Id, WorkflowTemplateScope.Global)!;
        edited.Stages.Single(s => s.Id == "qa1").Title = "Первая проверка";
        edited.Stages.Single(s => s.Id == "qa2").Title = "Другая проверка";
        _store.Save(edited, WorkflowTemplateScope.Global);

        var route = _tasks.GetById(epic.Id)!.Workflow!.Stages;
        route.Single(s => s.Id == "qa1").Title.Should().Be("Проверка");
        route.Single(s => s.Id == "qa2").Title.Should().Be("Проверка кода");
    }

    // Двери PUT (UpdateTaskRequest — его принимают REST и MCP tasks_update/tasks_complete) и Create
    // не содержат полей маршрута вовсе: принять их нечем.
    [Theory]
    [InlineData(typeof(UpdateTaskRequest))]
    [InlineData(typeof(CreateTaskRequest))]
    public void ЗапросыЗаписи_НеНесутПолейМаршрута(Type dto)
    {
        var names = dto.GetProperties(BindingFlags.Public | BindingFlags.Instance).Select(p => p.Name);
        names.Should().NotContain(["Stage", "Workflow", "WorkflowProposal"]);
    }

    [Fact]
    public void SetWorkflowProposal_ИConfirmWorkflow_НеЭпик_Null()
    {
        var epic = Epic();
        var step = Step(epic);
        _tasks.SetWorkflowProposal(step.Id, new WorkflowProposal()).Should().BeNull();
        _tasks.ConfirmWorkflow(step.Id, new FeatureWorkflow()).Should().BeNull();
        _tasks.ConfirmWorkflow("нет-такого", new FeatureWorkflow()).Should().BeNull();
    }

    [Fact]
    public async Task Create_ПараллельноССохранениемШаблона_СлепокОднойВерсии()
    {
        var tpl = _store.Save(Template("p1"), WorkflowTemplateScope.Global);
        var epic = Epic(tpl);

        var saver = Task.Run(() =>
        {
            for (var v = 2; v <= 60; v++)
            {
                var t = Template($"p{v}"); t.Id = tpl.Id;
                t.Stages[1].StallMinutes = 5 + v;
                _store.Save(t, WorkflowTemplateScope.Global);
            }
        });
        var creators = Enumerable.Range(0, 60).Select(_ => Task.Run(() => Step(epic))).ToArray();
        await Task.WhenAll(creators.Append(saver));

        foreach (var s in creators.Select(c => c.Result.Stage!))
        {
            s.Prompt.Should().Be($"p{s.TemplateVersion}", "слепок целиком одной версии: поле не из соседней");
            if (s.TemplateVersion > 1) s.StallMinutes.Should().Be(Math.Min(240, 5 + s.TemplateVersion));
        }
    }

    [Fact]
    public async Task ConfirmWorkflow_ПараллельноСCreate_ШагВидитМаршрутЦеликом()
    {
        var a = Template(); a.Name = "A";
        var tplA = _store.Save(a, WorkflowTemplateScope.Global);
        var b = Template(); b.Name = "B"; b.Stages[3].Presence = WorkflowStagePresence.Off;
        var tplB = _store.Save(b, WorkflowTemplateScope.Global);
        var epic = Epic(tplA);

        var confirm = Task.Run(() => _tasks.ConfirmWorkflow(epic.Id, new FeatureWorkflow
        {
            TemplateId = tplB.Id, Scope = "global",
            Stages = Linear([TaskRoles.Step, TaskRoles.Review, TaskRoles.Final, TaskRoles.Merge]), Skipped = [TaskRoles.Qa],
            ConfirmedVersion = tplB.Version, ConfirmedAt = DateTime.UtcNow,
        }));
        var creates = Enumerable.Range(0, 40).Select(_ => Task.Run(() =>
        {
            try { return Step(epic, TaskRoles.Qa); } catch (InvalidOperationException) { return null; }
        })).ToArray();
        await Task.WhenAll(creates.Append(confirm));

        foreach (var qa in creates.Select(c => c.Result).Where(t => t is not null))
        {
            qa!.Stage!.TemplateId.Should().Be(tplA.Id, "qa создан только по старому маршруту, целиком");
            qa.Stage.StageId.Should().Be(TaskRoles.Qa);
            qa.Stage.After.Should().Equal([TaskRoles.Review], "After — из того же маршрута A, что и StageId (линейный: предыдущий этап)");
        }
        _tasks.GetById(epic.Id)!.Workflow!.TemplateId.Should().Be(tplB.Id);
    }

    // ─── G2: выбор этапа по графу (WorkflowGraph.StageFor) ───────────────────────────

    // cut → design → {plan, qa-plan}; plan → {step-back, step-front} → review → qa ← qa-plan; qa → final → merge.
    // Имена qa-этапов (G7, a5d0c76e): общая роль — обязательный и различный Title у каждого.
    private static WorkflowTemplate ParallelCycle() => new()
    {
        Name = "parallel-cycle",
        Stages =
        [
            new() { Role = TaskRoles.Cut },
            new() { Role = TaskRoles.Design },
            new() { Role = TaskRoles.Plan, After = ["design"], Prompt = "план" },
            new() { Role = TaskRoles.Qa, Id = "qa-plan", After = ["design"], Prompt = "тест-план", Title = "Проверка плана" },
            new() { Role = TaskRoles.Step, Id = "step-back", After = ["plan"], Lane = "back", Prompt = "бэк" },
            new() { Role = TaskRoles.Step, Id = "step-front", After = ["plan"], Lane = "front", Prompt = "фронт" },
            new() { Role = TaskRoles.Review, After = ["step-back", "step-front"] },
            new() { Role = TaskRoles.Qa, After = ["review", "qa-plan"], Prompt = "qa-итог", Title = "Проверка" },
            new() { Role = TaskRoles.Final },
            new() { Role = TaskRoles.Merge },
        ],
    };

    private TaskItem ParallelEpic(TaskManager? tasks = null)
    {
        tasks ??= _tasks;
        var tpl = _store.Save(ParallelCycle(), WorkflowTemplateScope.Global);
        var epic = tasks.Create(null, Owner, new CreateTaskRequest("фича", Role: TaskRoles.Feature));
        tasks.ConfirmWorkflow(epic.Id, new FeatureWorkflow
        {
            TemplateId = tpl.Id, Scope = "global", Stages = WorkflowGraph.Resolve(tpl, []),
            ConfirmedVersion = tpl.Version, ConfirmedAt = DateTime.UtcNow,
        });
        return epic;
    }

    private TaskItem Create(TaskItem epic, string role, string? lane = null, string? stageId = null) =>
        _tasks.Create(null, Owner, new CreateTaskRequest("задача", FeatureId: epic.Id, Role: role, Lane: lane, StageId: stageId, StepRef: "B1"));

    [Theory]
    [InlineData("back", "step-back", "бэк")]
    [InlineData("backend", "step-back", "бэк")]
    [InlineData("front", "step-front", "фронт")]
    public void Create_ПараллельныйМаршрут_StepВыбираетЭтапПоЛинии(string lane, string stageId, string prompt)
    {
        var step = Create(ParallelEpic(), TaskRoles.Step, lane);

        step.Stage!.StageId.Should().Be(stageId);
        step.Stage.Role.Should().Be(TaskRoles.Step);
        step.Stage.Lane.Should().Be(stageId == "step-back" ? "back" : "front", "Lane — из этапа маршрута");
        step.Stage.After.Should().Equal(["plan"], "After — предшественники из маршрута эпика");
        step.Stage.Prompt.Should().Be(prompt, "поля этапа берутся из шаблона по id этапа, а не по роли");
    }

    [Fact]
    public void Create_ПараллельныйМаршрут_ДваQa_БезStageId_Отказ_СоStageId_Этап()
    {
        var epic = ParallelEpic();

        var act = () => Create(epic, TaskRoles.Qa);
        act.Should().Throw<InvalidOperationException>().Which.Message
            .Should().Contain("несколько этапов роли «qa»").And.Contain("укажите stageId (qa-plan, qa)");

        var plan = Create(epic, TaskRoles.Qa, stageId: "qa-plan");
        plan.Stage!.StageId.Should().Be("qa-plan");
        plan.Stage.After.Should().Equal(["design"]);
        plan.Stage.Prompt.Should().Be("тест-план");

        var final = Create(epic, TaskRoles.Qa, stageId: "qa");
        final.Stage!.After.Should().Equal(["review", "qa-plan"]);
        final.Stage.Prompt.Should().Be("qa-итог");
    }

    [Fact]
    public void Create_StageIdЧужойРоли_ИлиНеизвестный_Отказ()
    {
        var epic = ParallelEpic();

        var wrongRole = () => Create(epic, TaskRoles.Review, stageId: "qa-plan");
        wrongRole.Should().Throw<InvalidOperationException>().Which.Message.Should().Contain("имеет роль «qa»");
        var unknown = () => Create(epic, TaskRoles.Step, stageId: "step-nope");
        unknown.Should().Throw<InvalidOperationException>().Which.Message.Should().Contain("не найден");
        _tasks.GetAll().Should().NotContain(t => t.FeatureId == epic.Id, "отказ до вставки в стор");
    }

    [Fact]
    public void Create_ШагЛинииБезЭтапа_Отказ_СоСпискомId()
    {
        var act = () => Create(ParallelEpic(), TaskRoles.Step, "other");

        act.Should().Throw<InvalidOperationException>().Which.Message
            .Should().Contain("укажите stageId (step-back, step-front)");
    }

    [Fact]
    public void Create_Rework_БерётЭтапStep_ПоЛинии()
    {
        var epic = ParallelEpic();
        var review = Create(epic, TaskRoles.Review);
        var rework = _tasks.Create(null, Owner, new CreateTaskRequest("доработка", FeatureId: epic.Id,
            Role: TaskRoles.Rework, Lane: "front", StepRef: "B1", ReviewOf: [review.Id]));

        rework.Stage!.StageId.Should().Be("step-front");
    }

    [Fact]
    public void Create_Merge_ОдиночнаяРоль_ЭтапОднозначен()
    {
        var epic = ParallelEpic();
        _tasks.Create(null, Owner, new CreateTaskRequest("финал", FeatureId: epic.Id, Role: TaskRoles.Final,
            Status: TaskItemStatus.Done, Verification: new TaskVerification { Verdict = "accepted" }));

        Create(epic, TaskRoles.Merge).Stage!.StageId.Should().Be("merge");
    }

    // Шим Route отдаёт id этапов; три места TaskManager сравнивали его с ролью (R-G1): на параллельном
    // маршруте смена роли на qa/step давала ложный отказ.
    [Theory]
    [InlineData(TaskRoles.Qa)]
    [InlineData(TaskRoles.Step)]
    [InlineData(TaskRoles.Review)]
    public void Update_СменаРолиНаРольСНесколькимиЭтапами_ПараллельныйМаршрут_НеОтказывает(string role)
    {
        var epic = ParallelEpic();
        var task = _tasks.Create(null, Owner, new CreateTaskRequest("задача", FeatureId: epic.Id));

        _tasks.Update(task.Id, new UpdateTaskRequest(Role: role));

        var stored = _tasks.GetById(task.Id)!;
        stored.Role.Should().Be(role);
        stored.Stage.Should().BeNull("слепок в Update не пишется (И3/И4)");
    }

    [Fact]
    public void Update_СменаРолиНаСнятуюМаршрутомQa_ПараллельныйМаршрут_Отказ()
    {
        var tpl = _store.Save(ParallelCycle(), WorkflowTemplateScope.Global);
        var epic = _tasks.Create(null, Owner, new CreateTaskRequest("фича", Role: TaskRoles.Feature));
        var route = WorkflowGraph.Resolve(tpl, []).Where(s => s.Role != TaskRoles.Qa).ToList();
        _tasks.ConfirmWorkflow(epic.Id, new FeatureWorkflow { TemplateId = tpl.Id, Stages = route, ConfirmedVersion = tpl.Version });
        var task = _tasks.Create(null, Owner, new CreateTaskRequest("задача", FeatureId: epic.Id));

        var act = () => _tasks.Update(task.Id, new UpdateTaskRequest(Role: TaskRoles.Qa));

        act.Should().Throw<InvalidOperationException>().Which.Message.Should().Contain("этап пропущен маршрутом");
    }

    [Fact]
    public void PlanSteps_ПараллельныйМаршрут_QaИReviewВПлане_НеОтказывают()
    {
        var epic = ParallelEpic();

        var plan = _tasks.Create(null, Owner, new CreateTaskRequest("план", FeatureId: epic.Id, Role: TaskRoles.Plan,
            PlanSteps:
            [
                new PlannedStep { StepRef = "B1", Title = "бэк", Lane = "back" },
                new PlannedStep { StepRef = "R-B1", Title = "ревью", Kind = PlannedStep.KindReview },
                new PlannedStep { StepRef = "Q-B1", Title = "qa", Kind = PlannedStep.KindQa },
            ]));

        plan.PlanSteps.Should().HaveCount(3);
    }

    [Fact]
    public void PlanSteps_ЛинияШагаНеСовпадаетСЛиниямиМаршрута_Отказ()
    {
        var epic = ParallelEpic();

        var act = () => _tasks.Create(null, Owner, new CreateTaskRequest("план", FeatureId: epic.Id, Role: TaskRoles.Plan,
            PlanSteps: [new PlannedStep { StepRef = "B1", Title = "прочее", Lane = "other" }]));

        act.Should().Throw<InvalidOperationException>().Which.Message.Should().Contain("линия «other»");
    }

    [Fact]
    public void PlanSteps_ЛинияШагаСОднимЭтапомБезЛинии_НеПроверяется()
    {
        // Линейный маршрут: этап step без линии — правило линии не действует.
        var epic = Epic(_store.Save(Template(), WorkflowTemplateScope.Global));

        var plan = _tasks.Create(null, Owner, new CreateTaskRequest("план", FeatureId: epic.Id, Role: TaskRoles.Plan,
            PlanSteps: [new PlannedStep { StepRef = "B1", Title = "любая", Lane = "other" }]));

        plan.PlanSteps.Should().HaveCount(1);
    }

    [Fact]
    public void Update_PlanSteps_ЛинияНеСовпадает_Отказ()
    {
        var epic = ParallelEpic();
        var plan = _tasks.Create(null, Owner, new CreateTaskRequest("план", FeatureId: epic.Id, Role: TaskRoles.Plan,
            PlanSteps: [new PlannedStep { StepRef = "B1", Title = "бэк", Lane = "back" }]));

        var act = () => _tasks.Update(plan.Id, new UpdateTaskRequest(
            PlanSteps: [new PlannedStep { StepRef = "B1", Title = "прочее", Lane = "other" }]));

        act.Should().Throw<InvalidOperationException>().Which.Message.Should().Contain("линия «other»");
    }

    // Параллельное создание двух шагов разных линий: у каждого свой этап, без перекрёстного слепка.
    [Fact]
    public async Task Create_ДваШагаРазныхЛинийПараллельно_КаждыйСвойStageId()
    {
        var epic = ParallelEpic();

        var tasks = Enumerable.Range(0, 40).Select(i => Task.Run(() =>
            Create(epic, TaskRoles.Step, i % 2 == 0 ? "back" : "front"))).ToArray();
        var done = await Task.WhenAll(tasks);

        for (var i = 0; i < done.Length; i++)
            done[i].Stage!.StageId.Should().Be(i % 2 == 0 ? "step-back" : "step-front");
    }

    // Ошибка StageFor — штатный отказ (InvalidOperationException → 400), а не иной тип исключения.
    [Fact]
    public void Create_НеоднозначныйЭтап_ИсключениеТипаОтказа()
    {
        var act = () => Create(ParallelEpic(), TaskRoles.Qa);

        act.Should().Throw<InvalidOperationException>();
    }

    // ─── B1: источник подтверждения и атомарность route+outbox (разрез 6c51a42a §1, §3) ──────

    // Источник ставит производные в единственной точке записи: что прислал вызывающий в своих
    // ConfirmedByUser/AutoConfirmed — не решает.
    [Fact]
    public void ConfirmWorkflow_ИсточникСтавитПроизводные_ПереданныеЗначенияНеРешают()
    {
        var (epic, tpl) = AutoEpic();

        _auto.ConfirmWorkflow(epic.Id, RouteOf(tpl), onlyIfUnconfirmed: true,
            source: WorkflowConfirmationSources.Model).Should().NotBeNull();
        var model = _auto.GetById(epic.Id)!.Workflow!;
        model.ConfirmationSource.Should().Be(WorkflowConfirmationSources.Model);
        model.AutoConfirmed.Should().BeTrue();
        model.ConfirmedByUser.Should().BeFalse("human-признак при источнике model — ложь");

        var (epic2, tpl2) = AutoEpic();
        _auto.ConfirmWorkflow(epic2.Id, new FeatureWorkflow
        {
            TemplateId = tpl2.Id, Scope = "global", Stages = WorkflowGraph.Resolve(tpl2, []),
            ConfirmedVersion = tpl2.Version, ConfirmedAt = DateTime.UtcNow, AutoConfirmed = true,
        }, source: WorkflowConfirmationSources.Human).Should().NotBeNull();
        var human = _auto.GetById(epic2.Id)!.Workflow!;
        human.ConfirmationSource.Should().Be(WorkflowConfirmationSources.Human);
        human.ConfirmedByUser.Should().BeTrue();
        human.AutoConfirmed.Should().BeFalse("авто-признак при ручном подтверждении — ложь");
    }

    // Неизвестный источник — отказ ДО записи: молча принять неопознанное нельзя, маршрут не пишется.
    [Fact]
    public void ConfirmWorkflow_НеизвестныйИсточник_ОтказДоЗаписи()
    {
        var (epic, tpl) = AutoEpic();

        _auto.ConfirmWorkflow(epic.Id, RouteOf(tpl), source: "robot").Should().BeNull();
        _auto.GetById(epic.Id)!.Workflow.Should().BeNull();
    }

    // Ручное подтверждение отчёта не создаёт никогда — даже под включённой осью и с чатом-источником:
    // о своём выборе человеку сообщает его собственный вызов, а не карточка «автовыбора».
    [Fact]
    public void ConfirmWorkflow_РучнойПуть_ОтчётаНет()
    {
        var (epic, tpl) = AutoEpic();

        _auto.ConfirmWorkflow(epic.Id, RouteOf(tpl), source: WorkflowConfirmationSources.Human).Should().NotBeNull();

        _auto.GetById(epic.Id)!.WorkflowReport.Should().BeNull();
    }

    // Авто-путь без чата-источника: маршрут есть, отчёта нет (карточке некуда идти, страница — есть).
    [Fact]
    public void ConfirmWorkflow_АвтоБезЧата_МаршрутЕстьОтчётаНет()
    {
        var tpl = _autoStore.Save(new WorkflowTemplate
        {
            Name = "тест", Stages = [new() { Role = TaskRoles.Plan }, new() { Role = TaskRoles.Final }],
        }, WorkflowTemplateScope.Global);
        var epic = _auto.Create(null, Owner, new CreateTaskRequest("фича", Role: TaskRoles.Feature));

        _auto.ConfirmWorkflow(epic.Id, RouteOf(tpl), onlyIfUnconfirmed: true,
            source: WorkflowConfirmationSources.Default).Should().NotBeNull();

        var current = _auto.GetById(epic.Id)!;
        current.Workflow!.ConfirmationSource.Should().Be(WorkflowConfirmationSources.Default);
        current.WorkflowReport.Should().BeNull();
    }

    // Два доставщика одного pending-отчёта (тот же процесс): занимает ровно один.
    [Fact]
    public void TryClaimWorkflowReport_ДваДоставщика_ОдинБерёт()
    {
        var (epic, tpl) = AutoEpic();
        _auto.ConfirmWorkflow(epic.Id, RouteOf(tpl), onlyIfUnconfirmed: true,
            source: WorkflowConfirmationSources.Model).Should().NotBeNull();

        _auto.TryClaimWorkflowReport(epic.Id).Should().BeTrue();
        _auto.TryClaimWorkflowReport(epic.Id).Should().BeFalse("sending занят этим процессом");
        _auto.GetById(epic.Id)!.WorkflowReport!.State.Should().Be(FeatureWorkflowReportStates.Sending);
    }

    // Тот же контракт под гонкой двух потоков (барьер): ровно один claim из двух.
    [Fact]
    public void TryClaimWorkflowReport_ДваПотока_РовноОдинУспешный()
    {
        var (epic, tpl) = AutoEpic();
        _auto.ConfirmWorkflow(epic.Id, RouteOf(tpl), onlyIfUnconfirmed: true,
            source: WorkflowConfirmationSources.Model).Should().NotBeNull();

        using var barrier = new Barrier(2);
        var won = new bool[2];
        var threads = Enumerable.Range(0, 2).Select(i => new Thread(() =>
        {
            barrier.SignalAndWait();
            won[i] = _auto.TryClaimWorkflowReport(epic.Id);
        })).ToList();
        threads.ForEach(t => t.Start());
        threads.ForEach(t => t.Join());

        won.Count(w => w).Should().Be(1);
    }

    // Итост доставки: sent — только из sending; временный сбой возвращает отчёт в pending с причиной;
    // терминальный skipped закрывает отчёт (повторной доставки нет).
    [Fact]
    public void SettleWorkflowReport_ПереходыРазрешены_ТерминальныйSkippedБольшеНеДоставляется()
    {
        var (epic, tpl) = AutoEpic();
        _auto.ConfirmWorkflow(epic.Id, RouteOf(tpl), onlyIfUnconfirmed: true,
            source: WorkflowConfirmationSources.Model).Should().NotBeNull();

        _auto.SettleWorkflowReport(epic.Id, FeatureWorkflowReportStates.Sent).Should().BeFalse("незанятый отчёт не мог быть доставлен");
        _auto.TryClaimWorkflowReport(epic.Id).Should().BeTrue();
        _auto.SettleWorkflowReport(epic.Id, FeatureWorkflowReportStates.Pending, "нет связи с чатом").Should().BeTrue();
        _auto.GetById(epic.Id)!.WorkflowReport!.Reason.Should().Be("нет связи с чатом");

        _auto.SettleWorkflowReport(epic.Id, FeatureWorkflowReportStates.Sent).Should().BeFalse("из pending в sent — только заняв");
        _auto.TryClaimWorkflowReport(epic.Id).Should().BeTrue();
        _auto.SettleWorkflowReport(epic.Id, FeatureWorkflowReportStates.Sent).Should().BeTrue();
        _auto.GetById(epic.Id)!.WorkflowReport!.State.Should().Be(FeatureWorkflowReportStates.Sent);
        _auto.SettleWorkflowReport(epic.Id, FeatureWorkflowReportStates.Pending, "повтор").Should().BeFalse("доставленный отчёт не возвращается в очередь");

        var (epic2, tpl2) = AutoEpic();
        _auto.ConfirmWorkflow(epic2.Id, RouteOf(tpl2), onlyIfUnconfirmed: true,
            source: WorkflowConfirmationSources.Model).Should().NotBeNull();
        _auto.SettleWorkflowReport(epic2.Id, FeatureWorkflowReportStates.Skipped, "чат другого проекта").Should().BeTrue();
        _auto.GetById(epic2.Id)!.WorkflowReport!.State.Should().Be(FeatureWorkflowReportStates.Skipped);
        _auto.TryClaimWorkflowReport(epic2.Id).Should().BeFalse("терминальный отчёт не доставляется");
    }

    // Атомарность проверки и записи (M3 + B1): пока авто-путь стоит МЕЖДУ проверкой «маршрута нет»
    // и записью (шов внутри _workflowLock), ручное подтверждение не может встать в этот зазор —
    // оно ждёт тот же замок. После авто-пуста ручная смена — обычный победитель: её маршрут и её
    // источник, снимок авто-отчёта сохранён.
    [Fact]
    public async Task ConfirmWorkflow_ПодЗамком_РучнаяЗаписьНеВлезаетВЗазор()
    {
        var (epic, tpl) = AutoEpic();
        Task<TaskItem?>? human = null;
        // Ручная запись стартует ровно в том зазоре, который проверяем: авто-путь уже держит
        // _workflowLock (шов вызывается после проверки «маршрута нет» и до записи).
        _auto.ConfirmWorkflowInterleaveHook = () =>
        {
            human = Task.Run(() => _auto.ConfirmWorkflow(epic.Id, RouteOf(tpl), source: WorkflowConfirmationSources.Human));
            // Пять секунд — с запасом против любого реального «не дошла»: дойти она не может вовсе.
            human.Wait(TimeSpan.FromSeconds(5)).Should().BeFalse("в зазоре между проверкой и записью никто не встал");
        };

        var auto = _auto.ConfirmWorkflow(epic.Id, RouteOf(tpl, [TaskRoles.Qa]), onlyIfUnconfirmed: true,
            source: WorkflowConfirmationSources.Model);
        human.Should().NotBeNull("авто дошло до зазора между проверкой и записью");

        auto.Should().NotBeNull();
        _auto.GetById(epic.Id)!.Workflow!.ConfirmationSource.Should().Be(WorkflowConfirmationSources.Model);
        _auto.ConfirmWorkflowInterleaveHook = null;
        (await human!).Should().NotBeNull("после авто-записи ручная прошла обычным путём");
        var current = _auto.GetById(epic.Id)!;
        current.Workflow!.ConfirmationSource.Should().Be(WorkflowConfirmationSources.Human, "позднее ручное решение — текущий маршрут");
        current.Workflow!.Skipped.Should().BeEmpty();
        current.WorkflowReport!.ConfirmationSource.Should().Be(WorkflowConfirmationSources.Model, "снимок авто-выбора не переписывается");
    }

    // ─── «Оркестратору после доклада» в слепке (фича 446f75cc, разрез f7f0b82b §2.1) ───

    private static WorkflowTemplate TemplateWithHint(string hint)
    {
        var t = Template();
        t.Stages.Single(s => s.Role == TaskRoles.Step).OnReportPrompt = hint;
        return t;
    }

    [Fact]
    public void Create_СлепокOnReportPrompt_КопияИзТекущегоШаблона()
    {
        var saved = _store.Save(TemplateWithHint("сверь критерии"), WorkflowTemplateScope.Global);
        var epic = Epic(saved);

        var step = Step(epic);

        step.Stage!.OnReportPrompt.Should().Be("сверь критерии");
    }

    // Ветка «шаблон или этап не найден»: слепок без полей этапа (OnReportPrompt — null).
    [Fact]
    public void Create_ШаблонУдалён_СлепокБезПоляЭтапа()
    {
        var saved = _store.Save(TemplateWithHint("текст"), WorkflowTemplateScope.Global);
        var epic = Epic(saved);
        _store.Delete(saved.Id, WorkflowTemplateScope.Global);

        var step = Step(epic);

        step.Stage!.Prompt.Should().BeNull("ветка «шаблон не найден» — поля этапа пусты");
        step.Stage.OnReportPrompt.Should().BeNull();
    }

    // Два review-узла с разными stageId получают СВОЙ текст: слепок различим по StageId (c1).
    [Fact]
    public void Create_ДваРевьюРазныеStageId_СлепкиРазличимы()
    {
        var tpl = new WorkflowTemplate
        {
            Name = "два ревью",
            Stages =
            [
                new() { Role = TaskRoles.Plan },
                new() { Id = "review-a", Role = TaskRoles.Review, Title = "А", OnReportPrompt = "текст А" },
                new() { Id = "review-b", Role = TaskRoles.Review, Title = "Б", OnReportPrompt = "текст Б" },
                new() { Role = TaskRoles.Merge },
            ],
        };
        var saved = _store.Save(tpl, WorkflowTemplateScope.Global);
        var epic = _tasks.Create(null, Owner, new CreateTaskRequest("фича", Role: TaskRoles.Feature));
        _tasks.ConfirmWorkflow(epic.Id, new FeatureWorkflow
        {
            TemplateId = saved.Id, Scope = "global",
            Stages =
            [
                new RouteStage { Id = "plan", Role = TaskRoles.Plan },
                new RouteStage { Id = "review-a", Role = TaskRoles.Review, After = ["plan"] },
                new RouteStage { Id = "review-b", Role = TaskRoles.Review, After = ["plan"] },
                new RouteStage { Id = "merge", Role = TaskRoles.Merge, After = ["review-a", "review-b"] },
            ],
            ConfirmedVersion = saved.Version, ConfirmedAt = DateTime.UtcNow,
        });

        var a = _tasks.Create(null, Owner, new CreateTaskRequest("ревью А",
            FeatureId: epic.Id, Role: TaskRoles.Review, StageId: "review-a"));
        var b = _tasks.Create(null, Owner, new CreateTaskRequest("ревью Б",
            FeatureId: epic.Id, Role: TaskRoles.Review, StageId: "review-b"));

        a.Stage!.StageId.Should().Be("review-a");
        a.Stage.OnReportPrompt.Should().Be("текст А");
        b.Stage!.StageId.Should().Be("review-b");
        b.Stage.OnReportPrompt.Should().Be("текст Б", "два review-узла различимы по StageId (c1)");
    }

    // Слепок заморожен при создании задачи: правка шаблона старую задачу не меняет (c1).
    [Fact]
    public void ИзменениеШаблона_СтаруюЗадачуНеМеняет()
    {
        var saved = _store.Save(TemplateWithHint("старый текст"), WorkflowTemplateScope.Global);
        var epic = Epic(saved);
        var step = Step(epic);
        step.Stage!.OnReportPrompt.Should().Be("старый текст");

        // Админ правил шаблон: v2 с другим текстом этапа.
        var v2 = _store.Get(saved.Id, WorkflowTemplateScope.Global)!;
        v2.Stages.Single(s => s.Role == TaskRoles.Step).OnReportPrompt = "новый текст";
        _store.Save(v2, WorkflowTemplateScope.Global, expectedVersion: v2.Version);

        _tasks.GetById(step.Id)!.Stage!.OnReportPrompt.Should().Be("старый текст",
            "источник текста — слепок задачи на момент создания, не текущий шаблон");
    }

    // ─── Словарь вариантов в снимке (фича 446f75cc, контракт v1 §1/§3, B1b) ─────────────

    // Шаблон с текстами исходов: step (без линии — накрывает обе), поиск (NoVerdict=true)
    // и обычный ревью. Два review одной группы (Role, Lane) — у каждого свой Title
    // (WorkflowRules.ValidateTitleGroups).
    private WorkflowTemplate TemplateWithOutcomes() => new()
    {
        Name = "исходы",
        Stages =
        [
            new() { Role = TaskRoles.Plan },
            new() { Role = TaskRoles.Step, OnReportPrompt = "общий шаг",
                OnReportPromptsByOutcome = new()
                {
                    [WorkflowRules.OutcomeDone] = "шаг сдан",
                    [WorkflowRules.OutcomeReworkDone] = "доработка сдана",
                } },
            new() { Id = "search", Role = TaskRoles.Review, Title = "Поиск", NoVerdict = true,
                OnReportPrompt = "общий поиск",
                OnReportPromptsByOutcome = new() { [WorkflowRules.OutcomeSearch] = "поиск завершён" } },
            new() { Id = "review", Role = TaskRoles.Review, Title = "Проверка",
                OnReportPrompt = "общий ревью",
                OnReportPromptsByOutcome = new()
                {
                    [WorkflowRules.OutcomeAccepted] = "принято",
                    [WorkflowRules.OutcomeReturned] = "возвращено",
                } },
        ],
    };

    // Маршрут шаблона выше: у этапа поиска заморожен флаг, id равны id шаблона.
    private FeatureWorkflow OutcomeRoute(WorkflowTemplate saved) => new()
    {
        TemplateId = saved.Id, Scope = "global",
        Stages =
        [
            new RouteStage { Id = "plan", Role = TaskRoles.Plan },
            new RouteStage { Id = "step", Role = TaskRoles.Step, After = ["plan"] },
            new RouteStage { Id = "search", Role = TaskRoles.Review, After = ["step"], NoVerdict = true },
            new RouteStage { Id = "review", Role = TaskRoles.Review, After = ["step"] },
        ],
        ConfirmedVersion = saved.Version, ConfirmedAt = DateTime.UtcNow,
    };

    // c1: снимок несёт словарь — отдельный экземпляр, а не ссылку на шаблон: обе линии step,
    // поиск и ревью; правка словаря шаблона в том же экземпляре снимок не меняет; старый
    // снимок без поля читается как «не задан» и в JSON не сериализуется.
    [Fact]
    public void Create_СнимокВарианты_НезависимаяКопия()
    {
        var saved = _store.Save(TemplateWithOutcomes(), WorkflowTemplateScope.Global);
        var epic = _tasks.Create(null, Owner, new CreateTaskRequest("фича", Role: TaskRoles.Feature));
        _tasks.ConfirmWorkflow(epic.Id, OutcomeRoute(saved), source: WorkflowConfirmationSources.Human)
            .Should().NotBeNull();

        TaskItem NewTask(string title, string role, string? lane = null, string? stageId = null,
            string? stepRef = null) =>
            _tasks.Create(null, Owner, new CreateTaskRequest(title,
                FeatureId: epic.Id, Role: role, Lane: lane, StageId: stageId, StepRef: stepRef));

        var stepBack = NewTask("шаг бэк", TaskRoles.Step, lane: "back", stepRef: "S1");
        var stepFront = NewTask("шаг фронт", TaskRoles.Step, lane: "front", stepRef: "S2");
        var search = NewTask("поиск", TaskRoles.Review, stageId: "search");
        var review = NewTask("ревью", TaskRoles.Review, stageId: "review");

        // Снимок несёт словарь — обе линии step, поиск и ревью.
        stepBack.Stage!.OnReportPromptsByOutcome!["done"].Should().Be("шаг сдан");
        stepBack.Stage.OnReportPromptsByOutcome!["rework_done"].Should().Be("доработка сдана");
        stepFront.Stage!.OnReportPromptsByOutcome!["done"].Should().Be("шаг сдан");
        search.Stage!.OnReportPromptsByOutcome!["search"].Should().Be("поиск завершён");
        review.Stage!.OnReportPromptsByOutcome!["accepted"].Should().Be("принято");
        review.Stage.OnReportPromptsByOutcome!["returned"].Should().Be("возвращено");

        // Отдельный экземпляр, не тот же объект, что у шаблона (каст к object —
        // словарное утверждение FluentAssertions не несёт проверки идентичности ссылки).
        var fresh = _store.Get(saved.Id, WorkflowTemplateScope.Global)!;
        ((object)stepBack.Stage.OnReportPromptsByOutcome!).Should().NotBeSameAs(
            (object)fresh.Stages.Single(s => s.Role == TaskRoles.Step).OnReportPromptsByOutcome!);
        ((object)search.Stage.OnReportPromptsByOutcome!).Should().NotBeSameAs(
            (object)fresh.Stages.Single(s => s.Id == "search").OnReportPromptsByOutcome!);
        ((object)review.Stage.OnReportPromptsByOutcome!).Should().NotBeSameAs(
            (object)fresh.Stages.Single(s => s.Id == "review").OnReportPromptsByOutcome!);

        // «Тот же самый экземпляр»: стор при каждом чтении отдаёт глубокую копию
        // (WorkflowTemplateStore.Get), поэтому алиасинг виден только через шов — снимку
        // передаётся свой экземпляр шаблона и правит его словарь на месте. Снимок
        // обязан остаться нетронутым (контракт v1 §1: глубокая копия, не ссылка).
        var held = _store.Get(saved.Id, WorkflowTemplateScope.Global)!;
        _tasks.SnapshotTemplateOverride = held;
        try
        {
            var step2 = NewTask("шаг через шов", TaskRoles.Step, stepRef: "S3");
            var heldStep = held.Stages.Single(s => s.Role == TaskRoles.Step);
            ((object)step2.Stage!.OnReportPromptsByOutcome!).Should().NotBeSameAs(
                (object)heldStep.OnReportPromptsByOutcome!, "снимок несёт копию, а не ссылку на экземпляр шаблона");
            heldStep.OnReportPromptsByOutcome!["done"] = "изменён в том же экземпляре";
            step2.Stage.OnReportPromptsByOutcome!["done"].Should().Be("шаг сдан",
                "правка словаря шаблона в том же экземпляре не трогает снимок (контракт v1 §1)");
        }
        finally
        {
            _tasks.SnapshotTemplateOverride = null;
        }

        // Старый снимок без поля: читается как «не задан»; null-поле не сериализуется
        // (WhenWritingNull — формат старых записей и бэкапа не меняется).
        var old = JsonSerializer.Deserialize<StageSnapshot>(
            """{"TemplateId":"t","TemplateVersion":1,"Role":"step","StageId":"step"}""");
        old!.OnReportPromptsByOutcome.Should().BeNull();
        JsonSerializer.Serialize(new StageSnapshot { Role = TaskRoles.Step }).Should()
            .NotContain("OnReportPromptsByOutcome");
    }

    // c2: этап шаблона с тем же id разошёлся с маршрутом (роль или режим поиска) — в снимке
    // нет ни словаря, ни общего текста; при совпадении роли и режима оба есть; переименование
    // этапа тексты не снимает.
    [Fact]
    public void Create_СнимокРасхождениеРолиИлиРежима_БезТекстовЭтапа()
    {
        var saved = _store.Save(TemplateWithOutcomes(), WorkflowTemplateScope.Global);
        var epic = _tasks.Create(null, Owner, new CreateTaskRequest("фича", Role: TaskRoles.Feature));
        _tasks.ConfirmWorkflow(epic.Id, OutcomeRoute(saved), source: WorkflowConfirmationSources.Human)
            .Should().NotBeNull();

        TaskItem NewSearch() => _tasks.Create(null, Owner, new CreateTaskRequest("поиск",
            FeatureId: epic.Id, Role: TaskRoles.Review, StageId: "search"));

        // Совпадают роль и режим — есть и словарь, и общий текст.
        var match = NewSearch();
        match.Stage!.OnReportPromptsByOutcome!["search"].Should().Be("поиск завершён");
        match.Stage.OnReportPrompt.Should().Be("общий поиск");

        // Переименование этапа (Title) — не расхождение: тексты остаются.
        var v2 = _store.Get(saved.Id, WorkflowTemplateScope.Global)!;
        v2.Stages.Single(s => s.Id == "search").Title = "Поиск (уточнён)";
        _store.Save(v2, WorkflowTemplateScope.Global, expectedVersion: v2.Version);
        var renamed = NewSearch();
        renamed.Stage!.OnReportPromptsByOutcome!["search"].Should().Be("поиск завершён");
        renamed.Stage.OnReportPrompt.Should().Be("общий поиск");

        // Расхождение роли: этап с тем же id в шаблоне стал step (словарь новой роли
        // валиден и сохранение не мешает) — снимок задачи поиска получает ни словаря,
        // ни общего текста.
        var v3 = _store.Get(saved.Id, WorkflowTemplateScope.Global)!;
        v3.Stages.Single(s => s.Role == TaskRoles.Step).Title = "Обычный шаг";
        var stage3 = v3.Stages.Single(s => s.Id == "search");
        stage3.Role = TaskRoles.Step;
        stage3.NoVerdict = null;
        stage3.OnReportPromptsByOutcome = new() { [WorkflowRules.OutcomeDone] = "шаг сдан" };
        _store.Save(v3, WorkflowTemplateScope.Global, expectedVersion: v3.Version);
        var roleSplit = NewSearch();
        roleSplit.Stage!.OnReportPromptsByOutcome.Should().BeNull(
            "расхождение роли — словарь принадлежит другому этапу (контракт v1 §3)");
        roleSplit.Stage.OnReportPrompt.Should().BeNull(
            "расхождение роли — общий текст принадлежит другому этапу (контракт v1 §3)");
        roleSplit.Stage.Role.Should().Be(TaskRoles.Review,
            "роль в снимке — из маршрута, а не из шаблона");

        // Расхождение режима поиска: этап остался review, но NoVerdict стал false, а в
        // маршруте true. Словарь ключей вердикта для шаблона валиден, но поиск-режиму
        // не принадлежит.
        var v4 = _store.Get(saved.Id, WorkflowTemplateScope.Global)!;
        var stage4 = v4.Stages.Single(s => s.Id == "search");
        stage4.Role = TaskRoles.Review;
        stage4.Title = "Проверка (бывший поиск)";
        stage4.NoVerdict = false;
        stage4.OnReportPromptsByOutcome = new() { [WorkflowRules.OutcomeAccepted] = "принято" };
        _store.Save(v4, WorkflowTemplateScope.Global, expectedVersion: v4.Version);
        var modeSplit = NewSearch();
        modeSplit.Stage!.OnReportPromptsByOutcome.Should().BeNull(
            "расхождение режима поиска — словарь ключей вердикта не принадлежит поиску");
        modeSplit.Stage.OnReportPrompt.Should().BeNull(
            "расхождение режима поиска — общий текст не принадлежит поиску");
    }
}
