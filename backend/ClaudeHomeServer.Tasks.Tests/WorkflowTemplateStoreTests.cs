using System.Security.Cryptography;
using System.Text.Json;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services.Tasks;
using FluentAssertions;
using Xunit;

namespace ClaudeHomeServer.Tasks.Tests;

// Стор шаблонов процесса (B1b): платформонезависимо — пути от Path.GetTempPath().
public class WorkflowTemplateStoreTests : IDisposable
{
    private readonly string _dir = Path.Combine(Path.GetTempPath(), $"wts-{Guid.NewGuid():N}");

    public WorkflowTemplateStoreTests() => Directory.CreateDirectory(_dir);

    public void Dispose()
    {
        try { Directory.Delete(_dir, recursive: true); } catch { /* уборка best-effort */ }
    }

    private string FilePath => Path.Combine(_dir, "workflow-templates.json");

    private WorkflowTemplateStore NewStore() => new(FilePath);

    private static WorkflowTemplate Custom(string name = "мой", string? id = null) => new()
    {
        Id = id ?? Guid.NewGuid().ToString(),
        Name = name,
        Stages =
        [
            new WorkflowStage { Role = TaskRoles.Step, Presence = WorkflowStagePresence.On },
            new WorkflowStage { Role = TaskRoles.Final, Presence = WorkflowStagePresence.On },
            new WorkflowStage { Role = TaskRoles.Merge, Presence = WorkflowStagePresence.On },
        ],
    };

    private static WorkflowTemplateException Fail(Action act) =>
        act.Should().Throw<WorkflowTemplateException>().Which;

    [Fact]
    public void НовыйСтор_ОтдаётВсеПресетыИзКода_ВалидныеПоПравилам()
    {
        var all = NewStore().List();

        all.Select(e => e.Template.BuiltInKey).Should().Equal("full-cycle", "fast-track", "parallel-cycle", "team");
        // v2 (разрез d605d245 §1.6): интерактивные этапы; Version контента пресета — 2.
        all.Should().OnlyContain(e => e.Scope == WorkflowTemplateScope.Global && e.Template.Version == 2);
        foreach (var e in all) WorkflowRules.Validate(e.Template).Should().BeEmpty();

        var full = all[0].Template.Stages.ToDictionary(s => s.Role, s => s.Presence);
        full[TaskRoles.Cut].Should().Be("on");
        full[TaskRoles.Design].Should().Be("optional");
        full[TaskRoles.Qa].Should().Be("optional");
        var fast = all[1].Template.Stages.ToDictionary(s => s.Role, s => s.Presence);
        fast[TaskRoles.Cut].Should().Be("off");
        fast[TaskRoles.Design].Should().Be("off");
        fast[TaskRoles.Plan].Should().Be("optional");
        fast[TaskRoles.Qa].Should().Be("off");
        fast[TaskRoles.Final].Should().Be("on");
    }

    // B1 (ADR-043 §3): пресет контура штаба — маршрут фичи чата-штаба plan→step→final→merge
    [Fact]
    public void BuiltinTeam_ПресетКонтурштаба_PlanStepFinalMerge()
    {
        WorkflowTemplateStore.BuiltInKeys.Should().Contain("team");
        var preset = WorkflowTemplateStore.BuiltInPreset("team");

        preset.Id.Should().Be("builtin-team");
        preset.BuiltInKey.Should().Be("team");
        // Порядок списка — топологический: интервью, план, шаги, финал, мерж (v2, разрез
        // d605d245 §1.6: интервью «по ситуации», остальные этапы контура — «on»)
        preset.Stages.Select(s => s.Role).Should().Equal(
            TaskRoles.Interview, TaskRoles.Plan, TaskRoles.Step, TaskRoles.Final, TaskRoles.Merge);
        preset.Stages.Where(s => s.Role != TaskRoles.Interview)
            .Should().OnlyContain(s => s.Presence == WorkflowStagePresence.On);
        preset.Stages.Single(s => s.Role == TaskRoles.Interview).Presence
            .Should().Be(WorkflowStagePresence.Optional);
        WorkflowRules.Validate(preset).Should().BeEmpty();

        // Стор отдаёт пресет из кода: ключ стабилен между перезапусками
        var fromStore = NewStore().Get("builtin-team", WorkflowTemplateScope.Global);
        fromStore.Should().NotBeNull();
        fromStore!.Stages.Select(s => s.Role).Should().Equal(
            TaskRoles.Interview, TaskRoles.Plan, TaskRoles.Step, TaskRoles.Final, TaskRoles.Merge);
    }

    [Fact]
    public void Save_Новый_ВерсияОдин_ПереживаетПерезапуск()
    {
        var store = NewStore();
        var saved = store.Save(Custom("процесс"), WorkflowTemplateScope.Global);

        saved.Version.Should().Be(1);
        saved.BuiltInKey.Should().BeNull();
        var reread = NewStore().Get(saved.Id, WorkflowTemplateScope.Global);
        reread.Should().NotBeNull();
        reread!.Name.Should().Be("процесс");
        reread.Version.Should().Be(1);
    }

    // Ячейки effort этапа: round-trip через файл, сброс, нормализация (trim + нижний регистр).
    [Fact]
    public void Save_EffortЯчейкиЭтапа_RoundTripISброс()
    {
        var store = NewStore();
        var t = Custom("шаблон с усилием");
        t.Stages[0].EffortStrong = "  XHigh ";
        t.Stages[0].EffortMedium = "   "; // пробелы — то же, что «не задано»

        var saved = store.Save(t, WorkflowTemplateScope.Global);
        saved.Stages[0].EffortStrong.Should().Be("xhigh", "стор нормализует: trim + нижний регистр");
        saved.Stages[0].EffortMedium.Should().BeNull("пустая ячейка — «не задано»");

        var reread = NewStore().Get(saved.Id, WorkflowTemplateScope.Global);
        reread.Should().NotBeNull();
        reread!.Stages[0].EffortStrong.Should().Be("xhigh", "значение переживает перезапуск стора");

        reread.Stages[0].EffortStrong = null;
        var reset = store.Save(reread, WorkflowTemplateScope.Global);
        reset.Stages[0].EffortStrong.Should().BeNull();
        NewStore().Get(reset.Id, WorkflowTemplateScope.Global)!.Stages[0].EffortStrong.Should().BeNull();
    }

    [Fact]
    public void Save_НеизвестноеУсилиеЭтапа_ОтказВалидацией()
    {
        var store = NewStore();
        var t = Custom();
        t.Stages[0].EffortWeak = "turbo";

        var fail = Fail(() => store.Save(t, WorkflowTemplateScope.Global));

        fail.Kind.Should().Be(WorkflowTemplateErrorKind.Validation);
        fail.Message.Should().Contain("неизвестное усилие: turbo");
        fail.Message.Should().Contain(TaskRoles.Step, "ошибка адресована этапу");
    }

    // Слепки до фичи effort-ячеек читаются без миграции: absence полей = «не задано».
    [Fact]
    public void Save_СтараяЗаписьБезEffortПолей_ЧитаетсяКакНеЗадано()
    {
        var store = NewStore();
        var saved = store.Save(Custom(), WorkflowTemplateScope.Global);

        var reread = NewStore().Get(saved.Id, WorkflowTemplateScope.Global)!;

        reread.Stages.Should().OnlyContain(s =>
            s.EffortStrong == null && s.EffortMedium == null && s.EffortWeak == null);
    }

    [Fact]
    public void Save_Существующий_ВерсияПлюсОдин_БезОбъявленияВстроенным()
    {
        var store = NewStore();
        var t = store.Save(Custom(), WorkflowTemplateScope.Global);
        t.BuiltInKey = "full-cycle"; // клиент не может сделать шаблон встроенным
        t.Name = "правка";

        var second = store.Save(t, WorkflowTemplateScope.Global);

        second.Version.Should().Be(2);
        second.BuiltInKey.Should().BeNull();
    }

    // Гонка: два параллельных сохранения без expectedVersion — N+1 и N+2, обе применены.
    [Fact]
    public async Task Save_ДваПараллельно_ВерсияПлюсДва()
    {
        var store = NewStore();
        var baseTemplate = store.Save(Custom(), WorkflowTemplateScope.Global);
        using var barrier = new Barrier(2);

        Task<WorkflowTemplate> Run(string name) => Task.Run(() =>
        {
            var copy = store.Get(baseTemplate.Id, WorkflowTemplateScope.Global)!;
            copy.Name = name;
            barrier.SignalAndWait();
            return store.Save(copy, WorkflowTemplateScope.Global);
        });

        var results = await Task.WhenAll(Run("а"), Run("б"));

        results.Select(r => r.Version).OrderBy(v => v).Should().Equal(baseTemplate.Version + 1, baseTemplate.Version + 2);
        var final = NewStore().Get(baseTemplate.Id, WorkflowTemplateScope.Global)!;
        final.Version.Should().Be(baseTemplate.Version + 2);
        final.Name.Should().Be(results.OrderBy(r => r.Version).Last().Name); // побеждает вторая по очереди
        Directory.GetFiles(_dir, "*.tmp").Should().BeEmpty();
    }

    [Fact]
    public void Save_УстаревшаяВерсия_Конфликт_ФайлНеТронут()
    {
        var store = NewStore();
        var t = store.Save(Custom(), WorkflowTemplateScope.Global);          // v1
        store.Save(t, WorkflowTemplateScope.Global, expectedVersion: 1);     // v2
        var before = File.ReadAllText(FilePath);

        var ex = Fail(() => store.Save(t, WorkflowTemplateScope.Global, expectedVersion: 1));

        ex.Kind.Should().Be(WorkflowTemplateErrorKind.Conflict);
        ex.Message.Should().Contain("изменился");
        File.ReadAllText(FilePath).Should().Be(before);
    }

    // ─── Флаг требований фичи (шаг 2A «требования фичи и сходимость») ────────────────────

    // Шаблон с флагом RequireRequirements у interview/cut: round-trip через файл и перезапуск
    // стора; настройка одного этапа не задевает другой.
    private static WorkflowTemplate RequirementsTemplate() => new()
    {
        Name = "флаг-требований",
        Stages =
        [
            new WorkflowStage { Role = TaskRoles.Interview, Presence = WorkflowStagePresence.Optional, RequireRequirements = true },
            new WorkflowStage { Role = TaskRoles.Cut, RequireRequirements = false },
            new WorkflowStage { Role = TaskRoles.Step },
            new WorkflowStage { Role = TaskRoles.Final },
            new WorkflowStage { Role = TaskRoles.Merge },
        ],
    };

    [Fact]
    public void Save_RequireRequirements_RoundTripIPorstyehZapiseyNetPolya()
    {
        var store = NewStore();

        var saved = store.Save(RequirementsTemplate(), WorkflowTemplateScope.Global);
        saved.Stages.Single(s => s.Role == TaskRoles.Interview).RequireRequirements.Should().BeTrue();
        saved.Stages.Single(s => s.Role == TaskRoles.Cut).RequireRequirements.Should().BeFalse();
        saved.Stages.Single(s => s.Role == TaskRoles.Step).RequireRequirements.Should().BeNull(
            "настройка interview/cut не задевает этап step");

        var reread = NewStore().Get(saved.Id, WorkflowTemplateScope.Global)!;
        reread.Stages.Single(s => s.Role == TaskRoles.Interview).RequireRequirements
            .Should().BeTrue("значение переживает перезапуск стора");

        // Старая запись (в JSON поля нет — формат до шага 2A): читается как «не задано»
        // («по ситуации»), миграция не нужна — поле аддитивное nullable.
        var old = new
        {
            Version = 1,
            Global = new[]
            {
                new
                {
                    Id = "old-tpl", Name = "старый", Version = 1,
                    Stages = new[] { new { Role = "interview", Presence = "optional" } },
                },
            },
        };
        File.WriteAllText(FilePath, JsonSerializer.Serialize(old));
        var fromOld = NewStore().Get("old-tpl", WorkflowTemplateScope.Global)!;
        fromOld.Stages[0].RequireRequirements.Should().BeNull();
    }

    // Флаг у чужой роли (не interview|cut) — отказ валидацией ДО записи: файл не создан.
    [Fact]
    public void Save_RequireRequirementsUChuzhoyRoli_OtkazValidationDoZapisi()
    {
        var store = NewStore();
        var t = Custom("флаг-на-step");
        t.Stages[0].RequireRequirements = true; // step — чужая роль

        var ex = Fail(() => store.Save(t, WorkflowTemplateScope.Global));

        ex.Kind.Should().Be(WorkflowTemplateErrorKind.Validation);
        ex.Message.Should().Contain("RequireRequirements")
            .And.Contain(TaskRoles.Step, "ошибка адресована этапу");
        File.Exists(FilePath).Should().BeFalse("отказ валидации до записи");
    }

    // Конкурентность 2A: два сохранения ОДНОЙ версии шаблона — ровно один успех
    // (оптимистичная проверка expectedVersion под локом стора), второму Conflict без
    // перезаписи. Подтверждённый маршрут (заморозка Resolve) не читает свежую настройку
    // задним числом: флаг в нём остаётся прежним. Отказ валидации — до записи.
    // Тест с барьером, без задержек.
    [Fact]
    public async Task ConcurrentTemplateRequirementsSave_ОдинУспехОдинКонфликт_ЗаморозкаПрежняя()
    {
        var store = NewStore();
        var v1 = store.Save(RequirementsTemplate(), WorkflowTemplateScope.Global);
        // Подтверждённый маршрут: Resolve замораживает флаг в момент подтверждения.
        var route = WorkflowGraph.Resolve(v1, []);

        using var barrier = new Barrier(2);
        Task<(WorkflowTemplate? Ok, WorkflowTemplateException? Fail)> Run(bool flip) => Task.Run(() =>
        {
            var copy = store.Get(v1.Id, WorkflowTemplateScope.Global)!;
            copy.Name = flip ? "переворот" : "переименование";
            if (flip) copy.Stages.Single(s => s.Role == TaskRoles.Interview).RequireRequirements = false;
            barrier.SignalAndWait();
            WorkflowTemplate? ok = null;
            WorkflowTemplateException? fail = null;
            try { ok = store.Save(copy, WorkflowTemplateScope.Global, expectedVersion: 1); }
            catch (WorkflowTemplateException ex) { fail = ex; }
            return (ok, fail);
        });

        var results = await Task.WhenAll(Run(false), Run(true));

        results.Count(r => r.Ok is not null).Should().Be(1, "на одну версию ровно один успех");
        var loser = results.Single(r => r.Fail is not null);
        loser.Fail!.Kind.Should().Be(WorkflowTemplateErrorKind.Conflict);
        loser.Fail.Message.Should().Contain("изменился");

        // Замороженное значение прежнее: подтверждённый маршрут не читает свежую настройку
        // задним числом — флаг в нём тот, что зафиксирован при подтверждении.
        route.Single(s => s.Id == TaskRoles.Interview).RequireRequirements.Should().BeTrue();

        // Отказ валидации до записи: невалидное сохранение файл не трогает.
        var before = File.ReadAllText(FilePath);
        var bad = store.Get(v1.Id, WorkflowTemplateScope.Global)!;
        bad.Stages.Single(s => s.Role == TaskRoles.Step).RequireRequirements = true;

        var ex = Fail(() => store.Save(bad, WorkflowTemplateScope.Global));

        ex.Kind.Should().Be(WorkflowTemplateErrorKind.Validation);
        File.ReadAllText(FilePath).Should().Be(before);
    }

    [Fact]
    public void Save_НевалидныйШаблон_ВалидацияСПолнымСписком_ФайлНеСоздан()
    {
        var bad = Custom();
        bad.Stages[1].Presence = WorkflowStagePresence.Off; // final несъёмный
        bad.Name = " ";

        var ex = Fail(() => NewStore().Save(bad, WorkflowTemplateScope.Global));

        ex.Kind.Should().Be(WorkflowTemplateErrorKind.Validation);
        ex.Errors.Should().HaveCount(2);
        File.Exists(FilePath).Should().BeFalse();
    }

    [Fact]
    public void Save_ПорогМолчанияКлампитсяИПробелыТриммятся()
    {
        var t = Custom();
        t.Stages[0].StallMinutes = 1;
        t.Stages[0].Presence = " on ";

        var saved = NewStore().Save(t, WorkflowTemplateScope.Global);

        saved.Stages[0].StallMinutes.Should().Be(5);
        saved.Stages[0].Presence.Should().Be("on");
    }

    // G7: Title нормализуется тем же путём, что проверяет Validate: трим по краям, «пустая → null».
    [Fact]
    public void Save_TitleТриммится_ПустойСтановитсяNull()
    {
        var t = Custom();
        t.Stages[0].Title = "  Рабочий шаг  ";

        var saved = NewStore().Save(t, WorkflowTemplateScope.Global);

        saved.Stages[0].Title.Should().Be("Рабочий шаг");

        var blank = NewStore().Get(saved.Id, WorkflowTemplateScope.Global)!;
        blank.Stages[0].Title = "   ";
        var second = NewStore().Save(blank, WorkflowTemplateScope.Global);
        second.Stages[0].Title.Should().BeNull();
    }

    [Fact]
    public void Delete_Встроенный_Отказ_Свой_Удаляется()
    {
        var store = NewStore();
        var builtIn = store.List()[0].Template;

        Fail(() => store.Delete(builtIn.Id, WorkflowTemplateScope.Global)).Kind.Should().Be(WorkflowTemplateErrorKind.Forbidden);
        store.Get(builtIn.Id, WorkflowTemplateScope.Global).Should().NotBeNull();

        var own = store.Save(Custom(), WorkflowTemplateScope.Global);
        store.Delete(own.Id, WorkflowTemplateScope.Global);
        store.Get(own.Id, WorkflowTemplateScope.Global).Should().BeNull();
        Fail(() => store.Delete(own.Id, WorkflowTemplateScope.Global)).Kind.Should().Be(WorkflowTemplateErrorKind.NotFound);
    }

    [Fact]
    public void ResetBuiltIn_ВозвращаетКодИДаётВерсиюПлюсОдин()
    {
        var store = NewStore();
        var fast = store.List().Single(e => e.Template.BuiltInKey == "fast-track").Template;
        fast.Stages.Single(s => s.Role == TaskRoles.Qa).Presence = WorkflowStagePresence.On;
        var edited = store.Save(fast, WorkflowTemplateScope.Global);
        edited.Version.Should().Be(3); // пресет v2 (Version=2) → правка → 3
        edited.BuiltInKey.Should().Be("fast-track");

        var reset = store.ResetBuiltIn("fast-track");

        reset.Version.Should().Be(4);
        reset.Stages.Single(s => s.Role == TaskRoles.Qa).Presence.Should().Be("off");
        NewStore().Get(reset.Id, WorkflowTemplateScope.Global)!.Version.Should().Be(4);
        Fail(() => store.ResetBuiltIn("нет-такого")).Kind.Should().Be(WorkflowTemplateErrorKind.NotFound);
    }

    // G5 (посев пресетов): каждый встроенный пресет валиден и разрешим при ЛЮБОМ снятии
    // optional-этапов — ни одна ветка не должна оставаться без стока; у линейных пресетов
    // id этапа после Normalize равен роли (их форма не меняется).
    [Fact]
    public void ВсеВстроенныеПресеты_ВалидныИРазрешимы_ПриЛюбомСнятииOptional()
    {
        WorkflowTemplateStore.BuiltInKeys.Should().Equal("full-cycle", "fast-track", "parallel-cycle", "team");

        foreach (var key in WorkflowTemplateStore.BuiltInKeys)
        {
            var preset = WorkflowTemplateStore.BuiltInPreset(key);
            WorkflowRules.Validate(preset).Should().BeEmpty($"пресет «{key}»");

            var nodes = WorkflowGraph.Normalize(preset.Stages);
            var optional = nodes.Where(n => n.Presence == WorkflowStagePresence.Optional).Select(n => n.Id).ToList();

            for (var mask = 0; mask < (1 << optional.Count); mask++)
            {
                var skipped = optional.Where((_, bit) => (mask >> bit & 1) == 1).ToList();
                var label = $"пресет «{key}», снято [{string.Join(",", skipped)}]";
                var route = WorkflowGraph.Resolve(preset, skipped);

                WorkflowGraph.DanglingIds(route).Should().BeEmpty($"{label}: ветка обязана сходиться в общий сток");
                route.Select(s => s.Id).Should().BeEquivalentTo(
                    nodes.Where(n => n.Presence != WorkflowStagePresence.Off && !skipped.Contains(n.Id)).Select(n => n.Id),
                    $"{label}: в маршруте ровно неснятые этапы");
            }
        }

        foreach (var key in new[] { WorkflowTemplateStore.FullCycleKey, WorkflowTemplateStore.FastTrackKey })
            WorkflowGraph.Normalize(WorkflowTemplateStore.BuiltInPreset(key).Stages)
                .Should().OnlyContain(n => n.Id == n.Role, $"пресет «{key}» линейный: id этапа = роль");
    }

    // G5: форма графа parallel-cycle (разрез 2 §1.10) — две линии шага в одной колонке,
    // ветка проверки плана рядом с планом, общий QA правее ревью. Тот же рисунок, что в тестах
    // фронта (frontend/src/features/workflowTemplates/workflowGraphModel.test.ts).
    [Fact]
    public void ParallelCycle_ДвеЛинииШагаВОднойКолонке_РёбраПоРазрезу()
    {
        var preset = WorkflowTemplateStore.BuiltInPreset(WorkflowTemplateStore.ParallelCycleKey);
        var route = WorkflowGraph.Resolve(preset, []);
        var columns = WorkflowGraph.Columns(route);

        route.Select(s => s.Id).Should().Equal(
            "interview", "cut", "design", "plan", "qa-plan", "step-back", "step-front", "review", "qa", "final", "merge");
        WorkflowGraph.DanglingIds(route).Should().BeEmpty();

        columns["step-back"].Should().Be(columns["step-front"], "две линии шага — одна колонка");
        columns["qa-plan"].Should().Be(columns["plan"], "ветка проверки плана идёт рядом с планом");
        columns["qa"].Should().BeGreaterThan(columns["review"], "qa сходится из ревью и ветки плана");
        columns["final"].Should().BeGreaterThan(columns["qa"]);
        columns["merge"].Should().BeGreaterThan(columns["final"]);

        route.Single(s => s.Id == "review").After.Should().Equal("step-back", "step-front");
        route.Single(s => s.Id == "qa").After.Should().Equal("review", "qa-plan");
        // Presence — по образцу full-cycle: съёмные те же роли (design, qa) плюс своя ветка
        // проверки плана, несъёмные (step/final/merge) — всегда «on»; интервью (v2) — optional
        preset.Stages.Select(s => (s.Id ?? s.Role, s.Presence)).Should().Equal(
            ("interview", "optional"), ("cut", "on"), ("design", "optional"), ("plan", "on"), ("qa-plan", "optional"),
            ("step-back", "on"), ("step-front", "on"), ("review", "on"), ("qa", "optional"),
            ("final", "on"), ("merge", "on"));
        // линии — только у step и разные: иначе StageFor не выбрал бы этап по линии задачи
        route.Where(s => s.Role == TaskRoles.Step).Select(s => (s.Id, s.Lane)).Should()
            .Equal(("step-back", "back"), ("step-front", "front"));
        // специальность ветки проверки плана — тестировщик (разрез 2 §1.10)
        preset.Stages.Single(s => s.Id == "qa-plan").Specialty.Should().Be(PersonaSpecialty.Tester);

        // G7 (a5d0c76e): qa-plan и qa делят роль — в пресете у каждого своё имя, и Resolve
        // копирует его в подтверждённый маршрут (заморозка рядом с Id/Role/Lane).
        preset.Stages.Single(s => s.Id == "qa-plan").Title.Should().Be("Проверка плана");
        preset.Stages.Single(s => s.Id == "qa").Title.Should().Be("Проверка");
        route.Single(s => s.Id == "qa-plan").Title.Should().Be("Проверка плана");
        route.Single(s => s.Id == "qa").Title.Should().Be("Проверка");
        route.Single(s => s.Id == "review").Title.Should().BeNull(
            "у этапа без имени в пресете Title нет — он не выдумывается проекцией");
    }

    // G5: сброс parallel-cycle идёт тем же путём, что у full-cycle/fast-track (B1b):
    // правка → Save → ResetBuiltIn → граф кода, Version +1.
    [Fact]
    public void ResetBuiltIn_ПараллельныйЦикл_ВозвращаетГрафКода()
    {
        var store = NewStore();
        var preset = store.List().Single(e => e.Template.BuiltInKey == "parallel-cycle").Template;
        preset.Stages.Single(s => s.Id == "qa").Presence = WorkflowStagePresence.On; // правка: общий QA обязателен
        var edited = store.Save(preset, WorkflowTemplateScope.Global);
        edited.Version.Should().Be(3); // пресет v2 (Version=2) → правка → 3
        edited.Stages.Single(s => s.Id == "qa").Presence.Should().Be("on");

        var reset = store.ResetBuiltIn(WorkflowTemplateStore.ParallelCycleKey);

        reset.Version.Should().Be(4);
        reset.Should().BeEquivalentTo(
            WorkflowTemplateStore.BuiltInPreset(WorkflowTemplateStore.ParallelCycleKey),
            opt => opt.Excluding(t => t.Version));
        var fromFile = NewStore().Get(reset.Id, WorkflowTemplateScope.Global)!;
        fromFile.Version.Should().Be(4);
        fromFile.Stages.Single(s => s.Id == "qa").Presence.Should().Be("optional");
        fromFile.Stages.Single(s => s.Id == "step-front").After.Should().Equal("plan");
        fromFile.Stages.Single(s => s.Id == "qa-plan").Specialty.Should().Be(PersonaSpecialty.Tester);
    }

    // Конкурентность G5: сброс встроенного и сохранение своего шаблона одновременно. Один лок
    // стора сериализует обе правки — в файле остаются обе; без лока последний снимок стёр бы
    // одну из них (мутация — в отчёте задачи).
    [Fact]
    public async Task Reset_ПараллельноССохранением_ОбаШаблонаЦелы()
    {
        var store = NewStore();
        var own = store.Save(Custom("свой"), WorkflowTemplateScope.Global);
        using var barrier = new Barrier(2);

        var resetting = Task.Run(() =>
        {
            barrier.SignalAndWait();
            return store.ResetBuiltIn(WorkflowTemplateStore.ParallelCycleKey);
        });
        var saving = Task.Run(() =>
        {
            var copy = store.Get(own.Id, WorkflowTemplateScope.Global)!;
            copy.Name = "правка";
            barrier.SignalAndWait();
            return store.Save(copy, WorkflowTemplateScope.Global);
        });

        var reset = await resetting;
        var saved = await saving;

        reset.Version.Should().Be(3); // пресет v2 (Version=2) → сброс → 3
        saved.Version.Should().Be(2);

        var after = NewStore();
        var preset = after.Get(WorkflowTemplateStore.BuiltInPreset(WorkflowTemplateStore.ParallelCycleKey).Id,
            WorkflowTemplateScope.Global)!;
        preset.Version.Should().Be(3, "сброс применён к файлу");
        preset.Stages.Should().HaveCount(11); // v2: + этап интервью
        after.Get(own.Id, WorkflowTemplateScope.Global)!.Name.Should().Be("правка", "сохранение применено к файлу");
        Directory.GetFiles(_dir, "*.tmp").Should().BeEmpty();
    }

    [Fact]
    public void Get_List_ОтдаютКопии_ПравкаКопииСторНеМеняет()
    {
        var store = NewStore();
        var saved = store.Save(Custom("исходное"), WorkflowTemplateScope.Global);

        var got = store.Get(saved.Id, WorkflowTemplateScope.Global)!;
        got.Name = "испорчено";
        got.Stages.Clear();
        store.List().Select(e => e.Template).Single(t => t.Id == saved.Id).Stages.Should().NotBeEmpty();
        store.Get(saved.Id, WorkflowTemplateScope.Global)!.Name.Should().Be("исходное");
    }

    [Fact]
    public void БитыйФайл_УходитВCorrupt_СторПоднимаетсяНаПресетах()
    {
        File.WriteAllText(FilePath, "{ это не json");

        var store = NewStore();

        store.List().Select(e => e.Template.BuiltInKey).Should().Equal("full-cycle", "fast-track", "parallel-cycle", "team");
        Directory.GetFiles(_dir, "*.corrupt-*.bak").Should().HaveCount(1);
    }

    [Fact]
    public void ПроектныйШаблон_BasedOnСохраняется_ВиденТолькоСвоемуПроекту()
    {
        var store = NewStore();
        var t = Custom("форк");
        t.BasedOn = new WorkflowTemplateRef { TemplateId = "builtin-full-cycle", Version = 1 };

        var saved = store.Save(t, WorkflowTemplateScope.Project, "p1");

        saved.BasedOn.Should().BeEquivalentTo(new WorkflowTemplateRef { TemplateId = "builtin-full-cycle", Version = 1 });
        store.List("p1").Count(e => e.Scope == WorkflowTemplateScope.Project).Should().Be(1);
        store.List("p2").Count(e => e.Scope == WorkflowTemplateScope.Project).Should().Be(0); // пустая коллекция
        store.List().Count(e => e.Scope == WorkflowTemplateScope.Project).Should().Be(0);
        store.Get(saved.Id, WorkflowTemplateScope.Global).Should().BeNull();
        Fail(() => store.Save(Custom(), WorkflowTemplateScope.Project, null)).Kind.Should().Be(WorkflowTemplateErrorKind.Validation);
        NewStore().Get(saved.Id, WorkflowTemplateScope.Project, "p1")!.BasedOn!.TemplateId.Should().Be("builtin-full-cycle");
    }

    // Пометка «предпочитать форк по умолчанию» — признак проектного шаблона: сохраняется у
    // проектного и сбрасывается у глобального (пометка глобального правила бы всех).
    [Fact]
    public void ПометкаПредпочтения_ПроектныйСохраняется_ГлобальныйСбрасывается()
    {
        var store = NewStore();
        var fork = Custom("форк");
        fork.PreferForNewFeatures = true;

        store.Save(fork, WorkflowTemplateScope.Project, "p1").PreferForNewFeatures.Should().BeTrue();
        NewStore().Get(fork.Id, WorkflowTemplateScope.Project, "p1")!.PreferForNewFeatures.Should().BeTrue(
            "признак лежит в файле и переживает перезапуск");

        var global = Custom("глобальный");
        global.PreferForNewFeatures = true;
        store.Save(global, WorkflowTemplateScope.Global).PreferForNewFeatures.Should().BeFalse(
            "у глобального шаблона пометки нет — стор её сбрасывает");
    }

    // И4 (часть): сохранение шаблона не трогает tasks.json.
    [Fact]
    public void Save_НеТрогаетTasksJson()
    {
        var tasksPath = Path.Combine(_dir, "tasks.json");
        File.WriteAllText(tasksPath, "[{\"id\":\"t1\"}]");
        var before = Convert.ToHexString(SHA256.HashData(File.ReadAllBytes(tasksPath)));
        var writtenBefore = File.GetLastWriteTimeUtc(tasksPath);

        var store = NewStore();
        var t = store.Save(Custom(), WorkflowTemplateScope.Global);
        store.Save(t, WorkflowTemplateScope.Global);
        store.ResetBuiltIn("full-cycle");
        store.Delete(t.Id, WorkflowTemplateScope.Global);

        Convert.ToHexString(SHA256.HashData(File.ReadAllBytes(tasksPath))).Should().Be(before);
        File.GetLastWriteTimeUtc(tasksPath).Should().Be(writtenBefore);
    }

    // ─── Пресеты v2 и обновление копий (разрез d605d245 §1.6–1.7) ──────────────

    // Файл стора с кодовой v1 full-cycle (до интерактивных этапов): пишется руками,
    // стор при загрузке должен обновить нетронутую копию до v2, правленую — оставить.
    private void WriteV1File(bool editDesign = false, string? name = null, string? description = null)
    {
        var v1 = new WorkflowTemplate
        {
            Id = "builtin-full-cycle",
            Name = name ?? "Полный цикл",
            Description = description ?? "Все этапы конвейера: нарезка, дизайн и QA — по необходимости.",
            Version = 1,
            BuiltInKey = "full-cycle",
            Stages =
            [
                new WorkflowStage { Role = TaskRoles.Cut, Presence = WorkflowStagePresence.On },
                new WorkflowStage { Role = TaskRoles.Design, Presence = WorkflowStagePresence.Optional },
                new WorkflowStage { Role = TaskRoles.Plan, Presence = WorkflowStagePresence.On },
                new WorkflowStage { Role = TaskRoles.Step, Presence = WorkflowStagePresence.On },
                new WorkflowStage { Role = TaskRoles.Review, Presence = WorkflowStagePresence.On },
                new WorkflowStage { Role = TaskRoles.Qa, Presence = WorkflowStagePresence.Optional },
                new WorkflowStage { Role = TaskRoles.Final, Presence = WorkflowStagePresence.On },
                new WorkflowStage { Role = TaskRoles.Merge, Presence = WorkflowStagePresence.On },
            ],
        };
        if (editDesign)
            v1.Stages.Single(s => s.Role == TaskRoles.Design).Presence = WorkflowStagePresence.On;
        var file = new WorkflowTemplateFile { Version = 1, Global = [v1] };
        File.WriteAllText(FilePath, JsonSerializer.Serialize(file));
    }

    // Пресеты v2 по таблице §1.6 разреза: interview у всех пресетов, атрибуты
    // Show/Approval/Executor — у интерактивных ролей; согласование по умолчанию только у штаба.
    [Fact]
    public void Пресеты_V2_ПоТаблице()
    {
        var team = WorkflowTemplateStore.BuiltInPreset(WorkflowTemplateStore.TeamKey);
        var teamInterview = team.Stages.Single(s => s.Role == TaskRoles.Interview);
        teamInterview.Presence.Should().Be(WorkflowStagePresence.Optional);
        teamInterview.Show.Should().BeTrue();
        teamInterview.Approval.Should().BeFalse();
        var teamPlan = team.Stages.Single(s => s.Role == TaskRoles.Plan);
        teamPlan.Presence.Should().Be(WorkflowStagePresence.On);
        teamPlan.Show.Should().BeTrue();
        teamPlan.Approval.Should().BeTrue("план штаба — единственное согласование по умолчанию");
        teamPlan.Executor.Should().Be(WorkflowStageExecutors.Staff);
        team.Stages.Should().NotContain(s => s.Role == TaskRoles.Design);

        foreach (var key in new[] { WorkflowTemplateStore.FullCycleKey, WorkflowTemplateStore.ParallelCycleKey })
        {
            var t = WorkflowTemplateStore.BuiltInPreset(key);
            var interview = t.Stages.Single(s => s.Role == TaskRoles.Interview);
            interview.Presence.Should().Be(WorkflowStagePresence.Optional, key);
            interview.Show.Should().BeTrue(key);
            interview.Approval.Should().BeFalse(key);
            var plan = t.Stages.Single(s => s.Role == TaskRoles.Plan);
            plan.Presence.Should().Be(WorkflowStagePresence.On, key);
            plan.Show.Should().BeTrue(key);
            plan.Approval.Should().BeFalse("согласование по умолчанию только у штаб-фичи", key);
            plan.Executor.Should().BeNull("дефолт резолвера — task у нештабной фичи", key);
            var design = t.Stages.Single(s => s.Role == TaskRoles.Design);
            design.Presence.Should().Be(WorkflowStagePresence.Optional, key);
            design.Show.Should().BeTrue(key);
            design.Approval.Should().BeFalse(key);
        }

        var fast = WorkflowTemplateStore.BuiltInPreset(WorkflowTemplateStore.FastTrackKey);
        fast.Stages.Single(s => s.Role == TaskRoles.Interview).Presence
            .Should().Be(WorkflowStagePresence.Off, "у fast-track интервью выключено");
        var fastPlan = fast.Stages.Single(s => s.Role == TaskRoles.Plan);
        fastPlan.Presence.Should().Be(WorkflowStagePresence.Optional);
        fastPlan.Show.Should().BeFalse("план без показа");
        fast.Stages.Single(s => s.Role == TaskRoles.Design).Presence
            .Should().Be(WorkflowStagePresence.Off);
    }

    // Нетронутая копия v1 обновляется до v2 на месте; правленая остаётся и помечается
    // «Доступно обновление» (DiffFromPreset > 0), сброс — ResetBuiltIn.
    // Мутация «обновлять любую копию» краснит этот тест и EnsureBuiltIns_ДваПрогона_ОднаV2.
    [Fact]
    public void EnsureBuiltIns_ПравленаяКопияНеЗатирается()
    {
        WriteV1File();
        var store = NewStore();
        var upgraded = store.Get("builtin-full-cycle", WorkflowTemplateScope.Global)!;
        upgraded.Version.Should().Be(2, "нетронутая копия v1 → v2 (Version 1→2)");
        upgraded.Stages.Should().Contain(s => s.Role == TaskRoles.Interview);
        WorkflowTemplateMeta.DiffFromPreset(upgraded).Should().Be(0, "копия совпадает с кодовой v2");

        WriteV1File(editDesign: true);
        var editedStore = NewStore();
        var edited = editedStore.Get("builtin-full-cycle", WorkflowTemplateScope.Global)!;
        edited.Version.Should().Be(1, "правленая копия не обновляется");
        edited.Stages.Should().NotContain(s => s.Role == TaskRoles.Interview);
        edited.Stages.Single(s => s.Role == TaskRoles.Design).Presence
            .Should().Be(WorkflowStagePresence.On, "правка админа сохранена");
        WorkflowTemplateMeta.DiffFromPreset(edited).Should().BeGreaterThan(0,
            "в редакторе «Доступно обновление»");

        var reset = editedStore.ResetBuiltIn(WorkflowTemplateStore.FullCycleKey);
        reset.Version.Should().Be(2);
        reset.Stages.Should().Contain(s => s.Role == TaskRoles.Interview);
    }

    // Доработка P2-1, пункт 3 (находка R-P2-1 M3): админ переименовал встроенный шаблон или
    // поправил описание, не трогая этапы — копия считается правленой и при обновлении v1→v2
    // НЕ заменяется (сравнение одних этапов затирало бы имя молча). Мутация «вернуть стор на
    // SameStages» краснит этот тест.
    [Fact]
    public void EnsureBuiltIns_КопияСПравкойИмениИлиОписания_НеЗатирается()
    {
        WriteV1File(name: "Полный цикл (наш)");
        var renamed = NewStore().Get("builtin-full-cycle", WorkflowTemplateScope.Global)!;
        renamed.Version.Should().Be(1, "копия с изменённым только именем не обновляется");
        renamed.Name.Should().Be("Полный цикл (наш)", "имя админа сохранено");
        renamed.Stages.Should().NotContain(s => s.Role == TaskRoles.Interview);

        WriteV1File(description: "Своё описание конвейера.");
        var redescription = NewStore().Get("builtin-full-cycle", WorkflowTemplateScope.Global)!;
        redescription.Version.Should().Be(1, "копия с изменённым только описанием не обновляется");
        redescription.Description.Should().Be("Своё описание конвейера.");
        redescription.Stages.Should().NotContain(s => s.Role == TaskRoles.Interview);

        // Нетронутая v1 обновляется как прежде — вторая половина инварианта.
        WriteV1File();
        var fresh = NewStore().Get("builtin-full-cycle", WorkflowTemplateScope.Global)!;
        fresh.Version.Should().Be(2);
        fresh.Name.Should().Be("Полный цикл");
        fresh.Stages.Should().Contain(s => s.Role == TaskRoles.Interview);
    }

    // Конкурентность: два старта сервера на одном файле не дают двух v2 и не перезаписывают
    // правку админа. Повторный прогон идемпотентен: v2-копия уже не совпадает с v1.
    [Fact]
    public void EnsureBuiltIns_ДваПрогона_ОднаV2()
    {
        WriteV1File();

        // Первый прогон: загрузка обновляет копию в памяти; сохранение фиксирует v2 на диске.
        var store1 = NewStore();
        store1.Save(Custom("правка"), WorkflowTemplateScope.Global);

        // Второй прогон на том же файле: копия уже v2 — повторного обновления нет
        // (Version не растёт, interview не дублируется, копия одна).
        var store2 = NewStore();
        var again = store2.Get("builtin-full-cycle", WorkflowTemplateScope.Global)!;
        again.Version.Should().Be(2, "v2 не обновляется повторно");
        again.Stages.Count(s => s.Role == TaskRoles.Interview).Should().Be(1);
        store2.List().Count(e => e.Template.BuiltInKey == "full-cycle").Should().Be(1);
    }

    // ─── «Оркестратору после доклада» (фича 446f75cc, разрез f7f0b82b §2.1) ──────

    // Нормализация Save: края обрезаются, пустая строка → null (null не записывается —
    // WhenWritingNull; формат старых записей и бэкапа не меняется).
    [Fact]
    public void OnReportPrompt_Save_ТримПустоеВNull()
    {
        var tpl = Custom();
        tpl.Stages[0].OnReportPrompt = "  текст подсказки  ";
        tpl.Stages[1].OnReportPrompt = "   ";

        var saved = NewStore().Save(tpl, WorkflowTemplateScope.Global);

        saved.Stages[0].OnReportPrompt.Should().Be("текст подсказки");
        saved.Stages[1].OnReportPrompt.Should().BeNull("пустая строка → null");
    }

    [Fact]
    public void OnReportPrompt_NullВФайлНеПишется()
    {
        NewStore().Save(Custom(), WorkflowTemplateScope.Global);

        File.ReadAllText(FilePath).Should().NotContain("onReportPrompt");
    }

    [Fact]
    public void OnReportPrompt_ЗначениеЧитаетсяОбратно()
    {
        var tpl = Custom();
        tpl.Stages[0].OnReportPrompt = "текст";
        var id = NewStore().Save(tpl, WorkflowTemplateScope.Global).Id;

        NewStore().Get(id, WorkflowTemplateScope.Global)!
            .Stages[0].OnReportPrompt.Should().Be("текст");
    }

    // Сквозной путь сохранения (вердикт Ники 7e46dc67): длина меряется после Trim, поэтому
    // 600 знаков с краевым пробелом/переносом сохраняются (без 400, который давал UI-фронт
    // как «можно сохранить») и читаются обратно уже триммятыми — ровно то, что показал фронт.
    [Fact]
    public void OnReportPrompt_600ЗнаковСКраевымМусором_СохраняетсяИЧитаетсяТриммятым()
    {
        var tpl = Custom();
        tpl.Stages[0].OnReportPrompt = " \n " + new string('т', WorkflowRules.OnReportPromptLimit) + " \n ";

        var id = NewStore().Save(tpl, WorkflowTemplateScope.Global).Id;

        NewStore().Get(id, WorkflowTemplateScope.Global)!.Stages[0].OnReportPrompt
            .Should().Be(new string('т', WorkflowRules.OnReportPromptLimit),
                "прочиталось ровно 600 знаков после trim — как насчитал фронт");
    }

    // Встроенные пресеты v1 — без текста (null): тексты по умолчанию только после пилота,
    // отдельным решением (разрез f7f0b82b §2.1).
    [Fact]
    public void ВстроенныеПресеты_OnReportPromptНеЗадан()
    {
        foreach (var e in NewStore().List())
            e.Template.Stages.Should().OnlyContain(s => s.OnReportPrompt == null, e.Template.Id);
    }

    // Копия v1 с текстом этапа НЕ совпадает с кодовой v1 (поле вошло в Canonical и
    // PresetV1Of): EnsureBuiltIns не заменяет её на v2 и не теряет текст молча.
    [Fact]
    public void EnsureBuiltIns_КопияV1STекстомЭтапа_НеПеретирается()
    {
        WriteV1FileWithHint();

        var t = NewStore().Get("builtin-full-cycle", WorkflowTemplateScope.Global)!;

        t.Version.Should().Be(1, "правленая копия не обновляется автоматически");
        t.Stages.Single(s => s.Role == TaskRoles.Step).OnReportPrompt
            .Should().Be("текст администратора", "поле вошло в сравнение v1 — текст сохранён");
    }

    // Файл стора с кодовой v1 full-cycle и текстом этапа у шага: тот же приём, что у
    // WriteV1File, но правка именно в новом поле.
    private void WriteV1FileWithHint()
    {
        var v1 = new WorkflowTemplate
        {
            Id = "builtin-full-cycle",
            Name = "Полный цикл",
            Description = "Все этапы конвейера: нарезка, дизайн и QA — по необходимости.",
            Version = 1,
            BuiltInKey = "full-cycle",
            Stages =
            [
                new WorkflowStage { Role = TaskRoles.Cut, Presence = WorkflowStagePresence.On },
                new WorkflowStage { Role = TaskRoles.Design, Presence = WorkflowStagePresence.Optional },
                new WorkflowStage { Role = TaskRoles.Plan, Presence = WorkflowStagePresence.On },
                new WorkflowStage
                {
                    Role = TaskRoles.Step, Presence = WorkflowStagePresence.On,
                    OnReportPrompt = "текст администратора",
                },
                new WorkflowStage { Role = TaskRoles.Review, Presence = WorkflowStagePresence.On },
                new WorkflowStage { Role = TaskRoles.Qa, Presence = WorkflowStagePresence.Optional },
                new WorkflowStage { Role = TaskRoles.Final, Presence = WorkflowStagePresence.On },
                new WorkflowStage { Role = TaskRoles.Merge, Presence = WorkflowStagePresence.On },
            ],
        };
        File.WriteAllText(FilePath, JsonSerializer.Serialize(new WorkflowTemplateFile { Version = 1, Global = [v1] }));
    }

    // ─── Варианты по исходам доклада (продолжение фичи 446f75cc, контракт v1 §1, §4) ───

    // Шаблон с вариантами у этапа step: ЗНАЧЕНИЯ ЧИСТЫЕ — детали нормализации (трим,
    // пробельные записи, {} → null) закрепляет один Варианты_СохраняютсяИПеречитываются…,
    // остальные тесты класса на ней не зависят (мутация «пропустить нормализацию словаря»
    // красит ровно этот тест).
    private static WorkflowTemplate OutcomesTemplate()
    {
        var t = Custom("варианты");
        t.Stages[0].OnReportPromptsByOutcome = new()
        {
            [WorkflowRules.OutcomeDone] = "сдан шаг",
            [WorkflowRules.OutcomeReworkDone] = "сдана доработка",
        };
        return t;
    }

    // c1 (контракт v1 §1, §4): сохранение и перечитывание. Этап step с done=«А» и
    // rework_done=«Б» переживает файл новым экземпляром стора; словарь равен при любом
    // порядке ключей; пробельные значения триммятся, пробельная запись убирается; пустой
    // объект → null и ключа в файле нет; шаблон без поля сериализуется без следа поля
    // (WhenWritingNull — байт-в-байт как до правки: свойство просто отсутствует в JSON).
    // Мутация «пропустить нормализацию словаря в Normalize» красит ровно этот тест.
    [Fact]
    public void Варианты_СохраняютсяИПеречитываются_ПорядокКлючейНеВажен()
    {
        var store = NewStore();

        // (a) Round-trip и независимость от порядка ключей: два шаблона — один словарь
        // в разном порядке вставки — перечитываются одинаковыми словарями.
        var first = Custom("порядок 1");
        first.Stages[0].OnReportPromptsByOutcome = new()
        {
            [WorkflowRules.OutcomeDone] = "А",
            [WorkflowRules.OutcomeReworkDone] = "Б",
        };
        var second = Custom("порядок 2");
        second.Stages[0].OnReportPromptsByOutcome = new()
        {
            [WorkflowRules.OutcomeReworkDone] = "Б",
            [WorkflowRules.OutcomeDone] = "А",
        };
        var id1 = store.Save(first, WorkflowTemplateScope.Global).Id;
        var id2 = store.Save(second, WorkflowTemplateScope.Global).Id;

        var fresh = NewStore();
        var dict1 = fresh.Get(id1, WorkflowTemplateScope.Global)!.Stages[0].OnReportPromptsByOutcome;
        var dict2 = fresh.Get(id2, WorkflowTemplateScope.Global)!.Stages[0].OnReportPromptsByOutcome;
        dict1.Should().NotBeNull();
        dict1!["done"].Should().Be("А");
        dict1["rework_done"].Should().Be("Б", "словарь переживает перезапуск стора");
        dict2.Should().NotBeNull();
        dict2!["done"].Should().Be("А");
        dict2["rework_done"].Should().Be("Б", "порядок ключей в JSON не значим (контракт v1 §1)");

        // (b) Пробельное значение триммитится, пробельная запись убирается.
        var messy = Custom("краевой мусор");
        messy.Stages[0].OnReportPromptsByOutcome = new()
        {
            [WorkflowRules.OutcomeDone] = "  А  ",
            [WorkflowRules.OutcomeReworkDone] = "   ",
        };
        var savedMessy = store.Save(messy, WorkflowTemplateScope.Global);
        var messyDict = savedMessy.Stages[0].OnReportPromptsByOutcome;
        messyDict.Should().NotBeNull().And.HaveCount(1, "пробельная запись убирается (контракт v1 §1)");
        messyDict!["done"].Should().Be("А", "значение триммитится");

        // (c) Пустой объект → null; ключ в файле отсутствует (отдельный файл — в этом
        // уже есть записи с заполненным словарём из (a)/(b)).
        var clearPath = Path.Combine(_dir, "clear.json");
        var clearStore = new WorkflowTemplateStore(clearPath);
        var clear = Custom("очистка");
        clear.Stages[0].OnReportPromptsByOutcome = new Dictionary<string, string>();
        var clearId = clearStore.Save(clear, WorkflowTemplateScope.Global).Id;

        File.ReadAllText(clearPath).Should().NotContain("ReportPromptsByOutcome",
            "пустой объект сводится в null, null не пишется (WhenWritingNull) — ключа в файле нет");
        clearStore.Get(clearId, WorkflowTemplateScope.Global)!.Stages[0]
            .OnReportPromptsByOutcome.Should().BeNull("пустой объект — явная очистка → null");

        // (d) Шаблон без поля: ни следа поля в файле — сериализация байт-в-байт как до
        // правки (свойство отсутствует, формат старых записей и бэкапа не меняется).
        var plainPath = Path.Combine(_dir, "plain.json");
        var plainStore = new WorkflowTemplateStore(plainPath);
        var plainId = plainStore.Save(Custom("без поля"), WorkflowTemplateScope.Global).Id;

        File.ReadAllText(plainPath).Should().NotContain("ReportPromptsByOutcome",
            "шаблон без поля сериализуется без следа нового свойства (WhenWritingNull)");
        plainStore.Get(plainId, WorkflowTemplateScope.Global)!.Stages[0]
            .OnReportPromptsByOutcome.Should().BeNull("перечитывается как «поле не задано»");
    }

    // Явная очистка «{}» — последнее слово: после очистки сохранение старым клиентом
    // (поле отсутствует) варианты не воскрешает. Точный null после нормализации закреплён
    // в Варианты_СохраняютсяИПеречитываются_ПорядокКлючейНеВажен.
    [Fact]
    public void Save_ВариантыИсходов_ПустойОбъектОчисткаINеВоскресает()
    {
        var store = NewStore();
        var v1 = store.Save(OutcomesTemplate(), WorkflowTemplateScope.Global);

        var clear = store.Get(v1.Id, WorkflowTemplateScope.Global)!;
        clear.Stages[0].OnReportPromptsByOutcome = new Dictionary<string, string>();
        var v2 = store.Save(clear, WorkflowTemplateScope.Global, expectedVersion: 1);
        v2.Stages[0].OnReportPromptsByOutcome.Should().BeNullOrEmpty("пустой объект — явная очистка");

        // После очистки сохранение старым клиентом (поле отсутствует) варианты не воскрешает:
        // в current их уже нет — восстанавливать нечего.
        var old = store.Get(v2.Id, WorkflowTemplateScope.Global)!;
        old.Name = "правка без поля";
        var v3 = store.Save(old, WorkflowTemplateScope.Global, expectedVersion: 2);
        v3.Stages[0].OnReportPromptsByOutcome.Should().BeNullOrEmpty("очистка не воскресает после чужого сохранения");
    }

    // PUT без поля при том же id (роль и режим те же) сохраняет прежние варианты этапа
    // (контракт v1 §4); значение переживает перезапуск стора.
    [Fact]
    public void Save_ВариантыИсходовСтарымКлиентом_ПолеОтсутствует_СохраняетПрежние()
    {
        var store = NewStore();
        var v1 = store.Save(OutcomesTemplate(), WorkflowTemplateScope.Global);

        // Тело старого клиента: поля нет (null), правка только имени.
        var old = store.Get(v1.Id, WorkflowTemplateScope.Global)!;
        old.Name = "правка без поля";
        old.Stages[0].OnReportPromptsByOutcome = null;
        var v2 = store.Save(old, WorkflowTemplateScope.Global, expectedVersion: 1);

        v2.Version.Should().Be(2);
        var restored = v2.Stages[0].OnReportPromptsByOutcome;
        restored.Should().NotBeNull("поле отсутствует — прежние варианты сохраняются (контракт v1 §4)");
        restored!["done"].Should().Be("сдан шаг");
        restored["rework_done"].Should().Be("сдана доработка");

        var reread = NewStore().Get(v2.Id, WorkflowTemplateScope.Global)!.Stages[0].OnReportPromptsByOutcome;
        reread!["done"].Should().Be("сдан шаг", "переживает перезапуск стора");
    }

    // Смена роли или режима поиска при отсутствии поля: прежние варианты восстанавливаются
    // по id и проверяются с НОВОЙ ролью/режимом — несовместимый ключ → отказ Validation
    // до записи, файл не изменён (контракт v1 §4, §8.1: «несовместимые ключи при
    // отсутствии поля → 400, а не тихая потеря»).
    [Fact]
    public void Save_ВариантыИсходовСменаРолиИлиРежима_НесовместимыеКлючиОтказ()
    {
        var store = NewStore();

        // Этап: поиск-ревью (NoVerdict=true) с ключом search.
        var tpl = Custom("поиск-ревью");
        tpl.Stages[0] = new WorkflowStage
        {
            Id = "review", Role = TaskRoles.Review, NoVerdict = true,
            OnReportPromptsByOutcome = new() { [WorkflowRules.OutcomeSearch] = "нашёл" },
        };
        var v1 = store.Save(tpl, WorkflowTemplateScope.Global);
        var before = File.ReadAllText(FilePath);

        // Смена режима: тело — режим вердиктов (NoVerdict снят), поле отсутствует.
        // Восстановленный ключ «search» несовместим с режимом вердиктов.
        var flip = store.Get(v1.Id, WorkflowTemplateScope.Global)!;
        flip.Stages.Single(s => s.Id == "review").NoVerdict = null;
        flip.Stages.Single(s => s.Id == "review").OnReportPromptsByOutcome = null;

        var ex = Fail(() => store.Save(flip, WorkflowTemplateScope.Global, expectedVersion: 1));

        ex.Kind.Should().Be(WorkflowTemplateErrorKind.Validation);
        ex.Message.Should().Contain(WorkflowRules.OutcomeSearch).And.Contain("не допустим",
            "несовместимый ключ — 400, а не тихая потеря (контракт §8.1)");
        File.ReadAllText(FilePath).Should().Be(before, "отказ до записи");

        // Смена роли: тот же id переходит в qa — ключ «search» несовместим и с qa.
        var toQa = store.Get(v1.Id, WorkflowTemplateScope.Global)!;
        toQa.Stages.Single(s => s.Id == "review").Role = TaskRoles.Qa;
        toQa.Stages.Single(s => s.Id == "review").NoVerdict = null; // NoVerdict — только у review
        toQa.Stages.Single(s => s.Id == "review").OnReportPromptsByOutcome = null;

        var ex2 = Fail(() => store.Save(toQa, WorkflowTemplateScope.Global, expectedVersion: 1));

        ex2.Kind.Should().Be(WorkflowTemplateErrorKind.Validation);
        ex2.Message.Should().Contain(WorkflowRules.OutcomeSearch);
        File.ReadAllText(FilePath).Should().Be(before, "отказ до записи");
    }

    // После восстановления — та же валидация (контракт v1 §4): файл, записанный руками,
    // с ключом не для роли review — 400 с меткой этапа, файл не тронут.
    [Fact]
    public void Save_ВариантыИсходовВосстановление_НесовместимыйКлюч_ОтказДоЗаписи()
    {
        var file = new WorkflowTemplateFile
        {
            Version = 1,
            Global =
            [
                new WorkflowTemplate
                {
                    Id = "manual-tpl", Name = "ручной", Version = 1,
                    Stages =
                    [
                        new WorkflowStage
                        {
                            Role = TaskRoles.Review,
                            OnReportPromptsByOutcome = new() { ["done"] = "текст" },
                        },
                        new WorkflowStage { Role = TaskRoles.Final },
                        new WorkflowStage { Role = TaskRoles.Merge },
                    ],
                },
            ],
        };
        File.WriteAllText(FilePath, JsonSerializer.Serialize(file));
        var store = NewStore();
        var before = File.ReadAllText(FilePath);

        var body = store.Get("manual-tpl", WorkflowTemplateScope.Global)!;
        body.Stages[0].OnReportPromptsByOutcome = null; // старый клиент: поля нет
        body.Name = "правка";

        var ex = Fail(() => store.Save(body, WorkflowTemplateScope.Global, expectedVersion: 1));

        ex.Kind.Should().Be(WorkflowTemplateErrorKind.Validation);
        ex.Message.Should().Contain("не допустим").And.Contain(TaskRoles.Review,
            "восстановленный ключ несовместим с ролью — 400, а не тихая потеря");
        File.ReadAllText(FilePath).Should().Be(before, "отказ до записи");
    }

    // Конкурентность (контракт v1 §4, сценарий c3 карточки): шов после чтения current
    // (PostReadCurrentHook, по образцу TaskExecutionService.ReportHintPostSendHook). Поток A —
    // PUT без поля (сохранение вариантов) — остановлен на шве сразу после чтения current;
    // поток B шлёт явный «{}» (очистку) и встаёт в очередь за лока A: чтение current,
    // восстановление, Validate и Commit — одна секция под _lock, до освобождения A B ни
    // current не прочитает, ни запишет. A отпущен: сохраняет варианты (current = v1) и
    // записывает; затем B читает уже записанное состояние, очищает и записывает — последнее
    // слово за очисткой, в итоге вариантов нет.
    // Мутация «читать current до лока» красит ровно этот тест: A читает устаревший current
    // (с вариантами) вне лока и завершается вторым — варианты оживают после очистки B.
    [Fact]
    public async Task Варианты_Гонка_ОчисткаНеВоскресает()
    {
        var store = NewStore();
        var v1 = store.Save(OutcomesTemplate(), WorkflowTemplateScope.Global);

        // Тела готовятся до шва: Get тоже берёт лок.
        var bodyA = store.Get(v1.Id, WorkflowTemplateScope.Global)!; // поля нет — сохранить варианты
        bodyA.Name = "A без поля";
        var bodyB = store.Get(v1.Id, WorkflowTemplateScope.Global)!; // явный {} — очистка
        bodyB.Name = "B очистка";
        bodyB.Stages[0].OnReportPromptsByOutcome = new Dictionary<string, string>();

        // Шов: первый вызов (поток A) останавливается; последующие (поток B — после взятия
        // лока) проходят сразу.
        var calls = 0;
        var reachedSeam = new ManualResetEventSlim(false);
        var releaseSeam = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        store.PostReadCurrentHook = () =>
        {
            if (Interlocked.Increment(ref calls) == 1)
            {
                reachedSeam.Set();
                return releaseSeam.Task;
            }
            return Task.CompletedTask;
        };

        var saveA = Task.Run(() => store.Save(bodyA, WorkflowTemplateScope.Global));
        reachedSeam.Wait(TimeSpan.FromSeconds(10)).Should().BeTrue("поток A должен дойти до шва");

        var saveB = Task.Run(() => store.Save(bodyB, WorkflowTemplateScope.Global));
        // Под мутацией B завершается, не дожидаясь лока A (current прочитан вне лока) —
        // даём ему это окно и ловим его завершением; при верном коде B стоит на _lock до
        // освобождения A, и 500 мс просто истекают, ничего не ломая.
        await Task.WhenAny(saveB, Task.Delay(500));

        releaseSeam.SetResult(); // A отпущен: восстанавливает варианты (current = v1) и записывает
        var results = await Task.WhenAll(saveA, saveB);

        results.Should().OnlyContain(r => r.Version == 2 || r.Version == 3,
            "оба сохранения прошли: без expectedVersion — правка поверх последнего состояния");
        var final = NewStore().Get(v1.Id, WorkflowTemplateScope.Global)!;
        final.Version.Should().Be(3, "A записал восстановление, B — очистку; очистка последняя");
        final.Name.Should().Be("B очистка");
        final.Stages[0].OnReportPromptsByOutcome.Should()
            .BeNullOrEmpty("очистка B — последнее слово, восстановление A после неё не воскресает");
        Directory.GetFiles(_dir, "*.tmp").Should().BeEmpty();
    }

    // ─── Маркер формата словарей вариантов (хвост выпуска №1 финала bef8b898) ───────────

    // Версия формата в файле на диске (не в памяти стора): Commit пишет её при каждой записи.
    // Опции — как у стора (имя свойства нечувствительно к регистру, enum — строкой), иначе
    // пресеты с Specialty в файле не десериализуются.
    private int FileVersion
    {
        get
        {
            var opts = new JsonSerializerOptions
            {
                PropertyNameCaseInsensitive = true,
                Converters = { new System.Text.Json.Serialization.JsonStringEnumConverter() },
            };
            return JsonSerializer.Deserialize<WorkflowTemplateFile>(File.ReadAllText(FilePath), opts)!.Version;
        }
    }

    // Запись без словаря не поднимает маркер: файл остаётся на v1 — старый бинарник
    // пишет как прежде (в файле нет защищаемых данных, отказ ему не нужен).
    [Fact]
    public void Формат_СохранениеБезСловаря_ВерсияФайлаНеРастёт()
    {
        var store = NewStore();

        var saved = store.Save(Custom("без словаря"), WorkflowTemplateScope.Global);
        store.Save(saved, WorkflowTemplateScope.Global); // повторная запись — правка имени

        FileVersion.Should().Be(WorkflowTemplateStore.FormatVersion);
    }

    // Сохранение со словарём поднимает файл до VariantFormatVersion ОДИН раз: повторное
    // сохранение с тем же словарём выше не поднимает (идемпотентность маркера). Файл v2
    // читается новым кодом, словарь переживает перезапуск стора.
    [Fact]
    public void Формат_СохранениеСоСловарём_ПодъёмОдинРазИдемпотентен()
    {
        var store = NewStore();

        var v1 = store.Save(OutcomesTemplate(), WorkflowTemplateScope.Global);
        FileVersion.Should().Be(WorkflowTemplateStore.VariantFormatVersion,
            "в файле есть словарь вариантов — старый бинарник должен увидеть «формат новее»");

        var again = store.Save(v1, WorkflowTemplateScope.Global); // тот же словарь, правка имени
        FileVersion.Should().Be(WorkflowTemplateStore.VariantFormatVersion,
            "повторное сохранение с тем же словарём маркер выше не поднимает");

        NewStore().Get(v1.Id, WorkflowTemplateScope.Global)!.Stages[0]
            .OnReportPromptsByOutcome!["done"].Should().Be("сдан шаг",
                "новый код читает файл v2 так же, как v1");
    }

    // Хвост-минор вердикта: после явной очистки ВСЕХ словарей маркер опускается до v1 —
    // защищать уже нечего, старому бинарнику можно возвращать запись (комментарий Commit).
    [Fact]
    public void Формат_ОчисткаВсеСловари_МаркерОпускаетсяДоV1()
    {
        var store = NewStore();
        var v = store.Save(OutcomesTemplate(), WorkflowTemplateScope.Global);
        FileVersion.Should().Be(WorkflowTemplateStore.VariantFormatVersion);

        // Явный {} — очистка: тело приоритетно восстановлению, после Normalize пустой словарь
        // сводится в null — в файле не остаётся ни одного словаря.
        v.Stages[0].OnReportPromptsByOutcome = new();
        store.Save(v, WorkflowTemplateScope.Global);

        FileVersion.Should().Be(WorkflowTemplateStore.FormatVersion,
            "словарей в файле не осталось — запись старому бинарнику возвращена");
    }

    // Хвост-минор вердикта: подъём маркера работает и из проектной области — HasOutcomeVariants
    // смотрит и Global, и Projects.
    [Fact]
    public void Формат_СловарьВПроектнойОбласти_ПоднимаетМаркер()
    {
        var store = NewStore();

        store.Save(OutcomesTemplate(), WorkflowTemplateScope.Project, "p1");

        FileVersion.Should().Be(WorkflowTemplateStore.VariantFormatVersion,
            "непустой словарь проектной области — файл должен защищаться от старого бинарника");
    }

    // Файл с версией выше поддерживаемой (v3 при маркере v2): новый код читает на пресетах,
    // запись отключена (Forbidden) — файл не перезаписывается.
    [Fact]
    public void Формат_ВерсияВышеПоддерживаемой_ОтказЗаписиФайлНеТронут()
    {
        var file = new WorkflowTemplateFile { Version = WorkflowTemplateStore.VariantFormatVersion + 1 };
        File.WriteAllText(FilePath, JsonSerializer.Serialize(file));
        var before = File.ReadAllText(FilePath);
        var store = NewStore();

        // Чтение не сломано: стор поднят, пресеты кода видны.
        store.List().Should().HaveCount(WorkflowTemplateStore.BuiltInKeys.Count);

        var ex = Fail(() => store.Save(Custom(), WorkflowTemplateScope.Global));

        ex.Kind.Should().Be(WorkflowTemplateErrorKind.Forbidden);
        ex.Message.Should().Contain("более новой версией", "отказ понятен: чужой формат новее");
        File.ReadAllText(FilePath).Should().Be(before, "отказ не перезаписывает файл");
    }

    // Старый файл (v1, без поля вариантов) новым кодом читается как прежде: копия v1
    // обновляется до v2, первая запись без словаря оставляет файл на v1.
    [Fact]
    public void Формат_СтарыйФайлV1_ЧитаетсяИПишетсяКакРаньше()
    {
        WriteV1File();

        var store = NewStore();
        var upgraded = store.Get("builtin-full-cycle", WorkflowTemplateScope.Global)!;
        upgraded.Version.Should().Be(2, "нетронутая копия v1 обновляется до v2");
        upgraded.Stages.Should().Contain(s => s.Role == TaskRoles.Interview);
        FileVersion.Should().Be(WorkflowTemplateStore.FormatVersion,
            "само чтение файл не переписывает");

        store.Save(Custom("правка"), WorkflowTemplateScope.Global);
        FileVersion.Should().Be(WorkflowTemplateStore.FormatVersion,
            "запись без словаря не поднимает маркер — старый файл остаётся v1");
    }

    // Рукописный файл с null-элементами внутри stages (блокер b4ca036d): Sanitize фильтрует
    // null-шаблоны, но элементы списков этапов не чистит — Commit/HasOutcomeVariants не должен
    // на них падать (инвариант Sanitize «null-элементы не роняют стор»): Save, Delete и
    // ResetBuiltIn переживают такой файл, рукописная запись перечитывается.
    [Fact]
    public void ФайлСNullВStages_ПереживаетSaveDeleteResetBuiltIn()
    {
        File.WriteAllText(FilePath, """
            {
              "version": 1,
              "global": [
                { "id": "hand1", "name": "руки первый", "stages": [null, { "role": "step", "presence": "on" }] },
                { "id": "hand2", "name": "руки второй", "stages": [null] }
              ],
              "projects": {}
            }
            """);
        var store = NewStore();

        // ResetBuiltIn: в файле ещё живёт hand2 с null-элементом — Commit не должен упасть.
        store.ResetBuiltIn(WorkflowTemplateStore.FullCycleKey).Version.Should().Be(3,
            "пресет, воткнутый EnsureBuiltIns (v2), сбрасывается с инкрементом версии");

        // Save: добавляет шаблон, null-элементы в файле остаются.
        store.Save(Custom("правка"), WorkflowTemplateScope.Global).Version.Should().Be(1);

        // Delete: удаляет hand1, но hand2 с null-элементом остаётся — Commit переживает.
        store.Delete("hand1", WorkflowTemplateScope.Global);

        NewStore().Get("hand2", WorkflowTemplateScope.Global)!.Name.Should().Be("руки второй",
            "рукописный файл пережил все три записи и перечитался");
        FileVersion.Should().Be(WorkflowTemplateStore.FormatVersion,
            "словарей в файле нет — маркер остаётся v1");
    }
}
