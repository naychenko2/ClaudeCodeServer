using ClaudeHomeServer.Models;
using ClaudeHomeServer.Protocol;
using ClaudeHomeServer.Services.Composition;
using ClaudeHomeServer.Services.Llm;
using ClaudeHomeServer.Services.Tasks;
using Microsoft.Extensions.Configuration;

namespace ClaudeHomeServer.Tasks.Tests;

// M3: авто-подтверждение очевидного маршрута. Инвариант: авто-путь никогда не перезаписывает
// маршрут, подтверждённый человеком (проверка «маршрута нет» — под _workflowLock в ConfirmWorkflow).
public class WorkflowAutoConfirmTests : IDisposable
{
    private readonly string _dir = Path.Combine(Path.GetTempPath(), $"wauto-{Guid.NewGuid():N}");
    private readonly WorkflowTemplateStore _store;
    private readonly FlagGate _flags = new();
    private readonly TaskManager _tasks;
    // Сигналы «есть что доставить» (event TaskManager.WorkflowReportPending): их число — часть
    // контракта «два авто → один отчёт и одно событие».
    private readonly List<TaskItem> _reportSignals = [];
    private const string Owner = "u";

    public WorkflowAutoConfirmTests()
    {
        Directory.CreateDirectory(_dir);
        _store = new WorkflowTemplateStore(Path.Combine(_dir, "workflow-templates.json"));
        _tasks = new TaskManager(Config(), workflows: _store, flags: _flags);
        _tasks.WorkflowReportPending += e => { lock (_reportSignals) _reportSignals.Add(e); };
    }

    // Гейт оси владельца (шов IFeatureFlagGate): переключаемый — тест включает и выключает
    // feature-workflow-auto-confirm. Вне своего ключа — всегда false: тест не включает чужую ось.
    private sealed class FlagGate : IFeatureFlagGate
    {
        public bool On;
        public bool IsEnabled(string userId, string key) =>
            On && key == FeatureFlagKeys.FeatureWorkflowAutoConfirm;
    }

    private IConfiguration Config() => new ConfigurationBuilder()
        .AddInMemoryCollection(new Dictionary<string, string?>
        {
            ["DataPath"] = Path.Combine(_dir, "tasks.json"),
            ["Tasks:SaveDebounceMs"] = "0",
        })
        .Build();

    public void Dispose()
    {
        _tasks.Dispose();
        try { Directory.Delete(_dir, recursive: true); } catch { /* уборка best-effort */ }
    }

    private sealed class StubRunner : ICheapTextRunner
    {
        public int Calls;
        public string Text = "";
        public Exception? Failure = null;
        public bool GateMode = false;
        public readonly List<TaskCompletionSource<string>> Gates = [];
        public string LastPrompt = "";
        public string? LastActionKey;
        public object? LastJsonFormat;

        public bool UsesLocal(string actionKey) => true;
        public bool HasFreeRoute(string actionKey) => true;
        public bool HasRoute(string actionKey) => true;
        public string DescribeRoute(string actionKey, string? fallbackModel) => "local=stub";

        public Task<string> RunAsync(string actionKey, string prompt, string? fallbackModel = null,
            string? ownerId = null, object? jsonFormat = null, CancellationToken ct = default)
        {
            Calls++;
            LastActionKey = actionKey;
            LastPrompt = prompt;
            LastJsonFormat = jsonFormat;
            if (Failure is not null) throw Failure;
            if (!GateMode) return Task.FromResult(Text);
            var gate = new TaskCompletionSource<string>();
            Gates.Add(gate);
            return gate.Task;
        }

        public async Task<string?> RunLocalOrChosenAsync(string actionKey, string prompt, string? ownerId = null,
            object? jsonFormat = null, CancellationToken ct = default) => await RunAsync(actionKey, prompt, null, ownerId, jsonFormat, ct);

        public Task<OneShotResult> RunDetailedAsync(string actionKey, string prompt, string? fallbackModel = null,
            string? ownerId = null, TimeSpan? timeout = null, int? maxTokens = null,
            object? jsonFormat = null, CancellationToken ct = default)
            => Task.FromResult(new OneShotResult(RunAsync(actionKey, prompt, fallbackModel, ownerId, jsonFormat, ct).Result, null, 10));
    }

    private WorkflowRecommender MakeService(StubRunner runner) =>
        new WorkflowRecommender(_tasks, _store, Config(), runner);

    private WorkflowTemplate Template() => _store.Save(new WorkflowTemplate
    {
        Name = "тест",
        Description = "правка с ревью",
        Stages =
        [
            new() { Role = TaskRoles.Plan },
            new() { Role = TaskRoles.Step },
            new() { Role = TaskRoles.Review },
            new() { Role = TaskRoles.Qa, Presence = WorkflowStagePresence.Optional },
            new() { Role = TaskRoles.Final },
        ],
    }, WorkflowTemplateScope.Global);

    private TaskItem Epic() =>
        _tasks.Create(null, Owner, new CreateTaskRequest("фича", Description: "малая правка", Role: TaskRoles.Feature));

    private static WorkflowProposal Obvious(string templateId) => new()
    {
        TemplateId = templateId, Scope = "global", NeedsHuman = false, DoubtReason = null,
    };

    [Fact]
    public void Очевидное_ПишетМаршрутСПометкойВыбраноМоделью()
    {
        var tpl = Template();
        var epic = Epic();

        var result = MakeService(new StubRunner()).TryAutoConfirm(epic.Id, Obvious(tpl.Id));

        result.Should().NotBeNull();
        var wf = _tasks.GetById(epic.Id)!.Workflow;
        wf.Should().NotBeNull();
        wf!.AutoConfirmed.Should().BeTrue();
        wf.ConfirmedByUser.Should().BeFalse();
        wf.TemplateId.Should().Be(tpl.Id);
        wf.ConfirmedVersion.Should().Be(tpl.Version);
        wf.Stages.Should().NotBeEmpty();
    }

    // Гейт запуска: фича в режиме маршрута (RouteRequired=true) до авто-подтверждения закрыта, после — открыта
    [Fact]
    public void РежимМаршрута_АвтоПодтверждениеОткрываетГейтЗапуска()
    {
        var tpl = Template();
        var epic = Epic();
        epic.RouteRequired.Should().BeTrue();
        var step = new TaskItem { OwnerId = Owner, FeatureId = epic.Id, Role = TaskRoles.Step };
        _tasks.FeatureRouteLaunchRefusal(step).Should().NotBeNull();

        MakeService(new StubRunner()).TryAutoConfirm(epic.Id, Obvious(tpl.Id)).Should().NotBeNull();

        var wf = _tasks.GetById(epic.Id)!.Workflow!;
        wf.AutoConfirmed.Should().BeTrue();
        wf.ConfirmedByUser.Should().BeFalse();
        _tasks.FeatureRouteLaunchRefusal(step).Should().BeNull();
    }

    [Fact]
    public void НуженЧеловек_ИлиПричина_ИлиСнятыЭтапы_МаршрутаНет()
    {
        var tpl = Template();
        var service = MakeService(new StubRunner());
        var variants = new[]
        {
            new WorkflowProposal { TemplateId = tpl.Id, NeedsHuman = true },
            new WorkflowProposal { TemplateId = tpl.Id, NeedsHuman = false, DoubtReason = WorkflowDoubtReasons.Ambiguous },
            new WorkflowProposal { TemplateId = tpl.Id, NeedsHuman = false, Skipped = [TaskRoles.Qa] },
        };
        foreach (var p in variants)
        {
            var epic = Epic();
            _tasks.SetWorkflowProposal(epic.Id, p);
            service.TryAutoConfirm(epic.Id, p).Should().BeNull();
            _tasks.GetById(epic.Id)!.WorkflowProposal.Should().NotBeNull();
            _tasks.GetById(epic.Id)!.Workflow.Should().BeNull();
        }
    }

    // Человек раньше авто-пути: его маршрут не меняется
    [Fact]
    public void ЧеловекРаньше_МаршрутЧеловекаНеТронут()
    {
        var tpl = Template();
        var epic = Epic();
        var human = new FeatureWorkflow
        {
            TemplateId = tpl.Id, Scope = "global", Stages = WorkflowGraph.Resolve(tpl, []),
            ConfirmedVersion = tpl.Version, ConfirmedAt = new DateTime(2026, 1, 1, 0, 0, 0, DateTimeKind.Utc),
            ConfirmedByUser = true,
        };
        _tasks.ConfirmWorkflow(epic.Id, human);

        var result = MakeService(new StubRunner()).TryAutoConfirm(epic.Id, Obvious(tpl.Id));

        result.Should().BeNull();
        var wf = _tasks.GetById(epic.Id)!.Workflow!;
        wf.ConfirmedByUser.Should().BeTrue();
        wf.AutoConfirmed.Should().BeFalse();
        wf.ConfirmedAt.Should().Be(human.ConfirmedAt);
    }

    // Два одновременных авто-подтверждения: пишет ровно один, второй получает null
    [Fact]
    public void ДваПотока_МаршрутЗаписанОдинРаз()
    {
        var tpl = Template();
        var epic = Epic();
        var service = MakeService(new StubRunner());
        using var barrier = new Barrier(2);
        var results = new TaskItem?[2];
        var threads = Enumerable.Range(0, 2).Select(i => new Thread(() =>
        {
            barrier.SignalAndWait();
            results[i] = service.TryAutoConfirm(epic.Id, Obvious(tpl.Id));
        })).ToList();
        threads.ForEach(t => t.Start());
        threads.ForEach(t => t.Join());

        results.Count(r => r is not null).Should().Be(1);
        _tasks.GetById(epic.Id)!.Workflow!.AutoConfirmed.Should().BeTrue();
    }

    // Устаревший ответ: шаблон удалён, пока модель думала — маршрута нет
    [Fact]
    public void ШаблонУдалён_МаршрутаНет()
    {
        var tpl = Template();
        var epic = Epic();
        var proposal = Obvious(tpl.Id);
        _store.Delete(tpl.Id, WorkflowTemplateScope.Global);

        _tasks.SetWorkflowProposal(epic.Id, proposal);
        MakeService(new StubRunner()).TryAutoConfirm(epic.Id, proposal).Should().BeNull();
        _tasks.GetById(epic.Id)!.Workflow.Should().BeNull();
        _tasks.GetById(epic.Id)!.WorkflowProposal.Should().NotBeNull();
    }

    // Весь фоновый путь: RecommendAsync + TryAutoConfirm по очевидному ответу модели
    [Fact]
    public async Task СквознойПуть_ОчевидныйОтвет_МаршрутПодтверждён()
    {
        var tpl = Template();
        var epic = Epic();
        var runner = new StubRunner
        {
            Text = "{\"templateId\":\"" + tpl.Id + "\",\"skipped\":[],\"rationale\":\"x\",\"needsHuman\":false}",
        };
        var service = MakeService(runner);

        var proposal = await service.RecommendAsync(epic.Id, Owner, CancellationToken.None);
        proposal.Should().NotBeNull();
        service.TryAutoConfirm(epic.Id, proposal!).Should().NotBeNull();

        var current = _tasks.GetById(epic.Id)!;
        current.Workflow!.AutoConfirmed.Should().BeTrue();
        // предложение пишет RecommendAsync, TryAutoConfirm его не трогает: оно остаётся рядом с маршрутом
        current.WorkflowProposal.Should().NotBeNull();
    }

    private sealed class OwnerCapture : ISessionBroadcaster
    {
        public readonly List<TaskItem> Sent = [];
        public readonly TaskCompletionSource First = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public Task ToSession(string sessionId, ServerMessage message) => Task.CompletedTask;
        public Task ToSessionExcept(string sessionId, string exceptConnectionId, ServerMessage message) => Task.CompletedTask;
        public Task ToProject(string projectId, ServerMessage message) => Task.CompletedTask;
        public Task ToPreviewLog(string projectId, string serviceId, ServerMessage message) => Task.CompletedTask;
        public Task ToOwner(string ownerId, ServerMessage message)
        {
            if (message is TaskChangedMessage { Task: { } t }) lock (Sent) Sent.Add(t);
            First.TrySetResult();
            return Task.CompletedTask;
        }
    }

    // Порядок фонового пути: авто-подтверждение — до рассылки, рассылка одна и несёт уже подтверждённый маршрут
    [Fact]
    public async Task ФоновыйПуть_АвтоПодтверждениеДоРассылки_РассылкаОдна()
    {
        var tpl = Template();
        var epic = Epic();
        var runner = new StubRunner
        {
            Text = "{\"templateId\":\"" + tpl.Id + "\",\"skipped\":[],\"rationale\":\"x\",\"needsHuman\":false}",
        };
        var board = new OwnerCapture();

        EpicWorkflowRecommend.Start(MakeService(runner), _tasks, board, null, null, null, epic);
        await board.First.Task.WaitAsync(TimeSpan.FromSeconds(10));
        await Task.Delay(100); // хвост: вторая рассылка, если бы она была, успела бы дойти

        lock (board.Sent)
        {
            board.Sent.Should().ContainSingle();
            board.Sent[0].Workflow.Should().NotBeNull();
            board.Sent[0].Workflow!.AutoConfirmed.Should().BeTrue();
        }
    }

    // ─── B1: включённая ось feature-workflow-auto-confirm (разрез 6c51a42a §1, §3) ──────────
    // Под осью авто-исход есть всегда: model (годное предложение — со своими снятиями) или default
    // (канонический «Полный цикл» из кода). Решение человека, принятое раньше, не затирается;
    // отчёт-карточка пишется только там, где решил сервер и есть чат-источник.

    private TaskItem EpicInChat(string sessionId) =>
        _tasks.Create(null, Owner, new CreateTaskRequest("фича", Description: "малая правка",
            Role: TaskRoles.Feature, SourceSessionId: sessionId));

    private static string ModelAnswer(string templateId, string skipped) =>
        "{\"templateId\":\"" + templateId + "\",\"skipped\":[" + skipped + "],\"rationale\":\"по описанию\",\"needsHuman\":false}";

    private static FeatureWorkflow HumanRoute(WorkflowTemplate tpl) => new()
    {
        TemplateId = tpl.Id, Scope = "global", Stages = WorkflowGraph.Resolve(tpl, []),
        Skipped = [], ConfirmedVersion = tpl.Version,
        ConfirmedAt = new DateTime(2026, 1, 1, 0, 0, 0, DateTimeKind.Utc),
        ConfirmedByUser = true,
    };

    private static string FullCycleId => WorkflowTemplateStore.BuiltInPreset(WorkflowTemplateStore.FullCycleKey).Id;

    private Task<TaskItem?> Pipeline(StubRunner runner, string epicId) =>
        EpicWorkflowRecommend.RunAsync(MakeService(runner), _tasks, new OwnerCapture(), null, null, null,
            epicId, Owner, null);

    // Годное предложение (needsHuman=false, без причины) со снятием optional-этапа: пишется ЕГО
    // шаблон и ЕГО снятия, источник model. Второго вызова модели нет; без чата-источника нет и карточки.
    [Fact]
    public async Task Он_ГодноеПредложениеСоСнятиями_ЕгоШаблонИЕгоСнятия_SourceModel()
    {
        var tpl = Template();
        _flags.On = true;
        var epic = Epic();

        await Pipeline(new StubRunner { Text = ModelAnswer(tpl.Id, $"\"{TaskRoles.Qa}\"") }, epic.Id);

        var current = _tasks.GetById(epic.Id)!;
        var wf = current.Workflow!;
        wf.TemplateId.Should().Be(tpl.Id);
        // снятие optional-этапа — выбор модели: оно доезжает в маршрут, а не блокирует авто-выбор
        wf.Skipped.Should().Equal(TaskRoles.Qa);
        wf.ConfirmationSource.Should().Be(WorkflowConfirmationSources.Model);
        wf.AutoConfirmed.Should().BeTrue();
        wf.ConfirmedByUser.Should().BeFalse();
        wf.Stages.Select(s => s.Role).Should().NotContain(TaskRoles.Qa);
        current.WorkflowReport.Should().BeNull("чата-источника нет — карточки нет, только страница фичи");
    }

    // Каждый негодный исход — сомнение, сбой, мусор, чужой/удалённый шаблон — даёт default:
    // полный цикл из кода (с design), без снятий, без второго вызова модели.
    [Fact]
    public async Task Он_СомнениеСбойМусорЧужойШаблон_DefaultПолныйЦикл_SourceDefault()
    {
        var tpl = Template();
        _flags.On = true;
        var cases = new (string Name, string Text, Exception? Failure, bool DeleteTemplate)[]
        {
            ("нужен человек", "{\"templateId\":\"" + tpl.Id + "\",\"skipped\":[],\"needsHuman\":true,\"doubtReason\":\"ambiguous\"}", null, false),
            ("причина сомнения при явном false", "{\"templateId\":\"" + tpl.Id + "\",\"skipped\":[],\"needsHuman\":false,\"doubtReason\":\"no-fit\"}", null, false),
            ("пустой ответ", "", null, false),
            ("сбой модели", "", new LlmTimeoutException("не ответил за отведённое время"), false),
            ("мусор вместо JSON", "Подойдёт полный цикл, я уверен.", null, false),
            ("шаблон удалён, пока модель думала", ModelAnswer(tpl.Id, ""), null, true),
        };
        foreach (var (name, text, failure, delete) in cases)
        {
            var epic = EpicInChat("s-" + Guid.NewGuid().ToString("N"));
            if (delete) _store.Delete(tpl.Id, WorkflowTemplateScope.Global);
            var runner = new StubRunner { Text = text, Failure = failure };

            await Pipeline(runner, epic.Id);

            var current = _tasks.GetById(epic.Id)!;
            var wf = current.Workflow!;
            wf.TemplateId.Should().Be(FullCycleId, name);
            wf.ConfirmationSource.Should().Be(WorkflowConfirmationSources.Default, name);
            wf.Skipped.Should().BeEmpty(name);
            wf.Stages.Select(s => s.Role).Should().Contain(TaskRoles.Design, "default — полный цикл из кода, design в нём есть", name);
            wf.AutoConfirmed.Should().BeTrue(name);
            wf.ConfirmedByUser.Should().BeFalse(name);
            runner.Calls.Should().Be(1, name + ": второго вызова модели нет — default строится из кода");
            current.WorkflowReport.Should().NotBeNull(name);
            current.WorkflowReport!.State.Should().Be(FeatureWorkflowReportStates.Pending, name);
            current.WorkflowReport.ConfirmationSource.Should().Be(WorkflowConfirmationSources.Default, name);
        }
    }

    // Гонка «человек до авто» (TCS-гейт: человек подтверждает, пока висит вызов модели): маршрут
    // человека цел, его источник, карточки и сигнала доставки нет.
    [Fact]
    public async Task Он_ЧеловекДоАвто_ЕгоМаршрутЦел_ОтчётаИСигналаНет()
    {
        var tpl = Template();
        _flags.On = true;
        var epic = EpicInChat("s1");
        var runner = new StubRunner { GateMode = true };
        var service = MakeService(runner);

        var running = EpicWorkflowRecommend.RunAsync(service, _tasks, new OwnerCapture(), null, null, null,
            epic.Id, Owner, null);
        _tasks.ConfirmWorkflow(epic.Id, HumanRoute(tpl), source: WorkflowConfirmationSources.Human);
        runner.Gates[0].SetResult(ModelAnswer(tpl.Id, $"\"{TaskRoles.Qa}\""));
        var final = await running;

        var wf = final!.Workflow!;
        wf.ConfirmationSource.Should().Be(WorkflowConfirmationSources.Human);
        wf.ConfirmedByUser.Should().BeTrue();
        wf.AutoConfirmed.Should().BeFalse();
        wf.Skipped.Should().BeEmpty("снятий модели в маршруте человека нет");
        wf.ConfirmedAt.Should().Be(new DateTime(2026, 1, 1, 0, 0, 0, DateTimeKind.Utc));
        final.WorkflowReport.Should().BeNull("о «выборе модели», когда решил человек, карточка лжёт");
        lock (_reportSignals) _reportSignals.Should().BeEmpty();
    }

    // Гонка «человек после авто»: человек меняет текущий маршрут, но снимок авто-отчёта
    // (что именно авто-выбор выбрал) остаётся каким был.
    [Fact]
    public async Task Он_ЧеловекПослеАвто_ЕгоМаршрутСейчас_СнимокАвтоВызоваСохранён()
    {
        var tpl = Template();
        _flags.On = true;
        var epic = EpicInChat("s1");

        await Pipeline(new StubRunner { Text = ModelAnswer(tpl.Id, $"\"{TaskRoles.Qa}\"") }, epic.Id);
        var auto = _tasks.GetById(epic.Id)!.Workflow!;
        auto.ConfirmationSource.Should().Be(WorkflowConfirmationSources.Model);

        var other = _store.Save(new WorkflowTemplate
        {
            Name = "другой", Stages = [new() { Role = TaskRoles.Step }, new() { Role = TaskRoles.Final }],
        }, WorkflowTemplateScope.Global);
        _tasks.ConfirmWorkflow(epic.Id, HumanRoute(other), source: WorkflowConfirmationSources.Human);

        var current = _tasks.GetById(epic.Id)!;
        current.Workflow!.TemplateId.Should().Be(other.Id, "текущий маршрут — человека");
        current.Workflow!.ConfirmationSource.Should().Be(WorkflowConfirmationSources.Human);
        current.Workflow!.Skipped.Should().BeEmpty();
        var report = current.WorkflowReport!;
        report.State.Should().Be(FeatureWorkflowReportStates.Pending);
        report.ConfirmationSource.Should().Be(WorkflowConfirmationSources.Model, "снимок авто-выбора не переписывается");
        report.TemplateId.Should().Be(tpl.Id);
        report.Skipped.Should().Equal(TaskRoles.Qa);
        report.TemplateName.Should().Be("тест");
        lock (_reportSignals) _reportSignals.Should().ContainSingle("сигнал был один — при авто-выборе");
    }

    // Два параллельных авто-подбора одного эпика: ровно один маршрут (целый, а не смесь), ровно
    // один pending-отчёт и ровно один сигнал доставки.
    [Fact]
    public void Он_ДваАвто_ОдинМаршрутОдинОтчётОдинСигнал()
    {
        var tpl = Template();
        _flags.On = true;
        var epic = EpicInChat("s1");
        var service = MakeService(new StubRunner());
        var modelProposal = new WorkflowProposal { TemplateId = tpl.Id, Scope = "global", NeedsHuman = false, Skipped = [TaskRoles.Qa] };
        using var barrier = new Barrier(2);
        var outcomes = new WorkflowRecommender.AutoOutcome[2];
        var threads = new List<Thread>
        {
            new(() => { barrier.SignalAndWait(); outcomes[0] = service.AutoConfirm(epic.Id, Owner, modelProposal); }),
            // Без предложения: этот путь даёт default — другой маршрут, поэтому итог обязан быть целым
            new(() => { barrier.SignalAndWait(); outcomes[1] = service.AutoConfirm(epic.Id, Owner, null); }),
        };
        threads.ForEach(t => t.Start());
        threads.ForEach(t => t.Join());

        outcomes.Count(o => o == WorkflowRecommender.AutoOutcome.Written).Should().Be(1);
        outcomes.Count(o => o == WorkflowRecommender.AutoOutcome.Already).Should().Be(1);
        var current = _tasks.GetById(epic.Id)!;
        var wf = current.Workflow!;
        // Целый маршрут победителя: пропуски и граф — из одного исхода, не смесь двух
        if (wf.ConfirmationSource == WorkflowConfirmationSources.Model)
        {
            wf.TemplateId.Should().Be(tpl.Id);
            wf.Skipped.Should().Equal(TaskRoles.Qa);
            wf.Stages.Select(s => s.Role).Should().NotContain(TaskRoles.Qa);
        }
        else
        {
            wf.ConfirmationSource.Should().Be(WorkflowConfirmationSources.Default);
            wf.TemplateId.Should().Be(FullCycleId);
            wf.Skipped.Should().BeEmpty();
            wf.Stages.Select(s => s.Role).Should().Contain(TaskRoles.Design);
        }
        current.WorkflowReport.Should().NotBeNull();
        current.WorkflowReport!.State.Should().Be(FeatureWorkflowReportStates.Pending);
        lock (_reportSignals) _reportSignals.Count.Should().Be(1, "двух карточек о выборе одной фичи быть не может");
    }

    // ─── S-RC (I4): снятие interview не блокирует авто-подтверждение ────────────────────────

    // Шаблон с optional-этапом interview: interview стоит корнем и до plan — правила WorkflowRules
    [Fact]
    public void Рекомендатель_СнялInterview_АвтоПодтверждениеНеЗаблокировано()
    {
        var tpl = _store.Save(new WorkflowTemplate
        {
            Name = "с интервью",
            Stages =
            [
                new() { Role = TaskRoles.Interview, Presence = WorkflowStagePresence.Optional },
                new() { Role = TaskRoles.Plan },
                new() { Role = TaskRoles.Step },
                new() { Role = TaskRoles.Review },
                new() { Role = TaskRoles.Final },
            ],
        }, WorkflowTemplateScope.Global);
        var epic = Epic();
        var proposal = new WorkflowProposal
        {
            TemplateId = tpl.Id, Scope = "global", NeedsHuman = false,
            Skipped = [TaskRoles.Interview],
        };
        _tasks.SetWorkflowProposal(epic.Id, proposal);

        var result = MakeService(new StubRunner()).TryAutoConfirm(epic.Id, proposal);

        result.Should().NotBeNull("снятие interview — не сомнение, авто-подтверждение не блокируется");
        var wf = _tasks.GetById(epic.Id)!.Workflow!;
        wf.AutoConfirmed.Should().BeTrue();
        wf.ConfirmedByUser.Should().BeFalse();
        // Снятие модели доезжает в маршрут: interview-этапа в stages нет, он в Skipped
        wf.Skipped.Should().Equal(TaskRoles.Interview);
        wf.Stages.Select(s => s.Role).Should().NotContain(TaskRoles.Interview);
    }

    // Снятие ЛЮБОГО другого этапа (здесь design) — прежнее поведение: блокирует авто-подтверждение
    [Fact]
    public void Рекомендатель_СнялDesign_АвтоПодтверждениеЗаблокировано()
    {
        var tpl = _store.Save(new WorkflowTemplate
        {
            Name = "с дизайном",
            Stages =
            [
                new() { Role = TaskRoles.Plan },
                new() { Role = TaskRoles.Design, Presence = WorkflowStagePresence.Optional },
                new() { Role = TaskRoles.Step },
                new() { Role = TaskRoles.Review },
                new() { Role = TaskRoles.Final },
            ],
        }, WorkflowTemplateScope.Global);
        var epic = Epic();
        var proposal = new WorkflowProposal
        {
            TemplateId = tpl.Id, Scope = "global", NeedsHuman = false,
            Skipped = [TaskRoles.Design],
        };
        _tasks.SetWorkflowProposal(epic.Id, proposal);

        MakeService(new StubRunner()).TryAutoConfirm(epic.Id, proposal).Should().BeNull();
        _tasks.GetById(epic.Id)!.Workflow.Should().BeNull("снятие design блокирует авто-подтверждение, как раньше");
        _tasks.GetById(epic.Id)!.WorkflowProposal.Should().NotBeNull("предложение остаётся человеку");
    }

    // Сигнал доставки — только после удачной записи состояния. Запись не доехала до диска:
    // сигнала нет, отчёт остаётся pending (и поднимется при старте доставщика, B2).
    [Fact]
    public void Он_ЗаписьНеДоехала_СигналаНет_PendingОстаётся()
    {
        var dir = Path.Combine(Path.GetTempPath(), $"wauto-flush-{Guid.NewGuid():N}");
        Directory.CreateDirectory(dir);
        // Путь стора задач лежит внутри ФАЙЛА: каталог для него не создать, ни одна запись не выходит.
        File.WriteAllText(Path.Combine(dir, "blocker"), "это не каталог");
        var cfg = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
        {
            ["DataPath"] = Path.Combine(dir, "blocker", "tasks.json"),
            // Окно дебаунса nonzero: сама правка не пишет синхронно — до записи доходит только
            // Flush перед сигналом (тот самый путь, который проверяет этот тест).
            ["Tasks:SaveDebounceMs"] = "60000",
        }).Build();
        var store = new WorkflowTemplateStore(Path.Combine(dir, "workflow-templates.json"));
        var flags = new FlagGate { On = true };
        var signals = new List<TaskItem>();
        using var tasks = new TaskManager(cfg, workflows: store, flags: flags);
        tasks.WorkflowReportPending += e => signals.Add(e);
        var tpl = store.Save(new WorkflowTemplate
        {
            Name = "тест", Stages = [new() { Role = TaskRoles.Plan }, new() { Role = TaskRoles.Qa, Presence = WorkflowStagePresence.Optional }],
        }, WorkflowTemplateScope.Global);
        var epic = tasks.Create(null, Owner, new CreateTaskRequest("фича", Role: TaskRoles.Feature, SourceSessionId: "s1"));
        var service = new WorkflowRecommender(tasks, store, cfg, new StubRunner());

        service.AutoConfirm(epic.Id, Owner, new WorkflowProposal { TemplateId = tpl.Id, Scope = "global", NeedsHuman = false }).Should()
            .Be(WorkflowRecommender.AutoOutcome.Written);

        signals.Should().BeEmpty("состояние не на диске — карточку не зовём");
        var report = tasks.GetById(epic.Id)!.WorkflowReport!;
        report.State.Should().Be(FeatureWorkflowReportStates.Pending, "отчёт живёт, пока его не доставили");
        try { tasks.Dispose(); } catch (Exception) { /* та же недозаписанная правка: Dispose бьётся об тот же блок */ }
        try { Directory.Delete(dir, recursive: true); } catch { /* уборка best-effort */ }
    }

    // OFF (ось выключена): прежний M3 остаётся — снятия блокируют авто-выбор, маршрута нет,
    // отчёта и сигнала нет.
    [Fact]
    public async Task Оф_СнятияБлокируют_МаршрутаОтчётаИСигналаНет()
    {
        var tpl = Template();
        _flags.On = false;
        var epic = EpicInChat("s1");

        await Pipeline(new StubRunner { Text = ModelAnswer(tpl.Id, $"\"{TaskRoles.Qa}\"") }, epic.Id);

        var current = _tasks.GetById(epic.Id)!;
        current.Workflow.Should().BeNull("OFF: очевидный — только без снятий");
        current.WorkflowProposal.Should().NotBeNull("предложение остаётся человеку");
        current.WorkflowReport.Should().BeNull();
        lock (_reportSignals) _reportSignals.Should().BeEmpty();
    }

    // Задача 8c479ca1 в границах доработки по ревью 375311f0: default-ветка (модель не дала
    // пригодного ответа) в проекте с единственным помеченным PreferForNewFeatures форком
    // «Полного цикла» ведёт в проектный форк, а не в глобальный пресет — локальное ревью шагов
    // становится выбором по умолчанию для новых фич этого проекта. Глобальный пресет и другие
    // проекты не меняются: форка нет — default прежний (глобальный «Полный цикл»).
    [Fact]
    public async Task Он_DefaultВетка_ЕдинственныйПроектныйФоркПолногоЦикла()
    {
        var full = WorkflowTemplateStore.BuiltInPreset(WorkflowTemplateStore.FullCycleKey);
        var fork = _store.Save(new WorkflowTemplate
        {
            Name = "Полный цикл · проект",
            PreferForNewFeatures = true,
            BasedOn = new WorkflowTemplateRef { TemplateId = full.Id, Version = full.Version },
            Stages = [.. FullCycleLocalReviewStages()],
        }, WorkflowTemplateScope.Project, "p1");
        _flags.On = true;
        var epic = _tasks.Create("p1", Owner,
            new CreateTaskRequest("фича", Description: "малая правка", Role: TaskRoles.Feature));

        // Пустой ответ модели — default-ветка авто-выбора.
        await Pipeline(new StubRunner { Text = "" }, epic.Id);

        var wf = _tasks.GetById(epic.Id)!.Workflow!;
        wf.TemplateId.Should().Be(fork.Id, "помеченный проектный форк «Полного цикла» — вариант по умолчанию");
        wf.Scope.Should().Be("project");
        wf.ConfirmationSource.Should().Be(WorkflowConfirmationSources.Default);
        wf.Stages.Select(s => s.Role).Should().Contain(TaskRoles.Design, "форк сохраняет этапы пресета");
    }

    // c1 доработки (ревью 375311f0), второй путь: default-ветка в проекте с единственным форком
    // «Полного цикла» БЕЗ пометки PreferForNewFeatures остаётся на глобальном пресете — так
    // другой проект с одним форком не получает незапрошенной подмены.
    [Fact]
    public async Task Он_DefaultВетка_ФоркБезПометки_ГлобальныйПолныйЦикл()
    {
        var full = WorkflowTemplateStore.BuiltInPreset(WorkflowTemplateStore.FullCycleKey);
        var fork = _store.Save(new WorkflowTemplate
        {
            Name = "Полный цикл · проект",
            BasedOn = new WorkflowTemplateRef { TemplateId = full.Id, Version = full.Version },
            Stages = [.. FullCycleLocalReviewStages()],
        }, WorkflowTemplateScope.Project, "p1");
        _flags.On = true;
        var epic = _tasks.Create("p1", Owner,
            new CreateTaskRequest("фича", Description: "малая правка", Role: TaskRoles.Feature));

        await Pipeline(new StubRunner { Text = "" }, epic.Id);

        var wf = _tasks.GetById(epic.Id)!.Workflow!;
        wf.TemplateId.Should().Be(full.Id, "без opt-in default-исход прежний — глобальный «Полный цикл»");
        wf.Scope.Should().Be("global");
        wf.ConfirmationSource.Should().Be(WorkflowConfirmationSources.Default);
        fork.Id.Should().NotBe(full.Id);
    }

    // Проектный форк «Полного цикла»: этапы пресета, но ревью шага — двумя локальными этапами
    // (форма реальных вариантов AI Home; имена обязательны — роль review повторяется).
    private static WorkflowStage[] FullCycleLocalReviewStages() =>
    [
        new() { Role = TaskRoles.Cut },
        new() { Role = TaskRoles.Design, Presence = WorkflowStagePresence.Optional },
        new() { Role = TaskRoles.Plan },
        new() { Role = TaskRoles.Step },
        new() { Id = "review-local-first", Role = TaskRoles.Review, Title = "Ревью: независимый проход" },
        new() { Id = "review-local-pair", Role = TaskRoles.Review, Title = "Ревью: слепой проход и итог пары" },
        new() { Role = TaskRoles.Qa, Presence = WorkflowStagePresence.Optional },
        new() { Role = TaskRoles.Final },
        new() { Role = TaskRoles.Merge },
    ];
}
