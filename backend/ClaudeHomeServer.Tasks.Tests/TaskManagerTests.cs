using System.Text.Json;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services.Tasks;
using ClaudeHomeServer.Services.Tasks.Projector;

namespace ClaudeHomeServer.Tests.Services;

public class TaskManagerTests : IDisposable
{
    private readonly string _dir;
    private readonly TaskManager _sut;

    public TaskManagerTests()
    {
        _dir = Path.Combine(Path.GetTempPath(), "tasks_tests_" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(_dir);
        _sut = new TaskManager(BuildConfig(_dir));
    }

    public void Dispose()
    {
        // Гасим таймер дебаунса записи: иначе отложенный сброс уже удалённого набора
        // задач воссоздал бы временный каталог после теста.
        _sut.Dispose();
        if (Directory.Exists(_dir)) Directory.Delete(_dir, recursive: true);
    }

    private static IConfiguration BuildConfig(string dir) => new ConfigurationBuilder()
        .AddInMemoryCollection(new Dictionary<string, string?>
        {
            ["DataPath"] = Path.Combine(dir, "projects.json")
        })
        .Build();

    // ─── CRUD ────────────────────────────────────────────────────────────────

    [Fact]
    public void Create_ЗаполняетПоляИВозвращаетПоId()
    {
        var task = _sut.Create("proj-1", "user-1", new CreateTaskRequest(
            Title: "Задача",
            Description: "Описание",
            Priority: TaskItemPriority.High,
            DueDate: "2026-07-10",
            DueTime: "14:00",
            ReminderMinutes: 30,
            Subtasks: [new CreateSubtaskRequest("Подзадача")]));

        task.ProjectId.Should().Be("proj-1");
        task.OwnerId.Should().Be("user-1");
        task.Status.Should().Be(TaskItemStatus.Todo);
        task.Priority.Should().Be(TaskItemPriority.High);
        task.ReminderMinutes.Should().Be(30);
        task.Subtasks.Should().ContainSingle(s => s.Title == "Подзадача" && !s.IsDone);

        _sut.GetById(task.Id).Should().BeSameAs(task);
    }

    [Fact]
    public void Create_СКлиентскимId_ИспользуетЕго()
    {
        var task = _sut.Create(null, "u", new CreateTaskRequest("t", Id: "client-uuid-1"));
        task.Id.Should().Be("client-uuid-1");
        _sut.GetById("client-uuid-1").Should().BeSameAs(task);
    }

    [Fact]
    public void Create_ПовторСТемЖеId_ВозвращаетСуществующуюБезДубля()
    {
        var first = _sut.Create(null, "u", new CreateTaskRequest("t", Id: "client-uuid-2"));
        // Повтор POST при потерянном ack — тот же id, тот же владелец
        var second = _sut.Create(null, "u", new CreateTaskRequest("t-изменённое", Id: "client-uuid-2"));

        second.Should().BeSameAs(first);
        _sut.GetByOwner("u").Should().ContainSingle(t => t.Id == "client-uuid-2");
    }

    [Fact]
    public void Create_ЧужойЗанятыйId_ГенерируетНовый()
    {
        var mine = _sut.Create(null, "user-1", new CreateTaskRequest("моя", Id: "shared-id"));
        var other = _sut.Create(null, "user-2", new CreateTaskRequest("чужая", Id: "shared-id"));

        other.Id.Should().NotBe("shared-id");
        mine.Id.Should().Be("shared-id");
        _sut.GetById("shared-id").Should().BeSameAs(mine);
    }

    [Fact]
    public void Create_СПовторением_СтавитSeriesIdРавнымId()
    {
        var task = _sut.Create(null, "u", new CreateTaskRequest("t",
            Recurrence: new TaskRecurrence { Type = TaskRecurrenceType.Daily }));

        task.SeriesId.Should().Be(task.Id);
    }

    [Fact]
    public void Create_ОтрицательныйReminder_СтановитсяNull()
    {
        var task = _sut.Create(null, "u", new CreateTaskRequest("t", ReminderMinutes: -1));
        task.ReminderMinutes.Should().BeNull();
    }

    [Fact]
    public void Update_МеняетПоляИОчищаетПустойСтрокой()
    {
        var task = _sut.Create(null, "u", new CreateTaskRequest("t",
            DueDate: "2026-07-10", DueTime: "14:00"));

        var updated = _sut.Update(task.Id, new UpdateTaskRequest(
            Title: "новое", Status: TaskItemStatus.InProgress, DueTime: ""))!;

        updated.Title.Should().Be("новое");
        updated.Status.Should().Be(TaskItemStatus.InProgress);
        updated.DueDate.Should().Be("2026-07-10"); // null в запросе = не менять
        updated.DueTime.Should().BeNull();          // "" = очистить
    }

    [Fact]
    public void Update_СменаСрока_СбрасываетReminderSentAt()
    {
        var task = _sut.Create(null, "u", new CreateTaskRequest("t",
            DueDate: "2026-07-10", ReminderMinutes: 30));
        _sut.MarkReminderSent(task.Id, DateTime.UtcNow);

        var updated = _sut.Update(task.Id, new UpdateTaskRequest(DueDate: "2026-07-11"))!;

        updated.ReminderSentAt.Should().BeNull();
    }

    [Fact]
    public void Update_БезСменыСрока_НеТрогаетReminderSentAt()
    {
        var task = _sut.Create(null, "u", new CreateTaskRequest("t",
            DueDate: "2026-07-10", ReminderMinutes: 30));
        var sentAt = DateTime.UtcNow;
        _sut.MarkReminderSent(task.Id, sentAt);

        var updated = _sut.Update(task.Id, new UpdateTaskRequest(Title: "переименовали"))!;

        updated.ReminderSentAt.Should().Be(sentAt);
    }

    [Fact]
    public void Update_НесуществующаяЗадача_Null()
    {
        _sut.Update("ghost", new UpdateTaskRequest(Title: "x")).Should().BeNull();
    }

    [Fact]
    public void Delete_УдаляетЗадачу()
    {
        var task = _sut.Create(null, "u", new CreateTaskRequest("t"));

        _sut.Delete(task.Id).Should().BeTrue();
        _sut.GetById(task.Id).Should().BeNull();
        _sut.Delete(task.Id).Should().BeFalse(); // повторное удаление
    }

    [Fact]
    public void DeleteByProject_УдаляетТолькоЗадачиПроекта()
    {
        var p1 = _sut.Create("proj-1", "u", new CreateTaskRequest("a"));
        var p2 = _sut.Create("proj-2", "u", new CreateTaskRequest("b"));

        var deleted = _sut.DeleteByProject("proj-1");

        deleted.Should().BeEquivalentTo([p1.Id]);
        _sut.GetById(p1.Id).Should().BeNull();
        _sut.GetById(p2.Id).Should().NotBeNull();
    }

    // ─── Изоляция по владельцу ───────────────────────────────────────────────

    [Fact]
    public void GetByOwner_НеВозвращаетЧужиеЗадачи()
    {
        var mine = _sut.Create(null, "user-1", new CreateTaskRequest("моя"));
        _sut.Create(null, "user-2", new CreateTaskRequest("чужая"));

        var tasks = _sut.GetByOwner("user-1");

        tasks.Should().ContainSingle().Which.Id.Should().Be(mine.Id);
    }

    [Fact]
    public void GetByProject_ВозвращаетТолькоЗадачиПроекта()
    {
        var inProject = _sut.Create("proj-1", "u", new CreateTaskRequest("в проекте"));
        _sut.Create(null, "u", new CreateTaskRequest("личная"));

        _sut.GetByProject("proj-1").Should().ContainSingle().Which.Id.Should().Be(inProject.Id);
    }

    // ─── Персистентность ─────────────────────────────────────────────────────

    [Fact]
    public void Персистентность_НовыйЭкземпляр_ЧитаетЗадачиИзФайла()
    {
        var task = _sut.Create("proj-1", "user-1", new CreateTaskRequest("выживу рестарт",
            DueDate: "2026-08-01", ReminderMinutes: 15));

        // Запись стора отложена дебаунсом — досбрасываем явно, чтобы «рестарт» увидел
        // задачу детерминированно (ровно это делает остановка приложения)
        _sut.Flush();

        // «Рестарт сервера»: новый менеджер с тем же DataPath
        var reloaded = new TaskManager(BuildConfig(_dir)).GetById(task.Id);

        reloaded.Should().NotBeNull();
        reloaded!.Title.Should().Be("выживу рестарт");
        reloaded.OwnerId.Should().Be("user-1");
        reloaded.DueDate.Should().Be("2026-08-01");
        reloaded.ReminderMinutes.Should().Be(15);
    }

    [Fact]
    public void Персистентность_СтараяЗадачаБезПолейФичи_ЧитаетсяСNull()
    {
        var task = _sut.Create("proj-1", "user-1", new CreateTaskRequest("старая задача"));
        _sut.Flush();

        var reloaded = new TaskManager(BuildConfig(_dir)).GetById(task.Id)!;

        reloaded.FeatureId.Should().BeNull();
        reloaded.Role.Should().BeNull();
        reloaded.StepRef.Should().BeNull();
        reloaded.Lane.Should().BeNull();
        reloaded.ReviewOf.Should().BeNull();
        reloaded.AwaitingHumanSince.Should().BeNull();
        reloaded.AwaitingHumanReason.Should().BeNull();
        reloaded.Verification.Should().BeNull();
    }

    [Fact]
    public void Персистентность_ЗаполненныеПоляФичи_ПереживаютСохранениеИЧтение()
    {
        var task = _sut.Create("proj-1", "user-1", new CreateTaskRequest("задача фичи"));
        task.FeatureId = "epic-1";
        task.Role = TaskRoles.Step;
        task.StepRef = "B1";
        task.Lane = "бэк";
        task.ReviewOf = ["t-1", "t-2"];
        task.AwaitingHumanSince = new DateTime(2026, 10, 16, 12, 0, 0, DateTimeKind.Utc);
        task.AwaitingHumanReason = "merge";
        task.Verification = new TaskVerification
        {
            VerifiedAt = new DateTime(2026, 10, 16, 12, 0, 0, DateTimeKind.Utc),
            Verdict = TaskVerdicts.AcceptedWithRemarks,
            Notes = "с замечаниями"
        };
        _sut.Flush();

        var reloaded = new TaskManager(BuildConfig(_dir)).GetById(task.Id)!;

        reloaded.FeatureId.Should().Be("epic-1");
        reloaded.Role.Should().Be(TaskRoles.Step);
        reloaded.StepRef.Should().Be("B1");
        reloaded.Lane.Should().Be("бэк");
        reloaded.ReviewOf.Should().BeEquivalentTo(["t-1", "t-2"]);
        reloaded.AwaitingHumanSince.Should().Be(new DateTime(2026, 10, 16, 12, 0, 0, DateTimeKind.Utc));
        reloaded.AwaitingHumanReason.Should().Be("merge");
        reloaded.Verification.Should().NotBeNull();
        reloaded.Verification!.Verdict.Should().Be(TaskVerdicts.AcceptedWithRemarks);
        reloaded.Verification.Notes.Should().Be("с замечаниями");
    }

    // ─── SpawnNextOccurrence ─────────────────────────────────────────────────

    [Fact]
    public void SpawnNext_Ежедневная_СоздаётЭкземплярНаСледующийДень()
    {
        var task = _sut.Create(null, "u", new CreateTaskRequest("регулярная",
            DueDate: "2026-07-01", DueTime: "10:00", ReminderMinutes: 30,
            Recurrence: new TaskRecurrence { Type = TaskRecurrenceType.Daily },
            Subtasks: [new CreateSubtaskRequest("шаг")]));
        _sut.Update(task.Id, new UpdateTaskRequest(Status: TaskItemStatus.Done,
            Subtasks: [new UpdateSubtaskRequest(task.Subtasks[0].Id, "шаг", IsDone: true)]));

        var next = _sut.SpawnNextOccurrence(_sut.GetById(task.Id)!);

        next.Should().NotBeNull();
        next!.Id.Should().NotBe(task.Id);
        next.DueDate.Should().Be("2026-07-02");
        next.DueTime.Should().Be("10:00");
        next.ReminderMinutes.Should().Be(30);
        next.Status.Should().Be(TaskItemStatus.Todo);
        next.SeriesId.Should().Be(task.SeriesId);
        // Подзадачи копируются со сброшенными галочками
        next.Subtasks.Should().ContainSingle(s => s.Title == "шаг" && !s.IsDone);
    }

    [Fact]
    public void SpawnNext_БезПовторенияИлиСрока_Null()
    {
        var noRecurrence = _sut.Create(null, "u", new CreateTaskRequest("t", DueDate: "2026-07-01"));
        _sut.SpawnNextOccurrence(noRecurrence).Should().BeNull();

        var noDue = _sut.Create(null, "u", new CreateTaskRequest("t",
            Recurrence: new TaskRecurrence { Type = TaskRecurrenceType.Daily }));
        _sut.SpawnNextOccurrence(noDue).Should().BeNull();
    }

    [Fact]
    public void SpawnNext_СерияЗакончиласьПоUntil_Null()
    {
        var task = _sut.Create(null, "u", new CreateTaskRequest("t",
            DueDate: "2026-07-01",
            Recurrence: new TaskRecurrence { Type = TaskRecurrenceType.Daily, Until = "2026-07-01" }));

        _sut.SpawnNextOccurrence(task).Should().BeNull();
    }

    [Fact]
    public void SpawnNext_СПерсонойИсполнителем_ПереноситPersonaId()
    {
        var task = _sut.Create("proj-1", "u", new CreateTaskRequest("регулярная от персоны",
            DueDate: "2026-07-01",
            Assignee: TaskItemAssignee.Claude,
            Recurrence: new TaskRecurrence { Type = TaskRecurrenceType.Daily },
            PersonaId: "prs-1"));

        var next = _sut.SpawnNextOccurrence(task);

        next.Should().NotBeNull();
        next!.PersonaId.Should().Be("prs-1");           // исполнитель-персона не теряется
        next.Assignee.Should().Be(TaskItemAssignee.Claude);
        // Отметки исполнителя у нового экземпляра сброшены — отработает заново
        next.ClaudeStartedAt.Should().BeNull();
        next.ClaudeResult.Should().BeNull();
        next.LinkedSessionId.Should().BeNull();
    }

    [Fact]
    public void SpawnNext_Делегированная_ПереноситПостановщикаНоНеСессию()
    {
        var task = _sut.Create("proj-1", "u", new CreateTaskRequest("регулярная делегированная",
            DueDate: "2026-07-01",
            Recurrence: new TaskRecurrence { Type = TaskRecurrenceType.Daily },
            PersonaId: "prs-executor",
            CreatedByPersonaId: "prs-delegator",
            SourceSessionId: "sess-1"));

        var next = _sut.SpawnNextOccurrence(task);

        next.Should().NotBeNull();
        next!.CreatedByPersonaId.Should().Be("prs-delegator"); // постановщик — атрибут серии
        next.SourceSessionId.Should().BeNull();                // сессия у нового экземпляра своя
    }

    // ─── Инвариант «персона ⇒ Claude» ────────────────────────────────────────

    [Fact]
    public void Create_СПерсоной_ПринудительноСтавитAssigneeClaude()
    {
        // Даже с Assignee=Me назначение персоны переводит исполнителя в Claude
        var task = _sut.Create(null, "u", new CreateTaskRequest("t",
            Assignee: TaskItemAssignee.Me, PersonaId: "prs-1"));

        task.Assignee.Should().Be(TaskItemAssignee.Claude);
        task.PersonaId.Should().Be("prs-1");
    }

    [Fact]
    public void Update_НазначениеПерсоны_СтавитAssigneeClaude()
    {
        var task = _sut.Create(null, "u", new CreateTaskRequest("t", Assignee: TaskItemAssignee.Me));

        var updated = _sut.Update(task.Id, new UpdateTaskRequest(PersonaId: "prs-1"))!;

        updated.Assignee.Should().Be(TaskItemAssignee.Claude);
        updated.PersonaId.Should().Be("prs-1");
    }

    [Fact]
    public void Update_СнятиеПерсоны_ОставляетAssigneeБезИзменений()
    {
        var task = _sut.Create(null, "u", new CreateTaskRequest("t", PersonaId: "prs-1"));

        // "" — убрать персону; инвариант больше не форсит Claude
        var updated = _sut.Update(task.Id, new UpdateTaskRequest(PersonaId: ""))!;

        updated.PersonaId.Should().BeNull();
        updated.Assignee.Should().Be(TaskItemAssignee.Claude); // явно не сбрасываем — задача уже была на Claude
    }

    // ─── Чтение «Me» и автор задачи (S2b-1, общие проекты) ────────────────────

    // Старая задача (без AssigneeUserId) остаётся на владельце: «Me» = владелец задачи.
    // Мутация (c2): убрать фолбэк «?? task.OwnerId» в ResolveMeUserId — тест красный
    // (null вместо «owner-1»); вернуть — зелёный.
    [Fact]
    public void Me_СтараяЗадачаБезAssigneeUserId_ИсполнительВладелец()
    {
        var task = _sut.Create("proj-1", "owner-1", new CreateTaskRequest("старая задача"));

        TaskManager.ResolveMeUserId(task).Should().Be("owner-1");
    }

    [Fact]
    public void Me_СAssigneeUserIdУчастника_ИсполнительУчастник()
    {
        var task = _sut.Create("proj-1", "owner-1", new CreateTaskRequest("задача на участника"));
        // Путь записи поля (MCP assignee=username) — S2b-2; здесь поле выставлено напрямую.
        task.AssigneeUserId = "member-1";

        TaskManager.ResolveMeUserId(task).Should().Be("member-1");
    }

    // Assignee=null (старая запись без значения) читается как Me — прежний дефолт Create;
    // Claude-задача и задача с персоной (инвариант ⇒ Claude) — человека-исполнителя нет.
    [Fact]
    public void Me_ЗначениеНеЗадано_РезолвитсяКакMe_АClaudeБезЧеловека()
    {
        var legacy = _sut.Create(null, "u", new CreateTaskRequest("без значения"));
        legacy.Assignee = null;
        var claude = _sut.Create(null, "u", new CreateTaskRequest("t", Assignee: TaskItemAssignee.Claude));
        var persona = _sut.Create(null, "u", new CreateTaskRequest("t", PersonaId: "prs-1"));

        TaskManager.ResolveMeUserId(legacy).Should().Be("u");
        TaskManager.ResolveMeUserId(claude).Should().BeNull();
        TaskManager.ResolveMeUserId(persona).Should().BeNull();
    }

    // Автор задачи (S2b-1, доработка): явный признак CreatedByHuman — его ставят только
    // человеческие пути (UI/API в TasksController); дефолт — null. Маркерный агентский путь
    // (персона или чат — маркеры TasksToolset) автора не получает и без признака.
    [Fact]
    public void CreatedByUserId_ЯвныйПризнакЧеловека_ИначеNull()
    {
        var human = _sut.Create("proj-1", "user-1", new CreateTaskRequest("из UI", CreatedByHuman: true));
        var byPersona = _sut.Create("proj-1", "user-1", new CreateTaskRequest("от персоны",
            CreatedByPersonaId: "prs-delegator"));
        var bySession = _sut.Create("proj-1", "user-1", new CreateTaskRequest("из чата",
            SourceSessionId: "sess-1"));

        human.CreatedByUserId.Should().Be("user-1");
        byPersona.CreatedByUserId.Should().BeNull();
        bySession.CreatedByUserId.Should().BeNull();
    }

    // MAJOR ревью S2b-1: серверный путь БЕЗ маркеров до доработки получал автора-человека
    // по выводу «нет маркеров — значит человек». Форма — exact вызов
    // ArchitectureAgentLauncherAdapter.LaunchAsync (personaId+Claude+strong, маркеров нет);
    // merge-задача TasksController — та же форма без признака. Теперь — null.
    [Fact]
    public void CreatedByUserId_СерверныйПутьБезМаркеров_Null()
    {
        var archBuild = _sut.Create("proj-1", "user-1", new CreateTaskRequest("Сборка архитектуры",
            Assignee: TaskItemAssignee.Claude, PersonaId: "prs-architect", ModelTier: "strong"));
        var serverPlain = _sut.Create("proj-1", "user-1", new CreateTaskRequest("Серверная карточка"));

        archBuild.CreatedByUserId.Should().BeNull();
        serverPlain.CreatedByUserId.Should().BeNull();
    }

    // Fail-closed: новый («забытый») вызывающий, не проставивший признак, — null по
    // умолчанию, а не автор-владелец: дефолт не должен молча становиться человеком.
    [Fact]
    public void CreatedByUserId_ЗабытыйПутьБезПризнака_Null()
    {
        var forgotten = _sut.Create(null, "user-1", new CreateTaskRequest("новая обходная ветка"));

        forgotten.CreatedByUserId.Should().BeNull();
    }

    // Регулярная серия: человек-автор и человек-исполнитель — устойчивые атрибуты
    // (как CreatedByPersonaId/PersonaId): без переноса следующий экземпляр молча
    // терял бы автора, а «Me» падал бы с участника на владельца.
    [Fact]
    public void SpawnNext_ПереноситАвтораИЧеловекаИсполнителя_КакАтрибутыСерии()
    {
        var task = _sut.Create("proj-1", "owner-1", new CreateTaskRequest("регулярная",
            CreatedByHuman: true, // человек-автор серии (S2b-1, доработка): признак явный
            DueDate: "2026-11-01",
            Recurrence: new TaskRecurrence { Type = TaskRecurrenceType.Daily }));
        task.AssigneeUserId = "member-1";

        var next = _sut.SpawnNextOccurrence(task);

        next.Should().NotBeNull();
        next!.CreatedByUserId.Should().Be("owner-1");
        next.AssigneeUserId.Should().Be("member-1");
        TaskManager.ResolveMeUserId(next).Should().Be("member-1");
    }

    // ─── Назначение человека-исполнителя (S2b-2a) ────────────────────────────
    // Членство и роль участника проверяет дверь (TaskManager проекта не видит) — здесь
    // применение поля, отказ по персоне и ключ записи.

    [Fact]
    public void Update_НазначениеУчастника_СтавитAssigneeUserIdИMe()
    {
        var task = _sut.Create("proj-1", "owner-1", new CreateTaskRequest("задача"));

        var updated = _sut.Update(task.Id, new UpdateTaskRequest(AssigneeUserId: "member-1"),
            tenantOwnerId: "owner-1")!;

        updated.AssigneeUserId.Should().Be("member-1");
        updated.Assignee.Should().Be(TaskItemAssignee.Me);
        TaskManager.ResolveMeUserId(updated).Should().Be("member-1");
    }

    // Назначение на владельца = сброс поля: «Me» без AssigneeUserId читается как владелец
    // (ResolveMeUserId), отдельного значения «на себя» в записи нет — старый формат задачи
    // остаётся старым. Сравнивается АРЕНДАТОР (tenantOwnerId), а не id записи.
    [Fact]
    public void Update_НазначениеНаВладельца_СбрасываетПолеИСтавитMe()
    {
        var task = _sut.Create("proj-1", "owner-1", new CreateTaskRequest("задача"));
        _sut.Update(task.Id, new UpdateTaskRequest(AssigneeUserId: "member-1"), tenantOwnerId: "owner-1");

        var updated = _sut.Update(task.Id, new UpdateTaskRequest(AssigneeUserId: "owner-1"),
            tenantOwnerId: "owner-1")!;

        updated.AssigneeUserId.Should().BeNull();
        updated.Assignee.Should().Be(TaskItemAssignee.Me);
        TaskManager.ResolveMeUserId(updated).Should().Be("owner-1");
    }

    // Пустая строка — снять человека-исполнителя (обратно к владельцу), как у прочих
    // строковых полей UpdateTaskRequest.
    [Fact]
    public void Update_ПустаяСтрока_СнимаетЧеловекаИсполнителя()
    {
        var task = _sut.Create("proj-1", "owner-1", new CreateTaskRequest("задача"));
        _sut.Update(task.Id, new UpdateTaskRequest(AssigneeUserId: "member-1"), tenantOwnerId: "owner-1");

        var updated = _sut.Update(task.Id, new UpdateTaskRequest(AssigneeUserId: ""),
            tenantOwnerId: "owner-1")!;

        updated.AssigneeUserId.Should().BeNull();
        TaskManager.ResolveMeUserId(updated).Should().Be("owner-1");
    }

    // Смысл AssigneeUserId — «этот человек исполняет»; при Claude поле не читается.
    // Прислать в одном запросе «claude» и id участника — противоречие: исполнитель человек.
    [Fact]
    public void Update_НазначениеЧеловека_СЯвнымAssigneeClaude_СтавитMe()
    {
        var task = _sut.Create("proj-1", "owner-1", new CreateTaskRequest("задача"));

        var updated = _sut.Update(task.Id, new UpdateTaskRequest(
            Assignee: TaskItemAssignee.Claude, AssigneeUserId: "member-1"), tenantOwnerId: "owner-1")!;

        updated.Assignee.Should().Be(TaskItemAssignee.Me);
        updated.AssigneeUserId.Should().Be("member-1");
    }

    // Задача с персоной-исполнителем человеку не отдаётся: назначение человека обязано
    // ставить Assignee=Me, а инвариант «персона ⇒ Claude» при этом ломался бы молча.
    // Мутация (c3): убрать проверку в TaskManager.Update — этот тест красный, откат — зелёный.
    [Fact]
    public void Update_ЗадачаСПерсоной_НазначитьЧеловека_ОтказСКодом_ИЗапискаНеТронута()
    {
        var task = _sut.Create("proj-1", "owner-1", new CreateTaskRequest("персонная", PersonaId: "prs-1"));

        var ex = Assert.Throws<TaskManager.TaskAssigneeDeniedException>(
            () => _sut.Update(task.Id, new UpdateTaskRequest(AssigneeUserId: "member-1"), tenantOwnerId: "owner-1"));

        ex.Code.Should().Be(TaskManager.PersonTaskNotAssignableCode);
        var stored = _sut.GetById(task.Id)!;
        stored.PersonaId.Should().Be("prs-1");
        stored.Assignee.Should().Be(TaskItemAssignee.Claude);
        stored.AssigneeUserId.Should().BeNull("отказ не меняет запись");
    }

    // Тот же отказ, когда персона ставится ЭТИМ же запросом: «персона + человек» в одном
    // ходе — противоречие, а не тихая победа одного поля над другим (проверка по
    // эффективной персоне, как и прочие гейты Update).
    [Fact]
    public void Update_ПерсонаИЧеловекВДномЗапросе_ОтказСКодом()
    {
        var task = _sut.Create("proj-1", "owner-1", new CreateTaskRequest("обычная"));

        var ex = Assert.Throws<TaskManager.TaskAssigneeDeniedException>(
            () => _sut.Update(task.Id,
                new UpdateTaskRequest(PersonaId: "prs-1", AssigneeUserId: "member-1"), tenantOwnerId: "owner-1"));

        ex.Code.Should().Be(TaskManager.PersonTaskNotAssignableCode);
        var stored = _sut.GetById(task.Id)!;
        stored.PersonaId.Should().BeNull();
        stored.AssigneeUserId.Should().BeNull();
    }

    // Снятие исполнителя («») — не назначение: персонную задачу не трогает и не отказывает.
    [Fact]
    public void Update_ЗадачаСПерсоной_СнятьИсполнителя_НеОтказ()
    {
        var task = _sut.Create("proj-1", "owner-1", new CreateTaskRequest("персонная", PersonaId: "prs-1"));

        var updated = _sut.Update(task.Id, new UpdateTaskRequest(AssigneeUserId: ""), tenantOwnerId: "owner-1")!;

        updated.PersonaId.Should().Be("prs-1");
        updated.Assignee.Should().Be(TaskItemAssignee.Claude);
    }

    // Ключ записи проектной задачи — арендатор проекта (хвост ревью S2b-1, п.2): фолбэк
    // «Me» (ResolveMeUserId) не должен уезжать на id, под которым задачу записали. Симуляция
    // S2c: задача общего проекта под id участника (дверь её не откроет, пока Write закрыт).
    // Мутация: убрать нормализацию в TaskManager.Update — тест красный («member-1»).
    [Fact]
    public void Update_КлючПроектнойЗадачи_НормализуетсяАрендатором_ФолбэкMeНеУезжает()
    {
        var task = _sut.Create("proj-1", "member-1", new CreateTaskRequest("задача под id участника"));

        var updated = _sut.Update(task.Id, new UpdateTaskRequest(Title: "правка"), tenantOwnerId: "owner-1")!;

        updated.OwnerId.Should().Be("owner-1");
        TaskManager.ResolveMeUserId(updated).Should().Be("owner-1", "фолбэк — арендатор проекта, а не id записи");
    }

    // Вызывающий, который проекта не знает (внутренний путь — TaskBridge, планировщик),
    // арендатора не передаёт: ключ записи он не меняет (ничего не знает — не и выдумывает).
    [Fact]
    public void Update_БезАрендатора_КлючЗаписиНеМеняется()
    {
        var task = _sut.Create("proj-1", "member-1", new CreateTaskRequest("задача"));

        _sut.Update(task.Id, new UpdateTaskRequest(Title: "правка"))!.OwnerId.Should().Be("member-1");
    }

    // Конкурентность (c2): человек-исполнитель пишется только через TaskManager, второго
    // писателя нет. Два одновременных назначения одной задачи дают ровно одно из двух
    // значений целиком — запись не рвётся пополам и не теряет остальное (Title).
    [Fact]
    public async Task Update_ОдновременныеНазначения_ОдноИзДвухЗначенийБезПорчиЗаписи()
    {
        var task = _sut.Create("proj-1", "owner-1", new CreateTaskRequest("гонка"));
        var gate = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);

        var first = Task.Run(() =>
        {
            gate.Task.GetAwaiter().GetResult();
            return _sut.Update(task.Id, new UpdateTaskRequest(AssigneeUserId: "member-a"), tenantOwnerId: "owner-1");
        });
        var second = Task.Run(() =>
        {
            gate.Task.GetAwaiter().GetResult();
            return _sut.Update(task.Id, new UpdateTaskRequest(AssigneeUserId: "member-b"), tenantOwnerId: "owner-1");
        });
        gate.SetResult();

        var a = await first;
        var b = await second;

        a.Should().NotBeNull();
        b.Should().NotBeNull();
        var stored = _sut.GetById(task.Id)!;
        stored.AssigneeUserId.Should().BeOneOf("member-a", "member-b");
        stored.Assignee.Should().Be(TaskItemAssignee.Me);
        stored.Title.Should().Be("гонка", "назначение исполнителя не забирает остальные поля");
        ReferenceEquals(a, stored).Should().BeTrue("оба вызова правят одну запись стора, не копию");
    }

    // ─── Отметки планировщика и исполнителя ──────────────────────────────────

    [Fact]
    public void MarkReminderSent_СтавитОтметку()
    {
        var task = _sut.Create(null, "u", new CreateTaskRequest("t"));
        var at = new DateTime(2026, 7, 3, 12, 0, 0, DateTimeKind.Utc);

        _sut.MarkReminderSent(task.Id, at)!.ReminderSentAt.Should().Be(at);
    }

    [Fact]
    public void MarkClaudeStarted_СвязываетСессиюИПереводитВРаботу()
    {
        var task = _sut.Create(null, "u", new CreateTaskRequest("t"));

        var updated = _sut.MarkClaudeStarted(task.Id, "sess-1", DateTime.UtcNow)!;

        updated.LinkedSessionId.Should().Be("sess-1");
        updated.ClaudeStartedAt.Should().NotBeNull();
        updated.Status.Should().Be(TaskItemStatus.InProgress);
        _sut.GetBySession("sess-1")!.Id.Should().Be(task.Id);
    }

    [Fact]
    public void MarkClaudeResult_ФиксируетИтог()
    {
        var task = _sut.Create(null, "u", new CreateTaskRequest("t"));
        _sut.MarkClaudeStarted(task.Id, "sess-1", DateTime.UtcNow);

        _sut.MarkClaudeResult(task.Id, "success")!.ClaudeResult.Should().Be("success");
    }

    // ─── CT-8: join двух сигналов завершения (R/D) ───────────────────────────

    [Fact]
    public void TryMarkCompletionDelivered_ПерваяДоставка_ЗанимаетФлагИВозвращаетTrue()
    {
        var task = _sut.Create(null, "u", new CreateTaskRequest("t"));

        _sut.TryMarkCompletionDelivered(task.Id).Should().BeTrue();
        _sut.GetById(task.Id)!.CompletionDelivered.Should().BeTrue();
    }

    [Fact]
    public void TryMarkCompletionDelivered_ПовторныйВызов_False()
    {
        var task = _sut.Create(null, "u", new CreateTaskRequest("t"));
        _sut.TryMarkCompletionDelivered(task.Id).Should().BeTrue();

        // Второй триггер join-а (гонка R/D) — флаг уже занят, доставки не будет
        _sut.TryMarkCompletionDelivered(task.Id).Should().BeFalse();
    }

    [Fact]
    public void TryMarkCompletionDelivered_НесуществующаяЗадача_False()
    {
        _sut.TryMarkCompletionDelivered("ghost").Should().BeFalse();
    }

    // S1, окно W3: persistNow кладёт флаг на диск СРАЗУ — до реакции постановщика, которая по
    // нему отправляется. Без Flush отметка живёт только в памяти, и «рестарт» её не видит —
    // после падения реакция ушла бы второй раз.
    [Fact]
    public void TryMarkCompletionDelivered_PersistNow_ПереживаетРестартБезФлаша()
    {
        var task = _sut.Create(null, "u", new CreateTaskRequest("t"));

        _sut.TryMarkCompletionDelivered(task.Id, persistNow: true).Should().BeTrue();

        // «Рестарт сервера»: новый менеджер на том же каталоге, БЕЗ Flush/Dispose у старого.
        new TaskManager(BuildConfig(_dir)).GetById(task.Id)!.CompletionDelivered.Should().BeTrue();
    }

    [Fact]
    public void Update_ПереходВDone_ПоднимаетTaskCompleted()
    {
        var task = _sut.Create(null, "u", new CreateTaskRequest("t"));
        var fired = new List<string>();
        _sut.TaskCompleted += t => fired.Add(t.Id);

        _sut.Update(task.Id, new UpdateTaskRequest(Status: TaskItemStatus.Done));

        fired.Should().ContainSingle().Which.Should().Be(task.Id);
    }

    [Fact]
    public void Update_УжеБылDone_НеПоднимаетTaskCompletedПовторно()
    {
        var task = _sut.Create(null, "u", new CreateTaskRequest("t"));
        _sut.Update(task.Id, new UpdateTaskRequest(Status: TaskItemStatus.Done));
        var fired = new List<string>();
        _sut.TaskCompleted += t => fired.Add(t.Id);

        // Повторный PUT с тем же статусом (напр. tasks_update без смены статуса) — не переход
        _sut.Update(task.Id, new UpdateTaskRequest(Title: "переименовали"));

        fired.Should().BeEmpty();
    }

    [Fact]
    public void Update_НеДошёлДоDone_НеПоднимаетTaskCompleted()
    {
        var task = _sut.Create(null, "u", new CreateTaskRequest("t"));
        var fired = new List<string>();
        _sut.TaskCompleted += t => fired.Add(t.Id);

        _sut.Update(task.Id, new UpdateTaskRequest(Status: TaskItemStatus.InProgress));

        fired.Should().BeEmpty();
    }

    // ─── Глубина делегирования ────────────────────────────────────────────────

    [Fact]
    public void Create_БезSourceSessionId_ГлубинаНоль()
    {
        var task = _sut.Create(null, "u", new CreateTaskRequest("t"));
        task.DelegationDepth.Should().Be(0);
    }

    [Fact]
    public void Create_SourceSessionIdНеЯвляетсяЧатомИсполнителя_ГлубинаНоль()
    {
        // Обычный чат (не LinkedSessionId ни одной задачи) — не считается делегированием
        var task = _sut.Create(null, "u", new CreateTaskRequest("t", SourceSessionId: "some-chat"));
        task.DelegationDepth.Should().Be(0);
    }

    [Fact]
    public void Create_ИзЧатаИсполнителя_ГлубинаРодителяПлюсОдин()
    {
        var parent = _sut.Create(null, "u", new CreateTaskRequest("родитель"));
        _sut.MarkClaudeStarted(parent.Id, "exec-sess-1", DateTime.UtcNow); // parent.LinkedSessionId = exec-sess-1

        var child = _sut.Create(null, "u",
            new CreateTaskRequest("ребёнок", SourceSessionId: "exec-sess-1"));

        child.DelegationDepth.Should().Be(1);
    }

    [Fact]
    public void Create_ЦепочкаДелегирования_ГлубинаНарастает()
    {
        var depth0 = _sut.Create(null, "u", new CreateTaskRequest("d0"));
        _sut.MarkClaudeStarted(depth0.Id, "sess-0", DateTime.UtcNow);

        var depth1 = _sut.Create(null, "u", new CreateTaskRequest("d1", SourceSessionId: "sess-0"));
        _sut.MarkClaudeStarted(depth1.Id, "sess-1", DateTime.UtcNow);

        var depth2 = _sut.Create(null, "u", new CreateTaskRequest("d2", SourceSessionId: "sess-1"));

        depth1.DelegationDepth.Should().Be(1);
        depth2.DelegationDepth.Should().Be(2);
    }

    [Fact]
    public void SpawnNextOccurrence_ПереноситГлубинуДелегирования()
    {
        var parent = _sut.Create(null, "u", new CreateTaskRequest("родитель"));
        _sut.MarkClaudeStarted(parent.Id, "exec-sess-1", DateTime.UtcNow);
        var task = _sut.Create(null, "u", new CreateTaskRequest("регулярная",
            SourceSessionId: "exec-sess-1", DueDate: "2026-07-01",
            Recurrence: new TaskRecurrence { Type = TaskRecurrenceType.Daily }));
        task.DelegationDepth.Should().Be(1);
        _sut.Update(task.Id, new UpdateTaskRequest(Status: TaskItemStatus.Done));

        var next = _sut.SpawnNextOccurrence(_sut.GetById(task.Id)!);

        next!.DelegationDepth.Should().Be(1);
    }

    // ─── Дерево чата-исполнителя (worktree на задаче) ────────────────────────
    // Путь строим от temp: Windows-литерал на Linux считался бы относительным (см. CLAUDE.md)

    private static readonly string Wt = Path.Combine(Path.GetTempPath(), "wt", "feature-x");

    [Fact]
    public void Create_ПроектнаяЗадача_ХранитДеревоИсполнителя()
    {
        var task = _sut.Create("proj-1", "user-1", new CreateTaskRequest("в дереве",
            WorktreePath: Wt + " ", WorktreeBranch: " wt/feature-x"));

        task.WorktreePath.Should().Be(Wt);
        task.WorktreeBranch.Should().Be("wt/feature-x");

        // Переживает рестарт (поле в data/tasks.json); Flush — из-за дебаунса записи
        _sut.Flush();
        new TaskManager(BuildConfig(_dir)).GetById(task.Id)!.WorktreePath.Should().Be(Wt);
    }

    [Fact]
    public void Create_ЛичнаяЗадача_ДеревоИгнорируется()
    {
        // Worktree — дерево репы проекта; у личной задачи проекта нет
        var task = _sut.Create(null, "user-1", new CreateTaskRequest("личная",
            WorktreePath: Wt, WorktreeBranch: "wt/feature-x"));

        task.WorktreePath.Should().BeNull();
        task.WorktreeBranch.Should().BeNull();
    }

    [Fact]
    public void Update_ПустаяСтрока_СбрасываетДерево()
    {
        var task = _sut.Create("proj-1", "u", new CreateTaskRequest("t",
            WorktreePath: Wt, WorktreeBranch: "wt/a"));

        // null — не менять
        _sut.Update(task.Id, new UpdateTaskRequest(Title: "t2"))!.WorktreePath.Should().Be(Wt);

        var cleared = _sut.Update(task.Id, new UpdateTaskRequest(WorktreePath: "", WorktreeBranch: ""))!;
        cleared.WorktreePath.Should().BeNull();
        cleared.WorktreeBranch.Should().BeNull();
    }

    [Fact]
    public void Update_ЗадачаСталаЛичной_ДеревоСбрасывается()
    {
        var task = _sut.Create("proj-1", "u", new CreateTaskRequest("t",
            WorktreePath: Wt, WorktreeBranch: "wt/a"));

        var personal = _sut.Update(task.Id, new UpdateTaskRequest(ProjectId: ""))!;

        personal.WorktreePath.Should().BeNull();
        personal.WorktreeBranch.Should().BeNull();
    }

    // ─── Карточки дефектов (DefectRules через TaskManager) ────────────────────

    [Fact]
    public void Create_ДефектСОдниЗаголовком_Создаётся()
    {
        var task = _sut.Create(null, "u", new CreateTaskRequest("баг", Kind: TaskKind.Defect));

        task.Kind.Should().Be(TaskKind.Defect);
        task.Status.Should().Be(TaskItemStatus.Todo);
    }

    [Fact]
    public void Create_ДефектСразуВDone_Отклонена()
    {
        var act = () => _sut.Create(null, "u", new CreateTaskRequest("баг",
            Kind: TaskKind.Defect, Status: TaskItemStatus.Done));

        act.Should().Throw<InvalidOperationException>()
            .WithMessage("*нельзя создавать сразу в Done*");
    }

    [Fact]
    public void Create_ДефектВReviewКолонкеБезШагов_Отклонена()
    {
        var reviewCol = new BoardColumn { Role = "review" };
        var act = () => _sut.Create(null, "u", new CreateTaskRequest("баг", Kind: TaskKind.Defect),
            targetColumn: reviewCol);

        act.Should().Throw<InvalidOperationException>()
            .WithMessage("*Repro.Steps*");
    }

    [Fact]
    public void Create_ДефектВReviewКолонкеСШагами_Проходит()
    {
        var reviewCol = new BoardColumn { Role = "review" };
        var task = _sut.Create(null, "u", new CreateTaskRequest("баг",
            Kind: TaskKind.Defect, Repro: new DefectRepro { Steps = "1. Открыть" }),
            targetColumn: reviewCol);

        task.Repro!.Steps.Should().Be("1. Открыть");
    }

    [Fact]
    public void Create_ОбычнаяЗадачаВReviewБезШагов_НеЗадета()
    {
        // Правило EnsureReproOnReview касается только Kind == Defect
        var reviewCol = new BoardColumn { Role = "review" };
        var task = _sut.Create(null, "u", new CreateTaskRequest("t"), targetColumn: reviewCol);

        task.Kind.Should().Be(TaskKind.Task);
    }

    [Fact]
    public void Update_ЗакрытиеДефектаБезВердикта_ОтклоненоНаВнешнихПутях()
    {
        var task = _sut.Create(null, "u", new CreateTaskRequest("баг", Kind: TaskKind.Defect));

        var act = () => _sut.Update(task.Id, new UpdateTaskRequest(Status: TaskItemStatus.Done));

        act.Should().Throw<InvalidOperationException>()
            .WithMessage("*заполните Verification*ClosedWithoutCheck*");
    }

    [Fact]
    public void Update_ЗакрытиеДефектаСВердиктом_Проходит()
    {
        var task = _sut.Create(null, "u", new CreateTaskRequest("баг", Kind: TaskKind.Defect));

        var updated = _sut.Update(task.Id, new UpdateTaskRequest(
            Status: TaskItemStatus.Done,
            Verification: new TaskVerification { VerifiedAt = DateTime.UtcNow, Notes = "проверено" }))!;

        updated.Status.Should().Be(TaskItemStatus.Done);
        updated.Verification.Should().NotBeNull();
    }

    [Fact]
    public void Update_ЗакрытиеДефектаСClosedWithoutCheck_Проходит()
    {
        var task = _sut.Create(null, "u", new CreateTaskRequest("баг", Kind: TaskKind.Defect));

        var updated = _sut.Update(task.Id, new UpdateTaskRequest(
            Status: TaskItemStatus.Done, Outcome: DefectOutcome.ClosedWithoutCheck))!;

        updated.Status.Should().Be(TaskItemStatus.Done);
        updated.Outcome.Should().Be(DefectOutcome.ClosedWithoutCheck);
    }

    [Fact]
    public void Update_ЗакрытиеОбычнойЗадачиБезВердикта_НеЗадета()
    {
        var task = _sut.Create(null, "u", new CreateTaskRequest("t"));

        var act = () => _sut.Update(task.Id, new UpdateTaskRequest(Status: TaskItemStatus.Done));

        act.Should().NotThrow();
    }

    [Fact]
    public void Update_УходИзDone_СбрасываетVerificationИOutcome()
    {
        var task = _sut.Create(null, "u", new CreateTaskRequest("баг", Kind: TaskKind.Defect));
        _sut.Update(task.Id, new UpdateTaskRequest(
            Status: TaskItemStatus.Done, Outcome: DefectOutcome.ClosedWithoutCheck));

        var reopened = _sut.Update(task.Id, new UpdateTaskRequest(Status: TaskItemStatus.InProgress))!;

        reopened.Verification.Should().BeNull();
        reopened.Outcome.Should().BeNull();
    }

    // Расследование 88444536: переоткрытая после закрытия карточка не должна оставаться
    // «мёртвой» — доставленный доклад и результат закрытого хода относятся к закрытому циклу
    // и снимаются тем же блоком, что CompletedAt/Verification. Без сброса перезапуск
    // отказан (TaskExecutionService.ExecuteAsync), а сторож застоя выключен (ClassifyStall).
    [Fact]
    public void Update_ПереоткрытиеИзDone_СбрасываетCompletionDeliveredИClaudeResult()
    {
        var task = _sut.Create(null, "u", new CreateTaskRequest("доработка после закрытия"));
        _sut.MarkClaudeStarted(task.Id, "sess-1", DateTime.UtcNow);
        _sut.MarkClaudeResult(task.Id, "success");
        _sut.Update(task.Id, new UpdateTaskRequest(Status: TaskItemStatus.Done));
        _sut.TryMarkCompletionDelivered(task.Id).Should().BeTrue();

        var reopened = _sut.Update(task.Id, new UpdateTaskRequest(Status: TaskItemStatus.Todo))!;

        reopened.CompletionDelivered.Should().BeFalse("доклад закрытого цикла не должен блокировать перезапуск");
        reopened.ClaudeResult.Should().BeNull("результат закрытого хода не должен считаться новым циклом");
        // Отказ ревью b6c2bca9 (major 1): пара сбрасывается целиком — отметка запуска того же цикла
        reopened.ClaudeStartedAt.Should().BeNull("живая отметка запуска читается потребителями как «ход идёт»");
    }

    // Отказ ревью b6c2bca9 (major 1): переоткрытая в InProgress карточка с живой ClaudeStartedAt
    // читалась IsTurnRunning как «ход идёт сейчас»: проектор показывал шаг running в «Сейчас»,
    // UI — «AI работает» вместо кнопки «Выполнить», пауза фичи вешала ложную пометку остановки.
    [Fact]
    public void Update_ПереоткрытиеВInProgress_ПроекторНеЧитаетЕёКакИдущийХод()
    {
        var task = _sut.Create(null, "u", new CreateTaskRequest("доработка после закрытия"));
        _sut.MarkClaudeStarted(task.Id, "sess-1", DateTime.UtcNow);
        _sut.MarkClaudeResult(task.Id, "success");
        _sut.Update(task.Id, new UpdateTaskRequest(Status: TaskItemStatus.Done));
        _sut.TryMarkCompletionDelivered(task.Id);

        var reopened = _sut.Update(task.Id, new UpdateTaskRequest(Status: TaskItemStatus.InProgress))!;

        reopened.ClaudeStartedAt.Should().BeNull();
        reopened.ClaudeResult.Should().BeNull();
        FeatureProjector.IsTurnRunning(reopened).Should().BeFalse(
            "после переоткрытия ни один потребитель не должен читать карточку как идущий ход");
    }

    [Fact]
    public void Update_ОставаниеВDone_НеТрогаетДоставкуИРезультатХода()
    {
        var task = _sut.Create(null, "u", new CreateTaskRequest("t"));
        _sut.MarkClaudeStarted(task.Id, "sess-1", DateTime.UtcNow);
        _sut.MarkClaudeResult(task.Id, "success");
        _sut.Update(task.Id, new UpdateTaskRequest(Status: TaskItemStatus.Done));
        _sut.TryMarkCompletionDelivered(task.Id);

        // Правка закрытой карточки без смены статуса (переименование) — следы цикла на месте
        var edited = _sut.Update(task.Id, new UpdateTaskRequest(Title: "переименовали"))!;

        edited.CompletionDelivered.Should().BeTrue();
        edited.ClaudeResult.Should().Be("success");
        edited.ClaudeStartedAt.Should().NotBeNull("Done→Done — не переоткрытие, пару не трогаем");
    }

    [Fact]
    public void Update_TodoВInProgress_НеТрогаетДоставкуИРезультатХода()
    {
        var task = _sut.Create(null, "u", new CreateTaskRequest("t"));
        _sut.MarkClaudeStarted(task.Id, "sess-1", DateTime.UtcNow);
        _sut.MarkClaudeResult(task.Id, "success");
        _sut.TryMarkCompletionDelivered(task.Id); // искусственное состояние: флаг без Done

        // Сброс принадлежит уходу из Done, а не любой смене статуса: незакрытая задача — не переоткрытие
        var moved = _sut.Update(task.Id, new UpdateTaskRequest(Status: TaskItemStatus.InProgress))!;

        moved.CompletionDelivered.Should().BeTrue();
        moved.ClaudeResult.Should().Be("success");
        moved.ClaudeStartedAt.Should().NotBeNull("todo→inProgress — не переоткрытие, пару не трогаем");
    }

    // Расследование 88444536, п.2: повторный tasks_complete по Done-карточке не обязан затирать
    // первый итог — новый текст дописывается датированным блоком «Дополнение».
    [Fact]
    public void Update_ПовторныйДокладПоDoneКарточке_ДописываетДополнениеАНеЗатирает()
    {
        var task = _sut.Create(null, "u", new CreateTaskRequest("t"));
        _sut.Update(task.Id, new UpdateTaskRequest(
            Status: TaskItemStatus.Done, ResultMarkdown: "первый итог"));

        var again = _sut.Update(task.Id, new UpdateTaskRequest(
            Status: TaskItemStatus.Done, ResultMarkdown: "второй итог"), isAgentCall: true)!;

        again.ResultMarkdown.Should().StartWith("первый итог");
        again.ResultMarkdown.Should().Contain("Дополнение (");
        again.ResultMarkdown.Should().Contain("второй итог");
    }

    // Минор 2 ревью b6c2bca9: ретрай того же tasks_complete (тот же текст после сбоя доставки)
    // не должен плодить второй такой же блок «Дополнение».
    [Fact]
    public void Update_ПовторныйДокладТемЖеТекстом_НеДублируетДополнение()
    {
        var task = _sut.Create(null, "u", new CreateTaskRequest("t"));
        _sut.Update(task.Id, new UpdateTaskRequest(
            Status: TaskItemStatus.Done, ResultMarkdown: "первый итог"));
        var supplemented = _sut.Update(task.Id, new UpdateTaskRequest(
            Status: TaskItemStatus.Done, ResultMarkdown: "второй итог"), isAgentCall: true)!;
        // Update возвращает живой экземпляр — снимок строки до ретрая, иначе сравниваем объект с самим собой
        var supplementedText = supplemented.ResultMarkdown;

        var retry = _sut.Update(task.Id, new UpdateTaskRequest(
            Status: TaskItemStatus.Done, ResultMarkdown: "второй итог"), isAgentCall: true)!;

        retry.ResultMarkdown.Should().Be(supplementedText,
            "тот же текст повторно — последний блок уже он и есть, второй не дописываем");

        // Другой текст дописывается как прежде (идемпотентность не подменяет собой разные доклады)
        var another = _sut.Update(task.Id, new UpdateTaskRequest(
            Status: TaskItemStatus.Done, ResultMarkdown: "третий итог"), isAgentCall: true)!;
        another.ResultMarkdown.Should().Contain("третий итог");
    }

    // Побочка сброса пары (отказ ревью b6c2bca9): ShouldAutoStart требует ClaudeStartedAt == null —
    // переоткрытая карточка со старым сроком ушла бы в автозапуск без команды человека.
    // Просроченный срок закрытого цикла снимается вместе с прочими его следами.
    [Fact]
    public void Update_ПереоткрытиеИзDone_СнимаетСтарыйСрок()
    {
        var task = _sut.Create(null, "u", new CreateTaskRequest("срочная доработка",
            Assignee: TaskItemAssignee.Claude, DueDate: "2026-10-25", DueTime: "12:00"));
        _sut.MarkClaudeStarted(task.Id, "sess-1", DateTime.UtcNow);
        _sut.MarkClaudeResult(task.Id, "success");
        _sut.Update(task.Id, new UpdateTaskRequest(Status: TaskItemStatus.Done));

        var reopened = _sut.Update(task.Id, new UpdateTaskRequest(Status: TaskItemStatus.Todo))!;

        reopened.DueDate.Should().BeNull("срок закрытого цикла — запись прошлого цикла, не команда автозапуска");
        reopened.DueTime.Should().BeNull();
    }

    // Новый срок в том же запросе — явное намерение человека: его не трогаем
    // (автозапуск по нему — его собственная команда).
    [Fact]
    public void Update_ПереоткрытиеИзDone_СНовымСроком_СохраняетЕго()
    {
        var task = _sut.Create(null, "u", new CreateTaskRequest("доработка",
            Assignee: TaskItemAssignee.Claude, DueDate: "2026-10-25", DueTime: "12:00"));
        _sut.Update(task.Id, new UpdateTaskRequest(Status: TaskItemStatus.Done, ResultMarkdown: "итог"));

        var reopened = _sut.Update(task.Id, new UpdateTaskRequest(
            Status: TaskItemStatus.Todo, DueDate: "2026-12-01", DueTime: "09:00"))!;

        reopened.DueDate.Should().Be("2026-12-01");
        reopened.DueTime.Should().Be("09:00");
    }

    // Н-1 дельта-ревью 099c6689: код (req.DueDate is null) снимает ЛЮБОЙ срок закрытого цикла,
    // дата ни с чем не сверяется; прежний тест брал просроченную дату и проходил при обоих
    // формулировках правила. Здесь фактическое правило зафиксировано на будущем сроке:
    // без dueDate в запросе он снят (при «только просроченном» — остался бы и вернулся
    // в календарь/утренний бриф на переоткрытой карточке), явный срок в запросе — сохранён.
    [Fact]
    public void Update_ПереоткрытиеИзDone_СнимаетЛюбойСрокЗакрытогоЦикла()
    {
        // Карточка с будущим сроком закрыта досрочно
        var futureDue = _sut.Create(null, "u", new CreateTaskRequest("доработка",
            Assignee: TaskItemAssignee.Claude, DueDate: "2027-01-15", DueTime: "09:00"));
        _sut.Update(futureDue.Id, new UpdateTaskRequest(Status: TaskItemStatus.Done, ResultMarkdown: "итог"));

        var cleared = _sut.Update(futureDue.Id, new UpdateTaskRequest(Status: TaskItemStatus.Todo))!;

        cleared.DueDate.Should().BeNull("снимается любой срок закрытого цикла — дата не сверяется");
        cleared.DueTime.Should().BeNull();

        // Явный срок в том же запросе — намерение человека, оно и сохранится
        var explicitDue = _sut.Create(null, "u", new CreateTaskRequest("доработка",
            Assignee: TaskItemAssignee.Claude, DueDate: "2027-01-15", DueTime: "09:00"));
        _sut.Update(explicitDue.Id, new UpdateTaskRequest(Status: TaskItemStatus.Done, ResultMarkdown: "итог"));

        var kept = _sut.Update(explicitDue.Id, new UpdateTaskRequest(
            Status: TaskItemStatus.Todo, DueDate: "2027-02-01", DueTime: "10:00"))!;

        kept.DueDate.Should().Be("2027-02-01");
        kept.DueTime.Should().Be("10:00");
    }

    [Fact]
    public void Update_ЧеловекПравитИтогНаDoneКарточке_ЗатираетКакПрежде()
    {
        var task = _sut.Create(null, "u", new CreateTaskRequest("t"));
        _sut.Update(task.Id, new UpdateTaskRequest(
            Status: TaskItemStatus.Done, ResultMarkdown: "первый итог"));

        // Человеческий путь (UI-форма) — прямая запись: что вписано, то и сохранено
        var edited = _sut.Update(task.Id, new UpdateTaskRequest(ResultMarkdown: "исправленный итог"))!;

        edited.ResultMarkdown.Should().Be("исправленный итог");
    }

    [Fact]
    public void Update_ПереходВReviewБезШагов_Отклонена()
    {
        var task = _sut.Create(null, "u", new CreateTaskRequest("баг", Kind: TaskKind.Defect));

        var reviewCol = new BoardColumn { Role = "review" };
        var act = () => _sut.Update(task.Id, new UpdateTaskRequest(Title: "переименовали"),
            effectiveColumn: reviewCol);

        act.Should().Throw<InvalidOperationException>()
            .WithMessage("*Repro.Steps*");
    }

    [Fact]
    public void SpawnNext_РегулярныйДефект_ПереноситВид()
    {
        var task = _sut.Create(null, "u", new CreateTaskRequest("регулярный баг",
            DueDate: "2026-07-01", Kind: TaskKind.Defect,
            Repro: new DefectRepro { Steps = "шаги" },
            Recurrence: new TaskRecurrence { Type = TaskRecurrenceType.Daily }));
        _sut.Update(task.Id, new UpdateTaskRequest(
            Status: TaskItemStatus.Done, Outcome: DefectOutcome.ClosedWithoutCheck));

        var next = _sut.SpawnNextOccurrence(_sut.GetById(task.Id)!);

        next.Should().NotBeNull();
        next!.Kind.Should().Be(TaskKind.Defect);
        next.Repro!.Steps.Should().Be("шаги");
        // Verification/Outcome — разовый вердикт закрытого экземпляра, не переносится
        next.Verification.Should().BeNull();
        next.Outcome.Should().BeNull();
    }

    // Сторож: TaskItemStatus — ровно три значения (см. также DefectRulesTests, тот же контракт)
    [Fact]
    public void TaskItemStatus_РовноТриЗначения()
    {
        Enum.GetValues(typeof(TaskItemStatus)).Length.Should().Be(3);
    }

    // Сторож: инвариант закрытого дефекта — Done ⇒ Verification != null ИЛИ Outcome == ClosedWithoutCheck
    [Fact]
    public void ЗакрытыйДефект_БезВердиктаИБезИсхода_НевозможенЧерезUpdate()
    {
        var task = _sut.Create(null, "u", new CreateTaskRequest("баг", Kind: TaskKind.Defect));

        var act = () => _sut.Update(task.Id, new UpdateTaskRequest(Status: TaskItemStatus.Done));

        act.Should().Throw<InvalidOperationException>();
        _sut.GetById(task.Id)!.Status.Should().NotBe(TaskItemStatus.Done);
    }

    // ─── DroppedByHumanAt (волна 1 team-blocker-honest, дефект f3965801) ─────────
    // После снятия человеком по карточке блокера поздний tasks_complete не должен
    // переписывать Status/Outcome — иначе задача выглядит штатно выполненной с
    // отчётом исполнителя (находка живой приёмки: штатный tasks_complete затирал
    // пометку снятия через пять минут после клика «снять»). ResultMarkdown исполнителя
    // дописывается к пометке снятия отдельной строкой, чтобы не потерять его работу.
    // Мутация для проверки: убрать защиту в TaskManager.Update (ветка DroppedByHumanAt)
    // — тест Update_ПослеСнятияНеТрогаетStatusИOutcomeДокладываетИсполнителяОтдельнойСтрокой
    // сразу падает на StatusChanged и OutcomeChanged.

    [Fact]
    public void MarkDroppedByHuman_СтавитМеткуИСдвигаетUpdatedAt()
    {
        var task = _sut.Create(null, "u", new CreateTaskRequest("drop"));
        var before = task.UpdatedAt;

        var marked = _sut.MarkDroppedByHuman(task.Id, DateTime.UtcNow);

        marked.Should().NotBeNull();
        marked!.DroppedByHumanAt.Should().NotBeNull();
        marked.UpdatedAt.Should().BeOnOrAfter(before);
        _sut.GetById(task.Id)!.DroppedByHumanAt.Should().NotBeNull();
    }

    [Fact]
    public void Update_ПослеСнятияНеТрогаетStatusИOutcomeДокладываетИсполнителяОтдельнойСтрокой()
    {
        var task = _sut.Create(null, "u", new CreateTaskRequest("dropped"));
        // Штаб снял задачу: Update(Status=Done, ResultMarkdown=reason, Outcome=ClosedWithoutCheck)
        // + MarkDroppedByHuman — имитируем реальный DropSubtaskAsync.
        _sut.Update(task.Id, new UpdateTaskRequest(
            Status: TaskItemStatus.Done,
            ResultMarkdown: "Снято решением человека по карточке остановки (drop).",
            Outcome: DefectOutcome.ClosedWithoutCheck));
        _sut.MarkDroppedByHuman(task.Id, DateTime.UtcNow);
        var snapshot = _sut.GetById(task.Id)!;
        snapshot.Status.Should().Be(TaskItemStatus.Done);
        snapshot.Outcome.Should().Be(DefectOutcome.ClosedWithoutCheck);
        var originalResultMarkdown = snapshot.ResultMarkdown;

        // Поздний tasks_complete от исполнителя: Status=Done, свой ResultMarkdown,
        // свой Outcome. По ТЗ: Status/Outcome не меняются, ResultMarkdown дописывается.
        _sut.Update(task.Id, new UpdateTaskRequest(
            Status: TaskItemStatus.Done,
            ResultMarkdown: "Исполнитель успел сделать A, B, C.",
            Outcome: DefectOutcome.ClosedWithoutCheck));

        var after = _sut.GetById(task.Id)!;
        after.Status.Should().Be(TaskItemStatus.Done, "пометка снятия сильнее позднего доклада");
        after.Outcome.Should().Be(DefectOutcome.ClosedWithoutCheck, "Outcome тоже не переписывается");
        after.ResultMarkdown.Should().Contain(originalResultMarkdown);
        after.ResultMarkdown.Should().Contain("Исполнитель успел сделать A, B, C.");
        after.ResultMarkdown.Should().Contain("Доклад исполнителя после снятия");
    }

    [Fact]
    public void Update_ПослеСнятияАгентскийПутьОтказываетВнятно()
    {
        // Агентский путь (MCP tasks_complete/tasks_update от исполнителя): защита от
        // затирания снятой задачи — внятный InvalidOperationException вместо молчаливого
        // 200 OK (находка фикс-волны 4: человек не понимал, почему задача не закрылась
        // по tasks_complete после клика «снять»). Мутация для проверки: убрать
        // throw в TaskManager.Update (ветка isAgentCall && DroppedByHumanAt != null) —
        // метод отдаст Done без ошибки, тест упадёт на ShouldThrow<InvalidOperationException>().
        var task = _sut.Create(null, "u", new CreateTaskRequest("dropped"));
        _sut.Update(task.Id, new UpdateTaskRequest(Status: TaskItemStatus.Done, Outcome: DefectOutcome.ClosedWithoutCheck));
        _sut.MarkDroppedByHuman(task.Id, DateTime.UtcNow);

        var act = () => _sut.Update(task.Id,
            new UpdateTaskRequest(Status: TaskItemStatus.Done, ResultMarkdown: "Исполнитель хочет закрыть"),
            isAgentCall: true);

        act.Should().Throw<InvalidOperationException>()
            .WithMessage("*снята человеком*");
        _sut.GetById(task.Id)!.Status.Should().Be(TaskItemStatus.Done,
            "после отказа статус остаётся от штаба");
    }

    [Fact]
    public void Update_ПослеСнятияЧеловекМожетВернутьВРаботу()
    {
        // Человеческий путь (HTTP PUT): человек перетащил карточку обратно в «В работе».
        // Пометка DroppedByHumanAt снимается, статус применяется штатно — иначе человек
        // не мог бы реабилитировать задачу после снятия (находка фикс-волны 4).
        var task = _sut.Create(null, "u", new CreateTaskRequest("dropped"));
        _sut.Update(task.Id, new UpdateTaskRequest(Status: TaskItemStatus.Done, Outcome: DefectOutcome.ClosedWithoutCheck));
        _sut.MarkDroppedByHuman(task.Id, DateTime.UtcNow);

        _sut.Update(task.Id, new UpdateTaskRequest(Status: TaskItemStatus.InProgress),
            isAgentCall: false);

        var after = _sut.GetById(task.Id)!;
        after.Status.Should().Be(TaskItemStatus.InProgress,
            "человек вправе вернуть снятую задачу в работу — иначе она навечно в Done");
        after.DroppedByHumanAt.Should().BeNull(
            "пометка снята — задача снова активна, защита не нужна");
    }

    [Fact]
    public void Update_ПослеСнятияЧеловекОставившийВDoneНеСнимаетПометку()
    {
        // Граница: человек закрывает снятую задачу в Done ещё раз (редкий кейс — обычно
        // человек возвращает в работу). Пометка DroppedByHumanAt остаётся — задача
        // закрыта человеком, защита от позднего tasks_complete нужна.
        var task = _sut.Create(null, "u", new CreateTaskRequest("dropped"));
        _sut.Update(task.Id, new UpdateTaskRequest(Status: TaskItemStatus.Done, Outcome: DefectOutcome.ClosedWithoutCheck));
        _sut.MarkDroppedByHuman(task.Id, DateTime.UtcNow);

        _sut.Update(task.Id, new UpdateTaskRequest(Status: TaskItemStatus.Done),
            isAgentCall: false);

        var after = _sut.GetById(task.Id)!;
        after.Status.Should().Be(TaskItemStatus.Done);
        after.DroppedByHumanAt.Should().NotBeNull(
            "пометка остаётся — задача закрыта человеком, защита от позднего tasks_complete нужна");
    }

    [Fact]
    public void Update_БезСнятияПоведениеПрежнее()
    {
        // Контроль: на обычной задаче защита не мешает — Status меняется штатно.
        var task = _sut.Create(null, "u", new CreateTaskRequest("normal"));
        task.DroppedByHumanAt.Should().BeNull();

        _sut.Update(task.Id, new UpdateTaskRequest(Status: TaskItemStatus.Done));

        _sut.GetById(task.Id)!.Status.Should().Be(TaskItemStatus.Done);
    }

    // ─── Фича: валидация полей (режим «Исполнение фичи») ─────────────────────
    // Эпик фичи — задача с Role=feature; задачи фичи ссылаются на него через FeatureId.
    // Валидация fail-closed в TaskManager.ValidateFeatureFields: role/verdict только из
    // списков, featureId — на живой эпик того же владельца, reviewOf — на задачи той же
    // фичи и того же владельца, role=feature не совмещается с personaId.

    private TaskItem CreateEpic(string ownerId, string title = "эпик фичи") =>
        _sut.Create(null, ownerId, new CreateTaskRequest(title, Role: TaskRoles.Feature));

    [Fact]
    public void Create_ФичаСуществует_FeatureIdУказываетНаНеё_Принята()
    {
        var epic = CreateEpic("u");

        var task = _sut.Create(null, "u", new CreateTaskRequest("шаг",
            FeatureId: epic.Id, Role: TaskRoles.Step, StepRef: "B1", Lane: "бэк"));

        task.FeatureId.Should().Be(epic.Id);
        task.Role.Should().Be(TaskRoles.Step);
        task.StepRef.Should().Be("B1");
        task.Lane.Should().Be("бэк");
    }

    [Fact]
    public void Create_ЧужойВладелецЭпика_Отказ()
    {
        var epic = CreateEpic("u1");

        var act = () => _sut.Create(null, "u2", new CreateTaskRequest("шаг", FeatureId: epic.Id));

        act.Should().Throw<InvalidOperationException>().WithMessage("*другому владельцу*");
    }

    [Fact]
    public void Create_FeatureIdНаЗадачуБезРолиFeature_Отказ()
    {
        _sut.Create(null, "u", new CreateTaskRequest("обычная", Id: "not-epic"));

        var act = () => _sut.Create(null, "u", new CreateTaskRequest("шаг", FeatureId: "not-epic"));

        act.Should().Throw<InvalidOperationException>().WithMessage("*не эпик фичи*");
    }

    [Fact]
    public void Create_FeatureIdНаНесуществующуюЗадачу_Отказ()
    {
        var act = () => _sut.Create(null, "u", new CreateTaskRequest("шаг", FeatureId: "ghost-epic"));

        act.Should().Throw<InvalidOperationException>().WithMessage("*Фича не найдена*");
    }

    [Fact]
    public void Create_RoleFeatureСПерсоной_Отказ()
    {
        var act = () => _sut.Create(null, "u", new CreateTaskRequest("эпик",
            Role: TaskRoles.Feature, PersonaId: "prs-1"));

        act.Should().Throw<InvalidOperationException>().WithMessage("*не запускается исполнителем*");
    }

    [Fact]
    public void Create_RoleНеИзСписка_ОтказСоСписком()
    {
        var act = () => _sut.Create(null, "u", new CreateTaskRequest("t", Role: "bogus"));

        act.Should().Throw<InvalidOperationException>()
            .WithMessage("*Недопустимая роль*")
            .WithMessage("*" + TaskRoles.Feature + "*");
    }

    // Минор 2: пара к Create_RoleНеИзСписка. Валидация role ловит НЕВАЛИДНОЕ значение и при
    // UPDATE — через effective-state (req ?? task) в ValidateFeatureFields, а не только при
    // создании. Создаём валидную задачу (без роли), обновляем с role="banana" (вне TaskRoles.All)
    // → отказ с тем же сообщением, что и Create.
    [Fact]
    public void Update_RoleНеИзСписка_ОтказСоСписком()
    {
        var task = _sut.Create(null, "u", new CreateTaskRequest("t"));

        var act = () => _sut.Update(task.Id, new UpdateTaskRequest(Role: "banana"));

        act.Should().Throw<InvalidOperationException>()
            .WithMessage("*Недопустимая роль*")
            .WithMessage("*" + TaskRoles.Feature + "*");
    }

    // Доработка P2-1, пункт 4 (находка R-P2-1 M4): interview — серверная роль. Внешние двери
    // (MCP/REST Create и смена роли через Update) её отклоняют: роли нет в TaskRoles.All, а enum
    // MCP tasks_create производен от All и не расширен (страхует TasksToolsetDefectTests).
    // Серверный путь (allowServerRoles) создаёт interview-задачу — валидируемый, не обход.
    [Fact]
    public void Create_InterviewВнешнимПутом_Отказ()
    {
        TaskRoles.All.Should().NotContain(TaskRoles.Interview, "enum MCP производен от All — не расширен");
        TaskRoles.ServerOnly.Should().Contain(TaskRoles.Interview);
        TaskRoles.AllInternal.Should().Contain(TaskRoles.Interview);

        var epic = CreateEpic("u");
        var act = () => _sut.Create(null, "u", new CreateTaskRequest("интервью",
            FeatureId: epic.Id, Role: TaskRoles.Interview));

        act.Should().Throw<InvalidOperationException>().WithMessage("*Недопустимая роль*");
    }

    [Fact]
    public void Update_СменаРолиНаInterview_Отказ()
    {
        var epic = CreateEpic("u");
        var task = _sut.Create(null, "u", new CreateTaskRequest("шаг",
            FeatureId: epic.Id, Role: TaskRoles.Step));

        var act = () => _sut.Update(task.Id, new UpdateTaskRequest(Role: TaskRoles.Interview));

        act.Should().Throw<InvalidOperationException>().WithMessage("*Недопустимая роль*");
    }

    // ─── P2-4: plan-задачу штаб-фичи пишет только RecordStaffPlan (жёсткий гейт) ─────────
    // Публичные двери (MCP/REST Create/Update/Complete) не могут создать/превратить задачу
    // в role=plan у эпика, чей маршрут ведёт план штабом, не могут писать ей PlanSteps и
    // не могут снять её вердиктом withdrawn. Единственный писатель — RecordStaffPlan
    // (внутренний путь, флаг staffPlanWriter; снаружи не выставляется). Область гейта —
    // только штабной маршрут: builtin-team ИЛИ у этапа plan ЯВНО Executor="staff".

    // Штаб-фича: эпик с маршрутом, где план ведёт штаб. По умолчанию — пресет builtin-team
    // (в том числе старый маршрут без поля Executor: TemplateId — признак штаба).
    // stageExecutor — сырое поле Executor этапа plan: "staff" (явный штаб из другого
    // шаблона), "task" (режим задачи — гейта нет), null — поля нет (гейта нет).
    private TaskItem CreateStaffEpic(string ownerId, string templateId = "builtin-team",
        string? stageExecutor = null)
    {
        var epic = CreateEpic(ownerId);
        epic.Workflow = new FeatureWorkflow
        {
            TemplateId = templateId,
            Scope = "global",
            Stages =
            [
                new RouteStage { Id = "plan", Role = TaskRoles.Plan, Executor = stageExecutor },
                new RouteStage { Id = "step", Role = TaskRoles.Step, After = ["plan"] },
            ],
            ConfirmedVersion = 1,
            ConfirmedAt = DateTime.UtcNow,
        };
        return epic;
    }

    [Fact]
    public void Create_PlanУШтабнойФичи_Отказ()
    {
        var epic = CreateStaffEpic("u");

        var act = () => _sut.Create(null, "u", new CreateTaskRequest("план",
            FeatureId: epic.Id, Role: TaskRoles.Plan,
            PlanSteps: [new PlannedStep { StepRef = "B1", Title = "шаг" }]));

        act.Should().Throw<InvalidOperationException>().WithMessage("*только штаб*");
    }

    [Fact]
    public void Create_PlanУШтабнойФичиЯвныйStaff_Отказ()
    {
        // Проектный форк шаблона: TemplateId ≠ builtin-team, но у этапа plan ЯВНО
        // Executor="staff" — гейт работает и по второму условию области.
        var epic = CreateStaffEpic("u", "fork-team", WorkflowStageExecutors.Staff);

        var act = () => _sut.Create(null, "u", new CreateTaskRequest("план",
            FeatureId: epic.Id, Role: TaskRoles.Plan));

        act.Should().Throw<InvalidOperationException>().WithMessage("*только штаб*");
    }

    [Fact]
    public void Update_РольВPlanУШтабной_Отказ()
    {
        var epic = CreateStaffEpic("u");
        var task = _sut.Create(null, "u", new CreateTaskRequest("шаг",
            FeatureId: epic.Id, Role: TaskRoles.Step, StepRef: "B1"));

        var act = () => _sut.Update(task.Id, new UpdateTaskRequest(Role: TaskRoles.Plan));

        act.Should().Throw<InvalidOperationException>().WithMessage("*только штаб*");
        _sut.GetById(task.Id)!.Role.Should().Be(TaskRoles.Step, "отказ до мутации: карточка цела");
    }

    [Fact]
    public void Update_ПереносВШтабнуюФичу_Отказ()
    {
        var обычная = CreateEpic("u", "обычная фича");
        var штаб = CreateStaffEpic("u");
        var план = CreatePlan("u", обычная.Id, "B1");

        // Перенос plan-задачи в штабную фичу — превращение в plan-задачу штаба.
        var act = () => _sut.Update(план.Id, new UpdateTaskRequest(FeatureId: штаб.Id));

        act.Should().Throw<InvalidOperationException>().WithMessage("*только штаб*");
        _sut.GetById(план.Id)!.FeatureId.Should().Be(обычная.Id, "отказ до мутации: карточка цела");
    }

    [Fact]
    public void Update_ПереносАртефактаШтабаВОбычнуюФичу_Отказ()
    {
        // Доработка P2-4: plan-артефакт, который ПИСАЛ штаб, привязан к своей фиче. Гейт
        // выше смотрит только на целевую фичу — нештабная цель его не запирает, поэтому
        // перенос отклоняется по ИСХОДНОЙ фиче.
        var штаб = CreateStaffEpic("u");
        var обычная = CreateEpic("u", "обычная фича");
        var артефакт = _sut.RecordStaffPlan(штаб.Id, "план-1", 1,
            [new PlannedStep { StepRef = "B1", Title = "шаг" }]);
        артефакт!.Role.Should().Be(TaskRoles.Plan, "внутренний писатель гейт не запирает");

        var act = () => _sut.Update(артефакт.Id, new UpdateTaskRequest(FeatureId: обычная.Id));

        act.Should().Throw<InvalidOperationException>().WithMessage("*привязана к своей фиче*");
        _sut.GetById(артефакт.Id)!.FeatureId.Should().Be(штаб.Id, "отказ до мутации: карточка цела");
        артефакт.PlanSteps!.Single().StepRef.Should().Be("B1", "отказ до мутации: шаги целы");
    }

    [Fact]
    public void Update_СнятиеПривязкиАртефактаШтаба_Отказ()
    {
        // Доработка P2-4: снятие привязки (FeatureId="") — тоже перенос, отклоняется.
        var штаб = CreateStaffEpic("u");
        var артефакт = _sut.RecordStaffPlan(штаб.Id, "план-1", 1,
            [new PlannedStep { StepRef = "B1", Title = "шаг" }]);
        артефакт!.Role.Should().Be(TaskRoles.Plan, "внутренний писатель гейт не запирает");

        var act = () => _sut.Update(артефакт.Id, new UpdateTaskRequest(FeatureId: ""));

        act.Should().Throw<InvalidOperationException>().WithMessage("*привязана к своей фиче*");
        _sut.GetById(артефакт.Id)!.FeatureId.Should().Be(штаб.Id, "отказ до мутации: карточка цела");
        артефакт.PlanSteps!.Single().StepRef.Should().Be("B1", "отказ до мутации: шаги целы");
    }

    [Fact]
    public void Update_ПереносОбычногоПлана_Разрешено()
    {
        // Доработка P2-4: переносы обычных планов (исходная фича не штабная) не запрещены.
        var A = CreateEpic("u", "фича A");
        var B = CreateEpic("u", "фича B");
        var план = CreatePlan("u", A.Id, "B1");

        var обновлённая = _sut.Update(план.Id, new UpdateTaskRequest(FeatureId: B.Id));

        обновлённая!.FeatureId.Should().Be(B.Id);
    }

    [Fact]
    public void Update_PlanStepsНаАртефакте_Отказ()
    {
        var epic = CreateStaffEpic("u");
        var артефакт = _sut.RecordStaffPlan(epic.Id, "план-1", 1,
            [new PlannedStep { StepRef = "B1", Title = "шаг" }]);
        артефакт!.Role.Should().Be(TaskRoles.Plan, "внутренний писатель гейт не запирает");

        // Пустой список — тоже запись (снятие шагов артефакта).
        var act = () => _sut.Update(артефакт.Id, new UpdateTaskRequest(
            PlanSteps: [new PlannedStep { StepRef = "F1", Title = "другой шаг" }]));

        act.Should().Throw<InvalidOperationException>().WithMessage("*только штаб*");
        артефакт.PlanSteps!.Single().StepRef.Should().Be("B1", "отказ до мутации: шаги целы");
    }

    [Fact]
    public void Complete_СнятьАртефакт_Отказ()
    {
        var epic = CreateStaffEpic("u");
        var артефакт = _sut.RecordStaffPlan(epic.Id, "план-1", 1,
            [new PlannedStep { StepRef = "B1", Title = "шаг" }]);

        // tasks_complete (MCP) и PUT (REST) приходят в TaskManager.Update тем же запросом:
        // Status=Done + вердикт withdrawn.
        var act = () => _sut.Update(артефакт!.Id, new UpdateTaskRequest(
            Status: TaskItemStatus.Done,
            Verification: new TaskVerification
            {
                Verdict = TaskVerdicts.Withdrawn,
                Notes = "план не нужен",
            }));

        act.Should().Throw<InvalidOperationException>().WithMessage("*только штаб*");
        артефакт!.Verification.Should().BeNull("отказ до мутации: вердикт не поставлен");
    }

    [Fact]
    public void Update_РешениеЧерезПоля_НеПишется()
    {
        // S-AP: единственный писатель решения — DecideStageResult. Тело запроса с полем
        // решения не несёт его в TaskManager: у DTO нет такого свойства (десериализация
        // отбрасывает неизвестное поле; reflection-тест — ЗапросыНеНесутПоляРешения
        // в StageDecisionTests).
        var json = """
            {"stageDecision":{"version":1,"state":"approved","by":"агент"}}
            """;
        var req = JsonSerializer.Deserialize<UpdateTaskRequest>(json,
            new JsonSerializerOptions(JsonSerializerDefaults.Web));

        req.Should().NotBeNull();
        typeof(UpdateTaskRequest).GetProperties()
            .Should().NotContain(p => p.Name.Contains("Decision", StringComparison.OrdinalIgnoreCase),
                "UpdateTaskRequest не несёт полей решения");

        var epic = CreateEpic("u");
        var task = _sut.Create(null, "u", new CreateTaskRequest("шаг",
            FeatureId: epic.Id, Role: TaskRoles.Step));
        _sut.Update(task.Id, req!);

        _sut.GetById(task.Id)!.StageDecision.Should().BeNull("поле решения отброшено на двери");
    }

    [Fact]
    public void Create_PlanУФичиСExecutorTask_Разрешено()
    {
        // Режим Executor="task": план ведёт задача-исполнитель — гейта нет.
        var epic = CreateStaffEpic("u", "builtin-full-cycle", WorkflowStageExecutors.Task);

        var план = _sut.Create(null, "u", new CreateTaskRequest("план",
            FeatureId: epic.Id, Role: TaskRoles.Plan,
            PlanSteps: [new PlannedStep { StepRef = "B1", Title = "шаг" }]));

        план.Role.Should().Be(TaskRoles.Plan);
        план.PlanSteps.Should().HaveCount(1);
    }

    [Fact]
    public void Create_PlanУШтабнойФичиЯвныйTask_Разрешено()
    {
        // Доработка P2-4: ЯВНЫЙ Executor="task" этапа plan решает раньше признака шаблона —
        // у builtin-team план заводится задачей, гейт не срабатывает. Fallback по TemplateId
        // остаётся только для маршрутов без поля Executor (старые builtin-team до v2).
        var epic = CreateStaffEpic("u", "builtin-team", WorkflowStageExecutors.Task);

        var план = _sut.Create(null, "u", new CreateTaskRequest("план",
            FeatureId: epic.Id, Role: TaskRoles.Plan,
            PlanSteps: [new PlannedStep { StepRef = "B1", Title = "шаг" }]));

        план.Role.Should().Be(TaskRoles.Plan);
        план.PlanSteps.Should().HaveCount(1);
    }

    [Fact]
    public void Create_PlanВОбычнойФиче_Разрешено()
    {
        // Маршрут builtin-full-cycle без поля Executor: план по-прежнему заводят задачей —
        // гейт не расширяется на маршруты без явного штабного признака.
        var epic = CreateStaffEpic("u", "builtin-full-cycle");

        var план = _sut.Create(null, "u", new CreateTaskRequest("план",
            FeatureId: epic.Id, Role: TaskRoles.Plan,
            PlanSteps: [new PlannedStep { StepRef = "B1", Title = "шаг" }]));

        план.Role.Should().Be(TaskRoles.Plan);
        план.PlanSteps.Should().HaveCount(1);
    }

    [Fact]
    public void Create_ДефектВШтабнойФиче_РольQa_Разрешено()
    {
        // Дефекты не задеты: автоназначенная роль дефекта qa (CreateInternal, блок
        // «Дефект внутри фичи») маршрутом не режется — гейт смотрит только на role=plan.
        var epic = CreateStaffEpic("u");

        var дефект = _sut.Create(null, "u", new CreateTaskRequest("баг",
            FeatureId: epic.Id, Kind: TaskKind.Defect));

        дефект.Kind.Should().Be(TaskKind.Defect);
        дефект.Role.Should().Be(TaskRoles.Qa, "роль дефекта проставляется сервером");
    }

    [Fact]
    public void Create_InterviewСервернымПутом_ПринимаетсяТолькоСФичей()
    {
        var epic = CreateEpic("u");
        var interview = _sut.Create(null, "u", new CreateTaskRequest("интервью",
            FeatureId: epic.Id, Role: TaskRoles.Interview), allowServerRoles: true);

        interview.Role.Should().Be(TaskRoles.Interview);
        interview.FeatureId.Should().Be(epic.Id);

        // Интервью — роль, привязанная к фиче: серверный путь без featureId отклоняется
        // (fail-closed, тот же валидатор, что и у внешних ролей).
        var act = () => _sut.Create(null, "u", new CreateTaskRequest("интервью",
            Role: TaskRoles.Interview), allowServerRoles: true);
        act.Should().Throw<InvalidOperationException>().WithMessage("*требует featureId*");
    }

    [Fact]
    public void Create_VerdictНеИзСписка_Отказ()
    {
        var act = () => _sut.Create(null, "u", new CreateTaskRequest("t",
            Verification: new TaskVerification { Verdict = "bogus" }));

        act.Should().Throw<InvalidOperationException>().WithMessage("*Недопустимый вердикт*");
    }

    [Fact]
    public void Create_ReviewOfНаЗадакуДругойФичи_Отказ()
    {
        var epicA = CreateEpic("u", "фича A");
        var epicB = CreateEpic("u", "фича B");
        var inB = _sut.Create(null, "u", new CreateTaskRequest("шаг B",
            FeatureId: epicB.Id, Role: TaskRoles.Step));

        var act = () => _sut.Create(null, "u", new CreateTaskRequest("ревью",
            FeatureId: epicA.Id, Role: TaskRoles.Review, ReviewOf: [inB.Id]));

        act.Should().Throw<InvalidOperationException>().WithMessage("*из другой фичи*");
    }

    [Fact]
    public void Create_ReviewOfНаЗадакуЧужогоВладельца_Отказ()
    {
        var epicA = CreateEpic("u1", "фича A");
        var inA = _sut.Create(null, "u1", new CreateTaskRequest("шаг A",
            FeatureId: epicA.Id, Role: TaskRoles.Step));

        var act = () => _sut.Create(null, "u2", new CreateTaskRequest("ревью", ReviewOf: [inA.Id]));

        act.Should().Throw<InvalidOperationException>().WithMessage("*другому владельцу*");
    }

    [Fact]
    public void Create_ПоляФичиВалидны_Принята()
    {
        var epic = CreateEpic("u");
        var step = _sut.Create(null, "u", new CreateTaskRequest("шаг",
            FeatureId: epic.Id, Role: TaskRoles.Step, StepRef: "B1", Lane: "бэк"));

        // Вердик живёт только у закрытой задачи (инвариант Create, шов 63a69b77 п.1) —
        // поэтому закрытое ревью создаём сразу Done.
        var review = _sut.Create(null, "u", new CreateTaskRequest("ревью",
            FeatureId: epic.Id, Role: TaskRoles.Review, ReviewOf: [step.Id],
            Status: TaskItemStatus.Done,
            Verification: new TaskVerification { Verdict = TaskVerdicts.Accepted, Notes = "принято" }));

        review.FeatureId.Should().Be(epic.Id);
        review.Role.Should().Be(TaskRoles.Review);
        review.ReviewOf.Should().BeEquivalentTo([step.Id]);
        review.Verification!.Verdict.Should().Be(TaskVerdicts.Accepted);
    }

    // Инвариант (шов Александра 63a69b77 п.1, замечание 7): вердикт — только у закрытой задачи.
    // Update при уходе из Done уже обнуляет Verification/Outcome; Create не должен принимать
    // вердикт при статусе ≠ Done. Мутация «убрать обнуление» краснит этот тест.
    [Fact]
    public void Create_ВердиктПриНеЗакрытойЗадаче_Обнуляется()
    {
        var open = _sut.Create(null, "u", new CreateTaskRequest("ревью",
            Status: TaskItemStatus.InProgress,
            Verification: new TaskVerification { Verdict = TaskVerdicts.Accepted, Notes = "проверка" }));

        open.Status.Should().Be(TaskItemStatus.InProgress);
        open.Verification.Should().BeNull();
        open.Outcome.Should().BeNull();

        // Другая половина инварианта: закрытая при создании — вердик сохранён (см.
        // Create_ПоляФичиВалидны_Принята), CompletedAt зафиксирован.
        var closed = _sut.Create(null, "u", new CreateTaskRequest("финал",
            Status: TaskItemStatus.Done,
            Verification: new TaskVerification { Verdict = TaskVerdicts.Accepted }));
        closed.Verification!.Verdict.Should().Be(TaskVerdicts.Accepted);
        closed.CompletedAt.Should().NotBeNull();
    }

    // Роли, привязанные к фиче (featureId обязателен): всё, кроме feature/cut/plan.
    // Выводим из TaskRoles, чтобы при добавлении роли список не расползался по тестам.
    private static string[] BoundRoles =>
        TaskRoles.All.Where(r => !TaskRoles.FeatureIdOptional.Contains(r)).ToArray();

    // ─── Дефект d0b2ff78: привязанная к фиче роль без featureId = «висяк» ─────────
    // Каждая роль из {step, rework, review, qa, final, merge, consult} требует featureId
    // (live эпик); featureId=null для не-привязанных ролей (feature/cut/plan) — валидно.

    [Fact]
    public void Create_ПривязаннаяРольБезFeatureId_Отказ()
    {
        foreach (var role in BoundRoles)
        {
            var act = () => _sut.Create(null, "u", new CreateTaskRequest("t", Role: role));
            act.Should().Throw<InvalidOperationException>()
                .WithMessage($"*Роль {role} требует featureId*",
                    $"роль {role} без featureId обязана быть отклонена fail-closed");
        }
    }

    [Fact]
    public void Create_ПривязаннаяРольСFeatureId_Принята()
    {
        var epic = CreateEpic("u");
        // rework требует reviewOf (fail-closed, §1): создаём ревью той же фичи, на которое
        // доработка будет ссылаться; прочие роли reviewOf не требуют (null).
        var review = _sut.Create(null, "u", new CreateTaskRequest("t",
            FeatureId: epic.Id, Role: TaskRoles.Review));
        foreach (var role in BoundRoles)
        {
            List<string>? reviewOf = role == TaskRoles.Rework ? [review.Id] : null;
            // merge-роль (Б-cl) требует принятого финала: финал в цикле создаём принятым
            // (Done + accepted) — он последний, поэтому гард merge (LastOrDefault) его видит.
            var req = new CreateTaskRequest("t",
                FeatureId: epic.Id, Role: role, ReviewOf: reviewOf);
            if (role == TaskRoles.Final)
                req = req with { Status = TaskItemStatus.Done,
                    Verification = new TaskVerification { Verdict = TaskVerdicts.Accepted } };
            var task = _sut.Create(null, "u", req);
            task.FeatureId.Should().Be(epic.Id);
            task.Role.Should().Be(role);
        }
    }

    // ─── Б-cl: гард role=merge (финал принят) ─────────────────────────────────────────────────
    // role=merge (создание; update — только при СМЕНЕ роли на merge) при фиче НЕ Ready
    // (финал не принят) → 400. Update merge-задачи без смены роли — гард не срабатывает.

    // 7a. tasks_create role=merge, финал НЕ принят ⇒ 400 с текстом.
    [Fact]
    public void Create_Merge_ФиналНеПринят_400()
    {
        var epic = CreateEpic("u");
        // Финал есть, но returned (не принят).
        _sut.Create(null, "u", new CreateTaskRequest("финал",
            FeatureId: epic.Id, Role: TaskRoles.Final, Status: TaskItemStatus.Done,
            Verification: new TaskVerification { Verdict = TaskVerdicts.Returned }));

        var act = () => _sut.Create(null, "u", new CreateTaskRequest("мерж",
            FeatureId: epic.Id, Role: TaskRoles.Merge));

        act.Should().Throw<InvalidOperationException>()
            .WithMessage("*Фича ещё не готова к мержу*")
            .WithMessage("*финал не принят*");
    }

    // 7b. tasks_create role=merge, финал принят ⇒ ок.
    [Fact]
    public void Create_Merge_ФиналПринят_Ок()
    {
        var epic = CreateEpic("u");
        _sut.Create(null, "u", new CreateTaskRequest("финал",
            FeatureId: epic.Id, Role: TaskRoles.Final, Status: TaskItemStatus.Done,
            Verification: new TaskVerification { Verdict = TaskVerdicts.Accepted }));

        var task = _sut.Create(null, "u", new CreateTaskRequest("мерж",
            FeatureId: epic.Id, Role: TaskRoles.Merge));

        task.Role.Should().Be(TaskRoles.Merge);
        task.FeatureId.Should().Be(epic.Id);
    }

    // 7c. update: смена роли НА merge при непринятом финале ⇒ гард.
    [Fact]
    public void Update_РольНаMerge_Гард()
    {
        var epic = CreateEpic("u");
        // Обычная задача фичи (роль step), финала нет.
        var step = _sut.Create(null, "u", new CreateTaskRequest("шаг",
            FeatureId: epic.Id, Role: TaskRoles.Step, StepRef: "Ш1"));

        var act = () => _sut.Update(step.Id, new UpdateTaskRequest(Role: TaskRoles.Merge));

        act.Should().Throw<InvalidOperationException>()
            .WithMessage("*Фича ещё не готова к мержу*");
    }

    // 7d. update merge-задачи БЕЗ смены роли И фичи ⇒ гард молчит, даже если финал НЕ принят.
    //     Мутация «гард на любом update merge» (убрать becameMerge/mergeMoved) красит: финал
    //     разпринят, а гард всё равно сработал бы.
    [Fact]
    public void Update_Merge_БезСменыРольИФичи_ГардМолчит()
    {
        var epic = CreateEpic("u");
        // Финал принят → merge-задачу можно создать.
        var final = _sut.Create(null, "u", new CreateTaskRequest("финал",
            FeatureId: epic.Id, Role: TaskRoles.Final, Status: TaskItemStatus.Done,
            Verification: new TaskVerification { Verdict = TaskVerdicts.Accepted }));
        var merge = _sut.Create(null, "u", new CreateTaskRequest("мерж",
            FeatureId: epic.Id, Role: TaskRoles.Merge));

        // «Разпринимаем» финал (verdict → returned): Status=Done, но вердикт не accepted → не принят.
        _sut.Update(final.Id, new UpdateTaskRequest(
            Verification: new TaskVerification { Verdict = TaskVerdicts.Returned }));

        // Update merge-задачи БЕЗ смены роли и фичи (только заголовок) — гард молчит,
        // хотя финал уже не принят: роль не стала merge, фича не перенесена.
        var updated = _sut.Update(merge.Id, new UpdateTaskRequest(Title: "мерж (правка)"));
        if (updated is null) throw new InvalidOperationException("Update merge-задачи вернул null");

        updated.Role.Should().Be(TaskRoles.Merge);
        updated.FeatureId.Should().Be(epic.Id);
    }

    // 7e. update merge-задачи: ПЕРЕНОС в другую фичу запрещён (целевая фича не Ready) ⇒ 400.
    [Fact]
    public void Update_Merge_ПереносВДругуюФичу_ФиналНеПринят_400()
    {
        var epicA = CreateEpic("u", "фича A");
        var epicB = CreateEpic("u", "фича B");
        _sut.Create(null, "u", new CreateTaskRequest("финал A",
            FeatureId: epicA.Id, Role: TaskRoles.Final, Status: TaskItemStatus.Done,
            Verification: new TaskVerification { Verdict = TaskVerdicts.Accepted }));
        var merge = _sut.Create(null, "u", new CreateTaskRequest("мерж",
            FeatureId: epicA.Id, Role: TaskRoles.Merge));

        var act = () => _sut.Update(merge.Id, new UpdateTaskRequest(FeatureId: epicB.Id));

        act.Should().Throw<InvalidOperationException>()
            .WithMessage("*Роль merge привязана к своей фиче*");
    }

    // 7f (П5). перенос merge-задачи в Ready-фичу тоже запрещён: иначе Done-merge из A объявил бы B
    //     смерженной чужой задачей. Мутация «снять запрет (mergeMoved)» красит.
    [Fact]
    public void Update_Merge_ПереносВReadyФичу_400()
    {
        var epicA = CreateEpic("u", "фича A");
        var epicB = CreateEpic("u", "фича B");
        _sut.Create(null, "u", new CreateTaskRequest("финал A",
            FeatureId: epicA.Id, Role: TaskRoles.Final, Status: TaskItemStatus.Done,
            Verification: new TaskVerification { Verdict = TaskVerdicts.Accepted }));
        _sut.Create(null, "u", new CreateTaskRequest("финал B",
            FeatureId: epicB.Id, Role: TaskRoles.Final, Status: TaskItemStatus.Done,
            Verification: new TaskVerification { Verdict = TaskVerdicts.Accepted }));
        var merge = _sut.Create(null, "u", new CreateTaskRequest("мерж",
            FeatureId: epicA.Id, Role: TaskRoles.Merge));

        var act = () => _sut.Update(merge.Id, new UpdateTaskRequest(FeatureId: epicB.Id));

        act.Should().Throw<InvalidOperationException>()
            .WithMessage("*Роль merge привязана к своей фиче*");
        _sut.GetById(merge.Id)!.FeatureId.Should().Be(epicA.Id, "отказ не меняет фичу задачи");
    }

    // 7f2 (П9). перенос merge-задачи в уже смерженную фичу ⇒ 400 (иначе merged → merge_pending).
    [Fact]
    public void Update_Merge_ПереносВСмерженнуюФичу_400()
    {
        var epicA = CreateEpic("u", "фича A");
        var epicB = CreateEpic("u", "фича B");
        foreach (var epic in new[] { epicA, epicB })
            _sut.Create(null, "u", new CreateTaskRequest("финал",
                FeatureId: epic.Id, Role: TaskRoles.Final, Status: TaskItemStatus.Done,
                Verification: new TaskVerification { Verdict = TaskVerdicts.Accepted }));
        _sut.Create(null, "u", new CreateTaskRequest("мерж B",
            FeatureId: epicB.Id, Role: TaskRoles.Merge, Status: TaskItemStatus.Done));
        var mergeA = _sut.Create(null, "u", new CreateTaskRequest("мерж A",
            FeatureId: epicA.Id, Role: TaskRoles.Merge));

        var act = () => _sut.Update(mergeA.Id, new UpdateTaskRequest(FeatureId: epicB.Id));

        act.Should().Throw<InvalidOperationException>()
            .WithMessage("*Роль merge привязана к своей фиче*");
    }

    // 7f3. отвязка merge-задачи (featureId:"") ⇒ 400 (роль требует featureId).
    [Fact]
    public void Update_Merge_Отвязка_400()
    {
        var epic = CreateEpic("u");
        _sut.Create(null, "u", new CreateTaskRequest("финал",
            FeatureId: epic.Id, Role: TaskRoles.Final, Status: TaskItemStatus.Done,
            Verification: new TaskVerification { Verdict = TaskVerdicts.Accepted }));
        var merge = _sut.Create(null, "u", new CreateTaskRequest("мерж",
            FeatureId: epic.Id, Role: TaskRoles.Merge));

        var act = () => _sut.Update(merge.Id, new UpdateTaskRequest(FeatureId: ""));

        act.Should().Throw<InvalidOperationException>().WithMessage("*требует featureId*");
    }

    // 7f4. перенос НЕ-merge задачи между фичами — как раньше, ок.
    [Fact]
    public void Update_НеMerge_ПереносВДругуюФичу_Ок()
    {
        var epicA = CreateEpic("u", "фича A");
        var epicB = CreateEpic("u", "фича B");
        var step = _sut.Create(null, "u", new CreateTaskRequest("шаг",
            FeatureId: epicA.Id, Role: TaskRoles.Step, StepRef: "Ш1"));

        var updated = _sut.Update(step.Id, new UpdateTaskRequest(FeatureId: epicB.Id));

        updated!.FeatureId.Should().Be(epicB.Id);
    }

    // 7g. гард (4-й потребитель «правды о принятии»): финал Status != Done (InProgress) +
    //     вердикт accepted ⇒ «не принят» (IsFinalAccepted) ⇒ гард срабатывает. Мутация
    //     «гард без проверки Status == Done» (принят по вердикту) красит.
    [Fact]
    public void Create_Merge_ФиналInProgress_ПринятыйВердикт_Гард()
    {
        var epic = CreateEpic("u");
        // Финал: вердикт accepted, но статус InProgress (не Done) → по единой правде «не принят».
        _sut.Create(null, "u", new CreateTaskRequest("финал",
            FeatureId: epic.Id, Role: TaskRoles.Final, Status: TaskItemStatus.InProgress,
            Verification: new TaskVerification { Verdict = TaskVerdicts.Accepted }));

        var act = () => _sut.Create(null, "u", new CreateTaskRequest("мерж",
            FeatureId: epic.Id, Role: TaskRoles.Merge));

        act.Should().Throw<InvalidOperationException>()
            .WithMessage("*Фича ещё не готова к мержу*");
    }

    // ─── Б-cl-2: устаревший финал (фича «История решений», шаг 2) ────────────────────────────
    // Гард role=merge (создание и смена роли на merge) читает FeatureProjector.IsReadyToMerge:
    // финал принят И его снимок (final.Acceptance, R-копии) актуален. Требования эпика,
    // изменённые после приёмки (добавлен R / изменился текст), устаривают финал — гард отвечает
    // FinalStaleText (называет, каких R нет или чей текст изменился), а не «финал не принят».
    // Та же правда, что у проектора (BuildCore: ready) и диалога мержа (409 final_stale).

    // Хелпер: эпик (R1, R2) + принятый финал (снимок R1, R2) — финал актуален. Финал сначала
    // создаётся открытым (AssembleFinal копирует требования эпика), затем закрывается:
    // Done + вердикт accepted + свидетельства по каждому R (гейт EnsureClosable).
    private (TaskItem Epic, TaskItem Final) CreateAcceptedFinalEpic(string ownerId)
    {
        var epic = _sut.Create(null, ownerId, new CreateTaskRequest("эпик", Role: TaskRoles.Feature,
            Acceptance: [new AcceptanceCriterion("R1", "первое"), new AcceptanceCriterion("R2", "второе")]));
        var final = _sut.Create(null, ownerId, new CreateTaskRequest("финал",
            FeatureId: epic.Id, Role: TaskRoles.Final));
        var closed = _sut.Update(final.Id, new UpdateTaskRequest(Status: TaskItemStatus.Done,
            Verification: new TaskVerification { Verdict = TaskVerdicts.Accepted },
            Evidence: [new AcceptanceEvidence("R1", "прогон", "ок"),
                       new AcceptanceEvidence("R2", "прогон", "ок")]))!;
        return (epic, closed);
    }

    // Устаривание финала: R3 добавлен в эпик после приёмки. Закрытый финал не синхронизируется
    // (SyncOpenFinalRequirements ведёт только открытые) — снимок R1, R2 отстаёт от эпика.
    private void MakeFinalStale(TaskItem epic) =>
        _sut.Update(epic.Id, new UpdateTaskRequest(Acceptance:
            [new AcceptanceCriterion("R1", "первое"), new AcceptanceCriterion("R2", "второе"),
             new AcceptanceCriterion("R3", "третье")]));

    // 7h. tasks_create role=merge, финал устарел (принят, но снимок отстаёт — R3 добавлен после
    // приёмки) ⇒ FinalStaleText с R3; задача не создана.
    [Fact]
    public void Create_Merge_ФиналУстарел_Отказ()
    {
        var (epic, _) = CreateAcceptedFinalEpic("u");
        MakeFinalStale(epic);

        var act = () => _sut.Create(null, "u", new CreateTaskRequest("мерж",
            FeatureId: epic.Id, Role: TaskRoles.Merge));

        act.Should().Throw<InvalidOperationException>()
            .WithMessage("*Финал устарел*")
            .WithMessage("*R3*");
        _sut.GetByOwner("u").Count(t => t.FeatureId == epic.Id && t.Role == TaskRoles.Merge)
            .Should().Be(0, "отказ не создаёт задачу");
    }

    // 7i. update: смена роли НА merge при устаревшем финале ⇒ FinalStaleText; роль не сменена.
    [Fact]
    public void Update_РольНаMerge_ФиналУстарел_Отказ()
    {
        var (epic, _) = CreateAcceptedFinalEpic("u");
        MakeFinalStale(epic);
        // Обычная задача фичи (роль step) — цель смены роли на merge.
        var step = _sut.Create(null, "u", new CreateTaskRequest("шаг",
            FeatureId: epic.Id, Role: TaskRoles.Step, StepRef: "Ш1"));

        var act = () => _sut.Update(step.Id, new UpdateTaskRequest(Role: TaskRoles.Merge));

        act.Should().Throw<InvalidOperationException>()
            .WithMessage("*Финал устарел*")
            .WithMessage("*R3*");
        _sut.GetById(step.Id)!.Role.Should().Be(TaskRoles.Step, "отказ не меняет роль");
    }

    // 7j. FeatureMergeLaunchRefusal (гейт запуска мержа — зовётся TaskExecutionService на двух
    // дверях): устарел → FinalStaleText; не принят → «Финал не принят: мерж преждевременно»;
    // готов → null; не merge-задача и нет эпика → null.
    [Fact]
    public void FeatureMergeLaunchRefusal_Устарел_НеПринят_Готов()
    {
        // ── Готов → null: merge создан, пока снимок ещё актуален (гард создания его пропускает),
        // устаревание случилось потом — это состояние гонки на момент запуска.
        var (epic, _) = CreateAcceptedFinalEpic("u-refusal");
        var merge = _sut.Create(null, "u-refusal", new CreateTaskRequest("мерж",
            FeatureId: epic.Id, Role: TaskRoles.Merge));
        _sut.FeatureMergeLaunchRefusal(merge).Should().BeNull("финал принят, снимок актуален");

        // ── Устарел → FinalStaleText (называет R3): единственный текст об устаревании — тот же,
        // что у гарда role=merge (7h) и диалога мержа (409 final_stale).
        MakeFinalStale(epic);
        _sut.FeatureMergeLaunchRefusal(merge)
            .Should().Be(FeatureProjector.FinalStaleText(
                [new FeatureStaleRequirement("R3", "третье", "added")]),
                "текст отказа один — FinalStaleText");

        // ── Не принят → «Финал не принят: мерж преждевременно» (финал разпринят: вердикт →
        // returned; устаревание не считается — IsFinalAccepted единый предикат).
        var (notAccEpic, final) = CreateAcceptedFinalEpic("u-notacc");
        var merge2 = _sut.Create(null, "u-notacc", new CreateTaskRequest("мерж",
            FeatureId: notAccEpic.Id, Role: TaskRoles.Merge));
        _sut.Update(final.Id, new UpdateTaskRequest(
            Verification: new TaskVerification { Verdict = TaskVerdicts.Returned }));
        _sut.FeatureMergeLaunchRefusal(merge2).Should().Be("Финал не принят: мерж преждевременно");

        // ── Не merge-задача → null (гейт остальному не мешает).
        var step = _sut.Create(null, "u-notacc", new CreateTaskRequest("шаг",
            FeatureId: notAccEpic.Id, Role: TaskRoles.Step, StepRef: "Ш1"));
        _sut.FeatureMergeLaunchRefusal(step).Should().BeNull();

        // ── Нет эпика: висячий FeatureId (эпик не найден) → null (отдельный дефект трекера,
        // блокировать из-за него работу не надо — та же семантика, что у FeatureHoldRefusal).
        var dangling = new TaskItem { Role = TaskRoles.Merge, FeatureId = "ghost-epic", OwnerId = "u-notacc" };
        _sut.FeatureMergeLaunchRefusal(dangling).Should().BeNull();
    }

    [Fact]
    public void Create_ПривязаннаяРольСНесуществующимFeatureId_Отказ()
    {
        foreach (var role in BoundRoles)
        {
            var act = () => _sut.Create(null, "u",
                new CreateTaskRequest("t", FeatureId: "ghost-epic", Role: role));
            act.Should().Throw<InvalidOperationException>()
                .WithMessage("*Фича не найдена*",
                    $"роль {role} с несуществующим featureId — эпик не найден");
        }
    }

    [Fact]
    public void Create_НеПривязаннаяРольБезFeatureId_Принята()
    {
        foreach (var role in TaskRoles.FeatureIdOptional)
        {
            var task = _sut.Create(null, "u", new CreateTaskRequest("t", Role: role));
            task.Role.Should().Be(role);
            task.FeatureId.Should().BeNull();
        }
    }

    [Fact]
    public void Update_ПоляФичи_ПрименяютсяИСбрасываются()
    {
        var epic = CreateEpic("u");
        var task = _sut.Create(null, "u", new CreateTaskRequest("t"));

        var set = _sut.Update(task.Id, new UpdateTaskRequest(
            FeatureId: epic.Id, Role: TaskRoles.Step, StepRef: "B1", Lane: "бэк"))!;
        set.FeatureId.Should().Be(epic.Id);
        set.Role.Should().Be(TaskRoles.Step);
        set.StepRef.Should().Be("B1");
        set.Lane.Should().Be("бэк");

        // "" = сбросить строковые поля (null = не менять)
        var cleared = _sut.Update(task.Id, new UpdateTaskRequest(
            FeatureId: "", Role: "", StepRef: "", Lane: ""))!;
        cleared.FeatureId.Should().BeNull();
        cleared.Role.Should().BeNull();
        cleared.StepRef.Should().BeNull();
        cleared.Lane.Should().BeNull();
    }

    // ─── Наследование featureId (шаг 1.3) ─────────────────────────────────────
    // Если задачу создаёт чат-исполнитель задачи-фичи (Role=feature), сервер
    // наследует featureId от эпика. Дефект внутри фичи дополнительно получает role=qa.
    // Update наследования не делает: агент к тому моменту знает, что редактирует.

    [Fact]
    public void Create_ДефектИзЧатаИсполнителяФичи_НаследуетFeatureIdИRoleQa()
    {
        var epic = CreateEpic("u");
        _sut.MarkClaudeStarted(epic.Id, "sess-exec", DateTime.UtcNow);

        var defect = _sut.Create(null, "u", new CreateTaskRequest("баг",
            Kind: TaskKind.Defect, SourceSessionId: "sess-exec"));

        defect.FeatureId.Should().Be(epic.Id, "featureId наследуется от эпика");
        defect.Role.Should().Be(TaskRoles.Qa, "дефект внутри фичи получает роль qa");
    }

    [Fact]
    public void Create_ОбычнаяЗадачаИзЧатаИсполнителяФичи_НаследуетFeatureId_RoleNull()
    {
        var epic = CreateEpic("u");
        _sut.MarkClaudeStarted(epic.Id, "sess-exec", DateTime.UtcNow);

        var task = _sut.Create(null, "u", new CreateTaskRequest("шаг",
            SourceSessionId: "sess-exec"));

        task.FeatureId.Should().Be(epic.Id, "featureId наследуется");
        task.Role.Should().BeNull("обычная задача не получает роль автоматически");
    }

    [Fact]
    public void Create_БезРодителяФичиВСтекке_ПоляОстаютсяNull()
    {
        // Сессия не привязана ни к одной задаче — контекста нет
        var task = _sut.Create(null, "u", new CreateTaskRequest("t",
            SourceSessionId: "orphan-sess"));

        task.FeatureId.Should().BeNull();
        task.Role.Should().BeNull();
    }

    [Fact]
    public void Create_ИзЧатаГдеИсполнительИмеетЗадачуНеFeature_НаследованияНет()
    {
        // Родитель — задача, не привязанная к эпика (Role=cut, FeatureId=null):
        // ни эпик фичи, ни шаг фичи — наследовать нечего.
        var cut = _sut.Create(null, "u", new CreateTaskRequest("разрез",
            Role: TaskRoles.Cut));
        _sut.MarkClaudeStarted(cut.Id, "sess-cut", DateTime.UtcNow);

        var child = _sut.Create(null, "u", new CreateTaskRequest("ребёнок",
            SourceSessionId: "sess-cut"));

        child.FeatureId.Should().BeNull("не фича и не шаг фичи — наследуем нечего");
        child.Role.Should().BeNull();
    }

    // ─── Регрессия: живое наследование через шаг фичи (не эпик) ───────────────
    // Живой сценарий: сессия исполняет ШАГ фичи (эпик исполнителем не запускается —
    // гейт 1.4), исполнитель создаёт свою задачу без явного featureId — сервер
    // наследует featureId от эпика, к которому шаг привязан.
    [Fact]
    public void Create_ИзЧатаИсполнителяШагаФичи_НаследуетFeatureId_Regression()
    {
        var epic = CreateEpic("u");
        var step = _sut.Create(null, "u", new CreateTaskRequest("шаг",
            FeatureId: epic.Id, Role: TaskRoles.Step));
        _sut.MarkClaudeStarted(step.Id, "sess-step", DateTime.UtcNow);

        var child = _sut.Create(null, "u", new CreateTaskRequest("своя задача",
            SourceSessionId: "sess-step"));

        child.FeatureId.Should().Be(epic.Id, "featureId наследуется от эпика через шаг");
    }

    [Fact]
    public void Update_НаследованияFeatureIdНеБывает_Regression()
    {
        var epic = CreateEpic("u");
        var task = _sut.Create(null, "u", new CreateTaskRequest("t",
            FeatureId: epic.Id, Role: TaskRoles.Step));

        // Update не должен пересчитывать featureId: агент знает, что редактирует
        var updated = _sut.Update(task.Id, new UpdateTaskRequest(Title: "переименовали"))!;

        updated.FeatureId.Should().Be(epic.Id, "featureId не пересчитывается при Update");
        updated.Role.Should().Be(TaskRoles.Step, "role тоже не меняется");
    }

    // ─── PlanSteps: структурный список шагов плана (честный прогресс фичи) ─────────
    // PlanSteps — только у role=plan; stepRef непуст/уникален, лимиты числа шагов и длины.
    // null = не менять, список = задать целиком (как у reviewOf).

    [Fact]
    public void Create_PlanStepsУНеПлана_Отказ()
    {
        var epic = CreateEpic("u");
        var act = () => _sut.Create(null, "u", new CreateTaskRequest("шаг",
            FeatureId: epic.Id, Role: TaskRoles.Step,
            PlanSteps: [new PlannedStep { StepRef = "B1", Title = "шаг" }]));

        act.Should().Throw<InvalidOperationException>().WithMessage("*только у задачи-плана*");
    }

    [Fact]
    public void Create_PlanStepsУПлана_Принята()
    {
        var epic = CreateEpic("u");
        var plan = _sut.Create(null, "u", new CreateTaskRequest("план",
            FeatureId: epic.Id, Role: TaskRoles.Plan,
            PlanSteps:
            [
                new PlannedStep { StepRef = "B1", Title = "бэк-шаг", Lane = "бэк" },
                new PlannedStep { StepRef = "F1", Title = "фронт-шаг", Lane = "фронт" },
            ]));

        plan.PlanSteps.Should().HaveCount(2);
        plan.PlanSteps![0].StepRef.Should().Be("B1");
        plan.PlanSteps[0].Title.Should().Be("бэк-шаг");
        plan.PlanSteps[0].Lane.Should().Be("бэк");
        plan.PlanSteps[1].StepRef.Should().Be("F1");
        plan.PlanSteps[1].Lane.Should().Be("фронт");
    }

    [Fact]
    public void Create_PlanStepsДубльStepRef_Отказ()
    {
        var epic = CreateEpic("u");
        var act = () => _sut.Create(null, "u", new CreateTaskRequest("план",
            FeatureId: epic.Id, Role: TaskRoles.Plan,
            PlanSteps:
            [
                // Единый сравнитель кодов шагов: «B1» и «b1» — один шаг (не два разных).
                new PlannedStep { StepRef = "B1", Title = "а" },
                new PlannedStep { StepRef = "b1", Title = "б" },
            ]));

        act.Should().Throw<InvalidOperationException>().WithMessage("*Дублируется код шага*");
    }

    // ─── B3: последний план вместо объединения, withdrawn раннего при создании ──────────────

    private TaskItem CreatePlan(string owner, string epicId, params string[] refs) =>
        _sut.Create(null, owner, new CreateTaskRequest("план",
            FeatureId: epicId, Role: TaskRoles.Plan,
            PlanSteps: refs.Select(r => new PlannedStep { StepRef = r, Title = r }).ToList()));

    [Fact]
    public void Create_ПланСПересечением_РаннийСнятсВердиктомWithdrawn()
    {
        var epic = CreateEpic("u");
        var early = CreatePlan("u", epic.Id, "A", "B", "C");

        var late = CreatePlan("u", epic.Id, "A", "B");

        early.Verification.Should().NotBeNull();
        early.Verification!.Verdict.Should().Be(TaskVerdicts.Withdrawn);
        early.Verification.Notes.Should().Contain(late.Id);
        early.Status.Should().Be(TaskItemStatus.Done, "вердикт бывает только у закрытой задачи");
        early.CompletedAt.Should().NotBeNull();
        late.Verification.Should().BeNull();
    }

    // Цепочка p1[B], p2[A,B], p3[A]: стор и проекция сходятся — живёт один p3.
    [Fact]
    public void Create_ЦепочкаПересечений_СторИПроекцияДаютОдинаковыйНабор()
    {
        var epic = CreateEpic("u");
        var p1 = CreatePlan("u", epic.Id, "B");
        var p2 = CreatePlan("u", epic.Id, "A", "B");
        var p3 = CreatePlan("u", epic.Id, "A");

        p1.Verification?.Verdict.Should().Be(TaskVerdicts.Withdrawn);
        p2.Verification?.Verdict.Should().Be(TaskVerdicts.Withdrawn);
        p3.Verification.Should().BeNull();
        FeatureStepAccounting.ActivePlans([p1, p2, p3]).Select(p => p.Id).Should().Equal(p3.Id);
    }

    // План-дополнение с одним общим ключом большой план при создании не снимает.
    [Fact]
    public void Create_ПланДополнение_БольшойПланНеСнимается()
    {
        var epic = CreateEpic("u");
        var big = CreatePlan("u", epic.Id, "A", "B", "C", "D");
        var add = CreatePlan("u", epic.Id, "D", "E");

        big.Verification.Should().BeNull();
        add.Verification.Should().BeNull();
    }

    [Fact]
    public void Create_ПланБезПересечения_РаннийНеТрогается()
    {
        var epic = CreateEpic("u");
        var back = CreatePlan("u", epic.Id, "B1", "B2");

        CreatePlan("u", epic.Id, "F1");

        back.Verification.Should().BeNull();
    }

    [Fact]
    public void Create_ПланДругойФичиИДругогоВладельца_НеТрогается()
    {
        var epic1 = CreateEpic("u");
        var epic2 = CreateEpic("u");
        var otherOwnerEpic = CreateEpic("v");
        var otherFeature = CreatePlan("u", epic2.Id, "A");
        var otherOwner = CreatePlan("v", otherOwnerEpic.Id, "A");

        CreatePlan("u", epic1.Id, "A");

        otherFeature.Verification.Should().BeNull();
        otherOwner.Verification.Should().BeNull();
    }

    [Fact]
    public void Create_СуществующийВердиктРаннегоПлана_НеЗатирается()
    {
        var epic = CreateEpic("u");
        var early = CreatePlan("u", epic.Id, "A");
        early.Status = TaskItemStatus.Done;
        early.Verification = new TaskVerification { Verdict = TaskVerdicts.Accepted, Notes = "принят" };

        CreatePlan("u", epic.Id, "A");

        early.Verification!.Verdict.Should().Be(TaskVerdicts.Accepted);
        early.Verification.Notes.Should().Be("принят");
    }

    [Fact]
    public void Update_PlanStepsСуществующегоПлана_ДругихПлановНеСнимает()
    {
        var epic = CreateEpic("u");
        var p1 = CreatePlan("u", epic.Id, "A");
        var p2 = CreatePlan("u", epic.Id, "B");

        _sut.Update(p2.Id, new UpdateTaskRequest(PlanSteps: [new PlannedStep { StepRef = "A", Title = "A" }]));

        p1.Verification.Should().BeNull("снимает только Create");
    }

    // Гонка: хук расширяет окно между поиском и вставкой. С локом по FeatureId один из двух
    // одновременных Create видит другой и снимает ровно один план; без лока оба живые.
    [Fact]
    public async Task Create_ДваОдновременныхПлана_ОстаётсяРовноОдинНеСнятый()
    {
        _sut.PlanReplaceInterleaveHook = () => Thread.Sleep(15);
        for (int i = 0; i < 20; i++)
        {
            var epic = CreateEpic("u");
            using var barrier = new Barrier(2);
            var plans = new TaskItem[2];
            var tasks = Enumerable.Range(0, 2).Select(n => Task.Run(() =>
            {
                barrier.SignalAndWait();
                plans[n] = CreatePlan("u", epic.Id, "A", $"X{n}");
            })).ToArray();
            await Task.WhenAll(tasks);

            plans.Count(p => p.Verification?.Verdict != TaskVerdicts.Withdrawn)
                .Should().Be(1, $"итерация {i}");
            // Живой — поздний по (CreatedAt, Id), как в проекции.
            var winner = plans.OrderByDescending(p => p.CreatedAt)
                .ThenByDescending(p => p.Id, StringComparer.Ordinal).First();
            winner.Verification.Should().BeNull($"итерация {i}");
        }
    }

    [Theory]
    [InlineData("R-B1", null)]
    [InlineData("r-b1", "step")]
    [InlineData("QA", null)]
    [InlineData("FINAL", null)]
    [InlineData("REV-1", null)]
    [InlineData("B1", "bogus")]
    public void Create_PlanStepsРевьюБезKind_ИлиКривойKind_Отказ(string stepRef, string? kind)
    {
        var epic = CreateEpic("u");
        var act = () => _sut.Create(null, "u", new CreateTaskRequest("план",
            FeatureId: epic.Id, Role: TaskRoles.Plan,
            PlanSteps: [new PlannedStep { StepRef = stepRef, Title = "t", Kind = kind }]));

        act.Should().Throw<InvalidOperationException>().WithMessage(kind == "bogus" ? "*Недопустимый kind*" : "*ревью не шаг плана*");
    }

    [Fact]
    public void Create_PlanStepsРевьюСKind_Принято_KindСохранён()
    {
        var epic = CreateEpic("u");
        var plan = _sut.Create(null, "u", new CreateTaskRequest("план",
            FeatureId: epic.Id, Role: TaskRoles.Plan,
            PlanSteps:
            [
                new PlannedStep { StepRef = "B1", Title = "t" },
                new PlannedStep { StepRef = "R-B1", Title = "t", Kind = " review " },
            ]));

        plan.PlanSteps![0].Kind.Should().BeNull();
        plan.PlanSteps[1].Kind.Should().Be("review");
    }

    // Легаси-план: R-B1 без kind, как в живых планах до B2. Create такое не пропускает,
    // поэтому собираем план с kind, снимаем kind в сторе, сбрасываем на диск и поднимаем новый менеджер.
    private (TaskManager Sut, TaskItem Plan) ЛегасиПлан()
    {
        var epic = CreateEpic("u");
        var plan = _sut.Create(null, "u", new CreateTaskRequest("план",
            FeatureId: epic.Id, Role: TaskRoles.Plan,
            PlanSteps:
            [
                new PlannedStep { StepRef = "B1", Title = "t" },
                new PlannedStep { StepRef = "R-B1", Title = "t", Kind = "review" },
            ]));
        plan.PlanSteps![1].Kind = null;
        _sut.Flush();
        var reloaded = new TaskManager(BuildConfig(_dir));
        return (reloaded, reloaded.GetById(plan.Id)!);
    }

    [Fact]
    public void ЛегасиПлан_ЗагрузкаСтарогоJsonБезKind_KindNull()
    {
        var (sut, plan) = ЛегасиПлан();
        using var _ = sut;

        plan.PlanSteps.Should().HaveCount(2);
        plan.PlanSteps!.Should().OnlyContain(s => s.Kind == null);
        plan.PlanSteps![1].StepRef.Should().Be("R-B1");
    }

    [Fact]
    public void ЛегасиПлан_ОбновлениеЗаголовка_Проходит()
    {
        var (sut, plan) = ЛегасиПлан();
        using var _ = sut;

        var updated = sut.Update(plan.Id, new UpdateTaskRequest(Title: "новое имя"));

        updated!.Title.Should().Be("новое имя");
        updated.PlanSteps![1].StepRef.Should().Be("R-B1");
    }

    [Fact]
    public void ЛегасиПлан_Закрытие_Проходит()
    {
        var (sut, plan) = ЛегасиПлан();
        using var _ = sut;

        var done = sut.Update(plan.Id, new UpdateTaskRequest(Status: TaskItemStatus.Done));

        done!.Status.Should().Be(TaskItemStatus.Done);
    }

    [Fact]
    public void ЛегасиПлан_НовыйPlanStepsСR_БезKind_Отказ()
    {
        var (sut, plan) = ЛегасиПлан();
        using var _ = sut;

        var act = () => sut.Update(plan.Id, new UpdateTaskRequest(
            PlanSteps: [new PlannedStep { StepRef = "R-B2", Title = "t" }]));

        act.Should().Throw<InvalidOperationException>().WithMessage("*ревью не шаг плана*");
    }

    [Fact]
    public void ЛегасиПлан_ПерезаписьPlanStepsСТемЖеR_БезKind_Принята()
    {
        var (sut, plan) = ЛегасиПлан();
        using var _ = sut;

        var updated = sut.Update(plan.Id, new UpdateTaskRequest(PlanSteps:
        [
            new PlannedStep { StepRef = "B1", Title = "t2" },
            new PlannedStep { StepRef = "R-B1", Title = "t2" },
        ]));

        updated!.PlanSteps.Should().HaveCount(2);
        updated.PlanSteps![1].Kind.Should().BeNull();
    }

    [Fact]
    public void ЛегасиПлан_ПерезаписьСНовымR_БезKind_Отказ()
    {
        var (sut, plan) = ЛегасиПлан();
        using var _ = sut;

        var act = () => sut.Update(plan.Id, new UpdateTaskRequest(PlanSteps:
        [
            new PlannedStep { StepRef = "R-B1", Title = "t" },
            new PlannedStep { StepRef = "R-B2", Title = "t" },
        ]));

        act.Should().Throw<InvalidOperationException>().WithMessage("*ревью не шаг плана*");
    }

    [Fact]
    public void НовыйПлан_ЧерезUpdateСR_БезKind_Отказ()
    {
        var epic = CreateEpic("u");
        var plan = _sut.Create(null, "u", new CreateTaskRequest("план", FeatureId: epic.Id, Role: TaskRoles.Plan,
            PlanSteps: [new PlannedStep { StepRef = "B1", Title = "t" }]));

        var act = () => _sut.Update(plan.Id, new UpdateTaskRequest(PlanSteps:
        [
            new PlannedStep { StepRef = "B1", Title = "t" },
            new PlannedStep { StepRef = "R-B1", Title = "t" },
        ]));

        act.Should().Throw<InvalidOperationException>().WithMessage("*ревью не шаг плана*");
    }

    [Fact]
    public void Create_PlanStepsСлишкомМного_Отказ()
    {
        var epic = CreateEpic("u");
        var steps = Enumerable.Range(0, PlannedStep.MaxSteps + 1)
            .Select(i => new PlannedStep { StepRef = $"S{i}", Title = "t" }).ToList();
        var act = () => _sut.Create(null, "u", new CreateTaskRequest("план",
            FeatureId: epic.Id, Role: TaskRoles.Plan, PlanSteps: steps));

        act.Should().Throw<InvalidOperationException>().WithMessage("*Слишком много шагов*");
    }

    [Fact]
    public void Create_PlanStepsДлинныйStepRef_Отказ()
    {
        var epic = CreateEpic("u");
        var act = () => _sut.Create(null, "u", new CreateTaskRequest("план",
            FeatureId: epic.Id, Role: TaskRoles.Plan,
            PlanSteps: [new PlannedStep { StepRef = new string('x', PlannedStep.MaxStepRefLength + 1), Title = "t" }]));

        act.Should().Throw<InvalidOperationException>().WithMessage($"*длиннее {PlannedStep.MaxStepRefLength}*");
    }

    [Fact]
    public void Create_PlanStepsДлинныйTitle_Отказ()
    {
        var epic = CreateEpic("u");
        var act = () => _sut.Create(null, "u", new CreateTaskRequest("план",
            FeatureId: epic.Id, Role: TaskRoles.Plan,
            PlanSteps: [new PlannedStep { StepRef = "B1", Title = new string('x', PlannedStep.MaxTitleLength + 1) }]));

        act.Should().Throw<InvalidOperationException>().WithMessage($"*длиннее {PlannedStep.MaxTitleLength}*");
    }

    [Fact]
    public void Create_PlanStepsПустойStepRef_Отказ()
    {
        var epic = CreateEpic("u");
        var act = () => _sut.Create(null, "u", new CreateTaskRequest("план",
            FeatureId: epic.Id, Role: TaskRoles.Plan,
            PlanSteps: [new PlannedStep { StepRef = "", Title = "t" }]));

        act.Should().Throw<InvalidOperationException>().WithMessage("*stepRef) не может быть пустым*");
    }

    [Fact]
    public void Update_PlanStepsNullНеМеняет_СписокЗадаёт()
    {
        var epic = CreateEpic("u");
        var plan = _sut.Create(null, "u", new CreateTaskRequest("план",
            FeatureId: epic.Id, Role: TaskRoles.Plan,
            PlanSteps: [new PlannedStep { StepRef = "B1", Title = "а" }]));

        // null = не менять: список остаётся
        var unchanged = _sut.Update(plan.Id, new UpdateTaskRequest(Title: "переименовали"))!;
        unchanged.PlanSteps.Should().HaveCount(1);
        unchanged.PlanSteps![0].StepRef.Should().Be("B1");

        // список = задать целиком
        var set = _sut.Update(plan.Id, new UpdateTaskRequest(
            PlanSteps: [new PlannedStep { StepRef = "F1", Title = "б", Lane = "фронт" }]))!;
        set.PlanSteps.Should().HaveCount(1);
        set.PlanSteps![0].StepRef.Should().Be("F1");
        set.PlanSteps[0].Title.Should().Be("б");
        set.PlanSteps[0].Lane.Should().Be("фронт");
    }

    [Fact]
    public void Персистентность_PlanSteps_ПереживаетСохранениеИЧтение()
    {
        var epic = _sut.Create(null, "u", new CreateTaskRequest("эпик", Role: TaskRoles.Feature));
        var plan = _sut.Create(null, "u", new CreateTaskRequest("план",
            FeatureId: epic.Id, Role: TaskRoles.Plan,
            PlanSteps:
            [
                new PlannedStep { StepRef = "B1", Title = "бэк", Lane = "бэк" },
                new PlannedStep { StepRef = "F1", Title = "фронт", Lane = "фронт" },
            ]));
        _sut.Flush();

        var reloaded = new TaskManager(BuildConfig(_dir)).GetById(plan.Id)!;

        reloaded.PlanSteps.Should().HaveCount(2);
        reloaded.PlanSteps![0].StepRef.Should().Be("B1");
        reloaded.PlanSteps[0].Title.Should().Be("бэк");
        reloaded.PlanSteps[0].Lane.Should().Be("бэк");
        reloaded.PlanSteps[1].StepRef.Should().Be("F1");
        reloaded.PlanSteps[1].Lane.Should().Be("фронт");
    }

    [Fact]
    public void Персистентность_СтараяЗадачаБезPlanSteps_ЧитаетсяСNull()
    {
        var task = _sut.Create(null, "u", new CreateTaskRequest("старая"));
        _sut.Flush();

        var reloaded = new TaskManager(BuildConfig(_dir)).GetById(task.Id)!;
        reloaded.PlanSteps.Should().BeNull();
    }

    // ─── Rework ⇒ reviewOf: обязательная связь доработки с review/qa/final той же фичи ──
    // Fail-closed: при создании — всегда; при update — только если поле reviewOf меняют
    // (старые доработки без reviewOf можно править, не трогая связь, и можно привязывать).

    [Fact]
    public void Create_ReworkБезReviewOf_Отказ()
    {
        var epic = CreateEpic("u");
        var act = () => _sut.Create(null, "u", new CreateTaskRequest("доработка",
            FeatureId: epic.Id, Role: TaskRoles.Rework));

        act.Should().Throw<InvalidOperationException>().WithMessage("*reviewOf*");
    }

    [Fact]
    public void Create_ReworkСReviewOfНаReviewТойЖеФичи_Принята()
    {
        var epic = CreateEpic("u");
        var step = _sut.Create(null, "u", new CreateTaskRequest("шаг",
            FeatureId: epic.Id, Role: TaskRoles.Step, StepRef: "B1", Lane: "бэк"));
        var review = _sut.Create(null, "u", new CreateTaskRequest("ревью",
            FeatureId: epic.Id, Role: TaskRoles.Review, ReviewOf: [step.Id]));

        var rework = _sut.Create(null, "u", new CreateTaskRequest("доработка",
            FeatureId: epic.Id, Role: TaskRoles.Rework, ReviewOf: [review.Id]));

        rework.ReviewOf.Should().BeEquivalentTo([review.Id]);
    }

    [Fact]
    public void Create_ReworkСReviewOfНаStep_Отказ()
    {
        var epic = CreateEpic("u");
        var step = _sut.Create(null, "u", new CreateTaskRequest("шаг",
            FeatureId: epic.Id, Role: TaskRoles.Step, StepRef: "B1", Lane: "бэк"));

        var act = () => _sut.Create(null, "u", new CreateTaskRequest("доработка",
            FeatureId: epic.Id, Role: TaskRoles.Rework, ReviewOf: [step.Id]));

        act.Should().Throw<InvalidOperationException>().WithMessage("*review/qa/final*");
    }

    [Fact]
    public void Create_ReworkСReviewOfДругойФичи_Отказ()
    {
        var epicA = CreateEpic("u", "фича A");
        var epicB = CreateEpic("u", "фича B");
        var reviewB = _sut.Create(null, "u", new CreateTaskRequest("ревью B",
            FeatureId: epicB.Id, Role: TaskRoles.Review));

        var act = () => _sut.Create(null, "u", new CreateTaskRequest("доработка",
            FeatureId: epicA.Id, Role: TaskRoles.Rework, ReviewOf: [reviewB.Id]));

        // reviewOf из другой фичи — 400 (общая проверка reviewOf, не только роль цели)
        act.Should().Throw<InvalidOperationException>().WithMessage("*из другой фичи*");
    }

    [Fact]
    public void Update_ReworkБезИзмененияReviewOf_Ок()
    {
        var epic = CreateEpic("u");
        var step = _sut.Create(null, "u", new CreateTaskRequest("шаг",
            FeatureId: epic.Id, Role: TaskRoles.Step, StepRef: "B1", Lane: "бэк"));
        var review = _sut.Create(null, "u", new CreateTaskRequest("ревью",
            FeatureId: epic.Id, Role: TaskRoles.Review, ReviewOf: [step.Id]));
        var rework = _sut.Create(null, "u", new CreateTaskRequest("доработка",
            FeatureId: epic.Id, Role: TaskRoles.Rework, ReviewOf: [review.Id]));

        // Правим только заголовок, reviewOf не трогаем — 400 быть не должно
        var updated = _sut.Update(rework.Id, new UpdateTaskRequest(Title: "доработка v2"))!;
        updated.ReviewOf.Should().BeEquivalentTo([review.Id]);
    }

    [Fact]
    public void Update_ReworkСПривязкойReviewOf_Ок()
    {
        var epic = CreateEpic("u");
        var review = _sut.Create(null, "u", new CreateTaskRequest("ревью",
            FeatureId: epic.Id, Role: TaskRoles.Review));
        // Старая доработка без reviewOf: создаём как step (role не требует связи) и меняем
        // роль на rework, не трогая reviewOf — имитация задачи, заведённой до правила.
        var orphan = _sut.Create(null, "u", new CreateTaskRequest("сирота",
            FeatureId: epic.Id, Role: TaskRoles.Step));
        orphan.Role = TaskRoles.Rework;

        // Привязываем reviewOf — связь валидна, 400 быть не должно
        var linked = _sut.Update(orphan.Id, new UpdateTaskRequest(ReviewOf: [review.Id]))!;
        linked.Role.Should().Be(TaskRoles.Rework);
        linked.ReviewOf.Should().BeEquivalentTo([review.Id]);
    }

    // ─── Major 1: обход fail-closed через смену роли ──────────────────────────────
    // Агент создаёт step, затем tasks_update {role:"rework"} — доработка без связи. Гейт
    // срабатывает, когда эффективная роль ТОЛЬКО СЕЙЧАС стала rework (задача раньше не была
    // rework) ИЛИ меняют reviewOf. Старая rework (role уже rework, reviewOf не трогаем) — ок.

    [Fact]
    public void Update_ReworkЧерезСменуРоли_БезReviewOf_Отказ()
    {
        var epic = CreateEpic("u");
        var step = _sut.Create(null, "u", new CreateTaskRequest("шаг",
            FeatureId: epic.Id, Role: TaskRoles.Step, StepRef: "B1", Lane: "бэк"));

        // step → rework без reviewOf: раньше гейт не срабатывал (role менялся свободно,
        // enforce зависел только от явного reviewOf) — теперь 400
        var act = () => _sut.Update(step.Id, new UpdateTaskRequest(Role: TaskRoles.Rework));

        act.Should().Throw<InvalidOperationException>().WithMessage("*reviewOf*");
    }

    [Fact]
    public void Update_ReworkЧерезСменуРоли_СReviewOf_Ок()
    {
        var epic = CreateEpic("u");
        var step = _sut.Create(null, "u", new CreateTaskRequest("шаг",
            FeatureId: epic.Id, Role: TaskRoles.Step, StepRef: "B1", Lane: "бэк"));
        var review = _sut.Create(null, "u", new CreateTaskRequest("ревью",
            FeatureId: epic.Id, Role: TaskRoles.Review, ReviewOf: [step.Id]));

        // step → rework с reviewOf на review той же фичи: связь валидна, 400 быть не должно
        var rework = _sut.Update(step.Id, new UpdateTaskRequest(
            Role: TaskRoles.Rework, ReviewOf: [review.Id]))!;
        rework.Role.Should().Be(TaskRoles.Rework);
        rework.ReviewOf.Should().BeEquivalentTo([review.Id]);
    }

    [Fact]
    public void Update_СтараяRework_ПравкаДругогоПоля_Ок()
    {
        var epic = CreateEpic("u");
        // Старая доработка без reviewOf (создана до правила): имитируем прямым полем
        var orphan = _sut.Create(null, "u", new CreateTaskRequest("сирота",
            FeatureId: epic.Id, Role: TaskRoles.Step));
        orphan.Role = TaskRoles.Rework;

        // Правим только заголовок: role уже rework, reviewOf не трогаем → 400 быть не должно
        var updated = _sut.Update(orphan.Id, new UpdateTaskRequest(Title: "доработка v2"))!;
        updated.Role.Should().Be(TaskRoles.Rework);
        updated.ReviewOf.Should().BeNull();
    }

    // ─── Major 3: тупик роли у плана ────────────────────────────────────────────────
    // План с planSteps: (а) перевод на не-план разрешён и очищает список; (б) явный []
    // снимает список при сохранении роли plan.

    [Fact]
    public void Update_ПланНаStep_СписокОчищается_Ок()
    {
        var epic = CreateEpic("u");
        var plan = _sut.Create(null, "u", new CreateTaskRequest("план",
            FeatureId: epic.Id, Role: TaskRoles.Plan,
            PlanSteps: [new PlannedStep { StepRef = "B1", Title = "бэк" }]));

        // план → step: раньше 400 «PlanSteps только у плана» (список ≠ null); теперь ок,
        // список очищается (иначе план с planSteps застревал бы навсегда)
        var step = _sut.Update(plan.Id, new UpdateTaskRequest(Role: TaskRoles.Step))!;
        step.Role.Should().Be(TaskRoles.Step);
        step.PlanSteps.Should().BeNull();
    }

    [Fact]
    public void Update_ПланСЯвнымПустымСписком_СнимаетСписок_Ок()
    {
        var epic = CreateEpic("u");
        var plan = _sut.Create(null, "u", new CreateTaskRequest("план",
            FeatureId: epic.Id, Role: TaskRoles.Plan,
            PlanSteps: [new PlannedStep { StepRef = "B1", Title = "бэк" }]));

        // Явный [] (не null) при сохранении роли plan — «снять список»: 400 быть не должно
        var cleared = _sut.Update(plan.Id, new UpdateTaskRequest(PlanSteps: []))!;
        cleared.Role.Should().Be(TaskRoles.Plan);
        cleared.PlanSteps.Should().BeEmpty();
    }

    // ─── Major 1 (регресс): смена роли плана на не-план + явный НЕПУСТОЙ planSteps ───────
    // До дельты этот ход давал 400; дельта убрала отказ, и присланный список исчезал молча
    // (200, planSteps=null). Теперь — внятный 400: сначала переведите, потом задайте список,
    // либо снимите список пустым [].
    [Fact]
    public void Update_ПланНаStep_СЯвнымСписком_Отказ()
    {
        var epic = CreateEpic("u");
        var plan = _sut.Create(null, "u", new CreateTaskRequest("план",
            FeatureId: epic.Id, Role: TaskRoles.Plan,
            PlanSteps: [new PlannedStep { StepRef = "B1", Title = "бэк" }]));

        // план → step + явный непустой planSteps: несовместимо — 400, список не теряется молча
        var act = () => _sut.Update(plan.Id, new UpdateTaskRequest(
            Role: TaskRoles.Step,
            PlanSteps: [new PlannedStep { StepRef = "B2", Title = "новый шаг" }]));

        act.Should().Throw<InvalidOperationException>()
            .WithMessage("*Смена роли на не-план*");
    }

    // ─── Минор: пустой PlanSteps=[] у не-плана нормализуется в null ───────────────────────
    // Инвариант «PlanSteps только у role=plan» без исключений: пустой список у не-плана —
    // артефакт (снят/не задан), храним null, а не пустой список.
    [Fact]
    public void Create_ПустойPlanStepsУНеПлана_НормализуетсяВNull()
    {
        var epic = CreateEpic("u");
        var step = _sut.Create(null, "u", new CreateTaskRequest("шаг",
            FeatureId: epic.Id, Role: TaskRoles.Step,
            PlanSteps: []));

        step.PlanSteps.Should().BeNull("пустой список у не-плана — null, а не []");
    }

    [Fact]
    public void Update_НеПланСЯвнымПустымСписком_НормализуетсяВNull()
    {
        var epic = CreateEpic("u");
        var step = _sut.Create(null, "u", new CreateTaskRequest("шаг",
            FeatureId: epic.Id, Role: TaskRoles.Step));

        // не-план + явный [] (роль не меняется) — список снимается в null, не остаётся []
        var updated = _sut.Update(step.Id, new UpdateTaskRequest(PlanSteps: []))!;
        updated.PlanSteps.Should().BeNull("пустой список у не-плана — null, а не []");
    }

    // ─── FeatureHoldGate (W4-HOLD-G, контракт §1 :170) ───────────────────────────────────
    // Формула отказа запуска исполнителя по задачам фичи с активным Hold. Мутация: убрать
    // вызов FeatureHoldRefusal в TaskExecutionService.ExecuteAsync — интеграционный тест
    // Hold_RefusesExecutorLaunch_ClearingPauseAllowsStart краснеет.
    // ─── Голос фичи (B3): SetFeatureNote ─────────────────────────────────────────────
    // Мутация (c3): убрать обрезку по MaxTextLength — тест длинного текста краснеет.
    [Fact]
    public void SetFeatureNote_ДлинныйТекст_ОбрезаетсяДо600()
    {
        var epic = CreateEpic("u");

        var res = _sut.SetFeatureNote(epic.Id, new string('я', 700), "sess", false, "review", "running");

        res!.Note!.Text.Should().HaveLength(600);
    }

    // Мутация (c3): вернуть пустую запись вместо null — тест краснеет.
    [Theory]
    [InlineData("")]
    [InlineData("   \n ")]
    [InlineData(null)]
    public void SetFeatureNote_ПустойТекст_СнимаетГолос(string? text)
    {
        var epic = CreateEpic("u");
        _sut.SetFeatureNote(epic.Id, "было", null, true, "prod", "running");

        var res = _sut.SetFeatureNote(epic.Id, text, null, true, "prod", "running");

        res!.Note.Should().BeNull();
    }

    [Fact]
    public void SetFeatureNote_Эпик_ШтампуетАвторАтЭтапИСостояние()
    {
        var epic = CreateEpic("u");
        var before = DateTime.UtcNow;

        var note = _sut.SetFeatureNote(epic.Id, "  идёт ревью  ", "sess-1", false, "review", "running")!.Note!;

        note.Text.Should().Be("идёт ревью");
        note.At.Should().BeOnOrAfter(before);
        note.BySessionId.Should().Be("sess-1");
        note.ByUser.Should().BeFalse();
        note.StageAtWrite.Should().Be("review");
        note.StateAtWrite.Should().Be("running");
    }

    private static FeatureEstimate Estimate(int? eta = 120) => new(["ревью"], eta, null);

    // Оценка пишется вместе с голосом и снимается вместе с ним.
    [Fact]
    public void SetFeatureNote_Оценка_ХранитсяСГолосомИСнимаетсяПустымТекстом()
    {
        var epic = CreateEpic("u");

        var res = _sut.SetFeatureNote(epic.Id, "идём", null, false, "prod", "running", Estimate());
        res!.Note!.Estimate.Should().BeEquivalentTo(Estimate());

        _sut.SetFeatureNote(epic.Id, "", null, false, "prod", "running", Estimate())!.Note.Should().BeNull();
    }

    // FS-O2b: базовый срок — из первой оценки, записанной при НАРЕЗАННОМ плане (снимок вызывающего
    // planState == "cut"), а не «после старта»: до нарезки плана оценка не о чём мерить, и прежний
    // признак фиксировал базу на первой оценке сразу после старта. Мутации (каждая — прогон в копии
    // дерева, вывод в отчёте задачи):
    // • вернуть прежнее условие «категория ∈ StartedKinds» (TaskManager до FS-O2b) — красный первый
    //   же Should: оценка при running и без снимка/при «pending» была бы записана базой 500;
    // • убрать условие InitialEtaMinutes is null — вторая оценка при cut перезапишет 300 → 400,
    //   красный последний Should.
    [Fact]
    public void SetFeatureNote_InitialEtaMinutes_ПишетсяОдинРазИзПервойОценкиПриНарезанномПлане()
    {
        var epic = CreateEpic("u");

        // Без снимка учёта базовый срок не пишется вовсе (в живых путях снимка нет только когда нет
        // проекции) — даже когда фича идёт.
        _sut.SetFeatureNote(epic.Id, "без снимка", null, false, "prod", "running", Estimate(500));
        _sut.GetById(epic.Id)!.InitialEtaMinutes.Should().BeNull("нет снимка учёта — нет базы");

        // Фича уже идёт, плана нет: прежний признак пустил бы эту оценку как базу.
        _sut.SetFeatureNote(epic.Id, "план не нарезан", null, false, "prod", "running", Estimate(500),
            new TaskManager.FeatureEstimateContext("prod", "pending", 0, 0));
        _sut.GetById(epic.Id)!.InitialEtaMinutes.Should().BeNull("оценка до нарезки плана — не база");

        _sut.SetFeatureNote(epic.Id, "идёт", null, false, "prod", "running", Estimate(null),
            new TaskManager.FeatureEstimateContext("prod", "cut", 0, 3));
        _sut.GetById(epic.Id)!.InitialEtaMinutes.Should().BeNull("оценка без срока не считается");

        _sut.SetFeatureNote(epic.Id, "идёт", null, false, "prod", "running", Estimate(300),
            new TaskManager.FeatureEstimateContext("prod", "cut", 0, 3));
        _sut.SetFeatureNote(epic.Id, "дольше", null, false, "prod", "running", Estimate(400),
            new TaskManager.FeatureEstimateContext("prod", "cut", 1, 3));
        _sut.SetFeatureNote(epic.Id, "", null, false, "prod", "running");

        _sut.GetById(epic.Id)!.InitialEtaMinutes.Should().Be(300,
            "первая оценка при cut, не перезаписывается, снятие голоса не трогает");
    }

    [Fact]
    public void SetFeatureNote_НеЭпикИНетТакого_Null()
    {
        var step = _sut.Create(null, "u", new CreateTaskRequest("шаг"));

        _sut.SetFeatureNote(step.Id, "текст", null, true, "", "").Should().BeNull();
        _sut.SetFeatureNote("нет-такого", "текст", null, true, "", "").Should().BeNull();
        step.Note.Should().BeNull();
    }

    [Fact]
    public void FeatureHoldRefusal_ManualHold_РабочаяЗадачаФичиОтказана()
    {
        var epic = CreateEpic("u");
        var step = _sut.Create(null, "u", new CreateTaskRequest("шаг",
            FeatureId: epic.Id, Role: TaskRoles.Step));
        _sut.SetHold(epic.Id, FeatureHoldReasons.Manual);

        _sut.FeatureHoldRefusal(step).Should().Be("Фича на паузе, снимите паузу на странице фичи.");

        // Задача без фичи — проходит всегда (контракт :170)
        _sut.FeatureHoldRefusal(_sut.Create(null, "u", new CreateTaskRequest("обычная")))
            .Should().BeNull();
        // Висячий FeatureId (эпик не найден) — как задача без фичи: не блокируем. Такой
        // FeatureId создаётся не Create'ом (там fail-closed валидация), а старыми данными —
        // поэтому задача собрана напрямую, гейт на неё смотрит как на чистую функцию.
        _sut.FeatureHoldRefusal(new TaskItem { Title = "висяк", FeatureId = "нет-такого-эпика" })
            .Should().BeNull();
    }

    [Fact]
    public void FeatureHoldRefusal_DraftHold_ПропускаетТолькоПодготовку()
    {
        var epic = CreateEpic("u");
        _sut.SetHold(epic.Id, FeatureHoldReasons.Draft);

        // Роли подготовки (cut/design/plan/consult) — разрешены (контракт :171)
        foreach (var role in new[] { TaskRoles.Cut, TaskRoles.Design, TaskRoles.Plan, TaskRoles.Consult })
            _sut.FeatureHoldRefusal(_sut.Create(null, "u", new CreateTaskRequest("подготовка",
                FeatureId: epic.Id, Role: role))).Should().BeNull(role);

        // Рабочая роль — отказана
        _sut.FeatureHoldRefusal(_sut.Create(null, "u", new CreateTaskRequest("шаг",
            FeatureId: epic.Id, Role: TaskRoles.Step)))
            .Should().Be("Фича — черновик, запустите её на странице фичи.");
    }

    // queue — та же пауза, что manual (W4-HOLD-G, R-HOLD-G находка 1): правило в
    // FeatureProjector.HoldAllows/IsPaused, здесь проверяется гейт на живой ветке. Мутация
    // «сузить формулу до manual»: step получил бы текст «черновик», plan прошёл бы → красное.
    [Fact]
    public void FeatureHoldRefusal_QueueHold_ОтказываетРабочуюИПодготовку()
    {
        var epic = CreateEpic("u");
        _sut.SetHold(epic.Id, FeatureHoldReasons.Queue);

        _sut.FeatureHoldRefusal(_sut.Create(null, "u", new CreateTaskRequest("шаг",
            FeatureId: epic.Id, Role: TaskRoles.Step)))
            .Should().Be("Фича на паузе, снимите паузу на странице фичи.",
                "queue — пауза: рабочая роль отказана, как при manual");

        _sut.FeatureHoldRefusal(_sut.Create(null, "u", new CreateTaskRequest("план",
            FeatureId: epic.Id, Role: TaskRoles.Plan)))
            .Should().Be("Фича на паузе, снимите паузу на странице фичи.",
                "queue — не черновик: подготовка тоже отказана");
    }

    [Fact]
    public void FeatureHoldRefusal_СнятиеПаузыРазрешаетЗапуск()
    {
        var epic = CreateEpic("u");
        var step = _sut.Create(null, "u", new CreateTaskRequest("шаг",
            FeatureId: epic.Id, Role: TaskRoles.Step));
        _sut.SetHold(epic.Id, FeatureHoldReasons.Manual);
        _sut.FeatureHoldRefusal(step).Should().NotBeNull();

        _sut.ClearHold(epic.Id);
        _sut.FeatureHoldRefusal(step).Should().BeNull("снятие паузы снимает и запрет запуска");
    }

    // R-HOLD-G (находка 3): контракт §1 :170 — Allows(task, owner): эпик берётся в сфере
    // владельца задачи. Чужой эпик — не фича этой задачи, как висячий FeatureId: пропускаем.
    // Мутация: убрать сверку владельца в FeatureHoldRefusal — чужой эпик заблокирует → красное.
    [Fact]
    public void FeatureHoldRefusal_ЧужойЭпик_НеГейт()
    {
        var foreign = CreateEpic("u2"); // эпик другого владельца
        _sut.SetHold(foreign.Id, FeatureHoldReasons.Manual);
        // Ссылка на чужой эпик возможна только старыми данными: Create'а владелец сверяет
        // и такую ссылку отвергает (ValidateFeatureFields).
        var task = new TaskItem { Title = "чужая фича", FeatureId = foreign.Id, Role = TaskRoles.Step,
            OwnerId = "u" };
        _sut.FeatureHoldRefusal(task).Should().BeNull(
            "гейт по владельцу: чужой эпик — не фича этой задачи, не блокируем");

        // Свой эпик того же владельца — гейт работает (граница проверки):
        var own = CreateEpic("u");
        _sut.SetHold(own.Id, FeatureHoldReasons.Manual);
        var ownTask = new TaskItem { Title = "свой шаг", FeatureId = own.Id, Role = TaskRoles.Step,
            OwnerId = "u" };
        _sut.FeatureHoldRefusal(ownTask).Should().NotBeNull("свой эпик на паузе — отказ как раньше");
    }

    // R-HOLD-G2 (находка 2): причина вне словаря — фоллбэк как черновик: текст отказа
    // «черновик», подготовка разрешена, рабочие роли закрыты. Мутация: сузить IsDraft до
    // Reason == Draft — текст стал бы «пауза» при не-паузе → красное.
    [Fact]
    public void FeatureHoldRefusal_НеизвестнаяПричина_КакЧерновик()
    {
        var epic = CreateEpic("u");
        _sut.SetHold(epic.Id, "нет-в-словаре"); // словарь фильтрует REST, не SetHold
        _sut.FeatureHoldRefusal(new TaskItem { Title = "шаг", FeatureId = epic.Id, Role = TaskRoles.Step })
            .Should().Be("Фича — черновик, запустите её на странице фичи.",
                "вне словаря — не пауза: текст отказа по фоллбэку «черновик»");
        _sut.FeatureHoldRefusal(new TaskItem { Title = "план", FeatureId = epic.Id, Role = TaskRoles.Plan })
            .Should().BeNull("подготовка разрешена, как при черновике");
    }

    // ─── FS-E1: ожидание человека ────────────────────────────────────────────

    [Fact]
    public void SetAwaitingHuman_ТримитШтампуетSinceИПишетПару()
    {
        var task = _sut.Create("p", "u", new CreateTaskRequest("Задача"));
        var before = DateTime.UtcNow;

        var set = _sut.SetAwaitingHuman(task.Id, "  выбрать вариант A или B  ");

        set.Should().NotBeNull();
        set!.AwaitingHumanReason.Should().Be("выбрать вариант A или B");
        set.AwaitingHumanSince.Should().NotBeNull();
        set.AwaitingHumanSince!.Value.Should().BeOnOrAfter(before, "Since штампует сервер");
    }

    [Theory]
    [InlineData("")]
    [InlineData("   ")]
    [InlineData(null)]
    public void SetAwaitingHuman_ПустойAsk_Отказ(string? ask)
    {
        var task = _sut.Create("p", "u", new CreateTaskRequest("Задача"));
        var act = () => _sut.SetAwaitingHuman(task.Id, ask);
        act.Should().Throw<InvalidOperationException>();
        _sut.GetById(task.Id)!.AwaitingHumanSince.Should().BeNull("отказ ничего не записал");
    }

    // Граница: ровно 120 — можно, 121 — отказ (считается после Trim).
    [Fact]
    public void SetAwaitingHuman_ГраницаЛимита_120Можно121Отказ()
    {
        var task = _sut.Create("p", "u", new CreateTaskRequest("Задача"));
        _sut.SetAwaitingHuman(task.Id, " " + new string('я', 120) + " ")!
            .AwaitingHumanReason!.Length.Should().Be(120);

        var act = () => _sut.SetAwaitingHuman(task.Id, new string('я', 121));
        act.Should().Throw<InvalidOperationException>().WithMessage("*120*");
    }

    [Fact]
    public void SetAwaitingHuman_НетЗадачи_Null()
    {
        _sut.SetAwaitingHuman("нет-такой", "ждём").Should().BeNull();
    }

    [Fact]
    public void SetAwaitingHuman_ПотомClear_СнимаетПару()
    {
        var task = _sut.Create("p", "u", new CreateTaskRequest("Задача"));
        _sut.SetAwaitingHuman(task.Id, "ждём");
        _sut.ClearAwaitingHuman(task.Id);

        var stored = _sut.GetById(task.Id)!;
        stored.AwaitingHumanSince.Should().BeNull();
        stored.AwaitingHumanReason.Should().BeNull();
    }

    // Мутация: записать Since и Reason двумя отдельными шагами вне _awaitLock — параллельный
    // clear между ними оставит Since без Reason (или наоборот) → тест краснеет.
    [Fact]
    public async Task SetClear_Параллельно_ПолейПара()
    {
        var task = _sut.Create("p", "u", new CreateTaskRequest("Задача"));
        var tasks = Enumerable.Range(0, 50).Select(i => Task.Run(() =>
        {
            if (i % 2 == 0) _sut.SetAwaitingHuman(task.Id, "ждём " + i);
            else _sut.ClearAwaitingHuman(task.Id);
        })).ToArray();
        await Task.WhenAll(tasks);

        var stored = _sut.GetById(task.Id)!;
        (stored.AwaitingHumanSince is null).Should().Be(stored.AwaitingHumanReason is null,
            "Since и Reason пишутся парой: оба null или оба заданы");
    }

    // REST-лазейка закрыта: поле в теле игнорируется десериализацией ([JsonIgnore]).
    // Мутация: снять [property: JsonIgnore] с CreateTaskRequest/UpdateTaskRequest — красные ровно эти два.
    [Fact]
    public void CreateTaskRequest_AwaitingHumanВТеле_Игнорируется()
    {
        var req = System.Text.Json.JsonSerializer.Deserialize<CreateTaskRequest>(
            """{"title":"t","awaitingHumanSince":"2026-11-10T10:00:00Z","awaitingHumanReason":"подмена"}""",
            new System.Text.Json.JsonSerializerOptions(System.Text.Json.JsonSerializerDefaults.Web));
        req!.AwaitingHumanSince.Should().BeNull();
        req.AwaitingHumanReason.Should().BeNull();
        var task = _sut.Create("p", "u", req);
        task.AwaitingHumanSince.Should().BeNull();
    }

    [Fact]
    public void UpdateTaskRequest_AwaitingHumanВТеле_Игнорируется()
    {
        var req = System.Text.Json.JsonSerializer.Deserialize<UpdateTaskRequest>(
            """{"title":"t2","awaitingHumanSince":"2026-11-10T10:00:00Z","awaitingHumanReason":"подмена"}""",
            new System.Text.Json.JsonSerializerOptions(System.Text.Json.JsonSerializerDefaults.Web));
        req!.AwaitingHumanSince.Should().BeNull();
        req.AwaitingHumanReason.Should().BeNull();
        var task = _sut.Create("p", "u", new CreateTaskRequest("t"));
        _sut.Update(task.Id, req)!.AwaitingHumanSince.Should().BeNull();
    }

    // ─── Самоснятие (X3): исполнитель своего шага из знаменателя не выводит ────────────────
    // Инвариант §8.4 (docs/research/features-simplify-architecture-2026-11.md): шаг уходит из
    // stepProgress.total только по вердикту «withdrawn», поставленному постановщиком, оркестратором
    // или человеком. Сторожа путей 1 (tasks_complete), 2 (tasks_update на закрытой), 5 (Create
    // сразу в Done) — ниже; границы гарда (виток ревью — путь 4, снятие плана — путь 9) — там же.
    // Путь 3 (REST под сервисным токеном) здесь не тестируется: его тест был побайтным
    // дубликатом Исполнитель_СвойШагWithdrawnСNotes и не проверял дверь (FS-XT3, находка 2
    // ревью 495d9c83). Combination flags контроллера — isAgentCall по заголовку и
    // callerIsExecutor по claim typ=svc (TasksController.cs:666-682) — сторожат host-тесты
    // PutStepWithdrawn_СервисныйТокенБезСессии_400 и CreateWithdrawnStep_СервисныйТокенБезNotes_400
    // (TasksControllerTests). Мутация «снять clause callerIsExecutor» краснит
    // Исполнитель_СвойШагWithdrawnСNotes / Исполнитель_СвояДоработка / Путь1 / Путь2;
    // мутация «гард только в Update» краснит ровно Путь5-тесты.

    private TaskItem FeatureTask(string role, string stepRef = "X1")
    {
        var epic = CreateEpic("u");
        var reviewOf = role == TaskRoles.Rework
            ? new List<string> { _sut.Create(null, "u", new CreateTaskRequest("ревью",
                FeatureId: epic.Id, Role: TaskRoles.Review, StepRef: "R0")).Id }
            : null;
        return _sut.Create(null, "u", new CreateTaskRequest($"{role} {stepRef}",
            FeatureId: epic.Id, Role: role, StepRef: stepRef, ReviewOf: reviewOf));
    }

    private static TaskVerification WithdrawnVerdict(string? notes = null) =>
        new() { Verdict = TaskVerdicts.Withdrawn, Notes = notes, VerifiedAt = DateTime.UtcNow };

    // Путь 1: MCP tasks_complete (Status=Done + Verification) — исполнитель своего шага.
    [Fact]
    public void Путь1_CompleteWithdrawn_ИсполнительСвоегоШага_Отказ()
    {
        var step = FeatureTask(TaskRoles.Step);

        var act = () => _sut.Update(step.Id, new UpdateTaskRequest(
            Status: TaskItemStatus.Done, ResultMarkdown: "готово", Verification: WithdrawnVerdict()),
            isAgentCall: true, callerIsExecutor: true);

        act.Should().Throw<InvalidOperationException>()
            .Which.Message.Should().Contain("Снять шаг может постановщик или человек");
        var stored = _sut.GetById(step.Id)!;
        stored.Status.Should().Be(TaskItemStatus.Todo, "отказ до записи: ни статус, ни вердикт не применены");
        stored.Verification.Should().BeNull();
    }

    // Путь 2: MCP tasks_update — вердикт на уже закрытой задаче шага (без смены статуса).
    [Fact]
    public void Путь2_ВердикНаЗакрытомШаге_Исполнитель_Отказ()
    {
        var step = FeatureTask(TaskRoles.Step);
        _sut.Update(step.Id, new UpdateTaskRequest(Status: TaskItemStatus.Done),
            isAgentCall: true, callerIsExecutor: true); // штатное закрытие исполнителем, без вердикта

        var act = () => _sut.Update(step.Id,
            new UpdateTaskRequest(Verification: WithdrawnVerdict("сам себе снял")),
            isAgentCall: true, callerIsExecutor: true);

        act.Should().Throw<InvalidOperationException>()
            .Which.Message.Should().Contain("Снять шаг может постановщик или человек");
        _sut.GetById(step.Id)!.Verification.Should().BeNull("при отказе состояние не меняется");
    }

    // Первая clause сильнее Notes-правила: причина от исполнителя не открывает ему снятие.
    [Fact]
    public void Исполнитель_СвойШагWithdrawnСNotes_ВсёРавноОтказ()
    {
        var step = FeatureTask(TaskRoles.Step);

        var act = () => _sut.Update(step.Id, new UpdateTaskRequest(
            Status: TaskItemStatus.Done, Verification: WithdrawnVerdict("причину сам написал")),
            isAgentCall: true, callerIsExecutor: true);

        act.Should().Throw<InvalidOperationException>().Which.Message.Should().Contain("постановщик или человек");
    }

    // Доработка — та же роль знаменателя (цепочка шага): гард тот же.
    [Fact]
    public void Исполнитель_СвояДоработкаWithdrawn_Отказ()
    {
        var rework = FeatureTask(TaskRoles.Rework, "X2");

        var act = () => _sut.Update(rework.Id, new UpdateTaskRequest(
            Status: TaskItemStatus.Done, Verification: WithdrawnVerdict("причина есть")),
            isAgentCall: true, callerIsExecutor: true);

        act.Should().Throw<InvalidOperationException>().Which.Message.Should().Contain("постановщик или человек");
    }

    // Оркестратор (агентский вызов, не исполнитель) снимает шаг — только с Notes: причина идёт
    // в журнал витка (FeatureProjector: reason = Verification.Notes).
    [Fact]
    public void Оркестратор_СнимаетШагСNotes_Проходит()
    {
        var step = FeatureTask(TaskRoles.Step);

        var done = _sut.Update(step.Id, new UpdateTaskRequest(
            Status: TaskItemStatus.Done, Verification: WithdrawnVerdict("три возврата, снимаем с выкладки")),
            isAgentCall: true, callerIsExecutor: false)!;

        done.Status.Should().Be(TaskItemStatus.Done);
        done.Verification!.Verdict.Should().Be(TaskVerdicts.Withdrawn);
    }

    [Fact]
    public void Оркестратор_СнимаетШагБезNotes_Отказ()
    {
        var step = FeatureTask(TaskRoles.Step);

        var act = () => _sut.Update(step.Id, new UpdateTaskRequest(
            Status: TaskItemStatus.Done, Verification: WithdrawnVerdict("  ")),
            isAgentCall: true, callerIsExecutor: false);

        act.Should().Throw<InvalidOperationException>().Which.Message.Should().Contain("notes");
        _sut.GetById(step.Id)!.Status.Should().Be(TaskItemStatus.Todo, "отказ до записи");
    }

    // Человек (REST без агентских признаков) — свободно: ему принадлежит решение о снятии.
    [Fact]
    public void Человек_СнимаетШагБезNotes_Проходит()
    {
        var step = FeatureTask(TaskRoles.Step);

        var done = _sut.Update(step.Id, new UpdateTaskRequest(
            Status: TaskItemStatus.Done, Verification: WithdrawnVerdict()))!;

        done.Status.Should().Be(TaskItemStatus.Done);
        done.Verification!.Verdict.Should().Be(TaskVerdicts.Withdrawn);
    }

    // Путь 5: Create шага сразу в Done с «withdrawn» (TaskManager, блок после обнуления вердикта
    // у незакрытой). Агентский путь (CreatedByHuman=false) без Notes — отказ, задача не рождается.
    [Fact]
    public void Путь5_СозданиеСнятогоШагаБезNotes_Отказ()
    {
        var epic = CreateEpic("u");

        var act = () => _sut.Create(null, "u", new CreateTaskRequest("снятый при рождении",
            FeatureId: epic.Id, Role: TaskRoles.Step, StepRef: "X5", Status: TaskItemStatus.Done,
            Verification: WithdrawnVerdict()));

        act.Should().Throw<InvalidOperationException>().Which.Message.Should().Contain("notes");
        _sut.GetAll().Should().NotContain(t => t.Title == "снятый при рождении", "отказ до вставки в стор");
    }

    [Fact]
    public void Путь5_СозданиеСнятогоШагаСNotes_Проходит()
    {
        var epic = CreateEpic("u");

        var step = _sut.Create(null, "u", new CreateTaskRequest("снятый с причиной",
            FeatureId: epic.Id, Role: TaskRoles.Step, StepRef: "X5", Status: TaskItemStatus.Done,
            Verification: WithdrawnVerdict("план переписан, шаг не выполняется")));

        step.Status.Should().Be(TaskItemStatus.Done);
        step.Verification!.Verdict.Should().Be(TaskVerdicts.Withdrawn);
    }

    // Человеческий путь Create (CreatedByHuman=true — его ставят только UI/API) — свободно.
    [Fact]
    public void Путь5_Человек_СозданиеСнятогоШагаБезNotes_Проходит()
    {
        var epic = CreateEpic("u");

        var step = _sut.Create(null, "u", new CreateTaskRequest("снял человек",
            FeatureId: epic.Id, Role: TaskRoles.Step, StepRef: "X5", Status: TaskItemStatus.Done,
            CreatedByHuman: true, Verification: WithdrawnVerdict()));

        step.Verification!.Verdict.Should().Be(TaskVerdicts.Withdrawn);
    }

    // Исполнитель при Create — создатель, назначивший задачу себе (CreatedPersona == исполнителю):
    // иного признака исполнителя в момент создания нет; self-назначение + снятие — тот же отказ.
    [Fact]
    public void Путь5_СоздательНазначилСебяИсполнителем_СнятьНеМожет()
    {
        var epic = CreateEpic("u");

        var act = () => _sut.Create(null, "u", new CreateTaskRequest("снял себя сам",
            FeatureId: epic.Id, Role: TaskRoles.Step, StepRef: "X5", Status: TaskItemStatus.Done,
            PersonaId: "prs-exec", CreatedByPersonaId: "prs-exec",
            Verification: WithdrawnVerdict("причину написал сам")));

        act.Should().Throw<InvalidOperationException>().Which.Message.Should().Contain("постановщик или человек");
    }

    // Граница гарда (путь 4): виток ревью/проверки/финала снимает ревьюер или оркестратор —
    // это не самоснятие, исполнитель витком не владеет. Роль вне step/rework — гард молчит.
    [Fact]
    public void Ревьюер_ВитокWithdrawn_ГардНеТрогает()
    {
        var review = FeatureTask(TaskRoles.Review, "R9");

        var done = _sut.Update(review.Id, new UpdateTaskRequest(
            Status: TaskItemStatus.Done, Verification: WithdrawnVerdict("шаг снят по существу")),
            isAgentCall: true, callerIsExecutor: false)!;

        done.Verification!.Verdict.Should().Be(TaskVerdicts.Withdrawn);
    }

    // Граница гарда (путь 9): снятие плана — не снятие шага, Notes не требуются.
    [Fact]
    public void СнятиеПланаWithdrawnБезNotes_ГардНеТрогает()
    {
        var plan = CreatePlan("u", CreateEpic("u").Id, "X1");

        var done = _sut.Update(plan.Id, new UpdateTaskRequest(
            Status: TaskItemStatus.Done, Verification: WithdrawnVerdict()),
            isAgentCall: true, callerIsExecutor: false)!;

        done.Verification!.Verdict.Should().Be(TaskVerdicts.Withdrawn);
    }

    // ─── FS-XT0 (доработка ревью d27c643c): Origin вердикта из тела задачи не принимается ──────
    // Инвариант §8.4: значение Origin ставит только серверный путь снятия закрытого хвоста
    // (WithdrawMergeTail, FS-XT1) — оно не проходит через тело запроса. Create и Update обеих
    // дверей (REST и MCP) его снимают (TaskManager.StripOriginFromBody): иначе POST/PUT с
    // origin=merge_tail оставил бы в сторе подделку, а FeatureStepAccounting посчитал бы её по
    // Origin в stepProgress.withdrawnAtMerge (FeatureStepAccounting.cs:396-401). Дверь POST
    // сторожит host-тест CreateOriginИзТела_НеДоходитДоСчёта (TasksControllerTests); PUT и MCP
    // были закрыты и раньше — пересборкой вердикта по списку полей (TasksController.cs:643-652,
    // в MCP-тулсете поля origin нет), теперь норма одна на все пути.
    // Мутации: убрать StripOriginFromBody в Create → красные Create_ВердикИзТела_OriginНеПишется
    // и ТелоСOriginMergeTail_НеНадуваетWithdrawnAtMerge; убрать в Update → красный
    // Update_ВердикИзТела_OriginНеПишется.

    private static TaskVerification BodyVerdictWithFakeOrigin() => new()
    {
        Verdict = TaskVerdicts.Withdrawn,
        Notes = "постановщик снял",
        Origin = TaskVerificationOrigins.MergeTail,
    };

    // Create (путь 5, человеческий — ему снятие принадлежит): вердикт остаётся, Origin из тела — нет.
    [Fact]
    public void Create_ВердикИзТела_OriginНеПишется()
    {
        var epic = CreateEpic("u");

        var step = _sut.Create(null, "u", new CreateTaskRequest("снятый при рождении",
            FeatureId: epic.Id, Role: TaskRoles.Step, StepRef: "X5", Status: TaskItemStatus.Done,
            CreatedByHuman: true, Verification: BodyVerdictWithFakeOrigin()));

        step.Verification!.Verdict.Should().Be(TaskVerdicts.Withdrawn, "нормализуется только Origin");
        step.Verification!.Origin.Should().BeNull("Origin ставит только серверный путь снятия хвоста");
        _sut.GetById(step.Id)!.Verification!.Origin.Should().BeNull("то же в сохранённой записи");
    }

    // Update (тело MCP/PUT): та же норма — вердикт пишется, присланный Origin снимается.
    [Fact]
    public void Update_ВердикИзТела_OriginНеПишется()
    {
        var step = FeatureTask(TaskRoles.Step);

        var done = _sut.Update(step.Id, new UpdateTaskRequest(
            Status: TaskItemStatus.Done, Verification: BodyVerdictWithFakeOrigin()),
            isAgentCall: true, callerIsExecutor: false)!;

        done.Verification!.Verdict.Should().Be(TaskVerdicts.Withdrawn);
        done.Verification!.Origin.Should().BeNull();
        _sut.GetById(step.Id)!.Verification!.Origin.Should().BeNull("то же в сохранённой записи");
    }

    // Счётчик подделки не видит: шаг, «снятый при мерже» самим телом, остаётся снятием по существу
    // — withdrawn есть, withdrawnAtMerge нет.
    [Fact]
    public void ТелоСOriginMergeTail_НеНадуваетWithdrawnAtMerge()
    {
        var epic = CreateEpic("u");
        CreatePlan("u", epic.Id, "X1");
        _sut.Create(null, "u", new CreateTaskRequest("снятый телом",
            FeatureId: epic.Id, Role: TaskRoles.Step, StepRef: "X1", Status: TaskItemStatus.Done,
            CreatedByHuman: true, Verification: BodyVerdictWithFakeOrigin()));

        var run = FeatureProjector.Build(epic, _sut.GetAll(), DateTime.UtcNow);

        run.StepProgress.Withdrawn.Should().Be(1, "снятие по вердикту считается как обычно");
        run.StepProgress.WithdrawnAtMerge.Should().Be(0, "Origin из тела до учёта не дошёл");
    }
}
