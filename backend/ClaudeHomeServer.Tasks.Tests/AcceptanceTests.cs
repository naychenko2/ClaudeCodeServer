using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services.Tasks;

namespace ClaudeHomeServer.Tests.Services;

// Критерии приёмки и свидетельства: единственный гейт — TaskManager (AcceptanceRules).
public class AcceptanceTests : IDisposable
{
    private readonly string _dir;
    private readonly TaskManager _sut;

    public AcceptanceTests()
    {
        _dir = Path.Combine(Path.GetTempPath(), "acceptance_tests_" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(_dir);
        _sut = new TaskManager(new ConfigurationBuilder()
            .AddInMemoryCollection(new Dictionary<string, string?> { ["DataPath"] = Path.Combine(_dir, "projects.json") })
            .Build());
    }

    public void Dispose()
    {
        _sut.Dispose();
        if (Directory.Exists(_dir)) Directory.Delete(_dir, recursive: true);
    }

    private TaskItem TaskWithThreeCriteria() => _sut.Create(null, "u", new CreateTaskRequest("t",
        Acceptance: [new("", "кнопка ≥ 40 по обеим сторонам"), new("", "ui_probe без находок"), new("", "тест красный на мутации")]));

    private static AcceptanceEvidence Ev(string id) => new(id, "прогон", "ок");

    [Fact]
    public void Create_ПустымId_ПрисваиваетСтабильныеId()
    {
        var task = TaskWithThreeCriteria();
        task.Acceptance.Select(c => c.Id).Should().Equal("c1", "c2", "c3");
    }

    [Fact]
    public void Закрытие_БезСвидетельств_ОтказСПеречнемВсехТрёх()
    {
        var task = TaskWithThreeCriteria();

        var act = () => _sut.Update(task.Id, new UpdateTaskRequest(Status: TaskItemStatus.Done));

        var ex = act.Should().Throw<InvalidOperationException>().Which;
        ex.Message.Should().Contain("c1").And.Contain("c2").And.Contain("c3");
        _sut.GetById(task.Id)!.Status.Should().NotBe(TaskItemStatus.Done, "при отказе состояние не меняется");
    }

    [Fact]
    public void Закрытие_ДвумяИзТрёх_ОтказПеречисляетТолькоНезакрытый()
    {
        var task = TaskWithThreeCriteria();

        var act = () => _sut.Update(task.Id, new UpdateTaskRequest(
            Status: TaskItemStatus.Done, Evidence: [Ev("c1"), Ev("c3")]));

        var msg = act.Should().Throw<InvalidOperationException>().Which.Message;
        msg.Should().Contain("c2").And.NotContain("c1:").And.NotContain("c3:");
        // Свидетельства из отказавшего вызова не сохраняются
        _sut.GetById(task.Id)!.Evidence.Should().BeEmpty();
    }

    [Fact]
    public void Закрытие_ВсемиТремя_Проходит()
    {
        var task = TaskWithThreeCriteria();

        var done = _sut.Update(task.Id, new UpdateTaskRequest(
            Status: TaskItemStatus.Done, Evidence: [Ev("c1"), Ev("c2"), Ev("c3")]))!;

        done.Status.Should().Be(TaskItemStatus.Done);
        done.Evidence.Should().HaveCount(3);
    }

    [Fact]
    public void Свидетельства_НакапливаютсяМеждуВызовами()
    {
        var task = TaskWithThreeCriteria();
        _sut.Update(task.Id, new UpdateTaskRequest(Evidence: [Ev("c1")]));
        _sut.Update(task.Id, new UpdateTaskRequest(Evidence: [Ev("c2"), new("c1", "повтор", "новое")]));

        var cur = _sut.GetById(task.Id)!;
        cur.Evidence.Should().HaveCount(2);
        cur.Evidence.Single(e => e.CriterionId == "c1").How.Should().Be("повтор");
    }

    [Fact]
    public void Свидетельство_ПустоеИлиНаНеизвестныйКритерий_Отказ()
    {
        var task = TaskWithThreeCriteria();

        var empty = () => _sut.Update(task.Id, new UpdateTaskRequest(Evidence: [new("c1", "  ", "ок")]));
        var unknown = () => _sut.Update(task.Id, new UpdateTaskRequest(Evidence: [Ev("zzz")]));

        empty.Should().Throw<InvalidOperationException>();
        unknown.Should().Throw<InvalidOperationException>().Which.Message.Should().Contain("zzz");
    }

    [Fact]
    public void ЗадачаБезКритериев_ЗакрываетсяКакРаньше()
    {
        var task = _sut.Create(null, "u", new CreateTaskRequest("обычная"));

        var done = _sut.Update(task.Id, new UpdateTaskRequest(Status: TaskItemStatus.Done))!;

        done.Status.Should().Be(TaskItemStatus.Done);
        done.Acceptance.Should().BeEmpty();
    }

    [Fact]
    public void Создание_СразуЗакрытойСКритериями_Отказ()
    {
        var act = () => _sut.Create(null, "u", new CreateTaskRequest("t",
            Status: TaskItemStatus.Done, Acceptance: [new("", "критерий")]));

        act.Should().Throw<InvalidOperationException>();
    }

    [Fact]
    public void Исполнитель_НеМожетУбратьИлиИзменитьКритерий()
    {
        var task = TaskWithThreeCriteria();

        var remove = () => _sut.Update(task.Id, new UpdateTaskRequest(Acceptance: []),
            isAgentCall: true, callerIsExecutor: true);
        var edit = () => _sut.Update(task.Id, new UpdateTaskRequest(
            Acceptance: [new("c1", "поправил формулировку")]), isAgentCall: true, callerIsExecutor: true);

        remove.Should().Throw<InvalidOperationException>().Which.Message.Should().Contain("acceptance");
        edit.Should().Throw<InvalidOperationException>();
        _sut.GetById(task.Id)!.Acceptance.Should().HaveCount(3);
    }

    [Fact]
    public void Исполнитель_МожетДобавлятьСвидетельстваИЗакрыватьПоГейту()
    {
        var task = TaskWithThreeCriteria();

        var done = _sut.Update(task.Id, new UpdateTaskRequest(
            Status: TaskItemStatus.Done, Evidence: [Ev("c1"), Ev("c2"), Ev("c3")]),
            isAgentCall: true, callerIsExecutor: true)!;

        done.Status.Should().Be(TaskItemStatus.Done);
    }

    [Fact]
    public void ПостановщикИЧеловек_МогутМенятьКритерии()
    {
        var task = TaskWithThreeCriteria();

        // Постановщик: агентский вызов, но не исполнитель этой задачи
        _sut.Update(task.Id, new UpdateTaskRequest(Acceptance: [new("c1", "оставили один")]),
            isAgentCall: true, callerIsExecutor: false);
        // Человек: REST без агентских признаков
        var human = _sut.Update(task.Id, new UpdateTaskRequest(Acceptance: []))!;

        human.Acceptance.Should().BeEmpty();
    }

    [Fact]
    public void УбранныйКритерий_СвидетельствоОтбрасывается()
    {
        var task = TaskWithThreeCriteria();
        _sut.Update(task.Id, new UpdateTaskRequest(Evidence: [Ev("c1"), Ev("c2")]));

        var after = _sut.Update(task.Id, new UpdateTaskRequest(Acceptance: [new("c2", "ui_probe без находок")]))!;

        after.Evidence.Select(e => e.CriterionId).Should().Equal("c2");
    }

    [Fact]
    public void СтарыйTasksJson_БезПолей_ЧитаетсяПустымиСписками()
    {
        var item = System.Text.Json.JsonSerializer.Deserialize<TaskItem>(
            """{"id":"old-1","title":"старая"}""",
            new System.Text.Json.JsonSerializerOptions(System.Text.Json.JsonSerializerDefaults.Web))!;

        item.Acceptance.Should().BeEmpty();
        item.Evidence.Should().BeEmpty();
    }

    [Fact]
    public void ТекстКритерияПустой_ОтказНаСоздании()
    {
        var act = () => _sut.Create(null, "u", new CreateTaskRequest("t", Acceptance: [new("", "  ")]));

        act.Should().Throw<InvalidOperationException>();
    }

    [Fact]
    public void ЯвныйNullВJson_ЧитаетсяПустымиСпискамиБезПадения()
    {
        var item = System.Text.Json.JsonSerializer.Deserialize<TaskItem>(
            """{"id":"old-2","title":"после ручной правки","acceptance":null,"evidence":null}""",
            new System.Text.Json.JsonSerializerOptions(System.Text.Json.JsonSerializerDefaults.Web))!;

        item.Acceptance.Should().NotBeNull().And.BeEmpty();
        item.Evidence.Should().NotBeNull().And.BeEmpty();
    }

    [Fact]
    public void Исполнитель_ТеЖеКритерииВДругомПорядке_Проходит()
    {
        var task = TaskWithThreeCriteria();
        var reordered = task.Acceptance.AsEnumerable().Reverse().ToList();

        var updated = _sut.Update(task.Id, new UpdateTaskRequest(Acceptance: reordered),
            isAgentCall: true, callerIsExecutor: true)!;

        updated.Acceptance.Should().HaveCount(3);
    }

    private TaskItem Epic() => _sut.Create(null, "u", new CreateTaskRequest("эпик", Role: "feature",
        Acceptance: [new("", "первый"), new("", "второй")]));

    [Fact]
    public void Эпик_СПометкойClosedWithoutCheck_ЗакрываетсяБезСвидетельств()
    {
        var epic = Epic();
        var done = _sut.Update(epic.Id, new UpdateTaskRequest(
            Status: TaskItemStatus.Done, Outcome: DefectOutcome.ClosedWithoutCheck))!;
        done.Status.Should().Be(TaskItemStatus.Done);
        done.Outcome.Should().Be(DefectOutcome.ClosedWithoutCheck);
    }

    [Fact]
    public void Эпик_БезПометки_ОтказСПеречнемКритериев()
    {
        var epic = Epic();
        var act = () => _sut.Update(epic.Id, new UpdateTaskRequest(Status: TaskItemStatus.Done));
        act.Should().Throw<InvalidOperationException>().WithMessage("*первый*второй*");
    }

    [Fact]
    public void Шаг_СПометкойClosedWithoutCheck_ОтказКакРаньше()
    {
        var task = _sut.Create(null, "u", new CreateTaskRequest("шаг", Acceptance: [new("", "критерий")]));
        var act = () => _sut.Update(task.Id, new UpdateTaskRequest(
            Status: TaskItemStatus.Done, Outcome: DefectOutcome.ClosedWithoutCheck));
        act.Should().Throw<InvalidOperationException>().WithMessage("*нет свидетельств*");
    }

    [Fact]
    public void Шаг_СменойРолиНаФичуIPометкойОднимUpdate_ГейтНеСнимается()
    {
        // Ревью 08597a4f (major): роль в снятии гейта берётся из ХРАНИМОЙ задачи — «шаг +
        // role=feature + outcome=closedWithoutCheck» одним Update критерии не обходит.
        var task = _sut.Create(null, "u", new CreateTaskRequest("шаг", Acceptance: [new("", "критерий")]));
        var act = () => _sut.Update(task.Id, new UpdateTaskRequest(
            Status: TaskItemStatus.Done, Role: "feature", Outcome: DefectOutcome.ClosedWithoutCheck));
        act.Should().Throw<InvalidOperationException>().WithMessage("*критерий*");
    }

    [Fact]
    public void Эпик_ПереоткрытиеСбрасываетПометку()
    {
        var epic = Epic();
        _sut.Update(epic.Id, new UpdateTaskRequest(Status: TaskItemStatus.Done, Outcome: DefectOutcome.ClosedWithoutCheck));
        var reopened = _sut.Update(epic.Id, new UpdateTaskRequest(Status: TaskItemStatus.InProgress))!;
        reopened.Outcome.Should().BeNull();
    }

    [Fact]
    public void SameCriteria_РазныйТекстИлиСоставПриТомЖеЧисле_НеРавны()
    {
        AcceptanceCriterion[] a = [new("c1", "x"), new("c2", "y")];

        AcceptanceRules.SameCriteria(a, [new("c2", "y"), new("c1", "x")]).Should().BeTrue();
        AcceptanceRules.SameCriteria(a, [new("c1", "x"), new("c2", "иначе")]).Should().BeFalse();
        AcceptanceRules.SameCriteria(a, [new("c1", "x"), new("c3", "y")]).Should().BeFalse();
        AcceptanceRules.SameCriteria(a, [new("c1", "x")]).Should().BeFalse();
    }

    // ─── Требования фичи (R1…Rn) и Covers: разрез «требования фичи и сходимость» §1–§2 ───

    private TaskItem EpicWithRequirements(params (string Id, string Text)[] requirements) =>
        _sut.Create(null, "u", new CreateTaskRequest("эпик", Role: "feature",
            Acceptance: requirements.Select(r => new AcceptanceCriterion(r.Id, r.Text)).ToList()));

    private TaskItem FinalOf(TaskItem epic, TaskItemStatus? status = null,
        params AcceptanceCriterion[] manual) =>
        _sut.Create(null, "u", new CreateTaskRequest("Финальная проверка", FeatureId: epic.Id,
            Role: "final", Status: status,
            Acceptance: manual.Length == 0 ? null : manual.ToList()));

    private TaskItem StepOf(TaskItem epic, params AcceptanceCriterion[] criteria) =>
        _sut.Create(null, "u", new CreateTaskRequest("шаг", FeatureId: epic.Id,
            Role: "step", Acceptance: criteria.Length == 0 ? null : criteria.ToList()));

    private static string[]? Covers(AcceptanceCriterion c) => c.Covers?.ToArray();

    [Fact]
    public void Covers_НормализуетсяИСохраняетсяВСторе()
    {
        var epic = EpicWithRequirements(("R1", "первое"), ("R2", "второе"));
        var step = StepOf(epic, new AcceptanceCriterion("c1", "критерий", [" R1 ", "R1", "R2"]));

        step.Acceptance.Single().Covers.Should().Equal("R1", "R2");
        // Критерий без ссылок: Covers = null (поле не появится и в JSON стора)
        StepOf(epic, new AcceptanceCriterion("c2", "без ссылок")).Acceptance.Single().Covers.Should().BeNull();
    }

    [Fact]
    public void SameCriteria_CoversСравниваютсяПоСодержимому()
    {
        AcceptanceCriterion[] a = [new("c1", "x", ["R1", "R2"])];
        // Порядок и дубли ссылок не важны — список в сторе нормализован, но пересылаемый
        // клиентом список — другой экземпляр и другой порядок.
        AcceptanceRules.SameCriteria(a, [new("c1", "x", ["R2", "R1", "R2"])]).Should().BeTrue();
        // Подмена ссылок исполнителем видна (И1: исполнитель не меняет требования, включая Covers).
        AcceptanceRules.SameCriteria(a, [new("c1", "x", ["R1"])]).Should().BeFalse();
        AcceptanceRules.SameCriteria(a, [new("c1", "x")]).Should().BeFalse();
        AcceptanceRules.SameCriteria(a, [new("c1", "x", ["R1", "R2"])]).Should().BeTrue();
    }

    [Fact]
    public void SameCriteria_CoversКакМножестваСтрок_РазделительВнутриIdНеДаётЛожногоРавенства()
    {
        // Доработка (ревью c7fe451e, И1): нормализация допускает разделитель внутри id, а
        // прежнее сравнение склеивало Covers в строку с фиксированным разделителем — РАЗНЫЕ
        // множества объявлялись равными: ["a<SEP>b"] и ["a","b"] склеивались в одну строку.
        // Сравнение — как у множеств строк; порядок и дубли по-прежнему не важны.
        var sep = (char)0x1F;
        AcceptanceCriterion[] a = [new("c1", "x", [$"a{sep}b"])];
        AcceptanceRules.SameCriteria(a, [new("c1", "x", ["a", "b"])]).Should().BeFalse(
            "одна ссылка с разделителем внутри и две отдельные — разные множества");
        AcceptanceRules.SameCriteria(a, [new("c1", "x", [$"a{sep}b", $"a{sep}b"])]).Should().BeTrue(
            "дубли внутри критерия не важны");
        AcceptanceRules.SameCriteria(
            [new("c1", "x", ["a", "b"])], [new("c1", "x", ["b", "a", "b"])]).Should().BeTrue(
            "порядок и дубли не важны");
        // Подмена ссылок при том же id и тексте видна (И1).
        AcceptanceRules.SameCriteria(
            [new("c1", "x", ["R1"])], [new("c1", "x", ["R2"])]).Should().BeFalse();
    }

    [Fact]
    public void Covers_НеизвестныйR_ОтказБезЗаписи()
    {
        var epic = EpicWithRequirements(("R1", "первое"), ("R2", "второе"));

        var act = () => StepOf(epic, new AcceptanceCriterion("c1", "критерий", ["R9"]));

        act.Should().Throw<InvalidOperationException>().Which.Message.Should().Contain("R9");
        _sut.GetAll().Should().OnlyContain(t => t.FeatureId != epic.Id || t.Role != "step",
            "при отказе задача не записана");
    }

    [Fact]
    public void Covers_RЧужогоЭпика_Отказ()
    {
        var epicA = EpicWithRequirements(("R1", "первое"));
        var epicB = EpicWithRequirements(("R2", "второе"));

        // R2 существует, но принадлежит ДРУГОЙ фиче: сходимость по чужому требованию — ложная.
        var act = () => StepOf(epicA, new AcceptanceCriterion("c1", "критерий", ["R2"]));

        act.Should().Throw<InvalidOperationException>().Which.Message.Should().Contain("R2");
    }

    [Fact]
    public void Covers_БезFeatureId_Отказ()
    {
        var act = () => _sut.Create(null, "u", new CreateTaskRequest("вне фичи",
            Acceptance: [new AcceptanceCriterion("c1", "критерий", ["R1"])]));

        act.Should().Throw<InvalidOperationException>().Which.Message.Should().Contain("featureId");
    }

    [Fact]
    public void Covers_ЭпикЧужогоВладельца_ОтказБезЗаписи()
    {
        var foreignEpic = _sut.Create(null, "v", new CreateTaskRequest("чужой эпик", Role: "feature",
            Acceptance: [new("R1", "первое")]));

        var act = () => _sut.Create(null, "u", new CreateTaskRequest("шаг", FeatureId: foreignEpic.Id,
            Role: "step", Acceptance: [new AcceptanceCriterion("c1", "критерий", ["R1"])]));

        act.Should().Throw<InvalidOperationException>();
        // При отказе задача под владельцем «u» не записана (состав стора не изменился).
        _sut.GetAll().Should().OnlyContain(t => t.OwnerId != "u" || t.Role != "step");
    }

    [Fact]
    public void Covers_ВUpdate_НеизвестныйR_ОтказБезИзменения()
    {
        var epic = EpicWithRequirements(("R1", "первое"), ("R2", "второе"));
        var step = StepOf(epic, new AcceptanceCriterion("c1", "критерий", ["R1"]));

        var act = () => _sut.Update(step.Id, new UpdateTaskRequest(Acceptance:
            [new AcceptanceCriterion("c1", "критерий", ["R9"])]));

        act.Should().Throw<InvalidOperationException>().Which.Message.Should().Contain("R9");
        var unchanged = _sut.GetById(step.Id)!;
        unchanged.Acceptance.Single().Covers.Should().Equal("R1");
    }

    [Fact]
    public void Исполнитель_НеМеняетCovers_ПостановщикМеняет()
    {
        var epic = EpicWithRequirements(("R1", "первое"), ("R2", "второе"));
        var step = StepOf(epic, new AcceptanceCriterion("c1", "критерий", ["R1"]));

        // Исполнитель: id и текст те же, но ссылки подменены (обе — существующие R) — отказ.
        var swap = () => _sut.Update(step.Id, new UpdateTaskRequest(
            Acceptance: [new AcceptanceCriterion("c1", "критерий", ["R1", "R2"])]),
            isAgentCall: true, callerIsExecutor: true);
        swap.Should().Throw<InvalidOperationException>().Which.Message.Should().Contain("acceptance");

        // Постановщик и человек — свободно, включая подмену ссылок.
        var byPoster = _sut.Update(step.Id, new UpdateTaskRequest(
            Acceptance: [new AcceptanceCriterion("c1", "критерий", ["R1", "R2"])]),
            isAgentCall: true, callerIsExecutor: false)!;
        byPoster.Acceptance.Single().Covers.Should().Equal("R1", "R2");
    }

    [Fact]
    public void АвтокритерииФинала_КопияRЭпикаИРучнойСписок()
    {
        var epic = EpicWithRequirements(("R1", "первое"), ("R2", "второе"));

        var final = FinalOf(epic, manual: [new("c9", "ручной критерий")]);

        // На каждый R — один критерий: тот же id, тот же текст, Covers=[свой id];
        // ручной список ДОПОЛНЯЕТ (id не конфликтуют, порядок: R первыми).
        final.Acceptance.Select(c => c.Id).Should().Equal("R1", "R2", "c9");
        final.Acceptance[0].Text.Should().Be("первое");
        Covers(final.Acceptance[0]).Should().Equal("R1");
        Covers(final.Acceptance[1]).Should().Equal("R2");
        final.Acceptance[2].Covers.Should().BeNull("ручной критерий трассировку не несёт");
    }

    // Единый источник R-копий (фича «История решений», шаг 1): EpicProjection — единственное
    // выражение «копия R» (Id, Text, Covers=[свой id]). AssembleFinal (автокритерии финала)
    // и синхронизация открытых финалов (SyncOpenFinalRequirements через Update эпика) дают
    // поэлементно тот же список; сверка снимка в FeatureProjector.FinalStaleRequirements
    // опирается на него — второй копии формулы нет. Мутация: EpicProjection возвращает
    // Covers=null → R-копия теряет маркер (IsEpicCopy) → этот тест краснеет.
    [Fact]
    public void EpicProjection_РавнаКопиямAssembleFinalИСинхронизацией()
    {
        var requirements = new List<AcceptanceCriterion> { new("R1", "первое"), new("R2", "второе") };

        // 1. Проекция сама: (Id, Text, Covers=[свой id]), маркер IsEpicCopy, порядок эпика.
        var projection = AcceptanceRules.EpicProjection(requirements);
        projection.Select(c => c.Id).Should().Equal("R1", "R2");
        foreach (var c in projection)
        {
            Covers(c).Should().Equal(c.Id);
            c.IsEpicCopy.Should().BeTrue("R-копия: Covers=[свой id]");
        }

        // 2. AssembleFinal: R-копии собранного списка поэлементно равны проекции
        //    (ручной критерий дополняет, R-набор — первые).
        var assembled = AcceptanceRules.AssembleFinal(requirements, manual: [new("c9", "ручной")]);
        var copies = assembled.Where(AcceptanceRules.IsEpicCopy).ToList();
        copies.Select(c => c.Id).Should().Equal("R1", "R2");
        foreach (var c in copies)
            Covers(c).Should().Equal(c.Id);
        AcceptanceRules.SameCriteria(copies, projection).Should().BeTrue("R-копии идентичны проекции");

        // 3. SyncOpenFinalRequirements (через Update эпика): копии открытого финала равны
        //    проекции НОВЫХ требований эпика (смена текста R1 + добавлен R3).
        var epic = EpicWithRequirements(("R1", "первое"), ("R2", "второе"));
        var final = FinalOf(epic, manual: [new("c9", "ручной")]);
        // На создании финала копии равны проекции.
        final.Acceptance.Where(AcceptanceRules.IsEpicCopy).Select(c => c.Id)
            .Should().Equal("R1", "R2");

        _sut.Update(epic.Id, new UpdateTaskRequest(Acceptance:
            [new("R1", "первое, но другой смысл"), new("R2", "второе"), new("R3", "третье")]));

        var afterEpic = _sut.GetById(epic.Id)!;
        var afterFinal = _sut.GetById(final.Id)!;
        var afterCopies = afterFinal.Acceptance.Where(AcceptanceRules.IsEpicCopy).ToList();
        // Синхронизация: R-набор следует за эпиком (порядок — порядок эпика).
        afterCopies.Select(c => c.Id).Should().Equal("R1", "R2", "R3");
        foreach (var c in afterCopies)
            Covers(c).Should().Equal(c.Id);
        AcceptanceRules.SameCriteria(afterCopies, AcceptanceRules.EpicProjection(afterEpic.Acceptance))
            .Should().BeTrue("копии после синхронизации = проекция актуальных требований эпика");
    }

    [Fact]
    public void АвтокритерииФинала_СозданиеЗакрытым_ГейтВидитR()
    {
        var epic = EpicWithRequirements(("R1", "первое"));

        // Финал, рождённый закрытым, обязан нести свидетельство по каждому R:
        // гейт до сборки автокритериев «не видит» их — сборка стоит ДО EnsureClosable.
        var act = () => FinalOf(epic, status: TaskItemStatus.Done);

        act.Should().Throw<InvalidOperationException>().Which.Message.Should().Contain("R1");
    }

    [Fact]
    public void ЭпикБезAcceptance_ФиналКакРаньше()
    {
        var epic = EpicWithRequirements(); // требований нет
        var final = FinalOf(epic, manual: [new("c1", "единственный")]);

        // Совместимость (§2.4): автокритериев нет, ручной список — как был.
        final.Acceptance.Select(c => c.Id).Should().Equal("c1");

        var closed = _sut.Update(final.Id, new UpdateTaskRequest(
            Status: TaskItemStatus.Done, Evidence: [Ev("c1")]))!;
        closed.Status.Should().Be(TaskItemStatus.Done);
    }

    [Fact]
    public void ПодменаСпискаФинала_НеУбираетRИСинхронизируетРучнуюЧасть()
    {
        var epic = EpicWithRequirements(("R1", "первое"), ("R2", "второе"));
        var final = FinalOf(epic, manual: [new("c9", "ручной")]);
        _sut.Update(final.Id, new UpdateTaskRequest(Evidence: [Ev("R1"), Ev("c9")]));

        // Постановщик присылает список без R-копий (клиенты шлют поле целиком):
        // R-набор защищён — он всегда свежекопия эпика, меняется только ручная часть.
        var updated = _sut.Update(final.Id, new UpdateTaskRequest(
            Acceptance: [new("c9", "ручной, другой смысл")]),
            isAgentCall: true, callerIsExecutor: false)!;

        updated.Acceptance.Select(c => c.Id).Should().Equal("R1", "R2", "c9");
        updated.Acceptance.Single(c => c.Id == "c9").Text.Should().Be("ручной, другой смысл");
        // Свидетельство по изменённому ручному критерию сброшено, по R1 (текст не менялся) — нет.
        updated.Evidence.Select(e => e.CriterionId).Should().Equal("R1");
    }

    [Fact]
    public void ИзменениеR_СинхронизируетОткрытыйФинал()
    {
        var epic = EpicWithRequirements(("R1", "первое"), ("R2", "второе"));
        var final = FinalOf(epic, manual: [new("c9", "ручной")]);
        _sut.Update(final.Id, new UpdateTaskRequest(Evidence: [Ev("R1"), Ev("R2"), Ev("c9")]));

        // Правка R: текст R1 изменён, добавлен R3 (postановщик, не исполнитель).
        _sut.Update(epic.Id, new UpdateTaskRequest(Acceptance:
            [new("R1", "первое, но другой смысл"), new("R2", "второе"), new("R3", "третье")]));

        var after = _sut.GetById(final.Id)!;
        // R1-копия следует за эпиком (новый текст, Covers=[R1]), R2 — без изменений,
        // R3 добавлен, ручной c9 сохранён.
        after.Acceptance.Select(c => c.Id).Should().Equal("R1", "R2", "R3", "c9");
        after.Acceptance[0].Text.Should().Be("первое, но другой смысл");
        Covers(after.Acceptance[0]).Should().Equal("R1");
        Covers(after.Acceptance[2]).Should().Equal("R3");
        // Свидетельство по R1 сброшено (смена текста), R2 и c9 — сохранены.
        after.Evidence.Select(e => e.CriterionId).Should().Equal("R2", "c9");

        // Сходимость: без свидетельств по R1/R3 финал не закрывается.
        var act = () => _sut.Update(final.Id, new UpdateTaskRequest(
            Status: TaskItemStatus.Done,
            Evidence: [new("R2", "h", "r")]));
        act.Should().Throw<InvalidOperationException>().Which.Message
            .Should().Contain("R1").And.Contain("R3");

        var done = _sut.Update(final.Id, new UpdateTaskRequest(
            Status: TaskItemStatus.Done,
            Evidence: [new("R1", "h", "r"), new("R3", "h", "r")]))!;
        done.Status.Should().Be(TaskItemStatus.Done);
    }

    [Fact]
    public void УдалениеR_УбираетКопиюИсвидетельствоИзФинала()
    {
        var epic = EpicWithRequirements(("R1", "первое"), ("R2", "второе"));
        var final = FinalOf(epic);
        _sut.Update(final.Id, new UpdateTaskRequest(Evidence: [Ev("R1"), Ev("R2")]));

        // R1 удалён из эпика: копия исчезает из финала, её свидетельство осиротевает.
        _sut.Update(epic.Id, new UpdateTaskRequest(Acceptance: [new("R2", "второе")]));

        var after = _sut.GetById(final.Id)!;
        after.Acceptance.Select(c => c.Id).Should().Equal("R2");
        after.Evidence.Select(e => e.CriterionId).Should().Equal("R2");
    }

    [Fact]
    public void УдалениеR_ЧищаетВисящиеCoversУШагаИОткрытогоФинала()
    {
        // Доработка 87442d59 (вердикт R-1): удаление R из эпика снимало только R-копии
        // финала, а ручные критерии шага и финала оставались с висящими Covers — следующий
        // Update acceptance такой задачи получал 400 «covers: неизвестное требование».
        var epic = EpicWithRequirements(("R1", "первое"), ("R2", "второе"));
        var step = StepOf(epic, new AcceptanceCriterion("c1", "ручной критерий шага", ["R1"]));
        var final = FinalOf(epic, manual: [new("c2", "ручной критерий финала", ["R1", "R2"])]);
        _sut.Update(final.Id, new UpdateTaskRequest(Evidence: [Ev("c2")]));
        var closed = FinalOf(epic, manual: [new("c3", "ручной закрытого", ["R1"])]);
        _sut.Update(closed.Id, new UpdateTaskRequest(Status: TaskItemStatus.Done,
            Evidence: [Ev("R1"), Ev("R2"), Ev("c3")]));
        var closedBefore = closed.Acceptance
            .Select(c => (c.Id, c.Text, string.Join(",", c.Covers ?? []))).ToList();

        _sut.Update(epic.Id, new UpdateTaskRequest(Acceptance: [new("R2", "второе")]));

        // Шаг: критерий на месте, единственная ссылка вела на удалённый R1 — снята.
        var afterStep = _sut.GetById(step.Id)!;
        afterStep.Acceptance.Single().Id.Should().Be("c1");
        afterStep.Acceptance.Single().Covers.Should().BeNull(
            "критерий остаётся, покрытие снято");
        // Открытый финал: ручная часть сохранена, висячая ссылка снята, живая — на месте;
        // свидетельство по ручному критерию (текст не менялся) не пострадало.
        var afterFinal = _sut.GetById(final.Id)!;
        afterFinal.Acceptance.Single(c => c.Id == "c2").Covers.Should().Equal("R2");
        afterFinal.Evidence.Select(e => e.CriterionId).Should().Equal("c2");
        // Закрытый финал не тронут: хранит историческую ссылку на R1 (см. ValidateCovers).
        var afterClosed = _sut.GetById(closed.Id)!;
        afterClosed.Acceptance.Select(c => (c.Id, c.Text, string.Join(",", c.Covers ?? [])))
            .Should().Equal(closedBefore);

        // Дефектный сценарий устранён: пересылка актуального списка (клиент читает из стора
        // и шлёт заново) шага и финала проходит без 400.
        static List<AcceptanceCriterion> Resend(TaskItem t) =>
            t.Acceptance.Select(c => new AcceptanceCriterion(c.Id, c.Text,
                c.Covers is null ? null : [.. c.Covers])).ToList();
        var resentStep = _sut.Update(step.Id,
            new UpdateTaskRequest(Acceptance: Resend(afterStep)))!;
        resentStep.Acceptance.Single().Covers.Should().BeNull();
        var resentFinal = _sut.Update(final.Id,
            new UpdateTaskRequest(Acceptance: Resend(afterFinal)))!;
        resentFinal.Acceptance.Select(c => c.Id).Should().Equal("R2", "c2");
    }

    [Fact]
    public void УдалениеR_ЧисткаНеОслабляетВалидатор_НоваяВисячаяСсылкаОтклоняется()
    {
        // Повторная проба ревьюера: чистка Covers при правке эпика — только для ХРАНИМОГО
        // списка. Новая ссылка на удалённое R во входящем Update по-прежнему отклоняется
        // (400, без записи), ссылка на существующий R не тронута.
        var epic = EpicWithRequirements(("R1", "первое"), ("R2", "второе"));
        var step = StepOf(epic, new AcceptanceCriterion("c1", "критерий", ["R1", "R2"]));

        _sut.Update(epic.Id, new UpdateTaskRequest(Acceptance: [new("R2", "второе")]));

        var act = () => _sut.Update(step.Id, new UpdateTaskRequest(
            Acceptance: [new("c1", "критерий", ["R9"])]));
        act.Should().Throw<InvalidOperationException>().Which.Message.Should().Contain("R9");
        _sut.GetById(step.Id)!.Acceptance.Single().Covers.Should().Equal("R2");

        var ok = _sut.Update(step.Id, new UpdateTaskRequest(
            Acceptance: [new("c1", "критерий", ["R2"])]))!;
        ok.Acceptance.Single().Covers.Should().Equal("R2");
    }

    [Fact]
    public void ЗакрытыйФиналНеМеняетсяСинхронизацией()
    {
        var epic = EpicWithRequirements(("R1", "первое"), ("R2", "второе"));
        var final = FinalOf(epic);
        _sut.Update(final.Id, new UpdateTaskRequest(
            Status: TaskItemStatus.Done, Evidence: [Ev("R1"), Ev("R2")]));
        var closedAcceptance = final.Acceptance.Select(c => (c.Id, c.Text)).ToList();

        _sut.Update(epic.Id, new UpdateTaskRequest(Acceptance:
            [new("R1", "первое, но другой смысл"), new("R2", "второе"), new("R3", "третье")]));

        // Новая итерация — новый финал: закрытый не трогается ни списком, ни свидетелями.
        var after = _sut.GetById(final.Id)!;
        after.Status.Should().Be(TaskItemStatus.Done);
        after.Acceptance.Select(c => (c.Id, c.Text)).Should().Equal(closedAcceptance);
        after.Evidence.Select(e => e.CriterionId).Should().Equal("R1", "R2");
    }

    [Fact]
    public void ПереоткрытыйФинал_ПослеПравкиREпика_НеЗакрываетсяСтарымСвидетельством()
    {
        // Доработка (ревью c7fe451e): закрытый финал с R1 пропускался синхронизацией при
        // добавлении R2 в эпик; после переоткрытия он закрывался снова со СТАРЫМ свидетельством
        // и без R2. Гейт закрывающего вызова обязан видеть актуальную проекцию требований
        // эпика (свежие копии + ручная часть), а не замороженный снимок переоткрытой карты.
        var epic = EpicWithRequirements(("R1", "первое"), ("R2", "второе"));
        var final = FinalOf(epic, manual: [new("c9", "ручной")]);
        var closed = _sut.Update(final.Id, new UpdateTaskRequest(
            Status: TaskItemStatus.Done, Evidence: [Ev("R1"), Ev("R2"), Ev("c9")]))!;
        closed.Status.Should().Be(TaskItemStatus.Done);

        // Правка эпика: текст R1 изменён (тот же id), добавлен R3. Закрытый финал синхронизацией
        // не трогается — исторический снимок до переоткрытия остаётся неизменным.
        _sut.Update(epic.Id, new UpdateTaskRequest(Acceptance:
            [new("R1", "первое, но другой смысл"), new("R2", "второе"), new("R3", "третье")]));
        var frozen = _sut.GetById(final.Id)!;
        frozen.Acceptance.Select(c => c.Id).Should().Equal("R1", "R2", "c9");
        frozen.Evidence.Select(e => e.CriterionId).Should().Equal("R1", "R2", "c9");

        // Переоткрытие: карточка пересобрана актуальной проекцией (блокер Б-1 финального
        // ревью e6191f98 — снимок несёт и добавленный R3), устаревшее свидетельство сброшено
        // (fail-closed — та же семантика, что у синхронизации открытых финалов: смена текста
        // при прежнем id).
        _sut.Update(final.Id, new UpdateTaskRequest(Status: TaskItemStatus.InProgress));
        var reopened = _sut.GetById(final.Id)!;
        reopened.Status.Should().Be(TaskItemStatus.InProgress);
        reopened.Acceptance.Select(c => c.Id).Should().Equal("R1", "R2", "R3", "c9");
        reopened.Evidence.Select(e => e.CriterionId).Should().Equal("R2", "c9");

        // Второй вызов закрытия без свидетельств по R1 (текст изменён) и R3 (новый) — отказ.
        var act = () => _sut.Update(final.Id, new UpdateTaskRequest(Status: TaskItemStatus.Done));
        act.Should().Throw<InvalidOperationException>().Which.Message
            .Should().Contain("R1").And.Contain("R3");
        _sut.GetById(final.Id)!.Status.Should().NotBe(TaskItemStatus.Done, "при отказе состояние не меняется");

        // Закрытие со свидетельствами по обоим — проходит; снимок закрытия обновлён до
        // актуальных требований, ручной критерий и его свидетельство сохранены.
        var done = _sut.Update(final.Id, new UpdateTaskRequest(
            Status: TaskItemStatus.Done, Evidence: [Ev("R1"), Ev("R3")]))!;
        done.Status.Should().Be(TaskItemStatus.Done);
        done.Acceptance.Select(c => c.Id).Should().Equal("R1", "R2", "R3", "c9");
        done.Acceptance[0].Text.Should().Be("первое, но другой смысл");
        done.Evidence.Select(e => e.CriterionId).Should().Contain("c9");
    }

    [Fact]
    public void ПереоткрытиеФинала_КарточкаНесетТекущийТекстИзменённогоR_ИДобавленныйR()
    {
        // Блокер Б-1 (финальное ревью e6191f98; пробы 2 и 10): перепринятие обязано идти от
        // ТЕКУЩИХ требований. До фикса переоткрытый финал держал старый снимок: карточка
        // показывала прежний текст R1 и не содержала добавленный R3, а постановка
        // перепринятия называла R из снимка (TaskExecutionService читает IsEpicCopy-копии
        // Acceptance карточки) — приёмка изменённого текста проходила бы впустую. После
        // пересборки при переоткрытии карточка и постановка несут актуальные R и тексты,
        // сброшенные свидетельства показывают, что именно перепринимать.
        var epic = EpicWithRequirements(("R1", "первое"), ("R2", "второе"));
        var final = FinalOf(epic, manual: [new("c9", "ручной")]);
        _sut.Update(final.Id, new UpdateTaskRequest(
            Status: TaskItemStatus.Done, Evidence: [Ev("R1"), Ev("R2"), Ev("c9")]));

        // Правка эпика: текст R1 изменён (тот же id), добавлен R3.
        _sut.Update(epic.Id, new UpdateTaskRequest(Acceptance:
            [new("R1", "первое, но другой смысл"), new("R2", "второе"), new("R3", "третье")]));

        // Переоткрытие: карточка пересобрана — текущий текст изменённого R, добавленный R,
        // ручной критерий на месте; R-копии (то, что называет постановка) — все актуальные.
        _sut.Update(final.Id, new UpdateTaskRequest(Status: TaskItemStatus.InProgress));
        var reopened = _sut.GetById(final.Id)!;
        reopened.Status.Should().Be(TaskItemStatus.InProgress);
        reopened.Acceptance.Select(c => (c.Id, c.Text)).Should().Equal(
            ("R1", "первое, но другой смысл"), ("R2", "второе"), ("R3", "третье"), ("c9", "ручной"));
        reopened.Acceptance.Where(c => c.IsEpicCopy).Select(c => c.Id).Should().Equal("R1", "R2", "R3");
        reopened.Evidence.Select(e => e.CriterionId).Should().Equal("R2", "c9");

        // Перепринимающий видит текущую формулировку: свидетельства по R1, R3 закрывают,
        // снимок закрытия несёт те же актуальные требования.
        var done = _sut.Update(final.Id, new UpdateTaskRequest(
            Status: TaskItemStatus.Done, Evidence: [Ev("R1"), Ev("R3")]))!;
        done.Status.Should().Be(TaskItemStatus.Done);
        done.Acceptance.Select(c => (c.Id, c.Text)).Should().Equal(
            ("R1", "первое, но другой смысл"), ("R2", "второе"), ("R3", "третье"), ("c9", "ручной"));
    }

    [Fact]
    public void КарточкаСтавшаяФиналомЧерезUpdate_НеЗакрываетсяБезТребованийЭпика()
    {
        // Ревью c7fe451e: обычная карточка, которой меняют Role и FeatureId через Update,
        // становилась финалом с пустым списком и закрывалась без R1. Гейт строит проекцию
        // по ЭФФЕКТИВНОЙ привязке (req ?? task), а не по хранимой роли до запроса.
        var epic = EpicWithRequirements(("R1", "первое"), ("R2", "второе"));
        var card = StepOf(epic, new AcceptanceCriterion("c1", "критерий шага", ["R1"]));

        var act = () => _sut.Update(card.Id,
            new UpdateTaskRequest(Role: "final", Status: TaskItemStatus.Done));
        act.Should().Throw<InvalidOperationException>().Which.Message
            .Should().Contain("R1").And.Contain("R2");
        _sut.GetById(card.Id)!.Status.Should().NotBe(TaskItemStatus.Done);

        // Роль «final» повторяется: первый вызов отклонён гейтом ДО мутаций, привязка не
        // сохранена — повторная запись в финал несёт и смену роли, и свидетельства.
        var done = _sut.Update(card.Id, new UpdateTaskRequest(
            Role: "final", Status: TaskItemStatus.Done,
            Evidence: [Ev("R1"), Ev("R2"), Ev("c1")]))!;
        done.Status.Should().Be(TaskItemStatus.Done);
        done.Role.Should().Be("final");
        // Снимок закрытия — актуальная проекция: требования эпика + прежний ручной критерий.
        done.Acceptance.Select(c => c.Id).Should().Equal("R1", "R2", "c1");
    }

    [Fact]
    public void EpicEditVsFinalClose_ОбаПорядкаНеДаютЗакрытьПоСтаромуR()
    {
        // Порядок A: сначала правка R, потом закрытие — свидетельство по изменённому R сброшено,
        // новый R без свидетельства: закрыть по старому R нельзя.
        var epic = EpicWithRequirements(("R1", "первое"), ("R2", "второе"));
        var final = FinalOf(epic);
        _sut.Update(final.Id, new UpdateTaskRequest(Evidence: [Ev("R1"), Ev("R2")]));
        _sut.Update(epic.Id, new UpdateTaskRequest(Acceptance:
            [new("R1", "первое, но другой смысл"), new("R2", "второе"), new("R3", "третье")]));

        var act = () => _sut.Update(final.Id, new UpdateTaskRequest(Status: TaskItemStatus.Done));
        act.Should().Throw<InvalidOperationException>();
        _sut.GetById(final.Id)!.Status.Should().NotBe(TaskItemStatus.Done);

        // Порядок B: сначала закрытие (по прежнему R — легитимно), потом правка эпика:
        // закрытый финал не меняется.
        var epic2 = EpicWithRequirements(("R1", "первое"), ("R2", "второе"));
        var final2 = FinalOf(epic2);
        _sut.Update(final2.Id, new UpdateTaskRequest(Evidence: [Ev("R1"), Ev("R2")]));
        var closed = _sut.Update(final2.Id, new UpdateTaskRequest(Status: TaskItemStatus.Done))!;
        closed.Status.Should().Be(TaskItemStatus.Done);

        _sut.Update(epic2.Id, new UpdateTaskRequest(Acceptance:
            [new("R1", "первое, но другой смысл"), new("R2", "второе"), new("R3", "третье")]));

        var after = _sut.GetById(final2.Id)!;
        after.Status.Should().Be(TaskItemStatus.Done);
        after.Acceptance.Select(c => c.Id).Should().Equal("R1", "R2");
        after.Acceptance[0].Text.Should().Be("первое");
        after.Evidence.Select(e => e.CriterionId).Should().Equal("R1", "R2");
    }

    [Fact]
    public void ОтказПравкиRЭпика_НеПубликуетЧастичнуюСинхронизацию()
    {
        var epic = EpicWithRequirements(("R1", "первое"), ("R2", "второе"));
        var final = FinalOf(epic);

        // Правка эпика с невалидным критерием (пустой текст) отклоняется — финал не тронут.
        var act = () => _sut.Update(epic.Id, new UpdateTaskRequest(Acceptance:
            [new("R1", "первое"), new("R3", "  ")]));

        act.Should().Throw<InvalidOperationException>();
        var unchanged = _sut.GetById(final.Id)!;
        unchanged.Acceptance.Select(c => c.Id).Should().Equal("R1", "R2");
        _sut.GetById(epic.Id)!.Acceptance.Select(c => c.Id).Should().Equal("R1", "R2");
    }

    [Fact]
    public void СозданиеФиналаПослеПравкиR_БерётСвежиеR()
    {
        var epic = EpicWithRequirements(("R1", "первое"));
        _sut.Update(epic.Id, new UpdateTaskRequest(Acceptance:
            [new("R1", "первое"), new("R2", "второе")]));

        var final = FinalOf(epic);

        final.Acceptance.Select(c => c.Id).Should().Equal("R1", "R2");
    }

    [Fact]
    public void PlannedStep_Acceptance_СохраняетсяПриNormalize()
    {
        var epic = EpicWithRequirements(("R1", "первое"));
        var plan = _sut.Create(null, "u", new CreateTaskRequest("план", Role: "plan",
            PlanSteps: [new PlannedStep { StepRef = "B1", Title = "шаг", Acceptance = ["R1"] }]));

        // NormalizePlanSteps не теряет трассировку шага (схема и сверка ссылок — шаг 2B).
        _sut.GetById(plan.Id)!.PlanSteps!.Single().Acceptance.Should().Equal("R1");

        // Перезапись списка через Update — поле сохраняется (копия, не альяс с вызывающим).
        var incoming = new List<PlannedStep> { new() { StepRef = "B1", Title = "шаг", Acceptance = ["R1"] } };
        var updated = _sut.Update(plan.Id, new UpdateTaskRequest(PlanSteps: incoming))!;
        updated.PlanSteps!.Single().Acceptance.Should().Equal("R1");
        // Мутация входного списка после Update: нормализация сохранила копию — стор не задет.
        incoming[0].Acceptance = ["R9"];
        updated.PlanSteps!.Single().Acceptance.Should().Equal("R1");

        // Шаг без трассировки: поле отсутствует (null) — старый формат.
        var noTrace = _sut.Create(null, "u", new CreateTaskRequest("план2", Role: "plan",
            PlanSteps: [new PlannedStep { StepRef = "B1", Title = "шаг" }]));
        noTrace.PlanSteps!.Single().Acceptance.Should().BeNull();
    }

    [Fact]
    public void NullableПоля_CoversIOldJson_ФорматСтарыхДанныхНеИзменился()
    {
        var opts = new System.Text.Json.JsonSerializerOptions(System.Text.Json.JsonSerializerDefaults.Web);

        // Критерий без ссылок сериализуется БЕЗ поля covers — старый формат записей.
        var plain = System.Text.Json.JsonSerializer.Serialize(new AcceptanceCriterion("c1", "x"), opts);
        plain.Should().NotContain("covers");

        // Критерий со ссылками — поле присутствует.
        var traced = System.Text.Json.JsonSerializer.Serialize(
            new AcceptanceCriterion("c1", "x", ["R1"]), opts);
        traced.Should().Contain("\"covers\":[\"R1\"]");

        // Старый JSON (поля нет) читается: Covers = null; новый — round-trip.
        var old = System.Text.Json.JsonSerializer.Deserialize<AcceptanceCriterion>("""{"id":"R1","text":"т"}""", opts)!;
        old.Covers.Should().BeNull();
        var fresh = System.Text.Json.JsonSerializer.Deserialize<AcceptanceCriterion>(traced, opts)!;
        fresh.Covers.Should().Equal("R1");

        // Старый план (у шага нет acceptance) читается и пишется без поля.
        var oldPlan = System.Text.Json.JsonSerializer.Deserialize<PlannedStep>("""{"stepRef":"B1","title":"шаг"}""", opts)!;
        oldPlan.Acceptance.Should().BeNull();
        System.Text.Json.JsonSerializer.Serialize(oldPlan, opts).Should().NotContain("acceptance");
    }

    // Автозащита формата (хвост R-2A дельта 2, 96c6a7b5): IsEpicCopy — производный признак
    // ([JsonIgnore], TaskItem.cs), в tasks.json/REST не появляется. Проба — критерий в форме
    // шага штаба (TeamWaveService: Covers=[свой id], хвост 588d601f): признак истинный,
    // в JSON его нет. Мутация — снять [JsonIgnore] → тест красный.
    [Fact]
    public void КритерийСвойIdВCovers_НеСериализуетIsEpicCopy()
    {
        var opts = new System.Text.Json.JsonSerializerOptions(System.Text.Json.JsonSerializerDefaults.Web);

        // Критерий шага штаба: id = id требования, Covers=[свой id] — признак ставится.
        var stepCriterion = new AcceptanceCriterion("R1", "требование", ["R1"]);
        stepCriterion.IsEpicCopy.Should().BeTrue("Covers содержит свой Id — критерий помечен");

        var json = System.Text.Json.JsonSerializer.Serialize(stepCriterion, opts);
        json.Should().NotContain("isEpicCopy",
            "признак производный: в хранении и REST не появляется (TaskItem.AcceptanceCriterion)");
    }

    [Fact]
    public async Task Гонка_ПравкаRЭпикомИЗакрытиеФинала_ЗакрытиеВидитСинхронизацию()
    {
        var epic = EpicWithRequirements(("R1", "первое"), ("R2", "второе"));
        var final = FinalOf(epic);
        _sut.Update(final.Id, new UpdateTaskRequest(Evidence: [Ev("R1"), Ev("R2")]));

        // Детерминированная гонка (образец — RecordStaffPlan_ДвеПараллельных): правка эпика
        // входит в замок и висит на шве ДО мутации; закрытие финала с замком ждёт ТОГО ЖЕ
        // замка, а после освобождения перечитывает синхронизированный список — закрыть
        // по устаревшим R невозможно. Мутация «убрать замок у закрытия» красит тест:
        // закрытие проходит по старому состоянию, пока правка висит на шве.
        //
        // Блокировка швы — на потоке пула (Task.Run), тест ждёт асинхронно (WaitAsync):
        // xUnit1031 глушится осознанно — блокирующий GetResult внутри швы, не в теле теста.
#pragma warning disable xUnit1031
        var entered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        _sut.FeatureEditInterleaveHook = () =>
        {
            entered.TrySetResult();
            release.Task.GetAwaiter().GetResult();
        };
        try
        {
            var edit = Task.Run(() => _sut.Update(epic.Id, new UpdateTaskRequest(Acceptance:
                [new("R1", "первое, но другой смысл"), new("R2", "второе"), new("R3", "третье")])));
            await entered.Task.WaitAsync(TimeSpan.FromSeconds(30));
            var close = Task.Run(() =>
            {
                try { _sut.Update(final.Id, new UpdateTaskRequest(Status: TaskItemStatus.Done)); return (Exception?)null; }
                catch (Exception ex) { return ex; }
            });
            release.TrySetResult();
            await edit;
            var closeEx = await close;

            closeEx.Should().NotBeNull("закрытие по устаревшим R после изменения R отклоняется");
            closeEx!.Message.Should().Contain("R1").And.Contain("R3");
            var after = _sut.GetById(final.Id)!;
            after.Status.Should().NotBe(TaskItemStatus.Done);
            after.Acceptance.Select(c => c.Id).Should().Equal("R1", "R2", "R3");
            after.Evidence.Select(e => e.CriterionId).Should().Equal("R2");

            // Сравнение после повторной загрузки: стор сброшен на диск и прочитан
            // ВТОРЫМ экземпляром TaskManager — covers и свидетельства доехали без потерь.
            _sut.Flush();
            using var reloaded = new TaskManager(new ConfigurationBuilder()
                .AddInMemoryCollection(new Dictionary<string, string?>
                {
                    ["DataPath"] = Path.Combine(_dir, "projects.json"),
                })
                .Build());
            var reloadedFinal = reloaded.GetById(final.Id)!;
            reloadedFinal.Acceptance.Select(c => (c.Id, c.Text, string.Join(",", c.Covers ?? [])))
                .Should().Equal(after.Acceptance.Select(c => (c.Id, c.Text, string.Join(",", c.Covers ?? []))));
            reloadedFinal.Evidence.Select(e => e.CriterionId).Should().Equal("R2");
        }
        finally
        {
            _sut.FeatureEditInterleaveHook = null;
        }
#pragma warning restore xUnit1031
    }

    [Fact]
    public async Task Гонка_ПравкаAcceptanceШагаИУдалениеREпика_ОбаПорядкаПодЗамкомЭпика()
    {
        // Доработка R-1 (вердикт 8e2e33fd): правка acceptance задач фичи шла без замка эпика —
        // гонка с правкой R: второй проход чистки SyncOpenFinalRequirements затирается
        // входящим списком, проверенным по СТАРОМУ набору R (снова висит Covers=[удалённый R],
        // следующий Update → 400), либо правка задачи теряется. С замком в UpdateInternal
        // оба порядка сериализуются: шаг видит актуальный набор R, чистка не пересекается
        // с правками задач.
        static List<AcceptanceCriterion> Resend(TaskItem t) =>
            t.Acceptance.Select(c => new AcceptanceCriterion(c.Id, c.Text,
                c.Covers is null ? null : [.. c.Covers])).ToList();

        // Порядок A (параллельный): правка эпика входит в замок и висит на шве ДО мутации;
        // правка acceptance шага обязана ждать ТОТ ЖЕ замок — иначе она применила бы список,
        // проверенный по старому набору R, и затёрла бы очистку. Мутация «убрать замок у
        // не-финала» красит тест: правка шага завершается, пока шва ещё держат.
        //
        // Блокировка швы — на потоке пула (Task.Run), тест ждёт асинхронно (WaitAsync):
        // xUnit1031 глушится осознанно — блокирующий GetResult внутри швы, не в теле теста.
#pragma warning disable xUnit1031
        var entered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        _sut.FeatureEditInterleaveHook = () =>
        {
            entered.TrySetResult();
            release.Task.GetAwaiter().GetResult();
        };
        try
        {
            var epic = EpicWithRequirements(("R1", "первое"), ("R2", "второе"));
            var step = StepOf(epic, new AcceptanceCriterion("c1", "ручной критерий", ["R1"]));

            var edit = Task.Run(() => _sut.Update(epic.Id, new UpdateTaskRequest(
                Acceptance: [new("R2", "второе")])));
            await entered.Task.WaitAsync(TimeSpan.FromSeconds(30));
            var editStep = Task.Run(() => _sut.Update(step.Id, new UpdateTaskRequest(
                Acceptance: [new AcceptanceCriterion("c1", "новый текст критерия", ["R2"])])));
            // Под замком эпика правка шага ждёт, пока правка эпика висит на шве.
            var finished = await Task.WhenAny(editStep, Task.Delay(TimeSpan.FromMilliseconds(300)));
            finished.Should().NotBeSameAs(editStep,
                "правка acceptance задачи фичи сериализуется замком эпика");

            release.TrySetResult();
            await edit;
            var edited = (await editStep)!;

            // Конечное состояние: правка применена (очисткой не затёрта), ссылка ведёт на
            // живое R — висящих Covers нет; пересылка сохранённого списка проходит без 400.
            edited.Acceptance.Single().Text.Should().Be("новый текст критерия");
            edited.Acceptance.Single().Covers.Should().Equal("R2");
            var resend = _sut.Update(step.Id, new UpdateTaskRequest(Acceptance: Resend(edited)))!;
            resend.Acceptance.Single().Covers.Should().Equal("R2");

            // Порядок B (правка шага раньше правки R): правка сохранена со ссылкой на живой R,
            // затем R1 удалён — очистка снимает ссылку с НОВОГО списка, текст правки цел.
            var epic2 = EpicWithRequirements(("R1", "первое"), ("R2", "второе"));
            var step2 = StepOf(epic2, new AcceptanceCriterion("c1", "ручной критерий", ["R1"]));
            var edited2 = _sut.Update(step2.Id, new UpdateTaskRequest(
                Acceptance: [new AcceptanceCriterion("c1", "новый текст критерия", ["R1"])]))!;
            edited2.Acceptance.Single().Covers.Should().Equal("R1");

            _sut.Update(epic2.Id, new UpdateTaskRequest(Acceptance: [new("R2", "второе")]));

            var afterB = _sut.GetById(step2.Id)!;
            afterB.Acceptance.Single().Text.Should().Be("новый текст критерия", "чистка не съедает правку задачи");
            afterB.Acceptance.Single().Covers.Should().BeNull("ссылка на удалённый R1 снята");
            var resendB = _sut.Update(step2.Id, new UpdateTaskRequest(Acceptance: Resend(afterB)))!;
            resendB.Acceptance.Single().Covers.Should().BeNull();
        }
        finally
        {
            _sut.FeatureEditInterleaveHook = null;
        }
#pragma warning restore xUnit1031
    }

    [Fact]
    public async Task Гонка_ПравкаШагаБезAcceptanceИУдалениеREпика_ЧисткаCoversНеОткатывается()
    {
        // Доработка 3 (вердикт af74085c, major): UpdateCore безусловно писала
        // task.Acceptance = effAcceptance, и при req.Acceptance == null это тот же список,
        // прочитанный до мутации. Правка задачи фичи БЕЗ acceptance (закрытие шага
        // Status=Done — самый частый ход) шла ВНЕ замка эпика: запись обратно ПОСЛЕ чистки
        // R эпика откатывала снятие висящих Covers (снова Covers=[удалённый R1], следующий
        // Update acceptance → 400). Фикс: поле не пишется обратно при req.Acceptance == null.
        // Проба (образец — Гонка_ПравкаRЭпикомИЗакрытиеФинала): правка шага ставится на
        // паузу в окне «прочитал список → записала обратно»
        // (AcceptanceWriteBackInterleaveHook); в это окно правка эпика (удаление R) под
        // замком применяет чистку Covers; затем правку шага отпускают. Мутация «вернуть
        // безусловную запись Acceptance» → красный: старый список возвращается в стор.
        static List<AcceptanceCriterion> Resend(TaskItem t) =>
            t.Acceptance.Select(c => new AcceptanceCriterion(c.Id, c.Text,
                c.Covers is null ? null : [.. c.Covers])).ToList();

        var epic = EpicWithRequirements(("R1", "первое"), ("R2", "второе"));
        var step = StepOf(epic, new AcceptanceCriterion("c1", "ручной критерий", ["R1"]));
        _sut.Update(step.Id, new UpdateTaskRequest(Evidence: [Ev("c1")]));
        var old = _sut.GetById(step.Id)!.Acceptance;
        old.Single().Covers.Should().Equal("R1");

        // Блокировка шов — на потоке пула (Task.Run), тест ждёт асинхронно (WaitAsync):
        // xUnit1031 глушится осознанно — блокирующий GetResult внутри шов, не в теле теста.
#pragma warning disable xUnit1031
        var editEntered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var editRelease = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var writeEntered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var writeRelease = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        _sut.FeatureEditInterleaveHook = () =>
        {
            editEntered.TrySetResult();
            editRelease.Task.GetAwaiter().GetResult();
        };
        // Шов write-back срабатывает только на правках БЕЗ acceptance: первый такой вызов
        // (закрытие шага) ставим на паузу, остальные (порядок B ниже) пропускаем.
        var writeBackCalls = 0;
        _sut.AcceptanceWriteBackInterleaveHook = () =>
        {
            if (Interlocked.Increment(ref writeBackCalls) == 1)
            {
                writeEntered.TrySetResult();
                writeRelease.Task.GetAwaiter().GetResult();
            }
        };
        try
        {
            // Порядок A (сама гонка): правка эпика висит на шве ДО мутации, под замком;
            // закрытие шага без acceptance идёт ВНЕ замка, читает список (Covers=[R1])
            // и встаёт на паузу перед записью обратно. В это окно правка эпика
            // применяется: чистка снимает ссылку на R1 (поле получает НОВЫЙ список).
            var edit = Task.Run(() => _sut.Update(epic.Id, new UpdateTaskRequest(
                Acceptance: [new("R2", "второе")])));
            await editEntered.Task.WaitAsync(TimeSpan.FromSeconds(30));
            var close = Task.Run(() => _sut.Update(step.Id,
                new UpdateTaskRequest(Status: TaskItemStatus.Done)));
            await writeEntered.Task.WaitAsync(TimeSpan.FromSeconds(30));

            editRelease.TrySetResult();
            await edit;
            // Чистка под замком применена: у шага нет висячих Covers — ещё до записи
            // обратно (правка шага всё ещё на паузе).
            var cleaned = _sut.GetById(step.Id)!;
            cleaned.Acceptance.Single().Covers.Should().BeNull("чистка под замком сняла ссылку на R1");

            // Правку шага отпускаем: с фиксом Acceptance не записывается — остаётся
            // очищенный список; статус закрытия применён. Без фикса (мутация «вернуть
            // безусловную запись») сюда возвращается СТАРЫЙ список с Covers=[R1] —
            // NotBeSameAs и Covers краснеют, пересылка сохранённого списка даёт 400.
            writeRelease.TrySetResult();
            var closed = await close;

            closed!.Status.Should().Be(TaskItemStatus.Done, "статус закрытия шага применён");
            var after = _sut.GetById(step.Id)!;
            after.Acceptance.Should().NotBeSameAs(old,
                "Acceptance не перезаписан списком, прочитанным до мутации эпика");
            after.Acceptance.Single().Covers.Should().BeNull("чистка не откатана записью обратно");
            var resend = _sut.Update(step.Id, new UpdateTaskRequest(Acceptance: Resend(after)))!;
            resend.Acceptance.Single().Covers.Should().BeNull("пересылка сохранённого списка проходит");

            // Порядок B (последовательный): правка эпика полностью применена, затем
            // закрытие шага без acceptance — чистка не откатывается, статус применён,
            // пересылка сохранённого списка проходит.
            var epic2 = EpicWithRequirements(("R1", "первое"), ("R2", "второе"));
            var step2 = StepOf(epic2, new AcceptanceCriterion("c1", "ручной критерий", ["R1"]));
            _sut.Update(step2.Id, new UpdateTaskRequest(Evidence: [Ev("c1")]));
            _sut.Update(epic2.Id, new UpdateTaskRequest(Acceptance: [new("R2", "второе")]));
            var closed2 = _sut.Update(step2.Id, new UpdateTaskRequest(Status: TaskItemStatus.Done))!;
            closed2.Status.Should().Be(TaskItemStatus.Done);
            var after2 = _sut.GetById(step2.Id)!;
            after2.Acceptance.Single().Covers.Should().BeNull("чистка после удаления R1 в силе");
            var resend2 = _sut.Update(step2.Id, new UpdateTaskRequest(Acceptance: Resend(after2)))!;
            resend2.Acceptance.Single().Covers.Should().BeNull();
        }
        finally
        {
            _sut.FeatureEditInterleaveHook = null;
            _sut.AcceptanceWriteBackInterleaveHook = null;
        }
#pragma warning restore xUnit1031
    }

    [Fact]
    public async Task Гонка_ЗаписьEvidenceФиналаИЧисткаRЭпика_ЗаписьПодЗамкомНеОткатываетЧистку()
    {
        // Доработка (ревью c7fe451e): UpdateCore безусловно пишет task.Evidence = effEvidence,
        // а запись свидетельств финала БЕЗ acceptance и статуса в решение о замке не входила —
        // прочитанный до чистки устаревший список затирал бы параллельную синхронизацию
        // (свидетельства по удалённым R возвращались бы в стор). Запись Evidence финала
        // сериализуется тем же замком эпика: тело под замком перечитывает состояние.
        // Проба (образец — Гонка_ПравкаRЭпикомИЗакрытиеФинала): запись свидетельств финала
        // ставится на паузу в окне «прочитал состояние → записала в стор»
        // (AcceptanceWriteBackInterleaveHook); в это окно правка эпика (удаление R1) обязана
        // ждать тот же замок. Мутация «убрать Evidence из решения о замке» красит тест:
        // правка завершается, пока запись висит на паузе (первое утверждение), а затем
        // устаревшая запись откатывает чистку (второе утверждение).
        var epic = EpicWithRequirements(("R1", "первое"), ("R2", "второе"));
        var final = FinalOf(epic, manual: [new("c9", "ручной")]);
        _sut.Update(final.Id, new UpdateTaskRequest(Evidence: [Ev("R1"), Ev("R2"), Ev("c9")]));

        // Блокировка швы — на потоке пула (Task.Run), тест ждёт асинхронно (WaitAsync):
        // xUnit1031 глушится осознанно — блокирующий GetResult внутри швы, не в теле теста.
#pragma warning disable xUnit1031
        var writeEntered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var writeRelease = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        _sut.AcceptanceWriteBackInterleaveHook = () =>
        {
            writeEntered.TrySetResult();
            writeRelease.Task.GetAwaiter().GetResult();
        };
        try
        {
            // Запись свидетельств финала (без Acceptance/Status) — встаёт на паузу перед
            // записью task.Evidence, удерживая замок эпика (с фиксом).
            var writeEv = Task.Run(() => _sut.Update(final.Id,
                new UpdateTaskRequest(Evidence: [new("c9", "повтор", "новое")])));
            await writeEntered.Task.WaitAsync(TimeSpan.FromSeconds(30));

            // Правка эпика (удаление R1): с фиксом ждёт замок, который держит запись;
            // без фикса применяется немедленно — и устаревшая запись затем откатывает чистку.
            var edit = Task.Run(() => _sut.Update(epic.Id,
                new UpdateTaskRequest(Acceptance: [new("R2", "второе")])));
            var editFinished = await Task.WhenAny(edit, Task.Delay(TimeSpan.FromMilliseconds(300)));
            editFinished.Should().NotBeSameAs(edit,
                "запись свидетельств финала сериализуется замком эпика");

            // Запись отпускаем (дописывает стор и освобождает замок), затем правка эпика:
            // синхронизация накатывает чистку поверх — устаревшие свидетельства не выживают.
            writeRelease.TrySetResult();
            await writeEv;
            await edit;

            var after = _sut.GetById(final.Id)!;
            // R1-копия убрана синхронизацией, ручной c9 сохранён; свидетельство по R1 —
            // осиротело и отброшено, правка записи (c9: «повтор») уцелела.
            after.Acceptance.Select(c => c.Id).Should().Equal("R2", "c9");
            after.Evidence.Select(e => e.CriterionId).Should().Equal("R2", "c9");
            after.Evidence.Single(e => e.CriterionId == "c9").How.Should().Be("повтор",
                "правка записи не затёрта синхронизацией, чистка — записью");
        }
        finally
        {
            _sut.AcceptanceWriteBackInterleaveHook = null;
        }
#pragma warning restore xUnit1031
    }

    [Fact]
    public void ЗакрытыйФинал_ЛюбаяПравкаПослеПравкиREпика_СвидетельстваНеРоняются()
    {
        // Доработка 5 (дельта-ревью 64806b2c, major 1; проба ревьюера
        // «Проба_ЗакрытыйФинал_ЛюбаяПравкаПослеПравкиREпика_РоняетСвидетельства»):
        // UpdateCore считала effEvidence по СВЕЖЕЙ проекции эпика (DropStaleEvidence
        // по изменившемуся тексту R + фильтр осиротевших) и писала task.Evidence
        // безусловно — при ЛЮБОМ апдейте финала. После уточнения текста R в эпике
        // переименование/метка закрытой карточки стирала свидетельство по R1, пока
        // снимок Acceptance не перезаписан: критерий в снимке есть, свидетельства нет —
        // аудит закрытой карточки испорчен. Фикс: закрытая карточка (Done, не
        // переоткрыта) хранит историческую пару «снимок + свидетельства»; проекция
        // применяется к свидетельствам только при закрытии/переоткрытии.
        var epic = EpicWithRequirements(("R1", "первое"), ("R2", "второе"));
        var final = FinalOf(epic, manual: [new("c9", "ручной")]);
        _sut.Update(final.Id, new UpdateTaskRequest(
            Status: TaskItemStatus.Done, Evidence: [Ev("R1"), Ev("R2"), Ev("c9")]));
        var closedEvidence = _sut.GetById(final.Id)!.Evidence.Select(e => e.CriterionId).ToList();

        // Правка эпика: текст R1 изменён (тот же id), добавлен R3. Закрытый финал
        // синхронизацией не тронут — исторический снимок остаётся прежним.
        _sut.Update(epic.Id, new UpdateTaskRequest(Acceptance:
            [new("R1", "первое, но другой смысл"), new("R2", "второе"), new("R3", "третье")]));

        // ЛЮБАЯ правка закрытой карточки — переименование, метка, описание — свидетельств
        // не стирает. Мутация «вернуть безусловную запись task.Evidence = effEvidence»
        // красит тест: свежая проекция видит «текст R1 изменился» → свидетельство стирается.
        _sut.Update(final.Id, new UpdateTaskRequest(Title: "Финальная проверка — переименована"));
        _sut.Update(final.Id, new UpdateTaskRequest(Labels: ["архив"]));
        _sut.Update(final.Id, new UpdateTaskRequest(Description: "уточнение к закрытию"));

        var after = _sut.GetById(final.Id)!;
        after.Status.Should().Be(TaskItemStatus.Done);
        after.Title.Should().Be("Финальная проверка — переименована");
        // Историческая пара сохранена ЦЕЛИКОМ: снимок закрытия (старый текст R1, R-копии
        // эпика и ручной критерий) не перезаписан свежей проекцией — R3 в него не попал.
        after.Acceptance.Select(c => (c.Id, c.Text)).Should().Equal(
            ("R1", "первое"), ("R2", "второе"), ("c9", "ручной"));
        after.Evidence.Select(e => e.CriterionId).Should().Equal(closedEvidence,
            "свидетельства закрытого финала — историческая пара снимка: обычная правка их не стирает");

        // Явная запись свидетельств по закрытой карточке — мерж в СНИМОК (критерии, по
        // которым карточка закрывалась), а не в свежую проекцию: запись по R1 (текст
        // изменён после закрытия) исправляется, а не стирается; остальные сохраняются.
        var supplemented = _sut.Update(final.Id, new UpdateTaskRequest(
            Evidence: [new("R1", "повторная проверка", "запись исправлена")]))!;
        supplemented.Evidence.Single(e => e.CriterionId == "R1").How
            .Should().Be("повторная проверка");
        supplemented.Evidence.Select(e => e.CriterionId)
            .Should().BeEquivalentTo("R1", "R2", "c9");
        // Свидетельство по R3 (есть только в свежей проекции эпика) — отказ: закрытая
        // карточка закрывалась без R3, проверять incoming по проекции нельзя.
        var act = () => _sut.Update(final.Id, new UpdateTaskRequest(Evidence: [Ev("R3")]));
        act.Should().Throw<InvalidOperationException>();
    }

    [Fact]
    public async Task Гонка_ОбычнаяПравкаФиналаИЗаписьEvidence_СвидетельствоНеТеряется()
    {
        // Доработка 5 (дельта-ревью 64806b2c, major 2; проба ревьюера
        // «Проба_Гонка_ЗаписьEvidenceИОбычнаяПравка_СвидетельствоТеряется»):
        // UpdateCore писала task.Evidence = effEvidence безусловно, а обычная правка
        // (переименование — без Acceptance/Status/Evidence) замка эпика не брала:
        // читала задачу без синхронизации и затирала устаревшей копией параллельно
        // записанное свидетельство — финал потом не закрывался. Фикс: обычная правка
        // Evidence не пишет вовсе (запись — только когда апдейт его меняет). Проба
        // детерминирована через AcceptanceWriteBackInterleaveHook: переименование
        // встаёт на паузу в окне «прочитал состояние → записала обратно», запись
        // свидетельств завершается в это окно под замком эпика, затем переименование
        // отпускают. Мутация «вернуть безусловную запись» → красный: устаревшая копия
        // переименования стирает запись агента.
        var epic = EpicWithRequirements(("R1", "первое"), ("R2", "второе"));
        var final = FinalOf(epic);

        // Блокировка швы — на потоке пула (Task.Run), тест ждёт асинхронно (WaitAsync):
        // xUnit1031 глушится осознанно — блокирующий GetResult внутри швы, не в теле теста.
#pragma warning disable xUnit1031
        var renameEntered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var renameRelease = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var hookCalls = 0;
        _sut.AcceptanceWriteBackInterleaveHook = () =>
        {
            // Первый апдейт без записи acceptance (переименование) встаёт на паузу ПЕРЕД
            // записью полей обратно; следующие вызовы (запись свидетельств) проходят.
            if (Interlocked.Increment(ref hookCalls) == 1)
            {
                renameEntered.TrySetResult();
                renameRelease.Task.GetAwaiter().GetResult();
            }
        };
        try
        {
            var rename = Task.Run(() => _sut.Update(final.Id,
                new UpdateTaskRequest(Title: "Финальная проверка — переименована")));
            await renameEntered.Task.WaitAsync(TimeSpan.FromSeconds(30));

            // Запись свидетельств агента в окно паузы переименования: берёт замок эпика
            // (req.Evidence — операция финала, UpdateInternal) и завершается. Переименование
            // замка не держит — с этой записью оно не сериализовано.
            var written = await Task.Run(() => _sut.Update(final.Id,
                new UpdateTaskRequest(Evidence: [new("R2", "agent", "прогон зелёный")])));
            written!.Evidence.Single(e => e.CriterionId == "R2").How.Should().Be("agent");

            // Переименование отпускаем: с фиксом Evidence не пишет (апдейт его не меняет) —
            // запись агента остаётся. Без фикса (мутация) устаревшая копия переименования
            // стирает запись «agent» — ContainSingle краснеет.
            renameRelease.TrySetResult();
            var renamed = await rename;
            renamed!.Title.Should().Be("Финальная проверка — переименована");

            var after = _sut.GetById(final.Id)!;
            after.Evidence.Should().ContainSingle(e => e.CriterionId == "R2" && e.How == "agent",
                "параллельная обычная правка не теряет запись свидетельства");
            after.Title.Should().Be("Финальная проверка — переименована");
        }
        finally
        {
            _sut.AcceptanceWriteBackInterleaveHook = null;
        }
#pragma warning restore xUnit1031
    }

    [Fact]
    public void ЗакрытыйФинал_АпдейтСПолемAcceptance_ИсторическаяПараНеизменна()
    {
        // Доработка 6 (дельта-ревью b1b03fcd, major 1): ветка «исторической пары» включалась
        // только при newAcceptance is null. Клиент без covers пересылает поле acceptance
        // целиком (эхо R-копий — задокументированный контракт): Update закрытого финала
        // с полем acceptance уходил в ветку свежей проекции эпика — свидетельство по R1
        // (текст изменён после закрытия) стиралось, а снимок перезаписывался проекцией
        // ({R1,R2,R3,c9} вместо {R1,R2,c9}). Фикс: закрытая карточка (Done, не
        // переоткрыта) — иммутабельная историческая пара, условие не зависит от
        // newAcceptance. Проба из ревью: правка acceptance на закрытом финале → Evidence
        // и снимок байт-в-байт прежние.
        static (string Id, string Text, string? Covers) Pair(AcceptanceCriterion c) =>
            (c.Id, c.Text, c.Covers is null ? null : string.Join(",", c.Covers));

        var epic = EpicWithRequirements(("R1", "первое"), ("R2", "второе"));
        var final = FinalOf(epic, manual: [new("c9", "ручной")]);
        _sut.Update(final.Id, new UpdateTaskRequest(
            Status: TaskItemStatus.Done, Evidence: [Ev("R1"), Ev("R2"), Ev("c9")]));

        var closed = _sut.GetById(final.Id)!;
        var snapshotBefore = closed.Acceptance.Select(Pair).ToList();
        var evidenceBefore = closed.Evidence.Select(e => (e.CriterionId, e.How, e.Result)).ToList();

        // Правка эпика: текст R1 изменён (тот же id), добавлен R3. Закрытый финал
        // синхронизацией не тронут — исторический снимок остаётся прежним.
        _sut.Update(epic.Id, new UpdateTaskRequest(Acceptance:
            [new("R1", "первое, но другой смысл"), new("R2", "второе"), new("R3", "третье")]));

        // Апдейт закрытого финала с полем acceptance — полное эхо хранимого списка
        // (MCP-клиент пересылает поле целиком, включая R-копии).
        var echo = closed.Acceptance.Select(c => new AcceptanceCriterion(c.Id, c.Text,
            c.Covers is null ? null : [.. c.Covers])).ToList();
        _sut.Update(final.Id, new UpdateTaskRequest(Acceptance: echo));

        var after = _sut.GetById(final.Id)!;
        after.Status.Should().Be(TaskItemStatus.Done);
        // Байт-в-байт прежние: снимок (старый текст R1, без R3) и свидетельства (запись
        // по R1 уцелела — текст изменился ПОСЛЕ закрытия, это историческая пара).
        // Мутация «вернуть условие newAcceptance is null» красит тест: свежая проекция
        // стирает свидетельство по R1 и перезаписывает снимок {R1,R2,R3,c9}.
        after.Acceptance.Select(Pair).Should().Equal(snapshotBefore);
        after.Evidence.Select(e => (e.CriterionId, e.How, e.Result)).Should().Equal(evidenceBefore);

        // Переоткрытие и повторное закрытие по-прежнему пересобирают снимок:
        // иммутабельность закрытой карточки — до выхода статуса из Done.
        _sut.Update(final.Id, new UpdateTaskRequest(Status: TaskItemStatus.Todo));
        _sut.Update(final.Id, new UpdateTaskRequest(
            Status: TaskItemStatus.Done,
            Evidence: [Ev("R1"), Ev("R2"), Ev("R3"), Ev("c9")]));
        var reclosed = _sut.GetById(final.Id)!;
        reclosed.Acceptance.Select(c => c.Id).Should().Equal("R1", "R2", "R3", "c9");
        reclosed.Acceptance.Single(c => c.Id == "R1").Text
            .Should().Be("первое, но другой смысл", "снимок пересобран по свежему эпику");
    }

    [Theory]
    [InlineData("step")]
    [InlineData("review")]
    public void ПереоткрытаяНеФинальнаяКарточка_НовыеКритерииПрименяются(string role)
    {
        // Доработка 7 (дельта-ревью 9a22d903, returned/contract): guard иммутабельной пары
        // опирался на reopeningFinal, который вычисляется только для ФИНАЛА (finalEpic) —
        // у не-финальной карточки он всегда false, и guard сводился к «карточка была Done»,
        // даже когда этим же запросом карточка из Done выходила. Сценарий: закрытый шаг
        // (критерий c1 «критерий», свидетельство по нему) переоткрывают на доработку и
        // правят критерий ОДНИМ запросом (Status: Todo, Acceptance с новым текстом) — так
        // шлёт MCP-клиент, поля целиком. До фикса task.Acceptance не перезаписывалась и
        // ветка пересборки свидетельств пропускалась — правка ТЕРЯЛАСЬ молча, без 400.
        // После фикса: guard проверяет, что статус ОСТАЁТСЯ Done — карточка, вышедшая из
        // Done, не под замком: критерии применяются, устаревшие свидетельства по старому
        // тексту отбрасываются. Мутация «вернуть условие wasDone && !reopeningFinal»
        // красит тест: Expected "исправленный критерий" ... but "критерий".
        var epic = EpicWithRequirements(("R1", "первое"), ("R2", "второе"));
        var card = _sut.Create(null, "u", new CreateTaskRequest("карточка", FeatureId: epic.Id,
            Role: role, Acceptance: [new("c1", "критерий")]));
        _sut.Update(card.Id, new UpdateTaskRequest(
            Status: TaskItemStatus.Done, Evidence: [Ev("c1")]));

        var reopened = _sut.Update(card.Id, new UpdateTaskRequest(
            Status: TaskItemStatus.Todo,
            Acceptance: [new("c1", "исправленный критерий")]))!;

        reopened.Status.Should().Be(TaskItemStatus.Todo);
        reopened.Acceptance.Single().Text
            .Should().Be("исправленный критерий", "переоткрытие и правка критерия одним запросом применяются вместе");
        reopened.Evidence.Should().BeEmpty("устаревшее свидетельство по старому тексту отброшено при пересборке");
    }

    [Fact]
    public void ЗакрытыйШаг_НовыйКритерий_ОтказПараНеИзменена()
    {
        // Доработка 8 (находка дубль-финала 5661bfed): входящий acceptance, отличающийся от
        // хранимого, у ЗАКРЫТОЙ карточки отбрасывался молча — ответ 200, карточка не менялась.
        // Для интерфейса это регресс: у закрытой задачи доступна «Изменить», смена «Покрывает»
        // отправляет acceptance — правка терялась без ошибки. После фикса: закрытая карточка
        // (Done, не переоткрыта) + отличающийся acceptance → 400 с текстом «Карточка закрыта»,
        // пара «снимок + свидетельства» не тронута. Мутация «отключить отказ» красит пробу:
        // Update вернулась бы штатно (Should().Throw — красное) либо молча проглотил правку.
        var epic = EpicWithRequirements(("R1", "первое"), ("R2", "второе"));
        var step = StepOf(epic, new AcceptanceCriterion("c1", "критерий", ["R1"]));
        _sut.Update(step.Id, new UpdateTaskRequest(
            Status: TaskItemStatus.Done, Evidence: [Ev("c1")]));

        var act = () => _sut.Update(step.Id, new UpdateTaskRequest(Acceptance:
            [new AcceptanceCriterion("c1", "новый критерий", ["R1"])]));

        act.Should().Throw<InvalidOperationException>().Which.Message
            .Should().Contain("закрыта").And.Contain("переоткройте");
        var after = _sut.GetById(step.Id)!;
        after.Status.Should().Be(TaskItemStatus.Done);
        after.Acceptance.Single().Text.Should().Be("критерий", "снимок закрытой карточки не перезаписан");
        after.Evidence.Select(e => e.CriterionId).Should().Equal(new[] { "c1" },
            "свидетельства не тронуты");
    }

    [Fact]
    public void ЗакрытаяЛичнаяЗадача_НовыйКритерий_ОтказКарточкаНеИзменена()
    {
        // Тот же контракт для ЛИЧНОЙ задачи (без фичи): отказ до записи, пара не тронута.
        // Воспроизведено пробой находки 5661bfed: закрытая личная задача ← новый критерий.
        var task = _sut.Create(null, "u", new CreateTaskRequest("личная",
            Acceptance: [new("c1", "критерий")]));
        _sut.Update(task.Id, new UpdateTaskRequest(
            Status: TaskItemStatus.Done, Evidence: [Ev("c1")]));

        var act = () => _sut.Update(task.Id, new UpdateTaskRequest(
            Acceptance: [new("c1", "новый критерий")]));

        act.Should().Throw<InvalidOperationException>().Which.Message
            .Should().Contain("закрыта").And.Contain("переоткройте");
        var after = _sut.GetById(task.Id)!;
        after.Acceptance.Single().Text.Should().Be("критерий");
        after.Evidence.Select(e => (e.CriterionId, e.How)).Should()
            .Equal(new List<(string CriterionId, string How)> { ("c1", "прогон") });
    }

    [Fact]
    public void ЗакрытыйЭпик_НовоеТребованиеR_ОтказЭпикНеИзменён()
    {
        // Тот же контракт для ЭПИКА (role=feature): закрытый эпик ← новое R — отказ,
        // список требований не расширен. Мутация «отключить отказ» красит пробу:
        // R3 попал бы в хранимый список (Equal("R1","R2") — красное).
        var epic = EpicWithRequirements(("R1", "первое"), ("R2", "второе"));
        _sut.Update(epic.Id, new UpdateTaskRequest(
            Status: TaskItemStatus.Done, Evidence: [Ev("R1"), Ev("R2")]));

        var act = () => _sut.Update(epic.Id, new UpdateTaskRequest(Acceptance:
            [new("R1", "первое"), new("R2", "второе"), new("R3", "третье")]));

        act.Should().Throw<InvalidOperationException>().Which.Message
            .Should().Contain("закрыта").And.Contain("переоткройте");
        _sut.GetById(epic.Id)!.Acceptance.Select(c => c.Id).Should().Equal("R1", "R2");
    }

    [Fact]
    public void ЗакрытаяКарточка_ПакетAcceptanceИEvidence_ОтказЦеликомПараНеИзменена()
    {
        // Худший случай находки 5661bfed: запрос {acceptance: новый, evidence: новый} одним
        // пакетом. До фикса: текст молча отбрасывался, а свидетельство мержилось в снимок —
        // пара рассогласована (снимок старый, свидетельство новое), ответ 200. После фикса:
        // отказ ЦЕЛИКОМ до записи — ни снимок, ни свидетельства не меняются.
        var epic = EpicWithRequirements(("R1", "первое"));
        var step = StepOf(epic, new AcceptanceCriterion("c1", "критерий", ["R1"]));
        _sut.Update(step.Id, new UpdateTaskRequest(
            Status: TaskItemStatus.Done, Evidence: [Ev("c1")]));

        var act = () => _sut.Update(step.Id, new UpdateTaskRequest(
            Acceptance: [new("c2", "новый критерий", ["R1"])],
            Evidence: [new("c1", "новая проверка", "новый результат")]));

        act.Should().Throw<InvalidOperationException>().Which.Message.Should().Contain("закрыта");
        var after = _sut.GetById(step.Id)!;
        after.Acceptance.Select(c => c.Id).Should().Equal(new[] { "c1" },
            "снимок не перезаписан, c2 не добавлен");
        after.Evidence.Select(e => (e.CriterionId, e.How, e.Result)).Should()
            .Equal(new List<(string CriterionId, string How, string Result)> { ("c1", "прогон", "ок") },
                "свидетельство не заменено — рассогласованной пары не осталось");
    }

    [Fact]
    public void ЗакрытыйШаг_ЭхоAcceptance_УспехПараНеИзменена()
    {
        // Пункт 2 доработки 8: acceptance, ИДЕНТИЧНЫЙ хранимому (эхо-контракт MCP-клиентов —
        // поле пересылается целиком), — успех, пара не трогается. Эхо собрано заново из
        // хранимого списка и ПЕРЕВЁРНУТО: сравнение по смыслу (SameCriteria — множество
        // троек, Covers как множества строк) не даёт ложного отказа из-за порядка.
        var epic = EpicWithRequirements(("R1", "первое"), ("R2", "второе"));
        var step = StepOf(epic,
            new AcceptanceCriterion("c1", "критерий", ["R1"]),
            new AcceptanceCriterion("c2", "второй критерий"));
        _sut.Update(step.Id, new UpdateTaskRequest(
            Status: TaskItemStatus.Done, Evidence: [Ev("c1"), Ev("c2")]));

        var echo = _sut.GetById(step.Id)!.Acceptance
            .Select(c => new AcceptanceCriterion(c.Id, c.Text, c.Covers is null ? null : [.. c.Covers]))
            .Reverse().ToList();

        var after = _sut.Update(step.Id, new UpdateTaskRequest(Acceptance: echo))!;

        after.Status.Should().Be(TaskItemStatus.Done);
        after.Acceptance.Select(c => c.Id).Should().Equal(new[] { "c1", "c2" },
            "эхо не перезаписывает снимок — порядок хранимого списка сохранён");
        after.Evidence.Select(e => e.CriterionId).Should().Equal(new[] { "c1", "c2" });
    }

    [Fact]
    public void ОткрытаяКарточка_СменаКритериев_Применяется()
    {
        // Контроль доработки 8: гейт работает ТОЛЬКО на закрытых карточках — открытая
        // критерии меняет свободно, как раньше. Мутация «распространить отказ на все
        // карточки» красит пробу. Переоткрытие с правкой критерия в том же запросе —
        // существующая проба ПереоткрытаяНеФинальнаяКарточка_НовыеКритерииПрименяются
        // (доработка 7) и пересборка снимка при повторном закрытии в
        // ЗакрытыйФинал_АпдейтСПолемAcceptance_ИсторическаяПараНеизменна.
        var epic = EpicWithRequirements(("R1", "первое"));
        var step = StepOf(epic, new AcceptanceCriterion("c1", "критерий", ["R1"]));

        var updated = _sut.Update(step.Id, new UpdateTaskRequest(
            Acceptance: [new("c1", "исправленный критерий", ["R1"])],
            Status: TaskItemStatus.InProgress))!;

        updated.Acceptance.Single().Text.Should().Be("исправленный критерий");
        updated.Status.Should().Be(TaskItemStatus.InProgress);
    }

    [Fact]
    public async Task Гонка_ПравкаREпикаИЗаписьEvidenceЭпика_СвидетельствоПоСтаромуТекстуНеВыживает()
    {
        // Доработка 6 (дельта-ревью b1b03fcd, major 2): ветка эпика в UpdateInternal ловила
        // только ПРАВКУ acceptance (Role=feature && req.Acceptance); ветка не-финальных
        // задач требует probe.FeatureId — а FeatureId карточки эпика равен null. Update
        // с req.Evidence по карточке эпика не брал НИКАКОГО замка, хотя писал task.Evidence,
        // а гейт закрытия фичи (EnsureClosable) опирается именно на эти свидетельства:
        // параллельная правка текста R1 и запись Evidence по R1 оставляли запись по СТАРОМУ
        // тексту критерия — фича закрывалась с устаревшим свидетельством. Фикс: запись
        // Evidence карточки эпика берёт тот же замок эпика (ключ — собственный id, что
        // у правки R). Проба детерминирована: запись свидетельств эпика встаёт на паузу
        // в окне записи, удерживая замок; правка R ждёт его (первое утверждение), а после
        // её применения устаревшая запись по R1 отброшена (второе утверждение).
        var epic = EpicWithRequirements(("R1", "первое"), ("R2", "второе"));

        // Блокировка шов — на потоке пула (Task.Run), тест ждёт асинхронно (WaitAsync):
        // xUnit1031 глушится осознанно — блокирующий GetResult внутри шва, не в теле теста.
#pragma warning disable xUnit1031
        var writeEntered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var writeRelease = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        _sut.AcceptanceWriteBackInterleaveHook = () =>
        {
            writeEntered.TrySetResult();
            writeRelease.Task.GetAwaiter().GetResult();
        };
        try
        {
            // Запись свидетельства по R1 в карточке эпика: с фиксом — под замком эпика
            // (пауза до записи в стор), без фикса — без замка вовсе.
            var write = Task.Run(() => _sut.Update(epic.Id,
                new UpdateTaskRequest(Evidence: [Ev("R1")])));
            await writeEntered.Task.WaitAsync(TimeSpan.FromSeconds(30));

            // Правка текста R1: с фиксом ждёт замок записи; без фикса — применяется
            // немедленно, пока запись висит в паузе.
            var edit = Task.Run(() => _sut.Update(epic.Id, new UpdateTaskRequest(Acceptance:
                [new("R1", "первое, но другой смысл"), new("R2", "второе")])));
            var editFinished = await Task.WhenAny(edit, Task.Delay(TimeSpan.FromMilliseconds(300)));
            editFinished.Should().NotBeSameAs(edit,
                "правка R эпика и запись свидетельства по карточке эпика сериализованы замком");

            // Запись отпускаем: правка входит под замок после неё — её DropStaleEvidence
            // отбрасывает только что записанное свидетельство по R1 (текст изменился).
            // Без фикса правка уже применена, а устаревшая запись возвращает R1-свидетельство.
            writeRelease.TrySetResult();
            var edited = await edit;
            await write;

            edited!.Acceptance.Single(c => c.Id == "R1").Text
                .Should().Be("первое, но другой смысл", "правка R применена");
            // После смены текста свидетельства по R1 нет: запись была сделана по старому
            // тексту и отброшена правкой R под тем же замком.
            edited.Evidence.Should().NotContain(e => e.CriterionId == "R1",
                "устаревшее свидетельство по R1 не выживает смену его текста");
            edited.Evidence.Should().BeEmpty();
        }
        finally
        {
            _sut.AcceptanceWriteBackInterleaveHook = null;
        }
#pragma warning restore xUnit1031
    }
}
