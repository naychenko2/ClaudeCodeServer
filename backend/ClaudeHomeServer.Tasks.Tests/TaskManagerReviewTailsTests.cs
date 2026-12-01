using System.Text.Json;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services.Tasks;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging;

namespace ClaudeHomeServer.Tests.Services;

/// <summary>
/// Хвосты ревью 0eb3f704 по линии задач (задача X-1): поведение после индекса (T2) и hot/cold
/// разделения (T1) зафиксировано тестами без изменения самой логики:
/// · порядок GetBySourceNote — по id индексного бакета (X-1.2);
/// · выбор «финальной» задачи при равных (DueDate, CreatedAt) — по id (X-1.3);
/// · эпик без владельца — легаси: его фича пуста для гейта запуска (X-1.4);
/// · Delete снимает id из индекса раньше, чем из словаря — ложного предупреждения
///   ResolveIds нет ни в каком окне (X-1.5);
/// · правка cold-записи без движения UpdatedAt до диска не доезжает (X-1.7);
/// · гонка Delete×Update: удалённая запись не остаётся в индексе ни при каком
///   interleaving (X-1.11, доработка X-1 после возврата ревью 8f163365).
/// </summary>
public class TaskManagerReviewTailsTests : IDisposable
{
    private const string Owner = "u-x1";

    private readonly string _dir;
    private readonly List<TaskManager> _created = [];

    public TaskManagerReviewTailsTests()
    {
        _dir = Path.Combine(Path.GetTempPath(), "tasks_review_tails_" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(_dir);
    }

    public void Dispose()
    {
        foreach (var m in _created) m.Dispose();
        if (Directory.Exists(_dir)) Directory.Delete(_dir, recursive: true);
    }

    private static readonly JsonSerializerOptions Web = new(JsonSerializerDefaults.Web);

    private string TasksPath => Path.Combine(_dir, "tasks.json");

    private TaskManager NewManager(ILogger<TaskManager>? log = null)
    {
        var manager = new TaskManager(
            new ConfigurationBuilder()
                .AddInMemoryCollection(new Dictionary<string, string?> { ["DataPath"] = Path.Combine(_dir, "projects.json") })
                .Build(),
            log: log);
        _created.Add(manager);
        return manager;
    }

    private void WriteTasksFile(params TaskItem[] items) => File.WriteAllText(TasksPath, JsonSerializer.Serialize(items, Web));

    private static List<TaskItem> ReadFile(string path) =>
        File.Exists(path) ? JsonSerializer.Deserialize<List<TaskItem>>(File.ReadAllText(path), Web)! : [];

    private List<TaskItem> ReadCold() => ReadFile(Path.Combine(_dir, "tasks-cold.json"));

    // ─── X-1.2: GetBySourceNote — порядок по id бакета ─────────────────────────

    [Fact]
    public void GetBySourceNote_ПорядокПоId_НеПоСозданию()
    {
        var mgr = NewManager();
        // «Старая» записка создана первой, но её id — лексикографически больше. До индекса (T2)
        // выборка шла по порядку словаря (по созданию); теперь — по id бакета владельца.
        mgr.Create(null, Owner, new CreateTaskRequest("старая", Id: "note-z", SourceNoteId: "note-1", SourceNoteLine: 3));
        mgr.Create(null, Owner, new CreateTaskRequest("новая", Id: "note-a", SourceNoteId: "note-1", SourceNoteLine: 3));
        // Чужой владелец с тем же noteId (id заметки личного vault — base64 пути, у двух
        // пользователей может совпасть побайтово) — в выборку не входит.
        mgr.Create(null, "other-u", new CreateTaskRequest("чужая", Id: "note-m", SourceNoteId: "note-1", SourceNoteLine: 3));

        mgr.GetBySourceNote(Owner, "note-1").Select(t => t.Id)
            .Should().Equal(new[] { "note-a", "note-z" },
                "GetBySourceNote идёт по owner-бакету индекса: порядок — по id (Ordinal), не по созданию");

        // Мутация «OrderBy(CreatedAt) вместо порядка бакета» краснеет ровно на этом тесте:
        // по созданию было бы «note-z» раньше «note-a».
    }

    // ─── X-1.3: выбор финала при равных (DueDate, CreatedAt) — по id ───────────

    // Фикстура: фича с двумя финалами при равных DueDate (null) и CreatedAt. Первый по
    // списку — с меньшим id: прежний порядок (по словарю, т.е. по созданию) выбирал бы его
    // как «последний», новый (по (DueDate, CreatedAt, Id)) — «fin-z». CreatedAt — init-only,
    // равняется составом стора: записи пишутся в tasks.json с одним CreatedAt и читаются
    // обратно (тот же приём setup, что легаси-сторы в индекшных тестах).
    private TaskManager ManagerWithTwoFinals(out string epicId)
    {
        var equal = new DateTime(2026, 11, 1, 12, 0, 0, DateTimeKind.Utc);
        WriteTasksFile(
            new TaskItem { Id = "ep-t", OwnerId = Owner, Title = "эпик", Order = 1000, Role = TaskRoles.Feature, CreatedAt = equal },
            new TaskItem { Id = "fin-a", OwnerId = Owner, Title = "финал 1", Order = 2000, Role = TaskRoles.Final, FeatureId = "ep-t", CreatedAt = equal },
            new TaskItem { Id = "fin-z", OwnerId = Owner, Title = "финал 2", Order = 3000, Role = TaskRoles.Final, FeatureId = "ep-t", CreatedAt = equal });
        var mgr = NewManager();
        epicId = "ep-t";
        return mgr;
    }

    [Fact]
    public void FeatureFinal_ПриРавныхСрокахГейтМержаСмотритНаФиналСБольшимId()
    {
        var mgr = ManagerWithTwoFinals(out var epicId);
        // Принят тот, что создан первым (меньший id) — прежний выбор (LastOrDefault по
        // порядку словаря) пустил бы мерж; новый выбор — «fin-z», он не принят.
        mgr.Update("fin-a", new UpdateTaskRequest(
            Status: TaskItemStatus.Done,
            Verification: new TaskVerification { Verdict = TaskVerdicts.Accepted, Notes = "принято" }));

        var act = () => mgr.Create(null, Owner, new CreateTaskRequest("мерж", Id: "mg-1", Role: TaskRoles.Merge, FeatureId: epicId));

        act.Should().Throw<InvalidOperationException>()
            .Which.Message.Should().Contain("финал не принят",
                "FeatureFinal берёт LastOrDefault по (DueDate, CreatedAt, Id): при равных сроках — «fin-z», не принятая");
    }

    [Fact]
    public void FeatureFinal_ПринятБольшойId_ГейтМержаПропускает()
    {
        var mgr = ManagerWithTwoFinals(out var epicId);
        // Принят ровно тот, что выбирает новый порядок («fin-z») — мерж проходит:
        // отказ первого теста — именно из-за выбора финала, а не по другой причине.
        // (Прежний выбор — первый по списку «fin-a», не принят — мерж бы не прошёл.)
        mgr.Update("fin-z", new UpdateTaskRequest(
            Status: TaskItemStatus.Done,
            Verification: new TaskVerification { Verdict = TaskVerdicts.Accepted, Notes = "принято" }));

        mgr.Create(null, Owner, new CreateTaskRequest("мерж", Id: "mg-1", Role: TaskRoles.Merge, FeatureId: epicId))
            .Id.Should().Be("mg-1");
    }

    // ─── X-1.4: эпик без владельца — легаси, фича пуста для гейта ──────────────

    [Fact]
    public void FeatureRouteLaunchRefusal_ЭпикБезВладельца_НеВидитЗаписейБезВладельца()
    {
        // Легаси-стор (до per-owner): эпик и его задачи без OwnerId. До индекса гейт читал
        // их прямым сканом; теперь — OwnerTasks(epic.OwnerId), а индекс записей без владельца
        // не держит: фича для гейта пуста, даже когда по легаси-данным ветка «a» сдана.
        var doneA = new TaskItem
        {
            Id = "st-a", Title = "шаг ветки a", Order = 2000, Role = TaskRoles.Step, FeatureId = "ep-legacy",
            Status = TaskItemStatus.Done, CompletedAt = new DateTime(2026, 10, 1, 0, 0, 0, DateTimeKind.Utc),
            Stage = new StageSnapshot { TemplateId = "t", Role = TaskRoles.Step, StageId = "a" },
        };
        var pendingC = new TaskItem
        {
            Id = "st-c", Title = "шаг слияния", Order = 3000, Role = TaskRoles.Step, FeatureId = "ep-legacy",
            Stage = new StageSnapshot { TemplateId = "t", Role = TaskRoles.Step, StageId = "c", After = ["a", "b"] },
        };
        var epic = new TaskItem
        {
            Id = "ep-legacy", Title = "легаси-эпик", Order = 1000, Role = TaskRoles.Feature,
            Workflow = new FeatureWorkflow
            {
                TemplateId = "t",
                Stages =
                [
                    new RouteStage { Id = "a", Role = TaskRoles.Step },
                    new RouteStage { Id = "b", Role = TaskRoles.Review, After = ["a"] },
                    new RouteStage { Id = "c", Role = TaskRoles.Qa, After = ["a", "b"] },
                ],
            },
        };
        WriteTasksFile(epic, doneA, pendingC);
        var mgr = NewManager();

        var refusal = mgr.FeatureRouteLaunchRefusal(mgr.GetById("st-c")!);

        // Новый порядок: гейт не видит ни одной задачи — первая же ветка «не начата».
        // Прежний код (прямой скан по OwnerId==null) увидел бы сданную «a» и назвал бы «b».
        refusal.Should().NotBeNull().And.Contain("ветка «a» не начата",
            "эпик без владельца — легаси: его фича пуста для гейта (оговорка в FeatureRouteLaunchRefusal)");
    }

    // ─── X-1.5: Delete снимает индекс раньше словаря — ложного предупреждения нет ─

    [Fact]
    public async Task Delete_ИндексСнимаетсяПервым_ЛожногоПредупрежденияResolveIdsНет()
    {
        var log = new CapturingLog();
        var mgr = NewManager(log);
        mgr.Create(null, Owner, new CreateTaskRequest("удаляемая", Id: "del-1"));

        var inWindow = new ManualResetEventSlim();
        var go = new ManualResetEventSlim();
        // Тестовый шов: окно между снятием из индекса и снятием из словаря.
        mgr.DeleteRemoveInterleaveHook = () =>
        {
            inWindow.Set();
            if (!go.Wait(TimeSpan.FromSeconds(10))) throw new TimeoutException("окно удаления не отпущено");
        };

        var del = Task.Run(() => mgr.Delete("del-1"));
        inWindow.Wait(TimeSpan.FromSeconds(10)).Should().BeTrue("Delete не дошёл до окна между снятиями");

        // В окне: индекс уже чист, запись ещё в словаре. Читатель, взявший снимок, не встречает
        // id в индексе — ResolveIds о нём не спрашивает, предупреждения «в индексе, но не в
        // словаре» нет ни в каком порядке.
        mgr.GetByOwner(Owner).Select(t => t.Id).Should().NotContain("del-1",
            "индекс снят первым — выборка не предлагает id, который удаляется");
        log.Messages.Should().NotContain(m => m.Contains("в индексе, но не в словаре"),
            "окна «id в индексе без записи в словаре» при этом порядке не существует");

        go.Set();
        (await Task.WhenAny(del, Task.Delay(TimeSpan.FromSeconds(10)))).Should().Be(del, "Delete не закончился");

        // Конечное состояние: ни записи, ни ключа.
        mgr.GetById("del-1").Should().BeNull();
        mgr.CurrentIndexSnapshot.KeyById.ContainsKey("del-1").Should().BeFalse();
    }

    // Мутация X-1.5 (обратный порядок: словарь раньше индекса) — этот тест красный:
    // в окне id ещё в индексе, записи в словаре уже нет → ResolveIds пишет предупреждение.

    // ─── X-1.11: гонка Delete×Update — удалённая запись не остаётся в индексе ───
    // (доработка X-1 после возврата ревью 8f163365: снятие ключа перестало быть последним
    // действием, и конкурентный Update возвращал ключ в уже чистый индекс — постоянный
    // id-призрак до следующей Load.)

    [Fact]
    public async Task Delete_КонкурентныйUpdateДошёлДоСвопаПослеУдаления_КлючНеВозвращается()
    {
        var mgr = NewManager();
        mgr.Create(null, Owner, new CreateTaskRequest("гонимая", Id: "race-1"));

        using var arrived = new ManualResetEventSlim();
        using var proceed = new ManualResetEventSlim();
        var firstSwap = 0;
        // Шов — предсвоповый промежуток Update: поля уже записаны, входа в _indexLock ещё нет
        // (тот же шов и та же схема, что Index_StaleKeyFromEarlierMove). Первый своп (поток A)
        // ждёт, пока Delete отработает целиком — ровно сценарий возврата: Update застал запись
        // до удаления, его своп приходит после снятия ключа и изъятия записи.
        mgr.IndexSwapInterleaveHook = () =>
        {
            if (Interlocked.Exchange(ref firstSwap, 1) == 0)
            {
                arrived.Set();
                if (!proceed.Wait(TimeSpan.FromSeconds(10)))
                    throw new TimeoutException("Delete не дошёл до конца");
            }
        };

        TaskItem? concurrentUpdate = null;
        var a = Task.Run(() => { concurrentUpdate = mgr.Update("race-1", new UpdateTaskRequest(Description: "Update конкурентный с удалением")); });
        arrived.Wait(TimeSpan.FromSeconds(10)).Should().BeTrue("Update не дошёл до своего свопa индекса");
        mgr.Delete("race-1").Should().BeTrue();
        proceed.Set();
        await Task.WhenAny(a, Task.Delay(TimeSpan.FromSeconds(10)));
        a.IsCompleted.Should().BeTrue("Update не закончил свой своп");
        if (a.IsFaulted) throw a.Exception!;
        concurrentUpdate.Should().NotBeNull("Update застал запись до удаления — это и есть тестируемая гонка");

        // Конечное состояние: ни записи, ни ключа. Без проверки идентичности в SwapKey BuildNext
        // увидел бы отсутствие ключа (oldKey == null) и поставил его заново для уже удалённой
        // записи: постоянный id-призрак и вечное предупреждение ResolveIds на каждой выборке.
        mgr.GetById("race-1").Should().BeNull();
        mgr.CurrentIndexSnapshot.KeyById.ContainsKey("race-1").Should().BeFalse(
            "удалённая запись не может остаться в индексе ни при каком interleaving");
    }

    [Fact]
    public async Task Delete_ОкноМеждуСнятиямиЗакрыто_ЧужойСвопВНегоНеВходит()
    {
        var mgr = NewManager();
        mgr.Create(null, Owner, new CreateTaskRequest("удаляемая", Id: "win-1"));
        mgr.Create(null, Owner, new CreateTaskRequest("конкурентная", Id: "win-2"));

        using var delWindow = new ManualResetEventSlim();
        using var otherArrived = new ManualResetEventSlim();
        using var go = new ManualResetEventSlim();
        // Delete в окне: индекс уже чист, записей в словаре ещё нет.
        mgr.DeleteRemoveInterleaveHook = () =>
        {
            delWindow.Set();
            if (!go.Wait(TimeSpan.FromSeconds(10))) throw new TimeoutException("окно удаления не отпущено");
        };
        // Update чужой задачи стоит в предсвоповом промежутке — бьётся за вход в _indexLock
        // ровно в тот момент, когда в прежнем коде окно удаления было открыто любой мутации.
        mgr.IndexSwapInterleaveHook = () => otherArrived.Set();

        var del = Task.Run(() => mgr.Delete("win-1"));
        delWindow.Wait(TimeSpan.FromSeconds(10)).Should().BeTrue("Delete не дошёл до окна между снятиями");
        var upd = Task.Run(() => mgr.Update("win-2", new UpdateTaskRequest(Status: TaskItemStatus.InProgress)));
        otherArrived.Wait(TimeSpan.FromSeconds(10)).Should().BeTrue("Update не дошёл до своего свопa");

        // В окне чужой своп не завершён: окно закрыто _indexLock. В прежнем коде (окно открыто)
        // своп вошёл бы свободно и это сравнение дало бы true — публикация попала бы в окно
        // удаления (тот же приём, что secondWroteInWindow в HotCold-тестах).
        var enteredWindow = await Task.WhenAny(upd, Task.Delay(TimeSpan.FromSeconds(2))) == upd;
        enteredWindow.Should().BeFalse("своп чужого Update вошёл в окно удаления");

        go.Set();
        (await Task.WhenAny(del, Task.Delay(TimeSpan.FromSeconds(10)))).Should().Be(del, "Delete не закончился");
        await Task.WhenAny(upd, Task.Delay(TimeSpan.FromSeconds(10)));
        upd.IsCompleted.Should().BeTrue("Update не закончил свой своп");
        if (upd.IsFaulted) throw upd.Exception!;

        // Закрытие окна не отменяет чужую мутацию: она ждёт окна и делает своё.
        mgr.GetById("win-2").Should().NotBeNull();
        mgr.GetById("win-1").Should().BeNull();
        mgr.CurrentIndexSnapshot.KeyById.ContainsKey("win-1").Should().BeFalse();
        mgr.CurrentIndexSnapshot.KeyById.ContainsKey("win-2").Should().BeTrue(
            "своп, пропущенный через окно, публикуется после него");
    }

    // ─── X-1.7: холодная задача меняется только через путь с UpdatedAt ──────────

    [Fact]
    public void ColdБезДвиженияUpdatedAt_ПравкаНеДоезжаетДоДиска()
    {
        // Ограничение (оговорка в учёте cold, TaskManager): сигналом смены содержимого архива
        // служит UpdatedAt записи против момента последней записи cold. Методы, не двигающие
        // UpdatedAt (MarkReminderSent и т.п.), по своим фильтрам берут только не-Done — а те
        // всегда hot. Прямой вызов на cold-записи фиксирует потерю: правка живёт в памяти,
        // на диск не попадает.
        var legacy = new TaskItem
        {
            Id = "cold-1", OwnerId = Owner, Title = "архивная", Order = 1000,
            Status = TaskItemStatus.Done, CompletedAt = DateTime.UtcNow - TimeSpan.FromDays(30),
        };
        WriteTasksFile(legacy);
        var mgr = NewManager();
        mgr.Flush(); // разделение: запись уходит в cold

        mgr.MarkReminderSent("cold-1", new DateTime(2026, 11, 30, 0, 0, 0, DateTimeKind.Utc));
        mgr.Flush();

        ReadCold().Single(t => t.Id == "cold-1").ReminderSentAt.Should().BeNull(
            "правка cold-записи без движения UpdatedAt архив не переписывает");
        var afterLost = NewManager();
        afterLost.GetById("cold-1")!.ReminderSentAt.Should().BeNull(
            "и не переживает перезагрузку: в памяти правка есть, на её нет");

        // Контроль того же ограничения обратным путём: Update двигает UpdatedAt — доезжает
        // (явный Flush, как в ColdOnlyUpdate в HotCold-тестах: дефолтный дебаунс не пишет сам).
        mgr.Update("cold-1", new UpdateTaskRequest(Description: "доехало через Update"));
        mgr.Flush();
        ReadCold().Single(t => t.Id == "cold-1").Description.Should().Be("доехало через Update");
    }

    private sealed class CapturingLog : ILogger<TaskManager>
    {
        public List<string> Messages { get; } = [];
        public IDisposable? BeginScope<TState>(TState state) where TState : notnull => null;
        public bool IsEnabled(LogLevel logLevel) => true;
        public void Log<TState>(LogLevel logLevel, EventId eventId, TState message, Exception? exception,
            Func<TState, Exception?, string> formatter)
        {
            lock (Messages) Messages.Add(formatter(message, exception));
        }
    }
}
