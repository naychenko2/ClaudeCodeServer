using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services.Tasks;
using ClaudeHomeServer.Services.Tasks.Journal;
using FluentAssertions;
using Microsoft.Extensions.Configuration;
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
        bool withStage = true, string lane = "back",
        Dictionary<string, string>? onReportPrompts = null, bool? noVerdict = null)
    {
        // Флаг поиска замораживается В МАРШРУТЕ И В СЛЕПКЕ одинаково (как делает
        // TaskManager.BuildStageSnapshot): расстановка «на одной стороне» — предмет теста
        // Устаревание_РольЛинияРежимЭтапа меняет её уже после Arrange.
        var route = new FeatureWorkflow
        {
            TemplateId = "tpl", Scope = "global", ConfirmedVersion = 1, ConfirmedAt = Now,
            Stages =
            [
                new RouteStage
                {
                    Id = stageId, Role = role,
                    Lane = role == TaskRoles.Step ? lane : null, NoVerdict = noVerdict,
                },
            ],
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
                OnReportPromptsByOutcome = onReportPrompts, NoVerdict = noVerdict,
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
        // Правило про ревью обещает вердикт только когда review ЕСТЬ в маршруте ниже
        // (контракт v1): маршрут с review — прежняя формулировка; вариант без review —
        // в Правило_ПодготовительногоЭтапа_ЗависитОтМаршрута.
        var a = Arrange();
        a.Epic.Workflow!.Stages.Add(
            new RouteStage { Id = "review-1", Role = TaskRoles.Review, After = ["step-1"] });

        var hint = Hint(a)!;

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
        OrchestratorReportHint.ResolveHintSource(a.Task, a.Epic, a.Epic.Workflow, false)
            .Should().Be(OrchestratorReportHint.SourceBase);
    }

    [Fact]
    public void ResolveHintSource_ТриИсточникиИВнеФичи()
    {
        var fresh = Arrange();

        OrchestratorReportHint.ResolveHintSource(fresh.Task, fresh.Epic, fresh.Epic.Workflow, false)
            .Should().Be(OrchestratorReportHint.SourceStage);
        OrchestratorReportHint.ResolveHintSource(fresh.Task, null, null, false)
            .Should().Be(OrchestratorReportHint.SourceStale);
        OrchestratorReportHint.ResolveHintSource(new TaskItem { Id = "x" }, null, null, false)
            .Should().BeNull("задача вне фичи — подсказки нет");
    }

    [Fact]
    public void Потолок3000_ДлинноеИмяСокращается_БлокОстаётсяЦелым()
    {
        // Контракт v1 §6.2: заголовок 4000 знаков больше НЕ выводит блок за потолок —
        // имя сокращается до 80 знаков с «…», а старая резка хвоста с пометкой
        // «…(подсказка обрезана)» отменена: команда и база не режутся (§6.1, §6.4).
        var a = Arrange(stageText: new string('т', 600));
        a.Task.Title = new string('З', 4000);

        var hint = Hint(a)!;

        hint.Length.Should().BeLessOrEqualTo(OrchestratorReportHint.Limit);
        hint.Should().Contain(new string('З', 80) + '…', "имя сокращено до 80 знаков с «…»");
        hint.Should().NotContain(new string('З', 81), "длинное имя не прошло целиком");
        hint.Should().NotContain("подсказка обрезана", "резки хвоста больше нет (контракт v1 §6)");
        hint.Should().Contain("База:", "блок собран целым — база на месте");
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

    // ─── Варианты по исходам: ровно один текст (контракт v1 §2–§3, c1) ────────────

    // Маркеры таблицы: ключ роли отображается в маркер по позиции в таблице ключей
    // (WorkflowRules.ReportOutcomeKeys — единственный источник; сборщик ключ не дублирует).
    private const string MarkerLetters = "АБВГДЕ";

    private static Dictionary<string, string> OutcomeMarkers(string role, bool? noVerdict)
    {
        // Варианты доработки берёт этап step (WorkflowRules: «доработку берёт этап step»):
        // у задачи rework словарь — словарь step-этапа.
        var keys = role == TaskRoles.Rework
            ? WorkflowRules.ReportOutcomeKeys(TaskRoles.Step, null)
            : WorkflowRules.ReportOutcomeKeys(role, noVerdict);
        var dict = new Dictionary<string, string>();
        for (var i = 0; i < keys.Count; i++) dict[keys[i]] = $"маркер {MarkerLetters[i]}";
        return dict;
    }

    [Theory]
    [InlineData(TaskRoles.Step, null, null, "done", "маркер А")]
    [InlineData(TaskRoles.Rework, null, null, "rework_done", "маркер Б")]
    [InlineData(TaskRoles.Review, null, true, "search", "маркер А")]
    [InlineData(TaskRoles.Review, TaskVerdicts.Accepted, null, "accepted", "маркер А")]
    [InlineData(TaskRoles.Review, TaskVerdicts.AcceptedWithRemarks, null, "accepted_with_remarks", "маркер Б")]
    [InlineData(TaskRoles.Review, TaskVerdicts.Returned, null, "returned", "маркер В")]
    [InlineData(TaskRoles.Review, null, null, "no_verdict", "маркер Г")]
    [InlineData(TaskRoles.Qa, TaskVerdicts.Accepted, null, "accepted", "маркер А")]
    [InlineData(TaskRoles.Final, TaskVerdicts.Returned, null, "returned", "маркер В")]
    public void Варианты_ВыборРовноОдинТекст(
        string role, string? verdict, bool? noVerdict, string key, string marker)
    {
        // Попунктно строке таблицы §2 заметки-контракта (step; поиск; вердикты review;
        // qa; final): в словаре — варианты ВСЕХ ключей таблицы роли плюс общий текст.
        // Выбран ровно один — точный ключ; общий и чужие варианты в блок не попали.
        var markers = OutcomeMarkers(role, noVerdict);
        var a = Arrange(role: role, stageText: "общий маркер", verdict: verdict,
            noVerdict: noVerdict, onReportPrompts: markers);

        var hint = OrchestratorReportHint.BuildWithSource(
            a.Task, a.Epic, a.Epic.Workflow, SearchReviewPair.IsSearchStage(a.Task), Now, true)!;

        hint.Source.Should().Be(OrchestratorReportHint.SourceOutcome);
        hint.Outcome.Should().Be(key, "исход считает один вычислитель ResolveOutcome (§2)");
        hint.Text.Should().Contain(marker);
        hint.Text.Should().NotContain("общий маркер",
            "точный ключ важнее общего: текст ровно один (§3)");
        foreach (var (k, m) in markers)
            if (k != key)
                hint.Text.Should().NotContain(m, "вариант чужого ключа в блок не попадает");
    }

    [Fact]
    public void Варианты_НетСвоегоКлюча_ВозвращаетОбщийТекст()
    {
        // accepted_with_remarks без своего варианта: в словаре только ключ accepted —
        // выбор откатывается на общий текст (точному ключу текста нет), источник stage.
        var a = Arrange(role: TaskRoles.Review, verdict: TaskVerdicts.AcceptedWithRemarks,
            stageText: "общий маркер",
            onReportPrompts: new() { ["accepted"] = "маркер А" });

        var hint = OrchestratorReportHint.BuildWithSource(
            a.Task, a.Epic, a.Epic.Workflow, false, Now, true)!;

        hint.Source.Should().Be(OrchestratorReportHint.SourceStage);
        hint.Outcome.Should().Be(WorkflowRules.OutcomeAcceptedWithRemarks);
        hint.Text.Should().Contain("общий маркер");
        hint.Text.Should().NotContain("маркер А", "вариант чужого ключа не возвращается");
    }

    [Fact]
    public void Варианты_ОчисткаВариантаНеТрогаетЧужие_ВозвращаетОбщий()
    {
        // Очистка варианта «returned» (пробелы — стор их убирает, но слепок может
        // содержать): выбор возвращает общий текст, а вариант соседнего ключа («accepted»)
        // остаётся в словаре нетронутым — сборщик снимок не мутирует.
        var prompts = new Dictionary<string, string>
        {
            ["returned"] = "   ",
            ["accepted"] = "маркер Б",
            ["accepted_with_remarks"] = "маркер В",
            ["no_verdict"] = "маркер Г",
        };
        var a = Arrange(role: TaskRoles.Review, verdict: TaskVerdicts.Returned,
            stageText: "общий маркер", onReportPrompts: prompts);

        var hint = OrchestratorReportHint.BuildWithSource(
            a.Task, a.Epic, a.Epic.Workflow, false, Now, true)!;

        hint.Source.Should().Be(OrchestratorReportHint.SourceStage,
            "пустой вариант — не текст: выбор откатывается на общий (§3)");
        hint.Outcome.Should().Be(WorkflowRules.OutcomeReturned);
        hint.Text.Should().Contain("общий маркер");
        hint.Text.Should().NotContain("маркер Б",
            "очистка своего варианта не отдаёт чужой ключ");
        prompts["accepted"].Should().Be("маркер Б", "словарь снимка не мутируется");
    }

    [Fact]
    public void Варианты_Устаревание_РольЛинияРежимЭтапа()
    {
        // Контракт v1 §3: этап с тем же id, но другой ролью, линией или режимом поиска —
        // это ДРУГОЙ этап: ни общего текста, ни варианта; только строка сверки маршрута.
        // У снимка есть и общий текст, и вариант — stale гасит оба.

        // 1. Другая роль этапа при том же id.
        var roleMismatch = Arrange(role: TaskRoles.Review, verdict: TaskVerdicts.Accepted,
            stageText: "общий текст",
            onReportPrompts: new() { ["accepted"] = "вариант под принятие" });
        roleMismatch.Epic.Workflow!.Stages[0].Role = TaskRoles.Qa;
        AssertStale(roleMismatch, "общий текст", "вариант под принятие");

        // 2. Другая линия (снимок — back, маршрут — front).
        var laneMismatch = Arrange(stageText: "общий текст",
            onReportPrompts: new() { ["done"] = "вариант под сдачу" });
        laneMismatch.Epic.Workflow!.Stages[0].Lane = "front";
        AssertStale(laneMismatch, "общий текст", "вариант под сдачу");

        // 3. Другой режим поиска: снимок — поиск, маршрут — нет.
        var modeMismatch = Arrange(role: TaskRoles.Review, noVerdict: true,
            stageText: "общий текст",
            onReportPrompts: new() { ["search"] = "вариант поиска" });
        modeMismatch.Epic.Workflow!.Stages[0].NoVerdict = null;
        AssertStale(modeMismatch, "общий текст", "вариант поиска");

        // 4. Обратное направление: маршрут — поиск, снимок — без флага.
        var modeMismatchBack = Arrange(role: TaskRoles.Review,
            stageText: "общий текст", onReportPrompts: new() { ["accepted"] = "вариант" });
        modeMismatchBack.Epic.Workflow!.Stages[0].NoVerdict = true;
        AssertStale(modeMismatchBack, "общий текст", "вариант");

        // 5. Переименование этапа устареванием НЕ считается: имя (Title) не сверяется.
        var renamed = Arrange(stageText: "общий текст",
            onReportPrompts: new() { ["done"] = "вариант под сдачу" });
        renamed.Epic.Workflow!.Stages[0].Title = "Новое имя этапа";
        OrchestratorReportHint.ResolveHintSource(
            renamed.Task, renamed.Epic, renamed.Epic.Workflow, false)
            .Should().Be(OrchestratorReportHint.SourceOutcome,
                "маршрут свеж: выбран вариант по ключу; переименование (Title) — не расхождение (контракт v1 §3)");
    }

    // stale: ни общего текста, ни варианта — только строка сверки маршрута.
    private static void AssertStale((TaskItem Task, TaskItem Epic) a, string general, string variant)
    {
        var hint = OrchestratorReportHint.Build(
            a.Task, a.Epic, a.Epic.Workflow, SearchReviewPair.IsSearchStage(a.Task), Now, true);
        hint.Should().NotContain(general).And.NotContain(variant);
        hint.Should().Contain("маршрут или задача изменились");
        OrchestratorReportHint.ResolveHintSource(
            a.Task, a.Epic, a.Epic.Workflow, SearchReviewPair.IsSearchStage(a.Task))
            .Should().Be(OrchestratorReportHint.SourceStale);
    }

    [Fact]
    public void ResolveOutcome_ПоискОдинКлюч_ПриПустомИннеПустомСпискеЦелей()
    {
        // Контракт v1 §2: поиск — ключ «search» один, при пустом и непустом списке
        // кандидатов; цели и SHA из предгейта — в фактах, без записи строки SHA нет.
        var empty = Arrange(role: TaskRoles.Review, noVerdict: true);
        var withGoals = Arrange(role: TaskRoles.Review, noVerdict: true);
        withGoals.Task.ReviewOf = ["goal-1", "goal-2"];

        OrchestratorReportHint
            .ResolveOutcome(empty.Task, SearchReviewPair.IsSearchStage(empty.Task))
            .Should().Be(WorkflowRules.OutcomeSearch);
        OrchestratorReportHint
            .ResolveOutcome(withGoals.Task, SearchReviewPair.IsSearchStage(withGoals.Task))
            .Should().Be(WorkflowRules.OutcomeSearch, "ключ один и при непустом списке");

        var targets = new List<TaskItem>
        {
            new() { Id = "goal-1", Pregate = new PregateRecord("sha-goal-1", true, "", Now) },
            new() { Id = "goal-2" },
        };
        var hint = OrchestratorReportHint.Build(
            withGoals.Task, withGoals.Epic, withGoals.Epic.Workflow, true, Now, true, targets)!;
        hint.Should().Contain("SHA (цель goal-1): sha-goal-1");
        hint.Should().NotContain("goal-2):",
            "цель без записи Pregate строки SHA не получает (И3)");
    }

    // ─── правило подготовительных этапов зависит от маршрута (c2) ─────────────────

    [Fact]
    public void Правило_ПодготовительногоЭтапа_ЗависитОтМаршрута()
    {
        // Правило про ревью — только когда в маршруте НИЖЕ есть review; иначе нейтральное
        // «сдача ≠ приёмка; следующий шаг — по маршруту» (контракт v1, c2).

        // Review ниже по графу — прежняя формулировка.
        var withReview = Arrange();
        withReview.Epic.Workflow!.Stages.Add(
            new RouteStage { Id = "review-1", Role = TaskRoles.Review, After = ["step-1"] });
        Hint(withReview)!.Should().Contain("сдача ≠ приёмка, следующий шаг — после вердикта ревью");

        // Review в маршруте нет — нейтральное.
        Hint(Arrange())!.Should().Contain("сдача ≠ приёмка; следующий шаг — по маршруту.");

        // Review ВЫШЕ (до шага) — это не «ниже».
        var reviewAbove = Arrange();
        reviewAbove.Epic.Workflow!.Stages.Clear();
        reviewAbove.Epic.Workflow.Stages.Add(new RouteStage { Id = "review-0", Role = TaskRoles.Review });
        reviewAbove.Epic.Workflow.Stages.Add(new RouteStage
        {
            Id = "step-1", Role = TaskRoles.Step, Lane = "back", After = ["review-0"],
        });
        Hint(reviewAbove)!.Should().Contain("сдача ≠ приёмка; следующий шаг — по маршруту.");

        // Параллельная ветка review (не потомок шага) — тоже нейтрально: «ниже» — сход
        // по графу, а не позиция в списке.
        var parallel = Arrange();
        parallel.Epic.Workflow!.Stages.Add(
            new RouteStage { Id = "review-par", Role = TaskRoles.Review });
        Hint(parallel)!.Should().NotContain("после вердикта ревью");

        // Подготовительная роль (plan) — то же правило; у групповых строк маршрута нет —
        // то же нейтральное.
        Hint(Arrange(role: TaskRoles.Plan))!
            .Should().Contain("сдача ≠ приёмка; следующий шаг — по маршруту.");
        OrchestratorReportHint.BuildGroupLines([Take("t1")])[0]
            .Should().Contain("сдача ≠ приёмка; следующий шаг — по маршруту.");
    }

    // ─── бюджет блока (контракт v1 §6, c3) ────────────────────────────────────────

    [Fact]
    public void Бюджет_Переполнение_КомандаИБазаЦели()
    {
        // 30 целей с SHA по 40 знаков и текст этапа 600: цели убираются с конца с пометкой
        // серверными числами; команда и база целы; потолок 3000 соблюдён. Мутация «резать
        // хвост через Cap, как раньше» красит ровно этот тест (база и команда режутся).
        var a = Arrange(role: TaskRoles.Review, verdict: TaskVerdicts.Accepted,
            stageText: new string('т', 600));
        a.Task.ReviewOf = Enumerable.Range(1, 30).Select(i => i.ToString("D32")).ToList();
        var targets = a.Task.ReviewOf
            .Select((id, i) => new TaskItem
            {
                Id = id,
                Pregate = new PregateRecord(new string('a', 39) + (i + 1), true, "", Now),
            })
            .ToList();

        var hint = OrchestratorReportHint.BuildWithSource(
            a.Task, a.Epic, a.Epic.Workflow, false, Now, true, targets)!;

        hint.Truncated.Should().BeTrue();
        hint.GoalsTotal.Should().Be(30);
        hint.GoalsShown.Should().BeLessThan(hint.GoalsTotal, "сводка не влезает целиком");
        hint.Text.Should().Contain(
            $"Сводка сокращена: показаны {hint.GoalsShown} из {hint.GoalsTotal} целей",
            "пометка несёт те же серверные числа");
        hint.Text.Should().Contain("Полный список — в карточке задачи.");
        hint.Text.Should().Contain(new string('т', 600), "команда — текст этапа 600 знаков цел");
        hint.Text.IndexOf("База:", StringComparison.Ordinal).Should()
            .BeGreaterThan(hint.Text.IndexOf("Текст этапа", StringComparison.Ordinal),
                "база на месте — хвост не срезан");
        hint.Text.Length.Should().BeLessOrEqualTo(OrchestratorReportHint.Limit);
        hint.Text.Split('\n').Count(l => l.StartsWith("- SHA (цель ", StringComparison.Ordinal))
            .Should().Be(hint.GoalsShown, "GoalsShown — число строк целей в тексте");
    }

    [Fact]
    public void Бюджет_МинимальныеФактыНеВлезают_БлокСверки()
    {
        // Испорченная (огромная) своя запись предгейта: минимальные факты не влезают под
        // потолок 3000 — блок сверки ВМЕСТО обрывка команды (§6.4): заголовок, строка
        // сверки, база. Команда в блок не входит вовсе — она не рвётся.
        var a = Arrange(stageText: new string('т', 600));
        a.Task.Pregate = new PregateRecord(new string('s', 3500), true, "", Now);

        var hint = OrchestratorReportHint.BuildWithSource(
            a.Task, a.Epic, a.Epic.Workflow, false, Now, true)!;

        hint.Text.Should().StartWith(OrchestratorReportHint.Header);
        hint.Text.Should().Contain("факты не помещаются — сверь карточку task-1 и маршрут");
        hint.Text.Should().Contain("База:", "база в блок сверки входит");
        hint.Text.Should().NotContain("Текст этапа", "обрывка команды нет — §6.4");
        hint.Text.Should().NotContain(new string('т', 100));
        hint.Text.Length.Should().BeLessOrEqualTo(OrchestratorReportHint.Limit);
        hint.Truncated.Should().BeTrue();
        hint.GoalsShown.Should().Be(0);
        hint.Source.Should().Be(OrchestratorReportHint.SourceBase,
            "пользовательский текст не передан — источник base");
    }

    [Fact]
    public void Бюджет_ДлинныйЗаголовокЭпика_КороткаяЗадача_БлокВПотолок()
    {
        // Блокер be039075: бюджет меряет РОВНО строку, которую печатает Assemble (эпик —
        // с epicTitle), а не с заголовком задачи. Заголовки эпиков длине не ограничены:
        // при заголовке эпика 4000 знаков и короткой задаче полная ветка проходила замер
        // (замерялся короткий заголовок задачи), а фактический блок превышал 3000.
        var a = Arrange(stageText: null);
        a.Epic.Title = new string('э', 4000);

        var hint = Hint(a)!;

        hint.Length.Should().BeLessOrEqualTo(OrchestratorReportHint.Limit,
            "при любых заголовках блок ≤ 3000 (контракт v1 §6)");
        hint.Should().NotContain(new string('э', 81),
            "длинный заголовок эпика не прошёл целиком — §6.2");
        hint.Should().Contain(new string('э', 80) + '…',
            "заголовок эпика сокращён до 80 знаков с «…»");
        hint.Should().Contain("База:", "блок собран целым — база на месте");
    }

    // ─── журнал: запись несёт исход и источник (контракт v1 §7, c4) ───────────────

    [Fact]
    public void Журнал_ЗаписьНесётИсходИИсточник()
    {
        var dir = Path.Combine(Path.GetTempPath(), "hint_journal_" + Guid.NewGuid().ToString("N"));
        try
        {
            var config = new ConfigurationBuilder()
                .AddInMemoryCollection(new Dictionary<string, string?>
                {
                    ["DataPath"] = Path.Combine(dir, "projects.json"),
                })
                .Build();
            var journal = new FeatureJournalStore(Path.Combine(dir, "feature-journal"));
            using var tasks = new TaskManager(config, journal: journal);

            var a = Arrange(role: TaskRoles.Review, verdict: TaskVerdicts.Returned,
                stageText: "общий текст",
                onReportPrompts: new()
                {
                    ["returned"] = "вариант под возврат",
                    ["accepted"] = "вариант под принятие",
                });
            a.Task.OwnerId = "u";

            var hint = OrchestratorReportHint.BuildWithSource(
                a.Task, a.Epic, a.Epic.Workflow, false, Now, true)!;
            hint.Source.Should().Be(OrchestratorReportHint.SourceOutcome);
            hint.Outcome.Should().Be("returned");
            hint.Text.Should().Contain("вариант под возврат");

            // Замороженный снимок: после BuildWithSource вердикт задачи СМЕНЁН
            // (returned → accepted) — запись несёт прежние исход, источник и текст.
            a.Task.Verification = new TaskVerification
            {
                VerifiedAt = Now, Verdict = TaskVerdicts.Accepted,
            };
            hint.Outcome.Should().Be("returned", "ReportHint — замороженный снимок");

            tasks.AppendReportHintJournal(a.Task, a.Epic.Id, "step-1",
                hint.Source, hint.Text.Length, hint.Outcome);

            var entry = journal.Read("u", a.Epic.Id).Entries
                .Should().ContainSingle(e => e.Kind == "report_hint").Subject;
            entry.HintOutcome.Should().Be("returned",
                "исход заморожен при сборке; мутация «брать исход из задачи при записи» "
                + "красит ровно этот тест");
            entry.Reason.Should().Be(OrchestratorReportHint.SourceOutcome);
            entry.HintLength.Should().Be(hint.Text.Length);
            entry.TaskId.Should().Be(a.Task.Id);
            entry.Stage.Should().Be("step-1");

            // Запись старым видом (5 аргументов, без исхода) и строка без hintOutcome:
            // читаются как раньше. Журнал пишется БЕЗ ТЕКСТА подсказки — в строке есть
            // только длина и ключ исхода.
            tasks.AppendReportHintJournal(a.Task, a.Epic.Id, "step-1", "base", 42);
            var file = Directory
                .GetFiles(Path.Combine(dir, "feature-journal"), "*.jsonl", SearchOption.AllDirectories)
                .Should().ContainSingle().Subject;
            var lines = File.ReadAllLines(file);
            lines.Should().Contain(l => l.Contains("\"hintOutcome\":\"returned\""));
            lines.Should().OnlyContain(l => !l.Contains("вариант под возврат")
                && !l.Contains("общий текст"), "запись без текста подсказки");
            var old = journal.Read("u", a.Epic.Id).Entries
                .Where(e => e.Kind == "report_hint" && e.Reason == "base").Single();
            old.HintOutcome.Should().BeNull("строка без hintOutcome читается как раньше");
            old.HintLength.Should().Be(42);
        }
        finally
        {
            if (Directory.Exists(dir)) Directory.Delete(dir, recursive: true);
        }
    }
}