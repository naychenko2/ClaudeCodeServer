using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services.Tasks;
using FluentAssertions;
using FluentAssertions.Execution;
using Microsoft.Extensions.Configuration;
using Xunit;

namespace ClaudeHomeServer.Tasks.Tests;

// P2-2 (разрез d605d245 §1.1): этап «Интервью» — артефакт, обязательность и пропуск.
//
// Инвариант: interview-задачу пишут ТОЛЬКО RecordInterviewStart/RecordInterviewBrief.
// Пути, которые тесты закрывают поимённо:
// - MCP/REST tasks_create role=interview — отказ (Create_Interview_Отказ);
// - MCP/REST tasks_update: роль → interview или из interview — отказ (Update_РольInterview_Отказ);
// - tasks_complete interview из ключевого чата — переадресация в RecordInterviewBrief
//   (Complete_КлючевойЧат_ПишетБриф); из чужого чата / с вердиктом — отказ (Complete_ЧужойЧат_Отказ);
// - пропуск: optional — только с причиной 1..200 (I2), on — отклоняется;
// - конкурентность: два старта — одна задача, два брифа — одна версия (ключ — маркер,
//   поиск и вставка под замком; мутация «поиск маркера вне замка» краснеет);
// - FeatureInterviewBrief.Read: бриф из артефакта, вводная старта с пометкой, по ссылке
//   на эпик — не копируется в задачи-наследники (Бриф_НеКопируетсяВНаследников).
public class InterviewBriefTests : IDisposable
{
    private readonly string _dir = Path.Combine(Path.GetTempPath(), $"interview_{Guid.NewGuid():N}");
    private readonly TaskManager _tasks;
    private const string Owner = "u";
    private const string KeyChat = "chat-key";

    public InterviewBriefTests()
    {
        Directory.CreateDirectory(_dir);
        _tasks = new TaskManager(BuildConfig());
    }

    public void Dispose()
    {
        _tasks.Dispose();
        try { Directory.Delete(_dir, recursive: true); } catch { /* уборка best-effort */ }
    }

    private IConfiguration BuildConfig() => new ConfigurationBuilder()
        .AddInMemoryCollection(new Dictionary<string, string?>
        {
            ["DataPath"] = Path.Combine(_dir, "projects.json"),
            ["Tasks:SaveDebounceMs"] = "0",
        })
        .Build();

    // Эпик фичи с подтверждённым маршрутом и interview-этапом заданного Presence.
    // Off-этапы Resolve убирает из маршрута, поэтому здесь on/optional — и «этапа нет»
    // (легаси-маршрут без interview) проверяется отдельным тестом.
    // sourceSessionId — чат создания эпика (R-P2-2: ключевым чатом фичи он уже НЕ считается,
    // но остаётся звеном цепочки FeatureKeyChain — запасным).
    private TaskItem MkEpic(string presence, string? sourceSessionId = KeyChat)
    {
        var epic = _tasks.Create(null, Owner, new CreateTaskRequest(
            Title: "Фича " + Guid.NewGuid().ToString("N")[..8],
            Role: TaskRoles.Feature, SourceSessionId: sourceSessionId, CreatedByHuman: false));
        _tasks.ConfirmWorkflow(epic.Id, new FeatureWorkflow
        {
            TemplateId = "test",
            Scope = "global",
            Stages =
            [
                new RouteStage { Id = "interview", Role = TaskRoles.Interview, Presence = presence },
                new RouteStage { Id = "plan", Role = TaskRoles.Plan, After = ["interview"] },
                new RouteStage { Id = "step", Role = TaskRoles.Step, After = ["plan"] },
            ],
            ConfirmedVersion = 1,
            ConfirmedAt = DateTime.UtcNow,
        }, onlyIfUnconfirmed: false, source: WorkflowConfirmationSources.Human);
        return _tasks.GetById(epic.Id)!;
    }

    // Запись старта фичи в сторе (для фолбэка Read на вводную старта).
    private FeatureStartStore MkStartStore(TaskItem epic, string briefText)
    {
        var starts = new FeatureStartStore(
            Path.Combine(_dir, "feature-starts-" + Guid.NewGuid().ToString("N") + ".json"));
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

    // ─── Публичные двери: роль interview только серверная ────────────────────────────────

    [Fact]
    public void Create_Interview_Отказ()
    {
        var epic = MkEpic(WorkflowStagePresence.Optional);
        // Внешняя дверь (MCP/REST Create): роль interview — отказ (роли нет в TaskRoles.All).
        FluentActions.Invoking(() => _tasks.Create(null, Owner, new CreateTaskRequest(
            Title: "И", FeatureId: epic.Id, Role: TaskRoles.Interview)))
            .Should().Throw<InvalidOperationException>();
        // Внутренний серверный путь (allowServerRoles) — валидируемый приём роли.
        var task = _tasks.Create(null, Owner, new CreateTaskRequest(
            Title: "И", FeatureId: epic.Id, Role: TaskRoles.Interview, StageId: "interview"),
            allowServerRoles: true);
        task.Role.Should().Be(TaskRoles.Interview);
    }

    [Fact]
    public void Update_РольInterview_Отказ()
    {
        var epic = MkEpic(WorkflowStagePresence.Optional);
        var step = _tasks.Create(null, Owner, new CreateTaskRequest(
            Title: "Ш", FeatureId: epic.Id, Role: TaskRoles.Step, StageId: "step"));
        // Роль → interview: отказ.
        FluentActions.Invoking(() => _tasks.Update(step.Id,
            new UpdateTaskRequest(Role: TaskRoles.Interview)))
            .Should().Throw<InvalidOperationException>();
        // Роль ИЗ interview: отказ (задачу пишут только серверные пути).
        var interview = _tasks.RecordInterviewStart(epic.Id, "interview");
        FluentActions.Invoking(() => _tasks.Update(interview.Id,
            new UpdateTaskRequest(Role: TaskRoles.Step)))
            .Should().Throw<InvalidOperationException>();
        // Любая внешняя правка interview-задачи (даже без смены роли) — отказ:
        // эффективная роль interview не входит в внешний допустимый набор.
        FluentActions.Invoking(() => _tasks.Update(interview.Id,
            new UpdateTaskRequest(Title: "правка")))
            .Should().Throw<InvalidOperationException>();
    }

    // ─── tasks_complete: переадресация в RecordInterviewBrief ────────────────────────────

    [Fact]
    public void Complete_КлючевойЧат_ПишетБриф()
    {
        var epic = MkEpic(WorkflowStagePresence.Optional);
        var task = _tasks.RecordInterviewStart(epic.Id, "interview");
        task.LinkedSessionId.Should().Be(KeyChat,
            "ключевой чат — первое звено цепочки (SourceSessionId — единственное звено эпика)");

        var updated = _tasks.Update(task.Id,
            new UpdateTaskRequest(Status: TaskItemStatus.Done, ResultMarkdown: "БРИФ"),
            callerSessionId: KeyChat);

        updated!.Status.Should().Be(TaskItemStatus.Done);
        updated.ResultMarkdown.Should().Be("БРИФ");
        updated.ResultVersion.Should().Be(1, "переход в Done инкрементирует версию результата");
        updated.CompletedAt.Should().NotBeNull();
    }

    [Fact]
    public void Complete_ЧужойЧат_Отказ()
    {
        var epic = MkEpic(WorkflowStagePresence.Optional);
        var task = _tasks.RecordInterviewStart(epic.Id, "interview");

        // Из чужого чата — отказ.
        FluentActions.Invoking(() => _tasks.Update(task.Id,
            new UpdateTaskRequest(Status: TaskItemStatus.Done), callerSessionId: "чужой"))
            .Should().Throw<InvalidOperationException>();
        // Из REST-пути без сессии вызова — отказ (fail-closed).
        FluentActions.Invoking(() => _tasks.Update(task.Id,
            new UpdateTaskRequest(Status: TaskItemStatus.Done)))
            .Should().Throw<InvalidOperationException>();
        // С вердиктом проверки — отказ (артефакт закрывается брифом, не вердиктом).
        FluentActions.Invoking(() => _tasks.Update(task.Id, new UpdateTaskRequest(
            Status: TaskItemStatus.Done,
            Verification: new TaskVerification { Verdict = TaskVerdicts.Accepted }),
            callerSessionId: KeyChat))
            .Should().Throw<InvalidOperationException>();

        // Отказ не оставляет полузаписанного артефакта: карточка цела.
        using (new AssertionScope())
        {
            var intact = _tasks.GetById(task.Id)!;
            intact.Status.Should().Be(TaskItemStatus.InProgress);
            intact.ResultVersion.Should().BeNull();
            intact.ResultMarkdown.Should().BeNull();
        }
    }

    // ─── R-P2-2: ключевой чат — правило цепочки, а не чат создания эпика ────────────────

    [Fact]
    public void КлючевойЧат_Цепочка_НеЧатСозданияЭпика()
    {
        // Сценарий (а) ревью R-P2-2: эпик из чата A, шаги запускались из чата B —
        // ключевой чат фичи B (первое живое звено цепочки FeatureKeyChain.Of), бриф
        // закрывается из B; чат создания A права по происхождению не получает.
        // Мутация «вернуть epic.SourceSessionId» красит этот тест: LinkedSessionId
        // становится A — закрытие из ключевого чата B отказывает.
        var epic = MkEpic(WorkflowStagePresence.Optional, "chat-a");
        var step = _tasks.Create(null, Owner, new CreateTaskRequest(
            Title: "Ш", FeatureId: epic.Id, Role: TaskRoles.Step, StageId: "step"));
        _tasks.Update(step.Id, new UpdateTaskRequest(ExecutorLaunchedBySessionId: "chat-b"));

        var task = _tasks.RecordInterviewStart(epic.Id, "interview");
        task.LinkedSessionId.Should().Be("chat-b",
            "ключевой чат — чат, запускавший шаги, а не чат создания эпика");

        // Из чата создания (A) — отказ: происхождение права не даёт.
        FluentActions.Invoking(() => _tasks.Update(task.Id,
            new UpdateTaskRequest(Status: TaskItemStatus.Done), callerSessionId: "chat-a"))
            .Should().Throw<InvalidOperationException>();
        // Из ключевого чата (B) — бриф записывается штатно.
        var updated = _tasks.Update(task.Id,
            new UpdateTaskRequest(Status: TaskItemStatus.Done, ResultMarkdown: "БРИФ"),
            callerSessionId: "chat-b");
        updated!.Status.Should().Be(TaskItemStatus.Done);
        updated.ResultMarkdown.Should().Be("БРИФ");
    }

    [Fact]
    public void ЭпикБезSourceSessionId_КлючПоЦепочке_ИлиОтказ()
    {
        // Сценарий (в) ревью R-P2-2: эпик без SourceSessionId. С шагами из чата B
        // ключом становится B (цепочка не пуста); без звеньев — LinkedSessionId=null
        // и закрытие интервью отказывает из любого чата (fail-closed, карточка цела).
        var epic = MkEpic(WorkflowStagePresence.Optional, sourceSessionId: null);
        var step = _tasks.Create(null, Owner, new CreateTaskRequest(
            Title: "Ш", FeatureId: epic.Id, Role: TaskRoles.Step, StageId: "step"));
        _tasks.Update(step.Id, new UpdateTaskRequest(ExecutorLaunchedBySessionId: "chat-b"));

        var task = _tasks.RecordInterviewStart(epic.Id, "interview");
        task.LinkedSessionId.Should().Be("chat-b", "ключ берётся из цепочки, а не из SourceSessionId");
        var updated = _tasks.Update(task.Id,
            new UpdateTaskRequest(Status: TaskItemStatus.Done, ResultMarkdown: "БРИФ"),
            callerSessionId: "chat-b");
        updated!.Status.Should().Be(TaskItemStatus.Done);

        // Эпик без звеньев цепочки: LinkedSessionId=null — закрытие отказывает из любого чата.
        var empty = MkEpic(WorkflowStagePresence.Optional, sourceSessionId: null);
        var task2 = _tasks.RecordInterviewStart(empty.Id, "interview");
        task2.LinkedSessionId.Should().BeNull("цепочка пуста — ключевого чата нет");
        FluentActions.Invoking(() => _tasks.Update(task2.Id,
            new UpdateTaskRequest(Status: TaskItemStatus.Done), callerSessionId: "chat-a"))
            .Should().Throw<InvalidOperationException>();
        FluentActions.Invoking(() => _tasks.Update(task2.Id,
            new UpdateTaskRequest(Status: TaskItemStatus.Done)))
            .Should().Throw<InvalidOperationException>();
        _tasks.GetById(task2.Id)!.Status.Should().Be(TaskItemStatus.InProgress,
            "отказ не оставляет полузаписанного артефакта");
    }

    // ─── RecordInterviewStart: создание и идемпотентность ────────────────────────────────

    [Fact]
    public void RecordInterviewStart_СоздаётЗадачуПоМаркеру()
    {
        var epic = MkEpic(WorkflowStagePresence.Optional);
        var task = _tasks.RecordInterviewStart(epic.Id, "interview");

        task.Role.Should().Be(TaskRoles.Interview);
        task.FeatureId.Should().Be(epic.Id);
        task.Status.Should().Be(TaskItemStatus.InProgress);
        task.LinkedSessionId.Should().Be(KeyChat);
        task.Stage!.StageId.Should().Be("interview", "слепок этапа из маршрута эпика");
        task.Description.Should().Contain(TaskManager.InterviewMarkerPrefix);
        task.Description.Should().Contain($"ccs-interview:{epic.Id}:interview");
    }

    [Fact]
    public void Интервью_ДваСтарта_ОднаЗадача()
    {
        var epic = MkEpic(WorkflowStagePresence.Optional);
        // Детерминированная гонка (образец — ConfirmWorkflowInterleaveHook): первый старт
        // входит в замок, находит «маркера нет» и висит на шве ДО вставки; второй старт
        // запускается в этом окне. С замком второй ждёт замок, а после его освобождения
        // находит созданного и возвращает ту же задачу. Мутация «поиск маркера вне замка»
        // красит тест: поиск второго старта уже прошёл (пусто) — он создаст дубль.
        //
        // Блокирующие ожидания вместо await и выделенные потоки вместо пула: под нагрузкой
        // машины (load average > 100 от чужих прогонов) параллельные синхронные тесты xunit
        // выедают пул потоков тест-хоста, и async-продолжения голодают минутами — тест
        // таймаутит при правильном коде. Синхронный тест пул не использует вовсе.
        // xUnit1031 глушится осознанно: у теста нет синхронизирующего контекста, а ждут
        // выделенные потоки — дедлок невозможен; пул здесь не нужен и не задействован.
#pragma warning disable xUnit1031
        var entered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        _tasks.InterviewStartInterleaveHook = () =>
        {
            entered.TrySetResult();
            release.Task.GetAwaiter().GetResult();
        };
        try
        {
            var first = StartAsync();
            var idx = Task.WaitAny(new Task[] { entered.Task, first }, 30_000);
            if (idx != 0)
            {
                // Первый старт завершился раньше шва — покажем настоящую причину, а не таймаут.
                if (first.IsFaulted) throw first.Exception!;
                throw new TimeoutException(idx == -1
                    ? "Первый старт не дошёл до шва за 30 секунд"
                    : "Первый старт завершился без вызова шва (hook=null или лишний interview task)");
            }
            var second = StartAsync();
            release.TrySetResult();
            var r1 = Await(first);
            var r2 = Await(second);

            r1.Id.Should().Be(r2.Id, "один старт на эпик+этап: ключ идемпотентности — маркер");
            _tasks.GetAll().Count(t => t.Role == TaskRoles.Interview && t.FeatureId == epic.Id)
                .Should().Be(1);
        }
        finally
        {
            _tasks.InterviewStartInterleaveHook = null;
        }

        // Выделенный поток, а не пул: окно интерливинга должно открываться детерминированно.
        Task<TaskItem> StartAsync()
        {
            var tcs = new TaskCompletionSource<TaskItem>(TaskCreationOptions.RunContinuationsAsynchronously);
            var thread = new Thread(() =>
            {
                try { tcs.SetResult(_tasks.RecordInterviewStart(epic.Id, "interview")); }
                catch (Exception ex) { tcs.SetException(ex); }
            }) { IsBackground = true };
            thread.Start();
            return tcs.Task;
        }

        static TaskItem Await(Task<TaskItem> t) =>
            t.Wait(30_000) ? t.Result : throw new TimeoutException("Старт не завершился за 30 секунд");
#pragma warning restore xUnit1031
    }

    [Fact]
    public void Интервью_ДваБрифа_ОднаВерсия()
    {
        var epic = MkEpic(WorkflowStagePresence.Optional);
        _tasks.RecordInterviewStart(epic.Id, "interview");

        var first = _tasks.RecordInterviewBrief(epic.Id, "бриф-1", InterviewBriefOutcomes.Held);
        var second = _tasks.RecordInterviewBrief(epic.Id, "бриф-2", InterviewBriefOutcomes.Held);

        first!.ResultVersion.Should().Be(1);
        second!.ResultVersion.Should().Be(1, "повторный бриф не перезаписывает записанный");
        second.ResultMarkdown.Should().Be("бриф-1", "устаревший бриф новой версии не затирает");
    }

    // ─── I2: пропуск с причиной, обязательный этап пропуска не допускает ─────────────────

    [Fact]
    public void Optional_ПропускСПричиной_DoneSkipped_БезПричины_Отказ()
    {
        var epic = MkEpic(WorkflowStagePresence.Optional);
        _tasks.RecordInterviewStart(epic.Id, "interview");

        // Пропуск с причиной — Done + метка + причина в брифе и на карточке.
        var skipped = _tasks.RecordInterviewBrief(epic.Id, "", InterviewBriefOutcomes.Skipped, "не развилка");
        skipped!.Status.Should().Be(TaskItemStatus.Done);
        skipped.ResultVersion.Should().Be(1);
        skipped.ResultMarkdown.Should().Contain(FeatureInterviewBrief.SkippedMarker);
        skipped.ResultMarkdown.Should().Contain("Причина пропуска: не развилка");

        // Без причины — отказ (и пустая строка — тоже).
        FluentActions.Invoking(() => _tasks.RecordInterviewBrief(epic.Id, "", InterviewBriefOutcomes.Skipped))
            .Should().Throw<InvalidOperationException>();
        FluentActions.Invoking(() => _tasks.RecordInterviewBrief(epic.Id, "", InterviewBriefOutcomes.Skipped, "   "))
            .Should().Throw<InvalidOperationException>();
        // Причина длиннее 200 символов — отказ.
        FluentActions.Invoking(() => _tasks.RecordInterviewBrief(epic.Id, "", InterviewBriefOutcomes.Skipped,
            new string('x', FeatureInterviewBrief.ReasonMaxLength + 1)))
            .Should().Throw<InvalidOperationException>();
        // Неизвестный исход — отказ.
        FluentActions.Invoking(() => _tasks.RecordInterviewBrief(epic.Id, "бриф", "какой-то-исход"))
            .Should().Throw<InvalidOperationException>();
    }

    [Fact]
    public void On_Пропуск_Отказ_Held_Проходит()
    {
        var epic = MkEpic(WorkflowStagePresence.On);
        _tasks.RecordInterviewStart(epic.Id, "interview");

        // Обязательный этап: пропуск отклоняется, карточка цела.
        FluentActions.Invoking(() => _tasks.RecordInterviewBrief(epic.Id, "",
            InterviewBriefOutcomes.Skipped, "причина"))
            .Should().Throw<InvalidOperationException>();
        _tasks.GetById(epic.Id)!.Workflow!.Stages.Should().NotBeEmpty();
        var task = _tasks.GetAll().Single(t => t.Role == TaskRoles.Interview && t.FeatureId == epic.Id);
        task.Status.Should().Be(TaskItemStatus.InProgress, "отказ не оставляет полузаписанного артефакта");

        // Held при on — проходит (интервью проведено).
        var held = _tasks.RecordInterviewBrief(epic.Id, "бриф", InterviewBriefOutcomes.Held);
        held!.Status.Should().Be(TaskItemStatus.Done);
    }

    [Fact]
    public void БезИнтервьюЭтапа_АртефактНеСоздаётся()
    {
        // Легаси-маршрут без interview-этапа (пункт 7): артефакт не создаётся,
        // RecordInterviewBrief — no-op (null), старт интервью не требуется.
        var epic = _tasks.Create(null, Owner, new CreateTaskRequest(
            Title: "Легаси", Role: TaskRoles.Feature, SourceSessionId: KeyChat, CreatedByHuman: false));
        _tasks.RecordInterviewBrief(epic.Id, "бриф", InterviewBriefOutcomes.Held)
            .Should().BeNull();
        _tasks.GetAll().Any(t => t.Role == TaskRoles.Interview).Should().BeFalse();
    }

    // ─── FeatureInterviewBrief.Read: чтение по ссылке на эпик ────────────────────────────

    [Fact]
    public void Read_БрифИзАртефакта()
    {
        var epic = MkEpic(WorkflowStagePresence.Optional);
        _tasks.RecordInterviewStart(epic.Id, "interview");
        _tasks.RecordInterviewBrief(epic.Id, "БРИФ-ТЕКСТ", InterviewBriefOutcomes.Held);

        var result = FeatureInterviewBrief.Read(epic, _tasks, null);

        result!.Text.Should().Be("БРИФ-ТЕКСТ");
        result.Skipped.Should().BeFalse();
        result.Source.Should().Be(FeatureInterviewBrief.BriefSource.Interview);
    }

    [Fact]
    public void Read_Пропущено_ВводнаяСтартаСПометкой()
    {
        var epic = MkEpic(WorkflowStagePresence.Optional);
        _tasks.RecordInterviewStart(epic.Id, "interview");
        _tasks.RecordInterviewBrief(epic.Id, "", InterviewBriefOutcomes.Skipped, "не развилка");
        var starts = MkStartStore(epic, "ВВОДНАЯ-СТАРТА");

        var result = FeatureInterviewBrief.Read(epic, _tasks, starts);

        result!.Skipped.Should().BeTrue();
        result.Reason.Should().Be("не развилка");
        result.Source.Should().Be(FeatureInterviewBrief.BriefSource.StartBrief);
        result.Text.Should().Contain("Интервью пропущено");
        result.Text.Should().Contain("ВВОДНАЯ-СТАРТА");
    }

    [Fact]
    public void Read_НетИнтервью_ВводнаяСтарта()
    {
        var epic = MkEpic(WorkflowStagePresence.Optional);
        var starts = MkStartStore(epic, "ВВОДНАЯ-СТАРТА");

        var result = FeatureInterviewBrief.Read(epic, _tasks, starts);

        result!.Skipped.Should().BeFalse();
        result.Source.Should().Be(FeatureInterviewBrief.BriefSource.StartBrief);
        result.Text.Should().Contain("Интервью не проводилось");
        result.Text.Should().Contain("ВВОДНАЯ-СТАРТА");
    }

    [Fact]
    public void Read_НетНичего_Null()
    {
        var epic = MkEpic(WorkflowStagePresence.Optional);
        FeatureInterviewBrief.Read(epic, _tasks, null).Should().BeNull();
    }

    [Fact]
    public void Бриф_НеКопируетсяВНаследников()
    {
        var epic = MkEpic(WorkflowStagePresence.Optional);
        _tasks.RecordInterviewStart(epic.Id, "interview");
        _tasks.RecordInterviewBrief(epic.Id, "УНИКАЛЬНЫЙ-БРИФ-ТЕКСТ", InterviewBriefOutcomes.Held);

        // Задача-наследник (шаг) создаётся после брифа: бриф НЕ копируется в её поля —
        // читается по ссылке на эпик (FeatureInterviewBrief.Read).
        var step = _tasks.Create(null, Owner, new CreateTaskRequest(
            Title: "Ш", FeatureId: epic.Id, Role: TaskRoles.Step, StageId: "step"));
        step.Description?.Should().NotContain("УНИКАЛЬНЫЙ-БРИФ-ТЕКСТ");
        step.ResultMarkdown?.Should().NotContain("УНИКАЛЬНЫЙ-БРИФ-ТЕКСТ");

        // Сам бриф по-прежнему читается по ссылке на эпик.
        FeatureInterviewBrief.Read(epic, _tasks, null)!.Text.Should().Be("УНИКАЛЬНЫЙ-БРИФ-ТЕКСТ");
    }

    // ─── S-IV · I5: явный выбор человека при подтверждении замораживается ───────────────────

    // Эпик БЕЗ подтверждённого маршрута: подтверждение с явным выбором человека — единственный
    // писатель маршрута (ConfirmWorkflow), маршрут до этого не записан.
    private TaskItem MkEpicNoRoute()
    {
        var epic = _tasks.Create(null, Owner, new CreateTaskRequest(
            Title: "Фича " + Guid.NewGuid().ToString("N")[..8],
            Role: TaskRoles.Feature, SourceSessionId: KeyChat, CreatedByHuman: false));
        return _tasks.GetById(epic.Id)!;
    }

    [Fact]
    public void Подтверждение_ЯвныйВыборЧеловека_Замораживается()
    {
        // I5 (разрез d605d245 §1.2/§3.5): модель предлагала пропустить интервью, человек при
        // подтверждении явно выбрал «on» — выбор замораживается в RouteStage; модель
        // (авто-подтверждение) и рантайм (пропуск) его не перебивают.
        var epic = MkEpicNoRoute();
        // Модель предлагала пропуск интервью (optional-этап) — это только предложение.
        _tasks.SetWorkflowProposal(epic.Id, new WorkflowProposal
        {
            TemplateId = "test",
            Skipped = ["interview"],
            StageReasons = new(StringComparer.Ordinal) { ["interview"] = "запрос однозначен" },
        });
        // Человек явно выбрал «on» и подтвердил: interview-этап в маршруте, Presence=on,
        // ничего не снято (skipped=[]) — решение модели не наследуется.
        var confirmed = _tasks.ConfirmWorkflow(epic.Id, new FeatureWorkflow
        {
            TemplateId = "test",
            Scope = "global",
            Stages =
            [
                new RouteStage { Id = "interview", Role = TaskRoles.Interview, Presence = WorkflowStagePresence.On },
                new RouteStage { Id = "plan", Role = TaskRoles.Plan, After = ["interview"] },
            ],
            Skipped = [],
            ConfirmedVersion = 1,
            ConfirmedAt = DateTime.UtcNow,
        }, onlyIfUnconfirmed: false, source: WorkflowConfirmationSources.Human);

        // Выбор замораживается в RouteStage: Presence=on.
        confirmed!.Workflow!.Stages.Single(s => s.Role == TaskRoles.Interview)
            .Presence.Should().Be(WorkflowStagePresence.On, "явный выбор человека заморожен в RouteStage");
        confirmed.Workflow.Skipped.Should().BeEmpty("явный выбор человека — ничего не снято");

        // Модель не перебивает: авто-подтверждение (onlyIfUnconfirmed) — маршрут уже подтверждён.
        _tasks.ConfirmWorkflow(epic.Id, new FeatureWorkflow
        {
            TemplateId = "test",
            Scope = "global",
            Stages = [new RouteStage { Id = "plan", Role = TaskRoles.Plan }],
            Skipped = ["interview"],
            ConfirmedVersion = 1,
            ConfirmedAt = DateTime.UtcNow,
        }, onlyIfUnconfirmed: true).Should().BeNull("маршрут модели не перебивает выбор человека");

        // Рантайм не перебивает: этап интервью on — пропуск отклоняется, замороженный маршрут цел.
        _tasks.RecordInterviewStart(epic.Id, "interview");
        FluentActions.Invoking(() => _tasks.RecordInterviewBrief(epic.Id, "",
            InterviewBriefOutcomes.Skipped, "запрос однозначен"))
            .Should().Throw<InvalidOperationException>();
        _tasks.GetById(epic.Id)!.Workflow!.Stages.Single(s => s.Role == TaskRoles.Interview)
            .Presence.Should().Be(WorkflowStagePresence.On, "отказ рантайма не тронул замороженный маршрут");
    }

    // ─── S-IV · конкурентность: два завершения — одна версия брифа ─────────────────────────

    [Fact]
    public void Бриф_ДваЗавершения_ОднаВерсия()
    {
        // Два параллельных tasks_complete из ключевого чата (путь Update) — одна версия брифа.
        // Замок RecordInterviewBrief сериализует запись: второе завершение видит Done и не
        // перезаписывает (идемпотентность по маркеру interview-задачи).
        var epic = MkEpic(WorkflowStagePresence.Optional);
        var task = _tasks.RecordInterviewStart(epic.Id, "interview");

        var barrier = new Barrier(2);
        Exception? ex1 = null, ex2 = null;
        var t1 = new Thread(() =>
        {
            try { barrier.SignalAndWait(); _tasks.Update(task.Id,
                new UpdateTaskRequest(Status: TaskItemStatus.Done, ResultMarkdown: "бриф-1"),
                callerSessionId: KeyChat); }
            catch (Exception e) { ex1 = e; }
        }) { IsBackground = true };
        var t2 = new Thread(() =>
        {
            try { barrier.SignalAndWait(); _tasks.Update(task.Id,
                new UpdateTaskRequest(Status: TaskItemStatus.Done, ResultMarkdown: "бриф-2"),
                callerSessionId: KeyChat); }
            catch (Exception e) { ex2 = e; }
        }) { IsBackground = true };
        t1.Start(); t2.Start();
        t1.Join(30_000); t2.Join(30_000);

        ex1.Should().BeNull("первое завершение не упало");
        ex2.Should().BeNull("второе завершение не упало (идемпотентный повтор)");
        var final = _tasks.GetById(task.Id)!;
        final.Status.Should().Be(TaskItemStatus.Done);
        final.ResultVersion.Should().Be(1, "два завершения — одна версия брифа");
        final.ResultMarkdown.Should().Match(m => m == "бриф-1" || m == "бриф-2",
            "записан бриф-победитель, второе завершение его не перезаписало");
    }
}