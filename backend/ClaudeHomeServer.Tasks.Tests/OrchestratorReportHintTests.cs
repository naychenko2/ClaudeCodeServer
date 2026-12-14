using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services.Tasks;
using FluentAssertions;
using Xunit;

namespace ClaudeHomeServer.Tasks.Tests;

// Подсказка оркестратору после доклада (фича 446f75cc, разрез f7f0b82b §1, критерии c2/c4):
// матрица роль × исход, факты только из трекера, SHA только из Pregate.Sha (И3), поисковое
// правило без severity/returned/«вердикт» (И2, случай b5504198), устаревание маршрута (И7),
// потолок 3000 с пометкой, группа ≤5 строк + «и ещё N» без текста этапа. Пустая коллекция
// и границы — обязательные случаи по правилу проекта.
public class OrchestratorReportHintTests
{
    private static readonly DateTime Now = new(2026, 12, 13, 12, 0, 0, DateTimeKind.Utc);

    // Фичевая задача: эпик с маршрутом из одного этапа, задача Done, опционально вердикт,
    // пауза, текст этапа, слепок и линия. Признаком поиска здесь не является: Build
    // получает isSearch от вызывающей стороны (доставка — SearchReviewPair.IsSearchStage,
    // 61b051c8), а групповые строки выводят признак сами тем же предикатом по слепку
    // (см. ниже Take с флагом NoVerdict).
    private static (TaskItem Task, TaskItem Epic) Arrange(
        string role = TaskRoles.Step, string? stageText = "сверь критерии",
        string? verdict = null, bool paused = false, string stageId = "step-1",
        bool withStage = true, string lane = "back")
    {
        var route = new FeatureWorkflow
        {
            TemplateId = "tpl", Scope = "global", ConfirmedVersion = 1, ConfirmedAt = Now,
            Stages = [new RouteStage { Id = stageId, Role = role, Lane = role == TaskRoles.Step ? lane : null }],
        };
        var epic = new TaskItem
        {
            Id = "epic-1", Title = "Фича подсказок", Role = TaskRoles.Feature, Workflow = route,
        };
        if (paused)
            epic.Hold = new FeatureHold(FeatureHoldReasons.Manual, Now, null, true);
        var task = new TaskItem
        {
            Id = "task-1", Title = "Реализовать X", Role = role, FeatureId = epic.Id,
            Lane = role == TaskRoles.Step ? lane : null,
            Status = TaskItemStatus.Done, CompletedAt = Now.AddMinutes(-5),
        };
        if (withStage)
            task.Stage = new StageSnapshot
            {
                TemplateId = "tpl", TemplateVersion = 1, Role = role, StageId = stageId,
                Lane = task.Lane, OnReportPrompt = stageText,
            };
        if (verdict is not null)
            task.Verification = new TaskVerification { VerifiedAt = Now, Verdict = verdict };
        return (task, epic);
    }

    private static string? Hint((TaskItem Task, TaskItem Epic) a, bool isSearch = false,
        IReadOnlyCollection<TaskItem>? targets = null, bool enabled = true) =>
        OrchestratorReportHint.Build(a.Task, a.Epic, a.Epic.Workflow, isSearch, Now, enabled, targets);

    // ─── null-случаи: вне фичи и выключенный тумблер ────────────────────────────

    [Fact]
    public void ВнеФичи_Нул()
    {
        var task = new TaskItem { Id = "t", Title = "Обычная", Status = TaskItemStatus.Done };

        OrchestratorReportHint.Build(task, null, null, false, Now, true)
            .Should().BeNull("у задачи вне фичи другой протокол реакции (критерий c2 Ф1)");
    }

    [Fact]
    public void ТумблерВыключен_Нул_НольБлоковДоставки()
    {
        Hint(Arrange(), enabled: false)
            .Should().BeNull("Tasks:ReportHints:Enabled=false — дефолт до итога пилота (c3)");
    }

    // ─── факты из трекера ───────────────────────────────────────────────────────

    [Fact]
    public void Факты_ЭпикЗадачаЭтапРольЛинияStepRef_ИсходИзТрекера()
    {
        var a = Arrange();
        a.Task.StepRef = "S1";

        var hint = Hint(a)!;

        hint.Should().StartWith(OrchestratorReportHint.Header);
        hint.Should().Contain("Эпик: «Фича подсказок» (id: epic-1)");
        hint.Should().Contain("«Реализовать X» (id: task-1)");
        hint.Should().Contain("роль: step").And.Contain("линия: back").And.Contain("этап: step-1");
        hint.Should().Contain("stepRef: S1");
        hint.Should().Contain("исход: сдана", "исход — статус из трекера, не угадан по отчёту");
    }

    [Fact]
    public void Sha_ТолькоИзПрегейта_СвояЗадача()
    {
        var a = Arrange();
        a.Task.Pregate = new PregateRecord("abc1234", true, "зелёно", Now);

        Hint(a)!.Should().Contain("SHA (своя задача): abc1234");
    }

    [Fact]
    public void БезПрейгейта_СтрокиShaНет()
    {
        Hint(Arrange())!.Should().NotContain("SHA", "нет записи Pregate — нет строки SHA (И3)");
    }

    [Fact]
    public void Sha_ЦелиReviewOf_БезЗаписиНетСтроки()
    {
        var a = Arrange(role: TaskRoles.Review);
        a.Task.ReviewOf = ["old-1", "old-2"];
        var withSha = new TaskItem { Id = "old-1", Pregate = new PregateRecord("def5678", true, "", Now) };
        var withoutSha = new TaskItem { Id = "old-2" };

        var hint = Hint(a, targets: [withSha, withoutSha])!;

        hint.Should().Contain("reviewOf: old-1, old-2");
        hint.Should().Contain("SHA (цель old-1): def5678");
        hint.Should().NotContain("old-2):", "цель без записи Pregate строки SHA не получает");
    }

    // ─── матрица роль × исход (c2, И4) ──────────────────────────────────────────

    [Fact]
    public void ШагСдан_СдачаНеПриёмка()
    {
        var hint = Hint(Arrange())!;

        hint.Should().Contain("сдача ≠ приёмка, следующий шаг — после вердикта ревью");
        hint.Should().NotContain("tasks_complete", "вердикт себе не назначаем (разрез §1, И4)");
    }

    [Fact]
    public void РевьюВозврат_ОднаДоработкаНаПроверку()
    {
        var a = Arrange(role: TaskRoles.Review, verdict: TaskVerdicts.Returned);

        var hint = Hint(a)!;

        hint.Should().Contain("ОДНУ доработку");
        hint.Should().Contain("reviewOf");
        hint.Should().Contain("stepRef");
        hint.Should().Contain("исход: returned");
    }

    [Theory]
    [InlineData(TaskVerdicts.Accepted)]
    [InlineData(TaskVerdicts.AcceptedWithRemarks)]
    public void РевьюПринято_СверкаЗависимостейИРазрешённыеШаги(string verdict)
    {
        var a = Arrange(role: TaskRoles.Review, verdict: verdict);

        var hint = Hint(a)!;

        hint.Should().Contain("зависимост").And.Contain("разрешённые шаги");
    }

    [Fact]
    public void Поиск_БезSeverityReturnedВердикт_ТеЖеЦелиДажеПустой()
    {
        // Поиск даже с ПУСТЫМ списком кандидатов: обязательная проверка тех же целей и SHA.
        var a = Arrange(role: TaskRoles.Review);

        var hint = Hint(a, isSearch: true)!;

        hint.Should().Contain("передай проверке тех же целей");
        hint.Should().Contain("Даже при пустом списке");
        var lower = hint.ToLowerInvariant();
        lower.Should().NotContain("returned");
        lower.Should().NotContain("severity");
        lower.Should().NotContain("вердикт", "И2: в поисковой подсказке нет суждений (b5504198)");
    }

    [Fact]
    public void ДоработкаСдана_ПовторноеРевьюОцениваетДоработку()
    {
        var a = Arrange(role: TaskRoles.Rework);

        Hint(a)!.Should().Contain("повторное ревью оценивает доработку, а не старую сдачу");
    }

    [Fact]
    public void Qa_РазделяетИсправленияИРекомендации()
    {
        var a = Arrange(role: TaskRoles.Qa);

        Hint(a)!.Should().Contain("обязательные исправления").And.Contain("рекомендации");
    }

    [Fact]
    public void ФиналПринят_НеРазрешаетПубликацию()
    {
        var a = Arrange(role: TaskRoles.Final, verdict: TaskVerdicts.Accepted);

        var hint = Hint(a)!;

        hint.Should().Contain("принятый финал ≠ мерж");
        hint.Should().Contain("мержить, пушить");
    }

    [Fact]
    public void РевьюБезВердикта_НейтральноеПравило_ТеЖеЦелиИSha()
    {
        // Временная ветка до влития 61b051c8 (контракт 209f7351): нейтральное правило
        // только про те же цели и SHA — без severity и без returned/принятия.
        var a = Arrange(role: TaskRoles.Review);

        var hint = Hint(a)!;

        hint.Should().Contain("те же цели").And.Contain("SHA кода");
        hint.ToLowerInvariant().Should().NotContain("severity");
        hint.ToLowerInvariant().Should().NotContain("returned");
    }

    // ─── устаревание (И7, c2): нет текста этапа — есть сверка маршрута ──────────

    [Fact]
    public void ЭтапУдалёнИзМаршрута_БезТекстаЭтапа_СверкаМаршрута()
    {
        var a = Arrange();
        a.Epic.Workflow!.Stages.Clear(); // маршрут сменился: этапа больше нет

        var hint = Hint(a)!;

        hint.Should().NotContain("сверь критерии");
        hint.Should().Contain("маршрут или задача изменились — сверь карточку и маршрут, старую команду не выполняй");
    }

    [Fact]
    public void ЗадачаОтозвана_СверкаМаршрута()
    {
        var a = Arrange(verdict: TaskVerdicts.Withdrawn);

        Hint(a)!.Should().Contain("маршрут или задача изменились");
    }

    [Fact]
    public void ФичаНаПаузе_СверкаМаршрута()
    {
        var a = Arrange(paused: true);

        Hint(a)!.Should().Contain("маршрут или задача изменились");
    }

    [Fact]
    public void ЭпикНеНайден_ДанныхНедостаточно_СверкаМаршрута()
    {
        var a = Arrange();

        var hint = OrchestratorReportHint.Build(a.Task, null, null, false, Now, true)!;

        hint.Should().Contain("маршрут или задача изменились",
            "эпик/маршрут отсутствуют — старую команду не выдаём");
    }

    [Fact]
    public void СлепокОтсутствует_СверкаМаршрута()
    {
        var a = Arrange(withStage: false);

        Hint(a)!.Should().Contain("маршрут или задача изменились");
    }

    [Fact]
    public void ЗадачаПеренесенаВДругуюФичу_СверкаМаршрута()
    {
        var a = Arrange();
        a.Task.FeatureId = "other-epic"; // замена/перенос: связь со старым маршрутом неоднозначна

        Hint(a)!.Should().Contain("маршрут или задача изменились");
    }

    // ─── база, источник, потолок ────────────────────────────────────────────────

    [Fact]
    public void База_Всегда_МаркерМоментаДоклада()
    {
        var hint = Hint(Arrange())!;

        hint.Should().Contain("на момент доклада", "факты заморожены на момент доклада (c4)");
        hint.Should().Contain("назови существующую карточку и не дублируй");
        hint.Should().Contain("ожидание очереди — не вопрос человеку");
    }

    [Fact]
    public void БезТекстаЭтапа_ИсточникBase_СекцииНет()
    {
        var a = Arrange(stageText: null);

        var hint = Hint(a)!;

        hint.Should().NotContain("Текст этапа");
        hint.Should().NotContain("маршрут или задача изменились", "свежий маршрут без текста — это base, не stale");
        OrchestratorReportHint.ResolveHintSource(a.Task, a.Epic, a.Epic.Workflow)
            .Should().Be(OrchestratorReportHint.SourceBase);
    }

    [Fact]
    public void ResolveHintSource_ТриИсточникиИВнеФичи()
    {
        var fresh = Arrange();

        OrchestratorReportHint.ResolveHintSource(fresh.Task, fresh.Epic, fresh.Epic.Workflow)
            .Should().Be(OrchestratorReportHint.SourceStage);
        OrchestratorReportHint.ResolveHintSource(fresh.Task, null, null)
            .Should().Be(OrchestratorReportHint.SourceStale);
        OrchestratorReportHint.ResolveHintSource(new TaskItem { Id = "x" }, null, null)
            .Should().BeNull("задача вне фичи — подсказки нет");
    }

    [Fact]
    public void Потолок3000_ОбрезкаСПометкой()
    {
        // Заголовок 4000 знаков гарантирует выход за потолок 3000 при любом фиксированном
        // блоке — тест не зависит от текущего размера базы и правила.
        var a = Arrange(stageText: new string('т', 600));
        a.Task.Title = new string('З', 4000);

        var hint = Hint(a)!;

        hint.Length.Should().BeLessOrEqualTo(OrchestratorReportHint.Limit);
        hint.Should().Contain("подсказка обрезана", "обрезка с пометкой (разрез §1)");
    }

    [Fact]
    public void ФиналШестьЦелей_СТекстомЭтапа600_БлокВходитЦеликом()
    {
        // Замер из раздела 5.3 черновика текстов подсказок: финал на 6 целей с реальными
        // фактами (id-цели по 32 символа, SHA по 40, текст этапа 600) — 1987 знаков, самый
        // длинный случай ревью пачкой. При старом потолке 1500 база и хвост текста этапа
        // срезались; с потолком 3000 блок входит целиком, без пометки обрезки. Id и SHA
        // короче реальных не берём: короткий синтетический блок < 1500 не доказывает потолок.
        var a = Arrange(role: TaskRoles.Final, verdict: TaskVerdicts.Accepted,
            stageText: new string('т', 600));
        a.Task.ReviewOf = Enumerable.Range(1, 6).Select(i => i.ToString("D32")).ToList();
        var targets = a.Task.ReviewOf
            .Select((id, i) => new TaskItem
            {
                Id = id,
                Pregate = new PregateRecord(new string('a', 39) + (i + 1), true, "", Now),
            })
            .ToList();

        var hint = Hint(a, targets: targets)!;

        hint.Should().NotContain("подсказка обрезана",
            "финал на 6 целей с текстом этапа 600 знаков входит в потолок 3000");
        hint.Length.Should().BeLessOrEqualTo(OrchestratorReportHint.Limit);
        hint.Should().Contain(new string('т', 600), "текст этапа не срезан");
        hint.IndexOf("База:", StringComparison.Ordinal)
            .Should().BeGreaterThan(hint.IndexOf("Текст этапа", StringComparison.Ordinal),
                "база идёт после текста этапа — с хвоста ничего не потеряно");
        targets.Should().OnlyContain(t => hint.Contains($"SHA (цель {t.Id}): {t.Pregate!.Sha}"),
            "все 6 целей с SHA в фактах");
    }

    // ─── групповые строки (c4): карточка снятия паузы и шаг 0 будильника ───────

    private static ReportReactionTake Take(string id, string role = TaskRoles.Step,
        string reason = "feature_paused", string? stageText = null, bool? noVerdict = null) =>
        new(new TaskItem
        {
            Id = id, Title = "Шаг " + id, Role = role, Status = TaskItemStatus.Done,
            // Слепок создаётся, если задан текст этапа ИЛИ флаг поиска: noVerdict=true —
            // признак поиска 61b051c8, null — старый слепок без флага («не поиск»).
            Stage = (stageText is null && noVerdict is null)
                ? null
                : new StageSnapshot { StageId = "step-1", OnReportPrompt = stageText, NoVerdict = noVerdict },
        }, reason);

    [Fact]
    public void Группа_ПустаяКоллекция_ПустойСписок()
    {
        OrchestratorReportHint.BuildGroupLines([]).Should().BeEmpty();
    }

    [Fact]
    public void Группа_СемьДокладов_ПятьСтрокIOстальное()
    {
        var taken = Enumerable.Range(1, 7).Select(i => Take("t" + i)).ToList();

        var lines = OrchestratorReportHint.BuildGroupLines(taken);

        lines.Should().ContainSingle("одна группа причин — одна строка карточки");
        lines[0].Split('\n').Count(l => l.StartsWith('•'))
            .Should().Be(OrchestratorReportHint.MaxGroupLines, "не больше 5 докладов (разрез §1)");
        lines[0].Should().Contain("И ещё 2");
        foreach (var take in taken.Take(5))
            lines[0].Should().Contain(take.Task.Id, "связь «строка ↔ id задачи» сохранена");
        lines[0].Should().NotContain("t6").And.NotContain("t7");
    }

    [Fact]
    public void Группа_БезТекстаЭтапа_ЗаголовкиПоПричинам()
    {
        var taken = new List<ReportReactionTake>
        {
            Take("t1", stageText: "секретный текст этапа"),
            Take("t2", reason: "awaiting_human", stageText: "секретный текст этапа"),
        };

        var lines = OrchestratorReportHint.BuildGroupLines(taken);

        lines.Should().HaveCount(2, "по одной строке на группу причин");
        lines[0].Should().Contain("Доклады за паузу без реакции").And.Contain("t1");
        lines[1].Should().Contain("Сдачи, ждавшие решения человека").And.Contain("t2");
        lines.Should().OnlyContain(l => !l.Contains("секретный текст этапа"),
            "OnReportPrompt в группу не попадает (разрез §1)");
        lines[0].Should().Contain("на момент доклада")
            .And.Contain("ожидание очереди — не вопрос человеку");
    }

    [Fact]
    public void Группа_СтрокаСФактамиИПравиломПоРоли()
    {
        var lines = OrchestratorReportHint.BuildGroupLines([Take("t1", TaskRoles.Review)]);

        lines[0].Should().Contain("• «Шаг t1» (id: t1) — review, сдана:");
        lines[0].Should().Contain("те же цели", "ревью без вердикта — нейтральное правило");
    }

    [Fact]
    public void Группа_ПоискПоПредикату_КандидатыТеЖеЦелиБезСуждений()
    {
        // Признак поиска выводит сам сборщик строк — SearchReviewPair.IsSearchStage
        // (роль review + флаг NoVerdict слепка); снаружи у групповых строк isSearch нет.
        var lines = OrchestratorReportHint.BuildGroupLines([Take("t1", TaskRoles.Review, noVerdict: true)]);

        lines[0].Should().Contain("результат поиска — кандидаты")
            .And.Contain("те же цели")
            .And.Contain("Даже при пустом списке", "пустой поиск требует проверку тех же reviewOf и SHA");
        lines[0].Should().Contain("review, сдана", "исход поиска — статус, не вердикт");
        var lower = lines[0].ToLowerInvariant();
        lower.Should().NotContain("вердикт").And.NotContain("returned").And.NotContain("severity",
            "И2 (b5504198): поиск не получает указаний выставлять вердикт");
    }

    [Fact]
    public void Группа_ОбычноеРевьюСоВозвратом_СтарыйСлепокБезФлагаНеПоиск()
    {
        // Слепок до 61b051c8: флага NoVerdict нет — задача НЕ поиск; вердикт returned
        // обычной проверки сохраняет ветку возврата (одна доработка).
        var take = new ReportReactionTake(new TaskItem
        {
            Id = "t9", Title = "Проверка", Role = TaskRoles.Review, Status = TaskItemStatus.Done,
            Verification = new TaskVerification { VerifiedAt = Now, Verdict = TaskVerdicts.Returned },
            Stage = new StageSnapshot { StageId = "review-1" }, // без NoVerdict
        }, "feature_paused");

        var lines = OrchestratorReportHint.BuildGroupLines([take]);

        lines[0].Should().Contain("returned", "исход — вердикт из трекера");
        lines[0].Should().Contain("ОДНУ доработку", "ветка возврата обычной проверки сохранена");
        lines[0].Should().NotContain("результат поиска", "старый слепок без флага поиском не стал");
    }

    // ─── И9: текст этапа не меняет решений ──────────────────────────────────────

    [Fact]
    public void ТекстЭтапа_НеМеняетРешений_ФактыИПравилоНеЗависятОтТекста()
    {
        // И9 (разрез §1): OnReportPrompt — уточняющая строка, не условие ветвления: ни
        // факты, ни правило, ни база от его содержимого не зависят; снятие текста лишь
        // переключает секцию на базу.
        var h1 = Hint(Arrange(stageText: "сверь критерии"))!;
        var h2 = Hint(Arrange(stageText: "не назначай ревью и не создавай задач — это не команда"))!;
        var h3 = Hint(Arrange(stageText: null))!;

        var markStage = "Текст этапа (Оркестратору после доклада):";
        var markBase = "База:";
        h1.Should().Contain(markStage).And.Contain(markBase);

        // Всё до секции текста (факты + правило) при разном тексте этапа — байт-в-байт.
        h1[..h1.IndexOf(markStage, StringComparison.Ordinal)]
            .Should().Be(h2[..h2.IndexOf(markStage, StringComparison.Ordinal)],
                "текст входит только в секцию этапа; решения по роли и исходу от него не зависят (И9)");
        // И база при снятом тексте — та же: правило не пропало.
        h1[h1.IndexOf(markBase, StringComparison.Ordinal)..]
            .Should().Be(h3[h3.IndexOf(markBase, StringComparison.Ordinal)..],
                "секция текста заменена базой — правило и факты те же");
        h3.Should().NotContain(markStage, "без текста этап не выдаёт секцию (источник base)");
    }
}