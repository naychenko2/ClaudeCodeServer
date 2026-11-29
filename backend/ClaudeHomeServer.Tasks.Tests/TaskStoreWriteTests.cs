using System.Diagnostics;
using System.Reflection;
using System.Text.Json;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services.Tasks;

namespace ClaudeHomeServer.Tests.Services;

/// <summary>
/// Запись стора задач: формат файла (компактный, без \uXXXX) и дебаунс записи.
/// Оба свойства про диск, поэтому проверяются по реальному файлу во временном каталоге.
/// </summary>
public class TaskStoreWriteTests : IDisposable
{
    private readonly string _dir;
    private readonly List<TaskManager> _created = [];

    public TaskStoreWriteTests()
    {
        _dir = Path.Combine(Path.GetTempPath(), "tasks_store_" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(_dir);
    }

    public void Dispose()
    {
        foreach (var m in _created) m.Dispose();
        if (Directory.Exists(_dir)) Directory.Delete(_dir, recursive: true);
    }

    private static readonly JsonSerializerOptions Web = new(JsonSerializerDefaults.Web);

    private string StorePath => Path.Combine(_dir, "tasks.json");

    // debounceMs: null — дефолт продукта, 0 — синхронная запись, N — окно дебаунса
    private TaskManager NewManager(int? debounceMs = 0)
    {
        var settings = new Dictionary<string, string?>
        {
            ["DataPath"] = Path.Combine(_dir, "projects.json"),
        };
        if (debounceMs is not null) settings["Tasks:SaveDebounceMs"] = debounceMs.Value.ToString();
        var manager = new TaskManager(new ConfigurationBuilder().AddInMemoryCollection(settings).Build());
        _created.Add(manager);
        return manager;
    }

    // ─── Голос фичи (B3): совместимость формата ──────────────────────────────

    // Мутация (c1): сделать Note обязательным/переименовать — старый JSON не читается, тест краснеет.
    [Fact]
    public void Note_СтарыйJsonБезNote_Читается()
    {
        var back = JsonSerializer.Deserialize<TaskItem>("{\"title\":\"старая\"}", Web)!;

        back.Title.Should().Be("старая");
        back.Note.Should().BeNull();
    }

    [Fact]
    public void Note_КруговаяСериализация_ДаетТотЖеОбъект()
    {
        var note = new FeatureNote("голос", new DateTime(2026, 10, 25, 12, 0, 0, DateTimeKind.Utc),
            "sess", false, "review", "running");
        var item = new TaskItem { Title = "эпик", Role = TaskRoles.Feature, Note = note };

        var back = JsonSerializer.Deserialize<TaskItem>(JsonSerializer.Serialize(item, Web), Web)!;

        back.Note.Should().Be(note);
    }

    // Оценка оркестратора в голосе: круговая сериализация; запись старого формата (без estimate) читается
    // с Estimate = null — стор и бэкап не мигрируем.
    [Fact]
    public void Note_ОценкаКруговаяСериализацияИСтарыйФорматБезОценки()
    {
        var at = new DateTime(2026, 10, 25, 12, 0, 0, DateTimeKind.Utc);
        var estimate = new FeatureEstimate(["ревью", "финал"], 90, "дольше всех — фронт");
        var item = new TaskItem
        {
            Title = "эпик", Role = TaskRoles.Feature, InitialEtaMinutes = 240,
            Note = new FeatureNote("голос", at, "sess", false, "review", "running", estimate),
        };

        var back = JsonSerializer.Deserialize<TaskItem>(JsonSerializer.Serialize(item, Web), Web)!;

        back.Note!.Estimate.Should().BeEquivalentTo(estimate);
        back.InitialEtaMinutes.Should().Be(240);

        const string old = """{"title":"эпик","role":"feature","note":{"text":"голос","at":"2026-10-25T12:00:00Z","bySessionId":"s","byUser":false,"stageAtWrite":"review","stateAtWrite":"running"}}""";
        var legacy = JsonSerializer.Deserialize<TaskItem>(old, Web)!;
        legacy.Note!.Text.Should().Be("голос");
        legacy.Note.Estimate.Should().BeNull();
        legacy.InitialEtaMinutes.Should().BeNull();

        // Запись с оценкой старого формата (done/total/…): читается без исключения, срок сохраняется.
        const string oldEstimate = """{"title":"эпик","role":"feature","note":{"text":"голос","at":"2026-10-25T12:00:00Z","bySessionId":"s","byUser":false,"stageAtWrite":"review","stateAtWrite":"running","estimate":{"done":4,"total":9,"inProgress":3,"percent":60,"remaining":["финал"],"etaMinutes":160,"why":null}}}""";
        var withOld = JsonSerializer.Deserialize<TaskItem>(oldEstimate, Web)!;
        withOld.Note!.Estimate!.EtaMinutes.Should().Be(160);
        withOld.Note.Estimate.Remaining.Should().Equal("финал");
    }

    // Голос переживает перезагрузку стора с диска.
    [Fact]
    public void Note_ПереживаетПерезагрузкуСтора()
    {
        var sut = NewManager();
        var epic = sut.Create("proj-1", "user-1", new CreateTaskRequest("эпик", Role: TaskRoles.Feature));
        sut.SetFeatureNote(epic.Id, "жив", "sess", false, "prod", "running");

        var reloaded = NewManager();

        reloaded.GetById(epic.Id)!.Note!.Text.Should().Be("жив");
    }

    // FS-PB1: база плана (BaselineSteps) — аддитивное nullable-поле: круговая сериализация,
    // перезагрузка стора, старый tasks.json без поля читается с null (ничего не мигрируем).
    // Мутация (c3): переименовать/убрать поле — старый JSON читается, а Should на 12 падает.
    [Fact]
    public void BaselineSteps_КруговаяСериализацияИПерезагрузкаСтара_СтарыйJsonБезПоляКакNull()
    {
        var item = new TaskItem { Title = "эпик", Role = TaskRoles.Feature, BaselineSteps = 12 };

        var back = JsonSerializer.Deserialize<TaskItem>(JsonSerializer.Serialize(item, Web), Web)!;
        back.BaselineSteps.Should().Be(12);

        var sut = NewManager();
        var epic = sut.Create("proj-1", "user-1", new CreateTaskRequest("эпик", Role: TaskRoles.Feature));
        sut.SetFeatureNote(epic.Id, "идёт", "sess", false, "prod", "running",
            new FeatureEstimate(["шаг"], 300, "проверка стора", 10),
            new TaskManager.FeatureEstimateContext("prod", "cut", 0, 12));

        var reloaded = NewManager();

        reloaded.GetById(epic.Id)!.BaselineSteps.Should().Be(12, "база переживает запись и чтение стора");

        var legacy = JsonSerializer.Deserialize<TaskItem>("{\"title\":\"старая\"}", Web)!;
        legacy.BaselineSteps.Should().BeNull();
    }

    // ─── S2b-1: автор и исполнитель (совместимость формата) ───────────────────

    // Старый JSON без новых полей читается как null (мутация: сделать поля обязательными
    // или переименовать — старый файл не читается, тест красный).
    [Fact]
    public void ПоляИсполнителя_СтарыйJsonБезНих_ЧитаетсяКакNull()
    {
        var back = JsonSerializer.Deserialize<TaskItem>("{\"title\":\"старая\"}", Web)!;

        back.AssigneeUserId.Should().BeNull();
        back.CreatedByUserId.Should().BeNull();
    }

    // WhenWritingNull: null-поля не входят в файл стора — агентская задача (ни автора,
    // ни исполнителя) пишется ровно как до правки.
    [Fact]
    public void ПоляИсполнителя_Null_ВФайлНеПишутся()
    {
        var sut = NewManager();
        sut.Create("proj-1", "user-1", new CreateTaskRequest("агентская", SourceSessionId: "sess-1"));

        var json = File.ReadAllText(StorePath);

        json.Should().NotContain("AssigneeUserId").And.NotContain("CreatedByUserId");
    }

    // Автор человеческой записи переживает перезагрузку стора.
    [Fact]
    public void CreatedByUserId_ПереживаетПерезагрузкуСтора()
    {
        var sut = NewManager();
        var task = sut.Create("proj-1", "user-1", new CreateTaskRequest("из UI", CreatedByHuman: true));

        var reloaded = NewManager();

        reloaded.GetById(task.Id)!.CreatedByUserId.Should().Be("user-1");
    }

    // Старый файл на диске (без новых ключей) читается штатно, «Me» в нём резолвится
    // владельцу: старые задачи исполнителя не меняют.
    [Fact]
    public void СтарыйФайлБезНовыхПолей_ЧитаетсяMeРезолвитсяВладельцем()
    {
        File.WriteAllText(StorePath,
            """[{"Id":"legacy-1","OwnerId":"owner-1","ProjectId":"proj-1","Title":"старая","Assignee":0}]""");

        var sut = NewManager();

        var task = sut.GetById("legacy-1");
        task.Should().NotBeNull();
        task!.CreatedByUserId.Should().BeNull("старая запись без автора — поле остаётся null");
        TaskManager.ResolveMeUserId(task).Should().Be("owner-1");
    }

    // ─── Формат записи ───────────────────────────────────────────────────────

    [Fact]
    public void Формат_КириллицаПишетсяКакЕсть_БезЭкранирования()
    {
        var sut = NewManager();
        sut.Create("proj-1", "user-1", new CreateTaskRequest(
            Title: "Выкатить релиз", Description: "Проверить миграции и уведомления"));

        var json = File.ReadAllText(StorePath);

        json.Should().Contain("Выкатить релиз");
        json.Should().Contain("Проверить миграции и уведомления");
        // \u0412 — «В» в экранированном виде: именно это раздувало файл вшестеро
        json.Should().NotContain("\\u04");
    }

    [Fact]
    public void Формат_БезОтступов()
    {
        var sut = NewManager();
        sut.Create("proj-1", "user-1", new CreateTaskRequest("Задача"));

        var json = File.ReadAllText(StorePath);

        json.Should().NotContain("\n");
        json.Should().StartWith("[{");
    }

    [Fact]
    public void Формат_НовыйФайлЗаметноМеньшеПрежнегоФормата()
    {
        var sut = NewManager();
        // Описание в несколько абзацев — типичная постановка задачи в продукте: именно
        // текст, а не служебные поля, составляет основной объём стора
        var description = string.Concat(Enumerable.Repeat(
            "Длинное русское описание задачи, ровно такое, какие пишут постановщики: " +
            "несколько предложений подряд, без единого латинского слова. ", 10));
        for (var i = 0; i < 20; i++)
            sut.Create("proj-1", "user-1", new CreateTaskRequest(
                Title: $"Задача номер {i}", Description: description));

        var actual = new FileInfo(StorePath).Length;
        // Прежний формат — дефолтные опции JsonFileStore (то, чем стор писался до правки)
        var previous = JsonSerializer.SerializeToUtf8Bytes(
            sut.GetByOwner("user-1").ToList(), (JsonSerializerOptions?)null).Length;

        actual.Should().BeLessThan(previous / 2,
            "кириллица в \\uXXXX занимает 6 байт на символ вместо 2");
    }

    [Fact]
    public void Формат_СтарыйФайлЧитается()
    {
        // Ровно то, что лежит на диске у работающего инстанса до этой правки:
        // отступы + кириллица в \uXXXX
        var legacy = JsonSerializer.Serialize(
            new List<TaskItem>
            {
                new()
                {
                    Id = "legacy-1", OwnerId = "user-1", ProjectId = "proj-1",
                    Title = "Старый формат", Description = "Отступы и \\uXXXX",
                    Order = 1000,
                },
            },
            new JsonSerializerOptions { WriteIndented = true });
        legacy.Should().Contain("\\u0421", "тест обязан кормить менеджер именно экранированным файлом");
        File.WriteAllText(StorePath, legacy);

        var sut = NewManager();

        sut.GetById("legacy-1")!.Title.Should().Be("Старый формат");
    }

    [Fact]
    public void Формат_СтарыйФайлПерезаписываетсяНовым()
    {
        File.WriteAllText(StorePath, JsonSerializer.Serialize(
            new List<TaskItem> { new() { Id = "legacy-1", OwnerId = "user-1", Title = "Старый", Order = 1000 } },
            new JsonSerializerOptions { WriteIndented = true }));

        var sut = NewManager();
        sut.Create(null, "user-1", new CreateTaskRequest("Новая задача"));

        var json = File.ReadAllText(StorePath);
        json.Should().NotContain("\\u04").And.NotContain("\n");
        json.Should().Contain("Старый").And.Contain("Новая задача");
    }

    // ─── Дебаунс записи ──────────────────────────────────────────────────────

    // Проверяем выбранное конструктором окно, а не объявленную константу:
    // так обход дефолта в конфигурации виден без ожидания таймера.
    [Fact]
    public void Дефолт_ОкноЗаписиРавноПятиСекундам()
    {
        var sut = NewManager(debounceMs: null);
        var field = typeof(TaskManager).GetField("_saveDebounce",
            BindingFlags.NonPublic | BindingFlags.Instance);

        field.Should().NotBeNull();
        ((TimeSpan)field!.GetValue(sut)!).Should().Be(TimeSpan.FromSeconds(5));
    }

    [Fact]
    public void Дефолт_ПравкаНеПишетсяСразуНоСохраняетсяПриFlush()
    {
        var sut = NewManager(debounceMs: null);

        var task = sut.Create("proj-1", "user-1", new CreateTaskRequest("Отложенная запись"));

        File.Exists(StorePath).Should().BeFalse("без явной настройки правка должна отложить запись");

        sut.Flush();

        ReadStore().Should().ContainSingle(t => t.Id == task.Id && t.Title == "Отложенная запись");
    }

    [Fact]
    public void Дебаунс_ПачкаИзмененийДаётОднуЗапись()
    {
        // Окно заведомо больше теста: сам таймер сработать не успеет, и всё, что
        // окажется на диске, — результат ровно одного сброса
        var sut = NewManager(60_000);

        var task = sut.Create("proj-1", "user-1", new CreateTaskRequest("Пачка"));
        sut.Update(task.Id, new UpdateTaskRequest(Status: TaskItemStatus.InProgress));
        sut.MarkClaudeStarted(task.Id, "sess-1", DateTime.UtcNow);
        sut.MarkClaudeResult(task.Id, "success");
        sut.Update(task.Id, new UpdateTaskRequest(ResultMarkdown: "Готово"));

        // Пять изменений — ни одной записи
        File.Exists(StorePath).Should().BeFalse();

        sut.Flush();

        // Одна запись, и в ней всё накопленное
        var saved = ReadStore();
        saved.Should().ContainSingle();
        saved[0].Status.Should().Be(TaskItemStatus.InProgress);
        saved[0].ClaudeResult.Should().Be("success");
        saved[0].ResultMarkdown.Should().Be("Готово");
    }

    [Fact]
    public void Дебаунс_ТаймерСамДоводитИзменениеДоДиска()
    {
        var sut = NewManager(50);

        sut.Create("proj-1", "user-1", new CreateTaskRequest("Сам доеду"));

        WaitUntil(() => File.Exists(StorePath), "таймер дебаунса должен сбросить стор сам");
        ReadStore().Should().ContainSingle(t => t.Title == "Сам доеду");
    }

    [Fact]
    public void Дебаунс_ПовторныйFlushБезИзмененийНеПишетФайл()
    {
        var sut = NewManager(60_000);
        sut.Create("proj-1", "user-1", new CreateTaskRequest("Одна"));
        sut.Flush();
        var firstWrite = File.GetLastWriteTimeUtc(StorePath);

        sut.Flush();

        File.GetLastWriteTimeUtc(StorePath).Should().Be(firstWrite);
    }

    [Fact]
    public void Дебаунс_НольОтключаетОтложеннуюЗапись()
    {
        var sut = NewManager(0);

        sut.Create("proj-1", "user-1", new CreateTaskRequest("Синхронно"));

        ReadStore().Should().ContainSingle(t => t.Title == "Синхронно");
    }

    // Проверяем итоговый снимок, а не атомарность записи: Flush сериализует записи,
    // а конкурентные правки меняют разные поля одной задачи.
    [Fact]
    public async Task КонкурентныеПравкиИFlush_ФайлВалиденИСодержитВсеПравки()
    {
        // Длинное окно оставляет запись явным вызовам Flush.
        var sut = NewManager(60_000);
        var task = sut.Create("proj-1", "user-1", new CreateTaskRequest("Исходная задача"));

        var work = new[]
        {
            Task.Run(() => sut.Update(task.Id, new UpdateTaskRequest(Title: "заголовок"))),
            Task.Run(() => sut.Update(task.Id, new UpdateTaskRequest(Description: "описание"))),
            Task.Run(() => sut.Update(task.Id, new UpdateTaskRequest(Priority: TaskItemPriority.High))),
            Task.Run(() => sut.Update(task.Id, new UpdateTaskRequest(ResultMarkdown: "итог"))),
            Task.Run(() => sut.Update(task.Id, new UpdateTaskRequest(DueDate: "2026-12-01"))),
        }.Concat(Enumerable.Range(0, 10).Select(_ => Task.Run(() => sut.Flush()))).ToArray();

        await Task.WhenAll(work);

        // Финальный сброс после всех правок: на диске обязано быть то же состояние.
        sut.Flush();

        var saved = ReadStore();
        saved.Should().ContainSingle();
        saved[0].Title.Should().Be("заголовок");
        saved[0].Description.Should().Be("описание");
        saved[0].Priority.Should().Be(TaskItemPriority.High);
        saved[0].ResultMarkdown.Should().Be("итог");
        saved[0].DueDate.Should().Be("2026-12-01");
    }

    // ─── Сброс при остановке ─────────────────────────────────────────────────

    [Fact]
    public void Dispose_ДосбрасываетНесохранённое()
    {
        var sut = NewManager(60_000);
        sut.Create("proj-1", "user-1", new CreateTaskRequest("Не потеряюсь"));
        File.Exists(StorePath).Should().BeFalse();

        sut.Dispose();

        ReadStore().Should().ContainSingle(t => t.Title == "Не потеряюсь");
    }

    [Fact]
    public void Dispose_ПовторныйВызовБезопасен()
    {
        // Форвардер ITaskStatusReader зарегистрирован фабрикой, и контейнер DI
        // отслеживает тот же экземпляр дважды — Dispose прилетает два раза
        var sut = NewManager(60_000);
        sut.Create("proj-1", "user-1", new CreateTaskRequest("Дважды"));

        sut.Dispose();
        var act = () => sut.Dispose();

        act.Should().NotThrow();
        ReadStore().Should().ContainSingle();
    }

    [Fact]
    public void ПравкаПослеDispose_ПишетсяСразу()
    {
        // Таймера уже нет, и откладывать запись некому — иначе изменение пропало бы молча
        var sut = NewManager(60_000);
        sut.Dispose();

        sut.Create("proj-1", "user-1", new CreateTaskRequest("После остановки"));

        ReadStore().Should().ContainSingle(t => t.Title == "После остановки");
    }

    private List<TaskItem> ReadStore() =>
        JsonSerializer.Deserialize<List<TaskItem>>(File.ReadAllText(StorePath),
            new JsonSerializerOptions { PropertyNameCaseInsensitive = true })!;

    // Ожидание события, а не сна фиксированной длины: на слабом CI-раннере таймер
    // просыпается позже, и Task.Delay дал бы плавающее падение.
    private static void WaitUntil(Func<bool> condition, string because)
    {
        var sw = Stopwatch.StartNew();
        while (sw.Elapsed < TimeSpan.FromSeconds(10))
        {
            if (condition()) return;
            Thread.Sleep(10);
        }
        throw new Xunit.Sdk.XunitException($"условие не наступило за 10 с: {because}");
    }
}
