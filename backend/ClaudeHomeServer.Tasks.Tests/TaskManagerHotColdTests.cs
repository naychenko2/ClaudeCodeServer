using System.Reflection;
using System.Text.Json;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services.Tasks;
using ClaudeHomeServer.Services.Tasks.Projector;
using Microsoft.Extensions.Configuration;

namespace ClaudeHomeServer.Tests.Services;

/// <summary>
/// Hot/cold-разделение стора задач (T1): tasks.json = активные + Done младше 14 дней,
/// tasks-cold.json = остальные Done; оба грузятся в один корпус. Тесты смотрят на реальные
/// файлы во временном каталоге: разделение — свойство диска, а не внутренних структур.
/// Границы фаз записи ловятся fault-инъекцией (TaskManager.WriteFaultForTest).
/// </summary>
public class TaskManagerHotColdTests : IDisposable
{
    private readonly string _dir;
    private readonly List<TaskManager> _created = [];

    public TaskManagerHotColdTests()
    {
        _dir = Path.Combine(Path.GetTempPath(), "tasks_hotcold_" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(_dir);
    }

    public void Dispose()
    {
        foreach (var m in _created) m.Dispose();
        if (Directory.Exists(_dir)) Directory.Delete(_dir, recursive: true);
    }

    private static readonly JsonSerializerOptions Web = new(JsonSerializerDefaults.Web);

    private string HotPath => Path.Combine(_dir, "tasks.json");
    private string ColdPath => Path.Combine(_dir, "tasks-cold.json");

    // debounceMs: null — дефолт продукта, 0 — синхронная запись, N — окно дебаунса.
    private TaskManager NewManager(int? debounceMs = 0)
    {
        var settings = new Dictionary<string, string?> { ["DataPath"] = Path.Combine(_dir, "projects.json") };
        if (debounceMs is not null) settings["Tasks:SaveDebounceMs"] = debounceMs.Value.ToString();
        var manager = new TaskManager(new ConfigurationBuilder().AddInMemoryCollection(settings).Build());
        _created.Add(manager);
        return manager;
    }

    // Окно берём из стора, как окно дебаунса в TaskStoreWriteTests: тест выражает
    // «границу окна», а не зашитое в него число дней.
    private static TimeSpan HotWindowOf(TaskManager m) =>
        (TimeSpan)(typeof(TaskManager).GetField("_hotWindow", BindingFlags.NonPublic | BindingFlags.Instance)
            ?.GetValue(m) ?? throw new InvalidOperationException("_hotWindow не найден"));

    private void WriteHotFile(params TaskItem[] items) => File.WriteAllText(HotPath, JsonSerializer.Serialize(items, Web));
    private void WriteColdFile(params TaskItem[] items) => File.WriteAllText(ColdPath, JsonSerializer.Serialize(items, Web));

    private List<TaskItem> ReadHot() => ReadFile(HotPath);
    private List<TaskItem> ReadCold() => ReadFile(ColdPath);

    private static List<TaskItem> ReadFile(string path) =>
        File.Exists(path)
            ? JsonSerializer.Deserialize<List<TaskItem>>(File.ReadAllText(path), Web)!
            : [];

    // Легаси-запись: активная + Done у границы окна + Done старше окна + Done без CompletedAt.
    // Граница half-open: ровно окно и старше — cold; на час младше — hot.
    private static (TaskItem Active, TaskItem RecentDone, TaskItem ExactBoundary, TaskItem OldDone, TaskItem NullCompleted)
        LegacyCorpus(TimeSpan window)
    {
        var now = DateTime.UtcNow;
        return (
            new TaskItem { Id = "active", OwnerId = "u", Title="активная", Order = 1000 },
            new TaskItem
            {
                Id = "recent", OwnerId = "u", Title = "недавно закрытая", Order = 2000,
                Status = TaskItemStatus.Done, CompletedAt = now - window + TimeSpan.FromHours(1),
            },
            new TaskItem
            {
                Id = "boundary", OwnerId = "u", Title = "ровно окно", Order = 3000,
                Status = TaskItemStatus.Done, CompletedAt = now - window,
            },
            new TaskItem
            {
                Id = "old", OwnerId = "u", Title = "старая закрытая", Order = 4000,
                Status = TaskItemStatus.Done, CompletedAt = now - window - TimeSpan.FromDays(1),
            },
            new TaskItem
            {
                Id = "null-completed", OwnerId = "u", Title = "закрытая до появления CompletedAt", Order = 5000,
                Status = TaskItemStatus.Done, CompletedAt = null,
            }
        );
    }

    // Развести легаси-стор в hot/cold и вернуть менеджер уже разделённого дерева.
    // debounceMs: 60_000 — когда тесту нужен менеджер, который НЕ пишет сам между
    // операциями (дебаунс взведён, но не истекает): запись вызывает только явный Flush
    // или синхронная правка при 0.
    private TaskManager SplitLegacy(out LegacyParts parts, int? debounceMs = 0)
    {
        var sut = NewManager(debounceMs);
        var window = HotWindowOf(sut);
        var (active, recent, boundary, old, nullCompleted) = LegacyCorpus(window);
        sut.Dispose();

        WriteHotFile(active, recent, boundary, old, nullCompleted);
        var manager = NewManager(debounceMs);
        manager.Flush();
        parts = new LegacyParts(active.Id, recent.Id, boundary.Id, old.Id, nullCompleted.Id);
        return manager;
    }

    public readonly record struct LegacyParts(string Active, string Recent, string Boundary, string Old, string NullCompleted);

    // Мутация (c2): пропустить фазу 1 (страховочный cold) в Flush — этот тест краснеет:
    // recent выходит из окна и его ещё нет в архиве, а фаза 2 уже перезаписала hot без
    // него; фаза 3 не дописала бы cold (сбой) — id потерялся бы с диска.
    [Fact]
    public void FaultAtPhase3_KeepsUnionAndReconciles()
    {
        var manager = SplitLegacy(out var p, debounceMs: 60_000);
        var window = HotWindowOf(manager);

        // Два перехода в одном flush: cold-задача переоткрывается (её копию фаза 3 обязана
        // снять с архива — иначе фазы 1 и 3 нечем различить), а свежая Done выходит за окно
        // возраста (прямая правка — setup, не путь API). Триггер при дебаунсе 60 с сам
        // не пишет: фазы вызывает только явный flush ниже.
        manager.Update(p.Old, new UpdateTaskRequest(Status: TaskItemStatus.Todo));
        manager.GetById(p.Recent)!.CompletedAt = DateTime.UtcNow - window - TimeSpan.FromDays(1);
        var trigger = manager.Create(null, "u", new CreateTaskRequest("триггер"));
        manager.WriteFaultForTest = (phase, _) =>
        {
            if (phase == TaskManager.StorePhase.ColdFinal) throw new IOException("fault-инъекция: фаза 3");
        };
        var act = () => manager.Flush();

        act.Should().Throw<IOException>();

        // Что осталось на диске: hot после фазы 2, страховочный cold с уехавшим из окна —
        // union полон; переоткрытая лежит в двух файлах — это разрешённый безопасный дубль.
        var hotIds = ReadHot().Select(t => t.Id);
        var coldIds = ReadCold().Select(t => t.Id);
        hotIds.Should().Contain(p.Old, "фаза 2 отработала до сбоя");
        hotIds.Should().NotContain(p.Recent);
        coldIds.Should().Contain(p.Recent, "страховочный cold записан до hot — уехавший из окна не потерян");
        hotIds.Concat(coldIds).Distinct().Should().Contain(
            new[] { p.Active, p.Recent, p.Boundary, p.Old, p.NullCompleted },
            "union по id не теряет ранее durable-записи");

        // Сбой фазы оставил dirty: следующий flush приводит архив к истинному составу —
        // переоткрытая остаётся только в hot, уехавшая из окна — в cold.
        manager.WriteFaultForTest = null;
        manager.Flush();

        ReadHot().Select(t => t.Id).Should().BeEquivalentTo([p.Active, p.Old, trigger.Id]);
        ReadCold().Select(t => t.Id).Should().BeEquivalentTo([p.Boundary, p.NullCompleted, p.Recent]);
    }

    // Мутация (c2): снять hot-wins при загрузке (в Load брать cold-копию поверх горячей) —
    // Load_DuplicateId_HotWins краснеет: id вернулся в словарь старым Done-снимком.
    [Fact]
    public void Load_DuplicateId_HotWins()
    {
        var old = new TaskItem
        {
            Id = "dup", OwnerId = "u", Title = "архивная", Order = 1000,
            Status = TaskItemStatus.Done, CompletedAt = DateTime.UtcNow - TimeSpan.FromDays(20),
        };
        var reopened = new TaskItem { Id = "dup", OwnerId = "u", Title = "переоткрытая", Order = 1000 };

        WriteHotFile(reopened);
        WriteColdFile(old);

        var manager = NewManager();

        // hot-wins: истинна горячая запись; cold-копия в словарь не берётся.
        manager.GetById("dup")!.Status.Should().Be(TaskItemStatus.Todo);
        manager.GetById("dup")!.Title.Should().Be("переоткрытая");

        // Reconcile до новых мутаций: первый же flush снимает id из cold-файла,
        // его hot-состояние не успело никуда уехать.
        manager.Create(null, "u", new CreateTaskRequest("триггер"));
        manager.Flush();

        ReadCold().Select(t => t.Id).Should().NotContain("dup");
        ReadHot().Select(t => t.Id).Should().Contain("dup");
    }

    // Сбой на фазе 2 (hot): страховочный cold уже записан, старый hot цел — на диске
    // прежнее состояние с безопасным дублем; повторный flush дописывает всё.
    [Fact]
    public void FaultAtPhase2_KeepsPreviousState()
    {
        var sut = NewManager();
        var window = HotWindowOf(sut);
        var (active, recent, boundary, old, nullCompleted) = LegacyCorpus(window);
        sut.Dispose();
        WriteHotFile(active, recent, boundary, old, nullCompleted);

        // Дебаунс 60 с: загрузка легаси-файла пометила стор грязным, но сама не пишет —
        // фазы с fault вызывает только явный Flush ниже.
        var manager = NewManager(debounceMs: 60_000);
        manager.WriteFaultForTest = (phase, _) =>
        {
            if (phase == TaskManager.StorePhase.Hot) throw new IOException("fault-инъекция: фаза 2");
        };
        var act = () => manager.Flush();

        act.Should().Throw<IOException>();

        // Сбой фазы оставил dirty: повторный flush без fault дописывает всё.
        manager.WriteFaultForTest = null;
        manager.Flush();

        ReadHot().Select(t => t.Id).Should().BeEquivalentTo([active.Id, recent.Id]);
        ReadCold().Select(t => t.Id).Should().BeEquivalentTo([boundary.Id, old.Id, nullCompleted.Id]);
    }

    // ─── c3: жизненные переходы через обе части ────────────────────────────────

    [Fact]
    public void ColdOnlyUpdate_ПишетсяВCold_HotНеТрогается()
    {
        var manager = SplitLegacy(out var p);

        manager.Update(p.Old, new UpdateTaskRequest(ResultMarkdown: "дописан итог старой задачи"));
        manager.Flush();

        var cold = ReadCold();
        cold.Should().ContainSingle(t => t.Id == p.Old).Which
            .ResultMarkdown.Should().Be("дописан итог старой задачи");
        // Правка cold-задачи не переносит её в hot и не трогает остальные части.
        ReadHot().Select(t => t.Id).Should().BeEquivalentTo([p.Active, p.Recent]);
        ReadCold().Select(t => t.Id).Should().BeEquivalentTo([p.Boundary, p.Old, p.NullCompleted]);

        var reloaded = NewManager();
        reloaded.GetById(p.Old)!.ResultMarkdown.Should().Be("дописан итог старой задачи",
            "правка архивной задачи переживает перезагрузку");
    }

    [Fact]
    public void DeleteFromHotAndCold_ПослеFlushНетНиВОдномФайле()
    {
        var manager = SplitLegacy(out var p);

        manager.Delete(p.Active);
        manager.Delete(p.Old);

        ReadHot().Select(t => t.Id).Should().NotContain(p.Active);
        ReadCold().Select(t => t.Id).Should().NotContain(p.Old);

        // И после перезагрузки не воскресает: удалённый id не остался в страховочном cold.
        var reloaded = NewManager();
        reloaded.GetById(p.Active).Should().BeNull();
        reloaded.GetById(p.Old).Should().BeNull();
    }

    [Fact]
    public void Reopen_СбрасываетCompletedAtИУходитИзCold()
    {
        var manager = SplitLegacy(out var p);

        var reopened = manager.Update(p.Old, new UpdateTaskRequest(Status: TaskItemStatus.Todo))!;

        reopened.CompletedAt.Should().BeNull("переоткрытие сбрасывает отметку завершения");
        manager.Flush();

        ReadHot().Select(t => t.Id).Should().Contain(p.Old);
        ReadCold().Select(t => t.Id).Should().NotContain(p.Old);

        var reloaded = NewManager();
        reloaded.GetById(p.Old)!.Status.Should().Be(TaskItemStatus.Todo,
            "переоткрытая задача не воскресает из cold старым Done");
    }

    [Fact]
    public void ReClose_ВозвращаетсяВHot_СтараяКопияСнимаетсяИзCold()
    {
        var manager = SplitLegacy(out var p);

        // Переоткрыли и закрыли снова: CompletedAt — сейчас, задача свежая, она в hot.
        manager.Update(p.Old, new UpdateTaskRequest(Status: TaskItemStatus.Todo));
        manager.Update(p.Old, new UpdateTaskRequest(Status: TaskItemStatus.Done));
        manager.Flush();

        ReadHot().Should().ContainSingle(t => t.Id == p.Old).Which
            .CompletedAt.Should().NotBeNull("повторное закрытие фиксирует CompletedAt");
        ReadCold().Select(t => t.Id).Should().NotContain(p.Old);
    }

    // Закрыть задачу «задним числом»: публичный путь ставит CompletedAt = сейчас,
    // возраст задаём прямой правкой записи стора — этоsetup, не поведение API.
    private TaskItem CloseBackdated(TaskManager manager, TaskItem task, TimeSpan age)
    {
        manager.GetById(task.Id)!.CompletedAt = DateTime.UtcNow - age;
        // Правка, дотягивающая изменение до диска (сам сдвиг CompletedAt стора не маркирует).
        manager.Create(null, "u", new CreateTaskRequest("триггер записи"));
        manager.Flush();
        return task;
    }

    [Fact]
    public void DeleteByProject_СнимаетОбеЧасти()
    {
        var manager = SplitLegacy(out var p);
        var window = HotWindowOf(manager);
        var hotTask = manager.Create("proj-del", "u", new CreateTaskRequest("активная проекта"));
        var coldTask = CloseBackdated(manager,
            manager.Create("proj-del", "u", new CreateTaskRequest("закрытая проекта", Status: TaskItemStatus.Done)),
            window + TimeSpan.FromDays(2));

        ReadCold().Select(t => t.Id).Should().Contain(coldTask.Id);

        manager.DeleteByProject("proj-del");

        ReadHot().Select(t => t.Id).Should().NotContain(hotTask.Id);
        ReadCold().Select(t => t.Id).Should().NotContain(coldTask.Id);

        var reloaded = NewManager();
        reloaded.GetById(hotTask.Id).Should().BeNull();
        reloaded.GetById(coldTask.Id).Should().BeNull();
    }

    // ─── c4: конкурентность и сохранение dirty при сбое фазы ────────────────────

    // Гонка удаления и flush под _saveLock: Delete не просачивается в середину фаз —
    // он ждёт конца записи, его _deletedIds доживает до следующего flush, и удалённый
    // id уходит с обоих файлов. Сам по себе этот тест мутацию «снять lock (_saveLock)»
    // НЕ краснит: следующий flush дописывает живой cold и без учёта удаления
    // (проверено на копии дерева — 13 из 13 зелёные). Свойство порядка фаз, которое
    // мутация краснит, мерит FaultAtPhase3_KeepsUnionAndReconciles.
    [Fact]
    public async Task ConcurrentDeleteAndFlush_IdНеТеряется()
    {
        var manager = SplitLegacy(out var p, debounceMs: 60_000);

        var inPhase = new ManualResetEventSlim();
        var release = new ManualResetEventSlim();
        manager.WriteFaultForTest = (phase, _) =>
        {
            if (phase != TaskManager.StorePhase.ColdFinal) return;
            inPhase.Set();
            if (!release.Wait(TimeSpan.FromSeconds(5))) throw new TimeoutException("окно фазы не отпущено");
        };

        // Правка cold-задачи — чтобы фаза 3 действительно работала (изменилось содержимое);
        // при дебаунсе 60 с сама она не пишет.
        manager.Update(p.Old, new UpdateTaskRequest(Title: "old, поправленная в окне гонки"));
        var flushTask = Task.Run(() => manager.Flush());
        inPhase.Wait(TimeSpan.FromSeconds(5)).Should().BeTrue("flush дошёл до финальной фазы");

        // Удаление в окне фазы: под _saveLock оно сериализуется с записью — либо ждёт её
        // конца, либо проходит до начала фаз; итог один и тот же.
        var deleteTask = Task.Run(() => manager.Delete(p.Old));
        release.Set();
        await Task.WhenAll(flushTask, deleteTask);

        // Итог гонки: удалённый id отсутствует в обоих файлах после следующего flush
        // (его страховой дубль из фазы 3 снимается, _deletedIds дожил до этого flush).
        manager.WriteFaultForTest = null;
        manager.Flush();

        ReadHot().Select(t => t.Id).Should().NotContain(p.Old);
        ReadCold().Select(t => t.Id).Should().NotContain(p.Old);

        var reloaded = NewManager();
        reloaded.GetById(p.Old).Should().BeNull();
    }

    // Гонка двух flush с правкой между ними: последним на диск обязан лечь НОВЫЙ снимок,
    // старое состояние не должно вернуться на место нового. Мутацией «снять lock (_saveLock)
    // в Flush» этот тест НЕ краснеет (замерено на копии дерева: 14 из 14 зелёные) — «снимок»
    // флэша держит ссылки на живые записи, поэтому последний писавший сериализует уже
    // новое состояние, а расхождение учёта дописывают проверки множества в фазах 1 и 3.
    // Свойство фаз, которое мутация краснит, мерит FaultAtPhase3_KeepsUnionAndReconciles
    // (отсутствующая фаза 1).
    [Fact]
    public async Task ДваФлэшаСПравкойМеждуНими_НовоеСостояниеНеТеряется()
    {
        var manager = SplitLegacy(out var p, debounceMs: 60_000);

        var inPhase = new ManualResetEventSlim();
        var go = new ManualResetEventSlim();
        var hotWrites = 0;
        manager.WriteFaultForTest = (phase, _) =>
        {
            if (phase != TaskManager.StorePhase.Hot) return;
            // Окно держим только на первом флэше: второй (под мутацией) проходит сквозь
            // фазу и дописывает своё состояние.
            if (Interlocked.Increment(ref hotWrites) > 1) return;
            inPhase.Set();
            if (!go.Wait(TimeSpan.FromSeconds(10))) throw new TimeoutException("окно фазы не отпущено");
        };

        // Dirty без смены заголовка: снимок первого флэша остаётся прежним по содержимому.
        manager.Update(p.Active, new UpdateTaskRequest(Description: "снимок первого флэша"));
        var first = Task.Run(() => manager.Flush());
        inPhase.Wait(TimeSpan.FromSeconds(10)).Should().BeTrue("первый флэш дошёл до записи hot");

        manager.Update(p.Active, new UpdateTaskRequest(Title: "новая в окне записи"));

        var second = Task.Run(() => manager.Flush());
        // Под мутацией второй флэш не ждёт первого и дописывается в этом окне; под _saveLock
        // он стоит на локе и за это время не заканчивается — на результат правки это не влияет.
        var secondWroteInWindow = await Task.WhenAny(second, Task.Delay(TimeSpan.FromSeconds(2))) == second;

        go.Set();
        var both = Task.WhenAll(first, second);
        (await Task.WhenAny(both, Task.Delay(TimeSpan.FromSeconds(20)))).Should().Be(both,
            "оба флэша должны завершиться");

        ReadHot().Single(t => t.Id == p.Active).Title.Should()
            .Be("новая в окне записи",
                $"последним на диск должен лечь новый снимок (второй флэш дописался в окне: {secondWroteInWindow})");

        var reloaded = NewManager();
        reloaded.GetById(p.Active)!.Title.Should().Be("новая в окне записи");
    }

    // Оговорка X-1.6 (хвост ревью): «снимок» флэша держит ссылки на живые записи, а мутаторы
    // живут вне _saveLock — в файл может попасть полупомутанная запись (Status=Done без
    // CompletedAt — между двумя присваиваниями тела MutateKey). Это принятая граница, а не
    // дефект: такая запись при загрузке считается старшей cold, а завершённая мутация сама
    // поднимает dirty — следующий флэш дописывает целое состояние, и перезагрузка даёт целое.
    [Fact]
    public async Task ПолупомутаннаяЗапись_ДоезжаетЦелойДоДиска()
    {
        var manager = SplitLegacy(out var p, debounceMs: 60_000);

        var inPhase = new ManualResetEventSlim();
        var go = new ManualResetEventSlim();
        manager.WriteFaultForTest = (phase, _) =>
        {
            if (phase != TaskManager.StorePhase.Hot) return;
            inPhase.Set();
            if (!go.Wait(TimeSpan.FromSeconds(10))) throw new TimeoutException("окно фазы не отпущено");
        };

        manager.Create(null, "u", new CreateTaskRequest("триггер флэша")); // поднимает dirty, при дебаунсе сама не пишет
        var first = Task.Run(() => manager.Flush());
        inPhase.Wait(TimeSpan.FromSeconds(10)).Should().BeTrue("флэш не дошёл до записи hot");

        // Окно записи hot: момент между двумя присваиваниями мутации — сериализация живого
        // объекта видит полусостояние.
        manager.GetById(p.Active)!.Status = TaskItemStatus.Done;

        go.Set();
        (await Task.WhenAny(first, Task.Delay(TimeSpan.FromSeconds(10)))).Should().Be(first, "флэш не завершился");

        var torn = ReadHot().Single(t => t.Id == p.Active);
        torn.Status.Should().Be(TaskItemStatus.Done, "окно мутации: статус уже дописан до сериализации");
        torn.CompletedAt.Should().BeNull("снимок держит живую ссылку: CompletedAt ещё нет — на диске полупомутанная запись");

        // Вторая половина мутации и её маркер (тот же порядок, что у ScheduleSave после
        // завершённой правки): следующий флэш дописывает целое.
        manager.GetById(p.Active)!.CompletedAt = DateTime.UtcNow;
        manager.Create(null, "u", new CreateTaskRequest("маркер целого состояния"));
        manager.Flush();

        var whole = ReadHot().Single(t => t.Id == p.Active);
        whole.Status.Should().Be(TaskItemStatus.Done);
        whole.CompletedAt.Should().NotBeNull("самоисправление: целый снимок дописан следующим флэшем");

        var reloaded = NewManager();
        var live = reloaded.GetById(p.Active)!;
        live.Status.Should().Be(TaskItemStatus.Done);
        live.CompletedAt.Should().NotBeNull("перезагрузка даёт целую запись, не полурваную");
    }

    [Fact]
    public void СбойФазы_ОставляетDirtyДляПовтора()
    {
        var manager = SplitLegacy(out var p);

        var attempts = 0;
        manager.WriteFaultForTest = (phase, _) =>
        {
            if (phase == TaskManager.StorePhase.ColdFinal && attempts++ == 0) throw new IOException("первая попытка падает");
        };
        var act = () => manager.Update(p.Old, new UpdateTaskRequest(Title: "новая title"));
        act.Should().Throw<IOException>();

        // Dirty сохранён: повторный flush (без fault) дописывает то же состояние.
        manager.WriteFaultForTest = null;
        manager.Flush();

        ReadCold().Should().ContainSingle(t => t.Id == p.Old).Which.Title.Should().Be("новая title");
    }

    // Регресс-тест инварианта (доработка T1, ревью 60f9be01): правка, пришедшая после
    // снятия снимка флэша, не теряется — она обязана дойти до диска следующим флэшем.
    // На старом порядке (_dirty гасился в конце флэша) красный: последний Flush early-return
    // по чистому флагу, и новый title не лёг на диск даже после перезагрузки.
    [Fact]
    public async Task ПравкаВОкнеЗаписи_НеТеряется()
    {
        var manager = SplitLegacy(out var p, debounceMs: 60_000);

        // Триггер фазы 3 в замеряемом флэше: содержимое cold изменено (при дебаунсе 60 с
        // сама правка не пишет).
        manager.Update(p.Old, new UpdateTaskRequest(Title: "cold, поправленная до окна"));

        var inPhase = new ManualResetEventSlim();
        var release = new ManualResetEventSlim();
        manager.WriteFaultForTest = (phase, _) =>
        {
            if (phase != TaskManager.StorePhase.ColdFinal) return;
            inPhase.Set();
            if (!release.Wait(TimeSpan.FromSeconds(5))) throw new TimeoutException("окно фазы не отпущено");
        };

        var flushTask = Task.Run(() => manager.Flush());
        inPhase.Wait(TimeSpan.FromSeconds(5)).Should().BeTrue("флэш дошёл до финальной фазы");

        // Правка горячей задачи в окне записи: снимок hot уже записан фазой 2 (старый
        // title на диске), флэш ещё не закончен.
        manager.Update(p.Active, new UpdateTaskRequest(Title: "горячая, поправленная в окне"));
        release.Set();
        await flushTask;

        // Первый флэш записал снятый до правки снимок — это норма: правка пришла после снимка.
        ReadHot().Should().ContainSingle(t => t.Id == p.Active).Which
            .Title.Should().Be("активная", "первый флэш записал снимок до правки");

        // Инвариант: флаг правки дожил до конца флэша — следующий флэш доносит её до диска.
        manager.WriteFaultForTest = null;
        manager.Flush();

        ReadHot().Should().ContainSingle(t => t.Id == p.Active).Which
            .Title.Should().Be("горячая, поправленная в окне",
                "правка в окне записи доезжает до диска следующим флэшем");

        var reloaded = NewManager();
        reloaded.GetById(p.Active)!.Title.Should().Be("горячая, поправленная в окне",
            "правка в окне записи переживает перезагрузку");
    }

    // ─── c1: легаси-миграция первым flush ──────────────────────────────────────

    [Fact]
    public void Legacy_MigratesOnFirstFlush()
    {
        var sut = NewManager(debounceMs: 60_000);
        var window = HotWindowOf(sut);
        var (active, recent, boundary, old, nullCompleted) = LegacyCorpus(window);
        sut.Dispose();

        WriteHotFile(active, recent, boundary, old, nullCompleted);

        // Старый tasks.json без cold читается полностью — до всякой записи.
        var manager = NewManager(debounceMs: 60_000);
        manager.GetAll().Select(t => t.Id)
            .Should().BeEquivalentTo([active.Id, recent.Id, boundary.Id, old.Id, nullCompleted.Id]);
        File.Exists(ColdPath).Should().BeFalse("до первого сброса cold нет");

        manager.Flush();

        var hot = ReadHot().Select(t => t.Id);
        hot.Should().BeEquivalentTo([active.Id, recent.Id],
            "активные и Done младше окна — в hot; ровно окно — уже cold");
        var cold = ReadCold().Select(t => t.Id);
        cold.Should().BeEquivalentTo([boundary.Id, old.Id, nullCompleted.Id]);

        // После разделения корпус тот же: перезагрузка даёт все пять.
        var reloaded = NewManager();
        reloaded.GetAll().Select(t => t.Id)
            .Should().BeEquivalentTo([active.Id, recent.Id, boundary.Id, old.Id, nullCompleted.Id]);
    }

    // ─── c5: тот же корпус, что до разделения ──────────────────────────────────

    [Fact]
    public void РазделённыйКорпус_ТотЖеЧтоЛинейныйЭталон()
    {
        var manager = SplitLegacy(out var p);

        // Линейный эталон — то, что было в исходном tasks.json до разделения.
        var expected = new[] { p.Active, p.Recent, p.Boundary, p.Old, p.NullCompleted };

        // Полный список и точечное чтение.
        manager.GetAll().Select(t => t.Id).Should().BeEquivalentTo(expected);
        manager.GetByOwner("u").Select(t => t.Id).Should().BeEquivalentTo(expected);
        foreach (var id in expected) manager.GetById(id).Should().NotBeNull();

        // Фильтры статуса.
        manager.GetAll().Count(t => t.Status == TaskItemStatus.Done).Should().Be(4);
        manager.GetAll().Count(t => t.Status != TaskItemStatus.Done).Should().Be(1);

        // Окно по срокам (from/to) — предикат тот же, что у REST (TasksController.GetAll:519):
        // границы включительно, задачи без срока не попадают. Проверяется главное для
        // разделения: cold-задача со сроком — в том же окне, что горячая, и лежит в cold-файле.
        var from = DateTime.UtcNow.ToString("yyyy-MM-dd");
        var to = DateTime.UtcNow.AddDays(1).ToString("yyyy-MM-dd");
        var hotDated = manager.Create(null, "u", new CreateTaskRequest("горячая со сроком"));
        manager.GetById(hotDated.Id)!.DueDate = from;
        var coldDated = manager.Create(null, "u", new CreateTaskRequest("холодная со сроком", Status: TaskItemStatus.Done));
        manager.GetById(coldDated.Id)!.DueDate = from;
        // Возраст cold-задачи — setup (прямая правка), не путь API; триггером уезжает в архив.
        manager.GetById(coldDated.Id)!.CompletedAt = DateTime.UtcNow - HotWindowOf(manager) - TimeSpan.FromDays(2);
        manager.Create(null, "u", new CreateTaskRequest("без срока"));

        var byWindow = manager.GetByOwner("u").Where(t =>
            t.DueDate is not null &&
            string.CompareOrdinal(t.DueDate, from) >= 0 &&
            string.CompareOrdinal(t.DueDate, to) <= 0).ToList();
        byWindow.Select(t => t.Id).Should().Contain(new[] { hotDated.Id, coldDated.Id },
            "холодная задача со сроком — в том же окне, что горячая: архив не ограничивает корпус");
        ReadCold().Should().ContainSingle(t => t.Id == coldDated.Id).Which
            .DueDate.Should().Be(from, "срок cold-задачи доехал до архива");

        var searchable = manager.Update(p.Old, new UpdateTaskRequest(Title: "старая закрытая с маркер зет"));
        searchable.Should().NotBeNull();
        manager.Flush();
        manager.GetByOwner("u").Where(t => (t.Title ?? "").Contains("маркер зет", StringComparison.OrdinalIgnoreCase))
            .Select(t => t.Id).Should().BeEquivalentTo([p.Old]);

        // Фича: эпик в hot, шаг старше окна в cold — проекция фичи видит оба.
        var epic = manager.Create("proj-f", "u", new CreateTaskRequest("эпик", Role: TaskRoles.Feature));
        var step = manager.Create("proj-f", "u",
            new CreateTaskRequest("шаг", Role: TaskRoles.Step, FeatureId: epic.Id));
        manager.GetById(step.Id)!.CompletedAt = DateTime.UtcNow - HotWindowOf(manager) - TimeSpan.FromDays(3);
        manager.Update(step.Id, new UpdateTaskRequest(Status: TaskItemStatus.Done));
        manager.Flush();

        // Build принимает эпик и его дочерние — состав выборки как у проекций REST.
        var run = FeatureProjector.Build(manager.GetById(epic.Id)!,
            manager.GetAll().Where(t => t.Id == epic.Id || t.FeatureId == epic.Id), DateTime.UtcNow);
        run.Steps.Should().ContainSingle(s => s.Id == step.Id);
    }
}
